// @ts-check
// issue #1091 M3（`tool_search`）：词项匹配 + 装载状态由宿主持有。
//
// 判据（对应工单 M3）：
//   T1 调一次 ⇒ `loaded` 变化（命中项被标为已装载），返回里每条带 `name` + `description` + **紧凑签名**
//      （必填字段列表）；
//   T2 再调同名**不重复计数**（宿主的是 `Set` ⇒ 尺寸不变；本次「新装载」为 0，条目标 `[already loaded]`）；
//   T3 一个都没命中 ⇒ 明确返回「无匹配」并列出**可搜索的场景 id**（不静默给空清单）；
//   T4 名字命中优先于描述命中；同分**稳定排序**（字典序）；`limit` 默认 8、上限 20；
//   T5 大小写归一：`DB_Query` / `db query` / `dbQuery` 同形；
//   T6 库不藏第二个状态面：换一个工厂实例、同一份宿主状态，已装载的事实仍然看得见（状态在宿主那里）。
import assert from "node:assert/strict";
import test from "node:test";

import { createToolSearchTool, TOOL_SEARCH_DEFINITION, searchDeferred, compactSignature } from "../src/tools/tool-search.js";
import { createToolRegistry } from "../src/tools/registry.js";

/** 一个 deferred 索引：三条带 `scene`，够测排序与场景列举。 */
function createIndex() {
  return [
    {
      name: "db_query", scene: "db", replay: "unsafe",
      description: "Run a SQL query against the project database",
      inputSchema: { type: "object", properties: { sql: { type: "string" }, limit: { type: "number" } }, required: ["sql"] },
    },
    {
      name: "read_file", scene: "files",
      description: "Read a file from disk",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    {
      name: "sql_export", scene: "db",
      description: "Export query results as csv",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  ];
}

/** 宿主状态：库只调 `load`，集合在宿主手里。 */
function createHostState(deferred = createIndex()) {
  /** @type {Set<string>} */
  const loaded = new Set();
  /** @type {string[][]} */
  const loadCalls = [];
  return {
    loaded,
    loadCalls,
    deferred,
    tool: createToolSearchTool({
      getDeferred: () => deferred,
      getLoaded: () => loaded,
      load: (/** @type {string[]} */ names) => {
        loadCalls.push([...names]);
        for (const name of names) loaded.add(name);
      },
    }),
  };
}

// ── T1 ────────────────────────────────────────────────────────────────────────────────
test("#1091-M3 调一次 tool_search ⇒ loaded 变化，返回里每条有 name + description + 紧凑签名", async () => {
  const host = createHostState();
  assert.deepEqual([...host.loaded], []);

  const result = await host.tool.executeTool("tool_search", { query: "sql database" }, {});
  assert.deepEqual([...host.loaded].sort(), ["db_query", "sql_export"], "命中项必须被标为已装载");
  // 顺序就是排序结果：`sql` 在 `sql_export` 的**名字**里（强信号 +4），在 `db_query` 里只命中描述。
  assert.deepEqual(host.loadCalls, [["sql_export", "db_query"]], "load 只被调一次，收到去重后的名字");

  assert.match(String(result.content), /db_query/u);
  assert.match(String(result.content), /Run a SQL query against the project database/u);
  assert.match(String(result.content), /\(sql: string, \(\+1 optional\)\)/u, "紧凑签名 = 必填字段列表（可选字段只点数量）");
  const hit = result.details.matched.find((/** @type {any} */ entry) => entry.name === "db_query");
  assert.equal(hit.signature, "(sql: string, (+1 optional))");
  assert.equal(hit.replay, "unsafe", "replay 必须留在命中项里（装配与 resume 都要读它）");
  assert.equal(hit.scene, "db");
});

// ── T2 ────────────────────────────────────────────────────────────────────────────────
test("#1091-M3 再调同名不重复计数：loaded 尺寸不变、本次新装载 0、条目标 [already loaded]", async () => {
  const host = createHostState();
  const first = await host.tool.executeTool("tool_search", { query: "sql" }, {});
  const sizeAfterFirst = host.loaded.size;
  assert.ok(sizeAfterFirst > 0);

  const second = await host.tool.executeTool("tool_search", { query: "sql" }, {});
  assert.equal(host.loaded.size, sizeAfterFirst, "重复调用不得让已装载集长大");
  assert.deepEqual(second.details.newlyLoaded, [], "第二次的新装载必须是 0");
  assert.equal(second.details.loaded.length, first.details.loaded.length);
  assert.match(String(second.content), /\[already loaded\]/u);
  assert.match(String(second.content), /0 newly/u);
});

// ── T3 ────────────────────────────────────────────────────────────────────────────────
test("#1091-M3 一个都没命中 ⇒ 明说「No tool matched」并列出可搜索的场景 id，且不装载任何东西", async () => {
  const host = createHostState();
  const result = await host.tool.executeTool("tool_search", { query: "kubernetes helm chart" }, {});

  assert.deepEqual(host.loadCalls, [], "无命中不许调 load");
  assert.deepEqual([...host.loaded], []);
  assert.match(String(result.content), /No tool matched "kubernetes helm chart"/u);
  assert.match(String(result.content), /Searchable scene ids: db, files/u, "必须把可搜索的场景 id 摆出来");
  assert.deepEqual(result.details.scenes, ["db", "files"]);
  assert.deepEqual(result.details.matched, []);
});

test("#1091-M3 场景 id 一个都没标注 ⇒ 明说 (none declared)，不是空白", async () => {
  const host = createHostState([{ name: "db_query", description: "run sql", inputSchema: { type: "object" } }]);
  const result = await host.tool.executeTool("tool_search", { query: "zzz nothing" }, {});
  assert.match(String(result.content), /Searchable scene ids: \(none declared\)/u);
});

// ── T4 ────────────────────────────────────────────────────────────────────────────────
test("#1091-M3 名字命中优先于描述命中；同分按名字字典序稳定排序", async () => {
  const deferred = [
    { name: "zzz_alpha", description: "talks about sql only in the description", inputSchema: { type: "object" } },
    { name: "aaa_sql_tool", description: "does something else entirely", inputSchema: { type: "object" } },
    { name: "mmm_sql_helper", description: "also mentions sql here", inputSchema: { type: "object" } },
  ];
  const host = createHostState(deferred);
  const result = await host.tool.executeTool("tool_search", { query: "sql" }, {});

  assert.deepEqual(result.details.names, ["aaa_sql_tool", "mmm_sql_helper", "zzz_alpha"],
    "名字命中的两条排在前（同分按字典序），描述命中的那条排最后");
  // 稳定排序：同一份索引、同一个 query，反复调顺序不变。
  const again = await host.tool.executeTool("tool_search", { query: "sql" }, {});
  assert.deepEqual(again.details.names, result.details.names);
});

test("#1091-M3 limit 默认 8、上限 20（超出只装前 N 个，并说明还有多少没装）", async () => {
  const many = Array.from({ length: 25 }, (_unused, index) => ({
    name: `tool_${String(index).padStart(2, "0")}_sql`,
    description: "sql thing",
    inputSchema: { type: "object" },
  }));
  const hostDefault = createHostState(many);
  const def = await hostDefault.tool.executeTool("tool_search", { query: "sql" }, {});
  assert.equal(def.details.loaded.length, 8, "默认 8");
  assert.match(String(def.content), /17 more matched but were not loaded/u);

  const hostCapped = createHostState(many);
  const capped = await hostCapped.tool.executeTool("tool_search", { query: "sql", limit: 999 }, {});
  assert.equal(capped.details.loaded.length, 20, "上限 20：要 999 也只装 20");

  const hostSmall = createHostState(many);
  const small = await hostSmall.tool.executeTool("tool_search", { query: "sql", limit: 2 }, {});
  assert.equal(small.details.loaded.length, 2);
  assert.equal(small.details.limit, 2);
});

// ── T5 ────────────────────────────────────────────────────────────────────────────────
test("#1091-M3 大小写与拼写形态归一：DB_Query / db query / dbQuery 命中同一个工具", async () => {
  for (const query of ["DB_Query", "db query", "dbQuery", "  DB   QUERY "]
  ) {
    const host = createHostState();
    const result = await host.tool.executeTool("tool_search", { query }, {});
    assert.ok(result.details.names.includes("db_query"), `${JSON.stringify(query)} 必须命中 db_query，实际：${JSON.stringify(result.details.names)}`);
  }
  // 空 query / 全空白 ⇒ 明确要 query，不装载。
  const host = createHostState();
  const empty = await host.tool.executeTool("tool_search", { query: "   " }, {});
  assert.match(String(empty.content), /needs a non-empty `query`/u);
  assert.deepEqual([...host.loaded], []);
});

// ── T6 ────────────────────────────────────────────────────────────────────────────────
test("#1091-M3 装载状态在宿主手里：换工厂实例读同一份宿主状态，已装载事实仍看得见", async () => {
  const deferred = createIndex();
  /** @type {Set<string>} */
  const loaded = new Set();
  const first = createToolSearchTool({ getDeferred: () => deferred, getLoaded: () => loaded, load: (n) => n.forEach((name) => loaded.add(name)) });
  const second = createToolSearchTool({ getDeferred: () => deferred, getLoaded: () => loaded, load: (n) => n.forEach((name) => loaded.add(name)) });

  await first.executeTool("tool_search", { query: "sql" }, {});
  const before = loaded.size;
  const viaSecond = await second.executeTool("tool_search", { query: "sql" }, {});
  assert.equal(loaded.size, before, "第二个实例不得再造一份状态");
  assert.deepEqual(viaSecond.details.newlyLoaded, []);
});

test("#1091-M3 声明本身是 direct + replay:safe，可经 registry 按名执行", async () => {
  assert.equal(TOOL_SEARCH_DEFINITION.exposure, "direct");
  assert.equal(TOOL_SEARCH_DEFINITION.replay, "safe");
  assert.deepEqual(TOOL_SEARCH_DEFINITION.inputSchema.required, ["query"]);

  const host = createHostState();
  const registry = createToolRegistry({
    executors: { tool_search: (input, context) => host.tool.executeTool("tool_search", input, context) },
    schemas: [TOOL_SEARCH_DEFINITION],
  });
  const missing = await registry.executeTool("tool_search", {}, {});
  assert.match(String(missing), /missing required field "query"/u);
  const ok = await registry.executeTool("tool_search", { query: "sql" }, {});
  assert.match(String(ok.content), /db_query/u);
});

test("#1091-M3 纯函数面：searchDeferred / compactSignature 可单独复用（排序与签名口径只有一处）", () => {
  const scored = searchDeferred(createIndex(), "sql");
  assert.deepEqual(scored.map((entry) => entry.hit.name), ["sql_export", "db_query"],
    "名字里带 sql 的那条排前（db_query 的 sql 只在描述里）");
  assert.ok(scored[0].score > scored[1].score, "名字命中的分数必须高于描述命中");
  assert.equal(compactSignature(createIndex()[0]), "(sql: string, (+1 optional))");
  assert.equal(compactSignature({ name: "no_schema" }), "(no arguments)");
  assert.deepEqual(searchDeferred(createIndex(), ""), []);
  assert.deepEqual(searchDeferred(/** @type {any} */ (undefined), "sql"), []);
});

// ── F2/F3（评审修复）：tool_search 的输出上界 + CJK 单字查询 ─────────────────────────────
/** 本地装载状态（纯宿侧，不引 createToolLoadState）：`{ loaded }` 是宿主那个 `Set`。 */
function makeHostState(/** @type {any[]} */ defs) {
  const loaded = new Set();
  const tool = createToolSearchTool({
    getDeferred: () => defs,
    getLoaded: () => loaded,
    load: (/** @type {string[]} */ names) => {
      for (const name of names) loaded.add(name);
      return [...names];
    },
  });
  return { tool, loaded };
}

test("#1091-F2 超长 query 截到前 500 字符并在结果里说明（不报错，仍能用那一段匹配）", async () => {
  const { tool } = makeHostState([
    { name: "db_query", scene: "s", description: "Run a SQL query against the project database",
      inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] }, exposure: "deferred" },
  ]);
  const longQuery = "sql ".repeat(300); // 1200 字符
  assert.ok(longQuery.length > 500);
  const result = await tool.executeTool("tool_search", { query: longQuery });
  assert.equal(result.details.query.length, 500, "used query 只留前 500 字符");
  assert.equal(result.details.query, longQuery.slice(0, 500));
  assert.ok(result.details.queryTruncated, "details 记 queryTruncated");
  assert.match(result.content, /truncated to its first 500 characters/);
  // 截断后仍能匹配：前 500 全是 "sql " ⇒ 词项 `sql` 命中 db_query。
  assert.deepEqual(result.details.loaded, ["db_query"], "截断不影响正常匹配与装载");
});

