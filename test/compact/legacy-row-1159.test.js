// @ts-check
// issue #1159：`## 遗留` 节首行进 `【历史层·v1】` 行表（`遗留：…` 行）。
//
// 病根：`parseSummarizerMeta` 把 `描述：` 剥进 description、把 `## 遗留` 留在 body；
// 而 `rowLine` 用 `/## 遗留\n.../` 匹配 description ⇒ 恒 null。本格钉住端到端：模型写的
// `## 遗留` 首行必须真的出现在模型收到的历史层块里，并落进 `foldedFacts.legacy`。

import assert from "node:assert/strict";
import test from "node:test";

import { FOLDED_FACTS_RECORD_FIELD, buildFoldedFacts } from "../../src/compact/fold-summary-journal.js";
import { parseSummarizerMeta } from "../../src/compact/fold-llm.js";
import { foldRowToRenderInput } from "../../src/compact/history-block.js";
import { renderHistoryLayers } from "../../src/compact/history-render.js";
import { renderInputFromFoldRecords } from "../../src/compact/render-input.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { createFileTranscriptStore } from "../../src/store/file.js";
import { mergeFoldRecords } from "../../src/store/folds.js";
import { toFoldRecord } from "../../src/store/fold-record.js";
import { makeTmp } from "../helpers/tmp.js";
import { runDirect } from "../helpers/run-direct.js";

const SUMMARY_ANCHOR = "整理成可继续工作的日志";
const LEGACY_LINE = "未验证 250000 这个边界";

function summaryWithLegacy(legacyLine = LEGACY_LINE) {
  return `标题：接通遗留行
描述：把 ## 遗留 接到行表
## 行动
改了 src/compact/history-render.js。
## 遗留
${legacyLine}
## 关键词
1159 legacy

白板：
## 约束
无`;
}

