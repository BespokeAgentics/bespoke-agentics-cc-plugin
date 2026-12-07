// A directory lock. Many agents call swarm.mjs at the same moment, so every write to the event
// log, and the whole of `integrate`, runs under one of these.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, nowMs, refuse, sleepMs } from './util.mjs'

function alive(pid) {
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

// SWARM_LOCK_TIMEOUT_MS lets a test prove the timeout without waiting two minutes.
const defaultTimeout = () => Number(process.env.SWARM_LOCK_TIMEOUT_MS) || 120000

// One attempt to take the lock. Returns 'taken', 'retry' (a stale lock was just broken) or
// 'held'; throws the refusal when a live lock has outlasted the timeout.
function tryAcquire(dir, name, started, timeoutMs) {
  const owner = join(dir, 'owner.json')
  try {
    mkdirSync(dir)
    writeFileSync(owner, JSON.stringify({ pid: process.pid, t: nowMs() }))
    return 'taken'
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
  let holder = null
  try { holder = JSON.parse(readFileSync(owner, 'utf8')) } catch { /* owner file not written yet */ }
  // A dead owner is stale. So is a lock directory that has had no readable owner for over 2s:
  // its creator died between mkdir and writing the owner file. The age is the directory's own,
  // not how long this caller has waited, or a patient caller could break a lock that is one
  // instant old.
  let stale
  if (holder) stale = !alive(holder.pid)
  else {
    try { stale = Date.now() - statSync(dir).mtimeMs > 2000 } catch { return 'retry' } // just released
  }
  if (stale) { rmSync(dir, { recursive: true, force: true }); return 'retry' }
  if (Date.now() - started > timeoutMs) {
    throw refuse('lock_timeout', `lock "${name}" is held by pid ${holder?.pid ?? 'unknown'}`, { lock: name })
  }
  return 'held'
}

const lockDir = (runDir, name) => join(ensureDir(join(runDir, 'locks')), `${name}.lock`)

// withLock(runDir, name, fn, {timeoutMs}) -> fn()'s value, for a SYNCHRONOUS fn.
// A lock whose owner process is gone is broken and taken. A live lock that outlasts the timeout is
// a refusal (exit 3), never a silent wait. Do not pass an async function: the lock would be
// released as soon as the promise is returned. Use withLockAsync for that.
export function withLock(runDir, name, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? defaultTimeout()
  const dir = lockDir(runDir, name)
  const started = Date.now()
  while (tryAcquire(dir, name, started, timeoutMs) !== 'taken') sleepMs(25)
  try { return fn() } finally { rmSync(dir, { recursive: true, force: true }) }
}

// withLockAsync(runDir, name, fn, {timeoutMs}) -> Promise of fn()'s value. The lock is held until
// the promise settles, so it can span a gate run or a whole `integrate` call. The wait is a
// timer, not a blocking sleep, because the holder may be an async call in this same process.
export async function withLockAsync(runDir, name, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? defaultTimeout()
  const dir = lockDir(runDir, name)
  const started = Date.now()
  while (tryAcquire(dir, name, started, timeoutMs) !== 'taken') {
    await new Promise((r) => setTimeout(r, 25))
  }
  try { return await fn() } finally { rmSync(dir, { recursive: true, force: true }) }
}

// ---- Slots: a counting lock ---------------------------------------------------------------------
// `count` directory locks named `<prefix>-0` … `<prefix>-<count-1>`. A caller holds one of them
// (withSlotAsync) or every one of them (withAllSlotsAsync). `check` uses them to bound how many
// gate runs load the machine at once, and to run a red gate again with nothing beside it.
//
// The wait has no timeout of its own: a slot whose owner process is gone is broken like any other
// lock, and a live owner is bounded by its own gate timeout. SWARM_SLOT_POLL_MS shortens the poll
// for tests.
const slotPoll = () => Number(process.env.SWARM_SLOT_POLL_MS) || 200
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
export const slotNames = (prefix, count) => Array.from({ length: Math.max(0, count) }, (_, i) => `${prefix}-${i}`)

// withSlotAsync(runDir, prefix, count, fn) -> Promise of fn()'s value, holding any one slot.
export async function withSlotAsync(runDir, prefix, count, fn) {
  const names = slotNames(prefix, count)
  if (!names.length) return fn()
  const started = Date.now()
  let held = null
  while (held === null) {
    for (const name of names) {
      if (tryAcquire(lockDir(runDir, name), name, started, Infinity) === 'taken') { held = lockDir(runDir, name); break }
    }
    if (held === null) await pause(slotPoll())
  }
  try { return await fn() } finally { rmSync(held, { recursive: true, force: true }) }
}

// withAllSlotsAsync(runDir, prefix, count, fn) -> Promise of fn()'s value, holding every slot.
// The slots are taken in index order and kept while it waits for the next one, so the callers
// that hold one slot each drain out and no new one gets in ahead of it for long.
export async function withAllSlotsAsync(runDir, prefix, count, fn) {
  const names = slotNames(prefix, count)
  const started = Date.now()
  const held = []
  try {
    for (const name of names) {
      const dir = lockDir(runDir, name)
      while (tryAcquire(dir, name, started, Infinity) !== 'taken') await pause(slotPoll())
      held.push(dir)
    }
    return await fn()
  } finally {
    for (const dir of held) rmSync(dir, { recursive: true, force: true })
  }
}

// Used by `resume`: clear locks left by processes that no longer exist. Returns the names broken.
export function breakStaleLocks(runDir, names) {
  const broken = []
  for (const name of names) {
    const dir = join(runDir, 'locks', `${name}.lock`)
    let holder = null
    try { holder = JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) } catch { continue }
    if (!alive(holder.pid)) { rmSync(dir, { recursive: true, force: true }); broken.push(name) }
  }
  return broken
}
