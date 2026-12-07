// The merge queue's one command (`integrate`), the final gate, and cleanup.
//
// Everything that changes files happens in the integration worktree, on a detached HEAD. The
// integration branch only ever moves forward, by compare-and-swap, to a commit whose fast gate was
// green. The user's checkout is never the working directory of a command that changes anything.
// Nothing an agent reported is trusted: a candidate needs a passing check file and a passing
// verdict file for the exact SHA, and that SHA must still be the tip of its branch.
import {
  existsSync, readFileSync, readdirSync, realpathSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { runCommand, runGates, slotEnv } from './gates.mjs'
import {
  TRAILER, git, gitOk, listWorktrees, names, revParse,
} from './git.mjs'
import { withLock, withLockAsync } from './lock.mjs'
import {
  PROVISION_LOCK, depPathspecs, runSetup, writeProvisionedCommit,
} from './provision.mjs'
import {
  appendEvent, loadPlan, paths, readState,
} from './state.mjs'
import {
  bad, ensureDir, envFail, natCmp, parseArgs, readJsonIfExists, refuse, tail,
  writeFileAtomic, writeJsonAtomic,
} from './util.mjs'

const LOCK = 'integrate'
const DEFAULT_BUDGET_SECONDS = 480
const CANDIDATE = /^(WS-(?:0|[1-9][0-9]{0,3}))@([0-9a-fA-F]{7,40})$/
// Conventional-commit type per workstream kind; anything unlisted is a feature.
const COMMIT_TYPE = { feature: 'feat', refactor: 'refactor', test: 'test', docs: 'docs', deps: 'chore' }

// ---- shared plumbing

function loadRun(ctx) {
  if (!ctx.runDir) throw bad('no_run', `${ctx.command} needs --run <run-dir>`)
  const runDir = ctx.runDir
  const plan = loadPlan(runDir)
  const state = readState(runDir)
  const slug = plan.run.slug
  const root = state.project_root
    ?? readJsonIfExists(paths(runDir).intake)?.project_root
    ?? resolve(runDir, '..', '..')
  return {
    runDir, plan, slug, root,
    base: plan.run.base_sha,
    ref: names.integrationRef(slug),
    iwt: names.integrationWorktree(root, slug),
  }
}

const real = (p) => { try { return realpathSync(p) } catch { return p } }

function findWorktree(root, path) {
  const want = real(path)
  return listWorktrees(root).find((w) => real(w.path) === want) ?? null
}

// The integration branch and its worktree must both be there. Returns the branch tip.
function requireIntegration(run) {
  if (!existsSync(run.root)) throw envFail('project_missing', `project directory ${run.root} does not exist`)
  const tip = revParse(run.root, run.ref)
  if (!tip) throw refuse('not_initialized', `${run.ref} does not exist; run "init" first`)
  if (!existsSync(run.iwt) || !findWorktree(run.root, run.iwt)) {
    throw envFail('integration_worktree_missing', `the integration worktree ${run.iwt} is missing; run "resume"`)
  }
  return tip
}

// Put the script-owned worktree at `sha`: detached, no merge in progress, no stray files.
// `reset --hard` with no commit clears a half-applied merge without moving any ref, so a branch
// that someone checked out here by hand is left where it was before HEAD is detached.
function resetWorktree(wt, sha) {
  git(wt, ['merge', '--abort']) // fails when no merge is in progress, which is the usual case
  gitOk(wt, ['reset', '-q', '--hard'])
  gitOk(wt, ['checkout', '-q', '-f', '--detach', sha])
  gitOk(wt, ['clean', '-fdq']) // ignored files (installed dependencies) stay
}

// Every commit of this run on the integration branch, oldest first: [{commit, ws, source}].
// `ws` is null for a commit without the trailers.
function trailerLog(cwd, base, tip) {
  const fmt = `%H%x1f%(trailers:key=${TRAILER.ws},valueonly,separator=%x1e)%x1f%(trailers:key=${TRAILER.source},valueonly,separator=%x1e)%x1d`
  const out = gitOk(cwd, ['log', '--reverse', '--first-parent', `--format=${fmt}`, `${base}..${tip}`])
  const rows = []
  for (const rec of out.split('\x1d')) {
    const [commit, ws, source] = rec.replace(/^\n+/, '').split('\x1f')
    if (!commit) continue
    rows.push({
      commit: commit.trim(),
      ws: (ws ?? '').split('\x1e')[0].trim() || null,
      source: (source ?? '').split('\x1e')[0].trim() || null,
    })
  }
  return rows
}

// Gate results are only meaningful when the installed dependencies match the tree under test.
// The worktree is provisioned for one commit at a time; before a gate runs at another commit, the
// setup commands run again when a lockfile or manifest hotspot differs between the two.
function provisioner(runDir, plan, wt, at) {
  const setup = plan.environment?.setup ?? []
  const depPaths = depPathspecs(plan)
  let provisioned = at
  return {
    // -> null when the worktree is provisioned for `commit`, else the reason setup failed.
    async ensure(commit) {
      if (!setup.length || !depPaths.length || commit === provisioned) return null
      if (provisioned && git(wt, ['diff', '--quiet', provisioned, commit, '--', ...depPaths]).code === 0) return null
      provisioned = null // unknown until setup finishes
      // `start` clones dependency directories from this worktree. The provision lock keeps a clone
      // from copying a half-installed directory, and provisioned.json tells it which commit the
      // installed dependencies belong to (null while an install runs, or after one failed).
      return withLockAsync(runDir, PROVISION_LOCK, async () => {
        writeProvisionedCommit(runDir, null)
        try {
          await runSetup(plan, wt, 0)
        } catch (e) {
          // runSetup attaches the whole transcript as `fullOutput`; the message alone names the command.
          return `setup failed at ${commit}: ${e?.message ?? e}\n${e?.fullOutput ?? JSON.stringify(e?.extra ?? {})}`
        }
        provisioned = commit
        writeProvisionedCommit(runDir, commit)
        return null
      })
    },
  }
}

function tryJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function hasPassingCheck(runDir, id, sha) {
  const dir = paths(runDir).wsDir(id)
  if (!existsSync(dir)) return false
  return readdirSync(dir).some((f) => {
    if (!/^check-\d+\.json$/.test(f)) return false
    const j = tryJson(join(dir, f))
    return !!j && j.pass === true && j.sha === sha && (j.ws ?? id) === id
  })
}

function hasPassingVerdict(runDir, id, sha) {
  const j = tryJson(join(paths(runDir).wsDir(id), `verdict-${sha}.json`))
  return !!j && j.pass === true && (j.sha ?? sha) === sha && (j.ws ?? id) === id
}

// ws/<id>/integrate-<k>.json: why a candidate was rejected, with the conflict or gate output.
function writeDetail(runDir, id, body) {
  const dir = ensureDir(paths(runDir).wsDir(id))
  const last = readdirSync(dir)
    .map((f) => /^integrate-(\d+)\.json$/.exec(f))
    .reduce((max, m) => (m ? Math.max(max, Number(m[1])) : max), 0)
  const path = join(dir, `integrate-${last + 1}.json`)
  writeJsonAtomic(path, body)
  return path
}

// ---- integrate

function parseCandidates(positionals, plan) {
  if (!positionals.length) throw bad('no_candidates', 'integrate needs at least one <WS-n>@<sha>')
  const known = new Set((plan.workstreams ?? []).map((w) => w.id))
  const byId = new Map()
  for (const arg of positionals) {
    const m = CANDIDATE.exec(arg)
    if (!m) throw bad('bad_candidate', `not a <WS-n>@<sha> candidate: ${arg}`)
    const [, id, hex] = m
    const sha = hex.toLowerCase()
    if (!known.has(id)) throw bad('unknown_ws', `workstream ${id} is not in the plan`)
    if (byId.has(id) && byId.get(id) !== sha) {
      throw bad('duplicate_candidate', `${id} is listed with two different SHAs`)
    }
    byId.set(id, sha)
  }
  return [...byId].map(([id, sha]) => ({ id, sha })).sort((a, b) => natCmp(a.id, b.id))
}

function budgetSeconds() {
  const raw = process.env.SWARM_INTEGRATE_BUDGET_SECONDS
  if (raw === undefined || raw.trim() === '') return DEFAULT_BUDGET_SECONDS
  const n = Number(raw) // "0" is a real budget, so no `||` fallback here
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_BUDGET_SECONDS
}

function commitMessage(plan, slug, cand) {
  const ws = (plan.workstreams ?? []).find((w) => w.id === cand.id)
  const type = COMMIT_TYPE[ws?.kind] ?? 'feat'
  const title = String(ws?.title ?? cand.id).replace(/\s+/g, ' ').trim()
  return `${type}: ${title} (${cand.id})\n\n${TRAILER.run}: ${slug}\n${TRAILER.ws}: ${cand.id}\n${TRAILER.source}: ${cand.sha}\n`
}

async function integrateLocked(run, candidates, deadline) {
  const { runDir, plan, slug, root, ref, iwt, base } = run
  const pre = requireIntegration(run)
  // Checked up front so that a later commit failure can only mean a hook refused the candidate.
  if (git(iwt, ['var', 'GIT_COMMITTER_IDENT']).code !== 0) {
    throw envFail('git_identity', 'git has no committer identity (user.name / user.email) for the integration worktree')
  }
  appendEvent(runDir, { ev: 'integrate_started', ids: candidates.map((c) => c.id) })
  const state = readState(runDir)

  const merged = []
  const alreadyMerged = []
  const rejected = []
  const flaky = []
  const spent = () => Date.now() >= deadline

  // A deferred candidate was not judged, so it gets no event and keeps its status.
  const reject = (cand, kind, detail = {}) => {
    let detailPath = null
    if (kind !== 'deferred') {
      detailPath = writeDetail(runDir, cand.id, { id: cand.id, kind, sha: cand.sha, ...detail })
      appendEvent(runDir, { ev: 'rejected', ws: cand.id, kind, detail_path: detailPath })
    }
    rejected.push({ id: cand.id, kind, detail_path: detailPath })
  }

  // 1. Preconditions, read from disk and from git. No git state changes yet.
  const history = trailerLog(root, base, pre)
  const queue0 = []
  for (const cand of candidates) {
    cand.sha = revParse(root, cand.sha) ?? cand.sha // a unique abbreviation becomes the full SHA
    const done = history.find((c) => c.ws === cand.id && c.source === cand.sha)
    if (done) {
      // The trailer is the fact. When a crash lost the event, the state is corrected from git.
      if (state.workstreams?.[cand.id]?.status !== 'merged') {
        appendEvent(runDir, { ev: 'integrated', ws: cand.id, commit: done.commit, source: cand.sha, integration_sha: pre })
      }
      merged.push(cand.id)
      alreadyMerged.push(cand.id)
      continue
    }
    const branch = state.workstreams?.[cand.id]?.branch ?? names.wsBranch(slug, cand.id)
    if (!hasPassingCheck(runDir, cand.id, cand.sha)) {
      reject(cand, 'no_passing_check', { message: `no ws/${cand.id}/check-<n>.json with pass: true for this SHA` })
    } else if (!hasPassingVerdict(runDir, cand.id, cand.sha)) {
      reject(cand, 'no_verdict', { message: `no ws/${cand.id}/verdict-${cand.sha}.json with pass: true` })
    } else if (revParse(root, `refs/heads/${branch}`) !== cand.sha) {
      reject(cand, 'stale_sha', { message: `the SHA is not the tip of ${branch}`, branch_tip: revParse(root, `refs/heads/${branch}`) })
    } else queue0.push(cand)
  }

  const gateIds = [...new Set(plan.gates?.post_merge_fast ?? [])]
  const runOpts = { cwd: iwt, env: slotEnv(plan, 0), timeoutSeconds: plan.run?.limits?.gate_timeout_seconds }
  const regenerate = plan.integration?.regenerate ?? []
  const prov = provisioner(run.runDir, plan, iwt, pre)
  let good = pre // the integration branch tip, as this call last saw or moved it

  // Stage what a regenerate command wrote, deletions included. Only the declared outputs: nothing
  // else a command leaves behind reaches the commit. -> null, or why an output could not be staged.
  const stageOutputs = (outputs) => {
    for (const out of outputs ?? []) {
      const tracked = git(iwt, ['ls-files', '--error-unmatch', '--', out]).code === 0
      if (!tracked && !existsSync(join(iwt, out))) continue // the command had nothing to write here
      const a = git(iwt, ['add', '-A', '--', out])
      if (a.code !== 0) return `git add ${out}: ${a.stderr}`
    }
    return null
  }

  // Squash one candidate onto `onto` (the worktree's HEAD) as one commit with the three trailers.
  // -> {commit} or {kind, detail} with the worktree back at `onto`.
  const applyOne = async (cand, onto) => {
    const m = git(iwt, ['merge', '--squash', cand.sha])
    if (m.code !== 0) {
      const conflicted = git(iwt, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean)
      resetWorktree(iwt, onto)
      return { kind: 'conflict', detail: { conflicted, output: `${m.stdout}\n${m.stderr}`.trim() } }
    }
    for (const step of regenerate) {
      const r = await runCommand(step.cmd, runOpts)
      const failure = r.exit !== 0 ? r.output : stageOutputs(step.outputs)
      if (failure !== null) {
        resetWorktree(iwt, onto)
        return { kind: 'semantic', detail: { stage: 'regenerate', cmd: step.cmd, exit: r.exit, output: failure } }
      }
    }
    const c = git(iwt, ['commit', '-q', '--allow-empty', '-F', '-'], { input: commitMessage(plan, slug, cand) })
    if (c.code !== 0) {
      resetWorktree(iwt, onto)
      return { kind: 'semantic', detail: { stage: 'commit', output: `${c.stdout}\n${c.stderr}`.trim() } }
    }
    const commit = revParse(iwt, 'HEAD')
    // A regenerate command may leave files it did not declare. They are not in the commit, and
    // they must not block the next candidate's merge.
    if (regenerate.length) resetWorktree(iwt, commit)
    return { commit }
  }

  // Is the tree at `commit` green? One rerun separates a flaky gate from a red one.
  // -> {pass} | {pass: false, failed, output} | {pass: false, unproven: true} when the time budget
  //    ran out before the rerun could confirm the red result.
  const judge = async (commit) => {
    resetWorktree(iwt, commit)
    const setupError = await prov.ensure(commit)
    if (setupError) return { pass: false, failed: '@setup', output: setupError }
    const first = await runGates(plan, gateIds, runOpts)
    if (first.pass) return { pass: true }
    if (spent()) return { pass: false, unproven: true, failed: first.failed, output: first.output }
    // runGates stops at the first red gate, so the rerun covers it and every gate after it.
    const again = await runGates(plan, gateIds.slice(gateIds.indexOf(first.failed)), runOpts)
    if (again.pass) {
      appendEvent(runDir, { ev: 'flaky_gate', gate: first.failed, where: 'post_merge_fast', sha: commit })
      if (!flaky.includes(first.failed)) flaky.push(first.failed)
      return { pass: true }
    }
    return { pass: false, failed: again.failed, output: `${first.output}\n--- rerun ---\n${again.output}` }
  }

  // Move the branch forward to `commit`, only if it still is where this call left it.
  const advance = (commit, items) => {
    const r = git(iwt, ['update-ref', '-m', `swarm integrate: ${items.map((i) => i.cand.id).join(' ')}`, ref, commit, good])
    if (r.code !== 0) {
      const now = revParse(iwt, ref)
      if (now && now !== good) {
        throw refuse('ref_moved', `${ref} moved to ${now} during the trial; nothing was merged on top of it`, {
          merged, rejected, integration_sha: now, flaky,
        })
      }
      throw envFail('update_ref_failed', `git update-ref failed: ${r.stderr}`)
    }
    good = commit
    for (const item of items) {
      appendEvent(runDir, { ev: 'integrated', ws: item.cand.id, commit: item.commit, source: item.cand.sha, integration_sha: commit })
      merged.push(item.cand.id)
    }
  }

  // 2. Trial, gate, advance. A red batch loses its first bad candidate and the rest are re-applied.
  const trial = async () => {
    let queue = queue0
    let firstPass = true
    while (queue.length) {
      // The first trial always runs, or a zero budget could never merge anything.
      if (!firstPass && spent()) { for (const cand of queue) reject(cand, 'deferred'); return }
      firstPass = false
      resetWorktree(iwt, good)
      const applied = []
      let tip = good
      for (const cand of queue) {
        const r = await applyOne(cand, tip)
        if (r.commit) { applied.push({ cand, commit: r.commit }); tip = r.commit } else reject(cand, r.kind, r.detail)
      }
      if (!applied.length) return

      const atTip = await judge(tip)
      if (atTip.pass) { advance(tip, applied); return }
      if (atTip.unproven) { for (const a of applied) reject(a.cand, 'deferred'); return }

      // Prefix 0 is the branch tip (green when it was merged); prefix n is red. Find the first red.
      let lo = 0
      let hi = applied.length
      let redAtHi = atTip
      let outOfTime = false
      while (hi - lo > 1) {
        if (spent()) { outOfTime = true; break }
        const mid = (lo + hi) >> 1
        const v = await judge(applied[mid - 1].commit)
        if (v.pass) lo = mid
        else if (v.unproven) { outOfTime = true; break } else { hi = mid; redAtHi = v }
      }
      if (lo > 0) advance(applied[lo - 1].commit, applied.slice(0, lo))
      if (outOfTime) { for (const a of applied.slice(lo)) reject(a.cand, 'deferred'); return }
      reject(applied[hi - 1].cand, 'semantic', {
        stage: redAtHi.failed === '@setup' ? 'setup' : 'gate', failed: redAtHi.failed, output: redAtHi.output,
      })
      queue = applied.slice(hi).map((a) => a.cand)
    }
  }

  let failure = null
  try { await trial() } catch (e) { failure = e }
  // 3. Whatever happened, leave the worktree clean and detached at the branch tip.
  let tipNow = null
  try {
    tipNow = revParse(iwt, ref)
    resetWorktree(iwt, tipNow)
  } catch (e) { failure ??= e }
  if (failure) throw failure
  const setupError = await prov.ensure(tipNow)
  if (setupError) {
    throw envFail('setup_failed', tail(setupError, 600), { merged, rejected, integration_sha: tipNow, flaky })
  }

  merged.sort(natCmp)
  rejected.sort((a, b) => natCmp(a.id, b.id))
  return {
    merged,
    rejected,
    integration_sha: tipNow,
    flaky,
    // A repeat of a call that already succeeded: every candidate was on the branch, no new commit.
    ...(alreadyMerged.length ? { already: alreadyMerged.length === candidates.length, already_merged: alreadyMerged } : {}),
    exit: rejected.length ? 1 : 0,
  }
}

async function integrate(ctx) {
  const run = loadRun(ctx)
  const { positionals } = parseArgs(ctx.argv, {})
  const candidates = parseCandidates(positionals, run.plan)
  // The budget covers the whole call, the wait for the lock included: the courier that runs this
  // command has a fixed timeout of its own.
  const deadline = Date.now() + budgetSeconds() * 1000
  return withLockAsync(run.runDir, LOCK, () => integrateLocked(run, candidates, deadline))
}

// ---- final-gate

async function finalGate(ctx) {
  const run = loadRun(ctx)
  const { flags } = parseArgs(ctx.argv, { bool: ['bisect', 'all', 'no-rerun'], str: ['timeout-seconds'] })
  const timeoutSeconds = flags['timeout-seconds'] === undefined ? 3600 : Number(flags['timeout-seconds'])
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw bad('bad_flag', '--timeout-seconds needs a positive number')
  }
  const { runDir, plan, ref, iwt, base } = run
  // The integrate lock: the gate needs the worktree to stay at one commit while it runs.
  return withLockAsync(runDir, LOCK, async () => {
    const tip = requireIntegration(run)
    const ids = [...new Set(plan.gates?.final_full ?? [])]
    const opts = { cwd: iwt, env: slotEnv(plan, 0), timeoutSeconds }
    const prov = provisioner(runDir, plan, iwt, tip)
    const logPath = join(runDir, 'final-gate.log')
    const provenPath = join(runDir, 'final-gate.json')
    let log = ''
    const result = { pass: false, failed: null, first_bad_ws: null }
    let firstBadCommit = null
    let failure = null
    try {
      resetWorktree(iwt, tip)
      // A gate that was green at this very commit in an earlier call is not run again: a second
      // call after a red gate, or after the session that ran the first one ended, goes on from
      // the gate that has no result yet. `--all` runs every gate whatever is on record.
      const earlier = readJsonIfExists(provenPath)
      const proven = !flags.all && earlier?.tip === tip && Array.isArray(earlier.passed)
        ? earlier.passed.filter((g) => ids.includes(g)) : []
      const passed = [...proven]
      const flaky = []
      let failedGate = null
      log = `# final gate at ${tip} (${ref})\n`
      if (proven.length) log += `# green at this commit in an earlier call, not run again: ${proven.join(', ')}\n`
      for (const id of ids) {
        if (proven.includes(id)) continue
        let r = await runGates(plan, [id], opts)
        log += r.output
        // One rerun separates an unstable gate from a red one, as in the merge queue. A gate that
        // ran out of time is not run again.
        if (!r.pass && !r.timed_out && !flags['no-rerun']) {
          const again = await runGates(plan, [id], opts)
          log += `--- rerun of ${id} ---\n${again.output}`
          if (again.pass) {
            appendEvent(runDir, { ev: 'flaky_gate', gate: id, where: 'final_full', sha: tip })
            flaky.push(id)
          }
          r = again
        }
        if (!r.pass) { failedGate = id; break }
        passed.push(id)
        writeJsonAtomic(provenPath, { tip, passed })
      }
      const full = { pass: failedGate === null, failed: failedGate }
      result.pass = full.pass
      result.failed = full.failed
      if (proven.length) result.skipped = proven
      if (flaky.length) result.flaky = flaky
      if (!full.pass && flags.bisect) {
        // Only the gate that failed is rerun: the question is where it turned red.
        const greenAt = async (commit) => {
          resetWorktree(iwt, commit)
          const setupError = await prov.ensure(commit)
          const r = setupError ? { pass: false, output: setupError } : await runGates(plan, [full.failed], opts)
          log += `\n# bisect ${commit}: ${r.pass ? 'green' : 'red'}\n${r.output}`
          return r.pass
        }
        if (!(await greenAt(base))) result.first_bad_ws = '@base'
        else {
          const commits = trailerLog(iwt, base, tip)
          let lo = -1 // base, green
          let hi = commits.length - 1 // the tip, red
          while (hi - lo > 1) {
            const mid = (lo + hi) >> 1
            if (await greenAt(commits[mid].commit)) lo = mid; else hi = mid
          }
          if (hi >= 0) {
            firstBadCommit = commits[hi].commit
            result.first_bad_ws = commits[hi].ws
          }
        }
      }
    } catch (e) { failure = e }
    try { resetWorktree(iwt, tip) } catch (e) { failure ??= e }
    if (log) writeFileAtomic(logPath, log)
    if (failure) throw failure
    const setupError = await prov.ensure(tip)
    if (setupError) throw envFail('setup_failed', tail(setupError, 600))
    appendEvent(runDir, { ev: 'final_gate', ...result })
    return {
      ...result,
      ...(firstBadCommit ? { first_bad_commit: firstBadCommit } : {}),
      integration_sha: tip,
      detail_path: logPath,
      exit: result.pass ? 0 : 1,
    }
  })
}

