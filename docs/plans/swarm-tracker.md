# Plan: `swarm-tracker` skill

**Status:** Built and tested (v2.18.0). On by default in `swarm-orchestrate`, pictures included,
since v2.19.0. Since v2.21.0, a run whose tests take no pictures can have the swarm build them
when the user asks. The scripts were extracted from one real swarm run and then generalized. What was and was not verified is under [Verification](#verification).

Version: v2.17.2 → v2.18.0 (a new skill, so a minor version).

## Context

`swarm-orchestrate` runs many agents for one to four hours. While it runs, the orchestrating
session reads only `swarm.mjs status`, and the user sees a line of counts. During a run on
December 2, 2026 (23 workstreams, 14 agents) the session built a progress page by hand: a Data
artifact on claude.ai fed by one saved document, refreshed as workstreams moved, with a gallery of
pictures the run's own visual tests had taken. The page was useful enough to keep, and the steps
were mechanical enough to script.

This skill packages that work as a companion to `swarm-orchestrate`. It is a separate skill so
that the swarm skill's phases, rules and tests stay as they are, and so that a run with no
claude.ai artifact access loses nothing.

## What was added

| Path | Content |
|---|---|
| `skills/swarm-tracker/SKILL.md` | The procedure: create the page, keep it current, add pictures, close, resume, rules |
| `skills/swarm-tracker/scripts/common.py` | Run directory, project directory and `swarm.mjs` lookup shared by the scripts |
| `skills/swarm-tracker/scripts/sync.py` | Builds the state document from `tasking-plan.json`, `events.jsonl`, `final-gate.log` and `swarm.mjs status` |
| `skills/swarm-tracker/scripts/watch.py` | Waits in the background and exits when the workstream counts change, or after a ceiling |
| `skills/swarm-tracker/scripts/build_page.py` | Fills the page template, checks it, and writes the first store documents |
| `skills/swarm-tracker/scripts/shots.py` | Chooses pictures, drops exact duplicates, makes thumbnails, stages upload batches, records asset ids |
| `skills/swarm-tracker/scripts/test_tracker.py` | 15 tests over an invented run directory |
| `skills/swarm-tracker/assets/page.html` | The page template (charts drawn with d3, colours from the theme) |
| `skills/swarm-tracker/references/page-and-store.md` | Store documents, state document fields, page structure, how to change the page, lessons from the first run |
| `skills/swarm-tracker/references/screenshot-capture.md` | v2.21.0: Step 0's check before the planner, the decision that has the swarm build a capture helper, picture tests and a pictures gate, the facts the planner needs, where those pictures are collected from, and a worked example from the run that showed the gap |
| `skills/swarm-tracker/scripts/shots.py` (v2.21.0) | `select --newest-per-name` keeps one picture per file name across several worktrees; each picture is marked with the workstream or final gate that took it, and `select` and `record` count them under `taken_by` |
| `skills/swarm-orchestrate/references/packets.md` (v2.21.0) | The draft planner packet gains a "Decisions the user made" block, so the picture decision can reach the first planner call |
| `skills/swarm-orchestrate/SKILL.md` | A short "Progress page (optional)" section that points at the companion by path. In v2.19.0 it became "Progress page": loaded at pre-flight for every run, `--no-tracker` to turn it off, `--no-screens` to turn off pictures, the link and the picture count in the final report |
| `README.md`, `CLAUDE.md` | Skill table row, "When to use" sections, tree line |
| `.github/workflows/skill-script-tests.yml` | Path filters and a test step for the new skill |
| `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Version 2.18.0 and three keywords |

## Decisions

| Topic | Choice | Why |
|---|---|---|
| Separate skill or a flag on `swarm-orchestrate` | Separate skill, with a pointer from the swarm skill | The swarm skill's contract is that the script owns the state machine. The tracker stays a separate skill so its scripts and tests stay apart from `swarm.mjs`. |
| Invocation | Manual only, like every skill in the plugin | Repository policy (`scripts/check-invocation-policy.py`). The swarm skill loads it by path. |
| On by default (v2.19.0) | `swarm-orchestrate` loads the tracker at pre-flight for every run; `--no-tracker`, `--plan-only` or the user declining turns it off | Changed from "only when asked" at the owner's request: every run should have a page without remembering to ask. Starting the swarm skill is the request to publish the private page. A missing Artifact tool or Dashboard type never stops the swarm. Supersedes the v2.18.0 rule "do not start it unasked". |
| Where the numbers come from | `swarm.mjs status` and the run directory's own files | The swarm skill's rule that gates and statuses are the script's records, never an agent's message, holds for the page too. |
| Writes | Only under `.swarm/<slug>/tracker/` | Uploads need paths inside the working directory, and the run directory is already ignored by git in a swarm run. The tracker changes no worktree, branch or state file. |
| One state document | Workstreams, gates, events and pictures in one store document | One write per refresh, and every open copy of the page redraws with no republish. The store's cap is 256 KB per document; `sync.py` trims the event feed and then the goals near it. |
| Refresh trigger | Fixed moments of the swarm plus a background watcher that exits on a change of counts | No polling loop in the session. The watcher's minimum gap (90 seconds) and ceiling (25 minutes) bound the writes. |
| Pictures | Only pictures the run's own tests wrote; the session views every one before upload | The tracker takes no pictures itself and uploads nothing unseen. Exact duplicates are dropped by hash; near-duplicates are dropped by judgment after looking. |
| Pictures on by default (v2.19.0) | Step 3 runs unless `--no-screens` or the user declines; `swarm-orchestrate` passes `--no-screens` through | Changed from "only when asked" at the owner's request: the gallery was the most useful part of the first page. The upload sends screen content to claude.ai, so the safeguards above stay: only the run's own test output, every picture viewed first, anything with real data or secrets removed. When no test writes pictures, the session says so once and makes none another way. |
| Pictures when no test takes them (v2.21.0) | A check before the planner sorts the project into three cases: tests write pictures, only browser walks that need the running app, or nothing. In the last two, when the plan draws a screen and the user asks for pictures, the planner gets a decision: a capture helper as a frozen contract, a picture test per screen workstream in a file of its own, one git-ignored folder, a pictures gate in each such workstream's check and last in `final_full`, fixture data only, no app, database or port | A run on December 5, 2026 had no test that wrote a picture, the owner still wanted pictures of the new screens, and the session worked out by hand how to get capture into the run. The swarm builds the capture, never the session, so the script's gates and the validator judge it like any other work. The folder must be git-ignored because the script's check fails untracked files outside a write surface, and its resets around the final gate delete files that are not ignored. Pictures being on by default does not trigger this; the user asking does. |
| Script language | Python 3 standard library | The other skill-script tests in CI run under Python, and resizing uses whichever of `sips`, ImageMagick or Pillow the machine has. |
| `swarm.mjs` lookup | The copy that ships beside this skill, then `--swarm`, `$SWARM_MJS`, then the newest installed plugin copy | Inside the plugin the sibling path is the right version by construction. |

## Verification

Checked:

- `python3 skills/swarm-tracker/scripts/test_tracker.py`: 15 tests pass. They cover the state
  document's fields and feed order, area grouping (default and from a groups file), gate results
  from the baseline and from `final-gate.log`, phase override and a finished run, a run with no
  status yet, trimming of an oversized document, a missing plan (exit 1), the page template's
  placeholders and absence of inline handlers, the build's first documents, reporting of an inline
  handler and a bad size, and picture selection, staging and recording, including a second pass,
  missing ids, files that do not follow the name pattern and an empty folder.
- v2.21.0: 17 tests pass. The two new ones cover pictures from three worktrees (the newest per
  name kept, a later folder winning a tie, the final gate's pictures replacing the workstreams'),
  the `taken_by` marks and counts through `record`, and pictures outside a swarm worktree.
- v2.21.0: the facts `screenshot-capture.md` states about the swarm script were read from its
  code: the check lists untracked files with `--exclude-standard` before the gates
  (`lib/exec.mjs`), the final gate runs `final_full` in the integration worktree and resets it
  with `git clean -fdq`, which keeps ignored files (`lib/integrate.mjs`), workstream and baseline
  gates stop at `gate_timeout_seconds` (540) and the final gate at 3600 seconds per gate, the
  worktree folder names (`lib/git.mjs`), and that a workstream may list no plan task.
- `sync.py` run against the finished run it came from reproduced that run's saved state document.
  The differences were the timestamp, a phase note that had been passed by hand, and one area
  label.
- `build_page.py` reproduced the page that run had live, apart from the intended generic wording
  and one added CSS property (`object-fit: contain`).
- `shots.py` ran end to end on that run's 63 review pictures: 56 chosen, five upload batches, and
  nothing staged on a second pass.
- `python3 scripts/check-invocation-policy.py`, `python3 scripts/validate-marketplace.py` and the
  swarm script's own tests pass with the new skill in place.

Not verified:

- Creating a new artifact by following `SKILL.md` from the start. The first page was made by hand
  before the steps were written down.
- Real uploads through `shots.py stage` and `record`. The first run's uploads were staged by hand;
  the script's output format was written to match the upload results seen then.
- The work folder at `.swarm/<slug>/tracker/` during a live run. In the first run the tracker's
  files were outside the run directory. Version 2.17.2 of `swarm.mjs` did not object to an extra
  folder there in a finished run.
- The added `object-fit: contain` rule in a browser.
- The Dashboard artifact type on an account other than the one used. The skill tells the session
  to read the type's own instructions on every new artifact because they may change.
- v2.21.0: a swarm run that follows Step 0 from the start. The steps were written from one run in
  which the session found the gap by hand; no run has yet used the decision text as written, and
  the planner has not been shown it.
- v2.21.0: headless Chrome's command-line picture in parallel worktrees, and whether a separate
  `--user-data-dir` per call is needed. The reference marks the second as a precaution.

## Follow-ups

- Run the skill from the start on the next swarm run and correct `SKILL.md` where the steps and
  the tools disagree.
- ~~Consider a `status` line in the swarm skill's final report that names the tracker's link when
  `tracker.json` exists.~~ Done in v2.19.0: the report's "Progress page" line.
