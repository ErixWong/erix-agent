// @ts-check
// issue #1343：schema 声明 `additionalProperties: false` 的工具有两件事要钉住——
//   ① 校验器必须真按 `additionalProperties:false` 拒未知键（以前只查 required/类型/maxLength，
//      模型传的 `timeout` 等参数被伪装成有效配置静默吞掉，实测 69 次）；
//   ② exec 给模型一个能用的 `timeoutMs`，透到 `getCommandTimeoutMs` 并受既有 `ceilingMs` 收口
//      （真机 e2e 撞 120s 天花板被杀，实测 6 次）。
// 口径来源：`src/tools/registry.js` 的 `validationError`（经 `createToolRegistry` →
// `assembleToolSurface` → `createCliTools`），以及 `bin/tools.js` 的 `getCommandTimeoutMs`。
import assert from "node:assert/strict";
import test from "node:test";

import { getCommandTimeoutMs } from "../bin/tools.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { assembleToolSurface } from "../src/tools/surface.js";
import { makeTmp } from "./helpers/tmp.js";

/** 显式配置（ERIX_EXEC_TIMEOUT_MS）优先级高于 requestedMs，会盖掉本用例的取值断言：进用例前摘掉。 */
function withoutExplicitEnv(fn) {
  const saved = process.env.ERIX_EXEC_TIMEOUT_MS;
  delete process.env.ERIX_EXEC_TIMEOUT_MS;
  return async (...args) => {
    try {
      return await fn(...args);
    } finally {
      if (saved === undefined) delete process.env.ERIX_EXEC_TIMEOUT_MS;
      else process.env.ERIX_EXEC_TIMEOUT_MS = saved;
    }
  };
}

async function cli() {
  const dir = await makeTmp("unknown-fields-");
  const { createCliTools } = await import("../bin/tools.js");
  return createCliTools({ cwd: dir, todo: false });
}

test("exec 带未知键 timeout ⇒ 明确拒绝且不执行（#1343 ①）", async () => {
  const cliTools = await cli();
  const result = await cliTools.executeTool("exec", { command: "echo hi", timeout: "5000" }, {});
  assert.equal(typeof result, "string");
  assert.match(result, /unknown field/u, "必须点名未知字段");
  assert.match(result, /timeout/u, "错误文案要包含被拒的键名");
  assert.match(result, /exec/u, "错误文案要点名工具");
  assert.doesNotMatch(result, /hi/, "拒绝时不得执行命令（否则不会回显 echo 的输出）");
});

test("exec 带任意未知键 bogus ⇒ 同样拒绝（#1343 ①）", async () => {
  const cliTools = await cli();
  const result = await cliTools.executeTool("exec", { command: "echo hi", bogus: "x" }, {});
  assert.match(result, /unknown field/u);
  assert.match(result, /bogus/u);
  assert.doesNotMatch(result, /hi/, "拒绝时不得执行命令");
});

test("exec 带合法 timeoutMs ⇒ 正常执行（#1343 ②）", async () => {
  const cliTools = await cli();
  const result = await cliTools.executeTool("exec", { command: "echo hi", timeoutMs: 1000 }, {});
  assert.equal(typeof result, "string");
  assert.match(result, /hi/, "合法入参要真的执行");
  assert.doesNotMatch(result, /unknown field/u);
});

test("getCommandTimeoutMs 采纳 requestedMs，但仍被 ceilingMs 收口（#1343 ②）", withoutExplicitEnv(async () => {
  // 无天花板：模型的 300000ms 直接生效（默认 120s 档不该再是天花板）。
  assert.equal(getCommandTimeoutMs("node --test", { requestedMs: 300000 }), 300000);
  // 天花板收口：装配处算出的 execCeilingMs 不许被绕过。
  assert.equal(
    getCommandTimeoutMs("node --test", { requestedMs: 300000, ceilingMs: 240000 }),
    240000,
    "天花板必须收口：requestedMs 高于 ceilingMs 时取 ceilingMs",
  );
  // 不传 requestedMs 时行为不变（普通命令 120s 档）。
  assert.equal(getCommandTimeoutMs("node --test", {}), 120000);
}));

test("exec（CLI registry）带 __erix ⇒ 也被拒（#1343 评审：豁免不再属于共享校验器）", async () => {
  const cliTools = await cli();
  const result = await cliTools.executeTool("exec", { command: "echo hi", __erix: { runId: "r" } }, {});
  assert.match(result, /unknown field/u, "CLI 面不注 __erix ⇒ 必须照拒");
  assert.match(result, /__erix/u, "错误文案要包含 __erix");
  assert.doesNotMatch(result, /hi/, "拒绝时不得执行");
});

