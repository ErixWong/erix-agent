// issue #1013（撤回语义）M1 判据：helper + 读侧投影 + 两个 fold 函数。
// 覆盖判据 2 / 3 / 4 / 7（工单主判据 1、悬空 tool_use 判据 5、recall 判据 6 留 M2）。
import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { appendUserTurn } from "../../src/store/append-user-turn.js";
import { cancelUserTurn, CANCEL_ROW_KIND as CANCEL_KIND_HELPER } from "../../src/store/cancel-user-turn.js";
import {
  CANCEL_ROW_KIND as CANCEL_KIND_ROWS,
  MESSAGE_ROW_KIND,
  foldLedgerMessages,
  foldMessageRows,
  messageRowPosition,
  projectCancelledRows,
} from "../../src/store/message-rows.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { runDirect } from "../helpers/run-direct.js";
import { countResumeAnchor, restoreResume, roundZeroSeedMessages } from "../../src/loop/resume-manager.js";
import { validateMessages } from "../../src/messages/rounds.js";
import { collectRoundMessagesInRange, createBuiltinRecallTools } from "../../src/tools/recall.js";

const KEY = "r1";
const TS = "2026-01-01T00:00:00.000Z";
const text = (t) => ({ type: "text", text: t });
const msg = (role, t) => ({ role, content: [text(t)] });

/** 宿主预写 user 行（与 appendUserTurn 落盘形状一致：无 `kind`、单条 user 正文、`<key>:input:<id>`）。 */
const hostInput = (messageId, t, round = 0) => ({
  round,
  dedupKey: `${KEY}:input:${String(messageId)}`,
  messages: [msg("user", t)],
});

/** 取消标记行（写侧 helper 追加的形状）。 */
const cancelMarker = (messageId, round = 0) => ({
  round,
  messages: [],
  kind: "cancel",
  dedupKey: `${KEY}:cancel:${String(messageId)}`,
  targetKey: `${KEY}:input:${String(messageId)}`,
  ts: TS,
});

/** 引擎轮载体行。 */
const engineRound = (round, messages = []) => ({
  round,
  dedupKey: `${KEY}:engine:round:${String(round)}`,
  roundKey: `${KEY}:round:${String(round)}`,
  messages,
});

/** `load()` 返回原始行（不折叠、不投影）的极简 store：让标记在 load 里可见，专供幂等判据 4。 */
function rawStore() {
  const rows = [];
  const keyOf = (record) => record?.dedupKey ?? record?.roundKey;
  return {
    rows,
    async appendRound(_runId, record) {
      if (!Number.isSafeInteger(record?.round)) throw new TypeError("rawStore: unsafe round");
      if (rows.some((item) => keyOf(item) === keyOf(record))) return; // 同键同 payload 幂等跳过
      rows.push(structuredClone(record));
    },
    async load() { return rows.map((item) => structuredClone(item)); },
  };
}

const countMessagesWithText = (messages, needle) => messages
  .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
  .filter((block) => block?.type === "text" && typeof block.text === "string" && block.text.includes(needle))
  .length;

// ── 契约字面量一致：两份 CANCEL_ROW_KIND 必须同值 ──────────────────────────────
test("#1013 CANCEL_ROW_KIND 两处导出同值（各自声明、不互相 import）", () => {
  assert.equal(CANCEL_KIND_HELPER, "cancel");
  assert.equal(CANCEL_KIND_ROWS, "cancel");
  assert.equal(CANCEL_KIND_HELPER, CANCEL_KIND_ROWS);
});

