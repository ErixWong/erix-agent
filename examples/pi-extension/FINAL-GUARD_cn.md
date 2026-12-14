# erix_run — 终稿核验 finalGuard

> English version: [FINAL-GUARD.md](FINAL-GUARD.md).

## 终稿核验 finalGuard（issue #314，默认关）

一句话：**默认关 ⇒ 本扩展不声称任何交付证明；显式开启后拿到的 `verified` 也只证明一件事——终稿里
声明的基点确实来自本次工具返回**。它不是「任务做对了」的盖章（引擎没有交付认证层，见
`docs/host-consumer-contract_cn.md`「终答核验」）。

谓词在 `erix-run-final-guard.js`，分层与工单一致（**不自加硬闸**）：

1. **格式 / 存段（提示词与 guard 双写）**：开启时系统提示词多一段槽位要求，终稿必须依次含
   `## 取证边界` / `## 基点` / `## 结论`（每条带「文件:行」）/ `## 未验证`；缺哪段就在 revise 文案里点名哪段。
   默认关时提示词**一个字节不变**。
2. **基点溯源 = 唯一硬闸**：从「## 基点」抠声明值（反引号包裹 / 裸 SHA / 版本号），在**本次** `messages` 的
   `tool_result` 文本里逐字找（十六进制忽大小写）；**存活窗口里没有再看本次 run 的账本**（#797，见下文
   「证据面」）。两处都找不到 ⇒ `revise`；段里没声明值（写「无」）⇒ `revise`；重试用尽 ⇒ `unverified`
   （`max_retries`；#797 之后还有一种诚实的 `not_in_ledger`）。**任何分支都不 accept**（fail closed）。
   assistant 自己复述过一遍不算取证（**只看 `tool_result`，换了证据面也不松动这条**）。
   ⚠ **基点段写命令名 ⇒ 必然打回**（#787）：反引号里的东西一律会被
   当成声明值，而取证面里只有命令的**输出**、没有命令字符串——
   那条「我据以取证的命令」写进「## 基点」就永远找不到。
   重跑多少次都一样：缺的不是取证，是那一行的形状。
   **命令名属于 `## 取证边界`**：那一节只交代跑了什么，不参与溯源。
   提示词的基点条目与 revise 文案都带同一组正反例，共用一个常量：
   `BASE_EXAMPLE_HINT`（`examples/pi-extension/erix-run-final-guard.js`）——
   正例是一行「- <值>」，反例就是把命令名反引号起来写在基点段。
3. **比值 / 总量只提醒**：`1:N`、百分比、「总计」类进 `diagnostics.finalGuard.ratioFlags`，**不硬拒**。
4. 「至少一条非文件系统探针」**不做**（一条 `date` 就能糊弄）。

### 证据面：存活窗口 ∪ 账本（issue #797）

一句话：**`payload.messages` 就是被上下文压缩改写的那一份**。拿「终稿声明的字面值能不能在 `messages`
的 `tool_result` 里逐字找到」当硬闸，等于惩罚「取证发生在折叠之前」的 run：值在 `appendRound` 那一刻就
逐字进了账本，压缩把它从存活窗口拿走之后谓词就再也看不见它。真机一例（`/tmp/762/segment-09`，68 轮、
62 轮折 57 层）：「## 基点」里那个值在第 23 轮的 `tool_result` 里**逐字在账**，三次 attempt 全被判「本次
工具返回里逐字找不到」⇒ 用尽 ⇒ `unverified / max_retries`。**模型照提示词做了，是谓词看不见**。

现在的取证面是**存活窗口 ∪ 本次 run 的账本**，两条并集里都找不到才算找不到：

- **账本的读在宿主**（`erix-run-core.js` 的 `readLedgerEvidence`，只递 `store` 这个注入端口）：优先
  `store.loadRawRows`（原始行，每条 `tool_result` 逐字在账）→ 没有就回落 `store.load`（折叠后的行）→
  两个都没有就是**没有账本**。谓词层依旧不读盘（`buildLedgerEvidence` 只收纯数据），且**只在开了
  `finalGuard` 时才建这条读口** ⇒ 默认关的载荷与选项面一个字节都不多。
