// Run: node --test skills/swarm-orchestrate/scripts/schedule.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lowerBound, priorities, simulate, sizeSwarm } from './lib/schedule.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const VECTORS = JSON.parse(readFileSync(join(HERE, '..', 'evals', 'fixtures', 'schedule-vectors.json'), 'utf8'))

const w = (id, work, extra = {}) => ({ id, deps: [], exclusive: [], work, overhead: 0, ...extra })
const independent = (works, extra = {}) => works.map((work, i) => w(`WS-${i + 1}`, work, extra))
const chain = (works) => works.map((work, i) => w(`WS-${i + 1}`, work, { deps: i ? [`WS-${i}`] : [] }))
const mergedAt = (run) => Object.fromEntries(run.timeline.map((r) => [r.ws, r.merged]))
const startOrder = (run) => run.timeline.map((r) => r.ws)
const near = (a, b) => Math.abs(a - b) < 1e-9
const LIGHT = { minutes: 0.5, batch: 6 }

// ---- The shared vectors -------------------------------------------------------------------------

test('the vector file covers the required shapes', () => {
  assert.ok(VECTORS.length >= 8)
  for (const v of VECTORS) {
    assert.equal(typeof v.name, 'string')
    assert.ok(Number.isInteger(v.k) && v.k >= 1, v.name)
    assert.deepEqual(Object.keys(v.merge).sort(), ['batch', 'minutes'], v.name)
    for (const ws of v.workstreams) {
      assert.deepEqual(Object.keys(ws).sort(), ['deps', 'exclusive', 'id', 'overhead', 'work'], v.name)
    }
    assert.deepEqual(Object.keys(v.expect).sort(), ['makespan', 'merged_at', 'start_order'], v.name)
    assert.deepEqual([...v.expect.start_order].sort(), v.workstreams.map((x) => x.id).sort(), v.name)
  }
  assert.ok(VECTORS.some((v) => v.workstreams.length >= 8), 'a wide realistic graph')
  assert.ok(VECTORS.some((v) => v.workstreams.some((x) => x.exclusive.length)), 'an exclusive resource')
  assert.ok(VECTORS.some((v) => v.k < v.workstreams.length) && VECTORS.some((v) => v.k > v.workstreams.length))
})

for (const v of VECTORS) {
  test(`vector: ${v.name}`, () => {
    const run = simulate(v)
    assert.equal(run.makespan, v.expect.makespan)
    assert.deepEqual(startOrder(run), v.expect.start_order)
    assert.deepEqual(mergedAt(run), v.expect.merged_at)
  })

  test(`vector is tie-free: ${v.name}`, () => {
    const run = simulate(v)
    // The events are every work end and every batch end. Workstreams of one batch share its end.
    const workEnds = run.timeline.map((r) => r.end)
    const batchEnds = [...new Set(run.timeline.map((r) => r.merged))]
    const events = [...workEnds, ...batchEnds].sort((a, b) => a - b)
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i] - events[i - 1] > 1e-6, `two events at ${events[i]}`)
    }
    // Sharing a batch end must mean sharing a batch: never more than `batch` workstreams.
    for (const end of batchEnds) {
      assert.ok(run.timeline.filter((r) => r.merged === end).length <= v.merge.batch)
    }
    // Consecutive batch ends are at least one merge apart, so no two batches ended together.
    const sorted = [...batchEnds].sort((a, b) => a - b)
    for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i] - sorted[i - 1] >= v.merge.minutes - 1e-9)
  })
}

test('the lower bound holds for every vector at every k', () => {
  for (const v of VECTORS) {
    const bound = lowerBound(v).minutes
    for (let k = 1; k <= v.workstreams.length; k++) {
      assert.ok(simulate({ ...v, k }).makespan >= bound - 1e-9, `${v.name} at k=${k}`)
    }
  }
})

// ---- The policy, rule by rule ---------------------------------------------------------------

test('a chain gives speedup 1.0 at every k', () => {
  const workstreams = chain([7.3, 4.1, 9.7, 5.5])
  const merge = { minutes: 1.3, batch: 6 }
  const sequential = simulate({ workstreams, k: 1, merge }).makespan
  assert.ok(near(sequential, 7.3 + 4.1 + 9.7 + 5.5 + 4 * 1.3))
  for (let k = 1; k <= 6; k++) assert.equal(simulate({ workstreams, k, merge }).makespan, sequential)
  // sizeSwarm does not even try k = 2: the widest level of a chain is 1.
  const sized = sizeSwarm({ p50: workstreams, p90: workstreams, cap: 8, budgetMinutes: 240, merge })
  assert.deepEqual(sized.table.map((r) => [r.k, r.speedup, r.efficiency]), [[1, 1, 1]])
  assert.equal(sized.chosen_k, 1)
  assert.equal(sized.lower_bound_p50, sized.sequential_p50)
})

