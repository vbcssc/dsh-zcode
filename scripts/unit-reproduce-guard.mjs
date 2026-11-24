#!/usr/bin/env node
/**
 * unit-reproduce-guard.mjs — the fold and the verdict, without a boot.
 *
 * The runtime half of the reproduction rule: a turn that edits source without
 * ever having watched a command fail is steered back. What this file proves is
 * that the fold reads the real event shapes and that the verdict fires on exactly
 * the cases it should — including the ones it must NOT fire on, because a guard
 * that cries wolf on every rename gets switched off and then enforces nothing.
 *
 * Structure follows unit-guard.mjs: build committed events, fold them, assert.
 */

import assert from 'node:assert/strict'

import {
  emptyState,
  fold,
  isSourcePath,
  shouldSteer,
  steerText,
  validateCap,
} from '../src/reproduce-guard.js'

let passed = 0
const failures = []

function test(label, body) {
  try {
    body()
    passed += 1
    process.stdout.write('PASS ' + label + '\n')
  } catch (error) {
    const line = 'FAIL ' + label + ' - ' + error.message
    failures.push(line)
    process.stdout.write(line + '\n')
  }
}

const CWD = 'D:/repo'

/**
 * One `tool/call` event.
 *
 * `arguments` is the JSON STRING the runtime records, not an object: `filePathOf`
 * parses it, and a turn recorded with an object would silently look like a call
 * with no path at all.
 */
function call(callId, name, args = {}) {
  return { type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } }
}

/**
 * One `tool/result` event.
 * @param callId the call this answers
 * @param content the rendered text blocks
 * @param isError whether the tool itself errored
 */
function result(callId, content, isError = false) {
  return {
    type: 'tool/result',
    data: { message: { source: { callId }, isError, content: [{ type: 'text', text: content }] } },
  }
}

/** Fold a list of events from a fresh turn 1. */
function run(events, cwd = CWD) {
  return events.reduce(fold, { ...emptyState(cwd), turn: 1 })
}

const edited = (path) => call('c1', 'edit', { file_path: path })
const editedOk = (callId = 'c1') => result(callId, 'ok')
const FAILING_TEST = result('s1', 'FAILED tests/test_a.py::test_one\n[exit code: 1]')
const PASSING_TEST = result('s1', 'ok, 12 passed\n[exit code: 0]')

test('a source edit with no failing command is steered', () => {
  const state = run([edited('src/a.js'), editedOk()])
  assert.equal(state.sawFailure, false)
  assert.deepEqual(state.editedSource, ['src/a.js'])
  assert.equal(shouldSteer(state, 1), true)
})

test('a failing command before the edit clears the verdict', () => {
  const state = run([
    call('s1', 'bash', { command: 'npm test' }), FAILING_TEST,
    edited('src/a.js'), editedOk(),
  ])
  assert.equal(state.sawFailure, true)
  assert.deepEqual(state.editedSource, [])
  assert.equal(shouldSteer(state, 1), false)
})

test('a failing command AFTER the edit still passes — that is the fix being tested', () => {
  const state = run([
    edited('src/a.js'), editedOk(),
    call('s1', 'bash', { command: 'npm test' }), FAILING_TEST,
  ])
  assert.equal(shouldSteer(state, 1), false)
})

test('a passing command before the edit does not count as a reproduction', () => {
  // A clean baseline is not "I watched it fail"; it is the case the guard exists for.
  const state = run([
    call('s1', 'bash', { command: 'npm test' }), PASSING_TEST,
    edited('src/a.js'), editedOk(),
  ])
  assert.equal(state.sawFailure, false)
  assert.equal(shouldSteer(state, 1), true)
})

test('a doc edit is not a source edit and is not steered', () => {
  const state = run([edited('README.md'), editedOk()])
  assert.deepEqual(state.editedSource, [])
  assert.equal(shouldSteer(state, 1), false)
})

test('the scratchpad is never a source edit', () => {
  const state = run([edited('.dsh/notes/2026-11-24-2300-topic.md'), editedOk()])
  assert.equal(shouldSteer(state, 1), false)
})

test('a failed edit changed nothing, so it does not count', () => {
  const state = run([edited('src/a.js'), result('c1', 'FS_NOT_OBSERVED', true)])
  assert.deepEqual(state.editedSource, [])
  assert.equal(shouldSteer(state, 1), false)
})

test('the cap stops a second forced continuation in the same turn', () => {
  let state = run([edited('src/a.js'), editedOk()])
  assert.equal(shouldSteer(state, 1), true)
  state = fold(state, { type: 'user/message', data: { source: { kind: 'zcode-reproduce-guard' } } })
  assert.equal(state.continuations, 1)
  assert.equal(shouldSteer(state, 1), false)
})

test('a new turn resets the facts', () => {
  const first = run([edited('src/a.js'), editedOk()])
  const second = fold(first, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(second.turn, 2)
  assert.equal(second.sawFailure, false)
  assert.deepEqual(second.editedSource, [])
  assert.equal(shouldSteer(second, 1), false)
})

test('source detection covers the languages this repo and its users write', () => {
  for (const path of ['a.js', 'b.mjs', 'c.ts', 'd.py', 'e.rs', 'E:/x/f.c', 'g.cpp', 'h.sh']) {
    assert.equal(isSourcePath(path), true, path + ' should be source')
  }
  for (const path of ['README.md', 'package.json', 'a.lock', 'b.txt', undefined, '']) {
    assert.equal(isSourcePath(path), false, String(path) + ' should not be source')
  }
})

test('the message names the file and allows the honest escape', () => {
  const state = run([edited('src/a.js'), editedOk()])
  const text = steerText(state)
  assert.ok(text.includes('src/a.js'), 'names the edited file')
  assert.ok(/no command in it ever exited non-zero/.test(text), 'states the fact')
  assert.ok(/rename/i.test(text) && /say which/i.test(text), 'allows the non-fix answer')
})

test('validateCap rejects a value that would silently disable the guard', () => {
  assert.equal(validateCap(0), 0)
  assert.equal(validateCap(2), 2)
  for (const bad of [-1, 1.5, '1', undefined, null, Number.NaN]) {
    assert.throws(() => validateCap(bad), /non-negative integer/, 'accepted ' + String(bad))
  }
})

process.stdout.write('\n' + passed + ' passed, ' + failures.length + ' failed\n')
if (failures.length > 0) process.exitCode = 1
