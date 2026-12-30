// @ts-check
//
// issue #1284（阶段 3-d）：**现场拼**的判据用例。三件事各钉一边：
//   ① 对拍：现场拼出的文本与**停写前** `foldedFacts.text` **逐字一致**（机械折 / 模型折各一条）；
//   ② 旧账本只读兼容：行里自带 `text` ⇒ 原样返回、不重算；轮记录自带 `foldedFacts` ⇒ 投影不覆盖；
//   ③ 重抽兜底：`description` 空白时从**被折轮次**重抽机械替代物（区间行 + 工具清单 + 取回提示）。
// 全部离线：内存 store + fake summarizer，零真实 LLM。

import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { buildFoldedFacts, FOLDED_FACTS_MAX_BYTES } from "../../src/compact/fold-summary-journal.js";
import { summarizeFoldedPayload } from "../../src/compact/fold-statistical.js";
import { createFoldLlmStrategy } from "../../src/compact/fold-llm.js";
import { toFoldRecord } from "../../src/store/fold-record.js";
import {
  composeFoldFacts,
  composeFoldFactsText,
  foldColumnText,
} from "../../src/compact/fold-text-compose.js";
import { projectFoldFactsOntoRoundRecords } from "../../src/store/folds.js";

const RECOVERY_HINT = "需要原文用 recall_read";

