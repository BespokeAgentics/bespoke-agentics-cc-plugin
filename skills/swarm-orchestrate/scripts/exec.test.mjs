// Run: node --test skills/swarm-orchestrate/scripts/exec.test.mjs
//
// The execution commands, against throwaway repositories only (testkit, under os.tmpdir()).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { listWorktrees, names } from './lib/git.mjs'
import { compare, snapshot } from './lib/guard.mjs'
import { detectProvision } from './lib/provision.mjs'
import { appendEvent, readEvents, readState } from './lib/state.mjs'
import {
  SWARM, cli, cliSpawn, filledPlan, shopRepo, writeRun,
} from './testkit.mjs'

const SLUG = 'shop'
const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).replace(/\n+$/, '')
const gTry = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' })
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const sha1 = (buf) => createHash('sha1').update(buf).digest('hex')

function edit(wt, path, body) {
  mkdirSync(dirname(join(wt, path)), { recursive: true })
  writeFileSync(join(wt, path), body)
}

// shopRepo -> filledPlan -> writeRun -> init. `before` runs on the repo before the plan records
// HEAD; `tweak` edits the plan; `init: false` stops before the init command.
async function initRun({ files = {}, before, tweak, init = true } = {}) {
  const repo = shopRepo(files)
  if (before) before(repo)
  const plan = filledPlan(repo, SLUG)
  if (tweak) tweak(plan, repo)
  const runDir = writeRun(repo, plan)
  const r = {
    repo, plan, runDir, root: repo.root,
    sw: (...args) => cli('--run', runDir, ...args),
    spawn: (...args) => cliSpawn(['--run', runDir, ...args]),
    intWt: names.integrationWorktree(repo.root, SLUG),
    intRef: names.integrationRef(SLUG),
    wt: (id) => names.wsWorktree(repo.root, SLUG, id),
    branch: (id) => names.wsBranch(SLUG, id),
    state: () => readState(runDir),
    events: () => readEvents(runDir),
    ws: (id) => readState(runDir).workstreams[id],
    checkFile: (id, n) => readJson(join(runDir, 'ws', id, `check-${n}.json`)),
  }
  if (init) assert.equal((await r.sw('init')).code, 0)
  return r
}

// A merged workstream without the integrate command: a commit with the three trailers in the
// integration worktree, and the integration branch moved to it.
function fakeMerge(r, id, files, source) {
  for (const [path, body] of Object.entries(files)) edit(r.intWt, path, body)
  g(r.intWt, 'add', '-A')
  const msg = `feat: ${id}\n\nSwarm-Run: ${SLUG}\nSwarm-Workstream: ${id}\nSwarm-Source: ${source ?? r.plan.run.base_sha}`
  g(r.intWt, 'commit', '-q', '-m', msg)
  const sha = g(r.intWt, 'rev-parse', 'HEAD')
  g(r.root, 'update-ref', r.intRef, sha)
  return sha
}

// start + one owned edit + check, expected to pass. Returns the checked SHA.
async function buildAndCheck(r, id, path, body) {
  assert.equal((await r.sw('start', '--ws', id)).code, 0)
  edit(r.wt(id), path, body)
  const c = await r.sw('check', '--ws', id)
  assert.equal(c.code, 0, JSON.stringify(c.json))
  return c.json.sha
}

function deadPid() {
  return spawnSync(process.execPath, ['-e', '0']).pid
}

function holdLock(runDir, name, pid) {
  const dir = join(runDir, 'locks', `${name}.lock`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid, t: Date.now() }))
  return dir
}

// ---------------------------------------------------------------------------------------------
// 1-3 · preflight and the user's checkout
// ---------------------------------------------------------------------------------------------

test('a dirty tree disjoint from the plan: no stops, and the checkout stays byte-identical', async () => {
  const r = await initRun({
    init: false,
    before: (repo) => {
      repo.write('README.md', '# shop\nstashed line\n')
      repo.git('stash', 'push', '-q') // one stash entry; HEAD does not move
      repo.write('README.md', '# shop\nedited by the user\n')
      repo.write('docs/staged.md', 'staged\n')
      repo.git('add', 'docs/staged.md')
      repo.write('notes.txt', 'untracked\n')
    },
  })
  const capture = () => ({
    index: sha1(readFileSync(join(r.root, '.git', 'index'))),
    head: g(r.root, 'rev-parse', 'HEAD'),
    branch: g(r.root, 'symbolic-ref', 'HEAD'),
    entries: g(r.root, 'ls-files', '-s'),
    stash: g(r.root, 'stash', 'list'),
    stashSha: g(r.root, 'rev-parse', 'refs/stash'),
    status: g(r.root, 'status', '--porcelain', '--untracked-files=all'),
    readme: readFileSync(join(r.root, 'README.md'), 'utf8'),
    staged: readFileSync(join(r.root, 'docs/staged.md'), 'utf8'),
    notes: readFileSync(join(r.root, 'notes.txt'), 'utf8'),
  })
  const before = capture()

  const pre = await r.sw('preflight')
  assert.equal(pre.code, 0, JSON.stringify(pre.json))
  assert.deepEqual(pre.json.stops, [])
  assert.deepEqual(pre.json.dirty_overlap, [])
  assert.equal(pre.json.provision, 'none')
  assert.ok(existsSync(pre.json.path))

  assert.equal((await r.sw('init')).code, 0)
  await buildAndCheck(r, 'WS-0', 'src/types.ts', 'export type Id = string\nexport type Order = { id: Id }\n')

  assert.deepEqual(capture(), before)
  // The work is in the worktree's branch, not in the checkout.
  assert.equal(readFileSync(join(r.root, 'src/types.ts'), 'utf8'), 'export type Id = string\n')
})

test('a dirty file inside an owned path stops preflight with dirty_overlap', async () => {
  const r = await initRun({ init: false })
  r.repo.write('src/orders/order.ts', 'export const order = 2\n')
  const pre = await r.sw('preflight')
  assert.equal(pre.code, 1)
  assert.equal(pre.json.kind, 'stops')
  assert.deepEqual(pre.json.stops.map((s) => s.code), ['dirty_overlap'])
  assert.deepEqual(pre.json.dirty_overlap, ['src/orders/order.ts'])
  assert.deepEqual(readJson(pre.json.path).dirty_overlap, ['src/orders/order.ts'])
})

test('preflight: a staged rename out of an owned directory is still an overlap', async () => {
  const r = await initRun({ init: false })
  r.repo.git('mv', 'src/users/user.ts', 'elsewhere.ts')
  const pre = await r.sw('preflight')
  assert.equal(pre.code, 1)
  assert.deepEqual(pre.json.dirty_overlap, ['src/users/user.ts'])
})

test('preflight: base_moved, plan_changed, existing_run, red_baseline and its waiver', async () => {
  const codes = (out) => out.json.stops.map((s) => s.code)

  const moved = await initRun({ init: false })
  moved.repo.write('docs/later.md', 'later\n')
  moved.repo.commitAll('a commit after the plan')
  assert.deepEqual(codes(await moved.sw('preflight')), ['base_moved'])

  const changed = await initRun({ init: false })
  writeFileSync(join(changed.runDir, 'approval.json'), JSON.stringify({ plan_hash: 'sha1:something-else', k: 2, answers: {} }))
  const pc = await changed.sw('preflight')
  assert.deepEqual(codes(pc), ['plan_changed'])
  assert.match(pc.json.stops[0].detail, /E-HASH/)

  const existing = await initRun({ init: false })
  existing.repo.git('branch', names.integrationBranch(SLUG))
  assert.deepEqual(codes(await existing.sw('preflight')), ['existing_run'])

  // The same branch and worktree after a real init are a resume, not a stop.
  const resumed = await initRun()
  const again = await resumed.sw('preflight')
  assert.equal(again.code, 0, JSON.stringify(again.json))

  const red = await initRun({ init: false })
  writeFileSync(join(red.runDir, 'baseline.json'), JSON.stringify({
    dirty_files: 0, gates: { 'G-check': { cmd: 'sh gate.sh', exit: 1, seconds: 1 }, 'G-other': { cmd: 'false', exit: 1, seconds: 1 } },
  }))
  // G-other is red too, but no worktree or merge runs it.
  const rb = await red.sw('preflight')
  assert.deepEqual(codes(rb), ['red_baseline'])
  assert.match(rb.json.stops[0].detail, /G-check/)
  assert.doesNotMatch(rb.json.stops[0].detail, /G-other/)
  writeFileSync(join(red.runDir, 'approval.json'), JSON.stringify({
    plan_hash: red.plan.computed.plan_hash, k: 2, answers: { waive_baseline: ['G-check'] },
  }))
  assert.equal((await red.sw('preflight')).code, 0)
})

