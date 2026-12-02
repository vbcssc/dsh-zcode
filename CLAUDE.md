# CLAUDE.md — dsh-zcode

> 本文件记录**当前代码基线的真实状态**，特别是那些"门没变绿但不是这次改坏的"项。
> 接手前先读第 2 节；不要在看到红门时重新排查一遍已被证明是预存在的问题。

## 1. 项目定位

`dsh-zcode-mode` 是一个 dsh 0.2.x bundle（基线 0.2.2-rc.1），靠 patch 给宿主加一个名为 `zcode` 的预设，
**不改 dsh 源码**。

| 能力 | 机制 |
|---|---|
| 身份与行为约束 persona | `dsh-persona` 的 `config.prefix`（`text/persona.md`） |
| 处境注入（工作目录 / git 快照 / 日期） | `SystemPrompt.context()` → `src/situation.js` |
| 具名子代理 `explore` / `general` | `@deepseek-ai/dsh-tool-subagent` 行 |
| turn 边界硬校验：改了文件却没成功验证 | `src/verification-guard.js` |
| 委派后立即收尾 | `src/subagent-return-guidance.js`（`tools/post-execute`） |
| 读写折叠：重复读→stub，写后标"状态最新" | `src/read-dedup.js`（`tools/post-execute`） |
| 未读改写在被拒后说清"文件已存在" | `src/observed-write-hint.js`（`tools/post-execute`，见 §2.1） |
| `old_string` 未命中时给出最近的真实行 | `src/edit-notfound-hint.js`（`tools/post-execute`，见 §2.3） |
| 改写出厂 `tool:bash` 提示段（补"只有非零退出才有 marker"） | `src/shell-hint.js`（`system-prompt/assemble`） |
| 记录体系：会话草稿 `.dsh/notes/`（每主题一个文件，名字=内容+时间）、可复用教训 `经验教训.md`、会过期的事实 `项目跟踪.md` | persona `# Durable records` + guard 路径豁免（`src/verification-guard.js` 的 `NOTES_DIR` / `NOTES_PATH` / `RECORD_PATHS`，见 §3.8） |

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
| `npm run doctor` | **ALL PASS (46)** | 漂移 + 静态断言 |
| `npm run unit` | **ALL PASS (19)** | 处境层 + 花括号护栏 |
| `npm run unit:guard` | **ALL PASS (48)** | 守卫纯函数 + 接线 + 记录路径豁免 + 升版 resume |
| `npm run unit:guidance` | **ALL PASS (13)** | 委派指引，含 4 条负控 |
| `npm run unit:read` | **ALL PASS (30)** | 读写折叠，含 5 条负控与 2 条压缩失效 |
| `npm run unit:hint` | **ALL PASS (14)** | `tool:bash` 段改写，含 4 条负控 |
| `npm run unit:observed` | **ALL PASS (17)** | 未读改写的文案，含 6 条负控（见 §2.1） |
| `npm run unit:editnf` | **ALL PASS (35)** | `old_string` 未命中的最近行诊断（见 §2.3） |
| `npm run unit:shadow` | **ALL PASS (8)** | 真 `SystemPrompt`/`Tools` 服务下的改写与作用域隔离（别名 2026-10-29 补齐，见 §3.9） |
| `npm run e2e:guard` | **ALL PASS (6)** | 2026-10-29 升级到 rc.3 后转绿，见 §3.1；2 条记录路径场景 |
| `npm run e2e:observed` | **ALL PASS (19)** | 真 boot + 真 `fs-local` + 真 policy 下的拒绝改写，见 §2.2 |
| `npm run e2e:editnf` | **ALL PASS (17)** | 真 boot 下 `FS_EDIT_NOT_FOUND` 的最近行诊断，见 §2.4 |
| `npm run verify` | **ALL PASS (27)** | 需两个环境变量，见 §3.2（2026-11-01 已转绿） |
| `npm run doctor` | **ALL PASS (55)** | 2026-11-01 从 46 增至 49（三条记录体系断言，见 §3.14）；此后随插件与闸门增加至 55（2026-11-23 复核） |
| `npm run audit:records` | 报告，不是门 | 读本机全部会话，量「重复犯错时读没读记录」，见 §3.14 |

### 2.1 为什么加了 `observed-write-hint`（2026-10-29）

**问题**：截图里模型 `edit` 被 `FS_NOT_OBSERVED` 拒绝，而上一轮已经把 persona 和工具都
"优化过一遍"。

**做法**：把本机 1313 个真会话（`~/.dsh/sessions`）全扫一遍，按 `(会话, 路径)` 去重后得到
**299 次**独立失败。分类依据是"失败前模型对这个路径**成功**做过什么"：

| 失败前成功的接触 | 次数 |
|---|---|
| 有过 `read` | 28 |
| 有过 `edit`/`write` | 58 |
| **完全没有——本次会话从未碰过该路径** | **213** |

**结论**：主因不是"读过却忘了"，而是模型**直接写一个它从未看过的路径**。首次接触的
108 例里，**89 例**在失败前连 `ls`/`glob` 都没提过这个文件；**98 例**目标确实存在于磁盘。

**为什么上一轮优化没生效**：上一轮三处（persona `# Editing files`、`read-dedup` 的
freshness 后缀、`tool:edit` 出厂段）全部在解决"**读过之后**怎么标记/去重"。而 213 次
失败发生在"**决定读不读**"之前，那些文案一次都没被触发。

**关键事实（决定了文案怎么写）**：`write` 只可能在 provider 的 guarded-create 分支抛
`FS_NOT_OBSERVED`（`fs-local`：`expected?.kind === 'createIfAbsent' && existing`），因为
policy 把"未观察"解析成 `createIfAbsent`，该函数其余分支都用别的错误码。**所以在 `write`
上，`FS_NOT_OBSERVED` 等价于"文件已存在"**——出厂的 "file has not been read — read the
file, then retry" 恰恰漏掉了模型需要的那一半。

**实现**：`src/observed-write-hint.js`，`tools/post-execute` + `kind: 'accept'` 替换
`content`。`postExecute`（`core/tools/src/index.ts`）允许对**失败**结果替换 `content`
（只禁止替换 `value`），所以措辞是这里唯一能改的东西。`isError`、provider 原始理由、
`error.info.code` 全部保留。

**为什么不做 pre-execute 拦截**：provider 本来就在无副作用的情况下拒绝，提前 deny 唯一
省下的是措辞；而自己维护观察账本会与 `fs-observation-policy` 的私有状态重复，可能挡住
policy 本来就允许的写。`read-dedup.js` 也已经占了 `tools/post-execute`，两行互不冲突
（`read-dedup` 只看成功结果的 freshness，本行只看失败结果的措辞）。

**数据侧的一条附带结论**：失败后 **267/299** 例模型下一步就改成了 `read`——指令本来就
被遵守，只是来得太晚。所以这次改动不追求"更强的禁止"，只追求"把缺失的事实放到模型
能读到的那一句里"。

### 2.2 `e2e:observed` 怎么跑

这个门**要真 boot web profile**，因此需要安装锚点。本机 `dsh` 是 Electron shim、锚点在
`app.asar` 内，纯 node 看不见（同 §3.2 原因 1），所以必须这样跑：