/** 被折的那三轮的载荷（一条带 tool_use 的 assistant + 它的 tool_result）。 */
function foldedPayload() {
  return [
    { role: "user", content: [{ type: "text", text: "任务：读文件" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "我先读文件" },
        { type: "tool_use", id: "t1", name: "readFile", input: { path: "a.js" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] },
  ];
}

/** 机械折：走写侧同一条链（summarizeFoldedPayload → buildFoldedFacts → toFoldRecord）。 */
function mechanicalFold() {
  const text = summarizeFoldedPayload(foldedPayload(), {
    from: 1, to: 3, count: 3, recoveryHint: RECOVERY_HINT,
  });
  const facts = buildFoldedFacts({
    text,
    incrementText: text,
    source: "strategy",
    strategy: "fold-statistical",
    origin: "mechanical",
    roundRange: { from: 1, to: 3 },
    rounds: 3,
    foldId: "sha256:mech1284",
  });
  const row = toFoldRecord(facts, { cutRound: 3, fromRound: 1, rounds: 3, seq: 1, runId: "r-1284" });
  return { facts, row };
}

/** 模型折：跑一次 `fold-llm`（fake summarizer 只给标题/描述，无 `## ` 小节 = issue #1195 的形状）。 */
async function llmFold() {
  const strategy = createFoldLlmStrategy({
    summarizer: async () => "标题：读文件\n描述：读了 a.js，确认它是纯函数。\n",
    keepRounds: 1,
    recoveryHint: RECOVERY_HINT,
  });
  const result = await strategy.compact([
    ...foldedPayload(),
    { role: "user", content: "再改一下" },
    { role: "assistant", content: "好" },
  ], { budgetTokens: 10, roundOffset: 0 });
  const foldSummary = result.foldSummary;
  const facts = buildFoldedFacts({
    text: foldSummary?.text,
    incrementText: foldSummary?.increment,
    source: foldSummary?.source,
    strategy: foldSummary?.strategy ?? "fold-llm",
    origin: "semantic",
    roundRange: result.foldedRoundRange,
    summary: foldSummary?.summary,
    foldId: "sha256:llm1284",
  });
  const row = toFoldRecord(facts, {
    cutRound: result.foldedRoundRange?.to ?? 2,
    fromRound: result.foldedRoundRange?.from ?? 1,
    rounds: result.foldedRounds,
    seq: 1,
    runId: "r-1284",
  });
  return { facts, row, foldSummary };
}

// ── ① 对拍：读列内正文 == 停写前的 `foldedFacts.text`（逐字）─────────────────────────
//
// 方向变更（用户 2026-12-30 裁决，新单 #1289）：正文**就存 `description` 列**，读侧直接读——原先
// 「folds 表不存 text ⇒ 读侧现场拼 + 哨兵证明来源」那套（设计稿 §10 P6 那版）整块删掉。逐字一致
// 这条判据**照样成立**，只是理由从「重抽与写侧同形」变成「读的就是写进去的那一串字节」。

test("#1284 对拍（机械折）：读出的正文与停写前 foldedFacts.text 逐字一致（正文存列，不重算）", async () => {
  const { facts, row } = mechanicalFold();
  assert.equal(typeof facts?.text, "string", "前提：停写前的形状必须带 text");
  assert.equal(row.description, facts.text, "写侧把这一串字节原样存进 description");
  assert.equal(composeFoldFactsText({ fold: row }), facts.text,
    "读侧必须逐字等于当年落进轮记录的那一份");
  // 通道行**不存 text**（十二列不变）：列里只有 description。
  assert.equal(Object.hasOwn(row, "text"), false, "folds 行不许带 text 列");
});

test("#1284 对拍（模型折）：description 就是模型替代物本体，读出逐字等于停写前 text", async () => {
  const { facts, row, foldSummary } = await llmFold();
  assert.ok(foldSummary?.source === "llm", "前提：这一折必须是摘要器写的（source=llm）");
  assert.equal(typeof facts?.text, "string", "前提：停写前的形状必须带 text");
  assert.equal(row.description, facts.text,
    "description 列存的必须就是模型可见的那一份替代物（改前会退到机械增量）");
  assert.equal(composeFoldFactsText({ fold: row }), facts.text, "读列内正文逐字一致");
});

test("#1284 读列不破尺寸纪律：读出的文本 ≤ FOLDED_FACTS_MAX_BYTES", async () => {
  const { row } = mechanicalFold();
  const text = composeFoldFactsText({ fold: row });
  assert.ok(new TextEncoder().encode(String(text)).length <= FOLDED_FACTS_MAX_BYTES);
});

// ── ② 旧账本只读兼容 ────────────────────────────────────────────────────────────────

test("#1284 旧账本行自带 text ⇒ 原样返回，不重算（只读兼容）", () => {
  const legacy = { text: "【旧】当年落盘的累计替代物\n（含夹断标记）", from: 1, to: 4, rounds: 4 };
  assert.equal(composeFoldFactsText({ fold: legacy }), legacy.text);
  assert.equal(foldColumnText(legacy), undefined, "旧行没有 description/summary/increment");
});

test("#1284 旧账本轮记录带 foldedFacts ⇒ load() 读出照旧、投影不覆盖它", async () => {
  const store = createMemoryTranscriptStore();
  const legacyFacts = { text: "旧账本那份替代物", source: "strategy", from: 1, to: 2, rounds: 2, bytes: 27 };
  await store.appendRound("run-legacy", {
    runId: "run-legacy",
    round: 2,
    roundKey: "run-legacy:2",
    dedupKey: "run-legacy:2",
    folded: true,
    foldedRoundRange: { from: 1, to: 2 },
    foldedFacts: legacyFacts,
    response: { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: {} },
    ts: "2026-12-30T00:00:00.000Z",
  });
  const loaded = await store.load("run-legacy");
  assert.deepEqual(loaded.find((record) => record.round === 2)?.foldedFacts, legacyFacts,
    "旧记录必须逐字读得动（投影不许拿重算值覆盖）");
  assert.deepEqual(await store.loadFolds("run-legacy"), [], "旧账本没有折叠通道行");
});

test("#1284 新账本（轮记录不带 foldedFacts）⇒ load() 由通道投影出来，形状照旧可读", async () => {
  const store = createMemoryTranscriptStore();
  const { facts, row } = mechanicalFold();
  await store.appendRound("r-1284", {
    runId: "r-1284",
    round: 3,
    roundKey: "r-1284:3",
    dedupKey: "r-1284:3",
    folded: true,
    foldedRoundRange: { from: 1, to: 3 },
    response: { content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: {} },
    ts: "2026-12-30T00:00:00.000Z",
  });
  await store.appendFold("r-1284", row);
  const carrier = (await store.load("r-1284")).find((record) => record.round === 3);
  assert.ok(carrier?.foldedFacts, "投影必须把 foldedFacts 补回切点那一轮");
  assert.equal(carrier.foldedFacts.text, facts.text, "投影的 text 逐字等于停写前那一份");
  assert.equal(carrier.foldedFacts.to, 3);
  assert.equal(carrier.foldedFacts.from, 1);
  assert.equal(carrier.foldedFacts.rounds, 3);
  assert.equal(carrier.foldedFacts.foldId, "sha256:mech1284");
  // 原始行（loadRawRows）**不再**带这份键 —— 盘上只存通道一份。
  const raw = (await store.loadRawRows("r-1284")).find((record) => record.round === 3);
  assert.equal(raw?.foldedFacts, undefined, "轮行不该再带 foldedFacts（停写）");
});

test("#1284 投影是纯函数：无通道行 ⇒ 逐字返回原数组（同一引用，零回归）", () => {
  const records = [{ round: 1 }, { round: 2 }];
  assert.equal(projectFoldFactsOntoRoundRecords(records, []), records);
  assert.equal(projectFoldFactsOntoRoundRecords(records, [null, "x"]), records);
});

// ── ③ 列里没有可用文本 ⇒ 不伪造（重抽兜底已随 #1289 的方向变更删掉）────────────────────

test("#1284 列内 description 空白 ⇒ 不伪造正文：不再去被折轮次里补，也不给空串", () => {
  const row = { foldId: "f-blank", description: "   ", fromRound: 1, cutRound: 2, rounds: 2, seq: 1 };
  assert.equal(composeFoldFactsText({ fold: row }), undefined,
    "无事实不写键：修前这里会从被折轮次重抽出一段区间行");
  // 旧调用形状里那些重抽专用入参已经删掉（第五轮 P3）：老宿主若还递过来，运行期一律忽略。
  const legacyInputs = {
    fold: row,
    rounds: [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "readFile", input: {} }] }],
    recoveryHint: RECOVERY_HINT,
  };
  assert.equal(composeFoldFactsText(/** @type {any} */ (legacyInputs)), undefined,
    "多余的 rounds / recoveryHint 不参与读取（签名里已不存在）");
});

