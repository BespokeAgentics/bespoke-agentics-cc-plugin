// swarm-dag.mjs: the rolling scheduler for one swarm run.
//
// The `swarm-orchestrate` skill launches this once per run:
//   Workflow({ scriptPath: '.../assets/workflow-templates/swarm-dag.mjs', args: <workflow-args.json> })
//
// Nothing about the feature is written here. Everything specific to a run arrives in `args`
// (references/execution.md, "Scheduler input"), and every prompt names a brief file instead of
// carrying feature text. To change what a workstream does, change its brief, not this file.
//
// args = {
//   cli:         'node /abs/.../scripts/swarm.mjs --run /abs/project/.swarm/<slug>',
//   slug:        'billing-v2',
//   concurrency: 6,                        // workstreams in flight at once: the approved k
//   done:        ['WS-0'],                 // merged in an earlier run; never built again
//   limits:      { build: 3,               // builder runs per workstream, across all rounds
//                  integrate: 2,           // merge rounds per workstream
//                  maxFailures: 3,         // failed or parked workstreams before the run drains
//                  batch: 6 },             // candidates per `integrate` call
//   courier:     { model, effort, timeoutMs },
//   workstreams: [{ id, deps: [ids], exclusive: [ids], priority: number,
//                   build: { model, effort } | null,       // null: inherit the session model
//                   validate: { model, effort } | null,
//                   brief: '/abs/.../briefs/WS-3.md',
//                   validateBrief: '/abs/.../briefs/WS-3.validate.md',
//                   // Set by `swarm.mjs resume` only, for a workstream found mid-flight:
//                   stage: 'merge' | 'validate',   // already validated / already checked
//                   sha: '<checked sha>',          // with stage 'merge'
//                   interrupted: true }],          // its last builder was cut off
// }
//
// Returns { ok, draining, output_tokens, results: [...] } (execution.md, "Scheduler output").
// An early stop adds `kind`: 'bad_args', 'cycle' or 'canary_<kind>'.
//
// The policy is the one scripts/lib/schedule.mjs simulates (references/sizing.md, rules 1-7):
// eligible workstreams start in priority order when a slot and all their exclusive ids are free,
// one that cannot start does not hold back the ones behind it, and merges are serialized and
// batched. Every scheduling decision below is taken synchronously inside the handler of the one
// event that caused it, so it never depends on which promise callback happens to run first.
//
// This runtime has no clock, no randomness and no Node API. Nothing here needs them.

export const meta = {
  name: 'swarm-dag',
  description: 'Build workstreams in parallel worktrees, validate each one, and merge the validated ones in batches',
  phases: [
    { title: 'canary' },
    { title: 'build' },
    { title: 'validate' },
    { title: 'integrate' },
  ],
}

// ---- Return contracts (execution.md, "Return contracts") ------------------------------------

const BUILD = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'needs_input'] },
    summary: { type: 'string' },
    sha: { type: 'string' },
    decisions: { type: 'array', items: { type: 'string' } },
    out_of_scope_needs: {
      type: 'array',
      items: { type: 'object', properties: { path: { type: 'string' }, why: { type: 'string' } }, required: ['path', 'why'] },
    },
    questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['status', 'summary'],
}
const VERDICT = {
  type: 'object',
  properties: {
    pass: { type: 'boolean' },
    sha: { type: 'string' },
    findings: { type: 'array', items: { type: 'string' } },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, met: { type: 'boolean' }, evidence: { type: 'string' } },
        required: ['id', 'met'],
      },
    },
    hard_gate_refuted: { type: 'boolean' },
  },
  required: ['pass', 'sha', 'findings'],
}
const COURIER = {
  type: 'object',
  properties: {
    exit_code: { type: 'integer' },
    kind: { type: 'string' },
    merged: { type: 'array', items: { type: 'string' } },
    rejected: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, kind: { type: 'string' }, detail_path: { type: 'string' } },
        required: ['id', 'kind'],
      },
    },
    integration_sha: { type: 'string' },
    detail_path: { type: 'string' },
  },
  required: ['exit_code', 'kind'],
}

// ---- Input ------------------------------------------------------------------------------------

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value >= 1 ? value : fallback
}
function strings(value) {
  return Array.isArray(value) ? value.map(String) : []
}
function message(e) {
  return String(e && e.message ? e.message : e)
}

