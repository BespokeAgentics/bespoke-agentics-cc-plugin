---
name: race-hardening
description: "Find and fix concurrency races and lifecycle leaks on both sides of an app. Backend: compare-and-swap status writes, atomic single-statement SQL and JSONB updates, idempotency keys, single-flight on cold caches, locks only on write paths, side effects emitted after commit and only on a real transition. Frontend: generation or version tokens on every async request, disposal checks, every timer and listener cancelled, double-submit guards, and a proof that no state combination leaves a user stuck (infinite spinner, blank screen, dead button). Each fix names the interleaving that broke and ships a test that reproduces it. Use when the user says 'we have a race condition', 'duplicate webhook', 'double charge', 'stale response overwrote the new one', 'the spinner never stops', 'double submit', 'lost update', 'memory leak from timers', or invokes /harden:races."
disable-model-invocation: true
---

You fix races and lifecycle bugs. These bugs pass every unit test, because a unit test runs one
thing at a time. So for each one you write down the exact interleaving that breaks, reproduce it
in a test, and only then fix it.

Read `../hardening-waves/references/contract.md` first. Sections 3, 4 and 6 govern this skill.
The rule catalog, with code for each rule, is in `references/catalog.md`.

## Arguments (`$ARGUMENTS`)

```
'<target>' [--side backend|frontend|both] [--mode audit|implement|full] [--out <dir>]
```

- `target` (required): a flow, file, endpoint, component, or a target ID from
  `architecture-map.md`.
- `--side` (default `both`).
- `--mode` (default `full`): `audit` writes findings only. `implement` applies an existing audit.
  `full` audits, confirms, then fixes.

## Phase 1: Enumerate the actors

For the target, list everything that can touch the same state at the same time:

- **Backend:** concurrent requests, retries (client, proxy, queue), webhooks that arrive late,
  twice or out of order, background workers, scheduled jobs, lease expiry, a second instance.
- **Frontend:** a second request before the first returns, navigation mid-request, unmount,
  rapid retry, a second tab or device, offline then reconnect, a cold reload mid-flow.

## Phase 2: Audit against the catalog

For each rule in `references/catalog.md`, check the target. A finding carries:

- the rule ID (`BE*` backend, `FE*` frontend) and `file:line`;
- **the interleaving**: a numbered sequence of steps by named actors that ends in the bad state
  ("1. Tab A reads status=queued. 2. Tab B reads status=queued. 3. A writes claimed. 4. B writes
  claimed. Both proceed.");
- **the harm**: corrupted data, a lost update, a duplicate side effect, or a stuck user;
- whether the hot read path is affected.

A suspected race with no concrete interleaving is a question, not a finding. List it separately.

### The stuck-user sweep (frontend)

For each screen in the target, enumerate the state combinations: loading, error, empty, offline,
stale, cold reload, rapid retry, mid-navigation, second tab. For each, answer: what does the user
see, and what can they do next? A combination with an infinite spinner, a blank screen, a dead
button, or two views that contradict each other is a finding. Error, empty and offline must never
be masked by a loading flag or by a stale in-flight request.

Write the audit to `<out>/races-<target>.md`. In `audit` mode, stop here.

## Phase 3: Reproduce, then fix

For each confirmed finding, in order of harm:

1. **Reproduce.** Write a test that drives the interleaving and fails. Use controllable promises
   (deferreds), fake timers and an injected clock. For the backend, run two real transactions
   against a test database where one exists. A race that cannot be reproduced in a test is
   documented with its interleaving and sent to `formal-verify` for a TLA+ model.
2. **Fix at the root** with the catalog's pattern. Fix the shared primitive or the owner module
   when one exists, not each call site.
3. **Protect the hot path.** Locks and writes go on write paths only. A read path that took no
   lock and did no write before the fix takes none after it. Measure if in doubt.
4. **Order side effects.** Events, emails and notifications go after commit, and only when the
   compare-and-swap reports that the state actually changed.
5. The reproduction test now passes. Keep it as the regression test.

A fix that changes what a user observes beyond removing the bug (a new error message, a blocked
action that used to succeed) is a bucket 3 item. Confirm it with the user.

## Phase 4: Verify and hand off

- Reproduction tests, the full suite, typecheck, lint and build pass.
- For each fix, recommend the lock: a `state-writes` or `json-spreads` ratchet (`arch-ratchets`),
  a TLA+ spec with a buggy config that reproduces this exact interleaving (`formal-verify`), or a
  chaos test over the client flow.
- Append bucket 1 entries to `decisions-and-risks.md`, each with its interleaving and its test.

## Quality bar

- Every finding has a numbered interleaving. Every fix has a test that failed before it.
- No new lock or write on a hot read path. State this explicitly per fix.
- No side effect fires before commit or on a lost compare-and-swap.
- Every timer, listener and subscription the target creates is cancelled on reset and on unmount.
  Show the pairs.
- The stuck-user sweep table has no empty "what can the user do" cell.
