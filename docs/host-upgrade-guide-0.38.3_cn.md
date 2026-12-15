<!-- doc-version: 0.38.3 -->
# 宿主升级指南：0.38.3
> English version: [host-upgrade-guide-0.38.3.md](host-upgrade-guide-0.38.3.md).

> 范围：0.38.3 补丁切版（issue #1138）。**不删除、不改名、也不为显式配置改默认值。** 有三条引擎侧的
> 尺寸/死线缺省值对「不配置」的宿主改变，摘要器失败多一个 additive 的 `details` 键（`failFast`）。显式传入的
> `maxSummarizerInputBytes` / `summarizerBudgetMs` / `summarizerTimeoutMs` 仍逐字权威。

## 1. 先读这一张

| 如果你…… | 在 0.38.3 |
|---|---|
| 不传 `maxSummarizerInputBytes`、依赖窗口派生的预算 | 缺省不再是扁平常量 48 KiB：变为 `max(49152, floor(tokenBound / 8) * 4)`，其中 `tokenBound = max(1024, floor(budgetTokens) - 2048)`（1 Mi 窗口 ≈ 332 KiB） |
| 分块折叠不传 `summarizerBudgetMs` | 整折死线派生为 `max(30000, 块数 × 15000)`；非分块单发仍 30000 |
| 显式传这些上限（如 station 的 `summarizerTimeoutMs: 60000`、`summarizerBudgetMs: 300000`） | 无变化——显式值逐字权威 |
| 按摘要失败分支 | `summarizer_failed.details.failFast === true` 表示「按实测均速，剩余预算付不起剩余块数」；只从引擎自造的 details 透传 |
| 跑小预算折叠（`budgetTokens` 几千） | 与 0.38.2 相同：派生上限落回 48 KiB 下限，token 上界不当分块上限用 |

## 2. 改了什么

### 2.1 摘要器输入上限按窗口派生（#1138）

`fold-llm` 的缺省摘要器输入字节上限随窗口派生的 token 上界缩放，不再是扁平常量 48 KiB（1 Mi 窗口：49 次
顺序摘要调用 → 约 7 次）。orchestrator 把**派生的字节上限**经引擎内部 `maxSummarizerInputBytes` 交给内置
`fold-llm`；`tokenBound` 本身仍只给 provider summarizer。完全没有窗口配置时上限仍是 49152。

### 2.2 整折死线按块数派生（#1138）

未显式传 `summarizerBudgetMs` 时，分块折叠的整折死线为 `max(30000, 块数 × 15000)`；非分块单发路径仍是
30000。`error.details.budgetMs` / `spentMs` 报实际生效的死线。

### 2.3 提前失败与末发超时（#1138，#1140）

`rollingSummarize` 记录实测单发耗时；剩余预算付不起剩余块数时立刻以 `summarizer_timeout` 失败（终局
`summarizer_failed`，`details.failFast: true`，并带 `observedCallMs` / `remainingChunks` / `wouldNeedMs`）。
最后一发拖过死线返回则归因普通超时（不带 `failFast`）。`details.failFast` 只在错误 details 归属引擎
（`detailsOwnedByEngine === true`）时透传。

## 3. 不需要改的地方

没有导出、选项名、store 签名或依赖变化。`package.json` 的 `files` 随包发 0.38.3 升级指南。显式配置摘要器
上限的宿主无需改动；依赖缺省值的宿主自动获得派生尺寸。
