// Renderers: the builder and validator briefs, the rationale-stripped critic view and the human
// tasking plan. Every one is a pure function of tasking-plan.json and a frozen template, so the
// planner never writes a brief and two renders of one plan give the same bytes.
import {
  existsSync, readFileSync, readdirSync, rmSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import {
  ASSETS_DIR, SWARM_CLI, loadIntake, needRun,
} from './facts.mjs'
import { gateById, gatesFor, slotEnv } from './gates.mjs'
import { allowed, covers, overlaps } from './own.mjs'
import { loadPlan, paths } from './state.mjs'
import {
  bad, ensureDir, natCmp, parseArgs, writeFileAtomic, writeJsonAtomic,
} from './util.mjs'

const template = (name) => readFileSync(join(ASSETS_DIR, 'templates', name), 'utf8')

// One pass over the template, so a value that happens to contain "{{X}}" is never filled again.
// A slot the template names and the renderer does not know is a bug, not an empty string.
export function fillTemplate(text, slots) {
  return text.replace(/\{\{([A-Z_]+)\}\}/g, (whole, name) => {
    if (!(name in slots)) throw new Error(`template slot {{${name}}} has no value`)
    return String(slots[name])
  })
}

// ancestorsOf({id: [direct deps]}) -> Map(id -> Set of every workstream that must merge first).
export function ancestorsOf(deps) {
  const out = new Map()
  for (const id of Object.keys(deps)) {
    const seen = new Set()
    const stack = [...(deps[id] ?? [])]
    while (stack.length) {
      const d = stack.pop()
      if (seen.has(d) || d === id) continue
      seen.add(d)
      stack.push(...(deps[d] ?? []))
    }
    out.set(id, seen)
  }
  return out
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
// Inline code that survives a backtick inside the text.
const code = (s) => (String(s).includes('`') ? `\`\` ${s} \`\`` : `\`${s}\``)
const shq = (s) => (/^[A-Za-z0-9_/.:=@%+,-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`)
const list = (items, empty) => (items.length ? items.join('\n') : empty)

// What a workstream is told about a shared file it may not write. No other workstream is named:
// a brief carries one lane, not the plan.
const HOTSPOT_WHY = {
  reserved_slots: 'every entry you need is already reserved in it; fill in your own files instead',
  single_owner: 'it is wired up once, after your work merges; deliver in your own files',
  sequential: 'it is written by one workstream at a time, and you are not one of its writers',
  generated: 'it is generated; a command rebuilds it after each merge',
  union: 'it is an append-only shared file, and you are not one of its writers',
}
const HOTSPOT_WRITER = {
  sequential: 'shared file: its writers go one at a time, and you are one of them',
  union: 'shared file: append lines only; git merges the appends',
}

function hardGatesOf(plan, ws) {
  return (plan.hard_gates ?? []).filter((h) => (h.workstreams ?? []).includes(ws.id) || (ws.hard_gates ?? []).includes(h.id))
}

function entryLine(e) {
  const except = (e.except ?? []).length ? `, except ${e.except.map(code).join(', ')}` : ''
  return `- ${code(e.path)}${e.type === 'dir' ? ' and everything under it' : ''}${except}`
}

function briefSlots(plan, ws, runDir) {
  const tasks = new Map((plan.source_tasks ?? []).map((t) => [t.id, t]))
  const contracts = new Map((plan.contracts ?? []).map((c) => [c.id, c]))
  const deps = plan.computed?.deps_effective ?? {}
  const merged = [...(ancestorsOf(deps).get(ws.id) ?? [])].sort(natCmp)

  const quotes = (ws.tasks ?? []).map((id) => tasks.get(id)).filter(Boolean)
    .map((t) => `- Section ${t.section} (${t.id}): "${oneLine(t.quote)}"`)

  const hotspots = [...(plan.hotspots ?? [])].sort((a, b) => natCmp(a.id, b.id))
  const owned = ws.owned_paths ?? []
  const mayEdit = owned.filter((e) => e.state === 'existing').map(entryLine)
  for (const h of hotspots) {
    const ownsIt = owned.some((e) => covers(e, h.path))
    if (!ownsIt && HOTSPOT_WRITER[h.strategy] && (h.writers ?? []).includes(ws.id)) {
      mayEdit.push(`- ${code(h.path)} (${HOTSPOT_WRITER[h.strategy]})`)
    }
  }
  const mayCreate = owned.filter((e) => e.state === 'new').map(entryLine)
  const mustNot = hotspots.filter((h) => !allowed(plan, ws.id, h.path))
    .map((h) => `- ${code(h.path)} (${h.kind}): ${HOTSPOT_WHY[h.strategy] ?? 'another part of the build owns it'}`)
  mustNot.push('- every other file in the repository')

  const envVars = Object.keys(slotEnv(plan, 1)).map(code).join(', ')
  const holds = (ws.exclusive ?? []).length
    ? `; this workstream holds ${ws.exclusive.map(code).join(', ')} exclusively while it builds` : ''

  const readFirst = (ws.read_first ?? []).map((r, i) => `${i + 1}. ${code(r.path)}${r.lines ? `, lines ${r.lines}` : ''}: ${oneLine(r.why)}`)

  const contractLine = (id, provided) => {
    const c = contracts.get(id)
    if (!c) return null
    const symbols = (c.artifact.symbols ?? []).length ? `, symbols ${c.artifact.symbols.map(code).join(', ')}` : ''
    return `- ${c.id} (${oneLine(c.title)}): ${code(c.artifact.path)}${symbols}${provided ? '. You provide this: other workstreams build against it' : ''}`
  }
  const consumed = (ws.consumes ?? []).map((id) => contractLine(id, false)).filter(Boolean)
  const provided = (ws.provides ?? []).map((id) => contractLine(id, false)).filter(Boolean)
  const contractLines = [
    ...consumed,
    ...(ws.provides ?? []).map((id) => contractLine(id, true)).filter(Boolean),
  ]
  // The builder is told which contracts are frozen for it and which it writes. One sentence for
  // both would tell a provider that the file it must write is read-only.
  const builderContracts = [
    consumed.length
      ? `You build against these. Their files are read-only for you. If one is too thin for your work, stop and return \`needs_input\` with what is missing. Do not invent the missing part.\n\n${consumed.join('\n')}`
      : '',
    provided.length
      ? `You provide these. Other workstreams build against exactly these names, so keep each name and the behaviour the plan states for it.\n\n${provided.join('\n')}`
      : '',
  ].filter(Boolean).join('\n\n') || 'None. This workstream neither consumes nor provides a contract.'

  // Open questions that carry a default and touch this workstream. The validator gets them too:
  // without them it would report a builder who followed a default as having guessed.
  const decisions = (plan.open_questions ?? [])
    .filter((q) => oneLine(q.default) && (!(q.affects ?? []).length || q.affects.includes(ws.id)))
    .map((q) => `- ${q.id}: ${oneLine(q.question)} Until the user answers: ${oneLine(q.default)}`)

  const doneWhen = (ws.done_when ?? []).map((d, i) => `- D${i + 1}: ${oneLine(d.check)}${d.gate ? ` (gate ${d.gate})` : ''}`)
  const gates = gatesFor(plan, ws.id).map((id) => `- ${id}: ${code(gateById(plan, id).cmd)}`)
  const hard = hardGatesOf(plan, ws)
    .map((h) => `- ${h.id}: ${oneLine(h.statement)} Enforced at ${code(h.enforced_at)}. Proof: ${oneLine(h.proof_method)}`)
  const guardrails = (plan.guardrails ?? []).map((g, i) => `${i + 6}. ${oneLine(g)}`)

  const noteParts = []
  if (merged.length) noteParts.push(`Already merged before you start: ${merged.join(', ')}`)
  if (oneLine(ws.notes)) noteParts.push(String(ws.notes).trim())

  const shared = {
    ID: ws.id,
    TITLE: oneLine(ws.title),
    GOAL: oneLine(ws.goal),
    SOURCE_QUOTES: list(quotes, '- (the plan states no task for this workstream)'),
    CLI: `node ${shq(SWARM_CLI)} --run ${shq(resolve(runDir))}`,
    CONTRACTS: list(contractLines, 'None. This workstream neither consumes nor provides a contract.'),
    DONE_WHEN: list(doneWhen, '- (none stated)'),
  }
  return {
    worker: {
      ...shared,
      MAY_EDIT: list(mayEdit, '- nothing'),
      MAY_CREATE: list(mayCreate, '- nothing'),
      MUST_NOT_TOUCH: mustNot.join('\n'),
      ENV_NOTES: `${envVars}${holds}`,
      READ_FIRST: list(readFirst, 'Nothing beyond the files in your write surface.'),
      GATES: list(gates, '- (none)'),
      HARD_GATES: hard.length
        ? `## Hard gates\n\nEach of these must hold when you are done. A validator will try to refute it.\n\n${hard.join('\n')}` : '',
      GUARDRAILS: guardrails.join('\n'),
      CONTRACTS: builderContracts,
      DECISIONS: decisions.length
        ? `## Decisions already made\n\nThe plan left these open and the user has not answered yet. Follow each default; do not stop to ask about them.\n\n${decisions.join('\n')}` : '',
      NOTES: noteParts.length ? `## Notes\n\n${noteParts.join('\n\n')}` : '',
    },
    validator: {
      ...shared,
      DECISIONS: decisions.length
        ? `## Decisions already made\n\nThe builder was told to follow these defaults. A choice that matches one is not a finding.\n\n${decisions.join('\n')}` : '',
      HARD_GATES: hard.length
        ? `6. **Hard gates.** Each must hold at its authoritative layer. Set \`hard_gate_refuted\` when one does not:\n\n${hard.join('\n')}` : '',
    },
  }
}

const tidy = (text) => `${text.replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`

// renderBriefs(plan, runDir) -> { 'WS-n': { worker, validator } } as text. Writes nothing.
export function renderBriefs(plan, runDir) {
  const worker = template('worker-brief.md')
  const validator = template('validator-brief.md')
  const out = {}
  for (const ws of plan.workstreams ?? []) {
    const slots = briefSlots(plan, ws, runDir)
    out[ws.id] = {
      worker: tidy(fillTemplate(worker, slots.worker)),
      validator: tidy(fillTemplate(validator, slots.validator)),
    }
  }
  return out
}

// A brief file name, as `paths().brief` and `paths().validateBrief` build it.
const BRIEF_FILE = /^(WS-\d+)(?:\.validate)?\.md$/

export function writeBriefs(briefs, runDir) {
  const p = paths(runDir)
  ensureDir(p.briefs)
  for (const [id, b] of Object.entries(briefs)) {
    writeFileAtomic(p.brief(id), b.worker)
    writeFileAtomic(p.validateBrief(id), b.validator)
  }
  // The briefs are the plan, so a workstream a revise or recut removed must not keep one. Only
  // files this function names are removed; anything else in the directory is not ours.
  for (const name of readdirSync(p.briefs)) {
    const m = BRIEF_FILE.exec(name)
    if (m && !Object.hasOwn(briefs, m[1])) rmSync(join(p.briefs, name), { force: true })
  }
  return Object.keys(briefs).length
}

// What a builder has to hold in context before writing a line: its brief, the read-first ranges
// and every existing file it owns, all measured at base. A read-first file inside its own surface
// is counted once.
export function contextBytes(ws, briefBytes, tree) {
  const existing = (ws.owned_paths ?? []).filter((e) => e.state === 'existing')
  const ownedFiles = new Set([...tree.files.keys()].filter((p) => existing.some((e) => covers(e, p))))
  let n = briefBytes
  for (const p of ownedFiles) n += tree.size(p)
  for (const r of ws.read_first ?? []) {
    if (!tree.has(r.path) || ownedFiles.has(r.path)) continue
    const m = /^(\d+)-(\d+)$/.exec(r.lines ?? '')
    n += m ? tree.rangeBytes(r.path, Number(m[1]), Number(m[2])) : tree.size(r.path)
  }
  return n
}

// ---- critic view

// A critic judges the plan against the code, cold. Every field that carries the planner's
// reasoning is removed wherever it occurs, and so are the schedule and the warnings: a critic who
// has read the checker's doubts repeats them instead of finding its own.
export const CRITIC_STRIP = ['notes', 'risk_notes', 'why', 'inferred', 'verdict_reason', 'evidence', 'tier_override']

export function criticView(plan) {
  const drop = new Set(CRITIC_STRIP)
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip)
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).filter(([k]) => !drop.has(k)).map(([k, x]) => [k, strip(x)]))
    }
    return v
  }
  const view = strip(plan)
  if (view.computed) {
    delete view.computed.schedule
    delete view.computed.warnings
  }
  return view
}

