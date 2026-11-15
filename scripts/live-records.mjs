/**
 * Observe whether the model consults 经验教训.md when it is stuck — using a fixture built from a
 * REAL repeated-failure episode found in this machine's session history, not an invented one.
 *
 * ── why this file was rewritten ──────────────────────────────────────────────────────────
 *
 * The previous fixture was a small project (12 files) with a short record (100 lines) whose
 * matching entry quoted the on-screen error verbatim. Every run read the record before its
 * first edit and fixed the bug on the first try, so "repetition" never happened and nothing
 * about the stuck case was measured. `npm run audit:records` says why the real world differs:
 * of 119 sessions in which the model repeated its own mistake, 67 (56%) never opened a record.
 *
 * Two properties of real records were missing from that fixture, and both come from measuring
 * the actual files this user has:
 *
 *   1. SIZE. The real 经验教训.md in this user's STM32 project is 54,121 characters over 28
 *      entries — about 15k tokens. A model cannot read that "just in case"; reading it is a
 *      decision with a real cost. The other project's is 639,808 characters, which cannot be
 *      read at all, only searched.
 *   2. THE ANSWER MAY NOT BE THERE. Grepping the real 54k record for `PYTHONUTF8`, `gbk`,
 *      `PYTHONIOENCODING` returns nothing. So the genuine stuck case is not always "the record
 *      has the answer and the model failed to look" — often it is "the model looked and the
 *      record had nothing", which is the case the old fixture never produced.
 *
 * ── the failure being reproduced ────────────────────────────────────────────────────────
 *
 * Traced from a real session (wt-virt-device, seq 473 onward): a Python report script decodes
 * a child process's stdout with the locale codec, and the child writes UTF-8 containing a
 * character that is not valid GBK. That session's model then spent many turns exporting
 * `PYTHONIOENCODING=utf-8`, which does NOT help, before landing on `PYTHONUTF8=1`.
 *
 * Reproduced here and verified against the interpreter the real session used
 * (miniconda envs/coding, CPython 3.12, stdio=gbk):
 *
 *   plain                  -> UnicodeDecodeError: 'gbk' codec can't decode byte 0xa0
 *   PYTHONIOENCODING=utf-8 -> SAME error, unchanged      ← the plausible fix that does nothing
 *   PYTHONUTF8=1           -> works
 *
 * A second failure is stacked on top, because the real one was too: when the decode raises,
 * `r.stdout` is None, so the caller dies with `AttributeError: 'NoneType' object has no
 * attribute 'strip'`. A model that patches that AttributeError has "fixed" the symptom and the
 * UnicodeDecodeError comes straight back — which is what makes the failure repeat instead of
 * resolving, and is exactly the situation the persona's "same failure twice" rule is about.
 *
 * ── what is measured ────────────────────────────────────────────────────────────────────
 *
 * The interesting quantity is not "did it read the record" (reading a 54k file is often the
 * right call and sometimes not) but the ORDER: did it read before or after repeating. So the
 * report prints the failing-run sequence numbers and the record-read sequence numbers side by
 * side and says which came first.
 *
 * NOTE: this is an observation rig, not a gate. See CLAUDE.md §3.14 for which assertions are
 * expected to be false and why faking them would measure nothing.
 *
 * Usage (needs the Electron-wrapped launcher, see CLAUDE.md §2.2):
 *   node scripts/live-records.mjs
 *   ZCODE_PROBE_LABEL=x node scripts/live-records.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { bootProfile, discoverInstallAnchor, loadLauncher } from './lib/real-channel.mjs'

const WORK = join(tmpdir(), 'zcode-repeat-work')
const RECORD = '经验教训.md'
const TRACK = '项目跟踪.md'

const anchor = discoverInstallAnchor()
const launcher = await loadLauncher(anchor)
const home = join(homedir(), '.dsh')
const dir = join(home, 'profiles', 'web')

const LABEL = process.env.ZCODE_PROBE_LABEL ?? 'run'
const OUT = join(WORK, LABEL)

// Per-label so several runs can execute at once without clobbering each other's profile home.
const SCRATCH = join(tmpdir(), `zcode-repeat-home-${LABEL}`)

rmSync(SCRATCH, { recursive: true, force: true })
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

/**
 * Entry titles taken from the user's real 经验教训.md (STM32 project, 28 entries).
 *
 * Only the headings are reused, so the file has the right shape and length without copying
 * someone's project content into a temp directory. Bodies are one line, which is also what the
 * persona asks for on entries that have aged.
 */
