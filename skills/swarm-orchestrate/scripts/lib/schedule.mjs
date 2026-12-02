// schedule.mjs: the schedule simulator that sizes the swarm (references/sizing.md).
//
// Pure functions: no I/O, no clock, no randomness. The same input always gives the same output.
// The policy simulated here is the one assets/workflow-templates/swarm-dag.mjs runs. The shared
// vectors in evals/fixtures/schedule-vectors.json pin the two together.
//
// Workstream arrays: [{ id, deps: [ids], exclusive: [ids], work: minutes, overhead: minutes }]
//   work      slot time: setup + build x attempts + gates + validate
//   overhead  the part of `work` that is setup, gates and validation
//
// Time. Callers pass minutes. Inside, every duration is a whole number of millionths of a minute,
// so sums are exact and two events tie only when they really fall on the same instant.
// `priorities`, `simulate` and `lowerBound` return those exact values in minutes. `sizeSwarm`
// rounds what it reports to one decimal (speedup and efficiency to two).
import { natCmp } from './util.mjs'

const UNITS_PER_MINUTE = 1e6
const toUnits = (minutes) => Math.round(minutes * UNITS_PER_MINUTE)
const toMinutes = (units) => units / UNITS_PER_MINUTE
const round1 = (minutes) => Math.round(minutes * 10) / 10
const round2 = (x) => Math.round(x * 100) / 100

function duration(value, name) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a number of minutes, zero or more`)
  }
  return toUnits(n)
}

function wholeNumber(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number, 1 or more`)
  return value
}

// Validate the workstreams and index them. Throws a plain Error on a duplicate id, an unknown
// dependency or a cycle: the plan checker reports those to the planner long before this runs.
function graph(workstreams) {
  if (!Array.isArray(workstreams)) throw new Error('workstreams must be an array')
  const nodes = new Map()
  for (const w of workstreams) {
    const id = String(w?.id ?? '')
    if (!id) throw new Error('a workstream has no id')
    if (nodes.has(id)) throw new Error(`duplicate workstream id: ${id}`)
    nodes.set(id, {
      id,
      deps: [...new Set((w.deps ?? []).map(String))].sort(natCmp),
      exclusive: [...new Set((w.exclusive ?? []).map(String))],
      work: duration(w.work, `${id}: work`),
      overhead: duration(w.overhead ?? 0, `${id}: overhead`),
      dependents: [],
    })
  }
  const ids = [...nodes.keys()].sort(natCmp)
  for (const id of ids) {
    for (const dep of nodes.get(id).deps) {
      if (!nodes.has(dep)) throw new Error(`${id} depends on unknown workstream ${dep}`)
      nodes.get(dep).dependents.push(id)
    }
  }
  // Topological order (Kahn). The ready list is kept in natural id order, so the order is stable.
  const waitingOn = new Map(ids.map((id) => [id, nodes.get(id).deps.length]))
  const ready = ids.filter((id) => waitingOn.get(id) === 0)
  const topo = []
  while (ready.length) {
    const id = ready.shift()
    topo.push(id)
    for (const d of nodes.get(id).dependents) {
      waitingOn.set(d, waitingOn.get(d) - 1)
      if (waitingOn.get(d) === 0) {
        ready.push(d)
        ready.sort(natCmp)
      }
    }
  }
  if (topo.length < ids.length) {
    const stuck = ids.filter((id) => !topo.includes(id))
    throw new Error(`dependency cycle among: ${stuck.join(', ')}`)
  }
  return { nodes, ids, topo }
}

// Rule 2: a workstream's priority is its work plus the largest priority among its dependents.
function priorityUnits(g) {
  const prio = new Map()
  for (const id of [...g.topo].reverse()) {
    const node = g.nodes.get(id)
    let longest = 0
    for (const d of node.dependents) longest = Math.max(longest, prio.get(d))
    prio.set(id, node.work + longest)
  }
  return prio
}

// The widest topological level: level 0 has no dependencies, every other workstream sits one
// level below its deepest dependency. No more than this many are ever eligible at one depth.
function widestLevel(g) {
  const level = new Map()
  const counts = new Map()
  for (const id of g.topo) {
    let lv = 0
    for (const dep of g.nodes.get(id).deps) lv = Math.max(lv, level.get(dep) + 1)
    level.set(id, lv)
    counts.set(lv, (counts.get(lv) ?? 0) + 1)
  }
  return Math.max(0, ...counts.values())
}

