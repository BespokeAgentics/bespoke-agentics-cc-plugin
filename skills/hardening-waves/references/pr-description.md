# PR description template

Written for a reviewer who has ten minutes and must decide whether this is safe to merge. Lead
with what changed and what could go wrong. Every number comes from a command that was run.

```markdown
# Architectural hardening: <scope>

## Summary
<Three or four sentences. What the architecture looked like, what it looks like now, and the
bug classes that can no longer occur.>

## What changed, by wave
| Wave | Target | Kind | Result |
| --- | --- | --- | --- |
| 1 | `orders.status` had 7 writers | state ownership | 1 owner module, 7 callers migrated, 2 bugs fixed |
| 2 | 5 list pages repeated the loader | shared primitive | 1 primitive, stale-response bug fixed once |

## Metrics
| Metric | Before | After |
| --- | --- | --- |
| Lines of code (net) | | |
| Writers of `<status>` outside its owner | | |
| `any` count | | |
| Ratchet baselines | | |
| Unit test wall-clock | | |
| CI wall-clock (push to green) | | |

## Behavior changes
**Confirmed bugs fixed** (each has a regression test or proof):
- <bug>: root cause, fix, guard.

**Structural only** (behavior preserved, characterization tests green):
- <cleanup>.

**Needs your decision** (not applied, or applied behind a flag as stated):
- <item>: the options, and what each one changes for users.

## Deploy order
1. <e.g. migration that adds the idempotency table: safe to run before the code>
2. <code>
3. <e.g. backfill, flag flip>
Rollback: <how, and what is not reversible>.

## Risks
- <risk>: how it would show up, and how to detect it.

## Verification
| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `...` | pass |
| Lint and format | `...` | pass |
| Unit tests | `...` | 412 passed, 0 failed, 38s |
| Integration tests | `...` | 61 passed, 0 failed |
| TLC | `node scripts/run-tlc.mjs ...` | 3 passed as required, 2 failed as required |
| Lean | `lake build` | 9 theorems proved |
| Property and chaos | `...` | 14 properties, seed 1337 |
| Ratchets | `node scripts/ratchet.mjs check --strict` | 5 rules flat or lower |
| Build | `...` | pass |
| Cold review | `reviews/wave-*.md` | 6 confirmed and fixed, 2 unverified (listed above) |

**Not run:** <anything that could not be run, and why>.

## High-risk areas touched
<auth, billing, data deletion, CI workflows, production migrations: list each file, or "none".
These need explicit approval before merge.>
```

## Rules for filling it in

- Delete a row or section that does not apply. Do not leave a placeholder.
- A metric with no "before" measurement is reported as "after" only, and says so.
- If one PR would be too large to review, split by wave. Each PR must pass on its own.
- A wave that touched a high-risk area gets its own PR.