// ── 判据 2：load() 里 A 仍带 cancelled、无 kind:cancel；loadRawRows() 标记可见 ──
test("#1013 判据2：load() 投影出 cancelled、吃掉标记行；loadRawRows() 标记可见", async () => {
  const store = createMemoryTranscriptStore();
  const appended = await appendUserTurn(store, { key: KEY, text: "甲消息", messageId: "m1" });
  assert.equal(appended.written, true);

  const result = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: TS });
  assert.equal(result.status, "cancelled");
  assert.equal(result.written, true);
  assert.equal(result.round, 0);
  assert.equal(result.dedupKey, `${KEY}:cancel:m1`);

  const loaded = await store.load(KEY);
  const aRow = loaded.find((record) => record.dedupKey === `${KEY}:input:m1`);
  assert.ok(aRow, "load() 仍交出 A 行（账本仍是账本）");
  assert.equal(aRow.cancelled, true, "load() 里 A 带 cancelled: true");
  assert.equal(loaded.some((record) => record.kind === "cancel"), false, "load() 里无 kind:cancel");

  const raw = await store.loadRawRows(KEY);
  const markers = raw.filter((record) => record.kind === "cancel");
  assert.equal(markers.length, 1, "loadRawRows() 里标记行可见");
  assert.equal(markers[0].targetKey, `${KEY}:input:m1`);
  const rawA = raw.find((record) => record.dedupKey === `${KEY}:input:m1`);
  assert.equal("cancelled" in rawA, false, "raw A 未被改写（cancelled 只是读侧投影字段）");
});

// ── 判据 3：未取消账本逐字不变（同一引用 + 无 cancelled 键 / 无 kind:cancel）─────
test("#1013 判据3：无标记账本 foldMessageRows 返回同一引用、load/loadRawRows 无 cancelled", async () => {
  const rows = [hostInput("m1", "甲"), hostInput("m2", "乙", 1)];
  assert.strictEqual(projectCancelledRows(rows), rows, "projectCancelledRows 空集返回入参同一引用");
  assert.strictEqual(foldMessageRows(rows), rows, "foldMessageRows 未取消账本返回同一引用");

  const store = createMemoryTranscriptStore();
  await appendUserTurn(store, { key: KEY, text: "甲", messageId: "m1" });
  await appendUserTurn(store, { key: KEY, text: "乙", messageId: "m2", round: 1 });
  for (const snapshot of [await store.load(KEY), await store.loadRawRows(KEY)]) {
    assert.equal(snapshot.some((record) => "cancelled" in record), false);
    assert.equal(snapshot.some((record) => record.kind === "cancel"), false);
  }
});

// ── 判据 4：连调两次 → 第二次 already_cancelled、账本只一条标记行 ────────────────
// **必须用真实 store**：`load()` 会经 `projectCancelledRows` 把标记行吃掉，自定义「load 返回原始行」
// 的桩会把这一格测成假绿（issue #1013 验收现场：真实 memory store 上第二次曾谎报 written:true）。
test("#1013 判据4：幂等——真实 store 上第二次 already_cancelled、written:false、账本只一条标记行", async () => {
  const store = createMemoryTranscriptStore();
  await appendUserTurn(store, { key: KEY, text: "甲", messageId: "m1", ts: TS });

  const first = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: TS });
  assert.equal(first.status, "cancelled");
  assert.equal(first.written, true);

  // 第二次刻意换一个 `ts`：`ts` 在 `PAYLOAD_VOLATILE_FIELDS` 里 ⇒ 即便真追加也会被 dedup 吞掉，
  // 所以「账本只有一条标记行」这条不能证明幂等；能证明的是**返回值**不再谎报写入。
  const second = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: "2026-02-02T00:00:00.000Z" });
  assert.equal(second.status, "already_cancelled");
  assert.equal(second.written, false);

  const raw = await store.loadRawRows(KEY);
  const markers = raw.filter((record) => record.kind === "cancel");
  assert.equal(markers.length, 1, "账本里只有一条标记行");
  // 第三次也一样（不靠「第二次刚好在窗口内」的巧合）。
  const third = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: "2026-03-03T00:00:00.000Z" });
  assert.equal(third.status, "already_cancelled");
  assert.equal(third.written, false);
});

