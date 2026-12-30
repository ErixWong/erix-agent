# 升级指南：0.44.0（破坏性）——机械折叠替代物删除；折叠只走 LLM，宿主策略必须自报正文

> 版本号为**待用户确认的候选**（`package.json` 仍为 `0.40.1`）。issue #1289（机械折叠退役的收尾，前序为 #1284 / 261130-02 / 261201-07）。

## 改了什么

机械折叠——即没有摘要器正文时引擎**现写一份替代物**（`summarizeFoldedPayload` 那一族）——已从产品路径**删除**。折叠正文今后**只**由 LLM 摘要器（`src/compact/fold-llm.js`）产出，或由宿主自带策略**自报**。三处引擎兜底改为 fail-closed：

| 改前 | 改后（#1289 起） |
| --- | --- |
| `fold-llm` 在摘要之上再产出机械**每折增量**（`mechanicalSummaryText` / `increment` / `incrementOrigin`） | 机械增量删除；普通折只带摘要器**真正写的**那份（`strategyFoldSummary.text`，`origin: semantic`），**不写** `increment`（绝不拿累计体冒充本折增量）。拆轮那一折的 `increment` 是本折自己的 LLM 拆轮正文（`origin: semantic`），从不是累计体 |
| 引擎策略兜底：宿主策略折了却没报正文时**就地现算**一份机械替代物 | 现改为**抛错**——宿主策略折了轮次就**必须**自报 `foldSummary.text`（或旧的顶层 `foldedSummaryText`），否则 run fail-closed（`未自报本折正文`） |
| 引擎定稿兜底：折了轮却没正文时现算一份机械替代物（`computeFactsFallbackText`，`source: "strategy"`） | 改为**抛错**（`本折正文为空`） |
| `pipeline.js` `foldStatistical` 层声称跑了确定性统计折叠 | 保留 id（`compactionStats.layers` 稳定键）但标 **retired**；运行时这里一次都不跑 |
| `fold-summary-journal.js` 把 `source: "strategy"` 映成 `origin: "mechanical"` | `source: "strategy"` 现意为**宿主自报** ⇒ `origin: "host"`（收掉与「不得冒充引擎产物」的矛盾）。`statistical` ⇒ `mechanical` 为历史行保留 |
| `src/index.js` 再导出 `buildFoldNavigationRecord` / `mergeFoldNavigationRecords` | 从**包入口摘除**（BREAKING）。`mergeFoldNavigationRecords` 实现仍留在 `src/compact/fold-statistical.js` 并被内部深路径消费，只是不再从 `.` 可达 |

## 保证不变

* **默认 LLM 折叠路径**：一次常规 `fold-llm` run 产出的 description 与改前**逐字相同**。
* **旧账本逐字读回**：旧折叠行的 `foldedFacts.text` 逐字读回；历史行里的机械替代物首行仍被读路剥掉。唯一的读侧标签位移是**极少数** `source:"strategy"` 历史行的 `origin` 由 `mechanical` 挪到 `host`——**正文**不动（只读兼容只看正文，不看 origin）。
* **基线**：golden 两场景（`single-run` / `crash-resume`）与 `BASELINE_FIXTURE_SHA256` 逐字不动。

## 宿主必须做什么

1. **自带折叠策略必须自报本折正文。** 策略返回 `{ compacted: true, foldedRounds > 0 }` 时，现在必须同时返回**非空**的 `foldSummary: { source, text, … }`（或旧的顶层 `foldedSummaryText`）。折了却不报正文，run 会**抛错**，不再静默收到引擎现算的机械替代物。从不折叠的策略不受影响。
2. **导航记录导出从包入口消失。** `import { buildFoldNavigationRecord, mergeFoldNavigationRecords } from "erix-agent"` 不再解析。引擎折叠时已不再发导航记录，多数宿主可直接弃用；若你保留了自己的那份逻辑就留在自己代码里——`src/compact/fold-statistical.js` 是内部模块，**不是**受支持的公开 import 路径，不要往它上面迁移。

## 如何验证宿主升级正确

* 不传策略的常规 run 仍走 LLM 折叠，折叠 `description` 不变。
* 折了却不自报正文的自定义策略现在会**被拒**（run 抛错，点名 `#1289` / fail-closed），而不是产出机械替代物；同一策略补上自报正文后，写入的 `foldedFacts.text` 即等于自报那份。
* `npm test` 4601 tests / 4586 pass / 0 fail / 15 skipped；`types:build` exit 0；`BASELINE_FIXTURE_SHA256` 不变。
