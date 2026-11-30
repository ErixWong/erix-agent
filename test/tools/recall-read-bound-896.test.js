// @ts-check
// issue #896 缺陷①②判据（fix-261201-06）：
//   ① 逐字模式加顶——按消息粒度、超顶报 truncated + messagesOmitted + totalBytes + 收窄指引；
//   ② 不许切半条消息；③ 没超顶不出现 truncated 键；④ cancelled 行三条路径统一过滤。
// 纯手搓账本行，零 provider / 零 port（口径与 recall-pattern-896 一致）。
import test from "node:test";
import assert from "node:assert/strict";

import { createBuiltinRecallTools } from "../../src/index.js";
import { collectRoundMessagesInRange, MAX_TOTAL_TOKENS } from "../../src/tools/recall.js";
import { estimateTokens } from "../../src/tokens.js";

/** @param {any[]} rows */
const tool = (rows) => createBuiltinRecallTools({ readLedgerRows: () => rows });

// ─── 判据①：逐字模式加顶（一轮 2 万字 ⇒ 估算 ≤ 预算 + 报账齐全）───────────────────

test("#896-bound-1 逐字模式加顶：一轮 2 万字 ⇒ 回包 ≤ 预算、truncated:true、messagesOmitted≥1、totalBytes=真实字节", async () => {
  const all = [
    { role: "assistant", content: "MARKER_BIG_" + "x".repeat(20000) },
    { role: "tool", content: "ECHO:tiny" },
  ];
  const rows = [{ round: 11, messages: all }];
  const raw = await tool(rows).executeTool({ name: "recall_read", input: { round: 11 } });
  const r = JSON.parse(raw);

  assert.equal(r.status, "found");
  // 预算只量**正文（messages 序列化后的回包）**（与实现同口径：报账字段是与 grep「概览」同类的报告开销，叠在顶之上）。
  assert.ok(estimateTokens(JSON.stringify(r.messages)) <= MAX_TOTAL_TOKENS,
    `返回正文必须 ≤ ${MAX_TOTAL_TOKENS} tok，实得 ${estimateTokens(JSON.stringify(r.messages))}`);
  // 整包（含报账串）也与 grep 同量级封顶（1500 正文 + 报告串 ≤ 一个概览档），不失控。
  assert.ok(estimateTokens(raw) <= MAX_TOTAL_TOKENS + 500,
    `整包必须与 grep 同量级封顶，实得 ${estimateTokens(raw)}`);
  assert.equal(r.truncated, true, "超顶必须报 truncated:true");
  assert.ok(r.messagesOmitted >= 1, `必须报 messagesOmitted≥1，实得 ${r.messagesOmitted}`);
  // totalBytes 是**全部**消息的真实字节数（不是返回子集）。
  assert.equal(r.totalBytes, Buffer.byteLength(JSON.stringify(all), "utf8"), "totalBytes 必须等于全部消息的真实字节数");
  // 一句可执行的收窄指引：必须点名 pattern 与 fromRound/toRound 两条收窄路。
  assert.ok(typeof r.hint === "string" && r.hint.includes("pattern") && r.hint.includes("fromRound"),
    `收窄指引须可执行（点名 pattern / fromRound），实测：${r.hint}`);
});

// ─── 判据②：不许切半条消息（每条返回消息与账本原文 deepEqual；返回为连续前缀）────────

test("#896-bound-2 不许切半条：3 条消息第 2 条超大 ⇒ 每条返回消息与账本逐字 deepEqual、返回是连续前缀", async () => {
  const m1 = { role: "user", content: "A_FIRST" };
  const m2 = { role: "user", content: "B_HUGE_" + "y".repeat(9000) };
  const m3 = { role: "user", content: "C_LAST" };
  const all = [m1, m2, m3];
  const rows = [{ round: 5, messages: all }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { round: 5 } }));

  assert.equal(r.truncated, true, "该轮必然超顶");
  // 返回的必须是账本原文的一段**连续前缀**（第 2 条要么整条在、要么整条不在，绝不半条）。
  assert.deepEqual(r.messages, all.slice(0, r.messages.length), "返回必须是账本消息的连续前缀");
  for (const m of r.messages) {
    assert.ok(all.some((lm) => JSON.stringify(lm) === JSON.stringify(m)),
      "每条返回消息必须与账本某条消息逐字 deepEqual（不许出现被字节切开的半条）");
  }
  // 第 2 条超大：要么完整含它、要么完全不含它——这里断言「不含半条」的机器形态：
  // 任何一条返回消息都不能是 m2 内容的一个真前缀。
  for (const m of r.messages) {
    const t = String(/** @type {any} */ (m).content);
    assert.ok(!(m2.content.startsWith(t) && t.length > 0 && t.length < m2.content.length),
      "绝不允许返回 m2 的一段真前缀（那意味着按字节切了半条）");
  }
});

