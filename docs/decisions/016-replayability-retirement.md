# ADR-016：可重放（replayable）概念退役，guard 解耦为全量归档核验
> 语言：中文（本文件只有中文版，没有英文对照）。

> **状态（2026-10-29）——正文用的是已退役拼写。** 本文记录的是**当时**作出的决定。它写于扁平拼写
> 时代（≤ 0.27，而 **0.27 从未发布**），因此正文里的选项名是名称闸口现在当场拒的扁平拼写
> （`timeoutMs`、`toolResultTtl`、`initialMessages` …）。这些扁平拼写已退役；同一个旋钮今天在役的拼写是 `config.*`
> 路径，权威对照表见 `docs/host-consumer-contract.md`。下面正文**一字未改**，这是**有意**的：
> 把决定记录改写成今天的拼写等于伪造历史。

> **状态（2027-01-03，issue #1338）——本 ADR 解耦出来的那个 guard 已被删除。** #1338 撤掉了 final guard 本体：provenance 核验、guard 重试上限与 `verification.status === "error"` 这一终态一起下线，`FINAL_GUARD_TERMINATION_REASONS` 集合也因没有读者而删除（`src/loop/termination.js` 里留着这条说明）。今天交付物判据是一个独立的终局闸门，`verification.status` 只有 `verified` / `skipped` / `unverified` 三态（`config.guard.deliverablesTimeoutMs` 是它唯一的旋钮）。本 ADR 关于「可重放概念退役」的判断仍成立。正文一字未改。

- 状态：Accepted（2026-09-17）
- 关联：修订 ADR-012（引擎真相模型）与 ADR-013（guard 宪章）中的可重放部分；承接 ADR-015（上下文卫生统一）；破坏面落在 0.6.0（#111）
- 依据：issue #119；对照证据 docs/harness-comparison/（五家对照 + codex Goals 模式核实）

## 背景

自 0.3.x 起，本引擎围绕"命令是否可重放（幂等）"建了一套确定性机制：四源分类学
（declared / policy / heuristic / unknown）、工具 schema 的 `replayable` 字段、
重跑检测与警示（duplicateCommands + rerunOf）、非重放 exec 的 auto-capture
（捕值入笔记供 guard 溯源）、guard 只核验"非重放捕获值"。

三条证据链在 2026-09 汇合，否定这套设计的必要性：

1. **横对照**：pi / codex / hermes 都没有任何命令幂等分类、重跑检测或值溯源
   机器。hermes 用一句提示语；codex 默认路径截断有损、取回靠重跑；pi 给路径让
   人自己读。四家先验上都不做，且无人报告因此产生故障。
2. **纵实测**：43 轮真实静态分析（PrintServiceCore），auto-capture 0 触发，
   未发生重跑值错配事故。整套捕值机制在实际负载下零产出。
3. **可判定性**："命令是否幂等"不可机器判定。heuristic 正则清单（`$RANDOM` 等）
   只能覆盖显例，分类学是对不可判定问题建的架子——这正是过度设计的定义。
   对照 codex Goals 模式的划分原则：**机器可数的事实（token、turn 数）机器强制；
   不可机器判定的事实留给提示语纪律**。codex 连"目标是否达成"都只用提示语约束。

## 决策

### D1：可重放概念全面退役

删除 replayable 分类学、schema 字段、宿主选项、tool_result 块标记、重跑检测
全家（duplicateCommands / rerunGuidance / rerunOf）、run-state 确定性块的
nonReplayableCaptures / unrecoverableCaptures / archiveFailureCount 字段。

### D2：重跑风险降为提示语

"重跑同一命令可能得到不同的值；需要早期精确值时用 recall 取回"——hermes 同款
一行，进系统提示。不建机器。

### D3：auto-capture 死亡

captureToolExecution、auto 键族、captureCount 全删。显式 notes（note_take /
note_read / note_list）保留——模型主动记录与幂等无关，且是 notes 的本体价值。
skill 文件自包含，recordAutoCapture 留在 skill 内不再被 CLI 调用。

### D4：guard 解耦（ADR-013 修订）

核验范围从"非重放捕获值"扩大为"transcript 全部归档输出"：终稿中显式引用的
`label=value` 必须能在 transcript 的归档输出（toolOutputs / 折叠原文）中找到，
找不到打回。随可重放一起消失的还有 first/rerun 之辨、来源指向机制（note_read
的 artifactRef 溯源保留，显式笔记仍可作来源）。guard 的防伪造职责不变，证据
面反而变大。

### D5：不动的东西

输出卫生（尺寸维度，4096 + toolOutputs 字节保真 + recall 配方）、recall 工具
及契约、折叠机制本体。fold 抽值 stub 的 replayable 过滤删除，改为对全部
tool_result 统一抽值（值锚点不再区分来源）。