// 判据 4 的辅助格：`load()` 返回**原始行**的宿主（标记行在 load 里可见）也必须幂等——
// 那一格走的是 helper 的第一判据（找到同 dedupKey 的标记行），不是投影后的 `cancelled`。
test("#1013 判据4b：load 返回原始行的 store 上，标记行同样命中幂等", async () => {
  const store = rawStore();
  await appendUserTurn(store, { key: KEY, text: "甲", messageId: "m1" });

  const first = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: TS });
  assert.equal(first.status, "cancelled");
  assert.equal(first.written, true);

  const second = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: "2026-02-02T00:00:00.000Z" });
  assert.equal(second.status, "already_cancelled");
  assert.equal(second.written, false);
  assert.equal(second.record.kind, "cancel");

  const markers = store.rows.filter((record) => record.kind === "cancel");
  assert.equal(markers.length, 1, "账本里只有一条标记行");
});

// ── 判据 7：含 kind:cancel 的账本喂三方不炸、正文不翻倍、二次调用同引用 ──────────
test("#1013 判据7：含 cancel 标记的账本喂 fold 三方不炸、正文不翻倍、二次调用同引用", () => {
  const rows = [hostInput("m1", "甲"), cancelMarker("m1")];

  const folded = foldMessageRows(rows);
  assert.equal(folded.length, 1, "标记行被吃掉、只剩 A");
  assert.equal(folded[0].cancelled, true);
  assert.equal(folded.some((record) => record.kind === "cancel"), false);
  assert.equal(countMessagesWithText(folded.flatMap((record) => record.messages ?? []), "甲"), 1, "正文不翻倍");

  const foldedAgain = foldMessageRows(folded);
  assert.strictEqual(foldedAgain, folded, "二次调用返回同一引用（幂等）");

  // foldLedgerMessages 返回 `{ message, round }`，且只对**已投影**（带 cancelled）的行做跳过：
  // 真实管线是 load → foldMessageRows 投影 → foldLedgerMessages，所以这里喂投影后的行、取正文读 `entry.message`。
  const entries = foldLedgerMessages(folded);
  assert.equal(countMessagesWithText(entries.map((entry) => entry.message), "甲"), 0, "撤回项不进模型视图");

  // 引擎轮 + 标记：撤回项不进、引擎正文只出现一次。
  const mixed = [hostInput("m1", "甲"), engineRound(0, [msg("assistant", "回应")]), cancelMarker("m1")];
  const mixedFolded = foldMessageRows(mixed);
  assert.equal(countMessagesWithText(mixedFolded.flatMap((record) => record.messages ?? []), "回应"), 1);
  assert.equal(countMessagesWithText(mixedFolded.flatMap((record) => record.messages ?? []), "甲"), 1);
  // foldLedgerMessages 接**投影后**的行；它返回 `{ message, round }`，取正文要读 `entry.message`。
  assert.equal(countMessagesWithText(foldLedgerMessages(mixedFolded).map((entry) => entry.message), "回应"), 1, "引擎回应只出现一次");
  assert.equal(countMessagesWithText(foldLedgerMessages(mixedFolded).map((entry) => entry.message), "甲"), 0, "撤回项不进模型视图（引擎侧）");
  // 直接把含 kind:cancel 的原始账本喂进去也不炸（标记行 messages 为空、不该翻倍）。
  assert.doesNotThrow(() => foldLedgerMessages(mixed));
});

// ── cancelUserTurn：参数校验 + 拒绝路径（用 rawStore，load 见原始行）─────────────
test("#1013 cancelUserTurn 参数校验：store / key / messageId 违约抛 TypeError", async () => {
  const store = rawStore();
  await assert.rejects(() => cancelUserTurn(null, { key: KEY, messageId: "m1" }), TypeError);
  await assert.rejects(() => cancelUserTurn({ load() {} }, { key: KEY, messageId: "m1" }), TypeError);
  await assert.rejects(() => cancelUserTurn(store, { key: "", messageId: "m1" }), TypeError);
  await assert.rejects(() => cancelUserTurn(store, { key: KEY, messageId: {} }), TypeError);
});

