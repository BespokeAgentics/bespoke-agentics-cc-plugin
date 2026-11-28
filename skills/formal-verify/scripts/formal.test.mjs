// Run: node --test skills/formal-verify/scripts/formal.test.mjs
// TLC itself is replaced by a stub here. The real tool runs against assets/tla in CI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { discover, lint, judge, main as runTlc } from './run-tlc.mjs'
import { main as modelSync } from './check-model-sync.mjs'

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'formal-'))
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  return root
}

const FIXED = '\\* Spec: Claim\nSPECIFICATION Spec\n'
const BUGGY = '\\* Guards: bug 412, double claim\n\\* Expect: invariant NoDoubleClaim\nSPECIFICATION Spec\n'

// A fake `java` that answers the way TLC does for each config name.
function stubJava(root, behaviour) {
  const path = join(root, 'java-stub.sh')
  const cases = Object.entries(behaviour)
    .map(([cfg, [code, text]]) => `  *${cfg}*) echo "${text}"; exit ${code};;`)
    .join('\n')
  writeFileSync(path, `#!/bin/sh\ncase "$*" in\n${cases}\n  *) echo "unknown config"; exit 1;;\nesac\n`)
  chmodSync(path, 0o755)
  return path
}

test('discover reads spec, buggy flag and headers', () => {
  const root = tree({ 'Claim.tla': '', 'Claim_Fixed.cfg': FIXED, 'Claim_Buggy_Race.cfg': BUGGY })
  const [buggy, fixed] = discover(root)
  assert.equal(buggy.buggy, true)
  assert.equal(buggy.spec, 'Claim')
  assert.equal(buggy.guards, 'bug 412, double claim')
  assert.equal(buggy.expect, 'invariant NoDoubleClaim')
  assert.equal(fixed.buggy, false)
})

test('lint rejects a spec with no buggy config, and a buggy config with no Guards or Expect', () => {
  const onlyFixed = tree({ 'Claim.tla': '', 'Claim_Fixed.cfg': FIXED })
  assert.ok(lint(discover(onlyFixed)).some((p) => p.includes('no _Buggy config')))
  const bare = tree({ 'Claim.tla': '', 'Claim_Fixed.cfg': FIXED, 'Claim_Buggy_Race.cfg': 'SPECIFICATION Spec\n' })
  const problems = lint(discover(bare))
  assert.ok(problems.some((p) => p.includes('Guards')))
  assert.ok(problems.some((p) => p.includes('Expect')))
  const missingSpec = tree({ 'Other_Fixed.cfg': 'SPECIFICATION Spec\n' })
  assert.ok(lint(discover(missingSpec)).some((p) => p.includes('Other.tla not found')))
})

test('judge: a passing config must exit 0 with the success line', () => {
  const fixed = { buggy: false }
  assert.equal(judge(fixed, 0, 'Model checking completed. No error has been found.').ok, true)
  assert.equal(judge(fixed, 12, 'Error: Invariant X is violated.').ok, false)
})

test('judge: a buggy config that passes is vacuous', () => {
  const out = judge({ buggy: true, expect: 'invariant NoDoubleClaim' }, 0, 'No error has been found.')
  assert.equal(out.ok, false)
  assert.ok(out.verdict.startsWith('VACUOUS'))
})

test('judge: a buggy config must fail for the named reason, not any reason', () => {
  const cfg = { buggy: true, expect: 'invariant NoDoubleClaim' }
  assert.equal(judge(cfg, 12, 'Error: Invariant NoDoubleClaim is violated.').ok, true)
  assert.equal(judge(cfg, 12, 'Error: Invariant TypeOK is violated.').ok, false)
  assert.equal(judge(cfg, 150, 'Parse error').ok, false)
  assert.equal(judge({ buggy: true, expect: 'deadlock' }, 11, 'Error: Deadlock reached.').ok, true)
  assert.equal(judge({ buggy: true, expect: 'temporal' }, 13, 'Error: Temporal properties were violated.').ok, true)
})

test('run-tlc end to end with a stub: green when fixed passes and buggy fails as named', () => {
  const root = tree({ 'specs/Claim.tla': '', 'specs/Claim_Fixed.cfg': FIXED, 'specs/Claim_Buggy_Race.cfg': BUGGY, 'tla2tools.jar': 'jar' })
  const java = stubJava(root, {
    Claim_Fixed: [0, 'Model checking completed. No error has been found.'],
    Claim_Buggy_Race: [12, 'Error: Invariant NoDoubleClaim is violated.'],
  })
  const out = runTlc(['--dir', join(root, 'specs'), '--jar', join(root, 'tla2tools.jar'), '--java', java])
  assert.equal(out.code, 0, out.log.join('\n'))
  assert.ok(out.log.at(-1).includes('1 passed as required, 1 failed as required, 0 problems'))
})

test('run-tlc end to end with a stub: red when the buggy config passes', () => {
  const root = tree({ 'specs/Claim.tla': '', 'specs/Claim_Fixed.cfg': FIXED, 'specs/Claim_Buggy_Race.cfg': BUGGY, 'tla2tools.jar': 'jar' })
  const java = stubJava(root, {
    Claim_Fixed: [0, 'Model checking completed. No error has been found.'],
    Claim_Buggy_Race: [0, 'Model checking completed. No error has been found.'],
  })
  const out = runTlc(['--dir', join(root, 'specs'), '--jar', join(root, 'tla2tools.jar'), '--java', java])
  assert.equal(out.code, 1)
  assert.ok(out.log.some((l) => l.includes('VACUOUS')))
})

