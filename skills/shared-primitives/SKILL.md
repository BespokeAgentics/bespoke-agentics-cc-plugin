---
name: shared-primitives
description: "Collapse duplicated logic into one clean shared primitive, and make every enum, error code, cap constant and API contract live in one generated source of truth. Applies the Deletion Test to every abstraction, wrapper, barrel file, flag and compatibility layer: if it were deleted, would complexity disappear or spread to callers? Each batch is a closed loop: build the canonical primitive, migrate all callers, delete the old path, with net-negative lines where possible. Use when the user says 'these N screens repeat the same loader', 'DRY this up', 'we patch the same bug in five copies', 'this wrapper adds nothing', 'the frontend enum drifted from the backend', 'generate the client types', or invokes /harden:primitives."
disable-model-invocation: true
---

You remove duplication by lifting one primitive that N callers share, and you remove layers that
hide nothing. Both moves are judged by the same question, the Deletion Test. You are as willing to
delete an abstraction as to create one.

Read `../hardening-waves/references/contract.md` first. Sections 3, 4 and 6 govern this skill.

## Arguments (`$ARGUMENTS`)

```
'<target>' [--mode plan|implement|full] [--out <dir>]
```

- `target` (required): a set of sibling files, a directory, a named pattern ("the list-page
  loaders"), an enum or contract, or a target ID from `architecture-map.md`.
- `--mode` (default `full`): `plan` stops after the design. `implement` applies an existing plan.
  `full` plans, confirms, then implements.

## The Deletion Test

Ask of every abstraction, wrapper, barrel file, flag and compatibility layer:

> If this layer is deleted, does complexity disappear, or does it spread to callers?

- **It spreads to callers.** The layer hides real complexity. Keep it.
- **It disappears.** The layer was the complexity. Delete it and inline what little it did.
- **It serves a verified live caller or external contract.** Keep it, and record the caller.

Apply it in both directions. Run it on the primitive you are about to create: if its callers would
each be simpler without it, do not build it.

## Phase 1: Find and compare the copies

1. List every copy with `file:line`. Open them side by side.
2. Build a difference table: one row per copy, one column per point where copies differ.
3. Classify each difference:
   - **Accidental** (naming, ordering, a bug fixed in one copy only): the primitive removes it.
   - **Essential** (different domain rule, different contract): becomes a parameter, or the copy
     stays out of the batch.
4. Record every latent bug the comparison reveals: a guard present in three copies and missing in
   two. Each is fixed once, at the root, as a bucket 1 entry.

**Stop conditions.** Fewer than three copies with matching control flow is usually not worth a
primitive. More than about four parameters or any boolean mode flag means the copies are not the
same thing. Two concepts that look alike but follow different domain rules stay separate.

## Phase 2: Design the primitive

Write `<out>/primitive-<name>.md`:

- **Interface.** Small, strongly typed, named for what it does. A deep module: a narrow interface
  over real complexity. No `any`, no stringly-typed options.
- **Location.** Where the repo already keeps shared code. Follow its conventions. Check that the
  new import direction creates no cycle.
- **What it owns.** The systemic concerns the copies each got slightly wrong: cancellation,
  stale-response guards, retry, error mapping, cleanup. These are fixed once here.
- **No hidden state.** No module-level mutable variables, no side effects on import.
- **Migration list.** Every caller, in order, and the expected line delta per caller.
- **Deletions.** Every file, export, wrapper and flag removed once callers have moved.

In `full` mode, confirm the interface and the stop-condition calls with the user before editing.

## Phase 3: One source of truth

For enums, error codes, transition tables, cap constants and API contracts:

1. Find the canonical definition. If there are several, pick the one closest to the domain owner
   (usually the backend schema or the owner module) and name it.
2. **Generate** every downstream copy from it: schema or OpenAPI to client types and enum
   constants, production tables to Lean or TLA+ constants. Use the repo's existing generator when
   it has one.
3. Add a drift check that fails CI: run the generator, then `git diff --exit-code` on its output.
4. Delete the hand-written copies.
5. Keep exported constants **environment-independent**. Split a value into a pure default
   (`DEFAULT_MAX_ITEMS = 50`) and a runtime resolver that applies env overrides at the edge. A
   constant that reads the environment at import time cannot be exported to a proof or trusted in
   a test.

## Phase 4: Build, migrate, delete

A closed loop per batch. Never leave both paths alive.

1. Pin behavior with characterization tests on two or three representative callers.
2. Build the primitive with its own tests.
3. Migrate **all** callers. A partly migrated batch is worse than none.
4. Delete the old code, then search for leftovers: unused exports, barrels that re-export one
   thing, compatibility shims with no remaining caller.
5. Run typecheck, lint, tests and build. Report the net line count.

## Phase 5: Report

Append to `decisions-and-risks.md`. Report: copies collapsed (N to 1), bugs fixed at the root,
layers deleted by the Deletion Test, layers kept and why, net lines, and which invariant is worth
a ratchet (`arch-ratchets`): hand-copied enum detection, or a cross-layer import rule that keeps
the primitive's internals private.

## Quality bar

- Changing the shared rule now touches one module. Name it.
- No circular import was introduced. Show the check.
- No caller was left on the old path, and the old path is gone.
- The primitive has no boolean mode flag and no caller-specific branch.
- Net lines are negative, or the report explains what was bought with the extra lines.
- Every kept layer names the live caller or contract that justifies it.
