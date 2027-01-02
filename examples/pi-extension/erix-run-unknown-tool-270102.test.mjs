// issue #1341（代号 270102-05）：未知名工具的结果必须记成**结构化失败**，且判据按挂载定义、不误杀。
//
// 现象：模型调未知名工具（实测 `read_file`，正确名 `readFile`）时，库面对未注册名字返回
// 字符串 `Unknown tool: read_file`（src/tools/registry.js，不抛——test/tools-surface.test.js 钉死）。
// 宿主 erix-run-core.js 的 executeTool 原本把这串文本原样交回，引擎 normalizeExecutionResult
// 对「非 Error、无 content 键」的返回值一律记 success:true ⇒ 明确失败长得和正常结果一样。
//
// 修法：宿主拿到结果后，若**请求的工具名不在本次挂载的工具定义里** ⇒ 返回 { content, success:false }，
// 让引擎记成 success:false。判据是「名字在不在定义里」，不是「输出文本像不像错误」——后者会误杀
// 任何以 `Unknown tool: ` 开头的合法输出（评审 should-fix）。
//
// 本测试钉四件事：
//   ① 未知名 ⇒ 对象且 success===false、content 含原文、end 事件 isError:true；
//   ② 真实工具名 ⇒ 仍是字符串（成功路径不变）；
//   ③ 不误杀：注册工具返回一段以 `Unknown tool: ` 开头的文本 ⇒ 仍是字符串，不是 success:false 对象；
//   ④ 引擎侧记账：走完整引擎 loop，未知名工具的结果块 `erix.success === false`。
//
// 全离线：真 lib（src/index.js + bin/tools.js）+ 临时 cwd + 假 provider + 内存 store，不触网。

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as binTools from "../../bin/tools.js";
import * as libIndex from "../../src/index.js";
import * as core from "./erix-run-core.js";
import { runDirect } from "../../test/helpers/run-direct.js";
import { createFakeProvider } from "../../test/helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 真 lib 形状（与 loadErixAgent 的返回同构：index + binTools）。 */
function realLib() {
  return { source: "file://real-lib", libEntry: path.join(repoRoot, "src/index.js"), index: libIndex, binTools };
}

/**
 * 假 lib：只挂一个名叫 `exec` 的工具，其 executor 原样吐 `returnText`。
 * 用来造「注册工具输出一段以 `Unknown tool: ` 开头的合法文本」这种误杀现场（③）。
 * 其余装配（assembleToolSurface）仍走真 binTools，保证与真宿主同一条装配链。
 */
function stubLibReturning(returnText) {
  return {
    source: "file://stub-lib",
    index: libIndex,
    binTools: {
      ...binTools,
      createCliTools: () => ({
        definitions: [{ name: "exec", description: "stub exec", inputSchema: { type: "object", properties: {} } }],
        executeTool: async () => returnText,
      }),
    },
  };
}

function tempDir(prefix = "erix-run-unknown-tool-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("① 未知名工具：宿主 executeTool 返回结构化失败（success:false + content 含原文）", async () => {
  const cwd = tempDir();
  const events = [];
  const tools = core.createInnerTools({
    lib: realLib(),
    cwd,
    runId: "unk-1",
    sessionDir: tempDir(),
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

test("② 真实工具名：宿主 executeTool 仍是字符串（成功路径不变）", async () => {
  const cwd = tempDir();
  const tools = core.createInnerTools({
    lib: realLib(),
    cwd,
    runId: "unk-2",
    sessionDir: tempDir(),
    notes: false,
  });

  const result = await tools.executeTool({ id: "t2", name: "exec", input: { command: "printf ok-270102" } });

  assert.equal(typeof result, "string", "成功路径必须仍返回裸字符串，不能误伤成对象");
  assert.match(result, /ok-270102/u, "真实工具的输出必须原样返回");
});

test("③ 不误杀：注册工具输出以 `Unknown tool: ` 开头的合法文本 ⇒ 仍是字符串", async () => {
  const cwd = tempDir();
  // 一个名叫 exec 的注册工具，吐出一段恰好以 `Unknown tool: ` 开头的合法输出（如脚本自己的措辞）。
  const legitOutput = "Unknown tool: foo is not a real command, but this is exec's legit stdout\n";
  const tools = core.createInnerTools({
    lib: stubLibReturning(legitOutput),
    cwd,
    runId: "unk-3",
    sessionDir: tempDir(),
    notes: false,
  });

  const result = await tools.executeTool({ id: "t3", name: "exec", input: {} });

  assert.equal(typeof result, "string", "exec 是注册工具 ⇒ 必须返回字符串，不得被文本前缀判据误杀成 success:false 对象");
  assert.equal(result, legitOutput, "必须逐字等于工具原样输出");
  // 反向锁：旧实现（`/^Unknown tool: /` 判文本）在这里会返回 success:false 对象，本断言把它判红。
  assert.notEqual(
    typeof result === "object" ? result.success : undefined,
    false,
    "注册工具的合法输出不得被记成结构化失败（评审 should-fix）",
  );
});

test("④ 引擎侧记账：未知名工具走完整 loop ⇒ 结果块 erix.success === false", async () => {
  const cwd = tempDir();
  // 真宿主的 executeTool（含本次修的名集合判据）接到引擎 loop 上；工具面（inner.tools）不含 read_file。
  const inner = core.createInnerTools({
    lib: realLib(),
    cwd,
    runId: "unk-engine",
    sessionDir: tempDir(),
    notes: false,
  });

  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "call-unknown", name: "read_file", input: { path: "a.txt" } }],
      stopReason: "tool_use",
      usage: { input_tokens: 5, output_tokens: 3 },
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } },
  ]);
  const store = createMemoryTranscriptStore();

  await runDirect({
    provider,
    tools: inner.tools,
    executeTool: (execution) => inner.executeTool(execution),
    store,
    runId: "unk-engine",
    maxRounds: 4,
    config: {
      input: {},
      folding: { context: { budgetTokens: 1_000_000, keepRounds: 1 } },
      run: { completion: false },
    },
  });

  // 从落账的 tool_result 块里取这一发的 erix.success（走引擎自己的归一化 + 落盘，不是断言常量）。
  const records = await store.load("unk-engine");
  let found;
  for (const record of records) {
    for (const message of record.messages ?? []) {
      for (const block of message.content ?? []) {
        if (block.type === "tool_result" && block.tool_use_id === "call-unknown") {
          found = block;
        }
      }
    }
  }
  assert.ok(found, "账本里必须有一条 call-unknown 的 tool_result 块");
  assert.equal(found.erix?.success, false, `未知名工具的结果块必须 erix.success:false，实测 ${JSON.stringify(found.erix)}`);
});
