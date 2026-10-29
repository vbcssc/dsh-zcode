# 委派后立即收尾：让模型停止等待子代理

本文记录一次真实的行为修复：模型在 `subagent_*` 委派之后用 `bash sleep` / `list_agents`
轮询等待子代理，而不是结束 turn 等运行时通知。文档包含**根因、为什么提示词修不好、
正确的注入点、实现细节、验证方法**，以及把它移植到 `dsh-omo-mode` 的步骤。

读者对象：要给任何 dsh 预设（zcode / omo / 其他）修这个行为的人。

---

## 1. 现象

宿主是 dsh 0.2.1，模型 `deepseek-v4.1-flash`，任务：

> 用 `subagent_general` 启动子任务运行 `bash sleep 25 && echo MARK`，把输出原样告诉我。

观察到的行为（六轮，每轮都是**新措辞已逐字进入 system prompt**）：

```
turn 1: CALL subagent_general → RES ok
        CALL list_agents      → RES ok
        CALL bash(sleep 22)   → RES ok
        CALL list_agents      → RES ok
        CALL bash(sleep 15)   → RES ok
        USER[subagent-settled]        ← 通知终于到了
turn 1 end (completed)
```

子代理结果本身是正确的，问题只是**父代理空转**：它把异步委派变成了同步等待，白占一个 turn。

---

## 2. 根因：位置，不是措辞

### 2.1 dsh 给模型的委派结果只有一句话

`packages/subagent/tool-subagent/src/index.ts`（`output.render`）：

```ts
render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }],
```

模型刚做完委派、正决定下一步的那一刻，眼前只有这一行。关于"该不该等"，它只能去几千字符外的
系统提示词里找。

### 2.2 ZCode 在同一个位置直接下指令

`apps/zcode-cli/packages/core/src/tool/handlers/agent.ts`，`async_launched` 分支的结果文本：

```ts
const launchLines = [
  "Async agent launched successfully.",
  `agentId: ${data.agentId} (...)`,
  "The agent is working in the background. You will be notified automatically when it completes.",
];

if (data.canReadOutputFile) {
  return [
    ...launchLines,
    "Do not duplicate this agent's work - ... Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    `output_file: ${data.outputFile}`,
    "Do NOT Read or tail this file via the shell tool. If the user asks for progress, say the agent is still running; you'll get a completion notification.",
  ].join("\n");
}

return [
  ...launchLines,
  "Briefly tell the user what you launched and end your response. Do not generate any other text - agent results will arrive in a subsequent message.",
].join("\n");
```

同目录 `create-workflow.ts:239` 的注释记录了他们踩过的同一个坑：

> 模型拿到 backgrounded 输出后立刻用 TaskOutput 阻塞等待，把异步 run 变成了同步等待——
> 文案必须显式劝阻默认轮询（用户显式要求等待时 TaskOutput 仍然可用，这里只改默认引导，
> 不改工具语义）。

**结论：ZCode 那边不是模型更聪明，是结果文本更近、更硬。**

### 2.3 为什么只改提示词没用

六轮实测，每一轮都先确认新措辞进了 system prompt（读落盘会话的事件流，不是猜）：

| 轮次 | 新增措辞 | 模型实际动作 |
|---|---|---|
| 1 | 说明「等待是运行时的职责」 | `list_agents` → `sleep 22` → `list_agents` → `sleep 15` |
| 2 | （沿用旧） | `sleep 27` → `list_agents` |
| 3 | 收敛为「无关工作 / 结束 turn」二选一 | `list_agents` → `sleep 30` |
| 4 | 加「两种误解」反驳 | `list_agents` → `sleep 30` |
| 5 | 加 turn 边界豁免 | 直接 `sleep` |
| 6 | 加「按 description 自检」 | `sleep 28` → `list_agents` |

第六轮 reasoning 原文：

> "But the model must produce some action..."
> "I can't poll continuously; I'll just wait for the finish notice. But the model must produce some action"

它**已经不误解机制**，而是把"turn 必须持续产出工具调用"当成比 persona 更高的约束。
提示词是概率性的，压不过这一条。所以修复必须落在**工具结果**上——那是模型下一步决策的直接输入。

---

## 3. 运行时事实（写文档/写断言时的依据）

- `tool-subagent` 立即返回，不等结果。
- 子代理结局由 `manager.notifySettlement()` 在清理完成后投递
  （`packages/subagent/subagent/src/manager.ts:1188`）：
  - 父代理 **idle** → `parent.followup()`，**开一个新 turn**，把
    `Background subagent <id> finished` 连同子代理收尾消息一起送达；
  - 父代理**正在跑** → `parent.steer()`。
