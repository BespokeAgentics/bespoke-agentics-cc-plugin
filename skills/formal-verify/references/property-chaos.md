# Property and chaos tests

A formal spec proves the model. These tests prove the implementation, under inputs nobody thought
to write by hand. Use `fast-check` (TypeScript), Hypothesis (Python) or proptest (Rust). Examples
are `fast-check` with Vitest. Check the library's current documentation for exact signatures
before relying on an API named here.

## Part 1: Property tests on the pure core

Target pure functions: domain rules, planners, parsers, comparators, merge functions, reducers.
They need no mocks, so thousands of runs take milliseconds.

### State the invariant as a law

| Law | Meaning | Typical target |
| --- | --- | --- |
| Idempotency | `f(f(x)) = f(x)` | normalizers, applying the same event twice |
| Round trip | `decode(encode(x)) = x` | codecs, serializers, URL state |
| Monotonicity | applying an event never moves a rank backward | status progression, versions |
| Conservation | a total is unchanged by the operation | ledgers, inventory, quota moves |
| Boundedness | the result stays within limits | pagination, caps, retries, backoff |
| Commutativity | order of independent events does not matter | merges, CRDT-like state |
| Antisymmetry, totality | `cmp(a,b) = -cmp(b,a)`, never NaN | comparators, rankings |
| No illegal state | the output is always a valid member of the union | reducers, view derivation |
| Totality | never throws for any input in the domain | parsers, mappers |

### Examples

```ts
import fc from 'fast-check'
import { test, expect } from 'vitest'
import { ORDER_STATUSES, TERMINAL, planTransition } from './order-status'

const status = fc.constantFrom(...ORDER_STATUSES)

test('a terminal order never transitions', () => {
  fc.assert(
    fc.property(fc.constantFrom(...TERMINAL), status, (from, to) => {
      expect(planTransition(order({ status: from }), to, NOW).ok).toBe(false)
    }),
  )
})

test('resolveOrdersView is total and never returns a blank view', () => {
  fc.assert(
    fc.property(inputsArbitrary, (inputs) => {
      const view = resolveOrdersView(inputs)
      expect(VIEW_STATUSES).toContain(view.status)
      if (inputs.query.status === 'error') expect(view.status).toBe('error') // never masked by loading
    }),
  )
})

test('codec round trip', () => {
  fc.assert(fc.property(filterArbitrary, (f) => expect(decodeFilter(encodeFilter(f))).toEqual(f)))
})
```

### Generators

- Generate from the **production enum arrays** (`fc.constantFrom(...ORDER_STATUSES)`), so a new
  status is fuzzed the day it is added.
- Include the awkward values on purpose: empty strings, very long strings, Unicode, zero,
  negative numbers, `Number.MAX_SAFE_INTEGER`, dates at DST and month boundaries, `null` and
  `undefined` in optional fields, unknown enum strings at external boundaries.
- For a reducer, generate a **sequence of events** and assert the invariant after every step.
  `fc.commands` runs a model-based test: the same commands against the real system and a simple
  model, compared after each one.

## Part 2: Chaos tests on clients and boundaries

Target the client flow and the edge of the system. Fuzz the conditions, and assert one thing above
all: **no user ever gets stuck**.

### Conditions to generate

- Randomized latency per request, and responses arriving **out of order**.
- `AbortError`, network failure, timeouts.
- 5xx with a JSON body, 5xx with an **HTML** body, 200 with a malformed body.
- Optional fields missing, `null`, or holding an unknown enum value.
- A cold reload in the middle of a flow. A second tab doing the same action.
- Clock skew between client and server. A token that expires mid-request.
- Rapid retry, rapid navigation away and back, double click on submit.

### What to assert

After every generated scenario settles:

- The view is never `loading` once all requests have resolved (no infinite spinner).
- The view is a member of the union and renders something (no blank screen).
- Every non-terminal view offers an action that works (no dead control).
- The data shown corresponds to the **last** request the user made, never an earlier one.
- Sibling views derived from the same inputs agree.
- No timer or listener remains after unmount. Fake timers report zero pending.
- A submit ran its effect at most once.

### Controlling order with the scheduler

`fast-check` has a scheduler that lets the framework choose the order in which pending promises
resolve, then replays a failing order from its seed.

```ts
test('the view always shows the last query, whatever order responses arrive in', async () => {
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), fc.array(fc.string(), { minLength: 1, maxLength: 5 }), async (s, queries) => {
      const api = { search: s.scheduleFunction(async (q: string) => resultsFor(q)) }
      const store = createSearchStore(api)

      for (const q of queries) store.search(q)   // fire them all, none awaited
      await s.waitAll()                          // resolve in a scheduler-chosen order

      const view = store.view()
      expect(view.status).toBe('ready')
      expect(view.query).toBe(queries.at(-1))
    }),
  )
})
```

For failures, wrap the scheduled function so a generated flag per call makes it reject with an
abort, a 5xx or a malformed body. Drive timeouts with fake timers.

### Backend chaos

For webhook and queue handlers: generate a list of events, then deliver a shuffled list with
duplicates. Assert the final state equals the state after in-order, exactly-once delivery, and
that each side effect ran once.

```ts
fc.property(eventsArbitrary, fc.infiniteStream(fc.nat()), (events, picks) => {
  const delivered = shuffleWithDuplicates(events, picks)
  expect(applyAll(delivered)).toEqual(applyAll(events))
})
```

## Running in CI

- **Seed.** Fix the seed in CI so a failure reproduces, and print the seed and the shrunk
  counterexample on failure. Run a second, time-boxed job with a random seed on the main branch
  to keep exploring.
- **Budget.** Default run counts on pull requests. More runs nightly.
- **Counterexamples become tests.** Every counterexample found is committed as a named example
  test next to the property, so it is checked on every run even if generators change.
- **Report** the property count, runs per property, the seed, and wall-clock time.

## Proving the test is not vacuous

Run the property against the pre-fix code, or reintroduce the bug. It must find a counterexample.
A property that passes on the broken code is asserting nothing useful: check that the generator
can reach the failing input, and that the assertion is on the behavior that broke.
