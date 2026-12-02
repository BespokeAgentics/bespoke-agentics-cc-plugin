// Intake and the small bookkeeping commands around a plan: resolve the argument, mine the
// repository, seed the draft, record the approval, recompute calibration, print the planner pin.
import {
  existsSync, readFileSync, readdirSync, renameSync, statSync,
} from 'node:fs'
import {
  basename, extname, isAbsolute, join, relative, resolve,
} from 'node:path'
import {
  ASSETS_DIR, SKILL_DIR, asset, cpuCount, loadIntake, mineFacts, needRun, planHash,
} from './facts.mjs'
import {
  currentBranch, git, names, revParse, topLevel,
} from './git.mjs'
import { paths } from './state.mjs'
import {
  EXIT, SLUG, bad, ensureDir, natCmp, nowMs, parseArgs, readJson, readJsonIfExists, refuse, sha1,
  writeFileAtomic, writeJsonAtomic,
} from './util.mjs'

const SLUG_MAX = 40
const SUPERSEDED = /-superseded(-\d+)?$/

export function slugOf(stem) {
  // NFKD splits an accented letter into the letter and a combining mark; dropping the marks
  // keeps "Über" as "uber" instead of "u-ber".
  return stem.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX).replace(/-+$/, '')
}

// "4h" -> 240, "90m" -> 90. Anything else is bad input: a budget is never guessed.
export function parseBudget(text) {
  const m = /^([1-9][0-9]*)(h|m)$/.exec(String(text))
  if (!m) throw bad('bad_budget', `--budget takes <n>h or <n>m, got "${text}"`)
  return Number(m[1]) * (m[2] === 'h' ? 60 : 1)
}

// The agent cap: the request (or the default), then the two bounds. The reason names which one won.
export function agentCap(requested, limits = asset('limits.json')) {
  const planning = limits.planning
  const cpus = cpuCount()
  let n = planning.max_agents_default
  let reason = `default (${planning.max_agents_default})`
  if (requested !== undefined) {
    if (!/^[1-9][0-9]*$/.test(String(requested))) throw bad('bad_max_agents', `--max-agents takes a positive integer, got "${requested}"`)
    n = Number(requested)
    reason = `--max-agents ${n}`
  }
  if (n > planning.max_agents_ceiling) {
    n = planning.max_agents_ceiling
    reason = `clamped to the ceiling of ${planning.max_agents_ceiling}`
  }
  const byCpu = Math.max(1, cpus - 2)
  if (n > byCpu) {
    n = byCpu
    reason = `clamped to CPUs - 2 (${cpus} CPUs)`
  }
  return { max_agents: n, max_agents_reason: reason }
}

// `--resume` takes an optional slug, which the shared flag parser cannot express. Lift it out.
function takeResume(argv) {
  const rest = []
  let resume = false
  let slug = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--resume') {
      resume = true
      if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) slug = argv[++i]
    } else if (a.startsWith('--resume=')) {
      resume = true
      slug = a.slice(9)
    } else rest.push(a)
  }
  return { resume, slug, rest }
}

function repoStops(root, baseSha, branch) {
  const stops = []
  if (branch === null) stops.push({ code: 'detached_head', detail: 'HEAD is detached; check out a branch so the run has a base ref' })
  if (git(root, ['rev-parse', '--is-shallow-repository']).stdout === 'true') {
    stops.push({ code: 'shallow_clone', detail: 'the repository is a shallow clone; run "git fetch --unshallow" first' })
  }
  const tree = git(root, ['ls-tree', '-r', baseSha]).stdout.split('\n')
  const subs = tree.filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1))
  if (subs.length) stops.push({ code: 'submodules', detail: `submodules are not provisioned into worktrees: ${subs.slice(0, 5).join(', ')}` })
  return stops
}

// Newest change to any file directly inside a run directory. The directory's own mtime only moves
// when an entry is added or removed, which misses appends to events.jsonl.
function lastTouched(dir) {
  let t = statSync(dir).mtimeMs
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile()) t = Math.max(t, statSync(join(dir, e.name)).mtimeMs)
  }
  return t
}

function listRuns(root) {
  const home = join(root, '.swarm')
  if (!existsSync(home)) return []
  return readdirSync(home, { withFileTypes: true })
    .filter((e) => e.isDirectory() && SLUG.test(e.name) && !SUPERSEDED.test(e.name))
    .map((e) => join(home, e.name))
    .filter((dir) => existsSync(paths(dir).intake))
    .map((dir) => ({ dir, t: lastTouched(dir) }))
    .sort((a, b) => b.t - a.t || natCmp(a.dir, b.dir))
}

function supersede(runDir) {
  for (let n = 1; ; n++) {
    const to = `${runDir}-superseded${n === 1 ? '' : `-${n}`}`
    if (!existsSync(to)) { renameSync(runDir, to); return to }
  }
}

function readableFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

async function resolveCommand(ctx) {
  const { resume, slug: resumeSlug, rest } = takeResume(ctx.argv)
  const { flags } = parseArgs(rest, { bool: ['force'], str: ['project', 'target', 'budget', 'max-agents', 'out'] })
  const project = resolve(ctx.cwd, flags.project ?? '.')
  const root = existsSync(project) ? topLevel(project) : null
  if (!root) throw bad('not_a_repo', `${project} is not inside a git repository`)
  const baseSha = revParse(root, 'HEAD')
  if (!baseSha) throw bad('no_commits', `${root} has no commits; a run needs a base commit`)
  const baseRef = currentBranch(root)

  if (resume) {
    if (resumeSlug !== null && !SLUG.test(resumeSlug)) throw bad('bad_slug', `not a run slug: ${resumeSlug}`)
    const runs = listRuns(root)
    const hit = resumeSlug === null ? runs[0] : runs.find((r) => basename(r.dir) === resumeSlug)
    if (!hit) {
      throw refuse('no_run', resumeSlug === null ? `no run to resume under ${join(root, '.swarm')}` : `no run "${resumeSlug}" under ${join(root, '.swarm')}`)
    }
    const intake = readJson(paths(hit.dir).intake)
    return {
      target: 'resume',
      slug: intake.slug, run_dir: hit.dir, plan_path: intake.plan_path, fingerprint: intake.fingerprint,
      base_ref: intake.base_ref, base_sha: intake.base_sha, budget_minutes: intake.budget_minutes,
      max_agents: intake.max_agents, max_agents_reason: intake.max_agents_reason, out_dir: intake.out_dir,
      existing_run: true, reusable: true, stops: [],
    }
  }

  if (flags.target === undefined || flags.target === '') throw bad('no_target', 'intake resolve needs --target <plan-path-or-task> (or --resume)')
  const limits = asset('limits.json')
  const budget = flags.budget === undefined ? limits.planning.budget_minutes_default : parseBudget(flags.budget)
  const cap = agentCap(flags['max-agents'], limits)
  const outDir = flags.out ?? 'plans/swarm'
  const stops = repoStops(root, baseSha, baseRef)
  const common = {
    base_ref: baseRef, base_sha: baseSha, budget_minutes: budget, ...cap, out_dir: outDir,
  }

  // A target that names a readable file is a plan. Anything else is a task: the skill drafts a
  // plan from it first and calls this again with the file, so nothing is created here.
  const file = [resolve(project, flags.target), resolve(root, flags.target)].find(readableFile)
  if (!file) {
    return {
      ...(stops.length ? { kind: 'stops', exit: EXIT.NEGATIVE } : {}),
      target: 'task', slug: null, run_dir: null, plan_path: null, fingerprint: null,
      ...common, existing_run: false, reusable: false, stops,
    }
  }

  const slug = slugOf(basename(file, extname(file)))
  if (!SLUG.test(slug)) throw bad('bad_slug', `cannot derive a run slug from the file name "${basename(file)}"`)
  const rel = relative(root, file)
  // A plan outside the repository keeps its absolute path; inside, the path is repo-relative.
  const planPath = rel.startsWith('..') || isAbsolute(rel) ? file : rel.split('\\').join('/')
  const fingerprint = `sha1:${sha1(readFileSync(file))}`
  const runDir = join(root, '.swarm', slug)
  const p = paths(runDir)

  const before = readJsonIfExists(p.intake)
  const existing = before !== null
  const reusable = existing
    && before.fingerprint === fingerprint && before.base_sha === baseSha
    && before.budget_minutes === budget && before.max_agents === cap.max_agents
  let supersededTo = null
  if (flags.force && existsSync(runDir)) supersededTo = supersede(runDir)

  // An existing run that differs is left exactly as it is: the caller decides between --resume
  // and --force. Overwriting its intake here would make the next identical call look reusable.
  const write = flags.force || !existing || reusable
  if (write) {
    ensureDir(runDir)
    writeFileAtomic(join(root, '.swarm', '.gitignore'), '*\n')
    writeJsonAtomic(p.intake, {
      kind: 'plan', slug, run_dir: runDir, project_root: root, plan_path: planPath, fingerprint,
      ...common, stops,
    })
  }
  return {
    ...(stops.length ? { kind: 'stops', exit: EXIT.NEGATIVE } : {}),
    target: 'plan', slug, run_dir: runDir, plan_path: planPath, fingerprint,
    ...common, existing_run: existing, reusable, stops,
    ...(supersededTo ? { superseded_to: supersededTo } : {}),
    ...(write ? {} : { intake_written: false }),
  }
}

