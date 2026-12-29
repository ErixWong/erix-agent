import test from "node:test";
import assert from "node:assert/strict";
import {
  INPUT_PENDING_EVENT_KIND,
  inputPendingEventKey,
  pendingUserMessage,
  encodeInputPendingEvent,
  isInputPendingEvent,
  decodeInputPendingEvent,
  collectUnmaterializedPending,
  collectMaterializedExtIds,
  appendUserInputPending,
  projectPendingInputs,
  planPendingMaterialization,
  materializePendingInputs,
} from "../../src/store/input-pending.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";

test("input-pending: kind 词表 + 幂等键绑 extId", () => {
  assert.equal(INPUT_PENDING_EVENT_KIND, "input-pending");
  assert.equal(inputPendingEventKey("m-1"), "input-pending:m-1");
});

test("input-pending: 只给 text 兜底成 user 文本消息（meta 带 extId/source）", () => {
  const msg = pendingUserMessage({ text: "hello" }, "m-9");
  assert.equal(msg.role, "user");
  assert.equal(msg.meta.source, "host-input");
  assert.equal(msg.meta.extId, "m-9");
  assert.deepEqual(msg.content, [{ type: "text", text: "hello" }]);
});

test("input-pending: 给了 message 逐字存（不反推 origin、不改 meta）", () => {
  const given = { role: "user", meta: { source: "weird", custom: 1 }, content: [{ type: "text", text: "x" }] };
  const msg = pendingUserMessage({ message: given }, "m-1");
  assert.equal(msg, given, "逐字引用，不 clone 不改写");
});

test("input-pending: 编码行 eventKey/kind/payload/ts 齐全，可回解", () => {
  const row = encodeInputPendingEvent({ extId: "m-2", text: "问一句", ts: "2026-12-29T00:00:00.000Z" });
  assert.equal(row.eventKey, "input-pending:m-2");
  assert.equal(row.kind, INPUT_PENDING_EVENT_KIND);
  assert.equal(row.ts, "2026-12-29T00:00:00.000Z");
  assert.equal(row.payload.extId, "m-2");
  assert.equal(row.payload.message.content[0].text, "问一句");
  const back = decodeInputPendingEvent(row);
  assert.ok(back);
  assert.equal(back.extId, "m-2");
  assert.equal(back.ts, "2026-12-29T00:00:00.000Z");
});

test("input-pending: 解码对脏行返回 null（非该 kind / 缺 payload / 缺 extId / 缺 message）", () => {
  assert.equal(decodeInputPendingEvent({ kind: "quota-consumed", payload: { extId: "x", message: {} } }), null);
  assert.equal(decodeInputPendingEvent({ kind: INPUT_PENDING_EVENT_KIND }), null);
  assert.equal(decodeInputPendingEvent({ kind: INPUT_PENDING_EVENT_KIND, payload: { message: {} } }), null);
  assert.equal(decodeInputPendingEvent({ kind: INPUT_PENDING_EVENT_KIND, payload: { extId: "e", message: null } }), null);
});

test("input-pending: isInputPendingEvent 只认本 kind", () => {
  assert.equal(isInputPendingEvent({ kind: INPUT_PENDING_EVENT_KIND }), true);
  assert.equal(isInputPendingEvent({ kind: "governance" }), false);
  assert.equal(isInputPendingEvent(null), false);
});

test("C1 取未物化：物化=派生谓词（extId 已落 message ⇒ 视为已消费），追加序保留", () => {
  const rows = [
    encodeInputPendingEvent({ extId: "a", text: "第一句" }),
    { kind: "governance", payload: {} },
    encodeInputPendingEvent({ extId: "b", text: "第二句" }),
  ];
  // 全未物化：两条按序出。
  const all = collectUnmaterializedPending(rows);
  assert.deepEqual(all.map((x) => x.extId), ["a", "b"]);
  // a 已物化（message 行 extId=a 在场）⇒ 只剩 b。
  const done = collectMaterializedExtIds([{ extId: "a" }]);
  assert.deepEqual([...done], ["a"]);
  const rest = collectUnmaterializedPending(rows, done);
  assert.deepEqual(rest.map((x) => x.extId), ["b"]);
  // 全物化 ⇒ 空。
  const all2 = collectUnmaterializedPending(rows, collectMaterializedExtIds([{ extId: "a" }, { extId: "b" }]));
  assert.deepEqual(all2, []);
});

test("C1 重复收件不攒队：同 extId 同键幂等；读侧同 extId 去重", () => {
  const rows = [
    encodeInputPendingEvent({ extId: "a", text: "第一句" }),
    encodeInputPendingEvent({ extId: "a", text: "第一句" }),
  ];
  const out = collectUnmaterializedPending(rows);
  assert.equal(out.length, 1, "同 extId 只算一条待办");
});

test("collectMaterializedExtIds 兼容旧轮通道行（extId 藏在 messages[].meta.extId）", () => {
  const rows = [
    { extId: "m1" },
    { round: 3, messages: [{ role: "user", meta: { extId: "m2" } }] },
    { round: 4, messages: [{ role: "assistant" }] },
  ];
  assert.deepEqual([...collectMaterializedExtIds(rows)].sort(), ["m1", "m2"]);
});

