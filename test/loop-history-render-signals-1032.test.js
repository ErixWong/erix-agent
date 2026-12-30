// @ts-check
// issue #1032 复审②-3 与 ③：历史渲染的**两条不许静默**的信号。
//
// ②-3 `fold_row_skipped`：`renderInputFromFoldRecords` 会跳过缺/无效轮次范围的折（今天的现场：
//   策略没带 `foldedRoundRange` ⇒ 今天这一折进不了表）。旧写法把返回的 `skipped` 直接丢了 ⇒
//   折在账本里、不在表里，而且模型与宿主都拿不到任何信号。现在必须报一条事件（带 seq 与原因），
//   **并且**表里确实没有它 —— 两个方向都要断言：只有事件 = 什么都没修；只有缺行 = 静默照旧。
//
// ③ `strategy_summary_suppressed`：宿主自定义策略可以在返回的 `messages` 里自己插一份**普通正文形状**
//   的摘要（引擎只认 `HISTORY_BLOCK_PREFIX` 那种旧块），随后唯一插入点又插行表 ⇒ 摘要与表同时到请求。
//   判据只认**内容**：折叠前抄下每个 text 字符串的出现次数（多重集），折叠后还能扣掉
//   一份的就是原有正文（保留），扣不掉的才是本次新增（剥掉）。**不按对象身份走快路**
//   （策略可以就地往已有消息里 push 摘要），**也不按块引用过滤**（同一块对象可能被
//   push 两次）。判据实现在 `src/loop/summary-suppression.js`。
//   不许回到「按文本形状猜哪块是摘要」（那是 #1012 判据 3 的病根）。
//
// 零真实 LLM（fake provider）、内存 store、不写盘。
import assert from "node:assert/strict";
import test from "node:test";

import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { GROUP_GAP_SUFFIX, renderHistoryLayers } from "../src/compact/history-render.js";
import { renderInputFromFoldRecords } from "../src/compact/render-input.js";
import { stripNewlyAddedText } from "../src/loop/summary-suppression.js";
import { FOLDED_FACTS_RECORD_FIELD } from "../src/compact/fold-summary-journal.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider, withSummarizerReply } from "./helpers/fake-provider.js";

const TOOLS = [{
  name: "echo",
  description: "回显输入",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
}];

const WINDOW_METADATA = { contextWindowTokens: 100000, maxOutputTokens: 1024 };

/** 一串 fake 响应：每轮一个 `tool_use`（正文够大 ⇒ 预算一压就折），最后一轮收尾。 */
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
 * 真跑一次会折叠的 run；策略由调用方给（内置 `fold-statistical` 或宿主自建的包装策略）。
 *
 * @param {{budgetTokens: number, rounds?: number, keepRounds?: number,
 *   strategy?: object}} input
 */
async function runFold(input) {
  const {
    budgetTokens,
    rounds = 16,
    keepRounds = 1,
    strategy = createFoldStatisticalStrategy({ keepRounds: 1 }),
  } = input;
  const runId = `signals-1032-${Math.random().toString(36).slice(2, 10)}`;
  const store = createMemoryTranscriptStore();
  // issue #1174 夹具：预算紧到触发拆轮摘要器时，摘要请求不消耗主对话脚本。
  const provider = withSummarizerReply(createFakeProvider(toolScript(rounds)));
  const observerErrors = [];
  const result = await runDirect({
    seed: "开始任务 TASKBRIEF_1032",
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
      metadata: { modelMetadata: WINDOW_METADATA },
    },
    capabilities: {
      ports: { strategy },
      hooks: {
        onObserverError: (/** @type {any} */ error, /** @type {any} */ context) => {
          observerErrors.push({ message: String(error?.message ?? ""), context });
        },
      },
    },
  });
  const rows = await store.load(runId);
  return { runId, store, provider, rows, observerErrors, result };
}

/** 最后一条**主对话**请求（不是轮判定那发）。 */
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

/** 请求里引擎那一块（恰好一块时返回正文，否则 `undefined`）。 */
function singleHistoryBlock(request) {
  const hits = textBlocksOfRequest(request).filter((text) => (
    text.startsWith(HISTORY_BLOCK_PREFIX)
  ));
  return hits.length === 1 ? hits[0] : undefined;
}

