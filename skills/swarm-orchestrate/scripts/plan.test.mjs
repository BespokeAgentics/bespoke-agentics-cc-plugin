// Run: node --test skills/swarm-orchestrate/scripts/plan.test.mjs
//
// The planning commands: intake, repository facts, the tasking-plan checker, the computed block
// and the renderers. Every repository here is a throwaway from testkit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mineFacts } from './lib/facts.mjs'
import { agentCap, parseBudget, parsePin, slugOf } from './lib/intake.mjs'
import {
  ANCHOR, RULES, VAGUE_PATTERNS, checkDraft, fill, loadCheckCtx, rulesMarkdown, vaguenessOf,
} from './lib/plan.mjs'
import { CRITIC_STRIP, criticView, fillTemplate } from './lib/render.mjs'
import { paths } from './lib/state.mjs'
import { sha1, stableStringify } from './lib/util.mjs'
import {
  SCRIPTS_DIR, SHOP_PLAN_MD, cli, makeRepo, shopRepo, validDraft, writeRun,
} from './testkit.mjs'

// The default agent cap depends on the machine. Pin it, so `max_agents` is 8 everywhere.
process.env.SWARM_FAKE_CPUS = '16'

const SKILL = join(SCRIPTS_DIR, '..')
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const text = (path) => readFileSync(path, 'utf8')

// A shop repo with a run directory holding the valid draft, after `mutate` has changed it.
function setup(mutate, files = {}) {
  const repo = shopRepo(files)
  const draft = validDraft(repo)
  if (mutate) mutate(draft, repo)
  const runDir = writeRun(repo, draft)
  return { repo, draft, runDir, p: paths(runDir) }
}

async function check(runDir, ...flags) {
  const r = await cli('plan', 'check', ...flags, '--run', runDir)
  const report = json(paths(runDir).checkReport)
  return {
    code: r.code,
    out: r.json,
    report,
    errors: report.errors.map((e) => e.code),
    warnings: report.warnings.map((w) => w.code),
  }
}

const ws = (draft, id) => draft.workstreams.find((w) => w.id === id)
const DONE = [{ check: '`sh gate.sh` exits 0', gate: 'G-check' }]

// ---- the valid draft

test('the valid draft passes with zero errors', async () => {
  const { runDir } = setup()
  const r = await check(runDir)
  assert.equal(r.code, 0)
  assert.deepEqual(r.report.errors, [])
  assert.equal(r.out.kind, 'ok')
  assert.equal(r.out.errors, 0)
  assert.equal(r.out.report_path, paths(runDir).checkReport)
  assert.ok(!existsSync(paths(runDir).plan), 'a plain check writes no plan')
})

test('--fill writes the plan and the briefs, byte-identical across two runs', async () => {
  const { runDir, p } = setup()
  const a = await check(runDir, '--fill')
  assert.equal(a.code, 0)
  const first = { plan: text(p.plan), brief: text(p.brief('WS-1')), validate: text(p.validateBrief('WS-1')) }
  const b = await check(runDir, '--fill')
  assert.equal(text(p.plan), first.plan)
  assert.equal(text(p.brief('WS-1')), first.brief)
  assert.equal(text(p.validateBrief('WS-1')), first.validate)
  assert.equal(a.out.plan_hash, b.out.plan_hash)
  assert.equal(first.plan, stableStringify(JSON.parse(first.plan)), 'the plan is written in canonical form')
  for (const key of ['plan_path', 'plan_hash', 'chosen_k', 'wall_p50', 'fits_budget', 'bottleneck', 'speedup']) {
    assert.ok(key in a.out, `stdout carries ${key}`)
  }
})

test('the computed block has every documented field and binds the hash to the planner fields', async () => {
  const { runDir, draft, p } = setup()
  await check(runDir, '--fill')
  const plan = json(p.plan)
  const c = plan.computed
  assert.deepEqual(Object.keys(c).sort(), [
    'baseline', 'briefs', 'calibration', 'contract_consumers', 'critical_path', 'deps_effective', 'estimates',
    'levels', 'plan_hash', 'priority', 'schedule', 'tiers', 'warnings',
  ])
  assert.equal(c.plan_hash, `sha1:${sha1(stableStringify(draft))}`)
  assert.deepEqual(c.levels, [['WS-0'], ['WS-1', 'WS-2'], ['WS-3']])
  assert.deepEqual(c.priority, ['WS-0', 'WS-1', 'WS-2', 'WS-3'])
  assert.deepEqual(c.contract_consumers, { 'C-1': ['WS-1', 'WS-2'] })
  assert.deepEqual(c.critical_path.workstreams, ['WS-0', 'WS-1', 'WS-3'])
  // S and low risk: setup 2 + build 12 x 1.1 + one untimed gate 1 + validate 4.
  assert.deepEqual(c.estimates['WS-1'], { p50: 20.2, p90: 34.5, overhead: 7 })
  assert.deepEqual(c.calibration, { source: 'defaults', label: 'uncalibrated estimate', n: {} })
  assert.equal(c.tiers['WS-0'].rule, 'R1') // contract
  assert.equal(c.tiers['WS-1'].rule, 'R6') // low-risk feature
  assert.deepEqual(c.tiers['WS-1'].build, { model: 'sonnet', effort: 'medium' })
  for (const key of ['table', 'chosen_k', 'rule', 'sequential_p50', 'lower_bound_p50', 'fits_budget', 'bottleneck', 'timeline']) {
    assert.ok(key in c.schedule, `schedule.${key}`)
  }
  assert.ok(c.schedule.chosen_k <= 2, 'the cap is limited by the widest level')
  assert.deepEqual(c.warnings.map((w) => w.code).sort(), ['W-GATE-UNTIMED', 'W-SEQ-CHAIN'])
  const { computed, ...planner } = plan
  assert.deepEqual(planner, draft, 'fill changes no planner field')
})

test('tier_override replaces the build tier only, and the roster reads risk and hard gates', async () => {
  const { runDir, p } = setup((d) => {
    ws(d, 'WS-1').tier_override = { model: 'opus', effort: 'high', why: 'subtle money maths' }
    ws(d, 'WS-2').risk = 'high'
  })
  await check(runDir, '--fill')
  const tiers = json(p.plan).computed.tiers
  assert.deepEqual(tiers['WS-1'], { build: { model: 'opus', effort: 'high' }, validate: { model: 'sonnet', effort: 'high' }, rule: 'override' })
  assert.equal(tiers['WS-2'].rule, 'R2')
})

test('a draft that contains computed is E-COMPUTED', async () => {
  const { runDir, draft, p } = setup()
  writeFileSync(p.draft, stableStringify({ ...draft, computed: { plan_hash: 'sha1:forged' } }))
  const r = await check(runDir, '--fill')
  assert.equal(r.code, 1)
  assert.deepEqual(r.errors, ['E-COMPUTED'])
  assert.equal(r.out.kind, 'plan_invalid')
  assert.ok(!existsSync(paths(runDir).plan))
})

test('bad input is exit 2: no --run, no draft, a draft that is not JSON', async () => {
  assert.equal((await cli('plan', 'check')).code, 2)
  const { runDir, p } = setup()
  rmSync(p.draft)
  assert.equal((await cli('plan', 'check', '--run', runDir)).code, 2)
  writeFileSync(p.draft, '{ not json')
  assert.equal((await cli('plan', 'check', '--run', runDir)).code, 2)
  writeFileSync(p.draft, '[]')
  assert.deepEqual((await check(runDir)).errors, ['E-SCHEMA'])
})

// ---- tamper table: one mutation of the valid draft per error code

