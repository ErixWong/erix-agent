# MCP Integration Design (erix CLI)

> Chinese version: [mcp-design_cn.md](mcp-design_cn.md)

The goal is to let erix use tools provided by MCP (Model Context Protocol) servers. MCP is a **host-side tool source only**: the CLI reads the configuration, connects to each configured server once at startup to call `tools/list`, and adapts every MCP tool into an ordinary canonical tool definition. In the text erix authors a model-facing surface never mentions "MCP" — there is no `mcp` proxy tool and no MCP notice in the system prompt (names/descriptions/schemas the server itself returns are passed through verbatim). Chat/REPL connect each configured server at startup to produce its tool definitions; connections are then reused (keep-alive) for later calls in the same process, and no MCP connection state is persisted across processes. `erix mcp` is a pure status command: it reads the configuration but does not connect to or spawn any server.

## Design principles

1. **Adapt, do not proxy**: each configured server becomes one **scene** (via `createScene`), and each MCP tool becomes an ordinary canonical tool definition mounted through the existing scene store. The model sees plain tools named `<server>__<tool>`; the word "MCP" appears nowhere in the model-visible surface (system prompt, tool names/descriptions we author, scene id/summary, catalog). Tool names, descriptions, and parameter schemas returned by the MCP server itself are passed through verbatim — that is the server's content, not ours.
2. **Exposure is automatic**: a scene whose whole schema exceeds the 2,000-token threshold (`estimateToolDefinitionTokens` from `src/tokens.js`, with the `AUTO_DEFER_TOKEN_THRESHOLD` constant in `src/skills/loader.js`) has all of its tools marked `exposure: "deferred"`, so it shows up in the scene catalog and the model pulls it in with `scene_tools({scene: "srv_<server>"})`. Smaller servers stay direct.
3. **Zero dependencies**: `bin/mcp.js` contains a hand-written MCP client using Node built-ins. Stdio uses newline-delimited JSON-RPC; streamable HTTP uses the built-in `fetch`.
4. **List at startup, then keep-alive**: chat/REPL call `createMcpScenes()` at startup, which connects to every configured server and runs `tools/list` once to produce canonical definitions (a per-server failure is recorded in `errors` and that server is skipped). Later tool calls reuse the same connection (keep-alive); nothing re-lists. A configured server is listed at startup even if its tools are never called, because adaptation itself requires `tools/list`.
5. **Standard configuration shape**: the client reads the `mcpServers` format used by common MCP clients, while applying erix's explicit configuration lookup rules.