- **判据不另开一套**：账本行的命中判定复用同一条 `isBaseTraceable`（依旧只看 `tool_result`）；「同一个值
  在折叠前后都命中」取**最新**那次。
- **折叠事实只从账本推**：`foldRows` = 带 `foldedRoundRange` 的行数，`foldCeiling` = `max(foldedRoundRange.to)`
  （最后一次压缩折到哪一轮）；账本里没有折叠行 ⇒ `foldCeiling` 是 **`null`**（本次**没观察到**压缩，
  不是「折到第 0 轮」）。
- **`diagnostics.finalGuard.evidence`** 逐条记 `source`（`"messages"` = 存活窗口里就有 / `"ledger"` = 只在账本）、
  `round`（账本里命中那一轮的轮号）、**`survivesLastCompaction`**（这个值在最后一次压缩**之后**还活不活）：
  命中轮号 > `foldCeiling` ⇒ `true`；≤ ⇒ `false`；没观察到压缩 ⇒ **`null`**（既不是 `true` 也不是 `false`）。
  这一项只给人读「误判发生在折叠前还是折叠后」，**不参与判据**。
- **诚实的终局**：四条同时成立才把 `verification.reason` 改写成 `not_in_ledger`（引擎原值留在
  `verification.engineReason`）：① 引擎给的是 `unverified` + `max_retries`；② 末次 attempt 有一批「两处
  都没有」的字面值（`notInLedgerBases` 非空）；③ 账本读全了；④ 观察到了压缩。**只动 `reason` 一个键**：
  `status` 仍是 `unverified`（**没新增状态取值，也没新增事件类型**），`guardVerdict` / `metrics` 原样；
  四条有一条不成立就逐字回到今天的 `max_retries`（判据本体：`honestVerificationReason`）。
- **账本不完整 ⇒ 不许下 0 命中的结论**：读失败 / 探针缺席 / 行超限截断三种形态都只让 `ledgerComplete`
  为 `false`、让终局面那一行写下「账本不完整」，行为逐字回到今天的 `max_retries` —— **宁可留旧原因，
  也不造新假话**。
- **两个上限**（照 #386 的纪律：载荷有界且**不许静默**）：证据面 `LEDGER_EVIDENCE_ROW_LIMIT = 4000` 行
  （次序只有一种：**先保留最新的 N 条原始行**（`slice`），**再由这批行构造证据面**——折叠事实与
  `truncated` 标记都在这一步算；超限置 `truncated` ⇒ 账本不完整 ⇒ 不说 `not_in_ledger`）；diagnostics
  清单 `LEDGER_LITERAL_LIMIT = 20` 条（超限置 `literalsTruncated`，只丢清单条目、**不丢判定**）。
- **元数据的唯一生产者就是 `buildLedgerEvidence`**（R2 F1）：不论账本是从 `store` 探针读回来的、
  还是注入读口返的行数组、还是注入的一个「成形证据」对象，后者只许贡献**两样东西**——它的 `rows`
  与它的 `source`；`ledgerComplete` / `truncated` / `foldCeiling` / `foldRows` **一律重算**。
  否则调用方递一份 `{rows: [], ledgerComplete: true}` 就能把上面那条「不完整 ⇒ 不下结论」的纪律
  饶过去，`rowLimit` 也会一起被绕过（守网：P9 / H7）。注入函数自己抛错被读口吞成
  `source: "injected:error"` 的不完整证据（R2 F2；读口那句「永不抛」因此是真的，守网：P10）。
  同理，**0 行的账本也不是证据面**：读到空仍然是「读到」（`source` 与「账本 0 行」会照实写出来），
  但从空账本推不出「全账本 0 命中」⇒ `ledgerComplete` 是 `false`。
