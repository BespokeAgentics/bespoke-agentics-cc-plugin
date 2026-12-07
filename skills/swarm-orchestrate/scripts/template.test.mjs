// Run: node --test skills/swarm-orchestrate/scripts/template.test.mjs
//
// Drives assets/workflow-templates/swarm-dag.mjs the way the Workflow runtime does: as the body of
// an async function, with no clock, no randomness and no Node API. Agents are faked on a virtual
// clock, so every test is exact and takes no real time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { priorities, simulate } from './lib/schedule.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(HERE, '..', 'assets', 'workflow-templates', 'swarm-dag.mjs'), 'utf8')
const VECTORS = JSON.parse(readFileSync(join(HERE, '..', 'evals', 'fixtures', 'schedule-vectors.json'), 'utf8'))
const CLI = 'node /abs/skills/swarm-orchestrate/scripts/swarm.mjs --run /abs/project/.swarm/demo'

// ---- The sandbox ------------------------------------------------------------------------------

// Everything a Workflow script may rely on. Any other global is deleted from the context.
const ALLOWED = [
  'Promise', 'JSON', 'Map', 'Set', 'Array', 'Object', 'String', 'Number', 'Boolean', 'Error', 'Symbol',
  'Infinity', 'NaN', 'isFinite', 'parseInt', 'parseFloat', 'Math', 'Date', 'undefined', 'globalThis',
]
// Names a script written for Node would reach for. Reading one is recorded, then throws.
const TRAPPED = [
  'process', 'require', 'module', 'exports', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask',
  'fetch', 'console', 'performance', 'Buffer', 'crypto',
]

function sandbox() {
  const touched = []
  const context = vm.createContext({ __touch: (what) => { touched.push(what) } })
  vm.runInContext(`(() => {
    const touch = globalThis.__touch
    delete globalThis.__touch
    const allowed = new Set(${JSON.stringify(ALLOWED)})
    for (const name of Object.getOwnPropertyNames(globalThis)) {
      if (!allowed.has(name)) delete globalThis[name]
    }
    const refuse = (what) => { touch(what); throw new Error(what + ' is not available in a Workflow script') }
    const RealMath = Math
    const math = {}
    for (const name of Object.getOwnPropertyNames(RealMath)) math[name] = RealMath[name]
    math.random = () => refuse('Math.random')
    globalThis.Math = math
    const RealDate = Date
    function PoisonedDate(...a) {
      if (!new.target) refuse('Date()')
      if (a.length === 0) refuse('new Date()')
      return new RealDate(...a)
    }
    PoisonedDate.now = () => refuse('Date.now')
    PoisonedDate.parse = RealDate.parse
    PoisonedDate.UTC = RealDate.UTC
    globalThis.Date = PoisonedDate
    for (const name of ${JSON.stringify(TRAPPED)}) {
      Object.defineProperty(globalThis, name, {
        get() { touch(name); throw new ReferenceError(name + ' is not defined') },
      })
    }
  })()`, context)
  return { context, touched }
}

// The template text as the runtime sees it: the body of an async function.
function compile(context, source = SOURCE) {
  const body = source.replace('export const meta =', 'const meta =')
  return vm.runInContext(
    `(async function (agent, parallel, pipeline, phase, log, args, budget) {\n${body}\n})`,
    context,
    { filename: 'swarm-dag.mjs' },
  )
}

// ---- The fake agent on a virtual clock --------------------------------------------------------

function classify(label) {
  const retry = / retry$/.test(label)
  const base = label.replace(/ retry$/, '')
  if (base === 'canary') return { kind: 'canary', retry }
  let m = /^(build|validate):(\S+) a(\d+)$/.exec(base)
  if (m) return { kind: m[1], id: m[2], attempt: Number(m[3]), retry }
  m = /^integrate:(.+)$/.exec(base)
  if (m) return { kind: 'integrate', ids: m[1].split(','), retry }
  throw new Error(`unexpected agent label: ${label}`)
}

const DEFAULT_MINUTES = { canary: 0, build: 4, validate: 1, integrate: 1 }
function defaultResult(call) {
  if (call.kind === 'canary') return { exit_code: 0, kind: 'ok' }
  if (call.kind === 'build') return { status: 'done', summary: 'built', sha: `sha-${call.id}-${call.attempt}` }
  if (call.kind === 'validate') return { pass: true, sha: `sha-${call.id}-${call.attempt}`, findings: [] }
  return { exit_code: 0, kind: 'ok', merged: call.ids, rejected: [], integration_sha: 'int-sha' }
}

// run(args, script) -> { out, calls, logs, touched, now }
// `script` maps a call kind to (call, nth, calls) => { result?, minutes?, throws? } | undefined.
// `nth` counts earlier calls of that kind (for the same workstream, for build and validate).
// Anything the script leaves out falls back to a passing default.
async function run(args, script = {}, { budget, log } = {}) {
  const { context, touched } = sandbox()
  const workflow = compile(context)
  const calls = []
  const pending = []
  const logs = []
  let now = 0
  const agent = (prompt, opts = {}) => {
    const call = classify(String(opts.label))
    const nth = calls.filter((c) => c.kind === call.kind && c.id === call.id).length
    const reply = (script[call.kind] ? script[call.kind](call, nth, calls) : undefined) ?? {}
    if (reply.throws) throw reply.throws
    const result = 'result' in reply ? reply.result : defaultResult(call)
    const minutes = reply.minutes ?? DEFAULT_MINUTES[call.kind]
    const rec = { ...call, label: opts.label, prompt, opts, start: now, end: now + minutes, seq: calls.length, result }
    calls.push(rec)
    return new Promise((resolve) => { pending.push({ rec, resolve }) })
  }
  const unused = (name) => () => { throw new Error(`${name}() is not part of the scheduler`) }
  let settled = false
  let value
  let error
  workflow(agent, unused('parallel'), unused('pipeline'), () => {}, log ?? ((m) => { logs.push(String(m)) }), args, budget)
    .then((v) => { settled = true; value = v }, (e) => { settled = true; error = e })
  for (;;) {
    await new Promise((resolve) => { setImmediate(resolve) }) // let every microtask settle
    if (settled) break
    if (pending.length === 0) throw new Error('deadlock: the workflow is waiting and no agent call is pending')
    pending.sort((a, b) => a.rec.end - b.rec.end || a.rec.seq - b.rec.seq)
    const next = pending.shift()
    now = next.rec.end
    next.resolve(next.rec.result)
  }
  if (error) throw error
  // Objects made inside the vm context have another realm's prototypes: copy them into this one.
  return { out: JSON.parse(JSON.stringify(value)), calls, logs, touched, now }
}

