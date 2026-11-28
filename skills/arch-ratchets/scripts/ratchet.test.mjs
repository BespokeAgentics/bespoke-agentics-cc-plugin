// Run: node --test skills/arch-ratchets/scripts/ratchet.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { globToRegExp, run } from './ratchet.mjs'

function repo(files, config) {
  const root = mkdtempSync(join(tmpdir(), 'ratchet-'))
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  writeFileSync(join(root, 'ratchets.json'), JSON.stringify(config))
  const cli = (...args) => run([...args, '--config', join(root, 'ratchets.json')])
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  return { root, cli, write }
}

const STATE_WRITES = {
  rules: [
    {
      id: 'state-writes',
      include: ['src/**/*.ts'],
      exclude: ['src/orders/order-status.ts'],
      pattern: 'status\\s*[:=]\\s*[\'"]',
    },
  ],
}

test('globs: ** spans directories, * does not, braces alternate', () => {
  assert.ok(globToRegExp('src/**/*.ts').test('src/a.ts'))
  assert.ok(globToRegExp('src/**/*.ts').test('src/a/b/c.ts'))
  assert.ok(!globToRegExp('src/*.ts').test('src/a/b.ts'))
  assert.ok(globToRegExp('src/**/*.{ts,tsx}').test('src/ui/App.tsx'))
  assert.ok(!globToRegExp('src/**/*.ts').test('src/a.tsx'))
  assert.ok(globToRegExp('node_modules/**').test('node_modules/x/y.js'))
})

test('check fails with exit 2 until a baseline exists', () => {
  const r = repo({ 'src/a.ts': "row.status = 'paid'\n" }, STATE_WRITES)
  assert.equal(r.cli('check').code, 2)
  assert.equal(r.cli('init').code, 0)
  assert.equal(r.cli('check').code, 0)
})

test('the owner module is excluded from the count', () => {
  const r = repo(
    { 'src/orders/order-status.ts': "next.status = 'paid'\n", 'src/a.ts': 'const x = 1\n' },
    STATE_WRITES,
  )
  r.cli('init')
  const baseline = JSON.parse(readFileSync(join(r.root, 'ratchets.baseline.json'), 'utf8'))
  assert.equal(baseline['state-writes'].total, 0)
})

test('a new violation fails the check and names the file and line', () => {
  const r = repo({ 'src/a.ts': "row.status = 'paid'\n" }, STATE_WRITES)
  r.cli('init')
  r.write('src/b.ts', "const y = 2\norder.status = 'shipped'\n")
  const out = r.cli('check')
  assert.equal(out.code, 1)
  assert.ok(out.log.some((l) => l.includes('src/b.ts: 0 -> 1 (lines 2)')))
})

test('moving a violation between files keeps the total flat and passes', () => {
  const r = repo({ 'src/a.ts': "row.status = 'paid'\n" }, STATE_WRITES)
  r.cli('init')
  r.write('src/a.ts', 'const x = 1\n')
  r.write('src/c.ts', "row.status = 'paid'\n")
  assert.equal(r.cli('check').code, 0)
})

test('a lower count passes, fails under --strict, and tighten locks it in', () => {
  const r = repo({ 'src/a.ts': "a.status = 'x'\nb.status = 'y'\n" }, STATE_WRITES)
  r.cli('init')
  r.write('src/a.ts', "a.status = 'x'\n")
  assert.equal(r.cli('check').code, 0)
  assert.equal(r.cli('check', '--strict').code, 1)
  assert.equal(r.cli('tighten').code, 0)
  assert.equal(r.cli('check', '--strict').code, 0)
  r.write('src/a.ts', "a.status = 'x'\nb.status = 'y'\n")
  assert.equal(r.cli('check').code, 1, 'the old, higher count is no longer allowed')
})

test('init and tighten never raise an existing baseline', () => {
  const r = repo({ 'src/a.ts': "a.status = 'x'\n" }, STATE_WRITES)
  r.cli('init')
  r.write('src/a.ts', "a.status = 'x'\nb.status = 'y'\n")
  r.cli('init')
  r.cli('tighten')
  assert.equal(r.cli('check').code, 1)
})

test('multiline rules match across lines and count each match', () => {
  const r = repo(
    { 'src/a.ts': 'update({\n  metadata: {\n    ...row.metadata,\n    seen: true }\n})\n' },
    {
      rules: [
        { id: 'json-spreads', include: ['src/**/*.ts'], multiline: true, pattern: 'metadata:\\s*\\{\\s*\\.\\.\\.' },
      ],
    },
  )
  r.cli('init')
  const baseline = JSON.parse(readFileSync(join(r.root, 'ratchets.baseline.json'), 'utf8'))
  assert.equal(baseline['json-spreads'].total, 1)
  assert.deepEqual(baseline['json-spreads'].files, { 'src/a.ts': 1 })
})

test('node_modules and config ignore globs are skipped', () => {
  const r = repo(
    {
      'node_modules/pkg/src/a.ts': "x.status = 'a'\n",
      'src/generated/a.ts': "x.status = 'a'\n",
      'src/a.ts': 'const x = 1\n',
    },
    { ignore: ['src/generated/**'], rules: [{ id: 'r', include: ['**/*.ts'], pattern: 'status\\s*=' }] },
  )
  r.cli('init')
  const baseline = JSON.parse(readFileSync(join(r.root, 'ratchets.baseline.json'), 'utf8'))
  assert.equal(baseline.r.total, 0)
})

test('a bad config exits 2 with the reason', () => {
  const dup = repo({}, { rules: [{ id: 'a', include: ['**'], pattern: 'x' }, { id: 'a', include: ['**'], pattern: 'y' }] })
  assert.equal(dup.cli('check').code, 2)
  const bad = repo({}, { rules: [{ id: 'a', include: ['**'], pattern: '(' }] })
  const out = bad.cli('check')
  assert.equal(out.code, 2)
  assert.ok(out.log[0].includes('bad pattern'))
})

test('a new rule added to the config needs its own baseline before check passes', () => {
  const r = repo({ 'src/a.ts': 'let x: any\n' }, STATE_WRITES)
  r.cli('init')
  const next = { rules: [...STATE_WRITES.rules, { id: 'any', include: ['src/**/*.ts'], pattern: ':\\s*any\\b' }] }
  writeFileSync(join(r.root, 'ratchets.json'), JSON.stringify(next))
  assert.equal(r.cli('check').code, 2)
  r.cli('init')
  assert.equal(r.cli('check').code, 0)
})
