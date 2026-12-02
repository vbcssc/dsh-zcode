#!/usr/bin/env node
/**
 * make-preset.mjs — the ONLY writer of `cordis.patch.yml`.
 *
 * Source of truth is `text/persona.md` (and, from stage 3, `text/personas/*.md`).
 * Never hand-edit the generated patch: a hand edit is silently overwritten by the
 * next run, and `doctor.mjs` reports it as drift.
 *
 * Why the plugin list is derived rather than vendored. The bundle-patch format has
 * no inheritance and no deep merge, and a preset row's `config.plugins` is an
 * all-or-nothing field, so a preset that wants standard's tools must carry the
 * whole child list. Copying it by hand drifts the moment the shipped standard
 * changes. This script reads the shipped
 * `packages/bundle/web-app/presets/standard.patch.yml` from a dsh checkout, replaces the
 * persona `prefix:` line and the two shell `disabled:` gates, and proves each change was
 * confined to those lines by folding it back and comparing byte for byte. The source
 * file's SHA-256 and the dsh commit are recorded in the header so `doctor.mjs` can later
 * tell whether upstream moved.
 *
 * The transform is deliberately textual, not a YAML round-trip: the child list
 * carries `!!js` loader tags, and re-emitting them through a generic YAML
 * serializer is how expressions get mangled into inert strings.
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  delegationRows as layerDelegationRows,
  topRows as layerTopRows,
} from './layers.mjs'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const PERSONA_FILE = join(ROOT, 'text', 'persona.md')
export const PRESET_PATH = join(ROOT, 'cordis.patch.yml')
/** The tool names a live standard boot mounted, recorded by `verify-mount.mjs`. */
export const ROSTER_FILE = join(ROOT, 'scripts', 'roster.standard.json')
export const STANDARD_RELATIVE = 'packages/bundle/web-app/presets/standard.patch.yml'
/**
 * The installed 0.2.1 layout: the web bundle was renamed from `dsh-bundle-web-app` to
 * `dsh-web-app`, so the shipped standard lives at a shallower path than the checkout's.
 */
export const STANDARD_INSTALLED_RELATIVE = 'presets/standard.patch.yml'

/** Preset identity this bundle contributes; the child list stays standard's. */
export const PRESET = {
  rowId: 'preset-zcode',
  id: 'zcode',
  order: 6,
  name: 'ZCode 模式',
  description: '标准工具集之上的 ZCode 形状：身份与行为约束 persona、处境注入、具名子代理；不改动 Harness 源码。',
}

/**
 * Locate the shipped standard preset to derive from.
 *
 * Two layouts exist: a source checkout (`packages/bundle/web-app/presets/...`) and an
 * installed tree (`@deepseek-ai/dsh-web-app/presets/...`). `$DSH_STANDARD_FILE` names
 * the file outright, which is how the gates derive from the version the user actually
 * runs — a preset copied from an older checkout silently drops tools the installation
 * mounts (`schedule_*` arrived in 0.2.1 that way).
 * @returns the preset file and the directory quoted in the generated header.
 */
export function standardSource() {
  const explicit = process.env.DSH_STANDARD_FILE
  if (explicit !== undefined && explicit !== '') {
    if (!existsSync(explicit)) throw new Error(`DSH_STANDARD_FILE does not exist: ${explicit}`)
    return { repo: dirname(explicit), file: explicit }
  }
  const repo = process.env.DSH_REPO
    ?? resolve(ROOT, '..', 'deepseek-harness')
  const checkout = join(repo, STANDARD_RELATIVE)
  if (existsSync(checkout)) return { repo, file: checkout }
  const installed = join(repo, STANDARD_INSTALLED_RELATIVE)
  if (existsSync(installed)) return { repo, file: installed }
  throw new Error(
    `standard preset not found at ${checkout} or ${installed} — set DSH_REPO to a dsh checkout `
    + 'or DSH_STANDARD_FILE to the installed presets/standard.patch.yml',
  )
}

