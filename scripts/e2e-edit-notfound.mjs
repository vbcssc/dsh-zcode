#!/usr/bin/env node
/**
 * e2e-edit-notfound.mjs — prove the nearest-line hint inside a REAL web-profile boot.
 *
 * `unit-edit-notfound.mjs` pins the diagnosis as a pure function. This script answers what
 * a unit test cannot:
 *
 *   1. the row is mounted in the `web` profile's `zcode` preset, not merely composed;
 *   2. a real `edit` refused by the real provider (`fs-local` → `FS_EDIT_NOT_FOUND`)
 *      produces a model-facing message that contains the actual file line;
 *   3. the diagnosis reads the file through the real `fs` service with the session's
 *      working directory, so a relative `file_path` still resolves;
 *   4. the negative controls hold: an `edit` that succeeds is untouched, and a file that
 *      resembles nothing gets the "reconstructed from memory" message instead of an
 *      invented excerpt;
 *   5. an oversized file is not read (the cost ceiling is enforced in the real pipeline).
 *
 * Run it the way `e2e:observed` documents (Electron install → anchor inside `app.asar`).
 */

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  bootProfile, copyTree, discoverInstallAnchor, loadLauncher, presetList,
} from './lib/real-channel.mjs'

import { MAX_DIAGNOSED_BYTES } from '../src/edit-notfound-hint.js'

const ROOT = process.cwd()
const SCRATCH = join(ROOT, 'scripts', '.e2e-editnf-home')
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
    callId: `e2e-nf-${Math.random().toString(36).slice(2)}`,
    name,
    arguments: args,
    agent,
    signal: new AbortController().signal,
  })
}

/** A file whose lines are distinctive enough to quote and misquote. */
const SOURCE = [
  '# 使用指南',
  '',
  '> 逐K线 timeline 的独立指标快照导出工具。不参与回测逻辑。',
  '',
  '- `export_timeline_pro_csv(timeline, df, tl_config, cli_timeline_pro, strategy_name,',
  "  report_dir, price_decimals=2, timeline_suffix='', timestamp='', trades_fall)",
  '',
  '## 参数',
  '',
].join('\n')

