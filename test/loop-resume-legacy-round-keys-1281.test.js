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
function harness(records) {
  const store = createMemoryTranscriptStore();
  const rows = records.map((record) => ({ ...record, runId: RUN }));
  store.load = async () => rows.map((record) => ({ ...record }));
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
    toolStats: new Map(),
    persistedTranscriptLength: 0,
    governorState: { errorSeen: new Map(), runningLog: [], l0Facts: [], historyLimit: 50 },
    // 记录 restoreErrorSeen 实际收到的 l0facts（区分「存的」vs「重算的」）。
    restoreErrorSeen: (l0facts) => { restoredFrom.push(l0facts); },
    addGovernorHistory: (round, _summary, l0facts) => { fedToGovernor.push({ round, l0facts }); },
    resumeUnpersistedToolResults: [],
    resumePendingTools: [],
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
