// @ts-check
// issue #1167：拆轮路径（`splitRoundForBudget`）的摘要 meta（标题/描述）与白板被丢掉。
//
// 病根：拆轮用的摘要器就是 `compactionSummarizer`（与策略那折同一份 `SUMMARIZER_PROMPT_GUIDE`），
// 模型照样写了 `标题：` / `描述：` / `## 遗留` / `白板：`；但 `splitRoundForBudget` 只交回裸文本
// `foldedSummaryText`，orchestrator 把它直接拼进 `strategyFoldSummary.text` —— 既不解析 meta，
// 也不落白板决策。于是 `foldedFacts.title` 缺席（issue #1174：首行派生已删，模型没给就没有）、
// `summary` 缺席、`runLoopState.board` 还是策略那一折的旧板。（issue #1174：`legacy` 键已删，不再断言它。）
//
// 本格钉端到端：夹具真的走到拆轮那一发（策略 fold-llm 先折走 1–12 轮，超长第 13 轮由拆轮折走），
// 拆轮那发的摘要带 `标题：拆轮标题` / `描述：拆轮描述` / `## 遗留` / `白板：新白板` ⇒
// 它们必须真的落进 `foldedFacts` 与下一发请求。
// issue #1174（设计稿 §3.1 注）：白板由引擎经 `renderRunState` 渲染进 **run-state 块**（每轮整块
// 替换），`renderHistoryLayers` 的 `board` 只为不用 run-state 的宿主留着 ⇒ 引擎接线不传 board；
// 所以新白板在请求里**只出现一次**，而且**不在**历史层块里。

import assert from "node:assert/strict";
import test from "node:test";
import { createFoldFactSink } from "../helpers/fold-fact-sink-1284.js";

import {
  estimateTokens,
  createMemoryTranscriptStore,
  runToolLoop,
} from "../../src/index.js";
import { HISTORY_BLOCK_PREFIX } from "../../src/compact/history-block.js";
import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";
import { parseSummarizerMeta } from "../../src/compact/fold-llm.js";
import { buildFoldedFacts } from "../../src/compact/fold-summary-journal.js";
import { createCompactionStat, normalizeCompactionStats } from "../../src/compact/pipeline.js";

// 与 `src/run-state.js` 的白板/状态标记逐字对齐（run-state 侧那两个常量不导出）。
const BOARD_MARKER = "[白板 runs.board｜本 run 现状・整块]";
const STATE_MARKER = "[run state deterministic v1]";

const SPLIT_TITLE = "拆轮标题";
const SPLIT_DESC = "拆轮描述";
const SPLIT_BOARD = "新白板";
const STRATEGY_BOARD = "旧白板";

/** 摘要器请求的判据：system 是引擎那句压缩器开场白。 */
function isSummarizerRequest(request) {
  const sys = typeof request?.system === "string" ? request.system : "";
  return sys.includes("对话历史压缩器");
}

/** 拆轮那一发**不传 roundRange** ⇒ 序列化头是「（未知）」；策略那折恒传 roundRange。 */
function isSplitSummarizerCall(request) {
  const body = (request?.messages ?? [])
    .map((message) => (typeof message?.content === "string"
      ? message.content
      : JSON.stringify(message?.content ?? "")))
    .join("\n");
  return body.includes("【被折叠的轮次】（未知）");
}

/** 策略那折的摘要：**故意不带** `标题：`/`描述：`（走 `*Missing` 分支），只带 `## 遗留` 与旧白板。 */
function strategySummary() {
  return [
    "## 行动",
    "例行巡检轮次已归档。",
    "## 遗留",
    "策略遗留",
    "## 关键词",
    "1167 strategy",
    "",
    "白板：",
    "## 约束",
    STRATEGY_BOARD,
  ].join("\n");
}

const SPLIT_BODY_MARKER = "超长工具输出已折进摘要";

/** 拆轮那发的摘要：标题/描述/遗留/白板全带。 */
function splitSummary() {
  return [
    `标题：${SPLIT_TITLE}`,
    `描述：${SPLIT_DESC}`,
    "## 行动",
    `${SPLIT_BODY_MARKER}。`,
    "## 遗留",
    "拆轮遗留",
    "## 关键词",
    "1167 split",
    "",
    "白板：",
    "## 约束",
    SPLIT_BOARD,
  ].join("\n");
}

