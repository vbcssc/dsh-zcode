# ZCode 模式（dsh-zcode）

不改 DeepSeek Harness 源码，用一个**外部 bundle** 把 ZCode 的 agent 模式形状补到 dsh 上。
dsh 出厂的模型可见提示词只有约 3 行身份加每条工具一句描述；ZCode 在会话开场还会注入行为与
输出纪律、当前处境（平台 / 仓库状态 / 日期）、具名子代理，并在收尾时对「改了东西却没验证」
施加硬约束。这四层各用一个**已存在的扩展点**闭合：

| ZCode 有、dsh 出厂没有 | 本包用的机制 | 要写 JS 吗 |
|---|---|---|
| 身份块、安全块、`# Harness`、输出与自主性纪律 | preset 行里 `dsh-persona` 的 `config.prefix` | 否 |
| `# Environment`、`gitStatus` 快照、`# currentDate` | `SystemPrompt.context()`，provider 每次装配求值 | 是，`src/situation.js` |
| `Explore` / `general-purpose` 具名子代理 | `@deepseek-ai/dsh-tool-subagent` 行（`toolName` / `maxDepth`）；不写 `agentPreset`，子代理因此继承父的预设与全部工具 | 否 |
| 委派后立即收尾的**结果文本指引** | `tools/post-execute` 的 `accept` 替换 `content` | 是，`src/subagent-return-guidance.js` |
| 重复读同一文件折叠成 stub、成功写标注「状态已是最新」 | 同上；并用 `session/event` 的 `compaction/end`、`compaction/prune` 让记录失效 | 是，`src/read-dedup.js` |
| 「改了文件必须有成功验证」的**硬校验** | `sessionProjections` 的持久化折叠 + `agent/turn-stopping` 上的 `agent.steer()` | 是，`src/verification-guard.js` |
| 分层记录：会话草稿 `.dsh/notes/`（每主题一个文件，名字由内容+时间组成）、可复用教训 `经验教训.md`、会过期的事实 `项目跟踪.md`；两份项目记录在项目根，遇阻先查后两份 | persona `# Durable records`；`verification-guard` 按 session header 的 `cwd` 判定项目根，对草稿目录与两份记录豁免「改文件必须验证」 | 是（仅在 guard 侧，`NOTES_DIR` / `NOTES_PATH` / `RECORD_PATHS`） |
| 「同一个失败出现第二次」时主动说出来，不等模型自己意识到 | `sessionProjections` 折叠 + **`agent/pre-step`** 的 waterfall 追加一条 user message（不是 `steer`，那个在工具执行期间会被吞掉） | 是，`src/record-nudge.js` |

模式 id 是 `zcode`，菜单名 **「ZCode 模式」**，`order: 6`。

`dsh-evidence-plan` 的 `plan_write` 曾是规划中的第五层（计划项粒度的证据门禁）；0.2.1 下它的
preset 行会让整个 zcode 预设不可获取，已从本 bundle 移除。需要时应在 profile 里单独接入。

## 为什么硬校验不是提示词

「验证后再报告」写在 persona 里只是概率性遵守，而 `status: DONE` 之类的自我申报没有任何外部
核对。`verification-guard` 把它变成由运行时事实驱动的确定性检查：本轮是否成功写过文件
（`write` / `edit` 的 `tool/result` 非错误）与本轮是否有一条退出码为 0 的 shell 调用。
退出码判定要认**四种**真实结果形态（2026-11-01 修，此前只认第一种，其余三种一律读成 0，
而 0 正是「已验证」）：

| 形态 | 长什么样 | 判定 |
|---|---|---|
| `tool-bash` 渲染 | `[exit code: 1]` | 取该值 |
| git-bash 执行器 | `--- stdout --- / --- stderr --- / exit=1` | 取 `exit=` |
| stderr 块 | `[stderr]` + traceback，无标记 | 非零 |
| 模型自己管道 | `cmd 2>&1 \| tail -60`，只剩 traceback | 按 `Traceback`/`AssertionError`/`✖`/`panic:`/`SomethingError:` 判非零 |

