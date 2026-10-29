# CLAUDE.md — dsh-zcode

> 本文件记录**当前代码基线的真实状态**，特别是那些"门没变绿但不是这次改坏的"项。
> 接手前先读第 2 节；不要在看到红门时重新排查一遍已被证明是预存在的问题。

## 1. 项目定位

`dsh-zcode-mode` 是一个 dsh 0.2.1 bundle，靠 patch 给宿主加一个名为 `zcode` 的预设，
**不改 dsh 源码**。

| 能力 | 机制 |
|---|---|
| 身份与行为约束 persona | `dsh-persona` 的 `config.prefix`（`text/persona.md`） |
| 处境注入（工作目录 / git 快照 / 日期） | `SystemPrompt.context()` → `src/situation.js` |
| 具名子代理 `explore` / `general` | `@deepseek-ai/dsh-tool-subagent` 行 |
| turn 边界硬校验：改了文件却没成功验证 | `src/verification-guard.js` |
| 委派后立即收尾 | `src/subagent-return-guidance.js`（`tools/post-execute`） |
| 读写折叠：重复读→stub，写后标"状态最新" | `src/read-dedup.js`（`tools/post-execute`） |
| 改写出厂 `tool:bash` 提示段（补"只有非零退出才有 marker"） | `src/shell-hint.js`（`system-prompt/assemble`） |
| 工作笔记：边探索/编码边记到 `.zcode/notes.md` | persona `# Working notes` + guard 路径豁免（`src/verification-guard.js`） |

**姊妹仓库 `../dsh-omo-mode`** 有独立仓库和独立 `CLAUDE.md`。两者共用同一个委派修复，
但预设有各自的结构差异：

| | dsh-zcode（本仓库） | dsh-omo-mode |
|---|---|---|
| 预设 id | `zcode` | `omo` |
| 具名专家 | `explore`、`general`（2 个） | `explore`、`librarian`、`oracle`、`momus`（4 个） |
| verification guard | **有**（`unit:guard` + `e2e:guard`） | **无**（OMO 原版没有等价实现） |
| `DELEGATION_TOOLS` | `subagent`、`subagent_fork`、`subagent_explore`、`subagent_general` | 另含 `librarian` / `oracle` / `momus` |

委派修复的根因分析、为什么只改提示词没用（六轮实测）、运行时契约、移植步骤见
`docs/delegation-return-guidance.md`（**改这块之前必读**）。

## 2. 门的基线数字（2026-10-29，win32）

| 命令 | 结果 | 说明 |
|---|---|---|
| `npm run preset` | 生成 `cordis.patch.yml` | 唯一写入者，生成物不手编 |
| `npm run doctor` | **ALL PASS (38)** | 漂移 + 静态断言 |
| `npm run unit` | **ALL PASS (19)** | 处境层 + 花括号护栏 |
| `npm run unit:guard` | **ALL PASS (39)** | 守卫纯函数 + 接线 + 笔记路径豁免 |
| `npm run unit:guidance` | **ALL PASS (13)** | 委派指引，含 4 条负控 |
| `npm run unit:read` | **ALL PASS (30)** | 读写折叠，含 5 条负控与 2 条压缩失效 |
| `npm run unit:hint` | **ALL PASS (14)** | `tool:bash` 段改写，含 4 条负控 |
| `npm run unit:shadow` | **ALL PASS (8)** | 真 `SystemPrompt`/`Tools` 服务下的改写与作用域隔离 |
| `npm run e2e:guard` | **4 FAILURE(S)** | **预存在**，见 §3.1 |
| `npm run verify` | **1 PASS / 1 FAIL** | **本机不可跑完**，见 §3.2 |

`npm run preset` 后 `doctor` 第 1 项（patch == 生成器输出）必须仍然 PASS；它是防手编的锁。

## 3. 已登记的缺口

### 3.1 `e2e:guard` 的 4 个失败是预存在的版本错配

- **已证明不是本次改动**：`git stash push --include-untracked` 后重跑，仍是同样 4 项
  FAIL；`git stash pop` 已还原。
- **成因**：仓库 `node_modules` 的 junction 指向 store 里的 **rc.2**
  （`@deepseek-ai/dsh-llm` 等为 `0.2.1-rc.2`），而 checkout
  `../deepseek-harness/packages/bundle/web-app` 是 **rc.3**。`e2e:guard` 用真实
  `AgentLoop` 跑，落在两者行为差异上（steer 次数、request 计数）。
