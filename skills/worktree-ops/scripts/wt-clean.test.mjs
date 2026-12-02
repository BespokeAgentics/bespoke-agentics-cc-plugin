// Run: node --test skills/worktree-ops/scripts/wt-clean.test.mjs
//
// wt-clean.sh promises that losing work needs --force AND a typed confirmation. These tests pin
// that promise at the last step too: `git worktree remove` is forced only when the caller asked.
// A `git` shim on PATH records every invocation, then runs the real git.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-clean-')))
  const main = join(root, 'main')
  const remote = join(root, 'remote.git')
  const wt = join(root, 'main-feature')
  const scripts = join(root, 'scripts')
  const bin = join(root, 'bin')
  const log = join(root, 'git.log')
  for (const d of [main, scripts, bin]) mkdirSync(d, { recursive: true })

  // The script under test and its helpers, with the database and ledger steps stubbed out so the
  // test never reaches a real Postgres.
  copyFileSync(join(HERE, 'wt-clean.sh'), join(scripts, 'wt-clean.sh'))
  copyFileSync(join(HERE, 'wt-common.sh'), join(scripts, 'wt-common.sh'))
  for (const stub of ['wt-db.sh', 'wt-migrations.sh']) {
    writeFileSync(join(scripts, stub), '#!/usr/bin/env bash\nexit 0\n')
  }
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${REAL_GIT}" "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)

  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    WT_BASE_BRANCH: 'main',
  }
  const git = (cwd, ...args) => execFileSync(REAL_GIT, args, { cwd, env, encoding: 'utf8' })

  git(root, 'init', '--bare', '-q', remote)
  git(main, 'init', '-q', '-b', 'main')
  writeFileSync(join(main, 'a.txt'), 'a\n')
  git(main, 'add', 'a.txt')
  git(main, 'commit', '-q', '-m', 'init')
  git(main, 'remote', 'add', 'origin', remote)
  git(main, 'push', '-q', '-u', 'origin', 'main')
  git(main, 'worktree', 'add', '-q', '-b', 'feat/x', wt)
  git(wt, 'push', '-q', '-u', 'origin', 'feat/x')

  const clean = (...args) => {
    writeFileSync(log, '')
    const r = spawnSync('bash', [join(scripts, 'wt-clean.sh'), wt, ...args], {
      cwd: main, env: { ...env, PATH: `${bin}:${env.PATH}` }, encoding: 'utf8',
    })
    const removes = readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('worktree remove'))
    return { code: r.status, out: `${r.stdout}${r.stderr}`, removes }
  }
  return { main, wt, clean }
}

test('a clean, pushed worktree is removed without --force', () => {
  const f = fixture()
  const r = f.clean()
  assert.equal(r.code, 0, r.out)
  assert.equal(r.removes.length, 1, r.out)
  assert.ok(!r.removes[0].includes('--force'), `git was forced: ${r.removes[0]}`)
  assert.ok(!existsSync(f.wt))
})

test('uncommitted work blocks removal, and git is never asked to remove', () => {
  const f = fixture()
  writeFileSync(join(f.wt, 'wip.txt'), 'unsaved\n')
  const r = f.clean()
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /uncommitted changes/)
  assert.equal(r.removes.length, 0)
  assert.equal(readFileSync(join(f.wt, 'wip.txt'), 'utf8'), 'unsaved\n')
})

test('--force without the typed confirmation is refused', () => {
  const f = fixture()
  writeFileSync(join(f.wt, 'wip.txt'), 'unsaved\n')
  const r = f.clean('--force')
  assert.equal(r.code, 1, r.out)
  assert.match(r.out, /--force requires --confirm/)
  assert.equal(r.removes.length, 0)
  assert.ok(existsSync(join(f.wt, 'wip.txt')))
})

test('--force with the typed confirmation removes a dirty worktree, forced', () => {
  const f = fixture()
  writeFileSync(join(f.wt, 'wip.txt'), 'unsaved\n')
  const r = f.clean('--force', '--confirm', basename(f.wt))
  assert.equal(r.code, 0, r.out)
  assert.equal(r.removes.length, 1)
  assert.ok(r.removes[0].includes('--force'))
  assert.ok(!existsSync(f.wt))
})

test('without --force, a refusal by git is not overridden', () => {
  const f = fixture()
  // A locked worktree passes both guardrails (clean, pushed) and git itself refuses to remove it.
  execFileSync(REAL_GIT, ['worktree', 'lock', f.wt], { cwd: f.main })
  const r = f.clean()
  assert.notEqual(r.code, 0, r.out)
  assert.equal(r.removes.length, 1, 'exactly one attempt, no forced retry')
  assert.ok(!r.removes[0].includes('--force'))
  assert.ok(existsSync(f.wt))
})
