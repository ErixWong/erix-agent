import test from "node:test";
import assert from "node:assert/strict";
// issue #1261（store v2 阶段 2-d）：`markRunState` / `loadRunStateStatus` 随快照通道删除，
// 终态从此**由宿主从结果派生**。本夹具就是 `docs/host-upgrade-guide-0.42.0.md` 里那条
// 派生表在仓内的可执行版本——它同时钉住「这套终态仍然可从结果得到」。
/** @param {any} result @returns {string} */
function hostTerminalStatusFromResult(result) {
  const status = result?.verification?.status;
  if (status === "unverified") return "unverified_error";
  if (status === "error") return "guard_error";
  return "succeeded";
}


import { runDirect } from "./helpers/run-direct.js";
import { validateMessages } from "../src/messages/rounds.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #165：run 终局现在多出一条 `run_outcome` 汇总事件（append-only 追加，不改写既有事件），
// 故本文件不再用 events.at(-1) 取末条 final_guard——按类型筛，语义与断言意图一致。
const finalGuardEvents = (events) => events.filter((event) => event.type === "final_guard");

test("finalGuard accept preserves normal completion", async () => {
  const events = [];
  let payload;
  const result = await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    capabilities: {
      hooks: {
        finalGuard: async (value) => {
          payload = value;
          return { action: "accept" };
        },
        onEvent: (event) => events.push(event),
      },
    },
  });

  assert.deepEqual(result.termination, { reason: "end_turn" });
  assert.equal(result.verification.status, "verified");
  assert.equal(result.verification.metrics.verified, 1);
  assert.equal(result.finalText, "done");
  assert.equal(payload.finalText, "done");
  assert.equal(payload.round, 1);
  assert.equal(payload.rounds, 1);
  assert.equal(payload.termination.reason, "end_turn");
  assert.equal(finalGuardEvents(events).at(-1).action, "accept");
});

test("disabled finalGuard returns skipped and is never treated as verified", async () => {
  const result = await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
  });

  assert.equal(result.verification.status, "skipped");
  assert.notEqual(result.verification.status, "verified");
  assert.equal(result.verification.reason, "no_final_guard");
});

test("finalGuard revision is injected as a paired-safe user text message", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "unverified" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "verified" }], stopReason: "end_turn" },
  ]);
  let calls = 0;
  const result = await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    completion: false,
    capabilities: {
      hooks: {
        finalGuard: async () => {
          calls += 1;
          return calls === 1
            ? { action: "revise", message: "请先核实原始值" }
            : { action: "accept" };
        },
      },
    },
  });

  assert.equal(result.rounds, 2);
  assert.equal(result.finalText, "verified");
  assert.equal(result.verification.status, "verified");
  const continuation = provider.requests[1].messages.at(-1);
  // issue #323：续跑消息是引擎控制文本，带 judge-control marker（主模型侧仍完整可见）。
  assert.deepEqual(continuation, {
    role: "user",
    meta: { source: "judge-control" },
    content: [{ type: "text", text: "请先核实原始值" }],
// issue #926：这一条原本还带 `cacheBoundary: true`（#192 的缓存断点落点）——那套 Anthropic
    // 打标机制已随适配器退役，请求视图原样发出。
      });
  validateMessages(result.messages);
});

test("finalGuard can skip verification when no candidate is extractable", async () => {
  const result = await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "plain prose" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    capabilities: {
      hooks: {
        finalGuard: async () => ({
          action: "skip",
          reason: "no_extractable_candidates",
        }),
      },
    },
  });

  assert.deepEqual(result.termination, { reason: "end_turn" });
  assert.equal(result.verification.status, "skipped");
  assert.equal(result.verification.reason, "no_extractable_candidates");
  assert.equal(result.verification.metrics.skipped, 1);
});

test("finalGuard fail-closes after the retry limit without rewriting finalText", async () => {
  const events = [];
  const store = createMemoryTranscriptStore();
  const result = await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "unsafe-1" }], stopReason: "end_turn" },
      { content: [{ type: "text", text: "unsafe-2" }], stopReason: "end_turn" },
      { content: [{ type: "text", text: "unsafe-3" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    completion: false,
    // #498 S3 (`guard` slice): canonical home `config.guard.finalGuardMaxRetries`.
    config: { guard: { finalGuardMaxRetries: 2 } },
    capabilities: {
      hooks: {
        finalGuard: async () => ({
          action: "revise",
          message: "请读取归档核实",
        }),
        onEvent: (event) => events.push(event),
      },
    },
    store,
    runId: "guard-unverified-state",
  });

  assert.deepEqual(result.termination, { reason: "final_guard_unverified" });
  assert.equal(result.verification.status, "unverified");
  assert.equal(result.finalText, "unsafe-3");
  assert.equal(result.rounds, 3);
  assert.equal(events.filter((event) => event.action === "revise").length, 3);
  assert.deepEqual(finalGuardEvents(events).at(-1), {
    type: "final_guard",
    round: 3,
    action: "degraded",
    reason: "max_retries",
  });
  assert.equal(hostTerminalStatusFromResult(result), "unverified_error",
    "宿主必须能从结果派生出 unverified_error（状态槽已删）");
});