## Configuration (`.mcp.json` or `~/.erix/mcp.json`)

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    },
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp@latest"],
      "env": { "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD": "1" }
    }
  }
}
```

Each entry in `mcpServers` uses one of the supported transports:

- **stdio**: `command` is required, with optional `args` and `env`. The child process is spawned with the CLI's current working directory and an environment formed by overlaying `env` on `process.env`.
- **Streamable HTTP**: `url` is required, with optional `headers`. Requests are sent as JSON-RPC `POST` requests and responses may be `application/json` or `text/event-stream`. A returned `Mcp-Session-Id` is cached and sent on subsequent requests.

When no explicit path is supplied, the lookup order is:

1. `.mcp.json` in the current working directory
2. `~/.erix/mcp.json`

The first existing file wins; the files are not merged. An explicit path is resolved relative to the current working directory and disables fallback lookup. The same `--config <path>` option is accepted by the CLI commands that use MCP. There is no separate `--mcp` flag.

HTTP header values support `!cat <path>`. `~` is expanded to the home directory, and a relative path is resolved relative to the MCP configuration file. The file contents are trimmed before being used as the header value.

If no configuration file is found, MCP is disabled and no scenes are built. Invalid JSON or a configuration without `mcpServers` makes `loadMcpConfig()` fail; `erix mcp` and `/mcp` display that error, while chat and the REPL print a warning to stderr and continue without MCP tools. An empty `mcpServers` object also leaves MCP disabled.

## Hand-written client (`bin/mcp.js`)

`bin/mcp.js` creates an internal `McpClient` for each configured server and does not depend on an MCP SDK.

- **Connection**: `connect()` coalesces concurrent connection attempts, reuses an already connected client, and otherwise starts a new transport. The handshake sends `initialize` with protocol version `2025-06-18`, empty client capabilities, and the erix client version, followed by `notifications/initialized`.
- **stdio transport**: the client spawns the configured command, reads newline-delimited JSON-RPC responses, and captures up to 4096 characters of stderr for connection errors. A stdio request times out after 120 seconds.
- **Streamable HTTP transport**: requests use `POST` with `Accept: application/json, text/event-stream`. JSON-RPC response IDs must match the request. SSE responses are read until the matching response ID arrives. HTTP requests and SSE reads time out after 300 seconds.
- **Reconnect behavior**: a failed connection is marked `error` and its failure is retained for status reporting. A later `connect()` call may try the transport again. A failed stdio handshake cleans up the child process. `close()` marks that client closed; `closeAllMcpServers()` closes every pooled client and clears the pool.
- **Tool metadata**: `listTools()` sends `tools/list` after connecting and caches the returned array after the first successful request.
- **Tool calls**: `callTool()` sends `tools/call` with the raw tool name and `args`, defaulting arguments to `{}` when omitted.
- **Connection pool**: clients are pooled by server name, working directory, resolved configuration path, and normalized server configuration. This prevents two configurations that happen to use the same server name from sharing a connection.
- **Result formatting**: text content blocks are joined with newlines. `image` and `resource` blocks, as well as base64 data URLs in text blocks, become `[data-url omitted]`. Results are limited to 4096 characters; oversized results include a truncation notice with the original character count.

Transport and JSON-RPC failures are surfaced as MCP connection errors. During `createMcpScenes()`, a per-server failure (a failed `tools/list`, or a server that returns no tools) is recorded in the adapter's `errors` array and that server's scene is skipped; the remaining servers still build, and the host prints a stderr warning. A single bad server never kills the session.

## Adapter: `createMcpScenes()`

`createMcpScenes({ mcpConfigPath, cwd, home })` is async and returns:

```
{ enabled, error?, scenes: Scene[], errors: [{ server, message }], servers: string[], status(), closeAll }
```

- It reads the configuration (keeping the `{ enabled:false, error }` semantics for a read failure) and, for each server in parallel, runs `tools/list` and adapts the result.
- **Scene naming**: `id = "srv_" + sanitize(serverName)` (only `[A-Za-z0-9_-]`, other characters replaced with `_`, capped at 64). `summary = "外部工具：" + serverName + "（" + N + " 个工具）"` — a single line with no "MCP" wording.
- **Tool naming**: `sanitize(serverName) + "__" + sanitize(toolName)`; over 64 characters it is truncated and an 8-character hash suffix is appended for uniqueness. A duplicate tool name inside a scene, or two servers whose names sanitize to the same value, is recorded in `errors` and the latter is skipped.
- **Tool definition**: `{ name, description, inputSchema, exposure?, execute }`. An empty `description` falls back to `"<server> 的 <tool> 工具"`. The `inputSchema` is normalized at the top level: a non-object becomes `{type:"object",properties:{}}`; a missing `type` is filled with `"object"`; a non-object `properties` becomes `{}`; `required` is filtered down to string keys that exist in `properties`. Property entries that lack a `type` are passed through unchanged — the adapter never invents a type.
- **Exposure**: if `estimateToolDefinitionTokens(<scene definitions>)` exceeds 2,000, every tool in that scene gets `exposure: "deferred"`; otherwise the `exposure` key is omitted (= direct).
- **execute** routes to `callMcpServerTool(server, cfg, cwd, <raw tool name>, input, configPath)`. A thrown transport/JSON-RPC error is left for the engine to turn into an `is_error` result; the adapter does not swallow it into success text.
- **`status()`** reports each configured server's current state (`idle`, `connecting`, `connected`, or an error string prefixed with `错误：`) without opening new connections; **`closeAll()`** closes every pooled client.

## CLI and REPL integration (`bin/cli.js` and `bin/repl.js`)

- `erix chat` and `erix repl` accept `--config <path>`. The selected path is passed to both the normal CLI configuration loader and MCP configuration lookup. Without it, MCP uses the current-directory or home-directory search order described above.
- At startup the CLI and REPL `await createMcpScenes(...)`, feed `mcp.scenes` into `assembleCliScenes({ mcpScenes })` (registered after the recall scenes and before `scene_tools`, ordered cli → skill → notes → recall → mcp scenes → scene_tools), and add the adapted tool names to `builtinNames` so skills cannot override them. `mcp.error` / `mcp.errors` are printed as stderr warnings.
- `erix mcp [--config <path>]` loads the MCP configuration and prints each configured server with its current connection state (using `servers` / `status()`). It does **not** connect to or spawn servers: unconnected servers report `idle`, so a first-time handshake failure is **not** detected by this command.
- The interactive REPL provides `/mcp`, which reports the same configured servers and states. It also reports a malformed MCP configuration instead of silently hiding it.
- Normal chat completion, the CLI entry point's finalization, and REPL shutdown close every connection (via the adapter's `closeAll()`, which is `closeAllMcpServers()`). There is no separate `SIGTERM` handler in the CLI integration.

## Tests

The MCP unit tests are in `test/mcp.test.js`, with the host-surface checks in `test/mcp-host-scenes-1211.test.js`. Fixtures are in the repository-root `fixtures/` directory, not under `test/`:

- `fixtures/mock-mcp-server.mjs` is a zero-dependency stdio server implementing the `initialize` handshake, `tools/list`, and `tools/call` for four tools (`echo`, `uppercase`, `image`, `binary`). It can simulate a failed handshake, write its PID for lifecycle assertions, and inject an arbitrary `tools/list` payload through the `MOCK_MCP_TOOLS_JSON` environment variable (off by default, so existing behavior is unchanged).
- `fixtures/mock-mcp-http-server.mjs` exercises streamable HTTP with JSON and SSE responses, session IDs, authorization headers, and deliberately mismatched response IDs.
- Configuration tests cover explicit paths, `.mcp.json` lookup, missing files, valid configuration, invalid JSON, and missing `mcpServers`.
- Adapter tests cover disabled/enabled/error states, one-scene-per-server naming, tool-name sanitization and collision skipping, `inputSchema` fallbacks, description fallback, the `exposure: "deferred"` threshold, execute routing, `status()`, and skipping empty or failed servers.
- Host-surface tests (`mcp-host-scenes-1211`) assert the model-visible surface has no `mcp` tool and no "MCP" text, that direct tools appear as `<server>__<tool>`, that a fat server is listed in the catalog, and that `scene_tools({scene:"srv_<server>"})` loads it.
- HTTP tests verify JSON and SSE list/call flows, `!cat` header expansion relative to both the working directory configuration and an explicit configuration file, session reuse, and response-ID validation.

## Red lines

1. Keep `dependencies` empty. MCP code may use Node built-ins and local relative modules only.
2. Never expose an "MCP" concept to the model: there is no `mcp` proxy tool and no MCP notice. The host adapts each MCP tool into an ordinary canonical tool definition, one scene per server, with automatic `exposure`.
3. Adaptation requires `tools/list`, so chat/REPL connect and list every configured server at startup (this is the "list tools at startup" model — do not claim lazy per-call connection here). `erix mcp` must NOT connect or spawn; it only reads state. Close every transport when the host that created scenes exits (including when setup throws after `createMcpScenes`).
4. Never commit plaintext keys or tokens. Tests use temporary directories, generated configurations, and mock servers.
5. Keep MCP integration in `bin/`; do not alter the existing `src/` loop or provider implementation for this feature (the skill exposure helper is reused as-is).
6. Always clean up MCP transports when the CLI or REPL exits; no child process or active HTTP request may leak.

## Acceptance

- `node --check bin/mcp.js bin/cli.js bin/repl.js`
- `npm test` passes without skipped MCP coverage.
- `erix mcp [--config <path>]` reports the configured server list and current states without connecting (unconnected servers show `idle`; the command does not detect first-time handshake failures).
- With a valid MCP configuration, `erix chat` / `erix repl` mount the adapted tools (direct as `<server>__<tool>`, or deferred via the scene catalog and `scene_tools`), and the model-visible system prompt and tool surface contain no "mcp"/"MCP" text and no tool named `mcp`.
- Stdio and streamable HTTP fixtures cover handshake, listing, calling, errors, session reuse, and cleanup.
