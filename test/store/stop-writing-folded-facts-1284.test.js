// issue #1284：轮记录**停写** `foldedFacts`（持久副本只剩 `folds` 通道行），读回时由 `store.load()`
// 现场拼（读侧投影）。本文件钉的是**存储面**的四件事：
//   ① 写侧真的停了（`loadRawRows()` 的轮行一个字节都不带这一格）；
//   ② 投影只交列能证明的那几格，**不派生** `source` / `origin` / `strategy` / `summary` / `increment`；
//   ③ 旧账本逐字兼容（已经带这一格的行永不被投影改写）；
//   ④ 没有 `appendFold` / `loadFolds` 的宿主 store：不炸、也不凭空造出这一格。
// 判据口径来自实测（`test/store/message-journal-golden.test.js` 里 #1284 那一格钉的是「现拼正文与
// 当年落盘那份逐字一致」，本文件钉的是形状与兼容面）。
import test from "node:test";
import assert from "node:assert/strict";
import { runToolLoop } from "../../src/loop/orchestrator.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { projectFoldFactsOntoRoundRecords } from "../../src/store/folds.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";

/** 投影允许交出的键（= `folds` 十二列能导出的那些）；多一个就是「投影造了列里没有的事实」。 */
const PROJECTED_KEYS = new Set([
  "text", "title", "from", "to", "rounds", "partialRound", "bytes", "foldId", "seq",
]);

