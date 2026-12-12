// @ts-check
// issue #1091 M1（引擎缝）：`runToolLoop({ tools })` 接受**数组**或 **`() => ToolSchema[]`**；函数形态
// 在**每轮开始前**解析一次，且 `toolDefinitionTokens` 与派生 `budgetTokens`、窗口硬上限校验**每轮**基于
// 当轮解析出的工具集重算（装载 deferred 工具后预算不许继续用启动时那份旧值）。
//
// 判据（逐格对应工单 M1 的验收清单）：
//   T1 第 N 轮把工具集换成别的 ⇒ 第 N+1 轮的请求里是**新集**（同一轮内的多个调用对着同一份声明，
//      这是既有请求形状的结构性限制，本切片不试图绕过）；
//   T2 `toolDefinitionTokens` 随集变化（前后值必须不同），且**派生预算跟着重算**：逐字断言
//      `budget₂ = budget₁ − (tokens₂ − tokens₁)`。观测点是折叠策略每轮收到的 `budgetTokens`
//      （`shouldCompact(messages, budgetTokens)` 每轮都被调一次，就是 `compactBeforeRound` 的判据口）；
//   T3 数组形态（不传函数、不换集）逐字不变：请求里的 `tools` 与传入数组 deepEqual，`replay` 不出网，
//      且两轮预算相等（没有换集 ⇒ 没有重算差）；
//   T4 窗口硬上限用**当轮**值：第 1 轮刚好装得下的显式预算，装载之后第 2 轮装不下 ⇒ `invalid_budget`，
//      文案里的工具项是**新集**那个数；
//   T5 函数返回非数组 ⇒ 明确 `TypeError`，不静默当成空工具面。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect, directError } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { estimateToolDefinitionTokens } from "../src/tokens.js";

const text = (/** @type {string} */ value) => ({ type: "text", text: value });
const endTurn = (/** @type {string} */ value) => ({ content: [text(value)], stopReason: "end_turn" });
const toolTurn = (/** @type {string} */ id, /** @type {string} */ name) => ({
  content: [{ type: "tool_use", id, name, input: {} }],
  stopReason: "tool_use",
});

// 两个形状不同的工具：`beta` 的描述与 schema 明显更长 ⇒ 装进声明集后 `toolDefinitionTokens` 必然变大。
const ALPHA = Object.freeze({
  name: "alpha",
  description: "alpha tool",
  inputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
  replay: "unsafe",
});
const BETA = Object.freeze({
  name: "beta",
  description: "beta tool: a considerably longer description so the tool-definition token estimate moves",
  inputSchema: { type: "object", properties: { b: { type: "string" }, c: { type: "number" } }, required: ["b", "c"] },
  replay: "safe",
});

/**
 * 记录型折叠策略：每轮把引擎递给折叠判据的 `budgetTokens` 记下来，并且**永不真折**
 * （`shouldCompact` 返回 false ⇒ 本文件测的是「判据收到的是不是当轮预算」，不是折叠本身）。
 */
function createRecordingStrategy() {
  /** @type {Array<number|undefined>} */
  const budgets = [];
  return {
    name: "1091-m1-recording-strategy",
    budgets,
    async shouldCompact(_messages, budgetTokens) {
      budgets.push(budgetTokens);
      return false;
    },
    async compact(messages) {
      return { messages, compacted: false, foldedRounds: 0 };
    },
  };
}

/** @param {any[]} tools */
const namesOf = (tools) => (Array.isArray(tools) ? tools.map((tool) => tool?.name) : tools);

/**
 * 一轮 `tool_use` + 一轮 `end_turn` 的最小 run；`tools` 可以是数组或函数（本文件的自变量）。
 * @param {{ tools: any, executeTool?: (options: any) => Promise<any>, metadata?: object, budgetTokens?: number }} options
 */
function makeRun({ tools, executeTool, metadata, budgetTokens }) {
  const folding = {};
  if (budgetTokens !== undefined) folding.budgetTokens = budgetTokens;
  const strategy = createRecordingStrategy();
  const provider = createFakeProvider([toolTurn("c1", "alpha"), endTurn("终稿")]);
  const options = {
    provider,
    tools,
    executeTool: executeTool ?? (async () => "ok"),
    capabilities: { ports: { strategy } },
    store: createMemoryTranscriptStore(),
    runId: "1091-m1",
    config: {
      run: { maxRounds: 2, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "干活" },
      ...(metadata ? { metadata: { modelMetadata: metadata } } : {}),
      ...(Object.keys(folding).length === 0 ? {} : { folding: { context: folding } }),
    },
  };
  return { options, provider, strategy };
}

const METADATA = Object.freeze({ contextWindowTokens: 32000, maxOutputTokens: 1024 });

