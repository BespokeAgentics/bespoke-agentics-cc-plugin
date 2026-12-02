// Run state. `events.jsonl` is the record: one line per transition, appended under a lock and
// stamped here (the Workflow that drives a run has no clock). `state.json` is a view of it that
// any command can rebuild. Only swarm.mjs writes either file.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withLock } from './lock.mjs'
import {
  ensureDir, isoOf, nowMs, readJson, refuse, writeJsonAtomic,
} from './util.mjs'

export const STATE_SCHEMA = 'swarm-state/1'

// Workstream statuses. `merged`, `failed`, `parked`, `blocked` and `skipped` are final for a run.
export const WS_STATUS = [
  'pending', 'building', 'checked', 'validated', 'rejected',
  'merged', 'failed', 'parked', 'blocked', 'skipped',
]
export const FINAL_STATUS = new Set(['merged', 'failed', 'parked', 'blocked', 'skipped'])

// Every file in a run directory, named once.
export function paths(runDir) {
  return {
    runDir,
    intake: join(runDir, 'intake.json'),
    facts: join(runDir, 'repo-facts.json'),
    grounding: join(runDir, 'grounding.json'),
    baseline: join(runDir, 'baseline.json'),
    draft: join(runDir, 'tasking-plan.draft.json'),
    notes: join(runDir, 'decomposition-notes.md'),
    plan: join(runDir, 'tasking-plan.json'),
    checkReport: join(runDir, 'check-report.json'),
    criticView: join(runDir, 'critic-view.json'),
    critique: join(runDir, 'critique.json'),
    approval: join(runDir, 'approval.json'),
    briefs: join(runDir, 'briefs'),
    brief: (id) => join(runDir, 'briefs', `${id}.md`),
    validateBrief: (id) => join(runDir, 'briefs', `${id}.validate.md`),
    preflight: join(runDir, 'preflight.json'),
    workflowArgs: join(runDir, 'workflow-args.json'),
    guardBase: join(runDir, 'guard-base.json'),
    events: join(runDir, 'events.jsonl'),
    state: join(runDir, 'state.json'),
    wsDir: (id) => join(runDir, 'ws', id),
    metrics: join(runDir, 'metrics.json'),
    report: join(runDir, 'report.md'),
    // One level up: shared by every run in the project.
    history: join(runDir, '..', 'history.jsonl'),
    calibration: join(runDir, '..', 'calibration.json'),
  }
}

export function loadPlan(runDir) {
  const p = paths(runDir).plan
  if (!existsSync(p)) throw refuse('no_plan', `no tasking-plan.json in ${runDir}; run "plan check --fill" first`)
  return readJson(p)
}

function blankWs() {
  return {
    status: 'pending', kind: null, slot: null, wt: null, branch: null, base_sha: null,
    checks: 0, checked_sha: null, verdict_sha: null, integration_commit: null,
    rounds: 0, interrupts: 0, detail_path: null,
  }
}

export function blankState() {
  return {
    schema: STATE_SCHEMA, slug: null, project_root: null, base_sha: null, base_ref: null,
    integration_ref: null, integration_sha: null, provision: null,
    run: { status: 'planned', started_ms: null, finished_ms: null, drained: null },
    workstreams: {},
  }
}

const LATE_EVENTS = new Set(['check', 'verdict', 'rejected', 'synced', 'ws_interrupted', 'ws_final'])

