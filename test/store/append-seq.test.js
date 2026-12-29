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
import { createTranscriptStore } from "../../src/store/transcript-core.js";
import { createFileTranscriptStore, appendSeqStampOf3 } from "../../src/store/file.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

test("countResumeAnchor：信任入参顺序定尾（append_seq 读序在 store 读路径施加，见下方 harness 用例）", () => {
  const seed = { round: 0, dedupKey: "r:engine:round:0", messages: [{ role: "user", content: "brief" }], append_seq: 1 };
  const engine1 = { round: 1, dedupKey: "r:engine:round:1", messages: [{ role: "assistant", content: "a1" }], append_seq: 2 };
  // 崩溃之后宿主追加的输入行：store 读路径按 append_seq 把它排在末尾 ⇒ 锚点不算它。
  const hostInput = { round: 1, dedupKey: "r:input:u1", messages: [{ role: "user", content: "ui" }], append_seq: 3 };
  const ordered = [seed, engine1, hostInput];
  // 尾部 hostInput 不算现场 ⇒ 锚点 2。
  assert.equal(countResumeAnchor(ordered), 2);
  // 新口径：countResumeAnchor 信任入参顺序。把引擎行排到末尾 ⇒ 不再被当尾部宿主行剔除 ⇒ 三条全算现场。
  assert.equal(countResumeAnchor([seed, hostInput, engine1]), 3, "信任入参顺序：引擎行不在尾部则全算现场");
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

// ---- P2-3：混合有号/无号载体 ⇒ 任一缺号即按位置回退、先出现者优先 ------------------------------

test("P2-3 foldMessageRows 载体：先出现的无号、后出现的有号 ⇒ 不替换，先出现者为载体", () => {
  // 先出现的 resume 信封无号（升级前旧行），后出现的主信封有号。旧实现会因候选有号而把它换成后者。
  const resumeEnvelope = { round: 1, dedupKey: "r:engine:round:1:resume", messages: [] };
  const mainEnvelope = { round: 1, dedupKey: "r:engine:round:1", messages: [], append_seq: 2 };
  const messageRow = {
    round: 1, seq: 0, kind: "message", dedupKey: "r:msg:1:0",
    role: "assistant", origin: "model", messages: [{ role: "assistant", content: "A" }], append_seq: 3,
  };
  const folded = foldMessageRows([resumeEnvelope, mainEnvelope, messageRow]);
  // 任一缺号 ⇒ 位置回退，先出现的 resume 仍为载体。
  assert.equal(folded.find((r) => r.dedupKey === "r:engine:round:1:resume").messages.length, 1, "先出现（无号）者为载体");
  assert.equal(folded.find((r) => r.dedupKey === "r:engine:round:1").messages.length, 0);
});

// ---- 测试介质：可控 scan 顺序 + scanRows 计数（供经 store 的锚点红与缓存命中免扫红） ----------

/** @param {{ round?: any[], message?: any[], event?: any[] }} initial @param {{ countScans?: boolean }} [opts] */
function makeHarnessMedium(initial, opts = {}) {
  const store = {
    round: [...(initial.round || [])], message: [...(initial.message || [])], event: [...(initial.event || [])],
  };
  const clone = (/** @type {any} */ v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const stamp = () => `${String(store.round.length)}|${String(store.message.length)}|${String(store.event.length)}`;
  let scanCount = 0;
  const medium = {
    copy: clone,
    async appendRow(channel, runId, record, probe) {
      if (probe.allocateSeq !== undefined) await probe.allocateSeq();
      store[channel].push(clone(record));
      return probe.allocateSeq !== undefined ? { appended: true, seqStamp: stamp() } : { appended: true };
    },
    scanRows(channel) {
      if (opts.countScans === true) scanCount += 1;
      return store[channel].map(clone);
    },
    appendSeqStamp: () => stamp(),
  };
  return { medium, get scanCount() { return scanCount; }, store };
}

test("消费点 1（经 store）：物理乱序的轮通道经读路径按 append_seq 复原，锚点正确（位置版会多算）", async () => {
  const seed = { round: 0, dedupKey: "r:engine:round:0", messages: [{ role: "user", content: "brief" }], append_seq: 1 };
  const engine1 = { round: 1, dedupKey: "r:engine:round:1", messages: [{ role: "assistant", content: "a1" }], append_seq: 2 };
  const hostInput = { round: 1, dedupKey: "r:input:u1", messages: [{ role: "user", content: "ui" }], append_seq: 3 };
  // 物理落盘顺序（乱序）：hostInput(3)、engine1(2)、seed(1)。读路径 sortByAppendSeq 复原成 seed,engine1,hostInput。
  const h = makeHarnessMedium({ round: [hostInput, engine1, seed], message: [], event: [] });
  const store = createTranscriptStore(h.medium);
  const rows = await store.loadRawRows("r");
  assert.deepEqual(rows.map((r) => readAppendSeq(r)), [1, 2, 3], "读路径按 append_seq 复原轮通道");
  // 尾部 hostInput（append_seq 最大）被排除 ⇒ 锚点 2；若按物理位置 seed 在尾会被全算（=3）。
  assert.equal(countResumeAnchor(rows), 2, "append_seq 读序把尾部宿主追问行排到末尾被排除");
});

test("P2-4：缓存命中路径不扫三表（连续写同一 runId，scanRows 只发生一次重建的常数开销）", async () => {
  const h = makeHarnessMedium({ round: [], message: [], event: [] }, { countScans: true });
  const store = createTranscriptStore(h.medium);
  for (let i = 0; i < 5; i += 1) {
    await store.appendRound("r", { round: i, dedupKey: `r:engine:round:${String(i)}`, messages: [{ role: "user", content: "x" }] });
  }
  // 首写 miss → 扫 3 表建缓存；之后 4 写命中缓存（不比表）⇒ 总共只扫 3 次（旧实现每写扫 3 次 = 15）。
  assert.equal(h.scanCount, 3, `缓存应只在首写扫一次，实际 scanRows=${String(h.scanCount)} 次`);
  const seqs = (await store.load("r")).map((r) => readAppendSeq(r));
  assert.deepEqual(seqs, [1, 2, 3, 4, 5], "缓存命中仍交单调连续号");
});

test("P1-1：并发写不许出重复 append_seq（分配与落盘同临界区）", async () => {
  /** @param {string} label @param {any} store */
  const check = async (label, store) => {
    await store.appendRound("c", { round: 0, dedupKey: "c:engine:round:0", messages: [{ role: "user", content: "s" }] });
    await Promise.all([
      store.appendMessage("c", { round: 1, seq: 0, role: "assistant", origin: "model", message: { role: "assistant", content: [] } }),
      store.appendMessage("c", { round: 1, seq: 1, role: "user", origin: "tool", message: { role: "user", content: [] } }),
      store.appendEvent("c", { eventKey: "c:e1", kind: "note" }),
      store.appendRound("c", { round: 2, dedupKey: "c:engine:round:2", messages: [{ role: "assistant", content: "r2" }] }),
    ]);
    // loadRawRows 含轮载体 + 消息行（各一次），loadEvents 含事件行 ⇒ 每行恰好一份。
    const rows = [...(await store.loadRawRows("c")), ...(await store.loadEvents("c"))];
    const seqs = rows.map((r) => readAppendSeq(r)).filter((s) => s !== undefined);
    assert.equal(seqs.length, rows.length, `${label}: 每行都该带号`);
    assert.equal(new Set(seqs).size, seqs.length, `${label}: 并发写出现重复 append_seq: ${JSON.stringify(seqs)}`);
  };
  await check("memory", createMemoryTranscriptStore());
  const dir = await mkdtemp(join(tmpdir(), "appendseq-"));
  try {
    await check("file", createFileTranscriptStore({ dir }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P1-2：无轮载体的崩溃窗口，消息行原样留在 loadRawRows 且 append_seq 仍可读（且非可枚举）", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendMessage("r", { round: 5, seq: 0, extId: "m1", role: "assistant", origin: "model", message: { role: "assistant", content: [{ type: "text", text: "orphan" }] } });
  const raw = await store.loadRawRows("r");
  const orphan = raw.find((row) => row.dedupKey === "r:msg:5:0");
  assert.ok(orphan, "崩溃窗口无载体时消息行原样留在 loadRawRows");
  const s = readAppendSeq(orphan);
  assert.ok(Number.isSafeInteger(s) && (s ?? 0) > 0, "重建行仍带 append_seq（旧实现丢了号）");
  assert.equal(Object.keys(orphan).includes("append_seq"), false, "append_seq 非可枚举，形状不变");
  assert.equal(orphan.append_seq, s, "row.append_seq 仍可读");
});

// issue #1279 评审二轮 P2：`appendSeqStampOf3` 把**所有** stat 异常都映射成 `0:0`（当成「文件还没写」），
// 于是缓存会存下一个看起来有效的戳；之后外部串行追加、而 stat 仍报错时命中缓存跳过三表扫描 ⇒ 复用旧号。
// 判据：只有 `ENOENT` 才算「缺失」；其他错误（这里用 symlink 自环造 `ELOOP`）**必须抛出**。
// 直接钉戳函数本身（不经 appendMessage —— 那条路上写本身也会 ELOOP，分不出是哪个拦的）。
test("P2-5（评审二轮）：非 ENOENT 的 stat 错误不许当成有效缓存戳（ELOOP ⇒ 抛，不静默复用旧号）", async () => {
  const { symlink } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "append-seq-eloop-"));
  try {
    const runId = "eloop-run";
    // 三张表都不存在 ⇒ 全 ENOENT ⇒ 戳是三个 `0:0`（这是「还没写过」的合法形状）。
    assert.equal(appendSeqStampOf3(dir, runId), "0:0#0:0#0:0");
    // 把 messages 侧车换成一个指向自己的 symlink ⇒ statSync 抛 ELOOP（不是 ENOENT）。
    const sidecar = join(dir, `${runId}.messages.jsonl`);
    await symlink(sidecar, sidecar);
    assert.throws(
      () => appendSeqStampOf3(dir, runId),
      (error) => error?.code === "ELOOP",
      "非 ENOENT 的 stat 错误必须抛出（fail-closed），不能当「文件不存在」继续用缓存",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