function lowerBoundUnits(g, mergeUnits) {
  const best = new Map()
  const prev = new Map()
  let end = null
  for (const id of g.topo) {
    const node = g.nodes.get(id)
    let before = 0
    let via = null
    for (const dep of node.deps) {
      if (via === null || best.get(dep) > before) {
        before = best.get(dep)
        via = dep
      }
    }
    best.set(id, before + node.work + mergeUnits)
    prev.set(id, via)
    if (end === null || best.get(id) > best.get(end) || (best.get(id) === best.get(end) && natCmp(id, end) < 0)) {
      end = id
    }
  }
  const path = []
  for (let id = end; id !== null && id !== undefined; id = prev.get(id)) path.unshift(id)
  return { units: end === null ? 0 : best.get(end), path }
}

// The discrete-event simulation of sizing.md rules 1-7, in integer units.
function simulateUnits(g, k, mergeUnits, batchSize) {
  const prio = priorityUnits(g)
  // Rule 3: eligible workstreams are considered in this order at every admission pass.
  const order = [...g.ids].sort((a, b) => prio.get(b) - prio.get(a) || natCmp(a, b))

  const unmergedDeps = new Map(g.ids.map((id) => [id, g.nodes.get(id).deps.length]))
  const eligible = new Set(g.ids.filter((id) => unmergedDeps.get(id) === 0)) // eligible, not started
  const slotBusy = new Array(k).fill(false)
  const held = new Set() // exclusive ids in use
  const running = [] // { id, end, slot }
  const queue = [] // merge queue, oldest first: { id, since }
  let batch = null // { end, ids }
  const blocked = new Map() // id -> { since, cause }: what stopped it at the last admission pass
  const rows = new Map() // id -> timeline row, in start order
  const waits = { slot: 0, merge: 0, exclusive: new Map() }
  for (const id of g.ids) for (const x of g.nodes.get(id).exclusive) waits.exclusive.set(x, 0)

  let t = 0
  let mergedCount = 0
  for (;;) {
    // Rule 6, first: a merge batch ends. Its workstreams are merged; dependents become eligible.
    if (batch && batch.end === t) {
      for (const id of batch.ids) {
        rows.get(id).merged = t
        mergedCount++
        for (const d of g.nodes.get(id).dependents) {
          unmergedDeps.set(d, unmergedDeps.get(d) - 1)
          if (unmergedDeps.get(d) === 0) eligible.add(d)
        }
      }
      batch = null
    }
    // Second: work ends. Release the slot and the exclusive ids, then join the merge queue.
    const ended = running.filter((r) => r.end === t).sort((a, b) => natCmp(a.id, b.id))
    for (const r of ended) {
      running.splice(running.indexOf(r), 1)
      slotBusy[r.slot] = false
      for (const x of g.nodes.get(r.id).exclusive) held.delete(x)
      queue.push({ id: r.id, since: t })
    }
    // Third: a new batch forms when the merge server is idle. Oldest first, up to the batch size.
    if (!batch && queue.length) {
      const taken = queue.splice(0, batchSize)
      for (const q of taken) waits.merge += t - q.since
      batch = { end: t + mergeUnits, ids: taken.map((q) => q.id) }
    }
    // Fourth: admissions, in priority order. One that cannot start does not hold back the rest.
    for (const id of order) {
      if (!eligible.has(id)) continue
      const node = g.nodes.get(id)
      const was = blocked.get(id)
      if (was) {
        // Charge the time since the last pass to what blocked it then.
        if (was.cause === null) waits.slot += t - was.since
        else waits.exclusive.set(was.cause, waits.exclusive.get(was.cause) + (t - was.since))
        blocked.delete(id)
      }
      const heldId = node.exclusive.find((x) => held.has(x))
      const slot = slotBusy.indexOf(false)
      if (heldId === undefined && slot !== -1) {
        eligible.delete(id)
        slotBusy[slot] = true
        for (const x of node.exclusive) held.add(x)
        running.push({ id, end: t + node.work, slot })
        rows.set(id, { ws: id, slot: slot + 1, start: t, end: t + node.work, merged: null })
      } else {
        // A held exclusive id is named before a missing slot: it is the more specific cause.
        blocked.set(id, { since: t, cause: heldId === undefined ? null : heldId })
      }
    }
    if (mergedCount === g.ids.length) break
    let next = batch ? batch.end : Infinity
    for (const r of running) next = Math.min(next, r.end)
    if (next === Infinity) throw new Error('schedule stalled: nothing is running and work remains')
    t = next
  }

  let work = 0
  for (const id of g.ids) work += g.nodes.get(id).work
  return { makespan: t, timeline: [...rows.values()], idle: k * t - work, waits }
}

