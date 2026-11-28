---
name: wiki-site
description: "Build a browsable, read-only site from the wiki: one self-contained HTML file with an overview dashboard, navigation, search, sortable lists, backlinks and a link graph. No Obsidian and no network needed to read it."
disable-model-invocation: true
---

You build a read-only view of the wiki for people who do not use Obsidian: a client, a project
manager, anyone you can send a file to. The Markdown vault stays the record; the site is generated
from it and never edited by hand.

## Inputs

- `wiki-dir` (optional, default `./wiki`, or the wiki root the project's CLAUDE.md names).
- `out` (optional, default `./wiki-site`) — folder that receives `index.html`.
- `client` (optional) — limit the site to one client, project, team or domain folder. Shared sections
  (platforms, the org section, the log) stay in.
- `title` (optional) — shown in the header. Default: "Project wiki", or "{client} wiki" when scoped.
- `open` (optional, default `false`) — open the result in the browser when done.
- `serve` (optional) — instead of writing a file, start a local live view (default port 4173).

## Build

Run the generator. Do not modify this command or render pages yourself: the script escapes every
page before it reaches the browser, and wiki pages hold text from emails and client documents.

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/skills/wiki-site/scripts/build_site.py" --wiki <wiki-dir> --out <out> [--client <slug>] [--title "<title>"]
```

It prints one JSON line: the output path, page count, link count, broken-link count and file size.
Exit code 2 means the wiki folder is missing or holds no pages for that scope; report the message
and stop. It needs Python 3.9 or later and nothing else.

With `open: true`, add `--open` to the command; it opens the result in the default browser.

### A live view instead of a file

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/skills/wiki-site/scripts/build_site.py" --wiki <wiki-dir> --serve [port] --open
```

This serves the site at `http://127.0.0.1:4173` (or the port given), writes no file, and rebuilds
when a wiki page changes: the reader refreshes the browser to see the edit. It listens on this
machine only. It runs until stopped, so start it in the background and tell the user the address and
how to stop it. Use it when someone wants to browse while the wiki is being edited; build a file
when the copy is to be sent or published.

### Putting the viewer in the project

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/skills/wiki-site/scripts/build_site.py" --wiki <wiki-dir> --install <project-root>
```

This copies the generator into `<project-root>/.claude/wiki/`, so the project can show its wiki
without this plugin installed. If the project root has a `package.json`, it adds two scripts —
`wiki` (start the live view and open it) and `wiki:build` (write `./wiki-site/index.html`) — and
leaves an existing script of the same name alone. It adds `wiki-site/` to `.gitignore` if that file
exists. It prints what it did as one JSON line; relay any script it kept instead of replacing.
`/wiki:init` runs this for a new wiki.

## What the reader gets

- **Overview** — page counts by type, open questions, open critical and high gaps, and per workspace
  a bar of features by decision status and gaps by severity; then recent activity from `_log.md`.
- **Pages** — the rendered page with its status, decision, severity and priority as chips; a
  properties panel; a graph of the pages it links to and from; the list of pages that link to it.
- **Lists** — every page of a type as a sortable, filterable table. **Search** covers titles,
  frontmatter and body text. **Broken links** lists wiki-links that name no page.
- Light and dark themes: the page starts in the reader's system theme, and a button in the header
  switches it and remembers the choice. It works on a phone and prints cleanly.

The file loads nothing from the network, so it can be opened from disk, emailed, or served as a
static file by any host.

## After building

Tell the user where the file is, how many pages it holds, and the broken-link count. If there are
broken links, say that `/wiki:lint` lists them with fixes. Then:

- The site is a snapshot. Rebuild after the wiki changes; say so if the user plans to share it.
- **Before the user sends or publishes it, remind them once that it contains the whole vault in
  scope** — internal estimates, open questions and decision notes included. For a client-facing copy,
  build with `client` set, and check the scope with them. Publishing is their decision; do not upload
  or deploy the file yourself unless they ask.
- Append a log entry at the end of `wiki/_log.md`:

```markdown
## {today} — wiki-site — Built site: {N} pages ({scope})

- Output: {out}/index.html · {size} · {N} broken links
```

## Limits

- Images and attachments are not embedded; an image shows as its alt text.
- A link written the wrong way round (`[[feature|budget-management]]`) is followed by its label.
- Raw HTML in a page is shown as text, not rendered.
- Tests: `python3 "${CLAUDE_PLUGIN_ROOT}/skills/wiki-site/scripts/test_build_site.py"`.
