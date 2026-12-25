<!-- doc-version: 0.39.2 -->
# 宿主升级指南：0.39.2
> English version: [host-upgrade-guide-0.39.2.md](host-upgrade-guide-0.39.2.md).

> 范围：0.39.2 切版（issue #1210、#1211；PR #1212、#1213、#1214）。**不删除、不改名、也不为库改任何
> 默认值**；MCP 的改动在 CLI/REPL 宿主层（`bin/`），`src/` 从来不知道 MCP。模型可见面有两处变化：工具
> 提示词全面复审（#1210）；MCP 不再是模型可见概念——`mcp` 代理工具与其系统提示通告删除，配置的 MCP
> server 改为适配成普通工具场景（#1211）。

## 1. 先读这一张

| 如果你…… | 在 0.39.2 |
|---|---|
| 用 `.mcp.json` 跑 `erix chat` / `erix repl` | `mcp` 代理工具没了。启动时读取每个配置 server 的 `tools/list`，把它的工具变成一 server 一场景里的普通工具定义：scene id `srv_<server>`、工具名 `<server>__<tool>`、summary `外部工具：<server>（N 个工具）`。工具 schema 估算超过 2,000 token 的场景标 `deferred` 并进场景目录，经 `scene_tools({scene:"srv_<server>"})` 装载。`--tools` 白名单接受适配后的工具名 |
| 在提示词、脚本或存档 transcript 里按名调 `mcp` 工具（`mcp{action:"list"|"search"|"call"|"status"}`） | 该工具不存在了，改调适配后的 `<server>__<tool>` 名；list/status 留在宿主侧（`erix mcp` / `/mcp`） |
| 跑 `erix mcp` | 输出不变（`MCP server 配置：` + `  - <server>：<state>`），但该命令现在**不连接、不拉起**任何 server——server 在 chat/REPL 连过之前显示 `idle`，首次握手失败也不会被 `erix mcp` 发现 |
| 调 `buildCliSystemPrompt({ mcpEnabled })` | `mcpEnabled` 已删除，不再追加任何 MCP 通告（JS 会忽略未知键，但请从代码里删掉） |
| 给 `assembleCliScenes` 传 `mcpProxy` | 参数改叫 `mcpScenes`：`createScene` 产出的场景数组（形状校验同 `recallScenes`，id 对技能场景保留，注册在 recall 之后、`scene_tools` 之前） |
| 从 `bin/mcp.js` 导入 `createMcpProxyTool` | 已删除。适配工具用 `createMcpScenes`（async，`{ enabled, error?, scenes, errors, servers, status(), closeAll }`），纯状态路径用 `createMcpStatus`（同步，`{ enabled, error?, servers, status() }`） |
| 用 `buildCliToolsSystemPrompt` 拼提示词 | 新增可选参数 `recallRead`（缺省 `true`）与 `mountedNames`（缺省 `undefined` = 不输出补充行）。`recallRead: false` 时提示词里零个 `recall_read` 字样；CLI/REPL、delegate 子 run 与 `erix_run` 宿主都从真工具面现推 |
| 用 `evidenceRef` 调 `recall_read` | schema 新增 `required: ["round_no","row_key","msg_seq","charRange","sha256"]`（`bytes` 仍可选），与 `evidenceRefShapeError` 运行时强制字段一致；漏字段的调用此前也已被回 `status:"invalid"` |
| 解析 `readFile` 工具描述 | 从 2,188 字符压到 760 字符，不再给由估算器推出的 token 区间或仓内实测数字；语义不变（offset 0-based / 结果行号 1-based、`limit` 默认 200、`max_bytes` 默认 262144 = 256KB 只管返回文本窗口且末尾估值行在额度外追加、`max_estimated_tokens` 额外再卡取更小者、截断给精确续读 `offset`、启发式估值行不含自身） |
| 依赖旧 `edit` 描述那句 `mixed line endings are matched verbatim` | 描述改为实际行为：含 CRLF 的文件在 LF 空间匹配、写回还原 CRLF，裸 CR 原样保留，混合 CRLF/LF 不逐行保留 |
| 用 `--delegate` 子 run | 不变：子 run 仍不含 MCP 场景与 `scene_tools`，仍挂 `recall_read` / `recall_ask` |