test('preflight: detached_head, submodules, shallow_clone', async () => {
  const codes = (out) => out.json.stops.map((s) => s.code)

  const detached = await initRun({ init: false })
  detached.repo.git('checkout', '-q', '--detach')
  assert.deepEqual(codes(await detached.sw('preflight')), ['detached_head'])

  // A tracked .gitmodules is enough: the stop is about what a worktree would be missing.
  const sub = await initRun({ init: false, files: { '.gitmodules': '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n' } })
  assert.deepEqual(codes(await sub.sw('preflight')), ['submodules'])

  const origin = shopRepo()
  const dst = join(realpathSync(mkdtempSync(join(tmpdir(), 'swarm-shallow-'))), 'clone')
  assert.equal(gTry(tmpdir(), 'clone', '-q', '--depth', '1', `file://${origin.root}`, dst).status, 0)
  const clone = { root: dst, head: () => g(dst, 'rev-parse', 'HEAD') }
  const runDir = writeRun(clone, filledPlan(clone, SLUG))
  assert.deepEqual(codes(await cli('--run', runDir, 'preflight')), ['shallow_clone'])
})

test('baseline runs each gate once, records exit codes, and exits 1 when one is red', async () => {
  const r = await initRun({ init: false })
  r.repo.write('notes.txt', 'untracked\n')
  assert.equal((await r.sw('baseline')).code, 2)
  const out = await r.sw('baseline', '--gate', 'G-check=sh gate.sh', '--gate', 'G-red=echo nope; exit 3')
  assert.equal(out.code, 1)
  assert.deepEqual(out.json.red, ['G-red'])
  assert.equal(out.json.gates['G-check'].exit, 0)
  assert.equal(out.json.dirty_files, 1)
  const file = readJson(join(r.runDir, 'baseline.json'))
  assert.equal(file.gates['G-red'].exit, 3)
  assert.equal(file.gates['G-red'].cmd, 'echo nope; exit 3')
  assert.match(readFileSync(out.json.detail_path, 'utf8'), /nope/)
  assert.equal(r.events().filter((e) => e.ev === 'baseline').length, 1)
  assert.equal((await r.sw('baseline', '--gate', 'G-check=sh gate.sh')).code, 0)
})

// ---------------------------------------------------------------------------------------------
// 4 · init
// ---------------------------------------------------------------------------------------------

test('init is idempotent; the integration worktree is detached and locked; nothing shows in git status', async () => {
  const r = await initRun({
    init: false,
    tweak: (plan) => {
      plan.hotspots.push({ id: 'HS-2', path: 'CHANGELOG.md', kind: 'log', strategy: 'union', owner: null, writers: ['WS-1', 'WS-2'], evidence: 'append-only', origin: 'planner' })
    },
  })
  const first = await r.sw('init')
  assert.equal(first.code, 0, JSON.stringify(first.json))
  assert.equal(first.json.already, false)
  assert.equal(first.json.integration_branch, 'swarm/shop/integration')
  assert.equal(first.json.integration_wt, r.intWt)
  assert.equal(first.json.base_sha, r.plan.run.base_sha)

  const wt = listWorktrees(r.root).find((w) => w.path === r.intWt)
  assert.ok(wt, 'the integration worktree is registered')
  assert.equal(wt.detached, true)
  assert.equal(wt.locked, true)
  assert.equal(wt.head, r.plan.run.base_sha)
  assert.equal(g(r.root, 'rev-parse', r.intRef), r.plan.run.base_sha)

  assert.ok(readFileSync(join(r.root, '.git', 'info', 'exclude'), 'utf8').split('\n').includes('.claude/worktrees/'))
  assert.equal(g(r.root, 'status', '--porcelain', '--untracked-files=all'), '')
  assert.equal(g(r.root, 'symbolic-ref', '--short', 'HEAD'), 'main')
  assert.ok(existsSync(join(r.runDir, 'guard-base.json')))

  const attributes = () => readFileSync(join(r.root, '.git', 'info', 'attributes'), 'utf8')
  assert.equal(attributes(), '/CHANGELOG.md merge=union\n')

  const second = await r.sw('init')
  assert.equal(second.code, 0)
  assert.equal(second.json.already, true)
  assert.equal(r.events().filter((e) => e.ev === 'run_initialized').length, 1)
  assert.equal(attributes(), '/CHANGELOG.md merge=union\n')
  assert.deepEqual(Object.keys(r.state().workstreams), ['WS-0', 'WS-1', 'WS-2', 'WS-3'])
})

test('init refuses an integration branch that already sits at another commit', async () => {
  const r = await initRun({ init: false })
  r.repo.write('docs/later.md', 'later\n')
  const other = r.repo.commitAll('not the base')
  r.repo.git('update-ref', r.intRef, other)
  const out = await r.sw('init')
  assert.equal(out.code, 3)
  assert.equal(out.json.kind, 'branch_exists')
})

// ---------------------------------------------------------------------------------------------
// 5-6 · start
// ---------------------------------------------------------------------------------------------

test('start refuses an unmerged dependency; after the merge the new worktree has the dependency\'s file', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-1')).code, 3)
  const refused = await r.sw('start', '--ws', 'WS-1')
  assert.equal(refused.json.kind, 'deps_unmerged')
  assert.deepEqual(refused.json.missing, ['WS-0'])
  assert.equal(existsSync(r.wt('WS-1')), false)

  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  const tip = fakeMerge(r, 'WS-0', { 'src/contract.ts': 'export type Order = { id: string }\n' })

  const out = await r.sw('start', '--ws', 'WS-1')
  assert.equal(out.code, 0, JSON.stringify(out.json))
  assert.equal(out.json.wt, r.wt('WS-1'))
  assert.equal(out.json.branch, 'swarm/shop/ws-1')
  assert.equal(out.json.sha, tip)
  assert.equal(out.json.already, false)
  assert.equal(readFileSync(join(r.wt('WS-1'), 'src/contract.ts'), 'utf8'), 'export type Order = { id: string }\n')
  assert.equal(r.ws('WS-1').status, 'building')
  assert.equal(r.ws('WS-1').base_sha, tip)
  assert.equal(listWorktrees(r.root).find((w) => w.path === r.wt('WS-1')).locked, true)

  // Not initialized, unknown id, malformed id.
  const cold = await initRun({ init: false })
  assert.equal((await cold.sw('start', '--ws', 'WS-0')).json.kind, 'not_initialized')
  assert.equal((await r.sw('start', '--ws', 'WS-9')).json.kind, 'unknown_ws')
  assert.equal((await r.sw('start', '--ws', '../x')).code, 2)
})

test('start twice is "already"; slots are distinct, and reused once their holder is merged or final', async () => {
  // WS-3 normally waits for WS-1 and WS-2; here it only needs WS-0, so three can be alive at once.
  const r = await initRun({ tweak: (plan) => { plan.computed.deps_effective['WS-3'] = ['WS-0'] } })
  const a = await r.sw('start', '--ws', 'WS-0')
  assert.equal(a.json.slot, 1)
  const again = await r.sw('start', '--ws', 'WS-0')
  assert.equal(again.code, 0)
  assert.equal(again.json.already, true)
  assert.equal(again.json.slot, 1)
  assert.equal(again.json.wt, a.json.wt)
  assert.equal(again.json.sha, a.json.sha)
  assert.equal(r.events().filter((e) => e.ev === 'ws_started').length, 1)

  // A second run in the same repository shape: two workstreams alive at once.
  fakeMerge(r, 'WS-0', { 'src/types.ts': 'export type Id = string\nexport type Order = { id: Id }\n' })
  const one = await r.sw('start', '--ws', 'WS-1')
  const two = await r.sw('start', '--ws', 'WS-2')
  assert.equal(one.json.slot, 1, 'WS-0 is merged, so its slot is free again')
  assert.equal(two.json.slot, 2)
  assert.notEqual(one.json.slot, two.json.slot)
  assert.equal((await r.sw('start', '--ws', 'WS-0')).json.kind, 'already_merged')

  // WS-1 ends without merging: its slot goes to the next workstream that starts.
  const results = join(r.runDir, 'results.json')
  writeFileSync(results, JSON.stringify({ results: [{ id: 'WS-1', status: 'failed', kind: 'attempts_exhausted' }] }))
  assert.equal((await r.sw('record', '--results', results)).code, 0)
  const three = await r.sw('start', '--ws', 'WS-3')
  assert.equal(three.code, 0, JSON.stringify(three.json))
  assert.equal(three.json.slot, 1)

  // Retried, WS-1 finds its old slot taken and gets a free one; no two live workstreams share one.
  await r.sw('args', '--retry-failed')
  const back = await r.sw('start', '--ws', 'WS-1')
  assert.equal(back.json.already, true)
  assert.equal(back.json.slot, 3)
  const live = ['WS-1', 'WS-2', 'WS-3'].map((id) => r.ws(id).slot)
  assert.equal(new Set(live).size, 3)
})

