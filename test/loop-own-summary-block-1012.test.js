// @ts-check
// issue #1012 —— 摘要块所有权交给循环（前缀身份 + 差集检测 + 预算统一 + pin 一致）。
//
// 七格判据（issue 正文逐字）：
//   ① 策略不插 ⇒ 消息流里恰好一块以 HISTORY_BLOCK_PREFIX 开头的块，覆盖到本次折的 to；
//   ② 策略插 ⇒ 循环不再插（块数仍为策略那一块，无 HISTORY_BLOCK_PREFIX 块）；
//   ③ 连折两次 ⇒ 块数仍为 1，覆盖到第二次折的 to（钉住旧块残留）；
//   ④ 前缀替换不误删：预置以「第 1–2 轮」开头的用户原文 + 宿主文本 ⇒ 替换后两条都还在；
//   ⑤ 预算：很小的 budgetTokens ⇒ 插入后总估算 ≤ 该预算（estimateMessageTokens 断言）；
//   ⑥ pin 一致：fedSummaryText 与真正插入的块逐字相等；
//   ⑦ 无窗口元数据 ⇒ 退回今天的行为（整块机械摘要、无前缀块）。

import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { estimateMessageTokens } from "../src/tokens.js";
import { HISTORY_BLOCK_PREFIX, CANNOT_FIT_NOTE } from "../src/compact/history-render.js";
import { FOLD_SUMMARY_MARKER, createFoldStatisticalStrategy } from "../src/compact/fold-statistical.js";
import { FOLD_SUMMARY_RECORD_FIELD, FOLDED_SUMMARY_FED_TEXT_KEY } from "../src/compact/fold-summary-journal.js";

// ── 夹具 ──────────────────────────────────────────────────────────────────────

/** 不插任何文本的策略：compact 原样返回 ⇒ 多重集合差为空 ⇒ 循环插自己那一块。 */
const noopStrategy = {
  name: "noop",
  shouldCompact() { return true; },
  async compact(messages) {
    return { messages, compacted: false, foldedRounds: 0 };
  },
};

/** 把消息序列化成「所有 text 块」的字符串数组（逐字证据的唯一来源）。 */
function textBlocksOf(messages) {
  /** @type {string[]} */
  const out = [];
  for (const message of messages ?? []) {
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") out.push(block.text);
    }
  }
  return out;
}

/** 一条消息里所有 text 块拼成的可搜索串。 */
function searchableOf(messages) {
  return JSON.stringify(messages ?? "");
}

/**
 * 跑若干工具轮（输出够大 ⇒ 超预算 ⇒ 触发折叠），返回最后一发的 messages 与折叠区间。
 *
 * @param {{ contextWindowTokens?: number, budgetTokens?: number, strategy?: object,
 *   seed?: string, executeTool?: (ctx: any) => Promise<string> }} opts
 */
