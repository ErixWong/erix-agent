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
import { createToolSurface } from "../src/loop/tool-surface.js";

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

// —— issue #1205：`recallToolSurface` 与 `noteToolSurface` 同批派生（同 #1091-F1 口径）——
// 这里直接单测 `createToolSurface`：观测口就是那一格本身（`toolResultFold` getter 读的就是它）。
// 变异自检：删掉 `deriveFrom` 里 `state.recallToolSurface = recallToolNamesOnSurface(declared)` 那一行
// ⇒ 它恒为启动快照（第 3 轮仍含 recall_read）⇒ 下面「第 3 轮不含」变红。
const recallReadDef = {
  name: "recall_read", scene: "s", description: "Read the ledger", exposure: "direct", replay: "safe",
  inputSchema: { type: "object", properties: {}, required: [] },
};
const recallAskDef = {
  name: "recall_ask", scene: "s", description: "Ask the ledger", exposure: "direct", replay: "safe",
  inputSchema: { type: "object", properties: {}, required: [] },
};

test("#1205 recallToolSurface 随声明集每轮重算（去掉 recall_read 后不再含它，recall_ask 仍在）", () => {
  // resolver 每轮被 `refreshForRound` 调一次；#1091-F6 后启动那次就是首轮 ⇒ 调用序号 == 当前轮号。
  let observedRound = 0;
  const toolsResolver = () => {
    observedRound += 1;
    const surface = [probeDef, noteTakeDef, recallAskDef];
    if (observedRound <= 2) surface.push(recallReadDef); // 第 1、2 轮含 recall_read，第 3 轮起去掉
    return surface;
  };

  const surface = createToolSurface({ tools: toolsResolver, metadata: () => ({}) });
  // 启动快照 = 首轮那一份（F6）：首轮 `refreshForRound(1)` 直接复用，不再调 resolver。
  assert.deepEqual([...surface.recallToolSurface].sort(), ["recall_ask", "recall_read"],
    `首轮必须含两个 recall 工具，实际：${JSON.stringify(surface.recallToolSurface)}`);
  assert.equal(observedRound, 1, "首轮不得重复解析（F6 同轮去重）");
  assert.equal(surface.refreshForRound(1), false, "同轮刷新必须返回 false");

  surface.refreshForRound(2);
  assert.ok(surface.recallToolSurface.includes("recall_read"),
    `第 2 轮仍声明了 recall_read，必须含：${JSON.stringify(surface.recallToolSurface)}`);

  surface.refreshForRound(3);
  assert.deepEqual(surface.recallToolSurface, ["recall_ask"],
    `第 3 轮去掉 recall_read 后必须只剩 recall_ask（否则是陈旧的启动快照），实际：${JSON.stringify(surface.recallToolSurface)}`);
  // 同批重算：同一格里的笔记族仍与声明集同源（只是旁验，主口径在 #1091-F1 那一条）。
  assert.deepEqual(surface.noteToolSurface, ["note_take"]);
});

// —— issue #1205：`orchestrator.baseToolContext` 的 `recallTools` getter 真的接到了 `recall_ask` 拿得到的
// **工具执行上下文**（而非只到 `toolSurface` 那一格）。口径同 #1091-F1：第 N 轮声明集去掉 `recall_read` 后，
// 第 N+1 轮起工具 `call.context.recallTools` 不再含它（否则是烘了启动快照 / getter 根本没接）。
// 变异自检：删掉 `baseToolContext` 里的 `get recallTools()` ⇒ `call.context.recallTools` 恒为 undefined ⇒ 首条「首轮含」红；
// 或把它烘成启动快照（非 getter）⇒ 第 3 轮仍含 recall_read ⇒ 反向断言红。
test("#1205 baseToolContext.recallTools getter 接到工具执行上下文（随声明集每轮重算，非启动快照）", async () => {
  let observedRound = 0;
  const toolsResolver = () => {
    observedRound += 1;
    const surface = [probeDef];
    if (observedRound <= 2) surface.push(recallReadDef); // 第 1、2 轮含 recall_read，第 3 轮起去掉
    return surface;
  };
  /** @type {Array<{ round: unknown, recallTools: string[] | undefined }>}
   */
  const seen = [];
  const provider = createFakeProvider([
    toolTurn("c1", "probe", {}),
    toolTurn("c2", "probe", {}),
    toolTurn("c3", "probe", {}),
    endTurn("done"),
  ]);
  const result = await runDirect({
    provider,
    tools: toolsResolver,
    executeTool: async (/** @type {any} */ call) => {
      const rt = call?.context?.recallTools;
      seen.push({ round: call?.context?.round, recallTools: Array.isArray(rt) ? [...rt] : undefined });
      return `probe:${call?.context?.round}`;
    },
    config: {
      run: { maxRounds: 6, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "go" },
      metadata: { modelMetadata: { contextWindowTokens: 32000, maxOutputTokens: 1024 } },
    },
  });
  assert.equal(result.termination?.reason, "end_turn", "脚本四发必须跑完");
  assert.ok(seen.length >= 3, `需要至少 3 次工具调用观测，实际 ${seen.length}`);
  // 早期轮：getter 现取当前 recall 面 ⇒ 含 recall_read。
  assert.ok(seen[0].recallTools?.includes("recall_read"),
    `首轮 context.recallTools 必须含 recall_read，实际：${JSON.stringify(seen[0])}`);
  // 去掉后：必须不再含（否则 getter 烘了启动快照 / 根本没接到工具执行上下文）。
  const late = seen.find((s) => Number(s.round) >= 3);
  assert.ok(late, `必须有第 3 轮及以后的工具调用观测：${JSON.stringify(seen)}`);
  assert.ok(!late.recallTools?.includes("recall_read"),
    `去掉 recall_read 后 context.recallTools 必须不含它（非启动快照），实际第${late.round}轮：${JSON.stringify(late.recallTools)}`);
  // 反向钉住「陈旧」：若烘的是启动快照，每次观测的 recallTools 会恒含 recall_read。
  assert.notDeepEqual(seen[0].recallTools, late.recallTools, "context.recallTools 必须随轮变化（不是启动快照）");
});