test('start: branch_diverged when the branch no longer descends from its base; a clean leftover branch is reused', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  const tree = g(r.root, 'rev-parse', 'HEAD^{tree}')
  const orphan = g(r.root, 'commit-tree', tree, '-m', 'unrelated history')
  g(r.root, 'update-ref', `refs/heads/${r.branch('WS-0')}`, orphan)
  const out = await r.sw('start', '--ws', 'WS-0')
  assert.equal(out.code, 3)
  assert.equal(out.json.kind, 'branch_diverged')

  const left = await initRun()
  g(left.root, 'branch', left.branch('WS-0'), left.plan.run.base_sha)
  const reuse = await left.sw('start', '--ws', 'WS-0')
  assert.equal(reuse.code, 0, JSON.stringify(reuse.json))
  assert.equal(reuse.json.already, false)
  assert.equal(g(left.wt('WS-0'), 'symbolic-ref', '--short', 'HEAD'), left.branch('WS-0'))

  const bad = await initRun()
  const tree2 = g(bad.root, 'rev-parse', 'HEAD^{tree}')
  g(bad.root, 'update-ref', `refs/heads/${bad.branch('WS-0')}`, g(bad.root, 'commit-tree', tree2, '-m', 'unrelated'))
  const refused = await bad.sw('start', '--ws', 'WS-0')
  assert.equal(refused.json.kind, 'branch_diverged')
  assert.equal(existsSync(bad.wt('WS-0')), false)
})

// ---------------------------------------------------------------------------------------------
// 7-9 · check
// ---------------------------------------------------------------------------------------------

test('check: an owned edit passes and the commit holds only owned files; anything else is refused and nothing is staged', async () => {
  const r = await initRun()
  fakeMerge(r, 'WS-0', { 'src/types.ts': 'export type Id = string\nexport type Order = { id: Id }\n' })
  assert.equal((await r.sw('start', '--ws', 'WS-1')).code, 0)
  const wt = r.wt('WS-1')

  edit(wt, 'src/orders/order.ts', 'export const order = 2 as any // eslint-disable-line\n')
  edit(wt, 'src/orders/total.ts', 'export const total = 3\n')
  const ok = await r.sw('check', '--ws', 'WS-1')
  assert.equal(ok.code, 0, JSON.stringify(ok.json))
  assert.equal(ok.json.kind, 'ok')
  assert.equal(ok.json.n, 1)
  assert.equal(ok.json.sha, g(wt, 'rev-parse', 'HEAD'))
  assert.equal(ok.json.smells.as_any, 1)
  assert.equal(ok.json.smells.eslint_disable, 1)
  assert.equal(ok.json.smells.skip, 0)
  assert.deepEqual(g(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['src/orders/order.ts', 'src/orders/total.ts'])
  assert.equal(g(wt, 'log', '-1', '--format=%s'), 'wip(WS-1): check 1')
  assert.equal(g(wt, 'status', '--porcelain'), '')
  const rec = r.checkFile('WS-1', 1)
  assert.equal(rec.pass, true)
  assert.equal(rec.sha, ok.json.sha)
  assert.equal(rec.ws, 'WS-1')
  assert.equal(rec.base_sha, r.ws('WS-1').base_sha)
  assert.deepEqual(rec.changed, ['src/orders/order.ts', 'src/orders/total.ts'])
  assert.deepEqual(rec.offenders, [])
  assert.deepEqual(rec.gates.map((x) => [x.id, x.exit]), [['G-check', 0]])
  assert.equal(ok.json.detail_path, join(r.runDir, 'ws', 'WS-1', 'check-1.json'))
  assert.match(readFileSync(join(r.runDir, 'ws', 'WS-1', 'check-1.log'), 'utf8'), /gate ok/)
  assert.equal(r.ws('WS-1').status, 'checked')
  assert.equal(r.ws('WS-1').checked_sha, ok.json.sha)

  // Outside the surface: one tracked file, one untracked file. An owned edit rides along and
  // must not be committed either.
  const head = g(wt, 'rev-parse', 'HEAD')
  edit(wt, 'README.md', '# shop\nedited by WS-1\n')
  edit(wt, 'src/users/new.ts', 'export const sneaky = 1\n')
  edit(wt, 'src/orders/total.ts', 'export const total = 4\n')
  const out = await r.sw('check', '--ws', 'WS-1')
  assert.equal(out.code, 1)
  assert.equal(out.json.kind, 'ownership')
  assert.deepEqual(out.json.offenders, ['README.md', 'src/users/new.ts'])
  assert.equal(g(wt, 'rev-parse', 'HEAD'), head, 'nothing was committed')
  assert.equal(g(wt, 'diff', '--cached', '--name-only'), '', 'nothing was staged')
  assert.equal(r.checkFile('WS-1', 2).pass, false)
  assert.equal(r.ws('WS-1').status, 'building')
  edit(wt, 'README.md', '# shop\n')
  rmSync(join(wt, 'src/users/new.ts'))

  // A directory entry owns its own prefix only.
  edit(wt, 'src/orders2/x.ts', 'export const x = 1\n')
  const prefix = await r.sw('check', '--ws', 'WS-1')
  assert.equal(prefix.json.kind, 'ownership')
  assert.deepEqual(prefix.json.offenders, ['src/orders2/x.ts'])
  rmSync(join(wt, 'src/orders2'), { recursive: true })

  // A rename is a delete plus an add: the new path is judged on its own.
  mkdirSync(join(wt, 'src/moved'), { recursive: true })
  renameSync(join(wt, 'src/orders/order.ts'), join(wt, 'src/moved/order.ts'))
  const moved = await r.sw('check', '--ws', 'WS-1')
  assert.equal(moved.json.kind, 'ownership')
  assert.deepEqual(moved.json.offenders, ['src/moved/order.ts'])
  const movedRec = r.checkFile('WS-1', 4)
  assert.ok(movedRec.changed.includes('src/orders/order.ts'))
  assert.ok(movedRec.changed.includes('src/moved/order.ts'))

  // Inside the surface the same rename is fine, and the deletion is committed with it.
  renameSync(join(wt, 'src/moved/order.ts'), join(wt, 'src/orders/renamed.ts'))
  rmSync(join(wt, 'src/moved'), { recursive: true })
  const renamed = await r.sw('check', '--ws', 'WS-1')
  assert.equal(renamed.code, 0, JSON.stringify(renamed.json))
  assert.deepEqual(g(wt, 'ls-files', 'src/orders').split('\n').sort(), ['src/orders/renamed.ts', 'src/orders/total.ts'])
  assert.equal(g(wt, 'status', '--porcelain'), '')
})

test('check: a path staged by the agent outside its surface is caught even when the file is gone again', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  const wt = r.wt('WS-0')
  edit(wt, 'src/types.ts', 'export type Id = number\n')
  edit(wt, 'src/users/staged.ts', 'export const s = 1\n')
  g(wt, 'add', 'src/users/staged.ts')
  rmSync(join(wt, 'src/users/staged.ts'))
  const out = await r.sw('check', '--ws', 'WS-0')
  assert.equal(out.json.kind, 'ownership')
  assert.deepEqual(out.json.offenders, ['src/users/staged.ts'])
})

test('check: an edit that landed in the main checkout is an escape; an unrelated user edit is only counted', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  edit(r.wt('WS-0'), 'src/types.ts', 'export type Id = string\nexport type User = { id: Id }\n')
  // The agent used a path under the project root instead of its worktree.
  edit(r.root, 'src/types.ts', 'export type Id = string\nexport type Stray = 1\n')
  const out = await r.sw('check', '--ws', 'WS-0')
  assert.equal(out.code, 1)
  assert.equal(out.json.kind, 'escape')
  assert.deepEqual(out.json.offenders, ['src/types.ts'])
  // The script reports; it does not repair the user's checkout.
  assert.equal(readFileSync(join(r.root, 'src/types.ts'), 'utf8'), 'export type Id = string\nexport type Stray = 1\n')

  edit(r.root, 'src/types.ts', 'export type Id = string\n')
  edit(r.root, 'README.md', '# shop\nthe user keeps working\n')
  const ok = await r.sw('check', '--ws', 'WS-0')
  assert.equal(ok.code, 0, JSON.stringify(ok.json))
  assert.equal(r.checkFile('WS-0', 2).user_changes, 1)
})

test('guard: a second edit to an already-dirty file is a change; an untouched dirty file is not', () => {
  const repo = shopRepo()
  repo.write('README.md', '# shop\nfirst\n')
  repo.write('notes.txt', 'n\n')
  const base = snapshot(repo.root)
  assert.deepEqual(Object.keys(base.files), ['README.md', 'notes.txt'])
  assert.deepEqual(compare(base, repo.root).changed, [])
  repo.write('README.md', '# shop\nsecond\n')
  repo.write('src/new.ts', 'x\n')
  rmSync(join(repo.root, 'notes.txt'))
  assert.deepEqual(compare(base, repo.root).changed, ['README.md', 'notes.txt', 'src/new.ts'])
})

