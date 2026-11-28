---
name: "harden:races"
description: "Find and fix concurrency races and lifecycle leaks. Backend: compare-and-swap, atomic SQL and JSONB updates, idempotency keys, single-flight, write-path-only locks, post-commit side effects. Frontend: generation tokens, disposal checks, cancelled timers, double-submit guards, and a sweep proving no state combination leaves a user stuck. Every fix names the interleaving and ships a test that reproduces it."
argument-hint: "'<target>' [--side backend|frontend|both] [--mode audit|implement|full] [--out <dir>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `race-hardening` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/race-hardening/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Race Hardening

Follow the `race-hardening` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
'<target>' [--side backend|frontend|both] [--mode audit|implement|full] [--out <dir>]
```

## Process

The skill will:

1. List every actor that can touch the same state at once
2. Audit against the `BE*` and `FE*` catalog, each finding with a numbered interleaving
3. Sweep every screen state for a stuck user
4. Reproduce each race in a failing test, then fix it at the root
5. Keep hot read paths lock-free and side effects post-commit

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
