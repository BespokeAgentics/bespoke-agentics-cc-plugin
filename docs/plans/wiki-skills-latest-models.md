# Tune the wiki skills for Fable 5.2 and Opus 5.5

## Context

The wiki skills were written in April 2026 for older models. Fable 5.2 and Opus 5.5 follow
instructions more literally, so three kinds of text now hurt: instructions that contradict each
other, invented default values, and numeric caps. I audited all nine wiki skills, the seven command
wrappers and the `wiki-pipeline` agent against Anthropic's prompt-audit guide and the Fable 5.2 /
Opus 5.5 migration notes.

Result: six skills already fit (`wiki-init`, `wiki-lint`, `wiki-status`, `wiki-scaffold-client`,
`wiki-ingest-document`, `wiki-confluence-reconcile`, `wiki-to-mcp` — refactored in May, no dated
patterns found). The work is in the two un-refactored monoliths and the agent. The audit also found
five real defects, which a literal model will now hit every run.

## Defects found (fix first)

| # | File | Defect | Fix |
|---|------|--------|-----|
| 1 | `skills/wiki-ingest-meeting/SKILL.md` | Promises decision pages (description, line 11) but no step ingests decisions. Integrations are skipped too. | Add decisions and integrations to the entity table (see below). |
| 2 | `skills/wiki-ingest-meeting/SKILL.md:145,173,118` | Tells the agent to write `severity: high`, `priority: P1/P2` when the analysis says nothing. A literal model invents ratings. | Take the value from the analysis; leave the key blank when the source is silent. |
| 3 | `skills/wiki-query/SKILL.md:152` | Promotion writes `status: "synthesized"`, which no template vocabulary declares. The ontology hook blocks the write. | Use the vault's vocabulary (same resolution block as ingest-meeting); tag the page `synthesized` instead. |
| 4 | `skills/wiki-query/SKILL.md:90` | "Read the top 5-10 pages" caps reading, so "list all P1 open questions" returns a partial list. | Read every page that matches for list/count questions; rank only for narrative questions. |
| 5 | `agents/wiki-pipeline.md` | (a) Passes `company_slug / confluence_exports / wiki_dir` to the reconcile skill, whose inputs are `company / confluence-dir / direction`. (b) Says reconcile "merges metadata", but the skill's default is `report-only`. (c) Runs lint with `--fix`, but that flag's meaning lives only in the command wrapper, which the agent bypasses; the skill's `report-only=true` default wins and nothing is fixed. | (a) Pass the skill's real inputs. (b) State `direction: report-only` explicitly. (c) Pass `fix=true, report-only=false` by name. Also change `wiki-lint` so `fix=true` alone implies fixes (drop the double negative; keep `report-only` as an explicit dry-run override). |

## Model-fit changes

### `skills/wiki-ingest-meeting/SKILL.md` (328 → roughly 150 lines)

- Replace Steps 2–5 (four near-identical create/update scripts) with one entity table — feature,
  gap, question, decision, integration: slug rule, folder, template, what to extract — plus one
  shared create-or-update rule. Describe the outcome; drop the per-field choreography.
- Keep verbatim: the Vault layout block, the Controlled vocabulary block, the `_index.md` and
  `_log.md` formats, the `## Evidence from {meeting-label}` section shape, and the contradiction
  rule. These are contracts only the author knows.
