// @ts-check
// issue #1093 F5 + F6：目录段行结构的两个契约缺口。
//   F5：id 含换行会破坏「每行一条」。两处都防——`createScene` 早失败拒绝含换行的 id；
//       `renderSceneCatalog` 渲染时把 id 也折成单行（与 summary 同一处理，兜底非 createScene 来源）。
//   F6：两个 part 用同一个场景 id ⇒ `scenes` 不得出现两条同 id；去重到一条、declared/deferred 合并、
//       冲突写进 `errors`（不静默合并）。
import assert from "node:assert/strict";
import test from "node:test";

import { createScene } from "../src/tools/scene.js";
import { renderSceneCatalog } from "../src/tools/scene-catalog.js";
import { assembleToolSurface } from "../src/tools/surface.js";

const echo = (/** @type {string} */ name) => ({
  name,
  description: `${name} d`,
  inputSchema: { type: "object" },
  execute: () => name,
});

// ── F5：createScene 拒绝含换行的 id（早失败）──
test("F5 createScene：id 含 \\n ⇒ TypeError", () => {
  assert.throws(
    () => createScene({ id: "a\nb", summary: "两行 id", tools: [echo("t")] }),
    (err) => err instanceof TypeError && /换行/u.test(err.message),
  );
});

test("F5 createScene：id 含 \\r ⇒ TypeError", () => {
  assert.throws(
    () => createScene({ id: "a\rb", summary: "回车 id", tools: [echo("t")] }),
    (err) => err instanceof TypeError && /换行/u.test(err.message),
  );
});

test("F5 createScene：无换行的合法 id 不抛", () => {
  assert.doesNotThrow(() => createScene({ id: "ok-id", summary: "合法", tools: [echo("t")] }));
});

// ── F5：renderSceneCatalog 把 id 折成单行（兜底非 createScene 来源的手建场景）──
test("F5 renderSceneCatalog：id 含换行仍恰好渲染一行（id 与 summary 同一处理）", () => {
  const out = renderSceneCatalog([
    { id: "a\nb", summary: "换行 id 场景", declared: [], deferred: ["x"] },
  ]);
  assert.equal(out, "- a b — 换行 id 场景（1 个未声明工具）");
  assert.equal(out.split("\n").length, 1, "含换行 id 的场景必须仍是一行");
});

test("F5 renderSceneCatalog：多个合法 id 场景 ⇒ 每条恰好一行", () => {
  const scenes = [
    { id: "fs", summary: "文件", declared: [], deferred: ["glob"] },
    { id: "db", summary: "数据库", declared: [], deferred: ["query", "migrate"] },
  ];
  const out = renderSceneCatalog(scenes);
  assert.deepEqual(out.split("\n"), [
    "- fs — 文件（1 个未声明工具）",
    "- db — 数据库（2 个未声明工具）",
  ]);
});

// ── F6：同 id 去重 ──
test("F6 装配器：两个同 id 场景 ⇒ scenes.length === 1、errors 有该 id 冲突、declared/deferred 合并到同一条", () => {
  const partA = {
    id: "shared", summary: "共享场景",
    definitions: [{ name: "a_direct", description: "d", inputSchema: { type: "object" }, exposure: "direct" }],
    executeTool: () => "ok",
  };
  const partB = {
    id: "shared", summary: "共享场景（重复声明）",
    definitions: [{ name: "b_deferred", description: "d", inputSchema: { type: "object" }, exposure: "deferred" }],
    executeTool: () => "ok",
  };
  const surface = assembleToolSurface({ parts: [partA, partB] });

  assert.equal(surface.scenes.length, 1, "同 id 不得出两条场景");
  assert.equal(surface.scenes[0].id, "shared");
  // declared/deferred 合并到同一条。
  assert.deepEqual(surface.scenes[0].declared, ["a_direct"]);
  assert.deepEqual(surface.scenes[0].deferred, ["b_deferred"]);
  // 冲突写进 errors（不静默）。
  const conflict = surface.errors.find((e) => e.name === "shared" && /场景 id 冲突/u.test(e.error));
  assert.ok(conflict, `errors 必须带 shared 的冲突记录，实际：${JSON.stringify(surface.errors)}`);
});