/** 拆轮那发的摘要：故意不带 `描述：` 行（历史行只能靠 `increment` 退路取本折正文）。 */
function splitSummaryNoDescription() {
  return [
    `标题：${SPLIT_TITLE}`,
    "## 行动",
    `${SPLIT_BODY_MARKER}。`,
    "## 遗留",
    "拆轮遗留",
    "## 关键词",
    "1167 split",
  ].join("\n");
}

/** 纯元信息 + 纯空白 body（评审 nit：body 为 `"   \\n  "` 的情形）。 */
function whitespaceBodyMetaOnly() {
  return [
    `标题：${SPLIT_TITLE}`,
    `描述：${SPLIT_DESC}`,
    "   ",
    "  ",
  ].join("\n");
}

// ── 夹具：12 轮 filler + 1 轮超长工具输出（与 #1046 的 S4 同形，但不需要哨兵）──
function fillerRound(round, perRoundTokens = 800) {
  let text = `[第 ${round} 轮 · 例行巡检，无关键决策]\n`;
  let guard = 0;
  while (estimateTokens(text) < perRoundTokens && guard < 200) {
    text += `第 ${round} 轮巡检记录 #${guard}：网关指标平稳，队列无积压，缓存命中率正常。\n`;
    guard += 1;
  }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}

function giantRound(tokens = 26_000) {
  let big = "[超长工具输出：一次读进的大对象清单]\n";
  let guard = 0;
  while (estimateTokens(big) < tokens && guard < 20_000) {
    big += `row ${guard} value=${(guard * 7919) % 1_000_000} ${"x".repeat(6)}\n`;
    guard += 1;
  }
  return { user: big };
}

async function seedStore(store, runId) {
  const rounds = [];
  for (let round = 1; round <= 12; round += 1) rounds.push(fillerRound(round));
  rounds.push(giantRound());
  let round = 0;
  for (const entry of rounds) {
    round += 1;
    const key = `${runId}:round:${round}`;
    const messages = [{ role: "user", content: [{ type: "text", text: entry.user }] }];
    if (typeof entry.assistant === "string" && entry.assistant !== "") {
      messages.push({ role: "assistant", content: [{ type: "text", text: entry.assistant }] });
    }
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1_700_000_000_000 + round * 1000).toISOString(),
      messages,
    });
  }
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (block === null || typeof block !== "object") return "";
    if (block.type === "text" || block.type === "thinking" || block.type === "reasoning") {
      return [block.text, block.thinking, block.reasoning_content]
        .filter((value) => typeof value === "string")
        .join("");
    }
    if (block.type === "tool_use") return `[tool_use ${block.name ?? "?"} ${JSON.stringify(block.input ?? {})}]`;
    if (block.type === "tool_result") return `[tool_result] ${contentText(block.content)}`;
    return `[${block.type}]`;
  }).join("\n");
}

