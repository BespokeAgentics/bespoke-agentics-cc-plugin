// Execution commands: everything from pre-flight to a validated workstream, plus resume.
//
//   baseline · preflight · init · doctor · args · start · exec · check · verdict · sync · next ·
//   status · record · resume
//
// The trust model in one paragraph: an agent's report is never evidence. `check` reads the changed
// paths from git and compares them with the plan's write surface, stages only what is allowed,
// commits, and runs the gates itself. `verdict` accepts a SHA only when a passing check file names
// it. Whether a workstream is merged is read from commit trailers on the integration branch, never
// from the state file.
//
// The user's checkout (the project root) is never modified and never repaired. The only git
// commands that run there and change anything are `git worktree add/remove/unlock/prune` and
// `git update-ref`: none of them touches its working tree or its index.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync,
} from 'node:fs'
import { constants as osConstants } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gatesFor, runCommand, runGates, slotEnv } from './gates.mjs'
import {
  commonDir, currentBranch, ensureExclude, git, gitOk, isAncestor, listWorktrees, names, revParse,
  statusPorcelain, trailerCommits,
} from './git.mjs'
import { compare, dirtyPaths, snapshot } from './guard.mjs'
import {
  breakStaleLocks, slotNames, withAllSlotsAsync, withLock, withLockAsync, withSlotAsync,
} from './lock.mjs'
import { allowed, coveredBy, partition, patternCovers } from './own.mjs'
import {
  PROVISION_LOCK, PROVISION_WAIT_MS, depsSizeMb, depsStale, detectProvision, provisionWorktree,
  readProvisionedCommit, runSetup, writeProvisionedCommit,
} from './provision.mjs'
import {
  FINAL_STATUS, appendEvent, loadPlan, paths, readEvents, readState,
} from './state.mjs'
import {
  CliError, assertWsId, bad, ensureDir, envFail, natCmp, parseArgs, readJson,
  readJsonIfExists, refuse, tail, writeFileAtomic, writeJsonAtomic,
} from './util.mjs'

const SWARM_PATH = fileURLToPath(new URL('../swarm.mjs', import.meta.url))
const LIMITS = JSON.parse(readFileSync(new URL('../../assets/limits.json', import.meta.url), 'utf8'))
const ROSTER = JSON.parse(readFileSync(new URL('../../assets/roster.json', import.meta.url), 'utf8'))

// The script commits and merges on its own branches. The user's hooks and signing setup are for
// the user's commits: a pre-commit hook that reformats files would change what was just proved.
const NO_SIGN = ['-c', 'commit.gpgsign=false']

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

function openRun(ctx, { needPlan = true } = {}) {
  if (!ctx.runDir) throw bad('no_run', 'this command needs --run <run-dir>')
  const runDir = ctx.runDir
  const P = paths(runDir)
  const intake = readJsonIfExists(P.intake)
  let root = intake?.project_root ?? resolve(runDir, '..', '..')
  try { root = realpathSync(root) } catch { throw bad('no_project', `project root ${root} does not exist`) }
  const plan = needPlan ? loadPlan(runDir) : null
  const slug = plan?.run?.slug ?? intake?.slug ?? basename(runDir)
  return {
    runDir, P, root, plan, slug,
    baseSha: plan?.run?.base_sha ?? null,
    intRef: names.integrationRef(slug),
    intBranch: names.integrationBranch(slug),
    intWt: names.integrationWorktree(root, slug),
    limits: { ...LIMITS.run, ...(plan?.run?.limits ?? {}) },
  }
}

function planIds(plan) {
  return (plan.workstreams ?? []).map((w) => w.id).sort(natCmp)
}

function planWs(run, id) {
  if (id === undefined) throw bad('bad_flag', '--ws <id> is required')
  assertWsId(id)
  const ws = (run.plan.workstreams ?? []).find((w) => w.id === id)
  if (!ws) throw refuse('unknown_ws', `workstream ${id} is not part of this run`)
  return ws
}

// Lock waits are bounded; SWARM_LOCK_TIMEOUT_MS shortens the bound (tests, impatient drivers).
function lockOpts() {
  const ms = Number(process.env.SWARM_LOCK_TIMEOUT_MS)
  return Number.isFinite(ms) && ms > 0 ? { timeoutMs: ms } : {}
}

const real = (p) => { try { return realpathSync(p) } catch { return resolve(p) } }
const samePath = (a, b) => real(a) === real(b)
const short = (sha) => String(sha ?? '').slice(0, 10)
const zList = (out) => out.split('\0').filter((p) => p.length > 0)

function findWorktree(root, path) {
  return listWorktrees(root).find((w) => samePath(w.path, path)) ?? null
}

function mergeBase(cwd, a, b) {
  const r = git(cwd, ['merge-base', a, b])
  return r.code === 0 ? r.stdout : null
}

// Every dirty row of a script-owned worktree (renames as their two halves).
function wtStatus(wt) {
  const out = gitOk(wt, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])
  return out.split('\0').filter((e) => e.length > 3).map((e) => ({ xy: e.slice(0, 2), path: e.slice(3) }))
}

function unmergedPaths(wt) {
  return [...new Set(zList(gitOk(wt, ['diff', '--name-only', '--diff-filter=U', '-z'])))]
}

// What git operation, if any, a worktree is in the middle of.
function inProgress(wt) {
  const dir = gitOk(wt, ['rev-parse', '--absolute-git-dir'])
  const has = (f) => existsSync(join(dir, f))
  let mergeHead = null
  if (has('MERGE_HEAD')) mergeHead = readFileSync(join(dir, 'MERGE_HEAD'), 'utf8').trim().split('\n')[0]
  const other = ['rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'].filter(has)
  return { dir, mergeHead, other }
}

// `sync` records the integration tip as the workstream's base before the builder resolves the
// conflicts, so "MERGE_HEAD is the recorded base" identifies the one merge the script started.
function isSyncMerge(wt, ws) {
  const { mergeHead } = inProgress(wt)
  return mergeHead !== null && mergeHead === ws.base_sha
}

// Tracked files whose changes git has been told not to look at. `git ls-files -v` tags an
// assume-unchanged entry with a lowercase letter and a skip-worktree entry with "S". A sparse
// checkout sets skip-worktree on purpose, so there only the lowercase tags count.
function hiddenFromGit(wt) {
  const sparse = git(wt, ['config', '--get', 'core.sparseCheckout']).stdout === 'true'
  return gitOk(wt, ['ls-files', '-v']).split('\n')
    .filter((l) => /^[a-z] /.test(l) || (!sparse && l.startsWith('S ')))
    .map((l) => l.slice(2))
}

function hasConflictMarkers(file) {
  let text
  try { text = readFileSync(file) } catch { return false } // deleted: the resolution was "delete"
  if (text.includes(0)) return false // binary: no markers to look for
  const s = text.toString('utf8')
  return /^<{7}( |$)/m.test(s) && /^>{7}( |$)/m.test(s)
}

function addWorktree(root, args) {
  // `git worktree add` in the project root creates a directory under .claude/worktrees and admin
  // data under .git; it does not touch the root's working tree or index.
  const r = git(root, ['worktree', 'add', ...args])
  if (r.code !== 0) throw envFail('worktree_failed', `git worktree add failed: ${tail(r.stderr || r.stdout, 400)}`)
}

// Remove a script-owned scratch worktree, whatever state it is in. Never used on a workstream's
// worktree: those hold an agent's work and are removed only by `cleanup`.
function removeScratch(run, path) {
  const prefix = join(names.worktreesRoot(run.root), `swarm-${run.slug}-_`)
  if (!resolve(path).startsWith(prefix)) throw envFail('internal', `${path} is not a scratch worktree of this run`)
  if (findWorktree(run.root, path)) git(run.root, ['worktree', 'remove', '--force', '--force', path])
  if (existsSync(path)) rmSync(path, { recursive: true, force: true })
  if (findWorktree(run.root, path)) {
    git(run.root, ['worktree', 'unlock', path])
    git(run.root, ['worktree', 'prune'])
  }
}

