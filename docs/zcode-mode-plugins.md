# `dsh-zcode-mode` 九个插件：各自修的是什么

本文不是为了说明"zcode 风格好"，而是回答一个反复出现的问题：**`dsh-qiushi` 继承的这九个
`dsh-zcode-mode/*` 行，能不能关掉？**

每个条目都来自源码头部注释里记录的实测数据，不是设计意图的转述。判断要不要关，看的是
"关掉后哪个已测量过的失败会回来"，而不是"这听起来像不像某个工具的偏好"。

读者对象：要在 `dsh-qiushi` 一类的派生预设里决定保留或关闭这些行的人。

---

## 0. 结论先行

**当前状态：只有两个 guard 关闭，七个提示行保持挂载**（2026-11-27，见文末「决策记录」）。

本文其余部分逐个说明它们**各自修的是什么**——关闭不等于它们没价值，而是权衡后的取舍。
想恢复某一行时，先读它那一节，再读决策记录末尾那句「值得优先恢复的是哪几个」。

按"关掉后的代价"分三档：

| 档 | 插件 | 当前 | 关掉后 |
|---|---|---|
| A. 修的是 dsh 自身的缺陷 | `shell-hint`、`observed-write-hint`、`edit-notfound-hint` | **开** | 把已量过的病放回来 |
| B. 补的是提示词管不到的位置 | `subagent-return-guidance`、`read-dedup`、`record-nudge` | **开** | 模型回到已被观测到的错误行为 |
| C. 唯一的强制手段 | `verification-guard` | 关 | 契约降级成愿望 |
| C2. 会误报的强制 | `reproduce-guard` | 关 | 硬件调试的探针编辑被判成"猜测" |
| 另 | `situation` | **开** | 丢失别处没有的运行时事实 |

`dsh-qiushi/scripts/make-preset.mjs` 里三个开关控制这些行：

```js
export const DISABLE_ZCODE_PROMPT_HINTS = false       // 7 个提示类行：保持挂载
export const DISABLE_ZCODE_VERIFICATION_GUARD = true  // 关
export const DISABLE_ZCODE_REPRODUCE_GUARD = true     // 关
```

两类开关的区别是本次取舍的依据：**guard 能拒绝结束一轮，关掉它是移开障碍；提示行只追加文本，
关掉它是删掉一条修正。**

**注意**：这两个开关只对 `dsh-qiushi` 自己的 `render()` 生效。四个 team 变体
（`qiushi-team`、`-team-lead`、`-team-member`、`-ptc-team`）从 `dsh-zcode-team` /
`dsh-zcode-ptc-team` 渲染，**绕过**这两个开关，各自调用 `gateZcodeRows()`。

---
## 1. `zcode-situation` — 注入运行时事实

**挂载点**：`systemPrompt` / 运行时上下文通道

**注入三块**：

```
# Environment
Platform: win32
OS: ...
Terminal tool: bash (POSIX shell syntax; the pwsh tool is not mounted)
Under version control: yes (git)

# Repository state
Current branch: ...
Main branch (pull requests usually target it): ...
Git user: ...
Status (short form, snapshot of this moment): ...
Recent commits: ...

Today's date is 2026-11-27 (local time).
```

**为什么不能关**：`dsh-qiushi/text/persona.md` 和 `text/methodology.md` 里
`bash` 出现 **0 次**、`pwsh` 出现 **0 次**。这行是模型知道"只有 bash、没有 pwsh"的唯一来源。

源码注释记录了原因：win32 上 bash 工具经 profile 的本地执行器（`dsh-git-bash`）跑 Git Bash，
而那行刻意写成小写 `bash`，是因为大写 "Git Bash" 会诱导模型去调用 "Bash"，
大小写敏感的注册表会直接拒绝。

**不受影响的部分**：工作目录不由它提供。harness 自带的 persona 后缀会渲染
`Your working directory is {{cwd}}.`（见 `situation.js` 顶部注释）。

**可单独关闭的维度**：`Config` 里有 `environment` / `git` / `date` 三个布尔，默认全 `true`。
只想关 git 探测时不必关整个行。

---

## 2. `zcode-subagent-return-guidance` — 委派后叫模型收尾

**挂载点**：`tools/post-execute`，改写委派工具的**结果文本**（不拦截、不拒绝）。

