# 升级指南：0.45.0（破坏性）——final guard 删除；交付物判据独立成终局闸门

> issue #1338（连带 #1331 / #1334 / #1335）。本次发布之前 `package.json` 为 `0.44.0`。
> 消费契约见 `docs/host-consumer-contract.md`（"Final-answer verification"）与中文孪生
> `docs/host-consumer-contract_cn.md`（「终答核验」）。

## 改了什么

final guard 原本有两半。**A** 是来源核验：读捕获的工具证据，与完成信封声明的 `findings` 比对，回答
`accept` / `skip` / `revise`。**B** 是交付物机器判据。**A 被删除；B 留下并且不再挂在 A 上**——判据从此
是引擎自己的终局闸门，不需要任何宿主回调就会被读到。

| 改前 | 改后（#1338 起） |
| --- | --- |
| `--final-guard` 启用 guard、`--no-final-guard` 是兼容性 no-op、`ERIX_FINAL_GUARD=1` 让两种 CLI 模式都开启 | **三者全删**。既没有 guard 旗标也没有 guard 环境变量；再传 `--no-final-guard` 是「未知道具选项」的用法错误，不再是 no-op |
| `finalGuard`（顶层）/ `capabilities.hooks.finalGuard` 是宿主回调，收 `{ finalText, findings, messages, round, rounds, signal, termination }`，答 `accept` / `skip` / `revise` | **两个面一起删除**。回调消失后 `capabilities.hooks` 是 **16 个回调**（外加形态多态旋钮 `recoveryHint`），顶层扁平选项名单少一个名字（26 个） |
| `finalGuardMaxRetries`（默认 `2`）约束 revise 循环 | **删除**——没有裁决就没有可修订的东西，也没有可重试的东西 |
| `finalGuardExtend`（默认 `false`）把 `max_rounds_cap` / `continuation_exhausted` 上没过的判据接成额外轮次 | **删除**——补齐轮（issue #435 / #436）是引擎行为、不需要 opt-in，且沿用同一套三道边界（一个 run 一次、governor 闸门、预算闸门） |
| `config.guard.finalGuardTimeoutMs` 是每次 guard 调用的截止线 | **改名 `config.guard.deliverablesTimeoutMs`**（取值与默认值 `30000` 不变；非正/非有限值回落默认值），并且它现在约束的是**每一条判据** |
| `config.guard` 有三个叶子 | **只剩一个**：`deliverablesTimeoutMs` |
| `verification.status` ∈ `skipped` / `verified` / `unverified` / `error` | **三个状态**：`skipped` / `verified` / `unverified`。`error` 不再有生产者——抛错、挂住或返回垃圾的判据是**判据没过** |
| `verification.reason` 曾有十种拼写（`no_final_guard`、`no_capture_evidence`、`no_extractable_candidates`、`machine_only`、`pending`、`non_continuable`、`max_retries`、`guard_error`、`timeout`、`error`） | **两个值**：`deliverables_failed`（判据没过或闸门超时）与 `no_checks`（没有任何判据生效）；`verified` 时不带该字段 |
| `termination.reason === "final_guard_unverified"` | **改名 `"deliverables_unverified"`**。`aborted` 仍优先于它，判据过的 run 保留自己的 reason |
| `onEvent` 事实 `type: "final_guard"` 带 `action: "accept" \| "skip" \| "revise"` 与其后的降级裁决 | **改名 `type: "deliverables"`**，裁决字段删除：它记录闸门结果，不记录一次主观判断 |
| `verification.metrics` 混着 guard 键（`verified` / `skipped` / `revised` / `unverified` / `guard_error` / `guard_extensions` / `deliverables_machine_only`），由 guard 的 `guardMetrics` 记账喂进来 | 整个对象由引擎自己的 **`verificationMetrics`** 计数器产出：`deliverables_checked` / `deliverables_failed`，外加**只在**真补过一轮时出现的 `deliverable_gap_rounds` |
| 完成信封带 `findings`（`label -> 精确值` 映射），guard 拿它去比对归档值 | **信封的 `findings` 删除**。`selfReport` 保留 `{ done, summary, output }`。一个必须成立的值现在声明成一条读引擎事实的判据 |
| `--require-deliverable` / `--require-deliverable-content` **必须与 `--final-guard` 同用**（`requireDeliverable` / `deliverablePaths` 与宿主 `deliverables` 判据同理），单独给是用法错误（exit 1） | **独立成立**。闸门直接读判据，判据旗标单独给就够，那条配对错误消失 |
| `createFinalGuard`、读捕获/清单、`inspectRun`、`findings` 比对与 revise 循环构成 CLI 侧检查器（`bin/final-guard.js` + `bin/final-guard-support.js`） | **删除**：产品里不再有来源核验器。支撑 `files_written_exist` / `files_written_content_not_placeholder` 的机械工厂作为闸门判据留下 |
| `erix_run` 宿主示例带 `finalGuard` 开关：`examples/pi-extension/erix-run-final-guard.js`（751 行），文档在 `FINAL-GUARD.md` / `FINAL-GUARD_cn.md`，配套 `erix-run` 的 `finalGuard` 参数与 `FINAL_GUARD_TIMEOUT_MS` / `FINAL_GUARD_WORST_CASE_MS` / `inspectFinalDraft` / `FINAL_DRAFT_SECTIONS` 接线 | **删除**：示例文件与两份文档一并移除，`erix-run` 不再接受 `finalGuard` 参数 |

