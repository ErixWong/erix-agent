<!-- doc-version: 0.39.0 -->
# 宿主升级指南：0.39.0
> English version: [host-upgrade-guide-0.39.0.md](host-upgrade-guide-0.39.0.md).

> 范围：0.39.0 切版（issue #1169、#1174、#1176、#1177、#1178、#1189、#1192、#1194、#1195、#1198、
> #1200、#1202）。**不删除、不改名、也不为公共导出改默认值。** 两条破坏性或可见的行为变更：配了
> 重试时流式观察者也改为实时派发（#1169）；`max_tokens` 截断带 `tool_use` 时丢弃该轮并 nudge 重发
> （#1192）。另有多项折叠预算默认值与历史层/摘要形状变化（#1174、#1195、#1198、#1200、#1202），
> 以及 CLI 默认工具面挂上回忆工具（#1194）。

## 1. 先读这一张

| 如果你…… | 在 0.39.0 |
|---|---|
| `stream: true` **并且**配了重试（`retry: { attempts: n }` / `ERIX_RETRY_ATTEMPTS`） | `onDelta` / `onReasoningDelta` / `onToolCall` 现在**每次尝试都实时逐段触发**，包括注定失败的尝试——不再缓冲到成功尝试末尾一次回放 |
| 在这种宿主里渲染流式正文 / 推理 / 工具卡片 | 收到 `recovering` 事件时必须清空本次尝试尚未定型的正文、推理及流式工具卡片草稿（**切勿**在 `attempt: 1` 时清空——`max_tokens` 续写同轮也会重发它）。CLI 在 stream 模式下会在 stderr 打一行 `[retrying attempt a/maxAttempts]` 分隔 |
| 在这种宿主里断言 usage | 不变：配了重试时 `onUsage` 与 `usage` 事件仍仅在尝试成功后派发（失败尝试上报的 usage 绝不泄漏）；未配重试时上报即派发 |
| 管道消费 CLI 的 `--stream` 输出 | 失败尝试的流式碎片已经写进 **stdout**；`[retrying attempt a/maxAttempts]` 分隔行写在 **stderr**（所以只读 stdout 的管道会看到两次尝试的碎片，`2>&1` 合并的流还会多一行分隔） |
| 消费 `foldedFacts` 或渲染历史层块 | `foldedFacts.legacy` 不存在，且从未发布（issue #1159 从未进过正式版）；历史层块恢复设计稿的四层梯度渲染——详细 `第 a–b 轮 · <title>：<description>` 行、`第 a–b 轮 · <title>` 行、再是分组的 `第 a–b 轮 · 共 n 折` 行。不再有首行派生标题 |
| 依赖默认折叠预算 / 摘要体积 | 历史层预算 `min(窗口 × 4%, 32000)`；白板预算 `clamp(floor(窗口 × 0.5%), 300, 4000)`（128k 655 / 256k 1310 / 512k 2621 / 1M 4000）；摘要输出默认 `max(1400, 白板 + 700)`（256k 2010）。显式 `context.maxSummaryTokens` 仍逐字权威 |
| 解析摘要器输出 | 现在只输出 `标题：` / `描述：` / `白板：`，不再有 `## 行动` / `## 遗留` / `## 关键词`；无 `## ` 小节时 `parseSummarizerMeta` 的 `body` 退到描述文本。`board_rejected` 带 `round: 0` 表示缩窗路径拒收白板后继续跑 |
| 在 thinking 模式带 tools 跑模型 | `src/providers/openai.js` 对每条缺 `reasoning_content` 的历史 assistant 消息补 `" "`（只在 thinking 未被显式关闭、provider 是推理型且 `payload.tools` 非空时补） |
| 使用 CLI `chat` / `repl` / `--delegate` | 默认工具面现在含 `recall_read` / `recall_ask`（读各自 run 自己的账本）；`--tools` 过滤后仍有 `recall_ask` 时接入 `capabilities.ports.recallProvider`。`--tools` 仍可按名字白名单过滤它们 |
| 看到 `max_tokens` 结束了一轮带 `tool_use` 的响应 | 整轮丢弃（不执行半截工具调用），发 fact 档 `max_tokens_tool_use_dropped` 事件（含 `maxTokens` 与被丢弃的 `tool_use` 块），并 nudge 模型分批重发；连续 3 次（`continuationLimit`）撞限以既有 `continuation_exhausted` 收尾 |

## 2. 改了什么

### 2.1 流式观察者永远实时派发（#1169）

`src/loop/provider-runner.js` 的 `queueEvent` 此前在 `retryAttempts > 0` 时把 `delta` /
`reasoning_delta` / `tool_call` / `usage` 按尝试排队，只在该尝试成功后回放。现在 `delta`、
`reasoning_delta`、`tool_call` 无论 `retryAttempts` 多少都即时派发（`dispatchAttemptEvent`），
与 `retry: false` 时的节奏一致。只有 `usage` 保留排队路径：`dispatchAttemptEvent` 会连带发出
fact 档的 `usage` 事件，实时派发会把失败尝试的 usage 泄漏出去；因此 `usage` 仍在尝试成功后
回放（`recovered` 仍先于回放发射）。

