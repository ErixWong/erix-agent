# 需求文档 — erix-agent

> English version: [requirements.md](requirements.md)

本文档初稿于 2026-08-29，现已与 0.44.0 版本交付的实现、以及已合入 `main` 将随 0.45.0 发布的改动完成对照（见 `docs/host-upgrade-guide-0.45.0.md`）。
它描述的是库的实际范围与 API，而不是未经限定的未来计划清单。

## 1. 消费方背景与痛点

> 本文里的路径引用写作 `<仓名>:<那个仓里的路径>`——例如 `touwaka:lib/agent/`。前缀写的是这个路径**属于哪个仓**
> （口径见 `AGENTS_cn.md`）；**不带**前缀的就是本仓路径，必须能在本仓解到。

### app_container（`app_container:apps/worker/src/pi/` + `app_container:packages/context`）

> 这个宿主已与 `erix-station` 一起合并进后继项目 `fde-workshop`。`app_container` 检出仍在盘上、仍导入本包，
> 所以下面这些路径今天仍然可读；变的是这份工作归哪个项目，不是旧代码还在不在。

- 已有能力：wire 格式归一化（OpenAI 兼容响应 → 统一的 `tool_use`/`tool_result` 块；Anthropic 适配器已由 issue #926 撤回）、基于签名窗口比对的停滞检测、固定十轮硬窗口、`max_tokens` 续写，以及 idea 对话的骨架折叠（`chat_summary_json` 加 `foldedUpTo` 水位线）。
- 痛点：（1）硬窗口会静默丢弃早期轮次，因此一个 24 轮的开发任务可能丢失一半历史，模型可能重复已完成的工作；（2）provider 错误会使整个任务失败，导致 reaper 从头开始，浪费已经支付的 LLM 调用；（3）`pi_models.context_window_tokens` 已存储，却没有接入循环（`llm-context-budget.md` §7，“本周期不改”）；（4）骨架折叠输出没有确定性的大小约束，依赖 LLM 遵守预算，而不是将最终大小保持为代码不变量。

### touwaka（`touwaka:lib/agent/` + `touwaka:lib/context-organizer/`）

- 已有能力：基于预算的整组折叠与统计摘要（`history-compactor`、R19-1）、轮内快照重试（`round-state-snapshot`）、完成信号检测（R15）、相邻 assistant 合并（R16-3）、孤儿消息保护，以及面向对话负载的 Psyche 反思系统。
- 痛点：两套实现相互重复，却各自独立演进；压缩与重试方面的经验没有回流到共享运行时。

## 2. 目标与非目标

### 目标

1. 提供 OpenAI 兼容（`chat/completions`）适配器，支持流式与非流式调用、统一的规范内部块格式，以及通用错误分类。
2. 提供 `runToolLoop` 单任务生命周期：注入工具与执行器、`config.run.maxRounds`、可选的轮内 provider 重试、停滞检测、完成与无工具策略、`max_tokens` 续写、检查点/恢复、可选的反思/裁决治理，以及可观测事件。
3. 提供可插拔的上下文预算压缩：**内置策略名形态已由 issue #261127-12 删除**：`context.strategy` 只接受策略对象，不写即用引擎内置 `fold-llm`。折叠正文只由 LLM 写（issue #1289）：机械 `sliding-window` 策略、`budget-fit` 与最后关头的 `safeTruncateMessages` 兜底都随 issue 261201-07 删除，不会再静默降级成统计摘要。折叠的 durable 副本就是账本自己的 `messages` 行：issue #1281 起轮记录根本不再带 `foldedPayload` 归档副本（它是账本已有正文的逐字节重复；`record.foldedPayloadMeta`——#460 的有界归档计量——仍在写，因为有活读者），而请求视图可以使用 TTL 折叠。
4. 让配置与持久化处于适配器契约之后。包内交付 memory 与 JSONL-file 账本 store，以及 notes store；模型配置对宿主的公共入口是 `loadModelSlot` 与 `createProviderForSlot`（issue #929 把配置间接层的工厂从包入口摘掉，环境变量提供器随 0.31 破坏包退役）；数据库适配器仍保留在消费方项目中。
5. 保持零运行时依赖、纯 ESM、兼容 Node 22.5 及以上（`engines.node: ">=22.5"`），并可使用 `node --test` 测试。

