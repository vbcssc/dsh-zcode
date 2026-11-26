#!/usr/bin/env node
/**
 * doctor.mjs — the drift gate for the generated patch. Everything here is decidable
 * from files on disk: no dsh boot, no coupling to any other repository.
 *
 * Two distinct failures must not be confused, so they are reported separately:
 *
 *   - LOCAL drift: `cordis.patch.yml` no longer equals what the generator produces from
 *     `text/`. Cause is a hand edit to the generated file, or an edit to the persona text
 *     without re-running `npm run preset`. Fix is `npm run preset`.
 *   - UPSTREAM drift: the shipped dsh standard preset has changed since generation,
 *     recorded by source SHA-256 in the patch header. The patch is still internally
 *     consistent but now restates an outdated child list, so the profile may mount
 *     tools the shipped standard no longer does. Fix is to re-run `npm run preset`
 *     against the new checkout and re-measure.
 *
 * It then re-checks the three properties the preset's correctness rests on: the
 * restated child list still contains every shipped standard row, the persona prefix
 * equals `text/persona.md` byte for byte, and the persona references only prompt
 * variables the harness actually supplies. What needs a live boot — activation, the
 * tool roster, the assembled contexts, peer-version parity — is `verify-mount.mjs`.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  PERSONA_FILE, PRESET_PATH, ROOT, DISABLED_TOOLS, FORCED_OFF_ROWS, render, standardPlugins, standardSource,
} from './make-preset.mjs'
import {
  delegationRows as layerDelegationRows, topRows as layerTopRows, SUBAGENT_PERSONAS,
} from './layers.mjs'

const failures = []
const check = (name, ok, detail = '') => {
  const line = `${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`
  process.stdout.write(line + '\n')
  if (!ok) failures.push(line)
}

const persona = readFileSync(PERSONA_FILE, 'utf8')
const committed = readFileSync(PRESET_PATH, 'utf8')
const { repo, file } = standardSource()
const sourceText = readFileSync(file, 'utf8')
const plugins = standardPlugins(sourceText)

// ── LOCAL drift: does the committed patch still equal the generator's output? ───
// Recomputed with the same layer rows the generator uses, otherwise this gate would
// report the bundle's own appended rows as someone's hand edit.
const rows = layerDelegationRows()
const fresh = render({
  plugins,
  persona,
  delegationRows: rows,
  topRows: layerTopRows(),
  sourceText,
  sourceFile: file,
  repo,
})
const headerless = text => text.split('\n').filter(line => !line.startsWith('#')).join('\n')
check('patch equals generator output (no hand edit, no stale persona text)',
  headerless(committed) === headerless(fresh),
  headerless(committed) === headerless(fresh) ? '' : 'run: npm run preset')

// ── UPSTREAM drift: has the shipped standard moved since generation? ────────────
const recorded = committed.match(/^#   source sha256: ([0-9a-f]{64})$/m)?.[1]
const current = createHash('sha256').update(sourceText).digest('hex')
check('shipped dsh standard unchanged since generation',
  recorded !== undefined && recorded === current,
  recorded === undefined ? 'no sha recorded' : `recorded ${recorded.slice(0, 12)} vs now ${current.slice(0, 12)}`)

// ── the load-bearing properties ─────────────────────────────────────────────────
const ids = text => [...text.matchAll(/^ {10}- id: (\S+)$/gm)].map(m => m[1])
check('every shipped standard child row is restated',
  ids(plugins).every(id => ids(committed).includes(id)),
  `standard ${ids(plugins).length} rows, patch has ${ids(committed).length}`)

const embedded = committed.match(/^ {14}prefix: \|-\n((?: {16}.*(?:\n|$|)*)+)/m)?.[1]
  ?.split('\n').map(line => line.slice(16)).join('\n').replace(/\s+$/, '')
check('persona prefix equals text/persona.md byte for byte',
  embedded === persona.replace(/\s+$/, ''),
  embedded === undefined ? 'no block scalar found'
    : `${embedded?.length ?? 0} vs ${persona.trim().length} chars`)

// renderPrompt throws on an unresolvable `{{name}}`, so an unknown variable in the
// persona is a whole-request failure, not a cosmetic one. DSH 0.2.1 dropped the
// loop's built-in `cwd` variable, so only `model` is left.
const used = [...new Set([...persona.matchAll(/\{\{([^{}]*)\}\}/g)].map(m => m[1]))]
check('persona references only prompt variables the harness supplies',
  used.every(name => name === 'model'),
  used.length === 0 ? 'no variables' : used.join(', '))

// Anti-fabrication: an unfinished or impossible task must be reported as such. The
// verification guard catches a missing successful check, not every invented claim, so
// the prompt itself must forbid fabricated output, results, and success reports.
const honestyParagraph = persona.match(/绝不编造结果[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona forbids fabricated results and fake success reports',
  /绝不编造结果/.test(honestyParagraph)
    && /做不到就明说/.test(honestyParagraph)
    && /没完成就报告为未完成/.test(honestyParagraph)
    && /不要虚构命令输出/.test(honestyParagraph)
    && /伪造的成功/.test(honestyParagraph),
  honestyParagraph === '' ? 'honesty paragraph absent' : honestyParagraph.trim().slice(0, 160))

// ── named subagents ───────────────────────────────────────────────────────────────
// DSH 0.2.1 rejects `persona` and `toolFilter` on tool-subagent, so the persona and the
// child's tool rows live in a dedicated preset the delegation row names. These checks
// assert that pairing survived generation.
const delegations = [...committed.matchAll(
  /^ {14}- id: (tool-subagent-\S+)\n {16}name: '@deepseek-ai\/dsh-tool-subagent'\n {16}config:\n((?: {18}[^\n]*\n?)+)/gm,
)].map(([, id, body]) => ({ id, body }))
check('no tool-subagent row carries a config the 0.2.1 schema rejects',
  delegations.every(({ body }) => !/persona:|toolFilter:|backgroundMode:|enableRunInBackground:/.test(body)),
  delegations.filter(({ body }) => /persona:|toolFilter:|backgroundMode:|enableRunInBackground:/.test(body))
    .map(({ id }) => id).join(', ') || `${delegations.length} rows checked`)

// A named subagent is now a plain delegation row: no `agentPreset`, so the child joins
// the parent's preset through `composeFrom` and inherits its whole tool set — including
// the `send_message` return channel the harness's own return guidance names. A row that
// started selecting a child preset again would REPLACE that inheritance, which is the
// defect this check exists to keep out.
check('no delegation row selects a child preset (children inherit the parent)',
  delegations.every(({ body }) => !/^ {18}agentPreset: /m.test(body)),
  delegations.filter(({ body }) => /^ {18}agentPreset: /m.test(body)).map(({ id }) => id).join(', ')
    || `${delegations.length} rows inherit`)
check('the bundle declares no child preset rows of its own',
  !/^ {4}- id: preset-(?!zcode$).+$/m.test(committed),
  [...committed.matchAll(/^ {4}- id: preset-(\S+)$/gm)].map(([, id]) => id).join(', ') || 'none')

const toolNames = [...committed.matchAll(/^ {18}toolName: (\S+)$/gm)].map(m => m[1])
const ours = SUBAGENT_PERSONAS.map(name => `subagent_${name}`)
check('each named subagent reaches the model under its own tool name, used once',
  ours.every(name => toolNames.includes(name))
    && ours.every(name => toolNames.filter(entry => entry === name).length === 1),
  `bundle rows ${ours.join(', ')} among ${toolNames.length} toolName entries`)

// The patch inverts the shipped shell gates: `tool-bash` is enabled on every platform
// and `tool-pwsh` on none. A regression back to the shipped `!!js` conditions would put
// the mode on PowerShell on Windows, which is exactly what the inversion exists to
// prevent, so the two gates are asserted by name as well as by the byte-equality check.
const gateOf = id => committed.match(
  new RegExp(`^ {10}- id: ${id}\\n {12}name: [^\\n]*\\n {12}disabled: (\\S+)`, 'm'))?.[1]
check('the preset inverts the shipped shell gates (bash enabled everywhere, pwsh nowhere)',
  gateOf('tool-bash') === 'false' && gateOf('tool-pwsh') === 'true',
  `tool-bash: ${gateOf('tool-bash') ?? 'row not found'}, tool-pwsh: ${gateOf('tool-pwsh') ?? 'row not found'}`)

// The preset must mount a compaction engine, and it must be the one this mode
// deliberately chose. The web-app bundle disables the host-plane
// `compaction-basic`/`command-compact`, so a preset without an engine of its own
// fails agent-preset validation with `waiting for compaction`.
//
// The assertion names `compaction-accumulative` rather than the shipped engine
// because `swapCompactionEngine` replaces `compaction-basic` with it: keeping every
// earlier checkpoint instead of rewriting the previous summary. Asserting the
// shipped row would pass a patch that silently fell back to upstream's engine —
// which is what this check did between the engine swap and this line, so the gate
// reported a failure on a correct patch and proved nothing about the choice.
//
// `command-compact` must be gone: the accumulative engine registers the same
// `/compact` name and two rows claiming it fail the second registration outright.
// The engine still keeps `auto: true` — threshold-driven compaction is the intended
// rhythm here, and an engine that never fires on pressure or overflow leaves the
// window to the provider's own refusal.
const compactionGroup = committed.match(/^ {10}- id: compaction\n[\s\S]*?(?=^ {10}- id: )/m)?.[0] ?? ''
check('the preset mounts the accumulative compaction engine, not the shipped one',
  /^ {14}- id: compaction-accumulative\n {16}name: [^\n]*$/m.test(compactionGroup)
    && !/^ {18}auto: false$/m.test(compactionGroup)
    && !/^ {14}- id: command-compact$/m.test(compactionGroup),
  compactionGroup === ''
    ? 'compaction group absent'
    : `accumulative row: ${/^ {14}- id: compaction-accumulative$/m.test(compactionGroup)}, command-compact: ${/^ {14}- id: command-compact$/m.test(compactionGroup)}, auto: false: ${/^ {18}auto: false$/m.test(compactionGroup)}`)

// The preset disables the shipped rows in DISABLED_TOOLS; the row must still be
// restated (see `every shipped standard child row is restated`) and must carry the
// gate right after its id/name pair, the position `disableToolRows` writes.
const gateAfter = (text, id) => text.match(
  new RegExp(`^ {10}- id: ${id}\\n {12}name: [^\\n]*\\n {12}disabled: (\\S+)`, 'm'))?.[1]
check('the preset disables exactly the shipped rows it declares',
  DISABLED_TOOLS.every(id => gateAfter(committed, id) === 'true'),
  DISABLED_TOOLS.map(id => `${id}: ${gateAfter(committed, id) ?? 'row not found'}`).join(', ')
    || 'no disabled tools declared')
// Standard leaves `tool-plugin-manager` mountable wherever a `profileContext` exists,
// which is every profile launch. This bundle pins it off instead of rewriting the row by
// hand, so the gate has to read `true` in the committed patch like the rows above.
check('the preset forces off the rows standard only gates conditionally',
  FORCED_OFF_ROWS.every(id => gateAfter(committed, id) === 'true'),
  FORCED_OFF_ROWS.map(id => `${id}: ${gateAfter(committed, id) ?? 'row not found'}`).join(', ')
    || 'no forced-off rows declared')

// The delegation-result guidance is a plugin row, not persona text: ZCode's own Agent
// tool appends "end your response" to its async result (`tool/handlers/agent.ts`), and a
// live dsh run showed the model sleeping despite six rounds of persona edits. The row has
// to stay mounted (the patch is generated, so a lost row means a lost layer), and the
// source has to keep naming the commands the observed failure used.
const guidanceRow = committed.match(/^ {10}- id: zcode-subagent-return-guidance\n {12}name: 'dsh-zcode-mode\/subagent-return-guidance'$/m)
check('the bundle mounts the delegation-return guidance row',
  guidanceRow !== null,
  guidanceRow === null ? 'row absent from the generated patch' : guidanceRow[0].trim())
const guidanceSource = readFileSync(join(ROOT, 'src', 'subagent-return-guidance.js'), 'utf8')
check('guidance names sleep, list_agents, and the notice, and keeps the shipped activation line',
  /`sleep`/.test(guidanceSource)
    && /`list_agents`/.test(guidanceSource)
    && /reopens your turn/.test(guidanceSource)
    && /end the turn/.test(guidanceSource)
    && /withGuidance/.test(guidanceSource),
  `source ${guidanceSource.length} chars`)

// The read-dedup row is the same kind of layer: a `tools/post-execute` listener that
// replaces model-facing content, so it has to stay mounted and its two literals have to
// keep matching what ZCode shows the model. The compaction invalidation is asserted here
// as well as in the unit gate because losing it turns every stub into a dangling
// reference after the first compaction — a silent, context-dependent failure.
const dedupRow = committed.match(/^ {10}- id: zcode-read-dedup\n {12}name: 'dsh-zcode-mode\/read-dedup'$/m)
check('the bundle mounts the read-dedup row',
  dedupRow !== null,
  dedupRow === null ? 'row absent from the generated patch' : dedupRow[0].trim())
const dedupSource = readFileSync(join(ROOT, 'src', 'read-dedup.js'), 'utf8')
check('read-dedup keeps the stub, the freshness sentence, and the compaction invalidation',
  /file unchanged since your last Read/.test(dedupSource)
    && /file state is current in your context/.test(dedupSource)
    && /'compaction\/end'/.test(dedupSource)
    && /'compaction\/prune'/.test(dedupSource)
    && /session\/event/.test(dedupSource),
  `source ${dedupSource.length} chars`)

// The bash hint row rewrites the shipped `tool:bash` section. The two halves are both
// load-bearing: the first sentence is kept verbatim from the shipped row so the
// instruction itself is unchanged, and the second is the correction — the renderer
// emits `[exit code: N]` only on a non-zero exit (`tool-bash/src/render.ts`), so
// without it the shipped sentence tells the model to look for a marker that a
// successful command never has. It must be a `system-prompt/assemble` listener rather
// than a `section()` re-registration: every row of one preset mounts under a single
// scope key, so a duplicate section name throws instead of replacing
// (`scripts/unit-shadow.mjs` asserts both halves of that).
const hintRow = committed.match(/^ {10}- id: zcode-shell-hint\n {12}name: 'dsh-zcode-mode\/shell-hint'$/m)
check('the bundle mounts the shell-hint row that rewrites the shipped tool:bash section',
  hintRow !== null,
  hintRow === null ? 'row absent from the generated patch' : hintRow[0].trim())
const hintSource = readFileSync(join(ROOT, 'src', 'shell-hint.js'), 'utf8')
check('shell-hint keeps the shipped sentence, adds the absent-marker correction, and hooks the assemble waterfall',
  hintSource.includes('Check the [exit code: N] marker on every bash result')
    && /Only a non-zero exit produces that marker/.test(hintSource)
    && /a clean result carries none/.test(hintSource)
    && /means success, not a lost exit code/.test(hintSource)
    && /'system-prompt\/assemble'/.test(hintSource)
    && /exports? (?:const )?SECTION_NAME = 'tool:bash'|SECTION_NAME = 'tool:bash'/.test(hintSource)
    && /section\.name !== SECTION_NAME/.test(hintSource)
    && /'tool:bash'/.test(hintSource)
    && !/systemPrompt\.section\(\{/.test(hintSource),
  `source ${hintSource.length} chars`)

// A named subagent's tool description is the shipped generic wording — identical for
// every row (measured by `verify-mount.mjs`) — so the persona is the only surface where
// the model learns what each named subagent is for. Both names must appear, and every
// mention must sit inside the `# Delegation` section: a name dropped elsewhere (a tool
// inventory, an example) would teach the model the wrong thing about why it exists.
const delegationSection = persona.match(/^# 委派$([\s\S]*?)(?=^# |(?![\s\S]))/m)?.[1] ?? ''
// The bundle mounts two named subagent rows (`tool-subagent-zcode-explore` and
// `tool-subagent-zcode-general`), so their purpose has to be stated here: the shipped
// tool description is generic, and a model that meets `subagent_explore` in the list with
// no explanation will use it as a general worker that writes. Each name must appear, and
// every mention must sit inside the delegation section.
// A name that merely appears is not an explanation: \`subagent_explore\` is also
// mentioned in the reuse paragraph, so counting occurrences passes even after its
// purpose line is gone. Each name must own a bullet that states what it is for.
const purposeLine = (name) =>
  delegationSection.match(new RegExp('^- \\`subagent_' + name + '\\`[^\\n]*', 'm'))?.[0] ?? ''
check('persona gives each named subagent its own purpose line in the Delegation section',
  purposeLine('explore') !== '' && /调研/.test(purposeLine('explore')) && /只读/.test(purposeLine('explore'))
    && purposeLine('general') !== '' && /完整能力/.test(purposeLine('general')),
  SUBAGENT_PERSONAS.map((name) => {
    const line = purposeLine(name)
    return `${name}: ${line === '' ? 'no bullet' : line.slice(0, 40)}`
  }).join(' | '))
check('every mention of a named subagent stays inside the Delegation section',
  SUBAGENT_PERSONAS.every(name => persona.split(`subagent_${name}`).length - 1
    === delegationSection.split(`subagent_${name}`).length - 1),
  SUBAGENT_PERSONAS.map((name) => {
    const total = persona.split(`subagent_${name}`).length - 1
    const inside = delegationSection.split(`subagent_${name}`).length - 1
    return `subagent_${name} ×${total} (${inside} in Delegation)`
  }).join(', '))

// Children inherit the parent's whole tool set (no `agentPreset`), so the delegation
// brief is the ONLY place a constraint on a child can live. That makes two statements
// load-bearing and easy to lose in an edit: that the inheritance exists, and that the
// brief must carry the constraints. Both are asserted on the persona text because a
// persona that quietly stopped saying either would leave the model delegating without
// them — the child would then write files a research task must not touch.
check('persona states that children inherit the full tool set',
  /继承你的完整工具集/.test(persona),
  (persona.match(/[^。]*继承你的完整工具集[^。]*。/)?.[0] ?? 'no inheritance statement').trim().slice(0, 120))
check('persona tells the model to put constraints in the delegation brief',
  /约束/.test(persona) && /简报/.test(persona),
  `mentions 简报: ${/简报/.test(persona)}, 约束: ${/约束/.test(persona)}`)

// The explore brief must name the read-only constraint explicitly; the child has
// `write`/`edit` mounted and will use them if the brief does not forbid it. Matched
// within ONE sentence of the tool name: a looser window reaches the general
// constraints paragraph far below and would pass even after the pairing was deleted.
const exploreReadOnlyPairing = persona.match(/想让它只调研[^。]*。/)?.[0] ?? ''
check('persona pairs subagent_explore with its read-only brief constraint',
  /不要修改任何东西/.test(exploreReadOnlyPairing) && /只读/.test(exploreReadOnlyPairing),
  exploreReadOnlyPairing === '' ? 'read-only pairing absent' : exploreReadOnlyPairing.trim().slice(0, 140))

// Children inherit this persona, so one text addresses both roles. Two failures matter
// for a long delegation: a parent that never tells a running child its premise changed,
// and a child that saves every finding for the final report. Each half is anchored to
// the paragraph that carries the rule, so deleting either direction turns this red.
const syncParagraph = persona.match(/子代理运行期间，委派是一条双向通道[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona tells the parent to push a changed premise to a running child immediately',
  /双向通道/.test(syncParagraph)
    && /`send_message` 发给它/.test(syncParagraph)
    && /过时/.test(syncParagraph),
  syncParagraph === '' ? 'two-way paragraph absent' : syncParagraph.trim().slice(0, 140))
check('persona tells the delegated child to report mid-task, not only in the final summary',
  /作为被委派方的你/.test(syncParagraph)
    && /最终总结/.test(syncParagraph)
    && /汇报节奏/.test(persona),
  syncParagraph === '' ? 'two-way paragraph absent' : syncParagraph.trim().slice(-140))

// Reuse before spawn: an existing child carries its session, its findings, and the dead
// ends it already ruled out, so a follow-up should route back to it by context instead
// of paying for a fresh child that must rediscover the same ground. The rule is easy to
// lose because spawning a new child is the more obvious tool call, so assert its
// load-bearing parts: the check, `send_message`, `list_agents`, and context over category.
const reuseParagraph = persona.match(/在你新起一个子代理之前[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona tells the model to reuse an existing child by context before spawning',
  /在你新起一个子代理之前/.test(reuseParagraph)
    && /`send_message`/.test(reuseParagraph)
    && /`list_agents`/.test(reuseParagraph)
    && /按上下文挑/.test(reuseParagraph),
  reuseParagraph === '' ? 'reuse paragraph absent' : reuseParagraph.trim().slice(0, 160))

// Waiting for a background child. A `sleep` (or a retry loop, or repeated
// `list_agents`) cannot observe a child's progress and only burns the wall clock it
// was meant to save, while ending the turn costs nothing: the runtime delivers a
// settlement notice to an idle parent as a new user message (`manager.notifySettlement`
// → `parent.followup`). The rule is written as a closed set of two legal actions,
// because naming only the forbidden one leaves a model that believes waiting is its
// job with no allowed move. It also has to reach the turn-boundary paragraph, which
// otherwise says a turn may end only when the task is complete or the user is needed.
//
// This section used to carry three more paragraphs (two misconception refutations and a
// self-check) that said the same thing four more times; they were removed after the
// guidance row proved the behaviour is decided by the tool result, not by persona prose
// (docs/delegation-return-guidance.md). The assertions that guarded them went with them.
// What remains is the rule and the runtime mechanism that makes stopping safe.
const waitParagraph = persona.match(/一次委派调用返回 id 之后[^]*?(?=\n\n对于难以撤回)/)?.[0] ?? ''
check('persona makes ending the turn the only alternative to independent work, and forbids a waiting command',
  /两种合法的下一步动作/.test(waitParagraph)
    && /\bsleep\b/.test(waitParagraph)
    && /`list_agents`/.test(waitParagraph)
    && /结束这一轮/.test(waitParagraph)
    && /通知/.test(waitParagraph),
  waitParagraph === '' ? 'waiting paragraph absent' : waitParagraph.trim().slice(0, 160))

// The turn-boundary paragraph tells the model it may end a turn on a pending child, and
// must name the notice as the resumption mechanism — otherwise the general "finish your
// promise with tool calls" rule reads as forbidding an idle stop.
const turnBoundary = persona.match(/^在结束这一轮之前[^]*?(?=\n\n)/m)?.[0] ?? ''
check('persona admits a pending child result as a reason to end the turn',
  /后台子代理|待定的子代理/.test(turnBoundary) && /通知/.test(turnBoundary),
  turnBoundary === '' ? 'turn-boundary paragraph absent' : turnBoundary.trim().slice(-160))

// The turn-boundary paragraph tells the model to discharge any closing promise with
// tool calls. Waiting for a child is the one promise that must NOT be discharged that
// way, and a model that reads only the general rule will sleep to keep it. The
// exemption therefore has to be stated where the rule lives, and it has to name the
// form the model actually produces ("I will report the result") plus the command it
// would otherwise reach for.
const promiseExemption = persona.match(/第三种情况是承诺规则的一个例外[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona exempts a pending-child promise from the discharge-with-tools rule',
  /承诺规则的一个例外/.test(promiseExemption)
    && /结束这一轮/.test(promiseExemption)
    && /等待/.test(promiseExemption)
    && /通知/.test(promiseExemption),
  promiseExemption === '' ? 'promise exemption absent' : promiseExemption.trim().slice(0, 160))

// The exit-code marker is emitted only for non-zero exits (`tool-bash/src/render.ts`:
// `else if (result.exitCode !== 0)`), so the absolute "every result carries" wording
// told the model to read a clean result as a lost marker. The corrected sentence has to
// keep saying both halves — non-zero is marked, clean carries nothing — or one of them
// drifts back to the wrong reading.
const exitMarkerRule = persona.match(/非零退出会标注为[^]*?(?=。harness)/)?.[0] ?? ''
check('persona says a non-zero exit is marked and a clean result carries no marker',
  /非零退出会标注为/.test(exitMarkerRule)
    && /干净的结果根本不带标记/.test(exitMarkerRule)
    && /没有标记\" 读成成功/.test(exitMarkerRule),
  exitMarkerRule === '' ? 'exit-marker rule absent' : exitMarkerRule.slice(0, 160))

// Plan mode is a session mode, not a tool: `plan` is registered as a slash command
// (`plan-mode/src/index.ts`, inside `ctx.inject(['commands'])`) and the only tool is
// `exit_plan_mode`. The old sentence named a tool that does not exist and repeated six
// paragraphs plan-mode already renders when the mode is active. Its removal has to
// stay removed, and the persona must not reintroduce a `plan` tool by name.
check('persona does not claim a `plan` tool submits the plan',
  !/the plan tool/i.test(persona)
    && !/\bplan_write\b/.test(persona)
    && /exit_plan_mode/.test(committed),
  `plan-tool mentions: ${(persona.match(/the plan tool/gi) ?? []).length}`)

// Web keeps mid-turn text in the transcript and folds it into process detail
// (`presentation-policy.ts`: `foldCompletedTurns: true`), so "may not be shown" described
// a CLI behaviour that does not happen here. Folding is not discarding; the actionable
// half — put conclusions in the final message — has to survive the correction.
const midTurnTextRule = persona.match(/你在工具调用之间写的文本[^]*?(?=\n)/)?.[0] ?? ''
check('persona describes mid-turn text as folded, not as possibly hidden',
  /折叠进这一轮的过程细节/.test(midTurnTextRule)
    && /最后一条文本消息/.test(persona),
  midTurnTextRule === '' ? 'mid-turn text rule absent' : midTurnTextRule.slice(0, 160))

// The bundle had no git policy at all: `commit`, `push`, and `branch` appeared zero
// times in the persona. The shipped bash description says nothing either, so nothing
// stopped a model from committing on the default branch unprompted. The four rules here
// mirror ZCode's bash guidance; the interactive-command note is grounded in this
// harness (`bash-local` spawns with `stdin: 'ignore'` and `TERM: 'dumb'`).
const gitSection = persona.match(/^# Git$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona carries a git policy: ask before committing, branch off the default, no history rewrites',
  /推送需要用户同意/.test(gitSection)
    && /若你处于默认分支上，先开分支/.test(gitSection)
    && /绝不要改写已发布的历史/.test(gitSection)
    && /引导式交互|非交互/.test(gitSection),
  gitSection === '' ? 'git section absent' : gitSection.trim().split('\n')[0].slice(0, 160))
// The policy above is declarative; a model can recite it and still commit blindly. The
// three procedural rules below are what turn it into an action: inspect before staging,
// stage by name (a bare `git add -A` is how a `.env` reaches a commit), and treat a hook
// failure as "no commit happened" (amending then rewrites the previous commit).
check('persona gives the git commit procedure: inspect first, stage by name, a failed hook means a new commit',
  /git status/.test(gitSection) && /git diff/.test(gitSection) && /git log/.test(gitSection)
    && /按文件名逐个暂存/.test(gitSection)
    && /钩子失败意味着提交没有发生/.test(gitSection)
    && /为什么做这个改动/.test(gitSection),
  gitSection === '' ? 'git section absent' : `git section ${gitSection.length} chars`)

// The records section asks the model to keep three files with three different lifetimes.
// Three things make it more than a wish to "write things down": fixed paths the guard can
// exempt, triggers (a finding, a decision, a failed approach — not every tool call; and a
// resisting failure for the read-before-improvising rule), and boundaries against the todo
// tool and against each other so the files do not collapse into one. The paths are also
// asserted against the guard's own constants, because a mismatch there silently makes
// every record write look like a code change and steer the turn.

// Asking the user is the one behaviour a model can satisfy on paper and still skip: it
// can read a rule saying "ask when ambiguous" and decide it already understood. Three
// things turn the section into an action — the ambiguity signals that precede asking,
// the tool that actually asks, and one question at a time (a later question usually
// depends on the earlier answer, so batching three guesses the direction before it is
// known). The section previously said "ask everything at once" and named no tool, which
// is the shape it had while the model kept acting on its own reading.
// 上下文管理 is the last section in the file, so there is no following `^# ` to stop at.
const contextSection = persona.match(/^# 上下文管理$\n([\s\S]*)/m)?.[1] ?? ''
const intentSection = persona.match(/^# 开工之前先问清意图$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona names the ambiguity signals that mean ask before acting',
  /认出歧义/.test(intentSection)
    && /同一个词能指两件事/.test(intentSection)
    && /两种以上做法都满足字面要求/.test(intentSection)
    && /范围没说清/.test(intentSection)
    && /没验证过的假设/.test(intentSection)
    && /我不是这个意思/.test(intentSection),
  intentSection === '' ? 'intent section absent' : intentSection.trim().split('\n')[0].slice(0, 120))
check('persona names ask_user_question as the tool for asking',
  /`ask_user_question`/.test(intentSection),
  intentSection === '' ? 'intent section absent' : `ask_user_question ×${(intentSection.match(/`ask_user_question`/g) ?? []).length}`)
check('persona asks one question at a time, not a batch',
  /一次只问一个问题/.test(intentSection)
    && /后面的问题往往要根据前一个答案/.test(intentSection)
    && !/一次问完/.test(persona)
    && !/一次问准/.test(persona),
  'the batch phrasing must be gone, and one-at-a-time stated')
check('persona does not let asking become a reason to stall',
  /问完就往下做/.test(intentSection)
    && /不要再确认一遍/.test(intentSection)
    && /按你的判断处理/.test(intentSection),
  'asking must come with a resume rule')
check('the context section does not contradict the intent section',
  /"自主"不是"少问"/.test(contextSection)
    && /一次问一个/.test(contextSection),
  contextSection === '' ? 'context section absent' : contextSection.slice(0, 100))
const recordsSection = persona.match(/^# 长期记录$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona asks the model to keep one scratchpad file per topic under .dsh/notes/',
  /\.dsh\/notes\//.test(recordsSection)
    && /<YYYY-MM-DD-HHmm>-<topic-slug>\.md/.test(recordsSection)
    && /date \+%Y-%m-%d-%H%M/.test(recordsSection)
    && /ls \.dsh\/notes\//.test(recordsSection)
    && /一个主题一个文件/.test(recordsSection)
    && /压缩后存活/.test(recordsSection)
    && /探索得来的发现/.test(recordsSection)
    && /带理由的决定/.test(recordsSection)
    && /不要记每一次工具调用/.test(recordsSection)
    && /不是任务清单/.test(recordsSection)
    && /`todo_write`/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : `records section ${recordsSection.length} chars`)
check('persona asks for 经验教训.md as reusable shapes and 项目跟踪.md as the expiring facts',
  /`?经验教训\.md`?/.test(recordsSection)
    && /每条装一个可复用的形状/.test(recordsSection)
    && /`?项目跟踪\.md`?/.test(recordsSection)
    && /唯一允许承载会变数字的记录/.test(recordsSection)
    && /在仓库根目录创建这两个文件之一/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : `records section ${recordsSection.length} chars`)
// The point of the feature was "when something resists, look for a note first". A section
// that only says "write things down" makes the files write-only, which is the half of the
// behaviour that costs tokens and returns nothing.
check('persona tells the model to read 经验教训.md / 项目跟踪.md when a failure resists',
  /在再试一种变体之前/.test(recordsSection)
    && /测试在两次看似合理的修法之后仍然红着/.test(recordsSection)
    && /然后再继续/.test(recordsSection)
    && /代码赢/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : 'read-before-improvising rule must name its trigger and the conflict rule')
// The measured failure mode is not "no rule to read the records" — that rule has been here
// from the start — but that the model does not classify "I am repeating myself" as an
// occasion to read them: 56% of sessions that repeated their own mistake never opened a
// record (`npm run audit:records`). So the trigger that needs a mechanical test — the same
// failure twice — is asserted separately from the judgement-based one above.
check('persona names the mechanical repetition trigger, not only judgement-based resistance',
  /你以前见过完全相同的失败/.test(recordsSection)
    && /同一个错误出现三次，意味着对原因的心智模型错了/.test(recordsSection)
    && /同一个失败上两次尝试就是预算/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : 'repetition must be its own trigger, with a stated budget')
// A record is only worth keeping if it can be found by the symptom: the reader arrives with
// the error text, not with the cause. This is what makes the difference between a file that
// gets searched and one that gets skipped.
check('persona requires entries to be findable by symptom rather than by cause',
  /按症状被找到，而不是按原因/.test(recordsSection)
    && /先写观察到的/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : 'entries must lead with the observation')
// Unbounded growth is what makes a record unreadable: the audit's reads are dominated by
// `grep -n "<number>"` lookups against 项目跟踪.md, which is the shape of a file too big to read.
// Being stuck is not only a record-reading occasion. Two more moves belong to it, and
// each was added after a measured failure: analyse from several angles before pressing
// harder on the same spot, and consult the docs rather than guessing from the code.
check('persona tells the model to analyse a stuck problem from several angles first',
  /几个角度各看一遍/.test(recordsSection)
    && /最小的复现是什么/.test(recordsSection)
    && /没被验证过的假设|我假设哪件事/.test(recordsSection)
    && /打一行日志比读十行代码便宜/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : 'multi-angle analysis must be stated')
check('persona tells the model to read the docs, not just the code',
  /同时去查文档/.test(recordsSection)
    && /README\.md/.test(recordsSection)
    && /类型声明/.test(recordsSection)
    && /官方文档和 issue/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : 'consulting docs must be stated')
check('the stuck section is titled as analysis first, not as trial and error',
  /^## 当某处卡住时，先分析再动手$/m.test(persona),
  (persona.match(/^## 当某处卡住[^\n]*/m)?.[0] ?? 'stuck section absent'))
