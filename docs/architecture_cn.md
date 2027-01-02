# 架构与接口契约 — erix-agent

> English version: [architecture.md](architecture.md)

## 1. 数据流概览

```text
调用方                         erix-agent                         LLM API
  |                               |                                  |
  |  system / 初始消息             |                                  |
  |  tools / executeTool          |                                  |
  |  provider / TranscriptStore   |                                  |
  |-------------- runToolLoop --->|                                  |
  |                               |-- 每轮前 compact                 |
  |                               |-- provider.chat 或 chatStream -->|
  |                               |<-- 规范响应 ---------------------|
  |                               |-- tool_use -> executeTool ------>| 调用方代码
  |                               |<-- tool_result ------------------|
  |                               |-- completion / stall / judge     |
  |                               |-- 轮次归档                       |
  |<------------- 结果 -----------|                                  |
```

运行时拥有一个任务生命周期：启动、执行、停止、恢复和发出事件。工具实现、持久化及模型传输仍是显式注入点。
`provider` 执行模型 I/O，提供时由 `store` 执行持久化，`executeTool` 是宿主的工具边界；循环本身不会发现或实现工具。

CLI 可以在工具执行周围加入自己的产出归档行为。这属于库契约之外的机制，不由 `runToolLoop` 执行。

## 2. 规范消息模型

运行时使用一种内部块格式。OpenAI 兼容适配器负责与 wire 表示相互转换；说别的协议的宿主自带 provider 对象，
转换在库外完成。

```js
/**
 * @typedef {(
 *   {type:"text", text:string} |
 *   {type:"image", url?:string, base64?:string, mediaType?:string, [key:string]:any} |
 *   {type:"reasoning", text:string, [key:string]:any} |
 *   {type:"tool_use", id:string, name:string, input:object, [key:string]:any} |
 *   {type:"tool_result", tool_use_id:string, content:string, is_error?:boolean, [key:string]:any} |
 *   {type:"raw", protocol:string, payload:any}
 * )} Block
 *
 * @typedef {Object} CanonicalMessage
 * @property {"system"|"user"|"assistant"} role
 * @property {string|Block[]} content
 *
 * @typedef {Object} ToolSchema
 * @property {string} name
 * @property {string} [description]
 * @property {object} inputSchema
 *
 * @typedef {Object} ChatResponse
 * @property {Block[]} content
 * @property {string} stopReason
 * @property {{input_tokens?:number, output_tokens?:number, cacheRead?:number, cacheWrite?:number}} [usage]
 */
```

`validateMessages` 强制执行规范消息规则：

- 角色仅限 `system`、`user` 和 `assistant`；system 消息必须位于会话消息之前。
- `tool_use` 块仅可出现在 `assistant` 消息中，`tool_result` 块仅可出现在 `user` 消息中。
- 包含工具调用的 assistant 消息后必须紧跟包含匹配工具结果的 user 消息。工具使用 ID 必须非空、在 assistant 消息内唯一，并且与结果 ID 匹配。

`groupIntoRounds` 将 system 消息和首个真实 user 消息视为不可变头部。包含工具调用的轮次由 assistant 消息及其紧随其后的 user 工具结果消息组成；其他每条消息都是一个单消息轮次。此分组会在协议特定序列化之前应用于规范消息。

## 3. 核心接口

### 3.1 提供器

该包导出分离的提供器工厂。不存在 `src/providers/index.js`，也不导出通用的 `createProvider` 工厂。

```js
/**
 * @typedef {Object} LlmProvider
 * @property {(req: object) => Promise<ChatResponse>} chat
 * @property {(req: object) => Promise<ChatResponse>} chatStream
 * @property {string} model
 * @property {"openai"} protocol —— 树内工厂只发 `"openai"`；其它值（如 `"anthropic"`）
 *   来自宿主自带的 provider，或属历史（#926）
 */

createOpenAIProvider({
  endpoint,
  apiKey,
  model,
  model_name,
  fetchImpl = fetch,
  transport,
  protocol = "openai",
  timeoutMs,
  timeout,
  requestTimeoutMs,
  firstByteTimeoutMs,
  streamIdleTimeoutMs,
  streamTotalTimeoutMs,
  timeouts,
  clock,
  maxTokens,
  maxOutputTokens,
  temperature,
  topP,
  thinking,
  reasoning,
  reasoning_effort,
  enable_thinking,
  chat_template_kwargs,
  providerOptions,
  frequency_penalty,
  presence_penalty,
  response_format,
  model_type,
  supports_reasoning,
  thinking_format
}) => LlmProvider

```

**`createOpenAIProvider` 是本包唯一随包发布的 provider。** 库只说一种线协议（OpenAI 兼容 `chat/completions`）：对别的协议不做任何转换、载荷塑形或参数策略。说别的协议的宿主自己构造鸭子类型的 `{ protocol, model, chat, chatStream }` 对象，在**自己那一侧**转成规范消息——引擎只调 `provider.chat()` / `chatStream()`，从不看 `protocol`。

实际工厂还接受 snake-case 超时别名，以及 `src/providers/openai.js` 实现的提供器专用 reasoning/payload 字段。`model_name` 是 `model` 的别名；`protocol` 默认为 `"openai"`。`endpoint`、`apiKey` 和所选模型必须是非空字符串。默认请求超时为 `120000` ms。未显式设置分阶段参数时，流式传输使用 `120000` ms 首字节超时、`120000` ms 空闲超时和 `300000` ms 总超时。旧版 `timeout`/`timeoutMs` 设置仍是覆盖整个请求的截止时间。

`chatStream` 会发出请求中提供的可选 `onDelta`、`onReasoningDelta`、`onToolCall`、`onUsage` 和 `onEvent` 回调。OpenAI 兼容适配器使用 chat/completions 序列化和 SSE 解析，返回规范形态的 `ChatResponse`。

