---
name: entropy-map
description: "Map a codebase's architectural entropy before anyone edits it: which subsystems are live and user-facing, every persisted status column and every file that writes it, duplicated flows and coupled boolean ladders, backend concurrency hotspots, client lifecycle and stuck-UI hotspots, and test and CI bottlenecks. Read-only. Writes a ranked target list to ./plans/hardening/architecture-map.md, each target cited to file:line and routed to the hardening skill that fixes it. Use when the user says 'map the architecture debt', 'where is state written', 'what should we harden first', 'find the duplicated flows', or invokes /harden:map. Phase 0 of the hardening suite."
disable-model-invocation: true
---

You map where a codebase's architecture has decayed, and you rank what to fix first. You change no
app code. Your output decides where every later hardening wave spends its effort, so a wrong
"live" label or a missed state writer costs more than a slow map.

Read `../hardening-waves/references/contract.md` first. Sections 2 and 5 govern this skill.

## Arguments (`$ARGUMENTS`)

```
[path] [--depth quick|standard|deep] [--out <dir>]
```

- `path` (default: repo root): a subtree to map.
- `--depth` (default `standard`): `quick` covers sections 1, 2 and the ranking only. `standard`
  covers all six. `deep` also fans out one read-only `Explore` subagent per top-level subsystem
  and reads every state writer in full.
- `--out` (default `./plans/hardening`): where `architecture-map.md` goes.

## Method

Work through the six sections in order. Search recipes for each are in `references/probes.md`.
Every finding needs a `file:line`. A finding you cannot cite is a question, and it goes in the
"Unknowns" list.

### 1. Liveness

For each subsystem, decide **live**, **dark** (behind an off flag or unmounted) or **unknown**.
Evidence, strongest first: mounted routes and registered jobs, feature-flag defaults, ADRs and
changelogs, recent commits, usage data the repo can read. Rank live subsystems by user impact:
how many user flows pass through it, and what breaks for the user when it fails.

### 2. Persisted state and its writers

List every persisted status or state column (and every status-like JSON field). For each, list
every file and line that writes it, including raw SQL, ORM updates, bulk jobs, migrations and
admin scripts. Mark the column **single-owner** (one module writes it), **multi-writer**, or
**unguarded** (a write with no check of the current value).

### 3. Duplicated flows and implicit state machines

Find sibling features that repeat the same loader, lifecycle, persistence, retry or state-machine
code. Record N (how many copies) and what differs between them. Find coupled boolean flags
(`isLoading` with `isErrored`, `hasSubmitted` with `busy`) and deep `if` ladders that encode a
state machine. For each, count the flag combinations and name the ones that should be impossible.

### 4. Backend concurrency and data integrity

Check-then-act writes with no compare-and-swap or lock, read-spread-write on JSON columns,
side effects emitted before commit, missing idempotency keys on retried endpoints and webhooks,
reads from a replica right after a write, unbounded queries, cache stampedes, and timezone or
clock-skew comparisons.

### 5. Client lifecycle and stuck UI

Async requests with no generation or version guard, timers and listeners that are never
cancelled, submit handlers that allow a double submit, error states hidden behind a loading flag,
and sibling views that derive the same state differently.

### 6. Test and CI bottlenecks

Slowest test files, real-timer sleeps in unit tests, suites with no sharding, lint or typecheck or
build passes that run twice, and weak-typing hotspots (`any` counts per directory, hand-copied
enums and error codes).

## Ranking

Score each target. Drop anything in a dark subsystem unless the user asked for it.

| Factor | 3 | 2 | 1 |
| --- | --- | --- | --- |
| Reach | hot path of a live user flow | live, lower traffic | internal tooling |
| Harm | corrupts data or strands a user | wrong but recoverable | slow or noisy |
| Leverage | one fix removes 3+ copies or a whole bug class | removes 2 copies | local |

Score = Reach × Harm × Leverage. Sort descending. Break ties toward the smaller change.

Route each target to one skill: `state-ownership` (multi-writer status, boolean ladders),
`shared-primitives` (duplicated flows, hand-copied enums), `race-hardening` (sections 4 and 5),
`formal-verify` (high-harm races and finite decision tables), `arch-ratchets` (an invariant worth
locking), `test-speed` (section 6), `dead-code-sweep` (confirmed zero-caller code).

## Output: `architecture-map.md`

1. **Summary.** Counts per section and the top five targets.
2. **Liveness table.** Subsystem, status, evidence, user impact.
3. **State inventory.** Column, writers (`file:line`), ownership status.
4. **Duplication and implicit machines.** Flow, N, copies, what differs.
5. **Backend hotspots** and 6. **Client hotspots.** Each with `file:line` and the failure it can cause.
7. **Test and CI bottlenecks.** With measured timings where they could be measured.
8. **Ranked targets.** ID, score, one-line description, skill, estimated size (S, M or L).
9. **Unknowns.** What could not be determined and what would settle it.
10. **Method.** Commands run and what could not be run.

## Quality bar

- No target without a `file:line` and a liveness verdict with evidence.
- Every status column lists all its writers, not a sample. If the search could have missed
  dynamic writers, say so in Unknowns.
- A healthy area gets one line. Do not invent targets to fill a section.
- Timings are measured or labeled as estimates.
