// issue #1261（store v2 阶段 2-d）：`<runId>.state.json` 快照通道被删，测试里原先
// `await store.loadRunState(runId)` 那句「读盘上的 run-state」从此没有对应物。
//
// 本夹具给出**同一句话的新口径**，且只用引擎自己的两条 durable 通道（不复制判据）：
//   · 可重算量  ← `deriveRunStateFromLedger`（账本：轮记录 + 折叠通道，issue #1259）
//   · 不可重算事实 ← `readRunStateEvents`（`events` 通道，issue #1257）
// 两者拼起来交给 `createDeterministicRunState` 归一化 ⇒ 形状与内存态逐键一致，
// 老断言（`state.deterministic.tools` 等）不必改口径。
import { createDeterministicRunState } from "../../src/run-state.js";
import { deriveRunStateFromLedger } from "../../src/loop/run-state-derived.js";
import { readRunStateEvents } from "../../src/loop/run-state-events.js";

/**
 * @param {any} store transcript store（`load` 必需，`loadFolds` / `loadEvents` 缺席按空处理）
 * @param {string} runId
 * @param {object} [options] 透传给 `deriveRunStateFromLedger`（`writeToolNames` 等）
 * @returns {Promise<any>} 快照形状的对象：`{ runId, deterministic, semantic }`
 */
export async function projectDurableRunState(store, runId, options = {}) {
  const records = await store.load(runId);
  const foldRows = typeof store.loadFolds === "function" ? await store.loadFolds(runId) : undefined;
  const derived = deriveRunStateFromLedger({ records, foldRows, ...options });
  const events = readRunStateEvents(
    typeof store.loadEvents === "function" ? await store.loadEvents(runId) : [],
  );
  const state = createDeterministicRunState({
    runId,
    toolStats: derived.toolStats,
    filesWritten: derived.filesWritten,
    lastToolCall: derived.lastToolCall,
    compactionStats: derived.compactionStats,
    roundOutputTokens: derived.roundOutputTokens,
    foldedRounds: derived.foldedRoundCount,
    navigationRecords: derived.navigationRecordCount,
    loadedTools: [...derived.loadedToolNames],
    toolErrorCount: derived.toolErrorCount,
    guardExtensionUsed: events.guardExtensionUsed,
    contextWindowRecoveryUsed: events.contextWindowRecoveryUsed,
    storeFoldsChannelAbsent: events.storeFoldsChannelAbsent,
    storeFoldsChannelWriteFailed: events.storeFoldsChannelWriteFailed,
    board: events.board,
    boardEvents: events.boardEvents,
    todo: events.todo,
  });
  if (events.semantic !== undefined) {
    state.semantic = events.semantic;
    state.semanticSource = "events";
  }
  return state;
}
