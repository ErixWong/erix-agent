// @ts-check
// issue #1298：`appendUserTurn` 的**全量 `load()` 路径**必须先剥离 pending 投影伪行，再算最大轮号。
//
// 现场：内置 `load()` 会把未物化待办投影成 `maxRound+1` 的伪行（issue #1277 C3，
// `src/store/input-pending.js#projectPendingInputs`）。探针快路径读原始行（`loadMaxRound` /
// `loadRawRows`），伪行天然进不来；这条全量路径以前不剥伪行，于是连吃两处：
//   ① 伪行把 max round 抬高 ⇒ 宿主那条 `:input:` 行落到 `maxRound+1`（引擎从 max round 续起、
//      自己的记录要落在下一个 round ⇒ 与宿主行撞车）；
//   ② 尾行判据把伪行当成已落位的 `user[text]` ⇒ #765 的悬空 `tool_use` 被误判成已答，
//      宿主行落盘后 wire 上 `assistant[tool_use] → user(text)` 本地 400。
// 判据与投影侧/占用判据（`src/loop/run-start-guard.js`）同口径：只排 Symbol 哨兵
// `PENDING_PROJECTION_MARKER`，**不排 `pending: true`**（真实账本行也可能带它）。
import test from "node:test";
import assert from "node:assert/strict";

import { appendUserTurn } from "../../src/store/append-user-turn.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { foldLedgerMessages } from "../../src/store/message-rows.js";
import { PENDING_PROJECTION_MARKER } from "../../src/store/input-pending.js";

const RUN = "append-user-turn-pending-round-1298";

const text = (value) => ({ type: "text", text: value });
const toolUse = (id) => ({ type: "tool_use", id, name: "work", input: { step: id } });
const typesOf = (message) => (Array.isArray(message?.content) ? message.content : [])
  .map((block) => block?.type);
const shapeOf = (messages) => messages.map((message) => `${message.role}[${typesOf(message).join(",")}]`);

/** 引擎写侧的消息行（`src/loop/orchestrator.js` 的 `kind/seq/dedupKey = <runId>:msg:<round>:<seq>`）。 */
const messageRow = (round, seq, message) => ({
  round,
  roundKey: `${RUN}:round:${round}`,
  dedupKey: `${RUN}:msg:${round}:${seq}`,
  kind: "message",
  seq,
  messages: [message],
  ts: "2026-02-01T00:00:00.000Z",
});

/** 崩溃现场：round 1 的用户种子行 + round 2 带 `tool_use` 的 assistant 行，没有任何结果行。 */
async function crashedLedger(store, ids = ["t1"]) {
  await store.appendRound(RUN, messageRow(1, 0, { role: "user", content: [text("任务")] }));
  await store.appendRound(RUN, messageRow(2, 0, {
    role: "assistant",
    content: [text("我跑一下工具"), ...ids.map(toolUse)],
  }));
  return store;
}

const settleRowsOf = (rows) => rows.filter((row) => typeof row?.dedupKey === "string"
  && row.dedupKey.includes(":settle:"));

test("#1298 有 pending 伪行时宿主行仍落真实 max round（不是 maxRound+1）", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound(RUN, {
    round: 3, messages: [], roundKey: `${RUN}:round:3`, dedupKey: `${RUN}:engine:round:3`,
  });

  const received = await appendUserTurn(store, {
    key: RUN, text: "收件的一句", messageId: "p1", mode: "pending",
  });
  assert.equal(received.pending, true, "先走收件腿，制造待办");

  // 触发面前提：`load()` 确实投影了伪行，且它的轮号 = 真实 max round + 1。
  const projected = (await store.load(RUN)).filter((rec) => rec?.[PENDING_PROJECTION_MARKER] === true);
  assert.equal(projected.length, 1, "load() 尾部有一条投影伪行");
  assert.ok(projected[0].round > 3, `伪行轮号应大于真实 max round，实得 ${projected[0].round}`);

  const res = await appendUserTurn(store, { key: RUN, text: "宿主的一句", messageId: "m1" });
  assert.equal(res.round, 3, "复用真实 max round，不被伪行抬到 4");
  assert.equal(res.written, true);

  const inputRow = (await store.load(RUN)).find((rec) => rec.dedupKey === `${RUN}:input:m1`);
  assert.ok(inputRow, "宿主那条 :input: 行已落盘");
  assert.equal(inputRow.round, 3, "落盘轮号同样必须是真实 max round");
});

test("#1298 pending 伪行不得掩盖悬空 tool_use ⇒ 落盘前照样结清", async () => {
  const store = await crashedLedger(createMemoryTranscriptStore());
  await appendUserTurn(store, { key: RUN, text: "收件", messageId: "p1", mode: "pending" });

  const res = await appendUserTurn(store, { key: RUN, text: "追问", messageId: "m1" });
  assert.equal(res.round, 2, "真实 max round 是崩溃那一轮（2），不是伪行的 3");
  assert.equal(res.unsettledToolUses?.status, "settled",
    "伪行不得把悬空 tool_use 当成已被宿主回答 ⇒ 必须照常写结清行");
  assert.equal(settleRowsOf(await store.loadRawRows(RUN)).length, 1, "结清行确实落盘");

  // 出网顺序（原始行折叠，不含投影伪行）：tool_result 夹在 assistant[TU] 与宿主纯文本轮之间。
  const entries = foldLedgerMessages(await store.loadRawRows(RUN));
  assert.deepEqual(shapeOf(entries.map((entry) => entry.message)), [
    "user[text]",
    "assistant[text,tool_use]",
    "user[tool_result]",
    "user[text]",
  ], `折叠顺序必须结清后再落宿主行，实得：${JSON.stringify(shapeOf(entries.map((e) => e.message)))}`);
});

test("#1298 反向守卫：真实账本行带 pending: true 不被误剥（round 不倒退）", async () => {
  const store = createMemoryTranscriptStore();
  // 内置 `appendRound` 不拒额外字段 ⇒ 真实行也可能带 `pending: true`（run-start-guard 同一理由）。
  await store.appendRound(RUN, {
    round: 7,
    messages: [],
    roundKey: `${RUN}:round:7`,
    dedupKey: `${RUN}:engine:round:7`,
    pending: true,
  });
  const res = await appendUserTurn(store, { key: RUN, text: "x", messageId: "m9" });
  assert.equal(res.round, 7, "只排 Symbol 哨兵；带 pending 的真实行仍撑起 max round");
});

test("#1298 无待办时行为逐字不变（复用 max round，不写结清行）", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound(RUN, {
    round: 4, messages: [], roundKey: `${RUN}:round:4`, dedupKey: `${RUN}:engine:round:4`,
  });
  const res = await appendUserTurn(store, { key: RUN, text: "干净的一句", messageId: "m2" });
  assert.equal(res.round, 4);
  assert.equal(res.unsettledToolUses, undefined, "没有悬空时返回形状不变");
  assert.equal(settleRowsOf(await store.load(RUN)).length, 0);
});
