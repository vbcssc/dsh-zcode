/**
 * zcode-edit-notfound-hint — turn `old_string was not found` into a locatable diff.
 *
 * ## The measurement
 *
 * 1344 real sessions in this machine's store contain 36 `FS_EDIT_NOT_FOUND` failures
 * against 3183 successful edits (~1.1%). Its shape is the OPPOSITE of
 * `FS_NOT_OBSERVED` (see `observed-write-hint.js`), and that difference is the whole
 * argument for this module:
 *
 * | | `FS_NOT_OBSERVED` | `old_string not found` |
 * |---|---|---|
 * | no prior contact with the file | 213 / 299 | **0 / 36** |
 * | a successful `read` beforehand | 28 / 299 | **33 / 36** |
 * | the failed text appeared in what the model read | — | **2 / 36** |
 * | the failed text exists in the file on disk now | — | **0 / 18** |
 *
 * The model had read the file and still quoted text that is in neither its own read
 * output nor the file. It was reconstructing the passage from memory rather than copying
 * it. Two supporting facts: no failure depended on a dedup stub (`read-dedup` is not
 * implicated), and squashing all whitespace did not rescue a single case (this is not a
 * whitespace/indentation problem either). In 15 of 36 a successful edit landed between
 * the last read and the failing edit — up to 36 edits in one case — so the model was
 * often quoting a region its own earlier edits had already rewritten.
 *
 * ## Why the shipped sentence cannot be recovered from
 *
 * `fs-local/src/fsio.ts` throws exactly: `old_string was not found in "<path>"`. That
 * says the search failed but gives the model nothing to correct: no nearby text, no line
 * number, no indication of WHICH part is wrong. The recorded recovery is pure trial and
 * error — 11 switched to `read`, 12 retried with a different `old_string` and eventually
 * succeeded, 1 gave up. Every one of those is a round trip that a locatable hint removes.
 *
 * ## Why this is implemented here and not in the provider
 *
 * The natural place is the throw site, where `content` and `oldNorm` are already in hand.
 * This repository does not modify dsh sources (CLAUDE.md §5), so the same diagnosis is
 * produced at `tools/post-execute` instead: read the file through `ctx.fs`, locate the
 * closest region, and append it to the refusal. The provider's reason, `isError`, and
 * `error.info.code` are all preserved — only the model-facing text is extended.
 *
 * ## Cost control
 *
 * A failed edit can point at a huge file, so this never reads one blindly: `stat` is
 * consulted first and anything above {@link MAX_DIAGNOSED_BYTES} is left alone with a
 * one-line notice. The search itself is linear-ish and bounded by
 * a line index, because a model quoting a large block would otherwise make the anchor
 * scan quadratic.
 *
 * @module dsh-zcode-mode/edit-notfound-hint
 */

export const name = 'zcode-edit-notfound-hint'

/** The one tool whose `FS_EDIT_NOT_FOUND` refusal this module explains. */
export const EDIT_TOOL = 'edit'

/** The shipped sentence, matched by its stable fragment (`fs-local/src/fsio.ts`). */
export const SHIPPED_FRAGMENT = 'old_string was not found'

/** Marks an already-explained result, so a second pass cannot append twice. */
export const REWRITTEN_MARKER = 'closest region'

/** Files above this size are reported as "too large to diagnose" rather than read. */
export const MAX_DIAGNOSED_BYTES = 2 * 1024 * 1024

/** How many lines of context to show around the located region. */
export const CONTEXT_LINES = 3

/** How many leading characters of a line are enough to identify it. */
export const MIN_ANCHOR_CHARS = 8

/** Normalize line endings the way the provider does before matching. */
const toLf = text => String(text).split('\r\n').join('\n')

/**
 * Collapse runs of whitespace so a quote that differs only in indentation or spacing is
 * recognized as "the same text, different whitespace" instead of "missing".
 * @param text - any text.
 * @returns the text with every whitespace run reduced to one space and edges trimmed.
 */
export function squash(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

/**
 * Pick the lines of `oldString` worth searching for, longest-first and de-duplicated.
 * A model's quote is usually wrong in the middle and right at the edges, so the most
 * distinctive lines are the best anchors. Short lines are kept: an exact hit on a short
 * heading line (`## Usage`) is the single most useful answer, and dropping it would leave
 * the model with no location at all.
 * @param oldString - the quoted text.
 * @returns the candidate lines, each with its raw and trimmed form.
 */
export function anchorCandidates(oldString) {
  const seen = new Set()
  const out = []
  for (const raw of toLf(oldString).split('\n')) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push({ raw, trimmed })
  }
  // Longest first: a long line is far less likely to collide elsewhere in the file.
  out.sort((left, right) => right.trimmed.length - left.trimmed.length)
  return out
}

