---
name: "harden:test-speed"
description: "Cut test and CI wall-clock time and memory without weakening the tests: fake timers for real sleeps, duration-balanced sharding, caches, one lint or typecheck or build pass, no duplicate coverage, and table tests retired only when a proof fully supersedes them. Measured before and after."
argument-hint: "[path] [--mode audit|implement|full] [--out <dir>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `test-speed` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/test-speed/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Test Speed

Follow the `test-speed` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
[path] [--mode audit|implement|full] [--out <dir>]
```

## Process

The skill will:

1. Measure per-file durations, suite wall-clock and memory, and CI job timings
2. Audit against rules `TS1` to `TS9`
3. Confirm findings and policy choices with you
4. Implement smallest change first, keeping the suite green
5. Re-measure and compare the before and after test name lists

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
