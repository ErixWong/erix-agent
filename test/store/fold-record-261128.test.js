// issue 261128-09（切片 1）：`src/store/fold-record.js` 的形状互转判据（离线、零真实 LLM）。
//
// 判据的**数据来源**是 `buildFoldedFacts()` 真跑出来的对象，不是手搓的字面量——手搓一份「我以为的
// 形状」只会钉住我自己的想象（`truncated` 和 `bytesBefore` 是不是同现、`toolCalls` 从哪来，
// 都由实现说了算）。这里用 `src/store/folds.js#FOLD_RECORD_COLUMNS` 当**键名全集**
// 的参照，把「真实对象到底覆盖了多少键」也钉住：真实输入覆盖得越少，判据 2 的「恰好」就越弱。
import test from "node:test";
import assert from "node:assert/strict";

import { buildFoldedFacts } from "../../src/compact/fold-summary-journal.js";
import { FOLD_RECORD_COLUMNS } from "../../src/store/folds.js";
import { fromFoldRecords, toFoldRecord } from "../../src/store/fold-record.js";

/** `fold-statistical.js` 的清单节标题（`toolCalls` 的唯一触发条件：正文里有这一节 + `- ` 条目行）。 */
const INVENTORY_HEADING = "工具调用清单（机械摘要，不代表执行成功）：";

/** 超长正文：触发 `truncated` / `bytesBefore`（默认预算 `FOLDED_FACTS_MAX_BYTES = 4096`）。 */
const LONG_TEXT = [
  "阶段：切片一（九列适配）",
  INVENTORY_HEADING,
  "- readFile path=src/store/folds.js",
  "- exec node --test",
  "补脚".repeat(3000),
].join("\n");

/**
 * `buildFoldedFacts` 的**最大**真实输入：每个可选键的触发条件都满足。
 * 注意 `summary` 与 `summaryDropped` **结构性互斥**（`summaryDropped` 的定义就是
 * 「给了 summary 但共用预算装不下」⇒ `summary === ""`），所以单次调用拿不到全部 20 个键名；
 * 20 是**键名并集**（也是 `FOLD_RECORD_COLUMNS` 的参照），下面用两个真实变体把它验出来。
 *
 * @param {Record<string, unknown>} [override]
 */
function realFacts(override = {}) {
  return buildFoldedFacts({
    text: LONG_TEXT,
    title: "模型给的短标题",
    origin: "semantic",
    summary: "## 行动\n改了 fold-record.js\n## 遗留\n接线\n## 关键词\n九列",
    incrementText: "本折自己那一份增量正文",
    // 与判据 6 的  自洽：上一折折到第 2 轮 ⇒ 本折从第 3 轮起。
    roundRange: { from: 3, to: 5 },
    rounds: 4,
    fingerprint: "fp-261128",
    foldId: "fold-261128",
    seq: 3,
    degradeReason: "budget_fallback_mechanical",
    source: "llm",
    strategy: "fold-llm",
    descriptionTruncated: true,
    ...override,
  });
}

test("261128-09 判据1: 输入是 buildFoldedFacts 真跑出的对象（单次 19 键，两个真实变体的并集 > FOLD_RECORD_COLUMNS 的 12 项）", () => {
  const semantic = /** @type {Record<string, unknown>} */ (realFacts());
  // summary 太大 ⇒ summaryCandidate 非空但装不下 ⇒ `summaryDropped` 出现、`summary` 缺席。
  const dropped = /** @type {Record<string, unknown>} */ (
    realFacts({ summary: "挤".repeat(4000) })
  );
  // 语义折但不给模型 title ⇒ **没有 `title` 键**（issue #1174：首行派生已整个删除；`titleFallback` 也删了）。
  const fallback = /** @type {Record<string, unknown>} */ (realFacts({ title: undefined }));

  assert.ok(semantic && dropped && fallback, "两个变体都必须真的产出对象");
  assert.equal("titleFallback" in semantic, false, "titleFallback 键已退役（不再有首行兜底标记）");
  assert.equal(dropped.summaryDropped, true);
  assert.equal("summary" in dropped, false, "summaryDropped 与 summary 结构性互斥");
  assert.equal("title" in fallback, false, "语义折没拿到模型 title ⇒ 没有 title 键（不许首行派生）");
  assert.equal("titleFallback" in fallback, false, "titleFallback 键已退役");

  assert.equal(Object.keys(semantic).length, 19, "单次调用的最大键数（互斥掉一个）");
  const union = new Set([...Object.keys(semantic), ...Object.keys(dropped), ...Object.keys(fallback)]);
  // FOLD_RECORD_COLUMNS 现在是九列持久化形状（12 项），不再是 buildFoldedFacts 的键并集。
  // buildFoldedFacts 是引擎边界的旧形状；新列集合是存储形状。
  assert.equal(FOLD_RECORD_COLUMNS.size, 12, "九列 + 幂等键 + 区间两列 = 12 项");
  // buildFoldedFacts 产出的键并集（旧形状）应多于新列集合
  assert.ok(union.size > FOLD_RECORD_COLUMNS.size, "旧形状键并集应多于九列存储形状");
  // 验证 toFoldRecord 产出是 FOLD_RECORD_COLUMNS 的子集
  const recCheck = toFoldRecord(semantic, { seq: 1, cutRound: 2, runId: "r" });
  for (const key of Object.keys(recCheck)) {
    assert.ok(FOLD_RECORD_COLUMNS.has(key), `toFoldRecord 产出键 ${key} 不在 FOLD_RECORD_COLUMNS`);
  }
});

