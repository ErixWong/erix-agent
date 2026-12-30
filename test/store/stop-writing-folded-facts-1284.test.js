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

test("#1284-P2-3 机械折：投影从被折轮次重抽 ⇒ 改了被折轮次的内容，拼出来的文本跟着变", async () => {
  const { composeFoldFactsText } = await import("../../src/compact/fold-text-compose.js");
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2"), { round: 3, foldedRoundRange: { from: 1, to: 2 } }];
  const foldedMessages = [...ledger[0].messages, ...ledger[1].messages];
  // 当年落盘的 `foldedFacts.text`（写侧算出来的那一份，哨兵之前）。
  const stored = await mechanicalText(foldedMessages, { from: 1, to: 2, count: 2 }, hint);
  // **走真的写侧**造折叠行：机械折（`origin === "mechanical"`）会被落上哨兵行。
  const row = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "m", foldId: "m",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  assert.match(row.description, /^\[erix:fold-text mechanical sig=[0-9a-f]{10}\]\n【上下文折叠·/u,
    "机械折的正文前面必须有哨兵行——读侧只有凭它才敢重算（不再看文本长相）");

  const projected = (records) => projectFoldFactsOntoRoundRecords(records, [row])
    .find((record) => record?.foldedFacts !== undefined);
  // ① 轮次没变 ⇒ 现拼与列里那份逐字相同（golden 逐字一致的机理就在这条上）。
  const same = projected(structuredClone(ledger)).foldedFacts;
  assert.equal(same.text, stored, "被折轮次未变 ⇒ 现场拼出的必须与当年落盘那份逐字一致");

  // ② 改了被折轮次里的工具入参 ⇒ 拼出来的必须跟着变（修前：把列内副本 echo 回去，永远不变）。
  const edited = structuredClone(ledger);
  edited[1].messages[0].content[0].input.text = "被宿主改写过的 R2";
  const changed = projected(edited).foldedFacts;
  assert.notEqual(changed.text, stored, "反向证：列内副本不再顶替从轮次重抽的结果");
  assert.ok(changed.text.includes("被宿主改写过的 R2"), "工具清单确实从被折轮次重抽");
  assert.ok(changed.text.endsWith(hint), "提示行从列里原样接回（它不属于轮次，重算不出来）");

  // ③ 把 `description` 清空与否，结果一致：都走同一条重抽路径。
  const cleared = structuredClone(row);
  cleared.description = "";
  const fromEmpty = projectFoldFactsOntoRoundRecords(structuredClone(ledger), [cleared])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts;
  assert.equal(composeFoldFactsText({ fold: { ...row, description: "" }, rounds: foldedMessages, recoveryHint: hint }),
    stored, "description 清空 + 显式给提示行 ⇒ 与列内那份逐字相同");
  assert.ok(typeof fromEmpty.text === "string" && fromEmpty.text.includes("echo"),
    "列内为空时仍从轮次重抽（区间行 + 工具清单）");

  // ④ 模型折不得被重抽：列里是模型正文，轮次算不出它。
  const modelRow = { foldId: "g", seq: 1, fromRound: 1, cutRound: 2, rounds: 2, description: "## 行动\n模型写的正文\n## 遗留\n无\n" };
  const model = projectFoldFactsOntoRoundRecords(structuredClone(ledger), [modelRow])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts;
  assert.equal(model.text, modelRow.description, "模型折的正文只能来自列（重抽会把它换成机械文本）");
});

