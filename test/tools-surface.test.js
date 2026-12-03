// issue #1060（M2）：唯一装配点 `assembleToolSurface` 的单测。
//
// 覆盖工单判据：
//   1. 重名**先到者赢** + `errors` 记一条 `{name, error}`（不静默覆盖）；
//   2. 空 parts ⇒ 返回空面、不抛；
//   3. `context` / `signal` 原样透传给 part 的位置形态 `executeTool`；
//   4. 未知工具报错文案与今天一致（`Unknown tool: ${name}`，返回不抛）；
//   5. 输入校验由 createToolRegistry 承担，行为与库内其余工具面一致；
//   6. （评审 F3）part 缺 `executeTool` ⇒ 整份跳过；`definition.name` 非法 ⇒ 只跳那一条；两者都留痕；
//   7. （评审 F2）bin 侧「未知工具」是**抛**，`createCliExecuteTool` 是那份唯一实现；
//   8. （评审 N3）bin 侧当前的 part 组合装配后 `errors` 为空，且进面的每个定义都有执行器。
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { assembleToolSurface } from "../src/tools/surface.js";
import { assembleToolSurface as viaToolsIndex, createBuiltinNotesTools } from "../src/tools/index.js";
import { makeTmp } from "./helpers/tmp.js";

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

test("part 没有 executeTool ⇒ 整份跳过（定义不进面）+ errors 记一条（评审 F3）", async () => {
  const part = {
    definitions: [
      { name: "noexec", inputSchema: { type: "object", properties: {} } },
      { name: "noexec2", inputSchema: { type: "object", properties: {} } },
    ],
  };
  const surface = assembleToolSurface({ parts: [part] });
  assert.deepEqual(surface.definitions, [], "定义不能单独进面：那只会造出模型可见但永远跑不了的工具");
  assert.deepEqual(Object.keys(surface.executors), []);
  assert.equal(surface.errors.length, 1, "整份只记一条，不是每个定义一条");
  assert.equal(surface.errors[0].name, "noexec", "留痕用第一个定义的 name");
  assert.equal(surface.errors[0].error, "part 缺少 executeTool，整份跳过");
  // 不在面上的名字回到「未知工具」口径（库面：返回不抛）。
  assert.equal(await surface.executeTool("noexec", {}), "Unknown tool: noexec");

  // executeTool 存在但不是函数 ⇒ 同样整份跳过。
  const notFn = assembleToolSurface({
    parts: [{ definitions: [{ name: "x", inputSchema: { type: "object", properties: {} } }], executeTool: "nope" }],
  });
  assert.deepEqual(notFn.definitions, []);
  assert.equal(notFn.errors.length, 1);

  // 一个拿不出合法 name 的坏 part ⇒ 留痕兜底 "(part)"，不抛也不静默。
  const nameless = assembleToolSurface({ parts: [{}] });
  assert.deepEqual(nameless.errors, [{ name: "(part)", error: "part 缺少 executeTool，整份跳过" }]);
});

test("definition.name 缺失/非法 ⇒ 只跳过那一条 + errors 记一条（评审 F3）", async () => {
  const part = {
    definitions: [
      { name: "good1", inputSchema: { type: "object", properties: {} } },
      { inputSchema: { type: "object", properties: {} } },
      { name: "", inputSchema: { type: "object", properties: {} } },
      { name: 42, inputSchema: { type: "object", properties: {} } },
      { name: "good2", inputSchema: { type: "object", properties: {} } },
    ],
    executeTool: async (name) => `ran:${name}`,
  };
  const surface = assembleToolSurface({ parts: [part] });
  assert.deepEqual(surface.definitions.map((definition) => definition.name), ["good1", "good2"],
    "合法定义不受坏邻居影响；非法的不能进面");
  assert.equal(surface.errors.length, 3, "无 name / 空串 / 非字符串各一条");
  assert.deepEqual(surface.errors.map((issue) => issue.name), ["", "", "42"]);
  for (const issue of surface.errors) {
    assert.match(issue.error, /缺少非空字符串 name，已跳过/u);
  }
  assert.equal(await surface.executeTool("good2", {}), "ran:good2");
});

