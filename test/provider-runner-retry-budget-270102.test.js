import assert from "node:assert/strict";
import test from "node:test";
// issue #1340（代号 270102-04）：上游请求超时重试必须受 run 剩余预算约束。
// 复现的真实缺陷：宿主下发 retry.attempts=2 ⇒ 一发请求最多 3 次尝试；每次 provider 超时 300s，
// 但重试循环原本不看 run 剩余时间 ⇒ 剩余不足时仍照烧满 3 次，整条 run 白跑后判 failed/timeout。
// 现判据：providerContext 透来 remainingMs()，重试前若剩余 <=0（步骤 2）或剩余 < 这一发已花时长
// （步骤 3）就不再发起下一次尝试，错误原样抛出。
import { callProvider } from "../src/loop/provider-runner.js";

function makeContext({ remainingMs, chat } = {}) {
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
    backoffBaseMs: 0,
    backoffMaxMs: 0,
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
  // 剩余恒为 1ms，但每次尝试都实打实花 > 1ms ⇒ 步骤 3 判据（剩余 < attemptElapsedMs）触发。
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
