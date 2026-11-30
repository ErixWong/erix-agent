import test from "node:test";
import assert from "node:assert/strict";

import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { KitError } from "../src/providers/errors.js";
import { computeBudget } from "../src/compact/budget.js";
import { estimateMessageTokens } from "../src/tokens.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { createSlidingWindowStrategy } from "../src/compact/sliding-window.js";
import { createModelConfigResolver } from "../src/config/static.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { appendLedgerMessages } from "./helpers/journal-crash-body.js";

function toolResponse(id = "tool-1", name = "work", input = {}) {
  return {
    content: [{ type: "tool_use", id, name, input }],
    stopReason: "tool_use",
  };
}

test("structured executeTool receives context and returns tool metadata", async () => {
  const provider = createFakeProvider([
    toolResponse("structured-1", "lookup", { key: "x" }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  let received;

  await runDirect({
    provider,
    initialUserMessage: "look up x",
    executeTool: async (options) => {
      received = options;
      return { success: true, data: "found", toolMessageId: "message-1" };
    },
    // #498 S3（`metadata` A8）：`expert` / `requestId` / `toolContext` 三个扁平键已退役，
    // 写点是 `config.metadata.*`（展开相写回 `effectiveOptions.*`，`toolContextFor` 读侧一字未动）。
    // #498 S3 A9：`user` 也退役了（同一组、同一个容器）；`task` 仍走扁平拼写。
    // #550：`session` 不再是「不透明载荷」的拼写——顶层 `session` 只是容器，载荷走
    // `config.folding.context.session`（见下面那条注释）。
    config: {
      metadata: {
        expert: "expert-1",
        requestId: "request-1",
        toolContext: { tenant: "tenant-1" },
        user: { id: "user-1" },
        task: { id: "task-1" },
      },
      // issue #617（P0）：当前 run 的身份递进工具上下文（派生工具据此自填父身份）。
      run: { completion: false, runId: "structured-context-run" },
      // #550（甲裁决）：顶层 `session` **只是容器**，不透明载荷改名——它的家是折叠上下文的
      // `session` 叶（`toolContextFor` 的 fallback 链今天就在读它，`config.folding.context.session`
      // 在 0.27 已经生效，所以这条迁移可以**先写新家再升级**）。旧拼写 `session: "session-1"`
      // 现在两条路线都拒（`session must be an object (got a string)`），本格是那条迁移的对照。
      folding: { context: { session: "session-1" } },
    },
  });

  assert.equal(received.id, "structured-1");
  assert.equal(received.name, "lookup");
  assert.deepEqual(received.input, { key: "x" });
  assert.deepEqual(
    { ...received.context, reportPersistenceFailure: undefined },
    {
      // issue #617（P0）：baseToolContext 递进当前 run 的 `runId`（不给时该键为 undefined，
      // 不编造身份）；只加这一个键，parentRunId 不进工具上下文。
      runId: "structured-context-run",
      tenant: "tenant-1",
      expert: "expert-1",
      user: { id: "user-1" },
      task: { id: "task-1" },
      session: "session-1",
      requestId: "request-1",
      round: 1,
      reportPersistenceFailure: undefined,
    },
  );
  // #109 第2步：宿主持久化失败报告桥随 context 注入
  assert.equal(typeof received.context.reportPersistenceFailure, "function");
  assert.ok(received.signal === undefined || received.signal instanceof AbortSignal);

  const result = provider.requests[1].messages.at(-1).content[0];
  assert.equal(result.content, "found");
  // 停写后（工单 261014 T2）：这三个旧顶层摊平键全部迁到了命名空间里。
  //   · 宿主扩展（toolMessageId）→ `metadata.*`；
  //   · 引擎的成败 → `erix.success`；耗时 → `erix.durationMs`。
  assert.equal(result.metadata.toolMessageId, "message-1");
  assert.equal(result.erix.success, true);
  assert.equal(typeof result.erix.durationMs, "number");
  for (const retired of ["success", "toolMessageId", "duration", "erixRound"]) {
    assert.equal(Object.hasOwn(result, retired), false, `顶层不得再出现退役旧名 \`${retired}\``);
  }
});

test("structured executeTool supports destructured tool fields", async () => {
  const provider = createFakeProvider([
    toolResponse("positional-1", "sum", { value: 3 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const calls = [];

  await runDirect({
    provider,
    initialUserMessage: "sum",
    executeTool: async ({ name, input }) => {
      calls.push([name, input]);
      return `${name}:${input.value}`;
    },
    config: { run: { completion: false } },
  });

  assert.deepEqual(calls, [["sum", { value: 3 }]]);
  assert.equal(provider.requests[1].messages.at(-1).content[0].content, "sum:3");
});

test("structured executeTool observes loop abort", async () => {
  const controller = new AbortController();
  const provider = createFakeProvider([toolResponse("abort-1")]);
  let toolSignal;

  const run = runDirect({
    provider,
    initialUserMessage: "abort",
    executeTool: ({ signal }) => new Promise((resolve, reject) => {
      toolSignal = signal;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
    signal: controller.signal,
    config: { run: { completion: false } },
  });
  setTimeout(() => controller.abort(new Error("cancelled")), 5);

  await assert.rejects(run, (error) => error?.message === "cancelled");
  assert.equal(toolSignal, controller.signal);
});

test("completion is enabled by default after a tool round", async () => {
  const provider = createFakeProvider([
    toolResponse("complete-1"),
    { content: [{ type: "text", text: "still working" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "finish the work",
    executeTool: async () => "worked",
    maxRounds: 2,
  });

  assert.equal(result.truncated, true);
  assert.equal(provider.requests.length, 2);
  assert.equal(
    result.messages.at(-1).content[0].text,
    "（请继续完成任务）",
  );
});

test("derives the compaction budget from model metadata", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const calls = [];
  const strategy = {
    shouldCompact(_messages, budgetTokens) {
      calls.push(budgetTokens);
      return false;
    },
    async compact(messages) {
      return { messages, compacted: false, foldedRounds: 0 };
    },
  };

  await runDirect({ capabilities: { ports: { strategy: strategy } },
    provider,
    initialUserMessage: "budget",
    executeTool: async () => "unused",
    modelConfig: createModelConfigResolver({
      contextWindowTokens: 10_000,
      maxOutputTokens: 1_000,
    }),
    session: { id: "budget-model-config" },
    config: { folding: { context: { } } },
  });

  assert.deepEqual(calls, [computeBudget({
    contextWindowTokens: 10_000,
    maxOutputTokens: 1_000,
  })]);
});

test("rejects plain modelConfig at the fine-grained entry point", async () => {
  await assert.rejects(
    runDirect({
      provider: createFakeProvider([
        { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      ]),
      initialUserMessage: "plain config",
      executeTool: async () => "unused",
      modelConfig: { model: "plain" },
      config: { run: { completion: false } },
    }),
    (error) => error instanceof TypeError
      && /modelConfig\.resolve/u.test(error.message)
      && /wrap plain config with createModelConfigResolver/u.test(error.message),
  );
});

test("rejects invalid explicit compaction budgets", async () => {
  await assert.rejects(
    runDirect({
      provider: createFakeProvider([]),
      initialUserMessage: "invalid",
      executeTool: async () => "unused",
      config: { folding: { context: { budgetTokens: 0 } } },
    }),
    (error) => error instanceof KitError && error.code === "invalid_budget",
  );
});

test("enforces the budget after an oversized fold result", async () => {
  const budgetTokens = 8;
  const provider = createFakeProvider([
    toolResponse("budget-1"),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const strategy = {
    shouldCompact() {
      return true;
    },
    async compact() {
      return {
        messages: [{
          role: "user",
          content: [{ type: "text", text: "oversized folded context ".repeat(40) }],
        }],
        compacted: true,
        foldedRounds: 1,
        foldedPayload: [],
      };
    },
  };

  const result = await runDirect({ capabilities: { ports: { strategy: strategy } },
    provider,
    initialUserMessage: "budget",
    executeTool: async () => "worked",
    config: { folding: { context: { budgetTokens } }, run: { completion: false } },
  });

  assert.ok(result.compactionStats.length >= 1);
  for (const request of provider.requests) {
    const persistentView = request.messages.filter((message) => (
      !Array.isArray(message.content) || !message.content.some((block) => (
        block?.type === "text"
        && /\[run state deterministic v/u.test(block.text ?? "")
      ))
    ));
    assert.ok(estimateMessageTokens(persistentView) <= budgetTokens);
  }
  assert.ok(result.compactionStats[0].tokensAfter <= budgetTokens);
});

test("#898：超预算时最老的消息被折走，而不是「降级留存」", async () => {
  // 以前这一格靠 `hooks.protectedMessage: (message) => message?.role === "user"` 把三条里的
  // 两条 user 钉住，引擎只能「降级而不删」；机制退役后没有任何豁免 ⇒ 同样预算下直接折掉。
  const first = { role: "user", content: [{ type: "text", text: "first protected" }] };
  const second = { role: "user", content: [{ type: "text", text: "second protected" }] };
  const budgetTokens = estimateMessageTokens([first]) + 1;
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);

  const result = await runToolLoop({ capabilities: { ports: { strategy: createSlidingWindowStrategy() } },
    provider,
    executeTool: async () => "unused",
    config: { input: { messages: [
      first,
      { role: "assistant", content: [{ type: "text", text: "middle" }] },
      second,
    ] }, folding: { context: {
      budgetTokens,
          } },
          run: { completion: false },
    },
  });

  // 退役的计数键必须消失（而不是恒 0）：机制没了，字段也没有意义。
  assert.equal(
    Object.hasOwn(result.compactionStats[0], "protectedDowngraded"),
    false,
    "#898：`protectedDowngraded` 键已从折叠事实里消失",
  );
  // 以前被保护而钉在上下文里的那条，今天会被真的折走（基点上它是「降级留存」、仍然在场）。
  // 证据链不靠这里的 foldedPayload（默认策略是 sliding-window，它不产归档素材），
  // 而是靠账本：那个面向见 protected-message-retired-898.test.js 的召回那一格。
  const sentTexts = provider.requests[0].messages.map((message) => message.content?.[0]?.text);
  assert.equal(
    sentTexts.includes("second protected"),
    false,
    "#898：以前被钉住的「second protected」今天会被真的折走（基点上它仍在上下文里）",
  );
  assert.equal(result.compactionStats[0].budgetUnreachable, undefined, "折完就装得下，不需报不可达");
});

test("#609 a: an oversized single message returns a visible budget fact（#898：值域不再有 protected_message_exceeds_budget）", async () => {
  const oversizedMessage = {
    role: "user",
    content: [{ type: "text", text: "x".repeat(200) }],
  };

  const { safeTruncateMessages } = await import("../src/loop/budget.js");
  const result = await safeTruncateMessages(
    [oversizedMessage],
    20,
  );

  // #898 后的新行为：这一条不冉被钉住 ⇒ 硬兑底直接把它截到装得下，连「不可达」都不再报。
  //（以前唯一能产生 `protected_message_exceeds_budget` 的入口就是「单条受保护且装不下」。）
  assert.equal(result.budgetUnreachable, undefined, "截短后已装得下 ⇒ 不再有预算不可达事实");
  assert.equal(
    result.messages[0]?.content?.[0]?.text,
    "[已修剪]",
    "#898：单条超大消息被截短，而不是原样钉住",
  );
  assert.ok(result.tokensAfter <= 20, "截完必须真的进预算");
  assert.equal(Object.hasOwn(result, "protectedDowngraded"), false);
  assert.deepEqual(result.foldedPayload, []);
  assert.deepEqual(result.foldedStubs, []);
  assert.ok(result.enforced);
});

test("does not compact from cumulative API usage when local context fits", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "usage-1", name: "work", input: {} }],
      stopReason: "tool_use",
      usage: { input_tokens: 60, output_tokens: 1 },
    },
    {
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
      usage: { input_tokens: 60, output_tokens: 1 },
    },
  ]);
  let compactions = 0;
  const strategy = {
    shouldCompact() {
      return false;
    },
    async compact() {
      compactions += 1;
      throw new Error("compaction should not be requested");
    },
  };

  const result = await runDirect({ capabilities: { ports: { strategy: strategy } },
    provider,
    initialUserMessage: "start",
    executeTool: async () => "worked",
    config: { folding: { context: { budgetTokens: 100 } }, run: { completion: false } },
  });

  assert.equal(compactions, 0);
  assert.deepEqual(result.usage, { input_tokens: 120, output_tokens: 2 });
});

test("keeps the configured keepRounds when only API usage is over budget", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "keep-1", name: "work", input: {} }],
      stopReason: "tool_use",
      usage: { input_tokens: 50, output_tokens: 1 },
    },
    {
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 1 },
    },
  ]);
  const keepRounds = [];
  const strategy = {
    shouldCompact() {
      return true; // 走 configuredStrategy 路径，验证 keepRounds 动态收紧
    },
    async compact(_messages, options) {
      keepRounds.push(options.keepRounds);
      return { messages: [], compacted: true, foldedRounds: 1 };
    },
  };

  await runDirect({ capabilities: { ports: { strategy: strategy } },
    provider,
    initialUserMessage: "start",
    executeTool: async () => "worked",
    config: { folding: { context: { budgetTokens: 20, keepRounds: 6 } }, run: { completion: false } },
  });

  assert.deepEqual(keepRounds, [6, 6]);
  // issue #292：策略返回空数组时，视图定稿处的 user 轮守卫会把**最新**那条 user 轮回补进视图
  // （空 messages 真上游直接 400「No user query found in messages」）。
  // 这里断言的是「回补了哪一条」而不是旧的「空数组」形状——空数组正是被修掉的缺陷形状。
  assert.deepEqual(provider.requests[1].messages, [{
    role: "user",
    content: [{ type: "text", text: "start" }],
    // issue #926：原本这里还有 `cacheBoundary: true`（#192 的缓存断点），随 Anthropic 退役删除。
  }]);
});

test("does not compact when per-request input fits budget and local context fits", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "projection-1", name: "work", input: {} }],
      stopReason: "tool_use",
      usage: { input_tokens: 8, output_tokens: 1 },
    },
    {
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  ]);
  const strategy = {
    shouldCompact() {
      return false;
    },
    async compact() {
      return {
        messages: [{ role: "user", content: "tiny" }],
        compacted: true,
        foldedRounds: 1,
      };
    },
  };

  const result = await runDirect({ capabilities: { ports: { strategy: strategy } },
    provider,
    initialUserMessage: "start",
    executeTool: async () => "worked",
    config: { folding: { context: { budgetTokens: 30 } }, run: { completion: false } },
  });

  assert.equal(provider.requests.length, 2);
  assert.equal(result.compactionStats.length, 0);
  assert.equal(result.usage.input_tokens, 9);
});

