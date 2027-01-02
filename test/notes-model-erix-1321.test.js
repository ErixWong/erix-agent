// @ts-check
// issue #1321（P1）：notes 的 scope（notesDir / notesStore / runId）只能来自引擎侧注入，
// 不能由模型从工具入参里带进来。
//
// 症状：`injectedNotesDir` / `injectedNotesStore` 直读 `input.__erix`——一个普通字符串键。
// 模型在入参里拼 `__erix: { notesDir: "/somewhere", notesStore: {...} }` 就能把笔记写到宿主任意
// 目录，或让工具去调它自己送进来的函数；而 `__erix` 又靠 `internalInputFields` 豁免过了
// `additionalProperties: false`，这条通道没被挡住。
//
// 修法：引擎注入改走专属 Symbol 键（模型经 JSON 往返造不出 Symbol），并关掉 `__erix` 的校验豁免。
// 宿主直调独立执行器时的 `input.__erix` seam 保留（那是公开契约，不是模型通道）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createBuiltinNotesTools, note_take } from "../src/tools/notes.js";
import { createFileNotesStore } from "../src/store/notes.js";
import { assembleToolSurface } from "../src/tools/surface.js";

/** @param {(dir: string) => Promise<void>} fn */
async function withDirectory(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), "erix-notes-1321-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 记录被调了几次的假 store（形状齐，但一调就记名，用来证「模型塞的 store 没被用」）。 */
function spyStore(root) {
  const backing = createFileNotesStore({ dir: root });
  const calls = [];
  /** @type {Record<string, Function>} */
  const out = {};
  for (const method of ["write", "read", "list", "complete", "revoke", "purge"]) {
    out[method] = async (request) => {
      calls.push(method);
      return backing[method](request);
    };
  }
  return { store: out, calls };
}

test("#1321 模型经工具入参带的 __erix（notesDir / notesStore / runId）被忽略", async () => {
  await withDirectory(async (directory) => {
    const bound = path.join(directory, "bound");
    const forged = path.join(directory, "forged");
    const spy = spyStore(forged);
    const builtin = createBuiltinNotesTools({ notesDir: bound, runId: "bound-run" });

    const taken = JSON.parse(await builtin.executeTool("note_take", {
      key: "answer",
      content: "real",
      __erix: { runId: "forged-run", notesDir: forged, notesStore: spy.store },
    }));
    assert.equal(taken.status, "found", "带伪造 __erix 也应正常写入（被忽略，不是报错）");

    // 落在绑定 scope：bound/<hash of bound-run>/answer.json，而伪造 store 一次都没被调。
    assert.deepEqual(spy.calls, [], "模型送进来的 notesStore 不得被工具调用");
    const readBack = JSON.parse(await builtin.executeTool("note_read", { key: "answer" }));
    assert.equal(readBack.value, "real", "读回的也是绑定 scope 里的那条");

    // 伪造目录里什么都没写出（notesDir 没被模型的话牵着走）。
    await assert.rejects(
      readFile(path.join(forged, "run", "forged-run", "answer.json"), "utf8"),
      "伪造 notesDir / runId 不得生效",
    );
  });
});

test("#1321 lifecycle 面上伪造的 __erix 同样进不了 scope", async () => {
  await withDirectory(async (directory) => {
    const builtin = createBuiltinNotesTools({ notesDir: directory, runId: "bound-run" });
    await builtin.executeTool("note_take", { key: "k", content: "v" });
    const forged = path.join(directory, "forged");
    const spy = spyStore(forged);
    const completion = await builtin.lifecycle.onRunComplete({
      __erix: { runId: "forged-run", notesDir: forged, notesStore: spy.store },
    });
    assert.deepEqual(completion.errors, []);
    assert.deepEqual(spy.calls, [], "lifecycle 也不得用模型/宿主伪造的 store");
    // 结清发生在绑定 scope 的记录上。
    const scopeDir = path.join(directory, "run");
    const dirs = await readdir(scopeDir);
    const files = await readdir(path.join(scopeDir, dirs[0]));
    assert.ok(files.some((name) => name.endsWith(".json")), "绑定 scope 里有记录");
  });
});

test("#1321 装配面上模型侧 __erix 被 schema 校验拒掉（豁免后门已关）", async () => {
  await withDirectory(async (directory) => {
    const builtin = createBuiltinNotesTools({ notesDir: directory, runId: "surface-run" });
    const surface = assembleToolSurface({ parts: [builtin] });
    assert.ok(
      surface.definitions.some((definition) => definition.name === "note_take"),
      "前提：notes 面已装配",
    );

    const forged = await surface.executeTool("note_take", {
      key: "k",
      content: "v",
      __erix: { runId: "forged-run", notesDir: path.join(directory, "forged") },
    });
    // 校验层的既有信封形状：多余键直接返回 `Tool <name> input has unknown field "<key>"`。
    const text = typeof forged === "string" ? forged : JSON.stringify(forged);
    assert.match(text, /unknown field .*__erix/u, "模型侧 __erix 必须被判为非法输入");
    assert.doesNotMatch(text, /"status":"found"/u, "伪造的 __erix 不得被当成正常写入成功");

    // 同一条面上的正当调用仍走引擎注入的 scope。
    const ok = JSON.parse(await surface.executeTool("note_take", { key: "ok", content: "v" }));
    assert.equal(ok.status, "found", "引擎注入在场 ⇒ 正常写入");
  });
});

test("#1321 宿主 seam 不破：独立执行器仍认宿主直传的 __erix", async () => {
  await withDirectory(async (directory) => {
    const status = JSON.parse(await note_take({
      key: "host-key",
      content: "host-value",
      __erix: { runId: "host-run", notesDir: directory },
    })).status;
    assert.equal(status, "found", "宿主直调独立执行器的 __erix seam 必须保留");
  });
});
