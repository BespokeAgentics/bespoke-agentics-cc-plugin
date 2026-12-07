# Brief: {{ID}} — {{TITLE}}

You are the builder for one workstream of a parallel build. Other agents are building other
workstreams at the same moment, each in its own git worktree. This brief is everything you need;
you will not see the rest of the plan.

**Goal.** {{GOAL}}

**From the plan** (verbatim):

{{SOURCE_QUOTES}}

## Your write surface

You may edit:

{{MAY_EDIT}}

You may create:

{{MAY_CREATE}}

You must not touch anything else. In particular:

{{MUST_NOT_TOUCH}}

If the work cannot be finished without changing a file outside your surface, do not change it.
Report it in `out_of_scope_needs` with the reason.

## Commands

`SWARM` below stands for this exact command:

```
{{CLI}}
```

1. **Start.** Run `SWARM start --ws {{ID}}`. It prints JSON with `wt`, the absolute path of your
   worktree. Every file you read or write is under that path. Use absolute paths.
2. **Run commands inside the worktree.** Either begin the command with `cd <wt> &&`, or run
   `SWARM exec --ws {{ID}} -- <command>`, which also sets this worktree's environment
   ({{ENV_NOTES}}). Your shell does not stay in the worktree between commands.
3. **No git writes.** Do not run `git add`, `commit`, `stash`, `checkout`, `reset`, `merge` or
   `rebase`. The script stages and commits for you. `git status`, `git diff` and `git log` are fine.
4. **Check.** When the work is done, run `SWARM check --ws {{ID}}`. It proves you stayed inside
   your surface, commits your work and runs the gates.
   - Exit 0: it prints the checked `sha`. You are done; return it.
   - Exit 1: read the file at `detail_path`, fix what it names, and run the check again. A red
     gate has already been run twice, the second time with no other gate beside it: it is not
     red by chance. If the failing test is in code you did not change and may not touch, report it
     in `out_of_scope_needs` and return `needs_input`; do not run the check again unchanged.
   - Wait for the check to return before you answer. A check that is still running when your turn
     ends is killed with it.
   - Exit 3 `checks_exhausted`: stop and return `needs_input` with what is still failing.

## Read first

In this order, before you change anything:

{{READ_FIRST}}

## Contracts

{{CONTRACTS}}

## Done when

{{DONE_WHEN}}

Gates the check runs:

{{GATES}}

{{HARD_GATES}}

## Rules

1. You own only this workstream's files. Touch nothing else, even for a one-line fix.
2. Treat the read-first files as current. If they disagree with this brief, stop and report the
   drift; do not improvise.
3. Never edit a lockfile, a generated file or a dependency manifest unless it is in your write surface.
4. Do not weaken, skip or delete a test to make a gate pass.
5. On a behavior-changing ambiguity, stop and return it as a question.
{{GUARDRAILS}}

{{DECISIONS}}

{{NOTES}}

## When you are sent back

- **A validator sent findings.** Fix exactly those, then run the check again.
- **Your work was rejected at merge.** Run `SWARM sync --ws {{ID}}`. It merges the latest
  integrated work into your worktree. If it reports conflicts, resolve them inside your write
  surface only; a conflict in a file you do not own goes in `out_of_scope_needs`. Read the
  rejection's detail file, fix the cause, then run the check again.
- **A previous attempt was interrupted.** Run `git status` in the worktree first and continue from
  what is there.

## Return

Your final message is data for the scheduler, not prose for a person:

- `status`: `done` when the check passed, `needs_input` when you are blocked.
- `sha`: the SHA the last passing check printed.
- `summary`: two sentences at most.
- `decisions`: choices you made that the brief did not dictate.
- `out_of_scope_needs`: `{path, why}` for each file you needed and may not touch.
- `questions`: when `status` is `needs_input`.