function ws(id, extra = {}) {
  return {
    id, deps: [], exclusive: [], priority: 0,
    build: { model: 'sonnet', effort: 'medium' }, validate: { model: 'opus', effort: 'high' },
    brief: `/run/briefs/${id}.md`, validateBrief: `/run/briefs/${id}.validate.md`,
    ...extra,
  }
}
function makeArgs(workstreams, { limits, ...extra } = {}) {
  return {
    cli: CLI, slug: 'demo', concurrency: 2, done: [],
    limits: { build: 3, integrate: 2, maxFailures: 3, batch: 6, ...limits },
    courier: { model: 'haiku', effort: 'low', timeoutMs: 590000 },
    workstreams,
    ...extra,
  }
}

const builds = (calls, id) => calls.filter((c) => c.kind === 'build' && (id === undefined || c.id === id))
const validates = (calls, id) => calls.filter((c) => c.kind === 'validate' && (id === undefined || c.id === id))
const integrates = (calls) => calls.filter((c) => c.kind === 'integrate')
const byId = (out) => Object.fromEntries(out.results.map((r) => [r.id, r]))
const reject = (call, kind, detail_path) => ({
  result: { exit_code: 1, kind: 'rejected', merged: [], rejected: call.ids.map((id) => ({ id, kind, detail_path })) },
})
// How many workstreams hold a slot at time t: one with a build or validate call running.
function inSlotAt(calls, t) {
  const ids = calls.filter((c) => (c.kind === 'build' || c.kind === 'validate') && c.start <= t && t < c.end).map((c) => c.id)
  return new Set(ids).size
}
// The time one workstream spent in slots: from its first build start to its last validate end.
function span(calls, id) {
  const mine = calls.filter((c) => (c.kind === 'build' || c.kind === 'validate') && c.id === id)
  return { start: Math.min(...mine.map((c) => c.start)), end: Math.max(...mine.map((c) => c.end)) }
}

// ---- The script's form ------------------------------------------------------------------------

function metaText() {
  const open = SOURCE.indexOf('{', SOURCE.indexOf('export const meta = '))
  let depth = 0
  for (let i = open; i < SOURCE.length; i++) {
    if (SOURCE[i] === '{') depth++
    if (SOURCE[i] === '}' && --depth === 0) return SOURCE.slice(open, i + 1)
  }
  throw new Error('meta has no closing brace')
}

test('the script begins with `export const meta`, after comments only', () => {
  const firstCode = SOURCE.split('\n').find((line) => line.trim() !== '' && !line.trim().startsWith('//'))
  assert.equal(firstCode, 'export const meta = {')
})

test('meta is a pure literal with a name, a description and phase titles', () => {
  const text = metaText()
  for (const forbidden of ['`', '${', '(', '...', '+']) {
    assert.ok(!text.includes(forbidden), `meta contains ${forbidden}`)
  }
  // A pure literal survives a mechanical rewrite into JSON: quote the keys, swap the quotes,
  // drop the trailing commas. A variable, a call or a spread would not parse.
  const asJson = text
    .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')
    .replace(/'/g, '"')
    .replace(/,(\s*[}\]])/g, '$1')
  const meta = JSON.parse(asJson)
  // Evaluated alone, in a context with no globals to borrow from, it gives the same value.
  const alone = vm.runInContext(`JSON.stringify(${text})`, sandbox().context)
  assert.deepEqual(JSON.parse(alone), meta)
  assert.equal(meta.name, 'swarm-dag')
  assert.ok(meta.description.length > 0)
  assert.deepEqual(meta.phases.map((p) => p.title), ['canary', 'build', 'validate', 'integrate'])
})

test('the sandbox really is poisoned: clock, randomness and Node globals throw and are recorded', async () => {
  for (const [code, name] of [
    ['Date.now()', 'Date.now'], ['new Date()', 'new Date()'], ['Math.random()', 'Math.random'],
    ['process.cwd()', 'process'], ['setTimeout(() => {}, 0)', 'setTimeout'], ['require("node:fs")', 'require'],
  ]) {
    const { context, touched } = sandbox()
    await assert.rejects(compile(context, `return ${code}`)(), undefined, code)
    // Which trap fired, not how often. One read of a throwing accessor on a vm context's global
    // runs the accessor once on Node 26, twice on Node 20 and three times on Node 22 (measured:
    // the vm module's lookup retries after the throw). An accessor that returns runs once on all.
    assert.deepEqual([...new Set(touched)], [name], code)
  }
  const { context } = sandbox()
  const left = vm.runInContext('Object.getOwnPropertyNames(globalThis)', context)
  assert.deepEqual([...left].filter((n) => !ALLOWED.includes(n) && !TRAPPED.includes(n)), [])
  assert.equal(await compile(context, 'return Math.max(1, 2) + new Date(5).getTime()')(), 7)
})