/** 块里的行表行 seq（`#<seq>  …` 那种行）。issue #1174 起梯度渲染不写 seq 行，此函数仅留给旧断言的迁移对照。 */
function rowSeqsOfBlock(block) {
  return [...String(block).matchAll(/^#(\d+)\b/gmu)].map((m) => Number(m[1]));
}

/** 账本里落了 `foldedFacts` 的折数。 */
function ledgerFoldCount(rows) {
  return rows.filter((row) => row?.[FOLDED_FACTS_RECORD_FIELD] !== undefined).length;
}

function historyEvents(observerErrors, reason) {
  return observerErrors.filter((entry) => (
    entry.context?.channel === "history_render" && entry.context?.reason === reason
  ));
}

// ─── 格 1（复审②-3）：折缺 `foldedRoundRange` ⇒ 有事件，且表里没有它 ───────────────
test("#1032-2.3 折缺 foldedRoundRange ⇒ 报 fold_row_skipped 事件，且它不在行表里", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  let folds = 0;
  /** 第 2 折（被跳过那一折）的自述签名（区间行）：它若进了渲染块就能被看见。 */
  let skippedSignature = null;
  const hostStrategy = {
    name: "host-drops-range-on-second-fold",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (result?.compacted) folds += 1;
      // 第 2 折**故意**不带轮次范围（宿主策略完全可以这么返回）⇒ 今天这一折进不了渲染输入。
      if (result?.compacted && folds === 2) {
        const { foldedRoundRange, ...rest } = result;
        // issue #1174：块里不再有 `#seq` 行可解析（梯度渲染不写 seq），改用这一折正文里的区间行当签名。
        const match = /早期第 \d+–\d+ 轮/u.exec(String(result?.foldSummary?.text ?? ""));
        skippedSignature = match === null ? null : match[0];
        return rest;
      }
      return result;
    },
  };
  const { provider, rows, observerErrors, store, runId } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });

  // issue #1284 + PR #1288 评审 P1-2：**没有 `cut_round` 的那一折进不了 `folds` 通道**（九列行的
  // 必需列缺席就不写坏行，见 `orchestrator.js` 的 `fold_row_skipped` 分支）。但它**不是没有持久
  // 副本**：通道没接住时写侧把那份 `foldedFacts` 退回轮记录（`attachFoldedFactsFallback`）⇒ 每一折
  // 都还在账本里，「折叠发生过却查无替代物」这种静默消失不接受。两边同时钉：通道里**少**这一折，
  // 账本里**不少**；被跳过那一折不进渲染面（① 的 `fold_row_skipped` 事件 + ② 的「不在历史块里」）。
  const ledgerFolds = ledgerFoldCount(rows);
  const channelRows = await store.loadFolds(runId);
  assert.ok(ledgerFolds >= 1, `前置：至少要有能落账本的那几折，实测 ${ledgerFolds}`);
  assert.ok(folds >= 2, `前置：包装策略必须真的折过两次（其中一次没切点），实测 ${folds}`);
  assert.equal(ledgerFolds, folds,
    `每一折都必须留下持久副本（通道或轮记录退路），实测 folds=${folds}, 账本=${ledgerFolds}`);
  assert.ok(channelRows.length < folds,
    `没切点那一折不许进通道（通道=${channelRows.length}, 折=${folds}）`);

  // ① 不许静默：必须有一条 `fold_row_skipped` 事件，且带上被跳过的 seq 与原因。
  const events = historyEvents(observerErrors, "fold_row_skipped");
  assert.ok(events.length >= 1, `必须有 fold_row_skipped 事件，实测 observerErrors：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`);
  const skippedSeqs = events.flatMap((entry) => entry.context?.seqs ?? []);
  assert.ok(skippedSeqs.length >= 1, `事件必须带被跳过的 seq：${JSON.stringify(events.map((e) => e.context))}`);
  // ①b 复审②：缺轮次范围那条账本记录会在**后续每次渲染**被重新跳过 ⇒ 必须按 seq 去重（每个
  //    run 每个 seq 只报一次），且每条事件都带上 `seq`。
  for (const entry of events) {
    assert.ok(Number.isSafeInteger(entry.context?.seq),
      `每条 fold_row_skipped 事件必须带一个整数 seq：${JSON.stringify(entry.context)}`);
  }
  const uniqueSkippedSeqs = [...new Set(skippedSeqs)];
  assert.deepEqual([...skippedSeqs].sort((a, b) => a - b), uniqueSkippedSeqs.slice().sort((a, b) => a - b),
    `同一 run 内每个 seq 只许报一次（后续渲染不许重复刷）：seqs=${JSON.stringify(skippedSeqs)}`);
  assert.ok(events.length === uniqueSkippedSeqs.length,
    `事件数必须等于去重后的 seq 数（每个 seq 一条）：events=${events.length}, seqs=${JSON.stringify(uniqueSkippedSeqs)}`);
  const skippedReasons = events.flatMap((entry) => entry.context?.reasons ?? []);
  assert.ok(
    skippedReasons.every((reason) => reason === "bad_range" || reason === "no_seq"),
    `原因必须逐条交出去，实测：${JSON.stringify(skippedReasons)}`,
  );

  // ② 块里确实没有它：被跳过那一折的自述区间行不在历史块里，而块本身还在（其他折在）。
  const block = singleHistoryBlock(lastMainRequest(provider));
  assert.ok(typeof block === "string", `必须恰好一块历史块，实测：${JSON.stringify(textBlocksOfRequest(lastMainRequest(provider)))}`);
  assert.ok(skippedSignature !== null,
    `前置：被跳过那一折的正文里必须能取出区间签名（否则本格测不到「它不在块里」）`);
  assert.ok(
    !block.includes(skippedSignature),
    `被跳过那一折（${skippedSignature}）不许出现在历史块里：\n${block}`,
  );
  // 块里必须还有别的折（不是整块没了）：至少一行「第 a–b 轮」。
  assert.ok(/第 \d+–\d+ 轮/u.test(block), `块里必须还有别的折（不是整块没了）：\n${block}`);
  // 「在账本里但不在渲染里」的坐实方式随 issue #1284 改写：没切点那一折**不再落盘**（轮记录停写 +
  // 九列行不许缺切点），所以不能再用「账本折数 > 被跳过折数」当代理。现在直接数块里还有几折：
  // 被跳过那一折的签名不在块里（上面已钉）+ 块里至少还有一折 + 至少一条跳过事件 ⇒ 三件事合起来
  // 就是「它进了账本、但没进渲染」，且账本里能落盘的那几折都进了块。
  const blockFoldLines = (String(block).match(/第 \d+–\d+ 轮/gu) ?? []).length;
  assert.ok(blockFoldLines >= 1, `块里必须还有别的折（实测 ${blockFoldLines} 行区间）：\n${block}`);
  assert.ok(uniqueSkippedSeqs.length >= 1, "必须至少有一条被跳过的折");

  // ③ 复审④：上一段只解析了显式 `#seq` 行 ⇒ 没证明被跳过的折**没被组行覆盖**。直接构造“夹在
  //    两个有效折中间、缺范围”的那一折，小预算把它挤进组行：它的轮次（4–6）既不出现在任何一行里，
  //    也不被任何有效折的区间覆盖；组行因为它的洞必须带 `（不连续）`。
  // issue #1174（回到设计稿 §3.1–3.3 的四层梯度）：详细日志用的是 description，所以把合成折的
  // description 调大（> 0.6B ⇒ 详细/标题两档都装不下），预算调到 300（分组余额 30 ≥ 一条组行 18 tok）。
  const bigDescription = (/** @type {string} */ s) => `${s} ${"x".repeat(1200)}`;
  const sandwichRows = [
    { seq: 1, fromRound: 1, toRound: 3, description: bigDescription("fold1") },
    { seq: 2, description: bigDescription("missing-range（夹在中间、缺轮次范围）") },
    { seq: 3, fromRound: 7, toRound: 9, description: bigDescription("fold3") },
    { seq: 4, fromRound: 10, toRound: 12, description: bigDescription("fold4") },
  ];
  const { folds: sandwichFolds, skipped: sandwichSkipped } = renderInputFromFoldRecords(sandwichRows);
  // 缺范围那一折被剔除：skipped 里带 seq=2，且它不在 folds 里。
  assert.ok(sandwichSkipped.some((s) => s.seq === 2 && s.reason === "bad_range"),
    `前置：seq=2（缺范围）必须被剔除并报 bad_range：${JSON.stringify(sandwichSkipped)}`);
  assert.ok(!sandwichFolds.some((f) => f.seq === 2), "缺范围那一折不许进渲染折叠集");
  // 它本该覆盖的轮次 4–6 不被任何有效折的区间覆盖（既不在行里，也不被组行区间“实际”覆盖）。
  for (const roundNo of [4, 5, 6]) {
    assert.ok(
      !sandwichFolds.some((f) => roundNo >= f.fromRound && roundNo <= f.toRound),
      `缺范围折的轮次 ${roundNo} 不许被任何有效折覆盖（否则“被组行默默盖住”没被拦下）：${JSON.stringify(sandwichFolds.map((f) => [f.fromRound, f.toRound]))}`,
    );
  }
  // 小预算把三个有效折挤成一条组行；因缺范围折的洞，组行必须带 `（不连续）`。
  const sandwichTable = renderHistoryLayers({
    folds: sandwichFolds,
    contextWindowTokens: 200000,
    budgetTokens: 300,
  });
  assert.ok(sandwichTable.layers.grouped.entries >= 1,
    `前置：必须形成组行（才能测组行覆盖）：\n${sandwichTable.text}`);
  assert.ok(sandwichTable.text.includes(GROUP_GAP_SUFFIX),
    `夹在中间、缺范围那一折的洞必须让组行带“（不连续）”，实测：\n${sandwichTable.text}`);
  // 组行报的是“共 3 折”而非按跨度算出的 4 折 ⇒ 缺范围折没被当作被覆盖的一折默计入。
  assert.ok(/共 3 折/.test(sandwichTable.text) && !/共 4 折/.test(sandwichTable.text),
    `组行折数必须是 3（缺范围折不计入），实测：\n${sandwichTable.text}`);
});

