// @ts-check
// issue #1211：MCP 只做宿主的工具源——`createMcpScenes` 把每个 server 适配成一个普通场景（一组
// canonical tool definition），不再有任何模型可见的 `mcp` 代理工具。本测覆盖：配置解析/错误语义、
// 每 server 一个 scene、工具名 sanitize 与唯一、inputSchema 顶层兜底、`exposure` 阈值（auto）、
// execute 路由到对应 server 工具、`status()`、失败/空 server 跳过（记进 errors）、HTTP 传输语义。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { makeTmp } from "./helpers/tmp.js";

import {
  callMcpServerTool,
  closeAllMcpServers,
  createMcpScenes,
  createMcpStatus,
  getMcpPoolStatus,
  listMcpServerTools,
  loadMcpConfig,
  resolveMcpConfigPath,
  truncateResult,
} from "../bin/mcp.js";

const mockServerPath = fileURLToPath(
  new URL("../fixtures/mock-mcp-server.mjs", import.meta.url),
);
const mockHttpServerPath = fileURLToPath(
  new URL("../fixtures/mock-mcp-http-server.mjs", import.meta.url),
);

async function withTempDir(callback) {
  const dir = await makeTmp("erix-mcp-test-");
  try {
    return await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function writeMcpConfig(dir, servers) {
  return writeFile(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: servers }, null, 2),
    "utf8",
  );
}

async function withMcpCleanup(callback) {
  try {
    return await callback();
  } finally {
    await closeAllMcpServers();
  }
}

async function waitForProcessExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`进程 ${pid} 仍在运行`);
}

async function startMockHttpServer() {
  const mod = await import(mockHttpServerPath);
  const { server, port } = await mod.start();
  return { server, port };
}

// 把注入自定义 tools/list 的 mock server 写成一段配置（env 里塞 MOCK_MCP_TOOLS_JSON）。
function mockWithEnv(tools) {
  return {
    command: "node",
    args: [mockServerPath],
    env: { MOCK_MCP_TOOLS_JSON: JSON.stringify(tools) },
  };
}

// ───────────────────────── 配置路径 / 解析（与代理无关，保留） ─────────────────────────

test("resolveMcpConfigPath resolves explicit path", () => {
  assert.equal(resolveMcpConfigPath("/tmp/explicit.json"), "/tmp/explicit.json");
  assert.equal(resolveMcpConfigPath("/tmp/explicit.json", "/other"), "/tmp/explicit.json");
});

test("resolveMcpConfigPath returns null without any config (isolated home)", async () => {
  await withTempDir(async (dir) => {
    assert.equal(resolveMcpConfigPath(undefined, dir, dir), null);
  });
});

test("resolveMcpConfigPath finds .mcp.json in cwd", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, {});
    assert.equal(resolveMcpConfigPath(undefined, dir, dir), join(dir, ".mcp.json"));
  });
});

test("loadMcpConfig returns null when no config is found", async () => {
  await withTempDir(async (dir) => {
    assert.equal(loadMcpConfig(undefined, dir, dir), null);
  });
});

test("loadMcpConfig loads a valid mcpServers config", async () => {
  await withTempDir(async (dir) => {
    const servers = { mock: { command: "node", args: [mockServerPath] } };
    await writeMcpConfig(dir, servers);
    const config = loadMcpConfig(undefined, dir, dir);
    assert.deepEqual(config, { mcpServers: servers });
  });
});

test("loadMcpConfig throws when mcpServers is missing", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, ".mcp.json"), "{}", "utf8");
    assert.throws(() => loadMcpConfig(undefined, dir, dir), /缺少 mcpServers/);
  });
});

test("loadMcpConfig throws on invalid JSON", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, ".mcp.json"), "{ not json", "utf8");
    assert.throws(() => loadMcpConfig(undefined, dir, dir), /读取 MCP 配置失败/);
  });
});

test("truncateResult keeps short text and truncates long text with a note", () => {
  assert.equal(truncateResult("hello"), "hello");
  const long = "x".repeat(5000);
  const truncated = truncateResult(long, 100);
  assert.ok(truncated.startsWith("x".repeat(100)));
  assert.match(truncated, /\[结果已截断，共 5000 字符\]$/);
  assert.equal(/mcp/iu.test(truncated), false, "截断标记不得含 MCP（模型可见）");
});

