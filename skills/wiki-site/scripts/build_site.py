#!/usr/bin/env python3
"""Build a browsable site from a wiki vault: one self-contained HTML file, no Obsidian, no network.

    python3 build_site.py --wiki ./wiki --out ./wiki-site [--client <slug>] [--title "..."] [--date YYYY-MM-DD] [--open]
    python3 build_site.py --wiki ./wiki --serve [PORT] [--open]     live local view, rebuilt when the wiki changes
    python3 build_site.py --wiki ./wiki --install <project-root>    put this tool and `wiki` scripts in the project

The vault's Markdown is the record; this is a read-only view of it. Everything is rendered here, in
Python, and escaped before it reaches the page, because wiki pages are written from meetings, emails
and client documents: a page may contain markup or a `javascript:` link nobody on the team wrote.
The output loads no script, style, font or image from anywhere else, so it can be opened from disk,
attached to an email, or published as a static file.

Stdlib only. Same vault + same --date = byte-identical output.
"""

from __future__ import annotations

import argparse
import datetime
import html
import json
import re
import sys
from pathlib import Path

GROUP_FOLDERS = ("clients", "projects", "teams", "domains")
SKIP_DIRS = {".obsidian", ".git", ".trash", "node_modules", "templates"}
SAFE_URL = re.compile(r"^(https?://|mailto:)", re.I)
LOG_HEADING = re.compile(r"^##\s+(\d{4}-\d{2}-\d{2})\s+—\s+(.+?)\s+—\s+(.+?)\s*$")
WIKILINK = re.compile(r"\[\[([^\[\]|#]+)(#[^\[\]|]*)?(?:\|([^\[\]]*))?\]\]")


# ---------------------------------------------------------------- frontmatter

def parse_scalar(v: str):
    v = v.strip()
    if " #" in v and not v.startswith(("'", '"')):
        v = v.split(" #", 1)[0].strip()
    if v.startswith("#"):
        return ""
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
        return v[1:-1]
    if v.startswith("[") and v.endswith("]"):
        inner = v[1:-1].strip()
        return [parse_scalar(x) for x in split_top(inner)] if inner else []
    return v


def split_top(s: str) -> list[str]:
    """Split on commas that are not inside [[...]] or quotes."""
    out, depth, quote, cur = [], 0, "", []
    for ch in s:
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch == "[":
            depth += 1
        elif ch == "]":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            out.append("".join(cur))
            cur = []
            continue
        cur.append(ch)
    if "".join(cur).strip():
        out.append("".join(cur))
    return out


def split_frontmatter(text: str) -> tuple[dict, str]:
    if not text.startswith("---"):
        return {}, text
    lines = text.split("\n")
    end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), None)
    if end is None:
        return {}, text
    fm: dict = {}
    key = None
    for line in lines[1:end]:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", line)
        if m:
            key = m.group(1)
            fm[key] = parse_scalar(m.group(2)) if m.group(2).strip() else ""
        elif key and re.match(r"^\s+-\s+", line):
            item = parse_scalar(re.sub(r"^\s+-\s+", "", line))
            if not isinstance(fm[key], list):
                fm[key] = []
            fm[key].append(item)
    return fm, "\n".join(lines[end + 1:])


# ---------------------------------------------------------------- link resolution

class Vault:
    def __init__(self, pages: dict[str, dict], titles: dict[str, str] | None = None):
        self.pages = pages
        self.titles = titles or {}
        self.by_stem: dict[str, list[str]] = {}
        for pid in sorted(pages):
            self.by_stem.setdefault(Path(pid).stem.lower(), []).append(pid)

    def resolve(self, target: str, source: str) -> str | None:
        t = target.strip().replace("\\", "/")
        t = t[:-3] if t.lower().endswith(".md") else t
        if not t:
            return None
        low = t.lower()
        if "/" in low:
            exact = [p for p in self.pages if p[:-3].lower() == low]
            suffix = [p for p in sorted(self.pages) if p[:-3].lower().endswith("/" + low)]
            hits = exact or suffix
        else:
            hits = self.by_stem.get(low, [])
        if not hits:
            return None
        if len(hits) == 1:
            return hits[0]
        # ambiguous stem: prefer the page nearest the source (same client, then same folder)
        src = source.split("/")
        return max(hits, key=lambda p: (sum(1 for a, b in zip(p.split("/"), src) if a == b), -len(p), p))


