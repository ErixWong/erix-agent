# MCP 集成设计（erix CLI）

> 英文版：[mcp-design.md](mcp-design.md)

目标是让 erix 使用 MCP（Model Context Protocol）server 提供的工具。MCP **只是宿主侧的工具源**：CLI 读取配置、启动时对每个配置的 server 连一次并调 `tools/list`，把每个 MCP 工具适配成一条普通的 canonical tool definition。在本仓库写出的模型可见文案里从不出现「MCP」——没有 `mcp` 代理工具，系统提示里也没有 MCP 通告（server 自己返回的工具名/描述/schema 原样透传）。chat/REPL 在启动时连每个配置的 server 以产出其工具定义；之后同一进程内的后续调用复用同一连接（keep-alive），进程之间不持久化任何 MCP 连接状态。`erix mcp` 是纯状态命令：只读配置，不连接、不拉起任何 server。

## 设计原则

1. **适配，而非代理**：每个配置的 server 变成一个**场景**（经 `createScene`），每个 MCP 工具变成一条普通的 canonical tool definition，经现有场景 store 装配。模型看到的是名为 `<server>__<tool>` 的普通工具；「MCP」字样不出现在任何模型可见面（系统提示、我们自己写的工具名/描述、scene id/summary、目录段）。MCP server 自己返回的工具名、描述、参数 schema 原样透传——那是 server 的内容，不是我们写的。
2. **exposure 自动判定**：某场景整份 schema 超过 2,000 token 阈值（`src/tokens.js` 的 `estimateToolDefinitionTokens`，阈值常量 `AUTO_DEFER_TOKEN_THRESHOLD` 在 `src/skills/loader.js`）时，其全部工具标 `exposure: "deferred"`，于是它进场景目录段，模型用 `scene_tools({scene: "srv_<server>"})` 拉取。schema 小的 server 保持 direct。
3. **零依赖**：`bin/mcp.js` 用 Node 内置模块手写 MCP 客户端。stdio 用换行分隔的 JSON-RPC；streamable HTTP 用内置 `fetch`。
4. **启动时列工具，之后保活**：chat/REPL 启动时调 `createMcpScenes()`，它连每个配置的 server 并跑一次 `tools/list` 以产出 canonical 定义（单 server 失败记进 `errors` 并跳过该 server）。之后的工具调用复用同一连接（keep-alive）；不再重复 list。即使一个 server 的工具从未被调，启动时仍会列它，因为适配本身需要 `tools/list`。
5. **标准配置形状**：客户端读取常见 MCP 客户端共用的 `mcpServers` 格式，同时套用 erix 的显式配置查找规则。

## 配置（`.mcp.json` 或 `~/.erix/mcp.json`）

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

`mcpServers` 里每个条目用以下受支持的传输之一：

- **stdio**：`command` 必填，`args`、`env` 可选。子进程以 CLI 当前工作目录启动，环境为在 `process.env` 上叠加 `env`。
- **Streamable HTTP**：`url` 必填，`headers` 可选。请求以 JSON-RPC `POST` 发出，响应可以是 `application/json` 或 `text/event-stream`。返回的 `Mcp-Session-Id` 会被缓存并在后续请求发送。

未显式给路径时，查找顺序为：

1. 当前工作目录下的 `.mcp.json`
2. `~/.erix/mcp.json`

先存在者胜，文件之间不合并。显式路径相对当前工作目录解析，并禁用回退查找。使用 MCP 的 CLI 命令都接受同一个 `--config <path>` 选项。没有单独的 `--mcp` 标志。

HTTP header 值支持 `!cat <path>`。`~` 展开到家目录，相对路径相对 MCP 配置文件解析。文件内容会被 trim 后用作 header 值。

找不到配置文件时 MCP 关闭，且不产出任何场景。JSON 非法或缺 `mcpServers` 会让 `loadMcpConfig()` 失败；`erix mcp` 与 `/mcp` 显示该错误，而 chat 与 REPL 往 stderr 打一条告警并在没有 MCP 工具的情况下继续。空的 `mcpServers` 对象同样使 MCP 关闭。

## 手写客户端（`bin/mcp.js`）

`bin/mcp.js` 为每个配置的 server 建一个内部 `McpClient`，不依赖任何 MCP SDK。