test("finalGuard errors fail open and emit an error event", async () => {
  const events = [];
  const store = createMemoryTranscriptStore();
  const result = await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    capabilities: {
      hooks: {
        finalGuard: async () => {
          throw new Error("guard unavailable");
        },
        onEvent: (event) => events.push(event),
      },
    },
    store,
    runId: "guard-error-state",
  });

  assert.deepEqual(result.termination, { reason: "end_turn" });
  assert.equal(result.verification.status, "error");
  assert.equal(result.verification.reason, "error");
  assert.deepEqual(finalGuardEvents(events).at(-1), {
    type: "final_guard",
    round: 1,
    action: "error",
    reason: "error",
  });
  assert.equal(hostTerminalStatusFromResult(result), "guard_error",
    "验证器报错也要能派生成 guard_error（fail-open 路径的终态词汇不变）");
});

test("finalGuard timeout is observable and returns an error verification", async () => {
  const events = [];
  const store = createMemoryTranscriptStore();
  const result = await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    // #498 S3 (`guard` slice): canonical home `config.guard.finalGuardTimeoutMs`.
    config: { guard: { finalGuardTimeoutMs: 5 } },
    capabilities: {
      hooks: {
        finalGuard: async () => new Promise(() => {}),
        onEvent: (event) => events.push(event),
      },
    },
    store,
    runId: "guard-timeout-state",
  });

  assert.equal(result.verification.status, "error");
  assert.equal(result.verification.reason, "timeout");
  assert.equal(finalGuardEvents(events).at(-1).reason, "timeout");
  assert.equal(hostTerminalStatusFromResult(result), "guard_error",
    "超时同样派生成 guard_error");
});

