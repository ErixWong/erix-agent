// @ts-check
// issue #1032 复审②-3 与 ③：历史渲染的**两条不许静默**的信号。
//
// ②-3 `fold_row_skipped`：`renderInputFromFoldRecords` 会跳过缺/无效轮次范围的折（今天的现场：
//   策略没带 `foldedRoundRange` ⇒ 今天这一折进不了表）。旧写法把返回的 `skipped` 直接丢了 ⇒
//   折在账本里、不在表里，而且模型与宿主都拿不到任何信号。现在必须报一条事件（带 seq 与原因），
//   **并且**表里确实没有它 —— 两个方向都要断言：只有事件 = 什么都没修；只有缺行 = 静默照旧。
//
// ③ `strategy_summary_suppressed`：宿主自定义策略可以在返回的 `messages` 里自己插一份**普通正文形状**
//   的摘要（引擎只认 `HISTORY_BLOCK_PREFIX` 那种旧块），随后唯一插入点又插行表 ⇒ 摘要与表同时到请求。
//   修法只用**对象身份差**（折叠前的消息对象集合 ⇒ 不在集合里的就是这次加的），摘它的 text 块并记事件。
//   不许回到「按文本形状猜哪块是摘要」（那是 #1012 判据 3 的病根）。
//
// 零真实 LLM（fake provider）、内存 store、不写盘。
import assert from "node:assert/strict";
import test from "node:test";

import { createFoldStatisticalStrategy } from "../src/compact/fold-statistical.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { FOLDED_FACTS_RECORD_FIELD } from "../src/compact/fold-summary-journal.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const TOOLS = [{
  name: "echo",
  description: "回显输入",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
}];

const WINDOW_METADATA = { contextWindowTokens: 100000, maxOutputTokens: 1024 };

