// The escape guard: a content snapshot of the user's checkout, taken at `init` and compared at
// every `check`. An agent that writes to the project root instead of its worktree leaves no trace
// in its own branch, so the only place to see it is here.
//
// `git status` alone cannot do this job: it prints ` M` whether or not an already-modified file
// changed again. The snapshot records a content hash for every modified, deleted and untracked
// file (each listed separately), so a second edit to a file that was already dirty shows up.
// Same method as skills/edge-cases/scripts/tree_state.py. Read-only: nothing here writes to the
// checkout, and GIT_OPTIONAL_LOCKS=0 keeps `git status` from refreshing the user's index file.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { git, gitOk } from './git.mjs'
import { readJson } from './util.mjs'

export const GUARD_SCHEMA = 'swarm-guard/1'

// The script's own directories are never part of the user's work.
const EXCLUDES = ['.swarm', '.claude/worktrees']
const READ_ONLY = { GIT_OPTIONAL_LOCKS: '0' }

function fileHash(path) {
  let st
  try { st = lstatSync(path) } catch { return '<deleted>' }
  if (st.isSymbolicLink()) return `symlink:${createHash('sha1').update(readlinkSync(path)).digest('hex')}`
  if (st.isDirectory()) return '<dir>' // a nested repository shows as one untracked directory
  return createHash('sha1').update(readFileSync(path)).digest('hex')
}

// Every dirty path of a working tree: modified, staged, deleted and untracked, one row per file.
// `--no-renames` reports a rename as its two halves, so the old path is never hidden.
export function dirtyPaths(root) {
  const spec = ['--', '.', ...EXCLUDES.map((p) => `:(exclude)${p}`)]
  const out = gitOk(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', ...spec], { env: READ_ONLY })
  return out.split('\0').filter((e) => e.length > 3).map((e) => ({ xy: e.slice(0, 2), path: e.slice(3) }))
}

// snapshot(root) -> {schema, head, files: {path: hash}}
export function snapshot(root) {
  const files = {}
  for (const { path } of dirtyPaths(root)) files[path] = fileHash(join(root, path))
  const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { env: READ_ONLY })
  return {
    schema: GUARD_SCHEMA,
    head: head.code === 0 ? head.stdout : null,
    files: Object.fromEntries(Object.keys(files).sort().map((k) => [k, files[k]])),
  }
}

// compare(base, root) -> {changed: [paths], head_moved}
// `base` is a snapshot object or the path of one. A path is changed when it became dirty, went
// back to HEAD, or was edited again since the snapshot.
export function compare(base, root) {
  const before = typeof base === 'string' ? readJson(base) : base
  const now = snapshot(root)
  const b = before?.files ?? {}
  const a = now.files
  const changed = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((p) => b[p] !== a[p]).sort()
  return { changed, head_moved: (before?.head ?? null) !== now.head }
}
