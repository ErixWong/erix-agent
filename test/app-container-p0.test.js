import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import {
  KitError,
  classifyFetchException,
} from "../src/providers/errors.js";
import { createOpenAIProvider } from "../src/providers/openai.js";
import { createMockFetch } from "./helpers/mock-fetch.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

function successfulOpenAIResponse() {
  return {
    json: {
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    },
  };
}

function validProviderOptions(fetchImpl) {
  return {
    endpoint: "https://api.example.test",
    apiKey: "test-key",
    model: "test-model",
    fetchImpl,
  };
}

test("normalizes OpenAI endpoints with and without /v1", async () => {
  for (const endpoint of [
    "https://api.example.test",
    "https://api.example.test/",
    "https://api.example.test/v1",
    "https://api.example.test/v1/",
  ]) {
    const fetchImpl = createMockFetch([{
      json: { choices: [{ message: { content: "done" }, finish_reason: "stop" }] },
    }]);
    const provider = createOpenAIProvider({
      ...validProviderOptions(fetchImpl),
      endpoint,
    });

    await provider.chat({ system: "", messages: [] });
    assert.equal(fetchImpl.calls[0].url, "https://api.example.test/v1/chat/completions");
  }
});

test("fails fast for missing or non-string provider configuration without fetching", async () => {
  // issue #926：provider 矩阵从 2 收到 1（Anthropic 适配器已退役，库里只剩 OpenAI 一条线协议）。
  for (const [name, createProvider] of [
    ["OpenAI", createOpenAIProvider],
  ]) {
    for (const field of ["endpoint", "apiKey", "model"]) {
      let fetchCalls = 0;
      const fetchImpl = async () => {
        fetchCalls += 1;
        throw new Error("fetch must not be called");
      };
      const missing = validProviderOptions(fetchImpl);
      delete missing[field];

      assert.throws(
        () => createProvider(missing),
        (error) => error instanceof KitError
          && error.code === "provider_config"
          && error.message.includes(field),
      );

      const nonString = { ...validProviderOptions(fetchImpl), [field]: 42 };
      assert.throws(
        () => createProvider(nonString),
        (error) => error instanceof KitError
          && error.code === "provider_config"
          && error.message.includes(field),
      );
      assert.equal(fetchCalls, 0, `${name} ${field} validation fetched unexpectedly`);
    }
  }
});

// issue #926：这里原本有一格「Anthropic 缺省 max_tokens=4096」——它钉的是 Anthropic 适配器自己的
// 缺省值（OpenAI 侧只在显式配了 `maxOutputTokens` 时才发 `max_tokens`），适配器退役后该格无物可钉。
test("passes the configured max_tokens through direct and loop requests", async () => {
  const directFetch = createMockFetch([successfulOpenAIResponse()]);
  await createOpenAIProvider({
    ...validProviderOptions(directFetch),
    maxOutputTokens: 123,
  }).chat({ system: "", messages: [{ role: "user", content: "hello" }] });
  assert.equal(directFetch.calls[0].body.max_tokens, 123);

  const loopFetch = createMockFetch([successfulOpenAIResponse()]);
  const result = await runDirect({
    provider: createOpenAIProvider({
      ...validProviderOptions(loopFetch),
      maxOutputTokens: 123,
    }),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
  });
  assert.equal(result.finalText, "done");
  assert.equal(loopFetch.calls[0].body.max_tokens, 123);
});

test("classifies AbortError and aborted signals as non-retryable aborted errors", () => {
  const abortError = new Error("fetch aborted");
  abortError.name = "AbortError";
  const classified = classifyFetchException(abortError);
  assert.equal(classified.code, "aborted");
  assert.equal(classified.retryable, false);

  const controller = new AbortController();
  controller.abort(new Error("user stopped"));
  const signalClassified = classifyFetchException(new Error("fetch failed"), {
    signal: controller.signal,
  });
  assert.equal(signalClassified.code, "aborted");
  assert.equal(signalClassified.retryable, false);
});

