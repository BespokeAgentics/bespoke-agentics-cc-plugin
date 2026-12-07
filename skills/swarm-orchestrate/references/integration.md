# Integration: the merge queue

Validated work reaches the integration branch through one command, `swarm.mjs integrate`. It runs
under a lock, one call at a time, and the branch only ever moves forward to a commit whose fast
gate was green.

## Contents

- [Why squash](#why-squash)
- [One call](#one-call)
- [Conflicts](#conflicts)
- [Gates](#gates)
- [Hotspots at merge time](#hotspots-at-merge-time)
- [Rollback](#rollback)
- [The user's checkout](#the-users-checkout)

## Why squash

Each workstream becomes exactly one Conventional Commit on the integration branch. The history is
linear and can be bisected, the attempt commits a builder made on its own branch stay out of it,
and "is this workstream merged" has one answer: a commit carrying its trailers.

```
feat: Invoice PDF (WS-3)

Swarm-Run: billing-v2
Swarm-Workstream: WS-3
Swarm-Source: 4f2a…        <- the workstream commit that was validated
```

A merge commit per workstream would keep the red attempt commits reachable, so a bisect could land
in one. A rebase or a cherry-pick replays a conflict once per commit.

## One call

`integrate WS-1@<sha> WS-3@<sha> …` takes whatever the scheduler had queued, as one batch.

1. **Admit each candidate.** It needs a passing `check` file for that SHA, a passing `verdict` file
   for that SHA, and the SHA must still be the tip of the workstream's branch. Otherwise it is
   rejected as `no_passing_check`, `no_verdict` or `stale_sha` and the rest proceed.
2. **Trial-merge in the integration worktree**, on a detached HEAD at the branch tip, in id order:
   `git merge --squash`, then the plan's `integration.regenerate` commands, then the commit.
3. **Run the fast gate once**, at the batch tip.
4. **Green:** advance the branch with `git update-ref <ref> <new> <old>`. The old value makes it a
   compare-and-swap: if anything else moved the branch, the update fails and nothing is lost.
5. **Red:** rerun the failing gate once. If it passes, the gate is flaky: the batch is accepted
   and the report says so loudly. If it is still red, search the batch for the first bad commit,
   advance to the green part, reject the culprit as `semantic`, and re-apply what came after it.
6. One call has a time budget of 480 seconds, which keeps it inside a 10-minute command limit.
   Candidates not yet proven green when it runs out come back `deferred` and are queued again.

Batching matters because the fast gate is the one step that cannot run in parallel. Six workstreams
that finish close together cost one gate run, not six.

## Conflicts

**Textual.** With disjoint write surfaces this means the plan missed a shared file. The workstream
gets one resync round: `swarm.mjs sync` merges the integration tip into its worktree, and its
builder resolves the conflict inside its own files. A conflicted file it does not own is reported
as `out_of_scope_needs`, and the workstream is parked for the user.

**Semantic.** The merge is clean and the fast gate is red. The builder gets one resync round with
the gate output. A fix that needs files outside its surface parks the workstream.

After `sync`, the workstream's ownership is judged against the integration tip it just merged. Its
difference from that tip is exactly its own work, so the files other workstreams merged do not
count as its edits.

## Gates

| Gate set | When | By whom | Aim |
| --- | --- | --- | --- |
| `per_worktree` plus the workstream's own | every `check` | the builder runs the script | the change is green alone |
| `post_merge_fast` | once per merge batch | `integrate` | the batch is green together; target under 3 minutes |
| `final_full` | once, at the end | the orchestrator | the whole result is green; 3600 seconds per gate unless `final-gate --timeout-seconds` says otherwise |

`final-gate` runs the gates of `final_full` one after another and stops at the first red one.

- A red gate is run once more before it counts as red, as in the merge queue. Green on the rerun
  is a `flaky_gate` event with `where: "final_full"`, and the next gate runs. `--no-rerun` turns
  the rerun off. A gate that ran out of time is not run again.
- Each gate that passes is written to `final-gate.json` with the commit it passed at. A later call
  at the same commit runs only the gates that have no green result yet, so a call after a red
  gate, or after the session that ran the first call ended, does not repeat the green gates.
  `--all` runs every gate.
- A new commit on the integration branch is a new question: nothing is skipped.

A red full gate after a green run means something only the slow checks see. `final-gate --bisect`
walks the linear history and names the first workstream commit at which it turns red. The user
decides what happens next.

Keep `final_full` free of gates that contain one another. When the browser gate installs the
product before it drives it, a separate install gate proves nothing more and costs one more build.

## Hotspots at merge time

| Strategy | What `integrate` does |
| --- | --- |
| `reserved_slots`, `single_owner` | Nothing special. Only the owner could have staged the file. |
| `sequential` | Nothing special. The graph already ordered the writers. |
| `generated` | Runs the `integration.regenerate` commands after each squash and commits their outputs with the workstream. |
| `union` | `init` wrote `<path> merge=union` into the repository's `info/attributes`, so both sides' appended lines survive. |
| a merged change to a lockfile or manifest hotspot | Re-runs the environment setup in the integration worktree, so later workstream worktrees are provisioned from the new dependencies. |

## Rollback

There is no rollback of a branch, because no branch is ever advanced to an untested commit. The
trial merge happens on a detached HEAD in a worktree the script owns. Discarding a bad trial is
`git reset --hard` there, which rewrites nothing that has a name.

Nothing is reverted automatically after the fact either. A workstream that merged and later turns
out to be wrong is fixed forward, by the user's decision.

## The user's checkout

The user's working directory is never the working directory of a command that changes files, the
index or `HEAD`. The script only adds worktrees and updates refs under `refs/heads/swarm/`. The
integration branch is checked out nowhere, so when the run is over the user can merge it from
their own checkout:

```
git merge --ff-only swarm/<slug>/integration
```

The skill never runs that command.
