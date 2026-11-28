# TLA+ with TLC

Use TLA+ for interleavings. It explores every order in which the modeled steps can run, which is
exactly what a unit test cannot do.

## Layout in the target repo

```
specs/
  ClaimRace.tla                       # \* Models: src/jobs/claim-job.ts
  ClaimRace_Fixed.cfg                 # must pass
  ClaimRace_Buggy_CheckThenAct.cfg    # must fail: \* Guards: ... and \* Expect: ...
tools/tla2tools.jar                   # downloaded in CI, SHA256 pinned, not committed
scripts/run-tlc.mjs
scripts/check-model-sync.mjs
```

Start from `assets/tla/`. It is a complete worked example: workers racing to claim a job, with a
compare-and-swap variant that holds `NoDoubleClaim` and a check-then-act variant that violates it.

## Writing the spec

1. **Header.** First lines of the module: `\* Models: <files>`, then a plain description of what
   each action corresponds to in the code, then the narrowing assumptions.
2. **Variables** are the shared state (rows, queues, caches) plus each actor's local state (a
   program counter, a value it read earlier). The local copy of a value read earlier is what makes
   a stale decision expressible.
3. **Actions** map to production steps. The rule for granularity:

   | Production code | Model as |
   | --- | --- |
   | One SQL statement, or steps under one row lock or advisory lock | one action |
   | A read, then a write in a later statement, with no lock held between | two actions |
   | A call to an external service between a read and a write | at least three actions |
   | A step protected by a unique constraint | one action that fails when the constraint would |

   When in doubt, split. A model that is too fine only costs states. A model that is too coarse
   hides the bug.
4. **One constant selects the variant.** `AtomicClaim = TRUE` models the fixed code and `FALSE`
   models the buggy code, in one spec. This keeps the two honest with each other: they share the
   invariants and everything else.
5. **Invariants** are state predicates in domain terms (`NoDoubleClaim`, `BalanceNeverNegative`,
   `NoLostUpdate`). Always include `TypeOK`.
6. **Liveness** (something eventually happens) needs fairness in `Spec` and a `PROPERTIES` entry.
   Add it for recovery flows: "a job with an expired lease is eventually claimed again".
7. **Keep the model small.** Two or three actors and one or two records find almost every race.
   Raise the constants in the passing config until TLC takes more than a minute or so, then stop.

## Config files

TLC reads `\*` lines in a `.cfg` as comments. `run-tlc.mjs` reads three headers from them:

```
\* Spec: ClaimRace
\* Guards: incident 2026-03-14 double shipment; regression test claim-job.test.ts "two workers, one job"
\* Expect: invariant NoDoubleClaim
SPECIFICATION Spec
CONSTANTS
  Workers = {w1, w2}
  AtomicClaim = FALSE
INVARIANTS
  TypeOK
  NoDoubleClaim
```

- `Spec:` is optional. The default is the file name before the first `_`.
- A file with `_Buggy` in its name must carry `Guards:` and `Expect:`.
- `Expect:` is `invariant <Name>`, `deadlock` or `temporal`.

## The buggy config is not optional

A spec with only passing configs can be vacuously true: the invariant may hold because the model
cannot reach the interesting states at all. The buggy config proves that the model can express the
failure and that the invariant catches it. Each buggy config reproduces one real bug or concrete
failure mode, and its `Guards:` line cites it.

It must fail **for the stated reason**. A buggy config that fails on `TypeOK`, on a parse error
or on a different invariant is a broken spec. `run-tlc.mjs` checks this by matching TLC's output
against `Expect:`.

## Running

```bash
# Once: download and record the hash. Pin the hash in CI and in the verify script.
curl -sSL -o tools/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
shasum -a 256 tools/tla2tools.jar

node scripts/run-tlc.mjs --dir specs --jar tools/tla2tools.jar --sha256 <hash>
```

Expected output for the example:

```
ok   specs/ClaimRace_Buggy_CheckThenAct.cfg: failed as required (invariant NoDoubleClaim) (0.6s)
ok   specs/ClaimRace_Fixed.cfg: passed (0.6s)
run-tlc: 2 configs run; 1 passed as required, 1 failed as required, 0 problems
```

TLC's own exit codes, for reading raw runs: 0 no error, 11 deadlock, 12 safety (invariant)
violation, 13 liveness violation. Other non-zero codes are setup or parse errors.

Requires Java 11 or later.

## Keeping the spec tied to the code

`check-model-sync.mjs --base origin/main` fails when a file named in a `Models:` header changed
and the spec and its configs did not. Two ways to satisfy it:

- update the spec in the same change, or
- add a commit trailer to a commit that touches the modeled file, when the change cannot affect
  the modeled behavior:

  ```
  Model-unchanged: renamed a local variable; no change to the claim's read or write steps
  ```

The reason is required and reviewed like code. The check also fails when a `Models:` path no
longer exists, and when a spec with configs has no `Models:` header.

## Common mistakes

- **Collapsing a real race.** Modeling read-then-write as one action because it is one function
  in the code. Function boundaries are not atomicity boundaries.
- **A buggy config that differs in too many ways.** Change the one thing that is the bug.
- **Constants so small the race cannot occur.** A race between two workers needs two workers.
- **No stuttering step for finished actors.** TLC reports a deadlock when no action is enabled.
  Add a `Done` action that leaves variables unchanged, or pass `-deadlock` on purpose.
- **Modeling the fix you intend instead of the code that exists.** Model the code. Then change
  both.
