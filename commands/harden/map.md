---
name: "harden:map"
description: "Map a codebase's architectural entropy, read-only: what is live, every status column and its writers, duplicated flows and boolean ladders, backend concurrency hotspots, client stuck-UI hotspots, and test and CI bottlenecks. Writes ranked, file:line-cited targets to ./plans/hardening/architecture-map.md, each routed to the skill that fixes it."
argument-hint: "[path] [--depth quick|standard|deep] [--out <dir>]"
allowed-tools: Agent, Bash, Read, Write, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `entropy-map` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/entropy-map/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Entropy Map

Follow the `entropy-map` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
[path] [--depth quick|standard|deep] [--out <dir>]
```

## Process

The skill will:

1. Decide which subsystems are live, with evidence
2. List every persisted status column and every writer
3. Find duplicated flows and implicit state machines
4. Find backend concurrency and client lifecycle hotspots
5. Measure test and CI bottlenecks
6. Score and rank targets, and route each to a skill

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