// One brief per lens of agents/swarm-critic.md, in the exact shape of the "Critics" packet in
// references/packets.md. A critic gets paths and a lens number, nothing else.
export const CRITIC_LENSES = [1, 2, 3]
export const criticBriefPath = (runDir, lens) => paths(runDir).criticView.replace(/\.json$/, `.lens-${lens}.md`)

export function renderCriticBrief(plan, lens, runDir, root) {
  return tidy(fillTemplate(template('critic-brief.md'), {
    LENS: lens,
    PROJECT_ROOT: root,
    BASE_SHA: plan.run.base_sha,
    CRITIC_VIEW: paths(runDir).criticView,
    SOURCE_PLAN: lens === 2 ? `Source plan: ${resolve(root, plan.run.source.path)}` : '',
  }))
}

// ---- human plan

const cell = (s) => String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim() || ' '
const row = (cells) => `| ${cells.map(cell).join(' | ')} |`
const table = (head, rows) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n')
const num = (n) => (Number.isFinite(n) ? String(Math.round(n * 10) / 10) : 'n/a')
const num2 = (n) => (Number.isFinite(n) ? String(Math.round(n * 100) / 100) : 'n/a')
const idsOrNone = (ids) => ((ids ?? []).length ? ids.join(', ') : 'none')

