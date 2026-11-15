#!/usr/bin/env node
/**
 * unit-guard.mjs — the pure-function gate for `src/verification-guard.js`.
 *
 * Everything here is decidable without a dsh boot: the fold over committed
 * events, the exit-code reader, the subagent filter, and the steering text.
 * The live half (the row mounts, the projection registers, the check fires) is
 * `verify-mount.mjs`.
 *
 * The exit-code cases mirror the renderer's actual contract
 * (`packages/shell/tool-bash/src/render.ts`): a non-zero exit appends exactly
 * `[exit code: N]`, exit 0 appends no marker, and timeout/stop/signal/
 * background-start are different marker families that must NOT count as a
 * successful verification. Those are the negatives that make the guard worth
 * having — a guard that treats an unrun command as success is the hallucination
 * it is supposed to stop.
 */

import assert from 'node:assert/strict'

import {
  MAX_FAILURES, PROJECTION_KEY, apply, emptyState, exitCodeOf, fold, isSuccessfulShell, isTopLevel, steerText,
  validateCap,
} from '../src/verification-guard.js'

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

/** A committed `tool/call` event for one call id. */
const call = (callId, name, turn = 1) => ({
  type: 'tool/call',
  seq: 0,
  time: 0,
  data: { turn, step: 1, callId, name, arguments: '{}' },
})

/** A committed `tool/call` for a mutating tool, carrying the target `file_path`. */
const mutatingCall = (callId, name, filePath, turn = 1) => ({
  type: 'tool/call',
  seq: 0,
  time: 0,
  data: { turn, step: 1, callId, name, arguments: JSON.stringify({ file_path: filePath, old_string: 'a', new_string: 'b' }) },
})

/** A committed `tool/result` event for one call id. */
const result = (callId, text, { isError = false, turn = 1 } = {}) => ({
  type: 'tool/result',
  seq: 0,
  time: 0,
  data: {
    turn,
    step: 1,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      isError,
      content: [{ type: 'text', text }],
    },
  },
})

/**
 * Fold a sequence of events from a fresh state.
 * @param {any[]} events committed events
 * @param {string} [cwd] the session working directory the header would carry
 */
const run = (events, cwd) => events.reduce(fold, emptyState(cwd))

/** The session cwd used by the record-path cases; the shape a Windows header carries. */
const CWD = 'D:\\repo'

// ── exit-code reading ──────────────────────────────────────────────────────────
test('a zero exit carries no marker and is read as 0', () => {
  assert.equal(exitCodeOf('all green\n'), 0)
  assert.equal(isSuccessfulShell('all green\n'), true)
})
test('a non-zero exit marker is read as that number', () => {
  assert.equal(exitCodeOf('boom\n[exit code: 1]'), 1)
  assert.equal(isSuccessfulShell('boom\n[exit code: 1]'), false)
  assert.equal(isSuccessfulShell('[exit code: 127]'), false)
})
test('a timeout is not a completed verification', () => {
  assert.equal(exitCodeOf('partial\n[timed out after 5000ms]'), undefined)
  assert.equal(isSuccessfulShell('[timed out after 5000ms]'), false)
})
test('a stopped or killed call is not a completed verification', () => {
  assert.equal(exitCodeOf('[stopped: by the user]'), undefined)
  assert.equal(isSuccessfulShell('[killed by signal: SIGTERM]'), false)
})
test('a background acknowledgement is not a completed verification', () => {
  assert.equal(exitCodeOf('started background job job-1'), undefined)
  assert.equal(isSuccessfulShell('started background job job-1'), false)
})
// The two shapes below are not hypothetical: they are what this machine's profile
// actually returns, captured from a live web run on 2026-11-01. Neither carries an
// `[exit code: N]` marker, so both used to fall through to `return 0` — and 0 is the
// verdict that means "verified". A failing suite therefore passed the guard, which is
// the exact false negative the guard exists to prevent.
test('a real web-profile failing result is NOT read as verified', () => {
  const real = [
    'sensor said: rc=1',
    '---',
    'TESTS FAILED',
    '[stderr]',
    'Traceback (most recent call last):',
    '  File "x.py", line 1',
    'KeyError: 3',
    '',
  ].join('\n')
  assert.equal(exitCodeOf(real), 1)
  assert.equal(isSuccessfulShell(real), false)
})
test('a PIPED failing run with no marker is still not a verification', () => {
  // The shape that actually occurs on this machine: the model pipes through `tail`, so
  // stderr is folded into stdout and no marker of any kind survives — just the traceback.
  const piped = [
    'total 110',
    '---',
    'Traceback (most recent call last):',
    '  File "<string>", line 1, in <module>',
    'AssertionError: boom',
    '',
  ].join(String.fromCharCode(10))
  assert.equal(exitCodeOf(piped), 1)
  assert.equal(isSuccessfulShell(piped), false)
})
test('a git-bash style result is read from its exit line', () => {
  const failed = ['--- stdout ---', 'ok', '--- stderr ---', 'boom', 'exit=1', ''].join('\n')
  const passed = ['--- stdout ---', 'ok', '--- stderr ---', 'exit=0', ''].join('\n')
  assert.equal(exitCodeOf(failed), 1)
  assert.equal(isSuccessfulShell(failed), false)
  assert.equal(exitCodeOf(passed), 0)
  assert.equal(isSuccessfulShell(passed), true)
})
test('a clean run with no marker at all is still a success', () => {
  // The lenient direction has to survive the fix: most passes print nothing special.
  assert.equal(exitCodeOf('38 passed\n'), 0)
  assert.equal(isSuccessfulShell('38 passed\n'), true)
})

