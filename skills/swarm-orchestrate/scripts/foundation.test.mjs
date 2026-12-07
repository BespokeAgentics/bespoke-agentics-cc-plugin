// Run: node --test skills/swarm-orchestrate/scripts/foundation.test.mjs
//
// The modules every command stands on: argument parsing, ownership, the lock, the event reducer,
// git naming, gate running and the dispatcher's output contract.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatesFor, runCommand, runGates, slotEnv } from './lib/gates.mjs'
import {
  ensureExclude, names, statusPorcelain, trailerCommits,
} from './lib/git.mjs'
import {
  breakStaleLocks, slotNames, withAllSlotsAsync, withLock, withLockAsync, withSlotAsync,
} from './lib/lock.mjs'
import {
  allowed, covers, entriesOverlap, overlaps, ownersOf, partition, pathForm,
} from './lib/own.mjs'
import {
  appendEvent, applyEvent, blankState, readEvents, readState, rebuildState,
} from './lib/state.mjs'
import {
  CliError, EXIT, natCmp, parseArgs, stableStringify, WS_ID,
} from './lib/util.mjs'
import { run } from './swarm.mjs'
import { filledPlan, shopRepo, validDraft } from './testkit.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'swarm-found-'))

// ---- util

test('parseArgs: flags, inline values, repeats, and the rest after --', () => {
  const r = parseArgs(['a', '--ws', 'WS-1', '--k=3', '--gate', 'x', '--gate', 'y', '--pass', '--', '--not', 'a flag'],
    { bool: ['pass'], str: ['ws', 'k'], multi: ['gate'] })
  assert.deepEqual(r.positionals, ['a'])
  assert.deepEqual(r.flags, { ws: 'WS-1', k: '3', gate: ['x', 'y'], pass: true })
  assert.deepEqual(r.rest, ['--not', 'a flag'])
})

test('parseArgs: an unknown flag or a missing value is bad input, never a guess', () => {
  for (const argv of [['--nope'], ['--ws'], ['--pass=1']]) {
    assert.throws(() => parseArgs(argv, { bool: ['pass'], str: ['ws'] }),
      (e) => e instanceof CliError && e.exit === EXIT.BAD_INPUT)
  }
})

test('stableStringify gives the same bytes whatever the key order', () => {
  assert.equal(stableStringify({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 2 } }),
    stableStringify({ a: { c: 2, d: [{ y: 2, z: 1 }] }, b: 1 }))
})

test('natCmp orders WS-2 before WS-10; WS_ID accepts one form only', () => {
  assert.deepEqual(['WS-10', 'WS-2', 'WS-1'].sort(natCmp), ['WS-1', 'WS-2', 'WS-10'])
  for (const ok of ['WS-0', 'WS-7', 'WS-1234']) assert.ok(WS_ID.test(ok), ok)
  for (const no of ['ws-1', 'WS-01', 'WS-', 'WS-12345', 'WS-1; rm -rf x', '../WS-1']) assert.ok(!WS_ID.test(no), no)
})

// ---- ownership

test('pathForm rejects every path that could escape or match loosely', () => {
  assert.equal(pathForm('src/a.ts', 'file'), null)
  assert.equal(pathForm('src/orders/', 'dir'), null)
  for (const [p, t] of [['/abs/a', 'file'], ['../a', 'file'], ['src/../a', 'file'], ['src/*.ts', 'file'],
    ['src\\a', 'file'], ['src//a', 'file'], ['', 'file'], ['src/orders', 'dir'], ['src/a.ts/', 'file'], ['C:/x', 'file']]) {
    assert.notEqual(pathForm(p, t), null, `${p} (${t}) should be rejected`)
  }
})

