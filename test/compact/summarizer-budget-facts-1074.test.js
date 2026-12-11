// issue #1074：摘要器超时失败时，把「这一发**实际生效**的超时 / 调用方按剩余预算传下去的值 /
// 实例侧的默认或显式上限 / 整折死线 / 已花」一路递进 `error.details`，让宿主不必去解析
// `fold summarizer timed out after 25ms` 这类报错文案。
// 全部零真实 LLM：provider 侧用假 chat（永不返回），策略侧用假 summarizer（直接抛错）。
import test from "node:test";
import assert from "node:assert/strict";

import { createFoldLlmStrategy, classifyFoldDegradeKind } from "../../src/compact/fold-llm.js";
import { createProviderSummarizer } from "../../src/compact/provider-summarizer.js";

function conversation() {
  return [
    { role: "user", content: "initial request" },
    { role: "assistant", content: [{ type: "text", text: "phase one" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
    { role: "assistant", content: [{ type: "text", text: "phase two" }] },
    { role: "user", content: [{ type: "text", text: "continue again" }] },
    { role: "assistant", content: [{ type: "text", text: "phase three" }] },
  ];
}

function keepalive() {
  // 摘要器超时用的定时器是 unref 的：测试里必须另留一个 handle，否则事件循环可能提前空转退出。
  const timer = setInterval(() => {}, 1000);
  return () => clearInterval(timer);
}

/** 假 summarizer：抛一个（可选）带内置摘要器戳记的超时错，并把收到的 input 记下来。 */
function stampedTimeoutSummarizer(stamp, seen) {
  return async (input) => {
    if (seen !== undefined) seen.push(input);
    const error = new Error("fold summarizer timed out after 7000ms");
    Object.assign(error, { code: "summarizer_timeout" }, stamp);
    throw error;
  };
}

test("#1074-① 内置摘要器超时：error 上带生效值 / per-call / 实例上限三个事实", async () => {
  const release = keepalive();
  try {
    const summarizer = createProviderSummarizer({
      chat: () => new Promise(() => {}), // 永不返回 ⇒ 只能由死线那一腿定型
      summarizerTimeoutMs: 25,
    });
    const error = await summarizer({ messages: conversation(), timeoutMs: 40 }).then(
      () => assert.fail("挂起的摘要调用必须按时失败"),
      (thrown) => thrown,
    );
    assert.equal(error.code, "summarizer_timeout");
    assert.equal(classifyFoldDegradeKind(error), "timeout");
    // 生效值：调用方要了 40 ms，实例侧上限 25 ms ⇒ 谁小谁赢 ⇒ 25。
    assert.equal(error.timeoutMs, 25);
    assert.equal(error.perCallTimeoutMs, 40);
    assert.equal(error.instanceTimeoutMs, 25);
    // 戳在错误对象上（不是只在文案里）⇒ 宿主不需要读文案。
    assert.match(error.message, /timed out after 25ms/u);
  } finally {
    release();
  }
});

test("#1074-② 实例上限宽、per-call 紧：生效值是 per-call，宿主显式上限仍然看得见", async () => {
  const release = keepalive();
  try {
    const summarizer = createProviderSummarizer({
      chat: () => new Promise(() => {}),
      summarizerTimeoutMs: 60000,
    });
    const error = await summarizer({ messages: conversation(), timeoutMs: 5000 }).then(
      () => assert.fail("挂起的摘要调用必须按时失败"),
      (thrown) => thrown,
    );
    assert.equal(error.code, "summarizer_timeout");
    assert.equal(error.timeoutMs, 5000, "生效值是 per-call 夹住之后的那个");
    assert.equal(error.perCallTimeoutMs, 5000);
    assert.equal(error.instanceTimeoutMs, 60000, "宿主显式上限不得被 per-call 掩盖");
    assert.ok(error.timeoutMs < error.instanceTimeoutMs, "生效 < 实例上限 ⇒ 是调用方那道夹住的");
  } finally {
    release();
  }
});

test("#1074-③ 策略层：摘要器带戳 ⇒ details 五个预算事实逐字相等", async () => {
  const strategy = createFoldLlmStrategy({
    summarizerBudgetMs: 30_000,
    summarizer: stampedTimeoutSummarizer({
      timeoutMs: 7000, perCallTimeoutMs: 7001, instanceTimeoutMs: 8000,
    }),
  });
  const error = await strategy.compact(conversation(), { keepRounds: 1 }).then(
    () => assert.fail("摘要器超时必须抛终局错误"),
    (thrown) => thrown,
  );
  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.errorCode, "summarizer_timeout", "包装码与根因码分层，本次改动不动口径");
  assert.equal(error.retryable, false);
  assert.equal(error.details.kind, "timeout");
  assert.equal(error.details.timeoutMs, 7000);
  assert.equal(error.details.perCallTimeoutMs, 7001);
  assert.equal(error.details.instanceTimeoutMs, 8000);
  assert.equal(error.details.budgetMs, 30000);
  assert.equal(typeof error.details.spentMs, "number");
  assert.ok(error.details.spentMs >= 0, `spentMs 必须 ≥ 0，实际 ${error.details.spentMs}`);
});

test("#1074-④ 策略层：摘要器不带戳 ⇒ 只有整折事实 + fold-llm 自己发出去的值", async () => {
  const seen = [];
  const strategy = createFoldLlmStrategy({
    summarizerBudgetMs: 30_000,
    summarizer: stampedTimeoutSummarizer({}, seen),
  });
  const error = await strategy.compact(conversation(), { keepRounds: 1 }).then(
    () => assert.fail("摘要器超时必须抛终局错误"),
    (thrown) => thrown,
  );
  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.details.kind, "timeout");
  assert.equal(error.details.budgetMs, 30000);
  assert.equal(typeof error.details.spentMs, "number");
  assert.ok(error.details.spentMs >= 0);
  // 生效值只有内置摘要器知道 ⇒ 它不戳就没有这个键，**绝不**拿调用方传下去的值冒充。
  assert.equal("timeoutMs" in error.details, false);
  assert.equal("instanceTimeoutMs" in error.details, false);
  // `perCallTimeoutMs` 退回 fold-llm 自己记下的那个值：与假 summarizer 收到的 input 对账。
  assert.ok(Number.isFinite(seen[0].timeoutMs) && seen[0].timeoutMs > 0);
  assert.ok(seen[0].timeoutMs <= 30000, "传下去的是剩余预算，不可能超过整折死线");
  assert.equal(error.details.perCallTimeoutMs, seen[0].timeoutMs);
});

// 分块滚动改写（`callSummarizerChunked`）是**输入超上界时的默认路径**，不覆盖就等于
// 只测了非分块那一半。
test("#1074-⑤ 分块路径：超时事实同样进 details（带戳用戳，不带戳用发出去的那个值）", async () => {
  const bulky = [];
  for (let i = 0; i < 12; i += 1) {
    bulky.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `step ${i} ` + "bravo ".repeat(20) }],
    });
  }
  const options = { maxSummarizerInputBytes: 400, summarizerBudgetMs: 30_000 };

  const stamped = [];
  const s1 = createFoldLlmStrategy({
    ...options,
    summarizer: stampedTimeoutSummarizer(
      { timeoutMs: 1200, perCallTimeoutMs: 1500, instanceTimeoutMs: 2000 },
      stamped,
    ),
  });
  const e1 = await s1.compact(bulky, { keepRounds: 1 }).then(
    () => assert.fail("分块摘要超时必须抛终局错误"),
    (thrown) => thrown,
  );
  assert.ok(stamped.length >= 1, "分块路径必须真调过摘要器");
  assert.equal(e1.code, "summarizer_failed");
  assert.equal(e1.details.kind, "timeout");
  assert.equal(e1.details.timeoutMs, 1200, "生效值只认摘要器戳回来的那个");
  assert.equal(e1.details.perCallTimeoutMs, 1500, "有戳时戳优先于 fold-llm 自己记的值");
  assert.equal(e1.details.instanceTimeoutMs, 2000);
  assert.equal(e1.details.budgetMs, 30000);
  assert.equal(typeof e1.details.spentMs, "number");

  const plain = [];
  const s2 = createFoldLlmStrategy({ ...options, summarizer: stampedTimeoutSummarizer({}, plain) });
  const e2 = await s2.compact(bulky, { keepRounds: 1 }).then(
    () => assert.fail("分块摘要超时必须抛终局错误"),
    (thrown) => thrown,
  );
  assert.equal("timeoutMs" in e2.details, false);
  assert.equal(e2.details.budgetMs, 30000);
  assert.ok(Number.isFinite(plain[0].timeoutMs) && plain[0].timeoutMs > 0);
  assert.equal(e2.details.perCallTimeoutMs, plain[0].timeoutMs, "分块路径也要记下发出去的超时");
});

// `spentMs` 的**零点**必须钉住：它得从整折死线建立那一刻算起，不是从「抛错那一刻」倒推 0。
// 让摘要器先挂 15 ms 再抛，若零点写错（例如取 catch 时刻），这里会得到 0 而不是 ≥ 10。
test("#1074-⑥ spentMs 从整折死线建立起算（不是从抛错那一刻）", async () => {
  const strategy = createFoldLlmStrategy({
    summarizerBudgetMs: 30_000,
    summarizer: async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      throw Object.assign(new Error("fold summarizer timed out after 7000ms"), {
        code: "summarizer_timeout",
        timeoutMs: 7000,
      });
    },
  });
  const error = await strategy.compact(conversation(), { keepRounds: 1 }).then(
    () => assert.fail("摘要器超时必须抛终局错误"),
    (thrown) => thrown,
  );
  assert.equal(error.details.kind, "timeout");
  assert.equal(error.details.budgetMs, 30000);
  assert.ok(
    error.details.spentMs >= 10,
    `spentMs 必须含死线建立起的那段耗时（≥10ms），实际 ${error.details.spentMs}`,
  );
  assert.ok(error.details.spentMs <= 30000, `spentMs 不可能超过整折死线，实际 ${error.details.spentMs}`);
});
