// issue #1189（返修）：thinking 模式下**带 `tools`** 时，历史 assistant 消息缺
// `reasoning_content`（或给了空串）会被上游硬拒
// （`The reasoning_content in the thinking mode must be passed back to the API. (invalid_request)`）。
// 2026-12-20 实测口径：`tools` 是触发条件（无 `tools` 时 200）、占位符必须**非空**（空串照样 400）、
// **每一条** assistant 都要有（漏一条也 400）。
// 这里钉住 wire 形状的几条边：有 reasoning 的路径逐字不变、thinking + tools 的下缺 reasoning 补**非空**占位、
// 无 `tools` / 空 `tools` / 非 thinking 路径一个字段都不加。

import assert from "node:assert/strict";
import { test } from "node:test";

import { canonicalToOpenAIMessages } from "../../src/messages/canonical.js";
import { createOpenAIProvider } from "../../src/providers/openai.js";
import { createMockFetch } from "../helpers/mock-fetch.js";

const SYSTEM = "You are an agent.";

// 带 `tools` 的请求面（实测里正是这个面触发 400）。
const TOOLS = [{
  name: "ping",
  description: "ping the server",
  inputSchema: { type: "object", properties: { n: { type: "number" } } },
}];

// 一份「非 thinking 模型跑过的账本」：assistant 消息既有 text 也有 tool_use，但没有 reasoning 块。
const HISTORY = [
  { role: "user", content: [{ type: "text", text: "run it" }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "calling" },
      { type: "tool_use", id: "call_1", name: "ping", input: { n: 1 } },
    ],
  },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "pong" }] },
];

// 同一条历史，但带 reasoning 块（thinking 模型自己跑出来的那一份）。
const HISTORY_WITH_REASONING = [
  { role: "user", content: [{ type: "text", text: "run it" }] },
  {
    role: "assistant",
    content: [
      { type: "reasoning", text: "I should call ping." },
      { type: "text", text: "calling" },
      { type: "tool_use", id: "call_1", name: "ping", input: { n: 1 } },
    ],
  },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "pong" }] },
];

// 两条 assistant：一条带 reasoning 块、一条完全没有（实测「部分带」照样 400）。
const HISTORY_MIXED = [
  ...HISTORY_WITH_REASONING,
  {
    role: "assistant",
    content: [{ type: "text", text: "second" }],
  },
  { role: "user", content: [{ type: "text", text: "keep going" }] },
];

const JSON_OK = () => ({
  json: { choices: [{ message: { content: "done" }, finish_reason: "stop" }] },
});

const SSE_OK = () => ({
  body: [
    `data: ${JSON.stringify({
      choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    })}`,
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n"),
});

function providerWith(options = {}, script = [JSON_OK()]) {
  const fetchImpl = createMockFetch(script);
  const provider = createOpenAIProvider({
    endpoint: "https://api.example.test/v1/",
    apiKey: "test-key",
    model: "test-model",
    fetchImpl,
    ...options,
  });
  return { fetchImpl, provider };
}

const wireMessages = (fetchImpl, index = 0) => fetchImpl.calls[index].body.messages;
const assistantAt = (messages, index) => messages.filter((m) => m.role === "assistant")[index];
const hasReasoning = (message) => Object.prototype.hasOwnProperty.call(message, "reasoning_content");

test("issue #1189: 占位符必须非空（空串与键缺席同样被上游 400 拒）", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" });

  await provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });

  const filled = assistantAt(wireMessages(fetchImpl), 0).reasoning_content;
  assert.equal(typeof filled, "string");
  assert.notEqual(filled, "", "空串实测无效：带 tools 时 reasoning_content:\"\" 照样 400");
  assert.equal(filled.trim(), "", "占位符是中性空白，不伪造思考内容");
  assert.ok(filled.length > 0);
});

test("issue #1189: thinking + tools 给缺 reasoning 的历史 assistant 补非空占位，其它字段一字不动", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" });

  await provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });

  assert.deepEqual(wireMessages(fetchImpl), [
    { role: "system", content: SYSTEM },
    { role: "user", content: "run it" },
    {
      role: "assistant",
      content: "calling",
      tool_calls: [{
        id: "call_1",
        type: "function",
        function: { name: "ping", arguments: '{"n":1}' },
      }],
      reasoning_content: " ",
    },
    { role: "tool", tool_call_id: "call_1", content: "pong" },
  ]);
  // 只多出 reasoning_content 这一个键：content / tool_calls / tools 与 canonical 输出逐字一致。
  const [bare] = canonicalToOpenAIMessages(SYSTEM, HISTORY).filter((m) => m.role === "assistant");
  const { reasoning_content: filled, ...rest } = assistantAt(wireMessages(fetchImpl), 0);
  assert.equal(filled, " ");
  assert.deepEqual(rest, bare);
});

