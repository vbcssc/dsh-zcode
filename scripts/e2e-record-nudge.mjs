#!/usr/bin/env node
/**
 * e2e-record-nudge.mjs — the negative control for `src/record-nudge.js`.
 *
 * `unit-record-nudge.mjs` proves the fold and the decision function in isolation.
 * This script proves the whole thing inside a REAL agent loop: a real Cordis
 * `Context`, the real `AgentLoop` / `ToolRuntime` / `SessionProjectionRegistry`,
 * and a scripted LLM adapter. Only the model's output is scripted; nothing about
 * the turn machinery is simulated.
 *
 * What has to be true for the plugin to have any chance of changing behaviour —
 * and what a unit test cannot show, because it is the wiring that decides it:
 *
 *   1. the nudge is delivered in the SAME turn, on the step after the repeated
 *      failure, and the model's next request actually contains the text. A steer
 *      that only lands at the turn boundary would be useless for the case that
 *      motivated all of this: three of the four measured runs finished the entire
 *      episode inside one turn, so a boundary check would fire after the model had
 *      already solved or abandoned the problem.
 *   2. exactly one nudge per turn, no matter how many more times it fails.
 *   3. once the model opens a record, no nudge — the plugin must not keep asking
 *      for the thing that just happened.
 *   4. two DIFFERENT failures produce no nudge at all. This is the negative
 *      control that stops the plugin from becoming noise: a model exploring a
 *      codebase fails many different commands, and none of that is a repetition.
 *   5. a successful run of the same command is not a failure, so no nudge.
 */

import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ToolCallId, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'

import { contentTool } from './lib/content-tool.mjs'
import * as Nudge from '../src/record-nudge.js'

/** A text-only scripted model response. */
function textResponse(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, char => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** A scripted response that calls one tool. */
function toolCallResponse(callId, toolName, args) {
  const json = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: ToolCallId(callId), name: toolName, argumentsDelta: json.slice(0, 5) },
    { type: 'tool-call-delta', index: 0, id: ToolCallId(callId), name: toolName, argumentsDelta: json.slice(5) },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: ToolCallId(callId), name: toolName, arguments: json },
    },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/** Scripted adapter: one entry per model call, recording every request. */
class MockAdapter extends LlmAdapter {
  constructor(script) {
    super()
    this.script = script
    this.requests = []
  }

