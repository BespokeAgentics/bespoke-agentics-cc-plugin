// `report`: what the run measured, next to what the plan predicted.
//
// Every measured number comes from events.jsonl alone, so the report can be recomputed at any time
// and two runs of the command give the same file. The plan supplies only the predictions and each
// workstream's size, kind and risk.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { withLock } from './lock.mjs'
import {
  applyEvent, blankState, loadPlan, paths, readEvents,
} from './state.mjs'
import {
  bad, ensureDir, natCmp, refuse, writeFileAtomic, writeJsonAtomic,
} from './util.mjs'

export const METRICS_SCHEMA = 'swarm-metrics/1'

const round2 = (n) => Math.round(n * 100) / 100
const minutes = (ms) => round2(ms / 60000)

// The intervals when nothing was running: from a pause or a finish to the next resume or start.
// Clipped to [start, end]; a pause that never ended runs to `end`.
//
// A scheduler that is killed (TaskStop, a closed session, a crash) writes no pause event. Its
// resume is then the only sign that it stopped, and when it stopped is not recorded. The stretch
// from the last event before that resume to the resume is taken as inactive: the scheduler was
// alive at that event, and nothing it did afterwards reached the log. Work in flight after that
// event is therefore not counted, which the report says. `unrecorded` counts those stops.
function inactiveIntervals(events, start, end) {
  const clip = ([a, b]) => [Math.max(a, start), Math.min(b, end)]
  const real = ([a, b]) => b > a
  const out = []
  const inferred = []
  let stops = 0
  let open = null
  let prev = null
  for (const e of events) {
    if ((e.ev === 'run_paused' || e.ev === 'run_finished') && open === null) open = e.t
    else if ((e.ev === 'run_resumed' || e.ev === 'run_started') && open !== null) {
      out.push([open, e.t])
      open = null
    } else if (e.ev === 'run_resumed' && prev !== null && prev.t >= start) {
      out.push([prev.t, e.t])
      inferred.push([prev.t, e.t])
      // A resume repeated before the scheduler is relaunched extends the same stop.
      if (prev.ev !== 'run_resumed') stops += 1
    }
    prev = e
  }
  if (open !== null) out.push([open, end])
  return {
    intervals: out.map(clip).filter(real),
    unrecorded: { stops, ms: inferred.map(clip).filter(real).reduce((sum, [a, b]) => sum + (b - a), 0) },
  }
}

