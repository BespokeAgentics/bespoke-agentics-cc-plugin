// Write-surface ownership: the one definition of "this workstream may touch this path". The plan
// checker uses it to prove workstreams are disjoint; `check` uses it to prove an agent stayed
// inside its surface. Paths are repo-relative POSIX with no globs, so coverage is exact.

const GLOB = /[*?[\]{}]/

// pathForm(path, type) -> null when the path is well formed, else the reason it is not.
export function pathForm(path, type) {
  if (typeof path !== 'string' || path.length === 0) return 'empty path'
  if (path !== path.normalize('NFC')) return 'not NFC-normalized'
  if (path.includes('\\')) return 'backslash'
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return 'absolute path'
  if (GLOB.test(path)) return 'glob character'
  const isDir = path.endsWith('/')
  const parts = (isDir ? path.slice(0, -1) : path).split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return 'empty, "." or ".." segment'
  if (type === 'dir' && !isDir) return 'a directory entry must end with "/"'
  if (type === 'file' && isDir) return 'a file entry must not end with "/"'
  return null
}

const fold = (p) => p.toLowerCase()

// Does a bare path pattern (file, or directory ending in "/") cover `path`? Case-insensitive,
// because two paths that differ only by case are one file on the default macOS and Windows
// filesystems.
export function patternCovers(pattern, path) {
  const a = fold(pattern)
  const b = fold(path)
  return a.endsWith('/') ? b.startsWith(a) : a === b
}

// entry = {path, type: 'file'|'dir', except?: [pattern]}
export function covers(entry, path) {
  if (!patternCovers(entry.path, path)) return false
  return !(entry.except ?? []).some((e) => patternCovers(e, path))
}

export function coveredBy(entries, path) {
  return (entries ?? []).some((e) => covers(e, path))
}

// Do two entries cover at least one common path? With no globs this is decidable exactly:
// they overlap when one root contains the other, unless the outer entry carves the inner root out.
export function entriesOverlap(a, b) {
  const pa = fold(a.path)
  const pb = fold(b.path)
  const aHasB = pa.endsWith('/') ? pb.startsWith(pa) : pa === pb
  const bHasA = pb.endsWith('/') ? pa.startsWith(pb) : pa === pb
  if (!aHasB && !bHasA) return false
  if (pa === pb) return true
  const [outer, inner] = aHasB ? [a, b] : [b, a]
  // The inner root is fully carved out when an `except` of the outer entry covers it.
  if ((outer.except ?? []).some((e) => patternCovers(e, inner.path))) return false
  // A file inner entry that the inner entry itself excludes cannot happen (a file has no except).
  return true
}

// Every pair of overlapping entries between two workstreams: [{a, b}] with the entry paths.
export function overlaps(entriesA, entriesB) {
  const hits = []
  for (const a of entriesA ?? []) {
    for (const b of entriesB ?? []) {
      if (entriesOverlap(a, b)) hits.push({ a: a.path, b: b.path })
    }
  }
  return hits
}

// Hotspots a workstream may write without owning them: `union` and `sequential` strategies list
// their writers explicitly.
function hotspotAllows(plan, wsId, path) {
  return (plan.hotspots ?? []).some((h) =>
    (h.strategy === 'union' || h.strategy === 'sequential')
    && (h.writers ?? []).includes(wsId)
    && patternCovers(h.path, path))
}

// May workstream `wsId` change `path`? The single rule `check` enforces.
export function allowed(plan, wsId, path) {
  const ws = (plan.workstreams ?? []).find((w) => w.id === wsId)
  if (!ws) return false
  return coveredBy(ws.owned_paths, path) || hotspotAllows(plan, wsId, path)
}

// Split a list of changed paths into those the workstream may change and those it may not.
export function partition(plan, wsId, paths) {
  const ok = []
  const offenders = []
  for (const p of paths) (allowed(plan, wsId, p) ? ok : offenders).push(p)
  return { ok, offenders }
}

// Ids of every workstream whose owned paths cover `path`.
export function ownersOf(plan, path) {
  return (plan.workstreams ?? []).filter((w) => coveredBy(w.owned_paths, path)).map((w) => w.id)
}
