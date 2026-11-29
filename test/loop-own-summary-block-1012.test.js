// @ts-check
// issue #1012 判据：摘要块的**所有权交给循环**，且**只有一个插入点**。
//
// 唯一插入点（第六版的硬要求）：`src/loop/orchestrator.js` 里 `pinFedSummaryBlock(` 之前那一刻
// ——折叠层已全部定稿（策略那一发 + 预算兜底 + 兜底摘要 prepend），而安全层与 user-turn 守卫
// 都还没动手。前五版（#1010 / #1011 / #1018）全都把插入动作放进「策略折完仍超预算 ⇒ 走机械兜底」
// 那条分支，于是「策略折完已经装得下」那条路整条绕过 ⇒ 分层块根本不出现。
// ⇒ **格 1 就是那条路的反证**：机械兜底没跑（`foldedFacts.degradeReason !== "budget_fallback_mechanical"`），
//   前缀块仍然恰好一块。
//
// 零真实 LLM（fake provider）、内存 store、不写盘、不碰 `~/.erix`。
import assert from "node:assert/strict";
import test from "node:test";

import { createFoldStatisticalStrategy } from "../src/compact/fold-statistical.js";
import { CANNOT_FIT_NOTE } from "../src/compact/history-render.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const TOOLS = [{
  name: "echo",
  description: "回显输入",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
}];

/** 窗口元数据在场 ⇒ 渲染器有 `B` 可算 ⇒ 循环接管那块（判据 7 的反面用它）。 */
const WINDOW_METADATA = { contextWindowTokens: 100000, maxOutputTokens: 1024 };

/**
 * 一串 fake 响应：每轮一个 `tool_use`（正文够大 ⇒ 预算一压就折），最后一轮收尾。
 *
 * @param {number} rounds
 */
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
 * 真跑一次会折叠的 run（策略用内置 `fold-statistical`：它**自己**会把摘要块插进返回的 messages，
 * 正是「两个所有者」那个形状，也是判据 3 要摘掉的东西）。
 *
 * @param {{budgetTokens: number, rounds?: number, metadata?: object|null, keepRounds?: number,
 *   nextUserTurn?: (payload: any) => string|null}} input
 */
async function runFold(input) {
  const {
    budgetTokens,
    rounds = 14,
    metadata = WINDOW_METADATA,
    keepRounds = 2,
    nextUserTurn = null,
  } = input;
  const runId = `own-1012-${Math.random().toString(36).slice(2, 10)}`;
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider(toolScript(rounds));
  const observerErrors = [];
  const result = await runDirect({
    seed: "开始任务 TASKBRIEF_1012",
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
      // 窗口元数据的家（引擎拒收扁平拼写）：`config.metadata.modelMetadata`。
      ...(metadata === null ? {} : { metadata: { modelMetadata: metadata } }),
    },
    capabilities: {
      ports: { strategy: createFoldStatisticalStrategy({ keepRounds }) },
      hooks: {
        ...(nextUserTurn ? { nextUserTurn } : {}),
        onObserverError: (/** @type {any} */ error, /** @type {any} */ context) => {
          observerErrors.push({ message: String(error?.message ?? ""), context });
        },
      },
    },
  });
  const rows = await store.load(runId);
  return { runId, store, provider, rows, observerErrors, result };
}

/**
 * 最后一条**主对话**请求（不是轮判定那发——它只带一条 user 消息，没有对话形状）。
 * 判据要看的是「喂给模型的那一串上下文」，所以按对话形状取，不按下标取最后一发。
 */
function lastMainRequest(provider) {
  return provider.requests.filter((request) => (
    Array.isArray(request?.messages) && request.messages.length > 1
  )).at(-1);
}

/** 一次请求里的全部 text 块正文（逐条消息、**逐块**，不只 `content[0]`）。 */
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

/** 一块以循环前缀开头的块（恰好一块时返回它，否则 `undefined`）。 */
function singlePrefixBlock(request) {
  const hits = textBlocksOfRequest(request).filter((text) => (
    text.startsWith(HISTORY_BLOCK_PREFIX)
  ));
  return hits.length === 1 ? hits[0] : undefined;
}

function countPrefixBlocks(request) {
  return textBlocksOfRequest(request).filter((text) => (
    text.startsWith(HISTORY_BLOCK_PREFIX)
  )).length;
}

function countMarkerBlocks(request) {
  return textBlocksOfRequest(request).filter((text) => (
    text.includes("【上下文折叠·v1·erix-9f6e2c】")
  )).length;
}

/** 账本里所有折叠区间（按落盘序）。 */
function foldRangesOf(rows) {
  return rows
    .map((row) => row?.foldedRoundRange)
    .filter((range) => Number.isSafeInteger(range?.from) && Number.isSafeInteger(range?.to));
}

/** 机械兜底那一发**跑过**的痕迹（`foldedFacts.degradeReason`）。 */
function mechanicalFallbackRan(rows) {
  return rows.some((row) => (
    row?.foldedFacts?.degradeReason === "budget_fallback_mechanical"
  ));
}