// ── T1 + T2：换集 ⇒ 下一轮请求里是新集；工具项与派生预算每轮重算 ─────────────────────────
test("#1091-M1 第 1 轮只有 alpha，装载后第 2 轮请求里是 alpha+beta，且预算按当轮工具集重算", async () => {
  /** @type {any[]} */
  const loaded = [];
  const { options, provider, strategy } = makeRun({
    tools: () => [ALPHA, ...loaded],
    executeTool: async (/** @type {any} */ call) => {
      // 「装载」发生在第 1 轮的工具执行期：本轮声明集不变，**下一轮**才看得见 beta。
      loaded.push(BETA);
      return `ran:${call.name}`;
    },
    metadata: METADATA,
  });

  const result = await runDirect(options);
  assert.equal(result.termination?.reason, "end_turn", "两轮的脚本必须正常收尾");
  assert.equal(provider.requests.length, 2);

  // T1：请求里的声明集。
  assert.deepEqual(namesOf(provider.requests[0].tools), ["alpha"], "第 1 轮只声明 alpha");
  assert.deepEqual(namesOf(provider.requests[1].tools), ["alpha", "beta"], "第 2 轮必须带上新装载的 beta");

  // T2：工具项前后值必须不同（这就是「装载后预算不许沿用启动值」的那个数）。
  const tokensBefore = estimateToolDefinitionTokens(provider.requests[0].tools);
  const tokensAfter = estimateToolDefinitionTokens(provider.requests[1].tools);
  assert.ok(tokensAfter > tokensBefore, `工具项必须随集变大：${tokensBefore} -> ${tokensAfter}`);

  // T2：派生预算每轮重算，且**只**按工具项的差变化（折叠判据收到的就是当轮那份）。
  assert.equal(strategy.budgets.length, 2, "折叠判据每轮各收到一次预算");
  assert.equal(
    strategy.budgets[1],
    /** @type {number} */ (strategy.budgets[0]) - (tokensAfter - tokensBefore),
    "budget₂ = budget₁ − (tokens₂ − tokens₁)：装载后预算必须按当轮工具集重算",
  );
});

// ── T3：数组形态逐字不变（向后兼容）────────────────────────────────────────────────────
test("#1091-M1 数组形态（不换集）零行为变化：请求里的 tools 与传入数组等形、两轮预算相同", async () => {
  const plain = [{
    name: "gamma",
    description: "gamma tool",
    inputSchema: { type: "object", properties: { g: { type: "string" } }, required: ["g"] },
  }];
  const { options, provider, strategy } = makeRun({ tools: plain, metadata: METADATA });

  await runDirect(options);
  assert.deepEqual(provider.requests[0].tools, [plain[0]], "数组形态：请求里的声明集与宿主给的逐字一致");
  assert.deepEqual(namesOf(provider.requests[1].tools), ["gamma"]);
  assert.equal(
    estimateToolDefinitionTokens(provider.requests[0].tools),
    estimateToolDefinitionTokens(provider.requests[1].tools),
    "没换集 ⇒ 工具项不变",
  );
  assert.deepEqual(strategy.budgets, [strategy.budgets[0], strategy.budgets[0]], "没换集 ⇒ 预算不动");
});

test("#1091-M1 函数形态下 replay 仍被剥掉（不出网），且声明里带 replay 不报错", async () => {
  const { options, provider } = makeRun({ tools: () => [ALPHA, BETA], metadata: METADATA });
  await runDirect(options);
  assert.deepEqual(provider.requests[0].tools, [
    { name: "alpha", description: "alpha tool", inputSchema: ALPHA.inputSchema },
    { name: "beta", description: BETA.description, inputSchema: BETA.inputSchema },
  ], "剥完 replay 后剩下的形状必须与宿主声明逐字一致");
  for (const request of provider.requests) {
    for (const tool of request.tools ?? []) {
      assert.ok(!("replay" in tool), `replay 是引擎侧元数据，不得出网：${JSON.stringify(tool)}`);
    }
  }
});

// ── T4：窗口硬上限用当轮值 ────────────────────────────────────────────────────────────
test("#1091-M1 显式预算在第 1 轮刚好装得下、装载后第 2 轮装不下 ⇒ invalid_budget（文案用新集的数）", async () => {
  const windowTokens = 2048;
  const outputTokens = 1024;
  const tokensWithAlpha = estimateToolDefinitionTokens([ALPHA]);
  const tokensWithBeta = estimateToolDefinitionTokens([ALPHA, BETA]);
  // 硬上限 = 窗口 − 输出预留 − 工具项：把预算声明成**第 1 轮刚好等于上限**，装载 beta 后上限变小 ⇒
  // 同一个声明值在第 2 轮越线。
  const declaredBudget = windowTokens - outputTokens - tokensWithAlpha;
  assert.ok(declaredBudget > 0 && tokensWithBeta > tokensWithAlpha, "前置：两个数必须可分辨");

  /** @type {any[]} */
  const loaded = [];
  const { options, provider } = makeRun({
    tools: () => [ALPHA, ...loaded],
    executeTool: async () => {
      loaded.push(BETA);
      return "ok";
    },
    metadata: { contextWindowTokens: windowTokens, maxOutputTokens: outputTokens },
    budgetTokens: declaredBudget,
  });

  const error = await directError(options);
  assert.equal(error?.code, "invalid_budget", `第 2 轮必须按当轮工具集拒掉，实际：${error?.code} / ${error?.message}`);
  assert.match(String(error?.message), new RegExp(`tool definitions ${tokensWithBeta}\\)`), "文案里的工具项必须是新集那个数");
  assert.equal(provider.requests.length, 1, "越线发生在第 2 轮请求发出之前，不能先烧一发");
});

// ── T5：函数返回非数组 ⇒ 明确拒绝 ──────────────────────────────────────────────────────
test("#1091-M1 tools() 返回非数组 ⇒ TypeError（不静默当成空工具面）", async () => {
  const error = await directError(makeRun({ tools: () => undefined, metadata: METADATA }).options);
  assert.ok(error instanceof TypeError, `必须是 TypeError，实际：${error}`);
  assert.match(String(error?.message), /tools\(\) must return an array of tool definitions/u);
});
