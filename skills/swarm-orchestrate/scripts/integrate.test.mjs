// Run: node --test skills/swarm-orchestrate/scripts/integrate.test.mjs
//
// The merge queue (`integrate`), the final gate, cleanup and the measured report. Every repository
// here is a throwaway from testkit. The state a test starts from is built by `stage` straight from
// the file contracts, so this suite does not depend on `init`, `start`, `check` or `verdict`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureExclude, names } from './lib/git.mjs'
import {
  appendEvent, paths, readEvents, readState,
} from './lib/state.mjs'
import {
  SCRIPTS_DIR, cli, cliSpawn, filledPlan, shopRepo, writeRun,
} from './testkit.mjs'

const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n+$/, '')
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

// open({files, plan}) -> a shop repository as `init` leaves it: the run directory, the
// `run_initialized` event, the integration branch at base and its detached, locked worktree.
function open({ files = {}, plan: mutate } = {}) {
  const repo = shopRepo(files)
  const plan = filledPlan(repo)
  mutate?.(plan, repo)
  const runDir = writeRun(repo, plan)
  const slug = plan.run.slug
  const ref = names.integrationRef(slug)
  const iwt = names.integrationWorktree(repo.root, slug)
  const base = plan.run.base_sha
  ensureExclude(repo.root, ['.claude/worktrees/'])
  appendEvent(runDir, {
    ev: 'run_initialized', slug, project_root: repo.root, base_sha: base, base_ref: 'main',
    integration_ref: ref, workstreams: plan.workstreams.map((w) => w.id),
  })
  repo.git('update-ref', ref, base)
  repo.git('worktree', 'add', '-q', '--detach', '--lock', iwt, base)
  return {
    repo, plan, runDir, slug, ref, iwt, base,
    tip: () => repo.git('rev-parse', ref),
    run: (...args) => cli('--run', runDir, ...args, { cwd: repo.root }),
    events: (name) => readEvents(runDir).filter((e) => e.ev === name),
    ws: (id) => readState(runDir).workstreams[id],
  }
}

// stage(env, id, files, {check, verdict}) -> a workstream that was started, built, checked and
// validated, written the way the execution commands write it. A file body may be a function of the
// file's current text.
let slots = 0
function stage(env, id, files, opts = {}) {
  const { repo, runDir, slug } = env
  const wt = names.wsWorktree(repo.root, slug, id)
  const branch = names.wsBranch(slug, id)
  const from = env.tip()
  repo.git('worktree', 'add', '-q', '-b', branch, wt, from)
  for (const [path, body] of Object.entries(files)) {
    const file = join(wt, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof body === 'function' ? body(existsSync(file) ? readFileSync(file, 'utf8') : '') : body)
  }
  g(wt, 'add', '-A')
  g(wt, 'commit', '-q', '-m', `${id} work`)
  const sha = g(wt, 'rev-parse', 'HEAD')
  appendEvent(runDir, { ev: 'ws_started', ws: id, wt, branch, slot: ++slots, base_sha: from })
  const dir = paths(runDir).wsDir(id)
  mkdirSync(dir, { recursive: true })
  if (opts.check !== false) {
    const detail = join(dir, 'check-1.json')
    writeFileSync(detail, JSON.stringify({ ws: id, n: 1, pass: true, sha }))
    appendEvent(runDir, { ev: 'check', ws: id, n: 1, pass: true, kind: null, sha, seconds: 1, detail_path: detail })
  }
  if (opts.verdict !== false) {
    writeFileSync(join(dir, `verdict-${sha}.json`), JSON.stringify({ ws: id, sha, pass: true }))
    appendEvent(runDir, { ev: 'verdict', ws: id, sha, pass: true })
  }
  return { id, sha, wt, branch, cand: `${id}@${sha}` }
}

// The run's commits on the integration branch, oldest first.
function history(env) {
  const fmt = ['%H', '%P', '%s', 'Swarm-Run', 'Swarm-Workstream', 'Swarm-Source']
    .map((f) => (f.startsWith('%') ? f : `%(trailers:key=${f},valueonly,separator=%x2c)`)).join('%x1f')
  const out = env.repo.git('log', '--reverse', `--format=${fmt}`, `${env.base}..${env.ref}`)
  return out === '' ? [] : out.split('\n').map((line) => {
    const [commit, parents, subject, run, ws, source] = line.split('\x1f')
    return { commit, parents: parents.split(' ').filter(Boolean), subject, run, ws, source }
  })
}

const checkout = (env) => ({
  head: env.repo.git('rev-parse', 'HEAD'),
  branch: env.repo.git('symbolic-ref', '--short', 'HEAD'),
  status: env.repo.git('status', '--porcelain'),
})

// The script-owned worktree is clean and detached at the integration branch tip.
function assertIntegrationClean(env) {
  assert.equal(g(env.iwt, 'status', '--porcelain'), '')
  assert.equal(g(env.iwt, 'rev-parse', 'HEAD'), env.tip())
  assert.throws(() => g(env.iwt, 'symbolic-ref', '-q', 'HEAD'), 'HEAD is detached')
}

const BROKEN = { 'src/orders/order.ts': 'export const order = "BROKEN"\n' }

// ---- integrate

test('integrate: one validated workstream becomes one commit with the three trailers', async () => {
  const env = open()
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'export const total = 2\n' })
  const before = checkout(env)

  const r = await env.run('integrate', a.cand)
  assert.equal(r.code, 0, r.stdout)
  assert.equal(r.json.kind, 'ok')
  assert.deepEqual(r.json.merged, ['WS-1'])
  assert.deepEqual(r.json.rejected, [])
  assert.deepEqual(r.json.flaky, [])
  assert.equal(r.json.integration_sha, env.tip())

  const h = history(env)
  assert.equal(h.length, 1)
  assert.deepEqual(h[0].parents, [env.base])
  assert.equal(h[0].subject, 'feat: Order totals (WS-1)')
  assert.deepEqual([h[0].run, h[0].ws, h[0].source], ['shop', 'WS-1', a.sha])
  assert.notEqual(env.tip(), env.base, 'the integration branch moved')
  assert.equal(env.repo.git('show', `${env.ref}:src/orders/total.ts`), 'export const total = 2')

  assert.deepEqual(checkout(env), before, 'the user\'s checkout is untouched')
  assertIntegrationClean(env)

  assert.equal(env.ws('WS-1').status, 'merged')
  const [done] = env.events('integrated')
  assert.deepEqual([done.ws, done.commit, done.source, done.integration_sha], ['WS-1', h[0].commit, a.sha, env.tip()])
  assert.deepEqual(env.events('integrate_started').map((e) => e.ids), [['WS-1']])
})

