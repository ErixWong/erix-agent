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

import {
  estimateTokens,
  createMemoryTranscriptStore,
  runToolLoop,
} from "../../src/index.js";
import { HISTORY_BLOCK_PREFIX } from "../../src/compact/history-block.js";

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

/** 拆轮那发的摘要：标题/描述/遗留/白板全带。 */
function splitSummary() {
  return [
    `标题：${SPLIT_TITLE}`,
    `描述：${SPLIT_DESC}`,
    "## 行动",
    "超长工具输出已折进摘要。",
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
async function runFixture(runId, extraContext = {}) {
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
        return {
          content: [{ type: "text", text: split ? splitSummary() : strategySummary() }],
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
  const result = await runToolLoop({
    provider,
    store,
    tools: [],
    executeTool: async () => JSON.stringify({ status: "no_tool" }),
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
  return { result, mainRequests, summarizerCalls, ledgerRows, store };
}

/** 账本里的 foldedFacts（可能直接挂行上，也可能挂 increment）。 */
function collectFoldedFacts(rows) {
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
  const runState = await store.loadRunState(runId);
  const runStateBoard = runState?.deterministic?.board ?? runState?.board;
  assert.equal(typeof runStateBoard, "string", `前置：loadRunState 必须读到 board，实测 ${JSON.stringify(runState)}`);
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