test("#1284-P2-3b 评审二轮 P2-3：模型正文**恰好以引擎那句范围行开头** ⇒ 不被重抽覆盖（前缀判据的能红点）", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2"), { round: 3, foldedRoundRange: { from: 1, to: 2 } }];
  const foldedMessages = [...ledger[0].messages, ...ledger[1].messages];
  // 模型这一折交回的正文，长得跟引擎的机械替代物**一模一样**（`fold-llm.js` 把解析后的模型正文
  // 直接当摘要文本，模型完全可能复述一遍上一折的范围行）。
  const lookalike = await mechanicalText(foldedMessages, { from: 1, to: 2, count: 2 }, hint);
  const row = toFoldRecord(buildFoldedFacts({
    text: lookalike, summary: "模型的短描述", source: "llm", strategy: "fold-llm", title: "模型标题",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "mm", foldId: "mm",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  assert.equal(row.description.startsWith("[erix:fold-text"), false, "模型折**不**落哨兵：来源是模型");

  // 改写被折轮次的内容：机械折会跟着变（见 P2-3），模型折必须**纹丝不动**。
  const edited = structuredClone(ledger);
  edited[1].messages[0].content[0].input.text = "被宿主改写过的 R2";
  const text = projectFoldFactsOntoRoundRecords(edited, [row])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts.text;
  assert.equal(text, lookalike, "反向证：修前凭「范围行前缀」判机械折，会把这段模型正文换成重抽结果");

  // 反向证的正面半边：**同样这份正文**只要是引擎机械写的（带哨兵），重抽就会覆盖它 ⇒ 上面那条
  // 「纹丝不动」只可能来自来源证明，而不是「重抽没生效」。
  const mechanicalTwin = toFoldRecord(buildFoldedFacts({
    text: lookalike, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "tt", foldId: "tt",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  const twin = projectFoldFactsOntoRoundRecords(structuredClone(ledger).map((record, index) => (index === 1
    ? (record.messages[0].content[0].input.text = "被宿主改写过的 R2", record)
    : record)), [mechanicalTwin])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts;
  assert.notEqual(twin.text, lookalike, "同一段正文：机械折会被重抽覆盖（模型折不该被覆盖）");
  assert.ok(twin.text.includes("被宿主改写过的 R2"), "机械折的重抽确实在跑");
});

test("#1284-P2-2 评审二轮：只折了一半的那一轮，被切走的头部也要进重抽（漏了就丢工具足迹）", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const headChars = 12;
  const longText = "壹贰叁肆伍陆柒捌玖拾佰仟壹贰叁肆伍陆柒捌玖拾";   // 24 个码点，前 12 个被折走
  const partialRound = {
    round: 3,
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "t3a", name: "echo", input: { text: "P3-a" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t3a", content: "out 3a" }] },
      { role: "assistant", content: longText },                      // 被码点切：前 12 个码点进折叠
      { role: "assistant", content: [{ type: "tool_use", id: "t3tail", name: "echo", input: { text: "留在上下文里的尾部" } }] },
    ],
  };
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2"), structuredClone(partialRound),
    { round: 4, foldedRoundRange: { from: 1, to: 2 } }];
  // 写侧当年的素材：整轮 1–2 + 第 3 轮被折走的那三条（最后一条只剩 12 个码点）。
  const partialFolded = [
    partialRound.messages[0], partialRound.messages[1],
    { ...partialRound.messages[2], content: Array.from(longText).slice(0, headChars).join("") },
  ];
  const stored = await mechanicalText(
    [...ledger[0].messages, ...ledger[1].messages, ...partialFolded], { from: 1, to: 2, count: 2 }, hint);
  const row = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, partialRound: 3, fingerprint: "mp", foldId: "mp",
  }), {
    cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1,
    partialFolded: { round: 3, wholeMessages: 2, headChars },
  });
  assert.match(row.description, /^\[erix:fold-text mechanical sig=[0-9a-f]{10} round=3 whole=2 head=12\]\n/u,
    "部分折的边界要落进哨兵行（十二列没有它的位置）");

  const text = projectFoldFactsOntoRoundRecords(structuredClone(ledger), [row])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts.text;
  assert.equal(text, stored, "未修改的账本重读必须逐字一致（修前：只按整轮区间取消息 ⇒ 少了那一轮的头）");
  assert.ok(text.includes("P3-a"), "被折那一轮的工具足迹要在（修前正是这条丢掉）");
  assert.equal(text.includes("留在上下文里的尾部"), false, "尾部还活在上下文里 ⇒ 不该被算成已折");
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

test("#1284-P2-2b 引擎级闭环：真的发生码点切的那一折，哨兵带的边界能让读侧逐字复现被切走的头部", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const { estimateTokens } = await import("../../src/index.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  let big = "哨兵在这轮开头 row 0 ";
  for (let g = 1; estimateTokens(big) < 20000 && g < 20000; g += 1) big += `row ${g} xxxxxxxx\n`;
  const messages = [{ role: "user", content: "任务" }, { role: "assistant", content: big }];
  const split = await splitRoundForBudget({
    messages, budgetTokens: 3000, roundOffset: 5, summarizer: async () => "拆轮摘要",
  });
  assert.ok(split !== null, "夹具前提：超长单轮要拆得动");
  assert.ok(Number.isSafeInteger(split.partialRoundNumber), "夹具前提：这一折必须真的只折了一半");
  const boundary = split.partialFolded;
  assert.equal(boundary.round, split.partialRoundNumber, "边界要指准那一轮");
  const foldedHead = split.foldedPayload.find((m) => m !== messages[0]);
  assert.equal(boundary.headChars, Array.from(foldedHead.content).length,
    "headChars 必须等于被切走那段的码点数（口径与 splitMessageTail 一致）");

  // 写侧：当年 fed 进摘要器的素材 = 整轮 1–5 + 被切走的那段头部 ⇒ 算出落盘正文，写进折叠行。
  const fullRounds = [1, 2, 3, 4, 5].map((round) => toolRound(round, `R${round}`));
  const stored = await mechanicalText(
    [...fullRounds.flatMap((r) => r.messages), ...split.foldedPayload], { from: 1, to: 5, count: 5 }, hint);
  const row = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 5 }, rounds: 5, partialRound: split.partialRoundNumber,
    foldId: "split-1", fingerprint: "split-1",
  }), {
    cutRound: 5, cutMsgSeq: 1, fromRound: 1, rounds: 5, seq: 1, partialFolded: boundary,
  });
  assert.match(row.description,
    new RegExp(`^\\[erix:fold-text mechanical sig=[0-9a-f]{10} round=${String(split.partialRoundNumber)} whole=\\d+ head=${String(boundary.headChars)}\\]\\n`, "u"),
    "哨兵行要如实带出那一轮与它的边界");

  // 读侧：账本里那一轮存的是**完整**消息（折叠不改写历史）⇒ 重抽必须把头部切出来、把尾部留在外面。
  const records = [...fullRounds, { round: split.partialRoundNumber, messages: structuredClone(messages) },
    { round: 7, foldedRoundRange: { from: 1, to: 5 } }];
  const facts = projectFoldFactsOntoRoundRecords(records, [row])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts;
  assert.equal(facts.text, stored, "未修改的账本重读逐字一致（少了这段边界就会差被切走的那截）");
  assert.equal(facts.text.includes(`row ${big.split("\n").length - 1}`), false,
    "留在上下文里的尾部不该被算成已折");
});

