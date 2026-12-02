// Repository mining for `intake facts`, and the read-only view of the tree at base_sha that the
// plan checker and the renderers share. Everything here reads git objects at a named commit: a
// plan is judged against the commit the run starts from, never against whatever the working tree
// holds at the moment. The one exception is env file NAMES, because env files are git-ignored.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { availableParallelism, cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { git, gitOk } from './git.mjs'
import { paths } from './state.mjs'
import {
  bad, envFail, natCmp, readJson, refuse, sha1, stableStringify,
} from './util.mjs'

export const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const ASSETS_DIR = join(SKILL_DIR, 'assets')
export const SWARM_CLI = join(SKILL_DIR, 'scripts', 'swarm.mjs')

export function asset(name) { return readJson(join(ASSETS_DIR, name)) }

// ---- run context shared by the planning commands

// Commands that work on one run need --run. Saying so beats a stack trace from join(null, ...).
export function needRun(ctx) {
  if (!ctx.runDir) throw bad('no_run_dir', `"${ctx.command}" needs --run <run-dir>`)
  return ctx.runDir
}

export function loadIntake(runDir) {
  const p = paths(runDir).intake
  if (!existsSync(p)) throw refuse('no_intake', `no intake.json in ${runDir}; run "intake resolve" first`)
  return readJson(p)
}

// The approval is bound to this: the canonical bytes of everything the planner wrote.
export function planHash(draft) {
  const { computed, ...planner } = draft
  return `sha1:${sha1(stableStringify(planner))}`
}

// SWARM_FAKE_CPUS pins the count for tests, as SWARM_FAKE_NOW_MS pins the clock.
export function cpuCount() {
  const fake = Number(process.env.SWARM_FAKE_CPUS)
  if (Number.isInteger(fake) && fake > 0) return fake
  return typeof availableParallelism === 'function' ? availableParallelism() : cpus().length
}

const fold = (p) => p.toLowerCase()

// baseTree(root, sha) -> the files tracked at one commit, with sizes, and cached blob reads.
// One `git ls-tree` call serves every existence check the plan checker makes.
export function baseTree(root, sha) {
  const out = gitOk(root, ['ls-tree', '-r', '-l', '-z', sha])
  const files = new Map()
  const submodules = []
  for (const rec of out.split('\0')) {
    if (!rec) continue
    const tab = rec.indexOf('\t')
    const [mode, type, , size] = rec.slice(0, tab).trim().split(/\s+/)
    const path = rec.slice(tab + 1)
    if (type === 'commit' || mode === '160000') { submodules.push(path); continue }
    files.set(path, Number(size) || 0)
  }
  const folded = new Set([...files.keys()].map(fold))
  const blobs = new Map()

  // Exact bytes of a file at the commit (git.mjs trims trailing newlines, which would miscount
  // lines, so this reads the blob itself).
  const blob = (path) => {
    if (!files.has(path)) return null
    if (!blobs.has(path)) {
      const r = spawnSync('git', ['show', `${sha}:${path}`], { cwd: root, maxBuffer: 256 * 1024 * 1024 })
      if (r.error || r.status !== 0) throw envFail('git_failed', `git show ${sha}:${path} failed in ${root}`)
      blobs.set(path, r.stdout)
    }
    return blobs.get(path)
  }
  const lineCount = (path) => {
    const b = blob(path)
    if (b === null || b.length === 0) return 0
    let n = 0
    for (const byte of b) if (byte === 10) n++
    return b[b.length - 1] === 10 ? n : n + 1
  }
  // Bytes of lines a..b (1-based, inclusive), newlines included.
  const rangeBytes = (path, a, b) => {
    const buf = blob(path)
    if (buf === null) return 0
    let line = 1
    let start = a === 1 ? 0 : -1
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 10) continue
      if (line === b) return i + 1 - Math.max(start, 0)
      line++
      if (line === a) start = i + 1
    }
    return start === -1 ? 0 : buf.length - start
  }
  const under = (dir) => [...files.keys()].filter((p) => p.startsWith(dir))

  return {
    sha,
    files,
    submodules,
    has: (path) => files.has(path),
    // Case-insensitive variants: a `new` path that differs from a tracked one only by case is the
    // same file on the default macOS and Windows filesystems.
    hasFolded: (path) => folded.has(fold(path)),
    under,
    underFolded: (dir) => [...files.keys()].filter((p) => fold(p).startsWith(fold(dir))),
    size: (path) => files.get(path) ?? 0,
    blob,
    lineCount,
    rangeBytes,
  }
}