// Provision once per worktree and slot. The marker lives in the worktree's private git directory,
// so it is invisible to `git status` and disappears with the worktree.
function ensureProvisioned(run, { wt, sourceDir, slot, strategy }) {
  const marker = join(gitOk(wt, ['rev-parse', '--absolute-git-dir']), 'swarm-provision.json')
  let prev = null
  try { prev = JSON.parse(readFileSync(marker, 'utf8')) } catch { /* not provisioned yet */ }
  if (prev && prev.slot === slot) return prev
  // A worktree that changes slot (a retried workstream) only needs its env overrides again.
  const done = provisionWorktree(run.plan, {
    projectRoot: run.root, sourceDir, targetDir: wt, slot, strategy: prev ? 'none' : strategy,
  })
  const record = { slot, strategy: prev?.strategy ?? strategy, env_files: done.env_files, cloned: prev?.cloned ?? done.cloned, skipped: done.skipped }
  writeJsonAtomic(marker, record)
  return record
}

function needsProvision(wt, slot) {
  try {
    const marker = join(gitOk(wt, ['rev-parse', '--absolute-git-dir']), 'swarm-provision.json')
    return JSON.parse(readFileSync(marker, 'utf8')).slot !== slot
  } catch { return true }
}

function requireInitialized(run) {
  const state = readState(run.runDir)
  if (!state.slug) throw refuse('not_initialized', `run ${run.slug} is not initialized; run "init" first`)
  return state
}

function mergedMap(run) {
  return trailerCommits(run.root, run.intRef, run.baseSha)
}

// Passing evidence on disk for a workstream SHA: {check: bool, verdict: 'pass' | 'fail' | null}.
function evidenceFor(run, id, sha) {
  const dir = run.P.wsDir(id)
  let check = false
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      if (!/^check-\d+\.json$/.test(f)) continue
      try {
        const rec = JSON.parse(readFileSync(join(dir, f), 'utf8'))
        if (rec.pass === true && rec.sha === sha) { check = true; break }
      } catch { /* a half-written record proves nothing */ }
    }
  }
  let verdict = null
  try {
    const v = JSON.parse(readFileSync(join(dir, `verdict-${sha}.json`), 'utf8'))
    if (v.sha === sha) verdict = v.pass === true ? 'pass' : 'fail'
  } catch { /* no verdict */ }
  return { check, verdict }
}

// ---------------------------------------------------------------------------------------------
// baseline
// ---------------------------------------------------------------------------------------------

async function baseline(ctx) {
  const { flags } = parseArgs(ctx.argv, { multi: ['gate'] })
  const run = openRun(ctx, { needPlan: false })
  const specs = (flags.gate ?? []).map((g) => {
    const eq = g.indexOf('=')
    const id = eq === -1 ? '' : g.slice(0, eq).trim()
    const cmd = eq === -1 ? '' : g.slice(eq + 1).trim()
    if (!/^G-[A-Za-z0-9._-]+$/.test(id) || !cmd) throw bad('bad_flag', `--gate takes 'G-id=<command>', got: ${g}`)
    return { id, cmd }
  })
  if (specs.length === 0) throw bad('bad_flag', "baseline needs at least one --gate 'G-id=<command>'")
  const gates = {}
  let log = ''
  for (const { id, cmd } of specs) {
    const r = await runCommand(cmd, { cwd: run.root, timeoutSeconds: LIMITS.run.gate_timeout_seconds })
    gates[id] = { cmd, exit: r.exit, seconds: r.seconds }
    log += `$ ${cmd}   [${id}] exit ${r.exit} in ${r.seconds}s${r.timed_out ? ' (timed out)' : ''}\n${r.output}\n`
  }
  const red = Object.keys(gates).filter((id) => gates[id].exit !== 0)
  const dirtyFiles = statusPorcelain(run.root).length
  writeJsonAtomic(run.P.baseline, { dirty_files: dirtyFiles, gates })
  const detail = join(run.runDir, 'baseline.log')
  writeFileAtomic(detail, log)
  const brief = Object.fromEntries(Object.entries(gates).map(([id, g]) => [id, { exit: g.exit, seconds: g.seconds }]))
  appendEvent(run.runDir, { ev: 'baseline', gates: brief, red, dirty_files: dirtyFiles })
  return {
    kind: red.length ? 'red_baseline' : 'ok', exit: red.length ? 1 : 0,
    gates: brief, red, dirty_files: dirtyFiles, detail_path: detail,
  }
}

// ---------------------------------------------------------------------------------------------
// preflight
// ---------------------------------------------------------------------------------------------

function existingRunArtifacts(run) {
  const found = []
  const refs = git(run.root, ['for-each-ref', '--format=%(refname:short)', `refs/heads/swarm/${run.slug}/`])
  if (refs.code === 0 && refs.stdout) found.push(...refs.stdout.split('\n').map((b) => `branch ${b}`))
  // Exact names only: slug "shop" must not match the worktrees of slug "shop-v2".
  const mine = new RegExp(`^swarm-${run.slug}-(ws-[0-9]+|_[a-z0-9-]+)$`)
  for (const w of listWorktrees(run.root)) {
    if (mine.test(basename(w.path))) found.push(`worktree ${basename(w.path)}`)
  }
  return found
}

async function preflight(ctx) {
  parseArgs(ctx.argv, {})
  const run = openRun(ctx)
  const { plan, root, P } = run
  const stops = []
  const stop = (code, detail) => stops.push({ code, detail })

  const major = Number(process.versions.node.split('.')[0])
  if (major < 20) stop('node_version', `Node ${process.versions.node} is below 20`)
  if (currentBranch(root) === null) stop('detached_head', 'the project is on a detached HEAD')
  if (git(root, ['rev-parse', '--is-shallow-repository']).stdout === 'true') {
    stop('shallow_clone', 'the repository is a shallow clone; worktrees and merges need full history')
  }
  if (git(root, ['ls-files', '--error-unmatch', '--', '.gitmodules']).code === 0) {
    stop('submodules', '.gitmodules is tracked; a worktree does not carry initialized submodules')
  }
  const head = revParse(root, 'HEAD')
  if (head !== run.baseSha) {
    stop('base_moved', `HEAD is ${short(head)}; the plan was made at ${short(run.baseSha)}`)
  }
  const approval = readJsonIfExists(P.approval)
  if (approval && approval.plan_hash !== plan.computed?.plan_hash) {
    stop('plan_changed', `E-HASH: the plan changed after it was approved (approved ${approval.plan_hash}, now ${plan.computed?.plan_hash})`)
  }

  // Uncommitted work the run would not see: worktrees are cut from base_sha, not from the tree.
  const overlap = dirtyPaths(root).map((r) => r.path).filter((p) =>
    (plan.workstreams ?? []).some((w) =>
      coveredBy(w.owned_paths, p) || (w.read_first ?? []).some((rf) => patternCovers(rf.path, p))))
  if (overlap.length) {
    stop('dirty_overlap', `${overlap.length} uncommitted path(s) overlap an owned or read-first path: ${overlap.slice(0, 5).join(', ')}`)
  }

  // Leftovers of an earlier run under the same slug. With an initialized state this is a resume.
  if (!readState(run.runDir).slug) {
    const found = existingRunArtifacts(run)
    if (found.length) stop('existing_run', `already exists for slug ${run.slug}: ${found.slice(0, 5).join(', ')}`)
  }

  const base = readJsonIfExists(P.baseline)
  if (base?.gates) {
    const needed = new Set([...(plan.gates?.per_worktree ?? []), ...(plan.gates?.post_merge_fast ?? [])])
    const waived = new Set(Array.isArray(approval?.answers?.waive_baseline) ? approval.answers.waive_baseline : [])
    const red = Object.keys(base.gates).filter((id) => base.gates[id].exit !== 0 && needed.has(id) && !waived.has(id))
    if (red.length) stop('red_baseline', `red at base and not waived: ${red.join(', ')}`)
  }

  const provision = detectProvision(plan, root)
  // Worktrees stay on disk until cleanup: one per workstream, the integration one and the canary.
  const diskEstimateMb = provision === 'install' ? depsSizeMb(plan, root) * ((plan.workstreams ?? []).length + 2) : 0
  if (provision === 'install' && diskEstimateMb > 0) {
    try {
      const fs = statfsSync(root)
      const freeMb = Math.floor((Number(fs.bavail) * Number(fs.bsize)) / (1024 * 1024))
      if (freeMb < diskEstimateMb) stop('low_disk', `a full install per worktree needs about ${diskEstimateMb} MB; ${freeMb} MB is free`)
    } catch { /* no statfs on this platform: nothing to compare against */ }
  }

  writeJsonAtomic(P.preflight, {
    stops, provision, disk_estimate_mb: diskEstimateMb, dirty_overlap: overlap, node: process.versions.node,
  })
  return {
    kind: stops.length ? 'stops' : 'ok', exit: stops.length ? 1 : 0,
    // The full list is in preflight.json; stdout carries the first ten.
    stops, provision, disk_estimate_mb: diskEstimateMb, dirty_overlap: overlap.slice(0, 10), path: P.preflight,
  }
}

