# erix_run — 异步执行（issue #234）

> English version: [ASYNC.md](ASYNC.md).

## 异步执行：派工即返回句柄（issue #234）

`async: true` 把「一次完整多轮 run」从「堵住主会话的工具调用」变成「派工 + 句柄 + 完成通知」。
六条机制**参考** `pi-subagents` 的 UX / 策略，实现由本扩展自己写（本扩展**不 import** 它，所以「逐行照搬」在本仓无法自证；
逐条带上游行号的对照见 `docs/research/2026-10-13-pi-subagents-async-attribution.md`）。唯一一处**实质分歧**是进程模型（见下面「6. 限制」）。

> **自 issue #1144 起这就是缺省行为**：不传 `async` 就是异步派工。要旧的阻塞语义就显式传 `async: false`，它的结果形状逐字不变。

### 1. 立即返回句柄

```jsonc
// erix_run({task, cwd, sessionDir, async:true}) 的返回（实测 5ms 就回来了，见下面时间戳）
{ "runId": "erix-run-2026-10-11T04-31-06.030Z-636c52", "status": "running",
  "cwd": "/tmp/234-e2e-work", "model": null, "modelRequested": null, "maxRounds": 8, "timeoutMs": 120000,
  "sessionDir": "/tmp/234-e2e",
  "statusPath": "/tmp/234-e2e/outputs/<runId>/status.json", "quiet": false }
```

可机读数据在 `AgentToolResult.details`（照 `pi-subagents` 的 `result.details.progress` 口径——上游 `pi-subagents:extension/index.js:137-141`
就是读 `result.details?.progress?.some(e => e.status === "running")` 判「还在跑」的），
**且 `details` 必须是可 JSON 序列化的纯数据**——宿主（pi）会把它序列化进会话记录 / 转发给订阅者，
一旦里面混了活对象，序列化一抛就白烧一轮 auto-retry（见「返回结构」节里的
「`details` 必须可 JSON 序列化（issue #237）」）。
`outputSchema` / `structuredContent` **仍只描述同步终局面**——异步面塑进同一个 schema 就得把
同步终局的那 15 个字段（#277 起含 `verification` 与错误路径的 `error`）全改 optional，把「同步终局一定有四件套」这条承诺改软，不值得。
而「异步视图的字段 ⊆ `outputSchema` 声明的字段」这条包含关系本身由 `test/examples/erix-run-pi-load.test.js`
的锚点守（它回读 `SYNC_RESULT_FIELDS` 那个派生值，不是第三份手抄清单）：上游加一个同步字段而 schema 不补，当场红。
**`model` 与 `modelRequested` 答的是两个问题（issue #1295）**：`model` = **本次 run 真用的模型**——
终局后 = `diagnostics.model`；终局前解析值就是未知 ⇒ `null`（不编一个名字；旧形状把请求的
覆盖值塞在这一格，导致没传覆盖值时「真用了什么」在三处异步面永远读不到）。
`modelRequested` = 派工参数里的覆盖值（没传就是 `null`），派工即返回的句柄上当场可见，终局后仍在场。

### 2. job 注册表与 `status.json`

内存 Map（状态机 `queued` / `running` / `completed` / `failed` / `aborted`）**并落盘**：
`<sessionDir>/outputs/<safeRunId>/status.json`（**tmp + rename 原子写**：先写同目录的
`status.json.tmp-<pid>-<时间>`，再 `rename` 到最终名，读者永远看不到半截文件）。选这个落点的理由：
它就在 #207 的 `judge.log` **旁边同一棵树**，不新造布局；而工单给的另一个候选
`<sessionDir>/<runId>.status.json` **已被引擎占用**（实测内容 `{"runId":…, "status":"succeeded", "ts":…}`，
106 B，真机 `ls -R` 可直接看到），放那里就是两个写者撞一个文件。

**写中途失败的三条保证（#237 R4）**：① **旧文件内容不被破坏**（`rename` 没成功就没人动过
`status.json`，读者要么看到旧的完整内容、要么看到新的完整内容）；② **不留 `.tmp-` 残留**
（半截临时文件在 `catch` 里 `unlink`）；③ **不抛**——错误以 `{path, error}` 回报，放进
`job.statusWriteError` → 经 `jobView` 进查询视图与 `details`，模型文本面也多一行
`[status.json 写入失败] …`。所以「写不进去」不会把派工/查询面带崩，但也不会被谎报成落盘成功。
这层原本**零测试覆盖**（把它退化成直接写同名文件，全量测试零红），现在拿
`writeStatusFile(input, deps)` 的注入缝（照 `deps.createStore` 风格；`deps` 可换 `mkdirSync` /
`writeFileSync` / `renameSync` / `unlinkSync`，`createAsyncRuntime({deps})` 一路透传）钉在
`test/examples/erix-run-async.test.js` 的 #237 R4 四条上。

内容包含**终局四件套**（`termination.reason` / `truncated` / `rounds` / `usage`）+ `artifacts`
（**沿用 core 的 `resolveArtifacts` 口径**，宁给 `null` 不猜路径，不另写一份）+ 运行时事实
（`cwd` / `sessionDir` / `timeout` / `aborted` / `progressTail`）+ **投递事实**
（`ownerSessionId` / `delivery` / `notifyTargetSessionId` / `notifyError` / `deduped`，见下面
「按会话隔离投递句柄 + 投递可观测性」）。内层还没给出终局时
`termination` 是 `null`——本层不替引擎发明一个 `reason`。没传 `sessionDir` 的异步 run 只有内存表（查不到跨 `/reload`）。

#### 终局视图的字段覆盖：`syncOnlyFields` 是空集（issue #276）

**主张**：`jobView`（= `action:"status"` = `action:"result"` = `status.json` 的内容，四处共用一个函数）
携带**同步返回的每一个字段**，再加 job 自己的运行时事实。所以下面那份「同步终局载荷」的字段清单
在异步面**逐字成立**（包括 `diagnostics` 整块与 `termination.errorCode`）；
**`syncOnlyFields`（只在同步面有、异步面没的字段）= `[]`，一个也没有。**

这不是「这次记得把 `diagnostics` 加上」，而是结构上不依靠「记得」：

| 层 | 在哪 | 它保证什么 |
|---|---|---|
| 字段表 `SYNC_RESULT_FIELDS` | `erix-run-jobs.js`，**装载期从 core 的 `buildSuccessPayload`/`buildErrorPayload` 现场探出来** | 上游新加一个同步字段 → 这张表当场变长，异步视图跟着投（字段表不是手抄清单） |
| 口径表 `TERMINAL_FIELD_SHAPES` | 同上，只定「这个字段怎么投 / 未终局时的零值形状」 | 口径没登记也不丢数据（未登记字段原样透传，缺位给 `null`），但 `UNPROJECTED_SYNC_FIELDS` 会变非空 |
| 看守 | `test/examples/erix-run-async.test.js` 的 #276 五条 | 字段表 == core 构造器的键集；`UNPROJECTED_SYNC_FIELDS` 恒空；同步结果里出现的每个键在 `result`/`status`/`status.json` **三处**都出现（含一个本层不认识的假字段）；未终局时字段也恒在场 |