test("issue #1189: 无 `tools` 的请求不补（实测无 tools 时上游不看这个字段，200）", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" });

  await provider.chat({ system: SYSTEM, messages: HISTORY });

  const sent = wireMessages(fetchImpl);
  assert.deepEqual(sent, canonicalToOpenAIMessages(SYSTEM, HISTORY));
  assert.equal(hasReasoning(assistantAt(sent, 0)), false);
  assert.equal(hasReasoning(sent.find((m) => m.role !== "assistant")), false);
});

test("issue #1189: 空 `tools` 数组不算触发条件（必须是非空数组）", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" });

  await provider.chat({ system: SYSTEM, messages: HISTORY, tools: [] });

  const sent = wireMessages(fetchImpl);
  assert.deepEqual(sent, canonicalToOpenAIMessages(SYSTEM, HISTORY));
  assert.equal(hasReasoning(assistantAt(sent, 0)), false);
});

test("issue #1189: user/system/tool 消息不会被加字段（带 tools 的触发面）", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" });

  await provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });

  for (const message of wireMessages(fetchImpl)) {
    if (message.role === "assistant") continue;
    assert.equal(hasReasoning(message), false, `${message.role} 消息不该带 reasoning_content`);
  }
});

test("issue #1189: 有 reasoning 的路径逐字不变（不覆盖已有 reasoning_content）", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" });

  await provider.chat({ system: SYSTEM, messages: HISTORY_WITH_REASONING, tools: TOOLS });

  const sent = wireMessages(fetchImpl);
  assert.equal(assistantAt(sent, 0).reasoning_content, "I should call ping.");
  // 与 canonical 直接产出的 wire 形状完全一致（兜底没有碰它）。
  assert.deepEqual(sent, canonicalToOpenAIMessages(SYSTEM, HISTORY_WITH_REASONING));
});

test("issue #1189: 每条 assistant 都要有——混合历史里漏的那条被补上、已有的那条不动", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" });

  await provider.chat({ system: SYSTEM, messages: HISTORY_MIXED, tools: TOOLS });

  const assistants = wireMessages(fetchImpl).filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 2);
  assert.equal(assistants[0].reasoning_content, "I should call ping.");
  assert.equal(assistants[1].reasoning_content, " ");
  assert.equal(hasReasoning(assistants[0]), true);
  assert.equal(hasReasoning(assistants[1]), true);
});

test("issue #1189: 非 thinking provider 一个字段都不加（带 tools 也不补）", async () => {
  const { fetchImpl, provider } = providerWith({});

  await provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });

  const sent = wireMessages(fetchImpl);
  assert.deepEqual(sent, canonicalToOpenAIMessages(SYSTEM, HISTORY));
  assert.equal(hasReasoning(assistantAt(sent, 0)), false);
});

test("issue #1189: 判据只看 thinking 开关，不看模型名", async () => {
  // 模型名照旧是 test-model：thinking 开着 + tools 就补，关着就不补。
  const enabled = providerWith({ model: "deepseek-flash" }, [JSON_OK()]);
  await enabled.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(
    hasReasoning(assistantAt(wireMessages(enabled.fetchImpl), 0)),
    false,
    "非 thinking 选项下，哪怕模型名是 deepseek-flash 也不该补",
  );

  const identity = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await identity.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(assistantAt(wireMessages(identity.fetchImpl), 0).reasoning_content, " ");
});

