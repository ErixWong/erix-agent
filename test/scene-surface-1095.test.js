// @ts-check
// issue #1095（M2）：`createSceneSurface` 的判据。
//   J1 装载一个 deferred 工具后：`tools()` 出现它、`catalog()` 里该场景**消失**（deferred 全装载 → 目录段不列）；
//   J2 `selected: []` ⇒ `tools()` 是 `[]`（不是全部）；
//   J3 缺 id ⇒ 构造时 `TypeError`，消息列出缺的 id；
//   J4 `executeTool` 结构化 / 位置两形态都能跑，缺必填字段仍是 registry 的校验文案；
//   J5 `catalog()` 逐字等于 `renderSceneCatalog(surface.scenes())`。
import assert from "node:assert/strict";
import test from "node:test";

import { createSceneStore } from "../src/tools/scene-store.js";
import { createSceneSurface } from "../src/tools/scene-surface.js";
import { createScene } from "../src/tools/scene.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";
import { renderSceneCatalog } from "../src/tools/scene-catalog.js";

function makeStore() {
  const store = createSceneStore();
  store.register(createScene({
    id: "fs",
    summary: "读写文件",
    tools: [
      { name: "readFile", description: "读文件", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, execute: (i) => `read:${i.path}` },
      { name: "bigSearch", description: "大搜索", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, exposure: "deferred", execute: (i) => `search:${i.q}` },
    ],
  }));
  return store;
}

test("J1 装载 deferred 工具后 tools() 出现它、catalog() 里该场景消失", () => {
  const store = makeStore();
  const loadState = createToolLoadState();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState });

  assert.deepEqual(surface.tools().map((t) => t.name), ["readFile"], "未装载：只有 direct");
  assert.match(String(surface.catalog()), /fs .*1 个未声明工具/u, "未装载：目录段列出 fs（有 1 个 deferred）");

  loadState.load(["bigSearch"]);
  assert.deepEqual(surface.tools().map((t) => t.name), ["readFile", "bigSearch"], "装载后：声明集出现它（每轮重算）");
  assert.equal(surface.catalog(), undefined, "该场景 deferred 全装载 ⇒ 目录段不再列它（无可列场景 → undefined）");
});

test("J2 selected: [] ⇒ tools() 为 []（不是全部）", () => {
  const store = makeStore();
  const surface = createSceneSurface({ store, selected: [], loadState: createToolLoadState() });
  assert.deepEqual(surface.tools(), []);
  assert.deepEqual(surface.scenes(), []);
  assert.equal(surface.catalog(), undefined);
});

test("J3 缺 id ⇒ 构造时 TypeError，消息列出缺的 id", () => {
  const store = makeStore();
  assert.throws(
    () => createSceneSurface({ store, selected: ["fs", "ghost", "api"] }),
    (err) => err instanceof TypeError && /ghost/u.test(err.message) && /api/u.test(err.message),
  );
});

test("J4 executeTool：结构化 / 位置都跑，缺必填字段是 registry 校验文案", async () => {
  const store = makeStore();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState: createToolLoadState() });

  // 结构化（runToolLoop 形态）：id→context.toolUseId、signal→context.signal。
  assert.equal(await surface.executeTool({ id: "t1", name: "readFile", input: { path: "a" }, context: { round: 1 }, signal: "S" }), "read:a");
  // 位置形态。
  assert.equal(await surface.executeTool("readFile", { path: "b" }, {}), "read:b");
  // 未装载的 deferred 也能被点名执行（执行面恒全量）。
  assert.equal(await surface.executeTool("bigSearch", { q: "x" }, {}), "search:x");
  // 缺必填字段 ⇒ registry 校验文案（不是「未知工具」）。
  assert.match(String(await surface.executeTool("readFile", {}, {})), /missing required field "path"/u);
  // 未知工具 ⇒ registry 口径返回（不抛）。
  assert.match(String(await surface.executeTool("nope", {}, {})), /Unknown tool: nope/u);
});

test("J5 catalog() 逐字等于 renderSceneCatalog(surface.scenes())", () => {
  const store = makeStore();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState: createToolLoadState() });
  assert.equal(surface.catalog(), renderSceneCatalog(surface.scenes()));
});

// ---- issue #1095 F1：兑现「每次重新解析」（构造后 register / selected 变化立刻可见，不缓存）----

test("F1-D1 构造后 register 新场景（selected 同引用含其 id）⇒ 下一次 tools() 有它的工具、executeTool 能跑它", async () => {
  const store = createSceneStore();
  store.register(createScene({
    id: "a",
    summary: "A 场景",
    tools: [{ name: "toolA", description: "a", inputSchema: { type: "object" }, execute: () => "ranA" }],
  }));
  // selected 与下面 push 用的是同一个数组引用：构造时只含 "a"。
  const selected = ["a"];
  const surface = createSceneSurface({ store, selected, loadState: createToolLoadState() });
  assert.deepEqual(surface.tools().map((t) => t.name), ["toolA"], "构造后首次：只有 a");

  // 构造之后才注册的新场景，且 selected（同引用）含它的 id：下一次调用必须看得见。
  store.register(createScene({
    id: "b",
    summary: "B 场景",
    tools: [{ name: "toolB", description: "b", inputSchema: { type: "object" }, execute: () => "ranB" }],
  }));
  selected.push("b");

  assert.deepEqual(surface.tools().map((t) => t.name), ["toolA", "toolB"], "register+selected 变化后下一次 tools() 含 toolB");
  assert.equal(await surface.executeTool("toolB", {}, {}), "ranB", "新场景的工具当次 executeTool 能执行");
});

test("F1-D2 tools() 两次调用之间 loadState.load 变化 ⇒ 第二次结果不同（证明不是缓存）", () => {
  const store = makeStore(); // fs: readFile(direct) + bigSearch(deferred)
  const loadState = createToolLoadState();
  const surface = createSceneSurface({ store, selected: ["fs"], loadState });

  const first = surface.tools().map((t) => t.name);
  assert.deepEqual(first, ["readFile"], "首次：只有 direct");

  // 两次 tools() 调用之间装载一个 deferred 工具：第二次结果必须变（若被缓存就不会变）。
  loadState.load(["bigSearch"]);
  const second = surface.tools().map((t) => t.name);
  assert.deepEqual(second, ["readFile", "bigSearch"], "装载后第二次调用必须含 bigSearch（非缓存）");
  assert.notDeepEqual(second, first, "两次结果不同，证明确实每次重算");
});

test("F1-D3 运行期 selected 新增未注册 id ⇒ 当前调用抛 TypeError（不静默少给）", () => {
  const store = createSceneStore();
  store.register(createScene({ id: "a", summary: "A", tools: [{ name: "toolA", inputSchema: { type: "object" }, execute: () => "ranA" }] }));
  const selected = ["a"];
  const surface = createSceneSurface({ store, selected, loadState: createToolLoadState() });
  selected.push("ghost"); // 构造后把未注册 id 加入 selected
  assert.throws(() => surface.tools(), (err) => err instanceof TypeError && /ghost/u.test(err.message));
});