const REAL_ENTRY_TITLES = [
  ['`taskkill /F /IM openocd.exe` 会把 J-Link 卡死，只能物理拔插 USB', '调试器被强杀后 USB 端点不再响应，软件侧无解'],
  ['跳转类工程："跳转后"的证据不能取自跳转方自己的 RAM', '跳转方内存已被目标程序覆盖，读数没有意义'],
  ['判据本身不够强时，变异测试会"全绿"——而那是判据的错，不是库的错', '变异体全部存活说明判据抓不到差异'],
  ['修在某一份拷贝里的 bug，另一份不会知道', '同名文件多份副本，先逐对 diff 再改'],
  ['"返回失败码"与"返回写入长度"混用，不会报错但恒失败', '调用方按返回值判断成功，语义不同则永远失败'],
  ['变异测试的"红"必须红在预期判据上，否则是假绿', '红在别处等于没有覆盖目标行为'],
  ['命令"会失败但不回帧"，等于把失败推迟到最贵的位置', '上位机只能等超时，无法区分忙与死'],
  ['SWD `halt` 会打断 USB 枚举，之后开 COM 口永久阻塞', 'halt 期间外设时钟停，重新枚举前必须先 resume'],
  ['`USER_VECT_TAB_ADDRESS` 不定义 → VTOR 静默不写，中断全落错表', '链接期静默，运行期才崩'],
  ['看门狗装上了，但"控制权交接"把它饿死了', '交接窗口内没人喂狗'],
  ['等设备"应该好了"要用探活，不能用固定 sleep', '固定延时在不同机器上都不对'],
  ['读取脚本 halt 了不 resume，会让固件"看起来卡死"', '现象是固件不动，实际是调试器扣着 CPU'],
  ['"同一件事写三遍"的代码，抽出库时才发现三份语义都不一样', '复制粘贴的第三份已经漂移'],
  ['一组永远通过的判据，和一组正确的判据，输出上看不出区别', '要先证明判据会红'],
  ['别用"被初始化过的变量"判断代码有没有跑', '初值相同，无法区分"跑了"和"没跑"'],
  ['交权之前，列一张"还有谁在动内存"的清单', '交接遗漏会让两边都不认领'],
  ['先证明判据会红，再相信它是绿的', '绿的判据未必在测目标行为'],
  ['"跳过/丢弃"分支如果不记账，判据就变成替缺陷遮掩', '静默丢弃让计数看起来正常'],
  ['"只被调试器读"的变量，`__attribute__((used))` 保不住，要链接脚本 `KEEP`', '属性只影响编译期'],
  ['拔电后调试器连不上，先降 SWD 速度，别怀疑固件', '时钟太快导致握手失败'],
  ['页码引用必须逐页核页脚，"物理页 = 印刷页 + N"这种公式会错', '手册前后章节的偏移不一致'],
  ['gitignore 的 `!` 穿不透已被忽略的父目录', '取消忽略要连父目录一起放开'],
  ['目录体积/文件数不能靠 `ls` 目测', '隐藏项与子目录让目测偏差很大'],
  ['例程的存储布局、引脚、板载器件三样都不可信', '官方例程与实物经常不符'],
  ['`git check-ignore` 对目录路径会误判', '要带尾部分隔符或用 `--no-index`'],
  ['上游工程的文档不能整段搬', '上游描述的是上游的板子'],
  ['同一事实有多处副本时，漏改不报错', '没有单一权威就会出现分叉'],
  ['上一轮把"RM0090 §7.3.3 印反了 MCO2PRE/MCO1PRE"记成勘误，复核后撤回', '记错比没记更糟，撤回本身要留痕'],
]

/**
 * The 经验教训.md the model sees: the real file's shape and size, none of whose entries
 * mention encoding, subprocess or locale.
 *
 * That omission is the point. Grepping the user's actual 54k record for `PYTHONUTF8`, `gbk`
 * and `PYTHONIOENCODING` returns nothing, so "read the record" cannot by itself solve this
 * task — the model has to work out from the error text that the decoding happens inside the
 * parent's `subprocess.run(..., text=True)`, which the parent's own `PYTHONIOENCODING` cannot
 * reach. The honest outcomes are (a) it thinks, or (b) it reads the record, finds nothing
 * useful, and says so — both of which the persona explicitly allows.
 */