test('covers: exact file, directory prefix, except, and case-insensitive', () => {
  const dir = { path: 'src/orders/', type: 'dir', except: ['src/orders/index.ts', 'src/orders/gen/'] }
  assert.ok(covers(dir, 'src/orders/a.ts'))
  assert.ok(covers(dir, 'src/orders/deep/b.ts'))
  assert.ok(!covers(dir, 'src/orders/index.ts'))
  assert.ok(!covers(dir, 'src/orders/gen/x.ts'))
  assert.ok(!covers(dir, 'src/orders2/x.ts'), 'a prefix is a directory, not a string prefix')
  assert.ok(covers({ path: 'src/A.ts', type: 'file' }, 'src/a.ts'), 'one file on a case-insensitive disk')
  assert.ok(!covers({ path: 'src/a.ts', type: 'file' }, 'src/a.tsx'))
})

test('entriesOverlap: nested roots overlap unless the outer one carves the inner out', () => {
  const f = (path, except) => ({ path, type: path.endsWith('/') ? 'dir' : 'file', except })
  assert.ok(entriesOverlap(f('src/a.ts'), f('src/a.ts')))
  assert.ok(!entriesOverlap(f('src/a.ts'), f('src/b.ts')))
  assert.ok(entriesOverlap(f('src/'), f('src/a.ts')))
  assert.ok(entriesOverlap(f('src/x/'), f('src/')))
  assert.ok(!entriesOverlap(f('src/', ['src/x/']), f('src/x/y/')), 'carved out')
  assert.ok(!entriesOverlap(f('src/', ['src/a.ts']), f('src/a.ts')), 'carved out file')
  assert.ok(entriesOverlap(f('src/', ['src/x/y/']), f('src/x/')), 'only part of the inner root is carved out')
  assert.ok(!entriesOverlap(f('src/orders/'), f('src/orders2/')))
  assert.deepEqual(overlaps([f('src/'), f('docs/')], [f('src/a.ts')]), [{ a: 'src/', b: 'src/a.ts' }])
})

test('allowed: owned paths, plus union and sequential hotspots for their listed writers only', () => {
  const repo = shopRepo()
  const plan = validDraft(repo)
  plan.hotspots.push({ id: 'HS-2', path: 'CHANGELOG.md', kind: 'registry', strategy: 'union', owner: null, writers: ['WS-1'] })
  assert.ok(allowed(plan, 'WS-1', 'src/orders/total.ts'))
  assert.ok(!allowed(plan, 'WS-1', 'src/users/user.ts'))
  assert.ok(allowed(plan, 'WS-1', 'CHANGELOG.md'))
  assert.ok(!allowed(plan, 'WS-2', 'CHANGELOG.md'))
  assert.ok(!allowed(plan, 'WS-1', 'src/routes/index.ts'), 'a single_owner hotspot belongs to its owner')
  assert.ok(!allowed(plan, 'WS-9', 'src/orders/total.ts'), 'an unknown workstream owns nothing')
  assert.deepEqual(partition(plan, 'WS-1', ['src/orders/a.ts', 'README.md']), { ok: ['src/orders/a.ts'], offenders: ['README.md'] })
  assert.deepEqual(ownersOf(plan, 'src/types.ts'), ['WS-0'])
})

// ---- lock

test('withLock runs the function, returns its value and releases', () => {
  const dir = tmp()
  assert.equal(withLock(dir, 'a', () => 42), 42)
  assert.ok(!existsSync(join(dir, 'locks', 'a.lock')))
  assert.throws(() => withLock(dir, 'a', () => { throw new Error('boom') }), /boom/)
  assert.ok(!existsSync(join(dir, 'locks', 'a.lock')), 'released after a throw')
})

