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

// ─── ②-坑②（块拆分）：一个 text 块被拆成两块 ⇒ 两半都判新增、都被摘掉 ──────────────────
// 这是纯函数层判据：不依赖宿主策略接口能否「拆块」——直接把「策略返回里有、基线里没有」的两半
// 喂给差集与摘除，钉死「拆成两半 ⇒ 两半都不是基线里的正文 ⇒ 两半都被判新增并摘掉」这一行为。
// ⚠ **这是已知有损行为，不是「设计如此」的辩护**：拆块 ⇒ 两半都被当新增一起摘掉 ⇒ 拆之前的整块
// ORIGINAL（它在基线里、是策略本想保留的内容）**不会**进最终上下文——两半都没了，不是保留一半；
// 那条被摘空的消息还会整条被删。把代价写明，是为了防以后有人误以为它「应该」保留一半。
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

  // 行为钉死：两半都被摘掉 ⇒ 那条消息被摘空 ⇒ 整条消息随之被删；removed 里两份都在。
  assert.ok(removed.includes("ABCD") && removed.includes("EFGH"),
    `两半必须都被摘掉（不是保留一半），实测 removed=${JSON.stringify(removed)}`);
  // 拆空 ⇒ 那条消息的 content 全空 ⇒ 整条从结果里消失（不留下 content:[] 的空壳）。
  // 基线有 2 条（任务正文那条 + ORIGINAL 那条），ORIGINAL 那条被摘空被删 ⇒ 结果只剩 1 条。
  assert.equal(
    messages.length,
    1,
    `被拆的那条消息摘空后必须整条被删（不是留一条 content 为空的空壳），实测消息数=${messages.length}、`
    + `内容=${JSON.stringify(messages.map((m) => m?.content))}`,
  );
  const remainingTexts = [];
  for (const message of messages) {
    for (const block of (Array.isArray(message?.content) ? message.content : [])) {
      if (block?.type === "text") remainingTexts.push(block.text);
    }
  }
  assert.ok(!remainingTexts.includes("ABCD") && !remainingTexts.includes("EFGH"),
    `摘掉后两半都不得留在结果里，实测剩余=${JSON.stringify(remainingTexts)}`);
  // 有损代价当场钉住：被拆块 ORIGINAL 本想保留的正文，两半都被摘 ⇒ 它既不在左也不在右，彻底不进上下文。
  assert.ok(!remainingTexts.includes(ORIGINAL),
    `被拆块的原文（两半合起来就是它）不会以整块形式回到上下文，实测剩余=${JSON.stringify(remainingTexts)}`);
  // 任务正文（基线里就有、不在差集里）必须原样保留 —— 证明摘的是被拆的那条，没有误伤。
  assert.ok(remainingTexts.includes("任务正文 TASKBODY"),
    `基线里就有的任务正文不得被误摘，实测剩余=${JSON.stringify(remainingTexts)}`);
});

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
test("#1012 ②坑③ 策略把摘要拼进已有 user 消息且差集为空 ⇒ marker 兜底仍摘掉（摘后零残留）⇒ 循环补完最终前缀块恰好一块", () => {
  // 摘要拼进已有 user 消息的 text（不新增块）：单块 = marker 摘要 + 原任务正文。
  const SPLICED = `${FOLD_SUMMARY_MARKER}\n第 1–3 轮被折叠：改了 X，跑了 Y。\n任务正文 TASKBODY`;
  // 基线 = 这一折**之前**的运行期上下文（摘要已被上一折拼进那条 user 消息）；返回 = 本折只拆了别的
  // 轮、没动这条 ⇒ SPLICED 逐字不变（不同对象、同文本）。⇒ 差集为空。
  const baselineMessages = [
    { role: "user", content: [{ type: "text", text: SPLICED }] },
    { role: "user", content: [{ type: "text", text: "已被本折拆走的工具轮正文 TOOL_ROUND" }] },
  ];
  const returnedMessages = [
    { role: "user", content: [{ type: "text", text: SPLICED }] },
  ];
  const baseline = multisetOfTextBlocks(baselineMessages);
  const added = addedTextBlockCounts(baseline, returnedMessages);
  // 前置：差集为空（这才是「单靠差集会漏」那一格；返回里每个块都在基线里）。
  assert.equal(added.size, 0, `本现场的前提是差集为空，实测 added=${JSON.stringify([...added])}`);
  const markerBlocksBefore = returnedMessages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => typeof b?.text === "string" && b.text.startsWith(FOLD_SUMMARY_MARKER)).length;
  assert.equal(markerBlocksBefore, 1, "前置：返回里确有一块以 marker 开头（拼进了已有 user 消息）");

  // 关键：即便 added 为空，marker 兜底也必须把它摘掉。
  const { messages: out } = removeStrategySummaryBlocks({ messages: returnedMessages, added });
  const outTexts = out.flatMap((m) => (Array.isArray(m?.content) ? m.content : []))
    .filter((b) => b?.type === "text" && typeof b?.text === "string")
    .map((b) => b.text);
  assert.equal(outTexts.filter((t) => t.startsWith(FOLD_SUMMARY_MARKER)).length, 0,
    `marker 兜底必须把那块摘掉（差集为空也漏不掉），实测剩余=${JSON.stringify(outTexts)}`);
  // 摘后零残留：没有任何块以循环前缀或 marker 开头 ⇒ 策略本次贡献彻底清零，不会与循环那块叠成两块。
  assert.equal(outTexts.filter((t) => t.startsWith(HISTORY_BLOCK_PREFIX)).length, 0,
    `摘后不得留任何以循环前缀开头的块，实测剩余=${JSON.stringify(outTexts)}`);

  // 组合到「最终」：循环在唯一插入点按账本重渲染那一块（带 HISTORY_BLOCK_PREFIX）插进来。
  // 诱饵：一条正文里**提到**前缀字样但不以它开头的用户消息（按身份 = startsWith，不能被误计）。
  const loopBlockText = `${HISTORY_BLOCK_PREFIX}\n第 1–3 轮 · 分层重渲染块`;
  const hostDecoy = `用户说明里提到“${HISTORY_BLOCK_PREFIX}”字样但不是引擎开头 HOST_DECOY_1012`;
  const finalTexts = [...outTexts, loopBlockText, hostDecoy];
  assert.equal(finalTexts.filter((t) => t.startsWith(HISTORY_BLOCK_PREFIX)).length, 1,
    `差集为空时，循环补完后最终前缀块必须恰好一块（按身份 startsWith），实测=${JSON.stringify(finalTexts)}`);
  // 反证该断言非恒真：如果按“包含前缀字样”粗筛会得到 2 块（诱饵），身份口径才把它排除。
  assert.equal(finalTexts.filter((t) => t.includes(HISTORY_BLOCK_PREFIX)).length, 2,
    `诱饵含前缀字样（证明 startsWith 计数 1 不是恒真），实测=${JSON.stringify(finalTexts)}`);
});