// One run that goes through every branch: failures, a dead agent, rejections, a deferral, a
// blocked dependent and a parked workstream.
async function eventfulRun() {
  const args = makeArgs([
    ws('WS-1', { priority: 60 }),
    ws('WS-2', { priority: 50, deps: ['WS-1'], exclusive: ['db'] }),
    ws('WS-3', { priority: 40, exclusive: ['db'] }),
    ws('WS-4', { priority: 30 }),
    ws('WS-5', { priority: 20, deps: ['WS-4'] }),
    ws('WS-6', { priority: 10 }),
  ], { concurrency: 2, limits: { build: 2, maxFailures: 4 } })
  return run(args, {
    build: (call, nth) => {
      if (call.id === 'WS-3' && nth === 0) return { result: null, minutes: 2.5 }
      if (call.id === 'WS-6') return { result: { status: 'needs_input', summary: 'unclear', questions: ['Which region?'] }, minutes: 1.5 }
      return { minutes: 3 + Number(call.id.slice(3)) * 0.7 }
    },
    validate: (call) => {
      if (call.id === 'WS-4') return { result: { pass: false, sha: 'x', findings: ['major | a.ts:3 | wrong | log'] }, minutes: 0.9 }
      return { minutes: 1.1 }
    },
    integrate: (call, nth) => {
      if (nth === 0) return { ...reject(call, 'conflict', '/run/ws/integrate-1.json'), minutes: 1.3 }
      if (nth === 1) return { ...reject(call, 'deferred'), minutes: 1.3 }
      return { minutes: 1.3 }
    },
  })
}

test('a full run touches no clock, no randomness and no Node API', async () => {
  const { out, touched, calls } = await eventfulRun()
  assert.deepEqual(touched, [])
  assert.equal(byId(out)['WS-1'].status, 'merged')
  assert.equal(byId(out)['WS-4'].status, 'failed')
  assert.equal(byId(out)['WS-5'].status, 'blocked')
  assert.equal(byId(out)['WS-6'].status, 'parked')
  assert.ok(calls.some((c) => c.kind === 'canary') && integrates(calls).length > 0)
})

test('every phase an agent is given is declared in meta.phases', async () => {
  const titles = JSON.parse(vm.runInContext(`JSON.stringify(${metaText()})`, sandbox().context)).phases.map((p) => p.title)
  const { calls } = await eventfulRun()
  const used = new Set(calls.map((c) => c.opts.phase))
  assert.deepEqual([...used].sort(), [...titles].sort())
  for (const c of calls) assert.equal(c.opts.phase, c.kind)
})

// ---- Prompts and options ----------------------------------------------------------------------

test('prompts name the brief file and the attempt, and carry nothing else on a first attempt', async () => {
  const { calls } = await run(makeArgs([ws('WS-1')]))
  assert.equal(
    builds(calls)[0].prompt,
    'You are the builder for workstream WS-1 of swarm run demo. Your brief is the file /run/briefs/WS-1.md. ' +
      'Read it in full and follow it exactly. Attempt 1 of 3.',
  )
  assert.equal(builds(calls)[0].label, 'build:WS-1 a1')
  assert.ok(validates(calls)[0].prompt.includes('Your brief is the file /run/briefs/WS-1.validate.md. Read it in full and follow it exactly.'))
  assert.equal(validates(calls)[0].label, 'validate:WS-1 a1')
  // The schema arrays were made in the vm context: copy them before comparing.
  assert.deepEqual([...builds(calls)[0].opts.schema.required], ['status', 'summary'])
  assert.deepEqual([...validates(calls)[0].opts.schema.required], ['pass', 'sha', 'findings'])
})

test('a courier is told to run one command once and copy its JSON back', async () => {
  const { calls } = await run(makeArgs([ws('WS-1')]))
  const canary = calls.find((c) => c.kind === 'canary')
  assert.equal(calls[0], canary)
  assert.ok(canary.prompt.includes(`\n${CLI} doctor --canary\n`))
  const merge = integrates(calls)[0]
  assert.ok(merge.prompt.includes(`\n${CLI} integrate WS-1@sha-WS-1-1\n`))
  for (const c of [canary, merge]) {
    assert.ok(c.prompt.includes('Run exactly this one command with the Bash tool, with a timeout of 590000 milliseconds'))
    assert.ok(c.prompt.includes('do not retry the command'))
    assert.ok(c.prompt.includes('exit_code 127 and kind "not_run"'))
    for (const field of ['kind', 'merged', 'rejected', 'integration_sha', 'detail_path']) assert.ok(c.prompt.includes(field))
    assert.equal(c.opts.model, 'haiku')
    assert.equal(c.opts.effort, 'low')
    assert.deepEqual([...c.opts.schema.required], ['exit_code', 'kind'])
  }
})

test('model and effort are passed only when the tier is not null', async () => {
  const { calls } = await run(makeArgs([ws('WS-1'), ws('WS-2', { build: null, validate: null })]))
  const tiered = builds(calls, 'WS-1')[0].opts
  assert.equal(tiered.model, 'sonnet')
  assert.equal(tiered.effort, 'medium')
  assert.equal(validates(calls, 'WS-1')[0].opts.model, 'opus')
  assert.equal(validates(calls, 'WS-1')[0].opts.effort, 'high')
  for (const c of [builds(calls, 'WS-2')[0], validates(calls, 'WS-2')[0]]) {
    assert.ok(!('model' in c.opts), 'an inherited tier names no model')
    assert.ok(!('effort' in c.opts), 'an inherited tier names no effort')
  }
})

// ---- Scheduling -------------------------------------------------------------------------------

test('a dependent starts only when the integrate call that merged its dependency has returned', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1'), ws('WS-2', { deps: ['WS-1'] })]))
  const merge = integrates(calls).find((c) => c.result.merged.includes('WS-1'))
  const first = builds(calls, 'WS-2')[0]
  assert.equal(first.start, merge.end)
  assert.ok(first.start > validates(calls, 'WS-1')[0].end, 'validated is not merged')
  assert.equal(first.seq > merge.seq, true)
  assert.equal(out.ok, true)
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'merged', attempts: 1 },
    { id: 'WS-2', status: 'merged', attempts: 1 },
  ])
})