test('slots: at most `count` holders at once, withAllSlotsAsync runs with no other holder, and a count of 0 is no bound', async () => {
  process.env.SWARM_SLOT_POLL_MS = '5'
  const dir = tmp()
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  let holders = 0
  let most = 0
  let alone = null
  const one = async () => {
    holders += 1
    most = Math.max(most, holders)
    await wait(25)
    holders -= 1
    return 'one'
  }
  const all = async () => {
    alone = holders === 0
    holders += 100
    await wait(25)
    holders -= 100
    return 'all'
  }
  const out = await Promise.all([
    ...[1, 2, 3, 4, 5].map(() => withSlotAsync(dir, 'gate-slot', 2, one)),
    withAllSlotsAsync(dir, 'gate-slot', 2, all),
    ...[6, 7].map(() => withSlotAsync(dir, 'gate-slot', 2, one)),
  ])
  assert.deepEqual([...new Set(out)].sort(), ['all', 'one'])
  assert.equal(alone, true, 'nothing held a slot when the holder of all slots ran')
  assert.ok(most <= 2, `at most 2 holders of one slot at once, saw ${most}`)
  for (const name of slotNames('gate-slot', 2)) assert.ok(!existsSync(join(dir, 'locks', `${name}.lock`)), 'released')

  // A slot whose owner process is gone is broken, like any lock.
  const stale = join(dir, 'locks', 'gate-slot-0.lock')
  mkdirSync(stale, { recursive: true })
  writeFileSync(join(stale, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, t: 0 }))
  assert.equal(await withAllSlotsAsync(dir, 'gate-slot', 1, async () => 'took it'), 'took it')

  // No slots: the function runs at once, and nothing is written.
  const bare = tmp()
  assert.equal(await withSlotAsync(bare, 'gate-slot', 0, async () => 'free'), 'free')
  assert.equal(await withAllSlotsAsync(bare, 'gate-slot', 0, async () => 'free'), 'free')
  assert.ok(!existsSync(join(bare, 'locks', 'gate-slot-0.lock')))
  delete process.env.SWARM_SLOT_POLL_MS
})

test('a lock whose owner process is gone is broken; a live lock times out as a refusal', () => {
  const dir = tmp()
  const lockDir = join(dir, 'locks', 'a.lock')
  mkdirSync(lockDir, { recursive: true })
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, t: 0 }))
  assert.equal(withLock(dir, 'a', () => 'took it'), 'took it')

  mkdirSync(lockDir, { recursive: true })
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, t: 0 }))
  assert.throws(() => withLock(dir, 'a', () => 'never', { timeoutMs: 120 }),
    (e) => e instanceof CliError && e.exit === EXIT.REFUSED && e.kind === 'lock_timeout')
  assert.deepEqual(breakStaleLocks(dir, ['a']), [], 'a live lock is not stale')
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, t: 0 }))
  assert.deepEqual(breakStaleLocks(dir, ['a', 'missing']), ['a'])
})

test('withLockAsync holds the lock until the promise settles, and serializes two callers', async () => {
  const dir = tmp()
  const order = []
  const first = withLockAsync(dir, 'a', async () => {
    order.push('first in')
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(existsSync(join(dir, 'locks', 'a.lock')), 'still held across the await')
    order.push('first out')
    return 1
  })
  const second = withLockAsync(dir, 'a', async () => { order.push('second in'); return 2 })
  assert.deepEqual(await Promise.all([first, second]), [1, 2])
  assert.deepEqual(order, ['first in', 'first out', 'second in'])
  assert.ok(!existsSync(join(dir, 'locks', 'a.lock')))
  await assert.rejects(withLockAsync(dir, 'a', async () => { throw new Error('boom') }), /boom/)
  assert.ok(!existsSync(join(dir, 'locks', 'a.lock')), 'released after a rejection')
})

// ---- state

