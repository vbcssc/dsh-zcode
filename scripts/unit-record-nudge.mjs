/**
 * unit-record-nudge — pure-function gate for the repetition nudge.
 *
 * The plugin exists because a prompt rule was never triggered: 56% of the sessions
 * that repeated their own mistake never opened a record. So the things that must be
 * exactly right here are the ones that decide *when the model hears about it*, and
 * every one of them is a pure function so it can be pinned without a boot:
 *
 *   - the signature: the same failure must compare equal, and two different causes
 *     must never collide (a `Traceback` header once collapsed 33 unrelated crashes);
 *   - the threshold: the SECOND identical failure, not the first, and not the third;
 *   - the suppression: once the model has opened a record in this turn, it has done
 *     the thing being asked for and must not be nudged again;
 *   - the negatives: a tool error, a timeout, a background start and a *successful*
 *     shell must none of them produce a nudge, because none of them is a repetition
 *     of a model-level mistake.
 *
 * The negatives are the point. A nudge that fires on `unknown tool` teaches the model
 * that the plugin mistakes a broken profile for a wrong idea, and the next nudge gets
 * discounted — which is exactly how the prompt-level rule died.
 */
import assert from 'node:assert/strict'

import {
  Config,
  MAX_SEEN,
  PROJECTION_KEY,
  RECORD_PATHS,
  SHELL_TOOLS,
  SIGNATURE_LENGTH,
  STEER_SOURCE,
  apply,
  emptyState,
  exitCodeOf,
  fold,
  isTopLevel,
  name as pluginName,
  nudgeText,
  readsRecord,
  shouldNudge,
  commandOf,
  entryPointOf,
  FAILURE_TEXT,
  signatureOf,
  textOf,
  validateCap,
} from '../src/record-nudge.js'

let passed = 0
const failures = []

/**
 * Run one case and record it.
 * @param {string} title case name
 * @param {() => void} body assertions
 */
function test(title, body) {
  try {
    body()
    passed += 1
    process.stdout.write(`PASS ${title}\n`)
  } catch (error) {
    const line = `FAIL ${title} — ${error.message}`
    failures.push(line)
    process.stdout.write(`${line}\n`)
  }
}

