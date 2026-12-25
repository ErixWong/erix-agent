// @ts-check
// issue #1211：MCP 只做宿主的工具源——验证**模型可见面**里根本没有 MCP 概念：
//   · 适配工具以 `<server>__<tool>` 出现（direct）；server schema 大 ⇒ 整场景 deferred，进场景目录段；
//   · 目录段的 scene id / summary 不含 MCP 字样；`scene_tools({scene:"srv_<server>"})` 能装载；
//   · runChat 真的把适配工具交给模型、且系统提示（含目录段）零 `mcp`/`MCP` 字样。
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createCliTools, assembleCliScenes } from "../bin/tools.js";
import { buildCliSystemPrompt } from "../bin/system-prompt.js";
import { runChat } from "../bin/cli.js";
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
