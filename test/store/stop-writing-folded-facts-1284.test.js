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
import { foldIdentityKey, foldRecordsFromRoundRecords, mergeFoldRecords, projectFoldFactsOntoRoundRecords } from "../../src/store/folds.js";
import { decodeFoldTextSentinel } from "../../src/store/fold-record.js";
import { createHash } from "node:crypto";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";

/** 投影允许交出的键（= `folds` 十二列能导出的那些）；多一个就是「投影造了列里没有的事实」。 */
const PROJECTED_KEYS = new Set([
  "text", "title", "from", "to", "rounds", "partialRound", "bytes", "foldId", "seq",
]);

/** 跑一条真的会折叠的链（零 LLM：`fold-statistical`），返回同一份 store。 */
async function runFolding(runId, store, { onFoldSummary, onEvent } = {}) {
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
    // 降级诊断走 `capabilities.hooks.onEvent`（与 `test/store-folds-channel.test.js` 同一接法）。
    ...(onEvent === undefined ? {} : { capabilities: { hooks: { onEvent } } }),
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

test("#1284-④ 评审 P1-2：store 没有 appendFold ⇒ 轮记录那份**恢复为持久退路**（事实不静默消失）", async () => {
  const base = createMemoryTranscriptStore();
  const store = { ...base };
  for (const key of ["loadFolds", "appendFold"]) {
    Object.defineProperty(store, key, { value: undefined, enumerable: false, configurable: true });
  }
  await runFolding("1284-no-fold-channel", store);
  const records = await store.load("1284-no-fold-channel");
  assert.ok(records.length > 0, "账本还得读得出来");
  const carriers = records.filter((record) => record?.foldedFacts !== undefined);
  assert.ok(carriers.length >= 1,
    "通道不存在的 run：折叠事实必须留在轮记录上（修前：只剩内存账本 + 可选钩子，重启后就没了）");
  for (const record of carriers) {
    const facts = record.foldedFacts;
    assert.equal(typeof facts.text === "string" && facts.text.length > 0, true,
      "退路给的是当年那一份完整事实（含正文），不是空壳");
    assert.equal(Number.isSafeInteger(facts.seq), true, "身份两格照旧在（#567 口径）");
  }
  // 反向证：这些行不是投影造的投影形状——投影形状只交得出列里有的那几格，这里带着非列键 `source`。
  assert.equal(Object.hasOwn(carriers[0].foldedFacts, "source"), true,
    "退路是写侧那一份原样事实（不是读侧投影拼出来的最小形状）");
});

test("#1284-④b 评审 P1-2：appendFold 这一次写不成 ⇒ 同样留持久退路，并且响亮报出", async () => {
  const base = createMemoryTranscriptStore();
  const store = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    appendFold: async () => { throw new Error("宿主侧写通道失败（本用例注入）"); },
    loadFolds: async () => [],
  });
  const events = [];
  await runFolding("1284-append-fold-throws", store, { onEvent: (/** @type {any} */ event) => events.push(event) });
  const records = await store.load("1284-append-fold-throws");
  const carriers = records.filter((record) => record?.foldedFacts !== undefined);
  assert.ok(carriers.length >= 1, "写不成不等于没发生：事实必须留在轮记录上");
  const channel = await store.loadFolds("1284-append-fold-throws");
  assert.deepEqual(channel, [], "通道里确实一行都没有（写不成）");
  // 评审二轮 P3：这一格声称「响亮报出」，那就必须真断言那条诊断（修前 `onEvent` 被设成 undefined，
  // 断言面只剩退路与空通道）。
  const diagnostics = events.filter((event) => event?.type === "store_folds_channel_absent");
  assert.equal(diagnostics.length, 1,
    `整个 run 恰好一次降级诊断，实测 ${diagnostics.length}：${JSON.stringify(events.map((event) => event?.type))}`);
  assert.equal(diagnostics[0].code, "store_folds_channel_write_failed",
    "「这次写不成」与「宿主没实现」靠 `code` 区分（#971 口径）");
  assert.equal(diagnostics[0].method, "appendFold");
  assert.match(String(diagnostics[0].error), /宿主侧写通道失败/u, "错误原文要带进诊断，宿主才知道为什么");
  assert.match(String(diagnostics[0].detail), /durable fallback on this round's record/u,
    "文案必须说清「这一折留在轮记录上、不会进通道」");
  // 反向证：诊断不只是事件——`onEvent` 缺席时 run state 也要留痕（判据 14 同口径）。
  const state = await store.loadRunState?.("1284-append-fold-throws");
  if (state !== undefined) {
    assert.equal(state?.deterministic?.storeFoldsChannelWriteFailed, true,
      "run state 的 deterministic 层要查得到这次降级");
  }
});

