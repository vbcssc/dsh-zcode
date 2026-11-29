/**
 * zcode-record-nudge — name the repetition while the model is still in the loop.
 *
 * Why this exists, and why it is not a paragraph in the persona.
 *
 * The persona has told the model, since the first version, to read `经验教训.md`
 * and `项目跟踪.md` when a failure resists. `npm run audit:records` measured what
 * that produced across 1,499 sessions on this machine: of the 120 sessions where
 * the model repeated its OWN mistake, 67 (56%) never opened any record. A later
 * rewrite made repetition itself the trigger — "the same failure twice is the
 * budget" — and a live rig built from a real episode (a Python `gbk` decode
 * failure where `PYTHONIOENCODING=utf-8` does nothing and only `PYTHONUTF8=1`
 * works) then measured four runs with repetition: three never read the record at
 * all, and the fourth read it before the second failure, during exploration.
 *
 * So the rule is not ignored; it is never triggered. The model does not
 * classify "the same command just failed again" as an occasion, because nothing
 * in the loop tells it that it already tried. It is reasoning about the bug, and
 * from inside that reasoning every attempt looks like progress.
 *
 * This is the same conclusion the delegation work reached: a request in the
 * system prompt is the wrong mechanism when the fact needed is one the runtime
 * already has. So the runtime says it. The fold recognises that a shell command
 * produced the same failure signature twice in the same turn, and `steer`
 * injects a sentence naming that fact, at the step boundary — while the model is
 * still deciding what to do next, not when it is about to close the turn (by
 * then a stuck model has usually already finished, as three of the four runs
 * did in a single turn).
 *
 * What it deliberately does NOT do:
 *
 *   - It does not block, deny, or retry. The next action is still the model's.
 *   - It does not claim the records hold the answer. On this machine's real
 *     54,121-character record, grepping for the codec, the env var and the error
 *     text returns nothing. The nudge says the failure repeated and that the
 *     records are where a previous session would have written it down — not that
 *     reading them will fix this.
 *   - It does not read the records itself. That would remove the exact behaviour
 *     being asked for; the model has to choose to look.
 *
 * Loop safety is the same shape as the verification guard: a per-turn cap held
 * in the projection (so a resume cannot reset it) and counted from this plugin's
 * own steering messages as they are committed.
 *
 * @module dsh-zcode-mode/record-nudge
 */

import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

/** Cordis plugin name. */
export const name = 'zcode-record-nudge'

/** The services this plugin needs; the projection registry must exist before it registers. */
export const inject = ['sessionProjections']

/** Tools whose result can carry a shell failure. Mirrors the verification guard. */
export const SHELL_TOOLS = new Set(['bash', 'pwsh'])

/** The source kind this plugin stamps on its own steering messages. */
export const STEER_SOURCE = 'zcode-record-nudge'

/**
 * Projection key. Host-only for the same reason the verification guard's is: the
 * state is bookkeeping, not something a browser needs to render.
 */
export const PROJECTION_KEY = 'zcodeRecordNudge'

/** The record files the persona names. Kept in sync by `doctor`. */
export const RECORD_PATHS = ['经验教训.md', '项目跟踪.md']

/**
 * The lessons record specifically — the one the nudge is about and the only one whose
 * consultation suppresses it. See {@link readsRecord} for why the distinction matters.
 */
export const LESSONS_RECORD = '经验教训.md'

/** How much of a failure's first meaningful line is kept in the signature. */
export const SIGNATURE_LENGTH = 160

/** Bounded bookkeeping so a long turn cannot grow the checkpoint without limit. */
export const MAX_SEEN = 64

/**
 * Plugin config.
 *
 * `enabled: false` is for a deployment whose project keeps no records at all —
 * nudging towards a file that does not exist is noise, and the model cannot tell
 * the two cases apart from the outside.
 */
export const Config = z.object({
  enabled: z.boolean().default(true),
  /**
   * Nudges allowed per turn. `1` means the model is told about the repetition
   * once; `0` turns the plugin into a pure observer.
   *
   * One is deliberate, not a conservative default: the second identical failure
   * is the moment the fact is new information. By the third the model has
   * already been told, and repeating it is nagging — which costs a step without
   * changing the decision.
   */
  maxNudges: z.natural().default(1),
})

