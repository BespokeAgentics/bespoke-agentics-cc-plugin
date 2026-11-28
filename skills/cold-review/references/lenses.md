# The five review lenses

A reviewer takes one lens. For that lens, try to construct a concrete scenario in which the
changed code fails. Read the code around the diff, not only the changed lines: callers, the
schema, the tests, the config. A question is not a finding. A finding is a scenario.

## Lens 1: Concurrency, locking and performance

Can any interleaving, retry, partial failure or out-of-order event corrupt state, drop an update
or deadlock? Did the change add a lock or a write to a hot read path?

- For each write in the diff: name two actors that can reach it for the same record. What
  happens when both pass the check before either writes?
- Is every status write a compare-and-swap, and is the affected-row count checked?
- Any read of a JSON column followed by a spread and a write?
- Are side effects (events, emails, notifications) sent before commit, or sent when the
  compare-and-swap changed nothing?
- What happens when the request is retried after a timeout that actually succeeded?
- What happens when a webhook arrives twice, or before the local write it refers to?
- Lock order: can two code paths take the same two locks in opposite order?
- Did any read path gain a lock, a transaction or a write it did not have before?
- New queries: bounded, indexed, and not inside a loop?

## Lens 2: External boundaries, types and clocks

What happens on input the code did not expect?

- An unknown enum value from an external service or an older client.
- `null`, `undefined`, a missing optional field, an empty string, an empty list.
- Mixed casing or whitespace in identifiers and status strings.
- A floating-point number compared with an exact database numeric. Money as a float.
- Clock skew between client and server, or between two servers. A time zone or DST boundary.
- A timeout, a 5xx, a 5xx with an HTML body, a 200 with a malformed body.
- A type assertion (`as`, `!`, `any`) in the diff: what real value violates it?
- Did the change alter a public API shape, a stored data format or a webhook payload?

## Lens 3: UI stuck states and lifecycle

Can a user end up with no way forward?

- For each view the diff touches, walk the combinations: loading, error, empty, offline, cold
  reload, rapid retry, navigation mid-request, a second tab. For each: what is on screen, and
  what can the user do?
- Can a loading flag hide an error, an empty state or an offline state?
- Can a slow, older response overwrite a newer one? Is the generation check on both the success
  and the error path, after every `await`?
- Does every timer, listener, observer and subscription get cancelled on reset and on unmount?
- Can a double click submit twice?
- Can two sibling views show contradicting states for the same data?
- After a failed retry, is there still a working control?

## Lens 4: Formal-spec honesty

Do the proofs prove something about the real code?

- Are the tables in Lean generated from production source, and does CI fail when they drift?
  Look for a hand-typed table.
- Does every TLA+ spec have a `_Buggy` config? Does it fail for the stated reason, or for an
  unrelated one (a type invariant, a parse error)?
- Does the TLA+ model match the code's lock granularity? Find a read-then-write in the code that
  the spec models as one action, with no lock or constraint to justify it.
- Are the model's constants large enough for the race to occur?
- Do the `Models:` headers name the files that actually implement the behavior?
- Was a theorem weakened, or a property test's generator narrowed, to make it pass?
- Does a property test still find a counterexample on the pre-fix code?
- Was a test deleted on the grounds that a proof covers it? Does the proof state the same claim?

## Lens 5: DRY, legibility and restraint

Did the change reduce complexity, or move it?

- Apply the Deletion Test to each new abstraction: if it were deleted, would complexity
  disappear or spread to callers?
- Does a new shared primitive have a boolean mode flag, a caller-specific branch, or more than a
  few parameters?
- Were two concepts with different domain rules merged because the code looked alike?
- Any new circular import, module-level mutable state, or side effect on import?
- Is the old path fully deleted, or do two paths now exist?
- Dead code, unused exports, or compatibility shims left behind?
- Does the change follow the repo's existing conventions for naming, layout and error handling?
- Is the new code easier to read than what it replaced? Would changing the rule now touch one
  module?
- Renames or moves that reduce nothing?

## Finding format

Return findings as a list. One entry per finding:

```markdown
### <short title>
- **Lens:** <1-5>
- **Severity:** critical (data loss, corruption, security) | high (user stuck, wrong result) | medium | low
- **Where:** `path/file.ts:120`
- **Scenario:**
  1. <actor> does <step>
  2. <actor> does <step>
  3. Result: <the bad state>
- **Why the code allows it:** <the missing guard, with file:line>
- **Confidence:** high (traced through the code) | medium (one step assumed: <which>) | low
```

End with:

```markdown
## Examined
- Files read: ...
- Checks made that found nothing: ...
- Could not check: ...
```

Report nothing you did not look at. An empty findings list with a full "Examined" section is a
valid and useful result.