test("261128-09 判据2: toFoldRecord 的结果键集合恰好是九列里拿得到的那些（多一个少一个都红）", () => {
  const facts = /** @type {Record<string, unknown>} */ (realFacts());
  const record = toFoldRecord(facts, {
    runId: "run-1",
    cutRound: 5,
    cutMsgSeq: 9,
    tokensBefore: 12000,
    tokensAfter: 4100,
    createdAt: "2026-11-28T00:00:00.000Z",
  });
  assert.deepEqual(
    Object.keys(record).sort(),
    ["createdAt", "cutMsgSeq", "cutRound", "description", "foldId", "runId", "seq", "title", "tokensAfter", "tokensBefore"],
  );
  assert.equal(record.foldId, "fold-261128");
  assert.equal(record.seq, 3);
  assert.equal(record.cutRound, 5);
  assert.equal(record.cutMsgSeq, 9);
  assert.equal(record.title, "模型给的短标题");
  // PR #1288 评审 P1-1：description 取**本折替代物本体** `text`，不是模型的短描述 `summary`。
  // 带 `## ` 小节的模型折里这两份是不同的东西（`fold-llm.js` 只在**无**小节时才把 body 退成描述），
  // 存短描述就是丢正文 ⇒ 续跑回填与 recall 归档再也拿回原 body。反向证在下面那条：短描述必须在
  // 列里找不到。
  assert.equal(record.description, facts.text,
    "description 必须是 foldedFacts.text（停写前轮记录上那一份，逐字）");
  assert.notEqual(record.description, "## 行动\n改了 fold-record.js\n## 遗留\n接线\n## 关键词\n九列",
    "反向证：模型短描述（summary）不得顶替正文");
  assert.equal(record.tokensBefore, 12000);
  assert.equal(record.tokensAfter, 4100);
  assert.equal(record.createdAt, "2026-11-28T00:00:00.000Z");
});

test("261128-09 判据2b: fingerprint 单独在场也能当 fold_id（ADR：fingerprint 并入 fold_id，同一身份）", () => {
  const facts = /** @type {Record<string, unknown>} */ (realFacts({ foldId: undefined }));
  assert.equal("foldId" in facts, false);
  assert.equal(toFoldRecord(facts).foldId, "fp-261128");
});

test("261128-09 判据3: 模型没给 title ⇒ 既有对象没有 title 键，九列也不带 title", () => {
  const facts = /** @type {Record<string, unknown>} */ (realFacts({ title: undefined }));
  assert.equal("title" in facts, false, "前提：真实对象确实没有 title 键（不再首行派生）");
  const record = toFoldRecord(facts, { cutRound: 5, cutMsgSeq: 9 });
  assert.equal("title" in record, false, "没给就是 NULL（不带 title 列），不是空串");
  assert.notEqual(record.title, "");
});

test("261128-09 判据3b: 非语义折（mechanical / host）没给 title ⇒ 同样没有 title 键 / 列", () => {
  for (const origin of ["mechanical", "host"]) {
    const facts = /** @type {Record<string, unknown>} */ (realFacts({ origin, title: undefined }));
    assert.equal(facts.origin, origin, "前提：真实对象带上了该 origin");
    assert.equal("title" in facts, false, `${origin} 折不派生 title（首行派生已删）`);
    assert.equal("title" in toFoldRecord(facts), false, `${origin} 折也没带 title 列`);
  }
  // 反向：模型真的给了 title ⇒ 九列就带（issue #1174 起 `toFoldRecord` 不再看 origin）。
  for (const origin of ["mechanical", "host"]) {
    const facts = /** @type {Record<string, unknown>} */ (realFacts({ origin }));
    assert.equal(toFoldRecord(facts).title, "模型给的短标题", `${origin} 折的模型 title 要落账`);
  }
});

