// Making a fresh worktree usable: env files, dependency directories, setup commands.
//
// A new git worktree holds tracked files only. The things a build needs and git ignores
// (node_modules, .venv, a local env file) have to be brought in. Copy-on-write clones make that
// nearly free; where the filesystem cannot clone, the plan's setup commands run instead.
//
// Nothing here ever writes outside `targetDir`, and nothing it adds may show in `git status`:
// a provisioned path that git does not ignore would be reported by `check` as an ownership
// violation, so such a path is skipped and named in the result.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { slotEnv } from './gates.mjs'
import { commonDir, git } from './git.mjs'
import { ensureDir, envFail, tail } from './util.mjs'

const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
const isFile = (p) => { try { return statSync(p).isFile() } catch { return false } }

// Plan paths are repo-relative. Anything else is refused rather than resolved.
function safeRel(p) {
  return typeof p === 'string' && p.length > 0 && !isAbsolute(p)
    && !p.split('/').some((s) => s === '..' || s === '')
}

const stripSlash = (p) => p.replace(/\/+$/, '')

// A directory-only ignore pattern ("vendor/") matches a path that does not exist yet only when the
// query carries the trailing slash.
function ignored(worktree, rel, asDir) {
  return git(worktree, ['check-ignore', '-q', '--', asDir ? `${stripSlash(rel)}/` : rel]).code === 0
}

function tracked(worktree, rel) {
  return git(worktree, ['ls-files', '--error-unmatch', '--', rel]).code === 0
}

// ---------------------------------------------------------------------------------------------
// Copy-on-write
// ---------------------------------------------------------------------------------------------

// Filesystem type of the volume holding `path`, from `mount` (macOS). Null when it cannot be read.
function darwinFsType(path) {
  const r = spawnSync('mount', [], { encoding: 'utf8' })
  if (r.status !== 0) return null
  let best = null
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/ on (.+) \(([a-z0-9_]+)[,)]/i)
    if (!m) continue
    const point = m[1]
    const under = point === '/' || path === point || path.startsWith(`${point}/`)
    if (under && (!best || point.length > best.point.length)) best = { point, type: m[2].toLowerCase() }
  }
  return best?.type ?? null
}

// One regular file from a directory, found breadth-first without walking the whole tree.
function sampleFile(dir) {
  const queue = [dir]
  let seen = 0
  while (queue.length && seen < 4000) {
    const cur = queue.shift()
    let entries = []
    try { entries = readdirSync(cur, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      seen++
      if (e.isFile()) return join(cur, e.name)
      if (e.isDirectory()) queue.push(join(cur, e.name))
    }
  }
  return null
}

// A scratch directory on the volume the worktrees will live on, out of sight of `git status`.
function probeDir(projectRoot) {
  const home = existsSync(join(projectRoot, '.swarm')) ? join(projectRoot, '.swarm') : commonDir(projectRoot)
  return mkdtempSync(join(home, 'clone-probe-'))
}

// Can `dir` be cloned copy-on-write next to the project? Proved with one real clone of one file.
//   Linux: `cp --reflink=always` fails when the filesystem cannot share blocks, so its exit code
//          is the whole answer.
//   macOS: `cp -c` silently falls back to a full copy (cp(1)), and Node's COPYFILE_FICLONE_FORCE
//          is not implemented there, so the clone must also be on one APFS volume.
function canClone(dir, projectRoot) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return false
  let tmp
  try {
    if (statSync(dir).dev !== statSync(projectRoot).dev) return false
    if (process.platform === 'darwin' && darwinFsType(projectRoot) !== 'apfs') return false
    tmp = probeDir(projectRoot)
    let sample = sampleFile(dir)
    if (!sample) {
      sample = join(tmp, 'probe-source')
      writeFileSync(sample, 'swarm clone probe\n')
    }
    const flags = process.platform === 'darwin' ? ['-c'] : ['--reflink=always']
    return spawnSync('cp', [...flags, sample, join(tmp, 'probe-clone')], { encoding: 'utf8' }).status === 0
  } catch {
    return false
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  }
}

// detectProvision(plan, projectRoot) -> 'clone' | 'install' | 'none'
//   none    the plan names no dependency directory and no setup command
//   clone   every dependency directory that exists in the project can be cloned copy-on-write
//   install anything else: each worktree runs the plan's setup commands
export function detectProvision(plan, projectRoot) {
  const env = plan.environment ?? {}
  const deps = (env.deps_dirs ?? []).filter(safeRel)
  if (deps.length === 0 && (env.setup ?? []).length === 0) return 'none'
  const existing = deps.filter((d) => isDir(join(projectRoot, d)))
  if (existing.length === 0) return 'install'
  return existing.every((d) => canClone(join(projectRoot, d), projectRoot)) ? 'clone' : 'install'
}