// Natural order for ids: WS-2 sorts before WS-10. Same order as natCmp in scripts/lib/util.mjs.
function natCmp(a, b) {
  const xs = String(a).match(/\d+|\D+/g) || []
  const ys = String(b).match(/\d+|\D+/g) || []
  for (let i = 0; i < xs.length && i < ys.length; i++) {
    if (xs[i] === ys[i]) continue
    if (/^\d/.test(xs[i]) && /^\d/.test(ys[i])) {
      const diff = parseInt(xs[i], 10) - parseInt(ys[i], 10)
      if (diff !== 0) return diff
    }
    return xs[i] < ys[i] ? -1 : 1
  }
  return xs.length - ys.length
}

const input = args && typeof args === 'object' ? args : {}
const CLI = typeof input.cli === 'string' ? input.cli : ''
const SLUG = String(input.slug ?? '')
const CONCURRENCY = positiveInt(input.concurrency, 1)
const DONE = new Set(strings(input.done))
const LIMITS = {
  build: positiveInt(input.limits?.build, 3),
  integrate: positiveInt(input.limits?.integrate, 2),
  maxFailures: positiveInt(input.limits?.maxFailures, 3),
  batch: positiveInt(input.limits?.batch, 6),
}
const COURIER_TIER = input.courier && typeof input.courier === 'object' ? input.courier : {}
const TIMEOUT_MS = positiveInt(COURIER_TIER.timeoutMs, 590000)
const MAX_DEFERRALS = 5 // times one candidate may come back `deferred` before it is parked
const MAX_ENV_ERRORS = 2 // integrate environment errors before the run drains

// `budget.spent()` counts output tokens for the whole turn, so the run's share is a difference.
function spent() {
  try {
    return typeof budget === 'object' && budget && typeof budget.spent === 'function' ? Number(budget.spent()) || 0 : 0
  } catch (e) {
    return 0
  }
}
const TOKENS_AT_START = spent()

// One state object per workstream. `phase` is where it is in the loop:
//   pending -> wanting -> running -> queued -> final, and back to wanting when it is sent back.
const states = new Map()
const problems = []
for (const ws of Array.isArray(input.workstreams) ? input.workstreams : []) {
  const id = String(ws?.id ?? '')
  if (!id) { problems.push('a workstream has no id'); continue }
  if (states.has(id)) { problems.push(`duplicate workstream id ${id}`); continue }
  if (typeof ws.brief !== 'string' || !ws.brief) problems.push(`${id} has no brief path`)
  if (typeof ws.validateBrief !== 'string' || !ws.validateBrief) problems.push(`${id} has no validateBrief path`)
  let resolve
  const outcome = new Promise((r) => { resolve = r })
  states.set(id, {
    id,
    ws,
    deps: strings(ws.deps),
    exclusive: strings(ws.exclusive),
    priority: Number(ws.priority) || 0,
    dependents: [],
    phase: 'pending',
    attempts: 0, // builder runs so far, across rounds
    round: 1, // merge round
    deferrals: 0,
    // What the next builder is told about the previous attempt. A resumed workstream whose
    // builder was cut off starts with the same note as one whose agent died.
    // A workstream that `resume --retry-failed` schedules again after its attempts ran out carries
    // the last validator's findings: without them its new builder would repeat the old attempt.
    feedback: ws.interrupted === true ? { type: 'died' }
      : strings(ws.findings).length ? { type: 'findings', findings: strings(ws.findings), earlier: true } : null,
    findings: [], // the last findings, reported when attempts run out
    // Where a resumed run picks this workstream up (one use, then cleared): 'merge' goes straight
    // to the merge queue with `sha`, 'validate' skips the first builder.
    resume: ws.stage === 'merge' && typeof ws.sha === 'string' && ws.sha ? 'merge'
      : ws.stage === 'validate' ? 'validate' : null,
    resumeSha: typeof ws.sha === 'string' ? ws.sha : '',
    sha: '',
    release: null,
    result: null,
    outcome,
    resolve,
  })
}
const IDS = [...states.keys()].sort(natCmp)
for (const id of IDS) {
  for (const dep of states.get(id).deps) {
    if (states.has(dep)) states.get(dep).dependents.push(id)
    else if (!DONE.has(dep)) problems.push(`${id} depends on ${dep}, which is neither a workstream nor done`)
  }
}
if (!CLI) problems.push('args.cli is missing')