test('check: empty_diff, a red gate with its output in the log, and checks_exhausted at the cap', async () => {
  const r = await initRun({ tweak: (plan) => { plan.run.limits.checks_per_ws = 3 } })
  assert.equal((await r.sw('check', '--ws', 'WS-0')).json.kind, 'not_started')
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)

  const empty = await r.sw('check', '--ws', 'WS-0')
  assert.equal(empty.code, 1)
  assert.equal(empty.json.kind, 'empty_diff')
  assert.equal(r.checkFile('WS-0', 1).kind, 'empty_diff')

  edit(r.wt('WS-0'), 'src/types.ts', 'export type Id = string // BROKEN\n')
  const red = await r.sw('check', '--ws', 'WS-0')
  assert.equal(red.code, 1)
  assert.equal(red.json.kind, 'gate')
  assert.equal(red.json.failed_gate, 'G-check')
  assert.equal(red.json.n, 2)
  const rec = r.checkFile('WS-0', 2)
  assert.equal(rec.pass, false)
  // A red gate is run a second time before the check is called red: both runs are on record.
  assert.deepEqual(rec.gates.map((x) => [x.id, x.exit, x.rerun === true]), [['G-check', 1, false], ['G-check', 1, true]])
  assert.equal(rec.flaky_gates, undefined)
  assert.match(readFileSync(rec.log_path, 'utf8'), /gate: BROKEN marker found[\s\S]*--- rerun from G-check, with no other gate running ---[\s\S]*gate: BROKEN marker found/)
  assert.equal(r.ws('WS-0').status, 'building')
  assert.equal(r.ws('WS-0').kind, 'gate')
  // The work is committed before the gates run, so the validator and the next attempt see it.
  assert.equal(g(r.wt('WS-0'), 'status', '--porcelain'), '')

  edit(r.wt('WS-0'), 'src/types.ts', 'export type Id = string\nexport type Order = { id: Id }\n')
  const green = await r.sw('check', '--ws', 'WS-0')
  assert.equal(green.code, 0, JSON.stringify(green.json))
  assert.equal(green.json.n, 3)

  const over = await r.sw('check', '--ws', 'WS-0')
  assert.equal(over.code, 3)
  assert.equal(over.json.kind, 'checks_exhausted')
  assert.equal(existsSync(join(r.runDir, 'ws', 'WS-0', 'check-4.json')), false)
})

test('check: a gate past its time limit is gate_timeout and its whole process tree is killed', async () => {
  const pidFile = join(realpathSync(mkdtempSync(join(tmpdir(), 'swarm-pid-'))), 'sleeper.pid')
  const r = await initRun({
    tweak: (plan) => {
      plan.run.limits.gate_timeout_seconds = 1
      plan.gates.catalog[0].cmd = `sleep 30 & echo $! > ${pidFile}; wait`
    },
  })
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  edit(r.wt('WS-0'), 'src/types.ts', 'export type Id = number\n')
  const started = Date.now()
  const out = await r.sw('check', '--ws', 'WS-0')
  assert.equal(out.code, 1)
  assert.equal(out.json.kind, 'gate_timeout')
  assert.ok(Date.now() - started < 15000, 'the check did not wait for the sleeper')
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  let alive = true
  for (let i = 0; i < 40 && alive; i++) {
    try { process.kill(pid, 0); await new Promise((res) => { setTimeout(res, 50) }) } catch { alive = false }
  }
  assert.equal(alive, false, 'the background child of the gate was killed with it')
})

test('check: branch_integrity when the worktree left its branch', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  edit(r.wt('WS-0'), 'src/types.ts', 'export type Id = number\n')
  g(r.wt('WS-0'), 'checkout', '-q', '--detach')
  const out = await r.sw('check', '--ws', 'WS-0')
  assert.equal(out.code, 1)
  assert.equal(out.json.kind, 'branch_integrity')
})

test('check: a file hidden from git by an index flag is branch_integrity, not a silent pass', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  const wt = r.wt('WS-0')
  edit(wt, 'src/types.ts', 'export type Id = number\n')
  // An edit outside the surface that `git diff` no longer reports.
  g(wt, 'update-index', '--assume-unchanged', 'README.md')
  edit(wt, 'README.md', '# shop\nthe gates would see this, the commit would not\n')
  assert.equal(g(wt, 'diff', '--name-only'), 'src/types.ts')
  const out = await r.sw('check', '--ws', 'WS-0')
  assert.equal(out.code, 1)
  assert.equal(out.json.kind, 'branch_integrity')
  assert.match(r.checkFile('WS-0', 1).problems.join('\n'), /README\.md/)
  assert.equal(g(wt, 'rev-list', '--count', `${r.ws('WS-0').base_sha}..HEAD`), '0', 'nothing was committed')
})

// ---------------------------------------------------------------------------------------------
// 10 · verdict
// ---------------------------------------------------------------------------------------------

test('verdict: no_passing_check, exactly one of pass and fail, the verdict file, stale_sha', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  const wt = r.wt('WS-0')
  const untested = g(wt, 'rev-parse', 'HEAD')
  const none = await r.sw('verdict', '--ws', 'WS-0', '--sha', untested, '--pass')
  assert.equal(none.code, 3)
  assert.equal(none.json.kind, 'no_passing_check')

  edit(wt, 'src/types.ts', 'export type Id = string\nexport type Order = { id: Id }\n')
  const sha = (await r.sw('check', '--ws', 'WS-0')).json.sha
  assert.equal((await r.sw('verdict', '--ws', 'WS-0', '--sha', sha, '--pass', '--fail')).code, 2)
  assert.equal((await r.sw('verdict', '--ws', 'WS-0', '--sha', sha)).code, 2)

  const detail = join(r.runDir, 'verdict-input.json')
  writeFileSync(detail, JSON.stringify({ pass: true, sha, findings: ['minor | src/types.ts:2 | naming | Order'] }))
  const ok = await r.sw('verdict', '--ws', 'WS-0', '--sha', sha, '--pass', '--file', detail)
  assert.equal(ok.code, 0, JSON.stringify(ok.json))
  assert.equal(ok.json.sha, sha)
  assert.equal(ok.json.pass, true)
  const file = readJson(join(r.runDir, 'ws', 'WS-0', `verdict-${sha}.json`))
  assert.deepEqual(file, { ws: 'WS-0', sha, pass: true, detail: { pass: true, sha, findings: ['minor | src/types.ts:2 | naming | Order'] } })
  assert.equal(r.ws('WS-0').status, 'validated')
  assert.equal(r.ws('WS-0').verdict_sha, sha)

  const failed = await r.sw('verdict', '--ws', 'WS-0', '--sha', sha, '--fail')
  assert.equal(failed.code, 0)
  assert.equal(readJson(join(r.runDir, 'ws', 'WS-0', `verdict-${sha}.json`)).pass, false)
  assert.equal(r.ws('WS-0').status, 'building')

  // The branch moved on: the checked SHA is no longer what would be merged.
  g(wt, 'commit', '-q', '--allow-empty', '-m', 'a commit after the check')
  const stale = await r.sw('verdict', '--ws', 'WS-0', '--sha', sha, '--pass')
  assert.equal(stale.code, 3)
  assert.equal(stale.json.kind, 'stale_sha')
  const st = await r.sw('status', '--ws', 'WS-0')
  assert.equal(st.json.checked_sha, '', 'a checked SHA that is not the tip is not reported')
})

// ---------------------------------------------------------------------------------------------
// 11 · sync
// ---------------------------------------------------------------------------------------------