提供器失败表示为 `KitError`。HTTP 状态分类将 408 映射为 `timeout`，429 映射为 `rate_limited`，401/403 映射为 `auth`，5xx 映射为 `server`，400/422 映射为 `invalid_request`，404 映射为 `not_found`，409 映射为 `conflict`（issue #179；三个新增 code 与它们所取代的 `unknown` 一样不可重试），其余状态映射为 `unknown`。Fetch 和 abort 失败分别分类，错误中还带有可用的 `retryable` 以及 status、phase 和 elapsed-time 元数据。

### 3.2 `runToolLoop`

`runToolLoop` 是单任务生命周期入口。当前选项表面分为**三站**，拼写由站决定：

- **能力面**与永久的**顶层面**键（行为载体、身份容器、工具清单）留在顶层；
- 每个**数据**旋钮都在 `config` 命名空间下——`config.input.*`、`config.run.*`、
  `config.tuning.*`、`config.timing.*`、`config.folding.*`、`config.guard.*`、
  `config.metadata.*`；
- 0.28 之前的草稿展示的**扁平**拼写已**退役**（`system`、`timeoutMs`、`toolResultTtl`、
  `initialMessages`、`context` …）：这些扁平拼写被名称闸口当场拒，判词点名规范之家，例如
  `unknown runToolLoop option: "timeoutMs" (its canonical home is
  config.timing.timeoutMs; the flat spelling is rejected)`。

权威对照表（哪个叶子在哪一组、每个扁平键在哪一版退役）在
`docs/host-consumer-contract.md`。

```js
runToolLoop({
  // 能力面 + 永久顶层面键（不是数据——一字未改）
  provider,
  tools = [],
  executeTool,
  store,
  todoStateProvider,
  semanticStateProvider,
  modelConfig,
  session,
  runState,
  signal,
  onRound,
  onJudge,
  onToolResult,
  onPersistenceError,
  onObserverError,
  onDelta,
  onReasoningDelta,
  onToolCall,
  onUsage,
  onEvent,
  // 配置面：只装数据（这棵子树必须过 JSON round-trip）
  config: {
    input: {
      system,
      wrapup = true,
      initialUserMessage,
      messages,          // 叶子；扁平 `initialMessages` 已退役
    },
    run: {
      maxRounds = 8,
      reflection,
      stallDetection = { window: 4 },
      completion = { signals: [], maxNoToolRounds: 3 },
      // maxTokenContinuations / writeToolNames / writeToolPathKeys 不是叶子：它们是引擎内部默认值
      // （3 / ["writeFile","edit"] / ["path","file_path"]），issue #229 已退役曾暴露它们的三个 config.run 叶子。
      runId,
      resume = false,
      stream = false,
    },
    tuning: { maxTokens, temperature, topP },
    timing: { timeoutMs, deadlineMs, retry = false },
    folding: { context, toolResultTtl = 2, toolResultFoldMinTokens = 4000 },
    guard: { deliverablesTimeoutMs = 30000 },
    metadata: { modelMetadata, model, expert, user, task, requestId, toolContext },
  },
}) => Promise<{
  finalText,
  messages,
  transcript,
  rounds,
  truncated,
  termination,
  verification,
  runState?,
  usage,
  compactionStats,
}>
```

`config.input.messages` 优先于 `config.input.initialUserMessage`。当
`config.run.resume: true` 时，`restoreResume`（`src/loop/resume-manager.js`）从
`config.run.runId` 对应的 transcript 账本、持久化的 run-state 记录与 recovery
rows 重建循环状态，使用持久化的消息及轮次状态，而不是初始消息；它不读取 run
snapshot。

流式 assistant 正文不再有按间隔节流的持久化：issue #1250 删掉了那条通道（`config.run.partialPersistence`
叶子、半截正文 recovery event、编排器里的定时器，以及 `<runId>.partial.jsonl` 侧车）。
因此 crash 会丢掉进行中那一轮的 assistant 正文，续跑时重新生成该轮；崩溃**现场**仍从账本重建
（未结清的 `tool_use` 加上未入账的 tool-result recovery row），所以工具副作用不会被重跑。
`config.run.stream` 现在只是一枚普通布尔叶子，不再挂着任何前置条件。

`executeTool` 支持以下任一形式：

```js
(name, input) => Promise<string>
({ id, name, input, context, signal }) =>
  Promise<string|{content:any, metadata?:object, success?:boolean}|Error>
```

结构化形式会接收合并后的 `toolContext`，以及 `expert`、`user`、`task`、`session` 和 `requestId` 值。结构化结果使用 `data` 作为工具结果内容；循环会添加执行元数据，并将失败结果转换为带有 `is_error` 的规范 `tool_result` 块。

`writeToolNames`（`["writeFile", "edit"]`）与 `writeToolPathKeys`（`["path", "file_path"]`）是**引擎内部默认值，不是宿主旋钮**（issue #229 退役了 `config.run.writeToolNames` / `config.run.writeToolPathKeys` 两个叶子：没有任何宿主传入过）。它们**不只是** judge 用的：同一对默认值还喂引擎自己的台账——`rawWritePaths`（`fileWrites` 台账，issue #388/#711）与 `buildTimeline`（resume 时重建时间线，`src/loop/resume-manager.js`）。引擎不会从工具名推断写工具；对这些写工具，路径按上述顺序取第一个非空字符串。

#### 完成、重试与终止

