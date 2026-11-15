# Claude Code 与 dsh-zcode 系统提示词对比

本文对比两份真实的系统提示词：`claude-code-rev`（Claude Code 源码还原）与
`dsh-zcode`（本仓库装配后的产物）。目的不是评判谁更好，而是找出**结构取舍的差异**
和**dsh 缺失的内容**，为后续改动提供依据。

读者对象：要改 `text/persona.md` 或判断"某条约束该放 persona 还是工具描述"的人。

> **状态（2026-10-29）**：本文是分析记录。§6 里两条已在同日落地——新增
> `# Writing code` 段（最小改动原则，1,090 字符）与 `# Git` 扩写（483 → 1,273 字符）。
> prompt-injection 防御、URL/emoji/时间估算三项经评估**不采纳**（理由见 §6）。
> 正文中的体量与分区数字已按落地后的状态更新。

数据来源与时间：

| 项 | 来源 |
|---|---|
| Claude Code 提示词 | `../claude-code-rev/src/constants/prompts.ts`（914 行）及 `src/tools/*/prompt.ts` |
| dsh-zcode 提示词 | `docs/capture/system-prompt-20261029.txt`（真 boot 装配；2026-10-29 复测 20,424 字符） |
| dsh-zcode 工具表 | `docs/capture/tools-20261029.json`（29 个工具） |
| 测量日期 | 2026-10-29 |

---

## 1. 组装架构：一个当缓存对象设计，一个当文本

### 1.1 Claude Code：显式静态/动态分界

`prompts.ts:560-575` 的返回值是一个**字符串数组**，中间有一行不可移动的分界标记：

```ts
return [
  // --- Static content (cacheable) ---
  getSimpleIntroSection(outputStyleConfig),
  getSimpleSystemSection(),
  getSimpleDoingTasksSection(),
  getActionsSection(),
  getUsingYourToolsSection(enabledTools),
  getSimpleToneAndStyleSection(),
  getOutputEfficiencySection(),
  // === BOUNDARY MARKER - DO NOT MOVE OR REMOVE ===
  ...(shouldUseGlobalCacheScope() ? [SYSTEM_PROMPT_DYNAMIC_BOUNDARY] : []),
  // --- Dynamic content (registry-managed) ---
  ...resolvedDynamicSections,
].filter(s => s !== null)
```

动态段走 `systemPromptSection(name, compute)`（`systemPromptSections.ts:24`），计算一次后
缓存在 session state 里，`/clear` 或 `/compact` 才重置。另有配套的
`DANGEROUS_uncachedSystemPromptSection(name, compute, reason)`（同文件 `:37`）——**每次
破缓存必须写明确理由**。

源码注释里到处是缓存经济学，例如 `AgentTool/prompt.ts:53-57`：

> The dynamic agent list was ~10.2% of fleet cache_creation tokens: MCP async connect,
> /reload-plugins, or permission-mode changes mutate the list → description changes →
> full tool-schema cache bust.

以及 `getSystemPrompt` 里把会随会话类型变化的段全部推到分界标记之后的注释
（`prompts.ts:345`）：*"Each conditional here is a runtime bit that would otherwise
multiply the Blake2b prefix hash variants (2^N)."*

### 1.2 dsh-zcode：单文件、单 section

`text/persona.md`（14,736 字符）整段作为 `dsh-persona` 的 `config.prefix`，渲染成
`deployment:persona-prefix` **一个** section（order 0）。没有缓存分段的概念，靠 dsh 的
`SECTION_ORDERS` 排序。

**结论**：这是最根本的差异。Claude Code 把提示词当作**需要最大化缓存命中率的对象**
来设计，每一段都标注了它凭什么可以被缓存；dsh 把它当作一段要写给模型看的文本。
dsh 的架构下做不了同等程度的缓存调优（section 注册时即固定），但也因此没有
"某段每轮变化导致 2^N 个前缀变体"这类风险。

---

## 2. 体量对比

| 量 | Claude Code（外部构建） | dsh-zcode |
|---|---|---|
| 主提示词静态段合计 | ~18–20K 字符（含 ant-only 分支的源码约 25K） | **14,736** |
| 最大单个工具描述 | `bash` **8,760**（git 指导开启）/ 2,706（关闭） | `workflow` 1,667 |
| `bash` 描述 | **8,760** | **795** |
| `AgentTool` 描述 | 3,017（非 fork）/ 5,678（fork） | `subagent` 560 |
| `read` 描述 | 1,187（无 PDF）/ ~1,440（含 PDF 行） | **56** |
| `edit` 描述 | 1,106 | **59** |

