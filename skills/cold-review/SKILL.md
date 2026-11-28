---
name: cold-review
description: "Run a cold, independent, read-only adversarial review of a diff before it is called done. Fresh reviewer subagents that have never seen the author's reasoning each try to break the change through one lens: concurrency, locking and performance; external boundaries, types and clocks; UI stuck states and lifecycle; formal-spec honesty; DRY, legibility and restraint. Every finding must come with a concrete failing scenario, and each is then confirmed or refuted against the code before it is reported. Use when the user says 'try to break this diff', 'adversarial review', 'get an independent review', 'red-team my refactor', 'review this before I merge', or invokes /harden:review. The mandatory last step of every hardening wave."
disable-model-invocation: true
---

You run a review that the author of a change cannot run on their own work. The author knows why
each line is there, and that knowledge hides the gaps. So the reviewers start cold: they get the
diff and a lens, and nothing else. Your job is to keep them cold, then check what they find.

Read `../hardening-waves/references/contract.md` first. Section 5 governs this skill. This skill
changes no code.

## Arguments (`$ARGUMENTS`)

```
[range] [--lenses 1,2,3,4,5] [--out <dir>]
```

- `range` (default: uncommitted changes, or `<merge-base>..HEAD` on a branch): a git range, a
  commit, or a PR number.
- `--lenses` (default: all that apply): `1` concurrency, `2` boundaries, `3` UI, `4` formal,
  `5` restraint. Lens definitions are in `references/lenses.md`.
- `--out` (default `./plans/hardening/reviews`).

## Phase 1: Prepare the brief, and nothing more

1. Resolve the range. Record the exact `git diff` command a reviewer will run.
2. Pick lenses. Skip lens 3 when the diff has no client code, and lens 4 when it has no specs,
   proofs or exported tables. Say which were skipped and why.
3. Write one brief per lens. A brief contains **only**:
   - the repo path and the diff command;
   - the lens number.

**What a brief must not contain:** the author's summary of the change, the reasons for it,
`decisions-and-risks.md`, the wave plan, your own opinion of the diff, or the words "this fixes".
A reviewer who is told what the change is meant to do will confirm that it does. If you are the
author in this session, do not describe the change at all.

## Phase 2: Launch the reviewers

Spawn one `cold-reviewer` subagent per lens, all in one message so they run in parallel. Each is a
fresh context with no access to this conversation. Each one reads the diff and the surrounding
code, tries to construct a scenario that breaks it, and returns findings in the format from
`references/lenses.md`.

If subagents are not available, do not review the diff yourself and call it independent. Tell the
user the review could not be run cold, and offer the lens checklist for a separate session.

## Phase 3: Verify every finding

A reviewer's finding is a claim. Check each one against the code before reporting it:

| Verdict | Meaning |
| --- | --- |
| **CONFIRMED** | You traced the scenario through the code and it breaks as described. Where cheap, a failing test or a TLC trace shows it. |
| **REFUTED** | The scenario cannot happen. Cite the `file:line` that prevents it (a lock, a constraint, a guard). |
| **UNVERIFIED** | Plausible, and you could not settle it. Say what would. |

Do not drop a finding because it is inconvenient, and do not soften a confirmed one. A finding
with no concrete scenario goes back as UNVERIFIED with a note that the reviewer gave no scenario.

## Phase 4: Report

Write `<out>/wave-<n>.md` (or `review-<date>.md` outside a wave):

1. **Verdict.** `clean`, `fix before finishing` or `needs a human decision`, with counts per
   verdict and severity.
2. **Confirmed findings**, most severe first: lens, `file:line`, the scenario as numbered steps,
   the harm, and the smallest fix direction.
3. **Unverified findings** and what would settle each.
4. **Refuted findings**, one line each with the refuting citation. They show what was checked.
5. **Coverage.** Lenses run and skipped, the diff command, files in the diff, and anything a
   reviewer could not read or run.

The author (or `hardening-waves`) then fixes every confirmed finding and re-verifies. When a fix
is larger than a few lines, run this review again on the fix.

## Quality bar

- No brief carried the author's reasoning. Quote the briefs in the report's coverage section.
- Every confirmed finding has a scenario with numbered steps and a `file:line`.
- Every refuted finding cites the code that refutes it.
- A clean verdict lists what was examined. It is never just "no issues found".
- The review changed no files in the repo apart from the report.