- 宿主的 `acp` / `headless` 收尾前也各自 `waitForChildren()`
  （`packages/acp/acp/src/session.ts:526`、`packages/bundle/headless/src/index.ts:384`）。
- **没有任何能跑的命令能观察到子代理进度。** 所以 `sleep` 必然空转：它拿到信息的唯一可能是
  子代理恰好在 sleep 期间结束，而那种情况下通知本来也会到。

结论：**结束 turn 等通知是契约内行为**，不是取巧，也不丢结果。

---

## 4. 实现：`tools/post-execute` 追加指引

### 4.1 为什么是这个注入点

dsh 的 `tools/post-execute` 是 post-dispatch waterfall，`PostToolDecision` 的 `accept`
可以替换 `content`（`packages/core/tools/src/index.ts:619`）：

```ts
export type PostToolDecision =
  | { kind: 'accept'; content?: ContentBlock[]; value?: never; additionalContexts?: UserMessage[] }
  | { kind: 'accept'; value: JsonValue; content?: never; additionalContexts?: UserMessage[] }
  | { kind: 'block'; feedback: ContentBlock[]; additionalContexts?: UserMessage[] }
```

被替换的 `content` 就是模型下一步读到的东西，所以指引落在**它管的那个 turn 里**。
`packages/experimental/hooks-claude-code/src/index.ts` 已在生产使用同一机制。

**不用 `tools/pre-execute` + `deny`**：那需要判断"这条 shell 是不是纯等待"（`sleep 25`、
`while ...; do :; done`、`timeout 30 true` 要认，`sleep 1 && pytest` 不该拦），属于语义猜测。
而委派调用的形状毫无歧义。

### 4.2 代码骨架

```js
// src/subagent-return-guidance.js
export const DELEGATION_TOOLS = new Set([
  'subagent', 'subagent_fork', 'subagent_explore', 'subagent_general',
])

export const Config = z.object({ enabled: z.boolean().default(true) })

export function activationIdOf(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (value.kind !== 'activation') return undefined
  return typeof value.subagentId === 'string' && value.subagentId.length > 0
    ? value.subagentId : undefined
}

export function guidanceText(childId) {
  return "The child runs independently of this turn. Work on something that does not depend on it, "
    + 'or end the turn now: state in one line what you started and that you will report its result '
    + 'when it arrives, then stop. Do not run `sleep`, do not poll `list_agents`, and do not wait '
    + `for ${childId} in any command — none of them can observe a child, and a wait only delays the `
    + "same answer. Ending the turn loses nothing: the runtime delivers the child's closing message "
    + 'to you as a new user message that reopens your turn, whether you had stopped or were idle.'
}

export function withGuidance(content, childId) {
  return [...content, { type: 'text', text: `\n${guidanceText(childId)}` }]
}

export function apply(ctx, config) {
  if (!config.enabled) return
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    if (downstream.kind !== 'accept') return downstream     // 别人 block 了，别碰
    if (result.isError) return downstream                  // 失败的委派不追加
    if (!DELEGATION_TOOLS.has(exec.name)) return downstream // 非委派工具
    const childId = activationIdOf(result.value)
    if (childId === undefined) return downstream           // 不是 activation
    if (Object.hasOwn(downstream, 'value')) return downstream // 见下
    const content = withGuidance(downstream.content ?? result.content, childId)
    return { ...downstream, content }
  })
}
```

### 4.3 三个必须记住的坑

1. **`accept` 不能同时带 `value` 和 `content`。**
   `postExecute` 会 `throw new TypeError('... cannot replace both value and content')`。
   所以下游若替换了 `value`，本监听器必须原样放行（`Object.hasOwn(downstream, 'value')`）。

2. **必须 `await next()` 之后再做判断。**
   这是 waterfall：先让下游决定，再决定自己要不要加。下游 `block` 时要完全放行，
   否则会把别人产生的纠正反馈吞掉。

3. **保留 `value`，只换 `content`。**
   结构化 activation 结果要留给投影和 UI 卡片；改的只是模型可见文本。

### 4.4 接进 preset

`scripts/layers.mjs` 的 `topRows()` 加一行（indent-10）：

```yaml
          - id: zcode-subagent-return-guidance
            name: 'dsh-zcode-mode/subagent-return-guidance'
```