// ── the fold ──────────────────────────────────────────────────────────────────
test('an untouched turn is neither mutated nor verified', () => {
  const state = run([{ type: 'turn/start', data: { turn: 1 } }])
  assert.equal(state.mutated, false)
  assert.equal(state.verified, false)
})
test('a successful edit marks the turn mutating', () => {
  const state = run([call('c1', 'edit'), result('c1', 'ok')])
  assert.equal(state.mutated, true)
  assert.equal(state.verified, false)
})
test('a FAILED edit does not mark the turn mutating', () => {
  const state = run([call('c1', 'edit'), result('c1', 'cannot modify: not read', { isError: true })])
  assert.equal(state.mutated, false)
})
test('a read does not mark the turn mutating', () => {
  const state = run([call('c1', 'read'), result('c1', 'file text')])
  assert.equal(state.mutated, false)
})
test('a write to the session scratchpad does not mark the turn mutating', () => {
  const state = run([mutatingCall('c1', 'write', '.dsh/notes.md'), result('c1', 'wrote .dsh/notes.md')], CWD)
  assert.equal(state.mutated, false)
})
test('an edit to the scratchpad matches by relative path, absolute path, and backslashes', () => {
  const rel = run([mutatingCall('c1', 'edit', '.dsh/notes.md'), result('c1', 'ok')], CWD)
  assert.equal(rel.mutated, false)
  const abs = run([mutatingCall('c2', 'edit', 'D:\\repo\\.dsh\\notes.md'), result('c2', 'ok')], CWD)
  assert.equal(abs.mutated, false)
  const fwd = run([mutatingCall('c3', 'edit', 'D:/repo/.dsh/notes.md'), result('c3', 'ok')], CWD)
  assert.equal(fwd.mutated, false)
})
test('a scratchpad nested under the cwd is not the session scratchpad', () => {
  // `.dsh/notes.md` is the project-root file and nothing else. A copy under `src/` is a
  // different file, so writing it is a change to the tree.
  const state = run([mutatingCall('c1', 'edit', 'src/.dsh/notes.md'), result('c1', 'ok')], CWD)
  assert.equal(state.mutated, true)
})
test('a scratchpad file inside .dsh/notes/ does not mark the turn mutating', () => {
  // Concurrent sessions share the directory, so the persona names a file per topic rather
  // than one fixed path. The exemption follows the directory, not one filename.
  for (const path of [
    '.dsh/notes/2026-11-11-1716-team-tool-scoping.md',
    'D:\\repo\\.dsh\\notes\\2026-11-11-1716-team-tool-scoping.md',
    'D:/repo/.dsh/notes/2026-11-11-1716-team-tool-scoping.md',
  ]) {
    const state = run([mutatingCall('c1', 'write', path), result('c1', 'ok')], CWD)
    assert.equal(state.mutated, false, `${path} must be exempt`)
  }
})
test('a path that only resembles the notes directory is not exempt', () => {
  for (const path of ['.dsh/notes-archive/x.md', '.dsh/notesx/a.md', 'src/.dsh/notes/a.md', 'D:\\repo\\src\\.dsh\\notes\\a.md']) {
    const state = run([mutatingCall('c1', 'write', path), result('c1', 'ok')], CWD)
    assert.equal(state.mutated, true, `${path} must NOT be exempt`)
  }
})

