// src/tools/file-tools.js 里 `glob` 工具的实现侧测试（工单 261202-07 / M2）。
// 判据（对应工单三条）：
//   ① `glob("**/*.test.js")` 在**真仓**命中所有 `.test.js` 且不含 node_modules——用一条**独立**的
//      递归遍历（不同算法）算出期望数，避免「用工具输出自证」的循环，也避免把仓内文件数写死成
//      浮动数（新增测试文件不该让这条红）；
//   ② `exclude` 的数组形式与函数形式各一条，分别钉两套基准（数组按搜索根解析、函数收相对
//      pattern 静态前缀的路径）；
//   ③ `*` 不匹配点文件 / `**` 跨目录 / `{a,b}` 展开各一条。
// 外加：上限截断提示、逐条 allowRead 的拒绝计数、结果尾部的作用域回显。
// 隔离：临时目录用 test/helpers/tmp.js（不读写真实 ~/.erix），真仓那条只读不写。
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { globSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmp } from "../helpers/tmp.js";
import {
  createFileTools,
  GLOB_MAX_RESULTS,
  BUILTIN_GLOB_EXCLUDES,
} from "../../src/tools/file-tools.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

async function withDirectory(callback) {
  const directory = await makeTmp("erix-glob-");
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 把 glob 结果拆成「命中路径」与「尾部说明」：命中行是相对路径，说明行以 `在 `/`（` 起头。 */
function splitGlobOutput(output) {
  const lines = String(output).split("\n");
  const hits = [];
  const notes = [];
  for (const line of lines) {
    if (line.startsWith("在 ") || line.startsWith("（")) notes.push(line);
    else if (line.length > 0) hits.push(line);
  }
  return { hits, notes };
}

/** 独立实现：递归枚举 cwd 下匹配 ext 的文件（相对路径），排除 vendor/构建/版本库/点目录。 */
function independentFind(cwd, predicate) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name;
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (entry.isDirectory()) {
        if (["node_modules", "dist", "build", "target", "vendor"].includes(name) || name.startsWith(".")) continue;
        walk(full, rel);
      } else if (entry.isFile() && predicate(rel)) {
        out.push(rel);
      }
    }
  };
  walk(cwd, "");
  return out;
}

test("① 真仓 glob(**/*.test.js) 命中全部 .test.js、不含 node_modules（独立计数锚定）", async () => {
  const tools = createFileTools({ cwd: REPO_ROOT });
  const out = await tools.executeTool("glob", { pattern: "**/*.test.js" });
  const { hits } = splitGlobOutput(out);
  // 独立算法：不同来源，不是拿工具结果自证。
  const expected = independentFind(REPO_ROOT, (rel) => rel.endsWith(".test.js"));
  assert.deepEqual(
    [...hits].sort(),
    [...expected].sort(),
    "工具命中集必须等于独立递归枚举的结果（既不少算也不误算 node_modules/dist/点目录）",
  );
  assert.ok(hits.every((h) => !h.includes("node_modules")), "命中里不得出现 node_modules");
  assert.ok(hits.length >= 300, `真仓 .test.js 应远超 300 条，实测 ${hits.length}`);
});

test("glob 结果尾部回显作用域（path + pattern + 排除项）", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "a.js"), "x", "utf8");
    const tools = createFileTools({ cwd });
    const out = String(await tools.executeTool("glob", { pattern: "*.js" }));
    const last = out.split("\n").at(-1);
    assert.equal(
      last,
      "在 . 下按 *.js 查找，已排除 node_modules/dist/build/target/vendor/.git 与点目录",
      "作用域回显必须是最后一行且逐字口径一致",
    );
  });
});