const TAMPER = [
  ['E-SCHEMA', 'a wrong type', (d) => { d.mission = 5 }],
  ['E-SCHEMA', 'a missing required field', (d) => { delete d.gates }],
  ['E-SCHEMA', 'an unknown field', (d) => { ws(d, 'WS-1').colour = 'red' }],
  ['E-SCHEMA', 'an enum value nobody declared', (d) => { ws(d, 'WS-1').kind = 'spike' }],
  ['E-SCHEMA', 'notes over the limit', (d) => { ws(d, 'WS-1').notes = 'x'.repeat(1201) }],
  ['E-ID', 'a malformed id', (d) => { d.hotspots[0].id = 'HOT-1' }],
  ['E-ID', 'a duplicate id', (d) => {
    d.hotspots.push({ id: 'HS-1', path: 'README.md', kind: 'docs', strategy: 'generated', owner: '@integration', writers: [], origin: 'planner' })
  }],
  ['E-ID', 'a gate id without the G- prefix', (d) => {
    d.gates.catalog[0].id = 'check'
    for (const set of ['per_worktree', 'post_merge_fast', 'final_full']) d.gates[set] = ['check']
    for (const w of d.workstreams) w.done_when = [{ check: '`sh gate.sh` exits 0', gate: 'check' }]
    d.definition_of_done = [{ check: '`sh gate.sh` exits 0', gate: 'check' }]
  }],
  ['E-FINGERPRINT', 'a fingerprint that is not the file\'s', (d) => { d.run.source.fingerprint = `sha1:${'0'.repeat(40)}` }],
  ['E-FINGERPRINT', 'a source file edited after intake', (d, repo) => { repo.write('plans/shop.md', `${SHOP_PLAN_MD}\n## 5. Later\n`) }],
  ['E-BASE', 'a base commit that does not exist', (d) => { d.run.base_sha = 'deadbeef'.repeat(5) }],
  ['E-DEP-UNKNOWN', 'a dependency on no workstream', (d) => { ws(d, 'WS-3').depends_on.push({ on: 'WS-9', why: 'needs it' }) }],
  ['E-DEP-SELF', 'a dependency on itself', (d) => { ws(d, 'WS-3').depends_on.push({ on: 'WS-3', why: 'needs it' }) }],
  ['E-DEP-CYCLE', 'a cycle through explicit dependencies', (d) => { ws(d, 'WS-0').depends_on.push({ on: 'WS-3', why: 'loop' }) }],
  ['E-DEP-NOWHY', 'an empty why', (d) => { ws(d, 'WS-3').depends_on[0].why = '  ' }],
  ['E-DEP-NOWHY', 'a missing why', (d) => { delete ws(d, 'WS-3').depends_on[0].why }],
  ['E-CONTRACT-PROVIDER', 'no provider', (d) => { ws(d, 'WS-0').provides = [] }],
  ['E-CONTRACT-PROVIDER', 'two providers', (d) => { ws(d, 'WS-1').provides = ['C-1'] }],
  ['E-CONTRACT-UNKNOWN', 'consuming an undefined contract', (d) => { ws(d, 'WS-1').consumes.push('C-9') }],
  ['E-CONTRACT-UNKNOWN', 'providing an undefined contract', (d) => { ws(d, 'WS-1').provides.push('C-9') }],
  ['E-CONTRACT-ARTIFACT', 'an artifact outside the provider\'s surface', (d) => { d.contracts[0].artifact.path = 'src/orders/order.ts' }],
  ['E-PATH-FORM', 'a glob', (d) => { ws(d, 'WS-1').owned_paths[0].path = 'src/orders/*/' }],
  ['E-PATH-FORM', 'a directory entry without the slash', (d) => { ws(d, 'WS-1').owned_paths[0].path = 'src/orders' }],
  ['E-PATH-FORM', 'an except outside its entry', (d) => { ws(d, 'WS-1').owned_paths[0].except = ['src/users/user.ts'] }],
  ['E-PATH-FORM', 'a read_first path that climbs out', (d) => { ws(d, 'WS-1').read_first[0].path = '../types.ts' }],
  ['E-OWN-EMPTY', 'no owned paths', (d) => { ws(d, 'WS-1').owned_paths = [] }],
  ['E-OWN-OVERLAP', 'two unordered workstreams on one file', (d) => {
    ws(d, 'WS-2').owned_paths.push({ path: 'src/orders/order.ts', type: 'file', state: 'existing' })
  }],
  ['E-OWN-MISSING', 'an existing file that is not tracked', (d) => {
    ws(d, 'WS-1').owned_paths.push({ path: 'src/orders/ghost.ts', type: 'file', state: 'existing' })
  }],
  ['E-OWN-MISSING', 'an existing directory with no tracked file', (d) => {
    ws(d, 'WS-1').owned_paths.push({ path: 'src/empty/', type: 'dir', state: 'existing' })
  }],
  ['E-OWN-EXISTS', 'a new file that is tracked', (d) => {
    ws(d, 'WS-1').owned_paths = [{ path: 'src/orders/order.ts', type: 'file', state: 'new' }]
  }],
  ['E-OWN-EXISTS', 'a new file that differs from a tracked one by case only', (d) => {
    ws(d, 'WS-1').owned_paths = [{ path: 'src/orders/Order.ts', type: 'file', state: 'new' }]
  }],
  ['E-OWN-IGNORED', 'a new file under an ignored directory', (d) => {
    ws(d, 'WS-1').owned_paths.push({ path: 'build/out.js', type: 'file', state: 'new' })
  }, { '.gitignore': 'build/\n' }],
  ['E-HOTSPOT-OWNER', 'single_owner whose owner does not own the path', (d) => { d.hotspots[0].owner = 'WS-1' }],
  ['E-HOTSPOT-OWNER', 'single_owner with a second workstream on the path', (d) => {
    ws(d, 'WS-2').depends_on.push({ on: 'WS-3', why: 'ordered, so the overlap itself is only a warning' })
    ws(d, 'WS-3').depends_on = [{ on: 'WS-1', why: 'registers the order route' }]
    ws(d, 'WS-2').owned_paths.push({ path: 'src/routes/index.ts', type: 'file', state: 'existing' })
  }],
  ['E-HOTSPOT-OWNER', 'generated with a workstream as owner', (d) => { d.hotspots[0].strategy = 'generated' }],
  ['E-HOTSPOT-OWNER', 'sequential writers that are not ordered', (d) => {
    Object.assign(d.hotspots[0], { strategy: 'sequential', owner: null, writers: ['WS-1', 'WS-2'] })
  }],
  ['E-HOTSPOT-OWNER', 'union with no writers', (d) => { Object.assign(d.hotspots[0], { strategy: 'union', owner: null, writers: [] }) }],
  ['E-READ-MISSING', 'a read_first file nobody has or creates', (d) => { ws(d, 'WS-1').read_first.push({ path: 'src/ghost.ts', why: 'context' }) }],
  ['E-READ-RANGE', 'a range past the end of the file', (d) => { ws(d, 'WS-1').read_first[0].lines = '1-99' }],
  ['E-READ-RANGE', 'a reversed range', (d) => { ws(d, 'WS-1').read_first[0].lines = '9-1' }],
  ['E-READ-FUTURE', 'a file a concurrent workstream will create', (d) => {
    ws(d, 'WS-2').owned_paths.push({ path: 'src/users/api.ts', type: 'file', state: 'new' })
    ws(d, 'WS-1').read_first.push({ path: 'src/users/api.ts', why: 'the user API' })
  }],
  ['E-GATE-EMPTY', 'an empty fast gate', (d) => { d.gates.post_merge_fast = [] }],
  ['E-GATE-EMPTY', 'an empty final gate', (d) => { d.gates.final_full = [] }],
  ['E-GATE-EMPTY', 'workstreams with no gate at all', (d) => { d.gates.per_worktree = [] }],
  ['E-GATE-UNKNOWN', 'a workstream gate that is not in the catalog', (d) => { ws(d, 'WS-1').gates = ['G-nope'] }],
  ['E-GATE-UNKNOWN', 'a done condition naming an unknown gate', (d) => { ws(d, 'WS-1').done_when = [{ check: '`sh gate.sh` exits 0', gate: 'G-nope' }] }],
  ['E-DONE-EMPTY', 'a workstream with no done_when', (d) => { ws(d, 'WS-1').done_when = [] }],
  ['E-DONE-EMPTY', 'a plan with no definition of done', (d) => { d.definition_of_done = [] }],
  ['E-DONE-VAGUE', 'works as expected', (d) => { ws(d, 'WS-1').done_when = [{ check: 'works as expected', gate: 'G-check' }] }],
  ['E-DONE-VAGUE', 'nothing a command can observe', (d) => { ws(d, 'WS-1').done_when = [{ check: 'the totals add up', gate: 'G-check' }] }],
  ['E-DONE-NOGATE', 'done conditions that name no gate', (d) => { ws(d, 'WS-1').done_when = [{ check: '`sh gate.sh` exits 0' }] }],
  ['E-HG-OWNER', 'a hard gate with no workstream', (d) => {
    d.hard_gates = [{ id: 'HG-1', statement: 'a crafted order cannot have a negative total', enforced_at: 'src/orders/order.ts::total', proof_method: 'a unit test with a negative line', workstreams: [] }]
  }],
  ['E-HG-OWNER', 'a workstream listing an unknown hard gate', (d) => { ws(d, 'WS-1').hard_gates = ['HG-7'] }],
  ['E-COVER-TASK', 'a covered task no workstream lists', (d) => { ws(d, 'WS-1').tasks = [] }],
  ['E-COVER-UNKNOWN', 'a workstream listing an unknown task', (d) => { ws(d, 'WS-1').tasks.push('T9') }],
  ['E-COVER-WHY', 'a deferred task without a why', (d) => { d.source_tasks[1].disposition = 'deferred' }],
  ['E-QUOTE', 'a quote that is not in the source', (d) => { d.source_tasks[1].quote = 'Implement order totals in src/orderz.' }],
  ['E-EXCL-UNKNOWN', 'an exclusive id that is not declared', (d) => { ws(d, 'WS-1').exclusive = ['db'] }],
  ['E-PORT', 'a fixed port with no exclusive port resource', (d) => { d.environment.ports = { strategy: 'fixed', base: 3000 } }],
]

for (const [code, what, mutate, files] of TAMPER) {
  test(`tamper ${code}: ${what}`, async () => {
    const { runDir } = setup(mutate, files)
    const r = await check(runDir)
    assert.equal(r.code, 1)
    assert.deepEqual([...new Set(r.errors)], [code], JSON.stringify(r.report.errors))
  })
}

test('the tamper table and the fill-only tests cover every error rule', () => {
  const elsewhere = ['E-COMPUTED', 'E-GATE-BASELINE', 'E-HOTSPOT-UNDECLARED', 'E-BRIEF-BUDGET', 'E-WARN-HIDDEN', 'E-HASH']
  const covered = new Set([...TAMPER.map((t) => t[0]), ...elsewhere])
  const missing = RULES.filter((r) => r.level === 'error' && !covered.has(r.code)).map((r) => r.code)
  assert.deepEqual(missing, [])
})

test('a schema error names the field and the workstream it is in', async () => {
  const { runDir } = setup((d) => { ws(d, 'WS-2').size = 'XL' })
  const r = await check(runDir)
  assert.equal(r.report.errors.length, 1)
  assert.equal(r.report.errors[0].ws, 'WS-2')
  assert.match(r.report.errors[0].message, /^workstreams\[2\]\.size must be one of S, M, L/)
})

test('E-HOTSPOT-UNDECLARED and W-HOTSPOT-CANDIDATE come from repo-facts.json, and are skipped without it', async () => {
  const { runDir, p } = setup()
  const facts = (confidence, path = 'src/types.ts') => writeFileSync(p.facts, JSON.stringify({
    hotspot_candidates: [{ path, kind: confidence === 'high' ? 'manifest' : 'barrel', confidence, evidence: 'test' }],
  }))
  facts('high')
  let r = await check(runDir)
  assert.deepEqual(r.errors, ['E-HOTSPOT-UNDECLARED'])
  assert.equal(r.report.errors[0].ws, 'WS-0')
  facts('low')
  r = await check(runDir)
  assert.deepEqual(r.errors, [])
  assert.ok(r.warnings.includes('W-HOTSPOT-CANDIDATE'))
  // A candidate that a hotspot declares, or that no workstream touches, is fine.
  facts('high', 'src/routes/index.ts')
  assert.deepEqual((await check(runDir)).errors, [])
  facts('high', 'README.md')
  assert.deepEqual((await check(runDir)).errors, [])
})

