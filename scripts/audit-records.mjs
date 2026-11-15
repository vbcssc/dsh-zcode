#!/usr/bin/env node
/**
 * Measure whether the durable-record system is actually USED, from the sessions on this
 * machine, and print the numbers the persona's design depends on.
 *
 * Why this exists: `unit:guard` and `e2e:guard` prove the record exemption is wired; the live
 * probes in `.dsh/probe` proved a model will read a two-entry record that sits in a four-file
 * project and repeats the on-screen error verbatim. None of that says the system works in
 * real use, where the record is hundreds of lines and the reader is in the middle of a
 * failing loop. Two hand measurements prompted this script and disagreed with the probes:
 *
 *   - record reads outnumbered writes ~15:1, but most reads were `grep -n "3693"
 *     项目跟踪.md` — checking a number, not looking for a lesson;
 *   - of the sessions where the model repeated its OWN mistake, over half never opened a
 *     record at all.
 *
 * So the question this answers is narrow and answerable: when the model is stuck in a
 * repeated failure, did it consult the records? Everything else here exists to make that
 * number trustworthy.
 *
 * Usage:
 *   node scripts/audit-records.mjs                 # whole home, summary
 *   node scripts/audit-records.mjs --verbose       # + the repeated signatures themselves
 *   node scripts/audit-records.mjs --limit 200     # first N sessions (fast check)
 *   node scripts/audit-records.mjs --json          # machine-readable
 *
 * Exit code is 0 (this reports, it does not gate). It is not in `npm run doctor` on purpose:
 * it reads the user's whole session history, which a gate has no business doing.
 *
 * ── the four decisions that decide whether the number is honest ───────────────────────────
 *
 * 1. PAIRING. A `tool/call` event carries `callId`; its result carries the same id at
 *    `message.toolCallId`, NOT at the top level. Reading `data.toolCallId` silently pairs
 *    nothing and every failure count comes out 0 — this is how the first version of this
 *    analysis reported "no failures anywhere".
 *
 * 2. WHAT COUNTS AS A FAILURE. Two renderers are live in the wild: dsh's `tool-bash` appends
 *    `[exit code: N]` only for non-zero exits, while older/other profiles render
 *    `exit=N` / `--- stderr ---`. Both are matched. A result marked `isError` is a failure
 *    too, but those are mostly the tool refusing to run at all, which is decision 3's job.
 *
 * 3. WHAT COUNTS AS "THE SAME MISTAKE". The signature must be specific enough that two
 *    different causes never collide. A Python traceback identified by its `Traceback` header
 *    collapsed 33 unrelated crashes into one "repeated error"; identifying it by its final
 *    exception line fixed that. Signatures are then normalised (`:L:C`, `Nms`, `ADDR`) so the
 *    same cause in the same file compares equal across attempts.
 *
 * 4. WHAT IS NOT THE MODEL'S MISTAKE. `unknown tool "bash"`, `sandbox-local windows-acl ...`,
 *    `SetNamedSecurityInfoW failed`, ripgrep regex rejections, `EPERM`/`EBUSY`, timeouts,
 *    aborts — these repeat because the environment is broken, and a model cannot record its
 *    way out of them. They are counted separately (`environmentRepeats`) and excluded from
 *    the headline number, because including them would inflate "the model keeps making the
 *    same mistake" with cases where the model had no move to make.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** The records the persona tells the model to keep, plus the session scratchpad directory. */
const RECORD_FILES = ['经验教训.md', '项目跟踪.md', '.dsh/notes/']

/** Spellings that name a scratchpad file, for calls that carry no `.dsh/` prefix. */
const NOTES_MARKERS = ['notes.md', 'notes/']

/**
 * Failures caused by a broken tool or environment rather than by a wrong idea.
 *
 * Kept as one expression with a comment per family: adding to this list is a judgement call
 * that changes the headline number, so each entry should be defensible on its own.
 */