/** The anchors long enough to trust a prefix or whitespace comparison with. */
const isDistinctive = anchor => anchor.trimmed.length >= MIN_ANCHOR_CHARS

/**
 * Locate the region of `content` most likely intended by `oldString`.
 *
 * Strategy, cheapest first:
 *  1. a quoted line that exists in the file → report it, and say whether it matches
 *     literally or only after trimming (an indentation difference);
 *  2. no line exists verbatim → pick the file line sharing the longest common prefix with
 *     a quoted line. This is what makes the hint useful when the model paraphrased the
 *     passage: the file usually has a line that STARTS the same way, and showing it
 *     against the model's version names the divergence.
 *
 * Step 1 uses a map, so a quote with thousands of lines costs one pass rather than one
 * scan per line.
 * @param content - the file's current text (LF).
 * @param oldString - the model's quoted text.
 * @returns the located region, or undefined when nothing resembles the quote.
 */
export function locateClosest(content, oldString) {
  const lines = toLf(content).split('\n')
  if (lines.length === 0) return undefined
  const anchors = anchorCandidates(oldString)
  if (anchors.length === 0) return undefined

  // Trimmed line → its first index. Both sides are trimmed, so an indentation-only
  // difference is a hit here, and the raw comparison below classifies it.
  const index = new Map()
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed.length === 0 || index.has(trimmed)) continue
    index.set(trimmed, i)
  }
  for (const anchor of anchors) {
    const at = index.get(anchor.trimmed)
    if (at === undefined) continue
    const kind = lines[at] === anchor.raw ? 'exact' : 'whitespace'
    return { lineIndex: at, actual: lines[at], kind, anchor }
  }

  // Longest common prefix against any distinctive anchor: enough to name the divergence.
  const distinctive = anchors.filter(isDistinctive)
  if (distinctive.length === 0) return undefined
  let best
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line.length < MIN_ANCHOR_CHARS) continue
    for (const anchor of distinctive) {
      const limit = Math.min(line.length, anchor.trimmed.length)
      let shared = 0
      while (shared < limit && line[shared] === anchor.trimmed[shared]) shared++
      if (shared >= MIN_ANCHOR_CHARS && (best === undefined || shared > best.shared)) {
        best = { lineIndex: i, actual: lines[i], kind: 'prefix', shared, anchor: anchor.trimmed }
      }
    }
  }
  return best
}

/**
 * Render the located region as the lines to show, with a few of neighbours.
 * @param content - the file's current text (LF).
 * @param located - the located region.
 * @returns the numbered excerpt as one string.
 */
export function renderExcerpt(content, located) {
  const lines = toLf(content).split('\n')
  const from = Math.max(0, located.lineIndex - CONTEXT_LINES)
  const to = Math.min(lines.length - 1, located.lineIndex + CONTEXT_LINES)
  const width = String(to + 1).length
  const out = []
  for (let i = from; i <= to; i++) {
    const marker = i === located.lineIndex ? '>' : ' '
    out.push(`${marker} ${String(i + 1).padStart(width, ' ')} | ${lines[i]}`)
  }
  return out.join('\n')
}

/**
 * Build the appended explanation for a located region.
 * @param located - the located region.
 * @param content - the file's current text (LF).
 * @param oldString - the model's quoted text.
 * @returns the model-facing explanation.
 */
export function explain(located, content, oldString) {
  const quotedFirst = toLf(oldString).split('\n').find(line => line.trim().length > 0)?.trim() ?? ''
  const head = `The closest region (line ${located.lineIndex + 1}) reads:`
  const excerpt = renderExcerpt(content, located)
  const body = [`${head}`, '```', excerpt, '```']
  if (located.kind === 'exact') {
    body.push(
      'A line of your old_string IS in the file, so the mismatch is in the surrounding '
      + 'lines or the line endings within the quoted block. Quote a smaller region — the '
      + 'exact lines above — rather than the whole passage.',
    )
  } else if (located.kind === 'whitespace') {
    body.push(
      'This line differs from your old_string only in whitespace (indentation, spacing, '
      + 'or line wrapping). Copy the text above verbatim, including its leading whitespace.',
    )
  } else {
    body.push(
      `Your old_string starts the same way${quotedFirst === '' ? '' : ` ("${quotedFirst.slice(0, 60)}")`} but `
      + `diverges. The file reads the line above, not what you quoted — so your old_string `
      + 'was reconstructed from memory rather than copied. Re-read the file and copy the exact '
      + 'text.',
    )
  }
  body.push(
    'If your own earlier edits changed this region after you last read it, read it again '
    + 'first; the file is the authority, not your recollection.',
  )
  return body.join('\n')
}