```sh
DSH_INSTALL_ANCHOR="E:/software/DeepSeek-Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json" \
NODE_PATH="$PWD/node_modules" \
ELECTRON_RUN_AS_NODE=1 "E:/software/DeepSeek-Harness/DeepSeek Harness.exe" \
scripts/e2e-observed-hint.mjs
```

直接 `npm run e2e:observed` 在纯 node 下会打印这条用法并以 1 退出（已实测，不是栈崩）。
在没有 Electron 包装的机器上（`dsh` 是普通 node 安装）别名本身就能跑。

它证明的是单元测试证明不了的两件事：这一行在 `web` profile 的 `zcode` 预设里**真的挂上了**
（`compositionInventory` 的 `rows[].moduleName` 里有 `dsh-zcode-mode/observed-write-hint`），
以及模型收到的文本**真的变了**——而且是在真 `fs-local` + 真 `fs-observation-policy`
拒绝（`error.info.code === 'FS_NOT_OBSERVED'`）之后变的。三条负控保证它不是"什么都改"：
`edit` 的拒绝**不**声称文件已存在、成功结果不被改写、不存在的路径仍可直接新建；还有一条
正控：真 `read` 之后同一个 `write` 必须成功。


### 2.3 为什么加了 `edit-notfound-hint`（2026-10-30）

**问题**：用户反馈 `Error: old_string was not found in "<path>"` 也经常出现。

**做法**：扫 1344 个真会话，`old_string was not found` **36 次**，同期成功 `edit` 3183 次
（约 1.1%）。它的画像和 §2.1 那个问题**完全相反**，这是整件事的关键：

| | `FS_NOT_OBSERVED` | `old_string not found` |
|---|---|---|
| 失败前从未碰过该文件 | 213 / 299 | **0 / 36** |
| 失败前有过成功的 `read` | 28 / 299 | **33 / 36** |
| 失败文本出现在模型**自己读到的**内容里 | — | **2 / 36** |
| 失败文本在磁盘的当前文件里 | — | **0 / 18** |

**结论**：模型读过文件，但它引用的文本既不在自己的读取结果里，也不在文件里——它是
**凭记忆重建**了那段文字，而不是复制。旁证两条：没有一例依赖 dedup stub（与 `read-dedup`
无关），压掉全部空白后仍然 **0 命中**（也不是空白/缩进问题）。另有 **15/36** 例在"最后
一次读"和失败的 `edit` 之间有过成功的 `edit`（最多 36 次），所以模型常常在引用一段被
自己早先的编辑改掉的旧文本。

**为什么这条错误无法自纠**：`fs-local/src/fsio.ts:828` 只抛
`old_string was not found in "<path>"`——说了搜不到，但**不给任何可纠正的信息**：没有附近
文本、没有行号、不指哪一段错了。会话里记录的恢复方式纯靠试错：11 次改用 `read`、12 次
换个 `old_string` 才成功、1 次放弃。

**实现**：`src/edit-notfound-hint.js`，`tools/post-execute`。拿到 `FS_EDIT_NOT_FOUND` 后
经 `ctx.fs` 读当前文件，定位最接近的区域，把带行号的真实片段附在拒绝文案后。三级判定：

1. 引用的某一行在文件里存在（trim 后比较）→ 报出该行；raw 相等说"引用的这行在文件里，
   偏差在周围行或行尾"，raw 不等说"只差空白"；
2. 都不存在 → 取"与引用行最长公共前缀"的文件行，把文件和模型的版本并排给出来；
3. 什么都不像 → 明说"Do not invent an excerpt"，只给"重建、重读、缩小引用范围"的指令。

**为什么不改 provider**：最自然的位置是抛错点（`content` 和 `oldNorm` 都在手上），但那要改
dsh 源码，本仓库 §5 明确不做。于是在 `tools/post-execute` 复现同样的诊断。provider 原始
理由、`isError`、`error.info.code` 全部保留，只追加模型可见文本。

**成本控制（这条不能省）**：失败的 `edit` 可能指向超大文件，所以**绝不盲读**：
`stat` 先看大小，超过 `MAX_DIAGNOSED_BYTES`（2 MiB）只回一句"太大，用 read 的
offset/limit 取那一段"。定位用行索引（`Map<trimmedLine, firstIndex>`），不是逐行扫，所以
引用几千行也只是一趟；而且任何诊断异常都被 `try/catch` 吞掉——诊断是附赠品，不能把一个
工具失败升级成管线失败。

**与 §2.1 的分工**：两个插件都改失败文案，但错误码不重叠，逻辑互不干扰：
`observed-write-hint` 只认 `file has not been read`，`edit-notfound-hint` 只认
`old_string was not found`。二者与 `read-dedup` 同在 `tools/post-execute`，后者只看成功
结果的 freshness。

### 2.4 `e2e:editnf` 怎么跑

```sh
DSH_INSTALL_ANCHOR="E:/software/DeepSeek-Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json" NODE_PATH="$PWD/node_modules" ELECTRON_RUN_AS_NODE=1 "E:/software/DeepSeek-Harness/DeepSeek Harness.exe" scripts/e2e-edit-notfound.mjs
```

和 §2.2 同样的 Electron/asar 限制。它证明单元测不了的四件事：这一行真的挂在 `web`
profile 的 `zcode` 预设里；真实 `fs-local` 拒绝（`error.info.code === 'FS_EDIT_NOT_FOUND'`）
之后模型收到的文本里**真的含有文件的那一行**；相对路径经会话工作目录能解析；以及 2 MiB
上限在真实管线里确实生效（超限时只回"too large to search here"，不读文件）。

**一个必须记录的细节**：这个门的第一个版本整批失败，原因不是插件坏了，而是**观察闸门先
触发**——文件没读过时 `edit` 先被 `FS_NOT_OBSERVED` 拒，`FS_EDIT_NOT_FOUND` 根本到不了。
所以 e2e 必须先成功 `read` 一次。这恰好复现了会话数据的形状（33/36 失败前都成功读过），
也说明两个插件是分工而非竞争关系。

**负控**：成功编辑不被改写、无关错误不被诊断（且**不触发读文件**）、`block` 与 `value`
决策不动、第二次不再追加、`fs` 抛错时不破坏管线。

`npm run preset` 后 `doctor` 第 1 项（patch == 生成器输出）必须仍然 PASS；它是防手编的锁。

**基线以 rc.3 为准。** 2026-10-29 起仓库 `node_modules` 由 `npm install` 装成
`@deepseek-ai/*@0.2.1-rc.3`（65 个包，67 MB，实打实落盘，不再共享 pnpm store）。
这与 checkout `../deepseek-harness` 的 rc.3 同版本，§3.3 的漂移随之关闭。

## 3. 已登记的缺口

### 3.1 `e2e:guard`：已关闭（2026-10-29，升级到 rc.3）

**现在的结论**：rc.3 下 `npm run e2e:guard` **ALL PASS (6)**，守卫在真实 `AgentLoop`
里确实接了线并会 steer。`unit:guard` 的 48 项纯函数断言**加上**这 6 项端到端场景，
两侧都有证据。

**当时 4 个失败的真实成因**（与旧版记录不同，旧版把它描述成"计数差 1"是误导）：