const ENVIRONMENT_FAILURE = new RegExp([
  'unknown tool',                    // the tool was not mounted in that profile
  'sandbox-local',                   // win32 ACL sandbox refused to start
  'SetNamedSecurityInfo',            // same, different layer
  'grantWrite',                      // same
  'ripgrep: rg: regex parse error',  // the search tool rejected the pattern
  '\\bEPERM\\b', '\\bEBUSY\\b',      // file held by another process
  'access is denied', 'Permission denied',
  'tool call timed out',             // host timeout, not a wrong answer
  'tool call aborted',
  'interrupted after it was recorded', // upstream rc.2 defect, see CLAUDE.md §3.1
].join('|'), 'i')

/** Flatten a tool result to the text a human would read. */
function resultText(data) {
  return (data?.message?.content ?? data?.content ?? [])
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/**
 * Non-zero exit or tool error, from either renderer.
 * @returns `{ kind, text }` or undefined when the call succeeded.
 */
function failureOf(data) {
  if (data === undefined) return undefined
  if (data.isError === true || data.message?.isError === true) return { kind: 'error', text: resultText(data) }
  const body = resultText(data)
  const exit = /\[exit code: ([1-9]\d*)\]/.exec(body) ?? /\bexit=([1-9]\d*)\b/.exec(body)
  return exit ? { kind: `exit${exit[1]}`, text: body } : undefined
}

/**
 * Identity of a failure, specific enough that different causes never collide.
 *
 * A traceback is keyed by its exception line: `Traceback (most recent call last):` is the
 * same prefix for every Python crash, and keying on it turned 33 unrelated failures into one
 * apparent repetition. Volatile parts are normalised so the same cause compares equal.
 */
function signature(failure) {
  const lines = failure.text.split('\n').map(line => line.replace(/\s+/g, ' ').trimEnd()).filter(line => line.trim())
  const tracebackAt = lines.lastIndexOf('Traceback (most recent call last):')
  let picked
  if (tracebackAt !== -1) {
    picked = lines.slice(tracebackAt + 1).filter(line => !/^\s/.test(line))[0] ?? lines[lines.length - 1]
  } else {
    picked = lines.find(line => /error|FAIL|failed|✖|not found|undefined|assert/i.test(line))
      ?? lines.find(line => !/^(-{3}|\/|exit=|\[)/.test(line))
      ?? ''
  }
  const normalised = picked
    .replace(/:\d+:\d+/g, ':L:C')
    .replace(/\d+ms/g, 'Nms')
    .replace(/0x[0-9a-f]+/gi, 'ADDR')
    .replace(/'[^']{20,}'/g, "'…'")
    // Scratch paths carry a random suffix per run (`...\dsh\qt-symbol-lookup-is`) and a
    // per-session Temp directory; leaving them in splits one recurring failure into a dozen
    // separate-looking signatures, which hides exactly the repetition being measured.
    .replace(/([\\/](?:Temp|tmp)[\\/][^\s:)'"]*)/gi, '<SCRATCH>')
    .replace(/[\\/][^\s:)'"]*?-[0-9a-z]{6,}(?=[\\/\s:)'"]|$)/gi, '<RANDOM>')
  return `${failure.kind}::${normalised.slice(0, 120)}`
}

/**
 * Decompress a session file.
 *
 * The file is NOT one zstd frame: it is thousands of independently compressed frames appended
 * as the log grows (a 23 MB session holds 13,186 of them). Node's `zstdDecompressSync` and
 * `createZstdDecompress` both stop at the end of the FIRST frame — on that 23 MB file they
 * return 266 bytes, so every `tool/call` count silently came out 0. The frames are therefore
 * located by magic number and decoded one at a time.
 *
 * A frame that fails to decode is skipped rather than failing the file: a session can be
 * truncated mid-append, and the events before the tear are still worth counting.
 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function readSessionText(file) {
  const bytes = readFileSync(file)
  const starts = []
  for (let at = bytes.indexOf(ZSTD_MAGIC); at !== -1; at = bytes.indexOf(ZSTD_MAGIC, at + 1)) starts.push(at)
  if (starts.length === 0) return bytes.toString('utf8')
  const parts = []
  for (let index = 0; index < starts.length; index += 1) {
    const frame = bytes.subarray(starts[index], starts[index + 1] ?? bytes.length)
    try { parts.push(zstdDecompressSync(frame)) } catch {}
  }
  return Buffer.concat(parts).toString('utf8')
}

/** Every `.jsonl.zstd` under a session root, depth-first. */
function findSessionFiles(root) {
  const found = []
  const walk = directory => {
    let entries
    try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.jsonl.zstd')) found.push(path)
    }
  }
  walk(root)
  return found.sort()
}

/** Parse a session file into the two things the analysis needs. */
function readSession(file) {
  let raw
  try { raw = readSessionText(file) } catch { return undefined }
  const events = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch {}
  }
  if (events.length === 0) return undefined
  const header = events.find(event => event.type === 'session')

  const results = new Map()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    // The id lives on the message: reading `data.toolCallId` pairs nothing at all.
    results.set(event.data?.message?.toolCallId, event.data)
  }
  const calls = events
    .filter(event => event.type === 'tool/call')
    .map(event => {
      let args = {}
      try { args = JSON.parse(event.data.arguments) } catch {}
      return { seq: event.seq, name: event.data.name, args, result: results.get(event.data.callId) }
    })

  /** Did this call read one of the records — through the read tool or a shell command? */
  const touchesRecord = call => {
    if (call.name === 'read') {
      const path = String(call.args.file_path ?? call.args.path ?? '')
      return RECORD_FILES.some(file => path.includes(file))
    }
    if (call.name === 'bash') {
      const command = String(call.args.command ?? '')
      // A `cd "<cwd>"` prologue mentions the working directory, which may itself sit under a
      // path containing a record name; strip the prologue so only the real target counts.
      const body = command.replace(/^\s*(cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*)+/g, '')
      return RECORD_FILES.some(file => body.includes(file.replace('.dsh/', '')))
    }
    return false
  }
  const touchesNotes = call => (['read', 'bash'].includes(call.name)
    && NOTES_MARKERS.some(marker => String(call.args.file_path ?? call.args.command ?? '').includes(marker)))

  const reads = calls.filter(call => touchesRecord(call))
  const writes = calls.filter(call => ['write', 'edit'].includes(call.name)
    && RECORD_FILES.some(file => String(call.args.file_path ?? '').includes(file)))

  const failures = calls
    .map(call => ({ seq: call.seq, failure: failureOf(call.result) }))
    .filter(entry => entry.failure !== undefined)

  /** Signatures that occurred more than once — the observation "it made the same mistake". */
  const counts = new Map()
  for (const { failure } of failures) {
    const key = signature(failure)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const repeats = [...counts.entries()].filter(([, count]) => count >= 2)

  return {
    file,
    cwd: header?.cwd,
    createdAt: header?.createdAt,
    reads: reads.length,
    writes: writes.length,
    notesReads: calls.filter(touchesNotes).length,
    failures: failures.length,
    repeats,
    firstFailureSeq: failures[0]?.seq,
    readsAfterFirstFailure: failures.length === 0 ? 0 : reads.filter(call => call.seq > failures[0].seq).length,
  }
}

const report = []
const check = (name, ok, detail = '') => {
  report.push({ name, ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`)
}

function main() {
  const argv = process.argv.slice(2)
  const verbose = argv.includes('--verbose')
  const asJson = argv.includes('--json')
  const limitAt = argv.indexOf('--limit')
  const limit = limitAt === -1 ? undefined : Number(argv[limitAt + 1])
  const rootAt = argv.indexOf('--root')
  const root = rootAt === -1 ? join(homedir(), '.dsh', 'sessions') : argv[rootAt + 1]

  let files
  try { files = findSessionFiles(root) } catch { files = [] }
  if (files.length === 0) {
    process.stdout.write(`audit-records: no session files under ${root}\n`)
    return 0
  }
  if (limit !== undefined && Number.isFinite(limit)) files = files.slice(0, limit)

  const sessions = []
  for (const file of files) {
    const parsed = readSession(file)
    if (parsed !== undefined) sessions.push(parsed)
  }

  // Split repeats into "the model's own wrong idea" and "the environment was broken".
  let cognitiveSessions = 0
  let cognitiveNeverRead = 0
  let cognitiveReadAfter = 0
  let cognitiveRepeatEvents = 0
  let environmentSessions = 0
  const worstRepeat = new Map()
  const topSignatures = []
  for (const session of sessions) {
    const cognitive = session.repeats.filter(([key]) => !ENVIRONMENT_FAILURE.test(key))
    const environmental = session.repeats.filter(([key]) => ENVIRONMENT_FAILURE.test(key))
    if (environmental.length > 0) environmentSessions += 1
    for (const [key, count] of session.repeats) topSignatures.push({ key, count, file: session.file })
    if (cognitive.length === 0) continue
    cognitiveSessions += 1
    cognitiveRepeatEvents += cognitive.reduce((total, [, count]) => total + count - 1, 0)
    if (session.reads === 0) cognitiveNeverRead += 1
    else if (session.readsAfterFirstFailure > 0) cognitiveReadAfter += 1
    const worst = Math.max(...cognitive.map(([, count]) => count))
    worstRepeat.set(worst, (worstRepeat.get(worst) ?? 0) + 1)
  }

  const totalReads = sessions.reduce((total, session) => total + session.reads, 0)
  const totalWrites = sessions.reduce((total, session) => total + session.writes, 0)
  const noteReads = sessions.reduce((total, session) => total + session.notesReads, 0)
  const touched = sessions.filter(session => session.reads > 0 || session.writes > 0).length

  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      sessionsScanned: sessions.length,
      sessionsTouchingRecords: touched,
      recordReads: totalReads,
      recordWrites: totalWrites,
      notesReads: noteReads,
      sessionsRepeatingOwnMistake: cognitiveSessions,
      ofThoseNeverReadRecord: cognitiveNeverRead,
      ofThoseReadAfterFirstFailure: cognitiveReadAfter,
      repeatedMistakeEvents: cognitiveRepeatEvents,
      sessionsWithEnvironmentRepeats: environmentSessions,
    }, null, 2)}\n`)
    return 0
  }

  process.stdout.write(`\nsessions scanned: ${sessions.length}\n`)
  process.stdout.write(`  touching a record at all: ${touched}\n`)
  process.stdout.write(`  record writes: ${totalWrites}   record reads: ${totalReads}   notes.md reads: ${noteReads}\n`)
  process.stdout.write(`\nthe question: when the model repeated its own mistake, did it read the records?\n`)
  process.stdout.write(`  sessions repeating their own mistake: ${cognitiveSessions}\n`)
  if (cognitiveSessions > 0) {
    const share = Math.round(cognitiveNeverRead / cognitiveSessions * 100)
    process.stdout.write(`    never opened a record        : ${cognitiveNeverRead}  (${share}%)\n`)
    process.stdout.write(`    read one after a failure     : ${cognitiveReadAfter}  (${Math.round(cognitiveReadAfter / cognitiveSessions * 100)}%)\n`)
    process.stdout.write(`  repeated-mistake events: ${cognitiveRepeatEvents}\n`)
    process.stdout.write(`  worst repeat count: ${[...worstRepeat.entries()].sort((a, b) => a[0] - b[0]).map(([count, n]) => `${count}x:${n}s`).join(' ')}\n`)
  }
  process.stdout.write(`\nexcluded as environment/tool failures (not the model's mistake): ${environmentSessions} sessions\n`)
  if (verbose) {
    process.stdout.write('\ntop repeated signatures (all kinds):\n')
    for (const { key, count } of topSignatures.sort((a, b) => b.count - a.count).slice(0, 20)) {
      process.stdout.write(`  ${String(count).padStart(4)}  ${ENVIRONMENT_FAILURE.test(key) ? '[env] ' : '      '}${key.slice(0, 110)}\n`)
    }
  }
  process.stdout.write('\naudit-records is a report, not a gate: exit 0 regardless.\n')
  return 0
}

main()