/**
 * Explain one failed edit given the file's current content.
 * @param oldString - the model's quoted text.
 * @param content - the file's current text, or undefined when it could not be read.
 * @param note - a reason to report instead of an excerpt (too large, unreadable).
 * @returns the appended explanation, or undefined when nothing can be said.
 */
export function diagnose(oldString, content, note) {
  if (note !== undefined) return note
  if (content === undefined) return undefined
  const located = locateClosest(content, oldString)
  if (located === undefined) {
    return 'Nothing in the file resembles your old_string, so it was reconstructed from '
      + 'memory rather than copied. Re-read the file and copy the exact text, quoting a '
      + 'smaller region this time.'
  }
  return explain(located, content, oldString)
}

/**
 * Read the target with a size ceiling, so a failed edit on a huge file stays cheap.
 * @param ctx - the plugin context (for the optional `fs` and `workingDirectory` services).
 * @param exec - the tool execution, for the agent and its working directory.
 * @param filePath - the path the failed edit named.
 * @returns the file text, or a note explaining why it is absent.
 */
export async function readForDiagnosis(ctx, exec, filePath) {
  const fs = ctx.get('fs')
  if (fs === undefined) return { note: 'The file could not be read to locate the mismatch.' }
  // The working-directory service is optional here: without it the provider's own
  // default applies, which is still better than losing the diagnosis entirely.
  const workingDirectory = ctx.get('workingDirectory')
  const cwd = exec.agent === undefined || workingDirectory === undefined
    ? undefined
    : await workingDirectory.ensure(exec.agent, exec.signal)
  const resolveOptions = { ...cwd !== undefined ? { cwd } : {}, signal: exec.signal }
  const target = await fs.resolve(filePath, resolveOptions)
  const info = await fs.stat(target, exec.signal)
  if (info === undefined || info.type !== 'file') {
    return { note: 'That path is not a readable file, so the mismatch could not be located.' }
  }
  if (info.size !== undefined && info.size > MAX_DIAGNOSED_BYTES) {
    return {
      note: `The file is ${Math.round(info.size / 1024)} KiB, too large to search here. `
        + 'Read the region you mean with the read tool (use offset/limit) and copy its exact text.',
    }
  }
  return { content: toLf(await fs.readText(target, exec.signal)) }
}

/**
 * Rewrite one failed `edit` result.
 * @param toolName - the tool the failed call named.
 * @param content - the failure's content blocks.
 * @param explanation - the diagnosis produced by {@link readForDiagnosis} + {@link diagnose}.
 * @returns the replacement blocks, or undefined to leave the result untouched.
 */
export function rewrite(toolName, content, explanation) {
  if (toolName !== EDIT_TOOL) return undefined
  if (!Array.isArray(content) || content.length === 0) return undefined
  const text = content
    .map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('')
  if (!text.includes(SHIPPED_FRAGMENT)) return undefined
  if (text.includes(REWRITTEN_MARKER)) return undefined
  if (explanation === undefined) return undefined
  return [{ type: 'text', text: `${text.trimEnd()}\n\n${explanation}` }]
}

/** The argument field each tool names its target with. */
const PATH_FIELD = { edit: 'file_path', write: 'file_path' }

/**
 * Register the post-execute listener.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    if (downstream.kind !== 'accept') return downstream
    if (!result.isError) return downstream
    if (Object.hasOwn(downstream, 'value')) return downstream
    const blocks = downstream.content ?? result.content
    const toolName = exec.name
    const field = PATH_FIELD[toolName]
    if (field === undefined) return downstream
    const text = (blocks ?? [])
      .map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .join('')
    if (!text.includes(SHIPPED_FRAGMENT)) return downstream

    const args = exec.arguments ?? {}
    const filePath = typeof args[field] === 'string' ? args[field] : undefined
    const oldString = typeof args.old_string === 'string' ? args.old_string : undefined
    if (filePath === undefined || oldString === undefined) return downstream

    let explanation
    try {
      const read = await readForDiagnosis(ctx, exec, filePath)
      explanation = diagnose(oldString, read.content, read.note)
    } catch {
      // A diagnosis is a courtesy: never turn a tool failure into a pipeline failure.
      return downstream
    }
    const replaced = rewrite(toolName, blocks, explanation)
    if (replaced === undefined) return downstream
    return { ...downstream, content: replaced }
  })
}
