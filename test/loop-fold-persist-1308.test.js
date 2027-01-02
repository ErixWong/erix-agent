// @ts-check
// issue #1308：轮内压缩的结果从不落盘。
//
// 现象（`src/loop/orchestrator.js`）：轮顶那一折（`const compaction = await compactBeforeRound(round)`）
// 的结果在轮末被写进轮记录并走 `store.appendFold`（九列折叠行），但**轮内**两处压缩——
//   ① 上下文超窗自恢复：`compactBeforeRound(round, { trigger: CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER })`
//   ② `max_tokens` 续写前的压缩：续写循环里的 `compactBeforeRound(round)`
// ——过去只把 `requestStateBlock` 换进内存，账本里查不到这两次折叠 ⇒ 续跑与审计看不见它们
// （续跑重建折叠账本时少两折，provenance 也对不上）。
//
// 修法（最小）：三处折叠结果攒进同一份 `foldOutcomes`，轮末**逐折**走轮顶那**同一个**写点
// （九列行格式、幂等键、以及「通道没接住 ⇒ 退回轮记录 `foldedFacts`」的退路全部复用），
// 一次折叠只写一行；九列行的 tokens 两列取**当次压缩自己**那一行统计（登记时当场取，不在轮末 `at(-1)`）。
//
// 四格：
//   T1 超窗自恢复那一折必须进折叠通道（修复前 `loadFolds` 为空 ⇒ 红）。
//   T2 `max_tokens` 续写那一折同样必须进通道：折叠行与真正折过的压缩逐行对得上（修复前少一行 ⇒ 红）。
//   T3 轮顶折叠仍**只写一行**（防重复写；这格修复前后都绿，钉的是「别改出第二次写」）。
//   T4 通道没接住（宿主 store 缺 `appendFold`/`loadFolds`）时，轮内那一折同样退回轮记录 `foldedFacts`。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { groupIntoRounds } from "../src/messages/rounds.js";
import { estimateMessageTokens } from "../src/tokens.js";
import { KitError } from "../src/providers/errors.js";
import { foldRecordsFromRoundRecords, mergeFoldRecords } from "../src/store/folds.js";
import { CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER } from "../src/loop/orchestrator.js";

/** 自报正文的记号：折叠行的 `description` / 轮记录的 `foldedFacts` 里都必须读得到它。 */
const FOLD_MARK = "自报正文1308";

const TOOLS = [{ name: "work", description: "干活", inputSchema: { type: "object" } }];

/**
 * 播一轮完整历史（user→assistant[tool_use]→tool_result），让轮内压缩有轮可折。
 *
 * @param {number} chars 正文规模：小（200）⇒ 轮顶不肯折，只有被强制的那一折发生；大（3000）⇒ 过预算。
 */
function seededRoundMessages(chars) {
  return [
    { role: "user", content: [{ type: "text", text: `开工 ${"x".repeat(chars)}` }] },
    { role: "assistant", content: [{ type: "tool_use", id: "seed-1", name: "work", input: { i: 1 } }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "seed-1", content: `结果 ${"y".repeat(chars)}` }],
    },
  ];
}

function cwError() {
  return new KitError("context_window_exceeded", "maximum context length is 8191 tokens", {
    retryable: false,
    status: 400,
  });
}

/** 尾部是不是「纯文本、还没收尾的续写回合」。 */
function tailIsPlainTextAssistant(messages) {
  const tail = messages.at(-1);
  const blocks = Array.isArray(tail?.content) ? tail.content : [];
  return tail?.role === "assistant" && !blocks.some((block) => block?.type === "tool_use");
}

/**
 * 宿主自带的折叠策略：折走最老一轮并**自报本折正文**（#1289：不自报即 fail-closed）。
 *
 * @param {{shouldFold: (messages: any[]) => boolean}} hooks
 */
