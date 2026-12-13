// @ts-check
// issue #1099（M3）：`scene_tools` 的离线脚本化 e2e，用真机那个任务当判据（中文描述的 deferred 工具，
// 英文关键词搜不动 → 一次按场景 id 展开就全出来）。三个场景：stats(5) / strings(4) / net(4，诱饵)。
// 判据：
//   · 首轮 request.tools 不含 stats_*/strings_*/net_*，但含 scene_tools；
//   · **一次** scene_tools({scene:["stats","strings"]}) ⇒ 下一轮 9 个工具全出现（不再需要关键词）；
//   · net_* 从头到尾零出现（诱饵场景没被 id 命中，就绝不该漏进声明集）；
//   · 未知 id ⇒ 错误里列出 stats / strings / net。
// 把实现退回「按关键词搜」时本测试必须红（M3 反转验证）。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createScene } from "../src/tools/scene.js";
import { createSceneStore } from "../src/tools/scene-store.js";
import { createSceneSurface } from "../src/tools/scene-surface.js";
import { createSceneToolsTool } from "../src/tools/scene-tools.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";

const text = (/** @type {string} */ v) => ({ type: "text", text: v });
const endTurn = (/** @type {string} */ v) => ({ content: [text(v)], stopReason: "end_turn" });
const useTool = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const namesIn = (/** @type {any} */ tools) => (Array.isArray(tools) ? tools.map((t) => t?.name) : []);

const STATS = ["stats_mean", "stats_median", "stats_stddev", "stats_var", "stats_corr"];
const STRINGS = ["str_trim", "str_upper", "str_lower", "str_split"];
const NET = ["net_fetch", "net_get", "net_post", "net_head"];

/** 一个全 deferred 的场景。 */
function sceneOf(/** @type {string} */ id, /** @type {string} */ summary, /** @type {string[]} */ names, /** @type {(name:string)=>string} */ desc) {
  return createScene({
    id,
    summary,
    tools: names.map((name) => ({
      name,
      description: desc(name),
      exposure: "deferred",
      replay: "safe",
      inputSchema: { type: "object", properties: {}, required: [] },
      execute: () => `ran:${name}`,
    })),
  });
}

/** 装配：cli(direct exec) + stats/strings/net(全 deferred) + scene_tools。 */
function assemble() {
  const store = createSceneStore();
  store.register(createScene({
    id: "cli",
    summary: "内置",
    tools: [{ name: "exec", description: "执行命令", inputSchema: { type: "object" }, execute: () => "ran:exec" }],
  }));
  // stats_stddev 用中文描述——正是真机里英文关键词搜不动的那个工具。
  store.register(sceneOf("stats", "统计", STATS, (n) => (n === "stats_stddev" ? "计算一组数的标准差" : `统计工具 ${n}`)));
  store.register(sceneOf("strings", "字符串处理", STRINGS, (n) => `字符串工具 ${n}`));
  store.register(sceneOf("net", "网络（诱饵，本次不该被装载）", NET, (n) => `网络工具 ${n}`));
  const loadState = createToolLoadState();
  /** @type {any} */
  let surface;
  store.register(createSceneToolsTool({
    getDeferredByScene: () => surface.deferredByScene(),
    getLoaded: () => loadState.loaded,
    load: (/** @type {string[]} */ names) => loadState.load(names),
  }));
  const selected = ["cli", "stats", "strings", "net", "scene_tools"];
  surface = createSceneSurface({ store, selected, loadState });
  return { surface, loadState };
}

test("#1099-M3 e2e：一次 scene_tools 按 id 展开 stats+strings ⇒ 次轮 9 个全出现、net 零出现", async () => {
  const { surface, loadState } = assemble();
  const provider = createFakeProvider([
    useTool("t1", "scene_tools", { scene: ["stats", "strings"] }),
    endTurn("已装载"),
  ]);
  const result = await runDirect({
    provider,
    tools: () => surface.tools(),
    executeTool: surface.executeTool,
    capabilities: { ports: {} },
    store: createMemoryTranscriptStore(),
    runId: "1099-m3-expand",
    config: {
      run: { maxRounds: 5, completion: false, reflection: false, stallDetection: false },
      input: { system: "固定前缀。", wrapup: false },
    },
    seed: "统计和字符串工具都用得上，帮我装载。",
  });
  assert.equal(result.termination?.reason, "end_turn", "脚本必须正常收尾");

  // —— 首轮：不含任何 deferred 工具，但含 direct 的 exec 与 scene_tools。
  const firstNames = namesIn(provider.requests[0].tools);
  for (const name of [...STATS, ...STRINGS, ...NET]) {
    assert.equal(firstNames.includes(name), false, `首轮不得含 deferred ${name}，实际 ${firstNames}`);
  }
  assert.ok(firstNames.includes("exec"), "首轮含 direct exec");
  assert.ok(firstNames.includes("scene_tools"), "首轮含 scene_tools");

  // —— 装载事实：loadState 精确是那 9 个，net 一个都没进。
  assert.deepEqual([...loadState.loaded].sort(), [...STATS, ...STRINGS].sort(), "装载集 = stats+strings 共 9 个");
  for (const name of NET) {
    assert.equal(loadState.loaded.has(name), false, `诱饵 net 工具 ${name} 不该被装载`);
  }

  // —— 次轮：9 个全出现（一次 id 展开，无需关键词），net 仍缺席。
  assert.ok(provider.requests.length >= 2, `至少两发请求，实际 ${provider.requests.length}`);
  const secondNames = namesIn(provider.requests[1].tools);
  for (const name of [...STATS, ...STRINGS]) {
    assert.ok(secondNames.includes(name), `次轮必须含 ${name}，实际 ${secondNames}`);
  }
  for (const name of NET) {
    assert.equal(secondNames.includes(name), false, `次轮不得含诱饵 ${name}`);
  }

  // —— net_* 从头到尾零出现（扫所有请求的声明集）。
  for (const [round, request] of provider.requests.entries()) {
    for (const name of NET) {
      assert.equal(namesIn(request.tools).includes(name), false, `第 ${round + 1} 轮不得含诱饵 ${name}`);
    }
  }
});

test("#1099-M3 e2e：未知 id ⇒ 错误里列出可装载的场景 stats / strings / net", async () => {
  const { surface, loadState } = assemble();
  const provider = createFakeProvider([
    useTool("t1", "scene_tools", { scene: "billing" }), // 没这个场景
    endTurn("知道了"),
  ]);
  const result = await runDirect({
    provider,
    tools: () => surface.tools(),
    executeTool: surface.executeTool,
    capabilities: { ports: {} },
    store: createMemoryTranscriptStore(),
    runId: "1099-m3-unknown",
    config: {
      run: { maxRounds: 5, completion: false, reflection: false, stallDetection: false },
      input: { system: "固定前缀。", wrapup: false },
    },
    seed: "装载 billing 场景。",
  });
  assert.equal(result.termination?.reason, "end_turn", "脚本必须跑完");
  assert.equal(loadState.loaded.size, 0, "未知 id 整次不装载");

  // 从结果消息里取回 scene_tools 的返回文本（tool_result 块），断言它列出了三个可装载场景 id。
  const transcript = JSON.stringify(result.messages ?? []);
  assert.match(transcript, /Unknown scene id: billing/u, `应报未知 id：${transcript.slice(0, 400)}`);
  assert.match(transcript, /Loadable scene ids:[^\n]*stats/, "错误应含 stats");
  assert.match(transcript, /Loadable scene ids:[^\n]*strings/, "错误应含 strings");
  assert.match(transcript, /Loadable scene ids:[^\n]*net/, "错误应含 net");
});
