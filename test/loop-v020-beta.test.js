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

test("streams tool-call fragments live across attempts and keeps toolCallKey isolated per attempt", async () => {
  const fragments = [];
  const records = [];
  let calls = 0;
  const provider = {
    async chatStream(request) {
      calls += 1;
      if (calls === 1) {
        request.onToolCall?.({ id: "call-1", name: "work", input: {} });
        const error = new Error("connection reset");
        error.retryable = true;
        throw error;
      }
      if (calls === 2) {
        request.onToolCall?.({ id: "call-1", name: "work", input: {} });
        return {
          content: [{ type: "tool_use", id: "call-1", name: "work", input: {} }],
          stopReason: "tool_use",
        };
      }
      return { content: [{ type: "text", text: "done" }], stopReason: "end_turn" };
    },
  };

  await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    stream: true,
    completion: false,
    capabilities: {
      hooks: {
        onToolCall: (fragment) => fragments.push(fragment),
        onRound: async (record) => records.push(record),
      },
      ports: { sleepImpl: async () => {} },
    },
    config: { timing: { retry: { attempts: 1, backoffBaseMs: 0 } } },
  });

  // issue #1169：tool_call 碎片与 delta 同口径——失败尝试的也实时到达宿主。
  assert.equal(fragments.length, 2, "两次尝试的流式工具片段都要到达宿主");
  assert.match(fragments[0].toolCallKey, /^tc_[0-9a-f]{12}$/u);
  assert.match(fragments[1].toolCallKey, /^tc_[0-9a-f]{12}$/u);
  assert.notEqual(fragments[0].toolCallKey, fragments[1].toolCallKey,
    "失败的 attempt 与新 attempt 不共用身份键（宿主按 recovering 清掉旧卡片）");
  const block = records[0].response.content.find((entry) => entry.type === "tool_use");
  assert.equal(block.erix.toolCallKey, fragments[1].toolCallKey,
    "成功 attempt 的片段键与 tool_use 块同值（同一个 key 走完片段→块）");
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