**触发**：任何委派工具成功启动子代理后。

**为什么要它**：dsh 的委派工具只返回一行 `started subagent <id>`。所有关于"该不该等"的
说明都在几千字符外的系统提示词里。实测：**六次运行、六次**都是这个形态——

```
CALL subagent_general → RES ok
CALL list_agents      → RES ok
CALL bash(sleep 22)   → RES ok
CALL list_agents      → RES ok
USER[subagent-settled]        ← 通知终于到了
```

六轮都是在"新措辞已逐字进入 system prompt"之后仍然如此，说明**位置问题，不是措辞问题**。

**注入内容**：

> The child runs independently of this turn. Work on something that does not depend on it,
> or end the turn now: state in one line what you started and that you will report its result
> when it arrives, then stop. **Do not run `sleep`, do not poll `list_agents`, and do not wait
> for `<id>` in any command** — none of them can observe a child, and a wait only delays the
> same answer. Ending the turn loses nothing: the runtime delivers the child's closing message
> to you as a new user message that reopens your turn, whether you had stopped or were idle.

**关掉后**：模型回到 sleep / 轮询，把异步委派变成同步等待。

详细分析见同目录 [delegation-return-guidance.md](delegation-return-guidance.md)。

---

## 3. `zcode-read-dedup` — 重复读给占位符，写入后说"状态是新的"

**挂载点**：`tools/post-execute`，两处内容替换。

**触发**：

(a) 重复读一个**内容未变**的文件 → 返回占位符而不是全文：

```
Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.
```

(b) `edit` / `write` 成功后追加：

```
 (file state is current in your context — no need to Read it back)
```

**为什么要它**：dsh 的 `read` 每次都渲染完整内容窗口，不保留"模型已经看过什么"的记录。
重复读同一段大文本是单次会话里最贵的可避免上下文。(b) 则直接掐掉"改完再读一遍确认"这个回头路。

### 3.1 按窗口记录，不按整文件记录

这是最容易被误判的一点。键由三部分组成（`readKeyOf`）：

```js
export function readKeyOf(value) {
  const path = readPathOf(value)
  if (path === undefined) return undefined
  const offset = value.offset ?? 1
  const limit = value.limit ?? ''
  return `${path}\u0000${offset}\u0000${limit}`
}
```

且 `isRepeat` 还要求**文本完全相同**：

```js
isRepeat(owner, key, text) {
  return this.bySession.get(owner)?.get(key) === text
}
```

**实测结论**：大文件分窗读不受影响。`offset` 或 `limit` 一变，键就不同，就当作新读取。

| 场景 | 结果 |
|---|---|
| 读 1-50 → 再读 1-50 | STUB（去重生效）|
| 1-50 之后读 51-100 | **正常返回内容** |
| 51-100 之后读 201-300 | **正常返回内容** |
| 无 offset 读全文 | **正常返回** |
| 读完 1-50 后文件变了再读 1-50 | **正常返回**（内容变了不去重）|
| 同一段内容但换了路径 | **正常返回** |

**已知边界（不建议修）**：`exec.arguments` 是模型传来的**原始**参数
（`packages/core/tools/src/contracts.ts:184`："losslessly JSON-serializable parsed arguments"），
`limit` 的补全发生在 `parseReadArgs` 里、在去重之后。于是：

```
不传 limit       → 键  "a.ts\0 1 \0"       （limit 段为空串）
显式传 limit:2000 → 键  "a.ts\0 1 \0 2000"
```

而 `READ_LIMIT = 2000`（`packages/fs/tool-fs/src/read.ts:15`）正是默认值。所以文件总行数
≤ 2000 时，`read({file_path})` 与 `read({file_path, limit: 2000})` 返回完全一样的内容，
却算两次不同读取，**同样的大段文本会重复进上下文两次**。

影响很小：只多花一次上下文，不会读不到东西。修它需要硬编码 2000 去做归一化，
那会因 dsh 上游改动而与实际默认脱钩。`read-dedup.js` 自己的注释也说 lenient 方向才是安全的。
**建议保留现状。**

---

## 4. `zcode-observed-write-hint` — 拒绝写入时补上模型缺的那个事实

**挂载点**：`tools/post-execute`，`write` 被 `FS_NOT_OBSERVED` 拒绝时追加一句。