库的边界止于单个 agent 任务的生命周期：启动、运行、停止、恢复，以及为该任务发出事件。多 agent 编排、裁决、任务队列和跨任务重试调度由宿主负责，并有意排除在本包之外。

### 非目标（永远不做）

- ❌ 不要让工具执行在核心循环中成为强制或隐式行为。宿主提供 `tools` 和 `executeTool`；可选的 `erix-agent/tools` 子路径包含参考助手和参考执行器，但宿主必须显式接入并治理它们。
- ❌ 不要把库运行时变成 agent 人格、skills、会话管理、TUI 或 MCP 框架。这些属于 CLI 或宿主职责，不属于 `src/` 运行时契约。
- ❌ 不要提供安全策略或安全边界（白名单、密钥脱敏策略、产物闸门或宿主隔离）。安全仍由宿主/运行环境负责。
- ❌ 不要选择数据库引擎，也不要拥有消费方项目的数据库 schema。消费方在自己的侧实现适配器契约。
- ❌ 不要成为“mini pi”。需要完整交互式 agent 的消费方应直接使用 pi 本身或其 SDK，而不是把本包继续扩展成一个完整 agent。
- ❌ 不要在当前交付的运行时中交付计划中的 `psyche` 压缩策略。它的上下文塑形理念仍是面向对话、属于未来的设计候选，不是当前实现。
- ❌ 不要把 OpenAI Responses API（`/v1/responses`）作为第三种协议接入，也包括跨轮携带 `reasoning` item。issue #189（2026-10-10）已裁定为**范围外**：`reasoning` item 的跨轮携带本质是宿主的多轮编排，落在本包单任务生命周期边界之外（见 §2「目标」一节的收尾段），因此它**不是** `docs/maintenance-policy.md`「技术替代触发条件」规则 1 里那个触发 AI SDK 迁移的「第三个非 OpenAI 兼容的原生协议」（该规则后同日追加的修订注已将其定义为**非 OpenAI 系厂商**的原生协议）。这是**范围决定，不是能力缺失**：宿主真要 OpenAI reasoning 模型的跨轮 reasoning item，走它自己的 relay 或适配器。

## 3. 功能需求

### FR-1 Provider 适配器

| # | 需求 | 状态与实现 |
|---|---|---|
| FR-1.1 | OpenAI 兼容（`chat/completions`）协议，支持流式与非流式 | **已交付。** `createOpenAIProvider` 暴露 `chat` 与 `chatStream`。**已撤回：Anthropic（`messages`）适配器与其协议助手**——issue #926 退役；走 Anthropic 的宿主自带 provider 对象。 |
| FR-1.2 | 将 wire 格式归一为一种内部块格式（`text` / `tool_use` / `tool_result`） | **已交付。** `src/messages/canonical.js` 还会在需要时保留 `raw`、图片和 reasoning 块。 |
| FR-1.3 | 通用错误类别：`timeout` / `rate_limited` / `auth` / `network` / `server`，并带有可重试标记 | **已交付。** `src/providers/errors.js` 提供 `KitError`、HTTP 分类、fetch 异常分类和 `retryable`；它还暴露显式的 `aborted`、`provider_config`、`invalid_messages` 及相关不可重试错误。 |
| FR-1.4 | 对于包含错误正文的 HTTP 2xx 响应，保留上游返回的错误正文，而不是报告误导性的 missing-choice 错误 | **已交付。** 包内唯一的 provider（`src/providers/openai.js`）会检查成功响应正文中的 provider 错误并保留上游消息；缺少 `choices` 的响应会包含有界的响应预览。（这条原本写「两个 provider」：Anthropic 适配器已由 issue #926 撤走。） |
| FR-1.5 | 将模型元数据（`contextWindowTokens` / `maxOutputTokens`）传入循环，使其能够推导压缩预算 | **已交付，并带有明确的输入契约。** Provider 工厂会返回这些元数据字段，`runToolLoop` 可从 `modelConfig`、`config.metadata.modelMetadata`、`config.metadata.model`、`provider` 或 `config.folding.context` 接收它们，并在两个值都可用时调用 `computeBudget`。任一值缺失时都不会推断预算。 |