为什么修这个而不是只补一个字段：`jobView` 以前是**手抄**投影，而 `runJob` 的返回才是真值源，
同一条病因已经静默过两次——A3（`d14f0f7`：`status.json` 缺 `runId`/`sessionDir`）与 #276
（缺 `diagnostics`，连带 #266 的 `notesLifecycle`；而 `erix-run.ts` 的返回形状与「`ok:false` 先读
`termination.errorCode` / `diagnostics`」那条指导都在向模型承诺它存在）。`status.json` 是
`/reload`、pi 重启后**唯一残留**，所以它丢的字段等于永久丢。

**刻意只给子集的两个视图（它们不是终局面，与 `syncOnlyFields` 无关）**：

| 视图 | 字段 | 为什么刻意少 |
|---|---|---|
| `handleOf`（`async:true` 派工即返回的句柄，**刻意子集**） | 10 个：`runId`/`status`/`cwd`/`model`/`modelRequested`/`maxRounds`/`timeoutMs`/`sessionDir`/`statusPath`/`quiet` | 派工时**还没有终局**，四件套还不存在；句柄的目的是拿住 `runId` 去查，不是给结果。#1295 **有意识地改了它的语义**：`model` 改报解析后的真模型（终局前未知 ⇒ `null`），覆盖值搬进新增的 `modelRequested` |
| `action:"list"` 的摘要行 | 12 个（`runId`/`status`/`cwd`/`model`/`rounds`/`termination`/`ok`/`createdAt`/`finishedAt`/`elapsedMs`/`sessionDir`/`statusPath`） | 一张表列完所有 run，`diagnostics`/`finalText` 会把上下文撑爆；细节走 `status`/`result`。#1295 起它的 `model` 自动跟着视图的解析值走（不新增 `modelRequested` 键，子集保持小） |

两者的键集合都有测试钉死（`#234 R1` / `#234 R2` / `#237 R2` / `#276 R2⑤`），改它们必须是有意识的决定。

#### 同一份 status 里的两套口径：`roundsScope` / `usageScope` / `elapsedMsScope`（issue #1342）

**缺陷**：同一份 `status.json` 把两套口径混在一起而不标注。`rounds` 是 resume manager 从账本恢复的
**身份轮号**（跨 resume 单调递增，`src/loop/resume-manager.js:928-933`）；而 `usage` 每次
`runToolLoop` 都从 `0` 起（引擎循环状态 `usage: { input_tokens: 0, output_tokens: 0 }`），`elapsedMs` 也只跨
**本次宿主调用**（派工起表、结算停表）。实测样本 `~/.erix/sessions/261231-09-1347-7/`（续跑 5 段）：
status 记 `rounds=369` / `usage.input_tokens=1,273,833` / `elapsedMs=229072`，而账本逐轮累加是
41,354,071 input tokens（**低估 32 倍**），首轮→末轮跨度 10,709 s。同批 9 个会话里 5 个续跑过，
不是边角情形。

**修法是 additive 的口径标注**（issue 「建议 3」）：同步载荷带 `roundsScope: "identity"` 与
`usageScope: "lastInvocation"`，`jobView` 在 `elapsedMs` 旁带 `elapsedMsScope: "lastInvocation"` ⇒
三处异步面（`result` / `status` / `status.json`）都有。数值原样透传。两个载荷键在 `outputSchema` 里是
**Optional**（抛错路径 `buildErrorPayload` 不给它们；写成必填就是把错误路径报成 schema 违反——与 #277
对 `verification` / `error` 的同一条例），并在 `TERMINAL_FIELD_SHAPES` 登记了投影口径，所以
`UNPROJECTED_SYNC_FIELDS` 仍恒为空（#276 R2②），且 job 未终局时说明键也恒在场（口径是恒定事实，
不是测量值）。

**无事实不造键**：本层**不**发明 `runRounds`（「本段轮数」住在逐轮事件 `round_end.budget.runRounds`），
也不发明「整个 `sessionDir` 总成本」（这里没人去累加账本）。说明键的存在，就是让读的人自己去做那个累加。
钉在 `examples/pi-extension/erix-run-status-scope-270102.test.mjs`（4 格离线，含「凭空造无来源的键就红」
的反向守卫）与 `test/examples/erix-run-pi-load.test.js` 的 #1342 断言（schema 镜像清单 15 → 17 键）。

### 3. `action` 面：为什么是同一个工具加参数

| `action` | 需要 `runId` | 返回 |
|---|---|---|
| `status` | ✅ | 当前状态 + **同步终局结果的每个字段**（#276：与 `result` 同一个 `jobView`，含四件套 / `artifacts` / `finalText` / `diagnostics`）+ 进度尾巴 |
| `result` | ✅ | 同上（四件套 + `artifacts` + `diagnostics` + `progressTail`）**再加终稿正文 `view.finalText`**，且文本面直接附上正文（显示层截到 4000 字；终稿为空时文本里明说「终稿为空」，别让宿主以为只是没刷屏）；查一个已失败的 run 仍算「数据」，但报 `isError` 让模型看得见。⚠ **#261 之前这一支取不到终稿**：`jobView`（= `status.json` 的内容）从不填 `finalText`，而 `erix-run-format.js` 里那一支的条件是 `typeof view?.finalText === "string"` —— 字段根本不存在，条件永不成立（死分支），于是完成通知把宿主引导到 `result`、`result` 却给不出正文（没传 `sessionDir` 时连 `artifacts` 两项都是 `null`）。⚠ **#276 之前这一支也没有 `diagnostics`**（手抄投影拄漏，连带 #266 的 `notesLifecycle`），而工具描述一直告诉模型「`ok:false` 先读 `termination.errorCode` / `diagnostics`」 |
| `list` | | 本进程已知 run 的摘要表 + 活跃数 |
| `cancel` | ✅ | 把 `signal` 打进内层 `runToolLoop`，终局 `aborted`（已结束的 run 报「无需取消」，不假装成功） |

选「同一个工具 + `action`」而不是另注册 `erix_run_status`：**只多一套 schema / 一段 promptGuidelines /
一次 `outputSchema` 声明**就要把同一个注册表的读面拆到第二个工具名上，模型要记两个名字，而本仓
只有一个 job 注册表可查；代价是 `task`/`cwd` 在 schema 层不能再硬 required（必填性移到运行时）。
`action:"status"` 在内存表 miss 时会按已知 `sessionDir` 清单**回落读盘**——所以扩展 `/reload` 之后
仍能查到旧 run 的最后一个已知状态（但旧 run 本身已经被 `/reload` 杀掉了，见下面限制）。

### 4. 完成通知与唤醒（双分支 + pending + 策略 + 去重）