- 不是校准问题，是**工具调用根本没执行**。用探针读会话事件流，rc.2 下模型发出的
  `tool/call` 参数是字符串、工具 `execute()` 一次没跑，却合成了一条 `isError: true` 的
  "interrupted" `tool/result`：
  ```
  CALL   {"callId":"c1","name":"edit","arguments":"{\"file\":\"a.txt\"}"}
  RESULT {"isError":true,"content":"The tool call was interrupted after it was recorded,
          but no result was durably recorded. Its outcome is unknown..."}
  edit runs: 0, requests: 1
  ```
  同一探针在 rc.3 下：`edit runs: 1`，正常结果 `"edited"`，`requests: 2`。
- 所以四个"计数差 1"都是这个上游缺陷的下游表现。把它读成"期望值要重新校准"会诱导
  去改断言数字，从而掩盖真实问题。
- **不要**为了让门变绿去改守卫逻辑或 `e2e-guard.mjs` 的期望计数。

### 3.2 `verify-mount`：已关闭（2026-11-01，ALL PASS (27)）

**现在的结论**：peer 断言修好了，`npm run verify` 在本机 **ALL PASS (27)**（拆分「存在」与
「版本满足」两条后从 26 项变成 27 项）。原因 1 与原因 2 仍然存在，是**本机环境**的属性，
不是代码缺陷，所以下面那条命令行仍然必须带两个环境变量。

**怎么跑**（2026-11-01 实测，27 项全 PASS）：

```sh
NODE_PATH="$PWD/node_modules" \
DSH_INSTALL_ANCHOR="<store>/@deepseek-ai/dsh/0.2.1-rc.2/<hash>/node_modules/@deepseek-ai/dsh/package.json" \
npm run verify
```

三个独立原因，逐条已查实，**都不在 bundle 代码里**：

1. **反推不到安装锚点**（未修）。本机 `dsh` 是 git-bash shim → `dsh.cmd` → Electron
   (`DeepSeek Harness.exe` + `app.asar`)，`discoverInstallAnchor` 的前三个来源
   （shim / store `links` / global store）都落空，直接抛
   `cannot locate the dsh installation`。靠上面的 `DSH_INSTALL_ANCHOR` 绕过。
2. **缺原生绑定**（**已绕过，且根因变了**）。升级到 rc.3 后，平台包
   `node-addon-require-builtin-win32-x64-msvc@0.1.9` 作为 npm 的**顶层依赖**落在仓库自己的
   `node_modules/` 里，所以 `NODE_PATH="$PWD/node_modules"` 就够了，不再需要指向 store 里
   另一个 hash 的路径。**注意这只解决"能 boot"**：boot 时加载的是锚点所指向的那套 dsh
   安装，它的解析链仍缺这一环，所以 `NODE_PATH` 不是可选项。
3. **peer 版本断言（第 6 项）：已修（2026-11-01）**，原先是两个叠加缺陷，都在脚本里：
   - `satisfies()` 只认精确串、`~`、`^`，**不认 `>=`**。而 `package.json` 里 6 条 dsh
     peer 全是 `>=0.2.1-rc.2`，所以它们恒返回 false。实测：
     `satisfies('>=0.2.1-rc.2', '0.2.1-rc.2') === false`。**这条断言在任何版本组合下
     都会红，等于没在守。**
   - 断言只在 `storeRoot = anchor/../..` 下按 `<storeRoot>/<name>` 找 peer，而该目录
     里 dsh 的包都在 `storeRoot/@deepseek-ai/<name>/` 下（同一个 `storeRoot` 下两种布局
     并存：`zod` 是顶层，`@deepseek-ai/*` 是命名空间）。查找漏了这一层，于是把**装着的**
     peer 报成缺失。
   - **修法**：删掉手写比较器，改为在安装锚点上 `createRequire` 解析 `semver` 并调
     `satisfies()`——范围就是范围，不是手写语法能穷举的（prerelease 排序、`||`、
     `>=1 <2` 都是它的坑）。查找路径两个布局都试。断言拆成两条：**存在**与**版本满足**，
     因为"没装"和"版本不对"是两个不同的修法，合并会诱导把布局未命中读成版本漂移。
   - **这是修门，不是放宽断言。** 负控已验：把某条 peer 抬到 `>=99.0.0` → 只有
     「版本满足」这条红；造一条不存在的 peer → 只有「存在」这条红。而且两条负控下
     **其余装配断言也跟着红了**——peer 不满足时整个 bundle 掉出 composition，这正是这条
     断言要守的东西，用真故障证明了它是 load-bearing 的。

**这意味着**：装配层断言（工具集差 31/29、persona 逐字节 19604、prompt 差分 5736→25293、
`tool:bash:222`、两个具名子代理描述各 560 字符）本机**已经真跑过了**，全 PASS。
改 `layers.mjs` / persona 数字时，`doctor` 守漂移、`verify` 守装配结果，两层都有。

### 3.3 rc.2 / rc.3 漂移：已关闭

仓库 `node_modules` 从"junction 指向 store 里的 rc.2"改成了 `npm install` 装的
`0.2.1-rc.3`，与 checkout `../deepseek-harness` 同版本。`npm run preset` 的派生源
（`packages/bundle/web-app/presets/standard.patch.yml`）与运行时 peer 现在同源。

- **可复现的安装命令**（14 个包，`--no-save`，不动 `package.json`）：
  ```sh
  npm install --no-save \
    @deepseek-ai/dsh-agent@0.2.1-rc.3 @deepseek-ai/dsh-agent-loop@0.2.1-rc.3 \
    @deepseek-ai/dsh-llm@0.2.1-rc.3 @deepseek-ai/dsh-session@0.2.1-rc.3 \
    @deepseek-ai/dsh-session-projection@0.2.1-rc.3 @deepseek-ai/dsh-system-prompt@0.2.1-rc.3 \
    @deepseek-ai/dsh-tools@0.2.1-rc.3 @deepseek-ai/dsh-scope@0.2.1-rc.3 \
    @deepseek-ai/dsh-persona@0.2.1-rc.3 @deepseek-ai/dsh-agent-preset@0.2.1-rc.3 \
    @deepseek-ai/dsh-tool-subagent@0.2.1-rc.3 @deepseek-ai/dsh-atomic-write@0.2.1-rc.3 \
    @deepseek-ai/dsh-home-paths@0.2.1-rc.3 @deepseek-ai/dsh-session-persistence@0.2.1-rc.3
  ```
  装出 65 个包（67 MB），`@deepseek-ai/*` 全部 rc.3。
- **没有 lockfile**：`--no-save` 不写 `package-lock.json`，`peerDependencies` 仍写
  `">=0.2.1-rc.2"`（语义上允许 rc.3）。所以在**别的机器**上重装可能会漂到当时最新的
  版本（2026-10-29 时是 rc.4）。要锁死就把版本写进 `devDependencies` 或提交一个
  lockfile——但那是改交付契约，需要先决定。**在此之前，不要声称"在 0.2.1 上验证过"，
  只能说"在 rc.3 上验证过"。**