test('integrate: bad candidates are bad input and change nothing', async () => {
  const env = open()
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  for (const args of [[], ['WS-1'], ['WS-1@nothex'], [`ws-1@${a.sha}`], [`WS-9@${a.sha}`], [a.cand, `WS-1@${env.base}`]]) {
    const r = await env.run('integrate', ...args)
    assert.equal(r.code, 2, `${args.join(' ')} -> ${r.stdout}`)
  }
  assert.equal(env.tip(), env.base)
  assert.equal(env.events('integrate_started').length, 0)
})

test('integrate: no passing check, no verdict and a stale SHA are each refused per candidate', async () => {
  const env = open()
  const noCheck = stage(env, 'WS-0', { 'src/types.ts': 'export type Id = number\n' }, { check: false })
  const noVerdict = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' }, { verdict: false })
  const stale = stage(env, 'WS-2', { 'src/users/name.ts': 'x\n' })
  writeFileSync(join(stale.wt, 'src/users/late.ts'), 'added after the verdict\n')
  g(stale.wt, 'add', '-A')
  g(stale.wt, 'commit', '-q', '-m', 'late work')

  const r = await env.run('integrate', stale.cand, noVerdict.cand, noCheck.cand)
  assert.equal(r.code, 1, r.stdout)
  assert.deepEqual(r.json.merged, [])
  assert.deepEqual(r.json.rejected.map((x) => [x.id, x.kind]), [
    ['WS-0', 'no_passing_check'], ['WS-1', 'no_verdict'], ['WS-2', 'stale_sha'],
  ])
  assert.equal(env.tip(), env.base, 'the ref is unchanged')
  assert.equal(history(env).length, 0)
  for (const x of r.json.rejected) assert.equal(readJson(x.detail_path).kind, x.kind)
  assert.deepEqual(env.events('rejected').map((e) => [e.ws, e.kind]), [
    ['WS-0', 'no_passing_check'], ['WS-1', 'no_verdict'], ['WS-2', 'stale_sha'],
  ])
  assertIntegrationClean(env)
})

test('integrate: a textual conflict rejects the second candidate and keeps the first', async () => {
  const env = open()
  const a = stage(env, 'WS-0', { 'src/types.ts': 'export type Id = number\n' })
  const b = stage(env, 'WS-1', { 'src/types.ts': 'export type Id = symbol\n' })

  const r = await env.run('integrate', b.cand, a.cand)
  assert.equal(r.code, 1, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-0'])
  assert.deepEqual(r.json.rejected.map((x) => [x.id, x.kind]), [['WS-1', 'conflict']])
  const detail = readJson(r.json.rejected[0].detail_path)
  assert.equal(detail.id, 'WS-1')
  assert.equal(detail.kind, 'conflict')
  assert.deepEqual(detail.conflicted, ['src/types.ts'])
  assert.match(detail.output, /conflict/i)
  assert.ok(r.json.rejected[0].detail_path.endsWith(join('ws', 'WS-1', 'integrate-1.json')))

  const h = history(env)
  assert.deepEqual(h.map((c) => c.ws), ['WS-0'])
  assert.equal(env.tip(), h[0].commit)
  assert.equal(env.repo.git('show', `${env.ref}:src/types.ts`), 'export type Id = number')
  assertIntegrationClean(env)
  assert.equal(env.ws('WS-0').status, 'merged')
  assert.equal(env.ws('WS-1').status, 'rejected')
  assert.equal(env.ws('WS-1').kind, 'conflict')
})

test('integrate: a clean merge with a red fast gate is rejected as semantic', async () => {
  const env = open()
  const a = stage(env, 'WS-1', BROKEN)
  const before = checkout(env)

  const r = await env.run('integrate', a.cand)
  assert.equal(r.code, 1, r.stdout)
  assert.deepEqual(r.json.merged, [])
  assert.deepEqual(r.json.rejected.map((x) => [x.id, x.kind]), [['WS-1', 'semantic']])
  assert.equal(env.tip(), env.base, 'the ref is unchanged')
  const detail = readJson(r.json.rejected[0].detail_path)
  assert.equal(detail.failed, 'G-check')
  assert.match(detail.output, /gate: BROKEN marker found/)
  assert.equal(env.events('flaky_gate').length, 0)
  assert.deepEqual(checkout(env), before)
  assertIntegrationClean(env)
})

test('integrate: in a batch of three, the bad middle one is rejected and the other two merge', async () => {
  const env = open()
  const a = stage(env, 'WS-0', { 'src/types.ts': 'export type Id = number\n' })
  const b = stage(env, 'WS-1', BROKEN)
  const c = stage(env, 'WS-2', { 'src/users/name.ts': 'export const name = 1\n' })

  const r = await env.run('integrate', a.cand, b.cand, c.cand)
  assert.equal(r.code, 1, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-0', 'WS-2'])
  assert.deepEqual(r.json.rejected.map((x) => [x.id, x.kind]), [['WS-1', 'semantic']])

  const h = history(env)
  assert.deepEqual(h.map((x) => x.ws), ['WS-0', 'WS-2'], 'two commits, in id order')
  assert.deepEqual(h[1].parents, [h[0].commit])
  assert.equal(h[1].source, c.sha)
  assert.equal(r.json.integration_sha, h[1].commit)
  assert.equal(env.repo.git('show', `${env.ref}:src/orders/order.ts`), 'export const order = 1', 'the culprit\'s change is not on the branch')
  assert.equal(env.repo.git('show', `${env.ref}:src/users/name.ts`), 'export const name = 1')
  assert.deepEqual(env.events('integrated').map((e) => [e.ws, e.commit]), [['WS-0', h[0].commit], ['WS-2', h[1].commit]])
  assertIntegrationClean(env)
})

test('integrate: a gate that fails once and passes on the rerun is accepted and logged as flaky', async () => {
  const env = open({
    plan: (plan, repo) => {
      // The counter lives outside every worktree, so a reset between gate runs does not clear it.
      plan.gates.catalog[0].cmd = `sh "${join(repo.root, '.swarm', 'flaky.sh')}" "${join(repo.root, '.swarm', 'flaky.count')}"`
    },
  })
  writeFileSync(join(env.repo.root, '.swarm', 'flaky.sh'), [
    'n=$(cat "$1" 2>/dev/null || echo 0)',
    'echo $((n + 1)) > "$1"',
    '[ "$n" -ge 1 ] || { echo "flaky: the first run fails"; exit 1; }',
    'sh gate.sh',
    '',
  ].join('\n'))
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })

  const r = await env.run('integrate', a.cand)
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-1'])
  assert.deepEqual(r.json.flaky, ['G-check'])
  assert.deepEqual(env.events('flaky_gate').map((e) => e.gate), ['G-check'])
  assert.equal(history(env).length, 1)
  assert.equal(readFileSync(join(env.repo.root, '.swarm', 'flaky.count'), 'utf8').trim(), '2', 'the gate ran exactly twice')
})