配了重试的宿主必须在 `recovering`（失败尝试与下一次尝试之间发出）时清空该次尝试尚未定型的
草稿：正文、推理与流式工具卡片。不要挂在 `attempt: 1` 上：`max_tokens` 续写在同一轮里也会发它。

### 2.2 历史层块恢复四层梯度形状（#1174）

`src/compact/history-render.js` 恢复为设计稿 §3.1–3.5 的渲染器。最新几折渲染成详细日志行
`第 a–b 轮 · <title>：<description>`（整条装或降档，不夹断），更老的渲染 title-only 的
`第 a–b 轮 · <title>`，最老的分组成 `第 a–b 轮 · 共 n 折`（区间有缺口追 `（不连续）`）；再往下
走塌缩行与 `CANNOT_FIT_NOTE`。

`foldedFacts.legacy` 不存在：issue #1159 引入过它，但 0.39.0 是第一个会带上它的正式版，而它在
这里已被删除，所以没有任何已发布版本暴露过这个键。标题不再从摘要首行派生；`titleFallback` 与
派生行标题一并消失（只有模型给了 `title` 才发）。

### 2.3 折叠预算、摘要形状与摘要器提示词（#1195、#1198、#1200、#1202）

这些值都从配置的上下文窗口派生（`src/board-budget.js`），拿不到可用窗口时退回旧常量：

- 历史层预算：`min(窗口 × 4%, 32000)`。
- 白板预算：`clamp(floor(窗口 × 0.5%), 300, 4000)`——**最终比例是 0.5%**（128k 655、256k 1310、
  512k 2621、1M 4000；#1200、#1202 把它从 0.3% 提到 0.4% 再到 0.5%）。
- 摘要输出默认：`max(1400, 白板 + 700)`——256k 2010；显式 `context.maxSummaryTokens` 仍逐字权威，
  且不会被放大。

摘要器提示词现在只要求 `标题：` / `描述：` / `白板：`（issue #1198）：白板推荐结构为
约束 / 待办 / 教训 / 当前阶段（去掉 `## 事实`）、禁止抄细节，显式清空白板写「白板：（空）」。
不再要求 `## 行动` / `## 遗留` / `## 关键词`：遗留移到白板 `## 待办`，验证结论与字面词移到
`描述：`，无 `## ` 小节的 body 退到描述文本。`parseSummarizerMeta` 也兼容多行描述、半角冒号与
粗体前缀（`**标题**：`，issue #1177）。

`board_rejected` 带 `round: 0` 表示白板是在缩窗/缩消息预算的路径上被拒收，run 继续重跑窗口；
其余情况 `round` 是产出被拒白板的轮号。

### 2.4 `max_tokens` 截断带 `tool_use`（#1192）

模型响应因 `max_tokens` 截断且含 `tool_use` 块时，这一轮整体丢弃——其中任何 `tool_use` 都不执行。
发一条 fact 档 `max_tokens_tool_use_dropped` 事件（含 `maxTokens` 与被丢弃的块，含 `id` / `name` /
流式阶段已绑的入参），并经既有 nudge 通道让模型拆小批次重发。连续三轮截断（`continuationLimit`）
以既有 `continuation_exhausted` 终止原因收尾。

### 2.5 thinking + tools 的 `reasoning_content` 兜底（#1189）

`src/providers/openai.js` 对每条缺该键的历史 assistant 消息补 `reasoning_content: " "`，但只在
三条同时成立时补：最终请求体没有显式关闭 thinking、provider 是推理型、且 `payload.tools` 是非空
数组。无 tools 的请求与非 thinking 路径逐字不变。

### 2.6 CLI 默认工具面挂回忆（#1194）

`bin/cli.js`（`chat`）与 `bin/repl.js` 的默认工具面现在包含 `recall_read` / `recall_ask`，读取
本 run 自己的账本；`--delegate` 子 run 针对自己的子账本挂它们。`--tools` 过滤后最终面上仍有
`recall_ask` 时，CLI 把主 provider（`chat` 或 `chatStream`）适配成
`capabilities.ports.recallProvider`。`--tools` 仍作为名字白名单，可以把回忆工具滤掉。

## 3. 不需要改什么

没有公共导出、选项名、store 签名或依赖改动。本次的两个删除都不在公共导出面上：
`src/tools/providers.js`（#1163）从未从 `src/tools/index.js` 或包根导出；#1181 删掉的 0.31 逾期
`@deprecated` 导出（`extractL0Fact`、`extractL0`、`parseSummary`、`parseReflectionSummary`、
`removeRecord`、`resolveFileReadMaxBytes`）都只在内部模块导出。`stream: false` 的宿主、没配重试
的宿主、或本来就实时渲染增量并忽略失败尝试碎片的宿主无需为 #1169 做任何修改；usage 的投递逐字
不变。显式传了 `context.maxSummaryTokens` 的宿主保留该值逐字权威。
