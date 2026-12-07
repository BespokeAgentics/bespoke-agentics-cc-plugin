// The tasking-plan checker and the `computed` block.
//
// `plan check` is where a planner's draft meets the repository. Every rule is one row of RULES;
// the reference page is generated from that table, so the documented rules and the enforced rules
// cannot drift. `fill` then computes everything a planner must not write: the plan hash, the
// graph, tiers, minutes, brief sizes and the swarm size.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  asset, baseTree, loadIntake, needRun, planHash,
} from './facts.mjs'
import { gatesFor } from './gates.mjs'
import { git, names, revParse } from './git.mjs'
import { withLock } from './lock.mjs'
import {
  coveredBy, covers, overlaps, partition, pathForm, patternCovers,
} from './own.mjs'
import {
  ancestorsOf, contextBytes, hashMarker, humanPlanPath, planExtras, renderBriefs, renderHumanPlan,
  showsWarning, writeBriefs,
} from './render.mjs'
import { lowerBound, priorities, sizeSwarm } from './schedule.mjs'
import { paths } from './state.mjs'
import {
  EXIT, SLUG, WS_ID, bad, envFail, natCmp, parseArgs, readJson, readJsonIfExists, readText, sha1,
  writeFileAtomic, writeJsonAtomic,
} from './util.mjs'

// ---- the rule table

export const RULES = [
  // Shape and identity
  { code: 'E-SCHEMA', level: 'error', rule: 'A field has the wrong type, a required field is missing, or a field is unknown.' },
  { code: 'E-COMPUTED', level: 'error', rule: 'The draft contains `computed`. Only `plan check --fill` writes it.' },
  { code: 'E-ID', level: 'error', rule: 'An id is malformed or used twice within its kind (`WS-n`, `C-n`, `HS-n`, `HG-n`, `G-<name>`, `T<n>`, `SA-n`, `Q<n>`).' },
  { code: 'E-FINGERPRINT', level: 'error', rule: 'The source file is unreadable, or its sha1 differs from `run.source.fingerprint`.' },
  { code: 'E-BASE', level: 'error', rule: '`run.base_sha` does not resolve to a commit.' },
  // Dependencies
  { code: 'E-DEP-UNKNOWN', level: 'error', rule: 'A `depends_on` entry names a workstream that does not exist.' },
  { code: 'E-DEP-SELF', level: 'error', rule: 'A workstream depends on itself.' },
  { code: 'E-DEP-CYCLE', level: 'error', rule: 'The effective dependencies (`depends_on` plus the provider of each consumed contract) contain a cycle. The cycle is printed.' },
  { code: 'E-DEP-NOWHY', level: 'error', rule: 'An explicit `depends_on` entry has no `why`.' },
  // Contracts
  { code: 'E-CONTRACT-PROVIDER', level: 'error', rule: 'A contract has no provider, or more than one.' },
  { code: 'E-CONTRACT-UNKNOWN', level: 'error', rule: 'A workstream consumes or provides a contract that is not defined.' },
  { code: 'E-CONTRACT-ARTIFACT', level: 'error', rule: 'A contract artifact path is not covered by its provider\'s `owned_paths`.' },
  // Ownership
  { code: 'E-PATH-FORM', level: 'error', rule: 'A path is not repo-relative POSIX: absolute, a glob, a `.` or `..` segment, a backslash, or a directory entry without a trailing `/`.' },
  { code: 'E-OWN-EMPTY', level: 'error', rule: 'A workstream has no `owned_paths`.' },
  { code: 'E-OWN-OVERLAP', level: 'error', rule: 'Two workstreams own a common path and neither is an ancestor of the other in the effective graph.' },
  { code: 'E-OWN-MISSING', level: 'error', rule: 'An `existing` owned path is not tracked at `base_sha` (a directory needs at least one tracked file under it).' },
  { code: 'E-OWN-EXISTS', level: 'error', rule: 'A `new` owned path is already tracked at `base_sha`.' },
  { code: 'E-OWN-IGNORED', level: 'error', rule: 'An owned path is git-ignored, so its changes could never be committed.' },
  // Hotspots
  { code: 'E-HOTSPOT-OWNER', level: 'error', rule: 'A hotspot breaks its strategy: `reserved_slots` and `single_owner` need an `owner` whose `owned_paths` cover the path, and no other workstream on it; `generated` needs owner `@integration` and no workstream on it; `sequential` needs writers that are all ordered in the graph; `union` needs at least one writer.' },
  { code: 'E-HOTSPOT-UNDECLARED', level: 'error', rule: 'A high-confidence candidate in `repo-facts.json` (lockfile, manifest, migration directory) is inside a write surface and no hotspot declares it.' },
  // Reading
  { code: 'E-READ-MISSING', level: 'error', rule: 'A `read_first` file is not tracked at `base_sha` and is not a `new` path owned by an ancestor.' },
  { code: 'E-READ-RANGE', level: 'error', rule: 'A `read_first` line range is reversed or runs past the end of the file at `base_sha`.' },
  { code: 'E-READ-FUTURE', level: 'error', rule: 'A `read_first` file is a `new` path owned by a workstream that is not an ancestor, so it will not exist yet.' },
  // Gates and done conditions
  { code: 'E-GATE-EMPTY', level: 'error', rule: 'A workstream has no gate (`gates.per_worktree` plus its own `gates` is empty), or `post_merge_fast` or `final_full` is empty.' },
  { code: 'E-GATE-UNKNOWN', level: 'error', rule: 'A gate id is not in `gates.catalog`.' },
  { code: 'E-GATE-BASELINE', level: 'error', rule: 'A `per_worktree` or `post_merge_fast` gate is red in `baseline.json` and `approval.json` holds no waiver for it.' },
  { code: 'E-DONE-EMPTY', level: 'error', rule: 'A workstream has no `done_when`, or the plan has no `definition_of_done`.' },
  { code: 'E-DONE-VAGUE', level: 'error', rule: 'A done condition names nothing a command can observe (no backticked command, path, number, status code or quoted string), or uses a vague phrase such as "works as expected".' },
  { code: 'E-DONE-NOGATE', level: 'error', rule: 'No `done_when` item of a workstream names a gate.' },
  { code: 'E-HG-OWNER', level: 'error', rule: 'A hard gate names no workstream, or a hard gate and a workstream name each other with an unknown id.' },
  // Coverage
  { code: 'E-COVER-TASK', level: 'error', rule: 'A source task is `covered` and no workstream lists it.' },
  { code: 'E-COVER-UNKNOWN', level: 'error', rule: 'A workstream lists a task id that is not in `source_tasks`.' },
  { code: 'E-COVER-WHY', level: 'error', rule: 'A source task is `out_of_scope` or `deferred` without a `why`.' },
  { code: 'E-QUOTE', level: 'error', rule: 'A source task quote is not in the source file (whitespace is collapsed on both sides before comparing).' },
  // Environment and size
  { code: 'E-EXCL-UNKNOWN', level: 'error', rule: 'A workstream lists an exclusive id that is not in `environment.exclusive_resources`.' },
  { code: 'E-PORT', level: 'error', rule: '`environment.ports.strategy` is `fixed` and no exclusive resource of kind `port` is declared.' },
  { code: 'E-BRIEF-BUDGET', level: 'error', rule: 'With `--fill`: a workstream\'s context (brief, read-first ranges and owned existing files) is over `context_budget_bytes`.' },
  { code: 'E-WARN-HIDDEN', level: 'error', rule: 'With `--final`: a warning code is missing from the rendered human plan.' },
  { code: 'E-HASH', level: 'error', rule: 'At run start, not in `plan check`: `approval.json` is bound to a different `plan_hash`.' },
  // Warnings
  { code: 'W-OWN-SEQUENTIAL', level: 'warning', rule: 'Two workstreams own a common path and one is an ancestor of the other, so they never run at the same time.' },
  { code: 'W-HOTSPOT-CANDIDATE', level: 'warning', rule: 'A low-confidence candidate in `repo-facts.json` (barrel, registry, generated, i18n) is inside a write surface and no hotspot declares it.' },
  { code: 'W-READ-RACE', level: 'warning', rule: 'A `read_first` file is owned by a workstream that can run at the same time as the reader.' },
  { code: 'W-CONTRACT-UNUSED', level: 'warning', rule: 'A contract has no consumer.' },
  { code: 'W-OVERSIZE', level: 'warning', rule: 'A workstream is over a granularity limit: owned existing files, top-level areas, done conditions or hard gates.' },
  { code: 'W-TINY', level: 'warning', rule: 'A workstream\'s estimated build time is below its own overhead (setup, gates, validation), and it is not a contract, deps or integration workstream.' },
  { code: 'W-SIZE-LOW', level: 'warning', rule: 'The declared size is below the floor for the number of existing files the workstream owns.' },
  { code: 'W-NO-INTEGRATION', level: 'warning', rule: 'The plan has five or more workstreams and none of kind `integration`. Acceptable when the glue is out of scope and `final_full` exercises the parts together; say so in the notes.' },
  { code: 'W-DEPS-LATE', level: 'warning', rule: 'The owner of a lockfile hotspot has dependencies, so it is not at level 0.' },
  { code: 'W-GATE-DB', level: 'warning', rule: 'A gate command looks like it touches a database and no exclusive resource of kind `db` is declared.' },
  { code: 'W-GATE-UNTIMED', level: 'warning', rule: 'A gate has no baseline timing, so the estimate uses `default_gate_seconds`.' },
  { code: 'W-BRIEF-HEAVY', level: 'warning', rule: 'With `--fill`: a workstream\'s context is over 70% of `context_budget_bytes`.' },
  { code: 'W-SPEEDUP-LOW', level: 'warning', rule: 'With `--fill`: the best predicted speedup is under `planning.refusal_speedup`.' },
  { code: 'W-SEQ-CHAIN', level: 'warning', rule: 'With `--fill`: the critical path holds over half of all work.' },
  { code: 'W-MERGE-QUEUE', level: 'warning', rule: 'With `--fill`: the bottleneck is the merge queue.' },
  { code: 'W-BUDGET-P90', level: 'warning', rule: 'With `--fill`: the p50 prediction fits the budget and the pessimistic scenario does not.' },
]
const RULE = new Map(RULES.map((r) => [r.code, r]))

