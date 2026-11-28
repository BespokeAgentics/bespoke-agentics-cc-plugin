---
name: "harden:state"
description: "Give a state machine one owner and make illegal states unrepresentable: one owner module with the transition table for a persisted status, or a discriminated union with a pure total reducer for a client flow. Logic moves to a zero-I/O core. Pins behavior first, migrates every caller, deletes the old path."
argument-hint: "'<target>' [--mode plan|implement|full] [--out <dir>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `state-ownership` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/state-ownership/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# State Ownership

Follow the `state-ownership` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
'<target>' [--mode plan|implement|full] [--out <dir>]
```

## Process

The skill will:

1. Recover the real machine from the code: states, events, transitions, illegal combinations
2. Design the type, the table or reducer, the core and shell split, and the owner boundary
3. Confirm the design and every behavior delta with you
4. Pin with characterization tests, build, migrate all callers, delete the old path
5. Verify and recommend the ratchet and proof that lock it

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