test("#1013 cancelUserTurn 拒绝：目标不在 / 非 user 轮 / 已被消费", async () => {
  const absent = rawStore();
  assert.deepEqual(await cancelUserTurn(absent, { key: KEY, messageId: "m9" }), {
    status: "refused", reason: "turn_absent",
  });

  const notUser = rawStore();
  await notUser.appendRound(KEY, {
    round: 0, dedupKey: `${KEY}:input:m1`, messages: [msg("assistant", "不是用户轮")],
  });
  assert.deepEqual(await cancelUserTurn(notUser, { key: KEY, messageId: "m1" }), {
    status: "refused", reason: "not_a_user_turn",
  });

  const consumed = rawStore();
  await appendUserTurn(consumed, { key: KEY, text: "甲", messageId: "m1" });
  await consumed.appendRound(KEY, engineRound(0, [msg("assistant", "回应")]));
  assert.deepEqual(await cancelUserTurn(consumed, { key: KEY, messageId: "m1" }), {
    status: "refused", reason: "turn_already_consumed",
  });
  assert.equal(consumed.rows.filter((record) => record.kind === "cancel").length, 0, "拒撤不写任何行");
});

test("#1013 cancelUserTurn：目标行 round 非安全整数 → 抛 TypeError", async () => {
  const store = rawStore();
  // 直接 push 绕过 stub 自身的 safe-round 守卫：要造的是「账本里已躺了一条坏 round 的目标行」。
  store.rows.push({ round: 1.5, dedupKey: `${KEY}:input:m1`, messages: [msg("user", "甲")] });
  await assert.rejects(
    () => cancelUserTurn(store, { key: KEY, messageId: "m1" }),
    (error) => error instanceof TypeError && /round/.test(error.message) && /m1/.test(error.message),
  );
});

// ── 判据 1（主判据）：撤回 A → 追加 B ⇒ 下一次 resume 的模型输入只含 B ────────
test("#1013 判据1：撤回 A→追加 B ⇒ resume 模型输入只含 B（折叠视图 + 续跑锥点）", async () => {
  const store = createMemoryTranscriptStore();
  await appendUserTurn(store, { key: KEY, text: "甲", messageId: "m1" });
  const cancel = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: TS });
  assert.equal(cancel.status, "cancelled");
  await appendUserTurn(store, { key: KEY, text: "乙", messageId: "m2" });

  const rows = await store.load(KEY);
  // 选「restoreResume 的最小等价断言」：resume-manager.js:639 把 `foldLedgerMessages(...)` 直接
  // 赋给 `ctx.messages`（模型输入），故断言折叠视图即等价（不跑整引擎）。
  const model = foldLedgerMessages(rows).map((entry) => entry.message);
  assert.equal(countMessagesWithText(model, "乙"), 1, "B 进模型输入");
  assert.equal(countMessagesWithText(model, "甲"), 0, "A 不进模型输入");
  assert.equal(model.length, 1, "模型输入只含 B 一条");

  // 续跑锥点（countResumeAnchor 同样经 foldLedgerMessages）：撤回项被算没了 ⇒ 0。
  assert.equal(countResumeAnchor(rows), 0, "撤回 A 后锥点不含撤回项");
  // 对照：同一本账但 A 没撤回 ⇒ 锥点会把 A 当宿主预写行算进去 ⇒ 1（证明确实是撤回改变了它）。
  const control = createMemoryTranscriptStore();
  await appendUserTurn(control, { key: KEY, text: "甲", messageId: "m1" });
  await appendUserTurn(control, { key: KEY, text: "乙", messageId: "m2" });
  assert.equal(countResumeAnchor(await control.load(KEY)), 1, "未撤回时锥点会含 A");
});

