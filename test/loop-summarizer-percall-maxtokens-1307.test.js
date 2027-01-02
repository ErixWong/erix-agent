// @ts-check
// issue #1307：摘要器 wrapper 把**逐调用**输出预算覆盖成 run 级 `summaryMaxTokens`。
//
// 现象（`src/loop/orchestrator.js` 的 `compactionSummarizer.chat`）：请求体是
// `{...request, signal, ...(Number.isFinite(summaryMaxTokens) ? { maxTokens: summaryMaxTokens } : {})}`，
// 那个 `summaryMaxTokens` 只对 **run 级** `maxTokens` 与 `context.maxSummaryTokens` 取小，
// 而 `request.maxTokens` 是 `fold-llm` 分块滚动改写**逐块**算出的输出预算
// （`src/compact/provider-summarizer.js` 的 `perCallMaxTokens`，#1038 ② 才接进请求体）。
// spread 之后它被直接盖掉 ⇒ 逐块预算白算，模型仍按 run 级大预算写满再被剪回来
// （正是 #493 当初要关掉的「白烧」）。
//
// 修法（最小）：对 `request.maxTokens` 也取小；它缺席时逐字退回 `summaryMaxTokens`。
//
// 四格各钉一件事（缺一格就退回一个假绿）：
//   T1 钉被盖掉的那一条：分块滚动路径（逐调用预算 ≪ run 级 8000）⇒ 发出去的必须是逐调用那个。
//   T2 钉「两侧都取小」：run 级 `maxTokens` 比逐调用还小 ⇒ 发出去的必须是 run 级那个。
//   T3 钉缺省回落：**非分块单发**路径不传 `maxTokens` ⇒ 发出的必须是 `summaryMaxTokens`（逐字等于今天）。
//   T4 钉 #493 未被削弱：单发路径 + 显式 `maxSummaryTokens` < run `maxTokens` ⇒ 摘要预算赢。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS } from "../src/compact/rolling-fold.js";

/** `createProviderSummarizer` 的默认 system（`provider-summarizer.js` 未导出，与 `helpers/fake-provider.js` 同一份字面量）。 */
const SUMMARIZER_SYSTEM = "你是对话历史压缩器。只输出摘要正文，不要调用工具，不要寒暄。";

const TOOLS = [{ name: "echo", description: "回显输入", inputSchema: { type: "object" } }];

const METADATA = { contextWindowTokens: 200000, maxOutputTokens: 1024 };

/**
 * 跑一次真折叠的 run：主对话走 fake 脚本，摘要那一发由本格自己应答并**记账**。
 *
 * @param {{rounds: number, chars: number, budgetTokens: number, maxTokens: number,
 *   maxSummaryTokens?: number, keepRatio?: number, maxSummarizerInputBytes?: number, label: string}} cfg
 */