// ---------------------------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------------------------

// `<path> merge=union` for every union hotspot, in the repository's private attributes file. A
// tracked .gitattributes is never edited.
function writeUnionAttributes(run) {
  const lines = (run.plan.hotspots ?? []).filter((h) => h.strategy === 'union' && h.path).map((h) => {
    const pattern = `/${h.path.endsWith('/') ? `${h.path}**` : h.path}`.replaceAll(' ', '[[:space:]]')
    return `${pattern} merge=union`
  })
  if (lines.length === 0) return []
  const file = join(ensureDir(join(commonDir(run.root), 'info')), 'attributes')
  const have = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const missing = lines.filter((l) => !have.split('\n').map((x) => x.trim()).includes(l))
  if (missing.length) appendFileSync(file, `${have.length && !have.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`)
  return missing
}

// The integration worktree: detached (no branch is checked out, so `integrate` can advance the
// branch by compare-and-swap) and locked (so `git worktree prune` and a stray `remove` leave it).
function ensureIntegrationWorktree(run, sha) {
  const { root, intWt, slug } = run
  const reg = findWorktree(root, intWt)
  if (reg && existsSync(intWt)) return false
  if (reg) { // registered, directory gone: clear the stale entry before adding again
    git(root, ['worktree', 'unlock', intWt])
    git(root, ['worktree', 'prune'])
  }
  if (existsSync(intWt)) {
    throw refuse('worktree_path_taken', `${intWt} exists and is not a worktree of this repository`)
  }
  addWorktree(root, ['--detach', '--lock', '--reason', `swarm ${slug}`, intWt, sha])
  return true
}

async function init(ctx) {
  parseArgs(ctx.argv, {})
  const run = openRun(ctx)
  const { root, runDir, plan, intRef, intWt, baseSha } = run
  return withLock(runDir, 'init', () => {
    const state = readState(runDir)
    const initialized = Boolean(state.slug)
    const out = (already, provision) => ({
      integration_branch: run.intBranch, integration_wt: intWt, base_sha: baseSha, provision, already,
    })
    if (initialized && findWorktree(root, intWt) && existsSync(intWt)) return out(true, state.provision)

    if (!revParse(root, baseSha)) throw refuse('bad_base', `base ${baseSha} is not a commit in this repository`)
    const current = revParse(root, intRef)
    if (initialized && current === null) {
      throw refuse('run_corrupt', `the integration branch ${run.intBranch} of an initialized run does not exist`)
    }
    if (current === null) {
      // The empty old value makes this a create-only update: it fails if the ref appeared meanwhile.
      gitOk(root, ['update-ref', intRef, baseSha, ''])
    } else if (!initialized && current !== baseSha) {
      throw refuse('branch_exists', `${run.intBranch} already exists at ${short(current)}, not at the plan's base ${short(baseSha)}`)
    }
    ensureExclude(root, ['.claude/worktrees/'])
    // A fresh run starts at base; a re-created worktree of a running one starts at the branch tip.
    ensureIntegrationWorktree(run, initialized ? revParse(root, intRef) : baseSha)
    const provision = state.provision ?? detectProvision(plan, root)
    ensureProvisioned(run, { wt: intWt, sourceDir: root, slot: 0, strategy: provision })
    // The integration worktree now holds dependencies for the base commit. `start` reads this to
    // know whether a clone of them fits its own base.
    if (!initialized) writeProvisionedCommit(runDir, baseSha)
    writeUnionAttributes(run)
    if (!initialized) {
      // Taken after the exclude line is in place, so the worktrees directory is not in it.
      writeJsonAtomic(run.P.guardBase, snapshot(root))
      appendEvent(runDir, {
        ev: 'run_initialized', slug: run.slug, project_root: root, base_sha: baseSha,
        base_ref: plan.run.base_ref ?? null, integration_ref: intRef, provision, workstreams: planIds(plan),
      })
    }
    return out(false, provision)
  }, lockOpts())
}

// ---------------------------------------------------------------------------------------------
// doctor --canary
// ---------------------------------------------------------------------------------------------

async function doctor(ctx) {
  const { flags } = parseArgs(ctx.argv, { bool: ['canary'] })
  if (!flags.canary) throw bad('bad_flag', 'doctor needs --canary')
  const run = openRun(ctx)
  const { root, runDir, plan } = run
  const state = requireInitialized(run)
  const tip = revParse(root, run.intRef)
  if (!tip || !existsSync(run.intWt)) throw refuse('not_initialized', 'the integration branch or worktree is missing; run "init"')
  return withLockAsync(runDir, 'canary', async () => {
    const started = Date.now()
    const scratch = names.scratchWorktree(root, run.slug, 'canary')
    const detail = join(runDir, 'canary.log')
    let kind = 'ok'
    let failedGate = null
    let log = ''
    try {
      removeScratch(run, scratch) // a leftover from a crashed canary
      const add = git(root, ['worktree', 'add', '--detach', scratch, tip])
      log += `$ git worktree add --detach ${scratch} ${tip}\n${add.stdout}\n${add.stderr}\n`
      if (add.code !== 0) kind = 'worktree'
      if (kind === 'ok') {
        try {
          const done = provisionWorktree(plan, {
            projectRoot: root, sourceDir: run.intWt, targetDir: scratch, slot: 0,
            strategy: state.provision ?? detectProvision(plan, root),
          })
          log += `provision: ${JSON.stringify(done)}\n`
        } catch (e) {
          if (!(e instanceof CliError)) throw e
          kind = 'provision'
          log += `provision failed: ${e.message}\n${e.fullOutput ?? ''}\n`
        }
      }
      if (kind === 'ok') {
        const g = await runGates(plan, plan.gates?.per_worktree ?? [], {
          cwd: scratch, env: slotEnv(plan, 0), timeoutSeconds: run.limits.gate_timeout_seconds,
        })
        log += g.output
        if (!g.pass) { kind = 'gate'; failedGate = g.failed }
      }
    } finally {
      removeScratch(run, scratch)
    }
    const seconds = Math.round((Date.now() - started) / 100) / 10
    writeFileAtomic(detail, log)
    appendEvent(runDir, { ev: 'canary', pass: kind === 'ok', kind, seconds, detail_path: detail })
    return {
      kind, exit: kind === 'ok' ? 0 : 1, seconds, detail_path: detail,
      ...(failedGate ? { failed_gate: failedGate } : {}),
    }
  })
}

// ---------------------------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------------------------