**非零退出不是工具错误**（见 `packages/shell/tool-bash/README.md`），所以失败必须从结果文本
判断，不能靠 `isError`。若本轮有成功写文件、却没有任何一条退出 0 的 shell，turn 边界不关闭，
守卫用 `agent.steer()` 把缺失的事实送回模型，强制多走一步。

关键实现约束：

- 事实从**已提交事件折叠**（`tool/call` 按 `callId` 与 `tool/result` 配对，因为结果事件不带
  工具名），因此 resume 后判定一致；`snapshotEvents` / `eventAt` / `ownEvents` 已对新代码禁用，
  此处不碰。
- 强制续跑有**上限**（`maxContinuations`，默认 1），计数由守卫自己的 steer 消息在折叠里数出，
  resume 不会重置。上游 hooks 桥的同类风险仍是 TODO，本插件自带该闸。
- 子代理不强制（按 `delegationDepth` 与 `options.subagentDepth` 取大者判断），以免卡住委派任务。

## 实测数字（win32，dsh 0.2.2-rc.1）

| 量 | standard | zcode |
|---|---|---|
| 装配 persona | 54 字符 | **21568** 字符（+21514） |
| 整段 system prompt | 5915 字符 | **27287** 字符（+21372）† |
| 可见工具 | 33 | **30**（+`subagent_explore`、+`subagent_general`、+`bash`、−`pwsh`、−`plugin_manager`、−4 个 `schedule_*`） |
| 处境 context 段 | 无 | 3 条，空 session 时 159 字符 |
| 守卫投影 | 无 | `zcodeVerification`（host-only，随 session 落盘） |
| nudge 投影 | 无 | `zcodeRecordNudge`（host-only，随 session 落盘） |

† 两段来源不同，别把后一段当实测：

- **2026-10-31 真 boot 实测**：挂 `zcode` 预设创建真 Agent，读它的 `assemble()`，
  `persona-prefix` 21,006 字符、全部 section 拼起来 26,725 字符；`tool:bash` 段 222 字符
  （前 92 是出厂句，后 130 是本包 `src/shell-hint.js` 追加的修正），可见工具 30 个。
  2026-11-09 在 0.2.2-rc.1 上复测：standard 33 个工具、整段 5,915 字符（0.2.2 给 standard
  加了 `plugin_manager` 与 `tool:schedule` 段，本包把前者按 `FORCED_OFF_ROWS` 关掉）。
- **2026-11-23 表里的现值**：装配 persona 21,568 是**实测**——`doctor` 逐字节断言
  `persona` 前缀等于 `text/persona.md`（源文件 21,569，装配时尾部换行被 strip 掉一个），
  该断言在 21,569 上通过。整段 27,287 是**推算**：以 2026-10-31 实测的 26,725 为基数，
  加 persona 的变化量 +562（21,006 → 21,568），两侧其余 section 未变。要实测就重跑
  那天的 boot 脚本，别引用这一格当实测值。

这份 persona 含 `# Durable records` 一节（5,648 字符），要求模型分三层记录：本轮草稿写 `.dsh/notes/`（每主题一个文件，文件名 `<session8>-<topic-slug>-<YYYY-MM-DD-HHmm>.md`，session8 是会话 id 前 8 位，多会话共用一个目录时不会互相覆盖，也能追回每篇出自哪个会话），
可复用的形状写仓库根的 `经验教训.md`，会过期的版本/优先级/已知限制写 `项目跟踪.md`；遇阻时
先读后两份。`verification-guard` 对这三份文档豁免"改文件必须验证"的规则，判定基准是 session
header 里的 `cwd`——所以项目根之外的 `docs/经验教训.md` **不**豁免，它仍然是代码树的一部分。

