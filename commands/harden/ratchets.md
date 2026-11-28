---
name: "harden:ratchets"
description: "Turn architectural rules into CI ratchets whose violation count can only stay flat or go down: non-owner state writes, non-atomic JSON spreads, cross-layer imports, an `any` baseline, hand-copied enums. Installs a zero-dependency runner and a committed baseline, and proves each rule fires on a planted violation."
argument-hint: "[rules] [--mode plan|implement|full] [--out <dir>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `arch-ratchets` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/arch-ratchets/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Architecture Ratchets

Follow the `arch-ratchets` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
[rules] [--mode plan|implement|full] [--out <dir>]
```

## Process

The skill will:

1. Pick only rules whose invariant already exists in the repo
2. Write each rule and read every current match to remove false positives
3. Prove each rule fails on a planted violation
4. Install the runner, the config and the committed baseline
5. Add the `check --strict` step to CI, with your approval

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