function basename(path) { return path.slice(path.lastIndexOf('/') + 1) }

function ignored(path, segments) {
  const parts = path.split('/')
  return parts.slice(0, -1).some((s) => segments.has(s))
}

// `git grep -c` at a commit over a set of basenames -> Map(path -> matching line count).
function grepCounts(root, sha, pattern, basenames) {
  const specs = basenames.flatMap((b) => [b, `:(glob)**/${b}`])
  const r = git(root, ['grep', '-c', '-I', '-E', '-e', pattern, sha, '--', ...specs])
  const counts = new Map()
  if (r.code !== 0) return counts // 1 means no match
  for (const line of r.stdout.split('\n')) {
    if (!line.startsWith(`${sha}:`)) continue
    const body = line.slice(sha.length + 1)
    const i = body.lastIndexOf(':')
    counts.set(body.slice(0, i), Number(body.slice(i + 1)))
  }
  return counts
}

function hotspotCandidates(root, tree, patterns) {
  const skip = new Set(patterns.ignore_segments ?? [])
  const paths = [...tree.files.keys()].filter((p) => !ignored(p, skip))
  const claimed = new Map() // path -> candidate; the first class to claim a path keeps it
  const claim = (c) => { if (!claimed.has(c.path)) claimed.set(c.path, c) }

  for (const cls of patterns.classes ?? []) {
    const base = { kind: cls.kind, confidence: cls.confidence }
    if (cls.dir_segments) {
      const segs = new Set(cls.dir_segments)
      const dirs = new Map() // dir -> tracked file count
      for (const p of paths) {
        const parts = p.split('/')
        const i = parts.slice(0, -1).findIndex((s) => segs.has(s))
        if (i === -1) continue
        const dir = `${parts.slice(0, i + 1).join('/')}/`
        dirs.set(dir, (dirs.get(dir) ?? 0) + 1)
      }
      for (const [dir, n] of dirs) claim({ path: dir, ...base, evidence: `${cls.evidence} (${n} tracked ${n === 1 ? 'file' : 'files'})` })
    }
    if (cls.basenames && !cls.content) {
      const names = new Set(cls.basenames)
      for (const p of paths) if (names.has(basename(p))) claim({ path: p, ...base, evidence: cls.evidence })
    }
    if (cls.basenames && cls.content) {
      const counts = grepCounts(root, tree.sha, cls.content, cls.basenames)
      for (const p of paths) {
        const n = counts.get(p) ?? 0
        if (n >= (cls.min_hits ?? 1)) claim({ path: p, ...base, evidence: `${cls.evidence} (${n} matching ${n === 1 ? 'line' : 'lines'})` })
      }
    }
    if (cls.path_regex) {
      const re = new RegExp(cls.path_regex)
      for (const p of paths) if (re.test(p)) claim({ path: p, ...base, evidence: cls.evidence })
    }
  }
  return [...claimed.values()].sort((a, b) => natCmp(a.path, b.path))
}