test('no more workstreams hold a slot than `concurrency` allows, and the slots are used', async () => {
  const list = ['WS-1', 'WS-2', 'WS-3', 'WS-4', 'WS-5', 'WS-6', 'WS-7'].map((id, i) => ws(id, { priority: 10 - i }))
  const { out, calls } = await run(makeArgs(list, { concurrency: 3 }), {
    build: (call) => ({ minutes: 2 + Number(call.id.slice(3)) * 0.37 }),
    validate: (call, nth) => (call.id === 'WS-2' && nth === 0
      ? { result: { pass: false, sha: 's', findings: ['major | x | y | z'] }, minutes: 0.61 }
      : { minutes: 0.53 }),
  })
  const peaks = calls.map((c) => inSlotAt(calls, c.start))
  assert.equal(Math.max(...peaks), 3)
  assert.equal(out.ok, true)
})

test('two workstreams that share an exclusive id never overlap; a third is not held back', async () => {
  const { calls } = await run(makeArgs([
    ws('WS-1', { exclusive: ['db'], priority: 10 }),
    ws('WS-2', { exclusive: ['db', 'e2e'], priority: 20 }),
    ws('WS-3', { priority: 5 }),
  ], { concurrency: 3 }))
  const a = span(calls, 'WS-2')
  const b = span(calls, 'WS-1')
  assert.equal(a.start, 0, 'the higher priority takes the resource first')
  assert.equal(b.start, a.end, 'the other starts the moment the resource is released')
  assert.equal(span(calls, 'WS-3').start, 0, 'a free slot is used by the workstream behind the blocked one')
  // Released before the merge: WS-1 is building while WS-2 is still in its integrate call.
  assert.ok(b.start < integrates(calls).find((c) => c.ids.includes('WS-2')).end)
})

test('priority decides who starts first when slots are scarce; ties go to natural id order', async () => {
  const { calls } = await run(makeArgs([
    ws('WS-1', { priority: 5 }), ws('WS-2', { priority: 50 }), ws('WS-3', { priority: 20 }), ws('WS-10', { priority: 20 }),
  ], { concurrency: 1 }))
  assert.deepEqual(builds(calls).map((c) => c.id), ['WS-2', 'WS-3', 'WS-10', 'WS-1'])
})

test('workstreams made eligible by one merge are admitted by priority, not by list order', async () => {
  const { calls } = await run(makeArgs([
    ws('WS-1', { priority: 90 }),
    ws('WS-2', { priority: 10, deps: ['WS-1'] }),
    ws('WS-3', { priority: 30, deps: ['WS-1'] }),
    ws('WS-4', { priority: 20, deps: ['WS-1'] }),
  ], { concurrency: 1 }))
  assert.deepEqual(builds(calls).map((c) => c.id), ['WS-1', 'WS-3', 'WS-4', 'WS-2'])
})

test('merges are serialized and batched: up to `batch` per call, oldest first, in natural id order', async () => {
  const minutes = { 'WS-1': 1, 'WS-2': 4.5, 'WS-3': 3.5, 'WS-4': 2.5, 'WS-5': 5.5 }
  const { calls } = await run(makeArgs(Object.keys(minutes).map((id) => ws(id)), { concurrency: 5, limits: { batch: 2 } }), {
    build: (call) => ({ minutes: minutes[call.id] }),
    validate: () => ({ minutes: 0.25 }),
    integrate: () => ({ minutes: 6 }),
  })
  const merges = integrates(calls)
  // WS-1 goes alone. WS-4, WS-3, WS-2 and WS-5 queue behind it in that order; two fit per call.
  assert.deepEqual(merges.map((c) => c.ids), [['WS-1'], ['WS-3', 'WS-4'], ['WS-2', 'WS-5']])
  assert.ok(merges[1].prompt.includes(`\n${CLI} integrate WS-3@sha-WS-3-1 WS-4@sha-WS-4-1\n`))
  for (let i = 1; i < merges.length; i++) assert.equal(merges[i].start, merges[i - 1].end, 'one integrate at a time')
})

// ---- Failure, parking and blocking ------------------------------------------------------------

test('a failed workstream blocks only its transitive dependents; independents merge', async () => {
  const findings = ['major | src/a.ts:1 | wrong total | see check log']
  const { out, calls } = await run(makeArgs([
    ws('WS-1'), ws('WS-2', { deps: ['WS-1'] }), ws('WS-3', { deps: ['WS-2'] }), ws('WS-4'),
  ], { limits: { build: 2 } }), {
    validate: (call) => (call.id === 'WS-1' ? { result: { pass: false, sha: 's', findings } } : undefined),
  })
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'failed', kind: 'attempts_exhausted', attempts: 2, findings },
    { id: 'WS-2', status: 'blocked', blockedBy: ['WS-1'] },
    { id: 'WS-3', status: 'blocked', blockedBy: ['WS-2'] },
    { id: 'WS-4', status: 'merged', attempts: 1 },
  ])
  assert.equal(out.ok, false)
  assert.equal(out.draining, null)
  assert.equal(builds(calls, 'WS-1').length, 2)
  assert.equal(builds(calls, 'WS-2').length + builds(calls, 'WS-3').length, 0)
  // The findings reach the next builder verbatim.
  assert.ok(builds(calls, 'WS-1')[1].prompt.includes(`Its findings, verbatim:\n- ${findings[0]}`))
  assert.ok(builds(calls, 'WS-1')[1].prompt.includes('Attempt 2 of 2.'))
})

