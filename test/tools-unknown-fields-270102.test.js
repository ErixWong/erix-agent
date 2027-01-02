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
