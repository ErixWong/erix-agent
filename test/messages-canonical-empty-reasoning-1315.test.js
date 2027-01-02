// @ts-check
// issue #1315 —— `reasoning_content: ""` 把 #1189 的回退顶掉。
//
// 病根（`src/messages/canonical.js` 的 `openAIResponseToCanonical`）：判据写的是
// `typeof message.reasoning_content === "string"`，而 `""` 也是 string ⇒
// `reasoning_content: ""` + `reasoning: "x"` 拿到 `[{type:"reasoning", text:""}]`，
// **不再回退**到 GLM 系那个 `reasoning` 字段。空推理块下一轮被 `assistantToOpenAI` 的
// `appendReasoning` 原样写成 `reasoning_content: ""`，而 #1189 的占位补齐（`src/providers/openai.js`）
// 只补「缺键」、不覆盖已有键——于是线上正是 #1189 实测钉死的那条 400：
// 带 `tools` 时 `reasoning_content: ""` 与缺键同罪。
//
// 修法（最小）：判据改成**非空**；空串继续往下走 `reasoning` 分支。这与 #407 在流式路径上
// 立的口径同源（`test/providers/openai-stream.test.js`「an empty alias does not shadow a
// lower-priority field that has text」）——本单把同一口径补到**非流式**那条路上。
//
// 四格：
//   T1 `reasoning_content:""` + `reasoning:"x"` ⇒ 推理块取 `"x"`（修复前取 `""` ⇒ 红）。
//   T2 非空 `reasoning_content` 仍是首选（优先级逐字不变，防「改反了」）。
//   T3 只有空串 ⇒ **不产出空推理块**，转成线上请求时也不带 `reasoning_content` 键
//      （#1189 占位补齐这才补得上 `" "`）。
//   T4 整圈回环：`reasoning_content:""` + `reasoning:"x"` 的响应 → canonical → 下一次的请求体，
//      assistant 的 `reasoning_content` 必须是非空 `"x"`（修复前是 `""` ⇒ 红）。
import test from "node:test";
import assert from "node:assert/strict";

import { canonicalToOpenAIMessages, openAIResponseToCanonical } from "../src/messages/canonical.js";

/** 把上游响应包成最小 OpenAI 形状。 */
function response(message) {
  return { choices: [{ message, finish_reason: "stop" }] };
}

function assistantWireMessage(canonicalContent) {
  const wire = canonicalToOpenAIMessages(undefined, [{ role: "assistant", content: canonicalContent }]);
  return wire[wire.length - 1];
}

test("T1 空串 reasoning_content 不遮蔽有正文的 reasoning 字段", () => {
  const canonical = openAIResponseToCanonical(response({
    role: "assistant",
    content: "answer-1315",
    reasoning_content: "",
    reasoning: "think-1315",
  }));

  assert.deepEqual(canonical.content, [
    { type: "reasoning", text: "think-1315" },
    { type: "text", text: "answer-1315" },
  ]);
});

test("T2 非空 reasoning_content 仍是首选，优先级逐字不变", () => {
  const canonical = openAIResponseToCanonical(response({
    role: "assistant",
    content: "answer-1315b",
    reasoning_content: "winner-1315",
    reasoning: "loser-1315",
  }));

  assert.equal(canonical.content[0].type, "reasoning");
  assert.equal(canonical.content[0].text, "winner-1315");
});

test("T3 只有空串时不产出空推理块，线上请求也不带这个键", () => {
  const canonical = openAIResponseToCanonical(response({
    role: "assistant",
    content: "answer-1315c",
    reasoning_content: "",
  }));

  assert.equal(
    canonical.content.some((block) => block.type === "reasoning"),
    false,
    "空串不得产出 `{type:\"reasoning\", text:\"\"}` —— 它下一轮就是 #1189 的那条 400",
  );
  assert.deepEqual(canonical.content, [{ type: "text", text: "answer-1315c" }]);

  const wire = assistantWireMessage(canonical.content);
  assert.equal(
    Object.prototype.hasOwnProperty.call(wire, "reasoning_content"),
    false,
    "不带这个键 ⇒ #1189 的占位补齐（只补缺键）才补得上非空占位",
  );
});

test("T4 回环：响应里的空串 + reasoning 正文 ⇒ 下一次请求带非空 reasoning_content", () => {
  const canonical = openAIResponseToCanonical(response({
    role: "assistant",
    content: "answer-1315d",
    tool_calls: [{ id: "call-1", type: "function", function: { name: "ping", arguments: "{}" } }],
    reasoning_content: "",
    reasoning: "think-1315d",
  }));

  const wire = assistantWireMessage(canonical.content);
  assert.equal(typeof wire.reasoning_content, "string");
  assert.notEqual(wire.reasoning_content, "", "带 tools 时线上回传空串 = 400（#1189 实测）");
  assert.equal(wire.reasoning_content, "think-1315d");
});