/** 跑一次 S4 形夹具：返回主循环请求、摘要器调用清单与账本行。 */
async function runFixture(runId, extraContext = {}, extraOptions = {}, summaryTexts = {}) {
  const store = createMemoryTranscriptStore();
  await seedStore(store, runId);
  const mainRequests = [];
  /** @type {{ split: boolean, system: string }[]} */
  const summarizerCalls = [];
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(request) {
      if (isSummarizerRequest(request)) {
        const split = isSplitSummarizerCall(request);
        summarizerCalls.push({ split, system: String(request?.system ?? "") });
        const text = split
          ? (summaryTexts.split ?? splitSummary())
          : (summaryTexts.strategy ?? strategySummary());
        return {
          content: [{ type: "text", text }],
          stopReason: "end_turn",
        };
      }
      mainRequests.push({
        system: typeof request?.system === "string" ? request.system : "",
        messages: request?.messages,
      });
      return { content: [{ type: "text", text: "（桩答复）" }], stopReason: "end_turn" };
    },
  };
  provider.chatStream = (request) => provider.chat(request);
  // issue #1284：轮记录那份 `foldedFacts` 已停写 ⇒ `title`/`summary`/`source`/`origin`/`increment`
  // 这些「不是 folds 列」的键只在**引擎边界**那份里完整（`onFoldSummary` 载荷）。本文件的判据都是
  // 旧形状那一份 ⇒ 取数口换成钩子（`collectFoldedFacts` 优先用它）。
  const sink = createFoldFactSink();
  const result = await runToolLoop({
    onFoldSummary: sink.onFoldSummary,
    provider,
    store,
    tools: [],
    executeTool: async () => JSON.stringify({ status: "no_tool" }),
    ...extraOptions,
    config: {
      tuning: { maxTokens: 1024 },
      metadata: { toolContext: {} },
      run: { runId, maxRounds: 2, resume: true, persistence: "required", stallDetection: false },
      input: { system: "这是一次性的记忆问答评测。只依据你现在能看到的内容作答。" },
      folding: {
        context: {
          budgetTokens: 16_000,
          keepRounds: 4,
          task: "1167-split-round-meta",
          maxSummaryTokens: 2000,
          summarizerTimeoutMs: 60_000,
          summarizerBudgetMs: 300_000,
          ...extraContext,
        },
        toolResultTtl: 8,
      },
    },
  });
  const ledgerRows = await store.load(runId);
  lastFoldSink = sink;
  return { result, mainRequests, summarizerCalls, ledgerRows, store, sink };
}

/** 最近一次 `runFixture` 的钩子载荷（issue #1284 起 old-shape 的唯一完整来源）。 */
let lastFoldSink = null;

/** 账本里的 foldedFacts（可能直接挂行上，也可能挂 increment）。 */
function collectFoldedFacts(rows) {
  if (lastFoldSink !== null && lastFoldSink.facts().length > 0) return lastFoldSink.facts();
  const out = [];
  for (const row of rows ?? []) {
    const facts = row?.foldedFacts ?? row?.__foldedFacts ?? null;
    if (facts && typeof facts === "object") out.push(facts);
    if (row && typeof row.increment === "object" && row.increment) out.push(row.increment);
  }
  return out;
}

test("#1167 拆轮摘要的标题/描述进 foldedFacts（策略那折没给的由拆轮的补上）", async () => {
  const runId = "1167-split-round-meta";
  const { summarizerCalls, ledgerRows } = await runFixture(runId);

  // 前置：真的走到拆轮那一发（否则下面全是空断言）。
  const splitCalls = summarizerCalls.filter((call) => call.split);
  assert.ok(splitCalls.length >= 1,
    `前置：必须有拆轮那一发的摘要调用；实测摘要器调用 ${JSON.stringify(summarizerCalls)}`);
  assert.ok(summarizerCalls.some((call) => !call.split),
    "前置：策略那折也必须真的发过摘要调用");

  const facts = collectFoldedFacts(ledgerRows);
  const semantic = facts.filter((value) => value.origin === "semantic");
  assert.ok(semantic.length >= 1, "前置：账本里必须有语义折的 foldedFacts");

  for (const value of semantic) {
    // 断言 1：标题来自拆轮摘要（策略那折压根没给 `标题：` 行）⇒ 不带前缀、不退回首行派生。
    assert.equal(value.title, SPLIT_TITLE,
      `foldedFacts.title 必须等于拆轮摘要的标题，实测 ${JSON.stringify(value.title)}`);
    assert.equal(Object.hasOwn(value, "titleFallback"), false,
      "foldedFacts.titleFallback 键已退役（标题是模型给的，首行派生也删了）");
    // 断言 2：描述来自拆轮摘要 —— 它同时就是九列的 description。
    assert.equal(value.summary, SPLIT_DESC,
      `foldedFacts.summary 必须等于拆轮摘要的描述，实测 ${JSON.stringify(value.summary)}`);
  }
});