test('sync: a clean merge moves the ownership base; a conflict leaves markers and must be resolved', async () => {
  const r = await initRun()
  fakeMerge(r, 'WS-0', { 'src/types.ts': 'export type Id = string\nexport type Order = { id: Id }\n' })
  const first = await buildAndCheck(r, 'WS-1', 'src/orders/order.ts', 'export const order = 2\n')
  const wt = r.wt('WS-1')

  edit(wt, 'src/orders/draft.ts', 'export const draft = 1\n')
  const dirty = await r.sw('sync', '--ws', 'WS-1')
  assert.equal(dirty.code, 3)
  assert.equal(dirty.json.kind, 'dirty')
  rmSync(join(wt, 'src/orders/draft.ts'))

  // Up to date already: nothing to merge, nothing recorded.
  const noop = await r.sw('sync', '--ws', 'WS-1')
  assert.equal(noop.code, 0)
  assert.equal(noop.json.already, true)

  // Another workstream merges files this one does not own.
  const tip = fakeMerge(r, 'WS-2', { 'src/users/user.ts': 'export const user = 2\n', 'src/users/extra.ts': 'export const extra = 1\n' })
  const clean = await r.sw('sync', '--ws', 'WS-1')
  assert.equal(clean.code, 0, JSON.stringify(clean.json))
  assert.equal(clean.json.clean, true)
  assert.equal(clean.json.base_sha, tip)
  assert.equal(r.ws('WS-1').base_sha, tip)
  assert.equal(r.ws('WS-1').status, 'building')
  assert.equal(r.ws('WS-1').rounds, 1)
  assert.ok(existsSync(join(wt, 'src/users/extra.ts')))
  assert.notEqual(g(wt, 'rev-parse', 'HEAD'), first)

  // Measured against the old base, src/users/* would now look like this workstream's edits.
  const after = await r.sw('check', '--ws', 'WS-1')
  assert.equal(after.code, 0, JSON.stringify(after.json))
  assert.deepEqual(r.checkFile('WS-1', after.json.n).changed, ['src/orders/order.ts'])

  // The integration branch now changes the very file this workstream changed.
  const tip2 = fakeMerge(r, 'WS-2', { 'src/orders/order.ts': 'export const order = 99\n' })
  const conflict = await r.sw('sync', '--ws', 'WS-1')
  assert.equal(conflict.code, 1)
  assert.equal(conflict.json.kind, 'conflict')
  assert.equal(conflict.json.clean, false)
  assert.deepEqual(conflict.json.conflicted, ['src/orders/order.ts'])
  assert.match(readFileSync(join(wt, 'src/orders/order.ts'), 'utf8'), /^<<<<<<< /m)
  assert.equal(r.ws('WS-1').base_sha, tip2)

  const repeat = await r.sw('sync', '--ws', 'WS-1')
  assert.equal(repeat.code, 1)
  assert.equal(repeat.json.already, true)
  assert.equal(r.events().filter((e) => e.ev === 'synced').length, 2)

  const unresolved = await r.sw('check', '--ws', 'WS-1')
  assert.equal(unresolved.code, 1)
  assert.equal(unresolved.json.kind, 'conflict_unresolved')
  assert.deepEqual(unresolved.json.offenders, ['src/orders/order.ts'])

  edit(wt, 'src/orders/order.ts', 'export const order = 100\n')
  const resolved = await r.sw('check', '--ws', 'WS-1')
  assert.equal(resolved.code, 0, JSON.stringify(resolved.json))
  assert.equal(g(wt, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3, 'the merge was concluded as a merge commit')
  assert.equal(g(wt, 'status', '--porcelain'), '')
  assert.deepEqual(r.checkFile('WS-1', resolved.json.n).changed, ['src/orders/order.ts'])
  assert.equal(gTry(wt, 'merge-base', '--is-ancestor', tip2, 'HEAD').status, 0)
})

// ---------------------------------------------------------------------------------------------
// 12 · exec
// ---------------------------------------------------------------------------------------------

test('exec runs in the worktree with the slot environment and passes the exit code through', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  const line = await r.spawn('exec', '--ws', 'WS-0', '--', 'echo "slot=$SWARM_SLOT run=$SWARM_RUN"; pwd; exit 7')
  assert.equal(line.code, 7)
  assert.match(line.stdout, /slot=1 run=shop/)
  assert.ok(line.stdout.includes(realpathSync(r.wt('WS-0'))))
  assert.equal(line.json, null, 'exec prints the command\'s output, not a JSON object')

  const argv = await r.spawn('exec', '--ws', 'WS-0', '--', 'sh', '-c', 'echo "$1"; exit 3', 'sh', 'two words')
  assert.equal(argv.code, 3)
  assert.equal(argv.stdout, 'two words\n')

  const cold = await r.spawn('exec', '--ws', 'WS-1', '--', 'true')
  assert.equal(cold.code, 3)
  assert.equal(cold.json.kind, 'not_started')
  assert.equal((await r.sw('exec', '--ws', 'WS-0')).code, 2)
})

// ---------------------------------------------------------------------------------------------
// 13-14 · next, status, args, record
// ---------------------------------------------------------------------------------------------

test('next and status read merged-ness from trailers; args writes the documented shape', async () => {
  const r = await initRun()
  const n0 = (await r.sw('next')).json
  assert.deepEqual([n0.ready, n0.running, n0.waiting, n0.finished], [['WS-0'], [], ['WS-1', 'WS-2', 'WS-3'], false])

  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  assert.deepEqual((await r.sw('next')).json.running, ['WS-0'])

  // The state still says "building"; the branch says merged.
  const tip = fakeMerge(r, 'WS-0', { 'src/types.ts': 'export type Id = string\nexport type Order = { id: Id }\n' })
  assert.equal(r.ws('WS-0').status, 'building')
  const n1 = (await r.sw('next')).json
  assert.deepEqual([n1.ready, n1.running, n1.waiting], [['WS-1', 'WS-2'], [], ['WS-3']])
  const st = (await r.sw('status')).json
  assert.deepEqual(st.workstreams.map((w) => [w.id, w.status]), [['WS-0', 'merged'], ['WS-1', 'pending'], ['WS-2', 'pending'], ['WS-3', 'pending']])
  assert.deepEqual(st.counts, { merged: 1, pending: 3 })
  assert.equal(st.integration_sha, tip)
  assert.equal(st.run.status, 'initialized')

  const out = await r.sw('args')
  assert.equal(out.code, 0, JSON.stringify(out.json))
  assert.deepEqual(out.json, { kind: 'ok', path: join(r.runDir, 'workflow-args.json'), concurrency: 2, workstreams: 3, done: 1 })
  const file = readJson(out.json.path)
  assert.deepEqual(Object.keys(file).sort(), ['cli', 'concurrency', 'courier', 'done', 'limits', 'slug', 'workstreams'])
  assert.equal(file.cli, `node ${SWARM} --run ${r.runDir}`)
  assert.equal(file.slug, 'shop')
  assert.deepEqual(file.done, ['WS-0'])
  assert.deepEqual(file.limits, { build: 3, integrate: 2, maxFailures: 3, batch: 6 })
  assert.deepEqual(file.courier, { model: 'haiku', effort: 'low', timeoutMs: 590000 })
  assert.deepEqual(file.workstreams.map((w) => w.id), ['WS-1', 'WS-2', 'WS-3'])
  assert.deepEqual(file.workstreams[0], {
    id: 'WS-1', deps: ['WS-0'], exclusive: [], priority: 3,
    build: { model: 'sonnet', effort: 'medium' }, validate: { model: 'opus', effort: 'high' },
    brief: join(r.runDir, 'briefs', 'WS-1.md'), validateBrief: join(r.runDir, 'briefs', 'WS-1.validate.md'),
  })
  assert.deepEqual(file.workstreams.map((w) => w.priority), [3, 2, 1])
  assert.equal(r.state().run.status, 'running')

  // A failed workstream is left out, and comes back with --retry-failed.
  const results = join(r.runDir, 'results.json')
  writeFileSync(results, JSON.stringify({ ok: false, draining: null, results: [{ id: 'WS-1', status: 'failed', kind: 'attempts_exhausted' }] }))
  assert.equal((await r.sw('record', '--results', results)).code, 0)
  await r.sw('args')
  assert.deepEqual(readJson(out.json.path).workstreams.map((w) => w.id), ['WS-2', 'WS-3'])
  assert.equal(r.ws('WS-1').status, 'failed')

  const retry = await r.sw('args', '--retry-failed', '--workers', 'inherit', '--k', '5')
  assert.equal(retry.json.concurrency, 5)
  const retried = readJson(out.json.path)
  assert.deepEqual(retried.workstreams.map((w) => w.id), ['WS-1', 'WS-2', 'WS-3'])
  assert.ok(retried.workstreams.every((w) => w.build === null && w.validate === null))
  assert.equal(r.ws('WS-1').status, 'pending')
  assert.equal(r.ws('WS-1').kind, null)

  await r.sw('args', '--workers', 'haiku')
  const named = readJson(out.json.path).workstreams[0]
  assert.deepEqual(named.build, { model: 'haiku', effort: 'medium' })
  assert.deepEqual(named.validate, { model: 'opus', effort: 'high' })

  // The approval's k wins over the computed one.
  writeFileSync(join(r.runDir, 'approval.json'), JSON.stringify({ plan_hash: r.plan.computed.plan_hash, k: 4, answers: {} }))
  assert.equal((await r.sw('args')).json.concurrency, 4)
  assert.equal((await r.sw('args', '--k', '0')).code, 2)
})

test('args quotes a run directory whose path contains a space', async () => {
  const r = await initRun()
  const spaced = join(realpathSync(mkdtempSync(join(tmpdir(), 'swarm-sp-'))), 'with space')
  symlinkSync(r.runDir, spaced)
  const out = await cli('--run', spaced, 'args')
  assert.equal(out.code, 0, JSON.stringify(out.json))
  assert.equal(readJson(out.json.path).cli, `node ${SWARM} --run '${spaced}'`)
})