test("261128-09 判据4: 既无 foldId 又无 fingerprint ⇒ TypeError（幂等键不许缺）", () => {
  const facts = /** @type {Record<string, unknown>} */ (realFacts({ foldId: undefined, fingerprint: undefined }));
  assert.equal("foldId" in facts, false);
  assert.equal("fingerprint" in facts, false);
  assert.throws(() => toFoldRecord(facts), TypeError);
  // 空串同样不算身份（`buildFoldedFacts` 自己就不写空串键）。
  assert.throws(() => toFoldRecord({ text: "正文", foldId: "", fingerprint: "  " }), TypeError);
});

test("261128-09 判据5: 既无 summary 又无 text ⇒ TypeError（description 是 not null 列）", () => {
  assert.throws(() => toFoldRecord({ foldId: "fold-1", source: "llm" }), TypeError);
  assert.throws(() => toFoldRecord({ foldId: "fold-1", summary: "", text: "   " }), TypeError);
  // issue #1284 改口径：`text` **是**合法来源（模型折的 `foldedFacts.text` 就是替代物本体，
  // 写侧 `buildFoldedFacts` 已把它夹断到 `FOLDED_FACTS_MAX_BYTES` 内 ⇒ 不存在「按折存 N 份累计」）。
  // copilot 复审 #991 当初否的是「未夹断的整份累计正文」，那在今天已由写侧尺子管住。
  const onlyText = /** @type {Record<string, unknown>} */ ({
    .../** @type {Record<string, unknown>} */ (buildFoldedFacts({ text: "累计正文", origin: "semantic" })),
    // 补一个幂等键：本判据要钉的是 description，不是 fold_id（后者是判据 4 的事）。
    foldId: "fold-only-text",
  });
  assert.equal("summary" in onlyText, false);
  assert.equal("increment" in onlyText, false, "前提：这份对象确实没有本折正文");
  assert.equal(typeof onlyText.text, "string", "前提：它确实带 text");
  assert.equal(toFoldRecord(onlyText).description, onlyText.text,
    "issue #1284：`text` 就是本折替代物 ⇒ 落 description（改前会 TypeError）");
  // issue #1284 的优先序是 `summary` → `text` → `increment.text`：`text` 在 `increment` **之前**
  // （模型折只有 `text` 是替代物本体，`increment` 是机械旁注）。
  const withIncrement = /** @type {Record<string, unknown>} */ ({ ...onlyText, increment: { text: "本折增量正文" } });
  assert.equal(toFoldRecord(withIncrement).description, onlyText.text,
    "text 在场时优先于 increment.text");
  // 而机械折那一腿（既无 summary 又无 text）仍然退到 `increment.text`。
  const { text: _omitText, ...withoutText } = onlyText;
  const incrementOnly = /** @type {Record<string, unknown>} */ ({ ...withoutText, increment: { text: "本折增量正文" } });
  assert.equal(toFoldRecord(incrementOnly).description, "本折增量正文",
    "没有 summary 也没有 text ⇒ 退到 increment.text（机械折那一腿）");
});

test("261128-09 判据6: 往返 —— fromFoldRecords([toFoldRecord(f, …)], {previousCutRound:2}) 得 from: 3, to: 5", () => {
  const facts = /** @type {Record<string, unknown>} */ (realFacts());
  // 夹具自洽：源事实的 `roundRange` 是 {from:3,to:5}（`previousCutRound:2` ⇒ 本折从第 3 轮起）。
  // 261128-13：`from` 优先取列值 `fromRound`；列缺席才退回「上一折切点 + 1」。
  const back = fromFoldRecords(
    [toFoldRecord(facts, { cutRound: 5, cutMsgSeq: 9, fromRound: 3, rounds: 3 })],
    { previousCutRound: 2, source: "llm", strategy: "fold-llm" },
  );
  assert.equal(back.from, 3);
  assert.equal(back.to, 5);
  assert.equal(back.rounds, 3);
  assert.equal(back.foldId, "fold-261128");
  assert.equal(back.seq, 3);
  // copilot 复审 #991 ③：来源/策略**由调用方给**，不许写死（显式 `fold-statistical` 也走这条路）。
  assert.equal(back.source, "llm");
  assert.equal(back.strategy, "fold-llm");
  // PR #1288 评审 P1-1：往返回来的 `text` 是**本折替代物本体**（`description` 列那份），不再是短描述。
  assert.equal(back.text, /** @type {Record<string, unknown>} */ (facts).text,
    "fromFoldRecords 的 text 必须逐字等于列里存的那一份正文");
});

