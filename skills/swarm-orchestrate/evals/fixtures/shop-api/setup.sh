#!/bin/sh
# Build the shop-api fixture: a tiny zero-dependency Node project in a fresh git repository.
# The eval plans in ../plans/ are written against it.
# Usage: setup.sh <target-dir>      (the directory must not exist or must be empty)
set -eu

TARGET="${1:?usage: setup.sh <target-dir>}"
PLANS="$(cd "$(dirname "$0")/../plans" && pwd)"

mkdir -p "$TARGET"
if [ -n "$(ls -A "$TARGET")" ]; then
  echo "setup.sh: $TARGET is not empty" >&2
  exit 2
fi
cd "$TARGET"

mkdir -p src/orders src/users src/inventory src/pricing src/routes src/report test scripts plans

cat > package.json <<'EOF'
{
  "name": "shop-api",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "check": "node scripts/check.mjs",
    "test": "node --test test/*.test.mjs"
  }
}
EOF

cat > package-lock.json <<'EOF'
{
  "name": "shop-api",
  "version": "0.1.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": { "name": "shop-api", "version": "0.1.0" }
  }
}
EOF

cat > CLAUDE.md <<'EOF'
# shop-api

A small order service. Zero dependencies; Node 20 or later.

## Gates

- `node scripts/check.mjs` — fast: every module under `src/` must load. Run after every change.
- `node --test test/*.test.mjs` — the full test suite.

## Conventions

- ES modules (`.mjs`), named exports only.
- Shared shapes live in `src/types.mjs`. Feature code never redefines them.
- Each feature lives in its own directory under `src/` and has one test file `test/<feature>.test.mjs`.
- Routes are registered in `src/routes/index.mjs`, one line per route.
EOF

cat > scripts/check.mjs <<'EOF'
// Fast gate: import every module under src/. A syntax error or a broken import fails it.
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.mjs') ? [p] : []
  })
}

let failed = 0
for (const file of walk('src').sort()) {
  try {
    await import(pathToFileURL(file).href)
  } catch (e) {
    failed++
    console.error(`check: ${file}: ${e.message}`)
  }
}
if (failed) process.exit(1)
console.log('check ok')
EOF

cat > src/types.mjs <<'EOF'
// Shared shapes. Feature code imports from here and never redefines these.

/** @typedef {string} Id */

/** Throw unless `value` is a non-empty string id. */
export function assertId(value) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('expected a non-empty id')
  return value
}
EOF

cat > src/routes/index.mjs <<'EOF'
// Route registry: one line per route, `'<METHOD> <path>': handler`.
export const routes = {}
EOF

for feature in orders users inventory pricing; do
  cat > "src/$feature/$feature.mjs" <<EOF
// $feature: not implemented yet.
export const FEATURE = '$feature'
EOF
done

cat > src/report/pipeline.mjs <<'EOF'
// A single-file reporting pipeline. Each stage consumes the previous stage's output.
export function loadRows(text) {
  return text.split('\n').filter((line) => line.trim().length > 0)
}
EOF

cat > test/smoke.test.mjs <<'EOF'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../src/routes/index.mjs'
import { assertId } from '../src/types.mjs'

test('the route registry is an object', () => {
  assert.equal(typeof routes, 'object')
})

test('assertId rejects an empty id', () => {
  assert.throws(() => assertId(''), TypeError)
  assert.equal(assertId('o-1'), 'o-1')
})
EOF

cp "$PLANS"/*.md plans/

git init -q -b main
git -c user.name="fixture" -c user.email="fixture@example.invalid" add -A
git -c user.name="fixture" -c user.email="fixture@example.invalid" commit -q -m "shop-api fixture"
echo "shop-api fixture ready at $(pwd)"
