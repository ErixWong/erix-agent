# erix-agent

> English version: [README.md](README.md)

**erix-agent** 是一个零依赖、纯 ESM 的无头编码 agent LLM 运行时。它提供 OpenAI 兼容端点的流式 provider、工具调用循环、上下文压缩、恢复、note-first 取回，以及可选的 reflection/judge 层，用于无人值守工作。

**定位：无头 agent。** 产品形态是一个引擎加编程式任务入口：任务进入，agent 运行工具循环，事件离开进程，运行可以恢复。它不是 UI，也不是为坐在终端前的人设计的。`runToolLoop` 管理一个 agent 任务的完整生命周期：启动、运行、停止、恢复，并通过 `onRound`、`onDelta`、`onToolCall`、`onUsage` 和 `onEvent` 流式传出事件。

erix 与 pi 的关系是互补的：

- **pi 是交互式 agent**：人在环，支持 TUI/subagent/MCP 工作流。
- **erix 是无头 agent**：无人值守，由宿主调度。

边界止于一个 agent 任务生命周期。多角色编排、仲裁、重试调度、reaper 和任务队列属于宿主（`fde-workshop` / `touwaka`）的职责，不属于本库。保持这一边界，可以避免把小型运行时变成无头 agent 平台，并保留零依赖设计。

CLI（`erix`）是验证器和调试器，不是产品：

- `erix chat` 是单任务入口，也可以供 benchmark harness 使用。
- `erix repl` 是交互式 TUI，衡量人机协作，而不是无人值守自主能力。
- 预期的无人值守评估入口是外部 **erix-bench** harness：它在容器中驱动任务，并比较 `--agent erix|pi`。

运行时还提供自描述 skill、MCP 集成、transcript store 和宿主提供的任务状态等扩展面。仓库内置 `notes` skill；todo skill 是 `examples/skills/todo/` 下的示例，不是内置的 `runToolLoop` 能力。

> **安全边界：** 运行时不执行安全策略。安全责任由调用方承担。在本地运行意味着让 agent 访问你的本地信任域；嵌入式或沙盒部署必须由宿主隔离。CLI 工具有意允许任意文件路径和 shell 命令，不添加白名单或确认提示。

项目面向包括 `fde-workshop`（PI Agent 审计/开发路径；它是 `erix-station` 与 `app_container` 合并后的项目，依赖本包并在它的 worker 容器镜像里跑本包）和 `touwaka`（AgentLoop/对话路径）在内的集成。这些宿主集成不属于本包的生命周期边界。被取代的 `erix-station` 与 `app_container` 检出仍在盘上、仍导入本包，所以宿主清单换名不等于说它们已经消失。

## 快速开始

从 npm 安装（Node ≥ 22.5）：

```bash
npm i erix-agent
```

最小工具循环——运行时只管理一个任务生命周期，工具和安全策略归调用方：

```js
import {
  createOpenAIProvider,
  createMemoryTranscriptStore,
  runToolLoop,
} from "erix-agent";

const provider = createOpenAIProvider({
  endpoint: "https://your-relay.example.com/v1", // 任意 OpenAI 兼容端点
  apiKey: process.env.LLM_API_KEY,
  model: "your-model",
});

const result = await runToolLoop({
  provider,
  config: {
    input: {
      system: "You are a coding assistant. Inspect with tools, then answer.",
      initialUserMessage: "List the JavaScript files in ./src and count their total lines.",
    },
    run: {
      maxRounds: 16,
      runId: "demo-001",
    },
  },
  tools: [{
    name: "exec",
    description: "Run a read-only shell command, returns stdout+stderr",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  }],
  executeTool: async ({ name, input }) => {
    // 你的执行逻辑 + 安全策略（库本身不执行任何东西）
    return `${name}(${JSON.stringify(input)}) -> ok`;
  },
  store: createMemoryTranscriptStore(),
});

console.log(result.finalText);            // 最终回答
console.log(result.rounds, result.usage); // 运行统计
```