**实测依据**：1313 个真实会话里 299 次 `FS_NOT_OBSERVED` 失败，按"此前对该路径成功做过什么"分类：

| 此前对路径做过什么 | 失败数 |
|---|---|
| 读过（`read`） | 28 |
| 编辑/写过 | 58 |
| **从未碰过这个路径** | **213** |

主导问题不是"读了但忘了"，而是**模型直接写一个从未看过的路径**：89/108 个首次接触案例里，
该路径此前根本没被任何调用提过（没有 `ls`、没有 `glob`）。它计划"生成这个文件"，然后直奔 `write`。

**为什么 dsh 自带的句子不够**：`tool-fs` 把每个 `FS_NOT_OBSERVED` 都归一成一句
（`error.ts`）：

```
cannot modify "<path>": file has not been read — read the file, then retry
```

对 `edit` 是准确的。对 `write` 漏掉的那一半恰恰是关键的一半。

**追加内容**：

> Note that reading it through a shell command (cat, sed, python) bypasses the gate —
> only the read tool registers the observation.

**关掉后**：模型继续不知道"shell 读不算数"，那 213 次形态的失败回来。

---

## 5. `zcode-edit-notfound-hint` — 把 `old_string was not found` 变成可定位的差异

**挂载点**：`tools/post-execute`，`edit` 报 `FS_EDIT_NOT_FOUND` 时读取文件、定位最接近的区域、
把那段代码贴给模型。

**实测依据**：1344 个会话里 36 次失败（对 3183 次成功编辑，约 1.1%）。它的形态与上一条**相反**：

| | `FS_NOT_OBSERVED` | `old_string not found` |
|---|---|---|
| 此前没碰过该文件 | 213 / 299 | **0 / 36** |
| 此前成功 `read` 过 | 28 / 299 | **33 / 36** |
| 失败的文本出现在模型的读取输出里 | — | **2 / 36** |
| 失败的文本此刻存在于磁盘上 | — | **0 / 18** |

模型**读过文件**，却引用了既不在自己读取输出里、也不在文件里的文本——它在**凭记忆重构**。
两个佐证：没有任何失败是由去重占位符造成的（`read-dedup` 不背这个锅）；
压平所有空白也救不回一例（所以不是缩进问题）。36 次里有 15 次，在最后一次读取和失败编辑之间
落地过成功的编辑（某一例多达 36 次），模型常在引用自己早先编辑已经改写的区域。

**注入内容**：定位后按三种情况分别说明，末尾统一追加一句：

> If your own earlier edits changed this region after you last read it, read it again
> first; the file is the authority, not your recollection.

三类分支：

- 有一行确实在文件里 → 差异在上下文或行尾，引用更小的区域
- 只差空白 → 逐字复制，含前导空白
- 开头相同但后面分叉 → **"你的 old_string 是从记忆重构的，不是抄的"**

**关掉后**：模型只看到"未找到"，没有定位信息，容易再猜一次。

---

## 6. `zcode-shell-hint` — 修正 dsh 自带 bash 章节里的一句错话

**挂载点**：`system-prompt/assemble`，**重写** `tool:bash` 那一节的文本。

**为什么这是修正而不是偏好**：dsh 自带那一节写的是

```
Check the [exit code: N] marker on every bash result; investigate failures before moving on.
```

但渲染器**只在退出码非零时才加这个标记**（`packages/shell/tool-bash/src/render.ts`：
`else if (result.exitCode !== 0)`），干净成功时返回裸 body。照字面读，模型会把一条成功的命令
当成"标记丢了"。仓库里有真实会话就是这个形态：stdout 是 `BBB\nline2\nline3`，
没有任何标记，来自一条退出 0 的命令。

**替换成**：

> Check the [exit code: N] marker on every bash result; investigate failures before moving on.
> **Only a non-zero exit produces that marker — a clean result carries none, so a missing
> marker means success, not a lost exit code.**

**为什么不加第三节而选重写**：persona 的 `# 报告之前先验证` 已经讲了正确规则，但那一节更具体，
模型无法判断哪条优先。关于同一件事的两句矛盾陈述，比只有一句更糟。

**关掉后**：不是"少了个提醒"，而是**多了个错误信息**——bash 章节回到含误导句的出厂版本。

---

## 7. `zcode-verification-guard` — 改过文件就必须跑过验证