test('record writes final statuses, pauses on a parked workstream, and never overwrites a merge', async () => {
  const r = await initRun()
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  fakeMerge(r, 'WS-0', { 'src/types.ts': 'export type Id = string\nexport type Order = { id: Id }\n' })
  await r.sw('args')
  // WS-1 merged according to the state (an `integrated` event), failed according to a late driver.
  appendEvent(r.runDir, { ev: 'integrated', ws: 'WS-1', commit: 'c0ffee', source: 'beef', integration_sha: 'c0ffee' })
  const results = join(r.runDir, 'results.json')
  writeFileSync(results, JSON.stringify({
    ok: false, draining: null, output_tokens: 0,
    results: [
      { id: 'WS-0', status: 'failed', kind: 'attempts_exhausted' }, // has a trailer commit
      { id: 'WS-1', status: 'failed', kind: 'attempts_exhausted' },
      { id: 'WS-2', status: 'parked', kind: 'needs_input', questions: ['which?'] },
      { id: 'WS-3', status: 'blocked', blockedBy: ['WS-2'] },
    ],
  }))
  const out = await r.sw('record', '--results', results)
  assert.equal(out.code, 0, JSON.stringify(out.json))
  assert.deepEqual(out.json.counts, { merged: 1, failed: 1, parked: 1, blocked: 1 })
  const s = r.state()
  assert.equal(s.workstreams['WS-0'].status, 'merged')
  assert.equal(s.workstreams['WS-1'].status, 'merged')
  assert.equal(s.workstreams['WS-2'].status, 'parked')
  assert.equal(s.workstreams['WS-2'].kind, 'needs_input')
  assert.equal(s.workstreams['WS-3'].status, 'blocked')
  assert.equal(s.run.status, 'paused')

  writeFileSync(results, JSON.stringify({ ok: true, draining: 'max_failures', results: [{ id: 'WS-3', status: 'skipped', reason: 'circuit_breaker' }] }))
  assert.equal((await r.sw('record', '--results', results)).code, 0)
  assert.equal(r.state().run.status, 'finished')
  assert.equal(r.state().run.drained, 'max_failures')
  assert.equal(r.ws('WS-3').kind, 'circuit_breaker')

  writeFileSync(results, JSON.stringify({ results: [{ id: 'WS-9', status: 'failed' }] }))
  assert.equal((await r.sw('record', '--results', results)).code, 2)
  assert.equal((await r.sw('record')).code, 2)
})

// ---------------------------------------------------------------------------------------------
// 15 · resume
// ---------------------------------------------------------------------------------------------

