// @ts-check
// issue #1081：终局失败的**引擎自有事实**（errorCode / rootErrorCode / details）补写进
// <runId>.state.json 的 deterministic.termination，让宿主事后归因不必扫日志文案。
//
// 全部零真实 LLM：provider 用假脚本，折叠用注入的策略对象（或真 createFoldLlmStrategy +
// 假 summarizer），store 用内存 store。不触 ~/.erix / ~/.pi。
//
// 十一格（逐格钉字面值；①–⑧ 走真 runToolLoop，⑨ 走真 runToolLoop 钉归属，⑩⑪ 直钉纯函数口径）：
//   1. 摘要器超时失败 ⇒ 盘上 {reason:"failed", errorCode:"summarizer_failed",
//      rootErrorCode:"summarizer_timeout", details.kind:"timeout", details.budgetMs:30000}。
//   2. fold_chunk_oversized ⇒ errorCode 与 details.{round,seq,tokens,bytes,transactionSize} 在盘上。
//   3. 宿主策略抛带不可克隆 details 的错 ⇒ 写盘不抛、details 键缺席、reason 仍 failed（不是 persistence_failed）。
//   4. 白名单外的键（details.foo）不落盘。
//   5. aborted 与成功终局：盘上 termination 与今天逐字相同（只有 reason）。
//   6. resume：上一轮 enrichment 不串档（最终盘上只有 reason）。
//   7. 早写仍只带 {reason}，最后一次才有三键。
//   8. 补写自己失败（store 抛）⇒ 只吞错：run 仍 failed，盘上留早写的 {reason}。
//   9. 宿主自造的 details 即使键名撞白名单也不落盘（投影要求引擎的归属标记）。
//  10. 纯函数：非 failed 一律 undefined（aborted 即便带 errorCode）。
//  11. 纯函数：rootErrorCode 只在非空字符串时出现（不填 unknown / null）。
import test from "node:test";
import assert from "node:assert/strict";

import { runToolLoop } from "../src/loop/orchestrator.js";
import { createFoldLlmStrategy } from "../src/compact/fold-llm.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

/** @param {string} text */
const textMsg = (text) => ({ role: "user", content: [{ type: "text", text }] });

// 6 条消息（3 轮）：真 createFoldLlmStrategy.compact(..., {keepRounds:1}) 会真调摘要器，
// 于是假 summarizer 的抛错能确定性地冒上来（与 summarizer-budget-facts-1074 同口径）。
const conversation = () => [
  { role: "user", content: "initial request" },
  { role: "assistant", content: [{ type: "text", text: "phase one" }] },
  { role: "user", content: [{ type: "text", text: "continue" }] },
  { role: "assistant", content: [{ type: "text", text: "phase two" }] },
  { role: "user", content: [{ type: "text", text: "continue again" }] },
  { role: "assistant", content: [{ type: "text", text: "phase three" }] },
];

/**
 * 包一层 store.saveRunState，记录每次快照的 deterministic.termination（安全克隆：
 * 盘上 termination 永远只含标量；早写只有 {reason}）。
 * @param {ReturnType<typeof createMemoryTranscriptStore>} store
 * @returns {Array<object>} 每次落盘的 termination 快照副本（按落盘顺序）
 */
function recordSaves(store) {
  /** @type {object[]} */
  const saves = [];
  const realSave = store.saveRunState.bind(store);
  store.saveRunState = async (runId, snapshot) => {
    saves.push(structuredClone(snapshot?.deterministic?.termination ?? null));
    return realSave(runId, snapshot);
  };
  return saves;
}

/**
 * 跑一次以「策略在折叠处抛错」收场的 run，交出（抛出的错误 + 落盘快照序列）。
 * @param {string} runId @param {{shouldCompact:Function, compact:Function}} strategy
 * @param {object[]} [providerScript] @param {{signal?:AbortSignal}} [extra]
 */
