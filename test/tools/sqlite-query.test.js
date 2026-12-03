// src/tools/file-tools.js 里 `sqlite_query` 工具的实现侧测试（工单 261202-07 / M3）。
// 判据（对应工单）：
//   ① 建表 + 插入 + 查询一条完整用例（真 node:sqlite，走临时文件，测毕清理）；
//   ② `sqlite: null` ⇒ definitions 里没有 sqlite_query（钉「不可用时不挂」——本机可导入，
//      「不可用」分支只能靠注入触发）；
//   外加：注入坏模块（无 DatabaseSync）⇒ 首调用返回「本运行时没有 node:sqlite」文本、不抛；
//        行数上限 200 截断提示；SQL 报错返回「错误：…」文本而非抛；写边界拒绝；可写 ⇒ 不入只读集。
// 零 npm 依赖、纯 node:sqlite；不读写真实 ~/.erix。
import assert from "node:assert/strict";
import test from "node:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";

import { makeTmp } from "../helpers/tmp.js";
import { createFileTools, SQLITE_MAX_ROWS, SQLITE_QUERY_DEFINITION } from "../../src/tools/file-tools.js";
import { READONLY_INTERCEPT_TOOLS } from "../../src/loop/run-snapshot-executor.js";

function nodeHasSqlite() {
  if (typeof process.getBuiltinModule !== "function") return false;
  const [major, minor] = String(process.versions.node).split(".").map((p) => Number.parseInt(p, 10));
  return major > 22 || (major === 22 && minor >= 5);
}

// 真 node:sqlite 用例的跳过开关：Node 22.0–22.4 无 node:sqlite（且实现那时不注册），
// 直接跑会无条件失败，故为假就 skip，不让低版本运行时出现假红。
const needsSqliteSkip = nodeHasSqlite() ? false : "运行时 Node < 22.5（或无 getBuiltinModule）无 node:sqlite，跳过真库用例";

async function withDirectory(callback) {
  const directory = await makeTmp("erix-sqlite-");
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("sqlite_query 是可写工具：不在 READONLY_INTERCEPT_TOOLS 里", () => {
  assert.equal(READONLY_INTERCEPT_TOOLS.has("sqlite_query"), false,
    "sqlite_query 能 CREATE/INSERT，绝不能进只读放行集");
});

test("缺省（运行时可导入）⇒ definitions 里有 sqlite_query", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    const names = tools.definitions.map((d) => d.name);
    if (nodeHasSqlite()) {
      assert.ok(names.includes("sqlite_query"), "22.5+ 默认探测应注册 sqlite_query");
    } else {
      assert.ok(!names.includes("sqlite_query"), "低版本默认探测不该注册 sqlite_query");
    }
    // 定义对象本身的形状。
    assert.equal(SQLITE_QUERY_DEFINITION.name, "sqlite_query");
    assert.deepEqual(SQLITE_QUERY_DEFINITION.inputSchema.required, ["path", "sql"]);
  });
});

test("① 完整用例：CREATE → INSERT → SELECT（真 node:sqlite，落临时文件）", { skip: needsSqliteSkip }, async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    const create = String(await tools.executeTool("sqlite_query", {
      path: "notes.db", sql: "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT)",
    }));
    assert.match(create, /执行成功/u, `建表应报执行成功，实得 ${create}`);
    assert.ok(existsSync(join(cwd, "notes.db")), "sqlite 文件应被创建在工具根下");

    const ins = String(await tools.executeTool("sqlite_query", {
      path: "notes.db", sql: "INSERT INTO notes(body) VALUES('first note')",
    }));
    assert.match(ins, /changes=1/u, `插入应报 changes=1，实得 ${ins}`);

    const sel = String(await tools.executeTool("sqlite_query", {
      path: "notes.db", sql: "SELECT id, body FROM notes",
    }));
    assert.ok(sel.includes("id") && sel.includes("body"), `应含列名表头，实得 ${sel}`);
    assert.ok(sel.includes("first note"), `应含插入的内容，实得 ${sel}`);
    assert.match(sel, /"first note"/u, "单元格用 JSON 值渲染（字符串带引号）");
    assert.match(sel, /共 1 行/u, "应给行数统计");
  });
});

