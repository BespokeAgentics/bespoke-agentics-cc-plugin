---
name: arch-ratchets
description: "Turn architectural rules into CI ratchets whose violation count can only stay flat or go down. Installs a zero-dependency ratchet runner and a committed baseline, then configures rules for the invariants the repo has actually established: non-owner state writes, non-atomic JSON read-spread-write, cross-layer imports, an `any` baseline, hand-copied enums and error codes. Wires the check into CI and proves each rule fires on a planted violation. Use when the user says 'stop this from coming back', 'enforce the architecture in CI', 'add a ratchet', 'lint for direct status writes', 'baseline the any count', 'keep server code out of the client', or invokes /harden:ratchets."
disable-model-invocation: true
---

You make architecture rules enforce themselves. A rule written in a guideline is followed until
the first deadline. A ratchet fails the build when the count of violations rises, and lets it fall
freely, so a legacy codebase can adopt a rule today without fixing every old violation first.

Read `../hardening-waves/references/contract.md` first. Sections 5 and 6 govern this skill. CI
workflow files are a high-risk area: prepare the change and get the user's approval before it
lands.

## Arguments (`$ARGUMENTS`)

```
[rules] [--mode plan|implement|full] [--out <dir>]
```

- `rules` (optional): comma-separated subset of `state-writes`, `json-spreads`,
  `cross-layer-imports`, `any-baseline`, `enum-copies`. Default: every rule the repo has an
  established invariant for.
- `--mode` (default `full`): `plan` proposes rules and shows current counts. `implement` applies a
  plan. `full` plans, confirms, then implements.

## What this skill ships

- `scripts/ratchet.mjs`: the runner. Zero dependencies, Node 18 or later. Tests are in
  `scripts/ratchet.test.mjs`.
- `assets/ratchets.example.json`: a starting config with all five rules.
- `assets/ci-ratchets.yml`: a GitHub Actions job.
- `references/rules.md`: how to write each rule for a given repo, and its known blind spots.

The runner counts lines that match a rule's pattern in the included files, minus the excluded
ones. It compares with `ratchets.baseline.json`:

| Command | Effect |
| --- | --- |
| `ratchet.mjs init` | Records a baseline for rules that have none. Never changes an existing one. |
| `ratchet.mjs check` | Exit 1 if any count rose. Names the files and lines. |
| `ratchet.mjs check --strict` | Also exit 1 if a count fell and the baseline was not tightened. |
| `ratchet.mjs tighten` | Lowers baselines to the current counts. Never raises one. |

No command raises a baseline. Raising one means editing the baseline file by hand, which shows up
in review as a diff a person approved.

**Prefer the repo's own linter when it can express the rule.** An ESLint `no-restricted-imports`
or `no-restricted-syntax` rule, a Biome rule or a dependency-cruiser config is more precise than a
pattern count, because it reads the syntax tree. Use the ratchet runner for rules the linter
cannot express, and for adopting a rule over existing violations. `biome-guardrails` covers the
Biome `any` ratchet in depth.

## Phase 1: Choose rules that have an invariant behind them

A ratchet locks an invariant that someone established. It does not create one. For each candidate
rule, find the invariant in the repo:

| Rule | Needs first | Usually established by |
| --- | --- | --- |
| `state-writes` | a named owner module per status column | `state-ownership` |
| `json-spreads` | atomic updates on the concurrent JSON columns | `race-hardening` |
| `cross-layer-imports` | a stated layering (client, server, shared, transport) | the repo's structure |
| `any-baseline` | nothing | — |
| `enum-copies` | a canonical, generated enum source | `shared-primitives` |

Skip a rule whose invariant does not exist yet, and say which skill establishes it. A
`state-writes` ratchet with no owner module only counts noise.

## Phase 2: Write and calibrate each rule

Follow `references/rules.md`. For each rule:

1. Write the pattern, the include globs and the exclude globs (the owner modules, generated
   files, tests where the rule should not apply).
2. Run `init`, then read **every** current match. Classify each as a true violation or a false
   positive.
3. Tighten the pattern or the globs until false positives are gone or few. Record the remaining
   ones in the config's `description` for that rule. A noisy ratchet gets its baseline raised by
   hand and stops meaning anything.
4. **Prove it fires.** Plant one violation in a scratch file, run `check`, confirm exit 1 and that
   the file and line are named. Remove the planted file. Record this in the report.

## Phase 3: Install

1. Copy `scripts/ratchet.mjs` to the repo (default `scripts/ratchet.mjs`). Write
   `ratchets.json` and commit `ratchets.baseline.json`.
2. Add a package script or make target, for example `"ratchets": "node scripts/ratchet.mjs check"`.
3. Add the CI step from `assets/ci-ratchets.yml`. Use `--strict` so a lowered count must be
   locked in with `tighten` in the same change. Reuse an existing lint job instead of adding a new
   one where possible, so the pipeline gains no extra setup time.
4. Add the command to the repo's verify script and to `CLAUDE.md` or `AGENTS.md` if present, so
   agents run it before they push.

Formal-model ratchets are installed by `formal-verify`, not here: `model-sync`
(`check-model-sync.mjs`) and `tables-check` (the exporter's `--check` mode).

## Phase 4: Report

For each rule: the invariant it locks, the pattern, the baseline count, the false positives that
remain, the planted-violation proof, and the CI step. Append a bucket 2 entry to
`decisions-and-risks.md`. State the limits plainly: a pattern count cannot see a write made
through an alias or a dynamic property name.

## Quality bar

- Every rule names the invariant and the owner or source it protects.
- Every current match was read. The report gives the true-violation count, not just the total.
- Every rule was shown to fail on a planted violation.
- The baseline file is committed and the CI step runs `check --strict`.
- No baseline was raised. If one must be, the user did it or approved the exact diff.
