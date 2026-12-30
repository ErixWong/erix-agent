// @ts-check
//
// issue #1285 gap 2（旧行 `origin` 反推，设计稿 §2.1 第 3 条 / §10 P11）：
//   旧 `kind: "message"` 行没有 `origin` ⇒ 读兼容层反推——能确定的填（tool_result⇒tool、
//   assistant⇒model、user 无 tool_result⇒host），推不出的留空（system / 无可判 message）。
//   `origin` 的**权威来源始终是写入方声明**：新通道行自带声明 ⇒ 逐字透传，声明赢过反推。
// 每个判据都配反向证：反推不是把闭集当默认值硬填；声明不被反推覆盖；留空的行仍留空。

import assert from "node:assert/strict";
import test from "node:test";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import {
  inferLegacyMessageOrigin,
  annotateMessageRowOrigins,
  materializeMessageChannelRow,
} from "../../src/store/message-rows.js";

/** @param {any} message */
function legacyMessageRow(message, round = 1, seq = 0) {
  return {
    round,
    roundKey: `r:round:${String(round)}`,
    dedupKey: `r:msg:${String(round)}:${String(seq)}`,
    kind: "message",
    seq,
    messages: [message],
  };
}

// ---- 纯函数：反推口径 -------------------------------------------------------------------------

test("gap2 反推：tool_result⇒tool、assistant⇒model、user 无 tool_result⇒host（对齐写入点）", () => {
  assert.equal(
    inferLegacyMessageOrigin(legacyMessageRow({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] })),
    "tool",
    "带 tool_result 块的行是引擎记录的工具输出 ⇒ tool",
  );
  assert.equal(inferLegacyMessageOrigin(legacyMessageRow({ role: "assistant", content: "hi" })), "model");
  assert.equal(inferLegacyMessageOrigin(legacyMessageRow({ role: "user", content: "hello" })), "host");
});

test("gap2 反推：推不出的留空（system 角色 / 无可判 message）——不承诺可还原", () => {
  assert.equal(inferLegacyMessageOrigin(legacyMessageRow({ role: "system", content: "sys" })), undefined,
    "system 角色不在三类正文写入点里 ⇒ 留空，不猜");
  assert.equal(inferLegacyMessageOrigin({ kind: "message", round: 1, seq: 0, messages: [] }), undefined);
  assert.equal(inferLegacyMessageOrigin({ round: 1, messages: [{ role: "assistant", content: "x" }] }), undefined,
    "非 kind:\"message\" 的行不反推");
});

// ---- 纯函数：materializeMessageChannelRow 声明优先、无声明才反推 --------------------------------

test("gap2 物化：通道行自带的 origin 逐字透传；声明与反推冲突时**声明赢**", () => {
  // 一条 role:user + tool_result 的行，反推会得 tool，但声明是 host ⇒ 必须透传 host（证明是声明不是猜）。
  const declared = materializeMessageChannelRow(
    { round: 2, seq: 1, role: "user", origin: "host", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] } },
    "run",
  );
  assert.equal(declared?.origin, "host", "声明优先");

  // 一条没有 origin 的通道行（外部直写/异常）⇒ 退到反推：assistant ⇒ model。
  const inferred = materializeMessageChannelRow(
    { round: 2, seq: 0, role: "assistant", message: { role: "assistant", content: "hi" } },
    "run",
  );
  assert.equal(inferred?.origin, "model");

  // 一条既无声明、又推不出（system）⇒ origin 这一格根本不写。
  const blank = materializeMessageChannelRow(
    { round: 2, seq: 0, role: "system", message: { role: "system", content: "sys" } },
    "run",
  );
  assert.ok(blank && !Object.hasOwn(blank, "origin"), "推不出就不写 origin，不把闭集当默认值");
});

test("gap2 annotate：只补缺失、不覆盖已有；system 行留空", () => {
  const rows = [
    legacyMessageRow({ role: "assistant", content: "hi" }),
    { ...legacyMessageRow({ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] }, 3, 0), origin: "engine" },
    legacyMessageRow({ role: "system", content: "sys" }, 4, 0),
    { round: 9, roundKey: "r:round:9", kind: "round", response: {} },
  ];
  const out = annotateMessageRowOrigins(rows);
  assert.equal(out[0]?.origin, "model", "assistant 旧行补 model");
  assert.equal(out[1]?.origin, "engine", "已带声明 ⇒ annotate 不覆盖（反向证）");
  assert.ok(!Object.hasOwn(out[2] ?? {}, "origin"), "system 行留空");
  assert.ok(!Object.hasOwn(out[3] ?? {}, "origin"), "非消息行不动");
});

// ---- store 集成：loadRawRows / load 两条读口都补上反推 -----------------------------------------

test("gap2 store 集成：旧轮通道 kind:\"message\" 行经 loadRawRows 读出时带上反推 origin", async () => {
  const store = createMemoryTranscriptStore();
  // 换道前的旧账本形态：正文直接当轮通道 kind:"message" 行写（无 origin）。
  await store.appendRound("run", legacyMessageRow({ role: "assistant", content: "hi" }, 1, 0));
  await store.appendRound("run", legacyMessageRow({ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }, 1, 1));
  await store.appendRound("run", legacyMessageRow({ role: "user", content: "hello" }, 1, 2));
  await store.appendRound("run", legacyMessageRow({ role: "system", content: "sys" }, 1, 3));

  const raw = await store.loadRawRows("run");
  const byKind = raw.filter((/** @type {any} */ r) => r.kind === "message");
  assert.equal(byKind.length, 4);
  assert.deepEqual(
    byKind.map((/** @type {any} */ r) => r.origin),
    ["model", "tool", "host", undefined],
    "三类能确定的填齐、system 留空",
  );
});

test("gap2 store 集成：新通道行的**声明** origin 经 loadRawRows 逐字带出，不被反推改写", async () => {
  const store = createMemoryTranscriptStore();
  // role:user + tool_result ⇒ 反推会是 tool；声明 host ⇒ 应读出 host（证明读侧尊重声明）。
  await store.appendMessage("run", {
    round: 1, seq: 0, role: "user", origin: "host",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] },
  });
  const raw = await store.loadRawRows("run");
  const row = raw.find((/** @type {any} */ r) => r.kind === "message");
  assert.equal(row?.origin, "host", "声明 origin 逐字带出");
});