test('integrate: repeating a merged SHA reports it merged and makes no new commit', async () => {
  const env = open()
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  const first = await env.run('integrate', a.cand)
  assert.equal(first.code, 0, first.stdout)
  const tip = env.tip()

  const again = await env.run('integrate', a.cand)
  assert.equal(again.code, 0, again.stdout)
  assert.deepEqual(again.json.merged, first.json.merged)
  assert.equal(again.json.already, true)
  assert.equal(again.json.integration_sha, tip)
  assert.equal(env.tip(), tip)
  assert.equal(history(env).length, 1)
  assert.equal(env.events('integrated').length, 1, 'no second event')
})

test('integrate: a merge the event log lost is corrected from the trailer, not merged twice', async () => {
  const env = open()
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  assert.equal((await env.run('integrate', a.cand)).code, 0)
  // As after a crash between the ref update and the event: the log ends before `integrated`.
  const p = paths(env.runDir)
  const kept = readFileSync(p.events, 'utf8').split('\n').filter((l) => l && JSON.parse(l).ev !== 'integrated')
  writeFileSync(p.events, `${kept.join('\n')}\n`)
  rmSync(p.state) // the view is rebuilt from the events
  assert.equal(env.ws('WS-1').status, 'validated')

  const r = await env.run('integrate', a.cand)
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-1'])
  assert.equal(history(env).length, 1)
  assert.equal(env.ws('WS-1').status, 'merged')
})

test('integrate: the ref moves only by compare-and-swap; a ref that moved during the trial is exit 3', async () => {
  let external
  const env = open({
    plan: (plan, repo) => {
      const base = repo.head()
      external = repo.git('commit-tree', '-p', base, '-m', 'external commit', `${base}^{tree}`)
      // The gate passes, and something else advances the branch while it runs.
      plan.gates.catalog[0].cmd = `sh gate.sh && git update-ref ${names.integrationRef('shop')} ${external}`
    },
  })
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })

  const r = await env.run('integrate', a.cand)
  assert.equal(r.code, 3, r.stdout)
  assert.equal(r.json.kind, 'ref_moved')
  assert.deepEqual(r.json.merged, [])
  assert.equal(env.tip(), external, 'the external commit is still the tip')
  assert.equal(r.json.integration_sha, external)
  assert.equal(history(env).filter((c) => c.ws).length, 0)
  assert.equal(env.events('integrated').length, 0)
  assert.equal(env.ws('WS-1').status, 'validated')
  assertIntegrationClean(env)
})

test('integrate: when the time budget is spent, unproven candidates are deferred without an event', async () => {
  const env = open()
  const a = stage(env, 'WS-0', { 'src/types.ts': 'export type Id = number\n' })
  const b = stage(env, 'WS-1', BROKEN)
  process.env.SWARM_INTEGRATE_BUDGET_SECONDS = '0'
  let r
  try { r = await env.run('integrate', a.cand, b.cand) } finally { delete process.env.SWARM_INTEGRATE_BUDGET_SECONDS }

  assert.equal(r.code, 1, r.stdout)
  assert.deepEqual(r.json.merged, [])
  assert.deepEqual(r.json.rejected, [
    { id: 'WS-0', kind: 'deferred', detail_path: null },
    { id: 'WS-1', kind: 'deferred', detail_path: null },
  ])
  assert.equal(env.events('rejected').length, 0)
  assert.equal(env.tip(), env.base)
  assert.equal(env.ws('WS-0').status, 'validated', 'a deferred candidate keeps its status')
  assert.equal(env.ws('WS-1').status, 'validated')
  assertIntegrationClean(env)

  // One red run is not proof: without time for the rerun that rules out a flaky gate, a lone
  // candidate is deferred too, not blamed.
  process.env.SWARM_INTEGRATE_BUDGET_SECONDS = '0'
  let alone
  try { alone = await env.run('integrate', b.cand) } finally { delete process.env.SWARM_INTEGRATE_BUDGET_SECONDS }
  assert.deepEqual(alone.json.rejected, [{ id: 'WS-1', kind: 'deferred', detail_path: null }])
  assert.equal(env.events('rejected').length, 0)

  // With the default budget the same call sorts the two out.
  const full = await env.run('integrate', a.cand, b.cand)
  assert.deepEqual(full.json.merged, ['WS-0'])
  assert.deepEqual(full.json.rejected.map((x) => [x.id, x.kind]), [['WS-1', 'semantic']])
})

test('integrate: a zero budget still merges a green batch', async () => {
  const env = open()
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  process.env.SWARM_INTEGRATE_BUDGET_SECONDS = '0'
  let r
  try { r = await env.run('integrate', a.cand) } finally { delete process.env.SWARM_INTEGRATE_BUDGET_SECONDS }
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-1'])
})

test('integrate: regenerated outputs are part of the workstream\'s commit', async () => {
  const env = open({
    plan: (plan) => {
      // The command also leaves a file it does not declare, and edits a tracked one.
      plan.integration.regenerate = [{
        cmd: 'ls src/orders src/users > MANIFEST.txt; echo scratch > codegen.tmp; echo "# touched" >> README.md',
        outputs: ['MANIFEST.txt'],
      }]
    },
  })
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  // The second candidate changes the very file the command left edited after the first.
  const b = stage(env, 'WS-2', { 'src/users/name.ts': 'x\n', 'README.md': '# shop\n\nUsers.\n' })

  const r = await env.run('integrate', a.cand, b.cand)
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-1', 'WS-2'], 'undeclared leftovers do not block the next candidate')
  const h = history(env)
  const filesOf = (commit) => env.repo.git('show', '--name-only', '--format=', commit).split('\n').sort()
  assert.deepEqual(filesOf(h[0].commit), ['MANIFEST.txt', 'src/orders/total.ts'], 'declared outputs only')
  assert.deepEqual(filesOf(h[1].commit), ['MANIFEST.txt', 'README.md', 'src/users/name.ts'])
  assert.equal(env.repo.git('show', `${h[0].commit}:MANIFEST.txt`), 'src/orders:\norder.ts\ntotal.ts\n\nsrc/users:\nuser.ts')
  assert.equal(env.repo.git('show', `${env.ref}:MANIFEST.txt`), 'src/orders:\norder.ts\ntotal.ts\n\nsrc/users:\nname.ts\nuser.ts')
  assert.equal(env.repo.git('show', `${env.ref}:README.md`), '# shop\n\nUsers.', 'the command\'s stray edit is not committed')
  assertIntegrationClean(env)
})

