// @ts-check
// issue #1091 M2（装配分堆）：`assembleToolSurface({ parts, loaded })` 返回
// `{ definitions, deferred, executors, errors }`——只有「本轮声明集」做过滤，执行器面永远是全量。
//
// 判据（对应工单 M2）：
//   T1 同一场景 direct / deferred 各一个 ⇒ 只有 direct 在 `definitions`；`deferred` 里那条**带 `replay`**
//      （resume 靠它判未完成调用能否安全重放，装配不许丢字段）；`executors` 里**有** deferred 那条；
//   T2 `loaded` 里有那个名字 ⇒ 它回到 `definitions`（这就是「第 2 轮 schema 才出现在请求里」的装配面），
//      `deferred` 里不再出现它；
//   T3 deferred 工具被直接点名时**能跑**：registry 要同时有 schema 与 executor 才执行，只喂声明集就会
//      被当「未知工具」——那正是本单硬约束 2 要拦的假切片；缺必填字段仍拿 registry 的校验文案；
//   T4 向后兼容：不传 `loaded`、没有 `exposure` ⇒ `definitions` 与今天逐字一致、`deferred` 是空数组、
//      `errors` 是空数组（CLI / repl / pi-extension 三条调用路径都不传，`cli-golden.json` 因此不变）；
//   T5 `exposure` 收到第三种值 ⇒ 按 direct 处理但**留痕**（不静默改语义）。
import assert from "node:assert/strict";
import test from "node:test";

import { assembleToolSurface } from "../src/tools/surface.js";

/**
 * 一个「场景 part」：direct 的 `read_file` + deferred 的 `db_query`（后者带 `replay`）。
 * @param {{ deferredExposure?: any }} [overrides]
 */
function createScenePart({ deferredExposure = "deferred" } = {}) {
  const definitions = [
    {
      name: "read_file",
      description: "读一个文件",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      exposure: "direct",
      replay: "safe",
    },
    {
      name: "db_query",
      description: "跑一句 SQL",
      inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] },
      exposure: deferredExposure,
      replay: "unsafe",
    },
  ];
  return {
    definitions,
    executeTool: async (/** @type {string} */ name, /** @type {any} */ input) => `${name}:${JSON.stringify(input)}`,
  };
}

// ── T1：分堆本身 ──────────────────────────────────────────────────────────────────────
test("#1091-M2 未装载时：只有 direct 在 definitions，deferred 那条带着 replay 进索引，executors 有全量", () => {
  const part = createScenePart();
  const surface = assembleToolSurface({ parts: [part] });

  assert.deepEqual(surface.definitions.map((d) => d.name), ["read_file"], "未装载的 deferred 不得进本轮声明集");
  assert.deepEqual(surface.deferred.map((d) => d.name), ["db_query"]);
  // `replay` 等全部字段必须**原样**留着——装配分堆不是投影，deferred 的元数据是 resume 的输入。
  assert.deepEqual(surface.deferred[0], part.definitions[1], "deferred 必须是那条声明本身（字段一个不许丢）");
  assert.equal(surface.deferred[0].replay, "unsafe", "replay 不能丢");
  assert.deepEqual(Object.keys(surface.executors).sort(), ["db_query", "read_file"], "执行器面 = direct + deferred 全量");
  assert.deepEqual(surface.errors, []);
});

// ── T2：装载之后回到声明集 ────────────────────────────────────────────────────────────
test("#1091-M2 loaded 里有 db_query ⇒ 它进 definitions、deferred 里不再有它", () => {
  const loaded = new Set(["db_query"]);
  const surface = assembleToolSurface({ parts: [createScenePart()], loaded });

  assert.deepEqual(surface.definitions.map((d) => d.name), ["read_file", "db_query"], "顺序 = 声明顺序：direct 在前、已装载的随后");
  assert.deepEqual(surface.deferred, [], "已装载 ⇒ 不再是「只在索引里」");
  // 活的引用：宿主在 run 中途往集合里加名字，下一次装配立刻看得见（不快照）。
  const live = new Set();
  const liveSurface = () => assembleToolSurface({ parts: [createScenePart()], loaded: live });
  assert.deepEqual(liveSurface().definitions.map((d) => d.name), ["read_file"]);
  live.add("db_query");
  assert.deepEqual(liveSurface().definitions.map((d) => d.name), ["read_file", "db_query"]);
});

// ── T3：deferred 工具能执行（不被 registry 当未知工具）────────────────────────────────
test("#1091-M2 未装载的 deferred 工具被直接点名仍能执行，缺必填字段仍是 registry 的校验文案", async () => {
  const surface = assembleToolSurface({ parts: [createScenePart()] });

  assert.equal(await surface.executeTool("db_query", { sql: "select 1" }, {}), 'db_query:{"sql":"select 1"}');
  const missing = await surface.executeTool("db_query", {}, {});
  assert.match(String(missing), /missing required field "sql"/u, "schema 面也必须是全量，否则校验会退化成未知工具");
  assert.equal(await surface.executeTool("read_file", { path: "a.txt" }, {}), 'read_file:{"path":"a.txt"}');
});

// ── T4：向后兼容（不传 loaded、没有 exposure）─────────────────────────────────────────
test("#1091-M2 不传 loaded 且没有 exposure ⇒ definitions 逐字不变、deferred/errors 皆空", async () => {
  const legacyPart = {
    definitions: [
      { name: "one", description: "one", inputSchema: { type: "object" } },
      { name: "two", description: "two", inputSchema: { type: "object" } },
    ],
    executeTool: async (/** @type {string} */ name) => `ran:${name}`,
  };
  const surface = assembleToolSurface({ parts: [legacyPart] });

  assert.deepEqual(surface.definitions, legacyPart.definitions, "没有 deferred 工具时声明集与传入的逐字一致");
  assert.deepEqual(surface.deferred, []);
  assert.deepEqual(surface.errors, []);
  assert.deepEqual(Object.keys(surface.executors), ["one", "two"]);
  assert.equal(await surface.executeTool("two", { v: 1 }, {}), "ran:two");
});

// ── T5：第三种 exposure 值 ⇒ 按 direct 处理并留痕 ─────────────────────────────────────
test("#1091-M2 exposure 收到第三种值 ⇒ 按 direct 处理，并往 errors 留痕", () => {
  const surface = assembleToolSurface({ parts: [createScenePart({ deferredExposure: "someday" })] });

  assert.deepEqual(surface.definitions.map((d) => d.name), ["read_file", "db_query"]);
  assert.deepEqual(surface.deferred, []);
  assert.equal(surface.errors.length, 1);
  assert.equal(surface.errors[0].name, "db_query");
  assert.match(surface.errors[0].error, /exposure 只认 "direct" \/ "deferred"/u);
});