### FR-2 工具循环（`runToolLoop`）

| # | 需求 | 状态与实现 |
|---|---|---|
| FR-2.1 | 宿主注入带标准 JSON Schema 定义的 `tools`，以及结构化的 `executeTool({ id, name, input, context, signal })` 回调；库不拥有执行策略 | **已交付。** `runToolLoop` 将 schema 传给 provider，并严格以一个结构化对象调用回调。 |
| FR-2.2 | 从轮内快照重试可重试的 provider 失败或存在但为空的 assistant 响应，默认重试两次，并以 1.5s 起步、上限 10s 的指数退避；重试耗尽后抛出 | **已交付。** 使用 `retry: {}` 时，`runToolLoop` 默认重试两次、基础延迟为 1.5s、上限为 10s，恢复轮内快照，并仅重试可重试失败。存在但为空的 assistant 响应会标记为可重试；CLI 默认值可由 `ERIX_RETRY_ATTEMPTS` 覆盖。工具执行本身不会自动重试。 |
| FR-2.3 | 通过滑动窗口比较工具签名检测停滞，先 nudge，只有在重复超限后才以 `termination.reason="stall"` 正常停止 | **已交付。** `config.run.stallDetection` 默认为四签名窗口且使用 `consecutive` 模式（`{ window: 4, mode: "consecutive" }`），也支持 `appear`，早期命中时发送 nudge，并在停滞连续命中达到三次上限后停止。 |
| FR-2.4 | 应用完成信号与无工具轮策略：有工具历史后，将没有完成信号的响应视为过渡文本并继续；默认连续三轮无工具后强制终止；合并相邻 assistant 消息以避免 400 | **已交付，并提供显式开关。** `completion` 默认为 `{ signals: [], maxNoToolRounds: 3 }`；收尾 JSON 协议支持 `done: false` 继续和 `done: true` 完成，`normalizeMessages` 会合并相邻 assistant 消息。`completion: false` 会为对话式宿主禁用无工具策略。 |
| FR-2.5 | 继续被 `max_tokens` 截断的响应 | **已交付，并带有上限。** 循环最多续写三次，达到上限后报告 `termination.reason="continuation_exhausted"`。这个上限是**引擎内部默认值**（`src/loop/orchestrator.js` 里的 `maxTokenContinuations = 3`），不是宿主旋钮：issue #229 退役了 `config.run.maxTokenContinuations` 这一叶，写它会被名字闸门拒掉。 |
| FR-2.6 | 每次 LLM 调用前执行压缩检查，并将压缩事件纳入返回的统计信息 | **在配置预算或策略时已交付。** 循环会在每轮请求前检查，并在请求超出预算时于续写前再次检查；返回的 `compactionStats` 包含压缩结果和 token 数量。 |

### FR-3 上下文压缩

