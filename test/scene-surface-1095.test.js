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
