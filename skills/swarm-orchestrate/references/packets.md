# Packets

What each agent is handed. A packet is passed verbatim, with its slots filled. Summaries are where
orchestration drifts, so nothing here is paraphrased at launch time.

Builders and validators are not in this file: their briefs are rendered by the script from the
tasking plan (`assets/templates/worker-brief.md`, `validator-brief.md`), and the scheduler template
names the brief path in a one-paragraph prompt.

## Contents

- [Launching the planner](#launching-the-planner)
- [Planner: draft](#planner-draft)
- [Planner: revise](#planner-revise)
- [Planner: recut](#planner-recut)
- [Critics](#critics)
- [Verifying critic findings](#verifying-critic-findings)

## Launching the planner

The planner is the plugin agent `swarm-planner`, whose frontmatter pins the model and the effort.
That file is the one place the pin lives.

1. Launch subagent type `bespoke-agentics:swarm-planner` with the packet below.
2. If that agent type is not registered in the session (the plugin was installed before the agent
   existed, or the session predates it), run
   `node {SKILL_DIR}/scripts/swarm.mjs planner-pin`, then launch a `general-purpose` agent with
   that `model` and `effort`. Its prompt is one line telling it to read
   `{PLUGIN_ROOT}/agents/swarm-planner.md` in full and treat everything after the frontmatter as
   its instructions, followed by the packet. Record the substitution in the final report.
3. `--planner <model>[:<effort>]` overrides the pin for this run: pass those values on the launch.

Print the model and effort you launched with in the pre-flight summary.

## Planner: draft

```
MODE: draft

Plan document:           {PLAN_PATH}
Your output file:        {RUN_DIR}/tasking-plan.draft.json
Your notes file:         {RUN_DIR}/decomposition-notes.md
intake.json:             {RUN_DIR}/intake.json
repo-facts.json:         {RUN_DIR}/repo-facts.json
grounding.json:          {RUN_DIR}/grounding.json
baseline.json:           {RUN_DIR}/baseline.json
Decomposition playbook:  {SKILL_DIR}/references/decomposition.md
Field reference:         {SKILL_DIR}/references/tasking-plan.md
Worked example:          the function validDraft in {SKILL_DIR}/scripts/testkit.mjs
Repository:              {PROJECT_DIR} at commit {BASE_SHA}

SWARM = node {SKILL_DIR}/scripts/swarm.mjs --run {RUN_DIR}
Check your draft with:   SWARM plan check --fill

Gate commands discovered and timed (use these ids and commands in gates.catalog):
{GATES_TABLE}

Time budget: {BUDGET_MINUTES} minutes. Agent cap: {MAX_AGENTS}.

Decisions the user made:
{USER_DECISIONS}
```

Leave out the last block when the user made no decision before the first planner call. The one
that usually fills it is the tracker's picture decision
(`{PLUGIN_ROOT}/skills/swarm-tracker/references/screenshot-capture.md`), pasted as that file gives it.

## Planner: revise

A fresh planner call, never a continuation of the first one: a planner that is shown its own
reasoning defends it.

```
MODE: revise

(the same paths as the draft packet)

The current draft is in your output file. Change only what these items require.

Checker errors and warnings:   {RUN_DIR}/check-report.json

Critic findings that were confirmed against the code:
{CONFIRMED_FINDINGS}            each: kind, workstreams, file:line, numbered scenario

Decisions the user made:
{USER_ANSWERS}
```

Refuted and unverified findings are not passed on.

## Planner: recut

```
MODE: recut

(the same paths as the draft packet)

The current draft is valid, and its prediction is over the time budget.

Predicted wall-clock: {WALL_P50} minutes at {CHOSEN_K} agents. Budget: {BUDGET_MINUTES} minutes.
Bottleneck: {BOTTLENECK_KIND} — {BOTTLENECK_DETAIL}
The move for this bottleneck is in the playbook under "Reading the prediction".

If no critical-path workstream can be split further, say so in your return and change nothing.
```

## Critics

Critics are the plugin agent `swarm-critic`, one per lens, launched in one message. They start
cold. A critic that is told why the plan is cut a certain way confirms that the cut is right.

First write the view they read:

```
node {SKILL_DIR}/scripts/swarm.mjs --run {RUN_DIR} plan render critic-view
```

It is the plan with every rationale field removed. The same command writes one brief file per
lens, `{RUN_DIR}/critic-view.lens-<n>.md`. Pass that file's text as the critic's whole prompt, and
add nothing to it. A brief contains **only** this:

```
Repository: {PROJECT_DIR}
Base commit: {BASE_SHA}
Plan view: {RUN_DIR}/critic-view.json
Lens: {LENS}
Source plan: {PLAN_PATH}          (lens 2 only)
```

It must not contain the planner's notes, the schedule, the checker's warnings, your own opinion of
the plan, or `decomposition-notes.md`.

| Lens | Question | Skip when |
| --- | --- | --- |
| 1 Files and imports | Which two workstreams collide, or which cannot go green alone? | never |
| 2 Coverage and contracts | Is any plan task unowned, or any contract too thin for its consumers? | never |
| 3 Runtime and environment | What do concurrent gates share? | `repo-facts.json` shows no database, port, compose file or device use |

If `bespoke-agentics:swarm-critic` is not registered, launch `general-purpose` agents whose prompt
is one line telling them to read `{PLUGIN_ROOT}/agents/swarm-critic.md` in full and treat everything
after the frontmatter as their instructions, followed by the brief. If subagents are not available at
all, do not critique the plan yourself and call it independent: say that the plan was not
critiqued, in the plan's "Not checked" section.

The second critique round, when there is one, is a single critic on lens 1 with the same brief. It
checks the revised plan cold; it is not told what changed.

## Verifying critic findings

A critic's finding is a claim. Check each against the code before the planner sees it, and record
the result in `critique.json`:

| Verdict | Meaning |
| --- | --- |
| **CONFIRMED** | You traced the scenario through the code and it happens as described. |
| **REFUTED** | It cannot happen. Cite what prevents it: a declared dependency, a hotspot entry, an `except`, the `file:line`. |
| **UNVERIFIED** | Plausible, and you could not settle it. Say what would. |

```jsonc
{ "round": 1,
  "findings": [ { "lens": 1, "kind": "hotspot_missed", "workstreams": ["WS-2", "WS-4"],
                  "where": "src/routes/index.ts:12", "scenario": "1. … 2. …",
                  "verdict": "CONFIRMED", "citation": "both workstreams must add a line at src/routes/index.ts:12" } ],
  "skipped_lenses": [ { "lens": 3, "why": "no database, port or compose use in repo-facts.json" } ] }
```

Only CONFIRMED findings go to the revise packet. UNVERIFIED findings go to the human plan's Risks
section verbatim. Do not drop a finding because it is inconvenient.
