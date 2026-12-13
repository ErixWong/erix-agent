// issue #1060（M1）：统一工具 part 契约的**形状守门测试**。
//
// 唯一契约：一个工具 part = `{ definitions: ToolSchema[], executeTool(name, input, context) }`，
// 装配器只用**位置形态** `executeTool(name, input, context)`。本测试逐个工厂断言：
//   1. 返回满足 `{definitions: Array（每项是带 name 的 ToolSchema）, executeTool: Function}`；
//   2. 位置形态**真跑出真结果**：不只是「不抛 + 不等于 `Unknown tool:`」（评审 N2：那太弱，
//      一个恒返回常量的假执行器也能过），而是钉各工厂的真实产出——文件工具读到真文件的字节、
//      notes 写入后能读回同一份内容、recall 从真账本行逐字取回、recall_ask 无端口时回
//      unavailable 信封、delegate 对未知 action 回 `{ok:false, reason:"unknown_action"}`；
//   3. **旧字段已消失**：`tools` / `definition` 不再是返回面的字段（不留 alias，防两侧漂移）。
//
// 兼容要求（结构化形态保留）由各工厂自己的契约套件守（recall-tools / notes / file 套件），
// 这里只管「位置形态是否成立、且接的是真实现」——那正是装配器唯一依赖的东西。
import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import {
  createFileTools,
  createBuiltinNotesTools,
  createBuiltinRecallTools,
  createRecallAskTool,
  createDelegateTool,
} from "../src/tools/index.js";
import { makeTmp } from "./helpers/tmp.js";

/** 位置形态调用一个 part：断言不抛、该 name 已在 definitions 里注册，并返回结果供真值断言。 */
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
  return result;
}

/** 契约字段只有两个：旧名 `tools` / `definition` 必须已经不存在（不留 alias）。 */
function assertLegacyShapeGone(part, label) {
  assert.ok(Array.isArray(part.definitions), `${label}: definitions 必须是数组`);
  assert.ok(part.definitions.length > 0, `${label}: definitions 不能为空`);
  for (const definition of part.definitions) {
    assert.equal(typeof definition.name, "string", `${label}: 每个 ToolSchema 必须有 name`);
  }
  assert.equal(typeof part.executeTool, "function", `${label}: executeTool 必须是函数`);
  assert.equal(part.tools, undefined, `${label}: 旧字段 tools 必须已从返回面删除`);
  assert.equal(part.definition, undefined, `${label}: 旧字段 definition 必须已从返回面删除`);
  // 工厂可以带自己的附加端口（notes 的 lifecycle 等），但**绝不许**再挂上这两个旧名（不留 alias）。
  assert.ok(!Object.keys(part).includes("tools") && !Object.keys(part).includes("definition"),
    `${label}: 返回面不得再挂旧名 tools / definition（实际 keys：${Object.keys(part).join(", ")}）`);
}

test("issue #1060：createFileTools 返回合法 part，位置形态读到真文件内容", async () => {
  const dir = await makeTmp("part-contract-file-");
  const marker = `PART_CONTRACT_FILE_MARKER_${process.pid}_${Date.now()}`;
  const file = path.join(dir, "probe.txt");
  await writeFile(file, `${marker}\nsecond line\n`, "utf8");

  const part = createFileTools({ cwd: dir });
  assertLegacyShapeGone(part, "createFileTools");

  const listed = await assertPositionalCallable(part, "tree", { path: dir }, {}, "createFileTools");
  assert.ok(String(listed).includes("probe.txt"), `tree 必须列出真存在的文件（实际：${String(listed).slice(0, 200)}）`);

  const read = await assertPositionalCallable(part, "readFile", { path: file }, {}, "createFileTools");
  assert.ok(typeof read === "string" && read.includes(marker),
    `readFile 必须把真文件字节读回来（实际：${String(read).slice(0, 200)}）`);
  assert.match(String(read), /^1: /u, "readFile 的返回是带行号的形态");
});