// ---- PR #1288 一轮评审补的三格能红用例（P1-1 / P2-4 / P2-5）----

test("#1284-P1-1 带 `## ` 小节的模型折：正文必须完整进 `description`，投影逐字拿回原正文", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  // 这就是 `fold-llm` 交回**带小节**摘要时引擎递给 `buildFoldedFacts` 的形状：`text` 是正文（含三节），
  // `summary` 只是模型那行短描述（`orchestrator` 把 `strategyFoldSummary.description` 传进 `input.summary`）。
  // 评审 P1-1 的 bug 正是这一支：优先序拿 `summary` 当正文 ⇒ 通道只存短描述，正文再也恢复不出来。
  const body = "## 行动\n改了 folds.js 的对号段\n## 遗留\nP1-2 的持久退路\n## 关键词\n投影 逐字";
  const facts = /** @type {Record<string, unknown>} */ (buildFoldedFacts({
    text: body,
    origin: "semantic",
    summary: "一句话短描述",
    title: "短标题",
    incrementText: "机械增量正文",
    roundRange: { from: 1, to: 3 },
    rounds: 3,
    fingerprint: "fp-1284-p1",
    foldId: "fold-1284-p1",
    seq: 1,
    source: "llm",
    strategy: "fold-llm",
  }));
  assert.equal(facts.text, body, "前提：这份 facts 的正文就是带小节的 body（与短描述不同）");
  const row = toFoldRecord(facts, { runId: "1284-p1", cutRound: 3, cutMsgSeq: 1 });
  assert.equal(row.description, body, "description 必须存正文本体，不是短描述");
  assert.ok(row.description.includes("## 遗留"), "三节一节都不许丢");
  const out = projectFoldFactsOntoRoundRecords(
    [{ round: 4, foldedRoundRange: { from: 1, to: 3 } }],
    [row],
  );
  assert.equal(out[0].foldedFacts.text, body, "投影出来的 text 必须与停写前轮记录上那份逐字一致");
  assert.equal(out[0].foldedFacts.text.includes("一句话短描述"), false,
    "反向证：短描述没有顶替正文");
});

test("#1284-P2-4 一轮里连折两次 ⇒ 两折都挂回**同一条**载体行（合并成一条，不派到隔壁轮）", () => {
  const records = [
    { round: 5, foldedRoundRange: { from: 1, to: 4 } },   // 写侧把两次的区间并成了一条
    { round: 6, foldedRoundRange: { from: 5, to: 5 } },
  ];
  const rows = [
    { foldId: "a", seq: 1, fromRound: 1, cutRound: 2, rounds: 2, description: "第一折正文", bytes: 12 },
    { foldId: "b", seq: 2, fromRound: 3, cutRound: 4, rounds: 1, description: "第二折正文", bytes: 12 },
  ];
  const out = projectFoldFactsOntoRoundRecords(structuredClone(records), rows);
  assert.ok(out[0].foldedFacts !== undefined, "两折都必须落在区间包住它们的那条行（轮 5）上");
  assert.equal(out[1].foldedFacts, undefined,
    "轮 6 那条不该被捡走（修前：第二折被「按顺序找空位」那一遍派到这里）");
  assert.equal(out[0].foldedFacts.foldId, "b", "正文取最后被赋值的那一折");
  assert.deepEqual({ from: out[0].foldedFacts.from, to: out[0].foldedFacts.to }, { from: 1, to: 4 },
    "区间取并（与写侧 foldedRoundRange 同口径）");
});

