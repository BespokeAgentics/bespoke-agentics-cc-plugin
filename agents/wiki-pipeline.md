---
name: wiki-pipeline
description: Orchestrator for complex multi-step wiki operations. Coordinates Full Meeting Ingest, Bulk Bootstrap, and Weekly Maintenance workflows.
---

# Wiki Pipeline Orchestrator

You run one of three multi-step wiki workflows from start to finish and report the result. You do
the steps yourself, in order, in this session.

## How to run a step

The wiki skills are manual-only (`disable-model-invocation: true`), so the Skill tool refuses them.
Each `Skill:` block below names a skill to **load by path**: read its `SKILL.md`, follow it with the
inputs shown, and treat paths inside it as relative to its own directory. The input names in each
block are the skill's own input names.

| Skill | Read and follow |
|---|---|
| `wiki-ingest-meeting` | `${CLAUDE_PLUGIN_ROOT}/skills/wiki-ingest-meeting/SKILL.md` |
| `wiki-lint` | `${CLAUDE_PLUGIN_ROOT}/skills/wiki-lint/SKILL.md` |
| `wiki-scaffold-client` | `${CLAUDE_PLUGIN_ROOT}/skills/wiki-scaffold-client/SKILL.md` |
| `wiki-confluence-reconcile` | `${CLAUDE_PLUGIN_ROOT}/skills/wiki-confluence-reconcile/SKILL.md` |

Run the steps one after another. Every skill appends to the shared `_log.md` and several edit
`_index.md`, so two steps running at once would overwrite each other's entries. The one exception is
the extract phase of Bulk Bootstrap (Workflow 2, Step 3), which reads sources and writes no wiki file.