test("#1167 拆轮摘要的白板进 runLoopState.board ⇒ 下一发请求带着新白板", async () => {
  const runId = "1167-split-round-board";
  const { mainRequests, summarizerCalls, store } = await runFixture(runId);

  assert.ok(summarizerCalls.some((call) => call.split),
    `前置：必须有拆轮那一发的摘要调用；实测 ${JSON.stringify(summarizerCalls)}`);

  // 断言 4a：拆轮那发的 `白板：` 整块覆盖策略那折的旧板 —— 从 store 读回落盘的 run state
  // （`result.runState` 恒为 undefined，读它是空断言）。
  // issue #1261（store v2 阶段 2-d）：快照已删 ⇒ 白板的 durable 真值是 `events` 通道里
  // `whiteboard-update` 的**最后一行**（追加序 = 真值序）。
  const boardRows = (await store.loadEvents(runId))
    .filter((row) => row.kind === "whiteboard-update" && typeof row.payload?.board === "string");
  const runStateBoard = boardRows.length > 0 ? boardRows.at(-1).payload.board : undefined;
  assert.equal(typeof runStateBoard, "string",
    `前置：events 通道必须读得到 board，实测 ${JSON.stringify(boardRows.map((r) => r.payload.board))}`);
  assert.ok(runStateBoard.includes(SPLIT_BOARD),
    `runState.board 必须含拆轮摘要给的新白板，实测 ${JSON.stringify(runStateBoard)}`);
  // 断言 4b：模型下一发请求里真的看见了新白板 —— 而且**只出现一次**、且**不在**历史层块里。
  // 白板由 run-state 块（`renderRunState`，带 `BOARD_MARKER`）带进上下文（设计稿 §3.1 注）；
  // 历史层块的 `board` 一格在引擎接线里不传（否则白板会出现两次）。
  const textsOfRequest = (request) => {
    const out = [];
    for (const message of request.messages ?? []) {
      if (typeof message?.content === "string") out.push(message.content);
      else if (Array.isArray(message?.content)) {
        for (const block of message.content) {
          if (typeof block?.text === "string") out.push(block.text);
        }
      }
    }
    return out;
  };
  const countOf = (/** @type {string} */ text, /** @type {string} */ needle) =>
    text.split(needle).length - 1;
  const withHistory = mainRequests.filter((request) => textsOfRequest(request)
    .some((text) => text.startsWith(HISTORY_BLOCK_PREFIX)));
  assert.ok(withHistory.length >= 1, "前置：必须有请求带着历史层块（否则判据是空断言）");
  for (const request of withHistory) {
    const blocks = textsOfRequest(request);
    const all = blocks.join("\n");
    assert.equal(countOf(all, STATE_MARKER), 1,
      `请求里 ${STATE_MARKER} 必须恰好 1 次（run-state 块在场且只有一份）；实测 ${countOf(all, STATE_MARKER)}`);
    assert.equal(countOf(all, BOARD_MARKER), 1,
      `请求里 ${BOARD_MARKER} 必须恰好 1 次（白板只渲染一次）；实测 ${countOf(all, BOARD_MARKER)}`);
    assert.equal(countOf(all, SPLIT_BOARD), 1,
      `白板正文「${SPLIT_BOARD}」必须恰好出现 1 次；实测 ${countOf(all, SPLIT_BOARD)}`);
    assert.ok(all.includes(SPLIT_BOARD),
      `请求里必须出现拆轮摘要给的新白板「${SPLIT_BOARD}」；实测片段：${all.slice(0, 800)}`);
    assert.equal(blocks.filter((text) => text.startsWith(HISTORY_BLOCK_PREFIX))
      .some((text) => text.includes(SPLIT_BOARD)), false,
    `历史层块里不许再出现白板「${SPLIT_BOARD}」（引擎接线不传 board）`);
  }
});

