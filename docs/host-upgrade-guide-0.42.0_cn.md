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
4. **不要删掉还可能续跑的 run 的 `events` 通道行**：快照装的事实现在在那里。
5. 旧档案照样能续跑：没有事件行的账本只会让那些格子留在引擎初值（与阶段 2-b 立的同一条规矩）。

## 不变的部分

内存态 run state 对象、`runState.rendered`（注入给模型的那块）、`result.runState`，以及 `deterministic.*` 的渲染口径。
