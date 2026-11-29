// issue 261129-07：机械兜底那一折改用分层历史渲染（账本 → renderHistoryLayers）。
//
// 判据（4 格，全内存、零真实 LLM）：
//   ① 兜底那一折塞的是**分层文本**（含分组行/title 行形状 `第 a–b 轮 ·`），且**不再是**机械摘要
//      的固定前缀（FOLD_SUMMARY_MARKER）；
//   ② 没有窗口元数据 ⇒ 退回旧行为（机械摘要文案仍在）；
//   ③ 白板不重复：给 run 一份非空 board，最终请求里 BOARD_MARKER 恰好出现一次；
//   ④ skipped 有留痕：folds 账本里一条没有 description 的行 ⇒ 经 reportObserverError 记一笔
//      （channel=history_render / reason=fold_render_skipped / skippedCount≥1）。
//
// 夹具形状说明（不是凭想象）：真实 run 的 `foldRecordLedger` 行是**旧形状**（from/to/text），
// 而 `renderInputFromFoldRecords` 吃的是 folds 表列名（fromRound/cutRound/description）。所以让
// 渲染真出分层文本，必须经 **resume 合并读**把 `folds` 通道的列名行灌进账本 ——
// `mergeFoldRecords` 只把「带 `text` 的列名行」当 legacy **原样透传**（保住列名），纯九列行会被
// `foldRecordsToFacts` 转成旧形状（列名丢 ⇒ 又被 skip）。于是夹具用 hybrid 行（text + 列名并存）。
// 这正是 render-input.js 文件头点名的那个坑（「测试按想象的数据形状写」）——本文件按真实合并口径写。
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