test("createToolRegistry 默认拒 __erix，传 internalInputFields 才豁免（#1343 评审）", async () => {
  const schema = { name: "t", inputSchema: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false } };
  const executor = () => "ran";
  // 默认（不传 internalInputFields）：__erix 算未知字段。
  const plain = createToolRegistry({ executors: { t: executor }, schemas: [schema] });
  assert.match(await plain.executeTool("t", { a: "x", __erix: { runId: "r" } }), /unknown field .*__erix/u);
  // 显式声明内部注入键：__erix 放行、进到 executor。
  const scoped = createToolRegistry({ executors: { t: executor }, schemas: [schema], internalInputFields: ["__erix"] });
  assert.equal(await scoped.executeTool("t", { a: "x", __erix: { runId: "r" } }), "ran");
  // 即便豁免了 __erix，其它多余键仍被拒。
  assert.match(await scoped.executeTool("t", { a: "x", __erix: {}, bogus: 1 }), /unknown field .*bogus/u);
});

test("exec 带 timeoutMs 非正值 ⇒ 明确拒绝（#1343 评审）", async () => {
  const cliTools = await cli();
  for (const bad of [0, -5]) {
    const result = await cliTools.executeTool("exec", { command: "echo hi", timeoutMs: bad }, {});
    assert.match(result, /timeoutMs/u, `错误文案要点名字段（timeoutMs=${bad}）`);
    assert.match(result, /minimum/u, `要报下界而非静默回落（timeoutMs=${bad}）`);
    assert.doesNotMatch(result, /hi/, `非正值不得执行（timeoutMs=${bad}）`);
  }
});

test("exec 带 timeoutMs:1 ⇒ 不被 minimum 拒（#1343 评审：minimum 边界不拦正当值）", async () => {
  const cliTools = await cli();
  const result = await cliTools.executeTool("exec", { command: "echo hi", timeoutMs: 1 }, {});
  assert.equal(typeof result, "string");
  // 下界处的正当值 1 必须过校验（不是 below-minimum / unknown-field）。
  // 不断言回显 hi：1ms 天花板下 echo 偶尔来不及会返回超时文本，那也是「已过校验」的合法结果。
  assert.doesNotMatch(result, /minimum/u, "下界处的正当值不得被当越界拒掉");
  assert.doesNotMatch(result, /unknown field/u);
});

// —— 以下：#1343 二轮评审 ——

test("assembleToolSurface 按工具限定豁免：__erix 只放行给声明它的 part 的工具（#1343 二轮 SF1）", async () => {
  const partNotes = {
    id: "notes",
    summary: "s",
    definitions: [{ name: "note_take", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false } }],
    internalInputFields: ["__erix"],
    executeTool: async (name) => `ran:${name}`,
  };
  const partOther = {
    definitions: [{ name: "other", inputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false } }],
    executeTool: async (name) => `ran:${name}`,
  };
  const surface = assembleToolSurface({ parts: [partNotes, partOther] });
  // notes 工具带 __erix ⇒ 豁免、进 executor。
  assert.equal(await surface.executeTool("note_take", { key: "k", __erix: { runId: "r" } }), "ran:note_take");
  // 同一面上的另一个 additionalProperties:false 工具带 __erix ⇒ 必须被拒（不再连带豁免）。
  assert.match(await surface.executeTool("other", { a: "x", __erix: {} }), /unknown field .*__erix/u);
});

test("createToolRegistry internalInputFieldsByTool：豁免只作用于声明它的那个工具（#1343 二轮 SF1）", async () => {
  const mk = (name) => ({ name, inputSchema: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false } });
  const ex = (name) => () => `ran:${name}`;
  const reg = createToolRegistry({
    executors: { x: ex("x"), y: ex("y") },
    schemas: [mk("x"), mk("y")],
    internalInputFieldsByTool: { x: ["__erix"] },
  });
  assert.equal(await reg.executeTool("x", { a: "v", __erix: {} }), "ran:x");
  assert.match(await reg.executeTool("y", { a: "v", __erix: {} }), /unknown field .*__erix/u);
});

test("exec 带 timeoutMs 超过上界 ⇒ 被 schema 拒（#1343 二轮 SF2）", async () => {
  const cliTools = await cli();
  const result = await cliTools.executeTool("exec", { command: "echo hi", timeoutMs: 2147483648 }, {});
  assert.match(result, /timeoutMs/u, "错误文案要点名字段");
  assert.match(result, /maximum/u, "要报上界（超过 Node 定时器上限会被截成 1ms）");
  assert.doesNotMatch(result, /hi/, "超限值不得执行");
});

test("getCommandTimeoutMs 对超大 requested 钳到 <= 2147483647（#1343 二轮 SF2）", withoutExplicitEnv(() => {
  const capped = getCommandTimeoutMs("node --test", { requestedMs: 5_000_000_000 });
  assert.ok(capped <= 2_147_483_647, `超大 requested 必须被钳到 Node 定时器上限，实际 ${capped}`);
  assert.equal(capped, 2_147_483_647);
}));
