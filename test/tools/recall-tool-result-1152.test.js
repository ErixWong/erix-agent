// issue #1152：`messageTextUnits` 必须把 `tool_result` 块的正文也取出来。
// 被折叠的正文恰恰都装在 `tool_result` 块里；旧版把它整个丢弃 ⇒ recall_read 的 grep（collectHits）
// 与 recall_ask 的 slice（collectRoundMessagesInRange）恒看不到、恒 no_match。
// 三处消费者共用同一份 messageTextUnits：改完 grep / slice / evidenceRef 两端必须一致。
// 纯手搓账本行，零 provider / 零 port。

import test from "node:test";
import assert from "node:assert/strict";

import { createBuiltinRecallTools } from "../../src/index.js";
import { collectRoundMessagesInRange } from "../../src/tools/recall.js";

/** @param {any[]} rows */
const tool = (rows) => createBuiltinRecallTools({ readLedgerRows: () => rows });

// tool_result 的 content 是字符串。
const TR_STRING_ROW = () => [{
  round: 1,
  // roundKey 让这行可作轮载体（collectRoundMessagesInRange 需非空 row_key 才发得出地址）；
  // grep 模式不看 roundKey，带上它两个口径都能跑同一份行。
  roundKey: "runA:round:1",
  messages: [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "before SHRINK_STEPS after" }] },
  ],
}];

// tool_result 的 content 是 {type:"text", text} 数组。
const TR_ARRAY_ROW = () => [{
  round: 2,
  roundKey: "runA:round:2",
  messages: [
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "t2",
          content: [{ type: "text", text: "step1 SHRINK_STEPS in a text block" }],
        },
      ],
    },
  ],
}];

// ─── 1. grep：tool_result 字符串正文可命中（旧版恒 no_match）────────────────────────

test("#1152-1 grep·tool_result 字符串正文 ⇒ found、matchedBy=substring、excerpt 逐字含它", async () => {
  const rows = TR_STRING_ROW();
  const r = JSON.parse(await tool(rows).executeTool({
    name: "recall_read", input: { pattern: "SHRINK_STEPS", fromRound: 1, toRound: 1 },
  }));
  assert.equal(r.status, "found", "tool_result 正文必须被 grep 看到（旧版恒 no_match）");
  assert.equal(r.matchedBy, "substring");
  assert.ok(r.segments.length >= 1);
  assert.ok(r.segments[0].excerpt.includes("SHRINK_STEPS"), "excerpt 必须逐字包含命中词");
});

test("#1152-2 grep·tool_result 的 content 是 text 块数组 ⇒ 同样命中", async () => {
  const rows = TR_ARRAY_ROW();
  const r = JSON.parse(await tool(rows).executeTool({
    name: "recall_read", input: { pattern: "SHRINK_STEPS", fromRound: 2, toRound: 2 },
  }));
  assert.equal(r.status, "found");
  assert.equal(r.matchedBy, "substring");
  assert.ok(r.segments[0].excerpt.includes("SHRINK_STEPS"));
});

// ─── 2. slice：collectRoundMessagesInRange 的 text 非空且含它（recall_ask 共用同一口径）─

test("#1152-3 collectRoundMessagesInRange·tool_result 字符串 ⇒ text 非空且含 SHRINK_STEPS", () => {
  const slices = collectRoundMessagesInRange(TR_STRING_ROW(), 1, 1);
  assert.ok(slices.length >= 1, "该轮应产出至少一片");
  const text = slices.map((s) => s.text).join("");
  assert.ok(text.length > 0, "text 必须非空（旧版 join 后长度为 0，被 recall-ask.js 的 filter 滤光）");
  assert.ok(text.includes("SHRINK_STEPS"));
});

test("#1152-4 collectRoundMessagesInRange·tool_result 的 text 块数组 ⇒ text 非空且含 SHRINK_STEPS", () => {
  const slices = collectRoundMessagesInRange(TR_ARRAY_ROW(), 2, 2);
  const text = slices.map((s) => s.text).join("");
  assert.ok(text.length > 0);
  assert.ok(text.includes("SHRINK_STEPS"));
});

// ─── 3. 回归：字符串 content / text 块照旧命中；no_match 判据不被改坏 ─────────────────

test("#1152-5 回归·字符串 content 与 text 块照旧命中", async () => {
  const rows = [
    { round: 3, messages: [{ role: "user", content: "plain STRING_NEEDLE here" }] },
    { round: 4, messages: [{ role: "assistant", content: [{ type: "text", text: "block TEXT_NEEDLE here" }] }] },
  ];
  const a = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "STRING_NEEDLE" } }));
  assert.equal(a.status, "found");
  assert.ok(a.segments[0].excerpt.includes("STRING_NEEDLE"));

  const b = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "TEXT_NEEDLE" } }));
  assert.equal(b.status, "found");
  assert.ok(b.segments[0].excerpt.includes("TEXT_NEEDLE"));
});

test("#1152-6 回归·no_match 判据不被改坏：账本里没有的词仍 no_match", async () => {
  const rows = [...TR_STRING_ROW(), ...TR_ARRAY_ROW()];
  const r = JSON.parse(await tool(rows).executeTool({
    name: "recall_read", input: { pattern: "NOT_PRESENT_ANYWHERE_XYZ", fromRound: 1, toRound: 9 },
  }));
  assert.equal(r.status, "no_match");
});

// ─── 4. 不跨块拼接：grep 只在**单个原文块**内命中（沿 recall-pattern-896 口径）──────────

test("#1152-7 不跨块拼接·tool_result 多 text 块：excerpt 是单块切片，跨块 pattern 不命中", async () => {
  const blocks = [
    { type: "text", text: "JOINHEAD one" },
    { type: "text", text: "JOINTAIL two" },
  ];
  const rows = [{
    round: 5,
    roundKey: "runA:round:5",
    messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t5", content: blocks }] }],
  }];
  // 命中第二个块：excerpt 必须是第二块的切片，不得含第一块文本。
  const hit = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "JOINTAIL" } }));
  assert.equal(hit.status, "found");
  assert.ok(blocks[1].text.includes(hit.segments[0].excerpt), "excerpt 必须是第二个 text 块的切片");
  assert.ok(!hit.segments[0].excerpt.includes("JOINHEAD"), "excerpt 不得跨块拼进第一块文本");

  // 跨越块边界的子串（旧版 join 后会出现 "one" 紧邻 "JOINTAIL"）在本口径下不该命中。
  const across = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "oneJOINTAIL" } }));
  assert.equal(across.status, "no_match", "绝不跨块拼接 ⇒ 跨边界子串必须 no_match");
});
