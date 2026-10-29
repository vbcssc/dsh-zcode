#!/usr/bin/env node
/**
 * unit-read-dedup.mjs — the pure-function gate for `src/read-dedup.js`.
 *
 * Everything here is decidable without a dsh boot: which reads collapse into a
 * stub, what text the stub and the freshness sentence are, how the per-session
 * ledger keys and invalidates, and — the part that matters — every case where the
 * listener must leave the result untouched.
 *
 * The negative cases are the point, exactly as in `unit-guidance.mjs`. This
 * listener replaces model-facing content on the `tools/post-execute` waterfall, so
 * a mistake either hides file text the model still needs or appends a "state is
 * current" claim to a call that failed. Both are asserted to pass through
 * unchanged.
 *
 * The staleness cases are the second half. A stub says "refer to that earlier
 * tool_result"; after a compaction that earlier result may be gone, so a stub must
 * never survive one. `INVALIDATING_EVENTS` is asserted against the literal dsh
 * event names, and the ledger is asserted to actually re-read after each.
 */

import assert from 'node:assert/strict'

import {
  Config, FRESHNESS_TEXT, INVALIDATING_EVENTS, ReadLedger, READ_TOOLS, STUB_TEXT,
  WRITE_TOOLS, apply, hasFreshness, isStub, readKeyOf, readPathOf, textOf, withFreshness,
} from '../src/read-dedup.js'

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

/**
 * A minimal stand-in for one `tools/post-execute` dispatch.
 * @param overrides - fields to replace on the default dispatch.
 * @returns the exec, the result, and a next() returning the default accept.
 */
function dispatch(overrides = {}) {
  const exec = {
    name: 'read',
    arguments: { file_path: 'C:/w/a.ts' },
    agent: { session: {} },
    ...overrides.exec,
  }
  const result = {
    isError: false,
    content: [{ type: 'text', text: 'the file body' }],
    ...overrides.result,
  }
  return {
    exec,
    result,
    next: () => Promise.resolve(overrides.downstream ?? { kind: 'accept' }),
  }
}

/**
 * Run one listener pass and return the decision.
 * @param listener - the registered `tools/post-execute` handler.
 * @param call - a dispatch() value.
 * @returns the decision the listener returned.
 */
async function run(listener, call) {
  return listener(call.exec, call.result, call.next)
}

/**
 * Collect the listeners a plugin registered for one event name.
 * @param config - plugin configuration.
 * @returns the post-execute and session-event listeners.
 */
function mount(config = {}) {
  const listeners = { 'tools/post-execute': [], 'session/event': [] }
  const ctx = {
    on: (name, handler) => { listeners[name]?.push(handler) },
  }
  apply(ctx, { ...Config({}), ...config })
  return listeners
}

// ── the stub and the freshness sentence are the ones ZCode uses ──────────────────
test('the stub text matches the wording the model is expected to recognise', () => {
  assert.match(STUB_TEXT, /file unchanged since your last Read/)
  assert.match(STUB_TEXT, /Refer to that earlier tool_result/)
})

test('the freshness sentence matches the wording ZCode appends to edit and write', () => {
  assert.match(FRESHNESS_TEXT, /file state is current in your context/)
  assert.match(FRESHNESS_TEXT, /no need to Read it back/)
})

test('the tool sets name exactly the tools this bundle mounts', () => {
  assert.deepEqual([...READ_TOOLS], ['read'])
  assert.deepEqual([...WRITE_TOOLS].sort(), ['edit', 'write'])
})

// ── read key and path extraction ────────────────────────────────────────────────
test('a read key separates windows on the same path', () => {
  const full = readKeyOf({ file_path: 'a.ts' })
  const windowed = readKeyOf({ file_path: 'a.ts', offset: 100, limit: 50 })
  assert.notEqual(full, windowed)
  assert.equal(full, readKeyOf({ file_path: 'a.ts', offset: 1 }))
})

