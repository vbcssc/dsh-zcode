#!/usr/bin/env node
/**
 * unit-guidance.mjs — the pure-function gate for `src/subagent-return-guidance.js`.
 *
 * Everything here is decidable without a dsh boot: which results count as a
 * delegation activation, what text is appended, and whether a listener pass
 * leaves a non-delegation result, a failed call, or another listener's block
 * untouched. The live half (the row mounts and the model actually stops) is
 * `verify-mount.mjs` plus a real web run; this file only proves the decisions.
 *
 * The negative cases are the point. This listener rewrites model-facing content
 * on the `tools/post-execute` waterfall, so a mistake here either appends
 * guidance to results that are not delegations or, worse, swallows a block that
 * another policy produced. Both are asserted to pass through unchanged.
 */

import assert from 'node:assert/strict'

import {
  DELEGATION_TOOLS, activationIdOf, apply, guidanceText, withGuidance,
} from '../src/subagent-return-guidance.js'

let passed = 0
const failures = []

/**
 * Run one case and record it.
 * @param {string} name case name
 * @param {() => void} body assertions
 */
function test(name, body) {
  try {
    body()
    passed += 1
    process.stdout.write(`PASS ${name}\n`)
  } catch (error) {
    const line = `FAIL ${name} — ${error.message}`
    failures.push(line)
    process.stdout.write(`${line}\n`)
  }
}

/**
 * Run one case whose body is async.
 * @param {string} name case name
 * @param {() => Promise<void>} body assertions
 */
async function testAsync(name, body) {
  try {
    await body()
    passed += 1
    process.stdout.write(`PASS ${name}\n`)
  } catch (error) {
    const line = `FAIL ${name} — ${error.message}`
    failures.push(line)
    process.stdout.write(`${line}\n`)
  }
}

// ── activation recognition ───────────────────────────────────────────────────────
test('a successful activation value yields its child id', () => {
  assert.equal(activationIdOf({ kind: 'activation', subagentId: 'session-abc' }), 'session-abc')
})

test('anything that is not an activation is not a delegation result', () => {
  assert.equal(activationIdOf({ kind: 'other', subagentId: 'session-abc' }), undefined)
  assert.equal(activationIdOf({ subagentId: 'session-abc' }), undefined)
  assert.equal(activationIdOf(null), undefined)
  assert.equal(activationIdOf('session-abc'), undefined)
  assert.equal(activationIdOf([{ kind: 'activation', subagentId: 'x' }]), undefined)
})

test('an activation without a usable id is rejected rather than appended to', () => {
  assert.equal(activationIdOf({ kind: 'activation' }), undefined)
  assert.equal(activationIdOf({ kind: 'activation', subagentId: '' }), undefined)
  assert.equal(activationIdOf({ kind: 'activation', subagentId: 42 }), undefined)
})

test('every delegation tool this bundle can see is named', () => {
  for (const tool of ['subagent', 'subagent_fork', 'subagent_explore', 'subagent_general']) {
    assert.ok(DELEGATION_TOOLS.has(tool), `${tool} missing from DELEGATION_TOOLS`)
  }
})

// ── the text itself ─────────────────────────────────────────────────────────────
test('guidance names the commands the observed failure reached for', () => {
  const text = guidanceText('session-abc')
  // A prohibition that does not name the substitute gets re-derived, which is exactly
  // what six rounds of persona edits demonstrated: the model kept calling these two.
  assert.match(text, /`sleep`/)
  assert.match(text, /`list_agents`/)
  assert.match(text, /end the turn/)
  assert.match(text, /session-abc/)
})

test('guidance explains the notice, so ending the turn does not read as abandonment', () => {
  const text = guidanceText('session-abc')
  assert.match(text, /reopens your turn/)
  assert.match(text, /idle/)
  assert.match(text, /loses nothing/)
})

test('guidance is appended, and the shipped activation line survives', () => {
  const content = withGuidance([{ type: 'text', text: 'started subagent session-abc' }], 'session-abc')
  assert.equal(content.length, 2)
  assert.equal(content[0].text, 'started subagent session-abc')
  assert.match(content[1].text, /end the turn/)
})

// ── the listener's pass-through decisions ───────────────────────────────────────
// `apply` registers a raw listener; these cases drive it with a hand-built context so
// the decision table is asserted without a boot. A fake `ctx.on` captures the handler.
function captureListener() {
  let handler
  apply({ on: (event, fn) => { assert.equal(event, 'tools/post-execute'); handler = fn } }, { enabled: true })
  assert.equal(typeof handler, 'function', 'apply did not register a tools/post-execute listener')
  return handler
}

const accepted = content => ({ kind: 'accept', content })

await testAsync('a successful delegation result gains the guidance', async () => {
  const handler = captureListener()
  const result = { isError: false, value: { kind: 'activation', subagentId: 'session-abc' }, content: [{ type: 'text', text: 'started subagent session-abc' }] }
  const decision = await handler({ name: 'subagent_general' }, result, async () => accepted(result.content))
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content.length, 2)
  assert.match(decision.content[1].text, /end the turn/)
})

await testAsync('a non-delegation tool is left exactly as it was', async () => {
  const handler = captureListener()
  const result = { isError: false, value: { kind: 'activation', subagentId: 'session-abc' }, content: [{ type: 'text', text: 'ran' }] }
  const decision = await handler({ name: 'bash' }, result, async () => accepted(result.content))
  assert.deepEqual(decision, accepted(result.content))
})

await testAsync('a failed delegation result is not annotated', async () => {
  const handler = captureListener()
  const result = { isError: true, error: { message: 'refused' }, content: [{ type: 'text', text: 'refused' }] }
  const decision = await handler({ name: 'subagent_general' }, result, async () => accepted(result.content))
  assert.deepEqual(decision, accepted(result.content))
})

await testAsync('another listener block passes through untouched', async () => {
  const handler = captureListener()
  const result = { isError: false, value: { kind: 'activation', subagentId: 'session-abc' }, content: [{ type: 'text', text: 'started' }] }
  const block = { kind: 'block', feedback: [{ type: 'text', text: 'denied by policy' }] }
  const decision = await handler({ name: 'subagent_general' }, result, async () => block)
  assert.deepEqual(decision, block)
})

await testAsync('a downstream value replacement is not given content too', async () => {
  // `postExecute` throws when an accept carries BOTH value and content, so this listener
  // must defer rather than turn another listener's replacement into a crash.
  const handler = captureListener()
  const result = { isError: false, value: { kind: 'activation', subagentId: 'session-abc' }, content: [{ type: 'text', text: 'started' }] }
  const replaced = { kind: 'accept', value: { kind: 'other' } }
  const decision = await handler({ name: 'subagent_general' }, result, async () => replaced)
  assert.deepEqual(decision, replaced)
})

await testAsync('a dispatch through a non-delegation name keeps working when disabled is not set', async () => {
  const handler = captureListener()
  const result = { isError: false, value: { kind: 'activation', subagentId: 'session-abc' }, content: [] }
  const decision = await handler({ name: 'subagent_fork' }, result, async () => ({ kind: 'accept' }))
  // No downstream content: fall back to the result's own content, then append.
  assert.equal(decision.content.length, 1)
  assert.match(decision.content[0].text, /end the turn/)
})

process.stdout.write(`\nunit-guidance: ${failures.length === 0 ? `ALL PASS (${passed})` : `${failures.length} FAILURE(S)`}\n`)
if (failures.length > 0) process.exitCode = 1
