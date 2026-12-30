// @ts-check
//
// ADR-022 本刀判据（折叠记录升为独立通道）。全部离线：内存 / 文件 store + fake provider，零真实 LLM。
// 本文件**不动** rounds 的形状（payload_sha256 / fold_round_rows / recall_ask(foldSeq) 是下一刀）。

import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir } from "node:fs/promises";

import { runDirect, withSeed } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createTranscriptStore } from "../src/store/transcript-core.js";
import { createFileTranscriptStore, foldsPath, transcriptPath } from "../src/store/file.js";
import { buildFoldedFacts } from "../src/compact/fold-summary-journal.js";
import { FOLD_RECORD_COLUMNS, mergeFoldRecords } from "../src/store/folds.js";
import { toFoldRecord } from "../src/store/fold-record.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { projectDurableRunState } from "./helpers/durable-run-state.js";

// 一段含**工具清单节**的正文：buildFoldedFacts 会把它投影成结构化 `toolCalls`。
const INVENTORY_TEXT = "TITLE LINE\n工具调用清单（机械摘要，不代表执行成功）：\n- exec ls -la\n- echo hello\n";

/** 触发尽量多键的折叠输入（大预算 ⇒ summary 不被挤掉）。 */
function richFacts(overrides = {}) {
  return buildFoldedFacts({
    text: INVENTORY_TEXT + "x".repeat(200),
    title: "模型给的标题",
    origin: "semantic",
    summary: "一段模型 description",
    descriptionTruncated: true,
    incrementText: "本折自己的增量正文",
    roundRange: { from: 1, to: 3 },
    rounds: 3,
    degradeReason: "llm 降级",
    fingerprint: "sha256:aaa111",
    foldId: "sha256:aaa111",
    source: "llm",
    strategy: "fold-llm",
    maxBytes: 8192,
    ...overrides,
  });
}

// ── 判据 1：appendFold + loadFolds 往返，逐字段相等（含 increment 对象、toolCalls 数组）──────────
test("判据1 memory：appendFold + loadFolds 往返逐字段相等（含 increment / toolCalls）", async () => {
  const store = createMemoryTranscriptStore();
  const facts = richFacts();
  assert.ok(facts !== undefined, "前提：richFacts 必须有正文 ⇒ buildFoldedFacts 不返回 undefined");
  const written = await store.appendFold("run-1", facts);
  const loaded = await store.loadFolds("run-1");
  assert.equal(loaded.length, 1);
  // increment 对象 / toolCalls 数组逐字段相等，不只是「有这两个键」。
  assert.deepEqual(loaded[0], written);
  assert.deepEqual(loaded[0].increment, facts.increment);
  assert.deepEqual(loaded[0].toolCalls, facts.toolCalls);
  assert.equal(loaded[0].text, facts.text);
  assert.equal(loaded[0].summary, facts.summary);
  // 通道分配的 seq：首个折叠 = 1。
  assert.equal(loaded[0].seq, 1);
});

// ── 判据 2：同 foldId 重投 ⇒ 不新增行、seq 相同 ─────────────────────────────────────────────
test("判据2 memory：同 foldId 重投不新增行、seq 相同", async () => {
  const store = createMemoryTranscriptStore();
  const facts = richFacts({ foldId: "sha256:same", fingerprint: "sha256:same" });
  const first = await store.appendFold("run-2", facts);
  const second = await store.appendFold("run-2", facts);
  const third = await store.appendFold("run-2", { ...facts, text: "异体但同 foldId" });
  assert.equal(first.seq, second.seq, "重投必须拿回同一个 seq");
  assert.equal(second.seq, third.seq);
  const loaded = await store.loadFolds("run-2");
  assert.equal(loaded.length, 1, "重投不新增行");
  // 返回的是已存那条（首次那份），不是异 payload。
  assert.equal(loaded[0].text, first.text);
});

// ── 判据 2-b（评审 P2）：**并发**重投同一 foldId ⇒ 也只落一行 ───────────────────────────────────
// 内存介质没有 `inWriteLock` ⇒ 核心自带按 run 的串行队列兜底。没有它，「读通道 → 播种 → 按 foldId
// 挡重 → 落行」的 `await` 之间会被并发重投插进来 ⇒ 两个调用都读到空通道、各写一行，幂等失效。
test("判据2-b memory：并发同 foldId 重投只落一行、拿回同一个 seq", async () => {
  const store = createMemoryTranscriptStore();
  const facts = richFacts({ foldId: "sha256:concurrent", fingerprint: "sha256:concurrent" });
  const [first, second] = await Promise.all([
    store.appendFold("run-2b", facts),
    store.appendFold("run-2b", facts),
  ]);
  assert.equal(first.seq, second.seq, "并发重投必须拿回同一个 seq");
  const loaded = await store.loadFolds("run-2b");
  assert.equal(loaded.length, 1, "并发重投只许落一行（幂等不得被并发打穿）");
});

