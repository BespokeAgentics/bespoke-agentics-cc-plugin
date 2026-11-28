#!/usr/bin/env python3
"""Tests for build_site.py. Run: python3 skills/wiki-site/scripts/test_build_site.py

The site shows text that came from meetings, emails and client documents, so most of these
tests are about what must never reach the page as live markup.
"""

import json, re, subprocess, sys, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import build_site as bs  # noqa: E402

VAULT = {
    "_log.md": "# Log\n\n## 2026-11-01 — wiki-init — Vault initialized\n\n- body\n\n## 2026-11-20 — ingest-meeting — acme: kickoff\n",
    "_schema/SCHEMA.md": "# Schema\n",
    "_schema/templates/gap.md": "---\ntype: gap\nstatus: # open|resolved\n---\n# Gap Title\n",
    ".obsidian/app.md": "# should be skipped\n",
    "clients/acme/features/budget-management.md": (
        "---\ntitle: \"Budget Management\"\ntype: feature\nclient: acme\ndecision: custom\npriority: P1\n"
        "tags: [budget, finance]\nrelated:\n  - \"[[dynamic-discounting]]\"\nsources: [\"[[meeting|kickoff]]\"]\n---\n"
        "# Budget Management\n\nSee [[dynamic-discounting|the discounting gap]] and [[kickoff]].\n\n"
        "| Field | Link |\n|---|---|\n| Gap | [[dynamic-discounting|Discounting]] |\n| Code | `a|b` |\n\n"
        "- [ ] open task\n- [x] done task\n  - nested item\n\n1. first\n2. second\n\n"
        "> [!warning] Careful\n> quoted text\n\n```js\n<script>alert('in code')</script>\n```\n"),
    "clients/acme/gaps/dynamic-discounting.md": (
        "---\ntype: gap\nclient: acme\nstatus: open\nseverity: critical\n---\n# Gap: Dynamic Discounting\n\n"
        "Blocks [[budget-management]]. Missing: [[no-such-page]].\n\n"
        "<script>alert('xss')</script>\n\n<img src=x onerror=alert(1)>\n\n"
        "[click](javascript:alert(1)) and [safe](https://example.com/a?b=1&c=2) and [data](data:text/html,x)\n\n"
        "Ends the data block? </script><script>alert(2)</script> <!-- hidden comment -->\n"),
    "clients/acme/meetings/kickoff.md": "---\ntype: meeting\nclient: acme\nmeeting-date: 2026-11-20\n---\n\nDiscussed [[feature|budget-management]] (reversed link).\n",
    "clients/beta/features/budget-management.md": "---\ntype: feature\nclient: beta\n---\n# Beta Budget\n\nLinks to [[dynamic-discounting]].\n",
    "platforms/salesforce/overview.md": "# Salesforce Overview\n\nPlain page, no frontmatter. Visit https://example.org/docs.\n",
}


def make_vault() -> Path:
    root = Path(tempfile.mkdtemp()) / "wiki"
    for rel, text in VAULT.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    return root


