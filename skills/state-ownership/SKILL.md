---
name: state-ownership
description: "Give every state machine one owner and make illegal states unrepresentable. For a persisted status column: one owner module holds the transition table and every write goes through it. For a client or async flow: coupled boolean flags and if-ladders become a discriminated union with a pure, total reducer (derive*State / resolve*View) and exhaustive switches. Rules, planners and codecs move into a zero-I/O functional core; handlers, workers and components become a thin shell. Pins behavior with characterization tests first, migrates every caller, deletes the old path. Use when the user says 'too many places write this status', 'these boolean flags contradict each other', 'make illegal states unrepresentable', 'pull the logic out of the handler', 'functional core imperative shell', or invokes /harden:state."
disable-model-invocation: true
---

You make implicit state machines explicit. A status that five files write, or four booleans that
together mean one of six things, is a state machine nobody wrote down. You write it down in one
place, make the compiler enforce it, and move every caller onto it.

Read `../hardening-waves/references/contract.md` first. Sections 3, 4 and 6 govern this skill.
Patterns and code shapes are in `references/patterns.md`.

## Arguments (`$ARGUMENTS`)

```
'<target>' [--mode plan|implement|full] [--out <dir>]
```

- `target` (required): a status column (`orders.status`), a file, a component, or a target ID from
  `architecture-map.md`.
- `--mode` (default `full`): `plan` stops after the design is written. `implement` applies an
  existing plan. `full` plans, confirms with the user, then implements.

If `target` is missing, print usage and stop.

## When not to use this

Two states and one event do not need an owner module. Say so and stop. If the user wants an XState
machine, statechart or actors, point them to `xstate-refactor`. This skill produces plain
reducers and transition tables with no library.

## Phase 1: Recover the machine

Read every writer and every reader of the state. From the code as it runs today, list:

- **States** that are actually reachable, including the unintended ones.
- **Events** that move between them (a handler, a webhook, a timer, a job).
- **Transitions** as a table: from, event, to, guard, side effects.
- **Illegal combinations** the current types allow (`loading && error`), each with the code path
  that can reach it, or "unreachable today, representable".
- **Hidden rules**: a status write that also sets a timestamp, clears a field, or sends an email.

Cite `file:line` for each row. This is archaeology. Do not design from what the feature is
supposed to do.

## Phase 2: Design the owner

Write the design to `<out>/state-<target>.md`:

1. **The type.** A discriminated union on one tag. Data that exists only in one state lives on
   that variant (`{ status: 'error', error: E }`), so it cannot be read in another state.
2. **The table or reducer.** For a persisted status: a transition table as data,
   `canTransition(from, to)`, and one `transition(current, event)` function. For a view: a pure,
   total `derive<Name>State(inputs)` or `resolve<Name>View(inputs)` function.
3. **The core and shell split.** List what moves into the pure core (rules, transitions, scoring,
   eligibility, recovery planning, codecs) and what stays at the edge (HTTP, DB, SDK calls, timers,
   rendering). The core imports no I/O module and no SDK.
4. **The owner boundary.** One module. Name it. Nothing else writes the state. Persisted writes go
   through the owner with a compare-and-swap on the expected current state (see `race-hardening`).
5. **Behavior deltas.** Each place where the explicit machine behaves differently from today's
   code. A delta that fixes a clear bug is bucket 1. Any other delta is bucket 3 and is not applied
   without the user.
6. **Caller migration list.** Every writer and reader, in migration order.

In `full` mode, confirm the design and each behavior delta with the user (AskUserQuestion) before
editing.

## Phase 3: Pin, build, migrate, delete

One closed loop. Do not leave two paths alive.

1. **Pin.** Characterization tests for today's behavior of every transition and every view state.
   Green against the old code.
2. **Build** the owner module and its types. Unit-test the pure core directly, with no mocks.
   Use an exhaustive `switch` with a `never` check (or the language's equivalent) so a new state
   fails to compile until every consumer handles it.
3. **Migrate** every caller to the owner. For sibling views, both call the same derive function,
   so two surfaces cannot disagree.
4. **Delete** the old flags, ladders and direct writes. Search again for writers. Zero remain
   outside the owner.
5. **Tighten types.** Remove `any` and string-typed status parameters on the paths you touched.

## Phase 4: Verify and lock

- Characterization tests green, apart from listed bucket 1 fixes whose tests changed on purpose.
- Typecheck, lint, the full test suite and the build pass.
- Recommend the follow-ups and name the exact inputs: a `state-writes` ratchet with the owner
  module as the exclude (`arch-ratchets`), property tests on the reducer and a Lean proof over the
  exported transition table (`formal-verify`).
- Append entries to `decisions-and-risks.md`.

## Quality bar

- Every state in the union has a consumer, and every consumer handles every state.
- The pure core has zero imports of I/O, framework or SDK modules. Check the import list.
- No status write remains outside the owner. Show the search command and its empty result.
- Net lines of code go down, or the report says why they did not.
- No behavior delta was applied silently.
