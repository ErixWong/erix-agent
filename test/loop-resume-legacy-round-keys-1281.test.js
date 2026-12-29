// @ts-check
// issue #1281（D8 剩余）：轮记录已停写 `textPreview` / `l0facts`（均为可从 `messages` 重算的派生副本）。
// 本单钉**读侧对旧账本的兼容**：旧记录里仍带这些键时照旧读得动，且优先用存的那一份（不抛、不崩、不重算）。
// 反向证：若把 `record.l0facts ?? extractL0Facts(...)` 那条兜底改成「只重算」，带 l0facts 的旧记录会
// 走重算路径（messages 里没有对应错误 ⇒ 算出的 facts 与存的值不同）⇒ 下面的断言当场转红。
// textPreview 的旧记录读兼容（投影 fallback）另由 `test/display/projection.test.js` /
// `test/display/projection-keys.test.js` 里「无 response、仅 textPreview ⇒ 出条目」的用例钉住。
import test from "node:test";
import assert from "node:assert/strict";

import { restoreResume } from "../src/loop/resume-manager.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";

const RUN = "legacy-round-keys-1281";
const msg = (text) => ({ role: "user", content: [{ type: "text", text }] });

/**
 * 最小可跑 ctx（照 `loop-resume-summary-history.test.js` 的夹具口径），额外捕获
 * `restoreErrorSeen` / `addGovernorHistory` 拿到的 l0facts，用来区分「读存的那一份」与「重算」。
 */
function harness(records, recoveryRows = []) {
  const store = createMemoryTranscriptStore();
  const rows = records.map((record) => ({ ...record, runId: RUN }));
  store.load = async () => rows.map((record) => ({ ...record }));
  store.listRecoveryRows = async () => recoveryRows.map((row) => ({ ...row, runId: RUN }));
  /** @type {Array<{round: number, l0facts: any}>} */
  const fedToGovernor = [];
  /** @type {any[]} */
  const restoredFrom = [];
  const ctx = {
    runId: RUN,
    store,
    persistenceRequired: true,
    resume: true,
    markRunState: async () => undefined,
    setRunStateDirty: () => undefined,
    restorePersistedRunState: async () => "absent",
    messages: [],
    messageRounds: new Map(),
    messageSeqByRound: new Map(),
    toolStats: new Map(),
    persistedTranscriptLength: 0,
    governorState: { errorSeen: new Map(), runningLog: [], l0Facts: [], timeline: [], filesWritten: [], historyLimit: 50 },
    resolvedWriteToolNames: new Set(),
    resolvedWriteToolPathKeys: new Map(),
    trimFilesWritten: () => undefined,
    // 记录 restoreErrorSeen 实际收到的 l0facts（区分「存的」vs「重算的」）。
    restoreErrorSeen: (l0facts) => { restoredFrom.push(l0facts); },
    addGovernorHistory: (round, _summary, l0facts) => { fedToGovernor.push({ round, l0facts }); },
    resumeUnpersistedToolResults: [],
    resumePendingTools: [],
    resumeExecutedToolIds: new Set(),
    resumeLedgerToolResults: new Map(),
    rounds: 0,
    replayPolicy: undefined,
    recordFileWrites: () => undefined,
    persist: async () => true,
    fail: (error) => { throw error; },
  };
  return { ctx, fedToGovernor, restoredFrom };
}

