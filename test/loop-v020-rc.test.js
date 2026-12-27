import test from "node:test";
import assert from "node:assert/strict";

import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { KitError } from "../src/providers/errors.js";
import { computeBudget } from "../src/compact/budget.js";
import { estimateMessageTokens } from "../src/tokens.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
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
      // issue #1205：`recall_ask` 据此决定退路文案提不提 `recall_read`（本格没有声明 recall 工具 ⇒ 空数组）。
      recallTools: [],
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
    // issue #1237：这本账就是 crash2 形状（round 1 的 assistant/result 正文行全落、轮记录未写）。
    // 续跑现在会补写一条空载体 `resume-checkpoint:engine:round:1:resume`，两条正文行被折叠吸进
    // 该载体 ⇒ round 1 从「两条裸正文行 + 恢复告示」变成「载体（含那两条正文）+ 恢复告示」。
    // 正文一条不少（载体里逐字带着），变的是物理行数——旧预期钉的正是那个「永不折叠」的坏形状。
    [0, 1, 1, 2],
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