// ─── 格 2（复审③）：宿主策略本次新增的摘要 ⇒ 按内容抑制（文本多重集）+ 记事件 ─────────────
test("#1032-3 宿主策略返回 messages:[summaryMessage, ...rest] ⇒ 请求里只有表那一块，且有抑制事件", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  const SUMMARY_TEXT = "宿主摘要 SENTINEL-1032-HOST-SUMMARY：早期若干轮已折叠（宿主自己写的普通正文）。";
  const hostStrategy = {
    name: "host-prepends-plain-summary",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (!result?.compacted) return result;
      const summaryMessage = { role: "user", content: [{ type: "text", text: SUMMARY_TEXT }] };
      // 判据现场逐字：策略这次**新增**一个消息对象（不是引擎前缀块，纯普通正文）。
      return { ...result, messages: [summaryMessage, ...result.messages] };
    },
  };
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });
  assert.ok(ledgerFoldCount(rows) >= 1, `前置：必须真的折过，实测 ${ledgerFoldCount(rows)}`);

  // ① 请求里只有表那一块：宿主那份摘要不许到模型面前（任何一发请求都不许）。
  const mainRequests = provider.requests.filter((request) => (
    Array.isArray(request?.messages) && request.messages.length > 1
  ));
  assert.ok(mainRequests.length >= 2, "前置：必须有多发主对话请求");
  for (const request of mainRequests) {
    assert.ok(
      !textBlocksOfRequest(request).some((text) => text.includes("SENTINEL-1032-HOST-SUMMARY")),
      `宿主本次新增的摘要文本不许留在请求里：${JSON.stringify(textBlocksOfRequest(request))}`,
    );
  }
  const block = singleHistoryBlock(lastMainRequest(provider));
  assert.ok(
    typeof block === "string",
    `必须恰好一块历史块（表），实测块数：${textBlocksOfRequest(lastMainRequest(provider)).filter((t) => t.startsWith(HISTORY_BLOCK_PREFIX)).length}`,
  );

  // ② 抑制不许静默：每次抑制都要记一条事件，带被移除的字节数。
  const events = historyEvents(observerErrors, "strategy_summary_suppressed");
  assert.ok(events.length >= 1, `必须有 strategy_summary_suppressed 事件，实测：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`);
  for (const entry of events) {
    assert.equal(
      entry.context?.bytes,
      Buffer.byteLength(SUMMARY_TEXT, "utf8"),
      `事件必须报出被移除的字节数（每折移除的正是那一条 text 块）：${JSON.stringify(entry.context)}`,
    );
    assert.ok(entry.context?.bytes > 0, "字节数必须为正");
  }
});