test("② exclude 数组形式：按搜索根解析（sub/deep/** 生效，deep/** 不生效）", async () => {
  await withDirectory(async (cwd) => {
    await mkdir(join(cwd, "sub/deep"), { recursive: true });
    await writeFile(join(cwd, "sub/a.js"), "x", "utf8");
    await writeFile(join(cwd, "sub/deep/b.js"), "x", "utf8");
    await writeFile(join(cwd, "sub/deep/c.js"), "x", "utf8");
    const tools = createFileTools({ cwd });

    const base = splitGlobOutput(await tools.executeTool("glob", { pattern: "sub/**/*.js" })).hits;
    assert.deepEqual(base.sort(), ["sub/a.js", "sub/deep/b.js", "sub/deep/c.js"]);

    // 数组形式按搜索根（cwd）解析：带前缀的 sub/deep/** 才生效。
    const withPrefix = splitGlobOutput(await tools.executeTool("glob", {
      pattern: "sub/**/*.js",
      exclude: ["sub/deep/**"],
    })).hits;
    assert.deepEqual(withPrefix, ["sub/a.js"], "sub/deep/** 应排掉 deep 下的两个文件");

    // 裸 deep/** 不生效：因为它要相对搜索根，不是相对 pattern 的静态前缀。
    const bare = splitGlobOutput(await tools.executeTool("glob", {
      pattern: "sub/**/*.js",
      exclude: ["deep/**"],
    })).hits;
    assert.deepEqual(bare.sort(), ["sub/a.js", "sub/deep/b.js", "sub/deep/c.js"],
      "deep/**（缺 sub/ 前缀）按搜索根解析 ⇒ 命不中，不排除任何东西");
  });
});

test("② exclude 函数形式：收到的是相对 pattern 静态前缀的路径（另一套基准，别与数组混用）", async () => {
  // 函数形式不是工具能表达的入参（工具只暴露数组），这里直接对 globSync 钉这条实测事实，
  // 并对照数组基准，证明两套基准不同。
  await withDirectory(async (cwd) => {
    await mkdir(join(cwd, "sub/deep"), { recursive: true });
    await writeFile(join(cwd, "sub/a.js"), "x", "utf8");
    await writeFile(join(cwd, "sub/deep/b.js"), "x", "utf8");
    await writeFile(join(cwd, "sub/deep/c.js"), "x", "utf8");

    const seen = [];
    globSync("sub/**/*.js", { cwd, exclude: (p) => { seen.push(p); return false; } });
    // 函数收到裸基名（相对静态前缀 sub/）——这是与数组基准不同的一套坐标系。
    assert.ok(seen.includes("a.js"), `函数形式应收到裸名 a.js，实收 ${JSON.stringify(seen)}`);
    assert.ok(seen.includes("b.js") || seen.includes("c.js"), "函数形式应收到 deep 下的裸基名");

    // 对照：同样意图写成数组的裸 deep/**（相对搜索根）反而不生效 ⇒ 两套基准确实不同。
    const asArrayBare = globSync("sub/**/*.js", { cwd, exclude: ["deep/**"] }).sort();
    assert.deepEqual(asArrayBare, ["sub/a.js", "sub/deep/b.js", "sub/deep/c.js"],
      "数组裸 deep/** 按搜索根解析、不排除；与函数收到的相对路径坐标系不同");
  });
});

test("③ `*` 不匹配点文件", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "a.js"), "x", "utf8");
    await writeFile(join(cwd, ".hidden.js"), "x", "utf8");
    const tools = createFileTools({ cwd });
    const hits = splitGlobOutput(await tools.executeTool("glob", { pattern: "*.js" })).hits;
    assert.deepEqual(hits, ["a.js"], "`*` 不得匹配 .hidden.js");
  });
});

test("③ `**` 跨目录", async () => {
  await withDirectory(async (cwd) => {
    await mkdir(join(cwd, "x/y/z"), { recursive: true });
    await writeFile(join(cwd, "top.js"), "x", "utf8");
    await writeFile(join(cwd, "x/y/z/deep.js"), "x", "utf8");
    const tools = createFileTools({ cwd });
    const hits = splitGlobOutput(await tools.executeTool("glob", { pattern: "**/*.js" })).hits;
    assert.ok(hits.includes("top.js"), "`**` 应命中顶层");
    assert.ok(hits.includes("x/y/z/deep.js"), "`**` 应跨到深层目录");
  });
});

