// @ts-check
// issue #1093（M1）：通用场景工厂 `createScene` 的三条 fail-loud 判据 + 分发骨架正向。
//   1. 工具缺 `execute` ⇒ **当场 `TypeError`**（不静默降级成「声明了但跑不了」）；
//   2. 场景内工具名重复 ⇒ 抛错；
//   3. `executeTool` 未知名字 ⇒ 抛错且**消息里带场景 id**。
import assert from "node:assert/strict";
import test from "node:test";

import { createScene } from "../src/tools/scene.js";

/** 一个最小合法工具条目（不绑定任何构造期依赖）。 */
function tool(name, extra = {}) {
  return {
    name,
    description: `${name} 描述`,
    inputSchema: { type: "object" },
    execute: (input, context) => ({ ran: name, input, context }),
    ...extra,
  };
}

test("createScene 构造最小场景：产 definitions + 按名分发（位置 + 结构化）", async () => {
  const scene = createScene({ id: "fs", summary: "读写文件", tools: [tool("readFile")] });
  assert.equal(scene.id, "fs");
  assert.equal(scene.summary, "读写文件");
  // definitions 逐字保留除 execute 外的字段（键顺序、值都不动），不泄漏 execute。
  assert.equal(scene.definitions.length, 1);
  assert.equal(scene.definitions[0].name, "readFile");
  assert.equal(scene.definitions[0].description, "readFile 描述");
  assert.deepEqual(Object.keys(scene.definitions[0]), ["name", "description", "inputSchema"]);
  assert.equal(scene.definitions[0].execute, undefined);

  const viaPositional = await scene.executeTool("readFile", { path: "a" }, { round: 1 });
  assert.deepEqual(viaPositional, { ran: "readFile", input: { path: "a" }, context: { round: 1 } });

  const viaStructured = await scene.executeTool({
    id: "toolu_1",
    name: "readFile",
    input: { path: "b" },
    context: { round: 2 },
    signal: "SIG",
  });
  // 结构化：id→context.toolUseId、顶层 signal→context.signal，context 其余字段透传。
  assert.deepEqual(viaStructured, {
    ran: "readFile",
    input: { path: "b" },
    context: { round: 2, toolUseId: "toolu_1", signal: "SIG" },
  });
});

test("fail-loud ①：工具缺 execute ⇒ 当场 TypeError", () => {
  const { execute: _drop, ...noExecute } = tool("readFile");
  assert.throws(
    () => createScene({ id: "fs", summary: "读写文件", tools: [noExecute] }),
    (err) => err instanceof TypeError && /execute/u.test(err.message),
  );
});

test("fail-loud ②：场景内工具名重复 ⇒ 抛错", () => {
  assert.throws(
    () => createScene({ id: "fs", summary: "读写文件", tools: [tool("a"), tool("a")] }),
    /重复/u,
  );
});

test("fail-loud ③：未知工具名 ⇒ 抛错且消息带场景 id", async () => {
  const scene = createScene({ id: "fs", summary: "读写文件", tools: [tool("readFile")] });
  await assert.rejects(() => scene.executeTool("nope", {}, {}), /未知工具：nope（场景 fs）/u);
  await assert.rejects(
    () => scene.executeTool({ id: "x", name: "ghost", input: {}, context: {} }),
    /未知工具：ghost（场景 fs）/u,
  );
});

test("createScene 校验：id/summary 缺失、tools 非数组、exposure/replay 非法值都抛", () => {
  assert.throws(() => createScene({ summary: "x", tools: [] }), TypeError);
  assert.throws(() => createScene({ id: "fs", tools: [] }), TypeError);
  assert.throws(() => createScene({ id: "fs", summary: "x", tools: "nope" }), TypeError);
  assert.throws(
    () => createScene({ id: "fs", summary: "x", tools: [tool("a", { exposure: "eager" })] }),
    /exposure/u,
  );
  assert.throws(
    () => createScene({ id: "fs", summary: "x", tools: [tool("a", { replay: "maybe" })] }),
    /replay/u,
  );
  // undefined 的 exposure / replay 合法（装配器按 direct 处理并留痕）。
  assert.doesNotThrow(() => createScene({ id: "fs", summary: "x", tools: [tool("a", { exposure: undefined })] }));
});