async function runFold(cfg) {
  const {
    label, rounds, chars, budgetTokens, maxTokens, maxSummaryTokens,
    keepRatio, maxSummarizerInputBytes,
  } = cfg;
  const script = [
    ...Array.from({ length: rounds }, (_unused, index) => ({
      content: [{
        type: "tool_use",
        id: `tu_${index + 1}`,
        name: "echo",
        input: { text: `R${index + 1}_` + "x".repeat(chars) },
      }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ];
  /** @type {any[]} */
  const summarizerRequests = [];
  const inner = createFakeProvider(script);
  const provider = {
    protocol: "fake",
    model: "fake-model",
    requests: inner.requests,
    async chat(request) {
      if (request?.system === SUMMARIZER_SYSTEM) {
        summarizerRequests.push(request);
        return {
          content: [{ type: "text", text: "## 行动\n" + "摘要正文段落。".repeat(30) }],
          stopReason: "end_turn",
        };
      }
      return inner.chat(request);
    },
    async chatStream(request) {
      return this.chat(request);
    },
  };
  const result = await runDirect({
    seed: "开始任务 TASKBRIEF_1307",
    provider,
    store: createMemoryTranscriptStore(),
    runId: `summarizer-maxtokens-1307-${label}`,
    tools: TOOLS,
    executeTool: async () => `ECHO:${"y".repeat(300)}`,
    completion: false,
    maxRounds: rounds + 8,
    wrapup: false,
    stallDetection: false,
    config: {
      run: { maxRounds: rounds + 8 },
      input: {},
      tuning: { maxTokens },
      folding: {
        context: {
          budgetTokens,
          ...(keepRatio === undefined ? {} : { keepRatio }),
          ...(maxSummaryTokens === undefined ? {} : { maxSummaryTokens }),
          ...(maxSummarizerInputBytes === undefined ? {} : { maxSummarizerInputBytes }),
        },
      },
      metadata: { modelMetadata: METADATA },
    },
  });
  const foldedRounds = (result.compactionStats ?? [])
    .filter((stat) => stat.foldedRounds > 0)
    .map((stat) => stat.foldedRounds);
  return {
    result,
    summarizerRequests,
    maxTokensSent: summarizerRequests.map((request) => request.maxTokens),
    foldedRounds,
  };
}

test("#1307 T1 分块滚动路径：发出去的 maxTokens 是逐调用预算，不是 run 级那个", async () => {
  const { summarizerRequests, maxTokensSent, foldedRounds } = await runFold({
    label: "t1",
    rounds: 10,
    chars: 12_000,
    budgetTokens: 30_000,
    maxTokens: 8_000,
    maxSummaryTokens: 8_000,
    maxSummarizerInputBytes: 20_000,
  });

  assert.ok(foldedRounds.length >= 1, `前提：本 run 必须真的折过，实测 ${JSON.stringify(foldedRounds)}`);
  assert.ok(summarizerRequests.length >= 1, "前提：必须真的发过摘要那一发");
  assert.ok(maxTokensSent.every((value) => Number.isFinite(value)),
    `每一发都必须带输出预算：${JSON.stringify(maxTokensSent)}`);
  assert.ok(maxTokensSent.every((value) => value <= ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS),
    `逐调用预算的硬上界是 ${ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS}，实测 ${JSON.stringify(maxTokensSent)}`);
  assert.ok(maxTokensSent.every((value) => value < 8_000),
    `必须小于 run 级 8000（被盖掉时恰好等于 8000），实测 ${JSON.stringify(maxTokensSent)}`);
  // 逐字钉住这一份夹具算出的逐调用预算（`rollingOutputBudget` 的输出）：修复前它是 8000。
  assert.deepEqual([...new Set(maxTokensSent)], [203],
    "本夹具的逐块输出预算是 203 ⇒ 发出去的必须是它（修复前被盖成 run 级 8000）");
});

test("#1307 T2 run 级 maxTokens 比逐调用还小 ⇒ 发出的仍是 run 级那个（两侧都取小）", async () => {
  const { maxTokensSent } = await runFold({
    label: "t2",
    rounds: 10,
    chars: 12_000,
    budgetTokens: 30_000,
    maxTokens: 150,
    maxSummaryTokens: 8_000,
    maxSummarizerInputBytes: 20_000,
  });

  assert.ok(maxTokensSent.length >= 1, "前提：必须真的发过摘要那一发");
  assert.deepEqual([...new Set(maxTokensSent)], [150],
    `run 级 150 是更小的那一侧，必须赢；实测 ${JSON.stringify(maxTokensSent)}`);
});

test("#1307 T3 非分块单发（不传逐调用 maxTokens）⇒ 逐字退回 summaryMaxTokens", async () => {
  const { summarizerRequests, maxTokensSent } = await runFold({
    label: "t3",
    rounds: 6,
    chars: 20_000,
    budgetTokens: 3_000,
    maxTokens: 8_000,
    maxSummaryTokens: 8_000,
  });

  assert.ok(summarizerRequests.length >= 1, "前提：必须真的发过摘要那一发");
  assert.deepEqual([...new Set(maxTokensSent)], [8_000],
    `逐调用缺席时必须仍是 min(run 8000, maxSummaryTokens 8000)=8000，实测 ${JSON.stringify(maxTokensSent)}`);
});

test("#1307 T4 单发路径 + 显式 maxSummaryTokens < run maxTokens ⇒ 摘要预算赢（#493 未削弱）", async () => {
  const { maxTokensSent } = await runFold({
    label: "t4",
    rounds: 6,
    chars: 20_000,
    budgetTokens: 3_000,
    maxTokens: 8_000,
    maxSummaryTokens: 900,
  });

  assert.ok(maxTokensSent.length >= 1, "前提：必须真的发过摘要那一发");
  assert.deepEqual([...new Set(maxTokensSent)], [900],
    `必须等于显式摘要预算 900，实测 ${JSON.stringify(maxTokensSent)}`);
});
