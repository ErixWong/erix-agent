#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

// issue #1211：MCP 只做宿主的工具源——把每个 MCP 工具适配成普通 canonical tool definition，
// 一个 server 一个 scene，经现有场景 store 装配。复用技能同款「auto」exposure 判据。
import { createScene } from "../src/tools/scene.js";
import { estimateToolDefinitionTokens } from "../src/tokens.js";
import { AUTO_DEFER_TOKEN_THRESHOLD } from "../src/skills/loader.js";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const CALL_TIMEOUT_MS = 120_000;
const HTTP_TIMEOUT_MS = 300_000;
const RESULT_LIMIT = 4096;
const DEFAULT_MCP_CONFIG_PATHS = [
  () => path.join(process.cwd(), ".mcp.json"),
  () => path.join(homedir(), ".erix", "mcp.json"),
];

function readVersion() {
  try {
    const packageJson = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    return packageJson.version;
  } catch {
    return "0.0.0";
  }
}

export function resolveMcpConfigPath(explicitPath, cwd = process.cwd(), home = homedir()) {
  if (explicitPath) return path.resolve(cwd, explicitPath);
  const candidates = [path.join(cwd, ".mcp.json"), path.join(home, ".erix", "mcp.json")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function loadMcpConfig(configPath, cwd = process.cwd(), home = homedir()) {
  const resolved = resolveMcpConfigPath(configPath, cwd, home);
  if (!resolved) return null;
  try {
    const raw = readFileSync(resolved, "utf8");
    const config = JSON.parse(raw);
    if (!config || typeof config !== "object" || !config.mcpServers) {
      throw new Error(`MCP 配置文件缺少 mcpServers：${resolved}`);
    }
    return config;
  } catch (error) {
    throw new Error(`读取 MCP 配置失败：${error?.message ?? String(error)}`);
  }
}

function expandTilde(input) {
  if (typeof input !== "string") return input;
  if (input.startsWith("~/")) return path.join(homedir(), input.slice(2));
  if (input === "~") return homedir();
  return input;
}

function expandHeaderValue(value, configDir) {
  if (typeof value !== "string") return value;
  if (!value.startsWith("!cat ")) return value;
  let filePath = value.slice(5).trim();
  filePath = expandTilde(filePath);
  if (!path.isAbsolute(filePath)) {
    filePath = path.resolve(configDir, filePath);
  }
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch (error) {
    throw new Error(`读取 header 文件失败 ${filePath}：${error?.message ?? String(error)}`);
  }
}

function resolveConfigDir(configPath, cwd) {
  const resolved = configPath ? path.resolve(cwd, configPath) : resolveMcpConfigPath(undefined, cwd);
  return resolved ? path.dirname(resolved) : cwd;
}

class McpConnectionError extends Error {
  constructor(serverName, message) {
    // 模型可见：这条消息经 executor 原样放进工具结果（run-snapshot-executor），故**不得含 MCP/mcp**。
    super(`外部工具 server "${serverName}"：${message}`);
    this.name = "McpConnectionError";
    this.serverName = serverName;
  }
}

class McpClient {
  constructor(serverName, serverConfig, cwd, configPath) {
    this.serverName = serverName;
    this.serverConfig = serverConfig;
    this.cwd = cwd;
    this.configPath = configPath;
    this.configDir = resolveConfigDir(configPath, cwd);
    this.nextId = 1;
    this.pending = new Map();
    this.tools = null;
    this.status = "idle";
    this.error = null;
    this.stderrBuffer = "";
    this.proc = null;
    this.reader = null;
    this.connectPromise = null;
    this.closed = false;
    // issue #1303：`child.stdin` 这条流的错误**专用标记**（与 `this.error` 分开）：一旦置上，
    // 这个 server 就判为不可用（后续调用直接拿错误，不再往断掉的管道写）；只有 `close()` 复位。
    /** @type {Error | null} */
    this.stdinFailure = null;

    // HTTP transport state
    this.url = serverConfig.url ?? null;
    this.headers = resolveHeaders(serverConfig.headers, this.configDir);
    this.sessionId = null;
    this.httpControllers = new Set();
  }

  async connect() {
    if (this.connectPromise) return this.connectPromise;
    if (this.status === "connected") return;
    // issue #1303：stdin 已断过的 server 不再重连也不再写管道 ⇒ 直接报错（原因体里带真实错误）。
    if (this.stdinFailure) throw this.stdinFailure;
    this.connectPromise = this._doConnect();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async _doConnect() {
    if (this.closed) {
      throw new McpConnectionError(this.serverName, "连接已关闭");
    }

    const { command, args = [], env = {}, url } = this.serverConfig;
    if (url) {
      return this._doHttpConnect();
    }
    if (typeof command !== "string" || command.trim() === "") {
      const error = new McpConnectionError(this.serverName, "缺少 command 或 url");
      this.status = "error";
      this.error = error;
      throw error;
    }

    this.status = "connecting";
    this.stderrBuffer = "";
    let child;
    try {
      child = spawn(command, args, {
        cwd: this.cwd,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const connectionError = new McpConnectionError(
        this.serverName,
        `启动失败：${error?.message ?? String(error)}`,
      );
      this.status = "error";
      this.error = connectionError;
      throw connectionError;
    }
    this.proc = child;

    const failPending = (error) => {
      if (this.proc === child) this._rejectPending(error);
    };
    child.on("error", (error) => {
      failPending(new McpConnectionError(
        this.serverName,
        `启动失败：${error?.message ?? String(error)}`,
      ));
    });
    // issue #1303：**`child.stdin` 的 `error` 事件必须有人接**。
    // 现象：server 子进程已死后下一次 `tools/call` 往已关的管道里写，stdin 这条流会异步 emit
    // 一个 EPIPE / ERR_STREAM_DESTROYED 的 `error`。上面的 `child.on("error")` 只覆盖
    // **进程级**错误（spawn 失败等），**不覆盖子流** ⇒ 无人监听 ⇒ 未处理的 stream error
    // 直接把宿主（CLI / repl）打死：一次外部工具调用带走整个会话。
    // 修法：接住它 + 把该 server 标为不可用（后续调用直接拿错误，不再写管道）；
    // **不吞真实错误**：`code` 与 `message` 逐字进文案，并挂到 `this.error` 上供状态面读。
    child.stdin.on("error", (error) => {
      const detail = [error?.code, error?.message ?? String(error)]
        .filter((part) => part !== undefined && part !== null && part !== "")
        .join("：");
      const failure = new McpConnectionError(this.serverName, `stdin 已断开：${detail}`);
      this.stdinFailure = failure;
      if (this.proc === child) {
        this.status = "error";
        this.error = failure;
        failPending(failure);
      }
    });
    child.on("exit", (code, signal) => {
      if (this.proc !== child) return;
      const hint = this.stderrBuffer ? `；stderr：${this.stderrBuffer.trim()}` : "";
      const error = new McpConnectionError(
        this.serverName,
        `子进程在握手前退出（code=${code ?? "未知"}, signal=${signal ?? "未知"}）${hint}`,
      );
      failPending(error);
      if (this.status === "connecting") {
        this.status = "error";
        this.error = error;
      }
    });
    child.stderr.on("data", (chunk) => {
      this.stderrBuffer += String(chunk ?? "");
      if (this.stderrBuffer.length > 4096) {
        this.stderrBuffer = this.stderrBuffer.slice(-4096);
      }
    });

    const reader = createInterface({ input: child.stdout });
    this.reader = reader;
    reader.on("line", (line) => this._handleLine(line));
    reader.on("close", () => {
      if (this.proc !== child || this.closed || this.status === "error") return;
      const error = new McpConnectionError(this.serverName, "stdout 已关闭");
      this._rejectPending(error);
      this.status = "error";
      this.error = error;
    });

    try {
      await this._request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "erix", version: readVersion() },
      });
      await this._notify("notifications/initialized", {});
      this.status = "connected";
    } catch (error) {
      this.status = "error";
      this.error = error;
      await this._cleanupTransport(error);
      throw error;
    }
  }

  async _doHttpConnect() {
    this.status = "connecting";
    try {
      await this._request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "erix", version: readVersion() },
      });
      await this._notify("notifications/initialized", {});
      this.status = "connected";
    } catch (error) {
      this.status = "error";
      this.error = error;
      throw error;
    }
  }

  _handleLine(line) {
    let data;
    try {
      data = JSON.parse(line);
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;
    if (data.id !== undefined) {
      const pending = this.pending.get(data.id);
      if (!pending) return;
      this.pending.delete(data.id);
      if (data.error) {
        pending.reject(
          new McpConnectionError(
            this.serverName,
            data.error.message ?? String(data.error),
          ),
        );
      } else {
        pending.resolve(data.result);
      }
    }
  }

  _rejectPending(error) {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  _request(method, params) {
    if (this.url) {
      return this._httpRequest(method, params, false);
    }
    return this._stdioRequest(method, params);
  }

  _notify(method, params) {
    if (this.url) {
      return this._httpRequest(method, params, true);
    }
    return this._stdioRequest(method, params, true);
  }

  _stdioRequest(method, params, isNotification = false) {
    return new Promise((resolve, reject) => {
      // issue #1303：stdin 已断 ⇒ 不再写管道（写了也只是再触发一次流错误），直接报不可用；
      // 原错误对象原样交出（文案里带着真实 `code`/`message`），不另编一个假原因。
      if (this.stdinFailure) {
        reject(this.stdinFailure);
        return;
      }
      if (!this.proc || this.proc.killed || this.closed) {
        reject(new McpConnectionError(this.serverName, "连接不可用"));
        return;
      }
      const id = isNotification ? undefined : this.nextId++;
      const timer = setTimeout(() => {
        if (id !== undefined && this.pending.has(id)) {
          this.pending.delete(id);
          reject(new McpConnectionError(this.serverName, `请求 ${method} 超时`));
        }
      }, CALL_TIMEOUT_MS);
      if (id !== undefined) {
        this.pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      }
      const envelope = { jsonrpc: "2.0", method, params };
      if (id !== undefined) envelope.id = id;
      const message = JSON.stringify(envelope);
      const fail = (error_) => {
        if (id !== undefined) this.pending.delete(id);
        clearTimeout(timer);
        reject(new McpConnectionError(this.serverName, `写入失败：${error_?.message ?? String(error_)}`));
      };
      try {
        this.proc.stdin.write(`${message}\n`, (error_) => {
          if (error_) {
            fail(error_);
          } else if (id === undefined) {
            clearTimeout(timer);
            resolve();
          }
        });
      } catch (error_) {
        fail(error_);
      }
    });
  }

  async _httpRequest(method, params, isNotification = false) {
    if (!this.url || this.closed) {
      throw new McpConnectionError(this.serverName, "连接不可用");
    }
    const id = isNotification ? undefined : this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const controller = new AbortController();
    this.httpControllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
      this._updateSessionId(response);
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok) {
        await response.body?.cancel();
        throw new McpConnectionError(
          this.serverName,
          `HTTP ${response.status} ${response.statusText}`,
        );
      }
      if (isNotification) {
        if (response.body) await response.arrayBuffer();
        return undefined;
      }
      if (contentType.includes("application/json")) {
        const data = await response.json();
        if (!data || typeof data !== "object" || data.id !== id) {
          throw new McpConnectionError(
            this.serverName,
            `JSON-RPC 响应 id 不匹配：期望 ${String(id)}，实际 ${String(data?.id)}`,
          );
        }
        if (!Object.hasOwn(data, "result") && !Object.hasOwn(data, "error")) {
          throw new McpConnectionError(
            this.serverName,
            "JSON-RPC 响应缺少 result 或 error",
          );
        }
        if (data.error) {
          throw new McpConnectionError(
            this.serverName,
            data.error.message ?? String(data.error),
          );
        }
        return data.result;
      }
      if (contentType.includes("text/event-stream")) {
        const result = await this._readSseResponse(response, id);
        return result;
      }
      await response.body?.cancel();
      throw new McpConnectionError(
        this.serverName,
        `不支持的响应类型：${contentType}`,
      );
    } finally {
      clearTimeout(timeout);
      this.httpControllers.delete(controller);
      controller.abort();
    }
  }

  _updateSessionId(response) {
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) {
      this.sessionId = sessionId;
    }
  }

  async _readSseResponse(response, expectedId) {
    if (!response.body) {
      throw new McpConnectionError(this.serverName, "SSE 响应无 body");
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(
          reject,
          new McpConnectionError(this.serverName, "SSE 读取超时"),
        );
      }, HTTP_TIMEOUT_MS);
      let buffer = "";
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void reader.cancel().catch(() => {});
        callback(value);
      };
      const check = () => {
        const lines = buffer.split("\n");
        let leftover = "";
        if (!buffer.endsWith("\n")) {
          leftover = lines.pop();
        }
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload) continue;
          try {
            const data = JSON.parse(payload);
            if (data.id === expectedId) {
              if (data.error) {
                finish(
                  reject,
                  new McpConnectionError(
                    this.serverName,
                    data.error.message ?? String(data.error),
                  ),
                );
              } else {
                finish(resolve, data.result);
              }
              return true;
            }
          } catch {
            // ignore malformed SSE data lines
          }
        }
        buffer = leftover;
        return false;
      };
      const pump = async () => {
        try {
          while (!settled) {
            const { done, value } = await reader.read();
            if (done) {
              finish(
                reject,
                new McpConnectionError(
                  this.serverName,
                  "SSE 流已结束但未收到响应",
                ),
              );
              return;
            }
            buffer += decoder.decode(value, { stream: true });
            if (check()) return;
          }
        } catch (error) {
          finish(
            reject,
            new McpConnectionError(
              this.serverName,
              `SSE 读取错误：${error.message}`,
            ),
          );
        }
      };
      void pump();
    });
  }

  async listTools() {
    if (this.tools) return this.tools;
    await this.connect();
    const result = await this._request("tools/list", {});
    this.tools = Array.isArray(result?.tools) ? result.tools : [];
    return this.tools;
  }

  async callTool(toolName, args) {
    await this.connect();
    const result = await this._request("tools/call", {
      name: toolName,
      arguments: args ?? {},
    });
    return formatToolResult(result);
  }

  async _cleanupTransport(error = new McpConnectionError(this.serverName, "连接被关闭")) {
    this._rejectPending(error);
    const reader = this.reader;
    this.reader = null;
    if (reader) {
      try {
        reader.close();
      } catch {
        // ignore
      }
    }
    const proc = this.proc;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
    }
    await this._waitForProcessExit(proc);
    if (this.proc === proc) this.proc = null;
  }

  async close() {
    this.closed = true;
    await this._cleanupTransport(
      new McpConnectionError(this.serverName, "连接被关闭"),
    );
    for (const controller of this.httpControllers) {
      controller.abort();
    }
    this.httpControllers.clear();
    this.status = "idle";
    this.error = null;
    // issue #1303：`close()` 是唯一的复位口（连接已被显式关掉，下次用当新连接看）。
    this.stdinFailure = null;
  }

  _waitForProcessExit(proc) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let forceTimer;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        proc.removeListener("close", finish);
        resolve();
      };
      proc.once("close", finish);
      forceTimer = setTimeout(() => {
        if (settled) return;
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, 1000);
    });
  }
}

