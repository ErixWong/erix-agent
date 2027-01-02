// @ts-check
// issue #1300：edit 的命中计数必须把**重叠出现**也算进去。
//
// 原实现在数命中时按 needle 长度前进（`at + needle.length`），于是 `"aaa"` 里的 `"aa"`
// 只数到第 0 处、第二处（第 1 处，与第一处重叠）被跳过 ⇒ `hits.length > 1` 这条唯一性守卫
// 恰好在最歧义的文本上被绕过：edit 会静默替换第一处，而用户以为它唯一。
// 修法是把步进改成 `at + 1`，同时保留 `EDIT_HIT_COUNT_CAP` 上限（最坏情况仍受 CAP 约束）。
import assert from "node:assert/strict";
import test from "node:test";
import { rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmp } from "../helpers/tmp.js";

import {
  createFileTools,
  EDIT_HIT_COUNT_CAP,
  EDIT_MAX_FILE_BYTES,
} from "../../src/tools/file-tools.js";

/**
 * 在临时目录里跑一段用例，结束即删（与 test/tools/file-tools.test.js 同写法）。
 *
 * @param {(cwd: string) => Promise<void>} callback
 * @returns {Promise<void>}
 */
async function withDirectory(callback) {
  const directory = await makeTmp("erix-edit-hits-");
  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("重叠出现算多处：'aaa' 里的 'aa' 必须报 2 处并拒绝，且不落盘（#1300）", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "overlap.txt"), "aaa", "utf8");
    const { executeTool } = createFileTools({ cwd });

    const output = String(await executeTool("edit", {
      path: "overlap.txt",
      edits: [{ oldText: "aa", newText: "X" }],
    }));

    assert.match(output, /^错误：edit 第 1 条命中了 2 处（要求恰好 1 处）/u, `重叠出现必须计为 2 处，实际：${output}`);
    assert.match(output, /不唯一/u, "文案要说明不唯一");
    assert.match(output, /加上下文/u, "文案要给下一步");
    assert.equal(readFileSync(join(cwd, "overlap.txt"), "utf8"), "aaa", "拒绝后不得写盘");
  });
});

test("重叠出现不止一处时按实际计数报告：'aaaaa' 里的 'aaa' 是 3 处（#1300）", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "overlap3.txt"), "aaaaa", "utf8");
    const { executeTool } = createFileTools({ cwd });

    const output = String(await executeTool("edit", {
      path: "overlap3.txt",
      edits: [{ oldText: "aaa", newText: "X" }],
    }));

    assert.match(output, /命中了 3 处（要求恰好 1 处）/u, `3 处重叠出现都要计入，实际：${output}`);
    assert.equal(readFileSync(join(cwd, "overlap3.txt"), "utf8"), "aaaaa");
  });
});

test("真唯一的短文本不被误伤：'l2' 在 'l1\\nl2\\n' 里仍然恰好 1 处并成功改写（#1300 的反向守卫）", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "unique.txt"), "l1\nl2\n", "utf8");
    const { executeTool } = createFileTools({ cwd });

    const output = String(await executeTool("edit", {
      path: "unique.txt",
      edits: [{ oldText: "l2", newText: "TWO" }],
    }));

    assert.doesNotMatch(output, /^错误：/u, `唯一命中不该报错，实际：${output}`);
    assert.equal(readFileSync(join(cwd, "unique.txt"), "utf8"), "l1\nTWO\n");
  });
});

test("不重叠的多处仍报多处（原口径不变，#1300 只补重叠）", async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, "twice.txt"), "ab\nab\n", "utf8");
    const { executeTool } = createFileTools({ cwd });

    const output = String(await executeTool("edit", {
      path: "twice.txt",
      edits: [{ oldText: "ab", newText: "X" }],
    }));

    assert.match(output, /命中了 2 处（要求恰好 1 处）.*第 1、2 行/us, `不重叠的 2 处照旧报错，实际：${output}`);
  });
});

test("EDIT_HIT_COUNT_CAP 仍生效：逼近 4 MiB 的超大文件 + 短 needle 不数完全部命中，且耗时受控（#1300 性能口径）", async () => {
  await withDirectory(async (cwd) => {
    const name = "huge.txt";
    // 比整文件载入上限小一点，确保走的是「读得下、但要数命中」这条路径。
    const size = EDIT_MAX_FILE_BYTES - 1;
    await writeFile(join(cwd, name), "a".repeat(size), "utf8");
    const { executeTool } = createFileTools({ cwd });

    const startedAt = Date.now();
    const output = String(await executeTool("edit", {
      path: name,
      edits: [{ oldText: "aa", newText: "X" }],
    }));
    const elapsed = Date.now() - startedAt;

    assert.match(
      output,
      new RegExp(`命中了 ${EDIT_HIT_COUNT_CAP}\\+ 处（要求恰好 1 处）`, "u"),
      `到量级就报「${EDIT_HIT_COUNT_CAP}+」并停下，实际：${output}`,
    );
    assert.ok(elapsed < 10_000, `步进改成 at + 1 后最坏情况必须仍受 CAP 约束，实测 ${elapsed}ms`);
  });
});
