import test from "node:test";
import assert from "node:assert/strict";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFoldStatisticalStrategy } from "../src/compact/fold-statistical.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

function retryableError(message = "temporary failure") {
  const error = new Error(message);
  error.retryable = true;
  return error;
}

test("retries a retryable provider error with the original messages", async () => {
  const provider = createFakeProvider([
    { throw: retryableError() },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const sleeps = [];

  const result = await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    config: { timing: { retry: { attempts: 1 } } },
    capabilities: { ports: { sleepImpl: async (ms) => sleeps.push(ms) } },
  });

  assert.equal(result.finalText, "done");
  assert.equal(provider.requests.length, 2);
  assert.deepEqual(provider.requests[1].messages, provider.requests[0].messages);
  assert.deepEqual(sleeps, [1500]);
  assert.deepEqual(result.compactionStats, []);
});

test("exhausts retry attempts and uses exponential capped backoff", async () => {
  const exhausted = retryableError("still failing");
  const provider = createFakeProvider([{ throw: exhausted, times: 3 }]);
  const sleeps = [];

  await assert.rejects(
    runDirect({
      provider,
      initialUserMessage: "hello",
      executeTool: async () => "unused",
      config: {
        timing: {
          retry: {
            attempts: 2,
          },
        },
      },
      capabilities: { ports: { sleepImpl: async (ms) => sleeps.push(ms) } },
    }),
    (error) => error === exhausted,
  );

  assert.equal(provider.requests.length, 3);
  assert.deepEqual(sleeps, [1500, 3000]);
});

test("does not retry a non-retryable provider error", async () => {
  const failure = new Error("invalid request");
  let slept = false;
  const provider = createFakeProvider([{ throw: failure }]);

  await assert.rejects(
    runDirect({
      provider,
      initialUserMessage: "hello",
      executeTool: async () => "unused",
      config: {
        timing: {
          retry: {
            attempts: 3,
          },
        },
      },
      capabilities: {
        ports: {
          sleepImpl: async () => {
            slept = true;
          },
        },
      },
    }),
    (error) => error === failure,
  );

  assert.equal(provider.requests.length, 1);
  assert.equal(slept, false);
});

test("ends completion when a signal appears in a no-tool response", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "lookup-1", name: "lookup", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "结果已完成: DONE" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "查找结果",
    executeTool: async () => "found",
    completion: { signals: ["DONE"] },
  });

  assert.equal(result.finalText, "结果已完成: DONE");
  assert.equal(result.rounds, 2);
  assert.equal(result.truncated, false);
  assert.equal(provider.requests.length, 2);
});

test("ends immediately when completion has no tool history", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "普通回复" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "你好",
    executeTool: async () => "unused",
    completion: { signals: ["DONE"] },
  });

  assert.equal(result.rounds, 1);
  assert.equal(result.truncated, false);
  assert.equal(provider.requests.length, 1);
});

test("continues after transition text when tools were used", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "work-1", name: "work", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "处理中" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "完成 DONE" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "开始",
    executeTool: async () => "ok",
    completion: { signals: ["DONE"], maxNoToolRounds: 3 },
  });

  assert.equal(result.finalText, "完成 DONE");
  assert.equal(result.rounds, 3);
  assert.deepEqual(provider.requests[2].messages.at(-1), {
    role: "user",
    content: [{ type: "text", text: "（请继续完成任务）" }],
    meta: { source: "judge-control" },
// issue #926：这一条原本还带 `cacheBoundary: true`（#192 的缓存断点落点）——那套 Anthropic
    // 打标机制已随适配器退役，请求视图原样发出。
      });
});

test("forces completion after maxNoToolRounds without a signal", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "work-1", name: "work", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "过渡一" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "过渡二" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "不应调用" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "开始",
    executeTool: async () => "ok",
    completion: { signals: ["DONE"], maxNoToolRounds: 2 },
  });

  assert.equal(result.finalText, "过渡二");
  assert.equal(result.rounds, 3);
  assert.equal(result.truncated, false);
  assert.equal(provider.requests.length, 3);
});