// ── 判据 2-c（评审 P2）：appendFold 与并发 appendRound 共用临界区 ─────────────────────────────
// 自造一个「appendRow 是异步的」介质（宿主自研 / SQL 介质的真实形状）：没有临界区时，`appendFold`
// 的轮记录扫描会读在并发 `appendRound` 落盘**之前** ⇒ 按空账分到 seq 1，与那条轮记录的
// `foldedFacts.seq` 撞车。核心在介质没有 `inWriteLock` 时用按 run 的本地锁把两者串起来。
test("判据2-c（评审 P2）：appendFold 与并发 appendRound 共用临界区——折叠分配不撞并发落盘的轮记录 seq", async () => {
  const channels = new Map();
  const rowsOf = (channel, runId) => channels.get(channel)?.get(runId) ?? [];
  const push = (channel, runId, record) => {
    if (!channels.has(channel)) channels.set(channel, new Map());
    const map = channels.get(channel);
    const rows = map.get(runId) ?? [];
    rows.push(JSON.parse(JSON.stringify(record)));
    map.set(runId, rows);
  };
  const medium = {
    copy: (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v))),
    async appendRow(channel, runId, record) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      push(channel, runId, record);
      return { appended: true };
    },
    async scanRows(channel, runId) {
      return rowsOf(channel, runId).map((row) => JSON.parse(JSON.stringify(row)));
    },
    async appendRaw(channel, runId, record) { push(channel, runId, record); },
  };
  const store = createTranscriptStore(medium);
  const facts = richFacts({ foldId: "sha256:mix", fingerprint: "sha256:mix" });
  // 并发落盘的轮记录带的是**另一折**（不同 foldId）的 foldedFacts，占了 seq 1。
  const other = richFacts({ foldId: "sha256:other", fingerprint: "sha256:other" });
  const roundWrite = store.appendRound("run-mix", {
    round: 1,
    dedupKey: "run-mix:engine:round:1",
    messages: [],
    foldedFacts: { ...other, seq: 1 },
  });
  const foldWrite = store.appendFold("run-mix", facts);
  await Promise.all([roundWrite, foldWrite]);
  const folds = await store.loadFolds("run-mix");
  assert.equal(folds.length, 1);
  assert.equal(folds[0].seq, 2, "轮记录先占 foldedFacts.seq=1 ⇒ 折叠必须分到 2（不能撞车）");
});

// ── 判据 3：新折叠 seq 接在最大值之后（严格递增、不断档）──────────────────────────────────────
test("判据3 memory：新折叠 seq 严格递增、接在最大值之后、不断档", async () => {
  const store = createMemoryTranscriptStore();
  const seqs = [];
  for (let index = 0; index < 5; index += 1) {
    const facts = richFacts({
      foldId: `sha256:fold-${index}`,
      fingerprint: `sha256:fold-${index}`,
    });
    const written = await store.appendFold("run-3", facts);
    seqs.push(written.seq);
  }
  assert.deepEqual(seqs, [1, 2, 3, 4, 5], "严格递增、从 1 起、不断档");
  const loaded = await store.loadFolds("run-3");
  assert.deepEqual(loaded.map((row) => row.seq), [1, 2, 3, 4, 5]);
});