test("does not retry a fetch AbortError during an OpenAI stream", async () => {
  const streamAbort = new Error("stream aborted");
  streamAbort.name = "AbortError";
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return {
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
          ));
          controller.error(streamAbort);
        },
      }),
    };
  };
  const sleeps = [];

  await assert.rejects(
    runDirect({
      provider: createOpenAIProvider(validProviderOptions(fetchImpl)),
      initialUserMessage: "hello",
      executeTool: async () => "unused",
      stream: true,
      config: { timing: { retry: { attempts: 3 } } },
      capabilities: { ports: { sleepImpl: async (ms) => sleeps.push(ms) } },
    }),
    (error) => error instanceof KitError
      && error.code === "aborted"
      && error.retryable === false,
  );
  assert.equal(fetchCalls, 1);
  assert.deepEqual(sleeps, []);
});

test("external abort remains the winning OpenAI stream failure", async () => {
  const controller = new AbortController();
  const reason = new Error("user stopped");
  const fetchImpl = async (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("fetch abort")), { once: true });
  });
  const provider = createOpenAIProvider({
    ...validProviderOptions(fetchImpl),
    requestTimeoutMs: 1000,
  });
  const run = provider.chatStream({
    system: "",
    messages: [{ role: "user", content: "hello" }],
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort(reason);

  await assert.rejects(run, (error) => error === reason);
});

test("returns truncated when max-token continuations are exhausted", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "one" }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "two" }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "three" }], stopReason: "max_tokens" },
    // #229：`config.run.maxTokenContinuations` 已退役 ⇒ 预算不可配，引擎内部默认 3。
    // 这一格钉的不变量（用尽 ⇒ truncated=true、下一轮拿到正文就收尾）还在，只是形状变了：
    // 四个截断响应（1 首发 + 3 续写）就是新的「最小用尽形状」。
    { content: [{ type: "text", text: "four" }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "write",
    executeTool: async () => "unused",
  });

  assert.equal(result.finalText, "cannot recover");
  assert.equal(result.rounds, 1);
  assert.equal(result.truncated, true);
  assert.equal(provider.requests.length, 5, "1 首发 + 3 续写（默认预算 3）+ 1 轮收尾");
});

test("includes the canonical response summary in onRound records", async () => {
  const records = [];
  const provider = createFakeProvider([
    {
      content: [
        { type: "text", text: "plan" },
        { type: "tool_use", id: "call-1", name: "write", input: { path: "x" } },
      ],
      stopReason: "tool_use",
      usage: { input_tokens: 2, output_tokens: 3 },
    },
    {
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 1 },
    },
  ]);

  await runDirect({
    provider,
    initialUserMessage: "write",
    executeTool: async () => "written",
    completion: false,
    capabilities: { hooks: { onRound: async (record) => records.push(record) } },
  });

  assert.equal(records.length, 2);
  // `tool_use` 块上多了一个引擎身份键 `erix.toolCallKey`（工单 261014 T1 / issue #284：
  // 同一调用的身份从流式片段一路带到块、结果、事件与投影，provider `id` 不改写）；
  // 其余字段逐字对账，不放宽。
  const round0Response = structuredClone(records[0].response);
  assert.match(round0Response.content[1].erix.toolCallKey, /^tc_[0-9a-f]{12}$/u);
  // T1 留的缺口（工单 261014 §5）：旧版本只匹配 key 的形状就把整块 `erix` 删掉，于是
  // 「块里多写了一件事实」与「值写错了」都看不见。先钉住块上 `erix` 的字段集合，再拿
  // 配对结果的 **值** 对账（停写后结果块只有 `erix.*`，没有顶层旧键）。
  assert.deepEqual(Object.keys(round0Response.content[1].erix).sort(), ["toolCallKey"],
    "tool_use 块上只该有身份键（轮号与耗时属于结果的事实）");
  const pairedResult = provider.requests[1].messages
    .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "call-1");
  assert.equal(pairedResult.erix.toolCallKey, round0Response.content[1].erix.toolCallKey,
    "同一次调用的结果沿用同一个身份键（值对账，不是只看形状）");
  assert.equal(pairedResult.erix.round, 1);
  assert.equal(pairedResult.erix.success, true);
  assert.equal(typeof pairedResult.erix.durationMs, "number");
  assert.deepEqual(
    Object.keys(pairedResult).filter((key) => !["type", "tool_use_id", "content"].includes(key)).sort(),
    ["erix"],
    "停写后结果块的顶层除了协议字段就只剩 `erix`（旧 `erixRound` 之类不得再现身）",
  );
  delete round0Response.content[1].erix;
  assert.deepEqual(round0Response, {
    content: [
      { type: "text", text: "plan" },
      { type: "tool_use", id: "call-1", name: "write", input: { path: "x" } },
    ],
    stopReason: "tool_use",
    usage: { input_tokens: 2, output_tokens: 3 },
  });
  // issue #1281（D8 剩余）：`textPreview` 已停写——轮记录不再带这一派生副本（正文在 `response.content`），
  // 新记录这一格恒为 undefined（同时钉住写点 0 命中）。
  assert.equal(records[0].textPreview, undefined);
  assert.equal(records[0].toolUses, 1);
  assert.deepEqual(records[1].response, {
    content: [{ type: "text", text: "done" }],
    stopReason: "end_turn",
    usage: { input_tokens: 4, output_tokens: 1 },
  });
  assert.equal(records[1].textPreview, undefined);
  assert.equal(records[1].toolUses, 0);
});