test('the project-root records are exempt, relative or absolute, with either separator', () => {
  for (const path of [
    '经验教训.md', '项目跟踪.md',
    'D:\\repo\\经验教训.md', 'D:/repo/项目跟踪.md',
    'D:\\repo\\\\经验教训.md',
  ]) {
    const state = run([mutatingCall('c1', 'write', path), result('c1', 'ok')], CWD)
    assert.equal(state.mutated, false, `${path} must be exempt`)
  }
})
test('a record below the project root is not exempt', () => {
  // The persona writes all three files at the project root. A same-named document in a
  // subdirectory is a different file, and exempting it by suffix would silently drop the
  // verification demand for a real edit under `docs/`.
  for (const path of ['docs/经验教训.md', 'sub/项目跟踪.md', 'D:\\repo\\docs\\经验教训.md']) {
    const state = run([mutatingCall('c1', 'edit', path), result('c1', 'ok')], CWD)
    assert.equal(state.mutated, true, `${path} must NOT be exempt`)
  }
})
test('a record outside the session cwd is not exempt', () => {
  // Same filename, different project: `../other/经验教训.md` resolves above the cwd and
  // is not this session's record. The comparison is against the root, not the basename.
  for (const path of ['../other/经验教训.md', 'D:\\elsewhere\\经验教训.md']) {
    const state = run([mutatingCall('c1', 'edit', path), result('c1', 'ok')], CWD)
    assert.equal(state.mutated, true, `${path} must NOT be exempt`)
  }
})
test('a write to any other file still marks the turn mutating', () => {
  const state = run([mutatingCall('c1', 'write', '.dsh/other.md'), result('c1', 'ok')], CWD)
  assert.equal(state.mutated, true)
  const near = run([mutatingCall('c2', 'write', 'notes.md'), result('c2', 'ok')], CWD)
  assert.equal(near.mutated, true)
})
test('a similarly named file is not mistaken for a record', () => {
  // Each of these is one edit away from an exempt path. The exemption is what decides
  // whether the turn must run a shell command, so a loose match silently drops the check
  // for real code edits. The match is on the exact path, not a prefix or a substring.
  for (const path of ['经验教训.md.bak', '旧经验教训.md', 'x项目跟踪.md', '.dsh/notes.markdown', '.dsh/notes.md.bak']) {
    const state = run([mutatingCall('c1', 'edit', path), result('c1', 'ok')], CWD)
    assert.equal(state.mutated, true, `${path} must NOT be exempt`)
  }
})
test('the case of an absolute path does not change the exemption', () => {
  // Windows filesystems are case-insensitive, so `D:\Repo\经验教训.md` names the same
  // file as the cwd spelling. Failing this direction would steer a record write.
  const state = run([mutatingCall('c1', 'edit', 'd:\\REPO\\经验教训.md'), result('c1', 'ok')], CWD)
  assert.equal(state.mutated, false)
})
test('with no cwd in the state, only the relative form is exempt', () => {
  // A session opened without a working directory cannot resolve an absolute path back to
  // itself, so it must not claim the exemption on a path it cannot place. Erring toward
  // "count it as a change" keeps the guard's demand instead of silently dropping it.
  const relative = run([mutatingCall('c1', 'edit', '经验教训.md'), result('c1', 'ok')])
  assert.equal(relative.mutated, false)
  const absolute = run([mutatingCall('c2', 'edit', 'D:\\repo\\经验教训.md'), result('c2', 'ok')])
  assert.equal(absolute.mutated, true)
})
test('the cwd survives a turn boundary, so later turns still resolve records', () => {
  const state = run([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 2 } },
    mutatingCall('c1', 'write', '经验教训.md', 2),
    result('c1', 'ok', { turn: 2 }),
  ], CWD)
  assert.equal(state.mutated, false)
})
test('a failed notes write does not mark the turn mutating either', () => {
  const state = run([mutatingCall('c1', 'write', '.dsh/notes.md'), result('c1', 'boom', { isError: true })], CWD)
  assert.equal(state.mutated, false)
})
test('a successful shell call verifies the turn', () => {
  const state = run([call('c1', 'edit'), result('c1', 'ok'), call('c2', 'bash'), result('c2', 'ok\n')])
  assert.equal(state.verified, true)
})
test('a failing shell call does not verify, and is recorded', () => {
  const state = run([call('c1', 'edit'), result('c1', 'ok'), call('c2', 'bash'), result('c2', 'FAIL\n[exit code: 1]')])
  assert.equal(state.verified, false)
  assert.deepEqual(state.failures, ['bash'])
})
test('an isError shell result does not verify even with clean text', () => {
  const state = run([call('c1', 'bash'), result('c1', 'looks fine', { isError: true })])
  assert.equal(state.verified, false)
  assert.deepEqual(state.failures, ['bash'])
})
test('the failure list is bounded', () => {
  const events = []
  for (let index = 0; index < MAX_FAILURES + 2; index += 1) {
    events.push(call(`c${index}`, 'bash'), result(`c${index}`, '[exit code: 1]'))
  }
  const state = run(events)
  assert.equal(state.failures.length, MAX_FAILURES)
})
test('a result with no matching call is ignored rather than guessed', () => {
  const state = run([result('orphan', 'ok')])
  assert.equal(state.mutated, false)
  assert.equal(state.verified, false)
})
test('the call map drops each id once its result arrives', () => {
  const state = run([call('c1', 'bash'), result('c1', 'ok')])
  assert.deepEqual(state.calls, {})
})
test('a new turn resets the facts', () => {
  const state = run([
    { type: 'turn/start', data: { turn: 1 } },
    call('c1', 'edit'), result('c1', 'ok'),
    { type: 'turn/start', data: { turn: 2 } },
  ])
  assert.equal(state.mutated, false)
  assert.equal(state.verified, false)
  assert.equal(state.failures.length, 0)
  assert.equal(state.continuations, 0)
})
test('a repeated turn/start for the same turn is a no-op reference', () => {
  const first = run([{ type: 'turn/start', data: { turn: 1 } }, call('c1', 'edit'), result('c1', 'ok')])
  const second = fold(first, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(second, first)
})
test('uninteresting events preserve the state reference', () => {
  const state = emptyState()
  assert.equal(fold(state, { type: 'assistant/message', data: {} }), state)
})
test('the guard counts its own steering messages as forced continuations', () => {
  const state = run([{
    type: 'user/message',
    data: { source: { kind: 'zcode-verification-guard', form: 'notice', summary: 'verification missing' } },
  }])
  assert.equal(state.continuations, 1)
})
test('a user prompt is not counted as a forced continuation', () => {
  const state = run([{ type: 'user/message', data: { source: { kind: 'user' } } }])
  assert.equal(state.continuations, 0)
})

// ── the subagent filter ──────────────────────────────────────────────────────
test('a top-level agent is enforced', () => {
  assert.equal(isTopLevel({ session: { header: {} }, options: {} }), true)
  assert.equal(isTopLevel({ session: { header: { delegationDepth: 0 } }, options: {} }), true)
})
test('a persisted child depth is not enforced', () => {
  assert.equal(isTopLevel({ session: { header: { delegationDepth: 1 } }, options: {} }), false)
})
test('a runtime-only child depth is not enforced either', () => {
  assert.equal(isTopLevel({ session: { header: {} }, options: { subagentDepth: 1 } }), false)
})
test('the deeper of header and runtime wins, as in the subagent package', () => {
  assert.equal(isTopLevel({ session: { header: { delegationDepth: 2 } }, options: { subagentDepth: 1 } }), false)
})

// ── config and text ──────────────────────────────────────────────────────────
test('a valid cap is accepted and an invalid one throws', () => {
  assert.equal(validateCap(0), 0)
  assert.equal(validateCap(3), 3)
  assert.throws(() => validateCap(-1), /invalid maxContinuations/)
  assert.throws(() => validateCap(1.5), /invalid maxContinuations/)
})
test('the steering text names what ran and what is missing', () => {
  const noShell = steerText({ ...emptyState(), mutated: true })
  assert.match(noShell, /No shell command ran at all/)
  const failed = steerText({ ...emptyState(), mutated: true, failures: ['bash'] })
  assert.match(failed, /exited non-zero \(bash\)/)
  assert.match(failed, /exit code/)
})
test('the projection key is the documented host-only key', () => {
  assert.equal(PROJECTION_KEY, 'zcodeVerification')
})

// ── the wiring: what the plugin does at a real stopping boundary ─────────────
//
// `apply` needs only three things from its context: `sessionProjections`,
// `on`, and `logger`. A hand-built stand-in can therefore drive the whole
// decision path without a boot, which is the point — the negatives below are
// the behaviour the plugin exists for, and they must fail loudly if the
// wiring changes.
const fakeCtx = (state) => {
  const listeners = {}
  const registered = []
  return {
    registered,
    sessionProjections: {
      register: definition => { registered.push(definition); return () => {} },
      stateOf: () => state,
    },
    on: (event, listener) => { listeners[event] = listener },
    logger: { info: () => {}, warn: () => {} },
    fire: (event, payload) => listeners[event]?.(payload),
  }
}

/** A throwaway agent whose only meaningful parts are the header and the steer sink. */
const fakeAgent = (depth = 0) => ({
  session: { header: { delegationDepth: depth } },
  options: {},
  steered: [],
  steer(message) { this.steered.push(message) },
})

test('the guard registers its projection under the documented key', () => {
  const ctx = fakeCtx(emptyState())
  apply(ctx, { enabled: true, maxContinuations: 1 })
  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].key, PROJECTION_KEY)
  assert.equal(ctx.registered[0].stateVersion, 3)
})