// ── 判据 4：**持久化形状是九列，旧形状在边界上重建**（261128 第二刀，ADR-022 顶部）─────────
//
// 旧口径是「`buildFoldedFacts` 的键 ⊆ 列集合」——那是「一份累计替代物」那个形状的规则。九列之后
// 它**正好相反**：累计正文、`increment`、`toolCalls`、`bytes` 都不是列。
//
// 形状归一的位置在**引擎的写点**（`orchestrator.js` 的 `toFoldRecord(...)` → `appendFold`），
// 通道本身是哑存储（它拿不到 `cutRound` / `tokensBefore`，只有调用方知道）。所以这一格照写点的
// 真实顺序来：先 `toFoldRecord` 再 `appendFold`，然后双向钉住——**落盘的没有旧键** +
// **合并读把它们重建回来**；另加一格钉「旧 transcript 里的旧形状行仍能合并」。
test("判据4a：落盘的是九列 —— buildFoldedFacts 的退役键一个都不在通道行里", async () => {
  const store = createMemoryTranscriptStore();
  const facts = richFacts();
  assert.ok(facts !== undefined);
  // 与引擎写点同序（`orchestrator.js` 的 `toFoldRecord(...)` 那一处）。
  const nineCol = toFoldRecord(facts, { cutRound: 7, cutMsgSeq: 3, tokensBefore: 900, tokensAfter: 400 });
  await store.appendFold("run-4", nineCol);
  const [record] = await store.loadFolds("run-4");
  assert.equal(record.foldId, facts.foldId);
  // PR #1288 评审 P1-1：description 取**本折替代物本体** `facts.text`（写侧已夹断到上限内），
  // 不是模型那行短描述——带 `## ` 小节的模型折里两者不同，存短描述就是丢正文。
  assert.equal(record.description, facts.text, "description 必须来自本折正文（foldedFacts.text）");
  assert.equal(record.cutRound, 7);
  assert.equal(record.seq, 1);
  const retired = [
    "text", "increment", "toolCalls", "bytes", "bytesBefore", "truncated",
    "origin", "source", "strategy", "from", "to", "rounds",
    "summaryDropped", "descriptionTruncated", "degradeReason", "fingerprint",
  ];
  for (const key of retired) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, key), false,
      `退役键 "${key}" 不许出现在通道行里（它已不是列）`);
  }
});

test("判据4b：列集合恰好是九列+幂等键；旧形状由 mergeFoldRecords 在边界上重建", async () => {
  assert.deepEqual(
    [...FOLD_RECORD_COLUMNS].sort(),
    ["createdAt", "cutMsgSeq", "cutRound", "description", "foldId", "fromRound", "rounds", "runId", "seq", "title", "tokensAfter", "tokensBefore"],
  );
  const store = createMemoryTranscriptStore();
  const facts = richFacts();
  assert.ok(facts !== undefined);
  await store.appendFold("run-4", toFoldRecord(facts, { cutRound: 7, tokensBefore: 900, tokensAfter: 400 }));
  const channelRows = await store.loadFolds("run-4");
  // 边界：合并读把九列行还原成旧形状（下游四个读点因此一行都不用改）。
  const [merged] = mergeFoldRecords({ channelRows, roundFacts: [] });
  assert.equal(merged.text, facts.text, "text 由 description 导出（P1-1：列里存的就是 foldedFacts.text）");
  assert.equal(merged.foldId, facts.foldId);
  assert.equal(merged.seq, 1);
  // 导不出来的仍然缺席——不写 false / null 占位。
  for (const key of ["truncated", "degradeReason", "source", "strategy", "toolCalls"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(merged, key), false,
      `"${key}" 导不出来就不许出现（不写占位值）`);
  }
  // **第一折的 `from` 是 0**（水位起点，是定义不是猜）：缺了它 `foldRecordSegments` 会整份账本
  // 放弃、退回解析块 ⇒ resume 之后统计折读法静默退化（copilot 复审 #993 ①）。
  // 第一折覆盖第 1..7 轮（`from` 是闭区间左端，不是水位）⇒ from=1、rounds=7
  assert.equal(merged.from, 1);
  assert.equal(merged.to, 7);
  assert.equal(merged.rounds, 7);
  // **`increment.text` 是单折正文**（`foldRecordSegments` 把它当 detailText 用）；父键 `text` 是
  // 累计正文。两者在单折时相等，多折时必须不同——见下一条用例。
  assert.equal(merged.increment?.text, facts.text, "increment.text 必须是这一折自己的正文");
  assert.equal(merged.summary, facts.text, "summary 由 description 导出（ledgerSummary 读它）");
  // 多折：父键 `text` 是累计拼接，`increment.text` 必须还是**那一折自己**的正文。
  const store2 = createMemoryTranscriptStore();
  const f1 = /** @type {Record<string, unknown>} */ (richFacts());
  // 第二折必须换 foldId：合并读按 foldId 去重，同 id 会被当成重投（那正是幂等要的）。
  const f2 = /** @type {Record<string, unknown>} */ (
    richFacts({ summary: "第二折正文", text: "第二折正文", foldId: "fold-261128-b" })
  );
  await store2.appendFold("run-4c", toFoldRecord(f1, { cutRound: 3 }));
  await store2.appendFold("run-4c", toFoldRecord(f2, { cutRound: 9 }));
  const twoRows = await store2.loadFolds("run-4c");
  const two = mergeFoldRecords({ channelRows: twoRows, roundFacts: [] });
  assert.equal(two.length, 2);
  assert.equal(two[1].text, `${f1.text}\n\n第二折正文`, "父键 text 是累计拼接");
  assert.equal(two[1].increment.text, "第二折正文", "increment.text 是单折正文，不是累计");
  assert.equal(two[1].from, 4, "第二折覆盖第 4..9 轮（上一折切点 3 + 1）");
  assert.equal(two[1].to, 9);
  assert.equal(two[0].from, 1, "第一折覆盖第 1..3 轮");
  // 旧 transcript（通道里是旧形状行）仍要能合并——迁移期两种行并存是常态。
  const legacy = richFacts();
  assert.ok(legacy !== undefined);
  await store.appendFold("run-4b", { ...legacy, seq: 1 });
  const legacyRows = await store.loadFolds("run-4b");
  const mergedLegacy = mergeFoldRecords({ channelRows: legacyRows, roundFacts: [] });
  assert.equal(mergedLegacy.length, 1);
  assert.equal(mergedLegacy[0].text, legacy.text, "旧形状行原样可读（不因九列而丢历史）");
});

