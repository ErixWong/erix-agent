// @ts-check
//
// issue #1284（阶段 3-d）：**现场拼**的判据用例。三件事各钉一边：
//   ① 对拍：现场拼出的文本与**停写前** `foldedFacts.text` **逐字一致**（机械折 / 模型折各一条）；
//   ② 旧账本只读兼容：行里自带 `text` ⇒ 原样返回、不重算；轮记录自带 `foldedFacts` ⇒ 投影不覆盖；
//   ③ 重抽兜底：`description` 空白时从**被折轮次**重抽机械替代物（区间行 + 工具清单 + 取回提示）。
// 全部离线：内存 store + fake summarizer，零真实 LLM。

import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { buildFoldedFacts, FOLDED_FACTS_MAX_BYTES } from "../../src/compact/fold-summary-journal.js";
import { summarizeFoldedPayload } from "../../src/compact/fold-statistical.js";
import { createFoldLlmStrategy } from "../../src/compact/fold-llm.js";
import { toFoldRecord } from "../../src/store/fold-record.js";
import {
  composeFoldFacts,
  composeFoldFactsText,
  foldColumnText,
  messagesFromRoundRecords,
} from "../../src/compact/fold-text-compose.js";
import { projectFoldFactsOntoRoundRecords } from "../../src/store/folds.js";

const RECOVERY_HINT = "需要原文用 recall_read";