function packageManager(tree, patterns) {
  // The shallowest lockfile decides, and only at the root or one directory down: a lockfile deep
  // inside a fixture or an example says nothing about how the project itself installs.
  const depth = (p) => p.split('/').length
  let best = null
  for (const path of tree.files.keys()) {
    if (depth(path) > 2) continue
    const hit = (patterns.package_managers ?? []).find((m) => m.lockfile === basename(path))
    if (hit && (!best || depth(path) < best.depth)) best = { name: hit.name, depth: depth(path) }
  }
  if (best) return best.name
  if (tree.has('package.json')) {
    try {
      const pm = JSON.parse(tree.blob('package.json').toString('utf8')).packageManager
      if (typeof pm === 'string' && pm.length) return pm.split('@')[0]
    } catch { /* an unparsable manifest falls through to the manifest default */ }
  }
  const fallback = (patterns.manifest_fallbacks ?? []).find((m) => tree.has(m.manifest))
  return fallback ? fallback.name : 'none'
}

// Names only. An env file's contents are secrets and are never read.
function envFileNames(root, tree, patterns) {
  const skip = new Set(patterns.ignore_segments ?? [])
  const manifests = new Set((patterns.classes ?? []).find((c) => c.kind === 'manifest')?.basenames ?? [])
  const dirs = new Set([''])
  for (const p of tree.files.keys()) {
    if (manifests.has(basename(p)) && !ignored(p, skip)) dirs.add(p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
  }
  const found = new Set()
  for (const dir of dirs) {
    const abs = join(root, dir)
    if (!existsSync(abs)) continue
    let entries = []
    try { entries = readdirSync(abs, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (e.isFile() && /^\.env(\..+)?$/.test(e.name)) found.add(dir ? `${dir}/${e.name}` : e.name)
    }
  }
  return [...found].sort(natCmp)
}

function portHits(root, tree, patterns) {
  if (!patterns.port_grep) return { ports: [], truncated: false }
  const excludes = (patterns.port_exclude ?? []).flatMap((g) => [`:(exclude)${g}`, `:(exclude,glob)**/${g}`])
  const skip = (patterns.ignore_segments ?? []).map((s) => `:(exclude,glob)**/${s}/**`)
  const r = git(root, ['grep', '-n', '-I', '-E', '-e', patterns.port_grep, tree.sha, '--', '.', ...excludes, ...skip])
  if (r.code !== 0) return { ports: [], truncated: false }
  const hits = []
  for (const line of r.stdout.split('\n')) {
    if (!line.startsWith(`${tree.sha}:`)) continue
    const m = /^(.*?):(\d+):(.*)$/.exec(line.slice(tree.sha.length + 1))
    if (!m) continue
    const port = /(?:listen\(\s*|PORT\s*(?:\|\||\?\?|=|:)\s*['"]?|port\s*[:=]\s*['"]?|localhost:|127\.0\.0\.1:|0\.0\.0\.0:)(\d{4,5})/.exec(m[3])
    if (port) hits.push({ port: Number(port[1]), at: `${m[1]}:${m[2]}` })
  }
  const LIMIT = 40 // repo-facts.json is read by the planner; a wall of hits helps nobody
  return { ports: hits.slice(0, LIMIT), truncated: hits.length > LIMIT }
}

// mineFacts(root, baseSha) -> the content of repo-facts.json.
export function mineFacts(root, baseSha) {
  const patterns = asset('hotspot-patterns.json')
  const tree = baseTree(root, baseSha)
  const candidates = hotspotCandidates(root, tree, patterns)
  const counts = {}
  for (const cls of patterns.classes ?? []) counts[cls.kind] = 0
  for (const c of candidates) counts[c.kind] = (counts[c.kind] ?? 0) + 1
  const { ports, truncated } = portHits(root, tree, patterns)
  const compose = new Set(patterns.compose_files ?? [])
  return {
    schema: 'swarm-facts/1',
    base_sha: baseSha,
    tracked_files: tree.files.size,
    hotspot_candidates: candidates,
    hotspot_counts: counts,
    package_manager: packageManager(tree, patterns),
    env_files: envFileNames(root, tree, patterns),
    ports,
    ports_truncated: truncated,
    compose_services: [...tree.files.keys()].some((p) => compose.has(basename(p))),
    cpus: cpuCount(),
  }
}
