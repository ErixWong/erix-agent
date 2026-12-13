// @ts-check
// issue #1093 F2：`createScene` 找回「裸 input」调用形态（真回归修复）。
//   origin/main 的 recall.js / recall-ask.js 明写吃三种入口（结构化 / 位置 / 裸 input）。
//   迁移到 createScene 后只认前两种，裸 input 对象被当成工具名 ⇒ 报「未知工具」。本文件钉：
//     · 三个单工具场景（recall_read / recall_ask / delegate）用裸 input 调用能成功（与 main 一致）；
//     · `undefined`/`null` 首参落到唯一工具的 `input = {}`（照 origin/main 的 `?? {}` 口径）；
//     · 多工具场景裸 input ⇒ `TypeError`（不猜目标）。
import assert from "node:assert/strict";
import test from "node:test";

import { createScene } from "../src/tools/scene.js";
import { createBuiltinRecallTools } from "../src/tools/recall.js";
import { createRecallAskTool } from "../src/tools/recall-ask.js";
import { createDelegateTool } from "../src/tools/delegation/tool.js";
import { createBuiltinNotesTools } from "../src/tools/notes.js";
import { makeTmp } from "./helpers/tmp.js";

// ── 机制层：单工具场景的裸 input 归一（不依赖任何构造期依赖）──
function echoTool() {
  return {
    name: "only",
    description: "唯一工具",
    inputSchema: { type: "object" },
    execute: (/** @type {any} */ input, /** @type {any} */ context) => ({ ran: "only", input, context }),
  };
}

test("F2 机制：单工具场景裸对象首参当成 input（context 缺省 {}，与 main recall-ask 口径一致）", async () => {
  const scene = createScene({ id: "one", summary: "单工具", tools: [echoTool()] });
  assert.deepEqual(await scene.executeTool({ a: 1 }, "IGNORED", "IGNORED"), {
    ran: "only",
    input: { a: 1 },
    context: {},
  });
});

test("F2 机制：单工具场景 undefined/null 首参落到 input = {}", async () => {
  const scene = createScene({ id: "one", summary: "单工具", tools: [echoTool()] });
  assert.deepEqual(await scene.executeTool(undefined), { ran: "only", input: {}, context: {} });
  assert.deepEqual(await scene.executeTool(null), { ran: "only", input: {}, context: {} });
});

test("F2 机制：单工具场景非字符串标量首参也当成 input", async () => {
  const scene = createScene({ id: "one", summary: "单工具", tools: [echoTool()] });
  assert.deepEqual(await scene.executeTool(42), { ran: "only", input: 42, context: {} });
});

test("F2 机制：位置形态（首参字符串）仍是工具名，裸 input 分支不吞它", async () => {
  const scene = createScene({ id: "one", summary: "单工具", tools: [echoTool()] });
  assert.deepEqual(await scene.executeTool("only", { path: "a" }, { round: 1 }), {
    ran: "only",
    input: { path: "a" },
    context: { round: 1 },
  });
  // 未知工具名（字符串）仍抛「未知工具」，不被裸 input 分支改判。
  await assert.rejects(() => scene.executeTool("ghost", {}, {}), /未知工具：ghost（场景 one）/u);
});

test("F2 机制：多工具场景裸 input ⇒ TypeError（不猜目标工具）", async () => {
  const scene = createScene({
    id: "two",
    summary: "两工具",
    tools: [echoTool(), { ...echoTool(), name: "second" }],
  });
  await assert.rejects(() => scene.executeTool({ a: 1 }), (err) => err instanceof TypeError
    && /多工具场景必须给工具名/u.test(err.message)
    && /场景 two/u.test(err.message));
});

// ── 真回归：三个真实单工具工厂，裸 input 调用不再被误报「未知工具」──
test("F2 recall_read 单工具场景裸 input 调用成功（行为与 main 一致，不再报未知工具）", async () => {
  const recall = createBuiltinRecallTools({ readLedgerRows: () => [] });
  const out = await recall.executeTool({ round: 1 }); // 裸 input，不带工具名
  assert.equal(typeof out, "string", "recall_read 返回 JSON 字符串");
  assert.ok(!/未知工具/u.test(out), `不得是「未知工具」错误：${out}`);
  // undefined 首参：照 origin/main 落到 input = {}（round/pattern 都没给 ⇒ status invalid）。
  const empty = JSON.parse(await recall.executeTool(undefined));
  assert.equal(empty.status, "invalid");
});

test("F2 recall_ask 单工具场景裸 input 调用成功（无 provider ⇒ unavailable，非未知工具）", async () => {
  const recallAsk = createRecallAskTool({ readLedgerRows: () => [] });
  const out = JSON.parse(await recallAsk.executeTool({ question: "q", fromRound: 1, toRound: 1 }));
  assert.equal(out.status, "unavailable", "缺 recallProvider ⇒ unavailable，说明已进到工具本体");
});

test("F2 delegate 单工具场景裸 input 调用成功（进到本体，返回工具自身结果）", async () => {
  const rosterDir = await makeTmp("f2-delegate");
  const delegate = createDelegateTool({ runChild: async () => ({ ok: true }), rosterDir });
  const out = await delegate.executeTool({ action: "no-such-action" });
  assert.deepEqual(out, { ok: false, reason: "unknown_action", action: "no-such-action" });
});

test("F2 真实多工具场景（notes）裸 input ⇒ TypeError", async () => {
  const notesDir = await makeTmp("f2-notes");
  const notes = createBuiltinNotesTools({ notesDir });
  await assert.rejects(() => notes.executeTool({ key: "k" }), (err) => err instanceof TypeError
    && /多工具场景必须给工具名/u.test(err.message));
});