// Bumping `stateVersion` is how the schema change ships, but every existing session
// already has a checkpoint row at the old version on disk (446 of them on this machine
// when the guard went 2 → 3). `restore` throws for an unusable row when `baseSeq > 0`,
// so the only safe path is that the caller is told to start from seq 0. That is what
// `restoreFloor` computes, and it is decided by the registry, not by the guard's code —
// so the assertion has to run against a real registry. A guard that throws here would
// make every previously-opened session fail to resume.
test('an older checkpoint row still opens: the reader is sent back to seq 0 and refolds', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
  const { z: zod } = await import('zod')
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin({
    name: 'unit-guard-projection',
    inject: ['sessionProjections'],
    apply(c) {
      c.sessionProjections.register({
        key: PROJECTION_KEY,
        stateVersion: 3,
        stateSchema: zod.object({
          turn: zod.number(), mutated: zod.boolean(), verified: zod.boolean(),
          failures: zod.array(zod.string()), continuations: zod.number(),
          calls: zod.record(zod.string(), zod.string()), paths: zod.record(zod.string(), zod.string()),
          cwd: zod.string().optional(),
        }),
        init: header => emptyState(header?.cwd),
        apply: fold,
      })
    },
  })
  const registry = ctx.sessionProjections
  // A row written by the previous version (2 has no `cwd`), and a real cwd in the header.
  const checkpoint = { [PROJECTION_KEY]: { ver: 2, seq: 275, val: {
    turn: 5, mutated: true, verified: false, failures: [], continuations: 0, calls: {}, paths: {},
  } } }
  const floor = Number(registry.restoreFloor(checkpoint))
  assert.equal(floor, 0, 'a version-mismatched row must send the reader all the way back')
  // A contiguous log from seq 0, as a caller that obeyed the floor would supply.
  const events = Array.from({ length: 277 }, (_, i) => (i === 276
    ? { seq: i, type: 'turn/start', data: { turn: 6 } }
    : { seq: i, type: 'user/message', data: { source: { kind: 'user' } } }))
  const header = { version: 4, id: 'resume', createdAt: 1, cwd: 'D:\\repo', isSeeded: false }
  const restored = registry.restore(checkpoint, events, 0, header, 0)
  assert.equal(restored.snapshot.asOfSeq, 276)
  // Refolded from init with the header's cwd, not from the stale row: turn 6 is open
  // and nothing from turn 5 leaked into it.
  const row = restored.checkpoint[PROJECTION_KEY]
  assert.equal(row.ver, 3, 'the row is rewritten at the new version')
  assert.equal(row.val.turn, 6)
  assert.equal(row.val.mutated, false, 'the stale turn-5 mutation did not survive')
  assert.equal(row.val.cwd, 'D:\\repo', 'the refold picked up the cwd from the header')
})

