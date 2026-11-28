# The hardening contract

Every skill in the hardening suite follows this contract. The suite is `entropy-map`,
`state-ownership`, `shared-primitives`, `race-hardening`, `arch-ratchets`, `formal-verify`,
`test-speed`, `cold-review` and the conductor `hardening-waves`. A skill's own SKILL.md adds to
this contract. It does not relax it.

## 1. The working log

All working files live in `./plans/hardening/` in the target repo, apart from app code. Use
`--out <dir>` to move it.

| File | Owner | Purpose |
| --- | --- | --- |
| `architecture-map.md` | `entropy-map` | What is live, where state is written, ranked targets |
| `decisions-and-risks.md` | every skill | The three-bucket log in section 4 |
| `waves.json` | `hardening-waves` | Wave state, so a run can resume |
| `reviews/wave-<n>.md` | `cold-review` | Findings from the independent review |
| `pr-description.md` | `hardening-waves` | The final PR body |

## 2. Live code first

Before spending effort on a subsystem, find out whether it is live. Check feature flags, mounted
routes, ADRs, job schedules and real usage. Record the evidence in the map as a `file:line` or a
command and its output. Work on live user flows, hot APIs, shared primitives and core
infrastructure. Skip dormant code unless the user asks for it.

## 3. Evidence before change

- **Pin behavior first.** Before editing a risky flow, write characterization tests that record
  what the code does today, bugs included. Run them green against the old code. They are the proof
  that a structural change preserved behavior.
- **Verify before deleting.** A path is dead only when all of these are empty: static references,
  dynamic imports and string-keyed dispatch, route and job registrations, config files, and live
  usage where it can be read (logs, analytics, flags). Read-only checks only. A path that fails
  one check stays, and the reason goes in the log.
- **Verify callers and contracts before changing a signature.** List every caller and every
  external contract (API shape, webhook payload, stored data format) the change can reach.

## 4. `decisions-and-risks.md`

Append one entry per change. Three buckets, kept in three sections of the file:

1. **Confirmed bugs fixed.** Root cause, the fix, and the regression test or proof that now
   guards it.
2. **Structural cleanups.** Behavior-preserving. Name the characterization tests that stayed
   green.
3. **Needs human sign-off.** Any change to product behavior that is not clearly a bug fix, and
   any item deferred. Record it and move on to an independent wave. Never resolve a bucket 3 item
   by guessing.

Entry format:

```markdown
### W<wave>-<n> <one-line title>
- **Where:** `path/file.ts:120`
- **What changed:** ...
- **Why:** root cause, or the duplication or risk removed
- **Guarded by:** test name, TLC config, theorem or ratchet rule
- **Risk:** none | <what could still go wrong, and how it would show>
```

A change that fits no bucket is not ready to make.

## 5. Report verification exactly

Never claim a check that was not run. Each report lists:

- the exact commands run, in order;
- exact counts: tests passed and failed, theorems proved, TLC configs that passed and that failed
  as required, ratchet baselines before and after, wall-clock timings;
- everything that could not be run, and why (tool missing, no credentials, no CI access).

"Should pass" is not a result. If a number was estimated, label it as an estimate.

## 6. Hard guardrails

- **Do not over-abstract.** No new layer unless the Deletion Test says it removes complexity. Do
  not rename or move directories unless that reduces complexity. Do not trade legibility for line
  count. Do not merge two concepts that have different domain meaning because their code looks
  alike.
- **Preserve external contracts.** Public API shapes, webhook payloads, stored data formats and
  URLs do not change in a hardening wave. A needed contract change is a bucket 3 item.
- **Keep hot reads fast.** No new lock or write on a read path that had none.
- **High-risk areas need a human.** Auth, billing, data deletion, CI workflow files and production
  migrations: prepare the change and stop. Never merge or apply it without the user's approval.
- **Commits.** A skill run on its own does not commit. Under `hardening-waves`, the conductor
  commits one wave per commit on the worktree branch. Nothing is pushed, and no pull request is
  opened or merged, without the user's explicit yes.

## 7. Wiki

When the repo has a wiki, ingest the final report with the document-ingest flow and log the run in
`wiki/_log.md`.
