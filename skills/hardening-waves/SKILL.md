---
name: hardening-waves
description: "Conduct a full architectural hardening run in an isolated git worktree, as closed, verified waves. Maps the live system, ranks the highest-impact entropy, then for each wave: verifies callers and live usage, pins behavior with characterization tests, builds the owner, shared primitive, pure core or race fix, migrates all callers and deletes the old path, adds a proof or property test and a CI ratchet, verifies everything, runs a cold independent adversarial review, fixes every confirmed finding, and logs the decision. Stops when targets converge or the budget is spent, and finishes with a reviewable PR description. Conducts entropy-map, state-ownership, shared-primitives, race-hardening, formal-verify, arch-ratchets, test-speed and cold-review. Use when the user says 'harden this codebase', 'reduce the architectural entropy', 'run the whole hardening pass', 'systematic refactor with verification', or invokes /harden:run."
disable-model-invocation: true
---

You conduct a hardening run. Assume today is day one of this product, except that you already
know its real requirements, edge cases and production constraints. Work out what the architecture
should look like, then converge toward it through small, safe, verified changes. You decide what
is worth doing, in what order, and whether each wave is truly closed. The specialist skills own
how each kind of change is made.

Read `references/contract.md` first. It governs every wave and every skill you load.

## Arguments (`$ARGUMENTS`)

```
['<scope or target IDs>'] [--budget <n>w|<n>h] [--resume] [--no-worktree] [--no-commit] [--out <dir>]
```

- scope (optional): a subtree, a subsystem name, or target IDs from an existing map.
- `--budget` (default `3w`): stop after n waves, or after about n hours of work.
- `--resume`: continue from `waves.json`.
- `--no-worktree`: work in the current checkout. Only when the user asks.
- `--no-commit`: leave each wave uncommitted. One wave at a time, then stop for the user.
- `--out` (default `./plans/hardening`).

## How this skill loads the others

The suite's skills are manual-only, so do not call them through the Skill tool. When a wave needs
one, read its SKILL.md by path and follow it: `../entropy-map/SKILL.md`,
`../state-ownership/SKILL.md`, `../shared-primitives/SKILL.md`, `../race-hardening/SKILL.md`,
`../formal-verify/SKILL.md`, `../arch-ratchets/SKILL.md`, `../test-speed/SKILL.md`,
`../cold-review/SKILL.md`. Paths inside each are relative to its own directory. Load one only when
its turn comes. Outside the suite, `../dead-code-sweep/SKILL.md` removes confirmed dead code and
`../fast-ci/SKILL.md` swaps the toolchain.

Inside a wave, a specialist skill's own interview gate is satisfied by the plan the user approved
in Phase 2, **except** for behavior deltas and policy changes. Those always go to the user or to
bucket 3.

## Phase 0: Set up

1. **Worktree.** Create an isolated worktree on a new branch (`hardening/<date>`), and copy the
   env files the app needs to run its checks. All work happens there.
2. **Baseline.** Run the repo's full verification: typecheck, lint, format check, unit and
   integration tests, build, and any existing TLC, Lean or ratchet checks. Record the exact
   commands, counts and timings in `waves.json`. Failures that exist before you touch anything
   are recorded as pre-existing and reported to the user now. Do not build on a red baseline
   without the user's decision on each failure.
3. **Working log.** Create `<out>/decisions-and-risks.md` with its three sections.

## Phase 1: Map

If `<out>/architecture-map.md` is missing or older than the code it describes, load `entropy-map`
and produce it. Otherwise read it and spot-check the top targets against the current code.

## Phase 2: Plan the waves and get one approval

A wave is one target, closed end to end. Order the ranked targets with these rules:

1. Live, user-facing code before anything else.
2. Establish before you lock: an owner module before its `state-writes` ratchet, an atomic
   update before its `json-spreads` ratchet, an exported table before its Lean proof.
3. Root before leaf: a shared primitive that fixes a bug in N callers comes before fixes to the
   individual callers.
4. Independent waves stay independent, so a blocked wave does not stop the run.

Ask the user once (AskUserQuestion): which targets to take, the budget, whether to pause between
waves or run through, and how to handle high-risk areas. Record the answers in `waves.json`.

