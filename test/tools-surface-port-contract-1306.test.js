// @ts-check
// issue #1306：库内两个工具面生产者补齐 assembly port 契约。
//
// 病根（两条，各自都能单独杀死宿主）：
//   ① `assembleToolSurface` 返回 `definitions` ✓，但 `executeTool` 只认**位置形态** `(name, input, context)`，
//      而 loop 递的是**结构化单对象** `{ id, name, input, context, signal }`（`src/loop/run-snapshot-executor.js:318`）
//      ⇒ 直接当 `port.tools` 用时每个调用都会变成「未知工具」；宿主只能各自抄一份 `wrapExecuteTool`
//      （`bin/cli.js` / `bin/tools.js` / `examples/pi-extension/erix-run-core.js` 三份）。
//   ② `createSceneSurface` 的 `executeTool` 结构化 ✓，但声明集那份叫 `tools` 而不是 `definitions`
//      ⇒ `createAssemblyPort` 当场报「assembly port is missing methods: tools.definitions」。
//   ③ 顺带：port 校验死认 `definitions` 是数组，而契约（docs/host-consumer-contract.md 的 `tools` 形状一节）
//      与 loop（`src/loop/tool-surface.js` 的 `resolveToolSurface`）都认 `() => ToolSchema[]` 的 thunk
//      ⇒「每轮重算」的场景面永远只能递快照。
//
// 判据（反向证：把三处修复逐一回退，本文件对应段落必红——见交付摘要的实测记录）：
//   A 段：`assembleToolSurface().executeTool` 两种形状都认，且结构化调用的 name/input/toolUseId/signal 真到底。
//   B 段：`createSceneSurface` 带 `definitions`，与 `tools` 是同一个 thunk、同样每轮重算。
//   C 段：`createSceneSurface(...)` / `assembleToolSurface(...)` 当 `port.tools` 过 `createAssemblyPort` 不再报
//         缺 `tools.definitions`；反向仍报（没把闸口松成「什么都收」）。
//   D 段：thunk 被 `assemblyPortBaseOptions` 原样交给 loop 的 `tools` 后，loop 真能消费（端到端一轮 run：
//         请求里带着当轮声明集、工具真的跑起来了）。
import assert from "node:assert/strict";
import test from "node:test";

import { createAssemblyPort, assemblyPortOptions } from "../src/assembly.js";
import { resolveToolSurface } from "../src/loop/tool-surface.js";
import { assembleToolSurface, normalizeExecuteTool } from "../src/tools/surface.js";
import { createScene } from "../src/tools/scene.js";
import { createSceneStore } from "../src/tools/scene-store.js";
import { createSceneSurface } from "../src/tools/scene-surface.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const text = (/** @type {string} */ value) => ({ type: "text", text: value });
const endTurn = (/** @type {string} */ value) => ({ content: [text(value)], stopReason: "end_turn" });
const toolTurn = (/** @type {string} */ id, /** @type {string} */ name, /** @type {object} */ input = {}) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});

/** 一个记下每次 `(name, input, context)` 的位置形态 part。 */
function makeRecordingPart() {
  /** @type {Array<{name: any, input: any, context: any}>} */
  const calls = [];
  return {
    calls,
    part: {
      definitions: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: {} } }],
      executeTool: async (/** @type {any} */ name, /** @type {any} */ input, /** @type {any} */ context) => {
        calls.push({ name, input, context });
        return `ran:${name}`;
      },
    },
  };
}

// ================================================================ A. 形状归一（①）

test("A1 assembleToolSurface().executeTool 认结构化单对象：name/input/toolUseId/signal 全传到底", async () => {
  const { calls, part } = makeRecordingPart();
  const surface = assembleToolSurface({ parts: [part] });
  const signal = { aborted: false };

  const result = await surface.executeTool({
    id: "toolu_1",
    name: "echo",
    input: { path: "a" },
    context: { round: 3 },
    signal,
  });

  assert.equal(result, "ran:echo", "结构化调用必须真的执行到 part 的执行器（回退① 时这里是 Unknown tool）");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "echo", "name 来自结构化对象");
  assert.deepEqual(calls[0].input, { path: "a" }, "input 来自结构化对象");
  assert.equal(calls[0].context.round, 3, "context 被合并而不是丢弃");
  assert.equal(calls[0].context.toolUseId, "toolu_1", "id → context.toolUseId");
  assert.equal(calls[0].context.signal, signal, "顶层 signal → context.signal（丢了就是中止信号在工具侧消失）");
});

test("A2 位置形态逐字不变：context 原样透传、不被塞进 toolUseId", async () => {
  const { calls, part } = makeRecordingPart();
  const surface = assembleToolSurface({ parts: [part] });
  const context = { round: 1 };

  assert.equal(await surface.executeTool("echo", { a: 1 }, context), "ran:echo");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "echo");
  assert.deepEqual(calls[0].input, { a: 1 });
  assert.equal(calls[0].context, context, "位置形态的 context 是**同一个引用**，不被归一层改写（老调用方零行为变化）");
});