// Admission considers workstreams in this order: higher priority first, ties by natural id order.
const ORDER = IDS.map((id) => states.get(id)).sort((a, b) => b.priority - a.priority || natCmp(a.id, b.id))

function stopEarly(kind, extra) {
  return { ok: false, kind, ...extra, draining: extra?.draining ?? null, output_tokens: spent() - TOKENS_AT_START, results: extra?.results ?? [] }
}

// The ids on a dependency cycle, or [] when there is none. A cycle would leave its members
// waiting on each other forever, so it is refused before any agent runs. Strip every workstream
// with nothing left upstream or nothing left downstream; what cannot be stripped is on a cycle.
function findCycle() {
  const left = new Set(IDS)
  let changed = true
  while (changed) {
    changed = false
    for (const id of IDS) {
      if (!left.has(id)) continue
      const st = states.get(id)
      if (!st.deps.some((d) => left.has(d)) || !st.dependents.some((d) => left.has(d))) {
        left.delete(id)
        changed = true
      }
    }
  }
  return IDS.filter((id) => left.has(id))
}

// ---- Prompts --------------------------------------------------------------------------------

function feedbackBlock(st) {
  const fb = st.feedback
  if (!fb) return ''
  if (fb.type === 'died') {
    return '\n\nFeedback on the previous attempt: the previous agent died: inspect git status in the worktree first.'
  }
  if (fb.type === 'rejected') {
    const where = fb.detail_path || `the detail file that \`${CLI} status --ws ${st.id}\` names`
    return `\n\nFeedback on the previous attempt: rejected at merge (${fb.kind}): read ${where}, then follow the brief's section on being sent back.`
  }
  const lead = fb.earlier
    ? 'In an earlier run of the scheduler this workstream used up its build attempts. The work of those attempts is in the worktree: inspect git status and git log first. The last validator\'s findings, verbatim:'
    : 'The validator failed the previous attempt. Its findings, verbatim:'
  return `\n\n${lead}\n${fb.findings.map((f) => `- ${f}`).join('\n')}`
}

function builderPrompt(st, n) {
  return `You are the builder for workstream ${st.id} of swarm run ${SLUG}. ` +
    `Your brief is the file ${st.ws.brief}. Read it in full and follow it exactly. ` +
    `Attempt ${n} of ${LIMITS.build}.${feedbackBlock(st)}`
}

function validatorPrompt(st, n) {
  return `You are the validator for workstream ${st.id} of swarm run ${SLUG}. ` +
    `Your brief is the file ${st.ws.validateBrief}. Read it in full and follow it exactly. ` +
    `You are judging build attempt ${n} of ${LIMITS.build}.`
}

function courierPrompt(command) {
  return [
    `You are a courier. Run exactly this one command with the Bash tool, with a timeout of ${TIMEOUT_MS} milliseconds:`,
    '',
    command,
    '',
    'Run it once. Do not edit any file, do not retry the command, and do not try to fix anything, whatever it prints.',
    'The command prints a single JSON object on stdout. Return the process exit status as exit_code, and copy ' +
      'kind, merged, rejected, integration_sha and detail_path from that object unchanged. Leave out a field the object does not have.',
    'If you could not run the command at all, return exit_code 127 and kind "not_run".',
  ].join('\n')
}

// Agent options. `model` and `effort` are set only when the tier names them: a null tier
// (`--workers inherit`) leaves the agent on the session model.
function agentOpts(label, phaseTitle, schema, tier) {
  const o = { label, phase: phaseTitle, schema }
  if (tier && tier.model) o.model = tier.model
  if (tier && tier.effort) o.effort = tier.effort
  return o
}

// Run one script command through a courier. A courier that returns nothing is tried once more
// (every script command is idempotent), then reported as an environment failure.
async function courier(command, label, phaseTitle) {
  const prompt = courierPrompt(command)
  for (let tryNo = 1; tryNo <= 2; tryNo++) {
    let res = null
    try {
      res = await agent(prompt, agentOpts(tryNo === 1 ? label : `${label} retry`, phaseTitle, COURIER, COURIER_TIER))
    } catch (e) {
      say(`courier ${label} could not run: ${message(e)}`)
    }
    if (res && Number.isInteger(res.exit_code)) return res
  }
  return { exit_code: 127, kind: 'courier_dead' }
}