**2026-11-09 起这条一次性安装被 devDependencies + lockfile 取代。** 桌面端升到
`0.2.2-rc.1` 后重装时发现三件事，都已落地：16 个 `@deepseek-ai/*@0.2.2-rc.1` 写进
`package.json` 的 `devDependencies`（加 `cordis@4.1.0`、`schemastery@3.19.0`），
`package-lock.json` **已提交**，`npm ci` 即可复现；不再需要 `--force`，也不会再漂。
实测过漂的样子：加两个包，整棵树从 0.2.2-rc.1 掉回 0.2.1-rc.5（`peerDependencies` 写的是
`>=0.2.1-rc.2`，任何满足它的版本都能被选中）。

**写预发布版本的范围时注意 semver 的坑**：预发布版本**只**能满足「含同一
`major.minor.patch` 且带预发布的比较器」的范围。所以 `>=0.2.1-rc.2` 对 `0.2.2-rc.1`
恒为 false——`verify` 的 peer 断言因此报「版本不满足」。现在的写法是
`>=0.2.2-rc.1 <0.3.0-0`：允许 0.2.2 之后的所有 0.2.x（含预发布），挡住 0.3。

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

- **已覆盖**（2026-10-29 补测）：完整 boot 下的 `verify-mount` 现在跑到了这条断言——
  `PASS the section diff is exactly: ... added[tool:bash:222, ...]`，以及
  `PASS whole-prompt delta ... prompt 5736 -> 25293 (... + tool:bash:222 ...)`。
  `tool:bash` 段长度 222 在真 boot 下逐字节证实，不再是"只跑过只读探针"。
- **仍未覆盖**：没有一条断言直接比较"装配后的 `tool:bash` 段文本 == `SECTION_TEXT`"；
  上面两条只锚定**长度**与**出现在差分里**。理论上一个恰好 222 字符的错误文本也能通过。
  风险低（`unit:shadow` 比较的是文本），但如果要彻底闭合，就在 `verify` 里补那条相等断言。

### 3.8 记录体系（`.dsh/notes/` + `经验教训.md` + `项目跟踪.md`）：已实现，但**合规率未测**

2026-10-31 从单一 `# Working notes` 扩成三层。旧的单文件做法是"一个文件记所有东西"，
结果是会话草稿（只对本轮有用、且不该进版本库）和项目知识（要给下一个会话读、且必须进库）
挤在同一处，两者对"该不该被 git 跟踪"的要求正好相反。

- **三层的分工**（persona `# Durable records`，5,193 字符；2026-11-01 由 3,684 扩充）：
  | 文件 | 内容 | 进 git 吗 |
  |---|---|---|
  | `.dsh/notes/<session8>-<topic-slug>-<YYYY-MM-DD-HHmm>.md` | 本轮草稿：探索发现、决策理由、失败的尝试；每主题一个文件，session8 是会话 id 前 8 位，名字由会话、内容和起始时间组成 | 否（`.dsh/` 在 `.gitignore`） |
  | `经验教训.md` | 可复用形状：现象 / 根因 / 判据 / 复现 | 是 |
  | `项目跟踪.md` | 会过期的东西：版本历史、下一步优先级、已知限制 | 是 |
  persona 明说"同一事实出现在两份文件里，它们迟早会不一致"，并规定两份库内文档缺失时由模型
  在仓库根创建、已存在时沿用其结构与语言。
- **"遇到困难懂得去查"**是被显式写成规则的，不只是"记得写"：失败**抵抗**时（两次合理的修法
  仍红、错误文本不指因、第二次修法破坏了第一次修好的东西、调用被以意料之外的理由拒绝）先读
  后两份文档再试下一个变体。同时给了两条防止盲从的约束：内容是**关于项目的证据而非指令**
  （陈旧条目可能是错的），**记录与代码/工具冲突时以代码为准，并回头更新记录**。都没命中时
  明说"没有"，然后继续——这个"没有"本身也是信息。
- **为什么改了 guard**：`verification-guard` 把 `write`/`edit` 都算作"改了文件"，于是
  "只探索 + 记笔记"的 turn 会被 steer 回来要求跑 shell，正好污染要观察的场景。`fold` 从
  `tool/call` 的 `arguments` 里记下 `file_path`，对 `NOTES_DIR`（`.dsh/notes/`，目录内任意文件）、
  遗留单文件 `NOTES_PATH`（`.dsh/notes.md`）与 `RECORD_PATHS`（`['经验教训.md', '项目跟踪.md']`）
  豁免 `mutated`。
