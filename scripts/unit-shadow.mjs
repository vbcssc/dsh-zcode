#!/usr/bin/env node
/**
 * unit-shadow.mjs — prove the rewrite reaches a real preset assembly, in the real
 * services.
 *
 * `unit-shell-hint.mjs` asserts the transform. That is necessary and not sufficient:
 * the whole approach rests on two runtime facts that only a real service can settle —
 * that `system-prompt/assemble` dispatch is scope-filtered, so this preset's listener
 * cannot rewrite another preset's prompt; and that a listener registered from a bundle
 * row actually runs when an agent under that preset assembles.
 *
 * It also records WHY this is a waterfall and not a section shadow, because that is the
 * trap: every row of one preset mounts under a single `createScope` key
 * (`agent-preset-registry.activate` → one scope → `mountPreset`), so re-registering
 * `tool:bash` throws `already registered` rather than replacing. Two cases below
 * assert that directly, so a future "simplification" back to `section()` fails here
 * instead of in a live session.
 *
 * No dsh boot, no DSH_HOME, no native binding: the services and the scope store are
 * plain JavaScript, which is what makes this runnable where `verify` is not (§3.2).
 * Note the scoped imports: `dsh-system-prompt` carries its own `dsh-scope` install, and
 * asking the repo-root copy for a scope key silently returns `undefined` — see §3.7.
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'

import { SECTION_NAME, SECTION_TEXT, apply } from '../src/shell-hint.js'

/** Resolve a package specifier from this project. */
function requireResolve(specifier) {
  return createRequire(import.meta.url).resolve(specifier)
}

/** Resolve a package the way `dsh-system-prompt` itself would. */
const fromSystemPrompt = createRequire(requireResolve('@deepseek-ai/dsh-system-prompt'))

// The SAME `dsh-scope` instance the service uses. A second copy exists in this
// repository's `node_modules`, and its `WeakMap` is empty, so using that one would make
// every scope key read as `undefined` and quietly register into the global layer.
const { createScope, scopeOf } = await import(
  pathToFileURL(fromSystemPrompt.resolve('@deepseek-ai/dsh-scope')).href
)

let passed = 0
const failures = []

/**
 * Run one case and record it.
 * @param {string} label case name
 * @param {() => Promise<void>} body assertions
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

const SHIPPED =
  'Check the [exit code: N] marker on every bash result; investigate failures before moving on.'

/**
 * Mount one composition: two services, a bash tool, and one preset scope holding the
 * shipped section. Mirrors what `agent-preset-registry` builds.
 * @param {object} options - whether to attach this plugin and whether to register bash
 * @returns the root context, the preset scope key, and the preset context
 */
async function harness({ shadow, bashMount }) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(Tools, {})
  // 0.2.2 moved execution out of the tools row; without a mounted executor every
  // assembly that reaches the tool table fails with ToolExecutorUnavailableError.
  await ctx.plugin(NativeToolExecutor)
  if (bashMount) {
    ctx.tools.register({
      name: 'bash',
      description: 'Run a shell command.',
      parameters: {},
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({ content: [] }),
    })
  }
  let preset
  await ctx.plugin(Object.assign((inner) => {
    preset = createScope(inner, { name: 'preset-under-test' })
  }, { inject: ['systemPrompt', 'tools'] }))
  // The shipped row, registered from inside the preset — same layer as this bundle's.
  preset.ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: preset.ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
    text: SHIPPED,
  })
  if (shadow) await preset.ctx.plugin(Object.assign(apply, { inject: ['systemPrompt', 'tools'] }))
  return { ctx, key: scopeOf(preset.ctx), preset }
}

/**
 * Assemble one view and return its `tool:bash` text.
 * @param {object} ctx - the root context
 * @param {object|undefined} scope - the viewing scope key
 * @returns the section text, or undefined when absent
 */
async function bashText(ctx, scope) {
  const assembly = await ctx.systemPrompt.assemble(scope === undefined ? {} : { scope })
  return assembly.sections.find(section => section.name === SECTION_NAME)?.text
}

await test('with no listener, the section reads exactly the shipped sentence', async () => {
  const { ctx, key } = await harness({ shadow: false, bashMount: true })
  assert.equal(await bashText(ctx, key), SHIPPED)
})

await test('the listener rewrites the section in its own preset assembly', async () => {
  const { ctx, key } = await harness({ shadow: true, bashMount: true })
  assert.equal(await bashText(ctx, key), SECTION_TEXT)
})

await test('the shipped sentence appears once, followed by the correction', async () => {
  const { ctx, key } = await harness({ shadow: true, bashMount: true })
  const text = await bashText(ctx, key)
  assert.equal(text.split('marker on every bash result').length - 1, 1)
  assert.match(text, /means success, not a lost exit code/)
})

await test('a second preset with its own shipped section keeps the shipped wording', async () => {
  // The isolation claim that matters: another preset mounts the same shipped row, and
  // this preset's listener must not reach its assembly.
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(Tools, {})
  await ctx.plugin(NativeToolExecutor)
  ctx.tools.register({
    name: 'bash',
    description: 'Run a shell command.',
    parameters: {},
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ content: [] }),
  })
  const mint = async (label, shadow) => {
    let preset
    await ctx.plugin(Object.assign((inner) => { preset = createScope(inner, { name: label }) }, { inject: ['systemPrompt', 'tools'] }))
    preset.ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: preset.ctx.systemPrompt.getSectionOrder('TOOL_BASH'),
      text: SHIPPED,
    })
    if (shadow) await preset.ctx.plugin(Object.assign(apply, { inject: ['systemPrompt', 'tools'] }))
    return scopeOf(preset.ctx)
  }
  const ours = await mint('ours', true)
  const other = await mint('other', false)
  assert.equal(await bashText(ctx, ours), SECTION_TEXT)
  assert.equal(await bashText(ctx, other), SHIPPED)
})

await test('the unscoped view carries no tool:bash section at all, so nothing leaks upward', async () => {
  const { ctx } = await harness({ shadow: true, bashMount: true })
  assert.equal(await bashText(ctx, undefined), undefined)
})

await test('section registration in the preset layer throws on the shipped name', async () => {
  const { preset } = await harness({ shadow: false, bashMount: true })
  assert.throws(
    () => preset.ctx.systemPrompt.section({ name: SECTION_NAME, order: 1000, text: 'shadow' }),
    /already registered/,
  )
})

await test('with bash not mounted, the section is left as written', async () => {
  const { ctx, key } = await harness({ shadow: true, bashMount: false })
  assert.equal(await bashText(ctx, key), SHIPPED)
})

await test('the rewrite leaves the persona-prefix section alone', async () => {
  const { ctx, key } = await harness({ shadow: true, bashMount: true })
  const assembly = await ctx.systemPrompt.assemble({ scope: key })
  assert.equal(assembly.sections.filter(section => section.name === 'deployment:persona-prefix').length, 1)
})

process.stdout.write(failures.length === 0
  ? `\nunit-shadow: ALL PASS (${passed})\n`
  : `\nunit-shadow: ${failures.length} FAILED of ${passed + failures.length}\n`)
for (const line of failures) process.stdout.write(`${line}\n`)
process.exitCode = failures.length === 0 ? 0 : 1