// ─── 判据③：没超顶不出现截断话术（写死口径：缺省即不出现 truncated 键）──────────────

test("#896-bound-3 没超顶：小轮 ⇒ 返回里不出现 truncated 键（口径：不出现 = 没截断）", async () => {
  const rows = [{ round: 2, messages: [{ role: "user", content: "tiny round, well under budget" }] }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { round: 2 } }));
  assert.equal(r.status, "found");
  assert.ok(!("truncated" in r), "没超顶时不得出现 truncated 键（防止每发请求都念一遍废话）");
  assert.ok(!("messagesOmitted" in r) && !("totalBytes" in r), "没超顶时也不得出现报账字段");
});

// ─── 判据④：cancelled 行三条路径统一过滤 ────────────────────────────────────────
// 同一条 cancelled:true 的行、正文含 CANCEL_ME ⇒ 逐字 / grep / collectRoundMessagesInRange 三处都不返回它。

function cancelledRows() {
  return [
    // 被撤销的轮载体行：正文含 CANCEL_ME
    { kind: "round", round: 7, roundKey: "run7:cancelled", cancelled: true, messages: [{ role: "user", content: "CANCEL_ME_should_not_appear" }] },
    // 同轮一条正常行：正文含 KEEP_ME（证明是「过滤掉撤销行」而非「整轮为空」）
    { kind: "round", round: 7, roundKey: "run7:kept", messages: [{ role: "user", content: "KEEP_ME_normal_row" }] },
  ];
}

test("#896-cancel-verbatim 逐字模式：cancelled 行不返回（同轮的 KEEP 仍在）", async () => {
  const r = JSON.parse(await tool(cancelledRows()).executeTool({ name: "recall_read", input: { round: 7 } }));
  assert.equal(r.status, "found");
  const joined = JSON.stringify(r.messages);
  assert.ok(joined.includes("KEEP_ME_normal_row"), "同轮正常行必须照常返回");
  assert.ok(!joined.includes("CANCEL_ME"), "cancelled 行绝不返回");
});

test("#896-cancel-grep grep 模式：cancelled 行不算命中（CANCEL_ME ⇒ no_match、KEEP_ME ⇒ found）", async () => {
  const t = tool(cancelledRows());
  const cancelHit = JSON.parse(await t.executeTool({ name: "recall_read", input: { pattern: "CANCEL_ME" } }));
  assert.notEqual(cancelHit.status, "found", `cancelled 行的正文不得算命中，实测 ${cancelHit.status}`);
  assert.equal(cancelHit.segments.length, 0, "cancelled 行不得产生任何 segment");

  const keepHit = JSON.parse(await t.executeTool({ name: "recall_read", input: { pattern: "KEEP_ME" } }));
  assert.equal(keepHit.status, "found", "同轮正常行必须照常命中（证明不是整轮被判空）");
});

test("#896-cancel-collectRange collectRoundMessagesInRange：cancelled 行不出现在返回里", () => {
  const out = collectRoundMessagesInRange(cancelledRows(), 7, 7);
  const joined = JSON.stringify(out);
  assert.ok(joined.includes("KEEP_ME_normal_row"), "同轮正常行必须出现");
  assert.ok(!joined.includes("CANCEL_ME"), "cancelled 行绝不出现（与 recall_ask 口径一致）");
});

// 三路一致性：同一条 cancelled 行 ⇒ 三处对「账本里有什么」的答案必须一致（都不含 CANCEL_ME）。
test("#896-cancel-consistency 三路一致：逐字 / grep / collectRange 对同一 cancelled 行都不返回它", async () => {
  const rows = cancelledRows();
  const t = tool(rows);
  const verbatim = JSON.parse(await t.executeTool({ name: "recall_read", input: { round: 7 } }));
  const grep = JSON.parse(await t.executeTool({ name: "recall_read", input: { pattern: "CANCEL_ME" } }));
  const range = collectRoundMessagesInRange(rows, 7, 7);

  const vHas = JSON.stringify(verbatim.messages).includes("CANCEL_ME");
  const gHas = JSON.stringify(grep.segments).includes("CANCEL_ME");
  const rHas = JSON.stringify(range).includes("CANCEL_ME");
  assert.equal(vHas, false, "逐字模式不得含 cancelled 正文");
  assert.equal(gHas, false, "grep 模式不得含 cancelled 正文");
  assert.equal(rHas, false, "collectRoundMessagesInRange 不得含 cancelled 正文");
  // 三条路径口径相同：全为 false。
  assert.equal(vHas, gHas, "逐字与 grep 必须口径一致");
  assert.equal(gHas, rHas, "grep 与 collectRange 必须口径一致");
});
