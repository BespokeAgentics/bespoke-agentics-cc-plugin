# Probes: harness behaviour this skill depends on

The design rests on a few behaviours of Claude Code that its documentation does not state. Each was
settled by an experiment, not by assumption. Results are from 2026-11-30, macOS arm64, Node 26.7,
in a session on Fable 5.2 with the worktrunk plugin installed. Run a probe again when a Claude Code
release changes worktrees, subagents or the Workflow tool.

| # | Question | Experiment | Result | What the skill does because of it |
| --- | --- | --- | --- | --- |
| P1 | Can a Workflow agent edit files under `<project>/.claude/worktrees/` without a permission prompt? | An agent used Write, then Edit, then `git status` on a file in a worktree created there with `git worktree add`. | Yes. No denial, no prompt. | Worktrees live under `.claude/worktrees/`. |
| P2 | Can a subagent switch its working directory into an existing worktree? | Two concurrent Workflow agents called `EnterWorktree({path})` for pre-created worktrees, then ran `pwd` twice and wrote a file by relative path. | No. `EnterWorktree` refused: "the current working directory … is the repository root, not an isolated worktree". Both agents stayed in the repository root, and **the relative-path file landed in the user's checkout**. | Briefs give absolute paths and `swarm.mjs exec`. `check` compares the user's checkout against a snapshot and reports an `escape`. An empty diff after a builder says "done" is its own failure kind. |
| P3 | Where does harness `isolation: "worktree"` put an agent? | One agent with that option reported its directory, branch and `git worktree list`. | A sibling directory of the project, on a throwaway branch named after the Workflow run. With the worktrunk hook installed it was **not** removed when the agent finished unchanged. The base commit could not be told apart from the remote default branch, because `HEAD` and `origin/main` were the same commit. | The script creates every worktree itself, at a path and from a base it chooses. Harness isolation is not used. |
| P4 | Does a low-tier agent copy a script's JSON back exactly? | Six agents on Haiku at low effort each ran a command printing a distinct 40-character hash. | 6 of 6 exact. | The courier runs on the cheapest tier. The script still re-checks everything on disk, so a miscopy cannot merge anything. |
| P5 | Does a long command survive inside an agent? | A courier ran a 540-second command with a 590-second timeout. | Returned normally after 9 minutes. | One `integrate` call has a 480-second budget. |
| P6 | Does a per-call model override take effect? | A Workflow agent launched with `model: "fable"`, `effort: "high"` reported the model its system prompt named. | `claude-fable-5-2`. The effort level is not visible to an agent. | The fallback launch (a `general-purpose` agent with the pin from `planner-pin`) reaches the pinned model. Whether the effort is honoured is not verified. |
| P7 | Does `budget.spent()` count tokens with no target set? | Read before and after the probe run. | A positive delta, with `budget.total` null. | The scheduler reports output tokens for the run. |

Documented, not probed (Claude Code sub-agents documentation, read the same day):

- Model precedence for a subagent: the per-call `model` parameter, then the agent file's `model`,
  then the `CLAUDE_CODE_SUBAGENT_MODEL` environment variable, then the session model. So
  `--planner` beats the pin, and the environment variable does not.
- `effort` is a supported agent frontmatter key (`low`, `medium`, `high`, `xhigh`, `max`).
- A plugin agent added after the plugin was installed is not registered until the plugin is
  updated. In that case the skill takes the fallback launch.

Plain git and filesystem behaviour is covered by unit tests, not probes: the `merge=union`
attribute applying inside a linked worktree, and copy-on-write cloning of a dependency directory.