const BOTTLENECK = {
  critical_path: ['the critical path', 'invert a dependency to a contract, or split the heaviest workstream on the path'],
  merge_queue: ['the merge queue', 'use fewer, larger workstreams, or a lighter fast gate'],
  width: ['the number of agents', 'add agents, or cut more independent lanes'],
  overhead: ['setup, gates and validation', 'merge the workstreams flagged W-TINY'],
}

function bottleneckSentence(b) {
  if (!b?.kind) return 'No bottleneck was computed.'
  const detail = b.detail ? ` (${oneLine(b.detail)})` : ''
  if (b.kind.startsWith('exclusive:')) {
    return `The bottleneck is the exclusive resource ${code(b.kind.slice(10))}${detail}. To go faster: give each worktree its own instance, or put all work on it in one workstream.`
  }
  const known = BOTTLENECK[b.kind]
  return known ? `The bottleneck is ${known[0]}${detail}. To go faster: ${known[1]}.` : `The bottleneck is ${b.kind}${detail}.`
}

function gantt(timeline) {
  if (!timeline.length) return 'No timeline was computed.'
  const WIDTH = 64
  const total = Math.max(...timeline.map((t) => t.merged ?? t.end)) || 1
  const slots = [...new Set(timeline.map((t) => t.slot))].sort((a, b) => a - b)
  const lines = slots.map((slot) => {
    const cells = Array(WIDTH).fill(' ')
    for (const t of timeline.filter((x) => x.slot === slot)) {
      const s = Math.min(WIDTH - 1, Math.round((t.start / total) * WIDTH))
      const e = Math.min(WIDTH, Math.max(s + 1, Math.round((t.end / total) * WIDTH)))
      const label = t.ws.padEnd(e - s, '=').slice(0, e - s)
      for (let i = s; i < e; i++) cells[i] = label[i - s]
    }
    return `slot ${String(slot).padStart(2)} |${cells.join('')}|`
  })
  lines.push(`        0${' '.repeat(WIDTH - 1 - `${num(total)} min`.length)}${num(total)} min`)
  return lines.join('\n')
}

