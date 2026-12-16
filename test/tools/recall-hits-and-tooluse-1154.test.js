// @ts-check
// issue #1154 + #1155（分支 fix-261216-03-recall-hits）：
//   #1154 `collectHits` 去掉那条 `break` —— 一条逻辑消息（经 store.load() 的 `partOf` 合并视图）
//         可含多个 `tool_result` 块（一轮并发 4 个 readFile ⇒ 一条消息 4 个块），旧版命中第一个块
//         就停，后面的命中被吞。现在**每个命中的原文块各报一条 hit**、`matchCount` 按块计；
//         段数 / 单段 / 总 token 三个硬顶与 `segmentsOmitted` 逻辑不动。
//   #1155 `messageTextUnits` 也要认 `tool_use` 块的**入参**：input 是字符串 ⇒ 原样一个 unit；
//         是对象（非 null）⇒ `JSON.stringify(input)` 一个 unit；缺席 / null / 空串 ⇒ 不产 unit；
//         `name` 不单独产 unit（只搜入参）。
// 两条 issue 共用的底线口径：**逐块独立 unit、绝不跨块拼接** ⇒ excerpt 永远只是某一个原文块的切片。
// 纯手搓账本行，零 provider / 零 port（夹具口径与 recall-tool-result-1152 一致）。

import test from "node:test";
import assert from "node:assert/strict";

import { createBuiltinRecallTools } from "../../src/index.js";
import { collectRoundMessagesInRange } from "../../src/tools/recall.js";

/** @param {any[]} rows */
const tool = (rows) => createBuiltinRecallTools({ readLedgerRows: () => rows });

// ─── #1154-1：一条消息含 2 个 tool_result 块、都含同一个词 ⇒ 两条 hit，各自切自己的块 ──

test("#1154-1 一条消息 2 个命中块 ⇒ matchCount=2、两段各自来自各自块", async () => {
  const blocks = [
    { type: "tool_result", tool_use_id: "t1", content: "fileA TWIN_MARK alpha" },
    { type: "tool_result", tool_use_id: "t2", content: "fileB TWIN_MARK beta" },
  ];
  const rows = [{
    round: 1,
    roundKey: "runA:round:1",
    messages: [{ role: "user", content: blocks }],
  }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "TWIN_MARK" } }));

  assert.equal(r.status, "found");
  // 旧行为：`break` ⇒ matchCount=1，第二个块的命中被吞。
  assert.equal(r.matchCount, 2, "同一消息里每个命中的原文块各计一条（#1154）");
  assert.equal(r.segments.length, 2);
  // 两段都是同一条消息（messageIndex 同）：证明确实是「一条消息多命中」而不是「多条消息各一命中」。
  assert.deepEqual(r.segments.map((/** @type {any} */ s) => s.round), [1, 1]);
  assert.deepEqual(r.segments.map((/** @type {any} */ s) => s.messageIndex), [0, 0]);

  const [first, second] = r.segments;
  assert.ok(first.excerpt.includes("fileA") && first.excerpt.includes("TWIN_MARK"),
    `第一段必须来自第一块，实得 ${first.excerpt}`);
  assert.ok(!first.excerpt.includes("fileB"), "第一段不得掺进第二块文本");
  assert.ok(second.excerpt.includes("fileB") && second.excerpt.includes("TWIN_MARK"),
    `第二段必须来自第二块，实得 ${second.excerpt}`);
  assert.ok(!second.excerpt.includes("fileA"), "第二段不得掺进第一块文本");
  // excerpt 逐字是被切那块的子串（不拼接、不造字符）。
  assert.ok(blocks[0].content.includes(first.excerpt));
  assert.ok(blocks[1].content.includes(second.excerpt));
});

test("#1154-2 一条消息 4 个命中块（一轮并发 4 个 readFile）⇒ matchCount=4", async () => {
  const rows = [{
    round: 2,
    roundKey: "runA:round:2",
    messages: [{
      role: "user",
      content: Array.from({ length: 4 }, (_, i) => ({
        type: "tool_result", tool_use_id: `t${i}`, content: `readFile #${i} QUAD_MARK done`,
      })),
    }],
  }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "QUAD_MARK" } }));
  assert.equal(r.status, "found");
  assert.equal(r.matchCount, 4, "四个块 ⇒ 四条命中");
  assert.equal(r.segments.length, 4);
  assert.deepEqual(r.segments.map((/** @type {any} */ s) => s.messageIndex), [0, 0, 0, 0]);
});