  resolveModel(provider, model) {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async *stream(options) {
    this.requests.push(options)
    const next = this.script.shift()
    if (next === undefined) throw new Error('script exhausted')
    for (const chunk of next) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

/** Boot the real loop with the nudge mounted. */
async function harness(adapter, config = { enabled: true, maxNudges: 1 }) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(ToolRuntime)
  // 0.2.2 took execution out of the tools row: the composition must mount an
  // executor, or every call settles as ToolExecutorUnavailableError.
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  await ctx.plugin({
    name: Nudge.name,
    inject: Nudge.inject,
    apply: (inner, cfg) => Nudge.apply(inner, cfg),
  }, config)
  return ctx
}

/** Fire one user prompt. */
async function send(agent, text) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

/** Wait until the agent has settled and its scripted output is consumed. */
function waitForIdle(ctx, agent) {
  return new Promise(resolve => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

/**
 * Register the stand-in tools. `shellReplies` is a queue: each `bash` call shifts
 * one entry, so a scenario can make the same command fail twice with the same text
 * (the repetition under test), or fail twice with different text (the negative).
 */
function registerTools(ctx, shellReplies) {
  const runs = { bash: 0, read: 0 }
  const replies = [...shellReplies]
  ctx.tools.register(contentTool({
    name: 'bash',
    description: 'stand-in shell',
    parameters: { command: { type: 'string', required: true } },
    async execute() {
      runs.bash += 1
      const next = replies.shift() ?? { text: 'ok\n' }
      return [{ type: 'text', text: next.text }]
    },
  }))
  ctx.tools.register(contentTool({
    name: 'read',
    description: 'stand-in read',
    parameters: { file_path: { type: 'string', required: true } },
    async execute() {
      runs.read += 1
      return [{ type: 'text', text: '# 经验教训\n\n## 某条\n\n内容\n' }]
    },
  }))
  return runs
}

/** The result tool-bash would render for a failing run: marker on a SUCCESSFUL result. */
const failing = (line, code = 1) => ({ text: `${line}\n[exit code: ${code}]` })

/** The plugin's steering messages in the durable log. */
function steerMessages(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data.source.kind === Nudge.STEER_SOURCE)
}

/**
 * Every user-visible text the model was sent, flattened.
 *
 * This is the assertion that actually matters: the nudge has to reach the model,
 * not merely be committed to the session log. Reading the log alone would pass even
 * if the steer were dropped on the floor.
 */
function modelSaw(adapter) {
  return adapter.requests.map(request => JSON.stringify(request.messages ?? request)).join('\n')
}

let passed = 0
const failures = []
/** Run one scenario and record it. */
async function scenario(title, body) {
  try {
    await body()
    passed += 1
    process.stdout.write(`PASS ${title}\n`)
  } catch (error) {
    const line = `FAIL ${title} — ${error.message}`
    failures.push(line)
    process.stdout.write(`${line}\n`)
  }
}

const GBK = "UnicodeDecodeError: 'gbk' codec can't decode byte 0xa0 in position 2: illegal multibyte sequence"

// ── 1 · the behaviour the plugin exists for ───────────────────────────────────
await scenario('the same failure twice nudges the model IN THE SAME TURN, before its next step', async () => {
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c2', 'bash', { command: 'python run_tests.py' }),
    // The nudge should already have arrived by this request.
    toolCallResponse('c3', 'bash', { command: 'grep -n gbk 经验教训.md' }),
    textResponse('Found it in the record.'),
  ])
  const ctx = await harness(adapter)
  registerTools(ctx, [failing(GBK), failing(GBK), { text: '12: ...gbk...\n' }])
  const agent = await ctx.agentLoop.create(SessionId('e2e-nudge-1'), { provider: 'mock', model: 'mock' })
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'fix the failing tests')
  await idle

  const steers = steerMessages(agent)
  assert.equal(steers.length, 1, `expected exactly one nudge, got ${steers.length}`)
  const text = steers[0].data.content.map(block => block.text).join('')
  assert.match(text, /twice/)
  assert.match(text, /经验教训\.md/)

  // The decisive assertion: the model's THIRD request carries the nudge text.
  assert.ok(adapter.requests.length >= 3, `expected >=3 model calls, got ${adapter.requests.length}`)
  const third = JSON.stringify(adapter.requests[2])
  assert.ok(third.includes('经验教训.md'), 'the nudge must be in the model request that follows the repeat')
  assert.ok(third.includes('hypothesis'), 'and it must name the decision the repetition is evidence about')
})

// ── 2 · two different failures are not a repetition ──────────────────────────
await scenario('two DIFFERENT failures do not nudge — the negative control', async () => {
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c2', 'bash', { command: 'npm test' }),
    textResponse('Two different things are broken.'),
  ])
  const ctx = await harness(adapter)
  registerTools(ctx, [failing(GBK), failing('npm ERR! missing script: "test"'), { text: 'ok\n' }])
  const agent = await ctx.agentLoop.create(SessionId('e2e-nudge-2'), { provider: 'mock', model: 'mock' })
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'fix it')
  await idle
  assert.equal(steerMessages(agent).length, 0, 'distinct failures must stay silent')
})

// ── 3 · reading a record silences it ─────────────────────────────────────────
await scenario('a record opened before the repeat suppresses the nudge', async () => {
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'read', { file_path: 'D:\\repo\\经验教训.md' }),
    toolCallResponse('c2', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c3', 'bash', { command: 'python run_tests.py' }),
    textResponse('Still failing, but I already looked.'),
  ])
  const ctx = await harness(adapter)
  registerTools(ctx, [{ text: 'ok\n' }, failing(GBK), failing(GBK)])
  const agent = await ctx.agentLoop.create(SessionId('e2e-nudge-3'), { provider: 'mock', model: 'mock' })
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'fix it')
  await idle
  assert.equal(steerMessages(agent).length, 0, 'the model already did the thing being asked for')
})

