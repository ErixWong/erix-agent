// @ts-check
// issue #1012 的**未验证欠账**补判据（#1020 正文末尾「未验证」第 1、2 条）。
//
// 这一支只补两件事：
//   ① resume **端到端**：跑一次让历史被折 ⇒ 同一个 store 用 `resume:true` 续跑 ⇒ 续跑这一轮不再
//      触发压缩 ⇒ 模型最终请求里仍有**一份带循环前缀**的历史摘要块，且块覆盖第一次折叠的轮次区间。
//      （原格 8 只在 `restoreResume` 的注入边界上断言，没有正向观测「续跑真的把那块送进了模型」。）
//   ② 多重集合差的两个坑（块拆分 / 策略把摘要替换进已有 user 消息 ⇒ 差集为空）的**独立判据**。
//      （原格 3 只覆盖坑①：原地改并返回同一数组。）
//
// 判据要能在「resume 注入不带前缀」的旧行为下**红**：见文件末尾注释里的复现命令。
// 零真实 LLM（fake provider）、内存 store、不写盘、不碰 `~/.erix`。
import assert from "node:assert/strict";
import test from "node:test";

import { createFoldStatisticalStrategy, FOLD_SUMMARY_MARKER } from "../src/compact/fold-statistical.js";
import {
  HISTORY_BLOCK_PREFIX,
  addedTextBlockCounts,
  multisetOfTextBlocks,
  removeStrategySummaryBlocks,
} from "../src/compact/history-block.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const TOOLS = [{
  name: "echo",
  description: "回显输入",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
}];

const WINDOW_METADATA = { contextWindowTokens: 100000, maxOutputTokens: 1024 };

/** 一串 fake 响应：每轮一个 tool_use（正文够大 ⇒ 预算一压就折），最后一轮收尾。 */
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

/** 最后一条**主对话**请求（带对话形状，不是轮判定那发）。 */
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

function countPrefixBlocks(request) {
  return textBlocksOfRequest(request).filter((text) => text.startsWith(HISTORY_BLOCK_PREFIX)).length;
}

function singlePrefixBlock(request) {
  const hits = textBlocksOfRequest(request).filter((text) => text.startsWith(HISTORY_BLOCK_PREFIX));
  return hits.length === 1 ? hits[0] : undefined;
}

/** 账本里所有折叠区间（按落盘序）。 */
function foldRangesOf(rows) {
  return rows
    .map((row) => row?.foldedRoundRange)
    .filter((range) => Number.isSafeInteger(range?.to) && Number.isSafeInteger(range?.from));
}

/**
 * 跑一次会折叠的 run，落盘到给定 store/runId，返回观测面（不返回 provider，调用方自备）。
 */
async function runFoldIntoStore({ store, runId, provider, budgetTokens, rounds, keepRounds, maxRounds, resume }) {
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
    maxRounds,
    wrapup: false,
    stallDetection: false,
    config: {
      run: { maxRounds, ...(resume ? { resume: true, runId } : {}) },
      input: {},
      folding: { context: { budgetTokens, keepRounds } },
      metadata: { modelMetadata: WINDOW_METADATA },
    },
    capabilities: {
      ports: { strategy: createFoldStatisticalStrategy({ keepRounds }) },
      hooks: {
        onObserverError: (/** @type {any} */ error, /** @type {any} */ context) => {
          observerErrors.push({ message: String(error?.message ?? ""), context });
        },
      },
    },
  });
  return { result, observerErrors };
}

