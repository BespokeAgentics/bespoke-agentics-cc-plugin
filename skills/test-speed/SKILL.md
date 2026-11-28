---
name: test-speed
description: "Cut test and CI wall-clock time and memory without weakening what the tests prove. Measures first, then: replaces real-timer sleeps in unit tests with fake timers, shards unit, integration and E2E suites balanced by file duration, caches build, transform and formal-tool artifacts, removes redundant lint, typecheck and build passes (one ESLint run feeding several checks, no duplicate coverage on PRs when main runs it), and retires brute-force table tests that a proof fully supersedes. Before-and-after timings prove the win. Use when the user says 'the tests are slow', 'tests sleep too much', 'shard the test suite', 'CI runs lint twice', 'cut CI time', 'flaky timing tests', or invokes /harden:test-speed. Complements fast-ci, which swaps the toolchain and splits the lanes."
disable-model-invocation: true
---

You make the test suite and its CI run faster while it proves the same things. Speed that comes
from deleting or skipping a meaningful test is a regression. Every change here is measured before
and after, and every test removed is shown to be covered elsewhere.

Read `../hardening-waves/references/contract.md` first. Sections 3, 5 and 6 govern this skill. CI
workflow files are a high-risk area: prepare the change and get the user's approval before it
lands.

**Scope.** This skill works on the tests and the shape of the test jobs. `fast-ci` swaps slow
tools for native ones (TypeScript 7, oxlint, uv) and splits the pre-merge and post-merge lanes.
If the repo's toolchain is the bottleneck, run `fast-ci` first. For removing dead code, use
`dead-code-sweep`.

## Arguments (`$ARGUMENTS`)

```
[path] [--mode audit|implement|full] [--out <dir>]
```

- `path` (default: repo root): a package or test directory.
- `--mode` (default `full`): `audit` writes the report only. `implement` applies an existing
  report. `full` audits, confirms, then implements.

## Phase 1: Measure

Never optimize without a number to beat. Record:

1. **Per-file test durations** from the runner's own report (`vitest --reporter=json`,
   `jest --json`, `pytest --durations=0`, `go test -json`). List the slowest 25 files.
2. **Total wall-clock and peak memory** for each suite, locally (`/usr/bin/time -l` on macOS,
   `-v` on Linux).
3. **Per-job and per-step CI timings** for the last 10 runs (`gh run list`, `gh run view
   --json jobs`). If CI history is not available, say so and use local numbers.
4. **Flake rate** if it can be read: tests retried or failed then passed.

## Phase 2: Audit

Each finding has a rule ID, `file:line`, the measured cost, and the expected saving.

| Rule | Look for | Fix |
| --- | --- | --- |
| `TS1` real sleeps | `setTimeout`, `sleep`, `waitForTimeout`, `time.sleep` in unit tests; polling loops on wall-clock time | Fake timers and an injected clock. Advance time explicitly. Await the condition, not a duration. |
| `TS2` no sharding | one job runs a suite that takes minutes | Shard across runners, balanced by recorded file duration where the runner supports it (`vitest --shard`, `jest --shard`, `playwright --shard`, `pytest-split`). |
| `TS3` cold caches | dependency install, build, transform (SWC, esbuild, Babel), Playwright browsers, TLC jar or Lean toolchain downloaded every run | Cache keyed on the lockfile or the pinned version hash. |
| `TS4` duplicate passes | lint, typecheck or build run in more than one job or step; the same ESLint run repeated per check | Run once, write the output (ESLint JSON), and let the other checks read it. Share build output between jobs as an artifact. |
| `TS5` duplicate coverage | coverage instrumented on PRs and again on main | Run coverage in one place, usually main or a nightly job. PRs run uninstrumented. |
| `TS6` heavy setup | a database, server or browser started per test file when per-worker would do; large fixtures rebuilt each test | Start once per worker. Isolate with transactions or schemas. Build fixtures once. |
| `TS7` unit tests that do I/O | network, disk or database in tests named unit | Test the pure core directly (see `state-ownership`). Move true integration tests to the integration suite. |
| `TS8` superseded table tests | a loop over a hand-copied table asserting each cell | Delete only when a Lean `decide` proof over the exported production table states the same claim (`formal-verify`). |
| `TS9` memory | workers out of memory, or a suite that needs `--max-old-space-size` | Fewer workers per shard, isolate the leaking file, fix the leak (often uncancelled timers or listeners; see `race-hardening`). |

Write the report to `<out>/test-speed.md`. In `audit` mode, stop here.

## Phase 3: Confirm

Ask the user (AskUserQuestion) before changing anything:

- which findings to take;
- for `TS5`, where coverage should run and whether a coverage gate on PRs is required by policy;
- for `TS2`, how many shards, given runner cost;
- for `TS8`, each test proposed for deletion, with the theorem that replaces it.

## Phase 4: Implement

Smallest change first. The suite stays green after each step.

1. **`TS1`.** Convert sleeps one file at a time. A test that only passed because of a real delay
   was hiding a race. Report it as a finding and route it to `race-hardening`. Do not paper over
   it with a longer fake delay.
2. **`TS6`, `TS7`.** Move setup to per-worker scope. Check isolation by running the suite in a
   random order twice.
3. **`TS3`, `TS4`, `TS5`, `TS2`.** Edit the workflow files. Keep every required check's name
   stable, or tell the user which branch-protection settings must change.
4. **`TS8`.** Delete a table test only after its replacing theorem is proved and shown to fail on
   a broken table. Keep every test that exercises runtime wiring, I/O or error shapes.

## Phase 5: Verify

- Re-run the Phase 1 measurements. Report before and after for each suite and each CI job.
- The same tests run as before, minus those deleted on purpose. Compare the list of test names
  before and after and report the difference.
- Run the suite three times. A converted test that is now flaky is not done.
- Append bucket 2 entries to `decisions-and-risks.md`, and bucket 3 entries for any policy change
  (coverage location, required checks).

## Quality bar

- Every change has a measured before and after. Estimates are labeled.
- The before-and-after test name lists are compared, and every missing test is accounted for.
- No assertion was weakened and no test was skipped to gain time.
- No table test was deleted without a proved, non-vacuous replacement.
- A suite that is already fast gets a short report. Do not invent work.
