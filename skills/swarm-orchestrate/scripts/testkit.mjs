// Shared test fixtures for the swarm.mjs suites. Not shipped behaviour: imported only by *.test.mjs.
//
// The fixture plan below is the tasking-plan contract by example. `validDraft` is what a planner
// writes (it must pass `plan check`); `filledPlan` adds the `computed` block the script writes
// (the execution suites start from it, so they do not depend on the plan checker).
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { names } from './lib/git.mjs'
import { sha1, stableStringify } from './lib/util.mjs'
import { run } from './swarm.mjs'

// Tests never read the developer's git config and never prompt.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'swarm-test', GIT_AUTHOR_EMAIL: 'swarm-test@example.invalid',
  GIT_COMMITTER_NAME: 'swarm-test', GIT_COMMITTER_EMAIL: 'swarm-test@example.invalid',
})

export const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
export const SWARM = join(SCRIPTS_DIR, 'swarm.mjs')

// makeRepo(files) -> a throwaway git repository on branch `main` with one commit.
export function makeRepo(files = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-')))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).replace(/\n+$/, '')
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  const read = (path) => readFileSync(join(root, path), 'utf8')
  git('init', '-q', '-b', 'main')
  for (const [path, body] of Object.entries(files)) write(path, body)
  if (Object.keys(files).length) {
    git('add', '-A')
    git('commit', '-q', '-m', 'init')
  }
  const commitAll = (msg) => { git('add', '-A'); git('commit', '-q', '-m', msg); return git('rev-parse', 'HEAD') }
  const head = () => git('rev-parse', 'HEAD')
  return { root, git, write, read, commitAll, head }
}

export const SHOP_PLAN_MD = `# Shop plan

## 1. Shared types

Add the Order and User types to src/types.ts.

## 2. Orders

Implement order totals in src/orders.

## 3. Users

Implement user lookup in src/users.

## 4. Routes

Register the order and user routes in src/routes/index.ts.
`

// The gate is one fast, deterministic command: red when any source file says BROKEN.
export const GATE_SH = `#!/bin/sh
[ -f src/types.ts ] || { echo "gate: src/types.ts is missing"; exit 1; }
if grep -rn "BROKEN" src; then echo "gate: BROKEN marker found"; exit 1; fi
echo "gate ok"
`

export const SHOP_FILES = {
  'README.md': '# shop\n',
  'gate.sh': GATE_SH,
  'plans/shop.md': SHOP_PLAN_MD,
  'src/types.ts': 'export type Id = string\n',
  'src/routes/index.ts': 'export const routes = []\n',
  'src/orders/order.ts': 'export const order = 1\n',
  'src/users/user.ts': 'export const user = 1\n',
}

export function shopRepo(extraFiles = {}) {
  return makeRepo({ ...SHOP_FILES, ...extraFiles })
}

const DONE = [{ check: '`sh gate.sh` exits 0', gate: 'G-check' }]

function ws(id, fields) {
  return {
    id, title: `Workstream ${id}`, goal: `Deliver ${id}.`, kind: 'feature', tasks: [],
    owned_paths: [], read_first: [], consumes: [], provides: [], depends_on: [],
    gates: [], done_when: DONE, hard_gates: [], exclusive: [],
    size: 'S', risk: 'low', risk_notes: '', notes: '', tier_override: null, inferred: [],
    ...fields,
  }
}

// What a planner writes for the shop repo: four workstreams, one contract, one hotspot.
//   WS-0 (contract) -> WS-1, WS-2 (features, in parallel) -> WS-3 (integration)
export function validDraft(repo, slug = 'shop') {
  return {
    schema_version: 1,
    run: {
      slug,
      source: { kind: 'plan', path: 'plans/shop.md', fingerprint: `sha1:${sha1(SHOP_PLAN_MD)}` },
      base_ref: 'main',
      base_sha: repo.head(),
      integration_branch: names.integrationBranch(slug),
      budget_minutes: 240,
      max_agents: 8,
      limits: {
        build_attempts: 3, integrate_rounds: 2, max_failures: 3, batch: 6,
        checks_per_ws: 12, gate_timeout_seconds: 540,
        gates_at_once: 0, check_reruns: 1,
      },
    },
    verdict: 'swarm',
    verdict_reason: 'Two features share one contract and no files.',
    mission: 'Add order totals and user lookup behind shared types, then register both routes.',
    source_tasks: [
      { id: 'T1', section: '1', quote: 'Add the Order and User types to src/types.ts.', disposition: 'covered', why: null },
      { id: 'T2', section: '2', quote: 'Implement order totals in src/orders.', disposition: 'covered', why: null },
      { id: 'T3', section: '3', quote: 'Implement user lookup in src/users.', disposition: 'covered', why: null },
      { id: 'T4', section: '4', quote: 'Register the order and user routes in src/routes/index.ts.', disposition: 'covered', why: null },
    ],
    environment: {
      package_manager: 'none',
      setup: [],
      deps_dirs: [],
      env_files: [],
      exclusive_resources: [],
      ports: { strategy: 'none' },
      env_overrides: {},
    },
    gates: {
      catalog: [{ id: 'G-check', cmd: 'sh gate.sh', source: 'gate.sh' }],
      per_worktree: ['G-check'],
      post_merge_fast: ['G-check'],
      final_full: ['G-check'],
    },
    integration: { regenerate: [] },
    guardrails: ['Never write the word BROKEN into a source file.'],
    hard_gates: [],
    contracts: [
      { id: 'C-1', title: 'Order and User types', artifact: { path: 'src/types.ts', symbols: ['Order', 'User'] } },
    ],
    hotspots: [
      {
        id: 'HS-1', path: 'src/routes/index.ts', kind: 'registry', strategy: 'single_owner',
        owner: 'WS-3', writers: [], evidence: 'every feature registers a route here', origin: 'mined',
      },
    ],
    workstreams: [
      ws('WS-0', {
        title: 'Shared types', goal: 'Order and User types exist in src/types.ts.', kind: 'contract',
        tasks: ['T1'], provides: ['C-1'],
        owned_paths: [{ path: 'src/types.ts', type: 'file', state: 'existing' }],
      }),
      ws('WS-1', {
        title: 'Order totals', goal: 'Order totals are computed in src/orders.', tasks: ['T2'],
        consumes: ['C-1'],
        owned_paths: [{ path: 'src/orders/', type: 'dir', state: 'existing' }],
        read_first: [{ path: 'src/types.ts', lines: '1-1', why: 'C-1' }],
      }),
      ws('WS-2', {
        title: 'User lookup', goal: 'User lookup works in src/users.', tasks: ['T3'],
        consumes: ['C-1'],
        owned_paths: [{ path: 'src/users/', type: 'dir', state: 'existing' }],
        read_first: [{ path: 'src/types.ts', lines: '1-1', why: 'C-1' }],
      }),
      ws('WS-3', {
        title: 'Register routes', goal: 'Both routes are registered.', kind: 'integration',
        tasks: ['T4'],
        depends_on: [
          { on: 'WS-1', why: 'registers the order route WS-1 exports' },
          { on: 'WS-2', why: 'registers the user route WS-2 exports' },
        ],
        owned_paths: [{ path: 'src/routes/index.ts', type: 'file', state: 'existing' }],
      }),
    ],
    stop_and_ask: [],
    definition_of_done: [{ check: '`sh gate.sh` exits 0 on the integration branch', gate: 'G-check' }],
    open_questions: [],
  }
}

