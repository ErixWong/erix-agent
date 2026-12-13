// @ts-check
// issue #1099（M1）：`scene_tools`（按场景 id 展开）的五条语义单元判据。
// 用宿主侧夹具直接喂 `{ getDeferredByScene, getLoaded, load }`，绕开装配层，专测工具自身的展开/边界/幂等。
import { test } from "node:test";
import assert from "node:assert/strict";

import { createSceneToolsTool, SCENE_TOOLS_DEFINITION, compactSignature } from "../src/tools/scene-tools.js";

/** 造一个 deferred 工具定义（带 name/description/inputSchema）。 */
function def(/** @type {string} */ name, /** @type {string} */ description = `${name} 的描述`) {
  return {
    name,
    exposure: "deferred",
    description,
    inputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
  };
}

/**
 * 宿主夹具：给定 `Map<sceneId, defs[]>` 与已装载集，返回工具 + 可断言的 loadState。
 * @param {Map<string, any[]>} byScene
 * @param {Set<string>} [loaded]
 */
function host(byScene, loaded = new Set()) {
  const tool = createSceneToolsTool({
    getDeferredByScene: () => byScene,
    getLoaded: () => loaded,
    load: (/** @type {string[]} */ names) => {
      for (const name of names) loaded.add(name);
    },
  });
  return { tool, loaded };
}

test("定义：名字是 scene_tools、direct、replay safe、required=scene", () => {
  assert.equal(SCENE_TOOLS_DEFINITION.name, "scene_tools");
  assert.equal(SCENE_TOOLS_DEFINITION.exposure, "direct");
  assert.equal(SCENE_TOOLS_DEFINITION.replay, "safe");
  assert.deepEqual(SCENE_TOOLS_DEFINITION.inputSchema.required, ["scene"]);
  assert.deepEqual(Object.keys(SCENE_TOOLS_DEFINITION.inputSchema.properties), ["scene"]);
  // compactSignature 从旧搜索式工具模块迁来：必填字段名 + 可选计数。
  assert.equal(compactSignature({ inputSchema: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } }, required: ["a"] } }), "(a: string, (+1 optional))");
  assert.equal(compactSignature({ inputSchema: { type: "object", properties: {} } }), "(no arguments)");
});

test("语义1 整场景展开：一个 id 装整场景，不做子集", async () => {
  const byScene = new Map([["stats", [def("stats_mean"), def("stats_median"), def("stats_stddev")]]]);
  const { tool, loaded } = host(byScene);
  const res = await tool.executeTool("scene_tools", { scene: "stats" });
  assert.deepEqual([...res.details.loaded].sort(), ["stats_mean", "stats_median", "stats_stddev"]);
  assert.deepEqual(res.details.already, []);
  assert.deepEqual(res.details.unknown, []);
  assert.equal(loaded.size, 3, "整场景 3 个工具都标为已装载");
  assert.match(res.content, /stats_stddev/, "返回里列出了场景内每个工具");
});

test("语义2 未知 id：明确报错并列出可装载的场景 id", async () => {
  const byScene = new Map([["stats", [def("stats_mean")]], ["strings", [def("str_trim")]], ["net", [def("net_fetch")]]]);
  const { tool, loaded } = host(byScene);
  const res = await tool.executeTool("scene_tools", { scene: "nope" });
  assert.deepEqual(res.details.unknown, ["nope"]);
  assert.deepEqual(res.details.loaded, []);
  assert.equal(loaded.size, 0, "未知 id 整次不装载");
  assert.match(res.content, /Unknown scene id: nope/u);
  assert.match(res.content, /Loadable scene ids: stats, strings, net/u, "错误里列出可装载的场景 id");
});