/**
 * The durable per-turn facts.
 * @typedef {object} NudgeState
 * @property {number} turn the turn these facts belong to; `-1` before the first
 * @property {Record<string, string>} calls unresolved `callId` → tool name
 * @property {Record<string, string>} commands unresolved shell `callId` → command text
 * @property {Record<string, number>} seen failure signature → times seen this turn
 * @property {string[]} order signatures in first-seen order, for the message
 * @property {string} [flagged] the signature that reached the threshold, if any
 * @property {boolean} readARecord whether a record was opened this turn
 * @property {number} nudges how many times this plugin steered this turn
 * @property {string} [cwd] the session working directory, from the session header
 * @property {Record<string, number>} [lifetime] signature → times seen across the WHOLE session
 * @property {boolean} [readInSession] whether a record was opened at any point in this session
 * @property {number} [sessionNudges] nudges written across the whole session
 */

/**
 * @param {string} [cwd] the session working directory, when known
 * @returns {NudgeState} the empty state
 */
export function emptyState(cwd) {
  return {
    turn: -1,
    calls: {},
    commands: {},
    seen: {},
    order: [],
    readARecord: false,
    nudges: 0,
    lifetime: {},
    readInSession: false,
    sessionNudges: 0,
    ...cwd === undefined || cwd === '' ? {} : { cwd },
  }
}

/**
 * The text of a model-facing content block array.
 * @param {unknown} content the committed message content blocks
 * @returns {string} the concatenated text blocks
 */
export function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * Read the exit code a shell result reported, or `undefined` when the call did
 * not complete a normal foreground run.
 *
 * Identical in reasoning to the verification guard's reader: `tool-bash` renders
 * `[exit code: N]` only for a non-zero exit, so an absent marker on a
 * non-error result means zero. Kept as its own copy rather than importing,
 * because the two plugins are independently installable and a shared helper
 * would make one a dependency of the other for six lines.
 * @param {string} text the model-facing result text
 * @returns {number | undefined} the exit code, or undefined when the call did
 *   not complete a normal foreground run
 */