function publicRun(run, toOut) {
  const exclusive = {}
  for (const x of [...run.waits.exclusive.keys()].sort(natCmp)) exclusive[x] = toOut(run.waits.exclusive.get(x))
  return {
    makespan: toOut(run.makespan),
    timeline: run.timeline.map((r) => ({
      ws: r.ws, slot: r.slot, start: toOut(r.start), end: toOut(r.end), merged: toOut(r.merged),
    })),
    idle_slot_minutes: toOut(run.idle),
    waits: { slot: toOut(run.waits.slot), merge: toOut(run.waits.merge), exclusive },
  }
}

function mergeSpec(merge) {
  return {
    units: duration(merge?.minutes, 'merge.minutes'),
    batch: wholeNumber(merge?.batch, 'merge.batch'),
  }
}

// priorities(workstreams) -> { [id]: minutes }
// A workstream's work plus the largest priority among the workstreams that depend on it: the
// length of the longest remaining path. Higher starts first; ties go to natural id order.
export function priorities(workstreams) {
  const g = graph(workstreams)
  const prio = priorityUnits(g)
  const out = {}
  for (const id of g.ids) out[id] = toMinutes(prio.get(id))
  return out
}

// simulate({ workstreams, k, merge: { minutes, batch } })
//   -> { makespan, timeline: [{ ws, slot, start, end, merged }], idle_slot_minutes,
//        waits: { slot, merge, exclusive: { [id]: minutes } } }
//
// timeline           one row per workstream, in start order. `slot` counts from 1 (the lowest
//                    free slot is taken). `end` is when its work ends; `merged` is when its
//                    merge batch ends.
// idle_slot_minutes  k x makespan minus all work: slot time in which no workstream ran.
// waits              workstream-minutes spent waiting, by cause. At every admission pass in which
//                    an eligible workstream does not start, the time until the next pass is
//                    charged to the first of its exclusive ids that is held, or to `slot` when
//                    none is held and no slot is free. `merge` is the time between a workstream's
//                    work ending and its batch starting.
// At an exact tie, workstreams whose work ends at the same instant join the merge queue in
// natural id order.
export function simulate({ workstreams, k, merge }) {
  const g = graph(workstreams)
  const m = mergeSpec(merge)
  return publicRun(simulateUnits(g, wholeNumber(k, 'k'), m.units, m.batch), toMinutes)
}

// lowerBound({ workstreams, merge }) -> { minutes, path: [ids] }
// The longest path through the graph, where each workstream on it costs its work plus one merge.
// No swarm size finishes sooner: a dependent starts only after its dependency's batch has ended.
export function lowerBound({ workstreams, merge }) {
  const bound = lowerBoundUnits(graph(workstreams), mergeSpec(merge).units)
  return { minutes: toMinutes(bound.units), path: bound.path }
}