## 后果

- **破坏面（0.6.0）**：工具 schema `replayable` 字段、宿主选项
  `toolReplayability` / `nonReplayable`、tool_result 块 `replayable` 标记、
  run-state deterministic.fold 字段收缩、`erix-agent` 库内 replayable 相关
  导出。老 transcript 里带 replayable 标记的块：新代码忽略该标记，向后兼容读。
- **失去的**：重跑值错配从"引擎插警示"降为"提示语提醒 + 模型自觉"。接受此损
  失的依据：横对照四家皆如此、纵实测零事故、提示语成本近零。
- **得到的**：删掉约一个分类学 + 一条捕值链路；guard 更简单、覆盖面更大；
  架构词汇里不再有不可判定的概念。
- resume 兼容：老 transcript 的 deterministic.fold 旧字段由 resume 侧
  `?? 0` 默认值吸收，不需要迁移。

## 补充决定：issue #36 退休 recall 与 bounded-recall（2026-09-20）

issue #36 完成后，`recall` 工具、TranscriptStore 的 recall 能力、
`bounded-recall` 游标协议及其公共导出全部删除；`toolOutputs` 仍作为 transcript
中的完整归档证据保留，用于 checkpoint/resume 与 guard 核验，但不再提供引擎取回通道。
ADR-015 中关于“一个档案、一个 recall 通道”的决策由本补充决定取代。

所有折叠、归档和 final-guard 指针改为可执行的 note-first 动作：先用
`note_list` 查找记录，再用 `note_read` 读取；若值从未记录且无法确定性重算，
必须省略对应的 `findings` 声明，不得猜测或为补全输出重跑有副作用的命令。


---

## 修订注（2027-01-02，issue #1333）——#36 删的是存储层取回通道；今天在役的 `recall_read` / `recall_ask` 是另一个东西

本注**不改动**上面记录的决定；它只把上面两句的适用范围钉清：「不再提供引擎取回通道」与「所有折叠、归档和
final-guard 指针改为可执行的 note-first 动作」。今天 `recall_read` / `recall_ask` 存在、导出且默认挂载，看起来
像 #36 被推翻，其实是**两件同名不同物的事**。2027-01-02 逐条对照 `src/` 与 `bin/` 核实。

1. **#36 删的是存储层那条通道**：`recall` 工具、`TranscriptStore` 的 recall 能力、`bounded-recall` 游标协议及
   其公共导出。**这条通道至今没回来**：`src/` 里没有 `bounded-recall`，也没有对 store 的 `.recall(` 调用。
2. **在役的两个工具是另一层（账本回忆层），不是那个 recall 复活**：
   - `recall_read`（`src/tools/recall.js`）按行主键（round_no + row_key + msg_seq）在**账本原文**上做切片取回
     与 `pattern` 检索，并支持 evidenceRef 逐字回验；
   - `recall_ask`（`src/tools/recall-ask.js`）起一个回忆子代理，在指定轮区间自行 grep / slice，只回答案与
     可回验证据。
   两者由 issue #896 引入，261202 系列把 `recall_ask` 改为子代理 + grep 并设为缺省（commit f97b9fe6，#1052）。
   它们的读口是 `store.load(runId)` 的**全量账本行 + 引擎侧检索**（`bin/cli.js` 的 `readLedgerRows`），而不是
   存储层的 recall 能力；因此不依赖、也不违反上面的补充决定。上面 D5「不动的东西」里的 recall 是当时那个
   工具，它已被 #36 删除；今天是新建的另一层。
3. **导出与挂载**：`src/index.js:165`（`createBuiltinRecallTools`）与 `src/index.js:167`（`createRecallAskTool`）
   导出；自 issue #1194 起两者挂进 CLI **默认**工具面（`bin/cli.js:1317`）。
4. **取回指针的现况**：从「一律 note-first」改为**按工具面条件提示**——折叠 / TTL 占位符与 `recall_ask` 的
   退路文案只在 `recall_read` 确实存在于工具面时才指它，缺席或未知则一个字也不提（issue #1205，
   `src/loop/recall-runner.js` 的 `SUB_NEXT_STEP_NO_RECALL` 变体；系统提示的同款条件化见 issue #1210）。
   notes 侧仍是 note-first 优先：先 `note_list` / `note_read`，笔记没记过且工具面上有 `recall_read` 时才回
   账本逐字检索。
5. 因此上面「不再提供引擎取回通道」应读作：**存储层（TranscriptStore）的取回通道不再提供**；引擎另有一条
   账本回忆通道。ADR-005 的 `recall` 条目处已加同义指引。

另记：本 ADR 文件首部已声明**只有中文版、无英文对照**，故本注只落中文一条，不新增英文孪生文件。