- `config.timing.retry` 是选择启用的。`false` 或省略表示不重试提供器。使用对象时，`attempts` 默认为初始调用之后重试 `2` 次，`backoffBaseMs` 默认为 `1500`，`backoffMaxMs` 默认为 `10000`，`sleepImpl` 默认为循环中支持 abort 的 sleeper。仅标记为 `retryable` 的错误会重试。
- 存在但没有文本、工具调用或 reasoning block 的 assistant 消息会被标记为可重试。`config.timing.retry: {}` 因此会在初始调用后默认重试两次；CLI 读取 `ERIX_RETRY_ATTEMPTS`（默认 `2`）使用同一策略。
- `config.run.completion` 默认为 `{ signals: [], maxNoToolRounds: 3 }`。完成信号可以停止无工具响应；工具使用后，无工具连续轮次在达到 `maxNoToolRounds` 时停止。`config.run.completion: false` 会禁用此策略。
- `config.run.stallDetection` 默认为 `{ window: 4, mode: "consecutive" }`：整个窗口内必须是同一个工具签名。传 `{ mode: "appear" }` 表示窗口内出现过同一签名即判停滞，传 `false` 会禁用检测。除非选项显式为 `false`，否则 `ERIX_STALL_MODE` 可以提供该模式。
- `maxTokenContinuations` 是**引擎内部默认值** `3`（issue #229 退役了 `config.run.maxTokenContinuations` 叶子：没有任何宿主传入过，它本来只是被误暴露成旋钮的内部默认值）。因此，以 `stopReason === "max_tokens"` 结束的响应可以在同一轮中最多接收三次续接调用。
- `config.run.maxRounds` 默认为 `8`，且必须是正的安全整数。正常终止原因包括 `end_turn`、`no_tool`、`stall`、`max_rounds_cap`、`judge_done` 和 `continuation_exhausted`；中止和未捕获失败使用 `aborted` 和 `failed`。

启用时，`config.input.wrapup` 会追加要求以下 JSON 形状的回合结束指令：

```json
{"done":true,"summary":"任务摘要","output":"给用户的最终结果"}
```

解析器要求 `done` 是对象自身的布尔属性。`done: true` 会使响应完成，并用 `output` 或 `summary` 替换 `finalText`；`done: false` 会继续循环。`config.input.wrapup: false` 或 `ERIX_NO_WRAPUP_INSTRUCTION=1` 会一并禁用指令注入、JSON 解析、`finalText` 替换和收尾规范化。可选规范化由 `ERIX_WRAPUP_NORMALIZE=1` 或 `config.run.reflection.wrapupNormalize === true` 启用。

**交付物闸门**是引擎的终局核验。issue #1338 删掉了原本坐在这里的宿主 `finalGuard` 来源核验回调，连同它的 `accept` / `skip` / `revise` 裁决、重试预算与 `findings` 比对：

```js
deliverables: [
  { name: "report-exists", check: (facts) => existsSync(path.join(facts.cwd, "report.md")) },
  … 至多 20 条、名字非空且唯一 …
]
```

`config.guard` 现在只有一个叶子：`deliverablesTimeoutMs`（issue #1338 从 `finalGuardTimeoutMs` 改名而来；取值与默认值 `30000` 不变，非正值或非有限值回落到默认值），而 `finalGuardMaxRetries` 随 revise 循环一起删除。闸门在终局判定处运行，覆盖 `end_turn`、`no_tool`、`judge_done`、`max_rounds_cap`、`stall`、`continuation_exhausted` 这些停机路径，中止优先于它。判据全过产生 `verification.status === "verified"`。任一条判据没过——包括抛错、返回非法结果、或跑过超时的那条——产生 `"unverified"`，`verification.reason === "deliverables_failed"`；只有停机是预算类停机（`max_rounds_cap` / `stall` / `continuation_exhausted`）时 `termination.reason` 才会变成 `deliverables_unverified`，其余停机保留自己的 reason。一条判据都不声明产生 `"skipped"`，原因 `"no_checks"`：什么都没查，这不是「答案对」的主张。停机是 `judge_done`、`max_rounds_cap` 或 `continuation_exhausted` 时，没过的判据会先换来**一轮**补齐轮，裁决才落地。

结果形状为：

```js
{
  finalText,
  messages,
  transcript,
  rounds,
  truncated,
  termination: { reason, detail?, forcedFinal? },
  verification: {
    // issue #1338：guard 时代的第四档 `"error"` 已删（抛错/挂住的判据记成「那条没过」⇒ `unverified`）。
    status: "verified" | "unverified" | "skipped",
    reason?,
    detail?,
    metrics: {
      // issue #1338：guard 时代的键（`verified` / `skipped` / `revised` / `unverified` /
      // `guard_error`）已删——它们与 `status` 是同一条事实的第二把尺。剩下的键只做可观测性：
      deliverables_checked, deliverables_failed,   // 只在声明了判据时存在
      deliverable_gap_rounds,                      // 只在真的补过一轮时存在
    }
  },
  runState?,
  usage: { input_tokens, output_tokens, cacheRead?, cacheWrite? },
  compactionStats: [{
    compacted,
    foldedRounds,
    tokensBefore,
    tokensAfter
  }]
}
```

`transcript` 是当前的内存中消息快照。已配置的 `TranscriptStore` 是持久化/归档接口，与该返回值分离。

#### 反思与 judge 治理

如果省略 `config.run.reflection`、`config.run.maxRounds >= 16` 且 `ERIX_NO_REFLECTION` 不为 `1`，循环会自动启用 `{ enabled: true }`。`config.run.reflection: false` 会禁用它；`config.run.reflection: true` 会使用以下默认值启用它。对象可以配置：

```js
config: { run: { reflection: {
  enabled,
  roundJudge = true,
  judgeIntercept = true,
  judgeIntervalRound = 10,
  judgeInterceptTimeoutMs = 30000,
  judgeFailureLimit = 3,
  extensionStep = Math.max(8, Math.floor(config.run.maxRounds * 0.5)),
  maxRoundsCap = Math.max(config.run.maxRounds, 256),
  // issue #1219：缺省值是**派生**的，不再固定 2——它就是 maxRoundsCap 真能容纳的扩轮次数
  // （扩不扩由 judge 说了算；次数闸不再是独立的成本闸，它只到 cap 为止）。
  maxExtensions = maxRoundsCap > config.run.maxRounds
    ? Math.max(1, Math.ceil((maxRoundsCap - config.run.maxRounds) / extensionStep))
    : 1, // 显式传入（含 0）始终优先
  wrapupNormalize,
  judge: { provider }, // `evaluator` 已退役（issue #498 S4c）
  onReflection,
} } }
```