test("#1091-F2 单条 description 截到 160 字符并以省略号收尾", async () => {
  const longDesc = "x".repeat(300);
  const { tool } = makeHostState([
    { name: "db_query", scene: "s", description: longDesc,
      inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] }, exposure: "deferred" },
  ]);
  const result = await tool.executeTool("tool_search", { query: "db_query" });
  const shownDesc = `${longDesc.slice(0, 160)}…`;
  assert.ok(result.content.includes(shownDesc), "内容含截断到 160 + 省略号的描述");
  assert.ok(!result.content.includes(longDesc), "整段 300 字描述不得原样出现在输出里");
});

test("#1091-F2 命中 20 条各带长描述：整段输出 ≤ 6000，且装载数 = 实际列出的条数（被裁掉的不计装载）", async () => {
  const defs = Array.from({ length: 20 }, (_unused, index) => ({
    name: `tool_${String(index).padStart(2, "0")}`,
    scene: `scene-${"z".repeat(120)}`,
    description: `tool ${index} capability ` + "y".repeat(300),
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    exposure: "deferred",
  }));
  const { tool, loaded } = makeHostState(defs);
  const result = await tool.executeTool("tool_search", { query: "tool", limit: 20 });
  assert.ok(result.content.length <= 6000, `输出总长必须 ≤ 6000，实际 ${result.content.length}`);
  const listedLines = result.content.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(result.details.loaded.length, listedLines.length, "装载数 = 实际列出的条数");
  assert.equal(result.details.shown, listedLines.length, "details.shown = 列出条数");
  assert.ok(result.details.loaded.length < 20, "长描述/长场景必然裁掉若干条");
  assert.match(result.content, /more matched but were not shown; narrow the query\./);
  // 被裁掉的工具不许计入装载：宿主装载集只含列出的那些。
  assert.deepEqual([...loaded].sort(), [...result.details.loaded].sort(), "宿主装载集 = 列出的那批");
  for (const name of result.details.loaded) assert.ok(result.content.includes(name));
  assert.ok(!result.content.includes("tool_19"), "字典序最末、被裁掉的 tool_19 不得出现在输出里");
  assert.ok(!result.details.loaded.includes("tool_19"), "被裁掉的 tool_19 不得计入装载");
});