test("③ `{a,b}` 花括号展开", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "a.log"), "x", "utf8");
    await writeFile(join(cwd, "b.txt"), "x", "utf8");
    await writeFile(join(cwd, "c.md"), "x", "utf8");
    const tools = createFileTools({ cwd });
    const both = splitGlobOutput(await tools.executeTool("glob", { pattern: "**/*.{log,txt}" })).hits;
    assert.deepEqual(both.sort(), ["a.log", "b.txt"], "{log,txt} 应展开命中两类");
    const onlyMd = splitGlobOutput(await tools.executeTool("glob", { pattern: "**/*.md" })).hits;
    assert.deepEqual(onlyMd, ["c.md"]);
  });
});

test("上限截断：>1000 条时只列前 1000 条并给「共 N 条」截断提示", async () => {
  await withDirectory(async (cwd) => {
    const n = GLOB_MAX_RESULTS + 5;
    const files = [];
    for (let i = 0; i < n; i += 1) files.push(`f${String(i).padStart(5, "0")}.dat`);
    await Promise.all(files.map((f) => writeFile(join(cwd, f), "x", "utf8")));
    const tools = createFileTools({ cwd });
    const out = String(await tools.executeTool("glob", { pattern: "*.dat" }));
    const { hits, notes } = splitGlobOutput(out);
    assert.equal(hits.length, GLOB_MAX_RESULTS, `只应显示 ${GLOB_MAX_RESULTS} 条`);
    const trunc = notes.find((line) => line.includes("已截断"));
    assert.ok(trunc, "应有一行截断提示");
    assert.match(trunc, new RegExp(`共 ${n} 条`, "u"), `截断提示应说明共 ${n} 条`);
    assert.match(trunc, /收窄/u, "截断提示应给收窄建议");
  });
});

test("逐条 allowRead：被拒的条目只计数、出现在尾部说明里", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "keep.js"), "x", "utf8");
    await writeFile(join(cwd, "drop.js"), "x", "utf8");
    const tools = createFileTools({
      cwd,
      allowRead: (abs) => !abs.endsWith("drop.js"),
    });
    const out = String(await tools.executeTool("glob", { pattern: "*.js" }));
    const { hits, notes } = splitGlobOutput(out);
    assert.deepEqual(hits, ["keep.js"], "drop.js 应被 allowRead 拒掉，不出现在命中里");
    assert.ok(notes.some((line) => line.includes("1 条被宿主读取边界拒绝")),
      `应有一行说明被拒 1 条，实得 ${JSON.stringify(notes)}`);
  });
});

test("glob 内置排除表覆盖 node_modules/dist/build/target/vendor/.git 与点目录", async () => {
  await withDirectory(async (cwd) => {
    await mkdir(join(cwd, "node_modules/pkg"), { recursive: true });
    await mkdir(join(cwd, "dist"), { recursive: true });
    await mkdir(join(cwd, ".cache"), { recursive: true });
    await writeFile(join(cwd, "src.js"), "x", "utf8");
    await writeFile(join(cwd, "node_modules/pkg/i.js"), "x", "utf8");
    await writeFile(join(cwd, "dist/out.js"), "x", "utf8");
    await writeFile(join(cwd, ".cache/c.js"), "x", "utf8");
    const tools = createFileTools({ cwd });
    const hits = splitGlobOutput(await tools.executeTool("glob", { pattern: "**/*.js" })).hits;
    assert.deepEqual(hits, ["src.js"], `内置排除表应滤掉 node_modules/dist/点目录，实得 ${JSON.stringify(hits)}`);
    // 内置表内容自检（防被悄悄改小）。
    assert.deepEqual(
      [...BUILTIN_GLOB_EXCLUDES].sort(),
      ["**/.*/**", ".git/**", "build/**", "dist/**", "node_modules/**", "target/**", "vendor/**"],
    );
  });
});