- **只在 `ctx.isIdle()` 时**才走「消息只追加（`triggerTurn:false`）+ `pi.sendUserMessage("erix_run updates above.", {deliverAs:"steer"})` 起一轮」；
  父会话忙时退化成「`pi.sendMessage(msg, {triggerTurn:true})` 原样透传、**不排 steer**」（硬触发会打断它）。
- **`WAKE_PENDING_MS = 10_000` pending 窗口**：被处理掉或失败的唤醒 prompt **不会发 `agent_start`**，
  超窗只能算「那一轮丢了」；窗口内不重复排 steer，`agent_start` 里清位。
- reservation 存 `Symbol.for("erix-run.parent-wake-reservations.v1")` 挂 globalThis 的 **WeakMap（按 `sessionManager` 键）**
  → 扩展 `/reload` 后不丢；`bindSession(ctx)` 在 **`session_start`** 里做（不在 factory）。
- **唤醒策略**：`!(quiet && completed)`——quiet 的成功完成只落状态不吵父会话（否则一批切片会把主会话打断成筛子），
  失败 / 中止仍然唤醒。
- **投递去重**：TTL（10 分钟）+ 容量上限（4096）的注册表，防同一 run 被投递多次（看门狗与内层返回
  两个触发源、`/reload` 后旧实例闭包、宿主重试）；两个常量与 `pi-subagents` 逐字同值。

#### 补偿回路：`isPending()` 真的被生产路径消费（issue #659 第 2 格）

`erix-run-parent-wake.js` 的 `isPending()`（reservation 还在 = 「steer 排了、但还没换来一轮」）
以前**只有测试在调**：定义了判据、丢了消费方。后果就是上游注释自己写的那条风险——被处理掉或失败的
唤醒 prompt **不会发 `agent_start`**，于是 reservation 只能等 `WAKE_PENDING_MS` 超时，那一轮静默丢掉。

现在 `isPending()` 有两个生产消费者，外加 `agent_start` 那一侧的清位，全在 `erix-run.ts` 的生命周期接线里：

| 事件 | 调什么 | 干什么 |
|---|---|---|
| `agent_start` | `agentStarted()` | 唤醒换来一轮了 ⇒ 清位（`sentAt` 与补偿额度一起清） |
| `agent_end` | `rearmIfUnstarted()` | 这一轮跑完但 `isPending()` 仍为 true ⇒ **补排一次 steer** |
| `session_start` | `rearmIfUnstarted()` | `/reload` 窗口里保留的 pending ⇒ 由新实例补排一次（用新 `pi`） |

**有界**：同一个 reservation 只补一次（`rearmed`），新排一条 steer 或 `agent_start` 都会重置它——
否则每个 `agent_end` 都会再排一条，父会话变成永动机。

对照上游（`pi-subagents:` 前缀 = 那个仓的路径，不是本仓）：`pi-subagents:src/extension/index.js` 的
`isActive:` 回调真的在调 `parentWake.isPending()`，`pi-subagents:src/runs/background/notify.js` 另有
`unstartedWakes` / `hasPendingDelivery()`。本仓是同一件事的两面（观察侧补偿），不是新设计。

#### 投失败后的有界重试（issue #659 第 1 格）

`notifySettled` 的三个调用点全在 settle 路径上（内层返回 / 看门狗到点 / `action:"cancel"`）⇒
`claim.settle(false)` 释放的去重位**没有任何第二个调用者会再来一次**。现在的重试契约是**显式**的
（`erix-run-jobs.js` 的 `NOTIFY_RETRY_DELAYS_MS`，README 与代码同一份值）：

| 项 | 值 |
|---|---|
| 档位 | **5s / 10s / 30s 三档**（`[5_000, 10_000, 30_000]`） |
| 重试上限 | **3 次**（连同首次共 4 次投递尝试；最迟在终局后 45s 收口） |
| 每次重投重算什么 | `isIdle()`（投递口每次重新问父会话忙不忙）**与** `ownerSessionId` 的句柄（`/reload` 后新实例登记的句柄能接住） |
| 定时器归谁 | **投递**（`job.notifyRetry`）。清理函数已与看门狗拆开（`clearNotifyRetry` / `clearJobWatchdog`，`clearJobTimers` 只是两者的合集）：`settle` / 看门狗到点 / `cancel` 三处两根一起清；`session_shutdown` 只看归属匹配与否、并按 `reason` 分流（`reload` 不摘，`quit` / `dispose` 只摘这一根）—— **issue #875 S2：它不再与看门狗同一条命**。**不在 factory 里起定时器** |
| 什么时候停 | 投成（`sent`）⇒ 剩下的档撤掉；三档用尽 ⇒ 停手，`delivery` 保持 `failed` |

`status.json` 上的 `notifyRetries` 是「已经排出去过几档」的历史事实（不是「还能重几次」的承诺）。

#### 按会话隔离投递句柄 + 投递可观测性（issue #654）

**现场**：pi-web 在**一个 Node 进程里跑 N 个会话**，扩展 factory 对每个会话各调一次（pi 的
`dist/core/extensions/loader.js` 把 factory 缓存在进程级 `extensionCache`，但 `await factory(api)`
那一处是每会话各调一次）。修前本扩展把唤醒器与 `pi` 放在**模块级单槽**里 ⇒ 后启动的会话覆盖前一个：
**A 会话派工的 run 结算时把通知投到了 B 会话的 `pi` 上**，连「父会话忙不忙」（`ctx.isIdle()`）读的
也是 B 的（「父会话正忙所以退化成 steer」这个分支决策本身读的是别人的忙闲）。

| 面 | 修前 | 现在 |
|---|---|---|
| 唤醒器 / `pi` | 模块级单槽（后到者覆盖） | **factory 作用域局部**，每会话一份；`erix-run-parent-wake.js` 的 `createParentWake` 只依赖注入的 `pi` 与 `bindSession(ctx)`，所以结构上投不到别的会话 |
| 投递目标 | 永远是「最后启动的那个会话」 | job 上记 `ownerSessionId`（派工那一刻的 `ctx.sessionManager.getSessionId()`），投递前按它查 `erix-run-jobs.js` 里 `createSessionHandleRegistry` 登记的**那个会话的句柄** |
| 查不到 owner 句柄 | 不存在这一档（照样投） | `delivery:"orphaned"`，**不投给任何存活会话**（会话 `session_shutdown("quit")` 会把句柄摘掉；`"reload"` 保留，因为新实例会以同一 `sessionId` 重新注册） |
| 派工时没有会话身份 | 投给模块级 `pi` | `delivery:"no-owner"`，**不猜目标**（宁可只落盘，也不投给一个可能不相干的会话） |

**投递事实落盘（缺陷 2）**：`delivery` / `notifyTargetSessionId` / `notifyError` / `ownerSessionId` /
`ownerSessionError` / `notifyRetries` / `deduped` 都在 `erix-run-jobs.js` 的 `jobView` 里 ⇒ `action:"status"` /
`action:"result"` / `status.json` 三处都读得到，且**字段恒在场**（还没投递时是 `null` / `0`，不是缺键）。
`delivery` 的取值域是 `erix-run-jobs.js` 导出的 `DELIVERY_VALUES` 那五个：
`sent` / `deduped` / `failed` / `orphaned` / `no-owner`。

