import assert from "node:assert/strict";
import test from "node:test";
// issue #1340（代号 270102-04）：上游请求超时重试必须受 run 剩余预算约束。
// 复现的真实缺陷：宿主下发 retry.attempts=2 ⇒ 一发请求最多 3 次尝试；每次 provider 超时 300s，
// 但重试循环原本不看 run 剩余时间 ⇒ 剩余不足时仍照烧满 3 次，整条 run 白跑后判 failed/timeout。
// 现判据：providerContext 透来 remainingMs()，重试前依次判（`remainingMs` 缺席/非有限时全部跳过、
// 保持向后兼容）：剩余 <= 0、剩余 <= 退避 delay、剩余 - delay < 这一发已花时长 ⇒ 起手抛错；
// 另外把每一发请求的 signal 封顶到剩余预算（AbortSignal.timeout），超时抛无 retryable 的 AbortError。
import { callProvider } from "../src/loop/provider-runner.js";

function makeContext({ remainingMs, chat, backoffBaseMs = 0, backoffMaxMs = 0 } = {}) {
  const ctx = {
    provider: { chat },
    mainSystem: "stable system",
    messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
    ],
    signal: undefined,
    stream: false,
    retryOptions: {},
    retryAttempts: 2,
    backoffBaseMs,
    backoffMaxMs,
    emitEvent() {},
    reportObserverError() {},
    awaitWithAbort: (promise) => promise,
    waitForRetry: async () => {},
    estimateMessageTokens: () => 1,
    finalText: "",
    usage: { input_tokens: 0, output_tokens: 0 },
    latestApiInputTokens: undefined,
    latestApiEstimatedTokens: undefined,
    roundStopReason: undefined,
  };
  // 向后兼容：`remainingMs` 缺席时 ctx 上不该凭空出现该格。
  if (remainingMs !== undefined) ctx.remainingMs = remainingMs;
  return ctx;
}

function makeTimeoutThrower(counter) {
  return async () => {
    counter.calls += 1;
    const error = new Error("Request timed out");
    error.retryable = true;
    throw error;
  };
}

test("issue #1340: 剩余预算为负时不再起下一次尝试（只调 1 次，原样抛错）", async () => {
  const counter = { calls: 0 };
  const ctx = makeContext({ remainingMs: () => -1, chat: makeTimeoutThrower(counter) });
  await assert.rejects(() => callProvider(ctx), (e) => e.message === "Request timed out");
  assert.equal(counter.calls, 1);
});

test("issue #1340: 剩余预算充足时照旧重试满 3 次（retryAttempts=2 ⇒ 3 次尝试）", async () => {
  const counter = { calls: 0 };
  const ctx = makeContext({ remainingMs: () => 1_000_000, chat: makeTimeoutThrower(counter) });
  await assert.rejects(() => callProvider(ctx), (e) => e.message === "Request timed out");
  assert.equal(counter.calls, 3);
});

test("issue #1340: remainingMs 缺席时保持向后兼容，照旧重试满 3 次", async () => {
  const counter = { calls: 0 };
  const ctx = makeContext({ chat: makeTimeoutThrower(counter) });
  assert.ok(!("remainingMs" in ctx));
  await assert.rejects(() => callProvider(ctx), (e) => e.message === "Request timed out");
  assert.equal(counter.calls, 3);
});

test("issue #1340: 剩余预算撑不起下一发（0<剩余<这一发已花时长）时收手，只调 1 次", async () => {
  const counter = { calls: 0 };
  // 剩余恒为 1ms，但每次尝试都实打实花 > 1ms ⇒ 判据（剩余 - delay < attemptElapsedMs，delay=0）触发。
  const ctx = makeContext({ remainingMs: () => 1, chat: async () => {
    counter.calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    const e = new Error("Request timed out");
    e.retryable = true;
    throw e;
  } });
  await assert.rejects(() => callProvider(ctx), (e) => e.message === "Request timed out");
  assert.equal(counter.calls, 1);
});

// —— 以下三条覆盖评审 blocking：判据要计入退避 delay，并把下一次尝试封顶到剩余预算。——