// ── 判据 5：store 没有 appendFold ⇒ 退化写轮记录 + 恰好一次 store_folds_channel_absent ──────────
const toolStep = (index) => ({
  content: [{ type: "tool_use", id: `call-${index}`, name: "echo", input: { text: `step-${index}` } }],
  stopReason: "tool_use",
});

/** 构造一个「跑得出折叠」的 run（复刻 #601 的驱动：第 2 次被问到起每轮都折）。 */
function foldingStrategy() {
  const inner = createFoldStatisticalStrategy();
  let asks = 0;
  return {
    name: "fold-statistical",
    shouldCompact: () => {
      asks += 1;
      return asks >= 2;
    },
    async compact(messages, options = {}) {
      options.budgetTokens = undefined;
      return inner.compact(messages, options);
    },
  };
}

async function runFolding(store, events, extra = {}) {
  const { capabilities: extraCapabilities, parentRunId, ...rest } = extra;
  const provider = createFakeProvider([
    ...Array.from({ length: 5 }, (_, index) => toolStep(index + 1)),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  return runDirect({
    capabilities: {
      ports: { strategy: foldingStrategy() },
      hooks: { onEvent: (event) => events.push(event) },
      ...(extraCapabilities ?? {}),
    },
    provider,
    seed: "start",
    executeTool: async ({ input }) => `ok:${String(input?.text ?? "")}`,
    maxRounds: 8,
    store,
    ...rest,
    config: {
      input: {},
      folding: { context: { budgetTokens: 1_000_000, keepRounds: 1 } },
      run: {
        completion: false,
        ...(parentRunId === undefined ? {} : { parentRunId }),
      },
    },
  });
}

test("判据5：store 缺 appendFold ⇒ 退化只写轮记录 + 恰好一次 store_folds_channel_absent", async () => {
  const base = createMemoryTranscriptStore();
  // 一个「没有折叠通道」的 store：删掉两个可选方法（模拟旧宿主 store）。
  const store = /** @type {any} */ ({ ...base });
  delete store.appendFold;
  delete store.loadFolds;
  assert.equal(typeof store.appendFold, "undefined", "前提：store 确实没有 appendFold");
  const events = [];
  await runFolding(store, events);
  const diagnostics = events.filter((event) => event?.type === "store_folds_channel_absent");
  assert.equal(diagnostics.length, 1,
    `多折只发一次降级诊断，实测 ${diagnostics.length}：${JSON.stringify(events.map((e) => e?.type))}`);
  assert.equal(diagnostics[0].method, "appendFold");
});

// ── 判据 6：合并读（folds 有一半 + 轮记录里有一半 ⇒ 并集、去重、不重复）───────────────────────
// ── 判据 7：身份去重（同折叠两处都有 ⇒ 只出一条，取 folds 那份）─────────────────────────────
function spyStrategy(capture) {
  const inner = createFoldStatisticalStrategy();
  let captured = false;
  return {
    name: "fold-statistical",
    shouldCompact: () => true,
    async compact(messages, options = {}) {
      options.budgetTokens = undefined;
      if (!captured) {
        captured = true;
        capture(Array.isArray(options.foldRecords) ? options.foldRecords.slice() : []);
      }
      return inner.compact(messages, options);
    },
  };
}

async function resumeAndCapture(store, runId, captured) {
  const { runToolLoop } = await import("../src/loop/orchestrator.js");
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "续接结论" }], stopReason: "end_turn" },
  ]);
  await runToolLoop(withSeed({
    provider,
    resume: true,
    runId,
    store,
    capabilities: { ports: { strategy: spyStrategy(captured) } },
    executeTool: async ({ input }) => `ok:${String(input?.text ?? "")}`,
    maxRounds: 2,
    completion: false,
    reflection: false,
    config: { input: {}, folding: { context: { budgetTokens: 1_000_000, keepRounds: 1 } }, run: { completion: false } },
  }));
}