- **连接**：`connect()` 合并并发连接尝试，复用已连接的客户端，否则启一条新传输。握手用协议版本 `2025-06-18` 发 `initialize`，带空 client capabilities 与 erix 客户端版本，随后发 `notifications/initialized`。
- **stdio 传输**：客户端 spawn 配置的命令，读换行分隔的 JSON-RPC 响应，并为连接错误最多捕获 4096 字符的 stderr。stdio 请求 120 秒超时。
- **Streamable HTTP 传输**：请求用 `POST`，带 `Accept: application/json, text/event-stream`。JSON-RPC 响应 id 必须与请求匹配。SSE 响应读到匹配的响应 id 为止。HTTP 请求与 SSE 读取 300 秒超时。
- **重连行为**：连接失败标 `error` 并保留失败原因供 status 汇报。之后的 `connect()` 可再试该传输。stdio 握手失败会清理子进程。`close()` 标该客户端已关闭；`closeAllMcpServers()` 关闭池内所有客户端并清空池。
- **工具元数据**：`listTools()` 在连接后发 `tools/list`，并在首次成功后缓存返回数组。
- **工具调用**：`callTool()` 用原始工具名与 `args` 发 `tools/call`，缺省参数为 `{}`。
- **连接池**：客户端按 server 名、工作目录、解析后的配置路径、归一化后的 server 配置入池。这防止两个恰好同名 server 的配置共用一条连接。
- **结果格式化**：text 内容块用换行拼接。`image`、`resource` 块以及 text 块里的 base64 data URL 变成 `[data-url omitted]`。结果限 4096 字符；超限结果附一条带原始字符数的截断说明。

传输与 JSON-RPC 失败以 MCP 连接错误呈现。`createMcpScenes()` 期间，单 server 失败（`tools/list` 失败，或 server 返回零工具）会记进 adapter 的 `errors` 数组并跳过该 server 的场景；其余 server 照常产出，宿主往 stderr 打一条告警。单个坏 server 永不打死会话。

## 适配器：`createMcpScenes()`

`createMcpScenes({ mcpConfigPath, cwd, home })` 是 async，返回：

```
{ enabled, error?, scenes: Scene[], errors: [{ server, message }], servers: string[], status(), closeAll }
```

- 它读取配置（配置读取失败沿用 `{ enabled:false, error }` 语义），并对每个 server 并行跑 `tools/list` 后适配。
- **scene 命名**：`id = "srv_" + sanitize(serverName)`（只留 `[A-Za-z0-9_-]`，其它字符换 `_`，≤64）。`summary = "外部工具：" + serverName + "（" + N + " 个工具）"`——单行、无 MCP 字样。
- **工具命名**：`sanitize(serverName) + "__" + sanitize(toolName)`；超 64 字符时截断并附 8 位短 hash 保唯一。场景内重名，或两个 server sanitize 后撞名，会记进 `errors` 并跳过后者。
- **工具定义**：`{ name, description, inputSchema, exposure?, execute }`。`description` 为空时兜底 `"<server> 的 <tool> 工具"`。`inputSchema` 顶层归一：非对象 ⇒ `{type:"object",properties:{}}`；缺 `type` ⇒ 补 `"object"`；`properties` 非对象 ⇒ `{}`；`required` 过滤成只留 `properties` 里存在的字符串键。**缺类型的 property 原样透传——适配器绝不发明类型。**
- **exposure**：`estimateToolDefinitionTokens(<场景定义>)` 超过 2,000 时，该场景全部工具标 `exposure: "deferred"`；否则不加 `exposure` 键（= direct）。
- **execute** 路由到 `callMcpServerTool(server, cfg, cwd, <原始工具名>, input, configPath)`。抛出的传输/JSON-RPC 错误留给引擎转成 `is_error` 结果；适配器不把它吞成成功文本。
- **`status()`** 汇报每个配置 server 的当前状态（`idle`、`connecting`、`connected`，或以 `错误：` 开头的错误串）而不新起连接；**`closeAll()`** 关闭池内所有客户端。

## CLI 与 REPL 集成（`bin/cli.js` 与 `bin/repl.js`）

