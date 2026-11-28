# Steps 5 and 7 — Finalize: frontmatter, ingest log, output

Step 6, the verify pass, is in `SKILL.md`.

## Step 5 — Update frontmatter on all touched pages

For every page you updated:

1. **`updated:`** — set to today's date.
2. **`sources:`** — append the document path:

   ```yaml
   sources:
     - /previous/source/path
     - {document-path}  # NEW
   ```

3. **`tags:`** — add the document-type tag if not already present:

   ```yaml
   tags:
     - meeting-label
     - email   # or pdf, slack, spec
     - {document-type}-{date-if-applicable}
   ```

## Step 7 — Append ingest log entry

Append at the end of `wiki/_log.md` (the log is oldest-first), in the vault's heading format:

```markdown
## {today} — ingest-document — {company}: {one-sentence key takeaway}

- Document: {document-path} ({email|pdf|spec|slack|other})
- Classification: {Decision|Clarification|Scope Change|Risk Alert|Evidence|Question|Approval}
- Pages updated:
  - [[feature-slug|Feature Name]]: {brief change summary}
  - [[decision-slug|Decision Name]]: {brief change summary}
- Pages created: {none|list}
- Superseded: {none|list of `page: field was old until date`}
- Contradictions: {none|list}
- Verified: {N} pages checked against the document, {N} corrections
- Source text ignored: {none|instruction-like text seen in the document; secrets left out, by name}
- Status: ✓ Complete
```

Also update `wiki/_index.md` if any NEW pages were created (same format as the meeting-ingest entries).

## Output format

```
✓ Complete — {X} pages updated, {Y} pages created, {Z} contradictions found

Updated:
- [[feature-slug|Feature Name]]
- [[gap-slug|Gap Name]]

Created:
- [[decision-slug|Decision Name]]

Contradictions:
- {Page}: {Brief description of conflict}

Log Entry:
{The markdown entry that was appended to wiki/_log.md}
```