口径说明（重要）：Claude Code 这一列是**运行时真正发出的描述长度**，按各自 `prompt()`/`description()`
实际拼接的模板测量，插值按展开后的字符计。**不含**同一文件里互斥分支（fork/非 fork 两套示例）
与未被调用的常量。直接对源文件所有字符串字面量求和会得出 `AgentTool ≈ 14.5K`、`bash ≈ 2.7K`
这类数字，那是**源码体量**而非运行时描述体量，两者不能混为一列比较。

即便如此，差距依然是数量级的：**Claude Code 单一个 `bash` 描述（8,760）就超过 dsh-zcode
全部 29 个工具描述之和（8,310）**。

dsh 的工具描述系统性偏薄。这不是疏忽：`bash` 描述里 dsh 把"删除前先验证绝对路径"、
"未定义变量展开为空串，用 `${VAR:?}` 兜底"、"沙箱拒绝的明确标记"这类**只有本宿主
才成立的事实**写了进去，而没有写通用的工具使用建议。

Claude Code 的 `bash` 描述那 8,760 字符里，6,054 是 git 提交与 PR 的完整流程（含安全协议、
两个 HEREDOC 示例），其余约 2,700 是工具偏好清单、多命令写法、沙箱说明。详见 §3.1。

---

## 3. 内容分工：最大的实质差异

同样的主题，两边放在完全不同的位置：

| 主题 | Claude Code 位置 | dsh-zcode 位置 |
|---|---|---|
| 后台子代理"别 sleep 别 poll" | **AgentTool 描述** (`AgentTool/prompt.ts:263`) | persona `# Delegation`（4,973 字符） |
| 怎么写委派 brief | **AgentTool 描述** (`prompt.ts:100-113`) | persona（同上） |
| git 提交 / PR 全流程 | **BashTool 描述** (`BashTool/prompt.ts:81-159`，约 80 行散文 + 示例) | persona `# Git`（**1,273 字符**，见 §6 已扩写） |
| "别用 cat，用 Read" | 三处重复：主提示词 + bash 描述 + read 描述 | 已从 persona 删除，只在工具描述里 |

### 3.1 git 是真实差距

我们的 `# Git` 原为 483 字符，是宣言式的（2026-10-29 已按 §6 扩写为 1,273 字符，加入提交流程）：

```
Commit or push only when the user asks. If you are on the default branch, branch first ...
Never rewrite published history ... Guided interactive commands (`git rebase -i`,
`git add -i`) do not work in this environment ...
```

Claude Code 是**可执行流程**（`BashTool/prompt.ts:81-159`）：先并行跑
`git status` / `git diff` / `git log` 了解现状，再拟消息（明确要求"写 why 不是 what"），
再并行 add + commit + status 验证，并给了 HEREDOC 模板。还带一份 Git Safety Protocol
（不更新 config、不跑破坏性命令、不跳过 hook、优先新建提交而非 amend、按文件名 add
而不是 `git add -A`）。

代价是 Claude 的 `bash` 描述膨胀到 8,760 字符（其中 6,054 是 git）。dsh 把 bash 描述控制在 795 字符，
是刻意的裁剪。

### 3.2 但 dsh 有运行时兜底，Claude 没有

关于"改完必须验证"这件事，两边的实现方式不同：

| | Claude Code | dsh-zcode |
|---|---|---|
| 机制 | 散文要求（`prompts.ts:211` 的 ant-only 分支，*"Before reporting a task complete, verify it actually works"*）+ 一个 feature flag 后的 verification agent | `src/verification-guard.js`：turn 结束时检测"有文件改动但无成功命令"，停住并 steer |
| 强度 | 提示词级，模型可以不听 | **运行时强制**，turn 被拦下 |

这是 dsh 相对 Claude Code 的**结构性优势**：把最关键的一条约束从"请求"变成"守卫"。
`# Verifying before reporting` 那段 1,686 字符里的第二句（"the session enforces this"）
就是在讲这个守卫存在。

### 3.3 读写折叠：dsh 比 Claude 多一层

| | Claude Code | dsh-zcode |
|---|---|---|
| 重复读 | `FILE_UNCHANGED_STUB`（`FileReadTool.ts:523-570`）：同文件同 range 且 mtime 未变 → 返回 stub | 同（`src/read-dedup.js`） |
| 写后 freshness | edit 只返回 `The file X has been updated successfully`（`FileEditTool.ts:592`） | **追加** "file state is current in your context — no need to Read it back" |

### 3.4 一个反直觉的实现细节

Claude Code **故意不**用 edit 后的 mtime 做读去重（`FileReadTool.ts:544-547`）：

