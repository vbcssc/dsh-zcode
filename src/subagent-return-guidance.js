/**
 * zcode-subagent-return-guidance — tell the model what to do the moment a
 * delegation is accepted, at the point where it decides its next action.
 *
 * The problem this exists for is positional, not rhetorical. A delegation tool
 * returns almost nothing to the model: `tool-subagent` renders exactly
 * `started subagent <id>` (`packages/subagent/tool-subagent/src/index.ts`, the
 * `output.render` arm). Everything the model knows about waiting comes from the
 * system prompt, which is written far from the decision and competes with every
 * other instruction in it. Observed behaviour on a live run: the model calls the
 * delegation tool, then `bash sleep`, then `list_agents`, until the settlement
 * notice happens to arrive — six out of six runs, across six successively
 * sharpened persona paragraphs.
 *
 * ZCode closes the same gap the same way, and not by being persuasive: its Agent
 * tool *result text* ends with an instruction to stop (`apps/zcode-cli/packages/
 * core/src/tool/handlers/agent.ts`, the `async_launched` branch: "Briefly tell
 * the user what you launched and end your response. Do not generate any other
 * text - agent results will arrive in a subsequent message."). Its siblings do
 * the same for workflow runs, and the comment above one of them records the same
 * failure this module addresses: "模型拿到 backgrounded 输出后立刻用 TaskOutput
 * 阻塞等待，把异步 run 变成了同步等待——文案必须显式劝阻默认轮询".
 *
 * Mechanism: one `tools/post-execute` listener. That waterfall may accept a
 * result with replaced `content` (`packages/core/tools/src/index.ts`,
 * `PostToolDecision`), and the replacement is what the model reads next, so the
 * guidance lands inside the very turn it governs. The decision is deliberately
 * conservative — only a successful activation result from a delegation tool is
 * touched — so a failed delegation, a non-delegation tool, or another listener's
 * block passes through unchanged.
 *
 * Why not `tools/pre-execute` and a deny. That would need to recognise "this
 * shell call is a pure wait" from command text, which is semantic judgement a
 * deterministic check should not fake (README boundary 4). Post-execute needs no
 * such guess: the delegation call itself is unambiguous.
 *
 * @module dsh-zcode-mode/subagent-return-guidance
 */

import z from '@deepseek-ai/schemastery'

/** Cordis plugin name. */
export const name = 'zcode-subagent-return-guidance'

/**
 * Tools whose successful activation result carries the guidance.
 *
 * Named by tool name rather than by inspecting the result shape alone: a
 * `run_in_background`-style future tool could return a similar object without
 * being a child the parent's turn should end for. `subagent` and `subagent_fork`
 * are the shipped rows; the two `subagent_*` names are this bundle's.
 */
export const DELEGATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'subagent_explore',
  'subagent_general',
])

/** Plugin config. `enabled: false` leaves delegation results exactly as shipped. */
export const Config = z.object({
  enabled: z.boolean().default(true),
})

/**
 * Whether a successful result is a delegation activation carrying a child id.
 * @param {unknown} value the committed result value
 * @returns {string | undefined} the child id, or undefined for any other shape
 */
export function activationIdOf(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (value.kind !== 'activation') return undefined
  return typeof value.subagentId === 'string' && value.subagentId.length > 0
    ? value.subagentId
    : undefined
}

/**
 * The guidance appended to the delegation result. Written as imperative next
 * actions, in the order the model will consider them, and it names the exact
 * commands the observed failure reached for — `sleep` and `list_agents` — because
 * a prohibition that does not name the substitute gets re-derived.
 * @param {string} childId the child the parent just started
 * @returns {string} model-facing text
 */
export function guidanceText(childId) {
  return "The child runs independently of this turn. Work on something that does not depend on it, "
    + 'or end the turn now: state in one line what you started and that you will report its result '
    + 'when it arrives, then stop. Do not run `sleep`, do not poll `list_agents`, and do not wait '
    + `for ${childId} in any command — none of them can observe a child, and a wait only delays the `
    + "same answer. Ending the turn loses nothing: the runtime delivers the child's closing message "
    + 'to you as a new user message that reopens your turn, whether you had stopped or were idle.'
}

/**
 * Append the guidance to a delegation result's content, preserving everything
 * already there (the shipped `started subagent <id>` line stays visible).
 * @param {Array<{ type: string, text?: string }>} content the accepted content blocks
 * @param {string} childId the child id
 * @returns {Array<{ type: string, text: string }>} content plus one text block
 */
export function withGuidance(content, childId) {
  return [...content, { type: 'text', text: `\n${guidanceText(childId)}` }]
}

/**
 * Register the post-execute listener.
 * @param {import('@deepseek-ai/cordis').Context} ctx the plugin context
 * @param {typeof Config} config resolved config
 */
export function apply(ctx, config) {
  if (!config.enabled) return
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    // A block already turned the call into an error; its feedback is the guidance.
    if (downstream.kind !== 'accept') return downstream
    if (result.isError) return downstream
    if (!DELEGATION_TOOLS.has(exec.name)) return downstream
    const childId = activationIdOf(result.value)
    if (childId === undefined) return downstream
    // `PostToolDecision` rejects an accept that carries both `value` and `content`
    // (`tools/src/index.ts`, postExecute), so a downstream listener that replaced
    // the value keeps its own result; we only add the model-facing text to an
    // otherwise plain accept.
    if (Object.hasOwn(downstream, 'value')) return downstream
    const content = withGuidance(downstream.content ?? result.content, childId)
    return { ...downstream, content }
  })
}
