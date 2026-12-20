// @ts-check
// issue #1195 里程碑 2：白板预算按窗口比例（0.3%）＋ 摘要器输出上限联动。
//
// 三处同源（都读 `orchestrator` 里由 `boardBudgetTokensForWindow(contextWindowTokens)` 派生的
// 那一个数）：`run-state.js` 的白板闸门、`fold-llm.js` 的 `decideBoard` 与提示词里的 `≤N token`。
// 窗口缺席 ⇒ 全部退回旧常量（1500 / 1400），老调用方与老单测形状逐字不变。
//
// 判据（7 格）：
//   1. 派生单点：`boardBudgetTokensForWindow` 的取值与夹逼（256k→786 / 128k→393 / 512k→1572）；
//   2. 窗口缺席/非法 ⇒ 退回旧默认常量 1500；
//   3. 摘要器输出上限联动：`summaryMaxTokensForWindow` = max(1400, 白板上限 + 700)；
//   4. `decideBoard` 按 `boardMaxTokens` 闸（不给 ⇒ 1500）；
//   5. 提示词里的 `≤N token` 跟着 `boardMaxTokens` 走（静态导出仍是 1500 兜底）；
//   6. run-state 的两道闸（`createDeterministicRunState` / `applyBoardUpdate`）跟着 `boardMaxTokens` 走；
//   7. 编排层接线（e2e）：256k 窗口下摘要器请求里提示词是 `≤786 token`、`maxTokens` 是 1486；
//      宿主显式 `context.maxSummaryTokens` 逐字权威（不被放大）。

import assert from "node:assert/strict";
import test from "node:test";

import {
  boardBudgetTokensForWindow,
  DEFAULT_BOARD_BUDGET_TOKENS,
  summaryMaxTokensForBoardBudget,
  summaryMaxTokensForWindow,
} from "../../src/board-budget.js";
import {
  createFoldLlmStrategy,
  createSummarizerPromptGuide,
  decideBoard,
  DEFAULT_SUMMARY_MAX_TOKENS,
  defaultSummaryMaxTokensForBoard,
  SUMMARIZER_BOARD_MAX_TOKENS,
  SUMMARIZER_PROMPT_GUIDE,
} from "../../src/compact/fold-llm.js";
import {
  applyBoardUpdate,
  createDeterministicRunState,
  RUN_STATE_BOARD_MAX_TOKENS,
} from "../../src/run-state.js";
import { estimateTokens } from "../../src/tokens.js";
import { runDirect } from "../helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";

/** 约 ~500 token 的白板（安全落在 256k 派生的 786 之下、又超 128k 派生的 393）。 */
const MID_BOARD = "约束".repeat(300); // 600 CJK 汉字 ≈ 1035 token
/** 一条小到两档都进得去的板（约 10 token）。 */
const SMALL_BOARD = "## 约束\n只改 src";

test("判据1 派生单点：boardBudgetTokensForWindow = clamp(floor(窗口 × 0.3%), 300, 4000)", () => {
  assert.equal(boardBudgetTokensForWindow(256 * 1024), 786); // 262144 × 0.003 = 786.43
  assert.equal(boardBudgetTokensForWindow(128 * 1024), 393); // 131072 × 0.003 = 393.21
  assert.equal(boardBudgetTokensForWindow(512 * 1024), 1572); // 524288 × 0.003 = 1572.86
  // 夹逼：小窗口别把白板压到 300 以下，大窗口也别堆到 4000 以上。
  assert.equal(boardBudgetTokensForWindow(8192), 300); // floor(24.5) → 夹到 300
  assert.equal(boardBudgetTokensForWindow(4 * 1024 * 1024), 4000); // 12582 → 夹到 4000
});

test("判据2 窗口缺席/非法 ⇒ 退回旧默认常量 1500", () => {
  assert.equal(boardBudgetTokensForWindow(undefined), DEFAULT_BOARD_BUDGET_TOKENS);
  assert.equal(boardBudgetTokensForWindow(0), DEFAULT_BOARD_BUDGET_TOKENS);
  assert.equal(boardBudgetTokensForWindow(-1), DEFAULT_BOARD_BUDGET_TOKENS);
  assert.equal(boardBudgetTokensForWindow(Number.NaN), DEFAULT_BOARD_BUDGET_TOKENS);
  assert.equal(boardBudgetTokensForWindow(Number.POSITIVE_INFINITY), DEFAULT_BOARD_BUDGET_TOKENS);
  assert.equal(DEFAULT_BOARD_BUDGET_TOKENS, 1500);
  // 旧常量本身没被改（run-state / fold-llm 那两处兜底仍读它们）。
  assert.equal(RUN_STATE_BOARD_MAX_TOKENS, 1500);
  assert.equal(SUMMARIZER_BOARD_MAX_TOKENS, 1500);
});