test("#1281 旧记录带 `l0facts` ⇒ 续跑优先读存的那一份（读兼容能红用例）", async () => {
  // 存的 l0facts 带一个**唯一**的 errorCounts；而 messages 里没有任何 tool_result ⇒
  // 若走重算，extractL0Facts(messages) 只会给出 `{ exitOk: false }`，与存的值不同。
  const storedL0 = {
    exitOk: false,
    errorHash: "deadbeef",
    errorText: "legacy error",
    errorRepeat: 7,
    errorHashes: ["deadbeef"],
    errorCounts: { deadbeef: 7 },
  };
  const { ctx, fedToGovernor, restoredFrom } = harness([
    { round: 1, roundKey: `${RUN}:round:1`, messages: [msg("R1")], l0facts: storedL0, ts: "t1" },
  ]);
  await restoreResume(ctx);

  assert.equal(fedToGovernor.length, 1, "轮 1 应进治理历史");
  assert.deepEqual(fedToGovernor[0].l0facts, storedL0,
    "#1281 读兼容：续跑必须把旧记录**存的那一份** l0facts 喂给治理历史，而非从 messages 重算");
  assert.equal(restoredFrom.length, 1, "restoreErrorSeen 应被调用一次");
  assert.equal(restoredFrom[0]?.errorCounts?.deadbeef, 7,
    "restoreErrorSeen 必须按存的 errorCounts 精确重建 errorSeen（重算路径拿不到这个值 ⇒ 反向证）");
});

test("#1281 旧记录缺 `l0facts` ⇒ 续跑走重算兜底、不抛（重算路径本身仍活着）", async () => {
  const { ctx, fedToGovernor } = harness([
    // 没有 l0facts 键：读侧应退化为 extractL0Facts(record.messages)，不抛。
    { round: 1, roundKey: `${RUN}:round:1`, messages: [msg("R1")], ts: "t1" },
  ]);
  await restoreResume(ctx);
  assert.equal(fedToGovernor.length, 1, "轮 1 仍进治理历史（缺 l0facts 不影响条目生成）");
  assert.equal(fedToGovernor[0].l0facts?.errorHash, undefined,
    "无错误的消息重算出的 facts 不含 errorHash（形状合法，只是没错误事实）");
});

// ── finding-1（#1281 复审）：l0facts 重算必须看到恢复侧车里的工具结果 ─────────────────────
// 场景：工具结果**写消息通道失败、但写 tool-result-unledgered 恢复行成功**。
//   原轮从 `currentRoundMessages` 算出了错误事实（错误在内存里），但落盘的 record.messages 里
//   没有那条 tool_result（恢复行又不进 records）⇒ 旧写法 `extractL0Facts(record.messages)` 漏计
//   ⇒ errorSeen 偏低 ⇒ 跨轮 errorRepeat 偏低 ⇒ governor 重复错误判定失真。
// 对拍：把恢复结果并入重算后，「恢复侧车」那条路径的 errorSeen / errorRepeat 必须与
//   「写消息通道成功」那条路径**逐字一致**；「既在消息通道又在侧车」也不得双计。
const ERR_TEXT = "boom-1281";
/** 同一错误文本 ⇒ 同一 errorHash（跨轮累计 errorRepeat）。 */
const errBlock = (id) => ({
  type: "tool_result", tool_use_id: id, is_error: true,
  content: [{ type: "text", text: ERR_TEXT }],
});
const assistantTurn = (id) => ({
  role: "assistant", content: [{ type: "tool_use", id, name: "echo", input: { text: id } }],
});
const toolResultTurn = (id) => ({ role: "user", content: [errBlock(id)] });
/** 恢复行（tool-result-unledgered）：带真实 toolResult，形状过 readUnledgeredToolResultRecoveryRows 守卫。 */
const recoveryRow = (round, id) => ({
  kind: "recovery", recoveryEvent: "tool-result-unledgered", notYetLedgered: true,
  toolUseId: id, round, dedupKey: `${RUN}:tool-result-unledgered:${round}:${id}`,
  toolResult: errBlock(id),
});

/**
 * 跑一条恢复路径，返回喂给治理历史的**重算输出**（正是本次修复控制的那一份）与收尾的 errorSeen。
 * @param {Array<{round:number, messages:any[]}>} rounds 每个 round 落盘的 record.messages
 * @param {any[]} recoveryRows
 */