// What the run directory knows beyond the plan: the critics' findings, the waivers, and which
// inputs the checker had. The human plan says what was not checked instead of leaving it out.
export function planExtras(runDir) {
  const p = paths(runDir)
  const read = (file) => {
    if (!existsSync(file)) return { value: null, broken: false }
    try { return { value: JSON.parse(readFileSync(file, 'utf8')), broken: false } } catch { return { value: null, broken: true } }
  }
  const critique = read(p.critique)
  const waived = read(p.approval).value?.answers?.waive_baseline
  return {
    critique: critique.value,
    critiqueBroken: critique.broken,
    waived: Array.isArray(waived) ? waived : [],
    hasFacts: existsSync(p.facts),
    hasBaseline: existsSync(p.baseline),
  }
}

function humanSlots(plan, extras) {
  const c = plan.computed
  const label = c.calibration?.label ?? 'uncalibrated estimate'
  const wss = plan.workstreams ?? []
  const levelOf = new Map()
  ;(c.levels ?? []).forEach((ids, i) => ids.forEach((id) => levelOf.set(id, i)))
  const sched = c.schedule ?? {}
  const chosen = (sched.table ?? []).find((r) => r.k === sched.chosen_k)
  const critical = new Set(c.critical_path?.workstreams ?? [])
  const min = (n) => `${num(n)} min (${label})`

  // -- header
  const fits = sched.fits_budget === true ? `This fits the ${plan.run.budget_minutes}-minute budget.`
    : sched.fits_budget === false ? `This does not fit the ${plan.run.budget_minutes}-minute budget.` : ''
  const prediction = chosen
    ? `${wss.length} workstreams on ${sched.chosen_k} ${sched.chosen_k === 1 ? 'agent' : 'agents'}. Wall-clock ${min(chosen.wall_p50)} at p50, ${min(chosen.wall_p90)} in the pessimistic scenario. One agent alone would take ${min(sched.sequential_p50)}. ${fits}`
    : `${wss.length} workstreams. No schedule was computed.`
  const header = [
    `- Source: ${code(plan.run.source.path)} (${plan.run.source.fingerprint})`,
    `- Base: ${plan.run.base_ref ? code(plan.run.base_ref) : 'detached HEAD'} at ${code(plan.run.base_sha)}`,
    `- Integration branch: ${code(plan.run.integration_branch)}`,
    `- Verdict: **${plan.verdict}**. ${oneLine(plan.verdict_reason)}`,
    `- Prediction: ${prediction.trim()}`,
  ].join('\n')

  // -- lane matrix
  const tier = (id) => {
    const t = c.tiers?.[id]
    return t ? `${t.build.model} ${t.build.effort} / ${t.validate.model} ${t.validate.effort} (${t.rule})` : 'n/a'
  }
  const surface = (w) => {
    const parts = (w.owned_paths ?? []).map((e) => `${code(e.path)}${e.state === 'new' ? ' (new)' : ''}${(e.except ?? []).length ? ` except ${e.except.map(code).join(', ')}` : ''}`)
    for (const other of wss) {
      if (other.id !== w.id && overlaps(w.owned_paths, other.owned_paths).length) parts.push(`overlaps ${other.id} (ordered)`)
    }
    return parts.join('<br>')
  }
  const terminalGate = (w) => {
    const named = (w.done_when ?? []).map((d) => d.gate).filter(Boolean)
    const all = gatesFor(plan, w.id)
    return named[named.length - 1] ?? all[all.length - 1] ?? 'none'
  }
  const lanes = table(
    ['WS', 'Title', 'Kind', 'Level', 'Depends on', 'Write surface', 'Exclusive', 'Size', 'Tier', 'Risk', 'Terminal gate'],
    wss.map((w) => [
      w.id, w.title, w.kind, levelOf.get(w.id) ?? 'n/a', idsOrNone(c.deps_effective?.[w.id]), surface(w),
      idsOrNone(w.exclusive), w.size, tier(w.id), w.risk, terminalGate(w),
    ]),
  )

  // -- waves
  const levelLines = (c.levels ?? []).map((ids, i) => `- Level ${i}: ${ids.map((id) => `${id}${critical.has(id) ? '*' : ''}`).join(', ')}`)
  const cp = c.critical_path ?? {}
  const timeline = [...(sched.timeline ?? [])].sort((a, b) => a.start - b.start || natCmp(a.ws, b.ws))
  const nodeId = (id) => id.replace(/[^A-Za-z0-9]/g, '_')
  const mermaid = [
    'graph LR',
    ...wss.map((w) => `  ${nodeId(w.id)}["${w.id} ${oneLine(w.title).replace(/"/g, '#quot;')}"]`),
    ...wss.flatMap((w) => (c.deps_effective?.[w.id] ?? []).map((d) => `  ${nodeId(d)} --> ${nodeId(w.id)}`)),
    ...(critical.size ? ['  classDef critical stroke-width:3px', `  class ${[...critical].map(nodeId).join(',')} critical`] : []),
  ].join('\n')
  const waves = [
    list(levelLines, '- No levels were computed.'),
    '',
    `\`*\` marks the critical path: ${(cp.workstreams ?? []).join(' -> ') || 'none'}. It takes ${min(cp.p50)} at p50 and ${min(cp.p90)} in the pessimistic scenario.`,
    'Levels are for reading only. A workstream starts as soon as its dependencies are merged.',
    '',
    `Predicted timeline at ${sched.chosen_k ?? 'n/a'} agents (p50, ${label}):`,
    '',
    '```text',
    gantt(timeline),
    '```',
    '',
    ...timeline.map((t) => `- ${t.ws}: slot ${t.slot}, minute ${num(t.start)} to ${num(t.end)}, merged at ${num(t.merged)}`),
    '',
    '```mermaid',
    mermaid,
    '```',
  ].join('\n')

  // -- sizing
  const sizingRows = (sched.table ?? []).map((r) => [
    r.k === sched.chosen_k ? `**${r.k} (chosen)**` : r.k, num(r.wall_p50), num(r.wall_p90),
    `${num2(r.speedup)}x`, num2(r.efficiency), num(r.idle_slot_minutes),
  ])
  const sizing = [
    sizingRows.length
      ? table(['Agents (k)', 'Wall-clock p50 (min)', 'Pessimistic (min)', 'Speedup', 'Efficiency', 'Idle slot-minutes'], sizingRows)
      : 'No sizing table was computed.',
    '',
    `Every number in this table is an ${label === 'uncalibrated estimate' ? label : `estimate, ${label}`}.`,
    `Chosen size: ${sched.chosen_k ?? 'n/a'} (${oneLine(sched.rule) || 'no rule recorded'}). The lower bound is ${min(sched.lower_bound_p50)}: the longest path through the graph.`,
    bottleneckSentence(sched.bottleneck),
  ].join('\n')

  // -- contracts and hotspots
  const providerOf = (id) => wss.filter((w) => (w.provides ?? []).includes(id)).map((w) => w.id)
  const contracts = (plan.contracts ?? []).length
    ? table(['Contract', 'Title', 'Artifact', 'Symbols', 'Provider', 'Consumers'], plan.contracts.map((k) => [
      k.id, k.title, code(k.artifact.path), (k.artifact.symbols ?? []).map(code).join(', '),
      idsOrNone(providerOf(k.id)), idsOrNone(c.contract_consumers?.[k.id]),
    ]))
    : 'No contracts.'
  const hotspots = (plan.hotspots ?? []).length
    ? table(['Hotspot', 'Path', 'Kind', 'Strategy', 'Owner', 'Writers', 'Origin', 'Evidence'], plan.hotspots.map((h) => [
      h.id, code(h.path), h.kind, h.strategy, h.owner ?? 'none', idsOrNone(h.writers), h.origin, h.evidence,
    ]))
    : 'No hotspots.'

  // -- environment
  const env = plan.environment ?? {}
  const baseline = (id) => {
    const b = c.baseline?.[id]
    return b ? `exit ${b.exit} in ${num(b.seconds)} s` : 'not timed'
  }
  const gateRows = ['per_worktree', 'post_merge_fast', 'final_full'].flatMap((set) => (plan.gates?.[set] ?? []).map((id) => {
    const g = (plan.gates.catalog ?? []).find((x) => x.id === id)
    return [set, id, g ? code(g.cmd) : 'unknown', baseline(id)]
  }))
  const ports = env.ports ?? {}
  const portLine = ports.strategy === 'none' || !ports.strategy ? 'none'
    : `${ports.strategy}${ports.env_var ? `, variable ${code(ports.env_var)}` : ''}${Number.isFinite(ports.base) ? `, base ${ports.base} plus 10 per worktree slot` : ''}`
  const environment = [
    `- Package manager: ${env.package_manager || 'none'}`,
    `- Setup in each worktree: ${(env.setup ?? []).length ? env.setup.map((s) => `${code(s.cmd)} (${oneLine(s.source)})`).join('; ') : 'none'}`,
    `- Dependency directories cloned into each worktree: ${(env.deps_dirs ?? []).length ? env.deps_dirs.map(code).join(', ') : 'none'}`,
    `- Env files: ${(env.env_files ?? []).length ? env.env_files.map((f) => `${code(f.path)} (${f.mode})`).join(', ') : 'none'}`,
    `- Ports: ${portLine}`,
    `- Per-worktree overrides: ${Object.keys(env.env_overrides ?? {}).length ? Object.entries(env.env_overrides).map(([k, v]) => code(`${k}=${v}`)).join(', ') : 'none'}`,
    `- Exclusive resources: ${(env.exclusive_resources ?? []).length ? env.exclusive_resources.map((r) => `${code(r.id)} (${r.kind}; ${oneLine(r.evidence)})`).join(', ') : 'none'}`,
    `- Regenerated after each merge batch: ${(plan.integration?.regenerate ?? []).length ? plan.integration.regenerate.map((r) => `${code(r.cmd)} writes ${(r.outputs ?? []).map(code).join(', ')}`).join('; ') : 'nothing'}`,
    '',
    gateRows.length ? table(['Gate set', 'Gate', 'Command', 'Baseline at base'], gateRows) : 'No gates.',
  ].join('\n')

  // -- hard gates
  const hardGates = (plan.hard_gates ?? []).length
    ? table(['ID', 'Statement', 'Enforced at', 'Proof method', 'Workstreams'], plan.hard_gates.map((h) => [
      h.id, h.statement, code(h.enforced_at), h.proof_method, idsOrNone(h.workstreams),
    ]))
    : 'No hard gates.'

  // -- risks
  const warnings = c.warnings ?? []
  const inferred = [
    ...(plan.inferred ?? []).map((text) => `- run: ${oneLine(text)}`),
    ...wss.filter((w) => (w.inferred ?? []).length).map((w) => `- ${w.id}: ${w.inferred.join(', ')}`),
  ]
  const riskNotes = wss.filter((w) => oneLine(w.risk_notes)).map((w) => `- ${w.id} (${w.risk}): ${oneLine(w.risk_notes)}`)
  const findings = Array.isArray(extras.critique?.findings) ? extras.critique.findings : []
  const finding = (f) => `- lens ${f.lens ?? '?'}, ${f.kind ?? 'finding'}, ${idsOrNone(f.workstreams)}, ${code(f.where ?? 'no location')}: ${oneLine(f.scenario)}${oneLine(f.citation) ? ` Not settled: ${oneLine(f.citation)}` : ''}`
  const unverified = findings.filter((f) => f?.verdict === 'UNVERIFIED').map(finding)
  const risks = [
    `Warnings from the plan check (${warnings.length}):`,
    '',
    list(warnings.map(warningLine), '- none'),
    '',
    'Critic findings that could not be settled:',
    '',
    list(unverified, '- none'),
    '',
    'Fields the planner inferred. The source plan did not state them:',
    '',
    list(inferred, '- none'),
    '',
    'Risk notes:',
    '',
    list(riskNotes, '- none'),
    ...(extras.waived.length ? ['', `Gates that are red at base and were waived: ${extras.waived.map(code).join(', ')}.`] : []),
  ].join('\n')

  // -- not checked. No rule code is named here: `plan check --final` looks for the codes in Risks.
  const count = (verdict) => findings.filter((f) => f?.verdict === verdict).length
  const notChecked = []
  if (extras.critiqueBroken) notChecked.push('- Independent critique: `critique.json` could not be read, so its findings are not shown.')
  else if (!extras.critique) notChecked.push('- Independent critique: not done. No critic has reviewed this plan.')
  else {
    notChecked.push(`- Independent critique: round ${extras.critique.round ?? 1}, ${findings.length} findings (${count('CONFIRMED')} confirmed, ${count('REFUTED')} refuted, ${count('UNVERIFIED')} not settled).`)
    for (const l of Array.isArray(extras.critique.skipped_lenses) ? extras.critique.skipped_lenses : []) {
      notChecked.push(`- Critic lens ${l?.lens ?? '?'} was skipped: ${oneLine(l?.why) || 'no reason recorded'}`)
    }
  }
  if (!extras.hasFacts) notChecked.push('- Mined hotspot candidates: not compared. There is no `repo-facts.json`, so shared files were not cross-checked against the write surfaces.')
  if (!extras.hasBaseline) notChecked.push('- Gates at base: not run. There is no `baseline.json`, so a gate may already be red, and gate minutes use the default.')
  notChecked.push('- Gate contention: not modelled. Gate seconds are measured alone, and several suites at once run slower.')
  notChecked.push('- Sizes (S, M, L): the planner\'s judgment. The only mechanical cross-check is a floor on the number of owned files.')

  // -- coverage
  const builders = (taskId) => wss.filter((w) => (w.tasks ?? []).includes(taskId)).map((w) => w.id)
  const coverage = (plan.source_tasks ?? []).length
    ? table(['Task', 'Section', 'Quote', 'Disposition', 'Workstreams or reason'], plan.source_tasks.map((t) => [
      t.id, t.section, `"${oneLine(t.quote)}"`, t.disposition,
      t.disposition === 'covered' ? idsOrNone(builders(t.id)) : t.why,
    ]))
    : 'The plan lists no source tasks.'

  // -- stop and ask, definition of done
  const stops = (plan.stop_and_ask ?? []).map((s) => `- ${s.id} (${oneLine(s.applies_to)}): ${oneLine(s.condition)}`)
  const questions = (plan.open_questions ?? []).map((q) => `- ${q.id}${q.blocking ? ' (blocking)' : ''}: ${oneLine(q.question)}${(q.options ?? []).length ? ` Options: ${q.options.map(oneLine).join(' / ')}.` : ''}${q.default ? ` Until answered, builders follow: ${oneLine(q.default)}.` : ''}${(q.affects ?? []).length ? ` Affects ${q.affects.join(', ')}.` : ''}`)
  const stopAndAsk = [list(stops, '- none'), '', 'Open questions:', '', list(questions, '- none')].join('\n')
  const dod = (plan.definition_of_done ?? []).map((d) => `- ${oneLine(d.check)}${d.gate ? ` (gate ${d.gate})` : ''}`)

  return {
    PLAN_HASH: c.plan_hash,
    SLUG: plan.run.slug,
    HEADER: header,
    MISSION: oneLine(plan.mission),
    LANE_MATRIX: lanes,
    WAVES: waves,
    SIZING: sizing,
    CONTRACTS: contracts,
    HOTSPOTS: hotspots,
    ENVIRONMENT: environment,
    HARD_GATES: hardGates,
    RISKS: risks,
    NOT_CHECKED: notChecked.join('\n'),
    COVERAGE: coverage,
    STOP_AND_ASK: stopAndAsk,
    DEFINITION_OF_DONE: list(dod, '- none stated'),
  }
}

