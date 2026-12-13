// @ts-check
// issue #1095（M4）：**本单最重要的判据**——store 是「分配层」：只有 selected 的场景进工具面，
// 没选中的场景**一个工具都不漏**（既不进 request.tools，也不进 scene_tools 的 deferred 索引）。
// 且这是 store 的分配决定的，不是某处硬编码排除——反面对照把 fs 也选上，文件工具立刻出现。
//
// 判据：
//   E1 selected=["api_billing"] ⇒ **每一轮** request.tools 名字集合精确等于 api_billing 那 3 个、长度 3，
//      不含 readFile/writeFile/edit/tree/glob/sqlite_query；scene_tools 的 deferred 索引（getDeferred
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
import { createSceneToolsTool } from "../src/tools/scene-tools.js";

const text = (/** @type {string} */ v) => ({ type: "text", text: v });
const endTurn = (/** @type {string} */ v) => ({ content: [text(v)], stopReason: "end_turn" });
const toolTurn = (/** @type {string} */ id, /** @type {string} */ name) => ({
  content: [{ type: "tool_use", id, name, input: {} }],
  stopReason: "tool_use",
});

/** 反转验证时把这一行改成 ["api_billing", "fs"]，E1 必须变红（验完改回 ["api_billing"]）。 */
const ISOLATION_SELECTED = ["api_billing"];

const API_BILLING_NAMES = ["queryInvoice", "issueRefund", "listPlans"];
// F2：fs 里至少一个工具标 `exposure: "deferred"`（这里用 glob），让它在 selected 不含 fs 时
// 既不进声明集、也不进 scene_tools 的 deferred 索引；selected 含 fs 时它是 deferred、要靠 scene_tools 装载。
const FS_DIRECT_NAMES = ["readFile", "writeFile", "edit", "tree"];
const FS_DEFERRED_NAME = "glob";
const FS_NAMES = [...FS_DIRECT_NAMES, FS_DEFERRED_NAME];
const NEVER = [...FS_NAMES, "sqlite_query"];

/** @param {string} name @param {"deferred"|undefined} [exposure] */
function simpleTool(name, exposure) {
  const base = { name, description: `${name} 工具`, inputSchema: { type: "object" }, execute: () => `ran:${name}` };
  return exposure ? { ...base, exposure } : base;
}

function makeStore() {
  const store = createSceneStore();
  store.register(createScene({
    id: "api_billing",
    summary: "计费 API",
    tools: API_BILLING_NAMES.map((n) => simpleTool(n)), // 3 个 direct 工具
  }));
  store.register(createScene({
    id: "fs",
    summary: "文件读写",
    // glob 是 deferred：selected 不含 fs 时它不进 deferred 索引；含 fs 时它是 deferred、被 scene_tools 装载。
    tools: [...FS_DIRECT_NAMES.map((n) => simpleTool(n)), simpleTool(FS_DEFERRED_NAME, "deferred")],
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

test("E1 selected=[api_billing] ⇒ 每一轮 request.tools 精确是那 3 个，不含 fs/sqlite_query，scene_tools 索引也无 fs", async () => {
  // 一轮调一个 api_billing 工具，再收尾 ⇒ 两个请求，覆盖「每一轮」。
  const { options, provider, surface, loadState } = runSceneRun(ISOLATION_SELECTED, [toolTurn("c1", "queryInvoice"), endTurn("终稿")]);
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

  // F2：fs 未选中 ⇒ 它的 deferred 工具 glob 根本不在 deferred 索引里。
  const deferredNames = namesIn(surface.deferred());
  for (const forbidden of FS_NAMES) {
    assert.equal(deferredNames.includes(forbidden), false, `deferred 索引不得含 fs 工具 ${forbidden}`);
  }

  // **真的调用** scene_tools（不只造完就算）：接到当前 surface.deferredByScene() + 真 loadState，执行一次。
  const search = createSceneToolsTool({
    getDeferredByScene: () => surface.deferredByScene(),
    getLoaded: () => loadState.loaded,
    load: (/** @type {string[]} */ names) => loadState.load(names),
  });
  assert.ok(search.definitions.some((/** @type {any} */ d) => d.name === "scene_tools"), "scene_tools 构造成功");
  const hit = await search.executeTool("scene_tools", { scene: "fs" }, {});
  const text = String(hit?.content ?? hit);
  // fs 未选中 ⇒ 它不在 deferredByScene 里 ⇒ “fs” 是未知 id：明确报错并列可用 id（不静默）。
  assert.match(text, /Unknown scene id: fs/u, `fs 未选中 ⇒ scene_tools 应报未知 id，实际：${text}`);
  assert.equal(text.includes(FS_DEFERRED_NAME + " —"), false, `返回不得列出 glob 行：${text}`);
  assert.deepEqual(hit?.details?.loaded ?? [], [], "未知 id 不得装载任何工具");
  assert.equal(loadState.loaded.has(FS_DEFERRED_NAME), false, "loadState.loaded 不得含 glob");
});

test("E2 反面对照 selected=[api_billing,fs] ⇒ 文件工具出现（不是硬编码排除）、glob 靠 scene_tools 装载", async () => {
  const { options, provider, surface, loadState } = runSceneRun(["api_billing", "fs"], [toolTurn("c1", "queryInvoice"), endTurn("终稿")]);
  await runDirect(options);
  const names = namesIn(provider.requests[0].tools);
  // 4 个 direct fs 工具出现（证明不是硬编码排除）；glob 是 deferred，首轮未装载 ⇒ 不在声明集。
  for (const fsTool of FS_DIRECT_NAMES) {
    assert.ok(names.includes(fsTool), `selected 含 fs ⇒ direct 文件工具 ${fsTool} 必须出现在声明集`);
  }
  assert.equal(names.includes(FS_DEFERRED_NAME), false, "glob 是 deferred，首轮未装载 ⇒ 不在声明集");
  for (const apiTool of API_BILLING_NAMES) {
    assert.ok(names.includes(apiTool));
  }
  assert.equal(names.length, 7, "3 个 api + 4 个 fs direct（glob 未装载）");

  // 反面对照：fs 选中 ⇒ glob 在 deferredByScene 的 "fs" 下，scene_tools 按 id 展开并装载。
  assert.ok(namesIn(surface.deferred()).includes(FS_DEFERRED_NAME), "fs 选中 ⇒ glob 进 deferred 索引");
  const search = createSceneToolsTool({
    getDeferredByScene: () => surface.deferredByScene(),
    getLoaded: () => loadState.loaded,
    load: (/** @type {string[]} */ n) => loadState.load(n),
  });
  const hit = await search.executeTool("scene_tools", { scene: "fs" }, {});
  const text = String(hit?.content ?? hit);
  assert.match(text, /Loaded 1 tool\(s\) from scene\(s\): fs/u, `scene_tools 应装载 glob，实际：${text}`);
  assert.ok(text.includes(FS_DEFERRED_NAME + " —"), `返回应列出 glob 行：${text}`);
  assert.deepEqual(hit?.details?.loaded, [FS_DEFERRED_NAME], "details.loaded 是 glob");
  assert.equal(loadState.loaded.has(FS_DEFERRED_NAME), true, "scene_tools 已把 glob 写进 loadState.loaded");
  assert.ok(namesIn(surface.tools()).includes(FS_DEFERRED_NAME), "装载后 tools() 出现 glob");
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