test("compacts when the local context estimate exceeds the budget", async () => {
  const provider = createFakeProvider([
    toolResponse("local-budget-1"),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "start",
    executeTool: async () => "worked",
    config: { folding: { context: { budgetTokens: 10 } }, run: { completion: false } },
  });

  assert.ok(result.compactionStats.length >= 1);
  assert.ok(result.compactionStats.some((stat) => stat.compacted));
});

test("injects a task reminder after a late welcome response", async () => {
  const provider = createFakeProvider([
    ...Array.from({ length: 6 }, (_value, index) => toolResponse(`memory-${index + 1}`)),
    {
      content: [{
        type: "text",
        text: "你好！我是 erix 编码助手。看起来你还没有输入具体任务，请告诉我你想做什么。",
      }],
      stopReason: "end_turn",
    },
    { content: [{ type: "text", text: "continued work" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "complete the task",
    executeTool: async () => "worked",
    maxRounds: 8,
    config: { run: { completion: false } },
    stallDetection: false,
  });

  assert.equal(result.finalText, "continued work");
  assert.equal(provider.requests.length, 8);
  assert.ok(provider.requests[7].messages.some((message) => (
    message.content?.some((block) => block.text?.includes("你的任务仍在进行中"))
  )));
});

test("resumes a settled tool result from the ledger without replaying the tool", async () => {
  const resumeStore = createMemoryTranscriptStore();
  await resumeStore.appendRound("resume-checkpoint", {
    round: 0,
    messages: [{ role: "user", content: "resume" }],
  }); // status 快照格已随载体退役（#838 S2）。
  await appendLedgerMessages(resumeStore, "resume-checkpoint", {
    round: 1,
    messages: [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "already-done", name: "work", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "already-done", content: "replayed" }],
      },
    ],
  });
  let executions = 0;
  const resumedProvider = createFakeProvider([
    { content: [{ type: "text", text: "resumed" }], stopReason: "end_turn" },
  ]);

  await runToolLoop({
    provider: resumedProvider,
    executeTool: async () => {
      executions += 1;
      return "must not run";
    },
    store: resumeStore,
    config: { run: { resume: true, runId: "resume-checkpoint", completion: false } },
  });

  assert.equal(executions, 0);
  // issue #404：恢复告示排在最后；回放出来的结果紧排在它前面（位置与强度都不降）。
  assert.match(JSON.stringify(resumedProvider.requests[0].messages.at(-1)), /【恢复运行】/u);
  assert.equal(resumedProvider.requests[0].messages.at(-2).content[0].content, "replayed");
  assert.deepEqual(
    (await resumeStore.load("resume-checkpoint")).map((record) => record.round),
    // round 1 的两条是已结清的 assistant/result 消息，随后是 #404 的恢复告示。
    [0, 1, 1, 1, 2],
  );
});

