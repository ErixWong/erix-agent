// @ts-check
// issue #896 缺陷①②判据（fix-261201-06）：
//   ① 逐字模式加顶——按消息粒度、超顶报 truncated + messagesOmitted + totalBytes + 收窄指引；
//   ② 不许切半条消息；③ 没超顶不出现 truncated 键；④ cancelled 行三条路径统一过滤。
// 纯手搓账本行，零 provider / 零 port（口径与 recall-pattern-896 一致）。
import test from "node:test";
import assert from "node:assert/strict";

import { createBuiltinRecallTools } from "../../src/index.js";
import { assembleLogicalMessages } from "../../src/store/message-rows.js";
import { collectRoundMessagesInRange, MAX_TOTAL_TOKENS } from "../../src/tools/recall.js";
import { estimateTokens } from "../../src/tokens.js";

/** @param {any[]} rows */
const tool = (rows) => createBuiltinRecallTools({ readLedgerRows: () => rows });

// ─── 判据①：逐字模式加顶（一轮 2 万字 ⇒ 估算 ≤ 预算 + 报账齐全）───────────────────

test("#896-bound-1 逐字模式加顶：预算内的近顶消息必须留下、后面的超大消息被丢 ⇒ 回包 ≤ 预算、truncated:true、messagesOmitted≥1、totalBytes=真实字节", async () => {
  // 夹具修正（copilot 复审 PR #1028 阻塞②）：旧夹具把**单条就远超预算**的消息放在首位，而截断
  // 是从尾部往前丢 ⇒ 无论实现对不对都只会得到空返回，既证不了「预算内的消息被错杀」这个回归
  // （真实现场是 #898-3：一条 ≈**1355 tok**、单条在预算内的真实消息被挤空），也让下面的
  // 「至少含哪一条」根本没法断言。现在首位放那条 ≈1355 tok 的近顶消息（实测整条回包 1355 tok，
  // 内容长 4088 字），后面才放 2 万字的超大消息。
  const inBudget = { role: "assistant", content: "MARKER_MID1355_" + "x".repeat(4073) };
  const all = [
    inBudget,
    { role: "assistant", content: "MARKER_BIG_" + "x".repeat(20000) },
    { role: "tool", content: "ECHO:tiny" },
  ];
  const rows = [{ round: 11, messages: all }];
  const raw = await tool(rows).executeTool({ name: "recall_read", input: { round: 11 } });
  const r = JSON.parse(raw);

  assert.equal(r.status, "found");
  // 前提钉住：首位那条真的在预算内、且真的接近顶（不然这一格就退化成「小消息总能回来」）。
  const midTokens = estimateTokens(JSON.stringify([inBudget]));
  assert.equal(midTokens, 1355,
    `首位消息必须是预算内的近顶尺寸（钉住 #898-3 的 1355 tok 现场），实得 ${midTokens}`);
  assert.ok(estimateTokens(JSON.stringify(all)) > MAX_TOTAL_TOKENS, "整轮必须超顶，不然本格测不到截断");
  // 非空钉（旧版这里空数组也能过）：**预算内的那条必须留下**，被丢的只能是超顶的后面几条。
  assert.ok(Array.isArray(r.messages) && r.messages.length >= 1, `返回不得被挤空，实得 ${JSON.stringify(r.messages)}`);
  assert.ok(JSON.stringify(r.messages).includes("MARKER_MID1355_"),
    "预算内的近顶消息必须整条取回（旧回归：它被后面的超顶消息连带挤空）");
  assert.ok(!JSON.stringify(r.messages).includes("MARKER_BIG_"), "单条就超顶的消息不得出现半条");
  assert.deepEqual(r.messages, all.slice(0, r.messages.length), "返回必须是账本消息的连续前缀");
  // 预算只量**正文（messages 序列化后的回包）**（与实现同口径：报账字段是与 grep「概览」同类的报告开销，叠在顶之上）。
  assert.ok(estimateTokens(JSON.stringify(r.messages)) <= MAX_TOTAL_TOKENS,
    `返回正文必须 ≤ ${MAX_TOTAL_TOKENS} tok，实得 ${estimateTokens(JSON.stringify(r.messages))}`);
  // 整包（含报账串）也与 grep 同量级封顶（1500 正文 + 报告串 ≤ 一个概览档），不失控。
  assert.ok(estimateTokens(raw) <= MAX_TOTAL_TOKENS + 500,
    `整包必须与 grep 同量级封顶，实得 ${estimateTokens(raw)}`);
  assert.equal(r.truncated, true, "超顶必须报 truncated:true");
  assert.ok(r.messagesOmitted >= 1, `必须报 messagesOmitted≥1，实得 ${r.messagesOmitted}`);
  // 报账自洽：省略数 = **逻辑消息**总数 - 返回数（本格无 partOf ⇒ 逻辑数 == 物理条数）。
  assert.equal(r.messagesOmitted, all.length - r.messages.length, "messagesOmitted 必须等于省略的逻辑消息条数");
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
  // 非空钉（copilot 复审 PR #1028 阻塞②：旧版没有这一句 ⇒ 空数组也满足下面的前缀比较，
  // 两个循环直接跳过 ⇒ 这一格是空过的）：**首位小消息必须在**，跳不过任何一道循环。
  assert.ok(Array.isArray(r.messages) && r.messages.length >= 1,
    `返回不得被挤空（旧版空数组也能过），实得 ${JSON.stringify(r.messages)}`);
  assert.ok(JSON.stringify(r.messages).includes("A_FIRST"), `至少必须含首条 m1，实得 ${JSON.stringify(r.messages)}`);
  // 返回的必须是账本原文的一段**连续前缀**（第 2 条要么整条在、要么整条不在，绝不半条）。
  assert.deepEqual(r.messages, all.slice(0, r.messages.length), "返回必须是账本消息的连续前缀");
  // 后面的小消息不能越过装不下的 m2 被「跳着装」进来（连续前缀，不是任意子集）。
  const joined = JSON.stringify(r.messages);
  assert.ok(!joined.includes("C_LAST"), "m2 装不下 ⇒ 它后面的 m3 也不许出现（不许跳着装）");
  assert.equal(r.messagesOmitted, all.length - r.messages.length, "messagesOmitted 必须等于省略的逻辑消息条数");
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

// ─── 判据⑤（copilot 复审 PR #1028 阻塞①）：`partOf` 分片是**同一条逻辑消息**，不许切在组中间 ───
// 病根：逐字模式旧版先 `flatMap` 成**物理数组项**再按项从尾部截断，没有按 `partOf` 分组。
// 一条聚合 `tool_result` 拆成 3 片时，截断会停在第一片后面 ⇒ 返回里 `tool_use` 还在、它的
// `tool_result` 只剩第一片 ⇒ 模型看到一条**看起来成功的残缺工具结果**（比少一条消息更糟）。

const partKey = (round, /** @type {number} */ seq) => `run-part:msg:${round}:${String(seq)}`;
const PART_MARKERS = ["HEADPART_MARK", "MIDPART_MARK", "TAILPART_MARK"];

/** 一条聚合 `tool_result` 的 3 个片段（seq1 首片为锚、seq2/3 的 `partOf` 指认它）＋发 `tool_use` 的那条。
 *  装配后应是 **2** 条逻辑消息：`tool_use` 一条、`tool_result`（3 个 content block）一条。 */
function partRoundRows(round, middleText, { withToolUse = true, trailing = null } = {}) {
  const rows = [];
  if (withToolUse) {
    rows.push({
      kind: "message", round, seq: 0, dedupKey: partKey(round, 0),
      messages: [{ role: "assistant", content: [{ type: "tool_use", id: "tu_p", name: "echo", input: { text: "TOOLUSE_MARK" } }] }],
    });
  }
  const base = withToolUse ? 1 : 0;
  rows.push({
    kind: "message", round, seq: base, dedupKey: partKey(round, base),
    messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "tu_p", content: PART_MARKERS[0] }] }],
  });
  rows.push({
    kind: "message", round, seq: base + 1, dedupKey: partKey(round, base + 1), partOf: partKey(round, base),
    messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "tu_p", content: middleText }] }],
  });
  rows.push({
    kind: "message", round, seq: base + 2, dedupKey: partKey(round, base + 2), partOf: partKey(round, base),
    messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "tu_p", content: PART_MARKERS[2] }] }],
  });
  if (trailing !== null) {
    rows.push({ kind: "message", round, seq: base + 3, dedupKey: partKey(round, base + 3), messages: [{ role: "user", content: trailing }] });
  }
  return rows;
}

