# Plan: `swarm-orchestrate` skill

**Status:** Built and verified (v2.17.0). The record is at the end:
[Record](#record-2026-12-02).

Repo: `/Users/q/Documents/Projects/BespokeAgentics/bespoke-agentics-cc-plugin` (v2.16.0 → v2.17.0).
Size: about 4 hours of agent work (my estimate, not measured).

## Context

The plugin can run a plan one workstream at a time (`workstream-orchestrate`), and that skill is
sequential on purpose ("No parallel waves, no worktrees", pinned by an eval). Nothing in the plugin
gives each coding agent its own worktree or merges several agents' branches back together.

The new skill fills that gap. It has a planner pinned to Fable at high effort cut a plan into
workstreams that can really run in parallel, sizes the swarm from a schedule simulation, renders a
narrow brief per agent, and then runs the swarm in git worktrees and merges validated work into one
integration branch. Target: a typical multi-day task done in 2 to 4 hours of wall-clock, with
predicted and measured times recorded so the claim is measured, not asserted.

## Decisions

Yours (answered this session):

| Decision | Answer |
|---|---|
| Scope | Plan and run. `--plan-only` stops after the tasking plan. |
| Fable High | Pinned in one place: `agents/swarm-planner.md` frontmatter (`model: fable`, `effort: high`). Flags override. Workers get a tier per workstream. Recorded as an exception to the repo's no-pins rule. |
| Name | `swarm-orchestrate`, invoked as `/bespoke-agentics:swarm-orchestrate`. |

Mine (defaults; change any at approval):

| Topic | Default | Why |
|---|---|---|
| Command wrapper | None | The sibling `workstream-orchestrate` has none. A same-named command plus skill would put two entries in the slash picker. |
| Script language | Node ESM, zero dependencies, `node:test` | The Workflow template is JavaScript, so the scheduler, its simulator and both test suites run under one runner. Precedent: `skills/arch-ratchets/scripts/ratchet.mjs`. |
| Engine | One Workflow per run with a rolling scheduler. `--engine agent` fallback runs waves from the main session. | A workstream starts the moment its dependencies are merged. Waves wait for the slowest member of each level. |
| Worktrees | Created by the skill's script, not by harness `isolation: "worktree"` | Harness worktrees are cut from the remote default branch, so a dependent workstream would not see merged dependencies. |
| History | Squash: one Conventional Commit per workstream on the integration branch | Linear and bisectable. Matches the sibling's one commit per validated workstream. |
| `--max-agents` | 8 (hard ceiling `min(16, CPUs - 2)`) | Gates are CPU-bound and contention between concurrent gates is not modelled. |
| Human plan location | `plans/swarm/<slug>-tasking-plan.md` in the target project (its wiki instead, if it has one) | A `--plan-only` result must be visible and shareable. |
| Dirty user tree that overlaps the plan | Ask: commit first, or proceed from HEAD | The user's checkout is never modified. |
| Flaky gate | One rerun, accept if green, report loudly | Avoids parking good work on a known-flaky test. |

## How it works

```
Phase P  raw task only: draft a plan, confirm, save
Phase 0  Intake       script   resolve target, fingerprint, repo facts, seeded draft
Phase 1  Ground       1-4 Explore agents re-verify anchors and map touched files; main session
                               runs every gate once at base (a red baseline stops here)
Phase 2  Decompose    ONE swarm-planner call (Fable, high) writes tasking-plan.draft.json
Phase 3  Check        script   validate, compute levels / critical path / swarm size / prediction,
                               render briefs and the human plan
Phase 4  Critique     2-3 cold swarm-critic agents, one lens each, on a rationale-stripped view
Phase 5  Revise       confirmed findings back to a fresh planner call, then Phase 3 again
                      (caps: 4 planner calls, 2 critique rounds)
Phase 6  Approve      ONE AskUserQuestion batch. --plan-only stops here.
Phase 7  Run          canary, then the rolling swarm: build -> check -> validate -> merge
Phase 8  Close        full gate on the integration branch, report, cleanup of merged worktrees
```

### Tasking plan (`tasking-plan.json`)

Three writers, enforced by the checker:

- **Script seeds** `run`: slug, source fingerprint, `base_sha`, integration branch, budget, cap.
- **Planner writes**: `verdict` (`swarm | sequential | blocked`), `mission`, `source_tasks` (verbatim
  quotes with a disposition), `environment` (setup commands, env files, exclusive resources, port
  strategy, per-slot `env_overrides`), `gates` (catalog; `per_worktree`, `post_merge_fast`,
  `final_full`), `guardrails`, `hard_gates`, `contracts` (id, artifact path, symbols), `hotspots`,
  `workstreams`, `stop_and_ask`, `definition_of_done`, `open_questions`.
- **Script computes** `computed`: `plan_hash`, effective dependencies, levels, dispatch priority,
  tiers, estimates, brief sizes, baseline timings, critical path, the per-k schedule table,
  `chosen_k`, bottleneck, warnings. A draft that contains `computed` is rejected.

A workstream: `id` (WS-n), `title`, `goal`, `kind` (contract, deps, feature, refactor, migration,
test, docs, integration), `tasks`, `owned_paths` (exact files or directory prefixes with `except`;
no globs), `read_first` (path, line range, why), `consumes` / `provides`, `depends_on` (each with a
`why`), `gates`, `done_when`, `hard_gates`, `exclusive`, `size` (S/M/L), `risk`, `notes`,
`tier_override`, `inferred`.

How the planner creates parallelism (playbook in `references/decomposition.md`):

1. Contract-first: a level-0 workstream lands shared types, schemas and stubs, so consumers build
   against a frozen file.
2. Dependency inversion: depend on a contract, not on an implementation. This shortens the critical path.
3. Hotspot strategies for shared files (lockfile, route registry, barrel exports, migrations):
   `reserved_slots`, `single_owner`, `sequential`, `generated`, `union`.
4. One level-0 `deps` workstream owns the manifest and lockfile.
5. Split the heaviest critical-path workstream after the first simulation.

The planner refuses (`verdict: sequential`, with an offer to run `workstream-orchestrate`) when the
best predicted speedup is under 1.3x or fewer than 3 workstreams survive.

### Mechanical checks (`swarm.mjs plan check`)

Exit 0 ok, 1 errors, 2 bad input. Errors:

- Shape and identity: `E-SCHEMA`, `E-COMPUTED`, `E-ID`, `E-FINGERPRINT`, `E-BASE`.
- Dependencies: `E-DEP-UNKNOWN`, `E-DEP-SELF`, `E-DEP-CYCLE`, `E-DEP-NOWHY`.
- Contracts: `E-CONTRACT-PROVIDER` (exactly one), `E-CONTRACT-UNKNOWN`, `E-CONTRACT-ARTIFACT`.
- Ownership: `E-PATH-FORM`, `E-OWN-EMPTY`, `E-OWN-OVERLAP` (two workstreams not ordered in the
  graph cover the same path), `E-OWN-MISSING`, `E-OWN-EXISTS`, `E-OWN-IGNORED`.
- Hotspots: `E-HOTSPOT-OWNER`, `E-HOTSPOT-UNDECLARED` (a mined lockfile, manifest or migration
  directory is owned but not declared).
- Reading: `E-READ-MISSING`, `E-READ-RANGE`, `E-READ-FUTURE`.
- Gates and done conditions: `E-GATE-EMPTY`, `E-GATE-UNKNOWN`, `E-GATE-BASELINE`, `E-DONE-EMPTY`,
  `E-DONE-VAGUE`, `E-DONE-NOGATE`, `E-HG-OWNER`.
- Coverage: `E-COVER-TASK`, `E-COVER-UNKNOWN`, `E-COVER-WHY`, `E-QUOTE` (a quote is not in the source).
- Environment and size: `E-EXCL-UNKNOWN`, `E-PORT`, `E-BRIEF-BUDGET`; at run start `E-HASH`.

Warnings (fixed, or carried verbatim into the plan's Risks section): `W-OWN-SEQUENTIAL`,
`W-HOTSPOT-CANDIDATE`, `W-READ-RACE`, `W-CONTRACT-UNUSED`, `W-OVERSIZE`, `W-TINY`, `W-SIZE-LOW`,
`W-NO-INTEGRATION`, `W-DEPS-LATE`, `W-GATE-DB`, `W-GATE-UNTIMED`, `W-BRIEF-HEAVY`,
`W-SPEEDUP-LOW`, `W-SEQ-CHAIN`, `W-MERGE-QUEUE`, `W-BUDGET-P90`.

`swarm.mjs plan rules --markdown` prints the rule table. A test asserts that
`references/tasking-plan.md` matches it, so the rules have one source.

### Swarm size

The script simulates the schedule for k = 1 to the cap, using the same policy the scheduler runs:
longest remaining path first, one slot held from worktree start to end of validation, merges
serialized, exclusive resources held until merged.

- Duration per workstream: setup + build(size) x attempts(risk) + measured gate seconds + validate(size).
- Chosen k: the smallest k whose predicted wall-clock is within 5% of the best. If that misses
  `--budget` (default 4h) and a larger k fits, the smallest k that fits.
- Report: per-k table, critical path, speedup against k = 1, one named bottleneck
  (`critical_path`, `merge_queue`, `exclusive:<id>`, `width`, `overhead`).
- Over budget: the planner gets one recut packet naming the bottleneck and the matching move. If
  two recuts each gain under 10%, the user chooses: run over budget, accept a named deferral list,
  raise the budget, or stop at the plan.
- Honesty: size-to-minutes numbers live in `assets/calibration.default.json`, marked "author
  estimate, unmeasured". Every rendered number says "uncalibrated estimate" until
  `.swarm/history.jsonl` holds 5 or more measured samples for that size.

### Narrow context

- Briefs are rendered by the script from the JSON and a frozen template. The planner never writes one.
- A brief holds: the workstream's goal, its source-task quotes, may-edit / may-create /
  must-not-touch, ordered `read_first` with line ranges, consumed contracts as path plus symbols,
  gate commands, `done_when`, guardrails, environment notes, and the return contract.
- A brief never holds: other workstreams' goals, the dependency graph, the schedule, estimates,
  the planner's notes, critic findings, or the whole plan.
- Context budget: brief bytes + `read_first` ranges + owned existing files, default limit
  300,000 bytes (`E-BRIEF-BUDGET`). Shown as "about N tokens (bytes / 3.5, estimate)".
- Worker tiers come from `assets/roster.json` (kind, risk, hard gate present), as model aliases.
  `--workers inherit` uses the session model for every worker.
- The orchestrator reads only JSON summaries (`preflight.json`, the Workflow return,
  `swarm.mjs status`, `report.md`). It never reads briefs, check files or transcripts.

### Execution

Trust model: agents carry out work; `swarm.mjs` owns the state machine and re-checks every
precondition on disk. An agent's "gates pass" is never evidence.

**Worktrees**

- Location `<repo>/.claude/worktrees/swarm-<slug>-<ws-id>`, branch `swarm/<slug>/<ws-id>`, created
  with `git worktree add --lock`. `.claude/worktrees/` and `.swarm/` are added to `.git/info/exclude`.
- Integration: branch `swarm/<slug>/integration`, worked on in a script-owned worktree
  `swarm-<slug>-_integration` kept on a detached HEAD. The user's checkout is never the working
  directory of a mutating git command.
- Base: `BASE_SHA` is the user's HEAD at pre-flight. Each workstream worktree is cut from the
  integration tip at start, and `start` refuses unless every dependency is merged.
- Provisioning: once into `_integration`, then per worktree by copy-on-write clone of the ignored
  dependency directories (`cp -c -R` on APFS, `cp --reflink=always -R` on Linux), else a frozen
  offline install. `.env*` files are copied (same rule as `skills/worktree-ops/scripts/wt-new.sh`).
- Ports and databases: each worktree gets a slot number; the plan's `env_overrides` are templated
  per slot. What cannot be isolated is declared `exclusive` and serialized by the scheduler.

**Per-workstream loop**

| Step | Who | Kind |
|---|---|---|
| `start` | builder runs the script as its first action | deterministic: worktree, provisioning, slot |
| build | builder agent, tier from the roster | judgment |
| `check` | builder runs the script before returning | deterministic: owned-path proof, staging of owned paths only, WIP commit, gates with captured exit codes, counts of added `.skip` / `@ts-ignore` / `as any` |
| validate | fresh read-only validator, `opus` high by default | judgment: acceptance criteria with `file:line`, test honesty, contract conformance, one adversarial probe, hard-gate proofs |
| `integrate` | one small courier agent runs the script | deterministic: trial squash-merge, fast gate, advance the ref |

- The builder runs `start` and `check` itself, so a failed check is fixed in the same context. The
  script writes `check-aN.json`; `integrate` refuses any SHA without a passing check file, and the
  validator must return the SHA it judged.
- Caps: 3 build attempts per workstream, 2 integration rounds, then the workstream is parked.
- A failed or parked workstream blocks only its dependents. Independent workstreams keep running.
- Circuit breaker: 3 failed or parked workstreams, 2 integration environment errors, or an edit
  that escaped into the user's checkout stop new admissions and let in-flight work finish.

**Integration (`swarm.mjs integrate A@sha B@sha ...`, under a file lock)**

1. In `_integration` on a detached HEAD, `git merge --squash` each candidate in id order. A
   textual conflict rejects that candidate (`conflict`) and resets to the last good commit.
2. Run the plan's regenerate commands (lockfile, generated clients). Commit with trailers
   `Swarm-Run`, `Swarm-Workstream`, `Swarm-Source`.
3. Run the fast gate once for the batch.
4. Green: `git update-ref <integration> <new> <old>` (compare-and-swap). The branch only ever
   moves forward to gated commits. Red: bisect the batch, keep the green prefix, reject the culprit
   (`semantic`).
5. A rejected workstream gets one resync round: merge the integration tip into its worktree, fix
   inside its owned paths only. A fix needing other files parks it for the user.

Nothing is ever reverted on a branch, pushed, opened as a PR, or merged into the user's branch.

**Scheduler** (`assets/workflow-templates/swarm-dag.mjs`, generic, everything specific in `args`)

Plain-JS promises: one memoized promise per workstream that awaits its dependencies' merges, an
admission queue that grants a concurrency slot plus all exclusive resources at once (no
hold-and-wait), and a merge queue that batches whatever is ready into one `integrate` call. It is
unit-tested by compiling the file inside a `node:vm` context with stubbed `agent`, `log`, `phase`,
`args`, `budget` and a virtual clock, with `Date.now`, `Math.random` and Node APIs poisoned.

**State and resume** (`<project>/.swarm/<slug>/`)

- `events.jsonl`: append-only, one line per transition, stamped by the script (the Workflow has no
  clock). `state.json`: a view rebuilt from it, written atomically under a lock.
- `--resume`: git wins over state. Reset `_integration` to the integration ref, mark any workstream
  with a trailer commit as merged, keep uncommitted work in a `building` worktree untouched, then
  launch a fresh Workflow over the remaining graph. Workflow `resumeFromRunId` is not used, because
  its cache is positional and this scheduler's call order depends on timing.
- Measurement: `report` computes gross and active wall-clock, agent-time, estimate-to-actual ratio
  per workstream and a time-in-state breakdown from `events.jsonl`. It prints the measured speedup
  (agent-time / wall-clock) and, labelled as an estimate, the claimed one.

**Human gates.** One approval by default. Stops before approval: dirty tree overlapping the plan,
red baseline, existing run for the slug, detached HEAD, shallow clone, submodules, a gate that
targets a shared database. During the run, a parked workstream never stops the others; everything
parked is asked in one batch when nothing more can progress. A refuted hard gate is never waived
without the user. Cleanup removes only worktrees that are merged and clean; anything else needs
`--include-unmerged --confirm <slug>`.

### Arguments

```
'<plan-path-or-task>' [--plan-only] [--budget <n>h|<n>m] [--max-agents N]
                      [--planner <model>[:<effort>]] [--workers auto|inherit|<model>]
                      [--engine workflow|agent] [--out <dir>] [--no-tracker] [--no-screens]
                      [--resume [<slug>]] [--retry-failed] [--force]
```

`--no-tracker` (v2.19.0) turns off the progress page that `swarm-tracker` otherwise creates for
every run. `--no-screens` keeps the page but uploads none of the pictures the run's tests took.
Both flags are read by the orchestrating session, not by `swarm.mjs`. Reasoning:
`docs/plans/swarm-tracker.md`, "Decisions".

### Script CLI (`skills/swarm-orchestrate/scripts/swarm.mjs`)

Stdout is exactly one JSON object. Exit codes: 0 ok, 1 negative result, 2 bad input,
3 precondition refused, 4 environment failure. Every subcommand is idempotent.

```
intake resolve|facts|seed          plan check [--fill] [--final]     plan render plan|briefs|critic-view
plan rules [--markdown|--check]    plan owns --ws <id>               calibrate
preflight [--baseline]             init [--force]                    args [--resume] [--retry-failed]
doctor --canary                    start --ws <id>                   exec --ws <id> -- <cmd>
check --ws <id>                    sync --ws <id>                    integrate <id@sha>...
next                               status [--json]                   resume
final-gate [--bisect]              report                            cleanup [--include-unmerged --confirm <slug>]
planner-pin                        (prints model and effort parsed from agents/swarm-planner.md)
```

## Files

Create:

```
skills/swarm-orchestrate/SKILL.md                         (under 500 lines; house pattern of skills/edge-cases/SKILL.md)
skills/swarm-orchestrate/references/decomposition.md      (planner playbook)
skills/swarm-orchestrate/references/grounding.md          (Explore packets, grounding.json, baseline.json)
skills/swarm-orchestrate/references/tasking-plan.md       (field reference + generated rule table)
skills/swarm-orchestrate/references/sizing.md             (model, k rule, recut moves, calibration labels)
skills/swarm-orchestrate/references/packets.md            (planner, critic, builder, validator, courier packets + return contracts)
skills/swarm-orchestrate/references/execution.md          (loop, stop conditions, agent-engine fallback)
skills/swarm-orchestrate/references/integration.md        (merge queue, hotspots, rollback)
skills/swarm-orchestrate/references/state-and-resume.md
skills/swarm-orchestrate/references/probes.md             (each probe and its recorded result)
skills/swarm-orchestrate/assets/{calibration.default.json, limits.json, roster.json, hotspot-patterns.json}
skills/swarm-orchestrate/assets/templates/{tasking-plan.md, worker-brief.md, validator-brief.md, critic-brief.md, tasking-plan.draft.json}
skills/swarm-orchestrate/assets/workflow-templates/swarm-dag.mjs
skills/swarm-orchestrate/scripts/swarm.mjs
skills/swarm-orchestrate/scripts/lib/{git,lock,state,intake,facts,plan,own,schedule,render,provision,gates,integrate,report}.mjs
skills/swarm-orchestrate/scripts/swarm.test.mjs           (throwaway git repos)
skills/swarm-orchestrate/scripts/template.test.mjs        (scheduler under stubbed globals)
skills/swarm-orchestrate/evals/evals.json
skills/swarm-orchestrate/evals/fixtures/{shop-api/setup.sh, plans/*.md, schedule-vectors.json}
agents/swarm-planner.md                                   (tools: Read, Grep, Glob, Bash, Write; model: fable; effort: high)
agents/swarm-critic.md                                    (tools: Read, Grep, Glob, Bash; no pin; shape of agents/cold-reviewer.md)
.github/workflows/swarm-orchestrate.yml                   (pattern of .github/workflows/hardening-suite.yml)
docs/plans/swarm-orchestrate.md                           (this plan, then the record: decisions, verification table, Not verified)
```

Modify:

- `README.md`: Primary Skills row, `### When to Use the Swarm-Orchestrate Command` after the
  Workstream-Orchestrate section, two Agents rows, Node prerequisite.
- `CLAUDE.md`: a "When to Use the Swarm-Orchestrate Command" table with a one-line differentiator
  against `workstream-orchestrate`, and Plugin Structure lines for the skill and both agents.
- `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`: 2.16.0 → 2.17.0, new keywords.
- `skills/workstream-orchestrate/SKILL.md`: one line pointing to the parallel sibling.

Reuse, not rewrite:

- Packet wording, universal guardrails and hard-gate proof rules:
  `skills/workstream-orchestrate/references/{subagent-packets,hard-gate-proofs}.md`.
- Vague done-condition patterns: port `VAGUE_PATTERNS` and `ANCHOR` from
  `skills/graph-harness/runtime/core/contract.ts`; a test feeds both the same strings.
- Tree-hash guard for the user's checkout: the method in `skills/edge-cases/scripts/tree_state.py`.
- Throwaway-repo test setup: `skills/arch-ratchets/scripts/ratchet.test.mjs`.
- Cold critic briefs without author reasoning: `skills/cold-review/SKILL.md`.
- Typed-confirmation cleanup: `skills/worktree-ops/scripts/wt-clean.sh`.

## Defects found while exploring (fixed first, each reported in the recap)

| # | Defect | Fix |
|---|---|---|
| 1 | `skills/worktree-ops/scripts/wt-clean.sh:60` passes `--force` to `git worktree remove` on every run (`${FORCE:+--force}` with `FORCE=0`), then forces again in the fallback. | Force only when `--force` was given; drop the unconditional fallback. Add `wt-clean.test.mjs` (a `git` shim on PATH records the arguments) and wire it into CI. |
| 2 | `docs/plans/architectural-hardening-suite.md:4` says "Built, uncommitted (v2.16.0)"; it shipped in commit `2d6fec9`. | Correct the status line. The file's existing uncommitted edit is kept. |
| 3 | Four script test suites run in no CI workflow: `skills/edge-cases/scripts/test_scripts.py`, `skills/project-db/scripts/test_db.py`, `skills/project-ontology/scripts/test_ontology.py`, `skills/session-hooks/tests/`. | Run each locally. Add `.github/workflows/skill-script-tests.yml` for the green ones. If one fails for a reason that is not a small fix, I stop on that item and tell you. |
| 4 | `.claude/hooks.json` registers a patch-bump hook that Claude Code may not load from that path (unverified). | Check against the Claude Code docs. Report what I find; the file is your tooling, so I change nothing there without your say. |

## Build order

1. Save this plan to `docs/plans/swarm-orchestrate.md` (the repo's plan location).
2. Fix defects 1 to 3 with their tests.
3. Run the probes below in a scratch repo under the session scratchpad; record results in
   `references/probes.md`. Adjust the design where a probe disagrees.
4. Freeze the two interfaces first: the tasking-plan shape and the `swarm.mjs` CLI contract.
5. Build in parallel where files are disjoint: script library + `swarm.test.mjs`; scheduler
   template + `template.test.mjs` (joined by `schedule-vectors.json`); SKILL.md + references +
   agents + templates.
6. Packaging: README, CLAUDE.md, manifests, CI workflow, evals, the sibling's pointer line.
7. End-to-end run on the fixture repo, then finish the plan record with a verification table and
   a "Not verified" list.

No commit unless you ask. If you do, I check the staged version first because of defect 4.

## Probes (undocumented harness behaviour the design depends on)

| Probe | Experiment | Expected | If not |
|---|---|---|---|
| P1 | A Workflow agent edits a file under `.claude/worktrees/<x>` | No permission prompt | `preflight` prints the allow rules needed as a precondition |
| P2 | A Workflow agent calls `EnterWorktree({path})` into a pre-created worktree; two agents concurrently; parent runs `pwd` | Each agent's cwd is its own worktree; parent unchanged | Stay on absolute-path briefs plus `swarm.mjs exec` (the default) |
| P3 | One agent with `isolation: "worktree"` reports base commit and branch | Base is the remote default branch | Confirms why harness worktrees are not used |
| P4 | 10 courier calls against a stub printing random SHAs | 10 of 10 exact | Use a stronger model for the courier |
| P5 | A courier runs a 9-minute command with the timeout set | Returns uncut | Lower the bisect time budget |
| P6 | Does the new `swarm-planner` agent type resolve in-session, and does it run on Fable at high effort | Yes | Launch `general-purpose` with the agent file's body and the pin read by `swarm.mjs planner-pin` |
| P7 | `budget.spent()` before and after one agent with no token target | Positive delta | Omit tokens from metrics |

`merge=union` scope and copy-on-write cloning are plain git and filesystem behaviour, so they are
unit tests, not probes.

## Verification

1. `node --test skills/swarm-orchestrate/scripts/swarm.test.mjs skills/swarm-orchestrate/scripts/template.test.mjs`
   - Plan checker: one mutation per error code yields exactly that code; overlap cases (file/file,
     dir/file, nested, `except`, case-only, graph-ordered); `--fill` is byte-identical across runs.
   - Simulator: a chain gives speedup 1.0; independent workstreams scale until the merge queue
     binds; an exclusive resource serializes two workstreams; chosen k rule; each bottleneck label.
   - Execution: disjoint dirty tree leaves the user's checkout byte-identical; owned-path violation
     stages nothing; an edit written to the main checkout is flagged; conflict and red-gate
     rejections leave the ref unchanged; batch of three with a bad middle merges the other two;
     repeated `integrate` makes no new commit; resume with a half-merged integration worktree;
     resume keeps uncommitted work; 20 concurrent `check` processes leave a valid event log;
     cleanup refuses unmerged work without the typed confirmation.
   - Scheduler: a dependent starts only after its dependency merges; peak concurrency never exceeds
     the cap; a failure blocks only dependents; circuit breaker; no clock, randomness or Node API
     touched; virtual-time makespan equals the simulator's for every vector.
2. `python3 scripts/check-invocation-policy.py && python3 scripts/test-check-invocation-policy.py && python3 scripts/validate-marketplace.py && python3 scripts/check-hook-timeouts.py`
3. `node skills/swarm-orchestrate/scripts/swarm.mjs plan rules --check skills/swarm-orchestrate/references/tasking-plan.md`
4. `--plan-only` on fixture plan `clean-parallel.md`: `plan check --final` exits 0, the human plan
   is written, no worktree or branch exists, `git status` is unchanged outside the output directory.
   Fixture `strictly-sequential.md` returns `verdict: sequential`; `hidden-hotspot.md` declares the
   route registry and lockfile as hotspots with one owner each.
5. Full run on `clean-parallel.md` in the fixture repo: every workstream merged as one commit on
   `swarm/<slug>/integration`, the final gate green, the user's checkout byte-identical, and
   `report.md` showing predicted against measured wall-clock.
6. Kill the Workflow mid-run and `--resume`: merged workstreams are skipped and the run completes.

## What approval of this plan authorises

- The probes: one small Workflow (about 8 short agents) and one Agent call, in a scratch repo.
- Steps 5 and 6 of verification: Workflow runs of about 12 small agents each on the throwaway
  fixture repo, including a planner call on Fable at high effort.
- Parallel subagents for build-order step 5.

## Known limits, stated in the skill's docs

- Size-to-minutes numbers are unmeasured priors until a project has run history.
- Gate contention between concurrent worktrees on one machine is not modelled; this is why the
  default cap is 8.
- Ownership proof is accident-proof, not malice-proof: changes to git-ignored files are invisible.
- The 2-to-4-hour target is a design goal. Each run reports its measured speedup.

## Record (2026-12-02)

Everything above is the plan as approved. This section is what was built and what was checked.
Local environment for every result: macOS arm64, Node 26.7, a session on Fable 5.2.

### Verification

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Unit suites, `node --test skills/swarm-orchestrate/scripts/*.test.mjs` | Pass: 320 of 320 | Eight files: plan 124, template 56, schedule 46, exec 33, integrate 30, foundation 20, provision 6, plan-extras 5 |
| 2 | Repository guards | Pass | Invocation policy holds, 10 of 10 tamper cases caught. Marketplace: 3 entries install clean, 13 of 13 tamper cases caught. Hook timeouts: 564 files, all at most 600 s |
| 3 | `swarm.mjs plan rules --check references/tasking-plan.md` | Pass | The 55 rules in the reference match the checker |
| 4a | Plan only, `clean-parallel.md` | Pass | `plan check --fill --final` exit 0, 5 workstreams, k = 3 |
| 4b | Plan only, `strictly-sequential.md` | Pass | Planner verdict `sequential`: 1 workstream, speedup 1x, warnings `W-SPEEDUP-LOW` and `W-SEQ-CHAIN`. Human plan written; no worktree, no branch; `git status` shows only `plans/swarm/` |
| 4c | Plan only, `hidden-hotspot.md` | Pass | Verdict `swarm`, 6 workstreams, k = 4. Hotspots with one owner each: route registry (WS-0), `package.json` and `package-lock.json` (WS-1). Same git state as 4b |
| 5 | Full run of `clean-parallel.md` on the fixture repo | Pass | 5 of 5 merged, one commit per workstream on `swarm/clean-parallel/integration`, each with one passing check and one passing verdict. Final gate green (27 of 27 tests). The user's checkout is byte-identical: `HEAD` and index unchanged, the one untracked file has the hash recorded at `init`, 0 escapes. `cleanup` removed all 6 worktrees |
| 6 | Kill the scheduler mid-run, then resume | Pass, and it found a defect | Stopped with 2 merged and 3 checked. `resume` listed the 2 as done and sent the 3 to validation; 30 in-flight files were byte-identical before and after; the 2 merged workstreams got no new event; the run completed with 7 agents in about 60 s |
| 7 | Fix-first suites (defects 1 and 3) | Pass | `wt-clean.test.mjs` 5 of 5; edge-cases 54, project-db 23, project-ontology 61 (1 skipped), session-hooks 8 |
| 8 | First CI run on GitHub (commit `0d03c47`) | 3 of 4 workflows passed; `swarm-orchestrate` failed one test, fixed | `skill-script-tests`, `marketplace` and `invocation-policy` green. `swarm-orchestrate` run 46816552774: 1 of 320 failed on Node 20 and on Node 22 (see the defect table). After the fix: 320 of 320 locally on Node 20.20, 22.23 and 26.7 |

### The live run in numbers (`clean-parallel`, 5 workstreams, 3 agents)

| Number | Predicted | Measured |
|---|---|---|
| Wall-clock | 40.4 min (p50), 69 min (pessimistic) | 3.86 min of active time |
| Work if run one at a time | 97 min | 5.4 min of agent time |
| Speedup | 2.4x | 1.4x |
| Bottleneck | critical path (WS-0) | validating (68% of agent time) |

The predictions are labelled "uncalibrated estimate" and on this fixture they were about ten
times too high: each workstream is a 30-line change and the size priors assume real work. The
fixture proves the mechanics. It says nothing about the 2-to-4-hour goal.

Planning used 2 of the 4 allowed planner calls and both critique rounds. Round one (lenses 1 and
2; lens 3 skipped, the fixture has no port or database) returned 5 findings: 3 were confirmed
against the plan and fixed by the revise call, and 2 were defects in this skill's own templates
(below). Round two was clean.

The run was stopped at 2026-12-01 18:07 UTC and resumed at 2026-12-02 04:40 UTC, so the raw
wall-clock is 637 min. The report excludes that gap and says so.

### Defects found and fixed, each with a test

Pre-existing, from the fix-first list:

| # | Outcome |
|---|---|
| 1 | Fixed. `wt-clean.sh` forces `git worktree remove` only when `--force` was given. `wt-clean.test.mjs` added and wired into CI |
| 2 | Fixed. The hardening record's status line names commit `2d6fec9` |
| 3 | Fixed. All four suites were green and now run in `.github/workflows/skill-script-tests.yml` |
| 4 | Not changed; your decision. The Claude Code hooks documentation lists `.claude/settings.json`, `.claude/settings.local.json`, user and managed settings, and a plugin's `hooks/hooks.json`. A bare `.claude/hooks.json` is not on that list, so the patch-bump hook is probably not loaded. Its `"timeout": 10000` is also in seconds (2.8 hours), not milliseconds. Whether the hook fires was not tested |
| 5 | Found while packaging, fixed. `scripts/validate-marketplace.py` crashed with a traceback when a remote fetch timed out and discarded the verdicts it had already reached. A timeout is now one failed entry; a tamper case covers it |

In the new skill, found by the build and by the live run:

| Found by | Defect | Fix |
|---|---|---|
| Build agents | The lock helper could not hold across an asynchronous gate run, and its stale-lock rule was wrong | An async lock shared by every command; tests in `foundation.test.mjs` |
| Build agents | Two worktrees could install dependencies at the same time | Closed in `provision.mjs`, with a test |
| Critic, round one | A workstream that provides a contract was told the contract file is read-only for it | The brief says "You provide these" and lists the file as writable |
| Critic, round one | The validator never saw the question defaults the builder was told to follow, so it could flag correct work | Both briefs carry "Decisions already made" |
| Live run | A critic opened a builder brief, which weakens "cold" | `agents/swarm-critic.md` limits it to the stripped view |
| Kill and resume | A killed scheduler writes no pause event, so `report` charged the 10.5 hours it was dead to the wall-clock and to every workstream waiting for a validator (634 min each) | `report.mjs` treats the stretch from the last event to the resume as paused and states it; `metrics.json` carries `unrecorded_stops` and `unrecorded_stop_minutes`; documented in `references/state-and-resume.md` |
| Planner, sequential fixture | A workstream that a revise or recut removed kept its briefs in the run directory | `writeBriefs` removes brief files the plan no longer names and leaves other files alone |
| First CI run | A test defect, not a scheduler defect: `template.test.mjs` asserted that a trapped global is recorded exactly once per read. One read of a throwing accessor on a `vm` context's global runs the accessor once on Node 26, twice on Node 20 and three times on Node 22 (measured). The suites had only run on Node 26 | The test asserts which trap fired, not how often |

### Deviations from the plan

- The script tests are eight files, not `swarm.test.mjs`. `lib/` also has `exec`, `guard` and
  `util`. The CLI gained `baseline`, `approve`, `verdict` and `record`;
  `references/state-and-resume.md` is the contract.
- The plugin agent types `swarm-planner` and `swarm-critic` are not registered until the plugin is
  updated, so every planner and critic call here took the documented fallback: a
  `general-purpose` agent given the agent file and the pin (`fable`, `high`).
- In the live run the approval was recorded by the session (`approve --k 3`); the Phase 6 question
  batch was not put to a person.

### Not verified

- On GitHub's Linux runner three provisioning tests skip, because its filesystem cannot clone
  copy-on-write. The clone path (a new worktree clones its dependency directories, and waits for
  the provision lock) is tested only on macOS with APFS. The install path runs everywhere.
- No run on a real repository or a multi-day plan. The size priors are unmeasured, and one toy
  run is the only comparison of predicted against measured.
- A kill during a build with uncommitted work in a worktree. The live kill landed after all three
  in-flight workstreams had passed their check, so that path has unit tests only.
- Paths with unit tests and no live run: a failing validator verdict, a rejected merge (conflict
  or red gate), a resync, a parked workstream with `--retry-failed`, a red final gate with
  `--bisect`, a flaky gate, `cleanup` with unmerged work, the `--engine agent` fallback, Phase P
  (a raw task), and the over-budget recut (`over-budget.md`).
- `hidden-hotspot.md` was planned, not built. Its plan installs three npm packages.
- Critic lens 3 (runtime and environment) has not run.
- Whether `effort: high` reaches the planner. An agent cannot see its own effort level (probe P6).
- The evals in `evals/evals.json` have not been run through an eval harness.
- Gate contention between concurrent worktrees is still not modelled.