// What a faster run would need, at the chosen k. Decided in the order of the table in sizing.md.
function findBottleneck({ g, run, bound, k, ceiling, cap, width }) {
  // 1. The graph itself sets the pace.
  if (bound.units >= 0.8 * run.makespan) {
    let heaviest = null
    for (const id of bound.path) {
      if (heaviest === null || g.nodes.get(id).work > g.nodes.get(heaviest).work) heaviest = id
    }
    return { kind: 'critical_path', detail: heaviest ?? '' }
  }
  // 2. More than half of all work is setup, gates and validation.
  let work = 0
  let overhead = 0
  for (const id of g.ids) {
    work += g.nodes.get(id).work
    overhead += g.nodes.get(id).overhead
  }
  if (overhead > 0.5 * work) {
    return {
      kind: 'overhead',
      detail: `${Math.round((overhead / work) * 100)}% of work is setup, gates and validation`,
    }
  }
  // 3-5. The largest wait. Ties go to the earlier candidate. Below the ceiling a larger k was
  // simulated and did not help, so slot waits compete only when k is at the ceiling.
  const slotDetail = () => {
    const mins = round1(toMinutes(run.waits.slot))
    const why = cap < width ? `the cap of ${cap} is below the widest level of ${width}` : `the widest level is ${width}`
    return `k=${k}: ${why}; ${mins} min waiting for a slot`
  }
  const candidates = [{ kind: 'merge_queue', wait: run.waits.merge, detail: () => `${round1(toMinutes(run.waits.merge))} min waiting for a merge` }]
  for (const x of [...run.waits.exclusive.keys()].sort(natCmp)) {
    const wait = run.waits.exclusive.get(x)
    candidates.push({ kind: `exclusive:${x}`, wait, detail: () => `${round1(toMinutes(wait))} min waiting for ${x}` })
  }
  if (k >= ceiling) candidates.push({ kind: 'width', wait: run.waits.slot, detail: slotDetail })
  let top = null
  for (const c of candidates) if (c.wait > 0 && (top === null || c.wait > top.wait)) top = c
  if (top) return { kind: top.kind, detail: top.detail() }
  // Nothing else waited: slots are the only thing left to wait for.
  return { kind: 'width', detail: slotDetail() }
}

// sizeSwarm({ p50, p90, cap, budgetMinutes, merge, tolerance = 0.05 })
//   -> { table: [{ k, wall_p50, wall_p90, speedup, efficiency, idle_slot_minutes }], chosen_k, rule,
//        sequential_p50, lower_bound_p50, fits_budget, bottleneck: { kind, detail }, timeline }
//
// p50, p90   the same workstreams with p50 and p90 `work` (p90 defaults to p50).
// ceiling    min(cap, widest topological level, number of workstreams), at least 1.
// chosen_k   the smallest k whose p50 makespan is within `tolerance` of the best k's. When that
//            misses the budget and a larger k meets it, the smallest k that meets it.
// speedup    sequential_p50 / wall_p50; efficiency is speedup / k.
// The bottleneck and the timeline describe the p50 run at the chosen k.
export function sizeSwarm({ p50, p90, cap, budgetMinutes, merge, tolerance = 0.05 }) {
  const g50 = graph(p50)
  const g90 = graph(p90 ?? p50)
  const m = mergeSpec(merge)
  const width = widestLevel(g50)
  const capN = Number.isFinite(cap) ? Math.floor(cap) : Infinity
  const ceiling = Math.max(1, Math.min(capN, width, g50.ids.length))
  const budget = Number.isFinite(budgetMinutes) ? toUnits(budgetMinutes) : Infinity

  const runs = []
  for (let k = 1; k <= ceiling; k++) {
    runs.push({ k, p50: simulateUnits(g50, k, m.units, m.batch), p90: simulateUnits(g90, k, m.units, m.batch) })
  }
  const sequential = runs[0].p50.makespan
  const table = runs.map((r) => {
    const speedup = r.p50.makespan > 0 ? sequential / r.p50.makespan : 1
    return {
      k: r.k,
      wall_p50: round1(toMinutes(r.p50.makespan)),
      wall_p90: round1(toMinutes(r.p90.makespan)),
      speedup: round2(speedup),
      efficiency: round2(speedup / r.k),
      idle_slot_minutes: round1(toMinutes(r.p50.idle)),
    }
  })

  const best = Math.min(...runs.map((r) => r.p50.makespan))
  let chosen = runs.find((r) => r.p50.makespan <= best * (1 + tolerance))
  let rule = `smallest k within ${round2(tolerance * 100)}% of best`
  if (chosen.p50.makespan > budget) {
    const fits = runs.find((r) => r.k > chosen.k && r.p50.makespan <= budget)
    if (fits) {
      chosen = fits
      rule = 'smallest k within budget'
    }
  }

  const bound = lowerBoundUnits(g50, m.units)
  const out = publicRun(chosen.p50, (u) => (u === null ? null : round1(toMinutes(u))))
  return {
    table,
    chosen_k: chosen.k,
    rule,
    sequential_p50: round1(toMinutes(sequential)),
    lower_bound_p50: round1(toMinutes(bound.units)),
    fits_budget: chosen.p50.makespan <= budget,
    bottleneck: findBottleneck({ g: g50, run: chosen.p50, bound, k: chosen.k, ceiling, cap: capN, width }),
    timeline: out.timeline,
  }
}
