// Run: node --test skills/swarm-orchestrate/scripts/provision.test.mjs
//
// A new worktree clones its dependency directories from the integration worktree. These tests pin
// the two things that keep that clone honest while merges are running: the record of which commit
// the installed dependencies belong to, and the lock both sides take.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { names } from './lib/git.mjs'
import { withLockAsync } from './lib/lock.mjs'
import {
  PROVISION_LOCK, depPathspecs, depsStale, readProvisionedCommit, writeProvisionedCommit,
} from './lib/provision.mjs'
import { cli, cliSpawn, filledPlan, shopRepo, writeRun } from './testkit.mjs'

// A shop repository with a git-ignored dependency directory, a lockfile, and a setup command
// that leaves a visible trace when it runs.
function depsRun() {
  const repo = shopRepo({
    '.gitignore': 'vendor/\nsetup-ran.txt\n',
    'deps.lock': 'lib@1\n',
  })
  repo.write('vendor/lib.txt', 'installed for lib@1\n')
  const plan = filledPlan(repo)
  plan.environment.deps_dirs = ['vendor']
  plan.environment.setup = [{ cmd: 'echo ran >> setup-ran.txt', source: 'test' }]
  plan.hotspots.push({
    id: 'HS-9', path: 'deps.lock', kind: 'lockfile', strategy: 'generated', owner: '@integration', writers: [],
  })
  const runDir = writeRun(repo, plan)
  return { repo, plan, runDir, wt: names.wsWorktree(repo.root, 'shop', 'WS-0') }
}

test('depsStale: only a plan with setup commands and a lockfile or manifest can be stale', () => {
  const repo = shopRepo({ 'deps.lock': 'lib@1\n' })
  const base = repo.head()
  repo.write('deps.lock', 'lib@2\n')
  const bumped = repo.commitAll('bump lib')
  repo.write('README.md', '# other\n')
  const unrelated = repo.commitAll('docs')

  const none = filledPlan(repo)
  assert.equal(depsStale(none, repo.root, null, base), false, 'no setup commands: nothing to redo')

  const plan = filledPlan(repo)
  plan.environment.setup = [{ cmd: 'true' }]
  assert.equal(depsStale(plan, repo.root, null, base), false, 'no lockfile hotspot declared')
  plan.hotspots.push({ id: 'HS-9', path: 'deps.lock', kind: 'lockfile', strategy: 'generated', owner: '@integration' })
  assert.deepEqual(depPathspecs(plan), [':(icase)deps.lock'])
  assert.equal(depsStale(plan, repo.root, base, base), false, 'same commit')
  assert.equal(depsStale(plan, repo.root, bumped, unrelated), false, 'the lockfile did not change between them')
  assert.equal(depsStale(plan, repo.root, base, bumped), true, 'the lockfile changed')
  assert.equal(depsStale(plan, repo.root, null, base), true, 'unknown: an install is running or failed')
  assert.equal(depsStale(plan, repo.root, 'f'.repeat(40), base), true, 'an unknown commit is not trusted')
})

test('init records the base commit; a fresh start clones and does not reinstall', async (t) => {
  const { repo, runDir, wt } = depsRun()
  const init = await cli('--run', runDir, 'init')
  assert.equal(init.code, 0, JSON.stringify(init.json))
  if (init.json.provision !== 'clone') return t.skip(`this filesystem cannot clone (provision: ${init.json.provision})`)
  assert.equal(readProvisionedCommit(runDir), repo.head())

  const start = await cli('--run', runDir, 'start', '--ws', 'WS-0')
  assert.equal(start.code, 0, JSON.stringify(start.json))
  assert.equal(readFileSync(join(wt, 'vendor', 'lib.txt'), 'utf8'), 'installed for lib@1\n')
  assert.ok(!existsSync(join(wt, 'setup-ran.txt')), 'the clone fits the base: no install')
  assert.equal(repo.git('status', '--porcelain'), '', 'the user checkout shows nothing new')
})

test('start installs when the integration worktree holds dependencies for an unknown commit', async (t) => {
  const { runDir, wt } = depsRun()
  const init = await cli('--run', runDir, 'init')
  if (init.json.provision !== 'clone') return t.skip(`this filesystem cannot clone (provision: ${init.json.provision})`)
  // What `integrate` leaves behind while an install is running, or after one failed.
  writeProvisionedCommit(runDir, null)

  const start = await cli('--run', runDir, 'start', '--ws', 'WS-0')
  assert.equal(start.code, 0, JSON.stringify(start.json))
  assert.equal(readFileSync(join(wt, 'setup-ran.txt'), 'utf8'), 'ran\n', 'setup ran in the new worktree, once')
})

test('start waits for the provision lock before it clones', async (t) => {
  const { runDir, wt } = depsRun()
  const init = await cli('--run', runDir, 'init')
  if (init.json.provision !== 'clone') return t.skip(`this filesystem cannot clone (provision: ${init.json.provision})`)

  let released = 0
  let startDone = 0
  const holding = withLockAsync(runDir, PROVISION_LOCK, async () => {
    await new Promise((r) => setTimeout(r, 700))
    assert.ok(!existsSync(join(wt, 'vendor')), 'nothing was cloned while an install held the lock')
    released = Date.now()
  })
  const starting = cliSpawn(['--run', runDir, 'start', '--ws', 'WS-0']).then((r) => { startDone = Date.now(); return r })
  const [, start] = await Promise.all([holding, starting])
  assert.equal(start.code, 0, start.stdout + start.stderr)
  assert.ok(startDone >= released, 'start finished only after the lock was released')
  assert.ok(existsSync(join(wt, 'vendor', 'lib.txt')))
})

test('writeProvisionedCommit and readProvisionedCommit round-trip, and a missing file reads as unknown', async () => {
  const { runDir } = depsRun()
  assert.equal(readProvisionedCommit(runDir), null)
  writeProvisionedCommit(runDir, 'abc123')
  assert.equal(readProvisionedCommit(runDir), 'abc123')
  writeFileSync(join(runDir, 'provisioned.json'), 'not json')
  assert.equal(readProvisionedCommit(runDir), null)
})

test('status lists every check that found an edit in the user checkout', async () => {
  const { repo, runDir, wt } = depsRun()
  await cli('--run', runDir, 'init')
  await cli('--run', runDir, 'start', '--ws', 'WS-0')
  assert.deepEqual((await cli('--run', runDir, 'status')).json.escapes, [])
  // WS-0 owns src/types.ts. The agent wrote it by a relative path, so it landed in the project root.
  repo.write('src/types.ts', 'export type Id = string\nexport type Order = {}\n')
  writeFileSync(join(wt, 'src', 'types.ts'), 'export type Id = string\nexport type Order = {}\n')
  const check = await cli('--run', runDir, 'check', '--ws', 'WS-0')
  assert.equal(check.code, 1)
  assert.equal(check.json.kind, 'escape')
  const status = await cli('--run', runDir, 'status')
  assert.equal(status.json.escapes.length, 1)
  assert.equal(status.json.escapes[0].ws, 'WS-0')
  assert.ok(existsSync(status.json.escapes[0].detail_path))
  assert.equal(repo.read('src/types.ts'), 'export type Id = string\nexport type Order = {}\n', 'the script did not repair the checkout')
})