// The marker `plan check --final` looks for: which plan this file was rendered from.
export const hashMarker = (hash) => `<!-- plan_hash: ${hash} -->`

// How a warning is written in the Risks section. `plan check --final` looks for exactly this
// start of line, so a code that only appears in a sentence elsewhere does not count as shown.
const warningLine = (w) => `- ${code(w.code)}${w.ws ? ` ${w.ws}` : ''}: ${oneLine(w.message)}`
export const showsWarning = (text, warningCode) => text.split('\n').some((l) => l.startsWith(`- ${code(warningCode)}`))

const NO_EXTRAS = { critique: null, critiqueBroken: false, waived: [], hasFacts: false, hasBaseline: false }

export function renderHumanPlan(plan, extras = NO_EXTRAS) {
  if (!plan.computed) throw bad('no_computed', 'the plan has no computed block; run "plan check --fill" first')
  return tidy(fillTemplate(template('tasking-plan.md'), humanSlots(plan, { ...NO_EXTRAS, ...extras })))
}

// <out or intake.out_dir>/<slug>-tasking-plan.md, relative to the project root.
export function humanPlanPath(intake, plan, out) {
  return resolve(intake.project_root, out ?? intake.out_dir ?? 'plans/swarm', `${plan.run.slug}-tasking-plan.md`)
}