// ─── 格 4A（终审①判据 A）：宿主策略**就地** messages.unshift(summary) ⇒ 摘要被剥、原有消息逐条还在 ───
test("#1032-4A 就地 unshift 摘要：请求里没有摘要正文，且剥掉的字节恰好等于那一条摘要", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  const SUMMARY_TEXT = "就地插入的宿主摘要 SENTINEL-1032-4A-INPLACE：早期轮已折叠（不该进请求）。";
  const hostStrategy = {
    name: "host-inplace-unshift-summary",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (!result?.compacted) return result;
      // bug 现场逐字：就地往**引擎传进来的 `messages`** 前面插一条普通正文摘要，返回同一个数组。
      // 采集点若在 compact 之后 ⇒ 这条摘要会被算成「折叠前就有」⇒ 不被抑制（漏进请求）。
      messages.unshift({ role: "user", content: [{ type: "text", text: SUMMARY_TEXT }] });
      return { ...result, messages };
    },
  };
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });
  assert.ok(ledgerFoldCount(rows) >= 1, `前置：必须真的折过，实测 ${ledgerFoldCount(rows)}`);

  // ① 就地插入的摘要不许进任何一发请求。
  const mainRequests = provider.requests.filter((r) => (
    Array.isArray(r?.messages) && r.messages.length > 1
  ));
  assert.ok(mainRequests.length >= 2, "前置：必须有多发主对话请求");
  for (const request of mainRequests) {
    assert.ok(
      !textBlocksOfRequest(request).some((t) => t.includes("SENTINEL-1032-4A-INPLACE")),
      `就地插入的宿主摘要不许进请求：${JSON.stringify(textBlocksOfRequest(request))}`,
    );
  }
  // ② 抑制要发生，且剥掉的字节**恰好等于**那一条摘要 ⇒ 原有消息一个字没被剥（逐条还在）。
  const events = historyEvents(observerErrors, "strategy_summary_suppressed");
  assert.ok(events.length >= 1, `必须有 strategy_summary_suppressed 事件：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`);
  for (const entry of events) {
    assert.equal(
      entry.context?.bytes,
      Buffer.byteLength(SUMMARY_TEXT, "utf8"),
      `剥掉的必须恰好是那一条摘要（原有消息未被动）：${JSON.stringify(entry.context)}`,
    );
  }
});

