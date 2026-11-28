# Lean 4 `decide` proofs over exported tables

Use Lean for finite tables. A unit test samples a few cells of a decision matrix. A `decide` proof
evaluates the claim over every cell, and it fails to compile when someone later edits the table in
a way that breaks the claim.

No Mathlib is needed. Everything here uses Lean core, so the build takes seconds.

## What is worth proving

- **Exhaustiveness and totality** of a multi-factor decision, eligibility or routing matrix: every
  combination of inputs maps to a valid action, and no combination is unreachable or stuck.
- **Partitions** of statuses: `terminal ∪ active ∪ retryable` covers every status, and the groups
  are pairwise disjoint.
- **Mapping soundness:** every external provider status maps to an internal status, and
  precedence rules resolve every conflict.
- **Transition-table invariants:** terminal states have no outgoing edge, every non-terminal
  state can move, progression is monotonic in a rank, a comparator is antisymmetric and total.

## The pipeline

```
production table (any language)  ──exporter──▶  Generated.lean  ◀──imports──  Theorems.lean
                                      │
                                      └── --check in CI: fail if Generated.lean is stale
```

1. **The table lives in production code**, in the owner module, as data.
2. **An exporter** imports the real module and prints Lean source. It runs in the production
   language so it reads the real values, not a copy.
3. **`Generated.lean` is committed** and never edited by hand.
4. **`--check` mode** regenerates in memory and compares with the file on disk. This is the
   `tables-check` ratchet.
5. **`Theorems.lean` is written by hand** and imports `Generated`.

`assets/lean/` is a working project with all five parts:

| File | Role |
| --- | --- |
| `order-status.example.mjs` | stands in for the production owner module |
| `export-state-tables.example.mjs` | the exporter, with `--check` |
| `HardeningProofs/Generated.lean` | exporter output |
| `HardeningProofs/Theorems.lean` | seven theorems |
| `lakefile.toml`, `lean-toolchain` | Lake project, toolchain pinned to `leanprover/lean4:v4.36.0` |

## The shape that makes `decide` work

The exporter emits an inductive type with `DecidableEq`, a list of all constructors, and the
tables as lists:

```lean
inductive Status where
  | pending | paid | cancelled
  deriving DecidableEq, Repr

def Status.all : List Status := [.pending, .paid, .cancelled]
def terminal : List Status := [.cancelled]
def transitions : List (Status × Status) := [(.pending, .paid), (.pending, .cancelled)]
```

Theorems quantify over the list, which `decide` can evaluate:

```lean
def canTransition (s t : Status) : Bool := transitions.contains (s, t)
def isTerminal (s : Status) : Bool := terminal.contains s

theorem terminal_has_no_exit :
    ∀ s ∈ Status.all, ∀ t ∈ Status.all, isTerminal s = true → canTransition s t = false := by
  decide
```

One theorem ties the list to the type, so "for all in `Status.all`" means "for all statuses":

```lean
theorem all_complete : ∀ s : Status, s ∈ Status.all := by
  intro s
  cases s <;> decide
```

For a decision matrix, export each factor as its own inductive type and the matrix as a function
defined by `match`, or as a list of rows. Then prove totality (`∀ a ∈ A.all, ∀ b ∈ B.all,
(route a b).isSome`) and any rule that must hold across rows.

## Rules

- **Never transcribe a table by hand.** If the exporter cannot reach a table because it is built
  at runtime or reads the environment, refactor the production code so the table is pure data
  with environment overrides applied separately. That refactor is part of the work.
- **Never keep a disconnected model.** A Lean file whose tables are not generated is deleted or
  connected.
- **Do not weaken a theorem to make it compile.** When `decide` fails, it has found a row that
  violates the claim. Find the row (`#eval` the predicate over `Status.all`), then decide with
  the user whether the table or the claim is wrong. That is a bucket 1 or bucket 3 entry.
- **Large tables.** `decide` evaluates in the kernel and slows down past a few thousand cases.
  Split the theorem by one factor, or use `native_decide` and record in the report that it trusts
  the compiler as well as the kernel.

## Running

```bash
node scripts/export-state-tables.mjs            # regenerate
node scripts/export-state-tables.mjs --check    # CI: fail if stale
cd proofs && lake build                         # proves every theorem
```

`lake build` exits non-zero and prints the theorem and line when a proof fails. Count theorems
for the report with `grep -c "^theorem" proofs/HardeningProofs/Theorems.lean`.

Install Lean with `elan`, which reads `lean-toolchain` and fetches that exact version. In CI,
cache `~/.elan` keyed on the hash of `lean-toolchain`.

## Model sync for Lean

Add `-- Models: <files>` to the top of `Theorems.lean` and run
`check-model-sync.mjs --ext tla,lean`. With generated tables the drift check already catches
table changes. The header also catches changes to the surrounding logic the theorems assume, such
as the function that consults the table.

## Replacing brute-force tests

A test that loops over a hand-copied table and asserts each cell can be deleted once a `decide`
proof over the exported table states the same claim. Keep tests that exercise the runtime path:
the function that consults the table, error shapes, and I/O.