| # | 需求 | 状态与实现 |
|---|---|---|
| FR-3.1 | `budget = contextWindowTokens − maxOutputTokens − max(2000, 10% of the window) − toolDefinitionTokens` | **已交付。** `src/compact/budget.js` 的 `computeBudget({ contextWindowTokens, maxOutputTokens, toolDefinitionTokens })` 实现该公式，并拒绝无效或非正预算。第三项 `toolDefinitionTokens`——序列化工具定义的估算开销——由 issue #892 加入，默认 `0`，因此不带工具面的调用者拿到的仍是 #892 之前的数字。 |
| FR-3.2 | 按每个 CJK 字符 1.5 tokens、每个非 CJK token 3.5 个字符估算 token，再加 15% 余量；保持保守，并使系数可配置 | **已交付，并增加了额外计费。** `estimateTokens` 使用这些默认值和可配置系数，消息估算还会在适用时加入每条消息开销以及图片、reasoning、raw-block、工具名和工具输入成本。 |
| FR-3.3 | 折叠整组：一轮是一个 assistant 消息及其紧随的工具结果消息，遵循各协议的配对规则；永不折叠 system header 或首个 user 消息 | **由压缩策略交付。** `validateMessages` 和 `groupIntoRounds` 强制相邻工具配对，策略会保留头部直到首个真实 user 消息。`protectedMessage` 已由 issue #898 退役，没有任何消息是例外。最后关头的安全截断**已经没了**：issue 261201-07 把 `safeTruncateMessages` 连同策略之后的预算兜底一起删除，因为裁完却不进 `foldedPayload` 的视图是在静默丢内容。整轮折叠与（必要时）最新轮切分仍超预算时，请求原样发出，由 provider 报 `context_window_exceeded`；产品路径里不再有任何消息级截断。 |
| FR-3.4 | 提供策略演进 `sliding-window` → `fold-statistical` → `fold-llm`（可选 summarizer）。**自 issue #261127-12 起不再有任何可选名字（名字形态已删；不写 `context.strategy` 即用引擎内置 `fold-llm`）**；机械策略已不存在（issue #1289 把机械折叠移出产品路径，issue 261201-07 删掉 `sliding-window` 策略及其预算兜底），不再是选项；将 Psyche 定义为独立的、面向对话的上下文塑形理念，而不是第四种已交付策略 | **`fold-llm` 是唯一已交付的策略；Psyche 已明确拆分。** 包入口只导出 `createFoldLlmStrategy` 这一个策略工厂（**261130-02** 退役了 `createFoldStatisticalStrategy`，而 `createSlidingWindowStrategy` 在 `src/` 里已不存在——`src/compact/fold-statistical.js` 留下的统计 helper 只服务折叠摘要形状与测试夹具，产品侧零调用者），且自 issue #261127-12 起 `context.strategy` **只接受策略对象**（名字形态与旧名 `"sliding-window" | "fold-statistical" | "fold-llm"` 已删，字符串——含曾经的 `"fold-llm"`——启动期抛错；对象形式行为逐字不变）。**不写策略即用引擎内置 `fold-llm`。**`fold-llm` 不再需要宿主自写胶水：不写策略时引擎会注入一个复用本 run 主力 provider 的默认 summarizer（`src/compact/provider-summarizer.js`），手动注入 summarizer 的对象形式保留为覆盖通道；CLI 不再暴露策略选择（`--compaction` / `slots.default.compaction` 已由 #926 退役），只是省略策略让引擎内置 `fold-llm` 生效。`src/` 中不存在 `psyche` 策略；`src/reflection/` 是独立的 judge/governor/wrap-up/L0 治理层，而非压缩策略。 |
| FR-3.5 | 通过在代码中修剪字段，而不是信任 LLM，强制限制 LLM 生成摘要的确定性大小 | **`fold-llm` 已交付（含引擎自带的默认 summarizer）；不适用于未交付的 Psyche 策略。** `src/compact/enforce-size.js` 应用字段优先级，`src/compact/fold-llm.js` 通过确定性回退截断强制执行 `maxSummaryTokens`——无论 summarizer 是宿主注入的还是引擎提供的（issue #167），同一上限都生效；且默认 summarizer 的摘要 usage 会计入 run 总账；自 issue #661 起摘要器失败是**终局错误**（`summarizer_failed`，run 以 failed 结束、CLI 退出码 5），不再降级成统计摘要。已经没有任何零 LLM 的替代项可选：issue #1289 起折叠正文只由 LLM 写，策略名不可选（issue #261127-12），也不再导出机械策略工厂，所以摘要器失败是终局而不是降级。 |
| FR-3.6 | 跟踪折叠轮次，并让被折正文在 `TranscriptStore` 里保持 durable；将请求视图折叠与 checkpoint 数据分离 | **已交付。** `runToolLoop` 跟踪折叠范围（`foldedRoundRange` / `foldedRounds`），并把续跑需要的折叠事实写进轮记录（`record.foldedSummary`、`record.foldedPayloadMeta`）。被折正文本身**不再复制进轮记录**：issue #1281 停写 `textPreview` / `l0facts` / `foldedPayload`，因为三者都是从 durable 账本已持有的内容可重算的副本——被折轮次的正文作为自己的 `messages` 行落盘（issue #1270），`load()` 再把它折回轮载体，所以 `recall_read` 从账本逐字取回，而不是从一份归档副本取。这一刀同时退役 #460 的「宿主拒收超大轮记录时剥掉有界归档重试」兜底（`foldedPayloadMeta.rejectedByHost` 永不再置位），而内存里的 `result.foldedPayload` 仍是策略契约通道，`onAfterFold` / `recoveryHint` / stub 解析照旧读它。工具结果 TTL 折叠只作用于请求视图：旧且大的结果替换为导航摘要/JSON 骨架占位符，而 checkpoint 保留全文。预警轮给模型在折叠前提炼笔记的机会。 |

