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

模式 id 是 `zcode`，菜单名 **「ZCode 模式」**，`order: 6`。

`dsh-evidence-plan` 的 `plan_write` 曾是规划中的第五层（计划项粒度的证据门禁）；0.2.1 下它的
preset 行会让整个 zcode 预设不可获取，已从本 bundle 移除。需要时应在 profile 里单独接入。

## 为什么硬校验不是提示词

「验证后再报告」写在 persona 里只是概率性遵守，而 `status: DONE` 之类的自我申报没有任何外部
核对。`verification-guard` 把它变成由运行时事实驱动的确定性检查：本轮是否成功写过文件
（`write` / `edit` 的 `tool/result` 非错误）与本轮是否有一条退出码为 0 的 shell 调用
（解析 `bash`/`pwsh` 结果里的 `[exit code: N]`；**非零退出不是工具错误**，见
`packages/shell/tool-bash/README.md`）。若前者为真、后者为假，turn 边界不关闭，守卫用
`agent.steer()` 把缺失的事实送回模型，强制多走一步。

关键实现约束：

- 事实从**已提交事件折叠**（`tool/call` 按 `callId` 与 `tool/result` 配对，因为结果事件不带
  工具名），因此 resume 后判定一致；`snapshotEvents` / `eventAt` / `ownEvents` 已对新代码禁用，
  此处不碰。
- 强制续跑有**上限**（`maxContinuations`，默认 1），计数由守卫自己的 steer 消息在折叠里数出，
  resume 不会重置。上游 hooks 桥的同类风险仍是 TODO，本插件自带该闸。
- 子代理不强制（按 `delegationDepth` 与 `options.subagentDepth` 取大者判断），以免卡住委派任务。

## 实测数字（win32，dsh 0.2.1-rc.2）

| 量 | standard | zcode |
|---|---|---|
| 装配 persona | 54 字符 | **13118** 字符（+13064） |
| 整段 system prompt | 5736 字符 | **18807** 字符（+13071）† |
| 可见工具 | 31 | **29**（+`subagent_explore`、+`subagent_general`、+`bash`、−`pwsh`、−4 个 `schedule_*`） |
| 处境 context 段 | 无 | 3 条，空 session 时 159 字符 |
| 守卫投影 | 无 | `zcodeVerification`（host-only，随 session 落盘） |

† 2026-10-29 复测，**实测而非推算**：真 boot 后经 `readPresetLive` 读真 Agent 的
`assemble()`，各段长度 `harness:identity` 48 + `persona-prefix` 13118 + `file-reference` 407
+ `tool:bash` 222 + 其余工具段 + `deliverable-file-references` 1304 + `harness:source` 325
+ `web-surface` 1002 = 18807。`tool:bash` 的 222 字符里，前 92 是出厂句，后 130 是本包
`src/shell-hint.js` 追加的修正（见「结构」一节）。


† 整段 system prompt 是**推算值**（原 20512 + persona 增量 499），不是实测：本机
`verify-mount` 因缺原生绑定跑不完（见 `CLAUDE.md` §3.2），装配层的逐段集合差断言
当前未执行。persona 那两列是实测（`doctor` 逐字节校验）。

