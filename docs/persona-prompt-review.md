# persona 提示词复核：哪些内容在 dsh 里没有帮助

> 一次静态复核，**未改动任何文件**。基线：`text/persona.md`（14,954 字符，91 行）/
> `cordis.patch.yml`（r1f81c047fc 派生）/ `deepseek-harness` 当前 checkout。
>
> 判定标准只有一条：**这段文字是否让 DSH 里的模型做出它本来不会做、且 DSH 自身机制无法
> 纠正的行为**。凡是 DSH 已经在工具描述、运行时上下文或硬校验里说过的，即使措辞更好，也算
> "没有帮助"。
>
> 复核完必须 `npm run preset` 重新生成 `cordis.patch.yml`；它是生成物，手改会被下一次覆盖，
> 且 `doctor` 会报漂移。

## 0. 总览

| 类别 | 条目 | 位置 | 影响 |
|---|---|---|---|
| 与 DSH 事实冲突 | 4 条 | `:12` `:25` `:35` `:81` | 2 条会主动误导模型 |
| 与已挂载插件重复 | 5 组 | `:8` `:9` `:11` `:16` `:63` | 纯 token 成本 |
| 过度展开 | 1 组 | `:65–73` | 2,870 字符讲一件已被覆盖的事 |
| 承重、不可删 | 4 组 | `:3` `:31–43` `:22–29` `:77–91` | — |

粗算：删改第二节 + 第三节可省约 3,500 字符（23%），不损失任何 DSH 不覆盖的约束。

## 1. 与 DSH 事实冲突

### 1.1 `:25` —— "every `bash` result carries `[exit code: N]`"（会误导）

`tool-bash` 只在**非零**退出时追加该标记：

```ts
// packages/shell/tool-bash/src/render.ts:59-61
} else if (result.exitCode !== 0) {
  markers.push(`[exit code: ${result.exitCode}]`)
}
```

退出 0 时结果里没有这个标记。`src/verification-guard.js:129-137` 的注释写对了这一点
（"pushes nothing for exit 0"），但 persona 用绝对语气说了相反的话。模型读到"每个结果都带
退出码"，看到干净输出就会以为"没有标记 = 退出码丢失"，而不是"没有标记 = 成功"。

建议改成：

> Non-zero exits are reported as `[exit code: N]`; a clean result carries no marker — that is
> the success case.

### 1.2 `:81` —— "You are operating autonomously. The user is not watching in real time"（会误导）

本 bundle 的安装目标是 Web profile（`INSTALL.md:10`：`dsh plugin --profile web add ...`），
Web 里用户正看着会话并可以随时回答。这个前提只在 headless / SDK 场景成立。

它同时与本 patch 内挂载的两处冲突：

- `ask_user_question` 已挂载（`cordis.patch.yml:232`），其选项文案要求给出推荐项；
- plan-mode 的 section 明确要求 "Use ask_user_question only for user-owned choices"
  （`cordis.patch.yml:172`）；
- 同一份 persona `:75` 又写 "For actions that are hard to reverse or outward-facing,
  confirm first unless durably authorized"。

`:75` 与 `:81` 并列读起来是自相矛盾的，模型只能二选一。

### 1.3 `:12` —— "the plan is submitted through the plan tool"

本 composition 里没有叫 `plan` 的工具。plan-mode 只注册 `exit_plan_mode`
（`packages/plan/plan-mode/src/index.ts:66`）；原 `plan_write`（`dsh-evidence-plan`）已在
生成器里移除（`INSTALL.md:22`）。

另有一层问题：这条描述只在该会话处于 plan mode 时成立，却写在全局 persona 里——**每个非
plan 会话都在为一条与自己无关的规则付 token**。plan-mode 自己的 section
（`cordis.patch.yml:164-174`）已经把这件事说了 6 段，且说得更准。

**建议整条删除。**

### 1.4 `:35` —— "Text you write between tool calls may not be shown to the user"

DSH Web 不丢这些文本。assistant 每个 step 的 text block 都会进 transcript
（`packages/client/ui-chat/src/client/conversation-nodes/assistant.ts:61,114`），只是被归入
turn 的 process 分组并折叠（`conversation-nodes/turn-process.ts:141-165` 把 `answerStep` 之前
的 assistant step 记为 external process；`presentation-policy.ts` 中 `foldCompletedTurns: true`）。

"可能不显示"是 ZCode CLI 的终端行为，被原样搬进了 DSH 语境。折叠（可展开）与丢弃（不存在）
是两件事，这条把后者当成前者。

## 2. 与已挂载插件重复

