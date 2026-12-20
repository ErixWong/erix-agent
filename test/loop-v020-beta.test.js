import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";

test("restores a round snapshot and streams both attempts' fragments live", async () => {
  const text = [];
  const reasoning = [];
  const events = [];
  let calls = 0;
  const provider = {
    async chatStream(request) {
      calls += 1;
      if (calls === 1) request.messages[0].content[0].text = "mutated";
      request.onDelta?.("same");
      request.onReasoningDelta?.("thinking");
      if (calls === 1) {
        const error = new Error("connection reset");
        error.retryable = true;
        throw error;
      }
      assert.equal(request.messages[0].content[0].text, "hello");
      return {
        content: [{ type: "text", text: "same" }],
        stopReason: "end_turn",
      };
    },
  };

  const result = await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    stream: true,
    capabilities: {
      hooks: {
        onDelta: (delta) => text.push(delta),
        onReasoningDelta: (delta) => reasoning.push(delta),
        onEvent: (event) => events.push(event),
      },
      ports: { sleepImpl: async () => {} },
    },
    config: {
      timing: {
        retry: {
          attempts: 1,
          backoffBaseMs: 0,
        },
      },
    },
  });

  assert.equal(result.finalText, "same");
  // issue #1169：delta / reasoning_delta 永远实时派发——两次尝试的碎片都到达宿主。
  assert.deepEqual(text, ["same", "same"]);
  assert.deepEqual(reasoning, ["thinking", "thinking"]);
  assert.deepEqual(events.map((event) => event.type), [
    // issue #182：本用例不传模型元数据 → 启动期先落一条一次性预算元数据诊断事件，
    // 之后才是轮次事件（additive，不影响既有事件顺序）。
    "model_metadata_missing",
    "round_start",
    "attempt",
    "recovering",
    "attempt",
    "recovered",
    "round_end",
    // issue #165：run 终局追加一条 `run_outcome` 汇总记录（走既有 onEvent 通道，additive），
    // 既有事件顺序不变。
    "run_outcome",
  ]);
});

test("keeps a failed attempt's usage off every host channel", async () => {
  const usages = [];
  const usageEvents = [];
  let calls = 0;
  const provider = {
    async chatStream(request) {
      calls += 1;
      if (calls === 1) {
        request.onUsage?.({ input_tokens: 999, output_tokens: 999 });
        const error = new Error("connection reset");
        error.retryable = true;
        throw error;
      }
      request.onUsage?.({ input_tokens: 2, output_tokens: 1 });
      return {
        content: [{ type: "text", text: "same" }],
        stopReason: "end_turn",
      };
    },
  };

  const result = await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    stream: true,
    capabilities: {
      hooks: {
        onUsage: (usage) => usages.push(usage),
        onEvent: (event) => {
          if (event.type === "usage") usageEvents.push(event.usage);
        },
      },
      ports: { sleepImpl: async () => {} },
    },
    config: { timing: { retry: { attempts: 1, backoffBaseMs: 0 } } },
  });

  assert.deepEqual(usages, [{ input_tokens: 2, output_tokens: 1 }]);
  assert.deepEqual(usageEvents, [{ input_tokens: 2, output_tokens: 1 }]);
  assert.deepEqual(result.usage, { input_tokens: 2, output_tokens: 1 });
});

test("aborting during retry backoff stops without starting another provider attempt", async () => {
  const controller = new AbortController();
  let calls = 0;
  const provider = {
    async chat() {
      calls += 1;
      const error = new Error("temporary");
      error.retryable = true;
      throw error;
    },
  };
  const sleepImpl = (_delay, signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const run = runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    signal: controller.signal,
    config: { timing: { retry: { attempts: 3 } } },
    capabilities: { ports: { sleepImpl } },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort(new Error("user stopped"));

  await assert.rejects(run, (error) => error?.message === "user stopped");
  assert.equal(calls, 1);
});