test("#1284-P4 写侧不再落哨兵：新写的机械折 `description` 就是正文本身", async () => {
  const { facts, row } = mechanicalFold();
  assert.equal(row.description.startsWith("[erix:fold-text"), false,
    "新行首行不许再带引擎哨兵（正文存列，读侧不需要来源证明）");
  assert.equal(row.description, facts.text, "列里就是那串正文，一个前缀都不加");
  // 旧账本里那些带哨兵的机械行仍然只读兼容：剥掉那一行，其余一字不改。签名口径自己算一份
  // （`sha256("<边界>|<正文>")` 前 10 位十六进制，见 `src/store/fold-record.js`）——引擎写的老行
  // 签名恒等于正文的摘要，所以这条判据在真账本上必然成立；这里显式复算，顺便钉住这个口径。
  const sig = (boundary, body) => createHash("sha256").update(`${boundary}|${body}`, "utf8")
    .digest("hex").slice(0, 10);
  const legacyRow = {
    ...row,
    foldId: "sha256:legacy",
    description: `[erix:fold-text mechanical sig=${sig("", facts.text)}]\n${facts.text}`,
  };
  assert.equal(composeFoldFactsText({ fold: legacyRow }), facts.text,
    "旧机械行读出的 text 必须与改前逐字相同（只剥哨兵行，正文一字不动）");
  // 哨兵行带部分轮边界的那种老行也一样。
  const legacyPartial = {
    ...legacyRow,
    description: `[erix:fold-text mechanical sig=${sig("round=7 whole=2 head=12", facts.text)}`
      + ` round=7 whole=2 head=12]\n${facts.text}`,
  };
  assert.equal(composeFoldFactsText({ fold: legacyPartial }), facts.text,
    "带 round/whole/head 的老行同样只剥首行");
  // 长得像哨兵但签名对不上（模型正文冒名）⇒ 整段原样交回。
  const lookalike = {
    ...legacyRow,
    description: `[erix:fold-text mechanical sig=0000000000]\n${facts.text}`,
  };
  assert.ok(String(composeFoldFactsText({ fold: lookalike })).startsWith("[erix:fold-text"),
    "签名对不上就当普通正文（那一行本来就是正文）");
});

test("#1284 三条来源都拿不到 ⇒ 不猜、不抛，返回 undefined", () => {
  assert.equal(composeFoldFactsText({ fold: { foldId: "f-empty" } }), undefined);
  assert.equal(composeFoldFactsText({}), undefined);
  assert.equal(composeFoldFacts({}), undefined);
});

test("#1284 composeFoldFacts 只补 text/bytes 两格，其余键原样带过去", () => {
  const { facts, row } = mechanicalFold();
  const composed = composeFoldFacts({ fold: row });
  assert.equal(composed.text, facts.text);
  assert.equal(composed.bytes, new TextEncoder().encode(facts.text).length);
  assert.equal(composed.foldId, row.foldId);
  assert.equal(composed.seq, row.seq);
});

test("#1291：composeFoldFacts 清掉口径判无效的 text（浅拷贝带进来的纯空白不算正文）", () => {
  // `fold.text` 纯空白、列内又无正文 ⇒ `composeFoldFactsText` 正确返回 undefined，但 `{...fold}`
  // 把那个 `"   "` 拷了进来 ⇒ 结果带一个「按口径无效却长得像有效」的 text。
  const out = composeFoldFacts({ fold: { foldId: "f-blank", text: "   ", bytes: 3, seq: 1 } });
  assert.ok(!("text" in out), "无效 text 不得留在结果里（老代码这里 text === \"   \" ⇒ 红）");
  assert.ok(!("bytes" in out), "只描述它的 bytes 一并清掉");
  assert.equal(out.foldId, "f-blank", "其余键原样带过去");
  assert.equal(out.seq, 1);
  assert.equal(composeFoldFactsText({ fold: out }), undefined, "反向证：结果按自己的口径读不出 text");
  // 反向证：纯空白 `fold.text` 但列内正文有效 ⇒ 被有效列正文取代，照补 bytes。
  const withColumn = composeFoldFacts({ fold: { foldId: "f-col", text: "   ", description: "列里的真正文" } });
  assert.equal(withColumn.text, "列里的真正文");
  assert.equal(withColumn.bytes, new TextEncoder().encode("列里的真正文").length);
});
