# 升级指南：0.42.0（破坏性）—— 删除 run-state 快照通道

> 版本号是**候选**，待用户确认（`package.json` 仍是 `0.40.1`，而 `0.41.0` 已有指南）。issue #1261，epic #1238。

## 改了什么

`<runId>.state.json` 快照——引擎的第二条持久化通道——被整条删除，为它服务的四个 `TranscriptStore` 契约方法一起消失：

| 删除 | 原本是 |
| --- | --- |
| `saveRunState(runId, snapshot)` | 快照的 latest-only 覆盖写 |
| `loadRunState(runId)` | 续跑时读回快照 |
| `markRunState(runId, status)` | latest-only 的 `<runId>.status.json` 终态标记 |
| `loadRunStateStatus(runId)` | 宿主面向的终态读口 |

同时删除：槽原语（`readSlot` / `writeSlot` / `quarantineSlot`、`TRANSCRIPT_SLOTS`）、轮记录上的 `runState` / `runStateMeta`、`deterministic.eventsWatermark`，以及辅助 `measureRunStateMeta` / `validateRunState`。`boundRunState` 保留——它约束的是**内存态** run state。

## 为什么不丢信息

* **可重算量**（`deterministic.{tools, filesWritten, lastToolCall, compactionStats, roundOutputTokens, fold.*, errors.tool, loadedTools}`）在续跑时从账本重算（issue #1259，`src/loop/run-state-derived.js`）。
* **不可重算事实**（白板、白板拒收审计、todo、语义态、两个一次性配额、两个折叠通道降级）是 `events` 通道的事件行（issue #1257，`src/loop/run-state-events.js`）。
* 于是判据从「删掉 `.state.json` 后续跑不变」变成「**压根没有** `.state.json`，续跑不变」。

## 宿主必须做什么

1. **从自研 store 里删掉那四个方法**（它们已不在契约内；留着无害但是死代码）。
2. **自己拥有终态。** 引擎不再写任何状态。请从结果派生并写进你自己的状态列：跑出结果的 run 按 `result.verification.status` 记 `succeeded` / `unverified_error` / `guard_error`；抛错的 run 按 `error.termination.reason` 记 `aborted` / `failed`。`RUN_TERMINAL_STATUSES` / `RUN_CLEANUP_SAFE_STATUSES` / `streamCleanupEligible` 作为清理判据的词汇表照旧有效——消失的只是写入方。
3. **别再读轮记录的 `runState` / `runStateMeta`** 与 `deterministic.eventsWatermark`（不再写入）。
4. **不要删掉还可能续跑的 run 的 `events` 通道行**：快照装的事实
5. **实现 `appendEvent` / `loadEvents` —— 它们现在是必需方法**（本单评审①）。快照通道删除后，
   events 通道是白板、todo、语义槽、两格一次性配额与折叠通道降级的**唯一** durable 归宿，因此自研
   store 缺这一对不再静默降级：装配期就抛
   `TypeError: required persistence store is missing methods: store.appendEvent`（缺 `loadEvents` 同理）。
   写侧纪律与 `appendRound` 对齐：事件写失败会重试，重试耗尽判 `persistence_failed`；`loadEvents`
   读不到时用 `run_state_events_unreadable` 拒绝续跑，而不是当成「没有事件」继续。
6. **退役宿主侧的快照列。** `erix-station` 的 `chat_sessions.engine_run_state` 列现在既没有引擎写方
   也没有引擎读方：停读并删掉它（`ALTER TABLE chat_sessions DROP COLUMN engine_run_state;`）。宿主自己想
   留的 run 信息请放进宿主自己的列 —— 例如 `engine_run_status`，装第 2 条里宿主自派生的终态。引擎
   从不打开这张表， kit 既不读也不写它。
7. 旧档案照样能续跑：没有事件行的账本只会让那些格子留在引擎初值（与阶段 2-b 立的同一条规矩）。
8. **实现 `appendMessage` / `loadMessages` —— 它们现在是必需方法**（issue #1270，store v2 阶段 3-a-1）。自研 store 缺这一对在装配期就抛 `TypeError` 点名 `store.appendMessage` / `store.loadMessages`；内置 store 已自带。**路径迁移：** `.messages` 已进保留侧车后缀（与 `#1232` / `#1255` 同一条规矩），以 `.messages` 结尾的 runId（如 `job.messages`）从此改走哈希名 `run-h-<sha256 前 24 位>`——该 run 的每个文件都要离线改名（`<safe>.jsonl`、`.recovery.jsonl`、`.partial`、`.folds.jsonl`、`.events.jsonl`、`.messages.jsonl`），否则存量账本被读成空白新 run。引擎暂不写这条通道（阶段 3-a-2 才接线）；今天只有宿主自己写的行会落在那里。
9. **`tool-executed` 恢复行已删（issue #1273）。** 恢复通道从此只产一种事件：`tool-result-unledgered`
   （消息行写入被拒时保住结果正文的兜底行）。「这次调用跑过没有」改从账本回答：消息账本里的真实
   `tool_result` 行 ∪ `tool-result-unledgered` 行。结算桩（`[erix] …`，`src/loop/pending-tool-result.js`
   里引擎自写的三句）**不是**执行证据——`PENDING_` 说这次调用没跑、`NO_EVIDENCE_` 说结果未知、
   `UNPERSISTED_` 记的是「跑过但结果没进账本」。读 `tool-executed` 行的宿主改读 `tool_result` 块
   （与 `tool-result-unledgered` 行）；旧账本里残留的 `tool-executed` 行读侧一律忽略——不抛、不迁移，
   与 #1266 的 `toolOutputs` 同一条规矩。


## 终态词表（与 `RUN_TERMINAL_STATUSES` 双向同步）

<!-- terminal-status-list:start -->
`succeeded`, `unverified_error`, `guard_error`, `aborted`, `failed`
<!-- terminal-status-list:end -->

这份名单被 `test/event-tier-coverage-743.test.js`（T7）**双向**核对：往 `RUN_TERMINAL_STATUSES`
里加一个名字而不写在这里 ⇒ 红；写在这里而名单里没有 ⇒ 也红。派生口径：`verification.status`
映射为 `succeeded` / `unverified_error` / `guard_error`；抛错的 run 在信号 aborted 时映射为
`aborted`，否则 `failed`。

## 不变的部分

内存态 run state 对象、`runState.rendered`（注入给模型的那块）、`result.runState`，以及 `deterministic.*` 的渲染口径。
