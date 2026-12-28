import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #872（#862 修法 C，观测面）：`round_end` 事件新增**一个加法键** `runStateInject`，
// 只在「本轮**真的**发生了 run-state 注入」时出现——缺席 = 没注入（**绝不写 `false`**，与
// #476 `finalTextFallback` / #862 `finalTextShape` 同一条口径）。四个子键：
//   · `lowBudget`        —— 本轮是否处于低预算门（`remainingRounds <= 2`）；
//   · `request`          —— 走了通道 B（run-state 块追加到请求视图尾部）；
//   · `persist`          —— 走了通道 A（run-state 持久挂到摘要块，仅真折叠轮 `foldedRounds>0`）；
//   · `remainingRounds`  —— 当时的剩余轮数（`effectiveMaxRounds - budgetRounds`）。
// 目的：让复现 #862 的人一眼看出「泄漏轮是不是恰好就是注入轮」。**不改任何注入行为**
// （阈值、内容、轮次逐字不动），判据 3 就是对这条硬约束的对账。
//
// 形状事实（base 2ad95dfa worktree 同脚本实测，非推测）：
//   · 低预算注入是 one-shot（`lowBudgetInjectFired` 一次消费），所以「跑满预算的 run」里
//     带键的轮只有**门第一次打开的那一轮**（`round === maxRounds - 2`），后续低预算轮没有
//     注入 ⇒ 没有键——这正是「缺席 = 没注入」要钉的形状，而不是 bug；
//   · TTL `layers.ttl.triggered` 只把大结果在 payload 层 stub 化，`compacted` 仍是 `false`，
//     **不**产生通道 A；通道 A 要 `folding.context.budgetTokens` 小到真折叠整轮。

const bigTtl = `line: ${"x".repeat(20_000)}`;
const midToolOutput = "payload: ".padEnd(1500, "x");

function msgShape(messages) {
  return messages.map((m) => `${m.role}:${Array.isArray(m.content) ? m.content.map((b) => b?.type ?? typeof b).join("+") : typeof m.content}`);
}

// 四个场景是判据 3 的**对照 fixture**：base（改动前）与 HEAD（改动后）各跑一遍同一条
// fake provider 脚本，下面的期望值逐字取自 **base worktree 2ad95dfa** 的输出
// （探针 = 本文件场景构造的等位脚本，2026-11-18 实测；两边 `behavior_same` 全真）。
async function runScenario(name) {
  const spec = {
    // 跑满预算：maxRounds=4 ⇒ 第 2 轮起 `remainingRounds <= 2`，低预算门打开。
    "low-budget": { shape: "sss", maxRounds: 4 },
    // 预算宽松：maxRounds=8，两轮就 end_turn，全程无折叠 ⇒ 不应有任何注入。
    generous: { shape: "s", maxRounds: 8 },
    // 通道 B（TTL 首折 armed）：大结果被 TTL stub 化并 armed，注入走请求视图尾部。
    "ttl-request": { shape: "BsBs", maxRounds: 8, foldTtl: 2 },
    // 通道 A（持久挂载）：budgetTokens 小到每轮真折叠整轮（foldedRounds>0）。
    "persist-fold": { shape: "ssss", maxRounds: 8, persistFold: true },
  }[name];
  const steps = spec.shape.split("").map((kind, index) => ({
    content: [{
      type: "tool_use",
      id: `call-${index + 1}`,
      name: "scan",
      input: { path: `src/f${index + 1}.js`, big: kind === "B" },
    }],
    stopReason: "tool_use",
  }));
  const provider = createFakeProvider([
    ...steps,
    { content: [{ type: "text", text: "最终结论：完成" }], stopReason: "end_turn" },
  ]);
  const events = [];
  const result = await runDirect({
    provider,
    seed: "scan it",
    executeTool: async ({ input }) => (spec.persistFold ? midToolOutput : (input.big ? bigTtl : "small result")),
    maxRounds: spec.maxRounds,
    stallDetection: false,
    completion: false,
    ...(spec.foldTtl
      ? {
        config: { folding: { toolResultTtl: spec.foldTtl } },
        semanticStateProvider: ({ state }) => ({
          text: "notes: use note_list before note_read",
          version: state.stateVersion,
        }),
      }
      : {}),
    ...(spec.persistFold ? { config: { folding: { context: { budgetTokens: 400 } } } } : {}),
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });
  return {
    result,
    provider,
    roundEnds: events.filter((event) => event?.type === "round_end"),
  };
}