// ── 判据 5：尾行是被取消的 user 行 + 更早处悬空 tool_use ⇒ 仍结清 ────────────
test("#1013 判据5：取消尾行不挡悬空 tool_use 结清（折叠序 assistant[TU]→user[TR]→user[text]）", async () => {
  const store = createMemoryTranscriptStore();
  const toolUse = (id) => ({ type: "tool_use", id, name: "work", input: {} });
  // 悬空 assistant[tool_use] 与尾行 user 都用 appendRound 直落（绕开 appendUserTurn 自带的结清时机）。
  // 悬空行用 `kind:"message"`、不带 `roundKey`（与 765 测试同口径）：带正文的 `:round:0` 载体行
  // 会触发与撤回无关的「同轮载体已有正文⇒拒写」（SETTLE_REFUSED_ROUND_CARRIER_HAS_BODY）。
  await store.appendRound(KEY, {
    round: 0,
    kind: "message",
    seq: 0,
    dedupKey: `${KEY}:msg:0:0`,
    messages: [{ role: "assistant", content: [toolUse("tu1")] }],
  });
  await store.appendRound(KEY, hostInput("m1", "甲", 0));
  const cancel = await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: TS });
  assert.equal(cancel.status, "cancelled");

  const appended = await appendUserTurn(store, { key: KEY, text: "乙", messageId: "m2" });
  assert.ok(appended.unsettledToolUses, "取消尾行被滤掉后悬空重新可见 ⇒ 必须结清");
  assert.equal(appended.unsettledToolUses.status, "settled");

  const messages = foldLedgerMessages(await store.load(KEY)).map((entry) => entry.message);
  const shape = messages.map((message) => `${message.role}[${(Array.isArray(message.content) ? message.content : []).map((b) => b?.type).join(",")}]`);
  assert.deepEqual(shape, ["assistant[tool_use]", "user[tool_result]", "user[text]"], "出网序不得是 assistant[TU]→user[text]");
  assert.equal(countMessagesWithText(messages, "甲"), 0, "被取消的尾行不进模型视图");
  assert.doesNotThrow(() => validateMessages(messages), "assistant[TU] 紧邻 tool_result ⇒ 不 400");
});

// ── 判据 6：recall 视图排除撤回正文；evidenceRef 回查给显式原因（retracted）──────
test("#1013 判据6：collectRoundMessagesInRange 排除撤回正文；evidenceRef 给 retracted 显式原因", async () => {
  // 撤回轮放在 round 1（evidenceRef.round_no 必须 ≥1）。
  const retractedInput = { round: 1, dedupKey: `${KEY}:input:m1`, messages: [msg("user", "甲")] };
  const rows = [
    retractedInput,
    { round: 1, messages: [], kind: "cancel", dedupKey: `${KEY}:cancel:m1`, targetKey: `${KEY}:input:m1`, ts: TS },
    engineRound(1, [msg("assistant", "回应")]),
  ];
  const projected = foldMessageRows(rows);

  // 6a：collectRoundMessagesInRange 不含撤回正文、引擎正文仍在。
  const texts = collectRoundMessagesInRange(projected, 1, 1).map((entry) => entry.text);
  assert.ok(!texts.some((t) => t.includes("甲")), "撤回正文不进 recall 取回");
  assert.ok(texts.some((t) => t.includes("回应")), "同轮引擎正文仍在");

  // 6b：evidenceRef 回查被撤回轮 ⇒ 专门原因码 retracted，而不是通用「找不到」/not_folded。
  const pos = messageRowPosition(retractedInput.messages[0], retractedInput, 0);
  const ref = {
    round_no: pos.round_no,
    row_key: pos.row_key,
    msg_seq: pos.msg_seq,
    charRange: [0, 1],
    bytes: 1,
    sha256: "0".repeat(64),
  };
  const { executeTool } = createBuiltinRecallTools({ readLedgerRows: () => projected });
  const result = JSON.parse(await executeTool({ name: "recall_read", input: { evidenceRef: ref } }));
  assert.equal(result.reasonCode, "retracted", "evidenceRef 给 retracted 专门原因码");
  assert.ok(!JSON.stringify(result).includes("not_folded") && !/台账里没有这个 ref/.test(result.reason ?? ""), "不得冒充 not_folded / 通用找不到");
});

// ── 判据 8（验收评审必修①）：快路径的结清也要先投影撤回标记 ──────────────────────
/**
 * 把内存 store 包成「实现了 #157 两根点查探针」的宿主 store：`appendUserTurn` 会走快路径，
 * 账本行只能来自 `loadRawRows`（**原始行**，撤回标记还没投到目标行上）。
 */
