// @ts-check
// issue #1091（评审修复 F1）：动态工具面下，笔记工具面是**派生**状态，必须每轮与声明集同批重算。
//
// 判据：第 N 轮声明集去掉 `note_take`，第 N+1 轮起「noteTools 字段」不再含它（直接断言那个字段，
//   不只看 tools 数组）。观测口是引擎每轮折叠时递给策略的 `compactOptions.noteTools`——它与工具执行
//   上下文（`toolExecutorContext.noteTools` getter）、`toolResultFold` 是**同一个** `let noteToolSurface`
//   绑定（`refreshToolSurfaceForRound` 每轮重算），任一口读到当前值即证明该绑定已不再是启动快照。
//   修复前它是 `const`，永远读到含 note_take 的启动快照 ⇒ 「最后一轮不含」会红。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";

const toolTurn = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const endTurn = (/** @type {string} */ text) => ({ content: [{ type: "text", text }], stopReason: "end_turn" });

const probeDef = {
  name: "probe", scene: "s", description: "A probe tool", exposure: "direct", replay: "safe",
  inputSchema: { type: "object", properties: {}, required: [] },
};
const noteTakeDef = {
  name: "note_take", scene: "s", description: "Take a note", exposure: "direct", replay: "safe",
  inputSchema: { type: "object", properties: {}, required: [] },
};

test("#1091-F1 第 N 轮去掉 note_take 后，后续轮的工具执行/折叠上下文里 noteTools 不含它", async () => {
  // resolver 每轮被 `refreshToolSurfaceForRound` 调一次；F6 后启动那次就是首轮 ⇒ 调用序号 == 当前轮号。
  let observedRound = 0;
  const toolsResolver = () => {
    observedRound += 1;
    const surface = [probeDef];
    if (observedRound <= 2) surface.push(noteTakeDef); // 第 1、2 轮含 note_take，第 3 轮起去掉
    return surface;
  };

  // 包装统计策略：每次折叠捕获它拿到的 noteTools（同一个 let 绑定的读点）。
  const inner = createFoldStatisticalStrategy({ keepRounds: 1 });
  /** @type {Array<{ round: number, noteTools: string[] }>} */
  const captures = [];
  const strategy = {
    shouldCompact: (/** @type {any} */ messages, /** @type {any} */ budgetTokens) => inner.shouldCompact(messages, budgetTokens),
    compact: (/** @type {any} */ messages, /** @type {any} */ options) => {
      captures.push({ round: observedRound, noteTools: [...(options?.noteTools ?? [])] });
      return inner.compact(messages, options);
    },
  };

  const provider = createFakeProvider([
    toolTurn("c1", "probe", {}),
    toolTurn("c2", "probe", {}),
    toolTurn("c3", "probe", {}),
    endTurn("done"),
  ]);

  const result = await runDirect({
    provider,
    tools: toolsResolver,
    executeTool: async (/** @type {any} */ call) => `probe:${call?.context?.round}`,
    capabilities: { ports: { strategy } },
    config: {
      run: { maxRounds: 6, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "start ".repeat(200) },
      metadata: { modelMetadata: { contextWindowTokens: 32000, maxOutputTokens: 1024 } },
      // 小预算 ⇒ 几乎每轮都折一次，确保第 3 轮及以后有折叠观测。
      folding: { context: { budgetTokens: 220 } },
    },
  });
  assert.equal(result.termination?.reason, "end_turn", "脚本四发必须跑完");
  assert.ok(captures.length >= 2, `需要至少两次折叠观测，实际 ${captures.length}`);

  // 直接断言 noteTools **字段**（不是 tools 数组）：早期轮含 note_take，去掉后不含。
  assert.ok(captures[0].noteTools.includes("note_take"),
    `早期轮 noteTools 必须含 note_take，实际：${JSON.stringify(captures[0].noteTools)}`);
  assert.ok(captures.at(-1).round >= 3, `必须有第 3 轮及以后的折叠观测，实际最后一轮：${captures.at(-1).round}`);
  assert.ok(!captures.at(-1).noteTools.includes("note_take"),
    `去掉后 noteTools 必须不含 note_take（否则就是陈旧的启动快照），实际最后一轮：${JSON.stringify(captures.at(-1).noteTools)}`);
  // 反向钉住「陈旧」：若读的是启动快照，每次折叠捕获的 noteTools 会一模一样恒含 note_take。
  assert.notDeepEqual(captures[0].noteTools, captures.at(-1).noteTools, "noteTools 必须随轮变化（不是启动快照）");
});
