// Git plumbing for swarm.mjs. Every call names its working directory; nothing here ever runs a
// mutating command in a directory the caller did not pass in.
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { ensureDir, envFail } from './util.mjs'

// git(cwd, args, {input, env}) -> {code, stdout, stderr}. Never throws on a non-zero exit.
export function git(cwd, args, opts = {}) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    input: opts.input,
    // GIT_OPTIONAL_LOCKS=0: without it `git status` refreshes and rewrites .git/index, which
    // would change the user's checkout from a command that is meant only to read it.
    env: { ...process.env, ...(opts.env ?? {}), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 64 * 1024 * 1024,
  })
  if (r.error) throw envFail('git_unavailable', `git could not run in ${cwd}: ${r.error.message}`)
  return { code: r.status ?? 1, stdout: (r.stdout ?? '').replace(/\n+$/, ''), stderr: (r.stderr ?? '').trim() }
}

// gitOk: stdout on success, an environment failure otherwise.
export function gitOk(cwd, args, opts = {}) {
  const r = git(cwd, args, opts)
  if (r.code !== 0) {
    throw envFail('git_failed', `git ${args.join(' ')} failed in ${cwd}: ${r.stderr || r.stdout}`)
  }
  return r.stdout
}

export function revParse(cwd, ref) {
  const r = git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return r.code === 0 ? r.stdout : null
}

export function isAncestor(cwd, ancestor, descendant) {
  return git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]).code === 0
}

export function topLevel(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel'])
  return r.code === 0 ? realpathSync(r.stdout) : null
}

// The git directory shared by every worktree of the repository (absolute).
export function commonDir(cwd) {
  const out = gitOk(cwd, ['rev-parse', '--git-common-dir'])
  return realpathSync(isAbsolute(out) ? out : resolve(cwd, out))
}

export function currentBranch(cwd) {
  const r = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return r.code === 0 ? r.stdout : null // null when HEAD is detached
}

// [{path, head, branch|null, detached, locked}]
export function listWorktrees(cwd) {
  const out = gitOk(cwd, ['worktree', 'list', '--porcelain'])
  const list = []
  let cur = null
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), head: null, branch: null, detached: false, locked: false }
      list.push(cur)
    } else if (!cur) continue
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5)
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (line === 'detached') cur.detached = true
    else if (line.startsWith('locked')) cur.locked = true
  }
  return list
}

// [{xy, path}] for tracked changes and untracked files, renames reported as the new path.
export function statusPorcelain(cwd) {
  const out = gitOk(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (!out) return []
  const parts = out.split('\0').filter((p) => p.length > 0)
  const rows = []
  for (let i = 0; i < parts.length; i++) {
    const xy = parts[i].slice(0, 2)
    const path = parts[i].slice(3)
    rows.push({ xy, path })
    if (xy[0] === 'R' || xy[0] === 'C') i++ // the next field is the old path
  }
  return rows
}

// Add lines to .git/info/exclude (shared by all worktrees) when they are not there yet. A tracked
// .gitignore is never edited.
export function ensureExclude(cwd, lines) {
  const file = join(ensureDir(join(commonDir(cwd), 'info')), 'exclude')
  const have = existsSync(file) ? readFileSync(file, 'utf8').split('\n').map((l) => l.trim()) : []
  const missing = lines.filter((l) => !have.includes(l))
  if (missing.length) appendFileSync(file, `${have.length && have[have.length - 1] !== '' ? '\n' : ''}${missing.join('\n')}\n`)
  return missing
}

// Names are derived in one place so the plan, the scripts and the tests can never disagree.
// The integration branch and the workstream branches are siblings under swarm/<slug>/, which is
// why the integration branch is not `swarm/<slug>` (git cannot hold a branch and a directory of
// branches under one name).
export const names = {
  integrationBranch: (slug) => `swarm/${slug}/integration`,
  integrationRef: (slug) => `refs/heads/swarm/${slug}/integration`,
  wsBranch: (slug, id) => `swarm/${slug}/${String(id).toLowerCase()}`,
  worktreesRoot: (root) => join(root, '.claude', 'worktrees'),
  wsWorktree: (root, slug, id) => join(root, '.claude', 'worktrees', `swarm-${slug}-${String(id).toLowerCase()}`),
  integrationWorktree: (root, slug) => join(root, '.claude', 'worktrees', `swarm-${slug}-_integration`),
  scratchWorktree: (root, slug, tag) => join(root, '.claude', 'worktrees', `swarm-${slug}-_${tag}`),
}

export const TRAILER = { run: 'Swarm-Run', ws: 'Swarm-Workstream', source: 'Swarm-Source' }

// Which workstreams are merged is answered by trailers on the integration branch, never by a state
// file: Map(wsId -> {commit, source}). `baseSha..ref` bounds the walk to this run's commits.
export function trailerCommits(cwd, ref, baseSha) {
  const merged = new Map()
  if (!revParse(cwd, ref)) return merged
  const fmt = `%H%x1f%(trailers:key=${TRAILER.ws},valueonly,separator=%x1e)%x1f%(trailers:key=${TRAILER.source},valueonly,separator=%x1e)%x1d`
  const out = gitOk(cwd, ['log', `--format=${fmt}`, `${baseSha}..${ref}`])
  for (const rec of out.split('\x1d')) {
    const [commit, ws, source] = rec.replace(/^\n+/, '').split('\x1f')
    if (!commit || !ws) continue
    const id = ws.split('\x1e')[0].trim()
    // Newest first in `git log`; keep the newest commit for a workstream (a resync merges twice).
    if (id && !merged.has(id)) merged.set(id, { commit: commit.trim(), source: (source ?? '').split('\x1e')[0].trim() })
  }
  return merged
}