function fastPathStore(inner) {
  return {
    appendRound: (key, record) => inner.appendRound(key, record),
    load: (key) => inner.load(key),
    loadRawRows: (key) => inner.loadRawRows(key),
    async loadByDedupKey(key, dedupKey) {
      const rows = await inner.loadRawRows(key);
      return rows.find((row) => (row?.dedupKey ?? row?.roundKey) === dedupKey) ?? null;
    },
    async loadMaxRound(key) {
      const rows = await inner.loadRawRows(key);
      return Math.max(0, ...rows.map((row) => (Number.isSafeInteger(row?.round) ? row.round : 0)));
    },
  };
}

test("#1013 判据8：快路径（loadRawRows）结清悬空 tool_use 前先投影撤回标记", async () => {
  const store = fastPathStore(createMemoryTranscriptStore());
  const toolUse = (id) => ({ type: "tool_use", id, name: "work", input: {} });
  await store.appendRound(KEY, {
    round: 0,
    kind: "message",
    seq: 0,
    dedupKey: `${KEY}:msg:0:0`,
    messages: [{ role: "assistant", content: [toolUse("tu1")] }],
  });
  await store.appendRound(KEY, hostInput("m1", "甲", 0));
  assert.equal((await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: TS })).status, "cancelled");

  const appended = await appendUserTurn(store, { key: KEY, text: "乙", messageId: "m2" });
  assert.ok(appended.unsettledToolUses, "快路径同样要把悬空判出来（撤回行不是尾行）");
  assert.equal(appended.unsettledToolUses.status, "settled", "悬空必须结清，不能因为撤回行挡在尾行就判 clean");

  const shape = foldLedgerMessages(await store.load(KEY))
    .map((entry) => `${entry.message.role}[${(Array.isArray(entry.message.content) ? entry.message.content : []).map((b) => b?.type).join(",")}]`);
  assert.deepEqual(shape, ["assistant[tool_use]", "user[tool_result]", "user[text]"], "出网序不得是 assistant[TU]→user[text]");
});

// ── 判据 9（验收评审必修②）：taskBriefSource 的 round-0 种子不含被撤回的行 ──────
test("#1013 判据9：taskBriefSource 的 round-0 种子排除被撤回的行", async () => {
  const store = createMemoryTranscriptStore();
  await appendUserTurn(store, { key: KEY, text: "甲", messageId: "m1", ts: TS });
  await cancelUserTurn(store, { key: KEY, messageId: "m1", ts: TS });
  await appendUserTurn(store, { key: KEY, text: "乙", messageId: "m2", ts: TS });

  const seeds = roundZeroSeedMessages(await store.load(KEY));
  assert.equal(seeds.length, 1, "round-0 只剩未撤回的那条");
  assert.match(JSON.stringify(seeds), /乙/);
  assert.doesNotMatch(JSON.stringify(seeds), /甲/, "被撤回的正文不得从 taskBriefSource 这条旁路回到 judge 眼前");

  // 对照：同一形状但不撤回 ⇒ 两条都在（证明是撤回改变了它，不是种子口径变了）。
  const control = createMemoryTranscriptStore();
  await appendUserTurn(control, { key: KEY, text: "甲", messageId: "m1", ts: TS });
  await appendUserTurn(control, { key: KEY, text: "乙", messageId: "m2", ts: TS });
  assert.equal(roundZeroSeedMessages(await control.load(KEY)).length, 2);
});

