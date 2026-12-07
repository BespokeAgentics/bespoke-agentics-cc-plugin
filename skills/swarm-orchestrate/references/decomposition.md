# Decomposition playbook

For the planner. Parallelism is rarely found in a plan as written; it is made. A plan that says
"add billing" has one workstream until someone freezes the types that three agents can then build
against. This playbook is the set of moves that make it, and the checks that tell real parallelism
from the kind that collapses at the first merge.

## Contents

- [What a workstream is](#what-a-workstream-is)
- [Moves that create parallelism](#moves-that-create-parallelism)
- [Shared files](#shared-files)
- [Sizing a workstream](#sizing-a-workstream)
- [Reading the prediction](#reading-the-prediction)
- [When not to parallelise](#when-not-to-parallelise)
- [Where plans look parallel and are not](#where-plans-look-parallel-and-are-not)

## What a workstream is

One agent context and one unit that can be merged alone. Two tests decide whether a cut is right:

1. **Independently green.** With only its declared dependencies merged, the workstream's gates
   pass on the integration branch. If it needs a sibling to compile, the sibling is a dependency,
   or the shared part belongs in a contract.
2. **Disjoint write surface.** No file it changes is changed by a workstream that can run at the
   same time.

## Moves that create parallelism

Apply them in this order. The first two do most of the work.

1. **Freeze the seams first.** A `contract` workstream lands the shared types, function
   signatures, schemas, fixtures and a contract test before any consumer starts. Each stub lives
   in the file its eventual implementer owns, so no later swap from stub to real file is needed.
   Declare each seam under `contracts` with the artifact path and the symbols.
2. **Invert the dependency.** Replace "B depends on A's implementation" with "A and B both depend
   on the contract". B then starts when the contract merges, not when A does. This is the main
   move for shortening the critical path.
3. **Fetch dependencies once.** One level-0 `deps` workstream adds every new package and owns the
   manifest and the lockfile. No other workstream installs anything.
4. **Lay a skeleton.** A level-0 workstream creates the empty modules and directories, so later
   workstreams own paths that exist.
5. **Slice by write surface.** Count the shared files under a vertical cut (one workstream per
   feature, through all layers) and under a horizontal cut (one per layer). Take the cut with
   fewer shared files, and record the count of both in your notes.
6. **Expand, migrate, contract.** For a symbol used in many files: add the new one beside the old,
   migrate callers in lanes partitioned by directory, delete the old one last.
7. **Put the test at the seam.** A `done_when` that names a contract test lets the provider and
   the consumers build against it at the same time.
8. **Split the critical path.** After the first simulation, split the heaviest workstream on the
   critical path by directory or by slice.

Use a feature flag only when the project already has a flag system. Introducing one is a
behaviour change the plan did not ask for.

## Shared files

Every file that more than one workstream needs is a hotspot with a declared strategy. Prefer them
in this order:

| Strategy | Use it when | Cost |
| --- | --- | --- |
| `reserved_slots` | Entries can be known up front: routes, exports, i18n keys, migration numbers. The contract workstream pre-adds each one, pointing at a stub. | The registry is touched once, early. |
| `single_owner` | Entries cannot be known up front. A final `integration` workstream wires in what the others deliver in their own directories. | One more workstream at the end of the graph. |
| `sequential` | A file genuinely must be edited by several workstreams. They are ordered in the graph. | Those workstreams cannot overlap. |
| `generated` | Codegen output, snapshots, a lockfile nobody edits by hand. `integration.regenerate` rebuilds it after each merge batch. | A regenerate command per batch. |
| `union` | A line-append file where order does not matter (a changelog fragment list). | None, if the lines really are independent. |

Turning a registry into per-feature files or auto-discovery removes the hotspot altogether, but it
changes how the project works. Never apply it. Mention it in `open_questions` if it would unlock a
much better plan.

## Sizing a workstream

| Size | Roughly |
| --- | --- |
| `S` | up to 3 files in one module. A new function or type that only this module's own tests call still counts as `S` |
| `M` | 4 to 10 files, or a new interface that other workstreams build against, with its tests |
| `L` | 11 to 20 files, or a slice through several layers |

- **Too big** (split it): more than 20 owned existing files, more than 2 top-level areas, more
  than 6 `done_when` items, more than one hard gate, or a brief over the context budget.
- **Too small** (merge it into the neighbour that shares its write surface): its build time is
  below its fixed overhead of setup, gates, validation and merge. Exempt: `contract`, `deps` and
  `integration` workstreams, which exist to unblock others.

Size is your judgment; minutes are the script's. Do not write a number of minutes anywhere.

## Reading the prediction

`plan check --fill` prints the chosen swarm size, the predicted wall-clock, the speedup against
one agent, and one bottleneck. Each bottleneck has a move:

| Bottleneck | Move |
| --- | --- |
| `critical_path` | Invert the heaviest edge on the path to a contract dependency. Split any `L` on the path. |
| `exclusive:<id>` | Give each worktree its own instance through `env_overrides`, or put all the work on that resource into one workstream. |
| `merge_queue` | Merge the workstreams flagged `W-TINY`. Move heavy checks from `post_merge_fast` to `final_full`. |
| `width` | Reserve slots in the hotspot that holds lanes together. Partition a sweep by directory. |
| `overhead` | Merge small workstreams. |

Re-cut while the prediction improves. Stop when two re-cuts in a row each gain under 10%, or as
soon as `wall_p50` equals `lower_bound_p50` in the checker's output: the run is then as short as
the longest chain allows, and no cut can beat it unless it shortens that chain.

## When not to parallelise

A refusal is a correct result. Set the verdict and say why.

| Situation | Verdict |
| --- | --- |
| Best predicted speedup under 1.3, or fewer than 3 workstreams survive | `sequential` |
| A hotspot most tasks touch has no workable strategy | `sequential` |
| Gates need one shared resource and no per-worktree alternative exists | `sequential`, naming the resource |
| The interface is itself the open question | one sequential spike workstream, then a re-plan; say so in `open_questions` |
| The work is discovery: the root cause is unknown | `blocked` |
| No gate can be run | `blocked` |

## Where plans look parallel and are not

Check your draft against each before you return it. Most frequent first.

1. **A shared file the plan never names.** A route registry, a barrel, the lockfile, a generated
   client. Search for who imports each owned file and what a new feature has to register with.
2. **Green only with a sibling.** A workstream compiles only once another has merged. Add the
   dependency or move the shared part to a contract.
3. **An interface nobody froze.** Two agents invent the same type differently. Any symbol that
   crosses a workstream boundary goes through a contract.
4. **A wide graph with one long chain, or everything queuing to merge.** The simulation's
   bottleneck shows it.
5. **A shared runtime resource.** One database, a fixed port, a cache directory, global fixtures.
   Declare it and list it in `exclusive`.
6. **Generated and snapshot files.** They belong to `@integration`, never to a feature workstream.
7. **A local edit with non-local effects.** A rename used in forty files, a formatter that touches
   files outside the surface, an install that rewrites the lockfile.
8. **An `S` that is really an `L`.** Count the files and their sizes.
9. **Glue nobody owns.** Every lane is green and the feature does not work. Add an `integration`
   workstream whose `done_when` is the end-to-end check. When the plan puts the glue out of scope,
   an integration workstream would own nothing: accept `W-NO-INTEGRATION`, make sure `final_full`
   runs the whole suite, and say so in your notes.
10. **Ordering by convention.** Migration numbers and timestamps. One owner, or a `sequential` hotspot.
11. **A test that counts what a placeholder does.** A contract lane lands placeholder screens or
    stub routes, and another lane tests the whole app against them: how many requests a page
    sends, which root id is drawn, which text. The lane that replaces the placeholder then turns a
    merged lane's test red and may not edit it. Have such tests assert what stays true for the
    real thing, or give the replacing lane that test file with an order after its owner.
12. **A contract the schema cannot hold.** The API contract says a thing exists before a step, the
    migration lane's table has no place for it, and both lanes are green alone. For each state the
    contract names, name the column or file that holds it.
13. **Text fixed word for word that a project rule rejects.** A sentence, a name or a message
    written into a `done_when` must pass the project's own wording, lint and naming tests. Check
    it against them when you write it, or state the constraint and let the builder word it.
14. **A lane under a gate larger than its change.** A lane that changes documents only does not
    need the full test suite four times. Give each lane the smallest gate that can catch its
    mistakes: a documents gate, a gate for one side of the product, the full gate where the change
    crosses sides.
15. **A check with no end.** "No crafted input can exhaust memory" for a third-party parser has no
    finite proof: each validator round finds one more input and the attempts run out. Bound it by
    construction (refuse the format, a process with a memory limit) or record it as a risk the
    user accepts, and write the `done_when` for that.