`ownerSessionError`（issue #659 第 5 格）：`sessionIdOf()` 读会话身份时的**真异常**原文。以前那个
`catch { return undefined }` 会把异常吃掉 ⇒ 真异常静默降级成 `delivery:"no-owner"`，盘上没有任何
解释字段。现在原文同时进 `ownerSessionError` 与 `notifyError`（后者只在 `no-owner` 且没有别的投递错误时
承接），所以「为什么没有 owner」在盘上读得到。

⚠ **顺序坑（同一个缺陷的另一半）**：三处 settle 路径（内层返回 / 看门狗到点 / `action:"cancel"`）原本是
**先落盘、后投递**，而 `status.json` 的内容就是 `jobView` 的投影——只加字段不调顺序，落盘那一刻
`delivery` 还没被赋值，盘上永远是空值（等于没修）。现在一律**先投递、后落盘**。

**成功判定（缺陷 3）**：只有 `delivery === "sent"` 才把去重位记成「已投递」；`false` / 抛异常 / 显式
`failed` 都记 `failed`，并把去重条目删掉，由 `notifyThenPersist` 排下一档**有界重试**（见上面
「投失败后的有界重试」）。

⚠ **诚实边界（issue #659 第 3 格）：`sent` 不是「已送达」。** pi 的 `sendMessage` / `sendUserMessage`
契约是 `void`（失败经宿主 `runner.emitError` 上报，**不回到调用方**），所以 `sent` 能确认的上界只是
「**宿主接受了这次调用**」，**不是**「消息真的进了会话」。真正的宿主确认只能来自**观察侧**：
`agent_start` 是否真的来了（`erix-run-parent-wake.js` 的 `isPending()` / `rearmIfUnstarted()` 回路——
`sent` 之后 `isPending()` 仍然是 true 就是「还没被确认」）。能确认失败的只有三种：没有目标会话
（`no-owner` / `orphaned`）、句柄显式拒绝、调用抛异常。下游**不许**把 `sent` 当「已送达」消费。

#### 投递诊断进调用方会读的文案（issue #665）

上面的字段让投递事实**可读**，但会话面是**静默**的：通知正文只在投成功时才存在，所以
`failed` / `orphaned` / `no-owner` 三态在会话里零痕迹，故障只能靠翻 `status.json` 反推。现在把诊断
写进调用方真正会读的那一面——`action:"status"` / `action:"result"` 的**返回文本**（一处拼装：
`erix-run-format.js` 的 `formatAsyncResult` 原样打 `jobView.deliveryNote` 那一句）。

| `delivery` | 文案里那一句 |
|---|---|
| `sent` / 还没尝试 | **一句都不加**（`deliveryNote` 是 `null`）。正常路径不贴噪音 |
| `failed` | `delivery: failed (<notifyError 根因>, 已重试 N 次)` |
| `orphaned` | `delivery: orphaned (owner 会话 <id> 的句柄查不到，不投给任何存活会话；成因可能是会话已关，也可能只是扩展实例换了（同一个 sessionId 稍后重新登记后会补投一次）)` |
| `no-owner` | `delivery: no-owner (派工时拿不到会话身份；ownerSessionError=<原文>)` |
| `deduped` | `delivery: deduped (本次结算被去重注册表挡下，投递已由同一 run 的另一次结算完成)` |

判据式的口径：**只要 `delivery` 不是 `sent`，文案里就必须有一句解释**；`sent` 时不许添噪音。

⚠ **`orphaned` 不许被写成「owner 会话已不在」（issue #800）**：「句柄表里查不到」与「会话不存在」
是两件事。句柄是按 `sessionId` 登记的，而 `sessionHandle` 是**每次扩展实例化一份**；同一个
`sessionId` 可以被两次 `session_start` 登记（`/reload`、或宿主以同一个 id 重建会话）。于是旧实例迟到的
`session_shutdown` 会把**活实例**的登记抹掉，而那个会话还在同一个 id 上跑轮 —— 现场就是盘上连着几条
`delivery:"orphaned"` + `notifyRetries:3`，而 `notifyTargetSessionId` 逐字就是当前会话。所以那句只描述
**机制与那一刻的事实**，不替会话的存在性打包票（生成仍走 `deliveryNoteText`，不另起一处硬编码）。

##### 摘句柄要有归属，owner 回来要补投（issue #800）

三个机制，一起搊才能把上面那个现场从「永久静默」变成「看得见 + 会自愈」：

1. **摘键带归属**（`createSessionHandleRegistry().release(sessionId, handle)`）：只有表里这一条**就是**
   调用方自己那个句柄时才删。不匹配 ⇒ **保留**（不拿 `delete` 抹别人的登记）并计数。
2. **owner 回来补投一次**（`requeueOrphaned(ownerSessionId)`，由 `session_start` 在重新登记句柄后调）：
   `orphaned` 只是「投递那一刻句柄查不到」，它**不会自己变好**——`session_start` 不重放旧 job。
   现在它会把该 owner 名下 `delivery === "orphaned"` **或 `delivery === "failed"`**（后者是 issue #875 S2
   扩的：`/reload` 窗口里投不出去那一档在旧实现里会被 `shutdown` 清掉定时器，而 `failed` 不在这个筛选里
   ⇒ 新会话回来后没人接）且**从未补投过**的 job 补投一次：走的是同一条
   `notifyThenPersist` 链（#659 的去重注册表一道不少 ⇒ **同一个 `runId` 不双投**），所以 `delivery` 从
   `orphaned` / `failed` 变 `sent`、`deliveryNote` 按结构化事实整句重算（`sent` 不贴噪音），不是手抹文案。
   只补一次：补投又没成时回到上面那条有界重试链，不在这里开第二个循环（`orphanRecoveries` 现在计的是
   `orphaned ∪ failed` 两种恢复尝试的**合计**次数，字段名与上界都没变）。
3. **迟到实例不得清别人的定时器**（`shutdown(ownerSessionId, sessionHandle, reason)`）：表里这个 owner 现在是
   **别人**的句柄 ⇒ 会话还活着，那些 job 的看门狗与投递重试定时器一个都不清（它们是那些 run 唯一
   会写终局的路径；被摘掉的症状就是 `status.json` 永远停在 `running`）。归属匹配时按下面的「定时器归属」
   分流：看门狗不摸，`reload` 一个都不摘，其余只摘投递重试。

这三个机制的计数**恒在场**（没发生过是 `0`，不是缺键），三处 `jobView` 都读得到（`action:"status"` /
`action:"result"` / `status.json` 是同一份投影）：

