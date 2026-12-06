#!/usr/bin/env python3
"""Tests for sync.py, build_page.py, shots.py and the page template.

    python3 skills/swarm-tracker/scripts/test_tracker.py

Stdlib only. Builds an invented run directory under a temp folder and runs each script as a
command, the way the skill does. Touches nothing else. No network, no artifact.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
PAGE = HERE.parent / "assets" / "page.html"
T0 = 1_800_000_000_000          # the invented run's start, in milliseconds


def run(script, *args):
    """Run one of the scripts; return (exit code, parsed JSON output)."""
    r = subprocess.run([sys.executable, str(HERE / script), *map(str, args)],
                       capture_output=True, text=True)
    try:
        return r.returncode, json.loads(r.stdout)
    except ValueError:
        raise AssertionError("%s printed no JSON object:\n%s\n%s" % (script, r.stdout, r.stderr))


def png(path, width, height, shade):
    """Write a small valid PNG of one grey shade."""
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))
    row = b"\x00" + bytes([shade]) * width
    data = (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(row * height))
            + chunk(b"IEND", b""))
    Path(path).write_bytes(data)


def plan():
    def ws(i, title, paths, **more):
        return dict({"id": "WS-%d" % i, "title": title, "owned_paths": paths, "size": "M",
                     "risk": "low", "goal": "Goal of %s." % title}, **more)
    return {
        "run": {"slug": "fixture", "budget_minutes": 240, "base_sha": "abcdef0123456789",
                "integration_branch": "swarm/fixture/integration"},
        "workstreams": [
            ws(0, "Contract", ["crates/api/src/types.rs", "crates/api/src/lib.rs"]),
            ws(1, "Screen", [{"path": "apps/web/src/screen.tsx"}]),
            ws(2, "Docs", ["README.md"]),
        ],
        "gates": {"catalog": [{"id": "G-test", "cmd": "make test"},
                              {"id": "G-lint", "cmd": "make lint"}]},
        "computed": {
            "levels": [["WS-0"], ["WS-1", "WS-2"]],
            "critical_path": {"workstreams": ["WS-0", "WS-1"], "p50": 50},
            "deps_effective": {"WS-1": ["WS-0"], "WS-2": ["WS-0"]},
            "tiers": {"WS-0": {"build": {"model": "opus"}}},
            "estimates": {"WS-0": {"p50": 20, "p90": 40}, "WS-1": {"p50": 30, "p90": 55}},
            "baseline": {"G-test": {"exit": 0, "seconds": 12.5}},
            "calibration": {"label": "uncalibrated estimate"},
            "schedule": {
                "chosen_k": 2, "sequential_p50": 70,
                "table": [{"k": 1, "wall_p50": 70, "wall_p90": 120},
                          {"k": 2, "wall_p50": 50, "wall_p90": 95}],
                "timeline": [{"ws": "WS-0", "start": 0, "end": 20, "merged": 22, "slot": 1},
                             {"ws": "WS-1", "start": 22, "end": 52, "slot": 1}],
            },
        },
    }


def events():
    def at(minutes, **e):
        return dict({"t": T0 + int(minutes * 60000)}, **e)
    return [
        at(-5, ev="run_initialized"),
        at(0, ev="run_started"),
        at(1, ev="ws_started", ws="WS-0", slot=1),
        at(8, ev="check", ws="WS-0", n=1, seconds=31.2, **{"pass": True}),
        at(9, ev="verdict", ws="WS-0", **{"pass": True}),
        at(10, ev="integrated", ws="WS-0"),
        at(11, ev="ws_started", ws="WS-1", slot=2),
        at(15, ev="check", ws="WS-1", n=1, kind="gate_red", **{"pass": False}),
        at(16, ev="some_event_the_tracker_does_not_know", ws="WS-1"),
    ]


STATUS = {"kind": "ok", "run": {"status": "running"},
          "counts": {"merged": 1, "building": 1, "pending": 1},
          "workstreams": [{"id": "WS-0", "status": "merged"}, {"id": "WS-1", "status": "building"},
                          {"id": "WS-2", "status": "pending"}]}


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="swarm-tracker-test-"))
        self.project = self.tmp / "project"
        self.run_dir = self.project / ".swarm" / "fixture"
        self.run_dir.mkdir(parents=True)
        self.work = self.run_dir / "tracker"
        (self.run_dir / "tasking-plan.json").write_text(json.dumps(plan()))
        (self.run_dir / "events.jsonl").write_text(
            "\n".join(json.dumps(e) for e in events()) + "\nnot json\n")
        self.status = self.tmp / "status.json"
        self.status.write_text(json.dumps(STATUS))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def sync(self, *more):
        code, out = run("sync.py", "--run", self.run_dir, "--status-file", self.status, *more)
        state = json.loads((self.work / "state.json").read_text()) if code == 0 else None
        return code, out, state


class SyncTests(Fixture):
    def test_state_document_from_the_run_directory(self):
        code, out, state = self.sync()
        self.assertEqual(code, 0, out)
        self.assertEqual(out["counts"], {"merged": 1, "building": 1, "pending": 1})
        self.assertEqual(state["phase"], "Building")
        self.assertEqual((state["agents"], state["predicted_p50_min"]), (2, 50))
        self.assertEqual(state["predicted_pessimistic_min"], 95)
        self.assertEqual(state["base_commit"], "abcdef0")
        self.assertEqual(state["started_at"], "2027-01-15T08:00:00Z")
        self.assertIsNone(state["ended_at"])
        ws = {r["id"]: r for r in state["workstreams"]}
        self.assertEqual((ws["WS-0"]["start_min"], ws["WS-0"]["end_min"],
                          ws["WS-0"]["actual_min"]), (1.0, 10.0, 9.0))
        self.assertEqual(ws["WS-0"]["status_label"], "Merged")
        self.assertEqual(ws["WS-0"]["model"], "opus")
        self.assertTrue(ws["WS-0"]["critical"])
        self.assertEqual(ws["WS-0"]["planned_end_min"], 22)
        # Still building: started, no end, one failed check, and its last known event in words.
        self.assertEqual((ws["WS-1"]["start_min"], ws["WS-1"]["end_min"]), (11.0, None))
        self.assertEqual((ws["WS-1"]["checks"], ws["WS-1"]["checks_failed"]), (1, 1))
        self.assertEqual(ws["WS-1"]["note"], "Check 1 failed: gate_red")
        self.assertEqual(ws["WS-1"]["deps"], ["WS-0"])
        self.assertEqual((ws["WS-2"]["status"], ws["WS-2"]["start_min"]), ("pending", None))

    def test_feed_is_newest_first_and_skips_unknown_events(self):
        _, _, state = self.sync("--feed", "3")
        texts = [e["text"] for e in state["events"]]
        self.assertEqual(texts, ["Check 1 failed: gate_red", "Started building in slot 2",
                                 "Merged into the integration branch"])
        self.assertEqual(state["events"][0]["ws"], "WS-1")

    def test_areas_default_to_owned_folders_and_take_names_from_a_groups_file(self):
        _, _, state = self.sync()
        self.assertEqual([r["group"] for r in state["workstreams"]],
                         ["crates/api", "apps/web", "Project root"])
        groups = self.tmp / "groups.json"
        groups.write_text(json.dumps([["crates/", "Server"], ["apps/", "App"]]))
        _, _, state = self.sync("--groups", groups)
        self.assertEqual([r["group"] for r in state["workstreams"]], ["Server", "App", "Other"])

    def test_gates_read_baseline_and_final_gate_log(self):
        _, _, state = self.sync()
        gates = {g["id"]: g for g in state["gates"]}
        self.assertEqual((gates["G-test"]["baseline"], gates["G-test"]["final"]),
                         ("Passed", "Not run yet"))
        self.assertEqual(gates["G-lint"]["baseline"], "Not timed")
        (self.run_dir / "final-gate.log").write_text(
            "$ make test   [G-test] exit 0 in 12.9s\nnoise\n$ make lint   [G-lint] exit 2 in 0.4s\n")
        _, _, state = self.sync()
        gates = {g["id"]: g for g in state["gates"]}
        self.assertEqual((gates["G-test"]["final"], gates["G-test"]["final_s"]), ("Passed", 12.9))
        self.assertEqual(gates["G-lint"]["final"], "Failed")

    def test_phase_override_note_and_finished_run(self):
        with (self.run_dir / "events.jsonl").open("a") as f:
            f.write(json.dumps({"t": T0 + 60 * 60000, "ev": "run_finished"}) + "\n")
        _, out, state = self.sync("--phase", "Final gate", "--note", "Running the full gate.")
        self.assertEqual((out["phase"], state["phase_note"]), ("Final gate", "Running the full gate."))
        self.assertEqual((state["ended_at"], state["elapsed_min"]), ("2027-01-15T09:00:00Z", 60.0))

    def test_without_status_every_workstream_waits(self):
        self.status.write_text("{}")
        code, out, state = self.sync()
        self.assertEqual(code, 0)
        self.assertEqual((out["phase"], out["counts"]), ("Planning", {"pending": 3}))

    def test_pictures_are_carried_and_an_oversized_document_is_trimmed(self):
        self.work.mkdir()
        shots = [{"n": 1, "asset": "a" * 32, "title": "Orders"}]
        (self.work / "screenshots.json").write_text(json.dumps(shots))
        _, out, state = self.sync()
        self.assertEqual((out["screenshots"], state["screenshots"]), (1, shots))
        p = plan()
        for w in p["workstreams"]:
            w["goal"] = "x" * 90_000
        (self.run_dir / "tasking-plan.json").write_text(json.dumps(p))
        code, out, state = self.sync()
        self.assertEqual(code, 0, out)
        self.assertIn("workstream goals dropped", out["trimmed"])
        self.assertLess(out["bytes"], 256 * 1024)

    def test_no_plan_yet_is_a_negative_result(self):
        (self.run_dir / "tasking-plan.json").unlink()
        code, out, _ = self.sync()
        self.assertEqual((code, out["kind"]), (1, "error"))


class PageTests(Fixture):
    def build(self, *more):
        return run("build_page.py", "--run", self.run_dir, "--title", "Billing <swarm> run", *more)

    def test_template_has_its_placeholders_and_no_inline_handlers(self):
        text = PAGE.read_text()
        self.assertEqual(set(re.findall(r"\{\{[A-Z_]+\}\}", text)),
                         {"{{TITLE}}", "{{SCREENS_NOTE}}", "{{SHOT_W}}", "{{SHOT_H}}"})
        markup = text[:text.index("<script>")]
        self.assertIsNone(re.search(r"\son\w+\s*=", markup))
        self.assertNotIn(" — ", text)
        self.assertLess(len(json.dumps({"text": text}).encode()), 256 * 1024)

    def test_build_fills_the_page_and_writes_the_first_documents(self):
        code, out = self.build("--shot-size", "1280x860", "--screens-note", "Taken by the tests.")
        self.assertEqual((code, out["problems"]), (0, []))
        page = (self.work / "index.html").read_text()
        self.assertIn("Billing &lt;swarm&gt; run", page)
        self.assertIn("aspect-ratio: 1280 / 860", page)
        self.assertNotIn("{{", page)
        doc = json.loads((self.work / "docs" / "index.doc.json").read_text())
        self.assertEqual(doc, {"text": page})
        source = json.loads((self.work / "docs" / "dataset.doc.json").read_text())["source"]
        self.assertEqual(source, {"kind": "store", "path": "data/swarm/run/state"})
        writes = [(w["collection"], w["doc_id"]) for w in out["first_batch_writes"]]
        self.assertEqual(sorted(writes), [("dash", "meta"), ("dash", "params"),
                                          ("data/swarm/run", "state"), ("datasets", "state"),
                                          ("files", "index.html")])
        if shutil.which("node"):
            self.assertIs(out["script_parses"], True)

    def test_build_reports_an_inline_handler_and_a_bad_size(self):
        bad = self.tmp / "bad.html"
        bad.write_text('<p onclick="x()">{{TITLE}}</p>\n<script>\nconst a = 1;\n</script>\n')
        code, out = self.build("--from", bad)
        self.assertEqual(code, 1)
        self.assertTrue(any("inline" in p for p in out["problems"]), out)
        code, out = self.build("--shot-size", "wide")
        self.assertEqual((code, out["kind"]), (2, "error"))


class ShotTests(Fixture):
    def setUp(self):
        super().setUp()
        self.src = self.tmp / "visual"
        self.src.mkdir()
        shade = 0
        for screen in ("orders", "order-detail"):
            for state in ("loaded", "empty", "shell"):
                for theme in ("light", "dark"):
                    for width in ("wide", "phone"):
                        shade += 1
                        png(self.src / ("%s-%s-%s-%s.png" % (screen, state, theme, width)),
                            64, 40, shade)
        shutil.copy(self.src / "orders-loaded-light-wide.png", self.src / "copy-of-orders.png")

    def shots(self, *args):
        return run("shots.py", args[0], "--run", self.run_dir, *args[1:])

    def test_select_stage_record_and_a_second_pass(self):
        code, out = self.shots("select", "--src", self.src, "--one-width", "wide",
                               "--drop-state", "shell", "--screen-order", "orders,order-detail")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["found"], 25)
        # 8 shell pictures and 8 phone pictures go; the byte-identical copy stays out as well.
        self.assertEqual(out["dropped"], {"duplicate": 1, "other_width": 8, "state": 8})
        self.assertEqual((out["chosen"], out["pixel_sizes"]), (8, ["64x40"]))
        chosen = json.loads((self.work / "shots" / "chosen.json").read_text())
        self.assertEqual([c["file"] for c in chosen[:4]],
                         ["orders-loaded-light-wide.png", "orders-loaded-dark-wide.png",
                          "orders-empty-light-wide.png", "orders-empty-dark-wide.png"])
        self.assertEqual((chosen[4]["screen"], chosen[4]["state"]), ("order-detail", "loaded"))

        code, out = self.shots("stage")
        self.assertEqual((code, out["to_upload"]), (0, 8))
        paths = [p for batch in out["batches"] for p in batch]
        self.assertTrue(all(len(b) <= 25 for b in out["batches"]))
        self.assertTrue(all(not p.startswith("..") and not os.path.isabs(p) for p in paths))
        self.assertTrue(all((self.project / p).is_file() for p in paths))
        mapping = json.loads((self.work / "shots" / "upload-map.json").read_text())
        self.assertEqual(len([k for k in mapping if k.startswith("f")]), 8)

        # One id in the upload result's own wording, the rest as "<name> <id>" lines.
        lines = ['- "%s" (1234 bytes, image/png) → "/_blob/%s" (id %s)'
                 % (paths[0], "0" * 31 + "1", "0" * 31 + "1")]
        ids = {"f01": "0" * 31 + "1"}
        for n, key in enumerate(sorted(k for k in mapping if k != "f01"), 2):
            ids[key] = "%032x" % n
            lines.append("%s %s" % (key, ids[key]))
        id_file = self.tmp / "ids.txt"
        id_file.write_text("Assets uploaded: 1 of 1\n" + "\n".join(lines) + "\n")
        captions = self.tmp / "captions.json"
        captions.write_text(json.dumps({"orders": {"title": "Orders", "caption": "The list."}}))
        code, out = self.shots("record", "--ids", id_file, "--captions", captions, "--ws", "WS-1")
        self.assertEqual((code, out["rows"], out["missing_ids"]), (0, 8, []))
        rows = json.loads((self.work / "screenshots.json").read_text())
        self.assertEqual([r["n"] for r in rows], list(range(1, 9)))
        self.assertEqual((rows[0]["asset"], rows[0]["title"], rows[0]["caption"], rows[0]["ws"]),
                         (ids["f01"], "Orders", "The list.", "WS-1"))
        self.assertEqual((rows[1]["theme"], rows[4]["title"]), ("dark theme", "Order detail"))
        for r in rows:
            self.assertRegex(r["asset"], r"^[0-9a-f]{32}$")
            if "thumb" in r:
                self.assertRegex(r["thumb"], r"^[0-9a-f]{32}$")
        self.assertFalse((self.work / "shots" / "upload").exists())

        # Pictures already uploaded are not staged again; a new one is.
        png(self.src / "orders-error-light-wide.png", 64, 40, 200)
        self.shots("select", "--src", self.src, "--one-width", "wide", "--drop-state", "shell")
        code, out = self.shots("stage")
        self.assertEqual((out["to_upload"], out["already_uploaded"]), (1, 8))

    def test_worktree_pictures_keep_the_newest_per_name_and_say_who_took_them(self):
        def folder(tree):
            d = self.project / ".claude" / "worktrees" / tree / ".data" / "screens" / "plan-1"
            d.mkdir(parents=True)
            return d
        ws1, ws3 = folder("swarm-fixture-ws-1"), folder("swarm-fixture-ws-3")
        final = folder("swarm-fixture-_integration")
        # WS-1 drew the list. WS-3 started after WS-1 merged, so its pictures gate drew the list
        # again beside its own detail screen. The final gate drew both from the integrated code.
        written = [(ws1 / "orders-loaded-light-wide.png", 10, 100),
                   (ws3 / "orders-loaded-light-wide.png", 20, 200),
                   (ws3 / "order-detail-loaded-light-wide.png", 30, 200),
                   (final / "orders-loaded-light-wide.png", 40, 300),
                   (final / "order-detail-loaded-light-wide.png", 50, 300)]
        for path, shade, minute in written:
            png(path, 64, 40, shade)
            os.utime(path, (T0 / 1000 + minute * 60,) * 2)
        sources = ["--src", ws1, "--src", ws3, "--src", final]

        # Without the option every distinct picture stays: the list three times, the detail twice.
        code, out = self.shots("select", *sources)
        self.assertEqual((code, out["chosen"]), (0, 5))
        self.assertNotIn("older_same_name", out["dropped"])

        # With it, the final gate's pictures replace the workstreams' ones of the same name.
        code, out = self.shots("select", *sources, "--newest-per-name")
        self.assertEqual((code, out["chosen"], out["dropped"]["older_same_name"]), (0, 2, 3))
        self.assertEqual(out["taken_by"], {"the final gate": 2})

        # Before the final gate, the newest worktree wins; on equal times, the later --src does.
        code, out = self.shots("select", "--src", ws1, "--src", ws3, "--newest-per-name")
        self.assertEqual((out["chosen"], out["taken_by"]), (2, {"WS-3": 2}))
        os.utime(ws1 / "orders-loaded-light-wide.png", (T0 / 1000 + 200 * 60,) * 2)
        code, out = self.shots("select", "--src", ws3, "--src", ws1, "--newest-per-name")
        chosen = json.loads((self.work / "shots" / "chosen.json").read_text())
        self.assertEqual({c["file"]: c["taken_by"] for c in chosen},
                         {"orders-loaded-light-wide.png": "WS-1",
                          "order-detail-loaded-light-wide.png": "WS-3"})

        # Recorded without --ws, each picture names the workstream whose worktree it came from.
        self.shots("stage")
        mapping = json.loads((self.work / "shots" / "upload-map.json").read_text())
        id_file = self.tmp / "ids.txt"
        id_file.write_text("".join("%s %032x\n" % (key, n)
                                   for n, key in enumerate(sorted(mapping), 1)))
        code, out = self.shots("record", "--ids", id_file)
        self.assertEqual((code, out["taken_by"]), (0, {"WS-1": 1, "WS-3": 1}))
        rows = json.loads((self.work / "screenshots.json").read_text())
        self.assertEqual({r["file"]: r["ws"] for r in rows},
                         {"orders-loaded-light-wide.png": "WS-1",
                          "order-detail-loaded-light-wide.png": "WS-3"})

    def test_pictures_outside_a_swarm_worktree_are_not_marked(self):
        code, out = self.shots("select", "--src", self.src, "--max", "1")
        self.assertEqual((code, out["taken_by"]), (0, {"other": 1}))

    def test_record_reports_ids_that_are_missing(self):
        self.shots("select", "--src", self.src, "--max", "2")
        self.shots("stage")
        id_file = self.tmp / "ids.txt"
        id_file.write_text("f01 %s\n" % ("a" * 32))
        code, out = self.shots("record", "--ids", id_file)
        self.assertEqual((code, out["kind"], out["rows"]), (1, "incomplete", 1))
        self.assertIn("f02", out["missing_ids"])
        self.assertTrue((self.work / "shots" / "upload").exists())

    def test_names_outside_the_pattern_keep_their_file_name_as_the_screen(self):
        only = self.tmp / "other"
        only.mkdir()
        png(only / "dashboard.png", 10, 10, 9)
        code, out = self.shots("select", "--src", only)
        self.assertEqual((out["chosen"], out["unnamed"]), (1, 1))
        chosen = json.loads((self.work / "shots" / "chosen.json").read_text())
        self.assertEqual((chosen[0]["screen"], chosen[0]["state"]), ("dashboard", ""))

    def test_select_without_pictures_is_a_negative_result(self):
        empty = self.tmp / "empty"
        empty.mkdir()
        code, out = self.shots("select", "--src", empty)
        self.assertEqual((code, out["kind"]), (1, "error"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