test("issue #1060：createBuiltinNotesTools 返回合法 part，写入后能读回同一份内容", async () => {
  const dir = await makeTmp("part-contract-notes-");
  const part = createBuiltinNotesTools({ notesDir: dir, runId: "shape-run" });
  assertLegacyShapeGone(part, "createBuiltinNotesTools");

  const value = `VALUE_${process.pid}_${Date.now()}`;
  const taken = await assertPositionalCallable(
    part, "note_take", { key: "shape-key", content: value }, { runId: "shape-run" }, "createBuiltinNotesTools",
  );
  assert.equal(JSON.parse(String(taken)).status, "found", "note_take 必须返回 found 信封");
  assert.equal(JSON.parse(String(taken)).key, "shape-key");

  const read = await assertPositionalCallable(
    part, "note_read", { key: "shape-key", scope: "run" }, { runId: "shape-run" }, "createBuiltinNotesTools",
  );
  const payload = JSON.parse(String(read));
  assert.equal(payload.status, "found", "写入后必须读得回来");
  assert.equal(payload.current.content, value, "读回的 content 必须逐字等于写入的 content");

  const missing = JSON.parse(String(await part.executeTool("note_read", { key: "no-such-key", scope: "run" }, {})));
  assert.equal(missing.status, "missing", "没写过的 key 必须是 missing，而不是 found");
});

test("issue #1060：createBuiltinRecallTools 返回合法 part，位置形态逐字取回真账本行", async () => {
  const message = { role: "user", content: `PART_CONTRACT_RECALL_${process.pid}_${Date.now()}` };
  const rows = [{ round: 1, messages: [message] }];
  const part = createBuiltinRecallTools({ readLedgerRows: () => rows });
  assertLegacyShapeGone(part, "createBuiltinRecallTools");

  const found = await assertPositionalCallable(part, "recall_read", { round: 1 }, {}, "createBuiltinRecallTools");
  const payload = JSON.parse(String(found));
  assert.equal(payload.status, "found", `给定轮必须 found（实际：${String(found).slice(0, 200)}）`);
  assert.deepEqual(payload.messages, [message], "取回的消息必须与账本行逐字相等");

  const absent = JSON.parse(String(await part.executeTool("recall_read", { round: 99 }, {})));
  assert.equal(absent.status, "not_folded", "账本里没有的轮必须 not_folded");
});

test("issue #1060：createRecallAskTool 返回合法 part，无 recallProvider 时回 unavailable 信封", async () => {
  const part = createRecallAskTool({ readLedgerRows: () => [] });
  assertLegacyShapeGone(part, "createRecallAskTool");

  // 无 recallProvider 时 recall_ask 返回 unavailable 信封（不抛），位置形态照样接得住。
  const result = await assertPositionalCallable(
    part, "recall_ask", { question: "x", fromRound: 1, toRound: 1 }, {}, "createRecallAskTool",
  );
  const envelope = JSON.parse(String(result));
  assert.equal(envelope.status, "unavailable", "缺端口必须判 unavailable（不是降级、也不是抛）");
  assert.equal(envelope.uncertain, true, "unavailable 信封必须自带 uncertain:true");
  assert.equal(envelope.answer, "");
  assert.deepEqual(envelope.pointers, []);

  const invalid = JSON.parse(String(await part.executeTool("recall_ask", { question: "" }, {})));
  assert.equal(invalid.status, "invalid", "空 question 必须判 invalid");
});

test("issue #1060：createDelegateTool 返回合法 part，未知 action 回 unknown_action 信封", async () => {
  const dir = await makeTmp("part-contract-delegate-");
  const part = createDelegateTool({ runChild: async () => ({ text: "done" }), rosterDir: dir });
  assertLegacyShapeGone(part, "createDelegateTool");
  assert.deepEqual(part.definitions.map((definition) => definition.name), ["delegate"],
    "delegate part 恰好一个定义，名为 delegate");

  const listed = await assertPositionalCallable(part, "delegate", { action: "list" }, {}, "createDelegateTool");
  assert.deepEqual(listed, { ok: true, records: [], corrupt: [], interrupted: [], foreignOwned: [], unverified: [] },
    "空 roster 上 list 必须回全空的 ok 信封");

  const unknown = await assertPositionalCallable(part, "delegate", { action: "bogus" }, {}, "createDelegateTool");
  assert.deepEqual(unknown, { ok: false, reason: "unknown_action", action: "bogus" },
    "未知 action 必须回 unknown_action，而不是抛或静默成功");

  // 位置形态的 name 分发（issue #1093：单一按名分发在 createScene）：非本场景的名字**抛错**且带场景 id。
  await assert.rejects(
    () => part.executeTool("not_delegate", { action: "list" }, {}),
    /未知工具：not_delegate（场景 delegate）/u,
  );
});