test("#1091-F3 CJK 单字查询命中描述里的字；单字母仍是空查询", async () => {
  const defs = [
    { name: "db_helper", scene: "s", description: "查询数据库中的记录",
      inputSchema: { type: "object", properties: {}, required: [] }, exposure: "deferred" },
    { name: "file_read", scene: "s", description: "Read a file from disk",
      inputSchema: { type: "object", properties: {}, required: [] }, exposure: "deferred" },
  ];
  const { tool } = makeHostState(defs);
  const hit = await tool.executeTool("tool_search", { query: "库" });
  assert.ok(hit.details.loaded.includes("db_helper"), "单字「库」必须命中描述含「库」的工具");
  assert.match(hit.content, /db_helper/);
  const empty = await tool.executeTool("tool_search", { query: "a" });
  assert.deepEqual(empty.details.loaded, [], "单字母 a 仍是空查询");
  assert.match(empty.content, /needs a non-empty/);
});

// ── 二轮评审：无命中分支也必须有正文上界 ──────────────────────────────────────────────
test("#1091 二轮：无命中分支的场景列表有界（500 个长场景 id 不得把正文撑过 6000）", async () => {
  // 场景 id 由 deferred 索引里的 `scene` 字段推出（`sceneIds()`）：造 500 条互不匹配查询的工具。
  const many = Array.from({ length: 500 }, (_, index) => ({
    name: `tool_${String(index).padStart(3, "0")}`,
    scene: `scene_${String(index).padStart(3, "0")}_${"x".repeat(40)}`,
    description: "an unrelated capability",
    inputSchema: { type: "object", properties: {}, required: [] },
    exposure: "deferred",
  }));
  const host = createHostState(many);
  const result = await host.tool.executeTool("tool_search", { query: "zzzznomatch qqqq" }, {});
  const content = String(result.content);
  assert.ok(content.length <= 6000, `无命中正文必须有上界，实际 ${content.length}`);
  assert.match(content, /No tool matched/u, "仍然是明确的「无匹配」");
  assert.match(content, /… \(\+\d+ more\)/u, "被收起的场景要以 … (+N more) 交代，不静默丢");
  assert.deepEqual([...host.loaded], [], "无命中不得装载任何工具");
});
