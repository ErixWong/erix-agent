# ADR-005：工具体系三层——契约在库、执行在调用方、参考实现走子路径

> **状态（2026-10-29）——正文用的是已退役拼写。** 本文记录的是**当时**作出的决定。它写于扁平拼写
> 时代（≤ 0.27，而 **0.27 从未发布**），因此正文里的选项名是名称闸口现在当场拒的扁平拼写
> （`timeoutMs`、`toolResultTtl`、`initialMessages` …）。这些扁平拼写已退役；同一个旋钮今天在役的拼写是 `config.*`
> 路径，权威对照表见 `docs/host-consumer-contract.md`。下面正文**一字未改**，这是**有意**的：
> 把决定记录改写成今天的拼写等于伪造历史。

> English version: [005-tool-system.md](005-tool-system.md)

- 状态：已决策（2026-08-29）
- 背景：最纠结的问题。两个约束拉扯：
  - app_container 红线："LLM 只发工具调用请求，执行由可信代码校验白名单后转发，
    LLM 无任何直接执行面"——**库绝不能自带会执行的工具**。
  - 但零内置意味着每个项目重写 readFile/rg/tree 和路径牢笼——而这些**逻辑本身**是通用的。

## 决策：三层分离

### 第一层：工具契约（核心包，零工具）

- 规范 `ToolSchema`（JSON Schema 入参），**协议序列化由适配层负责**
  （OpenAI `tools[].function` ⇄ Anthropic `tools[].input_schema`，调用方只写一份）。
- `executeTool({ id, name, input, context, signal })` 回调是循环的唯一执行入口，实现永远在调用方。
- `onToolResult` 钩子：结果回喂 LLM 前的后处理点（截断/脱敏/扫描），
  项目政策（如 app_container 的 secret 复查）挂在这里，库提供挂载点不提供规则。

### 第二层：可选工具库（`erix-agent/tools` 子路径导出，v0.2）

不进主导出，显式 `import … from "erix-agent/tools"` 才可用。三件：

1. **`createJail({ root, writable = [], maskedPaths = [] })`** —— 路径牢笼助手。
   **已撤销（2026-09，见下方 ADR-009 修订）：** 此参考实现已不再随库发布。
   解析后必须仍在 root 内（越界抛错）、写仅限 writable 子树、maskedPaths 拒读。
   这是两个项目都需要的纯逻辑，与"执行什么"无关，值得共享。
2. **文件工具参考实现**（readFile/rg/tree/writeFile/edit）——建在 jail 上，
   适合脚本/原型/低风险场景直接用；生产场景项目可抄可换。
   **修订（2026-10，issue #184）：「建在 jail 上」已不成立。** 这组工具已回到库里
   （`src/tools/file-tools.js`，以 `createFileTools` 从 `erix-agent/tools` 导出），但改为建在
   **宿主注入的 `allowRead`/`allowWrite` 谓词**上；库内不放 jail 默认、也不引入越界错误类型
   （见 ADR-009 修订记录 2026-10）。CLI 自己就是它的消费者。
   **修订（2026-12-03，issue #1051）：上述 `allowRead`/`allowWrite` 谓词已删除**——它们装不出真正的边界（`exec` 住在 CLI 装配层、
   完全绕过库；cwd 里一个指向外部的 symlink 仍能读出外部文件）。边界改由宿主运行环境的**文件系统视图**负责
   （容器 / chroot / 只读挂载；`exec` 策略只关命令执行，ADR-009）；仍向 `createFileTools` 传这两个选项会抛 `TypeError`。
   **修订（2026-10，issue #191）：`edit` 加入这一组**，成为**第二个写工具** —— `{path, edits}`，
   字节级精确匹配、每条 `oldText` 必须唯一命中、各条均按**原始内容**匹配，且 0 命中 / 多次命中 /
   越界写 / 内容无变化都是**错误结果而非抛错**。因为它是写工具，judge 的默认 `writeToolNames` 随之
   变为 `["writeFile", "edit"]`（单一真值：`src/reflection/judge.js` 的 `DEFAULT_WRITE_TOOL_NAMES`）；
   显式传 `writeToolNames` 的宿主不受影响。
3. **`recall` 工具**（用户点名内置）——建在 TranscriptStore 上：

```
recall({ fromRound?, toRound?, pattern? }) → 被折叠轮次的原文摘录
```

摘要里统一写"早期 N 轮已折叠，可 recall(fromRound: X, toRound: Y) 取回"。
**折叠由此从有损变近无损**——这是本库相对两个前身的核心增量，
也是 recall 必须内置的理由：它和压缩策略是同一枚硬币的两面，分家就断了。

