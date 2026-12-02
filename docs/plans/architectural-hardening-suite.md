# Architectural Hardening suite — skill set record

**Created:** 2026-11-28
**Status:** Shipped in v2.16.0 (commit `2d6fec9`)
**Source:** the "Architectural Hardening, DRY Primitives & Formal Verification" prompt

## Summary

One long autonomous prompt was split into nine manual-only skills, one agent and nine
`/harden:*` commands. The prompt mixes three kinds of content: rules that apply to every step,
distinct kinds of work, and a loop that sequences the work. Each became a separate thing, so a
user can run one kind of work alone, and the conductor can load one skill at a time.

## How the prompt maps to the skills

| Prompt section | Where it lives |
| --- | --- |
| Core philosophy, "focus on live code", property 8 (evidence), hard guardrails, the three-bucket log, "never fabricate verification" | `skills/hardening-waves/references/contract.md`, read first by every skill |
| Phase 0 — map before editing | `entropy-map` (`/harden:map`) |
| Property 1 (state machines, single owners, typing), property 2 (functional core), Phase 2 pure UI reducers | `state-ownership` (`/harden:state`) |
| Property 3 (Deletion Test), property 4 (one generated source of truth), property 5 (deep modules) | `shared-primitives` (`/harden:primitives`) |
| Property 6 (concurrency, races, lifecycles), Phase 2 "no user stuck" | `race-hardening` (`/harden:races`) |
| Property 7 (CI ratchets) | `arch-ratchets` (`/harden:ratchets`) |
| TLA+, Lean 4, property and chaos tests, model-sync and tables-check | `formal-verify` (`/harden:formal`) |
| Phase 4 — speed up tests and CI | `test-speed` (`/harden:test-speed`) |
| Cold independent adversarial review, five lenses | `cold-review` (`/harden:review`) + `agents/cold-reviewer.md` |
| Execution loop, worktree, wave order, PR description | `hardening-waves` (`/harden:run`) |
| Phase 4 — delete dead code | existing `dead-code-sweep`; the conductor loads it |

## Decisions

1. **A shared contract file, not repeated rules.** The guardrails apply to all nine skills.
   Repeating them nine times would drift. Each skill opens with "read
   `../hardening-waves/references/contract.md`", the sibling-reference pattern the MicroDots
   skills already use.
2. **Scripts for what can be decided mechanically.** The prompt's strictest rules are checkable:
   a ratchet count may not rise, a `_Buggy` config must fail for its stated reason, a modeled file
   may not change without its spec. These are `ratchet.mjs`, `run-tlc.mjs` and
   `check-model-sync.mjs`: zero-dependency Node, with tests. A model is not asked to judge them.
3. **Templates were run, not written from memory.** The TLA+ spec and the Lean project were
   checked against the real tools before shipping (results below). The repo's CI re-runs them.
4. **The reviewer is cold by construction.** `cold-review` forbids the author's reasoning in a
   reviewer's brief, and the agent is told to ignore any that arrives. A reviewer told what a
   change is for tends to confirm it.
5. **No overlap with existing skills.** `test-speed` covers tests and job shape; `fast-ci` keeps
   toolchain swaps and lanes. `state-ownership` produces plain reducers and tables;
   `xstate-refactor` keeps XState. `arch-ratchets` defers to `biome-guardrails` for the Biome
   `any` ratchet and to a repo's own linter where it can express a rule.
6. **Commit policy.** A specialist run alone never commits. The conductor commits one wave per
   commit on its worktree branch, and never pushes, opens a PR or merges without a yes. This
   differs from the source prompt, which assumed full autonomy, and matches this plugin's other
   skills.
7. **Namespace.** `/harden:*`, following `/agentnative:*`. All manual-only; nothing was added to
   `scripts/invocation-policy.json`.

## Verification (2026-11-28, macOS arm64)

| Check | Command | Result |
| --- | --- | --- |
| Ratchet runner tests | `node --test skills/arch-ratchets/scripts/ratchet.test.mjs` | 11 passed, 0 failed |
| TLC runner + model-sync tests | `node --test skills/formal-verify/scripts/formal.test.mjs` | 16 passed, 0 failed |
| Example ratchet config | `ratchet.mjs init` + `check` on a planted fixture | all 5 rules counted the planted lines; a comparison (`===`) and the owner module were not counted |
| TLA+ template, real TLC 1.7.4 (Temurin JRE 21) | `run-tlc.mjs --dir assets/tla --jar tla2tools.jar --sha256 936a26…0e88` | 1 passed as required, 1 failed as required (`Invariant NoDoubleClaim is violated`, exit 12) |
| TLC exit codes cited in `references/tla.md` | two throwaway specs | deadlock exit 11, liveness exit 13, with the messages `run-tlc.mjs` matches |
| Lean template, real Lean 4.36.0 | `lake build` in `assets/lean` | 7 theorems proved |
| Lean proof is not vacuous | added an edge out of `cancelled`, regenerated, `lake build` | build failed at `terminal_has_no_exit`; `--check` also reported the table stale; restored |
| Invocation policy | `python3 scripts/check-invocation-policy.py` | holds: 88 skills, 63 commands manual-only, 11 agents |
| Policy guard self-test | `python3 scripts/test-check-invocation-policy.py` | 10/10 tamper cases caught |
| Marketplace | `python3 scripts/validate-marketplace.py` | 3 entries install-clean at v2.16.0 |
| Workflow YAML | parsed with Ruby's YAML | 3 files parse |

**Not verified:**

- The two CI templates (`assets/ci-formal.yml`, `assets/ci-ratchets.yml`) have not run on
  GitHub. They parse as YAML. The repo's own `.github/workflows/hardening-suite.yml`, which uses
  the same TLC and elan steps, passed on its first run (run 46180639979, commit `2d6fec9`:
  `scripts`, `tlc` and `lean` all green).
- No skill has been run end to end against a real codebase, and none has evals yet.
- The `fast-check` examples in `references/property-chaos.md` were not executed. The file tells
  the reader to check current signatures.
- The SQL in `race-hardening/references/catalog.md` was not executed.

## Follow-ups worth doing

- Evals with fixtures, in the style of `dead-code-sweep/evals`: a repo with a multi-writer status
  and a check-then-act claim is enough to exercise `entropy-map`, `state-ownership`,
  `race-hardening` and `formal-verify`.
- Run `/harden:run` on one real project and fold what it gets wrong back into the skills.
