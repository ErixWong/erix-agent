import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #437（第一段：观测面，**不是刹车**）。
//
// 病根（issue 原话「现在逐轮 usage 不落盘」）：每轮的**输出量**今天只活在两处——
//   ① 闭包 `roundUsage`（`src/loop/orchestrator.js`，每轮圈顶清零）——进程结束即蒸发；
//   ② 轮记录 `record.usage`（写进 transcript / `appendRound`）——能查，但要翻整条账本，
//      且 `state.json`（run state 的 `deterministic`）里**根本没有逐轮输出这一格**。
// `usage` 事件（`{ round, usage: response.usage }`）只是把**单发响应**的 usage 发给宿主，
// 同样不落 run state。⇒ 缺的不是「有没有输出 token」，而是「**进 run state / 可事后查**」。
//
// 本刀补的就那一格：`deterministic.roundOutputTokens`（数组，每元素 `{ round, outputTokens }`，
// 定长窗口 32）+ 一条 `round_usage` 事件。不改任何行为、不设阈值、不做刹车。

const NOOP_TOOL = {
  name: "noop",
  description: "no-op tool used only to keep the loop on for another round",
  input_schema: { type: "object", properties: {} },
};

function toolStep(round, outputTokens, inputTokens = outputTokens + 1) {
  return {
    content: [{ type: "tool_use", id: `t${String(round)}`, name: "noop", input: { n: round } }],
    stopReason: "tool_use",
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function finalStep(outputTokens, inputTokens = 30) {
  return {
    content: [{ type: "text", text: "done" }],
    stopReason: "end_turn",
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

async function run({ steps, runId, maxRounds = 60, config = {} }) {
  const events = [];
  const store = createMemoryTranscriptStore();
  const result = await runDirect({
    provider: createFakeProvider(steps),
    initialUserMessage: "跑起来",
    tools: [NOOP_TOOL],
    executeTool: async () => ({ content: "ok" }),
    maxRounds,
    completion: false,
    store,
    runId,
    capabilities: {
      hooks: { onEvent: (event) => events.push(event) },
      ports: { sleepImpl: async () => {} },
    },
    config: { run: { stallDetection: false }, ...config },
  });
  return { result, events, store };
}

// ───────────────────────── 判据 1：三轮 ⇒ 恰好 3 条，值逐条钉死 ─────────────────────────

test("#437 跑三轮 ⇒ deterministic.roundOutputTokens 恰好 3 条，值逐条相等（钉 100/200/300）", async () => {
  const { result } = await run({
    runId: "round-output-437-three",
    maxRounds: 5,
    steps: [toolStep(1, 100, 10), toolStep(2, 200, 20), finalStep(300, 30)],
  });
  const rot = result.runState?.deterministic?.roundOutputTokens;
  assert.ok(Array.isArray(rot), "roundOutputTokens 必须是数组");
  assert.deepEqual(
    rot,
    [{ round: 1, outputTokens: 100 }, { round: 2, outputTokens: 200 }, { round: 3, outputTokens: 300 }],
    "三条、逐轮号递增、值逐条钉死（fake provider 给的固定 usage.output_tokens）",
  );
});

// ───────────── 判据 2：同一轮重试/续写 ⇒ 只有一条、累加到同一条（语义钉死） ─────────────

// 语义（写进代码注释 + 两份契约）：一条 = 该轮 `roundUsage.output_tokens` 的**整轮终值**。
//   · 续写（`max_tokens` 同轮两次**成功**响应）⇒ 两发都进 roundUsage ⇒ 累加进**同一条**（下例 44+55=99）；
//   · 重试被丢弃的 attempt ⇒ 从不产出响应、从不调 addUsage ⇒ **不贡献** output（与轮记录
//     `record.usage` 的 roundUsage 逐字同口径：被丢弃的那一发本来也不在里面）。
//   ⇒ 「同一轮只有一条、绝不重复占位」由 merge-by-round 保证。

test("#437 同一轮重试（首次抛可重试错误、第二次成功）⇒ 该轮只有一条，值 = 成功那一发的 output（丢弃 attempt 不计）", async () => {
  const error = new Error("connection reset");
  error.retryable = true;
  const { result, events } = await run({
    runId: "round-output-437-retry",
    maxRounds: 5,
    steps: [{ throw: error }, toolStep(1, 70, 700), finalStep(300, 30)],
    config: { timing: { retry: { attempts: 1, backoffBaseMs: 0 } } },
  });
  const rot = result.runState.deterministic.roundOutputTokens;
  assert.equal(result.rounds, 2, "重试不改轮数");
  const round1 = rot.filter((entry) => entry.round === 1);
  assert.equal(round1.length, 1, "同一轮重试只许有一条（不重复占位）");
  assert.equal(round1[0].outputTokens, 70,
    "钉死语义：被丢弃的重试 attempt 不产 usage ⇒ 该条 = 成功那一发（70），不是两次之和");
  const roundUsageEvents = events.filter((event) => event.type === "round_usage" && event.round === 1);
  assert.equal(roundUsageEvents.length, 1, "round_usage 也只在轮尾发一条");
  assert.equal(roundUsageEvents[0].outputTokens, 70);
});

test("#437 同一轮续写（max_tokens 两发成功响应）⇒ 只有一条、值 = 两发之和（44+55=99）", async () => {
  const { result } = await run({
    runId: "round-output-437-continuation",
    maxRounds: 5,
    steps: [
      { ...toolStep(1, 44, 40), stopReason: "max_tokens" },
      toolStep(2, 55, 50),
      finalStep(300, 30),
    ],
  });
  const rot = result.runState.deterministic.roundOutputTokens;
  const round1 = rot.filter((entry) => entry.round === 1);
  assert.equal(round1.length, 1, "续写的两发响应必须并入同一条，不重复占位");
  assert.equal(round1[0].outputTokens, 99, "累加到同一条：44 + 55 = 99");
});

// ───────────────── 判据 3：超过 32 轮 ⇒ 长度恰好 32，保留最后 32 条 ─────────────────

test("#437 跑足 >32 轮 ⇒ roundOutputTokens 长度恰好 32，保留的是最后 32 轮（首条 round = 总轮数 - 31）", async () => {
  const steps = [];
  for (let round = 1; round <= 40; round += 1) {
    steps.push(toolStep(round, 1000 + round, round));
  }
  steps.push(finalStep(9999, 999));
  const { result } = await run({ runId: "round-output-437-window", maxRounds: 100, steps });
  const rot = result.runState.deterministic.roundOutputTokens;
  assert.ok(result.rounds > 32, `场景必须真的跑了 >32 轮（否则窗口判据在空转，实测 ${String(result.rounds)}）`);
  assert.equal(rot.length, 32, "窗口上限 32，多出来的丢最老");
  assert.equal(rot.at(-1).round, result.rounds, "最后一条是当前最后一轮");
  assert.equal(rot[0].round, result.rounds - 31,
    "丢的是最老的那些 ⇒ 首条 = 总轮数 - 31（保留的是最后连续 32 轮）");
  // 单调连续，确认是「连续尾巴」而非乱序拼接。
  for (let index = 0; index < rot.length; index += 1) {
    assert.equal(rot[index].round, result.rounds - 31 + index,
      `窗口必须是连续尾巴：index ${String(index)} 应为 round ${String(result.rounds - 31 + index)}`);
  }
});

// ───────────── 判据 4：round_usage 事件 ⇒ 3 条、round 递增、outputTokens 对得上 ─────────────

test("#437 三轮 ⇒ 收到 3 条 round_usage，round 递增、outputTokens 与 roundOutputTokens 逐条对得上", async () => {
  const { result, events } = await run({
    runId: "round-output-437-events",
    maxRounds: 5,
    steps: [toolStep(1, 100, 10), toolStep(2, 200, 20), finalStep(300, 30)],
  });
  const roundUsage = events.filter((event) => event.type === "round_usage");
  assert.deepEqual(roundUsage.map((event) => event.round), [1, 2, 3], "三条、round 递增");
  assert.deepEqual(roundUsage.map((event) => event.outputTokens), [100, 200, 300]);
  // 事件载荷与落盘的逐轮账逐条对齐（同一事实的实时面 vs 事后账）。
  const rot = result.runState.deterministic.roundOutputTokens;
  assert.deepEqual(
    roundUsage.map((event) => ({ round: event.round, outputTokens: event.outputTokens })),
    rot,
    "round_usage 事件的 {round, outputTokens} 必须与 roundOutputTokens 逐条一致",
  );
  // inputTokens 是可选格：仅在本轮 input > 0 时出现（fake provider 每轮都给了 input）。
  assert.deepEqual(roundUsage.map((event) => event.inputTokens), [10, 20, 30]);
});

// ───────────────── 判据 5：saveRunState / loadRunState 往返后 roundOutputTokens 不变 ─────────────────

test("#437 run state 经 saveRunState/loadRunState 往返后 roundOutputTokens 不变（防止加了个不落盘的字段）", async () => {
  const runId = "round-output-437-roundtrip";
  const store = createMemoryTranscriptStore();
  const events = [];
  const result = await runDirect({
    provider: createFakeProvider([toolStep(1, 123, 12), toolStep(2, 456, 45), finalStep(789, 78)]),
    initialUserMessage: "落盘再读回",
    tools: [NOOP_TOOL],
    executeTool: async () => ({ content: "ok" }),
    maxRounds: 5,
    completion: false,
    store,
    runId,
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
    config: { run: { stallDetection: false } },
  });
  const inMemory = result.runState.deterministic.roundOutputTokens;
  assert.deepEqual(inMemory, [
    { round: 1, outputTokens: 123 },
    { round: 2, outputTokens: 456 },
    { round: 3, outputTokens: 789 },
  ]);
  // 走真实落盘通道再读回（memory store 的 saveRunState 经 boundRunState、loadRunState 回一份副本）。
  assert.equal(typeof store.saveRunState, "function");
  assert.equal(typeof store.loadRunState, "function");
  const reloaded = await store.loadRunState(runId);
  assert.ok(reloaded !== undefined, "loadRunState 必须能读回");
  assert.deepEqual(
    reloaded.deterministic.roundOutputTokens,
    inMemory,
    "序列化往返后逐轮输出账必须逐字不变（含窗口尾条）",
  );
});
