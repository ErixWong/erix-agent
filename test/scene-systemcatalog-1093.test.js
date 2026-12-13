// @ts-check
// issue #1093 F3：`systemCatalog` 只该返回 `string | undefined`，非法返回值（null / 对象 / Promise）
//   以前被 `joinFixedAndCatalog` 静默当「没有目录」吐掉，现在 fail-loud（TypeError）。
//   判据：返回 null / {} / Promise.resolve("x") 三种都抛 TypeError；返回 undefined / "" 不抛且
//   **不追加空行**（system 逐字只有固定前缀——wrapup 关掉，故整段就是固定 system）。
// 离线脚本化假 provider，不调真实 API。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";

const FIXED_SYSTEM = "固定前缀：systemCatalog 非法返回必须当场抛，合法返回不追加空行。";
const endTurn = (/** @type {string} */ text) => ({ content: [{ type: "text", text }], stopReason: "end_turn" });

/** @param {() => any} systemCatalog @param {any[]} replies */
function runWith(systemCatalog, replies) {
  return runDirect({
    provider: createFakeProvider(replies),
    systemCatalog,
    tools: [],
    executeTool: async () => "done",
    store: createMemoryTranscriptStore(),
    runId: "1093-f3",
    config: {
      run: { maxRounds: 3, completion: false, reflection: false, stallDetection: false },
      input: { system: FIXED_SYSTEM, wrapup: false },
    },
    seed: "随便说点什么。",
  });
}

test("F3 systemCatalog 返回 null ⇒ TypeError（不再静默当没目录）", async () => {
  await assert.rejects(
    () => runWith(() => null, [endTurn("终稿")]),
    (err) => err instanceof TypeError && /string or undefined/u.test(err.message),
  );
});

test("F3 systemCatalog 返回对象 {} ⇒ TypeError", async () => {
  await assert.rejects(
    () => runWith(() => ({}), [endTurn("终稿")]),
    (err) => err instanceof TypeError && /string or undefined/u.test(err.message),
  );
});

test("F3 systemCatalog 返回 Promise（未 await 的异步返回）⇒ TypeError", async () => {
  await assert.rejects(
    () => runWith(() => Promise.resolve("x"), [endTurn("终稿")]),
    (err) => err instanceof TypeError && /string or undefined/u.test(err.message),
  );
});

test("F3 systemCatalog 返回 undefined ⇒ 不抛，且不追加空行（system 逐字 = 固定前缀）", async () => {
  const provider = createFakeProvider([endTurn("终稿")]);
  const result = await runDirect({
    provider,
    systemCatalog: () => undefined,
    tools: [],
    executeTool: async () => "done",
    store: createMemoryTranscriptStore(),
    runId: "1093-f3-undef",
    config: {
      run: { maxRounds: 3, completion: false, reflection: false, stallDetection: false },
      input: { system: FIXED_SYSTEM, wrapup: false },
    },
    seed: "x",
  });
  assert.equal(result.termination?.reason, "end_turn");
  assert.equal(provider.requests[0].system, FIXED_SYSTEM, "undefined ⇒ 整段 system 逐字只有固定前缀");
});

test("F3 systemCatalog 返回 \"\" ⇒ 不抛，且不追加空行（system 逐字 = 固定前缀）", async () => {
  const provider = createFakeProvider([endTurn("终稿")]);
  const result = await runDirect({
    provider,
    systemCatalog: () => "",
    tools: [],
    executeTool: async () => "done",
    store: createMemoryTranscriptStore(),
    runId: "1093-f3-empty",
    config: {
      run: { maxRounds: 3, completion: false, reflection: false, stallDetection: false },
      input: { system: FIXED_SYSTEM, wrapup: false },
    },
    seed: "x",
  });
  assert.equal(result.termination?.reason, "end_turn");
  assert.equal(provider.requests[0].system, FIXED_SYSTEM, "空串 ⇒ 不追加空行，system 逐字 = 固定前缀");
});

test("F3（三审）systemCatalog 返回**被拒绝的** Promise ⇒ TypeError，且不留未处理拒绝", async () => {
  // 关键：这里同步抛 TypeError，但那个 Promise 也必须被观察——否则 Node 会报
  // `UnhandledPromiseRejection`（node --test 会把它记成一次失败/告警）。
  let rejectedObserved = false;
  const rejection = new Error("boom");
  await assert.rejects(
    () => runWith(() => Promise.reject(rejection), [endTurn("终稿")]),
    (err) => err instanceof TypeError && /string or undefined/u.test(err.message),
  );
  // 给微任务一轮机会：若没有观察器，这里会触发未处理拒绝。
  await new Promise((resolve) => setImmediate(resolve));
  rejectedObserved = true;
  assert.equal(rejectedObserved, true, "跑完这一轮（未处理拒绝会让本测试整体失败）");
});