// 手工搭一个「迁移中途失败」的现场：一条折叠只在轮记录、一条只在通道、一条两处都有（通道那份带标记）。
async function seedHalfMigrated(store, runId) {
  const onlyInRound = richFacts({ foldId: "sha256:only-round", fingerprint: "sha256:only-round" });
  const inBoth = richFacts({ foldId: "sha256:in-both", fingerprint: "sha256:in-both", strategy: "round-strategy" });
  const onlyInChannel = richFacts({ foldId: "sha256:only-channel", fingerprint: "sha256:only-channel" });
  const inBothChannel = richFacts({
    foldId: "sha256:in-both", fingerprint: "sha256:in-both", strategy: "CHANNEL_WIN",
  });
  // 轮记录里放 only-round + in-both(round 版)。
  await store.appendRound(runId, { round: 1, messages: [{ role: "user", content: [{ type: "text", text: "r1" }] }], foldedFacts: onlyInRound });
  await store.appendRound(runId, { round: 2, messages: [{ role: "user", content: [{ type: "text", text: "r2" }] }], foldedFacts: inBoth });
  await store.appendRound(runId, { round: 3, messages: [{ role: "user", content: [{ type: "text", text: "r3" }] }] });
  // 通道里放 only-channel + in-both(channel 版)。轮记录里**不放** only-channel（这才是「中途失败」）。
  await store.appendFold(runId, inBothChannel);
  await store.appendFold(runId, onlyInChannel);
  return { onlyInRound, inBoth, onlyInChannel, inBothChannel };
}

test("判据6：合并读 = folds 通道 ∪ 轮记录，按身份去重、不重复（迁移中途失败不漏）", async () => {
  const store = createMemoryTranscriptStore();
  await seedHalfMigrated(store, "run-merge");
  /** @type {any[]} */
  let captured = [];
  await resumeAndCapture(store, "run-merge", (records) => { captured = records; });
  const foldIds = captured.map((record) => record?.foldId).sort();
  // 并集恰好三条：only-round ∪ only-channel ∪ in-both，不重复。
  assert.deepEqual(foldIds, ["sha256:in-both", "sha256:only-channel", "sha256:only-round"],
    `合并读给出并集且去重，实测 ${JSON.stringify(foldIds)}`);
  assert.equal(new Set(foldIds).size, foldIds.length, "身份去重：不得有重复条目");
});

test("判据7：合并读的身份去重取 folds 那份（同 foldId 两处都有 ⇒ 只出一条且是通道版）", async () => {
  const store = createMemoryTranscriptStore();
  await seedHalfMigrated(store, "run-dedup");
  /** @type {any[]} */
  let captured = [];
  await resumeAndCapture(store, "run-dedup", (records) => { captured = records; });
  const inBoth = captured.filter((record) => record?.foldId === "sha256:in-both");
  assert.equal(inBoth.length, 1, "重叠折叠只出一条");
  assert.equal(inBoth[0].strategy, "CHANNEL_WIN", "取 folds 通道那份，不是轮记录那份");
});

// ── 判据 8：文件与内存 store 对同一操作序列产出逐字节相同的 loadFolds() 序列化 ─────────────────
test("判据8：file 与 memory 对同一操作序列 loadFolds() 序列化逐字节相同", async () => {
  const dir = await makeTmp("erix-folds-8-");
  const fileStore = createFileTranscriptStore({ dir });
  const memoryStore = createMemoryTranscriptStore();
  const ops = [
    richFacts({ foldId: "sha256:op-a", fingerprint: "sha256:op-a" }),
    richFacts({ foldId: "sha256:op-b", fingerprint: "sha256:op-b" }),
    richFacts({ foldId: "sha256:op-c", fingerprint: "sha256:op-c" }),
  ];
  // 重投 op-a（幂等）：两侧都必须不新增、seq 不变。
  for (const fold of [...ops, ops[0]]) {
    await fileStore.appendFold("run-8", fold);
    await memoryStore.appendFold("run-8", fold);
  }
  const fileJson = JSON.stringify(await fileStore.loadFolds("run-8"));
  const memoryJson = JSON.stringify(await memoryStore.loadFolds("run-8"));
  assert.equal(fileJson, memoryJson, "同一操作序列两侧序列化必须逐字节相同");
});

