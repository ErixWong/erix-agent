// @ts-check
// issue 261129-09：机械兜底改分层渲染（就地合成当前折行，不读通道）+ 修复轮的两个真缺陷。
//
// 上一版（PR #1010）读 `store.loadFolds(runId)` 当渲染输入，但**读在写之前**（`appendFold` 在
// 下游才把本次折叠写进通道）⇒ 首折读空通道（退机械摘要）、之后永远读旧行、漏最新一折。
// 这一版不读通道：渲染输入 = 内存账本（已折的）+ 就地合成的当前折行。
//
// 修复轮钉住两个真缺陷：
//   · **缺陷 1（内容倒退）**：`render-input.js` 剥 marker 的旧口径是「从 marker 删到 description
//     末尾」，而机械摘要的形状是「marker 是首行**前缀**、正文在它**后面**」⇒ 整段正文被删光，
//     分层块只剩分组行，比今天的整块机械摘要内容更少。改成**只剥 marker 这个 token**。
//   · **缺陷 2（旧块残留）**：兜底那一发旧的 `summaryFits` 判据「装不下就**不塞**」⇒ 消息流里
//     留着**上一折的旧块**，那块覆盖不到本次折掉的轮次（又回到「老折无声消失」）。改成把
//     「折完还剩多少」交给 `renderHistoryLayers` 的 `budgetTokens`（装不下时它自己降级），分层块
//     **每次都被替换**；插入从 `prependFoldSummary`（**append** 语义，实测 4 折堆 4 块）换成
//     `replaceFoldSummary`（先拆首位那些引擎自己写的旧摘要块再插入）。
//     机械摘要那一路（无 `contextWindowTokens`）留着旧闸门：那里没有渲染器替我们降级。
//
// 判据（与此一一对应）：
//   1. 覆盖本次折：机械兜底那一折的轮次区间必须在最终消息流的分层块里（最大 `to` == 本次折的 `to`）。
//   2. 正文不丢：机械折的分层块里含机械正文片段（`共折叠` / `已折叠` / `工具足迹` 之一），不是只有分组行。
//   3. 连折两次不丢覆盖：造两次兜底折的现场，**最后一次请求**的块覆盖到第二次折的 `to`（钉死缺陷 2）。
//   4. 摘要块不累积：同一请求里摘要块**恰好一块**（按替换机制断言）。
//   5. 没有 `contextWindowTokens` ⇒ 退回机械摘要；白板不重复：每发请求 `BOARD_MARKER` ≤ 1，且白板文本本身在。
//   附（单元）：派生事实形状等价；marker **只剥 token** 保留正文；渲染器 `budgetTokens` 入参口径与
//        `replaceFoldSummary` 的替换语义。
//
// 零真实 LLM、零网络、零 `~/.erix`（fake provider + 内存 store）。

import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { renderInputFromFoldRecords } from "../src/compact/render-input.js";
import { renderHistoryLayers, CANNOT_FIT_NOTE } from "../src/compact/history-render.js";
import { isFoldSummaryBlock, prependFoldSummary, replaceFoldSummary } from "../src/compact/budget-fit.js";
import { FOLD_SUMMARY_MARKER } from "../src/compact/fold-statistical.js";

const BOARD_MARKER = "[白板 runs.board｜本 run 现状・整块]";

// 一个**只折 0 轮**的策略：把折叠让给预算兜底的库层 `sliding-window`（纯机械折，不调摘要器）。
// 这样 `strategyFoldSummary` 在兜底进账点之前仍是 undefined ⇒ 分层块用兜底的机械摘要正文。
const noopStrategy = {
  name: "noop",
  async shouldCompact() {
    return true;
  },
  async compact(messages) {
    return { messages, compacted: false, foldedRounds: 0 };
  },
};

function serialize(request) {
  return JSON.stringify(request?.messages ?? "");
}

/** 直接序列化**一组消息**（`serialize` 吃的是请求对象 `{messages}`，单元判据里吃的是裸数组）。 */
function jsonOf(messages) {
  return JSON.stringify(messages);
}

/** 一组消息里的 text 块（字符串正文归一成一块，与引擎读法同口径）。 */
function textBlocksOfMessages(messages) {
  return messages.flatMap((message) => {
    const content = typeof message?.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message?.content) ? message.content : [];
    return content.filter((block) => block?.type === "text" && typeof block.text === "string");
  });
}

