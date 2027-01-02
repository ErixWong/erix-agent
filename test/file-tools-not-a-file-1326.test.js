// @ts-check
// issue #1326（P2）：readFile / edit 只有 `isDirectory()` 守卫，没有 `isFile()` 守卫。
//
// 症状：`/dev/zero` 这类**字符设备**不是目录 ⇒ 直接进读取路径。readFile 的「有界读」在这里不成立
// （字符设备不返回有限 size，也永远读不到 EOF）；edit 更直白——它的 `size` 是 0，于是过了 size 检查
// 后 `readFileSync` 无限读。**FIFO** 则在 `open` 上直接阻塞（没有写端时整个 run 挂在那）。
//
// 修法：读之前 stat 并拒绝非普通文件（`!stat.isFile()`）。本测试用 `/dev/zero`（存在才跑）与
// 现场 `mkfifo` 出来的管道各钉一条，并钉住目录旧口径逐字不变、常规文件不受影响。
import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";

import { createFileTools } from "../src/tools/file-tools.js";

// 本 Node 构建里没有 `fs.mkfifo`（`typeof fs.mkfifo === "undefined"`）⇒ 现场造管道走系统 `mkfifo`，
// 取不到就整条 FIFO 用例 skip（零 npm 依赖）。`constants` 从 `node:fs` 默认导出取。
const { constants } = fs;
const execFileAsync = promisify(execFile);
const mkfifoAvailable = await (async () => {
  const probe = await mkdtemp(path.join(tmpdir(), "erix-mkfifo-probe-"));
  try {
    await execFileAsync("mkfifo", [path.join(probe, "p")]);
    return true;
  } catch {
    return false;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
})();

/** @param {(dir: string) => Promise<void>} fn */
async function withDirectory(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), "erix-file-tools-1326-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** @param {string} target */
async function exists(target) {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

test("#1326 readFile 读 /dev/zero：立即报错而不是无限读", { skip: !(await exists("/dev/zero")) }, async () => {
  await withDirectory(async (cwd) => {
    const { executeTool } = createFileTools({ cwd });
    const started = Date.now();
    const result = String(await executeTool("readFile", { path: "/dev/zero" }));
    assert.ok(Date.now() - started < 5000, "必须在读之前就拒掉（不许真的去读）");
    assert.match(result, /不是常规文件/u, `要给出「不是常规文件」的错误：${result.slice(0, 120)}`);
    assert.match(result, /字符设备/u, "错误里要点明目标种类");
    assert.doesNotMatch(result, /^\d+:/u, "不得回出任何正文行");
  });
});

test("#1326 edit 读 /dev/zero：读之前就拒（size=0 也过不了 isFile 守卫）", { skip: !(await exists("/dev/zero")) }, async () => {
  await withDirectory(async (cwd) => {
    const { executeTool } = createFileTools({ cwd });
    const started = Date.now();
    const result = String(await executeTool("edit", {
      path: "/dev/zero",
      edits: [{ oldText: "a", newText: "b" }],
    }));
    assert.ok(Date.now() - started < 5000, "readFileSync(/dev/zero) 永不返回 ⇒ 必须先 stat 再拒");
    assert.match(result, /^错误：/u);
    assert.match(result, /不是常规文件/u);
    assert.match(result, /字符设备/u);
  });
});

test("#1326 FIFO：readFile 与 edit 都不许阻塞在 open 上", { skip: mkfifoAvailable ? false : "本机没有 mkfifo" }, async () => {
  await withDirectory(async (cwd) => {
    const pipe = path.join(cwd, "pipe");
    await execFileAsync("mkfifo", [pipe]);
    const info = await stat(pipe);
    assert.ok(info.isFIFO(), "前提：现场造出来的确实是 FIFO");
    const { executeTool } = createFileTools({ cwd });

    const started = Date.now();
    const readResult = String(await executeTool("readFile", { path: "pipe" }));
    assert.ok(Date.now() - started < 5000, "FIFO 无写端：openSync 会挂死，必须先拒");
    assert.match(readResult, /不是常规文件/u);
    assert.match(readResult, /FIFO/u);

    const editResult = String(await executeTool("edit", { path: "pipe", edits: [{ oldText: "a", newText: "b" }] }));
    assert.match(editResult, /不是常规文件/u);
    assert.match(editResult, /FIFO/u);
  });
});

test("#1326 旧口径不破：目录仍是原句式，常规文件照常读改", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(path.join(cwd, "a.txt"), "alpha\n", "utf8");
    await mkdir(path.join(cwd, "sub"));
    const { executeTool } = createFileTools({ cwd });

    assert.match(String(await executeTool("readFile", { path: "sub" })),
      /^错误：路径是目录：sub（readFile 只读文件；要看目录用 tree）$/u, "目录文案逐字不变");
    assert.match(String(await executeTool("edit", { path: "sub", edits: [{ oldText: "a", newText: "b" }] })),
      /EISDIR/u, "edit 遇目录仍报得出 EISDIR");

    const read = String(await executeTool("readFile", { path: "a.txt" }));
    assert.match(read, /1: alpha/u, "常规文件照旧读得到");
    const edited = String(await executeTool("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "beta" }] }));
    assert.match(edited, /beta/u, "常规文件照旧改得动");
  });
});