`ERIX_NO_ROUND_JUDGE=1` 会独立于工具拦截禁用回合结束 judge。回合 judge 使用独立或共享的提供器评估 `end_turn` 响应。只有 `done: true` 且 `confidence >= 0.7` 才会产生 `judge_done`；`done: false` 会注入纠正性的续接消息。解析失败和评估器错误会降级到普通 governor；连续失败达到 `judgeFailureLimit` 后，回合 judge 会被禁用。

进入 `nearLimit`（`budgetRounds >= floor(effectiveMaxRounds × 0.8)`）后，judge prompt 会额外要求返回 `extend`、`extendReason` 和 `plan`；这同时适用于 end-turn judge 和下一次工具拦截审计，因此模型即使从不输出 `end_turn` 也能触达扩轮决策。`extend: true`（且 `extensionCount < maxExtensions`、未达 `maxRoundsCap`）会把有效预算增加 `extensionStep` 轮，并把 plan 作为 continuation 消息注入；`direction: "off_track"` 会把该 continuation 变为换思路指令。`extend: false` 则提示模型尽快收敛。`extend` 字段缺失或解析失败意味着不扩轮（fail-closed）；最终预算轮回退到强制无工具的终稿请求。不能扩轮时（额度用完，或 `effectiveMaxRounds` 已达 `maxRoundsCap`），`nearLimit` **不再是停点**（issue #1219）：`decideWithEvaluation` 改为交给 `decideRoundAction`，因此轮循环继续把剩余预算跑完（stall / 无工具 / 重复错误 / memory-loss 等既有治理照旧生效），终局走普通的 `max_rounds_cap` 路径。

每执行 `judgeIntervalRound` 次工具后，下一次工具调用会被透明审计。`done: false` 的审计会阻止原始执行，并向模型返回审计结果。审计错误和超时会降级为直接执行。带有 `direction: "off_track"` 的 judge 结果不会阻止工具；它会向下一次模型上下文添加方向提示。`onJudge` 会接收回合和拦截决策，包括降级决策。

governor 是确定性的且无副作用。它处理重复错误、记忆丢失响应、无工具连续轮次、停滞连续轮次、时间截止、judge 驱动的扩轮和完成。judge 扩轮会把轮次增加 `extensionStep`，上限为 `maxRoundsCap`，最多进行 `maxExtensions` 次。缺省 `maxExtensions` 是**派生**的（issue #1219）：它就是 `maxRoundsCap` 真能容纳的扩轮次数——`maxRoundsCap > maxRounds` 时为 `max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，否则为 `1`——所以上限在 cap 之前不会先卡住：`maxRounds=16` + 默认 cap `256` ⇒ 30 次，`maxRounds=100` ⇒ 4 次（`100→150→200→250→256`）。`maxRoundsCap` 是唯一的轮数硬顶；不能扩轮时也不再在 0.8 的 `nearLimit` 提前停；除非其他停路径先结束（`judge_done`、completion、`stall`、`no_tool`、中止），否则把 `effectiveMaxRounds` 跑满后以 `max_rounds_cap` / `truncated: true` 收口；显式传入的值——包括关掉扩轮的 `0`（这种 run 同样不再在 80% 阈值提前停；若无其他停路径会把起始预算跑满）——始终优先。judge 和 wrap-up 使用的任务简述按以下顺序选择：`config.metadata.task`、`config.folding.context.task`，然后是入口 transcript 中最新的 user 文本。

Judge 拦截使用 6,000 token 的会话预算；round judge 请求最多输出 1,024 token，并设置 `reasoning_effort: "none"`。原始 judge 输出保留在 `judge.log` 中。最后一个预算轮保留工具面（issue #1029）；收尾由专门的一发强制收尾请求负责——它是 `tools: []` 加上「禁止调用任何工具」的指令，且不计入轮预算（`rounds` 不变）。

#### 提示缓存（issue #192，由 #926 修订）

库**不再**自己打缓存断点。断点标记（`cacheBoundary` 打在 system / 首条 user / 滚动尾部）与
`config.input.cacheStablePrefix` 开关，本来是为了产出 Anthropic 的 `cache_control` 标记；
Anthropic 适配器退役之后它们只是"配了等于没配"的空转旋钮，所以两者一并删除。

留下的是**对账那一半**，与协议无关：OpenAI 响应里的 `prompt_tokens_details.cached_tokens`
归一化为 `usage.cacheRead`（`src/messages/openai-normalization.js`），宿主在入口侧给出
`usage.cacheRead` 时也会被序列化回 `cached_tokens`。OpenAI 的**前缀缓存是自动的**，不需要任何标记。

### 3.3 压缩

```js
/**
 * @typedef {Object} CompactionStrategy
 * @property {string} name
 * @property {(messages: CanonicalMessage[], budgetTokens: number) => boolean} shouldCompact
 * @property {(messages: CanonicalMessage[], options?: object) => Promise<CompactResult>} compact
 *
 * @typedef {Object} CompactResult
 * @property {CanonicalMessage[]} messages
 * @property {boolean} compacted
 * @property {number} foldedRounds
 * @property {number} tokensBefore
 * @property {number} tokensAfter
 * @property {CanonicalMessage[]} [foldedPayload]
 * @property {{from:number,to:number}} [foldedRoundRange]
 * @property {object} [navigationRecord]
 */
```