// ───────────────────────── createMcpScenes：enabled / error / 场景形状 ─────────────────────────

test("createMcpScenes is disabled without config (no scenes, no error)", async () => {
  await withTempDir(async (dir) => {
    const mcp = await createMcpScenes({ cwd: dir, home: dir });
    assert.equal(mcp.enabled, false);
    assert.equal(mcp.error, undefined);
    assert.deepEqual(mcp.scenes, []);
    assert.deepEqual(mcp.errors, []);
    assert.deepEqual(mcp.servers, []);
    assert.equal(typeof mcp.status, "function");
    assert.equal(typeof mcp.closeAll, "function");
  });
});

test("createMcpScenes is disabled when config is invalid (carries error)", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, ".mcp.json"), "{ not json", "utf8");
    const mcp = await createMcpScenes({ cwd: dir, home: dir });
    assert.equal(mcp.enabled, false);
    assert.ok(mcp.error);
    assert.deepEqual(mcp.scenes, []);
  });
});

test("createMcpScenes makes one scene per server with srv_ id and single-line summary", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, {
      alpha: { command: "node", args: [mockServerPath] },
      beta: { command: "node", args: [mockServerPath] },
    });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      assert.equal(mcp.enabled, true);
      assert.deepEqual(mcp.servers.slice().sort(), ["alpha", "beta"]);
      assert.deepEqual(mcp.scenes.map((s) => s.id).sort(), ["srv_alpha", "srv_beta"]);
      const alpha = mcp.scenes.find((s) => s.id === "srv_alpha");
      // 默认 mock server 有 4 个工具；summary 单行、含工具数、不含 MCP 字样。
      assert.equal(alpha.summary, "外部工具：alpha（4 个工具）");
      assert.match(alpha.summary, /^外部工具：[^\n]*（\d+ 个工具）$/u);
      assert.ok(!/mcp/iu.test(alpha.summary), "summary 不得出现 MCP 字样");
      assert.ok(!/mcp/iu.test(alpha.id), "scene id 不得出现 MCP 字样");
    });
  });
});

// ───────────────────────── 工具名 sanitize / 唯一 / 截断 ─────────────────────────

test("adapter sanitizes server/tool names into <server>__<tool>", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { "my srv!": { command: "node", args: [mockServerPath] } });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      assert.equal(mcp.scenes.length, 1);
      // "my srv!" → sanitize "my_srv_"；scene id "srv_my_srv_"。
      assert.equal(mcp.scenes[0].id, "srv_my_srv_");
      const names = mcp.scenes[0].definitions.map((d) => d.name);
      // "my_srv_" + "__" + "echo" → "my_srv___echo"。
      assert.ok(names.includes("my_srv___echo"), `实际：${names.join(",")}`);
      assert.ok(names.every((n) => /^[A-Za-z0-9_-]+$/.test(n)), "工具名只留 [A-Za-z0-9_-]");
    });
  });
});

test("adapter truncates over-long names to <=64 with an 8-char hash suffix", async () => {
  await withTempDir(async (dir) => {
    const longServer = "A".repeat(70);
    await writeMcpConfig(dir, { [longServer]: mockWithEnv([
      { name: "x".repeat(60), description: "d", inputSchema: { type: "object", properties: {} } },
    ]) });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const scene = mcp.scenes[0];
      assert.ok(scene.id.length <= 64, `scene id 长度应 ≤64，实际 ${scene.id.length}`);
      assert.equal(scene.id.length, 64);
      assert.match(scene.id, /_[0-9a-f]{8}$/u, "截断后应附 8 位短 hash");
      const toolName = scene.definitions[0].name;
      assert.ok(toolName.length <= 64, `工具名长度应 ≤64，实际 ${toolName.length}`);
      assert.match(toolName, /_[0-9a-f]{8}$/u);
    });
  });
});

