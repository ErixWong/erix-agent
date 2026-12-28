import test from "node:test";
import assert from "node:assert/strict";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { createDeterministicRunState } from "../src/run-state.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #177 刀5 E 组 M3 的**行为锚定**测试（纯新增，不改任何既有断言语义）。
//
// 为什么存在：`lowBudgetPrompted` / `toolErrorCount` 迁入 `runLoopState`
// 后，反向证里 8 项变异红了 0 条。逐个判定下来是「非等价但现有用例一条都没锚定」：
//   · `ctx.toolErrorCount += 1`（`run-snapshot-executor.js:340`）是**读-改-写**，而既有引擎用例里
//     从未出现过**两个**工具失败 ⇒ 把 ctx 的 `get` 掏成常量（计数被钉死在 1）也不红；
//   · `errors.checkpoint` 是为旧 run-state 形状保留的恒零字段；
//   · `budget.lowBudgetPrompted` 的真值没人看过（只有初值扰动 `false → true` 红 5，那是「起点错」
//     的证据，不是「运行中会被写成 true」的证据）；
//   · `resume-manager.js:42-43` 把恢复出来的错误计数经 `set` 写回格子，既有 resume fixture 的
//     `deterministic.errors` 是 `{0,0}` ⇒ `set` 坏掉也只是写 0 覆盖 0。
// 下面三条把仍有效的几面钉住（工具失败两次 / 低预算真值 / resume 后错误计数与恒零字段）。

const RUN_ID = "error-budget-cells";
const textMessage = (text) => ({ role: "user", content: [{ type: "text", text }] });
const toolStep = (n) => ({
  content: [{ type: "tool_use", id: `call-${n}`, name: "boom", input: { n } }],
  stopReason: "tool_use",
});

test("两个工具失败累计成 errors.tool=2（ctx 读-改-写与 run-state 键值都活着）（#177 刀5-E）", async () => {
  const provider = createFakeProvider([
    toolStep(1),
    toolStep(2),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "go",
    // 每次都抛 ⇒ `run-snapshot-executor.js` 里 `isError=true` ⇒ `ctx.toolErrorCount += 1` 走两次
    executeTool: async () => {
      throw new Error("tool exploded");
    },
    maxRounds: 5,
    stallDetection: false,
    config: { run: { completion: false } },
  });

  assert.equal(provider.requests.length, 3, "两个工具轮 + 一次文本轮");
  // ctx#2 的 get 被掏成常量 ⇒ 计数钉死在 1；run-state 键值被硬编码 ⇒ 这里读到 0
  assert.equal(result.runState.deterministic.errors.tool, 2);
  assert.match(result.runState.rendered, /errors=2\/0/u, "模型可见文本同口径");
});

test("低预算把 budget.lowBudgetPrompted 写成真值（不是初值的假象）（#177 刀5-E）", async () => {
  const provider = createFakeProvider([
    toolStep(1),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "go",
    executeTool: async () => "ok",
    maxRounds: 3,
    stallDetection: false,
    config: { run: { completion: false } },
  });

  // 初值扰动（false → true）也会让这里为真，所以先证明它**不是**起点带来的：
  // maxRounds=3 的最后一轮才进入 remaining<=2 的窗口，写者是 `run-snapshot-executor.js:131`。
  assert.equal(result.runState.deterministic.budget.lowBudgetPrompted, true);
  // maxRounds=3 的两个工具/文本轮跑完后剩 1 轮——进入的正是 `remaining <= 2` 的窗口
  assert.equal(result.runState.deterministic.budget.remainingRounds, 1);
});

test("resume 把恢复出来的错误计数经 ctx set 带回下一次 run-state（#177 刀5-E）", async () => {
  const runId = `${RUN_ID}-resume`;
  const store = createMemoryTranscriptStore();
  // issue #1261（store v2 阶段 2-d）：快照已删 ⇒ 「上一段错了 3 次工具」的 durable 来源
  // 是账本里那三次**结清为失败**的工具调用；续跑由 `deriveRunStateFromLedger` 重算
  // `toolErrorCount` 后经 ctx 写入口带回 —— 本用例钉的就是这条写入口。
  for (let n = 1; n <= 3; n += 1) {
    await store.appendRound(runId, {
      round: n,
      messages: [
        // 结清成失败的判据是 `erix.success` **有键**（`run-state-derived.js:447`）；只带 `is_error`
        // 正文那种旧形状不算"真执行过"。
        { role: "assistant", content: [{
          type: "tool_use", id: `boom-${n}`, name: "exec", input: { command: "x" },
          erix: { toolCallKey: `boom-k-${n}` },
        }] },
        { role: "user", content: [{
          type: "tool_result", tool_use_id: `boom-${n}`, content: "boom", is_error: true,
          erix: { toolCallKey: `boom-k-${n}`, success: false, executionStatus: "failed" },
        }] },
      ],
    });
  }
  // 前提：账本里确有这三条失败调用（否则下面的 3 是空断言）
  assert.equal((await store.load(runId)).length, 3, "前置：三条失败工具轮必须落进账本");
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runToolLoop({
    provider,
    config: { run: { resume: true, runId, completion: false } },
    store,
    executeTool: async () => "unused",
  });

  // 逐字段断言（`errors` 里还有 `unpersisted` 子项，整体 deepEqual 会把无关形状钉死）
  assert.equal(result.runState.deterministic.errors.tool, 3);
  assert.equal(result.runState.deterministic.errors.checkpoint, 0,
    "run snapshot 退役后，旧 checkpoint 计数不得继续恢复或增长");
});

test("errors.checkpoint stays zero after run-snapshot retirement", () => {
  const state = createDeterministicRunState({
    runId: RUN_ID,
  });
  assert.equal(state.deterministic.errors.checkpoint, 0);
});