async function runFailingStrategy(runId, strategy, providerScript, extra = {}) {
  const store = createMemoryTranscriptStore();
  const saves = recordSaves(store);
  const provider = createFakeProvider(
    providerScript ?? [
      { content: [{ type: "tool_use", id: "t1", name: "work", input: { path: "a.js" } }], stopReason: "tool_use" },
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ],
  );
  let thrown;
  try {
    await runToolLoop({
      provider,
      // 注入策略：shouldCompact 返回 true ⇒ strategyRequestsCompaction ⇒ compact 被调，
      // compact 抛错经 compactBeforeRound 冒到主循环 catch → fail()。
      capabilities: { ports: { strategy } },
      config: {
        input: { initialUserMessage: "start" },
        run: { runId, completion: false },
        folding: { context: { budgetTokens: 100_000, keepRounds: 5 } },
      },
      store,
      executeTool: async () => "worked",
      ...extra,
    });
  } catch (error) {
    thrown = error;
  }
  return { thrown, saves, store };
}

test("①摘要器超时失败：errorCode/rootErrorCode/details.kind/details.budgetMs 全落盘", async () => {
  const realStrategy = createFoldLlmStrategy({
    summarizerBudgetMs: 30_000,
    summarizer: async () => {
      throw Object.assign(new Error("fold summarizer timed out after 7000ms"), {
        code: "summarizer_timeout",
      });
    },
  });
  const { thrown, saves } = await runFailingStrategy(
    "i1081-summarizer",
    { shouldCompact: () => true, compact: () => realStrategy.compact(conversation(), { keepRounds: 1 }) },
  );
  assert.ok(thrown, "摘要器失败必须让 run 抛出");
  assert.equal(thrown.code, "summarizer_failed");

  const last = saves[saves.length - 1];
  assert.equal(last.reason, "failed");
  assert.equal(last.errorCode, "summarizer_failed");
  assert.equal(last.rootErrorCode, "summarizer_timeout");
  assert.equal(last.details.kind, "timeout");
  assert.equal(last.details.budgetMs, 30_000);
});

test("②fold_chunk_oversized：errorCode 与 round/seq/tokens/bytes/transactionSize 落盘", async () => {
  const { thrown, saves } = await runFailingStrategy("i1081-oversized", {
    shouldCompact: () => true,
    compact: () => {
      const error = new Error("滚动折叠：单条消息或事务超过块上界");
      Object.assign(error, {
        code: "fold_chunk_oversized",
        // 引擎自己在 rolling-fold 里打的就是这个标记（落盘投影只认它）。
        detailsOwnedByEngine: true,
        details: {
          round: 3, seq: 7, tokens: 9999, bytes: 12345, transactionSize: 2,
          oversized: 1, maxChunkBytes: 4096, maxChunkTokens: 1024,
        },
      });
      throw error;
    },
  });
  assert.ok(thrown);
  assert.equal(thrown.code, "fold_chunk_oversized");

  const last = saves[saves.length - 1];
  assert.equal(last.reason, "failed");
  assert.equal(last.errorCode, "fold_chunk_oversized");
  assert.equal(last.details.round, 3);
  assert.equal(last.details.seq, 7);
  assert.equal(last.details.tokens, 9999);
  assert.equal(last.details.bytes, 12345);
  assert.equal(last.details.transactionSize, 2);
});

test("③宿主策略抛带不可克隆 details：写盘不抛、details 键缺席、reason 仍 failed", async () => {
  // 宿主的 error 上带引擎不认的形状：不可克隆（Map + 函数），且都不是白名单键。
  const { thrown, saves } = await runFailingStrategy("i1081-unclonable", {
    shouldCompact: () => true,
    compact: () => {
      const error = new Error("host strategy blew up");
      Object.assign(error, {
        code: "host_strategy_failed",
        details: { bad: new Map([["k", "v"]]), fn: () => {} },
      });
      throw error;
    },
  });
  assert.ok(thrown);
  // 终局语义没被写盘失败改写：仍是 failed，不是 persistence_failed。
  assert.notEqual(thrown.code, "persistence_failed");

  const last = saves[saves.length - 1];
  assert.equal(last.reason, "failed", "reason 必须是 failed（不可克隆 details 不许把终局改成 persistence_failed）");
  assert.equal(last.errorCode, "host_strategy_failed");
  // 白名单外 + 不可克隆 ⇒ details 整块缺席（不写 null / 不写空对象顶替）。
  assert.equal("details" in last, false);
});