function resolveHeaders(rawHeaders, configDir) {
  const headers = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return headers;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof value !== "string") continue;
    headers[key] = expandHeaderValue(value, configDir);
  }
  return headers;
}

function isDataUrlLike(text) {
  return typeof text === "string" && /^data:[^;]*;base64,/i.test(text);
}

function formatToolResult(result) {
  const content = result?.content;
  if (!Array.isArray(content)) {
    return truncateResult(String(content ?? JSON.stringify(result ?? "")));
  }
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") {
      const text = String(block.text ?? "");
      if (isDataUrlLike(text)) {
        parts.push("[data-url omitted]");
      } else {
        parts.push(text);
      }
    } else if (block.type === "image" || block.type === "resource") {
      parts.push("[data-url omitted]");
    }
  }
  return truncateResult(parts.join("\n"));
}

export function truncateResult(text, limit = RESULT_LIMIT) {
  const string = String(text ?? "");
  if (string.length <= limit) return string;
  return `${string.slice(0, limit)}\n[结果已截断，共 ${string.length} 字符]`;
}

const pool = new Map();

function serializePoolValue(value) {
  if (Array.isArray(value)) return value.map((item) => serializePoolValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, serializePoolValue(value[key])]),
    );
  }
  return value;
}

function getClient(serverName, serverConfig, cwd, configPath) {
  const resolvedConfigPath = configPath
    ? path.resolve(cwd, configPath)
    : resolveMcpConfigPath(undefined, cwd);
  const key = JSON.stringify([
    serverName,
    path.resolve(cwd),
    resolvedConfigPath,
    serializePoolValue(serverConfig),
  ]);
  if (!pool.has(key)) {
    pool.set(key, new McpClient(serverName, serverConfig, cwd, resolvedConfigPath));
  }
  return pool.get(key);
}