test("#1284-P2-1a 评审三轮 P2-1：模型正文**以哨兵开头** ⇒ 不剥前缀、也不被重算顶替（签名自校验）", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord, encodeFoldTextSentinel, decodeFoldTextSentinel } = await import("../../src/store/fold-record.js");
  const { foldRecordsToFacts } = await import("../../src/store/folds.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2"), { round: 3, foldedRoundRange: { from: 1, to: 2 } }];
  const stored = await mechanicalText(
    [...ledger[0].messages, ...ledger[1].messages], { from: 1, to: 2, count: 2 }, hint);
  const cases = [
    ["旧式无签名那一行", "[erix:fold-text mechanical]\n模型写的正文：这一行本来就是正文"],
    ["伪造签名", `[erix:fold-text mechanical sig=${"0".repeat(10)} round=9 whole=1 head=2]\n模型写的正文：签名对不上`],
    ["格式真但签名属于别的正文", `${encodeFoldTextSentinel("别的正文", undefined)}\n模型写的正文：签名不是这段的`],
  ];
  for (const [label, body] of cases) {
    const row = toFoldRecord(buildFoldedFacts({
      text: body, source: "llm", strategy: "fold-llm", title: "模型标题",
      roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: `f-${label}`, foldId: `f-${label}`,
    }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
    assert.equal(row.description, body, `${label}：模型折不该被添上引擎哨兵`);
    assert.equal(decodeFoldTextSentinel(row.description).mechanical, false,
      `${label}：读侧必须认得出这不是引擎写的（签名自校验）`);
    // 改写被折轮次 ⇒ 一旦被误判成机械折，正文就会被重抽结果换掉。
    const edited = structuredClone(ledger);
    edited[1].messages[0].content[0].input.text = "被宿主改写过的 R2";
    const projected = projectFoldFactsOntoRoundRecords(edited, [row])
      .find((record) => record?.foldedFacts !== undefined).foldedFacts;
    assert.equal(projected.text, body,
      `${label}：正文逐字交回（修前：首行被当哨兵剥掉，还可能被机械重算顶替）`);
    const merged = foldRecordsToFacts([row])[0];
    assert.equal(merged.summary, body, `${label}：合并读的 summary 也逐字（这一行是正文）`);
    assert.equal(merged.increment.text, body, `${label}：合并读的 increment.text 也逐字`);
  }

  // 对照（反向证的正面半边）：**同样这段正文**以机械折写出去时确实会被重算 ⇒ 上面那些「纹丝不动」
  // 只可能来自签名校验，而不是重抽机制没跑。
  const twin = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "twin", foldId: "twin",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  const edited = structuredClone(ledger);
  edited[1].messages[0].content[0].input.text = "被宿主改写过的 R2";
  const twinText = projectFoldFactsOntoRoundRecords(edited, [twin])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts.text;
  assert.notEqual(twinText, stored, "机械折确实会被重抽覆盖（对照成立）");
});