- **判据 ② 的机器判法是「折叠后是否还有一处命中」**，不是「首次出现在哪一轮」（R2 F4）：
  `evidence.bases[]` 里 `round` 与 `lastRound` 都是**最后一次**命中的轮号（向后兼容），
  `survivesLastCompaction` 就是 `lastRound > foldCeiling`；`firstRound` 是**诊断项、不是闸门**，
  它与 `lastRound` 不同时终局面那行会写明「首次命中第 X 轮（≤ 水位）／最后一次第 Y 轮」，
  让人看得见「只剩重复命中」这个自指回显风险。不用「首次出现轮」当闸门有两个理由：真机样本
  （`/tmp/762/segment-09`，值在 r23/r59/r61 与 r67 都有、水位 62）会被它误判成「没有存活证据」；
  而它与 issue 自己的反向证（取证在折叠前、终稿在折叠后 ⇒ 修后必须 `accept`）直接冲突。
  守网：P7（两者不同）、P8（只在折叠前命中 ⇒ `survivesLastCompaction:false` 但**仍 accept**）。
- **注入面（不是工具参数）**：`deps.finalGuardLedger` 缺省 = 开；`false` = 关掉账本回落（只留
  `ctx.messages`，即修前口径 —— 反向证的第二半就是它）；函数 = 替掉默认读口（它的返回值**一律被重建**，
  见上一条）。`deps.finalGuardLedgerRowLimit` 给小上限，用来造「截断 ⇒ 不下结论」那一格。
- **已知局限（不在本单解决）**：谓词依旧没有**出处链**——账本里那条含字面值的 `tool_result` 很可能只是
  对自家报告的 `grep`（自指回显也算「可溯源」），续跑时前段轮次取到的值同样算「本次 run 取证」。要修
  出处链得改判据，会动摇 #787 已钉下的口径（`docs/host-consumer-contract_cn.md`「`verified` ≠ 出处链」），
  另开单。
- **反向证两半同时在套件里**：H1（预置折叠前取证行 + 存活窗口不含该值 ⇒ `accept` ⇒ 终局 `verified`）与
  H2（**同一棵 fixture** 只加 `deps.finalGuardLedger: false` ⇒ 重新红成 `final_guard_unverified` +
  `unverified/max_retries`）⇒ 咬的确实是证据面，不是别处。R2 还多一格反向证：H7（同一棵 fixture 把读口
  换成一份**自称完整、其实 0 行**的成形证据 ⇒ 仍得 `max_retries`，不许 `not_in_ledger`）。格子清单：谓词层 P1–P6 在
  `erix-run-final-guard.test.mjs`，宿主层 H1–H6 在 `test/examples/erix-run-core.test.js`。

### 交付物判据的两种语义：布尔 vs 命名（issue #391）

`requireDeliverable: true` 与 `deliverablePaths: [...]` **不是同一个判据的粗细两档**，它们回答两个不同的问题，
所以两个都留：

| 参数 | 它问的问题 | 判据 | 模型什么都不声明时 |
|---|---|---|---|
| `requireDeliverable: true` | 「**你说过要写的东西**还在盘上吗」 | `createDeliverableChecks()`：读 `fileWrites`（原始写路径） | **通过**（空集合 `every()` 恒真） |
| `deliverablePaths: ["report.md"]` | 「**这次任务要求的这些文件**在盘上吗」 | `createNamedDeliverableChecks()`：读宿主声明的清单 | **不通过**（判据与模型说了什么无关） |

- **为什么布尔那条不够（#391 的原始症状）**：`fileWrites` 是「模型自己声明过的写路径」台账。模型一次工具
  都没调、什么都没声明时它是空数组，判据 `every()` 空集恒真 ⇒ 终局 `verification.status = "verified"`。
  它判的是**没撒谎**，不是**做了事**。「必须交付 `report.md`」只能靠命名路径：那是一条宿主清单，与模型的嘴无关。
- **为什么命名那条也不替代布尔**：命名路径要求宿主事先知道要交付什么。探索型任务里宿主不知道文件名，
  但「别声称写了 A 却把 A 写坏/写丢」仍然要核 ⇒ 两条可以同时给（两个都给了就是两条都核，条数相加）。
- **判据本体只有一份**：两个工厂都在 `bin/final-guard.js`（`createDeliverableChecks` / `createNamedDeliverableChecks`），
  CLI 与扩展复用同一份，不手抄第二份口径。**宿主仍然不能塞自定义 `check` 函数**——跨扩展边界传函数不安全
  （pi 序列化 `details` / `structuredContent`，扩展装载面不是数据通道），所以这里只有「命名」这一种扩展方式。