test('needs_input parks the workstream with its questions and skips validation', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1'), ws('WS-2')]), {
    build: (call) => (call.id === 'WS-1'
      ? { result: { status: 'needs_input', summary: 'ambiguous', questions: ['Which currency?', 'Round how?'] } }
      : undefined),
  })
  assert.deepEqual(byId(out)['WS-1'], {
    id: 'WS-1', status: 'parked', kind: 'needs_input', attempts: 1, questions: ['Which currency?', 'Round how?'],
  })
  assert.equal(validates(calls, 'WS-1').length, 0)
  assert.equal(byId(out)['WS-2'].status, 'merged')
})

test('a validator that passes with an empty SHA has failed the attempt', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')]), {
    validate: (call, nth) => (nth === 0 ? { result: { pass: true, sha: '  ', findings: [] } } : undefined),
  })
  assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 2 }])
  assert.equal(integrates(calls).length, 1, 'nothing was sent to integrate without a SHA')
  assert.ok(integrates(calls)[0].prompt.includes('integrate WS-1@sha-WS-1-2\n'))
  assert.ok(builds(calls, 'WS-1')[1].prompt.includes('the validator passed without naming the checked SHA'))
})

test('a dead builder or validator costs an attempt and the next builder is told', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1'), ws('WS-2')]), {
    build: (call, nth) => (call.id === 'WS-1' && nth === 0 ? { result: null } : undefined),
    validate: (call, nth) => (call.id === 'WS-2' && nth === 0 ? { result: null } : undefined),
  })
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'merged', attempts: 2 },
    { id: 'WS-2', status: 'merged', attempts: 2 },
  ])
  assert.equal(validates(calls, 'WS-1').length, 1, 'a dead builder is not validated')
  for (const id of ['WS-1', 'WS-2']) {
    assert.ok(builds(calls, id)[1].prompt.includes('the previous agent died: inspect git status in the worktree first'))
  }
})

test('an exception inside one workstream fails that workstream only', async () => {
  const { out } = await run(makeArgs([ws('WS-1'), ws('WS-2'), ws('WS-3', { deps: ['WS-1'] })]), {
    build: (call) => (call.id === 'WS-1' ? { throws: new Error('boom') } : undefined),
  })
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'failed', kind: 'internal', attempts: 1, error: 'boom' },
    { id: 'WS-2', status: 'merged', attempts: 1 },
    { id: 'WS-3', status: 'blocked', blockedBy: ['WS-1'] },
  ])
})

test('a log that throws changes nothing: every workstream still gets its result', async () => {
  const args = () => makeArgs([ws('WS-1'), ws('WS-2', { deps: ['WS-1'] }), ws('WS-3'), ws('WS-4', { deps: ['WS-3'] })], { limits: { build: 1 } })
  const script = {
    validate: (call) => (call.id === 'WS-3' ? { result: { pass: false, sha: 's', findings: ['major | a | b | c'] } } : undefined),
  }
  const quiet = await run(args(), script)
  const broken = await run(args(), script, { log: () => { throw new Error('the log is broken') } })
  assert.deepEqual(broken.out, quiet.out)
  assert.deepEqual(quiet.out.results.map((r) => r.status), ['merged', 'merged', 'failed', 'blocked'])
})

// ---- Merge results ----------------------------------------------------------------------------

test('a conflict sends the workstream round again once, with the rejection in the builder prompt', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')]), {
    integrate: (call, nth) => (nth === 0 ? reject(call, 'conflict', '/run/ws/WS-1/integrate-1.json') : undefined),
  })
  assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 2 }])
  assert.equal(builds(calls).length, 2)
  assert.equal(integrates(calls).length, 2)
  assert.ok(builds(calls)[1].prompt.includes(
    'rejected at merge (conflict): read /run/ws/WS-1/integrate-1.json, then follow the brief\'s section on being sent back',
  ))
  assert.ok(integrates(calls)[1].prompt.includes('integrate WS-1@sha-WS-1-2\n'), 'the new SHA is the candidate')
})

test('a second rejection parks the workstream', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1'), ws('WS-2', { deps: ['WS-1'] })]), {
    integrate: (call, nth) => reject(call, nth === 0 ? 'conflict' : 'semantic', `/run/ws/WS-1/integrate-${nth + 1}.json`),
  })
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'parked', kind: 'integration_semantic', attempts: 2, detail_path: '/run/ws/WS-1/integrate-2.json' },
    { id: 'WS-2', status: 'blocked', blockedBy: ['WS-1'] },
  ])
  assert.equal(builds(calls).length, 2)
  assert.equal(integrates(calls).length, 2)
})

test('a rejection with no builder run left fails the workstream instead of starting a round', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')], { limits: { build: 1 } }), {
    integrate: (call) => reject(call, 'conflict', '/run/d.json'),
  })
  assert.deepEqual(out.results, [{
    id: 'WS-1', status: 'failed', kind: 'attempts_exhausted', attempts: 1, findings: ['rejected at merge (conflict): /run/d.json'],
  }])
  assert.equal(builds(calls).length, 1)
})

test('deferred is queued again without using up a round', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')], { limits: { integrate: 1 } }), {
    integrate: (call, nth) => (nth < 2 ? reject(call, 'deferred') : undefined),
  })
  assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 1 }])
  assert.equal(builds(calls).length, 1, 'nothing is rebuilt')
  assert.equal(integrates(calls).length, 3)
})

test('a candidate deferred more than five times is parked', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')]), { integrate: (call) => reject(call, 'deferred') })
  assert.equal(integrates(calls).length, 6)
  assert.equal(out.results[0].status, 'parked')
  assert.equal(out.results[0].kind, 'integration_deferred')
})

test('no_verdict costs a build attempt, not a round', async () => {
  for (const kind of ['no_verdict', 'no_passing_check', 'stale_sha']) {
    const { out, calls } = await run(makeArgs([ws('WS-1')], { limits: { integrate: 1 } }), {
      integrate: (call, nth) => (nth === 0 ? reject(call, kind, '/run/why.json') : undefined),
    })
    // With one round allowed, a rejection that used a round would have parked it.
    assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 2 }], kind)
    assert.ok(builds(calls)[1].prompt.includes(`refused sha-WS-1-1: ${kind} | /run/why.json`), kind)
    assert.ok(builds(calls)[1].prompt.includes('Its findings, verbatim:'), kind)
  }
})