**挂载点**：`agent/turn-stopping`。**这是强制**：可以拒绝让这一轮结束，用 `agent.steer()` 把模型推回去。

**规则一句话**：这一轮编辑或写入过文件，就必须也有至少一条**退出码为 0** 的 shell 命令，
否则这一轮不许关闭。

**为什么用退出码而不是 `isError`**：非零退出在 dsh 里**不是工具错误**——`tool-bash` 把它作为
成功结果里的 `[exit code: N]` 返回，供模型解读。

**注入内容**：

> This turn changed files but contains no completed verification step. No shell command ran at all.
> **Before ending the turn, run the command that proves the change works** — the test, build,
> lint, or type check covering what you touched — and read its exit code. If nothing in this
> environment can verify the change, say so explicitly and name what a reviewer would have to
> run instead. **Do not report the work as done until one of those is true.**

**只对顶层会话生效**：子代理共享预设但没有要交代的用户，在那里强制续轮会卡死委派任务。
深度读取沿用 subagent 包的方式：持久化 header 是单调下界，运行时 `options.subagentDepth`
只能加深不能降低。

**关掉后**：模型**不跑任何验证也能声称完成**。persona 里"报告前先验证"那句话就只剩文字。

---

## 8. `zcode-record-nudge` — 在模型还在循环里时点出"重复"

**挂载点**：轮次内 `steer`，在**同一轮**内同一失败签名第二次出现时注入。

**实测依据**：1499 个会话中，120 个"模型重复自己错误"的会话里 **67 个（56%）从未打开任何记录**。
后来把"重复"本身做成触发词（"同一个失败第二次就是预算"），用真实案例（Python `gbk` 解码失败，
`PYTHONIOENCODING=utf-8` 无效、只有 `PYTHONUTF8=1` 有效）实测四次：三次完全没读记录，
第四次在第二次失败之前读了，但那是在探索阶段。

**结论**：规则不是被违反，而是**从未被触发**。模型不把"这条命令又失败了"认作一个时机，
因为在它的推理里每次尝试都像进展。

**注入内容**：

> This turn has now produced the same failure — `<signature>` twice. A repeat means the
> hypothesis behind the last attempt is wrong, not that the fix needs another variation:
> the next guess costs as much as the previous one and is no more likely to land.
> **Before trying a third variation, check 经验教训.md and 项目跟踪.md for this symptom**
> — a previous session may have paid for this already, and the entries are written to be
> found by what you saw, not by the cause you have in mind.
> If neither file has anything, say so and carry on with a different hypothesis.

**注意**：它**不**提 `.dsh/notes/`。`RECORD_PATHS` 只有 `经验教训.md` 和 `项目跟踪.md`。

**关掉后**：模型继续第三次盲试。

---

## 9. `zcode-reproduce-guard` — 改源码之前必须看着它失败过

**挂载点**：`agent/turn-stopping`，强制。

**规则**：这一轮改了**源码**，就必须在此**之前**有过一条非零退出。即"先看着它失败，再改"。

**两个豁免**（内容让检查变得不对，而不只是过严）：

1. 第一条命令退出 0 然后编辑 —— 说明有可用的基线，很多正当改动（重命名、抽取、注释、文档）
   本来就没有可复现的东西。
2. 只改文档、记录或草稿本。

**为什么是"在此之前"而不是"这一轮任何时刻"**：为了区分"I watched it fail"和
"我的改动弄坏了什么"。

**注入内容**：

> This turn edited `<files>` but no command in it ever exited non-zero:
> **nothing was observed failing before the change, so the change is a guess with a
> success report attached.** A fix you cannot watch fail is not yet a fix — the reproduction
> is what defines what "fixed" means, and it is the test you would run afterward.
> Run the command that shows the wrong behaviour, or write the failing test, and confirm it
> fails for the reason you think; then change the code.
> If the change is not a fix — a rename, an extraction, a comment, a pure refactor — say
> which, and state the check that does apply (the build, the type check, the existing suite).

**关掉后**：模型**不看着失败也能直接改**，改动就是一个附了成功报告的猜测。

---

## 附：决策记录

这一天之内改判了两次，两次的理由都记在这里，因为最终状态与第一次的推理相反。

### 第一次：从「全关」改判「全部保留」

