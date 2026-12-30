// @ts-check
// 261130-02：机械折叠策略退役（产品面）的两格新判据。
//
// 背景：`createFoldStatisticalStrategy` 是**确定性统计折叠**（零 LLM），在 src 里没有任何产品
// 消费者，只被测试当确定性夹具用。本单把它从产品面退役（搬进 `test/helpers/fold-statistical-strategy.js`），
// 产品折叠只保留 `fold-llm` 一条。这两格钉住退役后的**产品契约**：
//   格 1  包入口不再导出 `createFoldStatisticalStrategy`（机械折叠策略已从公开 API 摘除）。
//   格 2  产品**默认**折叠是 LLM：起一次真引擎 run（fake provider + 内存 store），不传任何策略，
//         让缺省的 `fold-llm` 摘要器至少被调一次 ⇒ 默认路径确实走 LLM 折叠，而非机械摘要。
//
// 零真实 LLM / 零网络 / 零 ~/.erix：摘要器请求由 fake provider 按 `system` 文案识别并计数。

import assert from "node:assert/strict";
import test from "node:test";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { runDirect } from "../helpers/run-direct.js";

// ── 格 1：包入口不再导出 createFoldStatisticalStrategy ────────────────────────────────
test("261130-02-① 包入口不再导出 createFoldStatisticalStrategy（机械折叠策略已退役）", async () => {
  const mod = await import("../../src/index.js");
  assert.ok(
    !("createFoldStatisticalStrategy" in mod),
    "机械折叠策略已从包入口退役：`createFoldStatisticalStrategy` 不得再出现在公开导出面上",
  );
});

// ── 格 3（#1289）：包入口不再导出导航记录族（机械折叠退役连带）─────────────────────
test("#1289 包入口不再导出 buildFoldNavigationRecord / mergeFoldNavigationRecords（BREAKING）", async () => {
  const mod = await import("../../src/index.js");
  for (const name of ["buildFoldNavigationRecord", "mergeFoldNavigationRecords"]) {
    assert.equal(
      name in mod,
      false,
      `${name} 已随 #1289 从包入口摘除，不应再出现在 src/index.js 的导出面上`,
    );
    assert.equal(mod[name], undefined, `${name} 的导出值应为 undefined`);
  }
});

// ── 格 2：产品默认折叠是 LLM（不传策略 ⇒ 缺省 fold-llm 摘要器至少被调一次）────────────
test("261130-02-② 不传策略时产品默认折叠走 LLM（缺省 fold-llm 摘要器被真实调用）", async () => {
  let summarizeCalls = 0;
  let toolIndex = 0;
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(request) {
      // 摘要器请求由 `createProviderSummarizer` 发出的固定 `system` 文案识别（引擎自发的折叠摘要那一发）。
      if (typeof request?.system === "string" && request.system.includes("你是对话历史压缩器")) {
        summarizeCalls += 1;
        return {
          content: [{ type: "text", text: `MECH-RETIRE-LLM-SUMMARY ${"summary word ".repeat(60)}` }],
          stopReason: "end_turn",
        };
      }
      // 其余都是模型轮：逐段 readFile，把上下文堆到超预算以触发折叠。
      const step = toolIndex++;
      return {
        content: [{
          type: "tool_use",
          id: `t${step}`,
          name: "readFile",
          input: { path: `docs/mod${step}.md` },
        }],
        stopReason: "tool_use",
      };
    },
    async chatStream(request) {
      return this.chat(request);
    },
  };

  const content = () => `MOD CONTENT ${"lorem ipsum dolor sit amet ".repeat(Math.ceil(700 / 27))}`;
  const runId = "mech-retire-default-llm-fold";
  const store = createMemoryTranscriptStore();

  await runDirect({
    provider,
    // 不传任何策略、也不传 summarizer：宿主侧完全默认 ⇒ 引擎注入内置 fold-llm（绑 run 的 provider summarizer）。
    seed: "Read every docs/mod*.md fully (one readFile each), then summarise.",
    executeTool: async () => content(),
    store,
    runId,
    config: {
      folding: {
        context: { budgetTokens: 2_500, keepRounds: 2 },
      },
      run: { maxRounds: 14, completion: false, outputHygiene: { limit: 300_000 } },
    },
  });

  assert.ok(
    summarizeCalls >= 1,
    `产品默认折叠必须是 LLM：缺省 fold-llm 摘要器至少被调一次（实际 ${summarizeCalls} 次）`,
  );
});