/** A committed `tool/call` event. */
const call = (callId, toolName, args = {}, turn = 1) => ({
  type: 'tool/call',
  seq: 0,
  time: 0,
  data: { turn, step: 1, callId, name: toolName, arguments: JSON.stringify(args) },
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

/** A committed `user/message` carrying this plugin's own steer. */
const steered = (turn = 1) => ({
  type: 'user/message',
  seq: 0,
  time: 0,
  data: { turn, source: { kind: STEER_SOURCE } },
})

/** The failure-text predicate, exported for the renderer cases. */
const isFailureText = text => FAILURE_TEXT.test(text)

/** Fold a sequence from a fresh state. */
const run = (events, cwd) => events.reduce(fold, emptyState(cwd))

/** A failed shell call plus its result, as one step. */
const failedShell = (callId, text, turn = 1) => [call(callId, 'bash', { command: 'x' }, turn), result(callId, text, { turn })]

const GBK = `Traceback (most recent call last):
  File "subprocess.py", line 1615, in _readerthread
    buffer.append(fh.read())
UnicodeDecodeError: 'gbk' codec can't decode byte 0xa0 in position 2: illegal multibyte sequence
[exit code: 1]`

// ── signatures ────────────────────────────────────────────────────────────────

test('the same failure twice produces one signature', () => {
  assert.equal(signatureOf(GBK), signatureOf(GBK))
  assert.notEqual(signatureOf(GBK), '')
})

test('a traceback is keyed by its exception line, not its header', () => {
  // The audit's first version keyed on `Traceback (most recent call last):` and
  // reported 33 unrelated crashes as one repeated error.
  const other = 'Traceback (most recent call last):\n  File "x.py", line 1\nKeyError: 3\n[exit code: 1]'
  assert.notEqual(signatureOf(GBK), signatureOf(other))
  assert.match(signatureOf(GBK), /UnicodeDecodeError/)
  assert.match(signatureOf(other), /KeyError/)
})

test('volatile line/column, durations, addresses and scratch paths normalise away', () => {
  const at = codecLine => `UnicodeDecodeError: 'gbk' codec can't decode byte 0xa0 in position 2\n${codecLine}`
  const a = signatureOf(`${at('subprocess.py:1615:12')}\n[exit code: 1]`)
  const b = signatureOf(`${at('subprocess.py:999:4')}\n[exit code: 1]`)
  assert.equal(a, b, 'the same cause at a different line must compare equal')
  assert.equal(signatureOf('boom 1200ms 0xdeadbeef'), signatureOf('boom 35ms 0x1234'))
  assert.equal(
    signatureOf('cannot open /tmp/build-abc123/x.log\n[exit code: 1]'),
    signatureOf('cannot open /tmp/build-zzz999/x.log\n[exit code: 1]'),
  )
})

test('the signature is bounded, so one huge result cannot bloat the checkpoint', () => {
  const long = `${'x'.repeat(5000)}\nerror: ${'y'.repeat(5000)}`
  assert.ok(signatureOf(long).length <= SIGNATURE_LENGTH)
})

test('a result with nothing readable yields no signature', () => {
  assert.equal(signatureOf('[exit code: 1]'), '')
  assert.equal(signatureOf(''), '')
})

// ── the threshold ─────────────────────────────────────────────────────────────

test('one failure is not enough to nudge', () => {
  const state = run(failedShell('a', GBK))
  assert.equal(state.flagged, undefined)
  assert.equal(shouldNudge(state, 1), false)
})

test('the second identical failure flags, and only then', () => {
  const once = run(failedShell('a', GBK))
  const twice = run([...failedShell('a', GBK), ...failedShell('b', GBK)])
  assert.equal(twice.seen[signatureOf(GBK)], 2)
  assert.equal(twice.flagged, signatureOf(GBK))
  assert.equal(shouldNudge(once, 1), false)
  assert.equal(shouldNudge(twice, 1), true)
})

test('two DIFFERENT failures are not a repetition', () => {
  const state = run([...failedShell('a', GBK), ...failedShell('b', 'TypeError: bad\n[exit code: 1]')])
  assert.equal(state.flagged, undefined)
  assert.equal(shouldNudge(state, 1), false)
})

test('the first signature to cross the line is the one named, even if another repeats later', () => {
  const other = 'TypeError: bad\n[exit code: 1]'
  const state = run([
    ...failedShell('a', GBK), ...failedShell('b', GBK),
    ...failedShell('c', other), ...failedShell('d', other),
  ])
  assert.equal(state.flagged, signatureOf(GBK), 'a later failure must not relabel the nudged one')
  assert.match(nudgeText(state), /gbk/)
  assert.doesNotMatch(nudgeText(state), /TypeError/)
})

test('the seen table stays bounded across many distinct failures', () => {
  const events = []
  for (let i = 0; i < 200; i += 1) events.push(...failedShell(`c${i}`, `Error: distinct-${i}\n[exit code: 1]`))
  const state = run(events)
  assert.ok(state.order.length <= MAX_SEEN, `order grew to ${state.order.length}`)
})

// ── suppression and the cap ───────────────────────────────────────────────────

test('reading a record silences the nudge for the rest of the turn', () => {
  const state = run([
    ...failedShell('a', GBK), ...failedShell('b', GBK),
    call('r', 'read', { file_path: 'D:\\repo\\经验教训.md' }),
    result('r', 'the record'),
  ])
  assert.equal(state.readARecord, true)
  assert.equal(shouldNudge(state, 1), false)
})

test('reading 项目跟踪.md does NOT suppress the nudge', () => {
  // Measured false positive: every live run opened 项目跟踪.md while orienting
  // (`cat 项目跟踪.md` inside an ls-and-cat survey), which used to set the flag and
  // silence the nudge for the whole turn. 项目跟踪.md holds expiring facts; the nudge is
  // about the lessons record.
  const state = run([
    ...failedShell('a', GBK), ...failedShell('b', GBK),
    call('t', 'bash', { command: 'cat 项目跟踪.md; ls -R tests tools' }),
    result('t', '...'),
  ])
  assert.equal(state.readARecord, false)
  assert.equal(shouldNudge(state, 1), true)
})

test('a shell that greps the record also counts as reading it', () => {
  const state = run([
    ...failedShell('a', GBK), ...failedShell('b', GBK),
    call('g', 'bash', { command: 'grep -n "gbk" 经验教训.md' }),
    result('g', '12: ...'),
  ])
  assert.equal(state.readARecord, true)
  assert.equal(shouldNudge(state, 1), false)
})

test('the cap stops a second nudge in the same turn', () => {
  const state = run([...failedShell('a', GBK), ...failedShell('b', GBK), steered()])
  assert.equal(state.nudges, 1)
  assert.equal(shouldNudge(state, 1), false)
  assert.equal(shouldNudge(state, 2), true)
})

test('maxNudges 0 makes the plugin a pure observer', () => {
  const state = run([...failedShell('a', GBK), ...failedShell('b', GBK)])
  assert.equal(shouldNudge(state, 0), false)
})

test('a new turn clears the repetition, the record flag and the cap', () => {
  const state = run([
    ...failedShell('a', GBK), ...failedShell('b', GBK), steered(),
    { type: 'turn/start', data: { turn: 2 } },
  ])
  assert.equal(state.turn, 2)
  assert.equal(state.flagged, undefined)
  assert.equal(state.readARecord, false)
  assert.equal(state.nudges, 0)
  assert.equal(shouldNudge(state, 1), false)
})

// ── negatives: what must NOT nudge ────────────────────────────────────────────

test('a successful shell never counts as a failure', () => {
  const state = run([
    call('a', 'bash', { command: 'x' }), result('a', 'all green\n'),
    call('b', 'bash', { command: 'x' }), result('b', 'all green\n'),
  ])
  assert.equal(state.flagged, undefined)
  assert.equal(shouldNudge(state, 1), false)
})

test('a tool error is a refusal to run, not a repeated mistake', () => {
  // `unknown tool`, a sandbox refusal, an aborted call: the model had no move to
  // make, and a record cannot help. The audit excludes these from its headline
  // number for the same reason.
  const state = run([
    call('a', 'bash', { command: 'x' }), result('a', 'unknown tool "bash"', { isError: true }),
    call('b', 'bash', { command: 'x' }), result('b', 'unknown tool "bash"', { isError: true }),
  ])
  assert.equal(state.flagged, undefined)
  assert.equal(shouldNudge(state, 1), false)
})

test('a timeout carries no exit code and does not count', () => {
  const state = run([
    call('a', 'bash', { command: 'sleep 999' }), result('a', 'x\n[timed out after 30000ms]'),
    call('b', 'bash', { command: 'sleep 999' }), result('b', 'x\n[timed out after 30000ms]'),
  ])
  assert.equal(state.flagged, undefined)
})

test('a background start does not count', () => {
  const state = run([
    call('a', 'bash', { command: 'x' }), result('a', 'started background job bash-1\n'),
    call('b', 'bash', { command: 'x' }), result('b', 'started background job bash-2\n'),
  ])
  assert.equal(state.flagged, undefined)
})

test('a non-shell tool repeating does not count', () => {
  // A `read` that keeps failing is not a hypothesis that keeps failing.
  const state = run([
    call('a', 'read', { file_path: 'x' }), result('a', 'not found', { isError: true }),
    call('b', 'read', { file_path: 'x' }), result('b', 'not found', { isError: true }),
  ])
  assert.equal(state.flagged, undefined)
})

// The counters split into two scopes on purpose, and this pair of tests is the boundary.
// Per-turn facts (calls, commands, seen, flagged, readARecord, nudges) restart at every
// turn/start. Session facts (lifetime, readInSession, sessionNudges) do not, because a
// model that repeats across turns is repeating — and resetting the counter is what let it
// repeat forever without being told. An earlier version asserted per-turn isolation as a
// feature; a measured 6-turn diagnostic showed that isolation is exactly the hole.
test('a failure in one turn and the same failure in the next are the SAME episode', () => {
  const state = run([
    ...failedShell('a', GBK, 1),
    { type: 'turn/start', data: { turn: 2 } },
    ...failedShell('b', GBK, 2),
  ])
  assert.equal(state.turn, 2)
  // Read the key off the state rather than recomputing it: the signature depends on the
  // entry point the helper happens to pass, and a test that re-derives it can disagree with
  // the fold for a reason that has nothing to do with cross-turn behaviour.
  const counted = Object.keys(state.lifetime)
  assert.equal(counted.length, 1, 'one signature')
  assert.equal(state.lifetime[counted[0]], 2, 'the session total carries across the turn boundary')
  assert.equal(state.flagged, counted[0], 'so the second turn reaches the threshold')
  assert.equal(state.seen[counted[0]], 1, 'while the per-turn count restarts')
})

test('a nudge already delivered in an earlier turn is counted against the session cap', () => {
  const state = run([
    ...failedShell('a', GBK), ...failedShell('b', GBK), steered(),
    { type: 'turn/start', data: { turn: 2 } },
  ])
  assert.equal(state.sessionNudges, 1)
  assert.equal(state.nudges, 0, 'the per-turn cap restarts')
})

test('a record read in an earlier turn still suppresses a later nudge', () => {
  const state = run([
    { type: 'tool/call', data: { callId: 'r', name: 'read', arguments: JSON.stringify({ file_path: 'C:/p/经验教训.md' }) } },
    { type: 'turn/start', data: { turn: 2 } },
    ...failedShell('a', GBK, 1),
  ])
  assert.equal(state.readARecord, false, 'the per-turn flag restarted')
  assert.equal(state.readInSession, true, 'but the session remembers')
  assert.equal(shouldNudge(state, 1), false, 'so the model is not told to read what it already read')
})

test('a nested docs/经验教训.md is a different document', () => {
  assert.equal(readsRecord('{"file_path":"D:\\\\repo\\\\经验教训.md"}'), true)
  assert.equal(readsRecord('{"command":"cat 经验教训.md"}'), true)
  assert.equal(readsRecord('{"file_path":"D:\\\\repo\\\\docs\\\\经验教训.md"}'), false)
})

test('a subagent is not nudged', () => {
  assert.equal(isTopLevel({ session: { header: {} }, options: {} }), true)
  assert.equal(isTopLevel({ session: { header: { delegationDepth: 1 } }, options: {} }), false)
  assert.equal(isTopLevel({ session: { header: {} }, options: { subagentDepth: 2 } }), false)
})

// ── the message itself ────────────────────────────────────────────────────────

test('the nudge names the repetition, the budget and the two files', () => {
  const state = run([...failedShell('a', GBK), ...failedShell('b', GBK)])
  const text = nudgeText(state)
  assert.match(text, /twice/)
  assert.match(text, /hypothesis/)
  for (const record of RECORD_PATHS) assert.ok(text.includes(record), `must name ${record}`)
})

test('the nudge allows "nothing there" instead of promising an answer', () => {
  // On this user's real 54,121-character record, grepping for the codec, the env
  // var and the error text returns nothing. A nudge that promised an answer would
  // teach the model to distrust the next one.
  const text = nudgeText({ ...emptyState(), flagged: signatureOf(GBK), seen: { [signatureOf(GBK)]: 2 } })
  assert.match(text, /has anything/)
  assert.match(text, /different hypothesis/)
})

test('a third occurrence is described as three times, not twice', () => {
  const signature = signatureOf(GBK)
  const text = nudgeText({ ...emptyState(), flagged: signature, seen: { [signature]: 3 } })
  assert.match(text, /3 times/)
})

// ── text and exit-code readers ────────────────────────────────────────────────

test('exit codes are read the way tool-bash renders them', () => {
  assert.equal(exitCodeOf('all green\n'), 0)
  assert.equal(exitCodeOf('boom\n[exit code: 1]'), 1)
  assert.equal(exitCodeOf('[exit code: 127]'), 127)
  assert.equal(exitCodeOf('[timed out after 1000ms]'), undefined)
  assert.equal(exitCodeOf('started background job bash-1\n'), undefined)
})

test('only text blocks are read as a result body', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'ab')
  assert.equal(textOf(undefined), '')
  assert.equal(textOf('not an array'), '')
})