test('n independent equal workstreams approach n times faster until the merge queue binds', () => {
  const p50 = independent([30, 30, 30, 30, 30, 30])
  const light = sizeSwarm({ p50, p90: p50, cap: 6, budgetMinutes: 600, merge: { minutes: 1, batch: 6 } })
  // k=1: six runs, one merge after each: 181. k=6: all end at 30 and merge as one batch: 31.
  assert.deepEqual(light.table.map((r) => r.wall_p50), [181, 91, 61, 61, 61, 31])
  assert.equal(light.table[5].speedup, 5.84)
  assert.equal(light.table[5].efficiency, 0.97)
  assert.equal(light.table[2].speedup, 2.97)
  // One candidate per ten-minute merge: six merges cannot end before 30 + 60, whatever k is.
  const heavy = sizeSwarm({ p50, p90: p50, cap: 6, budgetMinutes: 600, merge: { minutes: 10, batch: 1 } })
  assert.deepEqual(heavy.table.map((r) => r.wall_p50), [190, 110, 90, 90, 90, 90])
  assert.equal(heavy.table[5].speedup, 2.11)
  assert.equal(heavy.chosen_k, 3)
})

test('an exclusive id serializes two workstreams that could otherwise run together', () => {
  const merge = LIGHT
  const shared = [w('WS-1', 8.2, { exclusive: ['db'] }), w('WS-2', 6.4, { exclusive: ['db'] })]
  const run = simulate({ workstreams: shared, k: 2, merge })
  const [first, second] = run.timeline
  assert.equal(first.ws, 'WS-1')
  assert.equal(second.start, first.end, 'the second starts when the first lets go')
  assert.equal(run.waits.exclusive.db, 8.2)
  assert.equal(run.waits.slot, 0, 'a slot was free the whole time')
  assert.ok(near(run.makespan, 8.2 + 6.4 + 0.5))
  const free = simulate({ workstreams: independent([8.2, 6.4]), k: 2, merge })
  assert.ok(near(free.makespan, 8.2 + 0.5))
})

test('a workstream that cannot start does not hold back the ones behind it', () => {
  // WS-2 waits for db. WS-3 has the lowest priority and still starts at 0.
  const workstreams = [w('WS-1', 9.1, { exclusive: ['db'] }), w('WS-2', 7.4, { exclusive: ['db'] }), w('WS-3', 2.2)]
  const run = simulate({ workstreams, k: 2, merge: LIGHT })
  assert.deepEqual(run.timeline.map((r) => [r.ws, r.start]), [['WS-1', 0], ['WS-3', 0], ['WS-2', 9.1]])
})

test('waits are charged to the first thing that blocked the workstream at each admission pass', () => {
  // k = 1. WS-1 holds db and the slot. WS-2 needs db: charged to db while db is held, then to
  // the slot while WS-3 (higher priority, no resource) runs.
  const workstreams = [w('WS-1', 10, { exclusive: ['db'] }), w('WS-2', 3, { exclusive: ['db'] }), w('WS-3', 6)]
  const run = simulate({ workstreams, k: 1, merge: LIGHT })
  assert.deepEqual(startOrder(run), ['WS-1', 'WS-3', 'WS-2'])
  assert.deepEqual(run.waits, { slot: 10 + 6, merge: 0, exclusive: { db: 10 } })
  // Merge waits: the time between work ending and the batch starting.
  const batching = VECTORS.find((v) => v.name.startsWith('batching'))
  assert.ok(near(simulate(batching).waits.merge, (5.5 - 3.2) + (5.5 - 4.6) + (8.9 - 5.3)))
})