test("issue #1189: 请求级开关也算数（req.thinking / req.enable_thinking），显式关掉则不补", async () => {
  const perRequest = providerWith({}, [JSON_OK()]);
  await perRequest.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    thinking: { type: "enabled" },
  });
  assert.equal(assistantAt(wireMessages(perRequest.fetchImpl), 0).reasoning_content, " ");

  const enableThinking = providerWith({}, [JSON_OK()]);
  await enableThinking.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    enable_thinking: true,
  });
  assert.equal(assistantAt(wireMessages(enableThinking.fetchImpl), 0).reasoning_content, " ");

  // 槽位默认开着、本次请求显式关掉 thinking ⇒ 这次请求没有思考，不该改 wire 形状。
  const turnedOff = providerWith({ thinking: true }, [JSON_OK()]);
  await turnedOff.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS, thinking: false });
  assert.equal(
    hasReasoning(assistantAt(wireMessages(turnedOff.fetchImpl), 0)),
    false,
  );
});

test("issue #1189 评审阻塞项: 构造期 `supports_reasoning: true` 压不过请求级显式关闭 thinking", async () => {
  // `isReasoningProvider` 对 `supports_reasoning === true` 是无条件 OR ⇒ 只看它就会给「构造期说自己是
  // 思考模型 + 本次请求显式关掉」的组合补占位。显式关闭是请求级事实，必须先判。
  const offByThinking = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await offByThinking.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    thinking: false,
  });
  assert.deepEqual(
    wireMessages(offByThinking.fetchImpl),
    canonicalToOpenAIMessages(SYSTEM, HISTORY),
    "supports_reasoning: true + 请求 thinking: false ⇒ 本次没思考，wire 形状一字不动",
  );

  const offByEnableThinking = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await offByEnableThinking.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    enable_thinking: false,
  });
  assert.equal(hasReasoning(assistantAt(wireMessages(offByEnableThinking.fetchImpl), 0)), false);

  // 反向对照（同一构造期身份 + **没有**请求级关闭）⇒ 照旧补：证明上面两条不是「supports_reasoning 失效」。
  const noOverride = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await noOverride.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(assistantAt(wireMessages(noOverride.fetchImpl), 0).reasoning_content, " ");
});

test("issue #1189 评审阻塞项: 请求级 reasoning_effort:\"none\" / 对象形态 disabled 都算显式关闭", async () => {
  // `reasoning_effort: "none"` 是引擎自己的「不思考」口径（judge / 归一化 / 折叠摘要那一发都用它）。
  const noneEffort = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await noneEffort.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    reasoning_effort: "none",
  });
  assert.equal(
    hasReasoning(assistantAt(wireMessages(noneEffort.fetchImpl), 0)),
    false,
    'supports_reasoning: true + 请求 reasoning_effort:"none" ⇒ 不补',
  );

  // 槽位默认 effort 是 low、本次请求改成 none ⇒ 已解析的 payload 说了算。
  const slotEffort = providerWith({ reasoning_effort: "low" }, [JSON_OK()]);
  await slotEffort.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    reasoning_effort: "none",
  });
  assert.equal(hasReasoning(assistantAt(wireMessages(slotEffort.fetchImpl), 0)), false);

  // GLM 的 `none→low` 翻译（src/providers/payload.js）之后的值才是真发出去的值 ⇒ 那一发仍在思考，照补。
  const glmTranslated = providerWith({ model: "glm-4.6" }, [JSON_OK()]);
  await glmTranslated.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    reasoning_effort: "none",
  });
  assert.equal(glmTranslated.fetchImpl.calls[0].body.reasoning_effort, "low");
  assert.equal(assistantAt(wireMessages(glmTranslated.fetchImpl), 0).reasoning_content, " ");

  // 对象形态（Anthropic 口径 `{type:"disabled"}`）与 vLLM/Qwen 的 chat_template_kwargs 形态。
  const objectDisabled = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await objectDisabled.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    thinking: { type: "disabled" },
  });
  assert.equal(hasReasoning(assistantAt(wireMessages(objectDisabled.fetchImpl), 0)), false);

  const reasoningDisabled = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await reasoningDisabled.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    reasoning: { enabled: false },
  });
  assert.equal(hasReasoning(assistantAt(wireMessages(reasoningDisabled.fetchImpl), 0)), false);

  const templateOff = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await templateOff.provider.chat({
    system: SYSTEM,
    messages: HISTORY,
    tools: TOOLS,
    chat_template_kwargs: { thinking: false },
  });
  assert.equal(hasReasoning(assistantAt(wireMessages(templateOff.fetchImpl), 0)), false);
});