test("stall detection consecutive mode softens repeats and stops only after a streak", async (t) => {
  await t.test("nudges repeated identical calls, then the model turns and finishes", async () => {
    // window:2 consecutive → 需连续 3 次相同才首次 stalled（第3次时窗口满2）
    // 前 3 次 a1: 第3次 stalled → streak=1 → nudge 注入
    // 模型转向 b1 → 正常完成
    const provider = createFakeProvider([
      { content: [{ type: "tool_use", id: "a1", name: "write", input: { n: 1 } }], stopReason: "tool_use" },
      { content: [{ type: "tool_use", id: "a2", name: "write", input: { n: 1 } }], stopReason: "tool_use" },
      { content: [{ type: "tool_use", id: "a3", name: "write", input: { n: 1 } }], stopReason: "tool_use" },
      { content: [{ type: "tool_use", id: "b1", name: "write", input: { n: 2 } }], stopReason: "tool_use" },
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]);

    const result = await runDirect({
      provider,
      initialUserMessage: "repeat",
      executeTool: async () => "ok",
      completion: false,
      stallDetection: { window: 2, mode: "consecutive" },
    });
    assert.equal(result.termination.reason, "end_turn");
    assert.equal(result.truncated, false);
    // 第3次 a1 stalled → streak=1 → nudge 注入；第4次请求（b1 前）应含 nudge 文本
    const nudgeInjected = provider.requests.some((request) => (
      request.messages.some((message) => (
        Array.isArray(message.content)
        && message.content.some((block) => /疑似重复调用.*推进新步骤/.test(block.text ?? ""))
      ))
    ));
    assert.equal(nudgeInjected, true);
  });

  await t.test("stops normally after the stall streak limit", async () => {
    // window:2 consecutive：每 2 轮窗口满一次触发 stalled；streak 不清零（同签名继续）
    // round3 stalled(1) → nudge → round5 stalled(2) → nudge → round7 stalled(3) → stop
    const provider = createFakeProvider([{
      times: 9,
      content: [{ type: "tool_use", id: "call", name: "write", input: { n: 1 } }],
      stopReason: "tool_use",
    }]);

    const result = await runDirect({
      provider,
      initialUserMessage: "repeat",
      maxRounds: 9,
      executeTool: async () => "ok",
      completion: false,
      stallDetection: { window: 2, mode: "consecutive" },
    });
    assert.equal(result.termination.reason, "stall");
    assert.equal(result.truncated, true);
    assert.equal(provider.requests.length, 8);
  });

  await t.test("allows interleaved signatures", async () => {
    const provider = createFakeProvider([
      { content: [{ type: "tool_use", id: "a1", name: "write", input: { n: 1 } }], stopReason: "tool_use" },
      { content: [{ type: "tool_use", id: "b1", name: "write", input: { n: 2 } }], stopReason: "tool_use" },
      { content: [{ type: "tool_use", id: "a2", name: "write", input: { n: 1 } }], stopReason: "tool_use" },
      { content: [{ type: "tool_use", id: "b2", name: "write", input: { n: 2 } }], stopReason: "tool_use" },
      { content: [{ type: "tool_use", id: "a3", name: "write", input: { n: 1 } }], stopReason: "tool_use" },
      { content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" },
    ]);

    const result = await runDirect({
      provider,
      initialUserMessage: "interleave",
      executeTool: async () => "ok",
      maxRounds: 5,
      stallDetection: { window: 2, mode: "consecutive" },
    });
    assert.equal(result.rounds, 5);
    assert.equal(result.truncated, true);
    assert.equal(provider.requests.length, 6);
  });
});