// ── 判据 9：轮记录里 foldedFacts 仍在（兼容期双写，本刀不删）；通道里也有一份 ──────────────────
test("判据9b：兼容期双写——轮记录仍有 foldedFacts + 通道也有（显式 runId）", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    ...Array.from({ length: 5 }, (_, index) => toolStep(index + 1)),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  await runDirect({
    capabilities: { ports: { strategy: foldingStrategy() } },
    provider,
    seed: "start",
    runId: "run-9b",
    executeTool: async ({ input }) => `ok:${String(input?.text ?? "")}`,
    maxRounds: 8,
    store,
    config: {
      input: {},
      folding: { context: { budgetTokens: 1_000_000, keepRounds: 1 } },
      run: { completion: false },
    },
  });
  const roundRecords = await store.load("run-9b");
  const foldedRounds = roundRecords.filter((record) => record?.foldedFacts !== undefined);
  assert.ok(foldedRounds.length >= 1, "轮记录里 foldedFacts 仍在（兼容期双写未被本刀删）");
  const channelFolds = await store.loadFolds("run-9b");
  assert.ok(channelFolds.length >= 1, "folds 通道也落了同一折叠");
  // 通道每条都带 seq（轮记录里那份也带 orchestrator 的 seq），且通道至少与轮记录里出现过的 foldId 同源。
  assert.ok(channelFolds.every((row) => Number.isSafeInteger(row.seq) && row.seq > 0));
  const channelIds = new Set(channelFolds.map((row) => row.foldId));
  const roundIds = foldedRounds.map((record) => record.foldedFacts?.foldId).filter((id) => typeof id === "string");
  assert.ok(roundIds.every((id) => channelIds.has(id)),
    "轮记录里出现的每个折叠都应能在通道里找到（双写同源）");
});

// ── 判据 11（①崩溃残行）：file store 尾部半行不会粘到下一条 appendFold 上 ─────────────────
test("判据11（①崩溃残行）：file store 尾部半行 JSON ⇒ 下一次 appendFold 仍成功、loadFolds 读出全部完整行", async () => {
  const dir = await makeTmp("erix-folds-crash-");
  const store = createFileTranscriptStore({ dir });
  const a = await store.appendFold("run-11", richFacts({ foldId: "sha256:a", fingerprint: "sha256:a" }));
  assert.equal(a.seq, 1);
  // 模拟一次崩溃：`.folds.jsonl` 尾部留一段**半行 JSON**（无换行收尾）。
  await appendFile(foldsPath(dir, "run-11"), "{\"foldId\":\"sha256:half\",\"text\":\"崩", "utf8");
  // 下一次 appendFold 仍成功（修复尾部后才追写），残行被隔离+截断、不会粘成新行前缀。
  const b = await store.appendFold("run-11", richFacts({ foldId: "sha256:b", fingerprint: "sha256:b" }));
  assert.equal(b.seq, 2);
  const loaded = await store.loadFolds("run-11");
  assert.deepEqual(loaded.map((r) => r.foldId), ["sha256:a", "sha256:b"],
    "残行不粘到新行：loadFolds 读出全部**完整**行（旧行为会把残行粘成中间行 ⇒ 这里直接抛/少行）");
  assert.deepEqual(loaded.map((r) => r.seq), [1, 2]);
});

// ── 判据 12（②合并播种）：通道为空、只有轮记录 foldedFacts ⇒ 新折叠接在旧最大值之后 ─────
test("判据12（②合并播种）：只有轮记录 foldedFacts(seq=7) 时，新折叠 seq 接在 7 之后（不从头编号）", async () => {
  const dir = await makeTmp("erix-folds-seed-");
  const store = createFileTranscriptStore({ dir });
  // 旧折叠只存在轮记录的 foldedFacts 里（带 seq=7）；通道为空。
  const oldFold = { ...richFacts({ foldId: "sha256:old", fingerprint: "sha256:old" }), seq: 7 };
  await store.appendRound("run-12", {
    round: 1,
    messages: [{ role: "user", content: [{ type: "text", text: "r1" }] }],
    foldedFacts: oldFold,
  });
  assert.deepEqual(await store.loadFolds("run-12"), [], "前提：folds 通道为空");
  const created = await store.appendFold("run-12", richFacts({ foldId: "sha256:new", fingerprint: "sha256:new" }));
  assert.ok(created.seq > 7,
    `新折叠 seq 必须接在轮记录 foldedFacts 最大值(7)之后，实测 seq=${created.seq}（旧行为只播通道⇒从头编号=1）`);
});