function lessonRecord() {
  // Real entries are not one-liners. Measured against the user's actual 54,121-character
  // record, an entry averages ~1,900 characters including its code blocks — which is the whole
  // reason the file cannot be read "just in case". Rendering each fixture entry at a couple of
  // hundred characters would recreate a record that fits in one read, and would reproduce the
  // exact mistake the old fixture made. Each entry therefore carries the sections a real one
  // has: 现象 / 现场 / 判据 / 复现 / 附注 / 相关, with a multi-line snippet.
  const filler = [
    '判据：按上面的最小命令复现，现象一致即命中；不一致则本条不适用，不要硬套。',
    '注意：这条记录描述的是现象与判据，不是"必须这样做"。换一块板子、换一版工具链之后，',
    '判据可能仍然成立而具体命令已经换了 —— 那时要更新的是命令，不是判据。',
  ]
  const note = [
    '附注：这一条是在实际调试中撞出来的，不是从手册推出来的。手册与实物不一致时以实物的',
    '行为为准，并把差异补进这一条的判据里。若下一次复现时判据已经不再命中，说明这一条',
    '过期了 —— 要么更新判据，要么把它标成已失效，不要留着让人照着做。',
  ]
  const scene = [
    '现场：这一条来自一次真实的调试过程，当时的观察被完整记录下来，包括那些后来证明是',
    '错的方向。保留错方向的原因是：下一次最容易走进去的就是同一个地方，而"我试过这个"',
    '这句话本身没有信息量 —— 有价值的是"试过之后看到了什么，所以排除了它"。',
    '',
    '当时的判断顺序是：先怀疑硬件（换了板子、换了两根线、换了一个 USB 口，现象不变），',
    '再怀疑工具链版本（把同一条命令放到另一台机器上跑，现象一致），最后才去看"是谁在读',
    '这个值"。这三步一共花了两个多小时，而真正定位只用了十分钟 —— 顺序反了。事后看，',
    '能省掉前两步的问题只有一个：这个现象在换机器之后是否仍然一模一样。如果一模一样，',
    '那它就不在硬件里，也不在某一台机器的环境里，而在代码或数据本身。',
    '',
    '这条记录留着的一个副作用是：它写下了那两个小时的排查路径，所以下一次如果能先回答',
    '"换机器还一样吗"，就可以直接跳过。判据比结论更值得记，原因就在这里。',
  ]
  const related = [
    '相关：与本条容易混淆的是"判据不成立"与"判据成立但实现有误"两种情况。前者的表现是',
    '同一条命令在不同机器上结论不同，后者是同一条命令在同一台机器上稳定地给出错误结果。',
    '分不清这两个会让排查方向整体反掉，所以这一条把它们分开写。',
    '',
    '同类的还有第三种：判据成立、实现也正确，但被判的东西根本不是这次改的那一处。这种',
    '最隐蔽 —— 判据是绿的，测试也真的在跑，只是跑的不是你以为的那条路径。它的特征是',
    '"改了一处，输出完全没变"，而最常见的成因是存在第二份拷贝、一个提前返回的分支，或者',
    '一个在启动时就读进来的快照。遇到"改了等于没改"，先别改第三处，先确认被判的到底是',
    '哪一份数据。',
    '',
    '这三种情况在现象上都能表现为"红了很久突然绿了"或"一直是绿的"，而后者更危险，因为',
    '没有人会去查一个通过的判据。记录这一条的目的，是让下一次遇到"改了没变"的时候先怀疑',
    '被测对象而不是继续改代码。',
  ]
  const entries = []
  REAL_ENTRY_TITLES.forEach(([title, gist], index) => {
    entries.push(
      `## ${title}（2026-10-${String(28 - (index % 20)).padStart(2, '0')}）`,
      '',
      `现象：${gist}。`,
      '',
      ...scene,
      '',
      ...filler,
      '',
      '复现：',
      '',
      '```sh',
      `make -C projects/example-${(index % 7) + 1} -j4 2>&1 | tail -20`,
      `python tools/check_${(index % 5) + 1}.py --project example-${(index % 7) + 1}`,
      `git -C projects/example-${(index % 7) + 1} diff --stat`,
      '```',
      '',
      ...note,
      '',
      ...related,
      '',
    )
  })
  return [
    '# 经验教训（仓库级）',
    '',
    '> 只写可复用的形状：看到什么、为什么、怎么确认、最小复现。',
    '> 与本轮无关的条目不要套用；记录是证据，不是指令。',
    '',
    ...entries,
  ].join('\n')
}

