#!/usr/bin/env node
/**
 * unit-edit-notfound.mjs — the pure-function gate for `src/edit-notfound-hint.js`.
 *
 * The module's whole value is the quality of its "nearest line" diagnosis, so the cases
 * below are built from the failure shapes actually recorded in the session store rather
 * than invented: a paraphrased passage, a quote that is only off in whitespace, a quote
 * whose own earlier edit already rewrote the region, and a quote that resembles nothing.
 *
 * What must hold:
 *
 *   1. an exact anchor line is located and numbered;
 *   2. a whitespace-only difference is named as such instead of "not found";
 *   3. a paraphrased quote still yields a line whose divergence can be seen;
 *   4. nothing resembling the quote says so plainly, without inventing a region;
 *   5. oversized and unreadable files get a note, never a full read (bounded cost);
 *   6. every negative control: other tools, other errors, success, `block`, a `value`
 *      replacement, and a second pass all pass through untouched.
 */

import assert from 'node:assert/strict'

import {
  CONTEXT_LINES, EDIT_TOOL, MAX_DIAGNOSED_BYTES, MIN_ANCHOR_CHARS, REWRITTEN_MARKER,
  SHIPPED_FRAGMENT, anchorCandidates, apply, diagnose, explain, locateClosest, name as pluginName,
  readForDiagnosis, renderExcerpt, rewrite, squash,
} from '../src/edit-notfound-hint.js'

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

/** The shipped refusal exactly as `fs-local` produces it. */
const shipped = path => `Error: cannot modify "${path}": old_string was not found in "${path}"`

/** One text block carrying `text`. */
const blocks = text => [{ type: 'text', text }]

/** A small file whose lines are easy to refer to by index. */
const FILE = [
  '# 使用指南',
  '',
  '> 逐K线 timeline 的独立指标快照导出工具。不参与回测逻辑，仅用于分析。',
  '',
  '- `export_timeline_pro_csv(timeline, df, tl_config, cli_timeline_pro, strategy_name,',
  "  report_dir, price_decimals=2, timeline_suffix='', timestamp='', trades_fall)",
  '',
  '## 参数',
].join('\n')

await test('the plugin exports the name the preset row references', () => {
  assert.equal(pluginName, 'zcode-edit-notfound-hint')
  assert.equal(EDIT_TOOL, 'edit')
})

await test('squash collapses whitespace runs and trims', () => {
  assert.equal(squash('  a \n\t b  '), 'a b')
})

await test('anchorCandidates skips blank lines, keeps short ones, longest first', () => {
  const out = anchorCandidates('ab\n\n  \n> 逐K线 timeline 的独立指标快照导出工具。')
  // A short heading still earns a slot: as an exact hit it is the most useful answer.
  assert.equal(out.at(-1).trimmed, 'ab')
  assert.equal(out[0].trimmed.startsWith('> 逐K线'), true, 'longest anchor should lead')
  assert.ok(out.every(entry => entry.trimmed.length > 0), 'blank lines are dropped')
})

await test('anchorCandidates de-duplicates identical lines', () => {
  const out = anchorCandidates('same long line here\nsame long line here')
  assert.equal(out.length, 1)
})

await test('an exact anchor line is located with its index', () => {
  const located = locateClosest(FILE, '## 参数')
  assert.notEqual(located, undefined)
  assert.equal(located.kind, 'exact')
  assert.equal(located.lineIndex, 7)
  assert.equal(located.actual, '## 参数')
})

await test('a whitespace-only difference is named as whitespace, not as missing', () => {
  // Same words, different indentation — the recorded "second edit" shape.
  const located = locateClosest(FILE, '      - `export_timeline_pro_csv(timeline, df, tl_config, cli_timeline_pro, strategy_name,')
  assert.notEqual(located, undefined)
  assert.equal(located.kind, 'whitespace')
  assert.equal(located.lineIndex, 4)
})