/** 原子性判据：账本里那一组 `partOf` 的片段，在返回里**要么一片都没有、要么全在一片里**。 */
function assertPartGroupsAtomic(messages, label) {
  const joined = JSON.stringify(messages);
  const present = PART_MARKERS.filter((m) => joined.includes(m)).length;
  assert.ok(present === 0 || present === PART_MARKERS.length,
    `${label}：同一 partOf 组的片段必须整组进/整组不进，实得分组返回 ${present}/${PART_MARKERS.length} 片`);
  if (present === 0) return;
  const carriers = messages.filter((m) => PART_MARKERS.every((x) => JSON.stringify(m).includes(x)));
  assert.equal(carriers.length, 1, `${label}：3 片必须在**同一条**逻辑消息里（不许散成多条）`);
  assert.equal(carriers[0].content.length, PART_MARKERS.length,
    `${label}：合并后该逻辑消息的 content 块数必须等于账本里该组的片段数`);
}

test("#896-part-1 partOf 组装：3 片同 partOf 且组装得下 ⇒ 返回 2 条逻辑消息、3 片全在同一条、不出现 truncated", async () => {
  const rows = partRoundRows(21, PART_MARKERS[1] + "_MIDDLE_" + "z".repeat(3000));
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { round: 21 } }));

  assert.equal(r.status, "found");
  assert.ok(!("truncated" in r), `整组约 1.1k tok 在预算内 ⇒ 不得出现 truncated，实得 ${JSON.stringify(r.truncated)}`);
  // 装配后的形状：2 条逻辑消息（不是 4 个物理项），第二/三片已接进首片那条。
  assert.equal(r.messageCount, 2, `必须是 2 条逻辑消息（4 行账本 ⇒ 2 条），实得 ${r.messageCount}`);
  assertPartGroupsAtomic(r.messages, "装得下的组");
  assert.equal(JSON.stringify(r.messages[1]), JSON.stringify({
    role: "user",
    content: PART_MARKERS.map((t) => ({ type: "tool_result", tool_use_id: "tu_p", content: t === "MIDPART_MARK" ? `${t}_MIDDLE_${"z".repeat(3000)}` : t })),
  }), "合并体的片段顺序必须按 seq（首片→中间→末片），与折叠侧一致");
});

