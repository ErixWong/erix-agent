// issue #1060（M2）：唯一装配点 `assembleToolSurface` 的单测。
//
// 覆盖工单判据：
//   1. 重名**先到者赢** + `errors` 记一条 `{name, error}`（不静默覆盖）；
//   2. 空 parts ⇒ 返回空面、不抛；
//   3. `context` / `signal` 原样透传给 part 的位置形态 `executeTool`；
//   4. 未知工具报错文案与今天一致（`Unknown tool: ${name}`，返回不抛）；
//   5. 输入校验由 createToolRegistry 承担，行为与库内其余工具面一致。
import assert from "node:assert/strict";
import test from "node:test";

import { assembleToolSurface } from "../src/tools/surface.js";
import { assembleToolSurface as viaToolsIndex } from "../src/tools/index.js";

test("assembleToolSurface 与 bin/tools.js re-export 指向同一实现", async () => {
  assert.equal(viaToolsIndex, assembleToolSurface);
  const { assembleToolSurface: viaBin } = await import("../bin/tools.js");
  assert.equal(viaBin, assembleToolSurface);
});

test("空 parts ⇒ 空面且不抛", async () => {
  const surface = assembleToolSurface({ parts: [] });
  assert.deepEqual(surface.definitions, []);
  assert.deepEqual(surface.errors, []);
  assert.deepEqual(Object.keys(surface.executors), []);
  // 空面上任何名字都是未知工具，返回文案而非抛。
  assert.equal(await surface.executeTool("whatever", {}), "Unknown tool: whatever");
  // 完全不给 parts 也不炸。
  const noParts = assembleToolSurface();
  assert.deepEqual(noParts.definitions, []);
});

test("重名先到者赢：保留先到的执行器并往 errors 记一条", async () => {
  const first = {
    definitions: [{ name: "x", inputSchema: { type: "object", properties: {} } }],
    executeTool: async () => "first",
  };
  const second = {
    definitions: [{ name: "x", inputSchema: { type: "object", properties: {} } }],
    executeTool: async () => "second",
  };
  const surface = assembleToolSurface({ parts: [first, second] });
  assert.deepEqual(surface.definitions.map((d) => d.name), ["x"], "definitions 里重名只留一条");
  assert.equal(await surface.executeTool("x", {}), "first", "先到者的执行器胜出");
  assert.equal(surface.errors.length, 1, "重名必须留痕一条");
  assert.equal(surface.errors[0].name, "x");
  assert.equal(typeof surface.errors[0].error, "string");
  assert.match(surface.errors[0].error, /工具名冲突/);
});

test("context / signal 原样透传给 part 的位置形态 executeTool", async () => {
  let seen;
  const part = {
    definitions: [{ name: "echo", inputSchema: { type: "object", properties: {} } }],
    executeTool: async (name, input, context) => { seen = { name, input, context }; return "ok"; },
  };
  const surface = assembleToolSurface({ parts: [part] });
  const signal = new AbortController().signal;
  const result = await surface.executeTool("echo", { a: 1 }, { runId: "r1", signal });
  assert.equal(result, "ok");
  assert.equal(seen.name, "echo", "装配器用位置形态把 name 传进去");
  assert.deepEqual(seen.input, { a: 1 });
  assert.equal(seen.context.runId, "r1");
  assert.equal(seen.context.signal, signal, "signal 必须随 context 原样到达 part");
});

test("未知工具报错文案与今天一致（返回不抛）", async () => {
  const part = {
    definitions: [{ name: "known", inputSchema: { type: "object", properties: {} } }],
    executeTool: async () => "ok",
  };
  const surface = assembleToolSurface({ parts: [part] });
  assert.equal(await surface.executeTool("nope", {}), "Unknown tool: nope");
});

test("输入校验由 createToolRegistry 承担（缺必填返回错误字符串）", async () => {
  const part = {
    definitions: [{ name: "needs", inputSchema: { type: "object", properties: { v: { type: "string" } }, required: ["v"] } }],
    executeTool: async () => "ran",
  };
  const surface = assembleToolSurface({ parts: [part] });
  assert.equal(await surface.executeTool("needs", {}),
    'Tool needs input is missing required field "v"');
  assert.equal(await surface.executeTool("needs", { v: "hi" }), "ran");
});

test("定义有、但 part 没 executeTool ⇒ 该名字是未知工具（执行器缺席）", async () => {
  const part = { definitions: [{ name: "noexec", inputSchema: { type: "object", properties: {} } }] };
  const surface = assembleToolSurface({ parts: [part] });
  assert.deepEqual(surface.definitions.map((d) => d.name), ["noexec"]);
  assert.equal(await surface.executeTool("noexec", {}), "Unknown tool: noexec");
});