test('one batch can merge some candidates and reject others', async () => {
  const { out } = await run(makeArgs([ws('WS-1'), ws('WS-2'), ws('WS-3', { deps: ['WS-1'] })], { limits: { integrate: 1 } }), {
    integrate: (call) => (call.ids.includes('WS-2')
      ? { result: { exit_code: 1, kind: 'rejected', merged: call.ids.filter((id) => id !== 'WS-2'), rejected: [{ id: 'WS-2', kind: 'semantic', detail_path: '/d' }] } }
      : undefined),
  })
  assert.deepEqual(out.results.map((r) => [r.id, r.status]), [['WS-1', 'merged'], ['WS-2', 'parked'], ['WS-3', 'merged']])
  assert.equal(byId(out)['WS-2'].kind, 'integration_semantic')
})

test('a dead courier is retried once', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')]), {
    integrate: (call, nth) => (nth === 0 ? { result: null } : undefined),
  })
  assert.deepEqual(integrates(calls).map((c) => c.label), ['integrate:WS-1', 'integrate:WS-1 retry'])
  assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 1 }])
})

test('two integrate environment errors drain the run as integration_broken', async () => {
  const minutes = { 'WS-1': 2, 'WS-2': 3.5, 'WS-3': 9 }
  const { out, calls } = await run(makeArgs([ws('WS-1'), ws('WS-2'), ws('WS-3'), ws('WS-4', { deps: ['WS-1'] })], { concurrency: 3 }), {
    build: (call) => ({ minutes: minutes[call.id] }),
    integrate: () => ({ result: { exit_code: 4, kind: 'git_failed' } }),
  })
  assert.equal(out.draining, 'integration_broken')
  assert.equal(out.ok, false)
  assert.equal(integrates(calls).length, 2, 'the first error is retried, the second stops merging')
  // Validated work is not failed: it is skipped, so a resume can merge it.
  for (const r of out.results) assert.deepEqual(r, { id: r.id, status: 'skipped', reason: 'integration_broken' })
  assert.equal(builds(calls, 'WS-4').length, 0)
  assert.equal(validates(calls, 'WS-3').length, 1, 'in-flight work finished')
})

test('a courier that cannot run the command counts as an environment error', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')]), {
    integrate: (call, nth) => (nth === 0 ? { result: { exit_code: 127, kind: 'not_run' } } : undefined),
  })
  assert.equal(integrates(calls).length, 2)
  assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 1 }])
  assert.equal(out.draining, null)
})

// ---- Draining and early stops -----------------------------------------------------------------

test('the circuit breaker skips unstarted workstreams and lets in-flight ones finish', async () => {
  const { out, calls } = await run(makeArgs([
    ws('WS-1', { priority: 30 }), ws('WS-2', { priority: 20 }), ws('WS-3', { priority: 10 }), ws('WS-4', { deps: ['WS-2'] }),
  ], { concurrency: 2, limits: { maxFailures: 1 } }), {
    build: (call) => (call.id === 'WS-1'
      ? { result: { status: 'needs_input', summary: '?', questions: ['Q'] }, minutes: 1 }
      : { minutes: 7 }),
  })
  assert.equal(out.draining, 'circuit_breaker')
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'parked', kind: 'needs_input', attempts: 1, questions: ['Q'] },
    { id: 'WS-2', status: 'merged', attempts: 1 },
    { id: 'WS-3', status: 'skipped', reason: 'circuit_breaker' },
    { id: 'WS-4', status: 'skipped', reason: 'circuit_breaker' },
  ])
  // The slot WS-1 gave back was not handed to WS-3.
  assert.deepEqual(builds(calls).map((c) => c.id), ['WS-1', 'WS-2'])
})

test('while draining, a workstream sent back from the merge is skipped, not admitted again', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1', { priority: 30 }), ws('WS-2', { priority: 20 })], {
    concurrency: 2, limits: { maxFailures: 1 },
  }), {
    build: (call) => (call.id === 'WS-1' ? { result: { status: 'needs_input', summary: '?', questions: ['Q'] }, minutes: 1 } : undefined),
    integrate: (call) => reject(call, 'conflict', '/run/d.json'),
  })
  assert.equal(out.draining, 'circuit_breaker')
  assert.deepEqual(byId(out)['WS-2'], { id: 'WS-2', status: 'skipped', reason: 'circuit_breaker' })
  assert.equal(builds(calls, 'WS-2').length, 1)
  assert.equal(integrates(calls).length, 1, 'the in-flight workstream still reached the merge')
})

test('a cycle returns early without calling any agent', async () => {
  const { out, calls } = await run(makeArgs([
    ws('WS-0'), ws('WS-1', { deps: ['WS-0', 'WS-2'] }), ws('WS-2', { deps: ['WS-1'] }), ws('WS-3', { deps: ['WS-2'] }),
  ]))
  assert.equal(out.ok, false)
  assert.equal(out.kind, 'cycle')
  assert.deepEqual(out.ids, ['WS-1', 'WS-2'])
  assert.equal(calls.length, 0)
})

test('bad args return early without calling any agent', async () => {
  const missingCli = await run({ ...makeArgs([ws('WS-1')]), cli: undefined })
  assert.equal(missingCli.out.kind, 'bad_args')
  assert.equal(missingCli.calls.length, 0)
  const unknownDep = await run(makeArgs([ws('WS-1', { deps: ['WS-9'] })]))
  assert.equal(unknownDep.out.kind, 'bad_args')
  assert.ok(unknownDep.out.detail.includes('WS-9'))
  assert.equal(unknownDep.calls.length, 0)
  const noArgs = await run(undefined)
  assert.equal(noArgs.out.ok, false)
  assert.equal(noArgs.calls.length, 0)
})