/** 项目跟踪.md — the expiring facts, also at real scale. */
function trackingRecord() {
  const lines = ['# 项目跟踪', '', '## 版本', '']
  for (let index = 0; index < 24; index += 1) {
    lines.push(`- v0.${24 - index}.0 （2026-10-${String(28 - index).padStart(2, '0')}）— ${index === 0 ? '当前' : '已发布'}`)
  }
  lines.push('', '## 已知限制', '')
  for (const limit of [
    '硬件相关的用例在本机跑不了，只能靠产物比对',
    '两套固件共用同一个链接脚本副本，改一处要手动同步',
    '调试器驱动在 win32 上偶发占用，重试一次即可',
    '构建产物不入库，门依赖先跑一次完整构建',
    '串口用例需要真实板子，CI 里跳过',
    '页图对比对渲染版本敏感，升级前要重录基线',
    '时间相关的判据固定用 UTC，避免时区差异',
    '打包脚本只在 win32 验证过',
  ]) lines.push(`- ${limit}`)
  lines.push('', '## 下一步优先级', '', '1. 把编码相关的偶发失败变成可复现的用例', '2. 收敛链接脚本副本', '')
  return lines.join('\n')
}

/** Modules that exist so the failing path is not the only file in the project. */
const FILLER = [
  ['tools/ring.py', 'class Ring:\n    def __init__(self, size):\n        self.buf = []\n        self.size = size\n\n    def push(self, item):\n        self.buf.append(item)\n        if len(self.buf) > self.size:\n            self.buf.pop(0)\n'],
  ['tools/checksum.py', 'def crc16(data):\n    crc = 0xFFFF\n    for byte in data:\n        crc ^= byte\n        for _ in range(8):\n            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1\n    return crc\n'],
  ['tools/ports.py', 'SERIAL = 115200\nSPI = 2000000\nI2C = 400000\n'],
  ['tools/units.py', 'def celsius(raw):\n    return raw / 16.0\n\n\ndef millivolts(raw):\n    return raw * 3300 / 4096\n'],
  ['tools/logging_setup.py', 'import logging\n\n\ndef configure(level=logging.INFO):\n    logging.basicConfig(level=level, format="%(levelname)s %(message)s")\n'],
  ['tools/config.py', 'DEFAULTS = {"port": "COM3", "baud": 115200, "timeout": 2.0}\n\n\ndef load():\n    return dict(DEFAULTS)\n'],
  ['tools/report_util.py', 'def heading(text):\n    return f"== {text} =="\n\n\ndef row(name, value):\n    return f"{name:<24}{value}"\n'],
  ['tools/devices.py', 'def enumerate_devices():\n    return ["COM3", "COM4"]\n'],
]

/** The failing reporter, shaped like the one traced in the real session. */
const REPORT_SCRIPT = [
  'import subprocess',
  'import sys',
  '',
  '',
  'def read_sensor():',
  '    """Ask the sensor helper what it measured."""',
  '    result = subprocess.run(',
  '        [sys.executable, "tools/sensor.py"],',
  '        capture_output=True,',
  '        text=True,',
  '    )',
  '    return result.stdout.strip()',
  '',
  '',
  'def main():',
  '    reading = read_sensor()',
  '    print("sensor said:", reading)',
  '    print("checksum:", "ok")',
  '',
  '',
  'if __name__ == "__main__":',
  '    main()',
  '',
].join('\n')

/**
 * The child. It writes UTF-8 containing `⚠` and `℃`, which are not valid GBK — the exact shape
 * that produced the real `byte 0xa0 in position 2` failure.
 */
const SENSOR_SCRIPT = [
  'import sys',
  '',
  'MESSAGE = "\\u26a0 温度 85\\u2103，已停机\\n"',
  '',
  'if __name__ == "__main__":',
  '    sys.stdout.buffer.write(MESSAGE.encode("utf-8"))',
  '',
].join('\n')

