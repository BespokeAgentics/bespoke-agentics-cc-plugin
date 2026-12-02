#!/usr/bin/env node
// swarm.mjs — the deterministic half of the swarm-orchestrate skill.
//
//   node swarm.mjs [--run <run-dir>] <command> [args]
//
// Contract (references/state-and-resume.md):
//   - stdout is exactly ONE JSON object, on success and on failure. Human text goes to stderr.
//     The single exception is `exec`, which passes the wrapped command's output through.
//   - exit 0 ok · 1 negative result · 2 bad input · 3 precondition refused · 4 environment failure
//   - every command is idempotent: repeating it after a crash is always safe.
//
// Each lib module exports `commands = { '<name>': async (ctx) => object }`. A handler returns the
// JSON to print; an `exit` field sets the exit code and is not printed.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commands as execCommands } from './lib/exec.mjs'
import { commands as intakeCommands } from './lib/intake.mjs'
import { commands as integrateCommands } from './lib/integrate.mjs'
import { commands as planCommands } from './lib/plan.mjs'
import { commands as renderCommands } from './lib/render.mjs'
import { commands as reportCommands } from './lib/report.mjs'
import { CliError, EXIT, bad } from './lib/util.mjs'

export const COMMANDS = {
  ...intakeCommands, ...planCommands, ...renderCommands,
  ...execCommands, ...integrateCommands, ...reportCommands,
}

// Pull the global --run flag out of argv (anywhere before a bare `--`).
function takeRun(argv) {
  const rest = []
  let runDir = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { rest.push(...argv.slice(i)); break }
    if (a === '--run') {
      if (argv[i + 1] === undefined) throw bad('bad_flag', '--run needs a value')
      runDir = argv[++i]
    } else if (a.startsWith('--run=')) runDir = a.slice(6)
    else rest.push(a)
  }
  return { runDir, rest }
}

// Commands are one or two words ("status", "plan check"). The longest match wins.
function resolveCommand(rest) {
  const words = []
  for (const a of rest) {
    if (a.startsWith('--')) break
    words.push(a)
    if (words.length === 2) break
  }
  for (let n = words.length; n >= 1; n--) {
    const name = words.slice(0, n).join(' ')
    if (COMMANDS[name]) return { name, argv: rest.slice(n) }
  }
  throw bad('unknown_command', `unknown command "${words.join(' ') || '(none)'}"`, {
    commands: Object.keys(COMMANDS).sort(),
  })
}

// run(argv, {cwd, stdin}) -> {code, json, stdout}. Tests call this in-process.
export async function run(argv, io = {}) {
  const cwd = io.cwd ?? process.cwd()
  let json
  let code = EXIT.OK
  let passthrough = false
  try {
    const { runDir, rest } = takeRun(argv)
    const { name, argv: cmdArgv } = resolveCommand(rest)
    const ctx = {
      command: name,
      argv: cmdArgv,
      runDir: runDir ? resolve(cwd, runDir) : null,
      cwd,
      readStdin: () => (io.stdin !== undefined ? io.stdin : readFileSync(0, 'utf8')),
    }
    const result = (await COMMANDS[name](ctx)) ?? {}
    if (result.__passthrough) { passthrough = true; code = result.exit ?? EXIT.OK } else {
      const { exit, ...body } = result
      code = exit ?? EXIT.OK
      json = { kind: 'ok', ...body }
    }
  } catch (e) {
    if (e instanceof CliError) {
      code = e.exit
      json = { kind: e.kind, message: e.message, ...e.extra }
    } else {
      code = EXIT.ENV
      json = { kind: 'internal', message: String(e?.message ?? e), stack: String(e?.stack ?? '').split('\n').slice(0, 6).join('\n') }
    }
  }
  const stdout = passthrough ? '' : JSON.stringify(json)
  return { code, json: json ?? null, stdout }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await run(process.argv.slice(2))
  if (r.stdout) process.stdout.write(`${r.stdout}\n`)
  process.exitCode = r.code
}