test('a failed canary returns before any builder starts', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1'), ws('WS-2')]), {
    canary: () => ({ result: { exit_code: 1, kind: 'gate', detail_path: '/run/canary.log' } }),
  })
  assert.equal(out.ok, false)
  assert.equal(out.kind, 'canary_gate')
  assert.equal(out.draining, 'canary_gate')
  assert.equal(out.detail_path, '/run/canary.log')
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'skipped', reason: 'canary_gate' },
    { id: 'WS-2', status: 'skipped', reason: 'canary_gate' },
  ])
  assert.deepEqual(calls.map((c) => c.kind), ['canary'])
})

test('a canary whose courier dies twice stops the run', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')]), { canary: () => ({ result: null }) })
  assert.equal(out.kind, 'canary_courier_dead')
  assert.deepEqual(calls.map((c) => c.label), ['canary', 'canary retry'])
})

test('done ids are never built and count as merged dependencies', async () => {
  const { out, calls } = await run(makeArgs([
    ws('WS-1', { deps: ['WS-0'] }), ws('WS-2'), ws('WS-3', { deps: ['WS-2'] }),
  ], { done: ['WS-0', 'WS-2'] }))
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'merged', attempts: 1 },
    { id: 'WS-2', status: 'merged', attempts: 0 },
    { id: 'WS-3', status: 'merged', attempts: 1 },
  ])
  assert.deepEqual([...new Set(builds(calls).map((c) => c.id))].sort(), ['WS-1', 'WS-3'])
  assert.equal(builds(calls)[0].start, 0, 'a dependency that is done holds nothing back')
})

test('with nothing left to build, no agent is called', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1')], { done: ['WS-1'] }))
  assert.equal(out.ok, true)
  assert.equal(calls.length, 0)
})

test('results come back in natural id order with the token delta', async () => {
  let tokens = 5000
  // Priority runs against id order here, so sorting by priority would show.
  const list = ['WS-10', 'WS-2', 'WS-1'].map((id, i) => ws(id, { priority: 30 - i }))
  const counted = await run(makeArgs(list), { build: () => { tokens += 100; return undefined } }, { budget: { spent: () => tokens } })
  assert.deepEqual(counted.out.results.map((r) => r.id), ['WS-1', 'WS-2', 'WS-10'])
  assert.equal(counted.out.output_tokens, 300)
  assert.equal(counted.out.draining, null)
  assert.deepEqual(Object.keys(counted.out).sort(), ['draining', 'ok', 'output_tokens', 'results'])
  const uncounted = await run(makeArgs(list))
  assert.equal(uncounted.out.output_tokens, 0)
  // One log line per workstream outcome.
  for (const id of ['WS-1', 'WS-2', 'WS-10']) {
    assert.equal(counted.logs.filter((l) => l.startsWith(`${id}: merged`)).length, 1)
  }
})

// ---- The template and the simulator are one policy --------------------------------------------

// Run one schedule through the template on the virtual clock (a builder takes 80% of the work, a
// validator 20%, an integrate call the merge time) and compare every time with the simulator's.
async function compareWithSimulator({ workstreams, k, merge }, what) {
  const prio = priorities(workstreams)
  const work = Object.fromEntries(workstreams.map((w) => [w.id, w.work]))
  const args = makeArgs(
    workstreams.map((w) => ws(w.id, { deps: w.deps, exclusive: w.exclusive, priority: prio[w.id] })),
    { concurrency: k, limits: { batch: merge.batch } },
  )
  const { out, calls, now } = await run(args, {
    canary: () => ({ minutes: 0 }),
    build: (call) => ({ minutes: 0.8 * work[call.id] }),
    validate: (call) => ({ minutes: 0.2 * work[call.id] }),
    integrate: () => ({ minutes: merge.minutes }),
  })
  assert.equal(out.ok, true, what)
  const sim = simulate({ workstreams, k, merge })
  const near = (actual, expected, name) => assert.ok(Math.abs(actual - expected) < 1e-6, `${what}: ${name}: ${actual} != ${expected}`)
  near(now, sim.makespan, 'makespan')
  for (const row of sim.timeline) {
    near(integrates(calls).find((c) => c.ids.includes(row.ws)).end, row.merged, `${row.ws} merged`)
    near(builds(calls, row.ws)[0].start, row.start, `${row.ws} start`)
    near(validates(calls, row.ws)[0].end, row.end, `${row.ws} work end`)
  }
  assert.deepEqual(builds(calls).map((c) => c.id), sim.timeline.map((r) => r.ws), `${what}: start order`)
  assert.ok(Math.max(...calls.map((c) => inSlotAt(calls, c.start))) <= k, `${what}: slots`)
  return { calls, sim }
}

for (const vector of VECTORS) {
  test(`vector: the template schedules "${vector.name}" exactly as the simulator predicts`, async () => {
    const { calls } = await compareWithSimulator(vector, vector.name)
    assert.deepEqual(builds(calls).map((c) => c.id), vector.expect.start_order)
  })
}

