/**
 * content-tool.mjs — the content-block tool fixture dsh-tools used to ship.
 *
 * 0.2.1 exported `defineContentToolFixture` from `@deepseek-ai/dsh-tools`. The 0.2.2
 * refactor (`separate scoped executors from tool registration`) deleted
 * `packages/core/tools/src/testing.ts` together with that re-export, so the e2e gates
 * lost their stand-in tools. The helper was twelve lines over `defineTool`: a tool
 * whose canonical value IS the content blocks it renders. This is the same shape
 * re-expressed against the public `defineTool`, so a fixture still settles to exactly
 * the text the runtime reads.
 *
 * It stays a fixture on purpose: product tools declare domain-owned DTOs, and the
 * `array of json` output contract is acceptable here only because nothing but the
 * test reads the value.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

const CONTENT_VALUE_SCHEMA = { type: 'array', items: { type: 'json' } }

/**
 * Define a stand-in tool whose canonical value is its rendered content.
 * @param options - ordinary `defineTool` fields plus a content-producing `execute`.
 * @returns a registry-ready definition with an explicit JSON-array output contract.
 */
export function contentTool(options) {
  const execute = options.execute
  return defineTool({
    ...options,
    output: { schema: CONTENT_VALUE_SCHEMA, render: (_args, value) => value },
    execute,
  })
}