test('the reducer walks a workstream from pending to merged', () => {
  const s = blankState()
  const ev = (e) => applyEvent(s, { t: 1, ...e })
  ev({ ev: 'run_initialized', slug: 'x', project_root: '/p', base_sha: 'b0', base_ref: 'main', integration_ref: 'r', workstreams: ['WS-0', 'WS-1'] })
  assert.equal(s.workstreams['WS-1'].status, 'pending')
  ev({ ev: 'ws_started', ws: 'WS-1', wt: '/wt', branch: 'br', slot: 1, base_sha: 'b0' })
  ev({ ev: 'check', ws: 'WS-1', n: 1, pass: false, kind: 'gate' })
  assert.deepEqual([s.workstreams['WS-1'].status, s.workstreams['WS-1'].kind], ['building', 'gate'])
  ev({ ev: 'check', ws: 'WS-1', n: 2, pass: true, sha: 'c2' })
  assert.deepEqual([s.workstreams['WS-1'].status, s.workstreams['WS-1'].checked_sha, s.workstreams['WS-1'].checks], ['checked', 'c2', 2])
  ev({ ev: 'verdict', ws: 'WS-1', sha: 'c2', pass: true })
  assert.equal(s.workstreams['WS-1'].status, 'validated')
  ev({ ev: 'rejected', ws: 'WS-1', kind: 'semantic', detail_path: '/d' })
  assert.deepEqual([s.workstreams['WS-1'].status, s.workstreams['WS-1'].kind], ['rejected', 'semantic'])
  ev({ ev: 'synced', ws: 'WS-1', clean: true, base_sha: 'i1' })
  assert.deepEqual([s.workstreams['WS-1'].status, s.workstreams['WS-1'].rounds, s.workstreams['WS-1'].checked_sha, s.workstreams['WS-1'].base_sha],
    ['building', 1, null, 'i1'])
  ev({ ev: 'integrated', ws: 'WS-1', commit: 'm1', source: 'c3', integration_sha: 'm1' })
  assert.deepEqual([s.workstreams['WS-1'].status, s.integration_sha], ['merged', 'm1'])
})

test('a late ws_final never overwrites a merge', () => {
  const s = blankState()
  applyEvent(s, { ev: 'integrated', ws: 'WS-1', commit: 'm', integration_sha: 'm' })
  applyEvent(s, { ev: 'ws_final', ws: 'WS-1', status: 'failed', kind: 'internal' })
  assert.equal(s.workstreams['WS-1'].status, 'merged')
  applyEvent(s, { ev: 'ws_final', ws: 'WS-2', status: 'blocked', kind: null })
  assert.equal(s.workstreams['WS-2'].status, 'blocked')
})