2026-11-27 上午计划把九个全关（`dsh-qiushi` 与四个 team 变体一起）。逐个读完源码、
并实测 `read-dedup` 的窗口行为之后，改为**全部保留**。三条理由：

1. **至少三个修的是 dsh 自身的行为，不是 zcode 的偏好**：`shell-hint`（渲染器与描述矛盾）、
   `observed-write-hint`（`write` 的拒绝句漏了关键一半）、`edit-notfound-hint`（拒绝句无法定位）。
   关掉它们不是"去掉偏好"，是把已量过的病放回来。
2. **两个 guard 是唯一的强制手段**。persona 写了规则，但那是提示词，模型可以宣称做完而不跑任何东西。
   `agent/turn-stopping` 是 harness 层唯一能拦住它的位置。
3. **`situation` 提供的事实别处没有**。persona 与 methodology 里 `bash` / `pwsh` 各出现 0 次。

### 第二次：仍然全关（当日中间状态）

同日下午，一次真实会话给出了第一次推理里漏掉的证据：`reproduce-guard` **在硬件调试上误报**。

会话里模型对 `ts_con.c` 做了三次编辑，做的全是诊断探针——新增 `ppp4_cgact_read()` /
`ppp4_cgact_set()` 辅助函数与那个「`CGACT=0` 什么都不做」的实验。守卫的提示逐字是：

> This turn edited `ts_con.c` but no command in it ever exited non-zero: nothing was observed
> failing before the change, so the change is a guess with a success report attached.

**根因是判断依据**：

```js
export function isSourcePath(path) {
  const lower = path.toLowerCase()
  return SOURCE_EXTENSIONS.some(extension => lower.endsWith(extension))
}
```

`SOURCE_EXTENSIONS` 里有 `.c` 和 `.h`，所以嵌入式工程的每个探针文件都必然算"源码"。而守卫
只比较两个事实——改过源码、之前没有非零退出——无法区分**新增诊断代码**与**改变行为**。

它对"重命名、抽取、注释、纯重构"留了豁免（提示里要求模型自己说明），但那要求模型主动承认
「这不是修复」。新增诊断代码是真的在改文件，不是重构，模型很难意识到自己该走那个出口。

还有一个因果颠倒：硬件调试里，探针的目的正是**制造**可观察的失败（比如去掉 `CGACT=0` 的动作），
而守卫要求"改之前先看着它失败"——在这一类工作上，顺序天然是反的。

**为什么连 `verification-guard` 一起关**：两个行共用 `DISABLE_ZCODE_GUARDS` 一个开关，
代码里没有只关一个的粒度。这次接受失去"报告前先验证"的强制，换取不被赶离合法的探针工作。
如果以后要分开，把 `ZCODE_GUARD_ROWS` 拆成两个独立开关即可。

**这次反问过自己**：第一次的三条理由并没有被推翻。`shell-hint` 修的错误句、
`observed-write-hint` 补的那半句、`edit-notfound-hint` 的定位——关掉后这些缺陷都回来了。
最终选择是按"误报代价 vs 提示收益"权衡的结果，不是因为这些修复没价值。
**如果哪天误报的痛感过去了，值得优先恢复的是那三个修 dsh 缺陷的行，而不是两个 guard。**

### 第三次：拆开开关，只关 reproduce-guard

第二次的决定里有一句妥协：「两个行共用 `DISABLE_ZCODE_GUARDS` 一个开关，代码里没有只关一个的粒度」。
用户随即要求把这层粒度做出来。

拆完之后：

```js
export const DISABLE_ZCODE_VERIFICATION_GUARD = false  // 保留
export const DISABLE_ZCODE_REPRODUCE_GUARD = true      // 关
```

**为什么留下的是 `verification-guard`**：它要求「改过文件的轮次必须有至少一条退出码 0 的命令」，
这个要求每类真实改动都能满足，从未观测到误报。它是 harness 层唯一能阻止「没跑任何东西就报告完成」
的检查，而 persona 里那句话只是提示词。

**为什么关掉的仍是 `reproduce-guard`**：它要求「改源码之前必须先看到失败」，而这个前提在
两类工作上是错的——

1. **硬件调试**：探针的目的就是制造可观察的失败（去掉 `CGACT=0` 的动作让什么都不发生），
   要求"改之前先看着失败"在因果上是反的。
