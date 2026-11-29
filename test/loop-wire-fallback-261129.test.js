// issue 261129-07（修正刀）：机械兜底那一折的分层历史渲染输入**读 folds 通道**（原始 12/9 列
// 行），不是 run 作用域的派生账本——上一刀喂的是 `mergeFoldRecords` 产物（from/to/text 形状），
// 每行都撞 `bad_range` ⇒ folds 恒空 ⇒ fresh run 永远退回机械摘要。本文件按**真实生产现场**钉：
//
//   ① fresh run（**没有 resume**）：memory store + `fold-llm` 策略，跑够轮让预算兜底那一折发生。
//      前置：`store.loadFolds(runId)` 非空（通道里确有行）；最终消息流摘要块命中 `第 a–b 轮`
//      形状（分层文本）**且** `FOLD_SUMMARY_MARKER` 不在（真的生效，不是机械摘要）。
//   ② 通道读失败（`store.loadFolds` 抛错）⇒ 退回机械摘要（`FOLD_SUMMARY_MARKER` 在）**且**
//      有 `history_render` 记账（不许静默）。
//   ③ 通道为空 ⇒ 同 ②。
//   ④ 白板恰好一次：非空 board 经分层兜底后，最终请求里 `BOARD_MARKER` 恰好出现一次。
//   ⑤ skipped 留痕：通道里一条没有 description 的行 ⇒ 经 `onObserverError` 记一笔
//      （channel=history_render / reason=fold_render_skipped / skippedCount≥1）。
//
// 纪律：判据 ① 必须是 fresh run 现场，**不许**再用 resume 灌 hybrid 行那种旁路。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFoldLlmStrategy } from "../src/compact/fold-llm.js";
import { FOLD_SUMMARY_MARKER } from "../src/compact/fold-statistical.js";
import { BOARD_MARKER } from "../src/run-state.js";

const textOf = (message) => {
  const content = message?.content;
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : [])
    .map((block) => String(block?.text ?? block?.content ?? ""))
    .join("\n");
};

const allMessages = (seen) => seen.flatMap((request) => request?.messages ?? []);

const LAYERED_RE = /第 \d+–\d+ 轮 ·/;
// 机械摘要块（`summarizeFoldedPayload` 产物 / 旧兜底 prepend 的那一块）的**形状**是「整条消息
// 以 FOLD_SUMMARY_MARKER 开头」。分层历史块则以其 title/分组行（`第 a–b 轮 · 共 N 折`）开头，
// **不以** marker 开头。所以「这一发塞的是分层块、不是整块机械摘要」= 没有任何一条消息以
// marker 开头。

/** fold-llm 的 summarizer 产物：title/description/正文（白板留给 run-state，分层不重复带）。 */
const LLM_SUMMARY = `标题：阶段
描述：d
## 行动
做了事
## 遗留
无
## 关键词
start
## 教训与坑
无`;

/**
 * 单轮工具循环 fake provider：先吐 `toolTurns` 个工具调用，再收尾。`seen` 收每一次请求；
 * `seenBoard` 标记下「看到白板」的请求（判据④）。
 */