export function getMcpPoolStatus() {
  const status = {};
  const names = new Map();
  for (const client of pool.values()) {
    const baseName = client.serverName;
    const count = (names.get(baseName) ?? 0) + 1;
    names.set(baseName, count);
    status[count === 1 ? baseName : `${baseName}#${count}`] = client.status;
  }
  return status;
}

export async function listMcpServerTools(serverName, serverConfig, cwd, configPath) {
  const client = getClient(serverName, serverConfig, cwd, configPath);
  try {
    return await client.listTools();
  } catch (error) {
    client.status = "error";
    client.error = error;
    throw error;
  }
}

export async function callMcpServerTool(serverName, serverConfig, cwd, toolName, args, configPath) {
  const client = getClient(serverName, serverConfig, cwd, configPath);
  try {
    return await client.callTool(toolName, args);
  } catch (error) {
    client.status = "error";
    client.error = error;
    throw error;
  }
}

export async function closeAllMcpServers() {
  const closing = [...pool.values()].map((client) => client.close());
  pool.clear();
  await Promise.all(closing);
}

// ── issue #1211：把 MCP 工具适配成 canonical tool definition 的命名 / schema 辅助 ──────────
// 命名口径：只留 `[A-Za-z0-9_-]`，其它字符换 `_`；超过 64 截断并附 8 位短 hash（对完整名取
// sha256，稳定且区分不同原始名）保唯一。scene id 前缀 `srv_`，工具名 `server__tool`。
const NAME_LIMIT = 64;

