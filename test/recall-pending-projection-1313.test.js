// @ts-check
// issue #1313（P1）：recall 工具不得把 `load()` 尾部投影的 pending 伪行当账本内容。
//
// 症状：`store.load()` 会把未物化待办投影成 `maxRound+1` 的伪行（#1277 C3，`projectPendingInputs`）。
// recall 直接遍历 `load()` 输出而不剥伪行 ⇒ ① 逐字 / grep 模式会把还没物化的待办正文回给模型；
// ② evidenceRef 的生成侧（`collectRoundMessagesInRange` 是生成与回验共用的地址/原文口径）会对着一段
// **不落盘**的投影文本发指纹（charRange/sha256 落在伪行上）⇒ 回验无法稳定对上。
//
// 判据：有 pending 伪行时 recall 不返回它；伪行的 evidenceRef 回验为 invalid（而不是 found/stale）；
// 只剥 Symbol 哨兵伪行，真实行（含带 `pending: true` 的）逐字不动。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { collectRoundMessagesInRange, createBuiltinRecallTools } from "../src/tools/recall.js";
import {
  encodeInputPendingEvent,
  projectPendingInputs,
  isPendingProjectionRow,
} from "../src/store/input-pending.js";
import { messageRowPosition } from "../src/store/message-rows.js";

const KEY = "r1";
const TS = "2026-01-01T00:00:00.000Z";
const text = (/** @param {string} t */ t) => ({ type: "text", text: t });
const msg = (/** @param {string} role */ role, /** @param {string} t */ t) => ({ role, content: [text(t)] });

/** 引擎轮载体行。 */
const engineRound = (/** @param {number} round */ round, /** @param {any[]} messages */ messages) => ({
  round,
  dedupKey: `${KEY}:engine:round:${String(round)}`,
  roundKey: `${KEY}:round:${String(round)}`,
  messages,
});

/** 真实账本行 + `load()` 尾部投影出来的一条待办伪行（round = maxRound+1）。 */
function loadLikeRows() {
  const records = [engineRound(1, [msg("assistant", "引擎回应")])];
  const eventRows = [encodeInputPendingEvent({ extId: "m9", text: "待办诱饵", ts: TS })];
  return projectPendingInputs(records, eventRows, []);
}

/** @param {any[]} rows */
const recallWith = (rows) => createBuiltinRecallTools({ readLedgerRows: () => rows });

test("#1313 前提：投影确实造出带哨兵的伪行（判据本身有效）", () => {
  const rows = loadLikeRows();
  const pending = rows.filter(isPendingProjectionRow);
  assert.equal(pending.length, 1, "load() 形状里应恰有一条投影伪行");
  assert.equal(pending[0].round, 2, "伪行轮号 = maxRound+1（正是会被当成第 2 轮内容的那个号）");
});

test("#1313 collectRoundMessagesInRange（evidenceRef 生成/回验共用口径）不含伪行正文", () => {
  const rows = loadLikeRows();
  const entries = collectRoundMessagesInRange(rows, 1, 3);
  const texts = entries.map((e) => e.text);
  assert.ok(!texts.some((t) => t.includes("待办诱饵")), "伪行正文不得进生成侧口径");
  assert.ok(texts.some((t) => t.includes("引擎回应")), "真实轮正文逐字仍在");
  assert.ok(!entries.some((e) => e.row_key === "pending:m9"), "伪行的投影 roundKey 不得作为行身份交出去");
});

test("#1313 逐字模式：recall_read({round: 伪行轮号}) 不返回伪行", async () => {
  const { executeTool } = recallWith(loadLikeRows());
  const result = JSON.parse(await executeTool({ name: "recall_read", input: { round: 2 } }));
  assert.equal(result.status, "not_folded", "第 2 轮只有伪行 ⇒ 账本里没有该轮正文，不能冒充 found");
  assert.ok(!JSON.stringify(result).includes("待办诱饵"), "未物化待办正文不得进模型可见结果");

  // 同一路子上的真实轮不受影响。
  const real = JSON.parse(await executeTool({ name: "recall_read", input: { round: 1 } }));
  assert.equal(real.status, "found");
  assert.ok(JSON.stringify(real).includes("引擎回应"), "真实轮正文逐字取回");
});

test("#1313 grep 模式：伪行不被命中；只有伪行的账本仍判 empty", async () => {
  const { executeTool } = recallWith(loadLikeRows());
  const hit = JSON.parse(await executeTool({ name: "recall_read", input: { pattern: "待办诱饵" } }));
  assert.equal(hit.status, "no_match", "grep 不得命中还没物化的待办正文");

  // 账本级分类：只有伪行 ⇒ 账本里一条正文都没有（伪行不是账本内容）。
  const onlyPending = projectPendingInputs([], [encodeInputPendingEvent({ extId: "m10", text: "只有待办" })], []);
  assert.ok(onlyPending.some(isPendingProjectionRow), "前提：这一份只有伪行");
  const { executeTool: exec2 } = recallWith(onlyPending);
  const empty = JSON.parse(await exec2({ name: "recall_read", input: { pattern: "只有待办" } }));
  assert.equal(empty.status, "empty", "伪行不得把空账本撑成「有正文」");
});

test("#1313 伪行的 evidenceRef 回验为 invalid（不再对着一段不落盘的投影文本 found）", async () => {
  const rows = loadLikeRows();
  const pseudo = rows.find(isPendingProjectionRow);
  const position = messageRowPosition(pseudo.messages[0], pseudo, 0);
  assert.ok(position !== null, "前提：伪行消息能算出地址（修前正是这个地址被发成 ref）");
  const slice = pseudo.messages[0].content[0].text;
  const ref = {
    round_no: position.round_no,
    row_key: position.row_key,
    msg_seq: position.msg_seq,
    charRange: [0, slice.length],
    bytes: Buffer.byteLength(slice, "utf8"),
    sha256: createHash("sha256").update(slice, "utf8").digest("hex"),
  };
  const { executeTool } = recallWith(rows);
  const result = JSON.parse(await executeTool({ name: "recall_read", input: { evidenceRef: ref } }));
  assert.equal(result.status, "invalid", "指向伪行的 ref 一律 invalid：既不 found（伪行不是账本），也不 stale（不是内容漂移）");
});

test("#1313 只剥 Symbol 哨兵：带 pending: true 的真实行逐字不动", async () => {
  // 内置 appendRound 不拒额外字段 ⇒ 真实行也可能带 `pending: true`；排它会把真实行当伪行。
  const rows = [engineRound(1, [msg("assistant", "真实带 pending 标记")])];
  rows[0].pending = true;
  assert.equal(isPendingProjectionRow(rows[0]), false, "同判据：pending: true 不算伪行");
  const { executeTool } = recallWith(rows);
  const result = JSON.parse(await executeTool({ name: "recall_read", input: { round: 1 } }));
  assert.equal(result.status, "found");
  assert.ok(JSON.stringify(result).includes("真实带 pending 标记"), "真实行不得被误剥");
});
