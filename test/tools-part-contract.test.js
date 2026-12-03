// issue #1060（M1）：统一工具 part 契约的**形状守门测试**。
//
// 唯一契约：一个工具 part = `{ definitions: ToolSchema[], executeTool(name, input, context) }`，
// 装配器只用**位置形态** `executeTool(name, input, context)`。本测试逐个工厂断言：
//   1. 返回满足 `{definitions: Array（每项是带 name 的 ToolSchema）, executeTool: Function}`；
//   2. 位置形态**可调**：`await part.executeTool(name, input, ctx)` 不抛，且该 name 已在
//      definitions 里注册（返回不等于 `Unknown tool:` ⇒ 证明 definitions 与 executeTool 真接线，
//      而不是只挂了个空面）。
//
// 兼容要求（结构化形态保留）由各工厂自己的契约套件守（recall-tools / notes / file 套件），
// 这里只管「位置形态是否成立」——那正是装配器唯一依赖的东西。
import assert from "node:assert/strict";
import test from "node:test";

import {
  createFileTools,
  createBuiltinNotesTools,
  createBuiltinRecallTools,
  createRecallAskTool,
  createDelegateTool,
} from "../src/tools/index.js";
import { makeTmp } from "./helpers/tmp.js";

/** 位置形态调用一个 part：断言不抛、且该 name 已被注册（不是 Unknown tool）。 */
async function assertPositionalCallable(part, name, input, context, label) {
  const names = part.definitions.map((definition) => definition.name);
  assert.ok(names.includes(name), `${label}: 位置形态要调的 ${name} 必须在 definitions 里（实际：${names.join(", ")}）`);
  let result;
  await assert.doesNotReject(
    async () => { result = await part.executeTool(name, input, context); },
    `${label}: 位置形态 executeTool(${name}, input, ctx) 不应抛`,
  );
  assert.notEqual(result, `Unknown tool: ${name}`,
    `${label}: ${name} 已注册却返回 Unknown tool ⇒ executeTool 未按位置形态接线`);
}

test("issue #1060：createFileTools 返回合法 part 且位置形态可调", async () => {
  const dir = await makeTmp("part-contract-file-");
  const part = createFileTools({ cwd: dir });
  assert.ok(Array.isArray(part.definitions), "definitions 必须是数组");
  assert.ok(part.definitions.length > 0, "definitions 不能为空");
  for (const definition of part.definitions) {
    assert.equal(typeof definition.name, "string", "每个 ToolSchema 必须有 name");
  }
  assert.equal(typeof part.executeTool, "function", "executeTool 必须是函数");
  await assertPositionalCallable(part, "tree", { path: dir }, {}, "createFileTools");
});

test("issue #1060：createBuiltinNotesTools 返回合法 part 且位置形态可调", async () => {
  const dir = await makeTmp("part-contract-notes-");
  const part = createBuiltinNotesTools({ notesDir: dir, runId: "shape-run" });
  assert.ok(Array.isArray(part.definitions), "definitions 必须是数组");
  assert.ok(part.definitions.length > 0, "definitions 不能为空");
  assert.equal(typeof part.executeTool, "function", "executeTool 必须是函数");
  await assertPositionalCallable(part, "note_list", {}, { runId: "shape-run" }, "createBuiltinNotesTools");
});

test("issue #1060：createBuiltinRecallTools 返回合法 part 且位置形态可调", async () => {
  const part = createBuiltinRecallTools({ readLedgerRows: () => [] });
  assert.ok(Array.isArray(part.definitions), "definitions 必须是数组");
  assert.ok(part.definitions.length > 0, "definitions 不能为空");
  assert.equal(typeof part.executeTool, "function", "executeTool 必须是函数");
  await assertPositionalCallable(part, "recall_read", { round: 1 }, {}, "createBuiltinRecallTools");
});

test("issue #1060：createRecallAskTool 返回合法 part 且位置形态可调", async () => {
  const part = createRecallAskTool({ readLedgerRows: () => [] });
  assert.ok(Array.isArray(part.definitions), "definitions 必须是数组");
  assert.ok(part.definitions.length > 0, "definitions 不能为空");
  assert.equal(typeof part.executeTool, "function", "executeTool 必须是函数");
  // 无 recallProvider 时 recall_ask 返回 unavailable 信封（不抛），位置形态照样接得住。
  await assertPositionalCallable(
    part, "recall_ask", { question: "x", fromRound: 1, toRound: 1 }, {}, "createRecallAskTool",
  );
});

test("issue #1060：createDelegateTool 返回合法 part 且位置形态可调", async () => {
  const dir = await makeTmp("part-contract-delegate-");
  const part = createDelegateTool({ runChild: async () => ({ text: "done" }), rosterDir: dir });
  assert.ok(Array.isArray(part.definitions), "definitions 必须是数组");
  assert.deepEqual(part.definitions.map((definition) => definition.name), ["delegate"],
    "delegate part 恰好一个定义，名为 delegate");
  assert.equal(typeof part.executeTool, "function", "executeTool 必须是函数");
  await assertPositionalCallable(part, "delegate", { action: "list" }, {}, "createDelegateTool");
});
