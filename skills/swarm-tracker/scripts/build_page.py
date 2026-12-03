#!/usr/bin/env python3
"""Fill the tracker page template and write the store documents for the first save.

Writes into <RUN_DIR>/tracker/:
  index.html             the page, for reading and later edits
  docs/index.doc.json    {"text": <page>}          -> files/index.html
  docs/meta.doc.json     {"title": <title>}        -> dash/meta
  docs/dataset.doc.json  the saved-rows source     -> datasets/state
  docs/params.doc.json   the page filters          -> dash/params

Usage: build_page.py --run RUN_DIR --title "Billing swarm run"
                     [--screens-note TEXT] [--shot-size 1280x860] [--from FILE] [--work DIR]

--screens-note  one or two sentences that say what the pictures show and where they came from.
--shot-size     pixel size of the pictures, used for the gallery's frame. Default 1280x800.
--from          start from this page instead of the template, for example the live page pulled
                from the store. Placeholders it no longer has are left alone.
"""
import argparse
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common  # noqa: E402

TEMPLATE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        "assets", "page.html")
DEFAULT_NOTE = "Pictures of the work in progress, taken by the run's own tests."
LIMIT = 256 * 1024


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True)
    ap.add_argument("--title", required=True)
    ap.add_argument("--screens-note", default=DEFAULT_NOTE)
    ap.add_argument("--shot-size", default="1280x800")
    ap.add_argument("--from", dest="source")
    ap.add_argument("--work")
    a = ap.parse_args()

    run = common.run_dir(a.run)
    work = common.work_dir(run, a.work)
    docs = os.path.join(work, "docs")
    os.makedirs(docs, exist_ok=True)

    m = re.match(r"^(\d+)\s*[xX/]\s*(\d+)$", a.shot_size.strip())
    if not m:
        common.fail("--shot-size must look like 1280x860")
    page = open(a.source or TEMPLATE).read()
    for key, value in (("{{TITLE}}", html.escape(a.title)),
                       ("{{SCREENS_NOTE}}", html.escape(a.screens_note.strip())),
                       ("{{SHOT_W}}", m.group(1)), ("{{SHOT_H}}", m.group(2))):
        page = page.replace(key, value)

    problems = []
    left = sorted(set(re.findall(r"\{\{[A-Z_]+\}\}", page)))
    if left:
        problems.append("unfilled placeholders: %s" % ", ".join(left))
    markup = page[:page.index("<script>")] if "<script>" in page else page
    if re.search(r"\son\w+\s*=", markup):
        problems.append("inline on...= handler in the markup; attach listeners in the script")
    if " — " in page:
        problems.append("spaced em dash in the page text")
    size = len(json.dumps({"text": page}).encode())
    if size > LIMIT:
        problems.append("page document is %d bytes, over the store's 256 KB cap" % size)
    script_ok = None
    if shutil.which("node") and "<script>" in page:
        body = page[page.index("<script>") + 8:page.rindex("</script>")]
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
            f.write("const dash = {}; const d3 = {};\n(function () {\n" + body + "\n});\n")
            name = f.name
        r = subprocess.run(["node", "--check", name], capture_output=True, text=True)
        os.unlink(name)
        script_ok = r.returncode == 0
        if not script_ok:
            problems.append("script does not parse: %s" % r.stderr.strip().splitlines()[-1:])

    open(os.path.join(work, "index.html"), "w").write(page)
    json.dump({"text": page}, open(os.path.join(docs, "index.doc.json"), "w"))
    json.dump({"title": a.title}, open(os.path.join(docs, "meta.doc.json"), "w"))
    json.dump({"title": "Swarm run state",
               "description": "The run's phase, schedule and per-workstream progress, saved by "
                              "the orchestrating Claude session from the swarm's event log.",
               "source": {"kind": "store", "path": "data/swarm/run/state"}},
              open(os.path.join(docs, "dataset.doc.json"), "w"))
    json.dump({"status": "", "pick": "", "group": "level"},
              open(os.path.join(docs, "params.doc.json"), "w"))

    writes = [
        {"op": "set", "collection": "dash", "doc_id": "meta",
         "file_path": os.path.join(docs, "meta.doc.json")},
        {"op": "set", "collection": "dash", "doc_id": "params",
         "file_path": os.path.join(docs, "params.doc.json")},
        {"op": "set", "collection": "data/swarm/run", "doc_id": "state",
         "file_path": os.path.join(work, "state.json")},
        {"op": "set", "collection": "datasets", "doc_id": "state",
         "file_path": os.path.join(docs, "dataset.doc.json")},
        {"op": "set", "collection": "files", "doc_id": "index.html",
         "file_path": os.path.join(docs, "index.doc.json")},
    ]
    print(json.dumps({"kind": "ok" if not problems else "problems", "problems": problems,
                      "page": os.path.join(work, "index.html"), "page_doc_bytes": size,
                      "script_parses": script_ok, "first_batch_writes": writes}, indent=1))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())
