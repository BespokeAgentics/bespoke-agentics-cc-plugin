# State, the script contract, and resume

`scripts/swarm.mjs` is the deterministic half of the skill. Agents carry out work; the script owns
the state machine and re-checks every precondition on disk. Nothing an agent reports is trusted
until a script command has confirmed it.

## Contents

- [Calling convention](#calling-convention)
- [Names](#names)
- [Run directory](#run-directory)
- [Events and state](#events-and-state)
- [Commands: planning](#commands-planning)
- [Commands: execution](#commands-execution)
- [Resume](#resume)
- [Changing the plan during a run](#changing-the-plan-during-a-run)

## Calling convention

```
node {SKILL_DIR}/scripts/swarm.mjs [--run <run-dir>] <command> [args]
```

- Stdout is exactly one JSON object, on success and on failure. Human text goes to stderr. The one
  exception is `exec`, which passes the wrapped command's output through.
- Every JSON object has a `kind`. `"ok"` on success; otherwise a short machine name for what happened.
- Exit codes:

| Exit | Meaning | Example |
| --- | --- | --- |
| 0 | ok | the check passed |
| 1 | negative result | a gate failed, a workstream was rejected |
| 2 | bad input | unknown flag, unreadable file |
| 3 | precondition refused | dependency not merged, lock held, no passing check |
| 4 | environment failure | git failed, disk full |

- Every command is idempotent. Repeating a command after a crash is always safe, and a repeated
  `integrate` of a merged SHA reports `already: true` without a new commit.
- Stdout stays small (about 1 KB). Long output goes to a file, and the JSON carries its path as
  `detail_path`.
- Needs Node 20 or later and git. No other dependency.

## Names

All derived in `scripts/lib/git.mjs` (`names`), from the run slug and the workstream id.

| Thing | Name |
| --- | --- |
| Integration branch | `swarm/<slug>/integration` |
| Workstream branch | `swarm/<slug>/ws-<n>` |
| Workstream worktree | `<project>/.claude/worktrees/swarm-<slug>-ws-<n>` |
| Integration worktree | `<project>/.claude/worktrees/swarm-<slug>-_integration` (detached HEAD) |
| Scratch worktree (canary) | `<project>/.claude/worktrees/swarm-<slug>-_canary` |
| Commit trailers | `Swarm-Run: <slug>`, `Swarm-Workstream: WS-<n>`, `Swarm-Source: <workstream sha>` |

The integration branch is not `swarm/<slug>`, because git cannot hold a branch and a directory of
branches under one name.

## Run directory

`<project>/.swarm/<slug>/`. `.swarm/.gitignore` contains `*`, so the directory never shows in
`git status`. `.claude/worktrees/` is added to `.git/info/exclude`; a tracked `.gitignore` is never
edited.

| File | Written by | Holds |
| --- | --- | --- |
| `intake.json` | `intake resolve` | slug, plan path, fingerprint, base, budget, agent cap |
| `repo-facts.json` | `intake facts` | hotspot candidates, package manager, env file names, ports |
| `grounding.json` | main session | re-verified anchors and the touch map from the Explore agents |
| `baseline.json`, `baseline.log` | `baseline` | each gate's exit code and seconds at base, and the full output |
| `tasking-plan.draft.json` | `intake seed`, then the planner | planner-owned fields |
| `decomposition-notes.md` | planner | techniques applied, cuts rejected (never shown to a critic) |
| `tasking-plan.json` | `plan check --fill` | the draft plus `computed` |
| `check-report.json` | `plan check` | errors and warnings |
| `critic-view.json`, `critic-view.lens-<n>.md` | `plan render critic-view` | the plan with every rationale field removed, and one five-line brief per lens |
| `critique.json` | main session | critic findings, each CONFIRMED, REFUTED or UNVERIFIED |
| `briefs/WS-n.md`, `briefs/WS-n.validate.md` | `plan render briefs` | one builder brief and one validator brief per workstream |
| `approval.json` | `approve` | `plan_hash`, chosen k, the answers |
| `preflight.json` | `preflight` | stops, provisioning strategy, disk estimate |
| `guard-base.json` | `init` | content hashes of the user's checkout at start |
| `provisioned.json` | `init`, `integrate` | the commit the integration worktree's installed dependencies belong to (null while an install runs or after one failed) |
| `canary.log` | `doctor --canary` | the canary's full output |
| `workflow-args.json` | `args`, `resume` | the scheduler's input |
| `workflow-result.json` | main session | the scheduler's return value, as given to `record` |
| `events.jsonl` | every command | append-only record, one line per transition |
| `state.json` | every command | a view rebuilt from the events |
| `ws/WS-n/check-<k>.json`, `.log` | `check` | ownership proof, gate exit codes, full gate output |
| `ws/WS-n/verdict-<sha>.json` | `verdict` | the validator's structured verdict |
| `ws/WS-n/integrate-<k>.json` | `integrate` | why a candidate was rejected, with the conflict or gate output |
| `ws/WS-n/last-result.json` | `record` | what the scheduler reported for a workstream that failed or was parked: its findings and questions. `resume --retry-failed` gives the findings to the next builder |
| `final-gate.log` | `final-gate` | the full gate's output |
| `final-gate.json` | `final-gate` | the gates that passed, and the commit they passed at |
| `locks/gate-slot-<i>.lock` | `check` | one per gate slot, while a check's gates run |
| `metrics.json`, `report.md` | `report` | predicted against measured |
| `../history.jsonl`, `../calibration.json` | `report`, `calibrate` | one line per finished workstream; measured size medians |

## Events and state

`events.jsonl` is the source of truth for everything that is not on a branch. Each line is
`{t, ts, ev, ws?, ...}`; `t` is epoch milliseconds stamped by the script. `state.json` is the
reducer in `scripts/lib/state.mjs` applied to the events. Only `swarm.mjs` writes either file, under
a lock, because many agents call the script at the same moment.

| Event | Written by | Effect on the workstream |
| --- | --- | --- |
| `run_initialized` | `init` | every workstream `pending` |
| `run_started`, `run_paused`, `run_resumed`, `run_finished` | `args`, `record`, `resume` | run status |
| `baseline`, `canary`, `flaky_gate`, `integrate_started`, `final_gate`, `cleanup` | their commands | log only |
| `ws_started` `{wt, branch, slot, base_sha}` | `start` | `building` |
| `ws_interrupted` | `resume` | `building`, interrupt count + 1 |
| `check` `{n, pass, kind, sha, seconds, detail_path}` | `check` | pass: `checked`, else `building` |
| `verdict` `{sha, pass}` | `verdict` | pass: `validated`, else `building` |
| `rejected` `{kind, detail_path}` | `integrate` | `rejected` |
| `synced` `{clean, base_sha}` | `sync` | `building`, round count + 1 |
| `integrated` `{commit, source, integration_sha}` | `integrate` | `merged` |
| `ws_final` `{status, kind}` | `record` | `failed`, `parked`, `blocked` or `skipped` (never overwrites `merged`) |
| `reconciled` `{set}` | `resume` | fields corrected from git |

Workstream statuses: `pending`, `building`, `checked`, `validated`, `rejected`, `merged`, `failed`,
`parked`, `blocked`, `skipped`. The last five are final for a run.

Whether a workstream is merged is answered by a trailer commit reachable from the integration
branch, never by the state file. When the two disagree, git wins and the state is corrected.

## Commands: planning

| Command | Does | Stdout beyond `kind` |
| --- | --- | --- |
| `intake resolve --project <dir> --target '<plan-path-or-task>' [--budget <n>h\|<n>m] [--max-agents N] [--out <dir>] [--resume [<slug>]] [--force]` | Resolves the argument. A readable file is a plan: fixes the slug, fingerprints the file, records `HEAD`, creates the run directory. Anything else is a task: nothing is created. | `target` (`plan`, `task` or `resume`), `slug`, `run_dir`, `plan_path`, `fingerprint`, `base_ref`, `base_sha`, `budget_minutes`, `max_agents`, `max_agents_reason`, `out_dir`, `existing_run`, `reusable`, `intake_written`, `superseded_to`, `stops[]` |
| `intake facts` | Mines the repository at `base_sha`. | `path`, counts per hotspot class |
| `intake seed` | Writes the draft with `run` filled and every planner field empty. | `path` |
| `baseline --gate 'G-id=<cmd>' ...` | Runs each gate once in the project directory and times it. Exit 1 when any is red. | `gates{}`, `red[]`, `dirty_files` |
| `plan check [--draft <path>] [--fill] [--final]` | Validates the draft. `--fill` also computes `computed`, writes `tasking-plan.json` and renders the briefs. `--final` also fails when a warning code is missing from the rendered plan. | `errors` and `warnings` (counts), `error_codes[]`, `warning_codes[]`, `report_path` (the rows are in that file); with `--fill`: `plan_path`, `plan_hash`, `chosen_k`, `wall_p50`, `fits_budget`, `bottleneck`, `speedup`; with `--final`: `human_plan_path` |
| `plan render plan [--out <dir>]` | Renders the human tasking plan. | `path` |
| `plan render briefs` | Renders the builder and validator briefs. | `count`, `dir` |
| `plan render critic-view` | Writes the rationale-stripped view and one brief file per lens. | `path`, `briefs[]` |
| `plan rules [--markdown] [--check <file>]` | Prints the rule table; `--check` exits 1 when the file's table differs. | `rules[]` |
| `plan owns --ws <id>` | Reads paths on stdin, one per line. Exit 1 when the workstream may not change one of them. | `ok[]`, `offenders[]` |
| `approve --k <n> [--answers <json-file>] [--waive <gate-id>]` | Records the approval against the current `plan_hash`. `--waive` alone, before a plan exists, records that the user accepts a gate that is red at base. Exit 3 `stale_plan` when the draft changed since the last fill. | `plan_hash`, `k`, `waive_baseline[]` |
| `calibrate --project <dir>` | Recomputes size medians from `history.jsonl`. Sizes with fewer than 5 samples keep the defaults. | `path`, `n{}` |
| `planner-pin` | Prints the pin from `agents/swarm-planner.md` frontmatter. | `model`, `effort`, `agent_file` |

## Commands: execution

| Command | Does | Stdout beyond `kind` |
| --- | --- | --- |
| `preflight` | Checks everything that would stop a run before any worktree exists. Exit 1 when `stops` is not empty. | `stops[{code, detail}]`, `provision`, `disk_estimate_mb`, `dirty_overlap[]`, `path` |
| `init` | Creates the integration branch at `base_sha` and its worktree, provisions it, snapshots the user's checkout, writes `run_initialized`. | `integration_branch`, `integration_wt`, `base_sha`, `provision`, `already` |
| `doctor --canary` | Creates a scratch worktree from the integration tip, provisions it, runs the per-worktree gates, removes it. Exit 1 with `kind` `worktree`, `provision` or `gate` when a step fails. | `seconds`, `detail_path` |
| `args [--k <n>] [--workers auto\|inherit\|<model>] [--retry-failed]` | Writes the scheduler's input for every workstream that is not merged. Writes `run_started`. | `path`, `concurrency`, `workstreams`, `done` |
| `start --ws <id>` | Creates the workstream's worktree and branch from the integration tip, provisions it, assigns its slot. Exit 3 `deps_unmerged`, `branch_diverged` or `already_merged`. | `wt`, `branch`, `sha`, `slot`, `already` |
| `exec --ws <id> -- <cmd...>` | Runs a command in the workstream's worktree with its slot environment. Passes output and exit code through. | (none) |
| `check --ws <id>` | Proves ownership, stages owned paths only, commits, runs the gates in a gate slot, and runs a red gate once more with every slot held. Exit 1 with `kind` `ownership`, `escape`, `empty_diff`, `branch_integrity`, `conflict_unresolved`, `gate` or `gate_timeout`. Exit 3 `checks_exhausted`. | `sha`, `n`, `detail_path`, `offenders[]`, `smells{}`, `flaky_gates[]` (red, then green on the rerun) |
| `verdict --ws <id> --sha <sha> (--pass \| --fail) [--file <json>]` | Records the validator's verdict for a checked SHA. Exit 3 when the SHA has no passing check. | `sha`, `pass` |
| `sync --ws <id>` | Merges the integration tip into the workstream's worktree. Exit 1 `conflict` leaves the markers for the builder. | `clean`, `conflicted[]`, `base_sha` |
| `integrate <id@sha>...` | Trial squash-merges each candidate, runs the fast gate, advances the branch by compare-and-swap. Exit 1 when any candidate is rejected. | `merged[]`, `rejected[{id, kind, detail_path}]`, `integration_sha`, `flaky[]` (gate ids), `already`, `already_merged[]` |
| `next` | The ready set, for the agent-engine fallback. | `ready[]`, `running[]`, `waiting[]`, `blocked[]`, `finished` |
| `status [--ws <id>]` | A summary small enough for the orchestrator's context. | `run{}`, `counts{}`, `workstreams[{id, status, kind}]`, `escapes[{ws, n, detail_path}]` (checks that found an edit in the user's checkout); with `--ws`: `wt`, `branch`, `checked_sha`, `verdict_sha`, `detail_path` |
| `record --results <json-file>` | Writes the scheduler's final status for every workstream that did not merge, and keeps the findings and questions of a failed or parked one in `last-result.json`. Writes `run_finished`, or `run_paused` when work is parked or held. | `counts{}`, `run`, `held[]` |
| `resume [--retry-failed] [--hold <id,id>]` | Reconciles the state with git, then behaves as `args`. `--hold` leaves the named workstreams and everything that depends on them out of the scheduler's input and does not change their state. Exit 3 `unknown_ws`. | `reconciled[]`, `path`, `concurrency`, `workstreams`, `done`, `held[]` |
| `final-gate [--bisect] [--all] [--no-rerun] [--timeout-seconds N]` | Runs the full gate on the integration tip, gate by gate (default timeout one hour each). A red gate is run once more unless `--no-rerun`. Gates that passed at this commit in an earlier call are not run again unless `--all`. `--bisect` names the first bad workstream commit; `@base` means the gate was already red at the base. Exit 1 when red. | `pass`, `failed`, `first_bad_ws`, `first_bad_commit`, `integration_sha`, `detail_path`, `skipped[]`, `flaky[]` |
| `report` | Computes measured times from the events and writes the report. Appends to `history.jsonl`. | `path`, `metrics_path`, `wall_minutes`, `active_wall_minutes`, `agent_minutes`, `measured_speedup`, `claimed_speedup`, `predicted_wall_p50`, `history_added` |
| `cleanup [--branches] [--include-unmerged --confirm <slug>]` | Removes worktrees that are merged, clean and unchanged since their merge. Anything else needs the typed confirmation. | `removed[]`, `kept[{id, why}]` (`unmerged`, `dirty`, `moved_since_merge`, `remove_failed`), `branches_deleted[]`, `integration_removed` |

Rejection kinds from `integrate`: `conflict` (textual), `semantic` (the fast gate is red with this
candidate), `no_passing_check`, `no_verdict`, `stale_sha` (the SHA is not the branch tip),
`deferred` (the time budget for one call ran out before this candidate was tested).

## Resume

`resume` never trusts the state file over the repository.

1. Break locks whose owner process is gone.
2. In the integration worktree, abort any merge in progress and reset the detached HEAD to the
   integration branch. The branch itself is never rewound.
3. For each workstream, read the truth from git:

| Found | Action |
| --- | --- |
| A trailer commit for it on the integration branch | `merged`, whatever the state said |
| A passing check and a passing verdict for its branch tip, not merged | goes straight to the merge queue |
| A passing check for its tip, no verdict | goes to validation |
| `building`, worktree has uncommitted work | work is kept byte for byte; `ws_interrupted` is written; the next builder is told to inspect `git status` first. An interrupted attempt does not count against the cap, up to 2 interrupts |
| `failed` or `parked` | stays, unless `--retry-failed`. A failed one that is retried carries the last validator's findings to its first builder |
| Named by `--hold`, or depending on one that is | left out of the scheduler's input; its state is not changed |
| State names a worktree or branch that does not exist | exit 3 `run_corrupt`. Start over with the skill's `--force`, which makes `intake resolve` move the run directory to `<slug>-superseded` |

4. Write `workflow-args.json` for the workstreams that remain, with the merged ones in `done`.

A scheduler that is killed (a stopped Workflow, a closed session, a crash) writes no `run_paused`,
so when it stopped is not recorded. `report` treats the stretch from the last event before a
`run_resumed` to that `run_resumed` as paused, and says so: `metrics.json` carries
`unrecorded_stops` and `unrecorded_stop_minutes`, and the report states the minutes. Work an agent
did after that last event and before the kill is not counted in any time.

The Workflow tool's own `resumeFromRunId` is not used. Its cache replays agent calls by position,
and this scheduler's call order depends on which workstream finishes first.

## Changing the plan during a run

The user's answer to a parked workstream often changes the plan: one more owned path, a reworded
`done_when`, a dependency. The approval is bound to the plan's hash, so a changed plan is approved
again. The planner's calls are usually used up by then, and the change is small, so it is made
mechanically:

1. Keep a copy of `tasking-plan.draft.json`. Change the draft with a small script, not by hand,
   and keep the script: it is the record of what changed, and it can be run again on the copy.
2. Record the user's decision as one entry of `open_questions` with `blocking: false`, the
   decision as its `default`, and the workstreams it binds in `affects`. The briefs print it under
   "Decisions already made". A builder never sees the conversation, so a decision that is only
   said in chat does not reach it.
3. `plan check --fill --final`, then `plan render plan`. Fix every error. Compare the draft with
   the copy and confirm that only the intended workstreams and top-level keys differ.
4. Add the answer, in the user's words, to the answers file, and run
   `approve --k <n> --answers <file>`. Note in it where the user chose against the recommendation.
5. `resume --retry-failed`, launch the scheduler, `record`.

What such an edit usually trips over in the checker:

- `notes` has a length limit. Put a decision in `open_questions`, not in the notes.
- A `depends_on` entry is an object `{on, why}`.
- An owned path is `existing` when it is tracked at the base commit, and `new` otherwise, also
  for a file that another workstream of this run created.
- A path that two workstreams own needs an order between them, also when one of them has merged.

Never record an approval the user did not give. A change the user did not ask for is asked first.