| 字段 | 读法 |
|---|---|
| `handleReleaseRefusals` | 这个 job 的 **owner 会话**名下，有几次「摘句柄」被归属校验挡下来。`0` 与 `N>0` 分开的正是「owner 真的走了」与「有个旧扩展实例迟到了，但它没摸掉活的登记」 |
| `orphanRecoveries` / `orphanRecoveredAt` | 这条 job 被判 `orphaned` **或 `failed`**（后者自 issue #875 S2）之后被**补投**过几次 / 什么时候。与 `delivery:"sent"` 同时成立 ⇒ 这一条是**补回来的**（中间确实静默过一段），不是「一次就投成」 |
| `shutdownTimerSkips` | 有几次迟到实例的 `session_shutdown` 想清这条 job 的定时器、被归属挡下。它是「为什么这条 job 的看门狗还活着」的直接答案 |

⚠ 三个计数都是**当时那一刻**的事实：它们只在 `jobView` 生成时从真值源（句柄注册表 / runtime）抄过来，
所以只读 `status.json` 的会话看到的是**最后一次落盘前**的值（与 `delivery` 同一条口径，不是实时值）。

**多次重试只留最后一条**：诊断句由 `erix-run-jobs.js` 维护，写法是**正文与整句分开存**——
`deliveryNoteText(job)` 按**结构化事实**（`delivery` / `notifyError` / `notifyRetries` /
`ownerSessionError`）生成正文，`deliveryNoteSentence(正文)` 只负责在前面拼 `DELIVERY_NOTE_MARKER`。
每次投递事实一变就**重算**，所以三档重试（连同每次排档对「已重试 N 次」的刷新）之后，文案里始终
只有一段，且是**最后那条**根因。

⚠ 这里曾经是「从上一版文案里 `lastIndexOf("delivery:")` 找 marker、截掉后面再拼新值」——正文里
含**外部文本**（`notifyError` 是宿主/投递口给的错误原文，`notifyErrorOf()` 接受任意非空字符串），
只要那文本里出现 `delivery:`，边界就落在正文内部：每档重试多嵌一层前缀、尾部逐档截断（三档重试
叠成三重前缀，issue #670 第 1 格）。**marker 不是边界**：诊断的边界只能来自结构化字段。

`jobView.deliveryNote` 与 `delivery` 同族**恒在场**（没尝试过 / 投成功时是 `null`，不是缺键），
所以只读 `status.json` 的会话读到的也是同一句人话。`notifyRetryAt` 仍不在此列（那是「排了档才有」的瞬态键）。

### 4b. 轮边界转向：`action:"steer"`（issue #753 C2）

派工之后还可以**往那个还在跑的后台 run 里补一句话**：`erix_run(action:"steer", runId, message)`。
它是引擎面 C1 那个轮边界槽位（`capabilities.hooks.nextUserTurn`，见
`docs/host-consumer-contract.md` 的「轮边界的主机转向」一节）在扩展面上的入口。

**它注入的是内层 run，不是父会话。** 一句话讲完两个同名但不同命的东西：

| | 名字 | 谁收 | 机制 |
|---|---|---|---|
| 本节 | `action:"steer"`（`erix_run` 的 `action` 取值） | **内层 run**（那个后台 job 里的 `runToolLoop`） | push 进 job 的内存收件箱，引擎在轮边界取走队首一条，追加成一条真的 `role:"user"` 轮 |
| [`erix-run-parent-wake.js`](erix-run-parent-wake.js) | `deliverAs:"steer"`（pi 的 `sendUserMessage` 选项） | **父会话**（派工的那个 pi 会话本身） | 父会话正忙时把「该醒了」那句排进它的队列（完成通知的投递口） |

两者除了名字没有交集：投递对象不同、时机不同、账也不同。用错一个就会把「要内层改思路」
说成「要叫醒父会话」。

#### 行为（逐条都是可测的）

| 格子 | 事实 | 落点 |
|---|---|---|
| 入队 | `message` 被 push 进该 job 的**内存 FIFO 队列** | `act()` 的 `steer` 分支（`erix-run-jobs.js`） |
| 消费 | 每个轮边界只交**队首一条**，其余等下一个边界；队列空时钩子回 `null` | `createSteerHook(job)` |
| 入历史的形状 | 被取走的那条以**普通用户轮**的身份进内层 run 的历史（带 `seq` 的 `kind:"message"` 行，不是 `:control:` 行），resume 也读得到 | 引擎 C1 |
| 队列长度 | `steerPending` **恒在场**（没 steer 时是 `0`，不是缺键），入队 +1、被取走 -1 | `jobView` ⇒ `action:"status"`/`"result"` 与盘上 `status.json`（两面同形） |
| 注入账目 | `diagnostics.steer = {offered, injected, rejected, lastRound}`（引擎的账，本层只**原样透传**） | 同步终局载荷与异步三面**同形**；文本面也有（`steer=offered:…` / `steer：offered=…`） |
| 进度旁证 | 入队与取走各打一行进度，但 `progressTail` 只是**最后 10 行**的窗口（见上面「异步派工」那段）：多轮 run 里这句会被后面的工具输出挤出窗口（真上游实测：7 轮、`injected=1`，终局 `progressTail` 里已无这句）⇒ **别拿它当账**，队面看 `steerPending`、注入账目看 `diagnostics.steer` | `job.progress` |
| **送进内层的接缝** | `start()` 把钩子放在 `runJob` 的**第二个参数**上（`steerHookDeps(job)` ⇒ `opts.nextUserTurn`），而 `createAsyncRuntime` 的**默认** `runJob`（没注入时用的就是它，生产也是它）必须把这个键**照其余可选键同形转发**给 `runErixRun` 的 deps：漏一个键 = 整条 steer 通道默默失效 | `erix-run-jobs.js` 的默认包装层；守网是 `test/examples/erix-run-steer.test.js` 里那格**不注入 `runJob`**、只经 core 已有 deps 缝跑真 `runToolLoop` 的用例（见下面「生产接缝」） |

#### 拒绝面：三种收不到，全都不谎称已投递

| 情形 | 回报 | 理由文案 |
|---|---|---|
| **同步的 run（显式 `async:false`）** | 没有这个通道（schema/描述里就写了） | 那次工具调用正阻塞着，没人能并发给它发 steer；闸门是「有收件箱才装钩子」，同步面连 job 都没有。#1144 起不传 `async` 就是**异步**派工，所以这一行说的不是「省略参数」 |
| 只在盘上的 run（进程重启后） | `steer_unavailable` / `reason:"disk-only"` | 收件箱与内层 run 都在内存里，盘上没有可投的队列（口径同 `cancel` 的「只存在于盘上」）；要接着跑用 `resume:<status.json 路径>` |
| 已结束的 run（`completed`/`failed`/`aborted`） | `steer_unavailable` / `reason:"settled"` | 已结束的 run **没有下一个轮边界**，引擎再也不会问一次 `nextUserTurn` |

三种都是**当场返回**，队列一个字节也不会动（`steerPending` 不变）；投不进去时工具结果是 `isError`。
参数坏（缺 `runId` / 缺 `message` / `message` 是空串或只含空白）也是当场 `bad_params`，**不会**变成
后台一条错误载荷（同一个坏参数不许在同步/异步两条路上给出两种形状）。

