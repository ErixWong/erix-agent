<!-- doc-version: 0.36.0 -->
# 宿主升级指南：0.36.0
> 英文版：[host-upgrade-guide-0.36.0.md](host-upgrade-guide-0.36.0.md)。

> 范围：0.36.0 这一版切割。**本版不删、不改名、不改任何默认值。** 它补的是摘要器超时背后的那几个数：
> 引擎早就把它们算出来了，但只有一句话带着它们，于是宿主只能从
> `fold summarizer timed out after 12411ms` 里抠数字——而那个数是**整折死线还剩多少**，不是宿主配的超时。
> 同一小时里两个宿主都把它读成了自己的配置，各自用 `resume` 重试，各白烧一次。已在跑的进程不做原地迁移。

## 1. 先看这里

| 如果你的情况是…… | 那么 0.36.0 里 |
|---|---|
| 用正则从 `error.message` 里抠 `timed out after <n>ms` | 别抠了：读 `error.details`（§2.1）。那句里的数是整折死线的剩余量，不是你配的超时 |
| 把 `summarizer_failed` 的超时读成「我的超时设置错了」 | 比 `details.timeoutMs` 与 `details.perCallTimeoutMs` / `details.budgetMs`（§2.2）——「预算用完了」与「模型真慢」是两个诊断 |
| 用 `termination.errorCode` 去查根因分类 | 终局那个字段装的是**包装码**（`summarizer_failed`），根因码在 `error.errorCode`（§2.3） |
| 通过 `capabilities.ports.strategy` 注入自己的 `summarizer` | `timeoutMs` / `instanceTimeoutMs` 只有内置摘要器会戳（§2.4）：它们缺席就按缺席读，**不许**当成等于 `perCallTimeoutMs` |
| 只见过短的折叠 | 分块滚动路径上事实一样在，且 `spentMs` 含超窗重试花掉的时间（§2.5） |

## 2. 本版新增

### 2.1 终局 `summarizer_failed` 上带五条预算事实（#1074）

`error.details` 现在带着整折的预算账。每个键都是**可选的，没有那个事实就没有那个键**——绝不出现
「拿猜出来的值顶上」的键：

| 键 | 含义 | 谁给 |
|---|---|---|
| `budgetMs` | 整折死线（`context.summarizerBudgetMs` 解析后的值） | 引擎；只要这一折有死线，**每一条** `summarizer_failed` 都带 |
| `spentMs` | 从死线建立那一刻算到失败那一刻的毫秒数——**含**超窗重试烧掉的时间 | 引擎；条件同上 |
| `timeoutMs` | **这一发实际生效**的超时（`min(perCall, 实例上限)` / `perCall ?? 实例默认` 归一化之后） | 内置摘要器戳在错误上 |
| `perCallTimeoutMs` | 调用方按剩余预算传下去的那个值 | 内置摘要器戳得到就戳；戳不到时用引擎自己记的「发出去的值」 |
| `instanceTimeoutMs` | 实例默认（30 s）或宿主显式配的上限 | 内置摘要器戳在错误上 |

`details.kind`（`timeout`）、`error.errorCode`（根因码，如 `summarizer_timeout`）与
`error.details.unpersisted` 口径不变；新键全是加法。

### 2.2 三个数怎么读

解析规则有三个分支，用数字就能认出是哪一支——不需要一个会与数字失步的枚举：

| 形状 | 发生了什么 | 你该做什么 |
|---|---|---|
| `timeoutMs === perCallTimeoutMs` | 这一发拿到的就是整折死线的剩余量 | 抬 `context.summarizerBudgetMs`，或者把这一折做小 |
| `timeoutMs < perCallTimeoutMs` | 被实例上限夹住了（只有宿主显式给了 `summarizerTimeoutMs` 才可能） | 卡住的是那道上限，光抬预算没用 |
| `perCallTimeoutMs` 缺席 | 整折没有死线，走的是实例默认 | 你本来期待有死线的话，去查预算为什么没配上 |

### 2.3 包装码与根因码

有两个同名 `errorCode`，**值是否相同取决于错误有没有被包装**：`termination.errorCode` 就是 `error.code`
原样——在 compaction 这一族里它是包装码（`summarizer_failed`），而在 `rate_limited` 这类未被包装的错误上
它**就是**根因码；`error.errorCode` 则始终是根因自己的 `code`（`summarizer_timeout` /
`summarizer_empty_summary` / `unknown` …）。所以 `termination.errorCode === error.errorCode` 是**合法状态**，
不是重复写。0.36.0 把「两者同名不同层」写明，因为拿终局字段去查根因分类的宿主会以为分类丢了。
**没有改名**——改 `errorCode` 对每个按 `summarizer_failed` 分流的宿主都是破坏性变更。

### 2.4 宿主注入的摘要器什么都不戳

`timeoutMs` 与 `instanceTimeoutMs` 产生在「知道生效值」的那一处——内置摘要器内部。你注入自己的
`summarizer` 时没人戳它们，所以**这两个键缺席**。`perCallTimeoutMs` 不一样：引擎总会记下它发出去的值，
所以这个键还在。于是 `timeoutMs` 缺席的意思是「生效值未知」，**从来不是**「它等于 `perCallTimeoutMs`」，
引擎也绝不拿后者顶替前者。

### 2.5 两条折叠路径都覆盖，重试也计入

事实在非分块路径与分块滚动路径上都会产出（折叠负载超输入上界后走的就是分块路径，也正是真机上最容易超时的
那一折）。`spentMs` 从整折死线的起点算起，所以超窗重试那一发失败时报的是**两次尝试**合起来烧掉的时间，
不是只算第二次。

## 3. 本版不变的部分

- **默认值**——不动：`context.summarizerBudgetMs` 仍是 `30000`，内置摘要器的自身上限仍是 30 s，
  其余选项的键名、类型、默认值全部不变。
- **失败语义**——摘要器失败仍是**终局**错误（#661）：除「超窗缩输入」外不重试、不降级为机械折叠、不吞错。
  `termination.reason` 仍是 `failed`，`termination.errorCode` 仍是 `summarizer_failed`。
- **既有诊断字段**——`details.kind`、`error.errorCode`、`details.unpersisted`、`details.droppedMessages`、
  `details.droppedRounds`、`details.attempts`、`details.budgetExhausted` 含义不变，仍是「没有值就没有键」。
- **观察者事件 / 终局 payload**——没有改名、没有删除、没有新增事件。
- **落盘格式**——不变：`<runId>.jsonl`、`.recovery.jsonl`、`.partial.jsonl`、`.state.json`、`.status.json`
  与 0.35.0 逐字一致。

## 4. 在你那边怎么验

- 用一个极小的 `context.summarizerBudgetMs` 逼出一次超时，断言 `details.budgetMs` 等于你配的那个值、
  `details.spentMs` 是个数字——这一对才是「死线是问题」而不是「模型慢」的证据。
- 断言**非超时**的 `summarizer_failed`（比如上游 503）同样带 `budgetMs` / `spentMs`，且
  `"timeoutMs" in details === false`——那两个是整折事实，不是单发事实。
- 如果你注入自己的摘要器，断言它失败时 `"timeoutMs" in details === false`，并且只把
  `perCallTimeoutMs` 读成「引擎要了多少」。
- 没有闸要跑：`npm test` 是本仓唯一的自动判据（`check:*` 脚本与 CI 工作流已在 #961 / #967 删除）。
