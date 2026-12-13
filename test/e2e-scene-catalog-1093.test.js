// @ts-check
// issue #1093 M4（e2e）：目录段注入 system prompt，且**每轮随工具面重算**。
// 离线脚本化假 provider，不调真实 API。判据：
//   · 首轮请求的 system 里有 `- fs —`（fs 场景还有未装载的 deferred 工具）；
//   · `scene_tools` 装载 fs 场景全部 deferred 工具后，下一轮 system 里该行消失，
//     且那些工具确实出现在 `tools` 里。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { assembleToolSurface } from "../src/tools/surface.js";
import { createScene } from "../src/tools/scene.js";
import { renderSceneCatalog } from "../src/tools/scene-catalog.js";
import { createSceneToolsTool } from "../src/tools/scene-tools.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";

const endTurn = (/** @type {string} */ value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });
const toolTurn = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const namesOf = (/** @type {any[]} */ tools) => (Array.isArray(tools) ? tools.map((tool) => tool?.name) : tools);

const FIXED_SYSTEM = "你是一个固定前缀，永远稳定，目录段只追加在它之后。";

test("#1093-M4 e2e：目录段首轮出现、装载后消失、下一轮工具声明里出现 deferred 工具", async () => {
  // 一个 fs 场景：readFile direct，glob deferred；另挂 scene_tools。装载状态由宿主持有。
  const fsScene = createScene({
    id: "fs",
    summary: "读写文件、目录与本地 SQLite",
    tools: [
      { name: "readFile", description: "读文件", inputSchema: { type: "object" }, exposure: "direct", replay: "safe", execute: () => "read" },
      { name: "glob", description: "按 glob 找文件", inputSchema: { type: "object" }, exposure: "deferred", replay: "safe", execute: () => "globbed" },
    ],
  });
  const loadState = createToolLoadState();
  const deferredIndex = fsScene.definitions.filter((tool) => tool.exposure === "deferred");
  const searchPart = createSceneToolsTool({
    getDeferredByScene: () => new Map([["fs", deferredIndex]]),
    getLoaded: () => loadState.loaded,
    load: (/** @type {string[]} */ names) => loadState.load(names),
  });
  const parts = [searchPart, fsScene];
  const surface = () => assembleToolSurface({ parts, loaded: loadState.loaded });

  // systemCatalog：每轮重算的追加段（只给目录段本身；固定 `system` 与拼接由引擎负责）。
  const systemCatalog = () => renderSceneCatalog(surface().scenes);

  const provider = createFakeProvider([
    toolTurn("c1", "scene_tools", { scene: "fs" }), // 按 id 装载 fs 场景
    endTurn("终稿：装好了"),
  ]);

  const result = await runDirect({
    provider,
    systemCatalog,
    tools: () => surface().definitions,
    executeTool: async (/** @type {any} */ call) => surface().executeTool(call.name, call.input, call.context),
    store: createMemoryTranscriptStore(),
    runId: "1093-m4",
    config: {
      run: { maxRounds: 5, completion: false, reflection: false, stallDetection: false },
      input: { system: FIXED_SYSTEM },
    },
    seed: "先搜 glob 再收尾。",
  });
  assert.equal(result.termination?.reason, "end_turn", "两发的脚本必须跑完");

  assert.ok(provider.requests.length >= 2, `至少两发请求，实际 ${provider.requests.length}`);
  const firstSystem = provider.requests[0].system ?? "";
  const firstToolNames = namesOf(provider.requests[0].tools);

  // ── 首轮：固定前缀稳定 + 目录段列出还有未装载 deferred 的 fs 场景；glob 不在声明集 ──
  assert.ok(firstSystem.startsWith(FIXED_SYSTEM), "固定内容必须保持前缀稳定");
  assert.match(firstSystem, /- fs —/u, "首轮 system 目录段必须含 `- fs —`");
  assert.match(firstSystem, /1 个未声明工具/u, "目录段带上未装载数量");
  assert.ok(!firstToolNames.includes("glob"), `首轮 tools 不得含未装载的 glob：${JSON.stringify(firstToolNames)}`);

  // ── 装载后：glob 进了装载集 ──
  assert.deepEqual([...loadState.loaded], ["glob"], "scene_tools 必须已把 glob 标为装载");

  // ── 下一轮：目录段里 `- fs —` 消失（该场景 deferred 降到 0），glob 出现在 tools ──
  const secondSystem = provider.requests[1].system ?? "";
  const secondToolNames = namesOf(provider.requests[1].tools);
  assert.ok(secondSystem.startsWith(FIXED_SYSTEM), "固定前缀在后续轮仍逐字稳定");
  assert.ok(!secondSystem.includes("- fs —"), `装载后下一轮目录段不得再列 fs：${JSON.stringify(secondSystem.slice(-120))}`);
  assert.ok(!secondSystem.includes("个未声明工具"), "fs 是唯一的 deferred 场景 ⇒ 装载后目录段整段消失");
  assert.ok(secondToolNames.includes("glob"), `下一轮 tools 必须含 glob：${JSON.stringify(secondToolNames)}`);
});