// 载体已退役（#838 S2），上述三格随之退役。

test("executes tools normally without a checkpoint store", async () => {
  const provider = createFakeProvider([
    toolResponse("no-checkpoint", "work"),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  let executions = 0;

  const result = await runDirect({
    provider,
    initialUserMessage: "no checkpoint",
    executeTool: async () => {
      executions += 1;
      return "worked";
    },
    config: { run: { completion: false } },
  });

  assert.equal(executions, 1);
  assert.equal(result.finalText, "done");
});

test("none persistence mode ignores an incomplete store without stopping the loop", async () => {
  const errors = [];
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "persist",
    executeTool: async () => "unused",
    store: {
      async appendRound() {
        throw new Error("disk full");
      },
    },
    runId: "persistence",
    persistence: "none",
    capabilities: { hooks: { onPersistenceError: (error) => errors.push(error) } },
  });

  assert.equal(result.finalText, "done");
  assert.equal(errors.length, 0);
});

test("keeps fold round numbers global across loop compactions", async () => {
  const provider = createFakeProvider([
    toolResponse("global-1"),
    toolResponse("global-2"),
    toolResponse("global-3"),
    { content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" },
  ]);
  const store = createMemoryTranscriptStore();
  const offsets = [];
  const baseStrategy = createFoldStatisticalStrategy();
  const strategy = {
    shouldCompact() {
      return true;
    },
    async compact(messages, options) {
      offsets.push(options.roundOffset);
      return baseStrategy.compact(messages, { ...options, keepRounds: 0 });
    },
  };

  const result = await runDirect({ capabilities: { ports: { strategy: strategy } },
    provider,
    initialUserMessage: "global rounds",
    executeTool: async () => "worked",
    maxRounds: 3,
    config: { folding: { context: { budgetTokens: 20 } }, run: { completion: false } },
    store,
    runId: "global-folds",
  });

  assert.equal(result.rounds, 3);
  assert.deepEqual(offsets.slice(-2), [undefined, 1]);
  assert.deepEqual(
    (await store.load("global-folds"))
      .filter((record) => record.folded)
      .map((record) => record.foldedRoundRange),
    [{ from: 1, to: 1 }, { from: 2, to: 2 }],
  );
});

/*
 * #838 S2 retired this status snapshot-cell assertion.
 * The snapshot writer is no longer part of the store contract.
 * No skip remains: the cell has no test registration.
 * Its documentation citation survives because this change is test-only.
 * G4 resolves the legacy citation to this explicit retirement note.
 * The payload status field has no active snapshot write/read semantics.
 * Recovery behavior is covered by the live ledger tests instead.
 * This block records retirement; it is not a test assertion.
// status 快照格已随载体退役（#838 S2）。
 */

test("#609 b: the cannot-fit safety fallback returns a fact instead of throwing", async () => {
  // This defensive low-level branch is unreachable for validated positive budgets (#682).
  const { safeTruncateMessages } = await import("../src/loop/budget.js");
  const result = await safeTruncateMessages([], -1, () => true);

  assert.equal(result.budgetUnreachable, "cannot_fit");
  assert.deepEqual(result.messages, []);
});

test("#609 c: a large tool result continues to end_turn with a compaction fact（#898：不再受保护 ⇒ 真的能折）", async () => {
  const events = [];
  const provider = createFakeProvider([
    toolResponse("budget-unreachable"),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runToolLoop({
    capabilities: {
      // #898-2：不传策略⇒不折叠；这一格要真的折，所以显式给机械工厂（以前的缺省行为）。
      ports: { strategy: createSlidingWindowStrategy() },
      hooks: {
        onEvent: (event) => events.push(event),
      },
    },
    provider,
    executeTool: async () => "large tool result ".repeat(100),
    config: {
      input: { initialUserMessage: "continue the task" },
      folding: { context: { budgetTokens: 20 } },
      run: { completion: false },
    },
  });

  assert.equal(result.finalText, "done");
  assert.equal(provider.requests.length, 2, "the request after the large tool result must run");
  // #898：以前这一格拿 `budgetUnreachable === "protected_message_exceeds_budget"` 做锈：
  // 大的 tool_result 因受保护而折不动，只能报「预算不可达」。
  // 现在没豁免 ⇒ 它真的被折了 ⇒ 可见的折叠事实仍在，但不再是「不可达」那一类。
  const [fact] = events.filter((event) => event?.type === "compaction");
  assert.ok(fact, "必须仍有一条可见的 compaction 事实");
  assert.equal(fact.compaction.budgetUnreachable, undefined, "不再是预算不可达");
  assert.ok(Number.isFinite(fact?.compaction?.tokensAfter));
  assert.equal(fact?.compaction?.compacted, true, "这一轮真的折了");
});