test("语义3 上界：单场景 41 个 ⇒ 报「场景太大，请拆细」", async () => {
  const big = Array.from({ length: 41 }, (_unused, index) => def(`t${index}`));
  const byScene = new Map([["big", big]]);
  const { tool, loaded } = host(byScene);
  const res = await tool.executeTool("scene_tools", { scene: "big" });
  assert.match(res.content, /too large/u);
  assert.match(res.content, /场景太大，请拆细/u);
  assert.match(res.content, /41/, "报错带实际数量");
  assert.deepEqual(res.details.loaded, []);
  assert.equal(loaded.size, 0, "太大海场景不装载");
});

test("语义3 上界：两个 id 一次装载若新增总量 > 40 ⇒ 报总量上界", async () => {
  const a = Array.from({ length: 25 }, (_unused, index) => def(`a${index}`));
  const b = Array.from({ length: 25 }, (_unused, index) => def(`b${index}`));
  const byScene = new Map([["A", a], ["B", b]]);
  const { tool, loaded } = host(byScene);
  const res = await tool.executeTool("scene_tools", { scene: ["A", "B"] });
  assert.match(res.content, /over the limit of 40/u);
  assert.match(res.content, /一次装载总量超过 40/u);
  assert.equal(loaded.size, 0, "超总量整次不装载");
});

test("语义4 幂等：重复装载 ⇒ already 且 loaded 为空、不重复计数", async () => {
  const byScene = new Map([["stats", [def("stats_mean"), def("stats_median")]]]);
  const { tool, loaded } = host(byScene);
  const first = await tool.executeTool("scene_tools", { scene: "stats" });
  assert.deepEqual([...first.details.loaded].sort(), ["stats_mean", "stats_median"]);
  assert.deepEqual(first.details.already, []);
  const second = await tool.executeTool("scene_tools", { scene: "stats" });
  assert.deepEqual(second.details.loaded, [], "重复装载没有新增");
  assert.deepEqual([...second.details.already].sort(), ["stats_mean", "stats_median"], "已装载的标进 already");
  assert.equal(loaded.size, 2, "Set 语义：重复装载不重复计数");
  assert.match(second.content, /2 were already declared/u);
});

test("语义4 幂等：两个 id 一次装 ⇒ 合并去重（跨场景同名只算一次）", async () => {
  const byScene = new Map([
    ["stats", [def("stats_mean"), def("shared")]],
    ["strings", [def("str_trim"), def("shared")]],
  ]);
  const { tool, loaded } = host(byScene);
  const res = await tool.executeTool("scene_tools", { scene: ["stats", "strings"] });
  assert.deepEqual([...res.details.loaded].sort(), ["shared", "stats_mean", "str_trim"], "去重后 3 个");
  assert.equal(res.details.loaded.filter((/** @type {string} */ n) => n === "shared").length, 1, "shared 只出现一次");
  assert.equal(loaded.size, 3);
});

test("语义5 装载与显示分离：显示截断但 details.loaded 是全量，并显式标注", async () => {
  // 30 个工具、每个描述 400 字符 ⇒ 完整显示远超 8000，但都不超 40、能全装。
  const many = Array.from({ length: 30 }, (_unused, index) => def(`t${index}`, "x".repeat(400)));
  const byScene = new Map([["bigscene", many]]);
  const { tool, loaded } = host(byScene);
  const res = await tool.executeTool("scene_tools", { scene: "bigscene" });
  assert.equal(res.details.loaded.length, 30, "装载是全量：details.loaded 有全部 30 个");
  assert.equal(loaded.size, 30, "全部标为已装载");
  assert.ok(res.content.length <= 8000, `显示总长有 8000 上界，实际 ${res.content.length}`);
  assert.match(res.content, /已装载全部 30 个，这里只列出前 \d+ 个/u, "截断时明确写已装载全部 N、只列前 M");
  // 明确「前 M」严格小于 30：确实裁掉了尾部。
  const m = res.content.match(/只列出前 (\d+) 个/u);
  assert.ok(m && Number(m[1]) < 30, "确实发生了显示裁剪");
});