**这层的真机数据（2026-11-01，本机 1,499 个会话，详见 CLAUDE.md §3.14）比 live 探针更可信：
写会写，但不看。**
碰过记录的 116 个会话里，写入 117 次、读取 3,266 次——但绝大多数读取是
`grep -n "3693" 项目跟踪.md` 这种**核对文档里的数字**，不是卡住时找经验。真正要紧的是这一组：
模型重复自己错误的 **120** 个会话中，**67 个（56%）全程没打开过任何记录**，重复事件 590 次，
单会话最坏重复 14 次（仅工具/环境故障造成的重复已单独排除，48 个会话）。

所以 persona 里"遇到阻力先读记录"这条规则**一直都在，问题是触发条件没被识别**——原规则
要求模型先判断"我的修法是否合理"，而它并不觉得自己在猜。2026-11-01 改成把**重复本身**
当作机械可判的信号（同一失败两次即上限），并要求条目**按症状而不是按原因**组织、超过一屏
就压缩。`doctor` 为此加了 3 条断言。

**提示词改不动，于是换成运行时说。** 按会话历史里的真实 episode 重建 fixture（Python 的
`UnicodeDecodeError: 'gbk' codec ...`，`PYTHONIOENCODING=utf-8` 无效、只有 `PYTHONUTF8=1`
有效），记录做到真实规模（本机真实记录 **54,121 字符 / 28 条**，另一项目 **639,808 字符**）
之后，四次真模型运行全部造出了重复失败（2–3 次），而**三次从头到尾没打开 `经验教训.md`**。
这条规则一直在 persona 里，问题是**它从来没被触发**——模型不觉得自己在猜。

`src/record-nudge.js` 把「重复」变成运行时事实：折叠 `tool/call` + `tool/result`，识别同一次
turn 内同一失败的第二次，在**模型的下一步之前**把这句话送进去。挂 `agent/pre-step` 是试出来的：
`agent/turn-stopping` 太晚（卡住的模型在一个 turn 内就结束），`session/event` + `agent.steer()`
看起来对但实测 steer 调用 2 次、模型请求里出现 0 次（inbox 在 `preStep` 里且在事件派发之前
claim，反应式追加永远赶不上）。`ZCODE_PROBE_NO_RECORD=1` 隔离出插件本身后连跑三次：
**nudge 三次全部触发，三次都让模型在下一个动作里去找记录**。

顺带查出一个独立的真 bug：本机 bash 结果有三种形态（`[exit code: N]`、`exit=N`、
`[stderr]`+traceback、以及模型自己 `2>&1 | tail` 只剩 traceback），后三种旧代码全读成 `0`，
而 0 的含义是「已验证」——**`verification-guard` 在本机上把失败的测试当成通过的验证，从未
触发过**。两种插件现在都按标记、`[stderr]` 块与 `Traceback`/`AssertionError` 文本判非零。
细节与未验证项见 CLAUDE.md §3.14。

这两列里 `persona` 一列另有 `doctor` 逐字节断言守着；`tool:bash` 的长度由 `unit:shadow`
（真 `SystemPrompt` 服务）+ 本次真 boot 双重覆盖。

`# Verifying before reporting` 段有一条反捏造规则：做不到或没完成必须直说，不得编造命令
输出、测试结果、文件内容或成功战报；doctor 有一条断言守着它。同一段还有一条退出码规则：
**非零**退出才带 `[exit code: N]` 标记，干净结果不带任何标记——旧版写成"每条结果都带标记"，
与 `tool-bash/src/render.ts` 的实际行为相反，会让模型把成功读成标记丢失。

`# Git` 段给出提交纪律：只在用户要求时 commit / push，在默认分支上先开分支，不改写已发布
历史，交互式命令在本环境不可用（`bash-local` 以 `stdin: 'ignore'`、`TERM: 'dumb'` 启动）。