`config.folding.context` 选项接受 `strategy`、`budgetTokens`、`keepRounds`、`keepRatio`、`toolContext` 和 `task`。循环转发的策略选项包括 `summaryRole`（默认 `"user"`）、`recoveryHint`、`stripHistoricalImages`（默认 `false`）、`onBeforeFold`、`onAfterFold` 和 `stubFor`（`protectedMessage` 已由 issue #898 退役）。`keepRatio`（默认 `0.5`，issue 261201-06）是**唯一的深度旋钮**：保留的原始轮最多占 `keepRatio × 预算`；
`keepRounds` 是**legacy** 旋钮，只有宿主显式给了才生效。如果未配置 `config.folding.context` 或预算，循环不会压缩。
如果配置了预算但没有策略，循环注入内置的 `fold-llm` 策略（issue 261127-12）；**不再有任何机械回退**。

```js
computeBudget({ contextWindowTokens, maxOutputTokens, toolDefinitionTokens = 0 }) => number
```

`computeBudget` 从 `contextWindowTokens` 中扣除 `maxOutputTokens`、安全余量与工具定义开销；余量取 `2000` token 与上下文窗口 10% 两者中的较大值，并向上取整。`toolDefinitionTokens` 是随请求一起发出的序列化工具定义的估算开销（issue #892），默认 `0`；工具面一变循环就重算它（`src/loop/tool-surface.js`），因为它既是派生预算的减项、也是窗口硬上限的减项。所有输入都必须是安全整数 token 数量，所得预算必须为正数。

内置策略为：

```js
createFoldLlmStrategy({
  summarizer,
  maxSummaryTokens = 1400, // src/compact/fold-llm.js 的 DEFAULT_SUMMARY_MAX_TOKENS
  ...options
})
```

内置策略都会分组并移除完整轮次。`rollingSummarize`（`src/compact/rolling-fold.js`）是定长滚动改写：
每块与上一版草稿一起发出（`draft_i = rewrite(draft_{i-1} + chunk_i)`），成本随块数**线性**增长。
issue 261201-07 删除了机械的 `sliding-window` 策略、`budget-fit` 与 `safeTruncateMessages`，以及
`compaction_strategy_fallback` 事件和 `degradeReason = "budget_fallback_mechanical"`。

折叠之后请求仍然超出预算时，循环**拆轮**（`splitRoundForBudget`，`src/compact/split-round.js`）：
把最新一轮的最后一次事务之前全部折掉，仍超则按码点切片保留**尾部**——但**只有**当最后一次事务是**单条可切的纯文本消息**时才会这样切；
多消息事务、或不可切的内容保持整块，请求仍可能超预算。被拆的那一轮记为
`foldedFacts.partialRound`，**不算作已折轮**。仍装不下就由 provider 报 `context_window_exceeded`
——没有静默截断，也没有「尽力而为的副本」。

issue #898 退役了 `protectedMessage` 与 `compactionStats[].protectedDowngraded`：不再有任何消息
豁免折叠。被折走的内容所依赖的可取回保障来自账本本身——每条被折消息都以自己的 `messages` 行落盘，
并可通过 `recall_read` 取回（issue #896）。那份原本附在轮记录上的 `foldedPayload` 归档副本已由
issue #1281 停写（它重复了账本已持有的正文；仍写的只剩 `foldedPayloadMeta`）。


#### 账本回忆层（issue #896 / #261202）

折叠之所以在实际使用中「不丢东西」，靠的就是这一层。**`recall_read`** 是确定性的逐字取回（按轮、
按 grep 式 pattern、或按 `evidenceRef` 指纹）；**`recall_ask`** 是**子代理子循环**：它自己去读归档
正文，主上下文不必看见——子模型拿到 `grep`（主路）与 `slice`（兜底）两个原生工具，维护自己的有界
累加器，返回的每条 `evidenceRef` 都由引擎回账本重算 sha256 校验，且**每轮发一个全新请求**（不累积
会话历史 ⇒ 成本线性）。

自 issue #261202 起它是**缺省协议**（`context.recallProtocol: "subagent"`）；`"pointers"` 退回旧的
一次性路径——那条在归档大于模型窗口时必然 `context_window_exceeded`。

#### Tool-result TTL 折叠

独立于上下文压缩，旧的或较大的工具结果可以在 provider request view 中折叠。`config.folding.toolResultTtl` 默认是 `2` 轮（`0` 表示禁用），`config.folding.toolResultFoldMinTokens` 默认是估算的 `4000` token。在 `age === ttl - 1` 时，warning round 会要求模型使用 `note_take` 提取重要事实——但只在**有笔记证据**时才这么说（issue #741：宿主给的工具面上有整族笔记工具，**且**可见账本里有一条现在还能查的 `note_take` 写入：配对、载荷证实成功、未被后续成功的 `note_forget` 撤销）；缺任一事实时那一轮改为要求重读源文件。达到 TTL 后，request view 会将结果替换为 navigation digest，并在适合的 JSON 内容中附带 JSON skeleton；`readFile` 调用还会额外拿到一条可直接执行的取回命令。checkpoint 和 transcript 持久化保留完整工具结果文本。`note_*`、todo、错误以及显式保护的结果不会折叠。

### 3.4 模型配置提供器

```js
// 从包入口发布的公共入口（issue #929）
loadModelSlot(source) => slot        // 一个模型 slot，来自配置对象或 JSON 路径
createProviderForSlot(slot) => LlmProvider
```

**issue #929 起，包入口完全不导出任何模型配置工厂。**`createStaticModelConfigProvider`、`createJsonFileModelConfigProvider`、`createModelConfigResolver`、`resolveApiKey` 与 `CONFIG_LEAF_BINDING` 都从 `.` 摘掉；模块留在 `src/config/`，`bin/` 按路径直引，但宿主不得经由 `erix-agent` 去拿它们。已发布的路径是 `loadModelSlot` → `createProviderForSlot`，或把 `endpoint` / `apiKey` / `model` 直接喂给 `createOpenAIProvider`。**环境变量提供器同样不在公共面**（`createEnvModelConfigProvider` 随 0.31 破坏包退役；`src/config/env.js` 模块只是按前缀读一份配置并忽略 slot 参数）：从环境变量读配置的宿主自己实现同一个 duck-typed 的 `resolve(slot)`。