/** 只保留 `[A-Za-z0-9_-]`，其它字符逐个换成 `_`。 */
function sanitizeToken(input) {
  return String(input ?? "").replace(/[^A-Za-z0-9_-]/g, "_");
}

/** 完整名的 8 位短 hash（sha256 前 8 hex），供截断后保唯一。 */
function shortHash(input) {
  return createHash("sha256").update(String(input ?? "")).digest("hex").slice(0, 8);
}

/**
 * 名字超 `limit` 时截断并附短 hash（`<截断>_<hash8>`，总长恰为 limit）；不超原样返回。
 * hash 取自 `source`（截断前的完整名），于是不同的完整名截断后仍唯一。
 * @param {string} name 已 sanitize 的名字
 * @param {string} source 完整名（算 hash 用）
 * @param {number} [limit]
 */
function capName(name, source, limit = NAME_LIMIT) {
  if (name.length <= limit) return name;
  return `${name.slice(0, limit - 9)}_${shortHash(source)}`;
}

/**
 * inputSchema 顶层兜底（issue #1211）：非对象 ⇒ `{type:"object",properties:{}}`；缺 `type` ⇒ 补
 * `"object"`；`properties` 非对象 ⇒ `{}`；`required` 过滤成只留 properties 里有的字符串。
 * **不给缺类型的 property 发明类型**（原样透传 server 给的 property schema）。
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
function normalizeInputSchema(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {} };
  }
  /** @type {Record<string, any>} */
  const schema = { ...raw };
  if (schema.type === undefined) schema.type = "object";
  if (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) {
    schema.properties = {};
  }
  if (Array.isArray(schema.required)) {
    schema.required = schema.required.filter(
      (name) => typeof name === "string" && Object.hasOwn(schema.properties, name),
    );
  } else if (schema.required !== undefined) {
    delete schema.required;
  }
  return schema;
}