// ─── 格 4B（终审①判据 B）：宿主策略**克隆**保留件 + 前置摘要 ⇒ 摘要被剥、克隆件 text 逐字还在 ───
test("#1032-4B 克隆保留件：摘要被剥、克隆件 text 逐字还在（剥掉的字节恰好等于摘要）", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  const SUMMARY_TEXT = "克隆前置宿主摘要 SENTINEL-1032-4B-CLONE：不该进请求。";
  const hostStrategy = {
    name: "host-clone-keep-prepend-summary",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (!result?.compacted) return result;
      // bug 现场逐字：策略**克隆**保留件（新对象、text 逐字同）再前置一份摘要。
      // 只按身份判 ⇒ 克隆件不在快照里 ⇒ 全被当新增、text 全剥 ⇒ 整份消息流清空。
      const kept = (Array.isArray(result.messages) ? result.messages : [])
        .map((m) => ({ ...m }));
      return {
        ...result,
        messages: [
          { role: "user", content: [{ type: "text", text: SUMMARY_TEXT }] },
          ...kept,
        ],
      };
    },
  };
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });
  assert.ok(ledgerFoldCount(rows) >= 1, `前置：必须真的折过，实测 ${ledgerFoldCount(rows)}`);

  // ① 前置摘要不许进任何一发请求。
  const mainRequests = provider.requests.filter((r) => (
    Array.isArray(r?.messages) && r.messages.length > 1
  ));
  assert.ok(mainRequests.length >= 2, "前置：必须有多发主对话请求");
  for (const request of mainRequests) {
    assert.ok(
      !textBlocksOfRequest(request).some((t) => t.includes("SENTINEL-1032-4B-CLONE")),
      `克隆前置摘要不许进请求：${JSON.stringify(textBlocksOfRequest(request))}`,
    );
  }
  // ② 不能发生“抑制会清空”回滚：克隆件里保留了非 text 块（tool_use / tool_result），身份剥离
  // 不会把整份消息流剥空 ⇒ 走的是正常抑制分支，不应报 strategy_summary_suppress_aborted。
  assert.equal(
    historyEvents(observerErrors, "strategy_summary_suppress_aborted").length,
    0,
    `克隆件不应触发回滚（只应该正常剥掉那一条摘要）：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`,
  );
  // ③ 剥掉的字节**恰好等于**那一条摘要 ⇒ 克隆件一个字没被剥（多重集把克隆件认成既有内容）。
  const events = historyEvents(observerErrors, "strategy_summary_suppressed");
  assert.ok(events.length >= 1, `必须有 strategy_summary_suppressed 事件：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`);
  for (const entry of events) {
    assert.equal(
      entry.context?.bytes,
      Buffer.byteLength(SUMMARY_TEXT, "utf8"),
      `剥掉的必须恰好是摘要（克隆件一字不剥）：${JSON.stringify(entry.context)}`,
    );
  }
});