test('at one instant: the batch ends, then work ends, then a new batch forms, then admissions', () => {
  // WS-2's work ends exactly when WS-1's batch ends. The merge server is free first, so WS-2
  // goes straight into a new batch: no merge wait.
  const tied = simulate({ workstreams: independent([2, 5]), k: 2, merge: { minutes: 3, batch: 6 } })
  assert.deepEqual(mergedAt(tied), { 'WS-2': 8, 'WS-1': 5 })
  assert.equal(tied.waits.merge, 0)
  // One slot. At t=5 WS-1's batch ends (WS-3 becomes eligible) and WS-2's work ends (the slot
  // comes free). Admissions run last, so WS-3 starts at 5.
  const handoff = simulate({
    workstreams: [w('WS-1', 2), w('WS-2', 3), w('WS-3', 4, { deps: ['WS-1'] })],
    k: 1, merge: { minutes: 3, batch: 6 },
  })
  assert.deepEqual(handoff.timeline, [
    { ws: 'WS-1', slot: 1, start: 0, end: 2, merged: 5 },
    { ws: 'WS-2', slot: 1, start: 2, end: 5, merged: 8 },
    { ws: 'WS-3', slot: 1, start: 5, end: 9, merged: 12 },
  ])
  // Work that ends at the same instant joins the queue in natural id order, whichever started
  // first: WS-10 runs 0-6, WS-2 runs 3-6 (after WS-1 merges at 3), and WS-2 merges first.
  const twins = simulate({
    workstreams: [w('WS-10', 6), w('WS-1', 2), w('WS-2', 3, { deps: ['WS-1'] })],
    k: 3, merge: { minutes: 1, batch: 1 },
  })
  assert.deepEqual(mergedAt(twins), { 'WS-10': 8, 'WS-1': 3, 'WS-2': 7 })
})

test('slots count from 1 and the lowest free one is taken; idle time is k x makespan minus work', () => {
  const v = VECTORS.find((x) => x.name.startsWith('independent: four'))
  const run = simulate(v)
  assert.deepEqual(run.timeline.map((r) => [r.ws, r.slot]), [['WS-2', 1], ['WS-4', 2], ['WS-1', 2], ['WS-3', 1]])
  assert.ok(near(run.idle_slot_minutes, 2 * 13.2 - (5.3 + 8.9 + 3.1 + 6.5)))
})

// ---- Priorities and the lower bound -----------------------------------------------------------

test('priorities on a diamond: work plus the longest path below', () => {
  const diamond = VECTORS.find((v) => v.name.startsWith('diamond')).workstreams
  assert.deepEqual(priorities(diamond), { 'WS-1': 15.8, 'WS-2': 12.1, 'WS-3': 10.3, 'WS-4': 5.9 })
  assert.deepEqual(priorities(independent([3, 4])), { 'WS-1': 3, 'WS-2': 4 })
})

test('equal priorities start in natural id order: WS-2 before WS-10', () => {
  const run = simulate({ workstreams: [w('WS-10', 5), w('WS-2', 5), w('WS-1', 5)], k: 1, merge: LIGHT })
  assert.deepEqual(startOrder(run), ['WS-1', 'WS-2', 'WS-10'])
})

test('the lower bound is the longest path, each workstream costing its work plus one merge', () => {
  const diamond = VECTORS.find((v) => v.name.startsWith('diamond'))
  const bound = lowerBound(diamond)
  assert.deepEqual(bound.path, ['WS-1', 'WS-2', 'WS-4'])
  assert.ok(near(bound.minutes, 3.7 + 6.2 + 5.9 + 3 * 1.1))
  assert.deepEqual(lowerBound({ workstreams: independent([3, 9, 4]), merge: LIGHT }), { minutes: 9.5, path: ['WS-2'] })
  assert.deepEqual(lowerBound({ workstreams: [], merge: LIGHT }), { minutes: 0, path: [] })
})

// ---- Choosing k -------------------------------------------------------------------------------

// Walls: k=1 81.5, k=2 41.5, k=3 40.5. k=2 is within 5% of the best; only k=3 is the best.
const NEAR_BEST = independent([40, 38, 3])

test('chosen_k is the smallest k within tolerance of the best', () => {
  const sized = sizeSwarm({ p50: NEAR_BEST, p90: NEAR_BEST, cap: 8, budgetMinutes: 240, merge: LIGHT })
  assert.deepEqual(sized.table.map((r) => r.wall_p50), [81.5, 41.5, 40.5])
  assert.equal(sized.chosen_k, 2)
  assert.equal(sized.rule, 'smallest k within 5% of best')
  assert.equal(sized.fits_budget, true)
  assert.equal(sized.sequential_p50, 81.5)
  const exact = sizeSwarm({ p50: NEAR_BEST, p90: NEAR_BEST, cap: 8, budgetMinutes: 240, merge: LIGHT, tolerance: 0 })
  assert.equal(exact.chosen_k, 3)
  assert.equal(exact.rule, 'smallest k within 0% of best')
  // A plateau before a real drop does not stop the search: k=2..5 are all 61, k=6 is 31.
  const plateau = independent([30, 30, 30, 30, 30, 30])
  assert.equal(sizeSwarm({ p50: plateau, p90: plateau, cap: 6, budgetMinutes: 600, merge: { minutes: 1, batch: 6 } }).chosen_k, 6)
})

