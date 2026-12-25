// @ts-check
// issue #1221 —— `delegate` 把模型填的 `background` **透给宿主注入的 `runChild`**。
//
// 缺陷本体：库自己读 `background`（决定等不等子 run），却从未把它放进交给宿主的 request，
// 于是宿主分不出前台/后台，没法决定「后台子 run 在父 abort 时该不该跟着取消」。
// 钉死两件事（都是字面断言）：
//   1. `background: true` ⇒ request 里 `background === true`；
//   2. 不填 / 显式 `false` ⇒ **键不存在**（`Object.hasOwn(...) === false`，不是 `false`）——
//      「不给的字段不写」纪律，省略即前台。
//
// 离线：假 `runChild` 直接返回 `{ text: "ok", termination: "end_turn" }`，零网络、零子进程；
// 临时目录走 `test/helpers/tmp.js`（自带收尾）。
import assert from "node:assert/strict";
import test from "node:test";

import { createDelegateTool } from "../src/tools/delegation/tool.js";
import { makeTmp } from "./helpers/tmp.js";

/**
 * 装配一个把宿主 request 全部捕获下来的 `delegate` 工具。
 * @param {string} prefix 临时目录前缀
 * @returns {Promise<{ tool: ReturnType<typeof createDelegateTool>, seen: any[] }>}
 */
async function assemble(prefix) {
  const rosterDir = await makeTmp(prefix);
  /** @type {any[]} */
  const seen = [];
  const tool = createDelegateTool({
    runChild: async (/** @type {any} */ request) => {
      seen.push(request);
      return { text: "ok", termination: "end_turn" };
    },
    rosterDir,
  });
  return { tool, seen };
}

test("#1221：background: true ⇒ 宿主 runChild 的 request 里 background === true", async () => {
  const { tool, seen } = await assemble("erix-delegate-1221-bg-");

  const started = await tool.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  assert.equal(started.ok, true);
  assert.equal(seen.length, 1);

  const request = seen[0];
  assert.equal(request.background, true);
  // request 仍是那次「库生成子身份 + signal」的调用，没被顺手改坏。
  assert.equal(request.task, "t");
  assert.equal(request.parentRunId, "p");
  assert.equal(typeof request.runId, "string");
  assert.ok(request.signal instanceof AbortSignal);

  await Promise.resolve(); // 让后台收尾排上微任务，再退出用例
});

test("#1221：不填 background ⇒ request 里该键不存在（省略即前台，不是 false）", async () => {
  const { tool, seen } = await assemble("erix-delegate-1221-fg-");

  const ran = await tool.executeTool(
    "delegate",
    { action: "run", task: "t" },
    { runId: "p" },
  );
  assert.equal(ran.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(Object.hasOwn(seen[0], "background"), false);
});

test("#1221：显式 background: false ⇒ 该键同样不存在", async () => {
  const { tool, seen } = await assemble("erix-delegate-1221-false-");

  const ran = await tool.executeTool(
    "delegate",
    { action: "run", task: "t", background: false },
    { runId: "p" },
  );
  assert.equal(ran.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(Object.hasOwn(seen[0], "background"), false);
});
