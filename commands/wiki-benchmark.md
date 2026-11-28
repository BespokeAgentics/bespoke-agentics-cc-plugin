---
name: "wiki:benchmark"
description: "Measure whether the wiki pays for itself: a fixed question set answered from the wiki and from the raw sources, graded blind, with accuracy, tokens per answer and break-even."
argument-hint: "[--questions <file>] [--client <slug>] [--run <name>] [--rate <usd-per-mtok>] [--build-tokens <n>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `wiki-benchmark` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/wiki-benchmark/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

Follow the `wiki-benchmark` skill (loaded as described above) with the user's arguments:

```
$ARGUMENTS
```

All arguments are optional. Without `--questions`, the skill drafts a question set from the raw sources and asks the user to confirm it. It starts one agent per question per arm, so it states the count and waits for a go-ahead before spending tokens.