test("#1154-3 硬顶照旧：一条消息 8 个命中块 ⇒ segments≤5、segmentsOmitted=3、truncated:true", async () => {
  const rows = [{
    round: 3,
    roundKey: "runA:round:3",
    messages: [{
      role: "user",
      content: Array.from({ length: 8 }, (_, i) => ({
        type: "tool_result", tool_use_id: `t${i}`, content: `cap line ${i} CAPMARK`,
      })),
    }],
  }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "CAPMARK" } }));
  assert.equal(r.status, "found");
  assert.equal(r.matchCount, 8, "matchCount 按块计，不受段硬顶影响");
  assert.equal(r.segments.length, 5, "MAX_SEGMENTS=5 照旧生效");
  assert.equal(r.segmentsOmitted, 3);
  assert.equal(r.truncated, true);
});

// ─── #1155：tool_use 入参可搜 ────────────────────────────────────────────────────────

/** @param {any} input @param {string} name */
const toolUseMessage = (input, name = "exec") => {
  /** @type {any} */ const block = { type: "tool_use", id: "tu1", name };
  if (input !== undefined) block.input = input;
  return { role: "assistant", content: [block] };
};

test("#1155-1 tool_use 的 input 是对象 ⇒ 其中字面值（path / command 值）可命中，excerpt 是序列化块的切片", async () => {
  const input = { command: "npm run build:site:prod", timeout: 30 };
  const rows = [{
    round: 4,
    roundKey: "runA:round:4",
    messages: [toolUseMessage(input)],
  }];
  const byCommand = JSON.parse(await tool(rows).executeTool({
    name: "recall_read", input: { pattern: "build:site:prod" },
  }));
  assert.equal(byCommand.status, "found", "tool_use 入参对象里的字面值必须可搜（#1155）");
  assert.equal(byCommand.matchedBy, "substring");
  assert.equal(byCommand.matchCount, 1);
  const seg = byCommand.segments[0];
  assert.ok(seg.excerpt.includes("build:site:prod"));
  // excerpt 必须是**确定性序列化那一块**的切片（不拼接、不改写）。
  const serialized = JSON.stringify(input);
  assert.ok(serialized.includes(seg.excerpt), "excerpt 必须是 JSON.stringify(input) 的逐字切片");
  assert.ok(seg.excerpt.includes('"command":"npm run build:site:prod"'),
    `excerpt 应带序列化后的键值原文，实得 ${seg.excerpt}`);

  // 键也搜得到（整个序列化串都是可搜正文）。
  const byKey = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "timeout" } }));
  assert.equal(byKey.status, "found");
});

test("#1155-2 tool_use 的 input 是字符串 ⇒ 原样一个 unit，可命中", async () => {
  const rows = [{
    round: 5,
    roundKey: "runA:round:5",
    messages: [toolUseMessage("LEGACY_STRING_INPUT_VALUE tail")],
  }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "LEGACY_STRING_INPUT_VALUE" } }));
  assert.equal(r.status, "found");
  assert.ok(r.segments[0].excerpt.includes("LEGACY_STRING_INPUT_VALUE"));
  assert.ok("LEGACY_STRING_INPUT_VALUE tail".includes(r.segments[0].excerpt), "excerpt 是该块原文的切片");
});

test("#1155-3 tool_use 无 input / input:null / input 空串 ⇒ 不产 unit（空串不参与匹配）", async () => {
  const rows = [
    { round: 6, roundKey: "runA:round:6", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "a", name: "exec" }] }] },
    { round: 7, roundKey: "runA:round:7", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "b", name: "exec", input: null }] }] },
    { round: 8, roundKey: "runA:round:8", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "c", name: "exec", input: "" }] }] },
  ];
  // 正则 `Z*` 匹配空串：只要有一个空 unit 参与匹配，就会冒出一条空 excerpt 的命中。
  for (const round of [6, 7, 8]) {
    const r = JSON.parse(await tool(rows).executeTool({
      name: "recall_read", input: { pattern: "Z*", fromRound: round, toRound: round },
    }));
    assert.equal(r.status, "no_match", `round ${round}：input 缺席/null/空串 不得产可匹配的 unit`);
    assert.equal(r.matchCount, 0);
  }
  // slice 口径同样为空：join 之后不掺任何内容。
  for (const slice of collectRoundMessagesInRange(rows, 6, 8)) {
    assert.equal(slice.text, "", `round ${slice.round_no} 的 tool_use 空入参不得进 slice 正文`);
  }
});