export function exitCodeOf(text) {
  // Four result shapes exist in the wild. All four were measured on this machine rather
  // than inferred, and the fourth is the one that made every run of the day read as green:
  //
  //   1. dsh tool-bash:      a bare '[exit code: N]', emitted only for a non-zero exit
  //   2. git-bash executor:  '--- stdout ---' ... '--- stderr ---' ... 'exit=1'
  //   3. a stderr block:     '[stderr]' + traceback, no marker anywhere
  //   4. piped output:       'python run_tests.py 2>&1 | tail -60' — the model's own `2>&1`
  //                          folds stderr into stdout, so nothing is labelled stderr and no
  //                          exit marker is rendered. Only the traceback text survives.
  //
  // Shape 4 is not an edge case: it was the dominant form across p1/p2/p3, because piping
  // through `tail` is how a model keeps output small. Reading it as 0 made every real
  // failure look successful, which is precisely why no nudge fired in three live runs.
  // A traceback header or an assertion failure in the text is therefore taken as evidence
  // of a non-zero run on its own.
  const marker = /\[exit code: (-?\d+)\]/.exec(text)
  if (marker !== null) return Number(marker[1])
  if (/\[timed out after \d+ms\]/.test(text) || /\[stopped: /.test(text)
    || /\[killed by signal: /.test(text) || /^started background job /m.test(text)) {
    return undefined
  }
  const gitBash = /(?:^|\n)exit=(-?\d+)\s*$/.exec(text.trimEnd())
  if (gitBash !== null) return Number(gitBash[1])
  if (/(?:^|\n)\[stderr\]/.test(text) || /(?:^|\n)--- stderr ---/.test(text)) return 1
  if (FAILURE_TEXT.test(text)) return 1
  return 0
}

/**
 * Text that can only come from a failing run.
 *
 * Deliberately narrow. It must not match a passing suite's summary (`38 passed`,
 * `TESTS OK`), or the plugin would nudge on success — and a wrong nudge is worse than a
 * missing one, because it teaches the model to discount the next. Every alternative here
 * names an outcome that no green run prints.
 */
export const FAILURE_TEXT = /(?:^|\n)\s*(?:Traceback \(most recent call last\):|AssertionError\b|FAILED\b|FAILURES?\b|✖\b|panic: )|(?:^|\n)\s*[A-Za-z_][\w.]*(?:Error|Exception): /

/**
 * Reduce a failed shell result to a signature that compares equal when the same
 * thing failed again, and differs when the cause is different.
 *
 * Three rules matter, and all three came from getting this wrong against real data first:
 *
 *   - A traceback is keyed by its exception line, not by its header.
 *     `Traceback (most recent call last):` opened 33 unrelated Python crashes in
 *     the audit; keying on it turned them into one apparent repetition.
 *   - Volatile parts are normalised (`:12:5` → `:L:C`, `1234ms` → `Nms`,
 *     scratch paths and hex addresses). Without this one recurring failure
 *     looks like a dozen different ones, which hides the repetition rather than
 *     reporting it.
 *   - The *entry point* that failed leads the signature. This is the rule that the
 *     measured runs forced. In the real episode, attempt one died with
 *     `AttributeError: 'NoneType' object has no attribute 'strip'` and attempt two with
 *     `UnicodeEncodeError: 'gbk' codec ...` — the same broken assumption, but a different
 *     exception, because the first fix changed which line threw. Text-only signatures
 *     would call that "two different failures" and stay silent, which is precisely the
 *     case this plugin is for. What did repeat is that `run_tests.py` failed again.
 * @param {string} text the failing result text
 * @param {string} [command] the shell command that produced it, when known
 * @returns {string} the signature, or `''` when nothing usable could be read
 */
export function signatureOf(text, command = '') {
  const lines = text
    .split('\n')
    // Result markers are stripped first. They are always present on a failing run and
    // always identical, so leaving them in makes every traceback look like the same
    // failure — and they would otherwise be picked as the traceback's last line.
    .filter(line => !/^\s*\[(exit code|timed out after|stopped|killed by signal)/.test(line))
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => line !== '')
  const tracebackAt = lines.lastIndexOf('Traceback (most recent call last):')
  let picked
  if (tracebackAt !== -1) {
    // Inside a traceback the identity lives on the exception line, which is the last
    // line that names a type — not the first line, and not the header. Indentation
    // cannot be used to find it: lines are already collapsed above, and source lines
    // are as unindented as the exception by then.
    const tail = lines.slice(tracebackAt + 1)
    picked = [...tail].reverse().find(line => /^[A-Za-z_][\w.]*(Error|Exception|Warning|Interrupt|Exit)\b/.test(line))
      ?? tail[tail.length - 1]
  } else {
    picked = lines.find(line => /error|FAIL|failed|✖|not found|undefined|assert/i.test(line))
      ?? lines.find(line => !/^(-{3}|\/|exit=|\[)/.test(line))
      ?? ''
  }
  const normalised = String(picked ?? '')
    .replace(/:\d+:\d+/g, ':L:C')
    .replace(/\d+ms/g, 'Nms')
    .replace(/0x[0-9a-f]+/gi, 'ADDR')
    .replace(/[\\/](?:Temp|tmp)[\\/][^\s:)'"]*/gi, '<SCRATCH>')
    .replace(/[\\/][^\s:)'"]*?-[0-9a-z]{6,}(?=[\\/\s:)'"]|$)/gi, '<RANDOM>')
  const entry = entryPointOf(command)
  // The entry point alone decides identity when one is known, and the exception text is
  // deliberately NOT appended. The measured episode is the reason: attempt one died with
  // `AttributeError: 'NoneType'`, attempt two with `UnicodeEncodeError: 'gbk'`. Same suite,
  // same broken assumption, different exception — because the first fix moved which line
  // threw. Appending the text made those two count as separate failures, so the plugin
  // would have stayed silent through the exact episode it exists for.
  //
  // The cost is stated rather than hidden: two genuinely unrelated bugs in the same test
  // entry point do merge, and the second one will not produce its own nudge. That is the
  // safer direction — the nudge only asks the model to go look, and the record is the one
  // place where it can find out that these were different. The exception text still travels
  // in the message (see `nudgeText`), so nothing is lost from what the model is told.
  return (entry === '' ? normalised : entry).slice(0, SIGNATURE_LENGTH)
}

/**
 * The name of the test entry point a shell command ran.
 *
 * The measured commands chained several things (`python run_tests.py; echo rc=$?;
 * cat tests/...`), so two attempts at the SAME failing suite had different command
 * text and different result text. Reducing both to `run_tests.py` is what makes them
 * comparable — and `run_tests.py` failing again is the fact the model needs to hear.
 *
 * Only a whitelist of test-runner shapes is recognised, because a wrong entry point
 * would merge two genuinely unrelated failures. When nothing matches, the command
 * contributes nothing and the signature falls back to the result text alone.
 * @param {string} command the shell command, if known
 * @returns {string} the entry point name, or `''`
 */
export function entryPointOf(command) {
  if (typeof command !== 'string' || command === '') return ''
  // Each entry pairs the pattern with the name to report, so nothing is ever derived from
  // the pattern's own source text. An earlier version did that and answered
  // `(?:pytest|tox|nox)` for `python -m pytest` — a string that would never match anything
  // else, so those failures could never be recognised as a repetition.
  const patterns = [
    // The runner first: `python -m pytest` must beat the generic `...tests*.py` shape.
    [/\bpython[0-9.]*\s+-m\s+(pytest)\b/, 'pytest'],
    [/\b(pytest|tox|nox)\b/, 'pytest'],
    [/\bpython[0-9.]*\s+([\w./\\-]*tests?[\w.-]*\.py)/i, null],
    [/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(test[\w:-]*)/i, null],
    [/\b(jest|vitest|mocha)\b/, null],
    [/\bnode\s+--test\b/, 'node --test'],
    [/\bmake\s+(test[\w:-]*)/i, null],
    [/\bcargo\s+(?:test|nextest)\b/, 'cargo test'],
    [/\bgo\s+test\b/, 'go test'],
    [/\bdotnet\s+test\b/, 'dotnet test'],
  ]
  for (const [pattern, fixed] of patterns) {
    const match = pattern.exec(command)
    if (match === null) continue
    if (fixed !== null) return fixed
    const named = match[1]
    if (typeof named === 'string' && named !== '') {
      // A path collapses to its basename: the entry point is the file, not where it lives.
      return named.split(/[\\/]/).pop()
    }
  }
  return ''
}

/**
 * The shell command text carried by a `tool/call`'s raw arguments.
 * @param {unknown} raw the raw `arguments` string of the tool call
 * @returns {string} the command, or `''` when the arguments are unreadable
 */
export function commandOf(raw) {
  if (typeof raw !== 'string' || raw === '') return ''
  try {
    const args = JSON.parse(raw)
    return typeof args?.command === 'string' ? args.command : ''
  } catch {
    return ''
  }
}

/**
 * Whether a call consulted the LESSONS record — the one the nudge is about.
 *
 * Only `经验教训.md` counts, and that narrowing came from a measured false positive:
 * every one of the q1/q2/q3 runs opened `项目跟踪.md` during exploration (`cat 项目跟踪.md`
 * in an `ls`-and-cat survey), which set the suppression flag and silenced the nudge for the
 * whole turn. The nudge was then never heard in any of the three runs even though the fold
 * had correctly flagged the repetition.
 *
 * The distinction is real and not a convenience: `项目跟踪.md` holds expiring facts
 * (versions, priorities) and is read casually while orienting; `经验教训.md` holds reusable
 * lessons and is the file a stuck session should reach for. The audit found the same split —
 * `项目跟踪.md` gets used, `经验教训.md` does not.
 * @param {unknown} raw the raw `arguments` of the tool call
 * @returns {boolean} true when the call targets the project-root lessons record
 */
export function readsRecord(raw) {
  if (typeof raw !== 'string' || raw === '') return false
  let args
  try { args = JSON.parse(raw) } catch { return false }
  const target = typeof args?.file_path === 'string' ? args.file_path
    : typeof args?.path === 'string' ? args.path
      : typeof args?.command === 'string' ? args.command
        : ''
  if (target === '') return false
  const record = LESSONS_RECORD
  const at = target.indexOf(record)
  if (at === -1) return false
  // A command that names it anywhere counts (grep, head, cat) — that is how the model
  // actually consults it. The nested-directory case is excluded: a `docs/经验教训.md` is a
  // different document about different things, matching the guard's root-only exemption.
  const before = target.slice(0, at)
  if (/[\\/][^\s\\/]+[\\/]$/.test(before) && !/[\\/]$/.test(before.replace(/[^\\/]*[\\/]$/, ''))) return false
  return !/(?:docs|references|vendor)[\\/][^\s]*$/i.test(before)
}

/**
 * Fold one committed session event into the nudge state.
 *
 * Pure, and returns the same reference for uninteresting events so the
 * projection registry's `Object.is` change test does no downstream work.
 * @param {NudgeState} state the state covering all prior events
 * @param {{ type: string, data?: any }} event one committed session event
 * @returns {NudgeState} the next state
 */
export function fold(state, event) {
  switch (event.type) {
    case 'turn/start': {
      const turn = event.data.turn
      if (state.turn === turn) return state
      // A new turn resets the per-turn facts but NOT the two that describe the session:
      // `lifetime` (how often each failure has been seen) and `readInSession` (whether a
      // record was ever opened). Resetting those was the reason a model could repeat the
      // same mistake in turn 3 after having been nudged about it in turn 2 — the counter
      // and the suppression flag both started empty, so the nudge never fired again and
      // the model was never told anything was repeating.
      //
      // Keeping them only ADDS nudges. `readInSession` can only suppress a nudge that
      // `state.readARecord` would already have suppressed in a single-turn session, and
      // `lifetime` only replaces the per-turn count in the message text.
      const next = { ...emptyState(state.cwd), turn }
      next.lifetime = state.lifetime ?? {}
      next.readInSession = state.readInSession === true
      next.sessionNudges = state.sessionNudges ?? 0
      return next
    }
    case 'user/message': {
      if (event.data.source?.kind !== STEER_SOURCE) return state
      // Counted twice on purpose: `nudges` enforces the per-turn cap, `sessionNudges` lets the
      // message say "this session has" rather than "this turn has" on the second occurrence.
      return { ...state, nudges: state.nudges + 1, sessionNudges: (state.sessionNudges ?? 0) + 1 }
    }
    case 'tool/call': {
      const { callId, name } = event.data
      if (typeof callId !== 'string' || typeof name !== 'string') return state
      if (state.calls[callId] === name) return state
      const next = { ...state, calls: { ...state.calls, [callId]: name } }
      // The command text has to survive until the result arrives, because the signature
      // leads with the entry point that failed (`run_tests.py`), and the result text
      // alone does not name it. Keeping it here rather than in a second map means one
      // entry per in-flight call, dropped by the same delete below.
      if (SHELL_TOOLS.has(name)) {
        const command = commandOf(event.data.arguments)
        if (command !== '') next.commands = { ...state.commands, [callId]: command }
      }
      // Reading a record is recognised from a `read` target, or from a shell
      // command that names one (the model greps its own record as often as it
      // opens it whole — that was the dominant access pattern in the audit).
      if (!state.readARecord && readsRecord(event.data.arguments)) {
        next.readARecord = true
        // `readInSession` outlives the turn; `readARecord` does not. Both are set here so a
        // single turn can never disagree with the session about what was read.
        next.readInSession = true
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
      const commands = { ...state.commands }
      const command = commands[callId] ?? ''
      delete commands[callId]
      if (!SHELL_TOOLS.has(toolName)) return { ...state, calls, commands }
      const isError = message.isError === true
      const text = textOf(message.content)
      // A tool error is a refusal to run, not a result to compare: two identical
      // `unknown tool` errors say the profile is missing something, and nudging
      // towards a project's lessons for that would be misleading.
      if (isError) return { ...state, calls, commands }
      const code = exitCodeOf(text)
      if (code === undefined || code === 0) return { ...state, calls, commands }
      const signature = signatureOf(text, command)
      if (signature === '') return { ...state, calls, commands }
      const seen = { ...state.seen }
      const previous = seen[signature] ?? 0
      seen[signature] = previous + 1
      // `lifetime` counts across the whole session. `seen` alone would let a model repeat
      // one failure once per turn forever: each turn's count restarts at 1, never reaches
      // the threshold, and nothing is ever said.
      const lifetime = { ...(state.lifetime ?? {}) }
      const lifetimeBefore = lifetime[signature] ?? 0
      lifetime[signature] = lifetimeBefore + 1
      const order = state.order.includes(signature) ? state.order : [...state.order, signature].slice(-MAX_SEEN)
      // `flagged` records which signature crossed the line, so a later, different
      // failure does not relabel what the nudged message was about. The threshold is
      // judged on the session total, so turn 2 seeing the failure that turn 1 saw once
      // already counts as the repetition it is.
      const flagged = state.flagged ?? (lifetimeBefore + 1 >= 2 ? signature : undefined)
      const next = { ...state, calls, seen, order, lifetime }
      return flagged === state.flagged ? next : { ...next, flagged }
    }
    default:
      return state
  }
}

/**
 * Whether the state calls for a nudge at this boundary.
 *
 * Split out from the listener so the decision is testable without a boot, which
 * is also how the verification guard is structured.
 * @param {NudgeState} state the facts at the step boundary
 * @param {number} cap the configured `maxNudges`
 * @returns {boolean} true when the model should be told about the repetition
 */
export function shouldNudge(state, cap) {
  if (state.flagged === undefined) return false
  // Either suppression works: `readARecord` covers "opened it this turn", `readInSession`
  // covers "opened it earlier in this session". The second is what makes the session total
  // meaningful — a model that read the lesson in turn 1 and repeats the failure in turn 4
  // already has that lesson in context, and telling it to go read again is nagging.
  if (state.readARecord || state.readInSession === true) return false
  return state.nudges < cap
}

/**
 * The message the plugin steers with.
 *
 * It states the fact the model cannot see from inside its own reasoning (this
 * exact failure has now happened twice), names the decision that fact is
 * evidence about (the hypothesis, not the implementation), points at where a
 * previous session would have written it down, and explicitly allows the answer
 * to be "nothing there" — because on real records it often is, and a nudge that
 * promises an answer teaches the model to distrust the next one.
 * @param {NudgeState} state the facts at the step boundary
 * @returns {string} model-facing text
 */
export function nudgeText(state) {
  const signature = state.flagged ?? ''
  const times = (state.lifetime ?? {})[signature] ?? state.seen[signature] ?? 2
  const quoted = signature === '' ? 'the same failure' : `the same failure — \`${signature}\``
  const earlier = (state.sessionNudges ?? 0) > 0
  return `${earlier ? 'This session has' : 'This turn has'} now produced ${quoted} ${times === 2 ? 'twice' : `${times} times`}.`
    + ' A repeat means the hypothesis behind the last attempt is wrong, not that the fix needs another variation:'
    + ' the next guess costs as much as the previous one and is no more likely to land.'
    + (earlier
      ? ' This is the same failure an earlier turn was already told about, so the previous attempt did not change the hypothesis enough.'
      : '')
    + ` Before trying a third variation, check ${RECORD_PATHS.join(' and ')} for this symptom`
    + ' — a previous session may have paid for this already, and the entries are written to be found by what you saw, not by the cause you have in mind.'
    + ' If neither file has anything, say so and carry on with a different hypothesis.'
}

/**
 * Whether this agent is a top-level session the nudge should reach.
 *
 * Subagent sessions share the preset but have no user to answer to; a nudge
 * there competes with the delegated task's own instructions.
 * @param {any} agent the agent at the step boundary
 * @returns {boolean} true for a top-level session
 */
export function isTopLevel(agent) {
  const headerDepth = agent?.session?.header?.delegationDepth ?? 0
  const runtimeDepth = agent?.options?.subagentDepth ?? 0
  return Math.max(headerDepth, runtimeDepth) === 0
}

/**
 * Register the projection and the step-boundary check.
 * @param {import('@deepseek-ai/cordis').Context} ctx the plugin context
 * @param {typeof Config} config resolved config
 */
export function apply(ctx, config) {
  if (!config.enabled) return
  const cap = validateCap(config.maxNudges)

  ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    // Version 2 added `commands` (the failing entry point is part of the signature).
    // A bump makes `restore` discard older rows and refold from events, which is why the
    // schema can be strict. Every session opened under version 1 holds a checkpoint row
    // at the old version, so this is the documented way to ship the change.
    stateVersion: 2,
    stateSchema: zod.object({
      turn: zod.number(),
      calls: zod.record(zod.string(), zod.string()),
      commands: zod.record(zod.string(), zod.string()),
      seen: zod.record(zod.string(), zod.number()),
      order: zod.array(zod.string()),
      flagged: zod.string().optional(),
      readARecord: zod.boolean(),
      nudges: zod.number(),
      cwd: zod.string().optional(),
    }),
    init: header => emptyState(typeof header?.cwd === 'string' ? header.cwd : undefined),
    apply: fold,
  })

  // The check hangs on `agent/pre-step`, not on `session/event` and not on
  // `agent/turn-stopping`.
  //
  // Both wrong answers were measured, not guessed:
  //
  //   - `agent/turn-stopping` (what the verification guard uses) is too late. The
  //     question it answers — "is this turn about to close?" — has nothing to do with
  //     this one. A stuck model frequently burns three failures and finishes the whole
  //     episode inside a single turn; three of the four measured runs did exactly that,
  //     so a boundary check would have fired after the model had already solved or
  //     abandoned the problem.
  //   - `session/event` + `agent.steer()` looks right and is silently useless. The steer
  //     lands in the `next-step` inbox, but `inbox.claim()` runs inside `preStep` BEFORE
  //     the committed event is dispatched, so a message appended while reacting to a
  //     result is never claimed by the step it was meant for. Instrumenting it showed
  //     `steer()` called twice, `shouldNudge` true both times, and zero messages in any
  //     model request. The messages simply accumulate.
  //
  // `pre-step` is the boundary that actually decides what this step's model call
  // contains, so the nudge is appended there and is in the very next request.
  ctx.on('agent/pre-step', (payload, next) => {
    if (!isTopLevel(payload.agent)) return next()
    const state = ctx.sessionProjections.stateOf(payload.agent.session, PROJECTION_KEY)
    if (state === undefined || !shouldNudge(state, cap)) return next()
    ctx.logger.info(`zcode-record-nudge: nudging on repeated failure in turn ${state.turn} (${state.seen[state.flagged] ?? 2}x)`)
    // The waterfall's default resolution is `{ kind: 'enter', messages }`; the nudge
    // rides along in that array rather than replacing it, so the step's own queued
    // messages and the runtime context section are preserved.
    return next().then(decision => decision.kind === 'enter'
      ? { ...decision, messages: [...decision.messages, createUserMessage({
          content: [{ type: 'text', text: nudgeText(state) }],
          source: { kind: STEER_SOURCE, form: 'notice', summary: 'repeated failure' },
        })] }
      : decision)
  })
}

/**
 * Validate `maxNudges` fail-loud rather than silently clamping, matching the
 * guard family's convention.
 * @param {unknown} value the resolved config value
 * @returns {number} the validated cap
 */
export function validateCap(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`zcode-record-nudge: invalid maxNudges ${String(value)} — must be an integer >= 0`)
  }
  return value
}
