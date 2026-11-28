---
name: "harden:primitives"
description: "Collapse duplicated logic into one clean shared primitive and put every enum, error code, constant and API contract in one generated source of truth. Applies the Deletion Test to every abstraction and wrapper. Each batch is a closed loop: build, migrate all callers, delete the old path."
argument-hint: "'<target>' [--mode plan|implement|full] [--out <dir>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `shared-primitives` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/shared-primitives/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Shared Primitives

Follow the `shared-primitives` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
'<target>' [--mode plan|implement|full] [--out <dir>]
```

## Process

The skill will:

1. Compare the copies and classify each difference as accidental or essential
2. Apply the Deletion Test and the stop conditions before building anything
3. Design a small, typed, stateless primitive and confirm it with you
4. Generate downstream enums and types from one canonical source, with a drift check
5. Migrate all callers, delete the old code, and report net lines

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
