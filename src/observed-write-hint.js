/**
 * zcode-observed-write-hint — make a guarded-mutation refusal say the fact the model
 * was missing.
 *
 * ## The measurement
 *
 * 1313 real sessions in this machine's store contain 299 distinct `FS_NOT_OBSERVED`
 * failures (deduplicated by session and path). Classified by what the model had
 * successfully done to that path beforehand:
 *
 * | prior successful contact | failures |
 * |---|---|
 * | a `read` | 28 |
 * | an `edit`/`write` | 58 |
 * | **none — the path was never touched in this session** | **213** |
 *
 * The dominant failure is not "read it and forgot". It is a model writing a path it
 * never looked at: in 89 of 108 first-contact cases the path was not mentioned by any
 * earlier call in the session — no `ls`, no `glob`, nothing. It planned "generate this
 * file" and went straight to `write`.
 *
 * ## Why the shipped sentence does not correct that
 *
 * `tool-fs` normalizes every `FS_NOT_OBSERVED` source to one sentence
 * (`error.ts`): `cannot modify "<path>": file has not been read — read the file, then
 * retry`. For `edit` that is accurate. For `write` the omitted half is the half that
 * matters, because `write` can only reach this code through the provider's
 * guarded-create branch (`fs-local`: `expected?.kind === 'createIfAbsent' && existing`)
 * — the policy resolves "unseen" to `createIfAbsent`, and every other arm of that
 * function raises a different code. So on `write`, `FS_NOT_OBSERVED` **means the file
 * exists**. A refusal that says only "read it first" answers a question the model never
 * asked and withholds the one fact that would have changed its plan.
 *
 * The data agrees that the wording, not the gate, is the gap: after the failure the
 * model recovers by calling `read` in 267 of 299 cases. The instruction is followed —
 * it just arrives already knowing the wrong thing about whether the file existed.
 *
 * ## Why this is a result rewrite and not a pre-execute denial
 *
 * A denial in `tools/pre-execute` would fire before the provider, but the provider
 * already refuses with no side effect, so an earlier denial saves nothing but the
 * wording — and a hand-rolled observation ledger would duplicate
 * `fs-observation-policy`'s private state and could deny a write that policy would
 * allow. Rewriting the model-facing text at `tools/post-execute` gets the same
 * correction with no duplicated state and no new way to block a legitimate call.
 *
 * `postExecute` (`core/tools/src/index.ts`) applies `decision.content` on a failed
 * result — only replacing the `value` of a failure is rejected — so the sentence is
 * exactly what a policy may correct here. The `isError` flag, the error `code`, and the
 * provider's reason all survive; only the trailing explanation is added.
 *
 * @module dsh-zcode-mode/observed-write-hint
 */

export const name = 'zcode-observed-write-hint'

/** Tools whose `FS_NOT_OBSERVED` refusal this module rewrites. */
export const GUARDED_TOOLS = new Set(['edit', 'write'])

/** The shipped sentence, matched by its stable fragment (`tool-fs/src/error.ts`). */
export const SHIPPED_FRAGMENT = 'file has not been read'

/** Marks an already-rewritten result, so a second listener cannot append twice. */
export const REWRITTEN_MARKER = 'bypasses the gate'

/**
 * The explanation appended to a refusal.
 * @param exists - whether the refusal proves the target is on disk (`write` only).
 * @returns the appended sentence.
 */
export function hintFor(exists) {
  return exists
    ? 'The write was refused because that path already exists and no read of it is registered '
      + 'in this session — so this was a blind overwrite, not a create. '
      + 'If you meant to create a new file, pick a path that does not exist; if you meant to '
      + 'replace this one, read it with the read tool first.'
    : 'Read it with the read tool first.'
}

/**
 * Reading through a shell command does not satisfy the gate — `fs/observed` is emitted
 * by the fs tools only. Appended separately because it is true of both tools and is the
 * one retry that would otherwise fail again for a reason the refusal does not mention.
 */
export const SHELL_HINT =
  ' Note that reading it through a shell command (cat, sed, python) bypasses the gate — '
  + 'only the read tool registers the observation.'

/**
 * Rewrite one failed guarded-mutation result.
 * @param toolName - the tool the failed call named.
 * @param content - the failure's content blocks.
 * @returns the replacement blocks, or undefined to leave the result untouched.
 */
export function rewrite(toolName, content) {
  if (!GUARDED_TOOLS.has(toolName)) return undefined
  if (!Array.isArray(content) || content.length === 0) return undefined
  const text = content.map(block => block?.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
  if (!text.includes(SHIPPED_FRAGMENT)) return undefined
  if (text.includes(REWRITTEN_MARKER)) return undefined
  const exists = toolName === 'write'
  return [{ type: 'text', text: `${text.trimEnd()} ${hintFor(exists)}${SHELL_HINT}` }]
}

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
    const replaced = rewrite(exec.name, downstream.content ?? result.content)
    if (replaced === undefined) return downstream
    return { ...downstream, content: replaced }
  })
}