- **`cwd` 是宿主的责任**：命名判据里的相对路径按判据收到的 `facts.cwd` 解析，而引擎**不补、不 `chdir`、不检查
  它存在**。宿主没接线 ⇒ 判据拿到 `undefined` ⇒ 恒 `ok:false`（这正是 #391 的原始症状，
  `docs/host-upgrade-guide-0.24.0.md` §9 有对偶两格的配方）。绝对路径不需要 `cwd`。
- **已知局限（布尔那条）**：`fileWrites` 里存的是模型给的**原始**路径。模型写相对路径而宿主 `cwd` 与进程
  工作目录不同时，`existsSync(原始路径)` 会按进程 cwd 解析 ⇒ 可能误判。要「这个路径必须在盘上」就用命名判据。

### 最坏开销与两个坑（为什么不能靠默认值）

- **成本**：最坏多 **≤2 个模型往返** + **≤3 次 guard 等待**（每次 ≤ `finalGuardTimeoutMs`）；声明了
  `requireDeliverable` 时每次 attempt 还要先跑一遍判据、判据也吃同一个 `finalGuardTimeoutMs`
  ⇒ 上限翻倍（1 条判据 = `3 × (10s + 10s) = 60s`，未声明时仍是 `3 × 10s = 30s`）。次数、累计墙钟、
  revise 轮数都在 `diagnostics.finalGuard`（接在 #313 那棵树下，不另起顶层字段），终局面另起一行
  `finalGuard calls=… 累计等待=…ms … verification=…`；没开启时那一行是 `finalGuard=disabled`，不假称已通过。
  引擎自己的 `guardMetrics` 仍在 `verification.metrics`，两边各带 `source`，不拿宿主计数冒充引擎计数。
- **坑 ①（宿主自己把核验掐死）**：引擎只在**轮边界**查截止时间（`orchestrator.js` 的 `remainingMs`），
  stop 判定 → guard 之间**没有** deadline 检查；而本层那根 `setTimeout` 硬 abort 挂在 `params.timeoutMs` 上
  （`runErixRun`）。靠引擎默认 `3 × 30s`，guard 等待全落在宿主定时器过期**之后** ⇒ **钱花了、`verified` 拿不到**。
  处理：开启时**显式**下发 `finalGuardTimeoutMs=10000`，并把硬 abort 往后挪 `finalGuardWorstCaseMs(...)`
  ——未声明判据 `3 × 10000 = 30000ms`，声明 1 条判据 `3 × (10000 + 10000) = 60000ms`（下发给引擎的
  run 截止线不动，不拿它掩盖开销）。回归用例：run 截止线 1s、谓词跑 1.2s ⇒ 仍须 `verified`。
- **坑 ②（谓词是异步的）**：包装器必须 `await` 谓词，否则 Promise 被当成决策交给引擎 ⇒ `invalid decision`
  ⇒ `verification.status` 是 `error`（本单真踩到过，有用例钉着）。

### 红线：其它面一律没动

- 引擎一字未改：`src/loop/termination.js`、`src/loop/orchestrator.js`（`finalGuardMaxRetries` 默认 2、
  `finalGuardTimeoutMs` 默认 30000、`FINAL_GUARD_NON_CONTINUABLE_REASONS` 三个原因）。
- **#797 同样一字未改引擎**：`src/` 与 `bin/` 零字节（账本读口与 `not_in_ledger` 的改写全在宿主）。
  `verification.status` 的取值集合没动（`verified|skipped|unverified|error`），事件面没新增类型，只多了一个
  `verification.reason` 取值 `not_in_ledger`（那一格里引擎原值挪到 `verification.engineReason`），以及
  `diagnostics.finalGuard` 下追加的 `evidence` / `notInLedgerBases` / `ledgerComplete` / `compactionObserved`
  / `ledgerSource` / `ledgerReadError`。异步面 `erix-run-jobs.js` 整块投 `payload.verification` ⇒ 自动同形。
- 真机 e2e 默认段仍断 `skipped`，只**新增**一条「显式开启 ⇒ `verification` 不再是 `skipped`」（`ERIX_E2E_MODEL=1` 才跑）。