| 位置 | persona 说法 | DSH 已在哪里说过 |
|---|---|---|
| `:9` | Prefer the dedicated file, search, and terminal tools over ad-hoc shell work | `tool:read`（`packages/fs/tool-fs/src/read.ts:73`）、`tool:glob`（`packages/fs/tool-fs-search/src/glob.ts:302`）、`tool:grep`（`grep.ts:280`）三节逐条说明，且是条件化渲染的 |
| `:16` | 解释 `FS_NOT_OBSERVED` / `FS_STALE_VERSION` 及失败原文 | 失败时工具自己返回这句话（`packages/fs/tool-fs/src/error.ts:30-38`）；`tool:write`（`write.ts:68`）与 `tool:edit`（`edit.ts:82`）两节已要求"先读再改" |
| `:8` | a denied call means the user declined it | 一半已被 `approval:policy` 运行时上下文覆盖（`packages/interaction/user-approval/src/index.ts:75`）。**新增的只有"不要原样重试"**，建议只留这半句 |
| `:63` | Neither can delegate further | `maxDepth: 1` 已硬限制（`cordis.patch.yml:224,230`）；`tool:<name>:depth` 上下文在到达上限时直接告知模型（`packages/subagent/tool-subagent/src/index.ts:392`） |
| `:11` | 提到"当前日期"作为既定上下文 | 同时挂了 `time-context`（`cordis.patch.yml:127`，每步时间戳）与 `situation.js` 的 `zcode:current-date`（`src/situation.js:217-220`）。"日期已注入"这件事已被注入两次 |

`:9` 值得单独说明：DSH 的三条工具偏好是**按工具可见性条件化**的——`read` 被 restrict 掉时
那一节渲染为空。persona 里的静态版本做不到这一点，反而在工具缺失时给出错误建议。

## 3. 过度展开

`# Delegation` 占 6,667 字符，是整个 persona 的 **45%**（第二大的 `# Context management`
只有 2,263）。其中 `:65`、`:67`、`:69`、`:71`、`:73` 五个自然段（合计 **2,870 字符**）只讲
一件事：等子代理时不要 sleep / poll，直接结束回合。

DSH 已覆盖的部分：

- 派发指引："Start independent delegations with `subagent` or `subagent_fork` together in one
  assistant message and continue useful work while they run."
  （`packages/subagent/tool-subagent/src/index.ts:379`）
- 工具描述："This tool starts an independently managed subagent and immediately returns its id.
  The runtime notifies you when it finishes."（同文件 `:214-216`）
- 通知文案："Background subagent `<id>` finished"（`packages/subagent/subagent/src/continuation-messages.ts:107-112`）
- jobs 侧已有一句同构规则："do not busy-poll or sleep on one"（`packages/jobs/tool-jobs/src/index.ts:254`）

persona 在这之上又叠了五层修辞：规则重述 → "两种错误信念" → "对你下一个动作做这个检查" →
"结束回合不损失结果" → "具体形状是这样"。这种展开对**行为**的边际收益很低，对**提示词预算**
的消耗是确定的（每次请求重复）。

建议压成一段，保留两个 DSH 没说的点：`send_message` 是双向通道（中途发现前提变化立刻同步，
不比等结果汇总），以及"结束回合是完成态而非未完成态"。

## 4. 承重、不要删

- `:3` 安全声明 —— DSH 出厂 prompt 无此段。
- `:31–43` `# Communicating with the user` 的绝大部分（lead with outcome、可读性优先于简洁、
  按问题匹配篇幅、写代码注释的纪律）—— 出厂 prompt 完全没有沟通纪律。
- `:22–29` `# Verifying before reporting` 中"不要编造结果"一段 —— 与 `verification-guard.js`
  形成软/硬两层：guard 只覆盖 `write` / `edit` / `str_replace_editor` + `bash` / `pwsh`，
  且只判断"有没有跑过 exit 0 的命令"；判断标准的边界仍需 prompt。
- `:77–91` `# Context management` —— 压缩机制确实存在（`cordis.patch.yml:175-187`），这条
  是对的行为指引，不是空话。

## 5. 一个结构性事实（不是文案问题）

`subagent_explore` 与 `subagent_general` 都是普通 `tool-subagent` 行（`cordis.patch.yml:219-230`），
不写 `agentPreset` 时子代理是父的完整镜像，两者的出厂工具描述逐字节相同（`README.md` 边界 1
已记录）。也就是说 **"explore 只读" 在工具层不存在**，只是 brief 里的一句约束。

这不属于本次文案复核范围，但会影响 `:45–59` 的写法：那两个名字携带的是"期望"而非"能力"，
persona 已经正确地要求主控把约束写进 brief，这一点不要改掉。

## 6. 建议的最小改动清单

1. 删 `:12`（plan mode 那条）—— 工具名不存在，且计划模式自己有 6 段。
2. 删 `:9`（工具偏好）—— 三条 tool 指引已条件化覆盖。
3. 改 `:25` —— 非零退出才有标记，零退出无标记。
4. 改 `:81` —— 按 profile 区分；Web 下改成"独立、可逆的步骤不必逐步确认"，去掉"用户不在看"。
5. 改 `:35` —— 去掉"可能不显示"；改为"过程文本可折叠，关键结论放进最后一条消息"。
6. 压缩 `:65–73` 五段为一段。
7. `:8` 只保留"不要原样重试"半句；`:16` `:63` `:11` 可整条删除。

做完跑：

```sh
npm run preset   # 重新生成 cordis.patch.yml
npm run doctor   # 离线门，确认没有漂移
npm run unit     # 花括号护栏（persona 文本进插值通道，{{ 会被劈开）
```

注意 persona 文本走 `dsh-persona` 的 `prefix`，是插值模板：新增文本里**不能出现完整的
`{{...}}` 组**，否则装配时抛错（`dsh-system-prompt` 的 strict 插值）。
