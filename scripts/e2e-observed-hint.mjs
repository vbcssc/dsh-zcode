#!/usr/bin/env node
/**
 * e2e-observed-hint.mjs — prove the rewritten refusal inside a REAL web-profile boot.
 *
 * `unit-observed-hint.mjs` pins the wording. This script answers the two questions a
 * unit test cannot: is the row actually mounted in the `web` profile's `zcode` preset,
 * and does the sentence the MODEL receives really change after a real `write` is
 * refused by the real `fs-observation-policy` + real `fs-local` provider?
 *
 * The chain exercised here is the production one:
 *
 *   ToolRuntime.execute()  →  fs/edit-intent or fs/write-intent policy
 *                          →  fs-local writeText (guarded create)
 *                          →  tool-fs error normalization
 *                          →  tools/post-execute (this bundle's listener)
 *                          →  the content block the model sees
 *
 * Nothing is stubbed except the file's contents and the call id. The boot is the
 * launcher's own path (`real-channel.mjs`), the same one `verify-mount.mjs` uses, so a
 * row that composes but does not activate is caught here rather than in the UI.
 *
 * Three cases, and the third is the one that makes the first two mean something:
 *
 *   1. `write` to an existing, unread file → the refusal says the target exists;
 *   2. `edit` to an existing, unread file → the refusal does NOT say it exists
 *      (an edit refusal can also mean "no such file", so claiming existence would lie);
 *   3. the positive control: after a real `read`, the same `write` SUCCEEDS — the gate
 *      is not simply refusing everything, and the observations really are recorded by
 *      reading.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  bootProfile, copyTree, discoverInstallAnchor, loadLauncher, presetList,
} from './lib/real-channel.mjs'

const ROOT = process.cwd()
const SCRATCH = join(ROOT, 'scripts', '.e2e-observe-home')
const WORK = join(SCRATCH, 'work')

let passed = 0
const failures = []

/**
 * Record one check.
 * @param {string} label what is being proven
 * @param {boolean} ok the verdict
 * @param {string} detail shown either way
 */
function check(label, ok, detail = '') {
  const line = `${ok ? 'PASS' : 'FAIL'} ${label}${detail === '' ? '' : ` — ${detail}`}`
  process.stdout.write(`${line}\n`)
  if (ok) passed += 1
  else failures.push(line)
}

/** Lay this bundle into a profile's `node_modules`, excluding the junction. */
function installInto(dir) {
  const target = join(dir, 'node_modules', 'dsh-zcode-mode')
  rmSync(target, { recursive: true, force: true })
  for (const entry of ['package.json', 'src', 'text', 'cordis.patch.yml']) {
    copyTree(join(ROOT, entry), join(target, entry))
  }
  return target
}

/** Flatten a tool result's content blocks to text. */
const textOf = content => (content ?? [])
  .map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
  .join('')

/** One real tool call through the registry's full policy pipeline. */
async function callTool(tools, agent, name, args) {
  return tools.execute({
    callId: `e2e-${name}-${Math.random().toString(36).slice(2)}`,
    name,
    arguments: args,
    agent,
    signal: new AbortController().signal,
  })
}

const anchor = (() => {
  try {
    return discoverInstallAnchor()
  } catch (error) {
    // Same pre-existing gap `verify-mount` documents (CLAUDE.md §3.2): on this machine
    // `dsh` is an Electron shim, so the install anchor lives INSIDE `app.asar` and a
    // plain-node run cannot see it. Print the invocation that works instead of a stack.
    process.stdout.write(`\nFAIL ${String(error?.message ?? error).split('\n')[0]}\n`
      + 'This gate boots the real profile, so it needs the installation anchor and asar\n'
      + 'visibility. On this machine (Electron install) run it as:\n\n'
      + '  DSH_INSTALL_ANCHOR="<install>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json" \\\n'
      + '  NODE_PATH="$PWD/node_modules" ELECTRON_RUN_AS_NODE=1 "<install>/DeepSeek Harness.exe" \\\n'
      + '  scripts/e2e-observed-hint.mjs\n\n'
      + '`npm run e2e:observed` alone only works where `dsh` is a normal node install.\n')
    process.exit(1)
  }
})()
const launcher = await loadLauncher(anchor)

