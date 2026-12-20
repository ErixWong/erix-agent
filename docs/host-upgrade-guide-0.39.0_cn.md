<!-- doc-version: 0.39.0 -->
# 宿主升级指南：0.39.0
> English version: [host-upgrade-guide-0.39.0.md](host-upgrade-guide-0.39.0.md).

> 范围：0.39.0 切版（issue #1169）。**不删除、不改名、也不为库改默认值。** 一条行为变更：
> 配了重试时流式观察者也改为实时派发。

## 1. 先读这一张

| 如果你…… | 在 0.39.0 |
|---|---|
| `stream: true` **并且**配了重试（`retry: { attempts: n }` / `ERIX_RETRY_ATTEMPTS`） | `onDelta` / `onReasoningDelta` / `onToolCall` 现在**每次尝试都实时逐段触发**，包括注定失败的尝试——不再缓冲到成功尝试末尾一次回放 |
| 在这种宿主里渲染流式正文 / 推理 / 工具卡片 | 收到 `recovering` 事件时必须清空本次尝试尚未定型的正文、推理及流式工具卡片草稿（**切勿**在 `attempt: 1` 时清空——`max_tokens` 续写同轮也会重发它）。CLI 在 stream 模式下会在 stderr 打一行 `[retrying attempt a/maxAttempts]` 分隔 |
| 在这种宿主里断言 usage | 不变：配了重试时 `onUsage` 与 `usage` 事件仍仅在尝试成功后派发（失败尝试上报的 usage 绝不泄漏）；未配重试时上报即派发 |

| 管道消费 CLI 的 `--stream` 输出 | 失败尝试的流式碎片已经写进 **stdout**；`[retrying attempt a/maxAttempts]` 分隔行写在 **stderr**（所以只读 stdout 的管道会看到两次尝试的碎片，`2>&1` 合并的流还会多一行分隔） |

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

## 3. 不需要改什么

没有导出、选项名、store 签名或依赖改动。`stream: false` 的宿主、没配重试的宿主、或本来就实时
渲染增量并忽略失败尝试碎片的宿主无需任何修改；usage 的投递逐字不变。