`package.json` 的 `exports` 加 `"./subagent-return-guidance": "./src/subagent-return-guidance.js"`，
`src/index.js` 加 `export * as subagentReturnGuidance from './subagent-return-guidance.js'`。
然后 `npm run preset` 重新生成 `cordis.patch.yml`（生成物，不要手编）。

---

## 5. 验证

### 5.1 纯函数门（`scripts/unit-guidance.mjs`，13 项）

除正向用例，**必须有四条负控**——它们才是这个监听器安全性的证明：

| 负控 | 断言 |
|---|---|
| 非委派工具 | `bash` 的结果完全不变 |
| 失败结果 | `isError: true` 不追加 |
| 下游 block | 原样返回别人的 `feedback` |
| 下游替换 value | 不追加 content（否则 `postExecute` 会抛） |

### 5.2 真启动 + 真会话

离线门只能证明决策。行为改变必须**在 web 端跑真实会话**：

1. `dsh --profile web --no-open --port 3099` 起服务器，取打印的 token。
2. 浏览器打开，在目标工作区建新会话，确认模式是目标预设（如「ZCode 模式」）。
3. 发委派任务，等 turn 结束。
4. **从落盘会话解压事件流**核对，而不是看 UI：

```js
// session.v4.jsonl.zstd 是多帧 zstd，逐帧解
import zlib from 'node:zlib'
// ... 逐帧 zstdDecompressSync 后用 \n 切行 JSON.parse
```

5. 断言三件事：
   - `system/message` 里**确实**有新措辞（否则你测的是旧提示词）；
   - `tool/result` 里 `guidance=true`；
   - `tool/call` 序列**没有** `sleep` / `list_agents`，且 turn 1 在委派后立即 `turn/end`。

### 5.3 实测结果

同一模型、同一任务，改后连续三轮（含 `subagent_explore`）：

| 轮 | 工具 | Turn 1 | Turn 2 |
|---|---|---|---|
| 1 | `subagent_general` | 委派 → 立即结束 | 通知唤醒，报告 `GUIDED-ONE` |
| 2 | `subagent_general` | 委派 → 立即结束 | 报告 `GUIDED-TWO` |
| 3 | `subagent_explore` | 委派 → 立即结束 | 报告 `GUIDED-THREE` |

零 `sleep`、零 `list_agents`。改前六轮全部 `sleep`。

---

## 6. 移植到 dsh-omo-mode

omo 的现状与 zcode **改前**完全一样：persona 里已经有一句"不要等"，但没有任何工具结果层
的指令。

### 6.1 omo 已有的那句话

`text/persona.md:52`：

> Fire independent delegations in the same response. Then keep working on something else instead
> of waiting — you are notified when a background child settles, and its result arrives without
> you polling for it.

这句话是对的，但按第 2.3 节的实测，它单独存在**不足以**改变行为：位置太远，且没有点名具体
命令。**保留它**（它解释机制），另外加工具结果层。

### 6.2 要改的四处

| # | 文件 | 改动 |
|---|---|---|
| 1 | `src/subagent-return-guidance.js` | 新增，内容见 §4.2 |
| 2 | `src/index.js` | 加 `export * as subagentReturnGuidance from './subagent-return-guidance.js'` |
| 3 | `package.json` | `exports` 加 `"./subagent-return-guidance"` |
| 4 | `scripts/layers.mjs` | `topRows()` 加 `omo-subagent-return-guidance` 行 |

改完 `npm run preset` 重新生成 `cordis.patch.yml`。

### 6.3 omo 的白名单必须换成它自己的四个名字

omo 挂的是 `subagent_explore` / `subagent_librarian` / `subagent_oracle` / `subagent_momus`
（见 `scripts/layers.mjs` 的 `SUBAGENT_PERSONAS`）。`DELEGATION_TOOLS` 必须相应写成：

```js
export const DELEGATION_TOOLS = new Set([
  'subagent', 'subagent_fork',                       //  shipped 通用行
  'subagent_explore', 'subagent_librarian', 'subagent_oracle', 'subagent_momus',
])
```

**漏写一个名字，那个专家的委派就不会得到指引**——而且不会有任何报错，只是行为静默回到
`sleep`。这条要在 `unit-guidance.mjs` 里逐个断言（对比 zcode 的 `all four tools named` 用例）。

### 6.4 omo 的 use 场景更依赖这个修复

omo 的 persona 主张 **"Default bias: delegate"**（`text/persona.md:34`），且要求
"Fire two or three in parallel"。委派越频繁，`sleep` 轮询的代价越大——每轮都要空转几十秒，
而 omo 的编排本来就是为了并行。所以这个修复对 omo 的价值高于对 zcode。