check('persona bounds record growth so a stuck reader can still open it',
  /不再尽职/.test(recordsSection)
    && /一句标题加一行/.test(recordsSection),
  recordsSection === '' ? 'durable-records section absent' : 'a record too long to read is not a record')
check('the guard exempts exactly the record paths the persona names',
  ["NOTES_DIR = '.dsh/notes'", "'经验教训.md'", "'项目跟踪.md'"]
    .every(literal => readFileSync(join(ROOT, 'src', 'verification-guard.js'), 'utf8').includes(literal))
    && recordsSection.includes('.dsh/notes/')
    && recordsSection.includes('经验教训.md')
    && recordsSection.includes('项目跟踪.md'),
  'guard NOTES_PATH/RECORD_PATHS and persona paths must agree')
// The exemption is what decides whether a turn must run a shell command, so a loose
// match silently drops the check for real edits. The records are project-root files:
// resolving them needs the session cwd, which the projection takes from the header.
// An any-depth suffix match would also exempt `docs/经验教训.md`, so this asserts the
// anchor is present at all — `unit:guard` proves the behaviour, this proves the shape
// a future edit is most likely to drop.
{
  const guardSource = readFileSync(join(ROOT, 'src', 'verification-guard.js'), 'utf8')
  check('the record exemption is anchored to the session cwd, not the bare basename',
    /isNotesPath\(path, cwd\)/.test(guardSource)
      && /init: header => emptyState\(typeof header\?\.cwd === 'string' \? header\.cwd : undefined\)/.test(guardSource)
      && /isNotesPath\(targetPath, state\.cwd\)/.test(guardSource),
    'isNotesPath must take the cwd, `init` must read it from the header, and the fold must pass it')
}