test("completion false preserves the v0.0 end-turn behavior", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "work-1", name: "work", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "过渡文本" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "开始",
    executeTool: async () => "ok",
    completion: false,
  });

  assert.equal(result.finalText, "过渡文本");
  assert.equal(result.rounds, 2);
  assert.equal(provider.requests.length, 2);
});

test("continues max_tokens responses in one assistant message", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "part-1" }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "part-2" }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "write",
    executeTool: async () => "unused",
  });

  assert.equal(result.finalText, "part-1part-2done");
  assert.deepEqual(result.messages[1], {
    role: "assistant",
    content: [{ type: "text", text: "part-1part-2done" }],
  });
  // issue #926：这两条原本各带一个 `cacheBoundary: true`（#192 的滚动尾部断点）——打标机制
  // 已随 Anthropic 适配器退役，请求视图原样发出；正文与轮数的判据一字未动。
  assert.deepEqual(provider.requests[1].messages.at(-1), {
    role: "assistant",
    content: [{ type: "text", text: "part-1" }],
  });
  assert.deepEqual(provider.requests[2].messages.at(-1), {
    role: "assistant",
    content: [{ type: "text", text: "part-1part-2" }],
  });
  assert.equal(result.rounds, 1);
});

test("merges adjacent assistant messages before every provider call", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);

  await runToolLoop({
    provider,
    // #498 S3 (`input` slice A): both keys now live under `config.input` — `messages` is the one
    // registered leaf alias (it expands back to `effectiveOptions.initialMessages`).
    config: {
      input: {
        messages: [
          { role: "user", content: [{ type: "text", text: "hello" }] },
          { role: "assistant", content: [{ type: "text", text: "first" }] },
          { role: "assistant", content: [{ type: "text", text: "second" }] },
        ],
      },
    },
    executeTool: async () => "unused",
  });

  assert.deepEqual(provider.requests[0].messages, [
    { role: "user", content: [{ type: "text", text: "hello" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ],
    },
  ]);
});

