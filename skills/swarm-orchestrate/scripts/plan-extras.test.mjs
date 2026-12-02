// Run: node --test skills/swarm-orchestrate/scripts/plan-extras.test.mjs
//
// Fields added after the first real planner run asked for them: a place for run-level inferences,
// a default for a non-blocking question, and the numbers a planner needs to know when to stop
// re-cutting.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cli, shopRepo, validDraft, writeRun } from './testkit.mjs'

test('run-level inferred and a question default are accepted and shown in the human plan', async () => {
  const repo = shopRepo()
  const draft = validDraft(repo)
  draft.inferred = ['The full test suite also runs after every merge batch.']
  draft.open_questions = [{
    id: 'Q1', question: 'Keep the placeholder export?', options: ['keep it', 'remove it'],
    blocking: false, default: 'keep it', affects: ['WS-1'],
  }]
  const runDir = writeRun(repo, draft)

  const fill = await cli('--run', runDir, 'plan', 'check', '--fill')
  assert.equal(fill.code, 0, JSON.stringify(fill.json))
  const rendered = await cli('--run', runDir, 'plan', 'render', 'plan')
  assert.equal(rendered.code, 0, JSON.stringify(rendered.json))
  const text = readFileSync(rendered.json.path, 'utf8')
  assert.ok(text.includes('- run: The full test suite also runs after every merge batch.'))
  assert.ok(text.includes('Until answered, builders follow: keep it.'))

  // Critics start cold: the planner's inferences are rationale and are stripped from their view.
  await cli('--run', runDir, 'plan', 'render', 'critic-view')
  assert.ok(!readFileSync(join(runDir, 'critic-view.json'), 'utf8').includes('"inferred"'))
})

test('an unknown top-level field is still rejected', async () => {
  const repo = shopRepo()
  const draft = validDraft(repo)
  draft.assumptions = ['not a field']
  const runDir = writeRun(repo, draft)
  const check = await cli('--run', runDir, 'plan', 'check')
  assert.equal(check.code, 1)
  assert.ok(check.json.error_codes.includes('E-SCHEMA'))
})

test('plan check --fill prints the lower bound and the sequential time beside the prediction', async () => {
  const repo = shopRepo()
  const runDir = writeRun(repo, validDraft(repo))
  const fill = await cli('--run', runDir, 'plan', 'check', '--fill')
  assert.equal(fill.code, 0, JSON.stringify(fill.json))
  for (const field of ['wall_p50', 'wall_p90', 'lower_bound_p50', 'sequential_p50']) {
    assert.equal(typeof fill.json[field], 'number', field)
  }
  assert.ok(fill.json.lower_bound_p50 <= fill.json.wall_p50 + 0.11, 'nothing beats the lower bound')
  assert.ok(fill.json.wall_p50 <= fill.json.sequential_p50 + 0.11)
})

test('a provider is not told its own contract is read-only; a consumer is', async () => {
  const repo = shopRepo()
  const runDir = writeRun(repo, validDraft(repo))
  await cli('--run', runDir, 'plan', 'check', '--fill')
  const provider = readFileSync(join(runDir, 'briefs', 'WS-0.md'), 'utf8')
  const consumer = readFileSync(join(runDir, 'briefs', 'WS-1.md'), 'utf8')
  const neither = readFileSync(join(runDir, 'briefs', 'WS-3.md'), 'utf8')
  assert.ok(provider.includes('You provide these.'))
  assert.ok(!provider.includes('read-only for you'), 'WS-0 writes src/types.ts: it must not be called read-only')
  assert.ok(consumer.includes('Their files are read-only for you.'))
  assert.ok(!consumer.includes('You provide these.'))
  assert.ok(neither.includes('None. This workstream neither consumes nor provides a contract.'))
  assert.ok(!neither.includes('read-only for you'))
})

test('a question default reaches the builder and the validator of the workstreams it affects, and no others', async () => {
  const repo = shopRepo()
  const draft = validDraft(repo)
  draft.open_questions = [
    { id: 'Q1', question: 'What does a negative total do?', options: ['throw', 'clamp'], blocking: false, default: 'throw a RangeError', affects: ['WS-1'] },
    { id: 'Q2', question: 'No default yet?', options: ['a', 'b'], blocking: true, affects: ['WS-1'] },
  ]
  const runDir = writeRun(repo, draft)
  const fill = await cli('--run', runDir, 'plan', 'check', '--fill')
  assert.equal(fill.code, 0, JSON.stringify(fill.json))
  const read = (name) => readFileSync(join(runDir, 'briefs', name), 'utf8')
  for (const name of ['WS-1.md', 'WS-1.validate.md']) {
    assert.ok(read(name).includes('- Q1: What does a negative total do? Until the user answers: throw a RangeError'), name)
    assert.ok(!read(name).includes('Q2'), 'a question with no default is not a decision')
  }
  assert.ok(read('WS-1.validate.md').includes('A choice that matches one is not a finding.'))
  for (const name of ['WS-2.md', 'WS-2.validate.md']) assert.ok(!read(name).includes('Decisions already made'), name)
  for (const name of ['WS-1.md', 'WS-1.validate.md', 'WS-2.md']) assert.ok(!read(name).includes('{{'), name)
})
