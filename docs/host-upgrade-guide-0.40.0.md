<!-- doc-version: 0.40.0 -->
# Host upgrade guide: 0.40.0
> Chinese version: [host-upgrade-guide-0.40.0_cn.md](host-upgrade-guide-0.40.0_cn.md).

> Scope: the 0.40.0 cut (issues #1210, #1211; PRs #1212, #1213, #1214). **No library export is
> removed, renamed or re-defaulted**; the MCP changes are in the CLI/REPL host layer (`bin/`), and
> `src/` never knew about MCP. Two model-visible surfaces change: the tool prompts are revised
> (#1210) and MCP is no longer a model-visible concept — the `mcp` proxy tool and its system-prompt
> notice are removed, and configured MCP servers are adapted into ordinary tool scenes instead
> (#1211).

## 1. Read this first

| If you … | then in 0.40.0 |
|---|---|
| drive `erix chat` / `erix repl` with a `.mcp.json` | the `mcp` proxy tool is gone. At startup each configured server's `tools/list` is read and its tools become ordinary tool definitions in one scene per server: scene id `srv_<server>`, tool names `<server>__<tool>`, scene summary `外部工具：<server>（N 个工具）`. A scene whose tool schemas estimate over 2,000 tokens is `deferred` and enters the scene catalog, loaded via `scene_tools({scene:"srv_<server>"})`. `--tools` allowlist accepts the adapted tool names |
| call the `mcp` tool by name (`mcp{action:"list"|"search"|"call"|"status"}`) from a prompt, script or saved transcript | that tool no longer exists. Call the adapted `<server>__<tool>` names instead; list/status stay host-side (`erix mcp` / `/mcp`) |
| run `erix mcp` | output is unchanged (`MCP server 配置：` + `  - <server>：<state>`), but the command now **never connects or spawns** servers — a server reads `idle` until a chat/REPL session has connected, and first-handshake failures are not detected by `erix mcp` |
| call `buildCliSystemPrompt({ mcpEnabled })` | `mcpEnabled` is removed; no MCP notice is appended any more (an unknown key is ignored by JS, but delete it from your code) |
| pass `mcpProxy` to `assembleCliScenes` | the parameter is now `mcpScenes`: an array of `createScene` results (same shape check as `recallScenes`, ids reserved against skill scenes, registered after recall and before `scene_tools`) |
| import `createMcpProxyTool` from `bin/mcp.js` | removed. Use `createMcpScenes` (async, `{ enabled, error?, scenes, errors, servers, status(), closeAll }`) to adapt tools, or `createMcpStatus` (sync, `{ enabled, error?, servers, status() }`) for status-only paths |
| build prompts with `buildCliToolsSystemPrompt` | new optional parameters `recallRead` (default `true`) and `mountedNames` (default `undefined` = no supplement line). With `recallRead: false` the prompt contains no `recall_read` occurrence; the CLI/REPL, delegate child runs and the `erix_run` host derive it from the real tool surface |
| call `recall_read` with an `evidenceRef` | the schema now declares `required: ["round_no","row_key","msg_seq","charRange","sha256"]` (`bytes` stays optional), matching what `evidenceRefShapeError` already enforced at runtime; callers that omitted a field were already answered `status:"invalid"` |
| parse the `readFile` tool description | it is compressed from 2,188 to 760 characters and no longer states estimator-derived token ranges or repo-measured figures; the semantics (offset 0-based / result lines 1-based, `limit` default 200, `max_bytes` default 262144 = 256KB covering the returned text window with the trailing token-estimate line appended beyond it, `max_estimated_tokens` as an additional cap with the smaller winning, exact continuation `offset`, heuristic token line excluding itself) are unchanged |
| rely on the old `edit` description sentence `mixed line endings are matched verbatim` | the description now states the actual behaviour: a file containing any CRLF is matched in LF space and written back with CRLF restored, lone CR characters are left as-is, mixed CRLF/LF line endings are not preserved line by line |
| run `--delegate` child runs | unchanged: children still get no MCP scenes and no `scene_tools`; they keep `recall_read` / `recall_ask` |

## 2. What changes

### 2.1 Tool prompts revised; `recall_read` guidance follows the tool surface (#1210)

`buildCliToolsSystemPrompt` gains `recallRead` (default `true`) and `mountedNames`. When
`recall_read` is on the surface the situation paragraph appends a deterministic retrieval guide
(`recall_read({pattern, fromRound, toRound})`, try distinctive literals first, retry patterns or
narrow the round range) and the provenance bullet becomes `具体数值必须来自当前工具返回（含
recall_read）或 note_read，不得编造`; when `recall_read` is absent the prompt contains zero
`recall_read` occurrences (all four surfaces — CLI, REPL, delegate child runs, `erix_run` — derive
this from the real tool surface). The tool list line is followed by a `本工具面另注册：…` line for
default-mounted tools outside the CLI registration surface (notes, recall, `scene_tools`).

Descriptions are aligned with the implementation: `recall_read` is the primary recall entry
(pattern strategy, self-match warning, round-mode 1500-token cap caliber, full status list
`found / no_match / empty / not_folded / invalid / error / stale / unrecoverable / truncated`);
`recall_ask` is marked a low-priority last resort with budget caps; the notes descriptions are
tailored per tool; `writeFile` / `exec` / `tree` carry the actionable facts; `edit` no longer claims
mixed line endings are matched verbatim; the `mcp` description no longer hardcodes servers; the
`readFile` description drops to 760 characters (see the table above). EN/CN contract documents are
updated in the same release.

### 2.2 MCP is a host-side tool source only (#1211)

`bin/mcp.js` replaces `createMcpProxyTool` with an async `createMcpScenes({ mcpConfigPath, cwd,
home })` returning `{ enabled, error?, scenes, errors, servers, status(), closeAll }`. For every
configured server it runs `initialize` + `tools/list` in parallel at chat/REPL startup and adapts
each MCP tool into an ordinary tool definition inside one `createScene` per server:

- scene id `srv_<server>` (sanitized to `[A-Za-z0-9_-]`, ≤64), summary `外部工具：<server>（N 个工具）`;
- tool names `<server>__<tool>` (sanitized, capped at 64 with an 8-hex sha256 suffix, globally
  de-duplicated across servers — a cross-server collision is recorded in `errors` and the later tool
  is skipped; the raw server-side tool name is preserved for the call);
- `inputSchema` top-level fixups only (`type:"object"`, object `properties`, `required` filtered to
  declared properties) — property schemas are passed through untouched;
- exposure follows the skill `auto` rule: a scene whose tool definitions estimate over
  `AUTO_DEFER_TOKEN_THRESHOLD` (2,000 tokens) marks every tool `deferred` (catalog + `scene_tools`),
  otherwise the tools are direct;
- a server that fails to list tools, exposes none, or collides on a scene id is recorded in `errors`,
  skipped, and warned on stderr without killing the session.

`assembleCliScenes` takes `mcpScenes` (array of scenes, same shape validation as `recallScenes`; ids
reserved against skill scenes; registered after recall and before `scene_tools`). CLI/REPL add the
adapted tool names to `builtinNames` and close MCP clients on initialization failure as well.
`erix mcp` uses the new synchronous `createMcpStatus`, which reads config and per-server status
without connecting, listing or spawning anything.

The model-visible surface carries no MCP wording produced by this repository: the `mcp` proxy tool
and `MCP_PROXY_NOTICE` are removed, connection errors read `外部工具 server "…"`, and the long-result
truncation marker reads `[结果已截断…]`. Tool names, descriptions and schemas returned by an MCP
server itself are passed through verbatim and may contain whatever the server wrote.

## 3. What does not need to change

No `src/` export, option name, store signature, dependency or default changed; `src/` never knew
about MCP. `recall_read` / `recall_ask` behaviour, the `erix_run` host (it never mounted MCP), the
delegate child run surface (no MCP scenes, no `scene_tools`) and the MCP transport / client pool
code (`listMcpServerTools`, `callMcpServerTool`, `closeAllMcpServers`, `loadMcpConfig`) are
unchanged. Hosts that do not use the CLI/REPL MCP integration or the removed prompt parameter need
no edit.