test("A3 结构化但没给 signal ⇒ context 里没有 signal 键（不造 undefined）", async () => {
  const { calls, part } = makeRecordingPart();
  const surface = assembleToolSurface({ parts: [part] });
  await surface.executeTool({ id: "t2", name: "echo", input: {} });
  assert.equal(Object.hasOwn(calls[0].context, "signal"), false, "signal 没给就不该造出 signal: undefined");
  assert.equal(calls[0].context.toolUseId, "t2");
});

test("A4 第一个参数是数组 ⇒ 不算结构化，按位置形态透传", async () => {
  const { calls, part } = makeRecordingPart();
  const surface = assembleToolSurface({ parts: [part] });
  const first = ["echo"];
  assert.equal(await surface.executeTool(/** @type {any} */ (first), {}, {}), "Unknown tool: echo");
  assert.equal(calls.length, 0, "数组第一参没有被当成结构化对象");
});

test("A5 结构化调用的未知工具仍是 registry 口径（返回文案、不抛）", async () => {
  const surface = assembleToolSurface({ parts: [makeRecordingPart().part] });
  assert.match(String(await surface.executeTool({ id: "t3", name: "ghost", input: {} })), /Unknown tool: ghost/u);
});

test("A6 normalizeExecuteTool 是导出的库函数，且归一的正是同一份判据", async () => {
  assert.equal(typeof normalizeExecuteTool, "function", "形状归一必须是库的导出（宿主不再各自抄一份）");
  /** @type {any[]} */
  const seen = [];
  const wrapped = normalizeExecuteTool((/** @type {any[]} */ ...args) => {
    seen.push(args);
    return "ok";
  });
  await wrapped({ name: "x", input: { v: 1 }, id: "i", context: { k: "v" }, signal: "S" });
  assert.deepEqual(seen[0], ["x", { v: 1 }, { k: "v", toolUseId: "i", signal: "S" }]);
  await wrapped("y", { v: 2 }, { round: 9 });
  assert.deepEqual(seen[1], ["y", { v: 2 }, { round: 9 }], "位置形态原样交给底层执行器");
});

// ================================================================ B. createSceneSurface 带 definitions（②）

/** @returns {{ store: any, loadState: any }} */
function makeSceneFixture() {
  const store = createSceneStore();
  store.register(createScene({
    id: "fs",
    summary: "读写文件",
    tools: [
      {
        name: "readFile",
        description: "读文件",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        execute: (/** @type {any} */ i) => `read:${i.path}`,
      },
      {
        name: "bigSearch",
        description: "大搜索",
        inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        exposure: "deferred",
        execute: (/** @type {any} */ i) => `search:${i.q}`,
      },
    ],
  }));
  return { store, loadState: createToolLoadState() };
}

test("B1 createSceneSurface 带 definitions，且与 tools 是同一个 thunk", () => {
  const { store, loadState } = makeSceneFixture();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState });

  assert.equal(typeof surface.definitions, "function", "definitions 必须是 thunk（场景面每轮重算）");
  assert.equal(surface.definitions, surface.tools, "definitions 与 tools 是同一个函数引用（一份事实，两个名字）");
  assert.deepEqual(surface.definitions().map((/** @type {any} */ t) => t.name), ["readFile"]);
});

test("B2 definitions() 每轮重算：装载 deferred 后下一次就带上它", () => {
  const { store, loadState } = makeSceneFixture();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState });
  assert.deepEqual(surface.definitions().map((/** @type {any} */ t) => t.name), ["readFile"]);
  loadState.load(["bigSearch"]);
  assert.deepEqual(surface.definitions().map((/** @type {any} */ t) => t.name), ["readFile", "bigSearch"],
    "不是快照（回退② 时 definitions 根本不存在）");
});

// ================================================================ C. assembly port 认它（②③）

/** @param {any} tools @param {string} id */
function makePort(tools, id) {
  return createAssemblyPort({
    modelConfig: { resolve: async () => ({ contextWindowTokens: 100000, maxOutputTokens: 1024 }) },
    provider: createFakeProvider([endTurn("ok")]),
    tools,
    session: { id: `1306-${id}-${process.pid}` },
  });
}

test("C1 createSceneSurface(...) 当 port.tools：不再报缺 tools.definitions", () => {
  const { store, loadState } = makeSceneFixture();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState });
  // 回退 ② 或 ③ 任一处，这一格都红（② 没有 definitions / ③ 只认数组）。
  assert.doesNotThrow(() => makePort(surface, "scene"));
});

