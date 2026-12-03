// src/tools/file-tools.js 里 `sqlite_query` 工具的实现侧测试（工单 261202-07 / M3）。
// 判据（对应工单）：
//   ① 建表 + 插入 + 查询一条完整用例（真 node:sqlite，走临时文件，测毕清理）；
//   ② `sqlite: null` ⇒ definitions 里没有 sqlite_query：`null` 是**宿主显式关闭**（opt-out ⇒ 不注册），
//      它**不等于「不可用」**——缺省才是「按运行时版本注册、模块缺失时首次调用返回错误」（见注入用例）；
//   外加：注入坏模块（无 DatabaseSync）⇒ 首调用返回「本运行时没有 node:sqlite」文本、不抛；
//        行数上限 200 截断提示；SQL 报错返回「错误：…」文本而非抛；写边界拒绝；可写 ⇒ 不入只读集。
// 零 npm 依赖、纯 node:sqlite；不读写真实 ~/.erix。
import assert from "node:assert/strict";
import test from "node:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";

import { makeTmp } from "../helpers/tmp.js";
import { createFileTools, SQLITE_MAX_ROWS, SQLITE_QUERY_DEFINITION, classifySqlStatementKind } from "../../src/tools/file-tools.js";
import { READONLY_INTERCEPT_TOOLS } from "../../src/loop/run-snapshot-executor.js";

// 条件一：版本门槛（node:sqlite 自 22.5.0 起才存在，与实现的 defaultSqliteAvailable 同一口径）。
function nodeSqliteVersionOk() {
  if (typeof process.getBuiltinModule !== "function") return false;
  const [major, minor] = String(process.versions.node).split(".").map((p) => Number.parseInt(p, 10));
  return major > 22 || (major === 22 && minor >= 5);
}

// 条件二：模块**真的可用**——不能只看版本：运行时可能没把 SQLite 编进去（工单 B2 明确支持这种
// 情形），那时版本够但模块取不到、真库用例照样会失败 ⇒ 这里实际探测一次（在测试里触发
// ExperimentalWarning 可以接受：探测本身就是目的，需要避警告的是装配期）。
function nodeHasSqlite() {
  if (!nodeSqliteVersionOk()) return false; // 两个条件**都**保留
  try {
    const mod = process.getBuiltinModule("node:sqlite");
    return typeof mod?.DatabaseSync === "function";
  } catch {
    return false;
  }
}

// 真 node:sqlite 用例的跳过开关：版本不够、或版本够但没编入 SQLite ⇒ skip（否则是假红而非真失败）。
const needsSqliteSkip = nodeHasSqlite() ? false
  : "运行时无可用 node:sqlite（Node < 22.5 / 无 getBuiltinModule / 未编入 SQLite），跳过真库用例";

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

test("缺省 ⇒ 按版本门槛注册（与模块能否取到无关；模块缺失只是首调用返错误）", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    const names = tools.definitions.map((d) => d.name);
    if (nodeSqliteVersionOk()) {
      assert.ok(names.includes("sqlite_query"), "22.5+ 应按版本注册 sqlite_query（即使没编入 SQLite 也要注册）");
    } else {
      assert.ok(!names.includes("sqlite_query"), "低于 22.5 无 node:sqlite ⇒ 默认不该注册");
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

// --- F1（工单 261202-07）：读/写分类**纯函数**的直接单测 --------------------------------------
// 不碰 node:sqlite ⇒ 不依赖 `columns()` 是否存在、不看版本，任何运行时都会真跑（不是 skip）。
// 钉的是「词法扫描 + 首关键字」规则本身；`columns()` 优先于这里的规则由后面两条回落用例钉。
test("classifySqlStatementKind：14 条钉死（前导注释 / PRAGMA 赋值 / WITH 主体 / RETURNING / 字符串与引用标识符词法）", () => {
  const cases = [
    ["-- 注释\nSELECT 1", "read"],
    ["/* c */ SELECT 1", "read"],
    ["PRAGMA user_version", "read"],
    ["PRAGMA user_version=1", "write"],
    ["WITH t AS (SELECT 1) SELECT * FROM t", "read"],
    ["WITH t AS (SELECT 1) DELETE FROM x", "write"],
    ["INSERT INTO t VALUES (1)", "write"],
    ["INSERT INTO t VALUES (1) RETURNING a", "write"],
    ["UPDATE t SET a=1", "write"],
    ["CREATE TABLE t(a)", "write"],
    // 词法扫描（第 4 轮评审 G1）：字符串里的 `--` 不是注释（否则吞掉后面的 DELETE 误判 read），
    // 双引号标识符里的 DELETE 不是关键字（否则误判 write）。
    ["WITH c AS (SELECT '--') DELETE FROM t", "write"],
    ["WITH t(\"delete\") AS (VALUES (7)) SELECT \"delete\" FROM t", "read"],
    // 另两条边界：字符串/注释不得把读语句拉成写。
    ["SELECT '-- not a comment' AS x", "read"],
    ["SELECT /* x */ 1", "read"],
  ];
  for (const [sql, want] of cases) {
    assert.equal(classifySqlStatementKind(sql), want, `「${sql}」应判成 ${want}`);
  }
});

// G2（第 4 轮评审）：工具契约是**单条语句**。新版 node:sqlite 的 prepare() 对多语句**不抛**、
// 只静默执行首条（`SELECT 1; DELETE FROM t` 会悄悄丢掉 DELETE）⇒ 执行器在 prepare 前显式拒绝。
// 尾部单个分号与字符串/注释里的分号不算多语句。
test("多语句显式拒绝：分号后还有内容返错误文本；尾部单分号与字符串内分号照常放行", { skip: needsSqliteSkip }, async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    const tail = String(await tools.executeTool("sqlite_query", { path: "ms.db", sql: "SELECT 1;" }));
    assert.match(tail, /共 1 行/u, `尾部单个分号应照常接受，实得 ${tail}`);
    const multi = String(await tools.executeTool("sqlite_query", { path: "ms.db", sql: "SELECT 1; DELETE FROM t" }));
    assert.equal(multi, "错误：sqlite_query 只接受单条语句（检测到分号后还有内容）；下一步：拆成多次调用",
      `多语句应逐字返该错误文本，实得 ${multi}`);
    const inString = String(await tools.executeTool("sqlite_query", { path: "ms.db", sql: "SELECT ';' AS x" }));
    assert.match(inString, /共 1 行/u, `字符串里的分号不算多语句，实得 ${inString}`);
  });
});

