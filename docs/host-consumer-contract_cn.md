> 英文版：[host-consumer-contract.md](host-consumer-contract.md)。


## 折叠后的历史块形状（issue #1027，refactor-261201-07；issue #1174 已恢复到设计稿）

**面向宿主的行为变化**。折叠之后引擎往模型上下文里注入的是
`docs/design/2026-11-27-context-and-fold-shape.md` §3.1–3.5 的**四层梯度**历史块
（块以 `【历史层·v1】` 字面开头作为身份）：

- **详细日志**（历史预算的 60%）：`第 a–b 轮 · <title>：<description>`；最新一折在前，
  一折一行，每一行**整条装**（装不下就降档，绝不夹断）；无 title 的折渲染 `第 a–b 轮：<description>`。
- **遥远的回忆**（30%）：更老那一折只给 title 的行 `第 a–b 轮 · <title>`。
- **分组行**（余额）：`第 a–b 轮 · 共 n 折`，组内区间有缺口时追 `（不连续）`。
- **白板**（`runs.board`）在调用方传了 `board` 时才在最前：`renderHistoryLayers` 的 `board`
  参数只留给**不用 run-state 的宿主**。引擎接线传 `board: undefined`，所以白板在模型上下文里只
  出现一次——由 run-state 块（`src/run-state.js` 的 `renderRunState`，标记
  `[白板 runs.board｜本 run 现状・整块]`）携带，每轮整块替换。恢复提示只属于**当前上下文**，
  不进这块。

**§3.2 的单条上限**是**上游前提**，由摘要器侧兑现：`description` 由摘要器按 500 token 夹断，
`title` 由摘要器提示词限制在 ≤ 60 字符（其解析器也按 60 字符夹断）——没有单独的 20 token 限制。
渲染器只卡每一层的总预算，从不按 token 校验、也不截断单行（装不下就按 §3.5 逐档降级），
所以一条超长行是摘要器的缺陷，不是渲染器会修的东西。

连一条分组行都装不下时走 §3.5 降级阶梯：先是一条塌缩行
`第 a–b 轮 · 共 n 折（预算不足，未展开）`，再装不下才是 `CANNOT_FIT_NOTE`
（`（历史层：预算装不下任何记录）`）。一折都不会静默丢：每个折恰好出现一次。
**已删（issue #1174）**：`foldedFacts` 上的 `legacy` 键（issue #1159）与行表的 `遗留：…` 行。

**没有窗口元数据**的宿主同样收到这块（窗口缺席走 ABSOLUTE_MAX_TOKENS 兑底，但**形状**是同一套
梯度；旧版那道窗口闸门已不在）。多重集合差四件套（`stripHistorySummaryBlocks` /
`removeStrategySummaryBlocks` / `addedTextBlockCounts` / `multisetOfTextBlocks`）仍退役；
策略侧文本仍不再从消息流里被刮掉。`HISTORY_BLOCK_PREFIX` 本身**保留**（resume 注入靠它认身份）。
机械摘要文本与 LLM 原文仍在账本里：`record.foldedSummary.text` 是渲染出来的那块，
`record.foldedSummary.summary` 是摘要器原文。

**折叠 provenance 留在轮记录上（issue #1285，设计稿 §10 P8）。** `foldedSummary` 与
`ttlDegradations` 是**轮记录上的字段**，不是 `events` 通道的 kind。宿主可直接从 `load()` 交回的
轮记录上读它们；它们**不**作为 run-state 事件外发（`RUN_STATE_EVENT_KIND` 只承载 run-state 变更流——
board / todo / semantic / quota / governance）。不迁 `events` 的理由：`events` 是 run-state 流，与折叠
provenance 正交；`foldedSummary` 已在折叠通道有镜像（`folds.rows[].foldedSummary`），轮记录那一份是
resume 取源（`resume-fold-trim#pickCoveringFoldSummary`，按被折轮区间键控）；`ttlDegradations` 条目已
自带 `origin`。决策钉在代码 `src/compact/fold-summary-journal.js#FOLD_PROVENANCE_STORAGE`。
**旧**轮记录本就带着这些字段，**新**记录同形带着——宿主无形状需迁移。

# 宿主消费者契约

> 英文版：[host-consumer-contract.md](host-consumer-contract.md)
> 同步基线：host-consumer-contract.md @ 2026-10-16（已同步 #307 「统一入口 `parseModelJson`」（三态失败可分 / 失败不带 value / 无 repair / topOnly 两档 / requireKeys 是 any-of 键存在性 / 四处迁移裁决表）与 #305 「Reflection 决策解析」；#220 「成功返回的顶层形态」（readFile/edit/tree/glob/sqlite_query→string、writeFile→number 逐个钉 typeof，加 `classifyFileToolResult` 判别式与 default:assertNever 用法；`content-metadata` 形态随内容搜索工具退役，仅 kind 留在联合里）；#282 「终局前的增值调用在中止时的行为」（aborted 永远优先于 judge_done / final_guard_*：已中止则跳过整次 judge 调用、judge 在飞时立即中断、judge 已返回但终局未定也必须抛 aborted 并保留 #180 载荷）；#283 「中止后事实的真相分布」（β 裁决：不为被中止的进行中轮补写 RoundRecord；`partial:true` 只指终局载荷不指 transcript；六行渠道对照表）；#179 HTTP 状态码分类（`invalid_request`/`not_found`/`conflict` 三个新 code 与取值表、`retryable` 与重试面逐字不变、未列出的状态码仍落 `unknown`）；#197 技能加载器注册（`bundledDir` 归调用方、库内不猜层级、内置 < 全局 < 项目的优先级、不阻塞且可枚举的 `{skillId, dir, error}` 失败形状、产出即 `ToolSchema`、无新沙箱）与 `skillsLoaderContract` 套件；#184 文件工具注册（#1051 已删除 `allowRead`/`allowWrite` 谓词——传它们抛 `TypeError`；marker 字面量属 Experimental → #188 三层分级）；#261202-07（`glob` 注册与默认值、`sqlite_query` Node ≥ 22.5 条件注册 + 懒加载 + 可写、内容搜索三工具退役、`READONLY_INTERCEPT_TOOLS` 随之少两项）；#165 judge 记录关联字段与 run 级 outcome 汇总事件；#167 压缩策略选择（`context.strategy` 名字|对象、fold-llm 默认 summarizer 的成本与 usage 记账）；#170 终止裁决决策表；#182 模型元数据与预算推导 + 多模型槽位装配示例与一次性 `model_metadata_missing` 诊断事件；#181 provider 请求注入口 defaultHeaders/extraBody；#173 观察者回调抛错统一隔离；#183 重试预算（`retry` 默认 false / 两条独立循环 / 不覆盖清单 / 可断言观测点）与契约测试套件定位（漂移哨兵≠宿主一致性测试、标准注入用法、套件清单）；#157 appendUserTurn 成对可选快路径探针；0.16.0 宿主保真、同轮保序契约与升级指南指针）

本文定义 `erix-agent` 的宿主集成边界。引擎维护可审计的运行事实；工具权限、归档策略、
重试/重跑策略以及最终消费决策归宿主。责任边界见
[ADR-012](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/012-engine-truth-model-efficiency-host-policy.md) 与
[ADR-013](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/013-guard-charter.md)。0.6.0 迁移步骤见
[host-upgrade-guide-0.6.0.md](host-upgrade-guide-0.6.0.md)；0.12.0 notes 契约迁移步骤见
[host-upgrade-guide-0.12.0.md](host-upgrade-guide-0.12.0.md)；0.16.0 store 保真、同轮保序与
展示投影增量变更的迁移步骤见
[host-upgrade-guide-0.16.0.md](host-upgrade-guide-0.16.0.md)。

装配口产出的选项：端口的 `session.id` 与 `session.initialMessages` 以配置叶子 `config.run.runId`、`config.input.messages` 的形态进入选项树，**永不**以已退役的扁平名 `runId` / `initialMessages` 出现——名称闸口如今也校**合并后的表示**，所以引擎不可能产出一个「宿主写了会被拒」的拼写（#544）。值与读侧一字未动；派生叶子只补洞，因此宿主在 `policy.config` 里逐叶给过的值照旧赢，调用级 `config` 也照旧整棵覆盖那棵树。
## `runToolLoop` 选项与工具执行契约

`runToolLoop` 只接受以下顶层选项键。陌生键抛 `TypeError`，不再被静默忽略。宿主的私有
元数据必须放进显式命名空间，例如 `toolContext` 或 `config.folding.context`（扁平 `context` 自
0.28.0 起被名称闸口当场拒，见下文「扁平写法的版本口径」）。

```text
assemblyPort, provider, tools, executeTool,
reflection, finalGuard,
todoStateProvider, semanticStateProvider,
modelConfig, session, store,
onRound, onJudge, onToolResult, onPersistenceError, diagnostics, onObserverError, signal,
onDelta, onReasoningDelta, onToolCall, onUsage, onEvent, deliverables, onFoldSummary,
config, capabilities
```

这份清单就是白名单本身（issue #530 起 **26 个**名字，那一片退役了扁平的 `reflection`
——最后一个还有扁平孪生的配置叶子；issue #498 S3 A23b 在它之前退役了扁平的
`completion`）：凡离开它的名字都在名称闸口当场被拒，文案点名它的 `config.*`（或
`capabilities.*`）新家——见下文「扁平写法的版本口径」。一个键**可以**保留 `config` 叶子而不再
保留扁平拼写，所以 `config.run` 里仍列着 `maxRounds` / `stallDetection` / `completion` 这些叶子。

**issue #1250 删掉了一枚 `run` 叶子与一种恢复事件。** 那把曾写作
`config.run.partialPersistence` 的间隔节流持久化旋钮**没了**：不再有「只在流式下存在」的半截
assistant 正文通道，不再有半截正文恢复行，也不再有 `<runId>.partial.jsonl` 侧车。旧名字的两种拼写
现在都是**闸口硬拒**（规位拼写撞「未知叶子」，扁平拼写撞最短那句 `unknown runToolLoop option`——
闸口已答不出新家）；旧账本里若还留着那一类恢复行，读侧**就是不认**（不抛错、不留兼容代码）。
`stream: true` 从此不再意味着任何额外写入。

`executeTool` 边界只有一种调用形态，不做 arity 协商：

```js
executeTool({ id, name, input, context, signal })
```

规范的执行结果只有三种形态：

- `string`
- `{ content, metadata?, success? }`
- `Error`

旧的 `{ data, success, ... }` 形态与其他鸭子类型形态为兼容起见仍被宽松归一化，但已废弃，
不得依赖。

### 选项校验发生在哪里（issue #496）

选项校验是**规范化表示的性质**，不是宿主恰好调了哪条入口路线的性质。两相共用同一份规则来源：

- **预检相** —— 对象形状 + 顶层名称白名单，在**任何宿主端口被读取之前**跑
  （`assertRunToolLoopOptionNames`（`src/loop/option-normalization.js`））。所以未知顶层键仍然早于
  `assemblyPortOptions`、早于 `modelConfig.resolve`、早于能力缺失检查抛出。
- **语义相** —— 取值与回调形状规则，跑在**合并后**的表示上：`assertSemanticOptionValues`（`src/assembly-validators.js`）
  在显式选项覆盖完 assembled 值之后被调用，而 `createAssemblyPort`
  对它的 `policy` 调的是**同一个函数**。规则本体住在 `collectSemanticOptionProblems`（`src/assembly-validators.js`）：
  一个条件、一句文案，没有按路线抄的第二份。

于是两条路线抛的是**同一个 `TypeError`、同一句文案**，唯一差别是错误对象上的自有属性 `via`：
装配口形态是 `"assembly"`，细粒度 `runToolLoop` 选项是 `"direct"`。这些文案**不带**
`did you mean` 后缀（那个后缀只属于顶层名称白名单）。

语义相只管这几条：`context` 给了就必须是对象（省略或 `null` = 没配）；`context` 里**拼错的摘要
旋钮名**抛；旋钮取值必须是正安全整数；每个承载宿主回调的字段给了就必须是函数——`finalGuard`、`capabilities.ports.sleepImpl`（#520：定时器已离开配置面——写在
  `config` 下的函数是启动错误，不是形状校验）、`capabilities.hooks.onReflection`（#530 已把它搬出
  `reflection`）、`diagnostics.error`、`onFoldSummary`（顶层）、`capabilities.hooks.onBeforeFold` /
  `capabilities.hooks.onAfterFold`。有两族**刻意留在原地**：
`deliverables[].check` 由 `normalizeDeliverables`（`src/loop/deliverables.js`）校，其余取值规则
（`maxRounds` / `persistence` …）是 `runToolLoop` 自己的启动校验——它们本来就
对每条路线都跑，因为两条路线都汇到那里。

回调字段只有一条口径：**省略 = 不订阅**；`null` 与其余非函数值一律 = 给了但给错 ⇒ 启动即抛。
**唯一例外**是 `context: null`，它逐字等于省略 `context`——理由不是宽容，而是引擎在那里的读取本来
就对 `undefined` 与 `null` 完全相同，把它改成抛错只会破坏「把可空字段原样传下去」的宿主，买不到
任何性质。顶层回调**刻意不给**这条例外：`finalGuard: null` / `onFoldSummary: null` 一律抛。
`config.timing.retry.sleepImpl: null` 已经**不属于这一族**（#520）：它在配置面只是惰性数据，那里会抛的是**函数**。口径统一优先于少一类半破坏，而「`null` 钩子悄悄等于没钩子」正是本
版要喊出来的那类静默配置。

`context` 里的宿主元数据键（既不是引擎读的键、也不是拼错的旋钮名）照旧**放行**——它们绝不抛。
两条路线在这里**只差这一处**可观察事实：装配口路线通过一条 `context_unknown_option` 事件如实报出，
直连路线则**从不发这条事件**（装配口是它唯一的发射点），所以静默放行。这**不是**说直连没有观察者通道——
`onEvent` 在那条路线上是一等选项，实测能收到 `round_start` / `attempt` / `usage` / `round_end` /
`run_outcome`（见「九个宿主回调观察一个 run」那一节）。到的只是**这一条**事件而已；在直连侧等它的宿主会
永远等不到——这是路线的性质，不是校验的性质。

**这条事件会来几条（issue #503）：** 装配口路线上它是**每次装配一条**，而那条路线**恰好装配两次**——
你调的那次 `createAssemblyPort`，以及引擎对你递进来的端口做的**再校验**（`assemblyPortOptions`
会再调一次 `createAssemblyPort`；这是刻意的：policy 被**重新校**而不是被信任）。端到端实测（一个未知键）：
**两条**事件，载荷逐字相同——宿主没法从载荷看出是哪一次装配发的。要计数的宿主请按 **2** 断言
（或按 `keys` 自己去重）；这是当前契约，不是缺陷，`test/loop-option-gate-496.test.js` 钉住它
（把它去重成 1 条是**行为改动**，必须连带改契约才能落）。

`unknown assembly policy context option: …` 这句是**历史措辞**：宿主在按这个串做匹配，所以逐字保留。
直连路线上并不存在 `policy` 这回事——它留在这里只因为改名会打断宿主既有的字符串匹配。

旋钮家族判据本身（与已知旋钮名的编辑距离 ≤ 2）一字未改，但它的**爆炸半径变了**：以前只有装配口
宿主吃它，现在**所有** `runToolLoop` 宿主都吃。实测边界——`summarizerBudget` / `summarizerTimeout` /
`maxSummaryToken` 会被判成手滑而抛；`summaryStyle` / `summarizerNote` / `maxSummaryChars` 照旧放行。

### 调用期覆盖通道（`assemblyPortOptions(input, overrides)`，issue #498）

`assemblyPortOptions` 的第二个参数是「端口转成细粒度选项**之后**再打的那几个补丁」。到 0.26.0
（最后一个已发布版本——**0.27.0 从未发布**，所以宿主真正能装到这套新行为的第一个版本是 0.28.0）
为止，这条通道对三件事都是静默的；**自 0.28.0 起三件事全部启动期抛**：

- **端口已经产出的键**：`policy.maxRounds` 有值时再给 `overrides.maxRounds`、端口有 provider 时再给
  `overrides.provider`、端口有 store 时再给 `overrides.store`、端口有 `emit` 时再给
  `overrides.onEvent`……一律抛
  `assembly port option override conflicts with the port: "<key>" comes from <构造期来源>
  (construction) and overrides.<key> (call); pass it in one place only`。构造期那一半逐字点名：
  `port.policy.maxRounds`、`port.provider`、`port.tools.definitions`、`port.tools.executeTool`、
  `port.store`、`port.session.id`、`port.session`、`port.session.initialMessages`、`port.emit`。
  依据是母单 #495 的裁决：能力集在**构造期**定，运行期换一个就是「一个旋钮两个家」——正是
  config / capability 分立要消灭的那类问题。
- **白名单外的名字**：`overrides` 的键必须是合法的 `runToolLoop` 选项，集合**从代码里读**
  （`RUN_TOOL_LOOP_OPTION_NAMES`，`src/loop/option-normalization.js`），不另抄第二份，所以
  「接受面只有一个来源」（#496 / #502）这条规矩在覆盖通道上照样成立。拼错抛
  `unknown assembly port override option: "providr" (did you mean "provider"?)`——同一份白名单、
  同一套编辑距离规则。（这个示例原本是 `maxRound` → `maxRounds`；`maxRounds` 在 0.28.0 离开了白名单，
  而建议池**就是**白名单，所以示例换了。）
- **容器**：`overrides.config` / `overrides.capabilities` 抛
  `assembly port override must not replace the "config" container: pass the specific sub-keys
  instead (e.g. config.run.maxRounds)`——整块替换一棵子树会把 #498 刚分立的两面重新搅混。

有两件事**刻意不抛**，而且都有测试钉住：

- **端口没产出的键**：每轮都换的那些（`signal`），以及端口没给时的 `store`。这是这条通道的合法用法，
  照旧生效。
- **`modelConfig`**：唯一既有的覆盖通道，自带 `validateModelConfigResolver` 校验（裸配置对象照旧
  抛并给迁移提示）。它不受冲突规则约束，因为端口永远会产出一个 resolver：显式值取代 resolver，
  端口自己的 resolver 一次都不会被调。

`undefined` 仍然等于「没给」（合并条件仍是 `value !== undefined`），所以把可能为 `undefined` 的字段
整片摊开递进来不会被惩罚。这道闸口在 `modelConfig.resolve` **之前**、也在任何其他宿主回调之前跑——
注定要抛的调用不会先碰一次宿主。

**收窄的作用域，以及 0.30.0 起的直连路线（issue #519）**：`overrides` 参数只是前半刀。后半刀是直连
路线——`runToolLoop({ assemblyPort, provider })`——到 0.29.0 为止它仍然让显式细粒度选项**静默**盖过端口
提供的同名成员（`src/loop/option-normalization.js`，issue #177）。**自 0.30.0 起这次调用启动期抛**，
规则与三条边界完全相同，只有措辞跟着入口走：

- **端口已经产出的键** ⇒
  `runToolLoop option conflicts with the assembly port: "<key>" comes from assemblyPort.<source>
  (construction) and runToolLoop.<key> (call); pass it in one place only`。构造期那一半逐字点名：
  `assemblyPort.provider`、`assemblyPort.tools.definitions`、`assemblyPort.tools.executeTool`、
  `assemblyPort.store`、`assemblyPort.session`，以及 `onEvent` 的 `assemblyPort.emit`。
- **冲突无条件抛**：两边给的是**同一个值**也抛。要保的就是来源唯一性——同一个旋钮的两种写法早晚会漂。
  这里没有 deep-equal 豁免，放宽它是产品决定，不是实现细节。
- **`undefined` 仍然等于「没给」**：端口旁边写 `{ provider: undefined }` 不算冲突；端口**没有产出**的键
  （`signal`；端口没给时的 `store`；端口没有 `emit` 时的 `onEvent`）照旧是合法的补洞方式。

三个键刻意留在这道闸口之外，各有各的出口：**`modelConfig`**（既有的覆盖通道，自带
`validateModelConfigResolver` 校验——`assemblyPortOptions(port, { modelConfig })` 允许它，在这里抛就会让
两条路线不一致），以及两个容器 **`config`** / **`capabilities`**（调用级容器照旧**整棵**赢，并逐叶发
`config_override_conflict` 事件，见上面两节；把那条改成启动期抛是另一个裁决，不属于 0.30.0）。

**迁移（这是 0.30.0 的破坏那一半）：一个旋钮只留一个家。** 端口是构造期的家，所以以前写
`runToolLoop({ assemblyPort, provider })` 的宿主删掉调用点那一份、把该 provider 放进
`createAssemblyPort({ provider, … })`——如果这个值真的必须每次调用都变，那这一次 run 就别再传
`assemblyPort`。`test/contract/assembly-port.js` 对直连路线断言抛（那一格以前断言的是「静默赢」），
对覆盖通道照旧断言抛。

0.27.0 里需要知道的行为变化（**0.27.0 从未发布**——最后一个已发布版本是 0.26.0，所以本段说的一切第一次到达宿主是随 **0.28.0**）：`context` 下拼错的摘要旋钮名、以及上面任一回调字段里的非函数值，以前在
细粒度路线上是**静默忽略**（run 直接用默认值跑）。现在两者都启动即抛。把回调接出配置树的能力面
**已在 0.28.0 落地**（issue #498 S4a）：`capabilities.hooks` 就是它们的规范之家，而上面列的那些扁平
位置照旧工作（这是纯加法——见下面的「capabilities 命名空间」一节）。

### config 命名空间（issue #497）

一次 run 的配置从此有第二种写法。`config` 是一棵**嵌套命名空间**，它的叶子是顶层扁平键的别名，
而别名**就是** schema 路径：`config.run.reflection` **曾经**与扁平的 `reflection` 是同一个旋钮
（扁平拼写自 0.28.0 起被拒，issue #530），叶子名
逐字等于扁平选项名——只有**一条**登记在案的例外：`config.input.messages`，它是扁平
`initialMessages` 的嵌套别名（issue #498 S4b）。叶子也比它的扁平拼写**活得更久**：
`config.run.completion` 仍是规范之家，尽管扁平的 `completion` 已被拒（issue #498 S3 A23b）——
退役拿走的是一种**写侧拼写**，从来不是旋钮。那条例外是一张只有一条记录的表
（`CONFIG_LEAF_ALIAS_PATHS`（`src/loop/config-namespace.js`）），自检核它两件事：登记了别名的
叶子必须真存在（死条目），且不许改名撞到本组已有的叶子名；它不是你
可以随手加长的重命名表。**版本口径**（issue #517）：`config` 命名空间自 0.27.0 进入主干，但 **0.27.0 从未发布**
（最后一个已发布版本是 0.26.0，所以宿主真正能装到这个命名空间的第一个版本是 0.28.0），0.27.0 及以前的每一版
每个叶子名都逐字等于一个顶层选项名；**自 0.28.0（issue #517 前置重构）起，叶子可以没有**
顶层别名**，但每个**顶层选项**仍必须恰好有一个家**——自检是**单向**的（顶层选项 → 恰好一个家：
配置面 / 能力面 / 容器），而「每个叶子都得被 round-trip 覆盖名单取到值」由套件里那条**逐叶子**
断言兜住（与叶子有没有顶层键无关）。唯一手写的部分只有一张 schema
`CONFIG_NAMESPACE_SCHEMA`（`src/loop/config-namespace.js`），别名表 `CONFIG_ALIAS_PATHS`
（`src/loop/config-namespace.js`）与配置面名单 `CONFIG_SURFACE_OPTION_NAMES`
（`src/loop/config-namespace.js`）都从它派生，再由 `configSchemaSelfCheck`
（`src/loop/config-namespace.js`）对着顶层白名单按**三个方向**核账：每个顶层选项必须**恰好**被归入
*配置面*、*能力面*（22 键）或*容器*（2 个：`config` 与 `capabilities`）之一，且三桶之和
必须等于白名单条数。issue #517 起「配置面」这一桶取「schema 映射到的键」与白名单的**交集**，
所以一个叶子失去顶层键时它只从桶里掉出去、不会把恒等式弄红。**issue #498 S3（`timing` 切片，第一片）之后
这个差集不再是空的**：`config.timing.timeoutMs` / `.deadlineMs` / `.retry` 失去了顶层扁平写法，
后续每一片又添了几个（`folding.*`、`input.cacheStablePrefix` / `initialMessages` / `initialUserMessage`、
`tuning.cacheCapable`），所以配置面那一桶比叶子总数少的数目是**「S3 至今退掉的个数」**——
请现场派生（`CONFIG_SURFACE_OPTION_NAMES.length - configPlaneOptionNames(RUN_TOOL_LOOP_OPTION_NAMES).length`），
而不是抄一个数字；三桶之和仍必须等于白名单条数。这里的总数**故意不重述**——请现场派生
（`configPlaneOptionNames(RUN_TOOL_LOOP_OPTION_NAMES).length`、`CAPABILITY_OPTION_NAMES.length`、
`NAMESPACE_CONTAINER_OPTION_NAMES.length`），而不是抄一个下次搬组就过期的总数。

| 命名空间 | 旋钮 |
| --- | --- |
| `config.input` | `system`、`cacheStablePrefix`、`initialUserMessage`、`messages`（扁平 `initialMessages`）、`wrapup`——**没有一个是还能扁平写的**（本组自 A18 起收口）；**没有** `tools`（issue #527：它是永久顶层面，第三站） |
| `config.run` | `maxRounds`、`stallDetection`、`completion`、`replayPolicy`、`invalidArguments`、`persistence`、`outputHygiene`、`resume`、`stream`、`reflection`、`runId`、`cwd`、`parentRunId`（issue #617：自出生即 nested-only——从来没有过扁平孪生，扁平拼写当场被拒；引擎只把该值镜像到已带 `runId` 的 judge 记录 / `run_outcome` / 事件上，宿主没给就整字段省略）、`controlTextLanguage`（issue #1127：同样 nested-only，缺省 `"auto"`——它选引擎注入主模型上下文的 6 类自写控制文案用哪种语言（强制收尾、低预算提示、审计拦截、两条评审意见 nudge、交付物补齐，加上评审附带的 done 建议与方向提示）；`"auto"` 按 task brief 判（拉丁字母数严格多于 CJK 字数 ⇒ `en`，否则 `zh`），取 `auto`/`zh`/`en` 之外的值抛 `TypeError: controlTextLanguage must be "auto", "zh" or "en"`；缺省 + 中文简报下注入文本逐字不变） |
| `config.tuning` | `maxTokens`、`temperature`、`topP`、`cacheCapable` |
| `config.timing` | `timeoutMs`、`deadlineMs`、`retry` |
| `config.folding` | `context`、`toolResultTtl`、`toolResultFoldMinTokens` |
| `config.guard` | `finalGuardMaxRetries`、`finalGuardTimeoutMs`、`finalGuardExtend` |
| `config.metadata` | `expert`、`user`、`task`、`requestId`、`toolContext`、`model`、`modelMetadata`——**没有** `session`：身份容器是永久顶层面、第三站（issue #531），而不透明载荷住在 `config.folding.context.session`（issue #551） |

**issue #229 从这份名单里拿走了三个名字。**`writeToolNames`（`["writeFile", "edit"]`）、
`writeToolPathKeys`（`["path", "file_path"]`）与 `maxTokenContinuations`（`3`）是**引擎内部默认值，
不是宿主旋钮**：没有任何宿主传入过它们，它们本来只是被误暴露成叶子的内部默认值。现在写
`config.run.writeToolNames` / `.writeToolPathKeys` / `.maxTokenContinuations` 是**未知叶子**，启动即抛。
默认**值**一字未动——引擎仍把 `writeFile`/`edit` 当写工具、仍按 `path` 然后 `file_path` 取路径、
仍允许同轮三次续写（行为由 `test/loop-run-knobs-retired-261129.test.js` 钉住）。

**不透明 per-run 载荷只有一个家：`config.folding.context.session`（issue #551，裁决甲）。**
`config.folding.context` 是折叠策略的**自由壳**，`session` 是它的**保留键**：引擎把它的值作为
`context.session` 交给 `executeTool`。`config.metadata.*` 装的是引擎**按字段名**读的宿主数据
（`expert`、`user`、`task`、`requestId`、`toolContext`、`model`、`modelMetadata`）——它**不是**载荷的家，
写 `config.metadata.session` 会被拒，且判词点名折叠壳里那个键。顶层 `session` 选项是运行身份的**容器**
（`session.id` / `session.modelSlot` / `session.initialMessages`），永远不是第二个载荷入口：
issue #531 的「两个入口、一个家」讲的是这个**容器**，与载荷无关。

**扁平写法的版本口径**（issue #498 S3，`timing` 切片）。这是第一个真正**退掉**顶层扁平键的切片，
所以规则按版本写，不按「今天」写：

| 版本 | 写 `timeoutMs` / `deadlineMs` / `retry` |
| --- | --- |
| 0.26.0 及以前（最后一个**已发布**版本） | 顶层可写——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3） | **当场拒**——请写 `config.timing.timeoutMs` / `.deadlineMs` / `.retry`。名称闸口抛 `unknown runToolLoop option: "timeoutMs" (its canonical home is config.timing.timeoutMs; the flat spelling is rejected)`，文案**总是点名新家**：那句话是升级宿主与「自己猜」之间唯一的东西 |

这三个键就是本切片的全部：其它配置分组照旧接受扁平写法，这一点没变。变的是宿主读回值时该依赖的
机制：展开相仍把这三个逐字写到 `effectiveOptions.timeoutMs` / `.deadlineMs` / `.retry` 上，所以
**引擎的读侧一字未改**——这次退场只是**写侧写法**的变化。有一个后果必须点名，否则它是静默的：
壳里的老槽位 `retry.sleepImpl` 宿主**已经完全写不进去**了。扁平写法被名称闸口拒，
`config.timing.retry.sleepImpl` 被「`config` 只装数据」那条规则拒；重试定时器的规范之家一直是
`capabilities.ports.sleepImpl`。

**扁平写法的版本口径**（issue #498 S3，`folding` 切片——第二片，同样**退掉**了顶层扁平键）：

| 版本 | 写 `context` / `toolResultTtl` / `toolResultFoldMinTokens` |
| --- | --- |
| 0.26.0 及以前（最后一个**已发布**版本） | 顶层可写——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3 第二片） | **当场拒**——请写 `config.folding.context` / `config.folding.toolResultTtl` / `config.folding.toolResultFoldMinTokens`。名称闸口抛 `unknown runToolLoop option: "toolResultTtl" (its canonical home is config.folding.toolResultTtl; the flat spelling is rejected)` |

**扁平写法的版本口径**（issue #498 S3，`input` 组 A 段——第三片，也是第一个落在 `config.input` 里的切片）：

| 版本 | 写 `cacheStablePrefix` / `initialMessages` |
| --- | --- |
| 0.26.0 及以前（最后一个**已发布**版本） | 顶层可写——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3 第三片） | **当场拒**——`initialMessages` 请写 `config.input.messages`，名称闸口抛 `unknown runToolLoop option: "initialMessages" (its canonical home is config.input.messages; the flat spelling is rejected)`。`cacheStablePrefix` 现在**一个家都没有**了：它的 `config.input` 叶子随 Anthropic 缓存断点一并退役（issue #926），扁平写法退化成纯粹的 `unknown runToolLoop option: "cacheStablePrefix"` |

`initialMessages` 是这一段里真正要读的一个，理由就在文案本身：**它点名的家是
`config.input.messages`，不是 `config.input.initialMessages`**。叶子叫 `messages`，它过去被写成
的那个顶层键叫 `initialMessages`——这条改名是 `CONFIG_LEAF_ALIAS_PATHS`（`src/loop/config-namespace.js`）
里**唯一**一条记录，之所以显式登记而不派生，就是为了能数（一条）也能核（叶子必须存在）。
把老的**顶层**名字当叶子写（`config.input.initialMessages`）是最常见的误写，它有自己的文案
（`unknown config.input option: "initialMessages" (… belongs to config.input.messages)`），于是两句
互相指认、都落到同一个地方。

本片之后 `config.input.messages` 是一个**没有顶层孪生**的叶子，这正是 issue #517 有意放行的形状
（`configSchemaSelfCheck` 要求的是「每个顶层选项恰好一个家」，**不是**「每个叶子都有一个顶层键」）。
两个后果都由机器核住：

* 展开相仍把这个叶子逐字写到 `effectiveOptions.initialMessages` 上，所以**引擎读侧一字未改**——
  退场只是**写侧写法**的变化（与 `timing` / `folding` 同一套机制）；
* **装配口**不受影响：`policy.session.initialMessages` 照旧给 run 播种（它是端口成员，不是顶层选项，
  从来不过名称闸口）。也因此那个扁平键仍可能出现在合并后的表示里：宿主同时写
  `policy.session.initialMessages` 与 `config.input.messages` 时会收到一条
  `config_override_conflict` 事件（`path: "input.messages"`）——`config` 赢，且不静默。

**裁定（issue #571 片2）：`config.input.messages` 是唯一叶，`session.initialMessages` 是端口级 feeder。**
两条通道不是平级的。数据住在 `config.input.messages` —— `agent.run({ messages })` 写的就是它、展开相读的
也是它，而绑定表里被叫作叶子的只有它。`session.initialMessages` 是**feeder**：容器的成员被派生成
`config.input.messages`，然后**只在没人设过那个叶子时**填进去。三个后果，全由
`test/loop-create-agent-571.test.js` J4 钉住：

* feeder 单独给就真的生效（`session: { initialMessages: … }` 能给 run 播种——它不是死写法）；
* 两者同时给且值**不同**时叶赢，feeder 的值不会漏进请求，而且恰发**一条** `config_override_conflict`
  （`path: "input.messages"`、key `initialMessages`）——两个来源、值不同，不静默；
* 容器的另一个成员 `session.id` 同一条路派生到 `config.run.runId`。

feeder **不退役**：它是端口对种子的写法（issue #513 / #544 / #550 把它定为容器成员），退役它等于
破宿主。这条裁定消掉的是歧义：叶只有一个，另一种写法是单向喂进它的 feeder。

**扁平写法的版本口径**（issue #498 S3，`input` 组 A2b 段——第四片，也是把 `config.input` 收口的一片：
这一组的每个成员现在都只能写嵌套形态）：

| 版本 | 写 `initialUserMessage` |
| --- | --- |
| 0.26.0 及以前（最后一个**已发布**版本） | 顶层可写——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3 第四片） | **当场拒**——请写 `config.input.initialUserMessage`。名称闸口抛 `unknown runToolLoop option: "initialUserMessage" (its canonical home is config.input.initialUserMessage; the flat spelling is rejected)` |

这是「一次 run 的种子消息」——几乎每个宿主都会写的那一个键，所以值得单独写清楚。两条性质都由机器核住：

* 叶子仍留在 `CONFIG_NAMESPACE_SCHEMA.input`（`src/loop/config-namespace.js`），尽管它已经没有顶层孪生——
  这就是 #517 放行的形状（`config.input.messages` 先走了一遍）；展开相仍把它逐字写到
  `effectiveOptions.initialUserMessage`，所以**引擎读侧一字未改**；
* 两者都在时读侧仍是 `initialMessages` 优先（那条优先级没动），所以带种子历史的续跑照旧忽略种子消息。

有一个后果必须点名：调用级 `config` 会**整棵覆盖** `policy.config`（既有合并规则）。种子现在住在 `config.input` 里，于是「把种子放在
`policy.config.input.initialUserMessage`、又为了别的事传了一个调用级 `config`」的宿主会丢掉 policy 那份——
规则与以前一样，只是它现在落在几乎每个宿主都会用的键上。

**诊断报什么、不报什么（issue #524，装配口那一路实测）。** `config_override_conflict` 事件列的是**两边都写了、且值不同的叶子**，所以它只在两棵树**重叠**时发：`policy.config.input.initialUserMessage = "A"` 加上调用级 `config.input.initialUserMessage = "B"` 会发一条，载荷是 `conflicts: [{path: "input.initialUserMessage", key: "initialUserMessage"}]`。而上面那段自己讲的情形——调用级 `config` 是**为了别的事**写的（比如只写 `config.run.*`）——一个叶子都不重叠，那次整棵覆盖**什么都不报**：零事件，终局载荷里也没有对应字段。把这种静默情形做成「不挂 observer 也看得见」的观测点目前**并不存在**——那次覆盖不产出任何事件、终局载荷里也没有对应字段；语义本身不变（#406 复审 R6：每个值只有一个来源、不做深合并），种子也**刻意不再搬第二次**（#524 裁决）。这段讲的是 `runToolLoop` 本身（直连路线，以及宿主把 `config` 与 `assemblyPort` 一起递进去的那个形状）。**包装**路线上那个静默情形已经不存在了：自 issue #571 片2 起 `createAgent` 递出去的那棵树以 `policy.config` 的拷贝打底，所以什么都没丢，也就没有什么可报。

**扁平写法的版本口径**（issue #498 S3，`tuning` 切片——第五片，也是第一个退掉**标量**旋钮、
而不是壳的切片）：

| 版本 | 写 `cacheCapable` |
| --- | --- |
| 0.26.0 及以前（最后一个**已发布**版本） | 顶层可写——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3 第五片） | **当场拒**——请写 `config.tuning.cacheCapable`。名称闸口抛 `unknown runToolLoop option: "cacheCapable" (its canonical home is config.tuning.cacheCapable; the flat spelling is rejected)` |

两条性质都由机器核住：

* 展开相仍把它逐字写到 `effectiveOptions.cacheCapable`，所以**引擎读侧一字未改**——唯一的读者是
  工具结果 TTL 折叠的默认值（`cacheCapable === true` 且没有显式 `toolResultTtl` ⇒ TTL 折叠默认关闭）。
  与前面四片一样，这是一次**写侧拼写**变更，不是行为变更；
* 拒绝文案**只点一站**。前面每一片都做不到这一点：`context` / `retry` 是**混装壳**，文案必须补第二站
  （`capabilities.hooks.<name>` / `capabilities.ports.<name>`）。`cacheCapable` 是布尔值，没有行为成员，
  而第二站是从 `CAPABILITY_SLOT_DESTINATIONS`（`src/loop/capabilities-namespace.js`）派生的，那里没为它
  登记任何东西 ⇒ 文案**故意不夹**
  `capabilities.*` 那一句。这是**派生**事实而不是承诺：哪天它长出行为成员，第二站会自己出现，
  而文案跟不上就会红。

有一个同名陷阱必须点名，因为同一个词活在**两个不同的面**上。本节退掉的 `cacheCapable` 是
**`runToolLoop` 选项**；另一个是**模型槽位 / 配置文件**字段 `slots.default.cacheCapable`
（`src/config/env.js` 从 `CACHE_CAPABLE` 读它、`bin/config.js` 透传它、`bin/cli.js` 在
`resolveToolResultTtl` 里读它）——那个面从不经过名称闸口，本片一字未动，继续写它是对的。
不要把配置文件「迁移」成 `config.tuning`。

**`guard` 组的扁平写法版本口径**（issue #498 S3，`guard` 切片——第六片，也是第一个**一次退掉三个键**
的切片，三个都是标量）：

| 版本 | 写 `finalGuardMaxRetries` / `finalGuardTimeoutMs` / `finalGuardExtend` |
| --- | --- |
| 0.26.0 及以前（最后一个**已发布**版本） | 顶层可写——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3 第六片） | **当场拒**——请写 `config.guard.finalGuardMaxRetries` / `config.guard.finalGuardTimeoutMs` / `config.guard.finalGuardExtend`。名称闸口抛 `unknown runToolLoop option: "finalGuardTimeoutMs" (its canonical home is config.guard.finalGuardTimeoutMs; the flat spelling is rejected)` |

两条性质都由机器核住：

* 展开相仍把它们逐字写到 `effectiveOptions.finalGuardMaxRetries` / `.finalGuardTimeoutMs` /
  `.finalGuardExtend`，所以**引擎读侧一字未改**——三个读者分别是重试上限、每次 guard 的等待上限、
  预算类停机上的补跑桥，一个都没动。叶子仍留在 `CONFIG_NAMESPACE_SCHEMA.guard`
  （`src/loop/config-namespace.js`）里，尽管顶层键已经离开 `RUN_TOOL_LOOP_OPTION_NAMES`
  （`src/loop/option-normalization.js`）：**删顶层键 ≠ 删叶子**。与前面五片一样，这是一次
  **写侧拼写**变更，不是行为变更；
* 拒绝文案**只点一站**。三个值都是标量，`CAPABILITY_SLOT_DESTINATIONS`
  （`src/loop/capabilities-namespace.js`）里没为它们登记任何东西 ⇒ 文案**故意不夹**
  `capabilities.*` 那一句。这是**派生**事实而不是承诺：哪天它们长出行为成员，第二站会自己出现。

**本片不碰的两个名字，以及一个不许混淆的。** `finalGuard` 是**回调**而不是数据：它的值必须是函数，
所以在配置树里根本没有家——它住在 `capabilities.hooks.finalGuard`，顶层扁平写法一直合法到 **S9**
退役它为止。`finalGuardVerdict` 是**引擎内部键**：宿主既不许写、也不会在配置树里找到它，所以写了照旧被拒，
且文案**不夹**规位提示（没有家可指）。两个名字都不在 `CONFIG_NAMESPACE_SCHEMA.guard` 里。

**`tuning` 组的扁平写法版本口径**（issue #498 S3，`tuning` 切片的 A5 段——第七片，也是**收口
`config.tuning` 的那一片**：`cacheCapable` 在 A3 段退役，这三个是该组剩下的成员）：

| 版本 | 写 `maxTokens` / `temperature` / `topP` |
| --- | --- |
| 0.26.0 及以前（最后一个**已发布**版本） | 顶层可写——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3 第七片） | **当场拒**——请写 `config.tuning.maxTokens` / `config.tuning.temperature` / `config.tuning.topP`。名称闸口抛 `unknown runToolLoop option: "maxTokens" (its canonical home is config.tuning.maxTokens; the flat spelling is rejected)` |

两条性质都由机器核住：

* 展开相仍把它们逐字写到 `effectiveOptions.maxTokens` / `.temperature` / `.topP`，所以**引擎读侧一字未改**
  ——读者是 `src/loop/provider-runner.js` 与 `src/loop/termination.js` 的请求组装，两个都没动。叶子仍留在
  `CONFIG_NAMESPACE_SCHEMA.tuning`（`src/loop/config-namespace.js`）里，尽管顶层键已经离开
  `RUN_TOOL_LOOP_OPTION_NAMES`（`src/loop/option-normalization.js`）：**删顶层键 ≠ 删叶子**。与前面六片
  一样，这是一次**写侧拼写**变更，不是行为变更；
* 拒绝文案**只点一站**。三个值都是标量，`CAPABILITY_SLOT_DESTINATIONS`
  （`src/loop/capabilities-namespace.js`）里没为它们登记任何东西 ⇒ 文案**故意不夹** `capabilities.*`
  那一句。这是**派生**事实而不是承诺：哪天它们长出行为成员，第二站会自己出现。

**这三个词还活在另外五张面上，本片一张都没动。** 这一组为什么值得单独一段：全仓 grep `maxTokens`
捞出来的东西远多于「刚退役的那个选项」，把其中任何一个「顺手迁掉」都是回归。逐面如下：

| 面 | 在哪 | 状态 |
| --- | --- | --- |
| `runToolLoop` 顶层选项 | `RUN_TOOL_LOOP_OPTION_NAMES`（`src/loop/option-normalization.js`） | **本片退役**（唯一动过的一张） |
| `config.tuning.*` | `CONFIG_NAMESPACE_SCHEMA.tuning`（`src/loop/config-namespace.js`） | 规范之家——写这里 |
| 模型槽位 / 配置文件字段 `slots.default.maxTokens` | 由 `createProviderForSlot`（`src/config/slot-provider.js`）读、`bin/cli.js` 转发；它摊平成请求体的 `max_tokens` | **一字未动**——配置文件不是 `runToolLoop` 选项，从不经过名称闸口 |
| 配置文件的采样默认值 `temperature` / `topP` | `src/config/env.js`（`TEMPERATURE` / `TOP_P`） | **一字未动**——同上 |
| 装配口 `policy.maxTokens` | `src/assembly.js`——它是端口成员，不是顶层选项 | **一字未动**；它照旧到达请求体 |
| provider 请求字段 `maxTokens` / `temperature` / `topP` | `src/providers/openai.js` | **一字未动**——那是引擎的**读侧**，展开相就是喂它的 |

一个差点被误伤的邻居：`maxTokenContinuations` 是**另一个键**。本片当时它住在
`config.run.maxTokenContinuations`，扁平写法照旧合法；issue #229 后来退役了这条叶子——它现在是
**引擎内部默认值（`3`），不再是宿主旋钮**。整词 grep `maxTokens` 会把它一起捞出来；它不属于本片。

**扁平写法的版本口径（issue #498 S3，`input` 组 A6 段——第八片，也是本该把 `config.input` 收口的一片；
它**没有**收口，原因见下）**：

| 发布 | 写 `system` |
| --- | --- |
| 0.26.0 及以前（**最后已发布**的版本） | 顶层照旧接受——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主的树里这件事生效过 |
| 0.28.0 及以后（issue #498 S3 第八片） | **当场拒**——请写 `config.input.system`。名称闸口抛 `unknown runToolLoop option: "system" (its canonical home is config.input.system; the flat spelling is rejected)` |

两条性质成立，且都有机器判据：

* 展开相仍把它逐字写到 `effectiveOptions.system`，所以**引擎的读侧一字未改**——读它的是
  「把收尾协议拼进系统提示」那段装配（`src/loop/orchestrator.js`），本片没碰它。叶子仍留在
  `CONFIG_NAMESPACE_SCHEMA.input`（`src/loop/config-namespace.js`）里，尽管顶层键已离开
  `RUN_TOOL_LOOP_OPTION_NAMES`（`src/loop/option-normalization.js`）：**删扁平键 ≠ 删叶子**。
  退役只是**写侧拼写**的变更，与前七片同一机制；
* 文案**只点一站**。值是标量，`CAPABILITY_SLOT_DESTINATIONS`（`src/loop/capabilities-namespace.js`）
  里没有为它登记任何东西，所以文案**不带** `capabilities.*` 那一站。同一个叶子上的**函数值**文案更进一步：
  它直说「没有能力面之家」——`system` 是数据键，修法是「传纯数据」，不是「搬到能力面」。

**`config.input` 已收口——组里没有任何叶子还带扁平孪生；`tools` 根本不是配置键（issue #527）。**
A6 当时把 `tools` 退回等裁决、把 `wrapup` 退回待做；两条裁决都已落地。这些事钉在
`test/loop-input-keys-slice-498s3a6.test.js`（G1–G5、S）、`test/loop-input-keys-slice-498s3a18.test.js`
（P/G/F/R/N/S）与 `test/loop-config-namespace-497.test.js`（I3）里：

* **`tools` 是永久顶层面（第三站），与 `provider` / `executeTool` / `store` 同类。** A6 的可达性闸口
  证明了理由：宿主交进来的工具声明，其**条目里可以带函数成员**——`handler`、`validate`、`execute`，
  或 `inputSchema` 里的函数。这几种形状经扁平 `tools` **都能交进去**，而写进 `config.input.tools`
  会被拒，因为 `config` 只装数据（子树必须过 JSON round-trip，函数值 intake 当场拒并点名完整路径）。
  同时引擎从不调用这些成员，所以 `tools` 也不是能力面——适配器把每条工具声明投影成
  `{name, description, inputSchema}`（`src/messages/canonical.js`）。#527 因此**拆掉了那个叶子**：`tools` 只住顶层，
  写 `config.input.tools` 现在是**未知叶子**当场拒，文案指向「第三站在顶层」：

  ```text
  unknown config.input option: "tools" ("tools" is a permanent top-level option — the third station —
  write it at the top level: tools: …)
  ```

  **形状（issue #1091，M1）：数组，或一个取值函数 `() => ToolSchema[]`。** `tools: [{ name, description,
  inputSchema, replay? }]` 是数组形态；`tools: () => [...]` 是函数形态，它在**每轮开始时解析一次**——
  位置在本轮折叠判据与请求**之前**，所以宿主可以在 run 中途换掉本轮声明集（deferred 工具那条流程：
  第 N 轮 `scene_tools` 装载，第 N+1 轮的请求才带上它；同一轮内的多个 `tool_use` 仍对着同一份声明
  发出，这是请求形状的结构性限制，不是漏洞）。某一轮解析出哪一份，那一轮的数就从哪一份算：
  工具定义 token 估算、派生 `budgetTokens`、窗口硬上限校验都是**每轮**重算（函数返回非数组当场拒：
  `TypeError: tools() must return an array of tool definitions`）。数组形态保住今天每一个可观察面：
  只解析一次、同一个集、同一批数。引擎把**启动那一次解析当作首轮的解析**——`refreshToolSurfaceForRound`
  直接复用启动结果、首轮不再调一次那个取值函数——所以一个新 run 对首轮只调一次。要让这种复用成立，
  取值函数必须**纯且幂等**：同一轮内重复调用给出同一份声明集，且没有「被多解析一次就会出问题」的副作用。

  **deferred 工具（issue #1091，M2–M4）。** 场景条目可以带 `exposure: "deferred"`，含义是**只进索引、不进
  声明**：在宿主装载它之前，它不进 prompt。装配点只有一个——`assembleToolSurface({ parts, loaded })`
  （`src/tools/surface.js`，`erix-agent/tools` 也转出它），返回 `{ definitions, deferred, executors, errors }`：
  `definitions` 是本轮声明集（`direct` 条目 + `loaded` 里出现的名字），`deferred` 是未装载那些的元数据
  （**字段一个都不剥，含 `replay`**），而 `executors`（连同 registry 的 schema 面）**永远是全量**，所以模型
  真去点一个未装载的 deferred 工具时它照样能执行，不会回「未知工具」。装载状态归宿主持有：
  `createToolLoadState()` 交出 `{ loaded, load, isLoaded, names, rebuildFromRecords, rebuildFromRunState }`；
  `createSceneToolsTool({ getDeferredByScene, getLoaded, load })`（issue #1099）是 opt-in 的 `scene_tools` part，**按场景 id 展开整个场景**——目录段里本来就带着每个场景的 id + 摘要，于是 id 就是句柄、摘要就是索引（不分词、不打分、不召回）。它的五条语义：（1）**整场景展开**，不做子集选择；（2）**未知 id 是明确报错**，并把可装载的场景 id 列出来、不静默；（3）**一次装载总量上界 40 个工具**——单个场景自身 > 40 报「场景太大，请拆细」；（4）**幂等**：已装载的不重复计数，在 `details` 里标进 `already`；（5）**装载与显示分离**：返回的清单总长上界 8000 字符，但**装载是完整的**，截断时明确写「已装载全部 N 个，这里只列出前 M 个」。它读的场景分组来自 `createSceneSurface({ store, selected, loadState }).deferredByScene()`，返回 `Map<sceneId, definition[]>`（收录所有**含 deferred 工具**的场景，值是该场景的全部 deferred 定义），于是 `scene_tools` 能把「已装载完的场景」（`already`）与「真正未知的 id」区分开。把装载完的场景从目录段隐去是另一件事（目录段每轮现算），`deferredByScene` 与目录段各管各的。落盘有两层且**权威不同**：轮记录上的 `toolSurface` 增量（`{ declared, added, removed }`，
  **只在声明集真的变了时才写**）是**事实来源**——`rebuildLoadedToolNames(records)` 读的就是它，压缩之后
  仍读得回来；run-state 里的 `deterministic.loadedTools` 是供直读的**快照**，而且刻意**不是**
  `deterministic.tools`（后者是「调了几次、失败几次」的计数表，还被裁到 16 项）。快照只留 64 个名字并记
  `omitted`；`omitted > 0` 时它**不完整**，`rebuildFromRunState` 会报出来（返回 `{ names, incomplete, omitted }`）
  而不是静默接受——事实来源仍是轮记录，所以合并顺序是**先 run-state、后 records**（`rebuildFromRecords` 会清空并从
  事实来源重算，于是合并结果等于 records 的完整集）。另外 `exposure` 不表示
  副作用类别：写工具集合与只读放行集合仍按名字判定，不从 exposure 推断。

  **技能包 `exposure: "auto"` 策略（issue #1103）。** `buildSkillTools({ exposure: "auto" })` 逐个技能包决定其工具是否 deferred，判据是**整份 schema 的 token 开销**而非工具个数：它对技能包的工具算 `estimateToolDefinitionTokens(tools)`，只有当该估算超过 `AUTO_DEFER_TOKEN_THRESHOLD`（2,000，`src/skills/loader.js`）时才整包 deferred。这个阈值是「第 3 轮装载」的盈亏平衡点：装载一个 deferred 场景本身要多花 ≈ 6,000 input token（一次往返），所以只有 `T × 3 > 6,000` 即 `T > 2,000` 时才划算。小技能因此在 `"auto"` 下走 **direct**（`todo` ≈ 254 token、`getTime` ≈ 49）；要让小技能懒加载，宿主必须在 manifest 里给工具**显式**声明 `exposure: "deferred"`——`"auto"` 只兜真正很肥的场景。单工具自己的显式 `"direct"` / `"deferred"` 始终覆盖策略。

  **场景工厂 `createScene`（issue #1093，M1）。** 每个工具工厂现在都经由一个两层原语构建：
  `createScene({ id, summary, tools })`（`src/tools/scene.js`，`erix-agent/tools` 也转出它），返回
  `{ id, summary, definitions, executeTool }`。每个 `tools[]` 条目是一份完整定义（`name`、`description`、
  `inputSchema`、`exposure`、`replay`）**外加一个必填的 `execute(input, ctx)`**；`createScene` 只剥掉 `execute`
  键来产 `definitions`，其余键按原顺序保留（宿主看到的 definitions 与工具声明逐字一致）。**`execute` 必填：
  缺它的工具在构造当场被 `TypeError` 拒**——绝不静默降级成「声明了但跑不了」。场景内工具名必须唯一（重名
  抛错），`exposure` 只认 `direct` / `deferred`，`replay` 只认 `safe` / `unsafe`。`executeTool(name, input,
  context)` 按名分发，**遇到未知名字抛错且消息里带场景 id**（`未知工具：<name>（场景 <id>）`）；它也接受结构化
  的 `{ id, name, input, context, signal }` 调用形态（`id`→`context.toolUseId`、顶层 `signal`→`context.signal`）。
  **构造期依赖（`cwd`、`notesDir`、`readLedgerRows` …）只闭包在每个工具自己的 `execute` 里，绝不进
  `createScene` 的签名**——工具自己的 `inputSchema` + `description` 就是它的用法契约，工具之间不统一入参形状。
  各工厂原来的双形态 `executeTool(firstArg, positionalInput, positionalContext)` 适配器已删：按名分发只留在
  `createScene` 一处。

   **有意的契约变更——未知工具名（issue #1093）。** 在 `main` 上，`createBuiltinNotesTools` /
   `createDelegateTool` 把未知工具名交给 `createToolRegistry`，后者**返回字符串** `Unknown tool: <name>`——一个
   「像工具输出」的值，不是抛出的错误。经 `createScene` 构建后这条契约是**刻意**改的：未知名字现在**抛错**
   （消息里带场景 id），不再伪装成工具结果，于是未知工具名不再被当成模型可见的工具输出。直接调用这些工厂的
   `executeTool` 且名字可能未知的调用方，需要用 `try`/`catch` 包住调用（或先按 `definitions` 校名字）。走
   `runToolLoop` / 装配面的调用方不受影响：装配面的 registry 仍对未知名回 `Unknown tool: <name>`。我们**没有**
   把 `createScene` 改回字符串形态，这是有意为之。

  **场景清单 `scenes`（issue #1093，M2）。** `assembleToolSurface` 现在还返回 `scenes:
  [{ id, summary, declared: string[], deferred: string[] }]`——每个**同时带 `id` 与非空 `summary`** 的 part 产
  一条。`declared` 是本轮声明集里的名字（direct + 已装载的 deferred）；`deferred` 是仍未装载的 deferred 名字
  （随 `loaded` 增长而变短，某场景 deferred 全部装载后清空）。没有 `id` / `summary` 的 part 是**匿名场景**：
  照常装配（它的定义与执行器照进面），但**不**出现在 `scenes` 里。

  **目录段（issue #1093，M3–M4）。** `renderSceneCatalog(scenes, { maxChars = 4096 })`（`src/tools/scene-catalog.js`，
  已转出）是纯函数，把清单渲染成一段注入 system prompt 的文本：**只列还有未装载 deferred 工具的场景**（全
  `direct` 的场景已经声明，不列），每行一条——`- <id> — <summary>（N 个未声明工具）`，N =
  `scene.deferred.length`；摘要超长就地截断。整段总长上界 `maxChars`（缺省 **4096**）；超了就按**整行**裁剪，
  末尾补 `… (+N more scene(s); narrow with scene_tools)`。没有可列场景时返回 `undefined`（不注入空段）。是否
  注入由宿主决定：给 `runToolLoop` 传 `systemCatalog: () => string | undefined`——一个像 `tools` 那样的**顶层
  选项**（它是函数，进不了 data-only 的 `config`）。引擎**每轮调用它一次、与工具面刷新同批**，把它的文本追加
  到**固定的 `config.input.system` 之后**、收尾指令之前，于是固定前缀逐字稳定、目录段是轮间唯一会动的东西：
  `scene_tools` 装载某场景的 deferred 工具后，下一轮该场景那行消失，且那些工具出现在那一轮的 `tools` 里。

  引擎读侧一字未改：它读的仍是 `effectiveOptions.tools`，而扁平写法就是宿主该写的那一种。
  `config.input.tools` 对**所有**形状都不再存在——纯数据、数组、标量、`undefined` 一律拒（G5）——
  所以这是**闭门**，不是收窄。

  | 发布 | 写 `config.input.tools` |
  | --- | --- |
  | 0.26.0 及以前（**最后已发布**的版本） | `config` 命名空间当时还不存在，所以没有任何宿主写过这个路径——无迁移成本 |
  | 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主的树里这件事生效过 |
  | 0.28.0 及以后（issue #527） | **当场拒**——请写顶层 `tools`；叶子不在 schema 上，文案点名第三站 |

* **`wrapup` 已退役（issue #498 S3 A18）——它是这一组最后一个扁平孪生。** A6 定下的顺序被逐字执行：
  先落**夹具级翻译点**（#528 在 `test/helpers/run-direct.js` 里把 `withInputFamily` 加在 `withSeed` /
  `withRunFamily` 旁边，于是 88 个既有调用方一行没改），再删键。裁决（#495）接受这条**收窄**：*函数*值
  过去在扁平侧是被接受的（引擎只求 `wrapup !== false` 这一个真值——`src/loop/orchestrator.js`——所以函数
  只是恰好 truthy，**从不被执行**；JSDoc 一直声明 `wrapup?: boolean`），而 `config` 子树只装数据。
  于是函数形状现在**两个拼写都被拒**，而 schema **没有**为了让扁平那道门开着被放宽。这条**故意不是**
  `reflection`（issue #530）的处置方式：那一组的成员真的被调用，所以它必须拆成数据半与行为半——
  `wrapup` 没有需要保留的行为半。

  | 发布 | 写扁平 `wrapup` | 写 `config.input.wrapup` |
  | --- | --- | --- |
  | 0.26.0 及以前（**最后已发布**的版本） | 合法——而且它是当时**唯一**的拼写（`config` 命名空间还不存在） | 不适用（没有 `config` 命名空间） |
  | 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主的树里这件事生效过 | 同样**从未发布** |
  | 0.28.0 及以后（issue #498 S3 A18） | **当场拒**——文案点名新家：`unknown runToolLoop option: "wrapup" (its canonical home is config.input.wrapup; the flat spelling is rejected)` | 唯一合法拼写；叶子仍在 schema 上，展开相把它写回 `effectiveOptions.wrapup`，所以引擎每个读侧都不变 |

这条账目是**派生**的、不是记出来的：`input` 组里仍带扁平孪生的成员现在是**零**，而且判据不数叶子——
它拿白名单里**每一个名字**去问 `configPathForOption`，断言没有任何一条答出 `input.` 开头的路径
（`test/loop-input-keys-slice-498s3a18.test.js` 的 N 段）。这就是为什么没有人需要复述「组里今天有几个
叶子」：判据说的是**映射**，不是条数。第三站也双向派生：**两个家都没有**的键（`configPathForOption` 与
`capabilitiesPathForOption` 都返回 `undefined`）恰好等于 `TOP_LEVEL_SURFACE_OPTION_NAMES` 加两个容器——
所以它的长度正好是 `TOP_LEVEL_SURFACE_OPTION_NAMES.length + 2`，只在新增一个永久顶层选项时才增长（对着
这两张表现测，别信记住的整数：今天是十三，即名单的十一个成员加上 `config` 与 `capabilities`）。把 `config.input.tools` 叶子加回去会让自检变红
并点名该键，这就是「账目在跑、不是抄的期望值」的反向证。

**这三个词还活在另外六张面上，本片一张都没动。** 整词 grep `system` / `tools` / `wrapup` 捞出来的远不止
那三个选项，迁任何一个都是回归：

| 面 | 住在哪 | 状态 |
| --- | --- | --- |
| `runToolLoop` 顶层选项 | `RUN_TOOL_LOOP_OPTION_NAMES`（`src/loop/option-normalization.js`） | `system` **已被 A6 退役**；`wrapup` **已被 A18 退役**（扁平写法当场拒，家 `config.input.wrapup`）；`tools` 是**永久顶层面（第三站）**，与 `provider` / `executeTool` / `store` 同类——它根本没有嵌套家 |
| `config.input.*` | `CONFIG_NAMESPACE_SCHEMA.input`（`src/loop/config-namespace.js`） | **数据**叶子的规位之家——`tools` 自 #527 起**不在其中**（叶子已拆） |
| provider 请求字段 `system` / OpenAI 的 `role: "system"` | `src/messages/canonical.js` | **一字未动**——那是引擎的**读侧**，展开相就是喂它的 |
| `systemPrompt` / `systemPromptMode` / `systemPromptFile` | issue #505 那两片——**独立选项**，从来不是本组的成员 | **一字未动**；两个都不是 `runToolLoop` 的顶层键，也没有配置面之家 |
| 反思收尾的容器（`config.run.reflection.wrapupNormalize`） | `src/loop/orchestrator.js`、`src/reflection/wrapup.js` | **一字未动**——与顶层那个布尔 `wrapup` 是两个东西 |
| `erix-agent/tools` 子路径导出与工具注册表（`src/tools/index.js`） | 能力面 | **一字未动**——它是模块导出，不是选项键 |

`context` 这一条比另外两个多一句**必须读**的话：它是一个**混装壳**——同时容得下数据成员
（`budgetTokens` / `keepRounds` / `strategy` 名字）与行为成员（`onBeforeFold` / `onAfterFold` /
`stubFor` / `recoveryHint` 四个函数，加上 `strategy` 的对象形态），而 `config`
**只装数据**（子树必须过 JSON round-trip 等值）。所以顶层 `context` 被拒时，文案**一次点名两站**：

```text
unknown runToolLoop option: "context" (its canonical home is config.folding.context; the flat spelling is rejected)
  — this shell holds both data and functions: write data as config.folding.context.<leaf>,
    and behaviour members as capabilities.hooks.<name>
    (onBeforeFold / onAfterFold / stubFor / recoveryHint) or capabilities.ports.strategy
```

> **已退役（issue #898，BREAKING）。** `protectedMessage`——那个把消息标为「不可折叠」的旋钮——
> 两种写法都没了（`config.folding.context.protectedMessage` 与 `capabilities.hooks.protectedMessage`），
> `compactionStats[].protectedDowngraded` 也没了（不再有任何「降级」，那份计数失去意义）。
> 现在折不折只看预算。CLI 以前绑到这个旋钮上的那条判据 `isRealUser`（`src/compact/helpers.js`）**并未退役**：
> 折叠与锚点那几面仍然拿它找真实用户轮。写旧 `context` 键的处理与 #499 之后的 `context.onFoldSummary` 逐字同口径：
> 装配口一条 `context_unknown_option`、直连静默放行、**都不抛**；而 `capabilities.hooks.protectedMessage`
> 作为未知的 `hooks` 成员被拒。删了保护不丢信息：被折轮的原文仍可用 `recall_read`（issue #896）
> 从账本按轮号**逐字**取回。它还接 `pattern`——**在账本上做 grep**：默认子串，`pattern` 带正则元字符时
> 按正则（正则非法则回落子串、不抛）。于是「我记得写过，但记不得在第几轮」不必先想起轮号。两种模式都有硬顶
> （单段 300 token、最多 5 段、单次 1500 token），而且**一定报自己处在哪个状态**：`found` /
> `no_match`（搜过、确实没有）/ `truncated`（归档夹断过这段，未命中可能是残片）/ `unrecoverable`
> （轮在、正文没存）/ `empty`（一条都没写过）。`no_match` 刻意**不**并进 `empty`：如果只是被夹断却告诉
> 模型「没有」，模型会断定这段历史不存在。

只指一站等于让宿主照做再撞第二次：把 `onBeforeFold` 写进 `config.folding.context` 会被
「`config` 只装数据」拒，那时它才被告知 `capabilities.hooks.onBeforeFold`。两站必须在**同一句**里
出现——升级时那是唯一的路标。这条文案由 `CAPABILITY_SLOT_DESTINATIONS` 派生（不是给 `context`
写的特例），所以任何「同时容得下数据与行为」的壳都会自动带上第二站：`retry` 的第二站是
`capabilities.ports.sleepImpl`。

读侧照旧：展开相把这三个叶子逐字写到 `effectiveOptions.context` / `.toolResultTtl` /
`.toolResultFoldMinTokens` 上，所以**引擎的读侧一字未改**。装配口 `policy.context` 没有被收窄
（函数叶子仍可经它送达，行为与 0.26 逐字相同），但随包契约只承诺 `capabilities.*`。

0.27.0 里那张 `config.observers` 分组在 **0.28.0 已被整组删除**（issue #498 S4a）：回调不是数据，
装着一个回调的 `config` 子树过不了 JSON round-trip。回调住在 `capabilities.hooks`（下一节）。
`finalGuard` 因同一个理由离开了这张表——它的值**必须**是函数，按下面的判据它是行为载体、不是数据；
顶层扁平 `finalGuard` 一字未动，它的嵌套之家是 `capabilities.hooks.finalGuard`（issue #498 S4b）。
同一刀里 `deliverables` 也离开了这张表，理由相同：它的每一条都带函数 `check`，所以住在
`capabilities.checks.deliverables`。`prompt` 组改名为 `input`（issue #498 S4b），并收进了
`tools`——`tools` 那段历史见下面的披露。

它由五条规则管着：

- **优先级** —— 同一个旋钮两种写法都给时，`config.*` 赢。扁平键继续被接受，且只要它是唯一写法，
  行为与今天逐字相同。叶子设成 `undefined` 逐字等于「没给」（与扁平合并用的是同一条规则），
  所以它既不覆盖扁平值、也不算冲突。
- **冲突不静默** —— 两种写法都给了**不同的值**时，引擎在第一轮之前发一条
  `config_override_conflict` 事件：`{ type: "config_override_conflict", runId?, conflicts: [{ path, key }], detail }`。
  载荷只带路径与键名（值可能是函数或大对象）。这条事件上的观察者抛错与其他观察者通道同口径被隔离——
  经 `onObserverError` 记账，run 继续跑。
  **同一条事件也管第二对来源**（issue #497 复审 R4）：装配口的 `policy.config` 与调用级 `config`
  是**同一棵树**的两种来源，而调用级那份按**整棵**覆盖（既有「后写者胜」的合并规则，一字未改）。
  这次覆盖逐叶上报，用的就是同一条事件、同一套字段：两个源里**同一个叶子都给了不同的值**时，
  该叶子在 `conflicts` 里出现一次（`{ path, key }`，按 path 去重，顺序 = 分组顺序 + 组内声明顺序）。
  值相同、或只有一边给了值的叶子都不算冲突——同时注意整棵覆盖的另一面：只写在**被覆盖的那棵树**
  里的叶子会被**丢掉**（回到默认值），别把两个源当逐叶合并用。修之前实测：policy 写
  `run.maxRounds: 4`、调用级写 `1` ⇒ 只跑 **1** 轮、**零**事件。
- **结构等价** —— 同一份配置写成扁平与写成 `config`，规范化后的 `effectiveOptions` 逐键相同。
  展开发生在**合并后**的表示上（装配口已折进来之后、语义相之前），所以 `config` 里的值走的是与
  扁平孪生完全相同的那套校验：`config.folding.context` 里拼错的摘要旋钮名抛的是与扁平 `context`
  同一句，`config.timing.retry.sleepImpl` 已经不是回调字段了（#520）：引擎只从
    `capabilities.ports.sleepImpl` 读定时器，所以 `config` 下的函数按函数被拒，非函数值留在原地当惰性数据。
- **函数值 intake 当场拒绝**（issue #498 S4a）。JSON round-trip 是事后体检，拒绝才是保证——它让
  「宿主以为设置了、其实没设置」不可能发生。整棵 `config` 子树逐节点走（含数组元素），任何函数值
  启动即抛并点名**完整路径**（`config.folding.context.onBeforeFold`，不是含糊的 `onBeforeFold`）：
  `config` 面真正装的是数据，这句话当年点名的那些壳**如今在配置面全部被拒**——
    被调用的字段都在能力面：`capabilities.ports.sleepImpl`（#520）、`capabilities.hooks.onReflection` 与
    `capabilities.ports.judgeProvider`（#530）、以及 `capabilities.hooks.onBeforeFold` / `onAfterFold`。
  报错同时说清规范之家，而且**点名真实路径**：宿主回调是 `capabilities.hooks.<name>`
  （`config.folding.context.onBeforeFold` → `capabilities.hooks.onBeforeFold`），交付物判据是
  `capabilities.checks.deliverables`，端口实现是 `capabilities.ports.<slot>`——
  `config.timing.retry.sleepImpl` → `capabilities.ports.sleepImpl`、
  `config.run.reflection.judge.provider` → `capabilities.ports.judgeProvider`、
  `config.folding.context.strategy`（及其下一层）→ `capabilities.ports.strategy`。
  这个映射不是只看叶子名猜的：**完整路径**去对已登记的去向
  （`CAPABILITY_SLOT_DESTINATIONS`（`src/loop/capabilities-namespace.js`）），所以叶子名本身
  说明不了什么的那种（`provider`）也能落到真实的槽位。配置面自己的**数据键**
  （例如 `config.input.wrapup`）根本没有能力面之家，文案就直说
  `there is no capability home for it: …`，不编一个出来。
  **不存在「收下再在展开时丢函数」**——抛发生在**任何宿主端口被读取之前**。两个曾经是这条规则
  尴尬处的叶子现在**根本不在配置面上**：`config.guard.finalGuard` 与 `config.guard.deliverables`
  （issue #498 S4b）——见上面那张表与下面的 `capabilities` 一节。
  **历史**：issue #498 S4c 之前，这句的尾巴是「其余是对应的能力面端口位」——而那个端口位当时
  **并不存在**（`capabilities.ports` 还没开）。上面那些路径是现在逐条点出来的结果。
- **能力键一律拒绝** —— `CAPABILITY_OPTION_NAMES`（`src/loop/config-namespace.js`）里的 22 项能力
  选项不是配置：`provider`、`executeTool`、`store`、`modelConfig`、`assemblyPort`、
  `signal`、`todoStateProvider`、`semanticStateProvider`、`onEvent`、
  `onObserverError`、`onPersistenceError`、`diagnostics`、八个观察者通道（`onRound`、`onJudge`、
  `onToolResult`、`onDelta`、`onReasoningDelta`、`onToolCall`、`onUsage`、`onFoldSummary`）、
  `finalGuard` 与 `deliverables`。把它们写进 `config`（顶层或组内）⇒ 启动即抛并点名该键；有
  新家的还会点出新家（`capabilities.hooks.<name>` / `capabilities.checks.<leaf>`），错误带着与
  其他闸口相同的 `via` 标签（`"direct"` / `"assembly"`）。
  只以**能力面槽位**存在的 9 个叶子（issue #498 S4c 起了头八个，issue #753 C1 加了 `hooks.nextUserTurn`；`hooks.continuityProvider` 随会话续接整包退役，issue #568/#589/#598/#640）不在这份名单里，因为它们根本不是顶层选项：
  把 `sleepImpl` / `onBeforeFold` / … 写在 `config` 顶层、或写高一层（`config.timing.sleepImpl`、
  `config.folding.onBeforeFold`）回的是 `unknown config.<group> option: … (… belongs to
  capabilities.<group>.<leaf>)`；写在它真正的嵌套老住处（`config.timing.retry.sleepImpl`）撞的是
  上面那条函数值拒绝。
  **这条收窄只作用于新命名空间**：直连路线的优先级规则（显式细粒度选项盖过装配口提供的同名成员，
  `src/loop/option-normalization.js`）**自 0.30.0 起是另一回事**（issue #519）：
  `runToolLoop({ assemblyPort, provider })` 现在启动期抛，不再让显式 `provider` 赢，
  `test/contract/assembly-port.js` 对那条路线断言抛。**装配口 helper 的 `overrides` 参数自 0.28.0 起
  就已经是这条规则**（issue #498）：`assemblyPortOptions(port, { provider })` 同样启动期抛，不再静默
  取胜者——见上面「调用期覆盖通道」一节。两个入口，一条规则。

  **这条线画在哪里（issue #497 复审 R1，判据是行为面）：** 能力面 = 宿主递进来的**行为载体**——
  引擎**调用或解引用**的函数与端口对象（端口方法被调、信号被监听、回调被投递）。配置面 = 引擎
  **按已知字段校值并解释**的数据——枚举字面量、数字、布尔、字符串标量、结构已知的对象。所以有
  四个键从能力面移到了配置面（写进 `config` 会被接受并真的生效）：`persistence`
  （`config.run.persistence`；`"none"` / `"required"` 字面量被校验并决定持久化路径——`"required"`
  会打开 transcript store 的方法校验）、`model` / `modelMetadata`（`config.metadata.*`；
  `contextWindowTokens` / `maxOutputTokens` 两个数字被 `modelMetadataFor`（`src/loop/budget.js`）
  读去推压缩预算与「15% 窗口」的输出上限）、`session`（`id` 被校验、
  `modelSlot` 被交给 `modelConfig.resolve`、`initialMessages` 被读）。旧判据
  「能力面 = 引擎不解释其值」对这四个键**实测为假**。注意 `session` 只装数据：0.27 草案里还有一条
  `session.resume` → 扁平 `resume` 的别名，那条别名已经删掉（issue #498 S4b）——现在写
  `session.resume` 在**两条入口路线**上都会抛（装配口的 `createAssemblyPort`，以及直连
  `runToolLoop` 选项经同一道语义相（`collectSemanticOptionProblems`，规则本体与文件出处见本文开头），
  并点名完整路径 `session.resume`、指向 `config.run.resume`（扁平 `resume` 本身也已在 0.28 被
  issue #498 S3 A19 退役，所以文案不再把它当作可行出路）。它不会被静默丢掉：
  直连路线以前收下这个键然后照常跑（没有续跑），那正是本版要消掉的「配了等于没配」。
  `session` 是数据，但**容器**唯一的家是顶层（issue #531）：规位 `config.metadata.session` 当场被拒，
而判词点名载荷的家 `config.folding.context.session`（issue #551）——见下面「`session` 是端口类键」一节。
  
  **历史：`tools` 曾是最后一个不满足这条判据的键**（issue #498 S4a 发布时它还在能力面上）。
  引擎从不**调用**工具声明的成员——它校 `replay`（枚举字面量）、读 `name` / `inputSchema`，然后把这个
  对象原样送进请求体。S4b 先把它搬进 `config.input.tools`；**issue #527 随后证明那个家不对**：
  工具条目可以带函数成员（`handler` / `validate` / `execute` / `inputSchema` 里的函数），所以只装数据的
  `config` 子树装不下所有合法形状。裁决拆掉了那个叶子，把 `tools` 定为**永久顶层面（第三站）**，
  与 `provider` / `executeTool` / `store` 同类。于是能力面**就是**纯粹的「行为载体」——那个反例不再
  存在，而 `config.input.tools` 现在是未知叶子。同一 S4b 刀把交付物判据反向搬走
  （`config.guard.deliverables` → `capabilities.checks.deliverables`）。**`capabilities.provider` 仍然被拒**——适配器端口对象（`provider`、
  `store`、`signal`、`modelConfig`、`executeTool`）留在顶层选项或装配口成员里，「它们要不要搬进
  `capabilities`」这件事**还没有裁决**。但这已经不等于「没有端口容器」：自 issue #498 S4c 起容器
  `capabilities.ports` **确实存在**——成员只是三个**壳内实现**槽位（`sleepImpl` / `judgeProvider` /
  `strategy`），即引擎自己去解引用或调用的那些端口，不是宿主递进来的适配器。所以「端口容器存在」
  与「`provider` / `store` 搬进了 `capabilities`」是两件事，今天只有前一件是真的。这里原来的写法
  （「那是更后面那一刀的裁决，这里不作承诺」）说的是一个**将来的决定**，不是错话：**S4c 就是那一刀
  的到来**，而它只裁了壳内那一半；`provider` / `store` 那一半仍然开着，本文仍然不对它作承诺。
  已经存在的成员见下面的「`capabilities.ports`」一节。
  
  已经落地的是这条判据的另一半：自 0.28.0 起 `config` 子树**只装数据**，所以它**真的**过 JSON
  round-trip 等值——而且这条性质由默认套件机器断言（每个 schema 叶子一个代表性数据取值，然后
  `JSON.parse(JSON.stringify(cfg))` 逐叶比）。两条闸口守着它：上面那条函数拒绝，以及「值必须是函数的
  叶子根本不在配置面上」。

  **`runId` / `cwd` 也是配置**（issue #497 复审第二轮——上一轮给判据加的那条「身份/环境注入」腿
  **取消**），所以它们是 `config.run.runId` / `config.run.cwd`；顶层扁平键一字未动（这是新增别名，
  不是迁移）。两条理由：
  1. 判据的价值在于**机械可检验**：能力面 = 被调用/被解引用的行为载体，配置面 = 被校值并解释的
     数据。为两个键单开一条例外，判据就退化成「先分好类、再补理由」——谁来分类都能自证。
  2. 更强的正向理由：0.28 的可检验目标是「`config` 子树必须过 JSON round-trip 等值」。`runId` /
     `cwd` 是**字符串标量、天然 JSON 安全**，而能力面应当只剩函数/端口对象。把它们留在能力面，
     那条 0.28 判据就得反过来开例外——一条要豁免两个字符串键的 round-trip 规则已经不算规则。
- **形状与名称** —— `config` 本身必须是对象（`null`、数组、字符串都抛）；未知分组、未知叶子、
  把扁平键写在 `config` 顶层（`config.maxRounds` 会被回一句「写 `config.run.maxRounds`」）、
  把叶子写在 `config` 顶层（`config.messages` 会被回一句「写 `config.input.messages`」）、
  以及把叶子写错组（`config.run.temperature` 会指向 `config.tuning.temperature`）都在
  **任何宿主端口被读取之前**抛，并把该层接受的名字按 schema 枚举出来。**改过名的分组**回的是去处
  而不是一句光秃秃的「未知」：`config.prompt` 会得到
  `config.prompt: the "prompt" group is now "input" (write config.input.<leaf> instead, e.g.
  config.input.system)`。

`config` 从不进引擎：展开会把它删掉，所以 `effectiveOptions`——以及 `normalizeRunToolLoopOptions`
（`src/loop/option-normalization.js`）返回的 `explicitOptions`——里只剩扁平键。装配口的 `policy`
同样接受 `config`，于是两条入口路线共用这一次展开（`via` 标签负责说明是哪条路线抛的）。

过渡口径：新宿主只用 `config`。顶层扁平键是**原语 / 过渡面**——继续接受、继续校验、继续有文档——
但行进方向是一面。它们的删除窗口属 #495 的发布阶梯，且**还没有发生**：本次改动一个扁平键都没删。

本节与下一节描述的都是**本分支这棵树**（0.28.0 那条线——`package.json` 由发版那一刀抬，不由功能改动抬）。

**扁平写法的版本口径（issue #498 S3，`metadata` 组 A8 段——第九片：`config.metadata` 的四个小键
`modelMetadata` / `requestId` / `toolContext` / `expert`）**：

| 发布 | 写 `modelMetadata` / `requestId` / `toolContext` / `expert` |
| --- | --- |
| 0.26.0 及以前（**最后已发布**的版本） | 顶层照旧接受——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主的树里这件事生效过 |
| 0.28.0 及以后（issue #498 S3 第九片） | **当场拒**——请写 `config.metadata.modelMetadata` / `.requestId` / `.toolContext` / `.expert`。名称闸口抛 `unknown runToolLoop option: "modelMetadata" (its canonical home is config.metadata.modelMetadata; the flat spelling is rejected)` |

两条性质成立，且都有机器判据：

* 展开相仍把它们逐字写到 `effectiveOptions.modelMetadata` / `.requestId` / `.toolContext` /
  `.expert`，所以**引擎的读侧一字未改**——读它们的是 `src/loop/budget.js` 的 `modelMetadataFor` /
  `toolContextFor`，以及把值转交给它们的 orchestrator 解构，本片一处未碰。叶子仍留在
  `CONFIG_NAMESPACE_SCHEMA.metadata`（`src/loop/config-namespace.js`）里，尽管顶层键已离开
  `RUN_TOOL_LOOP_OPTION_NAMES`（`src/loop/option-normalization.js`）：**删扁平键 ≠ 删叶子**。
  退役只是**写侧拼写**的变更，与前八片同一机制；
* 文案**只点一站**。`CAPABILITY_SLOT_DESTINATIONS`（`src/loop/capabilities-namespace.js`）里没有为
  这四个名字登记任何东西，所以文案**不带** `capabilities.*` 那一站。这是派生的，不是承诺：谁给它挂上
  行为成员，第二站会自己出现。

**本片接受的那条收窄，直说。** 这四个值都是**不透明的身份载荷**——引擎从不调用它们，只把它们**转发**
出去（进工具上下文、judge 简报与预算推导），其中引擎真正按名字读的只有 `modelMetadata` 的两个数字
（`contextWindowTokens` / `maxOutputTokens`）。所以搬进 `config.metadata.*` 的代价只有一条：**函数值
在 intake 当场被拒**，因为 `config` 子树必须过 JSON round-trip 等值。文案把两半都说出来——*这个叶子
只装数据*，**以及** *引擎从来没调用过它，只把值转发出去*——于是宿主不会把它读成「我丢了一项能力」：

```text
config.metadata.expert is not accepted: "expert" is a function, and the config namespace holds data
only (the config subtree must survive a JSON round-trip unchanged) — there is no capability home for
it: "expert" is a data key of the config namespace — the engine never calls it, it only forwards the
value — so pass plain data (host callbacks belong under capabilities.hooks.<name>)
```

这条**不对称**被钉成 as-is，而不是抹平：同组仍在扁平面上的成员的扁平写法今天照旧**收**函数，
且 `typeof` 一路保持到工具上下文；而规位**拒**。`test/loop-metadata-keys-slice-498s3a8.test.js`
（F1 / F2）就是这根钉子——下面的 A9 段之后它指向 `session`（组里唯一还能扁平写的成员）：谁放宽或
收紧了任何一边，它都会红。

**扁平写法的版本口径（issue #498 S3，`metadata` 组 A9 段——第十片：本组的*大三个*
`user` / `model` / `task`）**：

| 发布 | 写 `user` / `model` / `task` |
| --- | --- |
| 0.26.0 及以前（**最后已发布**的版本） | 顶层照旧接受——那些版本只认这一种写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主的树里这件事生效过 |
| 0.28.0 及以后（issue #498 S3 第十片） | **当场拒**——请写 `config.metadata.user` / `.model` / `.task`。名称闸口抛 `unknown runToolLoop option: "task" (its canonical home is config.metadata.task; the flat spelling is rejected)` |

这一片是**先量后写**的，而那个量正是它不需要夹具的原因：只从白名单删掉一个键时，全量分别红
**`user` 6 格 / `model` 5 格 / `task` 13 格**（和 24；三个一起删 **15** 格 ⇒ 重叠 9 格——三个单键红格
集合的并集，这个方法用实测的四键全删校验过：并集 29 = 实测 29），远低于「~150 格 ⇒ 需要 #521 式
夹具级翻译点」的阈值。**没有任何东西在宿主背后被翻译**：每一个写点都在同一个 commit 里搬到了规位。

两条性质成立，且都有机器判据（`test/loop-metadata-keys-slice-498s3a9.test.js`）：

* 展开相仍把它们逐字写到 `effectiveOptions.user` / `.model` / `.task`，所以**引擎的读侧一字未改**——
  读它们的是 `src/loop/budget.js` 的 `toolContextFor` / `modelMetadataFor`、
  `src/loop/task-brief.js` 的 `resolveTaskBrief`，以及把值转交出去的 orchestrator 解构。叶子仍留在
  `CONFIG_NAMESPACE_SCHEMA.metadata` 里，尽管顶层键已离开 `RUN_TOOL_LOOP_OPTION_NAMES`：
  **删扁平键 ≠ 删叶子**（P2/P3）；
* 与 A8 相同的收窄：规位里**函数值被拒**，文案把两半都说出来（只装数据 **以及** *引擎从来没调用过
  它，只把值转发出去*）。这三个值都是不透明身份载荷——引擎只按名字读已知字段（`model` 的两个窗口
  数字），其余原样转发。

**`session` 是端口类键：两个入口、一个家（issue #531）。** 本节讲的是**容器**；不透明载荷是另一个键，
住在 `config.folding.context.session`（issue #551）。#498 S3 量过它之后是*退回*（19 格红，所以
拦下它的不是体量）；#531 把这个问题的另一半裁决完。`session` 与 `provider` / `executeTool` / `store` /
`modelConfig` **同类**：它是**装配口成员**，而顶层选项与端口成员是**同一个值的两个入口**——
`assemblyPortOptions(port).session === port.session`（引用相等，不是 deepEqual），构造期冲突文案也把
`port.session` 点成同一个键的来源。这个双入口正是宿主最容易踩的坑：`createAssemblyPort({ session })`
与 `runToolLoop({ session })` 不是两处设置，而是**同一个值被看见两次**；直连路线上显式顶层选项赢过
端口成员。

所以裁决是**两个入口、一个家**：家在**顶层**——`session` 是永久顶层面，即第三站
（`TOP_LEVEL_SURFACE_OPTION_NAMES`，10 → 11），与 `provider` / `executeTool` / `store` / `modelConfig` /
`tools` 同一个桶。`config.metadata.session` 叶子已被拆掉，写它当场被拒；#551 之后判词还会**点名载荷的家**，
不再只把宿主推回顶层：

```
config.metadata.session: the opaque per-run payload's home is config.folding.context.session (the fold-context shell's reserved key — the engine hands it to executeTool as context.session); the top-level `session` option is the run identity container (session.id / session.modelSlot / session.initialMessages), not a payload home
```

| 版本 | 写 `config.metadata.session` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 根本没有 `config` 命名空间，所以这个问题不存在——`session` 是顶层选项，那是那些版本唯一认识的写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「那个叶子存在」的树 |
| 0.28.0 起（issue #531，判词文案 issue #551） | **当场拒**——运行身份写顶层 `session`，不透明载荷写 `config.folding.context.session`。上面那句就是闭门文案；引擎读侧一字未动（`effectiveOptions.session` 还是原来那个值） |

三半都有机器判据（`test/loop-metadata-keys-slice-498s3a9.test.js` S1–S3）：两个入口同值（S1）、冲突文案
点名 `port.session`（S2）、闭门——顶层照收而 `config.metadata.session` 逐字回上面那句（S3）。于是这组
**收口**：`config.metadata` 里不再有扁平孪生。

**这三个词还活在别的面上，本片一个都没动：**

| 名字 | 另一张面 | 证据 | 动了吗 |
| --- | --- | --- | --- |
| `user` | 消息 role `"user"`（轮次分组、请求用户视图） | `src/messages/rounds.js`、`src/loop/request-user-view.js`、`test/loop-request-user-invariant.test.js` | **没动**（N1） |
| `user` | fold-context 壳 `context.user` | `src/loop/budget.js`（`toolContextFor` 的 fallback 链）、`src/assembly-validators.js` | **没动** |
| `user` | provider 请求体字段 `user`（`extraBody` / `providerOptions`） | `src/providers/*`、`test/providers/request-injection.test.js` | **没动** |
| `model` | `modelConfig` 端口（第三站） | `src/assembly.js`、`src/loop/orchestrator.js` | **没动**（N3） |
| `model` | 模型槽位字段 `slots.default.model` | `src/config/slot-provider.js`、`bin/cli.js` | **没动** |
| `model` | provider 请求体字段 `model` | `src/providers/openai.js` | **没动** |
| `task` | fold-context 壳 `context.task`（显式 task 赢过它——as-is） | `src/loop/task-brief.js`（`resolveTaskBrief`）、`src/assembly-validators.js` | **没动**（N2） |
| `task` | `task-brief.js` 的字符串读（`typeof === "string"` + `trim()`） | `src/loop/task-brief.js` | **没动**——读侧 |
| `task` | `erix_run` 扩展自己的 `task` 入参（`core.run({ task })`） | `examples/pi-extension/erix-run-core.js` | **没动**——另一张 API 面 |
| `session` | 装配口成员 `port.session` | `src/assembly.js`（`assemblyPortOptions`） | **没动**——同一个值，所以顶层就是它唯一的家（两个入口、一个家；#531） |
| `session` | CLI `--session <id>` 参数（会话 id 字符串，喂给 `runId`） | `bin/cli.js` | **没动**——完全是另一个键 |

**建议噪声是实测的，不是假设。** 「did you mean」的候选池是**现役**白名单，而 `model` 与
`modelMetadata` 只差一个编辑距离。退役之后，精确拼写**完全不会**得到建议（距离 8 > 阈值 5），
所以文案里只有规位路径——写错 `modelMetadata` 的宿主被指向 `config.metadata.modelMetadata`，永远不会
被建议成 `model`（S1）。候选池变小的代价也如实写：`modelMetada` 这类**拼写错误**现在既没有建议、也
没有规位，只剩「未知选项」原句（S2，as-is 钉）。

**这四个词还活在别的面上，本片一个都没动：**

| 面 | 在哪 | 状态 |
| --- | --- | --- |
| `runToolLoop` 顶层选项 | `RUN_TOOL_LOOP_OPTION_NAMES`（`src/loop/option-normalization.js`） | **本片退役的**（唯一搬走的那一面） |
| `config.metadata.*` | `CONFIG_NAMESPACE_SCHEMA.metadata`（`src/loop/config-namespace.js`） | 规位——写这里 |
| 装配口 `policy.modelMetadata` / `.requestId` / `.toolContext` / `.expert` / `.session` | `src/assembly.js`——端口成员，不是顶层选项 | **未动**（#525 的面）；它们照旧到达 run。`policy.session` 与顶层 `session` 选项是**同一个值**（#531） |
| `context.expert` / `.requestId` / `.toolContext`（fold-context 壳） | `src/loop/budget.js`（`toolContextFor` 的 `?? context?.<key>` fallback 链） | **未动**——fallback 链照旧生效，显式 `config.metadata.*` 仍赢过它（P5-b） |
| 交给 `executeTool` 的工具上下文 / judge 简报 | `src/loop/budget.js` 里的 `toolContextFor`，由 `src/loop/orchestrator.js` 转交 | **未动**——那是引擎的**读侧** |
| 槽位窗口数字（`slots.default.contextWindowTokens` / `maxOutputTokens`） | `src/config/slot-provider.js` | **未动**——配置文件不是 `runToolLoop` 选项 |

**`run` 组 A11 段的扁平写法版本口径**（issue #498 S3，第十一片——本组的**小四件**：
`invalidArguments` / `replayPolicy` / `writeToolNames` / `writeToolPathKeys`）：

| 发行版 | 写 `invalidArguments` / `replayPolicy` / `writeToolNames` / `writeToolPathKeys` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层照收——那些版本只认这个写法 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装到过「这件事有影响」的那棵树 |
| 0.28.0 及以后（issue #498 S3，第十一片） | **当场拒**——写 `config.run.invalidArguments` / `.replayPolicy`。名称闸口抛 `unknown runToolLoop option: "invalidArguments" (its canonical home is config.run.invalidArguments; the flat spelling is rejected)`。**issue #229 对四键中的两个走得更远**：`config.run.writeToolNames` / `config.run.writeToolPathKeys` 连叶子一起退役，所以这两个名字**任何**拼法都被拒，取值是引擎内部默认值 |

本片是**先量后写**：只从白名单删一个键、跑全量，实测红格 **`invalidArguments` 4 /
`replayPolicy` 9 / `writeToolNames` 6 / `writeToolPathKeys` 5**（和 24；四键同删 **14** ⇒ 重叠 10），
全部远低于「单键 > ~150 格 ⇒ 先落 #521 式夹具级翻译点」的阈值 ⇒ 本片**没有**翻译点，每个写点都在
同一个 commit 里搬到了规位。

**闸口二（可达性对照）在任何键被删之前先跑过**——因为前面两片（#527 的 `tools`、#531 的
`session`）正是被这一步拦下的：一个「扁平可达、规位被拒」的形状会把接受面**静默收窄**。
八格合法取值形状逐个走 `runToolLoop` 真入口，扁平 vs 规位，两侧退出码全为 0：

| 键 | 合法形状 | 扁平 | 规位 |
| --- | --- | --- | --- |
| `invalidArguments` | `"reject"` / `"execute"` | exit 0 / 0 | exit 0 / 0 |
| `replayPolicy` | `"always-replay"` / `"per-tool-declaration"` | exit 0 / 0 | exit 0 / 0 |
| `writeToolNames` | `["work"]` / `[]` | exit 0 / 0 | exit 0 / 0 |
| `writeToolPathKeys` | `["path", "file_path"]` / `[]` | exit 0 / 0 | exit 0 / 0 |

所以四个键都是**数据形状**的键（两个枚举标量 + 两个字符串数组），没有一个是混装壳，**一个都没退回**。
对照里唯一的差异落在**非法形状**上：数组里夹函数元素过去在扁平侧被**静默过滤**（名字集规范化只留
字符串），现在在规位侧被**当场拒**（`config` 子树只装数据）。这与 A8 为 `metadata.*` 钉下的收窄
是同一条，钉成 as-is 而不是抹平——`test/loop-run-slice-498s3a11.test.js` 的 F2 就是那颗钉子。
它不是丢能力：引擎从不调用那些元素，只读字符串项。（那张表是四键当时仍可写时做的测量；issue #229
已将两个 write 键整条退役，它们的取值现在来自引擎内部默认值。）

两条性质成立，都有机器判据（`test/loop-run-slice-498s3a11.test.js`）：

* 展开相仍逐字写回 `effectiveOptions.invalidArguments` / `.replayPolicy`（直到 issue #229 之前还包括
  `.writeToolNames` / `.writeToolPathKeys`——这两个现在的取值改为来自 `src/loop/orchestrator.js` 里的
  引擎内部默认值），所以**引擎读侧一行未改**——读侧是 `src/loop/orchestrator.js` 的引数裁决与
  resume 重放分支、`src/loop/budget.js` 的名字集规范化、`src/reflection/judge.js` 的路径键选取，
  三个文件都没动。`invalidArguments` 与 `replayPolicy` 仍留在 `CONFIG_NAMESPACE_SCHEMA.run` 里，
  尽管顶层键已离开 `RUN_TOOL_LOOP_OPTION_NAMES`：**删扁平键 ≠ 删叶子**（P2/P3）；issue #229 对两个
  write 键走得更远，把叶子本身也删了（默认值没动）；
* 拒绝文案只点**一站**。这四个名字在 `CAPABILITY_SLOT_DESTINATIONS`
  （`src/loop/capabilities-namespace.js`）里一条都没登记，所以文案里**没有** `capabilities.*` 提示
  （N1）——这是派生结果，不是承诺。

**这四个词还活在别的面上，本片一个都没动：**

| 名字 | 另一张面 | 证据 | 动了吗 |
| --- | --- | --- | --- |
| `writeToolNames` / `writeToolPathKeys` | judge 的**读侧**：写工具集与路径键优先级，产出 `filesWritten`（#229 之后这两个是引擎内部默认值，不可配置） | `src/reflection/judge.js`（`rawWritePath` / `rawWritePaths`）、`src/loop/termination.js` | **没动**——读侧（R3/R4、N3） |
| `replayPolicy` | 每个工具项上的重放声明 `replay: "safe" \| "unsafe"`（**另一个键**，有自己的拒绝文案） | `src/loop/orchestrator.js`、`test/loop-resume.test.js` | **没动** |
| `replayPolicy` | `session.resume` 那条裁决（#531：`session` 是第三站成员，`config.metadata.session` 是闭门） | `src/loop/config-namespace.js`、`test/loop-metadata-keys-slice-498s3a9.test.js` | **没动**（N2） |
| `invalidArguments` | 引数修复流水线与解析器判词文本 | `src/messages/tool-arguments.js`、`src/text/repair-json.js` | **没动**——读侧（R1） |
| `maxTokenContinuations` | **不是**已退役的 `maxTokens`（`tuning` 组的键，A5 退役）；两个不同的东西——而且 #229 之后 `maxTokenContinuations` 是引擎内部默认值，不再是旋钮 | `CONFIG_NAMESPACE_SCHEMA.run` 与 `.tuning` | **没动**（N4） |

**`run` 组 A12 段的扁平拼写版本口径**（issue #498 S3，第十二片——那把间隔节流的持久化旋钮，该组
四件里的第一件；**issue #1250 把这片叶子整条删了**，所以下面这张表描述的是一个已经没有任何家的拼写）：

| 版本 | 顶层写 A12 那个键 |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层接受——那些版本只认这个拼写 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装过「这件事有影响」的树 |
| 0.28.0 – 0.40.x（issue #498 S3，第十二片） | **当场拒**，文案点名规位新家：`unknown runToolLoop option: "<key>" (its canonical home is config.run.<key>; the flat spelling is rejected)` |
| 0.41.0 及以后（issue #1250） | **当场拒**，文案退回最短那句 `unknown runToolLoop option: "<key>"`——闸口答不出新家，因为叶子没了；规位拼写改撞「未知叶子」那道闸口 |

**这一次含义也跟着走了。** A12 只是搬地址；#1250 删的是那件东西本身：它原本是持久性而非重试（提交
一个将死尝试的半截正文，让续跑复用它而不是重新生成），而那条通道——选项、恢复事件、侧车文件、
「必须有 `stream`」的前置校验——整条不在了。那片切片仍然钉着**闸口行为**，只是重新瞄准：P 格逐字
断言拒绝文案，R 格断言展开相不再产出这个键（`test/loop-run-slice-498s3a12.test.js`）。

**这一片当初为什么需要翻译点。** 只把那一个键从白名单里拿掉就会红 **16 格**——高于「必须让共享夹具
诚实而不是逐处改调用点」的阈值，于是 `withRunFamily`（每个续跑形状的用例都经过的夹具）长出了
**唯一一个**翻译点，在调用前把扁平拼写重写成 `config.run.*`。这个点是**承重的**，也被当成承重钉住——
改坏它，整片红，不是一格红。A12 那个键本身现在已经从这张翻译表里移出（没有叶子的键不是「可翻译的
拼写」——与 #229 对 `maxTokenContinuations` 用的是同一条规矩）。

**`run` 组 A13 段的扁平写法版本口径**（issue #498 S3，第十三片——A12 刻意压住的那三件：
`stallDetection` / `outputHygiene` / `persistence`）：

| 版本 | 顶层写 `stallDetection` / `outputHygiene` / `persistence` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层接受——那些版本只认这个拼写 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3，第十三片） | **当场拒**——改写 `config.run.stallDetection` / `config.run.outputHygiene` / `config.run.persistence`。名称闸口抛 `unknown runToolLoop option: "<key>" (its canonical home is config.run.<key>; the flat spelling is rejected)` |

**为什么一起走、为什么现在才走。** A12 量到 `run` 组四件数据壳**同删**牵动 **176 格**——远高于「必须停止
逐处改调用点」的阈值。所以 A12 先落了**唯一一个**翻译点（`test/helpers/run-direct.js` 的 `withRunFamily`，
与 #521 的种子夹具同一条纪律），把同一次删除压到 **31 格**，然后只交了 A12 那把间隔节流旋钮。夹具已在
`main` 上，本片吃这个红利，而不是再付一遍：

| 键 | 无夹具红格 | 有夹具红格 | 迁完手写点后 |
| --- | --- | --- | --- |
| `stallDetection` | 120 | 32 | 0 |
| `outputHygiene` | 29 | 4 | 0 |
| `persistence` | 38 | 10 | 0 |
| 三件同删 | — | **38** | 0 |

夹具之后剩下的 38 格是**手写点**，也就是本片的全部工作量：直连 `runToolLoop` 的调用方、
`test/loop-option-normalization.test.js` 里的内联白名单镜像、`test/loop-config-namespace-497.test.js`
里的两形态等价样本、契约载荷演示、`examples/provenance-repro.test.mjs`、两个观察脚本
（`scripts/soak.mjs` / `scripts/message-journal-golden.mjs`——只改拼写，观察逻辑一字未改），以及本文档里
那个**可执行**围栏。其中三个测试文件把直连调用改走夹具（`runDirect`）而不是逐处手译：扩展夹具的覆盖
范围在每个调用点只花一个词，下一片不必再付一遍。

**闸口二（可达性检查）逐键跑过，每键两个合法形状，扁平 vs 规位，走真 `runToolLoop` 入口**——正是拦下过
`tools`（#527）与 `session`（#531）的那一步：

| 键 | 合法形状 | 扁平侧 | 规位侧 |
| --- | --- | --- | --- |
| `stallDetection` | `false` / `{ window: 4 }` | exit 0 / 0 | exit 0 / 0 |
| `outputHygiene` | `false` / `{ limit: 4096 }` | exit 0 / 0 | exit 0 / 0 |
| `persistence` | `"none"` / `"required"` | exit 0 / 0 | exit 0 / 0 |

非法形状两侧同样同拒（`persistence: true` 两侧都是 `persistence must be "none" or "required"`），所以这是
**名字**搬家，不是形状收窄。三件都是纯数据壳：没有回调，没有东西要提升到 `capabilities.hooks`。

**没有搬走的是含义，读侧一行未改。** 展开相仍把每个值逐字写回 `effectiveOptions.stallDetection` /
`.outputHygiene` / `.persistence`；读它的是 `src/loop/orchestrator.js` 顶部的停顿解析分支
（`false` 优先于 `ERIX_STALL_MODE`）、`outputHygieneEnabled` / `outputHygieneLimit` 的派生与
`src/loop/run-snapshot-executor.js` 的截断分支、以及 `persistenceMode` 的派生与
`validateTranscriptStore` 的 `required` 分支。叶子仍然留在 `CONFIG_NAMESPACE_SCHEMA.run` 里，虽然顶层键
已经离开 `RUN_TOOL_LOOP_OPTION_NAMES`：删扁平键**不是**删叶子。

**本片刻意不动的三个邻接面：**

| 名字 | 另一条面 | 证据 | 动了吗 |
| --- | --- | --- | --- |
| `store` | 第三站的**端口**（一个 `TranscriptStore` 实现），不是模式 | `src/assembly-validators.js`（`TRANSCRIPT_STORE_METHODS`）、`test/loop-run-slice-498s3a13.test.js`（N2） | **没有** |
| A12 那把持久化旋钮 | 间隔节流的半截正文通道：A12 退役它的扁平拼写，issue #1250 **删掉**叶子、恢复事件与侧车 | `test/loop-run-slice-498s3a12.test.js` | **没有**——已经没有可改回的东西 |
| `writeToolNames` / `writeToolPathKeys` | judge 的写工具集与路径键优先级，由 A11 退役——同样以 `write` 开头的**另一族**（#229 之后是引擎内部默认值） | `src/reflection/judge.js` | **没有** |
| `maxRounds` / `deadlineMs` | 轮数预算（A21 之前是扁平选项，现在只剩 `config.run.maxRounds`）与已退役的 run 死线（`config.timing.deadlineMs`）——都不是停顿检测 | `CONFIG_NAMESPACE_SCHEMA.run` vs `.timing` | **没有** |

钉子文件是 `test/loop-run-slice-498s3a13.test.js`。P 格逐字断言每个键的拒绝**文案**（一个站，且只有一个），
G 格就是上面那张闸口二矩阵（`outputHygiene` 与 `persistence` 两行两侧给**同一个** store——没有 store 时
两侧会因为另一条理由被拒），R 格断言写在规位里的值逐字到达 `effectiveOptions.<key>`，N 格钉住上面四个邻接面。

**`run` 组 A14 段的扁平写法版本口径**（issue #498 S3，第十四片——`maxTokenContinuations`，本组至今
唯一离开白名单的**标量**成员）：

| 版本 | 顶层写 `maxTokenContinuations` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层接受——那些版本只认这个拼写 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3，第十四片） | **当场拒**——当时改写 `config.run.maxTokenContinuations`；**issue #229 退役了这条叶子**，所以这个名字现在任何拼法都被拒，`3` 是引擎内部默认值。名称闸口抛 `unknown runToolLoop option: "maxTokenContinuations"` |

**它是标量，不是数据壳；夹具一行新代码都没加。** 值是数字（默认 `3`），所以闸口二抽查的是两个数字形状
而不是两个对象形状，结论一样：纯数据、无回调，没有东西要提升到 `capabilities.hooks`。

| 键 | 合法形状 | 扁平侧（改前） | 规位侧（改后） |
| --- | --- | --- | --- |
| `maxTokenContinuations` | `0` / `3` | exit 0 / 0 | exit 0 / 0（扁平侧现在 exit 1 / 1） |

A12 落的翻译点（`test/helpers/run-direct.js` 的 `withRunFamily`）本来就服务整个 `run` 组，所以本片只把键
加进 `RUN_FAMILY_FIXTURE_KEYS`——**没有新增夹具代码**。实测红格：无夹具 **18**、有夹具 **8**、迁完手写点
**0**。夹具之后剩下的 8 格是内联白名单镜像、两形态等价样本、A5 的 `P5-a` 与 A11 的 `N4`（这两格从「仍在
白名单」**就地翻成**反向钉——「与 `maxTokens` 不同物」那几条断言一字未动），外加两个 `readFile` 行数容量
锚点：它们变红只因为删掉一行短白名单键推高了本文件的平均行长（见 A14 切片报告）。

**要点名两次的撞名面：** `maxTokenContinuations` **不是**已退役的 `maxTokens`（`tuning` 组的键，A5 退役）。
整词 grep `maxTokens` 会把两个都捞出来。issue #229 随后删掉了 `config.run.maxTokenContinuations` 这条
叶子，所以那对名字里今天只有 `.tuning` 那一侧还是配置叶子；`maxTokenContinuations` 剩下的只是引擎
自己的默认值。

**没有搬走的是含义，读侧一行未改。** issue #229 之后展开相不再写进这个数字：读它的是
`src/loop/orchestrator.js` 里的同轮续写预算（解构默认值 `maxTokenContinuations = 3` 与
`continuationExhausted` 分支），宿主能拿到的值只有 `3`（由 `test/loop-run-knobs-retired-261129.test.js`
钉住）。**历史上**（#229 退役这条叶子之前）`0` 会让首个 `max_tokens` 响应即终局
（`termination.reason = "continuation_exhausted"`）、`1` 会允许再请求一次；那两个值今天宿主已经拿不到，
所以没有任何现行行为测试再钉它们。叶子本身已在 #229 离开
`CONFIG_NAMESPACE_SCHEMA.run`：删扁平键**不是**删叶子，#229 才是真正删叶子那一步。

钉子文件是 `test/loop-run-slice-498s3a14.test.js`（P：拒绝文案逐字；G：上面那张闸口二矩阵；F：规位里给函数值
得到「只装数据」那两句；R：值逐字到达 `effectiveOptions` **并且**上面两个终局原因成立；N：`maxTokens` 仍是
另一个键、本组剩下的六个成员一件没动）。

**`run` 组 A15 段的扁平写法版本口径**（issue #498 S3，第十五片——`cwd` 退役；`stream` 在该片**退回**、
由 A16 退役，见下）：

| 版本 | 顶层写 `cwd` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层接受——那些版本只认这个拼写 |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有任何宿主装过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3，第十五片） | **当场拒**——改写 `config.run.cwd`。名称闸口抛 `unknown runToolLoop option: "cwd" (its canonical home is config.run.cwd; the flat spelling is rejected)` |

**`cwd` 是纯透传的字符串，类型校验跟着搬家但一句没改。** 引擎从不解释它（不 `chdir`、不校验存在性、
不拼路径）：它只被转发到 `finalGuard` 载荷的 `cwd` 键，宿主没给时那个键根本不在。issue #386 的校验器跑在
**展开之后**（`typeof cwd !== "string"` → `cwd must be a string`），所以任何非法形状在规位侧仍被同一句话拒
——退役**没有**放宽接受面。闸口二：

| 键 | 合法形状 | 扁平侧（改前） | 规位侧（改后） |
| --- | --- | --- | --- |
| `cwd` | 绝对路径 / `""` | exit 0 / 0 | exit 0 / 0（扁平侧现在 exit 1 / 1） |

`""` 是**提供了**的值，不是「没提供」：载荷里带着 `cwd: ""`。夹具（`test/helpers/run-direct.js` 的
`withRunFamily`）同样一行新代码都没加——键加进 `RUN_FAMILY_FIXTURE_KEYS` 即可。实测红格：无夹具 **29**、
有夹具 **5**、迁完五个手写点 **0**（内联白名单镜像、两形态等价样本、A14 的 `N3` 邻接清单、pi 扩展的迁移
golden）。

**本片真正的风险是撞名。** 整词 grep `cwd` 在 `src`/`bin`/`test` 里有 1,200+ 处命中，而其中**只有一类**
是 `runToolLoop` 的顶层选项。归属表（逐类命中数 + 是不是同一个东西）在切片报告里，并由
`test/loop-run-slice-498s3a15.test.js` 的 `N1` 钉住：`process.cwd()` / CLI 的 `--cwd` / `options.cwd` /
`createCliTools({ cwd })` / `assemblyPort.cwd` / `params.cwd`（pi 扩展的工具入参）全是**同词不同物**，一个
字节都没动。退役一个入口不是「迁一个词」。

**`stream`：A15 退回，A16 退役。** 闸口二量了四种取值，量出一只混装壳；A15 把那个形状交给裁决、
没有自裁。下面这张表就是那次测量，它仍然是「裁决为什么这么选」的依据：

| `stream` 取值 | 扁平侧（A16 之前） | 规位侧（`config.run.stream`） |
| --- | --- | --- |
| `true` / `false` / 对象 / `1` | exit 0 | exit 0（PARITY） |
| **函数** | **exit 0** | **被拒**——`config.run.stream is not accepted … holds data only` |

裁决（issue #495）退役了扁平拼写，并**接受由此产生的收窄**：函数取值现在**两个拼写都被拒**。依据是上面
那张表的第二行配上引擎的读侧——`stream` 只被**测**、**从不被调用**（如今唯一的读法是
`src/loop/provider-runner.js` 里的 `streamsThisRun`，一次严格的 `ctx.stream === true`），所以函数在这个位置从来不是行为；
`config` 只装数据，函数在那里本来就已被拒。本片**刻意没做**的两件事：没有先加布尔校验器（那是 issue #538
的活，裁决明确否掉了「先加校验器再退役」这个顺序），也没有动 `src/loop/provider-runner.js` 的两处读法——
issue #538（这里按真值判断、那里按严格比较）是**已知缺陷，本片不修**。

`stream` 的版本口径（issue #498 S3，第十六片）：

| 版本 | 顶层写 `stream` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层接受 |
| 0.27.0 | **从未发布**，所以没有任何宿主装过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3，第十六片） | **当场拒**——改写 `config.run.stream`。名称闸口抛 `unknown runToolLoop option: "stream" (its canonical home is config.run.stream; the flat spelling is rejected)` |

**当时取值面没动，动的只有拼写。** 那一片落下时 `stream` 还没有值校验器，而唯一要紧的那处读法是
间隔节流旋钮的前置校验。**这两件事后来都变了**：issue #538 装上布尔值规则并把两处流式判断合成
`streamsThisRun`，issue #1250 又连着通道删掉了那把旋钮与它的 `requires stream: true` 判词。今天
`stream` 只认 `true` / `false`，也不再有任何东西「要求流式」。夹具
（`test/helpers/run-direct.js` 的 `withRunFamily`）同样一行新代码都没加——键加进 `RUN_FAMILY_FIXTURE_KEYS`
即可。实测红格：单删 **49**、夹具翻译拼写之后 **15**、迁完十个手写点 **0**（内联白名单镜像、两形态等价
样本、`C1` 的冲突通道、pi 扩展的迁移 golden、契约套件的流式那一格、resume 夹具，以及 A11 / A14 / A15 的
邻接清单）。钉子文件是 `test/loop-run-slice-498s3a16.test.js`（`P` 拒绝文案逐字且早于任何宿主端口被调用；
`G` 上面那张数据取值矩阵；`F` 函数值两个拼写都被拒；`R` 真 run 仍分别走 `chatStream` / `chat`，外加一条
反向钉：已没有任何判词要求流式；`N` 四向账目与撞名归属表；`S` 夹具翻译点）。

**`resume`：同一条先例，同一种量法（issue #498 S3，第十九片）。** 闸口二把五种取值形态跑过真入口——
布尔 `true` / `false`、字符串、run 快照对象、数字 `1`——**规位侧全 ACCEPT**（`exit 0`，且账本先铺好
一条记录，免得把「形状被接受」和「resume 没东西可恢复」混成一件事）、**扁平侧全在名称闸口被拒**。
唯一的差异格是函数，与 `stream` 当初那一格同形：

| `resume` 取值 | 扁平侧（A19 之前） | 规位侧（`config.run.resume`） |
| --- | --- | --- |
| `true` / `false` / 字符串 / 快照对象 / `1` | exit 0 | exit 0（对等） |
| **函数** | **exit 0** | **被拒**——`config.run.resume is not accepted … holds data only` |

引擎对 `resume` **只做真值判断**——`src/loop/resume-manager.js` 里 `if (!ctx.resume || ctx.runId ===
undefined) return "absent";` 与 `if (ctx.resume && ctx.store && ctx.runId !== undefined) { … }`，
没有 `typeof` 判定、也没有任何调用点（`resume(` / `resume.call` / `resume.apply` 的 `grep` 是空的）——
所以函数在那个位置从来不是行为。于是本片退役扁平拼写并**接受这条收窄**（函数现在两个拼写都被拒），
既没加布尔校验器，也没把 `resume` 搬去能力面（那是 `reflection` 的处置，只给引擎**真的会调用**的成员）。
读侧一行未改。

`resume` 的版本口径（issue #498 S3，第十九片）：

| 版本 | 顶层写 `resume` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层接受 |
| 0.27.0 | **从未发布**，所以没有任何宿主装过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3，第十九片） | **当场拒**——改写 `config.run.resume`。名称闸口抛 `unknown runToolLoop option: "resume" (its canonical home is config.run.resume; the flat spelling is rejected)` |

**取值面没动，动的只有拼写。** `resume` 仍然没有值校验器：`true` / `false` / 字符串 / 快照对象都逐字到达
`effectiveOptions.resume`，照旧只参与 `resume-manager.js` 里那一条真值判断（读侧要不要去账本重建现场）。
**⚠ issue #1263（P1(b)）之后要分开读**：「这次算不算续跑」由严格拼写 `resume !== true` 判定 ⇒ 非布尔真值
**不再等于**「这次是续跑」，它按新起处理（`R2` 已改钉这个新现场）。
夹具（`test/helpers/run-direct.js` 的 `withRunFamily`）同样一行新代码都没加——键加进
`RUN_FAMILY_FIXTURE_KEYS` 即可，这正是本片没有变成 51 个文件改写的全部原因。实测红格：单删 **98**、
夹具翻译拼写之后 **60**、迁完手写点 **0**（`test/loop-resume.test.js` 18 处、`test/loop-resume-notice.test.js`
7 处，`run-state` / `loop-run-state-cells` / `loop-resume-fold-immunity` / `loop-resume-prior-seed-469` /
`judge` / `tool-fact-success-parity` / `loop-v020-rc` / `loop-invalid-arguments` / 三个 cell 测试的 resume 现场，
内联白名单镜像、两形态等价样本、`C1` 的冲突通道、`I4` 的别名钉、A11 / A14 / A15 的邻接清单、随包发布的
契约套件那一格，以及两个观察脚本 `scripts/soak.mjs` / `scripts/message-journal-golden.mjs`）。
钉子文件是 `test/loop-run-slice-498s3a19.test.js`（`P` 拒绝文案逐字且早于任何宿主端口被调用；
`G` 上面那张数据取值矩阵；`F` 函数值两个拼写都被拒、两条理由分开钉；`R` 真 resume 仍真的续跑、真值读法未改；
`N` 四向账目、原样保留的 `session.resume` 裁决与未动的 `journalResumeUnpersistedToolResults` /
`resumeRunSnapshot` 注解；`S` 夹具翻译点）。

**`runId`：同一条先例，同一种量法（issue #498 S3，第二十片）。** 闸口二把五种取值形态跑过真入口——
普通 id 字符串、空串、数字 `1`、布尔 `false`、一个对象——全部**规位侧 ACCEPT**（`exit 0`）、
**扁平侧被名称闸口拒**。唯一的差异格仍是函数形状，与 `stream` / `resume` 那两片同形：

| `runId` 取值 | 扁平（A20 之前） | 规位（`config.run.runId`） |
| --- | --- | --- |
| id 字符串 / `""` / `1` / `false` / 对象 | exit 0 | exit 0（对齐） |
| **函数** | **exit 0** | **拒** —— `config.run.runId is not accepted … holds data only` |

`runId` 是**字符串标量**：引擎在 `runToolLoop` 开头解构一次，此后只把值往下传（`appendRound(runId, …)`
的键、#165 的 judge 记录相关字段、观察者错误归因）。全仓没有 `typeof` 判定、没有调用点、也没有任何
再赋值（`src/loop/orchestrator.js` 上 `grep -nE "runId *=[^=]"` 为空）——所以函数值在那个位置**从来不是
行为**。于是本片退役扁平拼写、**接受那条收窄**，不加校验器、也不把 `runId` 搬去能力面。读侧一行未改。

`runId` 的版本口径（issue #498 S3，第二十片）：

| 发布 | 在顶层写 `runId` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层可写 |
| 0.27.0 | **从未发布**，没有宿主装过「这件事会咬人」的树 |
| 0.28.0 及以后（issue #498 S3 第二十片） | **当场拒**——改写 `config.run.runId`。名称闸口抛 `unknown runToolLoop option: "runId" (its canonical home is config.run.runId; the flat spelling is rejected)` |

**退役的只是「入口选项」。** `runId` 这个词还（仍然）指另外四样东西，本片一个都没碰：transcript /
round 行上的 `runId` **字段**（`src/store/*.js` 的 `appendRound(runId, …)`）、`judge.log` 每条决策记录
上的 `runId` + `model`（#165）、CLI 显示与 `examples/pi-extension` 的 run 句柄、以及
`~/.erix/transcripts/outputs/<runId>/` 目录名。判据只有一个问题：*这是不是「作为 `runToolLoop` 顶层
参数被读」的那个值？* 搬的只有那一处写侧。

**装配口仍然产出这个键。** `assemblyPortOptions(port)` 照旧发出 `runId`（`port.session.id`）——那是
构造期的事实，一字未改——但它的顶层拼写已退役，所以把端口产物直接铺进 `runToolLoop` 的宿主现在必须
并进 `config.run`（`test/contract/assembly-port.test.js` 钉住）。引擎内部那次 `assemblyPortOptions`
调用不受影响：它跑在名称闸口**之后**，`effectiveOptions.runId` 照旧拿到 session id。

实测红格：单删 **307**、夹具翻译拼写之后 **88**、迁完手写点 **0**（14 个测试文件里的 47 个
`runToolLoop` 直连写点、内联白名单镜像、两形态等价样本、`C1` 的冲突通道、A12 / A14 / A15 / A19 的
邻接清单、随包发布契约套件的信封格、装配口套件，以及两个观察脚本 `scripts/soak.mjs` /
`scripts/message-journal-golden.mjs`）。钉子文件是
`test/loop-run-slice-498s3a20.test.js`（`P` 拒绝文案逐字且早于任何宿主端口被调用；`G` 上面那张取值
矩阵；`F` 函数值两个拼写都被拒；`R` 真 run 的账本仍按规位值取回；`N` 四向账目与「`run` 组还剩三个
配置家键」的派生计数；`S` 夹具翻译点；`T` 反向钉——任何拒绝文案都不许把已退役的顶层名当建议，
本片顺手在 `src/assembly.js` / `src/assembly-validators.js` 修掉的正是这句假话）。

**`maxRounds`：同一条先例，同一种量法（issue #498 S3，第二十一片）。** 闸口二把六种取值形态跑过真入口——
整数 `8`、布尔 `true`、字符串 `"8"`、`0`、负数 `-1`、超大 `1e300`：

| `maxRounds` 取值 | 扁平（A21 之前） | 规位（`config.run.maxRounds`） |
| --- | --- | --- |
| 整数 `8` | exit 0 | exit 0（等价） |
| 布尔 / 字符串 / `0` / 负数 / 超大 | exit 1 —— `maxRounds must be a finite positive integer` | exit 1 —— **同一句**（取值校验没搬家） |
| **函数** | **exit 1** —— 同一句取值校验 | **被拒** —— `config.run.maxRounds is not accepted … holds data only` |

`maxRounds` 是**正整数标量**：引擎按默认值 `8` 解构它，然后只做三件事——
`Number.isSafeInteger(maxRounds) && maxRounds > 0` 的取值校验、`maxRounds >=
DEFAULT_REFLECTION_MIN_ROUNDS` 的 judge 闸门、以及 `Math.max(8, Math.floor(maxRounds * 0.5))` 的
扩轮默认步长。**没有调用点**（`src/loop/orchestrator.js` 上 `grep -nE "maxRounds *\("` 为空）——
所以函数值在那个位置从来不是行为；扁平侧本来就靠取值校验把它拒了。因此本片退役扁平拼写、
**接受这条收窄**（函数值现在两个拼写都被拒，理由分开），不加校验器。**读侧一行未改**：扩轮判定
（`src/reflection/governor.js` 的 `extensionAllowed`）、`applyGovernorExtension`
（`src/loop/orchestrator.js`）、`max_rounds_cap` 停机与 `forceFinalIfNeeded` 读的都还是
`effectiveOptions.maxRounds`——展开相逐字写回的那个值。

`maxRounds` 的版本口径（issue #498 S3，第二十一片）：

| 版本 | 在顶层写 `maxRounds` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层可写 |
| 0.27.0 | **从未发布**，所以没有任何宿主装过「这件事有影响」的树 |
| 0.28.0 及以后（issue #498 S3 第二十一片） | **当场拒**——改写 `config.run.maxRounds`。名称闸口抛 `unknown runToolLoop option: "maxRounds" (its canonical home is config.run.maxRounds; the flat spelling is rejected)` |

**只有「入口选项」那一处退役了。** `maxRounds` 这个词还命名、且仍然命名另外四件本片没碰的东西：
`reflection.maxRoundsCap`（扩轮后的总上限）、`~/.erix` run-state 预算块里的 `maxRounds` **字段**
（`src/run-state.js`）、治理层的 `effectiveMaxRounds` 信号、以及 CLI / `examples/pi-extension` 的
显示文案。判据只有一个问题：*这是「作为 `runToolLoop` 顶层参数被读」的那个值吗？* 只有那一处写侧动了。

实测红格：单删 **438**、夹具翻译拼写之后 **64**、迁完手写点 **0**（24 个测试文件里的 46 个
`runToolLoop` / `normalizeRunToolLoopOptions` 直连写点、内联白名单镜像、把 `maxRounds` 当活样本的
建议矩阵行、两形态等价样本、`C1` / `C2` / `C3` / `C4` / `C5` 的优先级与冲突通道、A11 / A13 / A14 /
A15 / A20 的邻接清单、随包发布契约套件（`assembly-port` / `boundary-parity` / `termination-payload` /
`tool-result-envelope`；`doc-examples` 当时也在其中，现已搬到 `test/doc-examples.js`（发布面之外，
#549 S8）），以及两个观察脚本 `scripts/soak.mjs` /
`scripts/message-journal-golden.mjs`）。钉子文件是
`test/loop-run-slice-498s3a21.test.js`（`P` 拒绝文案逐字且早于任何宿主端口被调用；`G` 上面那张取值
矩阵；`F` 函数值两个拼写都被拒、两条理由分开；`R` 真 run 里轮预算仍然咬合、解构默认值未动，以及
扩轮闸门 / `max_rounds_cap` / `maxRounds >= 16` 自动开 judge 的 as-is 钉子；`N` 四向账目与「`run`
组还剩两个配置家键」的派生计数；`S` 夹具翻译点；`T` 反向钉——任何拒绝文案都不许把已退役的顶层名
当建议）。

**`completion`：同一条先例，同一种量法（issue #498 S3，第二十三片）。** 闸口二把合法取值形态跑过真入口——
`false`（把整条 no-tool 收尾关掉的开关）、`true`、完整壳 `{ signals, maxNoToolRounds }`、部分壳、`{}`、
`null`，以及非法成员 `{ bogus: 1 }`：

| `completion` 取值 | 扁平（A23b 之前） | 规位（`config.run.completion`） |
| --- | --- | --- |
| `false` / `true` / 完整壳 / 部分壳 / `{}` / `null` / `{ bogus: 1 }` | exit 0 | exit 0（两侧一致——引擎从不解释壳的内部） |
| **函数** | **exit 1** —— 名称闸口 | **被拒** —— `config.run.completion is not accepted … holds data only … the engine never calls it` |

也就是说**取值规则两侧完全一致**——这次退役收窄的是**写侧拼写**，不是可接受的取值。`completion` 是
**数据壳或字面量 `false`**：引擎只**测**它（`completion !== false`）、从它上面读两个字段
（`completion?.signals`、`completion?.maxNoToolRounds`），governor 再拿连续无工具轮数与
`maxNoToolRounds` 比（该值的家是 `src/loop/orchestrator.js`，governor 从 `signals.maxNoToolRounds` 读回）。
**没有调用点**（`src/` 与 `bin/` 上
`grep -nE "completion *\("` 为空），所以函数值在那个位置**从来不是行为**。于是本片退役扁平拼写、
**接受这条收窄**（函数值现在两个拼写都被拒，理由分开两条），而不是先加一个校验器。**读侧一行未改**：
展开相把值逐字写回 `effectiveOptions.completion`，所以 `completion: false` 仍然让 `no_tool` 那条理由
**不可达**（run 以 `end_turn` 收尾），`maxNoToolRounds` 仍然决定「连续几轮无工具调用算完成」。

`completion` 的版本口径（issue #498 S3，第二十三片）：

| 版本 | 在顶层写 `completion` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 顶层接受 |
| 0.27.0 | **从未发布**，所以没有任何宿主装到过「这件事有意义」的那棵树 |
| 0.28.0 及以后（issue #498 S3 第二十三片） | **当场拒**——改写 `config.run.completion`。名称闸口抛 `unknown runToolLoop option: "completion" (its canonical home is config.run.completion; the flat spelling is rejected)` |

**退役的只是那个*入口选项*。** `completion` 这个词还命名、并且仍然命名本片没碰的几样东西：
governor 自己的停机动作 `completion`（`src/reflection/governor.js`，`end_turn` 就是从它映射来的）、
`result.completionErrors` / `error.completionErrors`、provider 线上的字段（`chat.completion`、
`completion_tokens`），以及本文档里各处「完成」的叙述。判别式只有一个问题：*这个值是不是被当作
`runToolLoop` 的顶层参数读的那一个？* 只有那一个写侧搬了家。

实测红格：单删 **117**——随包契约套件（`test/contract/**`）50、前序切片的反向钉 57、以及 10 格
**故意保留扁平拼写**的钉子（`497` 的两形态样本、A22 闸口二的扁平侧、内联白名单镜像、金样观察脚本、
`pi-extension` 的冲突样本）；把每一格要么迁进同一棵 `config.run` 树、要么翻成「扁平拼写当场被拒」的
反向钉之后 **0**。钉子文件是 `test/loop-run-slice-498s3a23b.test.js`（`P` 拒绝文案逐字且早于任何宿主
端口被调用；`F` 函数值两个拼写都被拒、两条理由分开；`R` 展开相逐字写回，以及真 run 里
`maxNoToolRounds` 仍然咬合、`false` 仍然关掉判定；`N` 四向账目与「`run` 组现在只剩一个配置家键」的
派生计数；`S` 夹具翻译点）。

**`reflection` 是分家，不是删除（issue #530）——它也是扁平配置键的终点。**
`reflection` 是白名单里**最后一个**有配置家的名字（`config.run.reflection`），也是 `run` 组里唯一
一个**混装壳**：它的一部分成员是引擎按已知字段校值并读取的**数据**，另一部分是被引擎**真的调用**的
**行为**。这正是它与 `metadata` / `stream` / `wrapup` / `resume` / `maxRounds` / `completion` 那一族
的分界线——那一族被一刀切退役，是因为引擎只**测**它、只**读**它。所以 `reflection` **分成两站**，
每个成员按判据归位：

| 成员 | 引擎会调用它吗 | 目的地 |
| --- | --- | --- |
| `enabled` / `roundJudge` / `judgeFailureLimit` / `judgeIntercept` / `judgeIntervalRound` / `judgeInterceptTimeoutMs` / `judgeDoneAdvisory` / `judgeOutputLanguage` / `judgePrompt` / `wrapupNormalize` / `extensionStep` / `maxExtensions` / `maxRoundsCap` | **不会**——按布尔 / 数字 / 枚举 / 字符串**校值并读取** | `config.run.reflection.<member>`（数据半边；展开相把整个对象写回 `effectiveOptions.reflection`，引擎读侧一行未动） |
| `onReflection` | **会**——每次扩轮决策都投递（`effectiveReflection.onReflection`，解析为 `capabilityHooks.onReflection ?? effectiveReflection.onReflection`） | `capabilities.hooks.onReflection`（已登记的嵌套槽位 `["reflection", "onReflection"]`） |
| `judge.provider` | **会**——judge-only 评估器被调用；它还喂 wrapup 的 LLM 归一化与上报的 `judgeModel` | `capabilities.ports.judgeProvider`（已登记的嵌套槽位 `["reflection", "judge", "provider"]`） |

`wrapupNormalize` 值得单独一句，因为它的名字会误导：它是一个**布尔开关**，引擎读它
（`effectiveReflection?.wrapupNormalize === true`，与 `ERIX_WRAPUP_NORMALIZE` 环境变量取或）来决定
收尾文本要不要过 LLM 归一化。引擎从不调用它，而**归一化器本身**是 `normalizeWrapupText`
（`src/reflection/wrapup.js`）——一个模块导入，不是宿主提供的值。所以它是数据，家是
`config.run.reflection.wrapupNormalize`；它**不是**顶层 `wrapup` 开关（那是另一个旋钮，
`config.input.wrapup`），也不是能力。

`judgePrompt`（issue #1124）是一个被 judge **读取**、不被调用的对象成员：它带 5 个可选字符串键——
`system`、`intro`、`instruction`、`direction`、`appendix`——每个都逐字用作 judge 提示词的一句语义提示词（`appendix` 之后引擎固定补一个换行作段分隔），缺省时
提示词与默认**逐字相同**。引擎自己拥有的段落（任务目标、轮数、预算、交付物机器事实与硬规则、语言规则、
`nearLimit` 扩轮段、JSON schema）不可覆盖。校验在启动期 fail-loud：非普通对象抛
`TypeError: reflection.judgePrompt must be a plain object`，未知键抛
`TypeError: reflection.judgePrompt.<key> is not accepted (accepted: system, intro, instruction, direction, appendix)`，
非字符串或空白键抛 `TypeError: reflection.judgePrompt.<key> must be a non-empty string`。

`reflection` 的版本口径（issue #530）：

| 版本 | 写扁平 `reflection` |
| --- | --- |
| 0.26.0 及更早（最后一个**已发布**版本） | 合法——而且它是唯一拼写（当时还没有 `config` 命名空间） |
| 0.27.0 | **从未发布**（`versions` 里没有 `0.27.0`——发布行跳过了它，而这份名单由门禁当场对账），所以没有宿主装到过受这件事影响的树 |
| 0.28.0 及以后（issue #530） | **当场拒**，且因为它是**混装壳**，文案一句话点名**两站**：`unknown runToolLoop option: "reflection" (its canonical home is config.run.reflection; the flat spelling is rejected) — this shell holds both data and functions: write data as config.run.reflection.<leaf>, and behaviour members as capabilities.hooks.onReflection or capabilities.ports.judgeProvider` |

**两侧拒绝、两条理由分开**（A18 / A23b 的写法）。**扁平**那一侧由**名称**闸口拒（上面那句）。
**规位**那一侧按**形状**拒，而且两站的理由不同：`config.run.reflection` 里的**函数**由配置面
intake 拒（`… is not accepted: "onReflection" is a function, and the config namespace holds data only
(the config subtree must survive a JSON round-trip unchanged) — its canonical home is
capabilities.hooks.onReflection`），而写在 `capabilities.hooks.onReflection` 上的**非函数**由能力面
形状校验器拒（`capabilities.hooks.onReflection must be a function (or omitted)`）。留在**数据**半边的
非函数（`config.run.reflection.onReflection: "cb"`）仍由语义相用**原封不动的**文案抓住
（`reflection.onReflection must be a function (or omitted)`）——夹具那层的分家**只搬函数值**，
所以给错型的值不会被静默丢弃。

**删键之前，冲突通道必须先换样本。** `reflection` 是最后一个扁平配置叶子，也是「构造期有值 +
调用期又给 ⇒ 启动期抛」那条规则（`assertAssemblyOverrideConflicts`）的活样本。退役之后那个样本
**测不到**了——覆盖名先撞名称闸口——所以样本换成 `todoStateProvider`（第三站的永久顶层选项，
`policy` 仍能给它），而 `reflection` 留一条**反向钉**说明这件事。同一条结论往上还有一层：既然没有
任何扁平配置孪生剩下，「扁平 vs `config`」那条冲突分支已经不可能从**调用**侧走到，而 #545
  把它从**端口**这一侧也关掉了：`policy` **只装数据**（可接受键集是**派生**的——全部 `config` schema 叶子
  加两个容器 `config` / `capabilities`），且每个被接受的叶子都**翻译**成规范路径（`policy.replayPolicy` →
  `config.run.replayPolicy`），于是**没有任何** `policy` 键还能被覆盖通道点名。`port.policy.<key>` 那个来源
  因此不可达，活样本换成端口派生键：`session`，来源 `port.session`（见 `assertAssemblyOverrideConflicts`
  （`src/assembly.js`））；`policy` 自己留一条**反向钉**，把取代那条路线的拒绝文案钉住。「扁平 vs
  `config`」那一支现在是一条**会抛的内部不变量**，代码里写明了关死它的三条来源与各自的覆盖格。

实测红格：单删 **220**；夹具翻译拼写后 **164**；夹具加上分家规则（只搬函数值）后 **40**；手写点
迁移完成后 **0**（`run` 组的两条账目钉、A11 / A14 / A15 / A20 / A21 / A22 / A23b 的邻接清单、
`497` 的 `A3` / `B2` / `C1` / `C4` / `C5` 五格、`496` 闸口矩阵与 `boundary-parity` 契约套件、
`498s4c` 的 `C5` / `C7` / `C13` / `C16`、`assembly-port` 的冲突样本、`tool-result-envelope` 一格、
以及 `pi-extension` 的 `S6-A` / `S6-B` / `S6-C1`）。夹具（`test/helpers/run-direct.js`）之所以在
**一处**做分家：`test/` 里那个扁平壳写了 130 处、摊在约 40 个文件，其中 59 处带着行为成员——
与前面每一刀用的是同一条「唯一翻译点」纪律。

### capabilities 命名空间（issue #498）

行为载体不是数据，所以 0.28.0 给它们一个自己的容器。它**有三组**（issue #498 S4b 加了第二组，
为的是不让 `hooks` 变成口袋；issue #498 S4c 加了第三组，为的是让「住在壳里嵌套槽中的行为载体」
有一个**真实归宿**）：`capabilities.hooks` 装宿主回调，`capabilities.checks` 装交付物判据，
`capabilities.ports` 装引擎会解引用/调用的基础设施与策略实现。
**18 个**宿主回调——`onEvent`、`onObserverError`、`onPersistenceError`、`onRound`、`onJudge`、
`onToolResult`、`onDelta`、`onReasoningDelta`、`onToolCall`、`onUsage`、`onFoldSummary`、
`finalGuard`、`onReflection`、`onBeforeFold`、`onAfterFold`、`stubFor`、
`nextUserTurn`——逐个写在
`CAPABILITY_HOOK_NAMES`（`src/loop/capabilities-namespace.js`）里，分组表
`CAPABILITIES_NAMESPACE_SCHEMA`（`src/loop/capabilities-namespace.js`）是它唯一手写的来源：别名表
`CAPABILITIES_ALIAS_PATHS`（`src/loop/capabilities-namespace.js`）从它派生，与 `config` 的别名表
派生方式逐字相同——所以 `capabilities.hooks.onEvent` 与扁平 `onEvent` 是同一个键（别名 = schema
路径，叶子名逐字等于扁平选项名）——唯一登记的例外见下面第五条（11 个**从来不是**顶层选项的叶子）。

| 命名空间 | 成员 |
| --- | --- |
| `capabilities.hooks` | 18 个成员 —— **17 个回调**（下方逐个列出）**加一个形态多态旋钮** `recoveryHint`（函数形态在这里、数据形态留在 `config.folding.context`）；issue #898 退役了这对旋钮里的另一个 `protectedMessage`，会话续接退役（issue #568/#589/#598/#640）又去掉了 `continuityProvider`：`onEvent`、`onObserverError`、`onPersistenceError`、`onRound`、`onJudge`、`onToolResult`、`onDelta`、`onReasoningDelta`、`onToolCall`、`onUsage`、`onFoldSummary`、`finalGuard`、`onReflection`、`onBeforeFold`、`onAfterFold`、`stubFor`、`nextUserTurn`——外加这个形态多态旋钮的**函数形态**：`recoveryHint` |
| `capabilities.checks` | `deliverables`（每项 `{ name, check }`；`check` 是函数、`name` 是标签） |
| `capabilities.ports` | `sleepImpl`、`judgeProvider`、`strategy`——见下面「`capabilities.ports`」那一节 |

六条规则，刻意与 `config` **对称**（两个容器，一套规则）：

- **优先级** —— 同一个回调两种写法都给时，`capabilities.hooks.*` 赢过扁平键（有嵌套槽的叶子则赢过
  壳里那个槽）；老写法继续被接受，且只要它是唯一写法，行为与今天逐字相同。叶子设成 `undefined`
  逐字等于「没订阅」，所以它既不覆盖扁平钩子、也不算冲突。
- **冲突不静默** —— 两种写法给了**不同的值**时，引擎在第一轮之前发一条 `config_override_conflict`：
  `conflicts: [{ path, key }]`，其中 `path` 点名该叶子的**目的地**：有扁平孪生的回调是
  `hooks.<name>`（`{ path: "hooks.onEvent", key: "onEvent" }`），端口槽是 `ports.<slot>`
  （`{ path: "ports.sleepImpl", key: "sleepImpl" }`），形态多态旋钮则点名该旋钮的**配置侧**路径
  （`{ path: "folding.context.recoveryHint", key: "recoveryHint" }`；#898 退役了另一个 `protectedMessage`）——因为它们的两侧是
  「config 里的数据」对「hooks 里的函数」，宿主需要知道该改哪一边。
  同一条事件、同一套字段、不新增事件类型：载荷说的是「这个旋钮有两个真相来源」，path 说明目的地在哪。
  在这条事件上抛错的观察者与其他观察者通道同口径被隔离。
  **同一条事件也管第二对来源**：装配口的 `policy.capabilities` 与调用级 `capabilities` 是**同一个
  容器**的两个来源，调用级那份按**整棵**覆盖（与 `config` 用的是同一条「后写者胜」规则）；两个源里
  同一个叶子给了**不同的值**的，逐叶上报、按 path 去重。值相同、或只有一边给了的不算冲突。
  **「值相同」的口径逐字就是 `isDeepStrictEqual`**（`src/loop/capabilities-namespace.js`）——写出来
  是为了宿主不必猜：`hooks` 下按**同一性**比较（同一个函数对象算相同；两处各写一个箭头函数，
  哪怕函数体逐字一样也不算），`checks` 下的 `{ name, check }` 数组按**逐项**深度比较（两种写法用
  **同一个** `check` 引用不算冲突，另写一个 `check` 函数就算），端口槽按**深度**比较（同一个策略
  对象算相同，形状一样的另一个对象不算）。没有更宽松的「看起来一样」规则。
- **未知子键当场抛，并点名完整路径** —— `capabilities: { hoks: … }` 回的是
  `unknown capabilities namespace: "hoks" (accepted: hooks, checks, ports; port objects such as
  provider / store / signal stay top-level options or assembly-port members, not capabilities
  members)`；`capabilities: { check: … }`（少一个 `s`）回同一份枚举（`checks` 在可接受名单里）；
  `capabilities.hooks.onEtent` 回的是 `unknown capabilities.hooks option: "onEtent" (accepted: …)`；
  `capabilities.ports.sleeplmp` 回的是 `unknown capabilities.ports option: "sleeplmp"
  (accepted: sleepImpl, judgeProvider, strategy)`。叶子写高了一层（`capabilities.onEvent`、
  `capabilities.deliverables`、`capabilities.sleepImpl`）会被回一句
  「<组> live under capabilities.<组>」。没有一条是静默忽略——新容器绝不许把「配了等于没配」那类
  静默重新请回来。
- **值必须符合该组的形状** —— `hooks` 下 `undefined` = 未订阅，其余非函数值（`null`、字符串、
  对象）启动即抛并点名 `capabilities.hooks.<name>`；顶层扁平 `onRound: "x"` 的宽容是 0.26 已发布面，
  本版不动它。这条规则对两个形态多态旋钮**不放宽**：它们的函数形态要么是函数、要么不写。
  `checks` 下必须是 `{ name, check }[]`，而形状规则**不在这里复述**：校验器调的是
  `normalizeDeliverables`（`src/loop/deliverables.js`），与扁平选项**同一份**唯一来源，所以
  `capabilities.checks.deliverables` 与扁平 `deliverables` 不可能漂开。空数组逐字等于「未声明」。
  **空组逐字等于「什么都没配」**——`capabilities: { hooks: {} }`、`capabilities: { checks: {} }` 与
  `capabilities: { ports: {} }` 照常通过校验、展开后一个键都不产生、不发 `config_override_conflict`、
  也不遮蔽任何扁平键：三组同一条口径，因为空对象被读成「没有」，不是「有但是空」。
  （`checks: { deliverables: [] }` 是同一件事往下一层：空数组 = 未声明。）
- **9 个叶子没有扁平别名**（issue #498 S4c 登记了头八个：`ports.sleepImpl`、`ports.judgeProvider`、
  `ports.strategy`、`hooks.onReflection`、`hooks.onBeforeFold`、`hooks.onAfterFold`、`hooks.stubFor`、
  `hooks.recoveryHint`；issue #753 C1 加了 `hooks.nextUserTurn`（`hooks.continuityProvider` 只在 #568 到会话续接退役之间存在过，现在又是未知键）；
  issue #898 退役了 `hooks.protectedMessage`——它曾是这里的成员，现在又变回未知键）——它们**从来不是顶层选项**，所以 0.28.0 给它们发明的是
  **容器成员位**，不是新的扁平键。去向登记在 `CAPABILITY_SLOT_DESTINATIONS`
  （`src/loop/capabilities-namespace.js`）里，展开走侧信道而不是写新的扁平键——这就是为什么顶层
  白名单在那一刀仍是 **67** 条、恒等式当时是三向（43 配置面 + 22 能力面 + 2 容器）。issue #527
  之后多了「永久顶层面（第三站）」，所以今天是四向账目，且每个数都现场派生、不抄；这句话记录的是
  那一刀的状态，不是现状。它们的老住处是嵌套槽
  （`reflection.onReflection`、`context.onBeforeFold` …，见上表与下面 ports 那一节），那些写法照旧可用。
- **端口对象仍然没被收** —— `provider`、`store`、`signal`、`modelConfig`、`executeTool` 与两个状态源
  留在原处（顶层选项或装配口）；写 `capabilities.provider` 仍会抛并说明这一点。`capabilities.ports`
  **不是**它们的新家：它只装上面那三个槽位，那是**引擎解引用的实现**，不是适配器。
  `tools` **也不是端口**：issue #527 把它定为**永久顶层面（第三站）**，所以它只住顶层；
  `config.input.tools` 已拆掉，现在写它是未知叶子当场拒。
  **历史**：issue #498 S4c 之前这一节写的是「本版没有 `capabilities.ports`」——那在 S4a/S4b 时是真的，
  留在这里是记录裁决怎么变的，不是现状。

`capabilities` 同样从不进引擎：展开会把它删掉，所以 `effectiveOptions`——以及
`normalizeRunToolLoopOptions`（`src/loop/option-normalization.js`）返回的 `explicitOptions`——
里只剩扁平键（上面那 11 个叶子走 `capabilitySlots` 侧信道，不会变成扁平键）。装配口的 `policy`
同样接受 `capabilities`，于是两条入口路线共用这一次展开，`via` 标签负责说明是哪条路线抛的。

#### `capabilities.ports`（issue #498 S4c）

端口槽装的是**引擎会解引用或调用的实现**，不是数据、也不是宿主回调：引擎要么直接调它
（`sleepImpl`；`judgeProvider` 是函数时同理），要么解引用它的方法再调（`judgeProvider.chat`、
`strategy.compact`）。这就是它与 `hooks` 的区别，也是值形状不同的原因：**端口位可以是对象，
`hooks` 必须 callable。**

| 槽位 | 值形状 | 嵌套老住处（照旧可用） | 引擎拿它做什么 |
| --- | --- | --- | --- |
| `capabilities.ports.sleepImpl` | 函数 `(ms, signal) => Promise<void>` | `config.timing.retry.sleepImpl`（以及 issue #498 S3 之前的扁平 `retry.sleepImpl`） | 替换重试定时器：每一次退避都走它，宿主因此能不付墙钟代价记录每一个 `delay` |
| `capabilities.ports.judgeProvider` | 可调用的 `(request) => Promise<response>` **或**带 `chat(request)` 方法的对象 | `reflection.judge.provider` / `config.run.reflection.judge.provider` | judge 的评估器。它喂三处：轮次 judge、收尾 LLM 归一化、以及上报的 `judgeModel`——与嵌套老槽位喂的是同三处。不写就用 run 的主 provider |
| `capabilities.ports.strategy` | 压缩策略**对象**，带 `shouldCompact(messages, budgetTokens)` 与 `compact(messages, options)` | `context.strategy`（对象形态）/ `config.folding.context.strategy` | 原样透传（`resolveCompactionStrategy`（`src/compact/strategy-resolution.js`）对对象形态原样返回），所以被调的方法就是宿主自己的。名字形态已由 #261127-12 删除：`context.strategy` / `config.folding.context.strategy` 只接受**对象**，所以字符串——含曾经的 `"fold-llm"`——在 run 启动期抛 `TypeError`；不写策略即用引擎内置 `fold-llm` |

三条值得知道的后果：

1. **它们不是新的顶层选项。** `runToolLoop({ sleepImpl })` 仍是未知选项（白名单一字未动）；
   规范写法是 `capabilities.ports.sleepImpl`。
2. **两种写法同时在场是冲突，不是静默胜出。** `capabilities.ports.sleepImpl` 与 `retry.sleepImpl`
   给了**不同**函数 ⇒ 恰一条 `config_override_conflict`，`{ path: "ports.sleepImpl", key: "sleepImpl" }`，
   端口位赢。**issue #498 S3 起宿主已经造不出这个形状**（`retry` 搬进了 `config.timing.retry`，而函数值
   进不了 `config`），所以端口位成了唯一入口；展开层那条规则保留并仍被直接断言，因为「端口位说了算」
   正是它保证的。`judgeProvider` 对 `reflection.judge.provider`、`strategy` 对 `context.strategy` 同一条
   规则（深度相等的值不算冲突）。
3. **`reflection.judge.evaluator` 已退役**（issue #498 S4c）。它曾是 `reflection.judge.provider` 的
   纯别名——同一个 `??` 槽位写两遍。0.28.0 按「退役不是搬家」的口径处理：现在写它在**两条入口路线**
   上都抛（`reflection.judge.evaluator is not accepted: it was an alias of reflection.judge.provider
   (pass reflection.judge.provider, or the canonical capabilities.ports.judgeProvider)`）。
   `reflection.judge.provider` 照旧可用。

### `createAgent`：初始化与每次调用的分工（issue #571）

`createAgent`（`src/loop/orchestrator.js`）是 `runToolLoop`（`src/loop/orchestrator.js`）的**包装**，
不是第二套引擎：它拿住「只定一次」的那些选项，每次 `run(input)` 把它们交给**同一个**
`runToolLoop`。`runToolLoop` 一个字都没变——直连入口照旧接受同一批选项、照旧是同一套覆盖语义；
`createAgent` 只是给「初始化」一个位置。

为什么要有它：0.28 之后没有 agent 对象，于是「初始化一次的配置」与「这一次的数据」挤在同一个参数对象里。
实测代价（issue #524，已 by-design 关闭）是：`config.input.messages` —— 一条**消息** —— 会把装配口
给的整棵 `config` 树（`policy.config`）**顶掉**，折叠 TTL / 上下文预算 / 持久化开关随之一起消失；
触发它的动作只是「发一条消息」。**issue #571 片2 已经把包装路线上的这份代价消掉了**（见下面的形状）：
`runToolLoop` 的覆盖语义一字未改，所以直连路线仍旧是上面实测的那个行为，而包装过的 agent 不再付它。
修法是给初始化一个**位置**，不是新造一条合并规则：不做深合并、不加诊断字段、不搞第二套引擎。

**绑定事实是机器可读的。** 每个配置叶子都在 `CONFIG_LEAF_BINDING`（`src/loop/config-namespace.js`）
里标成 `"init"` 或 `"call"` —— 它是 `CONFIG_NAMESPACE_SCHEMA`（`src/loop/config-namespace.js`）旁边
**唯一**手写的那张表。自 #929 起它**不再从包根导出** —— 这张表留在
`src/loop/config-namespace.js` 里作为引擎自检的对账面，不再是给宿主取的值，并由 `configSchemaSelfCheck`
（`src/loop/config-namespace.js`）对着 schema 对账：加了叶子忘标绑定 ⇒ 红，绑定指向一个不存在的
叶子 ⇒ 红，而且**没有第二份手抄名单**可以跟它各改各的。两档的确切含义：

| 绑定 | 含义 | 写在哪 |
| --- | --- | --- |
| `init` | agent 一生只有一个答案的东西：循环预算、持久化模式、折叠与收尾策略、采样参数、时间预算、身份与环境 | `createAgent({ config: { <组>: { <叶>: … } } })` |
| `call` | 这一次调用的数据：这次发什么、这次的身份与上下文、这次要不要续跑 / 流式 | `agent.run({ <叶>: … })` |

`call` 叶是 `messages` 与 `initialUserMessage`（`config.input.*`）、`runId` / `resume` / `stream`
（`config.run.*`）以及 `metadata.*` 全部七个；**`input.*` 只在非续跑调用里被读**——而且「续跑」指的是**真的从账本重建了对话**（要求持久化、
且账本里找得到记录）。`resume: true` 但够不着账本时，它给的那份输入照旧生效：`persistence: "none"`
时直接照常跑，账本为空时**响亮失败**而不是静默把这一轮顶掉。真的重建了，两个字段都不看，并报一条
`resume_input_dropped` 事件点名丢掉了哪些字段（issue #261127-17）。要给已有会话加一轮，请在续跑**之前**调 `appendUserTurn`；其余每个叶子都是 `init`。机器答案在
`configLeafNamesForBinding`（`src/loop/config-namespace.js`）——请读它，而不是信这句话。其中三处是
灰色，逐个给过理由：`run.stream` 属 `call`，因为它只回答「**这一次**请求怎么走传输」（引擎不跨调用
留状态）；`run.cwd` 属 `init`，因为它是 agent 的**环境**——工具上下文与 `finalGuard` 载荷都读它，
而一个 agent 就是一个工作目录；`metadata.model` / `metadata.modelMetadata` 属 `call`，因为它们描述
的是「**这一次**请求发给哪个模型」（窗口数字直接决定这一次的压缩预算），与 `metadata.requestId`
同一个性质。

**两个方向都硬拒，都指名新家。** `call` 叶写进 `createAgent({ config })` 会在构造时抛：
`createAgent({ config: { input: { messages: … } } }): config.input.messages is per-call data — write
it in agent.run({ messages: … }) instead (issue #571: …)`。`init` 叶写进 `agent.run(…)` 会在调用时抛：
`agent.run({ maxRounds: … }): maxRounds is an initialization knob (config.run.maxRounds) — write it in
createAgent({ config: { run: { maxRounds: … } } }) instead (issue #571)`。两个方向都不许静默忽略，
也不许退化成「那就用初始化那个值吧」。

**「配置只有一个来源」在四种形状下分别怎么说（issue #574，由 issue #571 片2 更新）。**

- `runToolLoop({ config: … })`：调用级那棵树**整棵覆盖**装配口给的那棵（`policy.config`），逐叶
  差异照旧报 `config_override_conflict`。这条规则本版一字未改——也正因为如此，`config.input.messages`
  在这条路线上仍然能把树里其余的东西一起顶掉。出口是 `createAgent`，引擎这条规则不动。
- `createAgent({ config })` + `agent.run(input)`：**只有一棵树**。`run(input)` 连 `config` 这个键都
  递不进去（它被当成初始化选项拒掉），它的叶子是**逐叶**并进初始化那棵树的。**而那棵树每次调用
  都会递给 `runToolLoop`**，所以走装配路线时它**整棵覆盖**端口的 `policy.config`（整棵；两侧都给了
  不同值的叶子逐条报 `config_override_conflict`）。于是写 `config` 是对**整棵**树的声明、不是对某个
  叶子的声明：`createAgent({ config: { run: { maxRounds: 8 } } })` 在那个叶子上赢、端口的身份与 session
  派生叶照旧活着，而端口其余配置叶子退回引擎缺省值。这是**有意**的：初始化那棵树是宿主的**唯一**
  配置来源，包装层不把它与端口那棵混起来（混就是裁决明确禁止的深合并）。
- `createAgent({ assemblyPort })`，初始化**没写** `config`、本次调用也**没带**任何配置叶子：递给
  `runToolLoop` 的对象里**根本没有 `config` 这个键**，于是端口的 `policy.config` 就是唯一那棵树，
  上面的每个旋钮都照样生效——折叠 TTL、上下文预算、轮数上限、持久化开关。
- `createAgent({ assemblyPort })` + 本次调用带了一个配置叶子 —— **「发一条消息」造出来的就是这种形状，
  也是 issue #571 片2 翻面的那一种。** 包装层递出去的树以**端口 `policy.config` 的拷贝**为底，于是
  既有的「整棵覆盖」在**内容上**等于没覆盖：`agent.run({ messages })` 之后端口的每个旋钮（折叠 TTL、
  上下文预算、`run.maxRounds`、持久化开关）都还在，消息真的到达 provider，而且**一条**
  `config_override_conflict` 也不发——那条冲突规则只报**值不同**的叶子，而种子里的每个叶子带的仍是
  端口自己的值。本次调用真的改了某个叶子时照旧恰报一条：把 `input.messages` 用端口的
  `session.initialMessages` 种上、本次再发 `messages`，你会拿到一条
  `conflicts: [{path: "input.messages", key: "initialMessages"}]`（本次调用赢——一个旋钮两个来源从不静默）。
  种子是**拷贝**（组级浅拷、叶子值按引用）：包装层从不写宿主的 `policy`，所以冻结的端口对象照常可用，
  本次调用带的东西也绝不会漏回端口那棵树。种子**只取**端口的 `policy.config`——平移自扁平 `policy.<叶>`
  的那些叶与 `session` 派生叶由引擎自己在覆盖之后逐叶补回，种子重复它们只会让「谁是来源」变模糊。

**`signal` 是 agent 级的，`run({ signal })` 是每次调用的（issue #571 片2 裁定）。** 写给 `createAgent`
的 `signal` 属于 agent、不属于某一次调用：每一次 `run()` 都共用它，所以它一 abort，这个 agent 之后的
调用也一起被取消（以 `termination.reason: "aborted"` reject，一次都不碰 provider）。这是「只定一次的
那些选项」的自然读法，不是遗漏。某一次调用想用自己的取消信号，就传 `run({ signal })`：它**只覆盖那一次**
的初始化信号——下一次不传就回到 agent 那个。

**退役扁平名里的 `call` 叶只吃一次错。** `createAgent({ initialMessages })` 抛的是
`createAgent({ initialMessages: … }): initialMessages is per-call data — write it in
agent.run({ messages: … }) instead (issue #571: …)`；`initialUserMessage` / `runId` / `resume` /
`stream` 与 `metadata.*` 那七个叶子同理。issue #571 片2 之前，同一个错误要吃**两次**：名称闸口先把它
送去 `config.input.messages`，宿主照着写又被绑定闸口送去 `agent.run({ messages })`。直连路线保留它
自己那一站（`config.input.messages`）——`runToolLoop` 上没有 `agent.run` 可指。

**`run(input)` 接受什么。** `call` 叶，按**叶子名**写（`{ messages }`、`{ runId }` …），外加本次调用的
`signal`。别的键一律拒：`init` 叶会点名它的配置路径与 `createAgent`，顶层行为面（`provider` /
`onEvent` …）会说「交给 `createAgent`」，真陌生的名字则枚举从绑定表派生的接受名单。相位划分与直连
路线同口径：顶层名称闸口（`assertRunToolLoopOptionNames`（`src/loop/option-normalization.js`））、
绑定检查、`config` 名称/形状闸口都是**同步**的（坏键从 `createAgent` 或 `run` 本身抛），而逐叶值规则
（`config.run.stream` 必须是布尔 之类）仍在展开相——所以经 `run(input)` 进来时它们是一个 rejected
promise，与经 `runToolLoop` 进来时逐字相同。

### 工具引数解析不了的时候（issue #409）

每一次工具调用都带着一段模型自己写的引数。引擎分两层解析它，且**从不发明值**。L0 是对原文的
一次朴素 `JSON.parse`；失败才进 L1，跑 `REPAIR_RULES`（`src/text/repair-json.js`）那张确定性规则表：
剥代码围栏、单引号串与裸键、非法转义按**反斜杠加倍**（`\.` → `\\.`）变合法、Python 字面量
`True`/`False`/`None`、尾逗号。截断补全也在这张表里，但**默认关**：它是唯一会补出模型没写过的
结构的规则，而实测语料（110 份 transcript / 312 条真实终答）里截断类需求 = 0 条——默认关的依据是
**零需求**，不是「有风险」。

让这一层可以默认开的是那条不变量：**修复产出的每一个字符串值，必须仍是原始文本里逐字存在的一段。**
改了值字节的规则会被机器判为不合格，而不是靠品味裁量。被否掉的那种做法就是 `jsonrepair` 处理
非法转义的方式：`{"api":"http\.request"}` 会被修成值 `http.request`，而它在原文里再也找不到，
任何逐字闸门都会把它整条丢掉。加倍则让值逐字等于原文，同时让文本变得可解析。

`parseJsonWithRepair`（`src/text/repair-json.js`）是工具路径用的「先 L0 再 L1」入口，
`parseToolArguments`（`src/messages/tool-arguments.js`）是 OpenAI 非流式转换与 OpenAI 流式累加器
**两处共用**的那一份，所以两条路径在这里不可能各长一套。严格入口一字未动：
`parseModelJson` 仍然不做任何 repair（见它自己那一节）——修复只存在于工具引数这条路上。

修完仍然解析不出来时，默认行为（`invalidArguments: "reject"`，A11 片退役扁平顶层拼写后其新家为
`config.run.invalidArguments`（`src/loop/config-namespace.js`））是**根本不执行这个工具**。引擎返回一条 `is_error` 的
`tool_result`，正文由 `describeToolArgumentsParseError`（`src/messages/tool-arguments.js`）拼出来：
解析器原话、**从 1 开始数的**字符位置与它附近的一小段原文、以及按该工具自己的 `inputSchema` 渲染的
正确形状示例。后面那句指示是「只改参数写法、重发同一次调用」——不换工具，也不凭猜测补内容。这条结果带
`erix.executionStatus: "rejected"`；因为调用从未执行，它不带 `erix.round`、不带 `erix.durationMs`、
也不带 `erix.success`（与 judge 拦截同一套存在性口径）。`tool_use` 块上另带
`erix.argumentsParseError`（`{reason, message, position?, text}`，additive 可选键，永不上 wire），
于是宿主不必去解析 `content` 就能分清「模型把 JSON 写坏了」与「工具自己失败了」。这次调用不重试、
也不额外花一次模型调用：模型下一轮拿到判词，自己把参数改对。

`invalidArguments: "execute"` 逐字节恢复 #409 之前的行为：坏 payload 照旧以
`{_truncatedArguments, _raw}` 交到 `executeTool`，工具照跑，模型看到的是那个工具自己报的二次错误
（典型的是「缺必填字段」）而不是解析判词。这两半——交给执行器的假对象、以及回来的那条二次错误——
都由 `deepEqual` 用例钉住。

## 观察者回调抛错（issue #173）

宿主共有十个回调共用这条隔离路径：八个事件通道 `onEvent`、`onRound`、`onToolResult`、
`onJudge`、`onDelta`、`onReasoningDelta`、`onToolCall`、`onUsage`，加上错账户本身
（`onObserverError`），再加上宿主转向钩子 `nextUserTurn`（本规则落地之后由 issue #753 加入：
它抛错或返回非字符串会以 `channel: "nextUserTurn"` 记一笔、只跳过当轮——绝不改终局）。
**其中任何一个抛错，都是「记一笔、继续跑」**——后果只有一种。
改动之前同一类故障有三种后果：`onEvent`、`onRound`、`onToolResult` 抛错会以
`termination.reason: "failed"` 杀掉整个 run，流式通道经 `onObserverError` 上报，而
`onJudge` 消失在一个裸 `catch {}` 里。

```text
观察者同步抛错，或返回 rejected Promise（onRound / onToolResult）
  └─ reportObserverError(error, { channel, … })   src/loop/orchestrator.js
       ├─ onObserverError(error, context)         宿主错账户，同步调用
       └─ console.error("Observer callback error:", error, context)
                                                  未配置错账户、或错账户自己抛错时
```

1. **run 继续跑。** 任何观察者错误都改变不了 `termination.reason`、返回结果与已落盘的
   内容。`onRound` 抛错时该轮已经 `appendRound` 落库，后续轮照跑；`onToolResult` 抛错时
   工具结果照常送给模型；`onEvent` 抛错后引擎继续发事件（事件流不再在第一次宿主失败处
   断裂）。仍能终结 run 的只有引擎自己的路径：见「终止裁决决策表（issue #170）」。
2. **每一笔上报都报出自己的通道。** `onObserverError(error, context)` 收到的是一个普通
   对象，恒带 `channel`——通常是回调名，引擎若未给出则为 `"unknown"`；而引擎**主动**上报的
   缺陷用一个**自定的通道名**（目前只有一个：`transcript_write`，见下表）。宿主传了 `runId`
   选项时恒带 `runId`，传了 `parentRunId` 时恒带 `parentRunId`，因此并行跑多个 run 的宿主
   能把错误归因到具体 run。下表列出每个通道额外的字段全集，均为 additive 字段，宿主不得要求更多：

| `context.channel` | 额外字段 | 引擎防护点 |
|---|---|---|
| `onEvent` | `type`，事件自带 `round` 时再带 `round` | `emitEvent`（`src/loop/orchestrator.js`） |
| `onEvent`（启动期诊断） | `type: "model_metadata_missing"`，或 `type: "persistence_capability_degraded"` 加 `method` | `notifyCapabilitySkipped` / `notifyModelMetadataMissing` 里的本地防护（`src/loop/orchestrator.js`）：这两条路径在 `emitEvent` 定义之前就触发，因此直调 `onEvent` |
| `onRound` | `round` | `src/loop/orchestrator.js` |
| `onToolResult` | `toolName`、`round` | `executeToolBlock`（`src/loop/run-snapshot-executor.js`） |
| `onJudge` | `round`、`kind` | `emitJudge`（`src/loop/orchestrator.js`） |
| `onDelta`、`onReasoningDelta`、`onToolCall`、`onUsage` | `round`、`type`（流式事件类型） | `dispatchAttemptEvent`（`src/loop/provider-runner.js`） |
| `transcript_write`（引擎主动上报，不是回调名） | `reason: "message_channel_capability_lost"`、`round`——store 在循环开始时还有 `appendMessage`、跑中途丢了，于是正文被写成换道前那条轮通道 `kind: "message"` 行，而不是落到 `messages` 通道（issue #1274；run 照跑，正文一行不丢） | `appendMessageRowToTranscript`（`src/loop/orchestrator.js`） |

   启动期诊断事件即使宿主抛错也保持「每个 run 恰好一条」的去重承诺：去重标记在回调之前
   就已置位。
3. **观察者错误是 best-effort，且不在任何其他账上。** 它们永不进入
   `result.unpersisted`，不产生 `delivery_failure` 条目，也不写进 run state。要计数就
   由宿主自己在 `onObserverError` 侧累计；持久化的观察者错误计量另立课题（issue #173
   已定边界：按现状接受）。
4. **错账户自己不要抛。** `onObserverError` 抛错时引擎先打
   `Observer error reporter failed:`，随后回落到
   `console.error("Observer callback error:", error, context)`。两种情况 run 都不受影响。
   没配错账户时 console 那一行就是唯一信号，所以生产宿主必须自己配一个并计数。
5. **抛错不是宿主停机的手段。** 请用 `signal.abort()`：循环随即抛出标准的 `aborted`
   形状，并携带 issue #180 载荷（`error.usage` / `error.rounds` / `error.finalText`）。
   原先靠「sink 抛错」终止 run 的宿主必须迁移到 abort 信号——现在抛错只会上报。
6. **回调必须同步返回。** 只有 `onRound` 与 `onToolResult` 是被 await 的，因此也只有这两
   条通道同时隔离 rejected Promise 与同步 throw。`onEvent`、`onJudge` 与四条流式通道只接
   同步 throw：`async` 回调稍后 reject 的 Promise 会以 unhandled rejection 逃到宿主侧。
   请保持回调同步，或在回调内部自己把异步包起来。
7. **`onToolResult` 是数据改写钩子，不是纯观察者。** 它的返回值会**替换**工具结果（返回
   `undefined` 才保留引擎结果），所以它失败时有数据后果：异常 fallback 是
   **原样保留的引擎执行结果**——绝不是部分改写、也不是空结果——外加一条带 `toolName` 与
   `round` 的 `channel: "onToolResult"` 上报。在这个 hook 里做脱敏、裁剪、格式改写的宿主
   必须自己防住自己的逻辑：脱敏函数一抛错，送给模型的就是未脱敏的引擎原始结果。

这条通道只覆盖上述回调。`executeTool` 的错误会变成工具结果，`onPersistenceError` 与
`diagnostics.error` 走持久化账本与 `delivery_failure`（见「持久化失败上报」），
`finalGuard` 以 `verification.status: "error"` 呈现，`reflection.onReflection` 与压缩钩子
`onBeforeFold` / `onAfterFold` 的未捕获抛错仍会抵达 `fail()`，`todoStateProvider` 与
`semanticStateProvider` 则以 `status: "error"` 的 run-state 片段呈现。别把观察者隔离
外推到这些回调上。

## Provider 请求注入口（issue #181）

`createOpenAIProvider`——本包唯一发布的 provider 工厂——新增两个完全可选的选项，让宿主无需
包装 `fetchImpl` 就能给自己的请求打上归因标识（会话级 / run 级）：

```js
const provider = createOpenAIProvider({
  endpoint, apiKey, model,
  defaultHeaders: { "X-Station-Run-Id": runId, "X-Station-Session-Id": sessionId },
  extraBody: { user: `${fde}:${sessionId}` },
});
await provider.chat({ messages });
```

- `defaultHeaders` 是**追加**到引擎自有请求头之后，引擎头的值与顺序保持不变。引擎头
  不可被覆盖：宿主传入与引擎自有的 `Authorization` / `Content-Type` 同名（大小写不敏感）的键时，在
  **构造时**抛 `TypeError`，而不是静默忽略。值为 `undefined` / `null` 的键跳过（供宿主
  条件注入）；其余值必须是字符串、数字或布尔，且不得包含 CR、LF、NUL。
- **header 值不得进入错误文案与日志。** 该注入口新增的每一条文案只写 header 名字，不写
  值 —— 与 `apiKey` 脱敏同口径，因为宿主会把网关 key 放进 header。
- `extraBody` 在引擎组装**之后**合并进 JSON 请求体，因此引擎自有字段永远优先，宿主无法
  悄悄改掉 `stream` 或 `model`。保留字段为 `model`、`messages`、`system`、`tools`、
  `max_tokens`、`temperature`、`top_p`、`stream`、`stream_options`、`frequency_penalty`、
  `presence_penalty`、`response_format`；宿主传保留字段一律丢弃，与引擎当次请求已写入的
  字段同名（例如经 `providerOptions` 带进来的）同样丢弃。
- 每一个被丢弃的字段都会通过 `console.warn` 向 stderr 告警，只带字段名（不带值），且每个
  provider 实例每个字段只说一次：保留字段在构造时告警，逐请求冲突在首次出现时告警。
- 两个注入口都在构造时取**顶层**快照：事后改宿主自己的对象不会改变线上行为；但
  **`extraBody` 里的嵌套对象仍按引用共享**——需要稳定的值请自行深拷贝/冻结。宿主本来就是按 run
  构造 provider，这也正是设计粒度。
- 两个参数都不传时，发出的请求头与请求体与之前版本**逐字节一致**。`providerOptions` 仍是
  payload 逃生口，对核心字段依旧**静默**丢弃；`extraBody` 是会告警的那条通道。

预算元数据是另一份契约：模型 slot 能携带哪些字段、按什么顺序被探测、loop 何时发出一次性的
`model_metadata_missing` 诊断事件，全部在下文「模型元数据与预算推导（issue #182）」里定义
（issue #182）。

## HTTP 状态码分类（issue #179）

非 2xx 的 provider 响应会变成由 `classifyHttpError`（`src/providers/errors.js`）造出的 `KitError`，
包根把它再导出（`src/index.js`）。它的 `code` 是宿主可见的，并且会经 `termination.errorCode`
第二次抵达宿主（issue #176，见下文「终局载荷」）。映射如下：

| HTTP 状态码 | `KitError.code` | `retryable` |
|---|---|---|
| 408 | `timeout` | `true` |
| 429 | `rate_limited` | `true` |
| 401 / 403 | `auth` | `false` |
| 500-599 | `server` | `true` |
| 400 / 422 | `invalid_request` | `false` |
| 404 | `not_found` | `false` |
| 409 | `conflict` | `false` |
| 其余任意状态码，或没有状态码 | `unknown` | `false` |

本节的契约就两条：

- **只有 `code` 这个字符串变宽了。** `invalid_request`、`not_found`、`conflict`
  是新增取值（issue #179：取值面扩展 = semver minor）；在此之前 400 / 404 / 409 /
  422 一律报 `unknown`。任何状态码的 `retryable` 都没动——这四个原本就不可重试、
  现在仍不可重试——`KitError` 既没加字段也没删字段，上表既有的每一行原样未动，
  因此重试路径依旧只重发 `retryable === true` 那一组（见下文「重试预算（issue #183）」）。
- **`KitError` 的 options 对象只吃五个键：`retryable` / `status` / `phase` / `elapsedMs` /
  `cause`。** 其余键——尤其是 `details`——会被构造函数**静默丢掉**（`src/providers/errors.js`），
  于是传进去的 `details` 永远到不了 `error.details`（issue #1081 复审：引擎自己就有一处这样的
  死参数，已删）。要挂额外事实请用赋值（`error.details = {…}`）或 `Object.assign(error, {…})`，
  引擎内所有生产者（`summarizer_failed`、`fold_chunk_oversized`）都是这么做的。另外无论怎么挂，
  **宿主自造的 `details` 都不会被投影进 `<runId>.state.json`**——见上方「内存面与盘面」那条。
- **`"unknown"` 没有变成死值。** 表里没写到的状态码——402、405、410、413、415、
  418、499、600，或压根没有 status——继续落 `unknown`，所以宿主的 `unknown` 分支
  依然存在，只是不再兜住那四个状态码。按 `code === "unknown"`（或
  `termination.errorCode === "unknown"`）来表达「请求不合法 / 模型名写错」的宿主，
  必须把那条分支扩到这三个新 code；一条把未分类一律当 `unknown` 的 `default`
  分支无需改动。

500-599 那一行是数值区间比较，所以会强转进该区间的非数字 `status`（例如字符串
`"500"`）仍落 `server`；其余每一行都按严格相等匹配。传输层事实本身与分类是两件事：
`error.status` 始终保留原始数字，想要数字而不是类别的宿主该读它。

## 重试预算（issue #183）

> **写法说明（issue #498 S3）。** 下面每一处 `retry: …` 说的是**值**，不是顶层写法。0.28.0 起这个旋钮
> 写 `config.timing.retry`——扁平 `retry` 会被名称闸口当场拒（0.26.0 及以前接受它；0.27.0 从未发布）。
> 下面的表**故意不改**：派生值、夹取规则、两条独立循环、观测点，全都正是引擎从
> `effectiveOptions.retry` 算出来的东西，而展开相把 `config.timing.retry` 放在那里。

**不配置就是不重试。** `retry` 默认 `false`（`resolvedModelConfig`，`src/loop/orchestrator.js`），在该状态下
引擎每轮**恰好**发一次 provider 调用、每次 store 调用**恰好**写一次。想要重试的宿主必须显式
要求；没要求的宿主不得假设一次 provider 调用会被重发。本节就是完整规则集；它的终局一面是
下文「终止裁决决策表（issue #170）」里的 `failed` 行。

### 派生值

只有**对象**才会打开重试：`retryOptions = retry && typeof retry === "object" ? retry : null`
（`runStateAvailability`，`src/loop/orchestrator.js`），所以 `retry: true` **不是**「启用重试」——它与完全不写
该选项完全等价。

| 输入 | 生效值 | 推导 |
|---|---|---|
| `retry` 缺省 / `false` / `true` | `retryAttempts = 0`，完全没有重试路径 | `:713-715` |
| `retry: {}` | `retryAttempts = 2` → 每轮最多 3 次 provider 调用 | `Number.isInteger(attempts) ? Math.max(0, attempts) : 2`（`:714-718`） |
| `retry: { attempts: n }` | **整数** `n` 取 `Math.max(0, n)` | `:716-717` |
| `retry: { attempts: 2.5 }` / `{ attempts: "2" }` | 静默变 `2` —— 非整数值被丢弃，从不校验 | `:716`，回落 `:718` |
| `retry: { attempts: -1 }` | `0`（夹取，不报错） | `:717` |
| `retry.backoffBaseMs` | 缺省或非有限值时 `1500`；负数夹到 `0` | `:719-721` |
| `retry.backoffMaxMs` | 缺省或非有限值时 `10000`；负数夹到 `0` | `:722-724` |
| `retry.sleepImpl` | `defaultSleep`（`src/loop/abort.js`）；宿主传值按 `sleepImpl(delay, signal)` 调用 | `:725`、`:885`、`:1636-1641` |

第 *n* 次重试（0 起始）前的等待在两条循环里都是
`Math.min(backoffBaseMs * 2 ** n, backoffMaxMs)`
——`callProvider`（`src/loop/provider-runner.js`）与 `src/loop/orchestrator.js` 里的 store 写入
重试循环。睡眠是
可中断的：run 的 signal 会传给 `sleepImpl` 并被 `waitForRetry` 竞争
（`forcedFinal`，`src/loop/orchestrator.js`），因此在退避等待期间 `signal.abort()` 抛出的是
标准的 `aborted` 形状，携带 issue #180 的载荷。

只有被标为 `retryable === true` 的错误才会被重试，这道门槛就在
`callProvider`（`src/loop/provider-runner.js`）里。该集合是 `KitError.code` ∈ `timeout`、
`rate_limited`、`server`、`disconnect`（`RETRYABLE_CODES`（`src/providers/errors.js`）），经
`classifyHttpError` 得知的 HTTP 408/429/5xx（`:105-129`），经 `classifyFetchException`
得知的可重试传输失败（`:166-198`，由 `isRetryableNetworkException` `:148-157` 判定），
以及一条既无文本、也无工具调用、也无推理的 assistant 消息
（`openAIResponseToCanonical`（`src/messages/canonical.js`））。其余一切 —— `auth`、`aborted`、
`invalid_request`/`not_found`/`conflict` 这三个 4xx 分类（issue #179）、选项校验抛的
`TypeError`、宿主 store 的 bug —— 首次见到就原样重抛。

### 一个选项，两条独立循环

同样三个数字喂给两条**计数器相互独立**的循环。它们不会相乘，宿主不得把它们建模成一个
全局尝试预算：

| 循环 | 坐标 | 门槛 | 预算 |
|---|---|---|---|
| 每轮 provider 调用 | `callProvider`（`src/loop/provider-runner.js`） | `retryOptions !== null` **且** `error.retryable === true`（两条都在 `callProvider` 里判） | **每轮** `retryAttempts + 1` 次 provider 调用；一个 run 因此封顶于 `maxRounds × (retryAttempts + 1)` |
| 持久化 store 写入 | `persist`（`src/loop/orchestrator.js`） | 同一组数字，**没有** `retryable` 门槛 | **每次 store 调用** `retryAttempts + 1` 次写入，与 provider 循环无关 |

持久化重试绝不会重发 provider 调用，provider 重试也绝不会重写记录。
`retry: { attempts: 0 }` 与 `retry: false` 在观测上等价：一次 provider 调用、一次 store
写入、没有 `recovering` 事件，且 `attempt` 事件上 `maxAttempts: 1`。

### 这条预算不覆盖什么

不要把它外推到引擎其余部分：

- **工具从不重试。** 失败的 `executeTool` 变成一条 `is_error` 的 `tool_result`；要不要
  重跑是宿主的决定（见「工具重放策略（issue #139）」，那一节说的是 resume，不是重试）。
- **轮外补全各只有一次尝试**：收尾调用 `forceFinalIfNeeded`（`src/loop/termination.js`）、收尾/`judge`
  文本归一化器（`normalizeWrapupWithLlm`，`src/reflection/wrapup.js`）、以及 `fold-llm` 默认 summarizer
  （`finalPersistence`，`src/loop/orchestrator.js`）。它们都不消耗本预算。
- **run 本身从不重试。** 整 run 重跑/重排队策略属于宿主（ADR-012），而
  `maxTokenContinuations`（引擎内部默认值 `3`，issue #229 之后不再是宿主旋钮）与 `finalGuardMaxRetries` 是另外的预算：前者续写被
  `max_tokens` 截断的响应，后者重新询问终答 guard。两者都不是错误重试预算，也不受
  `retry` 影响。

### 流式：同一份预算，一处需要知道的行为变化

**不存在第二个流重试计数器**。对 `stream: true` 的 run 而言，上面那条循环*就是*流恢复：
`recovering` / `recovered` 是它的事件面，失败的尝试会先回滚到尝试前快照，再重新请求
整个补全 —— 回滚与重发都在 `callProvider`（`src/loop/provider-runner.js`）里。

- `DEFAULT_STREAM_RECOVERY_MAX_ATTEMPTS` **不是本包里的标识符**（grep 证真）。被当作它的
  值引用的那个 `2`，其实是 `src/loop/orchestrator.js` 的 `retryAttempts` 回落值。
  CLI 自己的那个 `2` 来自 `ERIX_RETRY_ATTEMPTS`（`bin/cli.js`），CLI 把它作为
  `retry: { attempts: … }` 传下；**库**默认仍是 `false`，所以「把 CLI 行为抄进宿主」正是
  这个数字被误归因的方式。
- 持久性不是重试，而且自 issue #1250 起根本没有这一类持久性旋钮：
  半截正文那条间隔节流通道（连同喂它的 `onPartialDelta` / `onPartialAttemptEnd` 两个内部钩子）
  已随 issue #1250 删除 ⇒ `stream: true` 不再多写一个字节，也不额外增加任何尝试。中止后唯一还有
  保证的半截正文渠道是 `error.finalText`（见下面那张中止事实对照表）。
- **流式观察者永远实时：**无论是否启用重试，流式观察者（`onDelta`、`onReasoningDelta`、
  `onToolCall`）一律实时逐段触发；收到 `recovering` 事件时宿主必须清空本次尝试尚未定型的
  正文、推理及流式工具卡片草稿（切勿在 `attempt: 1` 时清空，max_tokens 续写同轮也会重发它），
  而启用重试时 `onUsage` 与 `usage` 事件仍仅在尝试成功后派发（未启用重试时上报即派发，
  之后失败也不撤回）。
  `queueEvent`（`src/loop/provider-runner.js`）即时派发 `delta` / `reasoning_delta` /
  `tool_call`，只把 `usage` 按尝试排队（成功后由 `dispatchAttemptEvent`，
  `src/loop/provider-runner.js` 回放）。

### 宿主可断言的观测点

| 想钉住什么 | 可断言的通道 |
|---|---|
| 每轮 provider 尝试数 | `attempt` 事件 `{ type, round, attempt, maxAttempts }`，由 `callProvider`（`src/loop/provider-runner.js`）发出；`maxAttempts === retryAttempts + 1`，所以宿主无需知道选项值就能断言这个上限 |
| 重试真的发生了 | `recovering` 事件，由 `callProvider`（`src/loop/provider-runner.js`）发出；`recovered` 标记重试后成功的那一次 |
| 退避时序，且不付墙钟代价 | 注入 `retry.sleepImpl` 并记录每一个 `delay` —— 条数就是实际发生的重试次数，记录到的值能钉死 `min(base × 2ⁿ, max)` 公式 |
| 没有 N×M 的 provider 放大 | 你自己的 provider 包装的请求计数器，对着 `attempt` 事件对、也对着 `maxRounds × (retryAttempts + 1)` 断言 |
| store 写入重试 | **不存在逐尝试事件。** 唯一信号是两条循环走完后的终局 `persistence_error` 上报（`reportObserverError`，`src/loop/orchestrator.js`）；包上你自己的 store 方法计数，这是目前唯一能证明 store 侧循环跑过的办法 |

遗留（issue #183）：运行结果不携带聚合的尝试/重试计数，因此每 run 总量得宿主自己从事件
里拼。今天**不承诺**可持久化的重试计数器；请把 `attempt` / `recovering` / `recovered` 与
`retry.sleepImpl` 当作受支持的观测点全集。

### 静默是一条可重试的截止——前提是有人把它接上（issue #441）

引擎自带**静默截止**：`firstByteTimeoutMs`、`streamIdleTimeoutMs`、`streamTotalTimeoutMs`、
`requestTimeoutMs`。到点抛的是 `KitError("timeout", …, { retryable: true })`
（`src/providers/timeout.js`），而 `timeout` 在 `RETRYABLE_CODES` 里
（`src/providers/errors.js`）——也就是说「provider 静默」本来就该落到上面那条重试循环上，
而不是硬杀。但 0.24.0 之前**没有任何 CLI 代码传过这四个键**（`grep -rn 'firstByteTimeoutMs' bin/`
零命中，CLI 的配置白名单也不收），于是能终结一次静默 run 的只剩 CLI 的 idle 看门狗——而它 abort 的是
run 的 `AbortSignal`，那条路**不可重试**。本节记录的就是这个结构性失效的修法。

CLI 现在在**一处**从 `--idle-timeout` 派生**其中两个**（解析器在 `bin/provider-timeouts.js`，
`bin/cli.js` 与 `bin/repl.js` 用的是同一份）：

| `--idle-timeout` | 传给 provider 的东西 |
|---|---|
| `0`（`erix repl` 默认） | **不派生任何东西**——与 0.24.0 之前的装配逐字一致：只有 legacy `timeoutMs` 那条截止。配置文件里显式写的相位键照旧透传（那时语义归引擎的相位模型） |
| `N > 0`（`erix chat` 默认 `300`） | `firstByteTimeoutMs` = `streamIdleTimeoutMs` = `⌊N × 3/4⌋` ms，除非用户显式配了那一个键。`requestTimeoutMs` **不派生**：非流式那条截止保持 legacy（`config.timeout ?? 300_000`） |

四条规则，按顺序：

1. **静默预算严格小于 idle 窗口。** 相等是缺陷而不是偏好：一次静默请求里两条截止同时起跑，
   而 idle 的起点**更早**（provider 调用之前就武装了）⇒ `截止 === idle` 永远解成不可重试的 abort。
   留出的四分之一是重试需要的空间——退避（`backoffBaseMs = 1500`，第二次 `3000`）加下一次尝试。
2. **`requestTimeoutMs` 故意不派生**——非流式路径保持它的 legacy 截止（`config.timeout ?? 300_000`）。
   那条路径上 `requestTimeoutMs` 量的是**整段生成**、不是静默（`provider.chat()` 只有一条绝对截止），
   把它派生成 `⌊idle × 3/4⌋` 等于把默认配置下 `[⌊idle × 3/4⌋, idle)` = `[225s, 300s)` 这条带从
   **活的**变成**必死**：真 HTTP 上游、`ERIX_RETRY_ATTEMPTS=2` 实测，**240s** 后才回的请求在接线前是
   **240.29s / `end_turn` / 退码 4**，接线后变成 **225.21s 被杀 / `failed` / `errorCode: "timeout"`**。
   要让非流式**静默**可重试，截止必须**严格小于** idle 窗口，而 idle 与 legacy `timeout` 默认**都是
   `300`** ⇒ 任何收缩都会杀掉这条带。非流式静默的正解是「判死后重试」（issue #433 fix 1，见下一节），
   不是提前掐死：CLI 现在会在看门狗命中后退避、从 transcript 续跑同一个 run，只有预算用尽才以
   `idle_timeout` 收尾（那条路上每次尝试 1 发，引擎侧不重试）。
3. **`streamTotalTimeoutMs` 不派生。** 它是单条流的**绝对上限**，不是静默截止；而流在吐字节时 idle
   会被 `onDelta` 喂表、本来就不会响——拿 idle 窗口派生它，只会把「长但健康」的输出变成一次
   注定重蹈覆辙的重试。引擎默认值（`300000`）保留。显式 legacy `timeout` **会**作为
   `streamTotalTimeoutMs` 透传：相位模型一开，legacy 那条绝对截止就失效
   （`src/providers/payload.js` 的 `hasExplicitPhase`），不透传等于把用户要的天花板悄悄降下来。
4. **显式相位配置优先、不被隐式改写**：相位值 ≥ idle 窗口时原样使用，只打一行警告——那种静默
   仍可能被不可重试的 idle 路径收尾。这四个键还会在**加载时校验**：
   不是「`>= 0` 的安全整数」（`-1000`、`"abc"`、`true`、`1.5`）就报错并**点名该键**，而不是以
   `undefined` 的身份进引擎——在那里它要么意味着「这个相位的截止悄悄不存在」（流式），要么意味着
   「请求立刻超时、上游 0 发」（非流式）。`0` 合法，意思是「已经到点」。
   legacy `timeout` / `timeoutMs` **不在**这条校验面内——它照旧原样透传，所以非数值会一路进 `setTimeout`，
   行为等同「已经到点」；加载期校验只覆盖这四个相位键，因为是本次改动让它们变成承重的。
   （注意：CLI 的 `exec` 天花板自 issue #433 fix 4 起走**另一条**规则——显式 `ERIX_EXEC_TIMEOUT_MS`
   会被**收敛**成 `min(exec, idle − 60s)` 并打一条 loud 日志；理由只对命令超时成立，见
   「工具执行不是静默，`exec` 也不能长过 idle 窗口」。）

两个宿主可观测的后果：

- 静默的 **`--stream`** run 在重试用尽后终局是 `termination.reason: "failed"` +
  `termination.errorCode: "timeout"`，不再是 `reason: "aborted"` 且没有 `errorCode`。这**不是**
  契约扩展：`failed` 本来就带 `errorCode`（issue #176），也没有任何别的 reason 因此新增该字段。
  把 `aborted` 当「静默被杀」判断的宿主，对流式 run 要改判 `failed` + `errorCode: "timeout"`；
  **非流式静默在截止面没有变化**，仍以 `idle_timeout` 收尾（在 CLI 的重试预算用尽之后，issue #433
  fix 1）——issue #440 之后那个错误保留引擎的终局载荷（见「CLI 的 idle 判死保留载荷」）。
- CLI 用 `attempt` 与 `recovering` 事件喂 idle 表，所以一次重试（含它的退避）算**进展**而不是
  「无进展」。不喂的话 idle 窗口会把退避切断，静默又回到 abort 那条路。

这条预算保证的是「**单次尝试**的静默截止先于 idle 看门狗响」；它**不**把重试的**退避**塞进 idle
窗口。`--idle-timeout` **小于或等于**退避序列（`backoffBaseMs = 1500`，之后 `3000`、`6000`……上限
`backoffMaxMs = 10000`）时，退避期仍可能被不可重试的 idle 路径收尾——与本次改动之前完全一样；
实测 `--idle-timeout 3` 时第二次退避恰好 `3000ms`、**等于**窗口：2 发 / 9.21s / `aborted`。
默认值（`300`）下不会发生。

## AssemblyPort

装配完整 run 的宿主可以只提供一个经过校验的组合根，而不必重复逐项接线：

```js
const assemblyPort = createAssemblyPort({
  modelConfig, // ModelConfigProvider
  provider,    // Provider
  tools: { definitions, executeTool, getToolMetadata? },
  store?,      // 可选 TranscriptStore
  session: { id, initialMessages? }, // 只装数据：resume 是顶层选项 / config.run.resume
  policy?,     // 显式 run 选项
  emit?,       // (eventType, payload) => void
});

await runToolLoop({ assemblyPort });
```

传给 `createAssemblyPort` 时，`modelConfig`、`provider`、`tools`、`store`、`session`
和 `policy` 也可以是同步的零参工厂。启动时必须具备 `modelConfig.resolve`、
`provider.chat` 或 `provider.chatStream`、`tools.definitions`、`tools.executeTool`、
`session.id`。`tools.definitions` 认**数组**，也认**每轮重算的 thunk** `() => ToolSchema[]`（issue #1306）——与顶层 `tools` 选项同一个形状；端口把它原样交给 loop，所以「每轮重算」的宿主工具面（`createSceneSurface`）可以直接当 `port.tools` 递进去，不必只递启动时那份快照。若提供 `store`，它必须具备**六个**必需方法：`appendRound`、`load`、events 通道的 `appendEvent` 与 `loadEvents`（issue #1261 store v2 阶段 2-d 评审①起），以及 messages 通道的 `appendMessage` 与 `loadMessages`（issue #1270 store v2 阶段 3-a-1 起）—— 快照通道删除后，events 那一对是「账本重算不出的 run-state 事实」的唯一 durable 归宿，messages 通道是每条消息行的 durable 归宿（设计稿 §2.1），两对都是必需方法；
缺必需方法在 run 开始前抛 `TypeError`。`policy` **只装数据**（#545）：它的可接受键集是**派生**的——全部 `config` schema 叶子加两个容器
  `config` / `capabilities`——且每个被接受的叶子都翻译成 `config.<组>.<叶>`；显式 `policy.config` 树压过翻译
  叶，端口派生叶**只补洞**。能力名被拒时判词指向 `policy.capabilities.<组>.<叶>`；端口成员（`provider` /
  `tools` / `executeTool` / `store` / `modelConfig` / `session` / `signal`）被拒时判词指向端口本身——同一能力
  再带一份，就是两个来源。

**端口顶层的未知成员现在当场拒，不再静默丢掉（issue #556，breaking）。** 到 0.27 为止，`createAssemblyPort` 接受任意多出来的键然后把它丢掉，而宿主最容易写错的那两个名字**恰好是另一条路的两个容器**：现在写
`unknown assembly port option: "config" (accepted: modelConfig, provider, tools, store, session, policy, emit); its canonical home is policy.config: the port keeps the data plane inside policy (write { policy: { config: … } }), while the top-level config container is the direct route's spelling`
或 `unknown assembly port option: "capabilities" (accepted: modelConfig, provider, tools, store, session, policy, emit); its canonical home is policy.capabilities: the port keeps the behaviour plane inside policy (write { policy: { capabilities: … } }), while the top-level capabilities container is the direct route's spelling`
会拿到一个错误，而不是一次「策略数据其实一个字都没吃进去」的 run。可接受集合**从构造端口的那张表派生**（`src/assembly.js` 的 `ASSEMBLY_PORT_MEMBER_READ_POINTS`），所以「读了没登记」与「登记了不读」在结构上都不可能只发生一半；普通拼错不带指路子句，只给可接受集合与拼写建议：`unknown assembly port option: "bogusMember" (accepted: modelConfig, provider, tools, store, session, policy, emit)`、`unknown assembly port option: "provder" (did you mean "provider"?) (accepted: modelConfig, provider, tools, store, session, policy, emit)`。非对象入参现在读作 `assembly port must be an object (got null)`，而不是 `TypeError: Cannot read properties of null`。

### TranscriptStore capability 分级（issue #78）

run-snapshot 持久化不再是引擎能力。当前 TranscriptStore 分级如下：

| 分级 | 方法 | 缺失时行为 |
| --- | --- | --- |
| 必需 | `appendRound`、`load` | assembly/startup 抛 `TypeError` |
| run-state 快照通道 —— **已删除**（0.42.0，issue #1261） | `saveRunState`、`loadRunState`、`markRunState`、`loadRunStateStatus` | 四方法已从契约面移除：引擎既不调用也不期望它们；终态由宿主自己持有（见下面 runState 生命周期那节） |
| 可选预写快路径探针（issue #157） | `loadByDedupKey`、`loadMaxRound` | `appendUserTurn` 回退全量 `load`（成对生效：只实现其一等同全不实现） |
| 可选原始行锚点探针（issue #714） | `loadRawRows` | 中段补桩只在 `load()` 的**折叠后**行上找锚点，于是已完成轮的首片行寻址不到：那些桩只修本次上下文，引擎如实报 `resume_journal_skipped`，而不是写一行会落进错消息的分片。该轮载体**已带正文**时（issue #729）同样退回这一降级。**不发** `persistence_capability_degraded`——缺席由既有 `resume_journal_skipped` 通道按次恢复如实上报。issue #765 起，它还是 `appendUserTurn` 在 #157 快路径上**唯一**能读的账本来源（它那一笔悬空 `tool_use` 结清），所以只实现两根 #157 探针、没实现这根探针的宿主会继续在开着的账本上预写用户轮，每次调用以 `unsettledToolUses.reason = "ledger_probe_absent"` 如实报 |
| 可选恢复行通道（issue #769） | `appendRecoveryRow`、`listRecoveryRows`、`clearRecoveryRows` | 缺少 `appendRecoveryRow` 时不写恢复行，缺少 `listRecoveryRows` 时不读取恢复行，缺少 `clearRecoveryRows` 时不清理恢复行；没有快照兜底。缺席不算错，但**事件面不是一条规则管三个**：缺 `appendRecoveryRow`（写侧）或缺 `clearRecoveryRows`（清盘侧）时，引擎按方法名各发一条 `persistence_capability_degraded`（整轮去重）；而缺 `listRecoveryRows`（**读侧**）是**静默**的 —— 读侧 helper 直接不返回行、也不报任何东西（`src/loop/resume-manager.js` 里的 `readRecoveryRowsOrRefuse`），所以宿主那里根本没有事件可听，要想知道就只能自己去查 store 有没有实现这个方法。那句静默是**裁决而不是忽略**：没实现读方法的 store 每次续跑都会命中这一格，每续跑一次发一条就把一个静态事实当成噪音重报。**方法在、调用失败**不是缺席：`listRecoveryRows` 失败会让本次 run 以 `recovery_rows_unreadable` 收口 |
| 可选恢复行清除（issue #769 R3） | `clearRecoveryRows` | 不续跑的新起**只在两个前提同时成立时**才清恢复行：持久化开着（`persistence` 不是 `"none"`）**且** store 实现了这个方法。issue #1263 之后，这样的新起除非账本被证明是空的，否则**先被拒**（另一张表被看见非空 ⇒ `run_id_not_fresh`；恢复行通道有方法面（`appendRecoveryRow` 或 `clearRecoveryRows`）却没有 `listRecoveryRows` ⇒ `run_id_occupancy_unknown`），所以这次清盘现在只会清掉「引擎能证明是空的账本上的**残留**行」。缺任何一个的后果与宿主义务，在下面「恢复行」一节的 **runId 生命周期**段里只写一遍 —— 本行指过去，不在这里复述 |
**不再可选**（原为可选事件通道，issue #1255 阶段 2-a；**issue #1261 评审①起为必需**） | `appendEvent`、`loadEvents` | 事件行就是不落盘。**2-a 里引擎不往这条通道读也不写**——写点随 2-b（双写）才来——所以它的缺席现在不发 `persistence_capability_degraded`，也不改变任何引擎行为；形状与幂等纪律见下文事件通道一节 |
| **必需**（issue #1270，store v2 阶段 3-a-1 起） | `appendMessage`、`loadMessages` | messages 通道（设计稿 §2.1）：缺这一对装配期抛 `TypeError` 点名方法。幂等键是 `(round, seq)`（回落链首位）；`extId` 唯一是第二条键（`ext:<extId>`）。形状与守卫纪律见 `docs/design/2026-12-27-store-v2-shape.md` §12.1。**3-a-1 里引擎在这条通道上不读也不写**——编排的消息写点在阶段 3-a-2 才改名到这条通道——所以它的缺席目前不改变任何引擎行为；与 events 那对同档，必需是为了让带不动这条通道的宿主 store 在装配期就失败、而不是静默降级。`loadMessages` 只返这条通道的行、按追加顺序；**阶段 3-a-2 起** `load()` / `loadRawRows()` 会把这些行**投影**进轮视图（旧 `kind:"message"` 形状，地址由 `(round, seq)` 派生），`listRecoveryRows()` 仍看不到它们 |

**只剩历史形状**：0.42.0 之前那个现已删除的 `loadRunStateStatus` 解析为终态**字符串**
（`(runId: string) => Promise<string | undefined>`）。0.42.0 起引擎根本不写终态字符串 —— 终态由宿主
从结果派生（见下面 runState 生命周期那节与 `docs/host-upgrade-guide-0.42.0_cn.md`）

**`appendRound` 退役——版本号故意暂不拍板（issue #1285，设计稿 §10 P7）。** store v2 阶段 3 全程 `appendRound` 仍是**必需**方法。它的职责已经收窄：自 3-a-2（0.43.0）起消息**正文**已离它而去、进了 `messages` 通道，所以今天 `appendRound` 只承载**轮信封**（`round` / `roundKey` / `response` / `usage` / `engine_usage` / `judge` / `wrapup` / `summary` / …），`load()` 再把那层信封与消息行投影回 `RoundRecord[]`。只要它还是那层信封的**唯一**写方，就不能删：port 上还没有 `rounds` 通道的写方法（设计稿 §12 只定了 `appendMessage` / `loadMessages`；承载信封的 `writeRound` 替代是更后的阶段，尚未落地）。所以硬拍一个版本（如「0.44.0 删」）等于承诺一个没有替代可落的删除——这正是 0.42.0 快照删除靠「先落重算路径」避开的坑。**退役条件只写一次：** `appendRound` 与同一个 0.x 版一起退役，那个版本必须同时 (a) 落一个承载轮信封的 `rounds` 通道写方法，且 (b) 让 `load()` 从那条通道而不是从轮行构造信封。两条都成立之前，宿主必须继续实现 `appendRound`；不提前替尚未到来的替代臆造日期。追踪在设计稿 §10 P7 / 阶段 3（`docs/design/2026-12-27-store-v2-shape.md`）。

可选方法缺失时，引擎对每个缺失方法只发**一条**
`persistence_capability_degraded` 事件（`{type, runId, method, detail}`），
随后整轮 run 跳过对应持久化——不每轮刷屏。`getToolMetadata` 与 `emit` 仍是可选项。
**读侧**的缺席是例外：`loadRawRows`（issue #714）与 `listRecoveryRows`（issue #769）
缺席时**不发** capability 降级事件。第一个是因为降级本来就由管它的那条通道报（见下面原始行探针那节）；
第二个是因为续跑期的读侧返回空恢复行且不发事件（见下面恢复行那一节，那里也写了读侧为何保持安静）。

#### run snapshot 契约载荷表：每格两条轴（issue #767 切片 S1）

「退役」在 issue #767 的讨论里同时被用来指两件事——写侧不再写这一格、读侧不再靠这一格——而这两件事的
成立条件与代价完全不同。把两件事压进一个词，就会得到「零读者 ⇒ 可以退役」这类跨轴推论。本表因此
**禁用「退役」这个单标签**，每格给两条互相独立的轴：

- `write` 轴：`written`（照写）/ `written(conditional)`（条件成立才写那一格，条件写在权威源/交接条件列；这是**语言中立的轴值 token**，中英两份字面完全相同）/ `residue`（只写本轮起点之后的格子，之前的格子置 `null`）/ `stopped`（已停写）。
- `read` 轴：`source`（恢复侧的第一顺位来源）/ `fallback(condition)`（只在写明的条件成立时补一次）/ `not-source`（恢复侧根本不读这一格）。

`read` 轴的口径**只量恢复侧**（`src/loop/resume-manager.js` 里对快照对象那一层的属性读取），因为「引擎
不读」与「没人碰这一格」不是一回事：`status` 与 `compactionStats` 引擎零读者，却各有测试把它们的形状当
指纹钉住（写在读者列里）⇒ 要停写先给那些用例换指纹。两轴**互不蕴含**：本表现在保留四个格名。`toolUse` 与 `ts` 是 `write: stopped`（#735 切片 1 停写，
机器缺席断言在 `test/loop-snapshot-write-side-735.test.js`）；`status` 与 `compactionStats` 保留停写证据，
因为测试仍钉住它们的形状。

下面两列坐标写的是每格实现所在的**文件**（写点、以及承载读取证据的那个文件）——**不抄**源码行号。
曾经逐格钉住源码形状的锚点登记表（`scripts/cell-axes-anchors.mjs`）与把这张表当数据读的那份测试
（`test/contract-snapshot-cell-axes-767.test.js`）都已随其余门禁删除：今天没有任何东西在逐格复核它。
仍然成立的只有形状这条规则——一格只写**文件**、不写行号，所以在源码里加一行注释不会把抄件拖到过期；
漏一格、两轴取一个表外的取值、或中英两份轴不一致，从此只能靠读 diff 抓。

<!-- erix:snapshot-cell-axes:begin -->
| 格（payload 键） | write | read | 权威源（仅双写格） | 交接条件（仅双写格） | 今天的写点文件（已停写的格＝钉住「为什么停写」那句注释所在的文件） | 今天的读者 |
| --- | --- | --- | --- | --- | --- | --- |
| `status` | stopped | not-source | — | — | `src/loop/orchestrator.js` | 引擎零读者；形状被测试钉住：`test/loop-persistence-phase.test.js:118`、`test/persistence-diagnostics.test.js:204`、`test/loop-invalid-arguments.test.js:235`、`test/loop-v020-rc.test.js:498`、`test/loop-v020-rc.test.js:626` |
| `toolUse` | stopped | not-source | — | 已由 #735 切片 1 停写，机器缺席断言在 `test/loop-snapshot-write-side-735.test.js:107-118` | `src/loop/orchestrator.js` | 快照那一层零读者；恢复侧同名的 `toolUse` 只是 lambda 形参 `src/loop/resume-manager.js:722`，`toolUseId` 与诊断事件的 `event.toolUse` 是另两回事 |
| `ts` | stopped | not-source | 账本行 / 消息行自己的那个 `ts` | 已由 #735 切片 1 停写，机器缺席断言在 `test/loop-snapshot-write-side-735.test.js:107-118` | `src/loop/orchestrator.js` | 快照那一层零读者；恢复侧真读的 `ts` 是**账本行**（同一个键名的另一个产物，不是这格）`src/loop/resume-manager.js:651` |
| `compactionStats` | stopped | not-source | run-state（恢复读 `deterministic.compactionStats`：`src/loop/resume-manager.js:483`）与轮记录 `src/loop/orchestrator.js:6238` | 两侧都活着：轮记录侧 `test/compaction-observability.test.js:75` 与快照侧 `test/compaction-observability.test.js:76` ⇒ 停写快照这格要先把快照侧那半句断言换掉 | `src/loop/orchestrator.js:3412`、`src/loop/orchestrator.js:6238` | 恢复走 run-state `src/loop/resume-manager.js`，不读快照这格；测试钉形状 `test/compaction-observability.test.js:76` |
<!-- erix:snapshot-cell-axes:end -->

`—` = 该格不双写，没有权威源/交接条件可谈。

#### 跨表全局序 `append_seq`（issue #1279）

`appendRound` / `appendEvent` / `appendMessage` 会把一个账本级单调序号 `append_seq` 盖到
它们落盘的那一行上——**`rounds`/`messages`/`events` 三张表共用同一个序列**——读侧据此
排序，不再依赖物理行位置（设计稿 §6）。保留持久化行的宿主 store 会在 `messages`/`events`
侧车行与原始账本行上看到这个多出的字段。三条义务，写成契约：

- **幂等重放保留原号。** 同键重放交回既存行、绝不重新分配 `append_seq`；`append_seq`
  从 payload 摘要豁免，重放不会被误判成 `dedup_payload_conflict`。
- **按账本串行写。** 分配序号与追写在同一个临界区里完成：核心把分配回调交给介质，介质在**自己的每-run 写锁内**、真正落行前调它（file `withAppendLock` / memory `appendRow`，评审轮起改 async）。这把锁是**每 store 实例**、进程内的——与 `appendRound` / `appendEvent` 一样，两个 store 实例（或两个进程）指向同一批文件时**不在**保证范围内，须外部串行；引擎的单写者-per-run 模型就依赖这把锁成立。宿主自研 store 须同序串行——从一个“分配序 ≠ 提交可见序”的源分配（如 Postgres `nextval`）会重新引入 `append_seq` 本要消除的乱序读。每写一次的三表 `max` 扫描按 `runId` 缓存，靠介质提供的新鲜度戳判活（`file`：三通道文件 `size` / `mtimeMs` 组合；`memory`：容器行数）；缺戳（最小宿主介质）则不缓存仍正确。
- **旧数据回填只能近似。** 无 `append_seq` 的行（升级前的账本、外部直写的行）只在**全部行都
  有号**时按“更旧”排；只要有一行无号，整份账本就按**落盘顺序**读出——这是写进契约的近似口径，
  不是全序。

四个读口（`load` / `loadRawRows` / `loadMessages` / `loadEvents`）返回的顺序由 `append_seq`
保证；随后该列被做成**非可枚举**——对 `deepStrictEqual` / `JSON.stringify` / `Object.keys`
不可见（投影行形状与改造前逐字一致），但 `row.append_seq` 仍读得到，供过去依赖行位置的消费点
使用。`foldMessageRows(await store.loadRawRows(runId))` 仍与 `await store.load(runId)` deepEqual
（两侧同形地隐掉该列）。不引入撤回/取消语义。

#### 可选原始行锚点探针（issue #714）

`loadRawRows(runId) => Promise<RoundRecord[]>` 交出 **`load()` 读到的、尚未折叠的行**：
同一批行、同一落盘顺序、同一内容——它**不**跑 `foldMessageRows`。它与 `load()` 是**同一条读路径**，
而 issue #1231 起这条读路径**根本不碰盘**：`loadRecords` 不再以 `repairTranscriptTail(path)` 开头。
那次修复以 `r+` 打开账本，把写了一半的尾行隔离/截断，而 `withAppendLock` **只包写方**——于是
与追加者并发的**一次读就能把「`appendRound` 已返回成功」的那一行截掉**（实测：4 MiB 的行
200 次里丢 29 次）。那不是读，那是动刀。修尾从此**只留在持锁的写路径**
（`appendRecord` → `repairTrailingFragment`）：`.corrupt.*` 隔离**由下一次写产生**，不再是「谁先读
谁修了尾」；而解析得出来却不是 JSON 对象的行（`null` / 数组 / 标量）由读侧**跳过**，不再靠隔离处理。
它不做的两件事是：不新增写 API、不改变 `load()` 返回的形状。

交出的行必须包含宿主自己写的 `"…:input:…"` 行与全部引擎消息行：中段锚点寻址与
`appendUserTurn` 的悬空 `tool_use` 判据（issue #765）都是**尾部**判据，所以按 `kind` 过滤、
或只交轮载体的探针会把真正决定它们的那一行藏起来——助手宁可拒写并点名，也不猜。

为什么要它。账本中段悬空的 `tool_use` 在恢复时由「每个未结清 id 一张桩 `tool_result`」补齐，
桩落成一条**分片行**，`partOf` 指向那条聚合消息的**首片**（issue #430 的锚点纪律）。
找首片 = 在账本里寻址一条 `kind: "message"` 行。折叠是读侧变换，所以**已经跑完**的轮里，
消息行被吸进轮载体，`load()` 不再暴露它们——锚点寻址不到，桩只能修本次上下文。
折叠从来没动过介质：行还在那里，所以这个探针就够把账本闭合。

契约语义：

- **与 `load()` 同源**：`foldMessageRows(await store.loadRawRows(runId))` 必须与
  `await store.load(runId)` 逐字段相等。未知 `runId` 解析成空数组。
- **缺席 ⇒ 降级，绝不失败**：没有这个方法时行为与 issue #714 之前逐字相同——桩只并进本次
  上下文、账本一行不写，并发一条 `resume_journal_skipped`
  （`reason: "mid_sequence_aggregate_row_not_in_ledger"`）。这是**缺能力时的降级**，不是设计终态：
  宿主补上这个探针，下一次恢复账本就闭合。
- **提供 ⇒ 闭合账本**：桩以分片行落账（`partOf` → 首片），该轮的 `seq` 地板取自原始行，
  已完成轮已有的 `seq` 永不被重用。下一次 `load()` 之后，聚合消息带着那张桩，
  `validateMessages(foldLedgerMessages(load()))` 通过——折叠形状留下的 `invalid_messages` 消失。
- **该轮载体已带正文 ⇒ 不给锚点（issue #729）**：宿主把**折好的轮载体**（带 `messages` 那行）与
  那一轮的**原始消息行**两份都留时（就是本文后面「折叠是公共 API，引擎兜了一层」（issue #401）
  那节说的「两份都留」形状），探针**确实**找得到首片行，
  但**不得**用它。在那里写桩会让折出来的正文与载体现有正文不等 ⇒ `foldMessageRows` 的 R3 守卫
  不再命中 ⇒ 整轮正文再拼一遍（实测 3 条变 5 条，第二次恢复死在 `invalid_messages`）。所以引擎对
  **已有带正文载体行**（`isRoundCarrier` 同形且 `messages.length > 0`）的轮次一律不给锚点，逐字
  退回「探针缺席」那条降级：桩只修本次上下文，并发一条 `resume_journal_skipped`。
  降级是**有意的答案**——一份翻倍的账比一份还开着的账更坏。
- **候选行的 `round` 必须严格相等（issue #729）**：`round` 不是整数的行从来不是折叠目标，把桩锚在
  它上面只会让桩落成孤儿 `user` 消息（`user tool_result has no matching assistant tool_use`，另一种
  `invalid_messages`）。所以 `round` 不是安全整数的行永不当锚点。
  **范围（issue #811）**：经引擎写侧边界写入的行再也带不上这种轮号——`appendRound` /
  `appendRecoveryRow` / `appendUserTurn` 会以 `TypeError` 拒掉（见下面「行的 `round` 必须是安全
  整数」那一节）。读侧对已含那种行的既有档案照旧宽容：行仍完整给回，只有那个轮号不再参与折叠
  （不再被挂到一个造出来的 `round: 0` 上）。
- 内置两个 store 都实现（`createMemoryTranscriptStore`、`createFileTranscriptStore`）；
  宿主最小实现可以不提供。

桩正文、它的唯一构造点、`executionStatus` 闭集与尾部那条路都不因这个探针而变。

#### 中段补桩的四条放弃路径（issue #730）

恢复兜底有四条**放弃**路径：引擎知道「这一轮的某个 `tool_use` 账本里没结果」，而它**补不出**（或
没写成）那张合法 `tool_result`。修前只有「锚点缺失」那一条会出声，宿主只读到下一次模型请求出网
前的 `invalid_messages`（0 次 HTTP、`termination: failed`、这个 `runId` 永久起不来），**分不清**
「兜底成功了」与「兜底放弃了、这一轮仍需人工修」。现在四条全部走既有 `onEvent` 通道上的
`resume_journal_skipped`（issue #743 分级表里的 `fact`，不可删）：**没有新增事件类型**，
`reason` 说清是哪一条，可选的 `detail` 把同一 `reason` 下的分支分细。

**没带 `detail` 的既有事件形状逐字不变**（该字段缺席时引擎不带那个键）⇒ 纯加法。

**issue #790 往这张表里多加了一个码，而它不是第五条放弃路径。**下面四个码说的都是「**账本**这一格
放弃了」；`mid_sequence_request_view_stub` 说的是「**请求视图**这一格没放弃」：紧邻 user 已有部分结果时，
引擎会把缺失结果合进同一页；否则就在交给 provider 的数组里插一张纯 `tool_result` 页。两种修复都不进
`ctx.messages`，也不改账本。两件事以分开报为故意：一份砖化的归档仍会发 `mid_sequence_shape_not_supported`
（它的账本确实没修，一行都没
多写），而 run 现在能起来，不再死在第一次请求之前。

| 码 | 种类 | 挂在哪条 `reason` | 含义 / 宿主读得到什么 |
| --- | --- | --- | --- |
| `crash_round_assistant_not_in_ledger` | reason | （事件自身）| 崩溃轮的 `assistant` 正文不在账本里（issue #424 的升级路径守卫）⇒ 那批结果整段不入账，仍靠快照兜住 |
| `mid_sequence_aggregate_row_not_in_ledger` | reason | （事件自身）| 桩找不到锚点 ⇒ 只修本次上下文，账本一行不写。三种成因靠 `detail` 分开（见下三行）|
| `mid_sequence_merge_refused` | reason | （事件自身）| 普查判它缺结果，而同页合并自己拒了 ⇒ 这一格**补不出**合法桩，run 仍旧 `invalid_messages`；行为没变，只是不再无声 |
| `mid_sequence_shape_not_supported` | reason | （事件自身）| 悬空是真的悬空，但形状不是同页合并那一种（需要插页）⇒ 引擎不发明形状（issue #421 纪律 ④），具体哪一种看 `detail` |
| `mid_sequence_stub_row_write_refused` | reason | （事件自身）| 锚点找到了、该落账，而写侧返回「没落盘」⇒ 那张桩只活在本次上下文里，下一次恢复还得再补 |
| `mid_sequence_request_view_stub` | reason | （事件自身）| **issue #790——视图修了，账本没修。**中段缺失结果只在**请求视图**里补齐（不进 `ctx.messages`、也不进账本：不调任何 `store.append*`）⇒ run 能起来，而归档账本仍旧逐字节开着。部分结清时把缺失结果合进同一 user 页；否则插一张纯 `tool_result` 页。`detail` 说哪一种形状，`toolUseIds` 交出是哪些 id。**它不是放弃**，所以没复用 `mid_sequence_shape_not_supported`：同一次续跑现在会对同一个形状发**两个**码——那个说「账本仍未修」，这个说「请求照样发得出去」——只留 `count` 宿主就分不开这两件事。只有续跑时该事件才带 `resumed: true`；正常 run 不带，宿主便能按事实措辞 |
| `anchor_probe_absent` | detail | `mid_sequence_aggregate_row_not_in_ledger` | store 没提供 `loadRawRows` ⇒ **补上这个探针，下一次恢复账本就闭合**（这是四种里唯一宿主能自己修好的一种）|
| `round_carrier_has_body` | detail | `mid_sequence_aggregate_row_not_in_ledger` | 该轮载体已带正文（issue #729 的「两份都留」）⇒ 有行也不给用；补探针也闭合不了，因为写进去会把整轮正文拼第二遍 |
| `aggregate_row_not_in_ledger` | detail | `mid_sequence_aggregate_row_not_in_ledger` | 探针给了、轮也干净，而账本里确实没有那条首片行（例如它的 `round` 不是安全整数，issue #729）⇒ 这一轮的正文本来就不以消息行存在 |
| `aggregate_carries_foreign_result_ids` | detail | `mid_sequence_merge_refused` | 那条聚合消息里已有**不属于这一单**的 `tool_result` ⇒ 合并的 id 守卫不让在同一页继续加工 |
| `next_message_is_not_user` | detail | `mid_sequence_shape_not_supported`、`mid_sequence_request_view_stub` | 紧接的那条消息不是 `user`（相邻两条 assistant）⇒ 只在请求视图里给该 assistant 后插页；配对按每条 assistant 单独判定，不从另一轮相同 id 的结果推断 |
| `aggregate_has_no_tool_result` | detail | `mid_sequence_shape_not_supported`、`mid_sequence_request_view_stub` | 紧接的 `user` 一条 `tool_result` 都没有 ⇒ 同样要插页（`validateMessages` 会以另一句如实报错）|
| `aggregate_has_unpaired_tool_use_result` | detail | `mid_sequence_request_view_stub` | 紧接的 `user` 已有结果，但该 assistant 仍有未配对的 `tool_use`；只把缺失结果桩合进同一页 |
| `append_row_not_persisted` | detail | `mid_sequence_stub_row_write_refused` | `appendRound` 那一写本身没落地 ⇒ 那张桩只活在本次上下文（issue #811 之后这是该成因**唯一**的来路：轮号不可用的桩在写**之前**就被跳过且不发射——store 根本没被问过，说「没落盘」是假话，而不许新增取值） |

事件载荷：`{type, runId, parentRunId?, round, reason, count, detail?, toolUseIds?, resumed?}`——`count` 是这次放弃涉及几张
`tool_use`（或几张桩），同一 `(reason, detail)` 的成因归并成**一条**事件。`toolUseIds` 是 issue #790
加的那一格，**只**出现在 `mid_sequence_request_view_stub` 上（「模型被告知了哪几个 id」就从这一格读）；
其余成因都不带那个键，字节逐字不变——与上面 `detail` 同一条规矩。`resumed: true` 也只出现在这条 reason 上；
正常 run 与其他 reason 都不带它。这张表是宿主可读面：
`test/loop-resume-abandon-signals-730.test.js` 拿源码里的成因闭集与中英两份契约**双向**对账（源码
有而表里没有 ⇒ 红；表里有而源码不发 ⇒ 也红），四条放弃路径各有一条端到端用例钉住（反向证：把
新增的发射代码拿掉，对应用例必须红）。格 1 那一格（判据粒度）是另一件事：**别的轮**结清过同一个
`tool_use_id` 不再抑制**本对**的桩（provider 的 id 不保证 run 内唯一，issue #284），那种现场修前
永久 `invalid_messages`，修后能补桩、能落账、能起来 ⇒ 它**不发**任何放弃事件（成功兜底不许与放弃
混在同一个信号面上）。

### 工具重放策略（issue #139）

工具 schema 可以在每个规范 `tools` 定义上声明 `replay: "safe" | "unsafe"`；省略即
`unsafe`，其他取值在启动时被拒绝。该声明是引擎元数据，不会发送给模型。run snapshot
会把解析后的声明持久化到每个 `pendingToolUses` 条目上，因此恢复时使用发起该工具调用
时记录下来的意图。

`replayPolicy` 默认为 `"per-tool-declaration"`，只重放被记录为 `safe` 的条目（issue #833）。选择
`"always-replay"` 则无论声明如何都重放所有条目，保持 #833 之前的续跑行为。unsafe 条目（包括没有
`replay` 字段的旧快照）不会被执行；模型会收到一条 `tool_result`，带
`executionStatus: "interrupted"`、`is_error: true`，外加解释说明以及 run snapshot 中
可用的已捕获输出。引擎发出可选的 `tool_replay_decision_required` 事件，带 run/tool 的
ID 与 `requiresHostDecision: true`。任何后续处置决策归宿主；引擎不会调度或重试该工具。

出厂工具针对这条规则**实际标了什么**，以及宿主切到 `"per-tool-declaration"` 的接线清单，
记在本节末尾的「出厂工具的 replay 标注现状与切换清单（issue #139）」。

**runState 生命周期（store v2 阶段 2-d，issue #1261）。** 快照通道**已删除**：没有 `.state.json`
侧车，没有 `saveRunState` / `loadRunState`，也没有 `markRunState` / `loadRunStateStatus`。durable 的
run-state 事实住在引擎本就拥有的两条只追加通道里 —— **账本**（轮记录 + 折叠通道，续跑由
`deriveRunStateFromLedger` 重算）与 **事件通道**（`appendEvent` / `loadEvents`，装账本重算不出来的
那些：白板、todo、语义槽、两格一次性配额、以及折叠通道那两条降级诊断）。内存里的 run-state 对象、
`runState.rendered`（模型看到的）与 `result.runState`（宿主读面）都不变。终态现在是宿主自己的判断，
从结果派生：`verification.status` → `succeeded` / `unverified_error` / `guard_error`，抛错则
信号 aborted 时 `aborted`、否则 `failed`。`stateVersion` 不再持久化（续跑后从 0 重新计数），因此
比较版本号的宿主语义 provider 在续跑后可能先看到一次 `status=stale`。迁移表见
`docs/host-upgrade-guide-0.42.0_cn.md`

**迁移指引。** 0.42.0 起这四个方法都没了：原先读 `loadRunState(runId)` 拿快照字段、或读
`loadRunStateStatus(runId)` 拿终态的宿主，现在改读账本（`load` / `loadRawRows`）、事件通道
（`loadEvents`），或直接用本次 run 的 `result.runState`。逐字段对照表见
`docs/host-upgrade-guide-0.42.0_cn.md`

**已退役——历史更名与合并（0.33.0 之前）。** `saveCheckpoint` → `saveRunSnapshot`，
`loadLatestCheckpoint` → `loadLatestRunSnapshot`。`appendCheckpoint` **并入
`saveRunSnapshot`**：两者本来就是同一语义的 latest-only 覆盖写，单独保留 "append"
只会误导出"有版本"的错觉。file store 当时将快照写入 `<runId>.snapshot.json`
（原 `<runId>.checkpoint.json`）；新后缀不存在时会回落旧后缀（读取兼容，不做数据迁移）。

0.33.0 之前，库内 store 还提供 `saveCheckpoint` / `appendCheckpoint` /
`loadLatestCheckpoint` 这组废弃别名，引擎也按上面的顺序解析旧方法名。run-snapshot
持久化与这些别名自 0.33.0 起退役；引擎不再调用这些方法。详见
[0.33.0 升级指南](host-upgrade-guide-0.33.0_cn.md)。

**轮记录不再携带 run-state 副本（issue #1261）。** 轮记录上那份 `runState` 副本（issue #843）本是为
快照通道兜底而存在的；通道删除后它一律不再写。原先读它的宿主请改读上面的账本 / 事件通道。golden
夹具里仍留有历史副本，测试侧用一条钉死的「退役键」豁免面剥掉它们 —— 这个写若复活，会以 diff 现形
而不是悄悄通过

`modelConfig` 始终是 resolver 形态的 `ModelConfigProvider`——即便它是随 `assemblyPort`
一起显式提供的覆盖项。plain 配置对象会被拒绝并给出迁移提示。自 #929 起配置工厂
（`createModelConfigResolver` / `createStaticModelConfigProvider`）已从包入口摘掉，宿主自己
提供一个带 `async resolve(slot)` 的对象：读配置（或留在内存里）并返回选中的 slot。

既有的细粒度 `runToolLoop` 选项继续受支持。两种形式同时存在时，先解析 AssemblyPort，
显式提供的细粒度选项覆盖对应的装配值。这样端口留在组合边界上，不包裹也不改动循环的注入
契约。若提供了 `emit`，它作为默认事件 sink；显式 `onEvent` 仍然优先。
`erix-agent/contract-tests` 的 `assemblyPortContract` 锁定这些启动与优先级规则。
装配形态的细粒度入口在第一次 provider 调用前执行同等的 provider、executor、
model-config、session 与 required 持久化 fail-fast 校验。`persistence: "none"`
不要求 TranscriptStore。

库内 `createAssemblyPort` 是参考装配实现，不做任何 I/O。CLI 继续使用它自己的文件型
provider、工具与 transcript 适配器，因此没有宿主需要一次性迁移到该端口。

### 出厂工具的 replay 标注现状与切换清单（issue #139）

上一小节是规则。本小节记录**出厂工具今天实际标了什么**——宿主从包外看不见这个，而它
直接决定切换的代价。现状是：**一个都没标**——在 `src/tools` 与 `bin/tools.js` 里搜这个
字段一无所获，唯一读它的两处是启动校验（`src/loop/assembly-validators.js` 里的 `replayPolicy`）与解析器
（`replayForToolUse`（`src/loop/orchestrator.js`））。

| 工具 | 出厂入口 | 今天标了 `replay` 吗 | `per-tool-declaration` 下的续跑行为 | 副作用类别 |
| --- | --- | --- | --- | --- |
| `readFile` | `erix-agent/tools` | 没标 | 不重放 → interrupted | 无 |
| `glob` | 同上 | 没标 | 不重放 → interrupted | 无 |
| `tree` | 同上 | 没标 | 不重放 → interrupted | 无 |
| `edit` | 同上 | 没标 | 不重放 → interrupted | 写文件 |
| `writeFile` | 同上 | 没标 | 不重放 → interrupted | 写文件 |
| `note_read` | 包根与 `erix-agent/tools` | 没标 | 不重放 → interrupted | 无 |
| `note_list` | 同上 | 没标 | 不重放 → interrupted | 无 |
| `note_take` | 同上 | 没标 | 不重放 → interrupted | 写一条笔记记录 |
| `note_forget` | 同上 | 没标 | 不重放 → interrupted | 作废一条笔记记录 |
| `exec` | CLI 装配层，不是发布的 API 入口（issue #194） | 没标 | 不重放 → interrupted | 任意 |
| `todo_list` | CLI 装配层 | 没标 | 不重放 → interrupted | 无 |
| `todo_add` | CLI 装配层 | 没标 | 不重放 → interrupted | 写按工作目录隔离的 todo 文件 |
| `todo_done` | CLI 装配层 | 没标 | 不重放 → interrupted | 写按工作目录隔离的 todo 文件 |
| `todo_clear` | CLI 装配层 | 没标 | 不重放 → interrupted | 写按工作目录隔离的 todo 文件 |
| 技能包工具（工具名由各包自定） | `erix-agent/tools` | 没标——加载器不添加该字段 | 不重放 → interrupted | 取决于包自带的 executor |
| 从 MCP server 适配出的工具（名 `<server>__<tool>`） | CLI 装配层 | 没标 | 不重放 → interrupted | 取决于底层 server 工具 |

**默认取向：没标就是 `unsafe`，而整支出厂工具队都是没标的。**所以不打标注就打开
`"per-tool-declaration"`，等于把**每一次**续跑的**每一个**挂起调用都当成 unsafe——
连纯读类工具也一样回来一条 `interrupted` 错误结果，与 `exec` 完全同形。引擎不做任何
推断：它不看工具名，不看 executor，也不看 `writeToolNames`（那个引擎内部默认值只喂 judge 的
filesWritten 计数器，`src/loop/orchestrator.js`）。挂起条目里没记录该字段的旧快照
同样按这个方向解析（`docs/host-upgrade-guide-0.14.0.md`）。

**为什么库一个都不标。**重放声明描述的是 **executor**，不是 schema，而这些工厂发出去的
是 schema：`definitions` 数组是普通对象，宿主可以把它路由给自己选的任何 executor（沙箱化
的读、同时写审计行的 edit、只入队的 writeFile）。把 `safe` 烧进库里等于替别人的 executor
作保，所以标注住在拥有 `executeTool` 的那一方——与 ADR-009 把路径边界交给宿主的运行环境
（容器隔离 / exec 策略）、库不暴露边界谓词的分工一致（issue #1051）。在出厂默认落地之前，**标注是宿主侧的活**，上表的副作用类别
列就是那个将来默认值的形状（只读工具默认 safe，其余 unsafe）。技能包是唯一已经可以由
作者自己标的地方：`buildSkillTools`（`src/skills/loader.js`）将每个包的 tool 条目原样透传；
它的校验只要求 `name` 与 `inputSchema`（`validateTools`（`src/skills/loader.js`）），所以包自己标了就会被尊重。MCP 桥接是另一个地方——
库内没有 MCP 层（ADR-005），自己接 server 的宿主拿到的是它自己构造的工具条目，就该逐
server、逐工具决定；CLI 把每个 MCP 工具适配成它自己的 definition + executor，而这些 executor 各自够到远端 server，
带不动一句全量 safe 判定——那里诚实的答案是 `unsafe`。

**切换清单。**

1. **按你真正接上去的 executor 判定，而不是按工具名。**本地普通读是 `safe` 候选；同一个
   名字被代理到远程沙箱、按次计费、或穿过一个审计 sink 写入就不是。把只读工具标 `safe`
   附带一个语义注意：重放发生在之后，结果反映的是重放时刻的世界状态，不是中止时刻的。
2. **给你传进去的 definitions 打标注。**工厂不代打，且每次调用都返回其 schema 的一份全新
   `structuredClone`，所以改返回值是安全的：

   ```js
   import { createFileTools } from "erix-agent/tools";

   const WRITE_TOOLS = new Set(["edit", "writeFile"]);
   const fileTools = createFileTools({ cwd: process.cwd() });
   const tools = fileTools.definitions.map((definition) => ({
     ...definition,
     replay: WRITE_TOOLS.has(definition.name) ? "unsafe" : "safe",
   }));
   if (tools.find((tool) => tool.name === "readFile").replay !== "safe") {
     throw new Error("replay labelling did not survive the factory clone");
   }
   ```

3. **显式选择，并知道它在哪里生效。**`replayPolicy` 默认 `"per-tool-declaration"`。传
   `"always-replay"` 作为 `runToolLoop` 选项，或作为 AssemblyPort `policy` 里的同名
   键（`src/assembly.js` 已列入白名单，`test/contract/assembly-port.test.js:47-53` 断言）。该
   策略**只**在续跑路径上被读取（`guardedMessages`，`src/loop/orchestrator.js`）：`resume: false`，或
   账本里没有挂起的工具调用时，该选项是空的。
4. **让新事件类型过白名单。**若宿主按 `type` 字符串集合过滤 `onEvent`，就**必须**加上
   `tool_replay_decision_required`，否则信号会被静默丢弃而其他一切看起来健康：模型
   反正会收到那条 interrupted 的 `tool_result`，run 照旧往下跑，只剩下宿主那一半——
   知道“欠一个处置决定”——消失。引擎对每个被跳过的挂起调用发**一**条，紧跟在其配对的
   `tool_result` 事件**之前**，载荷为
   `{ type, runId, round, toolUseId, toolName, replay: "unsafe", requiresHostDecision: true,
   partialOutputAvailable }`（`src/loop/orchestrator.js`）。README 里那份事件枚举是
   示意（“including …”）而不是白名单，照拄进 `Set` 的宿主需要重新拄一次。
5. **正确读结果形状。**结果带 `is_error: true` 与 `executionStatus: "interrupted"`。如果
   消息里已经存在该调用 id 的 `tool_result` 块，引擎会**原地重写那个块**
   （`isLowBudget`，`src/loop/orchestrator.js`）而不是追加第二条，所以差量比对消息的宿主必须
   预期一处变更而不是新增。`executionStatus` 会进入 display 投影
   （`toolResultsOf`（`bin/display/projection.js`）），且此后这条 interrupted 结果就是普通的本轮文本：
   只有 `intercepted` 结果被排除在聚合预算计数之外（`createRoundAggregateGate`（`src/loop/aggregate-budget.js`））。
6. **处理部分输出。**`partialOutputAvailable` 说明有没有找到可展示的内容；为 true 时结果
   文本以 `Previously captured partial output:` 段结尾，内容由中止那轮已归档的输出加上
   已经记录过的结果内容去重拼成（`compactionStat`，`src/loop/orchestrator.js`）。
7. **不指望重试，也不指望重新挂起。**被跳过调用的 id **不会**进 `executedToolIds`，引擎
   不调度任何东西，run 带着模型看到的一条错误继续。后续处置——问用户、携带宿主自己的
   指令再续一次、或放弃这次调用——归宿主，而且是一个每个 `toolUseId` 最多只做一次的
   决定。
8. **先把在跑的 run 排干，并校好 store 的保真度。**声明在写快照那一刻被冻结进每个挂起
   条目，所以切换之前写的快照里没有该字段，续跑时一律解析为 unsafe：在跑 run 的每个
   挂起调用（连只读类在内）都会变成一次 interrupted 决定。不把快照未知字段原样带回来的
   store 会丢掉记录下来的意图，解析器于是回落到**当前**的 `tools` 数组
   （`replayForToolUse`（`src/loop/orchestrator.js`））；随包发布的 `transcriptStoreContract` 已经会带回
   一条带 `replay: "unsafe"` 的挂起条目并做深比较（`test/contract/transcript-store.js:276-294`），
   所以能跑过该套件的宿主 store 会保留这个字段（另见「Store 保真要求」）。
9. **知道 fail-fast 在哪。**两个字面量以外的 `replay` 取值，以及未知的 `replayPolicy`，都在
   第一次 provider 调用前抛 `TypeError`（`hasExplicitModelConfigOverride`，`src/loop/orchestrator.js` 与 `:583-587`）——
   写错是启动就碎，不是在续跑路径上默默分错类。
10. **声明对模型与事件流都不可见。**该键从 provider 工具清单里被剔掉
    （`hasReplayDeclarations`，`src/loop/orchestrator.js`），并从续跑路径的 `tool_use` 载荷里被删除
    （`guardedMessages`，`src/loop/orchestrator.js`），所以想展示“这个标了 safe”的宿主只能从自己的
    `tools` 数组里读，不能从事件里读。

**尚未锁定。** 没有任何东西去读工具源码里该标注的存在与否，所以两个方向都可能默默飘：将来出厂侧真标了，
与这一小节必须在同一个 PR 里。

## 模型元数据与预算推导（issue #182）

`modelConfig` 与 `modelMetadata` 是白名单选项名，但它们能携带哪些字段此前契约零字。
其中只有三个字段对引擎自己的预算推算有分量：`contextWindowTokens` 与 `maxOutputTokens`
这一对（必须成对），加上 issue #682 的**显式** `budgetTokens`；其余字段全部流向 provider 请求。
一个都不写的宿主，整个 run 的上下文压缩与单轮聚合输出预算都是关的，引擎侧的信号是下文的
`model_metadata_missing` 事件（`erix` CLI 另外打一行 stderr 告警，见「预算推导」）。

### 探测顺序与槽位选择

| 探测位次 | 候选 | 需要装什么 |
|---|---|---|
| 1 | **已解析的** `modelConfig` | `modelConfig.resolve(session?.modelSlot)` 返回的对象——解析器本身从不被探测 |
| 2 | `modelMetadata` | 只承载元数据；没有其他地方读它 |
| 3 | `model` | `model` 选项对象 |
| 4 | `provider` | provider 对象在构造时拿到 `contextWindowTokens` / `maxOutputTokens` 后，会将其回挂在自身上（`createOpenAIProvider`（`src/providers/openai.js`）如此；宿主自建的 provider 也应如此） |
| 5 | `context` | 压缩上下文选项 |

- 探测按上述固定顺序 duck-type，返回**第一个**携带三个预算字段中任一的候选
  （`modelMetadataFor`（`src/loop/budget.js`），调用点 `notifyModelMetadataMissing`，`src/loop/orchestrator.js`）。
  字段**从不跨候选合并**：slot 里只写 `contextWindowTokens`、`modelMetadata` 里只写
  `maxOutputTokens`，结果是什么预算也推不出来。这一对字段必须写在同一个对象里。
  只带 `budgetTokens` 的候选同样会被找到（issue #682：显式预算不需要窗口）。
- `modelConfig` 必须是解析器（`{ resolve(slot?) }`）。直接把普通配置对象当
  `modelConfig` 传会在启动期抛 `assembly port is missing methods:
  modelConfig.resolve`——因为这个选项名一出现就被当成端口读
  （`persistenceMode`，`src/loop/orchestrator.js`）。被探测的是**解析后的值**，不是解析器。
- 槽位选择是 per-run 的：槽位名经 `session.modelSlot` 传入
  （`persistenceMode`，`src/loop/orchestrator.js`）。**0.27.0 及以前**——但 **0.27.0 从未发布**
  （最后一个已发布版本是 0.26.0，所以宿主真正能装到这套新行为的第一个版本是 0.28.0）——
  两个内置 provider 对不认识的槽位名都回落到 `default` 槽，所以拼错槽位名不会让这个 run 失败。
  **自 0.28.0 起（破坏面，issue #518）** 这条静默回落被取消——「没写槽位」与「槽位写错」是
  两个请求：省略槽位（`undefined` / `null`）仍解析 `default`，而显式给出一个槽位图里没有的名字
  **启动期抛错**，错误点名该槽位并列出可用槽位。宿主写错槽位名，再也不可能拿着另一个模型跑完
  整个 run。
- `createJsonFileModelConfigProvider` 从 JSON 文件读
  `{ "slots": { "<name>": { … } } }`；`createStaticModelConfigProvider` 接内存里的同构形状。
  两者都是**原样**返回 slot，只额外物化一个 `apiKey`
  （`apiKey` → `apiKeyEnv` → `apiKeyFile`，`resolveApiKey`（`src/config/api-key.js`））。
  **自 #929 起这三个已从包根（`.`）摘掉**：模块为 `bin/` 与引擎留在原处，但宿主现在自己
  读这份同构配置（或用 `loadModelSlot` 取 `default` 槽位）。

### 字段契约

| slot 字段 | 单位 | 进 provider 请求 | 驱动预算 / 压缩 | 缺省行为 |
|---|---|---|---|---|
| `contextWindowTokens` | token（正安全整数） | 否 | **是**——预算输入，也决定输出截断上限的尺寸 | 推不出预算 → 压缩与聚合输出预算均关；上限退回 `4096` |
| `maxOutputTokens` | token（≥ 0 的安全整数） | 是，作为 `maxTokens` 缺席时的 `max_tokens` 默认值 | **是**——第二个必需的预算输入 | provider 不写 `max_tokens`；推不出预算 |
| `budgetTokens` | token（正安全整数） | 否 | **是**——**显式**压缩预算（issue #682）：原样使用，**优先于** `computeBudget` 派生 | 没有显式预算 ⇒ 由窗口那一对派生；那一对不齐 ⇒ 压缩保持关闭 |
| `maxTokens` | token | 是——请求 `max_tokens`，优先于 `maxOutputTokens` | **否**，从不参与预算 | 字段省略 |
| `temperature` | 数值 | 是——`temperature` | 否 | 字段省略 |
| `topP` | 数值 | 是——`top_p` | 否 | 字段省略 |
| `thinking`、`reasoning`、`reasoning_effort`、`enable_thinking`、`chat_template_kwargs` | 因协议而异 | 是，原样拷进 payload | 否 | 字段省略；推理模型识别关闭 |
| `model_type`、`supports_reasoning`、`thinking_format` | 因协议而异 | 否，但它们会把端点标为推理模型并打开 stream-usage 探针；回挂在 provider 对象上 | 否 | 探针关闭 |
| `frequency_penalty`、`presence_penalty`、`response_format`、`providerOptions` | 因协议而异 | 是（`providerOptions` 里核心字段是**静默**丢弃的，见 #181） | 否 | 字段省略 |
| `timeoutMs`、`requestTimeoutMs`、`firstByteTimeoutMs`、`streamIdleTimeoutMs`、`streamTotalTimeoutMs`（snake_case 别名同样接受） | ms | 请求 / 流超时 | 否 | 引擎默认值 |
| `endpoint`、`apiKey` / `apiKeyEnv` / `apiKeyFile`、`model` / `model_name`、`protocol` | — | 端点与凭据身份；`protocol` 选的是**宿主自己**要构造哪个工厂——引擎从不按它分发 | 否 | endpoint / key / model 解析后为空时，provider 构造抛 `provider_config`（`validateProviderConfig`（`src/providers/errors.js`）） |

`response_format` 是上表里唯一一行引擎无法替上游作答的字段：它只被原样写进请求体，
端点是否真把它当解码约束执行，是端点自己的能力、不是本包的承诺——见下文
「`response_format` 是透传：引擎不做约束解码（issue #308）」。

run 级旋钮 `config.tuning.maxTokens` / `config.tuning.temperature` / `config.tuning.topP` 会注入
每一次请求，因此**覆盖** slot 里的同名字段 —— `callProvider`（`src/loop/provider-runner.js`）会把它们
注入每一次请求，`buildPayload`（`src/providers/openai.js`） 同理。它们的**扁平**写法已在 0.28.0 退役（见上文 `tuning` 组版本口径）；
被覆盖的 slot 字段是另一张面，一字未动。

**slot 里的未知字段是惰性的，也是安全的——除了现在变成已知字段的预算键。** 内置 provider 原样拷贝 slot
（配置 provider `createJsonFileModelConfigProvider`（`src/config/json-file.js`）与 `createStaticModelConfigProvider`（`src/config/static.js`）—— 留在原处，但自 #929 起不再从包入口导出），两个工厂又只读固定的
参数列表（`createOpenAIProvider`（`src/providers/openai.js`）），
所以认不出的键既上不了线，也不会抛错。这条安全声明只覆盖
**slot 对象**：*顶层* `runToolLoop` 选项写错名仍会抛 `TypeError`（见「`runToolLoop`
选项与工具执行契约」）。**issue #682 为一个键收窄了它：** `budgetTokens`（以及 CLI 的
`compactBudgetTokens`）以前是未知 slot 键——被忽略、惰性——现在是**已知**字段：它被读进预算并被校验
（非正 / 非整数的 `budgetTokens` 在首次请求前抛 `invalid_budget`；CLI 在配置加载期拒掉非法
`compactBudgetTokens`）。谁以前恰好写过同名键，必须删掉它或把它写成一个真预算。

### 预算推导

`budgetTokens = context.budgetTokens ?? carrier.budgetTokens ?? computeBudget({ contextWindowTokens, maxOutputTokens })`，
其中 `computeBudget = contextWindowTokens - maxOutputTokens - max(2000, ceil(窗口 × 0.1))`
（`resolveBudgetTokens`（`src/loop/budget.js`）、`computeBudget`（`src/compact/budget.js`））。
`budgetTokens` 是上下文压缩、单轮聚合输出预算、以及 request-view 预算块的总门。
输出截断上限是另一套推导：先看显式 `outputHygiene.limit`，否则
`clamp(15% × contextWindowTokens, 8192, 100000)`，否则 `4096`
（`persist`，`src/loop/orchestrator.js`）。

**优先级一句话（issue #682）：** CLI 旗标 `--compact-budget` > CLI slot
`slots.default.compactBudgetTokens` > 引擎载体字段 `budgetTokens` > 窗口派生 > **关闭**（既没有窗口
也没有显式预算）。引擎先读 `context.budgetTokens`（CLI 已经把旗标 / slot 的先后解析进这个值，
并把胜出来源作为 `context.budgetSource` 一起带过来），再看载体字段，最后才派生。
**缺窗口不是启动失败：** 压缩保持关闭、run 照常跑；`erix` CLI 打**一行 stderr 告警**
（未配置 `slots.default.contextWindowTokens` ⇒ 不启用自动压缩，并点名两种显式设预算的方式），
子 run 的记录带 `budgetSource`（`flag` / `config` / `derived` / `disabled`）。

| 启动时的条件 | 引擎行为 |
|---|---|
| 五个候选里两个窗口字段都找不到，且没有显式 `budgetTokens` | `budgetTokens` 保持 `undefined`，压缩与聚合输出预算保持关，并且恰好发**一条** `model_metadata_missing` 事件；CLI 另打它那一行 stderr 告警（issue #682：引擎事件不变，CLI 那行是新的） |
| 载体带了 `budgetTokens` | 原样使用、绕开派生；非正 / 非整数值由 `validateBudget` 在首次请求前抛 `invalid_budget` |
| 字段找到了但值非法（非整数、字符串、窗口 ≤ 0、`maxOutputTokens` < 0）或窗口不够大（算出的预算 ≤ 0） | `computeBudget` 在首次 provider 调用前**抛 `invalid_budget`** |
| 宿主自己给了 `context.budgetTokens` | 完全绕开推导——压缩是否启用只看这个值，且无论探测到什么**都不发**事件；非正 / 非整数值由 `validateBudget` 抛 `invalid_budget` |
| 宿主给了 `context.strategy` | 策略被询问时会原样拿到 `budgetTokens`，所以配了策略就能在零元数据下自己门控压缩（`stateAvailability`，`src/loop/orchestrator.js`）；注意内置 sliding-window 策略也是拿这个值去比，`undefined` 时永不触发（`shouldCompact`（`src/compact/sliding-window.js`）） |

两种 `invalid_budget` 都是**运行前**抛错：运行生命周期尚未开始，抛出的错误不带
`termination`、`usage`、`rounds`、`finalText`（边界见「终局载荷（issue #176 / #180）」
里的范围声明）。

### 压缩策略选择（issue #167）

`context.strategy` **只接受策略对象**（语义逐字不变）。名字形态已由 issue #261127-12 删除：曾经的
唯一内置名字 `"fold-llm"`（#898 早已把名字集合收口到机械策略只剩对象形态可达，且引擎内部仍用其中
一个作预算兜底）没了，所以**字符串**——含曾经的 `"fold-llm"`——会在**首次 provider 调用前**抛
`TypeError`（与上面同一种「运行前」抛错形状：不带 `termination`/`usage`/`rounds`/`finalText`）；
空字符串与任何非对象值同样抛错。现在只有一条路径：`resolveCompactionStrategy`
（`src/compact/strategy-resolution.js`，接入点 `src/loop/orchestrator.js`）原样返回注入的对象，而
**不写策略会在 run 启动期一次性解析成引擎内置的 `fold-llm`**——正是宿主自己也能构造出的那个实例，
因此下游 configuredStrategy 通道零改动。这个内置策略也会接上 context 级的 `recoveryHint` 与
`stubFor`；对象形态依旧由宿主自己设在对象上，引擎绝不重写注入的对象——手工
`createFoldLlmStrategy` 但缺 `summarizer` 时，仍按它自己的构造期 `TypeError` 失败。

引擎内置的 `fold-llm` 注入一个复用**本 run 主力 provider** 的默认 summarizer
（`src/compact/provider-summarizer.js`）：每次压缩一次无工具补全，输入是
`SUMMARIZER_PROMPT_GUIDE` + 被折叠消息的确定性序列化 + 被折叠轮次范围。成本与记账属于契约：

- **每次压缩多一次主力模型调用**，输入体量约等于被折叠的老轮次。自 issue #261127-12 起只有
  一种默认、且它**不是**显式选用：不写策略即用内置 `fold-llm`（引擎注入默认 summarizer），
  **折叠不会因不写策略而关闭**。关掉折叠的方式是**不提供预算**——没有 `budgetTokens` 引擎就不触发
  折叠（CLI 侧即不给窗口 / 不给显式预算）。`--compaction` / `slots.default.compaction` 已由 #926
  退役，CLI 只是省略策略，拿到的就是这个内置默认。
- 没有任何一层默认走「零 LLM」策略：`createFoldStatisticalStrategy` 已**从公开面退役**
  （issue #261130-02）——包里不再导出它。宿主若想要确定性的零 LLM 折叠，必须自己**注入策略
  对象**（`capabilities.ports.strategy`）。而自 issue #661 起，`fold-llm` 摘要器失败是**终局
  错误**，绝不降级成机械折叠（失败形状见下一条）。
- 它的 usage 走与其他辅助调用同一的 `addUsage` 路径并入 run 总账（`persist`，`src/loop/orchestrator.js`，
  `trackLatest: false`），并通过 `onUsage` 上报，因此 `result.usage` / `error.usage` 是完整的。这次调用
  **不推 `rounds`**、不参与 stall 检测、也不更新后续压缩判断用的 `latestApiInputTokens` / `latestApiEstimatedTokens`。
- **拿不到本折正文的折叠是终局错误（issue #1289，fail-closed）。** 机械替代物已删 ⇒ 折叠真发生了（`compacted` 且 `foldedRounds > 0`）却拿不到任何本折正文——宿主策略折了轮却不自报 `foldSummary` / `foldedSummaryText`，或自报的正文为空/纯空白——折叠这一步抛出 `KitError("fold_body_missing", …, { retryable: false })`，run 以 `termination.reason === "failed"`、`termination.errorCode === "fold_body_missing"` 收尾（**不是** `unknown`：正是这个码让宿主认出「未自报正文 / 正文为空」并据此分支）。同一个码覆盖两半（没自报、与自报为空）；引擎不再就地拼一份替代物正文顶上。
- **摘要器失败是终局错误（issue #661，破坏性）。** reject / throw / 超时 / 返回空文本时，折叠这一步
  抛出 `KitError("summarizer_failed", …, { retryable: false, cause })`，run 以
  `termination.reason === "failed"`、`termination.errorCode === "summarizer_failed"` 收尾。异常本身带三个
  事实：`details.kind`（`timeout` / `context_window_exceeded` / `empty_summary` / `error`）、`errorCode`
  （根因自己的 `code`，没有就是 `"unknown"`——与 `persistence_failed` 同一条规则）、`unpersisted`
  （#109 的账单：异常路径不返回 result，账单只能随异常走）。异常还带着这**一整份预算账**（issue #1074；
  下面每个键都是可选的——没有那个事实就没有那个键）：只要整折有死线，内置折叠抛出的**每一条**
  `summarizer_failed` 都带 `budgetMs` 与 `spentMs`（`spentMs` 从整折死线建立那一刻算到失败那一刻，
  **含**超窗重试烧掉的时间）；`timeoutMs` 是**这一发实际生效**的超时（`min(perCall, 实例上限)` /
  `perCall ?? 实例默认` 归一化**之后**的值，不是从报错文案里抓出来的数），`perCallTimeoutMs` 是调用方
  按剩余预算传下去的那个值，`instanceTimeoutMs` 是实例默认或宿主显式配的上限。后三个**不是同一种事实**：
  `timeoutMs` 与 `instanceTimeoutMs` **只有内置摘要器会戳**，宿主自带的 summarizer 不戳 ⇒ 这两个键
  就是缺席；`perCallTimeoutMs` 不同——只要整折有死线，引擎**总会**记下它发出去的值，即使什么都没
  戳回来，这个键也还在。所以宿主**不得**把 `perCallTimeoutMs` 当生效值读：`timeoutMs` 缺席的意思是
  「生效值未知」，**不是**「它等于 `perCallTimeoutMs`」。第五个记账事实是 `details.failFast`（issue #1138）：**只有**内置分块折叠**提前收手**时它才存在且为 `true`——至少完成一发之后，剩余死线小于「剩余块数 × 已观测平均单发耗时」，于是折叠主动放弃、不把死线一块一块烧完。死线**真的**用尽时它**缺席**（`remainingMs <= 0`，含某一发无视 `timeoutMs`、过了死线才返回那种），其他 `kind` 同样不带它；两种情况的归因完全一致（`summarizer_timeout` 一律呈现为 `details.kind: "timeout"`、`retryable: false` 的 `summarizer_failed`），提前失败那一折同样什么都不应用。两个名字、两层含义：`termination.errorCode` 就是
  `error.code` 原样——在 compaction 这一族里它是**包装码**（`summarizer_failed`），而在 `rate_limited`
  这类未被包装的错误上它**就是**根因码；`error.errorCode` 则始终是根因自己的 `code`（如
  `summarizer_timeout`），所以两者同值是**合法状态**，不是重复写。引擎**不**改写宿主策略抛上来的错误对象：
  账单挂在本 run 新建的终局错误载体上（同原型 ⇒ 来者是 `KitError` 时 `instanceof` 仍成立；`code` /
  `message` / `details` / `cause` 与来者一致），宿主自己那个对象一个字段都不动——跨折叠复用同一个
  `Error` 实例，也就不会把上一次的陈旧账单串到下一次。唯一保留的自动重试是**超窗缩输入**
  （`context_window_exceeded` ⇒ 带更短输入重试一次）；重试仍失败 ⇒ 同一个错误，`details.kind` 仍是
  `context_window_exceeded`。失败那一折**什么都不应用**：没有 `record.foldedFacts`、没有
  `compactionStats` 那一条、没有 `type: "compaction"` 事件、不推折叠水位线、也不给下一次折叠留
  「上一份摘要」。`[fold-llm 摘要失败…]` 那条标记已删——那个形状不再存在。
- **内存面上的错误对象与盘上的 run state 是两个面，不许混（issue #1081）。** 因为载体保留了抛出错误
  自己的属性描述符，**宿主自带**策略挂在自己错误上的 `details` 也会跟着出现在抛出的终局错误上：引擎既不
  改写它，也不为它的形状背书——它完全可能装 JSON 装不下的东西（`Map` / `bigint` / 函数 / 循环引用）。
  这是**内存面**，而**宿主自造的 `details` 一个字节都不投到盘上**——引擎只把**自己**的事实投下去。
  **盘面**（#1081，已实现）：失败终局会以一次 best-effort 的**补写**，往 `<runId>.state.json` 的
  `deterministic.termination` 加三个键，每个键**只在有那个事实时**才出现（绝不写 `null` / `false` 顶替）：
  `errorCode` = `error.code`，与抛出的 `termination.errorCode` 同口径（0.36.0 那段措辞不变）；
  `rootErrorCode` = `error.errorCode`，**只在它是非空字符串时**才出现（`"unknown"` 是合法值），根因没带码就没有这个键；
  `details` **只含引擎自有的白名单键**——`kind` / `droppedMessages` / `droppedRounds` / `attempts` /
  `budgetExhausted` / `budgetMs` / `spentMs` / `timeoutMs` / `perCallTimeoutMs` / `instanceTimeoutMs` /
  `round` / `seq` / `tokens` / `bytes` / `transactionSize` / `oversized` / `maxChunkBytes` /
  `maxChunkTokens` / `chunkIndex` / `calls` / `deadlineMs` / `remainingMs`——每个值必须是有限
  number / string / boolean，其余（`Map` / `bigint` / 函数 / 对象 / 数组）逐键跳过，过滤后一个不剩就没有
  `details` 这个键。宿主的 `details` **不转发**——引擎不为它的形状与真伪背书，而光靠白名单挡不住：
  投影还要求这个错误是**引擎自己构造**的（`detailsOwnedByEngine`），所以宿主的错误即使恰好带了白名单
  键名（`kind` / `budgetMs` …），一个字节也不会落盘。三条纪律：这三个键**只在
  `termination.reason === "failed"` 时**出现（成功与 `aborted` 仍只有 `{reason}`）；enrichment 是
  **best-effort**（补写失败只静默丢弃，绝不改终局——一次 `failed` 不会因此变成 `persistence_failed`）；
  状态可能是**中间态**——被杀在早写（只带 `{reason}`）与补写之间的 run，`termination.errorCode` **缺席**，
  缺席的意思是「这次写盘没赶上」，**从来不是**「这次失败没有根因」。宿主需要宿主自造的 `details` 活到
  进程退出之后，仍得自己记抛出的那个错误；run state 不是那本账。resume 之后新快照会**从头重建**
  `termination` 为 `{reason}`（`createDeterministicRunState`），于是上一轮的 enrichment 绝不串进新 run 的盘上形状。
- **一个事务超过分块上界是终局 `fold_chunk_oversized`（issue #261201-02）。** 分块滚动折叠按**事务边界**切待折 payload：一个事务 = 一条含 `tool_use` 的消息 + 紧随其后、携带其配对 `tool_result`（按 `tool_use_id` 配对）的那些消息，于是 `tool_use` 永远不会与它的结果被切开；其余消息各自成一个单消息事务。当**单个事务（含单条超大消息）本身就超过分块上界**时，折叠现在**会切它的内部**（只要正文是文本，issue #1149）：单条纯文本消息按码点再切；携带 `tool_result` 的消息**逐块**切——每一片仍是**合法的** `tool_result` 块（`tool_use_id` 与 `is_error` 原样保留，空正文也算一块、单独成片，绝不静默丢），正文是该块文本里一段连续区间，片上带 `partRange: {from, to}` 声明「我只是这条结果的一部分」，摘要器据此知道这是局部、并按同一个 id 把片归并回去。仍然切不动的才抛 `KitError("fold_chunk_oversized", …, { retryable: false })`：含 `tool_use` 的 opener 自身超界（多消息事务**整体**失败，绝不半应用）、含不可文本化的块（`image` / 未知块）、或上界小到连一个码点（或一个空正文块）都放不下。`error.details` 带 `round` / `seq` / `tokens`（外加 `bytes`、实际生效的 `maxChunkBytes` / `maxChunkTokens`，以及 `transactionSize`——那个越界事务含多少条消息），自 issue #1149 起还带 `reason`（`multi-message-transaction` / `non-text-block` / `atom-exceeds-bound`）与 `items[]`（**每个**超限事务一项，各含 `round` / `seq` / `tokens` / `bytes` / `transactionSize` / `reason`）；旧字段一个不删、不改名。run 以 `termination.reason === "failed"`、`termination.errorCode === "fold_chunk_oversized"` 收尾（引擎**不**把它裹成 `summarizer_failed`：摘要器一次都没调过，裹上会谎报「摘要器挂了」）。这是**故意**的失败，不是降级：悄悄丢掉那个超界事务会让摘要看起来完整但内容残缺——正是分块滚动折叠要治的那个「静默丢消息」。与超窗那条路一样，失败那一折什么都不应用（没有 `foldedFacts`、没有 `compactionStats` 那一条、没有 `type: "compaction"` 事件、不推水位线）。
  分块滚动折叠按**事务边界**切待折 payload：一个事务 = 一条携带 `tool_use` 的消息 + 紧随其后、
  携带其配对 `tool_result` 的那些消息（按 `tool_use_id` 配对），因此 `tool_use` 永远不会和它的
  结果分开；其余消息各自成单消息事务。当**一个事务——包括单条超大消息——自身**超过块上界时，
  这一刀现在**会切它内部**（issue #1149）：单条纯文本消息按码点再切；携带 `tool_result` 的消息
  **逐块**切——每一片仍是**合法的** `tool_result` 块（`tool_use_id` 与 `is_error` 原样保留，空正文
  也算一块并单独成片，绝不静默丢），正文是该块文本里一段连续区间，片上带 `partRange: {from, to}`
  声明「我只是这条结果的这一段」，摘要器据此知道这是局部、并按同一个 id 把片归并回去。仍然切不动
  的才抛 `KitError("fold_chunk_oversized", …, { retryable: false })`：含 `tool_use` 的 opener 自身
  超界（多消息事务**整体**失败，绝不半应用）、含不可文本化的块（`image` / 未知块）、或上界小到连
  一个码点（或一个空正文块）都放不下。`error.details` 带 `round` / `seq` / `tokens`（另有 `bytes`
  （生效的 `maxChunkBytes` / `maxChunkTokens`）与 `transactionSize`（该事务的消息条数）），自
  issue #1149 起还带 `reason`（`multi-message-transaction` / `non-text-block` /
  `atom-exceeds-bound`）与 `items[]`（**每个**超限事务一项，各含 `round` / `seq` / `tokens` /
  `bytes` / `transactionSize` / `reason`）；旧字段一个不删、不改名。run 以
  `termination.reason === "failed"`、`termination.errorCode === "fold_chunk_oversized"` 收尾
  （引擎**不**把它包成 `summarizer_failed`：那会误报「摘要器坏了」，而这一次摘要器根本没被调用）。
  这是**故意**的失败，不是降级：悄悄丢掉那个超限事务会让摘要看起来完整、实际内容缺失——
  正是分块滚动折叠要消灭的那种静默丢失。与超窗那条路径一样，这次失败的折叠**什么都不落地**
  （落地口径见上一条，不再重复列举）。
- 宿主的三种处置。契约只列选项，**不**声称任何宿主已经选了哪一种（当前没有活跃宿主可问）：
  1. **拿异常自行决定** —— `termination.errorCode === "summarizer_failed"` 加 `details.kind` 就是全部分类：
     重跑任务、换模型、或者把它显式暴露给人；
  2. **续跑** —— 在同一个 run 上打开 `config.run` 里的续跑开关，从 transcript 接着跑；失败那一折
     什么都没写，所以既不重放也不漏放。这一次的摘要器必须是好的，否则同一折会再失败一次；
  3. **自己注入一个零 LLM 的策略对象** —— 确定性、不会这样失败。引擎自带的机械策略已从公开面
     退役（issue #261130-02），所以这件事现在由宿主提供，不再是内置兜底。
- 自己注入策略对象仍是覆盖通道（比如把 summarizer 接成便宜模型）。该形态下引擎**不**为摘要记账——由宿主自己算。

### 装配自检断言点

`model_metadata_missing`（`{type, runId, detail}`，每个 run 最多一条）就是宿主对自己
装配的断言点：指望压缩生效的宿主断言它**不出现**；故意不压缩的宿主断言它恰好出现一次。
`detail` 还报出实际解析到的输出上限，所以同一个断言也能接住「我的窗口没参与输出截断上限的计算」。
断言请在**启动之前**做，或者在装配后用 `signal.abort()`：这个启动期事件上 `onEvent` 抛错
不再是「拒掉 run」的机制，而是经 `onObserverError` 上报后 run 继续
（`reportObserverError`，`src/loop/orchestrator.js`；见「观察者回调抛错（issue #173）」）。

### 多模型槽位装配示例（issue #182）

一份模型目录、一个模型一个 slot、每个 run 选一个 slot。把请求参数与预算元数据
放在一起，才能让 temperature、`max_tokens`、思考档位跟着被选中的模型走，而不是
被钉在整个进程上：

```json
{
  "slots": {
    "default": {
      "protocol": "openai",
      "endpoint": "https://gateway.example/v1",
      "apiKeyEnv": "GATEWAY_KEY",
      "model": "big-model",
      "contextWindowTokens": 200000,
      "maxOutputTokens": 8192,
      "maxTokens": 2048,
      "temperature": 0.2,
      "reasoning_effort": "low"
    },
    "triage": {
      "protocol": "openai",
      "endpoint": "https://gateway.example/v1",
      "apiKeyEnv": "GATEWAY_KEY",
      "model": "small-model",
      "contextWindowTokens": 32768,
      "maxOutputTokens": 4096,
      "maxTokens": 1024,
      "temperature": 0
    }
  }
}
```

```js
import { createOpenAIProvider, runToolLoop } from "erix-agent";
import { readFile } from "node:fs/promises";

// #929 把 JSON-file 配置 provider 从包入口摘掉了：宿主自己读那个文件，并把同样的
// `modelConfig.resolve(slot)` 契约交给循环。
const modelConfig = {
  async resolve(name) {
    const { slots } = JSON.parse(await readFile(configPath, "utf8"));
    const entry = slots[name ?? "default"];
    return entry?.apiKey === undefined && entry?.apiKeyEnv !== undefined
      ? { ...entry, apiKey: process.env[entry.apiKeyEnv] }
      : entry;
  },
};

// per-run 的槽位选择跟着 run 走，不跟着进程走。
// 省略槽位 ⇒ 解析 "default" 槽；显式给出不认识的名字 ⇒ 启动期抛
//（自 0.28.0 起；0.27.0 及以前是静默回落 "default"——但 **0.27.0 从未发布**，最后一个已发布
// 版本是 0.26.0，所以宿主真正能装到这套新行为的第一个版本是 0.28.0，issue #518）。
const modelSlot = run.triage ? "triage" : undefined;
const slot = await modelConfig.resolve(modelSlot);

// 启动前的预检：现在在回调里抛错只会得到上报（issue #173），所以「没元数据就
// 不要启动」这个决定必须在 run 存在之前做。
if (slot.contextWindowTokens === undefined || slot.maxOutputTokens === undefined) {
  throw new Error("slot carries no window metadata: compaction is off for this run");
}

const events = [];
const controller = new AbortController();
const result = await runToolLoop({
  provider: createOpenAIProvider(slot),  // 请求参数：model / max_tokens / temperature 均来自 slot
  modelConfig,                           // 预算元数据：经 session.modelSlot 重新解析
  session: { id: run.id, modelSlot },
  // 种子消息与持久化模式的规位家（扁平 `initialUserMessage` / `persistence` 自 0.28.0 起退役，
  // 见下文「扁平写法的版本口径」）。**同一个** `config` 容器——写第二个会静默盖掉第一个。
  // `maxRounds` 的扁平写法同样自 0.28.0 起退役（家 `config.run.maxRounds`）。
  config: {
    input: { initialUserMessage: run.prompt },
    run: { persistence: "none", maxRounds: 8 },
  },
  executeTool,
  signal: controller.signal,
  onEvent: (event) => {
    events.push(event.type);
    // 装配之后仍可用的逃生口：回调终结 run 只能靠 abort 信号，绝不能靠抛错（issue #173）。
    if (event.type === "model_metadata_missing") controller.abort();
  },
});

result.termination.reason; // "end_turn"——真正证明预算被推导出来的是上面那个启动前预检
```

引擎不会在 run 中途换模型：宿主用自己选的 slot 构造 provider，循环只是重新读一次
slot 拿预算元数据。一个确实需要换模型的 run 应当结束，随后换一个
`session.modelSlot` 开新 run。

## 多轮续跑契约（issue #97）

要用新的用户消息继续一个既有 run，宿主需**预写入一个用户轮**到 transcript store，
然后以 `resume: true` 调用 `runToolLoop`。当且仅当 `resume: true` 与提供的 `store`、
`runId` 同时成立时（即 `restoreResume`（`src/loop/resume-manager.js`）的条件分支），引擎会从
`store.load(runId)` 重建消息状态，并**忽略 `initialMessages` 与 `initialUserMessage`**
——宿主提供的用户消息只能通过预写记录到达模型，绝不通过这两个选项。resume 而缺少
`store` 或 `runId` 属于未支持的调用：此时初始消息选项不会被覆盖。

正确的预写 `RoundRecord` 必须满足：

- **形状：** `{ round, messages: [{ role: "user", content: [{ type: "text",
  text }] }], dedupKey, roundKey, ts }`，`ts` 为 ISO-8601 字符串
  （`new Date().toISOString()`）。预写行**不得**带 `kind` / `seq`——这两个字段是
  引擎逐条消息行的标记（`kind: "message"` + 安全整数 `seq`）；带上它们的行会被
  恢复侧的 `restoreResume`（`src/loop/resume-manager.js`）判成引擎行并算进**崩溃
  现场**（补跑结果因此排到它之后、`tool_use` 与 `tool_result` 不再相邻 ⇒
  `invalid_messages`）。
- **round：** 复用 `load` 结果中的现有最大 round（`Math.max(0, ...rounds)`，空
  store 为 `0`）。引擎从该最大 round 续起并把自身记录落在更后的 round；预写不得推
  进它。空 `load` 结果是种子路径：在 round `0` 预写该轮；内置 CLI 则在没有既有记录
  时不带 `resume` 地传 `initialMessages`/`initialUserMessage`，对引擎而言等价。
- **dedupKey：** 命名空间为 `"<key>:input:<suffix>"`，每轮唯一。`appendUserTurn` 可能先追写的
  那条结清行（issue #765）用 `"<key>:settle:<round>:<tool_use id 排序后用 + 连接>"`——只由账本
  推出，不含时间戳也不含 `messageId`，所以崩溃重跑与宿主重试只结清一次，两条读路径写的行逐字相同。
  结清桩块上带着**从已落盘的 `tool_use` 搬来的 `erix.toolCallKey`**（真机 e2e C2）：桩是给**同一次**
  逻辑调用结的账，所以它搬运那个已落盘的值、不自分配；块上本来没 key（旧档）⇒ 桩上**连 `erix` 键都
  不写**，与改前形状逐字相同。
  引擎自身行写在
  `"<runId>:engine:round:<n>"`、`"…:engine:round:0:seed"`（种子行）、`"…:msg:<round>:<seq>"`
  （**一条消息一行，每轮可多行**——见「档案行形状」一节）、`"…:resume"`、`"…:control:<slot>"`
  与事实行 `"…:fold:<fp>"` / `"…:ttl:<fp>"`（见下一条）下，
  宿主 `:input:` 键永不与引擎行碰撞。
- **引擎控制行（issue #326）：** 引擎在当前轮记录**已经落盘之后**注入给模型的文本——judge 评审意见
  nudge、扩轮续跑提示、finalGuard revise 意见、强制收尾指令及其终稿 assistant——在**产生的那一刻**
  入账，写成引擎命名空间的一行，键为 `"<runId>:engine:round:<n>:control:<slot>"`（`slot` ∈
  `judge-nudge` / `extend` / `guard-revise` / `forced-final`）。这一行就是普通 `RoundRecord`，
  `messages` 里是带 `meta.source`（#323 标记）的普通消息：**没有新增 record kind，也没有新增消息字段**。
  于是宿主看到的行数会多于轮数——按轮渲染的投影必须以 `round` 为键并按 `dedupKey` 去重；只展示
  用户/assistant 正文的 UI 继续按现有做法跳过 `meta.source === "judge-control"` 即可。同一槽位重放
  幂等：崩溃重跑不会多出行，且这一行的 `ts` 漂移不会把重放判成 payload 冲突（#326 去重规则）。
  修之前这类文本是「模型见过、`load()` 里没有」，进程重启后引擎对自己说过什么零档案。
  - **judge 的「方向提示」故意不是上面那类行。** `pendingDirectionHints`
    （`src/loop/run-snapshot-executor.js`，文案出自 `directionHintText`
    （`src/loop/reflection.js`））被 flush 成一条独立 `user` 消息的时机，在本轮自己的
    `appendRound` **之前**（flush 点在工具块里，而轮记录是在同一次迭代的圈底写的），
    所以它的正文是由轮记录本身带走的——resume 路径上则是由 `"…:resume"` 那一行带走，
    轮号取自账本推导的 `runLoopState`（`src/loop/orchestrator.js`）。于是
    `load()` 里恰好只有一份，`restoreResume`（`src/loop/resume-manager.js`）也只重建
    一份。给方向提示再补一条 `:control:` 行会把同一份正文存两遍，并让 `restoreResume`
    把它给模型喂两遍——宿主**不要**指望上面那个 slot 清单里有 `direction-hint`，
    只按 `dedupKey` 认引擎文本的投影会在普通轮键下找到它。守卫在
    `test/loop-persist-engine-text.test.js`，中英两道。
- **幂等性：** store 按 `dedupKey`（回落 `roundKey`，两者都缺时回落 store 自造的
  `<runId>:round:<n>`）去重，崩溃重跑的判定依据是 `dedupKey`：同 `dedupKey` **且
  payload 未变**的重复 append 是 no-op，因此稳定的 `dedupKey`（由宿主消息 id 推
  导）使预写可安全重复。这个保证是**顺序重跑**语义——崩溃重跑或按 `dedupKey` 的
  顺序重试。同一 key 的并发追加不在保证范围内：宿主应按 key 串行发起
  追加（或在接收事务内发起）。`appendRound` 的解析值不在契约里（内置实现解析为
  `undefined`）；要拿既有记录请用 `load`，或取 `appendUserTurn` 回传的 `record` 字段。
- **时机：** 在接受用户消息的事务内持久化该轮（当宿主决定该轮属于本 run 时），
  而不是懒到 worker 接手之后再写——否则接受与预写之间崩溃会丢失或重复该轮。

### 恢复运行会被告知「这是复活赛」（issue #404）

续跑**不是**一段连续会话：两段之间进程死过一次，于是有些 `tool_use` 根本没有结果，引擎不得不在下一次
请求之前替它补跑或标注。issue #404 之前模型对此一无所知——它把引擎补跑出来的结果当成自己上一次调用的
输出，或者重发一遍有副作用的调用（`git commit`、`npm publish`、HTTP `POST`、覆盖写、建 PR），而第一次
可能已经落地了。

当且仅当 `resume: true` 配上真的产出过账本的 `store` 与 `runId` 时，`restoreResume`
（`src/loop/resume-manager.js`）会规划**一条**引擎控制消息，由主循环在恢复出来的上下文**之后**（补跑结果
之后）、第一次请求**之前**注入。正文四行，每一件事实在账本里都已经存在：

| 那一行说的是 | 事实来源 |
| --- | --- |
| 这是恢复运行、上一段停在第 N 轮、停机原因（账本里有才说） | `runLoopState.rounds` 与 `deterministic.termination.reason`（`src/run-state.js`） |
| 崩溃时哪些 `tool_use` 没有结果（`id` + 工具名 + 参数摘要） | `pendingTrailingToolUses`（`src/messages/rounds.js`），在补跑**之前**读 |
| 账本记过写过哪些文件 / 最近调过哪些工具 | `deterministic.filesWritten` 与 governor 的时间线 |
| 动手前先勘验、别直接重发有副作用的调用 | 固定文案 |

宿主能观察到什么、不能推出什么：

- **它是 `messages` 里的一条消息。** 形状 `{ role: "user", content: [{ type: "text", text }], meta:
  { source: "judge-control" } }`——#323 的 marker，于是 judge 输入照旧跳过它，而主模型读得到。
  它**不是**新的 payload 键，`finalGuard` payload 里也一个字节都没加。
- **它按既有的 `:control:` 行入账**，`dedupKey` 是 `<runId>:engine:round:<n>:control:resume-notice:<fp>`
  （`<fp>` 是正文指纹）。同一份事实 ⇒ 同 key ⇒ 崩溃重跑不写第二行、本次恢复也不再注入第二份；事实变了
  （例如上一次崩溃把 `termination` 记成了 `failed`）⇒ 换 key ⇒ 多一行，旧那条仍留在上下文里。
  所以按轮数行的宿主在恢复的 run 上看到的是**行数比轮数多**，与 judge nudge / 扩轮 / 强制收尾那几行同一个口径。
- **`messages` 会多一条。** 恢复的第一次请求比崩溃时的账本多一条消息（账本多一行 `:control:`）；
  轮号记账、`result.messages`、输入 token 计数都包含它。首次（非 resume）运行一个字节都不变。
- **它不是验收机制。** 它是给模型的忠告，不是闸门：验收仍看 `finalGuard` / 交付物判据，一个 guard 判
  `accept` 的恢复 run 就是 `verified`，与模型有没有照告示去做无关。引擎无法让模型一定去勘验——所以
  有副作用的工具**仍然应该由宿主自己加幂等键**（键 / 锁 / 去重表）。见升级指南的「没变的」那一节。
- **它一般不会被折掉。** 告示是最新的一轮，而按预算比例折叠**永远至少保留一轮**（最新一轮永不被切
  开——见 `computeKeepWindow`，issue 261201-06），所以它留在保留窗口内，而不是被折进摘要。
  **折叠深度由单一预算旋钮决定——`keepRatio`（issue 261201-06）。** `k`（`config.folding.context.keepRatio`，
  **默认 0.5**，宿主可调）是折叠后**保留的原始轮**最多可占**可用预算 `B`** 的比例；`B` = 上下文窗口
  **减去 `max(2000, 窗口 10%)` 的安全余量**。`selectFoldedRounds`（`src/compact/helpers.js`）从**最老**一轮
  开始折，停手看两条：主条件是保留的原始轮已到 `k × B` 及以下；兜底条件是**总量**（保留轮 + 折叠摘要
  开销）仍超过 `budgetTokens` 时**不许停**——所以折叠既不会悄悄低于预算，也不会把单独超大的最新一轮
  丢掉（交给轮内切片 / enforce-size 安全层）。**非法 `keepRatio`**（≤ 0、> 1、`NaN`、非有限、非数字）
  **启动即拒**，`KitError` 的 `code` 是 `invalid_keep_ratio`、`retryable: false`——既不夹紧也不悄悄回落
  默认值（谁给参数谁负责）。原来的 `FOLD_TARGET_RATIO`（0.65）停手线与 `MIN_KEEP_ROUNDS`（5）硬下限
  **都已退役**：现在只有一条公式（`keepBudget = k × B`），LLM 策略与两个机械策略共用。
  **`keepRounds` 现在是 opt-in（issue 261201-06）。** 宿主**没**设 `folding.context.keepRounds` 时，引擎
  **不再注入默认值**（旧的硬编码 `?? 6` 让所有策略都走 `"explicit"` 路径、比例路径根本不可达）；策略
  改用 `keepRatio`。宿主**设了**它就是**保留下限**——最近 `keepRounds` 轮永不折，且**优先于 `keepRatio`**
  （点轮数的宿主拿到轮数）。上下文超过预算 2 倍时，引擎仍会把**显式配置**的 `keepRounds` 收紧到最多 2。
  **声明的摘要开销是「同步可达的上界」，而且是故意保守的（issue #895）。** 选择器必须在摘要**还不存在**时
  就知道它的开销，所以只能用同步算得出来的那部分：TTL 收来的 stub 与**字面量**形态的 `recoveryHint`。
  而生产路径随后会跑两个异步解析器——`resolveFoldStubs`（会调宿主的 `stubFor`）与 `resolveFoldRecoveryHint`
  （会解析函数形态）——所以宿主只要给了**其中任何一个**，真实摘要就**大于**声明的上界。于是选择器会比精确的
  `k × B` **略早**停手，落点落在目标**之上**。这个方向是安全的（不丢内容，下一轮还会继续折），
  而且这是**被接受的边界、不是漏做**：另一种做法是折完再测一遍的两段式，为这两个钩子付出第二次选择循环的代价。
  **折叠深度按预算比例，不按轮数（issue #873 / 261201-06）：** `selectFoldedRounds`（`src/compact/helpers.js`）
  从**最老**一轮开始逐轮加入，一旦保留的**原始轮**降到 `keepRatio`（默认 0.5）× `budgetTokens` 及以下就停；
  工作集地板与进度保证仍可覆盖它。`keepRounds` 是**保留下限**（最近 `keepRounds` 轮永不折，**没有** 5 的
  地板了），**不是**「折到只剩 N 轮」的目标。轮数不超过下限时一轮都不折，交给 enforce-size 安全层。只有
  `budgetTokens` 缺席或不是正的有限值时才退回保留轮数口径（逐字沿用旧行为），那里 `keepRounds: 0` 仍折到 0。

### 同 key 异 payload 的冲突（issue #326）

一次 `appendRound` 命中已存在的 key 时，**只有 payload 就是那条记录**才是 no-op。
同 key 带不同 payload 是错误：既不静默覆盖，也不静默丢弃。issue #326 之前内置 store
默默接受这种情形——第二次的 payload 被丢掉，引擎与宿主都拿不到任何信号——于是「续接轮
被去重掉了」或「同一消息 id 换了正文」这类事实永远观察不到。现在两个内置 store 以完全
相同的方式拒绝它（判据只有一份实现：`src/store/transcript-dedup.js`，两个 store 不
可能各自漂）：

- 抛出的错误带稳定 `code`：`dedup_payload_conflict`，宿主不需要 `instanceof` 也能
  分流。消息里点名 `runId`、key、两份 payload 指纹（`sha256:<24 hex>`），以及顶层
  差异字段名；同样的值也作为属性挂出（`key`、`existingFingerprint`、
  `incomingFingerprint`、`differingFields`）。
- 拒绝是惰性的：既有记录字节不动，也不落新行。之后拿原 payload 重放仍幂等。
- 依赖旧行为（同 key 异 payload、第二次写被静默忽略）的宿主现在会看到这个错误。
  `runToolLoop` 把抛错的 store 当作持久化失败（重试耗尽后 `persistence_failed`），
  于是原本静默的丢失会变成显式的 run 失败，而不是一份悄悄少了一行的 transcript。

「同 payload」指的是文档化的摘要，不是逐字节相等：对记录的规范化 JSON 取 `sha256`——
对象键逐层排序（字段顺序不是语义）、数组保序（消息顺序**是**语义）、`undefined`/函数/
symbol 成员按 `JSON.stringify` 的同样取舍丢掉——最后这一条正是「内存里的活对象」与
「JSONL 读回来的同一行」能得到同一指纹的前提。先剥掉四个**顶层**字段，因为它们是信封
不是 payload：`dedupKey` 与 `roundKey`（它们就是刚匹配上的那个 key），加上 `round` 与
`ts`（`appendUserTurn` 的 `round` 取 store 现有最大 round、`ts` 取 `new Date()`，所以
同一稳定 `dedupKey` 崩溃重跑时这两个必然漂）。把这种漂移当成冲突会把上面承诺的「预写
可安全重复」变成抛错，而两个误判方向不对称：**误判成冲突比漏判更糟**。所以排除表就只
有这四个名字，嵌套的 `ts` 算内容，其余一律算 payload：`messages`、`response`、
`foldedPayload`、`usage`、`runState`，以及宿主自有的未知字段。

### 行的 `round` 必须是安全整数（issue #811）

所有能把一行交进账本的入口，在写**之前**校验它的 `round`：两个内置 store 的
`appendRound(runId, record)` 与 `appendRecoveryRow(runId, record)`，以及 `appendUserTurn` 里那条结清
路径（结清行的 `dedupKey` 与 `seq` 都由那个轮号派生）。值不是安全整数——驱动把 `int8` 列返回成
JS 字符串、`2.5`、`null`，或者压根没这个键——抛 `TypeError`：

- 异常类型是契约的一部分，不是风格：宿主只把 `TypeError` 映射成 4xx，其它异常一律 5xx，而轮号
  错了是**调用方的错**。
- 消息点名：哪个入口（`appendRound` / `appendRecoveryRow` / `appendUserTurn`）、拒的是哪一行（它的
  `dedupKey`/`roundKey`）、收到的**值与类型**（`received "2" (string)`、`received null`、
  `received undefined (the row carries no `round` key at all)`）。
- 拒绝是惰性的：不建目录、不建文件、不落行，也不动 run-state。
- 读侧的宽容不变（issue #729）：已经含那种行的账本仍完整读回。退出的只有**轮号**——折叠不再把
  那一行的消息挂到一个造出来的 `round: 0` 上，于是由轮号推出来的东西（崩溃边界、续跑锚点、
  轮号表）保持诚实，而不是跟着错。

### load 返回顺序

`load(runId)` 必须按持久化追加顺序返回全部记录；尤其是同一 `round` 的多条记录必须保留
追加顺序（先追加的先返回）。SQL 类 store 应按持久化追加序号排序，或按持久化插入时间加
唯一次级键排序。例如，当 round 按追加顺序单调递增时，可用
`ORDER BY round_no, append_seq`，其中 `append_seq` 是单调递增的持久化列或持久化主键的一
部分。排序必须保证整个结果集都与追加顺序一致；不得依赖查询执行计划、主键扫描巧合或
`filesort` 的偶然结果。

`src/loop/resume-manager.js` 按 `load()` 返回顺序重建状态，且不对记录二次排序。受顺序
影响的不只是 `messages`，还包括 governor history（`src/loop/resume-manager.js` 里的
 `ctx.governorState` 重建）、供
 `taskBriefSource` 使用的 round 0 seed 消息（喂给 `ctx.taskBriefSource` 的 `seedRecords` / `seedMessages` 过滤，均在
 `src/loop/resume-manager.js`），以及对顺序敏感的补跑结果插入（把恢复出的结果插到其
 assistant 行旁）与按 `dedupKey`/形状的引擎-宿主归属判别（`insertRecoveredToolResult` /
 `hasHostPreWriteShape`，均在 `src/loop/resume-manager.js`）。典型平局是上一段引擎轮处于 `round=max`，预写 user
行也处于同一 round——因为 `appendUserTurn` 刻意复用最大 round。若这两行顺序反转，新用户
消息就会排在上一段引擎轮之前，改变消息序列语义。

引擎不会对同 round 记录二次排序或修正，包括不会按 `dedupKey` 命名空间等启发式处理；
顺序是宿主 store 的责任。`appendUserTurn` 继续复用最大 round，这是本契约的既有约定。

宿主不应手写这套逻辑。引擎导出
`appendUserTurn(store, { key, text, messageId?, ts? })`，一次调用完成 `load`、round
推导、`dedupKey` 生成、幂等检查与 `appendRound`。带 `messageId` 时 `dedupKey` 稳定
（`<key>:input:<messageId>`），重跑天然幂等；不带时后缀退化为时间戳 + 随机 UUID（每次
调用唯一）。它解析为 `{ key, dedupKey, round, written, record? }`——幂等检查命中时
`written: false` 并附既有 `record`。内置 CLI 与 REPL 是参考消费者。

issue #765 起，解析值可多带一个**可选**字段，只在账本里存在「没有任何对应 `tool_result` 的
`tool_use`」时出现：`unsettledToolUses` = `{ status: "settled" | "refused", round, toolUseIds,
dedupKey, written?, reason? }`。在追写调用方那一行**之前**，助手先落**一条结清行**，用引擎自己
那张墓碑（`is_error: true`，由 `src/loop/pending-tool-result.js` 的 `buildUnpersistedToolResultStub`
构造）答掉这些 id。时机就是本单全部：没有轮载体的行，折叠保持文件顺序，所「后补」的答话
会落在调用方那条纯文本行**后面**，而出网顺序 `assistant[tool_use] → user(text) → user[tool_result]`
在本地就被判死，一个请求都发不出去。`status: "refused"` 表示那一行**没写**，`reason` 点名成因
（`ledger_probe_absent` / `round_carrier_has_body` / `tool_use_id_unusable`——三条，issue #811 删掉了
第四项）；调用方那一行两种情况下都照写。**唯一的例外（issue #811）**：账本里那条挂着悬空
`tool_use` 的行自己的 `round` 不是安全整数时，助手**不返回** `refused`，而是抛 `TypeError`，消息点名
入口、哪一行、收到的值与类型。那不是「可恢复的降级」而是调用方/宿主 store 交错了（结清行的
`dedupKey` 与 `seq` 都由那个轮号派生）⇒ 调用方那条 `:input:` 行同样不落盘。这里不静默，而没悬空时一切如旧：返回键集仍恰好是
`{ key, dedupKey, round, written, record? }`。

`appendUserTurn` 另为数据库型宿主提供**成对可选快路径**（issue #157）：当 `store`
同时实现 `loadByDedupKey(key, dedupKey)` 与 `loadMaxRound(key)` 时，助手先算出
`dedupKey` 再点查 `loadByDedupKey`——命中立即返回（既不调 `loadMaxRound` 也不调
`load`）；未命中才由 `loadMaxRound` 推导 `round` 后追加。快路径全程不调用
`store.load`。在快路径上结清悬空的 `tool_use`（issue #765）时，它读的账本来自第三根探针
`loadRawRows(key)`（issue #714），仍然全程不调 `load`，上面那句承诺不破；没有这根探针的宿主每次
调用都会拿到 `unsettledToolUses.status = "refused"` 与 `reason: "ledger_probe_absent"`，直到它补上
这根探针——它**不**退回整本 `load`。只实现两个探针之一等同全不实现：上方全量 `load` 路径原样执行。
`loadByDedupKey` 点查必须按 `(record.dedupKey ?? record.roundKey) === dedupKey`
匹配——与全量路径对 `load` 结果使用的判据相同——并返回完整既存记录（命中）或
`null`/`undefined`（未命中）。`loadMaxRound(key)` 必须等价于对 `load` 结果取
`Math.max(0, …安全整数 round…)`，空 store 返回 `null`/`undefined`（或负数）。
违约抛 `TypeError`：`loadByDedupKey` 返回值既非对象也非 `null`/`undefined`；
`loadMaxRound` 返回值既非 number 也非 `null`/`undefined`；或 `loadMaxRound` 返回的
number 不是安全整数。命中记录自身 `round` 不是安全整数时，助手回落由
`loadMaxRound` 推导。内置 file store 两个探针都不实现（点查对 JSONL 无意义）。

### 撤回一条预写用户轮（issue #1006）

宿主在 run **从未起跑**时就取消，那条预写用户轮（`<key>:input:<messageId>`）永远不会有
assistant 回应，下一次 resume 会把它当待办交给模型重做。撤回就是把那条账本行标 `cancelled`，
让装配侧整行不读，而账本仍保留这行（账本还是账本）。以下规则保证它安全：

1. **`cancelled` 只出现在账本行上。** 缺键即未取消；绝不写 `cancelled: false`。只有
   `cancelled === true` 有意义，引擎读侧判的也正是这个。
2. **`cancelled` 是读侧投影字段，绝不进入 payload。** dedup 身份哈希的是 payload 挖去
   `PAYLOAD_VOLATILE_FIELDS` 后的内容，而 `cancelled` 故意**不在**那个 volatile 名单里。若它
   进了 payload，同 `dedupKey` 在切换它之后重放会抛 `TranscriptDedupConflictError`
   （`dedup_payload_conflict`）——所以自有可写行面的宿主必须把 `cancelled` 从**落盘 payload
   中投影掉**。
3. **两种合法且等价的写法。**（a）自有可写行面的宿主在读时给该行投上 `cancelled: true`。
   （b）内置 store 没有原地改写，故用 `cancelUserTurn(store, { key, messageId, ts })`，它
   **往同一本账追加一行标记**（`kind: "cancel"`、`targetKey = <key>:input:<messageId>`），读侧
   （`foldMessageRows`）把这条标记折回目标行成 `cancelled: true`。标记行本身被折叠消化，
   从不出现在 `load()` 输出里。
4. **取消不释放 `dedupKey`。** 预写行仍带着它的 `dedupKey` 留在账里，所以要重问同一件事，
   宿主必须换一个**新 `messageId`**。重发同一 `messageId` 会让 `appendUserTurn` 命中幂等分支
   （`written: false`），而装配侧又跳过被取消的行——消息会**静默消失**。
5. **`load()` 与 `loadRawRows()` 必须投影同一份取消标记。** 自有可写行 store 的宿主必须在两个
   读面上都置 `cancelled`，只过滤一侧是被禁止的。内置 store 此处无需做事：`load()` 折叠标记，
   `loadRawRows()` 原样交出那条 `kind: "cancel"` 标记行，两者都对，因为引擎消费者在使用前会
   先折叠原始行。**`loadRawRows()` 的消费者用 `projectCancelledRows` 自己投影标记，这个函数由包根
   导出**（issue #1073）——它吃掉**有效**的 `kind: "cancel"` 标记行（`targetKey` 为非空字符串的那些；
   `targetKey` 不可用的标记行原样留着），给被点名的行加 `cancelled: true`，且**没有任何有效标记时
   返回入参同一引用**。宿主手上若只有 `CANCEL_ROW_KIND`，能认出标记行却投影不出该滤掉的行，这个
   导出关的就是这个洞；在宿主侧重抄一份标记语义等于第二个口径，不推荐。
   **这个投影**不是** `load()` 的替代品。** `load()` 是 `foldMessageRows` 作用在记录上的结果
   （`src/store/file.js` / `src/store/memory.js`）：除了投影取消标记，它还把消息行折成逻辑消息。
   所以宿主调 `projectCancelledRows(loadRawRows())` 得到的是**没有**那层折叠的取消投影——
   只有账本里不存在可折叠的消息行时，两个读面才相等。需要 `load()` 等价视图的宿主必须自己再跑
   那层消息折叠；包不提供合并好的助手。
6. **只允许在 run 从未起跑时置位。** 已起跑才取消的是 run 中途弃单契约，不属于本撤回语义；
   不要把那些行标 `cancelled`。
7. **已折轮次的摘要不改写。** 撤回只影响模型侧装配与 recall 视图，从不改写账本或已落账的折叠
   摘要（折叠输入取自装配结果，故未折轮次里的撤回项自然不进摘要——见设计稿
   `docs/design/2026-11-27-context-and-fold-shape.md`）。

宿主经 `recall_read` 的 `evidenceRef` 模式回查一条被撤回的轮时，结果是
`status: "invalid"` 且 **`reasonCode: "retracted"`**（另带人读的 `reason`）——一个显式原因，
而非笼统的「台账里没有这个 ref」——宿主由此能把「这轮被取消了」与「这个 ref 根本不存在」
以及「这轮从未折叠」区分开。

## 持久化失败上报

持久化失败有两条可靠通道，都不依赖模型是否读提示：

- `result.unpersisted` —— 错误账单（数组，schema 冻结）。每条含 `ts`、`kind`、`port`、
  `operation`、可选 `phase`、`fatal`、`repeat`、可选 `lastTs`（吸收重复失败时更新）
  与 `error: { name, message }`，外加加法键 `error.phase`（issue #439；只在错误对象自带它时
  存在——见下面 `persistence_error` 的条目形状）。message 截断到 500 字符、不带堆栈；
  `delivery_failure` 条目额外带 `failedEvent`（没能送出去的事件身份）。完全相同的
  失败——同 port/operation/phase/fatal/message、错误自带 `phase` 时也同 `error.phase`，
  `delivery_failure` 还要同 failedEvent 身份——会去重成一条并累加 `repeat`，不会刷屏。
- `diagnostics.error(event)` —— 同一身份的事件；宿主编排了 sink 时投递。sink 自身抛错
  也会记成一条 `delivery_failure`。
- 抛出的错误本身 —— 因 store 写入失败而终止的 run 抛出
  `persistence_failed`（`makePersistenceFailure`，`src/loop/orchestrator.js`），携带
  `operation`、`phase`、`sideEffect`、`persistence`、`persistenceError`、`cause`、
  `errorCode` 与 `unpersisted`。`cause` 是底层错误对象（没有 store 失败明细时回退为持久化失败本身）；
  `errorCode` 按 `termination.errorCode` 同一规则读取（`terminationErrorCodeForError`，`src/loop/termination.js`：取根因自己的
`code`，取不到即 `"unknown"`）；`unpersisted` 是原始冻结数组（就是 `result.unpersisted` 那套 schema，自 issue #109
起未变），所以 `err.unpersisted.length` 可用。
  `normalizeUnpersisted`（`src/run-state.js`）的 `{ count, items }` 投影属于
  `<runId>.state.json`（`deterministic.errors.unpersisted`），**不**写进错误对象。

**自 run snapshot 退役后废弃（#838，0.33.0）：** 引擎不再发出 `checkpoint_failed`；
`persistence_error.phase` 的 `checkpoint_before_tool` 与 `checkpoint_after_tool` 也不再发出。
宿主应通过当前的 `persistence_failed` 与账本阶段处理持久化故障，详见
[`host-upgrade-guide-0.33.0_cn.md`](host-upgrade-guide-0.33.0_cn.md#retired-run-snapshot-checkpoint-errors)。

deterministic run-state 里带同一份账单（`deterministic.errors.unpersisted`），run 中途
崩溃也不会丢；模型可见渲染只给条数，不把宿主错误正文灌进上下文。

失败档位按操作而非按端口划分：transcript 的 append 与 run-state 写失败会终止
run（副作用被追踪，见 ADR-013）——但仅当 store 实现了该方法；缺可选 capability 的 store 是
降级而非报错（见上文「TranscriptStore capability 分级」）。run snapshot 已退役。notes 写失败则继续 + 事件 + 账单，
且工具结果不会长得像“已保存”。宿主端口通过注入的 `reportPersistenceFailure` 桥上报自己的写
失败，事件与账单形状与 transcript 路径一致。

`result.completionErrors[]` 收集收尾失败（多个失败互不覆盖）。主结果若是异常，原异常
仍是主，收尾失败挂在 `error.completionErrors` 上。

## 终局载荷（issue #176 / #180）

无论 `runToolLoop` 是正常返回还是抛错，终局都要把同一套事实交给宿主。下列字段全部是
additive：既有字段不变形状、不变值、不变语义，忽略它们的宿主行为与从前一致。

| 字段 | 出现在 | 契约 |
|---|---|---|
| `termination.errorCode` | `result.termination` / `error.termination` 且 `reason === "failed"` 时 | 失败的根因分类。引擎只透传错误**已有**的分类字段（`KitError.code`，如 `timeout`、`rate_limited`、`auth`、`server`），没带分类时回落 `"unknown"`——绝不自己发明或重新归因。已退役的 `checkpoint_failed` 不再由引擎发出（见上方弃用说明）。其他 reason 不得多出该字段。宿主裁决表因此可以直接按 `errorCode` 分流，而不是解析 `termination.detail` 字符串。provider 的 HTTP 失败交出的是 `classifyHttpError` 的取值集，所以 issue #179 之后一个被拒的请求会在这里以 `invalid_request`、`not_found` 或 `conflict` 出现，而不像以前那样以 `unknown` 出现（见「HTTP 状态码分类（issue #179）」）。 |
| `error.usage`、`error.rounds`、`error.finalText` | 运行生命周期开始之后抛出的每一个错误——即终局 `fail()` 路径；issue #173 删掉了第二个生产者（启动期诊断注解），因此 `fail()` 是唯一来源 | 抛错时刻的累计用量——就是 `result.usage` 本会携带的**同一个对象**（含 `cacheRead`/`cacheWrite`）——外加轮号与已产出的部分终稿（无产出时为 `""`）。尚未产生任何累计时，这些字段是**零值而不是缺字段**：`{ input_tokens: 0, output_tokens: 0 }`、`0`、`""`。运行开始前的校验错误（未知/非法选项 `TypeError`、装配失败、`modelConfig.resolve` 拒绝）时尚不存在 run，不携带这些字段；宿主观察者抛错也不携带了——它现在根本不会抛错（见「观察者回调抛错（issue #173）」）。 |
| `termination.usage`、`termination.rounds`、`termination.partial` | `error.termination` 且 `reason === "aborted"` 时 | 与错误对象上的量同口径（`termination.usage === error.usage`），`partial: true` 表示这是部分稿而非终稿。 |

abort 载荷的存在理由：用户点「停止」的 run 真的花了 token。引擎此前的行为是抛出异常而
把累计量留在函数作用域里，宿主只能在 `catch` 分支写死
`usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0`——于是最长（最贵）的那批 run 记账为
0；靠累加 `usage` 事件也求不出真值：该事件只在 provider 响应完成后才发，而收尾的
`final_guard` / 强制收尾请求根本不发 `usage` 事件。宿主必须从接到的错误上读这份载荷；
「停掉的 run 就不记账」不是合法行为。

`aborted` 仍然意味着「循环抛错」——本次改动不把 abort 变成正常返回，正常返回路径也不会
多出 `errorCode`、`partial` 或嵌套 `usage` 字段。要不要重跑、要不要告警、怎么记账，仍然是
宿主的决策（reason 枚举见下文「终答核验」，终态另见运行状态一节）。

### CLI 的 idle 判死保留载荷（issue #440）

CLI 自己也是一个宿主，它自己的看门狗（`--idle-timeout`）是能把一个 run 收成 `aborted` 的
两个东西之一——另一个是宿主自己的 `signal.abort()`。issue #440 之前，看门狗抛的是一个新造的
`IdleTimeoutError`，把上面整份载荷**全丢了**：驱动 CLI 的宿主 / bench 只拿得到「超时了」，
拿不到「这个 run 死之前烧了多少 token、跑到第几轮、有没有半成品」——这正是「一次超时无法
从外部复盘」的形状。

现在抛出的错误携带什么：

| 事实 | CLI idle 错误上的值 | 说明 |
|---|---|---|
| `error.code` | `"idle_timeout"` | **判别面，一字不变**——CLI 最外层 `catch`、repl 的行处理、外部 bench 统计都按它分流。它的唯一声明是 `IDLE_TIMEOUT_CODE`（`bin/idle.js`） |
| `error.name` / `error.message` | `"IdleTimeoutError"` / `任务 <N> 秒无进展，已中止` | 不变（面向人的文案） |
| `error.termination` | 引擎自己那份 `aborted` 终局 | `reason: "aborted"`、`partial: true`，且它的 `usage` / `rounds` 与下面两个字段相同 |
| `error.usage`、`error.rounds`、`error.finalText` | 引擎的累计量 | **同一个对象**，不是拷贝——`termination.usage === error.usage` 成立 ⇒ 两者都视作**只读**：改一处会改到另一处（引擎本来就是这个口径） |
| `error.cause` | 引擎原本抛的那个错误 | 抵达终局 `fail()` 的那个 `AbortError` |
| `error.partial` | **不存在** | 本契约里没有顶层 `partial`；标记位是 `termination.partial` |

两条边界，都是实测口径而不是假设：

- **不伪造。** 载荷长在引擎的错误上，是因为终局 `fail()` 给它盖了注解
  （`annotateTermination`（`src/loop/termination.js`））。如果看门狗命中时在飞的是**别的**
  东西、而不是那条终局路径，这些键就是**不出现**——不是值为 `undefined` 的键，更不是零值。
  所以宿主必须把它们当可选字段处理，与上表对「运行开始前的错误」的说法一致。
- **在哪里可观测。** `erix chat` 把这个错误抛给调用方，宿主 / bench 从它身上读载荷。交互式
  `erix repl` 把它变成一行文案、不向外抛，所以那里**观测不到**载荷——能观测到的是判别面
  （`code` / `message`）。这里是两层事实，**不是**一句话：① **构造入口只有一份**——错误类与搬运
  载荷的逻辑同在一处（`idleTimeoutFailure`（`bin/idle.js`）），不存在会跑偏的第二份实现；
  ② **载荷的可观测程度按入口分开**——`chat` 侧它可以从 `process` 层抛出的错误对象上读；`repl`
  侧只保证判别面：错误在那里变成一行文案、不外抛，载荷的保留由「共享构造入口 + 实参形状守卫 +
  `test/repl-idle-payload.test.js` 的观测缝断言」共同保证，**不是** repl 对宿主的任何承诺。

可达性（在本树上实测，见「静默是一条可重试的截止」）：静默的 **`--stream`** run 先被 provider
的相位截止收掉，重试用尽后终局是 `failed` / `errorCode: "timeout"`，所以 idle 判死**不是**那条
路径上的常态；静默的**非流式** run 仍以 `idle_timeout` 收尾（legacy `requestTimeoutMs` 故意不派生），
但那是在 CLI 的重试预算用尽之后（issue #433 fix 1）；任何「provider 根本没有相位截止」（例如宿主注入的
provider）或「idle 窗口不大于重试退避」的 run 也一样。

### CLI 判死后从账本续跑（issue #433 fix 1）

idle 看门狗曾经是终局：`bin/cli.js` 的最外层 `catch` 看到 `code === "idle_timeout"` 就
`process.exitCode = 1`，把一个已经付过好几轮费用的 run 直接扔掉。支撑这次改判的现场数据
（55 个被看门狗打死的 run）是：静默**通常自愈**——46/55 一个字节都没回来，而未删失窗口里
>300s 的静默每 1000 轮出现 7 次（中位 400s、最长 1168s），经历过它的 35 个 run 里 18 个最终
拿到分，而**新请求** 3.4–15s 就起流。所以 CLI 现在**退避后从持久化 transcript 续跑同一个
run**，既不死等，也不把任务从头重跑：

- `--idle-retry-budget <seconds>`（仅 `chat`，默认 **900**，`0` = 关闭），按**从第一次判死起的
  墙钟总时长**算——退避**与**重试尝试都算在里面，所以它不是「退避之和」。
  **这改变了静默 run 的默认墙钟**：依赖「静默 ⇒ 快速退出」的宿主必须传 `--idle-retry-budget 0`。
  **实测最坏**（上游永久静默、`--idle-timeout 1`、默认预算）：从启动到进程退出 **130.3s**，共 9 发，
  退避 `1, 2, 4, 8, 16, 30, 30, 30` 秒——这个窗口下先撞的是**次数**闸。默认 `--idle-timeout 300`
  时先撞的是预算：从启动 **约 1200s**——**这一格是推算、不是实测**（300s 首窗 + 900s 预算 +
  最后一个窗口：判死落在 300s / 601s / 903s / 1207s，第四次判死时已用 907s ≥ 900s）。
  模型用**等比实测**验证，而不是真跑 20 分钟：`idle=2` / `budget=6` + 上游永久静默 ⇒ 墙钟
  **9084ms**、3 发、退避 `[1000, 2000]`ms、`exhausted: "budget"`——「首窗 + 预算 + 最后一个窗口」
  这个模型算得 9.0s，而「预算 + 启动」那种口径会得 7s / 2 发，被实测否掉。
  **第一次重试约在 2s 时发起**（1s 窗口 + 1s 首段退避）。
- 指数退避：`IDLE_RETRY_BASE_DELAY_MS`（`bin/idle.js`）= 1000，每次翻倍，夹在
  `IDLE_RETRY_MAX_DELAY_MS` = 30000；每次退避还会被剩余预算夹住。
- 第二道**独立**的闸：`IDLE_RETRY_MAX_ATTEMPTS` = 8 次重试。只靠预算的话，
  `--idle-timeout 1` 会把 900s 摊成几百发 provider 调用；有 30s 上限时 8 段退避之和约 121s
  ⇒ 两道闸会合，而不是一道悄悄替另一道兜底。
- 重试是**续跑、不是重跑**：引擎的 `resume` 路径（`restoreResume`（`src/loop/resume-manager.js`））
  从 transcript 与 run snapshot 重建上下文，所以已经付过费的轮次与 token 都留着——`rounds` 从
  账本接着数，续跑的请求里带着判死前已落盘的工具结果。
- 只有 transcript 非空时才重试：store 里一条记录都没有的 run（例如持久化失败）直接落
  `idle_timeout`，而不是被一个 resume 错误顶掉真正的终局原因。

宿主能观测到什么、从哪里读：

| 事实 | 渠道 |
|---|---|
| 重试次数、每次退避、预算、累计 usage、哪道闸停的 | `result.idleRetry`（成功）/ `error.idleRetry`（终局） |
| 每一步一条记录（`phase: "backoff"` / `"recovered"` / `"exhausted"`，带 `retries` / `backoffMs` / `usage` / `idleSeconds`） | `judge.log` 的 `type: "idle_retry"` |
| 每次重试一行人类可读日志 + 一条汇总 | stderr（`idleLog` 槽位，进程内可注入） |

边界，按实测口径写：

- **不是所有静默都被救。** `--stream` 的静默先撞 provider 的可重试相位截止（上一节），落到引擎
  自己的重试循环上；`--idle-timeout 0` 完全关闭看门狗（没有重试）；`erix repl` 没有重试
  （它的默认窗口是 0，而且那是交互式会话）。
- **终局形状不变。** 预算或次数用尽时，run 与之前一字不差地收尾：`code === "idle_timeout"`、
  `name === "IdleTimeoutError"`，以及 issue #440 的四件载荷（`termination` / `usage` / `rounds` /
  `finalText`，没有顶层 `partial`）。`error.idleRetry.exhausted` 说明是哪道闸停的
  （`"budget"` / `"max_attempts"` / `"no_transcript"`）。
- **引擎自己的重试计数一个字没动。** 每次重试是一次独立的 `runToolLoop` 调用，所以 provider 层的
  `attempt` / `recovering` 事件按尝试重新起算，`judge.log` 里每次尝试都有一条 `run_outcome`
  （最后一条才是终局）。CLI 的记账是上面的 `idleRetry` 快照，不是对引擎计数器的重算。
- **终局错误上的 `usage` 是最后一次尝试的 usage**（引擎的契约形状）；跨尝试的总量在
  `idleRetry.usage` 里。

### 工具执行不是静默，`exec` 也不能长过 idle 窗口（issue #433 fix 3 / fix 4）

两条都在 CLI 侧，`src/` 一行未改：

- **fix 3 —— 喂表。** 工具执行期间每 `toolHeartbeatIntervalMs`（= `idle/4`，夹在 250ms–30s）
  喂一次看门狗，所以比 idle 窗口还长的命令不再打死整个 run。喂表是**有界**的：到
  `toolHeartbeatCapMs`（= `exec` 天花板，即 `max(30s, idle − 60s)`）就停，静默窗口重新开始
  计时 ⇒ 永不返回的工具仍然会被收掉——没有这条界，喂表会把 fix 1 变成「永不判死」。证据可观测：每次被喂过的执行都会打一行
  `[idle-heartbeat] <工具名>：执行期喂过 idle 计时器 N 次`（只在 `N > 0` 时打，行里还带着生效的
  **上限** `上限 <n>ms`——那正是接线证据，CLI 级用例靠它钉住装配处的缺省值），真的喂到上限
  还会再打一行。
- **fix 4 —— 天花板。** 生效的 `exec` 超时是 `min(配置值, max(30s, idle − 60s))`，**包括**显式
  `ERIX_EXEC_TIMEOUT_MS`（它以前是原样使用的）。钳制真的降低了取值时 CLI 打一条 loud 日志；
  它**不会**启动即报错——`exec == idle` 是 bench 的真实配置，判据是「终局不得是 `idle_timeout`」。
  `idle ≤ 30s` 时 30s 下限胜出（`execCeilingMsForIdle` = `max(30s, idle − 60s)` ⇒ 生效值就是
  30000ms ≥ idle）、`exec < idle` 根本不可能成立；`idle > 30s`（含 31 / 50 / 90s）时天花板严格
  小于窗口、这条不变式成立。`idle ≤ 30s` 这种情形也会打日志（日志自己的触发条件就是
  `effectiveMs >= idleMs`，与 `idle ≤ 30s` 同一个边界），那时真正
  兑付的是上面的喂表（最坏 `30s + idle`，实测数在 CLI README 里）。

### 终局前的增值调用在中止时的行为（issue #282）

end-turn judge 与 finalGuard 都是卡在「最后一轮模型回答」与「终局判定」之间的**增值调用**：
每一个都实打实地烧一次 provider 往返，而且它们都没有资格覆盖用户的中止。规则只有一句话，
issue #282 之后它收口在终局判定本身，而不是在每个调用点各补一个洞：
**`aborted` 永远优先于 `judge_done` 与 `final_guard_*`**。

| 场景 | 引擎行为 | 宿主看到什么 |
|---|---|---|
| end-turn judge 将要发起时 `signal.abort()` 已置位 | 整次 judge 调用被**直接跳过**——入口守卫是 `src/loop/orchestrator.js` 里的 `roundJudgeEnabled && isEndTurn && !signal?.aborted` | 比 issue #282 之前少一次模型请求，停止体感延迟从「一次 LLM 往返」降到「立即」 |
| judge 请求在飞期间中止 | judge 调用被中断，abort 错误抵达 `fail()` | `reason: "aborted"` 并携带 issue #180 载荷 |
| judge 已返回、终局 reason 尚未推导时中止 | 终局 `stop` 分支先查信号（分支入口的 `throwIfAborted(signal)`），宁可抛错也不把 judge 的结论当终态 | `reason: "aborted"` 加 `{usage, rounds, partial:true}`——**绝不是** `judge_done` |
| finalGuard 执行期间中止 | `finish(reason)` 之前的同一个检查点再查一次信号 | `reason: "aborted"`，绝不会是 `final_guard_unverified` |

模型已产出的文本不会因中止而丢：它仍在 `error.finalText` 上（issue #180）。judge 真的跑过时，
它的结论仍会记到 judge 记录渠道（见「judge 记录关联与 run 级 outcome（issue #165）」），
因此宿主能区分「judge 认为已交付」与「用户让它跑完的」。

### 中止后事实的真相分布（issue #283）

被中止的 run **不会为正在进行的那一轮留下任何由引擎写下的 transcript 记录**：引擎只在 `appendRound`
成功时提交轮次，而在此之前被中断的轮次不会被追溯补写。一个例外在这里说清、以免被当成保证：
`persist()` 是在**调用 store 之前**查信号的（`src/loop/orchestrator.js`，重试循环以
`throwIfAborted(signal)` 开头），所以中止落下时**已经在途**的那次 `appendRound` 仍可能落地。
把进行中那一轮当作“没有记录”来读，也不要拿它当一个能对账的计数。
这是明意的裁决（issue #283，
取 β），不是 oversight——中止轮没有稳定的轮键，它的 tool_use 块可能没有配对的 `tool_result`
（那会让 transcript 在续跑契约上不可重放），而且补写半轮会惘然改变 `rounds` 的计数口径。

因此 `termination.partial: true` 指的是**载荷**，不是 transcript：它断言接住的那个错误对象
携带了部分事实（`error.finalText`、`error.usage`、`error.rounds`，并同口径镜像进
`termination`），对 store 不作任何断言。宿主若要把「已经发生过什么」呈现出来，必须去拿
真正持有该事实的那个渠道：

| 中止后宿主想展示的事实 | 持有它的渠道 | 是否保证 |
|---|---|---|
| run 已经跑完的轮次 | transcript store 里的 `RoundRecord`（`appendRound` 写入） | 保证——中止从不改写或删除已提交轮 |
| 中止轮里已经流出过的文本——**reasoning / thinking 增量从来不进这个渠道** | **再也没有这个渠道。** 那条间隔节流的半截正文通道（issue #827）已被 issue #1250 删除 | **不保证。** 没有任何按间隔落盘的在途正文副本；中止后唯一还活着的半截正文是下面那行 `error.finalText`（唯一例外仍是上面的在途 `appendRound`） |
| 部分终稿文本本身 | `error.finalText`（正文）；`termination.partial` 是一枚布尔标记，不是正文——issue #180 | 保证——无产出时为 `""`；**`error.finalText` 是唯一有保证的部分文本渠道** |
| 被停掉的 run 到底花了多少 | `error.usage` / `termination.usage`、`error.rounds` / `termination.rounds` | 保证——与正常返回本会携带的是同一个对象 |
| 中止前最后一次 judge 裁决 | judge 记录渠道（`onJudge` 回调 / `judge.log`），issue #165 | judge 真跑过就有；被中止跳过时没有（见上表） |
| 进行中那一轮的 transcript 记录 | **没有宿主能依赖的渠道** | 不保证——引擎故意不补写 `interrupted` 轮（β）；只有恰好已在途的那次 `appendRound` 可能落地，而它不是一条可以安排预期的渠道 |

对宿主的两个推论，均以本节为准：想要屏幕上有部分文本，宿主必须读 `error.finalText`——那才是
有保证的渠道，而自 issue #1250 起它是**唯一**的渠道；且宿主不得把「`partial: true` 但该轮在 store 里
0 条 `RoundRecord`」当成持久化 bug——那就是中止的既定形状。

issue #1250 拿走的正好只有一件事：那个选项原本降低**续跑时重新生成这段正文**的成本（它把将死尝试
已经产出的正文提交下来）。它从来不是把这段正文摆到用户面前的渠道（那是 `error.finalText`），而它在
稳态下做的那些写入，在宿主自己的崩溃重排队率低时是净亏——所以当初提出它的宿主
（`erix-station`，已并入后继项目 `fde-workshop`）量完自己的数之后就把它关掉了。今天续跑会重新生成
中止那一轮的正文；崩溃现场本身仍从账本重建（未结清的 `tool_use` 与未入账的工具结果行），
所以工具副作用不会被重跑。
那个宿主 `erix-station` 已并入后继项目 `fde-workshop`；旧检出仍在盘上、仍导入本包。
提出这个选项的宿主本身就是证据，这是观测、不是建议：erix-station 开发期十天里自然崩溃重排约 1 次
（全量 `attempts > 1` 为 8/133，其中 3 条是人为 `docker pause` / `kill -9` 演练）；⚠ 单机单用户、
且是它修完自身缺陷之后的样本，不外推。这也不构成退役这个选项的理由：它留在白名单里，五个测试文件
覆盖着，关着的时候零成本。

## 用量分账：逐轮账 vs 引擎开销（issue #438）

`result.usage` 一字未动：它累计这个 run **每一次** provider 调用——模型自己的响应，加上引擎为
自己发起的调用。issue #438 只**加**键做分账：既有键的形状与语义一律不变，忽略新键的宿主行为
与今天逐字一致。

| 键 | 落在哪 | 语义 |
|---|---|---|
| `usage` | `result`（不变） | run 累计，覆盖**全部** provider 调用：`modelUsage` + `engineUsage`，逐字段相加（缺键当 0） |
| `modelUsage` | `result`（**新**） | run 累计里主循环自己那些模型响应（含 `max_tokens` 续写的每一发） |
| `engineUsage` | `result`（**新**） | run 累计里引擎**自己发起**的调用 |
| `usage` | `RoundRecord`（**新**） | 本轮**全部**模型响应的累计：续写每一发都算 |
| `engineUsage` | `RoundRecord`（**新**） | 本轮**期间**跑过的引擎自发起调用；一个都没有时**缺键** |
| `response.usage` | `RoundRecord`（不变） | **只含本轮最后一发**响应——历史形状，逐字保留 |

宿主必须读对的四件事（读错就是静默算错钱）：

- **`record.response.usage` 不是这一轮的花费。** 它就是本轮最后那一次 provider 响应的 `usage`。
  撞上 `stopReason: "max_tokens"` 的轮会**在同一轮内**续写（最多引擎内部的 `maxTokenContinuations` 上限 3 次额外请求——
  #229 之后是内部默认值、不是宿主旋钮，
  全部并进同一条 assistant 消息与同一条 `RoundRecord`），于是 `response.usage` 只带最后一发。
  真实轮上的实测：三发 700 + 700 + 7 个 `output_tokens`（共 1407）留下的是
  `response.usage.output_tokens === 7`——200 倍量级失真。issue #438 之前契约从没写过它是哪一种，
  所以把它当「本轮的用量」读的宿主，读到的是一个从未被承诺过的数。**本轮的花费读 `record.usage`。**
  `response.usage` 逐字不变，因为已有宿主在读它——投影也一样：`meta.usage` 仍是那个「最后一发」的值，
  issue #438 刻意没有把它换掉。
- **`record.usage` 才是逐轮账。** 它把本轮每一发响应加起来，所以预算、计费、以及「每轮输出多少」
  这类分析读它。`input_tokens` / `output_tokens` **恒在**（provider 没报时是 0，绝不是缺键），
  `cacheRead` / `cacheWrite` 只在某一发报过时才出现（与 `result.usage` 同一条字段在场规则）。
  无续写、且 provider 四个字段都报的那一轮，`record.usage` 与 `record.response.usage` 深相等；
  这条等式是测试钉住的，不是巧合。完全没有用量时该键仍在，形状是
  `{ input_tokens: 0, output_tokens: 0 }`。**本版本之前**写下的记录（或宿主自己写的那行）压根没有
  `record.usage`：它是加法键，缺键的意思是「这行早于这个键」，绝不当 0 读。
- **引擎开销是另一个桶，永不进逐轮账。** 引擎会发起模型没要求的 provider 调用：round judge、
  收尾归一化器、折叠摘要器、以及强制收尾（`forceFinalIfNeeded`（`src/loop/termination.js`））。
  它们的用量落进 `engineUsage`——前三个是**轮级**（它们在轮内跑），强制收尾是 **run 级**
  （它在最后一条轮记录落盘**之后**才发生，永远归不到某一轮）。因此逐轮账里只有模型的输出，
  这正是「模型话多」与「引擎开销大」还能分开的原因。轮记录上的 `engineUsage`：本轮没有这类调用
  ⇒ **缺键**；有调用但 provider 没报用量 ⇒ 零值。run 级那个键恒在。两个桶都只在唯一记账点
  （`addUsage`（`src/loop/orchestrator.js`））按一个 `account` 参数入桶，不存在第二本会漂的账。
- **`finalGuard` 的用量两个桶都不计，中止载荷也不带分账。** guard 是**宿主**回调：引擎不发起那次
  调用、也测不到它，所以它既不能算模型输出、也不能算引擎开销——guard 里真调了模型的宿主自己记。
  另外中止的 run 仍然只抛 `error.usage` / `termination.usage`（issue #180）。两个桶的加法关系**只成
  立在成功结果上**：那里 `usage` 依旧等于 `modelUsage` + `engineUsage` 逐字段相加。`RoundRecord`
  上没有这样一个键——轮记录**没有** `modelUsage`，所以 `record.usage` 就是**模型桶本身**（上面表格那
  行写的正是「本轮**模型**用量」），本轮的总账是 `record.usage`（模型桶）+ `record.engineUsage`
  （引擎桶）；后者在本轮没发起过引擎调用时**缺键**，宿主相加时按 0 读。要分清的是：`record.usage`
  是模型那一份、不是本轮总账——现成的「两桶之和」只有成功结果上的 `result.usage` 一个。

## `reasoning_effort` 是 provider 自由字符串，它外面四层各自独立（issue #785 P1）

在本包里 `reasoning_effort` 是 **provider 专属的自由文本**：引擎不校验取值，本仓库也**不建 vendor 值域枚举**
（issue #788 已 parked——加枚举不是修，那是一句关于所有后端的断言）。宿主想要的东西与模型真做的事之间隔着
四层，每层的 owner、载体、证据强度都不同。

| 层 | owner | 事实落在哪 | 它证明什么 |
|---|---|---|---|
| **1. 请求值** | 宿主 | 宿主设的那个选项（槽位默认 / 调用点值 / `providerOptions` / `extraBody`） | 只证明「要过这个值」，到此为止 |
| **2. payload 翻译** | 本包，且只有一处 | `applyProviderPayloadOptions` / `observeSentReasoningParams`（`src/providers/payload.js`）→ `record.sentRequestParams` | **实际写进请求体的**是哪个值 |
| **3. provider 用量** | 上游 | `normalizeOpenAIUsage`（`src/messages/openai-normalization.js`）→ `response.usage.reasoningTokens` | 上游**回报过**推理 token 数 |
| **4. 真实采样行为** | 服务栈 | 本仓库里没有任何格子 | 从这里永远证不了 |

第 4 层不是账本的缺口，而是引擎已经对自己证过的一条边界（issue #419 ②：强制收尾那条终态裁定成立的根据，正是
「引擎确实发出去的那个请求」读不出采样器做了什么）。新增任何格子都不改变这一点，宿主也不许把下面任何一格读成
「模型想了 / 没想」。

**（2）到底发了什么。** `record.sentRequestParams` 是纯加法：
`{ reasoningEffort: { hostValue, sentValue, source, translated? } }`。`hostValue` 是宿主给的值，**取在翻译之前**；
`sentValue` 是过了 payload 翻译与 `extraBody` 之后进了 body 的值。本包只做一处翻译，就是 GLM 的 `none → low`
（ADR-017），而这格被要求**两个值都留**：GLM 型号上是 `hostValue: "none"` / `sentValue: "low"` /
`translated: true`——**翻译后的值绝不冒充宿主输入值**。`source` 写值来自哪条通道，
`request` > `slotDefault` > `providerOptions` > `extraBody`（与载荷装配的优先级同序，所以这格不可能与 body 打架）。
**没事实就没键**：四个通道与 body 里都没有 reasoning 相关键 ⇒ 整格缺席——不是 `{}`，也不是故意写一个
`hostValue: undefined`。**边界（契约级）：当前只有本包自带的 OpenAI provider 会交这格**（`chat` 与 `chatStream` 两条路径都接了，
观测点就在载荷装配点）。**宿主自建 provider 不交**——引擎根本看不见它的 wire body ⇒ 该格**缺席**，
而缺席的意思是**「未观测」，绝不是「没发 reasoning 参数」**。

**（3）`reasoningTokens`，以及为什么「缺席」不等于 0。** 规范化 usage 的既有三键逐字不动
（`input_tokens` / `output_tokens` / `cacheRead`），只加一个可选键 `reasoningTokens`（number）——
**只有上游回报 `completion_tokens_details.reasoning_tokens` 时才写**。回报了 0 就是测到了，照写 0
（2026-11-08 探针在 `reasoning_effort: "none"` 那一发实测到的真值就是 0）；**没回报**就**没有这个键**，
任何一层都不许用 `0` 顶替「没测」——这是两个不同的问题，把它们并成一个数正是本格要暴露的「静默 0」失败模式。
上游根本没回报推理 token 字段时，这个键**不**长出来：那里它是**事实性缺席**，不是漏写。`record.usage`（逐轮账，issue #438）
一字未改：`reasoningTokens` 随 `record.response.usage`（本轮最后一发）走，**不进**轮账那四个累加字段。

**（4）响应从不回显本次的档位。** 2026-11-08 对真 OpenAI 兼容上游两种形态都量过（非流式 + SSE，同一个无聊 prompt）：
非流式返回体的顶层键是 `id` / `object` / `created` / `model` / `choices` / `usage` / `system_fingerprint`，
SSE 的 chunk 另加 `prompt_token_ids` / `prompt_text`，choice 上每片带 `token_ids` / `stop_reason` ——
**两种形态里都没有 `reasoning_effort` 这个键**，响应头里也没有（网关回的唯一诊断头是
`x-oneapi-request-id`）。响应侧与思考相关的只有两条：思维链正文（非流式在 `message.reasoning`，流式在
`delta.reasoning`）与计数 `completion_tokens_details.reasoning_tokens` —— 而**计数反推不出档位**：
`"none"` 实测 `0`，`"low"` 在同一个 prompt 上实测 14–45。所以「这一发到底发了哪一档」只能读引擎自己的
`sentRequestParams`，读响应读不到；这与上面的第 4 层是同一条边界，只不过现在拿的是原始返回体证据，不再是断言。

**两族字段形态，且形态差异不可商量。**

| 族 | 字段形态 | 实测行为 |
|---|---|---|
| OpenAI 兼容 | **标量** `reasoning_effort` | 未识别的标量会被 **HTTP 400** 拒，错误体回吐**该后端自己**的合法值清单（2026-11-08 探针，`qwen3.8-flash-next` 上的 `"hight"`）；`"none"` 在那里真生效 |
| GLM（OpenAI 族） | 标量，但是**没有 off 的子集** | `none` 由第 2 层翻译成 `low`（ADR-017）；现场型号当前不可用——见该 ADR 的 status note |

两条措辞纪律，两条都在现实里错过一次：

- **那份 400 错误体不是值域。** 它只是「某个后端在某个时刻对某个型号」说的话
  （`qwen3.8-flash-next` 的清单不是中继的清单，更不是本包的清单）。把它抄成全局枚举正是 issue #788 拒做的事。
- **`GET /models` 列出 ≠ 可用。** 2026-11-08 实测：`z-ai/glm-5.2` 在 39 项清单里，仍然回 **HTTP 404**
  `one_hub_error`（"Model … is not supported for current token"）。可用性由 token 级授权决定，
  所以「在清单里」最多当一条网关事实引用，永远不能读成「这个 token 能用这个型号」。

## judge 记录关联字段与 run 级 outcome（issue #165）

judge 决策经 `onJudge` 交给宿主消费（CLI 把它们追加进 `judge.log`，宿主可落任意去处）。
两个 additive 字段让这些记录能按模型分组，一个 additive 事件让它们能与终局 join。
既有字段名称、形状、语义一律不动，完全不读这三个新字段的宿主行为与之前一致。

**CLI 这个宿主往里写什么（issue #673 / #609）。** `erix chat` 与其它宿主同格，所以这是
**展示/留痕**的选择，不是新造事件类型：它把每一次**真折叠**的 `compaction` 事件
（`compacted === true`，带真正执行折叠的 `strategyName`）、带 `budgetUnreachable` 的压缩事实，和 `run_outcome` 一起追加进同一份 `judge.log`；
并在 **stderr** 上每个这种事件打一行即时提示。预算不可达提示会点明原因与 `tokensAfter`，
并说明请求按软预算超限继续。**不写 stdout**——`--stream` 的终稿字节流一字不动。既没有折叠也没有
`budgetUnreachable` 的 run 不多打一行、也不写 `type: "compaction"` 记录（user-turn 守卫与 TTL 层
这类相邻统计仍故意不抄）。`budgetUnreachable` 是压缩统计上的可选加法字段；忽略它的宿主行为不变。

**拆轮取代机械兜底与截断安全层（issue 261201-07）。** LLM 折叠把上下文压不到 `budgetTokens` 以下时，
引擎不再回退到「丢掉最老轮次」的机械策略，也不再在最后关头截断消息内容（那一层删掉的内容**不进**
`foldedPayload`，账本与摘要都看不见损失）。现在改为**拆最新一轮**（`splitRoundForBudget`）：该轮
**最后一个事务之前**的内容全部折掉（`tool_use` / `tool_result` 的配对永不被拆开）；若那个事务单独仍
装不下，就按码点边界切片、只保留它的**尾部**。连这也装不下就什么都不再做——让请求自己失败，
provider 会报 `context_window_exceeded`。没有降级阶梯，也没有第二套折叠口径；机械策略与
`compaction_strategy_fallback` 事件都已退役。

**预算不可达的上报（issue #609，由 issue 261201-07 重写口径）。** `budgetUnreachable` 仍是
`compaction` 统计形状上的一部分（`"protected_message_exceeds_budget" | "cannot_fit"`）：
`createCompactionStat()` 仍接受它、归一化层仍把它穿过 `state.json` 的往回读，宿主消费者仍可读它，
旧引擎写下的 `state.json` 里也可能带着它。变的是**生产者**：那个「软目标 `budgetTokens` 达不到就
截断消息」的安全层已被删掉（issue 261201-07），所以**当前引擎不再产生这个字段**。今天预算仍然
装不下时，引擎先试**拆轮**；连拆也拆不动时就**什么都不裁**——装配好的请求原样发出去、自己失败
（provider 报 `context_window_exceeded`），`tokensAfter` 报它的估算大小。这个字段从未声称已超出硬限制
`contextWindowTokens`；硬窗口仍由 provider 执行，`compacted` 的既有含义不变（该值可以是 `false`）。

| 字段 | 出现在 | 契约 |
|---|---|---|
| `runId` | 每条 `onJudge` 记录与 `run_outcome` 事件 | 宿主传给 `runToolLoop` 的 run 标识，也是流式决策与终局记录之间的 join 键。宿主没传 `runId` 时该字段**缺省**——引擎不自己编一个。 |
| `model` | 每条 `onJudge` 记录与 `run_outcome` 事件 | 被评决策发生时 run **实际使用**的模型标识，从 run 选项 / provider 配置解析。探测顺序与 `modelMetadataFor()` 一致（`modelConfig` → `modelMetadata` → `model` → `provider` → `context`），键顺序 `model` → `model_name`（与 provider 构造侧同口径），首个命中且**不合并**。绝不硬编码。任一候选都探不到非空名字时该字段**缺省**：写 `"unknown"` 会让「没配模型」与「真有个叫 unknown 的模型」在账面上无法区分。 |
| `judgeModel` | `onJudge` 记录，仅当 judge 走了与 run 不同的 evaluator 模型 | 让 per-model 校准能区分「被评的模型」与「评它的模型」。judge 与 run 同模型时缺省。 |
| `compaction` 统计 | `onEvent`（`type: "compaction"`）与 `<runId>.state.json` 里的 `deterministic.compactionStats` 窗口 | 既有键-round-for-round 不动。**additive（issue #464 A）：** `strategyName` 只在引擎能如实说出时才出现——它写的是**真正执行了本次折叠**的那个策略（含库层兜底的 `"sliding-window"`），不是宿主配置项原文。忽略它的宿主看到的形状与从前逐字一致。**到底写哪一个名字（issue #657）：** 折叠入口有两个可能的执行者——宿主配置的那个策略，以及引擎自己的预算兜底（`sliding-window`，只折「折到够用」所需的最老几轮）。配置策略**折了 ≥1 轮** ⇒ 写**它**的名字（兜底随后又折了也一样）；配置策略**折 0 轮**、活是兜底干的 ⇒ 写**兜底实例**的名字（`"sliding-window"`）——它从不报一个一轮都没折过的策略。一次折叠窗口里谁都没折 ⇒ 整个 `strategyName` 键不出现。对引擎已知的层名，它与 `layers` 对得上：这个名字指向的 budget 相层必然 `triggered > 0`。宿主自带的策略对象没有对应层——`getCompactionLayerForStrategy` 只映射内置的策略名——所以它的折叠在 `layers` 上不留任何痕迹；这类名字的自证是同一格上的 `foldedRounds > 0` 加 `compacted === true`。 **additive（issue #469 ④）、取值域缩小（issue #661）：** `foldSummary` 记的是**真产出了摘要的那一折**的结果状态——`inputTruncated`、`droppedMessages`、`finishReason`、`inputTokens`、`outputTokens`、`priorSummaryTruncated`、`priorSummaryBytes`、`droppedRounds`、`attempts`、`reused`、`board`、`boardMissing`、`boardRejected`。**additive（issue #1176）：** 后三者互斥（一折最多出现一个）——`board` = 本折要整块覆盖的新板（显式清空的空串也算），`boardRejected` = 拒收原因（旧板保留），`boardMissing` = 模型没提白板。其中 `attempts` / `inputTruncated` / `droppedMessages` / `droppedRounds` 由超窗重试那条路产生。`degradeKind` / `degradeReason` **名字留在形状里，但不再有降级语义**：自 #661 起摘要器失败是终局错误，能走到这条 stat 的折叠都没降级，树内也没有任何写点会产出这两个键（resume 出来的 0.30 之前的账本行仍可能带着它们）。`budgetExhausted` 本来只可能出现在失败那一支，所以它改成随异常走：`details.budgetExhausted`。与 `strategyName` 同口径：**无事实 ⇒ 无键**——这次折叠什么都没产出诊断信号时，形状逐字不变。摘要正文本身不进这里（它在 `record.foldedFacts` 上）。 **additive（issue #741）：** `foldArchive` 报的是**归档夹断**丢了什么 —— `{ droppedMessages, droppedBytes }`，信息量足够时再加 `capBytes` / `dedupedMessages`。这两个计数从 `buildFoldedRecordArchive` 第一天起就在算，但从来只到 `record.foldedPayloadMeta` 为止，于是「归档把原文丢了」在事件通道与 `<runId>.state.json` 上都是静默的。依旧是同一条纪律：什么都没丢 ⇒ 根本不带 `foldArchive` 键。 **additive（issue #930）：** `trigger` 说明**这次折叠是被什么触发的**；目前唯一写入的值是 `"context_window_exceeded"`（上游把上一个请求回成带超窗字样的 400/422，于是引擎强制折一发并重试一次）。缺席 = 普通的预算折叠。它是**审计**字段，不是可调项：静默自愈是不允许的，宿主必须能区分「这次折叠是被上游打回来才压的」与「这次是预算到了」。同一条纪律：没发生强制折叠 ⇒ 根本不带 `trigger` 键。 |
| `compaction_deferred` 事件 | `onEvent`，每推迟一发压缩一条 | **additive（issue #588）。** `{ type: "compaction_deferred", runId?, round, reason: "pending_tool_use", detail: string }`——续写（`max_tokens` continuation）循环里那一发压缩被跳过时发出，原因是请求尾部是一条 `tool_result` 还没回来的 assistant `tool_use`（`pendingTailToolUses` (`src/loop/pending-tool-result.js`)）。既不结清、也不放宽配对规则；下一轮开圈的压缩面对的就是跑完的轮。终止语义一个字没动。 |
| `max_tokens_tool_use_dropped` 事件 | `onEvent`，每一轮作废一条 | **additive（issue #1192）。** `{ type: "max_tokens_tool_use_dropped", runId?, parentRunId?, round, maxTokens?, droppedToolCalls: [{ id?, name?, toolCallKey? }] }`——响应被 `max_tokens` 截断（`stopReason: "max_tokens"`）**且**已经带上了 `tool_use` 时发出（真机形状：`writeFile` 的参数 JSON 被切半）。这一轮**整条作废**：assistant 消息从 `messages`（与 `messageRounds`）弹出、**不写消息行**（⇒ resume 重建一致），被截断的 `tool_calls` 绝不再发回上游（没有悬空的 `tool_calls` 尾巴——那正是上游 400——也不合成 `tool_result`），模型收到的是一条 `nudge` 控制消息（`meta.source: "judge-control"`）：点名被丢弃的块、写进**实际**的 `maxTokens` 数值，并要求拆小批次重发。`toolCallKey` 取**流式阶段已绑**的那个（`src/tool-fact.js` 的 `peek`，绝不新分配），宿主的流式 `tool_call` 卡片因此能收口；`maxTokens` 推不出时不写该键。纯文本 `max_tokens` 截断（无 `tool_use`）续写循环一字不动；连续 3 次作废走既有 `continuation_exhausted` 终局。 |
| `user_turn_guard_unrecoverable` 事件 | `onEvent`，每个退到守卫最后一格的请求视图一条（也就是每次 provider attempt 一条） | **additive（issue #296）。** `{ type: "user_turn_guard_unrecoverable", runId?, parentRunId?, round, channel: "chat" \| "chatStream", reason: "empty_view" \| "no_user_turn" \| "invalid_view", detail: string }`——请求视图的 user 轮不变量退完了所有退让格：`ensureUserTurnView` (`src/loop/request-user-view.js`) 在请求视图里找不到可用的 user 轮，**并且**未折叠的源视图里也没有可回补的 user 轮，于是这个请求**原样发出**——引擎既不伪造一条 user 轮，也不抛错。要求 user query 的上游会回 `400`；本事件在**那个请求发出之前**就到，因此它是「失败」与「原因」之间的 join 键（#296 之前这一格被滤掉，对外完全无痕）。`reason` 是子原因：`empty_view`（视图空了）、`no_user_turn`（非空但没有真 user 轮——纯 `tool_result` 载体不算）、`invalid_view`（有 user 轮但 `tool_use`/`tool_result` 配对非法）。`detail` 首句是宿主可直接断言的固定原文。另外两个守卫动作（`preserved_latest_user_turn` / `abandoned_fold`）照旧落进 `compactionStats.userTurnGuard`、永不发本事件；本事件**刻意不写进** `compactionStats`——它可能在一轮**完全没有压缩**时触发，写进去会让「这一轮到底有没有折叠」不可判读。 |
| `host_steer_injected` 事件 | `onEvent`，轮边界注入成功一次一条 | **additive（issue #753 C1）。** `{ type: "host_steer_injected", runId?, parentRunId?, round: number, chars: number }`——`capabilities.hooks.nextUserTurn` 回了非空字符串，引擎把它当成**轮边界**上的一条真 `role: "user"` 轮追加：在 `throwIfAborted(signal)` 之后、轮切片（`const roundStart = messages.length`）开窗之前。这个位置就是契约本身：注入那条落进**下一轮**的轮记录，因此不需要另开一行 `:control:`，resume 后也当作普通 user 轮读得到（`store.load()` 读得到正文；账本行是带 `seq` 的 `kind: "message"`，不是 `:control:` 行）。`round` 是被问的那个轮边界（正文由紧接着开启的那一轮消费，那一轮的 `round_start` 带的是 `round + 1`）；`chars` 是注入文本的长度。档位 `fact`——见事件分级表。静默回绝是设计：`null` / `undefined` ⇒ 无事件、无行、账本逐字不变；抛错或返回非字符串记进 `diagnostics.steer.rejected`，并走 `reportObserverError(..., { channel: "nextUserTurn" })`，口径同 `finalGuard` 校验失败——**绝不**改终局。 |
| `finalTextShape` 结果键 + `final_text_textualized_tool_call` 事件 | 每一条**非抛错的 `finish()` 路径**上的 `result.finalTextShape`——凡经 `finish()` 收尾的终局都带：`end_turn` *以及* `max_rounds_cap` / `final_guard_unverified` / `no_tool` / `stall` 同样带键、同样发事件（`test/loop-final-text-shape-862.test.js` 钉住了 `max_rounds_cap`）；`failed` / `aborted` 走 `fail()` / 中止，既无该键也无该事件；`onEvent` 每次终局至多一条（resume 重跑是新的终局，会再发一条） | **additive（issue #862，修法 A）。** 有些上游/网关把 tool call 编进了 `content`，引擎最后一轮看到的就是「无 `tool_use` + `end_turn` + 正文非空」，于是被判 `completed`，而它交付的其实是一次**被文本化的调用**。**终稿正文**命中共享特征集时 `result.finalTextShape` = `{ textualizedToolCall: true, marker: string }`；**缺席就是未命中** —— 这个键绝不写成 `false`，与 `finalTextFallback` 同一条「没事实就没键」的口径。`marker` 是命中的那条特征**原文**（按清单顺序取第一条 = 优先级）。配套事件带 `{ type: "final_text_textualized_tool_call", runId?, round, marker }`。**两者都不改任何终态语义**：`termination.reason` 仍是 `end_turn`，`rounds` / `usage` / `verification` 一个字节都不动。（「把这种正文挡在终局门外」是修法 B，而修法 B 已以 issue #865 落地——它拒的是 **`judge_done` 那道停门**，不是终局：普通 `end_turn` 的 run 仍会把这段正文当终稿收下，所以 `termination.reason` 仍是 `end_turn`、本键的含义也不变。）特征集以 `DEFAULT_TOOLCALL_MARKERS` 出口 （`src/loop/final-text-shape.js`，包根再导出一份），正是为了让宿主删掉**自己那份特征集与匹配口径** —— 两个真相源是那张票写死的禁止项。宿主**必须留下的**：`parseToolCallMarkers`（env 解析期那道形状闸）与 `TEXTUALIZED_MARKER_MAX_CHARS` 上界截断 —— kit 版两者都无对应（没有 env 面、没有 120 字符上界，且 `detectTextualizedToolCall` 返回 `string|null` 而不是宿主那个 `{ hit, marker, chars }`）。匹配前先跑 `stripCode`，所以 **围栏代码块或行内码里**引用的标记**不算命中**。 |
| `extensionCount` / `maxExtensions` 结果键 | 每一条**非抛错的 `finish()` 路径**上的 `result.extensionCount` 与 `result.maxExtensions`（含 `max_rounds_cap`），且仅在 reflection 生效时 | **additive（issue #1219）。** 两个顶层**数字**，报的是终局时刻的**扩轮额度状态**：`extensionCount` 是本 run 真正落地了几次中途扩轮（就是 governor 消耗的那一份计数器，没有第二套账），`maxExtensions` 是本 run 配置的额度上限。**没事实就没键：** reflection 未生效时（`reflection: false`、未传且 `maxRounds` 低于自动开启阈值 16、或未传且 `ERIX_NO_REFLECTION=1`——该环境变量只闸自动开启路径，显式 `reflection: true` / `{ enabled: true }` 仍会开启 reflection）**两个键都缺席** —— 绝不写 `false` / `null`，与 `finalTextShape` / `finalTextFallback` 同一条口径。**两个键都不改任何终态语义**：`termination.reason` / `rounds` / `usage` / `verification` 与之前逐字一致。宿主的用法是在 `termination.reason === "max_rounds_cap"` 上做归因：`extensionCount >= maxExtensions` 说这次停是**扩轮额度用完**，`extensionCount < maxExtensions` 说它是其他原因（judge 一直未判 `extend`、`timeGuarded`、预算闸……）——本 issue 之前终局对象上区分不了这两件事。`test/loop-extension-terminal-fields-1219.test.js` 钉住了三格（额度用完 / 额度未用完 / reflection 未生效）。 |
| `deliverable_blind` 事件 | `onEvent`，**一个 run 至多一条**（one-shot 旗标 `deliverableBlindEmitted`，在 `runLoopState` 里，与 `finalTextShapeEmitted` 同族） | **additive（issue #881）。**「交付物判据这次判不了」现在被说出来了。发射点在 `callFinalGuard`（`src/loop/termination.js`），**紧接在** `buildFinalGuardPayload` 返回之后、宿主 `deliverables` 判据之前，载荷 `{ type: "deliverable_blind", runId?, round, execWriteCount?, execWriteUnresolvedCount? }`。判定条件**直读 payload 自己的三个盲区键**——任一成立即可：`fileWritesBlind === true` \|\| `fileWritesBlindToExec === true` \|\| `(execWriteUnresolvedCount ?? 0) > 0`（只有一个真相源：发射处不另推一份「盲不盲」）。数字键只在 payload 真带着时才写（`0` 从不写，与 payload 同口径），`runId` 只在宿主传了时才写。**故意不在 `buildFinalGuardPayload` 里发**：它是导出的**纯构造器**，测试直接当纯函数调，在里面发事件会把副作用漏给只想拿载荷的调用方。**不改任何裁决**：`createDeliverableChecks` 仍返回 `ok: true` + 一句「无法判定」的 detail（#711 的语义保留——改成 fail-closed 会把所有 shell 落盘的 run 全判红），`termination.reason` 与退出码也不动。档位 `fact`——三个计数只在载荷里，本事件是那条事实唯一的 durable 副本。**两条边界都是故意的：** (1) 它**只在配了 `finalGuard` 时**才可能发——`callFinalGuard` 本身就在 `typeof finalGuard === "function"` 那道闸后面，而交付物判据本来就挂在 guard 上，没配 guard 就没有「判不了」这回事；(2) 它**不覆盖**「模型一个写都没声明」——但注意这个前提：**只在根本没跑过 `exec` 时才成立**。跑过**只读** `exec`（`ls -la`）的 run 仍会踩到 #386 的粗旗 `fileWritesBlind`（跑过 exec + 台账空）⇒ 本事件**会**发，载荷也确实在说「判不了」。只有「既没有声明、也没跑过任何 `exec`」的 run 才是台账空 + 判据集空（空集恒真）、三个盲区键一个都不出现、**静默通过**；那是 issue #391 的另一半，**本单明确不做**。人眼面：`bin/run-event-handlers.js` 出口 `formatDeliverableBlindLine(event)`（与 `formatTextualizedToolCallLine` 同一形状、同一通道：命中⇒一行中性 stderr，否则 `null`），点名两个数字——请把它读成「别把‘台账没东西’当成‘没写文件’」，要确定交付某几个文件就声明 `deliverablePaths`（或在命令里用能解析出目标的写形态）。 |
| `run_outcome` 事件 | `onEvent`，一次 run 恰好一条——judge 从未运行的 run 同样发 | `{ type: "run_outcome", runId?, model?, judgeModel?, rounds, judgeRecordCount, termination, verification }`。成功路径在持久化落地后发，抛错路径在 `fail()` 里发；去重门保证一个 run 恰好一条。`termination` / `verification` 是 `runToolLoop` 返回值（或 `fail()` 构造出的终局）的副本。 |

**事件在本文档里住哪张表（issue #641）。** 上面那张表是**加法**事件表：只列本契约已经存在之后新增的事件，
`test/loop-event-type-surface-595.test.js` 对账的是**这些行** ↔ `LoopEvent.type` 联合。它不是完整的事件清单，
一个名字不在这张表里，不等于它不在事件面上。完整的联合在 `LoopEvent` 的 typedef（`src/loop/orchestrator.js`），
运行期每一个发射点由 `test/loop-event-type-emissions-641.test.js` 对账（循环的 `emitEvent(...)`、启动期直调的
`onEvent` 诊断、装配端口的 `port.emit(...)`，以及 `runOutcomeRecord` 事件装配 helper）。旁边还站着
第三道闸：`test/event-tier-coverage-743.test.js` 把同一批发射点与每一个名字的**保留档位**对账，
两个方向都判（issue #743）—— 那张表与它喂的那条清理判据写在「事件分级与清理判据（issue #743）」。
属于联合、但文档写在本表之外的事件：`tool_use` / `tool_result` / `tool_replay_decision_required` / `tool_output_aggregate` 在
「onEvent 工具事件字段表」；`forced_final` 在「停止与验证」一节；`final_guard_extend` 在终稿核验扩轮各节；
`context_unknown_option` 在装配端口的未知键一节；（会话续接写者的 `continuity_written` / `continuity_write_failed` 已随 issue #568/#589/#598/#640 退役）。
两道面向「⊆ 联合」的闸刻意并排：「加法表 ⊆ 联合」与「发射处 ⊆ 联合」是两个不同的真命题，一边绿从不意味着另一边也绿；
而为了同一个理由加上去的档位闸（issue #743）是**第三个**真命题，不是前两者的复述：
「每一个发射名都有一个保留档位」既不是前者也不是后者。

为什么是一条独立的终局记录，而不是把 outcome 回写进决策记录：judge 记录是 run 还在跑时
就流出、outcome 到终局才知道，回头改写已发出的记录会破掉 JSONL 的 append-only 语义（宿主
可能已在消费）。因此关联方式是 **join**：每条决策记录带 `runId`，终局记录带 outcome。
判别键：决策记录带 `kind`（`round` / `intercept`）；终局记录带 `type: "run_outcome"` 且
**不带** `kind` 与 `action`，故按 `kind` / `action` 计数或过滤决策的宿主代码不受影响。
`judgeRecordCount` 可让宿主发现掉行：它等于本 run 交给 `onJudge` 的记录条数。
续跑语义：一次 `runToolLoop` 调用发一条 `run_outcome`。续跑复用同一个 `runId`，因此一个 `runId`
可能合法地带着多条终局记录——取最后一条作为当前终局，需要逐次尝试时按 `(runId, ts)` 作键。

`run_outcome` 是既有 `onEvent` 流上的新增事件类型（additive 事件类型 = semver minor）；
没有引入新回调，因为 `onJudge` 的 payload 语义是「一条 judge 决策」，把终局裁决塞进去会让
按决策计数的宿主静默跑偏。宿主在这个终局事件上的抛错遵循统一观察者规则（issue #173）：
经 `onObserverError` 上报、绝不改变终局——审计记录不得把已跑完的 run 变成 `failed`。

字段稳定性：记录形状是宿主消费面，因此字段只 additive 演进——只会新增可选字段，同一主版本内
不重命名、不改型、不删字段。该档案仍是 debug/分析面，不是完成证书：循环依旧不仲裁完成（见「终答核验」）。

## 终止裁决决策表（issue #170）

宿主应该能不读循环就判断一个终局该怎么办。下面每个机制写的都是**同一个**
`termination.reason` 字段，但一个 run 里只能有一个机制获胜：它们是有序且互斥的。
行号引用是实现真相；代码与本表不一致时，代码是对的，本表就是 bug。

返回路径上可枚举的 reason 共 9 个（`runToolLoop`，`src/loop/orchestrator.js`）；
`persistence_failed` 是第十个，且只在抛错路径出现，另加第十一个 `run_id_not_fresh` 与第十二个 `run_id_occupancy_unknown`（都属 issue #1263，见「runId 生命周期」段），
两个都只在抛错路径上出现，所以也列出。`truncated` 恰好
对 `max_rounds_cap`、`continuation_exhausted`、`stall`、`final_guard_unverified` 为
`true`——这条成员判定就是 `TRUNCATED_TERMINATION_REASONS`（`src/loop/termination.js`）。

| `termination.reason` | 触发机制（file:line） | 在优先级链中的位置 | 宿主开关 | 推荐宿主动作 |
|---|---|---|---|---|
| `end_turn` | 治理层 stop `completion`（`src/reflection/governor.js`）或兜底 stop `complete`（`src/reflection/governor.js`），均由 `terminationReasonForAction`（`src/loop/termination.js`）映射。输入：`shouldContinue`（`src/loop/orchestrator.js`）、`completionSignalDetected`（来自 wrapup 信封 `done:true`、`completion.signals` 关键词命中，或 LLM 归一化器（`src/loop/orchestrator.js` 的 end-turn 收尾块，内部调 `normalizeWrapupText`（`src/reflection/wrapup.js`））） | 轮内优先级**最低**的 stop——其余 stop 与 nudge 都先被试过，且本轮 judge 可以用 `judge_done` 抢走它（`callRoundJudge`（`src/loop/judge-runner.js`）） | 不可关（它是正常成功出口）。`wrapup:false` 拆掉 JSON 信封通路（`src/loop/orchestrator.js`）；`completion:{signals:[…]}` 拓宽关键词探测（`src/loop/orchestrator.js`） | **接受**，但必须先看 `verification.status`——`end_turn` 本身不是交付证明 |
| `judge_done` | 本轮 judge `done:true` 且 `confidence >= 0.7` 且发生在 end-turn 轮（`isEndTurn`（`src/loop/orchestrator.js`）），映射在 `terminationReasonForAction`（`src/loop/termination.js`）。**issue #473 起**还要求被判的那一轮产出了**交付物**（`text`）块，或模型自己的信封没有写 `done:false`——见上文轮内链条第 6 步；**issue #865 起**，一段内容是被文本化的工具调用的 `text` 块**不算**这种交付物块 | 轮内**最高**的 stop：先于治理层评估，因此压过 stall 与 completion | `reflection:false`、`reflection:{roundJudge:false}`、`ERIX_NO_ROUND_JUDGE=1`、`ERIX_NO_REFLECTION=1`（`src/loop/orchestrator.js`）。注意 `maxRounds >= 16` 时 reflection 默认自动开启（`src/loop/orchestrator.js`、`DEFAULT_REFLECTION_MIN_ROUNDS`（`src/loop/reflection.js`）） | **先接受再核验**：这是模型侧的主张而不是检查。交给下游前先过 `finalGuard` / CI |
| `no_tool` | 治理层 stop `noTool`（`src/reflection/governor.js`），门在 `noToolRound`（`src/loop/orchestrator.js`）且连续数 `>= maxNoToolRounds`（默认 3，`maxNoToolRounds`，`src/loop/orchestrator.js`） | 在 completion stop 之下、`complete` 兜底之上 | `completion:false` 使 `noToolRound` 恒为 `false`，此 reason 因此**不可达**，run 会改以 `end_turn` 结束；`completion:{maxNoToolRounds:n}` 可调阈值（`0` 为首次即停） | **重试 / 重新提问**：既没声明完成、`truncated` 又为 `false`（什么都没被截断）——它只是在散文里空转。反复出现则告警 |
| `stall` | 同一工具调用签名在处理窗口内重复（`stallWindow`（`src/loop/orchestrator.js`））叠加 streak 累加（`stallStreak`（`src/loop/orchestrator.js`）），stop 在 `decideRoundAction`（`src/reflection/governor.js`），`STALL_STREAK_LIMIT` = 3（`src/reflection/governor.js`），映射在 `terminationReasonForAction`（`src/loop/termination.js`） | 仅次于 `continuation_exhausted` 的 stop；设计上就高于收尾/错误重复 nudge，不能被饿死——这个排序就在 `decideRoundAction`（`src/reflection/governor.js`）里 | `stallDetection:false` 使其**不可达**（`errorHashes`，`src/loop/orchestrator.js`）；`stallDetection:{window,mode}` 可调；`ERIX_STALL_MODE` 覆盖 mode（选项为 `false` 时不覆盖） | **告警 + 换思路重试**：`truncated:true`，不要把文本当答案接受。宿主自己的重复检测应当在这一点上触发 |
| `continuation_exhausted` | provider 连续返 `max_tokens` 且补全预算耗尽（`continuationExhausted`，`src/loop/orchestrator.js`，读它的 token 补全循环）；治理层 stop `cap`（`src/reflection/governor.js`）被映射成本 reason，**优先于** `max_rounds_cap`（`src/loop/termination.js`） | 两个治理入口的**首要**检查——链顶 | `maxTokenContinuations`（`messageRounds`，`src/loop/orchestrator.js`，**引擎内部默认值 3**——#229 之后宿主无法设置；`0` 会使首次 `max_tokens` 就终局） | **用更多输出空间重试**（抬高 `maxTokens`/`maxOutputTokens`），或接受部分文本并告警；`truncated:true` |
| `max_rounds_cap` | 轮循环把 `effectiveMaxRounds` 跑完（`runToolLoop`，`src/loop/orchestrator.js`，最后一轮之后的收尾）。issue #1219 起，**不能扩轮**时的收口也在这里（额度用完，或 `effectiveMaxRounds` 已达 `maxRoundsCap`）：`decideWithEvaluation`（`src/reflection/governor.js`）这种情况下**不再**在 `nearLimit` 停，而是交给 `decideRoundAction`，把剩下的预算跑完。governor 里唯一剩下的 `cap` 停是 `continuationExhausted` 那一条，而 `terminationReasonForAction`（`src/loop/termination.js`）会**先**把它映射成 `continuation_exhausted` | 在最后一轮之后、任何停止后核验结论生效之前 | `maxRounds`（必需选项）；扩轮余量走 `reflection:{maxExtensions, maxRoundsCap, extensionStep}`（`termination`，`src/loop/orchestrator.js`）；`ERIX_NO_REFLECTION=1` 关掉自动 reflection | **续跑或按部分交付记账**：用多轮续跑契约继续，否则拿部分结果记账并告警；`truncated:true` |
| `final_guard_unverified` | 配了 `finalGuard` 且它没能认证：不可续跑降级（`FINAL_GUARD_NON_CONTINUABLE_REASONS`（`src/loop/termination.js`））、修订次数触顶（`finalGuardRetryLimit`（`src/loop/orchestrator.js`））、或轮循环跑完的收尾（`forceFinalIfNeeded`（`src/loop/termination.js`））。只对 6 个 guard 适用 reason 生效（名单在 `FINAL_GUARD_TERMINATION_REASONS`（`src/loop/termination.js`）），且仅当 `finalGuard` 是函数（`src/loop/orchestrator.js`） | 严格位于 stop 之后的**后阶段**：它替换 reason，不介入轮内治理 | 整体不传 `finalGuard`（此时 `verification` 为 `skipped` / `no_final_guard`（`src/loop/orchestrator.js`））；`finalGuardMaxRetries` 调修订上限（默认 2，`budgetRounds`，`src/loop/orchestrator.js`） | **不得当已验事实消费**：`verification.status === "unverified"`（`non_continuable` / `max_retries`）。转人工复核或测试系统 |
| `aborted` | 终局 `fail`（`src/loop/orchestrator.js`）路径且宿主 signal 已 abort | 在抛错路径上压过失败分类——信号先被检查。issue #173 之后，宿主回调无法靠抛错抵达本行：`signal.abort()` 是回调侧唯一的触发器，上面那条 issue #180 载荷规则对它照常生效。issue #282 之后，同一个检查也跑到终局 `stop` 分支的入口以及 `finish(reason)` 之前，因此「终局前的增值调用」（end-turn judge / finalGuard）再也不能把用户的中止改写成 `judge_done` 或 `final_guard_unverified`——见「终局前的增值调用在中止时的行为（issue #282）」 | 没有可关项：触发者是宿主自己的 `AbortSignal` | **记账，不自建重跑**：读 `error.usage` / `error.rounds` / `error.finalText`（issue #180）与 `termination.partial`；是用户要停的。**静默** run 不再必然落到这一行：issue #441 之后 CLI 接上了引擎的可重试相位截止，静默在重试用尽后以 `failed` / `errorCode: "timeout"` 收尾（见「静默是一条可重试的截止」）；本行现在的含义是「信号真的被 abort 了」——宿主动的手，或者没有任何相位截止能先响时 idle 看门狗动的手；看门狗动的手时，载荷仍以 `code: "idle_timeout"` 挂在抛出的错误上（issue #440，见「CLI 的 idle 判死保留载荷」） |
| `failed` | run 生命周期内抛出的任意错误，经 `fail`（`src/loop/orchestrator.js`），汇进 `fail` 的那个轮循环 catch，并透传 `termination.errorCode`（由 `withErrorCode`（`src/loop/termination.js`）挂上）；宿主观察者抛错不再是它的来源之一（issue #173） | 兜底：轮根本没跑完，因此压过任何尚未完成的治理决策 | `retry:{attempts, backoffBaseMs, backoffMaxMs}` 决定到这步前重试多少（`src/loop/orchestrator.js`）；reason 本身不可关 | **按 `termination.errorCode` 分流**（issue #176）：可重试（`timeout`、`rate_limited`、`server`）→ 退避重试；`auth` → 告警并停；`invalid_request` / `not_found` / `conflict`（issue #179）→ 去修请求体、模型名或冲突的资源，重发同一份 payload 帮不上忙；`unknown` → 转去查 `termination.detail` |
| `persistence_failed` | 同一个 `fail`（`src/loop/orchestrator.js`）路径，在错误携带持久化信息时被选中，并额外挂上 `operation` / `phase` / `sideEffect`（`src/loop/orchestrator.js`） | 替换 `failed`，不会反向发生；不带 `errorCode`（该字段为 `failed` 专属） | `persistence:"none"` 直接移除 transcript 写入路径；可选 store 能力是降级而非失败（见能力分级） | **告警**：副作用被跟踪过，所以这是完整性信号（ADR-013），不是重试候选 |
| `run_id_not_fresh` | 在第一轮之前、也在任何写入之前抛出（`src/loop/run-start-guard.js`，经 `src/loop/orchestrator.js` 同一个 `fail` 路由），在**不续跑**的新起发现该 `runId` 的账本非空时被选中；额外挂 `runId` / `nonEmptyChannels` / `ledgerRowCounts`，错误自己的 `code` 重复同一个值 | 是对 **runId 的拒绝**，不是 store 故障：store 把每个读都答上了，所以它故意**不带** `operation` / `phase` / `sideEffect`（那三格为 `persistence_failed` 专属） | `resume === true` 时永不出现；`persistence:"none"` 时永不出现；空账本上永不出现；恢复行通道的三个方法全缺（`appendRecoveryRow` / `listRecoveryRows` / `clearRecoveryRows`）时那条通道直接跳过——它对 `nonEmptyChannels` 不贡献任何东西，而 `load` / `loadEvents` 照旧各自计数 | **改身份**：要么递 `resume: true` 接着这条 lineage，要么给新一代换一个**新 `runId`** —— 同一个组合重试只会再拒一次，而期间盘上什么都没写 |
| `run_id_occupancy_unknown` | 在同一处抛出，在**不续跑**的新起发现恢复行通道**有方法面却没有读口**（缺 `listRecoveryRows`，而 `appendRecoveryRow` **或** `clearRecoveryRows` 在场）时被选中：占用未知，而这不等于空；额外挂 `runId` / `unknownChannels` / `ledgerRowCounts`（没读过的表报 `null`，绝不报 `0`） | 同样是对 **runId 的拒绝**，不是 store 故障 —— 不带 `operation` / `phase` / `sideEffect`。「看见非空」**优先于**「读不准」：另一张表已被看见非空时用的是上面那一格 | **两条出路**：在 store 上把 `listRecoveryRows` 实现出来，或者给这一代换一个**新 `runId`**（第三条是 `resume: true`：明说这次就是续跑） |

**空的 `content` 数组在轮的两侧不是同一个事实。** **user** 侧 `content: []` 是**块数组**里唯一一种
没有文字、却仍算真 user 轮的形状——字符串一律算（空字符串、全空白也算）——而纯
`tool_result` 载体不算；判据在 `isRealUserTurn`（`src/loop/request-user-view.js`）。
**assistant** 侧的空 `content` 则是一条无进展轮，不是 user 轮：
引擎把这条空 assistant 消息留在模型上下文里并落盘，治理层把它记在无进展（`no_tool`）
连击上——先有过真工具轮 ⇒ `no_tool`，一轮工具都没有 ⇒ 跑满 `max_rounds_cap`。
它**到不了**上表里的 `stall`：那条由重复的相同工具调用签名驱动，空数组产生不了签名。
这里也**不承诺上游**接受空 `content` 数组——这个形状没在真 relay 上量过，宿主把它发出去
就自己承担这个风险。

### 核验状态与 CLI 退出码

核验结论与终局 reason 是两个独立的轴：`end_turn` 可以 `unverified`；而
`max_rounds_cap` / `stall` / `continuation_exhausted` 只能以 `skipped` 或 `error`
收尾——配了 guard 之后它们拿不到 `verified`，因为 guard 对这三个 reason 返回
`accept` 也仍然以 `final_guard_unverified` 终局（`FINAL_GUARD_NON_CONTINUABLE_REASONS`（`src/loop/termination.js`））。
CLI 映射在 `exitCodeForVerification`（`bin/cli.js`）：

| `verification.status` | 含义 | 实际会看到的 `verification.reason` | CLI 退出码 |
|---|---|---|---|
| `verified` | 已配置的 guard 接受了一份终答 | —（无 reason 字段） | `0` |
| `skipped` | 什么都没查——**不是**「答案对」的主张，不得改写成 `verified` | `no_final_guard`（`src/loop/orchestrator.js`）；CLI guard 的 `no_capture_evidence`（`bin/final-guard.js`）/ `no_extractable_candidates`（`bin/final-guard.js`） | `4` |
| `unverified` | 核验执行了但未通过 | `non_continuable`（`src/loop/orchestrator.js`）、`max_retries`（`src/loop/orchestrator.js` 里 `finalGuardRetries >= finalGuardRetryLimit` 那一支） | `2` |
| `error` | guard 抛错、返回非法裁决或超时（对可用性 fail-open，但永远不会变 `verified`） | `timeout` 或 `error`——两者都由 `errorReason`（`src/loop/termination.js`）决出 | `3` |

`exitCodeForVerification` 对其他任何 status（包括根本没有 `verification` 对象）都返回
`0`，所以**退出码 0 本身不是已验答案的证明**——请读 `verification.status`。

**失败终局**自 issue #661 起有自己的退出码：`termination.reason === "failed"` 的 run 退出 **`5`**
（`bin/cli.js` 的 `exitCodeForRunFailure`），那是失败信号，不是核验结果。#661 之前它退 `1`——
与用法错误同码，于是脚本化调用方只能靠 stdout 里那句 `termination=failed` 才能把「跑完但没核验」
（`4`）与「真的失败了」分开。`aborted` 的 run 与 run 开始前就抛的错（用法错误、会话不存在）仍是
`1`；`5` 与 `2` / `3` / `4` 永不重叠。

### 机制优先级与互斥关系

同一个轮次内只有一个机制能拍板，顺序如下
（`judge_done`，`src/loop/orchestrator.js`、`decideRoundAction`（`src/reflection/governor.js`）与
`decideWithEvaluation`（`src/reflection/governor.js`）、`terminationReasonForAction`（`src/loop/termination.js:114`））：

1. **token 补全边界**——连续 `max_tokens` 响应置上 `continuationExhausted`，它是两个
   治理入口的首要检查——`decideRoundAction`（`src/reflection/governor.js`）与
   `decideWithEvaluation`（`src/reflection/governor.js`）。因为
   `continuationExhausted` 在 `cap` 映射到 `max_rounds_cap` 之前被检查（`src/loop/termination.js:119`），
   由输出截断引起的 `cap` stop 报的是 `continuation_exhausted`，**永远不会**是
   `max_rounds_cap`。
2. **stall stop**——`decideRoundAction`（`src/reflection/governor.js`）里的 stall 分支——故意高于收尾 nudge 与错误
   重复 nudge，以免真打转被低优先级 nudge 拖到退化成 `max_rounds_cap`。
3. **wrapup 声明**——`done:true` 信封会压住 `shouldContinue` 并置上
   `completionSignalDetected`（`src/loop/orchestrator.js`），这既产生
   `completion` stop（`src/reflection/governor.js`），又使 `noToolRound`（`src/loop/orchestrator.js`）
   为假。**声明完成与 `no_tool` 因此互斥。**
4. **completion 关键词兜底**——同样这个信号，在没解析出信封时来自
   `completion.signals` 命中终答文本（`src/loop/orchestrator.js` 的 end-turn 收尾块），或来自
   end-turn 轮完全拿不到 JSON **且文本非空**时的 LLM 归一化器（`src/loop/orchestrator.js` 的 end-turn 收尾块，开关是
   `reflection.wrapupNormalize` / `ERIX_WRAPUP_NORMALIZE=1`）。
5. **`no_tool` stop**——只在什么都没声明完成且本轮没调工具时可达
   （`noToolRound`（`src/loop/orchestrator.js`））。
6. **judge 的 end-turn 评估**——`judge_done` 在治理层**之前**被评估
   （`callRoundJudge`（`src/loop/judge-runner.js`）），因此在其生效的那一轮压过 2-5；它要求
   `isEndTurn`，即 `stopReason === "end_turn"` 且无工具调用
   （`src/loop/orchestrator.js`）。工具轮因此永远不可能产生 `judge_done`；
   `max_tokens` 轮也不可能同时产生 `judge_done` 与 `continuation_exhausted`
   （映射先优 `judge_done`，见 `terminationReasonForAction`（`src/loop/termination.js`））。
   **issue #473 起这条停门多了一道前置判据：`done:true` 本身不是停机许可**——引擎还要问
   「本轮这段文本到底是不是被声明为交付物」。这套分类是**渲染器自己的那一份**、只有一处实现
   （`src/reflection/judge.js` 的 `deliverableKindOfBlock` / `roundDeliverableFacts`，与
   `renderConversation` 把块标成 `### assistant` 还是「内部自述，不可作为事实依据」用的是同一个
   函数），所以评审输入与停门不可能对「什么算交付物」给出两种答案。两类会拦住停门：
   **（a）没有交付物正文**——被判的那一轮里 assistant 的非空 `text` 块为 0，评审能读到的只有
   `reasoning`，而渲染器自己声明它不可作为事实依据；**（b）自承缺项**——模型自己的收尾信封写着
   `done:false`（只在收尾协议开着时存在）。自报只能**否决**、不能**授予**，与提示词里那句
   「不要相信模型自报」是同一条单向规则。提示词点名的第三类「还需要再跑一步」**不需要**单独判据：
   `isEndTurn` 已经把任何带 `tool_use` 的轮次排除在外，那种轮次根本到不了这道门。
   被拦下的裁决**降级成一次 nudge，而不是被改写**：`done` 与 `confidence` 一字不动（issue #473
   明确禁止动评审的评分模型与阈值），循环带着一条点名原因的引擎控制消息继续，下一轮真交付了照样
   可以走到 `judge_done`。降级**每 run 只给一次**（`src/loop/orchestrator.js` 的
   `JUDGE_DONE_GAP_NUDGE_LIMIT`）；配额用完之后回到 #473 之前的行为，包含 issue #467 的强制收尾
   ——所以「`judge_done` 的 run 终局正文不再为空」这条保证是被**保住**的，不是被换掉的。同一份
   分类也**喂进**评审提示词（`buildJudgePrompt` 的 `facts` 入参：块数、字符数、`stop_reason`，外加
   一条把「正文块为 0」绑到 `done:false` 的规则），于是模型侧结论与机器侧闸门读的是同一组事实；
   不传 `facts` 的调用方拿到的提示词与今天**逐字相同**。可观测面跟着真实决策走：被降级的那一轮
   `onJudge` 记录报的是 `action: "nudge"`，不再是「run 明明没停、记录却说停了」的 `judge_done`。
   **issue #865（#862 修法 B）在这**一条分类轴上扩了第四格——它没有新增第四道门。**一段正文是
   **被文本化的工具调用**（上游把这次调用编进了 `content`，所以那一轮看上去真的就是「无
   `tool_use` + `end_turn` + 正文非空」）的 `text` 块，现在归 `textualized_tool_call` 而不是
   `deliverable_text`，而 `roundDeliverableFacts`（`src/reflection/judge.js`）把它挡在
   `deliverableBlocks` / `deliverableChars` / `latestDeliverable` 之外，只在**新增的加法键**
   `textualizedBlocks` 里数它（只数 assistant——与 `deliverableBlocks` 同一条角色口径，于是
   `deliverableBlocks + textualizedBlocks` 恒等于 #865 之前的 `deliverableBlocks`）。停门本身**没有
   新增分支**：`judgeDoneBlocker`（`src/reflection/judge.js`）读的还是 `hasDeliverable` 那一格，所以
   「本轮唯一的正文是一堆标记」现在落上面的（a）类——**先吃一次 nudge；配额用完之后该轮才真地
   `judge_done`**。用完就放行是**故意**的（不设限的降级会把剩下的轮次全烧在同一判据上），而那条
   nudge 会报出段数与标签，因为只说「你没写正文」会把模型指错方向——它写了字，只是写的不是交付物。
   `renderConversation`（`src/reflection/judge.js`）**照样渲染**这类块，用的是中性标签
   `TEXTUALIZED_TOOL_CALL_LABEL`（`src/reflection/judge.js`）：评审要看得见它，否则无从知道为什么
   没交付，而这个标签既不报失败也不报结论（**没新增** `termination.reason` 取值，也没新增终态）。
   **没动的那一半**才是宿主需要重新学的事：角色是 `user` 的这类块**照旧**占「第一条 user 正文 =
   任务」那个名额（任务正文里裸写一个 `<invoke` 是合法的），而在围栏代码块或行内码里**引用**的标记
   根本不算命中——判据**逐字**走 `textualizedToolCallField`（`src/loop/final-text-shape.js`），
   连它的 `stripCode` 一起走；而普通的 `end_turn` 终局也一点没动，所以 `termination.reason` /
   `rounds` / `usage` / `verification` 与 `result.finalTextShape`（修法 A）的形状都在原处。
   可观测面与提示词也按同一条口径保持纯加法：计数不为 0 时评审提示词才多那一段，而 `facts` 入参是
   #865 之前形状的调用方，拿到的 `judgeDoneBlocker` 文案与 #473 **逐字相同**。
   前后对照实测（fake provider + fake judge 恒判 `done:true / 0.85`，每组 5 个 run）：泄漏的终局那一轮
   从「均 2 轮 / 0 次 nudge」变成「均 3 轮 / 5 次 nudge」，而之后真的补出交付的那组从「终稿仍是标记 5/5」变成 0/5，
   正常交付那一组一格未动。
7. **停止后验证**——stop reason 定下来后，可能多一次强制收尾的 provider 调用。
   资格是**一个状态、不是 reason 白名单**（issue #475）：三条不可续跑的 reason
   （`max_rounds_cap` / `stall` / `continuation_exhausted`）沿用下面更严的截断判据，
   其余 reason —— `judge_done`（issue #467）、`end_turn` / `no_tool`（issue #475）、
   以及后续版本新增的任何 reason —— 只过一个判据：整个 run 一个字都没写过。
   ⇒ 新增 reason 天然被覆盖，不必再「记着回来贴一条」。对那三条截断 reason，
   这次调用是否发出，
   由下面更严的那条判据决定：`hasFinalDraft`（`src/loop/termination.js`）为假时——
   也就是这个 run 本来会以零终稿收场时（强制收尾在 `forceFinalIfNeeded`（`src/loop/termination.js`）里）——才发。
   发完之后 `finalGuard` 才可以 accept / skip / revise / 失败。`revise` 不是终局：它注入一条用户消息，本轮治理重新开始
   （`appendEngineMessagesToTranscript`（`src/loop/orchestrator.js`））。修订重试次数受 `finalGuardMaxRetries`
   约束（默认 2，`budgetRounds`，`src/loop/orchestrator.js`），guard 自身超时默认 30s
   （`budgetRounds`，`src/loop/orchestrator.js`）。
   **覆盖 ≠ 安全（issue #475 §2）**：`FINAL_GUARD_TERMINATION_REASONS`
   （`src/loop/termination.js`）**含** `end_turn` 与 `no_tool`，宿主只要接了
   `finalGuard`，这两格本来就一直在跑 guard。guard 若以交付物为据，哑局会被拦下；
   guard 若只是 `finalText.trim() !== ""` 的橡皮章，它会把哑局一并洗成 `verified`。
   ⇒ 把「guard 覆盖了这两格」读成「这两格是安全的」，就是本条要拦的那个错。
   强制收尾产出的正文是**只在 payload 面**的（issue #467）：它经 `result.finalText`
   到达宿主，另在账本里多出一条由 `appendEngineMessagesToTranscript`
   （`src/loop/orchestrator.js`）写的行，而这条行的 `roundKey` 与最后一条轮记录
   **相同**——只有 `dedupKey` 能区分两者——并且它**从不经事件**到达宿主：`forced_final`
   只带 `{type, round, reason}`，`run_outcome` 不带 `finalText`。因此只按事件渲染的
   宿主，修完之后仍然会把评审卡当成最后一条可见内容。又因为 `accept` 永远不得建立在
   `finalText` 非空之上（见 `S6a`），宿主侧的验收判定必须读 `termination.forcedFinal`。
   如果那一发收尾**仍然没有正文**（空白也算空），引擎**不再问第二发**（issue #476）：
   此时 `result.finalText` 是一条固定的引擎兜底文案 —— 常量 `FORCED_FINAL_FALLBACK_TEXT`
   （`src/loop/termination.js`），它只陈述「收尾未产出正文」这个事实 —— 同时
   `result.finalTextFallback` 为 `true`，宿主不必比字符串就能分清「引擎兜底」与「模型正文」。
   兜底在 `finalGuard` **之后**落地（它从不进 guard 的 payload，也不进 `deliverables` 的
   `check`），因此它不会让 `verification` 变好（没接 guard 仍 `skipped`，guard 没过仍
   `unverified`）；它也不写进 `messages` / 账本 —— 那两处保持模型真正产出的那份。
   第三种「终稿不是一个结论」的形态只**上报不改写**（issue #862）：终稿正文命中共享的
   「文本化工具调用」特征集时，`result.finalTextShape` = `{ textualizedToolCall: true, marker }`
   —— run 仍然以 `end_turn` 收场，因为「这种正文不许终局」从来不是本键的决定（issue #865 从它手里
   拿走的是**停机许可**，不是终局：见轮内链条第 6 步）。
   键**缺席就是否定答案**，它不会是 `false`。
8. **`fail()` 分类**——任何时刻抛错都会用 `aborted`（信号已置）或 `failed` /
   `persistence_failed` 替换掉上面全部（`fail`（`src/loop/orchestrator.js`））。

**中途「目标已达成」 advisory —— `reflection.judgeDoneAdvisory`（issue #322）。**
透明拦截审计若判定 `done: true` 且 `confidence >= 0.7`，今天只有人能看到：
`directionHintText`（`src/loop/reflection.js`）只对 `off_track` 产文本，那条 `reason`
从未进过后续任何 provider 请求。开启该子键后（默认 `false`），这条判定会额外把评审意见
回灌给**主模型**：由 `judgeDoneAdvisoryText`（`src/loop/reflection.js`）生成一条合成的
`user` 文本消息，经 `offerJudgeDoneAdvisory`（`src/loop/run-snapshot-executor.js`）的**单槽**
收下，由 `flushJudgeDoneAdvisory`（`src/loop/orchestrator.js`）在两个 flush 点（正常轮与
resume）投递——同一套策略、同一个槽。宿主可见的保证：

- 消息带 `meta.source: "judge-control"`，因此 `renderConversation`
  （`src/reflection/judge.js`）继续把它排除在外：主模型读得到，judge 读不回自己的意见。
  没有新增 marker 值，排除判据也没改成集合；
- 它是**意见**：不拦任何工具调用、不提前结束任何一轮、不进 `tool_result`。开与关之间
  `termination`、`tool_result` 事实链、usage、工具执行次数完全相同；判定达成后继续扫尾仍是
  合法状态；
- **单槽而非队列**：同一轮多次「达成」覆盖待投递文本而不是追加，因此没有每轮上限、没有合并
  计数、也没有按 transcript 的终身额度；它刻意不进方向提示那条 FIFO，也不参与它的每轮 2 条合并；
- judge 的 `reason` 截断到 200 字符、整条 advisory 截断到 400 字符
  （`JUDGE_DONE_ADVISORY_REASON_LIMIT` / `JUDGE_DONE_ADVISORY_LIMIT`，`src/loop/reflection.js`）；
  文案明写这条主张**未独立核验**，并要求「已满足就只做交付总结、不要新增工作；有缺项就只补必要项」，
  绝不出现「已核验/已验证」；
- 同一个子键同时门控 `directionHintText`（`src/loop/reflection.js`）里 `uncertain` 的**中性**文案：
  关闭时 `uncertain` 依然一条方向提示都不产、provider 请求序列与不开本选项时**逐字相同**；开启后
  `uncertain` 不再被说成「当前路线可能偏，可考虑换思路」（那句会诱导模型多做路线尝试）。
  两种情况下 `off_track` 的文案与注入时机都不变；
- 非布尔值在启动期抛 `TypeError: reflection.judgeDoneAdvisory must be a boolean`，且不新增任何
  judge 调用；
- 已知毛刺（本单刻意不修）：待投递的 advisory 不属于 run snapshot，因此若在一次 flush 发生之前
  resume，这条意见会丢失。

## Reflection 决策解析（issue #305）

`parseReflectionDecision`（`src/loop/reflection.js`）把 reflection 模型的一次回答
解析成治理器要消费的决策对象。它是**宿主可见 API**：包入口（`src/index.js`）与
`src/loop/orchestrator.js` 都把它再导出出去，而引擎自身从不调用它。

**JSON 抠取用的是顶层平衡扫描**，不是贪婪正则。扫描只有一处实现 ——
`jsonCandidates`（`src/text/json-candidates.js`），从收尾 JSON 解析器
（`tryParseWrapupJson`，`src/reflection/wrapup.js`）逐字提取而来，后者的行为
一字未改 —— 于是本包里两个「模型 JSON 解析器」不再对「对象到哪里结束」各持一说。
该扫描感知字符串与转义，**只**产括号深度归零的对象，外层未闭合的对象**一个都不产**。

| 字段 | 取值 | 模型没写这个字段时 |
|---|---|---|
| `progress` | 来自 `progress` 的有限数 | `undefined` |
| `stalled` | 只有字面 `stalled: true` 才是 `true` | `false` |
| `continueFlag` | 只有字面 `continue: true` 才是 `true` | `false` |
| `stallPattern` / `reason` / `plan` | 该字段的 `String(...)` | `""` |
| `via` | `"json"` 或 `"prose_fallback"` | 恒在 |

`via` 声明的是取值**来源**，不是 schema 结论：`"json"` 表示值来自可解析的顶层对象，
`"prose_fallback"` 表示值来自对整段文本的关键词匹配。六个字段**全部可缺省**，
所以 `{"progress":3}` 这样的半集是合法决策，仍走 `"json"` 路径。只有一处刻意例外：
顶层对象解析成功却**一个都不含**
`progress`/`stalled`/`continue`/`stallPattern`/`reason`/`plan` 时，什么都搬运不过来，
结果按 `"prose_fallback"` 上报。

修好之前用的是贪婪 `/{[\s\S]*}/`：尾话里出现一对花括号（散文里的 `{plan}` 占位符、
```` ```json ```` 围栏后面跟一句说明、或者并列的两个顶层对象）就会抠出一坨解析不了的东西；
`JSON.parse` 抛错，关键词兜底便在**含 JSON 自身的**整段文本上匹配 —— 于是它匹配到的是
那些键名，把模型刚刚明确写下的布尔值静默翻了个向（`"continue": false` 回来变成
`continueFlag: true`）。

两处邻居**有意不动**：兜底路径的 `reason` 截断口径保持 `value.slice(0, 200)`
（UTF-16 码元），尽管 `truncate`（`src/reflection/judge.js`）用 `Array.from` 按码点计数
—— 统一它会改动宿主可见的值；轮次 judge（`parseJudgeDecision`，`src/reflection/judge.js`）
也照样从**每个** `{` 起扫一次，外层未闭合时返回的仍是内层残片。issue #307 只是把那份扫描
搬进 `parseModelJson`（`src/text/parse-model-json.js`）当作它的 `topOnly: false` 档 ——
行为逐字相同 —— 改这个裁决本身归 issue #309。

## 统一入口 `parseModelJson`（issue #307）

`parseModelJson`（`src/text/parse-model-json.js`）是本包从模型文本里抠 JSON 的**唯一公共
入口**。在这之前，四处地方各干这件事、对「对象到哪里结束」给出四种答案；其中两处（reflection
解析器与轮次 judge）现在都由这一个入口供给。它从包根（`src/index.js`）导出，并被
`engineApiContract` 覆盖。

```js
import { parseModelJson } from "erix-agent";

// parseModelJson(text, { topOnly = true, requireKeys = null } = {}) ->
//   { ok: true, value, via: "json", candidates } | { ok: false, error, candidates }
const hit = parseModelJson('reasoning {"done":true,"confidence":1} trailing prose');
if (hit.ok) {
  // hit.value — JSON.parse 的直接产物（字段校验归调用方），
  // hit.via — 字面量 "json"，hit.candidates — 按出现顺序的全部平衡切片
} else {
  // hit.error — "no_candidate" | "unparsable" | "shape_mismatch"；这一支没有 `value` 键
}

const unparsable = parseModelJson('{"a":,}');
const shapeMismatch = parseModelJson('{"confidence":0.5}', { requireKeys: ["done"] });
const noCandidate = parseModelJson('{"a":1');   // 外层未闭合：什么都不产，也不补括号

if (hit.ok !== true || hit.via !== "json" || hit.value.done !== true) throw new Error("example input must hit");
if (unparsable.error !== "unparsable" || shapeMismatch.error !== "shape_mismatch"
  || noCandidate.error !== "no_candidate") throw new Error("the three failure kinds must stay distinguishable");
if ("value" in unparsable || "value" in shapeMismatch || "value" in noCandidate) {
  throw new Error("a miss carries no value key, not even value: undefined");
}
```

失败是**三态**判定，因为三种原因需要宿主做三件不同的事（换提示词 / 认了它没按 JSON 回答 /
去补那个缺的字段）：

| `error` | 什么时候出现 |
|---|---|
| `no_candidate` | 扫描件一个候选都没产 —— 纯散文，或花括号始终不配对 |
| `unparsable` | 有候选，但 `JSON.parse` 全部抛错（例：`{"a":,}`） |
| `shape_mismatch` | 有候选解析成功，但没有一个满足 `requireKeys` |

**没有 repair。** 不补闭合括号、不删尾逗号、不改值：解析不了的候选就是落选（本文档的
「归一化器只许搬运」章程）。失败结果里**没有** `value` 键 —— 不是 `value: undefined` ——
于是 `if (!result.ok)` 之后手里真的什么都没有，也不会把一次失败的解析误当成「模型回了个空对象」。

`candidates` 恒为**完整**扫描结果（按出现顺序，含未胜出的候选），所以调用方可以在它之上
跑自己那份更严的逐候选校验 —— `parseJudgeDecision`（`src/reflection/judge.js`）正是靠这一
点在自己不再持有扫描器的情况下保持行为不变。

**两档扫描，仍然只有一份文件。** `topOnly` 缺省 `true`：只有括号深度归零的对象才是候选，
外层未闭合时什么都不产。`topOnly: false` 从**每个** `{` 起扫一次，于是外层未闭合时会先产
内层残片；这一档只为让 `parseJudgeDecision`（`src/reflection/judge.js`）复用同一份扫描而
**行为零变更**而存在（改那个裁决归 issue #309）。

`requireKeys` 判的是键**存在性**且是 any-of —— 候选至少含有列出键中的一个即合格 —— 且从不
看值类型。这与 `jsonCandidates`（`src/text/json-candidates.js`）的分工一致：扫描共享，结论
归调用方。空数组或 `null` 表示「不做形状校验」。

四处各自去了哪里、为什么：

| 位置 | 裁决 | 理由 |
|---|---|---|
| `parseReflectionDecision`（`src/loop/reflection.js`） | **已迁**（缺省档 + `requireKeys` = 六个决策键） | 行为与 issue #306 发布的版本逐字相同；对拍用例拿它和那份实现的副本比，覆盖已知形状加 3000 条确定性随机输入 |
| `parseJudgeDecision`（`src/reflection/judge.js`） | 扫描器换成公共入口的 `topOnly: false`，**它自己的逐候选循环留着** | judge 必须跳过「能解析但不合格」的候选（`done` 不是字面布尔、`confidence` 不在 [0,1]）再试下一个；公共入口只返回单个 `value`，直接拿它当结论会把「跳过这个候选」变成「整次解析失败」 |
| `tryParseWrapupJson`（`src/reflection/wrapup.js`） | **未迁**，仍直接调 `jsonCandidates` | 它的门槛比键存在性严（`done` 必须字面布尔；出现 `action`/`note` 就把对象退回内联 L1 路径），而且同样必须「跳过并续试」。跳过是承重的：`{"done":"true"}{"done":true}` 必须返回第二个。内层的 `{"done":…}` 不得绕过那条 mandatory-done 守卫（issue #30 follow-up），所以这里的扫描继续保持只认顶层 |
| `extractL0Facts`（`src/reflection/l0.js`）、`parseFoldSummaryMatch`（`src/compact/fold-statistical.js`） | **不在本单** | 两者都不是「在模型散文里找 JSON」：L0 取的是模型散文里的 `<erix-summary>` 标签——注意**引擎并不要求模型写它**（issue #465：`parseL1Summary` 只做读侧解析，`src/` 内没有任何提示词注入点，宿主既不注入也不提示时恒落 `summary: "missing"`），折叠摘要读的是**引擎自己**写下的 `导航记录：{…}` 行并且 fail-closed 到 `undefined`。去掉标签 / 行锚定会放宽它们接受的形状 —— 那是行为变更，不是去重 |

## `response_format` 是透传：引擎不做约束解码（issue #308）

引擎**只转发** `response_format`，不实现约束解码。这个值依次取自请求、slot 缺省值、
`providerOptions`，最后由 `applyProviderPayloadOptions`（`src/providers/payload.js`）原样写进 JSON
请求体。下游没有任何一处再看这份 schema：schema 自身不做校验、不会补发一个改正过的请求、
也不会因为答案不合规就重试。`response_format` 同时是 `extraBody` 的保留键，所以宿主也绕不过
引擎再塞一个（见「Provider 请求注入口（issue #181）」）。

**200 不等于上游约束了任何东西。** 这个字段是否真被当成语法 / JSON-schema 约束执行，是**端点**
自己的属性——取决于模型、serving 栈，以及推理是否打开。实测上游行为按模型不同：某端点对
`json_schema` 直接回 HTTP 400，另一端点回 200——而那个 200 本身并不告诉你它到底把 schema
怎么了。所以一次跑绿只能证明模型产出了东西，永远不能证明解码被约束过。

**本包里没有任何信号能区分这两种情况——明说：没有。** 事件、轮记录字段、用量计数、终局字段，
一个都不报「约束是否生效」。宿主能看的东西，以及为什么它们都答不了这个问题：

| 可观测量 | 宿主从哪里读 | 为什么它答不了「解码被约束了吗」 |
|---|---|---|
| 助手正文 | `onRound` 里的 `record.response.content` / `record.textPreview`、`result.messages`、`result.finalText` | 约束解码与不约束解码都会产出文本；只有拿文本对 schema 做校验才能知道它合不合规，而合规则文本也是不约束的模型能写出来的 |
| `stopReason` | `record.response.stopReason`（规位值 `end_turn` / `tool_use` / `max_tokens`；OpenAI 的 `finish_reason` 由 `normalizeOpenAIStopReason` 映射） | 被遵守的 schema 与被忽略的 schema 都以 `end_turn` 结束；`max_tokens` 报的是答案被截断，不是有没有语法在生效 |
| `termination.errorCode` | 失败时的 `result.termination` | 4xx 拒绝由 `classifyHttpError`（`src/providers/errors.js`）分类，说的是端点拒了**这个请求**；而一个无视 schema 的 200 与一个遵守 schema 的 200 完全分不开 |
| token 用量 | `onUsage` / `record.usage` / `result.usage` | 上游没有「语法约束」这个计数器；两种情况数字长得一样 |
| `onEvent` | 本引擎发出的每一种事件 | 事件词表里没有任何成员关于输出格式——不要等一个，也不要为了让这节好看去新增一个 |

**宿主怎么自查一个端点：负例探针，在引擎外面跑。** 「它回了 200」不是判据。把你打算依赖的
schema **与**一段诱导模型写散文的提示词一起发出去，然后读上面那些可观测量：

1. **请求被 4xx 拒**——该端点根本不支持这个 `response_format`；run 失败，`termination.errorCode`
   带着分类；
2. **请求成功、但返回文本不满足 schema**——端点收下了字段、没做约束解码：按「无约束」处理，
   与状态码无关；
3. **请求成功、且返回文本满足 schema**——与「有约束」一致，但仍不是证明。请**在本包 judge /
   反思调用用的那种推理 / 思考形状下重测**（`thinking` / `reasoning` / `enable_thinking` /
   `chat_template_kwargs`）：带 reasoning parser 的 serving 栈被记录过「推理打开时丢掉语法约束」
   （vllm/vllm #43388、#44012），而那正是判词要紧的那类 run 的形状。

判文本是宿主侧的事，而本包已经给了宿主需要的两种判词：`parseModelJson`（`src/text/parse-model-json.js`）
带 `requireKeys` 给出同步三态（`no_candidate` / `unparsable` /
`shape_mismatch`），`normalizeModelJson`（`src/normalization/parse-model-json.js`）给出带修复的
异步那种。结果按「模型 × 端点 × 日期」记在宿主自己的记录里：本仓**不硬编码任何模型名**
（模型名只来自宿主配置或用户显式指定），因此它不可能、也没有随包带一张能力表。

**本节不做什么。** 逐模型能力探测——把每个模型试一次、把结论存下来、再按结论选路（有约束 ⇒
少兜底；无约束 ⇒ 走 `parseModelJson` 的严格路径）——是另一张单。本单只把承诺诚实化：引擎转发
这个字段，端点说了算，本包没有任何一处声称相反。事件面、provider 行为、透传语义都没变。

## 带可选兜底的模型输出归一化：`normalizeModelJson`（issue #406）

`normalizeModelJson`（`src/normalization/parse-model-json.js`）是 `parseModelJson`
（`src/text/parse-model-json.js`）的**异步**兄弟。它存在的原因很具体：宿主此前各自从模型
输出里抠 JSON，而每一种方言——围栏块、尾逗号、单引号、Python 字面量、截断的答案——都从不同
实现那里拿到不同答案。

**它不取代 `parseModelJson`，两者也不许合并成一个函数。** 一个是同步、绝不修复；另一个是异步、
只修结构，末尾还带一次可选的模型调用。宿主同时 `await` 两个，会从一个拿到值、从另一个拿到
`Promise`；而把它们折成一个函数，会让每一处既有的 `parseModelJson` 调用点静默改变行为。

| | `parseModelJson`（`src/text/parse-model-json.js`） | `normalizeModelJson`（`src/normalization/parse-model-json.js`） |
|---|---|---|
| 层 | L0，严格档 | L1 确定性修复 + 闸门 + 可选 L2 兜底 |
| 同步性 | **同步** | **异步**（恒定返回 `Promise`） |
| 修不修 | **绝不修** | 只修结构——值的字节保原样 |
| 发不发请求 | 从不 | 只有 `llm: true`、候选非空**且**每个确定性候选都失败时才发 |
| 结果 | `{ ok, value, via, candidates }` / `{ ok: false, error, candidates }` | `{ ok, value, repaired?, llmUsed?, dropped? }` / `{ ok: false, error, llmUsed? }` |

失败三态沿用**同一组名字**，但两边的映射**不一一对应**，宿主必须按对的那一档分流：

| `error` | `normalizeModelJson` | `parseModelJson` |
|---|---|---|
| `no_candidate` | 输入为空，或截断输入——**任一**候选是截断形状（补全规则改得动它） | 什么都没扫出来（纯散文，或括号永不闭合） |
| `unparsable` | 有候选但每个都解析不了——**纯散文落这一档**，因为整段原文本身就是候选 | 有候选但每个 `JSON.parse` 都抛 |
| `shape_mismatch` | 有候选解析成功，但一个都没过 `validate` | 有候选解析成功，但一个都不满足 `requireKeys` |

**第四档** `truncated` 只存在于异步入口：它是可选的模型调用被 token 上限截断的结局（issue #637），
确定性路径永远产不出它——详见下方归一化那一节的 L2 段。

这里**如实公开两处**差异（不粉饰）：宿主只要把其中任一处读成「和 `parseModelJson` 同一个答案」，分流就会错。

**① `parseModelJson` 只可能返回对象。** 它的扫描只找**顶层平衡对象**，拿到值之后还会把数组 /
非对象判掉（`src/text/parse-model-json.js` 逐条跳过），所以**顶层非对象**根本成不了候选：`[1,2]`、
`123`、`"hello"`、`null`、`true` 在那边一律 `no_candidate`，在这个入口一律 `ok` 且值就是它
（**没有** `repaired` 键——什么都没被改写）。本入口的 `no_candidate` 只对应上表那两档，**不要**
读成「这里没有 JSON」。

**② 补全规则修不动的截断是「一类」，不是单个形状。** 这一类的每一个形状在 `parseModelJson` 是
`no_candidate`（括号永不闭合 ⇒ 扫描一个候选都不产），在本入口是 `unparsable`（候选集复用的是
L0 那份扫描，而它产出的候选没有一个补得出来——补全要求「补完即可 `JSON.parse`」）。本分支实测：

- 片段**前**夹散文 — `前言 {"a":1`；
- 片段**后**夹散文 — `{"a":1 以上是结果。`；
- 片段**不是对象** — `前言 [1,2`（L0 的扫描只产对象，所以一个候选都活不下来）；
- 围栏内的截断之后又夹散文 — 一个块体为 `{"a":1 以上是结果。` 的 `json` 围栏（围栏块体是整块
  剩下的全部，散文也在里面）；
- #406 那个场景：截断的**工具引数**串，值里带**裸换行** —
  `{"tool":"readFile","args":{"path":"a<newline>以上`：补全得先修一个非法字符、而不只是
  闭合括号，所以这段文本连截断形状都不是。

最后一条有个必须点名的边：把同一个换行写成**两字符的 JSON 转义** `\n`
（`{"tool":"readFile","args":{"path":"a\n以上`）时，它**是**截断形状、补得成一个可解析的
对象，两边都是 `no_candidate`。差异的成因是**裸换行那个字节**，不是工具引数这个形状。

两个入口说的是同一件事（「这里没有 JSON」），只是数尝试的方式不同。这是**一类**形状——任何
补全规则改不动的截断——不是单个特例，`test/normalization/parse-model-json.test.js` 逐条钉住。

**出处是 `repaired`，且只有真的改了文本时才有这个键。** `repaired: { rule, trusted }`：
`rule` 是**实际生效**的规则 id 按施加顺序用 `+` 连接；`trusted` 为 `true` 当且仅当生效的全是
引擎自带规则。宿主经 `repair.inject` 注入的规则一律 `trusted: false`——引擎替不了宿主证明
别人那条规则的保字节性。所以能解析的输入**根本没有** `repaired` 键（不是 `repaired: null`）。

**闸门永远对候选的原始字节判。** `validate` 的调用形状是 `validate(value, source)`，其中
`source` 是**输入原文的切片**——绝不是修后文本。这是整层承重的不变量：一条会改写值的修复
（比如把 `http\.request` 改成 `http.request`）否则就能拿调用方从未见过的文本过掉
`source.includes(value)` 这类逐字核验，那就是一条**被静默伪造的值**。**补全版**候选同样受这条
约束：闸门拿到的是**补全前**的原文（输入 `{"a":` ⇒ 闸门看到 `{"a":`，不是 `{"a":null}`）——
否则一条补全规则就能凭空造一个字符串值，而每一道逐字核验都会放行它。第二个参数是 additive 的：
只写 `(value) => …` 的宿主照旧可用，但那样它就放弃了「证明值没被改写」的能力。

`source.includes(value)` 这个配方有一条限定，而且它正是 #406 的主场景（工具引数里就是**带 `\n`
的代码串**）：那道逐字核验只对**不含 JSON 转义**的字符串值成立。模型写成 `"line1\nline2"`、
`"tab\there"`、`"quote\"inside"` 的值，到 `validate` 手里已经是**解码后**的（`\n` 是真换行），
原文切片里永远不可能逐字包含它——于是天真的 `includes` 会把一个完全合法的值误杀成
`shape_mismatch`。这类值要**两侧解码后比**：把切片解出来（`JSON.parse(source)`）比值，或拿
`JSON.stringify(value)` 去掉首尾引号后比，而不要在原始文本上做逐字节搜索。

**候选**是整段原文、每一个围栏块（**含未闭合围栏剩下的那段块体**）、以及 L0 的扫描抠出的
**每个顶层平衡对象**，按这个顺序逐个独立试完再过闸门；第一个「可解析 **且** 过闸门」的候选
胜出。**这个顺序是承重的**：围栏块排在 L0 扫描**之前**，所以更晚出现的围栏对象会**压过**文本里
更早的顶层对象——`{"a":1}` 后面跟一个装着 `{"b":2}` 的 `json` 围栏，本入口给 `{"b":2}`，
而 `parseModelJson` 给 `{"a":1}`。第三档复用 L0 的扫描（`jsonCandidates`（`src/text/json-candidates.js`）），
存在的理由就是设计裁定 D1（「内部调 L0，不复制扫描」）：只有「整段原文 + 围栏」时，这个入口会
比它声称包装的 L0 **更弱**。测试文件里钉住的每个形状都是「整段原文与每一个围栏块体都解析不了」
的那一类，于是唯一能胜出的候选只能来自 L0 的扫描
（`好的，结果如下：{"done":true}`、`{"done":true} 以上是结果。`、`{"a":1}}extra{`、
`前言 {"outer":{"done":true}} 后语`、`~~~json` 围栏）。
`repair.truncateCompletion` 显式开时，每个候选的补全版会作为**额外**候选追加在末尾。补全与规则表
**串联**跑（先本档启用的规则，`truncation` 最后），这才是它真能救回东西的原因：纯截断、围栏里的
截断（**闭合与未闭合围栏都算**）、以及截断叠加结构缺陷（`{"a":"x\\.y"` ⇒ `invalid-escape` 先把
转义加倍，再补 `}`）——出处会把生效的规则逐个点名（`invalid-escape+truncation`）。它**救不回**
补全规则改不动的那类截断（见上面 `no_candidate` 那条差异），且它默认关，所以本来就完整的输入绝不会凭空
长出 `truncation` 出处。

```js
import { normalizeModelJson } from "erix-agent";

// normalizeModelJson(rawText, { validate?, provider?, slot?, llm?, thinking?, maxTokens?, signal?, repair?, schema? })
//   -> Promise<{ ok: true, value, repaired?: {rule, trusted}, llmUsed?: true, dropped? }
//             | { ok: false, error: "no_candidate" | "unparsable" | "shape_mismatch" | "truncated", stopReason?: string, llmUsed?: true }>
const clean = await normalizeModelJson('{"done":true}');
if (clean.ok !== true || clean.repaired !== undefined) throw new Error("a parseable input is not repaired");

const repaired = await normalizeModelJson('{"done":true,}');
if (repaired.repaired.rule !== "trailing-comma" || repaired.repaired.trusted !== true) {
  throw new Error("provenance must name the rule and whether the engine trusts it");
}

// 闸门的第二个参数是候选的**原始字节**，绝不是修后文本。
const raw = '{"path":"a\\.b"}';
const injected = { id: "host-unescape", apply: (text) => text.replace("a\\.b", "a.b") };
const gated = await normalizeModelJson(raw, {
  repair: { inject: [injected] },
  validate: (value, source) => ({ ok: source.includes(value.path) }),
});
if (gated.ok !== false || gated.error !== "shape_mismatch") {
  throw new Error("a value the original text does not contain must be rejected");
}

// 截断输入：与同步入口同一判词，除非显式开补全。
const truncated = await normalizeModelJson('{"outer":{"done":true}');
if (truncated.error !== "no_candidate") throw new Error("truncation is not repaired by default");
const completed = await normalizeModelJson('{"outer":{"done":true}', { repair: { truncateCompletion: true } });
if (completed.repaired.rule !== "truncation") throw new Error("opting in must be visible in provenance");

// issue #637：被 token 上限截断是自成一档的判词，不是「垃圾」——照它分流，别放弃兜底。
const cutting = { async chat() { return { content: [{ type: "text", text: '{"strategy' }], stopReason: "max_tokens" }; } };
const cut = await normalizeModelJson("raw text", { provider: cutting, llm: true });
if (cut.error !== "truncated" || cut.stopReason !== "max_tokens") throw new Error("a truncated answer must be its own verdict");
```

可选的模型调用（L2）是这里**唯一**会花钱的东西，`llm: true` 是它唯一的开关：只有每个确定性候选
都失败之后才发，而且候选集为空时**一次都不发**（空输入 / 纯空白 ⇒ 零请求，没有原文可交给模型）。
请求恒定带 `reasoning_effort` 且钉在不思考的取值上（归一化文本不是推理任务），
它的产物仍要过同一道 `validate` 闸门——L2 的产物过不了闸门就是 `shape_mismatch`，绝不静默接受。

**L2 的回答被截断时，那是一档独立判词，不是「垃圾」（issue #637）。** 归一化器从 L2 响应里读
provider 给的 stop reason——`stopReasonOf`（`src/normalization/parse-model-json.js`）先取 canonical 的
`stopReason`，取不到再退到原始的 `stop_reason` / `finish_reason` 两种拼写——当它是 `max_tokens` 或
`length`、**且**这一发没产出任何 JSON 值时，失败面是 `error: "truncated"`、原值挂在 `stopReason`
上，而不是 `unparsable` / `no_candidate`。这个区分就是全部意义：「预算给小了」（该加 `maxTokens`，
或把输出契约与输入长度解耦——#419 的真机形状正是如此：归一化器被要求回显原文，于是回答与输入
一样长，紧预算下结构上必然截断）与「模型在胡说」（该放弃兜底）是两种处置。两条优先级是承重的、
且由测试钉住：**命中优先**（`ok: true`——解析成功且过闸门就是值，截断与否不改变一个已经拿到的
值），**`shape_mismatch` 同样优先**（解析成功却过不了 `validate`；形状不对加预算解释不了，所以
截断只升级「一个 JSON 值都没产出」的那两档）。截断时**不重发请求去猜缺失的字节**——下一小节那条
「最多 1 个请求、从不重试」一字未改，怎么处置由宿主决定。取不到 stop reason 时（纯字符串回答、
宿主桩没给该字段）归一化器**不**声称截断：不知道就是不知道，原来那三档照旧。

`loadModelSlot` / `createProviderForSlot`（`src/config/slot-provider.js`）的存在，是让宿主不必自己
写一份配置读取就能拿到 L2 需要的 provider：前者读 `slots.default` 并校验必填字段
（`config_missing` / `config_invalid`），后者把槽位摊平成 OpenAI 兼容 provider。

#### 可选调用的成本

每次调用**最多 1 个请求、从不重试**：`llm: true` 买的是一次归一化机会，第二个请求不会发——解析
失败不发、闸门判掉不发、模型答歪了也不发。这里也**没有内建的成本上限**：`maxTokens` 不新造
默认值（不传就用 provider 自己的默认），选项面上**没有 timeout 旋钮**——唯一的超时是 `slot`
路径钉死的那个，`DEFAULT_PROVIDER_TIMEOUT_MS`（`src/config/slot-provider.js`）= 300 s 硬挂钟
上限（每请求）。`slot` 这条路还意味着**读盘**：它的起点是 `loadModelSlot`，在拼请求之前先读并
校验配置文件，所以把这条路径放进热循环的宿主每次调用都要付一次文件 I/O。最后：provider 抛错时是
**抛异常**出 `normalizeModelJson`，**不会**折进那三个失败态（也不会折成 `truncated`）。宿主需要自己的成本 / 失败上限，就在
调用点包一层。

#### 引擎的收尾归一化走的就是这个入口（issue #406 B2-b）

循环自己那条收尾归一化——`end_turn` 轮、无工具调用、解析不出信封时触发的兜底，开关是
`reflection.wrapupNormalize` / `ERIX_WRAPUP_NORMALIZE=1`——不再自己拼一份请求。它调
`normalizeWrapupText`（在 `src/reflection/wrapup.js`），后者转调 `normalizeModelJson`，
`thinking: "none"`、信封形状作为 `schema` 示例；公开入口 `normalizeWrapupWithLlm` 是同一个
函数的薄壳。一个实现 = 两个调用方共用同一份提示词、同一道闸门、同一个「不思考」取值、同一份
失败事实。五条宿主可观察的后果：

- **只有一份提示词，上下文也少了。** 旧的内联提示词（任务目标、已运行轮数、
  `JSON.stringify(text)`）与旧的收尾专用提示词都删了。留下来的请求是本入口的通用「把原始
  文本归一化」提示词 + 信封形状示例，所以归一化器看到的是原文与形状——**不是**任务目标或
  轮数。**这是一条质量风险，按风险写**：`done` 剩下的唯一线索是那个形状示例（它的 `done` 是
  `false`），因为旧内联那句判据（「已给出明确结论 / 产物就绪 ⇒ `done=true`；中途停下或放弃 ⇒
  判断产出是否可判定」）随那份提示词一起删了，而**没有任何测试钉住统一提示词下的 `done` 语义**。
- **闸门共享，而且判的是 agent 自己的原文。** 每个 `findings` 值必须逐字出现在 agent 的原文
  里；不在的条目**在本入口静默丢弃**——`dropped` 清单只在下一层（`normalizeModelJson` / `wrapupGate`
  的返回值）可见，收尾归一化的返回值上**没有**它——而不是把整个信封拒收。这道判据从不拿归一化
  器自己的回答当 `source`——那等于让它给自己的改写作证。公开入口现在也过这道闸门；B2-b 之前
  它对一条被改写的值（例如 agent 原文写 `gold-417`、归一化器答 `gold-4173`）**一点检查都没
  有**。
- **确定性修复命中就不发请求。** L1 规则修得动的形状——尾逗号、加倍的非法转义——用**零**次
  模型调用就归一化完，字符串值的字节保持原样。B2-b 之前这些形状要花一次模型调用。
- **空文本 / 纯空白原文一次请求都不发。** 候选集为空，本入口不花这次调用（见上面 L2 那一
  节）。循环随后走它普通的无工具路径，终稿就是模型这一轮的真实输出（可能是空串）。B2-b 之前
  内联路径对空文本也会发一次请求。
- **失败是结构化的。** 入口返回 `{ ok: false, error }`；循环在第一次失败后仍然把本 run 的归一
  化开关就地关断（与之前同一语义——不会每轮重试），provider 抛错仍走循环的 `catch` 降级。
  `normalizeWrapupWithLlm` 在归一化失败时返回 `null`，evaluator 自己抛的错照旧抛出来。

公开入口就是同一个函数，所以上面这些后果对它同样成立：原文本身就是可解析信封、或 L1 规则修
得动的输入 ⇒ **不发模型请求**直接返回；空 / 纯空白输入 ⇒ 一次请求都不发、返回 `null`（以前
会发一次）。归一化器自己的回答也过同一套 L1 规则（`{"done":true,}` 以前算失败并关断本 run 的
归一化，现在会被修好）。

`summary` / `output` 是给用户看的散文、不是声明的事实，所以**不**做逐字核验；只核 `findings`。

## 可复用的归一化原语

## 可复用的归一化原语

自带 OpenAI 兼容传输层的宿主可以从包根导入这些辅助函数。它们不做 I/O，也不调用模型：

| 导出 | 签名 | 语义 |
|---|---|---|
| `normalizeOpenAIUsage` | `(usage) -> canonical usage \| undefined` | `null`/`undefined` 返回 `undefined`；其他输入返回对象，把存在的 `prompt_tokens`/`completion_tokens` 映射为 `input_tokens`/`output_tokens`（所以 `{}`、数组、字符串都得到 `{}`）。**不接受** canonical alias。 |
| `normalizeOpenAIStopReason` | `(reason, fallback = "unknown") -> string` | 把 `stop`、`tool_calls`/`function_call`、`length` 映射为规范 stop reason；未知值原样透传。 |
| `parseOpenAIToolArguments` | `(rawArguments) -> any` | 解析 JSON；缺省时返回 `{}`；畸形值放在 `_truncatedArguments` 与 `_raw` 下返回。自 issue #409 起它走与引擎工具循环同一条「先 L0 再 L1」的路径（非法转义是加倍、绝不删除），所以修得出来的 payload 现在会返回解析后的对象；仍然失败的 payload 逐字保留旧的 `_truncatedArguments`/`_raw` 形状。判词不在这个返回值上——它挂在 `tool_use` 块的 `erix.argumentsParseError` 上。 |
| `createOpenAIStreamAccumulator` | `() -> accumulator` | 累积带索引的或 legacy 的流式 tool-call 片段；`getToolUseBlocks()` 返回规范 tool-use 块。 |

`createOpenAIStreamAccumulator().addToolCallDelta()` 接受 OpenAI delta 或
`{ index, id, name, argumentsDelta }`；`addFunctionCallDelta()` 接受 legacy
`function_call` delta。畸形参数的行为刻意与库内规范响应转换保持一致。

## 终答核验

宿主消费 `runToolLoop` 结果前，必须检查 `verification.status`：

| 状态 | 契约 |
|---|---|
| `verified` | loop 用于表示由已配置 guard 接受的终答的唯一状态。 |
| `skipped` | 没有可供 guard 比较的内容，或 guard 未启用。**这不表示答案正确**，不得改写为 `verified`。CLI 退出码为 4，因此“没核验”与 `verified`（退出码 0）可区分。 |
| `unverified` | 未满足所需的来源核验。CLI 退出码为 2；宿主不得将该结果作为成功结果消费。 |
| `error` | guard 抛出异常、返回无效决策或超时。CLI 退出码为 3；宿主不得将该结果作为已核验事实消费。 |

`finalGuard` 在 `runToolLoop` 和 CLI 中均为 opt-in。在 `runToolLoop` 中省略它会产生
`status: "skipped"` 且 `reason: "no_final_guard"`。CLI 用 `--final-guard` 或
`ERIX_FINAL_GUARD=1` 启用；默认关闭，`--no-final-guard` 是兼容 no-op。`finalGuardTimeoutMs`
默认 30000，非正值使用默认值。上述退出码只描述核验结果；常规 provider、工具或循环失败
走正常失败路径。

`verification.metrics` 是 guard 的**裁决计数**，不是第二个判决：`metrics.verified` 数的是
返回 `accept` 的 guard 调用次数，所以一次被 `max_rounds_cap` 掐停、guard 判 `accept` 的 run
会读到 `metrics.verified: 1`，而 `verification.status` 仍是 `unverified`
（`reason: "non_continuable"`、`termination.reason: "final_guard_unverified"`）——计数说的是
「裁决发生过」，状态说的是「什么都没被接受」。判「是否验收」只准读 `verification.status`；
`metrics` 是观测面，任何时候都不得当成状态来读。

loop 在因 `end_turn`、`no_tool`、`judge_done`、`max_rounds_cap`、`stall`、
`continuation_exhausted` 停机前，会调用已配置的 guard。guard 收到
`finalText`、`findings`、`messages`、`round`、`rounds`、`signal` 与 `termination`。
`findings` 是结束信封声明的 `label -> 精确值` 映射，是可核验断言的权威载体；核验不解析
`finalText`。`{ action: "accept" }` 允许正常终止。`{ action: "skip", reason }` 以
`skipped` 终止。`{ action: "revise", message }` 会作为独立 user 文本消息注入并继续循环，
最多 `finalGuardMaxRetries` 次修正重试（默认 2）。若到上限仍需修正，loop 保留最后的
`finalText`，把 `verification.status` 置为 `unverified`，并以
`termination.reason === "final_guard_unverified"` 终止（fail-closed）。

不可续的停机原因 `max_rounds_cap`、`stall`、`continuation_exhausted`
不会仅因 guard 返回 `accept` 就变成 verified；它们降级为
`final_guard_unverified`。guard 抛错、返回无效决策或超时，对循环可用性是 fail-open：
原终止原因保留，但 `verification.status` 为 `error`，结果永远不会是 `verified`。
每种 guard 结果都发出 `onEvent` 事件，`type: "final_guard"`，`action` 为 `accept`、
`skip`、`revise`、`degraded` 或 `error`。宿主从这些结论派生的终态是：
未核验结果 `unverified_error`、guard 错误 `guard_error`、其余 `succeeded`。

#### 预算类停机上的补跑桥：`finalGuardExtend`（issue #386 切片 3）

`finalGuardExtend: boolean`，**默认 `false`**——自 0.28.0 起写在 `config.guard.finalGuardExtend`
（扁平写法当场被拒，见上文 `guard` 组的版本口径）。不传或传 `false` 时，每一类预算停机都与上面那段
逐字一致。传 `true` 时，**预算类**停机（`max_rounds_cap`、`continuation_exhausted`）上的 `revise`
裁决可以借引擎**既有**的中途扩轮机制——`extensionAllowed`（`src/reflection/governor.js`），落地动作
`applyGovernorExtension`（`src/loop/orchestrator.js`）：同一份计数器、同一种
`meta.source: "judge-control"` 的 user 消息——**最多补跑一次**，而不是直接降级。四个条件必须同时成立：

| 条件 | 细节 |
|---|---|
| 停机原因 ∈ `{max_rounds_cap, continuation_exhausted}` | **`stall` 永远不补**——stall 的定义就是「连续无进展」，给它轮次是纯烧钱。集合是 `FINAL_GUARD_EXTENDABLE_REASONS`（`src/loop/termination.js`）；`FINAL_GUARD_NON_CONTINUABLE_REASONS` 与每一个 `termination.reason` 取值都一字未改 |
| `finalGuardExtend === true` | 宿主显式 opt-in；`null` / 数字 / 字符串一律 `TypeError`（`"false"` 这种写法绝不许把它打开） |
| guard 本轮裁决是 `revise` | `accept` / `skip` / guard 报错都不触发——桥只服务「guard 知道还差什么」那一格 |
| `extensionAllowed` **且** 预算闸 | 与中途扩轮**同一份**计数器（`extensionCount < reflection.maxExtensions && effectiveMaxRounds < reflection.maxRoundsCap`），外加：最近一次真实 API 输入已超 `context.budgetTokens`（`isApiInputOverBudget`（`src/loop/budget.js`））、或本 run 的单轮聚合输出预算已经归档/stub 过工具结果（`src/loop/aggregate-budget.js`）时拒绝。给一个已经超预算的 run 补轮 = 撕掉预算承诺 |

成本与观测面：

- **每个 run 最多 1 次**（`governorState.guardExtensionUsed`），与 governor 自己的扩轮额度
  **互相独立**——guard 拿不到第二份「继续跑」的预算；
- 配额**进 run state**（`deterministic.guardExtension.used`，`src/run-state.js`，由
  `src/loop/resume-manager.js` 恢复），且**跨 resume 不重置**：「跑 → 崩 → resume」不许每次
  都铸一份新配额。没有该字段的旧 state 读作「没用过」；
- 新事件 `{ type: "final_guard_extend", round, from_max_rounds, to_max_rounds, guard_extension: true }`，
  以及 `verification.metrics.guard_extensions: 1`——**只在真的补跑过时**出现。未 opt-in（或 opt-in
  但一次都没补）的 run，其 `verification` / `metrics` 与今天逐字相同；
- 补跑发生在触发它的那次停机**已经强制收尾之后**，所以补跑过的 run 即使最后以 `end_turn` 收场，
  `termination` 里也可能带 `forcedFinal: true`（强制收尾确实跑过，之后才继续）。桥不改写任何
  `termination.reason` 取值，也不引入新的停机原因。
- 若那次停机在末条 assistant 上留下了**悬空 `tool_use`**（强制收尾那一轮模型回的是工具调用而不是
  纯文本），桥会先用一条引擎自写的 `tool_result` 把它结清（`is_error: true`，正文取
  `PENDING_TOOL_RESULT_TEXT`（`src/loop/pending-tool-result.js`），以 `[erix]` marker 开头），**然后**才注入
  控制文本（issue #393）。注入的 user 消息绝不能把 `tool_use` 与它的结果隔开——否则**本库自己的消息
  校验器**会在任何一个请求发出**之前**本地抛 `invalid_messages` 拒掉整份历史，宿主收到
  `termination: failed`（2026-10-22 实测更正：**零 HTTP**，拒的不是 provider；规矩按本库说的两协议里
  最严的那一档立——严格的上述游对这个形状回 400，而实跑的 OpenAI 兼容中转会回 200 并让模型自己编
  一个结局）。那条 `tool_result` 陈述的是事实
  （「这次调用根本没跑」），所以该调用**不会**被执行；`tool_use` 的 id 读不出来的畸形尾巴补不出合法
  结果，这一格**不补跑**，行为与未 opt-in 完全一致。
- **同一个结清动作在**每一条**引擎自写控制消息之前都会跑，不只是补跑桥**（issue #394）。另外两个注入点
  原先有同一个洞：**强制收尾**（`forceFinalIfNeeded`（`src/loop/termination.js`），它的
  `【强制收尾】` 指令从前是**先 push、后**校验消息序）与 **`revise` 续跑消息**（
  `applyGovernorExtension`（`src/loop/orchestrator.js`）覆盖的是扩轮那一路；停机后那条 `revise`
  消息是兄弟洞）。三处现在都调同一个共享实现 `answerPendingTailToolUses`
  （`src/loop/pending-tool-result.js`），判据复用 `pendingTrailingToolUses`
  （`src/messages/rounds.js`）、结果块复用唯一构造点 `buildToolResultFact`（`src/tool-fact.js`）。
  于是「末条 assistant 带一条没人回答的 `tool_use`」的 run——**被截断的工具调用轮**：provider 回了
  `max_tokens` / `finish_reason: "length"` 且带 `tool_calls` / `tool_use` 块，续写预算又用尽——
  现在能拿到真实终局，而不是 `failed` / `invalid_messages`。**这是行为变化**：这种 run 从前以
  `termination: { reason: "failed", errorCode: "invalid_messages" }` 被拒（CLI 退出码 **1**）且
  **终稿丢失**；现在以 `continuation_exhausted` 收场、`finalText` 有值（没配 `finalGuard` 时 CLI
  退出码 **4**，因为 `verification` 仍是 `skipped` / `no_final_guard`），并多出一条引擎自写的
  `tool_result` 与一行 `:control:` 档案行。那条 `tool_result` 同样只是陈述事实——该调用**不会**被执行，
  模型可以重新发起；`tool_use` 的 id 读不出来的畸形尾巴**不结清**，run 仍如实报 `invalid_messages`。
  把 `failed`（或退出码 1）当「可重试」的宿主需要重新判断：这些 run 现在会正常跑完。

引擎没有独立的“交付认证”或“完成认证”层。它报告轮数、工具、文件调用、归档、终止与核验
等事实。任务是否完成、交付物是否满足要求、能否自动进入下游，仍由宿主、测试系统或人工
审核决定。

### `finalGuard` 载荷：既有 7 键 + 15 个加法事实（issue #386）

payload 由 `callFinalGuard`（`src/loop/termination.js`）组装。上面列的 7 个键
（`finalText`、`findings`、`messages`、`round`、`rounds`、`signal`、`termination`）是原有契约：
名字、类型、**顺序**与取值一律不变。其后是 15 个**加法**键，每个都只在引擎真读得到那份事实时才写
——**缺席就是「没探到 / 没提供」的信号**，绝不用 `null`、`0`、`""` 或 `{}` 冒充：

| 键 | 类型 | 含义 | 上限 |
|---|---|---|---|
| `cwd` | string | 宿主传给 `runToolLoop` 的 `cwd`，原样 | 无——引擎从不解释它（不 `chdir`、不校验存在性、不拼路径） |
| `runId` | string | 宿主传的 `runId`，原样 | 无 |
| `filesWritten` | `[{ path, round }]` | run 的时间线台账里记录的写工具调用 | **最后 50 条**；更早的被丢掉并置 `filesWrittenTruncated: true` |
| `fileWrites` | `[{ path, round, tool, via? }]` | 本 run 的写入台账（issue #388）：写工具调用的**原始** `tool_use.input[pathKey]` 值；issue #711 起**另含从 `exec` 命令里解析出的目标**（`heredoc` / `redirect` / `tee` / `sed -i`），这类条目带 `tool: "exec"` 与 `via`。一律绝对路径，可直接 `stat()` | **最后 50 条**（`FILE_LEDGER_LIMIT`，与引擎台账同一个常量）；更早的被丢掉并置 `fileWritesTruncated: true` |
| `execWriteCount` | number | issue #711：带写形态（heredoc / `>` / `>>` / `tee` / `sed -i`）的 `exec` **命令条数**。解析不出目标也照算 —— 它说的是「这里有写、我不全知道」 | 为 0 时缺席 |
| `execWriteUnresolvedCount` | number | issue #711（阻断④）：这些写形态里有多少个**目标没进台账**（目标解析不出 / 结构读不懂 / 命令不可执行 / 来自不透明包装如 `bash -c '… > …'`）。不透明包装处，它数的是载荷**里面**写形态的出现次数（`>` / `>>` / `<<` / `tee` / `sed -i`，上界 32），所以是一个**下界**——「至少这么多处没解析出来」，而不是精确目标数。它是 `fileWritesBlindToExec` 的唯一触发条件，且「有几个我没解析出来」比一个布尔更可诊断 | 为 0 时缺席 |
| `fileWritesBlindToExec` | `true` | issue #711：`execWriteUnresolvedCount > 0` ⇒ 本 run 的台账对 `exec` 不完整。不再看「台账里有没有 exec 条目」：混合命令 `echo a > known && echo b > "$OUT"` 有已知条目也照样举旗。比 `fileWritesBlind` 更细的那面旗（那条只在台账全空时才会举） | 其它情形缺席 |
| `fileWritesBlind` | `true` | 引擎的 `toolStats` Map 记录过至少一次 `exec` 调用，且 `fileWrites` 台账为空；空台账**不等于没有写入文件** | 其它情形缺席；持久化为 `deterministic.fileWritesBlind` |
| `toolStats` | `{ [工具名]: { calls, failures } }` | run 的工具计数，**plain object**（`JSON.stringify(new Map())` 是 `{}`，直接交 `Map` 你只会读到空对象） | 按 `calls` 取**前 40** 个工具名；`toolStatsTruncated: true` |
| `taskBrief` | string | 本次 run 由 `resolveTaskBrief`（`src/loop/task-brief.js`）产出、judge 与收尾看到的那份任务简报 | 2000 码点；`taskBriefTruncated: true` |
| `selfReport` | `{ done, summary, output, findings }` | 模型**最后一次归一化后**的 wrap-up 信封（跑过归一化就用归一化那份；绝不重新解析散文） | `summary` 与 `output` 各 2000 码点；`selfReportSummaryTruncated` / `selfReportOutputTruncated` |
| `usage` | `{ input_tokens, output_tokens, cacheRead?, cacheWrite? }` | run 累计 usage，与结果里那份是同一份 | 无 |
| `elapsedMs` | number | 从 loop 起算的墙钟毫秒 | 无 |
| `attempt` | number | 这是第几次 guard 调用，**1 起且单调递增**（跨 `revise` 重试） | 无 |
| `guardBudget` | number | 本次 run 生效的 `finalGuardMaxRetries` | 无 |

这个面有四条性质必须写明，因为它们最容易读错：

- **`selfReport.findings` 与 `findings` 是同一个对象。** 不存在「`findings` 有值而 `selfReport`
  缺该键」的路径：组装时把 payload 自己的 `findings` 注进 `selfReport`，两者不可能分叉。信封没声明
  任何值时，**两边都没有该键**。
- **`filesWritten[].path` 是摘要参数，不是规范路径。** 它来自 judge 的时间线（`summarizeArgument`
  （`src/reflection/judge.js`）），被截到 40 个码点且**不带任何截断标记**。把它当提示（「这个 run
  写过一条长这样的路径」），核事实请用文件系统、`messages` 里的 tool_result 或 `cwd`；别拿它当 join 键。
  **要精确值就用 `fileWrites[].path`**（issue #388）：它是原始入参值，`stat()`/`existsSync()` 才有意义；
  摘要不是（>40 码点的路径被无声截断，拿它建判据会系统性误拦已经做对的 run）。issue #711 起台账
  里还有 **`exec` 来源**的条目——那些路径是**从命令文本里解析出来的**（不是声明），一律绝对路径
  （相对路径按该 run 的 `cwd` 绝对化；没有 `cwd` 或命令里先 `cd` 过 ⇒ **不记**），而解析不出目标
  （变量、`$(…)`、通配符、结构读不懂，或藏在 `bash -c '… > …'` 这种不透明包装里）时**绝不猜**——
  只累加 `execWriteCount` 与 `execWriteUnresolvedCount`，并由
  `fileWritesBlindToExec: true` 告诉你「这个 run 的台账对 shell 是瞎的」。
- **`filesWritten` 与 `toolStats` 在任何一次 `runToolLoop` 里都在场**（空数组 / 空对象的意思是
  「这个 run 什么都没记」——这本身就是事实）。`cwd`、`runId`、`taskBrief`、`selfReport` 只在真有
  东西可报时在场。
- **`fileWritesBlind` 只在出现过 `exec` 调用且 `fileWrites` 为空时出现。** 没有这个键不证明没有写文件；
  它只表示没有观察到这一个「写入台账盲区」条件。issue #711 另加了更细的三个：`execWriteCount`
  （多少条 `exec` 命令写了东西）、`execWriteUnresolvedCount`（其中有多少目标没进台账）与
  `fileWritesBlindToExec`（这个未解析数 > 0 ⇒ 举旗；即使混合命令留下了已知条目也照样举，因为未解析的那一半仍是未知）。
  **下「这个 run 什么都没写」的结论之前，三个键要一起读**：空台账 + `execWriteCount: 3`
  与空台账 + 两个键都没有，**不是同一个事实**。
  `messages` 257,618 字节、加法键 4,789 字节 = **1.86%**（`fileWrites` 落地前是 2,242 字节），
  预算上限是 < 2%。所以宿主可以整包落盘/入队
  而不用怕体积，guard 也可以读事实而不是重解析 transcript（小 run 的 `messages` 是 611 字节，真实 run
  几十 KB 到 MB）。

**终局 `verification` 还会带上 guard 的非 accept 判定（issue #648）。** 从前 `revise` 只留下
`metrics.revised`，宿主分不清「guard 判过 revise，但重试或轮预算先用完了」与「guard 从来没跑过」。
现在每一种非 `accept` 裁决都会在终局 `verification` 上写一个 `guardVerdict` 块。它是纯加法：
`accept`、或压根没配 guard 的 run，不会多出这个键。

| 字段 | 类型 | 含义 |
|---|---|---|
| `action` | `"revise"` \| `"skip"` \| `"error"` | 判定，拼写与 `final_guard` 事件逐字一致 |
| `reason` | string | 原因类别：`revise` 恒为 `unverified`；`skip` 用 guard 自己给的 `reason`；`error` 是 `timeout` 或 `error` |
| `attempt` | number | 这是第几次 guard 调用（1 起，与 payload 的 `attempt` 同一个计数器） |
| `message` | string | guard 自己写的修订文本（`revise`）或抛错的 message（`error`）；`skip` 不带。按 2000 码点截断，截断时置 `messageTruncated: true` |
| `failures` | `[{ name, detail? }]` | 只在宿主声明了 `deliverables` 且至少一条没过时出现：与 payload 的 `deliverables` 同一个 `{ name, detail? }` 形状 |

它记的是**最后一次**非 accept 判定，所以 `revise` → `accept` 之后修订证据仍然在。判终局只读
`verification.status`，不要读这个块：`max_retries` / `non_continuable` 的语义一字未动，
`guardVerdict` 说的是 guard 说了什么，status 说的是引擎拿它做了什么。

**权威地位的前提：`verified` 只和 guard 手里的证据一样硬。** `accept` 必须建立在**独立事实**上——磁盘上
的文件、命令的退出码、store 里的一行——绝不是「`finalText` 非空」。探针把这个反例钉成了一个场景（`S6a`）：
只看 `finalText.trim() !== ""` 的 guard，会为一个交付物**根本不存在**的 run 返回 `verified`；而同一份撒谎
脚本交给查磁盘的 guard，在 `attempt: 1` 被抓住、`attempt: 2` 被补救。这个反例现在还多了一格（`S6b`）：同一个
橡皮章 guard 加上宿主声明的 `deliverables` 判据之后，终局是 `unverified` / `deliverables_failed`——拦住它的是
可复现——不是口口相传的经验。

### 交付物机器判据：宿主声明、引擎执行的闸门（issue #386 切片 2）

`deliverables` 让**宿主**声明「什么算交付完成」，而**引擎**决定两件事：判据**何时**核、
核不过**有什么后果**。这就是「橡皮章」问题的解药——只看 `finalText.trim() !== ""` 就
`accept` 的 guard，再也不能把「交付物根本不存在」变成 `verified`。

选项形状与校验（任何一条不满足都在 run 启动**之前**抛 `TypeError`，与其它选项同一口径）：

```text
deliverables?: [
  { name: string（非空、同一 run 内唯一）, check: (facts) => boolean | {ok, detail?} | Promise<…> },
  …… 至多 20 条 ……
]
```

- `deliverables` 可选，至多 **20** 条；`[]` 等价于**未声明**（零条判据等于没有判据，行为
  与不传该选项完全相同）。
- `name` 必须是非空字符串，且在同一 run 内唯一。
- `check(facts)` 允许同步或异步。`facts` 就是 **guard 即将拿到的那一份**事实
  （`buildFinalGuardPayload` 的输出，至少含 `cwd` / `fileWrites` / `filesWritten` /
  `toolStats` / `taskBrief` / `selfReport` / `findings` / `finalText` / `attempt` /
  `rounds`）。它**不含** `deliverables` 自己（不自我指涉）。

两条 fail-closed 纪律由契约写死——判据写错或卡住必须**拦住**，不许白放：

| `check` 的结果 | 记账结果 |
|---|---|
| 返回 `true` | `{ ok: true }` |
| 返回 `false` | `{ ok: false }` |
| 返回 `{ ok: boolean, detail? }` | 原样搬 |
| 返回其它任何值（字符串 / 数字 / `{ ok: "yes" }` / `undefined`） | `{ ok: false, detail: "invalid_result" }` |
| 抛异常 | `{ ok: false, detail: "threw" }` |
| 耗时超过 `finalGuardTimeoutMs` | `{ ok: false, detail: "timeout" }` |

超时**复用** `finalGuardTimeoutMs`——没有单独的 `deliverablesTimeoutMs` 旋钮；计时是
**逐条**的（前一条慢不会让后一条被判超时）。

**核验时机：每次调用 guard 之前都核一遍**，不是每个 run 只核一次。于是 guard 判 `revise`
之后，下一次 `attempt` 的判据会自动重算：真补做了的模型能拿到 `verified`，只是换了个
说法的模型拿不到。

结果进两个面，且只在宿主声明了判据时出现：

- payload：`deliverables: [{ name, ok, detail? }]` 与 `deliverablesAllPassed: boolean`。
  guard 因此能看见机器判据的结论，而不是只能读模型的嘴。
- `verification.metrics`：`deliverables_checked` / `deliverables_failed`，一个 run 内累计
  （多次 guard 调用各自累加），与既有的 `verified` / `skipped` / `revised` /
  `unverified` / `guard_error` 并列（既有五个键的语义一字不变），另有
  `deliverables_machine_only`——**只**在「单靠判据就产出了 `verified`」那一格出现
  （guard `skip`，issue #392）。

闸门本身——这个选项存在的理由。它在**每一种** guard 裁决下都成立，不只是 `accept`
（issue #392）：`skip` 的意思是「这次 guard 验不了」，从来不是「交付物没交付」，所以机器结论
在**两个方向**上都压过它。

| 判据结果 | guard 意见 | `verification.status` |
|---|---|---|
| 全部通过 | `accept` | `verified`——与今天一致，只是多记两个计数 |
| **有失败** | `accept` | **`unverified`，`reason: "deliverables_failed"`**——机器证据压过 guard 意见 |
| **有失败** | `skip` | **`unverified`，`reason: "deliverables_failed"`**——证据压过「我验不了」 |
| **全部通过** | `skip` | **`verified`，`reason: "machine_only"`**——机器判据**本身**构成验收，而且要标明这一点 |
| **有失败** | guard 报错 / 超时 | **`unverified`，`reason: "deliverables_failed"`**——机器说了「没过」，这比「不知道」更强 |
| 全部通过 | guard 报错 / 超时 | **`error`——刻意不升级**（理由见下面的边界） |
| 有失败 | `revise` | `verification.status` 与今天一致（修订次数触顶 ⇒ `unverified`；预算类停机 ⇒ `non_continuable`）；`verification.guardVerdict.failures` 点名没过的那几条判据（issue #648） |
| 未声明判据 | 任意 | **逐字不变**：payload 无键、metrics 无键、事件无字段 |

`reason: "machine_only"` 是宿主**必须逐字读**的那一格：它的意思是「引擎用**宿主自己的判据**
验收了这次 run」，**不是**「guard 判过了」。如果你的策略要求 guard 本身必须判过，那就该把
`machine_only` 当成「我的 guard 跳过了——去收紧判据或 guard」，因为它描述的正是这件事。
聚合形式的同一个事实是 `metrics.deliverables_machine_only`（**只**在这一格出现）；
`metrics.verified` 在这一格**刻意不涨**：它数的是 guard 的 `accept` 裁决，语义一字不变。

因为 `machine_only` 就是 `verified`，所以一条声明了判据、guard 又 `skip` 的 CLI run：
判据全通过时退出码是 **0**（不再是 4），判据有失败时是 **2**。

改之前这两个面是**自相矛盾**的：判据已经**失败**的 run 仍然退 **4**（「没人验过」）、终稿标题
还是朴素的 `=== 终稿 ===`，而这次 run 自己的 metrics 里明明记着 `deliverables_failed: 1`——
机器已经判了，CI 读到的退出码却说它没判。本机修前实测的那一对是 `4` / `4`（判据通过 / 失败），
修后是 `0` / `2`。

**没有声明 `deliverables` 的宿主完全不受影响。** 没有判据就没有「机器结论」可以压过任何东西：
guard `skip` 仍然产出 `{ status: "skipped", reason: <guard 自己的 skip 原因> }`，CLI 仍然退 **4**，
payload 无键、metrics 无键、事件无字段。引擎自己的发布冒烟也属于这一类——

四条边界是刻意的：

- **`termination.reason` 不被改写。** 闸门只改 `verification`，不引入新的停机原因；
  既有的 `final_guard_unverified` 路径（修订次数触顶、不可续跑降级）一字未动。判据唯一
  影响到的控制流是下面那一节「`judge_done` 的交付物补齐轮」——它**多给一轮**，不改写停机原因。
- **guard 报错 + 判据全通过仍然是 `error`。** guard 抛异常/超时是**基础设施故障**
  （宿主回调写错、依赖挂了），把它升级成 `verified: machine_only` 等于用一条机器判据
  盖掉一次真实故障——宿主会读到「至少机器验过了」，而它该去修的那次故障被藏起来了。
  这个不对称是故意的：判据**失败**照样赢（`unverified`），因为「机器说没过」是一个
  已决的答案，而「guard 坏了」不是。
- **不可续跑终局也照核一次。** `max_rounds_cap` / `stall` /
  `continuation_exhausted` 上判据会跑一遍并记账，`revise` 收尾仍是既有的
  `non_continuable`。闸门只贴标签，不新造停止行为。这一面唯一的控制流后果是下面那节
  **预算类停机的补齐轮**（issue #436）：判据没过、且停机原因在引擎允许扩的集合里时，run 先多跑
  一轮把答案写下来，再降级。
- **事件只多字段。** `type: "final_guard"` 的事件带 `deliverables_failed: <n>`
  （只在声明了判据时出现），machine-only 那一格另带 `machine_only: true`——
  它的 `action` 仍是 `"skip"`、`reason` 仍是 guard 自己的 skip 原因，宿主不必读 metrics
  就能观测闸门。既有事件字段一律不动。

判据里该用哪个路径键：`fileWrites[].path` 是 `tool_use.input[pathKey]` 的**原始值**
（逐字，可直接 `stat()`）；`filesWritten[].path` 是 judge timeline 的 40 码点摘要
（只能当提示，见上面那张载荷表）。拿摘要建判据会**系统性误拦**已经做对的 run。

**本仓出厂的宿主只给「命名判据」，不开放谓词（issue #391）。** CLI（`erix chat` / `erix repl`）
有 `--require-deliverable [<path>]`，pi 扩展有 `requireDeliverable: true` 与 `deliverablePaths: string[]`。
两个工厂都在 `bin/final-guard.js`：`createDeliverableChecks`（`bin/final-guard.js`）产出
`files_written_exist`，`createNamedDeliverableChecks`（`bin/final-guard.js`）按宿主声明的路径
逐条产出一条判据。**都不接受宿主自带 `check` 函数**：
函数没法安全穿过扩展/工具边界（pi 要序列化 `details` 与 `structuredContent`，扩展装载面不是数据通道），
所以那个面只能选「跑哪几条命名判据」。

**两种语义，都刻意保留。** 它们回答不同的问题，谁也不是谁的细化：

| 声明方式 | 它问的问题 | 判据 | 模型什么都不声明时 |
|---|---|---|---|
| `requireDeliverable: true`（裸 `--require-deliverable`） | 「**你说过要写的东西**还在盘上吗」 | `createDeliverableChecks()` 读 `fileWrites` | 空集合时**通过**；`fileWritesBlind` 为真时仍通过，但附带可见的 `detail` 降级，因为空台账不证明没有写入文件 |
| `deliverablePaths: [...]`（`--require-deliverable <path>`） | 「**这次任务要求的这些文件**在盘上吗」 | `createNamedDeliverableChecks(paths)` 读宿主清单 | **不通过**（判据与模型的嘴无关） |

#### `judge_done` 的交付物补齐轮（issue #435）

`judge_done` 是最省钱的出圈方式，而它从前是**唯一一处「机器结论只换来一个标签」**的地方：
判据一直有核（`judge_done` 本来就在 guard 的停机原因集合里），失败也会把 `verification` 压成
`unverified` / `deliverables_failed`——但 `deliverablesAllPassed` 在控制流里**一个读者都没有**，
于是 run 照样收尾。按 run 口径实测：`judge_done` 的 precision 只有 **77%**，confidence 中位
**1.00**（很自信地错）。

**这是行为变更，对声明了 `deliverables` 的宿主是 breaking。** 下面三条**同时**成立时，run 会多跑
**一轮**而不是停机：

1. 停机原因是 `judge_done`；
2. 本轮 guard 裁决是 `accept`；
3. 至少一条声明的判据没过（`deliverablesAllPassed === false`）。

引擎随后注入**一条** `judge-control` 用户消息，点名失败的判据（判据的 `name` 与你 `check` 返回的
`detail`——引擎从不解释判据语义），循环继续。模型真把交付物补上，下一次 attempt 重算判据就能拿到
`verified`；补不上则与从前逐字一致（`judge_done` + `unverified` / `deliverables_failed`）。

四条上界，全部复用既有机制、不新造：

- **每 run 一次。** 补齐轮与预算类停机的补跑桥（#386 切片 3）**共用** `guardExtensionUsed` 配额，
  所以一个 run 无论谁先开口，总共只能领一次「额外一轮」；配额随 run-state 落盘，崩溃后重新续跑
  不会再领一份。不设限的实测形状是「评审恒 done + 判据恒失败 ⇒ 剩余轮次全被烧掉」（4 轮烧成
  8 次 provider 调用，终局反而变 `final_guard_unverified` / `non_continuable`）。
- **governor 自己的扩轮闸**（`extensionAllowed`）与**预算闸**（`guardExtensionBudgetAllows`：
  上下文预算 + 聚合输出预算）逐字照用。
- **`skip` / `error` 永不触发。** 「没人验收」不等于「交付物没交付」，那两格保持既有的
  `unverified` / `error` 结论。
- **未声明判据 ⇒ 逐字不变**：不多跑一轮、不多发一次请求、不多一个 metrics 键。

宿主能观测到什么：一条 `type: "final_guard_extend"` 事件，带 `guard_extension: false`、
`reason: "deliverables_failed"` 与 `deliverables_failed: <n>`（与 guard 补跑桥同一个事件名——
它就是「引擎又给了一轮」这件事，两个触发面仍然可区分），以及
`verification.metrics.deliverable_gap_rounds`（**只在**真的发生过补齐轮时出现）。

#### 预算类停机的补齐轮（issue #436）

`judge_done` 不是唯一「机器结论没有读者」的停机面。另一半是**预算类停机**，而且它们恰恰是
「算出来了但没地方写」撞上的那两格：循环被 `max_rounds_cap`（或 `continuation_exhausted`）掐停，
判据核过一遍、没过，run 带着一个标签收尾，盘上什么都没有。#435 只接了其中一个停机面；本单把
**同一段落地动作**接到 `FINAL_GUARD_EXTENDABLE_REASONS` 上，并且**两条出口都接**——
`src/loop/orchestrator.js` 里 governor 的 stop 分支，以及出圈后的强制收尾那一段。**没有第二套
nudge**：三个调用点跑的是同一个闭包，它复用的还是 `extensionAllowed` 那道闸、同一道预算闸，以及
#386 补跑桥那**同一份**一次性配额（`guardExtensionUsed`）。所以一个 run 仍然最多只多领一轮——
无论哪个机制先开口——而且「跑 → 崩 → 续跑」不会凭空多出一份（旗标落在 run state 里）。

三格就是这份契约的全部：

| 机器证据 | 停机原因 | 结果 |
| --- | --- | --- |
| `deliverablesAllPassed !== false`（没声明判据，或全过） | 任意 | **逐字不变**——不多跑一轮、不多发一次请求、不多一个 `deliverable_gap_rounds` 键。健康的 run 不会被啰嗦 |
| 任一条判据没过 | `max_rounds_cap` / `continuation_exhausted` | **一轮**补齐轮：引擎注入**一条** `judge-control` 用户消息，循环继续；模型真把交付物写下去，下一次 attempt 重算判据就可能拿到 `verified` |
| 任一条判据没过 | 这个集合之外的任何原因（含 `stall`） | **不补**——run 与从前逐字一致（`final_guard_unverified` / `non_continuable`）。stall 的定义就是「连续无进展」，给它轮次是纯烧钱 |

三条值得逐字读的边界：

- **触发面是机器证据，不是 guard 的意见。** 补齐轮读的是 #435 读的**同一份**「本轮
  `deliverablesAllPassed === false`」，所以 `skip` / `error` 那两格照旧永不触发（「没人验收」
  不等于「交付物没交付」）；`revise` 有它自己那条 opt-in 补跑桥——两个触发面互不顶替。
- **`termination.reason` 仍然不被改写。** 补齐轮多给一轮，不改写停机原因：真把交付物写下去的 run
  走它本来那条出口（实测形状是 `end_turn` + `verified`），补不上的与从前逐字一致。
- **每个面用的是同一句话。** 注入的控制文本点名失败的判据（判据的 `name` 与你 `check` 返回的
  `detail`），并以工单点名缺失的那句开头：**先把结论写进交付物路径**（`落盘优先`——
  只做写入与只读核对，不开启新的计算，正文里一句「我已经做了」不算数）。governor 的收尾 nudge
  现在也说同一句话：那条 nudge 是撞墙之前最后一次带工具的真实轮，而工单里的失败形状是「根本没
  得到把东西写下来的那一轮」，不是「算不出来」。

宿主能观测到什么：与 #435 同一个 `type: "final_guard_extend"` 事件，但多带一个 `stop_reason`
字段（`"judge_done"` / `"max_rounds_cap"` / `"continuation_exhausted"`），两个触发面因此仍然可
区分；外加 `verification.metrics.deliverable_gap_rounds`（**只在**真的发生过补齐轮时出现）。

#### 内容判据：`files_written_content_not_placeholder`（issue #435）

引擎**不内置**任何判据、也不读盘（就是上面那条分工纪律）。按 run 口径暴露出来的缺口在**出厂**
这一侧：`bin/final-guard.js` 的两个工厂都只问 `exists()`，于是「文件在盘上」被当成「交付物已交付」。
在判完成却 0 分的实测 run 里，**8 个有 7 个是文件都在、内容错**；一次提示词实验还把失败模式推得更
具体——系统提示词加上「开局先建交付物骨架」之后，两个 run 第 1 轮写了 `TBD` 骨架、再没回去填。

`createContentDeliverableChecks()` 追加一条**可选**命名判据，CLI 面是
`--require-deliverable-content`（默认关闭，计入 20 条判据上限，且与其他判据一样**必须与
`--final-guard` 同用**）：

- `fileWrites` 里的每个路径都必须存在、读得出来、**非空**，且**整份不等于** `TBD` / `TODO` /
  `FIXME` / `<placeholder>`（大小写不敏感；忽略 markdown 装饰与句末标点，所以 `## TODO` 与
  被反引号包住的 FIXME 都会被抓住）；
- **含但不等于**占位符的正文**刻意放行**（`TBD: 明天补数据` 是正常正文）。这条反向锚不是客套：
  一条会误杀正常内容的判据会被宿主直接关掉，而关掉的闸门比没有闸门更弱；
- 它**不**声称内容**对**。机器判不了语义，一个错答案只要不是占位符照样过。要判正确性，请用你自己
  的 `check` 或外部评分器。

布尔那条是「没撒谎」判据，不是「做了事」判据：**一次工具都没调**的 run 不会声明任何写路径，
于是判据通过、`verification` 变成 `verified`（issue #391 回帖里的实测）。「这次必须交付
`report.md`」只能靠命名路径表达。反过来命名那条也替代不了布尔那条——探索型任务事先不知道文件名，
但「别声称写了 A 又把 A 写丢」仍然要核——所以宿主可以两条都给（条数相加，合计受
`DELIVERABLES_LIMIT` 约束）。

四条随之而来的事实：

- **两者都不能单独用。** 判据是拦 guard `accept` 的闸门，而引擎只在 `finalGuard` 存在时才核它
  ——所以 `--require-deliverable` 不带 `--final-guard`（以及 `requireDeliverable` / `deliverablePaths`
  不带 `finalGuard: true`）是**用法错误**，不是静默空转。CLI 那一种组合的行为从 `exit 4` 变成了 `exit 1`。
- **`cwd` 是宿主的责任。** 判据按 `cwd` 解析相对路径，而那个 `cwd` 只在宿主传了
  `runToolLoop({ config: { run: { cwd } } })` 时才存在（扁平 `cwd` 已在 issue #498 S3 的 A15 退役）；引擎永远不补、不 `chdir`、也不检查它是否存在——判据于是 fail-closed
  （`ok:false`），这正是 #391 的原始症状。`erix chat --cwd <dir>`（缺省进程工作目录）与 `erix_run`
  必填的 `cwd` 参数就是这处接线。绝对路径不需要 `cwd`。
- **判据与 guard 共享一份预算。** 两者的上限都是 `finalGuardTimeoutMs`，而判据在**每次** attempt
  里跑在 guard **之前**，所以按「3 × 超时」算硬 abort 余量的宿主，每声明一条判据就要多留一个超时
  （1 条判据 + pi 扩展的 10s ⇒ 3 × (10s + 10s) = 60s；N 条 ⇒ 3 × (10s + N × 10s)）。
- **布尔那条的已知局限。** `fileWrites[].path` 是模型给的**原始**路径：若它是相对路径而宿主 `cwd`
  与进程工作目录不同，存在性检查会按进程 cwd 解析、可能误判。要求「某个具体文件必须在盘上」请用命名判据。

### 宿主侧的 guard 接线与截止线余量（issue #314）

pi 宿主扩展（`examples/pi-extension/erix-run-core.js`）带一个 `finalGuard` 开关，**默认关**。
开关关着时，扩展交给 `runToolLoop` 的 options 里**根本没有 `finalGuard` 这个键**（而不是一个值为
`undefined` 的键），所以 `verification` 仍是 `{ status: "skipped", reason: "no_final_guard" }`，
`end_turn` 依旧是一个声称而不是一个证明。传 `finalGuard: true` 时，循环才会拿到回调，并拿到一个
**显式给小的** `finalGuardTimeoutMs`（`FINAL_GUARD_TIMEOUT_MS`（`examples/pi-extension/erix-run-final-guard.js`）= 10000），
而不是依赖引擎默认的 30000。

这个超时必须显式给，理由在 guard 所处的位置：引擎只在**轮边界**查 run 截止线
（`remainingMs`（`src/loop/orchestrator.js`）），stop 判定 → guard 调用之间**没有** deadline 检查；
而骑在循环之上的宿主自己还有一根硬 abort 定时器（`runErixRun`（`examples/pi-extension/erix-run-core.js`））。
靠引擎默认值时，一次 guard 调用 + 最多 `finalGuardMaxRetries` 次 revise 可以等 `3 × 30000` ms
——全部落在宿主定时器早已过期**之后**：token 花了，结论被自己的 abort 抢掉。所以扩展同时做两件事：
把单次等待预算压低，并把硬 abort 往后挪 `FINAL_GUARD_WORST_CASE_MS`（`examples/pi-extension/erix-run-final-guard.js`，= 3 × 10000 ms），
而下发给引擎的 run 截止线**不动**（不拿它掩盖额外开销）。

开启的最坏成本：**最多 2 个额外模型往返**（引擎 `finalGuardMaxRetries` 默认 2）+ **最多 3 次
guard 等待**（每次上限是 `finalGuardTimeoutMs`）。成本落在宿主载荷的 `diagnostics.finalGuard`
（调用次数 / 累计墙钟 / `reviseRounds` / 声明与对不上的基点 / 派生结论提醒），与压缩、notes 两层
平级；引擎自己的计数仍在 `verification.metrics` 上（`guardMetrics`（`src/loop/orchestrator.js`））。
宿主不得把自己的计数当成引擎的，所以两边各带一个 `source` 字段。

扩展的谓词（`inspectFinalDraft`（`examples/pi-extension/erix-run-final-guard.js`））故意做得很窄：
终稿四段（`FINAL_DRAFT_SECTIONS`（`examples/pi-extension/erix-run-final-guard.js`），段名槽位也只在开关打开时
才写进系统提示词），外加**一个**硬闸——「基点」段声明的每个字面值必须在**本次** run 的
`tool_result` 块里逐字出现（`collectToolResultText`（`examples/pi-extension/erix-run-final-guard.js`））。
其余（比值、百分比、「总计」类）只提醒不拦。声明的基点对不上时，**任何分支都不 accept**：
重试用尽后循环以 `final_guard_unverified` 收尾，`verification.status` 为 `unverified`（`max_retries`）——
这是 fail-closed 规矩过了，不是答案过了。

### NotesStore 接口、作用域与写契约（0.12.0）

`NotesStore` 端口有六个必需方法：

```text
write, read, list, complete, revoke, purge
```

`createBuiltinNotesTools` 在 assembler 创建期即经 `assertNotesStore` 校验——缺任一方法
在第一轮 run 之前抛 `TypeError`，不再静默回退到隐式 file store。`write`/`read` 是 run
作用域的记录读写对；`list` 返回朴素数组；`complete`、`revoke` 是生命周期方法；
`purge` 是维护方法，见 [notes 维护调度](#notes-维护调度0120)。

`list()` 返回 `NoteRecord[]`，不再是分页页面对象：

```js
const records = await store.list({
  scope: "run",
  scopeRef,
  // 均可选：
  limit,    // 仅显式传入时生效：钳制最大 200；不传 = 返回全部匹配记录
  filters,  // { state, tag, source, minRelevance }
  sort,     // "relevance" | "pinned_updated"（稳定比较，不裸调 localeCompare）
});
```

不给 `limit` 返回全部匹配记录——内部消费方（`complete` 与宿主自建清理循环）依赖这个
全量语义。无 cursor、无 `cursor_stale` 状态、无 scope revision 协议：维护者复盘实测
（单 run 平均约 2 条、峰值 9 条）判定翻页与版本锚为 YAGNI，0.12.0 出厂前削减
（ADR-018 D3 决策反转）。`purge` 无分页协议——一次调用全量扫描处理每个 scope
（见 [notes 维护调度](#notes-维护调度0120)）。

显式传入的 `limit` 先校验再钳制（`normalizeListRequest`（`src/store/notes-port.js`），issue #183 第 5 组）：
不是正 safe integer 的值——`0`、`-1`、`1.5`、`NaN`、`2**53`、字符串——在读取任何数据
之前就抛 `TypeError`；而任何大于 200 的值被钳到 200，不是报错。契约套件现在用
超过 200 条存量钉住这两半：默默把 `limit: 0` 归一化成 `1`、或对 `limit: 5000`
返回 5000 条的宿主会变红。

文件型 `NotesStore` 在适配器边界上对每个 `scopeRef` 做一次规范化。`../escape`、绝对
路径、编码分隔符等不安全的 scope 引用会被映射为稳定的 `run-h-...` 目录；目录与持久化的
`record.scopeRef` 使用同一个规范值。宿主与技能必须把原始逻辑 scope 引用交给适配器，
不要预先规范化。已处于规范哈希形态的既有目录仍可读，并参与 list、complete、revoke、purge。

文件适配器假定每个 scope/key 只有一个写入者。并发的读-改-写更新可能丢一次更新及其被
取代的历史（last-write-wins）。这条一写者规则是**这个适配器**的属性，不是端口的：
拒绝并发同键写中落后一方的 store（比较-交换）是合法的 `NotesStore` 实现，随包契约
套件已不再要求两个并发写都成功——last-write-wins 断言已搬到文件适配器自己的测试树，
比较-交换宿主改跑可选的 `notesStoreCasContract` 子套件（见
[契约测试套件](#契约测试套件issue-183)）。在文件适配器上需要并发更新的宿主必须在
宿主边界串行化；适配器不提供锁或其他并发机制。`revoke`
在 API 层再进一步：`expectedState` / `expectedUpdatedAt` 并发护栏让与其他写入方竞态的
revoke 返回 `{ status: "unchanged" }`，而不是覆盖它没见过的记录。

`revoke` 承诺的是记录**不再可被观察到**（issue #183 第 3 组，裁决 3B）。一次
`{ status: "found", revoked: 1 }` 的结果之后，记录不得还能被当成 active 笔记读到：
`read()` 要么返回一个 `state: "revoked"` 的墓碑，要么因为 store 已把记录直接删掉而返回
`undefined`，两种形态都合法。不变的是护栏行为而不是存储形态：对不存在的 key 的
revoke 答 `{ status: "missing", revoked: 0 }`，重复 revoke 不得再多加一次撤销（墓碑
宿主答 `unchanged`，物理删除宿主答 `missing`）。「墓碑不可复活」从未是现行承诺——
引擎里没有任何路径消费 `revoked` 态，所以 revoke 时物理删除的宿主不是较弱实现，
宿主也不得把「行还在」读成一个保证。

两种 scope 拓扑都合法且都在承重（issue #183 第 7 组）。**接口级多 scope 是硬能力**：
每个请求自带 `scopeRef`，一个 store 实例服务多个 scope，而 `purge` 是唯一扫遍
所有 scope 的方法（它忽略 `scopeRef`）。**实例级固定 scope 同样合法**：官方 assembler
`createBuiltinNotesTools`（`src/tools/notes.js`）就是在创建期绑定一个逻辑 run scope、
全部返回视图复用该绑定，因此一个「每租户/expert 一个 store 实例、底层共享多 scope 数据库」
的宿主与上游同形，不是偏航。要拿固定 scope 的宿主端口跑契约套件，适配点在 factory：交给套件一个能把
请求里的 `scopeRef` 解析到该 scope 对应实例（按需创建即可）的 factory，而不是把
这个字段丢掉——套件里那些同时点名两个 scope 的断言（`other-run`、规范化的
`run-h-...` 形态）正好是丢弃 `scopeRef` 的 factory 会为之变红的那几条。

记录时间字段在每次读取时兜底：缺 `updated_at` 回退 `created_at`，两者都缺用固定 epoch
`1970-01-01T00:00:00.000Z`（适配器绝不替没写过的记录伪造"现在"）。
`normalizeNoteRecord()`（从 `src/store/notes.js` 导出）是适配器 read/list 出口与
tools 层（注入 store）共用的兜底。

### Notes 工具注册来源

规范的 notes 工具实现位于 `src/tools/notes.js`。headless 宿主可以从包根或
`erix-agent/tools` 子路径调用 `createBuiltinNotesTools({ notesDir, notesStore, runId })`
（Tier 2 宿主集成）。工厂是全套 assembler：创建时即绑定逻辑 run scope、notes 目录
（`notesDir` ?? `ERIX_NOTES_DIR` ?? `~/.erix/notes`）与单一 `NotesStore` 实例，
所有返回视图共用它们，并强制覆盖调用方伪造的 `__erix` 注入。返回对象包含：

- `definitions`——四个 `note_*` schema；
- `resolveTools`——registry schema 解析视图；需要 `ToolProvider` 形态的宿主
  （如用于聚合多套工具）自己写一个 duck-typed 的 `{ listTools(sel) }` 对象包住
  `notes.definitions`——本包不提供工具 provider 工厂；
- `executors(name, input, context)`——registry 位置参数形态；
- `executeTool({id, name, input, context, signal})`——结构化形态，对齐 `runToolLoop`/
  run-snapshot-executor 的调用约定（位置参数形态 `executeTool(name, input, context)`
  为兼容既有调用方保留）；
- `lifecycle`——单一收尾钩子（0.12.0）。`onRunComplete` 只调 `completeRun`
  （active → done），返回 `{ completed, errors }`。收尾错误收集在返回值的
  `errors[]` 里返回，不抛出覆盖主错误。入参接受可选的 `reportPersistenceFailure`
  reporter（`onRunComplete({ reportPersistenceFailure })`）：注入后 complete 期间的
  store 失败像工具执行失败一样经它上报。没有 `onRunStart` 钩子，引擎侧也没有
  liveness：run 起点对 notes 零维护。无参调用（如下例）保持原行为——失败只经
  返回值的 `errors[]` 或抛出的错误可见；
- `semanticStateProvider`——ADR-015 折叠点 notes 小抄目录（仅 active、最多 20 条、
  pinned 优先后按 `updated_at` 排序、版本回声 `state.stateVersion`）。入参 payload
  接受可选的 `reportPersistenceFailure`：显式传入时，store list 失败经它上报
  （该情形下 provider 仍返回 `undefined`）。

典型接线（显式 try/finally）：

```js
const notes = createBuiltinNotesTools({ runId, notesDir, notesStore });
try {
  return await runToolLoop({
    /* ... */
    tools: [...hostTools, ...notes.definitions],
    executeTool: async (execution) => {
      if (notesToolNames.has(execution.name)) {
        return notes.executeTool(execution);
      }
      return hostExecuteTool(execution);
    },
    semanticStateProvider: notes.semanticStateProvider,
  });
} finally {
  const { errors } = await notes.lifecycle.onRunComplete();
  for (const failure of errors) {
    hostReportCompletionError(failure.operation, failure.error);
  }
}
```

notes 写失败经引擎的通用宿主持久化失败报告桥上报（`context.reportPersistenceFailure`，
`port: "notes"`），不得静默吞错。宿主仍负责选择并注入 `NotesStore` 与逻辑 run scope。

active orphan 清理完全是宿主的事：引擎没有 liveness 知识。想回收死 scope 的 active
笔记的宿主，用公开原语自己写三行循环——`store.list({ filters: { state: "active" } })` +
`store.revoke({ ..., expectedState, expectedUpdatedAt })`——死活判据用宿主自己的知识
（调度器状态、进程表、最后心跳）。`expectedState`/`expectedUpdatedAt` 护栏吸收
宿主 list 与 revoke 之间的陈旧读窗口；没有这类循环的宿主永不自动回收 active orphan
（宁积累不误杀）。

**note 的 provenance 是调用方自报的 metadata，不是事实。** 记录上 `source` 以外的
`provenance` 字段——`verified`、`toolUseId`、`round`——由调用方自报、可被伪造，
不得作为授权输入或任何 guard 的依据。run 实际做了什么，事实依据是归档 transcript
（账本里的 `tool_result` 文本，ADR-016）——issue #1266 起超限结果只交回「开头片段 + 引擎桩」，
只存在于被丢掉那段尾部里的值不再可取——而不是 note 记录上的任何字段。

CLI 的 bundled `skills/notes/skill.mjs` 已于 v0.11.0 退役（issue #61），与 assembler
别名键一并移除：notes 统一经 `createBuiltinNotesTools` 工厂交付，`erix skills`
不再列出 bundled notes skill（用户/项目 skill 发现不受影响）。旧第三方 skill
loader 请直接 import `src/tools/notes.js` 或 `erix-agent/tools` 子路径；bundled notes
shim 自身的 `getSkillDefinition` 导出（`erix-agent/tools` 子路径的
`getNotesSkillDefinition`）已随 shim 一并删除，通用 skill loader 对第三方 skill 的
`getSkillDefinition()` 支持不受影响。它不是第二套
实现，也不再是可独立复制运行的 skill；
可移植集成应使用 npm 包入口。

### 文件工具注册

文件工具的规范实现是 `src/tools/file-tools.js`。无头宿主**只能**从 `erix-agent/tools`
子路径调用 `createFileTools({ cwd, paramErrorMode })`——它**不**从包根导出
（ADR-005 第二层：「不属于主导出，只能经显式 `import … from "erix-agent/tools"`」；
`package.json` 的 `exports` 只有 `.` / `./tools` / `./contract-tests`，无深路径），
这就是 Tier 2 host integration。库不带牢笼：路径边界**不是**库的能力。库用
`path.resolve(cwd, value)` 归一每个路径——不 `realpath`、不做 containment——且不做
安全承诺（ADR-009 把牢笼留给宿主：容器隔离 / exec 策略）。历史上的
`allowRead` / `allowWrite` 谓词已在 0.35.0 删除（issue #1051）：`exec` 住在 CLI 装配层、
完全绕过库（ADR-005），且 cwd 里一个指向外部的 symlink 仍能读出外部文件，
两个谓词装不出真正的边界。仍传 `allowRead` / `allowWrite` 会抛 `TypeError`。

返回对象包含：

- `definitions`：`readFile` / `tree` / `edit` / `writeFile` / `glob` / `sqlite_query` 六个
  schema（项数与名字由契约套件 `fileToolsContract` 断言：`test/contract/file-tools.js`；
  `glob` 与 `sqlite_query` 由 issue #261202-07 加入，三个内容搜索工具在同一版本退役）。
  工具名与既有字段（`offset`/`limit`/`path`/`pattern`/`glob`/`depth`）保持不变，自带过 CLI
  那份实现的宿主接上本工厂是零迁移；新参数一律 snake_case：`glob` 收
  `pattern`/`path`/`exclude`，`sqlite_query` 收 `path`/`sql`；
- `GREP_MAX_RESULTS_HARD_CAP`（**200**）仍从 `erix-agent/tools` 导出，但库已**不再自带**内容
  搜索工具（ADR-023）。它是**宿主自建搜索工具的共享命中上限**：把这类工具的 `max_results` 钳到
  这个值，输出预算与已退役的工具同一口径。改它属契约变更，由 `test/docs-defaults-drift.test.js` 钉住；
- `executeTool({id, name, input, context, signal})`：与 `runToolLoop` /
  run-snapshot-executor 调用约定对齐的结构化视图（同时保留位置形态
  `executeTool(name, input, context)` 以兼容现有调用方）。放在**顶层**的 `signal`
  会被并入 `context.signal`；遍历每 32 个条目让出一次事件循环，且**仅在存在
  signal 时**插入，所以不可中止路径的开销与行为零变化；
- `executors(name, input, context)`：registry 的位置参数视图，CLI 用的就是它，
  并在它旁边拼上自己的 `exec` 与 `todo_*`（ADR-005：库不自带会执行的工具）。

**路径边界不是库的能力**（issue #1051）。库不做越界判定：它从不拒绝任何路径，
于是既没有逐条跳过、没有为被拒路径写的排除账，也没有「越界 → 错误结果而不抛」
这条可依赖的规则了。宿主用自己运行环境的**文件系统视图**隔离路径（容器 / chroot / 只读挂载 /
受限 cwd，或宿主自己的文件服务；ADR-009）——`exec` 策略只关命令执行，**约束不住**文件工具
读写哪些路径。向 `createFileTools` 传 `allowRead` / `allowWrite` 现在会抛 `TypeError`（该选项已在
0.35.0 删除）。抛错只在 `allowRead` / `allowWrite` 不为 `undefined` 时触发：显式传 `undefined` 不抛、传 `null` 抛、其它未知键一律忽略。

**marker 字面量属 Experimental**（issue #188 三层分级，可在任意 minor 变）。所有
「跳过 / 截断 / 空命中」字符串：`[已跳过 …]` 排除账、`[另有 N 条未列出 …]` 与
`[另有 N 个目录未展开 …]` 两个 tree marker、
`[共 N 行（文件 <size>），剩余 M 行；下一步：readFile 传 offset=K 继续]`（`<size>` 段是
`formatSize()` 渲染出的该文件真实大小——issue #267 补上它，是因为只看行数答不了「剩下的内容能不能
一次读完」；同一段结果里它不会与裸字节数并排出现），以及空命中
的 `（无命中）`，全部由 `src/tools/file-tools.js` 里**单一** marker 生成函数产出
（executor 只传语义值，不各自拼带方括号的字符串）。这正是文案能只改一处、而不是
改五个调用点的原因。需要稳定信号的宿主只能按拿到的工具结果分支，不得按 marker
子串匹配。

**截断 marker 必须给出一条可执行的出口**（issue #196 R1）。只报告「已经截断了」是半件事：
搜索的 `metadata` 进 transcript 但**不上 wire**，marker 文本是模型唯一读得到的通道，
一条没有出口的 marker 等于让模型自己猜那个数。所以每一处读/搜截断的 marker 都以
`；下一步：<工具> 传 <参数>=<值>` 收尾，带的是**本次调用**的真值——行窗口或 `max_bytes`
触顶后下一次 `readFile` 该传的 `offset`、超宽行的**行号加文件路径**、命中截断后的续读
`offset`。marker 里允许出现的工具名只有本模块自己的（`readFile` / `glob`）：
`exec` 属 CLI 装配层（`bin/tools.js`），ADR-005 把「会执行东西的工具」挡在库外，写进去
就是给模型开一张本库兑不了现的支票——这一条相对 issue 原文是收紧。
两个追加细节（issue #196 第二轮）：其一，超宽行**没跨读块**时也要回报——整行落在一个
64 KiB 读块内时它是一字节都没回来（而不是回了一半），而 `max_bytes` 触顶 marker 的
`offset` 语义钉死为「下一个未读整行」，照做正好跳过它，那条行的剩余内容永远取不到；
所以两条 marker 的先后是固定的（触顶在前，被裁那行自己的行号 / `offset` / 路径 / 文件
大小在后），且触顶那条**不得声称内容完整**。

**结果文本里的字节数一律人类可读**（issue #196 R2）。`formatSize()`（与 `toolMarker()`
同文件、由 `src/tools/file-tools.js` 导出）按 1024 基数渲染 `B`/`KB`/`MB`/`GB`/`TB`
（`262144` → `256KB`、`1572864` → `1.5MB`、`1536` → `2KB`、`1073741824` → `1.0GB`、
`1649267441664` → `1.5TB`）；进位判据看的是**渲染后的值**是否到 1024，到就晋级上一档，
所以永远不会出现 `1024.0MB`，而 `1e12` 是 `931.3GB` 而不是只有 MB 档时那个六位数的
`953674.3MB`——六位数带单位等于没单位（issue #196 追加轮）。并且同一段结果文本里
**不会**同时出现可读值与裸字节数——同一件事给两个数，模型对不上账。阈值本身在本文与
`metadata` 里仍写裸数字，那里没有第二份数字互相打脸。

**这两个辅助函数的导出面限定。** `formatSize()` 与 `toolMarker()` 是
`src/tools/file-tools.js` 的**模块级导出**——上面那段描述的是模块内部，不是公共 API。
它们**不在公共 `exports` 面**上：`package.json` 只映射 `.` / `./tools` /
`./contract-tests`（无深路径），`erix-agent/tools` 的 barrel 也没把它们转出，因此
把本包当依赖安装的宿主**当前拿不到**这两个函数。需要同样渲染请自行实现；把它们转进
`erix-agent/tools` 是后续可选动作（additive minor），在那之前本段任何一句都不构成
导入承诺——而且 marker 文案本身仍属 Experimental（见上文），宿主应读结构化的
`metadata` 字段而不是解析 marker 文本。

宿主必须知道的默认值，因为它们会改变模型看到的东西（ADR-010：默认去噪只有在可撤销
时才是合法的）：

- `tree` 默认跳过 `node_modules`、`dist`、`build`、`target`、
  `vendor` 与 `.` 开头的目录（含 `.git`），除非传 `include_vendor=true` /
  `include_hidden=true`；结果尾部会带跳过数量，以及能撤销它们的开关名。排除账只点名
  **本次真的被跳过的类别**（vendor 目录 / 隐藏目录，各自带自己的计数与真实目录名样本），
  计数为 0 的类别一字不提；尾部开关提示只列调用方**尚未**传的 flag，所以已经传了
  `include_vendor=true` 的那次调用不会再被劝一遍（issue #222：旧文案写死
  `node_modules/.git 等 N 个目录` 并无条件劝 `include_vendor=true, include_hidden=true`，
  模型据此判定参数被忽略，弃用工具去跑 `shell grep`）；
- **`tree` 的 `depth` 缺省为 `3`。** 到顶时结果会附一条 `treeDepthCap` marker，带上未展开的
  目录数（`remaining`）与本次实际生效的 `depth`；想看更深层就传更大的 `depth`（单次条数上限
  另有 `treeEntryCap` marker，同样带 `remaining`）；
- **`tree` 的根标签可回放**（issue #215）。只要目标解析到工作目录根，首行就是 `./`——
  `path` 缺省、`.`、`./`、空串、绝对根路径、用 `..` 绕回来的写法，都给同一行首行与同一份
  条目，所以把首行当 `path` 传回去一定成功。此前除了字面 `.` 之外的写法都退成工作目录的
  basename，模型读成「根下有个同名子目录」，回放必然 `ENOENT`；
- **`tree` 指向非根目标时，首行也是可回放的相对路径**（issue #358，即 #215 的另一半）。
  目标在根之下时，首行是它**相对工具根目录**的路径（形如 `<父目录>/sub/`），去掉尾斜杠抄回
  `path` 就能逐字拿回同一棵树；两个同名的目录也分得开。此前首行是裸 basename，能不能回放全看运气；
- **`readFile` 会说出自己改过哪些入参**（issue #358）。`offset` / `limit` / `max_bytes` 都要过
  归一化与钳制（`offset:"120"` 在这里不算数字、负数钳到 0、小数向下取整、`max_bytes` 钳到
  `[1 KiB, 4 MiB]`），而兜底值恰好等于默认值 ⇒「被我改了」与「你本来就要这个」在旧输出里逐字
  不可分。现在这类调用会带 `[参数校正：…]`，同时给出原值与实际生效值。语义一字未改——这是**只报告**；
  `offset` 越过文件末尾时返回 `[已到末尾：…]` 并附真实行数，不再返回空串；
- **读侧路径错误保留通道、去掉 errno**（issue #358，#234 的尾巴）。路径不存在**仍然抛**——引擎会把
  抛出变成 `is_error: true` 并给 `toolStats.failures` / `toolErrorCount` 各记一次，改成返回文本就会
  把这次失败从账本上抹掉——但 message 用的是本模块自己的句式，且只出现相对工具根目录的路径，宿主的
  绝对路径不再被注进 transcript。`readFile` 指向**目录**时返回文本结果（`错误：路径是目录：…`），与
  `edit` 同口径：那是调用方给错了东西，不是 I/O 故障；
- **`glob` 是 Node 22 `fs.globSync` 的薄封装**（issue #261202-07）：它匹配的是**文件名/路径**
  而不是内容，且是纯 Node 子集——**完全不读 `.gitignore`**。`*` 不匹配点开头文件，`**` 跨目录，
  支持 `{a,b}` 交替。内置排除表（`node_modules`/`dist`/`build`/`target`/`vendor`、`.git`，以及
  `**/.*/**` 点目录）先生效，用户 `exclude` 的模式追加其后。结果上限 **1000** 条；触顶的结果追加
  一行截断说明，报出总条数与收窄 pattern/path 的建议，且每个结果都以作用域回显收尾。
  内容搜索不再是工具：走 `exec` 加宿主提供的 `grep`/`rg`；
- 空命中结果是 `（无命中）`，不再是空串；
- `tree` 截断永远带 marker，并给出剩余计数与能放宽它的参数；
- `readFile` 有界：单次返回不超过 `max_bytes` 个 UTF-8 字节（默认 `262144`，可用
  `ERIX_FILE_READ_MAX_BYTES` 覆盖，钳到 1024-4194304），行窗口按块扫行 + 早停，
  不再把整个文件读进内存；那个字节预算管的是行窗口与 marker——之后 `readFile` 还会**追加**
  最后一行，报出它上面那段文本的**估值** token 数（`[本次返回约 N token（引擎启发式估值，非真实 tokenizer）]`，
  issue #867），所以触顶那一次的实际返回会比 `max_bytes` 多出这一行。`readFile` 另接受一个可选的
  `max_estimated_tokens`（**无默认值**：不传就不设 token 上限）：它按引擎自己的**估值** token
  给同一份返回设第二道闸，字节上限仍然生效，**两者取更小的那个**。被 token 上限截住时，返回里
  会有一条 marker 点名该参数并给出续读要传的 `offset`——内容没有丢，只是分了页；
- 每条截断 marker 都以「可执行的下一步」收尾，带的是**本次调用**的真值（续读要传的
  `readFile` `offset`、被截那行的行号与文件路径），且只允许点名 `readFile` 或 `glob`——
  `exec` 是 CLI 自己的工具，不属于库（issue #196 R1）；
- 结果文本里的字节数一律人类可读（`B`/`KB`/`MB`/`GB`/`TB`，1024 基数，走 `formatSize`），
  可读值与裸字节数不在同一段结果文本里并存（issue #196 R2）；裸的默认值继续留在本文
  与 `metadata` 里。

**`glob` 是纯 Node 子集，不是 shell glob**（issue #261202-07）。底层就是
`fs.globSync`；能力面故意收窄：**完全不读 `.gitignore`**，`*` 不匹配点开头文件，vendor
排除是一份硬编码的内置清单，以结果尾部的作用域回显回报，而不是 ripgrep 那套 ignore
文件遍历。宿主不得把自己的模型或用户误导成「这就是 shell `find`」。

CLI 只保留装配与呈现：`bin/tools.js` import 本模块，自己只加 `exec` 与 `todo_*`，
且不传任何谓词，所以 CLI 行为与以前一致，仍是「无边界」。`bin/` 不再持有第二套
文件工具实现（issue #184）。

### 参数错误通道：`paramError`（issue #375）

「你的参数类型不对」今天有**四种形状**，要分清它们只能靠读措辞：

| 通道 | 示例调用 | 调用方今天拿到什么 |
|---|---|---|
| 静默强转 / 归一 | `readFile {max_bytes: "abc"}` | 照跑（数字字符串被强转）；`readFile` 尾部挂 `[参数校正：…]` |
| 文本 + 形状提示 | `edit {edits: "x"}` / `readFile {path: <目录>}` | `错误：…（收到 字符串 "x"）` / `错误：路径是目录：…` |
| 文本无提示 | *（pattern 示例随内容搜索工具一起退役）* | 通道仍在，任何发得出它的工具都还走它，但当前没有内置工具真的走到 |
| 裸 `TypeError` | `writeFile {content: 1}` | `TypeError: writeFile content must be a string` |

0.29.0 **新增**一个统一出口，那四条通道**原样保留**：默认行为一个字节都不变；旧通道自
**0.29.0 起标 deprecated**，在下一个 major 版本退役（见下文「退役」）。

**出口。** `paramError`（`src/tools/file-tools.js`）从 `erix-agent/tools` 导出，产出
`[参数错误：<tool> 的 <field> 期望 <expected>，收到 <type>（<preview>）；<detail>；下一步：<next>]`；
`paramErrorFacts`（`src/tools/file-tools.js`）把同一份事实交成数据
（`tool` / `field` / `expected` / `receivedType` / `receivedPreview` / `detail` / `next`），
给要自己渲染 UI 的宿主。`detail` 与 `next` 可缺省。出口是纯函数：同一份入参出同一段文本，不做 IO。

**选择性接线。** `createFileTools({ paramErrorMode })` 收 `"legacy"`（默认）或 `"unified"`：

- `"legacy"` —— 与 0.29.0 已发布的**逐字节**相同。随包的契约套件钉的就是旧文案，
  断言它的宿主不受影响。
- `"unified"` —— 同样这四种错误改由 `paramError` 出词。**只换文案**：被归一的仍然归一
  （不是拒绝），两个会抛的仍然抛 `TypeError`，所以 `toolStats.failures` /
  `toolErrorCount` 不会动。把「抛」改成文本结果属于行为变更，归退役那一版，不在这里。

其它任何 `paramErrorMode` 值在构造期就抛：静默回落等于又开一条「参数不对却没人告诉你」的
通道，而那正是本单要修的缺陷。

**信息对等。** 同一次坏调用，旧通道**带了的**事实新出口必须逐字同值，旧通道**丢了的**事实
（通常是「收到了什么」）新出口必须有。`paramError` 套件
（`test/tools/param-error-375.test.js`，复跑 `node --test test/tools/param-error-375.test.js`）
拿**两次真调用**逐格对账，不靠肉眼：

| 调用 | 旧通道 | 新出口 |
|---|---|---|
| `readFile {max_bytes: "abc"}` | `[参数校正：max_bytes="abc" …已按 262144 处理；下一步：…]` | field / 原值 / detail / next 逐条等于旧 marker |
| `readFile {path: <目录>}` | `错误：路径是目录：sub（readFile 只读文件；…）` | 同一个目录名、同一句 detail，外加指向 `tree` 的 `next` |
| `writeFile {content: 1}` | `TypeError`，没有收到的值 | 同样抛；`content` / `number(1)` / 不强转的理由 / `next` |
| `edit {edits: "x"}` | `错误：…不是合法 JSON："x"；…` | 同一个原值，外加 `field` / `next` |

**不强转。** `writeFile {content: 1}` 是**拒绝**，不是 `String()` 一下：`String({})` 会把
`"[object Object]"` 落到盘上，静默写坏一个文件比一次失败贵得多。

**退役。** 上面四条通道自 0.29.0 起标 deprecated：新的宿主代码应改用 `paramError`
（或把 `paramErrorMode` 切到 `"unified"`），下一个 major 版本删掉旧文案并把会抛的两条
并入统一结果。在那之前两套都在、两套都被测。

### 成功返回的顶层形态（issue #220）

`createFileTools().executeTool()` 的**成功**返回值要么是 `string`（每一次 `readFile` /
`tree` / `edit` / `glob` / `sqlite_query` 调用），要么是 `number`（只有 `writeFile`）。这些
形态是契约，不是实现细节：随包的 `fileToolsContract` 套件逐个断言它们的 `typeof`（以及
下面那个判别式返回的 `kind`），所以摊平、包一层或「统一成一种」都会把套件跑红，而不是
静悄悄落到宿主界面上。

| 工具 | 成功时的顶层形态 | 里面装的是什么 | `classifyFileToolResult().kind` |
|---|---|---|---|
| `readFile` | `string` | 带行号的正文；截断与跳过账以尾部 marker 行追加 | `text` |
| `edit` | `string` | 一行摘要 + unified diff | `text` |
| `tree` | `string` | 目录清单；剩余计数 marker 带能放宽它的参数 | `text` |
| `glob` | `string` | 匹配到的路径，随后一行作用域回显（触顶 1000 时另有一行截断说明） | `text` |
| `sqlite_query` | `string` | 结果行以文本渲染，超过 200 行时另有一行截断说明；失败返回 `错误：…` 文本 | `text` |
| `writeFile` | `number` | 写入字节数——是真正的数字，所以 `0` 是合法的成功值 | `bytes` |

宿主可以程着写的规则：

- **用 `erix-agent/tools` 导出的 `classifyFileToolResult` 钉形态，而不是用字符串包含去猜。**
  它返回 `{ kind, text, bytes, metadata }`，其中 `kind` 是判别联合
  `"text" | "bytes" | "content-metadata" | "unknown"`。`content-metadata` 是已退役内容搜索
  工具的形态；当前没有内置工具产出它，但这个 kind 留在联合里，让迁移途中的宿主仍能通过
  类型检查。宿主按 `kind` 分支，并在 `default` 里
  `assertNever(kind)`：引擎日后新增形态时，是宿主自己的编译在那个 `default` 上报错，
  而不是界面渲染出 `[object Object]`。
- `typeof result === "string"` **不是**成败判据：错误结果也是字符串（前缀 `"错误："`），
  顶层形态与 `readFile` 一致。区分两者只看错误前缀，绝不看形态。
- 裸 `number` 正是 `if (!result)` 这个写法出错的原因：`writeFile` 返回 `0` 的意思是
  「写入空文件成功」。
- 套件里的 `contentOf` 保留为给仍手工收敛的宿主准备的迁移期读取子（`metadataOf` 读取子
  随搜索工具一起退役了）。它是读取子，
  不是契约——上面那些断言才是。

### 文件编辑工具 `edit`（issue #191）

`edit` 是同一个 `definitions` 数组、同一个 `executeTool` 入口里的**第二个写工具**——
已经按上面「文件工具注册」接线的宿主，零额外接线就拿到它。它存在的理由：工具面此前
只有 `writeFile{path, content}`，改三行就得重打整份文件（`src/loop/orchestrator.js`
这类大文件——它的行数与 token 数随源码增长，现测尺寸请跑 `wc -l`，别信记住的数字），而这次整写本身还可能被模型自己的输出预算切断——
`continuation_exhausted` 在本库是一等的终止原因。`edit` 把「改一小段」的成本从
整文件量级降到 diff 量级。

```js
import { createFileTools } from "erix-agent/tools";

const fileTools = createFileTools({ cwd });

const edited = await fileTools.executeTool({
  id: "toolu_edit_1",
  name: "edit",
  input: { path: "a.js", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
  context: {},
});
```

宿主可以依赖的事实：

| 面 | 契约 |
| --- | --- |
| 入参 | `{ path, edits }`。`edits` 只收三种形状、且只收这三种：`[{oldText, newText}]`、单个 `{oldText, newText}` 对象、或上面两种的 JSON 字符串。其余形状（非法 JSON、`oldText`/`newText` 不是字符串、空列表）一律错误结果。收这三种形状是归一**形状**，从不猜意图 |
| 匹配 | 逐字节精确。`oldText` 必须与文件里某段文本逐字符相等，空白与缩进也算。**没有模糊兜底**：不做 NFKC 折叠、不做弯引号折叠、不做行尾空白容忍 |
| 唯一性 | 每条 `oldText` 必须命中且仅命中一次。0 次与 `N>1` 次都是错误结果；`N>1` 的文案会报出到底几处，以及前两处的行号 |
| 独立性 | 每条 `oldText` 都对**原文**匹配，而不是对同一次调用里前几条改完的中间态匹配；各条命中区间不得重叠 |
| 原子性 | 全部通过校验才写入。没有部分落盘，且「全部无变化」也是错误结果（`未做任何修改…`），不是静默成功 |
| 行尾 | BOM 保留；行尾里含 CRLF 的文件在 LF 空间里匹配、按 CRLF 写回。因此混合行尾的文件写回时会被归一到 CRLF——结果首行会写 `CRLF 行尾已保留`，而不是把这件事藏起来 |
| 结果 | 一行摘要（`已编辑 <path>，替换 N 处，首个变更行 N，写入 N 字节`，按实际情况追加 BOM/CRLF 说明），随后是 3 行上下文的 unified 风格 diff，按编辑区间分组，上限 8 段 / 200 行。被截断时追加一条带剩余计数与 `readFile` 下一步的截断 marker（ADR-010：去噪必须可撤销） |
| diff 保真度 | 这个 diff 是**自证凭证，不是补丁**：hunk 按编辑区间切、取整行边界并剪公共前后缀，因此它可能比最小 LCS diff **多**报变更行（绝不会少报），并且不承诺 `git apply` 可用。要逐字节确认请用 `readFile` |
| 护栏 | 目标超过 4 MiB、单次超过 64 条、含 NUL 的（二进制）文件、目录、不存在的路径，全部返回错误结果并给出下一步（新建走 `writeFile`，回读走 `readFile`） |
| judge | `edit` 在 `writeToolNames`（`["writeFile", "edit"]`）里，因此它的 `path` 不需要宿主配置就能进入 judge 的 `filesWritten`。那个集合是**引擎内部默认值**：issue #229 退役了 `config.run.writeToolNames`，所以既没有宿主拼法，也没有可合并的东西 |

**为什么本轮不做模糊兜底。** pi 的 `edit` 带 NFKC 归一、弯引号折叠与行尾空白容忍，
那是它的 transcript **踩坑之后**加的：模型从 `readFile` 回显里抄错一个字符就 0 命中。
本库没有这类 transcript 证据（与 issue #195 R4 把 `-i`/`-A`/`.gitignore` 挡在已退役的
内容搜索工具门外是同一条规则：没证据就别扩面），而兜底会把模型唯一能自证的信号
——`0 命中`，一个它可以据此行动的错误结果——换成「静默改到了另一个位置」。这正是
issue #184/#195 一路在收的那类静默撒谎。具体算账：一个看着像但错的模糊命中要一整轮
往返才能发现，一次精确匹配落空只花一次重试。日后要加兜底是 additive 的（它只放宽
匹配面，从不收窄），所以这里没有任何单向门。

给工具副作用分类的宿主（写日志、权限确认、TUI 的写入标记、重放策略）必须把 `edit`
当**写**：它的 `path` 参数长得和 `readFile` 一样，一份只把 `writeFile` 记成写工具的
名单会漏报每一次编辑。退役前的 `bin/tools.js` 工具面从来没有过这件事，而 CLI 现在把
`edit` 列进了工具清单行——这正是本次发布 `test/fixtures/cli-golden.json` 变更的原因。

### Glob 工具 `glob`（issue #261202-07）

`glob` 接替已退役的内容搜索三件套，负责**文件名/路径发现**（Tier 2 host
integration，注册路径与「文件工具注册」一致）。内容搜索本身不再是工具——
它走 `exec` 加宿主提供的 `grep`/`rg`。`glob` 是 Node 22 `fs.globSync` 的薄
封装：匹配路径，从不匹配文件内容。

宿主可以依赖的契约面：

- **参数**：`glob(pattern, path?, exclude?)`。`pattern` 必填且为非空字符串；
  `path` 默认 `"."`（工具根目录 / cwd），与其它文件工具走同一套路径解析规则；
  `exclude` 是可选的额外模式数组。`pattern` 缺失或为空返回错误结果文本
  `错误：glob 需要非空字符串 pattern（收到 <值>）；下一步：glob { pattern: "**/*.js" }`，
  无效 pattern 返回 `错误：glob pattern 无效：…`——都不抛。
- **glob 语法**：`*` 从不匹配点开头文件，`**` 跨目录边界，支持 `{a,b}` 交替；
  **不**查 `.gitignore`。
- **内置排除永远先生效**：`node_modules/**`、`dist/**`、`build/**`、`target/**`、
  `vendor/**`、`.git/**`，以及 `**/.*/**`（点目录）。用户传的 `exclude` 数组
  **追加**在这张内置表之后。
- **两种 `exclude` 基准不同，不许混用**（在 Node v22.23.2 上验证过，且已钉进
  源码注释）：**数组**形态按 **cwd** 解析模式——`["sub/deep/**"]` 有效而
  `["deep/**"]` 无效；**函数**形态收到的路径则相对 pattern 的静态前缀（配
  `sub/**/*.js` 时递到手里的是 `"c.js"` / `"deep"` / `"d.js"`）。两个参照系，
  选错一个就静默地什么都没排除。
- **结果**：一份纯 `string` 的匹配路径清单。结果上限 **1000** 条；触顶的结果追加一行截断说明，报出总条数
  （`（已截断：仅显示前 1000 条，共 N 条；建议收窄 pattern 或 path 后重试）`）与
  收窄建议。每个结果都以**作用域回显**收尾：`在 <path> 下按 <pattern> 查找，
  已排除 node_modules/dist/build/target/vendor/.git 与点目录`（搜索根就是工具根
  时 `<path>` 渲染为 `.`），模型因此永远知道自己搜了什么、什么被藏了。

### SQL 工具 `sqlite_query`（issue #261202-07）

`sqlite_query(path, sql)` 经 Node 内置 `node:sqlite`（`DatabaseSync`）对一个
SQLite 文件执行 SQL。它是**可写**工具——`CREATE TABLE` / `INSERT` 都能跑——
所以它**不在** `READONLY_INTERCEPT_TOOLS` 里（该只读放行集合是 `readFile` /
`tree` / `glob` / `note_read` / `note_list`）；按副作用分类的宿主必须把它
当写。

宿主可以依赖的契约面：

- **注册是门控的，模块是懒加载的。** 装配期**不** import 该模块：
  `process.getBuiltinModule("node:sqlite")` 在 Node 22 上会向 stderr 打一条
  `ExperimentalWarning`，每次启动各一次，这在每次拉起都不可接受。工具注册的条件是
  `typeof process.getBuiltinModule === "function"` **且** Node ≥ 22.5，模块在
  **首次调用**时才取。取不到时工具返回
  `错误：本运行时没有 node:sqlite（getBuiltinModule 取不到 DatabaseSync；需 Node ≥ 22.5 且启用 SQLite）`。
- **宿主显式关掉**：`createFileTools({ sqlite })`——传 `undefined`（缺省）走
  上面的按版本注册；传 `null` 是**宿主显式 opt-out**，把该工具从工具面上彻底
  移掉。工具永远不会「自动缺席」：一个未编入 SQLite 的 Node ≥ 22.5 运行时仍会
  注册该工具，并在首次调用时返回上面那段错误文本。无论运行时如何都想要它消失的
  宿主传 `null`；没有「不可用 ⇒ 自动不注册」这条路径。
- **path** 与其它文件工具一样相对工具根解析；数据库以 `DatabaseSync` 打开、
  执行、在 `try/finally` 里关闭。
- **结果**：行以文本渲染，上限 **200 行**，超出附一行截断说明
  （`（已截断：仅显示前 200 行，共 N 行；建议加 LIMIT 收窄）`）；任何 SQL /
  运行时错误都以 `错误：…` 文本返回而非抛出。
- **读/写回落判定**：在没有 `StatementSync.columns()` 的运行时上，读/写判定
  回落到按首关键字分类；此时 `INSERT … RETURNING` 会被当作写操作，回传行不返回。

### 技能加载器注册（issue #197）

技能包 loader 的规范实现是 `src/skills/loader.js`，经 `erix-agent/tools` 导出——
**故意没有**新增 `./skills` 子路径：打包面一字不改，本来就读 `./tools` 的宿主不需要多一条 import 映射。
`bin/skills.js` 只剩装配 + re-export（它唯一的职责是把自己那份内置技能目录补进去），
所以 `erix skills` 与 repl 的 `/skills` 行为与搬迁前逐字一致。

公开面是六个函数：

- `skillDirectories({ home, cwd, skillsDir, bundledDir })` — 返回真实存在的技能根，顺序是
  用户全局 → 项目本地 → 内置；
- `discoverSkills({ home, cwd, skillsDir, bundledDir })` — 一级技能目录 `[{ id, dir }]`，
  尾部挂一个不可枚举的 `errors` 数组；
- `loadSkill(dir)` / `loadAllSkills(options)` — 校验单个技能目录 / 全部已发现的目录；
  **增量字段（issue #261213-02 F6）：** 技能写了 `skill.description` 时，返回条目多一个 `description` 字符串；
  技能没写时**根本没有** `description` 这个键（不是 `description: undefined`）。这是纯增量——不带描述的形状
  （`{ skillId, entrypoint, tools }`）与历史形状逐字节相同，忽略该字段的宿主行为不变。
- `buildSkillTools({ home, cwd, skillsDir, bundledDir, excludeSkillIds, builtinNames })` —
  装配出 `{ definitions, executeTool, errors }`，`errors` 同时带上所有被跳过的原因；
- `warnBuiltinToolConflicts(errors, { warn })` — CLI 那条同名冲突的一次性告警。

**`bundledDir` 是宿主必须看懂的那个选项。** 内置技能目录**归调用方所有**：库绞不按自身
文件位置推导它，不传 `bundledDir` 就等于内置根压根不参与发现——只看 `<home>/.erix/skills`
与 `<cwd>/.erix/skills`。理由不是风格：退役前的 `bin/skills.js` 把路径写成相对 `import.meta.url`
的 `../skills`，文件住在 `bin/` 时恰好命中 `<package>/skills`，搬到 `src/skills/` 就差一层，
宿主从 `node_modules` 里解析这个包时又是另一套。猜错的失败方式是**静默**的——内置技能就是
发现不到了——所以这个参数是契约而不是便利顶。CLI 传自己的 `<package>/skills`；宿主传自己
那一份，或者什么都不传、只拿用户级与项目级技能。

优先级是定死的：内置技能在同名竞争里输给用户全局技能，用户全局技能又输给项目本地技能
（扫描顺序 内置 → 全局 → 项目，后者替换前者）。`skillsDir` 是单目录覆盖（即 CLI 的
`--skills-dir`）：一旦给出就只扫那一个目录，相对值按 `cwd` 解析。

**发现与校验都不阻塞，且每个失败都可枚举。** `loadSkill` 对单个目录是抛错（不支持的
`schema_version`、绝对路径或逃逸技能根的 entrypoint、空 / 重复 / 畸形的 `tools`、既没导出
`getSkillDefinition()` 也没导出 `getTools()` 的模块），`loadAllSkills` / `buildSkillTools`
会把每一次抛错转成一条 `{ skillId, dir, error }` 记录——`error` 是字符串，该技能**整体**被
跳过（不会留下半套工具），同一根下的其他技能照常装配。工具名与 `builtinNames` 冲突的技能
也按同一条路回报并被跳过，而不是静默覆盖内置工具。宿主可以对「记录形状」与「整体跳过」这两件事
编码，不得对那些错误文案编码。

`buildSkillTools` 交出去的是经 `createScene` 包装的工具 part，于是两条调用路径的行为不同，且都是
有意的。经 `assembleToolSurface` 的 `executeTool`（宿主真正在跑的那张面）时 registry 先判：缺
`required` 字段或字段类型不符会拿回 registry 的 `Tool <name> …` 文本，未注册的名字拿回
`Unknown tool: <name>`——**这条路不抛**。直接调 part 自己的 `executeTool` 会绕过 registry，未知名
在**那条路抛** `未知工具：<name>`（issue #1093：字符串形态会让未知工具名看起来像工具输出）。
技能模块是**在宿主进程内、以宿主的权限**被 import 的——库不提供任何沙箱（ADR-008，
ADR-009 把牢笼留在宿主侧），所以 `excludeSkillIds` 与 `builtinNames` 是策略输入，不是安全边界。

**0.35.0** 起，装 schema 清单的那个字段改叫 `definitions`（旧名 `tools`），于是 `buildSkillTools`
交出的就是每个工厂都产出的那一个**工具 part** 形状——`{ definitions, executeTool(name, input, context) }`，
位置参数。宿主可以把它连同别的 part 一起直接交给 `assembleToolSurface({ parts })`（唯一的装配点，从
`erix-agent/tools` 导出、`bin/tools.js` 再导出一份）；该装配器按名去重（先到者赢）、用 `createToolRegistry`
造 `executeTool`，于是校验与 `Unknown tool:` 文案在整张面上行为一致。`executeTool` 缺失或不是函数的
part **一条定义也不贡献**（整份往 `errors` 记一条），`name` 不是非空字符串的定义单独跳过并各记一条——
不会让跑不了的东西进面。库面是返回 `Unknown tool:` 文案；CLI 与 REPL 用 `bin/tools.js` 的
`createCliExecuteTool(surface)` 包住它，保留自己“未注册名**抛** `未知工具：${name}`”的旧口径，并把
`errors` 逐条写 stderr 告警（不因它抛）。

`erix-agent/contract-tests` 里的 `skillsLoaderContract(label, { discoverSkills, loadSkill,
buildSkillTools })` 会断言「内置目录由参数决定」「优先级」「不阻塞且可枚举的 errors 形状」
「产出是 ToolSchema 形态」四组事实，对宿主接进来的任何实现都跑同一套。

### notes 维护调度（0.12.0）

根规则是**会话时钟**（ADR-018 D7）：笔记寿命 = 会话寿命 + 保留期（尸检期）。
会话最后活动由宿主定义——CLI 用 transcript mtime（30 天无对话活动的 session，
其笔记随 transcript 过期一起清理）；调度型宿主用调度器状态。引擎不猜不问。

库内 `store.purge()` 是没有会话时钟的宿主的可移植兜底基线：对每个 scope 目录，
若全部记录文件的最新写入（最大文件 mtime——不解析 JSON）早于
`now - ERIX_NOTES_RETENTION_MS`（默认 30 天），**该 scope 的全部记录文件（含
active）整体删除**，空目录一并移除；未超期的 scope 整体豁免（其中很老的笔记也
保留——会话活着，笔记本整体保留）。`purge` 每次调用一次全量扫描——没有
`limit`/`cursor` 协议——返回 `{ status, scanned, purged }`（`scanned` 为扫描的
scope 目录数，`purged` 为删除的记录文件数）。可选 `before` 参数只能缩小范围
（取更早的 cutoff，绝不放大删除窗口）。CLI 在 run 收尾后接着跑会话时钟清扫；
嵌入式宿主自行调度 `purge()`。

**上游不承诺记录级过期（issue #183 第 1 组）。** `expires_at` 是历史遗留字段：内置
文件适配器从不读它，`purge` 只看 scope 时钟，也没有任何上游路径因为时间戳到期而
把记录变得不可见。宿主完全可以自定保留/过期策略（TTL 列、每 run 限额、定时清扫），
契约套件也不会往任何一个方向断言。不要把 `toolResultTtl` 当成 notes TTL：那个旋钮数
的是 provider request-view 里折叠大工具结果的轮数（见
[取回与 request-view 折叠](#取回与-request-view-折叠)），与笔记寿命无关。真正属于
契约的生命周期义务只有 `complete`（把整个 scope 的 `active` 置成 `done`）与一个
真的按自己的时钟删到期记录、并对不可解析的 `before` 报错的 `purge`。

### CLI 侧来源 guard

`bin/final-guard.js` 中的 CLI guard 是确定性的来源检查器，而不是任务完成度评估器
（ADR-016）。证据是本 run transcript 里的 `tool_result` 文本（账本自身的字节）；没有可重放性过滤——每条工具结果都是证据。issue #1266（P9）删掉了字节保真的 `toolOutputs` 归档：超限结果只留开头片段 + 引擎桩，因此只存在于被丢掉尾部里的值不再可取。（旧 transcript 的 legacy capture manifest 仍可读，但新 run 不再写。）guard 用字符串相等
比对信封声明的 `findings` 与归档捕获值；**从不解析自由散文**。

- 声明的 label 命中归档值 → 该条通过；
- 声明的 label 在归档里存在但值不符 → `action: "revise"`（伪造信号），消息里带上捕获值；
- 声明的 label 在归档里完全不存在（例如派生计数）→ 告警并跳过该条：既无法核验也无法
  证伪，在此处打回只会诱发绕路（已实测）；
- 归档里有捕获值、信封却一条都不声明 → `action: "revise"`。有东西可比却不声明，是模型
  跳过了声明步骤，并不等于“本任务没有可核验值”。guard 在 `finalGuardMaxRetries` 内重试，
  之后 fail-closed 到 `unverified`；绝不会静默放过。

整个 run 没有归档输出时返回 `action: "skip"` 与 `reason: "no_capture_evidence"`。
归档输出里没有可提取候选值时返回 `action: "skip"` 与
`reason: "no_extractable_candidates"`。guard 不添加自然语言推断、关键词猜测或相似度
规则。跳过检查仍不等于 `verified`。

当 loop 必须用 LLM 把散文终答归一化成信封时（`ERIX_WRAPUP_NORMALIZE=1` 或
`reflection.wrapupNormalize`），归一化器只许搬运：每个归一化后的 finding 值都必须逐字
出现在模型自己的终答文本里，否则该条在 guard 看到之前就被丢弃。LLM 不得在通往核验的
路上“修好”模型的值，那会让核验不可复现。这道闸门就是 `normalizeModelJson` 给收尾信封的
同一道（issue #406 B2-b）——引擎与公开归一化器不可能对「什么叫逐字」各持一说。

## 取回与 request-view 折叠

模型侧取回采用 note-first——**前提是当真有笔记**：先用 `note_list` 发现已保存的笔记，
再用 `note_read` 读取精确内容。不要猜测遗忘的值，也不要依赖 transcript recall API；
recall 适配器已在 0.8.0 契约中退役。issue #741 之后，引擎只在**两个事实**同时成立时才给这条路，
而这两个事实都是关于本场 run 自身的只读事实：`note_take`/`note_list`/`note_read` 整族在宿主给的
工具面上，**且**可见账本里有一条**现在还能查**的 `note_take` 写入——它要与那个 `tool_use_id`
**配对**、载荷能证实成功（就是 `writeNote` 写的 `{status:"found", …}`），并且没有被后续一条
成功的同 key `note_forget` 撤销。未配对的调用、自报 `{status:"invalid"}` 的载荷、引擎解不出
的载荷、被撤销的笔记，都不算证据。缺任一事实时，**每一个接了门的提示位**说的都是「无可复原的
决策记录（原因：…）」，且一个字也不提 `note_*`；原因是四格诚实口径之一：无笔记工具 /
无笔记写入 / 笔记已撤销 / 无笔记证据。有证据那一句也仍是**条件式**检索指导（「先用
`note_list` 查找，再用 `note_read` 读取」），它不声称这条被折内容的要点已被记进笔记——
那是任何账本事实都证不到的覆盖率。笔记可用性是宿主的配置面，引擎自己一个字节的笔记都不写。
**哪些提示位接了门（issue #746 把 #741 的门扩过去）：**折叠替代物与 TTL 占位符、聚合超限桩与
run snapshot 的逐条超限桩（`src/loop/aggregate-budget.js`、`src/loop/run-snapshot-executor.js`），
以及 `bin/` 侧四处模型可见文本——系统提示的处境段与「具体数值来源」bullet、归档提示、guard 的
run 状态摘要与打回指针、折叠桩后缀。`bin/` 侧那条工具面事实取的是**装配后的真工具面**
（`--tools` 白名单同样能把整族滤掉），不是只看 `--no-notes` 旗标；它由宿主传进来，库自己不猜。
memory-loss 提醒是低风险档：那里没有命令调用任何工具，只要求措辞条件式，**不**套整族证据门。
可执行的取回命令依旧只有 `retrievalCommandFor` 现推的那一条，任何一处都不自己拼 `sed`。

旧的或较大的工具结果只会在 provider request view 中折叠。`toolResultTtl`
默认为 `2` 轮（`0` 表示禁用），`toolResultFoldMinTokens` 默认为估算的
`4000` token。在 `age === ttl - 1` 的 warning round 中，模型会被要求使用
`note_take` 提取重要事实——**前提是上面那两个笔记事实同时成立**；其余任何组合（工具族不在面上，
或工具族在面上但没有还能查的写入）都改为要求它重读源文件（issue #741）。折叠占位符包含
navigation digest，并在适用时包含 JSON skeleton；配对的 `tool_use` 是 `readFile` 调用时
（唯一一种入参契约能被引擎逐字翻译的工具），它还会独占一行给一条能跑的取回命令
（`取回: sed -n '<from>,<to>p' '<path>'`），并把同一条字符串以 `retrievalCommand`
带在 TTL 降级记录上。其余带 `path` 入参的工具（比如搜索类工具的 `limit` 数是命中条数
而不是行数）拿到的只是那句没有命令的退路，而不是一条指向别处的命令。run snapshot 保留完整工具结果文本。note、todo、错误和显式保护的
结果不会折叠。
**条件式 recall 提示（issue #1205）：**当 `recall_read` 在工具面上时，占位符首行还会带一句召回指引——
`账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索`——并控制在 200 字符 stub 上限
（`FOLD_STUB_CHAR_LIMIT`）内；`recall_read` 不在面上（或工具面未知）时，占位符一个字也不提
`recall_read` / `recall_ask`。只有 `recall_ask` 不算：它还要 `recallProvider` 端口且有自身额度上限。
宿主自定义的 `retrievalHint` 整句覆盖默认提示，引擎不追加。

## 重复命令与副作用（ADR-016）

引擎不做可重放性分类、重跑检测或重跑告知。重复命令会正常执行并返回它的新输出。重跑值
错配的风险由系统提示里的一行承担：“重跑同一命令可能得到不同的值；需要早期精确值时先
用 note_list 再用 note_read，不要凭记忆。”

因此宿主必须在自己的工具能力、权限、沙箱或幂等层里承担副作用与重跑风险，并决定未核验
结果应当触发人工审核、重试还是失败。guard 仍是一个 opt-in 的机械检查器；不要往里面加
自然语言推断、关键词猜测或相似度规则。

## 错误账本（issue #109 第 1 步）

`runToolLoop` 结果带两个恒定存在的账本字段：

- `result.unpersisted: Entry[]` —— run 期间持久化失败的权威记录。默认 `[]`。
- `result.completionErrors: []` —— 一个预留字段，`runToolLoop` 当前恒返回空（见
  `src/loop/termination.js` 里写在结果上的 `completionErrors: []`）；收尾阶段的拆销失败在 CLI 侧收集，不在这里。默认 `[]`。

`Entry` 取值之一：

- `persistence_error`：`{ kind, port, operation, phase?, fatal, error: {name, message, phase?}, ts }`，
  其中 `port` 为 `"transcript"` 或 `"notes"`——**两者今天都在用**（`notes` 由 `src/tools/notes.js` 的 notes-store 失败
  路径与 `src/loop/orchestrator.js` 的 `onFoldSummary` 交付失败上报）。`error`
  归一化为 `{name, message}`，message 截断到 500 字符（约束 result 体积；丢弃堆栈）。
  **issue #439 起的加法面：** 错误对象自带 `phase` 时原样保留（非空字符串，压平空白并截到
  32 字符——与 run-state 投影的 `safeText(entry.phase, 32)` 同一口径）；取不到就**完全没有
  `phase` 键**（绝不写 `phase: undefined`，也不猜值）。这就是宿主不必解析 `message` 就能分出
  「请求没发出去」（`phase: "request"`）与「流中间断了」（`phase: "stream"`）的字段，而这两类
  可重试性不同。它与条目自身的 `phase`（持久化阶段——`transcript` / `notes` / run-state 操作）
  是**两个字段**。旧快照阶段 `checkpoint_before_tool` / `checkpoint_after_tool` 自 run snapshot
  退役后废弃且不再发出，详见[升级指南](host-upgrade-guide-0.33.0_cn.md#retired-run-snapshot-checkpoint-errors)。
- `delivery_failure`：`diagnostics.error`（或 `onPersistenceError`）sink 自己抛错——错误
  发生了但结构化事件没送达。`port` 恒为 `"diagnostics"`（坏掉的通道）；出事的端口在
  `failedEvent.port`。
- `ledger_overflow`：账本达到上限（100 条）丢弃记录时生成的申报条目，带 `dropped: number`。
- 另外，`repeat` 字段表示同一失败被去重合并的次数（首条为 1）。

投递保证：账本与 `diagnostics.error` 事件是两条可靠通道；模型可见提示仅为 advisory，
从不计入投递。异常终止的 run 会把账本挂在抛出的 `persistence_failed` 错误上，即
`error.unpersisted` 原始冻结数组；`{ count, items }` 投影留在 `<runId>.state.json` 那条路径
（见上文「持久化失败上报」）。

`persistence_error` 诊断事件现在带 `port: "transcript"`；该字段是增量添加，既有消费者
不受影响。

## 折叠摘要结构

轮次折叠策略（`fold-llm`；机械的 `fold-statistical` 已在 issue #261130-02 从公开面退役）会在头部任务消息（或
`summaryRole: "system"` 时的 system 消息）前部冠以单个折叠摘要文本块。其固定分节，按顺序为：

1. 标记行 `【上下文折叠·v1·erix-9f6e2c】早期第 N–M 轮（共 K 轮）已折叠。`，
   外加确定性的工具足迹（`工具足迹：name×count, …` 或 `无`）。
2. 可选的 `导航记录：{…}` 行（有界 JSON，仅当被折叠的工具结果携带归档产物时出现）。
3. 可选的 `[已折叠] …` 存根（最多 10 条）。
4. 恢复提示行。
**锚点索引已删（issue #261127-19）。** 机械抽取的 `## 锚点索引` 分节（`paths` / `shas` / `issues` /
`urls` / `errors`，上限 20 条 / 1200 字符）没了，只为关掉它而存在的 `anchors: false` /
`anchors: { maxPerKind, maxChars }` 开关也一起没了。两条独立理由，都记在
`docs/design/2026-11-27-context-and-fold-shape.md` §3.8：抽取在**枚举无穷**（CSS 十六进制颜色被抽成
假 issue——`background: #0a0e18` → `#0`；模板字符串被截成 `http://localhost:${config.port`；YAML 的
`# TODO` 与 base64 里的十六进制撞同一批正则）；而渲染它一折约 200 token，历史层预算只有 5k——**40%
换一堆没有上下文的裸字符串**，不渲染则只是 `messages` 全文索引的一份更差的副本。它想防的「写错 sha
是静默损坏」也不成立：`git show f6a8dab` 会**响亮地报错**。所以精确值就写在散文里（"commit f6a8da8"），
被折轮次的逐字取回是 `recall_read` 的活（issue #896）。退役的 `anchors` 键在每个入口都没了，而三个入口行为不同（实测，issue #261127-19）：
`context.anchors` 在装配口报一条 `context_unknown_option`、在细粒度那一路静默容忍；策略级
`anchors`（策略工厂选项，或 `compact(…, { anchors })`；机械折叠策略 `createFoldStatisticalStrategy` 已由 261130-02 退役，示例不再点名它）**静默忽略**——
不报事件也不抛错；而顶层 `runToolLoop({ anchors })` 与其它未知顶层选项一样，由
`assertRunToolLoopOptionNames` 抛 **TypeError**。

## 折叠触发比例（issue #569）

这个旋钮住在 `config.folding.context` 下，是**数据**（config 面）。原来同节并存**会话续接块**
（`capabilities.hooks`）——这个分工正是本节的重点：哪些叶子属于初始化，看
`CONFIG_LEAF_BINDING` (`src/loop/config-namespace.js`)。
（那个会话续接块已退役，issues #568/#589/#598/#640：`config.folding.context.continuityMaxTokens` 与
`capabilities.hooks.continuityProvider` 如今都是未知键。）

**`config.folding.context.foldAtRatio`（issue #569）**——什么时候开始折叠。类型 `number`，合法区间 `(0, 1]`，
默认 `1.0`。折叠判据的本地估算那一侧读 `estimatedTokens > budgetTokens * foldAtRatio`，所以默认值是恒等：
`1.0` 逐字复现今天的触发点，小于 `1.0` 则同一次 run 里更早开始折叠。**只**缩放本地估算——API usage 那一侧
`isApiInputOverBudget` (`src/loop/budget.js`) 仍拿上游报回的 input tokens 与完整的 `budgetTokens` 比较，
所以这个比例永远不可能让引擎误读上游用量。校验走 `#493` 口径：**只有省略才恢复默认**。给了、但不是
`(0, 1]` 内的有限数——`null`、`0`、`-1`、`1.5`、`NaN`、`Infinity`、`"0.5"`——都在装配期被
`validateContextFoldAtRatio` (`src/assembly-validators.js`) 拒掉并抛点名键的 `TypeError`。该叶同时收在
`CONTEXT_OPTION_NAMES` (`src/assembly-validators.js`) 里：进白名单却不校验（或校验了却没进白名单）正是 #493
的故障形状。

**`config.folding.context.summarizerPrompt`（issue #1126）**——折叠摘要器的提示词句。对象，含**两个可选键**，
每个都是**逐字使用**的**非空字符串**：`system` 覆盖摘要请求的 `system`（缺省
`"你是对话历史压缩器。只输出摘要正文，不要调用工具，不要寒暄。"`，即 `src/compact/provider-summarizer.js` 的
`DEFAULT_SUMMARY_SYSTEM`），`promptGuide` 覆盖摘要请求 user 正文开头那段 guide（缺省
`createSummarizerPromptGuide(recoveryHint)`，`src/compact/fold-llm.js`；分块滚动改写只在这段 guide **之后**接改写段，
所以覆盖在分块路径同样生效）。**两个键都不给时**摘要请求与今天**逐字相同**——这一叶是纯加法。校值走同一条
`#493` / `#469` 口径（**只有省略才恢复默认**），两条路线抛同一句 `TypeError`：非纯对象（`"x"`、`[]`、`null`）抛
`config.folding.context.summarizerPrompt must be a plain object`，未知键抛
`config.folding.context.summarizerPrompt.<key> is not accepted (accepted: system, promptGuide)`，非字符串或空白串抛
`config.folding.context.summarizerPrompt.<key> must be a non-empty string`。该叶收在 `CONTEXT_OPTION_NAMES` 里，
给对了值能过未知子键闸口；校值在 `validateFoldSummarizerCaps`（`src/assembly-validators.js`），且**刻意不**进
`FOLD_SUMMARIZER_CAP_NAMES`——那张表是正整数上限族，由 `contextOptionNameSelfCheck()` 交叉核对。

## 回忆子调用旋钮——`recallTimeoutMs` / `recallContextWindowTokens`（fix-261201-02）

两个旋钮都住在 `config.folding.context` 下，配置的是**回忆子调用**（`recall_ask` 的 provider 调用），
不是主模型、也不是折叠摘要器。

| 键 | 单位 | 缺省（省略时） | 校值 | 消费点 |
|---|---|---|---|---|
| `config.folding.context.recallTimeoutMs` | 毫秒 | 无超时（由 provider 决定） | 正安全整数；只有省略才回退默认 | `recall-ask.js` → `recall-runner.js` `Promise.race` 定时器（**每次 provider 请求一个**，不是整次 `recall_ask` 的总 deadline，见下） |
| `config.folding.context.recallContextWindowTokens` | tokens | 未声明窗口（全文发、不截断） | 正安全整数；只有省略才回退默认 | `recall-ask.js` → `buildRecallRequest` 截断门 |
| `config.folding.context.recallSubagentMaxToolCalls` | 工具调用数 | `6` | 正安全整数；只有省略才回退默认 | `recall-ask.js` → 子循环工具调用预算（`runRecallSubagent`） |
| `config.folding.context.recallSubagentBudgetTokens` | tokens | `32000` | 正安全整数；只有省略才回退默认 | `recall-ask.js` → 子循环累计输入 token 预算 |
| `config.folding.context.recallSliceTokens` | tokens | `15000` | 正安全整数；只有省略才回退默认 | `recall-ask.js` → 每次 `slice` 读块的 token 上限 |
| `config.folding.context.recallProtocol` | `"pointers"` \| `"subagent"` | `"subagent"` | 模式选择器（字符串，非正整数）；**省略即 `"subagent"`**（grep 子循环）；显式 `"pointers"` 才是旧单发路径 | `recall-ask.js` → 协议分发（subagent = grep 主路 + slice 兜底子循环，issue #261202-08；缺省于 #261202-16 翻为 subagent） |

校值走 `#493` / `#469` 口径（与折叠摘要旋钮族同一份逻辑）：
**只有省略才退回默认**。给了、但不是安全正整数——`null`、`"4096"`、`0`、`-1`、`NaN`——
都在装配期被 `validateContextRecallKnobs`（`src/assembly-validators.js`）拒掉并点名键名。
两个键都收在 `CONTEXT_OPTION_NAMES` 里，过未知子键闸口。

它们**不在** `FOLD_SUMMARIZER_CAP_NAMES` 里：那张表是摘要器专属，回忆旋钮是被 `recall_ask` 消费的独立族，
`contextOptionNameSelfCheck()`（交叉核对那张表与白名单）不受影响。

接线（#1052 复审①）：`src/loop/orchestrator.js` 的 `baseToolContext` 按条件展开注入**七个键**（同 `recallProvider` 那一行的写法）：`recallProvider`、`recallTimeoutMs`、`recallContextWindowTokens`、`recallProtocol`、`recallSubagentMaxToolCalls`、`recallSubagentBudgetTokens`、`recallSliceTokens`。值为 `undefined` 就**不注入该键**。
另有一个键**不是**宿主配置面、故不在 `CONTEXT_OPTION_NAMES` 里：`recallTools` 是 `baseToolContext` 上的引擎派生 getter，返回 `toolSurface.recallToolSurface`（每轮随声明集重算）。`recall_ask` 读它决定 `nextStep` 可不可以提 `recall_read`——在 `--tools recall_ask` 只留 `recall_ask` 的面上，`recall_read` 那半句会被去掉（issue #1205）。宿主经 `config.folding.context` 给值；不给则 `recall-ask.js` 的 `Number.isFinite` / `posKnob` 兜底走内部默认（无超时 / 全文 / 上表缺省值）。
**刻意不透传 `recallScanOnly`**：它是 261202-13 的**测量开关**（穷尽式扫描实验，实测 3/10 且贵 ~40 倍），也不在 `CONTEXT_OPTION_NAMES` 里——只给探针直接经 context 注入用，不许宿主在配置面上误开。接线有**行为级**判据兜住（`test/loop/recall-wiring-261202.test.js` 的 `#1052-①` 四格：删掉任一接线行该格就红）。

这两个旋钮配置的是**子调用**（`recallProvider` 端口），它的窗口可以与主模型的 `budgetTokens` / `contextWindowTokens` 完全不同——不要混用。

### 子循环模式（缺省）——`recallProtocol` 缺省即 `"subagent"`（issue #261202-08；缺省于 #261202-16 翻定）

`recall_ask` 缺省即走**带两个工具的子代理子循环：`grep`（主路）与 `slice`（兜底）**。**旧单发指针协议现在是 opt-in**：只有 `context.recallProtocol = "pointers"` 才切回它（逐字不变）。模型改不了这个（它是宿主 context 键，不在 `inputSchema`）。缺省在 #261202-16 从 `pointers` 翻为 `subagent`：旧单发把整段归档一次性塞进单次调用，在大归档上必然爆窗（实测 337k 归档 253,953 input 直接 `context_window_exceeded`）；而把 subagent 设成 opt-in 会让更好的那条路（语义回忆实测 7/10 vs 3/10）在生产里不可达。

- **grep 是主路，slice 是兜底。** 子模型先用题面能想到的抓手（实体名 / 错误码 / 日期 / 数字 / 中文关键词）`grep`；先读命中，不够就换 pattern 再 `grep`。**先用 `grep` 至少试一次；确实没抓手（或命中不足以回答）时可以改用 `slice` 顺序读**——这句是引擎不变式，**逐字**写在本契约（EN/CN）、子循环提示词、`slice` 工具描述、引擎挡回文案与测试里。引擎只要求「**至少 grep 过一次**」：命中过就算试过了 ⇒ `slice` 依旧可达（旧口径「grep 全部 `no_match` 才退 slice」在噪声归档里永不成立 ⇒ 兜底永不触发，是死路，#1052 复审②已统一）。一次 grep 都没做过就请求 `slice` ⇒ 被软提示挡回，**不计入工具调用**。
- **JSON 鲁棒抽取：** 子模型可能在结构前先讲一段散文；引擎先剥围栏代码块、再扫第一个**平衡**的 `{...}`；仍解析不出才 `parse_failed`。散文**绝不**当答案。
- **只能引用真的展示过的那一段（#1052 复审③：行级/区间级，不是轮号）：** 每个回喂的片段都带 `round_no` / `row_key` / `msg_seq` / `charRange` 标签，引擎按行记住**已展示区间**：`grep` 只覆盖**命中片段**（命中点两侧各带一段上下文的 `excerpt` 只是旁证，不算已读），`slice` 覆盖**整行** `[0, 正文长度]`（被 `sliceTokens` 夹断的部分不算）。ref 的 `(round, row_key, msg_seq)` 必须曾被展示，且它的 `charRange` 必须**完整落在某个已展示区间内**；否则拒收，`reason: "引用了未展示的片段"`，落进 `pointerRejections`（旧口径只记轮号 ⇒ 引用同一轮里没展示过的行/片段也能通过，而 sha256 仍能在原文上算中——那个粒度旁路已被堵）。活下来的 refs 由引擎在**账本原文**上重算 sha256，不命中即丢弃。
- **预算：** `recallSubagentMaxToolCalls`（工具调用数）与 `recallSubagentBudgetTokens`（累计输入 token）。用尽 ⇒ `status: "insufficient"`、`reason: "budget_exhausted"`，且 **`answer` 为空**。
- **`recallTimeoutMs` 是「每次请求」的超时，不是总 deadline（#1052 复审⑤）：** 子代理可能发**多次** provider 请求（每个工具轮一次 + 终态答案一次），每一次都有自己的 `Promise.race` 定时器。因此单次 `recall_ask` 的总耗时上界 ≈ `(recallSubagentMaxToolCalls + 4) × recallTimeoutMs`（`runRecallSubagent` 的 `maxTurns` 就是 `maxToolCalls + 4`；预算先到则更早收账）。任意一次超时 ⇒ 整次调用 `status: "timeout"`（**不重试**）。**相对旧单发的成本与延迟**：旧路径是 1 次请求；子循环是 `1 + 工具调用数` 次（上限 `maxToolCalls + 1`）⇒ 延迟按轮数乘上去，`inputTokens` / `outputTokens` 是**多次求和**（信封全如实带出）；换来的是每次请求都装得进窗口（旧单发在 337k 归档上单次 253,953 input 直接 `context_window_exceeded`），且实测语义回忆 7/10 vs 3/10。宿主若既要保护延迟又要控制总额，应该调**小** `recallSubagentMaxToolCalls`（而不是把 `recallTimeoutMs` 当总预算）。
- **累加器硬限长：** 跨轮携带的「已找到 / 还缺什么」笔记上限 2000 token，超了由引擎截断并记 `accTruncated: true`。
- **停止：** 模型判定够了且 refs 验过 ⇒ 立即停，**不许**继续读。
- **`status` 是封闭枚举：** `found | insufficient | timeout | invalid | unavailable`；`insufficient` 必带 `reason`，为 `budget_exhausted | parse_failed | model_insufficient` 之一。
- **用量字段（全如实记）：** `grepCalls`、`sliceCalls`、`recallCalls`、`inputTokens`、`outputTokens`、`elapsedMs`、`refsDropped`、`accTruncated`、`usageIncomplete`。**失败调用拿不到 usage ⇒ 记 `inputTokens: null` / `outputTokens: null` + `usageIncomplete: true`**，**绝不**记 `0`。
- **契约必须陈述的三句事实（`found` 的 `nextStep` 也重复）：** `found` 不表示答案正确；`answerUnbacked: false` 不表示 ref 支持结论（只表示 ≥1 条 ref 可逐字回账本）；引擎对答案**不做语义校验**。

### 从两个回忆工具的 description 里挪出来的细节（issue #1162）

`recall_read` 与 `recall_ask` 被 `erix_run` **默认挂载** ⇒ 两段工具 `description` 是**每一轮请求**都在付的固定开销。自 #1162 起，两段 description 只留**何时调用 / 参数含义 / 返回什么**，并写明 `recall_read` 是**首选**的确定性、逐字回账本、不花模型钱的回忆入口，`recall_ask` 是**低优先级的最后手段**（仅当 `recall_read` 的 `pattern` 多次换过仍不命中时再用）；`recall_read` 的 `evidenceRef` 字段说明仍写着行主键口径（`round_no` + `row_key` + `msg_seq` 三者都必填）；原本内联在 description 里的规则逐条落**在本契约里**——模型可见的字串不得是某条规则的唯一住处：

- **`recall_read` 逐字模式（`round`）。** 返回项是**逻辑消息**：同一 `partOf` 的分片已拼回一条，与账本折叠结果一致。逐字模式**有顶**；一轮装不下时按**整条逻辑消息**粒度截断——一条要么整条进、要么整条不进，绝不切半条也不只给半组分片。此时返回带 `truncated: true`、`messagesOmitted`（**省略的逻辑消息条数**，不是物理行数：同一 `partOf` 的分片算一条）与 `totalBytes`，加一句收窄指引（用 pattern 检索该轮，或用 `fromRound` / `toRound` 收窄）；没超顶时不出现 `truncated` 键。
- **`recall_read` grep 模式（`pattern`）。** 命中的归档夹断过时报 `segmentsOmitted`（而不是 `messagesOmitted` / `totalBytes`）；截断**从不静默**。`pattern` 回显截到 200 字符并带 `patternTruncated`。pattern 含正则元字符时按正则匹配，**正则非法自动回落子串**而不是抛。
- **`recall_read` 入参。** `round` 与 `pattern` **至少给一个**；两个都没给 ⇒ `status: "invalid"`（schema 里 `round` 刻意不 `required`，#896 §3-B，否则只给 pattern 的合规调用方根本调不通）。`scope` 仅支持 `"run"`；`evidenceRef` 优先级高于 `round` / `pattern`。
- **`recall_read` 的 `evidenceRef` schema `required`。** schema 声明 `required: [round_no, row_key, msg_seq, charRange, sha256]`，与 `evidenceRefShapeError` 运行时强制的字段逐字一致（`bytes` 保持可选）——按 schema 构造的合规调用方再也不会漏掉一个运行时本会拒收的字段。行身份三个字段（`round_no` + `row_key` + `msg_seq`）都必填，不只是 `round_no` + `msg_seq`。
- **`recall_ask` 指针格式（旧单发指针协议与子循环产出的 refs 同一口径）：** `{ round, row_key, msg_seq, charRange: [start, end] }`；行身份照抄工具结果里的 `round_no` + `row_key` + `msg_seq` + `charRange` 标签。`charRange` 必须落在**真的展示过**的区间里，且那段 ≤ **2048** UTF-8 字节才可回验——超出则被拒收，落进 `pointerRejections`，`reason` 是「指针范围超过可回验上限」。
- **`evidenceRefs[]` 按指针区间生成。** 引擎拿**每个指针的 `charRange`** 在**账本原文**上切一段，`sha256` / `bytes` / `charRange` 全按这段算；**至多给 5 条** refs，而 `evidenceCount` 是本次生成的 ref 总数（落账一条不少）——这条「至多 5 条」的上限只属**旧的单发 `pointers` 协议**（`config.folding.context.recallProtocol: "pointers"`）；缺省的 subagent 路径把每条已验证的 ref 原样返回（`evidenceRefs.length === evidenceCount`）。被作废的指针——行身份没命中已装入的行（被预算丢弃、或幻觉行身份）、`charRange` 越出已展示区间（`引用了未展示的片段`）、超出该行正文、或切片超 2048 字节上限——都不生成 ref，逐项原因在 `pointerRejections` 里给出。所以 `recall_read({ evidenceRef })` 逐字回验的就是**指针所指的那段**（不是该行的前缀）。
- **`answerUnbacked` 是单向的——反过来不成立。** `answerUnbacked: true` 是**引擎算的事实**（不是模型自评）：没有任何一个指针能生成合法 ref——`pointers` 为空，或指针全被作废。`answerUnbacked: false` 只表示**至少一个**指针已被引擎按区间在原文上切出可逐字回验的切片，**不证明答案内容被那段原文支持**（引擎读不懂答案）。`uncertain` 才是模型自评的把握，与 `answerUnbacked` 相互独立。要判断内容对不对，拿 `evidenceRefs` 去 `recall_read({ evidenceRef })` 逐字回账本。
- **`unavailable`。** `recallProvider` 端口未提供 ⇒ `status: "unavailable"`；引擎**不降级**到主 provider、**一条 provider 都不调**（与 `recall-runner` 同纪律：端口缺失即不可用，永无兜底）。

## 轮边界的主机转向——`capabilities.hooks.nextUserTurn`（issue #753 C1）

- **槽位。** `capabilities.hooks.nextUserTurn` 是一个**同步**函数，调用形式为
  `({ runId, round, rounds, usage }) => string | null | undefined`（参数在 `src/loop/orchestrator.js` 的
  `nextUserTurnHook(...)` 处构造）：`round` 是被询问的边界，`rounds` 是指向 `runLoopState.rounds`（已完成的轮记录）
  的引用，`usage` 是 `runLoopState.usage` 的快照拷贝。**根本没有 `state` 键**——宿主在这里读 `state` 会拿到
  `undefined`，所以转向所需的上下文要从 `rounds` / `usage` 取，而不是从一个 `state` 对象取。`hooks` 组的值必须是函数——`capabilities`
  名字空间（`src/loop/capabilities-namespace.js`）对非函数一律走常规的未知/冲突账目，所以往这一格里填个
  字符串是**报错**，不是默默转向。返回值必须是字符串、`null` 或 `undefined`。
- **什么时候问宿主。** 每个轮边界一次，位置在 `runToolLoop`（`src/loop/orchestrator.js`）主循环里
  圈顶 `throwIfAborted(signal)` **之后**、轮切片（`const roundStart = messages.length`）开窗**之前**。
  这个位置就是契约的全部：已中止的 run 不再被问（中止优先，沿用 `#282` 口径），而宿主还回来的文本会在轮
  构建之前被追加为一条**真的** `role: "user"` 轮。因此它以普通用户轮的身份到模型那里，也以普通
  `kind: "message"` 行的身份进档案（**带 `seq`**，`store.load()` 读得到正文），不需要另开一行 `:control:`。
  `round` 是被问的那个边界；正文由紧接着开启的那一轮消费，那一轮的 `round_start` 带的是 `round + 1`。
- **`null` / `undefined` ⇒ 逐字零行为变化。** 无行、无事件、账本零差异：单测把「钩子回 `null` 的 run」与
  「从没传过钩子的 run」的全量档案行与全量事件序列逐字比一遍（除时钟 `ts`、随机 `toolCallKey` 与时钟粒度
  的 `durationMs`）。
- **抛错 / 返回非字符串永不致命。** 记进 `diagnostics.steer.rejected`，并走
  `reportObserverError(..., { channel: "nextUserTurn" })`——口径同 `finalGuard` 校验失败（计数 + 降级）：
  run 的 `termination`、`verification` 与账本一毫不动，该边界就是不注入。
- **终局诊断。** 用了钩子的 run 返回
  `result.diagnostics.steer = { offered, injected, rejected, lastRound }`（`offered` = 被问的边界数，
  `lastRound` = 最后一次发生注入或被拒的边界）。**从没传钩子的 run 不会多出 `diagnostics.steer` 这个键**
  ——它是 additive 字段，不用的人看到的样子和以前逐字一致。
- **事件。** 注入成功发 `host_steer_injected`（档位 `fact`），带 `round` 与 `chars`；回绝是设计上静默的，
  所以上面那几个计数是「钩子装了但回了 null」的唯一凭据。
- **C1 刻意不做。** 不新增 `config.*` 叶、不加超时旋钮（钩子是同步的——慢钩子是宿主的事，不是引擎的事）、
  不在停机点消费（`followUp` 语义是后续切片）、不改 `TranscriptStore` 契约，`examples/pi-extension` 也
  不动（扩展面属 C2）。

## Store 保真要求

宿主 `TranscriptStore` **必须保留完整的 `RoundRecord` 与完整 message 对象**，包括宿主不认识
的字段。不得按字段白名单重建 record 或 message：必需字段会随实现演进，丢弃未知字段可能改变
引擎行为。

这里有两个彼此独立的保真口径：

- **展示投影保真**：保留 `projectTranscriptForDisplay` 读取并生成正确轮次、标签、工具预览、
  折叠摘要、排序与时间戳所需的字段。
- **resume / 模型上下文保真**：`load()` 必须重建相同的 messages、内容块、元数据、顺序与未知
  字段，使模型回放与 judge 过滤看到相同上下文。展示投影看似正常，不能证明 resume 保真。

与投影和 judge 正确性相关的最小字段至少包括：

| 字段 | 丢失后的退化 |
|---|---|
| `messages[].meta.source` | 合成分类会回退到文本前缀启发式；引擎注入的 judge 方向提示可能显示成真实用户消息，并在 resume 后逃过 judge 的 `judge-control` 排除。当前文本启发式不识别其 `【Judge 评审意见】` 前缀。普通历史消息没有该字段，并不能证明 store 有损。 |
| `messages[].content[type="tool_use"].id` 与 `messages[].content[type="tool_result"].tool_use_id` | 工具调用无法与结果配对，投影中的工具结果预览会丢失。 |
| `response.content`（含 reasoning 块） | assistant 输出、工具调用或推理可能从投影及重建的模型上下文中消失。 |
| `folded` | 折叠轮横幅与折叠段呈现被省略。 |
| `foldedRoundRange` | 横幅失去精确的折叠轮次范围。 |
| `foldedPayload` | 仅旧记录（已停写，issue #1281）：新轮记录不再带它，所以从不写它的 store 不丢任何东西——被折原文就在其 `messages` 行里，`recall_read` 从完整账本取回。只有**旧**账本仍带它却把它丢了，才会丢那份咨询性归档副本（恢复与锚定从不依赖它；`foldedRoundRange` / `navigationRecord` 才是指针）。 |
| `navigationRecord` | 折叠导航及归档产物链接丢失。 |
| `summary` | 组合折叠摘要失去轮次 action/note 兜底内容。 |
| `round` | 轮次丢失轮号，无法按记录的轮号排序。 |
| `ts` | 投影轮次失去时间戳。 |

有损 store 当前不会触发报错。投影会静默回退：部分合成消息使用文本前缀嗅探，缺少 response
时用 `textPreview`，缺少带标记的折叠摘要时用 `summary` 兜底；这些回退不会检测或报告 store
有损。宿主必须自证保真，例如针对自身 schema 与未知字段运行并扩展
`test/contract/transcript-store.js` 中的断言。

### 档案行形状：消息行 + 只留元数据的轮行（工单 261021）

自 **0.23.0** 起，引擎把一条消息在**成型的那一刻**写进档案，而不是整轮末一次性写。一个档案行只携带
一条消息：

```ts
{ round, roundKey: `${runId}:round:${round}`,
  dedupKey: `${runId}:msg:${round}:${seq}`,   // seq 轮内从 0 单调递增
  kind: "message", seq, messages: [那一条消息], ts,
  partOf?: string }                            // 已写入的那条消息的分片
```

轮行本身（`<runId>:engine:round:<n>`，在 `src/loop/orchestrator.js#runToolLoop` 里以 `record`
构造）对新 run **只留元数据**：`response`、`toolUses`、`summary`、
`runState`、`judge`、`wrapup`、`compactionStats` … —— `messages` 字段已消失（旧的那个全文归档键 `toolOutputs` 已于 issue #1266 删除，引擎既不写也没人读）。issue #1281 又停写了从前也在这个列表里的三键——`textPreview`（`response.content` 的文本投影）、`l0facts`（`extractL0Facts(messages)` 可重算）、`foldedPayload`（咨询性折叠归档，原文在 `messages`）：新记录不带它们，仍带它们的旧记录照旧逐字读回。
`src/store/message-rows.js#foldMessageRows`（两个内置 store 的 `load()` 都会调它）把消息行
折回那条轮行，因此 `load()` 的宿主可见形状——以及
`records.flatMap((record) => record.messages ?? [])` 这条口径——与改造前写出的账本**除 #439 新增的
逐条 `ts` 外**逐字一致（下一条；金样：`scripts/message-journal-golden.mjs`，夹具里没有消息行，
因此它钉的正是 #439 之前的形状）。

对宿主 store 与宿主读方的以下推论：

- `kind`、`seq`、`partOf` 从此是**携带保真语义的字段**：丢了它们，消息行就折不回去，会
  以独立行的形式留在 `load()` 数组里。分组看 `round`，排序看 `seq`。
- **从消息行折出来的每条逻辑消息都带自己的 `ts`（issue #439）。** 消息行在消息成型时就打了 `ts`，
  所以折叠把它放到**消息对象上**：`load()` 结果里每条逻辑消息都有 `messages[i].ts`，
  取值是**首片行**的（起头那条消息的那一行——与 issue #430 的「锚点钉在首片」同一口径；
  `partOf` 分片只往后面接 content block，不改写这个戳）。没有它时，宿主做时间线/延迟分析
  会**对每一条走过折叠的消息都没有时间戳**：载体行自己的 `ts` 是**轮行**落盘的时刻，不是
  这条消息成型的时刻。行上没有 `ts`（手写行、不落 `ts` 的宿主 store）⇒ 消息上**完全没有
  `ts` 键**，绝不是 `ts: undefined`。
  **这个限定的边界（两个真实形状）：** 承诺只覆盖「**从消息行**折出来的」消息，因此没有经过
  消息行的 `load()` 消息没有 `ts`——① 载体是**旧版折叠产物**（≤0.24.0，或宿主自研折叠）；
  ② 载体行**自己**带的引擎控制正文（`…:resume` 行的控制文本）。
  **「这一轮已折过」的守卫对逐条 `ts` 是盲的（刻意的）：** 它判的是**同一段正文**是否已折过，
  比较时两侧都剥掉信封 `ts`（`withoutJournalTs`）。因此载体已带同一段正文时该轮跳过，**即便
  载体里那些消息没有 `ts`、或者 `ts` 不同**——**不回填**。这是加法面：既有键一个未改；
  引擎自己的恢复路径刻意按
  **不含逐条 `ts`** 的规范化消息读账本（`foldLedgerMessages`），于是同一份折叠输入跨 resume
  保持同一个身份（折叠摘要的复用键，issue #326，就是拿这些消息算的）。
  **不要把 `load()` 折出来的消息回写成消息行。** 消息上的 `ts` 是**嵌套** payload 字段，不是
  同 key 摘要会剥掉的那个**顶层**信封 `ts`：原样回写同一个 `dedupKey` 会判成 payload 冲突
  （`code: dedup_payload_conflict`、`differingFields: ["messages"]`；实测如此——基点版本不撞）。
  排除表就只剥四个**顶层**字段，见 `### 同 key 异 payload 的冲突（issue #326）` 一节
  （「嵌套的 `ts` 算内容」）。
- 不要假设「轮行携带正文」。载体可能是 `<runId>:engine:round:<n>`、`<runId>:round:<n>`
  （宿主默认键）或 `<runId>:engine:round:<n>:resume`；如果 run 崩在轮行落盘之前，消息行会
  原样留在数组里——这是崩溃恢复契约，不是 store 缺陷。
- 引擎控制文本行（`src/loop/orchestrator.js#appendEngineMessagesToTranscript` 写的
  `<runId>:engine:round:<n>:control:<slot>`，以及 `appendEngineFactToTranscript` 写的
  `…:fold:` / `…:ttl:` 事实行）刻意不带 `seq`，因此折叠层原样透传。
- **续跑后账本闭合（工单 261021）。** 同一个 `runId` 再跑一次（`resume: true`）只从账本重建
  上下文，而账本是**追加式**的：已落盘的行不会被改写，续跑只在其后追加。因此 `load()` 折叠后
  每条逻辑消息**恰好出现一次**，一次工具调用也**恰好一份结果**（同 `erix.toolCallKey`、同
  `tool_use_id`）——**每一个**结果都会落成行，不只是续跑重新执行的那批：崩溃时**已经执行完**
  （结果已成型、账本里还没有对应行）的那批结果，由
  `journalResumeUnledgeredToolResults`（`src/loop/orchestrator.js`）在补跑段**之前**用同一条
  写侧写下去。两类结果都用 `partOf` 接回崩溃轮那条聚合 `tool_result` 消息，不新增消息；锚点就是
  `restoreResume`（`src/loop/resume-manager.js`）从账本里读出的 `resumeToolResultRowKey`。
  崩溃轮**一条结果行都没落**时，首片自己就是那条聚合消息、并成为后续分片的锚点。锚点永远是**首片**，
  **不随分片推进**：分片行的 key 不是合法的 `partOf` 寻址目标（分片不新增逻辑消息，折叠会把它的 key
  映射到**下一条**消息），这正是「把 `partOf` 链到上一片」时第三条结果会自己新起一条消息的原因。于是
  同一崩溃轮的**所有**结果都折回**一条**聚合 `user` 消息，条数不限，绝不会变成「每条结果各一条
  `user` 消息」，`<runId>:msg:<round>:<seq>` 的序号语义也按 issue #326 保持。钉住它的是
  `test/loop-resume-unpersisted-tool-results.test.js` 里的 `#430` 端到端用例（前两例共用同一份崩溃
  现场：`threeToolCrashScene`（`test/loop-resume-unpersisted-tool-results.test.js`））与
  `test/store/message-rows-fold.test.js` 的四行单元用例；修前三个工具调用实测折成 `[[t1,t2],[t3]]`、
  第二次恢复 `invalid_messages`（issue #430）。中段悬空工具的桩由
  `journalResumeMidSequenceToolResults`（`src/loop/orchestrator.js`）写入，同样只锚定首片。
  issue #420 之前这半批结果靠 `resumeUnpersistedToolResults` 交出去，
  注释承诺「交给 orchestr 逐条入账」，而全仓没有读取方：它唯一的载体是 latest-only 覆盖写的 run
  snapshot，下一轮真跑一个工具就被覆盖 ⇒ 那个 `runId` 从此不可恢复（第一次模型请求之前就
  `invalid_messages`，0 次请求）。**升级路径的守卫（issue #424）**：逐条消息行出现之前写下的账本里，
  崩溃轮的 `assistant` 正文只存在于 run snapshot，此时把那批结果入账就会留下「没有配对 `assistant`」
  的 `tool_result` 行，下一次恢复同样 `invalid_messages`。因此
  `journalResumeUnledgeredToolResults`（`src/loop/orchestrator.js`）先看一个由
  `restoreResume`（`src/loop/resume-manager.js`）在**折叠后的**账本条目上算好的事实——崩溃轮的正文里
  是否已有 `assistant` 消息；没有就**整段跳过**入账（退回 #420 之前的语义：只进内存、由快照兜住），
  账本内容与 #420 之前的档案逐字一致，并在既有 `onEvent` 通道上恰好发一条
  `resume_journal_skipped`（`{type, runId, round, reason, count}`）。宿主可见的顺序有一个细节：崩溃轮的载体行
  `…:engine:round:<n>:resume` 写在宿主
  `:input:` 行**之后**，而折叠把正文挤到载体行的位置上（`load()` 按追加顺序返回），所以
  `load()` 里「续跑提示」可能排在崩溃轮正文之前；模型上下文不受这个顺序影响——
  `restoreResume`（`src/loop/resume-manager.js`）把 `:input:` 行当 tail，延后到补跑结果之后才拼。
  真模型端点守卫：`examples/resume-real-e2e.test.mjs`（`ERIX_E2E_MODEL=1`：真进程 SIGKILL → 同
  `--session` 续跑 → 账本闭合 / 不丢 / 不重复执行 / 半行隔离）。
- **读账本一律过 `load()`，不要自己拿原始行再折一遍。**
  `foldMessageRows`（`src/store/message-rows.js`）是唯一的读侧，而且自 issue #401 起它是**公共 API**：
  `import { foldMessageRows } from "erix-agent"`。自己拼 `load()` 返回值的宿主 store 直接调它就行——
  这个模块的深路径不在包的 `exports` 里，而在 #401 之前这个函数在打包安装里**根本拿不到**
  （`ERR_PACKAGE_PATH_NOT_EXPORTED`），所以「自己实现一套折叠」是当时唯一可选项。自己重实现折叠——例如按内容
  指纹给消息去重——会把**合法的重复**静默丢掉：两条前 400 字符相同的长消息会被并成一条，
  而任何基于那个数组的计数都会错，且错不错取决于负载文本（「CLI 是不是真跑了 ≥2 次工具」
  `createFileTranscriptStore({ dir }).load(runId)`。

### 落盘行形状 ≠ `load()` 之后的形状（issue #361）

这是两个形状，只有第二个是宿主读到的。issue #353 就是宿主把第一个当成了第二个，于是报了一条
**不存在的** 0.23 回归。

**`load(runId)` 返回的是折叠后的形状。** `foldMessageRows`（`src/store/message-rows.js`）
在两个内置 store 的 `load()` 里都会跑——`createMemoryTranscriptStore`（`src/store/memory.js`）
与 `createFileTranscriptStore`（`src/store/file.js`）——它在数组返回前把每一条
`kind: "message"` 行的正文折回该轮的载体行。哪一行算载体由
`isRoundCarrier`（`src/store/message-rows.js`）判定。宿主自己实现的 `TranscriptStore`
必须产出同样的结果：折叠是读侧，不是可选项。

**落盘的不是这个形状。** 档案里的轮载体行（`<runId>:engine:round:<n>`）只留元数据，**根本没有
`messages` 键**；正文在各自的 `kind: "message"` 行里。所以数行数、数轮数、读正文三件事都必须先过
`load()`，不要自己拿原始行拼一遍。拿原始档案去摊平 `record.messages` 得到的是空数组，不是 transcript。

**行数 ≥ 轮数是常态（#326 之后）。** `load()` 的结果里除了消息行，还有引擎事实行
（`…:engine:round:<n>:fold:<fp>` 与 `…:ttl:<fp>`，构造上就是 `messages: []`）和引擎控制行
（`…:engine:round:<n>:control:<slot>`，带 `messages` 但不带 `seq`）。所以「一轮一条记录」从那时起
就不再成立。宿主 materializer——任何把 `load()` 输出变成轮次的东西，无论为了展示、入队还是写进第二个
store——必须按 `round` 归并、按 `dedupKey` 去重，不得假设记录与轮次一一对应。这正是 issue #328 C 组
对 station 与 touwaka 的 materializer 提的要求，而本段就是它在本仓的权威出处。

**一条可核对的判据。** `load()` 之后，一条轮记录的 `messages` 里同时有 `tool_use` 块与配对的
`tool_result` 块——是两条消息，但在同一条记录内。这正是 #353 探针里 `[ok]` 与 `[pending]` 的分界：
折叠生效时，续跑重建出的治理时间线把该工具调用标成 `[ok]`；折叠不生效时，调用与结果落在不同行、
配不上对，同一条时间线只能读到 `[pending]`。

### 折叠是公共 API，引擎兜了一层（issue #401）

**未折叠 store 的两个症状**（`load()` 把落盘行原样返回——issue #401 背后那条真机事故）：

1. **治理时间线读成 `[pending]` 而不是 `[ok]`。** `tool_use` 与它的 `tool_result` 落在两条不同记录里，
   配不上对；该轮的时间线条目于是被建构成「调了、没人答」。
2. **一轮被数成很多条。** 每条消息行都是独立记录，于是任何数记录的东西——治理的轮次历史、
   `l0facts` 的重抽取、「这次 run 真调了几次工具」的计数——都把一轮正文读成好几条消息。

还有第三种形状，它不是症状而是另一种 bug：既折了**又**保留原始消息行的 store，会把同一轮正文
返回两遍（实测：两条消息的一轮变成 `assistant+user+assistant+user`）。

**引擎现在做什么。** `restoreResume`（`src/loop/resume-manager.js`）在重建上下文之前，把
`store.load()` 的返回值**再折一次**，于是 resume 这条路不再依赖宿主有没有折。折叠本身会跳过
**载体行已经带着这一轮折叠正文**的轮（`foldMessageRows`，从包根导出）——正是这条规则让「两份都留」
那种形状不会把正文翻倍。

**但仍然建议宿主自己折。** 这层兜底只管 **resume 路径**。展示投影
（`projectTranscriptForDisplay`，`bin/display/projection.js`）直接读 `load()` 的输出，未折叠的 store
在它那里仍然是歪的；你自己按 `records.flatMap((record) => record.messages ?? [])` 写的每一个读方同理。
折叠属于 `load()`；`foldMessageRows` 现在从打包安装里拿得到，这条义务才真的可履行，
而 `test/contract/transcript-store.js` 现在会断言它——三格判据，原样存取的 store 会红
（实测：既有 22 格全绿、三格折叠判据全红）。

## 工具事实与字段归属（issue #284 / #285）

引擎产出的每一条 `tool_result` 都是一个**事实对象**，只在一个构造点产生：
`src/tool-fact.js` 的 `buildToolResultFact()`，与下面的常量一起从包根导出。「谁拥有哪个
字段」本身是一个导出常量 `TOOL_RESULT_CONTRACT`，由**三方消费同一份**：构造器按它写路径，
这份字段清单与它**双向**比成员（并核对中英两侧的声明点处数）。因此任何一个引擎字段改名
或新增，另外两方会立即变红，而不是各说各话。

三条硬规则：

1. 宿主扩展只能写进 `metadata`；引擎不会读出它们去覆盖引擎事实；
2. 引擎事实只能写进 `erix`；构造器最后才写该命名空间，因此摊平到顶层的宿主键盖不掉它；
3. `is_error` 留在顶层——它是 wire 字段，不是命名空间成员。

`metadata` 与 `erix` 是**保留的顶层键名**，登记在 `TOOL_RESULT_CONTRACT.reserved.topLevelKeys`
里。下面那张退役表之后已经**没有摊平这一步**了，所以这两个名字是构造器**独占**的（不再是
「被过滤器跳过」）：宿主那个恰好同名的扩展键只能住在宿主命名空间里，在
`metadata.metadata` / `metadata.erix` 取得到。退役之前它确实会先被写到顶层、一条语句之后
就被自己的命名空间盖掉——活下来什么取决于写入顺序而不是归属。**刻意不**登记为保留键的是
`type`、`tool_use_id`、`content`、`is_error`，这一刀**没改**这份登记（要不要收紧它是另一个
决定，不是这一刀的）。但顺带的变化值得知道：宿主键被摊到顶层的那段时期里，一个写作
`content` 或 `is_error` 的扩展键真的会盖掉协议字段；现在宿主扩展再也没有通往顶层的路，
也就再盖不动了。

构造器从不把 `metadata` 摊平到顶层，而这一刀之后它**一个别的顶层键也不写**：引擎产出的
`tool_result` 恰好就是协议字段 + `metadata.*` + `erix.*`。`erix` 与 `metadata` 都不会发给 provider：线协议
转换器按显式字段清单序列化 `tool_result`，所这两个命名空间都是 `onWire: false`。输出
卫生、单轮聚合、折叠三层只替换 `content`，事实字段原样存活。

### 字段清单（与 `TOOL_RESULT_CONTRACT` 锚定）

协议必需字段是 `type` / `tool_use_id` / `content`。条件协议字段只有一个，就是 `is_error`：
仅在结果为错误中断时存在。引擎命名空间恰好五个字段，每一个都以 `erix.<字段>` 寻址：
`toolCallKey` / `round` / `durationMs` / `executionStatus` / `success`。宿主命名空间就一个
键，内容就是 executor 交回来的扩展。

| 字段 | 拥有者 | 写入时机 | 含义 |
|---|---|---|---|
| `type`、`tool_use_id`、`content` | 协议 | 总是 | `tool_use_id` 是 provider 的配对键：引擎只读它、永不改写它（`groupIntoRounds`/`validateMessages` 的配对校验与 run snapshot 的复放查找都依赖它）。 |
| `is_error` | 协议 | 仅错误/中断结果 | wire 字段，按设计就在顶层。 |
| `erix.toolCallKey` | 引擎 | 每一个被引擎接受的 `tool_use`，以及由它构造出的结果 | 跳通道身份：一次被接受的调用只分配一次，从第一个可识别的流式片段开始，一路带到 `tool_use` 块（因此也在持久化块与 `tool_use` 事件克隆上）、`tool_result` 与投影。resume 与复放**沿用**已落盘的值，已有身份的调用绝不重生成。但 provider 的配对 id **不是身份**，也不保证 run 内唯一（轮内 index 前缀，或畸形响应兜底成 `call_legacy`），所以下一轮再出现同一个 id 就是**一次新调用**，会拿到新 key：只有被确认为同一次调用时才继承 —— 本轮的复放窗口，或从崩溃现场恢复回来的那一条 pending 调用。**升级前写下的记录复放时两端都缺身份**（见下面那条 carve-out）。 |
| `erix.round` | 引擎 | 调用真的执行了 | **执行轮**。它不是事件 envelope 的 `round`（交付轮），两者刻意不合并。 |
| `erix.durationMs` | 引擎 | executor 的 promise settle 或 reject 了 | 从「调用 executor 前」到「该 promise settle/reject」的毫秒数。 |
| `erix.executionStatus` | 引擎 | 仅特殊状态 | `intercepted` / `interrupted` / `rejected`。这个存在条件同样机器可读：`TOOL_RESULT_CONTRACT.engine.fields.executionStatus` 携 `writtenFor: "special states only"` 与 `presentValues`（`src/tool-fact.js`），因此只读常量的宿主不得假设每个结果块上都有这个字段（issue #286）。`rejected`（issue #409）表示这次调用的引数解析不了，工具**从未执行**，结果正文是解析器判词。 |
| `erix.success` | 引擎 | executor 的 promise settle 过的每一条结果 | 引擎归一化后的布尔值（`success !== false`）。顶层 `success` 退役后它就**无条件写**：顶层没了以后还按「宿主声明过才写」，宿主就分不清「成功」与「没表过态」。根本没跑的调用（judge 拦截、中断重放）没有成败可言，因此也没有该字段。 |
| `metadata.*` | 宿主 | executor 返了扩展就有 | 宿主唯一可写的命名空间。 |

### durationMs 在 executor settle 时刻捕获，缺失就是未知

`durationMs` 只覆盖一个区间：从「调用 executor 前」到「该 promise settle 或 reject」。它
**不含** `onToolResult` 改写、输出卫生与单轮聚合预算。`durationMs` 缺失意味着 **未知，
不是 0**：根本没跑的调用（judge 拦截）、被当作中断重放的 unsafe 调用、以及 executor 尚未
settle 就被中止的调用都没有耗时字段，而 `?? 0` 会把「我们不知道」渲染成「它瞬间完成」。
executor 的六种返回形态（`string`、`number`、`{content, metadata}`、遗留的 `{data}`、
返回的 `Error`、抛出的非 abort 异常）都带耗时，因为「报错前跑了 40ms」也是一件事实。

这曾是一次**口径收紧**：旧顶层 `duration` 键保持历史行为，即只有当该钩子返回**结构化**
对象时才会把 `onToolResult` 的耗时算进去，所以双写期内两个数字在那条路径上会合法地不相等。
那个顶层键现在已退役，`erix.durationMs` 是引擎发布的唯一耗时——一个测量、一个口径，
不再需要对着两个数字调和。

### 双写结束时的退役名单，以及旧记录一代内可读

T1 承诺的双写期到一个 minor 为止，本刀就是结束它的那一刀。引擎**不再写**下面这些顶层名，
所以还在读它们的宿主必须迁移（CHANGELOG 挂 `Changed（BREAKING）`）：

| 退役的顶层名 | 新归属 |
|---|---|
| `erixRound` | `erix.round` |
| `duration` | `erix.durationMs` |
| `executionStatus` | `erix.executionStatus` |
| `success` | `erix.success` |
| 摊平到顶层的任意宿主键 | `metadata.<宿主键>` |

两件事要分清：

1. **写入已停。** `buildToolResultFact()` 里那条摊平路径整个删掉了，所以退役名不可能从哪个
   调用点默默回来。引擎产出的 `tool_result` 恰好带 `type` / `tool_use_id` / `content`
   （错误与中断结果另带 `is_error`）、`metadata.*`、`erix.*`。写作 `content` 或 `is_error` 的
   宿主扩展键也再也盖不动协议字段了，它的家在 `metadata.content` / `metadata.is_error`。
2. **读侧仍留一代。** 升级前落盘的记录里可能仍带着这些名字，而所有读路径都是**引擎命名空间优先、
   顶层只作旧记录回退**：TTL 折叠（`src/loop/tool-result-ttl.js`，年龄标记）、投影
   （`bin/display/projection.js`，执行状态）、续跑复放（`src/loop/orchestrator.js`，原样带回
   已记录的那一块，不重算也不补写）、单轮聚合预算（`src/loop/aggregate-budget.js`，
   「拦截不是输出」）、judge 的时间线与对话渲染（`src/reflection/judge.js`）、L0 客观事实
   （`src/reflection/l0.js`）、以及 `hasSuccessfulToolResult`（`src/loop/messages.js`）。
   `TOOL_RESULT_CONTRACT.legacy` 写着同一张表，外加 `written: false` 与上面这个读窗口——
   也就是说「什么退役了」由常量说，不靠散文。

这一刀里唯一一处**新增信息**而不是搬家的事：`erix.success` 对每一条 executor settle 过的结果
都写，不再只看宿主声明没声明。取值仍是退役前顶层那个表达式（`success !== false`），所以宿主
原来依赖的语义一点没变；`success: 0` 过去会以裸值 `0` 出现在顶层，而 `erix.success` 从 T1 起
就是归一化后的 `true`——那个归一化不是这一刀新加的。

### 存在性矩阵

这张矩阵就是 `test/contract/tool-result-envelope.js` 的验收表：每一行都有对应断言，外加
反向断言（拦截没有耗时、复放不重算、宿主同名键**只在** `metadata` 而绝不在顶层、退役名单里
的顶层旧名一个都不许再出现、provider `id` 未被改写）。

| 情形 | erix.toolCallKey | erix.round | erix.durationMs | is_error | erix.executionStatus | B 里有记录 |
|---|---|---|---|---|---|---|
| 成功（string / number / 结构化 / 遗留四形态-pass） | 有 | 有 | 有 | 无 | 无 | 有 |
| 失败（返回 Error / 抛非 abort 异常） | 有 | 有 | 有 | 有 | 无 | 有 |
| judge 拦截 | 有 | 无 | 无——从未执行 | 无 | intercepted | 有 |
| 引数解析不了（issue #409） | 有 | 无 | 无——从未执行 | 有 | rejected | 有 |
| resume 里的 unsafe 中断重放 | 有，沿用落盘值 | 无 | 无 | 有 | interrupted | 有 |
| 已完成结果的复放 | 有，同一个值 | 原值 | 原值，不重算 | 原值 | 原值 | 复用原记录 |
| executor 未 settle 就中止 | tool_use 上有 | 无 | 无 | 无 | 无 | 可能没有 |

`erix.success` 刻意不是矩阵的一列：输入侧是 executor 的返回形状（`{content, success:false}`，
并保留历史的 `value.success ?? metadata.success` 兼容读），输出侧是归一化后的布尔值，
对每一条 executor settle 过的结果都写。两侧不得混为一谈：executor 的**返回值**里带
`metadata.success` **确实**参与上面的归一化（就是上文那个历史兼容读），所以 executor 仍可以
靠它报失败；但宿主往一条**已经生成的** `tool_result` 里（在 `metadata.*` 内）写
`metadata.success` 只改变记录本身——`erix.success` 是引擎在 settle 时写的，**永不**从
`metadata.*` 反推。

### 实时事件流与 transcript 之间的那一条等式

`tool_use` / `tool_result` 事件在 `RoundRecord` 存在之前就发出了，所以事件流不是从记录
派生的。只承诺一条相等：对于已提交的调用，事件里的事实与记录里存下的块必须带同一个
`toolCallKey`、同一个配对 id、同一个 `is_error`、同一套 `erix.*` 与同一份 `metadata`——
同一个对象的两个克隆。`content` 不在等式里（折叠可能改它），事件 envelope 与增量永不
进入记录，折叠也不会倒灌成更早的事件；run 被中止或 append 失败时记录可以就是没有——
引擎从不为了把等式捽圆而发明一条记录。

### carve-out：复放升级前写下的记录

升级前写下的 run snapshot 里根本没有 `erix`。复放这样一条记录，是同一次调用的**两端都
没有 `toolCallKey` 的唯一合法情形**：引擎原样复放那条已记录的结果（它从不回写已落盘的
事实），并且这一轮**也不给配对的 `tool_use` 块认领** key。两端都缺才是诚实的状态——
凭空造一个 key 会让 `tool_use` 端带着一个 `tool_result` 端没有的身份，比两端都缺更糟，
因为宿主于是无从判断该信哪一端。具体说：

- 引擎什么都不伪造：不造 `erix` 对象、不造顶层 `toolCallKey`，也不从配对 id 推出一个；
- 宿主因此必须把 `toolCallKey` 看成**逐调用可选，而不是逐版本可选**：从升级前的检查点
  续跑的 run 会把「无身份的 fact」与「有身份的 fact」混着交出来，无身份那几条请按配对 id
  建自己的卡；
- 升级之后被接受的调用不受影响——两端一定带同一个 key。

`test/contract/tool-result-envelope.js`（「复放升级前的已记录结果」那条）钉住了这个行为。

## 事件分级与清理判据（issue #743）

把每一条 `onEvent` 记录都入库的宿主，代价是按字节付的：一个现网宿主仓里，事件表占**全库 91.6%**，
而 `*_delta` 三类占这张表行数的 **99.2%**。契约从来没说哪一类可以删，于是宿主唯一安全的默认就是
「一条都不删」，表就一直长。本节补的就是那句话：引擎经 `LoopEvent` / `onEvent` 发出的每一个类型、
加上那三个流式片段名，各是什么档（诊断错误通道那批记录刻意不在表内 —— 见下面「这份枚举刻意不覆盖
什么」）、一条能执行的清理判据、以及删完之后剩下什么形状。引擎侧交出去的是**数据而不是散文** —— `src/loop/event-tiers.js`，
并从包入口再导出：`EVENT_TIERS`、`EVENT_TIER_VALUES`、`EVENT_TIER_FACT` / `EVENT_TIER_STREAM` /
`EVENT_TIER_DERIVED`、`HOST_SIDE_EVENT_TYPE_NAMES`、`RUN_TERMINAL_STATUSES`、
`RUN_CLEANUP_SAFE_STATUSES`、`eventTierOf()`（以及那条判据自己的实现 `streamCleanupEligible()`）。

三档，与它们的失败方向：

- **`fact`** —— 这条事件就是那个事实的唯一 durable 副本。删它就等于丢历史。**永不可删**。
- **`stream`** —— 逐 token 的碎片，而它拼出来的成型形状在别处有一份 durable 副本。
  **只有这一档**是清理判据可能删的 —— 但「别处那份真在盘上」是**宿主存储**的事实，
  任何档位列都证不了，所以判据还要额外向宿主索取这份证据。
- **`derived`** —— 对已在别处 durable 的事实做的一层投影或计数，**且本事件不带那份副本里没有的字段**，
  宿主可以自己重算也可以直接扔。
  **本表当前没有任何类型是 `derived`。** 三个候选在本切片证不出「别处还有一份能读到的副本」，
  已降回 `fact`（逐条理由在下面）；这个档位值留着，是为了以后真有一格可重算的投影有个合法去处，
  而不是新开第四档。
- **认不得的类型 ⇒ 留着。** 本表里没有的名字，`eventTierOf()` 返 `undefined`。
  把「认不得」当成可删的宿主，会删掉引擎下一个刚长出来的事件类型。

为什么那三条是 `fact` 而不是 `derived`（独立评审 #743 必修 2；每条都去发射点现验过，
本节初稿里写错了其中两条）：

- `recovering` 在退避等待**之前**就发出（`src/loop/provider-runner.js`：先 `emitEvent`，再
  `await waitForRetry(delay)`）。等待中被中止，下一次 `attempt` 根本不存在 ⇒「第几次、上限多少」
  没有第二份副本。
- `recovered` 是**重试**成功的告知（同文件，provider 返回之后、且本轮先前失败过一次才发），
  **不是续跑（resume）的告知** —— 而本节初稿写的就是错的后者。账本里那条成型 assistant 消息
  不记「它是第几次尝试成的」，恢复行也不记录这条告知。
- `tool_output_aggregate` 带的是**判定字段**（`action`、`reason`、`budgetTokens`、`inlineTokens`、
  `costTokens`、`projectedTokens`、`contentLength`）。transcript 与归档存的是**内容字节**与被改写后的
  那条 `tool_result`，这些判定数字哪儿都没持久化。「输出字节在别处存在」不等于「聚合判定也已落盘」
  —— 评审抓到的正是把这两件事当成一件。

| 事件类型 | 档位 | 可删 | 为什么 |
|---|---|---|---|
| `delta` | `stream` | 可删 | 一条助手文本碎片。成型文本在轮记录的 assistant 消息里。 |
| `tool_call` | `stream` | 可删 | 一条参数碎片。成型调用就是 `tool_use` 事件与记录里的 `tool_use` 块，携同一个 `toolCallKey`。 |
| `reasoning_delta` | `stream` | 可删 | 思考碎片。这是引擎自己的名字 —— **不是** `thinking_delta`，那是 Responses API 的线上字段。 |
| `assistant_delta` | `stream` | 可删 | 这是宿主自己入库时的拼写、不是引擎名：引擎说的是 `delta`。它在 `HOST_SIDE_EVENT_TYPE_NAMES` 里登了记，所以拿库里的值去查也落得到。 |
| `tool_call_delta` | `stream` | 可删 | 同上，对应的是 `tool_call`。 |
| `tool_use` | `fact` | 不可删 | 每一笔被受理的调用只发一次，且在身份键贴到块**之后**。没有任何后续事件会重说一遗。 |
| `tool_result` | `fact` | 不可删 | 上面那个事实的克隆。它在 `RoundRecord` 存在**之前**就发出，而 `content` 被契约明文排除在事件↔记录等式之外（折叠可能重写记录那一份），所以这条事件可能是折叠前唯一的副本。 |
| `tool_replay_decision_required` | `fact` | 不可删 | 「问」本身。除了它没有别处记下这次询问，而宿主的答复要能 join 得上。 |
| `round_start` | `fact` | 不可删 | 轮边界。 |
| `round_end` | `fact` | 不可删 | 轮边界，也是逐轮台账那一行。**payload 是契约，不是实现细节**（issue #835）：`round`（数字）、`finalText`（字符串，该轮**完整**累计正文；该轮没有正文时是 `""`）、`stopReason`（字符串，provider 自己的拼写）、`usage`（对象，与 `usage` 事件同形）。宿主把 `finalText` 当「已完成轮次的 durable 正文」读；它是账本消息行所承载**同一事实的事件面**，因此**不许删、不许改名、不许挪进轮记录、不许在文件布局迁移里顺手瘦身**（见 #827 的退役工作）。要删它属于破坏性变更，必须配升级指南，不能算「瘦身」。issue #872 起**加法新增**：`runStateInject`（对象）**只在「本轮真的发生了 run-state 注入」时出现**——缺席就是否定答案，**绝不写 `false`**（与 #476 `finalTextFallback` / #862 `finalTextShape` 同一条口径）。子键：`lowBudget`（布尔，本轮某次注入时处于低预算门 `remainingRounds <= 2`）、`request`（布尔，本轮至少走过一次通道 B：run-state 块追加到请求视图尾部）、`persist`（布尔，本轮至少走过一次通道 A：run-state 块持久挂到摘要块）、`remainingRounds`（数字，当时的剩余轮数）、`injections`（数字，**本轮**发生了几次 run-state 注入，1 或 2——未来更多也对）。⚠ **同一轮可能注入不止一次**：`compactBeforeRound` 会在轮首与 `max_tokens` 续写里各被调一次，两处都可能注入。所以三个布尔是「**本轮用过的通道的并集，不是最后一次**」（一轮若轮首走 B、续写走 A，就同时报 `request` 与 `persist` 为 true，且 `injections: 2`）。`remainingRounds` 同轮恒定（`effectiveMaxRounds - budgetRounds`；注入既不新增轮次预算、也不改已用轮数），故直接取该轮的值即可。它存在的目的：让 #862 的复现者一眼看出「泄漏轮是不是恰好就是注入轮」；它只记录引擎当轮已经做出的注入决定——注入行为（阈值、内容、轮次、两条 one-shot 门）一个都不改。 **issue #1261（评审二轮，纯加法）起，每一轮都额外带 `budget`**：`{rounds, runRounds, maxRounds, remainingRounds}`，其中 `runRounds` 与 `remainingRounds` 按**本次调用**的预算计（续跑时 `runRounds` 从 0 重算，`rounds` 仍保留跨续跑的身份轮号）——与低预算注入用的是同一套算法。`runStateInject` 仍是一次性的（旗标用完即熄），所以在这个键出现之前，宿主看不到「同一个 run 内剩余轮数逐轮变少」。 |
| `usage` | `fact` | 不可删 | 「逐轮台账 vs 引擎开销」那份读数依赖的账目行。 |
| `round_usage` | `fact` | 不可删 | issue #437（观测面，纯加法）：**逐轮输出**账目行——在轮尾发出，但**只限本轮主模型真的回报了有限 `usage.output_tokens` 的那一轮**；一整轮都没拿到 usage ⇒ **既不发事件也不写账目**（「provider 什么都没报」与「真的产出 0 个 token」是两件不同的事实，不用 `0` 顶替）。带 `round`（数字）、`outputTokens`（本轮主模型输出，`max_tokens` 续写并入同一条；抛错被丢弃的重试 attempt 不贡献）、`inputTokens`（仅 >0 时出现）。是 `usage` 在轮界上的同族、同一套「账线即事实」先例——宿主「每轮到底输出了多少」的读数就靠它，故 `fact`、不可删。同一批数也 durable 落在 `deterministic.roundOutputTokens`（run state：只留最后 32 条，resume 会读回来）与轮记录的 `usage` 里，所以本事件是「事后可查的那份事实」的实时面。**顺序边界（不保证原子）**：事件发在 run-state 落盘与轮记录 append **之前**，所以持久化失败或轮中崩溃时，宿主可能已经看到事件而账目还不存在；崩溃后 resume 重放同一轮也可能**再发一次**同一 `round`。读法：**以落盘账目为准，事件按 `round` 幂等去重**。 |
| `attempt` | `fact` | 不可删 | 每一个重试 attempt 一条。删了就没人知道「这是第几次试出来的」，重试次数也一并丢了。 |
| `compaction` | `fact` | 不可删 | 「这一轮真的压了一下」就是那个事实。 |
| `compaction_deferred` | `fact` | 不可删 | 压缩被拖延了 —— 没有任何 durable 处记下这次拖延。 |
| `max_tokens_tool_use_dropped` | `fact` | 不可删 | 一轮被 `max_tokens` 截断且带 `tool_use` 的响应连整轮一起被丢弃——账本里没有那一轮的消息行，所以「丢了哪几个调用、它们的 `toolCallKey`、当时的 `maxTokens`」只有这条事件记得。 |
| `compaction_strategy_fallback` | `fact` | 不可删 | **名字保留、发射点已删（issue 261201-07）。** 它是已发布的契约名，所以仍留在分级表里；但曾经发它的机械预算兜底已删除，run 不再发它。折完仍装不下改由拆轮（`splitRoundForBudget`）处理；拆轮也装不下就让它自己失败（`context_window_exceeded`）。 |
| `board_rejected` | `fact` | 不可删 | 新白板被拒收（超窗口派生的白板上限 `clamp(floor(窗口 × 0.5%), 300, 4000)` token，没有窗口配置时退回 `1500`（issue #1195） / 空板覆盖非空板）、白板保持旧值 —— 「这一折的白板被丢了、不是静默截断」的唯一记录。一个特例：续跑时上下文窗口比上次小（同一个 run 中途不再改窗口），这条拒收带 `round: 0`，且语义是**清空**旧板而不是保持（盘上那块板已不合当前窗口的预算；落盘的 run state 里 `board` 键缺席，`board_rejected` 记录就是原因）。 |
| `final_guard` | `fact` | 不可删 | 本 run 的核验结论（见核验那节；`guard_error` / `unverified_error` 的 run 恰恰是宿主会重审的那批）。 |
| `final_guard_extend` | `fact` | 不可删 | 扩轮请求与它的结果。 |
| `forced_final` | `fact` | 不可删 | 收尾阶段强迫交卷，它是终止故事的一部分。 |
| `run_outcome` | `fact` | 不可删 | 终局的 run 级汇总记录（`runOutcomeRecord()`，append-only，跟在 `markRunState` **之后**），宿主按 `runId` 把它与 judge 记录 join。 |
| `judge` | `fact` | 不可删 | `onJudge` 通道的那条决策记录。它**不是** `LoopEvent` 的一格 —— 那条记录里根本没有 `type` 字段（`emitJudge` 铺的是 `{ ...correlation, ...info }`）—— 所以档位按「宿主拿它入库时用的通道名」登记。 |
| `resume_journal_skipped` | `fact` | 不可删 | 一个持久化决定：日志被跳过了。事件本身就是记录。 |
| `history_block_budget` | `fact` | 不可删 | issue #1012 ②：**每一次**压缩（只要 API 输入投影是有限值就发，不限于历史块内容真的变了——剥掉再插回同一段文本也照发），引擎对**最终** `compactedMessages` 统一重算两个预算估算（`tokensAfter` 与同源的 `apiInputAfter`）。这是压缩点与安全层之间、安全层**实际拿来判定**的那对数——内存态的 `compaction_budget` stat 由 `buildCompactionStats` 按它自己的口径另算，与本事件不同源；这条事件是「安全层当时用的是最终消息的估算、不是插块前的旧值」的唯一 durable 副本。 |
| `resume_input_dropped` | `fact` | 不可删 | 续跑**真的从账本重建了对话**，而调用方递了 `initialUserMessage` / `initialMessages`（它们不被读）。事件用 `fields[]` 点名被丢掉的字段（**只记字段名，不存文本**）；没有别处记录这一轮被丢，这是唯一一条痕迹。要喂新一轮请用 `appendUserTurn`。 |
| `model_metadata_missing` | `fact` | 不可删 | 一次性诊断事件；事件本身就是唯一 durable 记录。 |
| `persistence_capability_degraded` | `fact` | 不可删 | 同上。 |
| `store_folds_channel_absent` | `fact` | 不可删 | 同上（ADR-022：store 没有折叠通道时的一次性降级诊断）。 |
| `budget_below_working_set` | `fact` | 不可删 | 同上。 |
| `config_override_conflict` | `fact` | 不可删 | 同上。 |
| `context_unknown_option` | `fact` | 不可删 | 同上。 |
| `user_turn_guard_unrecoverable` | `fact` | 不可删 | 同上。 |
| `final_text_textualized_tool_call` | `fact` | 不可删 | issue #862：引擎把**终稿正文**判成了「被文本化的工具调用」（上游把这次调用编进了 `content`）。判定本身就是那条事实 —— `result.finalTextShape` 只住在内存里（随 `result` 一起消失，不落账本行），而轮记录里那条 assistant 只有原始字节，既没记「引擎当时做过这个判定」也没带命中的 `marker`。删了它，一个「静默未交付却判 `completed`」的 run 就又无法事后审计了。 |
| `host_steer_injected` | `fact` | 不可删 | issue #753（C1）：轮边界注入成功一条，带 `round` 与 `chars`。注入那条的正文在账本里是 durable 的，但「这一条是宿主转向、注入在第 N 轮」只在这里——宿主没看到注入时，本事件也是「钩子回了 null」与「根本没人装钩子」的分开凭据。 |
| `deliverable_blind` | `fact` | 不可删 | issue #881：交付物判据这次**判不了**（finalGuard payload 的三个盲区键任一成立：`fileWritesBlind` / `fileWritesBlindToExec` / `execWriteUnresolvedCount > 0`）。那三个计数**只住在载荷里**（随 `result` 消失在内存，不落账本行），而裁决面仍是 `ok:true`（#711 的语义，本单不改）⇒ 这条事件是「判不了」这件事唯一的 durable 副本。删了它，「判据通过」与「本来就判不了」就又分不开了。 |
| `tool_output_aggregate` | `fact` | 不可删 | 聚合**判定**（`action`、`reason`、`budgetTokens`、`inlineTokens`、`costTokens`、`projectedTokens`、`contentLength`）。transcript 与归档只留字节，不留这些数 —— 见上面那段降级说明。 |
| `recovering` | `fact` | 不可删 | 在退避等待**之前**发出；等待中被中止就没有下一次 `attempt` 可供重算。 |
| `recovered` | `fact` | 不可删 | 这是**重试**成功告知（不是续跑）。没有任何 durable 处记着「答案是第几次尝试成的」。 |

**这份清单是怎么来的 —— 不是从这份文档拄的。**
`test/event-tier-coverage-743.test.js` 从 `src/` 的**发射调用点**现推发射名（六族发射口：
`emitEvent({ type: "…" })`、启动期直调的 `onEvent?.({ type: "…" })`、装配端口的
`port.emit("…", …)`、事件装配 helper `runOutcomeRecord()`，以及流式的 `queueEvent({ type: "…" }, …)`
与 `dispatchAttemptEvent(…)`），两个方向都对账：每一个发射名都得有档位（T1），表里每一个键要么有
发射点、要么是登记过的宿主侧拼写（T2）。抽取器本身在一份合成源码上被钉住（T3），免不得它扫不到东西
时静默变绿；六族也都必须还在树里（T4）。所以**新增一个事件类型而忘记分级，这条用例会红** ——
本工单要治的那个缺陷没法静默地混进来。

**表里有三个名字不是引擎发射。** `assistant_delta` 与 `tool_call_delta` 是宿主写进自己那一列的拼写：
整仓扫 `src/`、`bin/`、`examples/`，除本表文件外两个字符串都是零命中——T6 的扫描集把
`src/loop/event-tiers.js` 自己排除在外，而那两个宿主拼法止在这一处合法出现（登记的别名串）；
引擎自己的名字是 `delta` 与 `tool_call`。
`judge` 指的是一个 **`onJudge` 通道**，那条记录里压根没有 `type` 字段。三者都登在
`HOST_SIDE_EVENT_TYPE_NAMES` 里，所以 `eventTierOf("assistant_delta")` 与 `delta` 落在同一档；而载入期
自检会拒掉「登记的别名与被替名字不同档」这种写法。工单要求的分类**一处没改**：`tool_call_delta` /
`reasoning_delta` / `assistant_delta` 是 `stream`，`tool_use` / `tool_result` / `round_end` / `usage` /
`judge` / `compaction` 是 `fact`。

**这份枚举刻意不覆盖什么。** 本表覆盖 `LoopEvent` / `onEvent` 观察者面上的每一个名字，加上流式片段
那三个名字。它**不**覆盖走诊断**错误**通道的那些记录：`persistence_error`
（`src/loop/orchestrator.js` 的 `persistenceErrorEvent()`）经 `diagnostics.error` 与
`onPersistenceError` 报告，由 `src/loop/error-ledger.js` 记账，**不经** `emitEvent` / `onEvent`，
所以它不是一条 `onEvent` 行，也不在 `EVENT_TIERS` 里。真把它入库的宿主拿 `eventTierOf()` 会拿到
`undefined` —— 「认不得 ⇒ 留着」，落在安全那一侧。`test/event-tier-coverage-743.test.js`（T10）
把这几件事钉住，免不得有人把本表读成「引擎所有诊断事件都在这」。另外 T11 会在**新增一个发射原语**
而六族与「看着像但不是」名单都不认它时跑红，免不得守卫的扫描面静默缩小。

### 清理判据

`type ∈ stream ∧ run.status ∈ 安全终态 ∧ 成型副本确实落盘 ∧ ts < now − retention` ⇒ 可删。**四条**都要，
顺序就这个。每一条都 fail-closed —— 缺参数一律答「留着」，从不答「删」：

```js
import assert from "node:assert/strict";
import { streamCleanupEligible } from "erix-agent";

// 这条判据住在 src/loop/event-tiers.js，并从包入口再导出。
// `ageMs` 就是 `now - ts`；`retentionMs` 是宿主自己的保留窗口，它继续当宿主的入参。
const retentionMs = 30 * 24 * 60 * 60 * 1000;
const olderThanThat = 45 * 24 * 60 * 60 * 1000;
const durable = { assembledCopyPersisted: true }; // 宿主拿得出的证据：那条轮记录读得回来
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "succeeded", ageMs: olderThanThat, retentionMs, ...durable }),
  true,
); // 四条全成立 ⇒ 可删
assert.equal(
  streamCleanupEligible({ type: "tool_result", runStatus: "succeeded", ageMs: olderThanThat, retentionMs, ...durable }),
  false,
); // fact 永不可删
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "failed", ageMs: olderThanThat, retentionMs, ...durable }),
  false,
); // 是终态，但写在抛异常那条路上 —— 根本不保证有成型副本
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "succeeded", ageMs: olderThanThat, retentionMs }),
  false,
); // 没给「成型副本已落盘」的证据 ⇒ 留着
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "succeeded", ageMs: olderThanThat, retentionMs: -1, ...durable }),
  false,
); // 负窗口是一个写错了的数，不是「把全表删完」
```

**「已终」不等于「答案已落盘」。** `runStatus` 是**本仓的**状态名，引擎经 `markRunState` 写出去的那个
值，不是宿主数据库的那一列。终态集合是 `RUN_TERMINAL_STATUSES` —— `succeeded`、`unverified_error`、
`guard_error`（三个都由 `finish()` 按核验状态选出）、`aborted`、`failed`（抛异常那条路上的
`markRunState(signal?.aborted ? "aborted" : "failed")`）。而判据只认 `RUN_CLEANUP_SAFE_STATUSES` =
`succeeded` / `unverified_error` / `guard_error`：这三个只在循环走到正常结尾、结果已经做出之后才写。
`failed` 与 `aborted` 被排除在外，因为抛异常可以发生在 provider 已经流出碎片**之后**、任何成型
assistant 正文存在**之前** —— 在这两个终态上，碎片可能就是那一轮曾经有过的唯一字节。这一段只覆盖
引擎能知道的那一半；另一半是宿主的证据：

- `assembledCopyPersisted` —— 只有宿主真能指出那份成型副本（例如携 assistant 正文 / 成型 `tool_use`
  入参的那条轮记录能经 `store.load(runId)` 读回来）才传 `true`。一个根本不往库里写轮记录的 run，
  或者拿不出这份副本的宿主，传 `false`（或不传）就什房不删。只认字面 `true`。
- `persistenceFailed` —— 本 run 的持久化报过失败（`persistence_error`、抛异常的 `appendRound`、
）就传 `true`，它一出现就拒删，不管其余三条多成立：判据本来要靠着的那份
  副本，恰好就是没落成的那一份。

`running` —— 启动与每一次续跑写的就是它 —— **故意不是**终态，所以在飞的、以及崩在半路没走完的 run
都留着它的碎片。两个宿主侧名字值得点出来：`cancelled` 与 `expired` 是宿主列值，引擎侧没有对应物；
`persistence_failed` 是 `termination.reason`，不是状态。`test/event-tier-coverage-743.test.js` 两份
名单都现推：T7 从 升级指南里逐字核对终态名，并从 `finish()` 写的名字重推那个**安全子集**
（所以 `failed` / `aborted` 别想悄悄漏回去），T8 把判据的每一个失败方向钉住，包括那个负窗口。

宿主的清理语句于是就是对自己那张表的**一条** `DELETE`，而档位列要在**插入时**从 `EVENT_TIERS` 填好
（读时才填，等于让一次档位迁移静默改掉旧行的含义）。下面那两列证据是宿主自己算出来的列，填的是宿主
能验的事，不是档位：

```sql
DELETE FROM run_events
 WHERE tier = 'stream'
   AND run_status IN ('succeeded', 'unverified_error', 'guard_error')
   AND assembled_copy_persisted
   AND NOT persistence_failed
   AND ts < now() - INTERVAL '30 days';
```

### 删完之后回放是什么形状

- 老轮次的打字机回放没了。碎片是逐 token 的唯一记录，所以删过的轮次重放时会看到终文「整块出现」
  而不是一点点打出来。
- 成型那份全部留着：拼好的 `tool_use` / `tool_result` 事实（同一个 `toolCallKey`、同一个 `erix`）、
  轮边界与 `usage` 台账、`attempt` 重试轨迹，以及裁决 —— `judge`、`final_guard`、`run_outcome`。
  这个 run 从头到尾仍然可审；丢的只是「它是怎么被打出来」那一层。
- `derived` 当前是空集，所以这条判据根本不会有「宿主自定」那一类行：曾在那一档上的三个类型
  （`tool_output_aggregate`、`recovering`、`recovered`）现在是 `fact`，这是一个没证住的主张该有的
  保守一侧 —— 宿主删不掉它们，多留的是字节。
- 删 `fact` 行不是这条判据的事，本节也没有任何一句话背书它。

### 终稿核验与 recall 读不读这些行？（现验，不是推测）

- **终稿核验：不读。** 它的证据源是 **transcript**，不是事件流。它读的东西逐条列出 ——
  下面这份是从 `bin/final-guard-support.js` 里逐字读出来的，不是推测：
  - `store.load(runId)`，然后逐条轮记录：`messages[].content[]` 中 `type === "tool_result"` 的那些块，
    经 `block.tool_use_id` 与 `block.content`（一个字符串，或一组 `{ text }` 块），以及 `record.round`
    （只有当它是安全整数才用；否则标签里写成 `?`，但这条取证仍然计数）。issue #1266 起**没有
    `toolOutputs` 归档可读**：超限结果是以「开头片段 + 引擎桩」的形状进候选池的；
  - 兼容源：归档目录下的 `<archiveDir>/*.meta.json`，走 `readCaptureManifests` → `readArtifact`，
    它读**并校验** `kind`（必为 `erix.tool-capture`）、`schemaVersion`（必为 `1`）、`truncated`
    （必为 `false`）、`digest`（对工件重算 sha256 对比）、`archivePath`（必为清单同名的 `.txt`、
    必在归档根内、必为普通非软链文件）与 `locator.lineStart` / `locator.lineEnd`（要验的那一段），
    而 `display` / `round` 只用来拼标签与告警文案 —— 加上工件文件本身的字节；
  - 交付物判据：`facts.fileWrites[].path`（按 `facts.cwd` 解析），然后盘上那些被声明的文件
    （`exists`、非空、不是只有占位符）。
  没有被读的（不管读者多容易预期它在）：`command` 在这份文件的任何一条读路径上都不存在；
  `legacy: true` 是 guard **写在自己 capture 对象上的标记**（`archiveSourceTarget` 从 capture 上读它，
  从不从清单上读）。`bin/final-guard*.js` 里没有任何一处读 `delta` / `tool_call` /
  `reasoning_delta`。删 `stream` 行不可能改变核验结论。
- **recall：没有可读的东西。** bounded recall 在本仓已退役 —— store 上**没有** recall 读方法；
  它的读面是 `load`、`loadRawRows`、`loadRunState` 与 `loadRunStateStatus`。（标识符 `recall` 仍会出现在
  `src/` 里——作为工具结果 TTL 检索提示的笔记证据参数：`src/loop/note-prompt-hint.js` 的 `resolveNoteRecall`
  与 `src/loop/tool-result-ttl.js` 的 `recall` 选项——但这些都不是 recall 读面。）还挂在 0.6.x bounded
  recall 上的宿主有自己的读面，本节对它不说任何话：
  分级说的是引擎发射侧的事实。
- 真正会丢东西的读面只有一个：把碎片重放进自己 UI 的宿主。所以下手前先读，或者接受上面那个退化 ——
  这就是这条判据的全部代价。

## onEvent 工具事件字段清单（issue #284 / #285）

`onEvent` 是结构化事件的单一通道；下面列出引擎循环发出的与工具相关的事件类型，以及每个
事件携带的载荷字段，这样宿主不必猜「哪个身份键在哪个位置」。下面的字段名是载荷键，不是
`erix` 路径：`toolUse` 与 `toolResult` 就是事实对象的克隆，所以上一节的一切都能从它们取到。

| 事件类型 | 载荷字段 | 说明 |
|---|---|---|
| `tool_use` | round, toolUse | 每个被接受的调用恰好一条；发出时身份键已挂在块上，因此引擎接受的调用里 `toolUse.erix.toolCallKey` 必在。 |
| `tool_result` | round, toolResult | 就是上面说的事实克隆。`round` 是**交付轮**：复放时它完全可能不同于事实里的执行轮。 |
| `tool_replay_decision_required` | runId, round, toolUseId, toolName, replay, requiresHostDecision, partialOutputAvailable | 在配对的那条 interrupted 结果**之前**发出。本单它仍只带 provider 配对键：把身份键也加进来不在本工单范围内，目前请按 `toolUseId` 关联两者。 |
| `tool_output_aggregate` | round, toolUseId, name, action, reason, budgetTokens, inlineTokens, costTokens, projectedTokens, contentLength, archivedBytes | 单轮输出预算。`projectedTokens` 只出现在准入路径，`archivedBytes` 只出现在归档/不可恢复路径；该事件只讲 content 体量，从不携带事实字段。 |

流式片段**不是** `onEvent` 事件：引擎循环把片段交给 `onToolCall` 回调，那里的 fragment 保持
历史形状（`index`、可选 `id`、可选 `name`、可选 `argumentsDelta`），现在额外带一个
`toolCallKey`——与被接受的 `tool_use` 块同一个值，从第一个可识别片段起就一致。宿主直接
调用 provider 时，provider 可以额外向它被交给的 `onEvent` 回调发自己的 `tool_call` 事件；
引擎循环不注入那个回调，所以一次普通的 `runToolLoop` 一个 `tool_call` 也不发，随包套件
钉住了这个事实。

## 宿主展示投影

transcript 就是模型上下文真相：`RoundRecord` 为回放保持字节保真，同时携带模型面对的
负载与面向展示的字段。需要人类可读聊天视图的宿主应从 transcript 派生，而不是维护第二
张有损消息表。`projectTranscriptForDisplay` 是官方、宿主无关的投影助手——**但自 issue #928 起，
它不再是 `erix-agent` 导出**（BREAKING）。引擎唯一义务是 `store.load()` 后账本自描述，怎么渲染是宿主的
品味。实现住在 CLI 树里的 `bin/display/projection.js`（活示例，由 `erix transcript <runId>` 消费），
除 `FOLD_SUMMARY_MARKER` 外对 `src/` 无耦合。想继续用它的宿主把那个文件抄进自己项目：

```js
// 把 bin/display/projection.js 抄进自己项目，再就地局部导入：
const turns = projectTranscriptForDisplay(await store.load(runId));
// [{ key, role, text, blocks, toolCalls?, reasoning?, folded?, round, ts, meta }]
```

**输入必须是 `store.load()` 的折叠输出，不是原始 journal 行。** `load()` 是 journal 的读侧：
账本改成「一条消息一落盘」之后，一个 run 的文件里有两种行——轮行（带 `response.content`、
**没有** `messages`）与消息行（assistant 正文，落盘于工具执行**之前**，因此不带 `erix`
执行事实）。直接把原始行喂给投影，同一轮会被投影两遍（`toolCallKey` 重复），并且执行事实
（如 `erix.durationMs`）全部缺席——投影本身没错，错在宿主的输入。请从引擎自己的恢复路径
用的同一个入口取数组：文件账本 `createFileTranscriptStore({ dir }).load(runId)`，内存账本
`createMemoryTranscriptStore().load(runId)`，把**那个**数组交给投影。

它是纯函数：无 I/O、无模型调用、构造结果时不变更输入记录、无宿主特有假设。它接受任意记录
子集（过滤或切片后的 `load()` 结果均可），按 `round` 升序返回轮次；没有可用 `round` 的记
录保持输入顺序并排在最后（同 `round` 的记录也保持输入相对顺序）。

### 投影身份与工具调用形状

每条投影轮次都有一个 `key`，派生格式为 `${roundToken}#${recordIndex}:${entryIndex}`。
`roundToken` 在 round 可用时为 `String(round)`，否则为 `?`；`recordIndex` 是记录在输入数组
中的零起始位置，`entryIndex` 是该记录所投影出的轮次零起始位置。每个工具调用也有一个
`key`，格式为 `${turnKey}:t${toolCallIndex}`，其中 `toolCallIndex` 是该轮 `toolCalls` 数组
中的零起始位置。同一次投影内这些 key 唯一；使用同一输入数组再次投影时，它们具有确定性。
它们不是持久标识：过滤、切片或追加输入数组都可能改变 key，不保证不同输入数组之间保持稳定。

`toolCalls` 是摘要数组，其公开形状为：
`{ key, name, id?, argsSummary?, resultPreview?, isError?, executionStatus? }`。

| 字段 | 含义 |
|---|---|
| `key` | 宿主渲染用的非空工具调用身份，由所属轮次 key 与位置派生；它不是 provider 的工具调用 ID。 |
| `name` | provider 提供的工具名；缺失时为空字符串。 |
| `id?` | provider 提供的 `tool_use.id`，存在时转为字符串，缺失时省略；它仍用于结果关联，而 `blocks[].id` 原样透传。 |
| `argsSummary?` | 工具输入的有界单行摘要；没有可摘要内容时省略。 |
| `resultPreview?` | 关联工具结果的有界预览；没有非空结果文本时省略。 |
| `isError?` | 关联结果是否明确标记为错误；没有错误标记时省略。 |
| `executionStatus?` | 关联结果提供的字符串执行状态；否则省略。 |

在单条记录内，结果按消息顺序以 `tool_use_id` 建索引；多个 `tool_result` 块复用同一 ID 时，
后写入的结果覆盖先前结果。该记录中所有 ID 相同的工具调用都会拿到同一条最后结果。这是当前
行为，不是按出现顺序配对；provider 复用工具调用 ID 属于退化输入。结果仅在单条记录内关联，
不会跨记录匹配。provider 未提供 ID 时，工具调用仍有展示 `key`。

投影结果不会被冻结或深拷贝。每轮的 `blocks` 是新数组，但普通块元素与输入共享引用；修改
元素会改到输入记录。只有为移除折叠标记而拆分的块才会重建为 `{ ...block, text: head }`，
修改该块不会改到输入块（其中嵌套对象仍是浅层共享）。每轮的 `meta` 对象是新建的，但存在时其内嵌值
（如 `meta.usage`、`meta.navigationRecord`、`meta.foldedRoundRange`、`meta.summary`、
`meta.judge`、`meta.wrapup`）与输入共享引用。若需保持源 record 不变，宿主应把这些共享值
视为不可变。

### 文件 transcript store 的耐久级别（issue #1266 D13）

文件 store 的追加写完即返回，**不做 `fsync`/`fdatasync`**。因此保证止于「已交给内核」：
**进程崩溃**（含 `kill`）不丢任何已经返回的追加——字节已在 page cache，内核会写完剩下的；
但**掉电 / 内核崩溃可能丢尾部**（最后几行）。这正是 `repairTail` 负责编的残段：它把一个
被剖开的尾部残段修成不拆行，**不是**把从未落盘的字节找回来。宿主需要「返回即耐久」就得
在本介质之外自己加 `fsync`；store 既不提供这个强度，也不假装提供。同样的句子写在
`src/store/file.js` 的头注释里。

### 宿主可渲染哪些 `RoundRecord` 字段

| 字段 | 通道 | 宿主指引 |
|---|---|---|
| `textPreview` | 展示（仅旧记录） | **已停写（issue #1281，store v2 D8）。** 新轮记录不再带这个键：它本是 `response.content` 的纯文本投影（`textFromBlocks(content)`），而正文完整地在 `response.content` 与 `messages` 通道里，纯属重复。仍带它的旧记录照旧被读：投影对无 `response` 的旧行保留 `textPreview` 兜底，旧账本仍能渲染。新轮正文从 `response.content`（或投影辅助）渲染，不从这个键。 |
| `summary` | 展示 | 每轮的 `{ action, note }` 摘要（或 `"missing"`）。可安全渲染，通常作单行轮次注解。它**不是**折叠摘要。 |
| `folded` / `foldedRoundRange` | 展示 | 标记早期上下文被折叠的轮次及被折叠的 round 区间。可安全渲染为“此段已折叠”横幅。 |
| `foldedFacts` | 展示 / 取证（有界） | 被折掉的**早期历史**的正文——issue #1289 起为 **LLM-only**：引擎不再产出机械替代物，正文要么是摘要器写的模型正文（默认 `fold-llm` 路径），要么是宿主策略自报的正文；拿不到本折正文的折叠会 fail-closed（`KitError("fold_body_missing")`）。其值来自`src/compact/fold-summary-journal.js` 的 `buildFoldedFacts()` 返回值 `{ text, source, strategy, from, to, rounds, partialRound?, bytes, truncated?, degradeReason?, foldId, seq }`，按 `FOLDED_FACTS_MAX_BYTES` 夹断。`foldId` / `seq` 是折叠身份（issue #567：本次折叠输入的稳定身份 + run 作用域序号）——在它之前写的行上没有这两个键。**`partialRound`（issue #261201-07、拆轮）——只折了一部分的那一轮：** 拆轮把它的前半折进了摘要，尾部仍然活在 `messages` 里；它单列一个键分开表达——既**不**计入 `rounds`，也**不**扩 `from`/`to`，也**不**推进 `foldedThrough` 水位线；没有被部分折的轮时不写此键。纯加法：`summary` 仍是**本轮自身**摘要，不被它覆盖；`source` 交代文本出自策略还是摘要器。**`bytes` 是正文尺寸、不是省下的量（issue #657）：** 它计的是替代物正文自身的字节数，从来不是这一折释放了多少上下文；#657 起 `fold-llm` 成功路径不再把任务正文算进去，所以把这一格读成「本折释放了多少上下文」的宿主，读到的是一个跨版本变了含义的量。resume 侧 `planFoldedHistoryTrim` 会拿它当替代物，按水位线把正文从重建的上下文里摘掉，并在 `summarySource` 里如实标 `strategy`（模型未必见过这份文本）——issue #470。**停写（issue #1284）：** 默认情况下引擎不再把这个键写上轮记录——替代物的持久副本是 `folds` 通道行：`foldedFacts.text` 逐字存进 `description`（优先序 `text` → `summary` → `increment.text`），而**列里那份就是正文**：读回来就是那串字节，什么都不重算，读侧也不再区分机械折与模型折（方向变更 2026-12-30，issue #1289——中间那版是「表里不存正文 ⇒ 机械折从被折轮次现场重抽」，那套机制连同它需要的拆轮边界 plumbing 一起删掉了）。只剩两条只读兼容口径：旧行自带 `text` 的逐字返回；旧**机械行**首行若是引擎哨兵 `[erix:fold-text mechanical sig=<10 位 hex>]`（可再带 `round=` / `whole=` / `head=`）就只剥掉这一行——`sig` 盖的是正文本身 ⇒ 模型正文恰好以一行像哨兵的东西开头也不会被误认：`decodeFoldTextSentinel` 校验签名，对不上就整段原样交回。三条读路都做这同一次剥除——`load()` 投影、`foldRecordsToFacts`（续跑用的合并读，含它导出的 `summary` / `increment.text`，渲染适配器优先吃这两格）、`foldRowToRenderInput`（宿主把 `loadFolds()` 的行直接递给渲染适配器）；宿主自己裸读 `loadFolds()` 仍看得见这行。**三条例外会把完整对象留在（或写回）轮记录**，事实绝不静默消失：store 缺 `appendFold` **或**缺 `loadFolds`（通道要「可写**且**可读」才算接住这一折）、这一次 `appendFold` 写不成、这一折没有 `cut_round`。除这三条之外，`load()` 把**读侧投影**补回承载该折叠的那条轮记录（先按该记录自己的 `foldedRoundRange` 对号，再按切点、再按折叠顺序），只交 `{ text, title?, from, to, rounds, bytes, foldId, seq }` 这几格；`source` / `origin` / `strategy` / `fingerprint` / `summary` / `increment` / `toolCalls` / `truncated` / `degradeReason` 在**新账本**上缺席（无列 ⇒ 无事实 ⇒ 无键），而 `description` 是空白的行**不给** `text` 键，不会拿重算结果补一份。完整旧形状照旧经 `onFoldSummary` 交给宿主；**旧**轮记录本来就带 `foldedFacts` 的逐字返回（投影永不改写它）。 |
| `foldedPayload` | 展示（仅旧记录） | **已停写（issue #1281，store v2 D8）。** 新轮记录不再带这个键：它是折叠的咨询性逐字归档，而被折轮次的正文已作为 `messages` 行落盘（被 `load()` 折回轮载体），所以归档是逐字节副本；`resume` 从不回读它，`recall_read` 从完整账本（不是这份副本）逐字取回。仍带它的旧记录照旧逐字加载。被折轮从投影的 `role: "system"` 轮 + `foldedRoundRange` 展示（绝不把归档倒进聊天视图）；被折轮 verbatim 从 `recall_read` / `messages` 通道取。归档的夹断账目（计数/字节）仍落在兄弟键 `foldedPayloadMeta`（仍在写）。 |
> **resume 会按折叠水位线裁正文（#462）。** 恢复时引擎从轮行推导水位线（`foldedRoundRange.to`），把水位线及以下的那些轮从重建的上下文里摘掉，再把一份**覆盖到水位线**的折叠替代物接回头部。可当替代物的有两个键：模型本来就在看的 `record.foldedSummary`（事实行，区间嵌套在 `foldedRoundRange.{from,to}`），以及 #470 之后同样可用的 `record.foldedFacts`（轮记录键，区间是**平铺**的 `{from,to}`，见上表）——后者让**不调 LLM 摘要器**的宿主策略（`sliding-window` 预算兜底；机械的 `fold-statistical` 已在 issue #261130-02 从公开面退役）续跑时不再从第 1 轮重折；用它回填时 `summarySource` 如实标 `strategy`（模型未必见过这份文本）。于是宿主在续跑后看到的重放正文会变少——账本本身不改写，被摘掉的正文各自那一行都还在。**两个键都挑不出覆盖水位线的事实**时（升版前的老账本，或折走来自预算兜底那条既无摘要也无替代物的路径），续跑上下文与今天逐字一致，所有正文保持可见。规划与回填在 `src/compact/resume-fold-trim.js` 的 `planFoldedHistoryTrim` / `injectFoldSummaryIntoHead`，两个键的形状差异（嵌套 vs 平铺）由 `pickCoveringFoldAlternative` 显式适配。**注意 #470 之后「预算兜底折走」不再等于「逐字一致」**：那条路现在也带 `foldedFacts` 替代物，水位线以下的正文同样会被裁掉。

> **投递出口 `onFoldSummary`（#470）。** 折叠替代物是**宿主侧的数据**，所以宿主不该自己去轮询账本、也不该反过来猜 `record.foldedFacts` 的语义。`onFoldSummary?.(payload)` 在**替代物定稿处**被调用，**一次折叠一次**，递的是**落进轮记录的那一份**的克隆再加 `round`（`{ ...foldedFacts, round }`：`text`、`source`、`strategy`、`from`、`to`、`rounds`、`bytes`，以及有值时才带的 `truncated` / `degradeReason`；**另有一个条件出现的 `increment` 子对象**（`{ text, origin, ... }`）——只在**本折确实带了真实的本折增量**时出现（宿主策略自报了一份，或拆轮那一折的 `increment` 就是它自己的 LLM 拆轮正文，`origin: "semantic"`），普通 `fold-llm` 折**不带**它（issue #1289 起，摘要器的累计正文绝不冒充本折增量）。宿主须把 `increment` 当可选键，不要假定每折都带。**additive（issue #479）：** 载荷还带宿主写「折走第 a–b 轮」所需的三个数，全部由引擎算好、宿主不必二次推导——`foldedRoundRange {from, to}`（本次折叠的区间，与轮记录同形）、`foldedThrough`（**折叠之后**的 run 作用域水位线）、`foldedRoundCount`（run 内累计折过的轮数）。两者都是 run 作用域，且 **resume 的 run 从持久化值（`deterministic.fold` / 轮记录）续起、不归零**——所以「run 内累计」不等于「本进程启动以来」。三者都不替换既有键；忽略它们的老宿主看到的形状逐字不变）。四条边界属于契约：**无 `text` ⇒ 不调用**（既不投递，也不造空横幅）；钩子抛错/reject **不走** `reportObserverError`，而是走 `reportHostPersistenceFailure`，即一条 `port: "notes"`、`operation: "onFoldSummary"`、`phase: "fold_summary_delivery"`、`fatal: false` 的 `persistence_error`（账本 + `diagnostics.error` + `onPersistenceError`）；这类失败**绝不改写 run 的终局**，也拖不死循环；不传这个钩子时行为逐字不变。两个形状都校，但**机制是两套**（issue #554——本节从前引用的那两句，引擎根本不打印）：`onFoldSummary` 是**能力**（#499、#545），所以 `capabilities.hooks.onFoldSummary` 给非函数值会抛 `capabilities.hooks.onFoldSummary must be a function (or omitted)`；把它扁平写进 `policy` 则按「policy 只装数据」拒（`unknown assembly policy option: "onFoldSummary" (policy carries data only: …)`）。字节上界旋钮 `config.folding.context.maxFoldedFactsBytes` **从不抛**：不是安全正整数的取值在 `buildFoldedFacts` 内部退回默认（默认值不变 = `FOLDED_FACTS_MAX_BYTES` 2048，于是宿主的「输入上限 / 输出预算 / 容器上限」可以同一个来源）。

> **折叠身份与投递时序（issue #567）。** 每一份投递载荷——以及它克隆自的那份 `record.foldedFacts`——现在都带两个身份键（都是纯加法）：`foldId`（**本次折叠输入**的稳定身份）与 `seq`（run 作用域的折叠序号）。`foldId` 就是引擎复用指纹的那个字符串（`src/compact/fold-summary-journal.js` 的 `foldSummaryFingerprint`）：被折消息 + 轮区间 + 恢复提示的规范化 JSON 哈希；摘要器真跑过时还包括续写基底（issue #469）。**一个身份，不是两个**——再对同一输入哈希一层只会与账本自己的键漂开，所以重放同一个折叠输入得到同一个 `foldId`，宿主据此幂等去重，不必再靠时刻、也不必靠「每 worker 从 0 起」的局部计数器（erix-station 的折叠笔记用 `fold-<时刻>-r<round>-s<seq>` 当 key：重放会造重复条目，同秒同轮同 seq 还会撞同一个 key）。`seq` 由引擎给、不让宿主数：run 内严格递增，**每个不同的 `foldId` 一个号**——同一个折叠投递两次拿回首次那个号，于是「同 `foldId` ⇒ 同 `seq`」成立、`seq` 始终可当排序键。续跑时分配器从账本（`foldedFacts.foldId` / `seq`，旧 → 新）灌回：重放同一次折叠保住原来的号，新折叠接在账本最大值之后；#567 之前写的行没有 `seq`，按账本顺序补号。**这一对不是幂等存储**：宿主仍要自己保证「同 `foldId` 只落一条」，且身份只在**同一个引擎版本**内稳定——规范化口径换代会让所有 `foldId` 变化，#469 把续写基底并进指纹时就是如此。
>
> **投递发生在轮记录 append 之前（issue #567，属契约）。** `onFoldSummary` 在替代物定稿处触发，也就是**在** `appendRound` 写下承载 `record.foldedFacts` 的那条轮记录**之前**；用例在钩子里读 store，查不到带这个 `foldId` 的行。于是剩下的半截状态是「注写了、轮记录没有」——刻意选这一侧（两害取轻）：它**可发现、可修复**（宿主去账本里找不到这个 `foldId` 就知道这一折没落账；重折同一输入会重投同一个 `foldId` / `seq`，补写是 update 而不是重复条目）。反过来则会翻成「账本有了、注没写」——对「折叠笔记是唯一折叠索引」的宿主是**静默丢失**；而且会把投递推到一轮跑完之后（可能几分钟），离开 #470 定的投递点。投递仍是 best-effort：钩子抛错/reject 记 `persistence_error{port:"notes", operation:"onFoldSummary", phase:"fold_summary_delivery", fatal:false}`，**不重试、不改写终局**。（引擎同时写 `foldedSummary` 事实行时，那一行在投递**之前**就已落账；只有承载 `foldedFacts` 的轮记录在投递之后。）
>
> **钩子配在哪、三个区间键的作用域是什么、以及 `context.onFoldSummary` 为什么退役（issue #499）。** `onFoldSummary` 配在装配端口策略项（`policy.onFoldSummary`）或直接入口的顶层选项（`runToolLoop({ onFoldSummary })`）——它**不从 `context` 读**。`context.onFoldSummary` 自 issue #499 起**已退役**：这个键从 `context` 的合法键集合（`CONTEXT_OPTION_NAMES`（`src/assembly-validators.js`））里移除，所以现在与其它宿主元数据键**逐格同形**——装配口路线通过一条 `context_unknown_option` 事件报出，直连路线静默放行，**两条路线都不抛**。选「退役」而不是「抛」是刻意的：`context` 里的键是宿主元数据的形状，不是拼错的摘要旋钮名，抛就是破坏（#493 的口径）。本文档早前的修订版把这个键写成「会被忽略」——那正是本次退役要消掉的那种静默配置：引擎从来没读过它，而白名单里那一条只买到「绿灯 + **零**事件」。同一份载荷还带折叠范围三键（issue #479）：`foldedRoundRange {from,to}` 是**本次**折叠的轮次区间，`foldedThrough` 是**本次折叠之后**的水位线，`foldedRoundCount` 是**run 作用域**的累计已折轮数——刻意不是会话/账本总账：resume 之后它只数这个 run 折过的部分，宿主若需要会话级数字，得自己把此前各 run 收到的计数相加。
>
> **四个上限都是 `context` 旋钮（issue #469，宿主审计 B1）：** `context.summarizerTimeoutMs`（provider 层**单发**超时，默认 `30000`）、`context.summarizerBudgetMs`（策略层**整条步骤死线**，首发与超窗自愈重试共用；**分块路径没有扁平默认**，口径见下面的派生注记）、`context.maxSummarizerInputBytes`（被折窗口的字节上限；`49152` 是**下限**、不是默认值，同见下面注记）、`context.maxPriorSummaryBytes`（续写基底的字节上限，默认 `24576`）；**派生注记（issue #1138 — 这两个默认值现在都是派生值，两种情况下宿主显式给的值都逐字权威）：** 省略 `summarizerBudgetMs` 时分块路径派生为 `max(30000, 块数 × 15000)`——扁平的 `30000` 只够两发，长折叠的第 N 发只能拿到当时剩下的毫秒数然后死掉（`15000` 是在真机实测单发 10–12 s 上留的余量）；**非分块单发路径逐字保持 `30000`**，而显式值（如 `300000`）原样生效——既不被派生值放大，也不被它压低。省略 `maxSummarizerInputBytes` 时派生为 `max(49152, floor(tokenBound / 8) * 4)`：`tokenBound` 是引擎自己从窗口算出的摘要输入 token 上界（`max(1024, floor(budgetTokens) - 2048)`——`1024` 下限在实现里（`src/loop/orchestrator.js`），字节↔token 取 CJK 偏宽那侧的 `4`），并把派生出的**字节上限**以**引擎内部**键 `maxSummarizerInputBytes` 交给内置 fold-llm——它不是宿主旋钮，且只到达内置 `fold-llm`。`tokenBound` 本身**不**交给 `fold-llm`：它只喂给 provider summarizer，否则 fold-llm 会把这数字当**分块 token 上界**，小预算（`tokenBound` `1024`）下算出的 `maxChunkTokens` 紧到一条原子工具事务切不开、折叠以 `fold_chunk_oversized` 抛死（PR #1139 返修）。除数 `8` 把「一次满预算折叠只该切成个位数块」写死成常数（1 Mi 窗口在扁平上限下实测 **49** 发顺序摘要调用，派生后约 **7** 发）；完全没有窗口配置时上限仍是 `49152`，与 #1138 之前逐字相同。两个超时名**刻意不合并**：单发上限与整步骤死线回答的是两个问题。省略即逐字等于今天的值；显式传入的 `summarizerTimeoutMs` 语义是**上限**（与调用方剩余预算取小），否则它会被步骤死线静默盖掉。两条入口路线现在共用同一道闸口、都在启动期校（issue #496）：非安全正整数抛 `TypeError: <key> must be a positive integer`，**未知** `context` 子键抛 `unknown assembly policy context option: "…"` 而不是被静默丢弃（`#331` 的形状）。四个键只对**引擎内置 `fold-llm`** 生效（即不传对象策略时——名字形态已由 #261127-12 删除）；对象形态自带策略时上限归宿主自己。 **`context.maxSummaryTokens` 是第五个旋钮（issue #493，下游 fde-station）：** 它定摘要的输出预算（默认 `1400`；issue #1195 起：已知窗口且宿主没显式给值时改为 `max(1400, 白板上限 + 700)`，其中 `白板上限 = clamp(floor(窗口 × 0.5%), 300, 4000)`；宿主显式给的值逐字权威），并且**同时给那一发的 `maxTokens` 封顶**——摘要调用以前原样继承 run 的 `maxTokens`（实测 32768），模型按 32k 写满、结果再被 1400 剪回，纯白烧。现在两者按 `min(run 的 maxTokens, maxSummaryTokens)` 对齐。**未知 `context` 子键按家族校验，不搞一刀切：** 拼错的摘要旋钮名（`maxPriorSummaryByte`、`summarizeBudgetMs`，判据是**与已知旋钮名的编辑距离 ≤ 2**，不是「含 `summar` 就算」，所以 `summaryStyle` / `summarizerNote` 这类业务键照旧合法）两条路线都抛，其余未知键**当宿主元数据放行**（`src/loop/budget.js` 自己就从 `context` 读 `toolContext` / `expert` / `user` / `session` / `requestId`，文档开头也让宿主把私有元数据放这里）——放行的键在**装配口路线**上通过一条 `context_unknown_option` 事件如实报出（直连路线从不发这条事件，静默放行），不阻断装配。**两条运维注记：** 复用指纹现在包含续写基底，所以**既有账本升级后首次必然 miss 一次**，那次 resume 首折叠会重算一份摘要；以及当**单独一轮就超过**实际生效的输入字节上限时（未被派生放大时即 `49152`），超长单轮**并非**总能被悄悄恢复：缺省分块路径**先**把待折内容按事务切块、**才**把各块交给 provider token 守卫，所以一条**逐块切过之后仍然**切不开的条目——含 `tool_use` 的 opener 自身超界（多消息事务因此整体失败）、没有可文本化正文的块（`image` / 未知块）、或上界小到一个码点（或一个空正文块）都放不下——会在 token 守卫裁任何东西之**前**就以 `fold_chunk_oversized` 抛死（纯文本消息按码点再切；issue #1149 起携带 `tool_result` 的消息也逐块再切，每片都是带 `partRange`、保留 `tool_use_id` / `is_error` 的合法 `tool_result`；见 `src/compact/rolling-fold.js`）。那种情形下 `droppedRounds` 仍为 0，因为一条都没丢——折叠是干脆失败，而不是悄悄裁消息。
>
> **续写基底按账本作用域播（issue #469，宿主裁决 A）：** resume 出来的 run 第一次折叠从**账本**播种，取源与读侧裁剪同一条规则（先 `pickCoveringFoldSummary`，再 `record.foldedFacts`；嵌套 `foldedRoundRange.{from,to}` 与平铺 `{from,to}` 两种形状都收）。优先级是契约：**显式调用参数 > 策略构造参数 > in-run 闭包 > 账本播种**——非 resume、或挑不出覆盖水位线的事实时，行为逐字退回今天。`compactionStats[].foldSummary` 增 `priorSummaryOrigin: "ledger" | "in-run"`（没有基底就不写键，与家族其余键同口径）。复用指纹**包含基底**：resume 后第一次折叠会重算一次而不是无声忽略播进来的基底（有意的取舍：宁可少命中一格，也不无声丢脉络）。
>
> **折叠摘要的形状契约（issue #469，宿主审计 C 片；现行形状自 issue #1195 起）：** 摘要提示词只要三样东西——`标题：`（≤60 字符）、`描述：`（≤500 token，必含四样：改动要点 + 验证结论 + 2–4 个原文里出现过的字面词（同时是后续检索的检索面）+ 不写依赖上下文的指代）、以及末尾的 `白板：` 块（下一版白板的整块全文，≤ 窗口派生的白板上限 `clamp(floor(窗口 × 0.5%), 300, 4000)` token，没有窗口配置时为 `1500`）。**不再要求任何 `## ` 内容小节**：`## 行动` / `## 遗留` / `## 关键词` 已由 issue #1195 裁掉（引擎从来不解析小节——`parseSummarizerMeta` 只切 `标题：` / `描述：` / `白板：`），它们的硬要求改归 `描述：`（必含四样：改动要点 + 验证结论 + 字面词 + 不写依赖上下文的指代）以及白板的 `## 待办`（未完成项 +「已完成项禁止重做」）。issue #1198 也去掉了白板推荐结构里的 `## 事实`，并禁止把细节抄进白板：文件计数、模块清单、常量表、类名列表属于描述、笔记或原文，不属于白板。`## 教训与坑` 更早已删（issue #261128-05）：「踩过的坑」回答的是「现在是什么」，住白板（`runs.board` 的 `## 教训`）——折叠日志是过去时、白板是现在时，两边都写就是让模型维护同一件事的两套不一致描述。`maxSummaryTokens` 因此默认是「已知窗口时 `max(1400, 白板上限 + 700)`（256k → 2010、512k → 3321），没有窗口时 `1400`」；宿主显式传 `context.maxSummaryTokens` 时逐字权威。**若摘要仍然带 `## ` 小节**（宿主自备提示词、旧提示词、或模型自己坚持写），`enforceSummarySize` 照旧**从最低档开始剪且保留标题**（`## 标题` + `[已修剪]` 正文）——`## 遗留` / `## 恢复提示` 与 `## 关键词` 同列第一档，然后 `## 行动`；而**一个内容小节都没有**的摘要（现行默认形状，唯一的 `## ` 抬头是引擎追加的 `## 恢复提示`）改走**整体截断**——按预算保前缀 + `[摘要已整体截断]` 标记——保住描述前缀，而不是让整段正文塌成 `[已修剪]`。**`foldSummary.finishReason` 的值域：** 按 provider 归一后原样透出（`end_turn`、`max_tokens`、`stop_sequence` …）；`max_tokens` 表示摘要本身被模型输出预算截断、**不是完整摘要**。宿主遇到未知值必须按「未知」处理，不得当「正常」。
>
> **摘要调用本身（issue #469 ①②③，erix-station 2026-10-26 裁决）。** 三条边界属于契约、不是可调默认值。**①思考显式关：** 请求同时带 `reasoning_effort: "none"`、`enable_thinking: false`、`chat_template_kwargs: {"thinking": false}`——绝不靠模型默认值（真机只带前者仍产出 584 个 `reasoning_token`）；不接受未知字段的上游可用 `thinkingMode: "inherit"` 退回旧形状。**②30 s 是整条摘要步骤的死线、不是每次尝试的：** 剩余预算按 `timeoutMs` 下发给每一次尝试，所以超窗自愈重试与首发共享同一条 30 s；剩余不足 2 s 就不再重试并记 `budgetExhausted`。**超时永不重试。** **③输入范围固定：** 只喂**被折走的轮次** + **上一份折叠摘要**（续写基底，单独计 24 KB，超了从头部截并标记 `priorSummaryTruncated`）；未折走的活上下文一概不喂（那是重复付费，而且会诱导摘要去复述模型仍看得见的东西）。被折窗口本身以**字节**为上限（那个上限的**下限**是 48 KB；宿主没配 `maxSummarizerInputBytes` 时实际上限按窗口派生，见上一段的四旋钮派生注记），按**整轮**从旧到新截，绝不截断单轮中部；另有一层由 `budgetTokens` 同源推出的 **token 护栏**作为模型窗口的最后一道防线，它**可能**丢单条最旧消息，所以「48 KB 那顶帽子」不能读成「轮永远不会被切开」。注意缺省分块路径的先后顺序：**先**按事务边界切块（块内再按上面的口径逐块 / 逐码点细分）、**后**才跑 token 守卫，一条逐块切过之后仍然切不开的事务（`tool_use` opener 自身超界、不可文本化的块、上界小到装不下一个码点）会在切块这一步就以 `fold_chunk_oversized` 失败，根本到不了守卫。两层都留省略注。
| `foldedPayloadMeta` | 展示 / 取证 | **仍在写（issue #1281）。** `{ messages, bytes, capBytes, droppedMessages, droppedBytes, dedupedMessages, dedupedBytes }`——本次折叠的有界归档实际携带/夹断了多少。咨询性字段；可渲染为“归档已夹断”的标注。`rejectedByHost` **永不再置位**（issue #1281 删了 #460 的「宿主拒收时剥归档重试」兜底：归档停写后轮记录不会再因归档尺寸被拒）。 |
| `navigationRecord` | 展示 | 有界归档指针 `{ roundFrom, roundTo, artifacts[], truncated? }`，指向被恢复的工具输出。渲染为导航链接/指针，绝不作为消息内容。 |
| `messages` | 模型 | 精确的模型上下文切片，含 `tool_use`/`tool_result` 块与折叠占位符。不要裸渲染；投影从中提取可展示文本与工具调用摘要。issue #335 起，投影里 assistant 条目的**正文正本也以这里为准**（消息一成型就落盘）；`response.content` 只是老账本与宿主手写行的回退。 |
| `messages[].meta` | 模型 / 引擎 | 保留该对象及未知键。`meta.source` 是引擎保留标记，投影分类与 judge 可见性依赖它；不得复用它承载宿主自己的来源信息。 |
| `response` | 模型 | 完整的 provider 响应内容（`text`、`reasoning`、`tool_use` 块）、`stopReason`、`usage`。投影展示的正文与块取自 `messages`，不再取自这里；只有 `stopReason`/`usage` 会被抄进投影的 `meta`。其块形状是模型面向的，可能变化。**它的 `usage` 只含本轮最后一发响应**——本轮的完整逐轮账是同级键 `record.usage`（见「用量分账：逐轮账 vs 引擎开销（issue #438）」）。 |
| `sentRequestParams` | 模型 / 取证 | **纯加法（issue #785 P1）。**本轮 reasoning 相关参数**实际写进请求体**的值：`{ reasoningEffort: { hostValue, sentValue, source, translated? } }`——`hostValue` 是宿主给的值（**取在 payload 翻译之前**），`sentValue` 是真正发出进程的值（GLM `none → low`，ADR-017；两者可以不同，谁也不顶替谁），`source` 是供值通道（`request` / `slotDefault` / `providerOptions` / `extraBody`）。可以当诊断小标题渲染，绝不当模型正文渲染。**没事实就没键**：没有 reasoning 相关键的轮不带这格，而且**只有本包自带的 OpenAI provider 会交**：宿主自建 provider 交不出（引擎看不见它的 wire body）——缺席要读成*未观测*，不是*没发*。见「`reasoning_effort` 是 provider 自由字符串，它外面四层各自独立（issue #785 P1）」。 |
| `l0facts`、`runState`、`runStateMeta`、`compactionStats`、`judge`、`wrapup`、`dedupKey`、`roundKey` | 模型 / 引擎内部 | 给 governor、resume、诊断用的事实。**`toolOutputs` 已删（issue #1266，P9）：** 超限工具结果只留开头片段 + 引擎桩，账本里没有全文可回读（旧账本可能仍带着个键，但没人读它）。**`l0facts` 已停写（issue #1281）：** 新轮记录不带它；它是 `extractL0Facts(roundMessages)`，从本轮消息即可重算，续跑用共享 `errorSeen` map 重放该提取器（与写入侧同一算法）重建 governor 的累计错误态。仍带 `l0facts` 的旧记录续跑时照旧优先逐字采用。只有 `judge`/`wrapup`/`summary`/`stopReason`/`usage`/`toolUses`/`dedupKey` 被拷进投影的 `meta` 供可选标注；其余不属于展示表面。**`runState` 是按能力保留的恢复载体（#843）：** 除非 `saveRunState` 与 `loadRunState` 都可调用，否则轮记录会保留副本；只有独立通道能闭合读写时才省掉每轮副本。缺少任一方法的 store 会保留副本，独立 state 缺席时可从最新 record 回退；两方法齐备的 store 依赖独立 state，加载结果缺席时没有新轮记录副本可回退，已存在但无效时也不回退。**`runStateMeta`** `{ bytes, capBytes, truncated }` 是本轮刷新的 run-state 快照体积观测，与存储通道无关；它不表示外层轮记录或独立状态文件的字节数。两方法齐备的 store 上，该键可能与**没有** `runState` 兄弟键的记录同时出现；逐轮体积增长已转移到独立 state 通道。`bytes` 使用夹断同一把尺 `Buffer.byteLength(JSON.stringify(copy), "utf8")`，`capBytes` 来自 `RUN_STATE_MAX_SERIALIZED_BYTES`，`truncated` 是超上限或快照带 `bounds.truncated`（夹断后的快照也可能低于上限；实测 64,893 B / 65,536 B）。无可测状态就不写键；缺席表示未知，不是 `truncated: false`。引擎不读取该元数据，也不影响 resume 或停门；账本节省来自省掉重复的 `runState` 副本。 |

### 稳定性承诺

**投影输出形状就是宿主可长期依赖的契约表面**：`key`、`role`、`text`、`blocks`、
`toolCalls`（包括每个工具调用的 `key`）、`reasoning`、`folded`、`round`、`ts`、`meta`。
`RoundRecord` 内部细节不是。只要投影继续
产出相同形状，`messages`/`response`/`foldedPayload`/`runState` 内部的字段名、嵌套与块形
状可在次版本间变化。投影条目与 `meta` 的增量追加是非破坏性的；宿主必须忽略未知的
`meta` 键，不得对键顺序做断言。投影形状的破坏性变更遵循常规版本化迁移策略，并在升级
指南中公告。

`blocks` 是透传的块数组，供需要更丰富渲染（代码块、图片、结构化工具输入）的宿主使用。
只展示纯文本的宿主应改用 `text` 与 `reasoning`。

### 折叠轮次

折叠轮次始终以**摘要加区间**渲染，绝不渲染原始负载：

- 投影会在该轮自身内容之前发出一条 `role: "system"`、`folded: true` 的轮次。当记录携带
  带标记的折叠摘要时其 `text` 就是该摘要（恢复后的种子记录把摘要块留在头部任务消息里，
  投影会把它从用户气泡里拆出）；否则是 `foldedRoundRange`、`summary` 与
  `navigationRecord` 产物计数的有界组合。
- `meta.foldedRoundRange`、`meta.navigationRecord`、`meta.foldedPayloadMessages` 为宿主
  的折叠段 UI 提供信息（“此段已折叠，摘要如下”，外加归档链接）。
- 宿主不得在聊天流中渲染 `foldedPayload` 内容。它是被折叠掉的原始材料——只有**旧**记录还带着它
  （新轮记录不再写，见下面的停写说明），恢复与锚定也从不读它；展示它会破坏折叠，把模型已看不到的
  负载重新塞回来。
- **归档已停写（issue #1281，store v2 D8）。** 轮记录不再带咨询性的 `foldedPayload` 副本，所以
  一条记录不会再**因归档**而超限——#460 的「宿主拒收时剥归档重试」兜底（剥 `foldedPayload`、重试一次、
  置 `foldedPayloadMeta.rejectedByHost: true`）因此退役：无从可剥，`rejectedByHost` 不再置位。因**其它**
  原因导致的轮记录写失败就是真正的存储故障，与其他账本写同口径传播（`persist` 已自带退避重试）。宿主
  不得把「归档缺失」当成数据丢失：被折原文已在各自消息行里、被 `load()` 折回，且 `foldedRoundRange`
  与 `navigationRecord` 仍是有界指针；被折轮 verbatim 从 `recall_read` / `messages` 通道取。

### 推理文本

`reasoning` 携带该轮的推理文本（规范 `reasoning` 块，外加 provider 归一化的
`thinking`/`reasoning_content` 形状），**从不**合并进 `text`。建议默认用折叠/可展开块
展示，因为它长且噪，并与答案保持视觉区分。宿主在向模型回放历史时，不得在自己的存储
中静默丢弃推理——推理回放是模型侧契约（见 thinking 模式要求），与本展示字段无关。自
issue #407 起，流式一侧也会把 `delta.reasoning`（字符串或 `{ content: "…" }` 两种形状）与
`delta.reasoning_text` 折进同一个规范 `reasoning` 块，于是中继用哪个名字不再决定这个字段里有没有
东西：名字跟着**请求体**走，而不是跟着模型走（`streamReasoningText`（`src/providers/openai.js`））。
还有一处不对称没关掉——`reasoning_text` 在非流式路径上仍不被识别。

### 合成消息

运行时注入的消息对模型可见但非用户撰写。投影保留其底层 role（通常是 `user`，有时是
`system`）并加标签：

- 每个非用户撰写轮次都带 `meta.synthetic: true`；真实用户与 assistant 轮带
  `meta.synthetic: false`。
- transcript 带标记时 `meta.source` 标明注入方：`judge-control`（引擎自写的控制文本：
  round-judge 方向提示与续跑催促、extend / extend+redirect 续跑文本、`finalGuard` 的
  `revise` 消息、强制收尾指令，以及 blocked 拦截路径写进快照的方向提示——issue #323）、
  `audit-intercept`（重复命令拦截文本）、`system`、`fold-summary`（折叠横幅）、
  `wrapup`，或 `textPreview`（assistant 轮的旧版预览兜底）。
- `judge-control` 消息仍留在模型可见的会话里（主模型必须仍能看到它们）；它们只被排除在
  judge 自己的输入之外，排除点是评审模块里的会话渲染 `renderConversation`（与上文
  `judge-control` 排除说明同一模块）。宿主不得以该排除为由把它们从 transcript 或上下文里
  删掉。
- `message.meta.source` 是引擎保留字段：投影把**任何非空字符串**值判为 synthetic。宿主不得
  在其中存放普通来源信息，否则真实消息也会被误分类。
- 只有投影通过匹配已配置的文本前缀来判断合成消息时，才会添加
  `meta.sourceInferred: true`。它是增量 `meta` 字段（宿主须忽略未知 `meta` 键），UI 可选展示
  “此条分类来自启发式”；它不是有损 store 检测标记。由 `message.meta.source` 提供分类时，
  以及仅因 `role: "system"` 而判为合成时，均不会添加该字段。
- 轮级判定在存在时出现在 `meta.judge` 与 `meta.wrapup`，宿主无需解析散文就能标注一轮。

宿主应区分地渲染合成轮（徽标、淡化样式）或折叠它们，但不得从声称镜像 transcript 的视图
中丢弃它们。

### 反模式

不要把第二张有损消息表当作模型上下文的真相源。只存 `{ role, text }` 的 UI 表无法往返
工具调用、推理与折叠状态；它一旦出现，宿主就被迫向模型重新注入历史，而 thinking 模式
provider 会拒收纯文本的 assistant 历史。受支持的模式是单 store：transcript 保持模型
上下文，每个 UI 视图都通过 `projectTranscriptForDisplay` 从它派生（与 #91、#135 同一
主题）。宿主特有锚点（session id、序号、附件、run 归属）可以存在 transcript 旁边，但
消息内容不得在那里重复一份。

## 运行状态

引擎构建确定性的运行状态，并能在上下文折叠时注入其有界渲染。它会替换既有的单个 run-state
块而不是追加重复块，当前状态不再单独持久化（issue #1261）。
确定性部分只包含引擎已知事实：预算、工具调用次数与失败次数、已写文件路径、注入的 todo
状态、折叠/导航计数、终止原因，以及工具/checkpoint/未存上（`unpersisted`）计数。
当前终止原因使用与 loop 相同的取值，包括 `end_turn`、`no_tool`、`stall`、
`max_rounds_cap`、`judge_done`、`continuation_exhausted`、
`final_guard_unverified`、`aborted`、`failed`。

`todoStateProvider` 是可选的宿主 todo 状态回调。`semanticStateProvider` 是可选的宿主回调，
提供有界语义文本与版本。版本不匹配会把语义部分标为 `stale`；语义数据是增量，不能覆盖
确定性事实。引擎不调用模型来获取语义状态。
**semantic 段什么时候刷新（issue #479，属契约）：** `refreshRunState` 的调用口径是
`{ semantic: persistInject || requestInject, inject: persistInject }`，即 `semanticStateProvider` **只在**
引擎即将把 run-state 注入下一份请求时（低预算注入或请求式注入）才被调用。因此「发生了折叠、但当轮没有触发
注入」是**预期**形态：注照样落账、进会话目录，但不会在**同一轮**重新进入模型可见上文，要等下一次普通注入。
宿主可以把这个边界写进自己的文档——它是行为，不是意外。

持久化对象受 `RUN_STATE_MAX_SERIALIZED_BYTES`（`64 * 1024`）约束。渲染的提示块受
`RUN_STATE_MAX_CHARS`（`1600`）约束。run-state 辅助函数还把工具条目限制为 128、文件条目
128、todo 条目 64、普通受限的 name/path/id/status 字段 120 字符、语义源文本 1200 字符
（多行：保留换行，每条目录条目单独成行，最多 16 行，行数被裁剪时显式报告
`... (semantic lines truncated: N more)`）。条目或序列化状态被裁剪时，`bounds.truncated`
与相应的省略计数是显式的；渲染块在触到 1600 字符上限时使用 `[run state truncated]`。
语义文本自身的字符级裁剪由持久化的 `semantic.truncated` 标志表达，不内联渲染。
闭合标记 `[/run state]` 在渲染之后恒被追加，因此截断时依然存活——旧块会被原地替换，
而不会在上下文中累积出第二份。

`deterministic.compactionStats` 是一份**窗口**而不是全量历史：只留最后 32 条，以便 state
文件体积有界。自 issue #315 起文件自己会说这件事——`deterministic.compactionStatsWindow`
（`{ limit, dropped, total }`）记录窗口大小、被丢弃的条数与本次 run 实际产出的条数，
宿主不必读引擎源码就能知道手里这份是全量还是尾巴。`total > limit`（等价于 `dropped > 0`）
即说明这份是尾巴；run 返回值上的 `compactionStats` 仍是全量。字段只在本次 run 至少产出
一条统计（`total > 0`）时出现；一条都没有时没有可截断的东西，缺席不是歧义。
`bounds.truncated` 覆盖的是体积驱动的裁剪（工具/文件/todo 条目与序列化超限），不含这个
定长窗口，请读窗口字段。旧版本落盘的 state 没有 `compactionStatsWindow`，仍照旧可读。

未知 schema 或不完整的持久化状态不会被静默当作有效默认值。恢复时它表现为
`runState.stateAvailability.status = "state_unavailable"`（例如 `unknown_schema` 或
`missing_fields`）。损坏的 file-store JSON 状态同样报告为不可用，而不是被恢复。完全不存
在的持久化状态是正常的，不等同于“存在但无效”。
`stateAvailability` 是本次 resume 的诊断观测结果，会随 state 保留用于诊断，但不会仅因该标记
而拒绝下一次 resume 时结构仍然有效的 state。

写侧与读侧对损坏状态同口径（issue #1233）：旧的 state 文件解析不出来时，
把它隔离成 `<runId>.state.json.corrupt.<ts>.<uuid>`（隔离存档，不原地覆盖），新快照按空对象合并后
照常落盘——坏快照不再把 run 永久卡在 `persistence_failed`。旧值既然读不出，两条一次性
成本闸（`deterministic.guardExtension`、`deterministic.contextWindowRecovery`）按「已用过」
落盘：坏档不会静默重发一份补跑额度。该行为只认解析失败：文件不在场仍是普通的空对象
合并，其它 I/O 错误照旧抛。

## 派生（子 run）簿记（issue #617 / #626 / #630）

`createDelegateTool`（`src/tools/delegation/tool.js`）是库的派生子 run 面：`runChild` 由宿主注入
（库绝不 fork / spawn / import `child_process`），库只承担簿记——一个子 run 一条名册记录
（`src/tools/delegation/roster.js`）、并发租约、完成通知去重。这个面上有七条是**契约**而不是示例细节，
读错任何一条都会装配出错的编排器。

* **并发配额是跨进程原子的，崩溃持有者的槽会被回收。** 配额是租约目录里一组**固定槽位文件**，抢一格就是
  一次**排他发布**——整份租约先写进同目录的临时文件，再发布到槽位名（见下面「回收的边界」一节，issue #652）
  ——「先数一遍租约再建一个」那套没了，所以两个进程抢最后一格不可能再双双成功
  （issue #630 S3 之前会，池子就这样静默超发）。要的那一格已经被人占着时，库读那个持有者，只有在能证明
  它已经不在时才回收：租约里带 pid 时由你给的 `isProcessAlive` 谓词裁定（谓词说活就永不夺走，租约多老都
  一样），只有**没给谓词**（或租约里没有 pid）时才退回年龄阈值——缺省 30 分钟，是**兜底**判据而不是
  权威判据，所以子 run 自己的时间预算应当明显低于它。回收会再读一次那一格，只 unlink 它判定已死的那个
  确切持有者，所以这期间换过人的格子原样不动；`release` 同样严格，只有格里记的身份就是调用方时才删。
  旧版本写的锁文件（一个子一份，以子命名）不再计入配额，也永不被删——它们本来就是短命文件，留着无害。
  这里**没有守护进程、没有定时器**：只有在某个进程抢不到格子的那条路径上才会发生回收。
* **一个进程不能把一个自己证明不了「已死」的活子写成死的。** 子 run 的名册记录会走
  `queued` → `running` → 终态，而 `running` 是在库调你那个子 run 函数**之前**写的，所以「还在排队」与
  「真的在干活」在名册上分得开。陈旧重算（`reconcile`）对「那个进程还活着吗」只有一个真相来源：你交给
  工厂的端口 `isProcessAlive(pid) => boolean`。一条不属于本进程、且谓词说 pid 还活着的活态记录会被
  列进 `foreignOwned`，而记录**逐字节不动**；谓词说死的记录才变 `interrupted`，且 `endedAt` 取那条记录
  自己的 `updatedAt`（最后一次已知时间），**不是**探到的那一刻。**不提供谓词时库拒绝做任何判定**：带 pid
  的活态记录进单独的 `unverified` 桶（每条点名子 run、它的 pid 与 `updatedAt`），盘上原样不动。这是
  **刻意的取舍**而不是遗漏——不接这个端口，宿主就**拿不到陈旧清理**，因为替别的进程的活子发明一个死亡
  是更糟的失败。名册目录缺省就是共享的（CLI 用 `~/.erix/delegation/`），所以同一个宿主的两个并发会话
  经常走到这条路，不只是长驻守护进程才会遇到。
* **`action: "result"` 带回子 run 的终稿。** 终态那一次名册写会存 `resultText`（子的终稿）、
  `resultTruncated`（只有真被截断时才存在且为 `true`）与 `errorMessage`（子的错误，只在子抛错时写），
  并且与终态 `state` 是**同一次原子写**——没有事后补写第二遍，所以父在状态刚转终态时读记录，
  绝不会读到半截答案。`result` 返回名册的终态字段（`ok` / 子 run 身份 / `state` / `endedAt` /
  `termination` / `verification`）再加 `text`，其中 `text` 上限 **4000 字符**（被截断时带
  `truncated: true`）、`error` 上限 **1000**。后台起子的宿主因此读到的是答案本身，而不是拿 `tail` 去猜。
  **issue #682 再加一个 opaque 字段：** 宿主的 `runChild` 返回 `budgetSource`
  （`flag` / `config` / `derived` / `disabled`）时，同一次终态写会把它落盘，`result` 也把它交回去——
  于是「子为什么按与父不同的预算折叠」在名册上读得到，不用重新从配置推一遍。
* **`runChild` 知道这次调用是不是后台的——库只把事实透出去（issue #1221）。** 模型填了
  `background: true` 时，交给宿主 `runChild` 的 request 就带 `background: true`；前台调用时**该键省略**，
  所以宿主一律按 `request.background === true` 判，不必去猜一个缺省值。边界是刻意划的：**后台子 run 在
  父 abort 时是否跟着取消，归宿主决定**——库只把事实透出去，不替宿主选。名册**不记**这个字段：它是父侧
  这一次调用的属性，不是子 run 的生命周期事实。
* **名册里记录工作目录的那个字段，写的是子 run 实际跑在的目录——前提是宿主说了。** 模型请求里的
  工作目录是请求、不是事实：库不解析相对路径，也不知道你的缺省目录是谁。端口是 `cwdFor`
  （收到模型请求的目录与子 run 身份，返回非空字符串）；提供了它，库就**只解析一次**，并且**同一个值**
  既写记录、又交给 `runChild`，所以「记录一个路径、在另一个目录执行」不可能发生；返回值不是非空字符串
  就是运行期 `TypeError`（在任何租约或记录落盘之前）。不提供就保持旧行为——记录里存模型的原值，
  模型没给时该字段缺省——但那时名册不代表子实际跑在哪，所以想要记录为真的宿主应当总是提供它。
* **形状不对的名册文件一律点名 corrupt，绝不就地修。** 读取校三件事：文件能解析成 JSON 对象、里面的身份
  等于文件名、以及记录自己的形状成立——`state` 是封闭 7 值之一、`updatedAt` 是有限数字。任何一条不满足
  就走既有的 `corrupt` 通道报出来（文件名 + 理由 + 文件名推出来的身份），**不当记录用、不猜、不就地改**。
  写侧本来就有这两条形状校验；issue #630 S2 之前读侧没有，于是一份手改或半写的文件可以被当成「活态子
  run、水位是字符串」读进来。
* **子 run 的工具面是父的子集。** 派生绝不扩权：子工具集在进引擎之前就用父的白名单
  （`filterToolsByAllowlist`，`bin/tools.js`）过滤过，而 `delegate` 本身永不下传（v1 不递归）。
  没有白名单时子照旧拿全量，与以前逐字一致。
* **后台子 run 可以比父进程活得久——库只在宿主指出所有者时才接受这个事实（issue #1227）。**
  后台分支的终态处理（`finishRun`）跑在**派发它的那个进程**里。当宿主的父进程先退出、子 run 在
  别处继续跑（每 run 一个的短命 worker 在父 run 结束时退出，子由长寿的监管进程持有）时，终态记录
  永远没人写：名册停在 `running`、之后的 `reconcile` 读到已死的父 pid 而写成 `interrupted`、租约槽
  被按 pid 回收而配额超发、`cancel` 也摸不到子。四个**加法**端口把生命周期交给宿主——不传任何一个时
  行为逐字节不变：
  * `recordChildTerminal({ rosterDir, leaseDir?, maxConcurrent?, clock?, runId, outcome,
    notifyParent?, collected?, createIfMissing? })`——从 `erix-agent/tools` 导出，不依赖任何工具实例
    闭包，所以**任何看得见同一名册与租约目录的进程都能上报子的终态**。它是终态的**唯一**写路径
    （`finishRun` 也调它）。记录已是终态 ⇒ 返回 `{ ok: true, record, alreadyTerminal: true }` 且一个字节
    不动（不写、不还租约、不发通知）；记录不存在 ⇒ 返回 `{ ok: false, reason: "not_found", runId }`，
    除非 `createIfMissing: true`（进程内的 `finishRun` 传它，恢复旧行为：宿主在 run 中途删了记录文件
    时重建终态并还槽）。多进程同报时是**末写者胜、不是 CAS**——`writeRecord` 原子但不带条件；
    写完回读那一步把**通知**收敛成至多一次。
  * `detachedBackground: true`——`background: true` 时库不挂终态处理（只挂一个吞掉的 catch，子 promise
    最终 reject 也不会变成 unhandled rejection）、不把子放进 `owned`、立刻返回 `{ ok: true, runId,
    state: "running", background: true, detached: true }`，并把租约留在盘上等 `recordChildTerminal` 还。
    前台调用不受影响。
  * `isRunAlive({ runId, pid? }) => boolean`——宿主自己回答「这个子还活着吗」，**优先于
    `isProcessAlive(pid)`**（记录里的 pid 是派发它的父进程的，父可能早已不在而子还在跑）。透传进
    `reconcile`（`true` ⇒ 记录不动、进 `foreignOwned`；`false` ⇒ 直接 `interrupted`、不再探 pid；抛错或
    非布尔 ⇒ `unverified`、记录不动）与 `acquire`/`sweep`（`true` ⇒ 保留槽位；`false` ⇒ 回收，理由
    `"run-dead"`；抛错或非布尔 ⇒ 保留）。
  * `cancelChild({ runId })`——`cancel` 遇到不在本进程 `owned` 表里的 runId 时转交宿主；抛错变成
    `{ ok: false, reason: "cancel_failed", error }`，没给这个端口就还是旧的 `not_owned`。

### 回收的边界：corrupt 通道与双回收者窗口

上面那条配额性质到「槽会被回收」为止。**回收能走多远同样是契约**，因为把它读得比实际更强的宿主
会装配出错的重试策略。本小节细化的是上面第一条，不是第七条；而它恰好是宿主最容易读过头的一段。
以下每一条都是 `src/tools/delegation/capacity.js` 今天的实际行为。

* **读不出持有者的槽一律点名 corrupt：它不算已知 holder，但它仍然占着槽。** 读取侧（`parseHolder`）
  在四种情况下拒收这份字节——JSON 解析不了、解析出来不是对象、持有者身份字段（`runId` 与 `pid`）或
  `acquiredAt` 缺失或类型不对、
  以及内容里记的 `slot` 与文件名不符；快照侧（`snapshotSlot`）把这种结果报成 `kind: "corrupt"`。
  这样的槽永远不会出现在 `holders` 数组里——库没法给一个读不出身份的占用者点名——但它**也不是空的**：
  在它还年轻的时候拿不到新租约（只是这一格，不是整个池子），所以它完全可以就是 `acquire` 返回
  `capacity_full` 的原因——只有一格的池子里那一格是年轻的 corrupt 文件时，就会以空 `holders` 失败——
  而那次返回值会把它单独列进 `corrupt` 数组（每条带文件名、槽位号与理由），让这次阻断不静默。
  `list` 也把它放在自己的 `corrupt` 数组里，从不计成租约。请把这个数组读成「被一个我认不出的东西
  占着」——不要读成「空着」，更不要读成「可以删」。
* **corrupt 槽只在 acquire 路径上被回收，而且只按文件系统自己的 mtime 判。** 存活谓词在这里帮不上忙：
  corrupt 槽里没有 pid 可问，剩下的只有年龄兜底——`judgeCorruptReclaimable` 拿 `Date.now()` 去比这一格
  自己的 `mtimeMs`（你传进来的 `now` 描述的是宿主租约时钟，对一个内容都读不出的文件没有说话权），阈值
  就是同一个 `maxAgeMs`（缺省 30 分钟）。显式 `sweep` 永不删它：只把它点名进 `corrupt`、计进 `kept`，
  然后走开——`sweep` 收的是它能证明已死或已超龄的**可读**持有者，并且跳过你列为自有
  （`ownedRunIds`）的那些 run。`release` 也删不掉 corrupt 槽：它只删「格里记的身份就是调用方」的槽，
  而 corrupt 槽没有身份。
* **已知的残余窗口：两个回收者同时判定同一个死持有者。** 回收是「读 → 判定 → 再读一次（同一 inode、
  同一字节）→ `unlink` → 再独占创建」，所以目标永远是那个被读了两遍的持有者。**没有闭合**的是第二次读
  与 `unlink` 之间的那几微秒：要落进去，必须两个进程在同一时刻对同一格判定同一个死持有者，而 Node 核心
  既没有 `flock` 也没有条件 unlink。后果是有界且已知的。最简单的交错里，两次 unlink 打中的都是它们各自
  确认过的那个持有者；之后第一个独占创建抢到这一格，输的那个看到 `EEXIST` 就**退让去看下一格，不重试
  本格**。代价更大的形状是 unlink → 创建 → unlink 这个交错：第二次 unlink 会删掉赢家刚写好的槽文件，
  而它自己的创建随即成功，于是**两个进程都认为自己持有同一格，而盘上只有一份文件**——`list` 会少计
  一个租约（活着的子是两个、看得见的租约是一条），直到其中一方还租约为止；那个看不见的持有者自己调
  `release` 时找不到记着它身份的槽，会答 `released: false` 而不抛错。这里不就地修、也不抛错，所以
  **这不是宿主该拿来分支的错误信号**，而是一条有界的超发风险：不要只凭 `list` 推活集，也不要在抢不到
  格时死循环重试。
  **这个窗口没有确定性并发用例覆盖。** 它是从系统调用的先后顺序推出来的、在这里作为有界风险报出来的，
  不是用例钉住的：测试里没有任何东西会强迫两个进程在同一瞬间对同一格判定同一个死持有者。**被确定性钉住**
  的是单回收者路径与下面那条排他发布（issue #652）。请把这个缺口读成缺口，不要读成保证。
* **任何观察者都不会看到半写的槽（issue #652）。** 占一格是两步，而槽位名要到第二步才存在：`writeTempSlot`
  把**整份**租约字节写进同目录的临时文件（`slot-<i>.lock.tmp-<pid>-<seq>-<rand>`，`wx` 创建、一次写完、
  `fsync`），然后 `publishSlot` 用 **`link(2)`** 把它发布到槽位名上、再 `unlink` 临时名。所以并发读取方
  要么**看不到这个名字**、要么看到**完整**的租约——绝不会看到空文件或半截内容，而那正是 #652 之前
  「先独占创建、再写内容」的顺序可能让它看到的。`link` 不是 `rename`：目标名已存在时它答 `EEXIST`，所以
  「这一格空着吗」与「这一格归我了吗」仍是**同一次系统调用**（POSIX `link()` 的 `EEXIST` 条款；Linux 在
  同一个文件系统内把目标名检查与目录项建立做成一个原子操作，而临时文件就在同目录 ⇒ 不会有 `EXDEV`）。
  普通 `rename` 会默默替换另一个持有者刚发布的槽——那等于把互斥作废——所以它**不是**本库用的原语。
* **发布时没抢到不是错误，而且什么都不会留下。** 发布返回 `EEXIST` 意味着这一格在这期间被别人拿走了：
  临时文件被删掉，`acquire` 按**完全一样的旧规则**去看下一格（全部被占才 `capacity_full`，并点名持有者）。
  其它任何失败也先删临时文件再抛。失败的发布不会留下临时文件，所以输家永远不会留下一份能让后来的读取方
  误认成别的东西的文件。
* **崩溃的发布者留下的是垃圾、绝不是槽位，而垃圾会被收掉。** 进程死在「临时文件写完、还没发布」之间，
  会留下一份 `slot-<i>.lock.tmp-…`。它**不是**槽位：只有 `slot-<i>.lock` 是槽位名，所以 `list` / `acquire` /
  `release` / `sweep` 都不会把它当持有者，它也永远不占配额。两条兜底路径收它，而且**只删比 `maxAgeMs` 老**
  的临时文件（按文件系统自己的 mtime 判——比它年轻的可能是另一个进程正在发布的那一份，一个字节都不动）：
  `acquire` 在每次调用开头静默做（`reclaimStaleTemps`），`sweep` 显式做，并把删掉的每个名字报进它的
  `temps` 数组。于是 `corrupt` 槽现在只可能来自手改 / 外来文件——本库自己的写路径再也造不出一个——一条瞬时
  的 `corrupt` 记录也不再是「一个正在抢占的健康持有者」的迹象。

## erix_run 终局面：分层削减与 notes 计数（issue #313）

引擎早就是逐轮报分层压缩的：每条 `compactionStats` 条目都带一个 `layers` 映射，键是
`COMPACTION_LAYER_IDS`（`src/compact/pipeline.js`）从 `COMPACTION_PIPELINE` 派生出来的真实层 id，
由循环里各观测点调 `observeCompactionLayer`（`src/compact/pipeline.js`）写入，再由
`createCompactionStat`（`src/compact/pipeline.js`）归一。而 `erix_run` 这层宿主扩展过去会把整张表
摺成三个数就丢弃，于是某条 `ttl` 层折叠 69 次、省下 650,581 tok 的 run 仍然只打出一个
`compaction=0/1`，被读成「压缩没生效」。现在 `buildDiagnostics`
（`examples/pi-extension/erix-run-core.js`）把分层与 notes 计数都留在终局面上。**只做增量**：
`compacted` 与 `foldedRounds` 的含义与取值一律不动，`diagnostics.compaction.events` /
`.compactedRounds` / `.foldedRounds` 与本小节存在之前逐字相同。

| 终局面字段 | 真来源 | 含义 |
| --- | --- | --- |
| `diagnostics.compaction.events` / `.compactedRounds` / `.foldedRounds` | `compactionStats` 数组 | 自 #313 之前未变。文本里的 `compaction=<compactedRounds>/<events>` **不是**「压缩没生效」 |
| `diagnostics.compaction.layers.roundsObserved` | 带 `layers` 字段的条目数 | 真正被评过分层轮数；为 `0` 时文本渲染 `unknown`，而不是报成「什也没省」 |
| `diagnostics.compaction.layers.tokensBeforePeak` | 这些条目里 `tokensBefore` 的最大值 | 本次 run 达到过的最大压缩前上下文 |
| `diagnostics.compaction.layers.byLayerId.<id>` | `summarizeCompactionLayers`（`examples/pi-extension/erix-run-core.js`）逐条累加 `layers.<id>` | **引擎声明的每个层 id** 的 `{triggered, tokensSaved}`；本层不自创、不改名 |
| `diagnostics.compaction.layers.roles[]` | `COMPACTION_LAYER_ROLES`（`examples/pi-extension/erix-run-core.js`） | 文本里分开命名的四个归组：`wholeRoundFold`（`slidingWindow`+`foldStatistical`+`foldLlm`）、`ttlResultFold`（`ttl`）、`outputClamp`（`enforceSize`）、`foldFidelity`（`anchors`） |
| `diagnostics.compaction.layers.unattributed[]` | 数据里出现、但没有任何归组点名的层 id | 前向兼容兼Rail：引擎以后新增的层一会被渲染出来，不会被归组表吞掉 |
| `diagnostics.notes.writes` / `.reads` / `.byName` / `.unclassified` | `countNoteToolEvent`（`examples/pi-extension/erix-run-core.js`）数 `onEvent` 收到的 `tool_use` 事件 | 写 = `note_take` / `note_forget`（两者都动 store），读 = `note_read` / `note_list`；认不出的 `note_*` 名字只进 `byName` / `unclassified`，绝不并进这两个数 |
| `diagnostics.notes.source` | `NOTE_COUNT_SOURCE`（`examples/pi-extension/erix-run-core.js`） | 恒为 `onEvent:tool_use`：计数是事件流的读数，不是从别的字段推出来的 |
| `diagnostics.modelMetadataMissingEvents.count` | `onEvent` 收到的 `model_metadata_missing` 事件 | 事件数。既有的 `modelMetadataMissing` 标志含义与取值不变 |
| `diagnostics.notes.observed` / `diagnostics.modelMetadataMissingEvents.observed` | 是否真的进入了内层循环 | `false` ⇒ 文本渲染 `unknown`：装配期就失败的 run 一个事件也没产生，「没事件」不等于「没调用」 |

| `diagnostics.compaction.layers.source` / `.truncationNote` / `.compactionStatsWindow` | `COMPACTION_STATS_SOURCE` / `COMPACTION_STATS_TRUNCATION_NOTE`（`examples/pi-extension/erix-run-core.js`）；窗口账从 `<runId>.state.json` 读（`readRunStateFile`） | 汇总读的是**哪一份** `compactionStats`：run 返回值（或抛错载荷）上那份**全量**。而 `<runId>.state.json` 里那份要经 `normalizeCompactionStats(value, limit)`（`src/compact/pipeline.js`）截尾（调用点 `createDeterministicRunState`（`src/run-state.js`）），即 `value.slice(-limit)` 只留最后 `limit` 条 —— 长 run 去那个文件数削减账会静默少算。自 issue #315 起文件把那个窗口自报为 `deterministic.compactionStatsWindow`（`{ limit, dropped, total }`）；自 issue #373 起 `truncationNote` **念的就是这几个数字**（`layers.compactionStatsWindow` 同时给出结构化形状），文件里没有这个字段（老档）时明说「条数不可当压缩次数用」 |

`formatCompactionLayerSummary`（`examples/pi-extension/erix-run-core.js`）把四个归组逐行渲染，
上面那个事故 run 现在读起来是：

```text
[diagnostics] model=… compaction=0/2（=compactedRounds/events，不等于「压缩没生效」） … model_metadata_missing=YES events=1
  ↳ 整轮折叠（slidingWindow+foldStatistical+foldLlm）=0 次/0 tok
  ↳ 逐条TTL削减（ttl）=69 次/650581 tok
  ↳ 输出钳制（enforceSize）=0 次/0 tok
  ↳ 折叠锚点（anchors）=0 次/0 tok
  ↳ 分层观测=2 条评估条目，tokensBefore 峰值 130000
  ↳ 来源 runResult.compactionStats（全量）；若改读 state.json：该文件自报 deterministic.compactionStatsWindow：limit=32、dropped=0、total=2——没有丢条目，这份窗口就是全量
  ↳ notes 写=2/读=2 ｜ note_take=2 note_read=1 note_list=1 ｜ 来源 onEvent:tool_use
```

宿主读取约束：

- 分层收益只从 `layers.byLayerId` / `layers.roles` 读，**不要**拿 `compacted` /
  `compactedRounds` 当结论：`foldedRounds = 0` 的 run 完全可能把全部收益都放在 `ttl` 上。
- `unknown` 是「没测到」而不是 `0`：计数源不存在时本层就渲染 `unknown`，绝不拿相邻字段推一个数。
- 不要拿不在 `COMPACTION_LAYER_IDS`（`src/compact/pipeline.js`）里的层名做匹配：上面四个归组
  点名的都是引擎的真 id，新增的层会出现在 `layers.unattributed` 里。
- 终局面会自报数据源（`layers.source`）：请从 run 返回值上读这份账；如果宿主改为重读
  `<runId>.state.json`，它拿到的是一个**最后 32 条**的窗口，不能当成全 run 的削减总量报出去。
  自 issue #315 起那个文件会把窗口自报为 `deterministic.compactionStatsWindow`
  （`{ limit, dropped, total }`，见「运行状态」一节）。

## 契约测试套件（issue #183）

`erix-agent/contract-tests`（即 `./contract-tests` 子路径导出，`test/contract/index.js`）
随包发布十个套件文件、共**十二个**可复用的 `node:test` 注册函数（`execute-tool.js` 里有两个：
现行形状与迁移形状；`notes-store.js` 自 issue #183 起也有两个：通用套件与可选的 CAS
子套件）。每一个的签名都是 `xxxContract(label, factory)`：调用它即注册一批以
会对「被 `test/contract/index.js` 再导出、但 `files` 白名单漏掉」的套件直接失败（在普通的
`toolResultEnvelopeContract`（issue #284 / #285），其次是 `skillsLoaderContract`（issue #197），
再是 `fileToolsContract`（issue #184）：装在已发布的 0.18.0 上的宿主只有九个套件文件、
十一个注册函数，不是十个文件、十二个函数。

**两个数各自数的是什么（实测）**：套件文件 = `test/contract/` 下除 `test/contract/index.js`
之外的 `.js` 文件，共十个（`test/contract/transcript-store.js`、
`test/contract/model-config-provider.js`、`test/contract/execute-tool.js`、
`test/contract/assembly-port.js`、`test/contract/notes-store.js`、
`test/contract/engine-api.js`、`test/contract/termination-payload.js`、
`test/contract/file-tools.js`、`test/contract/skills-loader.js`、
`test/contract/tool-result-envelope.js`）；注册函数 = `test/contract/index.js` 再导出的导出名，
共十二个（`import("erix-agent/contract-tests")` 实测 `Object.keys(...)` 长度 = 12）。两个数都
不含 `test/contract/index.js` 本身，也不含同目录里不进包的 `*.test.js`。

**随包的是那些文件本身、一条一条列出来的**：`package.json` 的 `files` 逐条枚举
`test/contract/*.js`，**不收目录**——所以同一目录下的 `node --test` 套件被刻意留在包外
（`test/contract/boundary-parity.test.js` 就 import 了 `test/helpers/`，永远进不了 tarball）。
实测：`npm pack --dry-run --json` 里 `.test.js` 文件数 = **0**，而上面那些套件文件全部按名字逐个在列。

### 套件能证明什么、不能证明什么（issue #183）

**一个套件断言的是「你安装的那个版本上，上游实现的行为」。** 它的价值是**引擎升级的漂移
哨兵**：当你 bump `erix-agent` 版本时，对着你自己的适配器重跑这些套件，一条变红的断言就
指名了哪个契约动了。它**不是**宿主一致性测试，也替代不了宿主自己的一致性测试：

- 一个套件只钉住上游**真正写过**的那些断言。你的实现游走在上游表面*之外*的语义 —— 无论是
  新增、省略还是重新解释 —— 对它都是不可见的：上游从不触碰的东西，没有任何东西在断言它。
- touwaka 的实证：把它的 transcript store 故意改成上游并不具备的一种语义，随包的套件**照样
  全绿**。套件没有对这个改动提出异议，是因为改动就在它的视野之外。
- 同一个不对称也反向成立：套件全绿，对你的 schema、你的迁移、你的连接管理、你的清理机制
  一无所知。那些属于适配器测试，归你负责（这条规则写在各套件的头部注释里）。
- 所以把它们接成**哨兵，而不是你自己语义的门禁**：每次引擎版本 bump 都跑一遍，把一条变红的
  断言当作一行 changelog 来读；为你自己发明出来的行为另留一套宿主所有的套件。为了让升级变绿
  而弱化一条随包的断言，等于丢掉这个套件携带的唯一信号（0.16.0 升级指南对「保真 + 保序」这一
  对断言说的是同一件事）。
- **放宽也是一个信号。** 一次版本 bump 把原来红的套件变绿，意味着上游放宽了一个承诺
  ——这同样要当 changelog 读，因为它往往就是自家适配器在等的那张许可证。issue #183 就是
  这个形状：`revoke` 现在承诺的是「可观察消失」（墓碑**或**物理删除皆可），last-write-wins
  并发断言从通用 notes 套件移到了文件适配器自己的测试里，比较-交换宿主新增了可选的
  `notesStoreCasContract`。这几条不会让原本就能过的适配器变红，也不会反过来给宿主作保：
  上游不再断言被放宽的那部分，所以那份保证（如果你需要）现在归你自己写测试。
- **收紧是它的镜像（issue #265）。** notes 套件新增 4 条断言，钉的全是端口 typedef
  早已写明、套件却从未碰过的行为：空 `filters.state` 数组与非法 `filters.source` 必须
  抛 `TypeError`；可见的 revoke 墓碑必须带 `revoked_at` 与 `revoke_reason`；`purge` 的
  `scanned` 是 scope 数而非记录数，且 `before` 只能缩小删除窗口。它们的起因就是引擎
  自己的手抄内存适配器被这套套件量红——所以曾静默忽略这些行为的宿主适配器，下次
  升级时会看到**新失败**：那是哨兵在报漂移，不是套件层面凭空新增的承诺——这 4 条
  在 typedef 里早就写着。

**套件里对记录做 `deepEqual` 的地方，那条断言是 JSON 值相等（issue #183 第 6 组）。**
它可测，也有边界，两半都是承诺的一部分：

- **JSON 值的每一个字段都必须回来**，不是白名单子集：上游不认识的字段（`extension`、
  未来的元数据键）也必须原样往返；
- **数组序是值的一部分**：`superseded`、`tags` 与 `current.content` 块必须逐元素同序回来；
- **对象键序不承重**——只有键序不同的两条记录是相等的，宿主可以重序列化；
- **JSON 不可表示的值不在承诺内**：`undefined` 成员、编码器会丢掉的值、`Date`/`BigInt`/`RegExp`
  实例、函数、`NaN`/`Infinity`，以及共享/循环引用。一个值经 JSON 抵达 store，就按 JSON 形态比；
  宿主自留这类值时必须在端口出口投影成 JSON 形态——这正是裁决对宿主自有元数据列（
  `record_version`、`expires_at`）的要求：列留在 schema 里，从公共记录形状里去掉，
  使「进去的形状」就是「出来的形状」。

### 标准用法（issue #183）

把你的实现作为 factory 参数注入；`label` 是生成的每条测试标题的前缀，所以每个适配器用一个
稳定的名字。这些套件只做注册，因此对你自己的测试树跑一次普通的 `node --test` 就会执行它们。
factory 必须**每次调用都交出一个干净的**实现 —— 每个断言组都把它当作一个全新命名空间，且
多个套件会反复进入它：

```js
import { notesStoreCasContract, notesStoreContract, transcriptStoreContract } from "erix-agent/contract-tests";
import { createFileNotesStore, createMemoryNotesStore, createMemoryTranscriptStore } from "erix-agent";

transcriptStoreContract("my-host-store", () => createMemoryTranscriptStore());
// 「每次调用都交出干净的实现」：factory 每调用一次给一个全新命名空间——这里用
// notes 根目录下的全新子目录
notesStoreContract("my-host-store", () => createFileNotesStore({ dir: mkdtempSync(notesDir + "/general-") }));
// 引擎自 issue #265 起自带内存版 NotesStore 适配器：同一个套件、第二个 label 再注册
// 一遍——宿主自家适配器受的就是这把尺
notesStoreContract("my-memory-adapter", () => createMemoryNotesStore());
// 比较-交换型 store 额外注册这个可选子套件：它只要求并发写至多一方失败、胜者可读
notesStoreCasContract("my-host-store", () => createFileNotesStore({ dir: mkdtempSync(notesDir + "/cas-") }));
```

issue #265 之后引擎自己就带两个 NotesStore 适配器——文件版（`createFileNotesStore`）
与内存版（`createMemoryNotesStore`）——两者在仓内都是对着这同一套套件、以不同 label
table-driven 各跑一遍。它们共用**同一份**端口语义实现（`src/store/notes-port.js`，
内部模块、不发公共面）：宿主写第三份适配器，受的是同一把尺，漏了哪条就冒同样的红。

其余六个是同一个形状，只有第二个参数不同：

| 套件 | 第二个参数 | factory 必须交回什么 |
|---|---|---|
| `transcriptStoreContract(label, createStore, options?)` | factory（+ 一个可选声明） | 一个干净的 `TranscriptStore`（必需层 `appendRound`/`load`；run snapshot、run-state、`loadRunStateStatus`、`loadRawRows`、issue #157 探针与 issue #1255 事件通道这些方法按**能力组**可选，issue #739 把这件事变成套件自己会咬：整组缺席 ⇒ 跳过且**逐格记账为跳过**，整组在场 ⇒ 每个守卫格都必须真的跑到断言（并计调用次数），只实现半组 = 契约违规——于是只实现 `appendRound`/`load` 的 store 能整套通过，而把某个内置可选实现删掉会红。`options.optionalCapabilities` = 本实现声明提供的能力组名（内置 memory/file 声明 run-snapshot、run-state、`loadRunStateStatus`、`loadRawRows`，#1255 起加 `events`）；声明了却一格没跑 ⇒ 红。这个保证的两条边界也写在这（守卫自己证不了这两件）：它证明的是「那一格**跑到了**」与「该能力的方法**被调过**」，不证明那格的断言还有语义（一个恒真的 `assert.ok(true)` 配上错实现照样过）；而且套件**不会往你工厂返回的那个对象上写字段**——计数与「写失败」桩都落在套件自己造的壳上，所以 `Object.freeze(createYourStore())` 没问题） |
| `notesStoreContract(label, createStore)` | factory | 一个干净的 `NotesStore`（write/read/list/complete/revoke/purge） |
| `notesStoreCasContract(label, createStore)` | factory | 同一个 `NotesStore`，由比较-交换型宿主**额外**注册（issue #183）：并发那条断言容忍一方被拒，不再要求两写都落盘 |
| `modelConfigProviderContract(label, setup, unknownSlot)` | async setup + **必填的形态声明** | `{ provider, slot, expect: { defaultModel, slotModel, materializedKey } }`；provider 需要一个 `default` 槽加上 `slot`，且 `slot` 的 key 要能经间接引用被物化。`unknownSlot` 声明 provider 是哪种形态（issue #518）：槽位图形态写 `{ mode: "throws", name, available }`（显式未知槽名必须抛，错误点名该名字并列出 `available`），单配置形态写 `{ mode: "single-config", name }`（只带一份配置、槽位名不选任何东西） |
| `executeToolContract(label, createExecutor)` | factory | 你的 `executeTool` 函数（或 `{ executeTool }`） |
| `executeToolMigrationContract(label, createExecutor)` | factory | 同一个执行器，针对已退役的位置参数调用形状做断言 |
| `assemblyPortContract(label, createPort)` | factory | 你的 `AssemblyPort` 对象；套件会在它之上启动一个真实的 `runToolLoop` |
| `engineApiContract(label, getEntry)` | factory | **包入口命名空间**，即 `() => import("erix-agent")` —— 它断言的是导出的引擎 API，不是你的代码 |
| `terminationPayloadContract(label, getEntry)` | factory | 同一个入口命名空间（`{ runToolLoop }`）；它自带 provider 桩 |
| `skillsLoaderContract(label, { discoverSkills, loadSkill, buildSkillTools })` | 三个函数，不是 factory | 宿主接进来的技能包 loader；它断言 `bundledDir` 归调用方、内置 → 全局 → 项目的优先级、不阻塞的 `{skillId, dir, error}` 失败形状，以及 `ToolSchema` 产出形态 |

### 套件清单（issue #183）

「harness」指该套件跑在什么上面：你的 factory（宿主侧），还是打包的引擎（上游侧，即纯漂移
哨兵）。

| 套件 | 断言什么 | 你必须满足的部分 | 它顺带钉住的上游内部细节 |
|---|---|---|---|
| `transcript-store.js`（32 条） | 记录往返保真（块结构、元数据、未知字段、`meta.source`）、同轮追加顺序、未知键 → `[]`、多 run 隔离、不带 `state` 的 run-state 快照、写失败向上抛、`round: 0` 种子、折叠载荷往返、成对的探针层、同 key 的幂等/冲突层（issue #326：同 payload 重放（含顶层 `ts`/`round` 漂了、字段换了顺序）是 no-op，异 payload 以 `dedup_payload_conflict` 报冲突，数组顺序与宿主自有字段算 payload，`roundKey` 与 `<runId>:round:<n>` 回落键同受约束），以及 issue #1255 的**事件通道层**（追加/读出保真与对 `load`/`loadRawRows`/恢复行的通道隔离、`ts`/`invocationId` 漂移下的重放幂等、以 `eventKey` 为键的同键异 payload 冲突、写侧守卫：缺失/非串 `eventKey` 与在场但非整数的 `round` 以 `TypeError` 拒收且不留行），以及 \u2014\u2014 issue #739 起 \u2014\u2014 **可选能力守卫账本**：每个可选能力组（run-state、`loadRunStateStatus`、`loadRawRows`、#157 探针、#1255 事件通道）都逐格设守卫，并由每个 label 一条收尾用例核对：缺席 = \u201c跳过**且逐格记为 skipped**\u201d，在场 = \u201c每个守卫格都跑到断言且方法真的被调过\u201d \u2014\u2014 只实现必需面的 store 能整套通过，而悄悄删掉某个原本有的可选实现会红，不再躲在守卫里） | 全部这些：它就是 `TranscriptStore` 契约本身，而随包的保真/保序断言恰恰是「从字段白名单重建」型适配器会挂掉的那几条 | `:input:`/`:engine:round:` 键形状、`(record.dedupKey ?? record.roundKey)` 谓词及其 `??`-而非-`OR` 分叉（issue #171）、探针结果 `null`/`undefined` 的容忍、`dedup_payload_conflict` 错误码 |
| `notes-store.js`（9 条） | 端口校验（`assertNotesStore`）、落盘前拒绝畸形记录、完整记录往返、作用域隔离与显式未命中、不安全作用域经规范存储与生命周期往返、`limit` 阈值（存量超过 200：给了 limit 就钳到恰好 200，非法 limit 抛错）、带 `expectedState`/`expectedUpdatedAt` guard 的 revoke 可观察消失，以及 issue #265 新增：空 `filters.state` 数组与非法 `filters.source` 必须拒、revoke 墓碑上 `revoked_at`/`revoke_reason` 可见、`purge` 的 `scanned` 是 scope 数且 `before` 只能缩小窗口 | 端口面与记录/guard 语义。issue #183 之后上游硬义务与宿主策略的分界已写死：端口只承诺「可观察消失」（墓碑**或**物理删除皆可）且不管记录过期，而一写者 last-write-wins 是文件适配器自己的事，已不在这里断言。#265 新增只断言 typedef 早已承诺的行为，但它们是发布面上的新断言：宿主适配器曾静默忽略其中任何一条，升级后就会冒新红 | 文件存储形状的错误文案（`/valid NoteRecord/`、`/parseable date/`、`/positive safe integer/`、`/filters\.state/`、`/filters\.source/`）、保留期/purge 时机 |
| `notes-store.js` → `notesStoreCasContract`（1 条，可选；issue #183） | 并发同键写：至多一方失败，失败必须是抛错而不是静默丢弃，胜者必须是那条以完整形状可读的记录 | 只给比较-交换宿主跑，且是在 `notesStoreContract` 之外的**额外**一层 —— 这个子套件刻意比被移除的 last-write-wins 断言更弱，跑绿它对串行化写者一无所证 | 它顺便踩到的两个载荷内容（`left`/`right`），而不是任何冲突错误文案 |
| `assembly-port.js`（5 条） | 端口能启动一个真实 loop 并跑完，`emit(type, payload)` 收到带 payload 的事件类型，显式的细粒度 `provider` 选项在**直连路线**上覆盖端口自带的 provider，`assemblyPortOptions(port, { provider })` 在**覆盖通道**上被启动期拒绝（issue #498），缺少 `chat`/`chatStream` 的 provider 在启动时被 `createAssemblyPort` 与 `runToolLoop` 双双拒绝 | 你的端口所必需的适配器与它的 `emit` 接收端 | 优先级规则（直连路线上显式选项胜过端口）、覆盖通道的冲突文案、启动校验的错误文案 |
| `execute-tool.js`（7 条）+ `execute-tool-migration-contract`（即 `executeToolMigrationContract`，2 条） | 你的执行器恰好收到一个结构化执行对象，且每种规范返回形态（`string`、`{content, metadata, success}`、遗留的 `{data}`、返回的 `Error`、抛出的 `Error`）都变成文档规定的 `tool_result` | 调用形状与返回形状。迁移套件还额外证明：裸的位置参数 `(name, input)` 执行器是被**拒绝**的，不是被静默支持 | 这些断言是通过 `runToolLoop` 的 provider 请求观测到的，而不是通过某个公开结果字段 |
| `model-config-provider.js`（4 条） | `resolve()` → default 槽，`resolve(slot)` → 具名槽，`apiKey` 间接引用物化（ADR-001），以及按 provider 形态分别陈述的「未知槽名」答案（issue #518）：槽位图形态（static / json-file）必须**抛错**，错误点名该未知槽名并列出可用槽位，**不许回落 default**；单配置形态则任何槽名都返回同一份配置——这是形态差异，不是「未知槽名回落 default」 | 你的 provider 的槽位解析与 key 物化，外加它必填的未知槽形态声明 | 没有任何引擎侧内容：它从不加载引擎 |
| `engine-api.js`（6 条） | 包入口把 `appendUserTurn` 与 `projectTranscriptForDisplay` 导出为函数，`parseReflectionDecision` 返回带 `via` 来源标记的对象（issue #305），`parseModelJson` 失败三态可分且失败结果不带 `value`（issue #307），`normalizeModelJson`（异步、带兜底）与同步 L0 的 `parseModelJson` 分工不混（issue #406），以及槽位→provider 的构造件 `loadModelSlot` + `createProviderForSlot`（issue #406 C-a）；`appendUserTurn` 还在一个最小 store stub 上完成一次预写（含 `dedupKey`/`roundKey` 形状，以及这次预写能喂给展示投影） | 无 —— 这是入口面的哨兵；上游某次 bump 重命名或删掉引擎 API 时它会变红 | 预写记录的确切形状（`round: 0`、`dedupKey`、`roundKey`、`ts`） |
| `termination-payload.js`（4 条） | `failed` 终局携带 `termination.errorCode`（分类透传、`unknown` 回落），abort 抛错携带 `usage`/`rounds`/`finalText` 与 `termination.partial`，累计 usage 按轮归属，成功路径保持旧形状（不会凭空冒出 `errorCode`/`partial`/`usage`） | 不直接对应 —— 它是你宿主侧裁决表的回归网（issue #170 / #176 / #180） | 被打桩的 provider 脚本、`usage` 的「零值 vs 缺字段」规则 |
| `tool-result-envelope.js`（28 条） | 引擎构造的每一个 `tool_result` 的字段归属，且是**对着 `TOOL_RESULT_CONTRACT` 本身**断言的：协议字段留在顶层，引擎事实只出现在 `erix` 下，宿主扩展只出现在 `metadata` 下（不再有宿主键被摊平到顶层，已退役的那些顶层名字也不许重现），六种执行器返回形态都带 `toolCallKey`/`round`/`durationMs`，拦截与中断重放**不带** `durationMs` 也不带 `round`，重放已完成的记录时原值返回（`durationMs` 不重算、执行器不再被调一次），stream 片段、`tool_use` 块、`tool_result` 与投影四处带的是同一个身份键，provider 自己的配对 id 从不被改写，以及 #284 之前写的记录在投影里省略 `toolCallKey`/`durationMs` 而不是凭空造出来 | 无——事实面归引擎，所以这是一只纯漂移哨兵（常量本身被裁掉时它也会红） | 它手写的那些 provider/judge 桩脚本与 run-snapshot 形状、`tc_` 这个键的格式，以及「循环不往 `onEvent` 转发 `tool_call` 事件」这条事实 |

### 宿主接线规则

- 在你的自己的测试树里，用真实适配器，在每次引擎 bump 之后、发布验收之前，跑完所有宿主侧
  套件（transcript store、notes store、model config provider、execute tool、assembly port）。
- 把入口级哨兵（`engineApiContract`、`terminationPayloadContract`、`toolResultEnvelopeContract`）接一次即可；成本是三次
  注册，换来的是接住「上游重命名了我忘记 grep 的东西」这一类事故。
- 宿主自己发明的行为留在宿主所有的测试里。如果某个随包套件与一条宿主需求冲突，提 issue
  反馈，而不是 fork 套件：fork 掉就丢掉了哨兵。

## 恢复行 —— 每本 run 多出一份 `.jsonl`（issue #769；#1250）

append-only 账本在既有的 `<dir>/<runId>.jsonl` 旁边**每本 run 多写一份文件**：
`<dir>/<runId>.recovery.jsonl`（**事件**：`tool-result-unledgered`；issue #1273 退役了旧的 `tool-executed`
事件——执行证据现在从消息账本自身的 `tool_result` 行读出，那条只带光板 `toolUseId` 的行不再写），只追加、永不改写）。
#827 第 3 刀曾为半截正文那个槽另拆出一份 `<dir>/<runId>.partial.jsonl`（整文件重写）；
**issue #1250 把那条通道整条删了** ⇒ 又只剩一份文件，而且里面没有任何东西会被改写。
**轮记录那份一个字节都没变**——仍然是一行恰好一轮，正文也还在原处，没有任何东西从它里面搬走。

- `kind: "recovery"` —— 宿主就按这个字段筛。那份文件只装**恢复行**。**今天只产出一种事件**（issue #1273）：
  `recoveryEvent: "tool-result-unledgered"`（带 `toolUseId` 加一份完整的 `toolResult` 对象与 `notYetLedgered: true` ——
  引擎在工具结果没能提交进消息账本时追加的兜底行，让结果内容留下来而不只剩工具身份；由 `src/loop/orchestrator.js`
  里的 `buildUnledgeredToolResultRecoveryRow` 构造、经 `appendRecoveryRow` 追加，再由 `readUnledgeredToolResultRecoveryRows` 读回）。
  续跑时引擎现在从消息账本的 `tool_result` 行 **并上**这些兜底行 读执行证据（引擎结算桩 `PENDING` / `UNPERSISTED` /
  `NO_EVIDENCE` 被排除，所以上一轮的桩不会被当成真结果），且兜底行带回的 `toolResult` 会被**恢复进上下文并折回账本**。
  `recoveryEvent: "tool-executed"` 已由 **issue #1273 删除**（它恒是账本已记内容的子集——#1272 等价性证明）；
  更老引擎留下的 `tool-executed` 行和任何不认识的 `recoveryEvent` 一样被 `listRecoveryRows` 原样交出后被**忽略**
  （不抛错、无兼容代码、不回填，与 #1266 的 `toolOutputs` 同政策）。第三种事件——issue #827 的半截正文行——已由
  issue #1250 删除，读侧同样不认。
- 这些行住在哪份文件里是契约的一部分（文件名由 `src/store/file.js` 里的 `recoveryRowsPath` 现场推——
  不要把后缀写成字面量）：事件进 `.recovery.jsonl`。`listRecoveryRows` 按那份文件的**落盘顺序**
  交出各行。读侧按 `recoveryEvent` 筛、不依赖这个顺序，但直接读文件的宿主依赖 ⇒ 它不许改。
  旧数据照样读得动，而且那份旧文件不会被重写成新形状。
- `tool-result-unledgered` 行：一条一行 = **一个事件**，只追加、永不替换也永不改写，一轮多条是常态（每个不同的
  `toolUseId` 一条）。它们住在一份**只会被追加、只会被 `rm`** 的文件里 ⇒
  落进去的行就一直在那儿，直到 `clearRecoveryRows`。
  issue #827 给半截正文行定的那套槽语义（一轮一条、整文件原子重写替换、旧轮剪枝、两条「死行不许挤掉
  活行」的守卫）随通道一起走了：**这份文件里没有任何一行会在 `clearRecoveryRows` 之前被改写或删除**。
  所有事件的 `messages` 恒为 `[]`：恢复行**从不载消息正文**，所以「transcript + 恢复行」并排读也
  不会把同一份正文数出两遍。
- `dedupKey` 就是**事件键**，由 `recovery-rows.js` 里的 `recoveryEventKey(runId, round, event, discriminator)` 生成。形状按 store 测试自己的夹具取样：`tool-result-unledgered` 行带 `toolUseId`、保住的 `toolResult` 载荷与 `notYetLedgered: true`。同一事件键 + 同一 payload
  重放会被跳过（`appendRecoveryRow` 返回 `false`）；同键不同 payload 是**拒绝**，不是覆盖。这条通道假设
  **一个 run 一个写者**：那把追加锁挂在 store 实例上、不是目录级 ⇒ 宿主拿两个实例写同一个目录时必须在
  宿主边界串行（与上面 notes 适配器同一条规则）。恢复行**只在 run 起跑时**由
  `clearRecoveryRows`（整文件 `rm`，刻意不是轮起跑）清掉。
  **tail `.recovery.jsonl`** 不需要什么特别小心：没有任何东西重写它，一条行出现过就一直在那儿，
  直到 run 起跑那次清除。

写入时机：**结果行在前** —— `journalToolResult` 写 `tool_result` 消息行，只有那一写被拒时引擎才追加一条
`tool-result-unledgered` 恢复行保住同一份内容。issue #1273 删掉了旧的 `tool-executed` 行（它的证据恒是这两者的
子集 —— issue #1272），于是「执行过没有」改从账本本身回答：消息账本里的真实 `tool_result` 行 ∪
`tool-result-unledgered` 行。旧账本里残留的 `tool-executed` 行读侧忽略。老规矩换了个说法照样成立：
**「有 `tool_use` 但没有 `tool_result`」推不出「工具没执行」** —— 结果没进账本的调用是「未知」，不是「没跑」。

store 面：`appendRecoveryRow(runId, row)` → `true`（真落了一行）/ `false`（被去重跳过），`listRecoveryRows(runId)` →
返回那份文件的行（落盘顺序），`clearRecoveryRows(runId)` → 删**那一份文件**，真删了返 `true`、
不在场返 `false`。三者都是**可选能力**，而「没有」与「失败」是两件事：

- **方法缺席**（store 上根本没有这个方法）是合法降级：引擎跳过这一步，不再回落到 run snapshot；
  只能使用 transcript 与 run-state 中已经存在的事实。**恢复行专属事实不会从快照补回**（已没有快照通道可补 ——
  issue #1250 删了它）。
  但**它响多大声取决于缺的是哪一侧** —— 宿主不要假定三个方法走同一条通道：
  - 缺**写侧**的 `appendRecoveryRow`，或缺**清盘侧**的 `clearRecoveryRows`：引擎按方法名各发一条
    `persistence_capability_degraded`（`{type, runId, method, detail}`，与其余可选能力一样整轮去重）；
  - 缺**读侧**的 `listRecoveryRows` 是**静默**的：`readRecoveryRowsOrRefuse`（`src/loop/resume-manager.js`）
    不返回行也不报任何东西，所以下面根本没有事件可订阅 —— 需要这个答案的宿主，自己去查 store 有没有实现
    这个方法。保持安静是**裁决而不是遗漏**：没实现读方法的 store 每次续跑都会走进同一个分支，在那里发一条
    就是把一个静态事实每续跑一次重履一遍，把降级面变成了噪音。
- **方法在、调用失败**不是降级。实现了 `listRecoveryRows` 却把它 reject（I/O 错、坏行）时，本次续跑以终局错误
  `recovery_rows_unreadable` 收口：把这次读吞掉就等于丢掉「工具已经执行」的唯一证据，进而重放它的副作用。
  只有空数组才是「这个 run 没有恢复行」，也只有它会安静回落。调用**成功**但 resolve 出的**不是数组**
  （`undefined` / `{}` / 字符串）是同一条坏通道，不是「没有」：引擎抛**同一个** `recovery_rows_unreadable`、
  终局字段面一模一样（**不新增第二个码**），而它的 `errorCode` 是 `unknown`——一个坏形状的返回值根本没有
  底层错误码可透出；实际收到的形状写在 `cause` 里点名。
  一行**解析得动但形状不合**（`tool-result-unledgered` 行的 `toolUseId` / `round` / `dedupKey` 缺或不合）也是同一条坏通道：它同样以
  **同一个** `recovery_rows_unreadable` 收口（不合的那个字段写在 `cause` 里），引擎**不**跳过它 —— 跳过
  正是本节存在的理由要防的那个错：把一次执行的唯一证据当成「没证据」。只有**不认识的 `recoveryEvent`
  事件名**才被忽略（那是前向兼容，见下面那一段）。
  该终局错误的字段面：`reason: "persistence_failed"`、
  `operation: "listRecoveryRows"`、`phase: "resume_recovery_rows"`、`sideEffect: "not_started"` —— 失败发生在**续跑期**，
  本进程还没执行过任何工具，整体重放不欠外部副作用 —— 另有 `errorCode` 携带根因分类（底层拿不到码则 `unknown`），
  且原始错误以 `cause` 串上。`phase` 说的是**哪一步**坏了，
  明确拆成三格：`transcript`（恢复行写不进去）、`resume_recovery_rows`（在这里读不出来）、`recovery_rows_clear`（fresh-start
  清盘失败）。宿主不得把这三格合成一桶。

**runId 生命周期。** `runId` 命名的是**一条持久化 run lineage**，不是一个逻辑 run。issue #1263（store v2
**P1(b)**）之后这句话是**被强制的**，不只是一句措辞：一个**不续跑**的新起（且持久化开着）在写任何东西之前
**先把账本读一遍**；只要那本账本**非空**，这个新起就**当场被拒** —— 它不会往上一代账本里续写。

- **探什么、按什么顺序。** 三张表都算：轮记录（`load`）、events（`loadEvents`）、恢复行（`listRecoveryRows`）。
  **任一张**有一行就算非空。**读口**缺席证明不了数据不存在（评审二轮 P1），所以判「未知」看的是
  **恢复行这条通道的面**，不是只看读口：只要 store 实现了 `appendRecoveryRow`（它能往那张表写行）
  **或** `clearRecoveryRows`（被放行的新起会去清它），那张表就是活的却读不到 ⇒ 占用**未知** ⇒ 新起
  **被拒**（`run_id_occupancy_unknown`，见下）。漏掉的后半正是以前漏的那半：「能清、不能读」就等于
  「清了一张自己从没读过的表」。
- **三件方法全缺是**宿主**的声明，不是引擎的保证。** 既无 `listRecoveryRows`、又无 `appendRecoveryRow`、
  也无 `clearRecoveryRows` 时，引擎看得见的方法面只在说「这个 store 没有这条通道」⇒ 该通道跳过、新起照常
  跑 —— 而引擎也就既不读它也不清它，**那条表里若真有行，就原样留着、不会被清**。义务在宿主这一侧：递出
  这种形状的 store 等于声明「恢复行不是本 store 的通道」，一旦同一份持久化数据被**带这条通道**的 store
  形状打开过（或上一代曾通过那样的 store 写过行），**换新 `runId` 由宿主自己保证** —— 引擎看不穿它没拿到
  的方法。这里**故意不**把它升成必需方法：真的从来没有这条通道的 store，照旧只凭契约里的必需面就能跑
  （见能力表），代价就是这一段是宿主许的诺，不是引擎查得动的事。
- **`run_id_occupancy_unknown` —— 「证明不了是空的」也被拒。** 同族、但诊断不同，因此**故意**另开一个值：
  `run_id_not_fresh` 说的是引擎**看见了**行（唯一出路是换新 `runId`），这一条说的是**有一张表读不到**
  （宿主多一条出路：把 `listRecoveryRows` 实现出来）。字段面与那一格同形：`termination.reason` 与错误自己的
  `code` 同名，另挂 `runId` / `unknownChannels` / `ledgerRowCounts` —— 没读过的表报 `null` 而**不是** `0`
  （`0` 等于报「看过了，是空的」）。与上面那条一样**不带** `operation` / `phase` / `sideEffect`；且
  「看见非空」优先于「读不准」（更强的诊断压过更弱的）。
- **不先写任何东西。** 探测排在 `clearRecoveryRows` **之前**、也排在第一个 provider 请求**之前**，因此被拒的新起
  在盘上留下**零**行新内容，上一代的行（含它的执行证据）原样不动。正是这一点让两条出路事后仍然都可用。
- **终局字段面。** `termination.reason: "run_id_not_fresh"`，并且抛出的错误自己的 `code` 也是同一个值，
  所以下游只 `catch` 也能分流，不必解析文案。该 termination 上的机读字段：`runId`、`nonEmptyChannels`
  （`"rounds" | "events" | "recoveryRows"` 里**真的有行**的那几个）与 `ledgerRowCounts`；`detail` 把两条出路都点名。
  也要说清这个 reason **不是**什么：它**不是** `persistence_failed`，因为 store 把每个读请求都答上了 ——
  不合法的是「复用了这个 `runId`」加上「不续跑」这个组合。看见 `persistence_failed` 的宿主该查自己的 store；
  看见 `run_id_not_fresh` 的宿主该改它递的 `runId`（或者改成续跑）。
- **「什么算不续跑」**只有一条严格拼写 `resume !== true`，开跑闸门与其后那次恢复行清盘**共用它**（评审
  一轮 P2）：只有 `resume === true` 算续跑。`undefined` / `false` / `null` / `0` / 空串，以及 `"yes"` / `1`
  这类**非布尔真值**，都算新起 —— 探测与清盘同口径，于是没有一个值会「被上一行说成接着跑、被下一行说成
  新一代」。`src/loop/resume-manager.js` 保留它的真值判断，但它回答的是另一个问题（要不要从账本重建
  现场），不能让一个不等于 `true` 的值绕过这道闸。两个内置宿主都递真布尔。
- **三条「照旧」。** `resume === true`（那正是 lineage 延续的方式）；`persistence: "none"`
  （`persistenceRequired === false` —— 根本没有 store 可探，而且**不发**任何诊断，所以没开持久化的宿主也不能从
  本段读出「被拒过」）；以及**空账本** —— 在一个新容器上用一个新 `runId` 是正常路径，不花一分钱。
- **读不到 ≠ 「是空的」。** 那三个读口任何一个抛错、或答的是一个非数组，本次新起以硬终止收口：
  `reason: "persistence_failed"`、`operation` 点名坏掉的那个方法（`load` / `loadEvents` / `listRecoveryRows`）、
  `phase: "run_start_ledger_probe"`、`sideEffect: "not_started"`（本进程什么都没做，整体重试不欠外部副作用），
  另有 `errorCode` 携带根因。把「读不到」当成「那里没东西」，就会让一个新起续写进一本它根本没看过的账本。

为什么不跑而是拒：把新一代续写进既存账本会撞去重键 —— events 通道最硬，它的键是 `<kind>:<序号>`，而新起不会读
`loadEvents` 给计数器播种，于是第一次写 `todo-update:1` 就撞一个已存在的键。issue #769 之后那个冲突是致命的，
而它递到宿主手里是一条读不懂的 `persistence_failed`，看上去像「我的 store 坏了」。

**P1(b) 之后的恢复行清盘。** 不续跑的新起仍在第一轮写入之前清掉这条 lineage 的恢复行，但上面那条规则意味着
它现在只会遇上「探针读为空的那本账本上的**残留**行」（即 store 没实现 `listRecoveryRows` 那一格）。这次清盘仍
**只在两个前提同时成立时**发生，两个前提都得宿主自己查，不能当默认成立：

- **持久化开着**。`persistenceRequired === false` 时，写通道在碰到 store 之前就返回了
  （`src/loop/orchestrator.js` 里的 `persistClassified`）：既不清盘，也**不发**任何诊断，所以上了持久化开关的
  宿主不能从本段读出「清盘发生过」。
- **store 实现了 `clearRecoveryRows`**。没有这个方法时引擎只发一条 `persistence_capability_degraded` 就继续跑
  ——上一个进程留下的行**还在场上**。能力表里已记了这项缺席；下面那句生命周期断言只在方法在场时成立。

两个条件都成立时，一个进程留下的行不可能被当成另一个进程的证据。这一清只清恢复行：轮记录账本的历史不动
（append-only，它的事件键带轮号），而且**已经没有快照通道可清** —— issue #1250 删掉了 latest-only 的
`.state.json` / `.status.json` 单槽，所以「清盘顺手把快照也处理了」这句不必再驳——根本没有快照可清。
**清盘被调了而失败是硬终止**：
实现了 `clearRecoveryRows` 却抛错的 store，本次新起以 `reason: "persistence_failed"`、`operation: "clearRecoveryRows"`、
`phase: "recovery_rows_clear"`、`sideEffect: "not_started"` 收口。这条不对称的理由是一个承诺，不是一条堆栈：
**方法缺席** = 宿主**从未承诺**这项能力（契约对这种宿主要求的就是换新 `runId`）；**方法在而失败** = 承诺了，
而这一次「已清理」是**假话** —— 静默继续后的一次续跑会把**上一代**的行当成本 run 的证据。
宿主义务写成一条规则：实现了 `appendRecoveryRow` / `listRecoveryRows` 却**没**实现 `clearRecoveryRows` 的宿主，
必须要么给每个新逻辑 run 换一个**新 `runId`**，要么**永不续跑**；既想复用又想续跑，就得把清盘实现出来。

**不认识的 `kind` 会怎样 —— 宿主必须做什么。** 本契约**没有**「不认识就忽略」这句总承诺（宿主有权严格校验账本）。
所以后果直接写出来：对未知 `kind` 抛错的宿主、假设一个 run 在 `<dir>` 里**只有一个文件**的宿主、或者 glob `*.jsonl`
把每一行都塞进轮记录解析器的宿主，**在本切片会坏**。只读 `<runId>.jsonl`（或折叠后的 `load()` / `loadRawRows()`）的宿主
不受影响：恢复行在这两处都不出现。要读新文件，就按 `kind === "recovery"` 筛，其余忽略。
引擎自己的读侧只做了**一条**前向兼容承诺，而且它是引擎局部的行为、不是给宿主的规则：读回时**不认识**的
`recoveryEvent` 一律**忽略**（`src/store/recovery-rows.js` 的 `readExecutedToolIdRecoveryRows` /
`readUnledgeredToolResultRecoveryRows`），于是一个新引擎开始写新事件不会把旧读者弄碎。自己解析那个文件的宿主必须给
未知事件定自己的策略——本节不拦它拒绝，上面那句「没有总承诺」对未知 `kind` 仍然成立。

实测成本（本树，一轮一次工具执行；`node --test test/store/ledger-recovery-rows-769.test.js` 的字节用例会打印）：
`tool-result-unledgered` 那条兜底行 **约 290 B**，只在结果没能进消息账本时才写（issue #1273 删掉了那条约 226 B 的 `tool-executed` 载体行）；结果行正常落地的一轮只写**一条**（实测约 **234 B**）。“这里没有省下写放大”那句已改口：
latest-only 的 `.state.json` 通道（`saveRunState`，`src/loop/orchestrator.js` 那两处写点）已被 issue #1250 **删除**，
所以它不再是个要一起报的体量；任何「省了字节」的说法只能报它真的删掉的那些行，不能报一条已不存在的通道。
这两个数字有两个引用限制：兜底行那份是**样例实测**，它的 `toolResult` 里本来就含一段短样例正文
——那行载的是**完整结果内容**，所以真实开销随它增长（同一个文件里的字节用例钉住了「把结果正文挖空就少
一段字节」）。而「每轮」那格算的是**不同事件**：一轮里 `K` 个不同的 `tool_use_id` 就是 `K` 行。
issue #1250 把每次提交追加的半截正文行整条删掉了，剩下唯一无上限的增长只有一轮内
`tool-result-unledgered` 的事件数（那条已在飞侧退役的字节增长归 issue #791 记账）。


## 事件通道——每个 run 多一份 `.events.jsonl` 侧车（issue #1255；store v2 阶段 2-a）

**只是 store 侧能力——引擎现在还不往里写。**这是设计稿 `docs/design/2026-12-27-store-v2-shape.md`
§2.3 那张 `events` 表的落点：两个内置 store 长出了可选方法对 `appendEvent(runId, event)` /
`loadEvents(runId)`，文件 store 把行存在新的只追侧车 `<dir>/<runId>.events.jsonl`。引擎的第一批
写点随阶段 2-b（双写）才来；在那之前，宿主自己不写就一条也看不到，且没有引擎代码读这条通道，
所以两个方法缺席**从不**发 `persistence_capability_degraded`。**这段现在是历史**：issue #1261
的阶段 2-b / 2-c 起引擎既写也读这条通道，评审①又把这一对升为**必需**契约方法 —— 缺席在装配期就
抛 `TypeError`（宿主运行中把它摘掉则发 `persistence_capability_degraded`），写失败重试后判
`persistence_failed`，`loadEvents` 读不到则用 `run_state_events_unreadable` 拒绝续跑。

- **事件形状（§2.3 原样）**：`{ eventKey, kind, round?, payload?, invocationId?, ts }`。store
  **不校** `kind` 闭集——那个集合是引擎侧的事，P8 定稿前不进契约——未知 `kind` 的行照常落盘、
  原样读回。`round` 是可选列：缺席合法；在场必须是安全整数（非整数 ⇒ `TypeError` 点名入口，
  与 `appendRound` 同一条 #811 纪律）。
- **`eventKey` 就是幂等键**（形状 `<kind>:<自然键>`，确定性派生——不含时间戳与随机量）。它必须是
  非空字符串；缺失 / 空串 / 非字符串 ⇒ `TypeError` 点名入口，被拒的写什么都不留——不落行、
  不建文件、连锁都不拿。
- **幂等与冲突与 `appendRound` 同一条纪律（issue #326）**：同 `eventKey` 同 payload ⇒ 返 `false`
  （不落第二行）；同 `eventKey` 异 payload ⇒ `TranscriptDedupConflictError`（`code:
  "dedup_payload_conflict"`，`key` = 那个 eventKey，两份指纹与差异字段都在）；新 `eventKey` ⇒
  追加并返 `true`。从不覆盖，也从不静默丢冲突行。顶层 `ts` 与 `invocationId` 是信封不是 payload
  ——让崩溃续跑的 `appendRound` 重放幂等的那条规则，同样让 uuid 与墙钟漂了的事件重放幂等。
- **一表一文件，读口互不打扰**：`load()`、`loadRawRows()`、`listRecoveryRows()` 永远看不到事件行；
  `loadEvents(runId)` 只返事件文件的行，**按追加顺序**（没人写过 ⇒ `[]`）。路径由
  `src/store/file.js` 导出的 `eventsPath(dir, runId)` 派生（与 `foldsPath` 同列，别硬编码后缀）。
  `.events` 已进保留侧车后缀（issue #1232 那个别名坑：以 `.events` 结尾的 runId 会让自己的主账本
  恰好是 `job` 的侧车），所以**以 `.events` 结尾的 runId 从本版起改走哈希名**——与
  `.recovery`/`.partial`/`.folds` 同一条已告知的路径迁移口径，CHANGELOG 写清。
- **契约**：`test/contract/transcript-store.js` 新增可选能力组 `events`（四格：追加/读出保真与
  通道隔离、重放幂等（`ts`/`invocationId` 漂移）、异 payload 冲突（键为 `eventKey`）、写侧守卫），
  按 issue #739 与其余组同款守卫与记账：内置 memory/file 声明它；只实现必需面的宿主 store 整组
  跳过并计入 skipped 照样全绿；半组或删掉内置实现 ⇒ 红。


## 消息通道——每个 run 多一份 `.messages.jsonl` 侧车（issue #1270；store v2 阶段 3-a-1）

**只是 store 侧能力，但出生即必需——引擎从阶段 3-a-2 起开始写它。** 这是设计稿 `docs/design/2026-12-27-store-v2-shape.md` §2.1 那张 `messages` 表的落点：两个内置 store 长出了方法对 `appendMessage(runId, message)` / `loadMessages(runId)`，文件 store 把行存在新的只追侧车 `<dir>/<runId>.messages.jsonl`。与 #1261 之后的 `appendEvent`/`loadEvents` 同档，这一对是**必需**契约方法——带不动它的宿主 store 在装配期就抛 `TypeError` 点名缺的方法，而不是静默缺这条通道。**但 3-a-1 里引擎在这条通道上不读也不写**——编排的消息写点要到阶段 3-a-2 才改名到这条通道——所以今天只有宿主自己写的行会落在那里，这一对的缺席目前不改变任何引擎行为。

- **消息形状（§2.1 原样）**：`{ round, seq, role, origin, message, extId?, ts? }`。`role` 与 `origin` 是写入方声明的**闭集**——`role ∈ {system, user, assistant}`、`origin ∈ {host, model, tool, engine, judge}`——store 在写侧校它，**写侧**不从正文反推（issue #1285 gap 2）。**读侧旧行兼容**：**新**行带声明的 `origin`；**旧**账本行（messages 通道之前写的、或能力回落行）可能没有，读层就按行自带事实反推——带 `tool_result` 块 ⇒ `tool`、`role: "assistant"` ⇒ `model`、`role: "user"` 无 `tool_result` ⇒ `host`、其余（如 `system`）⇒ **留空**（不把闭集当默认值硬填）。**声明**的 `origin` 恒赢过反推，所以上面的写侧规则不变；只填那些从来没声明过的行（见 `src/store/message-rows.js#inferLegacyMessageOrigin`）。写侧守卫 `assertMessageRow` 以 `TypeError` 点名 `appendMessage`、在任何落盘动作之前拒收：非安全整数的 `round`（#811 纪律，值与类型都点名，与 `appendRound` 同式）、不是非负安全整数的 `seq`、越出闭集的 `role`/`origin`、非对象的 `message`、在场却不是非空字符串的 `extId`、以及在场却非字符串的 `ts`。被拒的写什么都不留——不落行、不建文件。
- **`(round, seq)` 就是幂等键**（`recordKey` 回落链的首位）：同 `(round, seq)` 同 payload ⇒ 返 `false`（不落第二行）；同 `(round, seq)` 异 payload ⇒ `TranscriptDedupConflictError`（`code: "dedup_payload_conflict"`，`key` = `<round>:<seq>`，两份指纹与差异字段都在）；新 `(round, seq)` ⇒ 追加并返 `true`。`seq` 与顶层 `ts` 是信封不是 payload——墙钟漂了的崩溃续跑重放仍判幂等——而 `role`/`origin`/`message`/`extId` 留在 payload 里，所以同一 `(round, seq)` 槽位换 `extId` 是冲突、不是静默跳过。这是与 `appendEvent`/`appendRound` 同一条纪律，复用 `payloadFingerprint` / `dedupConflictError`。
- **`extId` 唯一是第二条独立键**（设计稿 §2.1 的 `UNIQUE (key, ext_id)`，`key` = runId）：同 `extId` 同 payload ⇒ 幂等 `false`；同 `extId` 异 payload ⇒ `TranscriptDedupConflictError`，`key` = `ext:<extId>`。它**跑在介质的写锁内**、与 `(round, seq)` 判据同处一个临界区（而不是锁外的 check-then-act），于是两个内置 store 对任意写序列产出逐字节一致的结果——带同一 `extId`、不同 `(round, seq)` 的并发 `appendMessage` 只落恰好一行（评审 P2 修复）。那把锁是**每个 store 实例一把**（进程内，与其他通道的追加锁同式）——两个指向同一目录的 store 实例不在保证范围内，与 `appendRound` / `appendEvent` 完全同口径；引擎的「对一个 run 单写者」模型保持不变；代价是每个带 `extId` 的行要在锁内全量扫一遍侧车 ⇒ O(n²)（已知残留风险，未改）。
- **一表一文件，读侧会投影（3-a-2 改了这一条）**：`loadMessages(runId)` 仍只返消息文件的行、**按追加顺序**（没人写过 ⇒ `[]`）。改的是：`load()` 与 `loadRawRows()` 现在在**折叠之前**把轮通道与 `loadMessages(runId)` 合并 ⇒ 引擎写的消息行在那两个读口**看得见**，并被归一成旧 `kind:"message"` 行形状（`dedupKey` = `<runId>:msg:<round>:<seq>`、`roundKey` = `<runId>:round:<round>`）——两者都由 `(round, seq)` 确定性派生，并再留一个版本当**兼容列**（设计稿 §3 第 6 条 / P4，`recall` 的 `evidenceRef` 仍解得开）。同轮 `tool_result` 的归并由 `(round, seq)` 驱动（设计稿 §3 第 2 条）而不是 `partOf`：侧车行**不再写 `partOf`**。**这道投影住在哪儿**：内置 store（`createFileTranscriptStore` / 内存 store）里，实现是 `src/store/message-rows.js` 的 `mergeMessageChannelRows`。引擎是**直接**消费 `store.load()` / `store.loadRawRows()` 的——恢复路径调 `loadMessages()` 只为补每轮 `seq` 的播种——所以**自定义 store** 必须自己把侧车合进那两个读口（复用 `mergeMessageChannelRows`），否则引擎只看得到轮次行，正文全体不可见。`listRecoveryRows()` 仍看不到消息行。宿主必须接的三件事：直接读 `<runId>.jsonl` 取正文的，要同时读 `<runId>.messages.jsonl`（或改用 `loadMessages`）；钉“会话目录文件名单”的断言要把多出的侧车算进去；故意只读文件尾（不走 `load()`）的 `src/tools/delegation/tail.js` 现在两份文件都读（父 tail 重新看得见子的工具足迹）。路径由 `src/store/file.js` 导出的 `messagesPath(dir, runId)` 派生（与 `eventsPath`/`foldsPath` 同列，别硬编码后缀）。`.messages` 已进保留侧车后缀（issue #1232 那个别名坑：以 `.messages` 结尾的 runId 会让自己的主账本恰好是 `job` 的 `.messages` 侧车），所以**以 `.messages` 结尾的 runId 从本版起改走哈希名**——与 `.recovery`/`.partial`/`.folds`/`.events` 同一条已告知的路径迁移口径，CHANGELOG 写清。
- **契约**：`test/contract/transcript-store.js` 新增**必需**能力组 `messages`（五格：追加/读出保真 + 追加顺序 + 通道隔离、`(round,seq)` 重放幂等、同 `(round,seq)` 异 payload 冲突、`extId` 唯一、写侧守卫）。与可选组不同，必需组永不被跳过——任一格子没跑到，那条 label 收尾用例就红（issue #739 的守卫成对纪律，#1261/#1270 把它扩到必需档）。

## 场景存储与场景面——把场景分配给一个 agent（issue #1095）

**动机。** 这个 agent 该拿到**哪些**场景，过去硬编码在 CLI 里（`bin/cli.js` / `bin/repl.js` 的 `toolParts`
列表）。`createSceneStore` + `createSceneSurface` 把这个决定挪进一个宿主持有的 store，让宿主决定场景集合，
而不是库的调用点决定。

**场景 id 撞车是宿主的配置错，必须 fail-loud（issue #1105）。** 技能的 scene id 等于 `cli` / `notes` /
`scene_tools` / MCP server 场景 id（`srv_…`）——或另一个技能的 id——原来会被**跳过**并告警。那不是该被吸收的运行时状况：REPL 的
`/skills` 随后会列出根本没注册的工具，进程带着一份残缺的工具面继续跑。现在装配直接抛错并点名
（`技能场景 id 与内置场景冲突：srv_x（改掉那个技能目录名或 skill.id…）`）。它与**工具名**冲突（技能里有个工具叫
`readFile`）**性质不同**：后者仍整份技能跳过 + 告警（#65）——那是「同一张面上谁实现赢」，这里是「登记册里
同名两条」。

**分配层 `createSceneStore()`**（`src/tools/scene-store.js`，由 `erix-agent/tools` 转出）。它**只管分配**：
不持装载状态（`load` / `loaded` 在它里面一处都不出现——装载是宿主的事，归 `createToolLoadState`）、不持久化
（没有文件格式、没有配置文件概念）、不认识工具来源（file / skills / notes / MCP server 场景（`srv_…`）/ 宿主自己的场景在它眼里
一模一样——没有来源特判）。方法：

- `register(scene)`——`scene` 必须**符合该结构** `{ id, summary, definitions, executeTool }`（`id` 非空字符串、
  `summary` 非空字符串、`definitions` 数组、`executeTool` 函数）；缺任一字段即 **`TypeError`**（fail-loud，与
  `createScene` 同一口径）。这是**结构**校验而非身份校验：手搓一个同形状对象也接受，`createScene` 的额外约束
  （如 id 不含换行）**不在这里重验**——要那些保证就传 `createScene` 的产出。id 跨场景唯一：同一 id 注册两次是
  **`TypeError`**，绝不静默覆盖。
- `list()` → `[{ id, summary, toolCount, deferredCount }]`。`toolCount` / `deferredCount` 从
  `definitions[].exposure` **现算**（存一份计数会和 definitions 漂移，现算不会）。
- `get(id)` → 该场景，或 `undefined`。
- `resolve(ids)` → `{ parts, missing: string[] }`。缺的 id 进 `missing`、**不抛**；`parts` 保持传入 `ids` 的
  顺序，于是调用方能保住声明集顺序（`cli-golden.json` 依赖这一点）。

**三条硬边界。**（1）`register` 同一个 id 两次 → `TypeError`（不静默覆盖）。（2）`resolve` 缺 id → 进 `missing`、
**不抛**；`createSceneSurface` 才是**要抛**的地方——它在装配前就知道清单不合法。（3）`selected: []` **允许**，
且 `tools() === []`——空选择是「什么都不给」，不是「全都给」。

**宿主面 `createSceneSurface({ store, selected = [], loadState })`**（`src/tools/scene-surface.js`，由
`erix-agent/tools` 转出）。它返回 `assembleToolSurface` 返回值的**超集**：`{ tools(), executeTool, scenes(),
catalog(), deferred(), executors, errors }`。

- 构造时跑 `store.resolve(selected)`；`missing` 非空 ⇒ 抛 `TypeError` 并列出缺的 id。
- `tools()` **每次调用都重算**：`assembleToolSurface({ parts: store.resolve(selected).parts, loaded:
  loadState.loaded }).definitions`（direct + 已装载）。装载发生在 run 中途，所以它是活的引用，不是快照。
- `scenes()` 与 `catalog()` 同样实时重算、反映当前装载：某场景的 deferred 全装载后它从目录段消失；
  `catalog()` 逐字等于 `renderSceneCatalog(scenes())`。
- `executeTool` 既吃 `runToolLoop` 传的结构化单对象（`{ id, name, input, context, signal }`，`id →
  context.toolUseId`、顶层 `signal → context.signal`），也吃位置形态 `(name, input, context)`。`executors` /
  `errors` 是底层装配面的、与装载无关的透传，这让本面成了可直接交给 `createCliExecuteTool` 包装、并逐条告警
  `errors` 的即插替身。
- `selected` 是数组（**允许 `[]`**）。`loadState` 可以是 `createToolLoadState()` 的产出（读它的 `loaded`），
  也可以直接给 `Set` / 数组 / `{ has }`。

**库仍然不自动挂任何东西。** `runToolLoop` 的 `tools` 默认仍是 `[]`。宿主可以完全不 import
`erix-agent/tools`——自己 `createScene(...)` 再 register 进 store。一条离线、脚本化 provider 的 e2e
（`test/e2e-scene-store-api-only-1095.test.js`）证明了这点：注册两个场景（`api_billing` = 3 个 `direct` 工具，
`fs` = `readFile`/`writeFile`/`edit`/`tree`/`glob`）且 `selected: ["api_billing"]` 时，**每一轮**的
`request.tools` 精确等于那 3 个名字（长度 3，不含 `readFile`/`writeFile`/`edit`/`tree`/`glob`/`sqlite_query`），
且 `deferredByScene()`（`scene_tools` 读取的来源）里没有 fs 这个场景。反面对照把 `selected` 改成
`["api_billing", "fs"]`，文件工具就出现——所以排除是 store 的分配，不是硬编码黑名单。

**`erix-agent/tools` 的冻结政策。** `erix-agent/tools` 子路径背后的参考工具实现**冻结**：只修 bug、不加新
工具。新工具由宿主实现——它自己的 `createScene(...)`——再 register 进 store；库不再扩参考工具集。子路径保持
可选：宿主可以完全不用 import `erix-agent/tools` 也用 store。

**刻意不做。** store 持久化 / 配置文件格式、按技能拆场景、装载状态跨 run、场景级权限。

**CLI 现在改走 store，行为不变。** `bin/tools.js` 的 `assembleCliScenes({ cliTools, skillTools,
notesAssembler, mcpScenes })` 把每个来源包成 `createScene`（id 为 `cli` / `skills` / `notes` / `srv_<server>`），
register 进去，并把 `selected` 设为全部。`test/fixtures/cli-golden.json` 逐字不变，且 store 没有任何来源
特判——`file`、`skills`、`notes`、MCP server 场景 全都只是按 id 解析的已注册场景。


## runState 的生命周期（issue #1261，store v2 阶段 2-d）

run-state 的**快照通道已删除**。`TranscriptStore` 上不再有 `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四个契约方法，`<runId>.state.json` / `<runId>.status.json` 两份侧车也不再有。

生命周期现在只剩三个面：

1. **durable 账本**——轮记录、消息行、折叠行、恢复行、`events` 行。`events` 承载不可重算的事实，其余事实在续跑时从账本重算。还可能续跑的 run，请不要删它的 `events` 行。
2. **内存态 run state**——引擎每轮重建，并以 `runState.rendered` 注入模型；同一个对象作为 `result.runState`（抛错路径上是 `error.runState`）交给宿主。它是 run 内的值，不再是落盘形状。
3. **宿主自己的状态**——引擎不再写任何 run 状态。请自行派生：跑出结果时按 `result.verification.status` 记 `succeeded` / `unverified_error` / `guard_error`；抛错时按 `error.termination.reason` 记 `aborted` / `failed`。`RUN_TERMINAL_STATUSES`、`RUN_CLEANUP_SAFE_STATUSES` 与 `streamCleanupEligible` 仍是流清理判据的词汇表。

轮记录不再带 `runState` / `runStateMeta`，`deterministic.eventsWatermark` 一并删除。仍在实现那四个已删方法的 store 依然被接受（多出来的属性被忽略），但没人会再调它们。


## 待办输入队列 —— 宿主「只收件」、引擎物化（issue #1277；store v2 阶段 3-b，方案 C）

**调用点 opt-in、零破坏。** `appendUserTurn(store, options)` 新增 `options.mode`。缺省（`"row"`，或不传）就是 3-b 之前的旧行为，**逐字不变**——它分配 `(round, seq)`、复用 `max(round)`、先结算悬空 `tool_use`、写一条轮通道宿主行。每个既有宿主与 `crash-resume` golden 夹具都走这条缺省，分毫不动。传 `mode: "pending"` 切到**方案 C**：宿主**只收件**——经 `store.appendEvent` 往 `events` 通道追加一行 `kind: "input-pending"`，payload `{ extId, message, ts }`，**不碰 `messages`、不碰轮号、不结算悬空 `tool_use`**（结清归引擎物化步，它持有宿主看不见的轮内私有状态）。`extId` 传了 `messageId` 时是 `String(messageId)`，否则是一次性的 `anon-<uuid>`。这条腿的返回是 `{ key, dedupKey: "input-pending:<extId>", extId, pending: true, round: null, written, record }`——`round` 为 `null`，因为收件不分配轮号。store 缺 `appendEvent` 时这条腿**响亮抛 `TypeError` 点名 `appendEvent`**（落盘前就抛）。

**引擎在开轮前物化。** 每个轮边界——崩溃现场结清（`restoreResume`，进圈前）之后、本轮调模型之前——引擎读 `loadEvents`、收集**未物化**的待办（其 `extId` 尚未成为 `messages` 通道行的那些），逐条写成 `messages` 行：`round = 正要开的那一轮`、`seq` 从该轮自己的计数器 `0` 起、`origin: "host"`；同时把这条消息 push 进内存 `messages`，让模型本轮看见。`persistence: "none"` 时引擎一个读口都不碰，物化自然不发生（没有 store 可物化）。无待办时物化是 no-op，普通 run 逐字节不变。

**不变量（方案 C 存在的理由）。**
- **C1 ——「取待办 + 写消息」原子 / 提问恰一次。** 待办事件行只追加、永不删除；「已消费」是**派生谓词**（该待办的 `extId` 是否已作为某条 `messages` 行的 `extId` 在场）。于是物化经 `appendMessage` 写，其 `extId` 唯一性让重放幂等——崩溃重放既不重问也不漏问。不存在「先撤回再消费」这个会出错的两步窗口。
- **C2 —— 全新启动也消费。** 同一步物化在 fresh 与 resume 两条路径都跑；不按启动种类分支。
- **C3 —— 引擎自己读账本的口不得混入投影。** `load()` 把未物化待办投影在**尾部**，伪行带 `pending: true` + `extId`（宿主/显示仍看得见「还有一句在等」）；但引擎重建对话前会剥离每一行 `pending: true`，且 `loadMessages()`（引擎重播种所读的 messages 原始通道）从不含伪行。投影是给宿主视图的，引擎读口保持干净。
- **C4 —— 空账本续跑可用。** 没有已物化消息、但有未物化待办时，续跑不再抛 `resume: 无可恢复记录`（引擎把它物化进 round 1），且续跑轮号推导加了 `0` 地板，空记录集得 round 1 而非 `-Infinity`。

**宿主可观察的两处行为变化（仅 `mode: "pending"` 这条腿）。**
1. 宿主以 `mode: "pending"` 预写追问、再崩溃续跑的场景，声明 `replay: "safe"` 的工具现在跨崩溃与续跑被重放**两次**（0 → 2 次）——因为追问现在由引擎物化进续跑那一轮，而不再是首个 run 已答过的既成预写行。依赖「崩溃边界上恰执行一次」的 `replay: "safe"` 工具要重新计入这一点。
2. **在崩溃现场、续跑之前调 `load()`，不再是一段已收口的对话。** 方案 C 下追问在引擎物化前只是 `input-pending` 事件，故续跑前的 `load()` 把它显示为尾部一条 `pending: true` 伪行，而非已与答案配好序的宿主轮。只在续跑 run 抵达收口态之后再读 `load()`（或把 `pending: true` 行当作「尚未被提问」）。

**升级指南。** 不传 `mode`（保持缺省）即留在 3-b 前那条腿，零改动。要采用方案 C：给 `appendUserTurn` 传 `mode: "pending"`，读侧照旧用 `load()`/`loadMessages()`（投影与 C1/C3 剥离都替你做了）；读 `load()` 的展示/UI 代码若只要已收口的消息，就跳过 `pending: true` 伪行，也可把它们显示成「排队中、尚未回答」。`mode: "pending"` 这条腿现在要求 `store.appendEvent`。