test("无命中给（无命中），pattern 非法给错误文本而非抛", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    const empty = String(await tools.executeTool("glob", { pattern: "**/*.nope" }));
    assert.ok(empty.includes("（无命中）"), "无命中应统一（无命中）");
    assert.ok(empty.endsWith("与点目录"), "无命中仍回显作用域");
    // globSync 对字面量特殊字符不抛（按字面处理 ⇒ 无命中）；真正的错误通道是入参不是字符串。
    const literal = String(await tools.executeTool("glob", { pattern: "[" }));
    assert.ok(literal.includes("（无命中）"), `[ 应按字面无命中而非抛，实得 ${literal.slice(0, 40)}`);
    const missing = String(await tools.executeTool("glob", {}));
    assert.ok(missing.startsWith("错误："), "缺 pattern 应返回错误文本");
    const notString = String(await tools.executeTool("glob", { pattern: 42 }));
    assert.ok(notString.startsWith("错误："), "pattern 非字符串应返回错误文本");
  });
});

test("S1 作用域回显把用户传的 exclude 也列出来（契约承诺「排除了什么」）", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "a.js"), "x", "utf8");
    const tools = createFileTools({ cwd });
    const out = String(await tools.executeTool("glob", { pattern: "*.js", exclude: ["secret/**", "*.map"] }));
    const last = out.split("\n").at(-1);
    assert.ok(last.includes("以及你指定的 secret/**、*.map"), `回显应列出用户 exclude，实得 ${last}`);
    // 未传 exclude 时不无中生有。
    const plain = String(await tools.executeTool("glob", { pattern: "*.js" }));
    assert.ok(!plain.includes("以及你指定的"), "没传 exclude 时不应出现用户排除段");
  });
});

test("S2 path 非字符串返错误文本（不抛）；字符串坏根不抛且不误报 pattern 无效", async () => {
  await withDirectory(async (cwd) => {
    const tools = createFileTools({ cwd });
    // path 传非字符串：以前 resolveToolPath 在 try 外会抛出去；现在先校验、返错误文本。
    const numPath = String(await tools.executeTool("glob", { pattern: "*.js", path: 42 }));
    assert.ok(numPath.startsWith("错误：") && numPath.includes("path 必须是字符串"),
      `非字符串 path 应返错误文本，实得 ${numPath.slice(0, 50)}`);
    const objPath = String(await tools.executeTool("glob", { pattern: "*.js", path: { a: 1 } }));
    assert.ok(objPath.startsWith("错误：") && objPath.includes("path 必须是字符串"),
      `对象 path 应返错误文本，实得 ${objPath.slice(0, 50)}`);
    // 字符串但指向不存在的目录：不抛，也不能误报成 pattern 无效（旧 catch 会一划到 pattern）。
    // 字符串但指向不存在的目录：不抛、不能误报 pattern 无效，也**不能**被渲染成「（无命中）」——
    // 路径写错必须是搜索根类报错（#219：假阴性比报错贵，模型会把「根不存在」读成「这里没有文件」）。
    const missingRoot = String(await tools.executeTool("glob", { pattern: "*.js", path: "no/such/dir" }));
    assert.match(missingRoot, /^错误：glob 搜索根不可用（(?:ENOENT|ENOTDIR|EACCES|EPERM)）/u,
      `必须命中实现里的「搜索根不可用」那一支，实得 ${missingRoot.slice(0, 60)}`);
    assert.ok(!missingRoot.startsWith("错误：glob pattern 无效"),
      `不存在的目录不得被归为 pattern 无效，实得 ${missingRoot.slice(0, 60)}`);
    assert.ok(!missingRoot.includes("（无命中）"),
      `不存在的目录不得伪装成「无命中」，实得 ${missingRoot.slice(0, 60)}`);
    // 同一支的另一半：根是**文件**而不是目录 ⇒ ENOTDIR，同样不是「无命中」。
    await writeFile(join(cwd, "afile.js"), "// x", "utf8");
    const fileRoot = String(await tools.executeTool("glob", { pattern: "*.js", path: "afile.js" }));
    assert.match(fileRoot, /^错误：glob 搜索根不可用（ENOTDIR）/u,
      `文件当搜索根应给 ENOTDIR，实得 ${fileRoot.slice(0, 60)}`);
  });
});
