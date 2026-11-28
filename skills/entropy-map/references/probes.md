# Search recipes for the entropy map

Starting points, not a complete scan. Adapt names to the repo's language and ORM. Each recipe
finds candidates. Read each hit before recording it, because a pattern match is not a finding.

## 1. Liveness

```bash
# Routes and jobs that are actually registered
rg -n "router\.(get|post|put|patch|delete)|app\.(get|post|use)|createFileRoute|export (async )?function (GET|POST|PUT|PATCH|DELETE)"
rg -n "cron|schedule\(|queue\.add|new Worker\(|defineJob|@Scheduled|celery|sidekiq"
# Flags and their defaults
rg -n -i "feature[_-]?flag|isEnabled\(|flags\.|FF_|launchdarkly|unleash|growthbook"
# What changed recently (live code moves)
git log --since="90 days ago" --name-only --format= | sort | uniq -c | sort -rn | head -40
```

A route file that nothing mounts is dark. A flag whose default is off in every environment file
is dark. Record which.

## 2. Status columns and writers

```bash
# Schema: status-like columns
rg -n -i "status|state|phase|stage|lifecycle" --glob "*.{sql,prisma}" --glob "**/schema*" --glob "**/migrations/**" --glob "**/models/**"
# Writers: assignments, ORM updates, raw SQL
rg -n "\.status\s*=[^=]|status:\s*['\"\`]|SET\s+status|set\(\s*\{[^}]*status|update\([^)]*status"
```

Then for each column, search its exact name and every enum value string. Bulk scripts, admin
tools, seeders and migrations count as writers. A write with no `WHERE status ...` condition and
no prior check is **unguarded**.

## 3. Duplication and boolean ladders

```bash
# Coupled flags
rg -n "is(Loading|Fetching|Pending|Submitting|Busy|Saving)\b" -c | sort -t: -k2 -rn | head -30
rg -n "useState<boolean>|useState\((true|false)\)|ref\((true|false)\)" -c | sort -t: -k2 -rn | head -30
# Repeated loader shapes: files with try/catch/finally around a fetch that also set a loading flag
rg -l "finally" | xargs rg -l "setLoading|loading\.value|isLoading" | head -40
```

Open the top files side by side. Copies count when the control flow matches, not when the text
matches. Note what differs between copies. That list becomes the primitive's parameters.

## 4. Backend hotspots

```bash
# Check-then-act: a read of status followed by a write in the same function
rg -n -U "(findUnique|findFirst|findOne|SELECT)[\s\S]{0,400}?(update|UPDATE)" --glob "!**/*.test.*"
# Read-spread-write on JSON columns
rg -n -U "(metadata|settings|data|payload|extra|attrs)\s*:\s*\{\s*\.\.\."
# Side effects that may run before commit
rg -n -U "(transaction|\$transaction|BEGIN)[\s\S]{0,800}?(sendEmail|publish|emit|enqueue|notify|track)\("
# Webhooks and retried endpoints without an idempotency key
rg -n -i "webhook|idempot"
# Unbounded queries
rg -n "findMany\(\s*\)|findAll\(\s*\)|SELECT \*" --glob "!**/*.test.*"
# Clock comparisons
rg -n "Date\.now\(\)|new Date\(\)|NOW\(\)|datetime\.now|utcnow" --glob "!**/*.test.*"
```

For every hit decide: can two requests, a retry, or a webhook and a worker reach this code for
the same row at the same time? If yes, write down the interleaving that breaks it.

## 5. Client hotspots

```bash
# Async in effects and watchers with no cancellation or generation guard
rg -n -U "useEffect\(\s*\(\)\s*=>\s*\{[\s\S]{0,600}?(await|\.then\()" --glob "*.{tsx,jsx}"
rg -n "watch\(|watchEffect\(|onMounted\(" --glob "*.vue"
# Timers and listeners
rg -n "setTimeout|setInterval|addEventListener|\.subscribe\(" -c --glob "!**/*.test.*"
rg -n "clearTimeout|clearInterval|removeEventListener|unsubscribe|onScopeDispose|AbortController" -c
# Submit handlers
rg -n "onSubmit|handleSubmit|@submit"
```

Compare the two timer counts per file. A file that sets more than it clears is a candidate. For
each async call ask: if a second call starts before the first returns, which response wins?

## 6. Tests and CI

```bash
# Real sleeps in tests
rg -n "setTimeout\(|sleep\(|waitForTimeout\(|time\.sleep\(" --glob "**/*.{test,spec}.*" --glob "**/test_*.py"
# Slowest files: use the runner's own duration report
#   vitest run --reporter=json   |  jest --json   |  pytest --durations=25   |  go test -json
# Duplicate passes in CI
rg -n "eslint|tsc|typecheck|build|coverage" .github/workflows/
# Weak typing
rg -n ":\s*any\b|as any\b|<any>" -c --glob "*.{ts,tsx}" | sort -t: -k2 -rn | head -30
```

For hand-copied enums, search each enum value string across backend, frontend and tests. A value
defined in more than one place by hand is a copy.