# ---------------------------------------------------------------- markdown -> html

class Renderer:
    def __init__(self, vault: Vault, source: str):
        self.vault, self.source = vault, source
        self.links: list[str] = []
        self.broken: list[str] = []
        self.slugs: dict[str, int] = {}

    # ---- inline
    def inline(self, text: str) -> str:
        stash: list[str] = []

        def keep(markup: str) -> str:
            stash.append(markup)
            return f"\x00{len(stash) - 1}\x00"

        def code(m):
            return keep(f"<code>{html.escape(m.group(2).strip())}</code>")

        def wikilink(m):
            target, label = m.group(1).strip(), (m.group(3) or "").strip()
            shown = html.escape(label or Path(target).name)
            pid = self.vault.resolve(target, self.source)
            if pid is None and label:
                # vaults often hold reversed links, [[feature|budget-management]]: follow the label instead
                pid = self.vault.resolve(label, self.source)
                if pid is not None:
                    shown = html.escape(self.vault.titles.get(pid) or label)
            if pid is None:
                self.broken.append(target)
                return keep(f'<span class="broken" title="No page named {html.escape(target, quote=True)}">{shown}</span>')
            self.links.append(pid)
            return keep(f'<a class="wl" href="#/{html.escape(pid, quote=True)}">{shown}</a>')

        def mdlink(m):
            label, url = m.group(2), m.group(3).strip().split(" ")[0]
            shown = self.inline(label) if not m.group(1) else html.escape(f"[image: {label}]")
            if SAFE_URL.match(url):
                return keep(f'<a href="{html.escape(url, quote=True)}" rel="noopener noreferrer" target="_blank">{shown}</a>')
            if url.lower().endswith(".md") or "/" not in url and "." not in url:
                pid = self.vault.resolve(url, self.source)
                if pid:
                    self.links.append(pid)
                    return keep(f'<a class="wl" href="#/{html.escape(pid, quote=True)}">{shown}</a>')
            return keep(f'<span class="nolink" title="{html.escape(url, quote=True)}">{shown}</span>')

        def autolink(m):
            url = m.group(0).rstrip(".,;:)")
            tail = m.group(0)[len(url):]
            return keep(f'<a href="{html.escape(url, quote=True)}" rel="noopener noreferrer" target="_blank">{html.escape(url)}</a>') + tail

        text = re.sub(r"(`+)(.+?)\1", code, text)
        text = WIKILINK.sub(wikilink, text)
        text = re.sub(r"(!?)\[([^\]]*)\]\(([^)]+)\)", mdlink, text)
        text = re.sub(r"https?://[^\s<>\x00]+", autolink, text)
        text = html.escape(text, quote=False)
        text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
        text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<em>\1</em>", text)
        text = re.sub(r"(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])", r"<em>\1</em>", text)
        text = re.sub(r"~~(.+?)~~", r"<del>\1</del>", text)
        text = re.sub(r"==(.+?)==", r"<mark>\1</mark>", text)
        for _ in range(3):  # stashed markup can itself hold stashed markup (a link label with code)
            text = re.sub(r"\x00(\d+)\x00", lambda m: stash[int(m.group(1))], text)
        return text

    def heading_id(self, text: str) -> str:
        base = re.sub(r"[^\w\- ]", "", re.sub(r"<[^>]+>", "", text)).strip().lower().replace(" ", "-") or "section"
        n = self.slugs.get(base, 0)
        self.slugs[base] = n + 1
        return base if n == 0 else f"{base}-{n}"

    # ---- blocks
    def render(self, md: str) -> str:
        md = re.sub(r"<!--.*?-->", "", md, flags=re.S)
        lines = md.replace("\r\n", "\n").replace("\t", "    ").split("\n")
        out: list[str] = []
        i = 0
        while i < len(lines):
            line = lines[i]
            stripped = line.strip()
            if not stripped:
                i += 1
                continue
            fence = re.match(r"^\s*(`{3,}|~{3,})\s*([\w+-]*)", line)
            if fence:
                j = i + 1
                while j < len(lines) and not lines[j].strip().startswith(fence.group(1)):
                    j += 1
                out.append(f"<pre><code>{html.escape(chr(10).join(lines[i + 1:j]))}</code></pre>")
                i = j + 1
                continue
            h = re.match(r"^(#{1,6})\s+(.+?)\s*#*\s*$", line)
            if h:
                body = self.inline(h.group(2))
                level = len(h.group(1))
                out.append(f'<h{level} id="{html.escape(self.heading_id(body), quote=True)}">{body}</h{level}>')
                i += 1
                continue
            if re.match(r"^\s*([-*_])(\s*\1){2,}\s*$", line):
                out.append("<hr>")
                i += 1
                continue
            if stripped.startswith("|") and i + 1 < len(lines) and re.match(r"^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$", lines[i + 1]) and "|" in lines[i + 1]:
                j = i + 2
                while j < len(lines) and lines[j].strip().startswith("|"):
                    j += 1
                out.append(self.table(lines[i], lines[i + 2:j]))
                i = j
                continue
            if stripped.startswith(">"):
                j = i
                while j < len(lines) and lines[j].strip().startswith(">"):
                    j += 1
                inner = [re.sub(r"^\s*>\s?", "", x) for x in lines[i:j]]
                kind = ""
                callout = re.match(r"^\[!(\w+)\][+-]?\s*(.*)$", inner[0]) if inner else None
                if callout:
                    kind = f' class="callout callout-{html.escape(callout.group(1).lower(), quote=True)}"'
                    inner[0] = f"**{callout.group(2) or callout.group(1).title()}**"
                out.append(f"<blockquote{kind}>{Renderer.render(self, chr(10).join(inner))}</blockquote>")
                i = j
                continue
            if re.match(r"^\s*([-*+]|\d+[.)])\s+", line):
                j = i
                while j < len(lines) and (re.match(r"^\s*([-*+]|\d+[.)])\s+", lines[j]) or (lines[j].startswith(" ") and lines[j].strip())
                                          or (not lines[j].strip() and j + 1 < len(lines) and re.match(r"^\s+\S|^\s*([-*+]|\d+[.)])\s+", lines[j + 1]))):
                    j += 1
                out.append(self.list_block([x for x in lines[i:j] if x.strip()]))
                i = j
                continue
            j = i
            while j < len(lines) and lines[j].strip() and not re.match(r"^\s*(#{1,6}\s|```|~~~|>|\||([-*+]|\d+[.)])\s)", lines[j]):
                j += 1
            j = max(j, i + 1)
            out.append("<p>" + "<br>".join(self.inline(x.strip()) for x in lines[i:j]) + "</p>")
            i = j
        return "\n".join(out)

    def table(self, head: str, rows: list[str]) -> str:
        def cells(row: str) -> list[str]:
            row = WIKILINK.sub(lambda m: m.group(0).replace("|", "\x01"), row.strip())
            row = re.sub(r"(`+)(.+?)\1", lambda m: m.group(0).replace("|", "\x01"), row)
            row = row.replace("\\|", "\x01")
            row = row[1:] if row.startswith("|") else row
            row = row[:-1] if row.endswith("|") else row
            return [c.replace("\x01", "|").strip() for c in row.split("|")]

        th = "".join(f"<th>{self.inline(c)}</th>" for c in cells(head))
        body = "".join("<tr>" + "".join(f"<td>{self.inline(c)}</td>" for c in cells(r)) + "</tr>" for r in rows)
        return f'<div class="tablewrap"><table><thead><tr>{th}</tr></thead><tbody>{body}</tbody></table></div>'

    def list_block(self, lines: list[str]) -> str:
        def indent(s: str) -> int:
            return len(s) - len(s.lstrip(" "))

        def build(k: int, level: int) -> tuple[str, int]:
            ordered = bool(re.match(r"^\s*\d+[.)]\s+", lines[k]))
            tag = "ol" if ordered else "ul"
            items: list[str] = []
            while k < len(lines) and indent(lines[k]) >= level:
                m = re.match(r"^\s*([-*+]|\d+[.)])\s+(.*)$", lines[k])
                if not m or indent(lines[k]) > level:
                    if items and m:
                        nested, k = build(k, indent(lines[k]))
                        items[-1] += nested
                    else:
                        if items:
                            items[-1] += " " + self.inline(lines[k].strip())
                        k += 1
                    continue
                if bool(re.match(r"^\d", m.group(1))) != ordered:
                    break  # a numbered list directly after a bullet list (or the reverse) is a new list
                text = m.group(2)
                box = re.match(r"^\[([ xX])\]\s+(.*)$", text)
                if box:
                    mark = "☑" if box.group(1).strip() else "☐"
                    items.append(f'<span class="task">{mark}</span> {self.inline(box.group(2))}')
                else:
                    items.append(self.inline(text))
                k += 1
            return f"<{tag}>" + "".join(f"<li>{x}</li>" for x in items) + f"</{tag}>", k

        parts, k = [], 0
        while k < len(lines):
            markup, nxt = build(k, indent(lines[k]))
            parts.append(markup)
            k = nxt if nxt > k else k + 1
        return "".join(parts)