test('the budget fallback picks the smallest larger k that fits', () => {
  const size = (budgetMinutes) => sizeSwarm({ p50: NEAR_BEST, p90: NEAR_BEST, cap: 8, budgetMinutes, merge: LIGHT })
  const tight = size(41)
  assert.equal(tight.chosen_k, 3)
  assert.equal(tight.rule, 'smallest k within budget')
  assert.equal(tight.fits_budget, true)
  assert.equal(tight.timeline.length, 3)
  // No k fits: the tolerance rule stands and the miss is reported.
  const hopeless = size(30)
  assert.equal(hopeless.chosen_k, 2)
  assert.equal(hopeless.rule, 'smallest k within 5% of best')
  assert.equal(hopeless.fits_budget, false)
  // Walls 82.7, 42, 40.5, 40.5: k=2 is within tolerance and misses a budget of 41. Both k=3 and
  // k=4 fit; the smaller one is taken.
  const four = independent([40, 38, 3, 1.2])
  const sized = sizeSwarm({ p50: four, p90: four, cap: 8, budgetMinutes: 41, merge: LIGHT })
  assert.deepEqual(sized.table.map((r) => r.wall_p50), [82.7, 42, 40.5, 40.5])
  assert.equal(sized.chosen_k, 3)
  assert.equal(sized.rule, 'smallest k within budget')
})

test('the ceiling is the smallest of the cap, the widest level and the number of workstreams', () => {
  const six = independent([11, 12, 13, 14, 15, 16])
  const rows = (p50, cap) => sizeSwarm({ p50, p90: p50, cap, budgetMinutes: 600, merge: LIGHT }).table.length
  assert.equal(rows(six, 4), 4)
  assert.equal(rows(six, 16), 6)
  assert.equal(rows(six, 0), 1, 'never below 1')
  assert.equal(rows(VECTORS.find((v) => v.name.startsWith('diamond')).workstreams, 16), 2)
  assert.equal(rows([], 4), 1)
})

test('the table reports p50 and p90, speedup against k = 1, and one decimal', () => {
  const p50 = independent([7.33, 9.18, 4.07, 6.41]).map((x) => ({ ...x, overhead: 1.234 }))
  const p90 = p50.map((x) => ({ ...x, work: x.work * 1.9 }))
  const sized = sizeSwarm({ p50, p90, cap: 4, budgetMinutes: 240, merge: { minutes: 0.77, batch: 6 } })
  const oneDecimal = (x) => assert.ok(near(Math.round(x * 10) / 10, x), `${x} has more than one decimal`)
  for (const row of sized.table) {
    assert.deepEqual(Object.keys(row), ['k', 'wall_p50', 'wall_p90', 'speedup', 'efficiency', 'idle_slot_minutes'])
    assert.ok(row.wall_p90 > row.wall_p50)
    for (const field of ['wall_p50', 'wall_p90', 'idle_slot_minutes']) oneDecimal(row[field])
    assert.ok(near(row.efficiency, Math.round((row.speedup / row.k) * 100) / 100) || Math.abs(row.efficiency - row.speedup / row.k) < 0.006)
  }
  assert.equal(sized.table[0].speedup, 1)
  for (const row of sized.timeline) {
    assert.deepEqual(Object.keys(row), ['ws', 'slot', 'start', 'end', 'merged'])
    for (const field of ['start', 'end', 'merged']) oneDecimal(row[field])
  }
  oneDecimal(sized.sequential_p50)
  oneDecimal(sized.lower_bound_p50)
  assert.deepEqual(Object.keys(sized), [
    'table', 'chosen_k', 'rule', 'sequential_p50', 'lower_bound_p50', 'fits_budget', 'bottleneck', 'timeline',
  ])
  // p90 defaults to p50.
  const same = sizeSwarm({ p50, cap: 4, budgetMinutes: 240, merge: LIGHT })
  for (const row of same.table) assert.equal(row.wall_p90, row.wall_p50)
})