- **四个失败项**（都表现为计数差 1）：failing shell 应 steer 一次、passing shell 不应被
  steer、cap 生效、无文件改动的 turn 不应被 steer。
- **关闭条件**：junction 与 checkout 对齐到同一版本，或在 rc.3 上重新校准 `e2e-guard.mjs`
  的期望计数。**不要**为了让门变绿去改守卫逻辑。
- **推论**：`unit:guard` 的 35 项全绿只证明纯函数决策正确，**不证明**守卫在真实
  AgentLoop 里接了线。这段接线目前处于"已有端到端负控但本机跑不绿"的状态。

### 3.2 `verify-mount` 在本机跑不完

两个独立原因，都不在 bundle 代码里：

1. **反推不到安装锚点。** 本机 `dsh` 是 git-bash shim → `dsh.cmd` → Electron
   (`DeepSeek Harness.exe` + `app.asar`)，`discoverInstallAnchor` 的前三个来源
   （shim / store `links` / global store）都落空，直接抛
   `cannot locate the dsh installation`。
   **绕过**：显式给锚点：
   ```sh
   DSH_INSTALL_ANCHOR="E:/software_cache/pnpm/store/v11/links/@deepseek-ai/dsh/0.2.1-rc.2/<hash>/node_modules/@deepseek-ai/dsh/package.json" npm run verify
   ```
2. **缺原生绑定。** 给了锚点后仍停在：
   ```
   FAIL the boot threw — dsh: host preparation failed:
   No usable native binding found for node-addon-require-builtin-win32-x64-msvc (auto)
   ```
   根因已查明：`node-addon-require-builtin` 用 `require('node-addon-require-builtin-win32-x64-msvc')`
   找平台包，而该平台的 junction 装在**另一个 store hash** 的
   `node_modules/` 下，不在 `node-addon-require-builtin` 的解析链上。所以不是缺文件，
   是 pnpm store 的链接布局断了一环。
   **绕过**（2026-10-29 实测有效，真 boot 7.9 秒跑通）：
   ```sh
   NODE_PATH="E:/software_cache/pnpm/store/v11/links/@/node-addon-require-builtin-win32-x64-msvc/0.1.9/<hash>/node_modules" \
   DSH_INSTALL_ANCHOR="E:/software_cache/pnpm/store/v11/links/@deepseek-ai/dsh/0.2.1-rc.2/<hash>/node_modules/@deepseek-ai/dsh/package.json" \
   npm run verify
   ```
- **关闭条件**：把平台包放进 `node-addon-require-builtin` 自己的 `node_modules`（或让 store
  布局回到 pnpm 默认的 hoisted 形状）后，不需要 `NODE_PATH` 也能跑满 26 项。
- **注意**：加了 `NODE_PATH` 只解决“能 boot”，`verify` 的其余断言（工具集差、persona 逐字节）
  是否全绿尚未复跑；2026-10-29 只跑通了一个读 prompt 的探针。
- **这意味着**：装配层断言（工具集差、persona 逐字节、prompt 分段差）本机目前**没有**执行，
  最后一次全绿是在有完整 store 的机器上。改 `layers.mjs` / persona 数字时，`doctor` 能守
  漂移，但守不住"装配结果是否真等于预期"。

### 3.3 junction 里的 rc.2 与 checkout 的 rc.3 之间的漂移（未解决）

- 这既是 §3.1 的根因，也让 `npm run preset` 的派生源
  （`deepseek-harness/packages/bundle/web-app/presets/standard.patch.yml`）来自 rc.3，
  而运行时 peer 解析走 rc.2。
- **风险**：`standard.patch.yml` 若在 rc.3 里多出/改掉某行，`doctor` 的行数与 sha 断言会
  抓到；但 peer 版本断言（`verify`）本机跑不到。
- **动作**：对齐前，不要声称任何"在 0.2.1 上验证过"的结论——只能声称"在 rc.2 的
  store + rc.3 的 standard 上生成并离线校验过"。

### 3.4 临时 `DSH_HOME` 里的 `bash` 工具受 Windows 沙箱 ACL 影响

- **症状**：一次性 home 起 web 端后，任何 `bash` 调用立即失败：
  `sandbox-local windows-acl temp grant materialization failed and its cleanup also failed`。
- **范围**：只影响那种临时 home；`echo probe` 也复现，所以与命令内容无关。
- **影响**：真会话验证里子代理跑不了命令；但**父代理的 turn 边界行为不受影响**，
  委派 → 立即 `turn/end` → 通知唤醒第二个 turn 的完整链条仍可见。