`# Delegation` 段末有一条等待规则：**不要**用 `sleep`、重试循环或轮询 `list_agents` 挂着 turn
等子代理，而是结束 turn 等运行时投递通知。依据是运行时的真实契约——`tool-subagent` 只返回
`started subagent <id>`，子代理的结局由 `manager.notifySettlement()` 在清理完成后投递（
`packages/subagent/subagent/src/manager.ts:1188`）：父代理 idle 时走 `parent.followup()`，
**开一个新 turn** 并把 `Background subagent <id> finished` 连同子代理的收尾消息一起送达；
父代理正在跑时走 `steer`。宿主的 `acp` 与 `headless` 收尾前也各自 `waitForChildren()`
（`packages/acp/acp/src/session.ts:526`、`packages/bundle/headless/src/index.ts:384`）。所以
没有任何能跑的命令会观察到子代理进度，`sleep` 既拿不到信息又占住本该递送通知的 driver。
同一条规则必须同时改到 turn 边界那句，否则「只有任务完成或等用户输入才能结束 turn」会把
「等子代理」判成未完成——doctor 有四条断言分别守这些段落。

**提示词不够，真正的关闭点是委派结果的文本。** 用 web 端以 `deepseek-v4.1-flash` 跑了六轮
真实会话（每轮都先确认新措辞已逐字进入 system prompt，读的是落盘会话的事件流），每一轮模型
都在 `subagent_general` 之后调用了 `bash sleep`。逐轮加码的措辞依次是：说明「等待是运行时的
职责」、把合法动作收敛为「做无关工作或结束 turn」二选一、豁免 turn 边界那句「承诺必须用工具
兑现」、显式反驳两种误解（结束 turn 不是交白卷 / 没有 wait 工具不等于该用 bash 造一个）、
给一条按「你打算给这个调用写的 description」自检的规则。第六轮 reasoning 原文是
`But the model must produce some action...`——它已经不误解机制，而是把「turn 必须持续产出
工具调用」当作硬约束。

**根因是位置，不是措辞。** 对照 ZCode 的源码，它不靠系统提示词说服模型：`Agent` 工具的
**结果文本**里直接写着「Briefly tell the user what you launched and end your response. Do not
generate any other text - agent results will arrive in a subsequent message.」
（`apps/zcode-cli/packages/core/src/tool/handlers/agent.ts`，`async_launched` 分支）。同一目录
的文件补了两遍这句，且 `create-workflow.ts:239` 的注释记着同一个失败："模型拿到 backgrounded
输出后立刻用 TaskOutput 阻塞等待，把异步 run 变成了同步等待——文案必须显式劝阻默认轮询"。
dsh 的对应位置只有 `started subagent <id>`（`packages/subagent/tool-subagent/src/index.ts`，
`output.render`），模型得不到任何「现在就停」的信号，只能从系统提示词远距离推断。

于是本包加了 `src/subagent-return-guidance.js`：一个 `tools/post-execute` 监听器，在
**成功的委派结果**上追加那段指引（`PostToolDecision` 的 `accept` 可以替换 `content`，
`packages/core/tools/src/index.ts`）。判断刻意保守——只认 `kind: 'activation'` 且带非空 id、
工具名在白名单里、且下游没有 block 或替换 `value` 的结果；其余一律原样放行。用 post-execute
而不是 pre-execute + deny，是因为后者要判断「这条 shell 是不是纯等待」，那属于语义猜测
（对比边界 4），而委派调用本身毫无歧义。实测同一模型、同一任务，改后**首轮委派即结束 turn**，
由通知唤醒的第二个 turn 报告结果，连续三次（含 `subagent_explore`）均如此；改前的六轮全部
`sleep`。`scripts/unit-guidance.mjs` 有 13 条纯函数断言（含「非委派工具」「失败结果」
「下游 block」「下游替换 value」四种必须放行的负控）。