/**
 * 把配置里的一个 server 条目归一成 `getClient` 需要的形状（与 list/call/连接同一口径）。
 * @param {any} entry
 */
function normalizeServerConfig(entry) {
  if (!entry || typeof entry !== "object") return null;
  return {
    command: entry.command,
    args: Array.isArray(entry.args) ? entry.args : [],
    env: entry.env && typeof entry.env === "object" ? entry.env : {},
    url: entry.url,
    headers: entry.headers && typeof entry.headers === "object" ? entry.headers : {},
  };
}

/**
 * 只读各 server 的连接状态：`getClient` 建对象、**不连接**（不 spawn、不 `tools/list`），
 * 与各 server 客户端的 `status` 完全同口径；错误状态前缀 `错误：`。
 * @param {Record<string, any>} servers
 * @param {string[]} serverNames
 * @param {string} cwd
 * @param {string | null} resolvedConfigPath
 * @returns {Record<string, string>}
 */
function readServerStatus(servers, serverNames, cwd, resolvedConfigPath) {
  const result = {};
  for (const serverName of serverNames) {
    const client = getClient(
      serverName,
      normalizeServerConfig(servers[serverName]),
      cwd,
      resolvedConfigPath,
    );
    result[serverName] = client.status === "error" ? `错误：${client.error?.message ?? "未知"}` : client.status;
  }
  return result;
}

