// @ts-check
// issue #1177：`parseSummarizerMeta` 只认单行全角「描述：」，多行描述被截断、余行漏进 body；
// 半角冒号 / 粗体前缀则整条 descriptionMissing。
//
// 判据：
//   1. 多行描述（含换行 ≈500 token 段落）完整归入 description，body 零残留
//   2. 半角冒号 `描述:` / `标题:` 可解析
//   3. 粗体前缀 `**描述**：` / `**标题**：` 可解析
//   4. 旧格式（单行全角）向后兼容，行为不变
//   5. 描述段落止于下一个顶层锚点（`## ` / `白板：`）
//   6. 描述续行止于空行 / `## ` / `白板：` / `标题：` / `描述：`；preamble 正文不被吞
//   7. 多行描述超 500 token 的夹断（descriptionTruncated + estimateTokens ≤ 500）

import assert from "node:assert/strict";
import test from "node:test";

import { parseSummarizerMeta } from "../../src/compact/fold-llm.js";
import { estimateTokens } from "../../src/tokens.js";

test("#1177-1 多行描述完整解析，余行不漏进 body", () => {
  const input = [
    "标题：多行描述",
    "描述：第一行描述，含项目名与文件路径。",
    "第二行描述，含判据与具体动作。",
    "第三行描述，含验证结论。",
    "## 行动",
    "正文内容。",
  ].join("\n");
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.title, "多行描述");
  assert.equal(meta.description, "第一行描述，含项目名与文件路径。\n第二行描述，含判据与具体动作。\n第三行描述，含验证结论。");
  assert.ok(meta.body.includes("## 行动"));
  assert.ok(!meta.body.includes("第一行描述"), "body 不应残留描述首行");
  assert.ok(!meta.body.includes("第二行描述"), "body 不应残留描述余行");
  assert.ok(!meta.body.includes("第三行描述"), "body 不应残留描述余行");
});

test("#1177-2 多行描述完整保留（实测 ≈493 token，恰在 500 上限内，不截断余行）", () => {
  // 实测 ≈493 token 的 CJK 文本，拆成多行（验收范围：≤ 500 不触发夹断）
  const paragraphs = Array.from({ length: 6 }, (_, i) => `第${i + 1}段：${"测".repeat(45)}`);
  const desc = paragraphs.join("\n");
  const input = `标题：长描述\n描述：${desc}\n## 遗留\n无\n`;
  const meta = parseSummarizerMeta(input);
  assert.ok(meta.description !== undefined, "description 应被解析");
  assert.equal(meta.description, desc, "多行描述应逐字完整");
  assert.ok(!meta.body.includes("第1段"), "body 不应残留描述");
  assert.ok(!meta.body.includes("第6段"), "body 不应残留描述");
});

test("#1177-3 半角冒号 `描述:` / `标题:` 可解析", () => {
  const input = "标题: 半角标题\n描述: 半角描述\n## 行动\n正文。\n";
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.title, "半角标题");
  assert.equal(meta.description, "半角描述");
  assert.ok(meta.body.startsWith("## 行动"), "body 应从标题小节开始，零残留");
});

test("#1177-4 粗体前缀 `**描述**：` / `**标题**：` 可解析", () => {
  const input = "**标题**：粗体标题\n**描述**：粗体描述\n## 行动\n正文。\n";
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.title, "粗体标题");
  assert.equal(meta.description, "粗体描述");
  assert.ok(meta.body.startsWith("## 行动"), "body 应为纯正文，零残留");
});

test("#1177-5 粗体多行描述 + 半角冒号混用", () => {
  const input = "**标题**: 混用标题\n**描述**: 第一行\n第二行\n## 行动\n正文。\n";
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.title, "混用标题");
  assert.equal(meta.description, "第一行\n第二行");
  assert.ok(!meta.body.includes("第一行"), "body 不应残留描述");
});