- **不要**据此认为委派指引失效。

### 3.5 委派指引的真会话验证覆盖 2 / 4 个委派工具

- **已验**：`subagent`、`subagent_explore`（连续三轮，零 `sleep`）。
- **未验**：`subagent_general`、`subagent_fork`。
  - `subagent_general` 与 `subagent_explore` 是同一个 `provider: spawn` 行、只差
    `toolName`；`unit-guidance` 有独立用例断言两者都进白名单。风险低但未端到端证实。
  - `subagent_fork` 的 `provider` 是 `fork` 而非 `spawn`。返回值形状**理论上**同为
    `kind: 'activation'`，但**没有任何真会话证实**这一点。
- **关闭条件**：`tool-subagent` 改了 `render`，或 `fork` provider 的返回值形状变化时，
  必须对 `subagent_fork` 补一次真会话。
- **怎么验**：`docs/delegation-return-guidance.md` §5.2。

### 3.6 读写折叠的失效判据只覆盖 compaction 两类事件

- **已验**（真会话，temp DSH_HOME，zcode 预设）：重复读 → stub（含带 offset/limit 的
  窗口读）；`edit` 结果带 freshness 后缀且文件真的被改；`/compact` 发出
  `compaction/end` 后再读同一文件 → 返回全文。
- **未覆盖**：任何**不经过** `compaction/end` / `compaction/prune` 就缩短上下文的路径。
  当前 dsh 只有这两类事件会替换 surface 节点，但这是一个**关于上游实现的假设**：
  若将来新增其它折叠机制（例如按 turn 丢弃早期结果），stub 会指向已经不在上下文里的
  文本，模型会以为文件没变而其实看不到内容。
- **关闭条件**：上游新增任何**会在运行期替换 tool/result 节点**的机制时，把它的 session
  事件名加进 `INVALIDATING_EVENTS`；`unit-read-dedup.mjs` 会逐名断言"该事件后不再返回 stub"。
- **自查方法**（已在 0.2.1-rc.2/rc.3 上跑过）：
  ```sh
  grep -rn "surfaceOp: { op: 'replace'" deepseek-harness/packages --include=*.ts \
    | grep -v "/tests/" | grep -v "\.spec\." | grep -v "\.client\."
  ```
  非测试代码共五处，逐处判定：
  | 位置 | 替换什么 | 需要失效吗 |
  |---|---|---|
  | `compaction-basic/src/region.ts:507` | 摘要替换一段 surface | **是** → `compaction/end` |
  | `compaction-tool-result-pruner/src/index.ts:169` | 头/中/尾修剪一条 tool/result | **是** → `compaction/prune` |
  | `core/agent-loop/src/runtime-context.ts:108` | 只替换 `system/message` 节点，不载文件正文 | 否 |
  | `session-format-v2-to-v3/src/migration.ts:132` | 加载期的格式迁移 | 否 |
  | `session-format-v2-to-v3/src/validation.ts:71` | 加载期的校验重建 | 否 |

  判据是"这个替换会不会拿走模型已经读过的 tool/result 正文"，不是"它是不是 replace"。
  上游若加第六处且针对 tool/result，就是新的失效事件。

### 3.7 `tool:bash` 段的改写：已验证，以及为什么不能用 `section()` 覆盖

**已验证**（2026-10-29，真 boot + 真 preset mount + 真 Agent `assemble()`）：
装配后的 prompt 中 `tool:bash` 段为 222 字符 —— 前 92 是出厂句，后 130 是本包
`src/shell-hint.js` 追加的修正；`marker on every bash result` 在整个 prompt 里只出现
**1 次**；`tool:bash` 段只有 **1 个**。离线门 `unit:hint`（14 项）与 `unit:shadow`（8 项）
同口径覆盖。

**关键教训：`systemPrompt.section()` 不能在 bundle 内覆盖同名段。**
文档写的是"scoped section shadows a global section with the same name"，这没错，但
`agent-preset-registry.activate()` 给**整棵 preset 插件树**只 `createScope` 一次：

```ts
const scope = createScope(this.owner, key)
const context = scope.ctx.extend({ baseUrl: record.context.baseUrl })
const mount = await mountPreset(context, record.config.id, record.config.plugins)
```

