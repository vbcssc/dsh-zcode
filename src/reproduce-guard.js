/**
 * zcode-reproduce-guard — a hard check at the turn boundary: a fix must have
 * watched the thing fail first.
 *
 * The persona says to reproduce before fixing. A prompt cannot enforce that, and
 * the run that most needs it is the one where the model believes it already knows
 * the cause. This plugin enforces the part the runtime can observe: did this turn
 * contain a moment where a command actually failed?
 *
 * ## The fact it reads
 *
 * A non-zero exit is the observable form of "I saw it fail". It is a fact the
 * runtime records, not a self-report: `tool-bash` renders `[exit code: N]` inside
 * a successful result, so the fold parses the rendered text rather than trusting
 * `isError` (the same reason `verification-guard` does).
 *
 * The verdict is therefore: **this turn changed source files, and no command in
 * this turn exited non-zero before that change.** Two turns are exempt because
 * their content makes the check wrong rather than merely strict:
 *
 *   - a turn whose first command exits 0 and which then edits — that is a turn
 *     with a passing baseline, and many legitimate edits (rename, extract,
 *     comment, doc) have nothing to reproduce;
 *   - a turn that edits only documentation, records, or the scratchpad.
 *
 * ## Why "before that change" and not "anywhere in the turn"
 *
 * A failing command AFTER the edit is the verification step, and it fires on a
 * broken fix — precisely the outcome this guard wants to allow, because the model
 * is already reacting to a real failure. Anchoring on "before" is what separates
 * "I watched it fail" from "my change broke something".
 *
 * ## Why this is a plugin and not more persona text
 *
 * `record-nudge` measured the difference: the same rule stated in the persona
 * changed nothing across six sharpened revisions, and injecting it at the moment
 * of the decision changed the behaviour in four of four runs. A rule about what
 * to do first has the same shape — it has to arrive before the edit, not in a
 * section read once at the top of a 22 KB prompt.
 *
 * @module dsh-zcode-mode/reproduce-guard
 */

import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { MUTATING_TOOLS, SHELL_TOOLS, exitCodeOf, filePathOf, isNotesPath, textOf } from './verification-guard.js'

/** Cordis plugin name. */
export const name = 'zcode-reproduce-guard'

/**
 * The projection registry this plugin folds into.
 *
 * Declared, not merely used: `ctx.sessionProjections.register` throws
 * `cannot get property "sessionProjections" without inject` when the service is
 * not declared, and the preset then reports
 * `agent-preset/invalid: ... never started` — which blocks every new session in
 * a profile that selects this preset.
 */
export const inject = ['sessionProjections']

/** The source kind this plugin stamps on its own steering messages. */
export const STEER_SOURCE = 'zcode-reproduce-guard'

/**
 * Projection key. Host-only, like the verification guard's: no `wire` view, so the
 * state is checkpointed but never sent to a browser.
 */
export const PROJECTION_KEY = 'zcodeReproduce'

/**
 * File extensions that make an edit a CODE change worth reproducing.
 *
 * A turn that only touches Markdown, JSON, or a lockfile has nothing to watch fail:
 * the "reproduction" for a doc edit is reading it. Restricting the check to source
 * files keeps it from firing on the large share of turns that are pure prose.
 */
export const SOURCE_EXTENSIONS = [
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx',
  '.py', '.rs', '.go', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.java',
  '.rb', '.php', '.swift', '.kt', '.kts', '.scala', '.sh', '.ps1', '.lua', '.zig',
]

/**
 * Whether a path looks like source this guard should care about.
 * @param {string | undefined} path the target path of a mutating call
 * @returns {boolean} true for a source file
 */
export function isSourcePath(path) {
  if (path === undefined || path === '') return false
  const lower = path.toLowerCase()
  return SOURCE_EXTENSIONS.some(extension => lower.endsWith(extension))
}

/** Plugin config. `enabled: false` turns the guard into a pure observer. */
export const Config = z.object({
  enabled: z.boolean().default(true),
  /**
   * Forced continuations allowed per turn. `1` means the model is told once; a
   * second stop in the same turn closes anyway rather than looping.
   */
  maxContinuations: z.natural().default(1),
})

/**
 * The durable per-turn facts this guard folds.
 * @typedef {object} ReproduceState
 * @property {number} turn the turn these facts belong to; `-1` before the first
 * @property {boolean} sawFailure whether a shell call exited non-zero this turn
 * @property {string[]} editedSource source files edited before any failure
 * @property {number} continuations how many times this guard forced continuation
 * @property {Record<string, string>} calls unresolved `callId` → tool name
 * @property {Record<string, string>} paths unresolved mutating `callId` → target path
 * @property {string} [cwd] the session working directory, from the session header
 */

/**
 * @param {string} [cwd] the session working directory, when known
 * @returns {ReproduceState} the empty state
 */
export function emptyState(cwd) {
  return {
    turn: -1,
    sawFailure: false,
    editedSource: [],
    continuations: 0,
    calls: {},
    paths: {},
    ...cwd === undefined || cwd === '' ? {} : { cwd },
  }
}

/**
 * Fold one committed event into the per-turn facts.
 *
 * Split out from the listener so the verdict is testable without a boot.
 * @param {ReproduceState} state the facts so far
 * @param {any} event the committed session event
 * @returns {ReproduceState} the facts after this event
 */
