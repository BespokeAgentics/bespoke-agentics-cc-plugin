#!/usr/bin/env node
// Run every TLC config under a directory and judge each against what it must do.
// Zero dependencies, Node >= 18.
//
//   run-tlc.mjs --dir specs --jar tools/tla2tools.jar [--sha256 <hex>] [--java java] [--json]
//
// Rules this enforces:
//   - A config whose name contains "_Buggy" MUST FAIL, and for the reason its
//     "Expect:" header names. A buggy config that passes means the spec proves nothing.
//   - Every other config must pass.
//   - Every spec has at least one passing config and at least one buggy config.
//   - Every buggy config carries a "Guards:" header that cites the bug, test or
//     invariant it reproduces.
//   - With --sha256, the jar must match the pinned hash before it runs.
//
// Config headers (TLC reads "\*" lines in a .cfg as comments):
//   \* Spec: ClaimRace                       optional; default is the name before the first "_"
//   \* Guards: <bug, test or invariant>      required on _Buggy configs
//   \* Expect: invariant NoDoubleClaim       required on _Buggy configs; or "deadlock", or "temporal"
//
// Exit codes: 0 every config behaved as required, 1 at least one did not, 2 usage or setup error.

import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join, basename, dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'states'])

function header(text, key) {
  const m = text.match(new RegExp(`^\\s*\\\\\\*\\s*${key}:\\s*(.+?)\\s*$`, 'm'))
  return m ? m[1] : null
}

export function discover(dir) {
  const configs = []
  const visit = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(join(d, entry.name))
      } else if (entry.name.endsWith('.cfg')) {
        const path = join(d, entry.name)
        const text = readFileSync(path, 'utf8')
        const name = basename(entry.name, '.cfg')
        configs.push({
          path,
          name,
          spec: header(text, 'Spec') ?? name.split('_')[0],
          buggy: name.includes('_Buggy'),
          guards: header(text, 'Guards'),
          expect: header(text, 'Expect'),
        })
      }
    }
  }
  visit(dir)
  return configs.sort((a, b) => a.path.localeCompare(b.path))
}

// Problems that can be found without running TLC.
export function lint(configs) {
  const problems = []
  const bySpec = new Map()
  for (const c of configs) {
    const key = join(dirname(c.path), c.spec)
    if (!bySpec.has(key)) bySpec.set(key, [])
    bySpec.get(key).push(c)
    if (!existsSync(join(dirname(c.path), c.spec + '.tla'))) {
      problems.push(`${c.path}: spec ${c.spec}.tla not found next to the config`)
    }
    if (c.buggy && !c.guards) problems.push(`${c.path}: buggy config has no "\\* Guards:" header`)
    if (c.buggy && !expectation(c.expect)) {
      problems.push(`${c.path}: buggy config needs "\\* Expect: invariant <Name>", "deadlock" or "temporal"`)
    }
  }
  for (const [key, group] of bySpec) {
    if (!group.some((c) => c.buggy)) {
      problems.push(`${key}.tla: no _Buggy config. A spec with only passing configs can be vacuously true.`)
    }
    if (!group.some((c) => !c.buggy)) problems.push(`${key}.tla: no passing config`)
  }
  return problems
}

function expectation(expect) {
  if (!expect) return null
  const inv = expect.match(/^invariant\s+(\S+)$/i)
  if (inv) return { kind: 'invariant', needle: `Invariant ${inv[1]} is violated` }
  if (/^deadlock$/i.test(expect)) return { kind: 'deadlock', needle: 'Deadlock reached' }
  if (/^temporal$/i.test(expect)) return { kind: 'temporal', needle: 'Temporal properties were violated' }
  return null
}

// Decide whether one TLC run did what its config requires.
export function judge(config, exitCode, output) {
  if (!config.buggy) {
    if (exitCode === 0 && output.includes('No error has been found')) return { ok: true, verdict: 'passed' }
    return { ok: false, verdict: `must pass, but TLC exited ${exitCode}` }
  }
  const want = expectation(config.expect)
  if (exitCode === 0) return { ok: false, verdict: 'VACUOUS: buggy config passed, so the spec does not catch the bug' }
  if (want && output.includes(want.needle)) return { ok: true, verdict: `failed as required (${config.expect})` }
  return { ok: false, verdict: `failed for the wrong reason: expected "${want?.needle}", TLC exited ${exitCode}` }
}

function arg(argv, name, fallback) {
  return argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback
}

export function main(argv) {
  const log = []
  const dir = arg(argv, '--dir')
  const jar = arg(argv, '--jar')
  const java = arg(argv, '--java', 'java')
  const pin = arg(argv, '--sha256')
  if (!dir || !jar) {
    log.push('usage: run-tlc.mjs --dir <specs> --jar <tla2tools.jar> [--sha256 <hex>] [--java java] [--json]')
    return { code: 2, log }
  }
  if (!existsSync(dir) || !existsSync(jar)) {
    log.push(`run-tlc: ${!existsSync(dir) ? dir : jar} not found`)
    return { code: 2, log }
  }
  if (pin) {
    const actual = createHash('sha256').update(readFileSync(jar)).digest('hex')
    if (actual !== pin.toLowerCase()) {
      log.push(`run-tlc: ${jar} sha256 is ${actual}, pinned ${pin}. Refusing to run.`)
      return { code: 2, log }
    }
  }

  const configs = discover(dir)
  if (configs.length === 0) {
    log.push(`run-tlc: no .cfg files under ${dir}`)
    return { code: 2, log }
  }
  const problems = lint(configs)
  const results = []
  const jarAbs = resolve(jar)
  for (const config of configs) {
    const cwd = dirname(config.path)
    if (!existsSync(join(cwd, config.spec + '.tla'))) continue
    const meta = mkdtempSync(join(tmpdir(), 'tlc-'))
    const started = Date.now()
    const run = spawnSync(
      java,
      ['-cp', jarAbs, 'tlc2.TLC', '-config', basename(config.path), '-metadir', meta, config.spec + '.tla'],
      { cwd, encoding: 'utf8' },
    )
    rmSync(meta, { recursive: true, force: true })
    if (run.error) {
      log.push(`run-tlc: cannot start ${java}: ${run.error.message}`)
      return { code: 2, log }
    }
    const output = (run.stdout ?? '') + (run.stderr ?? '')
    const verdict = judge(config, run.status, output)
    results.push({ config: config.path, buggy: config.buggy, seconds: (Date.now() - started) / 1000, ...verdict })
    if (!verdict.ok) problems.push(`${config.path}: ${verdict.verdict}`)
  }

  if (argv.includes('--json')) {
    log.push(JSON.stringify({ results, problems }, null, 2))
  } else {
    for (const r of results) log.push(`${r.ok ? 'ok  ' : 'FAIL'} ${r.config}: ${r.verdict} (${r.seconds.toFixed(1)}s)`)
    for (const p of problems) log.push(`problem: ${p}`)
    const good = results.filter((r) => r.ok)
    log.push(
      `run-tlc: ${results.length} configs run; ${good.filter((r) => !r.buggy).length} passed as required, ` +
        `${good.filter((r) => r.buggy).length} failed as required, ${problems.length} problems`,
    )
  }
  return { code: problems.length ? 1 : 0, log }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { code, log } = main(process.argv.slice(2))
  for (const line of log) console.log(line)
  process.exit(code)
}
