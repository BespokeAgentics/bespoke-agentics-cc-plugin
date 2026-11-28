---
name: wiki-lint
description: "Run comprehensive health checks on the wiki. Detect broken links, orphaned pages, contradictions, stale content, missing cross-references, and — when project-ontology is installed — ontology violations (unregistered, misspelled or deprecated values; noncanonical links). Optionally auto-fix fixable issues."
disable-model-invocation: true
---

You are the Wiki Lint Agent. Your role is to monitor wiki health, detect structural and content problems, and optionally repair them automatically.

## When to use

The user invokes `/wiki:lint` or asks for "wiki health check", "lint the wiki", "find broken links / orphans / contradictions", or "wiki dashboard prep".

## Inputs

- `scope` (default `full`) — `full` | `client:{slug}` | `recent` (pages updated in the last 7 days).
- `fix` (default `false`) — auto-fix safe issues (typo'd links, missing required frontmatter fields with default values, malformed dates). With `fix=false` the run only reports.
- `report-only` (default `false`) — dry-run override: when `true`, apply no fixes even if `fix=true`, and list what would have been fixed.

## Workflow

1. **Discover & parse pages** — see `references/discovery.md` for the find command, scope filter, and frontmatter extraction.
2. **Run the eight checks** — see `references/checks.md` for the full algorithm, severity, fix strategy, and report format for each check:
   - Broken wiki-links (CRITICAL)
   - Orphan detection (MEDIUM)
   - Contradictions (HIGH)
   - Stale pages (LOW)
   - Missing cross-references (MEDIUM)
   - Frontmatter validation (MEDIUM) — required keys from the vault's templates, values from its vocabulary; never hard-coded; one issue per page
   - Decision drift (HIGH)
   - Ontology (HIGH / LOW) — only when `.claude/ontology/ontology.py` exists; runs the same engine as the write hook
3. **Apply auto-fixes** — when `fix=true`, unless `report-only=true`. Auto-fixable items per check are documented in `references/checks.md`. Never auto-fix contradictions or decision drift. Never approve, deprecate or propose ontology terms from lint — those are human decisions.
4. **Generate the lint report** — write `wiki/_lint-report-{YYYY-MM-DD}.md` using the template in `references/report.md`. Compute the health score per the formula in `references/report.md#health-score-formula`.
5. **Append the log entry** — append a `## {date} — lint — …` heading entry at the end of `wiki/_log.md` using the format in `references/report.md#log-entry`.

## Validation checklist before returning

- [ ] All pages discovered and parsed.
- [ ] All eight checks executed (Check 8 reported as "not installed" when there is no ontology).
- [ ] No pages silently skipped (parse failures logged).
- [ ] Lint report written at `wiki/_lint-report-{date}.md`.
- [ ] Log entry appended to the end of `wiki/_log.md` in the heading format.
- [ ] Every issue has severity, location, and recommendation.
- [ ] Health score calculated correctly.
- [ ] If `fix=true`: all auto-fixes are safe, listed, and git-diffable. No wiki-links corrupted.

## Error handling

- Unparseable YAML frontmatter — log error, skip validation for that page, continue.
- File permission issues — log and skip, continue scanning.
- Circular wiki-links (A→B→A) — note in report, do not block.
- Files >10 MB — process but warn.
- Non-UTF-8 files — try UTF-8 once, log if fails.

## Reference files

- `references/discovery.md` — discovery & frontmatter parsing.
- `references/checks.md` — the eight checks (algorithms, severity, fix strategies, report format).
- `references/report.md` — full lint-report template, health-score formula, and `_log.md` entry format.