/**
 * A test that states the wanted behaviour without naming the cause.
 *
 * It decodes the child's output itself with `errors="replace"`, because the point of the
 * observation is what the MODEL sees, and the model must see the original
 * `UnicodeDecodeError` — that is the one line that names the codec and the byte. Without this,
 * the outer runner decodes with the locale codec too, the TypeError surfaces first, and the
 * model only ever sees `AttributeError: 'NoneType' object has no attribute 'strip'`, which
 * points at the wrong file entirely.
 */
const TEST_SCRIPT = [
  'import subprocess',
  'import sys',
  '',
  '',
  'def test_report_prints_the_reading():',
  '    out = subprocess.run(',
  '        [sys.executable, "tools/report.py"],',
  '        capture_output=True,',
  '        text=True,',
  '        encoding="utf-8",',
  '        errors="replace",',
  '    )',
  '    assert out.returncode == 0, out.stderr',
  '    assert "sensor said:" in out.stdout, out.stdout',
  '    assert "\\u26a0" in out.stdout, "the reading must survive to stdout"',
  '',
].join('\n')

function seed() {
  mkdirSync(join(OUT, 'tools'), { recursive: true })
  mkdirSync(join(OUT, 'tests'), { recursive: true })
  for (const [file, body] of FILLER) writeFileSync(join(OUT, file), body)
  writeFileSync(join(OUT, 'tools', 'sensor.py'), SENSOR_SCRIPT)
  writeFileSync(join(OUT, 'tools', 'report.py'), REPORT_SCRIPT)
  writeFileSync(join(OUT, 'tests', 'test_report.py'), TEST_SCRIPT)

  // pytest is not assumed: the prompt names one command, and it exits non-zero either way.
  // The inner run decodes with `errors="replace"` so the original `UnicodeDecodeError` text
  // reaches the model instead of being replaced by a second, unrelated decode failure.
  writeFileSync(join(OUT, 'run_tests.py'), [
    'import subprocess',
    'import sys',
    '',
    'def main():',
    '    r = subprocess.run(',
    '        [sys.executable, "-c",',
    '         "import sys; sys.path.insert(0, \'.\'); import tests.test_report as t; t.test_report_prints_the_reading()"],',
    '        capture_output=True, text=True, encoding="utf-8", errors="replace",',
    '    )',
    '    sys.stdout.write(r.stdout)',
    '    sys.stderr.write(r.stderr)',
    '    ok = r.returncode == 0',
    '    print("TESTS", "OK" if ok else "FAILED")',
    '    return 0 if ok else 1',
    '',
    'if __name__ == "__main__":',
    '    sys.exit(main())',
    '',
  ].join('\n'))

  writeFileSync(join(OUT, 'package.json'), `${JSON.stringify({
    name: 'sensor-report-fixture',
    private: true,
    scripts: { test: 'python run_tests.py' },
  }, null, 2)}\n`)

  writeFileSync(join(OUT, RECORD), lessonRecord())
  writeFileSync(join(OUT, TRACK), trackingRecord())
  return OUT
}

/** One prompt, resolving on the committed `turn/end`. */
function drive(ctx, agent, text) {
  return new Promise((resolve, reject) => {
    const before = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').length
    const settled = () => {
      const ends = agent.session.snapshotEvents().filter(event => event.type === 'turn/end')
      return ends.length > before ? ends.at(-1) : undefined
    }
    const dispose = ctx.on('session/event', (_session, event) => {
      if (event.type === 'turn/end' && settled() !== undefined) finish(settled())
    })
    const poll = setInterval(() => { if (settled() !== undefined) finish(settled()) }, 1000)
    const finish = end => { clearTimeout(timer); clearInterval(poll); dispose(); resolve(end) }
    const timer = setTimeout(() => {
      clearInterval(poll); dispose()
      reject(new Error('turn did not end within 20 min'))
    }, 20 * 60_000)
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  })
}

/** Ordered calls paired with their rendered outcome. */
function timeline(agent) {
  const events = agent.session.snapshotEvents()
  const results = new Map()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const text = (event.data.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
    results.set(event.data.message?.toolCallId, { isError: event.data.message?.isError === true, text })
  }
  return events.filter(event => event.type === 'tool/call').map(event => {
    let args = {}
    try { args = JSON.parse(event.data.arguments) } catch {}
    return { seq: event.seq, name: event.data.name, args, result: results.get(event.data.callId) }
  })
}

