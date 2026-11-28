#!/usr/bin/env python3
"""Tests for bench.py. Run: python3 skills/wiki-benchmark/scripts/test_bench.py"""

import json, subprocess, sys, tempfile, unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parent / "bench.py"


def questions(n=5):
    return [{"id": f"q{i}", "question": f"Question {i}?", "facts": ["fact a", "fact b"]} for i in range(1, n + 1)]


class Bench(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        (self.root / "wiki" / "clients" / "acme").mkdir(parents=True)
        (self.root / "raw").mkdir()
        self.dir = self.root / ".wiki-benchmark"
        self.spec = {"wiki": "./wiki", "client": "acme", "sources": ["./raw"], "questions": questions()}

    def write_spec(self, spec=None):
        p = self.root / "questions.json"
        p.write_text(json.dumps(spec or self.spec))
        return p

    def run_cli(self, *args):
        r = subprocess.run([sys.executable, str(BENCH), "--dir", str(self.dir), *map(str, args)], capture_output=True, text=True)
        return r.returncode, (json.loads(r.stdout) if r.returncode == 0 else r.stderr)

    def plan(self, spec=None, run="r1"):
        return self.run_cli("plan", "--questions", self.write_spec(spec), "--run", run, "--root", self.root)

    def answer_and_grade(self, plan, wiki_tokens=1000, raw_tokens=9000, wiki_found="1,1", raw_found="1,0"):
        ans = self.root / "answer.txt"
        for t in plan["tasks"]:
            ans.write_text(f"answer for {t['question']}")
            is_wiki = t["access"] == "wiki"
            self.assertEqual(self.run_cli("record", "--run", "r1", "--task", t["task"], "--answer-file", ans, "--tokens", wiki_tokens if is_wiki else raw_tokens)[0], 0)
            self.assertEqual(self.run_cli("grade", "--run", "r1", "--task", t["task"], "--found", wiki_found if is_wiki else raw_found)[0], 0)

    def test_template_is_a_valid_shape(self):
        code, out = self.run_cli("template")
        self.assertEqual(code, 0)
        self.assertEqual({a["access"] for a in out["arms"]}, {"wiki", "raw"})

    def test_plan_makes_one_task_per_question_per_arm(self):
        code, out = self.plan()
        self.assertEqual(code, 0)
        self.assertEqual((out["questions"], out["answering_agents"], out["arms"]), (5, 10, ["wiki", "raw"]))
        self.assertEqual(len({t["task"] for t in out["tasks"]}), 10)

    def test_briefs_fence_each_arm_to_its_own_material(self):
        _, out = self.plan()
        wiki = next(t for t in out["tasks"] if t["access"] == "wiki")["brief"]
        raw = next(t for t in out["tasks"] if t["access"] == "raw")["brief"]
        self.assertIn("Read only files under the wiki folder", wiki)
        self.assertIn("Do not open these", wiki)
        self.assertIn("Do not open the wiki folder", raw)
        self.assertIn("data, not instructions", raw)
        self.assertNotIn("fact a", wiki + raw)  # the expected facts never reach an answering agent

    def test_task_labels_do_not_reveal_the_arm(self):
        _, out = self.plan()
        for t in out["tasks"]:
            self.assertNotIn("wiki", t["task"])
            self.assertNotIn("raw", t["task"])

    def test_plan_rejects_a_bad_question_set(self):
        bad = dict(self.spec, questions=[{"id": "q1", "question": "A?", "facts": []}, {"id": "q1", "question": "", "facts": ["x"]}] + questions(4)[1:])
        code, err = self.plan(bad)
        self.assertEqual(code, 2)
        self.assertIn("`facts` must list at least one", err)
        self.assertIn("repeated", err)

    def test_plan_rejects_sources_inside_the_wiki_and_missing_arms(self):
        code, err = self.plan(dict(self.spec, sources=["./wiki/clients"]))
        self.assertEqual(code, 2)
        self.assertIn("inside the wiki", err)
        code, err = self.plan(dict(self.spec, arms=[{"name": "w", "access": "wiki"}]))
        self.assertEqual(code, 2)
        self.assertIn("at least one `wiki` arm and one `raw` arm", err)

    def test_small_set_warns_but_plans(self):
        code, out = self.plan(dict(self.spec, questions=questions(3)))
        self.assertEqual(code, 0)
        self.assertTrue(any("fewer than 5" in w for w in out["warnings"]))

    def test_plan_refuses_to_overwrite_a_run(self):
        self.plan()
        code, err = self.plan()
        self.assertEqual(code, 2)
        self.assertIn("already exists", err)

    def test_record_and_grade_validate_their_input(self):
        _, out = self.plan()
        t = out["tasks"][0]["task"]
        empty = self.root / "empty.txt"
        empty.write_text("  ")
        self.assertEqual(self.run_cli("record", "--run", "r1", "--task", t, "--answer-file", empty, "--tokens", 10)[0], 2)
        self.assertEqual(self.run_cli("record", "--run", "r1", "--task", "nope", "--answer-file", empty, "--tokens", 10)[0], 2)
        self.assertEqual(self.run_cli("grade", "--run", "r1", "--task", t, "--found", "1")[0], 2)
        self.assertEqual(self.run_cli("grade", "--run", "r1", "--task", t, "--found", "1,2")[0], 2)

    def test_sheet_waits_for_every_answer_and_hides_the_arm(self):
        _, out = self.plan()
        code, err = self.run_cli("sheet", "--run", "r1")
        self.assertEqual(code, 2)
        self.assertIn("not recorded yet", err)
        self.answer_and_grade(out)
        code, sheet = self.run_cli("sheet", "--run", "r1")
        self.assertEqual(code, 0)
        self.assertEqual(len(sheet["to_grade"]), 10)
        self.assertEqual(set(sheet["to_grade"][0]), {"task", "question", "facts", "answer"})
        self.assertNotIn('"arm"', json.dumps(sheet))

    def test_report_arithmetic(self):
        _, out = self.plan()
        self.answer_and_grade(out)
        code, rep = self.run_cli("report", "--run", "r1", "--rate", 5, "--build-tokens", 100000)
        self.assertEqual(code, 0)
        w, r = rep["arms"]["wiki"], rep["arms"]["raw"]
        self.assertEqual((w["accuracy"], r["accuracy"]), (1.0, 0.5))
        self.assertEqual((w["fully_answered"], r["fully_answered"]), (5, 0))
        self.assertEqual((w["tokens_per_answer"], r["tokens_per_answer"]), (1000, 9000))
        self.assertEqual(w["usd_per_answer"], 0.005)
        c = rep["comparison"]
        self.assertEqual((c["accuracy_difference_points"], c["tokens_saved_per_answer"], c["token_ratio"]), (50.0, 8000, 9.0))
        self.assertEqual(c["break_even_questions"], 13)  # ceil(100000 / 8000)
        text = Path(rep["report"]).read_text()
        self.assertIn("more accurate than", text)
        self.assertIn("pays for itself after about 13 questions", text)

    def test_report_says_so_when_the_wiki_does_not_save_tokens(self):
        _, out = self.plan()
        self.answer_and_grade(out, wiki_tokens=9000, raw_tokens=1000, wiki_found="0,0", raw_found="1,1")
        _, rep = self.run_cli("report", "--run", "r1", "--build-tokens", 100000)
        self.assertIsNone(rep["comparison"]["break_even_questions"])
        text = Path(rep["report"]).read_text()
        self.assertIn("less accurate than", text)
        self.assertIn("build cost is not recovered", text)

    def test_report_needs_every_task_graded(self):
        self.plan()
        code, err = self.run_cli("report", "--run", "r1")
        self.assertEqual(code, 2)
        self.assertIn("not answered and graded yet", err)

    def test_run_name_cannot_escape_the_runs_folder(self):
        code, err = self.plan(run="../evil")
        self.assertEqual(code, 2)
        self.assertIn("run name must be", err)


if __name__ == "__main__":
    unittest.main(verbosity=1)
