---
name: "wiki:init"
description: "Initialize a project wiki that is the source of truth for plans, decisions, implementation work and documentation — scans the repo, interviews the user, creates the vault, and installs a wiki-first block in AGENTS.md."
argument-hint: "[--wiki-dir <path>]"
allowed-tools: Agent, AskUserQuestion, Bash, Read, Write, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `wiki-init` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/wiki-init/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

Follow the `wiki-init` skill (loaded as described above) with the user's arguments:

```
$ARGUMENTS
```

The skill parses `[--wiki-dir <path>]` (default `./wiki`), scans the repo for context, runs the interview (project-implementation profile by default; client-engagement as an option), writes the vault (schema, shipped page templates, index, log, seeded pages), and installs the wiki-first block in `AGENTS.md` after showing it to the user.

See `skills/wiki-init/SKILL.md` for the profiles, interview, vault layout and the `AGENTS.md` block.