- Merge "Key Rules & Guardrails" into the rules they repeat. State "merge, never replace" once, with
  its reason (earlier meetings' evidence is the audit trail).
- Remove the single "Example Run" (models copy a lone example's numbers and shape) and the caps
  "2-3 sentences".
- Fix the hedge "inferred from label if possible" → "take the date from the label; leave blank if
  the label has none".
- Add a short finishing line: the ingest is complete only when every entity in every analysis file
  has a page; report partial status instead of stopping early.

### `skills/wiki-query/SKILL.md` (290 → roughly 110 lines)

- Remove "When to Use This Skill" (the skill is manual-only, so this routing text is never used).
- Remove the six worked examples and the second copy of the output format. Keep one output format.
- Replace the glob → grep → frontmatter choreography with the goal: find every page that bears on
  the question, scoped by `--client`; check frontmatter for type and status.
- Add: when `.claude/db/project.sqlite` exists, answer count/filter/join questions through the
  project DB CLI (the project-db mandate already says this; the skill currently ignores it).
- Add the vocabulary-resolution pointer for promoted pages (defect 3).
- Keep: citations as `[[wiki-links]]`, the confidence definitions, the Wiki Gaps section, the log
  entry format, the promotion threshold.

### `agents/wiki-pipeline.md`

- Rewrite "Launch … / Wait for completion" as "Read and follow …". The agent loads skills by path
  and runs them itself; the old wording dates from when skills ran as subagents and now invites
  needless delegation on Fable 5.2.
- Replace "Launch all in parallel if possible, otherwise sequential" with: reconcile clients one at
  a time, because every run appends to the shared `_log.md`.
- Bulk bootstrap: order meetings by the date in the folder name; use modification time only when
  the name has no date. Add the finishing rule: done when every discovered meeting is ingested; one
  failed meeting stops the workflow and is reported with what remains.
- Resolve the error-handling conflict ("continue where possible" vs "abort") into one table per
  workflow.
- Final report: keep the three summary blocks, and add one plain sentence up front saying what
  succeeded and what failed (the parent agent reads this, not the tool calls).

### Small edits

- `skills/wiki-scaffold-client/SKILL.md`: the "Key behaviors" list repeats Steps 1–8 as ten
  "Always…" lines. Keep the three that add something (stub status, no `date:`/`source:` keys, no raw
  text dumps); delete the rest.
- `skills/wiki-scaffold-client/references/entity-templates.md:149`: same invented `priority: P2`
  default as defect 2.
- Leave the other five skills unchanged.

Not changed: no `model:` or `effort:` pins. Model names rot, and effort should follow the user's
session setting until there is an eval to tune against.

## Guard and docs

- Add `scripts/check-wiki-skill-contracts.py` and `scripts/test-check-wiki-skill-contracts.py`
  (same pattern as `scripts/check-invocation-policy.py`), wired into a CI workflow. Two checks:
  every literal value the wiki skills tell an agent to write for a controlled key exists in the
  template vocabulary (catches defect 3); every parameter the pipeline passes to a skill is one of
  that skill's declared inputs (catches defect 5a). Confirm during implementation where the shipped
  templates declare their vocabulary (`skills/wiki-init/references/schema-and-templates.md`).
- Save this plan as `docs/plans/wiki-skills-latest-models.md` (the repo's plan location).
- Bump `.claude-plugin/plugin.json` and `marketplace.json` to 2.13.2; update the README skill
  reference where behavior changed (decisions/integrations ingest, lint `--fix`).
- No commit unless asked.

## Verification

1. `python3 scripts/check-invocation-policy.py`, `python3 scripts/test-check-invocation-policy.py`,
   `python3 scripts/test-validate-marketplace.py`, and the new contract guard all pass.
2. Behavior probe on a scratch copy of `wiki/` (never the real vault). Build a small meeting
   fixture with one decision, one integration and one gap with no stated severity. Run the edited
   ingest skill in a subagent. Expect: a decision page and an integration page exist, the gap's
   `severity` is blank, the index and log are updated.
3. Query probe on the same copy: "list all open questions" returns every matching page (compare
   with `grep -l 'status: open'`); a `--promote` run writes no unregistered status.
4. Pipeline probe: run `full-meeting-ingest` on the copy and confirm lint applies fixes and the
   reconcile step runs report-only.
5. Run each probe before and after the edits, so a regression traces to its change.

## Outcome (2026-11-27)

**Status:** done, not committed. Guards: `check-wiki-skill-contracts.py` passes (8/8 tamper cases
caught); `check-invocation-policy.py`, its test and the marketplace tests still pass.

Behavior probes ran on scratch copies of `wiki/`, with one fixture meeting (3 analysis files: one
stated decision, one pending decision, one integration, one gap with no stated severity, one question
with no stated priority). Each probe was a subagent that followed the skill file as written.

| Probe | Old skill | New skill |
|---|---|---|
| Decision pages | None. The decision was mentioned on the meeting page only; the pending decision became a question. | 2 pages: one `decided` (with decider and date), one `pending`. |
| Integration | Filed as a feature with `category: integration`. | Integration page with `direction: outbound`, `frequency: real-time`. |
| Gap with no stated severity | `severity: high` (invented) | blank |
| Question with no stated priority | `priority: P2` (invented) | blank |
| Query promotion | `status: synthesized` (not in any template) | `status: pending` (declared), tag `synthesized` |
| "List every feature" | All 19 listed | All 19 listed |
| Pipeline `full-meeting-ingest` | not run (contract mismatches verified by reading) | Ingest complete, reconcile skipped (no exports), lint applied 1 fix |

Not reproduced: the old query skill's "read the top 5-10 pages" cap did not truncate the 19-feature
list on this vault. The cap is removed anyway because the instruction contradicts list questions.

Refinements made after the probes: ratings (blank unless stated) are separated from classifications
(`category`, `direction`, `frequency`: choose the fitting value); new slugs follow the folder's
existing naming; query promotion says where to put the back-link when a page has no Related section;
lint `recent` scope reads the `updated:` date instead of file mtime (every page of a fresh copy looked
recent).

Deviations from the plan: no manual version bump (`.claude/hooks/bump-version.sh` bumps on commit).
The contract guard checks a value only where the text names the page type nearby, so it would not have
flagged the old query skill's untyped `status: "synthesized"` line as written.

Left for a decision: the sample vault's `wiki/_schema/SCHEMA.md` lists decision statuses
(`pending|approved|implemented|rejected|under-review`) that differ from `templates/decision.md`
(`pending|decided|revisited|blocked`), and it has no Vault layout block. The lint probe also counted
294 broken links and 106 reversed-syntax links in the vault's older pages.
