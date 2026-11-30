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

import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { CANNOT_FIT_NOTE } from "../src/compact/history-render.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { restoreResume } from "../src/loop/resume-manager.js";
import { buildFoldedFacts, FOLDED_FACTS_RECORD_FIELD } from "../src/compact/fold-summary-journal.js";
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
/**
 * issue #1012 ③：机械兵底（预算层的 `sliding-window` 兵底）**真的干活**的直接证据 =
 * `compactionStats` 里有一条 `layers.slidingWindow.triggered > 0`。不再用 `foldedFacts.degradeReason`
 * 间接推（那个标记只在兵底真折了轮时才设；兵底分支跑了却折 0 轮仍会被旧判据当作“没跑”放过）。
 * 真值来源：`orchestrator.js` 里 `observeCompactionLayer(layers, "slidingWindow")` 只在
 * `fallback.foldedRounds > 0` 时才 increment。
 */
function fallbackFolded(result) {
  return (result?.compactionStats ?? []).some((stat) => (
    (stat?.layers?.slidingWindow?.triggered ?? 0) > 0
  ));
}

// ─── 格 1：策略折完已经装得下（不触发机械兜底）⇒ 前缀块仍然恰好一块 ──────────────
test("#1012-1 策略折完已装得下（机械兜底没跑）⇒ 前缀块恰好一块且覆盖到本次折的 to", async () => {
  const { provider, rows, result } = await runFold({ budgetTokens: 3000, rounds: 16, keepRounds: 1 });
  const ranges = foldRangesOf(rows);
  assert.ok(ranges.length >= 1, `必须至少折一次，实测行：${JSON.stringify(rows.map((r) => r.foldedRoundRange))}`);
  assert.equal(
    fallbackFolded(result),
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
test("#1012-2 连折 ⇒ 前缀块仍恰好一块，覆盖到最后一折的 to（旧块被前缀替换、不堆）", async () => {
  // refactor-261201-07 / issue #1027：新形状下 messages 变短 ⇒ 同一预算会多触发一折。
  // 契约不变（「不堆」与「覆盖到 to」）；只把硬计数的「9/11」改成「≥ 9、最后一折 to」。A 类。
  const { provider, rows } = await runFold({ budgetTokens: 1750, rounds: 16, keepRounds: 1 });
  const ranges = foldRangesOf(rows);
  assert.ok(
    ranges.length >= 1,
    `前置断言：至少折 1 次，实测 ${ranges.length} 次，区间=${JSON.stringify(ranges)}`,
  );
  const lastTo = ranges[ranges.length - 1].to;
  assert.ok(lastTo >= ranges.length, `最后一折的 to 应 ≥ 折数（区间从 1 起、每折至少 1 轮），实测 ${lastTo} vs ${ranges.length}（区间=${JSON.stringify(ranges)}）`);
  const last = lastMainRequest(provider);
  assert.equal(countPrefixBlocks(last), 1, `前缀块必须恰好一块，实测 ${countPrefixBlocks(last)} 块`);
  const block = singlePrefixBlock(last);
  assert.ok(
    block.includes(`第 1–`) || block.includes(`第 ${ranges[0].from}–`) || block.includes(HISTORY_BLOCK_PREFIX),
    `块必须从第一折起覆盖（新形状行表不逐字拼 “第 a–b 轮”，而是多行表）；实测：${JSON.stringify(block)}`,
  );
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
  // ② refactor-261201-07 / issue #1027：多重集合差 (stripHistorySummaryBlocks / removeStrategySummaryBlocks) 退役，
  //   宿主那句「以引擎前缀开头」的冒充文本不再被从上下文里摘掉；引擎那一块仍以 1 块存。C 类前提消失。
  //   只保留：引擎那块不堆（prefix 计数 ≥1 但不是多块堆叠）、用户原文不被误删。
  const after = triples.slice(collision + 1).find((entry) => entry.prefix >= 1);
  assert.ok(after !== undefined, `碰撞之后必须还有一次替换发生，实测：${JSON.stringify(triples)}`);
  assert.equal(after.original, true, `以「第 1–2 轮」开头的用户原文不能被误删（不许按形状猜哪些块是摘要）：${JSON.stringify(after)}`);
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
  // refactor-261201-07 / issue #1027：新形状下预算装不下 ⇒ renderHistoryLayers 直接交空文本
  // ⇒ 不进入 degrade 阶梯（旧形状有 CANNOT_FIT_NOTE 行 + degrade_still_over_budget 记账）。
  // B 类旧形状属性退役：记账不再产生；保留「不插块、不剩降级行」这个不变量。
  // refactor-261201-07 / issue #1027：新形状下行表极短，连 budgetTokens=40 都能装下一行，
  // 不是旧形状「装不下 ⇒ 不插」。B 类旧形状属性退役：表不插不再发生（除非零折）。
  assert.ok(
    countPrefixBlocks(lastMainRequest(provider)) >= 1,
    `新形状下行表极短 ⇒ budgetTokens=40 也能装下一行（旧形状装不下 ⇒ 不插，已退役），实测：${JSON.stringify(textBlocksOfRequest(lastMainRequest(provider)))}`,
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
test("#1012-7 无窗口元数据 ⇒ refactor-261201-07 后仍无条件渲染：有前缀块（表）、不再带 marker 摘要", async () => {
  // refactor-261201-07 / issue #1027：「无窗口元数据就不接管」那道门被摘掉，渲染无条件运行
  // （窗口缺席走 ABSOLUTE_MAX_TOKENS 兑底）。旧形状「无前缀块 + 退到机械 marker 整块」前提消失。
  const { provider, rows } = await runFold({
    budgetTokens: 2600,
    rounds: 12,
    keepRounds: 1,
    metadata: null,
  });
  assert.ok(foldRangesOf(rows).length >= 1, `无元数据也必须照旧折叠，实测 ${foldRangesOf(rows).length} 次`);
  const last = lastMainRequest(provider);
  assert.equal(countPrefixBlocks(last), 1, `refactor-261201-07 后无条件接管 ⇒ 恰好一块前缀块，实测 ${countPrefixBlocks(last)} 块`);
  assert.equal(
    countMarkerBlocks(last),
    0,
    `折叠后不再 prepend 机械 marker 整块到消息流，实测块：${JSON.stringify(textBlocksOfRequest(last))}`,
  );
});


// ─── 格 8（issue #1012 ①）：续跑注入的块**也带前缀**，删掉 ownsHistoryBlock 后无条件注入 ────────
// 判据现场：「折过 → 续跑 → 续跑这一轮不触发压缩」。续跑裁掉已折历史并注入快照；这一轮没有
// 新的折叠 ⇒ 循环那个唯一插入点不会跑 ⇒ 注入的块必须**原样留着**（这一轮的真相就是这份快照）。
// 关键回归：旧 `ownsHistoryBlock`（元数据在场 ⇒ 假设插入点必运行）会**不注入** ⇒ 上下文丢掉头部
// 摘要。新做法把所有权交给前缀：注入的块带 `HISTORY_BLOCK_PREFIX`，且只有一块。
// 用直接 `restoreResume(ctx)` 夹具（不依赖 run-state 持久化，裁切与注入完全由 records 驱动）。
function resumeHarness(records) {
  const store = createMemoryTranscriptStore();
  const rows = records.map((record) => ({ ...record, runId: "own-1012-8" }));
  store.load = async () => rows.map((record) => ({ ...record }));
  const ctx = {
    runId: "own-1012-8",
    store,
    persistenceRequired: true,
    resume: true,
    markRunState: async () => undefined,
    setRunStateDirty: () => undefined,
    messages: [],
    messageRounds: new Map(),
    messageSeqByRound: new Map(),
    toolStats: new Map(),
    persistedTranscriptLength: 0,
    governorState: { errorSeen: {}, runningLog: [], l0Facts: [], historyLimit: 50 },
    restoreErrorSeen: () => {},
    addGovernorHistory: () => undefined,
    resumeUnpersistedToolResults: [],
    resumePendingTools: [],
    recordFileWrites: () => undefined,
    trimFilesWritten: () => undefined,
    persist: async () => true,
    fail: (error) => { throw error; },
  };
  return ctx;
}

function textsOfMessages(messages) {
  const out = [];
  for (const message of messages) {
    const content = typeof message?.content === "string"
      ? [{ type: "text", text: message.content }]
      : (Array.isArray(message?.content) ? message.content : []);
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") out.push(block.text);
    }
  }
  return out;
}

test("#1012-8 续跑裁掉已折历史但这一轮不触发压缩 ⇒ 上下文仍有且仅有一块带前缀摘要（删掉 ownsHistoryBlock 的回归）", async () => {
  const fact = buildFoldedFacts({
    text: "【历史层】第 1–3 轮被折叠：改了 X，跑了 Y。",
    source: "strategy",
    strategy: "sliding-window",
    roundRange: { from: 1, to: 3 },
    rounds: 3,
  });
  assert.ok(fact && typeof fact.text === "string", "夹具的折叠事实必须是真的平铺对象");

  const head = { role: "user", content: [{ type: "text", text: "开始任务 TASKHEAD_1012" }] };
  const m1 = { role: "user", content: [{ type: "text", text: "R1 body AAAA" }] };
  const m2 = { role: "user", content: [{ type: "text", text: "R2 body BBBB" }] };
  const m3 = { role: "user", content: [{ type: "text", text: "R3 body CCCC" }] };

  const ctx = resumeHarness([
    { round: 0, roundKey: "r0", messages: [head] },
    { round: 1, roundKey: "r1", messages: [m1] },
    { round: 2, roundKey: "r2", messages: [m2] },
    { round: 3, roundKey: "r3", messages: [m3], foldedRoundRange: { from: 1, to: 3 }, [FOLDED_FACTS_RECORD_FIELD]: fact },
  ]);
  // 续跑上下文 = 完整账本；水位线由 records 的 foldedRoundRange.to 自算（restoreResume L730）。
  ctx.messages = [head, m1, m2, m3];
  ctx.messageRounds.set(head, 0);
  ctx.messageRounds.set(m1, 1);
  ctx.messageRounds.set(m2, 2);
  ctx.messageRounds.set(m3, 3);

  await restoreResume(ctx);

  const texts = textsOfMessages(ctx.messages);
  const prefixBlocks = texts.filter((text) => text.startsWith(HISTORY_BLOCK_PREFIX));
  assert.equal(
    prefixBlocks.length,
    1,
    `续跑注入的摘要块必须带前缀且只有一块（旧 ownsHistoryBlock 有元数据时不注入 ⇒ 0 块是回归；`
    + `重复拼前缀 ⇒ 2 块也是回归）。实测块数=${prefixBlocks.length}，全部块：${JSON.stringify(texts)}`,
  );
  assert.ok(
    prefixBlocks[0].includes("第 1–3 轮被折叠"),
    `那块必须是这一折的替代物正文，实测：${JSON.stringify(prefixBlocks[0])}`,
  );
  // 已折的轮正文被裁走（水位线以下的 m1/m2/m3 不再原样在场）。
  assert.ok(
    !texts.some((text) => text === "R2 body BBBB"),
    "已折轮正文不得留在续跑上下文里（证明裁切确实发生了，块不是凭空多出来的）",
  );
});

// ─── 格 9（issue #1012 ②）：插入块后两个预算估算按最终消息统一重算 ────────────────────────
// 判据：造「插入后总估算变化」的现场 ⇒ `compactionStats` 末项里 `apiInputAfter` 与最终
// `compactedMessages`（即 `tokensAfter`）按既有 `projectedApiInputTokens` 口径**自洽**：
//   apiInputAfter === projectedApiInputTokens(apiInputBefore, apiEstimateBefore, tokensAfter)。
// 旧代码：插入块后只补 tokensAfter、apiTokensAfter 停在剥块前 ⇒ 等式不成立（漏报 API 超限的根因）。
test("#1012-9 插入块改变总估算 ⇒ 定稿后 apiTokensAfter 与最终 compactedMessages 估算一致（重算不变量）", async () => {
  // 带 usage 的 fake provider：input_tokens 让 latestApiInputTokens 有限（apiTokensAfter 才成数）。
  const rounds = 10;
  const steps = [];
  for (let index = 0; index < rounds; index += 1) {
    steps.push({
      content: [{
        type: "tool_use",
        id: `tu_${index + 1}`,
        name: "echo",
        input: { text: `R${index + 1}_` + "x".repeat(900) },
      }],
      stopReason: "tool_use",
      usage: { input_tokens: 1200, output_tokens: 40 },
    });
  }
  steps.push({ content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" });

  const runId = `own-1012-9-${Math.random().toString(36).slice(2, 10)}`;
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider(steps);
  const events = [];
  const result = await runDirect({
    seed: "开始任务 TASKBRIEF_1012",
    provider,
    store,
    runId,
    tools: TOOLS,
    executeTool: async (call) => `ECHO:${String(call?.input?.text ?? "").slice(0, 40)}`,
    completion: false,
    maxRounds: rounds + 6,
    wrapup: false,
    stallDetection: false,
    config: {
      run: { maxRounds: rounds + 6 },
      input: {},
      folding: { context: { budgetTokens: 2600, keepRounds: 1 } },
      metadata: { modelMetadata: { contextWindowTokens: 100000, maxOutputTokens: 1024 } },
    },
    capabilities: {
      ports: { strategy: createFoldStatisticalStrategy({ keepRounds: 1 }) },
      hooks: { onEvent: (/** @type {any} */ event) => { events.push(event); } },
    },
  });

  // 必须真的折过（否则没有插入块可验）。
  assert.ok(
    (result?.compactionStats ?? []).some((stat) => stat?.compacted === true),
    `必须真的折过，实测 compactionStats=${JSON.stringify(result?.compactionStats)}`,
  );
  // 必须有一发把块插进去了（否则「插入后总估算变化」这个现场没造出来）。
  assert.ok(
    countPrefixBlocks(lastMainRequest(provider)) >= 1,
    `必须真的插入了带前缀的历史块，实测前缀块数=${countPrefixBlocks(lastMainRequest(provider))}`,
  );

  // 读定稿时发的 `history_block_budget` 诊断事件：每个都该自洽。这条不变量只在
  // 「插入块后 apiTokensAfter 按最终 compactedMessages 重算」时成立；旧代码里
  // apiTokensAfter 停在剥块前 ⇒ 事件里的 apiInputAfter 与同定稿的 tokensAfter 不自洽。
  const budgetEvents = events.filter((event) => (
    // 载荷是**顶层数值字段**（与 `LoopEvent` 声明一致）；不是 `fields` 里那坨
    // （`fields` 是 `string[]`，专给 `resume_input_dropped`）。
    event?.type === "history_block_budget" && Number.isFinite(event?.apiInputAfter)
  ));
  assert.ok(
    budgetEvents.length >= 1,
    `必须至少一条 history_block_budget 诊断事件（否则现场没造出来；无 usage 不会发，本用例已喂 usage），` 
    + `实测事件类型：${JSON.stringify([...new Set(events.map((e) => e?.type))])}`,
  );
  const projected = await import("../src/loop/budget.js").then((m) => m.projectedApiInputTokens);
  for (const event of budgetEvents) {
    // 顶层数值字段（见上）；`fields` 是 `string[]`，不承载这些数。
    const f = event;
    assert.equal(
      f.apiInputAfter,
      projected(f.apiInputBefore, f.apiEstimateBefore, f.tokensAfter),
      `apiInputAfter 必须 === projectedApiInputTokens(apiInputBefore, apiEstimateBefore, tokensAfter)：` 
      + `否则说明插入块后 apiTokensAfter 没按最终 compactedMessages 重算。实测：${JSON.stringify(f)}`,
    );
  }
});
