---
name: "harden:run"
description: "Conduct a full architectural hardening run in an isolated git worktree: map the live system, rank the entropy, then close one verified wave at a time (pin behavior, build the owner or primitive or race fix, migrate all callers, delete the old path, add a proof and a ratchet, verify, cold adversarial review, fix, log). Finishes with a reviewable PR description. Never pushes, opens a PR or merges without your yes."
argument-hint: "['<scope or target IDs>'] [--budget <n>w|<n>h] [--resume] [--no-worktree] [--no-commit] [--out <dir>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `hardening-waves` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Hardening Waves

Follow the `hardening-waves` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
['<scope or target IDs>'] [--budget <n>w|<n>h] [--resume] [--no-worktree] [--no-commit] [--out <dir>]
```

## Process

The skill will:

1. Create a worktree and record a verification baseline
2. Load `entropy-map` if no current map exists
3. Plan waves and get one approval: targets, budget, pauses, high-risk handling
4. Run each wave through its ten steps, loading one specialist skill at a time
5. Run `cold-review` on every wave and fix every confirmed finding
6. Write `pr-description.md` and report closed, blocked and bucket 3 items

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
