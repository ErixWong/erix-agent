# ADR-013：guard 章程——机械核对器，不得扩张

> **状态（2026-10-29）——正文用的是已退役拼写。** 本文记录的是**当时**作出的决定。它写于扁平拼写
> 时代（≤ 0.27，而 **0.27 从未发布**），因此正文里的选项名是名称闸口现在当场拒的扁平拼写
> （`timeoutMs`、`toolResultTtl`、`initialMessages` …）。这些扁平拼写已退役；同一个旋钮今天在役的拼写是 `config.*`
> 路径，权威对照表见 `docs/host-consumer-contract.md`。下面正文**一字未改**，这是**有意**的：
> 把决定记录改写成今天的拼写等于伪造历史。

> English version: [013-guard-charter.md](013-guard-charter.md)

- 状态：已决策（2026-09-15）
- **经 ADR-016 修订（2026-09-17）**：guard 不再只核验非重放捕获值，改为对**全部归档工具输出**
  核对终稿显式 `label=value`；来源指向要求与 `rerun_cited` 退役。
- 背景：终稿 provenance gate（guard）在 2026-09-12~14 期间经历多轮"想让它更聪明"的尝试，均被实证否定：
  - **形态 token 扫描**（从终稿散文中猜"哪个字符串是值"）：既**误杀正确答案**（终稿含归档路径 `001-exec.txt` 时把 `001-exec` 当未知值 → 判 `unverified`），又**抓不住真编造**（无 label 的凭空 token → `accept`）。
  - 开启 guard 的有效样本中：`skipped ≈ 93%`、`revised = 0`、`rerun_cited = 0`（几乎空转）。
  - 根因：**从结果（自然语言）反推来源**这一做法本身不可靠——它不是实现缺陷，而是路线错误。
  - 现默认已改为 opt-in（`--final-guard`）。
- 风险：后人（或 agent）会继续给它"加智能"，因为它看起来像"安全机制"，而每次扩张都会重新引入误杀/漏检与复杂度。
- 关联：**ADR-012**（引擎真相 / 模型效率 / 宿主策略）、ADR-010（上下文整形与两个问题域）、`docs/design/2026-09-14-memory-and-compaction-rfc.md` 与两份评审/评估文档。

## 决策（五条章程，适用于所有 guard 类机制）

### 1. 只做精确比对
guard 的输入**限于引擎自己记录的数据**（capture manifest、工件 digest/locator/状态、工具调用元数据），比对必须是**字符串/集合精确相等**（或等价的机械判定）。不得引入任何"近似""相似度""语义"判定。

### 2. 禁止解析模型自然语言
**不得**对终稿做形态匹配、长度/charset 猜测、关键词/正则启发式、意图推断。终稿中只有**显式、格式化、锚定在已知 label/source 上**的声明才可参与比对；其余一律 `skipped`。

### 3. 新增规则前必须先回答"能否在源头消除"
任何"想给 guard 加一条规则"的提案，必须先证明该失败模式**无法**通过源头机制解决：
`折叠 stub（值留在上下文）` / `结构化告知（rerunOf、工件状态）` / `生产者声明（replayable/effect）` / `有界取货（按地址精确返回）`。
**能 → 走源头；不能 → 才考虑加规则，且必须在 ADR 记录为何源头不可行。**

### 4. 新增状态必须有明确消费者
guard 的输出是**状态**（`verified` / `suspect` / `mismatch` / `skipped` / `unverified` / `error` / `rerun_cited`），**不是评价**。
- 禁止输出"质量/合规/是否满足需求"类判断（那属于宿主、测试或人）。
- 每个新增状态必须**在代码或宿主契约中被读取**，否则不得加入。

### 5. 保持 opt-in（代码规模上限已撤销 —— 见修订注）
- guard 默认关闭，由宿主显式开启（`--final-guard` / `ERIX_FINAL_GUARD=1` / 库参数）。
- ~~`bin/final-guard.js` **上限 300 行**（2026-09-14 基线 ≈215 行）。超过上限必须先按第 3 条审查并更新本 ADR。~~ **已作废（2027-01-02，issue #1334）**——这条行数上限已撤销，理由见文末修订注。上一条（默认关 / opt-in）保留；标题里的「代码规模上限」那半句与本条一同作废（标题已于 2027-01-02 改口，issue #1334）。

## 已知边界（明示，不得回避）

- **无 label 的凭空值不可检测**：终稿若编造一个不对应任何已知 label 的值，guard 只能 `skipped`。这不修复也不掩盖——**该风险由宿主/消费者通过归档审计、测试或人工核验承担**（ADR-009 安全分层：本库不提供安全边界）。
- **`skipped` 不等于"没问题"**：它只表示"没有可比对项"。宿主消费契约必须写明：只有 `verified` 才可视为来源已核验（见 README 的 verification 消费契约）。

## 后果

