import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";

function createStreamingProvider(script) {
  const streamCalls = [];
  const steps = [...script];
  let index = 0;

  const nextResponse = () => {
    if (index >= steps.length) throw new Error("streaming provider script exhausted");
    const step = steps[index];
    index += 1;
    return step;
  };

  return {
    streamCalls,
    async chatStream(request) {
      streamCalls.push(request);
      const step = nextResponse();
      for (const chunk of step.deltas ?? []) {
        request.onDelta?.(chunk);
      }
      return step.response;
    },
  };
}

test("streams text deltas and keeps the batch loop result", async () => {
  const streamedChunks = [];
  const streamProvider = createStreamingProvider([{
    deltas: ["你", "好"],
    response: {
      content: [{ type: "text", text: "你好" }],
      stopReason: "end_turn",
      usage: {},
    },
  }]);
  const streamed = await runDirect({
    provider: streamProvider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    stream: true,
    capabilities: { hooks: { onDelta: (chunk) => streamedChunks.push(chunk) } },
  });

  const batchProvider = {
    async chat() {
      return {
        content: [{ type: "text", text: "你好" }],
        stopReason: "end_turn",
        usage: {},
      };
    },
  };
  const batch = await runDirect({
    provider: batchProvider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
  });

  assert.deepEqual(streamedChunks, ["你", "好"]);
  assert.equal(streamed.finalText, batch.finalText);
  assert.equal(streamed.rounds, batch.rounds);
  assert.equal(streamProvider.streamCalls.length, 1);
});

test("passes deltas through before chatStream returns when retry is disabled", async () => {
  const order = [];
  const provider = {
    async chatStream(request) {
      order.push("chatStream:start");
      for (const chunk of ["你", "好"]) {
        request.onDelta?.(chunk);
        order.push(`provider:delta:${chunk}`);
      }
      order.push("chatStream:return");
      return {
        content: [{ type: "text", text: "你好" }],
        stopReason: "end_turn",
      };
    },
  };

  await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    stream: true,
    capabilities: { hooks: { onDelta: (chunk) => order.push(`onDelta:${chunk}`) } },
  });

  assert.deepEqual(order, [
    "chatStream:start",
    "onDelta:你",
    "provider:delta:你",
    "onDelta:好",
    "provider:delta:好",
    "chatStream:return",
  ]);
});

test("isolates streaming observer failures from a successful provider call", async () => {
  const reported = [];
  const events = [];
  let calls = 0;
  const provider = {
    async chatStream(request) {
      calls += 1;
      request.onDelta?.("hello");
      request.onUsage?.({ input_tokens: 2, output_tokens: 1 });
      return {
        content: [{ type: "text", text: "done" }],
        stopReason: "end_turn",
      };
    },
  };

  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    stream: true,
    capabilities: {
      hooks: {
        onDelta: () => {
          throw new Error("delta observer failed");
        },
        onUsage: () => {
          throw new Error("usage observer failed");
        },
        onEvent: (event) => events.push(event),
        onObserverError: (error) => reported.push(error.message),
      },
      ports: { sleepImpl: async () => {} },
    },
    config: { timing: { retry: { attempts: 1, backoffBaseMs: 0 } } },
  });

  assert.equal(result.finalText, "done");
  assert.equal(result.usage.input_tokens, 2);
  assert.equal(calls, 1);
  assert.deepEqual(reported, ["delta observer failed", "usage observer failed"]);
  assert.deepEqual(events.filter((event) => event.type === "usage"), [{
    type: "usage",
    round: 1,
    usage: { input_tokens: 2, output_tokens: 1 },
  }]);
});

test("isolates streaming observer failures while flushing a retried attempt", async () => {
  let calls = 0;
  const reported = [];
  const provider = {
    async chatStream(request) {
      calls += 1;
      request.onDelta?.(calls === 1 ? "discarded" : "kept");
      if (calls === 1) {
        const error = new Error("temporary provider failure");
        error.retryable = true;
        throw error;
      }
      return {
        content: [{ type: "text", text: "done" }],
        stopReason: "end_turn",
      };
    },
  };

  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    stream: true,
    capabilities: {
      hooks: {
        onDelta: () => {
          throw new Error("queued observer failed");
        },
        onObserverError: (error) => reported.push(error.message),
      },
      ports: { sleepImpl: async () => {} },
    },
    config: { timing: { retry: { attempts: 1, backoffBaseMs: 0 } } },
  });

  assert.equal(result.finalText, "done");
  assert.equal(calls, 2);
  // issue #1169：流式 delta 现在两次尝试都实时派发，因此观察者抛错被隔离两次（run 不受影响）。
  assert.deepEqual(reported, ["queued observer failed", "queued observer failed"]);
});