/**
 * issue #1211（评审回退修复）：**不连接**的轻量 MCP 状态入口，供 `erix mcp` / `/mcp` 这类纯状态命令使用。
 * 只做「读配置 + 列 server + 只读连接状态」，**绝不** `listMcpServerTools`（`status()` 只 `getClient`
 * 建对象、不连接——`erix mcp` 不得拉起 server）。要真正适配工具（会连接）用
 * `createMcpScenes`。
 *
 * 返回形状：`{ enabled, error?, servers: string[], status(): Record<string,string> }`：
 *   · `enabled`：配置存在且有 server；
 *   · `error`：仅配置读取/解析失败时给（沿用 `{enabled:false,error}` 语义）；
 *   · `servers`：配置里的全部 server 名；
 *   · `status()`：各 server 连接状态（未连接 ⇒ `idle`，错误前缀 `错误：`）。
 * @param {{ mcpConfigPath?: string, cwd?: string, home?: string }} [options]
 */
export function createMcpStatus({ mcpConfigPath, cwd = process.cwd(), home = homedir() } = {}) {
  const resolvedConfigPath = resolveMcpConfigPath(mcpConfigPath, cwd, home);
  let config;
  try {
    config = loadMcpConfig(resolvedConfigPath, cwd, home);
  } catch (error) {
    return { enabled: false, error, servers: [], status: () => ({}) };
  }
  if (!config) {
    return { enabled: false, servers: [], status: () => ({}) };
  }
  const servers = config.mcpServers;
  const serverNames = Object.keys(servers);
  return {
    enabled: serverNames.length > 0,
    servers: serverNames,
    status: () => readServerStatus(servers, serverNames, cwd, resolvedConfigPath),
  };
}

/**
 * issue #1211：把每个配置的 MCP server 适配成**一个场景**（一组普通 canonical tool definition）。
 * 宿主拿 `scenes` 交给 `assembleCliScenes`，模型可见面**零 MCP 概念**（无代理工具、无提示词通告）。
 *
 * 返回形状：`{ enabled, error?, scenes, errors, servers, status(), closeAll }`：
 *   · `enabled`：配置存在且有 server（读失败/无配置/无 server ⇒ false）；
 *   · `error`：仅配置**读取/解析**失败时给（沿用旧 proxy 的 `{enabled:false,error}` 语义）；
 *   · `scenes`：`createScene` 产出的场景数组（一 server 一个），每个工具 `{name,description,inputSchema,exposure?,execute}`；
 *   · `errors`：`[{server, message}]`，单 server `tools/list` 失败 / 工具为空 / scene id 或工具名撞名 ⇒ 跳过该 server/工具；
 *   · `servers`：配置里的全部 server 名（供宿主 `erix mcp` / `/mcp` 列表）；
 *   · `status()`：各 server 连接状态（错误前缀 `错误：`），沿用旧 proxy status；
 *   · `closeAll`：`closeAllMcpServers`。
 * 对每个 server 并行 `listMcpServerTools` 后适配；`execute` 路由到 `callMcpServerTool`（抛错交给引擎转 is_error，不吞）。
 * @param {{ mcpConfigPath?: string, cwd?: string, home?: string }} [options]
 */