test('appendEvent stamps, appends one line and keeps the view equal to a rebuild', () => {
  const dir = tmp()
  appendEvent(dir, { ev: 'run_initialized', slug: 'x', base_sha: 'b', workstreams: ['WS-0'] })
  appendEvent(dir, { ev: 'ws_started', ws: 'WS-0', wt: '/w', branch: 'b', slot: 1, base_sha: 'b' })
  const events = readEvents(dir)
  assert.equal(events.length, 2)
  assert.ok(Number.isFinite(events[0].t) && typeof events[0].ts === 'string')
  assert.deepEqual(readState(dir), rebuildState(dir))
  assert.equal(readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').length, 2)
})

// ---- git

test('names: the integration branch and workstream branches are siblings', () => {
  assert.equal(names.integrationBranch('billing'), 'swarm/billing/integration')
  assert.equal(names.wsBranch('billing', 'WS-3'), 'swarm/billing/ws-3')
  assert.equal(names.wsWorktree('/p', 'billing', 'WS-3'), '/p/.claude/worktrees/swarm-billing-ws-3')
  assert.equal(names.integrationWorktree('/p', 'billing'), '/p/.claude/worktrees/swarm-billing-_integration')
  // Both kinds of branch can exist at once (a branch named swarm/billing could not hold children).
  const repo = shopRepo()
  repo.git('branch', names.integrationBranch('billing'))
  repo.git('branch', names.wsBranch('billing', 'WS-3'))
})

test('trailerCommits finds merged workstreams by trailer and keeps the newest commit', () => {
  const repo = shopRepo()
  const base = repo.head()
  const commit = (msg) => { repo.git('commit', '-q', '--allow-empty', '-m', msg); return repo.head() }
  commit('unrelated work')
  const first = commit('feat: types (WS-0)\n\nSwarm-Run: shop\nSwarm-Workstream: WS-0\nSwarm-Source: aaa111')
  commit('feat: orders (WS-1)\n\nSwarm-Run: shop\nSwarm-Workstream: WS-1\nSwarm-Source: bbb222')
  const second = commit('feat: types again (WS-0)\n\nSwarm-Run: shop\nSwarm-Workstream: WS-0\nSwarm-Source: ccc333')
  const merged = trailerCommits(repo.root, 'HEAD', base)
  assert.deepEqual([...merged.keys()].sort(), ['WS-0', 'WS-1'])
  assert.deepEqual(merged.get('WS-0'), { commit: second, source: 'ccc333' })
  assert.notEqual(first, second)
  assert.equal(trailerCommits(repo.root, 'refs/heads/does-not-exist', base).size, 0)
})

test('statusPorcelain lists untracked and modified files; ensureExclude is idempotent', () => {
  const repo = shopRepo()
  repo.write('src/new file.ts', 'x\n')
  repo.write('README.md', '# changed\n')
  const rows = statusPorcelain(repo.root).map((r) => r.path).sort()
  assert.deepEqual(rows, ['README.md', 'src/new file.ts'])
  assert.deepEqual(ensureExclude(repo.root, ['.claude/worktrees/']), ['.claude/worktrees/'])
  assert.deepEqual(ensureExclude(repo.root, ['.claude/worktrees/']), [])
  repo.write('.claude/worktrees/x/y.txt', 'ignored\n')
  assert.ok(!statusPorcelain(repo.root).some((r) => r.path.startsWith('.claude/')))
})

// ---- gates

test('slotEnv fills {slot} and {port} per worktree', () => {
  const plan = { run: { slug: 's' }, environment: { ports: { base: 3000 }, env_overrides: { PORT: '{port}', DB: 'app_{slot}' } } }
  assert.deepEqual(slotEnv(plan, 2), { SWARM_SLOT: '2', SWARM_RUN: 's', PORT: '3020', DB: 'app_2' })
  assert.deepEqual(slotEnv({ run: { slug: 's' } }, 1), { SWARM_SLOT: '1', SWARM_RUN: 's' })
})

test('runGates stops at the first red gate and keeps the output; a timeout kills the process tree', async () => {
  const repo = shopRepo()
  const plan = filledPlan(repo)
  plan.gates.catalog.push({ id: 'G-red', cmd: 'echo nope; exit 3' }, { id: 'G-never', cmd: 'echo should-not-run' })
  const r = await runGates(plan, ['G-check', 'G-red', 'G-never'], { cwd: repo.root })
  assert.equal(r.pass, false)
  assert.equal(r.failed, 'G-red')
  assert.deepEqual(r.results.map((g) => [g.id, g.exit]), [['G-check', 0], ['G-red', 3]])
  assert.match(r.output, /gate ok/)
  assert.ok(!r.output.includes('should-not-run'))
  assert.deepEqual(gatesFor(plan, 'WS-1'), ['G-check'])

  const marker = join(tmp(), 'survivor')
  const slow = await runCommand(`(sleep 3; touch ${marker}) & wait`, { cwd: repo.root, timeoutSeconds: 0.3 })
  assert.equal(slow.timed_out, true)
  assert.equal(slow.exit, 124)
  await new Promise((r2) => setTimeout(r2, 3300))
  assert.ok(!existsSync(marker), 'the background child was killed with the shell')
})

// ---- dispatcher

test('the dispatcher prints one JSON object and maps errors to exit codes', async () => {
  const unknown = await run(['definitely-not-a-command'])
  assert.equal(unknown.code, EXIT.BAD_INPUT)
  assert.equal(unknown.json.kind, 'unknown_command')
  assert.doesNotThrow(() => JSON.parse(unknown.stdout))
  const noRun = await run(['--run'])
  assert.equal(noRun.code, EXIT.BAD_INPUT)
})