这条指引之外，`# Delegation` 段与 turn 边界那两句仍然保留：它们解释机制（子代理比 turn 活得
久、通知会重开 turn），是模型理解「为什么可以停」的依据；只是单独靠它们不足以改变行为。
doctor 有四条断言守这些段落，另有两条守插件行与指引文本。

两个数字都读自一个**真 Agent**（`presets.mount(agentCtx, id)` 后 `schemas(agent)` 与
`assemble({ agent, scope: agent })`），也就是模型实际拿到的那一份；0.2.1 起委派工具与它的
指引段注册在 Agent 自己的作用域里，从预设静态作用域读会少掉它们。

## 结构

```
package.json              dsh.bundle.patch → cordis.patch.yml；exports "./situation"、"./verification-guard"、"./record-nudge"
text/persona.md           主控 persona 唯一真源（21569 字符）
src/situation.js          处境插件：注册 3 条 context
src/subagent-return-guidance.js 委派结果文本：在 activation 结果上追加「现在收尾」指引
src/read-dedup.js        文件读写结果：重复读折叠成 stub，成功写追加「状态已是最新」；压缩后失效
src/observed-write-hint.js 未读改写的拒绝文案：`write` 补「文件已存在」这半个事实
src/edit-notfound-hint.js `old_string` 未命中时附上带行号的最近真实行
src/shell-hint.js        改写出厂 tool:bash 提示段：补上「只有非零退出才有 marker」这半句
src/verification-guard.js 硬校验插件：投影折叠 + turn 边界 steer
src/record-nudge.js      重复失败插件：投影折叠 + pre-step 追加一条 user message
scripts/make-preset.mjs   cordis.patch.yml 的唯一写入者
scripts/layers.mjs        本包往子列表里加的行（处境行、守卫行、两条具名子代理行）
scripts/doctor.mjs        离线门：漂移 + 静态断言
scripts/lib/real-channel.mjs 真启动通道：从 dsh 安装反推锚点，按 launcher 的方式 boot
scripts/lib/content-tool.mjs 端到端门的替身工具（0.2.2 删掉 defineContentToolFixture 后的等价物）
scripts/verify-mount.mjs  装配门：自建一次性 profile，真装真起，读活注册表
scripts/unit-situation.mjs 纯函数门：真实 git 探针 + 用出厂插值器验 braceSafe
scripts/unit-guard.mjs    纯函数门：exit-code 解析、事件折叠、steer 决策、上限
scripts/unit-guidance.mjs 纯函数门：activation 识别、指引文本、四种必须放行的负控
scripts/unit-read-dedup.mjs 纯函数门：读窗口键、stub/新鲜句、压缩失效、五种必须放行的负控
scripts/unit-shell-hint.mjs 纯函数门：段改写文本、无 bash 时放行、hook 的是 assemble 而非 section
scripts/unit-shadow.mjs   真服务门：真 SystemPrompt/Tools + 真 scope，验改写生效与预设间隔离
scripts/unit-record-nudge.mjs 纯函数门：签名归一、失败判决、抑制条件、五种负控 + pre-step 接线
scripts/unit-observed-hint.mjs 纯函数门：未读改写文案，含 6 条负控
scripts/unit-edit-notfound.mjs 纯函数门：最近行定位、空白判定、成本上限，含负控
scripts/e2e-observed-hint.mjs 端到端门：真 boot + 真 fs-local 下的拒绝改写
scripts/e2e-edit-notfound.mjs 端到端门：真 boot 下 FS_EDIT_NOT_FOUND 的最近行诊断
scripts/e2e-guard.mjs     端到端门：真实 Context/AgentLoop + 脚本化模型，验负控
scripts/e2e-record-nudge.mjs 端到端门：真实 AgentLoop 下重复失败进入下一次请求
scripts/audit-records.mjs 真机会话审计：量「重复犯错时读没读记录」，报告不是门
scripts/live-records.mjs  真人模型观察台：试图制造重复失败以观察「卡住时去不去读记录」
                          （不是门；`ZCODE_PROBE_NO_RECORD=1` 隔离插件本身，见 CLAUDE.md §3.14）
```