test("宿主收件写：写进 events 通道（不碰 messages），同 extId 幂等", async () => {
  const store = createMemoryTranscriptStore();
  const r1 = await appendUserInputPending(store, { key: "run-1", extId: "m-1", text: "一句" });
  assert.equal(r1.written, true);
  assert.equal(r1.eventKey, "input-pending:m-1");
  // 同 extId 同内容重投 ⇒ 幂等 no-op（不攒队）。
  const r2 = await appendUserInputPending(store, { key: "run-1", extId: "m-1", text: "一句" });
  assert.equal(r2.written, false, "同键同 payload ⇒ appendEvent 幂等返回 false");
  const events = await store.loadEvents("run-1");
  assert.equal(events.length, 1, "events 只一行");
  assert.equal(events[0].kind, INPUT_PENDING_EVENT_KIND);
  // 不碰 messages 通道。
  const msgs = typeof store.loadMessages === "function" ? await store.loadMessages("run-1") : [];
  assert.deepEqual(msgs, [], "收件不写 message 行");
});

test("宿主收件写：缺 appendEvent ⇒ TypeError（响亮）", async () => {
  await assert.rejects(
    () => appendUserInputPending({}, { key: "r", extId: "m", text: "x" }),
    TypeError,
  );
});

test("尾部投影：未物化待办接尾、带 pending 标记；引擎读口可据标记剥离（C3）", () => {
  const records = [
    { round: 0, messages: [] },
    { round: 1, messages: [{ role: "assistant", content: [{ type: "text", text: "答" }] }] },
  ];
  const eventRows = [
    encodeInputPendingEvent({ extId: "a", text: "第一句在等" }),
    encodeInputPendingEvent({ extId: "b", text: "第二句在等" }),
  ];
  const projected = projectPendingInputs(records, eventRows);
  // 宿主视图：尾部多两行。
  assert.equal(projected.length, 4);
  assert.deepEqual(projected.slice(2).map((r) => r.extId), ["a", "b"]);
  assert.equal(projected[2].pending, true);
  assert.equal(projected[2].messages[0].content[0].text, "第一句在等");
  // 不改入参 records（纯函数）。
  assert.equal(records.length, 2);
  // C3：引擎读口按 pending 标记剥离 ⇒ 回到原 2 行。
  const engineView = projected.filter((r) => r.pending !== true);
  assert.equal(engineView.length, 2);
});

test("尾部投影：待办已物化（extId 已在 messages）⇒ 不再投影", () => {
  const records = [{ round: 1, messages: [{ role: "assistant" }] }];
  const eventRows = [encodeInputPendingEvent({ extId: "a", text: "已物化" })];
  const done = new Set(["a"]);
  const projected = projectPendingInputs(records, eventRows, done);
  assert.equal(projected.length, 1, "已物化不再尾部投影");
});

test("引擎物化排序：round=新轮 seq 从 0 origin=host，按追加序", () => {
  const rows = [
    encodeInputPendingEvent({ extId: "a", text: "一" }),
    encodeInputPendingEvent({ extId: "b", text: "二" }),
  ];
  const plan = planPendingMaterialization(rows, new Set(), 7);
  assert.deepEqual(plan.map((p) => [p.round, p.seq, p.extId, p.origin]), [
    [7, 0, "a", "host"],
    [7, 1, "b", "host"],
  ]);
});

test("C4 空账本续跑不抛：newRound=1 照常排意", () => {
  const rows = [encodeInputPendingEvent({ extId: "a", text: "x" })];
  const plan = planPendingMaterialization(rows, new Set(), 1);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].round, 1);
  assert.equal(plan[0].seq, 0);
});

test("C1 物化写盘恰一次：注入回调逐条写，已物化项不再写", async () => {
  /** @type {any[]} */
  const calls = [];
  const fake = async (message, round, options) => { calls.push({ round, ...options, text: message.content[0].text }); return true; };
  const rows = [
    encodeInputPendingEvent({ extId: "a", text: "一" }),
    encodeInputPendingEvent({ extId: "b", text: "二" }),
  ];
  // 首次：a 已物化（已在 messages），只剩 b。
  const written = await materializePendingInputs({
    appendMessageRow: fake, eventRows: rows, materializedExtIds: new Set(["a"]), newRound: 5,
  });
  assert.deepEqual(written, ["b"]);
  assert.deepEqual(calls.map((c) => [c.round, c.extId, c.origin, c.text]), [[5, "b", "host", "二"]]);
  // 全物化：什么都不写。
  const calls2 = [];
  const w2 = await materializePendingInputs({
    appendMessageRow: async (m, r, o) => { calls2.push(o.extId); return true; },
    eventRows: rows, materializedExtIds: new Set(["a", "b"]), newRound: 5,
  });
  assert.deepEqual(w2, []);
  assert.deepEqual(calls2, []);
});

test("C2 全新启动也消费：不区分 fresh/resume，同一个物化器" , async () => {
  const calls = [];
  const w = await materializePendingInputs({
    appendMessageRow: async (m, r, o) => { calls.push([r, o.extId]); return true; },
    eventRows: [encodeInputPendingEvent({ extId: "x", text: "首次提问" })],
    newRound: 1,
  });
  assert.deepEqual(w, ["x"]);
  assert.deepEqual(calls, [[1, "x"]]);
});

test("C4 物化缺 appendMessageRow ⇒ TypeError（响亮）", async () => {
  await assert.rejects(
    () => materializePendingInputs({ eventRows: [], newRound: 1 }),
    TypeError,
  );
});
