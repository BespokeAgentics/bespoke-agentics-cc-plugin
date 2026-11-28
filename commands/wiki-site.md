---
name: "wiki:site"
description: "Build a browsable, read-only HTML site from the wiki — overview dashboard, navigation, search, link graph — in one self-contained file that needs no Obsidian."
argument-hint: '[--client <slug>] [--out <dir>] [--title <text>] [--open] [--serve [port]]'
allowed-tools: Bash, Read, Edit, Glob, Grep
disable-model-invocation: true
---

> **How this command loads its skill.** `wiki-site` is manual-only (`disable-model-invocation: true`), so do not call it through the Skill tool. Read `${CLAUDE_PLUGIN_ROOT}/skills/wiki-site/SKILL.md` and follow it. Paths inside a SKILL.md are relative to its own directory, and the arguments it expects are the ones given to this command.

Follow the `wiki-site` skill (loaded as described above) with the user's arguments:

```
$ARGUMENTS
```

Optional: `--client <slug>` to build for one client or project, `--out <dir>` (default `./wiki-site`), `--title`, `--open` to open the result in the browser, and `--serve [port]` to start a live local view instead of writing a file. Without arguments, build the whole wiki into `./wiki-site/index.html`.
