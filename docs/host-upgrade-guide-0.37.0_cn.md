<!-- doc-version: 0.37.0 -->
# 宿主升级指南：0.37.0
> 英文版：[host-upgrade-guide-0.37.0.md](host-upgrade-guide-0.37.0.md)。

> 范围：0.37.0 这一版切割。**本版不删、不改名、不改任何默认值。** 它补的是三件事：引擎早就算出来的事实
> 缺了**磁盘**那一面（#1081）；契约一直要求宿主自己有的那个函数现在从包根给出（#1073）；以及把
> `KitError` 的 options 只能吃五个键这条**一直存在**的限制写进契约（#1081 复审）。已在跑的进程不做原地迁移。

## 1. 先看这里

| 如果你的情况是…… | 那么 0.37.0 里 |
|---|---|
| 从 `<runId>.state.json` 事后归因失败 run | 失败终局现在带 `errorCode` / `rootErrorCode` / `details`（§2.1）——不必再扫 `agent.log` |
| 读原始行（`loadRawRows()`）且需要投影撤回标记 | `projectCancelledRows` 已从包根导出（§2.2） |
| 构造 `KitError` 时把 `details` 放进 options | 它**一直**是被静默丢掉的；请改用赋值（§2.3） |
| 注入自己的 `summarizer` / 策略，并指望自己的 `details` 被落盘 | 从来不会落盘，0.37.0 把这条写明（§2.1） |

## 2. 本版新增

### 2.1 失败事实落盘（#1081）

`<runId>.state.json` 的 `deterministic.termination` 以前只带 `{reason}`，进程退出后想回答「这个 run 为什么挂」只能解析日志。失败路径现在追加一次 **best-effort 的补写**，加三个键——每个键**只在那个事实存在时**才出现（绝不写 `null`、绝不拿 `false` 顶替）：

| 键 | 值 |
|---|---|
| `errorCode` | `error.code`，与抛出的 `termination.errorCode` 同口径 |
| `rootErrorCode` | `error.errorCode`；**只有**它是非空字符串时才出现（`"unknown"` 是合法值） |
| `details` | **只含引擎自有的白名单键**——`kind` / `droppedMessages` / `droppedRounds` / `attempts` / `budgetExhausted` / `budgetMs` / `spentMs` / `timeoutMs` / `perCallTimeoutMs` / `instanceTimeoutMs` / `round` / `seq` / `tokens` / `bytes` / `transactionSize` / `oversized` / `maxChunkBytes` / `maxChunkTokens` / `chunkIndex` / `calls` / `deadlineMs` / `remainingMs`；值必须是有限 number / string / boolean，其余逐键丢弃 |

四条纪律，每一条都承重：

- **只在 `reason === "failed"` 时出现。** 成功与 `aborted` 保持与今天逐字相同的 `{reason}` 形状。
- **没有那个事实就没有那个键。** 缺值不写键。
- **best-effort。** 补写失败只静默丢弃：终局 reason 不会因此改变（`failed` 不会变成 `persistence_failed`）。
- **中间态是可能的。** 被杀在早写与补写之间的 run，盘上只有 `reason` 没有 `errorCode`——缺席的意思是「这次写盘没赶上」，**从来不是**「这次失败没有根因」。

两条边界值得记住：

- **宿主自造的 `details` 永远不落盘。** 光靠白名单不够——投影还要求这个错误是**引擎自己构造**的（`detailsOwnedByEngine`），所以宿主的错误即使恰好带了白名单键名，也一个字节都不会落盘。
- resume 之后新快照会**从头重建** `termination`（`{reason}`），上一段的 enrichment 不会串进新 run 的盘上形状。

### 2.2 包根导出 `projectCancelledRows`（#1073）

撤回契约第 5 条一直要求：读原始行（`loadRawRows()`）的宿主自己投影取消标记。但包此前只给 `CANCEL_ROW_KIND`——宿主认得出标记行、却投影不出该滤掉的行，而在宿主侧重抄一份标记语义等于第二个口径。

这个导出吃掉**有效**的 `kind: "cancel"` 标记（`targetKey` 为非空字符串的那些；`targetKey` 不可用的标记行原样留着），给被点名的行加 `cancelled: true`，且**没有任何有效标记时返回入参同一引用**。

它**不是** `load()` 的替代品：`load()` 还多一层把消息行折成逻辑消息。需要 `load()` 等价视图的宿主必须自己再跑那层折叠；包不提供合并好的助手。

### 2.3 `KitError` 的 options 只吃五个键（#1081 复审）

`new KitError(code, message, opts)` 只读 `retryable` / `status` / `phase` / `elapsedMs` / `cause`。其余键——尤其是 `details`——**一直是静默丢掉**的，传进去的 `details` 永远到不了 `error.details`。0.37.0 删掉引擎里唯一这么传的那处，并把规则写进契约。

要挂额外事实请用赋值：

```js
const error = new KitError("my_code", "…", { retryable: false });
error.details = { kind: "…" };          // 或 Object.assign(error, { details: {…} })
```

构造函数行为未动——本版只是补文档 + 删一处死参数。

## 3. 本版不变的部分

- **默认值**——不动：`context.summarizerBudgetMs` 仍是 `30 000`，摘要器自身上限仍是 30 s，其余选项的键名、类型、默认值全部不变。
- **失败语义**——摘要器失败仍是**终局**错误（#661）：除「超窗缩输入」外不重试、不降级、不吞错；`termination.reason` / `errorCode` 取值不变。
- **抛出的错误对象**——不变。`termination.errorCode`、`error.errorCode`、`details.kind` / `unpersisted` / 五条预算事实都保持 0.36.0 的含义；新键只存在于**磁盘**上。
- **观察者事件 / 终局 payload**——没有改名、没有删除、没有新增事件，也没有新增 payload 键。
- **落盘格式**——`<runId>.jsonl`、`.recovery.jsonl`、`.partial.jsonl`、`.state.json`、`.status.json` 与 0.36.0 一致，除 §2.1 那三个加法键。

## 4. 在你那边怎么验

- 逼一次摘要器超时，再读 `<runId>.state.json`：`deterministic.termination` 应带 `errorCode` / `rootErrorCode` / `details.budgetMs`，且 `details.timeoutMs` ≤ `details.perCallTimeoutMs`。
- 断言**非超时**失败（比如上游 503）同样带 `errorCode`，而 `details` 可能缺席——三个键是按事实给的，不是按失败类型给的。
- 如果你从盘上归因：主字段仍读 `termination.reason`，把 `errorCode` 当 enrichment——中间态（被杀在两次写盘之间）合法地没有它。
- 没有闸要跑：`npm test` 是本仓唯一的自动判据（`check:*` 脚本与 CI 工作流已在 #961 / #967 删除）。