所以 `tool-bash` 行和本包的行拿的是**同一个 scope key → 同一层**，`sections.insert`
遇到重名直接抛 `prompt section "tool:bash" is already registered`，不是覆盖。
`unit:shadow` 有一个用例专门断言这个抛错，防止将来有人把它"简化"回 `section()`。

**实际用的机制**：`system-prompt/assemble` waterfall。契约是"返回值权威 + 按 scope 过滤
（`scopeTarget`）"，所以本 preset 的监听器只改本 preset 的装配，别的 preset 看不到。
`unit:shadow` 用真服务验证了隔离：第二个 preset 挂同名出厂段时仍读到出厂句。

- **未覆盖**：完整 boot 下**没有**跑过 `verify-mount`（原因见 §3.2 的 native binding）。
  真 boot 只跑了一个只读 prompt 的探针，没有跑它的全部断言。
- **关闭条件**：§3.2 的 store 布局修好后，`verify` 里补一条"装配后 `tool:bash` 段等于
  `SECTION_TEXT`"的断言。

### 3.8 工作笔记（`.zcode/notes.md`）：已实现，但**合规率未测**

- **做了什么**：persona 加了 `# Working notes` 一节，要求模型把探索发现、决策理由、失败
  尝试记到仓库根的 `.zcode/notes.md`，并说明它不是任务清单（`todo_write` 管步骤）。
  `.zcode/` 已加进 `.gitignore`。
- **为什么改了 guard**：`verification-guard` 把 `write`/`edit` 都算作"改了文件"，于是
  "只探索 + 写笔记"的 turn 会被 steer 回来要求跑 shell，正好污染要观察的场景。所以
  `fold` 现在从 `tool/call` 的 `arguments` 里记下 `file_path`，对 `NOTES_PATH`
  （`.zcode/notes.md`，按规范化后缀匹配，兼容绝对路径和反斜杠）豁免 `mutated`。
  投影 `stateVersion` 1 → 2（`restore` 遇到版本不符会丢弃旧缓存行重折，所以 schema 可以
  直接要求新字段）。`unit:guard` 加 4 个用例（笔记写豁免、绝对/反斜杠匹配、其它文件仍
  计入、失败写不计入）。
- **未测**：**模型是否照做，本机没有验证过。** 需要真模型跑一轮，而本机没有可用的模型端点
  （默认 provider `xkiro` 的 `XKIRO_API_KEY` 不在环境里，本地 LiteLLM 4000 端口也没起；
  headless 探针拿到的 key 被拒：`AUTH: ... api key ****3970 is invalid`）。
- **怎么验**（在客户端里，凭据可用）：用一个需要先探索再改代码的小任务（例如给出一个
  带 bug 的小模块 + 失败测试），看模型是否在 `write`/`edit` 之外**还**写了 `.zcode/notes.md`、
  条目是否是真发现/决策/失败尝试而不是逐条工具流水，以及"只探索+写笔记"的 turn 有没有被
  guard steer（不该被 steer）。
- **关闭条件**：拿到一次真模型运行的结果，把合规情况写进这一节，并据此决定要不要迭代文案或
  升级为硬约束。

## 4. 已知边界（不要再往外推）

以下几项是**设计取舍**，不是缺口；试图修掉它们要先读理由。

1. **具名子代理没有自己的 persona，约束只能写进委派 brief。** 不写 `agentPreset` 时子代理
   直接加入父预设，所以它的行为完全由父 persona 与出厂通用委派描述决定；实测
   `subagent_explore` 与 `subagent_general` 的父可见描述是同一段出厂文案（各 560 字符、
   逐字节相同）。这意味着**两个名字本身不携带任何行为差异**——「explore 只读」不是子代理的
   属性，而是主控必须在 brief 里写下的约束。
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

## 5. 本项目不做的事

- **不改 dsh 源码。** `tool-subagent` 的 `render` 属于上游；扩展点是
  `tools/post-execute`。
- **不用文本匹配 deny `sleep`。** 判定命令语义超出确定性检查的边界。
- **不手编 `cordis.patch.yml`。** 它是生成物，`npm run preset` 是唯一写入者。
- **不只看 UI 就宣布修好。** UI 的"已完成，用时 N 秒"看不出中间有几次 `sleep`；
  只有落盘 `session.v4.jsonl.zstd` 的 `tool/call` 序列能证明。
- **不给子代理加 `agentPreset`。** 见 §4.2，那会挡掉 `send_message` 回传通道。
- **不为让红门变绿而放宽断言。** 红门要么有预存在的证明（写在本文件），要么是真问题。