test("④白名单外的键不落盘：details.foo 被过滤，details.kind 保留", async () => {
  const { saves } = await runFailingStrategy("i1081-whitelist", {
    shouldCompact: () => true,
    compact: () => {
      const error = new Error("fold summarizer timed out after 7000ms");
      // 引擎自己产出的键（kind）留，白名单外多出来的键（foo）走。
      Object.assign(error, {
        code: "summarizer_failed",
        detailsOwnedByEngine: true,
        details: { kind: "timeout", foo: 1 },
      });
      throw error;
    },
  });
  const last = saves[saves.length - 1];
  assert.equal(last.reason, "failed");
  assert.equal(last.errorCode, "summarizer_failed");
  assert.equal(last.details.kind, "timeout");
  assert.equal("foo" in last.details, false, "白名单外的宿主键不许落盘");
});

test("⑤aborted 与成功终局：盘上 termination 只有 reason（与今天逐字相同）", async () => {
  // 成功：跑到 end_turn，终局 termination 只有 reason 键。
  const successStore = createMemoryTranscriptStore();
  const successSaves = recordSaves(successStore);
  await runToolLoop({
    provider: createFakeProvider([{ content: [{ type: "text", text: "done" }], stopReason: "end_turn" }]),
    config: { input: { initialUserMessage: "start" }, run: { runId: "i1081-success", completion: false } },
    store: successStore,
    executeTool: async () => "worked",
  });
  const successLast = successSaves[successSaves.length - 1];
  assert.deepEqual(Object.keys(successLast), ["reason"]);
  assert.equal("errorCode" in successLast, false);
  assert.equal("details" in successLast, false);

  // aborted：round 1 完成后在折叠处 abort + 抛 ⇒ 终局 aborted；盘上从没被 enrichment 过。
  const controller = new AbortController();
  const { thrown, saves } = await runFailingStrategy(
    "i1081-abort",
    {
      shouldCompact: () => true,
      compact: () => {
        controller.abort();
        throw new Error("aborted during fold");
      },
    },
    [
      { content: [{ type: "tool_use", id: "t1", name: "work", input: { path: "a.js" } }], stopReason: "tool_use" },
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ],
    { signal: controller.signal },
  );
  assert.ok(thrown, "aborted run 必须抛错");
  for (const snap of saves) {
    assert.deepEqual(Object.keys(snap), ["reason"], "aborted 路径盘上任何一次快照都只有 reason");
    assert.equal("errorCode" in snap, false);
    assert.equal("details" in snap, false);
  }
});