## 2. 改了什么

### 2.1 工具提示词复审；`recall_read` 指引跟工具面走（#1210）

`buildCliToolsSystemPrompt` 新增 `recallRead`（缺省 `true`）与 `mountedNames`。`recall_read` 在工具面
上时处境段追加确定性检索指引（`recall_read({pattern, fromRound, toRound})`，先猜高辨识度字面，不命中就
换 pattern 或收窄轮区间），数值来源 bullet 变为 `具体数值必须来自当前工具返回（含 recall_read）或
note_read，不得编造`；`recall_read` 不在面上时提示词里零个 `recall_read` 字样（CLI、REPL、delegate 子
run、`erix_run` 四种宿主全部从真工具面现推）。工具清单行后补「本工具面另注册：…」行（默认挂载但不在 CLI
注册面上的 notes、recall、`scene_tools`）。

描述与实现对齐：`recall_read` 标为首选回忆入口（pattern 打捞策略、自匹配提醒、round 模式 1500 token
顶口径、status 全集 `found / no_match / empty / not_folded / invalid / error / stale / unrecoverable /
truncated`）；`recall_ask` 标为低优先级/最后手段并说明预算上限；notes 四个描述按工具裁剪；
`writeFile` / `exec` / `tree` 补可操作事实；`edit` 不再声称 mixed line endings 逐字匹配；`mcp` 描述去掉
硬编码 server；`readFile` 描述压到 760 字符（见上表）。EN/CN 契约文档同版更新。

### 2.2 MCP 只做宿主工具源（#1211）

`bin/mcp.js` 用 async `createMcpScenes({ mcpConfigPath, cwd, home })` 替换 `createMcpProxyTool`，返回
`{ enabled, error?, scenes, errors, servers, status(), closeAll }`。chat/REPL 启动时对每个配置 server 并行
跑 `initialize` + `tools/list`，把每个 MCP 工具适配成一 server 一 `createScene` 场景里的普通工具定义：

- scene id `srv_<server>`（sanitize 到 `[A-Za-z0-9_-]`，≤64），summary `外部工具：<server>（N 个工具）`；
- 工具名 `<server>__<tool>`（sanitize、超 64 截断附 8 位 sha256 短 hash、跨 server 全局去重——撞名记进
  `errors` 并跳过后者；调用时透传 server 侧原始工具名）；
- `inputSchema` 只做顶层兜底（`type:"object"`、`properties` 对象、`required` 过滤成已声明属性）——属性
  schema 原样透传；
- 曝光沿用技能 `auto` 口径：场景工具定义估算超过 `AUTO_DEFER_TOKEN_THRESHOLD`（2,000 token）⇒ 全组标
  `deferred`（进目录段 + `scene_tools`），否则 direct；
- 列工具失败、没有工具或 scene id 撞名的 server 记进 `errors`、跳过并在 stderr 告警，不打死会话。

`assembleCliScenes` 收 `mcpScenes`（场景数组，形状校验同 `recallScenes`；id 对技能场景保留；注册在 recall
之后、`scene_tools` 之前）。CLI/REPL 把适配后的工具名加进 `builtinNames`，初始化失败也关闭 MCP 客户端。
`erix mcp` 用新的同步 `createMcpStatus`：只读配置与各 server 状态，不连接、不列工具、不拉起任何东西。

本仓写出的模型可见面不含 MCP 字样：`mcp` 代理工具与 `MCP_PROXY_NOTICE` 删除，连接错误写
`外部工具 server "…"`，长结果截断标记写 `[结果已截断…]`。MCP server 自己返回的工具名、描述与 schema 原样
透传，可能带它自己写的任何字样。

## 3. 不需要改什么

没有 `src/` 导出、选项名、store 签名、依赖或默认值改动；`src/` 从来不知道 MCP。`recall_read` /
`recall_ask` 行为、`erix_run` 宿主（从未挂 MCP）、delegate 子 run 工具面（无 MCP 场景、无 `scene_tools`）与
MCP 传输/client 池代码（`listMcpServerTools`、`callMcpServerTool`、`closeAllMcpServers`、`loadMcpConfig`）
不变。不用 CLI/REPL 的 MCP 集成、也不传被删提示词参数的宿主无需改动。