// computeMetrics(events, plan) -> the metrics object. Pure.
export function computeMetrics(events, plan) {
  const state = events.reduce(applyEvent, blankState())
  const first = events.find((e) => e.ev === 'run_started') ?? events[0]
  const start = first.t
  // The run is finished when a run_finished is not followed by another start or resume.
  let finishAt = null
  for (const e of events) {
    if (e.ev === 'run_finished') finishAt = e.t
    else if (e.ev === 'run_started' || e.ev === 'run_resumed') finishAt = null
  }
  const end = Math.max(start, finishAt ?? events[events.length - 1].t)
  const { intervals: inactive, unrecorded } = inactiveIntervals(events, start, end)
  // Time between two instants with the paused stretches taken out, so a workstream that sat
  // through a pause is not charged for it. Wall-clock and agent time then share one clock.
  const active = (a, b) => {
    const lo = Math.max(a, start)
    const hi = Math.min(b, end)
    if (hi <= lo) return 0
    let paused = 0
    for (const [s, e] of inactive) paused += Math.max(0, Math.min(hi, e) - Math.max(lo, s))
    return hi - lo - paused
  }
  const wallMs = end - start
  const activeWallMs = active(start, end)

  const estimates = plan.computed?.estimates ?? {}
  const planWs = new Map((plan.workstreams ?? []).map((w) => [w.id, w]))
  const ids = [...new Set([...planWs.keys(), ...Object.keys(state.workstreams)])].sort(natCmp)
  const perWs = new Map(ids.map((id) => [id, {
    buildMs: 0, validateMs: 0, waitMs: 0, checks: 0, verdicts: 0, started: false,
    buildFrom: null, checkedAt: null, validatedAt: null, mergedAt: null,
  }]))

  for (const e of events) {
    const w = e.ws ? perWs.get(e.ws) : null
    if (!w) continue
    switch (e.ev) {
      case 'ws_started':
        w.started = true
        // A repeated `start` does not restart the clock, and one that arrives while the work is
        // being validated or waiting to merge does not open a build.
        if (w.checkedAt === null && w.validatedAt === null && w.mergedAt === null) w.buildFrom ??= e.t
        break
      case 'ws_interrupted':
        // The time the process was down is unknown, so the clock restarts at the resume.
        w.buildFrom = e.t
        break
      case 'check':
        w.checks += 1
        w.started = true
        if (e.pass) {
          // A failing check does not stop the clock: the builder worked from the start of the
          // build to the check that passed. A second pass with no verdict between is more building.
          const from = w.buildFrom ?? w.checkedAt
          if (from !== null) w.buildMs += active(from, e.t)
          w.buildFrom = null
          w.checkedAt = e.t
        } else if (w.buildFrom === null) {
          // No build was open: the builder kept working after a pass, or the start was not logged.
          w.buildFrom = w.checkedAt ?? e.t
          w.checkedAt = null
        }
        break
      case 'verdict':
        w.verdicts += 1
        if (w.checkedAt !== null) { w.validateMs += active(w.checkedAt, e.t); w.checkedAt = null }
        if (e.pass) w.validatedAt = e.t
        else w.buildFrom = e.t
        break
      case 'rejected':
        if (w.validatedAt !== null) { w.waitMs += active(w.validatedAt, e.t); w.validatedAt = null }
        w.checkedAt = null
        w.buildFrom = e.t
        break
      case 'synced':
        w.checkedAt = null
        w.validatedAt = null
        w.buildFrom = e.t // the wait between a rejection and the resync is not building
        break
      case 'integrated':
        if (w.validatedAt !== null) { w.waitMs += active(w.validatedAt, e.t); w.validatedAt = null }
        w.mergedAt = e.t
        break
      default:
        break
    }
  }

  let agentMs = 0
  let buildMs = 0
  let validateMs = 0
  let waitMs = 0
  const workstreams = ids.map((id) => {
    const w = perWs.get(id)
    const st = state.workstreams[id] ?? { status: 'pending', kind: null, rounds: 0, detail_path: null }
    const p = planWs.get(id) ?? {}
    const workMs = w.buildMs + w.validateMs
    agentMs += workMs
    buildMs += w.buildMs
    validateMs += w.validateMs
    waitMs += w.waitMs
    const p50 = estimates[id]?.p50 ?? null
    return {
      id,
      title: p.title ?? null,
      status: st.status,
      why: st.kind ?? null,
      detail_path: st.detail_path ?? null,
      size: p.size ?? null,
      kind: p.kind ?? null,
      risk: p.risk ?? null,
      build_model: plan.computed?.tiers?.[id]?.build?.model ?? null,
      // One attempt per validator verdict; a workstream that started and has none yet is on its first.
      attempts: w.verdicts || (w.started ? 1 : 0),
      checks: w.checks,
      rounds: st.rounds ?? 0,
      build_minutes: minutes(w.buildMs),
      validate_minutes: minutes(w.validateMs),
      merge_wait_minutes: minutes(w.waitMs),
      estimate_p50: p50,
      estimate_ratio: p50 > 0 && workMs > 0 ? round2(workMs / 60000 / p50) : null,
      merged_ms: w.mergedAt,
    }
  })

  const schedule = plan.computed?.schedule ?? {}
  const row = (schedule.table ?? []).find((r) => r.k === schedule.chosen_k) ?? null
  const activeWallMinutes = activeWallMs / 60000
  const timeInState = {
    building: minutes(buildMs), validating: minutes(validateMs), waiting_to_merge: minutes(waitMs),
  }
  const largest = Object.entries({ building: buildMs, validating: validateMs, waiting_to_merge: waitMs })
    .sort((a, b) => b[1] - a[1])[0]
  const counts = {}
  for (const w of workstreams) counts[w.status] = (counts[w.status] ?? 0) + 1
  const finalGate = [...events].reverse().find((e) => e.ev === 'final_gate') ?? null

  return {
    schema: METRICS_SCHEMA,
    slug: plan.run?.slug ?? state.slug,
    run: { status: state.run.status, finished: finishAt !== null, started_ms: start, ended_ms: end },
    wall_minutes: minutes(wallMs),
    active_wall_minutes: minutes(activeWallMs),
    paused_minutes: minutes(wallMs - activeWallMs),
    // Stops the scheduler did not record (it was killed), and the minutes counted as paused for them.
    unrecorded_stops: unrecorded.stops,
    unrecorded_stop_minutes: minutes(unrecorded.ms),
    agent_minutes: minutes(agentMs),
    measured_speedup: activeWallMs > 0 ? round2(agentMs / activeWallMs) : 0,
    claimed_speedup: activeWallMs > 0 && schedule.sequential_p50 > 0 ? round2(schedule.sequential_p50 / activeWallMinutes) : 0,
    predicted: {
      chosen_k: schedule.chosen_k ?? null,
      wall_p50: row?.wall_p50 ?? null,
      wall_p90: row?.wall_p90 ?? null,
      speedup: row?.speedup ?? null,
      sequential_p50: schedule.sequential_p50 ?? null,
      bottleneck: schedule.bottleneck?.kind ?? null,
      calibration_label: plan.computed?.calibration?.label ?? null,
    },
    time_in_state: timeInState,
    measured_bottleneck: largest[1] > 0 ? largest[0] : null,
    flaky_gates: events.filter((e) => e.ev === 'flaky_gate').length,
    final_gate: finalGate ? { pass: !!finalGate.pass, failed: finalGate.failed ?? null, first_bad_ws: finalGate.first_bad_ws ?? null } : null,
    counts,
    workstreams,
  }
}