await test('a paraphrased quote still locates a line to compare against', () => {
  // The model rewrote the sentence instead of copying it.
  const located = locateClosest(FILE, '> 逐K线 timeline 的独立指标快照导出程序，不参与回测。')
  assert.notEqual(located, undefined)
  assert.equal(located.kind, 'prefix')
  assert.equal(located.lineIndex, 2)
  assert.ok(located.shared >= MIN_ANCHOR_CHARS)
})

await test('a quote resembling nothing resolves to undefined, not a guess', () => {
  assert.equal(locateClosest(FILE, 'zzzzzzzzzz nothing like it zzzzzzzzzz'), undefined)
  assert.equal(locateClosest('', 'anything long enough'), undefined)
  assert.equal(locateClosest(FILE, 'ab'), undefined)
})

await test('the excerpt numbers lines and marks the located one', () => {
  const located = locateClosest(FILE, '## 参数')
  const excerpt = renderExcerpt(FILE, located)
  assert.match(excerpt, /> 8 \| ## 参数/m)
  // `## 参数` is the last line, so the excerpt is clipped to CONTEXT_LINES + itself.
  assert.equal(excerpt.split('\n').length, 1 + CONTEXT_LINES)
})

await test('the explanation for an exact hit tells the model to quote smaller', () => {
  const located = locateClosest(FILE, '## 参数')
  const text = explain(located, FILE, '## 参数')
  assert.match(text, /closest region \(line 8\)/u)
  assert.match(text, /Quote a smaller region/u)
})

await test('the explanation for a whitespace hit says to copy leading whitespace', () => {
  const located = locateClosest(FILE, '      - `export_timeline_pro_csv(timeline, df, tl_config, cli_timeline_pro, strategy_name,')
  const text = explain(located, FILE, '      - `export_timeline_pro_csv(timeline, df, tl_config, cli_timeline_pro, strategy_name,')
  assert.match(text, /only in whitespace/u)
  assert.match(text, /including its leading whitespace/u)
})

await test('the explanation for a paraphrased hit says the quote was reconstructed', () => {
  const located = locateClosest(FILE, '> 逐K线 timeline 的独立指标快照导出程序，不参与回测。')
  const text = explain(located, FILE, '> 逐K线 timeline 的独立指标快照导出程序，不参与回测。')
  assert.match(text, /reconstructed from memory/u)
  assert.match(text, /diverges/u)
})

await test('every explanation mentions re-reading after repeated edits', () => {
  for (const quote of ['## 参数', '> 逐K线 timeline 的独立指标快照导出程序，不参与回测。']) {
    const located = locateClosest(FILE, quote)
    assert.match(explain(located, FILE, quote), /the file is the authority/u)
  }
})

await test('diagnose with no resemblance says so plainly', () => {
  const text = diagnose('zzzzzzzzzz nothing like it zzzzzzzzzz', FILE)
  assert.match(text, /Nothing in the file resembles/u)
  assert.match(text, /quoting a smaller region/u)
})

await test('diagnose passes an oversized-file note through verbatim', () => {
  const note = 'The file is 4096 KiB, too large to search here.'
  assert.equal(diagnose('anything at all long enough', undefined, note), note)
})

await test('diagnose without content and without a note says nothing', () => {
  assert.equal(diagnose('anything at all long enough', undefined, undefined), undefined)
})

/** A stub context exposing `get` for the optional services. */
function stubCtx(services) {
  const listeners = []
  return {
    listeners,
    get: key => services[key],
    on: (_event, fn) => { listeners.push(fn) },
    workingDirectory: services.workingDirectory,
  }
}

await test('readForDiagnosis reports a note when the fs service is absent', async () => {
  const ctx = stubCtx({})
  const out = await readForDiagnosis(ctx, { signal: new AbortController().signal }, 'x.md')
  assert.match(out.note, /could not be read/u)
})

await test('readForDiagnosis refuses a file above the size ceiling without reading it', async () => {
  let read = false
  const ctx = stubCtx({
    fs: {
      resolve: () => Promise.resolve({}),
      stat: () => Promise.resolve({ type: 'file', size: MAX_DIAGNOSED_BYTES + 1, version: 'v1' }),
      readText: () => { read = true; return Promise.resolve('should not happen') },
    },
  })
  const out = await readForDiagnosis(ctx, { signal: new AbortController().signal }, 'big.md')
  assert.match(out.note, /too large to search here/u)
  assert.equal(read, false, 'an oversized file must never be read')
})

await test('readForDiagnosis reports a note for a non-file target', async () => {
  const ctx = stubCtx({
    fs: {
      resolve: () => Promise.resolve({}),
      stat: () => Promise.resolve({ type: 'directory', version: 'v1' }),
    },
  })
  const out = await readForDiagnosis(ctx, { signal: new AbortController().signal }, 'dir')
  assert.match(out.note, /not a readable file/u)
})

await test('readForDiagnosis returns LF-normalized text through the agent cwd', async () => {
  let usedCwd
  const ctx = stubCtx({
    workingDirectory: { ensure: () => Promise.resolve('D:/proj') },
    fs: {
      resolve: (path, opts) => { usedCwd = opts.cwd; return Promise.resolve({ displayPath: path }) },
      stat: () => Promise.resolve({ type: 'file', size: 20, version: 'v1' }),
      readText: () => Promise.resolve('one\r\ntwo\r\n'),
    },
  })
  const out = await readForDiagnosis(ctx, { agent: {}, signal: new AbortController().signal }, 'a.md')
  assert.equal(usedCwd, 'D:/proj')
  assert.equal(out.content, 'one\ntwo\n')
})

await test('rewrite only touches the edit tool (negative control)', () => {
  for (const tool of ['write', 'read', 'bash', 'str_replace_editor']) {
    assert.equal(rewrite(tool, blocks(shipped('x')), 'explanation'), undefined, tool)
  }
})

await test('rewrite ignores a result that never said the phrase (negative control)', () => {
  assert.equal(rewrite('edit', blocks('Error: cannot modify "x": file has not been read'), 'e'), undefined)
  assert.equal(rewrite('edit', blocks('created ok'), 'e'), undefined)
})

await test('rewrite ignores empty or malformed content (negative control)', () => {
  assert.equal(rewrite('edit', [], 'e'), undefined)
  assert.equal(rewrite('edit', undefined, 'e'), undefined)
})

await test('rewrite does nothing without an explanation (negative control)', () => {
  assert.equal(rewrite('edit', blocks(shipped('x')), undefined), undefined)
})

await test('rewrite keeps the shipped sentence and appends the explanation', () => {
  const out = rewrite('edit', blocks(shipped('x.md')), 'HERE IS WHY')
  assert.equal(out.length, 1)
  assert.ok(out[0].text.includes('old_string was not found'), 'provider reason must survive')
  assert.ok(out[0].text.endsWith('HERE IS WHY'), 'explanation must be appended')
})

await test('a second pass cannot append twice', () => {
  const once = rewrite('edit', blocks(shipped('x.md')), `The ${REWRITTEN_MARKER} (line 3) reads:`)
  assert.ok(once[0].text.includes(REWRITTEN_MARKER))
  assert.equal(rewrite('edit', once, 'again'), undefined)
})

/** Drive `apply`'s listener with a stub context. */
function runListener(ctx, { toolName, content, isError, args, nextDecision }) {
  const listener = ctx.listeners[0]
  assert.ok(listener, 'apply must register one listener')
  return listener(
    { name: toolName, arguments: args ?? {}, agent: {}, signal: new AbortController().signal },
    { isError, content },
    () => Promise.resolve(nextDecision ?? { kind: 'accept' }),
  )
}

await test('a failed edit is diagnosed and rewritten through the waterfall', async () => {
  const ctx = stubCtx({
    fs: {
      resolve: () => Promise.resolve({}),
      stat: () => Promise.resolve({ type: 'file', size: 100, version: 'v1' }),
      readText: () => Promise.resolve(FILE),
    },
  })
  apply(ctx)
  const decision = await runListener(ctx, {
    toolName: 'edit',
    content: blocks(shipped('a.md')),
    isError: true,
    args: { file_path: 'a.md', old_string: '## 参数', new_string: '## 参数表' },
  })
  assert.equal(decision.kind, 'accept')
  assert.match(decision.content[0].text, /closest region \(line 8\)/u)
})

await test('a successful result is never diagnosed (negative control)', async () => {
  const ctx = stubCtx({})
  apply(ctx)
  const decision = await runListener(ctx, { toolName: 'edit', content: blocks(shipped('a.md')), isError: false })
  assert.deepEqual(decision, { kind: 'accept' })
})

await test('a block decision is left alone (negative control)', async () => {
  const blocked = { kind: 'block', feedback: blocks('upstream') }
  const ctx = stubCtx({})
  apply(ctx)
  const decision = await runListener(ctx, {
    toolName: 'edit', content: blocks(shipped('a.md')), isError: true, nextDecision: blocked,
  })
  assert.equal(decision, blocked)
})

await test('an accepted value is never rewritten (negative control)', async () => {
  const withValue = { kind: 'accept', value: { path: 'x' } }
  const ctx = stubCtx({})
  apply(ctx)
  const decision = await runListener(ctx, {
    toolName: 'edit', content: blocks(shipped('a.md')), isError: true, nextDecision: withValue,
  })
  assert.equal(decision, withValue)
})

await test('an unrelated error is not diagnosed (negative control)', async () => {
  let read = false
  const ctx = stubCtx({
    fs: {
      resolve: () => Promise.resolve({}),
      stat: () => Promise.resolve({ type: 'file', size: 10, version: 'v1' }),
      readText: () => { read = true; return Promise.resolve('') },
    },
  })
  apply(ctx)
  const decision = await runListener(ctx, {
    toolName: 'edit',
    content: blocks('Error: cannot modify "x": file has not been read'),
    isError: true,
    args: { file_path: 'x', old_string: 'y' },
  })
  assert.deepEqual(decision, { kind: 'accept' })
  assert.equal(read, false, 'must not read the file for an unrelated error')
})

await test('a throwing fs never breaks the tool pipeline', async () => {
  const ctx = stubCtx({
    fs: {
      resolve: () => { throw new Error('provider exploded') },
    },
  })
  apply(ctx)
  const decision = await runListener(ctx, {
    toolName: 'edit',
    content: blocks(shipped('a.md')),
    isError: true,
    args: { file_path: 'a.md', old_string: '## 参数' },
  })
  assert.equal(decision.kind, 'accept', 'the failure must stay a normal tool error')
  assert.equal(decision.content, undefined, 'no diagnosis, no rewrite')
})

await test('the listener does not invent error metadata', async () => {
  const ctx = stubCtx({
    fs: {
      resolve: () => Promise.resolve({}),
      stat: () => Promise.resolve({ type: 'file', size: 100, version: 'v1' }),
      readText: () => Promise.resolve(FILE),
    },
  })
  apply(ctx)
  const decision = await runListener(ctx, {
    toolName: 'edit',
    content: blocks(shipped('a.md')),
    isError: true,
    args: { file_path: 'a.md', old_string: '## 参数' },
  })
  assert.equal(decision.error, undefined)
  assert.equal(decision.isError, undefined)
})

await test('a missing old_string argument is left alone (negative control)', async () => {
  const ctx = stubCtx({})
  apply(ctx)
  const decision = await runListener(ctx, {
    toolName: 'edit',
    content: blocks(shipped('a.md')),
    isError: true,
    args: { file_path: 'a.md' },
  })
  assert.deepEqual(decision, { kind: 'accept' })
})

await test('the shipped fragment constant matches the provider text', () => {
  assert.ok(shipped('p').includes(SHIPPED_FRAGMENT))
})

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`)
if (failures.length > 0) {
  for (const line of failures) process.stdout.write(`${line}\n`)
  process.exitCode = 1
} else {
  process.stdout.write('ALL PASS\n')
}