export function fold(state, event) {
  switch (event.type) {
    case 'turn/start': {
      const turn = event.data.turn
      return state.turn === turn ? state : { ...emptyState(state.cwd), turn }
    }
    case 'user/message': {
      if (event.data.source?.kind !== STEER_SOURCE) return state
      return { ...state, continuations: state.continuations + 1 }
    }
    case 'tool/call': {
      const { callId, name } = event.data
      if (typeof callId !== 'string' || typeof name !== 'string') return state
      if (state.calls[callId] === name) return state
      const next = { ...state, calls: { ...state.calls, [callId]: name } }
      if (MUTATING_TOOLS.has(name)) {
        const path = filePathOf(event.data.arguments)
        if (path !== undefined) next.paths = { ...state.paths, [callId]: path }
      }
      return next
    }
    case 'tool/result': {
      const message = event.data.message
      const callId = message?.source?.callId
      const toolName = typeof callId === 'string' ? state.calls[callId] : undefined
      if (typeof callId !== 'string' || toolName === undefined) return state
      const calls = { ...state.calls }
      delete calls[callId]
      const paths = { ...state.paths }
      const targetPath = paths[callId]
      delete paths[callId]
      const isError = message.isError === true

      if (MUTATING_TOOLS.has(toolName)) {
        if (isError || isNotesPath(targetPath, state.cwd)) return { ...state, calls, paths }
        // Only the FIRST source edit before any failure is recorded: one name is
        // enough for the message, and the list must not grow with every edit.
        if (state.sawFailure || state.editedSource.length >= 3) return { ...state, calls, paths }
        if (!isSourcePath(targetPath)) return { ...state, calls, paths }
        return { ...state, calls, paths, editedSource: [...state.editedSource, targetPath] }
      }
      if (!SHELL_TOOLS.has(toolName)) return { ...state, calls, paths }
      const code = isError ? undefined : exitCodeOf(textOf(message.content))
      if (code === undefined || code === 0) return { ...state, calls, paths }
      // A non-zero exit is the reproduction. Clear the recorded edits: whatever
      // happened before it happened while the failure was known.
      return { ...state, calls, paths, sawFailure: true, editedSource: [] }
    }
    default:
      return state
  }
}

/**
 * Whether this turn should be steered: source edits, and no failure seen first.
 * @param {ReproduceState} state the facts at the step boundary
 * @param {number} cap the configured `maxContinuations`
 * @returns {boolean} true when the model should be told
 */
export function shouldSteer(state, cap) {
  if (state.turn < 0) return false
  if (state.sawFailure) return false
  if (state.editedSource.length === 0) return false
  return state.continuations < cap
}

/**
 * The message the plugin steers with.
 *
 * It names the file, states the fact the model cannot see from inside its own
 * reasoning (nothing in this turn ever failed), and gives the one command-shaped
 * next action. It also names the honest exit, because on real work there often is
 * nothing to reproduce — a nudge that demands one teaches the model to fake one.
 * @param {ReproduceState} state the facts at the step boundary
 * @returns {string} model-facing text
 */
export function steerText(state) {
  const files = state.editedSource.join(', ')
  return `This turn edited ${files} but no command in it ever exited non-zero:`
    + ' nothing was observed failing before the change, so the change is a guess with a'
    + ' success report attached.'
    + ' A fix you cannot watch fail is not yet a fix — the reproduction is what defines'
    + ' what "fixed" means, and it is the test you would run afterward.'
    + ' Run the command that shows the wrong behaviour, or write the failing test, and'
    + ' confirm it fails for the reason you think; then change the code.'
    + ' If the change is not a fix — a rename, an extraction, a comment, a pure refactor —'
    + ' say which, and state the check that does apply (the build, the type check, the'
    + ' existing suite).'
}

/**
 * Whether this agent is a top-level session the guard should enforce.
 *
 * A delegated child has no user to answer to; forcing a continuation there would
 * stall the delegation instead of improving the fix.
 * @param {any} agent the agent at the stopping boundary
 * @returns {boolean} true for a top-level session
 */
export function isTopLevel(agent) {
  const headerDepth = agent?.session?.header?.delegationDepth ?? 0
  const runtimeDepth = agent?.options?.subagentDepth ?? 0
  return Math.max(headerDepth, runtimeDepth) === 0
}

/**
 * Validate `maxContinuations` fail-loud rather than silently clamping.
 * @param {unknown} value the configured value
 * @returns {number} a non-negative integer
 * @throws when the value is not a non-negative integer
 */
export function validateCap(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`zcode-reproduce-guard: maxContinuations must be a non-negative integer, got ${String(value)}`)
  }
  return value
}

/**
 * Register the projection and the turn-stopping check.
 * @param {import('@deepseek-ai/cordis').Context} ctx the plugin context
 * @param {typeof Config} config resolved config
 */
export function apply(ctx, config) {
  if (!config.enabled) return
  const cap = validateCap(config.maxContinuations)

  ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: zod.object({
      turn: zod.number(),
      sawFailure: zod.boolean(),
      editedSource: zod.array(zod.string()),
      continuations: zod.number(),
      calls: zod.record(zod.string(), zod.string()),
      paths: zod.record(zod.string(), zod.string()),
      cwd: zod.string().optional(),
    }),
    init: header => emptyState(typeof header?.cwd === 'string' ? header.cwd : undefined),
    apply: fold,
  })

  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    if (!isTopLevel(agent)) return
    const state = ctx.sessionProjections.stateOf(agent.session, PROJECTION_KEY)
    if (state === undefined) return
    if (!shouldSteer(state, cap)) return
    agent.steer(createUserMessage({
      content: [{ type: 'text', text: steerText(state) }],
      source: { kind: STEER_SOURCE, form: 'notice', summary: 'no reproduction before the change' },
    }))
    ctx.logger.info(`zcode-reproduce-guard: turn ${turn} edited source without a failing command first; steered`)
  })
}