export async function createMcpScenes({ mcpConfigPath, cwd = process.cwd(), home = homedir() } = {}) {
  const resolvedConfigPath = resolveMcpConfigPath(mcpConfigPath, cwd, home);
  let config;
  try {
    config = loadMcpConfig(resolvedConfigPath, cwd, home);
  } catch (error) {
    return { enabled: false, error, scenes: [], errors: [], servers: [], status: () => ({}), closeAll: closeAllMcpServers };
  }
  if (!config) {
    return { enabled: false, scenes: [], errors: [], servers: [], status: () => ({}), closeAll: closeAllMcpServers };
  }

  const servers = config.mcpServers;
  const serverNames = Object.keys(servers);

  function serverConfig(serverName) {
    return normalizeServerConfig(servers[serverName]);
  }

  function status() {
    return readServerStatus(servers, serverNames, cwd, resolvedConfigPath);
  }

  if (serverNames.length === 0) {
    return { enabled: false, scenes: [], errors: [], servers: [], status, closeAll: closeAllMcpServers };
  }

  // 每个 server 并行 `tools/list`；失败不抛（记进 errors，稍后跳过）。
  const perServer = await Promise.all(serverNames.map(async (serverName) => {
    const cfg = serverConfig(serverName);
    if (!cfg) return { serverName, cfg, tools: null, error: "配置无效（缺少 command 或 url）" };
    try {
      const tools = await listMcpServerTools(serverName, cfg, cwd, resolvedConfigPath);
      return { serverName, cfg, tools, error: null };
    } catch (error) {
      return { serverName, cfg, tools: null, error: error?.message ?? String(error) };
    }
  }));

  /** @type {any[]} */
  const scenes = [];
  /** @type {Array<{ server: string, message: string }>} */
  const errors = [];
  const seenSceneIds = new Set();
  /** @type {Map<string, string>} 适配后工具名 → 首个占用它的 server（跨 server 全局，issue #1211 评审②）。 */
  const seenToolNames = new Map();

  for (const item of perServer) {
    const { serverName, cfg, tools, error } = item;
    if (error) {
      errors.push({ server: serverName, message: error });
      continue;
    }
    if (!Array.isArray(tools) || tools.length === 0) {
      errors.push({ server: serverName, message: "没有可用工具" });
      continue;
    }

    const sceneSource = `srv_${sanitizeToken(serverName)}`;
    const sceneId = capName(sceneSource, sceneSource);
    if (seenSceneIds.has(sceneId)) {
      errors.push({ server: serverName, message: `两个 server 适配后 scene id 撞名，跳过：${sceneId}` });
      continue;
    }
    seenSceneIds.add(sceneId);

    /** @type {Array<Record<string, any>>} */
    const toolEntries = [];
    for (const t of tools) {
      // issue #1211 评审②：原始名**只 trim 判空、不裁剪后透传**——server 可能真用带首尾空白的工具名，
      // 调用必须用原始名 `rawTool`；派生可见名与描述用 trim 后的干净名 `trimmedTool`。
      const rawTool = String(t?.name ?? "");
      const trimmedTool = rawTool.trim();
      if (trimmedTool === "") {
        errors.push({ server: serverName, message: "有工具缺少 name，已跳过" });
        continue;
      }
      const base = `${sanitizeToken(serverName)}__${sanitizeToken(trimmedTool)}`;
      const name = capName(base, base);
      const owner = seenToolNames.get(name);
      if (owner !== undefined) {
        // 跨 server 全局去重：`server__tool` 拼接不是无歧义编码（server "a"+tool "_x" 与
        // server "a_"+tool "x" 都得到 "a___x"），scene id 挡不住 ⇒ 全局记名并跳过后者。
        errors.push({ server: serverName, message: `工具适配后与 server "${owner}" 撞名，跳过：${name}` });
        continue;
      }
      seenToolNames.set(name, serverName);
      const description = typeof t?.description === "string" && t.description.trim() !== ""
        ? t.description
        : `${serverName} 的 ${trimmedTool} 工具`;
      const inputSchema = normalizeInputSchema(t?.inputSchema ?? t?.input_schema);
      toolEntries.push({
        name,
        description,
        inputSchema,
        // 调用透传**原始**工具名（rawTool），不是 trim/派生名。
        execute: (input) => callMcpServerTool(serverName, cfg, cwd, rawTool, input, resolvedConfigPath),
      });
    }
    if (toolEntries.length === 0) {
      errors.push({ server: serverName, message: "适配后没有可用工具" });
      continue;
    }

    // exposure 策略（issue #1211，沿用技能 `auto` 口径）：整份 schema 的 token 估算 > 阈值（2,000）
    // ⇒ 该 scene 全部工具 `exposure: "deferred"`（进场景目录、经 `scene_tools` 装载）；否则不加键（= direct）。
    const defTokens = estimateToolDefinitionTokens(toolEntries.map(({ execute, ...def }) => def));
    if (defTokens > AUTO_DEFER_TOKEN_THRESHOLD) {
      for (const entry of toolEntries) entry.exposure = "deferred";
    }

    const summary = `外部工具：${String(serverName).replace(/[\r\n]+/g, " ")}（${toolEntries.length} 个工具）`;
    scenes.push(createScene({ id: sceneId, summary, tools: toolEntries }));
  }

  return {
    enabled: true,
    scenes,
    errors,
    servers: [...serverNames],
    status,
    closeAll: closeAllMcpServers,
  };
}