test("C2 assembleToolSurface(...) 当 port.tools：同样过闸口（结构化 executeTool 已合规）", () => {
  const surface = assembleToolSurface({ parts: [makeRecordingPart().part] });
  assert.doesNotThrow(() => makePort(surface, "assembled"));
});

test("C3 数组形态照旧合法（没有把 ③ 松成「只有函数才行」）", () => {
  assert.doesNotThrow(() => makePort(
    { definitions: [{ name: "a", inputSchema: { type: "object" } }], executeTool: async () => "ok" },
    "array",
  ));
});

test("C4 反向证：definitions 缺席 / 形状错仍报 tools.definitions", () => {
  const missing = (/** @type {any} */ tools) => {
    try {
      makePort(tools, "negative");
      return null;
    } catch (error) {
      return /** @type {Error} */ (error).message;
    }
  };
  assert.match(String(missing({ executeTool: async () => "ok" })), /tools\.definitions/u, "缺席仍要报");
  assert.match(String(missing({ definitions: "not-a-list", executeTool: async () => "ok" })), /tools\.definitions/u,
    "字符串/对象等错形状仍要报（③ 只是认 thunk，不是什么都收）");
  assert.match(String(missing({ definitions: () => [] })), /tools\.executeTool/u, "缺 executeTool 仍报");
});

test("C5 assemblyPortOptions 把 thunk 原样交给 loop 的 tools，且 loop 能解析", async () => {
  const { store, loadState } = makeSceneFixture();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState });
  const options = await assemblyPortOptions({
    modelConfig: { resolve: async () => ({ contextWindowTokens: 100000, maxOutputTokens: 1024 }) },
    provider: createFakeProvider([endTurn("ok")]),
    tools: surface,
    session: { id: `1306-thunk-${process.pid}` },
  });

  assert.equal(typeof options.tools, "function", "port.tools.definitions 这个 thunk 被原样透传（不是快照数组）");
  assert.deepEqual(resolveToolSurface(options.tools).map((/** @type {any} */ t) => t.name), ["readFile"],
    "loop 的 resolveToolSurface 消费函数形态（src/loop/tool-surface.js）");
  loadState.load(["bigSearch"]);
  assert.deepEqual(resolveToolSurface(options.tools).map((/** @type {any} */ t) => t.name), ["readFile", "bigSearch"],
    "同一个引用在装载后解析出新集 ⇒ 交给 loop 的是活面，不是启动快照");
});

// ================================================================ D. 端到端：真的跑起来

test("D1 端到端：场景面当 port.tools，一轮 run 里声明集进请求、工具真的执行", async () => {
  const { store, loadState } = makeSceneFixture();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState });
  const provider = createFakeProvider([toolTurn("c1", "readFile", { path: "a.txt" }), endTurn("终稿")]);
  const port = createAssemblyPort({
    modelConfig: { resolve: async () => ({ contextWindowTokens: 100000, maxOutputTokens: 1024 }) },
    provider,
    tools: surface,
    session: { id: `1306-e2e-${process.pid}` },
  });

  const result = await runDirect({
    assemblyPort: port,
    seed: "读 a.txt",
    config: { input: { wrapup: false }, run: { completion: false } },
  });

  assert.equal(result.finalText, "终稿");
  const names = provider.requests[0]?.tools?.map((/** @type {any} */ t) => t.name);
  assert.deepEqual(names, ["readFile"], "第 1 轮请求带的是场景面**当轮**解析出的声明集（thunk 被 loop 消费）");
  const toolResult = JSON.stringify(result.messages ?? result);
  assert.match(toolResult, /read:a\.txt/u, "结构化 executeTool 真的被调用并回了工具结果（回退 ②/③ 时这里跑不到）");
});

test("D2 端到端：assembleToolSurface 的面当 port.tools，无宿主包装也能执行", async () => {
  const { calls, part } = makeRecordingPart();
  const surface = assembleToolSurface({ parts: [part] });
  const provider = createFakeProvider([toolTurn("c1", "echo"), endTurn("终稿")]);
  const port = createAssemblyPort({
    modelConfig: { resolve: async () => ({ contextWindowTokens: 100000, maxOutputTokens: 1024 }) },
    provider,
    tools: surface,
    session: { id: `1306-e2e2-${process.pid}` },
  });

  const result = await runDirect({
    assemblyPort: port,
    seed: "跑一次 echo",
    config: { input: { wrapup: false }, run: { completion: false } },
  });

  assert.equal(result.finalText, "终稿");
  assert.equal(calls.length, 1, "loop 的结构化调用被库内归一层接住（回退 ① 时 part 收到的 name 是那个对象，执行器不会被命中）");
  assert.equal(calls[0].name, "echo");
  assert.equal(typeof calls[0].context.toolUseId, "string", "toolUseId 由引擎的结构化 id 提供");
});