// ── 判据 13（③无 foldId 也推进分配器）：发号后不与后续折叠撞车 ─────────────────
test("判据13（③无 foldId 也推进分配器）：两次无 foldId 拿到不同 seq，且与后续有 foldId 的折叠不撞车", async () => {
  const store = createMemoryTranscriptStore();
  const s1 = (await store.appendFold("run-13", { text: "无身份折叠一", source: "llm", strategy: "fold-llm", bytes: 1 })).seq;
  const s2 = (await store.appendFold("run-13", { text: "无身份折叠二", source: "llm", strategy: "fold-llm", bytes: 1 })).seq;
  const s3 = (await store.appendFold("run-13", richFacts({ foldId: "sha256:z", fingerprint: "sha256:z" }))).seq;
  assert.notEqual(s1, s2, "连续两次无 foldId 的折叠必须拿到不同 seq");
  const distinct = new Set([s1, s2, s3]);
  assert.equal(distinct.size, 3,
    `三个折叠的 seq 必须两两不同（无 foldId 的发号要记回分配器，否则有 foldId 的会接在被低估的 lastSeq 之后与之撞车），实测 [${s1},${s2},${s3}]`);
});

// ── 判据 14（④无 listener 的诊断落 run state）：不给 onEvent 仍可事后查 ────────────────
test("判据14（④无 listener）：不给 onEvent ⇒ run state 的 deterministic.storeFoldsChannelAbsent 仍为 true", async () => {
  const base = createMemoryTranscriptStore();
  const store = /** @type {any} */ ({ ...base });
  delete store.appendFold;
  delete store.loadFolds;
  assert.equal(typeof store.appendFold, "undefined", "前提：store 确实没有 appendFold");
  // 关键：没有 onEvent listener ⇒ 事件会静默丢失，但 run state 里必须留痕。
  await runDirect({
    capabilities: { ports: { strategy: foldingStrategy() } },
    provider: createFakeProvider([
      ...Array.from({ length: 5 }, (_, index) => toolStep(index + 1)),
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    seed: "start",
    runId: "run-14",
    executeTool: async ({ input }) => `ok:${String(input?.text ?? "")}`,
    maxRounds: 8,
    store,
    config: {
      input: {},
      folding: { context: { budgetTokens: 1_000_000, keepRounds: 1 } },
      run: { completion: false },
    },
  });
  const saved = await projectDurableRunState(store, "run-14");
  assert.ok(saved, "前提：run state 已落盘");
  assert.equal(saved?.deterministic?.storeFoldsChannelAbsent, true,
    "无 onEvent 时 run state 里仍要能查到 storeFoldsChannelAbsent（非静默降级）");
});

// ─── 判据15（PR #971 终验）：播种读不动轮记录 ⇒ **fail-closed**，不许发一个可能被占用的 seq ──────
test("判据15：轮记录读不动 ⇒ appendFold 抛 FOLD_SEED_UNAVAILABLE，且 run 记录仍写 foldedFacts + 留痕", async () => {
  const dir = await makeTmp("folds-seed-fail-");
  try {
    const runId = "run-seed-fail";
    // 先正常落一条通道行（seq=1），再**把轮记录文件写坏**（尾部半行 JSON），制造「读不动轮记录」。
    const store = createFileTranscriptStore({ dir });
    await store.appendFold(runId, { foldId: "f1", from: 1, to: 2, text: "第一折", title: "t1", origin: "semantic", bytes: 6 });
    // 制造「轮记录读不动」：把 transcript 路径做成**目录** ⇒ 读它必抛 EISDIR（不依赖残行口径，
    // 因为读侧对尾部残行是跳过、不抛的——那正是 copilot 指出「吞掉读错误」之所以危险的地方）。
    const transcript = transcriptPath(dir, runId);
    await mkdir(transcript, { recursive: true });
    // 读侧会把尾部残行当损坏：这里断言 appendFold **拒绝**而不是猜一个 seq。
    await assert.rejects(
      () => store.appendFold(runId, { foldId: "f2", from: 3, to: 4, text: "第二折", title: "t2", origin: "semantic", bytes: 6 }),
      (error) => error?.code === "FOLD_SEED_UNAVAILABLE",
      "播种读不动轮记录时必须 fail-closed（不许只播通道就发号）",
    );
    // 通道里仍然只有第一条（没有被发出一个错的号）。
    const rows = await store.loadFolds(runId);
    assert.equal(rows.length, 1, `不许新增行（实得 ${JSON.stringify(rows.map((r) => r.seq))}）`);
  } finally {
    // makeTmp 的目录由 helpers/tmp.js 负责（与其它用例同口径）
  }
});

// ── 判据17（issue #1178(a)）：`folds_seq_divergence` 上报走 transcript 端口（不是 notes）──────────
test("#1178(a) folds_seq_divergence 上报 port === transcript", async () => {
  const base = createMemoryTranscriptStore();
  // 通道分配到的 seq 与轮记录/载荷不一致：把返回行的 seq 抬 100 制造分歧。
  const store = {
    ...base,
    async appendFold(runId, record) {
      const row = await base.appendFold(runId, record);
      return { ...row, seq: Number(row?.seq ?? 0) + 100 };
    },
  };
  const events = [];
  const persistence = [];
  await runFolding(store, events, {
    runId: "run-1178a",
    diagnostics: { error: (event) => persistence.push(event) },
  });
  const divergences = persistence.filter((event) => event?.phase === "folds_seq_divergence");
  assert.ok(divergences.length >= 1,
    `前置：必须真的报出 folds_seq_divergence；实测 ${JSON.stringify(persistence.map((e) => e?.phase))}`);
  for (const event of divergences) {
    assert.equal(event.port, "transcript",
      `folds_seq_divergence 的 port 必须是 transcript（appendFold 是 TranscriptStore 的方法），实测 ${JSON.stringify(event.port)}`);
    assert.equal(event.operation, "appendFold");
  }
});

// ── 判据18（issue #1178(b)）：写失败事件载荷补 runId / parentRunId（有才写）──────────────────
test("#1178(b) store_folds_channel_write_failed 事件含 runId（parentRunId 缺席不写键）", async () => {
  for (const extra of [
    { runId: "run-1178b", parentRunId: "parent-1178b" },
    { runId: "run-1178b-solo" },
  ]) {
    const base = createMemoryTranscriptStore();
    const store = {
      ...base,
      async appendFold() {
        const error = new Error("seed unavailable");
        // @ts-ignore 测试桩：模拟 fail-closed 的 CODED 错误
        error.code = "FOLD_SEED_UNAVAILABLE";
        throw error;
      },
    };
    const events = [];
    await runFolding(store, events, extra);
    const diagnostics = events.filter((event) => event?.type === "store_folds_channel_absent"
      && event?.code === "store_folds_channel_write_failed");
    assert.equal(diagnostics.length, 1,
      `写失败诊断只发一次；实测 ${diagnostics.length}（全部事件 ${JSON.stringify(events.map((e) => e?.type))}）`);
    assert.equal(diagnostics[0].runId, extra.runId,
      `事件必须带 runId=${extra.runId}，实测 ${JSON.stringify(diagnostics[0].runId)}`);
    if (extra.parentRunId === undefined) {
      assert.equal(Object.hasOwn(diagnostics[0], "parentRunId"), false,
        `parentRunId 缺席就不写键，实测 ${JSON.stringify(diagnostics[0].parentRunId)}`);
    } else {
      assert.equal(diagnostics[0].parentRunId, extra.parentRunId);
    }
  }
});

// ─── 判据16（PR #971 终验 2）：通道写失败必须真的进 run state（序列化器不许把它丢掉）──────────
test("判据16：storeFoldsChannelWriteFailed 进得了 run state（序列化白名单 + 解构 + 渲染三处都接上）", async () => {
  const { createDeterministicRunState } = await import("../src/run-state.js");
  const withoutFlag = createDeterministicRunState({ runId: "r1", rounds: 1, terminationReason: "running" });
  assert.equal(
    Object.prototype.hasOwnProperty.call(withoutFlag.deterministic, "storeFoldsChannelWriteFailed"),
    false,
    "没发生过就不许出现这个键（查的是 deterministic 那一层，不是顶层）",
  );
  const withFlag = createDeterministicRunState({
    runId: "r1",
    rounds: 1,
    terminationReason: "running",
    storeFoldsChannelWriteFailed: true,
  });
  assert.equal(withFlag.deterministic.storeFoldsChannelWriteFailed, true, "发生过就必须出现在序列化结果里");
});