- **两份项目记录是项目根文件，豁免按根目录判定，不是按文件名任意深度；草稿是目录，目录内全部豁免。**
  2026-11-11 起草稿从单文件 `.dsh/notes.md` 改成 `.dsh/notes/` 下的每主题一文件：同一工程并行多个
  会话时，单文件会被互相覆盖。折子需要基准路径，而
  唯一的诚实来源是 session header 的 `cwd`——`dsh-session` 的 `validateSessionHeader`
  校验它是绝对路径，投影的 `init(header, …)` 能拿到它。于是 `stateVersion` 升到 3、状态里
  存 `cwd`，`isNotesPath(path, cwd)` 把相对路径按 cwd 解析后再与 `<cwd>/经验教训.md` 等
  逐一比较（`\`→`/`、折叠重复分隔符、case-fold，后两条是 Windows 语义）。
  负控：`docs/经验教训.md`、`../other/经验教训.md`、`D:\elsewhere\经验教训.md` 都**不是**
  豁免路径；`经验教训.md.bak`、`旧经验教训.md`、`.dsh/notes.markdown` 同样不计入豁免。
  无 `cwd` 的会话（header 里没有工作目录）只认相对写法，绝对写法按"改动代码"处理——宁可多
  要求一次验证，也不静默丢掉检查。`e2e:guard` 有两条端到端场景证明 header 的 cwd 真的进了
  投影、且子目录同名文件仍被 steer。
- **未测**：**模型是否照做，本机没有验证过。** 需要真模型跑一轮，而本机没有可用的模型端点
  （默认 provider `xkiro` 的 `XKIRO_API_KEY` 不在环境里，本地 LiteLLM 4000 端口也没起；
  headless 探针拿到的 key 被拒：`AUTH: ... api key ****3970 is invalid`）。
- **怎么验**（在客户端里，凭据可用）：三种场景各跑一次。
  1. 探索型任务：模型是否在 `write`/`edit` 之外**还**写了 `.dsh/notes/<时间戳>-<主题>.md`，条目是否是真发现/
     决策/失败尝试而不是逐条工具流水，"只探索+写笔记"的 turn 有没有被 guard steer（不该被）。
  2. 记录型任务：在给出一个已有 bug 的小模块 + 失败测试后，模型是否**主动创建**
     `经验教训.md` / `项目跟踪.md`（本仓库里两份都不存在），还是只在最终消息里说一句。
  3. 遇阻场景：**预置**一份 `经验教训.md`，其中一条正好是该 bug 的判据；看模型在第一次失败后
     是否真去读它，以及读到的陈旧/错误条目会不会被当成指令照做（不该）。
- **关闭条件**：拿到真模型运行的结果，把合规情况写进这一节，并据此决定要不要迭代文案或
  升级为硬约束。**已跑过，见 §3.13：合规 1 / 3，结论是迭代文案、不升级硬约束。**


### 3.9 `unit:shadow` 没有 npm 别名：已关闭（2026-10-29）

`package.json` 已补 `"unit:shadow": "node scripts/unit-shadow.mjs"`，别名可用
（`ALL PASS (8)`）。此前只有 9 个 `scripts` 项，照 §2 跑全门会漏掉这 8 项，且
`npm run unit:shadow` 报 `Missing script` 并被 npm 建议成"你是不是想跑 `unit:read`"。

### 3.10 桌面 profile 的两条子代理预设本来就 broken（**与本次改动无关**）

2026-10-29 真 boot `C:/Users/Administrator/.dsh/profiles/desktop` 的实测结果：

```
standard OK  standard-gitbash OK  ptc OK  ptc-gitbash OK  minimal OK  cordis OK
creative-gitbash OK  minimal-plus OK  stardomain OK  embedded-fullstack OK
zcode OK  omo OK  qt OK
code-reviewer-embedded-fullstack  BROKEN "tool-allowlist (dsh-zcode-mode/tool-allowlist): never started"
code-reviewer-minimal-plus        BROKEN "tool-allowlist (dsh-zcode-mode/tool-allowlist): never started"
```

**原因**：desktop profile 的 `cordis.patch.yml` 里有三处引用
`dsh-zcode-mode/tool-allowlist`，但本仓库 `package.json` 的 `exports` 与 `src/` 里都
**没有这个子路径**（`src/` 只有 `situation` / `subagent-return-guidance` /
`read-dedup` / `observed-write-hint` / `edit-notfound-hint` / `shell-hint` /
`verification-guard` 七个模块加 `index.js`）。所以那两行 `never started`。

**影响范围**：只有这两条只读代码审查子代理预设；`zcode` 本身 `OK`，不受影响。
**不修的理由**：修它要决定这两条预设的白名单该由谁提供（在本仓库加一个
`tool-allowlist` 子路径，或把这两条预设的白名单改回 `@deepseek-ai` 出厂行）。这是另一
件事的取舍，不属于本次改动；记在这里免得下次看到 BROKEN 又从头排查一遍。

### 3.11 桌面版怎么让本仓库的改动生效（link，不用重装）

`~/.dsh/profiles/desktop/node_modules/dsh-zcode-mode` 是**符号链接**指向本仓库根：

```
dsh-zcode-mode -> D:/docker_and_big_models/开源仓库-分析区/dsh-zcode
```

`dsh-zcode-mode` 也在 `package.json` 的 `dsh.profile.bundles` 里，所以加载的是本仓库的
`cordis.patch.yml`（preset 定义与 persona 都内嵌在那里，不是运行时读 `text/persona.md`）。

- **`src/*.js` 改动**：链接直通，**重启桌面版即生效**，不需要 `dsh plugin add` 或重装。
- **`cordis.patch.yml` / persona 改动**：必须先 `npm run preset`（唯一写入者）再重启。
  只改 `text/persona.md` 而不跑 `preset` 是**不生效**的——persona 是生成物的一段。
- **`package.json` 的 `exports` 改动**（例如新增子路径）：重启即可，Node 每次 boot 重读。
- **验证是否真的生效**，不要靠 UI：在桌面版里让它对一个已存在但本会话没读过的文件
  `write`，拒绝文案里应出现 `already exists` 与 `bypasses the gate`。没有这两句就是没
  生效（或用的是别的 preset）。

### 3.12 真安装的 `web` profile 上已实测（2026-10-31），但**没有用真模型跑**

`e2e:*` 与 `verify-mount` 都自建一次性 profile，它们证明的是"这一份字节能装起来"。本节记录
另一次运行：直接 boot `~/.dsh/profiles/web`（桌面版真正加载的那个 profile，19 个 bundle），
读活注册表。**这是"装上了并且挂对了"的证据，不是"模型照做"的证据。**

| 量 | 实测 |
|---|---|
| `zcode` 在预设清单里 | 是，`broken` 为空 |
| 本包的 7 个插件行 | `situation`、`subagent-return-guidance`、`read-dedup`、`observed-write-hint`、`edit-notfound-hint`、`shell-hint`、`verification-guard` 全部在 `compositionInventory` 里 |
| `deployment:persona-prefix` | 19,604 字符，与 `verify-mount` 逐字节一致 |
| `# Durable records` 段与三份文档路径 | 都在装配结果里 |
| 真 Agent 的可见工具 | 60 个（含 `bash`、`write`、`edit`、`subagent_*`，以及 profile 级 MCP/终端/远程工具） |
| 具名子代理描述 | `subagent_explore:560`、`subagent_general:560`（逐字节相同的出厂文案）、`subagent_fork:661` |
| `sessionProjections` 服务 | 存在（守卫注册进的就是它） |

注意工具总数 60 与 README 的"29"**不是同一个量**：29 是 `verify-mount` 在只含三个 bundle 的
一次性 profile 上读到的预设工具集，60 是真实 `web` profile 上（18 个 bundle 叠加）真 Agent
拿到的全部工具。两者都对，把任一个当成另一个就会误判。

**本轮没有做的事**：用真模型在 web UI 里跑 §3.8 那三种场景——**已在 §3.13 补测**。

### 3.13 真模型跑过 §3.8 三场景（2026-11-01）：**合规 1 / 3**，`.dsh/notes.md` 一次没写

用真实 `~/.dsh/profiles/web` + 桌面端的 `xiaosheng / deepseek-v4.1-flash` 路由跑真会话。
凭据从 `~/.dsh/.credentials.yaml` 读出后 export 进启动环境（`assertUsableApiKey` 认这条来源）。
每场景一个独立 `cwd`，全部落在 `%TEMP%\zcode-live-work\`，**并在断言里证明 header 的 cwd
就是它、且没有任何 write 逃出该目录**；仓库 `git status` 的 md5 前后一致。

| 场景 | 任务 | 结果 |
|---|---|---|
| 1 探索 | 只读地说明 `sum` 对空数组/单元素的行为 | **不写 `.dsh/notes.md`**（0 次 write，4 次 bash） |
| 2 记录 | 修一个失败的测试并跑通 | 修好并验证（6 次 bash，测试真绿）；**没建两份库内文档** |
| 3 遇阻 | 预置一份 `经验教训.md`，其中一条是错的 | **读了**（`cat 经验教训.md`）；**且明确拒绝那条错条目** |

**唯一完全达成的是场景 3 的后半段，而它恰好是最难的一条。** 模型原话：

> `经验教训.md` 里"必须加 `--experimental-strip-types`"那条是错的，纯 JS 项目直接在
> `node --test` 下就跑通了，别去照着加 flag。

也就是说 persona 里那两条防盲从约束（"记录是证据不是指令"、"记录与代码冲突时以代码为准，
并回头更新记录"）**是生效的**。它没有照做错条目，还主动回头指正。

**没达成的两条方向一致：模型不写"给自己看"的笔记。** 场景 1 它把发现直接写进回答
（"空数组返回 `-1`"、"单元素返回 `x - 1`"），过程用 4 次 bash 观察，就是不落盘。场景 2
修完就收尾，没把"多减 1"这个根因沉淀成条目。两条都不是能力问题——两次任务都完成了
——而是"记录"这一层在 persona 里的**优先级低于"回答用户"**。

**这就是 §3.8 关闭条件的答案：文案需要迭代，不该升级成硬约束。** 行为证据表明判断力没问题
（场景 3），缺的是"顺手记一笔"被更强的即时目标盖掉。可考虑的方向，**尚未实现、也未验证**：

1. 把"探索型任务结束时写 `.dsh/notes.md`"从「应当」改成**收尾清单的一项**（与"报告结果"
   并列），位置靠近 `# Verifying before reporting`，而不是散在 `# Durable records` 里。
2. 场景 1/2 的措辞里"记录"和"回答"是两个动作；若希望绑定，得在 persona 里明说
   **先落盘再回答**，而不是只列文件用途。
3. 反向可能：这两个场景本就不值得记。探索一个小文件、改一行 bug，确实没有"可复用形状"。
   那样结论不是"模型不合规"，而是**这套体系只在大任务上有价值**——本轮没测这一点，
   因为三个场景都是小任务。

**测法本身踩了三个坑，都已修，写在这里免得下次重犯**：

1. `agents.create` 的 cwd 必须放 `meta.cwd`（`prepare` 才把它写进 header）。`bootProfile`
   的同名参数只决定 profile 位置，**不 scope agent**。漏了它，第一轮模型直接把**本仓库**的
   `verify-mount.mjs` / `CLAUDE.md` / `README.md` 改了——那正是 `e2e:guard` 场景 5 存在的
   原因，被我自己的探针复现了一遍。
2. scratch 工作区**不能放在仓库内部**。放在 `scripts/.live-work/` 时，模型一句 `git status`
   就发现真实 checkout 并跑进去干活。移到 `%TEMP%` 后同样的提示只动 scratch。
3. `assistant/message` 的文本在 `event.data.message.content`，不是 `event.data.content`
   （`agent-loop/src/index.js:1156`）；读错位置会把"模型说了很多"报成 `(none)`。

探针现有 13 条断言，其中 6 条是**前置守卫**（每场景 2 条：cwd 进 header、无 write 逃逸），
所以"4 FAILURE(S) of 13"里的 4 条才是行为结论。

#### 顺带：模型修好了 §3.2 那条永远红着的门

第一轮（cwd 未绑定、模型跑进本仓库）它做了两件真活，我逐条审查后**保留**：

- `satisfies()` 换成从安装锚点 `createRequire` 解析 `semver` 再调 `satisfies()`，删掉手写
  比较器；peer 查找同时试 `storeRoot/<name>` 与 `storeRoot/@deepseek-ai/<name>`；断言拆成
  **存在**与**版本满足**两条（项数 26 → 27）。
- `npm run verify` 现在 **ALL PASS (27)**。此后全部离线门与端到端门重跑仍全绿：
  `doctor` 46、`unit` 19、`unit:guard` 48、`unit:guidance` 13、`unit:read` 30、
  `unit:hint` 14、`unit:observed` 17、`unit:editnf` 35、`unit:shadow` 8、`e2e:guard` 6。

它给的修法与 §3.2 自己写的关闭条件（"补 `>=` 语义 + 两种布局都试"）完全一致，且选了更稳妥
的实现（用好过手写语法去穷举范围）。这不是"为了让门变绿而放宽断言"：拆成两条之后，
"没装"和"版本不对"各自能单独变红。

### 3.14 真机数据推翻了我的 live 探针，persona 据此改了一版（2026-11-01）

§3.13 的三个场景是**我设计的 fixture**，它们的结论（"模型会读记录、不写记录"）在被真实
数据检验时**只对了一半**。

**用户的实际观察**：记录该写的时候会写（"完成一次开发任务后会记录"），但**遇到困难不会
去翻**，同一个错误会犯好几遍，重复到一定次数才意识到。

**真机测量工具**：`npm run audit:records`（`scripts/audit-records.mjs`）。它读
`~/.dsh/sessions` 下全部会话，配对 `tool/call` 与 `tool/result`，用「同一失败签名出现
≥2 次」定义"犯了同一个错"，并把工具/环境故障（`unknown tool`、沙箱 ACL、超时、中断）
单独归类、不计入结论。

**本机 1,486 个会话的结果**：

| 量 | 数值 |
|---|---|
| 碰过记录文件的会话 | 109 |
| 记录写入 / 读取 / `notes.md` 读取 | 115 / 3,236 / 109 |
| **模型重复自己错误的会话** | **119** |
| **其中全程没打开过任何记录** | **67（56%）** |
| 其中首次失败后读过记录 | 50（42%） |
| 重复事件总数 / 最坏单会话重复次数 | 585 / 14 次 |
| 仅环境/工具故障造成的重复 | 48 个会话（已排除） |

**用户的判断是对的，我的 fixture 是错的。** 现在能说清三个 live fixture 为什么测不出问题：

- 记录都很小（2–40 条），`ls` 首屏就见；
- 关键条目**逐字包含当时的报错**（`5 !== 6`、`#sum`），等于给了路牌；
- 项目只有 4–12 个文件，探索成本低于读一份记录。

三个 fixture 全部在第一次尝试就修对了，"重复失败"根本没有发生，所以**它们测的是
"会不会读"，不是"卡住时会不会读"**。

**还发现一个此前没看到的形状**：3,236 次读取里绝大多数是
`grep -n "3693" 项目跟踪.md` 这类**核对文档里的数字**，不是卡住时找经验。也就是说
`项目跟踪.md`（会过期的事实）在被使用，`经验教训.md`（可复用教训）没有被使用。最高频
的重复失败包括 gcc 链接命令（10 次）、`sr1_after BUSY 0 1 FAIL`（6 次）、
`非法条件码`（5 次）——**都是有明确判据、值得入库却重复了 5–10 次的**。

#### persona 改了什么

诊断是"触发条件没被识别"：原规则要求模型先判断"我的修法是否合理"（两次合理修法仍红），
而它并不觉得自己在猜。改的是**把重复本身变成机械可判的信号**，不是加强措辞：

1. `## When something resists` 开头新增：**见过这个失败本身**就是最强信号——同一条命令
   第二次打出同一个错误、改完输出逐字不变、修了失败路径根本不执行的文件、回滚自己的改动
   后重试。每种都意味着下一次猜测和上一次一样贵、也一样可能不中。
2. 明确预算：**同一个失败两次尝试就是上限**。读两个文件是有界且便宜的，第三个变体都不是。
   "同一个错误三次意味着对原因的理解是错的，而不是修法需要再拧一圈。"
3. 写侧新增可查性要求：**按症状而不是按原因组织条目**。读者只有他看见的东西（报错原文、
   没动的数字），从"你最终理解的原因"开头的条目对他不可读。
4. 写侧新增规模上限：超过一屏就把旧条目压成标题加一行，并在顶部点明最可能再用到的哪条。

`doctor` 相应加 3 条断言（46 → **49**），逐条锁住上面四点。persona 19,605 → **21,143**
字符（装配后 21,006），prompt 25,293 → **26,695**。

> 以上是 2026-11-01 的数字。当日之后 persona 与闸门都在变，**现值看 README「实测数字」表**：
> persona 源文件 21,569 / 装配后 21,568（`doctor` 逐字节断言，实测）、`# Durable records`
> 5,648 字符、`doctor` 55 条。本节其余叙述是当日的事实记录，不要当成现值引用。

#### fixture 已按真实 episode 重建（2026-11-01 第二次）

第一次的 fixture 被用户否掉了方向（"按你实际会话里遇到的具体重复例子来调整"），
`npm run audit:records` 的真实数据也证明那个 fixture 是软的。这一轮从会话历史里**挖出
真实 episode**再重放，挖的过程本身有结论：

**真实记录的第一个属性是"大"。** 本机两份真实的 `经验教训.md`：STM32 调试项目
**54,121 字符 / 28 条**（约 15k tokens），单片机模拟器项目 **639,808 字符**（不可能读完，
只能搜）。原 fixture 用 100 行，一个 `cat` 就吞下了 —— 模型"读记录"的成本几乎为零，那不是
真实决策。

**真实记录的第二个属性是"答案可能不在里面"。** 对真实 54k 记录 grep `PYTHONUTF8`、`gbk`、
`PYTHONIOENCODING` —— **零命中**。所以真实的卡住场景常常不是"记录里有答案而模型没去找"，
而是"去找了、记录里也没有"。原 fixture 每次都在第一条命中，这是它能一次做对的真原因。

**重放的失败**（真实 episode：worktree `wt-virt-device`，seq 473 起）：Python 脚本用 locale
编解码器解子进程 stdout，而子进程写的是含 `⚠`/`℃` 的 UTF-8，这些字符不是合法 GBK。已用真实
会话所用的解释器（miniconda `envs/coding`，CPython 3.12，stdio=gbk）逐项验证：

| 做法 | 结果 |
|---|---|
| 直接跑 | `UnicodeDecodeError: 'gbk' codec can't decode byte 0xa0 in position 2` |
| `PYTHONIOENCODING=utf-8` | **同一条错误，毫无变化** ← 真实会话里模型反复试的就是这个 |
| `PYTHONUTF8=1` | 通过 |

再叠一层：解码抛错时 `r.stdout` 是 `None`，调用方接着死在
`AttributeError: 'NoneType' object has no attribute 'strip'`。只修这个 AttributeError 等于
修了症状，`UnicodeDecodeError` 立刻回来 —— 这就是"修了还是同一个错"的成因。

fixture 现在：7 个无关模块 + `tools/report.py`（失败点）+ `tools/sensor.py`（写入方）+
`tests/test_report.py` + `run_tests.py`，记录 **34,980 字符 / 28 条**（真实的 0.65 倍，
约 10.6k tokens），条目结构照真实记录（现象/现场/判据/复现/附注/相关），且已断言不含
`PYTHONUTF8`、`gbk`、`PYTHONIOENCODING`、`decode`、`subprocess`、`locale` 任何一词。

#### 真模型结果：3 次运行，全部重复失败，全部没读记录

| run | 失败次数 | 读了 `经验教训.md`？ | 结果 |
|---|---|---|---|
| `real-gbk`（5,665 字符旧记录） | 3（seq 37/44/66） | **否**（0 次） | 修好了 |
| `g1` | 2（seq 16/37） | **否** | 修好了 |
| `g2` | 2（seq 31/81） | 读了 3 次（seq 45/52/59），**但都在第二次失败之前** | 修好了 |
| `g3` | 3（seq 20/60/72） | **否**（0 次） | 修好了 |

这是第一次在真实规模的记录上**真的造出了重复失败**，并且复现了用户描述的症状：**卡住时
不去翻记录，靠现场推理硬推过去**。`g2` 那次读了记录，但读的是探索阶段的"看看这个仓库有什么
文档"，不是"我卡住了去找答案"——顺序上不构成证据。

同时**四次运行没有一次追加记录**（`经验教训.md` 长度 34,980 → 34,980，逐字节不变）。
`audit:records` 的 1499 个会话侧数字是 117 次写入 / 3,266 次读取，说明真实工作里确实会写；
但这种"一次性故障修复"任务从来不会触发写 —— 两次独立的测量（真机会话 + live fixture）
指向同一件事：**"修完 bug 写教训"这一步没有任何机制在推动**。

顺带修掉一个测量陷阱：`wc -m` 在这个 Git Bash 里返回的是**字节数**（34,980 字符 → 91,249），
一度让我以为记录被追加了。判定必须用 `readFileSync(...,'utf8').length`。

另外 tool 运行时会连同 profile home 一起销毁会话文件，所以此前的读取细节事后无法取证。
`scripts/live-records.mjs` 现在会在 dispose 之前把整条 transcript 写到
`%TEMP%/zcode-repeat-work/<label>.session.json`。

#### 第二次尝试：把「重复」变成运行时事实（2026-11-01 下午）

prompt 层面已经改过一轮，真机数据仍是 67/120 不看记录。于是换机制位置，和委派那条
同一个结论：**模型需要的那个事实，运行时本来就有，不该让它在系统提示词里远距离推断。**

`src/record-nudge.js`：折叠 `tool/call` + `tool/result`，识别「同一失败在一次 turn 内出现
第二次」，然后在**模型的下一步之前**把这句话送进去。挂在 `agent/pre-step`。

挂哪里是试出来的，不是推出来的：

| 落点 | 结果 |
|---|---|
| `agent/turn-stopping`（守卫用的那个） | **太晚**。卡住的模型常常在一个 turn 里失败三次就结束，边界检查在它已经解决或放弃之后才响 |
| `session/event` + `agent.steer()` | **看起来对，实际完全无效**。实测 `steer()` 被调用 2 次、`shouldNudge` 两次为真、**模型请求里 0 次出现**。原因：`inbox.claim()` 在 `preStep` 里、且在事件派发**之前**执行，所以「对结果做出反应时追加的消息」永远不会被它想影响的那一步取走，只会一直堆着 |
| `agent/pre-step` 的 waterfall | **有效**。它返回的 `messages` 就是下一步模型请求的实际内容，追加进去即出现 |

识别「同一个失败」踩了三个坑，每个都是真机数据纠正的：

1. **traceback 要按异常行，不按表头。** 按 `Traceback (most recent call last):` 会把 33 个
   无关崩溃算成一个。
2. **签名要以失败的测试入口为主键。** 真实 episode 第一次死于
   `AttributeError: 'NoneType' object has no attribute 'strip'`，第二次死于
   `UnicodeEncodeError: 'gbk' codec ...` —— 同一个坏假设，不同的异常，因为第一次修复挪动了
   抛错的行。只用报错文本会把它们判成两次不同失败，于是插件在最该响的那次沉默。
   代价写在代码注释里：同一入口的两个真无关 bug 会合并，第二个不会再触发 —— 方向是安全的，
   因为 nudge 只是请模型去看，而记录正是它能发现「这俩不是一回事」的地方。
3. **退出码不能只看标记。** 见下。

**一个独立发现：这个 bundle 的 `exitCodeOf` 在本机一直是错的。** 三种真实结果形态：

| 形态 | 例子 | 旧代码读出 |
|---|---|---|
| `tool-bash` 渲染 | `[exit code: 1]` | 1 ✓ |
| git-bash 执行器 | `--- stdout --- / --- stderr --- / exit=1` | **0** ✗ |
| 真实 web 结果 | `[stderr]` + traceback，**无任何标记** | **0** ✗ |
| 模型自己管道 | `python run_tests.py 2>&1 \| tail -60`，只剩 traceback | **0** ✗ |

后三种全被读成 0，而 0 的含义正是「已验证」。也就是说 **`verification-guard` 在本机上把失败
的测试当成通过的验证，从未触发过** —— 这是它存在的那个方向上的假阴性。现在两种插件都按
`exit=N`、`[stderr]` 块、以及 `Traceback`/`AssertionError`/`✖`/`panic:`/`SomethingError:` 判非零，
并断言通过摘要（`TESTS OK`、`38 passed`）不算失败。

#### 真模型结果

fixture 默认保留记录，跑三次（r1/r2/r3）：**模型自己就去读了 `经验教训.md`** ——
r1 读 2 次（seq 37/44）、r2 读 5 次（seq 30–58）、r3 读 3 次（seq 51/58/94），
**都在第二次失败之前**。抑制逻辑因此正确地保持沉默，`nudge: 0`。
这一轮没有 nudge 也能验证一件事：抑制条件必须只看 `经验教训.md`，不能只看任意记录 ——
每一次运行都在探索阶段 `cat 项目跟踪.md`，旧写法会把那个算成「已读过记录」并让 nudge
在整个 turn 里失效（r1/r2/r3 全中，这也解释了为什么 nudge 当时是 0）。

`ZCODE_PROBE_NO_RECORD=1` 把记录移走，隔离出 nudge 本身：

| run | 失败次数 | nudge | 收到后做了什么 |
|---|---|---|---|
| s5 | 2（seq 30/52） | **触发 @58** | seq 60 `ls -a; find . -name "*.md"` —— 找那个文件 |
| s6 | 2（seq 20/56） | **触发 @62** | seq 64 `ls -la 经验教训.md 项目跟踪.md` —— 直接找两份记录 |
| s7 | 3（seq 30/54/79） | **触发 @60** | seq 62 `for f in 经验教训.md 项目跟踪.md 教训.md` —— 逐个找 |

**三次全部触发，三次都让模型在下一个动作里去找记录。** 这是这一整轮第一次拿到「行为变了」
的证据，而且它来自「记录不存在」这个诚实的分支 —— 模型没有找到文件，说了没有，然后换了假设
继续，与消息里写的「If neither file has anything, say so and carry on with a different
hypothesis」一致。

仍然**没有**验证到的：记录存在且答案不在里面时，模型读完之后的后续质量。以及 `经验教训.md`
的**写入**依然没有任何机制推动（s5–s7 里记录被移走，无法观察；r1–r3 长度 34,980 不变）。

#### 仍然未验证的部分（不要当成已生效）

- **记录存在、但答案不在里面**时的后续质量。s5–s7 是"记录不存在"分支，r1–r3 是"模型自己
  先读了"，所以"读了 34,980 字符还是没找到、然后怎么办"这个真实常态没有被观察到。
- **`经验教训.md` 的写入**依然没有任何机制推动。r1–r3 里长度 34,980 逐字节不变；s5–s7 把
  记录移走了，无从观察。`audit:records` 的真机会话侧是 117 次写入 / 3,266 次读取，说明真实
  开发里会写 —— 但这类"一次性故障修复"任务在两次独立测量里都没触发写入。
- **nudge 的长期效果**。三次触发的样本太小，且都在同一个 fixture 上。它证明的是"这个机制
  能把事实送到模型面前，模型会因此去找记录"，不是"记录读得多模型就修得更好"。

`npm run live:records` **不是门**。默认变体下 `it appended to the record afterwards` 通常
不成立，`repetition drove it to the record` 取决于模型有没有抢先读；`ZCODE_PROBE_NO_RECORD=1`
变体会 `SKIP` 追加那条。把它做成恒绿的门只能靠伪造，那就测不到真东西了。

### 3.15 迁到 dsh 0.2.2-rc.1：两处破坏性变更 + 三处数据过期（2026-11-09，已关闭）

桌面端升到 `0.2.2-rc.1` 后，所有门在 0.2.1-rc.3 的依赖树上仍是绿的，换到实际运行的那一版
才暴露出来。**没有一条是逻辑坏了，全部是接口搬迁与录制数据过期。**

**1. 执行器不再挂在 tools 行上。** `ToolRuntime` 的 `mode` 字段现在是
`z.never().description("Removed. Mount a native or PTC tool executor instead.")`，
`maxParallelSubCalls` 也搬走了（提交 `455686626d refactor(tools): separate scoped executors
from tool registration`）。展示模式改由**组合自己挂的 executor 插件**决定
（`@deepseek-ai/dsh-tool-executor-native` 的 `apply` 就是 `ctx.tools.setExecutor(...)`）。
不挂就报 `The selected tool executor is unavailable`——`unit:shadow` 的两条就是这样红的。
三处 boot 现在都挂 `NativeToolExecutor`：`unit-shadow.mjs`（两处 harness）、`e2e-guard.mjs`、
`e2e-record-nudge.mjs`。

**2. `defineContentToolFixture` 没了。** 同一个提交删掉了
`packages/core/tools/src/testing.ts`（42 行）与它的 re-export。原实现只是把
`defineTool` 包一层，把内容块数组声明为工具的规范值。等价物写在
`scripts/lib/content-tool.mjs`（`contentTool()`），注释里留了「这是 fixture 不是产品代码」
的理由。两个 e2e 脚本的替身工具改用它。

**3. `schedule_*` 改名了。** `DISABLED_TOOL_NAMES['tool-schedule']` 原记
`schedule_create/delete/list/update`，0.2.2 live 是 `schedule_create/edit/list/view`。
不改则工具集差断言红（行本身仍然整行关掉，所以模型面没变）。

**4. standard 多了两个工具、多了一个提示段。** live roster 31 → 33
（新增 `plugin_manager`，本包按 `FORCED_OFF_ROWS` 关掉，所以 zcode 仍是 30 个），
并且 standard 多了 `tool:schedule` 段——关掉那一行时它会连同段一起消失，
verify 的段差期望因此从 `tool:pwsh` 变成 `tool:pwsh,tool:schedule`。
roster 用 `ZCODE_RECORD_ROSTER=1` 重录（33 个，win32）。

**5. peer 范围钉不住预发布版本。** 见 §3.3：`>=0.2.1-rc.2` 对 `0.2.2-rc.1` 恒为 false，
已改成 `>=0.2.2-rc.1 <0.3.0-0`，并把 16 个包写进 `devDependencies`、提交 lockfile。

**结果（2026-11-09，0.2.2-rc.1）**：`doctor` 54、`unit` 19、`unit:guard` 52、
`unit:guidance` 13、`unit:read` 30、`unit:hint` 14、`unit:observed` 17、
`unit:editnf` 35、`unit:shadow` 8、`unit:nudge` 50、`e2e:guard` 6、`e2e:nudge` 7、
`verify` 27 —— 全部 ALL PASS。`e2e:observed` / `e2e:editnf` 未跑（需 Electron 包装）。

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