test('E-GATE-BASELINE: a red baseline gate blocks the plan until a waiver is recorded', async () => {
  const { runDir, p } = setup()
  writeFileSync(p.baseline, JSON.stringify({ gates: { 'G-check': { exit: 1, seconds: 2 } }, red: ['G-check'] }))
  let r = await check(runDir)
  assert.deepEqual(r.errors, ['E-GATE-BASELINE'])
  const waive = await cli('approve', '--waive', 'G-check', '--run', runDir)
  assert.equal(waive.code, 0)
  assert.deepEqual(json(p.approval), { plan_hash: null, k: null, approved_ms: null, answers: { waive_baseline: ['G-check'] } })
  r = await check(runDir, '--fill')
  assert.deepEqual(r.errors, [])

  // The approval that follows keeps the waiver, next to the answers it is given.
  const answers = join(runDir, 'answers.json')
  writeFileSync(answers, JSON.stringify({ over_budget: 'run' }))
  const approved = await cli('approve', '--k', '2', '--answers', answers, '--run', runDir)
  assert.equal(approved.code, 0, JSON.stringify(approved.json))
  assert.deepEqual(json(p.approval).answers, { over_budget: 'run', waive_baseline: ['G-check'] })
  assert.equal(json(p.approval).plan_hash, json(p.plan).computed.plan_hash)
  assert.equal((await cli('approve', '--waive', 'check', '--run', runDir)).code, 2)
})

test('E-BRIEF-BUDGET and W-BRIEF-HEAVY are evaluated with --fill only', async () => {
  const big = setup(null, { 'src/orders/big.ts': `${'x'.repeat(310000)}\n` })
  assert.deepEqual((await check(big.runDir)).errors, [], 'a plain check does not measure context')
  const r = await check(big.runDir, '--fill')
  assert.equal(r.code, 1)
  assert.deepEqual(r.errors, ['E-BRIEF-BUDGET'])
  assert.equal(r.report.errors[0].ws, 'WS-1')
  assert.ok(!existsSync(big.p.plan), 'no plan is written for a draft with errors')
  assert.ok(!existsSync(big.p.brief('WS-1')))

  const heavy = setup(null, { 'src/orders/big.ts': `${'x'.repeat(220000)}\n` })
  const h = await check(heavy.runDir, '--fill')
  assert.equal(h.code, 0)
  assert.ok(h.warnings.includes('W-BRIEF-HEAVY'))
})

// ---- ownership

test('overlap: file and file, directory and file, nested directories', async () => {
  const cases = [
    { path: 'src/orders/order.ts', type: 'file', state: 'existing' },
    { path: 'src/orders/sub/', type: 'dir', state: 'new' },
    { path: 'src/orders/', type: 'dir', state: 'existing' },
  ]
  for (const entry of cases) {
    const { runDir } = setup((d) => { ws(d, 'WS-2').owned_paths.push(entry) })
    const r = await check(runDir)
    assert.deepEqual(r.errors, ['E-OWN-OVERLAP'], entry.path)
    assert.match(r.report.errors[0].message, /WS-1 and WS-2 both own/)
  }
})

test('overlap: an except carves the path out, so the two do not overlap', async () => {
  const { runDir } = setup((d) => {
    ws(d, 'WS-1').owned_paths[0].except = ['src/orders/order.ts']
    ws(d, 'WS-2').owned_paths.push({ path: 'src/orders/order.ts', type: 'file', state: 'existing' })
  })
  const r = await check(runDir)
  assert.deepEqual(r.errors, [])
  assert.ok(!r.warnings.includes('W-OWN-SEQUENTIAL'))
})

test('overlap: a path that differs only by case is the same path', async () => {
  const { runDir } = setup((d) => {
    ws(d, 'WS-2').owned_paths.push({ path: 'SRC/Orders/New.ts', type: 'file', state: 'new' })
  })
  const r = await check(runDir)
  assert.deepEqual(r.errors, ['E-OWN-OVERLAP'])
})

test('overlap: a graph-ordered pair is downgraded to W-OWN-SEQUENTIAL', async () => {
  const { runDir, p } = setup((d) => {
    ws(d, 'WS-3').owned_paths.push({ path: 'src/orders/order.ts', type: 'file', state: 'existing' })
  })
  const r = await check(runDir, '--fill')
  assert.equal(r.code, 0)
  assert.deepEqual(r.errors, [])
  assert.ok(r.warnings.includes('W-OWN-SEQUENTIAL'))
  assert.equal(r.report.warnings.find((w) => w.code === 'W-OWN-SEQUENTIAL').ws, 'WS-1')
  await cli('plan', 'render', 'plan', '--run', runDir)
  assert.match(text(join(p.runDir, '..', '..', 'plans', 'swarm', 'shop-tasking-plan.md')), /overlaps WS-3 \(ordered\)/)
})

test('paths are checked at base_sha, not in the working tree', async () => {
  const { runDir, repo, p } = setup()
  rmSync(join(repo.root, 'src/orders/order.ts'))
  rmSync(join(repo.root, 'src/types.ts'))
  assert.deepEqual((await check(runDir)).errors, [], 'a file deleted in the working tree is still at base')

  // The other direction: a file that exists only in the working tree is not "existing".
  repo.write('src/orders/draft.ts', 'export const draft = 1\n')
  const draft = validDraft(repo)
  ws(draft, 'WS-1').owned_paths = [{ path: 'src/orders/draft.ts', type: 'file', state: 'existing' }]
  writeFileSync(p.draft, stableStringify(draft))
  assert.deepEqual((await check(runDir)).errors, ['E-OWN-MISSING'])
})

test('plan owns: stdin paths are split by the workstream surface, exit 1 on an offender', async () => {
  const { runDir } = setup()
  const ok = await cli('plan', 'owns', '--ws', 'WS-1', '--run', runDir, { stdin: 'src/orders/a.ts\nsrc/orders/deep/b.ts\n' })
  assert.equal(ok.code, 0)
  assert.deepEqual(ok.json.ok, ['src/orders/a.ts', 'src/orders/deep/b.ts'])
  const bad = await cli('plan', 'owns', '--ws', 'WS-1', '--run', runDir, { stdin: 'src/orders/a.ts\nsrc/users/user.ts\n\n' })
  assert.equal(bad.code, 1)
  assert.equal(bad.json.kind, 'ownership')
  assert.deepEqual(bad.json.offenders, ['src/users/user.ts'])
  assert.equal((await cli('plan', 'owns', '--ws', 'WS-9', '--run', runDir, { stdin: '' })).code, 2)
})

// ---- dependencies

test('consuming a contract adds an effective dependency on its provider', async () => {
  const { runDir, draft, p } = setup()
  assert.deepEqual(ws(draft, 'WS-1').depends_on, [], 'the draft states no explicit dependency')
  await check(runDir, '--fill')
  assert.deepEqual(json(p.plan).computed.deps_effective['WS-1'], ['WS-0'])
})

test('a cycle that runs through a contract is printed', async () => {
  const { runDir } = setup((d) => { ws(d, 'WS-0').depends_on.push({ on: 'WS-1', why: 'wrongly waits for a consumer' }) })
  const r = await check(runDir)
  assert.deepEqual(r.errors, ['E-DEP-CYCLE'])
  assert.match(r.report.errors[0].message, /WS-0 -> WS-1 -> WS-0/)
})

test('read_first: an ancestor\'s new file is fine, a concurrent owner is a race', async () => {
  const future = setup((d) => {
    ws(d, 'WS-2').owned_paths.push({ path: 'src/users/api.ts', type: 'file', state: 'new' })
    ws(d, 'WS-3').read_first.push({ path: 'src/users/api.ts', why: 'the user API it registers' })
  })
  assert.deepEqual((await check(future.runDir)).errors, [])

  const race = setup((d) => { ws(d, 'WS-1').read_first.push({ path: 'src/users/user.ts', why: 'copies its shape' }) })
  const r = await check(race.runDir)
  assert.deepEqual(r.errors, [])
  assert.ok(r.warnings.includes('W-READ-RACE'))
})

// ---- done conditions and quotes

test('vague done conditions: "works as expected" is rejected, a backticked command is accepted', () => {
  assert.match(vaguenessOf('works as expected'), /vague pattern/)
  assert.match(vaguenessOf('the page looks good'), /vague pattern/)
  assert.match(vaguenessOf('the totals add up'), /names nothing verifiable/)
  assert.equal(vaguenessOf('`pnpm vitest run src/billing` exits 0'), null)
  assert.equal(vaguenessOf('GET /orders returns status 200'), null)
  assert.equal(vaguenessOf('src/orders/total.ts exports "orderTotal"'), null)
})

test('the vague patterns are the ones graph-harness uses (ported, not forked)', () => {
  const source = text(join(SKILL, '..', 'graph-harness', 'runtime', 'core', 'contract.ts'))
  const literal = (line) => {
    const m = /^\s*(?:const ANCHOR = )?\/(.+)\/([a-z]*)[,;]$/.exec(line)
    return m ? new RegExp(m[1], m[2]) : null
  }
  const lines = source.split('\n')
  const start = lines.findIndex((l) => l.includes('VAGUE_PATTERNS: RegExp[] = ['))
  const end = lines.findIndex((l, i) => i > start && l.trim() === '];')
  const theirs = lines.slice(start + 1, end).map(literal)
  assert.ok(start !== -1 && theirs.length > 0 && theirs.every(Boolean), 'the source list was found and parsed')
  assert.deepEqual(VAGUE_PATTERNS.map(String), theirs.map(String))
  const anchor = literal(lines.find((l) => l.startsWith('const ANCHOR = ')))
  assert.equal(String(ANCHOR), String(anchor))
})

test('quotes match the source after whitespace is collapsed on both sides', async () => {
  const { runDir } = setup((d) => {
    d.source_tasks[0].quote = '  Add the Order   and User types\n\tto src/types.ts.  '
    // A quote may also run across a line break in the source.
    d.source_tasks[1].quote = 'Orders Implement order totals in src/orders.'
  })
  assert.deepEqual((await check(runDir)).errors, [])
})

// ---- warnings