async function runFolding(opts) {
  const {
    contextWindowTokens,
    budgetTokens = 1300,
    strategy = noopStrategy,
    seed = `start ${"y".repeat(600)}`,
    executeTool = async () => `tool output ${"z".repeat(400)}`,
    rounds = 10,
  } = opts;
  const store = createMemoryTranscriptStore();
  /** @type {Array<{from:number,to:number}>} */
  const foldRanges = [];
  const provider = createFakeProvider([
    // 若干轮工具调用（输出够大 ⇒ 攒够可折轮次后跨预算 ⇒ 触发折叠），最后一轮收尾。
    ...Array.from({ length: rounds }, (_, i) => ({
      content: [{ type: "tool_use", id: `tu_${i}`, name: "exec", input: { command: `echo ${i}` } }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ]);

  const runId = `own-summary-1012-${contextWindowTokens ?? "nowin"}-${budgetTokens}-${Math.random().toString(36).slice(2)}`;
  const metadata = contextWindowTokens === undefined
    ? undefined
    : { contextWindowTokens, maxOutputTokens: 2000 };

  await runDirect({
    provider,
    executeTool,
    maxRounds: rounds + 8,
    completion: false,
    reflection: false,
    capabilities: { ports: { strategy } },
    onFoldSummary: (facts) => {
      const range = facts?.foldedRoundRange ?? facts?.roundRange;
      if (Number.isSafeInteger(range?.from) && Number.isSafeInteger(range?.to)) {
        foldRanges.push({ from: range.from, to: range.to });
      }
    },
    store,
    runId,
    seed,
    config: {
      ...(metadata ? { metadata: { modelMetadata: metadata } } : {}),
      folding: { context: { budgetTokens, keepRounds: 0 } },
    },
  });

  const lastMessages = provider.requests[provider.requests.length - 1]?.messages ?? [];
  const facts = (await store.load(runId))
    .map((record) => record?.[FOLD_SUMMARY_RECORD_FIELD])
    .filter((fact) => fact && typeof fact === "object" && typeof fact.text === "string");

  return { provider, lastMessages, foldRanges, facts };
}

/** 分层块覆盖到的最大轮号（第 a–b 轮 ⇒ b）。 */
function maxCoveredRound(blocks) {
  let max = 0;
  for (const block of blocks) {
    for (const m of block.matchAll(/第 (\d+)–(\d+) 轮/g)) max = Math.max(max, Number(m[2]));
  }
  return max;
}

// ── 判据 1：策略不插 ⇒ 循环插恰好一块、覆盖到本次折的 to ──────────────────────
test("#1012-1 策略不插 ⇒ 消息流里恰好一块以 HISTORY_BLOCK_PREFIX 开头、覆盖到本次折的 to", async () => {
  const { lastMessages, foldRanges } = await runFolding({ contextWindowTokens: 40000 });
  assert.ok(foldRanges.length >= 1, `前置：必须真折过（实测 ${foldRanges.length}）`);
  const lastTo = Math.max(...foldRanges.map((r) => r.to));

  const blocks = textBlocksOf(lastMessages);
  const historyBlocks = blocks.filter((b) => b.startsWith(HISTORY_BLOCK_PREFIX));
  assert.equal(historyBlocks.length, 1,
    `恰好一块历史层块（实测 ${historyBlocks.length}）；块首样本：${JSON.stringify(historyBlocks.map((b) => b.slice(0, 24)))}`);

  // 覆盖到本次折的 to。
  const covered = maxCoveredRound(historyBlocks);
  assert.equal(covered, lastTo, `历史层块必须覆盖到本次折的 to=${lastTo}，实测覆盖 ${covered}`);
  // 且不是机械摘要冒充（历史层块不含机械 marker）。
  assert.equal(historyBlocks[0].includes(FOLD_SUMMARY_MARKER), false,
    "历史层块不得含 FOLD_SUMMARY_MARKER（含了 = 退回机械摘要）");
});

// ── 判据 2：策略自己插 ⇒ 循环不再插 ────────────────────────────────────────────
test("#1012-2 策略（fold-statistical 自插 marker 块）⇒ 循环不再插前缀块", async () => {
  // fold-statistical：compact 里把机械摘要插进返回 messages（块以 FOLD_SUMMARY_MARKER 开头）
  // ⇒ 多重集合差 / marker 兜底命中 ⇒ 循环不插 HISTORY_BLOCK_PREFIX 块。
  const strategy = createFoldStatisticalStrategy();
  const { lastMessages } = await runFolding({
    contextWindowTokens: 40000,
    budgetTokens: 7500,
    strategy,
    rounds: 14,
    executeTool: async () => `tool output ${"z".repeat(4000)}`,
  });

  const blocks = textBlocksOf(lastMessages);
  const historyBlocks = blocks.filter((b) => b.startsWith(HISTORY_BLOCK_PREFIX));
  assert.equal(historyBlocks.length, 0,
    `策略自插 ⇒ 循环不得再插前缀块（实测 ${historyBlocks.length}）`);

  const markerBlocks = blocks.filter((b) => b.includes(FOLD_SUMMARY_MARKER));
  assert.ok(markerBlocks.length >= 1,
    "策略那一块（机械摘要 marker 形状）必须仍在消息流里");
});

// ── 判据 3：连折两次 ⇒ 块数仍为 1、覆盖到第二次折的 to ────────────────────────
test("#1012-3 连折两次 ⇒ 前缀块数仍为 1、覆盖到第二次折的 to（旧块残留钉死）", async () => {
  // budgetTokens 取一个会在 run 中多次跨预算阈值的值 ⇒ 至少两折；每次都走循环自插，前缀替换。
  const { lastMessages, foldRanges } = await runFolding({
    contextWindowTokens: 40000,
    budgetTokens: 1300,
    rounds: 20,
    executeTool: async () => `tool output ${"z".repeat(1000)}`,
  });
  assert.ok(foldRanges.length >= 2,
    `前置：本 run 至少折两次（实测 ${foldRanges.length}）`);
  const lastTo = Math.max(...foldRanges.map((r) => r.to));

  const blocks = textBlocksOf(lastMessages);
  const historyBlocks = blocks.filter((b) => b.startsWith(HISTORY_BLOCK_PREFIX));
  assert.equal(historyBlocks.length, 1,
    `连折两次后前缀块仍为 1（前缀替换旧块；实测 ${historyBlocks.length}）`);
  const covered = maxCoveredRound(historyBlocks);
  assert.equal(covered, lastTo, `前缀块必须覆盖到第二次折的 to=${lastTo}，实测 ${covered}`);
});

// ── 判据 4：前缀替换不误删（只认前缀，不认形状）──────────────────────────────
test("#1012-4 预置「第 1–2 轮」开头的用户原文 + 宿主文本 ⇒ 替换后两条都还在", async () => {
  const HOST_MARK = "宿主文本标记-HOSTTEXT-7731";
  // seed 首轮即一条以「第 1–2 轮」开头的用户原文（形状像分层行，但无 HISTORY_BLOCK_PREFIX）。
  const seed = `第 1–2 轮 早期讨论原文 ${"x".repeat(200)}`;
  const { lastMessages } = await runFolding({
    contextWindowTokens: 40000,
    budgetTokens: 1300,
    seed,
    executeTool: async () => `${HOST_MARK} ${"z".repeat(380)}`,
  });

  // 有历史层块 ⇒ strip 确实跑过（否则这条判据没exercise替换）。
  const historyBlocks = textBlocksOf(lastMessages).filter((b) => b.startsWith(HISTORY_BLOCK_PREFIX));
  assert.ok(historyBlocks.length >= 1, "前置：替换发生过（有历史层块 ⇒ strip 跑过）");

  const blob = searchableOf(lastMessages);
  assert.ok(blob.includes("早期讨论原文"), "以「第 1–2 轮」开头的用户原文必须存活（替换只拆带前缀的块）");
  assert.ok(blob.includes(HOST_MARK), "宿主文本必须存活（替换只拆带前缀的块）");
});

// ── 判据 5：预算口径 —— 插入后总估算 ≤ budgetTokens ──────────────────────────
test("#1012-5 很小 budgetTokens ⇒ 插入后总估算 ≤ 该预算（estimateMessageTokens）", async () => {
  // 预算压到刚好够折后基线 + 说明行：完整历史块会超 ⇒ 降级为只有 CANNOT_FIT_NOTE 那一行 ⇒ 总估算 ≤ 预算。
  const budgetTokens = 900;
  const { lastMessages } = await runFolding({ contextWindowTokens: 40000, budgetTokens });
  const total = estimateMessageTokens(lastMessages);
  assert.ok(total <= budgetTokens,
    `插入后总估算必须 ≤ budgetTokens=${budgetTokens}（实测 ${total}）`);
});

// ── 判据 6：pin 指向真正插入的块（fedSummaryText 逐字相等）────────────────────
test("#1012-6 fedSummaryText 与真正插入的历史层块逐字相等", async () => {
  const { lastMessages, facts } = await runFolding({ contextWindowTokens: 40000 });
  const blocks = textBlocksOf(lastMessages);
  const historyBlocks = blocks.filter((b) => b.startsWith(HISTORY_BLOCK_PREFIX));
  assert.equal(historyBlocks.length, 1, "前置：恰好一块历史层块");

  const withPin = facts.filter((f) => FOLDED_SUMMARY_FED_TEXT_KEY in f);
  assert.ok(withPin.length >= 1, "前置：至少一折写了 fedSummaryText");

  // 最新一折的 fedSummaryText 必须逐字等于消息流里那块历史层块（覆盖到最新折）。
  const pinned = withPin
    .slice()
    .sort((a, b) => (b.foldedRoundRange?.to ?? 0) - (a.foldedRoundRange?.to ?? 0))[0];
  const fed = pinned[FOLDED_SUMMARY_FED_TEXT_KEY];
  assert.equal(typeof fed, "string", "fedSummaryText 必须是字符串");
  assert.ok(blocks.includes(fed), "fedSummaryText 必须逐字是消息流里的一个完整块");
  assert.equal(fed, historyBlocks[0], "fedSummaryText 必须逐字等于真正插入的历史层块");
});

// ── 判据 7：无窗口元数据 ⇒ 退回今天行为（整块机械摘要、无前缀块）───────────────
test("#1012-7 无窗口元数据 ⇒ 无 HISTORY_BLOCK_PREFIX 块、退回整块机械摘要", async () => {
  const { lastMessages, foldRanges } = await runFolding({ contextWindowTokens: undefined });
  assert.ok(foldRanges.length >= 1, `前置：无元数据也要能折（实测 ${foldRanges.length}）`);

  const blocks = textBlocksOf(lastMessages);
  const historyBlocks = blocks.filter((b) => b.startsWith(HISTORY_BLOCK_PREFIX));
  assert.equal(historyBlocks.length, 0, "无窗口元数据 ⇒ 不得出现历史层前缀块");
  // 退回今天的行为：仍有一块机械兜底摘要（含折叠范围句「第 a–b 轮」）。
  const mechanical = blocks.filter((b) => /第 \d+–\d+ 轮/.test(b));
  assert.ok(mechanical.length >= 1, "无元数据时机械兜底摘要（含范围句）必须仍在消息流里");
});