test("#1155-4 tool_use 的 name 不单独产 unit（只搜入参）", async () => {
  const rows = [{
    round: 9,
    roundKey: "runA:round:9",
    messages: [toolUseMessage({ query: "INPUTMARK_91827" }, "NAMEONLY_MARKER_91827")],
  }];
  const byName = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "NAMEONLY_MARKER_91827" } }));
  assert.equal(byName.status, "no_match", "name 不产 unit ⇒ 只写在 name 上的字面值搜不到");
  const byInput = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "INPUTMARK_91827" } }));
  assert.equal(byInput.status, "found", "同一块的 input 必须搜得到");
});

test("#1155-5 slice 口径：tool_use 入参进 slice，但不掺别的块的内容", () => {
  const rows = [{
    round: 10,
    roundKey: "runA:round:10",
    messages: [{
      role: "assistant",
      content: [
        { type: "tool_use", id: "t", name: "exec", input: null },
        { type: "text", text: "ONLY_BODY_MARK" },
      ],
    }],
  }];
  const slices = collectRoundMessagesInRange(rows, 10, 10);
  assert.equal(slices.length, 1);
  assert.equal(slices[0].text, "ONLY_BODY_MARK", "null 入参不贡献任何正文，text 块原样留下");
});

// ─── 回归：绝不跨块拼接；text / 字符串 content / tool_result 照旧 ─────────────────────

test("#1154/1155-reg-1 不跨块拼接：跨块边界子串仍 no_match（text 块、tool_result 块、tool_use 入参都测）", async () => {
  const cases = [
    {
      // 两个 text 块：旧版 join("\n") 后 "one" 紧邻下一个块。
      round: 11,
      content: [{ type: "text", text: "HEAD1154X one" }, { type: "text", text: "two TAIL1154X" }],
      across: "one two TAIL1154X",
      single: "TAIL1154X",
    },
    {
      // tool_result 的内层 text 块之间。
      round: 12,
      content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "INNERHEAD1154 one" }, { type: "text", text: "INNERTAIL1154 two" }] }],
      across: "INNERHEAD1154 oneINNERTAIL1154",
      single: "INNERTAIL1154",
    },
    {
      // text 块与 tool_use 入参之间（#1155 新增的 unit 同样不得跨块拼）。
      round: 13,
      content: [
        { type: "text", text: "alphaTOOL" },
        { type: "tool_use", id: "t", name: "exec", input: { q: "TOOLbeta" } },
      ],
      across: "alphaTOOLTOOLbeta",
      single: "TOOLbeta",
    },
  ];
  for (const c of cases) {
    const rows = [{ round: c.round, roundKey: `runA:round:${c.round}`, messages: [{ role: "assistant", content: c.content }] }];
    const across = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: c.across } }));
    assert.equal(across.status, "no_match", `round ${c.round}：跨块边界子串 "${c.across}" 不得命中（拼接符不是原文）`);
    const single = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: c.single } }));
    assert.equal(single.status, "found", `round ${c.round}：块内子串仍须命中`);
    assert.equal(single.matchCount, 1, `round ${c.round}：只应命中一个块`);
  }
});

test("#1154/1155-reg-2 回归：字符串 content / text 块 / tool_result 块照旧命中", async () => {
  const rows = [
    { round: 14, roundKey: "runA:round:14", messages: [{ role: "user", content: "plain REG_STRING_NEEDLE here" }] },
    { round: 15, roundKey: "runA:round:15", messages: [{ role: "assistant", content: [{ type: "text", text: "block REG_TEXT_NEEDLE here" }] }] },
    { round: 16, roundKey: "runA:round:16", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "REG_TR_NEEDLE 结果" }] }] },
  ];
  for (const [round, needle] of [[14, "REG_STRING_NEEDLE"], [15, "REG_TEXT_NEEDLE"], [16, "REG_TR_NEEDLE"]]) {
    const r = JSON.parse(await tool(rows).executeTool({
      name: "recall_read", input: { pattern: needle, fromRound: round, toRound: round },
    }));
    assert.equal(r.status, "found", `round ${round} 的 ${needle} 必须命中`);
    assert.equal(r.matchCount, 1);
    assert.ok(r.segments[0].excerpt.includes(needle));
  }
});

test("#1154/1155-reg-3 逐块计数不改变跨轮口径：多轮各一命中 ⇒ matchCount 仍按消息计", async () => {
  const rows = [
    { round: 17, roundKey: "runA:round:17", messages: [{ role: "user", content: "one CROSSROUND_NEEDLE" }] },
    { round: 18, roundKey: "runA:round:18", messages: [{ role: "user", content: "two CROSSROUND_NEEDLE" }] },
  ];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "CROSSROUND_NEEDLE" } }));
  assert.equal(r.matchCount, 2);
  assert.deepEqual(r.segments.map((/** @type {any} */ s) => s.round), [17, 18]);
});