/** The `config.plugins` child-list text of the shipped standard row, verbatim. */
export function standardPlugins(source) {
  const lines = source.split('\n')
  const start = lines.findIndex(line => line === '        plugins:')
  if (start === -1) throw new Error('shipped standard row has no `plugins:` key at the expected indent')
  const body = lines.slice(start + 1)
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop()
  if (body.length === 0) throw new Error('shipped standard `plugins:` block is empty')
  if (body.some(line => line.length > 0 && !line.startsWith('          '))) {
    throw new Error('shipped standard child list is not uniformly indented at 10 spaces')
  }
  return body.join('\n')
}

/**
 * The shell gates this mode demands. The shipped standard mounts `tool-bash` only off
 * win32 and `tool-pwsh` only on it; the user's local Git Bash setup reverses that for
 * `standard-gitbash` by flipping exactly these two conditions. The mode adopts the
 * flipped form as literals: `bash` on every platform, `pwsh` on none. Off win32 this
 * equals shipped standard's behavior; on win32 the bash executor comes from the
 * profile's Git Bash bundle (`dsh-git-bash` or equivalent), which INSTALL requires.
 */
export const SHELL_GATE = {
  'tool-bash': 'false',
  'tool-pwsh': 'true',
}

/**
 * Shipped tool rows this mode mounts nowhere.
 *
 * `tool-schedule` registers `schedule_create`/`schedule_list`/`schedule_update`/
 * `schedule_delete` against the host `schedule` service. Their definitions occupy
 * prompt space on every request, and this mode has no scheduled follow-up workflow,
 * so the row carries `disabled: true` — the same gate form {@link SHELL_GATE} uses.
 * The row itself stays restated: dropping it would make the child list diverge from
 * standard's in a way the id-set check cannot tell from upstream drift.
 */
export const DISABLED_TOOLS = ['tool-schedule']

/**
 * The model-facing tool names each disabled or forced-off row registers, as of the installed dsh.
 *
 * `verify-mount.mjs` proves the live preset's tool set equals standard's plus the
 * named subagents minus these names, so a row that stops registering (or starts
 * registering) a tool turns that gate red instead of silently changing the roster.
 */
export const DISABLED_TOOL_NAMES = {
  'tool-schedule': ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'],
  'tool-plugin-manager': ['plugin_manager'],
}

/**
 * Add `disabled: true` to shipped tool rows named in {@link DISABLED_TOOLS}.
 * @param plugins - the shipped child list.
 * @returns the patched list and the exact lines added, for the proof step.
 * @throws when a row is missing, misses its id/name pair, or already carries a gate.
 */
export function disableToolRows(plugins, ids = DISABLED_TOOLS) {
  const added = []
  let patched = plugins
  for (const id of ids) {
    const row = patched.match(new RegExp(`^ {10}- id: ${id}\\n {12}name: [^\\n]*\\n`, 'm'))?.[0]
    if (row === undefined) {
      throw new Error(`standard child row \`${id}\` not found in its id/name form`)
    }
    const after = patched.slice(patched.indexOf(row) + row.length)
    if (after.startsWith('            disabled:')) {
      throw new Error(`standard child row \`${id}\` already carries a disabled gate; set it there instead`)
    }
    const line = '            disabled: true\n'
    const next = patched.replace(row, `${row}${line}`)
    if (next.length !== patched.length + line.length) {
      throw new Error(`disabling \`${id}\` touched bytes outside its id/name rows`)
    }
    patched = next
    added.push(line.trimEnd())
  }
  return { patched, added }
}

/**
 * The rows this bundle pins off although standard leaves them conditionally mountable.
 *
 * Standard ships `tool-plugin-manager` as a `profileContext` test, so the
 * `plugin_manager` tool mounts in every profile launch — including a curated mode. Its
 * operations rewrite this profile's own composition, which no persona here asks for.
 */
export const FORCED_OFF_ROWS = ['tool-plugin-manager']

