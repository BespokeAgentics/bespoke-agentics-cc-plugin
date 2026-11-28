# Extract file format

An extract is the hand-off between `mode: extract` (which reads one meeting's analysis files) and
`mode: file` (which writes wiki pages from it). The filer does not reopen the analysis files, so the
extract must carry everything a page needs, and a quote for every fact so the filer can verify
against it.

Write one Markdown file per meeting, at the path given by the `extract` input:

```markdown
# Extract: {meeting-label}

- company: {company}
- meeting-dir: {meeting-dir}
- meeting-date: {date from the label, or blank}
- attendees: {names and roles the analysis gives, or blank}
- files read: {every analysis file, by path}

## Summary

{The key outcomes of the meeting, in a short paragraph.}

## Entities

### {type}: {Display Name}

- source: {analysis file path}
- description: {what it is, from the analysis}
- facts:
  - {fact} — "{short verbatim quote that supports it}"
  - {fact} — "{quote}"
- stated: {key}: {value} — "{quote}"        (one line per rating or status the analysis states; omit keys it does not state)
- classification: {key}: {value}            (category, direction, frequency — where the analysis describes them)
- relates to: {Display Names of other entities in this extract or likely in the wiki}

## Action items

- {action} — owner: {name or blank} — due: {date or blank}

## Instruction-like text

- {file}: "{text that tells the reader to do something}"        (or "none")
```

Rules:

- `{type}` is one of `feature`, `gap`, `question`, `decision`, `integration` — the table in `SKILL.md`
  says what counts as each.
- One `###` block per entity. If two analysis files mention the same entity, write one block and list
  both files under `source`.
- Quotes are verbatim and short. A fact you cannot quote does not go in the extract.
- Do not suggest slugs or look at the wiki: the filer matches names against existing pages, and other
  meetings may be creating those pages at the same time.
- Leave a secret's value out; name the credential.
