// issue 261201-07 判据 A-D：拆轮取代机械兜底与安全层截断。
import { test } from "node:test";
import assert from "node:assert/strict";

// ── 判据 A：createSlidingWindowStrategy 不再从 src/ 任何模块导出 ──
test("判据A：createSlidingWindowStrategy 已从 src/index.js 移除", async () => {
  const mod = await import("../../src/index.js");
  assert.equal(
    mod.createSlidingWindowStrategy,
    undefined,
    "src/index.js 不得再导出 createSlidingWindowStrategy",
  );
});

test("判据A2：import sliding-window.js 抛 ERR_MODULE_NOT_FOUND", async () => {
  await assert.rejects(
    () => import("../../src/compact/sliding-window.js"),
    (err) => err.code === "ERR_MODULE_NOT_FOUND" || err.code === "ENOENT",
  );
});

// ── 判据 B：safeTruncateMessages 不再存在 ──
test("判据B：safeTruncateMessages 已从 budget.js 移除", async () => {
  const budget = await import("../../src/loop/budget.js");
  assert.equal(
    budget.safeTruncateMessages,
    undefined,
    "src/loop/budget.js 不得再导出 safeTruncateMessages",
  );
});

// ── 判据 C：单轮超大时引擎拆轮而不是丢消息 ──
test("判据C：拆轮后尾部内容仍在且 foldedPayload 有被折掉的部分", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");

  // 构造多条消息使保留区有多个事务（无 tool_use 的消息各自独立事务）
  // head = 第一条 user（被 groupIntoRounds 吃进 head）
  // rounds = 后续消息，各自一轮
  const bigText = "这是大量文本内容用于测试拆轮逻辑是否正常工作。".repeat(100);
  const messages = [
    { role: "user", content: "任务开始" },
    { role: "assistant", content: [{ type: "text", text: bigText }] },
    { role: "user", content: "中间消息" },
    { role: "assistant", content: [{ type: "text", text: bigText }] },
    { role: "user", content: "最后的消息必须保留在尾部" },
  ];

  const budgetTokens = 500;
  const result = await splitRoundForBudget({
    messages,
    budgetTokens,
    keepRatio: 0.5,
    summarizer: async () => "拆轮摘要内容",
  });

  assert.ok(result !== null, "拆轮应返回结果（不是 null）");

  // 尾部内容仍在：拆后 messages 的最后一条必须含尾部标记
  const lastMsg = result.messages[result.messages.length - 1];
  const lastText = typeof lastMsg.content === "string"
    ? lastMsg.content
    : (lastMsg.content?.[0]?.text ?? JSON.stringify(lastMsg.content));
  assert.ok(
    lastText.includes("最后") || lastText.includes("保留") || lastText.includes("尾部"),
    "尾部消息必须保留",
  );

  // foldedPayload 有被折掉的这部分（证明没静默丢失）
  assert.ok(
    result.foldedPayload.length > 0,
    "foldedPayload 不得为空——被拆掉的内容必须进账",
  );
});

// ── 判据 D：拆轮后 tokensAfter ≤ budgetTokens（能装下就该装下）──
test("判据D：拆轮后 tokensAfter ≤ budgetTokens", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");
  const { estimateMessageTokens } = await import("../../src/tokens.js");

  const bigText = "大量内容文本测试拆轮后能否装进预算。".repeat(100);
  const smallText = "小内容";
  const messages = [
    { role: "user", content: "任务" },
    { role: "assistant", content: [{ type: "text", text: bigText }] },
    { role: "user", content: [{ type: "text", text: bigText }] },
    { role: "assistant", content: [{ type: "text", text: smallText }] },
  ];

  const budgetTokens = 600;
  const result = await splitRoundForBudget({
    messages,
    budgetTokens,
    keepRatio: 0.5,
    summarizer: async () => "摘要",
  });

  assert.ok(result !== null, "应成功拆轮");

  const actualTokens = estimateMessageTokens(result.messages);
  assert.ok(
    actualTokens <= budgetTokens,
    `拆轮后实际 tokens=${actualTokens} 应 ≤ budget=${budgetTokens}`,
  );
  assert.ok(
    result.tokensAfter <= budgetTokens,
    `报告 tokensAfter=${result.tokensAfter} 应 ≤ budget=${budgetTokens}`,
  );
});