try {
  rmSync(SCRATCH, { recursive: true, force: true })
  const home = join(SCRATCH, 'h')
  const dir = join(home, 'profiles', 'web')
  mkdirSync(dir, { recursive: true })
  mkdirSync(WORK, { recursive: true })

  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { 'dsh-zcode-mode': `file:${ROOT}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-zcode-mode'] } },
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  installInto(dir)
  writeFileSync(join(dir, 'cordis.patch.yml'), readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8'))

  const { ctx } = await bootProfile({ launcher, dir, home, anchor, cwd: WORK })

  // ── the row is mounted, not merely composed ────────────────────────────────
  const roster = await presetList(ctx)
  check('the web profile activates the zcode preset', roster.some(entry => entry.id === 'zcode' && entry.broken === undefined),
    roster.map(entry => `${entry.id}${entry.broken === undefined ? '' : '(broken)'}`).join(', '))
  const inventory = await ctx.get('agentPresets').compositionInventory()
  const rowNames = (id) => (inventory.find(entry => entry.id === id)?.rows ?? [])
    .map(row => row.moduleName)
  const zcodeRows = rowNames('zcode')
  check('the hint row is in the zcode composition',
    zcodeRows.some(name => name.includes('observed-write-hint')),
    zcodeRows.filter(name => name.includes('zcode-mode')).join(', ') || 'no bundle rows')
  // `fs-observation-policy` is a row of the `base` bundle's root composition, so it
  // appears in no preset roster — asserting it here would fail for a reason unrelated to
  // this bundle. The gate's presence is instead proven by the refusal itself, below:
  // only the real policy produces `FS_NOT_OBSERVED`.
  const fsRows = rowNames('zcode').filter(name => name.includes('fs'))
  check('the fs tools are mounted in the zcode composition', fsRows.length > 0, fsRows.join(', '))

  // ── a real Agent carrying the zcode preset ─────────────────────────────────
  const presets = ctx.get('agentPresets')
  const handle = await ctx.get('agents').create({
    sessionId: `e2e-observe-${Date.now()}`,
    setup: async agentCtx => { await presets.mount(agentCtx, 'zcode') },
  })
  const agent = handle.agent
  const tools = ctx.get('tools')

  try {
    const target = join(WORK, 'existing.txt')
    writeFileSync(target, 'original contents\n')

    // ── 1 · write to an existing file that was never read ───────────────────
    const writeResult = await callTool(tools, agent, 'write', { file_path: target, content: 'replacement\n' })
    const writeText = textOf(writeResult.content)
    check('a write to an unread existing file is refused', writeResult.isError === true,
      `isError=${writeResult.isError}`)
    check('the refusal carries FS_NOT_OBSERVED, proving the real policy refused it',
      writeResult.error?.info?.code === 'FS_NOT_OBSERVED',
      `code=${writeResult.error?.info?.code}`)
    check('the refusal keeps the shipped sentence', /file has not been read/.test(writeText),
      writeText.slice(0, 120).replace(/\s+/g, ' '))
    check('the refusal now says the target already exists', /already exists/.test(writeText),
      /already exists/.test(writeText) ? 'names existence' : 'still generic')
    check('the refusal warns that a shell read does not register', /bypasses the gate/.test(writeText),
      /bypasses the gate/.test(writeText) ? 'shell warning present' : 'shell warning absent')
    check('the rewrite did not turn the failure into a success', writeResult.isError === true
      && /cannot modify/.test(writeText), 'isError and the provider reason must survive')
    check('the file was NOT modified by the refused write', readFileSync(target, 'utf8') === 'original contents\n',
      JSON.stringify(readFileSync(target, 'utf8')))

    // ── 2 · edit to the same unread file must not claim existence ───────────
    const editResult = await callTool(tools, agent, 'edit', { file_path: target, old_string: 'original', new_string: 'changed' })
    const editText = textOf(editResult.content)
    check('an edit on the same unread file is refused', editResult.isError === true, `isError=${editResult.isError}`)
    const editRewritten = /bypasses the gate/.test(editText)
    check('the edit refusal is rewritten too', editRewritten,
      editRewritten ? 'rewritten' : `shipped text only: ${editText.slice(0, 90)}`)
    check('the edit refusal does not claim the file already exists (negative control)',
      !/already exists/.test(editText), /already exists/.test(editText) ? 'FALSE CLAIM' : 'no false claim')

    // ── 3 · the positive control: read first, then the write succeeds ───────
    const readResult = await callTool(tools, agent, 'read', { file_path: target })
    check('reading the file succeeds', readResult.isError !== true, `isError=${readResult.isError}`)
    const afterRead = await callTool(tools, agent, 'write', { file_path: target, content: 'replacement\n' })
    const afterReadText = textOf(afterRead.content)
    check('after a real read, the same write is allowed', afterRead.isError !== true,
      `isError=${afterRead.isError} :: ${afterReadText.slice(0, 100).replace(/\s+/g, ' ')}`)
    check('the allowed write really changed the file', readFileSync(target, 'utf8') === 'replacement\n',
      JSON.stringify(readFileSync(target, 'utf8')))
    check('a successful write is not given the failure wording (negative control)',
      !/bypasses the gate/.test(afterReadText) && !/already exists/.test(afterReadText),
      'success must stay a success')

    // ── 4 · a brand-new path is still creatable without reading ─────────────
    const fresh = join(WORK, 'brand-new.txt')
    const createResult = await callTool(tools, agent, 'write', { file_path: fresh, content: 'hello\n' })
    check('writing a path that does not exist is allowed without a read', createResult.isError !== true,
      `isError=${createResult.isError} :: ${textOf(createResult.content).slice(0, 80).replace(/\s+/g, ' ')}`)
    check('the created file is on disk', existsSync(fresh) && readFileSync(fresh, 'utf8') === 'hello\n', fresh)
  } finally {
    await handle.dispose()
    await ctx.fiber.dispose()
  }
} catch (error) {
  const reason = String(error?.message ?? error).split('\n').slice(0, 3).join(' | ')
  failures.push(`FAIL the e2e threw — ${reason}`)
  process.stdout.write(`FAIL the e2e threw — ${reason}\n`)
} finally {
  rmSync(SCRATCH, { recursive: true, force: true })
}

process.stdout.write(`\ne2e-observed-hint: ${failures.length === 0 ? `ALL PASS (${passed})` : `${passed} PASS / ${failures.length} FAIL`}\n`)
if (failures.length > 0) process.exitCode = 1