// ---- Outcomes -------------------------------------------------------------------------------

let draining = null // the first reason the run stopped admitting, or null
let integrationBroken = false // integrate itself is failing: nothing more is merged
let failures = 0 // workstreams that ended failed or parked
let envErrors = 0

function describe(result) {
  if (result.status === 'merged') return `merged after ${result.attempts} attempt(s)`
  if (result.status === 'blocked') return `blocked by ${result.blockedBy.join(', ')}`
  if (result.status === 'skipped') return `skipped (${result.reason})`
  return `${result.status} (${result.kind}) after ${result.attempts} attempt(s)`
}

// Progress lines are for the reader. A failure to print one must never change the run.
function say(text) {
  try { log(text) } catch (e) { /* nothing depends on the log */ }
}

// Record a workstream's final result. Does nothing when it already has one.
function finish(st, body) {
  if (st.result) return
  st.result = { id: st.id, ...body }
  st.phase = 'final'
  if (body.status === 'failed' || body.status === 'parked') failures++
  st.resolve(st.result)
  say(`${st.id}: ${describe(st.result)}`)
}

// Last resort. A bug in the scheduler itself must end the run with a result, not leave it
// waiting forever: everything without a result fails as `internal`.
function crash(e) {
  say(`scheduler error: ${message(e)}`)
  for (const id of IDS) finish(states.get(id), internalFailure(states.get(id), e))
}

function isMerged(id) {
  return DONE.has(id) || states.get(id)?.result?.status === 'merged'
}

// A pending workstream becomes eligible (`wanting`) once every dependency is merged, and
// `blocked` as soon as one dependency ends any other way.
function refresh(st) {
  if (st.phase !== 'pending') return
  const lost = st.deps.filter((d) => !isMerged(d) && states.get(d)?.result)
  if (lost.length) settle(st, { status: 'blocked', blockedBy: lost })
  else if (st.deps.every(isMerged)) {
    if (st.resume === 'merge') {
      // Validated in an earlier run: it needs no slot and no agent, only the merge queue. The
      // script still demands the check and verdict files for this SHA before it merges anything.
      st.resume = null
      enqueue(st, st.resumeSha)
    } else st.phase = 'wanting'
  }
}

// finish, then pass the news on: dependents become eligible or blocked, and enough failures
// trip the circuit breaker. The caller runs pump() afterwards, once, so that workstreams made
// eligible by one event are admitted by priority.
function settle(st, body) {
  if (st.result) return
  finish(st, body)
  for (const d of st.dependents) refresh(states.get(d))
  if (failures >= LIMITS.maxFailures) drain('circuit_breaker')
}

// Stop admitting. In-flight work finishes; everything that has no slot resolves `skipped`.
function drain(reason) {
  if (draining) return
  draining = reason
  say(`draining (${reason}): no new workstream is admitted; in-flight work finishes`)
  for (const id of IDS) {
    const st = states.get(id)
    if (st.phase === 'pending' || st.phase === 'wanting') finish(st, { status: 'skipped', reason })
  }
}

function internalFailure(st, e) {
  return { status: 'failed', kind: 'internal', attempts: st.attempts, error: message(e) }
}

// ---- Admission ------------------------------------------------------------------------------
// A workstream takes one slot plus every one of its exclusive ids at once, or nothing: it never
// holds a resource while it waits for another, so two workstreams cannot deadlock.

let freeSlots = CONCURRENCY
const held = new Set() // exclusive ids in use
let pumping = false
let pumpAgain = false

function pump() {
  // A release can land while a pass is running. Finish the pass, then run one more.
  if (pumping) { pumpAgain = true; return }
  pumping = true
  do {
    pumpAgain = false
    for (const st of ORDER) {
      if (draining || freeSlots === 0) break
      if (st.phase !== 'wanting') continue
      if (st.exclusive.some((x) => held.has(x))) continue // does not hold back the ones behind it
      grant(st)
    }
  } while (pumpAgain)
  pumping = false
}

function grant(st) {
  freeSlots--
  for (const x of st.exclusive) held.add(x)
  st.phase = 'running'
  let released = false
  st.release = () => {
    if (released) return // idempotent: a slot is never handed back twice
    released = true
    freeSlots++
    for (const x of st.exclusive) held.delete(x)
    pump()
  }
  runInSlot(st).catch(crash) // not awaited: it reports through settle() and the merge queue
}

