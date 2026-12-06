#!/usr/bin/env python3
"""Choose pictures of the work in progress, prepare them for upload, and record the upload.

Three steps, each a subcommand. All files go under <RUN_DIR>/tracker/shots/, which is inside the
project (the Artifact tool uploads only from the working directory) and git-ignored with the run.

  select  --run RUN_DIR --src DIR [--src DIR ...] [--pattern REGEX] [--one-width wide]
          [--drop-state NAME ...] [--screen-order a,b,c] [--max N] [--newest-per-name]
      Finds pictures, drops exact duplicates, and writes reduced copies for review plus
      chosen.json. Look at the review copies before going on. With --newest-per-name, of
      pictures that share a file name only the one written last is kept (a later --src wins a
      tie); use it when the folders are several worktrees that drew the same screens.

  stage   --run RUN_DIR
      Copies the chosen pictures and their thumbnails to short names (f01.png, t01.png) and
      prints the upload batches, at most 25 paths each, relative to the project.

  record  --run RUN_DIR --ids FILE [--captions FILE] [--ws WS-n]
      Joins the asset ids from the upload results with the chosen pictures and writes
      <RUN_DIR>/tracker/screenshots.json, which sync.py puts into the state document.
      Then removes the staged copies.

The ids file holds the text of the upload results, or lines of "<name> <id>" such as
"f01 533ebdc6c9d4c905c59ae65af1791d9a".

The captions file is JSON: {"<screen>": {"title": "Orders", "caption": "One sentence."}}.
A screen without an entry gets its file name as the title and no caption.

The default --pattern reads names like "<screen>-<state>-<light|dark>-<wide|desktop|phone>".
Give your own regular expression with the named groups screen, state, theme and width (any of
them may be missing) when the project names its pictures differently.

A picture found inside a swarm worktree is marked with who took it: "WS-<n>" inside a
workstream's worktree (.claude/worktrees/swarm-<slug>-ws-<n>/), "the final gate" inside the
integration worktree (.claude/worktrees/swarm-<slug>-_integration/). `select` and `record` print
the counts under "taken_by", and `record` without --ws puts the mark in each picture's "ws".
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common  # noqa: E402

KINDS = (".png", ".jpg", ".jpeg", ".webp")
DEFAULT_PATTERN = (r"^(?P<screen>.+?)-(?P<state>[A-Za-z0-9_]+)-(?P<theme>light|dark)"
                   r"-(?P<width>wide|desktop|phone|tablet)$")
BATCH = 25
# A swarm worktree's folder name, as swarm.mjs makes it (lib/git.mjs, `names`).
WORKTREE = re.compile(r"^swarm-.+-(ws-\d+|_integration)$", re.IGNORECASE)


def taken_by(path):
    """'WS-<n>' or 'the final gate' when the picture is inside a swarm worktree; '' otherwise."""
    parts = os.path.abspath(path).split(os.sep)
    for k in range(2, len(parts)):
        if parts[k - 2] == ".claude" and parts[k - 1] == "worktrees":
            m = WORKTREE.match(parts[k])
            if m:
                tree = m.group(1).lower()
                return "the final gate" if tree == "_integration" else tree.upper()
    return ""


def count_by(rows, key):
    counts = {}
    for r in rows:
        name = r.get(key) or "other"
        counts[name] = counts.get(name, 0) + 1
    return counts


def sha1(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def pixel_size(path):
    """(width, height) from the file header, for PNG; None for other kinds."""
    with open(path, "rb") as f:
        head = f.read(24)
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")
    return None


def reduce_copy(src, dst, longest):
    """Write a copy whose longest side is `longest` pixels. Returns the tool used, or None."""
    if shutil.which("sips"):
        r = subprocess.run(["sips", "-Z", str(longest), src, "--out", dst], capture_output=True)
        if r.returncode == 0 and os.path.exists(dst):
            return "sips"
    for tool in ("magick", "convert"):
        if shutil.which(tool):
            r = subprocess.run([tool, src, "-resize", "%dx%d>" % (longest, longest), dst],
                               capture_output=True)
            if r.returncode == 0 and os.path.exists(dst):
                return tool
    try:
        from PIL import Image
        im = Image.open(src)
        im.thumbnail((longest, longest))
        im.save(dst)
        return "PIL"
    except Exception:
        return None


def paths(run, work):
    shots = os.path.join(work, "shots")
    return {
        "shots": shots,
        "review": os.path.join(shots, "review"),
        "thumbs": os.path.join(shots, "thumbs"),
        "upload": os.path.join(shots, "upload"),
        "chosen": os.path.join(shots, "chosen.json"),
        "map": os.path.join(shots, "upload-map.json"),
        "uploaded": os.path.join(shots, "uploaded.json"),
        "list": os.path.join(work, "screenshots.json"),
    }


def cmd_select(a, run, project, p):
    pattern = re.compile(a.pattern or DEFAULT_PATTERN)
    found = []
    for src in a.src:
        src = os.path.abspath(src)
        if not os.path.isdir(src):
            common.fail("picture folder not found: %s" % src)
        for root, _, names in os.walk(src):
            for name in sorted(names):
                if name.lower().endswith(KINDS):
                    found.append(os.path.join(root, name))
    if not found:
        common.fail("no pictures under %s" % ", ".join(a.src), 1)

    items = []
    for path in found:
        stem = os.path.splitext(os.path.basename(path))[0]
        m = pattern.match(stem)
        g = m.groupdict() if m else {}
        items.append({
            "file": os.path.basename(path), "src": path,
            "screen": g.get("screen") or stem, "state": g.get("state") or "",
            "theme": g.get("theme") or "", "width": g.get("width") or "",
            "named": bool(m), "taken_by": taken_by(path),
        })
    chosen, seen, dropped = [], set(), {"duplicate": 0, "other_width": 0, "state": 0}
    if a.newest_per_name:
        # Several worktrees draw the same screens: keep the picture written last under each name.
        # Items are in --src order, so on equal times the later folder wins.
        newest = {}
        for k, i in enumerate(items):
            rank = (os.path.getmtime(i["src"]), k)
            if i["file"] not in newest or rank > newest[i["file"]][0]:
                newest[i["file"]] = (rank, i)
        kept = [i for _, i in sorted(newest.values(), key=lambda v: v[0][1])]
        dropped["older_same_name"] = len(items) - len(kept)
        items = kept
    have = {(i["screen"], i["state"], i["theme"], i["width"]) for i in items}
    drop_states = set(a.drop_state or [])
    # Of two byte-identical pictures, keep the one whose name follows the pattern.
    for i in sorted(items, key=lambda i: not i["named"]):
        if i["state"] in drop_states:
            dropped["state"] += 1
            continue
        if a.one_width and i["width"] and i["width"] != a.one_width and \
                (i["screen"], i["state"], i["theme"], a.one_width) in have:
            dropped["other_width"] += 1
            continue
        digest = sha1(i["src"])
        if digest in seen:
            dropped["duplicate"] += 1
            continue
        seen.add(digest)
        i["sha1"] = digest
        size = pixel_size(i["src"])
        if size:
            i["w"], i["h"] = size
        i["bytes"] = os.path.getsize(i["src"])
        i["taken_at"] = datetime.datetime.fromtimestamp(
            os.path.getmtime(i["src"]), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        chosen.append(i)
    # Screens in the order given, then in the order found. Within a screen the main state comes
    # first, then the other states by name, each with light before dark.
    order = {}
    for name in (a.screen_order or "").split(","):
        if name.strip():
            order.setdefault(name.strip(), len(order))
    for i in chosen:
        order.setdefault(i["screen"], len(order))
    first = {"loaded": 0, "list": 0, "default": 0, "": 0}
    chosen.sort(key=lambda i: (order[i["screen"]], first.get(i["state"], 1), i["state"],
                               i["theme"] != "light", i["width"]))
    if a.max and len(chosen) > a.max:
        dropped["over_max"] = len(chosen) - a.max
        chosen = chosen[:a.max]

    for d in (p["review"], p["thumbs"]):
        shutil.rmtree(d, ignore_errors=True)
        os.makedirs(d)
    tool = None
    for i in chosen:
        tool = reduce_copy(i["src"], os.path.join(p["review"], i["file"]), 800) or tool
        made = reduce_copy(i["src"], os.path.join(p["thumbs"], i["file"]), 360)
        i["thumb"] = bool(made)
    json.dump(chosen, open(p["chosen"], "w"), indent=1)

    sizes = sorted({"%dx%d" % (i["w"], i["h"]) for i in chosen if "w" in i})
    out = {"kind": "ok", "found": len(found), "chosen": len(chosen), "dropped": dropped,
           "unnamed": len([i for i in chosen if not i["named"]]),
           "pixel_sizes": sizes, "full_bytes": sum(i["bytes"] for i in chosen),
           "taken_by": count_by(chosen, "taken_by"),
           "resize_tool": tool, "review_dir": p["review"], "chosen_file": p["chosen"]}
    if not tool:
        out["warning"] = ("no resize tool (sips, ImageMagick or Pillow); the full pictures "
                          "will stand in for thumbnails and there are no review copies")
        out["review_dir"] = None
    if len(sizes) > 1:
        out["note"] = "pictures differ in pixel size; the gallery frame uses one --shot-size"
    print(json.dumps(out, indent=1))
    return 0


def cmd_stage(a, run, project, p):
    chosen = common.read_json(p["chosen"], None)
    if chosen is None:
        common.fail("run `select` first; %s is missing" % p["chosen"], 1)
    uploaded = common.read_json(p["uploaded"], {})      # sha1 -> {"asset":…, "thumb":…}
    todo = [i for i in chosen if i["sha1"] not in uploaded]
    shutil.rmtree(p["upload"], ignore_errors=True)
    os.makedirs(p["upload"])
    mapping, full, small = {}, [], []
    for n, i in enumerate(todo, 1):
        ext = os.path.splitext(i["file"])[1].lower()
        name = "f%02d%s" % (n, ext)
        shutil.copy(i["src"], os.path.join(p["upload"], name))
        mapping["f%02d" % n] = i["sha1"]
        full.append(os.path.relpath(os.path.join(p["upload"], name), project))
        thumb = os.path.join(p["thumbs"], i["file"])
        if i.get("thumb") and os.path.exists(thumb):
            tname = "t%02d%s" % (n, ext)
            shutil.copy(thumb, os.path.join(p["upload"], tname))
            mapping["t%02d" % n] = i["sha1"]
            small.append(os.path.relpath(os.path.join(p["upload"], tname), project))
    json.dump(mapping, open(p["map"], "w"), indent=1)
    every = full + small
    if any(q.startswith("..") for q in every):
        common.fail("the staging folder is outside the project; uploads need paths inside it")
    batches = [every[i:i + BATCH] for i in range(0, len(every), BATCH)]
    print(json.dumps({"kind": "ok", "to_upload": len(todo), "already_uploaded":
                      len(chosen) - len(todo), "files": len(every),
                      "bytes": sum(os.path.getsize(os.path.join(project, q)) for q in every),
                      "run_from": project, "batches": batches}, indent=1))
    return 0


def cmd_record(a, run, project, p):
    chosen = common.read_json(p["chosen"], None)
    mapping = common.read_json(p["map"], None)
    if chosen is None or mapping is None:
        common.fail("run `select` and `stage` first", 1)
    text = open(a.ids).read()
    ids = {}
    for m in re.finditer(r"\b([ft]\d{2,})\.\w+\"?[^\n]*?\(id ([0-9a-f]{32})\)", text):
        ids[m.group(1)] = m.group(2)
    for m in re.finditer(r"(?m)^\s*([ft]\d{2,})\s+([0-9a-f]{32})\s*$", text):
        ids[m.group(1)] = m.group(2)
    uploaded = common.read_json(p["uploaded"], {})
    missing = []
    for key, digest in mapping.items():
        if key not in ids:
            missing.append(key)
            continue
        slot = uploaded.setdefault(digest, {})
        slot["asset" if key.startswith("f") else "thumb"] = ids[key]
    json.dump(uploaded, open(p["uploaded"], "w"), indent=1)

    captions = common.read_json(a.captions, {}) if a.captions else {}
    rows = []
    for i in chosen:
        got = uploaded.get(i["sha1"], {})
        if not got.get("asset"):
            continue
        c = captions.get(i["screen"], {})
        row = {
            "n": len(rows) + 1,
            "asset": got["asset"],
            "file": i["file"],
            "title": c.get("title") or i["screen"].replace("-", " ").replace("_", " ").capitalize(),
            "state": i["state"].replace("_", " "),
            "theme": ("%s theme" % i["theme"]) if i["theme"] else "",
            "caption": c.get("caption", ""),
            "ws": a.ws or i.get("taken_by", ""),
            "taken_at": i["taken_at"],
        }
        if got.get("thumb"):
            row["thumb"] = got["thumb"]
        rows.append(row)
    json.dump(rows, open(p["list"], "w"), indent=1)
    if not missing:
        shutil.rmtree(p["upload"], ignore_errors=True)
    print(json.dumps({"kind": "ok" if not missing else "incomplete", "rows": len(rows),
                      "taken_by": count_by(rows, "ws"),
                      "missing_ids": missing, "list": p["list"],
                      "bytes": os.path.getsize(p["list"]),
                      "next": "run sync.py, then save state.json to the artifact"}, indent=1))
    return 0 if not missing else 1


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("select", "stage", "record"):
        s = sub.add_parser(name)
        s.add_argument("--run", required=True)
        s.add_argument("--project")
        s.add_argument("--work")
        if name == "select":
            s.add_argument("--src", action="append", required=True)
            s.add_argument("--pattern")
            s.add_argument("--one-width")
            s.add_argument("--drop-state", action="append")
            s.add_argument("--max", type=int)
            s.add_argument("--screen-order")
            s.add_argument("--newest-per-name", action="store_true")
        if name == "record":
            s.add_argument("--ids", required=True)
            s.add_argument("--captions")
            s.add_argument("--ws")
    a = ap.parse_args()
    run = common.run_dir(a.run)
    project = common.project_dir(run, a.project)
    p = paths(run, common.work_dir(run, a.work))
    os.makedirs(p["shots"], exist_ok=True)
    return {"select": cmd_select, "stage": cmd_stage, "record": cmd_record}[a.cmd](a, run, project, p)


if __name__ == "__main__":
    sys.exit(main())