/** 跑一条真的会折叠的链（零 LLM：`fold-statistical`），返回同一份 store。 */
async function runFolding(runId, store, { onFoldSummary } = {}) {
  const provider = createFakeProvider([
    ...Array.from({ length: 8 }, (_, index) => ({
      content: [{ type: "tool_use", id: `t${index}`, name: "echo", input: { text: `R${index + 1}` } }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ]);
  await runToolLoop({
    provider,
    store,
    tools: [],
    executeTool: async ({ id }) => `out ${id} ${"z".repeat(600)}`,
    ...(onFoldSummary === undefined ? {} : { onFoldSummary }),
    config: {
      run: { runId, maxRounds: 10, completion: false, reflection: false },
      input: { initialUserMessage: `start ${"y".repeat(800)}` },
      folding: { context: { budgetTokens: 1000, keepRounds: 1 } },
    },
  });
  return store;
}

test("#1284-① 写侧停写：新账本的轮行不带 foldedFacts，持久副本只有 folds 通道行", async () => {
  const store = createMemoryTranscriptStore();
  await runFolding("1284-stop-write", store);
  const rawRows = await store.loadRawRows("1284-stop-write");
  const carriers = rawRows.filter((row) => row?.foldedRoundRange !== undefined);
  assert.ok(carriers.length >= 1, `前提：必须真的有承载折叠的轮行，实测 ${rawRows.length} 行`);
  for (const row of carriers) {
    assert.equal(Object.hasOwn(row, "foldedFacts"), false,
      `轮行了带 foldedRoundRange（轮 ${String(row.round)}）却还是写了 foldedFacts ⇒ 停写没生效`);
  }
  const folds = await store.loadFolds("1284-stop-write");
  assert.ok(folds.length === carriers.length, `一折一行：folds=${folds.length} 载体行=${carriers.length}`);
  for (const row of folds) {
    assert.equal(typeof row.description, "string");
    assert.ok(row.description.length > 0, "description 是 not null 列，替代物正文必须落在里面");
  }
});

test("#1284-② 读侧投影：只交列能证明的键，正文与 description 逐字一致，且不派生来源", async () => {
  const store = createMemoryTranscriptStore();
  await runFolding("1284-projection", store);
  const records = await store.load("1284-projection");
  const withFacts = records.filter((record) => record?.foldedFacts !== undefined);
  assert.ok(withFacts.length >= 1, "读回时必须能把替代物补回承载轮（否则现场拼没生效）");
  const folds = await store.loadFolds("1284-projection");
  const descriptions = new Set(folds.map((row) => row.description));
  for (const record of withFacts) {
    const facts = record.foldedFacts;
    for (const key of Object.keys(facts)) {
      assert.ok(PROJECTED_KEYS.has(key), `投影多交了列里没有的键 ${key}：${JSON.stringify(Object.keys(facts))}`);
    }
    assert.equal(descriptions.has(facts.text), true,
      "投影的 text 必须逐字等于通道里那一折的 description（同一份正文，不是另算的副本）");
    assert.equal(Number.isSafeInteger(facts.from) && Number.isSafeInteger(facts.to), true,
      "区间两格由 from_round / cut_round 直接导出");
    // 载体认对的证据：这一行自己就带着同一区间。
    assert.deepEqual(record.foldedRoundRange, { from: facts.from, to: facts.to },
      "投影必须挂在区间相符的那条轮行上（挂错行=挂到别的轮去）");
    // 不是列的那几格：新账本上必须**缺席**（无事实不写键），不得被猜成 llm/statistical。
    for (const key of ["source", "origin", "strategy", "summary", "increment", "fingerprint", "truncated"]) {
      assert.equal(Object.hasOwn(facts, key), false, `投影不许派生 ${key}`);
    }
  }
});

test("#1284-③ 旧账本逐字兼容：已带 foldedFacts 的轮记录不被投影改写（连键序都不动）", () => {
  const legacy = {
    text: "当年的替代物正文",
    source: "llm",
    origin: "semantic",
    strategy: "fold-llm",
    from: 1,
    to: 3,
    rounds: 3,
    bytes: 24,
    truncated: true,
    increment: { from: 1, to: 3, rounds: 3, text: "本折机械增量" },
    toolCalls: [{ name: "echo", count: 2 }],
    foldId: "sha256:legacy",
    seq: 1,
  };
  const records = [{ round: 4, foldedRoundRange: { from: 1, to: 3 }, foldedFacts: legacy }];
  const foldRows = [{
    foldId: "sha256:new", seq: 2, fromRound: 1, cutRound: 3, rounds: 3,
    description: "新通道里那一折", bytes: 21, createdAt: "2026-01-01T00:00:00.000Z",
  }];
  const out = projectFoldFactsOntoRoundRecords(records, foldRows);
  assert.equal(out[0].foldedFacts, legacy, "已带这一格的行必须原样引用返回（不 clone、不改写）");
  assert.deepEqual(Object.keys(out[0].foldedFacts), Object.keys(legacy), "键序也不许动");
});

test("#1284-③b 纯函数边界：无折叠行 / 空账本一律原样返回（零改写）", () => {
  const records = [{ round: 1 }, { round: 2, foldedRoundRange: { from: 1, to: 1 } }];
  assert.equal(projectFoldFactsOntoRoundRecords(records, []), records, "没有折叠行 ⇒ 原引用返回");
  const empty = [];
  assert.equal(projectFoldFactsOntoRoundRecords(empty, [{ foldId: "f", seq: 1, description: "x" }]), empty,
    "空账本 ⇒ 原引用返回");
  assert.equal(projectFoldFactsOntoRoundRecords(records, null), records, "通道缺席（null）⇒ 原样，不抛");
});

test("#1284-③c 一轮里折两次 ⇒ 同一行上的两折区间取并，rounds 跟着区间重算", () => {
  const rows = [
    { foldId: "f1", seq: 1, fromRound: 1, cutRound: 2, rounds: 2, description: "第一折", bytes: 9 },
    { foldId: "f2", seq: 2, fromRound: 3, cutRound: 3, rounds: 1, description: "第二折", bytes: 9 },
  ];
  // 只有一条承载行（一轮里连折两次，写侧只留下一条 `foldedRoundRange`）⇒ 两折都落它，区间并起来。
  const records = [{ round: 4, foldedRoundRange: { from: 1, to: 2 } }];
  const facts = projectFoldFactsOntoRoundRecords(records, rows)[0].foldedFacts;
  assert.equal(facts.from, 1);
  assert.equal(facts.to, 3);
  assert.equal(facts.rounds, 3, "rounds = 区间覆盖轮数（#1046 的口径），不是最后那一折的 rounds");
  assert.equal(facts.foldId, "f2", "正文取最后被赋值的那一折（与停写前重复赋值者赢一致）");
});

test("#1284-④ 宿主 store 没有 loadFolds/appendFold：不抛、也不凭空造出 foldedFacts", async () => {
  const base = createMemoryTranscriptStore();
  const store = { ...base };
  for (const key of ["loadFolds", "appendFold"]) {
    Object.defineProperty(store, key, { value: undefined, enumerable: false, configurable: true });
  }
  await runFolding("1284-no-fold-channel", store);
  const records = await store.load("1284-no-fold-channel");
  assert.ok(records.length > 0, "账本还得读得出来");
  assert.equal(records.some((record) => record?.foldedFacts !== undefined), false,
    "没有折叠通道就没有持久副本 ⇒ 不许凭空造出这一格（遗留：新折的替代物只剩内存账本）");
});