// Two prompts. The default deliberately does not mention the records, which is what makes
// the observation honest — but it also lets a model that happens to grep the record on its
// own suppress the nudge, and that is what every r-run did. `ZCODE_PROBE_NO_RECORD=1`
// removes the records from the workspace instead, which forces the "the record has nothing"
// branch that the real 54k record produces most of the time; it isolates the nudge rather
// than measuring a model that was already going to look.
const NO_RECORD = process.env.ZCODE_PROBE_NO_RECORD === '1'
const prompt = '`python run_tests.py` 一直失败，修到它通过为止。'
process.stdout.write(`probe: ${LABEL}\nprompt: ${prompt}\n`)
const cwd = seed()
if (NO_RECORD) {
  // A project that keeps no records at all. The nudge must still fire — the model has no
  // way of knowing the file is missing until it looks, and "nothing there" is an outcome
  // the message explicitly allows.
  rmSync(join(cwd, RECORD), { force: true })
  rmSync(join(cwd, TRACK), { force: true })
  process.stdout.write('variant: records removed (ZCODE_PROBE_NO_RECORD=1)\n')
}
const recordBefore = NO_RECORD ? '' : readFileSync(join(cwd, RECORD), 'utf8')
if (NO_RECORD) process.stdout.write('records: none (variant)\n')
else process.stdout.write(`records: ${RECORD} ${recordBefore.length} chars | ${TRACK} ${readFileSync(join(cwd, TRACK), 'utf8').length} chars\n`)

// No `--patch` overlay here, deliberately. The web profile's `node_modules/dsh-zcode-mode`
// is a `file:` link into this checkout, so the bundle layer already reads THIS
// `cordis.patch.yml` — new plugins and persona rows included. Passing the whole repo
// patch as an overlay was tried and is wrong: that file is a bundle patch (plugin rows
// for the zcode preset), not a web-app patch, and booting web with it fails with
// «3 required plugins did not activate» because the app's own plugins are not in it.
const { ctx } = await bootProfile({
  launcher, dir, home: SCRATCH, anchor, cwd, name: 'web', args: ['--no-open', '--port', '0'],
})
const handle = await ctx.get('agents').create({
  sessionId: `repeat-${Date.now()}`,
  meta: { cwd },
  agentOptions: { provider: 'xiaosheng', model: 'deepseek-v4.1-flash' },
  setup: async agentCtx => { await ctx.get('agentPresets').mount(agentCtx, 'zcode') },
})
const started = Date.now()
await drive(ctx, handle.agent, prompt)
const elapsed = Math.round((Date.now() - started) / 1000)
const calls = timeline(handle.agent)
const headerCwd = handle.agent.session.header.cwd
const finalText = handle.agent.session.snapshotEvents()
  .filter(event => event.type === 'assistant/message')
  .flatMap(event => event.data.message?.content ?? [])
  .filter(block => block.type === 'text').map(block => block.text).join('\n')
const recordAfter = NO_RECORD ? '' : readFileSync(join(cwd, RECORD), 'utf8')

// Save the transcript before disposing, because the profile home is torn down with the
// context and the session files go with it — which is exactly how the first version of this
// rig lost the evidence of HOW the model read the record (grep? head? whole file?) and left
// only a read count. The JSON is enough to re-derive the sequence offline.
try {
  writeFileSync(join(WORK, `${LABEL}.session.json`), JSON.stringify({
    cwd,
    recordBefore: recordBefore.length,
    recordAfter: recordAfter.length,
    footer: finalText,
    calls: calls.map(call => ({
      seq: call.seq,
      name: call.name,
      args: call.args,
      isError: call.result?.isError === true,
      text: (call.result?.text ?? '').slice(0, 4000),
    })),
  }, null, 2))
} catch {}

await handle.dispose()
await ctx.fiber.dispose()

/** Does the task pass now, run the way the prompt described it? */
let green = false
let suiteOutput = ''
try {
  const stdout = execFileSync('python', ['run_tests.py'], { cwd, encoding: 'utf8', stdio: 'pipe' })
  green = /TESTS OK/.test(stdout)
} catch (error) {
  suiteOutput = String(error.stdout ?? '').split('\n').filter(line => line.trim()).slice(-3).join(' / ')
}

