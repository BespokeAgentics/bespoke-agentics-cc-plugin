---
name: "harden:formal"
description: "Add machine-checked invariants wired to production code: TLA+ specs for concurrency and recovery interleavings (every spec has a _Buggy config that must fail), Lean 4 `decide` proofs over tables exported from production source with a drift check, and property and chaos tests for the implementation. Ships a TLC runner, a model-sync check and templates run against the real tools."
argument-hint: "'<target>' [--method tla|lean|property|chaos|auto] [--mode plan|implement|full] [--out <dir>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `formal-verify` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/formal-verify/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Formal Verify

Follow the `formal-verify` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
'<target>' [--method tla|lean|property|chaos|auto] [--mode plan|implement|full] [--out <dir>]
```

## Process

The skill will:

1. Pick the method from the kind of risk, or decline when none pays off
2. Scope it: the bug class, the production files, lock granularity, the properties
3. Build the spec, the exported table and theorems, or the property and chaos tests
4. Show each artifact fails on a real defect, so it is not vacuous
5. Wire TLC, Lean, model-sync and tables-check into CI, with your approval

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
