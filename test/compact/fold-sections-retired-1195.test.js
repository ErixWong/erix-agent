// @ts-check
// issue #1195 里程碑 3：摘要器裁掉 `## 行动` / `## 遗留` / `## 关键词` 三节 ⇒ 模型交回的摘要可能
// **一个小节都没有**（只有 `标题：` / `描述：` + 末尾白板）。本文件钉住这条新路径的解析与落地：
//   1. 无小节摘要：`body` 退到 `描述` 文本（trim 后非空才退），白板仍按最后一段切开；
//   2. 有小节时逐字保持旧行为（描述不重复进 body）；
//   3. 描述也缺 / 为空 ⇒ body 仍是空白（不编造内容）；
//   4. 无小节摘要跑完整折：`foldSummary.text`（= 落进 `foldedFacts.text` 的那份）非空，
//      且 `withRecoveryHint` / `enforceSummarySize` 对它不炸（恢复提示照旧追加）。

import assert from "node:assert/strict";
import test from "node:test";

import {
  createFoldLlmStrategy,
  parseSummarizerMeta,
} from "../../src/compact/fold-llm.js";
import { buildFoldedFacts } from "../../src/compact/fold-summary-journal.js";

function conversation() {
  return [
    { role: "user", content: "initial request" },
    { role: "assistant", content: [{ type: "text", text: "phase one" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
    { role: "assistant", content: [{ type: "text", text: "phase two" }] },
  ];
}

test("#1195-M3-1 无小节摘要：body 退到 `描述`，白板仍按最后一段切开", () => {
  const summary = [
    "标题：改完历史层预算",
    "描述：改了 src/compact/history-render.js 的 WINDOW_RATIO。",
    "",
    "白板：## 约束",
    "只改 src。",
  ].join("\n");
  const meta = parseSummarizerMeta(summary);
  assert.equal(meta.title, "改完历史层预算");
  assert.equal(meta.description, "改了 src/compact/history-render.js 的 WINDOW_RATIO。");
  assert.equal(meta.body, "改了 src/compact/history-render.js 的 WINDOW_RATIO。",
    "一个小节都没有 ⇒ body 退到描述文本（否则 foldedFacts.text 是空串）");
  assert.equal(meta.board, "## 约束\n只改 src。", "白板仍是整份输出的最后一段");
  // 退下来的 body 足以让 foldedFacts 真产出（不再返回 undefined）。
  assert.ok(buildFoldedFacts({ text: meta.body, source: "llm" }) !== undefined,
    "buildFoldedFacts 对无小节 summary 的退路必须产出事实行");
});

test("#1195-M3-2 有小节时逐字保持旧行为（描述不重复进 body）", () => {
  const summary = "标题：t\n描述：d\n## 旧节\n正文\n";
  const meta = parseSummarizerMeta(summary);
  assert.equal(meta.body, "## 旧节\n正文\n");
  assert.equal(meta.body.includes("d"), false, "有小节时描述不得重复进 body");
});

test("#1195-M3-3 描述也缺 / 为空 ⇒ body 仍是空白（不编造内容）", () => {
  const noDesc = parseSummarizerMeta("标题：只有标题\n");
  assert.equal(noDesc.body.trim(), "", "无描述可退 ⇒ body 保持空白");
  const emptyDesc = parseSummarizerMeta("标题：t\n描述：\n");
  assert.equal(emptyDesc.descriptionMissing, "empty-or-placeholder");
  assert.equal(emptyDesc.body.trim(), "", "空描述不可当退路");
});

test("#1195-M3-4 无小节摘要跑完整折：foldSummary.text 非空，恢复提示照旧追加", async () => {
  const summary = "标题：无小节摘要\n描述：改了 src/a.js，跑了 npm test 全绿。";
  const strategy = createFoldLlmStrategy({ summarizer: async () => summary });
  const result = await strategy.compact(conversation(), { keepRounds: 1 });
  assert.ok(result.foldSummary, "前置：这一折必须真折了");
  const text = result.foldSummary.text;
  assert.equal(typeof text, "string");
  assert.ok(text.includes("改了 src/a.js，跑了 npm test 全绿。"),
    `foldSummary.text 必须带上描述文本；实测 ${JSON.stringify(text)}`);
  assert.ok(text.includes("## 恢复提示"), "恢复提示仍由 withRecoveryHint 追加（无小节也不炸）");
  assert.equal(result.foldSummary.description, "改了 src/a.js，跑了 npm test 全绿。");
});