test('integrate: a failing regenerate command rejects the candidate as semantic', async () => {
  const env = open({
    plan: (plan) => { plan.integration.regenerate = [{ cmd: 'echo "codegen exploded"; exit 3', outputs: ['MANIFEST.txt'] }] },
  })
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  const r = await env.run('integrate', a.cand)
  assert.equal(r.code, 1, r.stdout)
  assert.deepEqual(r.json.rejected.map((x) => [x.id, x.kind]), [['WS-1', 'semantic']])
  const detail = readJson(r.json.rejected[0].detail_path)
  assert.equal(detail.stage, 'regenerate')
  assert.match(detail.output, /codegen exploded/)
  assert.equal(env.tip(), env.base)
  assertIntegrationClean(env)
})

test('integrate: a union hotspot takes an appended line from each workstream', async () => {
  const env = open({ files: { 'CHANGELOG.md': '# Changes\n' } })
  const common = g(env.repo.root, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  mkdirSync(join(common, 'info'), { recursive: true })
  appendFileSync(join(common, 'info', 'attributes'), 'CHANGELOG.md merge=union\n')
  const a = stage(env, 'WS-1', { 'CHANGELOG.md': (old) => `${old}- orders\n` })
  const b = stage(env, 'WS-2', { 'CHANGELOG.md': (old) => `${old}- users\n` })

  const r = await env.run('integrate', a.cand, b.cand)
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-1', 'WS-2'])
  const lines = env.repo.git('show', `${env.ref}:CHANGELOG.md`).split('\n')
  assert.deepEqual([...lines].sort(), ['# Changes', '- orders', '- users'])
  assert.equal(history(env).length, 2)
})

// The setup commands belong to provision.mjs (`runSetup`), which the execution commands own. This is
// the only test that reaches it, and only because the plan has setup commands.
const HAVE_PROVISION = existsSync(join(SCRIPTS_DIR, 'lib', 'provision.mjs'))

test('integrate: setup runs again only when a merged candidate changed a manifest or lockfile hotspot', { skip: !HAVE_PROVISION }, async () => {
  let counter
  const env = open({
    files: { 'package.json': '{ "name": "shop" }\n' },
    plan: (plan, repo) => {
      counter = join(repo.root, '.swarm', 'setup.count')
      plan.environment.setup = [{ cmd: `echo ran >> "${counter}"`, source: 'test' }]
      plan.hotspots.push({
        id: 'HS-2', path: 'package.json', kind: 'manifest', strategy: 'single_owner',
        owner: 'WS-0', writers: [], evidence: 'test', origin: 'planner',
      })
    },
  })
  const runs = () => (existsSync(counter) ? readFileSync(counter, 'utf8').trim().split('\n').length : 0)
  const plain = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  const deps = stage(env, 'WS-0', { 'package.json': '{ "name": "shop", "dependencies": {} }\n' })

  assert.equal((await env.run('integrate', plain.cand)).code, 0)
  assert.equal(runs(), 0, 'no dependency file changed: the installed dependencies still match')

  const r = await env.run('integrate', deps.cand)
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(r.json.merged, ['WS-0'])
  assert.equal(runs(), 1, 'once, before the gate judged the new tree')
  assertIntegrationClean(env)
})

test('integrate: a failing setup command at the batch tip rejects the candidate, and the branch stays', { skip: !HAVE_PROVISION }, async () => {
  const env = open({
    files: { 'package.json': '{ "name": "shop" }\n' },
    plan: (plan) => {
      // Fails only for the tree that carries the bad manifest, as a frozen-lockfile install would.
      plan.environment.setup = [{ cmd: 'if grep -q unresolvable package.json; then echo "install: cannot resolve"; exit 1; fi', source: 'test' }]
      plan.hotspots.push({
        id: 'HS-2', path: 'package.json', kind: 'manifest', strategy: 'single_owner',
        owner: 'WS-0', writers: [], evidence: 'test', origin: 'planner',
      })
    },
  })
  const deps = stage(env, 'WS-0', { 'package.json': '{ "name": "shop", "dependencies": { "unresolvable": "1" } }\n' })

  const r = await env.run('integrate', deps.cand)
  assert.equal(r.code, 1, r.stdout)
  assert.deepEqual(r.json.rejected.map((x) => [x.id, x.kind]), [['WS-0', 'semantic']])
  const detail = readJson(r.json.rejected[0].detail_path)
  assert.equal(detail.stage, 'setup')
  assert.match(detail.output, /install: cannot resolve/)
  assert.equal(env.tip(), env.base)
  assertIntegrationClean(env)
})

test('integrate: a missing integration worktree is an environment failure', async () => {
  const env = open()
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  env.repo.git('worktree', 'unlock', env.iwt)
  env.repo.git('worktree', 'remove', env.iwt)
  const r = await env.run('integrate', a.cand)
  assert.equal(r.code, 4, r.stdout)
  assert.equal(r.json.kind, 'integration_worktree_missing')
  assert.equal(env.tip(), env.base)
})

test('integrate: two calls at once merge every candidate exactly once on a linear history', async () => {
  const env = open()
  const a = stage(env, 'WS-0', { 'src/types.ts': 'export type Id = number\n' })
  const b = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  const c = stage(env, 'WS-2', { 'src/users/name.ts': 'x\n' })

  const [one, two] = await Promise.all([
    cliSpawn(['--run', env.runDir, 'integrate', a.cand, b.cand], { cwd: env.repo.root }),
    cliSpawn(['--run', env.runDir, 'integrate', b.cand, c.cand], { cwd: env.repo.root }),
  ])
  assert.equal(one.code, 0, one.stdout + one.stderr)
  assert.equal(two.code, 0, two.stdout + two.stderr)
  assert.deepEqual(one.json.merged, ['WS-0', 'WS-1'])
  assert.deepEqual(two.json.merged, ['WS-1', 'WS-2'])

  const h = history(env)
  assert.deepEqual(h.map((x) => x.ws).sort(), ['WS-0', 'WS-1', 'WS-2'], 'each candidate is on the branch once')
  let parent = env.base
  for (const commit of h) {
    assert.deepEqual(commit.parents, [parent], 'one parent each: the history is a line')
    parent = commit.commit
  }
  assert.equal(env.tip(), parent)
  assert.deepEqual(env.events('integrated').map((e) => e.ws).sort(), ['WS-0', 'WS-1', 'WS-2'])
  assert.equal(existsSync(join(env.runDir, 'locks', 'integrate.lock')), false, 'the lock is released')
  assertIntegrationClean(env)
})

// ---- final-gate

// A full gate that the fast gate does not cover: red when any source file says FULLBAD.
function withFullGate(plan) {
  plan.gates.catalog.push({ id: 'G-full', cmd: 'if grep -rn FULLBAD src; then echo "full: FULLBAD found"; exit 1; fi', source: 'test' })
  plan.gates.final_full = ['G-check', 'G-full']
}

test('final-gate: green on the integration tip', async () => {
  const env = open({ plan: withFullGate })
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  assert.equal((await env.run('integrate', a.cand)).code, 0)
  const before = checkout(env)

  const r = await env.run('final-gate')
  assert.equal(r.code, 0, r.stdout)
  assert.equal(r.json.pass, true)
  assert.equal(r.json.first_bad_ws, null)
  assert.equal(r.json.detail_path, join(env.runDir, 'final-gate.log'))
  assert.match(readFileSync(r.json.detail_path, 'utf8'), /gate ok/)
  assert.deepEqual(env.events('final_gate').map((e) => [e.pass, e.failed, e.first_bad_ws]), [[true, null, null]])
  assert.deepEqual(checkout(env), before)
  assertIntegrationClean(env)
})

test('final-gate: red, and --bisect names the first bad workstream', async () => {
  const env = open({ plan: withFullGate })
  const a = stage(env, 'WS-0', { 'src/types.ts': 'export type Id = number\n' })
  const b = stage(env, 'WS-1', { 'src/orders/total.ts': 'FULLBAD\n' })
  const c = stage(env, 'WS-2', { 'src/users/name.ts': 'x\n' })
  const merged = await env.run('integrate', a.cand, b.cand, c.cand)
  assert.deepEqual(merged.json.merged, ['WS-0', 'WS-1', 'WS-2'], 'the fast gate does not see FULLBAD')

  const plain = await env.run('final-gate')
  assert.equal(plain.code, 1, plain.stdout)
  assert.deepEqual([plain.json.kind, plain.json.pass, plain.json.failed, plain.json.first_bad_ws], ['ok', false, 'G-full', null])

  const r = await env.run('final-gate', '--bisect', '--timeout-seconds', '60')
  assert.equal(r.code, 1, r.stdout)
  assert.equal(r.json.pass, false)
  assert.equal(r.json.failed, 'G-full')
  assert.equal(r.json.first_bad_ws, 'WS-1')
  assert.equal(r.json.first_bad_commit, history(env)[1].commit)
  const log = readFileSync(r.json.detail_path, 'utf8')
  assert.match(log, /full: FULLBAD found/)
  assert.match(log, /# bisect [0-9a-f]{40}: green/)
  assert.deepEqual(env.events('final_gate').map((e) => e.first_bad_ws), [null, 'WS-1'])
  assertIntegrationClean(env)

  assert.equal((await env.run('final-gate', '--timeout-seconds', 'soon')).code, 2)
})

test('final-gate: a gate that is red and green on its rerun is unstable, not red; --no-rerun turns the rerun off', async () => {
  const onceRed = (marker) => `if [ -f '${marker}' ]; then echo full ok; else : > '${marker}'; echo unstable: red on the first run; exit 1; fi`
  const withUnstable = (marker) => (plan) => {
    plan.gates.catalog.push({ id: 'G-full', cmd: onceRed(marker), source: 'test' })
    plan.gates.final_full = ['G-check', 'G-full']
  }
  const marker = join(mkdtempSync(join(tmpdir(), 'swarm-unstable-')), 'ran')
  const env = open({ plan: withUnstable(marker) })
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  assert.equal((await env.run('integrate', a.cand)).code, 0)

  const r = await env.run('final-gate')
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual([r.json.pass, r.json.failed, r.json.flaky], [true, null, ['G-full']])
  assert.match(readFileSync(r.json.detail_path, 'utf8'), /unstable: red on the first run[\s\S]*--- rerun of G-full ---[\s\S]*full ok/)
  assert.deepEqual(env.events('flaky_gate').map((e) => [e.gate, e.where]), [['G-full', 'final_full']])
  assertIntegrationClean(env)

  const marker2 = join(mkdtempSync(join(tmpdir(), 'swarm-unstable-')), 'ran')
  const strict = open({ plan: withUnstable(marker2) })
  const b = stage(strict, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  assert.equal((await strict.run('integrate', b.cand)).code, 0)
  const red = await strict.run('final-gate', '--no-rerun')
  assert.equal(red.code, 1, red.stdout)
  assert.deepEqual([red.json.pass, red.json.failed, red.json.flaky], [false, 'G-full', undefined])
})

test('final-gate: a second call at the same commit runs only the gates that are not green yet; --all runs every gate', async () => {
  const env = open({ plan: withFullGate })
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'FULLBAD\n' })
  assert.equal((await env.run('integrate', a.cand)).code, 0)

  const first = await env.run('final-gate')
  assert.equal(first.code, 1, first.stdout)
  assert.deepEqual([first.json.failed, first.json.skipped], ['G-full', undefined])
  assert.deepEqual(JSON.parse(readFileSync(join(env.runDir, 'final-gate.json'), 'utf8')).passed, ['G-check'])

  const second = await env.run('final-gate')
  assert.equal(second.code, 1)
  assert.deepEqual([second.json.failed, second.json.skipped], ['G-full', ['G-check']])
  const log = readFileSync(second.json.detail_path, 'utf8')
  assert.match(log, /# green at this commit in an earlier call, not run again: G-check/)
  assert.doesNotMatch(log, /\[G-check\]/, 'the gate that was green is not in this call\'s transcript')

  const all = await env.run('final-gate', '--all')
  assert.equal(all.json.skipped, undefined)
  assert.match(readFileSync(all.json.detail_path, 'utf8'), /\[G-check\]/)

  // A new commit on the branch is a new question: nothing is skipped.
  const b = stage(env, 'WS-2', { 'src/users/name.ts': 'x\n' })
  assert.equal((await env.run('integrate', b.cand)).code, 0)
  assert.equal((await env.run('final-gate')).json.skipped, undefined)
})

test('final-gate: a gate that is already red at base reports @base', async () => {
  const env = open({ files: { 'src/legacy.ts': 'FULLBAD\n' }, plan: withFullGate })
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  assert.equal((await env.run('integrate', a.cand)).code, 0)

  const r = await env.run('final-gate', '--bisect')
  assert.equal(r.code, 1, r.stdout)
  assert.equal(r.json.failed, 'G-full')
  assert.equal(r.json.first_bad_ws, '@base')
  assertIntegrationClean(env)
})

// ---- cleanup

test('cleanup: removes merged and clean; everything else needs the typed confirmation', async () => {
  const env = open()
  const clean = stage(env, 'WS-0', { 'src/types.ts': 'export type Id = number\n' })
  const dirty = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  const unmerged = stage(env, 'WS-2', { 'src/users/name.ts': 'x\n' })
  const moved = stage(env, 'WS-3', { 'src/routes/extra.ts': 'x\n' })
  const merged = await env.run('integrate', clean.cand, dirty.cand, moved.cand)
  assert.deepEqual(merged.json.merged, ['WS-0', 'WS-1', 'WS-3'])
  writeFileSync(join(dirty.wt, 'notes.txt'), 'uncommitted\n')
  writeFileSync(join(moved.wt, 'src/routes/late.ts'), 'after the merge\n')
  g(moved.wt, 'add', '-A')
  g(moved.wt, 'commit', '-q', '-m', 'work after the merge')
  const before = checkout(env)
  const branchExists = (b) => env.repo.git('branch', '--list', b) !== ''

  const first = await env.run('cleanup', '--branches')
  assert.equal(first.code, 0, first.stdout)
  assert.deepEqual(first.json.removed, ['WS-0'])
  assert.deepEqual(first.json.kept, [
    { id: 'WS-1', why: 'dirty' }, { id: 'WS-2', why: 'unmerged' }, { id: 'WS-3', why: 'moved_since_merge' },
  ])
  assert.equal(existsSync(clean.wt), false)
  assert.equal(branchExists(clean.branch), false, '--branches deletes the merged branch')
  for (const w of [dirty, unmerged, moved]) {
    assert.equal(existsSync(w.wt), true)
    assert.equal(branchExists(w.branch), true)
  }
  assert.equal(existsSync(env.iwt), true, 'the integration worktree stays while a workstream worktree is left')
  assert.equal(first.json.integration_removed, false)

  for (const args of [['--include-unmerged'], ['--include-unmerged', '--confirm', 'shopx'], ['--include-unmerged', '--confirm', 'SHOP']]) {
    const refused = await env.run('cleanup', ...args)
    assert.equal(refused.code, 3, refused.stdout)
    assert.equal(refused.json.kind, 'confirm_required')
    for (const w of [dirty, unmerged, moved]) assert.equal(existsSync(w.wt), true, 'nothing is removed')
  }
  assert.equal(readFileSync(join(dirty.wt, 'notes.txt'), 'utf8'), 'uncommitted\n')

  const forced = await env.run('cleanup', '--include-unmerged', '--confirm', 'shop', '--branches')
  assert.equal(forced.code, 0, forced.stdout)
  assert.deepEqual(forced.json.removed, ['WS-1', 'WS-2', 'WS-3'])
  assert.deepEqual(forced.json.kept, [])
  for (const w of [dirty, unmerged, moved]) assert.equal(existsSync(w.wt), false)
  assert.equal(branchExists(dirty.branch), false, 'merged and unmoved: the trailer holds its work')
  assert.equal(branchExists(unmerged.branch), true, 'an unmerged branch is the only copy of its work')
  assert.equal(branchExists(moved.branch), true, 'a branch with commits after the merge is kept')
  assert.equal(branchExists(names.integrationBranch('shop')), true, 'the integration branch is never deleted')
  assert.equal(forced.json.integration_removed, true)
  assert.equal(existsSync(env.iwt), false)
  assert.equal(history(env).length, 3, 'the merged work is still on the integration branch')

  assert.equal(env.events('cleanup').length, 2, 'refused calls write no event')
  assert.deepEqual(checkout(env), before)

  const again = await env.run('cleanup')
  assert.equal(again.code, 0, again.stdout)
  assert.deepEqual([again.json.removed, again.json.kept], [[], []])
})

test('cleanup: with every workstream merged and clean, the integration worktree goes and its branch stays', async () => {
  const env = open()
  const a = stage(env, 'WS-1', { 'src/orders/total.ts': 'x\n' })
  assert.equal((await env.run('integrate', a.cand)).code, 0)
  const r = await env.run('cleanup')
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual(r.json.removed, ['WS-1'])
  assert.equal(r.json.integration_removed, true)
  assert.equal(existsSync(env.iwt), false)
  assert.equal(env.repo.git('branch', '--list', a.branch) !== '', true, 'without --branches the branch stays')
  assert.equal(env.tip(), history(env)[0].commit)
  assert.equal((await env.run('cleanup', '--force')).code, 2, 'there is no --force')
})

// ---- report

const T0 = 1_700_000_000_000
const at = (minute, event) => ({ t: T0 + minute * 60000, ts: new Date(T0 + minute * 60000).toISOString(), ...event })

// A finished run, by hand. Minutes from the first run_started:
//   WS-0  build 0-14 (a failing check at 10 does not stop the clock), validate 14-18, merges at 20
//   WS-1  build 20-30, validate 30-35 (fail), build 35-55 across a 10-minute pause, validate 55-58, merges at 60
//   WS-2  build 20-32, validate 32-36, rejected at 38, resynced at 52, build 52-62, validate 62-64, merges at 66
//   WS-3  never starts
function reportEvents(env) {
  const started = (ws) => ({ ev: 'ws_started', ws, wt: `/wt/${ws}`, branch: `swarm/shop/${ws.toLowerCase()}`, slot: 1, base_sha: env.base })
  return [
    at(-5, { ev: 'run_initialized', slug: 'shop', project_root: env.repo.root, base_sha: env.base, base_ref: 'main', integration_ref: env.ref, workstreams: ['WS-0', 'WS-1', 'WS-2', 'WS-3'] }),
    at(0, { ev: 'run_started' }),
    at(0, started('WS-0')),
    at(10, { ev: 'check', ws: 'WS-0', n: 1, pass: false, kind: 'gate', sha: 'a1' }),
    at(14, { ev: 'check', ws: 'WS-0', n: 2, pass: true, sha: 'a2' }),
    at(18, { ev: 'verdict', ws: 'WS-0', sha: 'a2', pass: true }),
    at(19, { ev: 'integrate_started', ids: ['WS-0'] }),
    at(20, { ev: 'integrated', ws: 'WS-0', commit: 'c0', source: 'a2', integration_sha: 'c0' }),
    at(20, started('WS-1')),
    at(20, started('WS-2')),
    at(30, { ev: 'check', ws: 'WS-1', n: 1, pass: true, sha: 'b1' }),
    at(32, { ev: 'check', ws: 'WS-2', n: 1, pass: true, sha: 'd1' }),
    at(35, { ev: 'verdict', ws: 'WS-1', sha: 'b1', pass: false }),
    at(36, { ev: 'verdict', ws: 'WS-2', sha: 'd1', pass: true }),
    at(38, { ev: 'rejected', ws: 'WS-2', kind: 'conflict', detail_path: '/run/ws/WS-2/integrate-1.json' }),
    at(40, { ev: 'run_paused' }),
    at(50, { ev: 'run_resumed' }),
    at(52, { ev: 'synced', ws: 'WS-2', clean: true, base_sha: 'c0' }),
    at(55, { ev: 'check', ws: 'WS-1', n: 2, pass: true, sha: 'b2' }),
    at(58, { ev: 'verdict', ws: 'WS-1', sha: 'b2', pass: true }),
    at(60, { ev: 'integrated', ws: 'WS-1', commit: 'c1', source: 'b2', integration_sha: 'c1' }),
    at(62, { ev: 'check', ws: 'WS-2', n: 2, pass: true, sha: 'd2' }),
    at(63, { ev: 'flaky_gate', gate: 'G-check' }),
    at(64, { ev: 'verdict', ws: 'WS-2', sha: 'd2', pass: true }),
    at(66, { ev: 'integrated', ws: 'WS-2', commit: 'c2', source: 'd2', integration_sha: 'c2' }),
    at(68, { ev: 'ws_final', ws: 'WS-3', status: 'skipped', kind: 'circuit_breaker' }),
    at(70, { ev: 'run_finished' }),
    at(75, { ev: 'final_gate', pass: true, failed: null, first_bad_ws: null }),
  ]
}

function reportRun(events, mutate) {
  const repo = shopRepo()
  const plan = filledPlan(repo)
  plan.computed.schedule.table = [
    { k: 1, wall_p50: 80, wall_p90: 160, speedup: 1, efficiency: 1, idle_slot_minutes: 0 },
    { k: 2, wall_p50: 50, wall_p90: 95, speedup: 1.6, efficiency: 0.8, idle_slot_minutes: 12 },
  ]
  mutate?.(plan)
  const runDir = writeRun(repo, plan)
  const env = { repo, plan, runDir, base: plan.run.base_sha, ref: names.integrationRef('shop') }
  writeFileSync(paths(runDir).events, `${events(env).map((e) => JSON.stringify(e)).join('\n')}\n`)
  return { ...env, run: (...args) => cli('--run', runDir, ...args, { cwd: repo.root }) }
}

test('report: every number equals the hand-computed value', async () => {
  const env = reportRun(reportEvents)
  const r = await env.run('report')
  assert.equal(r.code, 0, r.stdout)
  assert.equal(r.json.path, join(env.runDir, 'report.md'))
  assert.equal(r.json.wall_minutes, 70)
  assert.equal(r.json.agent_minutes, 74) // (14+4) + (20+8) + (22+6)
  assert.equal(r.json.measured_speedup, 1.23) // 74 / 60
  assert.equal(r.json.predicted_wall_p50, 50)

  const m = readJson(join(env.runDir, 'metrics.json'))
  assert.equal(m.wall_minutes, 70)
  assert.equal(m.active_wall_minutes, 60, 'the 40-50 pause is excluded')
  assert.equal(m.paused_minutes, 10)
  assert.equal(m.agent_minutes, 74)
  assert.equal(m.measured_speedup, 1.23)
  assert.equal(m.claimed_speedup, 1.33) // sequential_p50 80 / 60
  assert.deepEqual(m.run, { status: 'finished', finished: true, started_ms: T0, ended_ms: T0 + 70 * 60000 })
  assert.deepEqual(m.time_in_state, { building: 56, validating: 18, waiting_to_merge: 8 })
  assert.equal(m.measured_bottleneck, 'building')
  assert.equal(m.flaky_gates, 1)
  assert.deepEqual(m.final_gate, { pass: true, failed: null, first_bad_ws: null })
  assert.deepEqual(m.counts, { merged: 3, skipped: 1 })
  assert.deepEqual(m.predicted, {
    chosen_k: 2, wall_p50: 50, wall_p90: 95, speedup: 1.6, sequential_p50: 80,
    bottleneck: 'critical_path', calibration_label: 'uncalibrated estimate',
  })
  const row = (w) => [w.id, w.status, w.attempts, w.checks, w.rounds, w.build_minutes, w.validate_minutes, w.merge_wait_minutes, w.estimate_ratio]
  assert.deepEqual(m.workstreams.map(row), [
    ['WS-0', 'merged', 1, 2, 0, 14, 4, 2, 0.9],
    ['WS-1', 'merged', 2, 2, 0, 20, 8, 2, 1.4],
    ['WS-2', 'merged', 2, 2, 1, 22, 6, 4, 1.4],
    ['WS-3', 'skipped', 0, 0, 0, 0, 0, 0, null],
  ])

  const md = readFileSync(r.json.path, 'utf8')
  assert.match(md, /\*\*Measured speedup\*\* \(agent-time divided by wall-clock\) \| 1\.23x/)
  assert.match(md, /\*\*Claimed speedup\*\* \(the planner's sequential estimate divided by wall-clock; estimate, not measured\) \| 1\.33x/)
  assert.match(md, /\| WS-2 \| User lookup \| merged \| 2 \| 2 \| 1 \| 22 \| 6 \| 4 \| 20 \| 1\.4 \|/)
  assert.match(md, /\| WS-3 \| skipped \| circuit_breaker \| - \|/, 'what did not merge, and why')
  assert.match(md, /Measured bottleneck: building\./)
  assert.match(md, /uncalibrated estimate/)
})

test('report: history gets one line per merged workstream, once across two runs', async () => {
  const env = reportRun(reportEvents)
  const first = await env.run('report')
  assert.equal(first.json.history_added, 3)
  const md = readFileSync(first.json.path, 'utf8')
  const metrics = readFileSync(join(env.runDir, 'metrics.json'), 'utf8')

  const second = await env.run('report')
  assert.equal(second.code, 0, second.stdout)
  assert.equal(second.json.history_added, 0)
  assert.equal(readFileSync(second.json.path, 'utf8'), md, 'the report is reproducible')
  assert.equal(readFileSync(join(env.runDir, 'metrics.json'), 'utf8'), metrics)

  const lines = readFileSync(paths(env.runDir).history, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines, [
    { slug: 'shop', ws: 'WS-0', size: 'S', kind: 'contract', risk: 'low', build_model: 'sonnet', checks: 2, build_minutes: 14, validate_minutes: 4, t: T0 + 20 * 60000 },
    { slug: 'shop', ws: 'WS-1', size: 'S', kind: 'feature', risk: 'low', build_model: 'sonnet', checks: 2, build_minutes: 20, validate_minutes: 8, t: T0 + 60 * 60000 },
    { slug: 'shop', ws: 'WS-2', size: 'S', kind: 'feature', risk: 'low', build_model: 'sonnet', checks: 2, build_minutes: 22, validate_minutes: 6, t: T0 + 66 * 60000 },
  ])
  assert.equal(readEvents(env.runDir).length, reportEvents(env).length, 'report appends no event')
})

test('report: an unfinished run is measured up to its last event', async () => {
  const env = reportRun((e) => [
    at(0, { ev: 'run_started' }),
    at(0, { ev: 'ws_started', ws: 'WS-0', wt: '/wt', branch: 'b', slot: 1, base_sha: e.base }),
    at(6, { ev: 'check', ws: 'WS-0', n: 1, pass: true, sha: 'a1' }),
    at(9, { ev: 'verdict', ws: 'WS-0', sha: 'a1', pass: true }),
    at(12, { ev: 'integrate_started', ids: ['WS-0'] }),
  ], (plan) => { plan.computed.schedule.table = [] })
  const r = await env.run('report')
  assert.equal(r.code, 0, r.stdout)
  assert.equal(r.json.wall_minutes, 12)
  assert.equal(r.json.agent_minutes, 9)
  assert.equal(r.json.measured_speedup, 0.75)
  assert.equal(r.json.predicted_wall_p50, null, 'no table row for the chosen k: nothing is invented')
  assert.equal(r.json.history_added, 0, 'nothing merged yet')
  assert.match(readFileSync(r.json.path, 'utf8'), /The run is not finished\. 0 of 4 workstreams merged\./)
})

test('report: a run that finished and was resumed is open again, and the gap is not active time', async () => {
  const env = reportRun((e) => [
    at(0, { ev: 'run_started' }),
    at(0, { ev: 'ws_started', ws: 'WS-0', wt: '/wt', branch: 'b', slot: 1, base_sha: e.base }),
    at(10, { ev: 'run_finished' }), // the first pass ended with WS-0 unfinished
    at(30, { ev: 'run_resumed' }),
    at(40, { ev: 'check', ws: 'WS-0', n: 1, pass: true, sha: 'a1' }),
    at(44, { ev: 'verdict', ws: 'WS-0', sha: 'a1', pass: true }),
  ])
  const r = await env.run('report')
  assert.equal(r.code, 0, r.stdout)
  const m = readJson(join(env.runDir, 'metrics.json'))
  assert.equal(m.run.finished, false)
  assert.equal(m.wall_minutes, 44, 'measured to the last event, not to the earlier finish')
  assert.equal(m.active_wall_minutes, 24, 'the 10-30 gap is excluded')
  assert.deepEqual([m.workstreams[0].build_minutes, m.workstreams[0].validate_minutes], [20, 4])
  assert.equal(m.measured_speedup, 1)
})

// Found by the end-to-end run: the scheduler was stopped with TaskStop and resumed ten hours later.
// A killed scheduler writes no run_paused, so the dead stretch was charged to every workstream that
// was waiting for its validator (634 minutes each) and to the wall-clock.
test('report: a scheduler killed without a pause event is not charged for the time it was dead', async () => {
  const kill = (e) => [
    at(0, { ev: 'run_started' }),
    at(0, { ev: 'ws_started', ws: 'WS-0', wt: '/wt/0', branch: 'b0', slot: 1, base_sha: e.base }),
    at(4, { ev: 'check', ws: 'WS-0', n: 1, pass: true, sha: 'a1' }),
    at(5, { ev: 'ws_started', ws: 'WS-1', wt: '/wt/1', branch: 'b1', slot: 2, base_sha: e.base }),
    at(6, { ev: 'check', ws: 'WS-1', n: 1, pass: true, sha: 'b1' }), // the last event before the kill
    at(606, { ev: 'run_resumed', reconciled: 0, broken_locks: [] }),
    at(609, { ev: 'verdict', ws: 'WS-0', sha: 'a1', pass: true }),
    at(610, { ev: 'integrated', ws: 'WS-0', commit: 'c0', source: 'a1', integration_sha: 'c0' }),
    at(611, { ev: 'verdict', ws: 'WS-1', sha: 'b1', pass: true }),
    at(612, { ev: 'integrated', ws: 'WS-1', commit: 'c1', source: 'b1', integration_sha: 'c1' }),
    at(613, { ev: 'run_finished' }),
  ]
  const env = reportRun(kill)
  const r = await env.run('report')
  assert.equal(r.code, 0, r.stdout)
  const m = readJson(join(env.runDir, 'metrics.json'))
  assert.equal(m.wall_minutes, 613)
  assert.equal(m.active_wall_minutes, 13, 'minutes 6 to 606 are not active time')
  assert.equal(m.paused_minutes, 600)
  assert.deepEqual([m.unrecorded_stops, m.unrecorded_stop_minutes], [1, 600])
  const row = (w) => [w.id, w.build_minutes, w.validate_minutes, w.merge_wait_minutes]
  assert.deepEqual(m.workstreams.slice(0, 2).map(row), [
    ['WS-0', 4, 5, 1], // validating 4-6 and 606-609
    ['WS-1', 1, 5, 1], // validating 606-611
  ])
  assert.equal(m.agent_minutes, 15)
  assert.equal(m.measured_speedup, 1.15) // 15 / 13
  const md = readFileSync(r.json.path, 'utf8')
  assert.match(md, /The scheduler stopped 1 time without recording it\./)
  assert.match(md, /600 min between the last recorded event and the resume are counted as paused/)

  // A resume repeated before the scheduler is relaunched is still one stop, and the whole stretch
  // stays paused.
  const twice = reportRun((e) => {
    const ev = kill(e)
    ev.splice(6, 0, at(608, { ev: 'run_resumed', reconciled: 0, broken_locks: [] }))
    return ev
  })
  await twice.run('report')
  const m2 = readJson(join(twice.runDir, 'metrics.json'))
  assert.deepEqual([m2.active_wall_minutes, m2.unrecorded_stops, m2.unrecorded_stop_minutes], [11, 1, 602])

  // A recorded pause is not an unrecorded stop.
  const recorded = reportRun(reportEvents)
  await recorded.run('report')
  const m3 = readJson(join(recorded.runDir, 'metrics.json'))
  assert.deepEqual([m3.unrecorded_stops, m3.unrecorded_stop_minutes], [0, 0])
  assert.doesNotMatch(readFileSync(join(recorded.runDir, 'report.md'), 'utf8'), /without recording it/)
})

test('report: no events is a refusal, and a zero-length run has speedup 0', async () => {
  const empty = reportRun(() => [])
  writeFileSync(paths(empty.runDir).events, '')
  assert.equal((await empty.run('report')).code, 3)

  const instant = reportRun(() => [at(0, { ev: 'run_started' })])
  const r = await instant.run('report')
  assert.equal(r.code, 0, r.stdout)
  assert.deepEqual([r.json.wall_minutes, r.json.agent_minutes, r.json.measured_speedup], [0, 0, 0])
})