- **正面**：guard 复杂度受控、误杀风险低、责任边界清晰；失败模式被迫在**源头**解决（stub/告知/声明/有界取货），而不是靠事后检测。
- **负面**：牺牲了"看起来更全面"的检测能力，换取可靠性与可维护性；已知的检测缺口（凭空值）必须由上层承担，并以文档明示。
- **约束**：后续任何 guard 相关 PR，评审时**必须对照本章程**；违反第 1/2 条者直接拒绝，违反第 3/4/5 条者需在本 ADR 追加记录。


---

## 修订注（2027-01-02，issue #1334）——撤销规则 5 的 300 行上限

本注**不改动**上面记录的决定；它只撤销规则 5 的一条机械上限并记下理由。

1. **这条上限写下不久就被「拆文件」绕过。** commit `35143dd6`（2026-09-15）把 guard 正文搬进新建的
   `bin/final-guard-support.js`，`bin/final-guard.js` 从 **381 行降到 251 行**——回到上限之下，代码只是换了个住的地方，
   guard 本身没有变小。
2. **今天这个家族是 767 行**（`bin/final-guard.js` 301 + `bin/final-guard-support.js` 466），宿主侧
   （`examples/pi-extension/erix-run-final-guard.js`）**751 行**——约为本条引用的 ≈215 行基线的 **3.6 倍**。
   这条上限从没拦住增长，只把增长搬了个家。
3. **行数不是「不许膨胀」的代理指标，所以它是撤销而不是改成一个家族级数字。** 一个可以用「再开一个文件」满足的
   限制不携带任何信息。真正管住 guard 的是规则 1–4（核验不用 LLM、不做自然语言推断、先问能否在源头消除、每个状态
   必须有消费者）加上对照本章程的评审——规则 3 正是那条「先在源头消除」。
4. **规则 5 前半句保留**：guard 默认关闭，由宿主显式开启（`--final-guard` / `ERIX_FINAL_GUARD=1` / 库参数）。
5. **配套改动**：钉住这条上限的测试（`test/notes-final-guard.test.js` 的 *"final guard stays within the ADR-013 size
   limit"*）已删除；`bin/final-guard.js` 里把「ADR-013 的 300 行上限约束的是本文件」当作拆出 support 文件理由的那条
   注释已改口，不再引用这条上限。
6. **本工单之外、行文仍按旧上限**：`docs/decisions/012-engine-truth-model-efficiency-host-policy_cn.md`（转述）、
   `docs/design/2026-09-15-release-0.5.0-review.md`（dated 评审快照）、`docs/analysis/2027-01-02-deep-audit_cn.md`
   （W5-F58 当时建议改成文件家族级上限；本次已定结论是撤销）。


## 修订注（2027-01-02，issue #1338）——本宪章所管辖的 guard 已删除；规则 1–5 不再约束任何东西

**上面的正文一字未改：本注是追加。** 本宪章所围住的那台机制已从产品移除——final guard 的来源核验（读捕获的工具证据、与完成信封声明的 `findings` 比对、回答 `accept` / `skip` / `revise`）、它的旗标（`--final-guard` / `--no-final-guard` / `ERIX_FINAL_GUARD`）、它的宿主钩子（`finalGuard` / `capabilities.hooks.finalGuard`）、它的旋钮（`finalGuardMaxRetries` / `finalGuardExtend`），以及 `findings` 字段本身。

1. **规则 1–5 失去了约束对象。** 产品里再没有 guard 类机制可供它们约束：规则 1（「只做精确比对」）与规则 2（「禁止解析模型自然语言」）正是被删掉的那次比对所遵守的规则；规则 3（「新增规则前必须先回答『能否在源头消除』」）如今以可得的最强形式被回答——机制本身就在源头被消除了；规则 4（「新增状态必须有明确消费者」）由取代 guard 裁决的三态 `verification` 平凡满足；规则 5（「保持 opt-in」）已无东西可 opt-in。
2. **留下来的东西不归本宪章管辖。** 交付物判据（`files_written_exist`、`files_written_content_not_placeholder`，以及宿主声明的 `{ name, check }` 条目）仍是机械判据，但它们由引擎自己的**交付物闸门**评估：一台没有裁决回调、没有 revise 循环、不读自然语言的终局核验，报 `verified` / `unverified`（`reason: deliverables_failed`）/ `skipped`（`reason: no_checks`），失败时 `termination.reason: deliverables_unverified`。该闸门不继承本宪章的任何授权，也不许有新增机制引本宪章为它扩张的许可证——它的对外形状由 `docs/host-consumer-contract.md`（「终答核验」）钉住，迁移路径由 `docs/host-upgrade-guide-0.45.0.md` 承担。
3. **本宪章作为记录留存。** 它仍是「机械核对器不得长成语义裁判」的理由所在，所以上面正文保持一字未改、规则 1–5 也不在此改写。