async function factsCommand(ctx) {
  parseArgs(ctx.argv, {})
  const runDir = needRun(ctx)
  const intake = loadIntake(runDir)
  if (!revParse(intake.project_root, intake.base_sha)) throw refuse('bad_base', `base_sha ${intake.base_sha} does not resolve in ${intake.project_root}`)
  const facts = mineFacts(intake.project_root, intake.base_sha)
  const p = paths(runDir)
  writeJsonAtomic(p.facts, facts)
  return {
    path: p.facts, hotspots: facts.hotspot_counts, package_manager: facts.package_manager,
    env_files: facts.env_files.length, ports: facts.ports.length, compose_services: facts.compose_services,
  }
}

// The `run` block of a draft, from intake.json. Also what the checker compares a draft against.
export function runBlock(intake) {
  return {
    slug: intake.slug,
    source: { kind: 'plan', path: intake.plan_path, fingerprint: intake.fingerprint },
    base_ref: intake.base_ref,
    base_sha: intake.base_sha,
    integration_branch: names.integrationBranch(intake.slug),
    budget_minutes: intake.budget_minutes,
    max_agents: intake.max_agents,
    limits: { ...asset('limits.json').run },
  }
}

async function seedCommand(ctx) {
  const { flags } = parseArgs(ctx.argv, { bool: ['force'] })
  const runDir = needRun(ctx)
  const intake = loadIntake(runDir)
  const p = paths(runDir)
  if (existsSync(p.draft) && !flags.force) {
    let current = null
    try { current = JSON.parse(readFileSync(p.draft, 'utf8')) } catch { /* an unreadable draft holds no work to lose */ }
    const n = Array.isArray(current?.workstreams) ? current.workstreams.length : 0
    if (n > 0) throw refuse('draft_exists', `${p.draft} already has ${n} workstreams; pass --force to replace it`, { path: p.draft })
  }
  const skeleton = readJson(join(ASSETS_DIR, 'templates', 'tasking-plan.draft.json'))
  // Key order is kept as the skeleton has it (not sorted): the planner reads this file top down.
  const draft = { ...skeleton, run: runBlock(intake) }
  writeFileAtomic(p.draft, `${JSON.stringify(draft, null, 2)}\n`)
  return { path: p.draft }
}

// Gates the user accepted as red at base. They live in `answers.waive_baseline`, which is also
// where `preflight` reads them.
function waivedIn(approval) {
  const list = approval?.answers?.waive_baseline
  return Array.isArray(list) ? list.filter((g) => typeof g === 'string') : []
}

async function approveCommand(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['k', 'answers'], multi: ['waive'] })
  const runDir = needRun(ctx)
  const p = paths(runDir)
  const before = readJsonIfExists(p.approval)
  for (const g of flags.waive ?? []) if (!/^G-[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(g)) throw bad('bad_gate_id', `--waive takes a gate id, got "${g}"`)
  const merge = (answers) => {
    const waived = [...new Set([...waivedIn(before), ...waivedIn({ answers }), ...(flags.waive ?? [])])].sort(natCmp)
    return waived.length ? { ...(answers ?? {}), waive_baseline: waived } : answers
  }

  // `--waive` alone records that the user accepts a gate that is red at base. It comes before a
  // plan exists (a red baseline gate fails `plan check`), so it binds to no plan hash and
  // approves nothing: the run still needs `approve --k`.
  if (flags.k === undefined) {
    if (!(flags.waive ?? []).length) throw bad('no_k', 'approve needs --k <n> (or --waive <gate-id> to record a red-baseline waiver)')
    const answers = merge(before?.answers ?? null)
    writeJsonAtomic(p.approval, {
      plan_hash: before?.plan_hash ?? null, k: before?.k ?? null, approved_ms: before?.approved_ms ?? null, answers,
    })
    return { plan_hash: before?.plan_hash ?? null, k: before?.k ?? null, waive_baseline: answers.waive_baseline }
  }

  if (!/^[1-9][0-9]*$/.test(flags.k)) throw bad('bad_k', `--k takes a positive integer, got "${flags.k}"`)
  if (!existsSync(p.plan)) throw refuse('no_plan', `no tasking-plan.json in ${runDir}; run "plan check --fill" first`)
  const plan = readJson(p.plan)
  const hash = plan.computed?.plan_hash
  if (!hash) throw refuse('no_plan', `${p.plan} has no computed.plan_hash; run "plan check --fill" again`)
  // The approval is for the plan the user was shown. A draft edited since the last fill is a
  // different plan, even though the old tasking-plan.json is still on disk.
  if (existsSync(p.draft)) {
    const draftHash = planHash(readJson(p.draft))
    if (draftHash !== hash) throw refuse('stale_plan', 'the draft changed after the last "plan check --fill"; fill it again before approving', { plan_hash: hash, draft_hash: draftHash })
  }
  const k = Number(flags.k)
  if (k > plan.run.max_agents) throw bad('bad_k', `--k ${k} is above the agent cap of ${plan.run.max_agents}`)
  const given = flags.answers === undefined ? null : readJson(resolve(ctx.cwd, flags.answers))
  if (given !== null && (typeof given !== 'object' || Array.isArray(given))) throw bad('bad_answers', '--answers must hold a JSON object')
  const answers = merge(given)
  writeJsonAtomic(p.approval, { plan_hash: hash, k, approved_ms: nowMs(), answers })
  return { plan_hash: hash, k, waive_baseline: waivedIn({ answers }) }
}