/** 一串 fake 响应：每轮一个 `tool_use`（正文够大 ⇒ 预算一压就折），最后一轮收尾。 */
function toolScript(rounds) {
  return [
    ...Array.from({ length: rounds }, (_unused, index) => ({
      content: [{
        type: "tool_use",
        id: `tu_${index + 1}`,
        name: "echo",
        input: { text: `R${index + 1}_` + "x".repeat(900) },
      }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ];
}

/**
 * 真跑一次会折叠的 run；策略由调用方给（内置 `fold-statistical` 或宿主自建的包装策略）。
 *
 * @param {{budgetTokens: number, rounds?: number, keepRounds?: number,
 *   strategy?: object}} input
 */
async function runFold(input) {
  const {
    budgetTokens,
    rounds = 16,
    keepRounds = 1,
    strategy = createFoldStatisticalStrategy({ keepRounds: 1 }),
  } = input;
  const runId = `signals-1032-${Math.random().toString(36).slice(2, 10)}`;
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider(toolScript(rounds));
  const observerErrors = [];
  const result = await runDirect({
    seed: "开始任务 TASKBRIEF_1032",
    provider,
    store,
    runId,
    tools: TOOLS,
    executeTool: async (/** @type {any} */ call) => (
      `ECHO:${String(call?.input?.text ?? "").slice(0, 40)}`
    ),
    completion: false,
    maxRounds: rounds + 6,
    wrapup: false,
    stallDetection: false,
    config: {
      run: { maxRounds: rounds + 6 },
      input: {},
      folding: { context: { budgetTokens, keepRounds } },
      metadata: { modelMetadata: WINDOW_METADATA },
    },
    capabilities: {
      ports: { strategy },
      hooks: {
        onObserverError: (/** @type {any} */ error, /** @type {any} */ context) => {
          observerErrors.push({ message: String(error?.message ?? ""), context });
        },
      },
    },
  });
  const rows = await store.load(runId);
  return { runId, store, provider, rows, observerErrors, result };
}

/** 最后一条**主对话**请求（不是轮判定那发）。 */
function lastMainRequest(provider) {
  return provider.requests.filter((request) => (
    Array.isArray(request?.messages) && request.messages.length > 1
  )).at(-1);
}

/** 一次请求里的全部 text 块正文（逐条消息、逐块）。 */
function textBlocksOfRequest(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const blocks = [];
  for (const message of messages) {
    const content = typeof message?.content === "string"
      ? [{ type: "text", text: message.content }]
      : (Array.isArray(message?.content) ? message.content : []);
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") blocks.push(block.text);
    }
  }
  return blocks;
}

/** 请求里引擎那一块（恰好一块时返回正文，否则 `undefined`）。 */
function singleHistoryBlock(request) {
  const hits = textBlocksOfRequest(request).filter((text) => (
    text.startsWith(HISTORY_BLOCK_PREFIX)
  ));
  return hits.length === 1 ? hits[0] : undefined;
}

/** 块里的行表行 seq（`#<seq>  …` 那种行）。 */
function rowSeqsOfBlock(block) {
  return [...String(block).matchAll(/^#(\d+)\b/gmu)].map((m) => Number(m[1]));
}

/** 账本里落了 `foldedFacts` 的折数。 */
function ledgerFoldCount(rows) {
  return rows.filter((row) => row?.[FOLDED_FACTS_RECORD_FIELD] !== undefined).length;
}

function historyEvents(observerErrors, reason) {
  return observerErrors.filter((entry) => (
    entry.context?.channel === "history_render" && entry.context?.reason === reason
  ));
}

// ─── 格 1（复审②-3）：折缺 `foldedRoundRange` ⇒ 有事件，且表里没有它 ───────────────
test("#1032-2.3 折缺 foldedRoundRange ⇒ 报 fold_row_skipped 事件，且它不在行表里", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  let folds = 0;
  const hostStrategy = {
    name: "host-drops-range-on-second-fold",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (result?.compacted) folds += 1;
      // 第 2 折**故意**不带轮次范围（宿主策略完全可以这么返回）⇒ 今天这一折进不了表。
      if (result?.compacted && folds === 2) {
        const { foldedRoundRange, ...rest } = result;
        return rest;
      }
      return result;
    },
  };
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });

  const ledgerFolds = ledgerFoldCount(rows);
  assert.ok(ledgerFolds >= 2, `前置：必须至少折 2 次，实测账本折数 ${ledgerFolds}`);
  assert.equal(folds, ledgerFolds, "前置：包装策略看到的折叠数应与账本一致");

  // ① 不许静默：必须有一条 `fold_row_skipped` 事件，且带上被跳过的 seq 与原因。
  const events = historyEvents(observerErrors, "fold_row_skipped");
  assert.ok(events.length >= 1, `必须有 fold_row_skipped 事件，实测 observerErrors：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`);
  const skippedSeqs = events.flatMap((entry) => entry.context?.seqs ?? []);
  assert.ok(skippedSeqs.length >= 1, `事件必须带被跳过的 seq：${JSON.stringify(events.map((e) => e.context))}`);
  const skippedReasons = events.flatMap((entry) => entry.context?.reasons ?? []);
  assert.ok(
    skippedReasons.every((reason) => reason === "bad_range" || reason === "no_seq"),
    `原因必须逐条交出去，实测：${JSON.stringify(skippedReasons)}`,
  );

  // ② 表里确实没有它：被跳过的 seq 不在行表行里，而表本身还在（其他折的行在）。
  const block = singleHistoryBlock(lastMainRequest(provider));
  assert.ok(typeof block === "string", `必须恰好一块历史块，实测：${JSON.stringify(textBlocksOfRequest(lastMainRequest(provider)))}`);
  const tableSeqs = rowSeqsOfBlock(block);
  assert.ok(tableSeqs.length >= 1, `表里必须还有别的折（不是整块没了）：\n${block}`);
  for (const seq of skippedSeqs) {
    assert.ok(
      !tableSeqs.includes(seq),
      `被跳过的 seq=${seq} 不许出现在行表里：\n${block}`,
    );
  }
  // 账本折数 > 表里的行数 ⇒ 「在账本里但不在表里」这件事被坐实（缺的就是被跳过那一折）。
  assert.ok(
    tableSeqs.length < ledgerFolds,
    `表里的行数（${tableSeqs.length}）必须少于账本折数（${ledgerFolds}），否则「表里没有它」没被证明：\n${block}`,
  );
});

// ─── 格 2（复审③）：宿主策略本次新增的摘要 ⇒ 按对象身份抑制 + 记事件 ─────────────
test("#1032-3 宿主策略返回 messages:[summaryMessage, ...rest] ⇒ 请求里只有表那一块，且有抑制事件", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  const SUMMARY_TEXT = "宿主摘要 SENTINEL-1032-HOST-SUMMARY：早期若干轮已折叠（宿主自己写的普通正文）。";
  const hostStrategy = {
    name: "host-prepends-plain-summary",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (!result?.compacted) return result;
      const summaryMessage = { role: "user", content: [{ type: "text", text: SUMMARY_TEXT }] };
      // 判据现场逐字：策略这次**新增**一个消息对象（不是引擎前缀块，纯普通正文）。
      return { ...result, messages: [summaryMessage, ...result.messages] };
    },
  };
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });
  assert.ok(ledgerFoldCount(rows) >= 1, `前置：必须真的折过，实测 ${ledgerFoldCount(rows)}`);

  // ① 请求里只有表那一块：宿主那份摘要不许到模型面前（任何一发请求都不许）。
  const mainRequests = provider.requests.filter((request) => (
    Array.isArray(request?.messages) && request.messages.length > 1
  ));
  assert.ok(mainRequests.length >= 2, "前置：必须有多发主对话请求");
  for (const request of mainRequests) {
    assert.ok(
      !textBlocksOfRequest(request).some((text) => text.includes("SENTINEL-1032-HOST-SUMMARY")),
      `宿主本次新增的摘要文本不许留在请求里：${JSON.stringify(textBlocksOfRequest(request))}`,
    );
  }
  const block = singleHistoryBlock(lastMainRequest(provider));
  assert.ok(
    typeof block === "string",
    `必须恰好一块历史块（表），实测块数：${textBlocksOfRequest(lastMainRequest(provider)).filter((t) => t.startsWith(HISTORY_BLOCK_PREFIX)).length}`,
  );

  // ② 抑制不许静默：每次抑制都要记一条事件，带被移除的字节数。
  const events = historyEvents(observerErrors, "strategy_summary_suppressed");
  assert.ok(events.length >= 1, `必须有 strategy_summary_suppressed 事件，实测：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`);
  for (const entry of events) {
    assert.equal(
      entry.context?.bytes,
      Buffer.byteLength(SUMMARY_TEXT, "utf8"),
      `事件必须报出被移除的字节数（每折移除的正是那一条 text 块）：${JSON.stringify(entry.context)}`,
    );
    assert.ok(entry.context?.bytes > 0, "字节数必须为正");
  }
});