# ---------------------------------------------------------------- vault -> data

def discover(wiki: Path) -> list[Path]:
    found = []
    for p in sorted(wiki.rglob("*.md")):
        rel = p.relative_to(wiki).parts
        if any(part in SKIP_DIRS or part.startswith(".") for part in rel[:-1]):
            continue
        if p.is_symlink():
            continue
        found.append(p)
    return found


def placement(pid: str) -> dict:
    parts = pid.split("/")
    if len(parts) == 1:
        return {"section": "Wiki", "client": "", "folder": ""}
    if parts[0] in GROUP_FOLDERS and len(parts) >= 3:
        return {"section": parts[0], "client": parts[1], "folder": parts[2] if len(parts) > 3 else ""}
    return {"section": parts[0], "client": "", "folder": parts[1] if len(parts) > 2 else ""}


def title_of(fm: dict, body: str, pid: str) -> str:
    if isinstance(fm.get("title"), str) and fm["title"].strip():
        return fm["title"].strip()
    m = re.search(r"^#\s+(.+?)\s*$", body, re.M)
    if m:
        return re.sub(r"[*_`]", "", WIKILINK.sub(lambda w: w.group(3) or w.group(1), m.group(1))).strip()
    stem = Path(pid).stem
    return stem if stem.startswith("_") else stem.replace("-", " ").replace("_", " ").title()