test("#1176(a)/#1176(b) 拆轮摘要的元信息/白板行不进 foldedFacts.text；compactionStats[].foldSummary 白板反映拆轮值", async () => {
  const runId = "1176-split-text-and-stats";
  const { result, summarizerCalls, ledgerRows } = await runFixture(runId);

  assert.ok(summarizerCalls.some((call) => call.split),
    `前置：必须有拆轮那一发的摘要调用；实测 ${JSON.stringify(summarizerCalls)}`);

  const facts = collectFoldedFacts(ledgerRows)
    .filter((value) => typeof value?.text === "string"
      && value.text.includes("超长工具输出已折进摘要"));
  assert.ok(facts.length >= 1, "前置：账本里必须有拆轮那一折的 foldedFacts");
  for (const value of facts) {
    for (const forbidden of ["标题：", "描述：", "白板："]) {
      assert.equal(value.text.includes(forbidden), false,
        `foldedFacts.text 不得含元信息/白板行「${forbidden}」；实测 ${JSON.stringify(value.text)}`);
    }
    assert.equal(value.summary, SPLIT_DESC,
      `foldedFacts.summary 必须等于拆轮描述，实测 ${JSON.stringify(value.summary)}`);
  }

  const stats = (result?.compactionStats ?? [])
    .filter((stat) => stat?.foldSummary !== undefined);
  assert.ok(stats.length >= 1, `前置：compactionStats 里必须有 foldSummary，实测 ${JSON.stringify(result?.compactionStats)}`);
  const foldSummary = stats[stats.length - 1].foldSummary;
  assert.equal(typeof foldSummary.board, "string",
    `compactionStats[].foldSummary.board 必须在场，实测 ${JSON.stringify(foldSummary)}`);
  assert.ok(foldSummary.board.includes(SPLIT_BOARD),
    `compactionStats[].foldSummary.board 必须反映拆轮的新白板「${SPLIT_BOARD}」，实测 ${JSON.stringify(foldSummary.board)}`);
  assert.equal(foldSummary.board.includes(STRATEGY_BOARD), false,
    `compactionStats[].foldSummary.board 不得再停策略那折的旧白板「${STRATEGY_BOARD}」，实测 ${JSON.stringify(foldSummary.board)}`);
  assert.equal(Object.hasOwn(foldSummary, "boardRejected"), false,
    "三态互斥：board 在场时不许同时带 boardRejected");
  assert.equal(Object.hasOwn(foldSummary, "boardMissing"), false,
    "三态互斥：board 在场时不许同时带 boardMissing");
});

test("#1176(c) 机械策略 + 拆轮：source 记 llm ⇒ foldedFacts.summary 非空（描述不被静默丢）", async () => {
  const runId = "1176-mechanical-strategy-split";
  const { summarizerCalls, ledgerRows } = await runFixture(runId, {}, {
    capabilities: { ports: { strategy: createFoldStatisticalStrategy() } },
  });

  assert.ok(summarizerCalls.length >= 1, "前置：拆轮那一发真的调了 LLM 摘要器");
  assert.ok(summarizerCalls.every((call) => call.split),
    "前置：策略折是零 LLM 机械策略 ⇒ 只有拆轮那一发走 LLM 摘要器");

  const facts = collectFoldedFacts(ledgerRows)
    .filter((value) => typeof value?.text === "string"
      && value.text.includes("超长工具输出已折进摘要"));
  assert.ok(facts.length >= 1, "前置：账本里必须有拆轮那一折的 foldedFacts");
  for (const value of facts) {
    assert.equal(value.source, "llm", `source 必须记 llm，实测 ${JSON.stringify(value.source)}`);
    assert.equal(value.origin, "semantic", `origin 必须映射到 semantic，实测 ${JSON.stringify(value.origin)}`);
    assert.equal(typeof value.summary, "string", `foldedFacts.summary 必须存在，实测 ${JSON.stringify(value.summary)}`);
    assert.ok(value.summary.length > 0, `foldedFacts.summary 必须非空，实测 ${JSON.stringify(value.summary)}`);
    assert.equal(value.summary, SPLIT_DESC, `foldedFacts.summary 必须等于拆轮描述，实测 ${JSON.stringify(value.summary)}`);
    assert.equal(value.text.includes("标题："), false, `foldedFacts.text 不得含标题行；实测 ${JSON.stringify(value.text)}`);
  }
});