test("issue #1340(评审): 快速失败但剩余撑不起退避（剩余 20ms < delay 1500ms）⇒ 只调 1 次", async () => {
  const counter = { calls: 0 };
  // 一次快速可重试失败（耗时 ~0ms）：旧判据 `20 > 0` 会放行 ⇒ 先等 1500ms 退避再烧一发。
  // 新判据 `remaining <= delay`（20 <= 1500）直接收手。
  const ctx = makeContext({
    remainingMs: () => 20,
    backoffBaseMs: 1500,
    backoffMaxMs: 30_000,
    chat: makeTimeoutThrower(counter),
  });
  await assert.rejects(() => callProvider(ctx), (e) => e.message === "Request timed out");
  assert.equal(counter.calls, 1);
});

test("issue #1340(评审): 剩余够退避但退避后撑不起一次尝试 ⇒ 只调 1 次", async () => {
  const counter = { calls: 0 };
  // delay=min(40·2^0,30000)=40；remaining=100>delay ⇒ 退避本身等得起。
  // 但这一发已花 ~80ms，退避后仅剩 100-40=60ms < 80ms ⇒ `remaining - delay < attemptElapsedMs` 触发。
  const ctx = makeContext({
    remainingMs: () => 100,
    backoffBaseMs: 40,
    backoffMaxMs: 30_000,
    chat: async () => {
      counter.calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      const e = new Error("Request timed out");
      e.retryable = true;
      throw e;
    },
  });
  await assert.rejects(() => callProvider(ctx), (e) => e.message === "Request timed out");
  assert.equal(counter.calls, 1);
});

test("issue #1340(评审): 剩余预算封顶下一次尝试（chat 永挂也应在 ~30ms reject）", { timeout: 2000 }, async () => {
  const counter = { calls: 0 };
  // 无退避（backoffBaseMs=0）；provider 永远 pending，只认 signal ⇒ 请求 signal 被封顶到 remaining=30ms，
  // 到点 AbortSignal.timeout 触发 ⇒ chat 抛无 retryable 的 AbortError ⇒ callProvider 在 ~30ms reject、不再重试。
  const ctx = makeContext({
    remainingMs: () => 30,
    backoffBaseMs: 0,
    chat: (request) => {
      counter.calls += 1;
      return new Promise((_resolve, reject) => {
        const signal = request?.signal;
        // AbortSignal.timeout 的定时器是 unref 的，孤立测试里没有其它 ref'd 句柄会撑住事件循环，
        // 30ms 定时器根本不会触发就被判 pending。这里加一个 ref'd keep-alive，让该超时定时器能真的响。
        const keepAlive = setInterval(() => {}, 20);
        const abort = () => {
          clearInterval(keepAlive);
          reject(Object.assign(
            new Error("The operation was aborted due to timeout"),
            { name: "AbortError" },
          ));
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    },
  });
  const started = Date.now();
  await assert.rejects(() => callProvider(ctx), (e) => e.name === "AbortError");
  assert.equal(counter.calls, 1);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 25 && elapsed < 1000, `期望 ~30ms reject，实测 ${elapsed}ms`);
});

test("issue #1340(二轮): 预算不足 throw 前先把失败 attempt 对 ctx 的改动回滚到快照", async () => {
  const counter = { calls: 0 };
  const ctx = makeContext({ remainingMs: () => -1, chat: async () => {
    counter.calls += 1;
    // attempt 内污染共享 ctx：push 一条消息 + 改 finalText / usage / roundStopReason。
    ctx.messages.push({ role: "assistant", content: [{ type: "text", text: "dirty" }] });
    ctx.finalText = "dirty final";
    ctx.usage.input_tokens = 999;
    ctx.roundStopReason = "tool_use";
    const e = new Error("Request timed out");
    e.retryable = true;
    throw e;
  } });
  await assert.rejects(() => callProvider(ctx), (e) => e.message === "Request timed out");
  assert.equal(counter.calls, 1);
  // 回滚：预算判据在恢复之后才 throw ⇒ ctx 回到调用前快照值，失败 attempt 的脏改动被抹掉。
  assert.equal(ctx.messages.length, 1);
  assert.equal(ctx.messages[0]?.content?.[0]?.text, "first");
  assert.ok(!ctx.messages.some((m) => JSON.stringify(m).includes("dirty")));
  assert.equal(ctx.finalText, "");
  assert.equal(ctx.usage.input_tokens, 0);
  assert.equal(ctx.roundStopReason, undefined);
});