def plain_text(body: str) -> str:
    t = re.sub(r"<!--.*?-->", " ", body, flags=re.S)
    t = WIKILINK.sub(lambda w: w.group(3) or w.group(1), t)
    t = re.sub(r"[#>*_`|\[\]()~=-]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def build_data(wiki: Path, client: str | None, title: str | None, date: str) -> dict:
    raw: dict[str, tuple[dict, str]] = {}
    for p in discover(wiki):
        pid = p.relative_to(wiki).as_posix()
        place = placement(pid)
        if client and place["section"] in GROUP_FOLDERS and place["client"] != client:
            continue
        try:
            text = p.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        raw[pid] = split_frontmatter(text)

    vault = Vault({pid: {} for pid in raw}, {pid: title_of(fm, body, pid) for pid, (fm, body) in raw.items()})
    pages: dict[str, dict] = {}
    for pid, (fm, body) in raw.items():
        r = Renderer(vault, pid)
        page_title = vault.titles[pid]
        # the page header already shows the title: drop a leading H1 that only repeats it
        lead = re.match(r"\s*#\s+(.+?)\s*\n", body)
        if lead and title_of({}, lead.group(0), pid) == page_title:
            body = body[lead.end():]
        rendered = r.render(body)
        meta = {}
        for k, v in fm.items():
            if v in ("", [], None):
                continue
            vals = v if isinstance(v, list) else [v]
            shown = []
            for item in vals:
                for m in WIKILINK.finditer(str(item)):
                    hit = vault.resolve(m.group(1), pid) or (vault.resolve(m.group(3), pid) if m.group(3) else None)
                    if hit:
                        r.links.append(hit)
                # frontmatter is shown as plain text: reduce [[target|label]] to the page title or label
                shown.append(WIKILINK.sub(lambda m: vault.titles.get(
                    vault.resolve(m.group(1), pid) or (vault.resolve(m.group(3), pid) if m.group(3) else None) or "",
                    (m.group(3) or m.group(1)).strip()), str(item)))
            meta[k] = shown if isinstance(v, list) else shown[0]
        pages[pid] = {
            "id": pid, "title": page_title, "type": str(fm.get("type") or ""),
            **placement(pid), "meta": meta, "html": rendered, "text": plain_text(body)[:6000],
            "links": sorted(set(x for x in r.links if x != pid)), "broken": sorted(set(r.broken)), "backlinks": [],
        }
    for pid, page in pages.items():
        for target in page["links"]:
            pages[target]["backlinks"].append(pid)
    for page in pages.values():
        page["backlinks"].sort()

    log = []
    if (wiki / "_log.md").exists():
        for line in (wiki / "_log.md").read_text(encoding="utf-8", errors="replace").splitlines():
            m = LOG_HEADING.match(line)
            if m:
                log.append({"date": m.group(1), "op": m.group(2), "summary": m.group(3)})
    return {
        "title": title or (f"{client} wiki" if client else "Project wiki"),
        "built": date, "scope": client or "",
        "pages": [pages[k] for k in sorted(pages)],
        "log": log[-15:][::-1],
    }


# ---------------------------------------------------------------- page shell

def build_html(data: dict) -> str:
    here = Path(__file__).resolve().parent.parent / "assets"
    shell = (here / "site.html").read_text(encoding="utf-8")
    payload = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    # a literal "</script" or "<!--" inside the data must not end the data block
    payload = payload.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    return (shell.replace("{{TITLE}}", html.escape(data["title"]))
                 .replace("{{CSS}}", (here / "site.css").read_text(encoding="utf-8"))
                 .replace("{{JS}}", (here / "site.js").read_text(encoding="utf-8"))
                 .replace("{{DATA}}", payload))


# ---------------------------------------------------------------- serve: a live local view

def make_server(wiki: Path, client: str | None, title: str | None, port: int):
    """A local server that serves the site and rebuilds it when a wiki file changes.

    It binds to 127.0.0.1 only: the site holds the whole vault, so it is not offered to the network.
    """
    import http.server

    state = {"sig": None, "body": b""}

    def page() -> bytes:
        files = discover(wiki)
        sig = (len(files), max((p.stat().st_mtime_ns for p in files), default=0))
        if sig != state["sig"]:
            data = build_data(wiki, client, title, datetime.date.today().isoformat())
            state["body"], state["sig"] = build_html(data).encode("utf-8"), sig
        return state["body"]

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 (name set by http.server)
            if self.path.split("?")[0].split("#")[0] not in ("/", "/index.html"):
                self.send_error(404)
                return
            body = page()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    return http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)