test("adapter records an error and skips a server whose sanitized scene id collides", async () => {
  await withTempDir(async (dir) => {
    // "p.q" 与 "p_q" sanitize 后都是 "p_q" ⇒ scene id "srv_p_q" 撞名，跳过后者（"p_q"）。
    await writeMcpConfig(dir, {
      "p.q": { command: "node", args: [mockServerPath] },
      p_q: { command: "node", args: [mockServerPath] },
    });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      assert.equal(mcp.scenes.length, 1);
      assert.equal(mcp.scenes[0].id, "srv_p_q");
      const skip = mcp.errors.find((e) => e.server === "p_q");
      assert.ok(skip, `应记录 p_q 撞名跳过，实际 errors：${JSON.stringify(mcp.errors)}`);
    });
  });
});

// ───────────────────────── inputSchema 兜底 / description 兜底 ─────────────────────────

test("adapter applies inputSchema top-level fallbacks (no invented property types)", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: mockWithEnv([
      { name: "no_schema", description: "d1" },
      { name: "no_type", description: "d2", inputSchema: { properties: { x: { type: "string" } }, required: ["x", "ghost"] } },
      { name: "bad_props", description: "d3", inputSchema: { type: "object", properties: "nope" } },
      { name: "raw_prop", description: "d4", inputSchema: { type: "object", properties: { u: {} } } },
    ]) });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const byName = Object.fromEntries(mcp.scenes[0].definitions.map((d) => [d.name, d]));
      // 无 inputSchema ⇒ {type:"object",properties:{}}，且没有 required 键。
      assert.deepEqual(byName.mock__no_schema.inputSchema, { type: "object", properties: {} });
      // 缺 type ⇒ 补 object；required 过滤成只留 properties 里有的（ghost 被剔除）。
      assert.equal(byName.mock__no_type.inputSchema.type, "object");
      assert.deepEqual(byName.mock__no_type.inputSchema.required, ["x"]);
      // properties 非对象 ⇒ {}。
      assert.deepEqual(byName.mock__bad_props.inputSchema.properties, {});
      // 缺类型的 property 原样透传，绝不发明类型。
      assert.deepEqual(byName.mock__raw_prop.inputSchema.properties.u, {});
    });
  });
});

test("adapter falls back the description when the server gives an empty one", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: mockWithEnv([
      { name: "t1", description: "", inputSchema: { type: "object", properties: {} } },
      { name: "t2", description: "   ", inputSchema: { type: "object", properties: {} } },
      { name: "t3", inputSchema: { type: "object", properties: {} } },
    ]) });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const byName = Object.fromEntries(mcp.scenes[0].definitions.map((d) => [d.name, d]));
      assert.equal(byName.mock__t1.description, "mock 的 t1 工具");
      assert.equal(byName.mock__t2.description, "mock 的 t2 工具");
      assert.equal(byName.mock__t3.description, "mock 的 t3 工具");
    });
  });
});

// ───────────────────────── exposure：auto 阈值 ─────────────────────────

test("adapter leaves small-schema servers direct (no exposure key)", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: { command: "node", args: [mockServerPath] } });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      for (const def of mcp.scenes[0].definitions) {
        assert.equal(Object.hasOwn(def, "exposure"), false, `${def.name} 不该有 exposure 键`);
      }
    });
  });
});

test("adapter marks a fat-schema server entirely deferred (> 2000 token threshold)", async () => {
  await withTempDir(async (dir) => {
    const fat = [{ name: "big", description: "z".repeat(20000), inputSchema: { type: "object", properties: {} } }];
    await writeMcpConfig(dir, { mock: mockWithEnv(fat) });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const defs = mcp.scenes[0].definitions;
      assert.ok(defs.every((d) => d.exposure === "deferred"), "整份 schema token > 阈值 ⇒ 全部 deferred");
    });
  });
});

// ───────────────────────── execute 路由 / 错误 ─────────────────────────

test("scene execute routes to the right server tool and returns its text", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: { command: "node", args: [mockServerPath] } });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const scene = mcp.scenes.find((s) => s.id === "srv_mock");
      assert.equal(await scene.executeTool("mock__echo", { message: "hi" }), "hi");
      assert.equal(await scene.executeTool("mock__uppercase", { text: "ab" }), "AB");
    });
  });
});

// ───────────────────────── errors / status ─────────────────────────