// The smallest positive slot no live workstream holds. A workstream that is final, merged or back
// to pending has given its slot up.
function pickSlot(state, merged, id) {
  const held = new Set()
  for (const [other, w] of Object.entries(state.workstreams)) {
    if (other === id || w.slot === null || w.slot === undefined) continue
    if (w.status === 'pending' || FINAL_STATUS.has(w.status) || merged.has(other)) continue
    held.add(w.slot)
  }
  let slot = 1
  while (held.has(slot)) slot++
  return slot
}

async function start(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['ws'] })
  const run = openRun(ctx)
  const id = planWs(run, flags.ws).id
  const { root, runDir, plan, slug, baseSha } = run
  const wt = names.wsWorktree(root, slug, id)
  const branch = names.wsBranch(slug, id)

  // Creating the worktree, choosing the slot and recording both happen under one lock, so two
  // builders starting at the same moment never get the same slot.
  const placed = withLock(runDir, 'start', () => {
    const state = requireInitialized(run)
    const ws = state.workstreams[id] ?? { status: 'pending', base_sha: null, slot: null }
    const merged = mergedMap(run)
    if (merged.has(id)) throw refuse('already_merged', `${id} is already merged into ${run.intBranch}`)
    const missing = (plan.computed?.deps_effective?.[id] ?? []).filter((d) => !merged.has(d))
    if (missing.length) {
      throw refuse('deps_unmerged', `${id} depends on ${missing.join(', ')}, not merged yet`, { missing })
    }
    const tip = revParse(root, run.intRef)
    if (!tip || !existsSync(run.intWt)) throw refuse('not_initialized', 'the integration branch or worktree is missing; run "init"')

    let reg = findWorktree(root, wt)
    if (reg && !existsSync(wt)) { // registered, directory gone: clear the stale entry
      git(root, ['worktree', 'unlock', wt])
      git(root, ['worktree', 'prune'])
      reg = findWorktree(root, wt)
    }
    const branchSha = revParse(root, `refs/heads/${branch}`)
    let base
    let already
    if (reg && branchSha && reg.branch === branch) {
      already = true
      const recorded = ws.base_sha ?? baseSha
      if (!isAncestor(root, recorded, branchSha) && !isSyncMerge(wt, ws)) {
        throw refuse('branch_diverged', `${branch} no longer descends from its base ${short(recorded)}`)
      }
      if (ws.status !== 'pending') return { slot: ws.slot, already }
      // The worktree is there but the state does not say "building": a crash between creating it
      // and recording it, or a retried workstream. Record it now.
      base = ws.base_sha ?? mergeBase(root, branchSha, tip) ?? baseSha
    } else if (reg || existsSync(wt)) {
      throw refuse('worktree_path_taken', `${wt} exists and is not the worktree of ${branch}`)
    } else if (branchSha) {
      if (!isAncestor(root, baseSha, branchSha)) {
        throw refuse('branch_diverged', `${branch} exists and does not descend from the run's base ${short(baseSha)}`)
      }
      addWorktree(root, ['--lock', '--reason', `swarm ${slug}`, wt, branch])
      base = ws.base_sha && isAncestor(root, ws.base_sha, branchSha)
        ? ws.base_sha
        : (mergeBase(root, branchSha, tip) ?? baseSha)
      already = false
    } else {
      addWorktree(root, ['--lock', '--reason', `swarm ${slug}`, '-b', branch, wt, tip])
      base = tip
      already = false
    }
    const slot = pickSlot(state, merged, id)
    appendEvent(runDir, { ev: 'ws_started', ws: id, wt, branch, slot, base_sha: base })
    return { slot, already }
  }, lockOpts())

  // Provisioning runs outside the start lock: an install can take minutes and must not make every
  // other builder's `start` time out. It takes the workstream's own lock instead, so a `check`
  // never runs against a half-provisioned worktree. Dependencies come from the integration
  // worktree, so a merged dependency change reaches every worktree created after it.
  if (needsProvision(wt, placed.slot)) {
    withLock(runDir, `check-${id}`, () => {
      const strategy = readState(runDir).provision ?? detectProvision(plan, root)
      // `integrate` holds the provision lock while it reinstalls dependencies in the integration
      // worktree, so the clone below never copies a half-installed directory.
      const have = withLock(runDir, PROVISION_LOCK, () => {
        ensureProvisioned(run, { wt, sourceDir: run.intWt, slot: placed.slot, strategy })
        return readProvisionedCommit(runDir)
      }, { timeoutMs: PROVISION_WAIT_MS })
      // The integration worktree's dependencies can belong to another commit than this
      // worktree's (a merge was searching a red batch, or its install failed). A clone of those
      // would make this workstream's gates lie, so install here instead.
      if (strategy === 'clone' && depsStale(plan, wt, have, revParse(wt, 'HEAD'))) {
        runSetup(plan, wt, placed.slot)
      }
    }, lockOpts())
  }
  return { wt, branch, sha: revParse(wt, 'HEAD'), slot: placed.slot, already: placed.already }
}

// ---------------------------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------------------------

function startedWs(run, id) {
  const ws = readState(run.runDir).workstreams[id]
  if (!ws?.wt || !existsSync(ws.wt)) throw refuse('not_started', `${id} has no worktree; run "start --ws ${id}" first`)
  return ws
}

async function execCmd(ctx) {
  const { flags, rest } = parseArgs(ctx.argv, { str: ['ws'] })
  const run = openRun(ctx)
  const id = planWs(run, flags.ws).id
  const ws = startedWs(run, id)
  if (rest.length === 0) throw bad('bad_flag', 'exec needs a command after "--"')
  // One argument is a shell line; several are an argv and are passed through untouched.
  const [cmd, args] = rest.length === 1 ? ['sh', ['-c', rest[0]]] : [rest[0], rest.slice(1)]
  const r = spawnSync(cmd, args, {
    cwd: ws.wt, env: { ...process.env, ...slotEnv(run.plan, ws.slot) }, stdio: 'inherit',
  })
  if (r.error) {
    process.stderr.write(`swarm exec: ${r.error.message}\n`)
    return { __passthrough: true, exit: 127 }
  }
  const exit = r.status ?? (r.signal ? 128 + (osConstants.signals[r.signal] ?? 0) : 1)
  return { __passthrough: true, exit }
}

// ---------------------------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------------------------