#### 零行为变化（为什么没 steer 的 run 不会被动到）

- **同步面：一个钩子都不装。** `runErixRun` 只认 `deps.nextUserTurn` 是函数才往
  `capabilities.hooks.nextUserTurn` 写（与交付物闸门的「未声明判据时一字不变」同一条约束——这个类比原本的参照物 guard 已由 #1338 删除）：不递 ⇒
  装配出来的 options 逐字不多一个字节，终局里也**不会有** `diagnostics.steer` 这个键。
- 后台 job 一出生就带着钩子（引擎在 `runToolLoop` 入口一次性捕获它，晚装等于装不上），
  没人 steer 时每轮回 `null` ⇒ 无行、无事件、账本与不装钩子的 run 逐字一致（引擎 C1 的硬保证，
  `test/examples/erix-run-steer.test.js` 把账本行与事件序列逐字比了一遍）。
- **不新增 `bin/` 依赖**（「边界：不得依赖 `bin/`」那一节仍然成立）：新能力走的是 `src/` 公共面已有的
  `capabilities.hooks.nextUserTurn`，本层没加 `config.*` 叶，也没加超时旋钮（钩子是同步的）。

#### 全量账 `steerLog`：投进收件箱 ≠ 被消费（issue #942）

`steerPending` 只是一个**当下计数**。投成之后，若 run 在下一个轮边界之前进终态（自然 `end_turn` / 撞轮数上限 / 看门狗 abort / 被取消），那句话**静默不被注入**——模型压根没读过它，终局面上却只留一个裸计数 `steerPending=1`，读者分不清「没投成」与「没消费」。所以 `jobView` 与 `status.json` 另带一份**全量账** `steerLog`：

- **形状**：`steerLog = [{ text, at, injected }]`，**恒在场**（从没 steer 过的 job 是 `[]`，不是缺键），键序紧跟 `steerPending`。`text` 是投进去的原话（**不截断**），`at` 是入队时刻，`injected` 记这条有没有被内层 run 在轮边界取走。`jobView` 交出的是每条的**浅拷贝**（改不动内部账）。
- **账目规则**：`action:"steer"` 入队时追加一条 `injected:false`，并把**同一个对象**同时放进 `steerInbox` 与 `steerLog`；`createSteerHook` 交出队首那条时，直接把 `shift()` 出的**那个对象**标成 `injected:true`——交接按**对象身份**标注，**不**按「`steerLog` 里第一条未注入项」猜（旧 job 里「第一条未注入」未必是 `Array.shift` 真正取走的那条，靠 FIFO 会标错；不新建条目）。`steerInbox` 是**待消费队列**（消费即少），`steerLog` 是**全量账**（只追加）——同一份事实不另记第二个数。
- **同源不变式**（写死在 `test/examples/erix-run-steer.test.js`）：`steerPending === steerLog.filter(e => e.injected !== true).length` **恒成立**。两个数分叉比只有一个数更坑，所以这条等式被用例逐格钉住。
- **跨 `/reload` 复用的旧 job 一次性重建账本**：作业注册表挂在 `Symbol.for` 上，`/reload` 后同一进程里的旧 job 会被**复用**。升级前创建、只有裸字符串 `steerInbox` 而**没有** `steerLog` 的旧 job，会在首次碰到收件箱的入口（`action:"steer"` 入队 / `createSteerHook` 装配 / `jobView`）被 `ensureSteerLedger` **幂等地一次性**把裸字符串重建为账项——重建项的 `at` 是 `null`（跨版本升级的一次性重建，**未知时间不伪造**），`injected:false`；迁移后上面的同源不变式对旧 job 也重新成立。只存在于盘上的旧 `status.json` 可能没有 `steerLog` 键，读盘视图把它规范化成 `[]`（旧账本**不完整**，不在此宣称同源等式成立）。
- **「投进收件箱 ≠ 被消费」的判据**：看 `steerLog[i].injected`，**不是**看有没有报错（投成本身永远不回错）。`injected:false` 且 `diagnostics.steer.injected` 不涨 ⇒ 那句模型没读过。投成时 `action:"steer"` 的成功文案、以及终局状态行（`steerPending>0` 时）都已把这条边界写成一句人话。
- **代价（正文落盘）**：`text` 进 `status.json` = **用户原文落盘**。它落在调用方自己给的 `sessionDir` 里、与 transcript 同级——**不新增暴露面**（同一个目录、同一批读权限），但内容从「一个计数」变成了「用户原话」。给敏感会话用 `erix_run` 时，请按「transcript 会留原文」的同一标准对待 `status.json`。

#### 生产接缝：默认 `runJob` 必须逐键转发 `nextUserTurn`（#753 C2 的落地缺陷）

钩子不是直接交给引擎的，它是 `runJob` **第二个参数**上的一个键。所以中间多了一层翻译：
`createAsyncRuntime` 没被注入 `runJob` 时，自己拿 `runErixRun` 包了一层，把 `opts` 翻成 core 的 deps。
**生产走的就是这一层**（`erix-run.ts` 建 runtime 只传 `registry / sendRegistry / sessionHandles / notify`），
而这层最初只转 `runId` / `resumeTarget` / `signal` / `onProgress` —— `nextUserTurn` 被丢在包装层里。
它的坏法是沉默的：`act({action:"steer"})` 回 `steerPending:1`、零报错、产物不缺、终局视图还报着队列，
而内层 run 一次也没被问过（真模型端点实测：终局 `steerPending:1`，产物写 `STEER-ACK: NONE`）。

**为什么既有用例抓不到它**：每一格都注入了假 `runJob`（钉的是 `start() → runJob`），而跑真 `runToolLoop` 的那几格
直接调 `core.runErixRun`，**不经过这层包装** ⇒ 生产接缝 `默认 runJob → runErixRun` 零覆盖。
守网因此只有一种写法有效：**不注入 `runJob`**，只经 core 已有的离线缝（`loadLib` / `loadSlot` /
`createProvider` / `createAssembly` / `createStore`），而且断言要落在**事实**上（`steerPending` 从 1 回到 0、
那句话真的作为 `role:"user"` 轮出现在假 provider 收到的请求里），不能只验「钩子被调过」。
反向证：删掉那行转发 ⇒ 红在 `steerPending` 断言（报「实际=1」）；加回 ⇒ 绿，终局 `diagnostics.steer`
报 `offered/injected/rejected/lastRound` 四个数。**可选键对账**：`start()` 放五个键
（`signal` / `onProgress` / `runId` / `resumeTarget` / `nextUserTurn`）、`sync()` 放三个
（`signal` / `onProgress` / `runId: undefined`），默认包装层现在**逐个都转**；漏的只有 `nextUserTurn`。

### 5. `timeoutMs` 定时器归 run 级（不在 `execute()` 里）