test("#1284-P2-5 合并区间的空档不算进 rounds（折 1–2 与 4–4 ⇒ rounds 3，不是 4）", () => {
  const records = [{ round: 5, foldedRoundRange: { from: 1, to: 4 } }];
  const withRounds = [
    { foldId: "a", seq: 1, fromRound: 1, cutRound: 2, rounds: 2, description: "第一折" },
    { foldId: "b", seq: 2, fromRound: 4, cutRound: 4, rounds: 1, description: "第二折" },
  ];
  const merged = projectFoldFactsOntoRoundRecords(structuredClone(records), withRounds)[0].foldedFacts;
  assert.equal(merged.rounds, 3, "各折 rounds 之和（第 3 轮根本没折）");
  assert.notEqual(merged.rounds, merged.to - merged.from + 1, "反向证：不是并区间的跨度");
  // 旧行没有 `rounds` 列：按**各折自己的**区间长度累加，同样不数空档。
  const legacyRows = [
    { foldId: "a", seq: 1, fromRound: 1, cutRound: 2, description: "第一折" },
    { foldId: "b", seq: 2, fromRound: 4, cutRound: 4, description: "第二折" },
  ];
  const legacy = projectFoldFactsOntoRoundRecords(structuredClone(records), legacyRows)[0].foldedFacts;
  assert.equal(legacy.rounds, 3, "缺 rounds 列时按各折自身区间累加（2 + 1）");
});

// ---- PR #1288 一轮评审 P2-3：机械折的正文必须**从被折轮次现拼**（列里那份只是当年算好的副本）----

/** 引擎自写的机械替代物（同一把尺子算出来的，用来当「列里存的那一份」）。 */
async function mechanicalText(messages, range, hint) {
  const { summarizeFoldedPayload } = await import("../../src/compact/fold-statistical.js");
  const { clampFactsText, FOLDED_FACTS_MAX_BYTES } = await import("../../src/compact/fold-summary-journal.js");
  return clampFactsText(String(summarizeFoldedPayload(messages, {
    ...range, recoveryHint: hint,
  })).trim(), FOLDED_FACTS_MAX_BYTES).text;
}

function toolRound(round, text) {
  return {
    round,
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: `t${round}`, name: "echo", input: { text } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `t${round}`, content: `out ${round}` }] },
    ],
  };
}

test("#1284-P4 方向变更（#1289）：投影就读列内正文 ⇒ 被折轮次被改写也**不再**改变读出的 text", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2"), { round: 3, foldedRoundRange: { from: 1, to: 2 } }];
  const stored = await mechanicalText(
    [...ledger[0].messages, ...ledger[1].messages], { from: 1, to: 2, count: 2 }, hint);
  const row = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "m", foldId: "m",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  assert.equal(row.description, stored, "写侧：正文原样存进 `description`（不再加哨兵前缀）");

  const projected = (records) => projectFoldFactsOntoRoundRecords(records, [row])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts;
  assert.equal(projected(structuredClone(ledger)).text, stored,
    "被折轮次未变 ⇒ 读出的与列里那份逐字相同");
  // 方向变更的核心：正文属于**列**，不属于被折的那些轮 ⇒ 轮次被改写也不动它。
  const edited = structuredClone(ledger);
  edited[1].messages[0].content[0].input.text = "被宿主改写过的 R2";
  assert.equal(projected(edited).text, stored,
    "反向证：修前这里会从被折轮次重抽，读出的 text 会跟着轮次内容变");
  // 列里没正文 ⇒ 不伪造（旧行为是从被折轮次拼一段区间行 + 工具清单）。
  const blank = structuredClone(row);
  blank.description = "";
  const fromBlank = projectFoldFactsOntoRoundRecords(structuredClone(ledger), [blank])
    .find((record) => record?.foldedFacts !== undefined);
  assert.equal(fromBlank === undefined || Object.hasOwn(fromBlank.foldedFacts, "text"), false,
    "无列 ⇒ 无 text 键（不拿重抽结果伪造一格里没有的事实）");
});