const SMELLS = {
  skip: /\.skip\(/g,
  only: /\.only\(/g,
  eslint_disable: /eslint-disable/g,
  ts_ignore: /@ts-ignore/g,
  ts_expect_error: /@ts-expect-error/g,
  as_any: /\bas any\b/g,
}

// Counts over the lines a diff adds. Informational: the validator decides whether each is justified.
function countSmells(diffText) {
  const counts = Object.fromEntries(Object.keys(SMELLS).map((k) => [k, 0]))
  for (const line of diffText.split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    for (const [key, re] of Object.entries(SMELLS)) counts[key] += (line.match(re) ?? []).length
  }
  return counts
}

const CHECK_HINTS = {
  branch_integrity: 'The worktree is not on its own branch in the state the script left it. Do not run git checkout, rebase, reset or merge in the worktree.',
  escape: 'Files this workstream owns were changed in the main checkout instead of the worktree. Write under the worktree path only. The main checkout is not repaired by the script.',
  conflict_unresolved: 'A merge from "sync" still has unresolved conflicts. Resolve the ones in your write surface; report any other in out_of_scope_needs.',
  ownership: 'Paths outside this workstream\'s write surface were changed. Restore them to their original content; nothing was committed.',
  empty_diff: 'The worktree has no change. Edits usually landed somewhere else: check the absolute paths you wrote to.',
  gate: 'A gate failed, and failed again when it was run a second time. The full output of both runs is in the log.',
  gate_timeout: 'A gate ran past its time limit and was killed. The output so far is in the log.',
}

// The slots that bound concurrent gate runs, and how many there are for this run (0: no bound).
const GATE_SLOT = 'gate-slot'
function gateCap(run) {
  const n = Number(run.limits.gates_at_once ?? 0)
  return Number.isInteger(n) && n > 0 ? n : 0
}

async function check(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['ws'] })
  const run = openRun(ctx)
  const id = planWs(run, flags.ws).id
  const { root, runDir, plan, P } = run

  return withLockAsync(runDir, `check-${id}`, async () => {
    const started = Date.now()
    const ws = startedWs(run, id)
    const wt = ws.wt
    const n = ws.checks + 1
    if (n > run.limits.checks_per_ws) {
      throw refuse('checks_exhausted', `${id} has used all ${run.limits.checks_per_ws} checks`, { n: ws.checks, limit: run.limits.checks_per_ws })
    }
    if (!existsSync(P.guardBase)) throw refuse('not_initialized', 'guard-base.json is missing; run "init"')
    const base = ws.base_sha

    const rec = {
      ws: id, n, pass: false, kind: null, sha: revParse(wt, 'HEAD'), base_sha: base,
      changed: [], offenders: [], smells: {}, gates: [], user_changes: 0,
    }
    let log = ''
    const dir = ensureDir(P.wsDir(id))
    const detail = join(dir, `check-${n}.json`)
    const logPath = join(dir, `check-${n}.log`)

    // Every outcome, pass or fail, leaves the same record. `integrate` reads these files.
    const finish = (kind, extra = {}) => {
      rec.pass = kind === 'ok'
      rec.kind = kind
      Object.assign(rec, extra)
      if (!rec.pass) rec.message = CHECK_HINTS[kind] ?? null
      rec.log_path = logPath
      const seconds = Math.round((Date.now() - started) / 100) / 10
      writeFileAtomic(logPath, log || `no gate ran: ${kind}\n`)
      writeJsonAtomic(detail, rec)
      appendEvent(runDir, { ev: 'check', ws: id, n, pass: rec.pass, kind, sha: rec.sha, seconds, detail_path: detail })
      if (rec.pass) {
        return { sha: rec.sha, n, detail_path: detail, smells: rec.smells, ...(rec.flaky_gates ? { flaky_gates: rec.flaky_gates } : {}) }
      }
      return {
        kind, exit: 1, sha: rec.sha, n, detail_path: detail, offenders: rec.offenders.slice(0, 20),
        smells: rec.smells, message: rec.message, ...(rec.failed_gate ? { failed_gate: rec.failed_gate } : {}),
      }
    }

    // 1. Branch integrity: on its own branch, descending from its base, no stray git operation.
    const prog = inProgress(wt)
    const syncMerge = prog.mergeHead !== null && prog.mergeHead === base
    const branchNow = currentBranch(wt)
    const problems = []
    if (branchNow !== ws.branch) problems.push(`HEAD is on ${branchNow ?? 'a detached commit'}, not on ${ws.branch}`)
    if (prog.other.length) problems.push(`a git operation is in progress (${prog.other.join(', ')})`)
    if (prog.mergeHead !== null && !syncMerge) problems.push('a merge the script did not start is in progress')
    // During the sync merge HEAD is still the pre-merge commit; it joins the new base when the
    // merge is committed below.
    const mustDescendFrom = syncMerge ? run.baseSha : base
    if (!isAncestor(wt, mustDescendFrom, 'HEAD')) problems.push(`HEAD does not descend from ${short(mustDescendFrom)}`)
    // A file flagged assume-unchanged or skip-worktree can differ on disk without git seeing it:
    // the gates would then run against a tree that is not the commit being proved.
    const hidden = hiddenFromGit(wt)
    if (hidden.length) problems.push(`${hidden.length} file(s) are hidden from git by an index flag: ${hidden.slice(0, 5).join(', ')}`)
    if (problems.length) {
      log += `${problems.join('\n')}\n`
      return finish('branch_integrity', { problems })
    }

    // 2. Escape guard: did an edit meant for this worktree land in the user's checkout?
    const moved = compare(readJson(P.guardBase), root).changed
    const escaped = moved.filter((p) => allowed(plan, id, p))
    rec.user_changes = moved.length - escaped.length
    if (escaped.length) {
      log += `changed in ${root} since the run started, inside this workstream's surface:\n${escaped.join('\n')}\n`
      return finish('escape', { offenders: escaped })
    }

    // 3. Conflicts from a sync merge that this workstream may not resolve.
    const conflicted = syncMerge ? unmergedPaths(wt) : []
    const foreign = conflicted.filter((p) => !allowed(plan, id, p))
    if (foreign.length) {
      log += `conflicted and outside the write surface:\n${foreign.join('\n')}\n`
      return finish('conflict_unresolved', { offenders: foreign, changed: conflicted })
    }

    // 4. Ownership. The changed set is everything that differs from the base in the working tree
    // or in the index, plus untracked files. `--no-renames` makes a rename a delete plus an add,
    // so moving a file out of the surface cannot hide behind its old path.
    const changed = [...new Set([
      ...zList(gitOk(wt, ['diff', '--name-only', '--no-renames', '-z', base])),
      ...zList(gitOk(wt, ['diff', '--cached', '--name-only', '--no-renames', '-z', base])),
      ...zList(gitOk(wt, ['ls-files', '--others', '--exclude-standard', '-z'])),
    ])].sort()
    rec.changed = changed
    const { offenders } = partition(plan, id, changed)
    if (offenders.length) {
      log += `outside the write surface of ${id}:\n${offenders.join('\n')}\n`
      return finish('ownership', { offenders })
    }

    // 5. Nothing changed and nothing committed: the usual signature of edits that landed elsewhere.
    const ahead = Number(gitOk(wt, ['rev-list', '--count', `${base}..HEAD`]))
    if (changed.length === 0 && ahead === 0 && !syncMerge) return finish('empty_diff')

    // 6. Stage exactly the allowed paths and commit.
    const unresolved = conflicted.filter((p) => hasConflictMarkers(join(wt, p)))
    if (unresolved.length) {
      log += `conflict markers still present:\n${unresolved.join('\n')}\n`
      return finish('conflict_unresolved', { offenders: unresolved })
    }
    const toStage = wtStatus(wt).filter((r) => r.xy === '??' || r.xy[1] !== ' ' || conflicted.includes(r.path)).map((r) => r.path)
    const stray = toStage.filter((p) => !allowed(plan, id, p))
    if (stray.length) { // cannot happen when step 4 passed; never stage on an assumption
      log += `outside the write surface of ${id}:\n${stray.join('\n')}\n`
      return finish('ownership', { offenders: stray })
    }
    if (toStage.length) {
      // Literal pathspecs on stdin: a file named "a*.ts" must not match its neighbours, and a
      // long list must not overflow the command line.
      const add = git(wt, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: toStage.join('\0') })
      if (add.code !== 0) throw envFail('git_failed', `git add failed in ${wt}: ${tail(add.stderr, 400)}`)
    }
    const staged = git(wt, ['diff', '--cached', '--quiet']).code !== 0
    if (staged || syncMerge) {
      const commit = git(wt, [...NO_SIGN, 'commit', '-q', '--no-verify', '-m', `wip(${id}): check ${n}`])
      if (commit.code !== 0) throw envFail('git_failed', `git commit failed in ${wt}: ${tail(commit.stderr || commit.stdout, 400)}`)
    }
    rec.sha = revParse(wt, 'HEAD')

    // 7. Smells in what this workstream added.
    rec.smells = countSmells(gitOk(wt, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', base, rec.sha]))

    // 8. Gates, run by the script in the worktree. An agent's "the gates pass" is not evidence.
    // `gates_at_once` bounds how many checks run their gates at the same moment, whatever the
    // number of builders: a builder mostly reads and edits, and it is the gates that load the
    // machine. 0 means no bound.
    const gateIds = gatesFor(plan, id)
    const gateOpts = { cwd: wt, env: slotEnv(plan, ws.slot), timeoutSeconds: run.limits.gate_timeout_seconds }
    const cap = gateCap(run)
    let g = await withSlotAsync(runDir, GATE_SLOT, cap, () => runGates(plan, gateIds, gateOpts))
    log += g.output
    const asRecord = (r, extra = {}) => ({ id: r.id, cmd: r.cmd, exit: r.exit, seconds: r.seconds, ...extra })
    rec.gates = g.results.map((r) => asRecord(r))
    // A red gate is run once more, and this time with every gate slot held, so that no other
    // check's gates run beside it. Green on the rerun means the gate is unstable under load or by
    // chance: the check passes, and the run records which gate it was. Red twice is a red check.
    // A gate that ran out of time is not run again: that would cost a second time limit.
    if (!g.pass && !g.timed_out && (run.limits.check_reruns ?? 0) > 0) {
      const first = g.failed
      const again = await withAllSlotsAsync(runDir, GATE_SLOT, cap, () => runGates(plan, gateIds.slice(gateIds.indexOf(first)), gateOpts))
      log += `--- rerun from ${first}, with no other gate running ---\n${again.output}`
      rec.gates.push(...again.results.map((r) => asRecord(r, { rerun: true })))
      if (again.pass) {
        rec.flaky_gates = [first]
        appendEvent(runDir, { ev: 'flaky_gate', gate: first, where: 'check', ws: id, sha: rec.sha })
      }
      g = again
    }
    if (!g.pass) return finish(g.timed_out ? 'gate_timeout' : 'gate', { failed_gate: g.failed })
    return finish('ok')
  })
}

// ---------------------------------------------------------------------------------------------
// verdict
// ---------------------------------------------------------------------------------------------

async function verdict(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['ws', 'sha', 'file'], bool: ['pass', 'fail'] })
  if (Boolean(flags.pass) === Boolean(flags.fail)) throw bad('bad_flag', 'verdict needs exactly one of --pass and --fail')
  if (!flags.sha) throw bad('bad_flag', 'verdict needs --sha <sha>')
  const run = openRun(ctx)
  const id = planWs(run, flags.ws).id
  const pass = Boolean(flags.pass)
  const detailIn = flags.file ? readJson(resolve(ctx.cwd, flags.file)) : null
  const ws = requireInitialized(run).workstreams[id] ?? {}
  const sha = revParse(run.root, flags.sha) ?? flags.sha
  if (!evidenceFor(run, id, sha).check) {
    throw refuse('no_passing_check', `${id} has no passing check for ${short(sha)}`)
  }
  const tip = revParse(run.root, `refs/heads/${ws.branch ?? names.wsBranch(run.slug, id)}`)
  if (tip !== sha) {
    throw refuse('stale_sha', `${short(sha)} is not the tip of ${id}'s branch (${short(tip)})`, { tip })
  }
  const path = join(ensureDir(run.P.wsDir(id)), `verdict-${sha}.json`)
  writeJsonAtomic(path, { ws: id, sha, pass, detail: detailIn })
  // A merged workstream is finished: a late or repeated verdict must not move its state.
  if (mergedMap(run).has(id)) return { sha, pass, path, already: true }
  appendEvent(run.runDir, { ev: 'verdict', ws: id, sha, pass })
  return { sha, pass, path }
}