或者用 CLI 驱动（读取 `~/.erix/config.json`，见[配置与本地状态](#配置与本地状态)）：

```bash
erix chat "统计这个项目的代码行数" --max-rounds 32
```

## 为什么需要统一的 Headless Agent？

多个自研项目与 vibe coding 项目需要接入 LLM，但开发者未必熟悉 Prompt、上下文工程、
Tool Calling、结构化输出、重试与成本控制。每个项目各自接入，会把同一批问题重复一遍：
调用方式不统一、上下文组织不合理、Token 消耗过高、工具调用不稳定、错误处理不完善、
Agent 行为难以预测。统一 Headless Agent 的价值，就是让业务代码依赖**一套稳定的编程接口**，
而不必重复解决底层的工程问题。

| 需求 | 本运行时提供 | 由宿主负责 |
|---|---|---|
| 降低使用 LLM 的门槛 | `runToolLoop` 单一入口；一条 OpenAI 兼容 provider；规范消息模型；上下文压缩；checkpoint/resume；错误分类 | 产品级的 Prompt 与流程设计 |
| 统一管理模型配置与运行策略 | 鸭子类型的 `ModelConfigProvider.resolve(slot)`，内置 `static` / `env` / `json-file` 适配器；按 slot 选模型；`apiKey`/`apiKeyEnv`/`apiKeyFile` 间接引用；预算推导 | 配置来源本身（数据库/配置中心）、项目与租户额度、fallback 策略、Prompt 与 Agent 版本 |
| 统一记录调用、支撑成本分析与事后审计 | 事件流（`onRound` / `onDelta` / `onToolCall` / `onUsage` / `onJudge` / `onEvent`）、token 计量、`TranscriptStore` 落盘、稳定 run id | 日志与成本存储、监控看板、保留策略、审计流程 |
| 统一安全、权限与工具调用边界 | 唯一执行入口（`executeTool`）；数据无法扩张的执行器注册表；schema 求交；通过 `note_list` → `note_read` 的 note-first 取回 | 策略本身：哪个项目能用哪些 Agent、可调哪些工具、哪些操作需人工确认、是否允许联网与写操作、调用次数与时长限制 |
| 降低第三方框架升级的影响 | 零运行时依赖、自有实现；稳定导出面 + 面向消费方的 `erix-agent/contract-tests` | — |
| 沉淀统一的 Agent 能力与工程规范 | 规范消息与工具格式、ADR 决策记录、契约测试、基准 harness | — |

两条边界让这张表站得住：运行时**不执行任何策略**——只提供钩子，由宿主决定
（[ADR-009](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/009-safety-layering_cn.md)）；运行时**只负责单个任务生命周期**——
队列、仲裁与重试调度留在宿主
（[ADR-012](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/012-engine-truth-model-efficiency-host-policy_cn.md)）。

## 为什么构建自有实现？

项目调研结论（2026-08-29；见下方调研索引）是：关键缺口不是再增加一个 provider adapter：

- **Vercel AI SDK**（`ai` v7）拥有成熟的 provider 和工具循环支持，但上下文压缩明确留给应用实现（官方 cookbook 使用 `prepareStep` 编写应用代码）。因此，这个运行时最有价值的部分仍需自行构建。
- **LangChain.js / Mastra / LangGraph** 提供框架级抽象，而两个指定宿主项目都刻意避免引入框架依赖。
- **oneringai 及类似的完整技术栈** 形态不合适：依赖沉重，并包含无关的音频/图像能力。
- **pi SDK** 是交互式 agent。它的人在环形态与 erix 的无头生命周期互补，而不是替代 erix。

替换本实现的触发条件（例如增加第三种非 OpenAI 兼容协议）以及项目止损线属于内部决策，不是运行时能力。

## 模块地图

公共入口是 `src/index.js`；当前完整源码树如下：

```text
src/
  index.js                         公共导出
  assembly.js                      AssemblyPort 校验（宿主边界）
  assembly-validators.js           端口/选项校验共享实现（内部模块）
  run-state.js                     有界的确定性与语义运行状态
  tokens.js                        保守的 token 估算
  tool-fact.js                     工具事实契约面（单一构造器 + 字段归属常量）
  project-instructions.js          项目约定发现：只读 <cwd>/AGENTS.md（不上溯父目录），有字节上限与截断标记（issue #716）
  loop/                            # 编排核心
    orchestrator.js                runToolLoop 主循环
    option-normalization.js        runToolLoop 选项白名单、未知键建议与选项合并
    config-namespace.js            `config` 命名空间 schema：别名 = schema 路径，能力键一律拒绝、
                                   函数值 intake 即拒
    capabilities-namespace.js      `capabilities` schema（hooks + checks + ports）：18 个宿主回调、两个形态多态
                                   旋钮的函数形态、交付物判据与三个端口槽位的规范之家（issue #498 S4c）
    provider-runner.js             provider 调用、重试与快照回滚
    run-snapshot-executor.js       工具前后检查点与聚合闸门
    judge-runner.js                轮内 judge 调用单元：请求组装、超时/中止接线、用量带出（issue #177 刀4）
    recall-runner.js               单发回忆调用单元：只装指定折、每片算 sha256 指纹、用量只进 engine 桶（issue #896 C）
    budget.js                      预算校验与状态克隆辅助函数
    aggregate-budget.js            单轮聚合输出闸门
    tool-result-ttl.js             旧工具结果的 request-view TTL 折叠
    note-prompt-hint.js            归档/超限提示里那条取回指引的证据门（issue #746）
    request-user-view.js           视图定稿处不变量：发给上游/写回的视图不得没有 user 轮（issue #292）
    termination.js                 终态归类
    final-text-shape.js            终稿形态判据：终稿正文是一段被文本化的工具调用（共享特征集，出口给宿主复用）（issue #862）
    deliverables.js                宿主声明的交付物判据（finalGuard 之前的机器闸门）
    exec-writes.js                 从 exec 的 command 里读写形态：计数面与能解析的目标（#711）
    pending-tool-result.js         注入控制文本前结清尾部悬空 tool_use 的共享实现（issue #394）
    resume-manager.js              断点恢复与 run-state 应用
    resume-notice.js               恢复运行注入给模型的「这是复活赛」告示（issue #404）
    error-ledger.js                重复错误记账
    messages.js                    消息/block 辅助函数
    reflection.js                  反思提示与决策解析
    task-brief.js                  任务简报选取
    abort.js                       中止信号辅助函数
    block-helpers.js               block 访问辅助函数
    judge-record.js                judge 记录关联字段（模型标识、run 级 outcome 汇总）
    event-tiers.js                 `LoopEvent` / `onEvent` 每一个类型与那三个流式片段名的保留档位（`fact` / `stream` / `derived`；诊断错误通道那批记录不在表内）与宿主清理判据（issue #743；只读侧——一个发射点都没动）
    state-view.js                  活引用状态视图工厂（按显式字段清单生成；#246 已接线两个消费者：runSnapshotContext 的 run-state 转发面、providerContext 的状态转发面；`messages` 仍手写）
    round-run-state-inject.js      同轮 run-state 注入观测的纯合并器，供 `round_end.runStateInject` 加法键（issue #872；布尔通道是本轮的并集，不是最后一次）
    summary-suppression.js        把策略自己塞进消息流的摘要正文抑制掉（若这次抑制会把消息流清空，整次回滚、保留原输入）：行表是请求里唯一的历史正文（issue #1027）
  providers/
    errors.js                       provider 错误与分类
    http-shared.js                  两个 provider 共用的 HTTP 与注入 helper（header/extraBody 红线）
    openai.js                       OpenAI-compatible provider 与流式处理
    payload.js                      provider payload 与超时选项
    timeout.js                      provider 超时处理
  messages/
    canonical.js                    规范消息/工具转换
    openai-normalization.js         OpenAI-compatible 归一化原语
    tool-arguments.js               工具引数解析：先 L0 再 L1 修复，修不出来给解析器原判词（issue #409）
    rounds.js                       消息校验与轮次分组
  compact/
    budget.js                       上下文预算计算
    pipeline.js                     压缩流水线声明
    enforce-size.js                 字段大小限制
    fold-llm.js                     LLM 辅助的折叠策略
    fold-summary-journal.js         折叠摘要事实账本：指纹、复用备忘、事实回读
    fold-statistical.js             统计折叠与导航记录
    fold-archive.js                 轮记录折叠归档的写侧边界：会话级去重与字节上限（issue #460）
    resume-fold-trim.js             折叠水位线的读侧：按水位线裁续跑正文并回填已入账摘要（issue #462）
    provider-summarizer.js          用本 run provider 的 fold-llm 默认 summarizer
    strategy-resolution.js          context.strategy 内置策略名解析
    fold-fidelity.js                用户输入逐字引用与反向信号检测
    helpers.js                      共享的折叠、保护、stub 与 hook 辅助函数
    rolling-fold.js                 定长滚动改写：`rollingSummarize`（块 → 草稿循环）
    split-round.js                  预算相的最后手段：把最新一轮的最后一次事务之前全部折掉，
                                    仍超则按码点切片保留**尾部**
    history-block.js                历史块身份前缀与渲染输入适配（多重集合那套辅助函数已随 #1027 退役）
    history-render.js               行表渲染器：一折一行、老的归组、确定性、零 LLM（issue #1027）
    render-input.js                 折叠账本行 → 行表渲染器输入的适配器（issue 261129-04，纯函数）
  store/
    file.js                         JSONL transcript、checkpoint 与状态存储
    memory.js                        进程内 transcript、checkpoint 与状态存储
    notes.js                        宿主侧 notes 存储
    notes-memory.js                 进程内 NotesStore 适配器（共用 src/store/notes-port.js）
    notes-port.js                   NotesStore 端口语义共享实现（内部模块）
    append-user-turn.js             多轮续跑契约的预写 user 轮
    message-rows.js                 读侧折叠：把 `kind:"message"` 行按轮拼回轮行（内部模块）
    recovery-rows.js                快照独有格的 append-only 账本恢复行：行形状、事件键与读侧（内部模块）
    transcript-dedup.js             写侧共用的追加判据：去重 payload 判据 + 轮号守卫（内部模块）
    cancel-user-turn.js             撤回一条宿主预写的 user 轮：往同一本账本追加一行取消标记（issue #1006/#1013）
    fold-record.js                  今天的 `foldedFacts` 形状 ⇄ ADR-022 九列折叠记录的纯函数适配（issue 261128-09）
    folds.js                        `folds` 事实通道两侧 store 必须逐字一致的纯函数：`seq` 分配、排序、合并读身份键
  config/
    api-key.js                      API key 物化
    env.js                          基于环境变量的模型配置
    json-file.js                    基于 JSON 文件的模型配置
    slot-provider.js                模型槽位 → provider 构造件：loadModelSlot / createProviderForSlot（issue #406）
    static.js                       静态模型配置
  normalization/
    parse-model-json.js             模型输出归一化：normalizeModelJson——L1 保字节修复、闸门判原始字节、可选 L2 LLM 兜底（issue #406）
  reflection/
    governor.js                     确定性的轮次治理
    judge.js                        objective timeline 与 judge prompt/response 解析
    l0.js                           objective facts 与摘要解析
    wrapup.js                       wrap-up 协议解析与规范化
  skills/
    loader.js                         技能包发现 / 校验 / 装配（issue #197）
  text/
    json-candidates.js              顶层平衡 JSON 对象扫描（wrapup 与 reflection 共用）
    parse-model-json.js             统一的「模型文本抠 JSON」入口：三态失败、无 repair（issue #307）
    repair-json.js                  L1 确定性修复规则：只动结构字符，绝不动值的字节（issue #409）
    label.js                        note/findings label 归一化
  tools/
    file-tools.js                    文件工具规范实现：readFile/tree/edit/writeFile/glob/sqlite_query
    index.js                        可选 tools 子路径导出
    notes.js                        宿主侧 notes 工具
    recall.js                       确定性账本召回工具（`recall_read`）：按轮号在账本里定位并逐字返回该轮消息（issue #896）
    providers.js                    tool-provider adapter
    registry.js                     工具 schema 与 executor registry
    recall-ask.js                   模型可发起的回忆工具 `recall_ask`：缺省是子代理子循环，只有 `context.recallProtocol === "pointers"` 才走单发指针形态（issue #896）
    scene.js                        通用场景工厂：`{ id, summary, tools[{…, execute}] }` → `{ id, summary, definitions, executeTool }`，全库唯一的按名分发处（issue #1093）
    scene-catalog.js                纯函数渲染器：把装配器的 `scenes` 渲染成注入 system prompt 的目录段，只列还有未装载 deferred 工具的场景（issue #1093）
    scene-store.js                  分配层：对场景做 `register` / `list` / `get` / `resolve`；不持装载状态、不持久化、不知道场景从哪来（issue #1095）
    scene-surface.js                `store + selected + loadState` → 每轮重算的工具面（`tools()` / `deferredByScene()` / `scenes()` / `catalog()` / `executeTool`）；每次调用都重新 resolve store（issue #1095）
    scene-tools.js                  `scene_tools` 工具：按 id 展开整个场景（不是搜出来的子集），40 个工具上界，装载完整而显示可截断（issue #1099）
    surface.js                      工具 part 的唯一装配点：把 `{ definitions, executeTool }` 拼成一个可执行面；同时产出 `scenes` 场景清单（每场景 `declared`/`deferred`）（issue #1060、#1093）
    delegation/                    派生（子 run）纯簿记（issue #617 P1a），外加有界的 transcript 尾读
                                   （issue #626 C1）：不 fork/spawn，opaque 字段原样过，进程存活由宿主注入谓词
      roster.js                     名册：22 项记录（#630 S1 加 resultText / resultTruncated /
                                   errorMessage）、原子落盘、updatedAt 单调、陈旧重算
      capacity.js                   并发配额租约：固定槽位池 + 一次独占创建（跨进程原子）、
                                    崩溃槽回收、幂等归还
      notify.js                     完成通知去重：按 (runId, endedAt) 二元组，固定前缀
      tool.js                      派生工具工厂（P1b）：runChild 由宿主注入，终止→终态映射归库，
                                   父身份取自执行上下文（不是模型入参）
      tail.js                       `action="tail"`（C1）：子 run **现在**在干什么——有界的 transcript
                                   尾读（缺省 8 行 / 上限 20 行 / 每行 300 字符），带工具名与参数摘要；
                                   不做事件转发
```

`src/index.js` 导出 provider、规范消息转换、token 与压缩辅助函数、transcript store、run-state 辅助函数、多轮预写辅助函数（`appendUserTurn`）、配置 provider、`runToolLoop` 以及 reflection 辅助函数，另有模型输出归一化底座（`normalizeModelJson`，issue #406——带确定性修复与可选 LLM 兜底的**异步**入口，**不**取代同步 L0 的 `parseModelJson`）与槽位 → provider 构造件（`loadModelSlot` / `createProviderForSlot`）。可选的 `erix-agent/tools` 子路径导出工具 registry 和 provider 辅助函数、文件与 notes 的规范工厂，
以及技能包 loader（`discoverSkills` / `loadSkill` / `buildSkillTools`，issue #197——内置技能
目录由调用方以 `bundledDir` 传入，库内不按自身文件层级猜路径）；模型侧取回采用 note-first（`note_list` → `note_read`）。

宿主展示投影**不是**引擎导出（issue #928，BREAKING）：引擎唯一义务是 `store.load()` 后账本自描述，
宿主怎么渲染它是宿主的品味。实现现在住在 `bin/display/projection.js`（活示例，不再是 `src/` 模块），
并被 `erix transcript <runId>` 子命令消费；想继续用它的宿主把那个文件抄进自己项目（对 `src/` 除 `FOLD_SUMMARY_MARKER` 外无耦合）。

引擎**不实现约束解码**：`response_format` 只被原样转发给 provider，端点是否真把它当语法 /
JSON-schema 约束执行，是端点自己的能力——200 既不能证有也不能证无，而本包没有任何东西
（没有事件、没有轮记录字段、没有用量计数器）会报告它。需要依赖这条约束的宿主必须自己按
「模型 × 端点」自查：用负例探针（schema 加一段诱导写散文的提示词）发一次，再用
`parseModelJson` / `normalizeModelJson` 判回文本；带推理/思考的形状要单独再测一遍。
完整姿势见 [docs/host-consumer-contract_cn.md](docs/host-consumer-contract_cn.md) 的
「`response_format` 是透传：引擎不做约束解码（issue #308）」一节。

## 宿主端口与错误账本

组合边界上一次性校验四个适配器端口，其余宿主边界作为显式 `runToolLoop` 选项传入：

```js
const assemblyPort = createAssemblyPort({
  modelConfig, // ModelConfigProvider: { resolve(slot) }
  provider,    // { chat?, chatStream? }
  tools: { definitions, executeTool, getToolMetadata? },
  store?,      // 可选 TranscriptStore（必需：appendRound、load；可选：run-state）
  session: { id, initialMessages? }, // 纯数据：resume 是顶层选项 / config.run.resume
  policy?,     // 显式 runToolLoop 选项；陌生键会被拒绝
  emit?,       // (eventType, payload) => void
});

await runToolLoop({ assemblyPort });
```

`NotesStore` 是 CLI 侧引擎技能（面向 run 的事实/一次性值/artifact 引用速记本），其写契约见
[docs/host-consumer-contract_cn.md](docs/host-consumer-contract_cn.md)；引擎不检查 notes
内容，只提供注入的 `reportPersistenceFailure` 桥，让宿主端口产生与 transcript 路径一致的
事件与账单形状。

持久化失败不再静默：每个 `runToolLoop` 结果都带 `unpersisted: Entry[]`（去重、错误消息
截断到 500 字符）与 `completionErrors: []`；同一份账单会镜像进确定性 run state，抛出型
持久化失败则挂在 `error.unpersisted`。diagnostics sink 自身抛错会记成 `delivery_failure`
条目，而不是凭空消失。

## 可复用的归一化原语

自带 OpenAI 兼容传输层的宿主可以从包根导入这些协议归一化辅助函数。它们是纯函数，不做网络或模型调用：

| 导出 | 签名 | 语义 |
|---|---|---|
| `normalizeOpenAIUsage` | `(usage) -> canonical usage \| undefined` | `null`/`undefined` 返回 `undefined`；其他输入返回由 `prompt_tokens`/`completion_tokens` 构造的 `{ input_tokens?, output_tokens? }`（所以 `{}`、数组或字符串会得到 `{}`）。**不**接受规范别名。 |
| `normalizeOpenAIStopReason` | `(reason, fallback = "unknown") -> string` | 把 OpenAI 的 finish reason 映射到规范的 `end_turn`、`tool_use` 或 `max_tokens`；未知值原样透传。 |
| `parseOpenAIToolArguments` | `(rawArguments) -> any` | 解析 JSON，缺参数默认 `{}`，非法输入保留在 `_truncatedArguments`/`_raw` 里而不是抛错。 |
| `createOpenAIStreamAccumulator` | `() -> accumulator` | 累积带下标的 OpenAI tool-call 增量；`getToolUseBlocks()` 返回规范 tool-use 块，畸形 JSON 走 `parseOpenAIToolArguments`。 |

OpenAI provider 与 `openAIResponseToCanonical` 用的是同一批辅助函数，宿主适配器不需要再维护第二份归一化实现。stream accumulator 也接受回调形态 `{ index, id, name, argumentsDelta }`；它的 `addFunctionCallDelta` 方法处理旧式 `function_call` 流。

## 工程约束

- 零运行时 npm 依赖、纯 ESM、Node ≥ 22.5，发布的 JavaScript 没有构建步骤。本仓库唯一的 npm
  依赖是**仅 dev** 的工具链（`typescript` + `@types/node`，issue #213）：它们只为生成随包发布
  的 `.d.ts` 声明而存在，`src/` 与 `bin/` 从不 import 它们（那里只允许 `node:` 内置与相对路径）。
- 测试使用 `node --test`；类型信息通过 JSDoc typedef 表达。
- 本仓**没有文档门禁**：`check:*` 脚本、它们背后的脚本与 CI 工作流都已删除，唯一自动判据是
  `npm test`。文中引用的 `files`/`exports` 清单、模块地图、路径与命令、以及下面的关键默认值，都是
  **手工**与 `package.json` 和源码对账的，写歪了不会有任何东西报红。
- 包以 `erix-agent` 发布到 npm，代码托管于 GitHub 的 `ErixWong/erix-agent`。
- 永远不要提交 token、API key 或其他凭据。

发布包由 `package.json` 的 `files` 白名单控制（`package.json` 是权威清单，下面的块逐字引用它）：

```json
[
  "src",
  "bin",
  "skills",
  "README.md",
  "README_cn.md",
  "CHANGELOG.md",
  "LICENSE",
  "docs/host-consumer-contract.md",
  "docs/host-consumer-contract_cn.md",
  "docs/host-upgrade-guide-0.6.0.md",
  "docs/host-upgrade-guide-0.12.0.md",
  "docs/host-upgrade-guide-0.14.0.md",
  "docs/host-upgrade-guide-0.15.0.md",
  "docs/host-upgrade-guide-0.16.0.md",
  "docs/host-upgrade-guide-0.17.0.md",
  "docs/host-upgrade-guide-0.18.0.md",
  "docs/host-upgrade-guide-0.18.0_cn.md",
  "docs/host-upgrade-guide-0.19.0.md",
  "docs/host-upgrade-guide-0.19.0_cn.md",
  "docs/host-upgrade-guide-0.20.0.md",
  "docs/host-upgrade-guide-0.20.0_cn.md",
  "docs/host-upgrade-guide-0.21.0.md",
  "docs/host-upgrade-guide-0.21.0_cn.md",
  "docs/host-upgrade-guide-0.22.0.md",
  "docs/host-upgrade-guide-0.22.0_cn.md",
  "docs/host-upgrade-guide-0.23.0.md",
  "docs/host-upgrade-guide-0.23.0_cn.md",
  "docs/host-upgrade-guide-0.24.0.md",
  "docs/host-upgrade-guide-0.24.0_cn.md",
  "docs/host-upgrade-guide-0.25.0.md",
  "docs/host-upgrade-guide-0.25.0_cn.md",
  "docs/host-upgrade-guide-0.26.0.md",
  "docs/host-upgrade-guide-0.26.0_cn.md",
  "docs/host-upgrade-guide-0.27.0.md",
  "docs/host-upgrade-guide-0.27.0_cn.md",
  "docs/host-upgrade-guide-0.28.0.md",
  "docs/host-upgrade-guide-0.28.0_cn.md",
  "docs/host-upgrade-guide-0.29.0.md",
  "docs/host-upgrade-guide-0.29.0_cn.md",
  "docs/host-upgrade-guide-0.30.0.md",
  "docs/host-upgrade-guide-0.30.0_cn.md",
  "docs/host-upgrade-guide-0.31.0.md",
  "docs/host-upgrade-guide-0.31.0_cn.md",
  "docs/host-upgrade-guide-0.32.0.md",
  "docs/host-upgrade-guide-0.32.0_cn.md",
  "docs/host-upgrade-guide-0.33.0.md",
  "docs/host-upgrade-guide-0.33.0_cn.md",
  "docs/host-upgrade-guide-0.34.0.md",
  "docs/host-upgrade-guide-0.34.0_cn.md",
  "docs/host-upgrade-guide-0.35.0.md",
  "docs/host-upgrade-guide-0.35.0_cn.md",
  "docs/host-upgrade-guide-0.36.0.md",
  "docs/host-upgrade-guide-0.36.0_cn.md",
  "docs/host-upgrade-guide-0.37.0.md",
  "docs/host-upgrade-guide-0.37.0_cn.md",
  "docs/host-upgrade-guide-0.38.0.md",
  "docs/host-upgrade-guide-0.38.0_cn.md",
  "docs/host-upgrade-guide-0.38.1.md",
  "docs/host-upgrade-guide-0.38.1_cn.md",
  "docs/host-upgrade-guide-0.38.2.md",
  "docs/host-upgrade-guide-0.38.2_cn.md",
  "test/contract/assembly-port.js",
  "test/contract/engine-api.js",
  "test/contract/execute-tool.js",
  "test/contract/file-tools.js",
  "test/contract/index.js",
  "test/contract/model-config-provider.js",
  "test/contract/notes-store.js",
  "test/contract/skills-loader.js",
  "test/contract/termination-payload.js",
  "test/contract/tool-result-envelope.js",
  "test/contract/recall-tools.js",
  "test/contract/transcript-store.js",
  "test/helpers/tmp.js"
]
```

公共 `exports` 为：

```json
{
  ".": {
    "types": "./src/index.d.ts",
    "default": "./src/index.js"
  },
  "./tools": {
    "types": "./src/tools/index.d.ts",
    "default": "./src/tools/index.js"
  },
  "./contract-tests": "./test/contract/index.js"
}
```

类型声明随包发布（issue #213）：顶层 `types` 字段指向 `./src/index.d.ts`，`.` 与 `./tools` 两个条目各带一个 `types` 条件。`./contract-tests` **刻意不带** `types` 键：它的目标落在 `test/` 下，不在声明依赖图里，`prepack` 永远不为它产出声明，挂 `types` 就是清单里一句永远不成立的话。宿主 import 该子路径拿到的是标准的「无声明模块」信号（实测 `TS7016 Could not find a declaration file for module 'erix-agent/contract-tests'`），这是诚实的口径——而把 `types` 指向一个不存在的文件不是（实测：`tsc` 随后静默解析到 JavaScript，一个错都不报）。

声明是生成物、不入库：`npm run types:build` 把它们写到 `src/**/*.d.ts`（`files` 白名单里本来就有 `src`，因此不用改白名单），`prepack` 钩子在 `npm pack` / `npm publish` 之前跑同一个生成器——消费者从 registry 安装时不跑，这正是「tarball 里有声明而仓库里没有」的原因。生成器仍断言 `runToolLoop` / `createFileTools` 出现在生成面里，并且**在自己的断言失败时**删掉本次的半套生成物；成功时生成的 `.d.ts` 留在盘上，所以跑过 `npm run types:build` 的工作树要自己 `find src -name '*.d.ts' -delete`。

发布产物今天是**手工**验收的：一条命令跑完的那个检查器（issue #257 T5）随其余门禁一起删掉了。操作者改按 `AGENTS.md` §4 走——`npm run release:day -- --stage publish` 打印操作单并 exit 3，`npm publish` 由人自己跑，`--stage writeback` 回写发布态，`--stage finalize` 在发布态没落盘或工作树不干净时拒绝打 tag。tarball 的形状（声明在、当前版本的中英两份升级指南都在、随包的 `test/contract/` 文件一个不少、`files` 白名单之外没有杂物）用 `npm publish --dry-run` 看。

真模型端点那几条套件由同一个环境变量开闸（工单 261021-13；闸门是 `ERIX_E2E_MODEL=1`，旧名 `ERIX_E2E_REAL` 已退役：设了不开闸，它会带着两个名字判红）：`examples/tool-fact-e2e.test.mjs`、`examples/resume-real-e2e.test.mjs`、`examples/cross-version-real-e2e.test.mjs` 与 `examples/pi-extension/erix-run-e2e.test.mjs` 只有在该变量存在时才真跑，且每条自己点名失败的步骤。不带 `ERIX_E2E_MODEL=1` 时它们一步都不跑、exit 0 并打分类原因，因此永远不会变成默认门禁的硬依赖——但闸门开着而配置不可用是**错误**，不是跳过。

## `runToolLoop` API

核心入口是：

```js
await runToolLoop({ provider, executeTool, ...options });
```

它管理一个任务生命周期，并返回 `finalText`、当前 `messages` 和 `transcript`、`rounds`、`truncated`、`termination`、`verification`、可选的 `runState`、汇总 `usage` 以及 `compactionStats`。

### 完成、重试与终止

- `completion` 默认为 `{ signals: [], maxNoToolRounds: 3 }`。启用后，完成信号和连续无工具轮次可以停止任务。`completion: false` 会禁用这一完成层。
- `retry` 默认为 `false`。传入对象后，会针对被归类为可重试的 provider 错误启用重试；`retry: {}` 表示初始尝试之外默认重试两次。`backoffBaseMs` 默认为 `1500`，`backoffMaxMs` 默认为 `10000`。
- 存在但没有文本、工具调用或 reasoning block 的 assistant 消息会被标记为可重试。CLI 读取 `ERIX_RETRY_ATTEMPTS`（默认 `2`）使用该重试策略。
- 库中的 `maxRounds` 默认为 `8`。CLI 提供自己的命令级默认值。
- `maxTokenContinuations` 默认为 `3`。以 `max_tokens` 结束的响应最多可以继续指定次数；耗尽后产生 `termination.reason === "continuation_exhausted"`。
- `stallDetection` 默认为 `{ window: 4, mode: "consecutive" }`：整个四签名窗口都必须是同一签名，因此合法地重读同一个文件不再被判为 stall。传入 `{ mode: "appear" }` 会检测窗口内任意位置重复的工具签名；传入 `stallDetection: false` 可禁用检测（同时使 `termination.reason === "stall"` 不可达）。`ERIX_STALL_MODE` 会覆盖 mode，除非该选项显式为 `false`；传入对象但未写 `mode` 时仍回落为 `appear`（只有引擎默认值才是 `consecutive`）。
- `config.run.controlTextLanguage`（issue #1127）缺省 `"auto"`，决定引擎注入**主模型**上下文的控制文案用哪种语言——引擎自写的 6 类文案：强制收尾指令、低预算提示、审计拦截正文、两条评审意见 nudge、交付物补齐指令，以及评审判定附带的两个提示文案（done 建议与方向提示）。`"auto"` 逐 run 按 task brief 判：拉丁字母数严格多于 CJK 字数 ⇒ `"en"`，否则 `"zh"`（空简报 ⇒ `"zh"`）；`"zh"` / `"en"` 不看简报直接定。取这外的值抛 `TypeError: controlTextLanguage must be "auto", "zh" or "en"`。缺省 + 中文简报下，注入文本与本旋钮存在之前**逐字相同**，既有记录与断言照常对得上。有意不在本单范围内的：聚合预算桩、截断标记、`OMIT_UNRECORDED_CLAUSE`、恢复通知、note 提示与参数修复提示——它们照旧是中文。与 `run` 组其余叶子同形状，本叶子是 nested-only（#530 已退役所有扁平拼写），顶层写 `controlTextLanguage` 会被拒并点名 `config.run.controlTextLanguage`。
- `resume` 默认为 `false`，且只在持久化开着时才会恢复：没有 `store`、或 `persistence: "none"` 时，`restoreResume` 直接返回、什么都不恢复。配合 `store` 和 `runId` 时，`resume: true` 会从 transcript 账本、运行状态（`saveRunState`/`loadRunState`/`markRunState`）、读回的 recovery rows（`listRecoveryRows`），以及所有仍需执行的待处理工具调用重建 run。`clearRecoveryRows` **不属于**续跑时的恢复动作：recovery rows 只在**全新 run**（`resume !== true`，且持久化开着）开始时被清盘，续跑期间绝不清洗。run-state 与 recovery-row 的 store 方法都是可选 capability：缺失时引擎对每个缺失方法名只发一条 `persistence_capability_degraded` 事件（`{type, runId, method, detail}`，run 正常跑完，仅不支持中途 crash resume）；recovery-row 的**读**方法 `listRecoveryRows` 是唯一例外——它缺失时静默无事件，需要这个答案的宿主只能自查 store 是否实现了该方法。宿主的 `executeTool` 仍必须按 tool id 保证幂等；循环无法保证外部副作用 exactly-once。

正常终止词汇为：

```text
end_turn
no_tool
stall
max_rounds_cap
judge_done
continuation_exhausted
final_guard_unverified
aborted
failed
```

当循环无法返回正常结果时，`aborted` 和 `failed` 也会附加到抛出的错误上。

### 终稿 guard 与收尾

- `finalGuard` 是可选的。在正常停止（`end_turn`、`no_tool`、`judge_done`、completion 或不可继续的 cap）之前，它会接收 `{ finalText, findings, messages, round, rounds, signal, termination }`，其中 `findings` 是结束信封声明的 `label -> 精确值` 映射（可核验断言的权威载体，guard 不解析散文）。它可以返回 `{ action: "accept" }`、`{ action: "skip", reason }` 或 `{ action: "revise", message }`。
- `finalGuardMaxRetries` 默认为 `2`；`finalGuardTimeoutMs` 默认为 `30000`。revise 决策会将返回的 `message` 注入为 user message，并在仍有重试次数时继续。对不可继续的停止进行 revise，或重试耗尽后仍 revise，会返回 `termination.reason === "final_guard_unverified"`，并令 `verification.status === "unverified"`。guard 错误或显式 skip 会保留原始终止原因。guard 错误和超时会报告 `verification.status === "error"`，为保证可用性而 fail open，但文本并未得到核验。

没有 guard 时，verification 为 `skipped`，原因是 `no_final_guard`。

- `wrapup` 默认为 `true`。启用后，循环可以在 `end_turn` 解释顶层 JSON 协议 `{"done":true,"summary":"...","output":"..."}`。传入 `wrapup: false` 或设置 `ERIX_NO_WRAPUP_INSTRUCTION=1`，会同时禁用指令、JSON 解析、`finalText` 替换和 LLM 规范化。

只有 `verification.status === "verified"` 表示终稿通过了 guard。`skipped` 表示没有执行核验，或没有可比较的 capture；它不是正确性的正面结论。

**失败终局**也有自己的退出码：自 issue #661 起，`termination.reason === "failed"` 的 run（折叠摘要器失败就是其中一种）退出 **`5`**，于是脚本化调用方不必解析 stdout 就能把「跑完但没核验」（`4`）与「真的失败了」分开。

### Reflection 与 judge 治理

省略 `reflection` 时，当 `maxRounds >= 16`（`DEFAULT_REFLECTION_MIN_ROUNDS`），库会自动启用基础 judge，除非设置了 `ERIX_NO_REFLECTION=1`。传入 `reflection: false` 可禁用。CLI 的 `chat` 复用同一个常量（不再有单独门槛），因此两边默认值不会漂移；`repl` 显式传入 `reflection: false`。`ERIX_NO_ROUND_JUDGE=1` 会禁用 round judging，但不会禁用透明拦截。

对象形式接受：

```text
enabled
roundJudge
judgeIntercept
judgeIntervalRound
judgeInterceptTimeoutMs
judgeDoneAdvisory
judgeOutputLanguage
judgePrompt
judgeFailureLimit
extensionStep
maxExtensions
maxRoundsCap
wrapupNormalize
judge: { provider } // `evaluator` 已退役（issue #498 S4c）——用 capabilities.ports.judgeProvider
onReflection
```

循环使用的默认值如下：

- reflection 启用时，`roundJudge` 和 `judgeIntercept` 都启用。
- `judgeFailureLimit` 默认为 `3`；round judge 连续失败后，剩余运行期间会禁用 round judging。
- `judgeIntervalRound` 为 `10`；完成这么多次真实工具执行后，下一次工具调用会在执行前独立审计。
- `judgeInterceptTimeoutMs` 为 `30000`；拦截超时或 judge 失败时，会降级为执行原始工具。
- `judgeDoneAdvisory` 默认为 `false`。开启后，透明拦截审计若判定 `done: true` 且
  `confidence >= 0.7`（同一个共享常量 `JUDGE_DONE_CONFIDENCE_THRESHOLD`，见 `src/loop/reflection.js`），
  会把这条评审意见同时回灌给**主模型**：一条合成的 `user` 文本消息，带
  `meta.source: "judge-control"`——主模型看得见，judge 自己读不回（`src/reflection/judge.js` 的
  `renderConversation` 按该 marker 排除）。它是**意见而非裁决**：绝不拦写工具、绝不提前终止
  （主体完成但还有扫尾工作是合法状态）、不进 `tool_result`；投递面是**单槽**——同一轮第二次「达成」
  覆盖前一条，而不是排队。`reason` 截断到 200 字符、整条 advisory 截断到 400 字符。同一个子键还同时
  门控 `uncertain` 的**中性**方向提示文案（`src/loop/reflection.js` 的 `directionHintText`）：关闭时
  `uncertain` 仍然一条方向提示都不产、请求序列与没开本选项时**逐字相同**；开启时才改用中性文案
  （不再把「方向未定」说成「当前路线可能偏，可考虑换思路」）。非布尔值会在启动期抛
  `TypeError: reflection.judgeDoneAdvisory must be a boolean`。尚未 flush 的 advisory 若在 flush 前
  发生 resume 可能丢失（advisory 实现见 `src/reflection/`；已知毛刺）。
- `judgeOutputLanguage` 默认为 `task`：judge 的自由文本字段（`reason` / `evidence` / `directionReason` / `extendReason` / `plan`）使用与「任务目标」相同的语言书写；其他非空字符串按字面作为语言要求。
- `judgePrompt`（issue #1124）是可选对象，含 5 个可选键——`system`、`intro`、`instruction`、`direction`、`appendix`——每个都是非空字符串、**逐字**用作 judge 提示词的一句语义提示词（`appendix` 之后引擎固定补一个换行作段分隔）。不传时 judge 提示词与今天**逐字相同**。只有这 5 句可覆盖；引擎自己拥有的段落（任务目标、轮数、预算、交付物机器事实与硬规则、语言规则、`nearLimit` 扩轮段、JSON schema）不可覆盖。未知键或非法值在启动期抛 `TypeError`（`reflection.judgePrompt must be a plain object`、`reflection.judgePrompt.<key> is not accepted …`、`reflection.judgePrompt.<key> must be a non-empty string`）。
- 当进入 `nearLimit`（`budgetRounds >= floor(effectiveMaxRounds * 0.8)`）时，
  end-turn judge 和下一次工具拦截审计都会收到当前预算与扩轮次数。Judge 还必须返回
  `extend`、`extendReason` 和 `plan`；允许 `extend: true` 会增加有效预算，
  `extend: false` 会提示模型尽快收敛。
- `extensionStep` 默认为 `max(8, maxRounds * 0.5)`，`maxExtensions` 默认为 `2`，`maxRoundsCap` 至少为初始 `maxRounds`，否则为 `256`。
- round judge 只有在 `done: true` 且 `confidence >= 0.7` 时才能停止。`done: false` 决策会注入 continuation/nudge；
  nearLimit 时 `extend: true` 可以扩轮，`direction: "off_track"` 会把 continuation
  变为换思路指令。
- wrap-up LLM 规范化默认关闭；启用 `wrapupNormalize: true` 或 `ERIX_WRAPUP_NORMALIZE=1`。

Judge 拦截使用 6,000 token 的会话预算；round judge 最多输出 1,024 token，
并设置 `reasoning_effort: "none"`，原始 judge 输出写入 `judge.log`。
最后一个预算轮保留工具面（issue #1029）；收尾由专门的一发强制收尾请求负责——它是 `tools: []` 加上「禁止调用任何工具」的指令，且不计入轮预算（`rounds` 不变）。

`onJudge` 接收轮次和拦截决策，包括 `judge_done`、`nudge`、`continue`、`executed`、`blocked` 和 `degraded` 操作。每条记录额外带 `runId`，以及被评决策发生时 run **实际使用**的 `model`（judge 走另一个 evaluator 模型时再带 `judgeModel`）；从 run 选项 / provider 配置里探不到的值一律**缺省**，不写占位值。到终局时，循环在 `onEvent` 上追加一条 additive 的 `run_outcome` 事件（`{type, runId, model, rounds, judgeRecordCount, termination, verification}`），而不是回头改写已流出的决策记录；`chat` 会把这条汇总追写到同一份 `judge.log`——因此 per-model 的 judge 指标（blocked 率 / 误拦率 / extend ROI）只是一次 `runId` join，不再是人工考古。字段形状与 additive-only 的稳定性承诺写在 `docs/host-consumer-contract_cn.md`。循环不会把 judge 当作宿主级完成证书；宿主仍需决定是否消费结果。

### 工具、上下文、存储与压缩

- `executeTool` 只接收结构化对象 `({ id, name, input, context, signal })`。三种规范返回形态是 `string`、`{ content, metadata?, success? }` 和 `Error`；旧的 `{ data, success, ... }` 及其他 duck-typed 形状仍会宽容归一化，但已弃用，不应依赖。
- `context` 可选，默认为 `undefined`；提供时接受 `strategy`、`budgetTokens`、`keepRounds`、`keepRatio`、`toolContext` 和 `task`。`strategy` **只接受策略对象**（#261127-12 删了名字形态：字符串——含曾经的内置名 `"fold-llm"`——会在 run 启动期抛 `TypeError`；机械策略仍在引擎内部、预算兜底还在用它，但从来不是用户可按名选的对象）。**不写 `strategy` = 引擎内置 `fold-llm`**（引擎注入默认 summarizer），用**本 run 的主力 provider**做摘要（每次压缩多一次无工具补全，usage 已计入 `result.usage` 并通过 `onUsage` 暴露）；折叠不会因不写策略而关闭，要关掉折叠得**不给预算**（没有 `budgetTokens` ⇒ 引擎不触发折叠）。没有 `budgetTokens` 时，循环会从 `modelConfig`、`modelMetadata`、`model`、`provider` 或 `context` 中的 `contextWindowTokens` 和 `maxOutputTokens` 推导。策略启用时的折叠深度见下一条（`keepRatio`，issue 261201-06）。轮数不超过有效下限时一轮都不折，交给 enforce-size 安全层。没有 `budgetTokens` 时退回旧行为（折到只剩 `keepRounds` 轮）。任务 brief 的优先级依次为：显式 `task`、`context.task`，然后是入口 transcript 中最后一条 user message。
- 压缩从**最老**一轮开始折，折到**保留的原始轮**降到 `keepRatio`（默认 **0.5**，宿主可用 `context.keepRatio` 调整）× `budgetTokens` 及以下为止（issue 261201-06；原来的 65% 停手线 `FOLD_TARGET_RATIO` 与 `MIN_KEEP_ROUNDS`（5）硬下限都已退役——只有一条公式 `keepBudget = keepRatio × budgetTokens`，LLM 策略与机械策略共用）。兜底条件：总量（保留轮 + 折叠摘要开销）仍超 `budgetTokens` 时不许停，所以折叠不会悄悄低于预算。非法 `keepRatio`（≤ 0、> 1、`NaN`、非有限、非数字）**启动即拒**（`invalid_keep_ratio`），不夹紧。`keepRounds` 是**保留下限**（最近 `keepRounds` 轮永不折）且**优先于 `keepRatio`**，不是折叠目标；它现在是 **opt-in**——引擎不再注入默认值 6，没配置的宿主走比例路径。没有 `budgetTokens` 时退回按 `keepRounds` 轮保留（旧行为逐字不变）。
- `context.summarizerPrompt`（issue #1126）覆盖**折叠摘要器**的提示词句：对象，含 2 个可选键——`system` 覆盖摘要请求的 `system`（缺省 `"你是对话历史压缩器。只输出摘要正文，不要调用工具，不要寒暄。"`），`promptGuide` 覆盖摘要请求 user 正文开头的那段 guide（缺省 `src/compact/fold-llm.js` 的 `createSummarizerPromptGuide(recoveryHint)`）。两个键都必须是**非空字符串**且**逐字使用**；**两个键都不给时**摘要请求与今天**逐字相同**。非法值在两条路线上抛同一句 `TypeError`：非纯对象（如 `"x"`、`[]`）抛 `config.folding.context.summarizerPrompt must be a plain object`，未知键抛 `config.folding.context.summarizerPrompt.<key> is not accepted (accepted: system, promptGuide)`，非字符串或空白串抛 `config.folding.context.summarizerPrompt.<key> must be a non-empty string`。
- 压缩支持 `summaryRole`、`recoveryHint`、`stripHistoricalImages`、`onBeforeFold`、`onAfterFold` 和 `stubFor`。**`protectedMessage`（连同 `compactionStats[].protectedDowngraded`）已由 issue #898 退役**：不再有任何消息豁免折叠。
- `stubFor(message)` hook 可以为折叠后的工具结果保留有界、非秘密 stub（**全部** tool_result，不再有可重放性标记子集——ADR-016）。CLI 的 stub 限制为 200 个字符，最多包含三个安全的 `label=value` fact。折叠导航记录是形如 `{ roundFrom, roundTo, artifacts: [{ id, locator, digest, status }] }` 的仅地址记录，最多 10 个 artifact、400 个字符。它们不是语义搜索，也不是 provenance 证明。
- tool-result TTL 折叠独立于上下文压缩，只改变 provider request view；checkpoint 保留完整工具结果文本。`toolResultTtl` 默认为 `2` 轮（`0` 表示禁用），`toolResultFoldMinTokens` 默认为估算的 `4000` token。`age === ttl - 1` 的 warning round 会要求模型使用 `note_take`；折叠占位符包含 navigation digest，并在适用的 JSON 中包含 JSON skeleton。`note_*`、todo、错误和显式保护的结果不会折叠。
- `writeToolNames` 默认为 `["writeFile", "edit"]`（`edit` 于 0.18.0 进入默认集，issue #191——judge 看不见的 `edit` 就是一次被静默漏掉的写入）；这个集合是**引擎默认值、不是宿主旋钮**（issue #229 退役了该配置叶子）：宿主无法往里加，judge 也不会从工具名推断写工具。`writeToolPathKeys` 默认为 `["path", "file_path"]`。judge 的 `filesWritten` 足迹不会根据工具名称推断任意写工具。
- `TranscriptStore` 实现提供幂等的 `appendRound` 与 `load`（两个必需方法），以及可选的 run-state（`saveRunState`/`loadRunState`/`markRunState`）与 ledger recovery-row（`appendRecoveryRow`/`listRecoveryRows`/`clearRecoveryRows`）capability，外加其余可选探针（`loadRunStateStatus`、`loadByDedupKey`/`loadMaxRound`、`loadRawRows`）——分级详见 `docs/host-consumer-contract.md`。传入 `persistence: "none"` 可显式禁用所有写入。模型侧取回采用 note-first：先用 `note_list`，再用 `note_read`；transcript recall API 已在 0.8.0 退役。
- `runState` 是确定性的、有界的，并在压缩点以替换方式注入。store 可以实现 `markRunState`、`saveRunState`/`loadRunState`，以及 recovery-row 方法 `appendRecoveryRow`/`listRecoveryRows`/`clearRecoveryRows`。持久化 run state 有 64 KiB 序列化硬上限，以及条目和字段上限；裁剪通过 `bounds.truncated` 可见。`todoStateProvider` 和 `semanticStateProvider` 由宿主注入；语义状态有界且带版本，过期版本标记为 `stale`。无效或损坏的状态在 resume 时报告为 `state_unavailable`，而不是静默当作全新状态。
- Provider 特有的细节保持显式：`transport` 作为 `dispatcher` 透传给 fetch（也可以增强 fetch options）；格式错误的 OpenAI 工具参数以 `_truncatedArguments` 暴露，`_raw` 为兼容别名；不安全的 run ID 映射为 `run-h-<sha256 first 24 hex characters>`。

### 回调与事件

循环回调包括：

```text
onRound
onJudge
onToolResult
onPersistenceError
onObserverError
onDelta
onReasoningDelta
onToolCall
onUsage
onFoldSummary
onEvent
```

流式 observer（`onDelta`、`onReasoningDelta`、`onToolCall` 和 `onUsage`）在 observer 抛出异常时通过 `onObserverError` 报告——其余 observer 回调（`onFoldSummary` 除外——它走持久化错误通道）同样如此（issue #173，详见下文）。持久化失败使用 `onPersistenceError`。`onEvent` 接收包括 `round_start`、`round_end`、`tool_use`、`tool_result`、`attempt`、`recovering`、`recovered`、`delta`、`reasoning_delta`、`tool_call`、`usage`、`forced_final`、`final_guard` 和 `persistence_capability_degraded`（按缺失的方法名各发一条、整轮去重：引擎要调用的可选 store 能力缺席时就发，恢复行的**写侧** `appendRecoveryRow` 与**清盘侧** `clearRecoveryRows` 都在其中；恢复行的**读侧** `listRecoveryRows` **不**在这些里 —— 它缺席时一声不响，想要这个答案的宿主只能自己去查 store 有没有实现这个方法）在内的结构化事件。

上述九个观察者回调均已做错误隔离（issue #173）：即八条通道 `onEvent` / `onRound` / `onToolResult` / `onJudge` / `onDelta` / `onReasoningDelta` / `onToolCall` / `onUsage`，加上不承诺异步的错账户 `onObserverError` 自身。任何一个抛错都会经 `onObserverError(error, {channel, runId?, …})` 上报，并且 **run 继续跑**：抛错再也改变不了 `termination.reason`。`onPersistenceError` 不在这九个观察者里——它就是持久化错误通道；`onFoldSummary` 虽列于上方清单，同样不计入这九个：它的抛错改走持久化错误通道（`persistence_error`，`operation: "onFoldSummary"`，`fatal: false`）。观察者错误是 best-effort，不进持久化错误账本，因此宿主必须自己对 `onObserverError` 计数。要从回调里终结 run，请调 `signal.abort()`（抛出的错误携带 issue #180 载荷）；回调必须同步返回——只有被 await 的 `onRound` 与 `onToolResult` 会额外吸收 rejected Promise。`onToolResult` 是在**改写**工具结果而不是单纯观察：抛错时引擎保留自己的**原始**结果并上报，因此写在这个 hook 里的脱敏逻辑必须自己防住自己。完整契约见 `docs/host-consumer-contract_cn.md`「观察者回调抛错（issue #173）」。

## CLI：`erix`

`erix` 是仓库的验证/调试前端，不是无头运行时的产品接口。

### 命令与参数

```text
erix --version, -v
erix --help, -h
erix chat "<prompt>" [--stream] [--tools <names>] [--reflection <on|off>] [--final-guard|--no-final-guard] [--require-deliverable [<path>]] [--require-deliverable-content] [--no-notes] [--no-todo] [--no-agents] [--delegate] [--delegate-max-children <n>] [--delegate-timeout-ms <n>] [--timeout <ms>] [--cwd <dir>] [--config <path>] [--skills-dir <path>] [--session <id>] [-c|--continue] [-r] [--dir <path>] [--compact-budget <tokens>] [--effort <level>] [--max-rounds <n>] [--idle-timeout <seconds>] [--idle-retry-budget <seconds>] [--judge-log <path>] [--error-log <path>]
erix repl [--tools <names>] [--config <path>] [--skills-dir <path>] [--session <id>] [--dir <path>] [--compact-budget <tokens>] [--effort <level>] [--max-rounds <n>] [--idle-timeout <seconds>] [--final-guard|--no-final-guard] [--require-deliverable [<path>]] [--require-deliverable-content] [--delegate] [--delegate-max-children <n>] [--delegate-timeout-ms <n>] [--no-agents]
erix skills [--skills-dir <path>]
erix mcp [--config <path>]
```

不带参数运行 `erix` 会进入 `repl`。`chat` 参数由 `bin/cli.js` 实现；上面的 `repl` 参数由 `bin/repl.js` 实现。特别是，`repl` 不实现 `--stream`、`--reflection`、`--timeout`、`--no-notes` 或 `--judge-log`。

`chat` 默认 64 轮、300 秒 idle timeout、在 `max-rounds >= 16` 时启用 reflection，并关闭 final guard。`repl` 默认 32 轮、无 idle timeout、`reflection: false`，并在一轮无工具轮次后完成。

共享 CLI 参数包括：

- `--stream` 在 `chat` 中流式输出模型文本。
- `--session <id>` 选择 session；未显式指定 chat session 时，`chat` 会创建一个从工作目录派生的唯一 ID。显式 `--session <id>` 优先级最高——与 `-c`/`--continue` 或 `-r` 同时使用会直接报参数错误。
- `-c`、`--continue` 接续当前工作目录最近一次的会话（等价 `--session <最近id>`；与 `--session` 和 `-r` 互斥）。
- `-r` 打开交互式会话选择器（方向键移动，Enter 选中，Esc 取消）；需要 TTY，非交互环境请改用 `-c`/`--continue` 或 `--session <id>`。
- `--dir <path>` 选择 transcript 目录；`chat` 默认使用 `~/.erix/transcripts`。
- `--max-rounds <n>` 设置工具循环轮次上限。
- `--reflection <on|off>` 选择 chat reflection 行为。
- `--final-guard` 启用 CLI provenance guard；`--no-final-guard` 是兼容性 no-op，因为默认已关闭。
- `--require-deliverable [<path>]` 打开交付物机器判据。它**默认关闭**、**可重复**，且有**两种语义**（issue #391）：
  - **裸用** —— 「本 run 用写工具**声明过的**每个路径，收尾时都必须真的在盘上」（读 `fileWrites` 原始路径）。模型什么都不声明时空集合恒真 ⇒ 它判的是「没撒谎」，不是「做了事」。
  - **带值** —— 「**这次任务必须交付的这些文件**在盘上」，每条一个判据（相对路径按 `--cwd` 解析）。模型一次工具都没调也照样判不过——「必须交付 `report.md`」只能用这一种。
  两种写法都收：`--require-deliverable report.md` 与 `--require-deliverable=report.md`。值是可选的，所以裸用时后面别紧跟非旗标 token（prompt 写最前，或裸旗标放末尾）。判据合计最多 20 条（`DELIVERABLES_LIMIT`），路径不许重复。
  它**必须与 `--final-guard` 同用**（或 `ERIX_FINAL_GUARD=1`）：判据是拦 guard `accept` 的闸门，没有 guard 就没有闸门——单独给是 usage error（exit 1），不是静默空转。判据没过 ⇒ 终局 `unverified:deliverables_failed`（exit 2）。
- `--require-deliverable-content`（默认**关闭**，issue #435）追加一条**内容**判据：本 run 用写工具声明过的每个路径收尾时都必须非空、且**整份不等于**占位符（`TBD` / `TODO` / `FIXME` / `<placeholder>`，大小写不敏感，忽略 markdown 装饰与句末标点）。它存在的原因是「文件在盘上」一直被当成「交付物已交付」——在判完成却 0 分的实测 run 里，8 个有 7 个是**文件都在、内容错**，另有两个第 1 轮写了 `TBD` 骨架再没回去覆盖。它**不**声称内容**对**（机器判不了语义）；**含但不等于**占位符必须通过（`TBD: 明天补数据` 是正常正文）。读的是 `fileWrites`，所以与裸旗标同一条「没撒谎」语义——任务要求某个具体文件时请与 `--require-deliverable report.md` 一起用。同样**必须与 `--final-guard` 同用**，并计入 20 条判据上限。
- `--cwd <dir>` 设置本次 run 报给 guard 与模型的工作目录（默认：进程工作目录；必须是已存在的目录）。它正是 `finalGuard` / `deliverables` 载荷里的 `cwd`，所以用 `path.join(cwd, …)` 的判据开箱即用。
- `--no-notes`（或 `ERIX_NO_NOTES=1`）不装配 notes 工厂（`note_*` 工具不再可用），保留其他已加载的 skill。
- `--no-todo`（或 `ERIX_NO_TODO=1`）彻底关闭 todo：内置 `todo_*` 四工具不注册、系统提示不含 todo、用户级 todo skill 一并排除。
- `--delegate`（默认**关闭**，issue #617）注册 `delegate` 工具：子 run 是**同进程嵌套的 `runToolLoop`**（v1 不起子进程、不起守护进程）。`--delegate-max-children <n>`（默认 2）是同时在活的子 run 上限——到顶是结构化失败并点名持有者，**不排队**；`--delegate-timeout-ms <n>`（默认 600000）是单个子 run 的时间预算。子 run 的工具面**不含 `delegate`**（v1 禁止递归派生），它的 transcript 落在名册目录下（`~/.erix/delegation/`，可用 `ERIX_DELEGATION_DIR` 覆盖）且**绝不**追加进父会话文件。它是宿主侧派生契约的**可运行示例与验证器**，不是新的默认能力。工具的动作面是 `run | status | result | list | cancel | tail`：`tail` 是**子 run transcript 的有界尾读**（缺省最近 8 行、上限 20 行、每行 300 字符），回答「子现在在跑哪个工具、参数摘要是什么」——它读的是**盘上的任何子 run**，不限于本进程养的那些，所以宿主能看住不是自己起的子。`tail` 把**两种失败分开报**（这条区分本身就是判据）：`no_transcript_path` 是名册记录里没有 transcript 路径（宿主从没登记子 run 写在哪，属于**配置缺陷**），`no_transcript` 是路径在、文件不在或打不开（子还没落第一行 / 档案已清理，属于**正常时序**）。CLI 通过工厂旋钮 `transcriptPathFor` 把那个路径登记进名册，且用 store 自己的命名口径推导，所以父 run 的 `tail` 在第一次派生后就真读得到，而不是恒报 `no_transcript_path`。**`result` 直接带回子 run 的终稿**（issue #630 S1）：终态那一次名册写会存下 `resultText`（**上限 4000 字符**，超了截断并带 `truncated: true`），子 run 抛错时还存 `errorMessage`（上限 1000 字符）——所以后台派生的父 run 读到的是子的答案本身，不用拿 `tail` 猜。名册里的 cwd 字段是子 run **实际跑在**的那个目录：CLI 通过工厂旋钮 `cwdFor` 解析一次，**同一个值**既写名册又交给子 run（宿主不提供 `cwdFor` 时保持旧行为，但那时名册的 cwd 不代表子的真实工作目录）。子 run 的工具面是父的**子集**——`--tools <逗号分隔名称>` 用同一个过滤器套在子工具集上，父收窄权限绝不会让子扩权，`delegate` 本身永不下传。名册记录的状态迁移是 `queued` → `running` → 终态，而 `running` 是在库调宿主的子 run 函数**之前**就写的，所以真正在干活的子 run 不会被报成「还在排队」。**两个进程共用同一个名册目录时，谁也不许把对方养着的活子写成死的**（issue #630 S2）：名册目录缺省就是共享的 `~/.erix/delegation/`（两个并发 CLI 会话共用它），重算那一步现在会问宿主注入的 `isProcessAlive` 谓词，而不是把「活态记录但不属于我」当成「已经死了」。pid 还活着就列进 foreignOwned，记录一个字节都不动；CLI 提供的是真谓词（`process.kill(pid, 0)`：成功 ⇒ 活，`EPERM` ⇒ 活（进程在、只是没权限发信号），`ESRCH` ⇒ 死）。没有这个谓词时库拒绝判死：带 pid 的活态记录进单独的 `unverified` 桶，盘上原样不动——代价是**不接谓词的宿主拿不到陈旧清理**，这是刻意的取舍：把别人家的活子报成死的，是更糟的错。父的显式 `--compact-budget <tokens>` 现在也**下传给子 run**（不给时子照旧从配置的上下文窗口推导预算，行为不变）。**并发上限是跨进程原子的**（issue #630 S3）：配额是租约目录里一组固定的槽位文件，抢一格就是一次独占创建——判定与占位是同一次系统调用，所以两个进程抢最后一格不可能再双双成功（旧实现是「先数一遍租约、再建一个」，两者之间就有窗口，池子会静默超发）。持有者能被证明已经不在了的格子会当场被回收：租约里带 pid 时以宿主给的 `isProcessAlive` 谓词为准，只有没给谓词时才退回 30 分钟的年龄阈值（**兜底**判据，所以子 run 自己的时间预算应当明显低于它）。回收会再读一次那一格，只 unlink 它判定已死的那个确切持有者；归还只删格里记着调用方自己身份的那一格；旧版本写的租约文件不再计入配额，也永不被删。这里没有守护进程也没有定时器：只有在某个进程抢不到格子时才会发生回收。C2/C3 的 resume 与 steer **不在**本切片里。
- `--error-log <path>` 把持久化错误事件追加写入 JSONL 文件（等价 `ERIX_ERROR_LOG`；默认只进 stderr）。
- `--timeout <ms>` 为 `chat` 提供软任务截止时间；它会推动循环进入 wrap-up，而不是强制杀死进程。
- `--idle-timeout <seconds>` 在没有进展后中止；`chat` 默认为 300，`repl` 默认为 0（禁用）。**工具执行时间不再计入静默窗口**（issue #433）：工具跑着的时候看门狗持续被喂表，所以一条长的安装/编译命令不会再打死整个 run——而且每次被喂过表的工具执行都会在 stderr 留一行 `[idle-heartbeat] <工具名>：执行期喂过 idle 计时器 N 次`（只在 `N > 0` 时打），这就是这件事的可观测证据。这份喂表是有上限的——`exec` 的天花板被钳到 `idle − 60s`（下限 30s），所以真正挂住的命令仍然以「命令超时」收场（默认 240s，即 `300 − 60`），而不是被看门狗悄悄吃掉。显式设置的 `ERIX_EXEC_TIMEOUT_MS` 若**等于或高于**该天花板，会被**收敛**成 `min(exec, idle − 60s)` 并打一条 loud 日志（issue #433 fix 4）；CLI **不**启动即报错——`exec == idle` 是 bench 两臂的真实配置，判据是「终局不得是 `idle_timeout`」。**这份让步有界，但不是没有代价**：`idle ≤ 30s` 时下限 30s 压过 `idle − 60s`，`exec < idle` 根本不可能成立，工具执行期最坏 = `30s + idle`——实测 `idle=1` → 30.8s、`30` → 52.5s、`120` → 150s，默认 `300` 的上界 540s（= `240 + 300`）。这一种情形也会打日志。
- `--idle-retry-budget <seconds>`（仅 `chat`，默认 900）是**判死后从 transcript 续跑**的总预算（issue #433 fix 1）：看门狗命中之后，CLI 指数退避（`1s`、`2s`、`4s`……上限 30s）再从**持久化 transcript** 恢复同一个 run（`resume`），而不是把任务从头重跑——已经付过费的轮次与 token 都留着。**这改变了静默 run 的默认墙钟**：依赖「静默 ⇒ 快速退出」的宿主必须显式传 `--idle-retry-budget 0`（一次 `idle_timeout`，即 #433 之前的形状；且传 `0` 时 CLI **不打任何重试行**，stderr 与 #433 之前逐字同形，issue #456）。双闸都要过：预算——**从第一次判死起的墙钟总时长**（退避**与**重试尝试都算），不是「退避之和」——以及次数硬上限 8 次。**实测最坏**（上游永久静默、`--idle-timeout 1`、默认预算）：从启动到退出 **130.3s**，共 9 发，退避 `1, 2, 4, 8, 16, 30, 30, 30` 秒（第 5 次重试之后 30s 上限开始生效）——这个窗口下先撞的是**次数**闸。默认 `--idle-timeout 300` 时先撞的是预算：从启动 **约 1200s**——**这一格是推算、不是实测**（300s 首窗 + 900s 预算 + 最后一个窗口：判死落在 300s / 601s / 903s / 1207s，第四次判死时已用 907s ≥ 900s）；模型用**等比实测**验证：`idle=2` / `budget=6` + 永久静默 ⇒ **9084ms**、3 发、退避 `[1000, 2000]`ms、`exhausted: "budget"`（「预算 + 启动」那种口径会得 7s / 2 发，被实测否掉）。**第一次重试约在 2s 时发起**（1s 窗口 + 1s 首段退避）。预算用尽时终局仍然是 `idle_timeout`（并保留 issue #440 的四件载荷），而记账（重试次数 / 每次退避 / 累计 usage）会挂在终局载荷上（`result.idleRetry` / `error.idleRetry`），并在 `judge.log` 里逐步写 `type: "idle_retry"` 记录。它**不是**「所有静默都被救」：`--stream` 的静默先撞 provider 的可重试相位截止（issue #441），`erix repl` 也没有重试。
- `--compact-budget <tokens>` 覆盖自动压缩预算。
- `--effort <档>` 设本次 run 的思考强度（`reasoning_effort`，issue #798）。优先级是 **`--effort` > `LLM_KIT_REASONING_EFFORT` > `slots.default.reasoning_effort`**，这与既有的 `--model`（env **压过**旗标）**是故意不同的**：旗标是「就这一次」的意图，它应当赢。值**不做本地校验**（#788 继续 parked）：原样透传，非法值由上游自己的 4xx 报出它的合法清单（qwen 族报 8 项、GLM 族报 7 项，两族不同 ⇒ 任何本地枚举都是错的）。`--effort ""` 是**未提供**：不发这个字段，也绝不发空串；配置文件里写成空值的 `slots.default.reasoning_effort` 同样算未提供——三条通道一个口径。启动时 CLI 会在 stderr 点名「本次的值来自哪个通道」；终局 `=== 统计 ===` 行只在**上游真的回报了** `reasoning_tokens` 时才多一个 `reasoningTokens=…`（没回报就不打，绝不打 `0` 冒充「没思考」，#785 P1 的口径）；引擎把 GLM 的 `none` 翻成 `low`（ADR-017）时另打 `effort=none→low`。
- 上下文折叠由 LLM 完成（`fold-llm`）；已无 `--compaction` 旗标，也无 `slots.default.compaction` 字段（issue #898 删了「显式选一个零 LLM 策略」这条退路）。**LLM 折叠之后预算仍然收不进去时，引擎拆轮**（`splitRoundForBudget`，issue #261201-07）：把最新一轮的最后一次事务之前全部折掉，仍超则按码点切片保留**尾部**——但**只有**当最后一次事务是**单条可切的纯文本消息**时才会这样切；
  多消息事务、或不可切的内容保持整块，请求仍可能超预算。被拆的那一轮记为 `foldedFacts.partialRound`，**不算作已折轮**。**以下机制已由 issue #261201-07 全部删除，不再存在**：`sliding-window` 策略、`budget-fit`、`safeTruncateMessages` 安全截断、`compaction_strategy_fallback` 事件、`degradeReason = "budget_fallback_mechanical"`。仍装不下就由 provider 报 `context_window_exceeded`——引擎不会悄悄缩你的历史。`fold-llm` 每次压缩多一次主力模型调用。**不写策略 = 引擎内置 `fold-llm`**（引擎注入默认 summarizer），折叠不会因此关闭；关掉折叠的方式是**不提供预算**（没有 `budgetTokens` ⇒ 引擎不触发折叠；CLI 侧即不给窗口 / 不给显式预算）。
- `--tools <逗号分隔名称>` 是 `chat` 和 `repl` 的硬能力白名单；未知名称会告警，过滤后为空会报错。
- `--judge-log <path>` 在 `chat` 中以 JSONL 追加轮次/judge 拦截决策，每条带 `runId` 与解析出的 `model`，末尾再追加一条 run 级 `run_outcome` 汇总记录（这条终局记录即使 judge 关闭也会写——它是 run 的终局记录而非决策，有了它就不必为了 per-model 记账再开第二份档案），并自 issue #673 起追加每次**真折叠**的 `type: "compaction"` 记录（带真正执行折叠的 `strategyName`）。默认落 `<归档目录>/judge.log`，探不到的字段缺省而非写占位值；档案原样落盘（脱敏已于 #55 退役）。

### 会话接续

`chat` 可以接续之前的会话，而不是每次新建。`-c`/`--continue` 接续**当前工作目录**最近一次的会话；`-r` 对同一份「本目录」列表打开交互式选择器（最近的在前，每行显示时间、完整会话 id 和首条 prompt 预览）。两者解析后与显式 `--session <id>` 走同一条路径——与 `-c` 或 `-r` 同时使用会直接报参数错误。

会话发现是**无状态**的：不再有会话索引。两个旗标都现场扫 `~/.erix/transcripts/`（实测真实 home 里 414 个 transcript 相关文件，全量 `readdir + stat` 只要 **29.7 ms**），而「这条 transcript 属于哪个目录」直接从文件名读出来——派生会话 id 恒以 `<目录名>-<sha256(绝对路径) 前 8 位>` 开头，所以按目录筛选不需要任何持久状态。这条哈希式自此是**行为契约**：`-c` 的按目录语义建立在它上面，`test/session-scan.test.js` 把它与 `bin/repl.js`、`src/tools/notes.js` 两处实现一起钉住（issue #168）。

两个必须知道的后果：

- **显式 `--session <id>` 必须存在。** 该 id 没有非空 transcript 时，`chat` 现在非零退出并给出可操作提示，而不再静默用这个名字开新会话（旧行为一个字的提示都不给，还多落一份 transcript）。给新会话命名在 `repl` 里照旧正常——`repl` 的 `--session` 是命名旗标。出路（`erix --help` 与那条报错文案里就是这么写的）：要**新建**就干脆不带 `--session`（不带才是新建）；要续**本目录最近一次**用 `-c`/`--continue`；要看有哪些能续用 `erix chat -r`（交互式选择器，需 TTY，**没有 `--resume` 这个旗标**，非交互环境改用 `-c` 或 `--session <完整 id>`）；`--session` 传**完整 id**（transcript 文件名去掉 `.jsonl`）。
- **看不见 ≠ 恢复不了。** 只有形如上面派生式的 id 才对 `-c`/`-r` 可见。你自己取的名字，以及目录名含 `[A-Za-z0-9._-]` 之外字符（空格、中文）因而文件名被哈希成 `run-h-*` 的那些，都不会出现在列表里——但它们都仍可用 `--session <完整 id>` 恢复，那条路径只要求存在非空 transcript。

内置 CLI 工具为 `readFile`、`tree`、`edit`、`writeFile`、`glob`、`sqlite_query` 和 `exec`。内容搜索不再是内置工具：`searchText`/`rg`/`grep` 三件套已退役——搜索改走 `exec` + 宿主提供的 `grep`/`rg`。`glob(pattern, path?, exclude?)` 匹配文件**名/路径**（不是内容），底层是 Node 22 的 `fs.globSync`：`*` 不匹配点文件、`**` 跨目录、`{a,b}` 展开支持、**不读** `.gitignore`；默认排除 `node_modules`/`dist`/`build`/`target`/`vendor` 与点目录，用户传的 `exclude` **追加**在内置表之后；结果上限 1000 条并给截断提示，且每次结果尾部回显作用域（`在 <path> 下按 <pattern> 查找 …`）。`sqlite_query(path, sql)` 走 `node:sqlite` 且**可写**（CREATE/INSERT 可用）；按运行时版本注册（有 `process.getBuiltinModule` 且 Node ≥ 22.5），首次调用才懒取模块；若该运行时未编入 SQLite，首次调用返回明确错误文本而非抛；宿主可用 `createFileTools({ sqlite: null })` 显式关掉这条路径。在没有 `StatementSync.columns()` 的运行时上，读/写判定回落到按首关键字分类，此时 `INSERT … RETURNING` 会被当作写操作，回传行不返回。`readFile` 在字节上限内有界读取（默认 `262144`，可用 `ERIX_FILE_READ_MAX_BYTES` 覆盖）。工具操作任意路径和命令；checkpoint 保留完整结果，而 TTL 折叠只缩减 provider request view。没有可重放性分类、重跑检测或重跑告知：重复命令正常执行并返回新输出（ADR-016）。需要早期精确值时使用 note-first 顺序 `note_list` → `note_read`，不要依赖记忆。系统提示要求内部思考使用 English，面向用户的输出遵循用户语言。

重复的 `exec` 命令会正常执行并返回新输出：引擎不做幂等分类、不检测重跑、也不发重跑告知（ADR-016）。重跑值可能不同，所以副作用与重跑风险由宿主的权限/沙箱/幂等层承担——引擎的审计事实是归档输出本身，而不是"这条命令是否可重放"。

内置的 `notes` 工具提供 `note_take`、`note_read`、`note_list` 和 `note_forget`。它是一个面向 run、pull-only 的便利索引，用于事实、一次性值、决策和 artifact 引用；它不是逐轮日志，也不是 provenance 证据源（guard 的证据是 transcript 的归档输出）。headless 宿主可以从包根或 `erix-agent/tools` 通过 `createBuiltinNotesTools` 全套装配工厂注册；工厂返回 6 键 canonical API（`definitions`、双视图执行器 `executors` / 结构化 `executeTool`、`resolveTools`、run 生命周期钩子 `lifecycle.onRunComplete`（只 completeRun——过期清理归宿主按会话时钟调度 `store.purge`，CLI 在 run 收尾后接着执行）、ADR-015 折叠点 `semanticStateProvider`）——全部绑定同一 run scope 与同一 `NotesStore` 实例。需要 `ToolProvider` 形态的宿主自己写一个 `{ listTools(sel) }` 对象包住 `notes.definitions`（本包不提供工具 provider 工厂）。CLI 已于 v0.11.0 退役 bundled `skills/notes/skill.mjs` 兼容 shim（issue #61）：启用 notes 时统一经工厂装配（可用 `--no-notes` / `ERIX_NO_NOTES=1` 关闭），`erix skills` 不再列出 bundled notes skill；用户和项目 skill 仍可从 `~/.erix/skills/`、项目的 `.erix/skills/` 或 `--skills-dir <path>` 提供。`erix skills` 会列出发现的 skill。

MCP 使用标准 `.mcp.json` 配置，并支持 stdio 和 HTTP server。`mcp` proxy 提供 `list`、`search`、`call` 和 `status` action。`erix mcp` 会列出已配置的 server 及其连接状态。

### 配置与本地状态

CLI 从 `$XDG_CONFIG_HOME/erix/config.json` 或 `~/.erix/config.json` 读取模型配置；`--config <path>` 覆盖该位置，环境变量优先。必需的模型输入为 `LLM_KIT_ENDPOINT`、`LLM_KIT_API_KEY`，以及来自 `LLM_KIT_MODEL`、`ERIX_DEFAULT_MODEL` 或 `slots.default.model` 的模型。`slots.default.reasoning_effort` 可固定思考强度，被 `LLM_KIT_REASONING_EFFORT` 与 `--effort` 依次覆盖（issue #798）；`slots.default.maxOutputTokens` 默认为 `16384`；`slots.default.contextWindowTokens` 会启用自动压缩，`--compact-budget` 覆盖计算出的预算。

MCP 配置从当前目录的 `.mcp.json` 或 `~/.erix/mcp.json` 读取。本地主要目录结构为：

```text
~/.erix/
  config.json
  mcp.json
  sessions.json                已退役（issue #168）：不再读写，可安全删除
  session-meta.json            已退役（issue #168）：不再读写，可安全删除
  transcripts/
    <safeRunId>.jsonl
    <safeRunId>.snapshot.json    已退役（issue #838）：引擎既不读也不写，可安全删除
    <safeRunId>.checkpoint.json  已退役（issue #838）：旧快照后缀；引擎既不读也不写，可安全删除
    <safeRunId>.state.json
  <session>.json                 REPL session 快照
  notes/run/<safeRunId>/         NotesStore 数据
  skills/                        用户 skill
  todos/                         由示例 todo skill 使用
```

`ERIX_NOTES_DIR` 会修改 notes 根目录。两种 CLI 模式都支持 `ERIX_EXEC_TIMEOUT_MS` 和 `ERIX_FINAL_GUARD`；`chat` 还支持 `ERIX_NO_TOOL_ROUNDS`、`ERIX_MAX_ROUNDS`、`ERIX_REFLECTION`、`ERIX_NO_REFLECTION`、`ERIX_NO_NOTES`、`ERIX_RETRY_ATTEMPTS`、`ERIX_TOOL_RESULT_TTL`、`ERIX_TOOL_RESULT_FOLD_MIN_TOKENS` 和 `ERIX_JUDGE_LOG`。库级控制项 `ERIX_NO_WRAPUP_INSTRUCTION`、`ERIX_NO_FORCED_FINAL` 和 `ERIX_STALL_MODE` 也会由相关循环行为使用；`ERIX_WRAPUP_NORMALIZE=1` 会启用 wrap-up LLM 规范化。

## 文档

- [docs/requirements_cn.md](https://github.com/ErixWong/erix-agent/blob/main/docs/requirements_cn.md) - 需求与阶段
- [docs/architecture_cn.md](https://github.com/ErixWong/erix-agent/blob/main/docs/architecture_cn.md) - API 契约与数据流
- [docs/decisions/](https://github.com/ErixWong/erix-agent/tree/main/docs/decisions) - 设计决策，包括配置、存储、压缩、reflection、工具、skill、安全、judge 方向、引擎/模型/宿主边界和 guard policy
  （ADR 001–013 与 021 中英成对；014–020 与 022–023 仅中文）
- [docs/testing_cn.md](https://github.com/ErixWong/erix-agent/blob/main/docs/testing_cn.md) - 测试策略与行为指标
- [docs/host-consumer-contract_cn.md](docs/host-consumer-contract_cn.md) - 关于核验、note-first 取回、provenance 和重跑的宿主消费者契约；内含终止裁决决策表（逐 reason 的触发机制、优先级位置、宿主开关、推荐动作）与模型元数据 / 预算推导字段契约及多模型槽位装配示例
- [docs/host-upgrade-guide-0.6.0.md](docs/host-upgrade-guide-0.6.0.md) - 0.6.0 破坏窗口迁移步骤（英文）
- [docs/host-upgrade-guide-0.29.0.md](docs/host-upgrade-guide-0.29.0.md) / [docs/host-upgrade-guide-0.29.0_cn.md](docs/host-upgrade-guide-0.29.0_cn.md)
  面向宿主的迁移指南（中英成对），**0.28.0 → 0.29.0**：「库给子 run 记账，却从不启动任何东西」那一版——
  `erix-agent/tools` 上的 `createDelegateTool`（一个工具、六个动作：`run` / `status` / `result` / `list` /
  `cancel` / `tail`），新增一个配置叶子 `config.run.parentRunId`（镜像进 judge 记录、`run_outcome`、每一条
  事件与诊断 detail），五个宿主端口（`runChild`、`notifyParent`、`transcriptPathFor`、`cwdFor`、
  `isProcessAlive`，每一个漏接的代价都点名），外加六处「让记录与结果说真话」的修正：名册 18 → 21 字段、
  `result.text`（上限 4000）与错误（1000）、`tail` 的两种失败理由分开、并发上限改成跨进程原子的槽位池、
  `unverified` 桶、完成标记键加分隔符。`runToolLoop` 的输入面一处未动，工具仍默认关闭
  （issue #617、#626、#630）
- [docs/host-upgrade-guide-0.28.0.md](docs/host-upgrade-guide-0.28.0.md) / [docs/host-upgrade-guide-0.28.0_cn.md](docs/host-upgrade-guide-0.28.0_cn.md)
  面向宿主的迁移指南（中英成对），**0.26.0 → 0.28.0**：「选项终于有了两面与一个住址」那一版——44 个扁平
  写法被拒、改写 `config.<group>.<leaf>`，行为配在 `capabilities.*`，`policy` 只装数据，装配口成员闸，
  而 `session` 降为身份容器、载荷住在 `config.folding.context.session`
  （issue #498 S3、#513、#530、#538、#544、#545、#550、#551、#556；**0.27.0 从未发布**）
- [docs/host-upgrade-guide-0.27.0.md](docs/host-upgrade-guide-0.27.0.md) / [docs/host-upgrade-guide-0.27.0_cn.md](docs/host-upgrade-guide-0.27.0_cn.md) - 一份更早的宿主迁移指南（中英成对），**0.26.0 → 0.27.0**：「折叠摘要器终于有了死线、预算和体积上限」那一版。`context` 上五个摘要旋钮（`summarizerTimeoutMs` / `summarizerBudgetMs` / `maxSummarizerInputBytes` / `maxPriorSummaryBytes` / `maxSummaryTokens`，默认 30000 / 30000 / 49152 / 24576 / 1400），摘要请求的 `maxTokens` 改为 `min(run maxTokens, maxSummaryTokens)`，输出预算默认 `800 → 1400` 且裁剪保留小节标题、主题词上移到第 1 档，续写基底跨 resume 按账本播种（每份既有账本预期重算一次），降级事实记在 `compaction.foldSummary`（`degradeKind`、`finishReason` 等）且不新增事件类型。纯加法：无删除、无改名、store 签名不变，运行时依赖仍零个。
- [docs/host-upgrade-guide-0.26.0.md](docs/host-upgrade-guide-0.26.0.md) / [docs/host-upgrade-guide-0.26.0_cn.md](docs/host-upgrade-guide-0.26.0_cn.md) - 上一份的宿主迁移指南（中英成对），**0.25.0 → 0.26.0**：「折叠把它的替代物交到你手上，且成功终局一定有正文」那一版。纯新增：`record.foldedFacts` 为每次折叠落一份有界机械索引，`context.onFoldSummary` 在折叠定稿的那一刻把同一份文本投递给宿主（折叠入注不再需要轮询账本），`context.maxFoldedFactsBytes` 让输入上限 / 输出预算 / 容器上限共用一个来源。行为变化：`judge_done` 停机补上强制收尾、不再终局零正文（#467）；续跑只重放水位线之后未入账的那部分（#462）；`compaction.strategyName` 说明真正跑起来的是哪个压缩策略（#464 A）。没有删除、没有改名，store 签名 / 选项 / 导出 / 依赖一个没搬家（上一份见 [docs/host-upgrade-guide-0.25.0_cn.md](docs/host-upgrade-guide-0.25.0_cn.md)，覆盖 0.24.0 → 0.25.0）
- [docs/host-upgrade-guide-0.25.0.md](docs/host-upgrade-guide-0.25.0.md) / [docs/host-upgrade-guide-0.25.0_cn.md](docs/host-upgrade-guide-0.25.0_cn.md) - 一份宿主迁移指南（中英成对），**0.24.0 → 0.25.0**：「折叠不再为你已经付过钱的字节重复计费」那一版。纯新增：`record.foldedPayload` 会话级去重 + 字节夹断（默认 262144 字节；`context.maxFoldedPayloadBytes` > env `ERIX_FOLD_ARCHIVE_MAX_BYTES` > 默认，`0` = 只留指针），`record.foldedPayloadMeta` 汇报去重与夹断量（宿主拒收那条记录时带 `rejectedByHost`），单条超大轮记录降级而不再判死整个 run。没有 store 签名、选项、导出或依赖搬家（上一份见 [docs/host-upgrade-guide-0.24.0_cn.md](docs/host-upgrade-guide-0.24.0_cn.md)，覆盖 0.23.0 → 0.24.0）
- [docs/host-upgrade-guide-0.24.0.md](docs/host-upgrade-guide-0.24.0.md) / [docs/host-upgrade-guide-0.24.0_cn.md](docs/host-upgrade-guide-0.24.0_cn.md) - 更早一份的宿主迁移指南（中英成对），**0.23.0 → 0.24.0**：「运行时不再替你做猜测」那一版。两处增量/修好的信息面——`<runId>.state.json` 自报 `deterministic.compactionStatsWindow`（`{ limit, dropped, total }`），`checkpoint_failed` 的 `cause` / `errorCode` / `unpersisted` 与 `persistence_failed` **键名与取值类型都相同**——加上四处**模型可见**的工具输出修正：`tree` 非根目标首行改成可回放的相对路径、`readFile` 改写你入参时给 `[参数校正：…]`、读到末尾给 `[已到末尾：…]` 而不是空串、搜索根不存在返回错误文本而不是 `（无命中）`、`rg`/`grep` 的弃用提示按本次调用的真实 mode 说话。没有 store 签名、选项或导出搬家（更早一份见 [docs/host-upgrade-guide-0.23.0.md](docs/host-upgrade-guide-0.23.0.md)，覆盖 0.22.0 → 0.23.0）
- [docs/host-upgrade-guide-0.18.0.md](docs/host-upgrade-guide-0.18.0.md) / [docs/host-upgrade-guide-0.18.0_cn.md](docs/host-upgrade-guide-0.18.0_cn.md) - 更早一个破坏窗口的宿主迁移指南（中英成对）：judge 的 `writeToolNames` 默认值、七项文件工具清单、`rg`/`grep` 的弃用提示行、属 Experimental 的 marker 文案、以及 `erix-agent/tools` 导入路径；之后每个破坏窗口都随包发一份 `docs/host-upgrade-guide-<version>.md`（随包清单见上文）
- [docs/host-upgrade-guide-0.17.0.md](docs/host-upgrade-guide-0.17.0.md) - 更早的破坏窗口迁移指南：成对可选快路径探针（英文）
- [docs/host-upgrade-guide-0.3.x_cn.md](https://github.com/ErixWong/erix-agent/blob/main/docs/host-upgrade-guide-0.3.x_cn.md) - 面向 `touwaka` / `app_container` 的宿主升级指南与 v0.3.x 行为
- [docs/maintenance-policy_cn.md](https://github.com/ErixWong/erix-agent/blob/main/docs/maintenance-policy_cn.md) - 维护策略与内部替换/止损标准
- [docs/research/](https://github.com/ErixWong/erix-agent/tree/main/docs/research) - 调研报告（仅中文）
- [docs/design/](https://github.com/ErixWong/erix-agent/tree/main/docs/design) - 设计与 RFC 材料（仅中文）

### 文档家族与真值口径

- **活文档——必须「今天为真」。** `README*.md`、`AGENTS*.md`、中英契约（`docs/host-consumer-contract.md` /
  `docs/host-consumer-contract_cn.md`）、**全部** `docs/host-upgrade-guide*.md`、中英架构
  （`docs/architecture.md` / `docs/architecture_cn.md`）、中英图表（`docs/charts.md` / `docs/charts_cn.md`）、
  中英需求对照（`docs/requirements.md` / `docs/requirements_cn.md`）、`erix_run` 的 README
  （`examples/pi-extension/README.md`，以及它拆出来的 `ASYNC.md` / `FINAL-GUARD.md`）。这就是锚点面：文件改名、符号搬走、引用解析不到，都是 bug，
  而且没有任何东西会替你报红。
  其中 `erix_run` 的 README 目前只有中文版。
- **快照档案——「首部写的那一日为真」。** `docs/v0.0-contracts*.md` / `docs/v0.1-contracts*.md` /
  `docs/v0.2-contracts*.md`、`docs/design/`、`docs/research/`、`docs/harness-comparison/`（现有 31 份；其中 22 份
  首部有一行 `> 快照档案（<日期>）`，六份 `v0.x-contracts*` 用的是英文的 *frozen for vX.Y* 注记）：里面的路径、数字与
  结论按**当时**为真，“现在是什么”由中英契约与 `CHANGELOG.md` 回答而不是由它们
  回答。把它们改成“跟今天一致”等于揉掉它们作为证据的身份——这也是它们故意不进棘轮面的理由。
- **ADR——编号就是时间点。** `docs/decisions/NNN-*.md` 记的是“那一刻做了什么决定”，不加快照抬头：ADR 的编号**就是**
  时间戳，它不会“今天错了”，只会被后面那个编号推翻。

`docs/` 剩下的那些（`docs/testing*.md`、`docs/maintenance-policy*.md`、`docs/mcp-design*.md`、`docs/soak.md`）两边都不算：
既不在棘轮面内，也没有快照抬头——当“有日期的辅助说明”读，不要当现行契约读。而引用**别的仓库**的文件时一律写成
`<仓名>:<那个仓里的路径>`（例 `touwaka:lib/agent/`）；**不带**前缀的路径就是本仓路径，必须能在本仓解到。

## 状态与版本历史

权威的版本口径是 [`package.json`](package.json) 的 `version` 字段，
当前发布版本：**v0.38.2**（2026-12-15；**0.27.0 从未发布**，
已发布线是 0.26.0 → 0.30.0）。
完整且权威的历史见 [CHANGELOG.md](CHANGELOG.md)；下面条目只列出
改变了宿主消费方式的发布。0.6.0 破坏窗口的迁移步骤见
[docs/host-upgrade-guide-0.6.0.md](docs/host-upgrade-guide-0.6.0.md)。

- **v0.29.0 (2026-10-31)**：「库给子 run 记账，却从不启动任何东西」那一版——`erix-agent/tools` 上的 `createDelegateTool`（一个工具、六个动作，显式开启且默认关闭），新增一个配置叶子 `config.run.parentRunId`（镜像进 judge 记录 / `run_outcome` / 事件 / 诊断），五个宿主端口（漏接每一个的代价都点名），外加六处「让记录与结果说真话」的修正（名册 18 → 21 字段、`result.text` 上限 4000、`tail` 的两种失败理由分开、跨进程原子的槽位池、`unverified` 桶、完成标记键加分隔符）。`runToolLoop` 的输入面纯加法：没有选项被退役、改名或搬家。迁移步骤见 [docs/host-upgrade-guide-0.29.0.md](docs/host-upgrade-guide-0.29.0.md) / [中文](docs/host-upgrade-guide-0.29.0_cn.md)。
- **v0.28.0 (2026-10-29)**：「选项终于有了两面与一个住址」那一版——所有退役的扁平配置写法现在只有一个家（`config.<group>.<leaf>`；规位模式共 41 个叶子，且不再登记任何扁平别名），宿主行为配在 `capabilities.*` 下，`policy` 只装数据，`createAssemblyPort` 对过去静默丢掉的顶层成员改为当场拒，声明出来的 `.d.ts` 表面与被接受的选项集一致。**0.27.0 从未发布**（registry 是 0.26.0 → 0.28.0），没有任何宿主装上过它。迁移步骤见 [docs/host-upgrade-guide-0.28.0.md](docs/host-upgrade-guide-0.28.0.md) / [中文](docs/host-upgrade-guide-0.28.0_cn.md)。
- **v0.27.0 (2026-10-27)**：「折叠摘要器终于有了死线、预算和体积上限」那一版——`context` 上五个摘要旋钮，两层死线（30000 单发 / 30000 整步）、48 KB 输入上限、24 KB 基底上限（#488），摘要请求的 `maxTokens` 按 `min(run maxTokens, maxSummaryTokens)` 取小对齐，不再「按 run 的 32k 写满再被剪回来」（#493）；摘要输出预算默认 `800 → 1400`，合同在默认配置下就成立，裁剪保留 `## 标题`、主题词上升到第 1 档（#490）；续写基底跨 resume 按账本播种且纳入复用指纹——**每份既有账本预期重算一次，这不是回归**（#489）；降级事实可见于 `compaction.foldSummary`（`degradeKind` = `timeout` / `context_window_exceeded` / `error`，另有 `finishReason`）且不新增事件类型（#486 / #487 / #491）；`context` 未知键校验拆成两类：旋钮手滑（编辑距离 ≤ 2，抛）与宿主元数据（放行 + 一条 `context_unknown_option`），并补齐五个引擎自读键（#493）。迁移：[docs/host-upgrade-guide-0.27.0.md](docs/host-upgrade-guide-0.27.0.md)。
- **v0.26.0 (2026-10-26)**：「折叠把替代物交到你手上，且成功终局一定有正文」那一版——每次折叠都落一份有界的 `record.foldedFacts`，并可用 `context.onFoldSummary` 把同一份文本投递给宿主（#470）；`judge_done` 停机补上强制收尾（#467）；续跑按折叠水位线裁掉已入账正文（#462）；`compaction.strategyName` 与一次性 `compaction_strategy_fallback` 说明配置的策略是否真的跑了（#464 A）。这一面仍未收口：`end_turn` / `no_tool` 还不强制收尾（#475 / #476），评审自己的判据仍不看交付物（#473）。
- **v0.25.0 (2026-10-24)**：「折叠不再为你已经付过钱的字节重复计费」那一版——`record.foldedPayload` 变成有界且会话级去重的归档（新增 `context.maxFoldedPayloadBytes`，env `ERIX_FOLD_ARCHIVE_MAX_BYTES`，默认 256 KiB，`0` = 只留指针），被夹断的条数与字节数写进新字段 `record.foldedPayloadMeta`；宿主因单轮记录超限拒收时，本站降级那一条记录，而不是把 run 判成 `persistence_failed`。纯新增：store 签名、选项、导出与依赖都没搬家，宿主无需迁移。读侧正文裁剪另由 #462 跟踪。详见 [CHANGELOG.md](CHANGELOG.md)。
- **v0.24.0 (2026-10-22)**：「运行时不再替你做猜测」那一版——引擎没有改它**做**什么，改的是它**说**什么。
  `<runId>.state.json` 自报削减账窗口（`deterministic.compactionStatsWindow = { limit, dropped, total }`，
  增量字段：读的人不必读源码就能分清「尾巴」与「全量」），两个持久化失败出口（`persistence_failed` /
  `checkpoint_failed`）从此带**同名同类型**的 `cause`（是 `Error`）、`errorCode`（是字符串）、
  `unpersisted`（是裸数组），宿主不必再解析 `message` 字符串。四处**模型可见**的工具输出变诚实：`tree`
  非根目标首行改成相对工具根目录的可回放路径（不再是 basename）、`readFile` 改写
  `offset`/`limit`/`max_bytes` 时给 `[参数校正：…]`、越过末尾给 `[已到末尾：…]` 而不是空串、搜索根不存在返回
  错误文本而不是 `（无命中）`、`rg`/`grep` 的弃用提示按本次调用的真实 mode 给（`is_regex: false` 是字面量，
  劝 `mode="regex"` 等于静默换语义）。打包：tarball 新增 `test/helpers/tmp.js`（随包契约套件要 import 它）。
  没有 store 签名、选项、导出或依赖搬家。迁移见 [docs/host-upgrade-guide-0.24.0_cn.md](docs/host-upgrade-guide-0.24.0_cn.md)，覆盖 0.23.0 → 0.24.0。

- **v0.23.0 (2026-10-21)**：存储收敛那一版（工单 261021 三刀）——账本改成**一条消息一行**、消息一成型就落盘，
  轮行只留**元数据**；`store.load()` 把消息行折回所属的轮，所以读 `load()` 的宿主看到的记录形状不变。宿主必须
  处理四处后果：原始 journal 行不再带正文（改读 `load()`）、`onRound(record)` 不再交出 `record.messages`、
  run snapshot 的 `messages` 只是**落后副本**（写于本轮工具执行之前）而不是正文来源、`projectTranscriptForDisplay`
  必须喂 `load()` 的折叠输出（喂原始行会重复出条目并丢掉 `durationMs`）。没有 store 签名、选项、导出或依赖搬家。
  迁移见 [docs/host-upgrade-guide-0.23.0_cn.md](docs/host-upgrade-guide-0.23.0_cn.md)，覆盖 0.22.0 → 0.23.0。
- **v0.22.0 (2026-10-21)**：持久化真相专场（issue #322 / #323 / #326）——引擎在**轮记录已经落盘之后**才注入给模型的文本（judge 评审意见、扩轮提示、guard 返工意见、强制收尾指令与它的终稿 assistant）从此在同一轮里就写进档案；折叠摘要与 TTL 降级结果同样落账，并在 resume 时**复用而不是重算**，于是「模型当时到底看见了什么」变成可以从档案里回答的问题。宿主必须处理的两处后果：同 `dedupKey` 却换内容的写入从此抛 `code === "dedup_payload_conflict"`，不再悄悄消失；`load()` 返回的**行数多于轮数**（其中一些 `messages` 为空）——按 `round` 归组、按 `dedupKey` 去重、跳过 `meta.source === "judge-control"`。新增可选 `reflection.judgeDoneAdvisory`，把「治理凭什么说目标已达成」说给模型听（默认关，终止语义一字未改）。**0.21.0 从来没发出去过**，因此本版把它一并带上：迁移见 [docs/host-upgrade-guide-0.22.0_cn.md](docs/host-upgrade-guide-0.22.0_cn.md)，那份指南是 0.20.0 → 0.22.0 一跳到位。
- **v0.21.0 (2026-10-16)**：模型 JSON 专场——`parseModelJson`（`src/text/parse-model-json.js`，从包根导出）成为「从模型文本里抠 JSON」的唯一入口：失败三态可分（`no_candidate` / `unparsable` / `shape_mismatch`）、失败结果**不带** `value` 键、**没有任何 repair**、`topOnly` 两档扫描。`parseReflectionDecision` 不再把模型明确写下的布尔值翻向（贪婪花括号正则换成顶层平衡扫描），返回体新增 `via: "json" | "prose_fallback"`（随包声明里是字面量联合）。把 `context.budgetTokens` 配得很小的宿主从此不再收到 `400 No user query found in messages`：发给上游的请求视图始终保留一条真 user 轮（run 就是能跑了；守卫真生效时才多出两个 additive 的 `compactionStats` 键）。本版**没有任何一处会打断调用点**。迁移见 [docs/host-upgrade-guide-0.21.0.md](docs/host-upgrade-guide-0.21.0.md)。
- **v0.20.0 (2026-10-15)**：工具事实专场——引擎拥有的每一条 `tool_result` 事实从此只落 `erix.*` 命名空间（`toolCallKey` / `round` / `durationMs` / `executionStatus` / `success`），宿主扩展只落 `metadata.*`；顶层摊平别名（`erixRound`、`duration`、`executionStatus`、`success`，以及过去被摊到顶层的任意宿主键）**停写**，升级前落盘的记录保留**一代读兼容**。「停止」从此压过 end-turn judge 与 final guard（终局 `reason` 是 `aborted`，不再是 `judge_done`），且 `termination.partial: true` 只担保终局载荷、对 store 不作断言（issue #283，裁决 = β）。`createFileTools().executeTool()` 的四种成功形态由随包契约套件逐工具钉死，并新增从 `erix-agent/tools` 导出的判别式 `classifyFileToolResult`。迁移见 [docs/host-upgrade-guide-0.20.0.md](docs/host-upgrade-guide-0.20.0.md)。
- **v0.18.0 (2026-10-09)**：宿主集成面专场——观察者回调从此杀不掉 run（九通道一律经 `onObserverError` 记账后继续，终止 run 走 `signal.abort()`，抛出的错误携带 `usage`/`rounds`/`finalText`）；failed 终局携带 `termination.errorCode`；`context.strategy` 可按名选内置策略（`"fold-llm"` 开箱自带主力 provider summarizer，每次压缩多一次调用、usage 计入总账）；新增一次性 `model_metadata_missing` 与终局 `run_outcome` 事件，judge 记录增补 `model` 归因；provider 新增 `defaultHeaders`/`extraBody` 注入口；token 估算热路径优化（逐字节同值，每轮估算 CPU 约 −88%）。0.17 宿主无必改的 API 适配，但三种宿主习惯各需要查一次——judge 的 `writeToolNames`（显式传是整体替换，`edit` 不会被并入）、被钉死的文件工具名清单（现为七项）、以及对 `rg`/`grep` 输出的逐字匹配（每次调用尾部多一行弃用提示）：见 [docs/host-upgrade-guide-0.18.0_cn.md](docs/host-upgrade-guide-0.18.0_cn.md)，全量清单见 CHANGELOG。
- **v0.15.0–v0.16.0 (2026-10-07/08)**：「transcript 即真相」的宿主侧接口——读侧 `projectTranscriptForDisplay`、写侧 `appendUserTurn`（多轮续跑契约）、投影稳定 `key`，以及 store 保真义务（保留完整 `RoundRecord`、同轮记录按追加顺序 `load()`）。
- **v0.14.0 (2026-10-03)**：run-state 终态改由 `markRunState`/`loadRunStateStatus` 承载（latest-only 快照不再写 `state`）、工具可声明 `replay: "safe"|"unsafe"` 并配合 `replayPolicy`、新增可选 partial 落盘，删除 `src/loop.js` 转发 shim。
- **v0.13.0 (2026-09-30)**：run snapshot 更名与 `TranscriptStore` capability 分级公开，CLI 会话索引（`~/.erix/sessions.json`，已于 #168 退役成无状态扫描）。
- **v0.11.0–v0.12.0 (2026-09-26/27)**：notes 迁到宿主侧 `NotesStore` 并收敛为单一保留期旋钮（`ERIX_NOTES_RETENTION_MS`），`createBuiltinNotesTools()` 收敛为 6 键 canonical API（退役 bundled notes skill shim）。
- **v0.9.0 (2026-09-22)**：扩轮决策统一归 judge——nearLimit 时 end-turn judge 与工具拦截审计必须返回 `extend`/`extendReason`/`plan`；批准的 `extend: true` 提升有效轮数预算（拦截路径补上了「模型从不 end_turn」的盲区）。删除 legacy nearLimit reflection 路径：`reflection.triggerRound` 移除，`reflection_stop` 当前无触发路径。长任务不再「未评估即撞 `max_rounds_cap`」。
- **v0.8.0 (2026-09-21)**：recall 适配器和有界 transcript 取回退役；模型侧改为 note-first（`note_list` → `note_read`）。新增 request-view 工具结果 TTL 折叠、可重试的空 assistant 消息、CLI 工具白名单、纯 Node `grep` 工具和按语言输出指令。
- **v0.7.0 (2026-09-19)**：单轮聚合输出预算、折叠摘要锚点（路径/SHA/URL 机械保真，**issue #261127-19 已退役**）、CLI exec 截断改 head+tail、intercept 审计间隔 5→10 且 on_track 放行、stall 检测默认 `consecutive`、resume 轮号/轮预算拆分。
- **v0.6.0 (2026-09-18)**：ADR-015/ADR-016 破坏窗口收口——可重放概念（`rerunOf` 告知、重跑检测、auto-capture）与 `resourceStore` 端口删除；guard 改为核验结束信封的 `findings` 与全部归档输出比对；引擎标配 transcript 输出卫生（`toolOutputs`）；持久化失败通过 `unpersisted`/`completionErrors` 上报；陌生 run 选项抛错。详见 CHANGELOG 与 0.6.0 升级指南。
- 更早版本（v0.2.0 ~ v0.5.1）：见 [CHANGELOG.md](CHANGELOG.md)。

项目所描述的宿主迁移和 benchmark 工作仍在进行中，不能据此承诺未来的宿主或 sandbox 组件已经包含在本包中。

## 发布验证

仓库的发布流程在 `LLM_KIT_E2E=1` 时使用真实 relay E2E 测试：

```bash
LLM_KIT_E2E=1 node --test examples/*.test.mjs
```

测试需要已配置的模型。模型按 `slots.default.model`、`LLM_KIT_MODEL` 或 `ERIX_DEFAULT_MODEL` 的顺序解析；缺少配置时会失败，而不是静默选择其他模型。发布记录应标明实际使用的模型。

示例从 pi 的 `~/.pi/agent/models.json` 读 relay 配置，既不写死 provider 槽位名，也不写死模型名。provider 槽位按以下顺序解析：`LLM_KIT_RELAY_PROVIDER`（槽位名）、`LLM_KIT_RELAY_URL`（与 `baseUrl` 同源匹配，比较前规范化尾部斜杠）、`LLM_KIT_MODEL`（模型列表含该 id 的槽位），其次只有一个槽位时直接用它；否则运行失败并列出候选槽位及其 baseUrl 与模型列表。模型在 `LLM_KIT_MODEL` 设了时直接采用；否则取声明的 demo 偏好表里该槽位真正提供的第一项，交集为空则失败，而不是静默选择一个槽位并未声明的模型。

Notes 实验脚本同样按 `--model`、`ERIX_EXPERIMENT_MODEL` 或 `--config`/`~/.erix/config.json` 的顺序获取模型。它们提供成本预览；不带 `--yes` 时默认为 dry-run；默认 `--max-calls 40`；模型调用失败后立即停止，而不是切换模型。

## 基准验证（erix-bench / Terminal-Bench archive）

项目使用容器驱动和官方 grader，报告 Terminal-Bench archive 任务的无头 harness 结果，并比较 `--agent erix|pi`。完整的逐次运行报告维护在配套的 erix-bench 仓库中；下面的数字是 README 记录的结果，并不表示本仓库会自动运行这些任务。

### 通过任务（reward=1，按模型）

- `historical-model`：广泛任务集 **34 个通过**（`bn-fit-modify`、`break-filter-js-from-html`、`build-cython-ext`、`crack-7z-hash`、`fix-git`、`git-multibranch`、`prove-plus-comm`、`sqlite-db-truncate` 等）。
- `historical-model-2`（较新的困难任务与恢复样本）：**11 个通过**（`adaptive-rejection-sampler`、`chess-best-move`、`code-from-image`、`db-wal-recovery`、`fix-code-vulnerability`、`password-recovery` 等）。
- 同样本上的 `pi` 对照：**4 个通过**（`break-filter-js-from-html`、`build-cython-ext`、`build-pov-ray`、`distribution-search`）。

两个 `historical-model` 总数不可直接比较：前者运行次数更多、任务组合更广；后者更强调困难任务和恢复任务。逐任务明细见 erix-bench 仓库。

### 透明拦截与 judge 证据

记录于 2026-09 的 `erix main + PR #28/#29` 证据描述了在透明拦截、round judge、stall 修正和方向提示下运行的长期无头任务。Judge 决策写入 `erix-state/judge.log` 供审计：

| 任务 | 结果 | 报告的 judge 证据 |
|---|---|---|
| db-wal-recovery | reward=1 (88s；历史失败 721s) | `direction: off_track` 拦截将仅侦察路线转向修复 |
| adaptive-rejection-sampler | reward=1（12 轮；历史超时 901s） | 早期 judge 拦截阻止环境空转 |
| password-recovery | reward=1（187s，flash 首次运行） | **5 次 blocked** 决策阻止在没有完整密码时反复进行不完整提交 |
| fix-code-vulnerability | reward=1（123s，grader 6/6） | round judge 只在正向完成评估后允许 wrap-up |
| cancel-async-tasks | reward=1（117s） | Judge logging 和透明放行观察到一条正确路线 |
| circuit-fibsqrt | reward=0（64 个完整轮次） | 11 条真实拦截记录；报告将失败归因于模型能力，而非该机制 |

这些 benchmark 数字是项目历史证据，不是 API 保证。Judge 设计决策记录在 [ADR-011](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/011-judge-direction_cn.md)。

## 许可证

MIT © 2026 ErixWong（见 [LICENSE](LICENSE)）。

## 折叠替代物投递出口（`onFoldSummary`）

引擎折掉早期轮次时，会为「被折掉的内容」算出一份**确定性替代物**（范围句 + 工具足迹；它原先带的机械锚点索引已随 issue #261127-19 退役），落到轮记录就是 `record.foldedFacts`——默认 2 KiB 夹断，全程不走 LLM。要渲染「此段已折叠」横幅的宿主可以直接订阅，不必自己去轮询账本：`onFoldSummary?.({ ...foldedFacts, round })`（顶层选项或 `policy.onFoldSummary`）在**替代物定稿处**触发、**一次折叠一次**，且**没有文本时不调用**（不造空横幅）。`context.onFoldSummary` 自 issue #499 起**已退役**——引擎从来没读过它，现在它按未知 `context` 键如实报出（装配口路线一条 `context_unknown_option`），不再静默接受。钩子抛错走 `persistence_error`（`operation: "onFoldSummary"`、`fatal: false`），**绝不改写 run 的终局**；不传这个钩子时行为逐字不变。相关：#470（替代物既要落账也要能裁）、#462（续跑按折叠水位线用这份替代物裁正文）、#475（一个字都没写过的停机现在会补写终稿，已落 `CHANGELOG.md` 的 `## [Unreleased]`）、#476（残留口径：强制收尾的可确定性停机，仍开放）。口径正本在 `docs/host-consumer-contract_cn.md`。