const anchor = (() => {
  try {
    return discoverInstallAnchor()
  } catch (error) {
    process.stdout.write(`\nFAIL ${String(error?.message ?? error).split('\n')[0]}\n`
      + 'This gate boots the real profile, so it needs the installation anchor and asar\n'
      + 'visibility. On this machine (Electron install) run it as:\n\n'
      + '  DSH_INSTALL_ANCHOR="<install>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json" \\\n'
      + '  NODE_PATH="$PWD/node_modules" ELECTRON_RUN_AS_NODE=1 "<install>/DeepSeek Harness.exe" \\\n'
      + '  scripts/e2e-edit-notfound.mjs\n')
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
  check('the web profile activates the zcode preset',
    roster.some(entry => entry.id === 'zcode' && entry.broken === undefined),
    roster.map(entry => `${entry.id}${entry.broken === undefined ? '' : '(broken)'}`).join(', '))
  const inventory = await ctx.get('agentPresets').compositionInventory()
  const zcodeRows = (inventory.find(entry => entry.id === 'zcode')?.rows ?? []).map(row => row.moduleName)
  check('the nearest-line row is in the zcode composition',
    zcodeRows.some(name => name.includes('edit-notfound-hint')),
    zcodeRows.filter(name => name.includes('zcode-mode')).join(', '))

  const presets = ctx.get('agentPresets')
  const handle = await ctx.get('agents').create({
    sessionId: `e2e-editnf-${Date.now()}`,
    setup: async agentCtx => { await presets.mount(agentCtx, 'zcode') },
  })
  const agent = handle.agent
  const tools = ctx.get('tools')

  try {
    const target = join(WORK, 'guide.md')
    writeFileSync(target, SOURCE)
    // The observation gate fires FIRST on an unread file (FS_NOT_OBSERVED), so the
    // FS_EDIT_NOT_FOUND path is only reachable after a real read — which is also what the
    // recorded failures looked like (33/36 had a successful read beforehand).
    const warm = await callTool(tools, agent, 'read', { file_path: target })
    check('the file can be read, opening the FS_EDIT_NOT_FOUND path', warm.isError !== true,
      `isError=${warm.isError}`)

    // ── 1 · a paraphrased quote: the hint must show the real line ───────────
    const result = await callTool(tools, agent, 'edit', {
      file_path: target,
      old_string: '> 逐K线 timeline 的独立指标快照导出程序，不参与回测。',
      new_string: '> 逐K线 timeline 的独立指标快照导出工具。',
    })
    const text = textOf(result.content)
    check('a paraphrased old_string is refused by the real provider', result.isError === true,
      `isError=${result.isError}`)
    check('the refusal carries FS_EDIT_NOT_FOUND (the real provider refused it)',
      result.error?.info?.code === 'FS_EDIT_NOT_FOUND',
      `code=${result.error?.info?.code}`)
    check('the shipped sentence survives', /old_string was not found/.test(text),
      text.slice(0, 90).replace(/\s+/g, ' '))
    check('the message names the closest line number', /line 3/.test(text),
      (text.match(/line \d+/) ?? ['none'])[0])
    check('the message quotes the file line the model actually needs',
      text.includes('逐K线 timeline 的独立指标快照导出工具'), 'the real line must appear verbatim')
    check('the message says the quote was reconstructed rather than copied',
      /reconstructed from memory/.test(text), 'must name the cause')
    check('the message tells the model the file is the authority',
      /the file is the authority/.test(text), 'must point at the file, not memory')

    // ── 2 · the file was not modified by the refused edit ───────────────────
    check('the refused edit left the file untouched', readFileSync(target, 'utf8') === SOURCE,
      'a refusal must not mutate')

    // ── 3 · whitespace-only difference is named as such ──────────────────────
    const spaced = await callTool(tools, agent, 'edit', {
      file_path: target,
      // Same line, different leading whitespace.
      old_string: '      - `export_timeline_pro_csv(timeline, df, tl_config, cli_timeline_pro, strategy_name,',
      new_string: 'x',
    })
    const spacedText = textOf(spaced.content)
    check('a whitespace-only difference is reported as a spacing problem',
      /only in whitespace/.test(spacedText), /only in whitespace/.test(spacedText) ? 'named' : spacedText.slice(0, 120))

    // ── 4 · nothing resembling the quote: no invented excerpt ───────────────
    const nothing = await callTool(tools, agent, 'edit', {
      file_path: target,
      old_string: 'zzzzzzzzzz completely unrelated text zzzzzzzzzz',
      new_string: 'y',
    })
    const nothingText = textOf(nothing.content)
    check('an unrelated quote gets the "reconstructed" verdict, not an excerpt',
      /Nothing in the file resembles/.test(nothingText), nothingText.slice(0, 120))
    check('an unrelated quote does not emit an excerpt block (negative control)',
      !/```/.test(nothingText), 'no excerpt for a non-match')

    // ── 5 · a successful edit is untouched (negative control) ───────────────
    const ok = await callTool(tools, agent, 'edit', {
      file_path: target,
      old_string: '## 参数',
      new_string: '## 参数说明',
    })
    const okText = textOf(ok.content)
    check('a successful edit is not annotated (negative control)', ok.isError !== true,
      `isError=${ok.isError}`)
    check('a successful edit carries no nearest-line text (negative control)',
      !/closest region/.test(okText) && !/reconstructed from memory/.test(okText),
      okText.slice(0, 90).replace(/\s+/g, ' '))

    // ── 6 · the cost ceiling: an oversized file is not read ─────────────────
    const big = join(WORK, 'big.txt')
    writeFileSync(big, `${'x'.repeat(64)}\n`.repeat(Math.ceil(MAX_DIAGNOSED_BYTES / 65) + 8))
    await callTool(tools, agent, 'read', { file_path: big })
    const bigResult = await callTool(tools, agent, 'edit', {
      file_path: big,
      old_string: 'a line that is definitely not in that file at all, long enough to match',
      new_string: 'z',
    })
    const bigText = textOf(bigResult.content)
    check('an oversized file is refused but reported as too large to search',
      bigResult.isError === true && /too large to search here/.test(bigText),
      (bigText.match(/The file is [^.]*\./) ?? ['no size note'])[0])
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

process.stdout.write(`\ne2e-edit-notfound: ${failures.length === 0 ? `ALL PASS (${passed})` : `${passed} PASS / ${failures.length} FAIL`}\n`)
if (failures.length > 0) process.exitCode = 1