### FR-4 配置与持久化适配器

| # | 需求 | 状态与实现 |
|---|---|---|
| FR-4.1 | `ModelConfigProvider` 契约，提供 static 和 JSON-file 实现；`apiKey` 可间接引用环境变量或文件 | **已交付，但实现为 duck-typed 的 `resolve(slot)` 契约，而非类或正式接口——且不导出任何工厂。** issue #929 起包入口**不再**导出配置工厂：`createStaticModelConfigProvider`、`createJsonFileModelConfigProvider`、`createModelConfigResolver`、`resolveApiKey` 与 `CONFIG_LEAF_BINDING` 都从 `.` 摘掉（模块留在原处，`bin/` 按模块路径直引）。已发布的配置路径是 `loadModelSlot` → `createProviderForSlot`，或把 `endpoint` / `apiKey` / `model` 直接喂给 `createOpenAIProvider`。从环境变量读配置的宿主自己实现同一个 `resolve(slot)` 形状（环境变量工厂随 0.31 破坏包退役）；`apiKey` / `apiKeyEnv` / `apiKeyFile` 间接引用在 `src/config/api-key.js` 里实现，依次解析直接值、环境变量与文件。 |
| FR-4.2 | `TranscriptStore` 契约，提供 memory 和 JSONL-file 实现，包括崩溃恢复 | **已交付。** `createMemoryTranscriptStore` 和 `createFileTranscriptStore` 实现**六个必需方法**（`appendRound`、`load`、`appendEvent`、`loadEvents`、`appendMessage`、`loadMessages`——issue #1261 把 events 成对、issue #1270 把 messages 成对从可选能力升为必需面），外加可选的 folds 与 recovery-row 方法；run-state 快照方法已在 issue #1261 删除。file store 会修复或隔离损坏的末尾 JSONL 片段，`runToolLoop({ store, runId, resume: true })` 会恢复 transcript 与 recovery rows，并从账本加事件行重算 run state（事件通道读不到时用 `run_state_events_unreadable` 拒绝续跑）。恰好一次的副作用仍由宿主负责。 |

### FR-5 工具体系

| # | 需求 | 状态与实现 |
|---|---|---|
| FR-5.1 | 定义标准工具 schema；由适配器负责协议序列化；执行保留在宿主 | **已交付。** `ToolSchema` 使用 `inputSchema`；`canonicalToolsToOpenAI` 为 provider 序列化它，而 `executeTool` 仍是循环注入的执行边界。 |
| FR-5.2 | 提供可选的 `erix-agent/tools` 子路径，其中包含工具注册表和工具 provider | **已交付。** `package.json` 将 `./tools` 导出到 `src/tools/index.js`，后者导出工具注册表（以及文件工具、notes、技能 loader 与 `delegation/*` 那一组）。这些功能均为可选，不会自动安装为循环工具；不再包含路径牢笼或文件工具助手。 |
| FR-5.3 | 让工具定义可插拔（`static` / `json-file` / `composite`，DB 在消费方项目中）；让执行器注册表归代码所有，并在不匹配时 fail closed | **注册表已交付；可插拔 provider 工厂已退役。** `src/tools/registry.js` 将执行器保存在代码所有的 map 中，校验输入，合并 provider schema 覆盖项，并在 provider 指定不可用执行器时抛出 `tool_unknown_executor`。三个 provider 工厂（`static` / `json-file` / `composite`）随 0.31 bundle 退役：`ToolProvider` 现在是一个由宿主自建的 duck-typed `{ listTools(sel) }` 对象（见 `docs/architecture.md` §3.6）。`src/tools/providers.js` 已在 #1163 删除——它早已不在发布面上（`src/tools/index.js` 与包根从未重新导出它），所以宿主不得依赖它。未包含 DB provider。 |