// ---------------------------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------------------------

async function sync(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['ws'] })
  const run = openRun(ctx)
  const id = planWs(run, flags.ws).id
  const { root, runDir } = run
  return withLock(runDir, `check-${id}`, () => {
    const ws = startedWs(run, id)
    const wt = ws.wt
    const tip = revParse(root, run.intRef)
    if (!tip) throw refuse('not_initialized', 'the integration branch is missing')
    const conflictResult = (already) => ({
      kind: 'conflict', exit: 1, clean: false, conflicted: unmergedPaths(wt), base_sha: tip,
      ...(already ? { already: true } : {}),
    })
    // Repeating a sync whose conflicts are still open reports them again and changes nothing.
    const prog = inProgress(wt)
    if (prog.mergeHead === tip && ws.base_sha === tip) return conflictResult(true)
    if (prog.mergeHead !== null || prog.other.length) {
      throw refuse('dirty', `${id}'s worktree is in the middle of a git operation; run "check" first`)
    }
    if (wtStatus(wt).length) throw refuse('dirty', `${id}'s worktree has uncommitted changes; run "check" first`)

    // After the merge, the worktree's difference from the integration tip is exactly this
    // workstream's own work, so the tip becomes the base that ownership is measured against.
    const moveBase = (clean) => appendEvent(runDir, { ev: 'synced', ws: id, clean, base_sha: tip })
    if (isAncestor(wt, tip, 'HEAD')) {
      if (ws.base_sha === tip) return { clean: true, conflicted: [], base_sha: tip, already: true }
      moveBase(true)
      return { clean: true, conflicted: [], base_sha: tip }
    }
    const merge = git(wt, [...NO_SIGN, 'merge', '--no-edit', '--no-verify', tip])
    if (merge.code === 0) {
      moveBase(true)
      return { clean: true, conflicted: [], base_sha: tip }
    }
    if (unmergedPaths(wt).length === 0) {
      // Not a conflict (an ignored file in the way, a broken object store): leave nothing behind.
      if (inProgress(wt).mergeHead !== null) git(wt, ['merge', '--abort'])
      throw envFail('merge_failed', `git merge failed in ${wt}: ${tail(merge.stderr || merge.stdout, 400)}`)
    }
    moveBase(false)
    return conflictResult(false)
  }, lockOpts())
}

// ---------------------------------------------------------------------------------------------
// next · status
// ---------------------------------------------------------------------------------------------

// Status of every workstream with git's answer laid over the state's: a trailer commit means merged.
function effectiveStatuses(run, state) {
  const merged = mergedMap(run)
  const status = {}
  for (const id of planIds(run.plan)) status[id] = merged.has(id) ? 'merged' : (state.workstreams[id]?.status ?? 'pending')
  return { merged, status }
}

async function next(ctx) {
  parseArgs(ctx.argv, {})
  const run = openRun(ctx)
  const { merged, status } = effectiveStatuses(run, requireInitialized(run))
  const deps = run.plan.computed?.deps_effective ?? {}
  const out = { ready: [], running: [], waiting: [], blocked: [] }
  for (const id of planIds(run.plan)) {
    const st = status[id]
    if (['building', 'checked', 'validated', 'rejected'].includes(st)) out.running.push(id)
    if (st !== 'pending') continue
    const unmerged = (deps[id] ?? []).filter((d) => !merged.has(d))
    if (unmerged.length === 0) out.ready.push(id)
    else if (unmerged.some((d) => FINAL_STATUS.has(status[d]))) out.blocked.push(id) // a dependency ended without merging
    else out.waiting.push(id)
  }
  return { ...out, finished: out.ready.length === 0 && out.running.length === 0 }
}

async function status(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['ws'] })
  const run = openRun(ctx)
  const state = readState(run.runDir)
  const { status: eff } = effectiveStatuses(run, state)
  if (flags.ws !== undefined) {
    const id = planWs(run, flags.ws).id
    const ws = state.workstreams[id] ?? {}
    const tip = ws.branch ? revParse(run.root, `refs/heads/${ws.branch}`) : null
    return {
      id, status: eff[id], kind: ws.kind ?? null, wt: ws.wt ?? null, branch: ws.branch ?? null,
      base_sha: ws.base_sha ?? null,
      // A checked SHA that is no longer the branch tip is not something to validate.
      checked_sha: ws.checked_sha && ws.checked_sha === tip ? ws.checked_sha : '',
      verdict_sha: ws.verdict_sha ?? '',
      detail_path: ws.detail_path ?? null, slot: ws.slot ?? null, checks: ws.checks ?? 0, rounds: ws.rounds ?? 0,
    }
  }
  const counts = {}
  const workstreams = planIds(run.plan).map((id) => {
    counts[eff[id]] = (counts[eff[id]] ?? 0) + 1
    return { id, status: eff[id], kind: eff[id] === 'merged' ? null : (state.workstreams[id]?.kind ?? null) }
  })
  // Every check that found an edit in the user's checkout. The script never repairs that
  // checkout, so the orchestrator has to be able to tell the user which files were written.
  const escapes = readEvents(run.runDir)
    .filter((e) => e.ev === 'check' && e.kind === 'escape')
    .map((e) => ({ ws: e.ws, n: e.n ?? null, detail_path: e.detail_path ?? null }))
  return {
    run: { status: state.run.status, started_ms: state.run.started_ms, finished_ms: state.run.finished_ms },
    counts, workstreams, escapes,
    integration_sha: revParse(run.root, run.intRef) ?? state.integration_sha ?? null,
  }
}