2. **扩展名判断**：`.c` / `.h` 都在 `SOURCE_EXTENSIONS` 里，嵌入式工程的每个探针文件都算源码。

它给的出口（"说明这不是修复"）要求模型主动否定自己在改文件，而新增诊断代码是真的在改。

**代价**：关掉后，「修复前先复现」只剩 persona 里的一句话。这是用户明确接受的取舍。

---

### 第四次：连 verification-guard 一起关

第三次拆开开关后，两个 guard 的状态是「verification 开、reproduce 关」。用户随后要求把
`verification-guard` 也关掉，于是三个开关现在都是 `true`，九个行全部禁用。

**这次没有新的技术依据**，是用户的取舍：宁可放弃这条强制，也不要它在工作时拦一下。
记录在这里是为了让后来读到的人分得清——

**前三次的理由**（哪些行修的是 dsh 缺陷、`reproduce-guard` 为什么在硬件调试上误报）
**是技术判断**；第四次是偏好选择，两者不要混为一谈。

`verification-guard` 从未在本机观测到误报。它要求「改过文件的轮次必须有至少一条退出码 0
的命令」，每类真实改动都能满足。关掉它的实际损失不是"验证不再发生"，而是**验证没发生时
没有任何东西会注意到**。

**三个开关保持独立是个刻意的选择**：当前值相同，但拆开的粒度保留着，以后要恢复其中一个
不必连带另一个。

---

### 第五次：七个提示行恢复挂载（当前状态）

第四次之后九个行全关。用户追问「不是只关 verification-guard 和 reproduce-guard 吗」——
**那两次请求的范围确实只有两个 guard**，七个提示行是被连带关掉的，超出了要求。
本次恢复那七个行。

**为什么这两类开关不该一起动**：

| | guard | 提示行 |
|---|---|---|
| 作用 | 可以拒绝结束一轮 | 只追加文本 |
| 关掉它 | 移开一个障碍 | 删掉一条修正 |
| 误报时 | 阻塞工作，必须权衡 | 多一句话，可以忽略 |

提示行里至少四个修的是实测缺陷：`shell-hint` 改 dsh 自己那句与渲染器矛盾的说明、
`observed-write-hint` 补 `write` 拒绝句漏掉的一半、`edit-notfound-hint` 把拒绝变成可定位的
差异、`situation` 是模型知道「只有 bash、没有 pwsh」的唯一来源。关掉这些不是移开障碍，
是让已测量过的失败回来。

而两个 guard 的取舍是真实的：`reproduce-guard` 在硬件调试上误报（见第四次），
`verification-guard` 是用户接受放弃的强制。

**教训**：一次请求的范围要照着做，不要顺手扩大。前一版把「关两个 guard」实现成「关九个」，
多关的七个行恰好是修缺陷的那几个。

---

### 落地方式

| 包 | 如何关 |
|---|---|
| `dsh-qiushi` | 提示类 `false`（保持挂载）、两个 guard 各 `true` |
| 四个 team 变体 | 不走 `dsh-qiushi` 的 `render()`，各自调 `gateZcodeRows()`；`GATED_ZCODE_ROWS` 只含两个 guard |

**一个容易踩的坑**：`zcode-*` 行在 patch 里缩进 **10**（插件列表顶层），而团队已有的
`gateOrchestrationRows` 处理的是 workflow 组的缩进 **14**。照抄 offset 匹配不到任何行，
生成后看起来"改了但没生效"。

---
## 附：如果要改，改哪里

| 目标 | 位置 |
|---|---|
| 关掉 7 个提示类行 | `dsh-qiushi/scripts/make-preset.mjs`：`DISABLE_ZCODE_PROMPT_HINTS` 改 `true` |
| 恢复 reproduce guard | 同文件：`DISABLE_ZCODE_REPRODUCE_GUARD` 改 `false` |
| 恢复 verification guard | 同文件：`DISABLE_ZCODE_VERIFICATION_GUARD` 改 `false` |
| 恢复 team 变体 | 从 `GATED_ZCODE_ROWS` 里删掉对应 id（定义在 `dsh-qiushi-team-lead`） |
| 只关 git 探测 | `zcode-situation` 行的 `config.git: false`，不必关整个行 |

改完必须重生成：`node scripts/make-preset.mjs`（不要手改 `cordis.patch.yml`）。