// Megabytes one worktree's dependency directories take when they are installed, not cloned.
export function depsSizeMb(plan, projectRoot) {
  let kb = 0
  for (const d of (plan.environment?.deps_dirs ?? []).filter(safeRel)) {
    const dir = join(projectRoot, d)
    if (!isDir(dir)) continue
    const r = spawnSync('du', ['-sk', dir], { encoding: 'utf8' })
    kb += Number.parseInt(String(r.stdout ?? '').trim().split(/\s+/)[0], 10) || 0
  }
  return Math.ceil(kb / 1024)
}

// Clone through a temporary name and rename, so a crash never leaves half a dependency tree
// under the real name (a later run would take it for a finished one).
function cloneDir(src, dst) {
  ensureDir(dirname(dst))
  const tmp = `${dst}.swarm-clone-${process.pid}`
  rmSync(tmp, { recursive: true, force: true })
  const flags = process.platform === 'darwin' ? ['-c', '-R', '-P', '-p'] : ['-a', '--reflink=always']
  const r = spawnSync('cp', [...flags, src, tmp], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (r.status !== 0) {
    rmSync(tmp, { recursive: true, force: true })
    throw envFail('provision_failed', `could not clone ${src} to ${dst}: ${tail(r.stderr || r.error?.message, 300)}`)
  }
  try { renameSync(tmp, dst) } catch (e) {
    rmSync(tmp, { recursive: true, force: true })
    if (!existsSync(dst)) throw envFail('provision_failed', `could not move the clone into place at ${dst}: ${e.message}`)
    // Another process finished the same clone first. Its copy stands.
  }
}

// ---------------------------------------------------------------------------------------------
// Env files
// ---------------------------------------------------------------------------------------------

const TEMPLATE_SUFFIXES = ['.example', '.sample', '.template', '.dist']

// For mode `template`: a tracked template beside the env file (".env.local" -> ".env.local.example",
// then ".env.example"), used when the user's checkout has no copy of the file itself.
function templateFor(worktree, rel) {
  const candidates = TEMPLATE_SUFFIXES.map((s) => `${rel}${s}`)
  const dir = dirname(rel)
  const base = rel.slice(dir === '.' ? 0 : dir.length + 1)
  const dot = base.indexOf('.', 1)
  if (dot > 0) {
    const stem = (dir === '.' ? '' : `${dir}/`) + base.slice(0, dot)
    candidates.push(...TEMPLATE_SUFFIXES.map((s) => `${stem}${s}`))
  }
  return candidates.map((c) => join(worktree, c)).find(isFile) ?? null
}

const overridesMarker = (slot) => `# swarm-orchestrate: overrides for worktree slot ${slot}`

// Append the plan's env_overrides with {slot} and {port} filled in. Later lines win in every env
// file reader, so the user's own values stay above, untouched. Appending twice is a no-op.
function appendOverrides(file, plan, slot) {
  const keys = Object.keys(plan.environment?.env_overrides ?? {})
  if (keys.length === 0) return false
  const have = readFileSync(file, 'utf8')
  const marker = overridesMarker(slot)
  if (have.split('\n').includes(marker)) return false
  const values = slotEnv(plan, slot)
  const lines = keys.map((k) => `${k}=${values[k]}`)
  appendFileSync(file, `${have.length === 0 || have.endsWith('\n') ? '' : '\n'}${marker}\n${lines.join('\n')}\n`)
  return true
}

function provisionEnvFiles(plan, { projectRoot, targetDir, slot }, done) {
  for (const entry of plan.environment?.env_files ?? []) {
    const rel = entry?.path
    const mode = entry?.mode ?? 'copy'
    if (mode === 'absent') continue // the plan says the file must not exist in a worktree
    if (!safeRel(rel)) { done.skipped.push({ path: String(rel), why: 'unsafe_path' }); continue }
    const dst = join(targetDir, rel)
    if (tracked(targetDir, rel)) { done.skipped.push({ path: rel, why: 'tracked' }); continue }
    if (!ignored(targetDir, rel, false)) { done.skipped.push({ path: rel, why: 'not_ignored' }); continue }
    if (!existsSync(dst)) {
      // Always from the user's checkout, never from another worktree: a copy taken from a
      // provisioned worktree would carry that worktree's slot overrides.
      const own = join(projectRoot, rel)
      const src = isFile(own) ? own : (mode === 'template' ? templateFor(targetDir, rel) : null)
      if (!src) { done.skipped.push({ path: rel, why: 'missing_in_project' }); continue }
      ensureDir(dirname(dst))
      copyFileSync(src, dst)
    }
    appendOverrides(dst, plan, slot)
    done.env_files.push(rel)
  }
}

// ---------------------------------------------------------------------------------------------
// Setup commands
// ---------------------------------------------------------------------------------------------

// runSetup(plan, dir, slot) -> number of commands run. Throws envFail('setup_failed') on the first
// command that does not exit 0; the error's `fullOutput` holds everything the command printed.
export function runSetup(plan, dir, slot) {
  const cmds = (plan.environment?.setup ?? [])
    .map((s) => (typeof s === 'string' ? s : s?.cmd))
    .filter((c) => typeof c === 'string' && c.trim())
  const timeout = Number(process.env.SWARM_SETUP_TIMEOUT_MS) || 30 * 60 * 1000
  for (const cmd of cmds) {
    const r = spawnSync('sh', ['-c', cmd], {
      cwd: dir,
      env: { ...process.env, ...slotEnv(plan, slot) },
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (r.status !== 0) {
      const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`
      const err = envFail('setup_failed', `setup command failed in ${dir}: ${cmd}`, {
        cmd, exit_code: r.status ?? null, output_tail: tail(output, 600),
      })
      err.fullOutput = `$ ${cmd}\n${output}`
      throw err
    }
  }
  return cmds.length
}

// ---------------------------------------------------------------------------------------------
// Which commit the integration worktree's dependencies are installed for
// ---------------------------------------------------------------------------------------------

// `start` clones dependency directories from the integration worktree. `integrate` reinstalls
// them there when a merged workstream changed a lockfile, and while it searches a red batch the
// worktree sits at a commit that is not the branch tip. Two things keep a clone honest:
//   - both sides take this lock, so a clone never copies a half-installed directory;
//   - provisioned.json records the commit the installed dependencies belong to (null while an
//     install is running or after one failed), so `start` can tell a stale clone and install.
export const PROVISION_LOCK = 'provision'
// A full install can hold the lock for minutes; a builder waiting to start should outlast it.
export const PROVISION_WAIT_MS = 20 * 60 * 1000

const provisionedFile = (runDir) => join(runDir, 'provisioned.json')

export function readProvisionedCommit(runDir) {
  try { return JSON.parse(readFileSync(provisionedFile(runDir), 'utf8')).commit ?? null } catch { return null }
}

export function writeProvisionedCommit(runDir, commit) {
  writeFileSync(provisionedFile(runDir), `${JSON.stringify({ commit: commit ?? null })}\n`)
}

// Pathspecs of the files that decide what gets installed: lockfile and manifest hotspots.
export function depPathspecs(plan) {
  return (plan.hotspots ?? [])
    .filter((h) => h.kind === 'lockfile' || h.kind === 'manifest')
    .map((h) => `:(icase)${h.path}`)
}

// Do dependencies installed for commit `have` fit commit `want`? Only a plan that has setup
// commands and declares a lockfile or manifest can answer yes; otherwise there is nothing to redo.
export function depsStale(plan, cwd, have, want) {
  const specs = depPathspecs(plan)
  if (!(plan.environment?.setup ?? []).length || !specs.length) return false
  if (!have) return true
  if (have === want) return false
  // Non-zero covers "they differ" and "a commit is unknown here": both mean do not trust the clone.
  return git(cwd, ['diff', '--quiet', have, want, '--', ...specs]).code !== 0
}

// ---------------------------------------------------------------------------------------------
// provisionWorktree
// ---------------------------------------------------------------------------------------------

// provisionWorktree(plan, {projectRoot, sourceDir, targetDir, slot, strategy})
//   -> {strategy, env_files[], cloned[], setup, skipped[{path, why}]}
//
//   projectRoot  the user's checkout: env files are copied from here
//   sourceDir    where dependency directories are cloned from. `init` passes the project root;
//                `start` passes the integration worktree, so a merged dependency change reaches
//                every worktree created after it
//   strategy     'clone' | 'install' | 'none' (from detectProvision)
//
// Safe to repeat: an env file or dependency directory that is already there is left alone.
export function provisionWorktree(plan, { projectRoot, sourceDir, targetDir, slot, strategy }) {
  if (!isDir(targetDir)) throw envFail('provision_failed', `worktree ${targetDir} does not exist`)
  const done = { strategy, env_files: [], cloned: [], setup: 0, skipped: [] }
  provisionEnvFiles(plan, { projectRoot, targetDir, slot }, done)
  if (strategy === 'clone') {
    for (const dep of plan.environment?.deps_dirs ?? []) {
      if (!safeRel(dep)) { done.skipped.push({ path: String(dep), why: 'unsafe_path' }); continue }
      const rel = stripSlash(dep)
      const dst = join(targetDir, rel)
      let present = false
      try { lstatSync(dst); present = true } catch { /* not there yet */ }
      if (present) { done.skipped.push({ path: rel, why: 'exists' }); continue }
      const src = [join(sourceDir, rel), join(projectRoot, rel)].find(isDir)
      if (!src) { done.skipped.push({ path: rel, why: 'missing_in_source' }); continue }
      if (!ignored(targetDir, rel, true)) { done.skipped.push({ path: rel, why: 'not_ignored' }); continue }
      cloneDir(src, dst)
      done.cloned.push(rel)
    }
  } else if (strategy === 'install') {
    done.setup = runSetup(plan, targetDir, slot)
  }
  return done
}