// 假 sqlite 模块：只造 sqlite_query 用到的三个方法，并**如实复刻旧运行时的坑**——不返回行的语句
// `all()` 返回 [] 且**不抛**（这正是「裸 all() 探路」把 CREATE/INSERT 说成「共 0 行」的根因）。
// `withColumns: false` ⇒ 语句没有 `columns()`，等价「有 node:sqlite 但还没有列元数据」那一档。
const FAKE_SQL = {
  "CREATE TABLE t(a)": { cols: [], rows: [], info: { changes: 0, lastInsertRowid: 0 } },
  "INSERT INTO t VALUES (1)": { cols: [], rows: [], info: { changes: 1, lastInsertRowid: 9 } },
  "UPDATE t SET a=1": { cols: [], rows: [], info: { changes: 1, lastInsertRowid: 0 } },
  "SELECT a FROM t": { cols: ["a"], rows: [{ a: 7 }], info: { changes: 0 } },
  "INSERT INTO t VALUES (1) RETURNING a": { cols: ["a"], rows: [{ a: 42 }], info: { changes: 1, lastInsertRowid: 9 } },
};

function fakeSqliteModule({ withColumns }) {
  class FakeStatement {
    constructor(sql) { this.spec = FAKE_SQL[sql]; }
    all() { return this.spec.rows.map((row) => ({ ...row })); }
    run() { return { ...this.spec.info }; }
  }
  if (withColumns) {
    FakeStatement.prototype.columns = function columns() {
      return this.spec.cols.map((name) => ({ name }));
    };
  }
  class FakeDatabase {
    constructor(file) { this.file = file; }
    prepare(sql) {
      if (!FAKE_SQL[sql]) throw new Error(`fake 模块不认识这条 SQL：${sql}`);
      return new FakeStatement(sql);
    }
    close() {}
  }
  return { DatabaseSync: FakeDatabase };
}

test("F1 回落：没有 columns() 的运行时上写语句报 changes，而不是「（无列）（共 0 行）」", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd, sqlite: fakeSqliteModule({ withColumns: false }) });
    for (const [sql, expect] of [
      ["CREATE TABLE t(a)", "changes=0"],
      ["INSERT INTO t VALUES (1)", "changes=1"],
      ["UPDATE t SET a=1", "changes=1"],
    ]) {
      const out = String(await tools.executeTool("sqlite_query", { path: "f.db", sql }));
      assert.match(out, /执行成功：无返回行/u, `${sql} 应走写分支，实得 ${out}`);
      assert.ok(out.includes(expect), `${sql} 应报 ${expect}，实得 ${out}`);
      assert.ok(!out.includes("（无列）") && !out.includes("共 0 行"),
        `不该再出现裸 all() 探路的假阴性渲染，实得 ${out}`);
    }
    // 读语句在同一个假模块上仍然取行：回落不能顺手把读也判成写。
    const sel = String(await tools.executeTool("sqlite_query", { path: "f.db", sql: "SELECT a FROM t" }));
    assert.match(sel, /"a"/u, `读语句应渲染列名，实得 ${sel}`);
    assert.match(sel, /\b7\b/u, `读语句应渲染行值，实得 ${sel}`);
    // 已知取舍：没有 columns() 时 `INSERT … RETURNING` 按首关键字算 write（回传行会丢），
    // 拿得回来靠的是 columns() 非空——见下一条。
    const ret = String(await tools.executeTool("sqlite_query", {
      path: "f.db", sql: "INSERT INTO t VALUES (1) RETURNING a",
    }));
    assert.match(ret, /changes=1/u, `无 columns() 时 RETURNING 走写分支，实得 ${ret}`);
    assert.ok(!ret.includes("42"), `此时回传行拿不到（改由 columns() 覆盖），实得 ${ret}`);
  });
});

test("F1 判定顺序：columns() 优先于纯函数（非空 ⇒ 读，哪怕首关键字是 INSERT）", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd, sqlite: fakeSqliteModule({ withColumns: true }) });
    const out = String(await tools.executeTool("sqlite_query", {
      path: "g.db", sql: "INSERT INTO t VALUES (1) RETURNING a",
    }));
    assert.match(out, /"a"/u, `columns() 非空应走取行分支，实得 ${out}`);
    assert.match(out, /\b42\b/u, `应渲染 RETURNING 回传的行，实得 ${out}`);
    assert.ok(!out.includes("changes="), `不该落到写分支，实得 ${out}`);
  });
});