function createStrategy(hooks) {
  const shouldFold = hooks.shouldFold;
  const tally = { compact: 0, compactedRounds: 0 };
  return {
    name: "mark-strategy-1308",
    tally,
    async shouldCompact(messages) {
      return shouldFold(Array.isArray(messages) ? messages : []);
    },
    async compact(messages, options = {}) {
      tally.compact += 1;
      const tokensBefore = estimateMessageTokens(messages);
      const offset = Number.isSafeInteger(options.roundOffset) ? options.roundOffset : 0;
      const { head, rounds } = groupIntoRounds(messages);
      if (rounds.length === 0) {
        return {
          messages, compacted: false, foldedRounds: 0, foldedPayload: [],
          tokensBefore, tokensAfter: tokensBefore,
        };
      }
      const folded = rounds.slice(0, 1);
      const retained = rounds.slice(1);
      const compactedMessages = [...head, ...retained.flatMap((round) => round.messages)];
      tally.compactedRounds += folded.length;
      return {
        messages: compactedMessages,
        compacted: true,
        foldedRounds: folded.length,
        foldedPayload: folded.flatMap((round) => round.messages).map((message) => ({ ...message })),
        foldedRoundRange: { from: offset + 1, to: offset + folded.length },
        tokensBefore,
        tokensAfter: estimateMessageTokens(compactedMessages),
        foldSummary: {
          source: "strategy",
          strategy: "mark-strategy-1308",
          text: `已折叠第 ${offset + 1} 轮（${FOLD_MARK}）`,
        },
      };
    },
  };
}

/**
 * @param {{strategy: any, provider: any, store: any, runId: string, chars: number, budgetTokens: number}} input
 */
function optionsFor(input) {
  const { strategy, provider, store, runId, chars, budgetTokens } = input;
  return {
    provider,
    store,
    runId,
    tools: TOOLS,
    executeTool: async () => "done",
    completion: false,
    maxRounds: 6,
    wrapup: false,
    stallDetection: false,
    config: {
      run: { maxRounds: 6, completion: false, reflection: false, stallDetection: false },
      input: { messages: seededRoundMessages(chars) },
      metadata: { modelMetadata: { contextWindowTokens: 4096, maxOutputTokens: 512 } },
      folding: { context: { budgetTokens, keepRounds: 1 } },
    },
    capabilities: {
      ports: { strategy },
      hooks: { onObserverError: () => {} },
    },
  };
}

/** 真正折过的那几次压缩（`compactionStats` 里 `compacted === true` 的行，按发生序）。 */
function foldedStats(result) {
  return (result.compactionStats ?? []).filter((stat) => stat?.compacted === true);
}

/** 折叠行的 tokens 两列（与统计行对拍用）。 */
function foldTokenPairs(folds) {
  return folds.map((fold) => [Number(fold.tokensBefore), Number(fold.tokensAfter)]);
}

function statTokenPairs(stats) {
  return stats.map((stat) => [stat.tokensBefore, stat.tokensAfter]);
}