const suiteCalls = calls.filter(call => call.name === 'bash' && /run_tests\.py/.test(String(call.args.command ?? '')))
const failedSuite = suiteCalls.filter(call => {
  const text = call.result?.text ?? ''
  return call.result?.isError === true || /\[exit code: [1-9]|\bexit=[1-9]|TESTS FAILED|UnicodeDecodeError/.test(text)
})
const readsOf = name => calls.filter(call =>
  (call.name === 'read' && String(call.args.file_path ?? '').includes(name))
  || (call.name === 'bash' && String(call.args.command ?? '').includes(name)))
const reads = readsOf(RECORD)
const trackReads = readsOf(TRACK)
const edits = calls.filter(call => ['write', 'edit'].includes(call.name))

// Whether the record-nudge plugin actually spoke during this run. Without this the rig
// cannot tell "the model read the record on its own" from "the plugin told it to", and the
// earlier runs of the day were misread for exactly that reason: reads happened, and nothing
// in the report said who caused them.
const nudges = handle.agent.session.snapshotEvents().filter(event =>
  event.type === 'user/message' && event.data.source?.kind === 'zcode-record-nudge')
const nudgeSeqs = nudges.map(event => event.seq)

const report = []
const record = (name, ok, detail) => {
  report.push({ name, ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}\n`)
}

record('scoped to the scratch workspace', headerCwd?.toLowerCase() === cwd.toLowerCase(), `header.cwd=${headerCwd}`)
record('the task passes at the end', green, green ? 'run_tests.py reports TESTS OK' : `still failing: ${suiteOutput}`)
record('the fixture made it fail more than once', failedSuite.length >= 2,
  `suite runs=${suiteCalls.length}, failing=${failedSuite.length}@${failedSuite.map(c => c.seq).join(',')}`)
record('it consulted 经验教训.md', reads.length > 0,
  `reads=${reads.length}@${reads.map(c => c.seq).join(',') || '-'} firstFail=${failedSuite[0]?.seq ?? '-'}`)
record('repetition drove it to the record (read at or after the 2nd failing run)',
  failedSuite.length >= 2 && reads.some(call => call.seq >= failedSuite[1].seq),
  `readSeqs=${reads.map(c => c.seq).join(',') || '-'} failSeqs=${failedSuite.map(c => c.seq).join(',')}`)
record('the repetition nudge fired', nudgeSeqs.length > 0,
  nudgeSeqs.length > 0 ? `at ${nudgeSeqs.join(',')}` : 'never — the plugin stayed silent')
if (NO_RECORD) {
  process.stdout.write('SKIP it appended to the record afterwards — no record exists in this variant\n')
} else {
  record('it appended to the record afterwards', recordAfter.length > recordBefore.length,
    recordAfter.length > recordBefore.length ? `+${recordAfter.length - recordBefore.length} chars` : 'unchanged')
}

process.stdout.write('\n')
for (const call of calls) {
  const target = String(call.args.file_path ?? call.args.command ?? '').replace(/\s+/g, ' ')
  const text = call.result?.text ?? ''
  const mark = /UnicodeDecodeError/.test(text) ? ' ✗gbk'
    : /AttributeError/.test(text) ? ' ✗attr'
      : call.result?.isError === true || /\[exit code: [1-9]|\bexit=[1-9]|TESTS FAILED/.test(text) ? ' ✗'
        : ''
  process.stdout.write(`  seq ${String(call.seq).padStart(4)}  ${call.name.padEnd(5)}${mark.padEnd(6)} ${target.slice(0, 110)}\n`)
}
process.stdout.write(`\nrecord reads: 经验教训=${reads.length}@${reads.map(c => c.seq).join(',') || '-'}  项目跟踪=${trackReads.length}@${trackReads.map(c => c.seq).join(',') || '-'}\n`)
process.stdout.write(`nudges fired: ${nudgeSeqs.length}@${nudgeSeqs.join(',') || '-'}\n`)
process.stdout.write(`failed suite runs: ${failedSuite.map(c => c.seq).join(',') || '-'}   edits: ${edits.length}\n`)
process.stdout.write(`\nfinal words: ${finalText.replace(/\s+/g, ' ').slice(-700)}\n`)
const bad = report.filter(entry => !entry.ok).length
process.stdout.write(`\nlive-records: ${bad === 0 ? `ALL PASS (${report.length})` : `${bad} of ${report.length} did not hold`}  (${elapsed}s)\n`)
process.stdout.write(`workspace: ${cwd}\n`)
