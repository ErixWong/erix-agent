// @ts-check
// issue 261129-09：机械兜底改分层渲染（就地合成当前折行，不读通道）。五格判据。
//
// 上一版（PR #1010）读 `store.loadFolds(runId)` 当渲染输入，但**读在写之前**（`appendFold` 在
// 下游才把本次折叠写进通道）⇒ 首折读空通道（退机械摘要）、之后永远读旧行、漏最新一折。
// 这一版不读通道：渲染输入 = 内存账本（已折的）+ 就地合成的当前折行。
//
// 判据：
//   1. fresh run 覆盖本次折：机械兜底那一折的轮次区间 `第 from–to 轮` 必须在最终消息流的分层块里。
//   2. 派生事实形状（`{from,to,summary}`）被适配器接受，与列形状等价。
//   3. `FOLD_SUMMARY_MARKER` 从 description 剥掉（渲染结果不含 marker）。
//   4. 没有 `contextWindowTokens` ⇒ 退回机械摘要（旧行为）。
//   5. 白板不重复：每发请求 `BOARD_MARKER` ≤ 1，且带白板那发请求里白板文本本身在。
//
// 零真实 LLM、零网络、零 `~/.erix`（fake provider + 内存 store）。

import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { renderInputFromFoldRecords } from "../src/compact/render-input.js";
import { renderHistoryLayers } from "../src/compact/history-render.js";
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

/** 跑一折机械兜底（可配置是否有 contextWindowTokens），返回 provider.requests 与 onFoldSummary 收到的区间。 */
async function runMechanical({ contextWindowTokens }) {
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
    runId: "wire-fallback-261129",
    seed: `start ${"y".repeat(600)}`,
    config: {
      ...(metadata ? { metadata: { modelMetadata: metadata } } : {}),
      folding: { context: { budgetTokens: 1300, keepRounds: 0 } },
    },
  });

  return {
    provider,
    result,
    foldRanges,
    requests: provider.requests.map(serialize),
  };
}

// ── 判据 1：fresh run 覆盖本次折（这是上一版最缺的那条）────────────────────────────
test("判据1 机械兜底那一折的轮次区间在最终消息流的分层块里（不读通道，就地合成当前折行）", async () => {
  const { requests, foldRanges } = await runMechanical({ contextWindowTokens: 40000 });

  assert.ok(foldRanges.length >= 1, `前置：本 run 必须真的折过（onFoldSummary 至少一条），实测 ${foldRanges.length}`);
  const last = foldRanges[foldRanges.length - 1];

  // 本次折是所有折里区间最大的一折（to 最大）。分层块把每折逐字嵌行；机械折正文被剥成空后
  // 走分组行（`第 <首from>–<末to> 轮 · 共 N 折`，跨整个块）。PR #1010 漏最新一折 ⇒ 块内
  // 覆盖的最大轮号会停在上一折（< last.to）；本版就地合成当前折行 ⇒ 覆盖到 last.to。
  // 所以拿“块内区间覆盖的最大轮号 == 本次折的 to”作为“本次折在块里”的硬断言。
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

// ── 判据 2：派生事实形状被接受，与列形状等价 ────────────────────────────────────────
test("判据2 派生事实形状（{from,to,summary}，无 fromRound/cutRound/description）被接受且与列形状等价", () => {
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

// ── 判据 3：marker 被剥掉 ────────────────────────────────────────────────────────
test("判据3 description 里的 FOLD_SUMMARY_MARKER 段被剥掉，渲染结果不含 marker", () => {
  // marker 出现在描述**中间**：从 marker 起整段去掉，前缀保留。
  const mid = renderInputFromFoldRecords([{
    seq: 1,
    fromRound: 1,
    toRound: 2,
    description: `前缀内容 ${FOLD_SUMMARY_MARKER}尾部会被后续统计折误当摘要剥掉的部分`,
  }]);
  assert.equal(mid.folds.length, 1);
  assert.ok(!mid.folds[0].description.includes(FOLD_SUMMARY_MARKER),
    `剥离后不得含 marker，实测 ${JSON.stringify(mid.folds[0].description)}`);
  assert.equal(mid.folds[0].description, "前缀内容");

  // 机械摘要形状（marker 在开头）：剥完为空 ⇒ 保留空串（**不**跳过），走分组行，不渲染空壳。
  const mechanical = renderInputFromFoldRecords([{
    seq: 1,
    fromRound: 1,
    toRound: 5,
    description: `${FOLD_SUMMARY_MARKER}早期第 1–5 轮（共 5 轮）已折叠。工具足迹：exec×5。`,
  }]);
  assert.equal(mechanical.folds.length, 1, "剥完为空也不能丢这一折");
  assert.equal(mechanical.folds[0].description, "");

  // 过渲染器：输出既不含 marker，也不渲染 `第 a–b 轮：` 空壳，但这一折以分组行在场。
  const rendered = renderHistoryLayers({
    folds: mechanical.folds,
    contextWindowTokens: 40000,
  });
  assert.ok(!rendered.text.includes(FOLD_SUMMARY_MARKER), "渲染结果不得含 marker");
  assert.ok(!rendered.text.includes("第 1–5 轮：\n"), "不得渲染出 `第 a–b 轮：` 空壳");
  assert.ok(rendered.text.includes("第 1–5 轮 · 共 1 折"),
    `无正文的折必须由分组行兜住（每折恰好出现一次），实测 text=\n${rendered.text}`);
});

// ── 判据 4：没有 contextWindowTokens ⇒ 退回机械摘要（旧行为）──────────────────────
test("判据4 没有 contextWindowTokens ⇒ 消息流里是机械摘要（含 marker），无分层块", async () => {
  const { requests, foldRanges } = await runMechanical({ contextWindowTokens: undefined });

  assert.ok(foldRanges.length >= 1, `前置：本 run 必须真的折过，实测 ${foldRanges.length}`);
  // 至少有一发请求含机械摘要 marker（旧行为：兜底把机械摘要 prepend 进 head）。
  assert.ok(requests.some((h) => h.includes(FOLD_SUMMARY_MARKER)),
    "没有 contextWindowTokens ⇒ 兜底必须退回机械摘要（含 marker）");
});

// ── 判据 5：白板不重复 ────────────────────────────────────────────────────────────
test("判据5 每发请求 BOARD_MARKER ≤ 1，且带白板那发请求里白板文本本身在", async () => {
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