/**
 * Rewrite each {@link FORCED_OFF_ROWS} row's `disabled:` line to a literal `true`.
 *
 * {@link disableToolRows} adds a gate where standard has none; this replaces one that is
 * already there. A row without a `disabled:` line throws, because the rewrite would
 * otherwise leave the conditional gate in place and pass silently.
 * @param plugins - the shipped child list.
 * @param ids - row ids to force off; defaults to {@link FORCED_OFF_ROWS}.
 * @returns the patched list and the exact before/after lines, for the proof step.
 * @throws when a row is missing or carries no `disabled:` line.
 */
export function forceOffRows(plugins, ids = FORCED_OFF_ROWS) {
  const substitutions = []
  let patched = plugins
  for (const id of ids) {
    const row = patched.match(new RegExp(`^ {10}- id: ${id}\\n {12}name: [^\\n]*\\n`, 'm'))?.[0]
    if (row === undefined) {
      throw new Error(`standard child row \`${id}\` not found in its id/name form`)
    }
    const at = patched.indexOf(row) + row.length
    const gate = patched.slice(at).match(/^ {12}disabled: ([^\n]*)\n/)
    if (gate === null) {
      throw new Error(`standard child row \`${id}\` carries no disabled gate to rewrite`)
    }
    if (gate[1] === 'true') continue
    const next = '            disabled: true\n'
    patched = patched.slice(0, at) + next + patched.slice(at + gate[0].length)
    const rewritten = patched.match(new RegExp(`^ {10}- id: ${id}\\n {12}name: [^\\n]*\\n {12}disabled: true\\n`, 'm'))
    if (rewritten === null) throw new Error(`rewriting \`${id}\` did not land on its own row`)
    substitutions.push({ original: gate[0], patched: next })
  }
  return { patched, substitutions }
}
/**
 * Replace the two shell rows' `disabled:` lines with {@link SHELL_GATE}'s values.
 * @param plugins - the shipped child list.
 * @returns the patched list and the exact before/after lines, for the proof step.
 */
export function invertShellGating(plugins) {
  const substitutions = []
  let current = plugins
  for (const [id, value] of Object.entries(SHELL_GATE)) {
    const pattern = new RegExp(`^ {10}- id: ${id}\\n {12}name: [^\\n]*\\n {12}disabled: [^\\n]*$`, 'm')
    const original = current.match(pattern)?.[0]
    if (original === undefined) {
      throw new Error(`standard shell row \`${id}\` not found in its three-line form (id, name, disabled)`)
    }
    const patched = original.replace(/disabled: .*$/, `disabled: ${value}`)
    current = current.replace(original, patched)
    substitutions.push({ original, patched })
  }
  return { patched: current, substitutions }
}

/**
 * Instruction files this mode loads beyond shipped standard's `AGENTS.md`/`CLAUDE.md`.
 *
 * The key REPLACES the default candidate list rather than extending it, so the shipped
 * pair must be restated; dropping them would silently stop `AGENTS.md` loading.
 *
 * `README.md` is deliberately absent. The released 0.2.1 `agent-instructions` stats each
 * candidate under exactly the spelling it is given, so naming it here is what makes a
 * repository README land in context — and a README is written for people browsing the
 * repository, not as instructions that govern how an agent works. Loading it spends the
 * first turns of every session on prose the agent cannot act on, and on a repository whose
 * README is large it crowds out the files that do carry the rules.
 */
export const EXTRA_INSTRUCTION_CANDIDATES = ['AGENTS.md', 'CLAUDE.md']

/**
 * Rewrite the `agent-instructions` row's candidate list.
 *
 * The row carries no `instructionFileCandidates` in shipped standard, so the list is
 * inserted under `maxBytes`; a source preset that already names it has its line
 * replaced instead, which keeps the transform total over both layouts.
 * @param plugins - the shipped child list.
 * @returns the patched list and the exact inserted/replaced lines, for the proof step.
 * @throws when the row or its `maxBytes` anchor is missing, or the rewrite touches
 *   bytes outside the candidate line.
 */