test('run-tlc refuses a jar that does not match the pinned sha256', () => {
  const root = tree({ 'specs/Claim.tla': '', 'specs/Claim_Fixed.cfg': FIXED, 'tla2tools.jar': 'jar' })
  const out = runTlc(['--dir', join(root, 'specs'), '--jar', join(root, 'tla2tools.jar'), '--sha256', 'deadbeef'])
  assert.equal(out.code, 2)
  assert.ok(out.log[0].includes('Refusing to run'))
})

// ---- check-model-sync ----

function gitRepo(files) {
  const root = tree(files)
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    })
  git('init', '-q', '-b', 'main')
  git('add', '-A')
  git('commit', '-q', '-m', 'base')
  git('checkout', '-q', '-b', 'work')
  const commit = (path, body, message) => {
    writeFileSync(join(root, path), body)
    git('add', '-A')
    git('commit', '-q', '-m', message)
  }
  const sync = () => modelSync(['--base', 'main', '--root', root])
  return { root, commit, sync }
}

const SPEC = '---- MODULE Claim ----\n\\* Models: src/claim.ts\n====\n'
const BASE = { 'specs/Claim.tla': SPEC, 'specs/Claim_Fixed.cfg': FIXED, 'src/claim.ts': 'v1\n', 'src/other.ts': 'v1\n' }

test('model-sync passes when nothing modeled changed', () => {
  const r = gitRepo(BASE)
  r.commit('src/other.ts', 'v2\n', 'unrelated')
  assert.equal(r.sync().code, 0)
})

test('model-sync fails when a modeled file changes and the spec does not', () => {
  const r = gitRepo(BASE)
  r.commit('src/claim.ts', 'v2\n', 'change the claim')
  const out = r.sync()
  assert.equal(out.code, 1)
  assert.ok(out.log[0].startsWith('M3 src/claim.ts changed'))
})

test('model-sync passes when the spec or one of its configs changes with the code', () => {
  const viaSpec = gitRepo(BASE)
  viaSpec.commit('src/claim.ts', 'v2\n', 'change the claim')
  viaSpec.commit('specs/Claim.tla', SPEC + '\\* updated\n', 'update the spec')
  assert.equal(viaSpec.sync().code, 0)
  const viaCfg = gitRepo(BASE)
  viaCfg.commit('src/claim.ts', 'v2\n', 'change the claim')
  viaCfg.commit('specs/Claim_Fixed.cfg', FIXED + '\\* three workers\n', 'widen the config')
  assert.equal(viaCfg.sync().code, 0)
})

test('model-sync accepts a Model-unchanged trailer with a reason, and rejects an empty one', () => {
  const ok = gitRepo(BASE)
  ok.commit('src/claim.ts', 'v2\n', 'rename a local\n\nModel-unchanged: rename only, no control-flow change')
  assert.equal(ok.sync().code, 0)
  const empty = gitRepo(BASE)
  empty.commit('src/claim.ts', 'v2\n', 'rename a local\n\nModel-unchanged:')
  assert.equal(empty.sync().code, 1)
})

test('model-sync ignores a trailer on a commit that does not touch the modeled file', () => {
  const r = gitRepo(BASE)
  r.commit('src/other.ts', 'v2\n', 'unrelated\n\nModel-unchanged: not about claim')
  r.commit('src/claim.ts', 'v2\n', 'change the claim')
  assert.equal(r.sync().code, 1)
})

test('model-sync flags a spec with configs but no header, and a header naming a missing file', () => {
  const noHeader = gitRepo({ ...BASE, 'specs/Claim.tla': '---- MODULE Claim ----\n====\n' })
  assert.ok(noHeader.sync().log.some((l) => l.startsWith('M1 specs/Claim.tla')))
  const stale = gitRepo({ ...BASE, 'specs/Claim.tla': '---- MODULE Claim ----\n\\* Models: src/gone.ts\n====\n' })
  assert.ok(stale.sync().log.some((l) => l.startsWith('M2 specs/Claim.tla')))
})

test('model-sync exits 2 on an unknown base ref', () => {
  const r = gitRepo(BASE)
  assert.equal(modelSync(['--base', 'nope', '--root', r.root]).code, 2)
})

test('model-sync reads a Lean "-- Models:" header when .lean is included', () => {
  const r = gitRepo({ 'proofs/Theorems.lean': '-- Models: src/table.ts\nimport Generated\n', 'src/table.ts': 'v1\n' })
  r.commit('src/table.ts', 'v2\n', 'change the table logic')
  assert.equal(modelSync(['--base', 'main', '--root', r.root]).code, 0, 'tla only by default')
  const out = modelSync(['--base', 'main', '--root', r.root, '--ext', 'tla,lean'])
  assert.equal(out.code, 1)
  assert.ok(out.log[0].startsWith('M3 src/table.ts changed but proofs/Theorems.lean did not'))
})