test('a read key separates paths', () => {
  assert.notEqual(readKeyOf({ file_path: 'a.ts' }), readKeyOf({ file_path: 'b.ts' }))
})

test('no path means no key, so the call is never recorded', () => {
  assert.equal(readPathOf({}), undefined)
  assert.equal(readPathOf({ file_path: '' }), undefined)
  assert.equal(readPathOf(null), undefined)
  assert.equal(readKeyOf({}), undefined)
})

// ── content inspection ──────────────────────────────────────────────────────────
test('textOf joins only text blocks', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'ab')
  assert.equal(textOf(undefined), '')
  assert.equal(textOf([null, { type: 'text' }]), '')
})

test('isStub recognises only the exact stub, so a file containing its words is not one', () => {
  assert.equal(isStub([{ type: 'text', text: STUB_TEXT }]), true)
  assert.equal(isStub([{ type: 'text', text: `  ${STUB_TEXT}  ` }]), true)
  assert.equal(isStub([{ type: 'text', text: `${STUB_TEXT} and more` }]), false)
  assert.equal(isStub([{ type: 'text', text: 'the file body' }]), false)
})

test('withFreshness appends to the last text block instead of adding one', () => {
  const out = withFreshness([{ type: 'text', text: 'done' }])
  assert.equal(out.length, 1)
  assert.equal(out[0].text, `done${FRESHNESS_TEXT}`)
})

test('withFreshness keeps a trailing non-text block in place', () => {
  const out = withFreshness([{ type: 'text', text: 'done' }, { type: 'image' }])
  assert.equal(out.length, 2)
  assert.equal(out[0].text, `done${FRESHNESS_TEXT}`)
  assert.equal(out[1].type, 'image')
})

test('hasFreshness keeps a second pass from appending twice', () => {
  const once = withFreshness([{ type: 'text', text: 'done' }])
  assert.equal(hasFreshness(once), true)
  assert.equal(hasFreshness([{ type: 'text', text: 'done' }]), false)
})

// ── ledger behaviour ────────────────────────────────────────────────────────────
test('a ledger answers a repeat only for the same session, key, and text', () => {
  const ledger = new ReadLedger()
  const owner = {}
  ledger.remember(owner, 'k', 'body')
  assert.equal(ledger.isRepeat(owner, 'k', 'body'), true)
  assert.equal(ledger.isRepeat(owner, 'k', 'other'), false)
  assert.equal(ledger.isRepeat(owner, 'k2', 'body'), false)
  assert.equal(ledger.isRepeat({}, 'k', 'body'), false)
})

test('invalidating one session leaves another session intact', () => {
  const ledger = new ReadLedger()
  const a = {}
  const b = {}
  ledger.remember(a, 'k', 'body')
  ledger.remember(b, 'k', 'body')
  ledger.invalidate(a)
  assert.equal(ledger.isRepeat(a, 'k', 'body'), false)
  assert.equal(ledger.isRepeat(b, 'k', 'body'), true)
})

// ── the event names must be the ones dsh actually emits ─────────────────────────
test('the invalidating events are the compaction events dsh emits', () => {
  assert.deepEqual([...INVALIDATING_EVENTS].sort(), ['compaction/end', 'compaction/prune'])
})

// ── the listener: repeat reads ──────────────────────────────────────────────────
await testAsync('a repeat read of an identical window becomes the stub', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const listener = listeners[0]
  const exec = { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session: {} } }
  const first = await run(listener, { exec, result: { isError: false, content: [{ type: 'text', text: 'body' }] }, next: () => Promise.resolve({ kind: 'accept' }) })
  assert.equal(first.kind, 'accept')
  assert.equal(textOf(first.content ?? [{ type: 'text', text: 'body' }]), 'body')

  const second = await run(listener, { exec, result: { isError: false, content: [{ type: 'text', text: 'body' }] }, next: () => Promise.resolve({ kind: 'accept' }) })
  assert.equal(textOf(second.content), STUB_TEXT)
})

