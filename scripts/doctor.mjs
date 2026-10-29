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
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  PERSONA_FILE, PRESET_PATH, ROOT, DISABLED_TOOLS, render, standardPlugins, standardSource,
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
const honestyParagraph = persona.match(/Never manufacture a result[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona forbids fabricated results and fake success reports',
  /Never manufacture a result/i.test(honestyParagraph)
    && /cannot do something/i.test(honestyParagraph)
    && /unfinished/i.test(honestyParagraph)
    && /Do not invent command output/i.test(honestyParagraph)
    && /fabricated success/i.test(honestyParagraph),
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

// The preset must mount its own compaction engine. The web-app bundle disables the
// host-plane `compaction-basic`/`command-compact`, so a preset without one fails
// agent-preset validation with `waiting for compaction`. The engine keeps the
// shipped `auto: true`: threshold-driven compaction is the intended rhythm here —
// the host-plane ACP tools compress when the model decides, and an engine that never
// fires on pressure or overflow leaves the window to the provider's own refusal.
const compactionGroup = committed.match(/^ {10}- id: compaction\n[\s\S]*?(?=^ {10}- id: )/m)?.[0] ?? ''
check('the preset mounts the shipped automatic compaction engine',
  /^ {14}- id: compaction-basic\n {16}name: [^\n]*$/m.test(compactionGroup)
    && !/^ {18}auto: false$/m.test(compactionGroup),
  compactionGroup === ''
    ? 'compaction group absent'
    : `compaction-basic row: ${/^ {14}- id: compaction-basic$/m.test(compactionGroup)}, auto: false: ${/^ {18}auto: false$/m.test(compactionGroup)}`)

// The preset disables the shipped rows in DISABLED_TOOLS; the row must still be
// restated (see `every shipped standard child row is restated`) and must carry the
// gate right after its id/name pair, the position `disableToolRows` writes.
const gateAfter = (text, id) => text.match(
  new RegExp(`^ {10}- id: ${id}\\n {12}name: [^\\n]*\\n {12}disabled: (\\S+)`, 'm'))?.[1]
check('the preset disables exactly the shipped rows it declares',
  DISABLED_TOOLS.every(id => gateAfter(committed, id) === 'true'),
  DISABLED_TOOLS.map(id => `${id}: ${gateAfter(committed, id) ?? 'row not found'}`).join(', ')
    || 'no disabled tools declared')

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
const delegationSection = persona.match(/^# Delegation$([\s\S]*?)(?=^# |(?![\s\S]))/m)?.[1] ?? ''
check('persona names each named subagent, and only inside the Delegation section',
  SUBAGENT_PERSONAS.every(name => delegationSection.includes(`subagent_${name}`))
    && SUBAGENT_PERSONAS.every(name => persona.split(`subagent_${name}`).length - 1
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
  /inherit(?:s)? (?:your )?(?:complete|full) tool set/i.test(persona),
  (persona.match(/[^.]*inherit[^.]*\./i)?.[0] ?? 'no inheritance statement').trim().slice(0, 120))
check('persona tells the model to put constraints in the delegation brief',
  /constraints/i.test(persona) && /brief/i.test(persona),
  `mentions brief: ${/brief/i.test(persona)}, constraints: ${/constraints/i.test(persona)}`)

// The explore brief must name the read-only constraint explicitly; the child has
// `write`/`edit` mounted and will use them if the brief does not forbid it. Matched
// within ONE sentence of the tool name: a looser window reaches the general
// constraints paragraph far below and would pass even after the pairing was deleted.
const exploreReadOnlyPairing = persona.match(/`subagent_explore`[^.]*\./)?.[0] ?? ''
check('persona pairs subagent_explore with its read-only brief constraint',
  /read-only/i.test(exploreReadOnlyPairing),
  exploreReadOnlyPairing === '' ? 'tool name absent' : exploreReadOnlyPairing.trim().slice(0, 140))

// Children inherit this persona, so one text addresses both roles. Two failures matter
// for a long delegation: a parent that never tells a running child its premise changed,
// and a child that saves every finding for the final report. Each half is anchored to
// the paragraph that carries the rule, so deleting either direction turns this red.
const syncParagraph = persona.match(/Delegation is a two-way channel[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona tells the parent to push a changed premise to a running child immediately',
  /two-way channel/.test(syncParagraph)
    && /`send_message` immediately/.test(syncParagraph)
    && /stale/.test(syncParagraph),
  syncParagraph === '' ? 'two-way paragraph absent' : syncParagraph.trim().slice(0, 140))
check('persona tells the delegated child to report mid-task, not only in the final summary',
  /delegated child: message your parent/.test(syncParagraph)
    && /final summary/.test(syncParagraph)
    && /reporting cadence/i.test(persona),
  syncParagraph === '' ? 'two-way paragraph absent' : syncParagraph.trim().slice(-140))

// Reuse before spawn: an existing child carries its session, its findings, and the dead
// ends it already ruled out, so a follow-up should route back to it by context instead
// of paying for a fresh child that must rediscover the same ground. The rule is easy to
// lose because spawning a new child is the more obvious tool call, so assert its
// load-bearing parts: the check, `send_message`, `list_agents`, and context over category.
const reuseParagraph = persona.match(/Before you start a new child[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona tells the model to reuse an existing child by context before spawning',
  /Before you start a new child/i.test(reuseParagraph)
    && /`send_message`/.test(reuseParagraph)
    && /`list_agents`/.test(reuseParagraph)
    && /context/i.test(reuseParagraph)
    && /task type/i.test(reuseParagraph),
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
const waitParagraph = persona.match(/After a delegation call returns an id, there are exactly two legal[^]*?(?=\n\nFor actions that are hard to reverse)/)?.[0] ?? ''
check('persona makes ending the turn the only alternative to independent work, and forbids a waiting command',
  /\btwo legal next actions\b/i.test(waitParagraph)
    && /\bsleep\b/i.test(waitParagraph)
    && /`list_agents`/.test(waitParagraph)
    && /end the turn/i.test(waitParagraph)
    && /notice/i.test(waitParagraph)
    && /idle/i.test(waitParagraph),
  waitParagraph === '' ? 'waiting paragraph absent' : waitParagraph.trim().slice(0, 160))

// The turn-boundary paragraph tells the model it may end a turn on a pending child, and
// must name the notice as the resumption mechanism — otherwise the general "finish your
// promise with tool calls" rule reads as forbidding an idle stop.
const turnBoundary = persona.match(/^Before ending your turn[^]*?(?=\n\n)/m)?.[0] ?? ''
check('persona admits a pending child result as a reason to end the turn',
  /pending child|background child/i.test(turnBoundary) && /notice/i.test(turnBoundary),
  turnBoundary === '' ? 'turn-boundary paragraph absent' : turnBoundary.trim().slice(-160))

// The turn-boundary paragraph tells the model to discharge any closing promise with
// tool calls. Waiting for a child is the one promise that must NOT be discharged that
// way, and a model that reads only the general rule will sleep to keep it. The
// exemption therefore has to be stated where the rule lives, and it has to name the
// form the model actually produces ("I will report the result") plus the command it
// would otherwise reach for.
const promiseExemption = persona.match(/That third case is an exception to the promise rule[^]*?(?=\n\n)/)?.[0] ?? ''
check('persona exempts a pending-child promise from the discharge-with-tools rule',
  /exception to the promise rule/i.test(promiseExemption)
    && /ending the turn/i.test(promiseExemption)
    && /waiting/i.test(promiseExemption)
    && /notice/i.test(promiseExemption),
  promiseExemption === '' ? 'promise exemption absent' : promiseExemption.trim().slice(0, 160))

// The exit-code marker is emitted only for non-zero exits (`tool-bash/src/render.ts`:
// `else if (result.exitCode !== 0)`), so the absolute "every result carries" wording
// told the model to read a clean result as a lost marker. The corrected sentence has to
// keep saying both halves — non-zero is marked, clean carries nothing — or one of them
// drifts back to the wrong reading.
const exitMarkerRule = persona.match(/a non-zero exit is reported as[^]*?(?=\. The harness)/)?.[0] ?? ''
check('persona says a non-zero exit is marked and a clean result carries no marker',
  /non-zero exit is reported as/.test(exitMarkerRule)
    && /clean result carries no marker/.test(exitMarkerRule)
    && /absent marker as success/.test(exitMarkerRule),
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
const midTurnTextRule = persona.match(/Text you write between tool calls[^]*?(?=\. Everything)/)?.[0] ?? ''
check('persona describes mid-turn text as folded, not as possibly hidden',
  /folded into the turn's process detail/.test(midTurnTextRule)
    && !/may not be shown/i.test(persona)
    && /final text message of your turn/.test(persona),
  midTurnTextRule === '' ? 'mid-turn text rule absent' : midTurnTextRule.slice(0, 160))

// The bundle had no git policy at all: `commit`, `push`, and `branch` appeared zero
// times in the persona. The shipped bash description says nothing either, so nothing
// stopped a model from committing on the default branch unprompted. The four rules here
// mirror ZCode's bash guidance; the interactive-command note is grounded in this
// harness (`bash-local` spawns with `stdin: 'ignore'` and `TERM: 'dumb'`).
const gitSection = persona.match(/^# Git$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona carries a git policy: ask before committing, branch off the default, no history rewrites',
  /Commit or push only when the user asks/.test(gitSection)
    && /default branch, branch first/.test(gitSection)
    && /Never rewrite published history/.test(gitSection)
    && /do not work in this environment|non-interactive/.test(gitSection),
  gitSection === '' ? 'git section absent' : gitSection.trim().split('\n')[0].slice(0, 160))
// The policy above is declarative; a model can recite it and still commit blindly. The
// three procedural rules below are what turn it into an action: inspect before staging,
// stage by name (a bare `git add -A` is how a `.env` reaches a commit), and treat a hook
// failure as "no commit happened" (amending then rewrites the previous commit).
check('persona gives the git commit procedure: inspect first, stage by name, a failed hook means a new commit',
  /git status/.test(gitSection) && /git diff/.test(gitSection) && /git log/.test(gitSection)
    && /Stage files by name rather than `git add -A`/.test(gitSection)
    && /a hook failure means the commit did not happen/.test(gitSection)
    && /why the change was made/.test(gitSection),
  gitSection === '' ? 'git section absent' : `git section ${gitSection.length} chars`)

// The working-notes section is an experiment: the model is asked to keep a durable
// record while it explores and codes. Three things make it more than a wish to "write
// things down": a fixed path the guard can exempt, a trigger (a finding, a decision, a
// failed approach — not every tool call), and a boundary against the existing todo tool
// so the two do not collapse into each other. The path is also asserted against the
// guard's own constant, because a mismatch there silently makes every notes write look
// like a code change and steer the turn.
const notesSection = persona.match(/^# Working notes$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona tells the model to keep working notes at .zcode/notes.md',
  /`?\.zcode\/notes\.md`?/.test(notesSection)
    && /survives compaction/.test(notesSection)
    && /finding from exploring/.test(notesSection)
    && /decision with its reason/.test(notesSection)
    && /Do not log every tool call/.test(notesSection)
    && /not a task list/.test(notesSection)
    && /`todo_write`/.test(notesSection),
  notesSection === '' ? 'working-notes section absent' : `notes section ${notesSection.length} chars`)
check('the guard exempts exactly the notes path the persona names',
  readFileSync(join(ROOT, 'src', 'verification-guard.js'), 'utf8').includes(`NOTES_PATH = '.zcode/notes.md'`)
    && notesSection.includes('.zcode/notes.md'),
  'guard NOTES_PATH and persona path must agree')

// Minimal-change is the one behaviour Claude Code constrains that this persona had no
// equivalent for. Each clause blocks a distinct failure seen in practice: unrequested
// refactors/options, defensive code for states that cannot occur, and abstractions built
// for a single call site. The comment rule is the same one the old tail of
// `# Communicating with the user` carried, moved here where it belongs.
const writingSection = persona.match(/^# Writing code$\n([\s\S]*?)(?=^# )/m)?.[1] ?? ''
check('persona constrains change size: no unrequested refactor, no impossible-case handling, no premature abstraction',
  /smallest change that satisfies the request/.test(writingSection)
    && /does not need the surrounding code cleaned up/.test(writingSection)
    && /validation for scenarios that cannot happen/.test(writingSection)
    && /abstraction for a single call site/.test(writingSection)
    && /Three similar lines are better than a premature abstraction/.test(writingSection),
  writingSection === '' ? 'writing-code section absent' : `writing section ${writingSection.length} chars`)
check('the code-comment rule lives in the Writing code section, not duplicated elsewhere',
  /A comment earns its place only by stating a constraint/.test(writingSection)
    && persona.split('Write code that reads like the surrounding code').length - 1 === 1,
  `occurrences: ${persona.split('Write code that reads like the surrounding code').length - 1}`)

process.stdout.write(`\ndoctor (${ROOT}): ${failures.length === 0 ? 'ALL PASS' : `${failures.length} FAILURE(S)`}\n`)
if (failures.length > 0) process.exitCode = 1