test("#1174 summaryRole=system：run-state/白板块仍能锚进 system 历史块消息", async () => {
  const runId = "1167-split-round-system-role";
  const { mainRequests } = await runFixture(runId, { summaryRole: "system" });
  const textsOfRequest = (request) => {
    const out = [];
    for (const message of request.messages ?? []) {
      if (typeof message?.content === "string") out.push(message.content);
      else if (Array.isArray(message?.content)) {
        for (const block of message.content) {
          if (typeof block?.text === "string") out.push(block.text);
        }
      }
    }
    return out;
  };
  const countOf = (/** @type {string} */ text, /** @type {string} */ needle) =>
    text.split(needle).length - 1;
  const withHistory = mainRequests.filter((request) => textsOfRequest(request)
    .some((text) => text.startsWith(HISTORY_BLOCK_PREFIX)));
  assert.ok(withHistory.length >= 1, "前置：必须有请求带着历史层块（否则判据是空断言）");
  for (const request of withHistory) {
    const blocks = textsOfRequest(request);
    const all = blocks.join("\n");
    assert.equal(countOf(all, STATE_MARKER), 1,
      `system-role 下请求里 ${STATE_MARKER} 必须恰好 1 次；实测 ${countOf(all, STATE_MARKER)}`);
    assert.equal(countOf(all, BOARD_MARKER), 1,
      `system-role 下请求里 ${BOARD_MARKER} 必须恰好 1 次；实测 ${countOf(all, BOARD_MARKER)}`);
    assert.equal(countOf(all, SPLIT_BOARD), 1,
      `system-role 下白板正文「${SPLIT_BOARD}」必须恰好出现 1 次；实测 ${countOf(all, SPLIT_BOARD)}`);
    // 历史块确实落在 system 消息里，且历史块本体（startsWith 前缀的那个正文块）不含白板。
    const historyBlocks = (request.messages ?? [])
      .filter((message) => message?.role === "system")
      .flatMap((message) => (Array.isArray(message.content)
        ? message.content
        : [{ text: message.content }]))
      .map((block) => block?.text)
      .filter((text) => typeof text === "string" && text.startsWith(HISTORY_BLOCK_PREFIX));
    assert.ok(historyBlocks.length >= 1,
      "前置：summaryRole=system 时历史块必须在 system 消息里");
    assert.equal(historyBlocks.some((text) => text.includes(SPLIT_BOARD)), false,
      `system 历史块里不许含白板「${SPLIT_BOARD}」`);
    // 评审 nit：run-state/白板块必须和历史块在**同一条** system 消息里（而不是分居两条消息）。
    const carrierMessage = (request.messages ?? []).find((message) => message?.role === "system"
      && (Array.isArray(message.content) ? message.content : [{ text: message.content }])
        .some((block) => typeof block?.text === "string" && block.text.startsWith(HISTORY_BLOCK_PREFIX)));
    assert.ok(carrierMessage !== undefined, "前置：必须找到承载历史块的 system 消息");
    const carrierBlocks = (Array.isArray(carrierMessage.content)
      ? carrierMessage.content
      : [{ text: carrierMessage.content }]).map((block) => String(block?.text ?? ""));
    assert.ok(carrierBlocks.some((text) => text.includes(STATE_MARKER)),
      "run-state 块必须和 system 历史块同处一条消息");
    assert.ok(carrierBlocks.some((text) => text.includes(BOARD_MARKER)),
      "白板块必须和 system 历史块同处一条消息");
  }
});

/** 收集主循环请求里所有历史层块正文。 */
function historyBlocksOf(mainRequests) {
  const out = [];
  for (const request of mainRequests) {
    for (const message of request.messages ?? []) {
      const blocks = typeof message?.content === "string"
        ? [message.content]
        : (Array.isArray(message?.content)
          ? message.content.map((block) => (typeof block?.text === "string" ? block.text : ""))
          : []);
      for (const text of blocks) {
        if (text.startsWith(HISTORY_BLOCK_PREFIX)) out.push(text);
      }
    }
  }
  return out;
}