test('resume: integration worktree reset, uncommitted work kept, state corrected from git, run_corrupt', async () => {
  const r = await initRun()
  // WS-0: validated in the state, merged on the branch.
  const sha0 = await buildAndCheck(r, 'WS-0', 'src/types.ts', 'export type Id = string\nexport type Order = { id: Id }\n')
  assert.equal((await r.sw('verdict', '--ws', 'WS-0', '--sha', sha0, '--pass')).code, 0)
  const tip = fakeMerge(r, 'WS-0', { 'src/types.ts': 'export type Id = string\nexport type Order = { id: Id }\n' }, sha0)
  assert.equal(r.ws('WS-0').status, 'validated')
  await r.sw('args')

  // WS-1: building, with uncommitted work. WS-2: checked, no verdict yet.
  assert.equal((await r.sw('start', '--ws', 'WS-1')).code, 0)
  edit(r.wt('WS-1'), 'src/orders/order.ts', 'export const order = "half done"\n')
  edit(r.wt('WS-1'), 'src/orders/wip.ts', 'export const wip = true\n')
  const sha2 = await buildAndCheck(r, 'WS-2', 'src/users/user.ts', 'export const user = 2\n')

  // A crash in the middle of a merge into the integration worktree, and a lock nobody holds.
  assert.equal(gTry(r.intWt, 'merge', '--no-commit', '--no-ff', r.branch('WS-2')).status, 0)
  edit(r.intWt, 'junk.txt', 'left by a crashed integrate\n')
  assert.equal(gTry(r.intWt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').status, 0)
  holdLock(r.runDir, 'integrate', deadPid())

  const wipStatus = g(r.wt('WS-1'), 'status', '--porcelain', '--untracked-files=all')
  const wipHead = g(r.wt('WS-1'), 'rev-parse', 'HEAD')

  const out = await r.sw('resume')
  assert.equal(out.code, 0, JSON.stringify(out.json))

  // The integration worktree is back at the branch tip; the branch did not move.
  assert.equal(g(r.intWt, 'rev-parse', 'HEAD'), tip)
  assert.equal(g(r.root, 'rev-parse', r.intRef), tip)
  assert.equal(g(r.intWt, 'status', '--porcelain', '--untracked-files=all'), '')
  assert.notEqual(gTry(r.intWt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').status, 0)
  assert.equal(gTry(r.intWt, 'symbolic-ref', '-q', 'HEAD').status, 1, 'still detached')
  assert.equal(existsSync(join(r.runDir, 'locks', 'integrate.lock')), false)

  // Uncommitted work is untouched.
  assert.equal(readFileSync(join(r.wt('WS-1'), 'src/orders/order.ts'), 'utf8'), 'export const order = "half done"\n')
  assert.equal(readFileSync(join(r.wt('WS-1'), 'src/orders/wip.ts'), 'utf8'), 'export const wip = true\n')
  assert.equal(g(r.wt('WS-1'), 'status', '--porcelain', '--untracked-files=all'), wipStatus)
  assert.equal(g(r.wt('WS-1'), 'rev-parse', 'HEAD'), wipHead)
  assert.equal(r.events().filter((e) => e.ev === 'ws_interrupted' && e.ws === 'WS-1').length, 1)
  assert.equal(r.ws('WS-1').interrupts, 1)
  assert.equal(r.ws('WS-1').status, 'building')

  // Git wins over the state file.
  assert.equal(r.ws('WS-0').status, 'merged')
  assert.deepEqual(out.json.reconciled.find((x) => x.id === 'WS-0'), { id: 'WS-0', from: 'validated', to: 'merged' })
  assert.equal(r.ws('WS-2').status, 'checked')
  assert.equal(r.events().filter((e) => e.ev === 'run_resumed').length, 1)
  assert.equal(r.state().run.status, 'running')

  // Then it behaves as `args`.
  assert.equal(out.json.done, 1)
  assert.equal(out.json.workstreams, 3)
  const file = readJson(out.json.path)
  assert.deepEqual(file.done, ['WS-0'])
  assert.deepEqual(file.workstreams.map((w) => w.id), ['WS-1', 'WS-2', 'WS-3'])
  assert.equal(file.workstreams[0].interrupted, true)
  assert.equal(file.workstreams[1].stage, 'validate')
  assert.equal(file.workstreams[1].sha, sha2)
  assert.equal(file.workstreams[2].stage, undefined)

  // A passing verdict for the tip puts WS-2 straight into the merge queue on the next resume.
  assert.equal((await r.sw('verdict', '--ws', 'WS-2', '--sha', sha2, '--pass')).code, 0)
  appendEvent(r.runDir, { ev: 'reconciled', ws: 'WS-2', set: { status: 'building' } }) // a state that fell behind
  assert.equal((await r.sw('resume')).code, 0)
  assert.equal(r.ws('WS-2').status, 'validated')
  assert.equal(readJson(out.json.path).workstreams[1].stage, 'merge')

  // Two interrupts are recorded; the third changes nothing.
  assert.equal(r.ws('WS-1').interrupts, 2)
  assert.equal((await r.sw('resume')).code, 0)
  assert.equal(r.ws('WS-1').interrupts, 2)
  assert.equal(r.events().filter((e) => e.ev === 'ws_interrupted').length, 2)

  // The branch moved after its check: the evidence no longer covers the tip.
  g(r.wt('WS-2'), 'commit', '-q', '--allow-empty', '-m', 'a commit nobody checked')
  assert.equal((await r.sw('resume')).code, 0)
  assert.equal(r.ws('WS-2').status, 'building')
  assert.equal(r.ws('WS-2').checked_sha, null)

  // A workstream in flight whose worktree is gone: nothing can be reconciled.
  g(r.root, 'worktree', 'remove', '--force', '--force', r.wt('WS-1'))
  const events = r.events().length
  const corrupt = await r.sw('resume')
  assert.equal(corrupt.code, 3)
  assert.equal(corrupt.json.kind, 'run_corrupt')
  assert.deepEqual(corrupt.json.corrupt.map((c) => c.ws), ['WS-1'])
  assert.equal(r.events().length, events, 'a refused resume writes nothing')
})

test('resume --retry-failed puts a failed workstream back; without it the workstream stays failed', async () => {
  const r = await initRun()
  await buildAndCheck(r, 'WS-0', 'src/types.ts', 'export type Id = number\n')
  await r.sw('args')
  const results = join(r.runDir, 'results.json')
  writeFileSync(results, JSON.stringify({ results: [{ id: 'WS-0', status: 'failed', kind: 'attempts_exhausted' }] }))
  await r.sw('record', '--results', results)

  const plain = await r.sw('resume')
  assert.equal(plain.code, 0, JSON.stringify(plain.json))
  assert.equal(r.ws('WS-0').status, 'failed')
  assert.deepEqual(readJson(plain.json.path).workstreams.map((w) => w.id), ['WS-1', 'WS-2', 'WS-3'])

  const retry = await r.sw('resume', '--retry-failed')
  assert.equal(retry.code, 0)
  assert.equal(r.ws('WS-0').status, 'pending')
  assert.deepEqual(readJson(retry.json.path).workstreams.map((w) => w.id), ['WS-0', 'WS-1', 'WS-2', 'WS-3'])

  // The next builder's `start` finds the worktree and takes it over.
  const again = await r.sw('start', '--ws', 'WS-0')
  assert.equal(again.code, 0)
  assert.equal(again.json.already, true)
  assert.equal(r.ws('WS-0').status, 'building')
})

test('check: a gate that is red and green on its rerun passes and is recorded as unstable; check_reruns 0 turns the rerun off', async () => {
  // Red the first time it runs, green from then on. The marker is outside every worktree.
  const onceRed = (marker) => `if [ -f '${marker}' ]; then echo gate ok; else : > '${marker}'; echo unstable: red on the first run; exit 1; fi`
  const marker = join(mkdtempSync(join(tmpdir(), 'swarm-unstable-')), 'ran')
  const r = await initRun({ tweak: (plan) => { plan.gates.catalog[0].cmd = onceRed(marker); plan.run.limits.gates_at_once = 2 } })
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  edit(r.wt('WS-0'), 'src/types.ts', 'export type Id = number\n')
  const c = await r.sw('check', '--ws', 'WS-0')
  assert.equal(c.code, 0, JSON.stringify(c.json))
  assert.deepEqual(c.json.flaky_gates, ['G-check'])
  const rec = r.checkFile('WS-0', 1)
  assert.equal(rec.pass, true)
  assert.deepEqual(rec.gates.map((x) => [x.id, x.exit, x.rerun === true]), [['G-check', 1, false], ['G-check', 0, true]])
  assert.match(readFileSync(rec.log_path, 'utf8'), /unstable: red on the first run[\s\S]*--- rerun from G-check, with no other gate running ---[\s\S]*gate ok/)
  const flaky = r.events().filter((e) => e.ev === 'flaky_gate')
  assert.deepEqual(flaky.map((e) => [e.gate, e.where, e.ws, e.sha]), [['G-check', 'check', 'WS-0', c.json.sha]])
  assert.equal(r.ws('WS-0').status, 'checked')
  assert.deepEqual(readdirSync(join(r.runDir, 'locks')).filter((n) => n.startsWith('gate-slot')), [], 'every gate slot is released')

  // With the rerun turned off, the same gate is a red check after one run.
  const marker2 = join(mkdtempSync(join(tmpdir(), 'swarm-unstable-')), 'ran')
  const off = await initRun({ tweak: (plan) => { plan.gates.catalog[0].cmd = onceRed(marker2); plan.run.limits.check_reruns = 0 } })
  assert.equal((await off.sw('start', '--ws', 'WS-0')).code, 0)
  edit(off.wt('WS-0'), 'src/types.ts', 'export type Id = number\n')
  const red = await off.sw('check', '--ws', 'WS-0')
  assert.equal(red.code, 1)
  assert.equal(red.json.kind, 'gate')
  assert.equal(off.checkFile('WS-0', 1).gates.length, 1)
  assert.deepEqual(off.events().filter((e) => e.ev === 'flaky_gate'), [])
})

test('resume --hold leaves a workstream and its dependents out, record keeps the run paused, and a retried workstream carries its last findings', async () => {
  const r = await initRun()
  await buildAndCheck(r, 'WS-0', 'src/types.ts', 'export type Id = number\n')
  await r.sw('args')
  const results = join(r.runDir, 'results.json')
  const findings = ['major | src/types.ts:1 | Id is a number, the contract says string | probe: tsc', '', 7]
  writeFileSync(results, JSON.stringify({ results: [{ id: 'WS-0', status: 'failed', kind: 'attempts_exhausted', attempts: 3, findings }] }))
  assert.equal((await r.sw('record', '--results', results)).json.run, 'finished')
  assert.deepEqual(readJson(join(r.runDir, 'ws', 'WS-0', 'last-result.json')).findings, [findings[0]], 'only the text findings are kept')

  // WS-3 depends on WS-1, so holding WS-1 holds both. WS-0 is retried and starts with its findings.
  const held = await r.sw('resume', '--retry-failed', '--hold', 'WS-1')
  assert.equal(held.code, 0, JSON.stringify(held.json))
  assert.deepEqual(held.json.held, ['WS-1', 'WS-3'])
  const args = readJson(held.json.path)
  assert.deepEqual(args.workstreams.map((w) => w.id), ['WS-0', 'WS-2'])
  assert.deepEqual(args.held, ['WS-1', 'WS-3'])
  assert.deepEqual(args.workstreams[0].findings, [findings[0]])
  assert.equal(args.workstreams[1].findings, undefined)
  assert.equal(r.ws('WS-0').status, 'pending')

  // The scheduler returns with nothing parked, and the run still waits on what was held.
  writeFileSync(results, JSON.stringify({ results: [{ id: 'WS-2', status: 'blocked', blockedBy: ['WS-0'] }] }))
  const rec = await r.sw('record', '--results', results)
  assert.equal(rec.json.run, 'paused')
  assert.deepEqual(rec.json.held, ['WS-1', 'WS-3'])
  assert.equal(r.state().run.status, 'paused')

  // Without --hold everything that is not merged is scheduled again, and nothing is held.
  const all = await r.sw('resume', '--retry-failed')
  assert.equal(all.json.held, undefined)
  assert.deepEqual(readJson(all.json.path).workstreams.map((w) => w.id), ['WS-0', 'WS-1', 'WS-2', 'WS-3'])
  assert.equal(readJson(all.json.path).held, undefined)

  const unknown = await r.sw('resume', '--hold', 'WS-99')
  assert.equal(unknown.code, 3)
  assert.equal(unknown.json.kind, 'unknown_ws')
  assert.equal((await r.sw('resume', '--hold', 'nonsense')).code, 2)
})

test('resume refuses a run that was never initialized', async () => {
  const cold = await initRun({ init: false })
  const out = await cold.sw('resume')
  assert.equal(out.code, 3)
  assert.equal(out.json.kind, 'not_initialized')
})

// ---------------------------------------------------------------------------------------------
// 16-17 · concurrency and locks
// ---------------------------------------------------------------------------------------------

test('twenty processes appending at once leave well-formed events and a parseable state', async () => {
  const r = await initRun()
  const sha = await buildAndCheck(r, 'WS-0', 'src/types.ts', 'export type Id = number\n')
  const before = r.events().length
  const writers = Array.from({ length: 20 }, () => r.spawn('verdict', '--ws', 'WS-0', '--sha', sha, '--fail'))
  const readers = Array.from({ length: 6 }, () => r.spawn('status'))
  const done = await Promise.all([...writers, ...readers])
  for (const p of done) assert.equal(p.code, 0, p.stdout + p.stderr)
  for (const p of done.slice(20)) assert.equal(p.json.workstreams.length, 4)

  const lines = readFileSync(join(r.runDir, 'events.jsonl'), 'utf8').split('\n').filter((l) => l.length > 0)
  const events = lines.map((l) => JSON.parse(l)) // throws on a torn line
  assert.equal(events.length, before + 20)
  assert.equal(events.filter((e) => e.ev === 'verdict').length, 20)
  assert.ok(events.every((e) => typeof e.t === 'number' && typeof e.ev === 'string'))
  const state = readJson(join(r.runDir, 'state.json'))
  assert.equal(state.workstreams['WS-0'].status, 'building')
  assert.deepEqual(readdirSync(join(r.runDir, 'locks')), [], 'every lock was released')
})

test('a lock whose owner is dead is broken; a live lock refuses with exit 3 after the timeout', async () => {
  const r = await initRun()
  holdLock(r.runDir, 'start', deadPid())
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  holdLock(r.runDir, 'check-WS-0', deadPid())
  assert.equal((await r.sw('check', '--ws', 'WS-0')).json.kind, 'empty_diff')

  process.env.SWARM_LOCK_TIMEOUT_MS = '250'
  try {
    const live = holdLock(r.runDir, 'check-WS-0', process.pid)
    const checks = r.ws('WS-0').checks
    const out = await r.sw('check', '--ws', 'WS-0')
    assert.equal(out.code, 3)
    assert.equal(out.json.kind, 'lock_timeout')
    assert.equal(out.json.lock, 'check-WS-0')
    assert.equal(r.ws('WS-0').checks, checks, 'a refused check is not counted')
    assert.equal((await r.sw('sync', '--ws', 'WS-0')).json.kind, 'lock_timeout')
    rmSync(live, { recursive: true })

    const liveStart = holdLock(r.runDir, 'start', process.pid)
    const st = await r.sw('start', '--ws', 'WS-0')
    assert.equal(st.code, 3)
    assert.equal(st.json.kind, 'lock_timeout')
    rmSync(liveStart, { recursive: true })
  } finally {
    delete process.env.SWARM_LOCK_TIMEOUT_MS
  }
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
})

// ---------------------------------------------------------------------------------------------
// 18 · doctor --canary
// ---------------------------------------------------------------------------------------------

test('doctor --canary: ok on a green repository, gate on a red one, the scratch worktree gone both times', async () => {
  const scratchOf = (r) => names.scratchWorktree(r.root, SLUG, 'canary')
  const gone = (r) => {
    assert.equal(existsSync(scratchOf(r)), false)
    assert.equal(listWorktrees(r.root).some((w) => w.path === scratchOf(r)), false)
    assert.equal(g(r.root, 'status', '--porcelain', '--untracked-files=all'), '')
  }

  const green = await initRun()
  assert.equal((await green.sw('doctor')).code, 2)
  const ok = await green.sw('doctor', '--canary')
  assert.equal(ok.code, 0, JSON.stringify(ok.json))
  assert.equal(ok.json.kind, 'ok')
  assert.equal(typeof ok.json.seconds, 'number')
  assert.match(readFileSync(ok.json.detail_path, 'utf8'), /gate ok/)
  gone(green)
  assert.deepEqual(green.events().filter((e) => e.ev === 'canary').map((e) => e.pass), [true])

  const red = await initRun({ files: { 'src/bad.ts': 'export const bad = "BROKEN"\n' } })
  const out = await red.sw('doctor', '--canary')
  assert.equal(out.code, 1)
  assert.equal(out.json.kind, 'gate')
  assert.equal(out.json.failed_gate, 'G-check')
  assert.match(readFileSync(out.json.detail_path, 'utf8'), /BROKEN marker found/)
  gone(red)

  // A leftover scratch worktree from a crashed canary does not get in the way.
  g(green.root, 'worktree', 'add', '-q', '--detach', scratchOf(green), 'HEAD')
  assert.equal((await green.sw('doctor', '--canary')).code, 0)
  gone(green)

  const cold = await initRun({ init: false })
  assert.equal((await cold.sw('doctor', '--canary')).json.kind, 'not_initialized')
})

// ---------------------------------------------------------------------------------------------
// 19 · provisioning
// ---------------------------------------------------------------------------------------------

const ENV_FILE = 'settings.local'

function provisionedRun(extra = {}) {
  return initRun({
    init: false,
    files: { '.gitignore': `vendor/\n${ENV_FILE}\ninstalled.marker\n`, ...(extra.files ?? {}) },
    before: (repo) => {
      // Git-ignored, so HEAD and `git status` are unaffected.
      repo.write('vendor/lib/a.js', 'module.exports = 1\n')
      repo.write('vendor/lib/deep/b.js', 'module.exports = 2\n')
      if (extra.userEnv !== false) repo.write(ENV_FILE, 'API_URL=http://localhost\nPORT=3000\n')
    },
    tweak: (plan) => {
      plan.environment.deps_dirs = ['vendor']
      plan.environment.env_files = [{ path: ENV_FILE, mode: extra.mode ?? 'copy' }]
      plan.environment.ports = { strategy: 'env', env_var: 'PORT', base: 3000, evidence: 'test' }
      plan.environment.env_overrides = { PORT: '{port}', DB_NAME: 'app_swarm_{slot}' }
      if (extra.tweak) extra.tweak(plan)
    },
  })
}

test('provisioning: dependency directories are cloned copy-on-write, env files copied, overrides appended per slot', async (t) => {
  const r = await provisionedRun()
  const strategy = detectProvision(r.plan, r.root)
  const canClone = strategy === 'clone'
  if (!canClone) t.diagnostic(`this filesystem cannot clone copy-on-write (detectProvision said "${strategy}"); the clone assertions are skipped`)
  else assert.equal(strategy, 'clone')

  const pre = await r.sw('preflight')
  assert.equal(pre.code, 0, JSON.stringify(pre.json))
  assert.equal(pre.json.provision, strategy)
  assert.equal(readdirSync(join(r.root, '.swarm')).some((f) => f.startsWith('clone-probe-')), false, 'the probe cleans up after itself')

  const init = await r.sw('init')
  assert.equal(init.code, 0, JSON.stringify(init.json))
  assert.equal(init.json.provision, strategy)
  assert.equal(readFileSync(join(r.intWt, ENV_FILE), 'utf8').split('\n').slice(-3).join('\n'), 'DB_NAME=app_swarm_0\nPORT=3000\n')
  if (canClone) assert.equal(readFileSync(join(r.intWt, 'vendor/lib/a.js'), 'utf8'), 'module.exports = 1\n')

  // A dependency the integration worktree gained (a merged deps workstream) reaches new worktrees.
  if (canClone) edit(r.intWt, 'vendor/lib/merged.js', 'module.exports = 3\n')

  const st = await r.sw('start', '--ws', 'WS-0')
  assert.equal(st.code, 0, JSON.stringify(st.json))
  const wt = r.wt('WS-0')
  const env = readFileSync(join(wt, ENV_FILE), 'utf8')
  assert.ok(env.startsWith('API_URL=http://localhost\nPORT=3000\n'), 'the user\'s own lines come first')
  assert.equal(env.split('\n').slice(-3).join('\n'), 'DB_NAME=app_swarm_1\nPORT=3010\n')
  assert.doesNotMatch(env, /app_swarm_0/, 'copied from the user\'s checkout, not from the integration worktree')
  if (canClone) {
    assert.equal(readFileSync(join(wt, 'vendor/lib/deep/b.js'), 'utf8'), 'module.exports = 2\n')
    assert.equal(readFileSync(join(wt, 'vendor/lib/merged.js'), 'utf8'), 'module.exports = 3\n')
  }
  assert.equal(g(wt, 'status', '--porcelain', '--untracked-files=all'), '', 'nothing provisioned shows in git status')
  // The user's own files are read, never written.
  assert.equal(readFileSync(join(r.root, ENV_FILE), 'utf8'), 'API_URL=http://localhost\nPORT=3000\n')
  assert.equal(existsSync(join(r.root, 'vendor/lib/merged.js')), false)

  // start again does not append the overrides a second time.
  await r.sw('start', '--ws', 'WS-0')
  assert.equal(readFileSync(join(wt, ENV_FILE), 'utf8'), env)

  const port = await r.spawn('exec', '--ws', 'WS-0', '--', 'echo "$PORT $DB_NAME"')
  assert.equal(port.stdout, '3010 app_swarm_1\n')

  edit(wt, 'src/types.ts', 'export type Id = number\n')
  const check = await r.sw('check', '--ws', 'WS-0')
  assert.equal(check.code, 0, JSON.stringify(check.json))
  assert.deepEqual(r.checkFile('WS-0', 1).changed, ['src/types.ts'])
})

test('provisioning: detectProvision is none without dependencies, install when only setup commands exist', async () => {
  const plain = await initRun({ init: false })
  assert.equal(detectProvision(plain.plan, plain.root), 'none')

  const r = await provisionedRun({
    userEnv: false,
    mode: 'template',
    files: { [`${ENV_FILE}.example`]: 'API_URL=http://example.invalid\n' },
    tweak: (plan) => {
      plan.environment.deps_dirs = []
      plan.environment.setup = [{ cmd: 'echo "slot=$SWARM_SLOT port=$PORT" > installed.marker', source: 'test' }]
    },
  })
  assert.equal(detectProvision(r.plan, r.root), 'install')
  assert.equal((await r.sw('init')).json.provision, 'install')
  assert.equal(readFileSync(join(r.intWt, 'installed.marker'), 'utf8'), 'slot=0 port=3000\n')
  assert.equal((await r.sw('start', '--ws', 'WS-0')).code, 0)
  assert.equal(readFileSync(join(r.wt('WS-0'), 'installed.marker'), 'utf8'), 'slot=1 port=3010\n')
  // Mode "template": no user copy, so the tracked example beside it is the starting point.
  assert.equal(readFileSync(join(r.wt('WS-0'), ENV_FILE), 'utf8').split('\n')[0], 'API_URL=http://example.invalid')
  assert.equal(g(r.wt('WS-0'), 'status', '--porcelain', '--untracked-files=all'), '')

  const broken = await provisionedRun({
    tweak: (plan) => {
      plan.environment.deps_dirs = []
      plan.environment.setup = [{ cmd: 'echo "no network" >&2; exit 9', source: 'test' }]
    },
  })
  const out = await broken.sw('init')
  assert.equal(out.code, 4)
  assert.equal(out.json.kind, 'setup_failed')
  assert.match(out.json.output_tail, /no network/)
  // Nothing was recorded, so a second init starts over instead of reporting "already".
  assert.equal(broken.state().slug, null)
})