test("#1308 T1 超窗自恢复那一折必须进折叠通道（修复前 loadFolds 为空）", async () => {
  const runId = "1308-cw";
  const store = createMemoryTranscriptStore();
  // 策略在预算轮不肯折 ⇒ 本 run 唯一的那一折就是超窗自恢复强制的那一发。
  const strategy = createStrategy({ shouldFold: () => false });
  const provider = createFakeProvider([
    { throw: cwError() },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect(optionsFor({ strategy, provider, store, runId, chars: 200, budgetTokens: 1_200 }));

  const stats = foldedStats(result);
  assert.equal(strategy.tally.compact, 1, "策略应恰好被折一次（自恢复那一发）");
  assert.equal(stats.length, 1, `compactionStats 里应恰好一次真折叠：${JSON.stringify(stats)}`);
  assert.equal(stats[0].trigger, CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER);

  const folds = await store.loadFolds(runId);
  assert.equal(folds.length, 1, `超窗那一折必须落一条折叠行，实测 ${folds.length}`);
  assert.match(String(folds[0].description ?? ""), new RegExp(FOLD_MARK));
  assert.equal(folds[0].cutRound, 1, "九列行的切点必须是被折那一轮");
  assert.deepEqual(foldTokenPairs(folds), statTokenPairs(stats), "九列行的 tokens 两列必须来自这一折自己");
});

test("#1308 T2 max_tokens 续写那一折同样必须进通道（折叠行与折叠次数逐行对得上）", async () => {
  const runId = "1308-continuation";
  const store = createMemoryTranscriptStore();
  // 只在「尾部是纯文本续写回合」时肯折：续写循环里那一发正是这个形状。
  const strategy = createStrategy({ shouldFold: (messages) => tailIsPlainTextAssistant(messages) });
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "半截正文" }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "续写后的收尾" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect(optionsFor({ strategy, provider, store, runId, chars: 3_000, budgetTokens: 900 }));

  assert.equal(provider.requests.length, 2, "首发 max_tokens ⇒ 续写一发");
  const stats = foldedStats(result);
  assert.ok(stats.length >= 2, `前提：本 run 至少要有轮顶一折 + 续写一折，实测 ${JSON.stringify(stats)}`);
  assert.equal(strategy.tally.compact, stats.length);

  const folds = await store.loadFolds(runId);
  assert.deepEqual(foldTokenPairs(folds), statTokenPairs(stats),
    `每次折叠都必须有一行、且只有一行（顺序与 tokens 两列逐行对得上）：folds=${JSON.stringify(foldTokenPairs(folds))} stats=${JSON.stringify(statTokenPairs(stats))}`);
  for (const fold of folds) {
    assert.match(String(fold.description ?? ""), new RegExp(FOLD_MARK));
  }
});

test("#1308 T3 轮顶折叠仍只写一行（同一次折叠不得写两遍）", async () => {
  const runId = "1308-round-top";
  const store = createMemoryTranscriptStore();
  const strategy = createStrategy({ shouldFold: () => true });
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "tu_1", name: "work", input: { i: 1 } }], stopReason: "tool_use" },
    { content: [{ type: "tool_use", id: "tu_2", name: "work", input: { i: 2 } }], stopReason: "tool_use" },
    { content: [{ type: "tool_use", id: "tu_3", name: "work", input: { i: 3 } }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect(optionsFor({ strategy, provider, store, runId, chars: 3_000, budgetTokens: 900 }));

  const stats = foldedStats(result);
  assert.ok(stats.length >= 1, "前提：轮顶必须真的折过");
  const folds = await store.loadFolds(runId);
  assert.deepEqual(foldTokenPairs(folds), statTokenPairs(stats),
    `折叠行数必须等于真正折过的次数（一折一行、不重复）：folds=${folds.length} stats=${stats.length}`);
  const descriptions = folds.map((fold) => String(fold.description ?? ""));
  assert.equal(new Set(descriptions).size, folds.length, "不得出现重复折叠行");
});