await testAsync('a repeat with different text is re-read, not stubbed', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const listener = listeners[0]
  const exec = { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session: {} } }
  await run(listener, { exec, result: { isError: false, content: [{ type: 'text', text: 'body' }] }, next: () => Promise.resolve({ kind: 'accept' }) })
  const second = await run(listener, { exec, result: { isError: false, content: [{ type: 'text', text: 'body changed' }] }, next: () => Promise.resolve({ kind: 'accept' }) })
  assert.equal(second.content, undefined)
})

await testAsync('a different window on the same path is never stubbed', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const listener = listeners[0]
  const session = {}
  await run(listener, {
    exec: { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session } },
    result: { isError: false, content: [{ type: 'text', text: 'body' }] },
    next: () => Promise.resolve({ kind: 'accept' }),
  })
  const second = await run(listener, {
    exec: { name: 'read', arguments: { file_path: 'a.ts', offset: 50, limit: 10 }, agent: { session } },
    result: { isError: false, content: [{ type: 'text', text: 'body' }] },
    next: () => Promise.resolve({ kind: 'accept' }),
  })
  assert.equal(second.content, undefined)
})

await testAsync('two sessions reading the same file do not collapse into one', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const listener = listeners[0]
  const body = { isError: false, content: [{ type: 'text', text: 'body' }] }
  const next = () => Promise.resolve({ kind: 'accept' })
  await run(listener, { exec: { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session: {} } }, result: body, next })
  const second = await run(listener, { exec: { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session: {} } }, result: body, next })
  assert.equal(second.content, undefined)
})

// ── the listener: compaction invalidates the record ─────────────────────────────
await testAsync('a read after a compaction is re-sent instead of stubbed', async () => {
  const { 'tools/post-execute': post, 'session/event': events } = mount()
  const listener = post[0]
  const session = {}
  const exec = { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session } }
  const body = { isError: false, content: [{ type: 'text', text: 'body' }] }
  const next = () => Promise.resolve({ kind: 'accept' })

  await run(listener, { exec, result: body, next })
  for (const type of INVALIDATING_EVENTS) {
    events[0](session, { type })
    const after = await run(listener, { exec, result: body, next })
    assert.equal(after.content, undefined, `a stub survived ${type}`)
    await run(listener, { exec, result: body, next })   // re-record for the next event
  }
})

await testAsync('a compaction in one session does not clear another session', async () => {
  const { 'tools/post-execute': post, 'session/event': events } = mount()
  const listener = post[0]
  const a = {}
  const b = {}
  const exec = session => ({ name: 'read', arguments: { file_path: 'a.ts' }, agent: { session } })
  const body = { isError: false, content: [{ type: 'text', text: 'body' }] }
  const next = () => Promise.resolve({ kind: 'accept' })

  await run(listener, { exec: exec(a), result: body, next })
  await run(listener, { exec: exec(b), result: body, next })
  events[0](a, { type: 'compaction/end' })
  assert.equal((await run(listener, { exec: exec(a), result: body, next })).content, undefined)
  assert.equal(textOf((await run(listener, { exec: exec(b), result: body, next })).content), STUB_TEXT)
})

await testAsync('an unrelated session event leaves the record intact', async () => {
  const { 'tools/post-execute': post, 'session/event': events } = mount()
  const listener = post[0]
  const session = {}
  const exec = { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session } }
  const body = { isError: false, content: [{ type: 'text', text: 'body' }] }
  const next = () => Promise.resolve({ kind: 'accept' })

  await run(listener, { exec, result: body, next })
  events[0](session, { type: 'turn/start' })
  assert.equal(textOf((await run(listener, { exec, result: body, next })).content), STUB_TEXT)
})