- `erix chat` 与 `erix repl` 接受 `--config <path>`。所选路径同时传给普通 CLI 配置加载器与 MCP 配置查找。不给时，MCP 用上述当前目录或家目录查找顺序。
- 启动时 CLI 与 REPL `await createMcpScenes(...)`，把 `mcp.scenes` 喂给 `assembleCliScenes({ mcpScenes })`（排在 recall 场景之后、`scene_tools` 之前，顺序 cli → skill → notes → recall → mcp scenes → scene_tools），并把适配后的工具名加进 `builtinNames`，使技能不能覆盖它们。`mcp.error` / `mcp.errors` 作为 stderr 告警打印。
- `erix mcp [--config <path>]` 加载 MCP 配置，用 `servers` / `status()` 打印每个配置的 server 及其当前连接状态。它**不**连接、**不**拉起 server：未连接的 server 报 `idle`，故首次握手失败**不会**被这条命令检测到。
- 交互式 REPL 提供 `/mcp`，汇报同样的配置 server 与状态。配置损坏时它也汇报，而非静默隐藏。
- 正常 chat 收尾、CLI 入口的最终化、REPL 关闭都会关闭所有连接（经 adapter 的 `closeAll()`，即 `closeAllMcpServers()`）。CLI 集成里没有单独的 `SIGTERM` 处理。

## 测试

MCP 单元测试在 `test/mcp.test.js`，宿主可见面检查在 `test/mcp-host-scenes-1211.test.js`。fixture 在仓库根的 `fixtures/` 目录，不在 `test/` 下：

- `fixtures/mock-mcp-server.mjs` 是零依赖 stdio server，实现 `initialize` 握手、`tools/list`、`tools/call`（四个工具：`echo`、`uppercase`、`image`、`binary`）。它能模拟握手失败、写 PID 供生命周期断言，并能通过 `MOCK_MCP_TOOLS_JSON` 环境变量注入任意 `tools/list` 负载（缺省关闭，故既有行为不变）。
- `fixtures/mock-mcp-http-server.mjs` 覆盖 streamable HTTP 的 JSON 与 SSE 响应、session id、授权 header、故意错配的响应 id。
- 配置测试覆盖显式路径、`.mcp.json` 查找、缺文件、有效配置、非法 JSON、缺 `mcpServers`。
- 适配器测试覆盖 disabled/enabled/error 状态、每 server 一个 scene 的命名、工具名 sanitize 与撞名跳过、`inputSchema` 兜底、description 兜底、`exposure: "deferred"` 阈值、execute 路由、`status()`，以及跳过空工具或失败的 server。
- 宿主可见面测试（`mcp-host-scenes-1211`）断言模型可见面没有 `mcp` 工具、无「MCP」字样，direct 工具以 `<server>__<tool>` 出现，大 schema server 进目录段，且 `scene_tools({scene:"srv_<server>"})` 能装载。
- HTTP 测试覆盖 JSON 与 SSE 的 list/call 流程、相对工作目录配置与显式配置文件的 `!cat` header 展开、session 复用、响应 id 校验。

## 红线

1. `dependencies` 保持为空。MCP 代码只能用 Node 内置与本地相对模块。
2. 永不向模型暴露「MCP」概念：没有 `mcp` 代理工具，也没有 MCP 通告。宿主把每个 MCP 工具适配成一条普通 canonical tool definition，一 server 一场景，`exposure` 自动判定。
3. 适配需要 `tools/list`，所以 chat/REPL 在启动时连并列每个配置的 server（这是「启动时列工具」模型——不要在这里声称懒连接）。`erix mcp` 绝不连接或 spawn；只读状态。创建过场景的宿主退出时（包括 `createMcpScenes` 之后初始化抛错）要关闭所有传输。
4. 永不提交明文 key 或 token。测试用临时目录、生成的配置与 mock server。
5. MCP 集成留在 `bin/`；本特性不改动现有 `src/` 循环或 provider 实现（复用技能 exposure 助手，原样使用）。
6. CLI 或 REPL 退出时始终清理 MCP 传输；不得泄漏子进程或活跃 HTTP 请求。

## 验收

- `node --check bin/mcp.js bin/cli.js bin/repl.js`
- `npm test` 通过且没有跳过的 MCP 覆盖。
- `erix mcp [--config <path>]` 不连接即汇报配置的 server 列表与当前状态（未连接的 server 显示 `idle`；该命令不检测首次握手失败）。
- 有有效 MCP 配置时，`erix chat` / `erix repl` 装配适配后的工具（direct 以 `<server>__<tool>`，或 deferred 经场景目录段与 `scene_tools`），且模型可见的系统提示与工具面里没有「mcp」/「MCP」字样、没有名为 `mcp` 的工具。
- stdio 与 streamable HTTP fixture 覆盖握手、列表、调用、错误、session 复用、清理。