// ── 判据 9b（评审 nit）：接线层也锁住——`restoreResume` 赋给 ctx.taskBriefSource 的值 ────
// 判据 9 只测 `roundZeroSeedMessages` 本身；若 `restoreResume` 那行被改回旧筛选，9 仍然绿。
// 这一格直接调 `restoreResume`（最小 ctx），断言它真正写进 `ctx.taskBriefSource` 的东西不含撤回正文
// ——那是 taskBriefSource 进 judge 提示词之前的最后一个可观察点。
test("#1013 判据9b：restoreResume 写进 ctx.taskBriefSource 的值不含撤回行", async () => {
  const runId = "retract-task-brief";
  const store = createMemoryTranscriptStore();
  await appendUserTurn(store, { key: runId, text: "被撤回的任务甲", messageId: "m1", ts: TS });
  await cancelUserTurn(store, { key: runId, messageId: "m1", ts: TS });
  await store.appendRound(runId, {
    round: 1,
    roundKey: `${runId}:round:1`,
    dedupKey: `${runId}:msg:1:0`,
    kind: "message",
    seq: 0,
    messages: [{ role: "assistant", content: [{ type: "text", text: "上一轮的结论" }] }],
    ts: TS,
  });

  // 最小 ctx：只喂 restoreResume 真会读/写的那些格子（它的其余入参都是可选访问器）。
  const ctx = {
    store,
    runId,
    resume: true,
    persistenceRequired: true,
    messages: [],
    messageRounds: new Map(),
    messageSeqByRound: new Map(),
    toolStats: new Map(),
    governorState: { timeline: [] },
    compactionStats: [],
    executedEvidenceToolIds: new Set(),
    archivedOutputs: [],
    resolvedWriteToolNames: [],
    resolvedWriteToolPathKeys: [],
    board: "",
    boardEvents: [],
    judgeInterceptCount: 0,
    rounds: 0,
    lowBudgetPrompted: false,
    resumePendingTools: [],
    resumeTailMessages: [],
    resumeMidSequenceToolResults: [],
    resumeMidSequenceAbandons: [],
    resumeUnledgeredToolResults: [],
    resumeLedgerToolResults: [],
    resumeExecutedToolIds: new Set(),
    markRunState: async () => {},
    persist: async () => true,
    fail: async (error) => { throw error; },
    addGovernorHistory: () => {},
    notifyCapabilitySkipped: () => {},
    recordFileWrites: () => {},
    restoreErrorSeen: () => {},
  };
  await restoreResume(ctx);

  assert.ok(Array.isArray(ctx.taskBriefSource), "restoreResume 必须写 taskBriefSource（否则这格什么也没证明）");
  assert.equal(ctx.taskBriefSource.length, 0, "唯一一条 round-0 行被撤回 ⇒ 种子为空");
  assert.doesNotMatch(JSON.stringify(ctx.taskBriefSource), /被撤回的任务甲/, "撤回正文不得成为 taskBriefSource");
});

// ── 判据 10（issue #1006 判据 4 的用户可见面）：续跑时**真实 provider 请求**里没有撤回正文 ──
// 上面各格都止于 foldLedgerMessages / restoreResume / REPL 接线；这一格走完整 resume 路径，
// 断言模型**真的收到**的那份请求：撤回 A 后追加 B ⇒ 首发给模型的 messages 只含 B。
test("#1013 判据10：续跑首发的真实 provider 请求不含被撤回正文（只含后追加的那条）", async () => {
  const runId = "retract-request-face";
  const store = createMemoryTranscriptStore();
  await appendUserTurn(store, { key: runId, text: "甲：请执行 sleep 240", messageId: "m1", ts: TS });
  assert.equal((await cancelUserTurn(store, { key: runId, messageId: "m1", ts: TS })).status, "cancelled");
  await appendUserTurn(store, { key: runId, text: "乙：回 ok 即可", messageId: "m2", ts: TS });

  const provider = createFakeProvider([
    { content: [{ type: "text", text: "ok" }], stopReason: "end_turn" },
  ]);
  await runDirect({
    provider,
    store,
    executeTool: async () => "unused",
    config: {
      input: { wrapup: false },
      run: { resume: true, runId, maxRounds: 1, completion: false },
    },
  });

  assert.ok(provider.requests.length >= 1, "必须有真实请求（否则这格什么也没证明）");
  // 断言**整个请求对象**（不只 `messages`）：正文若被错放到 `system` / 工具描述等字段，这格也要红。
  const wire = JSON.stringify(provider.requests[0] ?? {});
  assert.match(wire, /乙：回 ok 即可/, "后追加的那条必须进请求");
  assert.doesNotMatch(wire, /甲：请执行 sleep 240/, "被撤回的正文不得出现在模型收到的请求里");
});