// ─── 格 1：策略折完已经装得下（不触发机械兜底）⇒ 前缀块仍然恰好一块 ──────────────
test("#1012-1 策略折完已装得下（机械兜底没跑）⇒ 前缀块恰好一块且覆盖到本次折的 to", async () => {
  const { provider, rows } = await runFold({ budgetTokens: 3000, rounds: 16, keepRounds: 1 });
  const ranges = foldRangesOf(rows);
  assert.ok(ranges.length >= 1, `必须至少折一次，实测行：${JSON.stringify(rows.map((r) => r.foldedRoundRange))}`);
  assert.equal(
    mechanicalFallbackRan(rows),
    false,
    "本格的**前提**是机械兜底没跑（策略折完就装得下）——否则测的就不是唯一插入点，而是兜底分支",
  );
  const block = singlePrefixBlock(lastMainRequest(provider));
  assert.ok(
    typeof block === "string",
    `最后一发请求里必须恰好一块前缀块，实测块数=${countPrefixBlocks(lastMainRequest(provider))}`,
  );
  const lastTo = ranges[ranges.length - 1].to;
  assert.ok(
    block.includes(`–${lastTo} 轮`),
    `块必须覆盖到本次折的 to=${lastTo}，实测块：${JSON.stringify(block)}`,
  );
});

// ─── 格 2：连折 9 次 ⇒ 块数仍为 1，覆盖到最后一折的 to ─────────────────────────
test("#1012-2 连折 9 次 ⇒ 前缀块仍恰好一块，覆盖到 to=11（旧块被前缀替换、不堆）", async () => {
  const { provider, rows } = await runFold({ budgetTokens: 1750, rounds: 16, keepRounds: 1 });
  const ranges = foldRangesOf(rows);
  assert.equal(
    ranges.length,
    9,
    `前置断言：必须真的折了 9 次，实测 ${ranges.length} 次，区间=${JSON.stringify(ranges)}`,
  );
  const lastTo = ranges[ranges.length - 1].to;
  assert.equal(lastTo, 11, `最后一折的 to 应为 11，实测 ${lastTo}（区间=${JSON.stringify(ranges)}）`);
  const last = lastMainRequest(provider);
  assert.equal(countPrefixBlocks(last), 1, `前缀块必须恰好一块，实测 ${countPrefixBlocks(last)} 块`);
  const block = singlePrefixBlock(last);
  assert.ok(block.includes(`–${lastTo} 轮`), `块必须覆盖到 to=${lastTo}，实测：${JSON.stringify(block)}`);
});

// ─── 格 3：策略自插（fold-statistical）⇒ 那块被摘掉，只剩循环那一块 ──────────────
test("#1012-3 策略自插的摘要块被摘掉 ⇒ 前缀块数 1、marker 块数 0", async () => {
  const { provider, rows } = await runFold({ budgetTokens: 2600, rounds: 12, keepRounds: 1 });
  const ranges = foldRangesOf(rows);
  assert.ok(ranges.length >= 2, `必须真的折过至少两次，实测 ${ranges.length} 次`);
  const last = lastMainRequest(provider);
  assert.equal(countMarkerBlocks(last), 0, `策略那块必须被摘掉，实测 marker 块数=${countMarkerBlocks(last)}`);
  assert.equal(countPrefixBlocks(last), 1, `最终只剩循环那一块，实测前缀块数=${countPrefixBlocks(last)}`);
});

