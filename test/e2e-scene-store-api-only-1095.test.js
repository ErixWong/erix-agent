// @ts-check
// issue #1095（M4）：**本单最重要的判据**——store 是「分配层」：只有 selected 的场景进工具面，
// 没选中的场景**一个工具都不漏**（既不进 request.tools，也不进 tool_search 的 deferred 索引）。
// 且这是 store 的分配决定的，不是某处硬编码排除——反面对照把 fs 也选上，文件工具立刻出现。
//
// 判据：
//   E1 selected=["api_billing"] ⇒ **每一轮** request.tools 名字集合精确等于 api_billing 那 3 个、长度 3，
//      不含 readFile/writeFile/edit/tree/glob/sqlite_query；tool_search 的 deferred 索引（getDeferred
//      的来源 = surface.deferred()）里也没有 fs 的工具；
//   E2 反面对照 selected=["api_billing","fs"] ⇒ 文件工具出现（证明不是硬编码排除）；
//   E3 一个 api_billing 工具能真被调用并回写（面不只是声明，executeTool 接得上）。
//
// 离线：createFakeProvider 脚本化，零真实 LLM、不写盘、不碰 ~/.erix。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createSceneStore } from "../src/tools/scene-store.js";
import { createSceneSurface } from "../src/tools/scene-surface.js";
import { createScene } from "../src/tools/scene.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";
import { createToolSearchTool } from "../src/tools/tool-search.js";

const text = (/** @type {string} */ v) => ({ type: "text", text: v });
const endTurn = (/** @type {string} */ v) => ({ content: [text(v)], stopReason: "end_turn" });
const toolTurn = (/** @type {string} */ id, /** @type {string} */ name) => ({
  content: [{ type: "tool_use", id, name, input: {} }],
  stopReason: "tool_use",
});

/** 反转验证时把这一行改成 ["api_billing", "fs"]，E1 必须变红（验完改回 ["api_billing"]）。 */
const ISOLATION_SELECTED = ["api_billing"];

const API_BILLING_NAMES = ["queryInvoice", "issueRefund", "listPlans"];
const FS_NAMES = ["readFile", "writeFile", "edit", "tree", "glob"];
const NEVER = [...FS_NAMES, "sqlite_query"];

function simpleTool(/** @type {string} */ name) {
  return { name, description: `${name} 工具`, inputSchema: { type: "object" }, execute: () => `ran:${name}` };
}

function makeStore() {
  const store = createSceneStore();
  store.register(createScene({
    id: "api_billing",
    summary: "计费 API",
    tools: API_BILLING_NAMES.map(simpleTool), // 3 个 direct 工具
  }));
  store.register(createScene({
    id: "fs",
    summary: "文件读写",
    tools: FS_NAMES.map(simpleTool),
  }));
  return store;
}

/** @param {string[]} selected @param {any[]} script */
function runSceneRun(selected, script) {
  const store = makeStore();
  const loadState = createToolLoadState();
  const surface = createSceneSurface({ store, selected, loadState });
  const provider = createFakeProvider(script);
  const options = {
    provider,
    // 每轮重算：宿主把 surface.tools 作为函数交给 runToolLoop（引擎每轮开始前解析一次）。
    tools: () => surface.tools(),
    // runToolLoop 用结构化单对象调 executeTool；surface.executeTool 直接吃这个形态。
    executeTool: surface.executeTool,
    capabilities: { ports: {} },
    store: createMemoryTranscriptStore(),
    runId: "1095-m4",
    config: {
      run: { maxRounds: 3, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "干活" },
      metadata: { modelMetadata: { contextWindowTokens: 32000, maxOutputTokens: 1024 } },
    },
  };
  return { options, provider, store, surface, loadState };
}

const namesIn = (/** @type {any} */ tools) => (Array.isArray(tools) ? tools.map((t) => t?.name) : []);

test("E1 selected=[api_billing] ⇒ 每一轮 request.tools 精确是那 3 个，不含 fs/sqlite_query，tool_search 索引也无 fs", async () => {
  // 一轮调一个 api_billing 工具，再收尾 ⇒ 两个请求，覆盖「每一轮」。
  const { options, provider, surface } = runSceneRun(ISOLATION_SELECTED, [toolTurn("c1", "queryInvoice"), endTurn("终稿")]);
  const result = await runDirect(options);
  assert.equal(result.termination?.reason, "end_turn", "脚本必须正常收尾");
  assert.ok(provider.requests.length >= 2, "至少两轮，才能证『每一轮』");

  for (const [round, request] of provider.requests.entries()) {
    const names = namesIn(request.tools);
    assert.deepEqual([...names].sort(), [...API_BILLING_NAMES].sort(), `第 ${round + 1} 轮声明集必须精确等于 api_billing 三个`);
    assert.equal(names.length, 3, `第 ${round + 1} 轮长度必须为 3`);
    for (const forbidden of NEVER) {
      assert.equal(names.includes(forbidden), false, `第 ${round + 1} 轮不得含 ${forbidden}`);
    }
  }

  // tool_search 的 deferred 索引来源（getDeferred）里也不许有 fs 的工具。
  const search = createToolSearchTool({
    getDeferred: () => surface.deferred(),
    getLoaded: () => new Set(),
    load: () => [],
  });
  assert.ok(search.definitions.some((/** @type {any} */ d) => d.name === "tool_search"), "tool_search 构造成功");
  const deferredNames = namesIn(surface.deferred());
  for (const forbidden of FS_NAMES) {
    assert.equal(deferredNames.includes(forbidden), false, `deferred 索引不得含 fs 工具 ${forbidden}`);
  }
});

test("E2 反面对照 selected=[api_billing,fs] ⇒ 文件工具出现（不是硬编码排除）", async () => {
  const { options, provider } = runSceneRun(["api_billing", "fs"], [toolTurn("c1", "queryInvoice"), endTurn("终稿")]);
  await runDirect(options);
  const names = namesIn(provider.requests[0].tools);
  for (const fsTool of FS_NAMES) {
    assert.ok(names.includes(fsTool), `selected 含 fs ⇒ 文件工具 ${fsTool} 必须出现在声明集`);
  }
  for (const apiTool of API_BILLING_NAMES) {
    assert.ok(names.includes(apiTool));
  }
  assert.equal(names.length, 8, "3 个 api + 5 个 fs");
});

test("E3 api_billing 工具真被执行（executeTool 接得上，面不只是声明）", async () => {
  /** @type {string[]} */
  const ranNames = [];
  const store = makeStore();
  const loadState = createToolLoadState();
  const surface = createSceneSurface({ store, selected: ["api_billing"], loadState });
  const provider = createFakeProvider([toolTurn("c1", "issueRefund"), endTurn("终稿")]);
  const result = await runDirect({
    provider,
    tools: () => surface.tools(),
    executeTool: async (/** @type {any} */ call) => {
      const out = await surface.executeTool(call);
      ranNames.push(call.name);
      return out;
    },
    capabilities: { ports: {} },
    store: createMemoryTranscriptStore(),
    runId: "1095-m4-e3",
    config: {
      run: { maxRounds: 3, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "干活" },
      metadata: { modelMetadata: { contextWindowTokens: 32000, maxOutputTokens: 1024 } },
    },
  });
  assert.equal(result.termination?.reason, "end_turn");
  assert.deepEqual(ranNames, ["issueRefund"], "声明的工具要真能跑");
});