const cell = (v) => (v === null || v === undefined || v === '' ? '-' : String(v).replace(/\|/g, '\\|').replace(/\s+/g, ' '))
const table = (head, rows) => [
  `| ${head.join(' | ')} |`,
  `| ${head.map(() => '---').join(' | ')} |`,
  ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
].join('\n')
const STATE_LABEL = { building: 'Building', validating: 'Validating', waiting_to_merge: 'Waiting to merge' }

export function renderReport(m) {
  const total = m.workstreams.length
  const mergedCount = m.counts.merged ?? 0
  const notMerged = m.workstreams.filter((w) => w.status !== 'merged')
  const stateTotal = m.time_in_state.building + m.time_in_state.validating + m.time_in_state.waiting_to_merge
  const share = (v) => (stateTotal > 0 ? `${Math.round((v / stateTotal) * 100)}%` : '-')
  const label = m.predicted.calibration_label ?? 'uncalibrated estimate'
  const lines = [
    `# Swarm run report: ${m.slug}`,
    '',
    `The run ${m.run.finished ? 'is finished' : 'is not finished'}. ${mergedCount} of ${total} workstreams merged.`,
    '',
    '## Speed',
    '',
    table(['Measure', 'Value'], [
      ['Wall-clock', `${m.wall_minutes} min`],
      ['Wall-clock with pauses excluded', `${m.active_wall_minutes} min`],
      ['Agent time (building plus validating, all workstreams)', `${m.agent_minutes} min`],
      ['**Measured speedup** (agent-time divided by wall-clock)', `${m.measured_speedup}x`],
      ['**Claimed speedup** (the planner\'s sequential estimate divided by wall-clock; estimate, not measured)', `${m.claimed_speedup}x`],
    ]),
    '',
    'Both speedups use the wall-clock with pauses excluded.',
    ...(m.unrecorded_stops > 0 ? [
      `The scheduler stopped ${m.unrecorded_stops} ${m.unrecorded_stops === 1 ? 'time' : 'times'} without recording it. `
      + `The ${m.unrecorded_stop_minutes} min between the last recorded event and ${m.unrecorded_stops === 1 ? 'the resume' : 'each resume'} are counted as paused; `
      + 'work an agent did in that stretch is not counted.',
    ] : []),
    'The measured speedup counts only time that agents spent building and validating.',
    `The claimed speedup depends on the planner's sequential estimate of ${cell(m.predicted.sequential_p50)} min (${label}).`,
    '',
    '## Predicted against measured',
    '',
    table(['Number', 'Predicted', 'Measured'], [
      ['Swarm size (k)', m.predicted.chosen_k, null],
      ['Wall-clock, p50 (min)', m.predicted.wall_p50, m.active_wall_minutes],
      ['Wall-clock, pessimistic scenario (min)', m.predicted.wall_p90, null],
      ['Work if run one at a time (min)', m.predicted.sequential_p50, m.agent_minutes],
      ['Speedup', m.predicted.speedup, m.measured_speedup],
      ['Bottleneck', m.predicted.bottleneck, m.measured_bottleneck],
    ]),
    '',
    `Predictions are labelled "${label}".`,
    '',
    '## Where the time went',
    '',
    table(['State', 'Minutes', 'Share'], Object.entries(m.time_in_state).map(([k, v]) => [STATE_LABEL[k], v, share(v)])),
    '',
    m.measured_bottleneck
      ? `Measured bottleneck: ${STATE_LABEL[m.measured_bottleneck].toLowerCase()}.`
      : 'No workstream time was measured.',
    `Flaky gate reruns: ${m.flaky_gates}.`,
    '',
    '## Workstreams',
    '',
    table(
      ['Id', 'Title', 'Status', 'Attempts', 'Checks', 'Resyncs', 'Build min', 'Validate min', 'Merge wait min', 'Estimate p50', 'Measured / estimate'],
      m.workstreams.map((w) => [
        w.id, w.title, w.status, w.attempts, w.checks, w.rounds,
        w.build_minutes, w.validate_minutes, w.merge_wait_minutes, w.estimate_p50, w.estimate_ratio,
      ]),
    ),
    '',
    'Attempts counts validator verdicts. Resyncs counts how often the workstream took in the integration branch after a rejection. Minutes exclude paused time.',
    '',
    '## Not merged',
    '',
    notMerged.length
      ? table(['Id', 'Status', 'Why', 'Detail file'], notMerged.map((w) => [w.id, w.status, w.why, w.detail_path]))
      : 'Every workstream merged.',
    '',
    '## Final gate',
    '',
    m.final_gate === null
      ? 'The final gate has not run.'
      : m.final_gate.pass
        ? 'The final gate passed on the integration branch.'
        : `The final gate failed at ${cell(m.final_gate.failed)}. First bad workstream: ${cell(m.final_gate.first_bad_ws)}.`,
    '',
  ]
  return lines.join('\n')
}