/** fake provider：主循环用工具轮撑上下文；识别摘要请求（含 promptGuide 首句）返回带 `## 遗留` 的摘要。 */
function makeProvider(requests, legacyLine = LEGACY_LINE) {
  let turns = 0;
  const chat = async (request) => {
    requests.push(request);
    const haystack = JSON.stringify(request?.messages ?? "");
    if (haystack.includes(SUMMARY_ANCHOR)) {
      return { content: [{ type: "text", text: summaryWithLegacy(legacyLine) }], stopReason: "end_turn" };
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

// ─────────────── 单元格：parseSummarizerMeta 的边界（评审 blocker 1） ───────────────

test("#1159 parseSummarizerMeta：空 `## 遗留` 紧邻 `## 关键词` ⇒ 不把下一节标题当 legacy", () => {
  const meta = parseSummarizerMeta("标题：T\n描述：D\n## 行动\n做了\n## 遗留\n## 关键词\nk\n\n白板：\n");
  assert.equal(Object.hasOwn(meta, "legacy"), false,
    `空遗留节不得把「## 关键词」当 legacy 抽出来，实测 ${JSON.stringify(meta.legacy)}`);
});

test("#1159 parseSummarizerMeta：legacy 取首个非空行（跳过前导空行），超 200 字符按码点夹断", () => {
  const long = "遗".repeat(250);
  const meta = parseSummarizerMeta(`标题：T\n描述：D\n## 行动\n做了\n## 遗留\n\n  ${long}  \n## 关键词\nk`);
  assert.equal(meta.legacy, "遗".repeat(200), "legacy 必须是首个非空行且按 200 码点夹断");
});

test("#1159 parseSummarizerMeta：`本折无具体事务` ⇒ 无 legacy 键", () => {
  const meta = parseSummarizerMeta("标题：T\n描述：D\n## 行动\n做了\n## 遗留\n本折无具体事务\n## 关键词\nk");
  assert.equal(Object.hasOwn(meta, "legacy"), false);
});

// ─────────────── 九列通道往返（memory + file，评审 blocker 2） ───────────────

test("#1159 九列通道往返：legacy 经 toFoldRecord → appendFold → loadFolds → 合并 → 行表不丢（memory/file）", async () => {
  const facts = buildFoldedFacts({
    text: "累计正文",
    origin: "semantic",
    title: "接通遗留行",
    summary: "描述一行",
    legacy: LEGACY_LINE,
    foldId: "fold-1159-rt",
    seq: 1,
  });
  assert.ok(facts !== undefined, "前置：buildFoldedFacts 必须产出对象");
  const record = toFoldRecord(facts, { cutRound: 2, fromRound: 1, rounds: 2, createdAt: "2026-12-19T00:00:00.000Z" });
  assert.equal(record.legacy, LEGACY_LINE, "toFoldRecord 必须带 legacy 列");

  const stores = [["memory", createMemoryTranscriptStore()]];
  const dir = await makeTmp("erix-llm-kit-legacy-1159-");
  stores.push(["file", createFileTranscriptStore({ dir })]);

  for (const [name, store] of stores) {
    const runId = `1159-rt-${name}`;
    await store.appendFold(runId, record);
    const rows = await store.loadFolds(runId);
    assert.equal(rows[0]?.legacy, LEGACY_LINE, `${name}: loadFolds 读回的九列行必须带 legacy`);
    const merged = mergeFoldRecords({ channelRows: rows, roundFacts: [] });
    assert.equal(merged[0]?.legacy, LEGACY_LINE, `${name}: mergeFoldRecords 合并后 legacy 不丢`);
    const { folds } = renderInputFromFoldRecords(merged.map((row, index) => foldRowToRenderInput(row, index)));
    const { text } = renderHistoryLayers({ folds, contextWindowTokens: 200000 });
    assert.ok(text.includes(`遗留：${LEGACY_LINE}`), `${name}: 行表必须渲染遗留行，实测 ${JSON.stringify(text)}`);
  }
});

// ─────────────── resume 续跑后再折叠：旧折的 legacy 仍在请求里（评审 blocker 2） ───────────────

test("#1159 resume 续跑：旧折的 legacy 从账本/通道回放，新请求的历史层仍带遗留行", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "1159-resume";

  // 第一次 run：折叠一次，legacy 落账。
  await runDirect({
    provider: makeProvider([]),
    executeTool: async () => `tool output ${"z".repeat(400)}`,
    maxRounds: 8,
    completion: false,
    reflection: false,
    config: { folding: { context: { budgetTokens: 1300, keepRounds: 0 } } },
    store,
    runId,
    seed: `start ${"y".repeat(600)}`,
  });

  // 第二次 run：resume 同一 runId，再跑几轮。新折故意用**不同**的遗留文案，
  // 这样「旧折的 legacy 在 resume 后仍从账本/通道回放」才是可判的（同一个文案会被新折顶掉，
  // 单靠 `some(...)` 会假绿——第二轮复审 nit 1）。
  const NEW_LEGACY = "新折遗留 B";
  const requests = [];
  await runDirect({
    provider: makeProvider(requests, NEW_LEGACY),
    executeTool: async () => `tool output ${"w".repeat(400)}`,
    maxRounds: 8,
    completion: false,
    reflection: false,
    config: {
      run: { resume: true, runId },
      folding: { context: { budgetTokens: 1300, keepRounds: 0 } },
    },
    store,
  });

  const withHistory = requests
    .map((request) => JSON.stringify(request?.messages ?? ""))
    .filter((text) => text.includes("【历史层·v1】"));
  assert.ok(withHistory.length >= 1, "前置：resume 后的请求必须带历史层块");
  // 判据：resume 后**第一条**带历史层的请求（新折还没发生）就已经带旧折的遗留行。
  assert.ok(
    withHistory[0].includes(`遗留：${LEGACY_LINE}`),
    `resume 后的首条历史层块必须带旧折的遗留行；实测片段：${withHistory[0].slice(0, 500)}`,
  );
  // 新折若发生（它有不同文案），两条遗留行都在同一块里。
  const both = withHistory.find((text) => text.includes(`遗留：${NEW_LEGACY}`));
  if (both !== undefined) {
    assert.ok(both.includes(`遗留：${LEGACY_LINE}`), "新折发生后旧折的遗留行仍须在块里（不互相覆盖）");
  }
});