/** 单轮工具循环的 fake provider：先吐 `toolTurns` 个工具调用，再收尾。seen 收每一次请求。 */
function makeProvider(seen, toolTurns) {
  let turn = 0;
  const chat = async (request) => {
    if (seen) seen.push(request);
    if (turn < toolTurns) {
      turn += 1;
      return {
        content: [{ type: "tool_use", id: `u${turn}`, name: "noop", input: {} }],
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
 * 先跑一跑造可被 resume 的轮记录，再往 `folds` 通道塞一条 hybrid 行，然后 resume 一跑触发预算兜底。
 * `contextWindowTokens` 给 ⇒ 兜底塞分层文本；不给 ⇒ 退回机械摘要。
 * `board` 给非空串 ⇒ run-state 注入一次白板。
 */
async function resumeRun({ contextWindowTokens, foldRow, board }) {
  const store = createMemoryTranscriptStore();
  const runId = "wire-261129";
  await runDirect({
    provider: makeProvider(null, 1),
    executeTool: async () => "ok",
    seed: "任务起点",
    store,
    runId,
    config: { run: { maxRounds: 2, completion: false, reflection: false } },
  });

  // hybrid 折行：带 `text` ⇒ mergeFoldRecords 视作 legacy 原样保留列名（fromRound/cutRound/description）。
  await store.appendFold(runId, foldRow ?? {
    foldId: "f-seed",
    text: "旧折正文",
    title: "旧折标题",
    fromRound: 1,
    cutRound: 4,
    description: "已折第 1 到 4 轮，读了 mod0",
  });

  if (board !== undefined) {
    const saved = await store.loadRunState(runId);
    await store.saveRunState(runId, {
      ...saved,
      deterministic: { ...(saved?.deterministic ?? {}), board },
    });
  }

  const seen = [];
  const observerErrors = [];
  await runDirect({
    provider: makeProvider(seen, 3),
    executeTool: async () => "结果 " + "z".repeat(500),
    store,
    runId,
    config: {
      run: { maxRounds: 8, completion: false, reflection: false, resume: true, runId, outputHygiene: { limit: 100_000 } },
      folding: { context: { budgetTokens: 400, keepRounds: 0 } },
      input: { wrapup: false },
      ...(contextWindowTokens === undefined
        ? {}
        : { metadata: { modelMetadata: { contextWindowTokens, maxOutputTokens: 256 } } }),
    },
    capabilities: { hooks: { onObserverError: (_error, context) => observerErrors.push(context) } },
  });
  return { seen, observerErrors, store };
}

// —— ① 兜底那一折塞的是分层文本，且不再是机械摘要前缀 ——
test("① 预算兜底那一折塞分层历史（含 `第 a–b 轮 ·` 形状），机械摘要固定前缀不在", async () => {
  const { seen } = await resumeRun({ contextWindowTokens: 16_000 });
  const messages = allMessages(seen);
  assert.ok(
    messages.some((m) => /第 \d+–\d+ 轮 ·/.test(textOf(m))),
    "兜底塞进去的摘要块必须带分层历史的 title/分组行形状（`第 a–b 轮 ·`）",
  );
  assert.ok(
    !messages.some((m) => textOf(m).includes(FOLD_SUMMARY_MARKER)),
    "机械摘要的固定前缀（FOLD_SUMMARY_MARKER）不得再出现在最终消息流里",
  );
});

// —— ② 没有窗口元数据 ⇒ 退回旧行为（机械摘要）——
test("② 缺 contextWindowTokens ⇒ 兜底退回整块机械摘要（机械文案在、分层形状不在）", async () => {
  const { seen } = await resumeRun({ contextWindowTokens: undefined });
  const messages = allMessages(seen);
  assert.ok(
    messages.some((m) => textOf(m).includes(FOLD_SUMMARY_MARKER)),
    "没有窗口元数据 ⇒ 必须退回今天的整块机械摘要（FOLD_SUMMARY_MARKER 在）",
  );
  assert.ok(
    !messages.some((m) => /第 \d+–\d+ 轮 ·/.test(textOf(m))),
    "退回旧行为 ⇒ 不得出现分层历史的 title/分组行形状",
  );
});

// —— ③ 白板不重复：一次请求里 BOARD_MARKER 恰好一次 ——
test("③ 非空 board 经分层兜底后，最终请求里 BOARD_MARKER 恰好出现一次（不重复）", async () => {
  // 复现来源：`test/compact/fold-board-261128.test.js` 判据 6（fold-llm 产白板 ⇒ run-state 块注入）。
  // 叠加 `contextWindowTokens` ⇒ 预算兜底那一折走本切片的分层渲染分支，它把 `board` 传
  // `undefined` ⇒ 白板只由 run-state 块注入一次，永不重复。
  const E2E_BOARD = "当前阶段：分层兜底不重复白板RUN7";
  const summary = `标题：阶段
描述：d
## 行动
做了事
## 遗留
无
## 关键词
start
## 教训与坑
无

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
      folding: { context: { budgetTokens: 1300, keepRounds: 0 } },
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

// —— ④ skipped 有留痕：账本里没有 description 的行 ⇒ 记账 ——
test("④ folds 账本里没有 description 的行 ⇒ 经 onObserverError 留痕（reason + 数量）", async () => {
  const { observerErrors } = await resumeRun({
    contextWindowTokens: 16_000,
    // 带 `text` ⇒ mergeFoldRecords 视作 legacy 原样透传（保住列名），但**没有 description**
    // ⇒ renderInputFromFoldRecords 按 `no_description` skip。
    foldRow: { foldId: "f-nodesc", text: "只有正文没有描述", title: "缺描述的折", fromRound: 1, cutRound: 3 },
  });
  const record = observerErrors.find((c) => c?.channel === "history_render");
  assert.ok(record, "skipped 非空 ⇒ 必须有一条 channel=history_render 的记账（不许静默）");
  assert.equal(record.reason, "fold_render_skipped", "记账必须带 reason");
  assert.ok(Number.isSafeInteger(record.skippedCount) && record.skippedCount >= 1,
    `记账必须带数量（skippedCount≥1），实测 ${record.skippedCount}`);
});