// ---- Build and validate, inside a slot ------------------------------------------------------

function failAttempt(st, feedback, findings) {
  st.feedback = feedback
  st.findings = findings
  say(`${st.id} attempt ${st.attempts} failed: ${findings.join(' | ')}`)
}

// Build, then validate, until a validator passes a SHA or the builder runs are used up.
// Returns { sha } or { final: <result> }.
async function buildUntilValidated(st) {
  while (st.attempts < LIMITS.build) {
    st.attempts++
    const n = st.attempts
    if (st.resume === 'validate') {
      // An earlier run left a passing check and no verdict: the build is done, judge it.
      st.resume = null
    } else {
      const built = await agent(builderPrompt(st, n), agentOpts(`build:${st.id} a${n}`, 'build', BUILD, st.ws.build))
      if (!built) {
        failAttempt(st, { type: 'died' }, ['the builder agent died before it returned'])
        continue
      }
      if (built.status === 'needs_input') {
        return { final: { status: 'parked', kind: 'needs_input', attempts: n, questions: strings(built.questions) } }
      }
    }
    const verdict = await agent(validatorPrompt(st, n), agentOpts(`validate:${st.id} a${n}`, 'validate', VERDICT, st.ws.validate))
    if (!verdict) {
      failAttempt(st, { type: 'died' }, ['the validator agent died before it returned'])
      continue
    }
    const sha = typeof verdict.sha === 'string' ? verdict.sha.trim() : ''
    if (verdict.pass === true && sha) return { sha }
    // A pass that names no SHA cannot be merged: integrate needs the checked SHA.
    const findings = strings(verdict.findings)
    if (verdict.pass === true) findings.push('blocker | verdict | the validator passed without naming the checked SHA | sha was empty')
    if (findings.length === 0) findings.push('the validator failed the attempt and gave no findings')
    failAttempt(st, { type: 'findings', findings }, findings)
  }
  return { final: { status: 'failed', kind: 'attempts_exhausted', attempts: st.attempts, findings: st.findings } }
}

// One stay in a slot. An exception in here fails this workstream only.
async function runInSlot(st) {
  let sha = ''
  try {
    const step = await buildUntilValidated(st)
    // A final result is settled before the slot is handed on: when it trips the circuit
    // breaker, the freed slot must not admit one more workstream.
    if (step.final) settle(st, step.final)
    else sha = step.sha
  } catch (e) {
    settle(st, internalFailure(st, e))
  } finally {
    // Released before the merge queue: waiting to merge costs no slot and no exclusive id.
    st.release()
  }
  if (st.result) return
  try {
    enqueue(st, sha)
  } catch (e) {
    settle(st, internalFailure(st, e))
  }
}

// ---- Merge queue ----------------------------------------------------------------------------
// One `integrate` at a time. Whatever is queued when the previous call returns goes as one
// batch, oldest first, so one fast-gate run covers several workstreams.

const mergeQueue = []
let merging = false

function enqueue(st, sha) {
  if (integrationBroken) {
    finish(st, { status: 'skipped', reason: 'integration_broken' })
    return
  }
  st.sha = sha
  st.phase = 'queued'
  mergeQueue.push(st)
  if (!merging) {
    merging = true
    mergeLoop().catch(crash) // not awaited
  }
}

async function mergeLoop() {
  while (mergeQueue.length && !integrationBroken) {
    const batch = mergeQueue.splice(0, LIMITS.batch).sort((a, b) => natCmp(a.id, b.id))
    const command = `${CLI} integrate ${batch.map((st) => `${st.id}@${st.sha}`).join(' ')}`
    const res = await courier(command, `integrate:${batch.map((st) => st.id).join(',')}`, 'integrate')
    try {
      onBatchResult(batch, res)
    } catch (e) {
      for (const st of batch) settle(st, internalFailure(st, e))
    }
    pump() // one admission pass for everything this batch made eligible
  }
  merging = false
  for (const st of mergeQueue.splice(0)) finish(st, { status: 'skipped', reason: 'integration_broken' })
}

// Ask for a slot again. Builder runs are counted across rounds, so one that has none left fails here.
function readmit(st) {
  if (st.attempts >= LIMITS.build) {
    settle(st, { status: 'failed', kind: 'attempts_exhausted', attempts: st.attempts, findings: st.findings })
  } else if (draining) {
    finish(st, { status: 'skipped', reason: draining })
  } else {
    st.phase = 'wanting'
  }
}