// ---------------------------------------------------------------------------------------------
// args · record · resume
// ---------------------------------------------------------------------------------------------

const ARGS_SPEC = { str: ['k', 'workers', 'hold'], bool: ['retry-failed'] }

// What the scheduler reported for a workstream that stopped: kept so that a later builder is told
// what the last validator found, and not only the builders of the same scheduler run.
const lastResultPath = (run, id) => join(run.P.wsDir(id), 'last-result.json')
const textList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map(String) : [])
const MAX_CARRIED = 12
const MAX_CARRIED_CHARS = 4000

// The findings a retried workstream starts with: the last validator's, when its attempts ran out.
function carriedFindings(run, id) {
  const last = readJsonIfExists(lastResultPath(run, id))
  if (last?.status !== 'failed') return []
  return textList(last.findings).slice(0, MAX_CARRIED).map((f) => (f.length > MAX_CARRIED_CHARS ? `${f.slice(0, MAX_CARRIED_CHARS)} …` : f))
}

// `--hold WS-a,WS-b`: the workstreams named, and every workstream that depends on one of them.
// They are left out of the scheduler's input and keep their state, so the rest of the run can go
// on while the user decides about them.
function heldIds(plan, flag) {
  if (flag === undefined) return new Set()
  const named = String(flag).split(',').map((x) => x.trim()).filter(Boolean)
  if (!named.length) throw bad('bad_flag', '--hold takes workstream ids separated by commas')
  const known = new Set(planIds(plan))
  for (const id of named) {
    assertWsId(id)
    if (!known.has(id)) throw refuse('unknown_ws', `workstream ${id} is not part of this run`)
  }
  const deps = plan.computed?.deps_effective ?? {}
  const held = new Set(named)
  let grew = true
  while (grew) {
    grew = false
    for (const id of known) {
      if (!held.has(id) && (deps[id] ?? []).some((d) => held.has(d))) { held.add(id); grew = true }
    }
  }
  return held
}