test("adapter skips an empty-tools server with an error", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: mockWithEnv([]) });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      assert.equal(mcp.enabled, true);
      assert.deepEqual(mcp.scenes, []);
      assert.ok(mcp.errors.some((e) => e.server === "mock"));
    });
  });
});

test("adapter skips a failed server but keeps the healthy one (no crash)", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, {
      good: { command: "node", args: [mockServerPath] },
      bad: { command: "node", args: [mockServerPath, "--fail-handshake"] },
    });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      assert.deepEqual(mcp.scenes.map((s) => s.id), ["srv_good"]);
      const bad = mcp.errors.find((e) => e.server === "bad");
      assert.ok(bad && /mock handshake failed/u.test(bad.message), `errors：${JSON.stringify(mcp.errors)}`);
      const status = mcp.status();
      assert.equal(status.good, "connected");
      assert.match(status.bad, /^错误：/u, "失败 server 的 status 前缀是 错误：");
    });
  });
});

test("createMcpScenes status() reflects connected state and closeAll() clears the pool", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: { command: "node", args: [mockServerPath] } });
    const mcp = await createMcpScenes({ cwd: dir, home: dir });
    assert.equal(mcp.status().mock, "connected");
    await mcp.closeAll();
    assert.deepEqual(getMcpPoolStatus(), {});
  });
});

// ───────────────────────── listMcpServerTools / 连接池（保留） ─────────────────────────

test("listMcpServerTools caches tools after first call", async () => {
  await withTempDir(async (dir) => {
    const cfg = { command: "node", args: [mockServerPath] };
    await withMcpCleanup(async () => {
      const first = await listMcpServerTools("mock", cfg, dir);
      assert.equal(first.length, 4);
      const second = await listMcpServerTools("mock", cfg, dir);
      assert.equal(first, second);
    });
  });
});

test("connection pool isolates same server name across configurations", async () => {
  await withTempDir(async (dir) => {
    const firstPidPath = join(dir, "first.pid");
    const secondPidPath = join(dir, "second.pid");
    await withMcpCleanup(async () => {
      const base = { command: "node", args: [mockServerPath] };
      await listMcpServerTools("same", { ...base, env: { MOCK_MCP_PID_FILE: firstPidPath } }, dir);
      await listMcpServerTools("same", { ...base, env: { MOCK_MCP_PID_FILE: secondPidPath } }, dir);
      const status = getMcpPoolStatus();
      assert.equal(status.same, "connected");
      assert.equal(status["same#2"], "connected");
      const { readFile } = await import("node:fs/promises");
      const firstPid = Number(await readFile(firstPidPath, "utf8"));
      const secondPid = Number(await readFile(secondPidPath, "utf8"));
      assert.notEqual(firstPid, secondPid);
    });
  });
});

test("failed stdio handshake kills the child process", async () => {
  await withTempDir(async (dir) => {
    const pidPath = join(dir, "handshake.pid");
    const cfg = {
      command: "node",
      args: [mockServerPath, "--fail-handshake"],
      env: { MOCK_MCP_PID_FILE: pidPath },
    };
    await withMcpCleanup(async () => {
      await assert.rejects(() => listMcpServerTools("broken", cfg, dir), /mock handshake failed/);
      const { readFile } = await import("node:fs/promises");
      const pid = Number(await readFile(pidPath, "utf8"));
      await waitForProcessExit(pid);
    });
  });
});

// ───────────────────────── HTTP 传输语义（保留，改用直连函数） ─────────────────────────