test("#1284-P2-2r 评审三轮 P2-2：合并读与渲染适配器都不许把哨兵交给模型（resume 那条路）", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const { foldRecordsToFacts, mergeFoldRecords } = await import("../../src/store/folds.js");
  const { foldRowToRenderInput } = await import("../../src/compact/history-block.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const ledger = [toolRound(1, "R1"), toolRound(2, "R2")];
  const stored = await mechanicalText(
    [...ledger[0].messages, ...ledger[1].messages], { from: 1, to: 2, count: 2 }, hint);
  const row = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 2 }, rounds: 2, fingerprint: "render-1", foldId: "render-1",
  }), { cutRound: 2, cutMsgSeq: 1, fromRound: 1, rounds: 2, seq: 1 });
  assert.match(row.description, /^\[erix:fold-text mechanical sig=[0-9a-f]{10}\]\n/u,
    "前提：通道行里确实带着哨兵（不剥就会进模型提示）");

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
  // 宿主直接把 `loadFolds()` 的行递给渲染适配器时同样不许漏。
  const rendered = foldRowToRenderInput(row, 0);
  assert.equal(String(rendered.description).includes("[erix:fold-text"), false,
    "渲染输入里不许出现哨兵");
  assert.ok(String(rendered.description).includes("已折叠。"), "渲染出来的仍是那句正文");
});

test("#1284-P2-3c 评审三轮 P2-3：被折那条消息有**多个文本块** ⇒ 读侧与写侧同口径，头部不许漏", async () => {
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { toFoldRecord } = await import("../../src/store/fold-record.js");
  const { splittableMessageText } = await import("../../src/compact/split-round.js");
  const hint = "需要原文请重读文件；无可复原的决策记录（原因：无笔记工具）";
  const wholeText = "壹贰叁肆伍陆柒捌";           // 8 个码点，分属两个文本块
  const multi = { role: "assistant", content: [{ type: "text", text: "壹贰叁肆" }, { type: "text", text: "伍陆柒捌" }] };
  assert.equal(splittableMessageText(multi), wholeText,
    "前提：写侧（拆轮）把**多个**文本块按顺序拼起来当作可切文本");

  const headChars = 5;
  const foldedHead = { ...multi, content: [{ type: "text", text: Array.from(wholeText).slice(0, headChars).join("") }] };
  const ledger = [
    toolRound(1, "R1"),
    { round: 2, messages: [structuredClone(multi)] },
    { round: 3, foldedRoundRange: { from: 1, to: 1 } },
  ];
  // 当年落盘的正文：整轮 1 + 第 2 轮被切走的头部（两个文本块拼起来的前 5 个码点）。
  const stored = await mechanicalText([...ledger[0].messages, foldedHead], { from: 1, to: 1, count: 1 }, hint);
  // 为什么这里要直接看「被喂进去的那几条消息」：被码点切走的那条按定义是**纯文本**的（掺任何非文本块
  // 就切不动），而机械摘要正文只反映工具足迹 ⇒ 光比对最终文本，漏不漏都一个样，测不出来。
  const { slicePartialFoldedHead } = await import("../../src/compact/fold-text-compose.js");
  assert.deepEqual(slicePartialFoldedHead(structuredClone(ledger[1].messages), 0, headChars),
    [foldedHead],
    "读侧必须与写侧同口径：多文本块也拼起来切（修前在这里停住、整段头部漏掉）");

  const row = toFoldRecord(buildFoldedFacts({
    text: stored, source: "statistical", strategy: "fold-statistical",
    roundRange: { from: 1, to: 1 }, rounds: 1, partialRound: 2, fingerprint: "multi-block", foldId: "multi-block",
  }), {
    cutRound: 1, cutMsgSeq: 1, fromRound: 1, rounds: 1, seq: 1,
    partialFolded: { round: 2, wholeMessages: 0, headChars },
  });
  const text = projectFoldFactsOntoRoundRecords(structuredClone(ledger), [row])
    .find((record) => record?.foldedFacts !== undefined).foldedFacts.text;
  assert.equal(text, stored,
    "未修改的账本重读逐字一致（修前：读侧只认「恰好一个文本块」⇒ 在这条消息前停住、整段头部丢掉）");
});