async function renderCommand(ctx) {
  const { flags, positionals } = parseArgs(ctx.argv, { str: ['out'] })
  const what = positionals[0]
  if (positionals.length !== 1 || !['plan', 'briefs', 'critic-view'].includes(what)) {
    throw bad('bad_render_target', 'plan render takes one of: plan, briefs, critic-view')
  }
  if (flags.out !== undefined && what !== 'plan') throw bad('bad_flag', '--out applies to "plan render plan" only')
  const runDir = needRun(ctx)
  const plan = loadPlan(runDir)
  const p = paths(runDir)
  if (what === 'briefs') {
    const count = writeBriefs(renderBriefs(plan, runDir), runDir)
    return { count, dir: p.briefs }
  }
  if (what === 'critic-view') {
    writeJsonAtomic(p.criticView, criticView(plan))
    const intake = loadIntake(runDir)
    const briefs = CRITIC_LENSES.map((lens) => {
      const file = criticBriefPath(runDir, lens)
      writeFileAtomic(file, renderCriticBrief(plan, lens, runDir, intake.project_root))
      return file
    })
    return { path: p.criticView, briefs }
  }
  const path = humanPlanPath(loadIntake(runDir), plan, flags.out)
  writeFileAtomic(path, renderHumanPlan(plan, planExtras(runDir)))
  return { path, plan_hash: plan.computed.plan_hash, warnings: (plan.computed.warnings ?? []).length }
}

export const commands = { 'plan render': renderCommand }
