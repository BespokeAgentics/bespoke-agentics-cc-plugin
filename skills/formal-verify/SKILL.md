---
name: formal-verify
description: "Add machine-checked invariants where subtle bugs corrupt data or trap users, wired to production code and never to a toy model. TLA+ (TLC) for interleavings that unit tests miss: concurrent writes, duplicate or out-of-order webhooks, job leases, multi-tab recovery; every spec ships a _Buggy config that MUST FAIL. Lean 4 `decide` proofs for finite tables: exhaustive decision matrices, status partitions, transition-table invariants, proved only over tables exported from production source with a drift check. Property and chaos tests (fast-check, Hypothesis, proptest) for the implementation under messy inputs. Ships a TLC runner, a model-sync check, and templates that were run against the real tools. Use when the user says 'model this race in TLA+', 'prove the transition table', 'add property tests', 'fuzz the reducer', 'chaos test the client', 'formal verification', or invokes /harden:formal."
disable-model-invocation: true
---

You add proofs and generated tests to the few places where they pay for themselves. You do not
formalize CRUD, and you do not write a model that is disconnected from the code. A formal artifact
that can drift from production, or that can pass while the bug exists, gives false confidence,
which is worse than no artifact.

Read `../hardening-waves/references/contract.md` first. Sections 5 and 6 govern this skill.

## Arguments (`$ARGUMENTS`)

```
'<target>' [--method tla|lean|property|chaos|auto] [--mode plan|implement|full] [--out <dir>]
```

- `target` (required): a flow, a table, a pure module, or a target ID from `architecture-map.md`.
- `--method` (default `auto`): pick with the table below.
- `--mode` (default `full`): `plan` writes what would be modeled and why. `full` plans, confirms,
  then implements.

## Pick the method

| The risk is | Method | Read |
| --- | --- | --- |
| An interleaving: concurrent writes to a shared record, counter, balance or quota; a webhook racing a worker; leases and expiry; idempotent retries; multi-tab or reconnect recovery | TLA+ | `references/tla.md` |
| A finite table: a multi-factor decision or eligibility matrix, a status partition, an external-to-internal status map, a transition table | Lean 4 | `references/lean.md` |
| A pure function over a large input space: rules, planners, parsers, comparators, merge functions, reducers | Property tests | `references/property-chaos.md` |
| A client or boundary under bad conditions: latency, reordering, aborts, 5xx and HTML bodies, missing fields, clock skew, multiple tabs | Chaos tests | `references/property-chaos.md` |
| Plain CRUD, or a rule a unit test covers fully | None. Say so and stop. | |

A formal spec proves the **model**. A property or chaos test proves the **implementation**. A
high-risk flow usually deserves one of each.

## What this skill ships

- `scripts/run-tlc.mjs`: runs every TLC config and judges it. A `_Buggy` config must fail for its
  named reason. Every other config must pass. Checks the jar against a pinned SHA256.
- `scripts/check-model-sync.mjs`: fails a change that edits a modeled source file without
  touching its spec, unless a commit carries `Model-unchanged: <reason>`.
- `assets/tla/`: a worked spec, `ClaimRace`, with a passing and a buggy config.
- `assets/lean/`: a Lake project with an example production table, an exporter with a `--check`
  drift mode, and seven `decide` theorems.
- `assets/ci-formal.yml`: CI jobs for TLC, Lean, model-sync and tables-check.

The TLA+ and Lean assets were run against TLC 1.7.4 and Lean 4.36.0. Adapt them. Do not ship them
unchanged into a repo, because they model an example.

## Phase 1: Justify and scope

Write `<out>/formal-<target>.md`:

1. **The bug class.** What concrete failure this guards: a past incident, a failing test, or an
   interleaving from `race-hardening`. No concrete failure means no spec.
2. **The production source.** Exact files and functions modeled or exported.
3. **Lock granularity** (TLA+). For each step in the code, whether it is atomic in production and
   why (single statement, row lock, unique constraint), or which steps another actor can run
   between.
4. **The properties.** Each invariant or theorem in one plain sentence.
5. **Narrowing assumptions.** Everything the model leaves out, stated explicitly.

In `full` mode, confirm the scope with the user before writing the spec.

## Phase 2: Build

Follow the reference for the method. The rules that cannot be relaxed:

**TLA+**
- Every spec has at least one `*_Buggy*.cfg` that reproduces a real bug and **fails**. Its header
  cites the bug, test or invariant (`\* Guards:`) and names the expected failure (`\* Expect:`).
- Model honestly. A check-then-act sequence is two actions unless production serializes it under
  a lock or unique constraint. Document every narrowing assumption in the spec.
- Every `.tla` declares `\* Models: <comma-separated source files>` in its header.
- `tla2tools.jar` is pinned by SHA256 and cached in CI.

**Lean 4**
- Prove theorems only over tables **exported from production code**: exporter writes
  `Generated.lean`, CI runs the exporter in `--check` mode. Never hand-transcribe a table.
- Pin `lean-toolchain`. Cache the toolchain in CI, keyed on that file.
- Do not weaken a theorem to make it pass. A proof that fails found something.

**Property and chaos**
- State each invariant as an algebraic law: idempotency, monotonicity, conservation,
  boundedness, round-trip fidelity, no illegal state.
- Chaos tests assert that no user gets stuck: no infinite spinner, no blank screen, no dead
  control, no two sibling views that contradict each other.
- Fix the seed in CI and print it on failure. Commit every counterexample found as a named
  regression case.

## Phase 3: Prove the proof is not vacuous

Before reporting success, show that each artifact can fail:

- **TLA+:** `run-tlc.mjs` reports the buggy config "failed as required" with the expected
  invariant. A buggy config that fails on `TypeOK` or a parse error is failing for the wrong
  reason.
- **Lean:** break the production table in one way a theorem forbids (add an edge out of a
  terminal state), regenerate, and confirm the build fails at that theorem. Restore the table.
- **Property and chaos:** reintroduce the bug (or use the pre-fix code) and confirm the test
  finds a counterexample.

## Phase 4: Wire into CI and report

Add the jobs from `assets/ci-formal.yml`. CI workflow files are a high-risk area: get the user's
approval before the change lands. Then report, with exact numbers: TLC configs that passed and
that failed as required, states explored, theorems proved, property runs and seeds, wall-clock
time per tool, and anything that could not be run. Append entries to `decisions-and-risks.md`.

Replace a hand-written brute-force table test only when a Lean proof over the exported table
covers everything that test asserted. Keep tests that exercise runtime wiring, I/O or error
shapes.

## Quality bar

- Every artifact names the production files it covers, and CI fails when they drift apart.
- Every TLA+ spec has a buggy config that fails for its stated reason.
- No table in Lean was typed by hand.
- Each artifact was shown to fail on a real defect before it was trusted.
- The report states what the model does not cover.
