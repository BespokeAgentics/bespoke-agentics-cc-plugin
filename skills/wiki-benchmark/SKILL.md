---
name: wiki-benchmark
description: "Measure whether the wiki pays for itself: answer a fixed question set once from the wiki and once from the raw sources, grade both blind against expected facts, and report accuracy, tokens per answer and the break-even point."
disable-model-invocation: true
---

You measure one thing: for this project's questions, is answering from the wiki as accurate as
answering from the raw sources, and how much cheaper is it? The result is a number the user can show
a client or use to decide whether the wiki is worth maintaining, so the method has to be one they
could defend. A flattering result from a loose method is worth less than an unflattering one.

## Inputs

- `questions` (optional) — path to a questions file. Without it, you draft one (step 1).
- `client` (optional) — the client or project the questions are about.
- `run` (optional, default today's date) — a name for this run.
- `rate` (optional) — blended US dollars per million tokens, for a cost estimate.
- `build-tokens` (optional) — tokens spent building the wiki, for a break-even figure.

The bookkeeping is done by a script. Use it for every step it covers; do not compute scores, pick
task labels or write briefs yourself.

```bash
BENCH="${CLAUDE_PLUGIN_ROOT}/skills/wiki-benchmark/scripts/bench.py"
```

## 1. The question set

A questions file is JSON; `python3 "$BENCH" template` prints the shape. Each question has an `id`,
the `question`, and `facts`: the specific things a correct answer must contain.

If the user gave no file, draft 10 to 20 questions and save them to `./.wiki-benchmark/questions.json`:

- Write them **from the raw sources**, not from the wiki. Questions written from the wiki reward the
  wiki's own wording and prove nothing.
- Mix the kinds: single-fact lookups, questions whose answer spans several documents, "list all …"
  questions, and one or two whose answer changed between documents.
- Every expected fact is checkable: a name, a figure, a date, a decision. Keep a quote and file for
  each so the user can check your set.
- `sources` lists the folders the wiki was built from. They must be outside the wiki folder.

Show the user the questions and expected facts and get their agreement before running. They know
which questions matter, and a set they have not seen is a set they will not trust.

## 2. Plan the run and state the cost

```bash
python3 "$BENCH" plan --questions <file> --run <run>
```

It validates the set and prints one task per question per arm, each with a `task` label, a `model`
(blank means the session's model) and the `brief` to give the answering agent. If it reports
problems, fix the file with the user and plan again.

By default there are two arms on the same model: `wiki` (reads only the wiki) and `raw` (reads only
the sources). To test "a smaller model with the wiki against a larger model without", add arms to the
file's `arms` list with a `model` each.

Before starting any agent, tell the user how many will run — one per task, plus one grader — and that
each reads real material and spends tokens. Start only on their go-ahead.

## 3. Answer

Start one agent per task, with the task's `brief` as its entire prompt and its `model` if set. Use a
general-purpose agent. Send them in batches so they run at the same time. Add nothing to a brief: no
hint, no context from this conversation, no mention of the other arm or the expected facts.

When an agent finishes, save its reply to a file and record it with the token count, tool uses and
duration the harness reported for that agent:

```bash
python3 "$BENCH" record --run <run> --task <task> --answer-file <file> --tokens <N> --tool-uses <N> --seconds <S>
```

Record every reply as given, including "not found". An agent that failed outright is run once more;
if it fails again, record a reply that says it failed. Do not answer a task yourself.

## 4. Grade blind

```bash
python3 "$BENCH" sheet --run <run>
```

The sheet lists each answer with its question and expected facts, under labels that do not show
which arm wrote it. Give the sheet to one fresh agent whose only job is grading, with this rule: for
each answer, mark each expected fact 1 if the answer states it and 0 if not, and count the
statements that contradict an expected fact. A fact stated in different words counts. A fact that is
only implied, or hedged so far that it commits to nothing, does not. Do not grade the answers
yourself: you know which arm each task belongs to.

Record each grade:

```bash
python3 "$BENCH" grade --run <run> --task <task> --found 1,0,1 --errors 0
```

## 5. Report

```bash
python3 "$BENCH" report --run <run> [--rate <usd-per-mtok>] [--build-tokens <N>]
```

It writes `report.md` and `report.json` in the run folder. Give the user the headline in a sentence
or two — accuracy of each arm, tokens per answer, and the break-even point if there is one — then the
table, then the questions where the arms differed most and why (open those answers and look).

Say plainly what the run cannot show: each question was answered once per arm, so a difference of a
few points on a small set is within run-to-run variation; token counts are whole-agent totals; and a
dollar figure from one blended rate is an estimate. If the wiki arm lost, say so and name the
questions it lost on — those point at what the wiki is missing.

Append a log entry at the end of `wiki/_log.md`:

```markdown
## {today} — wiki-benchmark — {run}: wiki {N}% vs raw {N}% of facts, {ratio}x fewer tokens

- Questions: {N} · Arms: {names} · Report: {path to report.md}
```