const WARN = [
  ['W-CONTRACT-UNUSED', (d) => { ws(d, 'WS-1').consumes = []; ws(d, 'WS-2').consumes = [] }],
  ['W-OVERSIZE', (d) => { ws(d, 'WS-1').done_when = Array.from({ length: 7 }, () => DONE[0]) }],
  ['W-OVERSIZE', (d) => {
    ws(d, 'WS-1').owned_paths.push({ path: 'docs/orders.md', type: 'file', state: 'new' }, { path: 'test/orders.test.ts', type: 'file', state: 'new' })
  }],
  ['W-SIZE-LOW', null, Object.fromEntries([1, 2, 3, 4].map((n) => [`src/orders/part${n}.ts`, 'export {}\n']))],
  ['W-NO-INTEGRATION', (d) => {
    ws(d, 'WS-3').kind = 'feature'
    d.workstreams.push({ ...ws(d, 'WS-3'), id: 'WS-4', title: 'Readme', goal: 'The README names both routes.', tasks: [], depends_on: [], owned_paths: [{ path: 'README.md', type: 'file', state: 'existing' }] })
  }],
  ['W-DEPS-LATE', (d) => {
    ws(d, 'WS-3').owned_paths.push({ path: 'pnpm-lock.yaml', type: 'file', state: 'existing' })
    d.hotspots.push({ id: 'HS-2', path: 'pnpm-lock.yaml', kind: 'lockfile', strategy: 'single_owner', owner: 'WS-3', writers: [], origin: 'mined' })
  }, { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' }],
  ['W-GATE-DB', (d) => { d.gates.catalog.push({ id: 'G-migrate', cmd: 'pnpm prisma migrate deploy', source: 'package.json' }) }],
  ['W-GATE-UNTIMED', null],
]

for (const [code, mutate, files] of WARN) {
  test(`warning ${code}`, async () => {
    const { runDir } = setup(mutate, files)
    const r = await check(runDir)
    assert.deepEqual(r.errors, [], JSON.stringify(r.report.errors))
    assert.ok(r.warnings.includes(code), `${code} in ${r.warnings.join(', ')}`)
  })
}

test('W-GATE-DB is silent once a db resource is declared; W-GATE-UNTIMED once the gate is timed', async () => {
  const { runDir, p } = setup((d) => {
    d.gates.catalog.push({ id: 'G-migrate', cmd: 'pnpm prisma migrate deploy', source: 'package.json' })
    d.environment.exclusive_resources.push({ id: 'db', kind: 'db', evidence: 'prisma/schema.prisma:3' })
  })
  writeFileSync(p.baseline, JSON.stringify({ gates: { 'G-check': { exit: 0, seconds: 3 } } }))
  const r = await check(runDir)
  assert.ok(!r.warnings.includes('W-GATE-DB'))
  assert.ok(!r.warnings.includes('W-GATE-UNTIMED'))
})

test('W-TINY: a feature whose gates cost more than its build, but never a contract or integration lane', async () => {
  const { runDir, p } = setup()
  writeFileSync(p.baseline, JSON.stringify({ gates: { 'G-check': { exit: 0, seconds: 1200 } } }))
  const r = await check(runDir, '--fill')
  assert.deepEqual(r.errors, [])
  const tiny = r.report.warnings.filter((w) => w.code === 'W-TINY').map((w) => w.ws)
  assert.deepEqual(tiny, ['WS-1', 'WS-2'])
  const c = json(p.plan).computed
  assert.deepEqual(c.baseline, { 'G-check': { exit: 0, seconds: 1200 } })
  assert.equal(c.estimates['WS-1'].overhead, 26) // setup 2 + gate 20 + validate 4
})

test('schedule warnings: W-SEQ-CHAIN, W-SPEEDUP-LOW, W-BUDGET-P90, W-MERGE-QUEUE', async () => {
  const chain = setup((d) => { ws(d, 'WS-2').depends_on.push({ on: 'WS-1', why: 'reuses the order lookup' }) })
  let r = await check(chain.runDir, '--fill')
  assert.ok(r.warnings.includes('W-SEQ-CHAIN'))
  assert.ok(r.warnings.includes('W-SPEEDUP-LOW'), 'a pure chain cannot beat one agent')
  assert.equal(r.out.chosen_k, 1)

  const tight = setup((d) => { d.run.budget_minutes = 80 })
  r = await check(tight.runDir, '--fill')
  assert.ok(r.warnings.includes('W-BUDGET-P90'), JSON.stringify(json(tight.p.plan).computed.schedule.table))
  assert.equal(r.out.fits_budget, true)

  // Four independent lanes behind a 50-minute fast gate that merges one at a time.
  const queue = setup((d) => {
    for (const w of d.workstreams) { w.consumes = []; w.depends_on = []; w.read_first = [] }
    d.gates.catalog.push({ id: 'G-slow', cmd: 'sh gate.sh', source: 'gate.sh' })
    d.gates.post_merge_fast = ['G-slow']
    d.run.limits.batch = 1
  })
  writeFileSync(queue.p.baseline, JSON.stringify({ gates: { 'G-check': { exit: 0, seconds: 1 }, 'G-slow': { exit: 0, seconds: 3000 } } }))
  r = await check(queue.runDir, '--fill')
  assert.deepEqual(r.errors, [])
  assert.equal(r.out.bottleneck.kind, 'merge_queue')
  assert.ok(r.warnings.includes('W-MERGE-QUEUE'))
})

// ---- rules

test('RULES: unique codes, a level each, and every code the contract names', () => {
  const codes = RULES.map((r) => r.code)
  assert.equal(new Set(codes).size, codes.length)
  for (const r of RULES) {
    assert.match(r.code, r.level === 'error' ? /^E-[A-Z0-9-]+$/ : /^W-[A-Z0-9-]+$/)
    assert.ok(r.rule.length > 10 && !r.rule.includes('|'), `${r.code} has a rule that fits a table cell`)
  }
  const named = [
    'E-SCHEMA', 'E-COMPUTED', 'E-ID', 'E-FINGERPRINT', 'E-BASE', 'E-DEP-UNKNOWN', 'E-DEP-SELF', 'E-DEP-CYCLE', 'E-DEP-NOWHY',
    'E-CONTRACT-PROVIDER', 'E-CONTRACT-UNKNOWN', 'E-CONTRACT-ARTIFACT', 'E-PATH-FORM', 'E-OWN-EMPTY', 'E-OWN-OVERLAP',
    'E-OWN-MISSING', 'E-OWN-EXISTS', 'E-OWN-IGNORED', 'E-HOTSPOT-OWNER', 'E-HOTSPOT-UNDECLARED', 'E-READ-MISSING',
    'E-READ-RANGE', 'E-READ-FUTURE', 'E-GATE-EMPTY', 'E-GATE-UNKNOWN', 'E-GATE-BASELINE', 'E-DONE-EMPTY', 'E-DONE-VAGUE',
    'E-DONE-NOGATE', 'E-HG-OWNER', 'E-COVER-TASK', 'E-COVER-UNKNOWN', 'E-COVER-WHY', 'E-QUOTE', 'E-EXCL-UNKNOWN', 'E-PORT',
    'E-BRIEF-BUDGET', 'E-HASH',
    'W-OWN-SEQUENTIAL', 'W-HOTSPOT-CANDIDATE', 'W-READ-RACE', 'W-CONTRACT-UNUSED', 'W-OVERSIZE', 'W-TINY', 'W-SIZE-LOW',
    'W-NO-INTEGRATION', 'W-DEPS-LATE', 'W-GATE-DB', 'W-GATE-UNTIMED', 'W-BRIEF-HEAVY', 'W-SPEEDUP-LOW', 'W-SEQ-CHAIN',
    'W-MERGE-QUEUE', 'W-BUDGET-P90',
  ]
  assert.deepEqual(named.filter((c) => !codes.includes(c)), [])
})

test('plan rules --check passes on the shipped reference and fails on a tampered copy', async () => {
  const reference = join(SKILL, 'references', 'tasking-plan.md')
  const ok = await cli('plan', 'rules', '--check', reference)
  assert.equal(ok.code, 0, ok.json.message)
  assert.equal(ok.json.match, true)

  const dir = mkdtempSync(join(tmpdir(), 'swarm-rules-'))
  const copy = join(dir, 'tasking-plan.md')
  writeFileSync(copy, text(reference).replace('| `E-QUOTE` | error |', '| `E-QUOTE` | warning |'))
  const drift = await cli('plan', 'rules', '--check', copy)
  assert.equal(drift.code, 1)
  assert.equal(drift.json.kind, 'rules_drift')
  writeFileSync(copy, '# no markers here\n')
  assert.equal((await cli('plan', 'rules', '--check', copy)).code, 2)

  const md = await cli('plan', 'rules', '--markdown')
  assert.equal(md.json.markdown, rulesMarkdown())
  assert.equal((await cli('plan', 'rules')).json.rules.length, RULES.length)
})

// ---- briefs

test('briefs: the workstream\'s own surface, no other workstream\'s title, goal or id, no unfilled slot', async () => {
  const { runDir, draft, p } = setup((d) => {
    ws(d, 'WS-1').notes = 'Totals are integers of cents.'
    ws(d, 'WS-1').owned_paths.push({ path: 'src/orders/total.ts', type: 'file', state: 'new' })
    d.hard_gates = [{ id: 'HG-1', statement: 'A crafted order cannot have a negative total.', enforced_at: 'src/orders/total.ts::orderTotal', proof_method: 'a unit test with a negative line', workstreams: ['WS-1'] }]
    ws(d, 'WS-1').hard_gates = ['HG-1']
  })
  const r = await check(runDir, '--fill')
  assert.equal(r.code, 0, JSON.stringify(r.report.errors))
  for (const me of draft.workstreams) {
    for (const file of [p.brief(me.id), p.validateBrief(me.id)]) {
      const brief = text(file)
      assert.ok(!brief.includes('{{'), `${file} has an unfilled slot`)
      assert.ok(brief.includes(me.title) && brief.includes(me.goal))
      assert.ok(brief.includes(`--run ${runDir}`), 'the brief carries the exact CLI')
      const mergedLines = brief.split('\n').filter((l) => l.startsWith('Already merged before you start: '))
      assert.ok(mergedLines.length <= 1)
      const rest = brief.split('\n').filter((l) => !l.startsWith('Already merged before you start: ')).join('\n')
      for (const other of draft.workstreams.filter((w) => w.id !== me.id)) {
        assert.ok(!rest.includes(other.title), `${file} names the title of ${other.id}`)
        assert.ok(!rest.includes(other.goal), `${file} names the goal of ${other.id}`)
        assert.ok(!new RegExp(`\\b${other.id}\\b`).test(rest), `${file} names ${other.id}`)
      }
    }
  }
  const b1 = text(p.brief('WS-1'))
  assert.match(b1, /- `src\/orders\/` and everything under it/)
  assert.match(b1, /You may create:\n\n- `src\/orders\/total\.ts`/)
  assert.match(b1, /- `src\/routes\/index\.ts` \(registry\): .*\n- every other file in the repository/)
  assert.match(b1, /Already merged before you start: WS-0\n/)
  assert.match(b1, /1\. `src\/types\.ts`, lines 1-1: C-1/)
  assert.match(b1, /- C-1 \(Order and User types\): `src\/types\.ts`, symbols `Order`, `User`\n/)
  assert.match(b1, /- D1: `sh gate\.sh` exits 0 \(gate G-check\)/)
  assert.match(b1, /- G-check: `sh gate\.sh`/)
  assert.match(b1, /## Hard gates\n\n[^\n]+\n\n- HG-1: A crafted order cannot have a negative total\./)
  assert.match(b1, /\n6\. Never write the word BROKEN into a source file\.\n/)
  assert.match(b1, /Totals are integers of cents\./)
  assert.match(text(p.brief('WS-0')), /You provide these\./)
  assert.match(text(p.brief('WS-0')), /You may create:\n\n- nothing/)
  assert.match(text(p.brief('WS-3')), /Already merged before you start: WS-0, WS-1, WS-2\n/)
  assert.ok(!text(p.brief('WS-0')).includes('Already merged before you start'))
  const v1 = text(p.validateBrief('WS-1'))
  assert.match(v1, /6\. \*\*Hard gates\.\*\*/)
  // The validator diffs from the workstream's own base (printed by `status`), not the run's base:
  // the run's base would also show every dependency's merged work.
  assert.ok(v1.includes('git diff <base_sha>..<checked_sha>'))
  assert.ok(!v1.includes(draft.run.base_sha), 'the run base is not offered as a diff base')

  // `plan render briefs` gives the same bytes as the fill did.
  const before = text(p.brief('WS-1'))
  rmSync(p.briefs, { recursive: true })
  const again = await cli('plan', 'render', 'briefs', '--run', runDir)
  assert.deepEqual(again.json, { kind: 'ok', count: 4, dir: p.briefs })
  assert.equal(text(p.brief('WS-1')), before)
})

// Found by a planner run on the strictly-sequential fixture: it tried a four-workstream cut, then
// merged it into one, and the briefs of the three workstreams that no longer existed stayed in the
// run directory beside the plan that had dropped them.
test('briefs: a workstream that left the plan loses its briefs, and other files in the directory stay', async () => {
  const { runDir, p } = setup()
  const stale = [p.brief('WS-9'), p.validateBrief('WS-9')]
  const other = join(p.briefs, 'reviewer-notes.txt')
  const plant = () => {
    for (const f of stale) writeFileSync(f, '# a brief for a workstream the plan no longer has\n')
    writeFileSync(other, 'not a brief\n')
  }
  assert.equal((await check(runDir, '--fill')).code, 0)
  plant()
  assert.equal((await check(runDir, '--fill')).code, 0)
  assert.deepEqual(readdirSync(p.briefs).sort(), [
    'WS-0.md', 'WS-0.validate.md', 'WS-1.md', 'WS-1.validate.md',
    'WS-2.md', 'WS-2.validate.md', 'WS-3.md', 'WS-3.validate.md', 'reviewer-notes.txt',
  ], 'the fill leaves exactly the briefs of the current plan')
  plant()
  const again = await cli('plan', 'render', 'briefs', '--run', runDir)
  assert.equal(again.json.count, 4)
  assert.ok(stale.every((f) => !existsSync(f)), 'render briefs removes them as well')
  assert.ok(existsSync(other))
})

test('briefs: context is the brief plus read-first ranges plus owned existing files, at base', async () => {
  const { runDir, p } = setup()
  await check(runDir, '--fill')
  const b = json(p.plan).computed.briefs['WS-1']
  assert.equal(b.path, p.brief('WS-1'))
  assert.equal(b.brief_bytes, Buffer.byteLength(text(p.brief('WS-1'))))
  const owned = Buffer.byteLength('export const order = 1\n')
  const range = Buffer.byteLength('export type Id = string\n')
  assert.equal(b.context_bytes, b.brief_bytes + owned + range)
  assert.equal(b.budget_bytes, 300000)
})

test('briefs: a union hotspot is writable by its writers and off limits to the rest', async () => {
  const { runDir, p } = setup((d) => {
    d.hotspots.push({ id: 'HS-2', path: 'CHANGELOG.md', kind: 'changelog', strategy: 'union', owner: null, writers: ['WS-1'], origin: 'planner' })
  }, { 'CHANGELOG.md': '# Changes\n' })
  const r = await check(runDir, '--fill')
  assert.deepEqual(r.errors, [])
  assert.match(text(p.brief('WS-1')), /You may edit:\n\n[^]*- `CHANGELOG\.md` \(shared file: append lines only/)
  assert.match(text(p.brief('WS-2')), /- `CHANGELOG\.md` \(changelog\): it is an append-only shared file/)
})

test('fillTemplate fills in one pass and refuses a slot it has no value for', () => {
  assert.equal(fillTemplate('{{A}} and {{A}} and {{B}}', { A: '{{B}}', B: 'b' }), '{{B}} and {{B}} and b')
  assert.throws(() => fillTemplate('{{MISSING}}', {}), /MISSING/)
})

// ---- critic view

test('critic view: no rationale key survives anywhere, and the schedule and warnings are gone', async () => {
  const { runDir, repo, p } = setup((d) => {
    ws(d, 'WS-1').notes = 'planner reasoning'
    ws(d, 'WS-1').risk_notes = 'planner doubt'
    ws(d, 'WS-1').inferred = ['size']
    ws(d, 'WS-1').tier_override = { model: 'opus', effort: 'high', why: 'hard' }
    d.source_tasks.push({ id: 'T5', section: '4', quote: 'Register the order and user routes', disposition: 'deferred', why: 'later' })
  })
  await check(runDir, '--fill')
  const r = await cli('plan', 'render', 'critic-view', '--run', runDir)
  assert.equal(r.code, 0)
  assert.equal(r.json.path, p.criticView)
  const view = json(p.criticView)
  const seen = new Set()
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { seen.add(k); walk(x) }
  }
  walk(view)
  for (const key of ['notes', 'risk_notes', 'why', 'inferred', 'verdict_reason', 'evidence', 'tier_override']) {
    assert.ok(CRITIC_STRIP.includes(key))
    assert.ok(!seen.has(key), `${key} survived`)
  }
  assert.ok(!('schedule' in view.computed) && !('warnings' in view.computed))
  assert.ok(!text(p.criticView).includes('planner reasoning'))
  assert.deepEqual(view.workstreams.map((w) => w.owned_paths), json(p.plan).workstreams.map((w) => w.owned_paths), 'the facts a critic judges stay')
  assert.deepEqual(view.computed.deps_effective, json(p.plan).computed.deps_effective)
  assert.deepEqual(criticView({ a: [{ why: 1, keep: { notes: 2, x: 3 } }] }), { a: [{ keep: { x: 3 } }] })

  // One brief per lens; only lens 2 is handed the source plan.
  assert.equal(r.json.briefs.length, 3)
  for (const file of r.json.briefs) {
    const brief = text(file)
    assert.ok(!brief.includes('{{'))
    assert.ok(brief.includes(p.criticView))
  }
  assert.ok(text(r.json.briefs[1]).includes(join(repo.root, 'plans', 'shop.md')))
  assert.ok(!text(r.json.briefs[0]).includes('plans/shop.md'))
})

// ---- human plan

test('human plan: every warning code, one Mermaid node per workstream, sections in order', async () => {
  const { runDir, repo, draft, p } = setup((d) => {
    ws(d, 'WS-1').read_first.push({ path: 'src/users/user.ts', why: 'copies its shape' })
    ws(d, 'WS-2').inferred = ['owned_paths', 'size']
    ws(d, 'WS-2').risk_notes = 'The lookup key is not stated.'
    d.source_tasks.push({ id: 'T5', section: '4', quote: 'Register the order and user routes', disposition: 'deferred', why: 'route docs come later' })
    d.stop_and_ask = [{ id: 'SA-1', condition: 'A route needs a new package.', applies_to: 'run' }]
  })
  const filled = await check(runDir, '--fill')
  assert.equal(filled.code, 0, JSON.stringify(filled.report.errors))
  const bare = await cli('plan', 'render', 'plan', '--run', runDir)
  assert.match(text(bare.json.path), /- Independent critique: not done\. No critic has reviewed this plan\./)
  assert.match(text(bare.json.path), /- Mined hotspot candidates: not compared\./)
  assert.match(text(bare.json.path), /- Gates at base: not run\./)

  // The critics' verdicts and a waiver, as the main session records them.
  writeFileSync(p.critique, JSON.stringify({
    round: 1,
    findings: [
      { lens: 1, kind: 'undeclared_read', workstreams: ['WS-1', 'WS-2'], where: 'src/users/user.ts:1', scenario: '1. WS-1 copies the user shape. 2. WS-2 renames it.', verdict: 'UNVERIFIED', citation: 'needs the WS-2 diff' },
      { lens: 2, kind: 'coverage_gap', workstreams: ['WS-3'], where: 'plans/shop.md:17', scenario: 'REFUTED-SCENARIO', verdict: 'REFUTED', citation: 'T4 covers it' },
    ],
    skipped_lenses: [{ lens: 3, why: 'no database, port or compose use' }],
  }))
  writeFileSync(p.approval, JSON.stringify({ plan_hash: null, k: null, approved_ms: null, answers: { waive_baseline: ['G-lint'] } }))
  writeFileSync(p.facts, JSON.stringify({ hotspot_candidates: [] }))
  const r = await cli('plan', 'render', 'plan', '--run', runDir)
  assert.equal(r.code, 0)
  assert.equal(r.json.path, join(repo.root, 'plans', 'swarm', 'shop-tasking-plan.md'))
  const md = text(r.json.path)
  assert.match(md, /- lens 1, undeclared_read, WS-1, WS-2, `src\/users\/user\.ts:1`: 1\. WS-1 copies the user shape\. 2\. WS-2 renames it\. Not settled: needs the WS-2 diff/)
  assert.ok(!md.includes('REFUTED-SCENARIO'), 'only unsettled findings are carried as risks')
  assert.match(md, /- Independent critique: round 1, 2 findings \(0 confirmed, 1 refuted, 1 not settled\)\./)
  assert.match(md, /- Critic lens 3 was skipped: no database, port or compose use/)
  assert.match(md, /Gates that are red at base and were waived: `G-lint`\./)
  assert.ok(!md.includes('Mined hotspot candidates: not compared'))
  const plan = json(p.plan)
  assert.ok(!md.includes('{{'))
  assert.ok(md.includes(`<!-- plan_hash: ${plan.computed.plan_hash} -->`))
  assert.ok(plan.computed.warnings.length >= 3)
  for (const w of plan.computed.warnings) {
    assert.ok(md.includes(`\`${w.code}\``), `${w.code} is listed`)
    assert.ok(md.includes(w.message), `${w.code} is carried verbatim`)
  }
  const nodes = md.split('\n').filter((l) => /^ {2}WS_\d+\["/.test(l))
  assert.equal(nodes.length, draft.workstreams.length)
  assert.match(md, /```mermaid\ngraph LR\n/)
  assert.match(md, / {2}WS_0 --> WS_1\n/)
  const order = ['# Tasking plan: shop', '- Prediction:', '## Mission', '## Lane matrix', '## Waves', '## Sizing',
    '## Contracts and hotspots', '## Worktrees and environment', '## Hard gates', '## Risks', '## Coverage',
    '## Stop and ask', '## Definition of done', '## Not checked']
  const at = order.map((h) => md.indexOf(h))
  assert.ok(at.every((i) => i !== -1), `missing section: ${order[at.indexOf(-1)]}`)
  assert.deepEqual([...at].sort((a, b) => a - b), at)
  assert.match(md, /\| WS \| Title \| Kind \| Level \| Depends on \| Write surface \| Exclusive \| Size \| Tier \| Risk \| Terminal gate \|/)
  assert.match(md, /- Level 1: WS-1\*, WS-2\n/)
  assert.match(md, /slot {2}1 \|WS-0/)
  assert.match(md, /\*\*2 \(chosen\)\*\*/)
  assert.match(md, /The bottleneck is the critical path/)
  assert.match(md, /- WS-2: owned_paths, size/)
  assert.match(md, /- WS-2 \(low\): The lookup key is not stated\./)
  assert.match(md, /\| T5 \| 4 \| "Register the order and user routes" \| deferred \| route docs come later \|/)
  assert.match(md, /- SA-1 \(run\): A route needs a new package\./)
  assert.match(md, /one commit/)
  // Every predicted number in the header says where it came from.
  const prediction = md.split('\n').find((l) => l.startsWith('- Prediction:'))
  assert.equal(prediction.match(/min \(uncalibrated estimate\)/g).length, 3)
  assert.match(prediction, /4 workstreams on 2 agents/)
  assert.match(prediction, /This fits the 240-minute budget\./)

  const out = await cli('plan', 'render', 'plan', '--out', 'docs/elsewhere', '--run', runDir)
  assert.equal(out.json.path, join(repo.root, 'docs', 'elsewhere', 'shop-tasking-plan.md'))
  assert.equal(text(out.json.path), md)
  assert.equal((await cli('plan', 'render', 'nonsense', '--run', runDir)).code, 2)
})

test('rendering needs a filled plan: exit 3 without one', async () => {
  const { runDir } = setup()
  for (const what of ['plan', 'briefs', 'critic-view']) {
    const r = await cli('plan', 'render', what, '--run', runDir)
    assert.equal(r.code, 3, what)
    assert.equal(r.json.kind, 'no_plan')
  }
})

test('--final renders the plan when it is missing and fails when a warning was edited out', async () => {
  const { runDir, repo } = setup()
  const first = await check(runDir, '--final')
  assert.equal(first.code, 0, JSON.stringify(first.report.errors))
  const human = join(repo.root, 'plans', 'swarm', 'shop-tasking-plan.md')
  assert.equal(first.out.human_plan_path, human)
  assert.ok(text(human).includes('W-SEQ-CHAIN'))
  assert.ok(existsSync(paths(runDir).plan), '--final fills too')

  // The code named in a sentence somewhere else does not count: it has to be listed as a risk.
  writeFileSync(human, `${text(human).split('\n').filter((l) => !l.includes('W-SEQ-CHAIN')).join('\n')}\nNo W-SEQ-CHAIN here.\n`)
  const hidden = await check(runDir, '--final')
  assert.equal(hidden.code, 1)
  assert.deepEqual(hidden.errors, ['E-WARN-HIDDEN'])
  assert.match(hidden.report.errors[0].message, /W-SEQ-CHAIN/)

  // A plan file from an older draft is rendered again, not judged.
  writeFileSync(human, '<!-- plan_hash: sha1:old -->\n# stale\n')
  assert.equal((await check(runDir, '--final')).code, 0)
  assert.ok(text(human).includes('W-SEQ-CHAIN'))
})

// ---- the library entry points

test('checkDraft and fill are pure: they return the result and write nothing', () => {
  const { runDir, draft, p } = setup()
  const ctx = loadCheckCtx(runDir)
  const before = readdirSync(runDir).sort()
  const checked = checkDraft(draft, ctx)
  assert.deepEqual(checked.errors, [])
  const filled = fill(draft, ctx)
  assert.equal(filled.plan.computed.plan_hash, `sha1:${sha1(stableStringify(draft))}`)
  assert.deepEqual(Object.keys(filled.briefs), ['WS-0', 'WS-1', 'WS-2', 'WS-3'])
  assert.deepEqual(readdirSync(runDir).sort(), before)
  assert.ok(!existsSync(p.plan))
  const broken = structuredClone(draft)
  broken.workstreams[1].owned_paths = []
  assert.equal(fill(broken, ctx).plan, null)
})

// ---- intake resolve

test('intake resolve: a readable file is a plan, and the run directory is created', async () => {
  const repo = shopRepo()
  const r = await cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md')
  assert.equal(r.code, 0, JSON.stringify(r.json))
  const runDir = join(repo.root, '.swarm', 'shop')
  assert.deepEqual(r.json, {
    kind: 'ok', target: 'plan', slug: 'shop', run_dir: runDir, plan_path: 'plans/shop.md',
    fingerprint: `sha1:${sha1(SHOP_PLAN_MD)}`, base_ref: 'main', base_sha: repo.head(),
    budget_minutes: 240, max_agents: 8, max_agents_reason: 'default (8)', out_dir: 'plans/swarm',
    existing_run: false, reusable: false, stops: [],
  })
  assert.equal(text(join(repo.root, '.swarm', '.gitignore')), '*\n')
  assert.deepEqual(json(paths(runDir).intake), {
    kind: 'plan', slug: 'shop', run_dir: runDir, project_root: repo.root, plan_path: 'plans/shop.md',
    fingerprint: `sha1:${sha1(SHOP_PLAN_MD)}`, base_ref: 'main', base_sha: repo.head(),
    budget_minutes: 240, max_agents: 8, max_agents_reason: 'default (8)', out_dir: 'plans/swarm', stops: [],
  })
  assert.equal(repo.git('status', '--porcelain'), '', 'the run directory never shows in git status')
  // --project defaults to the working directory, and an absolute target works too.
  const again = await cli('intake', 'resolve', '--target', join(repo.root, 'plans', 'shop.md'), { cwd: repo.root })
  assert.equal(again.json.target, 'plan')
  assert.equal(again.json.existing_run, true)
  assert.equal(again.json.reusable, true)
})

test('intake resolve: free text is a task, and nothing is created', async () => {
  const repo = shopRepo()
  const r = await cli('intake', 'resolve', '--project', repo.root, '--target', 'Add a wishlist to the shop with tests')
  assert.equal(r.code, 0)
  assert.equal(r.json.target, 'task')
  assert.equal(r.json.slug, null)
  assert.equal(r.json.run_dir, null)
  assert.equal(r.json.base_sha, repo.head())
  assert.ok(!existsSync(join(repo.root, '.swarm')))
  assert.equal((await cli('intake', 'resolve', '--project', repo.root)).code, 2, 'no target is bad input')
})

test('intake resolve: the fingerprint follows the file; a changed run is not reusable until --force supersedes it', async () => {
  const repo = shopRepo()
  const args = ['intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md']
  const first = await cli(...args)
  const runDir = first.json.run_dir
  writeFileSync(join(runDir, 'marker.txt'), 'from the first run\n')

  repo.write('plans/shop.md', `${SHOP_PLAN_MD}\n## 5. Wishlist\n`)
  const changed = await cli(...args)
  assert.notEqual(changed.json.fingerprint, first.json.fingerprint)
  assert.equal(changed.json.existing_run, true)
  assert.equal(changed.json.reusable, false)
  assert.equal(changed.json.intake_written, false)
  assert.equal(json(paths(runDir).intake).fingerprint, first.json.fingerprint, 'the existing run is left as it was')

  // A different budget or cap also makes the run not reusable.
  repo.write('plans/shop.md', SHOP_PLAN_MD)
  assert.equal((await cli(...args)).json.reusable, true)
  assert.equal((await cli(...args, '--budget', '2h')).json.reusable, false)
  assert.equal((await cli(...args, '--max-agents', '3')).json.reusable, false)

  repo.write('plans/shop.md', `${SHOP_PLAN_MD}\n## 5. Wishlist\n`)
  const forced = await cli(...args, '--force')
  assert.equal(forced.code, 0)
  assert.equal(forced.json.existing_run, true)
  assert.equal(forced.json.superseded_to, `${runDir}-superseded`)
  assert.equal(text(join(`${runDir}-superseded`, 'marker.txt')), 'from the first run\n')
  assert.ok(!existsSync(join(runDir, 'marker.txt')), 'the new run directory starts fresh')
  assert.equal(json(paths(runDir).intake).fingerprint, changed.json.fingerprint)
  const twice = await cli(...args, '--force')
  assert.equal(twice.json.superseded_to, `${runDir}-superseded-2`)
})

test('intake resolve: --budget parses 90m and 4h, and anything else is exit 2', async () => {
  const repo = shopRepo()
  const run = (budget) => cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md', '--force', '--budget', budget)
  assert.equal((await run('90m')).json.budget_minutes, 90)
  assert.equal((await run('4h')).json.budget_minutes, 240)
  for (const wrong of ['4x', '4', 'h', '0h', '1.5h', '-2h']) {
    const r = await run(wrong)
    assert.equal(r.code, 2, wrong)
    assert.equal(r.json.kind, 'bad_budget')
  }
  assert.equal(parseBudget('12h'), 720)
})

test('intake resolve: the agent cap is clamped to the ceiling and to CPUs - 2, and says which', async () => {
  const repo = shopRepo()
  const run = async (cpus, ...extra) => {
    const saved = process.env.SWARM_FAKE_CPUS
    process.env.SWARM_FAKE_CPUS = String(cpus)
    try { return (await cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md', '--force', ...extra)).json } finally { process.env.SWARM_FAKE_CPUS = saved }
  }
  let r = await run(64)
  assert.deepEqual([r.max_agents, r.max_agents_reason], [8, 'default (8)'])
  r = await run(64, '--max-agents', '12')
  assert.deepEqual([r.max_agents, r.max_agents_reason], [12, '--max-agents 12'])
  r = await run(64, '--max-agents', '40')
  assert.deepEqual([r.max_agents, r.max_agents_reason], [16, 'clamped to the ceiling of 16'])
  r = await run(6, '--max-agents', '12')
  assert.deepEqual([r.max_agents, r.max_agents_reason], [4, 'clamped to CPUs - 2 (6 CPUs)'])
  r = await run(2)
  assert.deepEqual([r.max_agents, r.max_agents_reason], [1, 'clamped to CPUs - 2 (2 CPUs)'])
  for (const wrong of ['0', 'many', '2.5']) assert.equal((await run(8, '--max-agents', wrong)).kind, 'bad_max_agents')
  assert.equal(agentCap(undefined).max_agents, 8)
})

test('intake resolve: a directory that is not a repository, or has no commit, is exit 2', async () => {
  const plain = mkdtempSync(join(tmpdir(), 'swarm-plain-'))
  writeFileSync(join(plain, 'plan.md'), '# plan\n')
  const r = await cli('intake', 'resolve', '--project', plain, '--target', 'plan.md')
  assert.equal(r.code, 2)
  assert.equal(r.json.kind, 'not_a_repo')
  assert.ok(!existsSync(join(plain, '.swarm')))

  const empty = makeRepo()
  writeFileSync(join(empty.root, 'plan.md'), '# plan\n')
  const e = await cli('intake', 'resolve', '--project', empty.root, '--target', 'plan.md')
  assert.equal(e.code, 2)
  assert.equal(e.json.kind, 'no_commits')
})

test('intake resolve: the slug is the kebab-cased file stem, at most 40 characters', async () => {
  assert.equal(slugOf('My Big_Plan v2'), 'my-big-plan-v2')
  assert.equal(slugOf('--Über plan--'), 'uber-plan')
  assert.equal(slugOf('a'.repeat(39) + '-bcd'), 'a'.repeat(39))
  assert.ok(slugOf('x'.repeat(80)).length === 40)
  const repo = shopRepo({ 'plans/Billing V2 (final).md': '# Billing\n' })
  const r = await cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/Billing V2 (final).md')
  assert.equal(r.json.slug, 'billing-v2-final')
  const odd = shopRepo({ 'plans/___.md': '# nameless\n' })
  assert.equal((await cli('intake', 'resolve', '--project', odd.root, '--target', 'plans/___.md')).code, 2)
})

test('intake resolve: a detached HEAD is a stop (exit 1), and intake.json is still written', async () => {
  const repo = shopRepo()
  repo.git('checkout', '-q', '--detach')
  const r = await cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md')
  assert.equal(r.code, 1)
  assert.equal(r.json.kind, 'stops')
  assert.equal(r.json.base_ref, null)
  assert.deepEqual(r.json.stops.map((s) => s.code), ['detached_head'])
  assert.ok(r.json.stops[0].detail.length > 0)
  assert.deepEqual(json(paths(r.json.run_dir).intake).stops.map((s) => s.code), ['detached_head'])
})

test('intake resolve: a shallow clone and a submodule are stops', async () => {
  const origin = shopRepo()
  origin.write('extra.txt', 'two commits make a shallow clone possible\n')
  origin.commitAll('second')
  const dir = mkdtempSync(join(tmpdir(), 'swarm-shallow-'))
  origin.git('clone', '-q', '--depth', '1', `file://${origin.root}`, join(dir, 'clone'))
  const shallow = await cli('intake', 'resolve', '--project', join(dir, 'clone'), '--target', 'plans/shop.md')
  assert.equal(shallow.code, 1)
  assert.ok(shallow.json.stops.some((s) => s.code === 'shallow_clone'))

  // A gitlink entry (mode 160000) is what a submodule is at base.
  const sub = shopRepo()
  sub.git('update-index', '--add', '--cacheinfo', `160000,${sub.head()},vendor/lib`)
  sub.git('commit', '-q', '-m', 'add a submodule')
  const r = await cli('intake', 'resolve', '--project', sub.root, '--target', 'plans/shop.md')
  assert.equal(r.code, 1)
  assert.deepEqual(r.json.stops.map((s) => s.code), ['submodules'])
  assert.match(r.json.stops[0].detail, /vendor\/lib/)
})

test('intake resolve --resume: the named run, else the most recently touched; exit 3 when there is none', async () => {
  const repo = shopRepo()
  const none = await cli('intake', 'resolve', '--project', repo.root, '--resume')
  assert.equal(none.code, 3)
  assert.equal(none.json.kind, 'no_run')

  const alpha = writeRun(repo, validDraft(repo, 'alpha'))
  const beta = writeRun(repo, validDraft(repo, 'beta'))
  writeRun(repo, validDraft(repo, 'gamma-superseded'))
  const stamp = (dir, seconds) => {
    for (const f of readdirSync(dir)) utimesSync(join(dir, f), seconds, seconds)
    utimesSync(dir, seconds, seconds)
  }
  stamp(alpha, 2_000_000_000)
  stamp(beta, 1_900_000_000)
  stamp(join(repo.root, '.swarm', 'gamma-superseded'), 2_100_000_000)

  const latest = await cli('intake', 'resolve', '--project', repo.root, '--resume')
  assert.equal(latest.code, 0)
  assert.equal(latest.json.target, 'resume')
  assert.equal(latest.json.slug, 'alpha', 'a superseded run is never resumed')
  assert.equal(latest.json.run_dir, alpha)
  assert.equal(latest.json.base_sha, repo.head())

  // Appending to a file inside a run makes it the latest.
  writeFileSync(join(beta, 'events.jsonl'), '{}\n')
  utimesSync(join(beta, 'events.jsonl'), 2_050_000_000, 2_050_000_000)
  assert.equal((await cli('intake', 'resolve', '--project', repo.root, '--resume')).json.slug, 'beta')

  const named = await cli('intake', 'resolve', '--project', repo.root, '--resume', 'alpha', '--force')
  assert.equal(named.json.slug, 'alpha')
  assert.equal((await cli('intake', 'resolve', '--project', repo.root, '--resume=beta')).json.slug, 'beta')
  assert.equal((await cli('intake', 'resolve', '--project', repo.root, '--resume', 'missing')).code, 3)
})

// ---- intake facts and seed

const FACT_FILES = {
  'package.json': '{ "name": "shop", "packageManager": "pnpm@9.1.0" }\n',
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  'db/migrations/001_init.sql': 'create table orders (id int);\n',
  'db/migrations/002_users.sql': 'create table users (id int);\n',
  'src/index.ts': "export * from './types'\nexport { order } from './orders/order'\n",
  'src/server.ts': "import http from 'node:http'\nhttp.createServer().listen(3000)\n",
  'docker-compose.yml': 'services:\n  db:\n    image: postgres\n',
  'node_modules/dep/package.json': '{}\n',
}

test('intake facts: mines a lockfile, a migrations directory and an index barrel at base', async () => {
  const repo = shopRepo(FACT_FILES)
  // Working-tree only: never mined, except the env file's NAME.
  repo.write('.env.local', 'API_TOKEN=hunter2-do-not-read\n')
  repo.write('yarn.lock', '# not committed\n')
  const resolved = await cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md')
  const runDir = resolved.json.run_dir
  const r = await cli('intake', 'facts', '--run', runDir)
  assert.equal(r.code, 0, JSON.stringify(r.json))
  assert.equal(r.json.path, paths(runDir).facts)
  assert.equal(r.json.hotspots.lockfile, 1)
  assert.equal(r.json.hotspots.migrations, 1)

  const facts = json(paths(runDir).facts)
  const find = (path) => facts.hotspot_candidates.find((c) => c.path === path)
  assert.deepEqual([find('pnpm-lock.yaml').kind, find('pnpm-lock.yaml').confidence], ['lockfile', 'high'])
  assert.deepEqual([find('package.json').kind, find('package.json').confidence], ['manifest', 'high'])
  assert.deepEqual([find('db/migrations/').kind, find('db/migrations/').confidence], ['migrations', 'high'])
  assert.match(find('db/migrations/').evidence, /2 tracked files/)
  assert.deepEqual([find('src/index.ts').kind, find('src/index.ts').confidence], ['barrel', 'low'])
  assert.match(find('src/index.ts').evidence, /2 matching lines/)
  assert.deepEqual([find('src/routes/index.ts').kind, find('src/routes/index.ts').confidence], ['registry', 'low'])
  assert.equal(find('yarn.lock'), undefined, 'an uncommitted file is not at base')
  assert.equal(find('node_modules/dep/package.json'), undefined, 'vendored trees are skipped')
  assert.equal(find('db/migrations/001_init.sql'), undefined, 'a migration directory is one candidate')
  for (const c of facts.hotspot_candidates) assert.ok(c.evidence.length > 0 && ['high', 'low'].includes(c.confidence))

  assert.equal(facts.package_manager, 'pnpm')
  assert.deepEqual(facts.env_files, ['.env.local'])
  assert.ok(!text(paths(runDir).facts).includes('hunter2'), 'env file contents are never read')
  assert.deepEqual(facts.ports, [{ port: 3000, at: 'src/server.ts:2' }])
  assert.equal(facts.compose_services, true)
  assert.equal(facts.cpus, 16)
  assert.equal(facts.base_sha, repo.head())

  assert.equal((await cli('intake', 'facts')).code, 2, 'facts needs --run')
  assert.equal((await cli('intake', 'facts', '--run', join(repo.root, '.swarm', 'nope'))).code, 3)
})

test('intake facts: a bare repository has no candidates, no package manager and no compose file', () => {
  const repo = makeRepo({ 'README.md': '# x\n', 'src/index.ts': 'export const one = 1\n' })
  const facts = mineFacts(repo.root, repo.head())
  assert.deepEqual(facts.hotspot_candidates, [], 'an index file that re-exports nothing is not a barrel')
  assert.equal(facts.package_manager, 'none')
  assert.equal(facts.compose_services, false)
  assert.deepEqual(facts.ports, [])
})

test('the mined facts feed the checker: an owned manifest must be declared a hotspot', async () => {
  const repo = shopRepo(FACT_FILES)
  const draft = validDraft(repo)
  ws(draft, 'WS-0').owned_paths.push({ path: 'package.json', type: 'file', state: 'existing' })
  const runDir = writeRun(repo, draft)
  assert.equal((await cli('intake', 'facts', '--run', runDir)).code, 0)
  const r = await check(runDir)
  assert.deepEqual(r.errors, ['E-HOTSPOT-UNDECLARED'])
  assert.match(r.report.errors[0].message, /package\.json \(manifest\)/)
})

test('intake seed: run is filled from the intake, every planner field is present and empty', async () => {
  const repo = shopRepo()
  const resolved = await cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md')
  const runDir = resolved.json.run_dir
  const r = await cli('intake', 'seed', '--run', runDir)
  assert.equal(r.code, 0)
  assert.equal(r.json.path, paths(runDir).draft)
  const seeded = json(paths(runDir).draft)
  const example = validDraft(repo)
  assert.deepEqual(seeded.run, example.run, 'the seeded run block is the contract\'s')
  assert.deepEqual(Object.keys(seeded), Object.keys(example), 'same fields, in the order the planner reads them')
  assert.equal(seeded.schema_version, 1)
  for (const key of ['source_tasks', 'guardrails', 'hard_gates', 'contracts', 'hotspots', 'workstreams', 'stop_and_ask', 'definition_of_done', 'open_questions']) {
    assert.deepEqual(seeded[key], [], key)
  }
  assert.deepEqual(Object.keys(seeded.environment), Object.keys(example.environment))
  assert.deepEqual(Object.keys(seeded.gates), Object.keys(example.gates))
  assert.ok(!('computed' in seeded))

  // An empty draft is not a plan yet, and the checker says so instead of crashing.
  const empty = await check(runDir)
  assert.equal(empty.code, 1)
  assert.deepEqual([...new Set(empty.errors)], ['E-SCHEMA'])

  // Seeding again is safe until a planner has written workstreams.
  assert.equal((await cli('intake', 'seed', '--run', runDir)).code, 0)
  writeFileSync(paths(runDir).draft, stableStringify(example))
  const refused = await cli('intake', 'seed', '--run', runDir)
  assert.equal(refused.code, 3)
  assert.equal(refused.json.kind, 'draft_exists')
  assert.equal(json(paths(runDir).draft).workstreams.length, 4, 'the planner\'s draft is untouched')
  assert.equal((await cli('intake', 'seed', '--force', '--run', runDir)).code, 0)
  assert.deepEqual(json(paths(runDir).draft).workstreams, [])
})

test('the planning commands chain: resolve, facts, seed, a planner\'s draft, check --fill', async () => {
  const repo = shopRepo()
  const runDir = (await cli('intake', 'resolve', '--project', repo.root, '--target', 'plans/shop.md')).json.run_dir
  await cli('intake', 'facts', '--run', runDir)
  await cli('intake', 'seed', '--run', runDir)
  const seeded = json(paths(runDir).draft)
  const { run, ...planner } = validDraft(repo)
  writeFileSync(paths(runDir).draft, JSON.stringify({ ...seeded, ...planner }))
  const r = await check(runDir, '--fill')
  assert.equal(r.code, 0, JSON.stringify(r.report))
  assert.ok(!r.warnings.includes('W-HOTSPOT-CANDIDATE'), 'the mined registry is the declared hotspot')
})

// ---- approve, calibrate, planner-pin

test('approve binds the approval to the plan hash and refuses a plan that is missing or stale', async () => {
  const { runDir, draft, p } = setup()
  const early = await cli('approve', '--k', '2', '--run', runDir)
  assert.equal(early.code, 3)
  assert.equal(early.json.kind, 'no_plan')

  await check(runDir, '--fill')
  const hash = json(p.plan).computed.plan_hash
  const answers = join(runDir, 'answers.json')
  writeFileSync(answers, JSON.stringify({ over_budget: 'run' }))
  const saved = process.env.SWARM_FAKE_NOW_MS
  process.env.SWARM_FAKE_NOW_MS = '1700000000000'
  let r
  try { r = await cli('approve', '--k', '2', '--answers', answers, '--run', runDir) } finally {
    if (saved === undefined) delete process.env.SWARM_FAKE_NOW_MS
    else process.env.SWARM_FAKE_NOW_MS = saved
  }
  assert.equal(r.code, 0, JSON.stringify(r.json))
  assert.deepEqual(r.json, { kind: 'ok', plan_hash: hash, k: 2, waive_baseline: [] })
  assert.deepEqual(json(p.approval), { plan_hash: hash, k: 2, approved_ms: 1700000000000, answers: { over_budget: 'run' } })

  for (const wrong of ['0', 'two', '99']) assert.equal((await cli('approve', '--k', wrong, '--run', runDir)).code, 2, wrong)
  assert.equal((await cli('approve', '--run', runDir)).code, 2)

  // The draft moved on after the fill: the plan on disk is no longer what would be approved.
  ws(draft, 'WS-1').goal = 'Order totals include tax.'
  writeFileSync(p.draft, stableStringify(draft))
  const stale = await cli('approve', '--k', '2', '--run', runDir)
  assert.equal(stale.code, 3)
  assert.equal(stale.json.kind, 'stale_plan')
  assert.equal(json(p.approval).plan_hash, hash, 'a refused approval changes nothing')
})

test('calibrate: a size with fewer than 5 samples keeps its default; 5 or more are measured', async () => {
  const repo = shopRepo()
  const home = join(repo.root, '.swarm')
  const runDir = writeRun(repo, validDraft(repo))
  const defaults = json(join(SKILL, 'assets', 'calibration.default.json'))
  const line = (size, build, validate) => JSON.stringify({ slug: 'old', ws: 'WS-1', size, build_minutes: build, validate_minutes: validate })

  writeFileSync(join(home, 'history.jsonl'), `${[10, 11, 12, 13].map((b) => line('S', b, 3)).join('\n')}\n`)
  let r = await cli('calibrate', '--project', repo.root)
  assert.equal(r.code, 0)
  assert.equal(r.json.path, join(home, 'calibration.json'))
  assert.deepEqual(r.json.n, { S: 4, M: 0, L: 0 })
  let cal = json(r.json.path)
  assert.deepEqual(cal.build_minutes, defaults.build_minutes)
  assert.deepEqual(cal.validate_minutes, defaults.validate_minutes)
  assert.deepEqual(cal._provenance, { ...defaults._provenance, n: { S: 4, M: 0, L: 0 } })

  writeFileSync(join(home, 'history.jsonl'), [
    ...[5, 6, 7, 8, 9, 30].map((b) => line('S', b, 2)),
    ...[40, 41].map((b) => line('M', b, 9)),
    'not json', JSON.stringify({ size: 'XL', build_minutes: 1 }), JSON.stringify({ size: 'S' }), '',
  ].join('\n'))
  r = await cli('calibrate', '--project', repo.root)
  assert.deepEqual(r.json.n, { S: 6, M: 2, L: 0 })
  assert.equal(r.json.skipped, 3)
  cal = json(r.json.path)
  assert.deepEqual(cal.build_minutes.S, { p50: 7.5, p90: 30 })
  assert.equal(cal.validate_minutes.S, 2)
  assert.deepEqual(cal.build_minutes.M, defaults.build_minutes.M, 'two samples are not a measurement')
  assert.deepEqual(cal.build_minutes.L, defaults.build_minutes.L)
  assert.equal(cal._provenance.source, 'measured')
  assert.equal(cal._provenance.label, 'calibrated on n = 6 (S); M, L uncalibrated')
  assert.equal(cal.setup_minutes, defaults.setup_minutes)

  // A measured build time includes the retries, and the estimate multiplies by the attempt factor
  // of the risk. Each sample is divided by its own risk's factor, so retries are counted once.
  const other = shopRepo()
  writeRun(other, validDraft(other))
  writeFileSync(join(other.root, '.swarm', 'history.jsonl'), [160, 160, 160, 160, 160]
    .map((b) => JSON.stringify({ size: 'L', risk: 'high', build_minutes: b, validate_minutes: 12 })).join('\n'))
  const normalized = json((await cli('calibrate', '--project', other.root)).json.path)
  assert.deepEqual(normalized.build_minutes.L, { p50: 100, p90: 100 }) // 160 / 1.6

  // The next fill uses the measured sizes and says so on the plan.
  const filled = await check(runDir, '--fill')
  assert.equal(filled.code, 0)
  const c = json(paths(runDir).plan).computed
  assert.deepEqual(c.calibration, { source: 'measured', label: 'calibrated on n = 6 (S); M, L uncalibrated', n: { S: 6, M: 2, L: 0 } })
  assert.equal(c.estimates['WS-1'].p50, 13.3) // setup 2 + 7.5 x 1.1 + gate 1 + validate 2
  await cli('plan', 'render', 'plan', '--run', runDir)
  assert.match(text(join(repo.root, 'plans', 'swarm', 'shop-tasking-plan.md')), /min \(calibrated on n = 6 \(S\); M, L uncalibrated\)/)
})

test('calibrate: no history at all writes the defaults, labelled as unmeasured', async () => {
  const repo = shopRepo()
  const r = await cli('calibrate', { cwd: repo.root })
  assert.equal(r.code, 0)
  assert.deepEqual(r.json.n, { S: 0, M: 0, L: 0 })
  assert.equal(json(r.json.path)._provenance.label, 'uncalibrated estimate')
})

test('planner-pin parses model and effort from the agent file frontmatter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-pin-'))
  const file = join(dir, 'swarm-planner.md')
  writeFileSync(file, '---\nname: swarm-planner\ndescription: >-\n  Plans. model: not-this-one\ntools: Read, Grep\nmodel: fable\neffort: "high"  # pinned\n---\n\nmodel: body-text\n')
  const r = await cli('planner-pin', '--agent-file', file)
  assert.equal(r.code, 0)
  assert.deepEqual(r.json, { kind: 'ok', model: 'fable', effort: 'high', agent_file: file })

  const missing = await cli('planner-pin', '--agent-file', join(dir, 'nope.md'))
  assert.equal(missing.code, 3)
  assert.equal(missing.json.kind, 'no_agent_file')

  assert.deepEqual(parsePin('---\nname: x\n---\nbody'), { model: null, effort: null })
  assert.deepEqual(parsePin('no frontmatter'), { model: null, effort: null })
  // With no flag the file is the plugin's own agents/swarm-planner.md, found from the script.
  const own = await cli('planner-pin')
  assert.ok(own.json.agent_file.endsWith(join('agents', 'swarm-planner.md')))
})