### 6.5 建议同步的 persona 补充

即使有了工具结果层，建议在 `# Delegation` 段把"别等"写成**可执行禁令 + 机制解释**，
因为子代理自身也继承这段 persona（`send_message` 回传时它需要知道父代理不会轮询它）：

```
Fire independent delegations in the same response, then work on something that does not depend
on them. Once a child is running, do not wait for it with a command: no `sleep`, no `timeout`,
no repeated `list_agents`. Nothing you can run observes a child's progress, and the wait only
delays the same answer. A child outlives the turn that started it — when it settles, the runtime
delivers its closing message as a new user message that reopens your turn. A turn that stops on
a pending child is complete, not unfinished.
```

注意 omo 的 persona 是 Sisyphus 口吻、偏短句，插入时保持它的语气，不要照抄 zcode 的长段。

### 6.6 移植后的验证清单

1. `npm run doctor` —— 需要新增三条断言（参考 zcode）：插件行已挂载、指引文本含
   `sleep` / `list_agents` / notice、`DELEGATION_TOOLS` 覆盖本 bundle 挂的每一个专家。
2. `npm run unit:guidance` —— 其中 `DELEGATION_TOOLS` 用例必须逐个覆盖 omo 的四个名字。
3. web 端真会话：核对事件流里 turn 1 在委派后立即 `turn/end`。
4. 确认 `subagent_settled` 之后 turn 2 能正常报告结果（回归：指引没破坏回传）。

### 6.7 omo 的实测结果（已完成）

跑法与 §5.2 相同：一次性 `DSH_HOME`，只装 `@deepseek-ai/dsh-base` + `dsh-web-app` +
`dsh-omo-mode`，`agent-preset-registry.config.default: omo`，`deepseek-v4.1-flash` / Max，
web 端 `--no-open --port 3102`。核对的是落盘 `session.v4.jsonl.zstd` 的 `tool/call` 序列，
不是 UI。

```
T1 start → call subagent                              → T1 end completed
T2 start → (Background subagent … finished notice) → report → T2 end completed
T3 start → call subagent_explore                      → T3 end completed
T4 start → call glob / read            → (notice) → report → T4 end completed
```

两次委派都在**同一个 step** 里结束 turn，没有 `sleep`，没有 `list_agents`。T4 的 `glob` /
`read` 是模型主动做「无关工作」——正是指引给的第一条合法选项，然后通知到达、同一 turn 内
报告结果。

覆盖范围说明：真会话只触发了 `subagent`（通用 spawn 行）与 `subagent_explore`。
`subagent_librarian` / `subagent_oracle` / `subagent_momus` 未被真会话触发，它们进白名单
这一步由 `unit-guidance.mjs` 逐个断言守住（"the four OMO specialists each get their own
entry" 等）。**这是本修复唯一未做端到端验证的部分**：四个名字走的是同一条
`post-execute` 路径、同一个 `activationIdOf` 分支，差异只在字符串匹配，所以纯函数门的
证明力足够；但若将来某个专家换了 `provider` 或返回值形状，必须补一次真会话。

同一轮里也顺带暴露了一个与本次改动无关的环境问题：一次性 home 里的 `bash` 工具在
Windows 沙箱 ACL 临时授权阶段就失败（`sandbox-local windows-acl temp grant
materialization failed`），任何命令都复现，与 `sleep`/`MARK` 无关。它只影响那个临时
home，不影响结论——父代理结束 turn 和通知唤醒的行为在 turn 1 / turn 2 边界上完全可见。

---

## 7. 不要做的事

- **不要用 `sleep` 的文本匹配去 deny。** 判定命令语义超出确定性检查的边界。
- **不要修改 dsh 源码。** 这是 bundle 层的修复：`tool-subagent` 的 `render` 属于上游，
  改它会影响所有预设；`tools/post-execute` 是官方扩展点。
- **不要只改 persona 就宣布修好。** 六轮实测第六版仍失败。必须跑真会话核对事件流。
- **不要相信 UI。** UI 的"已完成，用时 46 秒"看不出中间有几次 `sleep`；
  只有 `tool/call` 序列能证明。
- **不要在失败结果上追加指引。** 委派被拒绝时模型需要的是错误信息，不是"你可以结束 turn"。

---

## 8. 一句话总结

> 模型的下一步动作由**上一个工具结果的文本**决定，不由几千字符外的系统提示词决定。
> 让它在委派后停下，就把"停下"写进委派结果里。