## 保证不变

* **判据本身。** `deliverables` 仍是 `{ name, check }[]`，仍至多 **20** 条，名字仍须非空且唯一，`[]`
  仍等于「未声明」，fail-closed 结果表一字未改（`invalid_result` / `threw` / `timeout` 都记 `ok: false`）。
* **两条自带机械判据及其措辞。** `files_written_exist`（被声明的路径都要在盘上，盲区算「没写过」）与
  `files_written_content_not_placeholder`（存在、可读、非空、不整篇只是占位符；正文只是*含有* `TBD`
  按设计通过）。
* **补齐轮的形态**（issue #435 / #436）：只在 `judge_done`、`max_rounds_cap`、`continuation_exhausted`
  上给，**一个 run 至多一次**（占用落盘的一次性旗标），受 governor 的 `extensionAllowed` 与预算闸门拒绝，
  `stall` 永远不给，且它**不**改写 `termination.reason`。一条判据都没声明的 run byte-for-byte 不变。
* **闸门的事实。** `fileWrites`、`fileWritesBlind`、`fileWritesBlindToExec`、`execWriteCount`、
  `execWriteUnresolvedCount`、`cwd`（外加 run 形态字段 `filesWritten`、`toolStats`、`taskBrief`、
  `selfReport`、`finalText`、`attempt`、`rounds`）就是判据过去读的那批字段；`cwd` 仍是 `config.run.cwd`
  的纯透传，宿主没传时该键缺席。
* **`aborted` 永远优先**，`deliverable_blind` 事实（issue #881）仍报告「判不了」的闸门，CLI 退出码语义
  不变：`0` 已验、`2` 未验、`4` 没查、`5` 失败终局。退出码 `3` 失去生产者（`error`），成为已退役编号。
* **收尾协议除 `findings` 之外的部分**：顶层 JSON 信封、`wrapup: false` / `ERIX_NO_WRAPUP_INSTRUCTION=1`，
  以及归一化器的「只许搬运」规则（issue #406 B2-b：归一化出的值必须逐字出现在模型自己的文本里，否则丢弃）。

## 宿主必须做什么

1. **删掉旗标与环境变量。** 从脚本、包装器与 CI 里去掉 `--final-guard`、`--no-final-guard`、
   `ERIX_FINAL_GUARD`。没有替代品：开关现在就是判据旗标本身。
