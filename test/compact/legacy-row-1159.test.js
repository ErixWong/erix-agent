// @ts-check
// issue #1159：`## 遗留` 节首行进 `【历史层·v1】` 行表（`遗留：…` 行）。
//
// 病根：`parseSummarizerMeta` 把 `描述：` 剥进 description、把 `## 遗留` 留在 body；
// 而 `rowLine` 用 `/## 遗留\n.../` 匹配 description ⇒ 恒 null。本格钉住端到端：模型写的
// `## 遗留` 首行必须真的出现在模型收到的历史层块里，并落进 `foldedFacts.legacy`。

import assert from "node:assert/strict";
import test from "node:test";

import { FOLDED_FACTS_RECORD_FIELD } from "../../src/compact/fold-summary-journal.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { runDirect } from "../helpers/run-direct.js";

const SUMMARY_ANCHOR = "整理成可继续工作的日志";
const LEGACY_LINE = "未验证 250000 这个边界";

function summaryWithLegacy() {
  return `标题：接通遗留行
描述：把 ## 遗留 接到行表
## 行动
改了 src/compact/history-render.js。
## 遗留
${LEGACY_LINE}
## 关键词
1159 legacy

白板：
## 约束
无`;
}

/** fake provider：主循环用工具轮撑上下文；识别摘要请求（含 promptGuide 首句）返回带 `## 遗留` 的摘要。 */
function makeProvider(requests) {
  let turns = 0;
  const chat = async (request) => {
    requests.push(request);
    const haystack = JSON.stringify(request?.messages ?? "");
    if (haystack.includes(SUMMARY_ANCHOR)) {
      return { content: [{ type: "text", text: summaryWithLegacy() }], stopReason: "end_turn" };
    }
    if (turns < 7) {
      turns += 1;
      return {
        content: [{ type: "tool_use", id: `tu_${turns}`, name: "exec", input: { command: `echo case-${turns}` } }],
        stopReason: "tool_use",
      };
    }
    return { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" };
  };
  const provider = { protocol: "fake", model: "fake-model", chat };
  provider.chatStream = (request) => chat(request);
  return provider;
}

test("#1159 折叠后 【历史层·v1】 行表渲染 `遗留：<## 遗留 首行>`，且 foldedFacts.legacy 落账", async () => {
  const requests = [];
  const store = createMemoryTranscriptStore();
  await runDirect({
    provider: makeProvider(requests),
    executeTool: async () => `tool output ${"z".repeat(400)}`,
    maxRounds: 8,
    completion: false,
    reflection: false,
    config: {
      folding: {
        context: {
          budgetTokens: 1300,
          keepRounds: 0,
        },
      },
    },
    store,
    runId: "1159-1",
    seed: `start ${"y".repeat(600)}`,
  });

  // 判据 1：模型真的收到了带 `遗留：<首行>` 的历史层块。
  const withHistory = requests
    .map((request) => JSON.stringify(request?.messages ?? ""))
    .filter((text) => text.includes("【历史层·v1】"));
  assert.ok(withHistory.length >= 1, "前置：必须有请求带着历史层块（否则判据是空断言）");
  const hit = withHistory.find((text) => text.includes(`遗留：${LEGACY_LINE}`));
  assert.ok(hit !== undefined,
    `历史层块里必须出现「遗留：${LEGACY_LINE}」；实测带历史层的请求片段：${withHistory[0].slice(0, 500)}`);

  // 判据 2：落账形状 —— 语义折的 foldedFacts.legacy 等于遗留首行。
  const records = await store.load("1159-1");
  const facts = records
    .map((record) => record?.[FOLDED_FACTS_RECORD_FIELD])
    .filter((value) => value !== undefined);
  const semantic = facts.filter((value) => value.origin === "semantic");
  assert.ok(semantic.length >= 1, "前置：必须有语义折（origin===semantic）");
  for (const value of semantic) {
    assert.equal(value.legacy, LEGACY_LINE,
      `foldedFacts.legacy 必须等于「## 遗留」首行，实测 ${JSON.stringify(value.legacy)}`);
  }
});

test("#1159 `## 遗留` 写「本折无具体事务」⇒ 不渲染遗留行、不带 legacy 键", async () => {
  const requests = [];
  const store = createMemoryTranscriptStore();
  const provider = makeProvider(requests);
  // 换成「无事务」摘要。
  const chat = provider.chat;
  provider.chat = async (request) => {
    const haystack = JSON.stringify(request?.messages ?? "");
    if (haystack.includes(SUMMARY_ANCHOR)) {
      return {
        content: [{ type: "text", text: "标题：无事务\n描述：这一折只是讨论\n## 行动\n只是讨论。\n## 遗留\n本折无具体事务\n## 关键词\n1159 none\n\n白板：\n## 约束\n无" }],
        stopReason: "end_turn",
      };
    }
    return chat(request);
  };
  provider.chatStream = (request) => provider.chat(request);

  await runDirect({
    provider,
    executeTool: async () => `tool output ${"z".repeat(400)}`,
    maxRounds: 8,
    completion: false,
    reflection: false,
    config: {
      folding: {
        context: {
          budgetTokens: 1300,
          keepRounds: 0,
        },
      },
    },
    store,
    runId: "1159-2",
    seed: `start ${"y".repeat(600)}`,
  });

  const withHistory = requests
    .map((request) => JSON.stringify(request?.messages ?? ""))
    .filter((text) => text.includes("【历史层·v1】"));
  assert.ok(withHistory.length >= 1, "前置：必须有请求带着历史层块");
  for (const text of withHistory) {
    assert.ok(!text.includes("遗留：本折无具体事务"), "「本折无具体事务」不得渲染成遗留行");
  }
  const records = await store.load("1159-2");
  const facts = records
    .map((record) => record?.[FOLDED_FACTS_RECORD_FIELD])
    .filter((value) => value !== undefined)
    .filter((value) => value.origin === "semantic");
  assert.ok(facts.length >= 1, "前置：必须有语义折");
  for (const value of facts) {
    assert.equal(Object.hasOwn(value, "legacy"), false, "无具体事务 ⇒ legacy 键缺席（无事实不写键）");
  }
});