test("issue #1189: 流式路径同样补非空占位（chatStream + tools）", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" }, [SSE_OK()]);

  await provider.chatStream({ system: SYSTEM, messages: HISTORY, tools: TOOLS });

  const sent = wireMessages(fetchImpl);
  assert.equal(assistantAt(sent, 0).reasoning_content, " ");
  assert.equal(hasReasoning(assistantAt(sent, 0)), true);
});

test("issue #1189: 流式路径无 tools 时不补（与 chat 同一口径）", async () => {
  const { fetchImpl, provider } = providerWith({ reasoning_effort: "low" }, [SSE_OK()]);

  await provider.chatStream({ system: SYSTEM, messages: HISTORY });

  assert.equal(hasReasoning(assistantAt(wireMessages(fetchImpl), 0)), false);
});

test("issue #1189 评审阻塞项: 宿主 extraBody 显式关 thinking ⇒ 不补占位（对最终请求体判定）", async () => {
  // `thinking` / `reasoning_effort` 不在 `CORE_PAYLOAD_KEYS` 里 ⇒ `applyExtraBody` 会把它们写进最终
  // 请求体。判定必须在 `applyExtraBody` **之后**：否则「显式关闭却补了占位」。
  const offByThinking = providerWith({
    supports_reasoning: true,
    extraBody: { thinking: false },
  }, [JSON_OK()]);
  await offByThinking.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(offByThinking.fetchImpl.calls[0].body.thinking, false, "extraBody.thinking 确实进了最终请求体");
  assert.deepEqual(
    wireMessages(offByThinking.fetchImpl),
    canonicalToOpenAIMessages(SYSTEM, HISTORY),
    "extraBody.thinking:false + supports_reasoning:true + tools ⇒ wire 形状一字不动",
  );

  const offByEffort = providerWith({
    supports_reasoning: true,
    extraBody: { reasoning_effort: "none" },
  }, [JSON_OK()]);
  await offByEffort.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(offByEffort.fetchImpl.calls[0].body.reasoning_effort, "none");
  assert.equal(
    hasReasoning(assistantAt(wireMessages(offByEffort.fetchImpl), 0)),
    false,
    'extraBody.reasoning_effort:"none" ⇒ 不补',
  );

  // 反向对照：extraBody 显式开 thinking ⇒ 照旧补（证明上面两条不是「带 extraBody 就失效」）。
  // 不设 supports_reasoning：单独钉住「extraBody.thinking:true 本身足以启用判定」。
  const onByThinking = providerWith({
    extraBody: { thinking: true },
  }, [JSON_OK()]);
  await onByThinking.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(onByThinking.fetchImpl.calls[0].body.thinking, true);
  assert.equal(assistantAt(wireMessages(onByThinking.fetchImpl), 0).reasoning_content, " ");

  // 无 extraBody 的反向对照：照旧补。
  const noExtraBody = providerWith({ supports_reasoning: true }, [JSON_OK()]);
  await noExtraBody.provider.chat({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(assistantAt(wireMessages(noExtraBody.fetchImpl), 0).reasoning_content, " ");
});

test("issue #1189 评审阻塞项: 流式路径同样按最终请求体判定（extraBody 关闭不补 / 开启照补）", async () => {
  const offStream = providerWith({
    supports_reasoning: true,
    extraBody: { thinking: false },
  }, [SSE_OK()]);
  await offStream.provider.chatStream({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(offStream.fetchImpl.calls[0].body.thinking, false);
  assert.equal(offStream.fetchImpl.calls[0].body.stream, true, "stream 字段不受影响");
  assert.deepEqual(
    wireMessages(offStream.fetchImpl),
    canonicalToOpenAIMessages(SYSTEM, HISTORY),
    "chatStream + extraBody.thinking:false ⇒ 不补",
  );

  const offEffortStream = providerWith({
    supports_reasoning: true,
    extraBody: { reasoning_effort: "none" },
  }, [SSE_OK()]);
  await offEffortStream.provider.chatStream({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(hasReasoning(assistantAt(wireMessages(offEffortStream.fetchImpl), 0)), false);

  // 反向对照：extraBody 开 thinking ⇒ 流式照旧补（同样不靠 supports_reasoning）。
  const onStream = providerWith({
    extraBody: { thinking: true },
  }, [SSE_OK()]);
  await onStream.provider.chatStream({ system: SYSTEM, messages: HISTORY, tools: TOOLS });
  assert.equal(assistantAt(wireMessages(onStream.fetchImpl), 0).reasoning_content, " ");
});