// ---- Bottleneck kinds -------------------------------------------------------------------------

const size = (p50, cap, merge = LIGHT) => sizeSwarm({ p50, p90: p50, cap, budgetMinutes: 600, merge })

test('bottleneck critical_path: the longest path is at least 80% of the makespan', () => {
  const sized = size(chain([7.3, 14.1, 9.7]), 8)
  assert.deepEqual(sized.bottleneck, { kind: 'critical_path', detail: 'WS-2' })
  // A diamond at k=2: nothing waits, so the path is the whole makespan.
  const diamond = VECTORS.find((v) => v.name.startsWith('diamond'))
  assert.equal(size(diamond.workstreams, 8, diamond.merge).bottleneck.kind, 'critical_path')
})

test('bottleneck overhead: setup, gates and validation are more than half of all work', () => {
  const tiny = independent([10, 10.5, 11, 11.5, 12, 12.5], { overhead: 7 })
  const sized = size(tiny, 2)
  assert.equal(sized.chosen_k, 2)
  assert.deepEqual(sized.bottleneck, { kind: 'overhead', detail: '62% of work is setup, gates and validation' })
  // Exactly half is not more than half: the same graph falls through to its largest wait.
  const half = independent([10, 10, 10, 10, 10, 10], { overhead: 5 })
  assert.equal(size(half, 2).bottleneck.kind, 'width')
  // The critical path is decided first, whatever the overhead.
  assert.equal(size(chain([10, 10]).map((x) => ({ ...x, overhead: 9 })), 8).bottleneck.kind, 'critical_path')
})

test('bottleneck merge_queue: waiting for a merge is the largest wait', () => {
  const sized = size(independent([30, 30, 30, 30, 30, 30]), 6, { minutes: 10, batch: 1 })
  assert.equal(sized.chosen_k, 3)
  // Two waves of three; in each, the second waits 10 and the third 20. Slot waits (90) do not
  // compete: k=3 is below the ceiling of 6, and the larger sizes were no faster.
  assert.deepEqual(sized.bottleneck, { kind: 'merge_queue', detail: '60 min waiting for a merge' })
})

test('bottleneck exclusive:<id>: waiting for that resource is the largest wait', () => {
  const sized = size(independent([10, 11, 12, 13], { exclusive: ['db'] }), 4)
  assert.equal(sized.chosen_k, 1, 'no k is faster: db allows one at a time')
  // WS-4 runs first (13), then WS-3 (12), WS-2 (11): the waits are 13 + 25 + 36.
  assert.deepEqual(sized.bottleneck, { kind: 'exclusive:db', detail: '74 min waiting for db' })
  // With two resources, the one waited for longest is named.
  const two = [
    w('WS-1', 20, { exclusive: ['db'] }), w('WS-2', 21, { exclusive: ['db'] }), w('WS-3', 22, { exclusive: ['db'] }),
    w('WS-4', 5, { exclusive: ['e2e'] }), w('WS-5', 6, { exclusive: ['e2e'] }),
  ]
  assert.equal(size(two, 5).bottleneck.kind, 'exclusive:db')
})

test('bottleneck width: waiting for a slot is the largest wait at the ceiling', () => {
  const capped = size(independent([10, 11, 12, 13, 14, 15]), 2)
  assert.equal(capped.chosen_k, 2)
  assert.equal(capped.bottleneck.kind, 'width')
  assert.ok(capped.bottleneck.detail.startsWith('k=2: the cap of 2 is below the widest level of 6; '))
  // Levels {WS-1, WS-3} and {WS-2, WS-4}: the widest level is 2, yet three can be eligible at once.
  const lanes = [w('WS-1', 2), w('WS-2', 20, { deps: ['WS-1'] }), w('WS-3', 30), w('WS-4', 20, { deps: ['WS-1'] })]
  const narrow = size(lanes, 8)
  assert.equal(narrow.chosen_k, 2)
  assert.equal(narrow.bottleneck.kind, 'width')
  assert.ok(narrow.bottleneck.detail.startsWith('k=2: the widest level is 2; 20 min waiting for a slot'))
})

// ---- Errors and determinism -------------------------------------------------------------------