异步分支返回后，定时器仍要把终局写成 `aborted` 并落进 `status.json`（否则查询侧永远停在 `running`）。
即使内层 run **连 abort 都不理**，看门狗也会到点把盘上状态推到 `aborted` 并发一次通知；之后内层真终局
到了仍会**覆盖落盘**（四件套以引擎为准）但**不再二次投递**。

### 5b. `session_shutdown` 按会话归属收口（issue #658）+ 定时器归属（issue #875 S2）

`shutdown(ownerSessionId, sessionHandle, reason)` 只碰 `job.ownerSessionId === ownerSessionId` 的 job。

⚠ **它不再清「这一份 job 生命周期上的全部定时器」（#875 S2 改的）** —— 那两根定时器**不同属**，
清理函数也已拆成 `clearJobWatchdog` / `clearNotifyRetry`（`clearJobTimers` 只是两者的合集，语义逐字未动，
现在只剩 `settle` / 看门狗到点 / `action:"cancel"` 三处在用）：

| 定时器 | 归谁 | 谁能摘 |
|---|---|---|
| `job.watchdog`（run 级看门狗） | **run** | 只有 `settle` / 到点 / `action:"cancel"`。`session_shutdown` **不分 reason 一律不摸**：会话走了 run 可能还在跑，摘掉就再也没有任何路径写终局 ⇒ `status.json` 永远停在 `running`；#875 第一刀之后这更重（卡在 `running` ⇒ `isActive()` 恒真 ⇒ 会话永不被回收） |
| `job.notifyRetry`（投递重试） | **投递** | `settle` / 到点 / `cancel` / `session_shutdown`。**但 `reason === "reload"` 不摘**：会话还在，新实例会以同一个 `sessionId` 重新登记句柄，那一档到点仍能投出去；`quit` / `dispose` 摘掉，之后由 `requeueOrphaned`（现在也收 `failed`）在下一次 `session_start` 补投 |

`reason` 是 `shutdown` 的**第三个参数**，而 `erix-run.ts` 在**调它之前**就取好了 `reason`（旧实现先调
`shutdown`、后读 `reason` ⇒ `reload` 也走「全清」那条路，就是「`/reload` 把通知重试清掉而恢复回路
只补 `orphaned` ⇒ 一条 `failed` 的 job 永久静默」那半个成因）。

修前是两个坑叠在一起：`shutdown()` 挂在**进程级 runtime 单例**上、带一个**永不复位的 `shutDown` 开关**，
而且碰的是 `registry.list()`（**全进程所有 job**，不分会话）。于是任一会话按一次 `/new` · `/resume` ·
`/reload` · 退出，就一次性摘掉**全进程所有在跑 run** 的超时看门狗——那些 run 的真超时既不写 `aborted`
也不投递，`status.json` 永久停在 `running`（假事实）。

| 事项 | 处置 |
|---|---|
| 一次性 `shutDown` 开关 | **去掉**。清自己会话名下的东西本来就幂等（第二次没东西可清 ⇒ 返回 `false`），不需要开关防重入 |
| 返回值的记账 | 「本次是否**真清掉了**投递重试」。`reload` 永远 `false`；在跑的 run（手里只有看门狗）也是 `false`——`false` 不等于「本函数什么都没做」，它是「没有归属于会话的那一根」 |
| 没有 `ownerSessionId` 的 job（`delivery:"no-owner"` 那一族） | **不归任何会话 ⇒ 不碰**（传空/缺 owner 直接返回 `false`）。它们的定时器只由自己的 `settle` / 看门狗到点 / `action:"cancel"` 收口 |
| 在跑的 run | **仍然不 abort**（同进程的 run 归进程活着这件事管；抹掉别人的活不是清理） |

### 5c. 续跑坐标也在 `status.json` 的**顶层**（issue #659 第 6 格）

`jobView` 以前只有顶层 `resumable`（布尔），坐标只在 `diagnostics.resume` 里。只读 `status.json`
的别的会话得自己从嵌套里挖，或者自己拼 `<sessionDir>/<runId>.jsonl`。现在顶层也有 `resume`，
与 `delivery` 同族（恒在场；还没终局时是 `null` = 「还没有坐标事实」，不是「不能续跑」），
值与 `resumable` **同源**（都来自 core 的 `resumeFactsOf` 经 `buildSuccessPayload` 落的
`diagnostics.resume`），不可能一个说能续、一个说没坐标。

### 6. 限制（写死，不要猜）

- **后台 run 与扩展同进程**：pi 进程退出 / 扩展 `/reload` 会杀掉它（`status.json` 只留下最后一个已知状态，
  **不会自动续跑**）。⚠ 这**不是** `pi-subagents` 的做法：上游**每个**后台 run 都 `spawn` 一个独立 runner 进程
  （上游 `pi-subagents` 仓的 `pi-subagents:src/runs/background/async-execution.js:4` 导入 `spawn`，那里的 `spawnRunner` 定义在该仓 `:385`、`:484` 真调用，
  调用点 `:1255` / `:1800`——这四个行号全部属于那个仓，本仓没有这个文件；路径写成 `pi-subagents:` 前缀形式就是声明「它不是本仓路径」，口径见 `AGENTS.md`）。
  所以「同进程 + 不起子进程 / IPC」是**本单自己的选择**而不是跟上游——理由与代价见
  `docs/research/2026-10-13-pi-subagents-async-attribution.md` §6（旧版本这里写的「`pi-subagents` 也没为每个子任务
  spawn 子进程（全仓唯一 `spawnSync` 在 `herdr-pi-bridge.js:1`）」是假的，#269 已改：上游 `spawnSync` 有十来处，
  但都是 git / ssh 辅助调用，跟跑子任务无关）。
- **后台 run 不会自动续跑**：pi 进程退出 / 扩展 `/reload` 会杀掉它，盘上只留最后一个已知状态。
  但只要带了 `sessionDir`，`status.json` 就在盘上，之后可以用 `resume:<那个 status.json 路径>`
  从账本接着跑（#207 R2，见下面「续跑 resume」）——**手动**续跑，不是自动重连。
- 内存注册表**不跨进程重启**；要跨 `/reload` 可查就必须传 `sessionDir`。
- **定时器归 run / 投递，不归会话（issue #875 S2，与上面 §5b 同一条口径）**：`session_shutdown` 摸不到
  run 级看门狗 —— **会话走了 run 仍在跑（同进程）⇒ 到点仍写 `aborted` 并落盘**，`status.json` 不再停在
  `running`；投递重试在 `reason === "reload"` 时**整体保留**（新实例以同一个 `sessionId` 重新登记句柄后，
  那一档到点仍能把终局投出去），其余 reason（`quit` / `dispose`）摘掉，之后由 `requeueOrphaned` 在下次
  `session_start` 补投 —— 那个筛选现在**也收 `delivery:"failed"`**（旧实现只收 `orphaned`，而 `/reload`
  窗口里那一档投不出去记的恰好是 `failed` ⇒ 两边都不接 ⇒ 永久静默）。