// ─── 格 4D（终审第四轮）：**就地改已有消息的 content** 追加摘要 ⇒ 仍须抑制 ──────
//
// 为什么单列一格：`messages.slice()` 只是**数组**浅拷贝，元素还是同一批对象。若文本
// 多重集在 `strategy.compact()` **之后**才读 `message.content`，读到的是改过的内容
// ⇒ 摘要被算成「折叠前就有」⇒ 直接绕过抑制（这一格是那条缺陷的回归判据）。
test("#1032-4D 就地往已有消息的 content 追加摘要 ⇒ 仍被抑制（多重集必须是调用前的快照）", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  const SUMMARY_TEXT = "就地追加宿主摘要 SENTINEL-1032-4D-APPEND：不该进请求。";
  const hostStrategy = {
    name: "host-appends-summary-into-existing-message",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (!result?.compacted) return result;
      const out = Array.isArray(result.messages) ? result.messages.slice() : [];
      // bug 现场逐字：**不动数组**，就地往第一条消息的 content 里追加一块摘要。
      const first = out[0];
      if (first !== undefined && Array.isArray(first.content)) {
        first.content.push({ type: "text", text: SUMMARY_TEXT });
      }
      return { ...result, messages: out };
    },
  };
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });
  assert.ok(ledgerFoldCount(rows) >= 1, `前置：必须真的折过，实测 ${ledgerFoldCount(rows)}`);

  // ① 就地追加的摘要不许进任何一发请求。
  const mainRequests = provider.requests.filter((r) => (
    Array.isArray(r?.messages) && r.messages.length > 1
  ));
  assert.ok(mainRequests.length >= 2, "前置：必须有多发主对话请求");
  for (const request of mainRequests) {
    assert.ok(
      !textBlocksOfRequest(request).some((t) => t.includes("SENTINEL-1032-4D-APPEND")),
      `就地追加的摘要不许进请求：${JSON.stringify(textBlocksOfRequest(request))}`,
    );
  }
  // ② 抑制不许静默：必须有事件，且字节数恰好等于那条摘要。
  const events = historyEvents(observerErrors, "strategy_summary_suppressed");
  assert.ok(events.length >= 1, `必须有 strategy_summary_suppressed 事件：${JSON.stringify(observerErrors)}`);
  assert.ok(
    events.some((entry) => entry.context?.bytes === Buffer.byteLength(SUMMARY_TEXT, "utf8")),
    `事件必须报出被移除的字节数：${JSON.stringify(events.map((e) => e.context))}`,
  );
});

