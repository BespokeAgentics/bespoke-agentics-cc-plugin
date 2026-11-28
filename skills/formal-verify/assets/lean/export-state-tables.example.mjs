#!/usr/bin/env node
// EXAMPLE exporter: production table -> Lean source. Adapt the import and the
// table names to the repo. Keep the shape: import the real module, print Lean.
//
//   node export-state-tables.example.mjs            write HardeningProofs/Generated.lean
//   node export-state-tables.example.mjs --check    exit 1 if the file on disk is stale
//
// The --check mode is the "tables-check" CI ratchet. Nobody edits Generated.lean by hand.

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { STATUSES, TERMINAL, RETRYABLE, ACTIVE, TRANSITIONS } from './order-status.example.mjs'

const SOURCE = 'order-status.example.mjs'
const OUT = join(dirname(fileURLToPath(import.meta.url)), 'HardeningProofs', 'Generated.lean')

// payment_failed -> paymentFailed. Fails loudly on a name Lean cannot use.
function ident(name) {
  const camel = name.replace(/[_-]+([a-z0-9])/g, (_, c) => c.toUpperCase())
  if (!/^[a-z][A-Za-z0-9]*$/.test(camel)) throw new Error(`cannot turn "${name}" into a Lean identifier`)
  return camel
}

const list = (names) => '[' + names.map((n) => '.' + ident(n)).join(', ') + ']'

export function render() {
  const edges = Object.entries(TRANSITIONS).flatMap(([from, tos]) => tos.map((to) => `(.${ident(from)}, .${ident(to)})`))
  return `-- GENERATED from ${SOURCE} by export-state-tables. Do not edit.
namespace Generated

inductive Status where
${STATUSES.map((s) => `  | ${ident(s)}`).join('\n')}
  deriving DecidableEq, Repr

def Status.all : List Status := ${list(STATUSES)}

def terminal : List Status := ${list(TERMINAL)}
def retryable : List Status := ${list(RETRYABLE)}
def active : List Status := ${list(ACTIVE)}

def transitions : List (Status × Status) := [
${edges.map((e) => '  ' + e).join(',\n')}
]

end Generated
`
}

const next = render()
if (process.argv.includes('--check')) {
  const current = existsSync(OUT) ? readFileSync(OUT, 'utf8') : ''
  if (current !== next) {
    console.error(`tables-check: ${OUT} is stale. Run the exporter and commit the result.`)
    process.exit(1)
  }
  console.log('tables-check: Generated.lean matches the production table')
} else {
  writeFileSync(OUT, next)
  console.log(`wrote ${OUT}`)
}