export function rulesMarkdown() {
  return ['| Code | Level | Rule |', '| --- | --- | --- |', ...RULES.map((r) => `| \`${r.code}\` | ${r.level} | ${r.rule} |`)].join('\n')
}

const RULES_BEGIN = '<!-- rules:begin -->'
const RULES_END = '<!-- rules:end -->'

// ---- vague done conditions

// Ported from skills/graph-harness/runtime/core/contract.ts (VAGUE_PATTERNS, ANCHOR, vaguenessOf).
// The two lists are kept identical; plan.test.mjs reads the TypeScript source and fails on drift.
export const VAGUE_PATTERNS = [
  /\b(works?|working)\b/i,
  /\blooks? (good|right|fine|ok)\b/i,
  /\b(is|are) (done|complete|finished|correct|good|fine|ok|ready)\b/i,
  /\bproperly\b/i,
  /\bas expected\b/i,
  /\bno (bugs|issues|problems)\b/i,
  /\bbehaves? correctly\b/i,
  /\bimproved?\b/i,
  /\bbetter\b/i,
]
export const ANCHOR = /(`[^`]+`|"[^"]+"|'[^']+'|\b\d+\b|\/[\w.\-\/]+|\b[\w\-]+\.(ts|js|tsx|py|md|json|yaml|yml|css|html|sql)\b|\b(exit(s)? 0|status 2\d\d|returns?)\b)/

export function vaguenessOf(check) {
  for (const p of VAGUE_PATTERNS) if (p.test(check)) return `matches vague pattern ${p}`
  if (!ANCHOR.test(check)) return 'names nothing verifiable (no path, command, number, status code or quoted string)'
  return null
}

// ---- schema (hand-written: the skill has no dependencies)

const str = (o = {}) => ({ t: 'str', ...o })
const text = str({ min: 1 })
const int = (o = {}) => ({ t: 'int', min: 1, ...o })
const oneOf = (...values) => ({ t: 'enum', values })
const arr = (of) => ({ t: 'arr', of })
const obj = (fields) => ({ t: 'obj', fields })
const opt = (spec) => ({ ...spec, optional: true })
const nullable = (spec) => ({ ...spec, nullable: true })
const ids = arr(text)

export const KINDS = ['contract', 'deps', 'feature', 'refactor', 'migration', 'test', 'docs', 'integration']
export const STRATEGIES = ['reserved_slots', 'single_owner', 'sequential', 'generated', 'union']
const SIZES = ['S', 'M', 'L']

function schemaFor(limits) {
  const done = obj({ check: text, gate: opt(nullable(str())) })
  return obj({
    schema_version: { t: 'const', value: 1 },
    run: obj({
      slug: str({ pattern: SLUG, hint: 'a kebab-case slug' }),
      source: obj({
        kind: oneOf('plan'), path: text,
        fingerprint: str({ pattern: /^sha1:[0-9a-f]{40}$/, hint: 'sha1:<40 hex>' }),
      }),
      base_ref: nullable(text),
      base_sha: str({ pattern: /^[0-9a-f]{40}$/, hint: 'a full 40-hex commit id' }),
      integration_branch: text,
      budget_minutes: { t: 'num', above: 0 },
      max_agents: int(),
      limits: obj({
        build_attempts: int(), integrate_rounds: int(), max_failures: int(), batch: int(),
        checks_per_ws: int(), gate_timeout_seconds: int(),
        // Both may be 0, and a plan written before they existed has neither.
        gates_at_once: opt(int({ min: 0 })), check_reruns: opt(int({ min: 0 })),
      }),
    }),
    verdict: oneOf('swarm', 'sequential', 'blocked'),
    verdict_reason: str(),
    mission: text,
    source_tasks: arr(obj({
      id: text, section: str(), quote: text,
      disposition: oneOf('covered', 'out_of_scope', 'deferred'), why: opt(nullable(str())),
    })),
    environment: obj({
      package_manager: str(),
      setup: arr(obj({ cmd: text, source: str() })),
      deps_dirs: arr(text),
      env_files: arr(obj({ path: text, mode: oneOf('copy', 'template', 'absent') })),
      exclusive_resources: arr(obj({ id: text, kind: text, evidence: opt(str()) })),
      ports: obj({
        strategy: oneOf('none', 'env', 'fixed'), env_var: opt(str()), base: opt(int()), evidence: opt(str()),
      }),
      env_overrides: { t: 'map' },
    }),
    gates: obj({
      catalog: arr(obj({ id: text, cmd: text, source: opt(str()) })),
      per_worktree: ids, post_merge_fast: ids, final_full: ids,
    }),
    integration: obj({ regenerate: arr(obj({ cmd: text, outputs: arr(text) })) }),
    guardrails: arr(text),
    hard_gates: arr(obj({ id: text, statement: text, enforced_at: text, proof_method: text, workstreams: ids })),
    contracts: arr(obj({ id: text, title: text, artifact: obj({ path: text, symbols: arr(text) }) })),
    hotspots: arr(obj({
      id: text, path: text, kind: text, strategy: oneOf(...STRATEGIES), owner: nullable(text), writers: ids,
      evidence: opt(str()), origin: oneOf('mined', 'planner'),
    })),
    workstreams: arr(obj({
      id: text, title: text, goal: text, kind: oneOf(...KINDS), tasks: ids,
      owned_paths: arr(obj({
        path: text, type: oneOf('file', 'dir'), state: oneOf('existing', 'new'), except: opt(arr(text)),
      })),
      read_first: arr(obj({
        path: text, lines: opt(nullable(str({ pattern: /^[1-9][0-9]*-[1-9][0-9]*$/, hint: '"a-b" with line numbers from 1' }))), why: text,
      })),
      consumes: ids, provides: ids,
      depends_on: arr(obj({ on: text, why: opt(nullable(str())) })),
      gates: ids, done_when: arr(done), hard_gates: ids, exclusive: ids,
      size: oneOf(...SIZES), risk: oneOf('low', 'medium', 'high'),
      risk_notes: opt(str()), notes: opt(str({ max: limits.granularity.notes_max_chars })),
      tier_override: opt(nullable(obj({ model: text, effort: text, why: opt(str()) }))),
      inferred: opt(arr(text)),
    })),
    stop_and_ask: arr(obj({ id: text, condition: text, applies_to: text })),
    definition_of_done: arr(done),
    // `default` is the option builders follow until the user answers a non-blocking question.
    open_questions: arr(obj({
      id: text, question: text, options: arr(text), blocking: { t: 'bool' }, affects: ids,
      default: opt(nullable(str())),
    })),
    // Run-level choices the planner proposed and the plan did not state (a gate placed in the
    // fast set, a strategy picked for a hotspot). Per-workstream ones live on the workstream.
    inferred: opt(arr(text)),
  })
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : `a ${typeof v}`)

function validate(value, spec, at, fail) {
  if (value === null && spec.nullable) return
  const where = at || 'the draft'
  switch (spec.t) {
    case 'str':
      if (typeof value !== 'string') return fail(`${where} must be a string, got ${typeName(value)}`)
      if (spec.min && value.trim().length < spec.min) return fail(`${where} must not be empty`)
      if (spec.max && value.length > spec.max) return fail(`${where} is ${value.length} characters; the limit is ${spec.max}`)
      if (spec.pattern && !spec.pattern.test(value)) return fail(`${where} must be ${spec.hint}, got "${value}"`)
      return
    case 'int':
      if (!Number.isInteger(value) || value < spec.min) fail(`${where} must be a whole number, ${spec.min} or more, got ${JSON.stringify(value)}`)
      return
    case 'num':
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= spec.above) fail(`${where} must be a number above ${spec.above}, got ${JSON.stringify(value)}`)
      return
    case 'bool':
      if (typeof value !== 'boolean') fail(`${where} must be true or false, got ${typeName(value)}`)
      return
    case 'const':
      if (value !== spec.value) fail(`${where} must be ${JSON.stringify(spec.value)}, got ${JSON.stringify(value)}`)
      return
    case 'enum':
      if (!spec.values.includes(value)) fail(`${where} must be one of ${spec.values.join(', ')}, got ${JSON.stringify(value)}`)
      return
    case 'map':
      if (!isObj(value)) return fail(`${where} must be an object, got ${typeName(value)}`)
      for (const [k, v] of Object.entries(value)) if (typeof v !== 'string') fail(`${where}.${k} must be a string, got ${typeName(v)}`)
      return
    case 'arr':
      if (!Array.isArray(value)) return fail(`${where} must be an array, got ${typeName(value)}`)
      value.forEach((v, i) => validate(v, spec.of, `${at}[${i}]`, fail))
      return
    case 'obj':
      if (!isObj(value)) return fail(`${where} must be an object, got ${typeName(value)}`)
      for (const [name, field] of Object.entries(spec.fields)) {
        const path = at ? `${at}.${name}` : name
        if (!(name in value)) { if (!field.optional) fail(`${path} is missing`); continue }
        validate(value[name], field, path, fail)
      }
      for (const name of Object.keys(value)) {
        if (!(name in spec.fields)) fail(`${at ? `${at}.${name}` : name} is not a known field`)
      }
      return
    default:
      throw new Error(`unknown schema type ${spec.t}`)
  }
}

// ---- inputs

// Everything `plan check` reads besides the draft, gathered once.
export function loadCheckCtx(runDir) {
  const p = paths(runDir)
  const intake = loadIntake(runDir)
  const defaults = asset('calibration.default.json')
  const measured = readJsonIfExists(p.calibration)
  const calibration = measured
    ? {
      ...defaults, ...measured,
      build_minutes: { ...defaults.build_minutes, ...(measured.build_minutes ?? {}) },
      validate_minutes: { ...defaults.validate_minutes, ...(measured.validate_minutes ?? {}) },
      attempt_factor: { ...defaults.attempt_factor, ...(measured.attempt_factor ?? {}) },
    }
    : defaults
  return {
    runDir,
    root: intake.project_root,
    intake,
    limits: asset('limits.json'),
    roster: asset('roster.json'),
    calibration,
    facts: readJsonIfExists(p.facts),
    baseline: readJsonIfExists(p.baseline),
    approval: readJsonIfExists(p.approval),
  }
}

// baseline.json -> { 'G-id': {exit, seconds} }. The file is written by `baseline`; both a bare
// map and a map under `gates` are read.
function baselineGates(baseline) {
  const raw = isObj(baseline?.gates) ? baseline.gates : baseline
  const out = {}
  if (!isObj(raw)) return out
  for (const [id, v] of Object.entries(raw)) {
    if (isObj(v) && Number.isFinite(v.exit)) out[id] = { exit: v.exit, seconds: Number.isFinite(v.seconds) ? v.seconds : null }
  }
  return out
}

// The same field `preflight` reads; `approve --waive <gate-id>` writes it.
function waivedGates(approval) {
  const list = approval?.answers?.waive_baseline
  return new Set(Array.isArray(list) ? list : [])
}

// ---- graph

// Direct effective dependencies: explicit depends_on plus the provider of every consumed contract.
export function effectiveDeps(draft) {
  const wss = draft.workstreams ?? []
  const known = new Set(wss.map((w) => w.id))
  const providers = new Map()
  for (const w of wss) for (const c of w.provides ?? []) providers.set(c, [...(providers.get(c) ?? []), w.id])
  const deps = {}
  for (const w of wss) {
    const set = new Set((w.depends_on ?? []).map((d) => d.on).filter((id) => known.has(id) && id !== w.id))
    for (const c of w.consumes ?? []) for (const id of providers.get(c) ?? []) if (id !== w.id) set.add(id)
    deps[w.id] = [...set].sort(natCmp)
  }
  return deps
}

// The first cycle in natural id order, as [a, b, ..., a], or null.
function findCycle(deps) {
  const state = new Map() // id -> 1 on the stack, 2 done
  const stack = []
  const visit = (id) => {
    state.set(id, 1)
    stack.push(id)
    for (const d of deps[id] ?? []) {
      if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d]
      if (!state.has(d)) { const hit = visit(d); if (hit) return hit }
    }
    stack.pop()
    state.set(id, 2)
    return null
  }
  for (const id of Object.keys(deps).sort(natCmp)) {
    if (!state.has(id)) { const hit = visit(id); if (hit) return hit }
  }
  return null
}

// Topological levels, for display. Only called on an acyclic graph.
export function levelsOf(deps) {
  const level = new Map()
  const of = (id) => {
    if (!level.has(id)) level.set(id, (deps[id] ?? []).length ? 1 + Math.max(...deps[id].map(of)) : 0)
    return level.get(id)
  }
  const out = []
  for (const id of Object.keys(deps).sort(natCmp)) (out[of(id)] ??= []).push(id)
  return out.map((l) => l ?? [])
}

// ---- estimates (references/sizing.md, "Durations")

const round1 = (x) => Math.round(x * 10) / 10
const sum = (xs) => xs.reduce((a, b) => a + b, 0)
const uniq = (xs) => [...new Set(xs)]

export function estimate(draft, ctx) {
  const cal = ctx.calibration
  const base = baselineGates(ctx.baseline)
  const untimed = new Set()
  const gateMinutes = (id) => {
    const s = base[id]?.seconds
    if (!Number.isFinite(s)) { untimed.add(id); return cal.default_gate_seconds / 60 }
    return s / 60
  }
  const per = {}
  for (const w of draft.workstreams ?? []) {
    const gates = sum(gatesFor(draft, w.id).map(gateMinutes))
    const validateMin = cal.validate_minutes[w.size]
    const attempts = cal.attempt_factor[w.risk]
    const overhead = cal.setup_minutes + gates + validateMin
    const build50 = cal.build_minutes[w.size].p50 * attempts
    const build90 = cal.build_minutes[w.size].p90 * attempts
    per[w.id] = {
      p50: round1(overhead + build50), p90: round1(overhead + build90), overhead: round1(overhead), build_p50: round1(build50),
    }
  }
  const mergeMinutes = round1(cal.merge_overhead_minutes + sum(uniq(draft.gates?.post_merge_fast ?? []).map(gateMinutes)))
  return { per, mergeMinutes, untimed: [...untimed].sort(natCmp), baseline: base }
}

// ---- the checker

function reporter(draft) {
  const errors = []
  const warnings = []
  return {
    errors,
    warnings,
    add(code, message, at = {}) {
      const rule = RULE.get(code)
      if (!rule) throw new Error(`unknown rule ${code}`)
      const item = { code, ...(at.ws ? { ws: at.ws } : {}), ...(at.path ? { path: at.path } : {}), message }
      ;(rule.level === 'error' ? errors : warnings).push(item)
    },
    has: (code) => errors.some((e) => e.code === code),
    // "workstreams[2].size ..." -> WS-2, so a schema error names the lane it is in.
    wsAt(path) {
      const m = /^workstreams\[(\d+)\]/.exec(path)
      const id = m ? draft.workstreams?.[Number(m[1])]?.id : null
      return typeof id === 'string' && WS_ID.test(id) ? id : undefined
    },
  }
}

const ID_FORMS = [
  ['workstreams', WS_ID, 'WS-n'],
  ['contracts', /^C-(0|[1-9][0-9]*)$/, 'C-n'],
  ['hotspots', /^HS-(0|[1-9][0-9]*)$/, 'HS-n'],
  ['hard_gates', /^HG-(0|[1-9][0-9]*)$/, 'HG-n'],
  ['source_tasks', /^T(0|[1-9][0-9]*)$/, 'T<n>'],
  ['stop_and_ask', /^SA-(0|[1-9][0-9]*)$/, 'SA-n'],
  ['open_questions', /^Q(0|[1-9][0-9]*)$/, 'Q<n>'],
]
const GATE_ID = /^G-[A-Za-z0-9][A-Za-z0-9_.-]*$/
const normalize = (s) => String(s).replace(/\s+/g, ' ').trim()

// checkDraft(draft, ctx) -> {errors, warnings}. ctx comes from loadCheckCtx. Reads git at
// run.base_sha; writes nothing.
export function checkDraft(draft, ctx) {
  const rep = reporter(draft)
  const done = () => ({ errors: rep.errors, warnings: rep.warnings })
  if (!isObj(draft)) {
    rep.add('E-SCHEMA', `the draft must be a JSON object, got ${typeName(draft)}`)
    return done()
  }
  if ('computed' in draft) rep.add('E-COMPUTED', 'the draft contains `computed`; remove it (plan check --fill writes it)')
  const { computed, ...planner } = draft
  validate(planner, schemaFor(ctx.limits), '', (message) => {
    rep.add('E-SCHEMA', message, { ws: rep.wsAt(message) })
  })
  // Every later rule reads fields by shape, so a draft that is not well formed stops here.
  if (rep.has('E-SCHEMA')) return done()

  const root = ctx.root
  const limits = ctx.limits
  const wss = draft.workstreams
  const byId = new Map(wss.map((w) => [w.id, w]))

  // -- ids
  for (const [field, form, hint] of ID_FORMS) {
    const seen = new Set()
    for (const item of draft[field]) {
      const at = field === 'workstreams' && WS_ID.test(item.id) ? { ws: item.id } : {}
      if (!form.test(item.id)) rep.add('E-ID', `${field}: "${item.id}" is not of the form ${hint}`, at)
      else if (seen.has(item.id)) rep.add('E-ID', `${field}: ${item.id} is used twice`, at)
      seen.add(item.id)
    }
  }
  const gateIds = new Set()
  for (const g of draft.gates.catalog) {
    if (!GATE_ID.test(g.id)) rep.add('E-ID', `gates.catalog: "${g.id}" is not of the form G-<name>`)
    else if (gateIds.has(g.id)) rep.add('E-ID', `gates.catalog: ${g.id} is used twice`)
    gateIds.add(g.id)
  }
  if (draft.run.integration_branch !== names.integrationBranch(draft.run.slug)) {
    rep.add('E-SCHEMA', `run.integration_branch must be ${names.integrationBranch(draft.run.slug)} (the script derives it from the slug)`)
  }

  // -- source file and base commit
  const sourcePath = resolve(root, draft.run.source.path)
  let source = null
  try { source = readFileSync(sourcePath) } catch { /* reported below */ }
  if (source === null) rep.add('E-FINGERPRINT', `the source file ${draft.run.source.path} cannot be read`, { path: draft.run.source.path })
  else {
    const actual = `sha1:${sha1(source)}`
    if (actual !== draft.run.source.fingerprint) {
      rep.add('E-FINGERPRINT', `${draft.run.source.path} is ${actual}, the run was started on ${draft.run.source.fingerprint}; the plan changed after intake`, { path: draft.run.source.path })
    }
  }
  let tree = null
  if (!revParse(root, draft.run.base_sha)) rep.add('E-BASE', `run.base_sha ${draft.run.base_sha} does not resolve to a commit in ${root}`)
  else tree = baseTree(root, draft.run.base_sha)

  // -- dependencies and contracts
  const contractIds = new Set(draft.contracts.map((c) => c.id))
  for (const w of wss) {
    for (const d of w.depends_on) {
      if (d.on === w.id) rep.add('E-DEP-SELF', `${w.id} depends on itself`, { ws: w.id })
      else if (!byId.has(d.on)) rep.add('E-DEP-UNKNOWN', `${w.id} depends on ${d.on}, which is not a workstream`, { ws: w.id })
      if (!normalize(d.why ?? '')) rep.add('E-DEP-NOWHY', `${w.id} depends on ${d.on} without a why`, { ws: w.id })
    }
    for (const [verb, list] of [['consumes', w.consumes], ['provides', w.provides]]) {
      for (const c of list) if (!contractIds.has(c)) rep.add('E-CONTRACT-UNKNOWN', `${w.id} ${verb} ${c}, which is not a contract`, { ws: w.id })
    }
  }
  const deps = effectiveDeps(draft)
  const cycle = findCycle(deps)
  if (cycle) rep.add('E-DEP-CYCLE', `dependency cycle: ${cycle.join(' -> ')}`, { ws: cycle[0] })
  const anc = ancestorsOf(deps)
  const isAncestor = (a, of) => anc.get(of)?.has(a) ?? false
  const ordered = (a, b) => isAncestor(a, b) || isAncestor(b, a)

  // -- path form. A malformed entry is left out of every later path rule.
  const formOk = (path, type, what, at) => {
    const why = pathForm(path, type)
    if (why) rep.add('E-PATH-FORM', `${what} "${path}": ${why}`, { ...at, path })
    return !why
  }
  const owned = new Map() // ws id -> its well-formed entries
  for (const w of wss) {
    if (!w.owned_paths.length) rep.add('E-OWN-EMPTY', `${w.id} owns no path`, { ws: w.id })
    const good = []
    for (const e of w.owned_paths) {
      let ok = formOk(e.path, e.type, `${w.id} owned path`, { ws: w.id })
      for (const x of e.except ?? []) {
        if (!formOk(x, undefined, `${w.id} except`, { ws: w.id })) ok = false
        else if (ok && !patternCovers(e.path, x)) {
          rep.add('E-PATH-FORM', `${w.id} except "${x}" is not under "${e.path}"`, { ws: w.id, path: x })
          ok = false
        }
      }
      if (ok) good.push(e)
    }
    owned.set(w.id, good)
  }
  const touching = (path) => wss.filter((w) => overlaps(owned.get(w.id), [{ path }]).length).map((w) => w.id)

  // -- ownership against the tree at base
  if (tree) {
    for (const w of wss) {
      for (const e of owned.get(w.id)) {
        const isDir = e.type === 'dir'
        if (e.state === 'existing') {
          const there = isDir ? tree.under(e.path).length > 0 : tree.has(e.path)
          if (!there) rep.add('E-OWN-MISSING', `${w.id}: ${e.path} is marked existing and ${isDir ? 'no file is tracked under it' : 'is not tracked'} at base`, { ws: w.id, path: e.path })
        } else {
          const there = isDir
            ? tree.underFolded(e.path).length > 0 || tree.hasFolded(e.path.slice(0, -1))
            : tree.hasFolded(e.path) || tree.underFolded(`${e.path}/`).length > 0
          if (there) rep.add('E-OWN-EXISTS', `${w.id}: ${e.path} is marked new and is already tracked at base`, { ws: w.id, path: e.path })
        }
      }
    }
  }
  const allOwned = uniq(wss.flatMap((w) => owned.get(w.id).map((e) => e.path)))
  if (allOwned.length) {
    // Tracked files are never reported by check-ignore, so this catches the paths a workstream
    // would create and `check` could then never stage.
    const r = git(root, ['check-ignore', '-z', '--stdin'], { input: allOwned.join('\0') })
    if (r.code !== 0 && r.code !== 1) throw envFail('git_failed', `git check-ignore failed in ${root}: ${r.stderr}`)
    const ignored = new Set(r.stdout.split('\0').filter(Boolean))
    for (const w of wss) {
      for (const e of owned.get(w.id)) {
        if (ignored.has(e.path)) rep.add('E-OWN-IGNORED', `${w.id}: ${e.path} is git-ignored; its changes could not be committed`, { ws: w.id, path: e.path })
      }
    }
  }

  // -- overlap between workstreams
  for (let i = 0; i < wss.length; i++) {
    for (let j = i + 1; j < wss.length; j++) {
      const [a, b] = [wss[i], wss[j]]
      const hits = overlaps(owned.get(a.id), owned.get(b.id))
      if (!hits.length) continue
      const shown = hits.slice(0, 3).map((h) => (h.a === h.b ? h.a : `${h.a} and ${h.b}`)).join('; ')
      if (ordered(a.id, b.id)) {
        rep.add('W-OWN-SEQUENTIAL', `${a.id} and ${b.id} both own ${shown}; they are ordered in the graph, so they never run together`, { ws: a.id, path: hits[0].a })
      } else {
        rep.add('E-OWN-OVERLAP', `${a.id} and ${b.id} both own ${shown} and can run at the same time; give the path one owner, or order the two`, { ws: a.id, path: hits[0].a })
      }
    }
  }

  // -- contracts
  for (const c of draft.contracts) {
    const providers = wss.filter((w) => w.provides.includes(c.id))
    if (providers.length !== 1) {
      rep.add('E-CONTRACT-PROVIDER', `${c.id} has ${providers.length === 0 ? 'no provider' : `${providers.length} providers (${providers.map((w) => w.id).join(', ')})`}; it needs exactly one`)
    }
    if (formOk(c.artifact.path, 'file', `${c.id} artifact`, {}) && providers.length === 1 && !coveredBy(owned.get(providers[0].id), c.artifact.path)) {
      rep.add('E-CONTRACT-ARTIFACT', `${c.id}: ${c.artifact.path} is not in the write surface of its provider ${providers[0].id}`, { ws: providers[0].id, path: c.artifact.path })
    }
    if (!wss.some((w) => w.consumes.includes(c.id))) rep.add('W-CONTRACT-UNUSED', `${c.id} has no consumer`)
  }

  // -- hotspots
  for (const h of draft.hotspots) {
    if (!formOk(h.path, undefined, `${h.id} path`, {})) continue
    const fail = (message) => rep.add('E-HOTSPOT-OWNER', `${h.id} (${h.strategy}) ${h.path}: ${message}`, { path: h.path })
    const on = touching(h.path)
    const unknownWriters = h.writers.filter((id) => !byId.has(id))
    if (unknownWriters.length) fail(`writers ${unknownWriters.join(', ')} are not workstreams`)
    if (h.strategy === 'reserved_slots' || h.strategy === 'single_owner') {
      if (!byId.has(h.owner)) fail(`owner ${h.owner ?? 'null'} is not a workstream`)
      else if (!coveredBy(owned.get(h.owner), h.path)) fail(`owner ${h.owner} does not own the path`)
      const others = on.filter((id) => id !== h.owner)
      if (others.length) fail(`only the owner may write it, and ${others.join(', ')} also ${others.length === 1 ? 'owns' : 'own'} it`)
    } else if (h.strategy === 'generated') {
      if (h.owner !== '@integration') fail(`owner must be "@integration", got ${JSON.stringify(h.owner)}`)
      if (on.length) fail(`no workstream may own a generated file, and ${on.join(', ')} ${on.length === 1 ? 'does' : 'do'}`)
    } else if (h.strategy === 'sequential') {
      const writers = h.writers.filter((id) => byId.has(id))
      if (!h.writers.length) fail('writers is empty')
      for (let i = 0; i < writers.length; i++) {
        for (let j = i + 1; j < writers.length; j++) {
          if (!ordered(writers[i], writers[j])) fail(`writers ${writers[i]} and ${writers[j]} are not ordered in the graph`)
        }
      }
    } else if (h.strategy === 'union' && !h.writers.length) fail('writers is empty')
    if (h.kind === 'lockfile' && byId.has(h.owner) && deps[h.owner].length) {
      rep.add('W-DEPS-LATE', `${h.owner} owns the lockfile ${h.path} and waits for ${deps[h.owner].join(', ')}; a dependency change should land at level 0`, { ws: h.owner, path: h.path })
    }
  }
  // Mined candidates. Without repo-facts.json there is nothing to compare against.
  for (const cand of ctx.facts?.hotspot_candidates ?? []) {
    if (typeof cand?.path !== 'string' || pathForm(cand.path)) continue
    const on = touching(cand.path)
    if (!on.length) continue
    const declared = draft.hotspots.some((h) => patternCovers(h.path, cand.path) || patternCovers(cand.path, h.path))
    if (declared) continue
    const code = cand.confidence === 'high' ? 'E-HOTSPOT-UNDECLARED' : 'W-HOTSPOT-CANDIDATE'
    rep.add(code, `${cand.path} (${cand.kind}) is in the write surface of ${on.join(', ')} and no hotspot declares it`, { ws: on[0], path: cand.path })
  }

  // -- read_first
  for (const w of wss) {
    for (const r of w.read_first) {
      if (!formOk(r.path, 'file', `${w.id} read_first`, { ws: w.id }) || !tree) continue
      const at = { ws: w.id, path: r.path }
      if (tree.has(r.path)) {
        if (r.lines) {
          const [a, b] = r.lines.split('-').map(Number)
          const n = tree.lineCount(r.path)
          if (a > b) rep.add('E-READ-RANGE', `${w.id}: ${r.path} lines ${r.lines} is reversed`, at)
          else if (b > n) rep.add('E-READ-RANGE', `${w.id}: ${r.path} lines ${r.lines} runs past the end; the file has ${n} lines at base`, at)
        }
        const racing = wss.filter((o) => o.id !== w.id && coveredBy(owned.get(o.id), r.path) && !ordered(o.id, w.id)).map((o) => o.id)
        if (racing.length) rep.add('W-READ-RACE', `${w.id} reads ${r.path} while ${racing.join(', ')} may be changing it`, at)
        continue
      }
      const creators = wss.filter((o) => coveredBy(owned.get(o.id).filter((e) => e.state === 'new'), r.path)).map((o) => o.id)
      if (!creators.length) rep.add('E-READ-MISSING', `${w.id}: ${r.path} is not tracked at base and no ancestor creates it`, at)
      else if (!creators.some((id) => isAncestor(id, w.id))) {
        rep.add('E-READ-FUTURE', `${w.id}: ${r.path} is created by ${creators.join(', ')}, which ${creators.length === 1 ? 'is' : 'are'} not merged before ${w.id} starts`, at)
      }
    }
  }

  // -- gates
  const unknownGate = (id, where, at = {}) => {
    if (!gateIds.has(id)) rep.add('E-GATE-UNKNOWN', `${where} names ${id}, which is not in gates.catalog`, at)
  }
  for (const set of ['per_worktree', 'post_merge_fast', 'final_full']) {
    for (const id of draft.gates[set]) unknownGate(id, `gates.${set}`)
  }
  for (const set of ['post_merge_fast', 'final_full']) {
    if (!draft.gates[set].length) rep.add('E-GATE-EMPTY', `gates.${set} is empty`)
  }
  const dbResource = draft.environment.exclusive_resources.some((r) => r.kind === 'db')
  for (const g of draft.gates.catalog) {
    if (!dbResource && /migrat|db:push|prisma|drizzle-kit/.test(g.cmd)) {
      rep.add('W-GATE-DB', `${g.id} (${g.cmd}) looks like it touches a database and no exclusive resource of kind db is declared`)
    }
  }
  const base = baselineGates(ctx.baseline)
  if (ctx.baseline) {
    const waived = waivedGates(ctx.approval)
    for (const id of uniq([...draft.gates.per_worktree, ...draft.gates.post_merge_fast])) {
      if (base[id] && base[id].exit !== 0 && !waived.has(id)) {
        rep.add('E-GATE-BASELINE', `${id} is red at base (exit ${base[id].exit}); every workstream would inherit the failure. Fix it first, or record a waiver with "approve --waive ${id}"`)
      }
    }
  }

  // -- done conditions and hard gates
  const hardGateIds = new Set(draft.hard_gates.map((h) => h.id))
  for (const w of wss) {
    const at = { ws: w.id }
    for (const id of w.gates) unknownGate(id, `${w.id} gates`, at)
    if (!uniq([...draft.gates.per_worktree, ...w.gates]).length) rep.add('E-GATE-EMPTY', `${w.id} has no gate: gates.per_worktree and its own gates are both empty`, at)
    if (!w.done_when.length) rep.add('E-DONE-EMPTY', `${w.id} has no done_when`, at)
    else if (!w.done_when.some((d) => d.gate)) rep.add('E-DONE-NOGATE', `${w.id}: no done_when item names a gate`, at)
    for (const d of w.done_when) {
      if (d.gate) unknownGate(d.gate, `${w.id} done_when`, at)
      const why = vaguenessOf(d.check)
      if (why) rep.add('E-DONE-VAGUE', `${w.id}: "${d.check}" is not verifiable: ${why}`, at)
    }
    for (const id of w.hard_gates) if (!hardGateIds.has(id)) rep.add('E-HG-OWNER', `${w.id} lists ${id}, which is not a hard gate`, at)
    for (const id of w.exclusive) {
      if (!draft.environment.exclusive_resources.some((r) => r.id === id)) rep.add('E-EXCL-UNKNOWN', `${w.id} holds ${id}, which is not in environment.exclusive_resources`, at)
    }
  }
  if (!draft.definition_of_done.length) rep.add('E-DONE-EMPTY', 'the plan has no definition_of_done')
  for (const d of draft.definition_of_done) {
    if (d.gate) unknownGate(d.gate, 'definition_of_done')
    const why = vaguenessOf(d.check)
    if (why) rep.add('E-DONE-VAGUE', `definition_of_done: "${d.check}" is not verifiable: ${why}`)
  }
  for (const h of draft.hard_gates) {
    const unknown = h.workstreams.filter((id) => !byId.has(id))
    if (!h.workstreams.length) rep.add('E-HG-OWNER', `${h.id} names no workstream; a hard gate needs one that proves it`)
    else if (unknown.length) rep.add('E-HG-OWNER', `${h.id} names ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not workstreams`)
  }

  // -- coverage
  const taskIds = new Set(draft.source_tasks.map((t) => t.id))
  const normSource = source === null ? null : normalize(source.toString('utf8'))
  for (const t of draft.source_tasks) {
    if (t.disposition === 'covered') {
      if (!wss.some((w) => w.tasks.includes(t.id))) rep.add('E-COVER-TASK', `${t.id} is covered and no workstream lists it`)
    } else if (!normalize(t.why ?? '')) rep.add('E-COVER-WHY', `${t.id} is ${t.disposition} without a why`)
    if (normSource !== null && !normSource.includes(normalize(t.quote))) {
      rep.add('E-QUOTE', `${t.id}: the quote is not in ${draft.run.source.path}: "${normalize(t.quote).slice(0, 80)}"`)
    }
  }
  for (const w of wss) {
    for (const id of w.tasks) if (!taskIds.has(id)) rep.add('E-COVER-UNKNOWN', `${w.id} lists ${id}, which is not a source task`, { ws: w.id })
  }

  // -- environment
  if (draft.environment.ports.strategy === 'fixed' && !draft.environment.exclusive_resources.some((r) => r.kind === 'port')) {
    rep.add('E-PORT', 'ports.strategy is fixed, so two worktrees cannot serve at once; declare an exclusive resource of kind port and list it on the workstreams that need the server')
  }

  // -- size
  const g = limits.granularity
  const rank = (size) => SIZES.indexOf(size)
  const est = estimate(draft, ctx)
  for (const id of est.untimed) rep.add('W-GATE-UNTIMED', `${id} has no baseline timing; the estimate uses ${ctx.calibration.default_gate_seconds} s`)
  for (const w of wss) {
    const at = { ws: w.id }
    const existing = owned.get(w.id).filter((e) => e.state === 'existing')
    const files = tree ? [...tree.files.keys()].filter((p) => existing.some((e) => covers(e, p))).length : 0
    const areas = uniq(owned.get(w.id).map((e) => (e.path.includes('/') ? e.path.split('/')[0] : '(root)')))
    const hard = draft.hard_gates.filter((h) => h.workstreams.includes(w.id) || w.hard_gates.includes(h.id)).length
    const over = []
    if (files > g.max_owned_existing_files) over.push(`${files} owned existing files (limit ${g.max_owned_existing_files})`)
    if (areas.length > g.max_top_level_areas) over.push(`${areas.length} top-level areas (limit ${g.max_top_level_areas})`)
    if (w.done_when.length > g.max_done_when) over.push(`${w.done_when.length} done conditions (limit ${g.max_done_when})`)
    if (hard > g.max_hard_gates) over.push(`${hard} hard gates (limit ${g.max_hard_gates})`)
    if (over.length) rep.add('W-OVERSIZE', `${w.id} is large: ${over.join(', ')}; consider splitting it`, at)

    const floor = files >= g.size_floor_files.L ? 'L' : files >= g.size_floor_files.M ? 'M' : 'S'
    if (rank(w.size) < rank(floor)) rep.add('W-SIZE-LOW', `${w.id} is sized ${w.size} and owns ${files} existing files; the floor for that many is ${floor}`, at)

    const e = est.per[w.id]
    if (e.build_p50 < e.overhead && !['contract', 'deps', 'integration'].includes(w.kind)) {
      rep.add('W-TINY', `${w.id}: about ${e.build_p50} min of building against ${e.overhead} min of setup, gates and validation; merge it into a neighbour`, at)
    }
  }
  if (wss.length >= 5 && !wss.some((w) => w.kind === 'integration')) {
    rep.add('W-NO-INTEGRATION', `${wss.length} workstreams and none of kind integration; confirm that the final gate exercises the parts together, or add one`)
  }
  return done()
}

// ---- the computed block

function tierFor(ws, roster, hasHardGate) {
  const rule = roster.rules.find((r) => (r.kinds === null || r.kinds.includes(ws.kind))
    && (r.risks === null || r.risks.includes(ws.risk))
    && (r.hard_gate === null || r.hard_gate === hasHardGate))
  if (!rule) throw new Error(`roster.json has no rule for kind ${ws.kind}, risk ${ws.risk}`)
  const tier = { build: { ...rule.build }, validate: { ...rule.validate }, rule: rule.id }
  // An override replaces the builder only: validation stays as strict as the roster asks.
  if (ws.tier_override) {
    tier.build = { model: ws.tier_override.model, effort: ws.tier_override.effort }
    tier.rule = 'override'
  }
  return tier
}

// fill(draft, ctx, checked?) -> {plan, briefs, errors, warnings}. `plan` is the draft plus
// `computed`, or null when the draft has errors. Writes nothing; the same draft and run directory
// always give the same plan.
export function fill(draft, ctx, checked = checkDraft(draft, ctx)) {
  const errors = [...checked.errors]
  const warnings = [...checked.warnings]
  if (errors.length) return { plan: null, briefs: null, errors, warnings }
  const warn = (code, message, ws) => warnings.push({ code, ...(ws ? { ws } : {}), message })

  const { computed: _ignored, ...planner } = draft
  const wss = planner.workstreams
  const limits = ctx.limits
  const deps = effectiveDeps(planner)
  const levels = levelsOf(deps)
  const est = estimate(planner, ctx)
  const lanes = (key) => wss.map((w) => ({
    id: w.id, deps: deps[w.id], exclusive: [...w.exclusive], work: est.per[w.id][key], overhead: est.per[w.id].overhead,
  }))
  const p50 = lanes('p50')
  const p90 = lanes('p90')
  const merge = { minutes: est.mergeMinutes, batch: planner.run.limits.batch }

  const prio = wss.length ? priorities(p50) : {}
  const priority = wss.map((w) => w.id).sort((a, b) => prio[b] - prio[a] || natCmp(a, b))
  const consumers = {}
  for (const c of planner.contracts) consumers[c.id] = wss.filter((w) => w.consumes.includes(c.id)).map((w) => w.id).sort(natCmp)
  const tiers = {}
  for (const w of wss) {
    const hard = planner.hard_gates.some((h) => h.workstreams.includes(w.id)) || w.hard_gates.length > 0
    tiers[w.id] = tierFor(w, ctx.roster, hard)
  }
  const estimates = {}
  for (const w of wss) estimates[w.id] = { p50: est.per[w.id].p50, p90: est.per[w.id].p90, overhead: est.per[w.id].overhead }

  let schedule = {
    table: [], chosen_k: 0, rule: 'no workstreams', sequential_p50: 0, lower_bound_p50: 0,
    fits_budget: true, bottleneck: { kind: 'none', detail: '' }, timeline: [],
  }
  let critical = { workstreams: [], p50: 0, p90: 0 }
  if (wss.length) {
    const widest = Math.max(...levels.map((l) => l.length))
    schedule = sizeSwarm({
      p50, p90, cap: Math.min(planner.run.max_agents, widest), budgetMinutes: planner.run.budget_minutes,
      merge, tolerance: limits.planning.k_tolerance,
    })
    const path = lowerBound({ workstreams: p50, merge }).path
    critical = {
      workstreams: path,
      p50: round1(sum(path.map((id) => est.per[id].p50))),
      p90: round1(sum(path.map((id) => est.per[id].p90))),
    }
  }

  const prov = ctx.calibration._provenance ?? {}
  const plan = {
    ...planner,
    computed: {
      plan_hash: planHash(planner),
      deps_effective: deps,
      levels,
      priority,
      contract_consumers: consumers,
      tiers,
      estimates,
      briefs: {},
      baseline: est.baseline,
      critical_path: critical,
      schedule,
      calibration: { source: prov.source === 'measured' ? 'measured' : 'defaults', label: prov.label ?? 'uncalibrated estimate', n: prov.n ?? {} },
      warnings: [],
    },
  }

  // Briefs are rendered here, in memory, because their size is part of the plan.
  const briefs = renderBriefs(plan, ctx.runDir)
  const tree = baseTree(ctx.root, planner.run.base_sha)
  const p = paths(ctx.runDir)
  const budget = limits.granularity.context_budget_bytes
  for (const w of wss) {
    const briefBytes = Buffer.byteLength(briefs[w.id].worker)
    const context = contextBytes(w, briefBytes, tree)
    plan.computed.briefs[w.id] = { path: p.brief(w.id), brief_bytes: briefBytes, context_bytes: context, budget_bytes: budget }
    const tokens = Math.round(context / limits.granularity.bytes_per_token)
    if (context > budget) {
      errors.push({ code: 'E-BRIEF-BUDGET', ws: w.id, message: `${w.id} needs ${context} bytes of context (about ${tokens} tokens, estimate); the budget is ${budget}. Split it, or narrow read_first` })
    } else if (context > limits.granularity.brief_heavy_ratio * budget) {
      warn('W-BRIEF-HEAVY', `${w.id} needs ${context} bytes of context (about ${tokens} tokens, estimate), over ${Math.round(limits.granularity.brief_heavy_ratio * 100)}% of the budget of ${budget}`, w.id)
    }
  }

  if (wss.length) {
    const label = plan.computed.calibration.label
    const best = Math.max(...schedule.table.map((r) => r.speedup))
    if (best < limits.planning.refusal_speedup) {
      warn('W-SPEEDUP-LOW', `the best predicted speedup is ${best}x, under ${limits.planning.refusal_speedup}x; a sequential run may serve as well (${label})`)
    }
    const total = sum(wss.map((w) => est.per[w.id].p50))
    if (critical.p50 > 0.5 * total) {
      warn('W-SEQ-CHAIN', `the critical path ${critical.workstreams.join(' -> ')} holds ${Math.round((critical.p50 / total) * 100)}% of all work (${critical.p50} of ${round1(total)} min, ${label})`)
    }
    if (schedule.bottleneck?.kind === 'merge_queue') {
      warn('W-MERGE-QUEUE', `the bottleneck is the merge queue (${schedule.bottleneck.detail}); fewer, larger workstreams or a lighter fast gate would help`)
    }
    const row = schedule.table.find((r) => r.k === schedule.chosen_k)
    if (schedule.fits_budget && row && row.wall_p90 > planner.run.budget_minutes) {
      warn('W-BUDGET-P90', `p50 fits the ${planner.run.budget_minutes}-minute budget (${row.wall_p50} min) and the pessimistic scenario does not (${row.wall_p90} min, ${label})`)
    }
  }
  plan.computed.warnings = warnings.map((w) => ({ code: w.code, ...(w.ws ? { ws: w.ws } : {}), message: w.message }))
  return { plan: errors.length ? null : plan, briefs: errors.length ? null : briefs, errors, warnings }
}

// ---- commands

async function checkCommand(ctx) {
  const { flags } = parseArgs(ctx.argv, { bool: ['fill', 'final'], str: ['draft'] })
  const runDir = needRun(ctx)
  loadIntake(runDir) // exit 3 before a lock directory is created in a run that does not exist
  // One check at a time per run: the plan, its briefs and the report are one consistent set.
  return withLock(runDir, 'plan', () => checkLocked(ctx, runDir, flags))
}

function checkLocked(ctx, runDir, flags) {
  const p = paths(runDir)
  const draftPath = flags.draft ? resolve(ctx.cwd, flags.draft) : p.draft
  const draft = readJson(draftPath)
  const env = loadCheckCtx(runDir)
  let result = checkDraft(draft, env)
  let plan = null
  // --final judges the finished plan, so it fills too.
  if ((flags.fill || flags.final) && !result.errors.length) {
    const filled = fill(draft, env, result)
    result = { errors: filled.errors, warnings: filled.warnings }
    plan = filled.plan
    if (plan) {
      writeJsonAtomic(p.plan, plan)
      writeBriefs(filled.briefs, runDir)
    }
  }
  let humanPath = null
  if (flags.final && plan) {
    humanPath = humanPlanPath(env.intake, plan)
    // Render when there is no plan file for this hash. One that exists is read as it is: the rule
    // is there to catch a plan whose risks were edited out after it was rendered.
    const marker = hashMarker(plan.computed.plan_hash)
    if (!existsSync(humanPath) || !readText(humanPath).includes(marker)) writeFileAtomic(humanPath, renderHumanPlan(plan, planExtras(runDir)))
    const shown = readText(humanPath)
    for (const code of uniq(result.warnings.map((w) => w.code))) {
      if (!showsWarning(shown, code)) {
        result.errors.push({ code: 'E-WARN-HIDDEN', path: humanPath, message: `${code} is a warning on this plan and ${humanPath} does not show it; render the plan again` })
      }
    }
  }
  writeJsonAtomic(p.checkReport, { errors: result.errors, warnings: result.warnings })
  const failed = result.errors.length > 0
  const row = plan?.computed.schedule.table.find((r) => r.k === plan.computed.schedule.chosen_k)
  return {
    ...(failed ? { kind: 'plan_invalid', exit: EXIT.NEGATIVE } : {}),
    errors: result.errors.length,
    warnings: result.warnings.length,
    error_codes: uniq(result.errors.map((e) => e.code)),
    warning_codes: uniq(result.warnings.map((w) => w.code)),
    report_path: p.checkReport,
    ...(plan ? {
      plan_path: p.plan,
      plan_hash: plan.computed.plan_hash,
      chosen_k: plan.computed.schedule.chosen_k,
      wall_p50: row?.wall_p50 ?? null,
      wall_p90: row?.wall_p90 ?? null,
      // The two numbers a planner needs to know when to stop re-cutting: nothing beats the
      // lower bound, and the sequential time is what the speedup is measured against.
      lower_bound_p50: plan.computed.schedule.lower_bound_p50,
      sequential_p50: plan.computed.schedule.sequential_p50,
      fits_budget: plan.computed.schedule.fits_budget,
      bottleneck: plan.computed.schedule.bottleneck,
      speedup: row?.speedup ?? null,
    } : {}),
    ...(humanPath ? { human_plan_path: humanPath } : {}),
  }
}

async function rulesCommand(ctx) {
  const { flags } = parseArgs(ctx.argv, { bool: ['markdown'], str: ['check'] })
  const markdown = rulesMarkdown()
  if (flags.check !== undefined) {
    const file = resolve(ctx.cwd, flags.check)
    if (!existsSync(file)) throw bad('unreadable', `cannot read ${file}`)
    const doc = readText(file)
    const a = doc.indexOf(RULES_BEGIN)
    const b = doc.indexOf(RULES_END)
    if (a === -1 || b === -1 || b < a) throw bad('no_rule_markers', `${file} has no ${RULES_BEGIN} ... ${RULES_END} section`)
    const match = doc.slice(a + RULES_BEGIN.length, b).trim() === markdown
    return match
      ? { match: true, file, count: RULES.length }
      : { kind: 'rules_drift', exit: EXIT.NEGATIVE, match: false, file, count: RULES.length, message: `the rule table in ${file} differs from the checker; paste the output of "plan rules --markdown" between the markers` }
  }
  return flags.markdown ? { count: RULES.length, markdown } : { rules: RULES }
}

async function ownsCommand(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['ws'] })
  const runDir = needRun(ctx)
  const p = paths(runDir)
  if (!flags.ws) throw bad('no_ws', 'plan owns needs --ws <id>')
  // Ownership is planner data, so the draft serves until the filled plan exists.
  const file = existsSync(p.plan) ? p.plan : p.draft
  const plan = readJson(file)
  if (!(plan.workstreams ?? []).some((w) => w.id === flags.ws)) throw bad('unknown_ws', `${flags.ws} is not a workstream in ${file}`)
  const asked = ctx.readStdin().split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0)
  const { ok, offenders } = partition(plan, flags.ws, asked)
  return { ...(offenders.length ? { kind: 'ownership', exit: EXIT.NEGATIVE } : {}), ws: flags.ws, ok, offenders }
}

export const commands = {
  'plan check': checkCommand,
  'plan rules': rulesCommand,
  'plan owns': ownsCommand,
}
