// memory-benchmark —— ADR-007 决策六：摘要保真度夹具
// 管道：构造含已知事实的长对话 → fold-statistical 确定性折叠
//      → 检查摘要足迹与被折原文的档案完整性（注：issue #1281 起引擎不再把 `foldedPayload`
//        写进轮记录，下文手工写入的是旧归档形状演示，现行机制把被折原文各自成 `messages` 行）。
//
// 这是发布前 E2E 集合中的确定性检查：不依赖模型是否使用笔记，
// 但仍读取 relay 配置，确保发布环境的配置入口可用。

import { createMemoryTranscriptStore } from "../src/index.js";
import { createFoldStatisticalStrategy } from "../test/helpers/fold-statistical-strategy.js";
import { loadRelayConfig } from "./exec-demo.js";

/** 植入的事实：特意不可猜，便于确认被折原文的归档（旧形状演示里写进 `foldedPayload`，现行机制则留在 `messages` 行）。 */
export const FACT = {
  keyword: "遥测服务告警阈值",
  text: "遥测服务的告警阈值定为 42.5%，这是 2026-08-20 评审会上定的，写进了运维手册第 7 节。",
};

const filler = (topic) =>
  `关于${topic}的讨论记录：这部分是填充上下文的历史讨论，内容足够长以便触发压缩。`.repeat(15);

const BENCHMARK_BUDGET_TOKENS = 600;
const BENCHMARK_KEEP_ROUNDS = 1;

/** 跑一次摘要保真度基准，返回 { result, store, runId, model }。 */
export async function runMemoryBenchmark() {
  const cfg = await loadRelayConfig();
  const store = createMemoryTranscriptStore();
  const runId = `memory-bench-${Date.now()}`;
  const strategy = createFoldStatisticalStrategy();
  const messages = [
    { role: "user", content: "先对齐一下运维背景：" + filler("发布流程") },
    {
      role: "assistant",
      content: [{
        type: "tool_use",
        id: "fact-1",
        name: "recordFact",
        input: { keyword: FACT.keyword },
      }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "fact-1",
        content: FACT.text,
      }],
    },
    { role: "assistant", content: "已记录该约定。" + filler("告警平台确认") },
    { role: "user", content: "继续补充监控面板的配置历史：" + filler("监控面板") },
    // #873 MIN_KEEP_ROUNDS=5：旧夹具仅 ~4 轮 < 保留下限 5 ⇒ fold 一轮不折，「应真发生折叠/至少一
    // 轮/token 降下来」全空转。补几轮纯文本填充历史（不带新 tool_use，足迹仍 recordFact×1），
    // 让历史长过 5 轮、最早的 FACT 轮被策略真折；budget/keepRounds 不动（1 ⇒ 5）。
    { role: "assistant", content: "面板已按阈值配好。" + filler("告警分发") },
    { role: "user", content: "再看回测与回滚预案：" + filler("回滚流程") },
    { role: "assistant", content: "回滚预案已归档。" + filler("发布审批") },
    { role: "user", content: "最后归档一份运维手册。" + filler("手册维护") },
  ];

  const result = await strategy.compact(messages, {
    budgetTokens: BENCHMARK_BUDGET_TOKENS,
    keepRounds: BENCHMARK_KEEP_ROUNDS,
  });
  // issue #1027 迁移：旧载体里「机械替代物」是 prependSummary 后拼到 messages 里，所以这里扫
  // `messages` 取带 marker 的那一块。新载体里不再 prepend，机械替代物只住在策略交回的
  // `result.foldSummary.text`（进账本）。重指：从这里取；保留旧 fallback，以便未迁移路径仍然可读到。
  const summary = result.foldSummary?.text ?? result.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => (
      block?.type === "text" && block.text.includes("【上下文折叠·v1·erix-9f6e2c】")
    ))?.text ?? "";
  const foldedRecord = {
    round: 1,
    roundKey: `${runId}:round:1`,
    messages: result.messages,
    folded: result.compacted,
    // 旧归档形状演示：issue #1281 起引擎不再把折叠副本写进轮记录（`foldedPayload` 停写），
    // 被折原文改各自成 `messages` 行、由账本永久保存。这里手工写入只为演示旧形状，不是引擎写点。
    foldedPayload: result.foldedPayload,
    foldedRoundRange: result.foldedRoundRange,
  };
  await store.appendRound(runId, {
    round: 0,
    roundKey: `${runId}:round:0`,
    messages,
    summary: "missing",
  });
  await store.appendRound(runId, foldedRecord);

  return {
    result: {
      strategy: strategy.name,
      budgetTokens: BENCHMARK_BUDGET_TOKENS,
      shouldCompact: strategy.shouldCompact(messages, BENCHMARK_BUDGET_TOKENS),
      compactionStats: [{
        compacted: result.compacted,
        foldedRounds: result.foldedRounds,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
      }],
      foldedSummary: summary,
      foldedPayload: result.foldedPayload,
    },
    store,
    runId,
    model: cfg.model,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { result, store, runId, model } = await runMemoryBenchmark();
  const folded = (await store.load(runId)).find((record) => record.folded);
  console.log(`model=${model} strategy=${result.strategy}`);
  console.log(`compacted=${result.compactionStats[0].compacted} foldedRounds=${result.compactionStats[0].foldedRounds}`);
  console.log(`foldedPayload=${folded?.foldedPayload?.length ?? 0} ${folded ? "✅ 演示手写的旧形状归档（非引擎写点，#1281 已停写）" : "❌ 缺少档案"}`);
}
