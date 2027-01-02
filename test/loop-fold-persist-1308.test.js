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