test('the config rejects a bad cap loudly instead of clamping', () => {
  assert.equal(validateCap(0), 0)
  assert.equal(validateCap(2), 2)
  assert.throws(() => validateCap(-1), /invalid maxNudges/)
  assert.throws(() => validateCap(1.5), /invalid maxNudges/)
  assert.throws(() => validateCap('1'), /invalid maxNudges/)
})

// ── the shapes this machine actually produces ─────────────────────────────────

test('a real web-profile failing result is read as non-zero', () => {
  // Captured from a live run: a `[stderr]` block and NO exit marker at all. The first
  // version returned 0 for this, and 0 is the value that means "verified" — so the
  // verification guard never fired on this machine.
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
})

test('a piped failing run with no marker at all is still a failure', () => {
  // The shape that made three live runs read as green. The model writes
  // `python run_tests.py 2>&1 | tail -60`, so stderr is folded into stdout: there is no
  // `[stderr]` label, no `exit=N`, and no `[exit code: N]` — only the traceback survives.
  const piped = [
    'total 110',
    '---',
    'Traceback (most recent call last):',
    '  File "<string>", line 1, in <module>',
    '    import tests.test_report as t',
    'AssertionError: Traceback (most recent call last):',
    '',
  ].join(String.fromCharCode(10))
  assert.equal(exitCodeOf(piped), 1)
  assert.equal(isFailureText(piped), true)
})