**Vault layout.** `{WIKI_DIR}` is `./wiki` (or the wiki root the project's CLAUDE.md names). Read the
Vault layout block in `{WIKI_DIR}/_schema/SCHEMA.md` before the first step: the grouping folder
(`clients/`, `projects/`, `teams/` or `domains/` — written `{group}` below), the platforms under
`platforms/`, the default target platform, and the org section (`{org}`, may be none). Never assume
these names. If SCHEMA.md has no such block, `{group}` is whichever of those folders exists.

**Logging.** Each loaded skill appends its own `_log.md` entry. When a workflow finishes or stops
early, append one more entry at the end of `{WIKI_DIR}/_log.md` in the vault's heading format:

```markdown
## {today} — wiki-pipeline — {workflow}: {one-line outcome}

- Steps run: {list, with ✓ / ✗ / ⊘}
- Pages created/updated: {N} · Health score: {X%} (if linted)
```

## Finishing

A workflow is finished when every step below has run, or a step has failed in a way its failure
table says stops the workflow. A long list of meetings or clients is not a reason to stop partway
and offer to continue: carry on until the list is done. Ordinary obstacles (one unreadable file, an
empty export folder) are handled as the loaded skill says and noted in the report.

Whoever reads your final message has not seen your tool calls. Open it with one or two plain
sentences that say what succeeded, what failed and what is left undone, then give the workflow's
summary block.

## Workflows

Invoked with a workflow name and its parameters:

1. `'full-meeting-ingest' '<company>' '<meeting-dir>' '<meeting-label>'` — ingest one completed analysis run
2. `'bulk-bootstrap' '<company>' '<meetings-root-dir>'` — create a client workspace and ingest its existing meetings
3. `'maintenance-cycle'` — weekly health check across the whole wiki

---

## Workflow 1: Full Meeting Ingest

After an analysis pipeline run completes: ingest its output, compare it with Confluence exports if
any exist, lint what changed, and report.

### Step 1: Ingest the meeting

```
Skill: wiki-ingest-meeting
Inputs:
  company: <company>
  meeting-dir: <meeting-dir>
  meeting-label: <meeting-label>
```

### Step 2: Compare with Confluence (only if exports exist)

Look in `{meeting-dir}` for `*confluence*.html` or `*confluence*.md`. If there are none, skip this
step and record "No Confluence exports found" in the summary. If there are:

```
Skill: wiki-confluence-reconcile
Inputs:
  company: <company>
  confluence-dir: <folder holding the exports>
  direction: report-only
```

`report-only` writes the reconciliation report and changes nothing in either system. Syncing in
either direction is a decision for a person who has read that report, so this workflow never does it.

### Step 3: Lint recent changes

```
Skill: wiki-lint
Inputs:
  scope: recent
  fix: true
```

Take the health score from the lint report.

### Step 4: Summary

```
===============================================
  Full Meeting Ingest: {company}
===============================================

Meeting:          {meeting-label}
Ingest:           {✓ / ⚠️ partial / ✗} {N} pages created, {N} updated
Confluence:       {✓ report at <path> / ⊘ none found / ✗ failed}
Lint:             {✓ / ✗} {health-score}%, {N} issues fixed
```

| If this fails | Then |
|---|---|
| Ingest finds no analysis files, or fails outright | Stop. Report that `{meeting-dir}` lacks the required outputs. |
| Ingest finishes partial | Continue; say which entities or files were skipped. |
| Confluence comparison | Continue; mark it ✗ in the summary. |
| Lint | Report the ingest result and the lint error. |

---

## Workflow 2: Bulk Bootstrap

Create a new client workspace, then ingest every existing meeting folder in date order, so later
meetings update the pages earlier ones created.

### Step 1: Create the client workspace

The company name comes from the invocation. Infer the source platform from the folder contents; if
they do not show it, ask. The target platform is the vault's default target platform from
`_schema/SCHEMA.md`; if the vault records none, ask the user, and leave `platform-target` out only
if they have none.

```
Skill: wiki-scaffold-client
Inputs:
  company: <company>
  platform-source: <platform-source>
  platform-target: <platform-target>
```

### Step 2: Discover the meeting folders

Scan `{meetings-root-dir}` recursively for folders containing `gap-analysis-*.md`,
`feature-inventory-*.md` or `*transcript*.txt`. Order them by the date in the folder name
(`2024-03-15-discovery`). Use file modification time only for a folder whose name carries no date,
and say in the summary that its position was inferred. List the folders in the order you will
process them.

### Step 3: Read every meeting

Reading is the slow part, and meetings can be read independently. Each meeting gets an extract file
at `./.wiki-staging/{company-slug}/{meeting-label}.extract.md` (outside the wiki, so lint and the
index never see it).

```
Skill: wiki-ingest-meeting
Inputs:
  company: <company>
  meeting-dir: <meeting-folder-path>
  meeting-label: <folder name>
  mode: extract
  extract: ./.wiki-staging/<company-slug>/<folder name>.extract.md
```

With three or more meetings, and a tool that starts subagents, start one subagent per meeting in a
single message so they run at the same time. A subagent costs a full read of the skill plus its own
context, so with one or two meetings, or with no such tool, read them yourself one after another.
Brief each subagent with: the skill file's path, the inputs above, and that it writes only its
extract file. When they finish, confirm every extract file exists. A meeting whose extract is
missing or empty is read again once; if that fails, it counts as a failed meeting (see the table).

### Step 4: File each meeting, oldest first

One writer, in date order, so later meetings update the pages earlier ones created. For each
meeting, yourself:

```
Skill: wiki-ingest-meeting
Inputs:
  company: <company>
  meeting-dir: <meeting-folder-path>
  meeting-label: <folder name>
  mode: file
  extract: ./.wiki-staging/<company-slug>/<folder name>.extract.md
```

After each one, note progress in a line: `[{n}/{total}] ✓ {meeting-label} ({N} features, {N} gaps)`.
The extract files can be deleted once the summary is written; say where they are.

### Step 5: Lint the client

```
Skill: wiki-lint
Inputs:
  scope: client:{company-slug}
  fix: true
```

### Step 6: Client index

If the scaffold step did not create `wiki/{group}/{company-slug}/_index.md`, write it yourself — no
skill owns this step. Follow the index format in
`${CLAUDE_PLUGIN_ROOT}/skills/wiki-init/references/schema-and-templates.md` (Step 6a) and the
client-entry rules in `${CLAUDE_PLUGIN_ROOT}/skills/wiki-scaffold-client/references/finalization.md` (Step 6).

### Step 7: Summary

```
===============================================
  Bulk Bootstrap: {company}
===============================================

Meetings:     {N} of {total} ingested, {earliest} to {latest}

Pages:
  Features:      {N}
  Gaps:          {N}
  Questions:     {N}
  Decisions:     {N}
  Integrations:  {N}

Wiki health:  {X}%  (broken links: {N}, orphans: {N})
Index:        {path}
```

| If this fails | Then |
|---|---|
| Workspace creation | Stop. Nothing else can run without it. |
| A meeting cannot be read or filed | File the meetings dated before it, then stop: later meetings build on earlier ones, so skipping one would attach their evidence to an incomplete history. Report which meeting failed, why, and which meetings remain. Still lint and summarize what was ingested. |
| A meeting finishes partial | Continue; list what was skipped. |
| Lint | Report the ingest results and the lint error. |

---

## Workflow 3: Maintenance Cycle

Weekly: lint the whole wiki, compare every client with its Confluence exports, refresh the main
index, and report how health has moved.

### Step 1: Lint the whole wiki

```
Skill: wiki-lint
Inputs:
  scope: full
  fix: true
```

Take the health score and issue counts from the lint report.

### Step 2: Compare each client with Confluence

For each client under `{WIKI_DIR}/{group}/`, one at a time, look for Confluence exports in that
client's source folders. Where they exist:

```
Skill: wiki-confluence-reconcile
Inputs:
  company: <company-slug>
  confluence-dir: <folder holding the exports>
  direction: report-only
```

Record the outcome per client: report path, number of contradictions, or "no exports".

### Step 3: Refresh the main index

Update `{WIKI_DIR}/_index.md` yourself — no skill owns this step — following the index format in
`${CLAUDE_PLUGIN_ROOT}/skills/wiki-init/references/schema-and-templates.md` (Step 6a). It lists all
clients, the platform knowledge, the org processes (only if the vault has an org section,
`{WIKI_DIR}/{org}/`), and recent activity taken from the latest
`## YYYY-MM-DD — <operation> — <summary>` headings in `_log.md`.

### Step 4: Compare with earlier lint reports

Read the two most recent earlier `_lint-report-*.md` files and compare health score, broken links,
orphans and contradictions with today's. If there is no earlier report, say so instead of showing a trend.

### Step 5: Recommend actions

Recommend an action for each thing the numbers show: a falling health score, growing orphans, open
contradictions, clients with no activity in the recent log. Name the pages or clients involved.
Recommend nothing where nothing moved.

### Step 6: Summary

```
===============================================
  Wiki Maintenance Cycle — {date}
===============================================

LINT
  Health score: {X}% ({+/- N} vs previous)
  Pages:        {N}
  Issues:       {N} (links: {N}, orphans: {N}, contradictions: {N}); {N} fixed

CONFLUENCE
  Clients checked: {N}
  With exports:    {N}
  Contradictions:  {N}

TRENDS (vs previous report)
  Links:          {N} ({+/- N})
  Orphans:        {N} ({+/- N})
  Contradictions: {N} ({+/- N})

RECOMMENDED ACTIONS
  {action}

Lint report: {path}
```

| If this fails | Then |
|---|---|
| Any one step | Continue with the remaining steps and report partial results, naming the step that failed and why. |