test("compacts context before the second round and records its payload and stats", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "work-1", name: "work", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "complete" }], stopReason: "end_turn" },
  ]);
  const shouldCompactCalls = [];
  const records = [];
  const foldedPayload = [{ round: 1, text: "original context" }];
  const replacement = [{
    role: "user",
    content: [{ type: "text", text: "compacted context" }],
  }];
  const strategy = {
    shouldCompact(messages, budgetTokens) {
      shouldCompactCalls.push({ messages, budgetTokens });
      return shouldCompactCalls.length === 2;
    },
    async compact(messages, options) {
      assert.equal(messages.at(-1).role, "user");
      assert.deepEqual(options, { keepRounds: 4, budgetTokens: 99 });
      return {
        messages: replacement,
        compacted: true,
        foldedRounds: 1,
        tokensBefore: 17,
        tokensAfter: 10,
        foldedPayload,
      };
    },
  };

  const result = await runDirect({ capabilities: { ports: { strategy: strategy } },
    provider,
    initialUserMessage: "start",
    executeTool: async () => "worked",
    completion: false,
    config: { input: {}, folding: { context: { budgetTokens: 99, keepRounds: 4 } } },
    store: (() => {
      const store = createMemoryTranscriptStore();
      const appendRound = store.appendRound.bind(store);
      store.appendRound = async (runId, record) => {
        records.push(structuredClone(record));
        return appendRound(runId, record);
      };
      return store;
    })(),
    runId: "fr2",
  });

  assert.equal(shouldCompactCalls.length, 2);
  assert.equal(shouldCompactCalls[0].budgetTokens, 99);
  // issue #1032 复审③（C 类：前提被裁决改掉，判据本体不删）：旧断言是「策略返回的那份摘要正文原样到
  // 请求」。现在引擎按**对象身份差**剥掉策略本次**新增**对象里的 text 块（行表是唯一的历史文本），
  // 而这里 `replacement` 正是策略新建的对象 ⇒ 那份摘要不再到请求。钉住两件事：摘要正文不在，
  // 被折掉的原文也不在（折叠真的生效了，不是退回到「没折」）。
  const secondRequest = JSON.stringify(provider.requests[1].messages);
  assert.ok(
    !secondRequest.includes("compacted context"),
    `策略本次新增对象里的摘要正文必须被抑制（否则摘要与行表同时到请求）：\n${secondRequest}`,
  );
  assert.ok(
    !secondRequest.includes("original context"),
    `折叠掉的原文不得复活：\n${secondRequest}`,
  );
  // issue #326（wo-C）：折叠摘要事实行（`…:engine:round:<n>:fold:<fp>`，`messages: []`）与轮记录同轮并存，
  // 于是「按数组下标取轮记录」不再稳定 ⇒ 这里改成按 dedupKey 取。事实行本身由
  // test/loop-persist-compaction-facts.test.js 专门钉住。
  const roundRecord = records.find((record) => record.dedupKey === "fr2:engine:round:2");
  assert.ok(roundRecord !== undefined, `轮记录必须在（实测 ${JSON.stringify(records.map((record) => record.dedupKey))}）`);
  assert.equal(roundRecord.folded, true);
  assert.deepEqual(roundRecord.foldedPayload, foldedPayload);
  const foldFactRow = records.find((record) => String(record.dedupKey ?? "").includes(":fold:"));
  assert.ok(foldFactRow !== undefined, "折叠摘要事实行必须与轮记录同时存在");
  assert.deepEqual(foldFactRow.messages, [], "事实行不带轮正文（宿主不得当正文渲染）");
  assert.deepEqual(result.compactionStats, [{
    compacted: true,
    foldedRounds: 1,
    // issue #1032 复审③ 的连带（C 类）：策略新增对象里那份摘要正文被按对象身份剥掉 ⇒ 它不再计入
    // `tokensAfter`（10 ⇒ 6），而摘掉后正文里没了 user 轮 ⇒ user-turn 守卫钉回最后一条用户消息。
    // 其余（tokensBefore / 五层全 0 / payload 入账）一字未动。
    tokensBefore: 23,
    tokensAfter: 6,
    layers: {
      ttl: { triggered: 0, tokensSaved: 0 },
      slidingWindow: { triggered: 0, tokensSaved: 0 },
      foldStatistical: { triggered: 0, tokensSaved: 0 },
      foldLlm: { triggered: 0, tokensSaved: 0 },
      enforceSize: { triggered: 0, tokensSaved: 0 },
    },
    userTurnGuard: "preserved_latest_user_turn",
    userTurnGuardChannel: "persisted",
  }]);
});

test("folding remains terminating with and without a transcript store", async () => {
  for (const store of [undefined, createMemoryTranscriptStore()]) {
    const provider = createFakeProvider([
      {
        content: [{ type: "tool_use", id: "fold-tool", name: "work", input: {} }],
        stopReason: "tool_use",
      },
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]);
    const base = createFoldStatisticalStrategy();
    let checks = 0;
    const strategy = {
      shouldCompact() {
        checks += 1;
        return checks === 2;
      },
      compact(messages, options) {
        // 本用例测的是**无预算的旧口径**（靠 `keepRounds: 0` 强制折光，与预算比例无关）。
        // issue #873：本格用 `keepRounds: 0` 强制「折光全部轮次」以产出摘要。新语义下 `budgetTokens`
        // 会被内层当作折叠目标（1000 ⇒ 650，tiny 内容达不到 ⇒ 不折）；置 `undefined` ⇒ 退回旧行为。
        return base.compact(messages, { ...options, keepRounds: 0, budgetTokens: undefined });
      },
    };

    const result = await runDirect({ capabilities: { ports: { strategy: strategy } },
      provider,
      initialUserMessage: "fold task",
      executeTool: async () => "tool result",
      completion: false,
      config: { folding: { context: { budgetTokens: 1000 } } },
      ...(store === undefined ? {} : { store, runId: "fold-contract" }),
    });

    assert.equal(result.termination.reason, "end_turn");
    assert.equal(result.finalText, "done");
    assert.equal(provider.requests.length, 2);
    assert.match(
      JSON.stringify(provider.requests[1].messages),
      /【历史层·v1】/u,
    );
    if (store !== undefined) {
      assert.ok((await store.load("fold-contract")).some((record) => record.folded === true));
    }
  }
});