test("#1177-6 旧格式单行全角描述向后兼容", () => {
  const input = "标题：旧标题\n描述：旧描述\n## 阶段\n正文内容\n";
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.title, "旧标题");
  assert.equal(meta.description, "旧描述");
  assert.equal(meta.body, "## 阶段\n正文内容\n");
  assert.ok(!("descriptionTruncated" in meta));
});

test("#1177-7 描述段落止于白板锚点（半角 `白板:` 也认）", () => {
  const input = "标题：带白板\n描述：描述第一行\n描述第二行\n白板:\n## 约束\n白板内容\n";
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.description, "描述第一行\n描述第二行");
  assert.ok(meta.board !== undefined && meta.board.includes("白板内容"), "白板应正常解析");
  // issue #1195：一份 `## ` 小节都没有 ⇒ body 退到描述文本（不再要求 body 为空）。
  assert.equal(meta.body, "描述第一行\n描述第二行", "无小节的摘要 body 退到描述");
});

test("#1177-8 空描述仍判 empty-or-placeholder", () => {
  const meta = parseSummarizerMeta("标题：空描述\n描述：\n## 行动\n正文\n");
  assert.equal(meta.descriptionMissing, "empty-or-placeholder");
});

test("#1177-9 空行终止描述：后跟的非 ## preamble 正文仍留在 body，不进 description", () => {
  const input = [
    "标题：带 preamble 的摘要",
    "描述：描述第一行。",
    "描述第二行。",
    "",
    "这是一段非 ## 的 preamble 正文。",
    "## 行动",
    "正文内容。",
  ].join("\n");
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.description, "描述第一行。\n描述第二行。", "描述应止于空行");
  assert.ok(meta.body.includes("这是一段非 ## 的 preamble 正文。"),
    "preamble 正文必须保留在 body");
  assert.ok(meta.body.includes("## 行动"), "正文章节不应被切掉");
  assert.ok(!meta.description.includes("preamble"), "preamble 正文不得并入 description");
  assert.ok(!meta.body.includes("描述第一行。"), "body 不应残留描述首行");
  assert.ok(!meta.body.includes("描述第二行。"), "body 不应残留描述续行");
});

test("#1177-10 描述续行里出现行首 `白板：`：描述止于该行，锚点从终止处扫，不切坏板", () => {
  const input = [
    "标题：白板续行",
    "描述：描述第一行。",
    "描述第二行。",
    "**白板**：这一行终止描述并按规则成为板锚点",
    "## 约束",
    "板内容",
  ].join("\n");
  const meta = parseSummarizerMeta(input);
  assert.equal(meta.description, "描述第一行。\n描述第二行。",
    "描述应止于行首白板锚点");
  assert.ok(meta.board !== undefined && meta.board.includes("板内容"),
    "白板应正常解析（从终止行开始）");
  // issue #1195：没有 `## ` 小节 ⇒ body 退到描述文本（可读替代物）。
  assert.equal(meta.body, "描述第一行。\n描述第二行。", "无小节的摘要 body 退到描述");
});

test("#1177-11 多行描述超 500 token 被夹断：descriptionTruncated: true 且 ≤ 500 token", () => {
  const paragraphs = Array.from({ length: 6 }, (_, i) => `第${i + 1}段：${"测".repeat(60)}`);
  const desc = paragraphs.join("\n");
  const descTokens = estimateTokens(desc);
  assert.ok(descTokens > 500, `前置：夹具应超过 500 token，实测 ${descTokens}`);
  const input = `标题：超长描述\n描述：${desc}\n## 遗留\n无\n`;
  const meta = parseSummarizerMeta(input);
  assert.ok(meta.description !== undefined, "description 应被解析");
  assert.equal(meta.descriptionTruncated, true, "应标记 descriptionTruncated");
  assert.ok(estimateTokens(meta.description) <= 500,
    `夹断后 estimateTokens 应 ≤ 500，实测 ${estimateTokens(meta.description)}`);
  assert.ok(!meta.body.includes("第1段"), "body 不应残留被夹断的描述");
});
