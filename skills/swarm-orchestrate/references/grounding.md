# Grounding and the baseline

Phase 1 gives the planner facts instead of the plan's own claims. A plan's `file:line` anchors are
hints: the code may have moved since it was written. The planner cannot spawn agents or ask
questions, so everything it needs is gathered here and handed over as files.

## Contents

- [Explore agents](#explore-agents)
- [grounding.json](#groundingjson)
- [Gate discovery](#gate-discovery)
- [The baseline](#the-baseline)

## Explore agents

Cluster the plan's tasks by the area of the repository they touch. Launch one read-only `Explore`
agent per cluster, all in one message: one agent for a small plan, four at most. Each agent gets
this packet, with its slots filled:

```
Read-only. Repository: {PROJECT_DIR} at commit {BASE_SHA}. You are checking one part of an
implementation plan against the code. Do not propose a design and do not edit anything.

Plan tasks in your cluster (verbatim):
{TASK_QUOTES}

Anchors the plan gives for them:
{ANCHORS}

Report, as JSON only:
1. anchors: for each anchor {anchor, status: "ok" | "drifted" | "missing", actual: "file:line" or null, note}
2. touch_map: for each task {task, files: [paths this task must change], new_files: [paths it must create],
   confidence: "high" | "low"}
3. import_edges: [{from, to}] between files in your cluster and files outside it that one of these
   tasks would have to change together
4. shared_files: [{path, why}] files more than one of these tasks needs to change
   (registries, barrels, config, fixtures, lockfiles, migrations, generated code)
5. unknowns: what you could not determine
```

An agent that returns nothing usable is launched once more. A second failure is recorded in
`grounding.json` under `gaps`, and the planner is told that cluster is ungrounded.

## grounding.json

The main session merges the agents' returns into one file in the run directory. It adds nothing of
its own.

```jsonc
{
  "base_sha": "<40 hex>",
  "clusters": ["billing", "routes"],
  "anchors": [ { "anchor": "src/billing/invoice.ts:40", "status": "drifted",
                 "actual": "src/billing/invoice.ts:58", "note": "function moved" } ],
  "touch_map": [ { "task": "T3", "files": ["src/billing/invoice.ts"], "new_files": [], "confidence": "high" } ],
  "import_edges": [ { "from": "src/billing/invoice.ts", "to": "src/routes/index.ts" } ],
  "shared_files": [ { "path": "src/routes/index.ts", "why": "T3 and T5 each register a route" } ],
  "gaps": []
}
```

## Gate discovery

While the Explore agents run, the main session works out which commands prove the code is healthy.

1. Read the repository's `CLAUDE.md` and `AGENTS.md`, and those of each subsystem the plan touches.
   Use the gate commands they state.
2. Where they are silent, derive the commands from the manifest (`package.json` scripts,
   `pyproject.toml`, `Makefile`, `Cargo.toml`) and say which you chose and from where.
3. Give each a gate id: `G-typecheck`, `G-lint`, `G-test`, `G-build`. Note which are fast enough to
   run after every merge and which belong only in the final gate.
4. No runnable gate at all is a hard stop. A validated merge is impossible without one. Tell the
   user and stop.

## The baseline

Run every discovered gate once, before the planner is called:

```
node {SKILL_DIR}/scripts/swarm.mjs --run {RUN_DIR} baseline --gate 'G-typecheck=<cmd>' --gate 'G-test=<cmd>'
```

It runs each command in the project directory, records the exit code and the seconds, and writes
`baseline.json`. Run it in the background while the Explore agents work.

- **A red gate stops the pipeline here.** A swarm on a red baseline multiplies the waste by the
  number of agents, and every workstream would be judged against failures it did not cause. Ask
  the user: fix it first, or waive that gate for this run. Record a waiver with
  `swarm.mjs --run {RUN_DIR} approve --waive G-<id>`. It is kept in the approval, the checker then
  accepts that gate as red at base, and the human plan lists it under Risks.
- **The seconds are the only measured numbers in the prediction.** Everything else in the sizing
  model is a prior until the project has run history.
- **Run it twice when the gate is long or has timing tests.** A gate that is green once and red
  once is unstable. Read which test failed and tell the user before the approval: every unstable
  test is paid for by each workstream, as reruns and as builders that change code which was right.
  Repairing those tests first is usually cheaper than running the swarm on them.
- The baseline runs in the user's checkout, so uncommitted changes are part of what it measures.
  `baseline.json` records how many files were dirty; say so when you report it.
