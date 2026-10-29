#!/usr/bin/env node
/**
 * unit-shell-hint.mjs — the pure-function gate for `src/shell-hint.js`.
 *
 * This module exists to REWRITE a shipped prompt section, not to add one, so the
 * failure modes are unusual: a rewrite that drops the shipped sentence deletes an
 * instruction the tool relies on; a rewrite that fires on the wrong section corrupts an
 * unrelated prompt frame; a rewrite that fires when `bash` is absent describes a tool
 * the composition does not have. All three are asserted here, plus the negative case
 * that keeps the listener from touching an assembly it does not own.
 *
 * `rewrite` is exported separately from `apply` precisely so this is decidable without
 * a boot: no DSH_HOME, no native binding, no Cordis.
 */

import assert from 'node:assert/strict'

import { SECTION_NAME, SECTION_TEXT, apply, name as pluginName, rewrite } from '../src/shell-hint.js'

let passed = 0
const failures = []

/**
 * Run one case and record it.
 * @param {string} label case name
 * @param {() => void} body assertions
 */
function test(label, body) {
  try {
    body()
    passed += 1
    process.stdout.write(`PASS ${label}\n`)
  } catch (error) {
    const line = `FAIL ${label} — ${error.message}`
    failures.push(line)
    process.stdout.write(`${line}\n`)
  }
}

const SHIPPED =
  'Check the [exit code: N] marker on every bash result; investigate failures before moving on.'

/**
 * An assembly holding the shipped section plus one unrelated section.
 * @param {string} [bashText] - text for the `tool:bash` section
 * @returns an assembly-shaped object
 */
function assembly(bashText = SHIPPED) {
  return {
    sections: [
      { name: 'deployment:persona-prefix', text: 'persona' },
      { name: SECTION_NAME, text: bashText },
      { name: 'deployment:persona-suffix', text: 'suffix' },
    ],
    contexts: [],
    tools: [{ name: 'bash' }],
    variables: {},
  }
}

/**
 * The `tool:bash` text of an assembly.
 * @param {object} value - assembly-shaped object
 * @returns the section text, or undefined
 */
const bashText = value => value.sections.find(section => section.name === SECTION_NAME)?.text

test('the plugin declares a name', () => {
  assert.equal(typeof pluginName, 'string')
  assert.ok(pluginName.length > 0)
})

test('the target section is the shipped one', () => {
  assert.equal(SECTION_NAME, 'tool:bash')
})

test('a visible bash rewrites the section to the corrected text', () => {
  const out = rewrite(assembly(), true)
  assert.equal(bashText(out), SECTION_TEXT)
})

test('the shipped sentence survives verbatim as the first half', () => {
  assert.ok(SECTION_TEXT.startsWith(SHIPPED))
})

test('the correction states both directions: marker means failure, absence means success', () => {
  assert.match(SECTION_TEXT, /Only a non-zero exit produces that marker/)
  assert.match(SECTION_TEXT, /a clean result carries none/)
  assert.match(SECTION_TEXT, /means success, not a lost exit code/)
})

test('the rewritten text carries the shipped sentence exactly once', () => {
  const out = rewrite(assembly(), true)
  assert.equal(bashText(out).split('marker on every bash result').length - 1, 1)
})

test('no bash in the tool set leaves the assembly untouched', () => {
  const input = assembly()
  assert.equal(rewrite(input, false), input)
})

test('an assembly with no tool:bash section is untouched', () => {
  const input = { sections: [{ name: 'deployment:persona-prefix', text: 'persona' }], tools: [{ name: 'bash' }] }
  assert.equal(rewrite(input, true), input)
})

test('unrelated sections are preserved byte for byte', () => {
  const out = rewrite(assembly(), true)
  assert.equal(out.sections[0].text, 'persona')
  assert.equal(out.sections[2].text, 'suffix')
  assert.deepEqual(out.sections.map(s => s.name), ['deployment:persona-prefix', SECTION_NAME, 'deployment:persona-suffix'])
})

test('the input assembly is not mutated', () => {
  const input = assembly()
  rewrite(input, true)
  assert.equal(bashText(input), SHIPPED)
})

test('an already-correct assembly is returned as the same object', () => {
  const input = assembly(SECTION_TEXT)
  assert.equal(rewrite(input, true), input)
})

test('a missing sections array passes through instead of throwing', () => {
  assert.equal(rewrite(undefined, true), undefined)
  assert.equal(rewrite({}, true).sections, undefined)
})

test('apply subscribes to the assemble waterfall, not to section registration', () => {
  const events = []
  const ctx = {
    inject: (deps, run) => run({
      systemPrompt: { section: () => events.push('section') },
      tools: { get: () => undefined },
      on: eventName => events.push(eventName),
    }),
  }
  apply(ctx)
  assert.deepEqual(events, ['system-prompt/assemble'])
})

test('the listener rewrites only when bash is visible in that assembly', async () => {
  const handlers = []
  const ctx = {
    inject: (deps, run) => run({
      systemPrompt: {},
      tools: { get: () => undefined },
      on: (eventName, handler) => handlers.push(handler),
    }),
  }
  apply(ctx)
  assert.equal(handlers.length, 1)
  const next = async () => assembly()
  const withoutBash = { ...assembly(), tools: [] }
  const passthrough = await handlers[0](withoutBash, { scope: undefined }, async () => withoutBash)
  assert.equal(bashText(passthrough), SHIPPED)
  const rewritten = await handlers[0](assembly(), { scope: undefined }, next)
  assert.equal(bashText(rewritten), SECTION_TEXT)
})

process.stdout.write(failures.length === 0
  ? `\nunit-shell-hint: ALL PASS (${passed})\n`
  : `\nunit-shell-hint: ${failures.length} FAILED of ${passed + failures.length}\n`)
for (const line of failures) process.stdout.write(`${line}\n`)
process.exitCode = failures.length === 0 ? 0 : 1