test("入参归一：scene 可以是单个字符串或数组；非字符串项丢弃、去重保序", async () => {
  const byScene = new Map([["stats", [def("stats_mean")]], ["strings", [def("str_trim")]]]);
  const { tool } = host(byScene);
  const single = await tool.executeTool("scene_tools", { scene: "stats" });
  assert.deepEqual(single.details.loaded, ["stats_mean"]);
  // 另开一份宿主（fresh loaded）：否则上一装会把 stats_mean 标为 already。
  const { tool: tool2 } = host(byScene);
  const dedup = await tool2.executeTool("scene_tools", { scene: ["stats", "stats", "strings"] });
  assert.deepEqual([...dedup.details.loaded], ["stats_mean", "str_trim"], "去重 + 保序");
});

test("没给可解析 scene：明确说要 scene 并列可用 id（不静默）", async () => {
  const byScene = new Map([["stats", [def("stats_mean")]]]);
  const { tool, loaded } = host(byScene);
  const res = await tool.executeTool("scene_tools", {});
  assert.deepEqual(res.details.loaded, []);
  assert.equal(loaded.size, 0);
  assert.match(res.content, /needs a `scene`/u);
  assert.match(res.content, /Loadable scene ids: stats/u);
});

// ── 真机收尾补测：模型把数组序列化成字符串 ────────────────────────────────────────────
test("#1099 真机补测：schema 给了 type；字符串形态的 JSON 数组被容错解析", async () => {
  const schema = SCENE_TOOLS_DEFINITION.inputSchema.properties.scene;
  assert.ok(Array.isArray(schema.anyOf) && schema.anyOf.length === 2,
    "scene 必须有明确的类型（string | string[]），否则模型会把数组序列化成字符串");
  assert.deepEqual(schema.anyOf.map((/** @type {any} */ s) => s.type).sort(), ["array", "string"]);

  const byScene = new Map([
    ["stats", [def("stats_mean"), def("stats_stddev")]],
    ["strings", [def("text_slugify")]],
  ]);
  const { tool, loaded } = host(byScene);
  // 模型真的这样发过：'["stats", "strings"]'
  const result = await tool.executeTool("scene_tools", { scene: '["stats", "strings"]' }, {});
  assert.deepEqual([...loaded].sort(), ["stats_mean", "stats_stddev", "text_slugify"].sort(),
    "序列化成字符串的数组必须被解析并按场景装载");
  assert.deepEqual(result.details.unknown, []);
});

// ── 评审二轮：精确命中优先 + header 有界 ────────────────────────────────────────────────
test("#1099 二轮：字面 id 形如 JSON 数组时，精确命中优先（不被误解析）", async () => {
  const byScene = new Map([
    ['["x"]', [def("weird_a")]],
    ["x", [def("normal_a")]],
  ]);
  const { tool, loaded } = host(byScene);
  const result = await tool.executeTool("scene_tools", { scene: '["x"]' }, {});
  assert.deepEqual([...loaded], ["weird_a"], "字面 id `[\"x\"]` 已注册 ⇒ 必须按它装载，不得解析成 [x]");
  assert.deepEqual(result.details.unknown, []);
});

test("#1099 二轮：超长场景 id 不得把内容撑过 8000（header 也有界）", async () => {
  // 30 个 300 字符的 id：无界 join 会让 header 自己就超 8000（9000+），有界则收成 `… (+N more)`。
  const ids = Array.from({ length: 30 }, (_, i) => `s${String(i).padStart(2, "0")}${"x".repeat(297)}`);
  const byScene = new Map(ids.map((id, i) => [id, [def(`t${i}`)]]));
  const { tool } = host(byScene);
  const ok = await tool.executeTool("scene_tools", { scene: ids }, {});
  assert.ok(String(ok.content).length <= 8000, `内容必须有界，实际 ${String(ok.content).length}`);
  assert.deepEqual(ok.details.loaded.length, 30, "装载仍是全量 30 个");
});