// ─── ① resume 端到端（#1020 未验证第 1 条）──────────────────────────────────────────
test("#1012 ①resume 端到端：折过 → 同 store 续跑（这一轮不再压缩）⇒ 最终请求仍有且仅有一块带前缀历史块，覆盖首折区间", async () => {
  const runId = `own-1012-resume-${Math.random().toString(36).slice(2, 10)}`;
  const store = createMemoryTranscriptStore();

  // 第一趟：预算紧 ⇒ 真折叠（策略自插摘要块）。
  const provider1 = createFakeProvider(toolScript(16));
  const { result: result1 } = await runFoldIntoStore({
    store, runId, provider: provider1,
    budgetTokens: 2600, rounds: 16, keepRounds: 1, maxRounds: 22, resume: false,
  });

  const rows1 = await store.load(runId);
  const ranges1 = foldRangesOf(rows1);
  assert.ok(
    ranges1.length >= 1,
    `第一趟必须真的折过（foldRanges.length>=1），实测区间=${JSON.stringify(ranges1)}`,
  );
  // 第一趟账本长度：续跑这一轮若不折，续跑结果的 compactionStats 长度必须与它**逐字相等**
  // （续跑从 run-state 恢复的是同一份累计账本；新增折叠才会变长）。
  const statLen1 = (result1?.compactionStats ?? []).length;
  const firstRange = ranges1[0];

  // 第二趟：同一个 store + 同一个 runId + resume:true；预算给到极宽 ⇒ 这一轮**不再触发压缩**
  // ⇒ 循环那个唯一插入点不会跑 ⇒ 续跑注入的那一块必须原样在场。
  const provider2 = createFakeProvider([
    { content: [{ type: "text", text: "续跑结论 RESUME_DONE_1012" }], stopReason: "end_turn" },
  ]);
  const { result: result2 } = await runFoldIntoStore({
    store, runId, provider: provider2,
    budgetTokens: 90000, rounds: 1, keepRounds: 1, maxRounds: 2, resume: true,
  });

  const last = lastMainRequest(provider2);
  assert.ok(
    last,
    `续跑必须发出过带对话形状的请求，实测请求数=${provider2.requests.length}`,
  );
  // 续跑这一轮不该再折（预算宽）：`compactionStats` 是续跑从 run-state 恢复的**累计**账本，
  // 判「这一轮没折」要拿它跟第一趟的长度比——长度不变 ⇒ 续跑没新增折叠 ⇒ 循环那个唯一插入点
  // **没跑** ⇒ 模型看到的这一块必然是**续跑注入**的那一块，而不是重渲染的新块。
  const statLen2 = (result2?.compactionStats ?? []).length;
  assert.equal(
    statLen2,
    statLen1,
    `续跑这一轮必须不再触发压缩（compactionStats 累计账本长度不变）；否则插入点会重渲染、`
    + `测不到「注入块原样在场」。实测 run1 账本 ${statLen1} 条 → run2 ${statLen2} 条，`,
  );

  // 核心：最终请求里有且**只有**一块以 HISTORY_BLOCK_PREFIX 开头的块。
  // 旧行为（注入不带前缀）⇒ 这一发里 0 块 ⇒ 红；重复拼前缀 ⇒ 2 块 ⇒ 红。
  const count = countPrefixBlocks(last);
  assert.equal(
    count,
    1,
    `续跑最终请求里带前缀的历史块必须恰好一块（旧「注入不带前缀」⇒ 0 块是回归；重复拼 ⇒ 2 块也是回归），`
    + `实测 ${count} 块，全部块=${JSON.stringify(textBlocksOfRequest(last))}`,
  );
  const block = singlePrefixBlock(last);
  assert.ok(block.startsWith(HISTORY_BLOCK_PREFIX), "那块必须以循环前缀开头（身份在场）");
  // 那块的内容覆盖**第一次折叠**的轮次区间（续跑回填的就是第一趟账本里的那一份历史）。
  assert.ok(
    block.includes(`第 ${firstRange.from}–${firstRange.to} 轮`)
      || block.includes(`–${firstRange.to} 轮`),
    `那块必须覆盖第一次折叠的轮次区间（第 ${firstRange.from}–${firstRange.to} 轮），`
    + `实测块=${JSON.stringify(block)}`,
  );
});