const shq = (s) => (/^[A-Za-z0-9_/.:=@%+,-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`)

// Write workflow-args.json (references/execution.md, "Scheduler input").
// `stages` (resume only) marks workstreams found past building: Map(id -> {stage, sha, interrupted}).
function writeArgs(run, flags, { stages = new Map(), startEvent = true } = {}) {
  const { plan, runDir, P } = run
  let state = requireInitialized(run)
  const workers = flags.workers ?? 'auto'
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(workers)) throw bad('bad_flag', `--workers takes auto, inherit or a model name, got: ${workers}`)
  let concurrency
  if (flags.k !== undefined) {
    concurrency = Number(flags.k)
    if (!Number.isInteger(concurrency) || concurrency < 1) throw bad('bad_flag', `--k takes a positive integer, got: ${flags.k}`)
  } else {
    concurrency = readJsonIfExists(P.approval)?.k ?? plan.computed?.schedule?.chosen_k ?? 1
  }

  const merged = mergedMap(run)
  const ids = planIds(plan)
  const done = ids.filter((id) => merged.has(id))
  const order = plan.computed?.priority ?? []
  const held = heldIds(plan, flags.hold)
  const workstreams = []
  for (const id of ids) {
    if (merged.has(id)) continue
    if (held.has(id)) continue
    const st = state.workstreams[id]?.status ?? 'pending'
    const stopped = st === 'failed' || st === 'parked'
    if (stopped && !flags['retry-failed']) continue
    // A workstream that is scheduled again starts from "pending": `next` and the slot allocator
    // read that status. `blocked` and `skipped` never ran, so they are always scheduled again.
    if (stopped || st === 'blocked' || st === 'skipped') {
      state = appendEvent(runDir, { ev: 'reconciled', ws: id, set: { status: 'pending', kind: null }, why: `was ${st}` })
    }
    const ws = plan.workstreams.find((w) => w.id === id)
    const tier = plan.computed?.tiers?.[id] ?? {}
    let build = tier.build ?? null
    let validate = tier.validate ?? null
    if (workers === 'inherit') { build = null; validate = null } else if (workers !== 'auto') {
      build = { model: workers, effort: tier.build?.effort ?? 'medium' }
    }
    const at = order.indexOf(id)
    const findings = st === 'failed' ? carriedFindings(run, id) : []
    workstreams.push({
      id,
      deps: plan.computed?.deps_effective?.[id] ?? [],
      exclusive: ws.exclusive ?? [],
      priority: ids.length - (at === -1 ? ids.length : at),
      build, validate,
      brief: P.brief(id),
      validateBrief: P.validateBrief(id),
      ...(findings.length ? { findings } : {}),
      ...(stages.get(id) ?? {}),
    })
  }
  const heldOpen = [...held].filter((id) => !merged.has(id)).sort(natCmp)
  const L = run.limits
  writeJsonAtomic(P.workflowArgs, {
    cli: `node ${shq(SWARM_PATH)} --run ${shq(runDir)}`,
    slug: run.slug,
    concurrency,
    done,
    limits: { build: L.build_attempts, integrate: L.integrate_rounds, maxFailures: L.max_failures, batch: L.batch },
    courier: { ...ROSTER.courier, timeoutMs: 590000 },
    workstreams,
    // Not read by the scheduler. `record` reads it: a run with held workstreams is not finished.
    ...(heldOpen.length ? { held: heldOpen } : {}),
  })
  if (startEvent) {
    appendEvent(runDir, { ev: 'run_started', concurrency, workers, workstreams: workstreams.length, done: done.length })
  }
  return {
    path: P.workflowArgs, concurrency, workstreams: workstreams.length, done: done.length,
    ...(heldOpen.length ? { held: heldOpen } : {}),
  }
}

async function args(ctx) {
  const { flags } = parseArgs(ctx.argv, ARGS_SPEC)
  return writeArgs(openRun(ctx), flags)
}

const RESULT_STATUS = new Set(['merged', 'failed', 'parked', 'blocked', 'skipped'])

async function record(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['results'] })
  if (!flags.results) throw bad('bad_flag', 'record needs --results <json-file>')
  const run = openRun(ctx)
  requireInitialized(run)
  const file = readJson(resolve(ctx.cwd, flags.results))
  const results = file?.results
  if (!Array.isArray(results)) throw bad('bad_results', `${flags.results} has no "results" array`)
  const known = new Set(planIds(run.plan))
  for (const r of results) {
    if (!known.has(r?.id)) throw bad('bad_results', `result for an unknown workstream: ${r?.id}`)
    if (!RESULT_STATUS.has(r.status)) throw bad('bad_results', `${r.id} has an unknown status: ${r.status}`)
  }
  const merged = mergedMap(run)
  const counts = {}
  const count = (name) => { counts[name] = (counts[name] ?? 0) + 1 }
  for (const r of results) {
    if (merged.has(r.id)) {
      // The branch is the record of a merge. A driver that lost the courier's answer may report
      // "failed" for a workstream that did merge; git wins.
      count('merged')
      if (readState(run.runDir).workstreams[r.id]?.status !== 'merged') {
        appendEvent(run.runDir, {
          ev: 'reconciled', ws: r.id, why: 'trailer commit on the integration branch',
          set: { status: 'merged', kind: null, integration_commit: merged.get(r.id).commit },
        })
      }
    } else if (r.status === 'merged') {
      count('unconfirmed') // reported merged with no trailer commit: nothing is recorded for it
    } else {
      count(r.status)
      appendEvent(run.runDir, { ev: 'ws_final', ws: r.id, status: r.status, kind: r.kind ?? r.reason ?? null })
      if (r.status === 'failed' || r.status === 'parked') {
        const kept = {
          status: r.status, kind: r.kind ?? r.reason ?? null, attempts: r.attempts ?? null,
          findings: textList(r.findings), questions: textList(r.questions),
        }
        if (kept.findings.length || kept.questions.length) writeJsonAtomic(join(ensureDir(run.P.wsDir(r.id)), 'last-result.json'), kept)
      }
    }
  }
  // Workstreams that `resume --hold` left out of this scheduler run still wait for the user.
  const held = textList(readJsonIfExists(run.P.workflowArgs)?.held).filter((id) => known.has(id) && !merged.has(id))
  const parkedIds = results.filter((r) => r.status === 'parked' && !merged.has(r.id)).map((r) => r.id)
  const paused = parkedIds.length > 0 || held.length > 0
  if (paused) appendEvent(run.runDir, { ev: 'run_paused', parked: parkedIds, ...(held.length ? { held } : {}) })
  else appendEvent(run.runDir, { ev: 'run_finished', drained: file.draining ?? null })
  return { counts, run: paused ? 'paused' : 'finished', ...(held.length ? { held } : {}) }
}

// The integration worktree is script-owned scratch: whatever a crashed `integrate` left in it is
// thrown away and it goes back to the branch tip. The branch itself is never rewound.
function resetIntegrationWorktree(run, tip) {
  const { intWt } = run
  const recreated = ensureIntegrationWorktree(run, tip)
  const prog = inProgress(intWt)
  if (prog.mergeHead !== null) git(intWt, ['merge', '--abort'])
  if (prog.other.includes('CHERRY_PICK_HEAD')) git(intWt, ['cherry-pick', '--abort'])
  if (prog.other.includes('REVERT_HEAD')) git(intWt, ['revert', '--abort'])
  if (prog.other.some((o) => o.startsWith('rebase'))) git(intWt, ['rebase', '--abort'])
  // `reset --hard` moves whatever HEAD points at. Detach first, so it can never move a branch.
  if (currentBranch(intWt) !== null) gitOk(intWt, ['checkout', '-f', '--detach', tip])
  gitOk(intWt, ['reset', '--hard', tip])
  gitOk(intWt, ['clean', '-fd'])
  if (recreated) {
    ensureProvisioned(run, {
      wt: intWt, sourceDir: run.root, slot: 0,
      strategy: readState(run.runDir).provision ?? detectProvision(run.plan, run.root),
    })
  }
}

async function resume(ctx) {
  const { flags } = parseArgs(ctx.argv, ARGS_SPEC)
  const run = openRun(ctx)
  const { root, runDir, plan } = run
  const ids = planIds(plan)

  // 1. Locks whose owner process is gone.
  const brokenLocks = breakStaleLocks(runDir, [
    'state', 'init', 'start', 'integrate', 'canary', ...ids.map((id) => `check-${id}`),
    ...slotNames(GATE_SLOT, gateCap(run)),
  ])

  let state = requireInitialized(run)
  const tip = revParse(root, run.intRef)
  if (!tip) throw refuse('run_corrupt', `the integration branch ${run.intBranch} does not exist`, { corrupt: [{ ws: null, missing: [run.intBranch] }] })
  const merged = mergedMap(run)

  // Refuse before changing anything: a workstream in flight whose worktree or branch is gone.
  const tips = new Map()
  const corrupt = []
  for (const id of ids) {
    const ws = state.workstreams[id]
    if (!ws || merged.has(id) || ws.status === 'pending' || FINAL_STATUS.has(ws.status)) continue
    const missing = []
    if (!ws.wt || !existsSync(ws.wt) || !findWorktree(root, ws.wt)) missing.push(ws.wt ?? 'worktree')
    const branchTip = ws.branch ? revParse(root, `refs/heads/${ws.branch}`) : null
    if (!branchTip) missing.push(ws.branch ?? 'branch')
    if (missing.length) corrupt.push({ ws: id, missing })
    else tips.set(id, branchTip)
  }
  if (corrupt.length) {
    throw refuse('run_corrupt', `the state names a worktree or branch that no longer exists (${corrupt.map((c) => c.ws).join(', ')}); start over with --force`, { corrupt })
  }

  // 2. The integration worktree, under the lock a live `integrate` would hold.
  withLock(runDir, 'integrate', () => resetIntegrationWorktree(run, tip), lockOpts())

  // 3. Each workstream, from git.
  const reconciled = []
  const stages = new Map()
  const set = (id, from, fields, why) => {
    state = appendEvent(runDir, { ev: 'reconciled', ws: id, set: fields, why })
    reconciled.push({ id, from, to: fields.status })
  }
  for (const id of ids) {
    const ws = state.workstreams[id] ?? { status: 'pending' }
    const from = ws.status
    const trailer = merged.get(id)
    if (trailer) {
      if (from !== 'merged') set(id, from, { status: 'merged', kind: null, integration_commit: trailer.commit }, 'trailer commit on the integration branch')
      continue
    }
    if (from === 'merged') {
      // The state is ahead of the branch. Git wins: the work has to go through the queue again.
      const branchTip = ws.branch ? revParse(root, `refs/heads/${ws.branch}`) : null
      const usable = branchTip && ws.wt && existsSync(ws.wt) && findWorktree(root, ws.wt)
      if (usable) tips.set(id, branchTip)
      else { set(id, from, { status: 'pending', kind: null, integration_commit: null }, 'no trailer commit and no worktree'); continue }
    } else if (from === 'pending' || from === 'rejected' || FINAL_STATUS.has(from)) {
      continue // failed and parked stay unless --retry-failed, which `args` applies below
    }
    const branchTip = tips.get(id)
    const ev = evidenceFor(run, id, branchTip)
    let target
    if (ev.check && ev.verdict === 'pass') {
      target = { status: 'validated', checked_sha: branchTip, verdict_sha: branchTip, kind: null }
      stages.set(id, { stage: 'merge', sha: branchTip })
    } else if (ev.check && ev.verdict === null) {
      target = { status: 'checked', checked_sha: branchTip, verdict_sha: null, kind: null }
      stages.set(id, { stage: 'validate', sha: branchTip })
    } else {
      target = { status: 'building', checked_sha: null, verdict_sha: null }
    }
    const diff = Object.fromEntries(Object.entries(target).filter(([k, v]) => (ws[k] ?? null) !== v))
    if (from === 'merged') diff.integration_commit = null
    if (Object.keys(diff).length) set(id, from, { ...diff, status: target.status }, 'evidence on disk for the branch tip')
    if (from === 'building' && target.status === 'building' && wtStatus(ws.wt).length > 0) {
      // Uncommitted work is kept byte for byte: nothing here writes to the worktree. The first two
      // interrupts are recorded; after that the status is left as it is.
      if ((ws.interrupts ?? 0) < 2) {
        state = appendEvent(runDir, { ev: 'ws_interrupted', ws: id })
        reconciled.push({ id, from, to: 'building', interrupted: true })
      }
      stages.set(id, { interrupted: true })
    }
  }

  appendEvent(runDir, { ev: 'run_resumed', reconciled: reconciled.length, broken_locks: brokenLocks })
  // 4. The scheduler's input for what remains. A run that never started gets its start recorded.
  const written = writeArgs(run, flags, { stages, startEvent: state.run.started_ms === null })
  // Stdout stays small; every correction is in events.jsonl.
  return { reconciled: reconciled.slice(0, 20), reconciled_total: reconciled.length, ...written }
}

export const commands = {
  baseline,
  preflight,
  init,
  doctor,
  args,
  start,
  exec: execCmd,
  check,
  verdict,
  sync,
  next,
  status,
  record,
  resume,
}
