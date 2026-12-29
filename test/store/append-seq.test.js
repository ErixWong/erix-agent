// @ts-check
//
// issue #1279（store v2 阶段 3-c）：`append_seq` 跨表全局序。覆盖三层：
//   · 纯函数口径（`src/store/append-seq.js`）：分配、排序、非可枚举隐藏。
//   · store 集成（`src/store/transcript-core.js`）：三张表共用一个序列、幂等重放保留原号、
//     `load()` 顺序与今天逐条一致、旧数据（无号）近似回退落盘顺序。
//   · 三处「过去依赖行位置」的消费点改吃 `append_seq`——每个都配一个**能红**用例：喂入乱序但带号的
//     行，正确实现按 `append_seq` 得到与有序输入一致的结果；若退回信任数组位置就会算错。

import assert from "node:assert/strict";
import test from "node:test";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import {
  maxAppendSeq, nextAppendSeq, readAppendSeq, sortByAppendSeq, hideAppendSeq, stripAppendSeq,
} from "../../src/store/append-seq.js";
import { foldMessageRows } from "../../src/store/message-rows.js";
import { countResumeAnchor } from "../../src/loop/resume-manager.js";

// ---- 纯函数口径 -----------------------------------------------------------------------------

test("append_seq 纯函数：readAppendSeq 只认安全正整数，其余算无号", () => {
  assert.equal(readAppendSeq({ append_seq: 1 }), 1);
  assert.equal(readAppendSeq({ append_seq: 0 }), 0);
  assert.equal(readAppendSeq({ append_seq: -1 }), undefined);
  assert.equal(readAppendSeq({ append_seq: 1.5 }), undefined);
  assert.equal(readAppendSeq({ append_seq: "3" }), undefined);
  assert.equal(readAppendSeq({}), undefined);
  assert.equal(readAppendSeq(null), undefined);
});

test("append_seq 纯函数：maxAppendSeq / nextAppendSeq 跨表取 max+1，无号行不计", () => {
  assert.equal(maxAppendSeq([]), 0);
  assert.equal(maxAppendSeq([{ append_seq: 2 }, { x: 1 }, { append_seq: 7 }, { append_seq: -1 }]), 7);
  assert.equal(nextAppendSeq([[{ append_seq: 3 }], [{ append_seq: 9 }, {}], []]), 10);
  assert.equal(nextAppendSeq([[], [], []]), 1); // 空账本从 1 起
});

test("append_seq 排序：全有号按号排（兜物理乱序），含无号回退入参顺序（近似回填）", () => {
  const scrambled = [{ k: "c", append_seq: 3 }, { k: "a", append_seq: 1 }, { k: "b", append_seq: 2 }];
  assert.deepEqual(sortByAppendSeq(scrambled).map((r) => r.k), ["a", "b", "c"]);
  // 混合（含一条无号）⇒ 原样保持入参顺序，绝不跨号硬排。
  const mixed = [{ k: "x", append_seq: 9 }, { k: "y" }, { k: "z", append_seq: 2 }];
  assert.deepEqual(sortByAppendSeq(mixed).map((r) => r.k), ["x", "y", "z"]);
  // 全无号（旧账本）⇒ 入参顺序。
  const legacy = [{ k: "p" }, { k: "q" }];
  assert.deepEqual(sortByAppendSeq(legacy).map((r) => r.k), ["p", "q"]);
});

test("append_seq 隐藏：hide 后非可枚举但仍可读；strip 真删", () => {
  const rows = [{ round: 1, append_seq: 4 }];
  const hidden = hideAppendSeq(rows);
  assert.equal(Object.keys(hidden[0]).includes("append_seq"), false);
  assert.equal(JSON.stringify(hidden[0]).includes("append_seq"), false);
  assert.equal(hidden[0].append_seq, 4);
  const stripped = stripAppendSeq([{ round: 1, append_seq: 4 }]);
  assert.equal("append_seq" in stripped[0], false);
  assert.deepEqual(stripped[0], { round: 1 });
});

