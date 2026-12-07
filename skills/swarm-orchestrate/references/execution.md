# Execution: the rolling swarm

One Workflow drives the whole run. A workstream starts the moment its dependencies are merged; it
does not wait for a wave. The scheduler is the generic template
`assets/workflow-templates/swarm-dag.mjs`. Everything specific to a run travels in `args`, which
`swarm.mjs args` writes to `workflow-args.json`.

## Contents

- [Roles](#roles)
- [Scheduler input](#scheduler-input)
- [Per-workstream loop](#per-workstream-loop)
- [Scheduling policy](#scheduling-policy)
- [What a check does with a red gate](#what-a-check-does-with-a-red-gate)
- [Return contracts](#return-contracts)
- [Scheduler output](#scheduler-output)
- [Stop conditions](#stop-conditions)
- [Agent-engine fallback](#agent-engine-fallback)
- [What stays on disk](#what-stays-on-disk)

## Roles

| Role | Tier | Does | Never does |
| --- | --- | --- | --- |
| Builder | `computed.tiers[ws].build` | Runs `start`, implements inside its worktree, runs `check` until it passes | git writes, edits outside its owned paths, grading its own work |
| Validator | `computed.tiers[ws].validate` | Fresh context. Judges the checked commit, records its verdict with `verdict` | edits to the worktree |
| Courier | cheapest tier, low effort | Runs exactly one script command (`doctor --canary`, `integrate`) and copies its JSON back | retries, fixes, edits |
| Orchestrator (main session) | session model | Runs `preflight`, `init`, `args`, launches the Workflow, then `record`, `final-gate`, `report` | production code, reading briefs or transcripts |

The Workflow script cannot run a shell command, so the scripted steps inside the run go through an
agent. The script therefore trusts nothing an agent says: `integrate` refuses a SHA that has no
passing `check` file and no passing `verdict` file, whatever the courier or the builder reported.

## Scheduler input

```jsonc
{
  "cli": "node /abs/skills/swarm-orchestrate/scripts/swarm.mjs --run /abs/project/.swarm/<slug>",
  "slug": "billing-v2",
  "concurrency": 6,                    // workstreams in flight, from the approved k
  "done": ["WS-0"],                    // merged in an earlier run (resume)
  "limits": { "build": 3, "integrate": 2, "maxFailures": 3, "batch": 6 },
  "courier": { "model": "haiku", "effort": "low", "timeoutMs": 590000 },
  "workstreams": [ {
    "id": "WS-3", "deps": ["WS-0", "WS-1"], "exclusive": ["db"], "priority": 95,
    "build": { "model": "sonnet", "effort": "medium" },       // null when --workers inherit
    "validate": { "model": "opus", "effort": "high" },         // null when --workers inherit
    "brief": "/abs/project/.swarm/<slug>/briefs/WS-3.md",
    "validateBrief": "/abs/project/.swarm/<slug>/briefs/WS-3.validate.md"
  } ]
}
```

Prompts in the template name a brief path and never contain feature text. `priority` orders
admission, higher first: it is the workstream's rank in `computed.priority` (longest remaining path
first), written as a number.

`swarm.mjs resume` may add three keys to a workstream it found mid-flight. `stage: "merge"` with
`sha` sends an already validated commit straight to the merge queue, with no agent and no slot.
`stage: "validate"` skips the first builder, because a passing check is on record. `interrupted:
true` tells the first builder to inspect `git status` before it continues.

`resume --retry-failed` adds `findings` to a workstream whose build attempts ran out in an earlier
scheduler run: the last validator's findings, which `record` kept in `ws/WS-n/last-result.json`.
The first builder gets them verbatim. Without them it would start from the brief alone and repeat
the attempt that failed.

With `resume --hold <ids>` the object also carries `held`: the workstreams left out of this
scheduler run, which are the ones named and everything that depends on them. The scheduler does
not read it. `record` does: a run with held workstreams is `paused`, not `finished`.

## Per-workstream loop

```
await every dependency's outcome          a dependency that did not merge -> this one is "blocked"
round 1..limits.integrate:
  admit                                   one concurrency slot + every exclusive id, all at once
  attempt until limits.build is used up:
    builder(brief, attempt, feedback)     runs `start` (round 1) or `sync` (later rounds), builds, runs `check`
      -> needs_input                      park, with its questions
    validator(validateBrief)              reads `status --ws`, judges, runs `verdict`
      -> pass with a SHA                  leave the attempt loop
      -> fail                             findings become the next builder's feedback, verbatim
  release the slot and the exclusive ids
  attempts used up without a pass         -> "failed" (attempts_exhausted)
  queue for merge                         batched with whatever else is ready
    -> merged                             done
    -> conflict | semantic                next round: the builder resyncs with the rejection's detail file
    -> deferred                           re-queued; does not use up a round (at most 5 times)
    -> no_passing_check | no_verdict | stale_sha    treated as a failed validation: next attempt
rounds used up                            -> "parked" (integration_conflict | integration_semantic)
```

- The slot covers building and validating only. Waiting in the merge queue costs no slot.
- Exclusive ids are taken together with the slot, all or nothing, so there is no hold-and-wait.
- Build attempts are counted across rounds: a workstream gets `limits.build` builder runs in total.
- The merge queue runs one `integrate` at a time. Whatever is queued when the previous one returns
  goes as one batch, up to `limits.batch`, so one fast-gate run covers several workstreams.
- A dead agent (the call returns nothing) counts as a failed attempt. A courier that returns
  nothing is retried once, then treated as an environment error.

## Scheduling policy

The simulator in `scripts/lib/schedule.mjs` and the template follow one policy, so the prediction
models what actually runs. `references/sizing.md` states it exactly. In short: eligible
workstreams are admitted in `priority` order (ties by id); a workstream that cannot start does not
hold back the ones behind it; merges are serialized and batched.

## What a check does with a red gate

A builder mostly reads and edits. Its `check` is what loads the machine, and a loaded machine is
where a test that depends on timing fails.

1. The gates of a check run while the check holds one of `run.limits.gates_at_once` gate slots.
   With the limit at 0 there are no slots and no bound.
2. A red gate is run once more (`run.limits.check_reruns`, default 1; 0 turns it off). For the
   rerun the check holds every gate slot, so no other check's gates run beside it.
3. Green on the rerun: the check passes, its JSON carries `flaky_gates`, and a `flaky_gate` event
   with `where: "check"` names the gate and the workstream. Red on the rerun: the check is red and
   the log holds both outputs.
4. A gate that ran out of time is not run again.

So a builder is not asked to fix a gate that fails only beside other work. In one measured run of
49 workstreams, 19 of 26 red checks came from four unstable tests and none of those from the
workstream's own change; one builder ran the same commit through the gate four times.

## Return contracts

Agents return data, not prose. The template passes these as schemas.

```js
BUILD   = { status: 'done' | 'needs_input',   // required
            summary: string,                  // required, two sentences at most
            sha: string,                      // the SHA `check` printed, when status is done
            decisions: [string],
            out_of_scope_needs: [{ path, why }],   // files it needed and may not touch
            questions: [string] }             // when status is needs_input

VERDICT = { pass: boolean,                    // required
            sha: string,                      // required: the checked SHA it judged
            findings: [string],               // required: 'severity | file:line | what | evidence'
            criteria: [{ id, met, evidence }],
            hard_gate_refuted: boolean }

COURIER = { exit_code: integer,               // required: the process exit status
            kind: string,                     // required: copied from the JSON
            merged: [string], rejected: [{ id, kind, detail_path }],
            integration_sha: string, detail_path: string }
```

`pass` is false only for a blocker, a major finding or an unmet criterion, each with evidence.
Minor findings are recorded and do not block; otherwise the loop never converges.

## Scheduler output

```jsonc
{ "ok": false, "draining": null, "output_tokens": 0,
  "results": [
    { "id": "WS-1", "status": "merged", "attempts": 1 },
    { "id": "WS-2", "status": "failed", "kind": "attempts_exhausted", "attempts": 3, "findings": ["..."] },
    { "id": "WS-3", "status": "blocked", "blockedBy": ["WS-2"] },
    { "id": "WS-4", "status": "parked", "kind": "needs_input", "questions": ["..."] },
    { "id": "WS-5", "status": "skipped", "reason": "circuit_breaker" } ] }
```

The orchestrator writes this object to a file and runs `swarm.mjs record --results <file>`.

## Stop conditions

**Before approval** (`preflight` lists them as `stops`; they are folded into the one approval):

- uncommitted changes in the user's checkout that overlap an owned or read-first path
- a red baseline gate that the user has not waived
- a branch or worktree already exists for the slug and the run was never initialized
- the plan changed since it was approved, or `HEAD` moved off the plan's base commit
- detached HEAD, shallow clone, submodules
- no copy-on-write filesystem and too little disk for a full install per worktree

Two risks no script can decide are left to the plan and to you at approval: a gate command that
writes to a shared or production database (the checker raises `W-GATE-DB` when a gate looks like a
migration and no database is declared exclusive), and a fast gate that needs a resource a
workstream holds exclusively (merges would stall behind it).

**During the run**, the affected workstream stops and the others continue:

| Condition | Result |
| --- | --- |
| A builder returns `needs_input` | parked, with its questions |
| Build attempts used up | failed |
| Rejected at merge twice | parked |
| A dependency did not merge | blocked |
| Deferred by `integrate` more than five times | parked (`integration_deferred`) |

**Draining** (no new workstream is admitted; in-flight work finishes):

- `limits.maxFailures` workstreams failed or parked
- two environment errors from `integrate`
- the canary failed (every workstream comes back `skipped`, before any builder starts)

After `integration_broken`, workstreams that were already validated come back `skipped`, so a
resume can merge them once the environment is fixed. The scheduler also returns early, with a
`kind`, when its input is malformed (`bad_args`) or the dependency graph has a cycle (`cycle`).

An edit that escaped into the user's checkout does not drain the run. `check` reports `escape`,
the builder's attempt fails, and the orchestrator tells the user which file was written.

When nothing more can progress, the Workflow returns and everything parked is asked in one batch.
A refuted hard gate is never waived without the user.

The rest of the run does not wait for the answer. `resume --retry-failed --hold <ids>` writes the
scheduler's input without the held workstreams and without everything that depends on them; launch
it before you ask. A held workstream keeps its state and its worktree, and a later `resume` without
`--hold` schedules it again.

**After the run:** the full gate is red, and red again on its rerun. Read the failing test in
`final-gate.log`, then `final-gate --bisect` names the first bad workstream commit, and the user
decides. Nothing is reverted automatically. A later `final-gate` at the same commit starts at the
gate that is not green yet.

## Agent-engine fallback

When the Workflow tool is not available, or with `--engine agent`, the orchestrator runs the same
loop in waves from the main session, with the same briefs and return contracts:

1. `swarm.mjs next` gives the ready set.
2. Launch one builder per ready workstream, up to the approved k, in one message.
3. When they return, launch their validators in one message.
4. Run `swarm.mjs integrate` directly for every validated workstream (no courier is needed: the
   main session can run the script).
5. Repeat from 1 until `next` reports `finished`.

Waves wait for the slowest member, so this is slower than the rolling scheduler. Record the
substitution in the final report.

## What stays on disk

The integration branch, every workstream branch, the run directory, and the worktree of every
workstream that did not merge. Nothing is pushed, no pull request is opened, and nothing is merged
into the user's branch. `cleanup` removes only worktrees that are merged, clean and unchanged since
their merge; anything else needs `--include-unmerged --confirm <slug>`.
