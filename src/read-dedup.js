/**
 * zcode-read-dedup — two model-facing corrections around reading and writing a
 * file, both of which ZCode makes and dsh does not.
 *
 * **1. A repeated read of an unchanged file returns a stub, not the file again.**
 * `read` renders its whole content window every time (`packages/fs/tool-fs/src/
 * read.ts`, `formatReadOutput` in `read-render.ts`); dsh keeps no per-file record
 * of what the model has already seen, so reading the same unchanged file twice
 * costs the full text twice. ZCode keeps a `readFileState` map and answers a
 * fresh repeat with one line: "Wasted call — file unchanged since your last Read.
 * Refer to that earlier tool_result instead." (`apps/zcode-cli/packages/core/src/
 * tool/handlers/read.ts`). Large files make this the most expensive piece of
 * avoidable context in a session.
 *
 * **2. A successful edit/write says the file state is current.**
 * ZCode appends " (file state is current in your context — no need to Read it
 * back)" to the edit and write result (`handlers/edit.ts`, `handlers/write.ts`),
 * and its `read` description carries the matching prohibition ("Do NOT re-read a
 * file you just edited to verify"). dsh's edit result stops at "has been updated
 * successfully" and its `read` description is one sentence about line numbers, so
 * nothing at the decision point tells the model that a verifying re-read is
 * wasted. That re-read is exactly what the dedup in (1) then has to swallow.
 *
 * Both are `tools/post-execute` content replacements, the same extension point
 * `subagent-return-guidance.js` uses: the waterfall may accept a result with
 * replaced `content` (`packages/core/tools/src/index.ts`, `PostToolDecision`),
 * and that replacement is what the model reads next.
 *
 * ## The staleness problem, and why this listens to compaction
 *
 * Returning a stub means the file body exists only in an earlier tool result.
 * dsh's context maintenance can take that away:
 *
 * - `compaction-basic` replaces a range of surface nodes with a summary, and
 *   `compaction-tool-result-pruner` replaces an oversized tool result with a
 *   head/middle/tail excerpt plus `PRUNE_MARKER`.
 *
 * After either, "refer to that earlier tool_result" may point at text the model
 * no longer has. ZCode hits the same problem and clears its whole map at the end
 * of a successful compaction (`runtime/methods/compact-active.ts`: `this
 * readFileState.clear()`). This module does the same: on `compaction/end` without
 * an error, and on `compaction/prune`, every per-session record is dropped, so the
 * next read re-sends the file. Losing the dedup for one read after a compaction is
 * the correct trade — a stub pointing at a vanished result is a model that cannot
 * see the file at all.
 *
 * ## What the record is keyed on
 *
 * A record is per owning session and per resolved target path, and it stores the
 * exact text the model was shown plus the tool arguments that produced it. A repeat
 * is answered with the stub only when the arguments and the text both match, so a
 * different `offset`/`limit` window is always re-read. mtime is not consulted:
 * this module has no filesystem access, and an unchanged window text is the fact
 * that matters (a touched-but-identical file still needs no second copy).
 *
 * Failures are not recorded and never produce a stub: a failed read is already
 * short, and a model retrying a failed read must actually retry it.
 */

import z from '@deepseek-ai/schemastery'

export const name = 'zcode-read-dedup'

/** Tools whose successful result is worth recording as "the model has this text". */
export const READ_TOOLS = new Set(['read'])

/** Tools whose successful result gets the freshness sentence appended. */
export const WRITE_TOOLS = new Set(['edit', 'write'])

/** Session events after which a stub can no longer be trusted. */
export const INVALIDATING_EVENTS = new Set(['compaction/end', 'compaction/prune'])

export const STUB_TEXT =
  'Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.'

export const FRESHNESS_TEXT = ' (file state is current in your context — no need to Read it back)'

export const Config = z.object({ enabled: z.boolean().default(true) })

/**
 * The resolved path of a `read` call, if the arguments carry one.
 * @param value - parsed tool arguments.
 * @returns the path string, or undefined when absent or empty.
 */
export function readPathOf(value) {
  if (value === null || typeof value !== 'object') return undefined
  const path = value.file_path
  return typeof path === 'string' && path.length > 0 ? path : undefined
}

/**
 * A stable identity for one read window: the path plus the window arguments.
 * Two calls with the same key asked the model to see the same lines.
 * @param value - parsed tool arguments.
 * @returns the key, or undefined when no path is present.
 */
export function readKeyOf(value) {
  const path = readPathOf(value)
  if (path === undefined) return undefined
  const offset = value.offset ?? 1
  const limit = value.limit ?? ''
  return `${path}\u0000${offset}\u0000${limit}`
}

/**
 * The concatenated text of a content block list, which is what the model reads.
 * @param content - content blocks of a tool result.
 * @returns the joined text; an empty string when there are no text blocks.
 */