// ---- store 集成：跨表共用一个序列 / 幂等保号 / 顺序一致 --------------------------------------

test("append_seq 跨表单调：rounds/messages/events 共用同一个连续序列", async () => {
  const store = createMemoryTranscriptStore();
  const R = "run";
  await store.appendRound(R, { round: 1, messages: [{ role: "user", content: "a" }], dedupKey: "r1" });
  await store.appendEvent(R, { eventKey: "e1", kind: "note", round: 1 });
  await store.appendMessage(R, {
    round: 1, seq: 0, role: "assistant", origin: "model",
    message: { role: "assistant", content: "x" }, extId: "x1",
  });
  await store.appendRound(R, { round: 2, messages: [{ role: "user", content: "b" }], dedupKey: "r2" });
  const raw = await store.loadRawRows(R);
  const k1 = readAppendSeq(raw.find((r) => r.dedupKey === "r1"));
  const k2 = readAppendSeq(raw.find((r) => r.dedupKey === "r2"));
  const e1 = readAppendSeq((await store.loadEvents(R))[0]);
  const m1 = readAppendSeq((await store.loadMessages(R))[0]);
  // 三张表共用一个连续序列：round=1，event=2，message=3，round=4（按写序）。
  assert.deepEqual([k1, e1, m1, k2], [1, 2, 3, 4]);
});

test("append_seq 幂等重放保留原号：同键重放不换号、不落新行", async () => {
  const store = createMemoryTranscriptStore();
  const R = "run";
  await store.appendRound(R, { round: 1, messages: [{ role: "user", content: "a" }], dedupKey: "k1" });
  await store.appendEvent(R, { eventKey: "e1", kind: "note" });
  const roundSeq = readAppendSeq((await store.loadRawRows(R)).find((r) => r.dedupKey === "k1"));
  const evSeq = readAppendSeq((await store.loadEvents(R))[0]);
  // 同键同 payload 重放：轮记录返回 undefined、事件返回 false（都没落新行），原号不动。
  await store.appendRound(R, { round: 1, messages: [{ role: "user", content: "a" }], dedupKey: "k1" });
  assert.equal(await store.appendEvent(R, { eventKey: "e1", kind: "note" }), false);
  assert.equal(readAppendSeq((await store.loadRawRows(R)).find((r) => r.dedupKey === "k1")), roundSeq);
  assert.equal(readAppendSeq((await store.loadEvents(R))[0]), evSeq);
  assert.equal((await store.loadRawRows(R)).length, 1, "重放不落新行");
  assert.equal((await store.loadEvents(R)).length, 1, "事件重放不落新行");
});

test("append_seq：load() 读出顺序与无 append_seq 的旧账本逐条一致（旧数据近似回退）", async () => {
  const store = createMemoryTranscriptStore();
  const R = "run";
  for (const round of [1, 2, 3]) {
    await store.appendRound(R, { round, messages: [{ role: "user", content: `m${round}` }], dedupKey: `k${round}` });
  }
  const ordered = await store.load(R);
  assert.deepEqual(ordered.map((r) => r.round), [1, 2, 3]);
  // 把行号抹掉（模拟升级前旧账本）⇒ 读侧按落盘顺序近似，结果与带号一致。
  const raw = await store.loadRawRows(R);
  const legacy = sortByAppendSeq(stripAppendSeq(raw));
  assert.deepEqual(legacy.map((r) => r.round), [1, 2, 3]);
});

// ---- 消费点 1：续跑定锚 countResumeAnchor 改吃 append_seq（能红） ------------------------------