# ---------------------------------------------------------------- install: put the viewer in the project

VENDORED = ("scripts/build_site.py", "assets/site.html", "assets/site.css", "assets/site.js")


def install(root: Path, wiki_arg: str) -> dict:
    """Copy this tool into <root>/.claude/wiki/ and, when the project has a package.json, add scripts.

    After this the project can show its wiki without the plugin: `npm run wiki`, or the python command.
    An existing script of the same name with a different command is left alone and reported.
    """
    import shlex
    import shutil

    src = Path(__file__).resolve().parent.parent
    dest = root / ".claude" / "wiki"
    copied = []
    for rel in VENDORED:
        target = dest / rel
        if target.resolve() == (src / rel).resolve():
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src / rel, target)
        copied.append(str(target.relative_to(root)))

    base = "python3 .claude/wiki/scripts/build_site.py --wiki " + shlex.quote(wiki_arg)
    commands = {"wiki": base + " --serve --open", "wiki:build": base + " --out ./wiki-site"}
    report = {"installed": str(dest), "copied": copied, "start": commands["wiki"], "build": commands["wiki:build"],
              "package_json": "none", "scripts_added": [], "scripts_kept": [], "gitignore": "unchanged"}

    pkg = root / "package.json"
    if pkg.is_file():
        text = pkg.read_text(encoding="utf-8")
        try:
            data = json.loads(text)
        except json.JSONDecodeError as e:
            report["package_json"] = f"not changed: package.json is not valid JSON ({e})"
            data = None
        if isinstance(data, dict):
            indent = re.search(r'^([ \t]+)"', text, re.M)
            scripts = data.setdefault("scripts", {})
            if not isinstance(scripts, dict):
                report["package_json"] = "not changed: `scripts` is not an object"
            else:
                for name, cmd in commands.items():
                    if name not in scripts:
                        scripts[name] = cmd
                        report["scripts_added"].append(name)
                    elif scripts[name] != cmd:
                        report["scripts_kept"].append(name)
                if report["scripts_added"]:
                    pkg.write_text(json.dumps(data, indent=indent.group(1) if indent else 2, ensure_ascii=False) + ("\n" if text.endswith("\n") else ""), encoding="utf-8")
                report["package_json"] = "updated" if report["scripts_added"] else "already had the scripts" if not report["scripts_kept"] else "not changed"

    ignore = root / ".gitignore"
    if ignore.is_file():
        lines = ignore.read_text(encoding="utf-8")
        if not re.search(r"^/?wiki-site/?\s*$", lines, re.M):
            ignore.write_text(lines + ("" if lines.endswith("\n") or not lines else "\n") + "\n# Built copy of the wiki (npm run wiki:build)\nwiki-site/\n", encoding="utf-8")
            report["gitignore"] = "added wiki-site/"
    return report


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--wiki", default="./wiki")
    ap.add_argument("--out", default="./wiki-site")
    ap.add_argument("--client", default=None, help="limit to one client/project folder (plus shared sections)")
    ap.add_argument("--title", default=None)
    ap.add_argument("--date", default=datetime.date.today().isoformat(), help="build date shown on the site")
    ap.add_argument("--open", action="store_true", help="open the result in the default browser")
    ap.add_argument("--serve", nargs="?", const=4173, type=int, default=None, metavar="PORT",
                    help="serve the site at http://127.0.0.1:PORT (default 4173) and rebuild when the wiki changes; writes no file")
    ap.add_argument("--install", metavar="PROJECT_ROOT", default=None,
                    help="copy this tool into PROJECT_ROOT/.claude/wiki/ and add `wiki` scripts to its package.json, if it has one")
    a = ap.parse_args()

    if a.install:
        root = Path(a.install).resolve()
        if not root.is_dir():
            print(f"error: project folder not found: {root}", file=sys.stderr)
            return 2
        print(json.dumps(install(root, a.wiki)))
        return 0

    wiki = Path(a.wiki).resolve()
    if not wiki.is_dir():
        print(f"error: wiki directory not found: {wiki}", file=sys.stderr)
        return 2

    if a.serve is not None:
        import webbrowser
        try:
            server = make_server(wiki, a.client, a.title, a.serve)
        except OSError as e:
            print(f"error: cannot listen on port {a.serve}: {e}. Pass another port: --serve 4174", file=sys.stderr)
            return 2
        url = f"http://127.0.0.1:{server.server_address[1]}/"
        print(json.dumps({"serving": url, "wiki": str(wiki), "stop": "Ctrl+C"}), flush=True)
        if a.open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
        return 0

    data = build_data(wiki, a.client, a.title, a.date)
    if not data["pages"]:
        print(f"error: no pages found under {wiki}" + (f" for client {a.client}" if a.client else ""), file=sys.stderr)
        return 2
    out = Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    target = out / "index.html"
    target.write_text(build_html(data), encoding="utf-8")
    broken = sum(len(p["broken"]) for p in data["pages"])
    print(json.dumps({"out": str(target), "pages": len(data["pages"]), "links": sum(len(p["links"]) for p in data["pages"]),
                      "broken_links": broken, "bytes": target.stat().st_size, "scope": data["scope"] or "all"}))
    if a.open:
        import webbrowser
        webbrowser.open(target.as_uri())
    return 0


if __name__ == "__main__":
    sys.exit(main())