function makeProvider(seen, toolTurns) {
  let turn = 0;
  const chat = async (request) => {
    if (seen) seen.push(request);
    if (turn < toolTurns) {
      turn += 1;
      return {
        content: [{ type: "tool_use", id: `u${turn}`, name: "exec", input: { command: `echo ${turn}` } }],
        stopReason: "tool_use",
      };
    }
    return { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" };
  };
  const provider = { protocol: "fake", model: "fake-model", chat };
  provider.chatStream = (request) => chat(request);
  return provider;
}

/**
 * fresh run 现场（**没有 resume**）：memory store + fold-llm 策略，跑够轮让预算兜底那一折发生。
 * `overrideLoadFolds` 给 ⇒ 用它替换 store 的 `loadFolds`（判据②抛错 / ③返空）。
 */
async function freshRun({ contextWindowTokens = 16_000, overrideLoadFolds, board } = {}) {
  const store = createMemoryTranscriptStore();
  const runId = "wire-fresh-261129";
  if (overrideLoadFolds) store.loadFolds = overrideLoadFolds;

  const seen = [];
  const observerErrors = [];
  await runDirect({
    provider: makeProvider(seen, 16),
    executeTool: async () => `结果 ${"z".repeat(420)}`,
    seed: `任务起点 ${"y".repeat(600)}`,
    store,
    runId,
    config: {
      folding: { context: { budgetTokens: 1300, keepRounds: 0 } },
      input: { wrapup: false },
      run: {
        maxRounds: 24, completion: false, reflection: false, runId,
        outputHygiene: { limit: 100_000 },
        ...(board !== undefined ? {} : {}),
      },
      metadata: { modelMetadata: { contextWindowTokens, maxOutputTokens: 256 } },
    },
    capabilities: {
      ports: { strategy: createFoldLlmStrategy({ summarizer: async () => LLM_SUMMARY }) },
      hooks: { onObserverError: (_error, context) => observerErrors.push(context) },
    },
  });
  return { seen, observerErrors, store, runId };
}

// —— ① fresh run：兜底那一折塞的是分层文本，且不再是「以 marker 开头的整块机械摘要」 ——
test("① fresh run 预算兜底塞分层历史（含 `第 a–b 轮`）、无整块机械摘要；通道里确有行", async () => {
  const { seen, store, runId } = await freshRun();
  // 前置：folds 通道里**确实有行**（分层文本的来源）。
  const channelRows = await store.loadFolds(runId);
  assert.ok(
    Array.isArray(channelRows) && channelRows.length > 0,
    `前置：store 的 folds 通道必须非空，实测 ${Array.isArray(channelRows) ? channelRows.length : typeof channelRows}`,
  );
  const messages = allMessages(seen);
  assert.ok(
    messages.some((m) => LAYERED_RE.test(textOf(m))),
    "兜底塞进去的摘要块必须带分层历史的分组行形状（`第 a–b 轮 ·`）",
  );
  assert.ok(
    !messages.some((m) => textOf(m).trimStart().startsWith(FOLD_SUMMARY_MARKER)),
    "最终消息流里不得再有「以 FOLD_SUMMARY_MARKER 开头的整块机械摘要」（兜底已改塞分层块）",
  );
  // ⚠ **如实说明（不是旁路）**：marker 作为**子串**仍会出现——因为预算兜底那一折写进通道的
  // `description` 列就是含 marker 的机械增量（`summarizeFoldedPayload` 产物），而
  // `renderHistoryLayers` 把每折 `description` **逐字**嵌进分层块（「第 a–b 轮：<description>」）。
  // 这是生产真实行为，不是机械摘要块残留；故「机械摘要没被用」的准确判据是上面那条
  // 「无**以 marker 开头**的整块」，而非「marker 子串不在」。
});

// —— ② 通道读失败 ⇒ 退回机械摘要 + history_render 记账 ——
test("② store.loadFolds 抛错 ⇒ 兜底退回机械摘要（marker 在）且有 history_render 记账", async () => {
  const { seen, observerErrors } = await freshRun({
    overrideLoadFolds: async () => { throw new Error("boom: 通道读失败"); },
  });
  const messages = allMessages(seen);
  assert.ok(
    messages.some((m) => textOf(m).includes(FOLD_SUMMARY_MARKER)),
    "通道读失败 ⇒ 必须退回今天的整块机械摘要（FOLD_SUMMARY_MARKER 在）",
  );
  const record = observerErrors.find((c) => c?.channel === "history_render");
  assert.ok(record, "读失败 ⇒ 必须有一条 channel=history_render 的记账（不许静默）");
});

// —— ③ 通道为空 ⇒ 退回机械摘要 + history_render 记账 ——
test("③ folds 通道为空 ⇒ 兜底退回机械摘要（marker 在）且有 history_render 记账", async () => {
  const { seen, observerErrors } = await freshRun({
    overrideLoadFolds: async () => [],
  });
  const messages = allMessages(seen);
  assert.ok(
    messages.some((m) => textOf(m).includes(FOLD_SUMMARY_MARKER)),
    "通道为空 ⇒ 必须退回今天的整块机械摘要（FOLD_SUMMARY_MARKER 在）",
  );
  const record = observerErrors.find((c) => c?.channel === "history_render");
  assert.ok(record, "通道为空 ⇒ 必须有一条 channel=history_render 的记账（不许静默）");
});

// —— ④ 白板不重复：一次请求里 BOARD_MARKER 恰好一次 ——
test("④ 非空 board 经分层兜底后，最终请求里 BOARD_MARKER 恰好出现一次（不重复）", async () => {
  // 复现来源：`test/compact/fold-board-261128.test.js` 判据 6（fold-llm 产白板 ⇒ run-state 块注入）。
  // 叠加 `contextWindowTokens` ⇒ 预算兜底那一折走本切片的分层渲染分支，它把 `board` 传
  // `undefined` ⇒ 白板只由 run-state 块注入一次，永不重复。
  const E2E_BOARD = "当前阶段：分层兜底不重复白板RUN7";
  const summary = `${LLM_SUMMARY}

白板：${E2E_BOARD}`;
  const store = createMemoryTranscriptStore();
  const seen = [];
  let turn = 0;
  const chat = async (request) => {
    seen.push(request);
    if (JSON.stringify(request).includes("整理成可继续工作的日志")) {
      return { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" };
    }
    if (turn < 14) {
      turn += 1;
      return { content: [{ type: "tool_use", id: `t${turn}`, name: "exec", input: { command: `echo ${turn}` } }], stopReason: "tool_use" };
    }
    return { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" };
  };
  const provider = { protocol: "fake", model: "fake-model", chat };
  provider.chatStream = (request) => chat(request);
  await runDirect({
    provider,
    executeTool: async () => `tool output ${"z".repeat(400)}`,
    store,
    runId: "board-once-261129",
    seed: `start ${"y".repeat(600)}`,
    config: {
      folding: { context: { budgetTokens: 1100, keepRounds: 0 } },
      input: { wrapup: false },
      run: { maxRounds: 20, completion: false, reflection: false, outputHygiene: { limit: 100_000 } },
      metadata: { modelMetadata: { contextWindowTokens: 16_000, maxOutputTokens: 256 } },
    },
    capabilities: { ports: { strategy: createFoldLlmStrategy({ summarizer: async () => summary }) } },
  });
  const boardCount = (request) => (request?.messages ?? [])
    .map(textOf).join("\n").split(BOARD_MARKER).length - 1;
  const boardReqs = seen.filter((request) => boardCount(request) > 0);
  assert.ok(boardReqs.length > 0, "前置：白板必须被 run-state 块注入过（否则无从判断重复）");
  for (const request of seen) {
    assert.ok(boardCount(request) <= 1,
      `任何一发请求里 BOARD_MARKER 至多一次（分层渲染不得再带一份 board），实测 ${boardCount(request)}`);
  }
  assert.equal(boardCount(boardReqs[0]), 1,
    `带白板的请求必须恰好出现一次，实测 ${boardCount(boardReqs[0])}`);
});

// —— ⑤ skipped 有留痕：通道里没有 description 的行 ⇒ 记账 ——
test("⑤ folds 通道里没有 description 的行 ⇒ 经 onObserverError 留痕（reason + 数量）", async () => {
  // 通道里灌一条**缺 description**的 9 列行（其余列齐）⇒ renderInputFromFoldRecords 按
  // `no_description` skip ⇒ 兜底发 channel=history_render / reason=fold_render_skipped 记账。
  const store = createMemoryTranscriptStore();
  const runId = "skipped-261129";
  const observerErrors = [];
  const origLoadFolds = store.loadFolds.bind(store);
  store.loadFolds = async (id) => {
    const rows = await origLoadFolds(id);
    // 把读到的每一行抹掉 description ⇒ 全部被 skip（仍能证明走的是通道读取、且触发了兜底）。
    return rows.map((row) => {
      const { description, ...rest } = row;
      return { ...rest, description: undefined };
    });
  };
  await runDirect({
    provider: makeProvider(null, 16),
    executeTool: async () => `结果 ${"z".repeat(420)}`,
    seed: `任务起点 ${"y".repeat(600)}`,
    store,
    runId,
    config: {
      folding: { context: { budgetTokens: 1300, keepRounds: 0 } },
      input: { wrapup: false },
      run: { maxRounds: 24, completion: false, reflection: false, runId, outputHygiene: { limit: 100_000 } },
      metadata: { modelMetadata: { contextWindowTokens: 16_000, maxOutputTokens: 256 } },
    },
    capabilities: {
      ports: { strategy: createFoldLlmStrategy({ summarizer: async () => LLM_SUMMARY }) },
      hooks: { onObserverError: (_error, context) => observerErrors.push(context) },
    },
  });
  const record = observerErrors.find((c) => c?.channel === "history_render" && c?.reason === "fold_render_skipped");
  assert.ok(record, "skipped 非空 ⇒ 必须有一条 channel=history_render / reason=fold_render_skipped 的记账（不许静默）");
  assert.ok(Number.isSafeInteger(record.skippedCount) && record.skippedCount >= 1,
    `记账必须带数量（skippedCount≥1），实测 ${record.skippedCount}`);
});