export function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => (typeof block.text === 'string' ? block.text : ''))
    .join('')
}

/**
 * Whether a result text is already the stub, so a repeat stays a stub rather than
 * being recorded as "this text is the file".
 * @param content - content blocks of a tool result.
 * @returns true when the text is exactly the stub.
 */
export function isStub(content) {
  return textOf(content).trim() === STUB_TEXT
}

/**
 * Whether a result text already carries the freshness sentence, so it is not
 * appended twice when two listeners both fire.
 * @param content - content blocks of a tool result.
 * @returns true when the freshness sentence is present.
 */
export function hasFreshness(content) {
  return textOf(content).includes(FRESHNESS_TEXT)
}

/**
 * Replace a successful write result's text with the same text plus the freshness
 * sentence. Appends to the last text block rather than adding a block, so the
 * result keeps the single-block shape the tool's renderer produced.
 * @param content - content blocks of the accepted result.
 * @returns the replacement content.
 */
export function withFreshness(content) {
  if (!Array.isArray(content) || content.length === 0) {
    return [{ type: 'text', text: FRESHNESS_TEXT.trimStart() }]
  }
  let lastText = -1
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block = content[index]
    if (block !== null && typeof block === 'object' && block.type === 'text') {
      lastText = index
      break
    }
  }
  if (lastText === -1) {
    return [...content, { type: 'text', text: FRESHNESS_TEXT.trimStart() }]
  }
  return content.map((block, index) => index === lastText
    ? { ...block, text: `${block.text ?? ''}${FRESHNESS_TEXT}` }
    : block)
}

/**
 * The owner whose record a call belongs to: its session, so a stub is never
 * served across sessions that happen to share a path.
 * @param exec - the tool execution.
 * @returns the session object, or undefined when the call has no agent.
 */
export function ownerOf(exec) {
  const session = exec?.agent?.session
  return session !== null && typeof session === 'object' ? session : undefined
}

/**
 * Per-session read records: one `Map` per owning session, holding the model-visible
 * text each read window produced.
 */
export class ReadLedger {
  constructor() {
    /** @type {WeakMap<object, Map<string, string>>} */
    this.bySession = new WeakMap()
  }

  /**
   * The text last shown for one window, when it is identical to this one.
   * @param owner - owning session.
   * @param key - read window key.
   * @param text - the text this call would render.
   * @returns true when the model has already been shown exactly this text.
   */
  isRepeat(owner, key, text) {
    return this.bySession.get(owner)?.get(key) === text
  }

  /**
   * Record the text a read produced.
   * @param owner - owning session.
   * @param key - read window key.
   * @param text - the text shown to the model.
   */
  remember(owner, key, text) {
    let records = this.bySession.get(owner)
    if (records === undefined) {
      records = new Map()
      this.bySession.set(owner, records)
    }
    records.set(key, text)
  }

  /**
   * Drop one session's records, or every record when no session is named.
   * @param owner - owning session; omit to drop all.
   */
  invalidate(owner) {
    if (owner === undefined) {
      this.bySession = new WeakMap()
      return
    }
    this.bySession.delete(owner)
  }
}

/**
 * Apply the read-dedup and write-freshness corrections.
 * @param ctx - the plugin context.
 * @param config - plugin configuration.
 */
export function apply(ctx, config) {
  if (!config.enabled) return
  const ledger = new ReadLedger()

  // A read whose window was already shown, with identical text, is answered with
  // the stub. Recording happens on the same pass so a stub is never re-recorded as
  // the file body: `isStub` distinguishes the two.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    if (downstream.kind !== 'accept') return downstream
    if (result.isError) return downstream
    if (Object.hasOwn(downstream, 'value')) return downstream
    const content = downstream.content ?? result.content

    if (READ_TOOLS.has(exec.name)) {
      const key = readKeyOf(exec.arguments)
      const owner = ownerOf(exec)
      if (key === undefined || owner === undefined) return downstream
      const text = textOf(content)
      if (ledger.isRepeat(owner, key, text)) {
        return { ...downstream, content: [{ type: 'text', text: STUB_TEXT }] }
      }
      if (!isStub(content)) ledger.remember(owner, key, text)
      return downstream
    }

    if (WRITE_TOOLS.has(exec.name)) {
      if (hasFreshness(content)) return downstream
      return { ...downstream, content: withFreshness(content) }
    }

    return downstream
  })

  // A compaction replaces the surface nodes a stub refers to. Drop every record so
  // the next read of any file re-sends its text instead of pointing at prose that
  // is no longer in the context.
  ctx.on('session/event', (session, event) => {
    if (event !== null && typeof event === 'object' && INVALIDATING_EVENTS.has(event.type)) {
      ledger.invalidate(session)
    }
  })
}
