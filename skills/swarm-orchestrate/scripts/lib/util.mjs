// Shared helpers for every swarm.mjs subcommand. Zero dependencies.
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

// Exit codes are part of the CLI contract (references/state-and-resume.md).
export const EXIT = { OK: 0, NEGATIVE: 1, BAD_INPUT: 2, REFUSED: 3, ENV: 4 }

// A refusal or failure a handler wants reported as `{kind, message, ...extra}` with a given exit.
export class CliError extends Error {
  constructor(exit, kind, message, extra = {}) {
    super(message)
    this.exit = exit
    this.kind = kind
    this.extra = extra
  }
}
export const bad = (kind, message, extra) => new CliError(EXIT.BAD_INPUT, kind, message, extra)
export const refuse = (kind, message, extra) => new CliError(EXIT.REFUSED, kind, message, extra)
export const envFail = (kind, message, extra) => new CliError(EXIT.ENV, kind, message, extra)

// parseArgs(argv, {bool, str, multi}) -> {flags, positionals, rest}
// `--name value` and `--name=value` both work. Everything after a bare `--` lands in `rest`
// untouched. An unknown flag is a bad-input error: no flag is ever guessed at.
export function parseArgs(argv, spec = {}) {
  const bool = new Set(spec.bool ?? [])
  const str = new Set(spec.str ?? [])
  const multi = new Set(spec.multi ?? [])
  const flags = {}
  const positionals = []
  let rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { rest = argv.slice(i + 1); break }
    if (!a.startsWith('--')) { positionals.push(a); continue }
    const eq = a.indexOf('=')
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq)
    const inline = eq === -1 ? undefined : a.slice(eq + 1)
    if (bool.has(name)) {
      if (inline !== undefined) throw bad('bad_flag', `--${name} takes no value`)
      flags[name] = true
      continue
    }
    if (!str.has(name) && !multi.has(name)) throw bad('unknown_flag', `unknown flag --${name}`)
    const value = inline !== undefined ? inline : argv[++i]
    if (value === undefined) throw bad('bad_flag', `--${name} needs a value`)
    if (multi.has(name)) (flags[name] ??= []).push(value)
    else flags[name] = value
  }
  return { flags, positionals, rest }
}

export function ensureDir(dir) { mkdirSync(dir, { recursive: true }); return dir }

export function readText(path) { return readFileSync(path, 'utf8') }

export function readJson(path) {
  let text
  try { text = readFileSync(path, 'utf8') } catch (e) {
    throw bad('unreadable', `cannot read ${path}: ${e.code ?? e.message}`)
  }
  try { return JSON.parse(text) } catch (e) {
    throw bad('bad_json', `${path} is not valid JSON: ${e.message}`)
  }
}

export function readJsonIfExists(path, fallback = null) {
  return existsSync(path) ? readJson(path) : fallback
}

// Write through a temp file and rename, so a reader never sees a half-written file.
export function writeFileAtomic(path, text) {
  ensureDir(dirname(path))
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

// Stable JSON: keys sorted, two-space indent, trailing newline. Two runs give identical bytes.
export function stableStringify(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort)
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
    }
    return v
  }
  return `${JSON.stringify(sort(value), null, 2)}\n`
}

export function writeJsonAtomic(path, value) { writeFileAtomic(path, stableStringify(value)) }

export function sha1(data) { return createHash('sha1').update(data).digest('hex') }

// The only clock in the CLI. SWARM_FAKE_NOW_MS pins it for tests.
export function nowMs() {
  const fake = process.env.SWARM_FAKE_NOW_MS
  return fake ? Number(fake) : Date.now()
}
export function isoOf(ms) { return new Date(ms).toISOString() }

// Natural order for ids: WS-2 sorts before WS-10.
export function natCmp(a, b) {
  return String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' })
}

// Blocking sleep without a busy loop.
export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Keep the tail of long command output: a detail file gets the whole thing, JSON gets this.
export function tail(text, maxChars = 4000) {
  const s = String(text ?? '')
  return s.length <= maxChars ? s : `…${s.slice(s.length - maxChars)}`
}

// Workstream ids appear in branch names, directory names and trailers. Accept one form only.
export const WS_ID = /^WS-(0|[1-9][0-9]{0,3})$/
export function assertWsId(id) {
  if (!WS_ID.test(String(id ?? ''))) throw bad('bad_ws_id', `not a workstream id: ${id}`)
  return id
}
export const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/
