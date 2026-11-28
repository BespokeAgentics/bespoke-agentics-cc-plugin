---
name: "harden:review"
description: "Run a cold, independent, read-only adversarial review of a diff. Fresh reviewer subagents that never saw the author's reasoning each try to break the change through one lens: concurrency, external boundaries, UI stuck states, formal-spec honesty, restraint. Every finding needs a concrete failing scenario and is confirmed or refuted against the code before it is reported."
argument-hint: "[range] [--lenses 1,2,3,4,5] [--out <dir>]"
allowed-tools: Agent, Bash, Read, Write, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `cold-review` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/cold-review/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

# Cold Review

Follow the `cold-review` skill (loaded as described above) and forward `$ARGUMENTS`.

## Arguments

```
[range] [--lenses 1,2,3,4,5] [--out <dir>]
```

## Process

The skill will:

1. Resolve the diff range and pick the lenses that apply
2. Write briefs that carry the diff command and a lens, and no author reasoning
3. Launch one `cold-reviewer` subagent per lens, in parallel
4. Confirm, refute or mark unverified every finding
5. Write the report with a verdict and what was examined

It follows the hardening contract in `${CLAUDE_PLUGIN_ROOT}/skills/hardening-waves/references/contract.md`:
live code first, evidence before change, a three-bucket decision log, and exact verification
reports.
