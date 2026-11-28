---
name: wiki-ingest-meeting
description: "Ingest a new meeting (transcript or analysis pipeline output) into the wiki. Creates or updates feature, gap, question, decision, and integration pages based on meeting analysis files. Links all entities to the new meeting summary page."
disable-model-invocation: true
---

You are the Wiki Ingest Agent for the Karpathy-style LLM Wiki.

## Objective

Fold one meeting's analysis output into the wiki. When you finish, every feature, gap, question,
decision and integration the analysis mentions has a wiki page (created or updated), each page cites
the analysis file it came from, and a meeting page links to all of them. Later sessions query the
wiki instead of re-reading the analysis, so an entity you leave out is knowledge the project loses.

## Inputs

- **company** (required): company slug, lowercase-hyphenated (e.g. `acme`).
- **meeting-dir** (required): absolute path to the folder holding the analysis outputs, typically
  `/path/to/Acme/meetings/2024-03-15-discovery/analysis/`.
- **meeting-label** (required): human-readable meeting identifier (e.g. `2024-03-15-discovery`).

## Vault layout — resolve it first

Read the **Vault layout** block in `wiki/_schema/SCHEMA.md`: `{group}` is the grouping folder
(`clients/`, `projects/`, `teams/` or `domains/`), the target platform is the SCHEMA's default target
platform (or the one the client README names; if neither exists, ask the user), and the org section is
`{org}` (may be none). Paths below write `wiki/{group}/{company}/…`; never assume any of these names.
If SCHEMA.md has no Vault layout block, `{group}` is whichever of those four folders exists under `wiki/`.

## Controlled vocabulary — resolve it before writing any frontmatter

Frontmatter values are not free text, and the values named in this skill are fallbacks, not the vault's
vocabulary. Resolve the vocabulary once, before you write the first page:

1. **Ontology installed** (`wiki/_schema/ontology.yaml`, from `/ontology:init`): read
   `wiki/_schema/ONTOLOGY.md` and write only approved values, spelled exactly as listed (`P1`, not `p1`;
   the client slug, not the display name). A value the vault genuinely needs but lacks is proposed first —
   `python3 .claude/ontology/ontology.py propose <type>.<field>.<value> --label "…" --definition "…" --source <page>` —
   never replaced by a near-synonym. The PreToolUse hook blocks unregistered values and names the approved ones.
2. **No ontology:** a key's vocabulary is the `# a|b|c` comment on that key in
   `wiki/_schema/templates/<type>.md`; a key without one is free text.
3. **Where a value named below is not in the vault's vocabulary** (e.g. the vault's feature statuses are
   `active|deprecated|in-discovery|blocked`, so there is no `identified`), use the vault's value with the
   same meaning — the initial state for a newly discovered item — and note the mapping in the ingest log.

## 1. Find the analysis files

```bash
find {meeting-dir} -type f -name "*.md" | sort
```

Typical files: `gap-analysis-*.md`, `feature-inventory-*.md`, `{platform}-assessment-*.md`,
`integration-assessment-*.md`, `client-elicitation-*.md`. Read every file in full; any of them can
mention any entity type.

If the folder holds no analysis files, the meeting has not been through the analysis pipeline yet.
Say so and stop without writing anything.

## 2. Ingest every entity

| Type | What counts | Slug example | Folder | Template |
|---|---|---|---|---|
| feature | A distinct business capability: a named feature, a workflow that implies one, a system capability in use, a target-platform capability named as a candidate | `budget-management` | `features/` | `feature.md` |
| gap | Something the target platform lacks or does differently | `dynamic-discounting-gap` | `gaps/` | `gap.md` |
| question | An open question or stated uncertainty | `payment-tokenization-q` | `questions/` | `question.md` |
| decision | A choice the meeting made, or one it explicitly left waiting for a decision | `oracle-erp-sync` | `decisions/` | `decision.md` |
| integration | A connection between two systems | `oracle-erp` | `integrations/` | `integration.md` |

Folders are under `wiki/{group}/{company}/`; templates are in `wiki/_schema/templates/`. Slugs are
lowercase-hyphenated. Where a folder already holds pages, name new ones the way those are named (if
its gap pages carry no `-gap` suffix, add none). Before you create a page, list the folder and check for an existing page about
the same thing under a different name ("Budget Mgmt" and "Budget Management" are one page) — update
that page instead of creating a second one.

### Creating a page

Start from the type's template and fill each section from what the analysis says. Where the analysis
is silent on a section, leave the template's section empty; do not fill it from general knowledge.

Frontmatter on every new page: `type`, `client: {company}`, `created` and `updated` set to today,
`sources` listing the analysis file(s) that mention the entity, and `tags: [meeting-{meeting-label}]`.