test('a cycle, an unknown dependency and a duplicate id throw a plain Error', () => {
  const merge = LIGHT
  const cyclic = [w('WS-1', 1, { deps: ['WS-3'] }), w('WS-2', 1, { deps: ['WS-1'] }), w('WS-3', 1, { deps: ['WS-2'] }), w('WS-4', 1)]
  for (const call of [
    () => priorities(cyclic),
    () => simulate({ workstreams: cyclic, k: 2, merge }),
    () => lowerBound({ workstreams: cyclic, merge }),
    () => sizeSwarm({ p50: cyclic, p90: cyclic, cap: 4, budgetMinutes: 60, merge }),
  ]) {
    assert.throws(call, (e) => e.constructor === Error && /cycle among: WS-1, WS-2, WS-3$/.test(e.message))
  }
  assert.throws(() => priorities([w('WS-1', 1, { deps: ['WS-1'] })]), /cycle/)
  assert.throws(() => simulate({ workstreams: [w('WS-1', 1, { deps: ['WS-9'] })], k: 1, merge }), /WS-1 depends on unknown workstream WS-9/)
  assert.throws(() => priorities([w('WS-1', 1), w('WS-1', 2)]), /duplicate workstream id: WS-1/)
})

test('bad numbers are refused', () => {
  const workstreams = independent([3, 4])
  assert.throws(() => simulate({ workstreams, k: 0, merge: LIGHT }), /k must be a whole number/)
  assert.throws(() => simulate({ workstreams, k: 1.5, merge: LIGHT }), /k must be a whole number/)
  assert.throws(() => simulate({ workstreams, k: 1, merge: { minutes: 1, batch: 0 } }), /merge.batch/)
  assert.throws(() => simulate({ workstreams, k: 1, merge: { minutes: -1, batch: 1 } }), /merge.minutes/)
  assert.throws(() => simulate({ workstreams, k: 1 }), /merge.minutes/)
  assert.throws(() => simulate({ workstreams: [w('WS-1', -2)], k: 1, merge: LIGHT }), /WS-1: work/)
  assert.throws(() => simulate({ workstreams: [w('WS-1', Number.NaN)], k: 1, merge: LIGHT }), /WS-1: work/)
})

test('zero-length work and a zero-length merge still finish', () => {
  const run = simulate({ workstreams: [w('WS-1', 0), w('WS-2', 3, { deps: ['WS-1'] })], k: 1, merge: { minutes: 0, batch: 1 } })
  assert.equal(run.makespan, 3)
  assert.deepEqual(simulate({ workstreams: [], k: 3, merge: LIGHT }), {
    makespan: 0, timeline: [], idle_slot_minutes: 0, waits: { slot: 0, merge: 0, exclusive: {} },
  })
})

test('the output is deterministic and does not depend on the order of the input', () => {
  const v = VECTORS.find((x) => x.name.startsWith('realistic: ten workstreams'))
  const p90 = v.workstreams.map((x) => ({ ...x, work: x.work * 1.7 }))
  const input = () => ({ p50: v.workstreams, p90, cap: 8, budgetMinutes: 60, merge: v.merge })
  assert.deepEqual(sizeSwarm(input()), sizeSwarm(input()))
  assert.equal(JSON.stringify(sizeSwarm(input())), JSON.stringify(sizeSwarm(input())))
  assert.deepEqual(simulate(v), simulate(v))
  const reversed = { ...v, workstreams: [...v.workstreams].reverse().map((x) => ({ ...x, deps: [...x.deps].reverse() })) }
  assert.deepEqual(simulate(reversed), simulate(v))
  assert.deepEqual(priorities(reversed.workstreams), priorities(v.workstreams))
  assert.deepEqual(lowerBound(reversed), lowerBound(v))
  // The input is not modified.
  const frozen = JSON.stringify(v)
  simulate(v)
  sizeSwarm(input())
  assert.equal(JSON.stringify(v), frozen)
})

test('sums of decimal minutes come out exact, not as binary fractions', () => {
  const run = simulate({ workstreams: chain([0.1, 0.2, 0.3]), k: 1, merge: { minutes: 0.1, batch: 1 } })
  assert.equal(run.makespan, 0.9)
  assert.deepEqual(run.timeline.map((r) => r.merged), [0.2, 0.5, 0.9])
  // Durations are whole millionths of a minute inside: a third of a minute is 0.333333.
  const thirds = simulate({ workstreams: chain([1 / 3, 1 / 3, 1 / 3]), k: 1, merge: { minutes: 0, batch: 1 } })
  assert.equal(thirds.makespan, 0.999999)
})