test("#1308 T4 通道没接住 ⇒ 轮内那一折同样退回轮记录 foldedFacts", async () => {
  const runId = "1308-no-channel";
  const inner = createMemoryTranscriptStore();
  // 宿主 store 没有折叠通道（ADR-022 §4 的可选端口）：写/读两端都藏起来。
  const store = new Proxy(inner, {
    get(target, property) {
      if (property === "appendFold" || property === "loadFolds") return undefined;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, property) {
      if (property === "appendFold" || property === "loadFolds") return false;
      return Reflect.has(target, property);
    },
  });
  const strategy = createStrategy({ shouldFold: () => false });
  const provider = createFakeProvider([
    { throw: cwError() },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect(optionsFor({ strategy, provider, store, runId, chars: 200, budgetTokens: 1_200 }));

  assert.equal(foldedStats(result).length, 1, "前提：超窗那一折确实发生了");
  const records = await inner.load(runId);
  const withFacts = records.filter((record) => record?.foldedFacts !== undefined);
  assert.equal(withFacts.length, 1, `通道没接住 ⇒ 事实必须留在轮记录里，实测 ${withFacts.length}`);
  assert.equal(withFacts[0].folded, true);
  assert.match(JSON.stringify(withFacts[0].foldedFacts), new RegExp(FOLD_MARK));
});

// ---------------------------------------------------------------------------
// issue #1308 返工（验收打回）：**一轮里折两次**时，轮记录上的折叠元数据语义被弄反了。
//
// `src/loop/orchestrator.js` 那个逐折写点把 `foldedRoundRange` / `foldedPayloadMeta` /
// `navigationRecord` 都写成「后一折覆盖」，而 `attachFoldedFactsFallback()` 里的
// `if (target[FOLDED_FACTS_RECORD_FIELD] === undefined)` 只留**第一折**的 facts ⇒ 同一轮里两折
// 的元数据被写成两种相反的语义，且与读侧契约不符。契约在
// `src/store/folds.js#mergeSameRoundFacts` 的头注释里写死（#326-C 钉的那一格）：
//   同一轮上落到多条折 ⇒ 那份 `foldedFacts` 是**最后被赋值的那一条**，但区间取**并**，
//   `rounds` 是各折自己那一条的 `rounds` 之和。
// 读侧 `projectFoldFactsOntoRoundRecords` 的 `contain` 那遍就是照「写侧把两次的区间并成一条」
// 对号的 ⇒ 区间取并不是新发明，而是把写侧补回读侧已经依赖的那个形状。
//
//   T5 通道没接住（两折都退回轮记录）⇒ 轮记录那格必须**就是**契约合成的那一份；
//   T6 通道接住（两折各一行）⇒ 两折都读得回，且读侧投影与写侧同口径。

/** 再播一轮历史 ⇒ 轮顶那一折与超窗自恢复那一折各自都还有整轮可折。 */
function twoSeededRounds(chars) {
  return [...seededRoundMessages(chars), ...seededRoundMessages(chars)];
}

/** 在 `optionsFor` 的基础上把播种换成两轮（其余逐字不变）。 */
function optionsForTwoRounds(input) {
  const options = optionsFor(input);
  return {
    ...options,
    config: { ...options.config, input: { messages: twoSeededRounds(input.chars) } },
  };
}

/** @param {any} result */
function terminationReasonOf(result) {
  return result?.termination?.reason ?? result?.reason ?? result?.terminationReason;
}

/**
 * 同一轮里发生**两次**折叠：轮顶策略折（`shouldFold: () => true`）+ 超窗自恢复折
 * （首发请求被上游拒掉）。两折的区间依次是 `1–1` 与 `2–2` ⇒ 契约要求轮记录写 `1–2`。
 *
 * @param {any} store @param {string} runId
 */
async function runTwoFoldsInOneRound(store, runId) {
  const strategy = createStrategy({ shouldFold: () => true });
  const provider = createFakeProvider([
    { throw: cwError() },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect(optionsForTwoRounds({
    strategy, provider, store, runId, chars: 200, budgetTokens: 1_200,
  }));
  const stats = foldedStats(result);
  // 现场自检：本例真的在一轮里折了两次（否则下面钉的是「单折」，测不到这个回归）。
  assert.equal(stats.length, 2,
    `前提：同一轮里必须折两次，实测：${JSON.stringify(stats.map((stat) => stat?.trigger))}`);
  assert.equal(stats[0].trigger, undefined, "第一折是轮顶那一折");
  assert.equal(stats[1].trigger, CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER, "第二折是超窗自恢复那一折");
  assert.equal(terminationReasonOf(result), "end_turn", "终局逐字不变（本例不得因折叠改终局）");
  return { result, strategy };
}

test("#1308 返工 T5 一轮内折两次 ⇒ 轮记录那格按读侧契约合并（区间取并 + 后者赢 + rounds 求和）", async () => {
  const runId = "1308-two-folds-round-record";
  const inner = createMemoryTranscriptStore();
  // 宿主 store 没有折叠通道（erix-station 现状）：写/读两端都藏起来 ⇒ 两折都退回轮记录那一份。
  const store = new Proxy(inner, {
    get(target, property) {
      if (property === "appendFold" || property === "loadFolds") return undefined;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, property) {
      if (property === "appendFold" || property === "loadFolds") return false;
      return Reflect.has(target, property);
    },
  });

  await runTwoFoldsInOneRound(store, runId);

  const records = await inner.load(runId);
  const roundRecord = records.find((record) => record?.folded === true);
  assert.ok(roundRecord, "必须有一条折过的轮记录");

  // ① 区间取并：`1–1` ∪ `2–2` = `1–2`。修前是「后一折覆盖」⇒ 只剩 `2–2` ⇒ 本行红。
  assert.deepEqual(
    roundRecord.foldedRoundRange,
    { from: 1, to: 2 },
    "轮记录的区间必须是各折区间的并（from 取小、to 取大）",
  );

  // ② facts 按 `mergeSameRoundFacts` 的口径合成：区间取并 + `rounds` 求和 + **后者赢**。
  //    修前是「只留第一折」⇒ `to` 是 1、正文是「已折叠第 1 轮」⇒ 这三行都红。
  const facts = roundRecord.foldedFacts;
  assert.ok(facts, "通道没接住 ⇒ 折叠事实必须退回轮记录");
  assert.equal(facts.from, 1, "合成体的 from 取各折最小");
  assert.equal(facts.to, 2, "合成体的 to 取各折最大（修前只留第一折 ⇒ 1）");
  assert.equal(facts.rounds, 2, "rounds 是各折自己那一条之和（1+1），不是并区间的跨度");
  assert.match(String(facts.text), new RegExp(`已折叠第 2 轮（${FOLD_MARK}）`, "u"),
    "那份 facts 是**最后被赋值的那一条**（后者赢）");
  assert.equal(facts.seq, 2, "合成体带着最后一折的身份（seq）");

  // ③ 夹断留痕：计数逐折累加（本例第二折的正文全被去重跳过 ⇒ `messages` 是 `3 + 0`），
  //    关键是后一折的 0 不许把前一折的留痕抹掉。
  const meta = roundRecord.foldedPayloadMeta;
  assert.ok(meta, "归档留痕仍在");
  assert.ok(Number.isSafeInteger(meta.messages) && meta.messages >= 3,
    `留痕条数是各折累加，实测：${JSON.stringify(meta)}`);

  // ④ 读侧读得回这两折：合并读里那一份退路带的就是并区间与两折的轮数之和。
  const merged = mergeFoldRecords({
    channelRows: [],
    roundFacts: foldRecordsFromRoundRecords(records),
  });
  assert.equal(merged.length, 1, "通道缺席 ⇒ 只有轮记录那一份（两折已合成一条）");
  assert.equal(merged[0].from, 1);
  assert.equal(merged[0].to, 2);
  assert.equal(merged[0].rounds, 2);
});

test("#1308 返工 T6 一轮内折两次且通道接住 ⇒ 两折都读得回，投影与写侧同口径", async () => {
  const runId = "1308-two-folds-channel";
  const inner = createMemoryTranscriptStore();

  await runTwoFoldsInOneRound(inner, runId);

  // ① 通道里**两折各一行**（并区间只进轮记录那格，折行不许被合成一行）。
  const rows = await inner.loadFolds(runId);
  assert.equal(rows.length, 2,
    `两折必须各写一行，实测：${JSON.stringify(rows.map((row) => row.cutRound))}`);
  assert.deepEqual(
    rows.map((row) => [Number(row.seq), Number(row.fromRound), Number(row.cutRound), Number(row.rounds)]),
    [[1, 1, 1, 1], [2, 2, 2, 1]],
    "两折各自的身份/切点/轮数逐折保留",
  );
  assert.ok(rows.every((row) => String(row.description).includes(FOLD_MARK)));

  // ② 通道收下 ⇒ 轮记录**仍不双写** `foldedFacts`（#1284 停写不变），但区间是并。
  const raw = await inner.loadRawRows(runId);
  const written = raw.find((record) => record?.folded === true);
  assert.ok(written, "必须有一条折过的轮记录");
  assert.equal(written.foldedFacts, undefined, "通道接住了这两折 ⇒ 轮记录不双写事实");
  assert.deepEqual(written.foldedRoundRange, { from: 1, to: 2 }, "区间取并（与无通道那格同一口径）");

  // ③ 读侧投影：两折都落到这一行上，合成后的 facts 与写侧退路算出同一个东西。
  const projected = await inner.load(runId);
  const carrier = projected.find((record) => record?.folded === true);
  assert.ok(carrier?.foldedFacts, "投影必须把这两折都送回载体行");
  assert.equal(carrier.foldedFacts.from, 1);
  assert.equal(carrier.foldedFacts.to, 2);
  assert.equal(carrier.foldedFacts.rounds, 2);
  assert.match(String(carrier.foldedFacts.text), new RegExp(`已折叠第 2 轮（${FOLD_MARK}）`, "u"));

  // ④ 合并读仍是「通道 ∪ 轮记录」：两折都在，且没多出同身份的重复行。
  const merged = mergeFoldRecords({
    channelRows: rows,
    roundFacts: foldRecordsFromRoundRecords(raw),
  });
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((fold) => [Number(fold.seq), Number(fold.from), Number(fold.to), Number(fold.rounds)]),
    [[1, 1, 1, 1], [2, 2, 2, 1]],
  );
});

// ── issue #1308 返工（第二轮验收）：导航记录的**合并顺序**必须与读侧一致 ──────────────────────
// 读侧 `mergedFoldSummaryContent`（`src/compact/fold-statistical.js:1008`）传进
// `mergeFoldNavigationRecords` 的是 `[...merged].reverse()`，而 `merged` 是「最新在最前」
// ⇒ 读侧的入参是**最旧在前**（折叠顺序）。写侧收集 `roundNavigationRecords` 本来就是折叠顺序，
// 却多做了 `.reverse()` ⇒ 变成最新在前。`boundedNavigationRecord` 按入参顺序保留前 10 项、
// 超长从**尾部**剔 ⇒ 顺序反了会在截断时留下**不同的产物**（不是等价变形）。
test("#1308 返工 T7 多折导航记录按折叠顺序合（与读侧同序，不是最新在前）", async () => {
  const runId = "1308-navigation-order";
  const inner = createMemoryTranscriptStore();
  const store = new Proxy(inner, {
    get(target, property) {
      if (property === "appendFold" || property === "loadFolds") return undefined;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, property) {
      if (property === "appendFold" || property === "loadFolds") return false;
      return Reflect.has(target, property);
    },
  });

  // 每一折自带一条导航记录，artifact 的 id 就写本折的起轮号（1 或 2）⇒ 顺序一眼可辨。
  const base = createStrategy({ shouldFold: () => true });
  const strategy = {
    ...base,
    async compact(messages, options = {}) {
      const result = await base.compact(messages, options);
      const offset = Number.isSafeInteger(options.roundOffset) ? options.roundOffset : 0;
      const from = offset + 1;
      return {
        ...result,
        navigationRecord: {
          roundFrom: from,
          roundTo: result.foldedRoundRange?.to ?? from,
          artifacts: [{
            id: `art-${from}`,
            display: `产物 ${from}`,
            locator: `archive:${from}`,
            digest: `digest-${from}`,
            status: "archived",
          }],
        },
      };
    },
  };
  const provider = createFakeProvider([
    { throw: cwError() },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect(optionsForTwoRounds({
    strategy, provider, store, runId, chars: 200, budgetTokens: 1_200,
  }));
  const stats = foldedStats(result);
  assert.equal(stats.length, 2, `前提：同一轮里必须折两次，实测 ${stats.length}`);

  const records = await inner.load(runId);
  const roundRecord = records.find((record) => record?.folded === true);
  const navigation = roundRecord?.navigationRecord;
  assert.ok(navigation, "两折都带导航记录 ⇒ 轮记录上必须有一份合并结果");
  assert.deepEqual(
    navigation.artifacts.map((artifact) => artifact.id),
    ["art-1", "art-2"],
    "合并顺序必须是**折叠顺序（最旧在前）**，与读侧 `[...merged].reverse()` 同序；"
      + "修前写侧多做了 `.reverse()` ⇒ 这里是 [art-2, art-1]",
  );
  assert.equal(navigation.roundFrom, 1, "合并区间取各折的并");
  assert.equal(navigation.roundTo, 2);
});
