import test from "node:test";
import assert from "node:assert/strict";
import { appendUserTurn } from "../../src/store/append-user-turn.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { INPUT_PENDING_EVENT_KIND } from "../../src/store/input-pending.js";

test("appendUserTurn 默认（mode 未传）仍写 (round,seq) 的 :input: 行——golden/既有宿主零回归", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound("r", { round: 2, messages: [] });
  const res = await appendUserTurn(store, { key: "r", text: "旧行", messageId: "m1" });
  assert.equal(res.round, 2, "复用 max round（旧行为）");
  assert.equal(res.written, true);
  assert.notEqual(res.pending, true);
  const records = await store.load("r");
  const inputRow = records.find((rec) => rec.dedupKey === "r:input:m1");
  assert.ok(inputRow, "账本里有 :input: 行");
  assert.equal(inputRow.messages[0].content[0].text, "旧行");
});

test("appendUserTurn mode:pending 写 input-pending 事件、不写 message 行、round=null", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound("r", { round: 5, messages: [] });
  const res = await appendUserTurn(store, { key: "r", text: "收件", messageId: "m2", mode: "pending" });
  assert.equal(res.pending, true);
  assert.equal(res.round, null, "收件不碰轮号");
  assert.equal(res.extId, "m2");
  assert.equal(res.dedupKey, "input-pending:m2");
  assert.equal(res.written, true);
  // 事件通道有这一行。
  const events = await store.loadEvents("r");
  assert.equal(events.filter((e) => e.kind === INPUT_PENDING_EVENT_KIND).length, 1);
  // 不写 message 行（raw messages 通道无正文；`load()` 会把它当 pending 伪行投影，那是显示腿，不是已落位行）。
  const records = await store.load("r");
  assert.equal(records.find((rec) => rec.dedupKey === "input-pending:m2"), undefined);
  assert.equal((await store.loadMessages("r")).some((row) => JSON.stringify(row).includes("收件")), false,
    "收件不该在 messages 通道落为正文行");
  // `load()` 尾部应出现 pending 伪行（宿主可见「还有一句在等」）。
  assert.ok(records.some((rec) => rec.pending === true && rec.extId === "m2"), "load() 尾部投影 pending");
});

test("appendUserTurn mode:pending 同 messageId 幂等（同 extId 同 payload ⇒ 第二次 written=false）", async () => {
  const store = createMemoryTranscriptStore();
  const a = await appendUserTurn(store, { key: "r", text: "同一句", messageId: "dup", mode: "pending", ts: "2026-01-01T00:00:00.000Z" });
  const b = await appendUserTurn(store, { key: "r", text: "同一句", messageId: "dup", mode: "pending", ts: "2026-01-01T00:00:00.000Z" });
  assert.equal(a.written, true);
  assert.equal(b.written, false);
  assert.equal((await store.loadEvents("r")).filter((e) => e.kind === INPUT_PENDING_EVENT_KIND).length, 1);
});

test("appendUserTurn mode:pending 无 messageId ⇒ 生成一次性 extId（anon-）", async () => {
  const store = createMemoryTranscriptStore();
  const res = await appendUserTurn(store, { key: "r", text: "匿名", mode: "pending" });
  assert.match(res.extId, /^anon-/u);
});

test("appendUserTurn mode:pending 但 store 无 appendEvent ⇒ TypeError（响亮）", async () => {
  const store = createMemoryTranscriptStore();
  delete store.appendEvent;
  await assert.rejects(
    () => appendUserTurn(store, { key: "r", text: "x", messageId: "m", mode: "pending" }),
    TypeError,
  );
});