## 纪律：patch 只有一个写入者

`cordis.patch.yml` 是**生成物**，不要手编。派生源是 shipped
`packages/bundle/web-app/presets/standard.patch.yml`——bundle patch 格式无继承、无深合并，
且 `config.plugins` 是整字段，所以想保留标准工具集就必须全量重述；手抄会随上游改动漂移。
生成器把改动限制在七处并逐处反证：删掉 standard 的 persona `suffix:`（0.2.1 起 `{{cwd}}`
不再是可解析的提示词变量，留着会在装配请求前失败）、删掉 `tool-subagent` 上已退役的
`backgroundMode`、替换 persona 的 `prefix:` 行、按 `SHELL_GATE` 反转两条 shell `disabled:` 门
（`bash` 恒挂载、`pwsh` 恒不挂载，win32 因此走 Git Bash，见边界 3）、按 `DISABLED_TOOLS` 给
不用的 standard 工具行加 `disabled: true`、在 `delegation` group 内
插入子代理行、在末尾追加本包自己的插件行。每步都做一次「把插入内容原样删除能否
还原输入」的字节等值检查，另加 `!!js` 计数与行 id 集合检查。

派生源按 `$DSH_STANDARD_FILE` → `$DSH_REPO` 的 checkout → 安装树（`@deepseek-ai/dsh-web-app/presets/`）
的顺序解析。**对着实际运行的那一版生成**：0.2.1 新增了 `tool-schedule`，从 0.2.0 的 checkout 生成
的 patch 会静默少掉 `schedule_*`，这正是 verify 的工具集差断言抓到的。本包按 `DISABLED_TOOLS`
把 `tool-schedule` 行关掉（`verify` 断言 live 工具集比 standard 少那四个 `schedule_*`）；
要恢复定时任务工具，从 `DISABLED_TOOLS` 删掉它并重跑 `npm run preset`。

```sh
npm run preset      # 生成 cordis.patch.yml
npm run doctor      # 离线门（54 项）
npm run unit        # 处境层纯函数 + 花括号护栏（19 项）
npm run unit:guard  # 守卫纯函数 + 接线（52 项）
npm run unit:guidance # 委派指引纯函数（13 项）
npm run unit:read   # 读写折叠纯函数（30 项）
npm run unit:hint   # bash 提示段改写纯函数（14 项）
npm run unit:observed # 未读改写文案纯函数（17 项）
npm run unit:editnf # old_string 未命中的最近行诊断纯函数（35 项）
npm run unit:shadow # 段改写 + 真 SystemPrompt 服务（8 项）
npm run unit:nudge  # 重复 nudge 纯函数 + pre-step 接线（50 项）
npm run e2e:guard   # 真实 AgentLoop 端到端负控（6 项）
npm run e2e:nudge   # 真实 AgentLoop：重复失败真的进入下一步请求（7 项）
npm run e2e:observed # 真 boot 下的未读改写（19 项；需 Electron 包装，见 CLAUDE.md §2.2）
npm run e2e:editnf  # 真 boot 下的最近行诊断（17 项；同 §2.4）
npm run verify      # 真装真起，读活注册表（27 项；需两个环境变量，见下）
npm run audit:records # 报告不是门：量「重复犯错时读没读记录」，读本机全部会话（见 CLAUDE.md §3.14）
npm run live:records  # 真人模型观察台（不是门）：重复失败时会不会去读记录（需 Electron）
```

上面括号里的项数是**数出来的**：`check(` / `test(` / `scenario(` 的调用点，与各脚本最后一行打印的
`ALL PASS (N)` 同一口径。唯一随平台浮动的是 `verify` 的 roster 对比：录制平台与当前平台
不一致时这一项不执行、改为打印一行 `NOTE`，所以换平台会少 1 项（27 → 26）。别把这两个数字
互相引用。