test("⑥resume：上一轮失败留下的 enrichment 不串档，最终盘上只有 reason", async () => {
  const runId = "i1081-resume";
  const store = createMemoryTranscriptStore();
  const saves = recordSaves(store);

  // 第一趟：round 1 完成（留一条可恢复记录），round 2 折叠抛 summarizer_failed ⇒ 盘上带 enrichment。
  let compactCalls = 0;
  await assert.rejects(
    () => runToolLoop({
      provider: createFakeProvider([
        { content: [{ type: "tool_use", id: "t1", name: "work", input: { path: "a.js" } }], stopReason: "tool_use" },
        { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
        { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      ]),
      capabilities: {
        ports: {
          strategy: {
            shouldCompact: () => { compactCalls += 1; return compactCalls >= 2; },
            compact: () => {
              const error = new Error("boom");
              Object.assign(error, {
                code: "summarizer_failed",
                detailsOwnedByEngine: true,
                details: { kind: "timeout" },
              });
              throw error;
            },
          },
        },
      },
      config: {
        input: { initialUserMessage: "start" },
        run: { runId, completion: false },
        folding: { context: { budgetTokens: 100_000, keepRounds: 5 } },
      },
      store,
      executeTool: async () => "worked",
    }),
  );
  // 前提：第一趟确实落了 enrichment（否则下面「最终只有 reason」是空断言）。
  const failLast = saves[saves.length - 1];
  assert.equal(failLast.errorCode, "summarizer_failed");
  assert.equal(failLast.details.kind, "timeout");

  // 第二趟：resume 同 runId 跑成功，无抛错策略 ⇒ createDeterministicRunState 每轮重建 termination。
  await runToolLoop({
    provider: createFakeProvider([{ content: [{ type: "text", text: "recovered" }], stopReason: "end_turn" }]),
    config: { input: { initialUserMessage: "start" }, run: { runId, resume: true, completion: false } },
    store,
    executeTool: async () => "worked",
  });
  const finalLast = saves[saves.length - 1];
  assert.deepEqual(Object.keys(finalLast), ["reason"]);
  assert.equal("errorCode" in finalLast, false);
  assert.equal("details" in finalLast, false);
  // 且从 store 读回的最终态同样没有上一轮的根因码。
  const persisted = await store.loadRunState(runId);
  assert.equal("errorCode" in (persisted.deterministic.termination ?? {}), false);
  assert.equal("details" in (persisted.deterministic.termination ?? {}), false);
});

test("⑦早写只带 {reason}，最后一次补写才有三个键", async () => {
  const { thrown, saves } = await runFailingStrategy("i1081-two-writes", {
    shouldCompact: () => true,
    compact: () => {
      const error = new Error("fold summarizer timed out after 7000ms");
      Object.assign(error, {
        code: "summarizer_failed",
        errorCode: "summarizer_timeout",
        detailsOwnedByEngine: true,
        details: { kind: "timeout", budgetMs: 30_000 },
      });
      throw error;
    },
  });
  assert.ok(thrown);
  assert.ok(saves.length >= 2, "至少早写 + 补写两次落盘");
  // 第一次（fail() 的早写，errorCode 尚未算出）只有 reason。
  assert.deepEqual(Object.keys(saves[0]), ["reason"], `第一次快照必须只有 reason，实际 ${JSON.stringify(Object.keys(saves[0]))}`);
  // 最后一次（补写）三个键齐全。
  const last = saves[saves.length - 1];
  assert.equal(last.reason, "failed");
  assert.equal(last.errorCode, "summarizer_failed");
  assert.equal(last.rootErrorCode, "summarizer_timeout");
  assert.equal(last.details.kind, "timeout");
  assert.equal(last.details.budgetMs, 30_000);
});

// ⑧ 补写自己失败时的纪律：`fail()` 的第二次写盘必须**只吞错**。
// 若照抄早写那条 `finalError = persistenceError`，一次 `failed` 会变成 `persistence_failed`
// ——终局语义被改，而既有七格一格都抓不到（白名单已经保证 details 不可能让写盘失败，
// 所以这里必须让 **store 自己抛**，而不是靠脏 details）。
test("⑧补写失败只吞错：run 仍是 failed（不是 persistence_failed），盘上留下早写的 {reason}", async () => {
  const store = createMemoryTranscriptStore();
  const saves = recordSaves(store);
  // 只让**补写**那一发抛错：判据是「这一份快照的 termination 上已经有 errorCode」
  // ——早写与每轮落盘都没有它。按调用次数判会误伤第 1 轮的那次落盘（每轮都落一次）。
  const realSave = store.saveRunState.bind(store);
  let enrichmentAttempts = 0;
  store.saveRunState = async (runId, snapshot) => {
    if (snapshot?.deterministic?.termination?.errorCode !== undefined) {
      enrichmentAttempts += 1;
      throw new Error("disk full (injected)");
    }
    return realSave(runId, snapshot);
  };
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "t1", name: "work", input: { path: "a.js" } }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  let thrown;
  try {
    await runToolLoop({
      provider,
      capabilities: { ports: { strategy: {
        shouldCompact: () => true,
        compact: () => {
          const error = new Error("fold summarizer timed out after 7000ms");
          Object.assign(error, {
            code: "summarizer_failed",
            errorCode: "summarizer_timeout",
            detailsOwnedByEngine: true,
            details: { kind: "timeout", budgetMs: 30_000 },
          });
          throw error;
        },
      } } },
      config: {
        input: { initialUserMessage: "start" },
        run: { runId: "i1081-write-fails", completion: false },
        folding: { context: { budgetTokens: 100_000, keepRounds: 5 } },
      },
      store,
      executeTool: async () => "worked",
    });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, "摘要器失败必须让 run 抛出");
  assert.equal(thrown.code, "summarizer_failed", "补写失败不许把包装码改成 persistence_failed");
  assert.equal(thrown.termination?.reason, "failed", `终局 reason 必须仍是 failed，实际 ${thrown.termination?.reason}`);
  assert.equal(thrown.termination?.errorCode, "summarizer_failed");
  assert.equal(enrichmentAttempts, 1, "补写必须真的试过一次（注入只打这一发）");
  // 盘上只留下早写那一份（补写失败 = best-effort 丢失），且早写按纪律只有 reason。
  const last = saves[saves.length - 1];
  assert.deepEqual(Object.keys(last), ["reason"], `盘上应只有早写的 reason，实际 ${JSON.stringify(last)}`);
});

// ⑨ 归属：宿主自造的 details 即使**键名撞白名单**也不落盘。
// 白名单挡键名、挡不住「宿主自己写了个同名键」⇒ 投影还要求引擎打的归属标记。
// 没有这一格，「宿主 details 不转发」这句契约就没有运行时证据（验收轮的内存 store 探针就是靠它红的）。
test("⑨宿主自造 details 撞白名单键名也不落盘（归属标记缺失 ⇒ 整块不写）", async () => {
  const { saves } = await runFailingStrategy("i1081-provenance", {
    shouldCompact: () => true,
    compact: () => {
      const error = new Error("host strategy blew up");
      Object.assign(error, {
        code: "host_strategy_failed",
        // 键名全在白名单里、值也全是标量——但**不是引擎造的**（没有 detailsOwnedByEngine）。
        details: { kind: "host-authored", budgetMs: 7, round: 9 },
      });
      throw error;
    },
  });
  const last = saves[saves.length - 1];
  assert.equal(last.reason, "failed");
  assert.equal(last.errorCode, "host_strategy_failed");
  assert.equal("details" in last, false,
    `宿主自造的 details 不许落盘（实际 ${JSON.stringify(last.details)}）`);
});

// ⑩ 纯函数口径：`reason !== "failed"` 的守卫（验收轮 M3 变异曾全绿 ⇒ 这里直接钉函数本身）。
test("⑩failureFactsForRunState：非 failed 一律 undefined（aborted 即便带 errorCode 也不写）", async () => {
  const { failureFactsForRunState } = await import("../src/loop/termination.js");
  const engineError = { code: "x", errorCode: "root_x", detailsOwnedByEngine: true, details: { kind: "timeout" } };
  assert.equal(failureFactsForRunState({ reason: "aborted", errorCode: "x" }, engineError), undefined,
    "aborted 不许产生落盘事实");
  assert.equal(failureFactsForRunState({ reason: "end_turn" }, engineError), undefined);
  assert.equal(failureFactsForRunState({ reason: "failed" }, engineError), undefined,
    "没有 errorCode 就没有落盘事实（包装码缺失时整块不写）");
  assert.deepEqual(failureFactsForRunState({ reason: "failed", errorCode: "x" }, engineError), {
    errorCode: "x", rootErrorCode: "root_x", details: { kind: "timeout" },
  });
});

// ⑪ 纯函数口径：`rootErrorCode` 只在 `error.errorCode` 是非空字符串时出现（验收轮 M4 变异曾全绿）。
test("⑪failureFactsForRunState：rootErrorCode 缺席就不写键（不填 unknown / null）", async () => {
  const { failureFactsForRunState } = await import("../src/loop/termination.js");
  const noRoot = { code: "x", detailsOwnedByEngine: true, details: { kind: "timeout" } };
  const facts = failureFactsForRunState({ reason: "failed", errorCode: "x" }, noRoot);
  assert.deepEqual(facts, { errorCode: "x", details: { kind: "timeout" } });
  assert.equal("rootErrorCode" in facts, false, "根因没带码时不许出现该键");
  // 空串 / null / 非字符串同样不写键
  for (const bad of ["", null, undefined, 42]) {
    const f = failureFactsForRunState({ reason: "failed", errorCode: "x" }, { ...noRoot, errorCode: bad });
    assert.equal("rootErrorCode" in f, false, `errorCode=${JSON.stringify(bad)} 时不许写 rootErrorCode`);
  }
  // "unknown" 是合法值，照写
  assert.equal(
    failureFactsForRunState({ reason: "failed", errorCode: "x" }, { ...noRoot, errorCode: "unknown" }).rootErrorCode,
    "unknown",
  );
});