// The repetition nudge is the one piece of this bundle whose whole reason for existing is a
// measured failure: across four live runs with real repetition, three never opened the
// lessons record. The prompt rule was already there and was never triggered, so the runtime
// says it instead. These assertions pin the two things a careless edit would silently undo:
// that the plugin is wired into the preset at all, and that it fires from `agent/pre-step`
// rather than the turn boundary or `session/event` — both of which were measured to be
// ineffective (the model burns the whole episode inside one turn, and an inbox message
// appended while reacting to a result is never claimed by the step it was meant for).
{
  const nudgeSource = readFileSync(join(ROOT, 'src', 'record-nudge.js'), 'utf8')
  const nudgeRow = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  check('the repetition nudge is wired into the preset',
    /- id: zcode-record-nudge/.test(nudgeRow)
      && /name: 'dsh-zcode-mode\/record-nudge'/.test(nudgeRow),
    'cordis.patch.yml must carry the record-nudge row; re-run `npm run preset` after editing layers.mjs')
  check('the nudge fires at agent/pre-step, not at the turn boundary or on a committed event',
    /ctx\.on\('agent\/pre-step'/.test(nudgeSource)
      && /decision\.messages, createUserMessage/.test(nudgeSource)
      && !/ctx\.on\('agent\/turn-stopping'/.test(nudgeSource)
      && !/ctx\.on\('session\/event'/.test(nudgeSource),
    'pre-step is the only boundary whose messages become the next model request')
  check('the nudge keys on the failing entry point, so a changed exception still repeats',
    /entryPointOf/.test(nudgeSource)
      && /return \(entry === '' \? normalised : entry\)/.test(nudgeSource),
    'text-only signatures called the real episode two different failures')
  check('a shell result with no exit marker but a traceback is still a failure',
    /FAILURE_TEXT/.test(nudgeSource)
      && /Traceback \(most recent call last\)/.test(nudgeSource),
    'piped runs (`cmd 2>&1 | tail`) render no marker; reading them as 0 made three live runs look green')
  check('the nudge allows "nothing there" instead of promising the record has the answer',
    /If neither file has anything, say so/.test(nudgeSource),
    'the real 54k record has no entry for the codec or the env var, so a promise would be a lie')
}

// The reproduction guard is the second runtime answer to a rule the persona already states.
// "Reproduce before you fix" is the one step of the development loop with no enforcement at
// all: every other guard fires after the change (the nudge after a repeat, the verification
// guard at the stop), so a wrong-place fix with a green test satisfied every one of them.
// These assertions pin what a careless edit would silently undo.
{
  const source = readFileSync(join(ROOT, 'src', 'reproduce-guard.js'), 'utf8')
  const row = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  check('the reproduction guard is wired into the preset',
    /- id: zcode-reproduce-guard/.test(row)
      && /name: 'dsh-zcode-mode\/reproduce-guard'/.test(row),
    'cordis.patch.yml must carry the reproduce-guard row; re-run `npm run preset` after editing layers.mjs')
  check('the reproduction guard reads a non-zero exit as the reproduction, not isError',
    /exitCodeOf\(textOf\(message\.content\)\)/.test(source)
      && !/isError === true\) return \{ \.\.\.state, sawFailure/.test(source),
    'a failing test suite is a successful tool call, so isError never sees it')
  check('a failure clears the recorded edits instead of flagging the turn',
    /sawFailure: true, editedSource: \[\]/.test(source),
    'the verdict is "edited source while no failure was known", so a later failure must withdraw it')
  check('the guard is restricted to source files, so doc-only turns are never steered',
    /SOURCE_EXTENSIONS/.test(source)
      && /isSourcePath\(targetPath\)/.test(source),
    'a README edit has nothing to watch fail; steering it would train the model to ignore the guard')
  // Anchored on the COMPARISON, not on the identifiers: a probe that replaced the body with
  // `return true` left both names in place and the weaker assertion still passed.
  check('the guard skips delegated children',
    /return Math\.max\(headerDepth, runtimeDepth\) === 0/.test(source)
      && /header\?\.delegationDepth \?\? 0/.test(source)
      && /options\?\.subagentDepth \?\? 0/.test(source),
    'forcing a continuation inside a child stalls the delegation instead of improving the fix')
  check('the message offers the non-fix answer instead of demanding a reproduction',
    /rename/i.test(source) && /say which/i.test(source),
    'a rename or an extraction has no failing state; a nudge that demands one teaches faking it')
}

// A preset row names a module the profile resolves by package specifier. When the
// matching `exports` entry is missing the row has no fiber at all, and
// `agent-preset-registry` reports it as `never started` — which surfaces as
// `agent-preset/invalid` and blocks EVERY new session in that profile. That failure is
// silent at boot: the row lives inside a preset mounted on demand, so nothing warns
// until someone opens a conversation. This happened once for real, when a `git checkout`
// of package.json during an unrelated cleanup reverted the entry.
{
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const rows = [...readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
    .matchAll(/name: 'dsh-zcode-mode\/([a-z-]+)'/g)].map(match => match[1])
  const unique = [...new Set(rows)]
  const missing = unique.filter(subpath => pkg.exports[`./${subpath}`] === undefined)
  check('every plugin row the patch mounts has a package exports entry',
    unique.length > 0 && missing.length === 0,
    missing.length === 0
      ? 'the patch mounts no dsh-zcode-mode row'
      : `rows without an exports entry (they fail as "never started"): ${missing.join(', ')}`)
}

// Minimal-change is the one behaviour Claude Code constrains that this persona had no
// equivalent for. Each clause blocks a distinct failure seen in practice: unrequested
// refactors/options, defensive code for states that cannot occur, and abstractions built
// for a single call site. The comment rule is the same one the old tail of
// `# Communicating with the user` carried, moved here where it belongs.
const writingSection = persona.match(/^# 写代码$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona constrains change size: no unrequested refactor, no impossible-case handling, no premature abstraction',
  /满足要求的最小改动/.test(writingSection)
    && /不需要把周边代码顺手清理/.test(writingSection)
    && /不可能发生的场景/.test(writingSection)
    && /单一调用点/.test(writingSection)
    && /三行相似的代码胜过一处过早的抽象/.test(writingSection),
  writingSection === '' ? 'writing-code section absent' : `writing section ${writingSection.length} chars`)
check('the code-comment rule lives in the Writing code section, not duplicated elsewhere',
  /注释只有陈述代码无法表达的约束时才值得存在/.test(writingSection)
    && persona.split('写读起来像周边代码的代码').length - 1 === 1,
  `occurrences: ${persona.split('写读起来像周边代码的代码').length - 1}`)

// A measured failure mode, not a style preference: in the session store this bundle was
// built against, 213 of 299 `FS_NOT_OBSERVED` refusals were a model writing a path it had
// never looked at, and `write` can only reach that refusal through the provider's
// guarded-create branch — so the refusal means the file already existed. Both halves now
// live in two places that must agree: the persona (where it shapes the decision to read)
// and `src/observed-write-hint.js` (where it shapes the retry).
const editingSection = persona.match(/^# 编辑文件$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona tells the model that deciding to write a path is not deciding to overwrite a file',
  /决定写某个路径，和决定覆盖一个文件，是两件事/.test(editingSection)
    && /你从未提及过的路径不归你写/.test(editingSection),
  editingSection === '' ? 'editing section absent' : `editing section ${editingSection.length} chars`)
check('persona says reading through a shell command does not register the observation',
  /用 shell 命令读不算数/.test(editingSection)
    && /由 `read` 工具喂养/.test(editingSection)
    && /cat/.test(editingSection),
  'the shell-read rule must name the read tool as the only source')
check('the hint plugin row is wired and its subpath resolves',
  readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8').includes("name: 'dsh-zcode-mode/observed-write-hint'")
    && readFileSync(join(ROOT, 'package.json'), 'utf8').includes('"./observed-write-hint": "./src/observed-write-hint.js"')
    && existsSync(join(ROOT, 'src', 'observed-write-hint.js')),
  'row, subpath export, and source file must all be present')

// `old_string was not found` is a different failure from `FS_NOT_OBSERVED`: in the same
// session store 33/36 of them happened AFTER a successful read, and the quoted text was in
// neither the model's own read output (2/36) nor the file on disk (0/18). The model was
// reconstructing the passage from memory. The persona states the rule; the plugin supplies
// the located diff when the rule is broken anyway, so the two are asserted together.
check('persona requires old_string to be copied rather than reconstructed',
  /`old_string` 必须从你眼前的文本里抄出来/.test(editingSection)
    && /凭记忆重建/.test(editingSection)
    && /引用它之前要重新读那一段/.test(editingSection),
  'the literal-match rule must be stated where the editing policy lives')
check('the nearest-line plugin row is wired and its subpath resolves',
  readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8').includes("name: 'dsh-zcode-mode/edit-notfound-hint'")
    && readFileSync(join(ROOT, 'package.json'), 'utf8').includes('"./edit-notfound-hint": "./src/edit-notfound-hint.js"')
    && existsSync(join(ROOT, 'src', 'edit-notfound-hint.js')),
  'row, subpath export, and source file must all be present')

process.stdout.write(`\ndoctor (${ROOT}): ${failures.length === 0 ? 'ALL PASS' : `${failures.length} FAILURE(S)`}\n`)
if (failures.length > 0) process.exitCode = 1