// ---- cleanup

function cleanup(ctx) {
  const run = loadRun(ctx)
  const { flags } = parseArgs(ctx.argv, { bool: ['branches', 'include-unmerged'], str: ['confirm'] })
  const { runDir, plan, slug, root, ref, iwt, base } = run
  // Typed confirmation, checked before anything is touched: the slug has to be typed out, so a
  // flag pasted from another run removes nothing.
  if (flags['include-unmerged'] && flags.confirm !== slug) {
    throw refuse('confirm_required',
      `--include-unmerged removes work that is not on the integration branch; add --confirm ${slug}`,
      { removed: [], kept: [] })
  }
  const force = !!flags['include-unmerged']

  return withLock(runDir, LOCK, () => {
    const state = readState(runDir)
    const tip = revParse(root, ref)
    const mergedBy = new Map() // ws -> the newest trailer commit's Swarm-Source
    if (tip) for (const c of trailerLog(root, base, tip)) if (c.ws) mergedBy.set(c.ws, c.source)
    const haveIwt = () => existsSync(iwt) && !!findWorktree(root, iwt)
    // These commands change repository metadata only (worktree records, branch refs). They run
    // from the integration worktree while it exists, so the user's checkout is not their cwd.
    const meta = () => (haveIwt() ? iwt : root)

    const removed = []
    const kept = []
    const branchesDeleted = []
    const ids = (plan.workstreams ?? []).map((w) => w.id).sort(natCmp)
    for (const id of ids) {
      const ws = state.workstreams?.[id] ?? {}
      const wt = ws.wt ?? names.wsWorktree(root, slug, id)
      const branch = ws.branch ?? names.wsBranch(slug, id)
      const source = mergedBy.get(id) ?? null
      const branchTip = revParse(root, `refs/heads/${branch}`)
      const listed = findWorktree(root, wt)
      // Deleting a branch is safe only while its tip is the commit the trailer says was merged.
      const branchIsMerged = source !== null && branchTip === source

      if (listed) {
        const onDisk = existsSync(wt)
        let why = null
        if (source === null) why = 'unmerged'
        else if (onDisk && gitOk(wt, ['status', '--porcelain']) !== '') why = 'dirty'
        else if (!branchIsMerged || (onDisk && revParse(wt, 'HEAD') !== source)) why = 'moved_since_merge'
        // A worktree whose directory is already gone holds no work: only its record is removed.
        if (why && onDisk && !force) { kept.push({ id, why }); continue }
        git(meta(), ['worktree', 'unlock', wt]) // fails when it was not locked
        const r = git(meta(), ['worktree', 'remove', ...(why && force ? ['--force'] : []), wt])
        if (r.code !== 0) {
          // git's own refusal stands: something changed after the checks above.
          kept.push({ id, why: 'remove_failed', detail: tail(r.stderr, 300) })
          continue
        }
        removed.push(id)
      }
      // The trailer proves the work is on the integration branch, so -D loses nothing.
      if (flags.branches && branchIsMerged && !findWorktree(root, wt)) {
        if (git(meta(), ['branch', '-D', branch]).code === 0) branchesDeleted.push(branch)
      }
    }

    // The integration worktree goes when no workstream worktree is left. Its branch stays.
    let integrationRemoved = false
    const anyLeft = ids.some((id) => findWorktree(root, state.workstreams?.[id]?.wt ?? names.wsWorktree(root, slug, id)))
    if (!anyLeft && haveIwt()) {
      if (tip) resetWorktree(iwt, tip) // script-owned tree: a half-finished trial is not work to keep
      git(root, ['worktree', 'unlock', iwt])
      integrationRemoved = git(root, ['worktree', 'remove', iwt]).code === 0
    }

    appendEvent(runDir, {
      ev: 'cleanup', removed, kept, branches_deleted: branchesDeleted, integration_removed: integrationRemoved, forced: force,
    })
    return { removed, kept, branches_deleted: branchesDeleted, integration_removed: integrationRemoved }
  })
}

export const commands = {
  integrate,
  'final-gate': finalGate,
  cleanup,
}