/** 被折的那三轮的载荷（一条带 tool_use 的 assistant + 它的 tool_result）。 */
function foldedPayload() {
  return [
    { role: "user", content: [{ type: "text", text: "任务：读文件" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "我先读文件" },
        { type: "tool_use", id: "t1", name: "readFile", input: { path: "a.js" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] },
  ];
}

/** 机械折：走写侧同一条链（summarizeFoldedPayload → buildFoldedFacts → toFoldRecord）。 */
function mechanicalFold() {
  const text = summarizeFoldedPayload(foldedPayload(), {
    from: 1, to: 3, count: 3, recoveryHint: RECOVERY_HINT,
  });
  const facts = buildFoldedFacts({
    text,
    incrementText: text,
    source: "strategy",
    strategy: "fold-statistical",
    origin: "mechanical",
    roundRange: { from: 1, to: 3 },
    rounds: 3,
    foldId: "sha256:mech1284",
  });
  const row = toFoldRecord(facts, { cutRound: 3, fromRound: 1, rounds: 3, seq: 1, runId: "r-1284" });
  return { facts, row };
}

/** 模型折：跑一次 `fold-llm`（fake summarizer 只给标题/描述，无 `## ` 小节 = issue #1195 的形状）。 */
async function llmFold() {
  const strategy = createFoldLlmStrategy({
    summarizer: async () => "标题：读文件\n描述：读了 a.js，确认它是纯函数。\n",
    keepRounds: 1,
    recoveryHint: RECOVERY_HINT,
  });
  const result = await strategy.compact([
    ...foldedPayload(),
    { role: "user", content: "再改一下" },
    { role: "assistant", content: "好" },
  ], { budgetTokens: 10, roundOffset: 0 });
  const foldSummary = result.foldSummary;
  const facts = buildFoldedFacts({
    text: foldSummary?.text,
    incrementText: foldSummary?.increment,
    source: foldSummary?.source,
    strategy: foldSummary?.strategy ?? "fold-llm",
    origin: "semantic",
    roundRange: result.foldedRoundRange,
    summary: foldSummary?.summary,
    foldId: "sha256:llm1284",
  });
  const row = toFoldRecord(facts, {
    cutRound: result.foldedRoundRange?.to ?? 2,
    fromRound: result.foldedRoundRange?.from ?? 1,
    rounds: result.foldedRounds,
    seq: 1,
    runId: "r-1284",
  });
  return { facts, row, foldSummary };
}

// ── ① 对拍：现场拼 == 停写前的 `foldedFacts.text`（逐字）──────────────────────────────

test("#1284 对拍（机械折）：现场拼出的文本与停写前 foldedFacts.text 逐字一致", async () => {
  const { facts, row } = mechanicalFold();
  assert.equal(typeof facts?.text, "string", "前提：停写前的形状必须带 text");
  assert.equal(composeFoldFactsText({ fold: row }), facts.text,
    "现场拼必须逐字等于当年落进轮记录的那一份");
  // 通道行**不存 text**（P6 拍板）：列里只有 description。
  assert.equal(Object.hasOwn(row, "text"), false, "folds 行不许带 text 列");
});

test("#1284 对拍（模型折）：description 就是模型替代物本体，现场拼逐字等于停写前 text", async () => {
  const { facts, row, foldSummary } = await llmFold();
  assert.ok(foldSummary?.source === "llm", "前提：这一折必须是摘要器写的（source=llm）");
  assert.equal(typeof facts?.text, "string", "前提：停写前的形状必须带 text");
  assert.equal(row.description, facts.text,
    "description 列存的必须就是模型可见的那一份替代物（改前会退到机械增量）");
  assert.equal(composeFoldFactsText({ fold: row }), facts.text, "现场拼逐字一致");
});

test("#1284 现场拼不破尺寸纪律：拼出的文本 ≤ FOLDED_FACTS_MAX_BYTES", async () => {
  const { row } = mechanicalFold();
  const text = composeFoldFactsText({ fold: row });
  assert.ok(new TextEncoder().encode(String(text)).length <= FOLDED_FACTS_MAX_BYTES);
});

// ── ② 旧账本只读兼容 ────────────────────────────────────────────────────────────────

test("#1284 旧账本行自带 text ⇒ 原样返回，不重算（只读兼容）", () => {
  const legacy = { text: "【旧】当年落盘的累计替代物\n（含夹断标记）", from: 1, to: 4, rounds: 4 };
  assert.equal(composeFoldFactsText({ fold: legacy }), legacy.text);
  assert.equal(foldColumnText(legacy), undefined, "旧行没有 description/summary/increment");
});

test("#1284 旧账本轮记录带 foldedFacts ⇒ load() 读出照旧、投影不覆盖它", async () => {
  const store = createMemoryTranscriptStore();
  const legacyFacts = { text: "旧账本那份替代物", source: "strategy", from: 1, to: 2, rounds: 2, bytes: 27 };
  await store.appendRound("run-legacy", {
    runId: "run-legacy",
    round: 2,
    roundKey: "run-legacy:2",
    dedupKey: "run-legacy:2",
    folded: true,
    foldedRoundRange: { from: 1, to: 2 },
    foldedFacts: legacyFacts,
    response: { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: {} },
    ts: "2026-12-30T00:00:00.000Z",
  });
  const loaded = await store.load("run-legacy");
  assert.deepEqual(loaded.find((record) => record.round === 2)?.foldedFacts, legacyFacts,
    "旧记录必须逐字读得动（投影不许拿重算值覆盖）");
  assert.deepEqual(await store.loadFolds("run-legacy"), [], "旧账本没有折叠通道行");
});

test("#1284 新账本（轮记录不带 foldedFacts）⇒ load() 由通道投影出来，形状照旧可读", async () => {
  const store = createMemoryTranscriptStore();
  const { facts, row } = mechanicalFold();
  await store.appendRound("r-1284", {
    runId: "r-1284",
    round: 3,
    roundKey: "r-1284:3",
    dedupKey: "r-1284:3",
    folded: true,
    foldedRoundRange: { from: 1, to: 3 },
    response: { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: {} },
    ts: "2026-12-30T00:00:00.000Z",
  });
  await store.appendFold("r-1284", row);
  const carrier = (await store.load("r-1284")).find((record) => record.round === 3);
  assert.ok(carrier?.foldedFacts, "投影必须把 foldedFacts 补回切点那一轮");
  assert.equal(carrier.foldedFacts.text, facts.text, "投影的 text 逐字等于停写前那一份");
  assert.equal(carrier.foldedFacts.to, 3);
  assert.equal(carrier.foldedFacts.from, 1);
  assert.equal(carrier.foldedFacts.rounds, 3);
  assert.equal(carrier.foldedFacts.foldId, "sha256:mech1284");
  // 原始行（loadRawRows）**不再**带这份键 —— 盘上只存通道一份。
  const raw = (await store.loadRawRows("r-1284")).find((record) => record.round === 3);
  assert.equal(raw?.foldedFacts, undefined, "轮行不该再带 foldedFacts（停写）");
});

test("#1284 投影是纯函数：无通道行 ⇒ 逐字返回原数组（同一引用，零回归）", () => {
  const records = [{ round: 1 }, { round: 2 }];
  assert.equal(projectFoldFactsOntoRoundRecords(records, []), records);
  assert.equal(projectFoldFactsOntoRoundRecords(records, [null, "x"]), records);
});

// ── ③ 重抽兜底：列里没有可用文本时从被折轮次重抽 ────────────────────────────────────

test("#1284 重抽：description 空白 ⇒ 从被折轮次拼出区间行 + 工具清单 + 取回提示", () => {
  const roundRecords = [
    { round: 1, messages: [{ role: "user", content: [{ type: "text", text: "任务：读文件" }] }] },
    {
      round: 2,
      messages: [{
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "readFile", input: { path: "a.js" } }],
      }],
    },
    { round: 9, messages: [{ role: "user", content: [{ type: "text", text: "区间外，不该进来" }] }] },
  ];
  const row = { foldId: "f-blank", description: "   ", fromRound: 1, cutRound: 2, rounds: 2, seq: 1 };
  const text = composeFoldFactsText({
    fold: row,
    rounds: messagesFromRoundRecords(roundRecords, { from: 1, to: 2 }),
    recoveryHint: RECOVERY_HINT,
  });
  assert.ok(text.includes("早期第 1–2 轮（共 2 轮）已折叠。"), `区间行缺失：${text}`);
  assert.ok(text.includes("- readFile path=a.js"), `工具清单缺失：${text}`);
  assert.ok(text.endsWith(RECOVERY_HINT), `取回提示缺失：${text}`);
  assert.equal(text.includes("区间外，不该进来"), false, "区间外的轮次不许混进重抽");
});