function median(sorted) {
  const n = sorted.length
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2
}
// Nearest-rank p90: with 5 samples it is the largest, which is the honest reading of so few.
function p90(sorted) { return sorted[Math.ceil(0.9 * sorted.length) - 1] }
const round1 = (x) => Math.round(x * 10) / 10

async function calibrateCommand(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['project'] })
  const project = resolve(ctx.cwd, flags.project ?? (ctx.runDir ? join(ctx.runDir, '..', '..') : '.'))
  const home = join(topLevel(project) ?? project, '.swarm')
  const historyPath = join(home, 'history.jsonl')
  const defaults = asset('calibration.default.json')
  const sizes = Object.keys(defaults.build_minutes)
  const samples = Object.fromEntries(sizes.map((s) => [s, { build: [], validate: [] }]))
  let skipped = 0
  if (existsSync(historyPath)) {
    for (const line of readFileSync(historyPath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let row = null
      try { row = JSON.parse(line) } catch { skipped++; continue }
      const bucket = samples[row?.size]
      if (!bucket || !(Number.isFinite(row.build_minutes) && row.build_minutes > 0)) { skipped++; continue }
      // A history line holds the build time of every attempt added together, and the estimate is
      // build(size) x attempts(risk). Dividing by the factor of the line's own risk keeps the
      // retries from being counted twice.
      bucket.build.push(row.build_minutes / (defaults.attempt_factor[row.risk] ?? 1))
      if (Number.isFinite(row.validate_minutes) && row.validate_minutes > 0) bucket.validate.push(row.validate_minutes)
    }
  }
  const out = {
    ...defaults,
    build_minutes: { ...defaults.build_minutes },
    validate_minutes: { ...defaults.validate_minutes },
  }
  const n = {}
  const measured = []
  for (const size of sizes) {
    const build = samples[size].build.sort((a, b) => a - b)
    const validate = samples[size].validate.sort((a, b) => a - b)
    n[size] = build.length
    if (build.length < defaults.min_samples) continue
    measured.push(size)
    out.build_minutes[size] = { p50: round1(median(build)), p90: round1(Math.max(p90(build), median(build))) }
    if (validate.length >= defaults.min_samples) out.validate_minutes[size] = round1(median(validate))
  }
  const rest = sizes.filter((s) => !measured.includes(s))
  // The label travels onto every rendered number, so it says exactly which sizes are measured.
  const label = measured.length === 0
    ? defaults._provenance.label
    : `calibrated on n = ${measured.map((s) => `${n[s]} (${s})`).join(', ')}${rest.length ? `; ${rest.join(', ')} uncalibrated` : ''}`
  out._provenance = measured.length === 0
    ? { ...defaults._provenance, n }
    : { source: 'measured', label, n, history: 'history.jsonl' }
  const path = join(ensureDir(home), 'calibration.json')
  writeJsonAtomic(path, out)
  return { path, n, measured, label, skipped }
}

// model: and effort: from the YAML frontmatter of the planner's agent file. The skill launches the
// planner with these, so the pin has one source.
export function parsePin(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return { model: null, effort: null }
  const field = (name) => {
    const hit = new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(m[1])
    if (!hit) return null
    const value = hit[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2')
    return value.length ? value : null
  }
  return { model: field('model'), effort: field('effort') }
}

async function plannerPinCommand(ctx) {
  const { flags } = parseArgs(ctx.argv, { str: ['agent-file'] })
  // skills/swarm-orchestrate/ -> the plugin root is two levels up.
  const file = flags['agent-file'] ? resolve(ctx.cwd, flags['agent-file']) : join(SKILL_DIR, '..', '..', 'agents', 'swarm-planner.md')
  if (!readableFile(file)) throw refuse('no_agent_file', `no planner agent file at ${file}`, { agent_file: file })
  return { ...parsePin(readFileSync(file, 'utf8')), agent_file: resolve(file) }
}

export const commands = {
  'intake resolve': resolveCommand,
  'intake facts': factsCommand,
  'intake seed': seedCommand,
  approve: approveCommand,
  calibrate: calibrateCommand,
  'planner-pin': plannerPinCommand,
}