function onRejected(st, rej, again) {
  const kind = String(rej.kind ?? 'unknown')
  const detail = rej.detail_path ? String(rej.detail_path) : ''
  if (kind === 'deferred') {
    // The call ran out of time before testing this one. Try again without using up a round.
    st.deferrals++
    if (st.deferrals > MAX_DEFERRALS) {
      settle(st, { status: 'parked', kind: 'integration_deferred', attempts: st.attempts, detail_path: detail })
    } else {
      again.push(st)
    }
    return
  }
  if (kind === 'no_passing_check' || kind === 'no_verdict' || kind === 'stale_sha') {
    // The script found no proof for this SHA: the same as a failed validation, in the same round.
    const findings = [`blocker | integrate | refused ${st.sha}: ${kind} | ${detail || 'no detail file'}`]
    st.feedback = { type: 'findings', findings }
    st.findings = findings
    readmit(st)
    return
  }
  // conflict, semantic (and any kind this template does not know): the next round, if one is left.
  st.findings = [`rejected at merge (${kind})${detail ? `: ${detail}` : ''}`]
  if (st.round >= LIMITS.integrate) {
    settle(st, { status: 'parked', kind: `integration_${kind}`, attempts: st.attempts, detail_path: detail })
    return
  }
  st.round++
  st.feedback = { type: 'rejected', kind, detail_path: detail }
  readmit(st)
}

function onBatchResult(batch, res) {
  const merged = new Set(strings(res.merged))
  const rejected = new Map()
  for (const r of Array.isArray(res.rejected) ? res.rejected : []) if (r && r.id) rejected.set(String(r.id), r)
  const again = [] // go back to the front of the queue, in order
  const unaccounted = []
  for (const st of batch) {
    if (merged.has(st.id)) settle(st, { status: 'merged', attempts: st.attempts })
    else if (rejected.has(st.id)) onRejected(st, rejected.get(st.id), again)
    else if (res.exit_code > 1) unaccounted.push(st)
    // Exit 0 or 1 and the candidate is in neither list: the copy was incomplete. `integrate`
    // is idempotent, so ask again, under the same cap as a deferral.
    else onRejected(st, { kind: 'deferred' }, again)
  }
  if (unaccounted.length) {
    // The command did not get as far as judging these: an environment error, not a rejection.
    envErrors++
    say(`integrate environment error ${envErrors} of ${MAX_ENV_ERRORS}: exit ${res.exit_code} (${res.kind})`)
    if (envErrors >= MAX_ENV_ERRORS) {
      integrationBroken = true
      drain('integration_broken')
      for (const st of [...unaccounted, ...again]) finish(st, { status: 'skipped', reason: 'integration_broken' })
      return
    }
  }
  mergeQueue.unshift(...unaccounted, ...again)
}

// ---- Run ------------------------------------------------------------------------------------

if (problems.length) return stopEarly('bad_args', { detail: problems.join('; ') })

const cycle = findCycle()
if (cycle.length) {
  say(`dependency cycle among ${cycle.join(', ')}: nothing was started`)
  return stopEarly('cycle', { ids: cycle })
}

// Workstreams listed as done are never built, even when they also appear in `workstreams`.
for (const id of IDS) if (DONE.has(id)) finish(states.get(id), { status: 'merged', attempts: 0 })

if (IDS.some((id) => !states.get(id).result)) {
  // Step 0: prove that a worktree can be created, provisioned and gated before any builder starts.
  const canary = await courier(`${CLI} doctor --canary`, 'canary', 'canary')
  if (canary.exit_code !== 0) {
    const reason = `canary_${canary.kind || 'failed'}`
    say(`canary failed (${reason}): no builder was started`)
    for (const id of IDS) finish(states.get(id), { status: 'skipped', reason })
    return stopEarly(reason, {
      draining: reason,
      detail_path: canary.detail_path ?? null,
      results: IDS.map((id) => states.get(id).result),
    })
  }
}

for (const id of IDS) refresh(states.get(id))
pump()

const results = await Promise.all(IDS.map((id) => states.get(id).outcome))

return {
  ok: results.every((r) => r.status === 'merged'),
  draining,
  output_tokens: spent() - TOKENS_AT_START,
  results,
}