// The reducer. Pure: the same events always give the same state.
export function applyEvent(state, ev) {
  const ws = ev.ws ? (state.workstreams[ev.ws] ??= blankWs()) : null
  // A merge is a fact on the integration branch. A check, verdict or rejection that arrives late
  // (a slow agent, a replayed command) never moves a merged workstream back.
  if (ws && ws.status === 'merged' && LATE_EVENTS.has(ev.ev)) return state
  switch (ev.ev) {
    case 'run_initialized':
      // `?? null` everywhere: a field left undefined would vanish when the view is written to
      // JSON, and the in-memory state would no longer equal the state read back from disk.
      Object.assign(state, {
        slug: ev.slug ?? null, project_root: ev.project_root ?? null, base_sha: ev.base_sha ?? null,
        base_ref: ev.base_ref ?? null, integration_ref: ev.integration_ref ?? null,
        integration_sha: ev.base_sha ?? null, provision: ev.provision ?? null,
      })
      for (const id of ev.workstreams ?? []) state.workstreams[id] ??= blankWs()
      state.run.status = 'initialized'
      break
    case 'run_started':
      state.run.status = 'running'
      state.run.started_ms ??= ev.t
      break
    case 'run_paused': state.run.status = 'paused'; break
    case 'run_resumed': state.run.status = 'running'; break
    case 'run_finished':
      state.run.status = 'finished'
      state.run.finished_ms = ev.t
      state.run.drained = ev.drained ?? null
      break
    case 'ws_started':
      Object.assign(ws, {
        status: 'building', kind: null, wt: ev.wt ?? null, branch: ev.branch ?? null,
        slot: ev.slot ?? null, base_sha: ev.base_sha ?? null,
      })
      break
    case 'ws_interrupted':
      ws.interrupts += 1
      ws.status = 'building'
      break
    case 'check':
      ws.checks = ev.n ?? ws.checks + 1
      ws.detail_path = ev.detail_path ?? null
      if (ev.pass) Object.assign(ws, { status: 'checked', checked_sha: ev.sha ?? null, kind: null })
      else Object.assign(ws, { status: 'building', kind: ev.kind ?? null })
      break
    case 'verdict':
      if (ev.pass) Object.assign(ws, { status: 'validated', verdict_sha: ev.sha ?? null, kind: null })
      else Object.assign(ws, { status: 'building', kind: 'validator' })
      break
    case 'rejected':
      Object.assign(ws, { status: 'rejected', kind: ev.kind ?? null, detail_path: ev.detail_path ?? null })
      break
    case 'synced':
      Object.assign(ws, { status: 'building', checked_sha: null, verdict_sha: null, base_sha: ev.base_sha ?? ws.base_sha })
      ws.rounds += 1
      break
    case 'integrated':
      Object.assign(ws, { status: 'merged', kind: null, integration_commit: ev.commit ?? null })
      state.integration_sha = ev.integration_sha ?? state.integration_sha
      break
    case 'ws_final':
      // A merge is a fact on the branch; a late "failed" from the driver never overwrites it.
      if (ws.status !== 'merged') Object.assign(ws, { status: ev.status, kind: ev.kind ?? null })
      break
    case 'reconciled':
      Object.assign(ws, ev.set ?? {})
      break
    default:
      // Run-level facts (baseline, canary, flaky_gate, integrate_started, final_gate, cleanup ...)
      // live in the log only.
      break
  }
  return state
}

export function readEvents(runDir) {
  const p = paths(runDir).events
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}

export function rebuildState(runDir) {
  return readEvents(runDir).reduce(applyEvent, blankState())
}

export function readState(runDir) {
  const p = paths(runDir).state
  return existsSync(p) ? readJson(p) : rebuildState(runDir)
}

// appendEvent(runDir, {ev, ws?, ...}) -> the new state. The append and the view update happen under
// one lock, so twenty concurrent callers leave twenty well-formed lines and a parseable view.
export function appendEvent(runDir, event) {
  ensureDir(runDir)
  return withLock(runDir, 'state', () => {
    const t = nowMs()
    const full = { t, ts: isoOf(t), ...event }
    const p = paths(runDir)
    const state = existsSync(p.state) ? readJson(p.state) : rebuildState(runDir)
    appendFileSync(p.events, `${JSON.stringify(full)}\n`)
    applyEvent(state, full)
    writeJsonAtomic(p.state, state)
    return state
  })
}

export function wsState(state, id) {
  const ws = state.workstreams[id]
  if (!ws) throw refuse('unknown_ws', `workstream ${id} is not part of this run`)
  return ws
}