test("评审 nit（空白 body）：纯元信息摘要的空白 body 按 trim 回退（issue #1195 起优先退到描述）", async () => {
  // issue #1195（里程碑 3）：无 `## ` 小节且 body 空白时，解析器把 `body` 退到 `描述` 文本
  // ⇒ 元信息-only 摘要也能交出可读替代物（不再落到调用方那层机械摘要回退）。
  const parsed = parseSummarizerMeta(["标题：t", "描述：d", "   \n  "].join("\n"));
  assert.equal(parsed.body, "d",
    `无小节摘要的 body 退到描述；实测 ${JSON.stringify(parsed.body)}`);
  // 连描述都没有可退时，body 仍是空白 ⇒ buildFoldedFacts 返回 undefined（回退必须发生在调用方，
  // 否则绕过回退——这条旧判据仍然成立，只是夹具改成「无描述」）。
  const noDesc = parseSummarizerMeta(["标题：t", "   \n  "].join("\n"));
  assert.equal(noDesc.body.trim(), "",
    `无描述可退时 body 仍是空白；实测 ${JSON.stringify(noDesc.body)}`);
  assert.equal(buildFoldedFacts({ text: noDesc.body, source: "llm" }), undefined,
    "buildFoldedFacts 对纯空白正文返回 undefined（回退必须发生在调用方，否则绕过回退）");

  const runId = "1176-whitespace-body-fallback";
  const { ledgerRows, result } = await runFixture(runId, {}, {}, {
    strategy: whitespaceBodyMetaOnly(),
    split: whitespaceBodyMetaOnly(),
  });
  const facts = collectFoldedFacts(ledgerRows);
  assert.ok(facts.length >= 1,
    `前置：必须有 foldedFacts；实测 ${JSON.stringify(ledgerRows.map((row) => Object.keys(row)))}`);
  for (const value of facts) {
    assert.equal(typeof value.text, "string");
    assert.ok(value.text.trim() !== "",
      `空白摘要正文必须回退（issue #1195 起退到描述），不得产出空白 text；实测 ${JSON.stringify(value.text)}`);
  }
  assert.ok((result?.compactionStats ?? []).length >= 1, "前置：折叠真的发生过");
});

test("评审 nit（增量镜像）：拆轮摘要正文进 increment，无 description 时出现在历史层渲染结果里", async () => {
  const runId = "1178-split-body-in-history";
  const { mainRequests, summarizerCalls, ledgerRows } = await runFixture(runId, {}, {}, {
    split: splitSummaryNoDescription(),
  });
  assert.ok(summarizerCalls.some((call) => call.split), "前置：必须走到拆轮那一发");

  const facts = collectFoldedFacts(ledgerRows)
    .filter((value) => typeof value?.text === "string" && value.text.includes(SPLIT_BODY_MARKER));
  assert.ok(facts.length >= 1, "前置：账本里必须有拆轮那一折的 foldedFacts");
  for (const value of facts) {
    assert.equal(Object.hasOwn(value, "summary"), false,
      `本夹具不带描述行 ⇒ 不得凭空有 summary；实测 ${JSON.stringify(value.summary)}`);
    const incrementText = value.increment?.text ?? "";
    assert.ok(incrementText.includes(SPLIT_BODY_MARKER),
      `拆轮摘要正文必须进 increment；实测 ${JSON.stringify(value.increment)}`);
    assert.equal(value.increment?.origin, "semantic",
      `拆轮 LLM 正文的 increment origin 必须是 semantic；实测 ${JSON.stringify(value.increment)}`);
  }

  const blocks = historyBlocksOf(mainRequests);
  assert.ok(blocks.length >= 1, "前置：必须有请求带着历史层块（否则判据是空断言）");
  assert.ok(blocks.some((text) => text.includes(SPLIT_BODY_MARKER)),
    `拆轮摘要正文必须出现在历史层渲染结果里；实测 ${JSON.stringify(blocks).slice(0, 800)}`);
});