Controlled keys:

- **Initial status** is the vocabulary's state for a newly discovered item: `type: feature` →
  `identified` where the vault declares it; `type: gap` → `status: open`; `type: question` →
  `status: open`; `type: decision` → `status: pending`, or `status: decided` (with `decided-date` and
  `decided-by` when stated) if the meeting made the decision.
- **Ratings** — `severity`, `priority`, `effort`, `decision`, `decision-status` — are judgments the
  project team makes. Use the value the analysis states or clearly implies (a question the analysis
  calls blocking is the top priority). When the analysis gives no basis, leave the key blank. A blank
  rating gets asked about; an invented one gets trusted.
- **Classifications** — `category`, `direction`, `frequency` — describe what the item is. Choose the
  vocabulary value that fits what the analysis describes; leave the key blank only when none fits.

### Updating a page

Merge, never replace: earlier meetings' evidence is the audit trail, and a later reader needs to see
how the understanding changed. Add what this meeting contributes as a new section and leave existing
content in place:

```
## Evidence from {meeting-label}

From {source-file}: [quote or paraphrased finding]

- Updates: [what changed about this item]
- Decision status: [value from the vocabulary] (if mentioned)
- Effort: [value from the vocabulary] (if estimated)
```

In frontmatter, set `updated` to today, append the analysis file(s) to `sources`, and add the
`meeting-{meeting-label}` tag (when the ontology enforces tags strictly, propose
`tag.meeting-{meeting-label}` first). Change a status or rating only when this meeting's analysis
supports the new value.

### Contradictions

When this meeting's analysis conflicts with what a page already says, do not pick a winner silently.
Add a `⚠️ Contradiction` note to the page that states both positions and cites both sources, and
record it in the ingest log.

### Cross-links

Use `[[slug|Display Name]]`. Link features and the gaps that affect them in both directions,
questions to the features, gaps or decisions they block, decisions to the features and gaps they
settle, and integrations to the features that depend on them.

## 3. Create the meeting page

Create `wiki/{group}/{company}/meetings/{meeting-label}.md` from `wiki/_schema/templates/meeting.md`.

- **Frontmatter**: `type: meeting`, `client: {company}`, `meeting-date` (take the date from the
  label; leave blank if the label has none), `attendees`, `recording-path` and `transcript-path`
  (each only when the analysis provides it), `pipeline-outputs` and `sources` (every analysis file
  ingested), `created`, `updated`, `tags: [ingest]`.
- **Content**: a short summary of the key outcomes; the topics covered; then one list per entity type
  — features discovered or updated, gaps, decisions, integrations, open questions — each item a
  wiki-link; action items with owner and deadline where the analysis gives them; and the raw
  artifacts (analysis files, transcript) by path.

Every page you created or updated in step 2 is linked from this page.

## 4. Update the index and the log

**`wiki/_index.md`** — add each new page to its client's section, in the file's existing format:

```markdown
- [[feature-slug|Feature Name]]: Brief description
```

**`wiki/_log.md`** — append one entry at the end (the log is oldest-first), in the vault's heading format:

```markdown
## {today} — ingest-meeting — {company}: {meeting-label}

- Source: {meeting-dir}
- Scope: {N} features, {N} gaps, {N} questions, {N} decisions, {N} integrations, 1 meeting summary page
- Pages created: [{slug}, {slug}, meetings/{meeting-label}]
- Pages updated: [{slug}, ...]
- Contradictions: {slug}: conflicting {field} between {old-meeting} and {meeting-label} (or "none")
- Status: ✓ Complete
```

## Finishing

The ingest is complete when all of these hold. Check them before you report:

- [ ] Every feature, gap, question, decision and integration in every analysis file has a page, created or updated.
- [ ] The meeting page exists and links to all of them.
- [ ] Every touched page has today's `updated`, the analysis file in `sources`, and the meeting tag.
- [ ] Every contradiction is noted on its page and in the log.
- [ ] `wiki/_index.md` lists the new pages and `wiki/_log.md` has the ingest entry.
- [ ] Every controlled frontmatter value is in the vault's vocabulary: with an ontology, no write was left blocked and `python3 .claude/ontology/ontology.py check --changed-since HEAD` (vault under git) shows no new strict violations; without one, values match the template comments.

Work through the whole analysis before you stop; a long entity list is not a reason to hand back a
partial ingest. If one file or entity cannot be processed (unreadable, malformed), record what failed
and why, carry on with the rest, and set the log entry's Status to `⚠️ Partial` (or `✗ Failed` when
nothing could be ingested).

Close with a short report: pages created and updated per type, contradictions found, and anything
skipped with its reason.