## 4. 分期与实现状态

下面将原始分期计划与 package 版本 0.44.0 中已有的内容对齐，另含已合入、将随 0.45.0 发布的改动（`docs/host-upgrade-guide-0.45.0.md`）。
每一行写的是**那个版本**交付的东西；后来撤走的机制在上面的 FR 表与 `CHANGELOG.md` 里更正，不改写历史行。
“已交付”描述仓库代码；消费方迁移和真实 provider
基准运行仍属于外部验收工作。

| 版本 | 范围 | 验收/状态 |
|---|---|---|
| **v0.0 — 已交付** | MVP 垂直切片：OpenAI 非流式 provider、规范消息、token 估算、最小 `runToolLoop`（`maxRounds`——0.28 之前的扁平拼写，之后是 `config.run.maxRounds`；`executeTool`、停滞检测）、memory store，以及由 demo 负责执行的 `examples/exec-demo.js` | 仓库包含 mock-fetch 测试套件和 exec demo。针对本地 relay 的真实 LLM 运行属于外部检查，不由本文档断言。 |
| **v0.1 — 已交付** | 完整 provider 层（Anthropic 加流式）、`src/messages/`、tokens、FR-1/2 所代表的循环能力、`sliding-window`、`fold-statistical`、memory store，以及 static/environment 配置 | 库的表面能力已存在，并由仓库测试覆盖。完整的 `app_container` 迁移和 24 轮行为对比属于消费方验收标准，并非此处已验证的交付事实。 |
| **v0.2 — 已交付** | JSONL file store、JSON-file 配置、注入 summarizer 的 `fold-llm`，以及可选的 `erix-agent/tools` 导出：registry 和 tool providers | store 和循环已实现崩溃修复/恢复与折叠载荷持久化。宿主仍自行决定是否使用参考工具。 |
| **v0.3.x–v0.4.x — 已交付** | 检查点/恢复强化，以及 `src/reflection/` 中的可选反思层：governor 决策、L0 facts、收尾解析/归一化、轮次 judge、透明工具拦截、方向提示与核验钩子（issue #1338 之后是交付物闸门——`finalGuard` 钩子已删除） | 循环通过 `reflection`、`onJudge`、交付物闸门（宿主声明的判据；issue #1338 删掉了 `finalGuard` 钩子）以及返回的终止/验证数据暴露这些行为。当 `maxRounds >= 16` 时，反思会自动启用，除非显式禁用。 |
| **v0.5.0–v0.7.x — 已被取代** | 早期档案/取回实验、确定性运行状态、折叠导航记录和可安全恢复的状态持久化 | 发布历史记录了这些变化；当前公共表面是 0.8.0 引入的 note-first 工作流与请求视图 TTL 折叠。 |
| **v0.8.0 — 已交付** | Note-first 取回（`note_list` → `note_read`）、请求视图工具结果 TTL 折叠、可重试的空 assistant 响应、CLI `--tools` 能力白名单、纯 Node `grep` 工具、按语言的 system-prompt 指令以及更高效的 judge/最终轮次行为 | `ERIX_TOOL_RESULT_TTL` 默认 `2`（`0` 关闭折叠），`ERIX_TOOL_RESULT_FOLD_MIN_TOKENS` 默认 `4000`，`ERIX_RETRY_ATTEMPTS` 覆盖 CLI 重试次数。拦截预算为 6,000 token，round judge 输出上限为 1,024 且不启用 reasoning，保留原始 judge 输出，最终预算轮次不发送工具。 |
| **v0.9.0–v0.44.0 — 当前** | 扩轮决策归 judge |
|  | notes 迁到宿主侧 `NotesStore`，统一保留期旋钮 |
|  | run snapshot 更名；`TranscriptStore` 能力分级 |
|  | run-state 终态通道 |
|  | 终态记录：**已移除**（issue #1261） |
|  | 工具 `replay` 声明与 `config.run.replayPolicy` |
|  | 可选 partial 落盘；transcript 真值宿主接口 |
|  | `projectTranscriptForDisplay` / `appendUserTurn` |
|  | 可执行契约示例；包根 `.d.ts` 类型面 |
|  | `erix-agent/tools` 的 `.d.ts`；文档/打包检查 |
|  |  | 公共表面见 `README.md` 与 `docs/host-consumer-contract.md` |
|  |  | 由 `node --test` 和 `erix-agent/contract-tests` 锁定 |
|  |  | 版本发布记录在 `CHANGELOG.md` |
|  |  | 消费方迁移仍由宿主验收。 |
| **v1.0 候选 — 未交付** | touwaka 迁移，初步仅限 token 工具和 history compactor，完整 `AgentLoop` 迁移留作单独决策 | 本仓库在当前发布版本不包含 touwaka 迁移。消费方回归和行为检查必须由宿主项目运行。 |
| **v2 候选 — 延后** | 面向上下文塑形理念的冷循环蒸馏加 L3 fact 注入，以及未来 provider 层重新评估认为合理时的原生 Gemini 支持 | 当前发布版本的 `src/` 中没有 `psyche` 或 Gemini-native provider。这仍是单独划定范围的工作。 |