export function addInstructionCandidates(plugins, candidates = EXTRA_INSTRUCTION_CANDIDATES) {
  const start = plugins.search(/^ {10}- id: agent-instructions$/m)
  if (start === -1) throw new Error('standard child row `agent-instructions` not found')
  // The row spans to the next sibling at the same indent; `config:` and its keys sit
  // deeper, so a shallower-indent match must end the slice.
  const rows = [...plugins.matchAll(/^ {10}- id: \S+$/gm)].map(match => match.index)
  const end = rows.find(index => index > start) ?? plugins.length
  const row = plugins.slice(start, end)
  const anchor = row.match(/^ {14}maxBytes: [^\n]*$/m)?.[0]
  if (anchor === undefined) throw new Error('`agent-instructions` row has no `maxBytes` line to anchor at')
  const indent = ' '.repeat(14)
  const rendered = candidates.map(candidate => `${indent}  - '${candidate}'`)
  const existing = row.match(/^ {14}instructionFileCandidates:\n(?: {16}- [^\n]*\n)*/m)?.[0]
    ?? row.match(/^ {14}instructionFileCandidates: [^\n]*$/m)?.[0]
  const replacement = `${indent}instructionFileCandidates:\n${rendered.join('\n')}`
  const patched = existing === undefined
    ? plugins.replace(anchor, `${anchor}\n${replacement}`)
    : plugins.replace(`${existing}`, replacement)
  const expected = existing === undefined
    ? plugins.length + replacement.length + 1
    : plugins.length - existing.length + replacement.length
  if (patched.length !== expected) {
    throw new Error('instruction candidate rewrite touched bytes outside its config lines')
  }
  return { patched, replacement }
}

/**
 * Drop the persona `suffix:` line that the shipped standard carries.
 *
 * DSH 0.2.1 removed the loop's built-in `cwd` prompt variable, so a `{{cwd}}`
 * reference fails prompt assembly before any model request. The current-directory
 * fact now arrives as a required runtime context from the working-directory service,
 * which makes the suffix redundant as well as fatal. The source preset on a 0.2.1
 * checkout no longer contains the line; this also covers deriving from an older one.
 * @param plugins - the shipped child list.
 * @returns the list without a persona `suffix` line, and the line that was removed.
 */
export function dropPersonaSuffix(plugins) {
  const line = plugins.match(/^(\s+)suffix: [^\n]*\{\{cwd\}\}[^\n]*$/m)?.[0]
  if (line === undefined) return { patched: plugins, removed: '' }
  return { patched: plugins.replace(`${line}\n`, ''), removed: line }
}

/**
 * Replace the persona `prefix:` line with a block scalar of the persona text.
 * @returns the patched child list and the block scalar that replaced the line.
 */
export function swapPersonaPrefix(plugins, persona) {
  const matches = plugins.match(/^(\s+)prefix: (.*)$/gm)
  if (matches === null || matches.length !== 1) {
    throw new Error(`expected exactly one persona prefix line, found ${matches?.length ?? 0}`)
  }
  const originalLine = matches[0]
  const indent = originalLine.slice(0, originalLine.indexOf('prefix:'))
  const body = persona.replace(/\s+$/, '').split('\n').map(line => `${indent}  ${line}`).join('\n')
  const block = `${indent}prefix: |-\n${body}`
  return { patched: plugins.replace(originalLine, block), originalLine, block }
}

/**
 * Insert rows inside the `delegation` group, after its last shipped child.
 * @returns the patched text and the exact inserted text (for the proof step).
 */