两个 `e2e:*` 门要真 boot web profile：本机 `dsh` 是 Electron 包装、安装锚点在 `app.asar`
里，纯 node 看不见，所以必须按 `CLAUDE.md` §2.2 / §2.4 那条命令行跑（带
`DSH_INSTALL_ANCHOR`、`NODE_PATH`、`ELECTRON_RUN_AS_NODE=1`）。

`npm run unit*` 要能解析 peer 包：本仓库的 `node_modules` 现在由 `package.json` 的
`devDependencies`（16 个 `@deepseek-ai/*@0.2.2-rc.1` 加 `cordis@4.1.0`、`schemastery@3.19.0`）
加 **已提交的 `package-lock.json`** 决定，`npm ci` 或 `npm install` 即可复现，不再需要
`--force`。2026-11-09 之前它是 `npm install --no-save` 装的一次性树（先是 rc.2 的 pnpm
junction，后是 rc.3），既没有 lockfile 也钉不住版本：一次加包就漂到 0.2.1-rc.5。漂移的历史
（rc.2 → rc.3）见 CLAUDE.md §3.3。

`npm run e2e:guard` 现在 **6 项全 PASS**。当时那 4 个失败的真实成因不是"期望计数需要重新
校准"，而是 rc.2 下**工具调用根本没执行**：会话里有一条 `tool/call`，但工具 `execute()` 零次
调用，只合成了一条 `isError: true` 的 "interrupted" 结果，于是脚本化模型只被请求一次。
升到 rc.3 后同一场景 `requests` 与 steer 次数全部符合预期。细节见 CLAUDE.md §3.1。

`npm run verify` 在本机需要两个环境变量才能跑满 27 项（**27 PASS**）：
`DSH_INSTALL_ANCHOR`（脚本反推不到 Electron `app.asar` 的安装锚点，必须指到
**安装树里的 `package.json`**，即 `<store>/@deepseek-ai/dsh/package.json`：脚本用
`createRequire(anchor)` 解析启动器包，指到目录会让它去 `app.asar/node_modules` 找，
报 `cannot resolve @deepseek-ai/dsh-cmdline`）和
`NODE_PATH="$PWD/node_modules"`（boot 时加载的那套 dsh 安装解析不到
`node-addon-require-builtin-win32-x64-msvc` 原生绑定）。peer 那条断言曾经**在任何版本组合下
都会红**——手写比较器不认 `>=`，且 peer 查找路径漏了 `@deepseek-ai/` 这一层；现在已经改成
用安装树自带的 `semver` 判定、两种布局都试，并拆成「存在」与「版本满足」两条独立断言
（项数因此从 26 变 27）。这是修门不是放宽：抬版本或不存在的 peer 都能让它单独变红。
详见 CLAUDE.md §3.2。

**所有已登记缺口的清单、关闭条件与实测基线在 [CLAUDE.md](CLAUDE.md)。** 看到红门先查那里，
不要重新排查一遍已被证明预存在的问题。

安装、试用、升级、回滚与故障处置的唯一事实来源是 [INSTALL.md](INSTALL.md)，本文件不重复。

## 已知边界（不要再往外推）