`+15275` 的构成不是巧合，verify-mount 按**逐段集合差**在守：persona 的 `+15398`，加上
`tool:subagent` 指引句从两个委派工具名扩到四个（139 → 183，+44），再加上 shell 指引随门控
反转发生的互换 `tool:pwsh`(259) → `tool:bash`(92)，净 −167。两条具名子代理各自注册的
`tool:subagent_*` 段存在但渲染为空串（0 字符）——0.2.1 只让字母序第一条委派行输出那句话，
并把所有可见委派工具一次列全。子代理 persona **不**进入父提示词（见下面「已知边界」）。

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
package.json              dsh.bundle.patch → cordis.patch.yml；exports "./situation"、"./verification-guard"
text/persona.md           主控 persona 唯一真源（13118 字符）
src/situation.js          处境插件：注册 3 条 context
src/subagent-return-guidance.js 委派结果文本：在 activation 结果上追加「现在收尾」指引
src/read-dedup.js        文件读写结果：重复读折叠成 stub，成功写追加「状态已是最新」；压缩后失效
src/shell-hint.js        改写出厂 tool:bash 提示段：补上「只有非零退出才有 marker」这半句
src/verification-guard.js 硬校验插件：投影折叠 + turn 边界 steer
scripts/make-preset.mjs   cordis.patch.yml 的唯一写入者
scripts/layers.mjs        本包往子列表里加的行（处境行、守卫行、两条具名子代理行）
scripts/doctor.mjs        离线门：漂移 + 静态断言
scripts/lib/real-channel.mjs 真启动通道：从 dsh 安装反推锚点，按 launcher 的方式 boot
scripts/verify-mount.mjs  装配门：自建一次性 profile，真装真起，读活注册表
scripts/unit-situation.mjs 纯函数门：真实 git 探针 + 用出厂插值器验 braceSafe
scripts/unit-guard.mjs    纯函数门：exit-code 解析、事件折叠、steer 决策、上限
scripts/unit-guidance.mjs 纯函数门：activation 识别、指引文本、四种必须放行的负控
scripts/unit-read-dedup.mjs 纯函数门：读窗口键、stub/新鲜句、压缩失效、五种必须放行的负控
scripts/e2e-guard.mjs     端到端门：真实 Context/AgentLoop + 脚本化模型，验负控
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
npm run preset      # 生成 cordis.patch.yml
npm run doctor      # 离线门（33 项）
npm run unit        # 处境层纯函数 + 花括号护栏（19 项）
npm run unit:guard  # 守卫纯函数 + 接线（35 项）
npm run unit:guidance # 委派指引纯函数（13 项）
npm run unit:read   # 读写折叠纯函数（30 项）
npm run unit:hint   # bash 提示段改写纯函数（14 项）
npm run unit:shadow # 段改写 + 真 SystemPrompt 服务（8 项）
npm run e2e:guard   # 真实 AgentLoop 端到端负控（4 项；本机 4 项全红，见下）
npm run verify      # 真装真起，读活注册表（26 项；跨平台少一项 roster 对比，见脚本内注释）
```

上面括号里的项数是**数出来的**：`check(` / `test(` / `scenario(` 的调用点，与各脚本最后一行打印的
`ALL PASS (N)` 同一口径。`verify` 的 roster 对比只在录制平台与当前平台一致时才执行，换平台会
变成 25 项并打印一行 `NOTE`，所以别把这两个数字互相引用。

`npm run unit*` 要能解析 peer 包：本仓库的 `node_modules` 是指向 pnpm store 的 junction（开发期
便利，不在 `files` 里）。本机指向 `E:\software_cache\pnpm\store\v11\links\@deepseek-ai\dsh\`
下某个 `0.2.1-rc.2\<hash>\node_modules`，并给 `zod` 与 `dsh-llm` / `dsh-system-prompt` /
`dsh-session` / `dsh-agent` / `dsh-agent-loop` / `dsh-tools` / `dsh-scope` /
`dsh-session-persistence` / `dsh-atomic-write` / `dsh-home-paths` / 三个 `cordis-plugin-*`
各补了一个 junction——那些包不在 dsh 自己的依赖面里。换机器时重建这些 junction，
或正常安装这些 peer。

`npm run e2e:guard` 在本机**4 项全红**，且与本次改动无关：把 `src/`、`scripts/`、`text/`、
`cordis.patch.yml`、`package.json` 全部 stash 掉后重跑，仍是同样 4 项失败（`requests: 1` 应为 2，
`0 !== 1` 等）。症状是脚本化模型只被请求一次，即 turn 在第一步就没继续，说明它对着当前安装的
`dsh-agent-loop` 版本已经不成立——本机 junction 只有 rc.2，而 checkout 是 rc.3。这是**未修复的
既有环境问题**，留作独立事项，别把它当成本包的回归。

`npm run verify` 在本机同样跑不完：`dsh` 的 shim 走 Electron `app.asar`，脚本反推不到安装
锚点（需显式给 `DSH_INSTALL_ANCHOR`）；给了之后又停在 store 缺
`node-addon-require-builtin-win32-x64-msvc` 原生绑定。两条都与 bundle 代码无关。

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
