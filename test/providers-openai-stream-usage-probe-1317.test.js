// @ts-check
// issue #1317 —— 缺 usage 的探测失败会丢弃已经组装好的流结果。
//
// 病根（`src/providers/openai.js` 的 `chatStream`）：流跑完之后、返回 canonical response **之前**，
// 有一句没有兜底的 `lastUsage = await probeStreamUsage(req)`（补一发 `maxTokens:1` 的非流式请求，
// 去问推理模型要 usage）。它 `reject` 时整次 `chatStream` 就抛——**已经收完的正文/推理/工具调用
// 一起被丢掉**，调用方拿到的是一个和网络/上游有关的报错，而不是一段没有 usage 的正常结果。
//
// 修法（最小）：把探测包成「失败就不补 usage」——`catch` 之后 `lastUsage` 留 `undefined`，
// canonical response 照旧返回。唯一的例外是**外部中止**：那时照旧抛（否则宿主的中止会被吃成
// 一次「正常结束」）。
//
// 四格（假 fetch，零真实上游）：
//   T1 探测那一发 500 ⇒ 正文照旧返回、没有 usage 键（修复前整次抛 ⇒ 红）。
//   T2 探测那一发 reject（网络错）⇒ 同上。
//   T3 探测成功 ⇒ usage 照旧补上（别把修好的东西修坏）。
//   T4 探测期间宿主 abort ⇒ 仍然抛（取消语义不被兜底吞掉）。
import test from "node:test";
import assert from "node:assert/strict";

import { createOpenAIProvider } from "../src/providers/openai.js";

const sse = (value) => `data: ${JSON.stringify(value)}\n\n`;

/** 一段带推理、没有 usage 的流（正是「要探测」的那条判据）。 */
function streamChunks() {
  return [
    sse({ choices: [{ delta: { reasoning_content: "think-1317", content: "answer-1317" } }] }),
    sse({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ];
}

function streamResponse(chunks) {
  const bodyText = chunks.join("");
  return {
    status: 200,
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
    async text() {
      return bodyText;
    },
  };
}

/**
 * 第一次请求走流式，第二次（`probeStreamUsage` 那一发 `maxTokens:1` 的非流式请求）交给
 * `probeBehavior` 决定结局。
 *
 * @param {(context: {abort: () => void}) => any} probeBehavior 返回值当作探测那次的响应；抛错即探测失败
 */
function makeProvider(probeBehavior) {
  const calls = [];
  const controller = new AbortController();
  const fetchImpl = async (url, options = {}) => {
    const body = JSON.parse(String(options.body));
    calls.push({ stream: body.stream, maxTokens: body.max_tokens });
    if (calls.length === 1) return streamResponse(streamChunks());
    return probeBehavior({ abort: () => controller.abort() });
  };
  const provider = createOpenAIProvider({
    endpoint: "https://api.example.test/v1/",
    apiKey: "test-key",
    model: "test-model",
    fetchImpl,
  });
  return { provider, calls, signal: controller.signal };
}

const REQUEST = {
  messages: [{ role: "user", content: "say hi" }],
  tools: [{ name: "lookup", description: "d", inputSchema: { type: "object" } }],
};

test("T1 探测那一发 500 ⇒ 已收到的流结果照旧返回（不带 usage）", async () => {
  const { provider, calls, signal } = makeProvider(() => ({
    status: 500,
    async text() {
      return JSON.stringify({ error: { message: "probe exploded 1317" } });
    },
  }));

  const response = await provider.chatStream({ ...REQUEST, signal });

  assert.equal(calls.length, 2, "确实探测过一次");
  assert.equal(calls[0].stream, true, "第一发是流式");
  assert.notEqual(calls[1].stream, true, "第二发（探测）不是流式");
  assert.equal(calls[1].maxTokens, 1, "探测那一发就是 `maxTokens:1`");
  assert.deepEqual(response.content, [
    { type: "reasoning", text: "think-1317" },
    { type: "text", text: "answer-1317" },
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(response, "usage"), false);
  assert.equal(response.stopReason, "end_turn");
});

test("T2 探测那一发 reject（网络错）⇒ 同样只丢 usage，不丢正文", async () => {
  const { provider, signal } = makeProvider(() => {
    throw new Error("socket hang up 1317");
  });

  const response = await provider.chatStream({ ...REQUEST, signal });

  assert.equal(response.content.at(-1).text, "answer-1317");
  assert.equal(response.usage, undefined);
});

test("T3 探测成功时 usage 照旧补上（回归面）", async () => {
  const { provider, calls, signal } = makeProvider(() => ({
    status: 200,
    async json() {
      return {
        choices: [{ message: { content: "" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 11, completion_tokens: 22 },
      };
    },
  }));
  const seen = [];

  const response = await provider.chatStream({ ...REQUEST, signal, onUsage: (u) => seen.push(u) });

  assert.equal(calls.length, 2);
  assert.deepEqual(response.usage, { input_tokens: 11, output_tokens: 22 });
  assert.equal(seen.length, 1);
  assert.deepEqual(response.content.at(-1).text === "answer-1317", true);
});

test("T4 探测期间宿主 abort ⇒ 仍然抛，取消不被兜底吞掉", async () => {
  const { provider, signal } = makeProvider(({ abort }) => {
    abort();
    throw new Error("aborted during probe 1317");
  });

  await assert.rejects(() => provider.chatStream({ ...REQUEST, signal }));
});