// ── 4 · the cap holds ────────────────────────────────────────────────────────
await scenario('a third and fourth identical failure do not nudge again', async () => {
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c2', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c3', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c4', 'bash', { command: 'python run_tests.py' }),
    textResponse('Giving up on the existing hypothesis.'),
  ])
  const ctx = await harness(adapter)
  registerTools(ctx, [failing(GBK), failing(GBK), failing(GBK), failing(GBK), { text: 'ok\n' }])
  const agent = await ctx.agentLoop.create(SessionId('e2e-nudge-4'), { provider: 'mock', model: 'mock' })
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'fix it')
  await idle
  assert.equal(steerMessages(agent).length, 1, 'one nudge per turn, not one per repeat')
})

// ── 5 · a passing command is not a failure ───────────────────────────────────
await scenario('two successful runs of the same command do not nudge', async () => {
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c2', 'bash', { command: 'python run_tests.py' }),
    textResponse('Green.'),
  ])
  const ctx = await harness(adapter)
  registerTools(ctx, [{ text: 'TESTS OK\n' }, { text: 'TESTS OK\n' }, { text: 'ok\n' }])
  const agent = await ctx.agentLoop.create(SessionId('e2e-nudge-5'), { provider: 'mock', model: 'mock' })
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'fix it')
  await idle
  assert.equal(steerMessages(agent).length, 0, 'success is not repetition of a mistake')
})

// ── 6 · a fresh turn starts clean ────────────────────────────────────────────
await scenario('a second turn repeats the episode and may nudge again', async () => {
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c2', 'bash', { command: 'python run_tests.py' }),
    textResponse('First turn done.'),
    toolCallResponse('c3', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c4', 'bash', { command: 'python run_tests.py' }),
    // A third call is required, and its absence is what made this scenario fail while
    // the plugin was correct: the nudge is appended to the step AFTER the second
    // failure, so a turn with only two failing steps ends before the nudge can be
    // claimed. The browser-visible symptom was «1 !== 2», which reads like a cap bug
    // and is a fixture bug.
    toolCallResponse('c5', 'bash', { command: 'python run_tests.py' }),
    textResponse('Second turn done.'),
  ])
  const ctx = await harness(adapter)
  registerTools(ctx, [failing(GBK), failing(GBK), { text: 'ok\n' }, failing(GBK), failing(GBK), failing(GBK), { text: 'ok\n' }])
  const agent = await ctx.agentLoop.create(SessionId('e2e-nudge-6'), { provider: 'mock', model: 'mock' })

  const first = waitForIdle(ctx, agent)
  await send(agent, 'fix it')
  await first
  assert.equal(steerMessages(agent).length, 1)

  const second = waitForIdle(ctx, agent)
  await send(agent, 'still failing, look again')
  await second
  assert.equal(steerMessages(agent).length, 2, 'the cap is per-turn, so a new turn may nudge once more')
})

// ── 7 · disabled means nothing at all ────────────────────────────────────────
await scenario('maxNudges 0 leaves the loop untouched', async () => {
  const adapter = new MockAdapter([
    toolCallResponse('c1', 'bash', { command: 'python run_tests.py' }),
    toolCallResponse('c2', 'bash', { command: 'python run_tests.py' }),
    textResponse('Done.'),
  ])
  const ctx = await harness(adapter, { enabled: true, maxNudges: 0 })
  registerTools(ctx, [failing(GBK), failing(GBK), { text: 'ok\n' }])
  const agent = await ctx.agentLoop.create(SessionId('e2e-nudge-7'), { provider: 'mock', model: 'mock' })
  const idle = waitForIdle(ctx, agent)
  await send(agent, 'fix it')
  await idle
  assert.equal(steerMessages(agent).length, 0)
})

process.stdout.write(`\ne2e-record-nudge: ${failures.length === 0 ? `ALL PASS (${passed})` : `${failures.length} FAILURE(S)`}\n`)
if (failures.length > 0) process.exitCode = 1