`resolveApiKey`（`src/config/api-key.js` 的模块级函数，**不是**包导出）依次检查 `apiKey`、由 `apiKeyEnv` 指定的环境变量，以及由 `apiKeyFile` 指定的文件。凭据文件可读取但对组/其他用户可读时会发出警告，不会拒绝。解析后的配置由宿主传给提供器工厂。

### 3.5 `TranscriptStore`

```js
/**
 * @typedef {Object} TranscriptStore
 *   必需方法（issue #78，由 #1261 与 #1270 拓宽）：
 * @property {(runId:string, record:object) => Promise<void>} appendRound
 * @property {(runId:string) => Promise<object[]>} load
 * @property {(runId:string, event:object) => Promise<boolean|void>} appendEvent
 * @property {(runId:string) => Promise<object[]>} loadEvents
 * @property {(runId:string, message:object) => Promise<boolean|void>} appendMessage
 * @property {(runId:string) => Promise<object[]>} loadMessages
 *   可选 folds 通道（ADR-022）：
 * @property {(runId:string, fold:object) => Promise<object>} appendFold
 * @property {(runId:string) => Promise<object[]>} loadFolds
 *   宿主面向的可选终态读取（引擎不调用、不校验）：
 *   可选 ledger recovery-row capability（issue #769）：
 * @property {(runId:string, record:object) => Promise<boolean|void>} appendRecoveryRow
 * @property {(runId:string) => Promise<object[]>} listRecoveryRows
 * @property {(runId:string) => Promise<void>} clearRecoveryRows
 */
```

内存实现是进程内 `Map` 的克隆。文件实现将每行一个 JSON 对象存储在 `<safeRunId(runId)>.jsonl` 中，并把 run-state 的**事件行**（账本重算不出的事实：白板、todo、语义槽、两格一次性配额、折叠通道降级）存储在 `<safeRunId(runId)>.events.jsonl`；**messages 通道**行（issue #1270，`appendMessage` / `loadMessages`）存于 `<safeRunId(runId)>.messages.jsonl`，**folds 通道**行（ADR-022，可选）存于 `<safeRunId(runId)>.folds.jsonl`；recovery rows 追加到另开的单 run 文件 `<safeRunId(runId)>.recovery.jsonl`。每张侧车都是自己的一份文件、只追加、走自己的读口，而它占用的 `.jsonl` 后缀都进保留 runId 后缀，于是一个 run 的主账本永远不会落在另一个 run 的侧车上。原先的快照侧车 `<safeRunId(runId)>.state.json` 与 `<safeRunId(runId)>.status.json` 已不存在：issue #1261（store v2 阶段 2-d）把整条快照通道删掉了。`appendRound` 通过 `dedupKey`、`roundKey` 或存储器生成的 run/round key 实现幂等。

该存储器设计为每个 `runId` 和每个进程一个写入方。**写路径**上它会修复缺少末尾换行符的完整 JSONL
记录，并隔离不完整的尾部片段（于是 `.corrupt.*` 文件是「下一次写」的痕迹，不是「有人读过」的痕迹）；
**读路径**从不重写账本——issue #1231 起 `load()` / `loadRawRows()` 只读，读不了的尾部残段直接跳过。
这才让「一个进程读另一个进程正在追加的 transcript」成为安全动作。跨进程锁定不属于存储器契约。

`runToolLoop` 在提供 store 时默认使用 `config.run.persistence: "required"`，并在 provider 调用前校验**六个**必需方法——`appendRound`、`load`、`appendEvent`、`loadEvents`、`appendMessage`、`loadMessages`（issue #1261 评审①把 events 这一对升为必需：快照通道删除后，它是那些事实的唯一 durable 归宿；issue #1270 把 messages 这一对同样升为必需）。recovery-row 与 folds 方法仍是可选 capability；而 run-state 那四个方法（`saveRunState` / `loadRunState` / `markRunState` / `loadRunStateStatus`）已完全不在契约面上。可选方法缺失时，引擎对每个缺失方法只发一条 `persistence_capability_degraded` 事件（`{type, runId, method, detail}`，整轮 run 去重），并跳过对应持久化——run 正常跑完，仅不支持中途 crash resume。run snapshot 持久化于 0.33.0 退役（issue #838），随后在 issue #1261 被整条删除：不再写 `.state.json` / `.status.json`，续跑也不再读任何快照，更没有「回落到快照」的兜底——续跑从账本加事件行重算 run state。`config.run.persistence: "none"` 是显式的完全 no-op 模式。对 store 已实现的方法，required 写入复用 loop retry 策略，重试耗尽后通过 `diagnostics.error` 发出 `persistence_error`，并以 `persistence_failed` 终止。账本写入记录每一轮：必需写入在本轮工具执行之前失败时报告 `sideEffect: "not_started"`，在工具已执行之后失败时报告 `sideEffect: "executed_uncommitted"`（副作用已发生但未入账）。恢复会按原始顺序重放待处理的工具调用；这些待处理调用由 resume 路径上的 `resumePendingTools` 从账本推出，而非从 run snapshot 读取；宿主仍必须使有副作用的 `executeTool` 实现具备幂等性。工具 schema 可以声明 `replay: "safe" | "unsafe"`（省略即默认 unsafe），该声明在恢复待处理工具调用时生效。引擎级的 `config.run.replayPolicy` 默认取 `"per-tool-declaration"`；取 `"always-replay"` 时恢复期间忽略该声明。默认档下，safe 调用照旧重放，unsafe 调用被跳过并作为被打断的 tool result 返回给模型，可选的 `tool_replay_decision_required` 事件会把它们标记出来交给宿主裁决。