## 5. 非功能需求

- `examples/` 是一等集成界面。仓库当前包含 exec demo、memory benchmark 和 provenance reproduction 覆盖；未来消费方应能够按照可运行示例操作，而缺少某个里程碑专属的对话或审计 demo 不能被当作已实现能力。参考 demo 将执行保留在消费方一侧。
- 存储演进顺序是先 memory，再 JSONL file，使完整生命周期只依赖文件系统即可运行。未交付 MariaDB 或其他数据库适配器；消费方项目根据自身 schema 和基础设施实现 `TranscriptStore` 与 `ModelConfigProvider`。
- 没有运行时依赖；测试只用内置的 `node --test` runner。有一个 `prepack` 构建步骤（`prepack` 跑 `scripts/build-types.mjs` 生成随包发布的 `.d.ts` 声明），且只有这个构建带开发依赖（`typescript` 与 `@types/node`，issue #213）；运行时本身不导入任何东西。
- 仓库文件不得包含 key 或 token。配置适配器将 `apiKeyEnv` 和 `apiKeyFile` 间接引用视为一等机制；直接的 `apiKey` 值可以作为配置输入接受，但不得提交。
- 压缩、TTL 折叠、重试、协议适配、检查点/恢复、反思和 notes 行为均由 `node --test` 测试锁定，provider 测试使用 mock `fetch`。外部消费方迁移和真实 relay 行为需要各自的测试。
- 通过公开 npm package `erix-agent` 分发。

## 6. 风险

| 风险 | 缓解措施 |
|---|---|
| 抽象泄漏：规范化隐藏了协议特有功能 | provider 和消息适配器保留 `raw` 逃生舱块；provider 特有的 payload 选项仍可通过适配器层使用。 |
| Touwaka 迁移回归：其 `AgentLoop` 包含 R15/R16/R19 生产修复 | 将 touwaka 迁移排除在当前发布版本的声明之外；先迁移纯工具层，再将完整循环作为单独决策，并配合宿主侧回归测试。 |
| 单维护者项目的发布摩擦 | 使用语义化版本和 changelog；消费方锁定版本并有意升级。 |
| 消费方因即时收益抵不过集成成本而推迟迁移 | 将消费方迁移作为宿主项目的明确里程碑。本库不只是工具包，但不能声称本仓库中不存在的迁移已经完成。 |
| 上游 API 吸收上下文编辑或服务端循环能力 | 将价值主张锚定在这些服务不可用的自托管 relay 和开放模型上；如果这一前提改变，重新评估项目边界。 |
| 压缩演进变成多级承诺，但实际只交付一级 | 不要描述 `psyche` 已交付。产品路径已经是 `fold-llm` 唯一（issue #1289 退役机械折叠、issue 261201-07 退役预算兜底），剩下的只是延后的上下文塑形设计：单独评估它，不跳过实证门槛。 |