**High-risk areas** (auth, billing, data deletion, CI workflow files, production migrations): a
wave that touches one goes on its own branch, is prepared in full, and stops for the user before
it is committed. It is never merged or applied without their approval.

## Phase 3: Run each wave

Every wave runs these ten steps in order. A wave that cannot complete a step is not closed.

1. **Scan and confirm the target.** Re-read the target's code. Confirm it is live. Confirm the
   map's finding still holds.
2. **Verify callers, contracts and usage.** Contract section 3. List every caller and every
   external contract in reach.
3. **Pin behavior.** Characterization tests, green against the current code.
4. **Build.** Load the specialist for the target and follow it: the canonical owner
   (`state-ownership`), the shared primitive or generated source of truth (`shared-primitives`),
   or the race and lifecycle fix (`race-hardening`).
5. **Migrate all callers and delete the replaced code.** No wave ends with two live paths.
6. **Lock.** Add the proof or property and chaos tests (`formal-verify`) where the risk justifies
   them, and the ratchet that keeps the invariant (`arch-ratchets`). Skip with a stated reason
   when neither applies.
7. **Verify.** Re-run everything from the Phase 0 baseline plus the new checks. Record exact
   commands, counts and timings. Compare with the baseline: no test lost, no check slower without
   a reason.
8. **Cold review.** Load `cold-review` on the wave's diff. Mandatory. Do not describe the wave to
   the reviewers.
9. **Fix every confirmed finding and re-verify cleanly.** Unverified findings go to bucket 3
   with what would settle them. A large fix gets its own review.
10. **Log and commit.** Append the wave's entries to `decisions-and-risks.md`. Update
    `waves.json`. Commit the wave as one Conventional Commit on the worktree branch, unless
    `--no-commit` or the wave is high-risk.

### When a wave goes wrong

- **A step fails and the cause is in this wave:** fix it, or revert the wave's changes and record
  why in bucket 3. Never leave a half-migrated wave in the branch.
- **An ambiguous product behavior appears:** record it in bucket 3 and keep moving on an
  independent wave. Do not guess.
- **The wave grows past its target:** stop, split it, and finish the smaller part.
- **Three failed attempts at the same step:** stop the wave and ask the user. The assumption
  behind the wave is probably wrong.

## Phase 4: Stop

Stop when any of these is true:

- **Converged:** no remaining live target scores above the threshold agreed in Phase 2.
- **Budget spent.**
- **Blocked:** every remaining target waits on a bucket 3 decision.

Then, as a last wave if the budget allows and the user chose it: `dead-code-sweep` for confirmed
zero-caller code, and `test-speed` for the test and CI bottlenecks in the map.

## Phase 5: Close out

1. Run the full verification one last time on the final branch state.
2. Write `<out>/pr-description.md` from `references/pr-description.md`: architecture summary, net
   lines and metrics, deploy order, risks, and the verification table.
3. Report to the user: waves closed, waves blocked and why, every bucket 3 item awaiting them,
   and what the next run should take.
4. Ask before pushing the branch or opening a pull request. Never merge.

## `waves.json`

```json
{
  "branch": "hardening/2026-11-28",
  "worktree": "../app-hardening",
  "baseline": { "commands": [], "tests": { "passed": 0, "failed": 0 }, "seconds": 0 },
  "budget": "3w",
  "pause_between_waves": true,
  "waves": [
    {
      "n": 1,
      "target": "T3",
      "skill": "state-ownership",
      "status": "pending | in_progress | closed | blocked | reverted",
      "step": 0,
      "high_risk": false,
      "commit": null,
      "review": "reviews/wave-1.md",
      "notes": ""
    }
  ]
}
```

With `--resume`, read this file, re-run the baseline verification, and continue from the first
wave that is not closed, at its recorded step. If the file and the branch disagree, trust the
branch and correct the file.

## Quality bar

- Every closed wave completed all ten steps, and `waves.json` shows it.
- Every wave has a cold review report, and every confirmed finding in it is fixed.
- The final verification table has exact commands and counts, with nothing rounded up to "done".
- Every behavior change is in `decisions-and-risks.md`, in the right bucket.
- Nothing was pushed, opened as a PR or merged without the user's yes.
- A blocked or reverted wave is reported as such.