安全文件名命名空间会让匹配 `[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*` 的简单 ID 保持可读，但 `"."`、`".."` 和保留的 `run-h-` 前缀除外。其他 ID 会变成 `run-h-` 加其 SHA-256 摘要的前 24 个十六进制字符。

### 3.6 工具提供器与 `ToolRegistry`

```js
/**
 * @typedef {Object} ToolProvider
 * @property {(sel?:{set?:string}) => Promise<ToolSchema[]>} listTools
 */

createToolRegistry({ executors, schemas }) => {
  executeTool,
  resolveTools(provider, sel)
}

```

**工具 provider 由宿主自建。** 原先放在这里的三个工厂（`createStaticToolProvider`、`createJsonFileToolProvider`、`createCompositeToolProvider`）随 0.31 破坏包退役：`ToolProvider` 就是一个 duck-typed 的 `{ listTools(sel) }` 对象，宿主需要哪个就自己写哪个，不再从工厂 import。

执行器映射是由代码拥有的能力集合。`ToolProvider` 选择 schema，并可以覆盖描述和约束，但不能引入注册表中不存在的执行器。对于此类 schema，`resolveTools` 会以 `KitError("tool_unknown_executor", ...)` 失败。注册表执行会在调用执行器前校验 `required`、属性 `type` 和 `maxLength`；无效输入会变成错误字符串，不会到达执行器。不使用 `createToolRegistry` 的直接 `runToolLoop` 调用方须负责自己的输入校验。

宿主自建的 provider 选择 `sel.set` 或 `default`；把多个 provider 按名称合并是宿主自己的组合。`erix-agent/tools` 子路径导出工具注册表、文件工具规范实现（`src/tools/file-tools.js`，issue #184）与技能包 loader（`src/skills/loader.js`，issue #197）。这些是显式选择的助手，不是安装到 `runToolLoop` 中的隐式工具集，而且它们都不在包根导出面上。两条历史事实很容易被并成一句错话：牢笼助手（`JailError` / `createJail`）与当时的 `createFileTools` 是在 **0.6.0** 破坏窗口删除的（commit `a8cd193`；0.5.1 是最后一个还带着它们的版本），而 `createFileTools` 在 **0.18.0** 以上面那个规范实现回来了；牢笼则彻底没回来——按 ADR-009，本库不提供安全边界。模型侧取回采用 note-first——**前提是确有笔记可指**：先使用 `note_list`，再使用 `note_read`；transcript recall API 已在 0.8.0 退役。issue #741 之后**折叠替代物与 TTL 占位符这两处**只在**有证据**时才这么说（工具面上有整族笔记工具，且可见账本里有一条现在还能查的 `note_take` 写入——与那个 `tool_use_id` 配对、载荷证实成功、没被后续成功的 `note_forget` 撤销）；否则这两处明说「无可复原的决策记录」并给出原因（四格之一：无笔记工具 / 无笔记写入 / 笔记已撤销 / 无笔记证据），且**这两处**的模型可见文本里一个 `note_*` 都不出现。**覆盖面到 issue #746 为止是下面这些入口，且只有这些**（#741 那句只点两处的旧写法在 #746 之后就是错的，守卫 `test/prompt-note-coverage-746.test.js` 会把退回全称话的措辞判红）。这里有两道强度不同的门，混不得：**工具面门**（整族 `note_*` 在不在装配后的真面上）与**账本证据门**（还要账本里有一条现在还能查的 `note_take` 写入）。

**接完整证据门（工具面 + 账本）的取回指令**——它们说的是「现在去哪取回」：#741 的 TTL 占位符（`src/loop/tool-result-ttl.js` 的 `foldToolResultsForRequest`，每个请求视图只算一次取回判定）与折叠替代物（那句广告语的判定在 `src/compact/helpers.js` 的 `resolveFoldRecoveryHint` → `noteRecallFromMessages`，机械替代物本体由 `src/compact/fold-statistical.js` 与 `src/compact/fold-llm.js` 渲染——后者 352 行的注释就叫「本次折叠的**机械替代物**」），加上 #746 接上同一门的聚合超限桩（`src/loop/aggregate-budget.js`）、逐条超限桩（`src/loop/run-snapshot-executor.js`，与 S1 同源），以及 `bin/` 侧曾带 guard 措辞的几处：run 状态摘要与打回指针（`bin/final-guard.js`）、折叠桩后缀与捕获恢复提示（`bin/final-guard-support.js` 与该文件的 `buildCaptureRecoveryHint`）——issue #1338 删掉了这些话所服务的 guard 裁决，所以打回指针与捕获恢复提示随它离开，而 run 状态摘要与折叠桩后缀作为交付物闸门的措辞留下，以及 `bin/delegation.js` 里子 run 的两处（折叠桩、恢复提示）——它们与父侧同用**子的真工具面**这一个事实源（评审必修 2；以前子的提示词恒按「有笔记」装配，而子的折叠桩早已现推，同一个 run 的两个出口各说一套）。子 run 的系统提示本身是下面第 1 类那一段的**子侧同位点**：它只接工具面门，而它的工具面事实是**子自己的名单**（第 3 轮必修①：`notes` 从 `toolNames` 现推，不再由调用方另外递一份）。这些位的证据是**装配事实 + 账本**，不是 `--no-notes` 这个旗标——`--tools` 白名单同样能把笔记工具滤掉，只看旗标会漏。

**刻意只接工具面门、不接账本证据门的能力陈述**（逐条带理由，不是暂时没做）：