test('a passing suite summary is not mistaken for a failure', () => {
  // The other direction has to stay exact: a wrong nudge on success teaches the model to
  // discount the next one.
  for (const green of ['TESTS OK', '38 passed in 1.2s', 'all green', '', 'no errors found'])
    assert.equal(exitCodeOf(green), 0, `must not read ${JSON.stringify(green)} as a failure`)
})

test('a bare exception line counts as a failure even without a traceback header', () => {
  assert.equal(exitCodeOf(`UnicodeEncodeError: 'gbk' codec can't encode character` + '\n'), 1)
  assert.equal(exitCodeOf('npm ERR! missing script: "test"' + '\n'), 0, 'an npm typo is not a test failure')
})

test('a git-bash style result is read from its exit line', () => {
  assert.equal(exitCodeOf(['--- stdout ---', 'ok', '--- stderr ---', 'boom', 'exit=1', ''].join('\n')), 1)
  assert.equal(exitCodeOf(['--- stdout ---', 'ok', '--- stderr ---', 'exit=0', ''].join('\n')), 0)
})

test('the failing entry point leads the signature, so a changed exception still repeats', () => {
  // The measured episode: attempt one `AttributeError: NoneType`, attempt two
  // `UnicodeEncodeError: gbk`, both from `run_tests.py`. Text-only signatures called these
  // two different failures, which is why the plugin stayed silent on the real run.
  const first = signatureOf([
    'Traceback (most recent call last):',
    '  File "r.py", line 12',
    "AttributeError: 'NoneType' object has no attribute 'strip'",
    '[stderr]',
  ].join('\n'), 'python run_tests.py; echo rc=$?')
  const second = signatureOf([
    'Traceback (most recent call last):',
    '  File "r.py", line 18',
    "UnicodeEncodeError: 'gbk' codec can't encode",
    '[stderr]',
  ].join('\n'), 'python tools/report.py; echo rc=$?; python run_tests.py')
  assert.equal(first, second)
  assert.equal(first, 'run_tests.py')
})

