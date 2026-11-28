# Writing ratchet rules

## Config format

`ratchets.json`, at the repo root. Globs are relative to the config file.

```json
{
  "baseline": "ratchets.baseline.json",
  "ignore": ["src/generated/**"],
  "rules": [
    {
      "id": "state-writes",
      "description": "What the rule protects, and its known false positives.",
      "include": ["src/server/**/*.ts"],
      "exclude": ["src/server/orders/order-status.ts"],
      "pattern": "a JavaScript regular expression, JSON-escaped",
      "flags": "i",
      "multiline": false
    }
  ]
}
```

- `include` and `exclude` take `**`, `*`, `?` and `{a,b}`. `.git`, `node_modules`, `dist`,
  `build`, `coverage` and `.next` are always skipped.
- A normal rule tests each line and counts matching lines. With `"multiline": true` the pattern
  runs over the whole file and each match counts once, at the line where it starts.
- The check compares the **total** per rule. The baseline also stores per-file counts, used only
  to name the files that got worse.

## The five rules

Every pattern below is a starting point. Read all current matches before trusting it.

### `state-writes`: status mutations outside the owner

Invariant: one module writes each status column.

- **Include** the layer that can write to the database. Leave client code out: a UI view union
  with `status: 'loading'` is not a database write.
- **Exclude** the owner module, its repository file, and tests.
- **Pattern:** `\bstatus\s*(=(?!=)|:)\s*['"`]|\bSET\s+status\b` catches `x.status = 'paid'`,
  `{ status: 'paid' }` and raw SQL. The `(?!=)` keeps comparisons (`===`) out.
- **Blind spots:** a write through a variable (`status: next`), a dynamic key, or a helper. Where
  those exist, add a second rule for the ORM call on that table
  (`orders\.(update|updateMany|upsert)\(`) with the owner excluded. That rule counts every
  non-owner write to the table, which is often the more honest count.
- One rule per status column when owners differ. Use ids like `state-writes:orders`.

### `json-spreads`: non-atomic JSON updates

Invariant: concurrently written JSON columns are updated with one atomic statement.

- **Pattern (multiline):** `\b(metadata|settings|preferences)\s*:\s*\{\s*\.\.\.` Replace the
  names with the repo's actual concurrent JSON columns.
- **Blind spots:** a spread done on a separate line before the update
  (`const next = { ...row.metadata, x }`). Add a line rule for that shape if the repo uses it.

### `cross-layer-imports`: layering

Invariant: client code does not import server or database internals, and transport code
(routes, controllers) does not hold business logic.

- **Include** the lower-trust layer. **Pattern** matches import paths into the forbidden layer:
  `from\s+['"](@/server/|(\.\./)+server/|.*/db/)`.
- Add one rule per forbidden direction (`client -> server`, `core -> framework`,
  `domain -> transport`).
- A pure-core rule is valuable: include the core directory and match imports of the DB client,
  the HTTP library, the framework and `process\.env`.
- Type-only imports (`import type`) are usually fine. Exclude them with a negative lookahead:
  `^import\s+(?!type\b).*from\s+['"]...`.
- If the repo has ESLint `no-restricted-imports`, dependency-cruiser or Nx module boundaries, use
  that instead. It resolves aliases, which a pattern cannot.

### `any-baseline`: strict typing

- **Pattern:** `:\s*any\b|\bas\s+any\b|<any>`. Exclude tests and `.d.ts` files if the team
  accepts `any` there.
- Add sibling rules as needed: `@ts-ignore|@ts-expect-error`, `eslint-disable`, non-null
  assertions on hot paths.
- A type-aware linter rule (`no-explicit-any`, `no-unsafe-*`) sees more. Use the ratchet to hold
  the count while the linter rule is adopted directory by directory.

### `enum-copies`: hand-copied enums and error codes

Invariant: each enum and error code has one canonical, generated definition.

- **Pattern:** two adjacent canonical values written as a union:
  `['"]pending['"]\s*\|\s*['"]paid['"]`. A hand-written union that repeats the canonical order
  is a copy.
- For error codes, match the literal code strings outside the canonical file and the generated
  output: `['"](ORDER_NOT_FOUND|PAYMENT_DECLINED)['"]` with those two locations excluded. Uses
  through the generated constant do not match, so the count is the number of hand-typed codes.
- **Blind spots:** a copy that reorders the values. Pick a distinctive pair.

## Calibrating a rule

1. `node scripts/ratchet.mjs init`, then `check --json` to list every match.
2. Read each match. Sort into true violations and false positives.
3. Fix false positives by narrowing `include`, adding `exclude`, or tightening the pattern. Do
   not accept them into the baseline in bulk.
4. Plant a violation, run `check`, see exit 1 with the file and line, remove it.

## Working with the baseline

- **A wave removed violations:** run `tighten` and commit the baseline with the change.
- **A count must rise** (a deliberate exception): edit `ratchets.baseline.json` by hand and
  explain it in the PR. Prefer adding the file to the rule's `exclude` with a reason in
  `description`, which is narrower than a raised number.
- **A rule reaches zero:** keep it. A zero baseline is a hard rule from then on. Consider moving
  it to the linter.
- **Merge conflicts in the baseline:** resolve by running `init` on a baseline with the
  conflicting rule removed, never by taking the higher number.
