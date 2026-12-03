# issue #1025 第 2 步（闸门）：现有 `recall_ask` 在 337k 硬夹具上的实测——**会坏**

> 分支 `feat-261202-01-recall-hard-fixture`，HEAD `4d03f6cb`（已含硬夹具）。
> 探针：`scripts/recall-breaks-probe.mjs`。结构化结果：`/tmp/recall-breaks-probe.json`。
> 这一步只加 `scripts/` 与 `docs/tasks/`，**未改 `src/`**。

## 结论（写死口径下的判定）

**前提成立** —— 现有 `recall_ask`「一次塞全部区间」在 337,170 token / 1,519 轮的正文上**真的会坏**。

命中判定表第一行：

> 抛错 / `status != found` / 400 / `context_window_exceeded` ⇒ **前提成立**

实测就是 `context_window_exceeded`（上游 400，`retryable=false`）。**不是**「照答对了」，
所以 #1025 的方向**成立**，不需要撤销。

## 调用结果

| 项 | 值 |
|---|---|
| `status` | `exception`（provider 抛错，`recall_ask` 未拿到任何结果） |
| 错误码 | `context_window_exceeded`（上游 400，不可重试） |
| 模型调用次数 | **1 次**（重试 **0** 次） |
| 耗时 | 8,843 ms |
| input / output tokens | 上游拒发，`null` / `null`（无 usage 返回） |
| 答案文本 | 空（没有响应） |
| `evidenceRefs` 条数 | 0 |
| 答案含 `TANGO1` | 否（无答案） |

上游错误原文（权威 token 值，非本地估算）：

```
This model's maximum context length is 262144 tokens. However, you requested 8192
output tokens and your prompt contains at least 253953 input tokens, for a total of
at least 262145 tokens. Please reduce the length of the input prompt or the number of
requested output tokens. (parameter=input_tokens, value=253953)
(request id: 20261202134221250986132nxQi3gjL)
```

## 装配（怎么保证是「公平的、真实的那一次」）

- **真 provider**：`createOpenAIProvider`，模型/endpoint 从 `~/.erix/config.json` 的 `default` 槽读
  （`qwen3.8-flash-next` / `https://api.ai.erix.vip/v1`，`reasoning_effort=low`）——**未硬编码模型名**。
- **真实代码路径**：`createRecallAskTool({readLedgerRows})` + `executeTool({input, context})`；
  `recallProvider` 经工具上下文透传（同 orchestrator）。
- **输入侧无上限**：`context` **不传** `recallContextWindowTokens` ⇒ `buildRecallRequest` 的
  `contextWindowTokens === undefined` 分支不截断（`src/loop/recall-runner.js:233,242`），6,065 行全文
  一次拼进单次调用——正是被测对象。
- 入参：`fromRound:1, toRound:1519, question` 取清单；`recallTimeoutMs:180000`（180s 超时）。

### 唯一偏离（已在脚本内写明，且只放宽输出、不碰输入）

`recall-runner.js` 的 `recallOnce` **硬编码 `maxTokens = RECALL_MAX_TOKENS = 1024`**。reasoning 模型
在 1024 下会把预算烧在推理上、返回**空 content**，污染「答对/答错」的判读。故探针把 `request.maxTokens`
抬到 **8192**（任务要求值）。这只放宽**输出侧**；输入侧无上限一字未动，不会让「会不会坏」更容易过。

> 诚实补充：上游回文说明 prompt **单独** 253,953 tokens（< 262,144），是 `prompt + 8192 输出保留 = 262,145`
> 恰好超窗 1 个 token 才被拒。也就是说正文本身已吃掉窗口的 **97%**，单发里既装下正文、又给 reasoning 模型
> 留出可用输出——**在 262k 窗口内不可能**（把 maxTokens 压到 1 才勉强装得下，而那时按任务纪律会退化成空 content）。
> 这正是 #1025 要解决的「一次读装不下」。

## 夹具与重建（确定性自检）

- 离线生成：直接调 `scripts/recall-hard-fixture.mjs#generateFixture()`（零网络、`seed=26120201`）。
- 生成正文 `sha256` 与入库清单 `scripts/recall-hard-fixture.json` **逐字一致**：
  `30c90d8fad3a7714fc52175c2615cb07146a34736c282256a5bd3f2fbe61c403`（`shaMatchesCheckedInManifest=true`）。
- 重建账本行：1,519 轮 / 6,065 条消息全部还原（`reconstructedRounds=1519`、
  `reconstructedMessageCountMatches=true`）；远端线索仍在第 **1195** 轮（`msg_seq` 基址为
  `MSG_SEQ_CARRIER_BASE`，但轮号逐字保留）。
- 正文规模：清单 `estimatedTokens=337,170`；上游实测 `input_tokens=253,953`（两个口径都远超可用量）。

> 探针 `providerAttempts.sentEstimatedTokens=551,209` 是本地 `estimateTokens` 对「recall_ask 重加行身份头后
> 的完整请求」的高估（CJK 表头按整字计），**不是权威值**；权威 token 数以回文里的 `value=253953` 为准。

## 判定与后续

按写死口径：`抛错 / status != found / 400 / context_window_exceeded` ⇒ **前提成立**。
实测 `context_window_exceeded` 直接落在此行。**现有实现没有扛住**，无需为它找台阶。
⇒ **继续 #1025**（滚动读取 / 分区间回忆的必要性成立）。

复现：

```
node scripts/recall-breaks-probe.mjs            # 真机一次调用，写 /tmp/recall-breaks-probe.json
node scripts/recall-breaks-probe.mjs --dry-run  # 不调模型，只看装配与规模
```