test('a chained command still yields the entry point that failed', () => {
  assert.equal(entryPointOf('python run_tests.py; echo "rc=$?"; cat tests/test_report.py'), 'run_tests.py')
  assert.equal(entryPointOf('cd /tmp/x && python ./deep/run_tests.py'), 'run_tests.py')
  assert.equal(entryPointOf('cargo test --all'), 'cargo test')
  assert.equal(entryPointOf('python -m pytest -q'), 'pytest')
  assert.equal(entryPointOf('pytest -q'), 'pytest')
  assert.equal(entryPointOf('echo hi'), '')
})

test('two DIFFERENT entry points are still two different failures', () => {
  const failure = ['boom', '[stderr]', ''].join('\n')
  assert.notEqual(signatureOf(failure, 'python run_tests.py'), signatureOf(failure, 'python run_lint.py'))
})

test('with no recognisable entry point the exception text is the identity', () => {
  const a = signatureOf(['Traceback (most recent call last):', 'KeyError: 1', '[stderr]', ''].join('\n'), 'some-script.sh')
  const b = signatureOf(['Traceback (most recent call last):', 'TypeError: 2', '[stderr]', ''].join('\n'), 'some-script.sh')
  assert.notEqual(a, b)
})

test('commandOf reads the command out of raw arguments and tolerates junk', () => {
  assert.equal(commandOf(JSON.stringify({ command: 'python run_tests.py' })), 'python run_tests.py')
  assert.equal(commandOf('not json'), '')
  assert.equal(commandOf(JSON.stringify({ file_path: 'x' })), '')
  assert.equal(commandOf(undefined), '')
})

// ── wiring ────────────────────────────────────────────────────────────────────

/** A context stand-in: `apply` needs only projections, `on`, `get` and `logger`. */
const fakeCtx = (state, agents) => {
  const listeners = {}
  const registered = []
  return {
    registered,
    sessionProjections: {
      register: definition => { registered.push(definition); return () => {} },
      stateOf: () => state,
    },
    on: (event, listener) => { listeners[event] = listener },
    get: service => (service === 'agents' ? { list: () => agents } : undefined),
    logger: { info: () => {}, warn: () => {} },
    listenerCount: event => (listeners[event] === undefined ? 0 : 1),
    fire: (event, ...payload) => listeners[event]?.(...payload),
  }
}

/** A throwaway agent whose only meaningful parts are the header and the steer sink. */
const fakeAgent = (depth = 0) => ({
  session: { header: { delegationDepth: depth } },
  options: {},
  steered: [],
  steer(message) { this.steered.push(message) },
})