test("判据3 摘要器输出上限联动：max(1400, 白板上限 + 700)", () => {
  assert.equal(DEFAULT_SUMMARY_MAX_TOKENS, 1400);
  assert.equal(summaryMaxTokensForWindow(256 * 1024, 1400), 1486); // 786 + 700
  assert.equal(summaryMaxTokensForWindow(128 * 1024, 1400), 1400); // 393 + 700 = 1093 ⇒ 被 floor 1400 兜住
  assert.equal(summaryMaxTokensForWindow(512 * 1024, 1400), 2272); // 1572 + 700
  // 窗口缺席 ⇒ 逐字退回 floor（不放大）。
  assert.equal(summaryMaxTokensForWindow(undefined, 1400), 1400);
  assert.equal(summaryMaxTokensForWindow(0, 1400), 1400);
  // 同一把尺子的另一入口（直接给白板上限）。
  assert.equal(summaryMaxTokensForBoardBudget(786, 1400), 1486);
  assert.equal(summaryMaxTokensForBoardBudget(undefined, 1400), 1400);
  assert.equal(defaultSummaryMaxTokensForBoard(786), 1486);
  assert.equal(defaultSummaryMaxTokensForBoard(undefined), 1400);
});

test("判据4 decideBoard 按 boardMaxTokens 闸（不给 ⇒ 旧常量 1500）", () => {
  const tokens = estimateTokens(MID_BOARD);
  assert.ok(tokens > 786, `前置：MID_BOARD 必须超 786 token，实测 ${tokens}`);
  assert.ok(tokens < 1500, `前置：MID_BOARD 必须在旧常量 1500 之下，实测 ${tokens}`);

  // 256k 派生的 786：超了就拒收。
  assert.equal(
    decideBoard({ board: MID_BOARD, previousBoard: "", boardMaxTokens: 786 }).boardRejected,
    "over-limit",
  );
  // 不给上限（老调用方）⇒ 仍然按 1500 放行。
  assert.equal(decideBoard({ board: MID_BOARD, previousBoard: "" }).board, MID_BOARD);
  // 512k 派生的 1572：放行。
  assert.equal(decideBoard({ board: MID_BOARD, previousBoard: "", boardMaxTokens: 1572 }).board, MID_BOARD);
  // 小到放得进的板：786 也放行。
  assert.equal(decideBoard({ board: SMALL_BOARD, previousBoard: "", boardMaxTokens: 786 }).board, SMALL_BOARD);
});

test("判据5 提示词里的 `不超过 N token` 跟着 boardMaxTokens 走（128k/256k/512k）；静态导出仍是 1500 兜底", () => {
  const dynamic = createSummarizerPromptGuide(undefined, { boardMaxTokens: 786 });
  assert.match(dynamic, /不超过 786 token/);
  assert.ok(!dynamic.includes("不超过 1500 token"), "给了上限就不许再写 1500");
  const wide = createSummarizerPromptGuide(undefined, { boardMaxTokens: 1572 });
  assert.match(wide, /不超过 1572 token/);
  // 128k 派生的 393（issue #1195 判据：三档窗口各断言一次）。
  assert.match(createSummarizerPromptGuide(undefined, { boardMaxTokens: 393 }), /不超过 393 token/);
  // 没给 / 非法 ⇒ 退回旧常量 1500（与 decideBoard 的兜底同一个数）。
  assert.match(createSummarizerPromptGuide(), /不超过 1500 token/);
  assert.match(createSummarizerPromptGuide(undefined, { boardMaxTokens: 0 }), /不超过 1500 token/);
  assert.match(SUMMARIZER_PROMPT_GUIDE, /不超过 1500 token/);
});

test("判据6 run-state 两道闸跟着 boardMaxTokens 走（不给 ⇒ 1500）", () => {
  const tokens = estimateTokens(MID_BOARD);
  assert.ok(tokens > 786 && tokens < 1500, `前置：MID_BOARD 必须落在 (786, 1500)，实测 ${tokens}`);

  // 闸门一：`createDeterministicRunState` 的防御性上限。
  assert.equal(createDeterministicRunState({ runId: "b1", board: MID_BOARD }).deterministic.board, MID_BOARD);
  assert.equal(
    createDeterministicRunState({ runId: "b2", board: MID_BOARD, boardMaxTokens: 786 }).deterministic.board,
    undefined,
    "超上限的板不许进 deterministic.board",
  );

  // 闸门二：`applyBoardUpdate`（持久化前的最后一道）。
  const overLimit = applyBoardUpdate({ deterministic: { board: "旧板" } },
    { board: MID_BOARD, boardMaxTokens: 786 });
  assert.equal(overLimit.rejected, "over-limit");
  assert.equal(overLimit.board, "旧板");
  assert.equal(applyBoardUpdate({ deterministic: { board: "旧板" } }, { board: MID_BOARD }).board, MID_BOARD);
});