test('disabled config registers nothing and listens to nothing', () => {
  const ctx = fakeCtx(emptyState())
  apply(ctx, { enabled: false, maxContinuations: 1 })
  assert.equal(ctx.registered.length, 0)
  assert.equal(ctx.fire('agent/turn-stopping', { agent: fakeAgent(), turn: 1 }), undefined)
})

test('an unverified editing turn is steered back', () => {
  const state = { ...emptyState(), turn: 1, mutated: true }
  const ctx = fakeCtx(state)
  apply(ctx, { enabled: true, maxContinuations: 1 })
  const agent = fakeAgent()
  ctx.fire('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.steered.length, 1)
  assert.match(agent.steered[0].content[0].text, /no completed verification step/i)
  assert.equal(agent.steered[0].source.kind, 'zcode-verification-guard')
})

test('a verified turn is left alone', () => {
  const state = { ...emptyState(), turn: 1, mutated: true, verified: true }
  const ctx = fakeCtx(state)
  apply(ctx, { enabled: true, maxContinuations: 1 })
  const agent = fakeAgent()
  ctx.fire('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.steered.length, 0)
})

test('a read-only turn is left alone', () => {
  const state = { ...emptyState(), turn: 1, mutated: false }
  const ctx = fakeCtx(state)
  apply(ctx, { enabled: true, maxContinuations: 1 })
  const agent = fakeAgent()
  ctx.fire('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.steered.length, 0)
})

test('a subagent turn is left alone even when unverified', () => {
  const state = { ...emptyState(), turn: 1, mutated: true }
  const ctx = fakeCtx(state)
  apply(ctx, { enabled: true, maxContinuations: 1 })
  const agent = fakeAgent(1)
  ctx.fire('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.steered.length, 0)
})

test('the cap stops the second forced continuation', () => {
  const state = { ...emptyState(), turn: 1, mutated: true, continuations: 1 }
  const ctx = fakeCtx(state)
  apply(ctx, { enabled: true, maxContinuations: 1 })
  const agent = fakeAgent()
  ctx.fire('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.steered.length, 0)
})

test('maxContinuations 0 makes the guard a pure observer', () => {
  const state = { ...emptyState(), turn: 1, mutated: true }
  const ctx = fakeCtx(state)
  apply(ctx, { enabled: true, maxContinuations: 0 })
  const agent = fakeAgent()
  ctx.fire('agent/turn-stopping', { agent, turn: 1 })
  assert.equal(agent.steered.length, 0)
})

process.stdout.write(`\nunit-guard: ${failures.length === 0 ? `ALL PASS (${passed})` : `${failures.length} FAILURE(S)`}\n`)
if (failures.length > 0) process.exitCode = 1