// A small seeded generator (mulberry32): the same graphs on every run, no Math.random.
function seeded(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomSchedule(rand) {
  const n = 3 + Math.floor(rand() * 8)
  const workstreams = []
  for (let i = 0; i < n; i++) {
    const deps = []
    for (let j = 0; j < i && deps.length < 3; j++) if (rand() < 0.3) deps.push(`WS-${j}`)
    const pick = rand()
    const exclusive = pick < 0.2 ? ['db'] : pick < 0.3 ? ['e2e'] : pick < 0.35 ? ['db', 'e2e'] : []
    workstreams.push({ id: `WS-${i}`, deps, exclusive, work: Math.round((1 + rand() * 20) * 1000) / 1000, overhead: 0 })
  }
  return {
    workstreams,
    k: 1 + Math.floor(rand() * 4),
    merge: { minutes: Math.round((0.2 + rand() * 4) * 1000) / 1000, batch: 1 + Math.floor(rand() * 4) },
  }
}

// No two events (work ends, batch ends) closer than a thousandth of a minute.
function tieFree(sim) {
  const events = [...sim.timeline.map((r) => r.end), ...new Set(sim.timeline.map((r) => r.merged))].sort((a, b) => a - b)
  return events.every((e, i) => i === 0 || e - events[i - 1] > 1e-3)
}

test('random tie-free graphs: the template and the simulator agree on every start and every merge', async () => {
  const rand = seeded(20261130)
  let compared = 0
  let contended = 0
  for (let i = 0; i < 150; i++) {
    const schedule = randomSchedule(rand)
    const sim = simulate(schedule)
    if (!tieFree(sim)) continue
    await compareWithSimulator(schedule, `graph ${i} ${JSON.stringify(schedule)}`)
    compared++
    if (sim.waits.slot + sim.waits.merge > 0) contended++
  }
  assert.ok(compared >= 120, `only ${compared} graphs were tie-free`)
  assert.ok(contended >= 60, `only ${contended} graphs had any waiting`)
})

// ---- Resume: workstreams found mid-flight ---------------------------------------------------
// `swarm.mjs resume` marks a workstream that an earlier run left past building. The scheduler
// picks it up where it stopped instead of building it again.

test('resume stage merge: no builder and no validator run, the recorded SHA goes straight to integrate', async () => {
  const { out, calls } = await run(makeArgs([
    ws('WS-1', { stage: 'merge', sha: 'abc123' }),
    ws('WS-2', { deps: ['WS-1'] }),
  ]))
  assert.deepEqual(out.results, [
    { id: 'WS-1', status: 'merged', attempts: 0 },
    { id: 'WS-2', status: 'merged', attempts: 1 },
  ])
  assert.equal(builds(calls, 'WS-1').length, 0)
  assert.equal(validates(calls, 'WS-1').length, 0)
  assert.ok(integrates(calls)[0].prompt.includes('integrate WS-1@abc123\n'))
  assert.ok(builds(calls, 'WS-2')[0].start >= integrates(calls)[0].end, 'the dependent waited for the merge')
})

test('resume stage merge holds no slot: with one slot, another workstream builds while it merges', async () => {
  const { calls } = await run(makeArgs([
    ws('WS-1', { stage: 'merge', sha: 'abc123' }),
    ws('WS-2'),
  ], { concurrency: 1 }), { integrate: () => ({ minutes: 10 }) })
  assert.equal(builds(calls, 'WS-2')[0].start, 0, 'WS-2 did not wait behind the merge')
})

test('resume stage merge that is rejected falls back to a builder round with the rejection', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1', { stage: 'merge', sha: 'abc123' })]), {
    integrate: (call, nth) => (nth === 0 ? reject(call, 'conflict', '/run/ws/WS-1/integrate-1.json') : undefined),
  })
  assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 1 }])
  assert.ok(builds(calls, 'WS-1')[0].prompt.includes('rejected at merge (conflict): read /run/ws/WS-1/integrate-1.json'))
})

test('resume stage merge without a SHA is built normally: a stage is not proof', async () => {
  const { out, calls } = await run(makeArgs([ws('WS-1', { stage: 'merge' })]))
  assert.deepEqual(out.results, [{ id: 'WS-1', status: 'merged', attempts: 1 }])
  assert.equal(builds(calls, 'WS-1').length, 1)
})

test('resume stage validate: the first builder is skipped, and a failed verdict goes back to a builder', async () => {
  const pass = await run(makeArgs([ws('WS-1', { stage: 'validate', sha: 'abc123' })]))
  assert.deepEqual(pass.out.results, [{ id: 'WS-1', status: 'merged', attempts: 1 }])
  assert.equal(builds(pass.calls, 'WS-1').length, 0)
  assert.equal(validates(pass.calls, 'WS-1').length, 1)

  const fail = await run(makeArgs([ws('WS-1', { stage: 'validate', sha: 'abc123' })]), {
    validate: (call, nth) => (nth === 0 ? { result: { pass: false, sha: 'abc123', findings: ['major | a.ts:1 | wrong | seen'] } } : undefined),
  })
  assert.deepEqual(fail.out.results, [{ id: 'WS-1', status: 'merged', attempts: 2 }])
  assert.deepEqual(fail.calls.filter((c) => c.id === 'WS-1').map((c) => `${c.kind} a${c.attempt}`),
    ['validate a1', 'build a2', 'validate a2'])
  assert.ok(builds(fail.calls, 'WS-1')[0].prompt.includes('major | a.ts:1 | wrong | seen'))
})

test('resume with carried findings: the first builder of a retried workstream gets the last validator\'s findings', async () => {
  const finding = 'major | src/a.ts:3 | the cap is not applied | probe: 909-byte file'
  const { calls } = await run(makeArgs([ws('WS-1', { findings: [finding] }), ws('WS-2')]))
  const first = builds(calls, 'WS-1')[0].prompt
  assert.ok(first.includes('In an earlier run of the scheduler this workstream used up its build attempts'))
  assert.ok(first.includes(`- ${finding}`))
  assert.ok(!builds(calls, 'WS-2')[0].prompt.includes('earlier run of the scheduler'), 'only the retried one is told')
})

test('resume interrupted: the first builder is told to inspect the worktree before it continues', async () => {
  const { calls } = await run(makeArgs([ws('WS-1', { interrupted: true }), ws('WS-2')]))
  assert.ok(builds(calls, 'WS-1')[0].prompt.includes('the previous agent died: inspect git status in the worktree first'))
  assert.ok(!builds(calls, 'WS-2')[0].prompt.includes('previous agent'), 'only the interrupted one is told')
})