- `async:true` 时，派工这次工具调用自己的 `signal` **不接**到后台 run（它在 `execute()` 返回时就失效了）；
  后台 run 的取消通道是 `action:"cancel"`。
- `executionMode: "sequential"` 不变：一个**同步** `erix_run` 在跑时，`action:"status"` 会排在它后面。
- **pi-web 会在空闲后回收会话，而后台 run 从会话角度「不算 running」（issue #875，三件事逐字写清）**：
  1. **回收机制**：pi-web 在**一个 Node 进程里跑 N 个会话**，空闲 `PI_WEB_IDLE_TIMEOUT_MS`（默认 10 分钟）
     就回收，判据是 `isRunning() || hasActiveProvider({sessionId, sessionFile})`。后台 `erix_run` 从会话
     角度看**不算 running**（派工那次工具调用早就返回了），所以不申报就必然被回收 —— 终局通知只能记
     `delivery:"orphaned"`，要等用户下次点开会话（`session_start` → `requeueOrphaned`）才补投一次
     （盘上实测迟到 44 分钟 / 867 分钟）。
  2. **本扩展现在申报活性**（`erix-run-liveness.js` 向宿主的 `globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`
     注册一条 provider）：名下还有 `queued` / `running` 的 job、**或**还有没投出去的投递重试
     （`job.notifyRetry`，5/10/30 秒那段窗口）、**或**唤醒还欠着一轮（`isPending()`）时，宿主不会把它
     当空闲回收；三者都不成立才放行。lease 在 `session_start` 建、在 `session_shutdown` **不分 reason**
     一律放（含 `reload`，与句柄表那条「reload 不摘」的口径**故意相反**，理由见 `erix-run.ts` 那里的注释）。
     registry 缺席（pi CLI / 老版本 pi-web）时整条通道降级成今天的行为，不抛、不造表。
  3. **残余（本刀没修的）**：`session_shutdown` 事件**不携带会话 id**，所以做不了事件级归属（lease 只能
     绑在 factory 那一次注册上，比句柄表的 `sessionId` 键弱一档）；`exec` **不消费 abort signal**，
     所以「看门狗写了 `aborted`」≠「底层命令已停」（见上面「取消与超时」）—— 申报活性只保证「会话还活着、
     通知投得出去」，它不会让一个已死的宿主进程复活。

### 不阻塞实测（真扩展 + 真模型 + 真 relay）

用 pi 自己的扩展装载器（`dist/core/extensions/loader.js`）加载改后的 `erix-run.ts`，真调 `execute()`
（`ERIX_AGENT_LIB=/tmp/wt-234`、`sessionDir=/tmp/234-e2e`、`maxRounds 8`；**只有 `pi.sendMessage` /
`pi.sendUserMessage` 是桩**，用于记录调用时刻与参数）：

| 时刻 | 事件 |
|---|---|
| `T+1004ms` `04:31:06.029Z` | 调用 `execute(async:true)` |
| `T+1009ms` `04:31:06.034Z` | **execute 已返回（差值 5ms）**，拿到句柄 |
| `T+1060ms` | 期间干一件无关工作（读 package.json + `readdir src` + 跑一次 `node`）完成，共 51ms |
| `T+1081ms … T+9086ms` | `action:"status"` 五次轮询均 `running`（内层在后台跑） |
| `T+9385ms` `04:31:14.410Z` | 完成通知到达：`pi.sendMessage(…, {triggerTurn:false})` + `pi.sendUserMessage("erix_run updates above.", {deliverAs:"steer"})` |
| `T+11088ms` | `action:"result"` 拿到四件套：`end_turn` / `rounds=3` / `truncated=false` / `↑10992↓440`，`artifacts` 两条路径均在盘上 |

同一轮里：把 `isIdle()` 翻成 `false` 再派一单 → 只看到 `pi.sendMessage(…, {triggerTurn:true})`、
**没有 steer 排队**（忙分支）；第三单派工 2.5s 后 `action:"cancel"` → 终局 `{"reason":"aborted","partial":true}`
且 `status.json` 同步变 `aborted`。事件总数 4 条（第三条完成通知落在 pending 窗口内 → 不重复排 steer；
迟到的真终局被去重注册表挡住 → 不二次投递）。

⚠ **诚实边界**：上表是在脚本 harness 里跑的（真装载器 + 真 `execute()` + 真模型 run，但 pi 传输层是桩）。
它证明的是「扩展确实以正确参数调了 `pi.sendMessage` / `pi.sendUserMessage`」，**并不能证明父会话真被唤醒**。
后来拿真 pi 进程（`--mode rpc`）跑了一次，那个问题的答案见下面第 6 条（已实测）。
忙分支与 pending 窗口仍是**单元级桩验证**。

### 真进程 rpc e2e（#237 复核：唤醒仍生效 + `auto_retry` 已消失）

上表的 harness 把 pi 传输层做成桩，所以「settle 后能不能真唤醒」当时算未实测。真跑方式：
真 `pi --mode rpc` 常驻进程 + 真扩展（工作树的 `examples/pi-extension/index.ts`）+ 真模型 run，
脚本与事件流归档在 `docs/tasks/active/261010-13-erix-run-async/`（`e2e-wake.mjs` / `e2e-wake-events.txt`）。
本轮（#237 修完）的关键时间戳：

| 时刻 | 事件 |
|---|---|
| `T+001218ms` | 外层 `prompt` 受理，`agent_start`（第一轮） |
| `T+007415ms` → `T+007427ms` | 第一次 `erix_run` 调用被 schema 拒（模型传了 `action:""`，enum 不收空串），当场返 Validation 错 |
| `T+010210ms` → `T+010299ms` | 第二次调用（不传 `action`）**工具执行共 89ms 就回了句柄**（主会话没被 4 轮的 inner run 堵住） |
| `T+013955ms` | **第一轮 `agent_end`（settle）**，此刻盘上仍是 `running/rounds=0` |
| `T+025992ms` | **`agent_start`（第二轮 = 被唤醒）**，距 settle `12_037ms` |
| `T+027957ms` | 第二轮自己调 `erix_run(action:"result", runId=…)` 取回终局 |
| `T+030012ms` | 内层 `status.json` 从 `running` 走到 `completed/rounds=4` |
| `T+034255ms` | 第二轮 `agent_end`（它读到了 `termination=end_turn`） |

全程 `auto_retry` 事件数 **0**（#234 那一版在 `T+004759ms` 就有一条 `auto_retry_start`，
`errorMessage="Converting circular structure to JSON"`，占了一个 `agent_start`/`agent_end` 对）。
这就是 `details` 可序列化修好了的直接证据。
边界：**以上是 `--mode rpc` 下验的**（无 UI，事件流可直接读）；**交互式 TUI 界面层未逐字验**
（消息渲染、`customType:"erix-run-notify"` 的显示效果）。另：跟跑工作树扩展时要加 `--no-extensions`
（只关自动发现，显式 `--extension` 仍生效），否则安装副本也被加载，两个 `erix_run` 撞名 pi 直接退。