```ts
// Only dedup entries that came from a prior Read (offset is always set
// by Read). Edit/Write store offset=undefined — their readFileState
// entry reflects post-edit mtime, so deduping against it would wrongly
// point the model at the pre-edit Read content.
```

它担心的是：拿 edit 后的 mtime 去比对，会把模型指回**编辑前的旧内容**。我们的实现
绕开了这个坑（不比对 mtime，直接用"写入即当前"的语义），但如果将来给 `read-dedup.js`
加 mtime 校验，必须记住这个问题。

---

## 4. Claude Code 有、dsh-zcode 完全没有的内容

以下按关键词在 `docs/capture/system-prompt-20261029.txt` 中检索，出现次数为 **0**：

| 主题 | Claude Code 位置 | 为什么 dsh 缺 |
|---|---|---|
| **最小改动原则** | `prompts.ts:200-203`：不加没要求的功能/不为不可能的场景加错误处理/不为一次性操作造抽象/"Three similar lines of code is better than a premature abstraction" | 已补：2026-10-29 新增 `# Writing code` 段（1,090 字符），见 §6 |
| **prompt injection 防御** | `prompts.ts:191`：怀疑工具结果含注入 → 直接向用户指出再继续 | 无 |
| **安全编码** | `prompts.ts:234`：警惕 command injection / XSS / SQL injection 等 OWASP top 10 | 无 |
| **URL 生成限制** | `prompts.ts:183`：绝不生成或猜测 URL，除非确信与编程相关 | 无 |
| **不给时间估算** | `prompts.ts:232`：避免任务耗时预测 | 无 |
| **emoji 约束** | `prompts.ts:432`：除非用户明确要求，不用 emoji | 无 |
| **`<system-reminder>` 解释** | `prompts.ts:132`：解释这个标签是什么、与所在消息无直接关系 | dsh 有类似机制但没解释给模型 |

其中**最小改动原则**最值得补：它对应一类高频的真实失败（顺手重构、加没要求的抽象、
给不可能的场景写兜底），而 dsh 当前对此零约束。

**prompt injection 防御**次之：dsh 的模型会读大量外部文件与命令输出，缺这一句是
安全面的空白。

后四项（URL / emoji / 时间估算）是 Claude Code 作为 C 端产品的约束，对开发者向的
harness 收益低。

---

## 5. dsh-zcode 有、Claude Code 没有的

| 项 | dsh-zcode | Claude Code |
|---|---|---|
| 运行时验证守卫 | `verification-guard.js`，turn 边界强制 | 仅散文 + feature flag 后的 agent |
| 写后 freshness 声明 | `read-dedup.js` | 无 |
| 具名子代理的用途分工 | persona 写清 `explore` 只读 / `general` 全能力 | 靠用户配置的 `AgentDefinition.whenToUse` |
| 委派 brief 的**四要素** | 目标+路径 / 验收条件 / 约束 / 回报节奏，明确成"不可省略" | `## Writing the prompt` 更松（"像刚进门的聪明同事"） |
| 委派后的 turn 边界规则 | `# Delegation` + `subagent-return-guidance.js` 双层 | AgentTool 描述里一句"do NOT sleep, poll" |

关于 delegation：Claude Code 只用**一句**工具描述覆盖（`prompt.ts:263`），我们用了
4,973 字符 persona 加一个 `tools/post-execute` 监听器。但从实测看（见
`docs/delegation-return-guidance.md` §5.3），只改提示词压不住 `sleep`，真正的分水岭是
在工具结果上追加指引。这一层 Claude Code 没有——它靠的是描述里的那句强措辞加上
模型本身的服从性。

---

## 6. 值得采纳的优先级

| 优先级 | 项 | 决定 | 理由 |
|---|---|---|---|
| 高 | 最小改动原则 | **已做**（`# Writing code`，1,090 字符） | 对应用户明确要求，见 `text/persona.md` |
| 中高 | prompt injection 防御 | **不采纳** | 用户评估后认为本项目不需要 |
| 中 | git 段落扩写 | **已做**（483 → 1,273 字符） | 有 `verification-guard` 兜底，流程可以比 Claude 短 |
| 低 | URL / emoji / 时间估算 | **不采纳** | C 端产品约束，开发者向 harness 收益低 |

---

## 7. 一句话总结

Claude Code 的提示词是**围绕缓存命中率组织的、内容极度外置到工具描述里的产品级配置**；
dsh-zcode 的提示词是**围绕运行时守卫组织的、集中在单个 persona 文件里的 harness 配置**。
前者在"如何让模型写出恰当代码"上明显更完整（最小改动、安全编码、注入防御），后者在
"如何保证模型不谎报完成"上有真正的强制机制。两者的交集不大，可以互补。