test("评审 nit（合并断言）：boardMissing 不抹旧板 / boardRejected 覆盖旧板，state 重建保留三态", async () => {
  // ① 拆轮没提白板（boardMissing="no-line"）：不得抹掉策略那折已有的 board。
  const missingRunId = "1178-split-board-missing";
  const missing = await runFixture(missingRunId, {}, {}, {
    split: ["## 行动", "拆轮摘要正文（无白板段）。"].join("\n"),
  });
  assert.ok(missing.summarizerCalls.some((call) => call.split), "前置：必须走到拆轮那一发");
  const missingFoldSummary = (missing.result?.compactionStats ?? [])
    .filter((stat) => stat?.foldSummary !== undefined)
    .at(-1)?.foldSummary;
  assert.equal(typeof missingFoldSummary?.board, "string",
    `boardMissing 不抹旧板：foldSummary.board 必须在场；实测 ${JSON.stringify(missingFoldSummary)}`);
  assert.ok(missingFoldSummary.board.includes(STRATEGY_BOARD),
    `foldSummary.board 必须仍是策略那折的白板；实测 ${JSON.stringify(missingFoldSummary.board)}`);
  assert.equal(Object.hasOwn(missingFoldSummary, "boardMissing"), false,
    "board 在场时不得同时带 boardMissing（三态互斥）");
  assert.equal(Object.hasOwn(missingFoldSummary, "boardRejected"), false,
    "board 在场时不得同时带 boardRejected（三态互斥）");

  // ② 拆轮给「白板：无」（旧板非空 ⇒ boardRejected）：覆盖策略那折的 board。
  const rejectedRunId = "1178-split-board-rejected";
  const rejected = await runFixture(rejectedRunId, {}, {}, {
    split: ["## 行动", "拆轮摘要正文（白板为空）。", "", "白板：", "无"].join("\n"),
  });
  assert.ok(rejected.summarizerCalls.some((call) => call.split), "前置：必须走到拆轮那一发");
  const rejectedFoldSummary = (rejected.result?.compactionStats ?? [])
    .filter((stat) => stat?.foldSummary !== undefined)
    .at(-1)?.foldSummary;
  assert.equal(rejectedFoldSummary?.boardRejected, "empty-over-nonempty",
    `boardRejected 必须反映拆轮的空板拒收；实测 ${JSON.stringify(rejectedFoldSummary)}`);
  assert.equal(Object.hasOwn(rejectedFoldSummary ?? {}, "board"), false,
    "boardRejected 在场时不得同时带 board");
  assert.equal(Object.hasOwn(rejectedFoldSummary ?? {}, "boardMissing"), false,
    "boardRejected 在场时不得同时带 boardMissing");
  const rejectedBoardRows = (await rejected.store.loadEvents(rejectedRunId))
    .filter((row) => row.kind === "whiteboard-update" && typeof row.payload?.board === "string");
  const rejectedRunBoard = rejectedBoardRows.length > 0
    ? rejectedBoardRows.at(-1).payload.board : undefined;
  assert.equal(typeof rejectedRunBoard, "string", "前置：events 通道必须读得到 board");
  assert.ok(rejectedRunBoard.includes(STRATEGY_BOARD),
    `boardRejected ⇒ 旧板由上层保持；实测 ${JSON.stringify(rejectedRunBoard)}`);

  // ③ 统计 state 重建（normalizeCompactionStats → createCompactionStat）三态不丢。
  const rebuilt = normalizeCompactionStats(rejected.result.compactionStats)
    .filter((stat) => stat?.foldSummary !== undefined);
  const rebuiltBoardRejected = rebuilt.at(-1)?.foldSummary;
  assert.equal(rebuiltBoardRejected?.boardRejected, "empty-over-nonempty",
    `state 重建后 boardRejected 不得丢；实测 ${JSON.stringify(rebuiltBoardRejected)}`);
  const rebuiltMissing = normalizeCompactionStats(missing.result.compactionStats)
    .filter((stat) => stat?.foldSummary !== undefined)
    .at(-1)?.foldSummary;
  assert.ok(rebuiltMissing?.board?.includes(STRATEGY_BOARD),
    `state 重建后 board 不得丢；实测 ${JSON.stringify(rebuiltMissing)}`);
  // boardMissing 单独过重建：直接构造一条带 boardMissing 的统计投影。
  const directMissing = normalizeCompactionStats([
    createCompactionStat({ compacted: true, foldSummary: { boardMissing: "no-line" } }),
  ])[0]?.foldSummary;
  assert.equal(directMissing?.boardMissing, "no-line",
    `state 重建后 boardMissing 不得丢；实测 ${JSON.stringify(directMissing)}`);
  assert.equal(Object.hasOwn(directMissing ?? {}, "board"), false);
  assert.equal(Object.hasOwn(directMissing ?? {}, "boardRejected"), false);
});