// issue #872（续写真格）：round_start 与 `max_tokens` 续写各注入一次的场景。
// 构造（base→HEAD 同脚本实测稳定，round 3 的 round_end 带 `injections: 2`）：
//   · round1/round2 各一发 `tool_use`（budgetTokens=400 ⇒ 每轮真折叠，攒出可折窗口）；
//   · round3：round_start 的 `compactBeforeRound` 折叠→通道 A 注入（注入 1）；provider 返
//     `max_tokens` + **大文本（无 tool_use）**⇒尾部不 pending ⇒ 续写分支里 `estimateMessageTokens
//     > budgetTokens` 使第二次 `compactBeforeRound` 触发、再折叠→注入 2；续写响应 `end_turn` 收口。
// 关键：带 `tool_use` 的 `max_tokens` 会走 `compaction_deferred`（不折叠）→不会二次注入；
// 必须用无 tool_use 的 max_tokens 文本才能走到续写里的 `compactBeforeRound`。
const contBigText = "truncated reasoning: ".padEnd(2200, "y");
async function runContinuation() {
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "c-1", name: "scan", input: { path: "f1.js" } }], stopReason: "tool_use" },
    { content: [{ type: "tool_use", id: "c-2", name: "scan", input: { path: "f2.js" } }], stopReason: "tool_use" },
    // 前置修复（261201-06）：新口径下 round_start 折叠更狠（保留线 0.5×400=200），只有两预备轮时
    // round_start 已折到保留地板（仅剩 1 轮可折）⇒ 续写分支第二次 `compactBeforeRound` 无可再折 ⇒ 注入次数降为 1。
    // 加一发 `tool_use` 攒足可折窗口，让续写那一折还能再折一轮 ⇒ 同轮双折前置重新成立。
    { content: [{ type: "tool_use", id: "c-3", name: "scan", input: { path: "f3.js" } }], stopReason: "tool_use" },
    { content: [{ type: "text", text: contBigText }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "final" }], stopReason: "end_turn" },
  ]);
  const events = [];
  const result = await runDirect({
    provider,
    seed: "scan it",
    executeTool: async () => midToolOutput,
    maxRounds: 8,
    stallDetection: false,
    completion: false,
    config: { folding: { context: { budgetTokens: 400 } } },
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });
  return {
    result,
    provider,
    events,
    roundEnds: events.filter((event) => event?.type === "round_end"),
  };
}

// 判据 3 的期望值：逐字来自 base 2ad95dfa（改动前）同脚本实测。
const BASE_BEHAVIOR = {
  "low-budget": {
    rounds: 4,
    reason: "end_turn",
    messages: [
      "user:text",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:text",
    ],
  },
  generous: {
    rounds: 2,
    reason: "end_turn",
    messages: [
      "user:text",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:text",
    ],
  },
  "ttl-request": {
    rounds: 5,
    reason: "end_turn",
    messages: [
      "user:text",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:tool_use",
      "user:tool_result",
      "assistant:text",
    ],
  },
  "persist-fold": {
    // 261201-06：预算 400 下新口径按 keepRatio(0.5) 更狠地折（保留线 0.5×400=200），折叠把
    // 上下文压得更紧 ⇒ run 比旧口径提前一轮收口：rounds 5→4（reason / msgShape 不变，注入结构仍成立）。
    rounds: 4,
    reason: "end_turn",
    // issue #1027 迁移：旧形状里首条 user 消息被 prependSummary 插进 2 块文本（摘要 + 恢复提示 + 原文）⇒
    // `text+text+text`；新形状里折叠后消息流只有表（表走 system、不占 user 块）⇒ `text`。
    messages: ["user:text", "assistant:text"],
  },
};

test("判据 1：跑满预算的 run，注入轮的 round_end 带 runStateInject（lowBudget=true、remainingRounds 与 maxRounds-round 对得上、通道至少开一条）", async () => {
  const maxRounds = 4;
  const { roundEnds } = await runScenario("low-budget");
  assert.equal(roundEnds.length, maxRounds, "场景必须真的跑满轮数");
  const injected = roundEnds.filter((event) => "runStateInject" in event);
  // one-shot 消费（`lowBudgetInjectFired`）⇒ 带键的恰是门第一次打开的那轮：round 2（4-2）。
  assert.deepEqual(injected.map((event) => event.round), [2],
    "低预算注入恰一次，且落在 remainingRounds<=2 的首轮（maxRounds-2=2）");
  for (const event of injected) {
    const inject = event.runStateInject;
    assert.equal(inject.lowBudget, true, "本轮必须由低预算门触发");
    assert.equal(inject.remainingRounds, maxRounds - event.round,
      "remainingRounds 必须与 maxRounds - round 对得上");
    assert.equal(typeof inject.request, "boolean");
    assert.equal(typeof inject.persist, "boolean");
    assert.equal(inject.request || inject.persist, true,
      "request / persist 至少一条通道为真（键在场 = 真注入了）");
    // 无折叠 ⇒ 本场景只可能走通道 B；persist 必须为 false（不是缺席，而是布尔假值——
    // 「绝不写 false」说的是**整键**，子键是完整的通道真相）。
    assert.equal(inject.persist, false);
    assert.equal(inject.request, true);
    // issue #872：本场景注入轮无续写 ⇒ 本轮只注入一次，injections 必须为 1。
    assert.equal(inject.injections, 1, "单次注入轮 ⇒ injections=1");
  }
});

test("判据 2：预算宽松的 run，round_end 一律没有 runStateInject 键（缺席=没注入，绝不写 false），其余键集合与改动前逐字相同", async () => {
  const { roundEnds } = await runScenario("generous");
  assert.ok(roundEnds.length >= 2, "场景必须真发出多轮 round_end（否则空转）");
  for (const event of roundEnds) {
    assert.equal("runStateInject" in event, false,
      `round ${event.round}：没注入就不许出现该键（写 false 也违规）`);
    // 键集合对账：与 base 2ad95dfa 上同场景 round_end 的键集合逐字一致（探针实测）。
    // 基线在 issue #1261（评审二轮 finding 2）处 **+1**：追加了每轮的 `budget`。期望集是写死的 ⇒
    // 这条守卫比修前更严：除 `budget` 之外再多一个键，或 `budget` 自己变形，都照样红。
    assert.deepEqual(Object.keys(event),
      ["type", "round", "finalText", "stopReason", "usage", "budget"],
      "老路径的 round_end 键集合 = #835 四键 + type + issue #1261 追加的 budget，不许再多一个字节");
  }
});


// issue #872（续写真格）：同一轮 round_start + `max_tokens` 续写各注入一次 ⇒ round_end 报 injections=2。

