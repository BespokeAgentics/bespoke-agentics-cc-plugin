// Running gate commands. A gate result here is evidence; an agent's "the gates pass" is not.
import { spawn } from 'node:child_process'
import { bad, tail } from './util.mjs'

// The environment a workstream's commands run in. `{slot}` and `{port}` in the plan's
// env_overrides are filled per worktree, so two worktrees never share a port or a database name.
export function slotEnv(plan, slot) {
  const env = { SWARM_SLOT: String(slot ?? 0), SWARM_RUN: String(plan.run?.slug ?? '') }
  const ports = plan.environment?.ports ?? {}
  const port = Number.isFinite(ports.base) ? ports.base + (slot ?? 0) * 10 : null
  for (const [key, template] of Object.entries(plan.environment?.env_overrides ?? {})) {
    env[key] = String(template)
      .replaceAll('{slot}', String(slot ?? 0))
      .replaceAll('{port}', port === null ? '' : String(port))
  }
  return env
}

// runCommand(cmd, {cwd, env, timeoutSeconds}) -> {exit, seconds, output, timed_out}
// The command runs through `sh -c` in its own process group, so a timeout kills the whole tree
// (a test runner's children included), not just the shell.
export function runCommand(cmd, opts = {}) {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const child = spawn('sh', ['-c', cmd], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let timedOut = false
    const keep = (d) => { output += d; if (output.length > 4_000_000) output = output.slice(-2_000_000) }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const timer = opts.timeoutSeconds
      ? setTimeout(() => {
        timedOut = true
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
      }, opts.timeoutSeconds * 1000)
      : null
    const done = (exit) => {
      if (timer) clearTimeout(timer)
      resolvePromise({
        exit: timedOut ? 124 : exit,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        output,
        timed_out: timedOut,
      })
    }
    child.on('error', (e) => { output += `\n${e.message}`; done(127) })
    child.on('close', (code, signal) => done(code ?? (signal ? 137 : 1)))
  })
}

export function gateById(plan, id) {
  const gate = (plan.gates?.catalog ?? []).find((g) => g.id === id)
  if (!gate) throw bad('unknown_gate', `gate ${id} is not in gates.catalog`)
  return gate
}

// runGates(plan, ids, {cwd, env, timeoutSeconds}) -> {pass, failed, timed_out, results, output}
// Gates run in the given order and stop at the first red one. `output` is the full transcript for
// a detail file; `results` is small enough for JSON.
export async function runGates(plan, ids, opts = {}) {
  const results = []
  let output = ''
  let failed = null
  let timedOut = false
  for (const id of [...new Set(ids)]) {
    const gate = gateById(plan, id)
    const r = await runCommand(gate.cmd, opts)
    results.push({ id, cmd: gate.cmd, exit: r.exit, seconds: r.seconds, timed_out: r.timed_out })
    output += `$ ${gate.cmd}   [${id}] exit ${r.exit} in ${r.seconds}s${r.timed_out ? ' (timed out)' : ''}\n${r.output}\n`
    if (r.exit !== 0) { failed = id; timedOut = r.timed_out; break }
  }
  return { pass: failed === null, failed, timed_out: timedOut, results, output, tail: tail(output) }
}

// The gates one workstream's check runs: the plan-wide per-worktree set plus its own.
export function gatesFor(plan, wsId) {
  const ws = (plan.workstreams ?? []).find((w) => w.id === wsId)
  return [...new Set([...(plan.gates?.per_worktree ?? []), ...(ws?.gates ?? [])])]
}