class BuildSite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.wiki = make_vault()
        cls.data = bs.build_data(cls.wiki, None, None, "2026-11-28")
        cls.pages = {p["id"]: p for p in cls.data["pages"]}
        cls.html = bs.build_html(cls.data)

    def page(self, suffix):
        return next(p for k, p in self.pages.items() if k.endswith(suffix))

    def test_discovery_skips_templates_and_dot_folders(self):
        self.assertEqual(len(self.pages), 7)
        self.assertFalse(any("templates" in k or ".obsidian" in k for k in self.pages))

    def test_frontmatter_scalars_lists_and_comments(self):
        fm, body = bs.split_frontmatter("---\ntitle: \"A: B\"\nstatus: # open|resolved\ntags: [a, b]\nrelated:\n  - x\n  - y\npriority: P1 # note\n---\nbody")
        self.assertEqual(fm["title"], "A: B")
        self.assertEqual(fm["status"], "")
        self.assertEqual(fm["tags"], ["a", "b"])
        self.assertEqual(fm["related"], ["x", "y"])
        self.assertEqual(fm["priority"], "P1")
        self.assertEqual(body, "body")

    def test_title_placement_and_type(self):
        p = self.page("acme/features/budget-management.md")
        self.assertEqual((p["title"], p["type"], p["section"], p["client"], p["folder"]), ("Budget Management", "feature", "clients", "acme", "features"))
        self.assertEqual(self.page("salesforce/overview.md")["title"], "Salesforce Overview")
        self.assertEqual(self.page("gaps/dynamic-discounting.md")["title"], "Gap: Dynamic Discounting")

    def test_leading_h1_that_repeats_the_title_is_dropped(self):
        self.assertNotIn("<h1", self.page("acme/features/budget-management.md")["html"])

    def test_wikilinks_resolve_and_backlinks_are_recorded(self):
        feature, gap = self.page("acme/features/budget-management.md"), self.page("gaps/dynamic-discounting.md")
        self.assertIn(gap["id"], feature["links"])
        self.assertIn(feature["id"], gap["backlinks"])
        self.assertIn('href="#/clients/acme/gaps/dynamic-discounting.md">the discounting gap</a>', feature["html"])

    def test_ambiguous_name_prefers_the_same_client(self):
        gap = self.page("gaps/dynamic-discounting.md")
        self.assertIn("clients/acme/features/budget-management.md", gap["links"])
        self.assertNotIn("clients/beta/features/budget-management.md", gap["links"])

    def test_reversed_link_follows_the_label(self):
        meeting = self.page("meetings/kickoff.md")
        self.assertIn("clients/acme/features/budget-management.md", meeting["links"])
        self.assertEqual(meeting["broken"], [])

    def test_broken_link_is_marked_not_linked(self):
        gap = self.page("gaps/dynamic-discounting.md")
        self.assertEqual(gap["broken"], ["no-such-page"])
        self.assertIn('<span class="broken"', gap["html"])

    def test_frontmatter_links_are_counted_and_shown_as_text(self):
        feature = self.page("acme/features/budget-management.md")
        self.assertIn("clients/acme/meetings/kickoff.md", feature["links"])
        self.assertNotIn("[[", str(feature["meta"]))

    def test_table_keeps_pipes_inside_links_and_code(self):
        h = self.page("acme/features/budget-management.md")["html"]
        self.assertIn(">Discounting</a></td>", h)
        self.assertIn("<code>a|b</code>", h)
        self.assertEqual(h.count("<th>"), 2)

    def test_lists_tasks_callouts_and_code(self):
        h = self.page("acme/features/budget-management.md")["html"]
        self.assertIn('<span class="task">☐</span> open task', h)
        self.assertIn("<ul><li>nested item</li></ul>", h)
        self.assertIn("<ol><li>first</li><li>second</li></ol>", h)
        self.assertIn('class="callout callout-warning"', h)
        self.assertIn("&lt;script&gt;alert(&#x27;in code&#x27;)&lt;/script&gt;", h)

    def test_raw_html_in_a_page_is_escaped(self):
        h = self.page("gaps/dynamic-discounting.md")["html"]
        self.assertNotIn("<script", h)
        self.assertNotIn("<img", h)
        self.assertIn("&lt;script&gt;alert('xss')&lt;/script&gt;", h)
        self.assertNotIn("hidden comment", h)

    def test_only_http_and_mailto_links_become_links(self):
        h = self.page("gaps/dynamic-discounting.md")["html"]
        self.assertNotIn('href="javascript:', h)
        self.assertNotIn('href="data:', h)
        self.assertIn('href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer"', h)
        self.assertIn('<a href="https://example.org/docs"', self.page("salesforce/overview.md")["html"])

    def test_page_text_cannot_close_the_data_block(self):
        block = re.search(r'<script type="application/json" id="wiki-data">(.*?)</script>', self.html, re.S).group(1)
        self.assertNotIn("<", block)
        self.assertEqual(len(json.loads(block)["pages"]), 7)
        self.assertEqual(self.html.count("<script"), 3)  # the theme script, the data block and the app script; nothing from a page

    def test_output_is_self_contained(self):
        self.assertNotRegex(self.html, r'<(script|link|img|iframe)[^>]+(src|href)\s*=\s*["\']?https?:')
        self.assertIn("default-src 'none'", self.html)
        self.assertNotIn("{{", self.html.split('id="wiki-data"')[0])

    def test_log_is_newest_first(self):
        self.assertEqual([e["op"] for e in self.data["log"]], ["ingest-meeting", "wiki-init"])

    def test_client_scope_keeps_shared_sections(self):
        ids = [p["id"] for p in bs.build_data(self.wiki, "acme", None, "2026-11-28")["pages"]]
        self.assertFalse(any("clients/beta" in i for i in ids))
        self.assertTrue(any(i.startswith("platforms/") for i in ids))

    def test_same_input_gives_identical_bytes(self):
        self.assertEqual(self.html, bs.build_html(bs.build_data(self.wiki, None, None, "2026-11-28")))

    def test_cli_writes_one_file_and_reports(self):
        out = Path(tempfile.mkdtemp())
        r = subprocess.run([sys.executable, str(HERE / "build_site.py"), "--wiki", str(self.wiki), "--out", str(out), "--date", "2026-11-28"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        report = json.loads(r.stdout)
        self.assertEqual((report["pages"], report["broken_links"]), (7, 1))
        self.assertEqual([p.name for p in out.iterdir()], ["index.html"])

    def test_cli_fails_clearly_on_a_missing_vault(self):
        r = subprocess.run([sys.executable, str(HERE / "build_site.py"), "--wiki", "/nonexistent/wiki"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)
        self.assertIn("wiki directory not found", r.stderr)


class ThemeToggle(unittest.TestCase):
    def test_page_has_a_toggle_and_sets_the_theme_before_paint(self):
        page = bs.build_html(bs.build_data(make_vault(), None, None, "2026-11-28"))
        head = page.split("</head>")[0]
        self.assertIn('localStorage.getItem("wiki-theme")', head)
        self.assertIn('setAttribute("data-theme"', head)
        self.assertIn('<button id="theme"', page)
        self.assertIn(':root[data-theme="dark"]', page)
        self.assertIn(":root:not([data-theme])", page)  # still follows the system when scripts are off


class Serve(unittest.TestCase):
    def test_serves_the_site_and_rebuilds_when_a_page_changes(self):
        import threading, time, urllib.request, urllib.error
        wiki = make_vault()
        server = bs.make_server(wiki, None, None, 0)
        self.assertEqual(server.server_address[0], "127.0.0.1")
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            first = urllib.request.urlopen(url + "/").read().decode()
            self.assertIn("Budget Management", first)
            self.assertNotIn("Brand New Page", first)
            time.sleep(0.01)
            (wiki / "platforms" / "new-page.md").write_text("# Brand New Page\n\nJust added.\n")
            second = urllib.request.urlopen(url + "/index.html").read().decode()
            self.assertIn("Brand New Page", second)
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(url + "/../../etc/passwd")
            self.assertEqual(ctx.exception.code, 404)
        finally:
            server.shutdown()
            server.server_close()


class Install(unittest.TestCase):
    def project(self, package=None, gitignore=None):
        root = Path(tempfile.mkdtemp())
        if package is not None:
            (root / "package.json").write_text(package)
        if gitignore is not None:
            (root / ".gitignore").write_text(gitignore)
        return root

    def test_copies_the_tool_and_it_runs_from_the_project(self):
        root = self.project()
        report = bs.install(root, "./wiki")
        self.assertEqual(len(report["copied"]), 4)
        self.assertEqual(report["package_json"], "none")
        vault = make_vault()
        r = subprocess.run([sys.executable, str(root / ".claude/wiki/scripts/build_site.py"), "--wiki", str(vault), "--out", str(root / "out"), "--date", "2026-11-28"],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((root / "out" / "index.html").is_file())

    def test_adds_scripts_and_keeps_the_rest_of_package_json(self):
        root = self.project('{\n\t"name": "app",\n\t"scripts": {\n\t\t"dev": "vite"\n\t},\n\t"private": true\n}\n')
        report = bs.install(root, "./wiki")
        self.assertEqual(report["scripts_added"], ["wiki", "wiki:build"])
        text = (root / "package.json").read_text()
        data = json.loads(text)
        self.assertEqual(list(data), ["name", "scripts", "private"])
        self.assertEqual(data["scripts"]["dev"], "vite")
        self.assertEqual(data["scripts"]["wiki"], "python3 .claude/wiki/scripts/build_site.py --wiki ./wiki --serve --open")
        self.assertIn('\t"name"', text)          # the file's own indentation is kept
        self.assertTrue(text.endswith("}\n"))
        again = bs.install(root, "./wiki")       # running it twice changes nothing
        self.assertEqual((again["scripts_added"], again["package_json"]), ([], "already had the scripts"))
        self.assertEqual((root / "package.json").read_text(), text)

    def test_does_not_overwrite_an_existing_wiki_script(self):
        root = self.project('{"scripts": {"wiki": "docusaurus start"}}')
        report = bs.install(root, "./wiki")
        self.assertEqual(report["scripts_kept"], ["wiki"])
        self.assertEqual(report["scripts_added"], ["wiki:build"])
        self.assertEqual(json.loads((root / "package.json").read_text())["scripts"]["wiki"], "docusaurus start")

    def test_leaves_a_broken_package_json_alone(self):
        root = self.project("{ not json")
        report = bs.install(root, "./wiki")
        self.assertIn("not valid JSON", report["package_json"])
        self.assertEqual((root / "package.json").read_text(), "{ not json")

    def test_quotes_a_wiki_path_with_spaces_and_ignores_the_build_folder_once(self):
        root = self.project('{"scripts": {}}', "node_modules/\n")
        report = bs.install(root, "./my docs/wiki")
        self.assertIn("--wiki './my docs/wiki'", report["start"])
        self.assertEqual(report["gitignore"], "added wiki-site/")
        self.assertEqual(bs.install(root, "./my docs/wiki")["gitignore"], "unchanged")
        self.assertEqual((root / ".gitignore").read_text().count("wiki-site/"), 1)


if __name__ == "__main__":
    unittest.main(verbosity=1)