> **（2027-01-02，issue #1333）** 本条的 `recall` 工具已被 issue #36 退役；今天在位的是**另一个机制**，不是本条复活——见 ADR-016 修订注。

### 第三层：永不进库

白名单校验策略、容器 exec、网络类工具、业务工具（文档检索/notes/embedding…）。
这些携带项目安全模型与业务语义，共享即泄漏抽象。

## 理由

- "契约共享、执行私有"同时满足安全红线和去重诉求：
  touwaka 的 toolManager、app_container 的 tools.js 都只需把 schema 换成规范格式，
  执行体一行不动。
- 子路径导出让"用参考实现"成为显式选择而非默认行为，误用成本高。
- recall 依赖 store 接口而非具体实现：memory store 也能 recall（进程内任务），
  file store 天然持久。

## 后果

- 项目侧迁移工作量 = schema 格式转换 +（可选）换用 createJail。
- 参考实现的质量边界要在文档写明："参考级，生产慎用，严肃场景请自建执行层"。
- 未来若出现第三个消费方需要新协议（Gemini），只动第一层适配，二三层不受影响。

## 修正（issue #1060）：工具 part 契约与唯一装配点

本修正只改上面第二层的**形状**，三层决策本身不动。

**工具 part 契约（一个形状、两个字段、位置参数调用）。** 第二层的每个工厂现在都恰好返回：

```ts
type ToolPart = {
  definitions: ToolSchema[];
  executeTool(name, input, context): Promise<unknown>;   // 位置参数
};
```

一个 part 可以继续接受结构化调用，但**位置形态**必须可用——装配只用这一种形态。

**装配只有一处，工厂仍然是多个。** 把若干 part 拼成可执行面只发生在
`assembleToolSurface({ parts })`（`src/tools/surface.js`，从 `erix-agent/tools` 导出、`bin/tools.js`
再导出一份）。重名**先到者赢**（往 `errors` 记一条而不是静默覆盖），`executeTool` 由
`createToolRegistry` 生成，于是输入校验与 `Unknown tool:` 文案全局一致。**跑不了的 part 什么也不贡献**：
`executeTool` 缺失或不是函数的 part，整份定义被跳过（往 `errors` 记一条
`"part 缺少 executeTool，整份跳过"`）；`name` 不是非空字符串的定义单独跳过——一个模型看得见却永远
跑不了的工具，比不装更糟。**工厂仍然是多个**——`createFileTools`、`createBuiltinNotesTools`、
`createBuiltinRecallTools`、`createRecallAskTool`、`createDelegateTool`、`buildSkillTools`、
`createCliTools`——因为构造参数各不相同。从四份收成一份的是**装配**，不是构造。旧的手拼
（`bin/cli.js` 的 `combineTools`、`bin/repl.js` 的 `buildExecuteTool`、`examples/pi-extension` 的
`createInnerTools`）已删除。

**bin 侧的「未知工具」口径与库面不同，且被保留。** 库面 registry 对未注册名字是**返回**
`Unknown tool: ${name}`；CLI 与 REPL 自旧手拼时代起就是**抛** `未知工具：${name}`。装配收敛后这条口径
由 `bin/tools.js` 的 `createCliExecuteTool(surface)` 一处实现（`createCliTools`、`bin/cli.js`、
`bin/repl.js` 共用），装配留痕的告警文案同样只有一份（`formatToolSurfaceError`），由宿主逐条写
stderr——不抛。


---

## 修订注记（2026-12-13，issue #1095）——参考实现冻结 + 场景 store 作为分配层

本注记**不改动**上面记录的决定；它只登记后来到来的两个推论。

1. `erix-agent/tools` 子路径背后的参考工具实现**冻结**：只修 bug、不加新工具。新工具是宿主自己的
   `createScene(...)`，register 进 store。这让本 ADR 的第二层（「参考实现走子路径」）不至于漂成库必须维护的
   第二份契约——子路径保持可选，库的契约面停留在工厂 / 装配层。
2. **场景 store 作为分配层**（`createSceneStore` / `createSceneSurface`，记于 `docs/host-consumer-contract.md`）：
   「这个 agent 拿哪些场景」从 CLI 硬编码的 parts 列表挪进一个宿主持有的 store。它只管分配——不持装载状态、
   不持久化、不认识工具来源。它坐在 `assembleToolSurface`（本 ADR 钉下的唯一装配点）**之上的一层**，原样复用
   它，因此不削弱「装配收成一处」。`runToolLoop` 的 `tools` 默认仍是 `[]`。