test("#1284 重抽与写侧同形：重抽结果 === 当年 summarizeFoldedPayload 的夹断产物", () => {
  const rounds = messagesFromRoundRecords(
    [{ round: 1, messages: foldedPayload() }],
    { from: 1, to: 3 },
  );
  const written = summarizeFoldedPayload(foldedPayload(), { from: 1, to: 3, count: 3, recoveryHint: RECOVERY_HINT });
  const composed = composeFoldFactsText({
    fold: { foldId: "f", fromRound: 1, cutRound: 3, rounds: 3 },
    rounds,
    recoveryHint: RECOVERY_HINT,
  });
  assert.equal(composed, String(written).trim());
});

test("#1284 三条来源都拿不到 ⇒ 不猜、不抛，返回 undefined", () => {
  assert.equal(composeFoldFactsText({ fold: { foldId: "f-empty" } }), undefined);
  assert.equal(composeFoldFactsText({}), undefined);
  assert.equal(composeFoldFacts({}), undefined);
});

test("#1284 composeFoldFacts 只补 text/bytes 两格，其余键原样带过去", () => {
  const { facts, row } = mechanicalFold();
  const composed = composeFoldFacts({ fold: row });
  assert.equal(composed.text, facts.text);
  assert.equal(composed.bytes, new TextEncoder().encode(facts.text).length);
  assert.equal(composed.foldId, row.foldId);
  assert.equal(composed.seq, row.seq);
});