// ─── 格 4E（终审第五轮）：**同一个块对象**被再 push 一次 ⇒ 原文不许跟着丢 ──────────
//
// 为什么单列一格：过滤若按**块对象引用**（`!new.includes(block)`），而策略把同一个块
// 对象追加了第二份，多重集判第一份为原文、第二份为新增，`includes` 却把**两份都**
// 过滤掉 ⇒ 连原文一起丢。判据按**出现位置**记，位置不共享。
//
// 走的是单元级入口 `stripNewlyAddedText`：这条判据的对象是「块位置 vs 块引用」，
// 走整条 run 只能间接观察（消息还可能被后面的层丢掉），构造不出稳定的现场。
test("#1032-4E 同一块对象被追加第二份 ⇒ 原文保留一份、重复那份剥掉", () => {
  const original = { type: "text", text: "SENTINEL-1032-4E-ORIGINAL" };
  // 折叠前这段正文存在过一次 ⇒ 多重集计数 1。
  const multiset = new Map([[original.text, 1]]);
  const messages = [{ role: "user", content: [original, original] }]; // ← 同一个引用两份
  const result = stripNewlyAddedText({ messages, preCompactionTextMultiset: multiset });
  assert.equal(result.aborted, false, "不许回滚：还有原文可留");
  assert.equal(result.messages.length, 1, "消息不该整条丢");
  const kept = /** @type {any[]} */ (result.messages[0].content);
  assert.equal(kept.length, 1, `原文必须恰好留一份（按引用过滤会连原文一起删）：实测 ${JSON.stringify(kept)}`);
  assert.equal(kept[0], original, "留下的必须是那块原文本身（同一引用）");
  assert.equal(
    result.suppressedTextBytes,
    Buffer.byteLength(original.text, "utf8"),
    "剥掉的字节 = 重复那一份（不许把原文也算成剥掉的）",
  );
});

// ─── 格 4C（终审①判据 C：不变量）：抑制会清空 ⇒ 整个抑制回滚 + 报 strategy_summary_suppress_aborted ───
test("#1032-4C 抑制会清空消息流 ⇒ 回滚并报 strategy_summary_suppress_aborted，消息流非空", async () => {
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  const SUMMARY_TEXT = "独占摘要 SENTINEL-1032-4C-ONLY：折叠后只剩这一条纯 text 摘要。";
  const hostStrategy = {
    name: "host-summary-only-empties-stream",
    shouldCompact: (/** @type {any} */ m, /** @type {any} */ b) => inner.shouldCompact(m, b),
    compact: async (/** @type {any} */ messages, /** @type {any} */ options) => {
      const result = await inner.compact(messages, options);
      if (!result?.compacted) return result;
      // 不变量构造现场：返回一份**全新、纯 text** 的摘要，丢掉所有原消息 ⇒ 抑制会把
      // 它也剥掉 ⇒ compactedMessages 变空 ⇒ 必须整个回滚（宁可留一份重复摘要也不清空）。
      return {
        ...result,
        messages: [{ role: "user", content: [{ type: "text", text: SUMMARY_TEXT }] }],
      };
    },
  };
  const { provider, rows, observerErrors } = await runFold({
    budgetTokens: 2400,
    rounds: 16,
    strategy: hostStrategy,
  });
  assert.ok(ledgerFoldCount(rows) >= 1, `前置：必须真的折过，实测 ${ledgerFoldCount(rows)}`);

  // ① 必须报 strategy_summary_suppress_aborted（带会清空的字节数），而不是静默应用抑制。
  const aborted = historyEvents(observerErrors, "strategy_summary_suppress_aborted");
  assert.ok(aborted.length >= 1, `必须有 strategy_summary_suppress_aborted 事件：${JSON.stringify(observerErrors.map((e) => e.context?.reason))}`);
  for (const entry of aborted) {
    assert.ok(entry.context?.bytes > 0, `回滚事件必须带上会被清空的字节数：${JSON.stringify(entry.context)}`);
  }
  // ② 应用了抑制（strategy_summary_suppressed）的事件不应出现（因为每次都被回滚）。
  assert.equal(
    historyEvents(observerErrors, "strategy_summary_suppressed").length,
    0,
    "回滚路径下不应有 strategy_summary_suppressed 事件（抑制被整个撤销）",
  );
  // ③ 消息流非空：回滚保留了那份摘要 ⇒ 它现在就在请求里（而不是被剥成空流）。
  const mainRequests = provider.requests.filter((r) => (
    Array.isArray(r?.messages) && r.messages.length > 1
  ));
  assert.ok(mainRequests.length >= 1, "前置：必须有主对话请求");
  const keptSummary = mainRequests.some((r) => (
    textBlocksOfRequest(r).some((t) => t.includes("SENTINEL-1032-4C-ONLY"))
  ));
  assert.ok(keptSummary, "回滚必须把那份摘要留在请求里（宁留一份重复摘要也不清空消息流）");
});