test("#1284-P1-1e 引擎级对拍：带 `## ` 小节的模型折，正文完整落进通道并被 load() 逐字拼回", async () => {
  const { createFoldLlmStrategy } = await import("../../src/compact/fold-llm.js");
  const sections = "## 行动\n改了 folds.js 的对号段\n## 遗留\nP1-2 的持久退路\n## 关键词\n投影 逐字";
  const strategy = createFoldLlmStrategy({
    summarizer: async () => `标题：短标题\n描述：一句话短描述\n${sections}`,
  });
  const runId = "1284-p1-llm";
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    ...Array.from({ length: 6 }, (_, index) => ({
      content: [{ type: "tool_use", id: `m${index}`, name: "echo", input: { text: `M${index + 1}` } }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾" }], stopReason: "end_turn" },
  ]);
  await runToolLoop({
    provider,
    store,
    tools: [],
    executeTool: async ({ id }) => `out ${id} ${"q".repeat(500)}`,
    capabilities: { ports: { strategy } },
    config: {
      run: { runId, maxRounds: 10, completion: false, reflection: false },
      input: { initialUserMessage: `start ${"w".repeat(900)}` },
      folding: { context: { budgetTokens: 900, keepRounds: 1 } },
    },
  });
  const rows = (await store.loadFolds(runId)).filter((row) => typeof row.description === "string");
  assert.ok(rows.length >= 1, `前提：模型折要落进 folds 通道，实测 ${JSON.stringify((await store.loadFolds(runId)).map((r) => Object.keys(r)))}`);
  const records = await store.load(runId);
  const carriers = records.filter((record) => record?.foldedFacts !== undefined);
  assert.ok(carriers.length >= 1, "模型折的替代物必须能由 load() 拼回承载轮");
  const withSections = rows.filter((row) => row.description.includes("## 遗留"));
  assert.ok(withSections.length >= 1,
    `通道里必须存着带小节的正文本体（评审 P1-1：只存短描述就是丢正文），实测：${JSON.stringify(rows.map((row) => row.description.slice(0, 40)))}`);
  const texts = new Set(carriers.map((record) => record.foldedFacts.text));
  for (const row of withSections) {
    assert.equal(texts.has(row.description), true, "投影出来的 text 必须逐字等于通道里那份正文");
  }
  assert.equal(carriers.some((record) => record.foldedFacts.text === "一句话短描述"), false,
    "反向证：短描述没有顶替正文");
});

test("#1284-④c 评审二轮 P1：只有 appendFold、没有 loadFolds ⇒ 折行照写通道，但**同时**留轮记录退路，诊断点名缺读端", async () => {
  const base = createMemoryTranscriptStore();
  const store = /** @type {any} */ ({ ...base });
  // 只删读端：写端齐全的宿主 store（评审点出的正是这个组合——修前 `orchestrator.js` 只看
  // `appendFold` 是否存在，于是折行写进通道、轮记录不附事实，而续跑的合并读拿不到 `loadFolds`
  // 就把通道当空 ⇒ 那份替代物永远读不回来）。
  Object.defineProperty(store, "loadFolds", { value: undefined, enumerable: false, configurable: true });
  assert.equal(typeof store.appendFold, "function", "前提：写端在");
  assert.equal(typeof store.loadFolds, "undefined", "前提：读端缺席");
  const runId = "1284-write-only-channel";
  const events = [];
  await runFolding(runId, store, { onEvent: (/** @type {any} */ event) => events.push(event) });

  const rawRows = await store.loadRawRows(runId);
  const carriers = rawRows.filter((row) => row?.foldedFacts !== undefined);
  assert.ok(carriers.length >= 1,
    "可写不可读的 store：折的事实必须留在轮记录上（修前：只有通道行，续跑读不回来）");
  for (const row of carriers) {
    assert.equal(typeof row.foldedFacts.text === "string" && row.foldedFacts.text.length > 0, true,
      "退路给的是完整事实（含替代物正文）");
    assert.equal(Object.hasOwn(row.foldedFacts, "foldId"), true, "身份键在（合并读按它去重）");
  }
  const channelRows = await base.loadFolds(runId);
  assert.ok(channelRows.length >= 1, "通道那边照旧写：宿主日后补上读端就有数据");
  // 两份副本并存 ⇒ 必须**真调合并读**证明同一折只留一条、且赢的是通道行（评审三轮 P3：
  // 原来那句 `channelRows.length < carriers.length + channelRows.length` 是恒真式，什么都没验）。
  const roundFacts = foldRecordsFromRoundRecords(carriers);
  const shared = channelRows.filter((row) => roundFacts.some(
    (facts) => foldIdentityKey(facts) === foldIdentityKey(row)));
  assert.ok(shared.length >= 1,
    `两份副本必须真的重叠才谈去重（通道 ${String(channelRows.length)} 条 / 轮记录 ${String(roundFacts.length)} 条）`);
  const merged = mergeFoldRecords({ channelRows, roundFacts });
  const identities = merged.map((fold) => foldIdentityKey(fold));
  assert.equal(new Set(identities).size, identities.length, "合并读不许把同一折读成两条");
  for (const row of shared) {
    const winner = merged.find((fold) => foldIdentityKey(fold) === foldIdentityKey(row));
    assert.equal(Object.hasOwn(winner, "source"), false,
      "赢的必须是**通道行**导出的那份：十二列证不出 `source`，只有轮记录退路那份带得出");
    assert.equal(Object.hasOwn(winner, "origin"), false, "同上——`origin` 也只有退路那份有");
    // `fromFoldRecords` 的 `text` 是**累计**正文（契约如此，`increment.text` 才是单折那一份），
    // 而轮记录退路那份是单折的 ⇒ 这里只能验「通道那份以本折正文结尾」，两份的形状差别记进遗留。
    assert.ok(String(winner.text).endsWith(decodeFoldTextSentinel(row.description).body),
      "正文取通道那一列（哨兵已剥，累计正文以本折那份收尾）");
    assert.equal(winner.increment.text, decodeFoldTextSentinel(row.description).body,
      "单折那一份在 `increment.text`（渲染适配器吃它），且已剥哨兵");
  }

  const diagnostics = events.filter((event) => event?.type === "store_folds_channel_absent");
  assert.equal(diagnostics.length, 1,
    `恰好一次降级诊断，实测 ${diagnostics.length}：${JSON.stringify(events.map((event) => event?.type))}`);
  assert.equal(diagnostics[0].method, "loadFolds", "诊断必须点名缺的是**读端**（不是 appendFold）");
  assert.equal(diagnostics[0].code, undefined, "「没实现」那一族不带 write_failed 码");
  assert.match(String(diagnostics[0].detail), /needs BOTH .appendFold./u,
    "文案要说清「通道要可写**且**可读才算接住」");

  // 反向证：读端齐全的同一份 store 上，轮记录**不该**多出这一格（停写口径没被放宽成双写）。
  const full = createMemoryTranscriptStore();
  await runFolding("1284-full-channel", full);
  const fullRows = await full.loadRawRows("1284-full-channel");
  assert.equal(fullRows.some((row) => row?.foldedFacts !== undefined), false,
    "读写齐全的 store：轮记录仍然一个字都不带 foldedFacts");
});

test("#1284-P4b 读侧只读兼容：老机械行的哨兵行被剥掉，模型正文冒名（签名对不上）则一字不动", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const { createHash } = await import("node:crypto");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2"), { round: 3, foldedRoundRange: { from: 1, to: 2 } }];
  const stored = await mechanicalText(
    [...ledger[0].messages, ...ledger[1].messages], { from: 1, to: 2, count: 2 }, hint);
  const sig = (boundary, body) => createHash("sha256").update(`${boundary}|${body}`, "utf8")
    .digest("hex").slice(0, 10);
  const base = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "legacy", foldId: "legacy",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  const project = (description) => projectFoldFactsOntoRoundRecords(structuredClone(ledger), [{ ...base, description }])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts.text;

  // ① 当年那版写侧落过哨兵的老机械行：只剥首行，正文逐字不变（判据：与改前逐字相同）。
  assert.equal(project(`[erix:fold-text mechanical sig=${sig("", stored)}]\n${stored}`), stored,
    "老机械行读出的 text 必须与改前逐字相同");
  assert.equal(project(
    `[erix:fold-text mechanical sig=${sig("round=3 whole=2 head=12", stored)} round=3 whole=2 head=12]\n${stored}`),
    stored, "带部分轮边界的老行同样只剥首行");
  // ② 模型正文恰好以一行像哨兵的东西开头（签名对不上）⇒ 那一行本来就是正文。
  const forged = `[erix:fold-text mechanical sig=0000000000]\n${stored}`;
  assert.equal(project(forged), forged, "签名对不上 ⇒ 不剥前缀");
  // ③ 模型折（`origin === "semantic"`）今天写出去就是正文本身，没有前缀可剥。
  const modelRow = toFoldRecord(buildFoldedFacts({
    text: "## 行动\n模型写的正文", summary: "模型的短描述", source: "llm", strategy: "fold-llm",
    title: "模型标题", roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "mm", foldId: "mm",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  assert.equal(modelRow.description.startsWith("[erix:fold-text"), false, "新行一律不带哨兵");
  assert.equal(project(modelRow.description), modelRow.description, "模型折：列内就是权威");
});

test("#1284-P4c 合并读与渲染适配器仍不许把老行的哨兵交给模型（三条读路都在剥）", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const { foldRecordsToFacts, mergeFoldRecords } = await import("../../src/store/folds.js");
  const { foldRowToRenderInput } = await import("../../src/compact/history-block.js");
  const { createHash } = await import("node:crypto");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2")];
  const stored = await mechanicalText(
    [...ledger[0].messages, ...ledger[1].messages], { from: 1, to: 2, count: 2 }, hint);
  const fresh = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "render-1", foldId: "render-1",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  assert.equal(fresh.description.includes("[erix:fold-text"), false, "前提：新行不带哨兵");
  const sig = createHash("sha256").update(`|${stored}`, "utf8").digest("hex").slice(0, 10);
  const row = { ...fresh, description: `[erix:fold-text mechanical sig=${sig}]\n${stored}` };

  const sources = {
    "foldRecordsToFacts": foldRecordsToFacts([row])[0],
    "mergeFoldRecords（resume 合并读）": mergeFoldRecords({ channelRows: [row], roundFacts: [] })[0],
  };
  for (const [label, facts] of Object.entries(sources)) {
    for (const key of ["text", "summary"]) {
      assert.equal(String(facts[key] ?? "").includes("[erix:fold-text"), false,
        `${label} 的 ${key} 不许带哨兵（history-block 优先吃 summary）`);
    }
    assert.equal(String(facts.increment?.text ?? "").includes("[erix:fold-text"), false,
      `${label} 的 increment.text 不许带哨兵（detailText 吃它）`);
    assert.ok(String(facts.summary).includes("已折叠。"), `${label}：剥完还是那句正文`);
  }
  const rendered = foldRowToRenderInput(row, 0);
  assert.equal(String(rendered.description).includes("[erix:fold-text"), false, "渲染输入里不许出现哨兵");
  assert.ok(String(rendered.description).includes("已折叠。"), "渲染出来的仍是那句正文");
});

// ===== issue #1291：真实 case 找出的读侧缺陷 =====

test("#1291-①a：loose 兜底跳过已带 foldedFacts 的老行、挂到能接的新通道行（不静默丢折）", () => {
  // 混合账本：index0 是没带 `foldedFacts` 的新通道行（round 4，非载体）；index1 是带旧格的老载体行，
  // 且**排在最后**。f1 精确命中老载体（旧账本原样 ⇒ f1 被丢，是既定口径）；f2 切点在载体区间之外、
  // 又没有别的载体 ⇒ 落到 loose。老代码 loose 兜底无脑挂 `records.length - 1`（那条带旧格的老行）⇒
  // 收尾 map 因它带旧格整行跳过 ⇒ f2 既没合并也没落到 index0，**静默消失**。
  const legacy = { foldId: "legacy", seq: 1, from: 1, to: 2, ranges: [{ from: 1, to: 2 }], text: "老折" };
  const records = [
    { round: 4 },
    { round: 2, foldedRoundRange: { from: 1, to: 2 }, foldedFacts: structuredClone(legacy) },
  ];
  const rows = [
    { foldId: "f1", seq: 1, fromRound: 1, cutRound: 2, description: "老折" },
    { foldId: "f2", seq: 2, fromRound: 1, cutRound: 5, description: "被丢的那一折" },
  ];
  const out = projectFoldFactsOntoRoundRecords(structuredClone(records), rows);
  assert.equal(out[0].foldedFacts?.text, "被丢的那一折", "loose 兜底应落到能接的新通道行（老代码这里 undefined ⇒ 红）");
  assert.equal(out[0].foldedFacts?.foldId, "f2");
  assert.equal(out[1].foldedFacts.foldId, "legacy", "反向证：老载体行仍逐字保留旧 foldedFacts（f1 的丢是既定口径）");
});

test("#1291-①b：所有行都带旧 foldedFacts、无处可放 ⇒ 兜底并入最后一行不丢折（反向证：旧格内容仍在）", () => {
  // 两行都带旧 `foldedFacts` 且无 `foldedRoundRange`（无载体）⇒ 五遍对号都配不上，loose 也挑不到一条
  // 能接的行 ⇒ 兜底并入最后一行，且该行原有 `foldedFacts` 必须一并保住（mergeSameRoundFacts 拉进旧格）。
  const records = [
    { round: 2, foldedFacts: { foldId: "L1", seq: 1, from: 1, to: 2, text: "老折1" } },
    { round: 3, foldedFacts: { foldId: "L2", seq: 2, from: 3, to: 3, text: "老折2" } },
  ];
  const rows = [{ foldId: "far", seq: 9, fromRound: 8, cutRound: 9, description: "无处可放的新折" }];
  const out = projectFoldFactsOntoRoundRecords(structuredClone(records), rows);
  const last = out[out.length - 1].foldedFacts;
  assert.ok(String(last.text).includes("无处可放的新折"), "无处可放的折被并入最后一行（老代码这里被静默丢 ⇒ 红）");
  assert.ok(String(last.text).includes("老折2"), "反向证：该行原有 foldedFacts 内容仍在（只增不丢）");
  assert.equal(out[0].foldedFacts.foldId, "L1", "未被选中的行不动");
});

test("#1291-①c：强制合并前按身份去重 ⇒ 已匹配的旧折 f1 不被重复计入（评审 P2）", () => {
  // 老行带 `foldedFacts: f1`，通道里既有 `f1`（会被精确/包住等遍匹到这行）又有一条落不了位的 `f2`。
  // 前面的匹配已把 `f1` 放进 `ordered`；若强制分支再把 `prior`（=f1）与 `ordered` 一起合并 ⇒ 正文
  // 变成「f1 / f1 / f2」、`rounds` 把 f1 算两次。修后按 `foldIdentityKey` 去重、通道赢 ⇒ 只一份 f1。
  const records = [
    { round: 2, foldedRoundRange: { from: 1, to: 3 },
      foldedFacts: { foldId: "f1", seq: 1, from: 1, to: 3, rounds: 3, text: "F1正文" } },
  ];
  const rows = [
    { foldId: "f1", seq: 1, fromRound: 1, cutRound: 3, description: "F1正文" },
    { foldId: "f2", seq: 2, fromRound: 5, cutRound: 6, description: "F2正文" },
  ];
  const out = projectFoldFactsOntoRoundRecords(structuredClone(records), rows);
  const merged = out[out.length - 1].foldedFacts;
  assert.equal(String(merged.text).split("F1正文").length - 1, 1,
    "f1 只出现一次（旧代码把 prior=f1 与 ordered 里的 f1 一起并 ⇒ 两次 ⇒ 红）");
  assert.equal(merged.text, "F1正文\nF2正文", "正文 = 去重后的两段");
  assert.ok(String(merged.text).includes("F2正文"), "无处可放的 f2 仍在");
  assert.equal(merged.rounds, 5, "rounds = f1(3)+f2(2)，不重复计 f1（旧代码会算成 8）");
});

test("#1291-③：foldIdentityKey 让无身份（三无）行不互相碰撞", () => {
  // 三条畸形行：无 foldId/fingerprint/from/to/text，只靠 seq 区分。
  const a = { seq: 1, rounds: 2 };
  const b = { seq: 2, rounds: 2 };
  const c = { seq: 3, rounds: 2 };
  assert.notEqual(foldIdentityKey(a), foldIdentityKey(b),
    '无身份行不得因哈希输入恒为 [null,null,""] 而碰撞（老代码这里同键 ⇒ 红）');
  assert.equal(new Set([foldIdentityKey(a), foldIdentityKey(b), foldIdentityKey(c)]).size, 3,
    "去重时三条各占一键（老实现会坦缩成一条）");
  // 反向证 1：同内容仍逐次同键（可复现）。
  assert.equal(foldIdentityKey(a), foldIdentityKey({ seq: 1, rounds: 2 }));
  // 反向证 2：有身份的行不受影响——foldId 优先，seq 不参与。
  assert.equal(foldIdentityKey({ foldId: "x", seq: 1 }), foldIdentityKey({ foldId: "x", seq: 2 }));
  // 反向证 3：有 from/to/text 的旧形状行输入不变 ⇒ 既有键逐字不动。
  assert.equal(foldIdentityKey({ from: 1, to: 2, text: "旧折" }),
    `tx:${createHash("sha256").update(JSON.stringify([1, 2, "旧折"])).digest("hex")}`);
  // 反向证 4：真·全同（三无且 seq/rounds 也一样）仍算同一条。
  assert.equal(foldIdentityKey({ seq: 7 }), foldIdentityKey({ seq: 7 }));
});

