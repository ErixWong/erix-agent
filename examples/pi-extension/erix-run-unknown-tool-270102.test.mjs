// issue #1341（代号 270102-05）：未知名工具的结果必须记成**结构化失败**。
//
// 现象：模型调未知名工具（实测 `read_file`，正确名 `readFile`）时，库面对未注册名字返回
// 字符串 `Unknown tool: read_file`（src/tools/registry.js，不抛——test/tools-surface.test.js 钉死）。
// 宿主 erix-run-core.js 的 executeTool 原本把这串文本原样交回，引擎 normalizeExecutionResult
// 对「非 Error、无 content 键」的返回值一律记 success:true ⇒ 明确失败长得和正常结果一样。
//
// 修法：宿主拿到 `Unknown tool: ` 开头的文本时返回 { content, success:false }，让引擎记成
// success:false。本测试钉两件事：① 未知名 ⇒ 对象且 success===false、content 含原文；
// ② 真实工具名 ⇒ 仍是字符串（成功路径不变，不能误伤）。
//
// 全离线：真 lib（src/index.js + bin/tools.js）+ 临时 cwd，不触网。

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as binTools from "../../bin/tools.js";
import * as libIndex from "../../src/index.js";
import * as core from "./erix-run-core.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 真 lib 形状（与 loadErixAgent 的返回同构：index + binTools）。 */
function realLib() {
  return { source: "file://real-lib", libEntry: path.join(repoRoot, "src/index.js"), index: libIndex, binTools };
}

async function tempDir(prefix = "erix-run-unknown-tool-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  test.after?.(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("未知名工具：宿主 executeTool 返回结构化失败（success:false + content 含原文）", async () => {
  const cwd = await tempDir();
  const events = [];
  const tools = core.createInnerTools({
    lib: realLib(),
    cwd,
    runId: "unk-1",
    sessionDir: await tempDir(),
    notes: false,
    onToolEvent: (info) => events.push(info),
  });

  const result = await tools.executeTool({ id: "t1", name: "read_file", input: {} });

  // 必须是对象，不是字符串——字符串会被引擎归一成 success:true。
  assert.equal(typeof result, "object", "未知名必须返回结构化结果对象，不能是裸字符串");
  assert.notEqual(result, null);
  assert.equal(result.success, false, "success 必须为 false，宿主据此统计失败率");
  assert.match(String(result.content ?? ""), /Unknown tool: read_file/u, "content 必须原样带上库面给的错误文本");

  // 事件面上也要记成错误（phase:end + isError:true）。
  const end = events.find((e) => e.phase === "end");
  assert.ok(end, "必须发一条 end 事件");
  assert.equal(end.name, "read_file");
  assert.equal(end.isError, true, "end 事件必须 isError:true");
});

test("真实工具名：宿主 executeTool 仍是字符串（成功路径不变）", async () => {
  const cwd = await tempDir();
  const tools = core.createInnerTools({
    lib: realLib(),
    cwd,
    runId: "unk-2",
    sessionDir: await tempDir(),
    notes: false,
  });

  const result = await tools.executeTool({ id: "t2", name: "exec", input: { command: "printf ok-270102" } });

  assert.equal(typeof result, "string", "成功路径必须仍返回裸字符串，不能误伤成对象");
  assert.match(result, /ok-270102/u, "真实工具的输出必须原样返回");
});
