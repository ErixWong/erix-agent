// @ts-check
// issue #1211：MCP 只做宿主的工具源——验证**模型可见面**里根本没有 MCP 概念：
//   · 适配工具以 `<server>__<tool>` 出现（direct）；server schema 大 ⇒ 整场景 deferred，进场景目录段；
//   · 目录段的 scene id / summary 不含 MCP 字样；`scene_tools({scene:"srv_<server>"})` 能装载；
//   · runChat 真的把适配工具交给模型、且系统提示（含目录段）零 `mcp`/`MCP` 字样。
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createCliTools, assembleCliScenes, filterToolsByAllowlist, collectAssembledToolDefinitions } from "../bin/tools.js";
import { buildCliSystemPrompt } from "../bin/system-prompt.js";
import { runChat } from "../bin/cli.js";
import { runRepl } from "../bin/repl.js";
import { closeAllMcpServers, createMcpScenes } from "../bin/mcp.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";

const mockServerPath = fileURLToPath(new URL("../fixtures/mock-mcp-server.mjs", import.meta.url));

async function withTempDir(callback) {
  const dir = await makeTmp("erix-1211-");
  try {
    return await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 两个 server：math（默认 4 个小工具 ⇒ direct）、bulk（超大描述 ⇒ deferred）。名字都不含 mcp。
async function writeTwoServers(dir) {
  const bulkTool = [{ name: "big", description: "z".repeat(20000), inputSchema: { type: "object", properties: {} } }];
  await writeFile(join(dir, ".mcp.json"), JSON.stringify({
    mcpServers: {
      math: { command: "node", args: [mockServerPath] },
      bulk: { command: "node", args: [mockServerPath], env: { MOCK_MCP_TOOLS_JSON: JSON.stringify(bulkTool) } },
    },
  }), "utf8");
}

test("装配后的 direct 工具名是 <server>__<tool>，系统提示与目录段零 mcp/MCP", async () => {
  await withTempDir(async (dir) => {
    await writeTwoServers(dir);
    try {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const cliTools = createCliTools({ cwd: dir });
      const { surface } = assembleCliScenes({ cliTools, mcpScenes: mcp.scenes, enableSceneTools: true });

      const visible = surface.tools().map((t) => t.name);
      // direct：math 的小工具直接可见，命名 `<server>__<tool>`。
      assert.ok(visible.includes("math__echo"), `应含 math__echo，实际：${visible.join(",")}`);
      // deferred：bulk 的大 schema 工具不在 direct 可见面（要经 scene_tools 装载）。
      assert.equal(visible.includes("bulk__big"), false, "deferred 工具不得出现在 direct 可见面");
      // 根本没有名叫 mcp 的工具。
      assert.equal(visible.includes("mcp"), false, "模型可见面不得有名为 mcp 的工具");

      // 目录段：只列 deferred 场景（bulk），且不含任何 MCP 字样。
      const catalog = surface.catalog();
      assert.ok(catalog && catalog.includes("srv_bulk"), `目录段应含 srv_bulk，实际：${catalog}`);
      assert.ok(catalog.includes("外部工具：bulk"), "目录段含 summary");
      assert.equal(catalog.includes("srv_math"), false, "direct 场景不进目录段");
      assert.equal(/mcp/iu.test(catalog), false, "目录段零 mcp/MCP");

      // 系统提示（用不含 mcp 的 cwd）：零 mcp/MCP。
      const { systemPrompt } = buildCliSystemPrompt({ cwd: dir, agents: false, tools: surface.tools() });
      assert.equal(/mcp/iu.test(systemPrompt), false, "系统提示零 mcp/MCP");
    } finally {
      await closeAllMcpServers();
    }
  });
});

test("scene_tools({scene:'srv_bulk'}) 能把 deferred 工具装进可见面", async () => {
  await withTempDir(async (dir) => {
    await writeTwoServers(dir);
    try {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const cliTools = createCliTools({ cwd: dir });
      const { surface } = assembleCliScenes({ cliTools, mcpScenes: mcp.scenes, enableSceneTools: true });
      assert.equal(surface.tools().some((t) => t.name === "bulk__big"), false);
      await surface.executeTool("scene_tools", { scene: "srv_bulk" }, { toolUseId: "load-1" });
      assert.ok(surface.tools().some((t) => t.name === "bulk__big"), "装载后 bulk__big 进可见面");
    } finally {
      await closeAllMcpServers();
    }
  });
});

test("runChat：模型收到的工具面含适配工具、无 mcp 工具，系统提示零 mcp/MCP", async () => {
  await withTempDir(async (dir) => {
    await writeTwoServers(dir);
    const provider = createFakeProvider([{ content: [{ type: "text", text: "done" }] }]);
    try {
      await runChat({
        prompt: "hello",
        cwd: dir,
        configPath: join(dir, ".mcp.json"),
        dir,
        notesDir: join(dir, "notes"),
        skillsDir: join(dir, "skills"),
        provider,
        config: { model: "fake-model", maxOutputTokens: 1000 },
        maxRounds: 1,
        idleTimeout: 0,
        toolOutput: () => {},
      });
      const rawSystem = provider.requests[0]?.system;
      const system = rawSystem?.content ?? rawSystem ?? "";
      assert.equal(/mcp/iu.test(system), false, `系统提示（含目录段）应零 mcp/MCP，实际命中：${(system.match(/.{0,10}mcp.{0,10}/giu) ?? []).join(" | ")}`);
      const tools = provider.requests[0]?.tools;
      const toolList = typeof tools === "function" ? tools() : (tools ?? []);
      const names = toolList.map((t) => t.name ?? t.function?.name);
      assert.ok(names.includes("math__echo"), `工具面应含 math__echo，实际：${names.join(",")}`);
      assert.equal(names.includes("mcp"), false, "工具面不得有名为 mcp 的工具");
    } finally {
      await closeAllMcpServers();
    }
  });
});

// ───── 评审③：初始化抛错也清子进程；deferred 工具被 --tools 认得；/mcp 状态输出 ─────

test("--tools 允许 deferred 的 MCP 工具名（被 knownCandidates 认得，不算未知）", async () => {
  await withTempDir(async (dir) => {
    await writeTwoServers(dir);
    try {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const cliTools = createCliTools({ cwd: dir });
      const { store, surface, selected } = assembleCliScenes({ cliTools, mcpScenes: mcp.scenes, enableSceneTools: true });
      const fullCandidates = collectAssembledToolDefinitions(store, selected);
      assert.ok(fullCandidates.some((d) => d.name === "bulk__big"), "fullCandidates 含 deferred 的 bulk__big");
      const declared = surface.tools(); // direct 面（首轮不含 deferred bulk__big）
      /** @type {string[]} */
      const unknownCalls = [];
      // 只允许 deferred 的 bulk__big：不应被当未知、不应报“过滤后为空”（靠 knownCandidates 认得）。
      const filtered = filterToolsByAllowlist(declared, ["bulk__big"], { knownCandidates: fullCandidates, onUnknown: (m) => unknownCalls.push(m) });
      assert.equal(unknownCalls.some((m) => /bulk__big/u.test(m)), false, `deferred 工具不该被当未知：${unknownCalls.join("|")}`);
      assert.ok(Array.isArray(filtered), "filterToolsByAllowlist 不抛（deferred 名被认得）");
    } finally {
      await closeAllMcpServers();
    }
  });
});

test("初始化抛错（--tools 全未知）也兜底关闭 MCP 子进程（不泄漏）", async () => {
  await withTempDir(async (dir) => {
    const pidPath = join(dir, "mock.pid");
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { mock: { command: "node", args: [mockServerPath], env: { MOCK_MCP_PID_FILE: pidPath } } } }), "utf8");
    const provider = createFakeProvider([{ content: [{ type: "text", text: "done" }] }]);
    let rejected = false;
    try {
      // tools 全未知 ⇒ filterToolsByAllowlist 抛 ⇒ usageError，发生在 createMcpScenes 之后、run 之前。
      await runChat({ prompt: "hello", cwd: dir, configPath: join(dir, ".mcp.json"), dir, notesDir: join(dir, "notes"), skillsDir: join(dir, "skills"), provider, config: { model: "fake-model", maxOutputTokens: 1000 }, maxRounds: 1, idleTimeout: 0, tools: "__no_such_tool__", toolOutput: () => {} });
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, "--tools 全未知应 usageError 抛出");
    assert.ok(existsSync(pidPath), "mock 曾被启动（PID 文件存在）");
    const pid = Number(readFileSync(pidPath, "utf8"));
    let alive = true;
    for (let i = 0; i < 100; i += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `子进程 ${pid} 应已被兜底 closeAll 杀掉`);
  });
});

test("REPL /mcp 输出配置 server 与连接状态（启动装配后为 connected）", async () => {
  await withTempDir(async (dir) => {
    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    let outText = "";
    output.on("data", (chunk) => { outText += String(chunk); });
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { mock: { command: "node", args: [mockServerPath] } } }), "utf8");
    try {
      const run = runRepl(["--session", "repl-mcp", "--dir", dir, "--config", join(dir, ".mcp.json")], {
        input,
        output,
        errorOutput,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async () => ({ finalText: "done", messages: [], rounds: 1, usage: { input_tokens: 0, output_tokens: 0 }, compactionStats: [] }),
      });
      input.end("/mcp\n/exit\n");
      await run;
      assert.match(outText, /MCP server 状态：/u, `/mcp 应打印状态标题，实际：${outText}`);
      assert.match(outText, /  - mock：connected/u, `启动装配后 mock 应为 connected，实际：${outText}`);
    } finally {
      input.destroy();
      output.destroy();
      errorOutput.destroy();
      await closeAllMcpServers();
    }
  });
});