// ── the listener: freshness on write ────────────────────────────────────────────
await testAsync('a successful edit gets the freshness sentence', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const out = await run(listeners[0], {
    exec: { name: 'edit', arguments: { file_path: 'a.ts' }, agent: { session: {} } },
    result: { isError: false, content: [{ type: 'text', text: 'The file a.ts has been updated successfully.' }] },
    next: () => Promise.resolve({ kind: 'accept' }),
  })
  assert.equal(out.content[0].text, `The file a.ts has been updated successfully.${FRESHNESS_TEXT}`)
})

await testAsync('a successful write gets the freshness sentence', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const out = await run(listeners[0], {
    exec: { name: 'write', arguments: { file_path: 'a.ts' }, agent: { session: {} } },
    result: { isError: false, content: [{ type: 'text', text: 'Created file' }] },
    next: () => Promise.resolve({ kind: 'accept' }),
  })
  assert.match(out.content[0].text, /file state is current in your context/)
})

// ── pass-through negatives ──────────────────────────────────────────────────────
await testAsync('a failed read is not recorded and never stubbed', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const listener = listeners[0]
  const exec = { name: 'read', arguments: { file_path: 'a.ts' }, agent: { session: {} } }
  const failure = { isError: true, content: [{ type: 'text', text: 'Error: cannot read' }] }
  const next = () => Promise.resolve({ kind: 'accept' })
  await run(listener, { exec, result: failure, next })
  const second = await run(listener, { exec, result: failure, next })
  assert.equal(second.content, undefined)
})

await testAsync('a failed edit gets no freshness claim', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const out = await run(listeners[0], {
    exec: { name: 'edit', arguments: { file_path: 'a.ts' }, agent: { session: {} } },
    result: { isError: true, content: [{ type: 'text', text: 'Error: old_string not found' }] },
    next: () => Promise.resolve({ kind: 'accept' }),
  })
  assert.equal(out.content, undefined)
})

await testAsync('a downstream block passes through untouched', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'blocked by policy' }] }
  const out = await run(listeners[0], {
    exec: { name: 'edit', arguments: { file_path: 'a.ts' }, agent: { session: {} } },
    result: { isError: false, content: [{ type: 'text', text: 'updated' }] },
    next: () => Promise.resolve(blocked),
  })
  assert.deepEqual(out, blocked)
})

await testAsync('a downstream value replacement is left alone', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const replaced = { kind: 'accept', value: { path: 'a.ts' } }
  const out = await run(listeners[0], {
    exec: { name: 'write', arguments: { file_path: 'a.ts' }, agent: { session: {} } },
    result: { isError: false, content: [{ type: 'text', text: 'Created file' }] },
    next: () => Promise.resolve(replaced),
  })
  assert.deepEqual(out, replaced)
})

await testAsync('a non-file tool is left alone', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const out = await run(listeners[0], {
    exec: { name: 'bash', arguments: { command: 'ls' }, agent: { session: {} } },
    result: { isError: false, content: [{ type: 'text', text: 'a.ts' }] },
    next: () => Promise.resolve({ kind: 'accept' }),
  })
  assert.equal(out.content, undefined)
})

await testAsync('a read with no agent is never recorded, so it cannot be stubbed later', async () => {
  const { 'tools/post-execute': listeners } = mount()
  const listener = listeners[0]
  const exec = { name: 'read', arguments: { file_path: 'a.ts' }, agent: undefined }
  const body = { isError: false, content: [{ type: 'text', text: 'body' }] }
  const next = () => Promise.resolve({ kind: 'accept' })
  await run(listener, { exec, result: body, next })
  assert.equal((await run(listener, { exec, result: body, next })).content, undefined)
})

await testAsync('disabled configuration registers nothing', async () => {
  const { 'tools/post-execute': post, 'session/event': events } = mount({ enabled: false })
  assert.equal(post.length, 0)
  assert.equal(events.length, 0)
})

process.stdout.write(`\nunit-read-dedup: ${failures.length === 0 ? `ALL PASS (${passed})` : `${failures.length} FAILURE(S)`}\n`)
if (failures.length > 0) process.exitCode = 1