/** 一发**请求**（已序列化成 JSON 数组）里的 text 块。 */
function textBlocksOf(serializedRequest) {
  return textBlocksOfMessages(JSON.parse(serializedRequest));
}

/**
 * 一发请求里的**摘要块**（判据 4 的口径）：按已确认的替换机制 `isFoldSummaryBlock` 认块，
 * 而不是数 `第 a–b 轮` 出现的次数——一个块里本来就可能有多行 `第 a–b 轮`（分组行 + 详细行）。
 */
function summaryBlocksOf(serializedRequest) {
  return textBlocksOf(serializedRequest).filter((block) => isFoldSummaryBlock(block.text));
}

/** 一发请求的分层块覆盖到的最大轮号（无分层行 ⇒ 0）。 */
function maxCoveredRound(serializedRequest) {
  const intervals = [...serializedRequest.matchAll(/第 (\d+)–(\d+) 轮/g)];
  return intervals.length === 0 ? 0 : Math.max(...intervals.map((m) => Number(m[2])));
}

/** 跑一折（或多折）机械兜底，返回 provider.requests 与 onFoldSummary 收到的区间。 */
async function runMechanical({ contextWindowTokens, budgetTokens = 1300 }) {
  const store = createMemoryTranscriptStore();
  /** @type {Array<{from:number,to:number}>} */
  const foldRanges = [];
  const provider = createFakeProvider([
    // 若干工具轮（输出够大 ⇒ 超预算 ⇒ 兜底机械折），最后一轮收尾。
    ...Array.from({ length: 10 }, (_, i) => ({
      content: [{
        type: "tool_use",
        id: `tu_${i}`,
        name: "exec",
        input: { command: `echo ${i}` },
      }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ]);

  const metadata = contextWindowTokens === undefined
    ? undefined
    : { contextWindowTokens, maxOutputTokens: 2000 };

  const result = await runDirect({
    provider,
    executeTool: async () => `tool output ${"z".repeat(400)}`,
    maxRounds: 20,
    completion: false,
    reflection: false,
    capabilities: { ports: { strategy: noopStrategy } },
    onFoldSummary: (facts) => {
      const range = facts?.foldedRoundRange ?? facts?.roundRange;
      if (Number.isSafeInteger(range?.from) && Number.isSafeInteger(range?.to)) {
        foldRanges.push({ from: range.from, to: range.to });
      }
    },
    store,
    runId: `wire-fallback-261129-${contextWindowTokens ?? "nowin"}-${budgetTokens}`,
    seed: `start ${"y".repeat(600)}`,
    config: {
      ...(metadata ? { metadata: { modelMetadata: metadata } } : {}),
      folding: { context: { budgetTokens, keepRounds: 0 } },
    },
  });

  return {
    provider,
    result,
    foldRanges,
    requests: provider.requests.map(serialize),
  };
}

// ── 判据 1：fresh run 覆盖本次折 ────────────────────────────────────────────────────
test("判据1 机械兜底那一折的轮次区间在最终消息流的分层块里（不读通道，就地合成当前折行）", async () => {
  const { requests, foldRanges } = await runMechanical({ contextWindowTokens: 40000 });

  assert.ok(foldRanges.length >= 1, `前置：本 run 必须真的折过（onFoldSummary 至少一条），实测 ${foldRanges.length}`);
  const last = foldRanges[foldRanges.length - 1];

  // 本次折是所有折里区间最大的一折（to 最大）。分层块把每折逐字嵌行，覆盖的最大轮号必须到
  // `last.to`；漏最新一折（PR #1010 的病）会停在上一折 ⇒ 这条断言当场红。
  const finalRequest = requests[requests.length - 1];
  const intervals = [...finalRequest.matchAll(/第 (\d+)–(\d+) 轮/g)];
  assert.ok(intervals.length >= 1, `最终请求必须含分层行（第 a–b 轮），实测无；最后一发=\n${finalRequest.slice(0, 600)}`);
  const maxCovered = Math.max(...intervals.map((m) => Number(m[2])));
  assert.equal(maxCovered, last.to,
    `分层块必须覆盖到本次折的 to=${last.to}（不读通道、就地合成当前折行）；实测最大覆盖 ${maxCovered}`);
  // 且必须是分层块（无机械 marker），不是机械摘要冒充（机械摘要自带 marker 且也含「第 a–b 轮」）。
  assert.ok(!finalRequest.includes(FOLD_SUMMARY_MARKER),
    "分层块不得含 FOLD_SUMMARY_MARKER（含了就是退回了机械摘要，本次折没进分层渲染）");
});

// ── 判据 2：正文不丢（缺陷 1）────────────────────────────────────────────────────────
test("判据2 机械折的分层块里保留机械正文（只剥 marker token，不是只剩分组行）", async () => {
  // 预算给足 ⇒ 详细段装得下，机械正文应逐字进块。上一版把正文整段删光 ⇒ 这里只剩分组行，红。
  const { requests, foldRanges } = await runMechanical({ contextWindowTokens: 40000, budgetTokens: 1700 });
  assert.ok(foldRanges.length >= 1, `前置：本 run 必须真的折过，实测 ${foldRanges.length}`);

  const finalRequest = requests[requests.length - 1];
  const blocks = summaryBlocksOf(finalRequest);
  assert.ok(blocks.length >= 1, `最终请求必须有摘要块，实测 0；最后一发=\n${finalRequest.slice(0, 600)}`);
  const body = blocks.map((block) => block.text).join("\n");

  assert.ok(!body.includes(FOLD_SUMMARY_MARKER), "机械正文进块前必须剥掉 marker token");
  // 机械正文片段至少有一个在场（区间行 / 足迹行 / 「共折叠」总括行），不是只有 `第 a–b 轮 · 共 n 折`。
  assert.ok(["共折叠", "已折叠", "工具足迹"].some((needle) => body.includes(needle)),
    `分层块必须含机械正文片段（共折叠/已折叠/工具足迹 之一），实测只有分组行；块文本=\n${body}`);
  // 把分组行整行挖掉之后**仍然**有正文 ⇒ 证明命中的片段不是从分组行里误拿的。
  const withoutGroupLines = body.replace(/第 \d+–\d+ 轮 · 共 \d+ 折（[^）]*）?/g, "");
  assert.ok(/已折叠|工具足迹|共折叠/.test(withoutGroupLines),
    `挖掉分组行后仍要有正文（证明正文不是分组行的字），实测 ${JSON.stringify(withoutGroupLines)}`);
});

// ── 判据 3：连折两次不丢覆盖（缺陷 2）────────────────────────────────────────────────
test("判据3 连折两次不丢覆盖：最后一次请求的块覆盖到第二次折的 to（旧块不残留）", async () => {
  // 预算很紧（300）：旧写法「装不下就不塞」在这里**必然**触发（实测旧码：这一跑折了 10 次、
  // 最大 to=10，而末次请求里块的最大覆盖停在 8）⇒ 留着的是旧折的块，后来折掉的轮次无声消失。
  const { requests, foldRanges } = await runMechanical({ contextWindowTokens: 40000, budgetTokens: 300 });

  assert.ok(foldRanges.length >= 2,
    `前置：必须至少兜底折两次（才能钉「连折两次」这一格），实测 ${foldRanges.length} 次：${JSON.stringify(foldRanges)}`);
  const second = foldRanges[1];
  const last = foldRanges[foldRanges.length - 1];

  const finalRequest = requests[requests.length - 1];
  const covered = maxCoveredRound(finalRequest);
  assert.ok(covered >= second.to,
    `第二次折（to=${second.to}）必须被最后一次请求的块覆盖，实测最大覆盖 ${covered}；折序=${JSON.stringify(foldRanges)}\n最后一发=\n${finalRequest.slice(0, 600)}`);
  assert.equal(covered, last.to,
    `最后一次请求的块必须覆盖到**本次**（末次）折的 to=${last.to}；实测 ${covered}（旧块残留的形状是停在更小的轮号）`);
});

// ── 判据 4：摘要块不累积 ────────────────────────────────────────────────────────────
test("判据4 同一请求里摘要块恰好一块（替换而非追加；prependFoldSummary 的 append 语义会堆多块）", async () => {
  // 这一跑会折多次 ⇒ 若是 append 语义（实测旧码：4 折 ⇒ head 里 4 个块头），末次请求会有多块。
  const { requests, foldRanges } = await runMechanical({ contextWindowTokens: 40000, budgetTokens: 1200 });
  assert.ok(foldRanges.length >= 2,
    `前置：要折至少两次才钉得住「不累积」，实测 ${foldRanges.length}`);

  const finalRequest = requests[requests.length - 1];
  const blocks = summaryBlocksOf(finalRequest);
  assert.equal(blocks.length, 1,
    `最后一次请求必须**恰好一块**摘要块（替换语义）；实测 ${blocks.length} 块：`
    + `${JSON.stringify(blocks.map((b) => b.text.slice(0, 60)))}`);
  // 每一发都不得堆叠（>1 ⇒ 追加了）。
  for (const [i, haystack] of requests.entries()) {
    const count = summaryBlocksOf(haystack).length;
    assert.ok(count <= 1, `第 ${i} 发请求摘要块 ${count} 块（>1 ⇒ 追加导致累积）`);
  }
  // 独立口径（不靠 `isFoldSummaryBlock` 自证）：那一块必须以分层块块头 / cannotFit 降级行打头。
  assert.ok(blocks[0].text.replace(/^\s+/, "").startsWith("第 ") || blocks[0].text.startsWith(CANNOT_FIT_NOTE),
    `摘要块必须以分层块块头（或 cannotFit 降级行）打头，实测 ${JSON.stringify(blocks[0].text.slice(0, 60))}`);
});

// ── 判据 5a：没有 contextWindowTokens ⇒ 退回机械摘要（旧行为）────────────────────────
test("判据5a 没有 contextWindowTokens ⇒ 消息流里是机械摘要（含 marker），且摘要块不累积", async () => {
  const { requests, foldRanges } = await runMechanical({ contextWindowTokens: undefined });

  assert.ok(foldRanges.length >= 1, `前置：本 run 必须真的折过，实测 ${foldRanges.length}`);
  // 至少有一发请求含机械摘要 marker（旧行为：兜底把机械摘要塞进 head）。
  assert.ok(requests.some((h) => h.includes(FOLD_SUMMARY_MARKER)),
    "没有 contextWindowTokens ⇒ 兜底必须退回机械摘要（含 marker）");
  // 机械摘要那一路同样不许堆叠（替换语义对两条路都生效）。
  for (const [i, haystack] of requests.entries()) {
    const count = summaryBlocksOf(haystack).length;
    assert.ok(count <= 1, `无窗口那一路第 ${i} 发摘要块 ${count} 块（>1 ⇒ 累积）`);
  }
});

// ── 判据 5b：白板不重复 ─────────────────────────────────────────────────────────────
test("判据5b 每发请求 BOARD_MARKER ≤ 1，且带白板那发请求里白板文本本身在", async () => {
  const E2E_BOARD = "当前阶段：注入验证RUN261129";
  const SUMMARY_ANCHOR = "整理成可继续工作的日志";
  // fold-llm 期望的摘要形状（标题/描述 + 四节 body），白板是最后一段；body 不含锚子（“整理成…”，
  // 那是摘要器**提示**里的字），否则被 prepend 回上下文后会把后续普通轮误判成摘要器调用。
  const summarizeReply = `标题：一个短标题\n描述：一句自解释描述\n## 行动\n做了相关的事。\n## 遗留\n无\n## 关键词\nkw\n## 教训与坑\n无\n\n白板：${E2E_BOARD}`;

  // 一个带白板的 fold-llm run（不配策略 ⇒ 引擎内置 fold-llm 调摘要器、产出白板）。
  // 返回每一发请求的序列化串。白板注入进请求受预算/低预算门控（引擎既有行为）：
  //   · 不给 contextWindowTokens ⇒ 白板会注入进某发普通请求（旧机械摘要那一路）；
  //   · 给 contextWindowTokens ⇒ 分层块会建，但分层块不传 board ⇒ 不会多一份白板。
  const runWithBoard = async ({ contextWindowTokens }) => {
    /** @type {string[]} */
    const seen = [];
    let turns = 0;
    const chat = async (request) => {
      const haystack = serialize(request);
      seen.push(haystack);
      if (haystack.includes(SUMMARY_ANCHOR)) {
        // fold-llm 的摘要器调用：回一份带白板的摘要。
        return { content: [{ type: "text", text: summarizeReply }], stopReason: "end_turn" };
      }
      if (turns < 14) {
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

    await runDirect({
      provider,
      executeTool: async () => `tool output ${"z".repeat(400)}`,
      maxRounds: 20,
      completion: false,
      reflection: false,
      store: createMemoryTranscriptStore(),
      runId: `wire-fallback-board-${contextWindowTokens ?? "nowin"}`,
      seed: `start ${"y".repeat(600)}`,
      config: {
        ...(contextWindowTokens === undefined
          ? {}
          : { metadata: { modelMetadata: { contextWindowTokens, maxOutputTokens: 2000 } } }),
        folding: { context: { budgetTokens: 1300, keepRounds: 0 } },
      },
    });
    return seen;
  };

  // —— A：白板注入那一路（无 contextWindowTokens，旧机械摘要）：每发 marker ≤ 1，且白板文本在。——
  const seenA = await runWithBoard({ contextWindowTokens: undefined });
  assert.ok(seenA.length > 1, `前置：必须跑了多轮，实测 ${seenA.length}`);
  for (const [i, haystack] of seenA.entries()) {
    const count = haystack.split(BOARD_MARKER).length - 1;
    assert.ok(count <= 1, `A 第 ${i} 发请求白板 marker ${count} 次（>1 ⇒ 白板重复了）`);
  }
  const withBoardA = seenA.filter((h) => h.includes(BOARD_MARKER));
  assert.ok(withBoardA.length >= 1, "前置：至少有一发请求注入了白板");
  assert.ok(withBoardA.some((h) => h.includes(E2E_BOARD)),
    "带白板那发请求必须含白板文本本身，而不只是 marker");

  // —— B：分层块那一路（有 contextWindowTokens）：分层块建但不传 board ⇒ 白板 marker 仍 ≤ 1。——
  const seenB = await runWithBoard({ contextWindowTokens: 40000 });
  for (const [i, haystack] of seenB.entries()) {
    const count = haystack.split(BOARD_MARKER).length - 1;
    assert.ok(count <= 1, `B 第 ${i} 发请求白板 marker ${count} 次（分层块多注了一份白板 ⇒ >1）`);
  }
  // 分层块确实建了（含 `第 a–b 轮` 行且无机械 marker）⇒ 证明这一路走的是分层渲染，
  // 而白板仍 ≤ 1 ⇒ 分层块没有把白板再嵌一份。
  const layeredB = seenB.filter((h) => /第 \d+–\d+ 轮/.test(h) && !h.includes(FOLD_SUMMARY_MARKER));
  assert.ok(layeredB.length >= 1,
    "前置：有 contextWindowTokens 时必须走到分层渲染（含分层行且无机械 marker）");
});

// ── 附 1：派生事实形状被接受，与列形状等价 ───────────────────────────────────────────
test("附1 派生事实形状（{from,to,summary}，无 fromRound/cutRound/description）被接受且与列形状等价", () => {
  // `mergeFoldRecords` 的产物形状：{from,to,text,summary,increment,title,seq}，没有 fromRound/cutRound/description。
  const derived = [
    { seq: 2, from: 4, to: 6, text: "累计体", summary: "第二折正文", increment: { text: "增量" } },
    { seq: 1, from: 1, to: 3, summary: "第一折正文", title: "  " },
  ];
  const columnShape = [
    { seq: 1, fromRound: 1, toRound: 3, description: "第一折正文", title: "  " },
    { seq: 2, fromRound: 4, toRound: 6, description: "第二折正文" },
  ];

  const outDerived = renderInputFromFoldRecords(derived);
  const outColumn = renderInputFromFoldRecords(columnShape);

  assert.deepEqual(outDerived.skipped, [], "派生形状不得被跳过");
  // 等价：与等价的列形状输出逐字相同（seq 升序、区间/正文对齐、空白 title 键缺席）。
  assert.deepEqual(outDerived.folds, outColumn.folds);
  assert.deepEqual(outDerived.folds, [
    { seq: 1, fromRound: 1, toRound: 3, description: "第一折正文" },
    { seq: 2, fromRound: 4, toRound: 6, description: "第二折正文" },
  ]);
  // increment.text 兜底：只有 increment 没有 summary 时也认。
  const onlyIncrement = renderInputFromFoldRecords([
    { seq: 1, from: 1, to: 2, increment: { text: "仅增量正文" } },
  ]);
  assert.deepEqual(onlyIncrement.folds, [
    { seq: 1, fromRound: 1, toRound: 2, description: "仅增量正文" },
  ]);
});

// ── 附 2：marker **只剥 token**（缺陷 1 的单元面）────────────────────────────────────
test("附2 只剥 FOLD_SUMMARY_MARKER 这个 token、正文留着；渲染结果不含 marker 也不渲染空壳", () => {
  // marker 出现在描述**中间**：只把 marker 这个 token 摘掉，前后正文都留着。
  const mid = renderInputFromFoldRecords([{
    seq: 1,
    fromRound: 1,
    toRound: 2,
    description: `前缀内容 ${FOLD_SUMMARY_MARKER}尾部会被后续统计折误当摘要剥掉的部分`,
  }]);
  assert.equal(mid.folds.length, 1);
  assert.ok(!mid.folds[0].description.includes(FOLD_SUMMARY_MARKER),
    `剥离后不得含 marker，实测 ${JSON.stringify(mid.folds[0].description)}`);
  assert.equal(mid.folds[0].description, "前缀内容 尾部会被后续统计折误当摘要剥掉的部分",
    "只剥 marker token：marker **后面**的正文必须留着（旧口径会把它整段删光）");

  // 机械摘要形状（marker 在**开头**、正文排在后面）：正文必须整段留下（这正是缺陷 1 的形状）。
  const mechanicalBody = "早期第 1–5 轮（共 5 轮）已折叠。工具足迹：exec×5。";
  const mechanical = renderInputFromFoldRecords([{
    seq: 1,
    fromRound: 1,
    toRound: 5,
    description: `${FOLD_SUMMARY_MARKER}${mechanicalBody}`,
  }]);
  assert.equal(mechanical.folds.length, 1, "机械折不能被丢掉");
  assert.equal(mechanical.folds[0].description, mechanicalBody,
    `机械正文必须整段留在 description 里，实测 ${JSON.stringify(mechanical.folds[0].description)}`);

  // 只剩 marker（正文真的为空）⇒ description 空串、这一折仍在，走分组行、不渲染空壳。
  const markerOnly = renderInputFromFoldRecords([
    { seq: 1, fromRound: 1, toRound: 5, description: FOLD_SUMMARY_MARKER },
  ]);
  assert.equal(markerOnly.folds.length, 1, "剥完为空也不能丢这一折");
  assert.equal(markerOnly.folds[0].description, "");

  // 过渲染器：输出既不含 marker，也不渲染 `第 a–b 轮：` 空壳；有正文的折给详细行（正文在场）。
  const rendered = renderHistoryLayers({
    folds: mechanical.folds,
    contextWindowTokens: 40000,
  });
  assert.ok(!rendered.text.includes(FOLD_SUMMARY_MARKER), "渲染结果不得含 marker");
  assert.ok(!rendered.text.includes("第 1–5 轮：\n"), "不得渲染出 `第 a–b 轮：` 空壳");
  assert.ok(rendered.text.includes(mechanicalBody),
    `机械正文必须逐字进分层块，实测 text=\n${rendered.text}`);

  const grouped = renderHistoryLayers({
    folds: markerOnly.folds,
    contextWindowTokens: 40000,
  });
  assert.ok(grouped.text.includes("第 1–5 轮 · 共 1 折"),
    `无正文的折必须由分组行兜住（每折恰好出现一次），实测 text=\n${grouped.text}`);
});

// ── 附 3：渲染器的调用方预算口径 + 摘要块的替换语义（缺陷 2 的单元面）──────────────────
test("附3 renderHistoryLayers 按 min(窗口×2.5%, budgetTokens) 取预算；replaceFoldSummary 替换而非追加", () => {
  const folds = [{ seq: 1, fromRound: 1, toRound: 2, description: "一段自解释的折正文" }];

  // 窗口口径：40000 × 2.5% = 1000。
  assert.equal(renderHistoryLayers({ folds, contextWindowTokens: 40000 }).budgetTokens, 1000);
  // 调用方更紧的预算 ⇒ 取小。
  assert.equal(renderHistoryLayers({ folds, contextWindowTokens: 40000, budgetTokens: 300 }).budgetTokens, 300);
  // 调用方给的比窗口口径还宽 ⇒ 仍取小（只收紧，不放大）。
  assert.equal(renderHistoryLayers({ folds, contextWindowTokens: 40000, budgetTokens: 9999 }).budgetTokens, 1000);
  // 不是正安全整数（0 / 负数 / 非整数 / undefined / null / 超安全整数）⇒ 忽略，退回窗口口径。
  for (const ignored of [0, -5, 12.5, undefined, null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      renderHistoryLayers({ folds, contextWindowTokens: 40000, budgetTokens: ignored }).budgetTokens,
      1000,
      `budgetTokens=${String(ignored)} 必须被忽略（退回窗口口径）`,
    );
  }
  // 剩余预算小到连一行都装不下 ⇒ 自己降级（塌缩行 / cannotFit 一行说明），而不是交回一个空块
  // —— 否则调用方又会退成「装不下就不塞」，缺陷 2 原地复活。
  const degraded = renderHistoryLayers({ folds, contextWindowTokens: 40000, budgetTokens: 1 });
  assert.ok(degraded.text.trim() !== "", "装不下也要有内容（降级行）");
  assert.ok(degraded.cannotFit || degraded.text.includes("第 1–2 轮"),
    `降级形态必须是塌缩行或 cannotFit 说明行，实测 ${JSON.stringify(degraded.text)}`);
  assert.equal(renderHistoryLayers({ folds: [], contextWindowTokens: 40000, budgetTokens: 1 }).text, "",
    "没有折 ⇒ 空文本（没有东西要说，不许造占位字面量）");

  // 替换语义：连插两次 ⇒ 恰好一块（`prependFoldSummary` 是 append ⇒ 会堆两块）。
  const messages = [{ role: "user", content: [{ type: "text", text: "任务原文" }] }];
  const appended = prependFoldSummary(
    prependFoldSummary(messages, "第 1–1 轮：旧块", "user"),
    "第 1–2 轮：新块",
    "user",
  );
  assert.equal(textBlocksOfMessages(appended).filter((b) => isFoldSummaryBlock(b.text)).length, 2,
    "前置：prependFoldSummary 是**追加**语义（两次 ⇒ 两块），这正是缺陷 2 的一半");

  const replaced = replaceFoldSummary(
    replaceFoldSummary(messages, "第 1–1 轮：旧块", "user"),
    "第 1–2 轮：新块",
    "user",
  );
  const blocks = textBlocksOfMessages(replaced).filter((b) => isFoldSummaryBlock(b.text));
  assert.equal(blocks.length, 1, `replaceFoldSummary 必须替换，实测 ${blocks.length} 块`);
  assert.equal(blocks[0].text, "第 1–2 轮：新块", "留下的必须是最新那一块（覆盖最新的折）");
  assert.ok(jsonOf(replaced).includes("任务原文"), "替换只动摘要块，不许动用户的任务原文");

  // 已经堆起来的存量也要治好（从首位往下连续拆掉旧摘要块）。
  const healed = replaceFoldSummary(appended, "第 1–3 轮：新块", "user");
  const healedBlocks = textBlocksOfMessages(healed).filter((b) => isFoldSummaryBlock(b.text));
  assert.equal(healedBlocks.length, 1, `存量多块必须一次治好，实测 ${healedBlocks.length}`);
  assert.equal(healedBlocks[0].text, "第 1–3 轮：新块");

  // 首位不是摘要块（是任务原文）⇒ 不许拆（首折那一发就是这一格）。
  const firstFold = replaceFoldSummary(messages, "第 1–1 轮：首折块", "user");
  assert.ok(jsonOf(firstFold).includes("任务原文"), "首折不许动任务原文");
  assert.equal(textBlocksOfMessages(firstFold).filter((b) => isFoldSummaryBlock(b.text)).length, 1);
  // 空摘要 ⇒ 原样返回（与 `prependFoldSummary` 同口径，不造空块）。
  assert.equal(replaceFoldSummary(messages, "", "user"), messages);
  assert.equal(replaceFoldSummary(messages, undefined, "user"), messages);
});