test("bin 侧「未知工具」是抛：createCliExecuteTool 是唯一实现（评审 F2）", async () => {
  const { createCliExecuteTool, formatToolSurfaceError } = await import("../bin/tools.js");
  const part = {
    definitions: [{ name: "known", inputSchema: { type: "object", properties: {} } }],
    executeTool: async () => "ok",
  };
  const surface = assembleToolSurface({ parts: [part] });
  // 库面口径：未注册名返回文案不抛。
  assert.equal(await surface.executeTool("nope", {}), "Unknown tool: nope");
  // CLI 口径：同一个面、同一个名字必须抛，已注册名字正常转发（含 context 透传）。
  const seen = [];
  const executeTool = createCliExecuteTool(surface, { onExecute: (name) => seen.push(name) });
  await assert.rejects(() => executeTool("nope", {}), /^Error: 未知工具：nope$/u);
  assert.deepEqual(seen, [], "抛之前不得记账（只有真执行才算执行过）");
  const signal = new AbortController().signal;
  assert.equal(await executeTool("known", { a: 1 }, { runId: "r", signal }), "ok");
  assert.deepEqual(seen, ["known"]);
  // 告警文案只有一份来源（cli / repl 共用）。
  assert.equal(formatToolSurfaceError({ name: "x", error: "e" }), "警告：工具装配：x：e");
});

test("createCliTools 未注册名仍按旧口径抛（评审 F2 的行为钉住）", async () => {
  const dir = await makeTmp("surface-cli-tools-");
  const { createCliTools } = await import("../bin/tools.js");
  const cliTools = createCliTools({ cwd: dir, todo: false });
  assert.equal(cliTools.getLastToolMetadata(), undefined);
  await assert.rejects(() => cliTools.executeTool("no_such_tool", {}), /^Error: 未知工具：no_such_tool$/u);
  assert.equal(cliTools.getLastToolMetadata(), undefined, "抛的时候不能顺手记 lastToolMetadata");
  await cliTools.executeTool("exec", { command: "true" }, {});
  assert.deepEqual(cliTools.getLastToolMetadata(), { name: "exec" });
});

test("bin 当前 part 组合（cli + skill + notes）装配 errors 为空（评审 N3 前置）", async () => {
  const dir = await makeTmp("surface-bin-parts-");
  const { createCliTools } = await import("../bin/tools.js");
  const { buildSkillTools } = await import("../bin/skills.js");
  const cliTools = createCliTools({ cwd: dir, todo: true });
  // skillsDir 单目录覆盖 ⇒ 只看这个空目录，不碰真实 ~/.erix。
  const skillTools = await buildSkillTools({
    cwd: dir,
    skillsDir: dir,
    builtinNames: cliTools.tools.map((tool) => tool.name),
  });
  const notesAssembler = createBuiltinNotesTools({ notesDir: path.join(dir, "notes"), runId: "surface-run" });
  const surface = assembleToolSurface({ parts: [cliTools, skillTools, notesAssembler] });
  assert.deepEqual(surface.errors, [], "当前组合不得产生任何装配留痕（否则启动就喷告警）");
  assert.ok(surface.definitions.some((definition) => definition.name === "note_take"), "notes part 真进了面");
  for (const definition of surface.definitions) {
    assert.equal(typeof surface.executors[definition.name], "function",
      `进面的 ${definition.name} 必须有执行器（F3：可见即可执行）`);
  }
});

test("createCliExecuteTool 走 registry：原型链名字仍抛、缺必填字段返回校验错误（评审第 4 轮）", async () => {
  const { createCliExecuteTool } = await import("../bin/tools.js");
  const part = {
    definitions: [{
      name: "needs",
      inputSchema: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
    }],
    executeTool: async (_name, input) => `ran:${input.v}`,
  };
  const surface = assembleToolSurface({ parts: [part] });
  const executeTool = createCliExecuteTool(surface);
  // 原型链上的名字（toString / constructor）必须按「未知工具」抛，不得被当成工具执行。
  await assert.rejects(() => executeTool("toString", {}), /^Error: 未知工具：toString$/u);
  await assert.rejects(() => executeTool("constructor", {}), /^Error: 未知工具：constructor$/u);
  // 缺必填字段：必须拿到 registry 的校验文案，而不是把 undefined 递给执行器。
  assert.equal(await executeTool("needs", {}),
    'Tool needs input is missing required field "v"');
  assert.equal(await executeTool("needs", { v: "ok" }), "ran:ok");
});