test("#896-part-2 partOf 原子性（关键回归）：组中间那片超大 ⇒ 整组不进，返回里连第一片都不留", async () => {
  // 中间那片 6000 字 ⇒ 整组 ≈2.1k tok > 1500 ⇒ 整条逻辑消息装不下 ⇒ 整条不装。
  const rows = partRoundRows(22, PART_MARKERS[1] + "_MIDDLE_" + "z".repeat(6000));
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { round: 22 } }));

  assert.equal(r.truncated, true);
  assertPartGroupsAtomic(r.messages, "装不下的组");
  const joined = JSON.stringify(r.messages);
  assert.ok(!joined.includes("HEADPART_MARK"),
    "关键：旧实现在此返回 seq 首片那一小片（tool_use 配一条残缺 tool_result）⇒ 必须整组不进");
  assert.ok(joined.includes("TOOLUSE_MARK"), "前一条逻辑消息（tool_use）必须照常整条在");
  assert.deepEqual(r.messages.map((m) => m.role), ["assistant"], "只能是 tool_use 那一条，不多不少");
  // 报账按**逻辑消息**：账本 4 行 / 2 条逻辑消息 ⇒ 省略 1 条（不是 3 行）。
  assert.equal(r.messagesOmitted, 1, `messagesOmitted 必须是省略的**逻辑消息**条数（=1），实得 ${r.messagesOmitted}`);
  assert.notEqual(r.messagesOmitted, rows.length - r.messages.length,
    "报账不得再按物理行数（物理省略是 3 行）——口径已与 messageCount 一致");
});

test("#896-part-3 边界：整轮只有一条装不下的分片组 ⇒ 返回 0 条（合法的「要么 0 条」），但仍报账", async () => {
  const rows = partRoundRows(23, PART_MARKERS[1] + "_MIDDLE_" + "z".repeat(6000), { withToolUse: false });
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { round: 23 } }));

  assert.equal(r.status, "found");
  assert.equal(r.truncated, true);
  assertPartGroupsAtomic(r.messages, "只剩超大组的轮");
  assert.equal(r.messages.length, 0, "整条装不下 ⇒ 0 条（绝不给半组），实得 " + JSON.stringify(r.messages).slice(0, 80));
  assert.equal(r.messagesOmitted, 1, "省略数按逻辑消息 = 1（账本 3 行只有 1 条逻辑消息）");
  assert.ok(typeof r.hint === "string" && r.hint.includes("逻辑消息"), `收窄指引须说明口径，实得 ${r.hint}`);
});