// The same plan after `plan check --fill`: a hand-written `computed` block with only the fields
// the execution commands read. Its values are fixed, so execution tests do not depend on the
// plan checker or the simulator.
export function filledPlan(repo, slug = 'shop') {
  const tier = { build: { model: 'sonnet', effort: 'medium' }, validate: { model: 'opus', effort: 'high' }, rule: 'test' }
  return {
    ...validDraft(repo, slug),
    computed: {
      plan_hash: 'sha1:test-plan-hash',
      deps_effective: { 'WS-0': [], 'WS-1': ['WS-0'], 'WS-2': ['WS-0'], 'WS-3': ['WS-1', 'WS-2'] },
      levels: [['WS-0'], ['WS-1', 'WS-2'], ['WS-3']],
      priority: ['WS-0', 'WS-1', 'WS-2', 'WS-3'],
      contract_consumers: { 'C-1': ['WS-1', 'WS-2'] },
      tiers: { 'WS-0': tier, 'WS-1': tier, 'WS-2': tier, 'WS-3': tier },
      estimates: {
        'WS-0': { p50: 20, p90: 40, overhead: 6 }, 'WS-1': { p50: 20, p90: 40, overhead: 6 },
        'WS-2': { p50: 20, p90: 40, overhead: 6 }, 'WS-3': { p50: 20, p90: 40, overhead: 6 },
      },
      briefs: {},
      baseline: { 'G-check': { exit: 0, seconds: 1 } },
      critical_path: { workstreams: ['WS-0', 'WS-1', 'WS-3'], p50: 60, p90: 120 },
      schedule: {
        table: [], chosen_k: 2, rule: 'smallest k within 5% of best',
        sequential_p50: 80, lower_bound_p50: 60, fits_budget: true,
        bottleneck: { kind: 'critical_path', detail: 'WS-0' }, timeline: [],
      },
      calibration: { source: 'defaults', label: 'uncalibrated estimate', n: {} },
      warnings: [],
    },
  }
}

// Create `.swarm/<slug>/` in the repo with the given plan, as the planning phases would leave it.
export function writeRun(repo, plan) {
  const slug = plan.run.slug
  const runDir = join(repo.root, '.swarm', slug)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(repo.root, '.swarm', '.gitignore'), '*\n')
  writeFileSync(join(runDir, 'intake.json'), stableStringify({
    kind: 'plan', slug, run_dir: runDir, project_root: repo.root,
    plan_path: plan.run.source.path, fingerprint: plan.run.source.fingerprint,
    base_ref: plan.run.base_ref, base_sha: plan.run.base_sha,
    budget_minutes: plan.run.budget_minutes, max_agents: plan.run.max_agents,
    max_agents_reason: 'test', out_dir: 'plans/swarm',
  }))
  const file = plan.computed ? 'tasking-plan.json' : 'tasking-plan.draft.json'
  writeFileSync(join(runDir, file), stableStringify(plan))
  return runDir
}

// cli('plan', 'check', '--run', dir) -> {code, json}. In-process, so a suite stays fast.
export async function cli(...args) {
  const opts = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null && !Array.isArray(args[args.length - 1])
    ? args.pop() : {}
  return run(args.map(String), opts)
}

// cliSpawn([...args], {cwd}) -> Promise<{code, json, stderr}>. A real process, for the tests that
// need several commands running at the same moment.
export function cliSpawn(args, opts = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [SWARM, ...args.map(String)], { cwd: opts.cwd, env: process.env })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => {
      let json = null
      try { json = JSON.parse(out) } catch { /* left null: the test asserts on it */ }
      resolvePromise({ code, json, stderr: err, stdout: out })
    })
  })
}
