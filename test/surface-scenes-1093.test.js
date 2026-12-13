// @ts-check
// issue #1093（M2）：装配器产出场景清单。
//   · 带 id + summary 的 part ⇒ 进 scenes，且 declared/deferred 按 exposure 与装载状态分流；
//   · 没有 id/summary 的 part ⇒ 匿名场景：照常装配，但不进 scenes。
import assert from "node:assert/strict";
import test from "node:test";

import { assembleToolSurface } from "../src/tools/surface.js";

const run = () => "ok";

test("装配器：direct + deferred 场景 ⇒ scenes[0].declared/deferred 各含对应名字；匿名 part 不进 scenes", () => {
  const scenePart = {
    id: "db",
    summary: "本地数据库",
    definitions: [
      { name: "query", description: "d", inputSchema: { type: "object" }, exposure: "direct" },
      { name: "migrate", description: "d", inputSchema: { type: "object" }, exposure: "deferred" },
    ],
    executeTool: run,
  };
  const anonPart = {
    definitions: [{ name: "anon_tool", description: "d", inputSchema: { type: "object" } }],
    executeTool: run,
  };

  const surface = assembleToolSurface({ parts: [scenePart, anonPart] });

  assert.equal(surface.scenes.length, 1, "只有带 id+summary 的 part 进 scenes");
  const [scene] = surface.scenes;
  assert.equal(scene.id, "db");
  assert.equal(scene.summary, "本地数据库");
  assert.deepEqual(scene.declared, ["query"], "direct 工具算已声明");
  assert.deepEqual(scene.deferred, ["migrate"], "未装载的 deferred 工具算未声明");

  // 匿名场景照常装配：它的工具在声明集与执行器里，但不出现在任何 scene 的清单里。
  assert.ok(surface.definitions.some((definition) => definition.name === "anon_tool"));
  assert.ok(Object.hasOwn(surface.executors, "anon_tool"));
  const allSceneNames = surface.scenes.flatMap((entry) => [...entry.declared, ...entry.deferred]);
  assert.ok(!allSceneNames.includes("anon_tool"), "匿名 part 的工具不得出现在 scenes 里");
});

test("装配器：deferred 场景被装载后，declared/deferred 随之迁移", () => {
  const scenePart = {
    id: "db",
    summary: "本地数据库",
    definitions: [
      { name: "query", description: "d", inputSchema: { type: "object" } },
      { name: "migrate", description: "d", inputSchema: { type: "object" }, exposure: "deferred" },
    ],
    executeTool: run,
  };
  const before = assembleToolSurface({ parts: [scenePart] });
  assert.deepEqual(before.scenes[0].deferred, ["migrate"]);

  const after = assembleToolSurface({ parts: [scenePart], loaded: new Set(["migrate"]) });
  assert.deepEqual(after.scenes[0].deferred, [], "已装载 ⇒ 从 deferred 移出");
  assert.deepEqual(after.scenes[0].declared, ["query", "migrate"], "已装载的 deferred 进 declared");
});

test("装配器：没有场景时 scenes 是空数组（不抛）", () => {
  const surface = assembleToolSurface({
    parts: [{ definitions: [{ name: "x", inputSchema: { type: "object" } }], executeTool: run }],
  });
  assert.deepEqual(surface.scenes, []);
});
