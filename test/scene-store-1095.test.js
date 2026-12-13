// @ts-check
// issue #1095（M1）：`createSceneStore` 的判据。
//   J1 重复 id ⇒ **TypeError**（不静默覆盖）；
//   J2 `resolve(["a","zzz"])` ⇒ parts 只有 a、missing === ["zzz"]（缺的不抛）；
//   J3 `list()` 的 toolCount / deferredCount 从 definitions[].exposure 现算，计数正确；
//   J4 register 入参缺 id/summary/definitions/executeTool 任一 ⇒ TypeError；
//   J5 **grep 断言**：store 源码里没有装载状态（`load` / `loaded` 子串都不许出现——装载归宿主，
//      本层只管分配；一旦有人往 store 里塞装载状态，这条红）。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { createSceneStore } from "../src/tools/scene-store.js";
import { createScene } from "../src/tools/scene.js";

/** 一个最小场景（走真实 createScene，确保 store 校验的是真产出形状）。 */
function scene(id, { deferred = 0, direct = 1 } = {}) {
  const tools = [];
  for (let i = 0; i < direct; i += 1) {
    tools.push({ name: `${id}_d${i}`, description: "d", inputSchema: { type: "object" }, execute: () => "ok" });
  }
  for (let i = 0; i < deferred; i += 1) {
    tools.push({
      name: `${id}_f${i}`,
      description: "f",
      inputSchema: { type: "object" },
      exposure: "deferred",
      execute: () => "ok",
    });
  }
  return createScene({ id, summary: `场景 ${id}`, tools });
}

test("J1 register 同 id 两次 ⇒ TypeError（不静默覆盖）", () => {
  const store = createSceneStore();
  store.register(scene("dup"));
  assert.throws(() => store.register(scene("dup")), (err) => err instanceof TypeError && /重复/u.test(err.message));
  // 不覆盖：取回的仍是首次注册那个。
  assert.equal(store.get("dup").summary, "场景 dup");
});

test("J2 resolve 缺 id ⇒ 进 missing、不抛；parts 按传入顺序", () => {
  const store = createSceneStore();
  store.register(scene("a"));
  store.register(scene("b"));
  const { parts, missing } = store.resolve(["a", "zzz"]);
  assert.deepEqual(parts.map((p) => p.id), ["a"]);
  assert.deepEqual(missing, ["zzz"]);
  // 顺序随传入 ids，不是注册顺序（golden 依赖这个）。
  const reversed = store.resolve(["b", "a"]);
  assert.deepEqual(reversed.parts.map((p) => p.id), ["b", "a"]);
  assert.deepEqual(reversed.missing, []);
  // selected: [] ⇒ 允许，parts 空、missing 空（不是「返回全部」）。
  const empty = store.resolve([]);
  assert.deepEqual(empty.parts, []);
  assert.deepEqual(empty.missing, []);
});

test("J3 list() 的 toolCount / deferredCount 从 definitions[].exposure 现算", () => {
  const store = createSceneStore();
  store.register(scene("one", { direct: 3, deferred: 0 }));
  store.register(scene("two", { direct: 2, deferred: 2 }));
  const listed = store.list();
  assert.deepEqual(listed, [
    { id: "one", summary: "场景 one", toolCount: 3, deferredCount: 0 },
    { id: "two", summary: "场景 two", toolCount: 4, deferredCount: 2 },
  ]);
});

test("J4 register 缺 id/summary/definitions/executeTool 任一 ⇒ TypeError", () => {
  const store = createSceneStore();
  const base = scene("ok");
  const { id: _id, ...noId } = base;
  const { summary: _s, ...noSummary } = base;
  const { definitions: _d, ...noDefs } = base;
  const { executeTool: _e, ...noExec } = base;
  assert.throws(() => store.register(noId), TypeError);
  assert.throws(() => store.register(noSummary), TypeError);
  assert.throws(() => store.register(noDefs), TypeError);
  assert.throws(() => store.register(noExec), TypeError);
  assert.throws(() => store.register(null), TypeError);
  assert.throws(() => store.register("nope"), TypeError);
  assert.doesNotThrow(() => store.register(base));
});

test("J5 grep 断言：store 源码里没有装载状态（load / loaded 子串都不许出现）", () => {
  const source = readFileSync(new URL("../src/tools/scene-store.js", import.meta.url), "utf8");
  assert.equal(
    /load/u.test(source),
    false,
    "store 只管分配，装载状态（load/loaded）不许进 store 源码",
  );
});