test("#896-part-4 连续前缀＋不跳着装：超大组之后的那条小消息也不许越过它被装进来", async () => {
  const rows = partRoundRows(24, PART_MARKERS[1] + "_MIDDLE_" + "z".repeat(6000), { trailing: "AFTER_GROUP_MARK" });
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { round: 24 } }));

  assert.equal(r.truncated, true);
  assertPartGroupsAtomic(r.messages, "超大组");
  const joined = JSON.stringify(r.messages);
  assert.ok(joined.includes("TOOLUSE_MARK"), "第一条必须整条在");
  assert.ok(!joined.includes("AFTER_GROUP_MARK"), "装不下组 ⇒ 它后面的小消息也不许出现（返回是连续前缀）");
  // copilot 复审 PR #1028 终验 nit：用 `deepEqual` 明确断言「返回是组装结果的**完整前缀**」，
  // 而不是靠「含某 marker + 不含另一 marker」这种间接判据（后者对「顺序被换过」不敏感）。
  // 期望值不手抄：用折叠侧同一个组装函数（`assembleLogicalMessages`）从同一份行算出完整列表，
  // 再断言「返回 == 该列表的前 N 条」。
  assert.deepEqual(
    r.messages,
    assembleLogicalMessages(rows).slice(0, r.messages.length),
    `返回必须是组装结果的前 ${r.messages.length} 条，逐字相等`,
  );
  // 账本 5 行 / 3 条逻辑消息（tool_use、3 片的 tool_result、尾条）⇒ 省略 2 条逻辑消息（不是 4 行）。
  assert.equal(r.messagesOmitted, 2, `省略的逻辑消息条数必须 =2，实得 ${r.messagesOmitted}`);
});

// ─── 判据⑥（阻塞②补格）：预算内的消息必须整条取回（钉住 #898-3 的 ≈1355 tok 现场）───────

test("#896-inbudget-whole 单条 ≈1355 tok 的真实尺寸消息 ⇒ 完整取回、truncated 完全不出现", async () => {
  const one = { role: "assistant", content: "WHOLE1355_" + "x".repeat(4078) };
  const measured = estimateTokens(JSON.stringify([one]));
  assert.equal(measured, 1355, `夹具必须是那个真实尺寸（≈1355 tok），实得 ${measured}`);

  const r = JSON.parse(await tool([{ round: 31, messages: [one] }]).executeTool({ name: "recall_read", input: { round: 31 } }));
  assert.equal(r.status, "found");
  assert.deepEqual(r.messages, [one], "预算内的消息必须**整条**取回（逐字相等，不切不缩）");
  assert.equal(r.messageCount, 1);
  assert.ok(!("truncated" in r), "没超顶 ⇒ truncated 键不得出现");
  assert.ok(!("messagesOmitted" in r) && !("totalBytes" in r), "没超顶也不得出现报账字段");
});

// ─── #896-part-5（copilot 复审 PR #1028 终验）：空 messages 行不许把工具弄崩 ──────────
//
// 现场：一条 `messages: []` 的消息行**登记了 `partOf` 键**，后续同 `partOf` 的分片命中它时
// 对着 `undefined` 合并 ⇒ 工具内抛 `Cannot read properties of undefined`。
// 工具里抛异常等于整轮 run 死，而「账本里有一行是空的」不该有这个代价。
// 折叠侧早就有这条（`isFoldableMessageRow` 要求 `messages.length > 0`），逐字模式漏了。
test("#896-part-5 空 messages 行参与 partOf 组装不许抛异常（折叠侧已排除，逐字模式同步）", async () => {
  const rows = [
    { kind: "message", round: 1, seq: 0, dedupKey: "d0", partOf: "d0", messages: [] },
    {
      kind: "message",
      round: 1,
      seq: 1,
      dedupKey: "d1",
      partOf: "d0",
      messages: [{ role: "user", content: [{ type: "text", text: "EMPTY_ROW_PEER_FRAGMENT" }] }],
    },
  ];
  const { executeTool } = createBuiltinRecallTools({ readLedgerRows: () => rows });
  const out = await executeTool({ name: "recall_read", input: { round: 1 } });
  const parsed = JSON.parse(out);
  assert.equal(parsed.status, "found", `不许抛异常，实得 status=${parsed.status}`);
  assert.ok(
    JSON.stringify(parsed.messages).includes("EMPTY_ROW_PEER_FRAGMENT"),
    "非空的那条分片必须照常返回",
  );
});