2. **删掉回调。** 去掉 `finalGuard` 选项（顶层或 `capabilities.hooks.finalGuard`），连同
   `finalGuardMaxRetries` 与 `finalGuardExtend`。两个残留旧名的扁平写法照旧当场被拒。
3. **改名超时叶子。** `config.guard.finalGuardTimeoutMs` → `config.guard.deliverablesTimeoutMs`
   （数字不变、默认不变）。`config.guard` 再没有别的叶子。
4. **把核验分支重读成三态。** `verified → 0`、`unverified → 2`、`skipped → 4`，并删掉 `error` 分支：
   本版起抛错或挂住的判据一律上报 `unverified` / `deliverables_failed`。`skipped` 要当「没查」，
   永远不许当证明。
5. **改名 reason 与事件。** `termination.reason === "final_guard_unverified"` → `"deliverables_unverified"`；
   `onEvent` 分支 `final_guard` → `deliverables`。闸门结果读 `verification.status`，不要再读 `action`
   字段（它不存在）。
6. **换掉你读的指标键。** `guardMetrics` 现在是 `verificationMetrics`，guard 那组键由
   `deliverables_checked` / `deliverables_failed`（+ 只在补过一轮时出现的 `deliverable_gap_rounds`）取代。
   **计数器不是裁决**：永远不要从它派生状态。
7. **把 `findings` 变成判据。** 过去靠声明 `label -> 精确值` 来证明的东西，现在要对着事实核：

   ```js
   // 改前：信封声明 findings.nonce，guard 去归档里查这个值
   // 改后：声明一条判据
   deliverables: [
     { name: "nonce-in-report", check: (facts) =>
         readFileSync(path.join(facts.cwd, "report.md"), "utf8").includes(expectedNonce) },
   ]
   ```

   正文通道继续用 `selfReport`（`{ done, summary, output }`），它没变。
8. **判据旗标单独用。** `erix chat --require-deliverable report.md "<prompt>"` 与
   `erix chat --require-deliverable-content "<prompt>"` 现在都不需要任何 guard 旗标，
   `requireDeliverable` / `deliverablePaths` / 传给 `runToolLoop` 的 `deliverables` 判据同理。
   `--cwd <dir>` 继续作为闸门事实里带的 `cwd`。
9. **`erix_run`（examples/pi-extension）的宿主：** `erix-run` 的 `finalGuard` 参数已删除，
   `erix-run-final-guard.js` 与 `FINAL-GUARD.md` / `FINAL-GUARD_cn.md` 都不再存在，指向它们的 import
   与文档链接必须去掉。

## 怎样确认宿主升对了

* `grep -rn -- "--final-guard\|ERIX_FINAL_GUARD\|finalGuard\|final_guard\|findings" <你的宿主>`
  除了说明本次升级的注释之外没有命中。
* 带 `--require-deliverable report.md` 且 `report.md` 存在时退出 **0** 且
  `verification.status === "verified"`；文件缺失时退出 **2**，`unverified:deliverables_failed`。
  只有停机是预算类停机（`max_rounds_cap` / `stall` / `continuation_exhausted`）时 `termination.reason`
  才会变成 `deliverables_unverified`；`end_turn` / `judge_done` 停机保留自己的 reason。
  **不带**任何 guard 旗标的这一对就是预期形态（issue #1338 删掉了那条用法错误）。
* 一条判据都没声明的 run 退出 **4**，`verification = { status: "skipped", reason: "no_checks" }`——
  旧的 `no_final_guard` / `no_capture_evidence` 不该再出现在任何地方。
* `verification.status` 永远不读 `error`；`verification.reason` 永不是 `guard_error` / `machine_only` /
  `pending` / `non_continuable` / `max_retries` 中的任何一个。
* 停在 `judge_done` 且有判据没过的 run 恰好出现一次
  `verification.metrics.deliverable_gap_rounds`（判据全过的 run 不带这个键），而 `termination.reason`
  仍是 `judge_done`——补轮从不改写 reason。
* 事件流里有 `type: "deliverables"`，没有 `type: "final_guard"`。