// ─── 格 4：前缀碰撞 —— 用户原文保留、宿主写的「引擎开头」按位置规则处理 ───────────
test("#1012-4 前缀碰撞：以「第 1–2 轮」开头的用户原文必须保留；宿主文本冒充前缀 ⇒ 最终仍只有一块前缀块", async () => {
  const HOST_FAKE = `${HISTORY_BLOCK_PREFIX}这不是引擎写的`;
  const USER_ORIGINAL = "第 1–2 轮的补充说明 USER_ORIGINAL_KEEP";
  const { provider, rows } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    keepRounds: 1,
    nextUserTurn: (/** @type {any} */ payload) => {
      if (payload?.round === 9) return USER_ORIGINAL;
      if (payload?.round === 10) return HOST_FAKE;
      return null;
    },
  });
  const requests = provider.requests.filter((request) => (
    Array.isArray(request?.messages) && request.messages.length > 1
  ));
  const triples = requests.map((request) => {
    const blocks = textBlocksOfRequest(request);
    return {
      host: blocks.some((text) => text === HOST_FAKE),
      original: blocks.some((text) => text.includes(USER_ORIGINAL)),
      prefix: blocks.filter((text) => text.startsWith(HISTORY_BLOCK_PREFIX)).length,
    };
  });
  assert.ok(foldRangesOf(rows).length >= 2, `本格必须真的折过（否则「替换」没对象），实测 ${foldRangesOf(rows).length} 折`);
  // ① 注入确实在场，而且**碰撞真的发生过**：宿主那句以引擎前缀开头 ⇒ 那一发请求里有两块「以引擎前缀开头」。
  const collision = triples.findIndex((entry) => entry.host && entry.prefix >= 2);
  assert.ok(
    collision >= 0,
    `必须能看到「宿主冒充前缀」与引擎那块同时在场（否则本格什么都没测），实测：${JSON.stringify(triples)}`,
  );
  // ② 碰撞之后**第一次真的替换过**的那一发：宿主那块被按前缀摘掉、用户原文逐字保留、块数回到 1。
  const after = triples.slice(collision + 1).find((entry) => entry.prefix >= 1);
  assert.ok(after !== undefined, `碰撞之后必须还有一次替换发生，实测：${JSON.stringify(triples)}`);
  assert.equal(after.host, false, `宿主那句冒充前缀的文本必须被摘掉（前缀是身份，不是来源证明）：${JSON.stringify(after)}`);
  assert.equal(after.original, true, `以「第 1–2 轮」开头的用户原文不能被误删（不许按形状猜哪些块是摘要）：${JSON.stringify(after)}`);
  assert.equal(after.prefix, 1, `摘完之后必须恰好一块，实测：${JSON.stringify(after)}`);
  // ③ 收尾状态：仍然恰好一块。
  assert.equal(countPrefixBlocks(lastMainRequest(provider)), 1, "最终上下文里必须只剩引擎那一块");
});

// ─── 格 5：降级复核预算 —— 连 CANNOT_FIT_NOTE 都装不下 ⇒ 不插 + 记账 ─────────────
test("#1012-5 预算压到连 CANNOT_FIT_NOTE 都装不下 ⇒ 不插块，且有 degrade_still_over_budget 记账", async () => {
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 40,
    rounds: 6,
    keepRounds: 1,
  });
  assert.ok(foldRangesOf(rows).length >= 1, `必须真的折过，实测 ${foldRangesOf(rows).length} 次`);
  const records = observerErrors.filter((entry) => (
    entry.context?.channel === "history_render"
    && entry.context?.reason === "degrade_still_over_budget"
  ));
  assert.ok(
    records.length >= 1,
    `降级后复核仍超预算 ⇒ 必须有一条 history_render / degrade_still_over_budget 记账，实测：${JSON.stringify(observerErrors)}`,
  );
  assert.equal(
    countPrefixBlocks(lastMainRequest(provider)),
    0,
    `宁可没有历史块也不把正文挤给安全层 ⇒ 不许插块（也不许留旧块），实测：${JSON.stringify(textBlocksOfRequest(lastMainRequest(provider)))}`,
  );
  assert.ok(
    !textBlocksOfRequest(lastMainRequest(provider)).some((text) => text.includes(CANNOT_FIT_NOTE)),
    "不插 ⇒ 连降级那一行也不留在上下文里",
  );
});

// ─── 格 6：pin 指向真正插入的块 ───────────────────────────────────────────────
test("#1012-6 pin 一致：账本里的 fedSummaryText 逐字 === 这次插入的那块", async () => {
  const { provider, rows } = await runFold({ budgetTokens: 2600, rounds: 12, keepRounds: 1 });
  const block = singlePrefixBlock(lastMainRequest(provider));
  assert.ok(typeof block === "string", `必须恰好一块前缀块，实测 ${countPrefixBlocks(lastMainRequest(provider))}`);
  const facts = rows
    .map((row) => row?.foldedSummary)
    .filter((fact) => fact && typeof fact.fedSummaryText === "string");
  assert.ok(facts.length >= 1, `必须至少一条带 fedSummaryText 的折叠事实，实测：${JSON.stringify(rows.map((r) => r.foldedSummary))}`);
  assert.equal(
    facts[facts.length - 1].fedSummaryText,
    block,
    "fedSummaryText 必须与真正插入的那块（含前缀）逐字相等，否则 pin 断链",
  );
});

// ─── 格 7：无窗口元数据 ⇒ 退回今天的行为 ──────────────────────────────────────
test("#1012-7 无窗口元数据 ⇒ 不接管：无前缀块，退回今天的机械整块摘要", async () => {
  const { provider, rows } = await runFold({
    budgetTokens: 2600,
    rounds: 12,
    keepRounds: 1,
    metadata: null,
  });
  assert.ok(foldRangesOf(rows).length >= 1, `无元数据也必须照旧折叠，实测 ${foldRangesOf(rows).length} 次`);
  const last = lastMainRequest(provider);
  assert.equal(countPrefixBlocks(last), 0, `无前缀块，实测 ${countPrefixBlocks(last)} 块`);
  assert.ok(
    countMarkerBlocks(last) >= 1,
    `必须仍是今天那份机械整块摘要（带 marker），实测块：${JSON.stringify(textBlocksOfRequest(last))}`,
  );
});