test("261128-09 判据6b: fromFoldRecords 的键集合恰好 = 契约面里能从九列导出的那些（truncated / degradeReason 缺席）", () => {
  const facts = /** @type {Record<string, unknown>} */ (realFacts());
  const back = fromFoldRecords(
    [toFoldRecord(facts, { cutRound: 5, cutMsgSeq: 9 })],
    { previousCutRound: 2, source: "llm", strategy: "fold-llm" },
  );
  assert.deepEqual(
    Object.keys(back).sort(),
    ["bytes", "foldId", "from", "rounds", "seq", "source", "strategy", "text", "title", "to"],
  );
  assert.equal(back.bytes, Buffer.byteLength(/** @type {string} */ (back.text), "utf8"));
  // ① 来源/策略不给 ⇒ 缺席，不猜（写死就是给统计折贴 LLM 标签）。
  const noSource = fromFoldRecords([toFoldRecord(facts)], {});
  assert.equal("source" in noSource, false);
  assert.equal("strategy" in noSource, false);
  // ② 累计正文是**拼接**，不是取最后一折：两折 ⇒ 两段按序连起来。
  const two = fromFoldRecords([
    toFoldRecord(facts, { cutRound: 3 }),
    toFoldRecord(/** @type {Record<string, unknown>} */ (realFacts({ summary: "第二折正文", text: "第二折正文" })), { cutRound: 5 }),
  ], { previousCutRound: 2 });
  assert.equal(two.text, `${facts.text}\n\n第二折正文`, "累计 text 必须按 seq 拼接各折 description");
  assert.equal(two.to, 5);
  assert.equal(two.from, 3, "from = 上一折切点 + 1");
  // 上一折切点拿不到 ⇒ from / rounds 缺席，不猜 0。
  const noPrev = fromFoldRecords([toFoldRecord(facts)], {});
  assert.equal("from" in noPrev, false);
  assert.equal("rounds" in noPrev, false);
  assert.equal("to" in noPrev, false, "本折切点也只能由调用方给");
});

test("261128-09 判据7: 14 个退役键一个都不在 toFoldRecord 的结果里（表驱动）", () => {
  const retired = [
    "bytes", "truncated", "bytesBefore", "degradeReason", "origin", "source", "strategy",
    "toolCalls", "increment", "from", "to", "rounds", "summaryDropped",
    "descriptionTruncated",
  ];
  assert.equal(retired.length, 14);
  // 需要**两份**真实对象：`summaryDropped` 要「给了 summary 但装不下」——与「给了 summary 且装得下」
  // 结构性互斥，单份凑不齐 14 个。
  const variants = {
    "语义折且模型给了标题": /** @type {Record<string, unknown>} */ (realFacts()),
    "语义折但 description 装不下": /** @type {Record<string, unknown>} */ (
      realFacts({ summary: "挤".repeat(4000) })
    ),
  };
  for (const [name, facts] of Object.entries(variants)) {
    // 前提：两个退役键在**变体并集**里确实在场——否则「结果里没有」只是因为输入里没有，判据是空的。
    const record = toFoldRecord(facts, { cutRound: 5, cutMsgSeq: 9, tokensBefore: 1, tokensAfter: 2 });
    for (const key of retired) {
      assert.equal(key in record, false, `${name}：${key} 已退役为列，不许漏进九列结果`);
    }
  }
  const covered = new Set();
  for (const facts of Object.values(variants)) {
    for (const key of retired) if (key in facts) covered.add(key);
  }
  assert.deepEqual(
    [...covered].sort(),
    [...retired].sort(),
    "两个真实变体的并集必须覆盖全部 14 个退役键（含 truncated / bytesBefore / toolCalls…）",
  );
});

test("261128-09 判据8: 拿不到的列一律缺席 —— 不用 0 / -1 / \"\" 顶替，也不拿 bytes 冒充 token", () => {
  const minimal = /** @type {Record<string, unknown>} */ (
    buildFoldedFacts({ text: "只有一行正文", summary: "本折正文", origin: "semantic" })
  );
  assert.ok(minimal);
  assert.equal("title" in minimal, false, "模型没给 title ⇒ 没有 title 键（issue #1174）");
  assert.equal("bytes" in minimal, true, "前提：输入里确实有 bytes 这把序列化尺子");
  // 真实最小对象不带 foldId / fingerprint（引擎的 foldId 由调用方给），这里补一个 fingerprint 才过幂等键闸门。
  const withFp = /** @type {Record<string, unknown>} */ ({ ...minimal, fingerprint: "fp-min" });
  const rec = /** @type {Record<string, unknown>} */ (toFoldRecord(withFp));
  assert.deepEqual(Object.keys(rec).sort(), ["description", "foldId"]);
  assert.equal(rec.foldId, "fp-min");
  for (const key of ["cutRound", "cutMsgSeq", "tokensBefore", "tokensAfter", "seq", "runId", "createdAt", "title"]) {
    assert.equal(key in rec, false, `${key} 必须缺席，不能是 0 / -1 / ""`);
  }
  assert.equal(rec.tokensBefore, undefined, "不许拿 bytes 冒充 tokens_before");
});