export function insertDelegationRows(plugins, rows) {
  if (rows.length === 0) return { patched: plugins, inserted: '' }
  const anchor = /^          - id: tool-ask-user$/m
  const at = plugins.search(anchor)
  if (at === -1) throw new Error('delegation insertion anchor `- id: tool-ask-user` not found')
  // Prove the anchor is inside the delegation group: the nearest preceding
  // indent-10 row must be it. Anything else means the shipped layout moved.
  const before = plugins.slice(0, at)
  const owners = before.match(/^ {10}- id: (\S+)$/gm)
  const owner = owners?.[owners.length - 1]?.match(/- id: (\S+)/)?.[1]
  if (owner !== 'delegation') {
    throw new Error(`delegation anchor resolves inside group "${owner ?? 'none'}", expected "delegation"`)
  }
  const inserted = rows.join('\n') + '\n'
  return { patched: `${plugins.slice(0, at)}${inserted}${plugins.slice(at)}`, inserted }
}

/** Append top-level rows (indent 10) after the restated standard child list. */
export function appendTopRows(plugins, rows) {
  if (rows.length === 0) return { patched: plugins, appended: '' }
  // The separating newline belongs to `appended` so the inverse operation in
  // `render` — dropping exactly `appended` from the tail — recovers the input.
  const appended = `\n${rows.join('\n')}\n`
  return { patched: `${plugins}${appended}`, appended }
}

/**
 * The compaction engine this mode mounts in place of the shipped `compaction-basic`.
 *
 * `dsh-compaction-accumulative` keeps every earlier checkpoint instead of rewriting
 * the previous summary, and collapses only when its accumulation budget or checkpoint
 * count is exhausted. It registers the same `/compact` command name, so the shipped
 * `command-compact` row must go with it — two rows claiming `/compact` fail the second
 * registration outright.
 *
 * The value is the profile package name, not a path: `dsh plugin add` links it into the
 * profile, and bare names resolve through the profile's dependency table.
 */
export const COMPACTION_ENGINE_ROW = {
  id: 'compaction-accumulative',
  name: 'dsh-compaction-accumulative',
  config: [
    'accumulationRatio: 0.15',
    'maxCheckpoints: 4',
    // 链条版提示词：完整性目标是「读更早的 checkpoint 加上这一份就能继续」，并在
    // 压缩模式为合并时要求吸收区间内的旧 checkpoint。九段式原版是给单点压缩写的，
    // 累积下会让每份 checkpoint 都重述整个项目。
    'summaryDetail: claude-zh-chain',
  ],
}

/**
 * Replace the shipped compaction rows with the accumulative engine.
 *
 * Swaps `compaction-basic` for {@link COMPACTION_ENGINE_ROW} and drops
 * `command-compact`, inside the `compaction` group only. The group keeps its
 * `isolate: { compaction: true }`, so the engine still owns a realm of its own, and
 * `tool-result-pruner` is untouched: output pruning is independent of the summary
 * strategy.
 *
 * Both rows are matched in their generated four-line form, and the result is checked to
 * differ from the input by exactly those bytes — a shipped-layout change throws instead
 * of producing a preset that quietly still runs `compaction-basic`.
 * @param plugins - the shipped child list.
 * @returns the patched list and the removed/replacement text, for the proof step.
 * @throws when either row is missing, or the rewrite touches bytes outside them.
 */
export function swapCompactionEngine(plugins) {
  const basic = plugins.match(/^ {14}- id: compaction-basic\n {16}name: [^\n]*$/m)?.[0]
  if (basic === undefined) {
    throw new Error('shipped compaction row `compaction-basic` not found in its two-line form (id, name)')
  }
  const command = plugins.match(/^ {14}- id: command-compact\n {16}name: [^\n]*$/m)?.[0]
  if (command === undefined) {
    throw new Error('shipped compaction row `command-compact` not found in its two-line form (id, name)')
  }
  const row = { ...COMPACTION_ENGINE_ROW }
  const engine = [
    `              - id: ${row.id}`,
    `                name: '${row.name}'`,
    '                config:',
    ...row.config.map(line => `                  ${line}`),
  ].join('\n')
  // Remove the command row together with its own trailing newline, so no blank line is
  // left between the engine row and the next sibling.
  const current = plugins.replace(basic, engine).replace(`${command}\n`, '')
  return { patched: current, removed: [basic, command], engine }
}

