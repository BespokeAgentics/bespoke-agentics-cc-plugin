#!/usr/bin/env node
// Fail a change that edits modeled source code without touching its formal spec.
// Zero dependencies, Node >= 18. Run inside a git repository.
//
//   check-model-sync.mjs --base origin/main [--root .] [--ext tla]
//
// Each spec names the production files it models in a header line near the top:
//
//   \* Models: src/jobs/claim-job.ts, src/jobs/lease.ts        (TLA+)
//   -- Models: src/orders/order-status.ts                      (Lean)
//
// Checks:
//   M1  a spec that has TLC configs carries a "Models:" header
//   M2  every path in a "Models:" header exists
//   M3  if a modeled file changed between the base and HEAD, the spec (or one of
//       its configs) changed too, unless a commit that touches the modeled file
//       carries the trailer "Model-unchanged: <reason>"
//
// Exit codes: 0 in sync, 1 a check failed, 2 usage or git error.

import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, relative, dirname, basename, sep, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'states', '.lake', 'dist', 'build'])
const HEADER = /^\s*(?:\\\*|\(\*|--|\/\/|#)?\s*Models:\s*(.+?)\s*(?:\*\))?\s*$/m
const TRAILER = /^Model-unchanged:\s*\S.*$/m

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function findSpecs(root, exts) {
  const specs = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(abs)
        continue
      }
      const ext = entry.name.split('.').pop()
      if (!exts.includes(ext)) continue
      const head = readFileSync(abs, 'utf8').split('\n').slice(0, 40).join('\n')
      const m = head.match(HEADER)
      const stem = basename(entry.name, '.' + ext)
      const configs = readdirSync(dir)
        .filter((f) => f.endsWith('.cfg') && (f === stem + '.cfg' || f.startsWith(stem + '_')))
        .map((f) => relative(root, join(dir, f)).split(sep).join('/'))
      specs.push({
        path: relative(root, abs).split(sep).join('/'),
        models: m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : null,
        configs,
      })
    }
  }
  visit(root)
  return specs.sort((a, b) => a.path.localeCompare(b.path))
}

export function check(root, base, exts = ['tla']) {
  const problems = []
  const specs = findSpecs(root, exts)
  const changed = new Set(git(root, ['diff', '--name-only', `${base}...HEAD`]).split('\n').filter(Boolean))

  for (const spec of specs) {
    if (spec.models === null) {
      if (spec.configs.length) problems.push(`M1 ${spec.path}: has TLC configs but no "Models:" header`)
      continue
    }
    const specChanged = changed.has(spec.path) || spec.configs.some((c) => changed.has(c))
    for (const file of spec.models) {
      if (!existsSync(join(root, file))) {
        problems.push(`M2 ${spec.path}: models ${file}, which does not exist`)
        continue
      }
      if (!changed.has(file) || specChanged) continue
      const log = git(root, ['log', '--format=%B%x01', `${base}..HEAD`, '--', file])
      const waived = log.split('\x01').some((body) => TRAILER.test(body))
      if (!waived) {
        problems.push(
          `M3 ${file} changed but ${spec.path} did not. Update the spec, or add the trailer ` +
            `"Model-unchanged: <reason>" to a commit that touches ${file}.`,
        )
      }
    }
  }
  return { specs, problems }
}

export function main(argv) {
  const arg = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
  const log = []
  const base = arg('--base')
  if (!base) {
    log.push('usage: check-model-sync.mjs --base <git ref> [--root .] [--ext tla,lean]')
    return { code: 2, log }
  }
  let root
  try {
    root = git(resolve(arg('--root', '.')), ['rev-parse', '--show-toplevel']).trim()
    git(root, ['rev-parse', '--verify', `${base}^{commit}`])
  } catch (err) {
    log.push(`check-model-sync: ${String(err.stderr || err.message).trim()}`)
    return { code: 2, log }
  }
  const { specs, problems } = check(root, base, arg('--ext', 'tla').split(','))
  for (const p of problems) log.push(p)
  const modeled = specs.filter((s) => s.models).reduce((n, s) => n + s.models.length, 0)
  log.push(`check-model-sync: ${specs.length} specs, ${modeled} modeled files, ${problems.length} problems`)
  return { code: problems.length ? 1 : 0, log }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { code, log } = main(process.argv.slice(2))
  for (const line of log) console.log(line)
  process.exit(code)
}
