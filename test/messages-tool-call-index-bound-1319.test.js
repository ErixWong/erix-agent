// @ts-check
// issue #1319 —— `addToolCallDelta` 用上游给的下标当数组下标，不可信输入决定数组长度。
//
// 病根（`src/messages/openai-normalization.js`）：`const requestedIndex = Number(parts.index)`
// 之后直接 `slots[index] ?? {...}`——`index` 来自上游 SSE 的 `delta.tool_calls[].index`，
// 一个 `index: 1_000_000` 就把 `slots` 撑成一百万元素的**稀疏数组**（中间全是空洞），
// 后续 `getToolCalls` / `getToolUseBlocks` 的 `map` 与序列化成本**由上游决定**。
//
// 修法（最小）：越界不用。上限 = **已收到的 delta 数** + `TOOL_CALL_INDEX_SLACK`（32），
// 越界按 `fallbackIndex`（缺省＝下一个空槽）安置。于是 `slots.length ≤ delta 数 + 33`，
// 长度只跟实际收到的量成正比；合法流量（并行工具调用是同一 chunk 里 0..n-1 连号）逐字不受影响。
//
// 四格（直接驱动累加器，零 HTTP）：
//   T1 超大 index ⇒ 落在 0 号槽，只产出一个工具调用（修复前落在 1e6 号槽 ⇒ 红）。
//   T2 合法连号（并行工具调用）逐字不变。
//   T3 界内的「提前槽位」仍照旧接受（判据只是拦越界，不是要求连号）。
//   T4 一整条「每条都带超大 index」的流：最大槽号有界（≤ delta 数 + 32），不是一百万。
import test from "node:test";
import assert from "node:assert/strict";

import { createOpenAIStreamAccumulator } from "../src/messages/openai-normalization.js";

const delta = (index, id, argFragment) => ({
  index,
  ...(id === undefined ? {} : { id }),
  function: { name: id === undefined ? undefined : `tool-${id}`, arguments: argFragment },
});

function maxIndex(toolCalls) {
  return toolCalls.reduce((max, call) => Math.max(max, call.index), -1);
}

test("T1 超大 index 按 fallback 安置在下一个空槽，不再撑长数组", () => {
  const accumulator = createOpenAIStreamAccumulator();
  const fragment = accumulator.addToolCallDelta(delta(1_000_000, "call-a", '{"a":1}'));

  assert.equal(fragment.index, 0, "越界的 index 必须退回 fallbackIndex（缺省＝下一个空槽）");

  const toolCalls = accumulator.getToolCalls();
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].index, 0);
  assert.equal(toolCalls[0].id, "call-a");
  assert.equal(toolCalls[0].arguments, '{"a":1}');

  const blocks = accumulator.getToolUseBlocks();
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0].input, { a: 1 });
});

test("T2 合法连号（并行工具调用）逐字不变", () => {
  const accumulator = createOpenAIStreamAccumulator();
  accumulator.addToolCallDeltas([
    delta(0, "call-0", '{"i":0'),
    delta(1, "call-1", '{"i":1'),
  ]);
  accumulator.addToolCallDelta({ index: 0, function: { arguments: ",tail:1}" } });
  accumulator.addToolCallDelta({ index: 1, function: { arguments: ",tail:2}" } });

  const toolCalls = accumulator.getToolCalls();
  assert.deepEqual(toolCalls, [
    { index: 0, id: "call-0", name: "tool-call-0", arguments: '{"i":0,tail:1}' },
    { index: 1, id: "call-1", name: "tool-call-1", arguments: '{"i":1,tail:2}' },
  ]);
});

test("T3 界内的「提前槽号」照旧被接受（只拦越界，不要求连号）", () => {
  const accumulator = createOpenAIStreamAccumulator();
  accumulator.addToolCallDelta(delta(10, "call-ahead", "{}"));

  const toolCalls = accumulator.getToolCalls();
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].index, 10, "32 的松弛量之内仍按上游槽号安置，行为不变");
});

test("T4 一整条超大 index 的流：槽号上界由收到的 delta 数决定，不由上游决定", () => {
  const accumulator = createOpenAIStreamAccumulator();
  const COUNT = 50;
  for (let index = 0; index < COUNT; index += 1) {
    accumulator.addToolCallDelta(delta(1_000_000, `call-${index}`, "{}"));
  }

  const toolCalls = accumulator.getToolCalls();
  assert.equal(toolCalls.length, COUNT);
  // 修复前：每条都落在 1_000_000 号槽（数组长度一百万）。现在必须落在界内。
  assert.ok(
    maxIndex(toolCalls) <= COUNT + 32,
    `最大槽号 ${maxIndex(toolCalls)} 必须 ≤ delta 数 + 松弛量（32）`,
  );
});

test("T4b 非法下标（小数/负数/非数字）与修复前同形：一律 fallback", () => {
  const accumulator = createOpenAIStreamAccumulator();
  assert.equal(accumulator.addToolCallDelta(delta(-1, "call-neg", "{}")).index, 0);
  assert.equal(accumulator.addToolCallDelta(delta(1.5, "call-frac", "{}")).index, 1);
  assert.equal(accumulator.addToolCallDelta({ index: "x", id: "call-nan" }).index, 2);
  assert.equal(accumulator.getToolCalls().length, 3);
});