/** One line of provenance for the generated header. */
function revisionOf(repo) {
  try {
    return execFileSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

/**
 * Drop `tool-subagent` config keys DSH 0.2.1 removed.
 *
 * `backgroundMode` and `enableRunInBackground` are gone from the schema. Schemastery
 * keeps undeclared keys (`merge(result, data)`), so a leftover value reaches `apply()`
 * as dead configuration rather than a startup error — which is worse for a preset
 * because it silently promises behaviour the runtime no longer has. A 0.2.1 source
 * preset no longer carries them; this also covers deriving from an older checkout.
 * @param plugins - the shipped child list.
 * @returns the list without the retired keys, and the lines that were removed.
 */
export function dropRetiredSubagentKeys(plugins) {
  const removed = []
  const patched = plugins.replace(/^ {18}(backgroundMode|enableRunInBackground): [^\n]*\n/gm, (line) => {
    removed.push(line.trimEnd())
    return ''
  })
  return { patched, removed }
}

/**
 * Render the whole bundle patch.
 * @param parts - the shipped child list, the persona text, the extra row groups,
 *   the upstream source text and its checkout.
 * @returns the patch file content.
 * @throws when a change reaches bytes outside what this bundle is allowed to touch.
 */
export function render({ plugins, persona, delegationRows = [], topRows = [], sourceText, sourceFile, repo }) {
  const { patched: withoutSuffix, removed: suffixLine } = dropPersonaSuffix(plugins)
  const { patched: source } = dropRetiredSubagentKeys(withoutSuffix)
  const { patched: withDisabledTools } = disableToolRows(source)
  const { patched: withForcedOff, substitutions: forcedOff } = forceOffRows(withDisabledTools)
  const forcedDelta = forcedOff.reduce((n, s) => n + s.patched.length - s.original.length, 0)
  if (withForcedOff.length - withDisabledTools.length !== forcedDelta) {
    throw new Error('forced-off substitution changed the list length outside the gated lines')
  }
  const { patched: swapped, block } = swapPersonaPrefix(withForcedOff, persona)
  if (swapped.replace(block, withForcedOff.match(/^(\s+)prefix: (.*)$/m)[0]) !== withForcedOff) {
    throw new Error('persona substitution touched bytes outside the prefix line')
  }
  const { patched: withShell, substitutions } = invertShellGating(swapped)
  let folded = withShell
  for (const { original, patched } of substitutions) folded = folded.replace(patched, original)
  if (folded !== swapped) {
    throw new Error('shell gate substitution touched bytes outside the disabled lines')
  }
  const { patched: withCandidates, replacement } = addInstructionCandidates(withShell)
  if (!withCandidates.includes(replacement)) {
    throw new Error('instruction candidate rewrite did not land in the rendered list')
  }
  const { patched: withEngine, removed: engineRows, engine } = swapCompactionEngine(withCandidates)
  if (!withEngine.includes(engine)) {
    throw new Error('compaction engine swap did not land in the rendered list')
  }
  if (withEngine.includes(engineRows[1])) {
    throw new Error('compaction engine swap left `command-compact` in the rendered list')
  }
  // The only permitted difference: the engine row replaces `compaction-basic`, and
  // `command-compact` (plus its newline) is gone. Reconstructing the input from the output
  // must therefore reproduce it exactly.
  const reverted = withEngine.replace(engine, engineRows[0])
  const anchor = reverted.indexOf(engineRows[0]) + engineRows[0].length
  const expected = `${reverted.slice(0, anchor)}\n${engineRows[1]}${reverted.slice(anchor)}`
  if (expected !== withCandidates) {
    throw new Error('compaction engine swap touched bytes outside the two replaced rows')
  }
  const { patched: withDelegation, inserted } = insertDelegationRows(withEngine, delegationRows)
  if (inserted.length > 0 && withDelegation.replace(inserted, '') !== withEngine) {
    throw new Error('delegation insertion touched bytes outside the inserted rows')
  }
  const { patched, appended } = appendTopRows(withDelegation, topRows)
  if (appended.length > 0 && patched.slice(0, patched.length - appended.length) !== withDelegation) {
    throw new Error('top-level append touched bytes outside the appended rows')
  }
  const countJs = text => (text.match(/!!js/g) || []).length
  const removedJs = [...substitutions, ...forcedOff]
    .reduce((sum, s) => sum + countJs(s.original) - countJs(s.patched), 0)
  const expectedTags = countJs(source) - removedJs + countJs(delegationRows.join('\n')) + countJs(topRows.join('\n'))
  if (countJs(withDelegation) !== expectedTags) {
    throw new Error(`loader tag count changed: expected ${expectedTags} (standard's ${countJs(source)} plus this bundle's rows), found ${countJs(withDelegation)}`)
  }
  const ids = (text, indent) => [...text.matchAll(new RegExp(`^ {${indent}}- id: (\\S+)$`, 'gm'))].map(m => m[1])
  if (ids(withDelegation, 10).join(',') !== ids(source, 10).join(',')) {
    throw new Error('top-level child row ids changed; only the persona text, the tool gates, and appended rows may differ')
  }
  const sha = createHash('sha256').update(sourceText).digest('hex')
  const personaChars = persona.replace(/\s+$/, '').length
  return [
    '# GENERATED — do not hand-edit. The only writer is `npm run preset`',
    `#   persona text : text/persona.md (${personaChars} chars)`,
    `#   derived from : ${basename(sourceFile)} @ ${repo} (r${revisionOf(repo)})`,
    `#   source sha256: ${sha}`,
    '#',
    '# The child list is standard\'s list with these changes: the persona',
    '# `prefix:` line carries the persona text, the two shell `disabled:` gates are',
    '# inverted (bash mounted on every platform, pwsh on none — see SHELL_GATE), the',
    `# ${DISABLED_TOOLS.join(', ')} is disabled (see DISABLED_TOOLS),`,
    `# ${FORCED_OFF_ROWS.join(', ')} is forced off against standard's conditional gate (see FORCED_OFF_ROWS),`,
    '# the named subagent rows are inserted inside',
    '# the delegation group, and this bundle\'s own plugin rows are appended at the end.',
    '# The bundle-patch format offers no inheritance and no deep merge, so the whole list',
    '# must be restated here.',
    '#',
    '# Each named subagent is a plain tool-subagent row with no `agentPreset`: DSH 0.2.1',
    '# removed `persona`/`toolFilter` and a child preset REPLACES the parent inheritance',
    '# rather than extending it, so a delegating child joins the parent preset and gets',
    '# its full tool set, its persona, and the `send_message` return channel.',
    '- insert:',
    `    - id: ${PRESET.rowId}`,
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    `        id: ${PRESET.id}`,
    `        order: ${PRESET.order}`,
    `        name: '${PRESET.name}'`,
    `        description: '${PRESET.description}'`,
    '        plugins:',
    patched,
    '',
  ].join('\n')
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)
if (isMain) {
  const persona = readFileSync(PERSONA_FILE, 'utf8')
  if (persona.trim().length === 0) throw new Error('text/persona.md is empty')
  const { repo, file } = standardSource()
  const sourceText = readFileSync(file, 'utf8')
  const args = {
    plugins: standardPlugins(sourceText),
    persona,
    delegationRows: layerDelegationRows(),
    topRows: layerTopRows(),
    sourceText,
    sourceFile: file,
    repo,
  }
  const out = render(args)
  writeFileSync(PRESET_PATH, out)
  if (render(args) !== out) process.stdout.write('WARNING: generator is not byte-idempotent\n')
  process.stdout.write(`wrote cordis.patch.yml (${out.length} chars) from ${file}\n`)
}