// —— 判据 7：编排层接线（e2e，零真实 LLM）—————————————————————————————————
const SUMMARY_ANCHOR = "整理成一份可继续工作的日志";

/** 折叠摘要的回答：三行元信息 + 一段正文 + 末尾白板。 */
function summaryReply(board) {
  return `标题：短标题\n描述：一句自描述\n正文一句。\n\n白板：${board}`;
}

/** 记录摘要那一发请求（含 maxTokens 与提示词）；普通回合按 tool_use → end_turn 走完。 */
function makeProvider({ seenSummarizerRequests, board, toolTurns = 14 }) {
  let turns = 0;
  const chat = async (request) => {
    const haystack = JSON.stringify(request?.messages ?? "");
    if (haystack.includes(SUMMARY_ANCHOR)) {
      seenSummarizerRequests.push({
        maxTokens: request?.maxTokens,
        text: haystack,
      });
      return { content: [{ type: "text", text: summaryReply(board) }], stopReason: "end_turn" };
    }
    if (turns < toolTurns) {
      turns += 1;
      return {
        content: [{ type: "tool_use", id: `tu_${turns}`, name: "exec", input: { command: `echo ${turns}` } }],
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
 * 跑一轮会触发折叠的 run（256k 窗口），返回摘要那一发请求。
 * @param {{ context?: any, board?: string }} [extra]
 */
async function runFoldWithWindow256k({ context = {}, board = SMALL_BOARD } = {}) {
  const store = createMemoryTranscriptStore();
  /** @type {Array<{maxTokens?: number, text: string}>} */
  const seenSummarizerRequests = [];
  await runDirect({
    provider: makeProvider({ seenSummarizerRequests, board }),
    executeTool: async () => `tool output ${"z".repeat(400)}`,
    maxRounds: 20,
    completion: false,
    reflection: false,
    config: {
      folding: { context: { budgetTokens: 1300, keepRounds: 0, ...context } },
      metadata: { modelMetadata: { contextWindowTokens: 262144, maxOutputTokens: 4096 } },
    },
    store,
    runId: `fold-window-budget-1195-${seenSummarizerRequests.length}`,
    seed: `start ${"y".repeat(600)}`,
  });
  return seenSummarizerRequests;
}

test("判据7 接线（e2e）：256k 窗口下提示词是「不超过 786 token」、摘要 maxTokens 是 1486；宿主显式 maxSummaryTokens 逐字权威", async () => {
  // (a) 宿主没配 maxSummaryTokens ⇒ 默认值联动上去（786 + 700 = 1486）。
  const seen = await runFoldWithWindow256k();
  assert.ok(seen.length > 0, "前置：这一跑必须真的触发过折叠摘要");
  assert.match(seen[0].text, /不超过 786 token/, "提示词里的白板上限必须来自窗口派生（256k ⇒ 786）");
  assert.equal(seen[0].maxTokens, 1486, "摘要那一发的 maxTokens 必须 = max(1400, 786 + 700)");

  // (b) 宿主显式 `context.maxSummaryTokens: 900` ⇒ 逐字权威，不被放大。
  const explicit = await runFoldWithWindow256k({ context: { maxSummaryTokens: 900 } });
  assert.ok(explicit.length > 0, "前置：这一跑必须真的触发过折叠摘要");
  assert.equal(explicit[0].maxTokens, 900, "宿主显式值逐字权威，不被派生值放大");
});

// —— 策略级：boardMaxTokens 决定默认输出预算与白板闸（无须走编排层）————————————
test("判据8 策略级：boardMaxTokens 同时定默认输出预算与白板闸", async () => {
  const conversation = () => [
    { role: "user", content: "initial request" },
    { role: "assistant", content: [{ type: "text", text: "phase one" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
    { role: "assistant", content: [{ type: "text", text: "phase two" }] },
  ];
  // 786 的上限下，MID_BOARD（~1035 token）必须被拒收。
  const strategy = createFoldLlmStrategy({
    summarizer: async () => summaryReply(MID_BOARD),
    boardMaxTokens: 786,
  });
  const result = await strategy.compact(conversation(), { keepRounds: 1, board: "旧板" });
  assert.equal(result.foldSummary.boardRejected, "over-limit", "786 上限下超限的白板必须拒收");
  assert.equal(Object.hasOwn(result.foldSummary, "board"), false);
});