test("keeps streaming functional when observer error reporting is not configured", async () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const result = await runDirect({
      provider: {
        async chatStream(request) {
          request.onDelta?.("done");
          return {
            content: [{ type: "text", text: "done" }],
            stopReason: "end_turn",
          };
        },
      },
      initialUserMessage: "task",
      executeTool: async () => "unused",
      stream: true,
      capabilities: {
        hooks: {
          onDelta: () => {
            throw new Error("unhandled observer failed");
          },
        },
      },
    });

    assert.equal(result.finalText, "done");
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], "Observer callback error:");
    assert.equal(logged[0][1].message, "unhandled observer failed");
  } finally {
    console.error = originalError;
  }
});

test("streams deltas live even when retry is enabled", async () => {
  const order = [];
  const events = [];
  let calls = 0;
  const provider = {
    async chatStream(request) {
      calls += 1;
      order.push(`chatStream:start:${calls}`);
      request.onDelta?.(calls === 1 ? "失败" : "成功");
      order.push(`chatStream:return:${calls}`);
      if (calls === 1) {
        const error = new Error("connection reset");
        error.retryable = true;
        throw error;
      }
      return {
        content: [{ type: "text", text: "成功" }],
        stopReason: "end_turn",
      };
    },
  };

  await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    stream: true,
    capabilities: {
      hooks: {
        onDelta: (chunk) => order.push(`onDelta:${chunk}`),
        onEvent: (event) => events.push(event),
      },
      ports: { sleepImpl: async () => {} },
    },
    config: { timing: { retry: { attempts: 1, backoffBaseMs: 0 } } },
  });

  assert.deepEqual(order, [
    "chatStream:start:1",
    "onDelta:失败",
    "chatStream:return:1",
    "chatStream:start:2",
    "onDelta:成功",
    "chatStream:return:2",
  ]);
  assert.ok(events.some((event) => event.type === "recovering"));
});

test("streams tool-loop responses while executing tools normally", async () => {
  const streamedChunks = [];
  const executed = [];
  const provider = createStreamingProvider([
    {
      response: {
        content: [{
          type: "tool_use",
          id: "call-1",
          name: "lookup",
          input: { key: "x" },
        }],
        stopReason: "tool_use",
        usage: {},
      },
    },
    {
      deltas: ["你", "好"],
      response: {
        content: [{ type: "text", text: "你好" }],
        stopReason: "end_turn",
        usage: {},
      },
    },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "find x",
    executeTool: async ({ name, input }) => {
      executed.push({ name, input });
      return "found";
    },
    completion: false,
    stream: true,
    capabilities: { hooks: { onDelta: (chunk) => streamedChunks.push(chunk) } },
  });

  assert.equal(result.finalText, "你好");
  assert.equal(result.rounds, 2);
  assert.equal(provider.streamCalls.length, 2);
  assert.deepEqual(streamedChunks, ["你", "好"]);
  assert.deepEqual(executed, [{ name: "lookup", input: { key: "x" } }]);
});

test("falls back to chat when streaming is unavailable", async () => {
  const calls = [];
  const provider = {
    async chat(request) {
      calls.push(request);
      return {
        content: [{ type: "text", text: "批式回复" }],
        stopReason: "end_turn",
        usage: {},
      };
    },
  };

  const result = await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    stream: true,
  });

  assert.equal(result.finalText, "批式回复");
  assert.equal(result.rounds, 1);
  assert.equal(calls.length, 1);
});

test("does not stream unless explicitly enabled", async () => {
  const provider = createStreamingProvider([{
    deltas: ["批式"],
    response: {
      content: [{ type: "text", text: "批式" }],
      stopReason: "end_turn",
      usage: {},
    },
  }]);
  const batchCalls = [];
  provider.chat = async () => {
    batchCalls.push(true);
    return {
      content: [{ type: "text", text: "批式" }],
      stopReason: "end_turn",
      usage: {},
    };
  };

  const result = await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
  });

  assert.equal(result.finalText, "批式");
  assert.equal(provider.streamCalls.length, 0);
  assert.equal(batchCalls.length, 1);
});