test("B1 读/写判定靠 columns()，不被正则骗（注释 / RETURNING / PRAGMA 赋值）", { skip: needsSqliteSkip }, async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    await tools.executeTool("sqlite_query", { path: "m.db", sql: "CREATE TABLE t(a INTEGER)" });

    // 前导注释的 SELECT：旧正则会当作非 reader 走 run()丢行；columns()=1 必须走取行分支。
    const commented = String(await tools.executeTool("sqlite_query", {
      path: "m.db", sql: "-- lead comment\nSELECT 1 AS x",
    }));
    assert.match(commented, /"x"/u, `注释后 SELECT 应渲染列名，实得 ${commented}`);
    assert.match(commented, /共 1 行/u, `注释后 SELECT 应返回行而非 changes，实得 ${commented}`);

    // INSERT … RETURNING：columns()=1 ⇒ 走取行分支，能看到回传的 a。
    const ret = String(await tools.executeTool("sqlite_query", {
      path: "m.db", sql: "INSERT INTO t VALUES (2) RETURNING a",
    }));
    assert.match(ret, /"a"/u, `INSERT…RETURNING 应渲染 RETURNING 列，实得 ${ret}`);
    assert.match(ret, /共 1 行/u, `INSERT…RETURNING 应返回回传行，实得 ${ret}`);

    // PRAGMA user_version=1（写）：columns()=0 ⇒ 走 run 报 changes，不报行。
    const pvWrite = String(await tools.executeTool("sqlite_query", {
      path: "m.db", sql: "PRAGMA user_version=1",
    }));
    assert.match(pvWrite, /执行成功：无返回行/u, `PRAGMA 赋值应走写分支报 changes，实得 ${pvWrite}`);

    // PRAGMA user_version（读）：columns()=1 ⇒ 走取行分支，回显当前值 1。
    const pvRead = String(await tools.executeTool("sqlite_query", {
      path: "m.db", sql: "PRAGMA user_version",
    }));
    assert.match(pvRead, /user_version/u, `PRAGMA 读应渲染列名，实得 ${pvRead}`);
    assert.match(pvRead, /共 1 行/u, `PRAGMA 读应走取行分支，实得 ${pvRead}`);
    assert.match(pvRead, /\b1\b/u, `PRAGMA 读应回显 user_version=1，实得 ${pvRead}`);
  });
});

test("② sqlite:null ⇒ definitions 里没有 sqlite_query，且执行它走未知工具", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd, sqlite: null });
    assert.equal(tools.definitions.some((d) => d.name === "sqlite_query"), false,
      "显式不可用时不得注册 sqlite_query");
    await assert.rejects(tools.executeTool("sqlite_query", { path: "x.db", sql: "SELECT 1" }),
      /未知工具/u, "未注册时执行应报未知工具（与任何未知工具同口径）");
  });
});

test("注入无 DatabaseSync 的模块 ⇒ 已注册但首调用返回『没有 node:sqlite』文本", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd, sqlite: {} });
    assert.ok(tools.definitions.some((d) => d.name === "sqlite_query"), "注入对象视为可用 ⇒ 应注册");
    const out = String(await tools.executeTool("sqlite_query", { path: "x.db", sql: "SELECT 1" }));
    assert.match(out, /本运行时没有 node:sqlite/u, `取不到 DatabaseSync 应给该文案，实得 ${out}`);
  });
});

test("SQL 报错返回『错误：…』文本而非抛", { skip: needsSqliteSkip }, async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "e.db"), "", "utf8").catch(() => {});
    const tools = createFileTools({ cwd });
    const out = String(await tools.executeTool("sqlite_query", { path: "e.db", sql: "SELECT * FROM nope_table" }));
    assert.ok(out.startsWith("错误："), `无效 SQL 应返回错误文本，实得 ${out.slice(0, 40)}`);
    // 缺参也走错误文本。
    assert.ok(String(await tools.executeTool("sqlite_query", { path: "e.db" })).startsWith("错误："));
    assert.ok(String(await tools.executeTool("sqlite_query", { sql: "SELECT 1" })).startsWith("错误："));
  });
});

test("行数上限：>200 行只列 200 行并给『共 N 行』截断提示", { skip: needsSqliteSkip }, async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    await tools.executeTool("sqlite_query", { path: "big.db", sql: "CREATE TABLE n(i INTEGER)" });
    await tools.executeTool("sqlite_query", {
      path: "big.db",
      sql: "INSERT INTO n WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<250) SELECT i FROM s",
    });
    const out = String(await tools.executeTool("sqlite_query", { path: "big.db", sql: "SELECT i FROM n" }));
    const bodyLines = out.split("\n").filter((l) => !l.startsWith("（") && !l.startsWith('"i"'));
    assert.equal(bodyLines.length, SQLITE_MAX_ROWS, `只应渲染 ${SQLITE_MAX_ROWS} 行数据`);
    assert.match(out, /已截断[\s\S]*共 250 行/u, "应给共 250 行的截断提示");
  });
});

test("写边界拒绝：allowWrite=false 时 sqlite_query 返回拒绝文本、不碰文件", { skip: needsSqliteSkip }, async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd, allowWrite: () => false });
    const out = String(await tools.executeTool("sqlite_query", { path: "ro.db", sql: "CREATE TABLE t(a)" }));
    assert.match(out, /写入被宿主边界拒绝/u, `应给写边界拒绝文本，实得 ${out.slice(0, 40)}`);
    assert.equal(existsSync(join(cwd, "ro.db")), false, "被拒时不应创建文件");
  });
});