test("HTTP MCP server: JSON transport lists tools", async () => {
  await withTempDir(async (dir) => {
    const { server, port } = await startMockHttpServer();
    try {
      await withMcpCleanup(async () => {
        const tools = await listMcpServerTools("httpMock", { url: `http://127.0.0.1:${port}/json` }, dir);
        assert.equal(tools.length, 1);
        assert.equal(tools[0].name, "echo");
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("HTTP MCP server: headers expand !cat with relative path", async () => {
  await withTempDir(async (dir) => {
    const tokenPath = join(dir, "token.txt");
    await writeFile(tokenPath, "secret-token-value\n", "utf8");
    const { server, port } = await startMockHttpServer();
    let seenAuth = null;
    const originalHandler = server.listeners("request")[0];
    server.removeListener("request", originalHandler);
    server.on("request", (req, res) => {
      if (req.headers.authorization) seenAuth = req.headers.authorization;
      originalHandler(req, res);
    });
    try {
      await writeMcpConfig(dir, {
        httpMock: { url: `http://127.0.0.1:${port}/json`, headers: { Authorization: "!cat token.txt" } },
      });
      await withMcpCleanup(async () => {
        const mcp = await createMcpScenes({ cwd: dir, home: dir });
        assert.equal(mcp.scenes.length, 1);
        assert.equal(seenAuth, "secret-token-value");
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("HTTP MCP server: explicit config resolves !cat relative to config file", async () => {
  await withTempDir(async (dir) => {
    const configDir = join(dir, "config");
    const workDir = join(dir, "work");
    await mkdir(configDir);
    await mkdir(workDir);
    await writeFile(join(configDir, "token.txt"), "config-token\n", "utf8");
    const { server, port } = await startMockHttpServer();
    let seenAuth = null;
    const originalHandler = server.listeners("request")[0];
    server.removeListener("request", originalHandler);
    server.on("request", (req, res) => {
      if (req.headers.authorization) seenAuth = req.headers.authorization;
      originalHandler(req, res);
    });
    const configPath = join(configDir, "mcp.json");
    try {
      await writeFile(configPath, JSON.stringify({
        mcpServers: { httpMock: { url: `http://127.0.0.1:${port}/json`, headers: { Authorization: "!cat token.txt" } } },
      }), "utf8");
      await withMcpCleanup(async () => {
        const mcp = await createMcpScenes({ mcpConfigPath: configPath, cwd: workDir });
        assert.equal(mcp.scenes.length, 1);
        assert.equal(seenAuth, "config-token");
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("HTTP MCP server: JSON id mismatch becomes a per-server error, not a crash", async () => {
  await withTempDir(async (dir) => {
    const { server, port } = await startMockHttpServer();
    try {
      await writeMcpConfig(dir, { httpMock: { url: `http://127.0.0.1:${port}/wrong-id` } });
      await withMcpCleanup(async () => {
        const mcp = await createMcpScenes({ cwd: dir, home: dir });
        assert.deepEqual(mcp.scenes, []);
        assert.ok(
          mcp.errors.some((e) => /JSON-RPC 响应 id 不匹配/u.test(e.message)),
          `errors：${JSON.stringify(mcp.errors)}`,
        );
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("HTTP MCP server: caches Mcp-Session-Id for subsequent requests", async () => {
  await withTempDir(async (dir) => {
    const { server, port } = await startMockHttpServer();
    const sessions = [];
    const originalHandler = server.listeners("request")[0];
    server.removeListener("request", originalHandler);
    server.on("request", (req, res) => {
      const sessionId = req.headers["mcp-session-id"];
      if (sessionId) sessions.push(sessionId);
      originalHandler(req, res);
    });
    try {
      await withMcpCleanup(async () => {
        const cfg = { url: `http://127.0.0.1:${port}/json` };
        await listMcpServerTools("httpMock", cfg, dir);
        await import("../bin/mcp.js").then((m) => m.callMcpServerTool("httpMock", cfg, dir, "echo", { message: "second" }));
        assert.ok(sessions.length >= 2, `应至少 2 个后续请求带 session id，实际 ${sessions.length}`);
        assert.ok(sessions[0]);
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("HTTP MCP server: SSE response lists and calls tools", async () => {
  await withTempDir(async (dir) => {
    const { server, port } = await startMockHttpServer();
    try {
      await withMcpCleanup(async () => {
        const cfg = { url: `http://127.0.0.1:${port}/sse` };
        const tools = await listMcpServerTools("httpMock", cfg, dir);
        assert.ok(tools.some((t) => t.name === "echo"));
        const { callMcpServerTool } = await import("../bin/mcp.js");
        const callResult = await callMcpServerTool("httpMock", cfg, dir, "echo", { message: "sse-works" });
        assert.equal(callResult, "sse-works");
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// ───────── erix mcp：纯状态命令不连接（评审回退修复，issue #1211）─────────
// mock server 在启动时（无论 `--fail-handshake` 与否）就把 PID 写进 `MOCK_MCP_PID_FILE`。
// 所以“PID 文件不存在”可确定性断言“server 根本没被 spawn”，“存在”则断言被启动了。

test("createMcpStatus 只读状态：不连接、不 spawn，状态是 idle", async () => {
  await withTempDir(async (dir) => {
    const pidPath = join(dir, "status.pid");
    await writeMcpConfig(dir, {
      mock: { command: "node", args: [mockServerPath], env: { MOCK_MCP_PID_FILE: pidPath } },
    });
    await withMcpCleanup(async () => {
      const status = createMcpStatus({ cwd: dir, home: dir });
      assert.equal(status.enabled, true);
      assert.deepEqual(status.servers, ["mock"]);
      assert.equal(status.error, undefined);
      // status() 只 getClient 建对象、不连接 ⇒ idle，且绝不 spawn（PID 文件不出现）。
      assert.equal(status.status().mock, "idle");
      assert.equal(existsSync(pidPath), false, "createMcpStatus 不得 spawn server");
      assert.equal(getMcpPoolStatus().mock, "idle", "只建了 idle 对象，未连上");
    });
  });
});

test("createMcpStatus：handshake 会失败的 server 也是 idle、不被启动（不被列成 errors）", async () => {
  await withTempDir(async (dir) => {
    const pidPath = join(dir, "bad.pid");
    await writeMcpConfig(dir, {
      bad: { command: "node", args: [mockServerPath, "--fail-handshake"], env: { MOCK_MCP_PID_FILE: pidPath } },
    });
    await withMcpCleanup(async () => {
      const status = createMcpStatus({ cwd: dir, home: dir });
      assert.deepEqual(status.servers, ["bad"]);
      assert.equal(status.status().bad, "idle", "不连接 ⇒ 拿不到 handshake 错误，状态是 idle");
      assert.equal(existsSync(pidPath), false, "会失败的 server 也不得被启动");
      assert.equal(Object.hasOwn(status, "errors"), false, "createMcpStatus 没有 errors（不 list ⇒ 无从判定坏 server）");
    });
  });
});

test("对照：createMcpScenes 才会 list（会连接、会 spawn）", async () => {
  await withTempDir(async (dir) => {
    const pidPath = join(dir, "scenes.pid");
    await writeMcpConfig(dir, {
      mock: { command: "node", args: [mockServerPath], env: { MOCK_MCP_PID_FILE: pidPath } },
    });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      // list 过 ⇒ 已连接，且 server 被 spawn（PID 文件出现）——与 createMcpStatus 形成对照。
      assert.equal(mcp.status().mock, "connected");
      assert.equal(existsSync(pidPath), true, "createMcpScenes 必须启动 server");
    });
  });
});

test("erix mcp 子命令：列出 server、状态 idle、不启动 server", async () => {
  await withTempDir(async (dir) => {
    const pidPath = join(dir, "cmd.pid");
    const configPath = join(dir, ".mcp.json");
    await writeMcpConfig(dir, {
      mock: { command: "node", args: [mockServerPath], env: { MOCK_MCP_PID_FILE: pidPath } },
    });
    const { stdout, stderr } = await new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [join(process.cwd(), "bin", "cli.js"), "mcp", "--config", configPath],
        { cwd: dir },
        (error, out, err) => (error ? reject(Object.assign(error, { stdout: out, stderr: err })) : resolve({ stdout: out, stderr: err })),
      );
    });
    assert.match(stdout, /MCP server 配置：/u);
    assert.match(stdout, /  - mock：idle/u, "状态命令应把 mock 列为 idle");
    assert.equal(/错误|不可用|connected/.test(stdout + stderr), false, `不得报错误/警告/connected，实际 stdout=${stdout} stderr=${stderr}`);
    assert.equal(existsSync(pidPath), false, "erix mcp 不得 spawn server");
  });
});

// ─────── 模型可见文案零 MCP（评审①）+ 适配器两处 bug（评审②）───────

test("长结果截断标记零 MCP（经适配工具执行）", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: { command: "node", args: [mockServerPath] } });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const scene = mcp.scenes.find((s) => s.id === "srv_mock");
      const truncated = await scene.executeTool("mock__echo", { message: "y".repeat(5000) });
      assert.match(truncated, /\[结果已截断，共 5000 字符\]$/u);
      assert.equal(/mcp/iu.test(truncated), false, `截断标记零 MCP，实际尾部：${truncated.slice(-40)}`);
    });
  });
});

test("结果省略 image / base64 内容块，只留占位（零 MCP）", async () => {
  await withTempDir(async (dir) => {
    await writeMcpConfig(dir, { mock: { command: "node", args: [mockServerPath] } });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const scene = mcp.scenes.find((s) => s.id === "srv_mock");
      const img = await scene.executeTool("mock__image", {});
      assert.equal(img.trim(), "[data-url omitted]");
      const bin = await scene.executeTool("mock__binary", {});
      assert.equal(bin.trim(), "[data-url omitted]");
      assert.equal(/mcp/iu.test(img + bin), false, "省略占位零 MCP");
    });
  });
});

test("调用/连接错误文本零 MCP（返回的未知工具 + 抛出的连接错）", async () => {
  await withTempDir(async (dir) => {
    await withMcpCleanup(async () => {
      // 未知工具：mock 返回 isError 内容，我们的 callTool 原样返回文本（零 MCP）。
      const cfg = { command: "node", args: [mockServerPath], env: {}, headers: {} };
      const unknown = await callMcpServerTool("mock", cfg, dir, "does_not_exist", {}, join(dir, ".mcp.json"));
      assert.match(unknown, /Unknown tool:/u);
      assert.equal(/mcp/iu.test(unknown), false, `未知工具结果零 MCP，实际：${unknown}`);
      // 连接失败：走 line-89 前缀，断言前缀已中性化。
      const badCfg = { command: "node", args: [mockServerPath, "--fail-handshake"], env: {}, headers: {} };
      let msg = "";
      try {
        await listMcpServerTools("bad", badCfg, dir, join(dir, ".mcp.json"));
        assert.fail("应当抛出连接错误");
      } catch (error) {
        msg = error?.message ?? String(error);
      }
      assert.match(msg, /外部工具 server "bad"/u, `连接错应带中性前缀，实际：${msg}`);
      assert.equal(/mcp/iu.test(msg), false, `连接错文本零 MCP，实际：${msg}`);
    });
  });
});

test("调用透传原始工具名（不 trim），派生名用 sanitize 后的干净名", async () => {
  await withTempDir(async (dir) => {
    const tools = [{ name: " lead-trail ", description: "has spaces", inputSchema: { type: "object", properties: {} } }];
    await writeMcpConfig(dir, { pad: { command: "node", args: [mockServerPath], env: { MOCK_MCP_TOOLS_JSON: JSON.stringify(tools) } } });
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const scene = mcp.scenes.find((s) => s.id === "srv_pad");
      const def = scene.definitions[0];
      assert.equal(def.name, "pad__lead-trail", `派生名应是 sanitize 后的干净名，实际：${def.name}`);
      // 调用透传原始名 " lead-trail " ⇒ mock 匹配不到，回显保留首尾空白（证明不是 trim 后名）。
      const result = await scene.executeTool(def.name, {});
      assert.ok(result.includes(" lead-trail "), `结果应保留原始名首尾空白，实际：${JSON.stringify(result)}`);
    });
  });
});

test("跨 server 工具名撞名：全局去重、跳过后者并点名两个 server", async () => {
  await withTempDir(async (dir) => {
    const tUnder = [{ name: "_x", description: "d", inputSchema: { type: "object", properties: {} } }];
    const tX = [{ name: "x", description: "d", inputSchema: { type: "object", properties: {} } }];
    // 写序：先 "a"（工具 "_x"）后 "a_"（工具 "x"）——两者适配后都得 "a___x"。
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: {
      a: { command: "node", args: [mockServerPath], env: { MOCK_MCP_TOOLS_JSON: JSON.stringify(tUnder) } },
      a_: { command: "node", args: [mockServerPath], env: { MOCK_MCP_TOOLS_JSON: JSON.stringify(tX) } },
    } }), "utf8");
    await withMcpCleanup(async () => {
      const mcp = await createMcpScenes({ cwd: dir, home: dir });
      const allToolNames = mcp.scenes.flatMap((s) => s.definitions.map((d) => d.name));
      assert.equal(allToolNames.filter((n) => n === "a___x").length, 1, `a___x 只应存在一份，实际：${allToolNames.join(",")}`);
      const collision = mcp.errors.find((e) => e.server === "a_" && /server "a"/u.test(e.message) && e.message.includes("a___x"));
      assert.ok(collision, `应记点名 owner server "a" 的跨 server 撞名，errors：${JSON.stringify(mcp.errors)}`);
    });
  });
});

// ---------------------------------------------------------------------------
// issue #1303：MCP server 死后，下一次 `tools/call` **不得打死宿主进程**。
// 改造前只挂了 `child.on("error")`（进程级），没挂 `child.stdin` 的 `error`：server 的读端
// 关掉后下一次写管道会在那条流上 emit EPIPE / ERR_STREAM_DESTROYED ⇒ 无人监听 ⇒ 未处理的
// stream error 直接把跑 REPL/CLI 的进程带走。
// 夹具 `fixtures/mock-mcp-server-dying-stdin.mjs`：`kill_stdin` 先答完再 `closeSync(0)` 关掉
// 自己那头的读管道（子进程故意留着）⇒ 「第一次成功、第二次写撞断管道」是确定性的，
// 也不会被 exit / stdout-close 的自动重连路径抢走。
// ---------------------------------------------------------------------------
const dyingStdinServerPath = fileURLToPath(
  new URL("../fixtures/mock-mcp-server-dying-stdin.mjs", import.meta.url),
);

test("#1303：stdin 断开后后续调用给出明确错误（不再往断掉的管道写）", async () => {
  await withTempDir(async (dir) => {
    await withMcpCleanup(async () => {
      const cfg = { command: "node", args: [dyingStdinServerPath] };
      const first = await callMcpServerTool("dying", cfg, dir, "kill_stdin", {});
      assert.match(String(first), /stdin closing/u, `第一枪要正常答完：${String(first)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // 第二次：写到已断的管道 ⇒ 必须拿到错误（而不是把进程带走）
      await assert.rejects(
        () => callMcpServerTool("dying", cfg, dir, "kill_stdin", {}),
        /stdin 已断开|写入失败/u,
        "第二次调用（写断管道）必须报错而不是崩",
      );
      // 第三次：已标为不可用 ⇒ 直接返回错误，原因体里带着真实错误信息
      await assert.rejects(
        () => callMcpServerTool("dying", cfg, dir, "kill_stdin", {}),
        /stdin 已断开/u,
        "标记不可用后，后续调用要直接拿到 stdin 断开的错误",
      );
      assert.equal(getMcpPoolStatus().dying, "error", "状态面要能看出这个 server 已不可用");
    });
  });
});

test("#1303：stdin EPIPE 不会以未捕获异常终止进程（子进程跑完整场景，退出码为 0）", async () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const script = [
    'import { callMcpServerTool, closeAllMcpServers } from "./bin/mcp.js";',
    'const cfg = { command: "node", args: ["./fixtures/mock-mcp-server-dying-stdin.mjs"] };',
    'const call = () => callMcpServerTool("dying", cfg, process.cwd(), "kill_stdin", {});',
    'try { console.log("first:", await call()); } catch (e) { console.log("first-error:", e.message); }',
    'await new Promise((r) => setTimeout(r, 120));',
    'try { console.log("second:", await call()); } catch (e) { console.log("second-error:", e.message); }',
    'try { console.log("third:", await call()); } catch (e) { console.log("third-error:", e.message); }',
    'await closeAllMcpServers();',
    'console.log("SURVIVED");',
  ].join("\n");
  const result = await new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: repoRoot, timeout: 30_000 },
      (error, stdout, stderr) => resolve({
        code: error?.code ?? 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      }),
    );
  });
  assert.equal(result.code, 0, `子进程非 0 退出（未处理的 stdin error 会把进程打死）：${result.stderr}`);
  assert.match(result.stdout, /SURVIVED/u, `输出：${result.stdout}\nstderr：${result.stderr}`);
  assert.match(result.stdout, /(second|third)-error:.*stdin 已断开/u, `应拿到明确错误：${result.stdout}`);
});