// One line per merged workstream, once per (slug, ws): the input `calibrate` reads.
function appendHistory(runDir, m) {
  const file = paths(runDir).history
  ensureDir(dirname(file))
  return withLock(runDir, 'report', () => {
    const seen = new Set()
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { const j = JSON.parse(line); seen.add(`${j.slug}\u0000${j.ws}`) } catch { /* a damaged line is not a key */ }
      }
    }
    let added = 0
    for (const w of m.workstreams) {
      if (w.status !== 'merged' || seen.has(`${m.slug}\u0000${w.id}`)) continue
      appendFileSync(file, `${JSON.stringify({
        slug: m.slug, ws: w.id, size: w.size, kind: w.kind, risk: w.risk, build_model: w.build_model,
        checks: w.checks, build_minutes: w.build_minutes, validate_minutes: w.validate_minutes,
        t: w.merged_ms, // when it merged, not when the report ran: a rerun writes the same line
      })}\n`)
      added += 1
    }
    return added
  })
}

function report(ctx) {
  if (!ctx.runDir) throw bad('no_run', 'report needs --run <run-dir>')
  if (ctx.argv.length) throw bad('unknown_flag', `report takes no arguments: ${ctx.argv.join(' ')}`)
  const runDir = ctx.runDir
  const plan = loadPlan(runDir)
  const events = readEvents(runDir)
  if (!events.length) throw refuse('no_events', `no events in ${runDir}; nothing has run yet`)
  const metrics = computeMetrics(events, plan)
  const p = paths(runDir)
  writeJsonAtomic(p.metrics, metrics)
  writeFileAtomic(p.report, renderReport(metrics))
  const historyAdded = appendHistory(runDir, metrics)
  return {
    path: p.report,
    metrics_path: p.metrics,
    wall_minutes: metrics.wall_minutes,
    active_wall_minutes: metrics.active_wall_minutes,
    agent_minutes: metrics.agent_minutes,
    measured_speedup: metrics.measured_speedup,
    claimed_speedup: metrics.claimed_speedup,
    predicted_wall_p50: metrics.predicted.wall_p50,
    history_added: historyAdded,
  }
}

export const commands = { report }