test("countResumeAnchor：乱序但带 append_seq 的行 ⇒ 按号定尾，结果与有序输入一致（位置版会算错）", () => {
  const seed = { round: 0, dedupKey: "r:engine:round:0", messages: [{ role: "user", content: "brief" }], append_seq: 1 };
  const engine1 = { round: 1, dedupKey: "r:engine:round:1", messages: [{ role: "assistant", content: "a1" }], append_seq: 2 };
  // 崩溃之后宿主追加的输入行：追加序最后（append_seq 3），但下面故意把它排到数组最前制造物理乱序。
  const hostInput = { round: 1, dedupKey: "r:input:u1", messages: [{ role: "user", content: "ui" }], append_seq: 3 };
  const ordered = [seed, engine1, hostInput];
  const scrambled = [hostInput, engine1, seed];
  // 有序：尾部 hostInput 不算现场 ⇒ 锚点 2。乱序按 append_seq 复原 ⇒ 仍是 2。
  assert.equal(countResumeAnchor(ordered), 2);
  assert.equal(countResumeAnchor(scrambled), 2, "带号乱序必须按 append_seq 复原，位置版会得到 3（把宿主行算进现场）");
});

test("countResumeAnchor：无 append_seq 的行退回数组位置口径（旧账本逐字不变）", () => {
  const seed = { round: 0, dedupKey: "r:engine:round:0", messages: [{ role: "user", content: "brief" }] };
  const engine1 = { round: 1, dedupKey: "r:engine:round:1", messages: [{ role: "assistant", content: "a1" }] };
  const hostInput = { round: 1, dedupKey: "r:input:u1", messages: [{ role: "user", content: "ui" }] };
  // 无号 ⇒ 不排序：尾部 hostInput 不算现场 ⇒ 2。乱序（hostInput 在前、seed 在后）⇒ 位置版算 3。
  assert.equal(countResumeAnchor([seed, engine1, hostInput]), 2);
  assert.equal(countResumeAnchor([hostInput, engine1, seed]), 3, "无号退回位置：尾部 seed 是引擎行，全算现场");
});

// ---- 消费点 3：折叠载体下标改吃 append_seq（能红） --------------------------------------------

test("foldMessageRows 载体：同轮多信封时认最小 append_seq，不认数组第一个位置（位置版会把正文挂错）", () => {
  // 物理顺序：resume 信封在前（append_seq 5，更晚落盘）、主信封在后（append_seq 2，更早落盘）、消息行居中。
  const resumeEnvelope = { round: 1, dedupKey: "r:engine:round:1:resume", messages: [], append_seq: 5 };
  const mainEnvelope = { round: 1, dedupKey: "r:engine:round:1", messages: [], append_seq: 2 };
  const messageRow = {
    round: 1, seq: 0, kind: "message", dedupKey: "r:msg:1:0",
    role: "assistant", origin: "model",
    messages: [{ role: "assistant", content: "A" }], append_seq: 3,
  };
  const folded = foldMessageRows([resumeEnvelope, mainEnvelope, messageRow]);
  const main = folded.find((r) => r.dedupKey === "r:engine:round:1");
  const resume = folded.find((r) => r.dedupKey === "r:engine:round:1:resume");
  // 载体 = 最小 append_seq 的主信封 ⇒ 正文折到它身上（只验落点，不验折叠层加的位置戳字段）。
  assert.equal(main.messages.length, 1, "正文必须落到最小 append_seq 的载体");
  assert.equal(main.messages[0].content, "A");
  assert.equal(resume.messages.length, 0, "更晚落盘的 resume 信封不该当载体");
});

test("foldMessageRows 载体：无 append_seq 的同轮多信封退回原位置口径（先出现的当载体）", () => {
  const resumeEnvelope = { round: 1, dedupKey: "r:engine:round:1:resume", messages: [] };
  const mainEnvelope = { round: 1, dedupKey: "r:engine:round:1", messages: [] };
  const messageRow = {
    round: 1, seq: 0, kind: "message", dedupKey: "r:msg:1:0",
    role: "assistant", origin: "model", messages: [{ role: "assistant", content: "A" }],
  };
  const folded = foldMessageRows([resumeEnvelope, mainEnvelope, messageRow]);
  // 无号 ⇒ 第一个（resume）当载体，正文挂到 resume（与改造前一致）。
  assert.equal(folded.find((r) => r.dedupKey === "r:engine:round:1:resume").messages.length, 1);
  assert.equal(folded.find((r) => r.dedupKey === "r:engine:round:1").messages.length, 0);
});
