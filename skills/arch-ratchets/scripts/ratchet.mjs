#!/usr/bin/env node
// Architecture ratchet runner. Zero dependencies, Node >= 18.
//
// A ratchet counts the lines that match a rule's pattern and compares the count
// with a committed baseline. The count may stay flat or go down. It may not go up.
//
//   ratchet.mjs check   [--config ratchets.json] [--strict] [--json]
//   ratchet.mjs init    [--config ratchets.json]   record a baseline for rules that have none
//   ratchet.mjs tighten [--config ratchets.json]   lower baselines to the current count
//
// No command raises a baseline. To raise one, edit the baseline file by hand, so
// the increase shows up in review as a diff a human approved.
//
// Exit codes: 0 holds, 1 a count rose (or, with --strict, a baseline is stale),
// 2 the config or baseline is unusable.

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_IGNORE = ['.git/**', 'node_modules/**', 'dist/**', 'build/**', 'coverage/**', '.next/**']

export function globToRegExp(glob) {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` matches zero or more directories; a bare `**` matches anything.
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (c === '?') {
      out += '[^/]'
    } else if (c === '{') {
      const end = glob.indexOf('}', i)
      if (end === -1) {
        out += '\\{'
      } else {
        const parts = glob.slice(i + 1, end).split(',')
        out += '(?:' + parts.map((p) => globToRegExp(p).source.slice(1, -1)).join('|') + ')'
        i = end
      }
    } else {
      out += /[.+^$()|[\]\\]/.test(c) ? '\\' + c : c
    }
  }
  return new RegExp('^' + out + '$')
}

function matcher(globs) {
  const res = (globs ?? []).map(globToRegExp)
  return (path) => res.some((re) => re.test(path))
}

function walk(root, ignored) {
  const files = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      const rel = relative(root, abs).split(sep).join('/')
      if (entry.isDirectory()) {
        if (ignored(rel + '/') || ignored(rel + '/x')) continue
        visit(abs)
      } else if (entry.isFile() && !ignored(rel)) {
        files.push(rel)
      }
    }
  }
  visit(root)
  return files.sort()
}

export function loadConfig(configPath) {
  const abs = resolve(configPath)
  if (!existsSync(abs)) throw new Error(`config not found: ${configPath}`)
  const config = JSON.parse(readFileSync(abs, 'utf8'))
  if (!Array.isArray(config.rules) || config.rules.length === 0) {
    throw new Error('config has no rules')
  }
  const seen = new Set()
  for (const rule of config.rules) {
    if (!rule.id || !rule.pattern || !Array.isArray(rule.include) || rule.include.length === 0) {
      throw new Error(`rule ${JSON.stringify(rule.id ?? rule)} needs id, pattern and include`)
    }
    if (seen.has(rule.id)) throw new Error(`duplicate rule id: ${rule.id}`)
    seen.add(rule.id)
    try {
      new RegExp(rule.pattern, rule.flags ?? '')
    } catch (err) {
      throw new Error(`rule ${rule.id}: bad pattern (${err.message})`)
    }
  }
  const root = dirname(abs)
  return { config, root, baselinePath: resolve(root, config.baseline ?? 'ratchets.baseline.json') }
}

// Count matches per rule. A normal rule counts matching lines. A rule with
// `multiline: true` matches against the whole file and counts each match once.
export function scan(config, root) {
  const ignored = matcher([...DEFAULT_IGNORE, ...(config.ignore ?? [])])
  const files = walk(root, ignored)
  const result = {}
  for (const rule of config.rules) {
    const included = matcher(rule.include)
    const excluded = matcher(rule.exclude)
    const flags = (rule.flags ?? '').replace('g', '')
    const hits = []
    for (const file of files) {
      if (!included(file) || excluded(file)) continue
      const text = readFileSync(join(root, file), 'utf8')
      if (rule.multiline) {
        const re = new RegExp(rule.pattern, flags + 'g')
        for (const m of text.matchAll(re)) {
          hits.push({ file, line: text.slice(0, m.index).split('\n').length })
        }
      } else {
        const re = new RegExp(rule.pattern, flags)
        text.split('\n').forEach((line, i) => {
          if (re.test(line)) hits.push({ file, line: i + 1 })
        })
      }
    }
    const perFile = {}
    for (const h of hits) perFile[h.file] = (perFile[h.file] ?? 0) + 1
    result[rule.id] = { total: hits.length, files: perFile, hits }
  }
  return result
}

function readBaseline(path) {
  if (!existsSync(path)) return {}
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeBaseline(path, baseline) {
  const sorted = {}
  for (const id of Object.keys(baseline).sort()) {
    const files = {}
    for (const f of Object.keys(baseline[id].files).sort()) files[f] = baseline[id].files[f]
    sorted[id] = { total: baseline[id].total, files }
  }
  writeFileSync(path, JSON.stringify(sorted, null, 2) + '\n')
}

export function compare(current, baseline) {
  const rows = []
  for (const [id, now] of Object.entries(current)) {
    const base = baseline[id]
    if (!base) {
      rows.push({ id, status: 'no-baseline', current: now.total, baseline: null, offenders: [] })
      continue
    }
    const offenders = []
    for (const [file, n] of Object.entries(now.files)) {
      const was = base.files?.[file] ?? 0
      if (n > was) {
        const lines = now.hits.filter((h) => h.file === file).map((h) => h.line)
        offenders.push({ file, was, now: n, lines })
      }
    }
    const status = now.total > base.total ? 'rose' : now.total < base.total ? 'fell' : 'flat'
    rows.push({ id, status, current: now.total, baseline: base.total, offenders })
  }
  return rows
}

function strip(scanResult) {
  const out = {}
  for (const [id, r] of Object.entries(scanResult)) out[id] = { total: r.total, files: r.files }
  return out
}

export function run(argv) {
  const command = argv[0]
  const flag = (name) => argv.includes(name)
  const value = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
  const log = []
  const say = (line) => log.push(line)

  if (!['check', 'init', 'tighten'].includes(command)) {
    say('usage: ratchet.mjs <check|init|tighten> [--config ratchets.json] [--strict] [--json]')
    return { code: 2, log }
  }

  let loaded
  let baseline
  try {
    loaded = loadConfig(value('--config', 'ratchets.json'))
    baseline = readBaseline(loaded.baselinePath)
  } catch (err) {
    say(`ratchet: ${err.message}`)
    return { code: 2, log }
  }
  const { config, root, baselinePath } = loaded
  const current = scan(config, root)

  if (command === 'init') {
    const added = []
    for (const [id, r] of Object.entries(strip(current))) {
      if (!baseline[id]) {
        baseline[id] = r
        added.push(`${id}=${r.total}`)
      }
    }
    writeBaseline(baselinePath, baseline)
    say(added.length ? `ratchet: recorded baseline for ${added.join(', ')}` : 'ratchet: every rule already has a baseline')
    return { code: 0, log }
  }

  if (command === 'tighten') {
    const lowered = []
    const stripped = strip(current)
    for (const [id, r] of Object.entries(stripped)) {
      if (baseline[id] && r.total < baseline[id].total) {
        lowered.push(`${id} ${baseline[id].total} -> ${r.total}`)
        baseline[id] = r
      } else if (baseline[id] && r.total === baseline[id].total) {
        baseline[id] = r // same total, refresh the per-file breakdown
      }
    }
    writeBaseline(baselinePath, baseline)
    say(lowered.length ? `ratchet: tightened ${lowered.join('; ')}` : 'ratchet: nothing to tighten')
    return { code: 0, log }
  }

  const rows = compare(current, baseline)
  if (flag('--json')) {
    say(JSON.stringify(rows, null, 2))
  } else {
    for (const row of rows) {
      const base = row.baseline === null ? 'none' : row.baseline
      say(`${row.status.padEnd(11)} ${row.id}: ${row.current} (baseline ${base})`)
      if (row.status === 'rose') {
        for (const o of row.offenders) say(`  ${o.file}: ${o.was} -> ${o.now} (lines ${o.lines.join(', ')})`)
      }
    }
  }
  const rose = rows.filter((r) => r.status === 'rose')
  const missing = rows.filter((r) => r.status === 'no-baseline')
  const fell = rows.filter((r) => r.status === 'fell')
  if (missing.length) {
    say(`ratchet: no baseline for ${missing.map((r) => r.id).join(', ')}; run "ratchet.mjs init" and commit the baseline`)
    return { code: 2, log }
  }
  if (rose.length) {
    say(`ratchet: ${rose.map((r) => r.id).join(', ')} rose above the baseline. Remove the new violations.`)
    return { code: 1, log }
  }
  if (fell.length && flag('--strict')) {
    say(`ratchet: ${fell.map((r) => r.id).join(', ')} fell below the baseline. Run "ratchet.mjs tighten" and commit it.`)
    return { code: 1, log }
  }
  return { code: 0, log }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { code, log } = run(process.argv.slice(2))
  for (const line of log) console.log(line)
  process.exit(code)
}