async function runGovernorPath(rounds, recoveryRows) {
  const records = rounds.map((r) => ({
    round: r.round, roundKey: `${RUN}:round:${r.round}`, messages: r.messages, ts: `t${r.round}`,
  }));
  const { ctx, fedToGovernor } = harness(records, recoveryRows);
  await restoreResume(ctx);
  const lastFed = fedToGovernor[fedToGovernor.length - 1];
  return {
    errorSeenCounts: Object.fromEntries(
      [...ctx.governorState.errorSeen.entries()].map(([k, v]) => [k, v?.count]),
    ),
    errorRepeat: lastFed?.l0facts?.errorRepeat,
    errorCounts: lastFed?.l0facts?.errorCounts,
    fedCount: fedToGovernor.length,
  };
}

// 两轮都同一条错误（不同 tool_use_id、同错误文本 ⇒ 同 hash）⇒ 跨轮累计 errorRepeat 应为 2。
const SEED = msg("开任务");

const BASELINE_ROUNDS = [
  // 写消息通道成功：tool_result 就在 record.messages 里。
  { round: 1, messages: [SEED, assistantTurn("tu1"), toolResultTurn("tu1")] },
  { round: 2, messages: [msg("R2"), assistantTurn("tu2"), toolResultTurn("tu2")] },
];
const RECOVERY_ONLY_ROUNDS = [
  // 写消息通道失败：record.messages 里只有 assistant tool_use，没有 tool_result（靠恢复行补）。
  { round: 1, messages: [SEED, assistantTurn("tu1")] },
  { round: 2, messages: [msg("R2"), assistantTurn("tu2")] },
];
const BOTH_ROUNDS = [
  // 既在消息通道又在恢复侧车（去重后仍只算一次）。
  ...BASELINE_ROUNDS,
];
const RECOVERY_ROWS = [recoveryRow(1, "tu1"), recoveryRow(2, "tu2")];

test("#1281 finding-1：恢复侧车的工具结果必须计入 l0facts 重算（errorSeen/errorRepeat 与写消息通道成功逐字一致）", async () => {
  const baseline = await runGovernorPath(BASELINE_ROUNDS, []);
  const recovery = await runGovernorPath(RECOVERY_ONLY_ROUNDS, RECOVERY_ROWS);

  // 前提：baseline 确实跨轮累计到 errorRepeat=2（否则对拍无意义）。
  assert.equal(baseline.errorRepeat, 2, "baseline：同错误跨两轮 errorRepeat 应为 2");
  assert.equal(Object.values(baseline.errorSeenCounts).reduce((a, b) => a + b, 0), 2,
    "baseline：errorSeen 累计计数应为 2");

  // 核心对拍：恢复侧车那条路径必须与写成功那条逐字一致。
  assert.deepEqual(recovery.errorSeenCounts, baseline.errorSeenCounts,
    "恢复侧车路径的 errorSeen 必须与写消息通道成功路径逐字一致（旧写法会漏计⇒本行转红）");
  assert.equal(recovery.errorRepeat, baseline.errorRepeat,
    "恢复侧车路径的跨轮 errorRepeat 必须与写成功路径一致（旧写法偏低⇒本行转红）");
  assert.deepEqual(recovery.errorCounts, baseline.errorCounts,
    "恢复侧车路径重算的 errorCounts 必须与写成功路径逐字一致");
});

test("#1281 finding-1：同一条错误既在消息通道又在恢复侧车 ⇒ 去重不双计（与写成功路径一致）", async () => {
  const baseline = await runGovernorPath(BASELINE_ROUNDS, []);
  const both = await runGovernorPath(BOTH_ROUNDS, RECOVERY_ROWS);

  assert.deepEqual(both.errorSeenCounts, baseline.errorSeenCounts,
    "既在通道又在侧车时 errorSeen 必须只算一次（不双计）⇒与写成功路径一致");
  assert.equal(both.errorRepeat, baseline.errorRepeat,
    "去重后 errorRepeat 不得因侧车副本翻倍⇒必须等于写成功路径的 2");
  assert.deepEqual(both.errorCounts, baseline.errorCounts,
    "去重后 errorCounts 必须与写成功路径逐字一致");
});
