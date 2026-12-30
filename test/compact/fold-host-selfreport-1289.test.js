import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "../helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { createFakeProvider } from "../helpers/fake-provider.js";

// issue #1289 判据（R1 / 范围③）：机械折叠替代物已整个删除。宿主自带策略对象折了轮次，
// 却既不自报 `foldSummary`、也不自报 `foldedSummaryText` ⇒ 引擎手里没有任何正文可入账。
// 照 #661「失败即终局」先例 fail-closed：抛错点名「未自报本折正文」，不再就地拼机械替代物。
// 本测能红：把 fail-closed 的 throw 去掉、退回旧的 `summarizeFoldedPayload` 机械兜底，即不抛错。

// 一个最小可折历史：一轮 user→assistant[tool_use]→tool_result，让策略有轮可折。
function seededProvider() {
  return createFakeProvider([
    {
      content: [{ type: "tool_use", id: "seed-1", name: "scan", input: { path: "src/a.js" } }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ]);
}

// 策略把整段历史折成一条替代消息、报了轮数与区间，但**不自报正文**（无 foldSummary / foldedSummaryText）。
function silentFoldingStrategy() {
  return {
    name: "silent-folding-strategy",
    shouldCompact: () => true,
    async compact(messages) {
      return {
        messages: [{ role: "user", content: [{ type: "text", text: "compacted context" }] }],
        compacted: true,
        foldedRounds: 1,
        foldedRoundRange: { from: 1, to: 1 },
        foldedPayload: messages.slice(0, 3),
        tokensBefore: 4000,
        tokensAfter: 120,
        // 故意不给 foldSummary / foldedSummaryText。
      };
    },
  };
}

test("#1289 宿主策略折轮却不自报正文 ⇒ fail-closed 抛「未自报本折正文」", async () => {
  await assert.rejects(
    runDirect({
      capabilities: { ports: { strategy: silentFoldingStrategy() }, hooks: { onObserverError: () => {} } },
      provider: seededProvider(),
      initialUserMessage: "开工",
      executeTool: async () => "done",
      store: createMemoryTranscriptStore(),
      runId: "1289-silent-strategy",
      // 预算放大：让只有策略那一折接手，不触发安全截断 fallback 再加折。
      config: { input: {}, folding: { context: { budgetTokens: 100_000, keepRounds: 4 } }, run: { completion: false } },
    }),
    /未自报本折正文[\s\S]*#1289[\s\S]*fail-closed/u,
    "策略折了轮次却没有自报正文 ⇒ 引擎必须 fail-closed 抛错，而不是回退机械替代物",
  );
});

test("#1289 反向锁：宿主策略自报了 foldSummary ⇒ 正常入账、不抛错", async () => {
  const store = createMemoryTranscriptStore();
  const strategy = {
    name: "self-reporting-strategy",
    shouldCompact: () => true,
    async compact(messages) {
      return {
        messages: [{ role: "user", content: [{ type: "text", text: "compacted context" }] }],
        compacted: true,
        foldedRounds: 1,
        foldedRoundRange: { from: 1, to: 1 },
        foldedPayload: messages.slice(0, 3),
        tokensBefore: 4000,
        tokensAfter: 120,
        foldSummary: { source: "strategy", strategy: "self-reporting-strategy", text: "本折自报正文（模型/host）" },
      };
    },
  };
  const result = await runDirect({
    capabilities: { ports: { strategy }, hooks: { onObserverError: () => {} } },
    provider: seededProvider(),
    initialUserMessage: "开工",
    executeTool: async () => "done",
    store,
    runId: "1289-self-report",
    config: { input: {}, folding: { context: { budgetTokens: 100_000, keepRounds: 4 } }, run: { completion: false } },
  });
  assert.notEqual(result.status, "failed", "自报了正文 ⇒ 不该因正文缺失而 fail-closed");
  // 自报正文确实进了账本的折叠事实（不是被机械替代物顶替）。
  const records = await store.load("1289-self-report");
  const folded = records.find((record) => record?.foldedFacts !== undefined);
  assert.ok(folded, "自报正文的那一折必须落 foldedFacts");
  assert.equal(folded.foldedFacts.text.includes("本折自报正文"), true,
    "折叠正文用的就是策略自报的那份正文");
});
