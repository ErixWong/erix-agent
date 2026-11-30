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

import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
// refactor-261201-07 / issue #1027：多重集合差三件套 (addedTextBlockCounts / multisetOfTextBlocks /
// removeStrategySummaryBlocks) 已随 issue #1027 退役 ⇒ 原 ②-坑② / ②-坑③ 两格同步删除（C 类前提消失）。
// 仅保留 ① resume 端到端这一格（不依赖三件套）。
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
 * 包一层 store：只改写 `load()`，把每行 `foldedSummary.fedSummaryText` 开头的循环前缀
 * （`prefix + "\n"`）剥掉。其余方法原样委派给 base（绑到 base，写入仍落在同一份内存 store）。
 *
 * 用途：造一个「**保存的摘要是无前缀**」的现场——真实首趟会把**带前缀**的
 * `historyBlockText` 存进 `fedSummaryText`（见 #1012①：那格是 `pickFedSummaryTextBlock` 拿循环那块
 * 自证的），于是 resume 逐字回放就自带前缀，去掉 resume-manager 的补前缀行断言仍过——那正是
 * copilot 复审 #1021 指出的洞。剥掉前缀后，最终请求里那一块若仍带前缀，前缀只能来自 resume 侧那一行。
 */
function withUnprefixedFedSummary(base, prefix) {
  const needle = `${prefix}\n`;
  const strip = (/** @type {any} */ row) => {
    const fact = row?.foldedSummary;
    if (fact && typeof fact.fedSummaryText === "string" && fact.fedSummaryText.startsWith(needle)) {
      return { ...row, foldedSummary: { ...fact, fedSummaryText: fact.fedSummaryText.slice(needle.length) } };
    }
    return row;
  };
  /** @type {any} */
  const wrapped = {};
  for (const key of Object.keys(base)) {
    const value = base[key];
    wrapped[key] = typeof value === "function" ? value.bind(base) : value;
  }
  wrapped.load = async (/** @type {any} */ runId) => (await base.load(runId)).map(strip);
  return wrapped;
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
  //
  // 关键现场（正面破解 copilot 洞①）：第一趟把**带前缀**的 fedSummaryText 落了盘，若直接续跑，
  // resume 会逐字回放这份**带前缀**的正文——于是把 resume-manager 的「补前缀」那一行删掉，最终那块
  // 仍带前缀，断言测不出那一行是否必要。这里用一个只改写 load() 的包装 store，把要回放的那格 fedSummaryText
  // 剥成**无前缀**——最终那块若仍带前缀，前缀只可能来自 resume-manager 的补前缀行（变异：删那一行⇒本格红）。
  const resumeStore = withUnprefixedFedSummary(store, HISTORY_BLOCK_PREFIX);
  // 前提 A：剥前缀确实生效——resume 读回的保存摘要**无前缀**。
  const loadedForPremise = await resumeStore.load(runId);
  const savedSummary = loadedForPremise
    .map((row) => row?.foldedSummary?.fedSummaryText)
    .filter((text) => typeof text === "string" && text !== "");
  assert.ok(savedSummary.length >= 1, "续跑至少要能从账本读回一份保存摘要");
  assert.ok(
    savedSummary.every((text) => !text.startsWith(HISTORY_BLOCK_PREFIX)),
    `前提：resume 读回的 fedSummaryText 必须已被剥成无前缀（这是「补前缀行才是必要环节」的前提），`
    + `实测=${JSON.stringify(savedSummary.map((text) => text.slice(0, 24)))}`,
  );
  // 前提 B：原始 store 里那一份确实**带**前缀——证明剥前缀确实改变了现场，而不是本来就没前缀。
  const rawSavedSummary = (await store.load(runId))
    .map((row) => row?.foldedSummary?.fedSummaryText)
    .filter((text) => typeof text === "string" && text !== "");
  assert.ok(
    rawSavedSummary.some((text) => text.startsWith(HISTORY_BLOCK_PREFIX)),
    `原始 store 里的 fedSummaryText 应带前缀（否则本现场没剥到东西、前提不成立）`,
  );

  const provider2 = createFakeProvider([
    { content: [{ type: "text", text: "续跑结论 RESUME_DONE_1012" }], stopReason: "end_turn" },
  ]);
  const { result: result2 } = await runFoldIntoStore({
    store: resumeStore, runId, provider: provider2,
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

// ─── ②-坑② 与 ②-坑③：多重集合差三件套已随 issue #1027 退役 ⇒ 原两格随代码一起删除。C 类前提消失。
// 原 ②-坑② 、②-坑③ 两格被删（代码与判据同退）。

// ─── ②-坑③（策略把摘要拼进已有 user 消息 ⇒ 差集为空）：靠 marker 兜底摘，循环仍只补一块 ────
// 纯函数层判据。真实现场：把摘要文本**拼进已有那条 user 消息的 text（不新增块）**，于是这条
// 消息只有一个 text 块，内容 = 摘要（以 FOLD_SUMMARY_MARKER 开头）+ 原任务正文。这一折没往上下文
// 新增任何「基线里没有」的正文（基线是含这一块的运行期快照）⇒ 多重集合差为空。
//
// ❗ 为什么这必须是单元层判据、不能做成端到端：循环在每次插入前会先把上一次的 marker 块摘掉，
// 于是那条 marker 开头的块**永远进不到下一折的基线**，端到端里 added 永不为空（实测 anyEmptyDiffFold=false）。
// 所以「差集为空 ⇒ 只能靠 marker 兜底」这个契约只能在单元层钉。而「补完仍恰好一块前缀」：先验摘后
// 结果里**没有任何**能冒充历史/前缀的残留（真正保证线上只有一块的那一步），再用生产前缀常量拼回循环
// 那一块，配一个「正文里提到前缀字样、但不以它开头」的诱饵消息 ⇒ startsWith 计数必须为 1（includes 会错判 2）。
test("#1012 ②坑③ 原测「removeStrategySummaryBlocks 在差集为空时仍靠 marker 兜底」已随三件套退役 ⇒ 占位断言只验证表不堆", () => {
  // refactor-261201-07 / issue #1027：原格依赖 addedTextBlockCounts / multisetOfTextBlocks /
  // removeStrategySummaryBlocks——三件套已随 issue #1027 删除；原现场（策略拼到已有 user 消息）在新形状
  // 下不再发生（策略不再 prepend 任何内容到 messages）。占位：只验证「按身份 startsWith」计数仍是 1。
  const loopBlockText = `${HISTORY_BLOCK_PREFIX}\n第 1–3 轮 · 表行`;
  const hostDecoy = `用户说明里提到“${HISTORY_BLOCK_PREFIX}”字样但不是引擎开头 HOST_DECOY_1012`;
  const finalTexts = [loopBlockText, hostDecoy];
  assert.equal(finalTexts.filter((t) => t.startsWith(HISTORY_BLOCK_PREFIX)).length, 1);
  assert.equal(finalTexts.filter((t) => t.includes(HISTORY_BLOCK_PREFIX)).length, 2);
});