// ─── ②-坑②（块拆分）：一个 text 块被拆成两块 ⇒ 两半都判新增、都被摘掉 ──────────────────
// 这是纯函数层判据：不依赖宿主策略接口能否「拆块」——直接把「策略返回里有、基线里没有」的两半
// 喂给差集与摘除，钉死「拆成两半 ⇒ 两半都不是基线里的正文 ⇒ 两半都被判新增并摘掉」这一行为
// （见 history-block.js 注释：这是刻意接受的代价，防止以后有人以为它「应该」保留一半）。
test("#1012 ②坑② 一个 text 块被拆成两块 ⇒ 两半都判成新增并被一起摘掉（整条消息随之消失）", () => {
  const ORIGINAL = "ABCDEFGH";
  const baselineMessages = [
    { role: "user", content: [{ type: "text", text: "任务正文 TASKBODY" }] },
    { role: "user", content: [{ type: "text", text: ORIGINAL }] },
  ];
  // 策略把 ORIGINAL 拆成两半返回（没新增别的块）。
  const strategyReturn = [
    { role: "user", content: [{ type: "text", text: "任务正文 TASKBODY" }] },
    { role: "user", content: [
      { type: "text", text: "ABCD" },
      { type: "text", text: "EFGH" },
    ] },
  ];
  const baseline = multisetOfTextBlocks(baselineMessages);
  const added = addedTextBlockCounts(baseline, strategyReturn);

  // 差集必须把两半都判成新增（ORIGINAL 在基线里、拆后的两半都不在）。
  assert.equal(added.get("ABCD"), 1, `拆出的前半必须被判新增，实测 added=${JSON.stringify([...added])}`);
  assert.equal(added.get("EFGH"), 1, `拆出的后半必须被判新增，实测 added=${JSON.stringify([...added])}`);
  assert.ok(!added.has(ORIGINAL), "原整块已不在返回里，不应出现在差集里");

  const { messages, removed } = removeStrategySummaryBlocks({ messages: strategyReturn, added });

  // 行为钉死：两半都被摘掉 ⇒ 那条消息被摘空 ⇒ 整条消失；removed 里两份都在。
  assert.ok(removed.includes("ABCD") && removed.includes("EFGH"),
    `两半必须都被摘掉（不是保留一半），实测 removed=${JSON.stringify(removed)}`);
  const remainingTexts = [];
  for (const message of messages) {
    for (const block of (Array.isArray(message?.content) ? message.content : [])) {
      if (block?.type === "text") remainingTexts.push(block.text);
    }
  }
  assert.ok(!remainingTexts.includes("ABCD") && !remainingTexts.includes("EFGH"),
    `摘掉后两半都不得留在结果里，实测剩余=${JSON.stringify(remainingTexts)}`);
  // 任务正文（基线里就有、不在差集里）必须原样保留 —— 证明摘的是被拆的那条，没有误伤。
  assert.ok(remainingTexts.includes("任务正文 TASKBODY"),
    `基线里就有的任务正文不得被误摘，实测剩余=${JSON.stringify(remainingTexts)}`);
});

// ─── ②-坑③（策略把摘要替换进已有 user 消息 ⇒ 差集为空）：靠 marker 兜底摘 ─────────────
// 纯函数层判据：造「返回里那条 marker 块的正文与基线逐字相同 ⇒ 多重集合差为空」的现场，
// 断言 FOLD_SUMMARY_MARKER 兜底仍把它摘掉（没有 added 时也不放过），最终结果里 marker 块为 0。
test("#1012 ②坑③ 策略把摘要写进已有 user 消息且差集为空 ⇒ marker 兜底仍摘掉那块（结果里 marker 块为 0）", () => {
  const SUMMARY = `${FOLD_SUMMARY_MARKER}\n第 1–3 轮被折叠：改了 X，跑了 Y。`;
  // 基线与策略返回**逐字相同**（策略只是把摘要塞进已有 user 消息，没有新增任何「基线里没有」的
  // 正文）⇒ 多重集合差为空。
  const messages = [
    { role: "user", content: [
      { type: "text", text: SUMMARY },
      { type: "text", text: "任务正文 TASKBODY" },
    ] },
  ];
  const baseline = multisetOfTextBlocks(messages);
  const added = addedTextBlockCounts(baseline, messages);
  // 前置：差集为空（这就是「单靠差集会漏」那一格）。
  assert.equal(added.size, 0, `本现场的前提是差集为空，实测 added=${JSON.stringify([...added])}`);
  const markerBlocksBefore = messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => typeof b?.text === "string" && b.text.startsWith(FOLD_SUMMARY_MARKER)).length;
  assert.equal(markerBlocksBefore, 1, "前置：返回里确有一块以 marker 开头");

  // 关键：即便 added 为空，marker 兜底也必须把它摘掉。
  const { messages: out, removed } = removeStrategySummaryBlocks({ messages, added });
  assert.ok(removed.includes(SUMMARY),
    `marker 兜底必须摘掉那块（差集为空也漏不掉），实测 removed=${JSON.stringify(removed)}`);
  const outTexts = out.flatMap((m) => (Array.isArray(m?.content) ? m.content : []))
    .filter((b) => b?.type === "text" && typeof b?.text === "string")
    .map((b) => b.text);
  const markerBlocksAfter = outTexts.filter((t) => t.startsWith(FOLD_SUMMARY_MARKER)).length;
  assert.equal(markerBlocksAfter, 0, `摘掉后 marker 块必须为 0，实测剩余=${JSON.stringify(outTexts)}`);
  assert.ok(outTexts.includes("任务正文 TASKBODY"),
    `同一条 user 消息里的任务正文必须保留，实测剩余=${JSON.stringify(outTexts)}`);
});