1. `bin/system-prompt.js` 的「你的处境」段与「具体数值来源」bullet，以及 `bin/tools.js` 的归档提示（两者都从装配后的真工具面现推，入口是 `notesOnToolSurface`）；`bin/delegation.js` 里子 run 的那一份是同一位点的**子侧**，入口是 `notesOnToolNames`（名单那一侧，同一个 `hasNoteToolSurface` 真值）。理由四条：① 这些句子在 **run 开始前**装配（`chat` 一次、REPL 会话启动时一次），那一层根本没有账本可拿——按 #741 四格判它们只能落在「无笔记写入」那一格，那是把「不知道」伪报成「本场没写过」，恰好是本单在 guard 那一侧刚修掉的同一个错的镜像；② 句子本身是**能力陈述**（「本场装配了 `note_*`，需要时先查再用」），它的真值只依赖装配事实，而那已经接了门；那几条动作句同样不是存在断言，而是**条件式工作流**——触发条件是「需要早期细节而想不起来时」这个模型自己的状态，不是「笔记里有它」；把它们改写成「你已记录的笔记 / 笔记里有」这类**存在断言**才会说谎；③ 硬要接门就得给装配层灌 `messages`（`chat` 没有历史，REPL 要逐轮重装配），换来的只是「整族在场却永远说没写过」这一种新谎；④ 缺省那一份文案是被**逐字节 golden** 钉住的（`buildCliToolsSystemPrompt() === CLI_TOOLS_SYSTEM_PROMPT`、`test/fixtures/cli-golden.json`，宿主侧 `examples/pi-extension` 另有一条「缺省清单行逐字节一致」断言）：接账本门必然重写缺省那一份 ⇒ 拿 #741 四格去要求这一位，付的是重烤一批 golden，买回来的仍是 ① 那句假话。**反向守卫**：这几段里一旦出现存在断言（「你已记录的笔记」「笔记里有」这类）⇒ 守卫红（`test/prompt-note-coverage-746.test.js`）；它的探针**带 `archiveDir`**，所以归档提示那一支也在观测范围内（第 2 轮的探针没带 ⇒ 归档提示的存在断言变异当场漏过）。
2. `src/loop/run-snapshot-executor.js` 那份只读工具白名单文本里的 `note_list`：它说的是「这个工具允许被选为只读复核手段」（#195 的能力面陈述），不是一条取回指令，接证据门会误杀。
3. `src/reflection/governor.js` 的 memory-loss 提醒（**低风险档**）：它不命令调用任何工具，#746 只把措辞改成条件式（「如有笔记…」）并要求带重读退路；它跑在引擎里、拿得到上下文，但提醒的目标是「你可能丢过东西」而不是「笔记里一定有」，套整族门只会把提醒变成噪声。
4. `examples/pi-extension/erix-run-core.js` 的 `buildSystemPrompt`：它是上面第 1 类在宿主侧的同一个位点，但**尚未接工具面门**（`buildCliToolsSystemPrompt` 不传 `notes`），已知仍是无条件——本支没动它（见下段）。

有证据那一句是条件式检索指导，从不声称这条内容的要点已被记下。笔记可用性仍属宿主配置面——引擎自己不写笔记。

上面那份清单是**登记过的清单**，不是「所有提示位都已干净」：第 4 条那个宿主位点（`examples/pi-extension/erix-run-core.js` 的 `buildSystemPrompt` 调 `buildCliToolsSystemPrompt` 时不传 `notes`）**已知仍未接工具面门**——它的内层 run 可以 `notes: false`，那条提示词于是仍会提到场上不存在的 `note_*`。修法是一行（把内层工具面推成 `notes` 传进去），但宿主不在 `src/` 与 `bin/` 的出口面上，本支没动它；坐标与后果记在 issue #746 的工作报告里。

## 4. 源码布局

权威的、当前的源码树在 `README.md` 的**模块地图（Module map）**一节里：那份清单是**手工维护**的**目录级概览**（一个区域一行，随增删区域的同一个 PR 更新；AGENTS.md §2——负责对账的门已随 issue #967 删除），所以本文只留一个指针，不再画第二棵会过期的树。各区域的职责在上面的
接口章节里描述（Providers、runToolLoop、压缩、TranscriptStore，以及 tool-provider /
registry 那节）。下面这些结构性事实稳定、不随单个文件的增删而失效。

根导出是 `src/index.js`；可选的参考工具通过 `erix-agent/tools` 子路径导出——`createFileTools` 与技能 loader 符号都在其中，而包根两个都不带。当前目录树特意不包含 `src/providers/index.js`；`src/skills/` 只发 `loader.js`（没有 `src/skills/index.js`，也没有 `./skills` 子路径导出）。

## 5. 不变量

1. 工具实现属于宿主。`executeTool` 是循环使用的唯一执行边界。
2. 规范工具调用轮次按完整的 assistant/tool-result 组折叠，因此正常压缩不会产生孤立的工具消息。
3. 整轮策略会将 system 消息和首个真实 user 消息保留在头部。之后没有任何东西会为「塞得下」而裁内容：issue 261201-07 把紧急安全截断回退连同策略后的预算切分一起删了，所以超预算的请求原样发出，由 provider 报 `context_window_exceeded`（issue #898：不再有例外，也没有代为开例外的截断）。
4. LLM 生成的折叠摘要在插入上下文前会经过确定性的尺寸强制。
5. 上下文压缩返回的 `foldedPayload` 是策略的内存契约通道；issue #1281 起轮记录完全不写这份归档副本——被折正文作为账本自己的 `messages` 行落盘，仍写的只剩 `foldedPayloadMeta`（#460 的有界归档计量，因为有活读者）；tool-result TTL 折叠只改变 provider request view，账本保留完整的工具结果文本。
6. 库源码中不嵌入 secret。API key 可以直接提供，也可以通过 `apiKeyEnv` 和 `apiKeyFile` 间接解析。
7. 执行器注册表由代码拥有。JSON 或其他提供器数据可以选择和约束暴露的 schema，但不能添加可执行能力。
8. 只有 `verification.status === "verified"` 这一结果状态允许宿主将 `finalText` 当作经交付物闸门核验过的结果。`skipped` 与 `unverified` 需要宿主按自身规则处理（issue #1338 连同它所描述的 guard 一起删掉了 `error` 状态）。
