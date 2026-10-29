/**
 * zcode-shell-hint — correct the one sentence in the shipped `tool:bash` prompt
 * section that contradicts the tool's own renderer.
 *
 * The shipped section reads:
 *
 *   "Check the [exit code: N] marker on every bash result; investigate failures
 *    before moving on."          (`packages/shell/tool-bash/src/index.ts`, `apply`)
 *
 * The renderer disagrees. `renderResult` pushes that marker only when the exit is
 * non-zero (`render.ts`: `else if (result.exitCode !== 0)`) and returns the bare body
 * otherwise. So a model that takes the section literally reads a clean, successful
 * command as a result whose marker went missing — and a live session in this
 * repository shows exactly that shape: stdout `BBB\nline2\nline3` with no marker
 * anywhere, from a command that exited 0.
 *
 * The persona already states the correct rule (`text/persona.md`, `# Verifying before
 * reporting`), but the persona and this section are both in the prompt, and the
 * section is the more specific one — a model resolving the two cannot tell which
 * wins. Two contradictory statements about the same marker are worse than either
 * alone, so this REWRITES the shipped section rather than adding a third voice.
 *
 * Why not `systemPrompt.section()`: shadowing is real (a scoped registration beats a
 * global one of the same name), but it cannot be used from a bundle row. Every row of
 * one preset mounts under a single `createScope` key
 * (`agent-preset-registry`: `activate` → one scope → `mountPreset`), so `tool-bash`
 * and this row land in the SAME layer, and a duplicate name in one layer throws
 * `prompt section "tool:bash" is already registered` instead of replacing. Verified
 * against the real service in `scripts/unit-shadow.mjs`.
 *
 * What works instead is the `system-prompt/assemble` waterfall
 * (`core/system-prompt/src/index.ts`): every listener receives the built assembly,
 * the returned value is authoritative, and dispatch is scope-filtered
 * (`scopeTarget`), so a listener registered in this preset sees only this preset's
 * assemblies. That is the one hook that can change text another row contributed.
 *
 * Mount-awareness follows the shipped sections' own idiom
 * (`fs/tool-fs/src/read.ts` does the same for `tool:read`): the rewrite applies only
 * when `bash` is visible in the assembly's own tool set, and an assembly without
 * `bash` — or without a `tool:bash` section at all — passes through untouched.
 */

export const name = 'zcode-shell-hint'

/** The section this module rewrites. */
export const SECTION_NAME = 'tool:bash'

/**
 * Replacement text. Keeps the shipped instruction as the first sentence, because it
 * is still correct, and adds the half that was missing — the half whose absence let a
 * successful result read as a lost exit code.
 */
export const SECTION_TEXT =
  'Check the [exit code: N] marker on every bash result; investigate failures before moving on. '
  + 'Only a non-zero exit produces that marker — a clean result carries none, so a missing '
  + 'marker means success, not a lost exit code.'

/**
 * Rewrite the `tool:bash` section text in one assembly.
 * @param assembly - the assembly under construction; not mutated.
 * @param bashVisible - whether `bash` is in this assembly's tool set.
 * @returns the assembly with the section text replaced, or the input unchanged.
 */
export function rewrite(assembly, bashVisible) {
  if (!bashVisible) return assembly
  if (!Array.isArray(assembly?.sections)) return assembly
  let changed = false
  const sections = assembly.sections.map((section) => {
    if (section.name !== SECTION_NAME || section.text === SECTION_TEXT) return section
    changed = true
    return { ...section, text: SECTION_TEXT }
  })
  return changed ? { ...assembly, sections } : assembly
}

/**
 * Register the assemble listener.
 * @param ctx - the plugin context; its scope decides which presets are affected.
 */
export function apply(ctx) {
  ctx.inject(['systemPrompt', 'tools'], scope => {
    // `scope` here is the preset's scoped context, so this listener is tagged with the
    // preset key and receives only that preset's assemblies.
    scope.on('system-prompt/assemble', async (assembly, context, next) => {
      const downstream = await next()
      const key = context?.scope
      const visible = scope.tools.get('bash', key) !== undefined
        || downstream.tools?.some(tool => tool.name === 'bash') === true
      return rewrite(downstream, visible)
    })
  })
}