test("finalGuard is called for non-continuable stop paths without another model round", async () => {
  const cases = [
    {
      name: "max_rounds_cap",
      options: {
        maxRounds: 1,
        providerResponses: [
          { content: [{ type: "tool_use", id: "cap", name: "noop", input: {} }], stopReason: "tool_use" },
          { content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" },
        ],
      },
    },
    {
      name: "continuation_exhausted",
      options: {
        // #229 退役了 `config.run.maxTokenContinuations` ⇒ 预算不可配，只能用引擎内部默认 3：
        // 四个截断响应（1 首发 + 3 续写）即达用尽。这一格钉的是「非可续型停机也要跑 finalGuard」，
        // 与预算数字无关。
        providerResponses: [
          { content: [{ type: "text", text: "truncated" }], stopReason: "max_tokens" },
          { content: [{ type: "text", text: "truncated 2" }], stopReason: "max_tokens" },
          { content: [{ type: "text", text: "truncated 3" }], stopReason: "max_tokens" },
          { content: [{ type: "text", text: "truncated 4" }], stopReason: "max_tokens" },
          { content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" },
        ],
      },
    },
    {
      name: "stall",
      options: {
        maxRounds: 10,
        providerResponses: Array.from({ length: 15 }, (_, index) => ({
          content: [{ type: "tool_use", id: `stall-${index}`, name: "noop", input: {} }],
          stopReason: "tool_use",
        })).concat({ content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" }),
      },
    },
    {
      name: "judge_declines_extension",
      options: {
        maxRounds: 2,
        reflection: {
          enabled: true,
          roundJudge: true,
          maxExtensions: 1,
          maxRoundsCap: 3,
          extensionStep: 1,
        },
        providerResponses: [
          { content: [{ type: "text", text: "stopped" }], stopReason: "end_turn" },
          {
            content: [{
              type: "text",
              text: '{"done":false,"confidence":0.9,"reason":"not worth continuing","evidence":"budget","extend":false,"extendReason":"sufficient","plan":""}',
            }],
            stopReason: "end_turn",
          },
          { content: [{ type: "tool_use", id: "cap", name: "noop", input: {} }], stopReason: "tool_use" },
          { content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" },
        ],
      },
    },
  ];

  for (const testCase of cases) {
    let guardCalls = 0;
    const result = await runDirect({
      provider: createFakeProvider(testCase.options.providerResponses),
      initialUserMessage: "hello",
      executeTool: async () => "ok",
      completion: false,
      ...(testCase.options.maxRounds === undefined
        ? {}
        : { maxRounds: testCase.options.maxRounds }),
      ...(testCase.options.reflection === undefined
        ? {}
        : { reflection: testCase.options.reflection }),
      capabilities: {
        hooks: {
          finalGuard: async () => {
            guardCalls += 1;
            return { action: "accept" };
          },
        },
      },
    });

    assert.equal(guardCalls, 1, testCase.name);
    assert.equal(result.verification.status, "unverified", testCase.name);
    assert.equal(result.termination.reason, "final_guard_unverified", testCase.name);
  }
});

test("finalGuard covers no-tool, completion, and judge_done stops", async () => {
  const cases = [
    {
      name: "no_tool",
      responses: [
        { content: [{ type: "tool_use", id: "tool", name: "noop", input: {} }], stopReason: "tool_use" },
        { content: [{ type: "text", text: "draft" }], stopReason: "end_turn" },
      ],
      options: { completion: { signals: [], maxNoToolRounds: 1 } },
    },
    {
      name: "completion",
      responses: [
        { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
      ],
      options: { completion: { signals: ["完成"], maxNoToolRounds: 1 } },
    },
    {
      name: "judge_done",
      responses: [
        { content: [{ type: "text", text: "draft" }], stopReason: "end_turn" },
        { content: [{ type: "text", text: '{"done":true,"confidence":0.95,"reason":"ok","evidence":"done"}' }] },
      ],
      options: {
        completion: false,
        reflection: { enabled: true, roundJudge: true },
      },
    },
  ];
  for (const testCase of cases) {
    let guardCalls = 0;
    const result = await runDirect({
      provider: createFakeProvider(testCase.responses),
      initialUserMessage: "hello",
      executeTool: async () => "ok",
      ...testCase.options,
      capabilities: {
        hooks: {
          finalGuard: async () => {
            guardCalls += 1;
            return { action: "accept" };
          },
        },
      },
    });
    assert.equal(guardCalls, 1, testCase.name);
    assert.equal(result.verification.status, "verified", testCase.name);
  }
});

test("abort during finalGuard propagates the abort", async () => {
  const controller = new AbortController();
  let called;
  const started = new Promise((resolve) => {
    called = resolve;
  });
  const run = runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    signal: controller.signal,
    capabilities: {
      hooks: {
        finalGuard: async () => {
          called();
          return new Promise(() => {});
        },
      },
    },
  });

  await started;
  const reason = new Error("stopped");
  controller.abort(reason);
  await assert.rejects(run, (error) => {
    assert.equal(error, reason);
    // issue #180：abort 抛错携带终局载荷（本例脚本响应无 usage → 累计量仍为 0，轮号为 1）。
    assert.deepEqual(error.termination, {
      reason: "aborted",
      detail: "stopped",
      usage: { input_tokens: 0, output_tokens: 0 },
      rounds: 1,
      partial: true,
    });
    assert.equal(error.rounds, 1);
    assert.equal(error.finalText, "done");
    return true;
  });
});

test("#323 finalGuard revise 的 message 对主模型可见、但不进真实 judge 请求（防自读回）", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "unverified" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "verified" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    { content: [{ type: "text", text: '{"done":true,"confidence":0.9,"reason":"完成","evidence":"已验证"}' }], stopReason: "end_turn" },
    { content: [{ type: "text", text: '{"done":true,"confidence":0.9,"reason":"完成","evidence":"已验证"}' }], stopReason: "end_turn" },
  ]);
  let calls = 0;
  const result = await runDirect({
    provider,
    initialUserMessage: "hello",
    executeTool: async () => "unused",
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: true,
      judgeIntercept: false,
      judge: { provider: judge },
    },
    capabilities: {
      hooks: {
        finalGuard: async () => {
          calls += 1;
          return calls === 1
            ? { action: "revise", message: "请先核实原始值 #323-marker-probe" }
            : { action: "accept" };
        },
      },
    },
  });

  assert.equal(result.finalText, "verified");
  assert.equal(judge.requests.length, 2, "revise 后第 2 轮必须真打过 judge，否则反证不成立");
  // 主模型侧仍可见：revise 注入后，下一轮主请求带着这条控制文本（且带 marker）。
  const injected = provider.requests[1].messages.find(
    (message) => JSON.stringify(message).includes("#323-marker-probe"),
  );
  assert.ok(injected, "finalGuard revise 的 message 必须仍进主模型上下文");
  // 真实 judge 请求（第 2 次调用，revise 注入之后发生）不得读回该控制文本原文。
  const judgePrompt = judge.requests[1].messages[0].content[0].text;
  assert.ok(
    !judgePrompt.includes("#323-marker-probe"),
    "judge 输入不得含 finalGuard revise 控制文本（摘掉 meta.source marker 本断言必须变红）",
  );
  assert.equal(injected.meta?.source, "judge-control");
});