test('the plugin registers its projection under the documented key', () => {
  const ctx = fakeCtx(emptyState(), [])
  apply(ctx, { enabled: true, maxNudges: 1 })
  assert.equal(ctx.registered.length, 1)
  assert.equal(ctx.registered[0].key, PROJECTION_KEY)
  assert.equal(ctx.registered[0].stateVersion, 2)
})

test('the listener nudges on the second identical failure, at the step boundary', async () => {
  const agent = fakeAgent()
  const state = run([...failedShell('a', GBK), ...failedShell('b', GBK)])
  const ctx = fakeCtx(state, [agent])
  apply(ctx, { enabled: true, maxNudges: 1 })
  // The waterfall hands back `{ kind: 'enter', messages }`; the nudge must be in that
  // array, because that is literally what the next model request is built from.
  const decision = await ctx.fire('agent/pre-step', { agent, turn: 1, step: 3 }, () =>
    Promise.resolve({ kind: 'enter', messages: [{ id: 'context' }] }))
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2, "the step's own messages must be preserved")
  assert.equal(decision.messages[0].id, 'context')
  assert.equal(decision.messages[1].source.kind, STEER_SOURCE)
})

test('the listener appends nothing on the first failure', async () => {
  const agent = fakeAgent()
  const ctx = fakeCtx(run(failedShell('a', GBK)), [agent])
  apply(ctx, { enabled: true, maxNudges: 1 })
  const decision = await ctx.fire('agent/pre-step', { agent, turn: 1, step: 2 }, () =>
    Promise.resolve({ kind: 'enter', messages: [] }))
  assert.equal(decision.messages.length, 0)
})

test('the listener stays silent for a subagent', async () => {
  const child = fakeAgent(1)
  const state = run([...failedShell('a', GBK), ...failedShell('b', GBK)])
  const ctx = fakeCtx(state, [child])
  apply(ctx, { enabled: true, maxNudges: 1 })
  const decision = await ctx.fire('agent/pre-step', { agent: child, turn: 1, step: 3 }, () =>
    Promise.resolve({ kind: 'enter', messages: [] }))
  assert.equal(decision.messages.length, 0, 'a subagent has no user to answer to')
})

test('a rejected step is passed through untouched', async () => {
  // `agent/pre-step` may also resolve `{ kind: 'reject' }`; the nudge must not turn a
  // rejection into an entry or manufacture messages for it.
  const agent = fakeAgent()
  const state = run([...failedShell('a', GBK), ...failedShell('b', GBK)])
  const ctx = fakeCtx(state, [agent])
  apply(ctx, { enabled: true, maxNudges: 1 })
  const decision = await ctx.fire('agent/pre-step', { agent, turn: 1, step: 3 }, () =>
    Promise.resolve({ kind: 'reject', reason: 'stop' }))
  assert.equal(decision.kind, 'reject')
  assert.equal(decision.messages, undefined)
})

test('the listener falls through when there is no state at all', async () => {
  const agent = fakeAgent()
  const ctx = fakeCtx(undefined, [agent])
  apply(ctx, { enabled: true, maxNudges: 1 })
  const decision = await ctx.fire('agent/pre-step', { agent, turn: 1, step: 2 }, () =>
    Promise.resolve({ kind: 'enter', messages: [] }))
  assert.equal(decision.messages.length, 0)
})

test('enabled false registers nothing and never wraps the waterfall', async () => {
  const ctx = fakeCtx(emptyState(), [])
  apply(ctx, { enabled: false, maxNudges: 1 })
  assert.equal(ctx.registered.length, 0)
  assert.equal(ctx.listenerCount('agent/pre-step'), 0)
})

test('the default config is enabled with a cap of one', () => {
  const resolved = Config({})
  assert.equal(resolved.enabled, true)
  assert.equal(resolved.maxNudges, 1)
})

test('the shipped shell-tool set matches the guard family', () => {
  assert.deepEqual([...SHELL_TOOLS].sort(), ['bash', 'pwsh'])
})

test('the plugin declares its own name distinctly from the guard', () => {
  assert.equal(pluginName, 'zcode-record-nudge')
  assert.notEqual(STEER_SOURCE, 'zcode-verification-guard')
})

process.stdout.write(`\nunit-record-nudge: ${failures.length === 0 ? `ALL PASS (${passed})` : `${failures.length} FAILURE(S)`}\n`)
if (failures.length > 0) process.exitCode = 1
