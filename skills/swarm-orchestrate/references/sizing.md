# Swarm size and the schedule prediction

The swarm size is computed, not guessed. `scripts/lib/schedule.mjs` simulates the run for every
swarm size from 1 to the cap, using the same policy the scheduler template runs, and picks the
smallest size that is close to the best.

## Contents

- [Durations](#durations)
- [Scheduling policy](#scheduling-policy)
- [Choosing k](#choosing-k)
- [Gates at once](#gates-at-once)
- [What is reported](#what-is-reported)
- [Over budget](#over-budget)
- [How good the numbers are](#how-good-the-numbers-are)

## Durations

For each workstream, in minutes:

```
work = setup + build(size) x attempts(risk) + gates + validate(size)
```

- `setup`, `build`, `attempts` and `validate` come from `assets/calibration.default.json`, or from
  `.swarm/calibration.json` once the project has measured history.
- `gates` is the measured baseline time of `gates.per_worktree` plus the workstream's own `gates`.
  A gate with no baseline timing uses `default_gate_seconds` and raises `W-GATE-UNTIMED`.
- Each merge batch costs `merge_overhead + ` the measured time of `gates.post_merge_fast`.
- Two scenarios are simulated: every workstream at its p50, and every workstream at its p90. The
  second is labelled "pessimistic scenario". It is not a true p90 of the total.

## Scheduling policy

One policy, implemented twice (the simulator and the template) and pinned by shared vectors in
`evals/fixtures/schedule-vectors.json`.

Input: workstreams `{id, deps, exclusive, work}`, `k` slots, `merge = {minutes, batch}`.

1. A workstream is **eligible** once every dependency is merged (at time 0 when it has none).
2. **Priority** is the workstream's `work` plus the largest priority among the workstreams that
   depend on it: the longest remaining path. Ties are broken by natural id order (`WS-2` before `WS-10`).
3. **Admission.** Eligible workstreams are considered in priority order. One starts when a slot is
   free and none of its `exclusive` ids is held. One that cannot start does not hold back the ones
   behind it.
4. A started workstream holds one slot and its exclusive ids for `work` minutes. Then it releases
   both and joins the merge queue.
5. **Merging.** One batch at a time. When the merge server is idle and the queue is not empty, it
   takes up to `batch` queued workstreams, oldest first, and is busy for `merge.minutes`. Every
   workstream in the batch is merged when the batch ends.
6. At one instant, events are processed in this order: merge batch ends, work ends (join the
   queue, in natural id order when several end together), a new batch forms, admissions.
7. The **makespan** is the time the last batch ends.

The simulator counts time in whole millionths of a minute, so sums are exact. A started
workstream takes the lowest free slot; slots are numbered from 1.

The vectors avoid ties: no two events fall on the same instant. Real durations never tie, and the
template's behaviour at an exact tie depends on promise ordering.

## Choosing k

- Ceiling: `min(--max-agents, 16, CPUs - 2, widest level of the graph)`.
- Chosen k: the smallest k whose p50 makespan is within 5% of the best k's.
- If that misses the budget and a larger k meets it, the smallest k that meets it.

"Stop when the next agent saves under 5%" is not used: it halts on a plateau that comes before a
real drop.

## Gates at once

k counts agents. The machine is loaded by gates. `run.limits.gates_at_once` bounds how many checks
run their gates at the same moment, whatever k is; 0, the default, is no bound.

- Set it when one gate run keeps several cores busy for more than about a minute, or when the
  suite has tests that depend on timing. Half of k, and at least 2, is a starting point.
- With a bound, k can stay high. A builder that waits for a gate slot holds its concurrency slot
  and uses no CPU.
- The simulator does not model the bound. When checks queue, the run is slower than the
  prediction; the report's measured time says by how much.
- One measurement (one project, a gate of about 6 minutes, no bound): at 7 agents, 12 of 13 checks
  were red on timing tests and the run drained; at 4 agents the same tests failed in about 1 check
  in 10. This is one project on one machine, not a rule.

## What is reported

| Field | Meaning |
| --- | --- |
| `table` | per k: `wall_p50`, `wall_p90`, `speedup` (against k = 1), `efficiency` (speedup / k), `idle_slot_minutes` |
| `chosen_k`, `rule` | the size and which rule picked it |
| `sequential_p50` | the makespan at k = 1 |
| `lower_bound_p50` | the longest path through the graph, counting each workstream's work and one merge |
| `fits_budget` | `wall_p50` at the chosen k is within `run.budget_minutes` |
| `bottleneck` | `{kind, detail}`: what a faster run would need |
| `timeline` | `{ws, slot, start, end, merged}` per workstream at the chosen k |

Bottleneck kinds, decided in this order on the p50 run at the chosen k:

| Kind | When | What would help |
| --- | --- | --- |
| `critical_path` | the lower bound is at least 80% of the makespan | invert a dependency to a contract; split the heaviest workstream on the path |
| `overhead` | setup, gates and validation are more than half of all work | merge the workstreams flagged `W-TINY` |
| `merge_queue` | time spent waiting for a merge is the largest wait | fewer, larger workstreams; a lighter fast gate |
| `exclusive:<id>` | time spent waiting for that resource is the largest wait | an instance per worktree; one workstream for all work on it |
| `width` | time spent waiting for a slot is the largest wait and k is at its ceiling, or nothing else waited | more agents, or more independent lanes |

- A wait is a total over all workstreams, in minutes. At each admission pass, the time an eligible
  workstream goes on waiting is charged to the first of its exclusive ids that is held, or to the
  slot when none is held and no slot is free. The time between a workstream's work ending and its
  batch starting is charged to the merge.
- Equal waits go to the earlier row. Exclusive ids are compared in natural order.
- Slot waits count only when the chosen k is the ceiling. Below the ceiling a larger k was
  simulated and was not faster, so more agents would not help.
- `overhead` is decided before the waits. When the critical path does not set the pace, something
  always waited, so a last row could never be reached.
- `detail` names the heaviest workstream on the longest path (`critical_path`), the share of work
  that is overhead (`overhead`), the minutes waited (`merge_queue`), the resource and the minutes
  waited (`exclusive:<id>`), or k, what set the ceiling and the minutes waited (`width`).

## Over budget

When the p50 prediction at the best k exceeds `--budget`, the planner gets one recut packet naming
the bottleneck and the move in the table above. Recuts count against the cap of 4 planner calls.

Stop recutting when two recuts in a row each improve the p50 by under 10%, or when the lower bound
itself exceeds the budget and the planner states no critical-path workstream can be split. The user
then chooses one of four: run over budget at the predicted time, accept a named deferral list,
raise the budget, or stop at the plan. A deferral is never applied silently.

## How good the numbers are

- **Sizes are planner judgment.** `W-SIZE-LOW` is the only mechanical cross-check: the declared
  size is below the floor implied by the owned file count and bytes.
- **Minutes are priors until measured.** `assets/calibration.default.json` carries
  `"_provenance": {"source": "author estimate, unmeasured"}`. Every rendered number says
  "uncalibrated estimate".
- **Calibration.** `report` appends one line per finished workstream to `.swarm/history.jsonl`.
  `swarm.mjs calibrate` writes `.swarm/calibration.json` with the median and p90 per size. A size
  with fewer than 5 samples keeps its default. The label becomes "calibrated on n = …".
- **Gate contention is not modelled.** Gate seconds are measured once, alone. Several test suites
  on one machine run slower, and tests that depend on timing start to fail. This is why the
  default cap is 8 and not 16, and what `gates_at_once` is for.
- **The target is a goal.** Two to four hours for a multi-day task is what the design aims at. Each
  run reports its measured speedup (agent-time divided by wall-clock) next to the prediction.