1. **具名子代理没有自己的 persona，约束只能写进委派 brief。** 不写 `agentPreset` 时子代理
   直接加入父预设，所以它的行为完全由父 persona 与出厂通用委派描述决定；实测
   `subagent_explore` 与 `subagent_general` 的父可见描述是同一段出厂文案（各 560 字符、
   逐字节相同）。这意味着**两个名字本身不携带任何行为差异**——「explore 只读」不是子代理的
   属性，而是主控必须在 brief 里写下的约束。persona 的 `# Delegation` 段因此被写成四段式
   委派模板（目标与路径 / 验收条件 / 约束 / 汇报节奏），并明说「你没写下的约束对子代理不存在」。
   同一段还规定双向同步：父代理发现前提变化时立刻用 `send_message` 通知在跑的子代理，子代理
   发现会改变父代理下一步的事实时立刻回报，而不是攒到最后汇总。同一段还要求新建子代理前先
   检查已有子代理：按上下文重合度而不是任务类型选人，用 `send_message` 续用已完成子代理的
   会话，只有没有合适对象时才新建。doctor 有五条断言守着前一层意思不丢失，另有一条守着复用
   规则，另有四条守着「等子代理靠通知、不靠 sleep」的规则。真要有持久的子侧 persona，只能改回
   `agentPreset`
   并自己补齐工具面（见边界 2 的取舍）。
2. **子代理的工具集 = 父的工具集，这是刻意的。** 0.2.1 的 `tool-subagent` 只接受
   `provider` / `toolName` / `modelSelectionSettings` / `agentOptions` / `agentPreset` /
   `allowedAgentPresets` / `maxDepth`；`persona`、`toolFilter`、`backgroundMode` 已移除。
   不写 `agentPreset` 时 `applyChildComposition` 走 `composeFrom(childCtx, parent.ctx)`，
   子是父的完整镜像（含 `send_message`、`write`、`edit` 与 profile 级 MCP 工具）。写上
   `agentPreset` 则走 `presets.mount(childCtx, …)`，**替换**继承而非叠加——早先的版本因此
   把子代理的 `send_message` 回传通道整个挡掉了，子代理做完活却报不了结果。
3. **win32 的 `bash` 工具依赖 profile 提供的本地执行器，门只证明「挂载」不证明「能跑」。**
   反转后的 patch 恒挂 `tool-bash`，而 dsh 出厂的 `dsh-bash-sandbox` 执行器在 win32 被禁用
   （WRITE_RESTRICTED token 下 MSYS 的 `msys-2.0.dll` `CreateFileMapping` 失败）。会话真正
   有 shell 可用，需要 profile 装了直替执行器的 bundle（本机为 `dsh-git-bash`，提供
   `dsh-bash-local`，与 `standard-gitbash` 预设同一条依赖）。没有它时 ZCode 模式仍能选、
   仍能装配，但 `bash` 工具调用会失败。
4. **守卫判定的是「有没有过一次成功的 shell」，不是「那次 shell 是否真的验证了这次改动」。**
   当本轮既有 `write`/`edit`、又有一条与本改动无关且退出 0 的命令（例如 `git status`），守卫
   会判为已验证。它拦的是**完全没有验证**与**验证失败却仍报完成**这两种可观测的谎报；要判
   「验证是否切题」需要理解命令语义，那不是确定性检查能做的，别把边界往外推。
5. **`maxContinuations` 是硬上限，不是保证。** 默认 1：模型被逼问一次后仍可再次不验证就收尾，
   此时 turn 以 `completed` 正常关闭。这是刻意选择——无限续跑的代价高于一次未验证的收尾，
   上游 hooks 桥至今没有 run-level halt，也是同一取舍。
6. **守卫只认 `bash` / `pwsh` 的退出码。** 在 `run_code`（PTC）里调用的命令、后台任务
   （`started background job ...`）、被推广/超时/中断的调用都不计为验证；判定时会明确说
   「没有完成的验证」，而不是把不确定当成成功。

## 本包没有做的

- **权限模式层。** ZCode 的 plan/build/edit/yolo/guarded 差异主要是**权限策略**，不是提示词；
  动审批与沙箱默认值是行为安全面，留给单独决定。
- **输出质量证据。** 装配层数字（字符数、行数、门项）**不等于**更聪明或更少幻觉。守卫的正确性
  有端到端负控（`npm run e2e:guard`），但「整体产出是否变好」仍需在同一批任务上做双臂对比，
  本包目前没有这份数据。
