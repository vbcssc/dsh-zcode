#!/usr/bin/env node
/**
 * unit-observed-hint.mjs — the pure-function gate for `src/observed-write-hint.js`.
 *
 * The module rewrites a FAILED tool result, which is the narrowest surface in this
 * bundle: getting it wrong means the model reads a sentence about a failure that the
 * failure does not support, or a success stops looking like a success. The cases
 * below pin down:
 *
 *   1. `write`'s refusal names the existing target — the fact the measurement says the
 *      model was missing (213 of 299 failures were first contact with the path);
 *   2. `edit`'s refusal does NOT claim the file exists — an edit refusal can come from
 *      an unobserved path or an absent one, so asserting existence there would be a
 *      lie (negative control);
 *   3. the shell-read warning is on both, because `fs/observed` has no shell source;
 *   4. an unrelated tool, a successful result, and a result that never said "has not
 *      been read" all pass through untouched (negative controls);
 *   5. a second pass cannot append twice — two listeners on the same waterfall would
 *      otherwise double the text;
 *   6. the `isError` flag and error code survive: this is a wording fix, not a rescue.
 */

import assert from 'node:assert/strict'

import {
  GUARDED_TOOLS, REWRITTEN_MARKER, SHELL_HINT, apply, hintFor, name as pluginName, rewrite,
} from '../src/observed-write-hint.js'

let passed = 0
const failures = []

/**
 * Run one case and record it.
 * @param {string} label case name
 * @param {() => void | Promise<void>} body assertions
 */
async function test(label, body) {
  try {
    await body()
    passed += 1
    process.stdout.write(`PASS ${label}\n`)
  } catch (error) {
    const line = `FAIL ${label} — ${error.message}`
    failures.push(line)
    process.stdout.write(`${line}\n`)
  }
}

/** The exact model-facing text `tool-fs` produces for an unobserved write. */
const SHIPPED_WRITE =
  'Error: cannot modify "D:\\proj\\README.md": file has not been read — read the file, then retry'

/** The same text for an edit. */
const SHIPPED_EDIT =
  'Error: cannot modify "D:\\proj\\main.cpp": file has not been read — read the file, then retry'

/** One text block carrying `text`. */
const blocks = text => [{ type: 'text', text }]

await test('the plugin exports the name the preset row references', () => {
  assert.equal(pluginName, 'zcode-observed-write-hint')
})

await test('both guarded tools are covered', () => {
  assert.deepEqual([...GUARDED_TOOLS].sort(), ['edit', 'write'])
})

await test('a write refusal says the target already exists', () => {
  const out = rewrite('write', blocks(SHIPPED_WRITE))
  assert.notEqual(out, undefined)
  const text = out[0].text
  assert.match(text, /already exists/iu)
  assert.match(text, /blind overwrite, not a create/iu)
  assert.match(text, /pick a path that does not exist/iu)
})

await test('an edit refusal never claims the file exists (negative control)', () => {
  const out = rewrite('edit', blocks(SHIPPED_EDIT))
  assert.notEqual(out, undefined)
  const text = out[0].text
  assert.doesNotMatch(text, /already exists/iu)
  assert.doesNotMatch(text, /blind overwrite/iu)
  // The generic remedy is still there, because it is the only true one.
  assert.match(text, /read tool first/iu)
})

await test('both refusals warn that a shell read does not register', () => {
  for (const tool of ['write', 'edit']) {
    const out = rewrite(tool, blocks(SHIPPED_WRITE))
    assert.notEqual(out, undefined, `${tool} should be rewritten`)
    assert.ok(out[0].text.includes(SHELL_HINT), `${tool} should carry the shell warning`)
  }
})

await test('the shipped sentence is preserved, not replaced', () => {
  const out = rewrite('write', blocks(SHIPPED_WRITE))
  assert.match(out[0].text, /file has not been read/iu)
  assert.match(out[0].text, /read the file, then retry/iu)
})

await test('an unrelated tool passes through untouched (negative control)', () => {
  for (const tool of ['bash', 'read', 'grep', 'str_replace_editor']) {
    assert.equal(rewrite(tool, blocks(SHIPPED_WRITE)), undefined, `${tool} must not be rewritten`)
  }
})

await test('a result that never said "has not been read" is untouched (negative control)', () => {
  assert.equal(rewrite('write', blocks('Error: cannot modify "x": file changed since it was read — re-read the file, then retry')), undefined)
  assert.equal(rewrite('write', blocks('<path>x</path>\n<type>file</type>\n<content>\nCreated file\n</content>')), undefined)
})

await test('an empty or malformed result is untouched (negative control)', () => {
  assert.equal(rewrite('write', []), undefined)
  assert.equal(rewrite('write', undefined), undefined)
  assert.equal(rewrite('write', [{ type: 'text' }]), undefined)
})

await test('a second pass cannot append the hint twice', () => {
  const once = rewrite('write', blocks(SHIPPED_WRITE))
  assert.ok(once[0].text.includes(REWRITTEN_MARKER))
  assert.equal(rewrite('write', once), undefined)
})

await test('hintFor() differs between the two tools and is stable', () => {
  assert.notEqual(hintFor(true), hintFor(false))
  assert.equal(hintFor(true), hintFor(true))
})

/** Drive `apply`'s listener with a stub context and a chosen next()/result. */
function runListener({ toolName, content, isError, nextDecision }) {
  let listener
  const ctx = { on: (_event, fn) => { listener = fn } }
  apply(ctx)
  assert.ok(listener, 'apply must register one listener')
  return listener(
    { name: toolName },
    { isError, content },
    () => Promise.resolve(nextDecision ?? { kind: 'accept' }),
  )
}

await test('a failed write result is rewritten through the waterfall', async () => {
  const decision = await runListener({ toolName: 'write', content: blocks(SHIPPED_WRITE), isError: true })
  assert.equal(decision.kind, 'accept')
  assert.match(decision.content[0].text, /already exists/iu)
})

await test('a successful result is never rewritten (negative control)', async () => {
  const decision = await runListener({ toolName: 'write', content: blocks(SHIPPED_WRITE), isError: false })
  assert.deepEqual(decision, { kind: 'accept' })
})

await test('a block decision is left alone (negative control)', async () => {
  const blocked = { kind: 'block', feedback: blocks('blocked upstream') }
  const decision = await runListener({ toolName: 'write', content: blocks(SHIPPED_WRITE), isError: true, nextDecision: blocked })
  assert.equal(decision, blocked)
})

await test('an accepted value is never rewritten (negative control)', async () => {
  const withValue = { kind: 'accept', value: { path: 'x' } }
  const decision = await runListener({ toolName: 'write', content: blocks(SHIPPED_WRITE), isError: true, nextDecision: withValue })
  assert.equal(decision, withValue)
})

await test('the error flag and code are untouched — this is wording, not rescue', async () => {
  const decision = await runListener({ toolName: 'write', content: blocks(SHIPPED_WRITE), isError: true })
  assert.equal(decision.error, undefined, 'the listener must not invent error metadata')
  assert.equal(decision.isError, undefined, 'the listener must not touch isError')
})

await test('a result with several blocks is collapsed only when it matched', async () => {
  const multi = [{ type: 'text', text: 'Error: cannot modify "x": file has not been read' }, { type: 'text', text: ' — read the file, then retry' }]
  const out = rewrite('write', multi)
  assert.equal(out.length, 1)
  assert.match(out[0].text, /already exists/iu)
})

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`)
if (failures.length > 0) {
  for (const line of failures) process.stdout.write(`${line}\n`)
  process.exitCode = 1
} else {
  process.stdout.write('ALL PASS\n')
}
