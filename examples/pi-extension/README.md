# erix_run — pi extension（pi 调度 erix 修代码）
> 语言：中文（本文件只有中文版，没有英文对照）。

把 **erix-agent 的 `runToolLoop` 内嵌成 pi 的原生工具**：pi（人机协同侧）把一个自包含的编码
子任务交给 erix（无人值守 headless 运行时），erix 在指定目录里跑完整的多轮工具循环（读写文件、
执行命令、压缩上下文），终局以结构化载荷交回 pi 模型。

这是「pi = 交互式 agent，erix = headless agent，互补而非竞争」（见仓库根 `AGENTS.md` §1）的落地形态：
**pi 负责编排与人机界面，erix 负责一次完整的无人值守执行**。

## 文件

| 文件 | 作用 |
|---|---|
| `erix-run.ts` | pi 扩展本体：`defineTool` 注册 `erix_run`、参数 schema、分流（同步 / 异步派工 / `action` 查询）、进度通道（`onUpdate`）、完成通知投递与生命周期接线。**结果形状不在这里**（→ `erix-run-format.js`） |
| `erix-run-core.js` | 纯逻辑：库装载、配置装配、`runToolLoop` 选项装配、事件→进度、终局载荷组装。**不 import pi**，`node --test` 可测。终稿核验的开关与**账本读口**（`readLedgerEvidence` / `deps.finalGuardLedger`，#797）在这层，谓词本体不在 |
| `erix-run-format.js` | **结果形状层（issue #237）**：`outcome` / 同步载荷 → `AgentToolResult`（`content` / `details` / `structuredContent` / `isError` / `usage`）。按 `kind` 组装 `details`，只放纯数据，**`details` 必须可 JSON 序列化**这条由它保证。同样**不 import pi**，`node --test` 可测 |
| `erix-run-jobs.js` | **异步执行层（issue #234）**：job 注册表 + `status.json` 落盘（tmp + rename 原子写，写失败开 `deps` 注入缝，#237 R4）+ 立即返回句柄 + `action` 面（`status`/`result`/`list`/`cancel`）+ run 级超时看门狗 + 完成投递去重注册表 + 唤醒策略。同样**不 import pi** |
| `erix-run-final-guard.js` | **#314：终稿核验的谓词层**（零依赖：不 import `src/**`、不读配置、不碰网络）：四段存在性、**基点溯源**（#797 起：证据面 = **存活窗口 ∪ 本次 run 的账本**，见下文「证据面」）、比值提醒、成本计数 `tally`、`summarizeFinalGuard`（含证据面那段尾巴）。开关与透传在 `erix-run-core.js` |
| `erix-run-parent-wake.js` | 唤醒父会话的双分支（idle 真触发 / 忙时追加 + `deliverAs:"steer"` 排队）+ `WAKE_PENDING_MS` pending 窗口 + `Symbol.for` WeakMap（`/reload` 不丢）。**逐分支对照** `pi-subagents` 的 `src/shared/parent-wake.js`（全文 46 行，分支结构一一对应，另多一个测试用的 `peekReservation`），**不 import pi** |
| `erix-run-liveness.js` | **#875：向 pi-web 申报会话活性**（`globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`）——宿主按 `isRunning() \|\| hasActiveProvider({sessionId, sessionFile})` 决定空闲回收，后台 run 从会话角度**不算 running**，不申报就必然被回收（终局通知只能记 `delivery:"orphaned"`）。返回的 `release` **幂等**且**绑单次注册**（不读任何可变的会话 id ⇒ 迟到的事件放不掉后来者的 lease）；**registry 缺席时（pi CLI / 老版本 pi-web）降级为今天的行为**（`{registered:false, release:noop}`，不抛、不自己造表）。判据 = `ACTIVE_JOB_STATUSES` 里的 job ∪ 还有待投递重试的 job（`sessionHasLiveWork`），口径只有一份。**不 import pi**，`node --test` 可测 |
| `index.ts` | 目录形态的入口（pi 把「含 `index.ts` 的子目录」当成一条扩展加载） |
| `../../test/examples/erix-run-core.test.js` | core 单测（fake provider / 注入 fake lib，全离线）；**#797 的 H1–H6** 是「证据面 = 存活窗口 ∪ 账本」的宿主格（预置折叠前取证行 ⇒ `verified`；**同一棵 fixture 只关掉账本回落 ⇒ 重新红**；账本 0 命中 ⇒ `not_in_ledger`；无折叠行 / 读失败 ⇒ 逐字回到今天；默认关 ⇒ 一条读口也不建） |
| `erix-run-final-guard.test.mjs` | **#314：谓词层单测**（四段存在性 / 基点溯源 / 比值提醒 / 成本计数 / `summarizeFinalGuard`）；**#797 的 P1–P6** 钉证据面回落：只在账本里 ⇒ `accept` 并记 `source:"ledger"` / `round` / `survivesLastCompaction`，两处都找不到 ⇒ `notInLedger`，账本不完整 ⇒ **不许下 0 命中的结论**，`ledger` 不给 ⇒ 判定与返回形状逐字照今天 |
| `../../test/examples/erix-run-async.test.js` | **#234 异步面单测**：立即返回、`status`→`result` 生命周期、`cancel` 终局 `aborted`、`status.json` 落盘与跨 `/reload` 回落读盘、去重注册表、parent-wake 两条分支 + pending 窗口 + reload 安全、run 级看门狗、`quiet` 唤醒策略；**#276 八条**钉住「异步终局视图覆盖同步结果的每个字段」（字段表从 core 载荷构造器派生、`UNPROJECTED_SYNC_FIELDS` 恒空、`result`/`status`/`status.json` 三处同形、未终局零值形状、句柄/摘要子集钉死）；**#654 七条**按会话隔离投递句柄与投递可观测性；**#658/#875** 一条钉 `shutdown` 按会话归属收口**且看门狗归 run**（A 的 `session_shutdown` 不动 B 的任何定时器，A 自己的看门狗连 `quit` 也不摘 ⇒ 到点仍写 `aborted`）；**#875 S2 三格**（主判据）钉定时器归属：`reload` 一根都不摘**且那一档真的投成 `sent`**、`quit` 只摘投递重试**且留下的看门狗真的把 `aborted` 写进 `status.json`**、`requeueOrphaned` 现在也收 `failed` **且仍受「只补一次」上界**；**#659** 八条钉有界重试（假时钟推三档）/ `isPending()` 的补偿回路（`agent_end` 与 `session_start`）/ `sent` 的上界 / reload 窗口内的失败事实 / `no-owner` 的根因 / 顶层 `resume` 坐标 |
| `../../test/examples/erix-run-liveness.test.js` | **#875 会话活性申报单测**（全离线）：假 registry **照抄宿主 0.13.0 `pi-web:lib/session-liveness.ts` 的校验与簿记口径**（`name` / `sessionId` / `sessionFile` 非空、`isActive` 是函数，任一不满足就抛；provider 按 `Symbol(name)` 键；`release` 幂等），并**额外**按本层自己更严的 `name` 字面（`^[A-Za-z0-9_-]{1,64}$`）挡一遍 —— 宿主 `register` **只校非空**，那条正则在宿主里是另一处的 `HOLDER_PATTERN`，不是 provider 名校验；14 格钉住「正常注册 / 幂等释放 / 迟到的释放动不了后来者的 lease / registry 缺席不造表 / `version !== 1` 当它不存在 / 坏参数不劳驾宿主 / 宿主抛异常不降级成异常 / 空 `sessionFile` 不许递 / `notifyRetry` 那段窗口也算活 / 多会话隔离」 |
| `../../test/examples/pi-web-liveness-contract.test.js` | **#875 契约测试：拿宿主的真代码当参照**（上一单的假 registry 是**手抄宿主口径**写的，它证的是「我抄对了」而不是「宿主真按这个判」——两边错在一起就是自证）。参照物是 `fixtures/pi-web-session-liveness-e533d9b3.ts`（住在**根 `fixtures/`**，不在 `test/fixtures/`：裸 `node --test` 会把 `test/` 下每个文件当一个测试文件白跑一格，而那正是静态守卫「test/ 下不放会被收集执行的支撑文件」要挡的那一类）：宿主 `pi-web:lib/session-liveness.ts` 在 `e533d9b3` 的**逐字拷贝**（一个字节未改），捕获点与 sha256 记在同名 `.json` 的 `_meta` 里，由 `fixtures/capture-pi-web-liveness-875.mjs` 现采（硬校验宿主 HEAD == 捕获点、工作树干净、源可读）——那份 `.ts` 零 import，宿主的 `getRegistry()` 在**模块顶层**跑，`import()` 那一刻它自己把注册表挂上 `globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`，所以这里**没有假 registry**、也不在 `beforeEach` 里删那个键（删了宿主不会重建）；9 格钉住「fixture 字节 == 登记的 sha256、我们抄的注册表键 == 宿主导出的常量、我们的读口认的就是那张真表 / 真注册 / 我们的 `sessionHasLiveWork` 被宿主真实现消费且随 job 状态转假 / `notifyRetry` 那段窗口也算活 / `release` 生效且幂等 / 多会话隔离 / `sessionFile` 匹配维度真递到了宿主 / 坏参数被前置校验挡在门外（先现场证明宿主 `validateProvider` 对空 `sessionId` / 非函数 `isActive` 真会 `throw`；另配一个**不往宿主任何东西里写**的判别器 —— 宿主对 `name` 只校非空（带空格的 provider 名它照收），而 `^[A-Za-z0-9_-]{1,64}$` 是本层自己加的，所以这一格能红只可能是本层那道 name 校验挂了；配合法 `name` 的对照组，以及拿宿主自己导出的注册口量出来的「宿主确实接受带空格的 provider 名」）/ 宿主 `isActive` 抛错时 fail-safe 保留会话（并要它确实记了那条日志）」——**文件级 skip 闸**：运行时缺 type-stripping 时整文件只注册**一条** skip（不是 9 条，否则会把整套顶穿登记的 skip 上限），支持时 9 格全跑、`# skipped 0`（两个读数都是实测） |
| `../../test/examples/erix-run-core.smoke.test.js` | 真机冒烟（一次真 relay 调用，默认跳过） |
| `../../test/examples/erix-run-pi-load.test.js` | 用 **pi 自己的装载器**（jiti + 虚拟模块）加载 `.ts`，断言注册成功、失败路径不抛错；#237 之后还拿**真 `execute()`** 把每条返回路径的 `details` 序列化一遍 |
| `../../test/examples/erix-run-resume.test.js` | **#207 R2 续跑单测**：第一次 run 停在 `max_rounds_cap` ⇒ 第二次从账本接着跑（历史 / 轮号 / 账本都不重置）、纯续跑不追加用户轮、三种坐标（transcript / `runId`+`sessionDir` / `status.json`）指到同一份账本、坐标不存在 / 空账本 / 坏 `status.json` 的明确报错、`bad_params` 形状校验、异步面「`status.json` 即续跑坐标 + job 沿用原 `runId`」 |
| `../../test/examples/erix-run-details.test.js` | **#237 R2：`details` 必须可 JSON 序列化**。对 `started` / `status` / `result` / `list` / `cancel` / `unknown-run` / `error` / `crashed` + **同步终局**逐条断言 `JSON.stringify(details)` 不抛、`content[0].text` 非空、`details` 只含 plain 数据（+#276：视图带了嵌套 `diagnostics`/`verification` 后仍不触发 `detailsDropped`，失败终局的文本面要点名 `termination.errorCode`）（无函数 / 定时器 / promise / 循环引用），并把每个 `kind` 的键集合钉死 |
| `../../test/examples/plain-data.js` | 测试侧**独立实现**的「活对象」扫描器与 `assertMachineReadableResult`（故意不回读生产码的守卫，否则两边错在一起就是自证） |
| `erix-run-e2e.test.mjs` | 本目录的**真模型端点 e2e**（`ERIX_E2E_MODEL=1` 才跑，闸门关着一律 skip；闸门开着而配置/凭据/端点不可用则**红**）：真 run 的终局四件套 + transcript 新形状 + 进度行带耗时（`#284/#285`）、显式 `finalGuard` 后 `verification` 不再是 `skipped`（`#314`）、以及 **`#654` 多会话**一格——同一个扩展工厂对 A/B 两个会话各调一次、**两个会话先注册完（A 先 B 后）再派工**（#670 第 2 格：注册顺序在派工之前就定死 ⇒ 「run 比 B 快」的假绿窗口从结构上不存在），断言完成通知只回到 A（`notifyTargetSessionId` / `delivery:"sent"` / B 收件箱为空 / `status.json` 里 `delivery`、`notifyTargetSessionId`、`deliveryNote` 恒在场）。另有一段**始终跑、不联网**的确定性回归（`formatLoopEvent` 的耗时读法、`#373` 的窗口账、选项名闸、以及多会话格的**形状自证**：零延迟结算下「取最后注册的句柄」与「按 owner 查」仍可区分） |

## 安装

pi 的扩展目录是 `~/.pi/agent/extensions/`（用户级）或项目内 `.pi/extensions/`。扩展需要**两个文件在一起**
（`erix-run.ts` 会 `import "./erix-run-core.js"`），所以按目录装：

```bash
# 方式 A：软链整个目录（开发期最省事，改代码后 /reload 即生效）
mkdir -p ~/.pi/agent/extensions
ln -s "$(pwd)/examples/pi-extension" ~/.pi/agent/extensions/erix-run

# 方式 B：整目录拷走（发版后）
cp -r examples/pi-extension ~/.pi/agent/extensions/erix-run
```

目录里有 `index.ts`，pi 会把整个目录当成**一条**扩展加载（不会把 `erix-run.ts` 再加载一遍）。

开发态也可以不落盘，直接指文件：

```bash
pi --extension ./examples/pi-extension/erix-run.ts
```

> **为什么 `.ts` 在 pi 里能用**：pi 用 jiti 加载扩展，并把
> `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai` / `typebox` 作为虚拟模块注入
> （`dist/core/extensions/virtual-modules.js`）。本仓零依赖，这些包名在仓库里根本不存在，
> 所以直接 `node -e "import('./erix-run.ts')"` 会以 `ERR_MODULE_NOT_FOUND: Cannot find package '@earendil-works/pi-ai'` 失败。
> 两条离线加载路径都已实测：
> ① **真装载器**（`test/examples/erix-run-pi-load.test.js`，用 pi 自己的 `dist/core/extensions/loader.js`，装了 pi 才跑）；
> ② **Node 自带类型剥离 + `module.register` 的 resolve 钩子**（`test/examples/erix-run-async.test.js` 的 #654 一节）：
> 把上面三个裸包名解析成三行桩，于是 `import()` 能加载**同一份**扩展模块，多个假 pi 各跑一次 factory、
> 各发一次 `session_start`——「多会话宿主」那条缺陷只能这样离线复现（pi 的装载器不让你换 `pi`）。

### 让扩展找到 erix-agent 库

内层 run 需要 `runToolLoop` / `createOpenAIProvider` / `createJsonFileModelConfigProvider` /
`createMemoryTranscriptStore`（要落盘还要 `createFileTranscriptStore`），以及内置工具装配 `bin/tools.js`。装载顺序（写死在 core 里）：

1. **`ERIX_AGENT_LIB`** 指向本仓检出：目录（自动补 `src/index.js`）或直接指 `src/index.js`。
   ```bash
   export ERIX_AGENT_LIB=/home/eric/projects/erix-llm-kit          # 或 .../erix-llm-kit/src/index.js
   ```
   指向的路径找不到 / 入口缺少必需导出时，报 `lib_missing` 并把「尝试过哪些来源、各自失败原因」
   写进错误消息（不崩 pi）。
2. **裸包名 `erix-agent`**（发版 + `npm i -g erix-agent` 或在 pi 的扩展目录旁放 `package.json` 后）。
   此时包根目录由 `import.meta.resolve("erix-agent")` 反推，再用 `file://` URL 直接加载
   `<pkgRoot>/bin/tools.js`。

发版之后 `ERIX_AGENT_LIB` 就可以省掉；未发版时它是**必填项**。

## 参数

| 参数 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `task` | 派工必填 | — | 交给内层 run 的**自包含**任务描述。内层看不到本次 pi 会话历史，必要上下文必须写进 `task`。⚠ #234 之后它在 schema 层**不再硬 required**（`action:"status"` 这类查询调用不带它），必填性改由运行时守：缺了就当场 `ok:false` + `error.code:"bad_params"` |
| `cwd` | 派工必填 | — | 内层工作目录，必须是**已存在的绝对路径**（只认 `~/` 前缀：`~/x` → `<home>/x`；`~\x` / `~x` 原样不动，见下方 ⚠）。相对路径直接判 `bad_params` |
| `maxRounds` | | `8` | 内层工具循环轮数预算（1..100）。**≥16 会自动开启 judge**（与 `bin/cli.js` 同一策略，`ERIX_NO_REFLECTION=1` 可关） |
| `strategy` | | 引擎缺省 | **已删的扁平选项**（#261127-12 删名字形态）：传了不解析、不转发。引擎缺省即内置 `fold-llm`（注入默认 summarizer），折叠不会因此关闭；机械策略（零 LLM）仍以对象形态存在于引擎内部，但本扩展不再按名字暴露。见 `docs/host-consumer-contract.md`「Compaction strategy selection」 |
| `timeoutMs` | | `600000`（10 分钟） | 硬超时，1000..21600000。到点 `abort` 内层 run 并在返回里标注 `timeout: true` |
| `model` | | 槽位里的 model | 覆盖 `slots.default` 的模型名（endpoint / apiKey 仍走该槽位） |
| `sessionDir` | | 不落盘 | **过程落盘目录**（绝对路径，只认 `~/` 前缀展开；不存在则递归创建）。给了它就把内层 transcript 落到 `<sessionDir>/<runId>.jsonl`、judge 决策落到 `<sessionDir>/outputs/<runId>/judge.log`，并在返回的 `artifacts` 里给出真路径。坏目录（指到文件 / 不可写）归一成 `bad_params` 终局 |
| `transcript` | | — | `sessionDir` 的同义写法：`"file"` → 缺省目录 `~/.erix/transcripts`；其它非空串按目录路径处理；`"memory"` / `"none"` / `"off"` → 显式不落盘。两个都给时 `sessionDir` 赢 |
| `maxExtensions` | | 引擎缺省 `2` | 扩轮上限，落到引擎的 `reflection.maxExtensions`（#498 S6 起装配位置是 `config.run.reflection`，见下文「参数 ⇒ 引擎选项的落点」）。**`0` 是有效值 = 关掉扩轮**（引擎侧是 `>= 0` 判断，所以本层不能用「正整数」卡它）。非法值（负数 / 小数 / 非数字 / >1000）归 `bad_params` |
| `maxRoundsCap` | | 引擎缺省 `256` | 扩轮后的总轮数硬顶，落到 `reflection.maxRoundsCap`（正整数；引擎会抬到不低于 `maxRounds`）。上限 100000 |
| `extensionStep` | | 引擎缺省 `max(8, ⌊maxRounds/2⌋)` | 每次扩轮加的轮数，落到 `reflection.extensionStep`（正整数，上限 10000） |
| `finalGuard` | | **`false`** | **#314：终稿核验开关。`true` = 把 `finalGuard` 回调交给 `runToolLoop`**（#498 S6 起的规位是 `capabilities.hooks.finalGuard`），终局 `verification` 才可能是 `verified`；默认关 ⇒ 递过去的 options 里连这个键都没有（不是写 `undefined`），`verification` 恒 `skipped`。只认真布尔：`"true"` / `1` 归 `bad_params`（详见下文「终稿核验 finalGuard」） |
| `finalGuardTimeoutMs` | | `10000` | 单次 guard 等待上限（200..600000）；**只在 `finalGuard: true` 时有意义**，没开却传 ⇒ `bad_params`。**不靠引擎默认的 30000**，理由见下文坑 ①。⚠ 它**同时**是交付物判据的超时（引擎复用同一个旋钮，不新增配置）：一次 attempt 的最坏等待 = 判据条数 × 该上限 + guard 上限 |
| `requireDeliverable` | | **`false`** | **#391：交付物机器判据（命名开关）。** 为 `true` 时启用一条磁盘事实判据——「本次 run 用写工具声明过的每个路径，收尾时都必须真的在盘上」（读 `fileWrites` 原始路径，不是 40 码点摘要）。判据跑在 guard **之前**：guard 说 `accept` 而判据没过 ⇒ `verification.status = "unverified"` + `reason: "deliverables_failed"`（机器证据压过 guard 意见），`termination.reason` 不变。**必须与 `finalGuard: true` 同用**（判据是拦 `accept` 的闸门，没有 guard 就没有闸门；单独开是 `bad_params`，不静默空转）。只认真布尔。判据本体复用 `bin/final-guard.js` 的 `createDeliverableChecks()`；**本工具不开放宿主自定义 `check` 函数**——跨扩展边界传函数不安全（pi 的扩展装载面与 `details`/`structuredContent` 都要求纯数据），所以这里只给「用不用」这个命名开关，不给你塞谓词。⚠ **它判的是「你说过要写的东西还在盘上」，模型什么都不声明时空集合恒真 ⇒ 一次工具都没调也能 `verified`**（#391 回帖实测）；要「这次必须交付 report.md」请用 `deliverablePaths`（见下文「交付物判据的两种语义」） |
| `deliverablePaths` | | — | **#391：命名交付物判据（`string[]`，1..20 条）。** 每条一个判据：**这次任务必须交付的这个文件**收尾时必须在盘上。与 `requireDeliverable` 是**两种语义**（不是同一个开关的细化，见下文「交付物判据的两种语义」）：这一条不读模型说了什么，只读你声明的清单 ⇒ 模型一次工具都没调也照样判不过。相对路径按本次 run 的 `cwd` 解析（引擎不 join，它把宿主传的 `cwd` 原样放进 payload）；绝对路径不需要 `cwd`。非数组 / 空串 / 空数组 / 超 20 条 / 重复路径 ⇒ `bad_params`（**宿主侧就挡**，不等引擎 `TypeError`）；**必须与 `finalGuard: true` 同用**。成本：每条判据让每次 attempt 的上限再加一个 `finalGuardTimeoutMs` |
| `judgeDoneAdvisory` | | **`false`** | **引擎 `reflection.judgeDoneAdvisory` 的透传口（#322）。** `true` = 中途治理（judge）判定「目标已达成」时，把它那句评审意见作为**一条普通用户文本消息**在下一个安全点递给内层模型（于是模型能知道「为什么说它已经做完了」）。**那是软提示，不是硬停止**：不打断当前轮、不拦工具调用、不提前收尾，`termination.reason` 也不因它改变（模型收到后继续干活是允许的）。只认真布尔：`"true"` / `1` 归 `bad_params`；**没传就不下发**（引擎缺省 `false`，本层不替它造默认值）。与三个扩轮参数同一条 judge 闸门，没生效时 `diagnostics.reflection.judgeDoneAdvisory` 会写清（见下方 ⚠） |
| `async` | | `false` | **#234：`true` = 派工即返回句柄**（主会话不阻塞），内层 run 在同进程后台跑，终局经通知回到本会话。缺省 `false` = 原有同步语义逐字不变。句柄形状：`{runId, status:"running", cwd, model, maxRounds, timeoutMs, sessionDir, statusPath, quiet}` |
| `quiet` | | `false` | 只在 `async:true` 时有意义：**成功的完成不唤醒**父会话（只落 `status.json`），失败 / 中止仍然唤醒。一次派一批切片时用它免得把主会话打断成筛子 |
| `action` | | — | `status`（当前状态 + 终局四件套）\| `result`（完整终局：四件套 + `artifacts` + **终稿正文 `finalText`**，#261）\| `list`（本进程已知 run 的摘要表）\| `cancel`（把 `signal` 打进内层，终局记成 `aborted`）。`status`/`result`/`cancel`/`steer` 要带 `runId`（`list` 不用）|
| `message` | | — | 只在 `action:"steer"` 时有意义：要注入给**内层 run** 的那句话（非空字符串；缺它或只含空白 ⇒ 当场 `bad_params`）。见「轮边界转向」（issue #753 C2）|
| `runId` | | — | `action` 要操作的 run id（就是 `async:true` 返回句柄里的 `runId`）|
| `resume` | | — | **#207 R2：从一个已有 run 的账本接着跑**（不传 = 起一次全新 run）。三种坐标只认这三种：① `status.json` 的绝对路径（自带 `runId`/`sessionDir`/`cwd` ⇒ 最省事）；② transcript 的绝对路径（就是终局 `diagnostics.resume.handle` 给的那个值）；③ `runId` 字符串（**必须**同时给 `sessionDir`）。②③ 不带工作目录 ⇒ 还要传 `cwd`（① 可以省）。坐标不成立一律**明确报错**（`resume_not_found` / `bad_params`），**不会静默起新 run**。详见下面「续跑 resume」 |

> ⚠ **`~` 展开只认正斜杠 `~/`（#194）**：`~` → home、`~/x` → `<home>/x`；`~\x`（反斜杠）与
> `~x`（未知用户前缀）**原样返回、不展开**——与库内文件工具的 `expandHomePath`
> （`src/tools/file-tools.js`，CLI 的文件工具 readFile/tree/edit/writeFile/glob/sqlite_query 也走它）同一条口径（`~\x` 不是「Windows 风格的家目录」：
> POSIX 下反斜杠是合法文件名字符，把它当分隔符就是给模型一条「有时能用」的陷阱）。`cwd` / `sessionDir` 传 `~\x` 会因为它不再是绝对路径而当场 `bad_params`，
> 不再静默落进 `<home>/x`。这条同口径由 `test/examples/erix-run-core.test.js` 拿**真库函数**逐一相等钉住。

> ⚠ **三个扩轮参数只在 judge 真的跑了时才生效**：引擎只在 `nearLimit` 且 judge 给了布尔 `extend` 时才读它们，
> 而本层的 judge 闸门是「`maxRounds ≥ 16` 自动开，`ERIX_NO_REFLECTION=1` 关」（与 #207 之前逐字一致）。
> 闸门关着时三个参数**整体不下发**，返回里 `diagnostics.reflection.enabled` 是 `false`、
> 模型可见文本里会多一行「扩轮参数未生效」——本层不顺手替你打开 judge（那会改变成本）。
> 同一条闸门也管 `judgeDoneAdvisory`：judge 没跑就没有「中途判定达成」这件事，届时 `reflection` 整块是 `false`、
> 这个开关**不会被塞进去**，而 `diagnostics.reflection.judgeDoneAdvisory` 会写 `{requested:true, enabled:false, reason}`
> 并多一行「judgeDoneAdvisory 未生效」（不许拿「我传了」当成「它生效了」）。
> 另：`maxRounds` 的 1..100 是**入参校验上限**，不是引擎的总轮数上限（扩轮后由 `maxRoundsCap` 说话）。

### 参数 ⇒ 引擎选项的落点（issue #498 S6）

**参数名与语义一个字都没变**（上表就是全部入参，schema 在 `erix-run.ts`）；变的是**这一层把选项递给引擎时的形状**：
数据走 `config.*`、回调走 `capabilities.*`，顶层只剩端口对象 / 信号 / 错误出口。迁移前的扁平写法
（`options.maxRounds` 之类）**已经不存在**——同一个键既写扁平又写 `config.*` 会记一条
`config_override_conflict`（引擎把「一个旋钮两个真相来源」报出来，不静默取胜者）。

| 参数 | 引擎侧看到的选项 | 本层递给引擎的位置 |
|---|---|---|
| `task` / `cwd` / `maxRounds` / `timeoutMs` / `strategy` | 同名扁平键 / `context.strategy` | `config.metadata.task` / `config.run.cwd` / `config.run.maxRounds` / `config.timing.timeoutMs` / `config.folding.context.strategy` |
| `maxExtensions` / `maxRoundsCap` / `extensionStep` / `judgeDoneAdvisory` | `reflection.*`（judge 闸门关着时整块不下发） | `config.run.reflection.*` |
| `finalGuard` | `finalGuard`（回调） | `capabilities.hooks.finalGuard` |
| `finalGuardTimeoutMs` | `finalGuardTimeoutMs` | `config.guard.finalGuardTimeoutMs` |
| `requireDeliverable` / `deliverablePaths` | `deliverables`（`{name, check}` 数组） | `capabilities.checks.deliverables` |
| `sessionDir` / `transcript` / `async` / `quiet` / `action` / `model` | —（本层的落盘与异步面，不是引擎选项） | 不进 `runToolLoop` |
| `runId` | `runId` | `config.run.runId`（**会**进引擎选项：它是 run 自己的 id，`finalGuard` / `deliverables` 载荷与落盘文件名都读它）|
| `resume` | `resume` | `config.run.resume`（#207 R2：续跑开关，只在宿主传了 `resume` 时出现；**不传就连这个键都没有**。扁平 `resume` 已在引擎侧退役）|

留在顶层的只有 `provider` / `executeTool` / `store` / `signal` / `diagnostics`：它们是引擎的适配器端口对象、
中止信号与错误出口，能力面**没有**它们的规位（`capabilities.ports` 只收壳内实现，不收适配器端口对象）。
`examples/pi-extension/erix-run-config-migration.test.mjs` 把这张表变成机器判据：逐键去向 +
「展开后的有效选项与迁移前逐键相等」+ 三条反向证 + **两次**离线端到端（真引擎 + 本地脚本化上游：同步与异步两条路各一次）。

## 过程落盘与审计面（issue #207）

**缺省一个字节也不写**：不传 `sessionDir` 时内层 store 仍是 `createMemoryTranscriptStore()`，
既不建目录也不接 judge 观察者（与 0.18 及之前逐字一致）。给了目录才换成库的
`createFileTranscriptStore({ dir })`（从包根导出取，不新造落盘管道；宿主注入的
`deps.createStore` 仍然优先）。目录布局照仓库 `AGENTS.md` §6：

```
<sessionDir>/
├── <runId>.jsonl                    # 每轮记录（含 judge 决策字段、runState、工具输出归档）
├── <runId>.state.json / .status.json                # 引擎自己的 run-state / 终态
├── <runId>.recovery.jsonl / .partial.jsonl          # 恢复行账本 / 未完成轮次的部分写（引擎写，续跑靠这些 + 上面的 .jsonl）
# 注：run snapshot（旧 `<runId>.snapshot.json`）已随 0.33.0 退役，引擎既不写也不读
└── outputs/<runId>/
    └── judge.log                    # judge 决策 JSONL + 末行 run_outcome 终局汇总
```

- **`judge.log` 的位置与 CLI 默认一致**（`transcripts/outputs/<runId>/judge.log`）。CLI 那对
  `--judge-log` / `ERIX_JUDGE_LOG` 覆盖**本层不读**：宿主环境里一个无关的 CLI 变量不该把
  `erix_run` 的审计面搬到别处去，位置只由 `sessionDir` 决定。
- **记录形状**（照 `AGENTS.md` §6 / 契约「Judge record」）：每条带 `runId` + 实际 `model`（judge 走了
  别的评估模型时还有 `judgeModel`），引擎给的字段一个不改、不补占位值；末行是 `run_outcome` 汇总
  （`termination` + `verification`，append 而非回写）。写入器额外加**一条**判别键 `extendDecision`：

  | `extendDecision` | 含义 |
  |---|---|
  | `"yes"` | judge 说了扩（`decision.extend === true`） |
  | `"no"` | judge **明确**说不扩（`extend === false`，引擎 action `decline_extend`） |
  | `"missing"` | judge **没给** `extend` 字段 → 治理层 fail-closed 不扩 |
  | `"invalid"` | 字段在但不是布尔值（引擎解析层不该出现，留作哨兵） |

  这条是为 #207 的原始缺口立的：「judge 说不扩」与「judge 没答所以被 fail-closed 挡住」是两件
  不同的事实（前者是模型的决定，后者是模型没回答），而在原生 JSONL 里前者是 `"extend": false`、
  后者是**缺键**，只读日志的人很容易把它们看成同一件。`decision: null`（parse 失败的 degraded）与
  `run_outcome` 汇总记录**不写**该键。
- **路径怎么算的**：`<runId>` 文件名片段由 `safeRunIdForFile()` 算，与引擎 `src/store/file.js`
  的 `safeRunId()` 逐字同式（该符号没从包根导出，本层零依赖红线只能照抄），同式性由测试拿
  **真引擎函数**逐字符对账钉住——算错就等于往返回里报一个不存在的路径。
- **写不进去不改变终局**：judge.log 建目录 / append 失败只记一次 `diagnostics.persistenceErrors`
  （`channel: "judgeLog"`）并停止后续审计行；已跑完的 run 不会因审计面失败变 `failed`。
- **落盘就是可续跑的前提**：`resumable` 是**事实**（不是能力声明）——只有 transcript 真写出来了才是
  `true`，此时 `diagnostics.resume.handle` 给出续跑坐标（顶层 `resume` 是同一份事实）。语义与用法
  见下面「续跑 resume」。

## 异步执行：派工即返回句柄（issue #234）

`async: true` 把「一次完整多轮 run」从「堵住主会话的工具调用」变成「派工 + 句柄 + 完成通知」。
六条机制**参考** `pi-subagents` 的 UX / 策略，实现由本扩展自己写（本扩展**不 import** 它，所以「逐行照搬」在本仓无法自证；
逐条带上游行号的对照见 `docs/research/2026-10-13-pi-subagents-async-attribution.md`）。唯一一处**实质分歧**是进程模型（见下面「6. 限制」）。

### 1. 立即返回句柄

```jsonc
// erix_run({task, cwd, sessionDir, async:true}) 的返回（实测 5ms 就回来了，见下面时间戳）
{ "runId": "erix-run-2026-10-11T04-31-06.030Z-636c52", "status": "running",
  "cwd": "/tmp/234-e2e-work", "model": null, "maxRounds": 8, "timeoutMs": 120000,
  "sessionDir": "/tmp/234-e2e",
  "statusPath": "/tmp/234-e2e/outputs/<runId>/status.json", "quiet": false }
```

可机读数据在 `AgentToolResult.details`（照 `pi-subagents` 的 `result.details.progress` 口径——上游 `pi-subagents:extension/index.js:137-141`
就是读 `result.details?.progress?.some(e => e.status === "running")` 判「还在跑」的），
**且 `details` 必须是可 JSON 序列化的纯数据**——宿主（pi）会把它序列化进会话记录 / 转发给订阅者，
一旦里面混了活对象，序列化一抛就白烧一轮 auto-retry（见「返回结构」节里的
「`details` 必须可 JSON 序列化（issue #237）」）。
`outputSchema` / `structuredContent` **仍只描述同步终局面**——异步面塑进同一个 schema 就得把
同步终局的那 15 个字段（#277 起含 `verification` 与错误路径的 `error`）全改 optional，把「同步终局一定有四件套」这条承诺改软，不值得。
而「异步视图的字段 ⊆ `outputSchema` 声明的字段」这条包含关系本身由 `test/examples/erix-run-pi-load.test.js`
的锚点守（它回读 `SYNC_RESULT_FIELDS` 那个派生值，不是第三份手抄清单）：上游加一个同步字段而 schema 不补，当场红。
`model` 是宿主请求的覆盖值；没传就是 `null`（= 用配置槽位的模型），不编一个名字。

### 2. job 注册表与 `status.json`

内存 Map（状态机 `queued` / `running` / `completed` / `failed` / `aborted`）**并落盘**：
`<sessionDir>/outputs/<safeRunId>/status.json`（**tmp + rename 原子写**：先写同目录的
`status.json.tmp-<pid>-<时间>`，再 `rename` 到最终名，读者永远看不到半截文件）。选这个落点的理由：
它就在 #207 的 `judge.log` **旁边同一棵树**，不新造布局；而工单给的另一个候选
`<sessionDir>/<runId>.status.json` **已被引擎占用**（实测内容 `{"runId":…, "status":"succeeded", "ts":…}`，
106 B，真机 `ls -R` 可直接看到），放那里就是两个写者撞一个文件。

**写中途失败的三条保证（#237 R4）**：① **旧文件内容不被破坏**（`rename` 没成功就没人动过
`status.json`，读者要么看到旧的完整内容、要么看到新的完整内容）；② **不留 `.tmp-` 残留**
（半截临时文件在 `catch` 里 `unlink`）；③ **不抛**——错误以 `{path, error}` 回报，放进
`job.statusWriteError` → 经 `jobView` 进查询视图与 `details`，模型文本面也多一行
`[status.json 写入失败] …`。所以「写不进去」不会把派工/查询面带崩，但也不会被谎报成落盘成功。
这层原本**零测试覆盖**（把它退化成直接写同名文件，全量测试零红），现在拿
`writeStatusFile(input, deps)` 的注入缝（照 `deps.createStore` 风格；`deps` 可换 `mkdirSync` /
`writeFileSync` / `renameSync` / `unlinkSync`，`createAsyncRuntime({deps})` 一路透传）钉在
`test/examples/erix-run-async.test.js` 的 #237 R4 四条上。

内容包含**终局四件套**（`termination.reason` / `truncated` / `rounds` / `usage`）+ `artifacts`
（**沿用 core 的 `resolveArtifacts` 口径**，宁给 `null` 不猜路径，不另写一份）+ 运行时事实
（`cwd` / `sessionDir` / `timeout` / `aborted` / `progressTail`）+ **投递事实**
（`ownerSessionId` / `delivery` / `notifyTargetSessionId` / `notifyError` / `deduped`，见下面
「按会话隔离投递句柄 + 投递可观测性」）。内层还没给出终局时
`termination` 是 `null`——本层不替引擎发明一个 `reason`。没传 `sessionDir` 的异步 run 只有内存表（查不到跨 `/reload`）。

#### 终局视图的字段覆盖：`syncOnlyFields` 是空集（issue #276）

**主张**：`jobView`（= `action:"status"` = `action:"result"` = `status.json` 的内容，四处共用一个函数）
携带**同步返回的每一个字段**，再加 job 自己的运行时事实。所以下面那份「同步终局载荷」的字段清单
在异步面**逐字成立**（包括 `diagnostics` 整块与 `termination.errorCode`）；
**`syncOnlyFields`（只在同步面有、异步面没的字段）= `[]`，一个也没有。**

这不是「这次记得把 `diagnostics` 加上」，而是结构上不依靠「记得」：

| 层 | 在哪 | 它保证什么 |
|---|---|---|
| 字段表 `SYNC_RESULT_FIELDS` | `erix-run-jobs.js`，**装载期从 core 的 `buildSuccessPayload`/`buildErrorPayload` 现场探出来** | 上游新加一个同步字段 → 这张表当场变长，异步视图跟着投（字段表不是手抄清单） |
| 口径表 `TERMINAL_FIELD_SHAPES` | 同上，只定「这个字段怎么投 / 未终局时的零值形状」 | 口径没登记也不丢数据（未登记字段原样透传，缺位给 `null`），但 `UNPROJECTED_SYNC_FIELDS` 会变非空 |
| 看守 | `test/examples/erix-run-async.test.js` 的 #276 五条 | 字段表 == core 构造器的键集；`UNPROJECTED_SYNC_FIELDS` 恒空；同步结果里出现的每个键在 `result`/`status`/`status.json` **三处**都出现（含一个本层不认识的假字段）；未终局时字段也恒在场 |

为什么修这个而不是只补一个字段：`jobView` 以前是**手抄**投影，而 `runJob` 的返回才是真值源，
同一条病因已经静默过两次——A3（`d14f0f7`：`status.json` 缺 `runId`/`sessionDir`）与 #276
（缺 `diagnostics`，连带 #266 的 `notesLifecycle`；而 `erix-run.ts` 的返回形状与「`ok:false` 先读
`termination.errorCode` / `diagnostics`」那条指导都在向模型承诺它存在）。`status.json` 是
`/reload`、pi 重启后**唯一残留**，所以它丢的字段等于永久丢。

**刻意只给子集的两个视图（它们不是终局面，与 `syncOnlyFields` 无关）**：

| 视图 | 字段 | 为什么刻意少 |
|---|---|---|
| `handleOf`（`async:true` 派工即返回的句柄，**刻意子集**） | 9 个：`runId`/`status`/`cwd`/`model`/`maxRounds`/`timeoutMs`/`sessionDir`/`statusPath`/`quiet` | 派工时**还没有终局**，四件套还不存在；句柄的目的是拿住 `runId` 去查，不是给结果。本单**没动它的语义** |
| `action:"list"` 的摘要行 | 12 个（`runId`/`status`/`cwd`/`model`/`rounds`/`termination`/`ok`/`createdAt`/`finishedAt`/`elapsedMs`/`sessionDir`/`statusPath`） | 一张表列完所有 run，`diagnostics`/`finalText` 会把上下文撑爆；细节走 `status`/`result` |

两者的键集合都有测试钉死（`#234 R1` / `#234 R2` / `#237 R2` / `#276 R2⑤`），改它们必须是有意识的决定。

### 3. `action` 面：为什么是同一个工具加参数

| `action` | 需要 `runId` | 返回 |
|---|---|---|
| `status` | ✅ | 当前状态 + **同步终局结果的每个字段**（#276：与 `result` 同一个 `jobView`，含四件套 / `artifacts` / `finalText` / `diagnostics`）+ 进度尾巴 |
| `result` | ✅ | 同上（四件套 + `artifacts` + `diagnostics` + `progressTail`）**再加终稿正文 `view.finalText`**，且文本面直接附上正文（显示层截到 4000 字；终稿为空时文本里明说「终稿为空」，别让宿主以为只是没刷屏）；查一个已失败的 run 仍算「数据」，但报 `isError` 让模型看得见。⚠ **#261 之前这一支取不到终稿**：`jobView`（= `status.json` 的内容）从不填 `finalText`，而 `erix-run-format.js` 里那一支的条件是 `typeof view?.finalText === "string"` —— 字段根本不存在，条件永不成立（死分支），于是完成通知把宿主引导到 `result`、`result` 却给不出正文（没传 `sessionDir` 时连 `artifacts` 两项都是 `null`）。⚠ **#276 之前这一支也没有 `diagnostics`**（手抄投影拄漏，连带 #266 的 `notesLifecycle`），而工具描述一直告诉模型「`ok:false` 先读 `termination.errorCode` / `diagnostics`」 |
| `list` | | 本进程已知 run 的摘要表 + 活跃数 |
| `cancel` | ✅ | 把 `signal` 打进内层 `runToolLoop`，终局 `aborted`（已结束的 run 报「无需取消」，不假装成功） |

选「同一个工具 + `action`」而不是另注册 `erix_run_status`：**只多一套 schema / 一段 promptGuidelines /
一次 `outputSchema` 声明**就要把同一个注册表的读面拆到第二个工具名上，模型要记两个名字，而本仓
只有一个 job 注册表可查；代价是 `task`/`cwd` 在 schema 层不能再硬 required（必填性移到运行时）。
`action:"status"` 在内存表 miss 时会按已知 `sessionDir` 清单**回落读盘**——所以扩展 `/reload` 之后
仍能查到旧 run 的最后一个已知状态（但旧 run 本身已经被 `/reload` 杀掉了，见下面限制）。

### 4. 完成通知与唤醒（双分支 + pending + 策略 + 去重）

- **只在 `ctx.isIdle()` 时**才走「消息只追加（`triggerTurn:false`）+ `pi.sendUserMessage("erix_run updates above.", {deliverAs:"steer"})` 起一轮」；
  父会话忙时退化成「`pi.sendMessage(msg, {triggerTurn:true})` 原样透传、**不排 steer**」（硬触发会打断它）。
- **`WAKE_PENDING_MS = 10_000` pending 窗口**：被处理掉或失败的唤醒 prompt **不会发 `agent_start`**，
  超窗只能算「那一轮丢了」；窗口内不重复排 steer，`agent_start` 里清位。
- reservation 存 `Symbol.for("erix-run.parent-wake-reservations.v1")` 挂 globalThis 的 **WeakMap（按 `sessionManager` 键）**
  → 扩展 `/reload` 后不丢；`bindSession(ctx)` 在 **`session_start`** 里做（不在 factory）。
- **唤醒策略**：`!(quiet && completed)`——quiet 的成功完成只落状态不吵父会话（否则一批切片会把主会话打断成筛子），
  失败 / 中止仍然唤醒。
- **投递去重**：TTL（10 分钟）+ 容量上限（4096）的注册表，防同一 run 被投递多次（看门狗与内层返回
  两个触发源、`/reload` 后旧实例闭包、宿主重试）；两个常量与 `pi-subagents` 逐字同值。

#### 补偿回路：`isPending()` 真的被生产路径消费（issue #659 第 2 格）

`erix-run-parent-wake.js` 的 `isPending()`（reservation 还在 = 「steer 排了、但还没换来一轮」）
以前**只有测试在调**：定义了判据、丢了消费方。后果就是上游注释自己写的那条风险——被处理掉或失败的
唤醒 prompt **不会发 `agent_start`**，于是 reservation 只能等 `WAKE_PENDING_MS` 超时，那一轮静默丢掉。

现在 `isPending()` 有两个生产消费者，外加 `agent_start` 那一侧的清位，全在 `erix-run.ts` 的生命周期接线里：

| 事件 | 调什么 | 干什么 |
|---|---|---|
| `agent_start` | `agentStarted()` | 唤醒换来一轮了 ⇒ 清位（`sentAt` 与补偿额度一起清） |
| `agent_end` | `rearmIfUnstarted()` | 这一轮跑完但 `isPending()` 仍为 true ⇒ **补排一次 steer** |
| `session_start` | `rearmIfUnstarted()` | `/reload` 窗口里保留的 pending ⇒ 由新实例补排一次（用新 `pi`） |

**有界**：同一个 reservation 只补一次（`rearmed`），新排一条 steer 或 `agent_start` 都会重置它——
否则每个 `agent_end` 都会再排一条，父会话变成永动机。

对照上游（`pi-subagents:` 前缀 = 那个仓的路径，不是本仓）：`pi-subagents:src/extension/index.js` 的
`isActive:` 回调真的在调 `parentWake.isPending()`，`pi-subagents:src/runs/background/notify.js` 另有
`unstartedWakes` / `hasPendingDelivery()`。本仓是同一件事的两面（观察侧补偿），不是新设计。

#### 投失败后的有界重试（issue #659 第 1 格）

`notifySettled` 的三个调用点全在 settle 路径上（内层返回 / 看门狗到点 / `action:"cancel"`）⇒
`claim.settle(false)` 释放的去重位**没有任何第二个调用者会再来一次**。现在的重试契约是**显式**的
（`erix-run-jobs.js` 的 `NOTIFY_RETRY_DELAYS_MS`，README 与代码同一份值）：

| 项 | 值 |
|---|---|
| 档位 | **5s / 10s / 30s 三档**（`[5_000, 10_000, 30_000]`） |
| 重试上限 | **3 次**（连同首次共 4 次投递尝试；最迟在终局后 45s 收口） |
| 每次重投重算什么 | `isIdle()`（投递口每次重新问父会话忙不忙）**与** `ownerSessionId` 的句柄（`/reload` 后新实例登记的句柄能接住） |
| 定时器归谁 | **投递**（`job.notifyRetry`）。清理函数已与看门狗拆开（`clearNotifyRetry` / `clearJobWatchdog`，`clearJobTimers` 只是两者的合集）：`settle` / 看门狗到点 / `cancel` 三处两根一起清；`session_shutdown` 只看归属匹配与否、并按 `reason` 分流（`reload` 不摘，`quit` / `dispose` 只摘这一根）—— **issue #875 S2：它不再与看门狗同一条命**。**不在 factory 里起定时器** |
| 什么时候停 | 投成（`sent`）⇒ 剩下的档撤掉；三档用尽 ⇒ 停手，`delivery` 保持 `failed` |

`status.json` 上的 `notifyRetries` 是「已经排出去过几档」的历史事实（不是「还能重几次」的承诺）。

#### 按会话隔离投递句柄 + 投递可观测性（issue #654）

**现场**：pi-web 在**一个 Node 进程里跑 N 个会话**，扩展 factory 对每个会话各调一次（pi 的
`dist/core/extensions/loader.js` 把 factory 缓存在进程级 `extensionCache`，但 `await factory(api)`
那一处是每会话各调一次）。修前本扩展把唤醒器与 `pi` 放在**模块级单槽**里 ⇒ 后启动的会话覆盖前一个：
**A 会话派工的 run 结算时把通知投到了 B 会话的 `pi` 上**，连「父会话忙不忙」（`ctx.isIdle()`）读的
也是 B 的（「父会话正忙所以退化成 steer」这个分支决策本身读的是别人的忙闲）。

| 面 | 修前 | 现在 |
|---|---|---|
| 唤醒器 / `pi` | 模块级单槽（后到者覆盖） | **factory 作用域局部**，每会话一份；`erix-run-parent-wake.js` 的 `createParentWake` 只依赖注入的 `pi` 与 `bindSession(ctx)`，所以结构上投不到别的会话 |
| 投递目标 | 永远是「最后启动的那个会话」 | job 上记 `ownerSessionId`（派工那一刻的 `ctx.sessionManager.getSessionId()`），投递前按它查 `erix-run-jobs.js` 里 `createSessionHandleRegistry` 登记的**那个会话的句柄** |
| 查不到 owner 句柄 | 不存在这一档（照样投） | `delivery:"orphaned"`，**不投给任何存活会话**（会话 `session_shutdown("quit")` 会把句柄摘掉；`"reload"` 保留，因为新实例会以同一 `sessionId` 重新注册） |
| 派工时没有会话身份 | 投给模块级 `pi` | `delivery:"no-owner"`，**不猜目标**（宁可只落盘，也不投给一个可能不相干的会话） |

**投递事实落盘（缺陷 2）**：`delivery` / `notifyTargetSessionId` / `notifyError` / `ownerSessionId` /
`ownerSessionError` / `notifyRetries` / `deduped` 都在 `erix-run-jobs.js` 的 `jobView` 里 ⇒ `action:"status"` /
`action:"result"` / `status.json` 三处都读得到，且**字段恒在场**（还没投递时是 `null` / `0`，不是缺键）。
`delivery` 的取值域是 `erix-run-jobs.js` 导出的 `DELIVERY_VALUES` 那五个：
`sent` / `deduped` / `failed` / `orphaned` / `no-owner`。

`ownerSessionError`（issue #659 第 5 格）：`sessionIdOf()` 读会话身份时的**真异常**原文。以前那个
`catch { return undefined }` 会把异常吃掉 ⇒ 真异常静默降级成 `delivery:"no-owner"`，盘上没有任何
解释字段。现在原文同时进 `ownerSessionError` 与 `notifyError`（后者只在 `no-owner` 且没有别的投递错误时
承接），所以「为什么没有 owner」在盘上读得到。

⚠ **顺序坑（同一个缺陷的另一半）**：三处 settle 路径（内层返回 / 看门狗到点 / `action:"cancel"`）原本是
**先落盘、后投递**，而 `status.json` 的内容就是 `jobView` 的投影——只加字段不调顺序，落盘那一刻
`delivery` 还没被赋值，盘上永远是空值（等于没修）。现在一律**先投递、后落盘**。

**成功判定（缺陷 3）**：只有 `delivery === "sent"` 才把去重位记成「已投递」；`false` / 抛异常 / 显式
`failed` 都记 `failed`，并把去重条目删掉，由 `notifyThenPersist` 排下一档**有界重试**（见上面
「投失败后的有界重试」）。

⚠ **诚实边界（issue #659 第 3 格）：`sent` 不是「已送达」。** pi 的 `sendMessage` / `sendUserMessage`
契约是 `void`（失败经宿主 `runner.emitError` 上报，**不回到调用方**），所以 `sent` 能确认的上界只是
「**宿主接受了这次调用**」，**不是**「消息真的进了会话」。真正的宿主确认只能来自**观察侧**：
`agent_start` 是否真的来了（`erix-run-parent-wake.js` 的 `isPending()` / `rearmIfUnstarted()` 回路——
`sent` 之后 `isPending()` 仍然是 true 就是「还没被确认」）。能确认失败的只有三种：没有目标会话
（`no-owner` / `orphaned`）、句柄显式拒绝、调用抛异常。下游**不许**把 `sent` 当「已送达」消费。

#### 投递诊断进调用方会读的文案（issue #665）

上面的字段让投递事实**可读**，但会话面是**静默**的：通知正文只在投成功时才存在，所以
`failed` / `orphaned` / `no-owner` 三态在会话里零痕迹，故障只能靠翻 `status.json` 反推。现在把诊断
写进调用方真正会读的那一面——`action:"status"` / `action:"result"` 的**返回文本**（一处拼装：
`erix-run-format.js` 的 `formatAsyncResult` 原样打 `jobView.deliveryNote` 那一句）。

| `delivery` | 文案里那一句 |
|---|---|
| `sent` / 还没尝试 | **一句都不加**（`deliveryNote` 是 `null`）。正常路径不贴噪音 |
| `failed` | `delivery: failed (<notifyError 根因>, 已重试 N 次)` |
| `orphaned` | `delivery: orphaned (owner 会话 <id> 的句柄查不到，不投给任何存活会话；成因可能是会话已关，也可能只是扩展实例换了（同一个 sessionId 稍后重新登记后会补投一次）)` |
| `no-owner` | `delivery: no-owner (派工时拿不到会话身份；ownerSessionError=<原文>)` |
| `deduped` | `delivery: deduped (本次结算被去重注册表挡下，投递已由同一 run 的另一次结算完成)` |

判据式的口径：**只要 `delivery` 不是 `sent`，文案里就必须有一句解释**；`sent` 时不许添噪音。

⚠ **`orphaned` 不许被写成「owner 会话已不在」（issue #800）**：「句柄表里查不到」与「会话不存在」
是两件事。句柄是按 `sessionId` 登记的，而 `sessionHandle` 是**每次扩展实例化一份**；同一个
`sessionId` 可以被两次 `session_start` 登记（`/reload`、或宿主以同一个 id 重建会话）。于是旧实例迟到的
`session_shutdown` 会把**活实例**的登记抹掉，而那个会话还在同一个 id 上跑轮 —— 现场就是盘上连着几条
`delivery:"orphaned"` + `notifyRetries:3`，而 `notifyTargetSessionId` 逐字就是当前会话。所以那句只描述
**机制与那一刻的事实**，不替会话的存在性打包票（生成仍走 `deliveryNoteText`，不另起一处硬编码）。

##### 摘句柄要有归属，owner 回来要补投（issue #800）

三个机制，一起搊才能把上面那个现场从「永久静默」变成「看得见 + 会自愈」：

1. **摘键带归属**（`createSessionHandleRegistry().release(sessionId, handle)`）：只有表里这一条**就是**
   调用方自己那个句柄时才删。不匹配 ⇒ **保留**（不拿 `delete` 抹别人的登记）并计数。
2. **owner 回来补投一次**（`requeueOrphaned(ownerSessionId)`，由 `session_start` 在重新登记句柄后调）：
   `orphaned` 只是「投递那一刻句柄查不到」，它**不会自己变好**——`session_start` 不重放旧 job。
   现在它会把该 owner 名下 `delivery === "orphaned"` **或 `delivery === "failed"`**（后者是 issue #875 S2
   扩的：`/reload` 窗口里投不出去那一档在旧实现里会被 `shutdown` 清掉定时器，而 `failed` 不在这个筛选里
   ⇒ 新会话回来后没人接）且**从未补投过**的 job 补投一次：走的是同一条
   `notifyThenPersist` 链（#659 的去重注册表一道不少 ⇒ **同一个 `runId` 不双投**），所以 `delivery` 从
   `orphaned` / `failed` 变 `sent`、`deliveryNote` 按结构化事实整句重算（`sent` 不贴噪音），不是手抹文案。
   只补一次：补投又没成时回到上面那条有界重试链，不在这里开第二个循环（`orphanRecoveries` 现在计的是
   `orphaned ∪ failed` 两种恢复尝试的**合计**次数，字段名与上界都没变）。
3. **迟到实例不得清别人的定时器**（`shutdown(ownerSessionId, sessionHandle, reason)`）：表里这个 owner 现在是
   **别人**的句柄 ⇒ 会话还活着，那些 job 的看门狗与投递重试定时器一个都不清（它们是那些 run 唯一
   会写终局的路径；被摘掉的症状就是 `status.json` 永远停在 `running`）。归属匹配时按下面的「定时器归属」
   分流：看门狗不摸，`reload` 一个都不摘，其余只摘投递重试。

这三个机制的计数**恒在场**（没发生过是 `0`，不是缺键），三处 `jobView` 都读得到（`action:"status"` /
`action:"result"` / `status.json` 是同一份投影）：

| 字段 | 读法 |
|---|---|
| `handleReleaseRefusals` | 这个 job 的 **owner 会话**名下，有几次「摘句柄」被归属校验挡下来。`0` 与 `N>0` 分开的正是「owner 真的走了」与「有个旧扩展实例迟到了，但它没摸掉活的登记」 |
| `orphanRecoveries` / `orphanRecoveredAt` | 这条 job 被判 `orphaned` **或 `failed`**（后者自 issue #875 S2）之后被**补投**过几次 / 什么时候。与 `delivery:"sent"` 同时成立 ⇒ 这一条是**补回来的**（中间确实静默过一段），不是「一次就投成」 |
| `shutdownTimerSkips` | 有几次迟到实例的 `session_shutdown` 想清这条 job 的定时器、被归属挡下。它是「为什么这条 job 的看门狗还活着」的直接答案 |

⚠ 三个计数都是**当时那一刻**的事实：它们只在 `jobView` 生成时从真值源（句柄注册表 / runtime）抄过来，
所以只读 `status.json` 的会话看到的是**最后一次落盘前**的值（与 `delivery` 同一条口径，不是实时值）。

**多次重试只留最后一条**：诊断句由 `erix-run-jobs.js` 维护，写法是**正文与整句分开存**——
`deliveryNoteText(job)` 按**结构化事实**（`delivery` / `notifyError` / `notifyRetries` /
`ownerSessionError`）生成正文，`deliveryNoteSentence(正文)` 只负责在前面拼 `DELIVERY_NOTE_MARKER`。
每次投递事实一变就**重算**，所以三档重试（连同每次排档对「已重试 N 次」的刷新）之后，文案里始终
只有一段，且是**最后那条**根因。

⚠ 这里曾经是「从上一版文案里 `lastIndexOf("delivery:")` 找 marker、截掉后面再拼新值」——正文里
含**外部文本**（`notifyError` 是宿主/投递口给的错误原文，`notifyErrorOf()` 接受任意非空字符串），
只要那文本里出现 `delivery:`，边界就落在正文内部：每档重试多嵌一层前缀、尾部逐档截断（三档重试
叠成三重前缀，issue #670 第 1 格）。**marker 不是边界**：诊断的边界只能来自结构化字段。

`jobView.deliveryNote` 与 `delivery` 同族**恒在场**（没尝试过 / 投成功时是 `null`，不是缺键），
所以只读 `status.json` 的会话读到的也是同一句人话。`notifyRetryAt` 仍不在此列（那是「排了档才有」的瞬态键）。

### 4b. 轮边界转向：`action:"steer"`（issue #753 C2）

派工之后还可以**往那个还在跑的后台 run 里补一句话**：`erix_run(action:"steer", runId, message)`。
它是引擎面 C1 那个轮边界槽位（`capabilities.hooks.nextUserTurn`，见
`docs/host-consumer-contract.md` 的「轮边界的主机转向」一节）在扩展面上的入口。

**它注入的是内层 run，不是父会话。** 一句话讲完两个同名但不同命的东西：

| | 名字 | 谁收 | 机制 |
|---|---|---|---|
| 本节 | `action:"steer"`（`erix_run` 的 `action` 取值） | **内层 run**（那个后台 job 里的 `runToolLoop`） | push 进 job 的内存收件箱，引擎在轮边界取走队首一条，追加成一条真的 `role:"user"` 轮 |
| [`erix-run-parent-wake.js`](erix-run-parent-wake.js) | `deliverAs:"steer"`（pi 的 `sendUserMessage` 选项） | **父会话**（派工的那个 pi 会话本身） | 父会话正忙时把「该醒了」那句排进它的队列（完成通知的投递口） |

两者除了名字没有交集：投递对象不同、时机不同、账也不同。用错一个就会把「要内层改思路」
说成「要叫醒父会话」。

#### 行为（逐条都是可测的）

| 格子 | 事实 | 落点 |
|---|---|---|
| 入队 | `message` 被 push 进该 job 的**内存 FIFO 队列** | `act()` 的 `steer` 分支（`erix-run-jobs.js`） |
| 消费 | 每个轮边界只交**队首一条**，其余等下一个边界；队列空时钩子回 `null` | `createSteerHook(job)` |
| 入历史的形状 | 被取走的那条以**普通用户轮**的身份进内层 run 的历史（带 `seq` 的 `kind:"message"` 行，不是 `:control:` 行），resume 也读得到 | 引擎 C1 |
| 队列长度 | `steerPending` **恒在场**（没 steer 时是 `0`，不是缺键），入队 +1、被取走 -1 | `jobView` ⇒ `action:"status"`/`"result"` 与盘上 `status.json`（两面同形） |
| 注入账目 | `diagnostics.steer = {offered, injected, rejected, lastRound}`（引擎的账，本层只**原样透传**） | 同步终局载荷与异步三面**同形**；文本面也有（`steer=offered:…` / `steer：offered=…`） |
| 进度旁证 | 入队与取走各打一行进度，但 `progressTail` 只是**最后 10 行**的窗口（见上面「异步派工」那段）：多轮 run 里这句会被后面的工具输出挤出窗口（真上游实测：7 轮、`injected=1`，终局 `progressTail` 里已无这句）⇒ **别拿它当账**，队面看 `steerPending`、注入账目看 `diagnostics.steer` | `job.progress` |
| **送进内层的接缝** | `start()` 把钩子放在 `runJob` 的**第二个参数**上（`steerHookDeps(job)` ⇒ `opts.nextUserTurn`），而 `createAsyncRuntime` 的**默认** `runJob`（没注入时用的就是它，生产也是它）必须把这个键**照其余可选键同形转发**给 `runErixRun` 的 deps：漏一个键 = 整条 steer 通道默默失效 | `erix-run-jobs.js` 的默认包装层；守网是 `test/examples/erix-run-steer.test.js` 里那格**不注入 `runJob`**、只经 core 已有 deps 缝跑真 `runToolLoop` 的用例（见下面「生产接缝」） |

#### 拒绝面：三种收不到，全都不谎称已投递

| 情形 | 回报 | 理由文案 |
|---|---|---|
| **同步（非 `async`）的 run** | 没有这个通道（schema/描述里就写了） | 那次工具调用正阻塞着，没人能并发给它发 steer；闸门是「有收件箱才装钩子」，同步面连 job 都没有 |
| 只在盘上的 run（进程重启后） | `steer_unavailable` / `reason:"disk-only"` | 收件箱与内层 run 都在内存里，盘上没有可投的队列（口径同 `cancel` 的「只存在于盘上」）；要接着跑用 `resume:<status.json 路径>` |
| 已结束的 run（`completed`/`failed`/`aborted`） | `steer_unavailable` / `reason:"settled"` | 已结束的 run **没有下一个轮边界**，引擎再也不会问一次 `nextUserTurn` |

三种都是**当场返回**，队列一个字节也不会动（`steerPending` 不变）；投不进去时工具结果是 `isError`。
参数坏（缺 `runId` / 缺 `message` / `message` 是空串或只含空白）也是当场 `bad_params`，**不会**变成
后台一条错误载荷（同一个坏参数不许在同步/异步两条路上给出两种形状）。

#### 零行为变化（为什么没 steer 的 run 不会被动到）

- **同步面：一个钩子都不装。** `runErixRun` 只认 `deps.nextUserTurn` 是函数才往
  `capabilities.hooks.nextUserTurn` 写（与 `finalGuard` 的「默认路径不回归」同一条约束）：不递 ⇒
  装配出来的 options 逐字不多一个字节，终局里也**不会有** `diagnostics.steer` 这个键。
- 后台 job 一出生就带着钩子（引擎在 `runToolLoop` 入口一次性捕获它，晚装等于装不上），
  没人 steer 时每轮回 `null` ⇒ 无行、无事件、账本与不装钩子的 run 逐字一致（引擎 C1 的硬保证，
  `test/examples/erix-run-steer.test.js` 把账本行与事件序列逐字比了一遍）。
- **不新增 `bin/` 依赖**（「边界：不得依赖 `bin/`」那一节仍然成立）：新能力走的是 `src/` 公共面已有的
  `capabilities.hooks.nextUserTurn`，本层没加 `config.*` 叶，也没加超时旋钮（钩子是同步的）。

#### 全量账 `steerLog`：投进收件箱 ≠ 被消费（issue #942）

`steerPending` 只是一个**当下计数**。投成之后，若 run 在下一个轮边界之前进终态（自然 `end_turn` / 撞轮数上限 / 看门狗 abort / 被取消），那句话**静默不被注入**——模型压根没读过它，终局面上却只留一个裸计数 `steerPending=1`，读者分不清「没投成」与「没消费」。所以 `jobView` 与 `status.json` 另带一份**全量账** `steerLog`：

- **形状**：`steerLog = [{ text, at, injected }]`，**恒在场**（从没 steer 过的 job 是 `[]`，不是缺键），键序紧跟 `steerPending`。`text` 是投进去的原话（**不截断**），`at` 是入队时刻，`injected` 记这条有没有被内层 run 在轮边界取走。`jobView` 交出的是每条的**浅拷贝**（改不动内部账）。
- **账目规则**：`action:"steer"` 入队时追加一条 `injected:false`，并把**同一个对象**同时放进 `steerInbox` 与 `steerLog`；`createSteerHook` 交出队首那条时，直接把 `shift()` 出的**那个对象**标成 `injected:true`——交接按**对象身份**标注，**不**按「`steerLog` 里第一条未注入项」猜（旧 job 里「第一条未注入」未必是 `Array.shift` 真正取走的那条，靠 FIFO 会标错；不新建条目）。`steerInbox` 是**待消费队列**（消费即少），`steerLog` 是**全量账**（只追加）——同一份事实不另记第二个数。
- **同源不变式**（写死在 `test/examples/erix-run-steer.test.js`）：`steerPending === steerLog.filter(e => e.injected !== true).length` **恒成立**。两个数分叉比只有一个数更坑，所以这条等式被用例逐格钉住。
- **跨 `/reload` 复用的旧 job 一次性重建账本**：作业注册表挂在 `Symbol.for` 上，`/reload` 后同一进程里的旧 job 会被**复用**。升级前创建、只有裸字符串 `steerInbox` 而**没有** `steerLog` 的旧 job，会在首次碰到收件箱的入口（`action:"steer"` 入队 / `createSteerHook` 装配 / `jobView`）被 `ensureSteerLedger` **幂等地一次性**把裸字符串重建为账项——重建项的 `at` 是 `null`（跨版本升级的一次性重建，**未知时间不伪造**），`injected:false`；迁移后上面的同源不变式对旧 job 也重新成立。只存在于盘上的旧 `status.json` 可能没有 `steerLog` 键，读盘视图把它规范化成 `[]`（旧账本**不完整**，不在此宣称同源等式成立）。
- **「投进收件箱 ≠ 被消费」的判据**：看 `steerLog[i].injected`，**不是**看有没有报错（投成本身永远不回错）。`injected:false` 且 `diagnostics.steer.injected` 不涨 ⇒ 那句模型没读过。投成时 `action:"steer"` 的成功文案、以及终局状态行（`steerPending>0` 时）都已把这条边界写成一句人话。
- **代价（正文落盘）**：`text` 进 `status.json` = **用户原文落盘**。它落在调用方自己给的 `sessionDir` 里、与 transcript 同级——**不新增暴露面**（同一个目录、同一批读权限），但内容从「一个计数」变成了「用户原话」。给敏感会话用 `erix_run` 时，请按「transcript 会留原文」的同一标准对待 `status.json`。

#### 生产接缝：默认 `runJob` 必须逐键转发 `nextUserTurn`（#753 C2 的落地缺陷）

钩子不是直接交给引擎的，它是 `runJob` **第二个参数**上的一个键。所以中间多了一层翻译：
`createAsyncRuntime` 没被注入 `runJob` 时，自己拿 `runErixRun` 包了一层，把 `opts` 翻成 core 的 deps。
**生产走的就是这一层**（`erix-run.ts` 建 runtime 只传 `registry / sendRegistry / sessionHandles / notify`），
而这层最初只转 `runId` / `resumeTarget` / `signal` / `onProgress` —— `nextUserTurn` 被丢在包装层里。
它的坏法是沉默的：`act({action:"steer"})` 回 `steerPending:1`、零报错、产物不缺、终局视图还报着队列，
而内层 run 一次也没被问过（真模型端点实测：终局 `steerPending:1`，产物写 `STEER-ACK: NONE`）。

**为什么既有用例抓不到它**：每一格都注入了假 `runJob`（钉的是 `start() → runJob`），而跑真 `runToolLoop` 的那几格
直接调 `core.runErixRun`，**不经过这层包装** ⇒ 生产接缝 `默认 runJob → runErixRun` 零覆盖。
守网因此只有一种写法有效：**不注入 `runJob`**，只经 core 已有的离线缝（`loadLib` / `loadSlot` /
`createProvider` / `createAssembly` / `createStore`），而且断言要落在**事实**上（`steerPending` 从 1 回到 0、
那句话真的作为 `role:"user"` 轮出现在假 provider 收到的请求里），不能只验「钩子被调过」。
反向证：删掉那行转发 ⇒ 红在 `steerPending` 断言（报「实际=1」）；加回 ⇒ 绿，终局 `diagnostics.steer`
报 `offered/injected/rejected/lastRound` 四个数。**可选键对账**：`start()` 放五个键
（`signal` / `onProgress` / `runId` / `resumeTarget` / `nextUserTurn`）、`sync()` 放三个
（`signal` / `onProgress` / `runId: undefined`），默认包装层现在**逐个都转**；漏的只有 `nextUserTurn`。

### 5. `timeoutMs` 定时器归 run 级（不在 `execute()` 里）

异步分支返回后，定时器仍要把终局写成 `aborted` 并落进 `status.json`（否则查询侧永远停在 `running`）。
即使内层 run **连 abort 都不理**，看门狗也会到点把盘上状态推到 `aborted` 并发一次通知；之后内层真终局
到了仍会**覆盖落盘**（四件套以引擎为准）但**不再二次投递**。

### 5b. `session_shutdown` 按会话归属收口（issue #658）+ 定时器归属（issue #875 S2）

`shutdown(ownerSessionId, sessionHandle, reason)` 只碰 `job.ownerSessionId === ownerSessionId` 的 job。

⚠ **它不再清「这一份 job 生命周期上的全部定时器」（#875 S2 改的）** —— 那两根定时器**不同属**，
清理函数也已拆成 `clearJobWatchdog` / `clearNotifyRetry`（`clearJobTimers` 只是两者的合集，语义逐字未动，
现在只剩 `settle` / 看门狗到点 / `action:"cancel"` 三处在用）：

| 定时器 | 归谁 | 谁能摘 |
|---|---|---|
| `job.watchdog`（run 级看门狗） | **run** | 只有 `settle` / 到点 / `action:"cancel"`。`session_shutdown` **不分 reason 一律不摸**：会话走了 run 可能还在跑，摘掉就再也没有任何路径写终局 ⇒ `status.json` 永远停在 `running`；#875 第一刀之后这更重（卡在 `running` ⇒ `isActive()` 恒真 ⇒ 会话永不被回收） |
| `job.notifyRetry`（投递重试） | **投递** | `settle` / 到点 / `cancel` / `session_shutdown`。**但 `reason === "reload"` 不摘**：会话还在，新实例会以同一个 `sessionId` 重新登记句柄，那一档到点仍能投出去；`quit` / `dispose` 摘掉，之后由 `requeueOrphaned`（现在也收 `failed`）在下一次 `session_start` 补投 |

`reason` 是 `shutdown` 的**第三个参数**，而 `erix-run.ts` 在**调它之前**就取好了 `reason`（旧实现先调
`shutdown`、后读 `reason` ⇒ `reload` 也走「全清」那条路，就是「`/reload` 把通知重试清掉而恢复回路
只补 `orphaned` ⇒ 一条 `failed` 的 job 永久静默」那半个成因）。

修前是两个坑叠在一起：`shutdown()` 挂在**进程级 runtime 单例**上、带一个**永不复位的 `shutDown` 开关**，
而且碰的是 `registry.list()`（**全进程所有 job**，不分会话）。于是任一会话按一次 `/new` · `/resume` ·
`/reload` · 退出，就一次性摘掉**全进程所有在跑 run** 的超时看门狗——那些 run 的真超时既不写 `aborted`
也不投递，`status.json` 永久停在 `running`（假事实）。

| 事项 | 处置 |
|---|---|
| 一次性 `shutDown` 开关 | **去掉**。清自己会话名下的东西本来就幂等（第二次没东西可清 ⇒ 返回 `false`），不需要开关防重入 |
| 返回值的记账 | 「本次是否**真清掉了**投递重试」。`reload` 永远 `false`；在跑的 run（手里只有看门狗）也是 `false`——`false` 不等于「本函数什么都没做」，它是「没有归属于会话的那一根」 |
| 没有 `ownerSessionId` 的 job（`delivery:"no-owner"` 那一族） | **不归任何会话 ⇒ 不碰**（传空/缺 owner 直接返回 `false`）。它们的定时器只由自己的 `settle` / 看门狗到点 / `action:"cancel"` 收口 |
| 在跑的 run | **仍然不 abort**（同进程的 run 归进程活着这件事管；抹掉别人的活不是清理） |

### 5c. 续跑坐标也在 `status.json` 的**顶层**（issue #659 第 6 格）

`jobView` 以前只有顶层 `resumable`（布尔），坐标只在 `diagnostics.resume` 里。只读 `status.json`
的别的会话得自己从嵌套里挖，或者自己拼 `<sessionDir>/<runId>.jsonl`。现在顶层也有 `resume`，
与 `delivery` 同族（恒在场；还没终局时是 `null` = 「还没有坐标事实」，不是「不能续跑」），
值与 `resumable` **同源**（都来自 core 的 `resumeFactsOf` 经 `buildSuccessPayload` 落的
`diagnostics.resume`），不可能一个说能续、一个说没坐标。

### 6. 限制（写死，不要猜）

- **后台 run 与扩展同进程**：pi 进程退出 / 扩展 `/reload` 会杀掉它（`status.json` 只留下最后一个已知状态，
  **不会自动续跑**）。⚠ 这**不是** `pi-subagents` 的做法：上游**每个**后台 run 都 `spawn` 一个独立 runner 进程
  （上游 `pi-subagents` 仓的 `pi-subagents:src/runs/background/async-execution.js:4` 导入 `spawn`，那里的 `spawnRunner` 定义在该仓 `:385`、`:484` 真调用，
  调用点 `:1255` / `:1800`——这四个行号全部属于那个仓，本仓没有这个文件；路径写成 `pi-subagents:` 前缀形式就是声明「它不是本仓路径」，口径见 `AGENTS.md`）。
  所以「同进程 + 不起子进程 / IPC」是**本单自己的选择**而不是跟上游——理由与代价见
  `docs/research/2026-10-13-pi-subagents-async-attribution.md` §6（旧版本这里写的「`pi-subagents` 也没为每个子任务
  spawn 子进程（全仓唯一 `spawnSync` 在 `herdr-pi-bridge.js:1`）」是假的，#269 已改：上游 `spawnSync` 有十来处，
  但都是 git / ssh 辅助调用，跟跑子任务无关）。
- **后台 run 不会自动续跑**：pi 进程退出 / 扩展 `/reload` 会杀掉它，盘上只留最后一个已知状态。
  但只要带了 `sessionDir`，`status.json` 就在盘上，之后可以用 `resume:<那个 status.json 路径>`
  从账本接着跑（#207 R2，见下面「续跑 resume」）——**手动**续跑，不是自动重连。
- 内存注册表**不跨进程重启**；要跨 `/reload` 可查就必须传 `sessionDir`。
- **定时器归 run / 投递，不归会话（issue #875 S2，与上面 §5b 同一条口径）**：`session_shutdown` 摸不到
  run 级看门狗 —— **会话走了 run 仍在跑（同进程）⇒ 到点仍写 `aborted` 并落盘**，`status.json` 不再停在
  `running`；投递重试在 `reason === "reload"` 时**整体保留**（新实例以同一个 `sessionId` 重新登记句柄后，
  那一档到点仍能把终局投出去），其余 reason（`quit` / `dispose`）摘掉，之后由 `requeueOrphaned` 在下次
  `session_start` 补投 —— 那个筛选现在**也收 `delivery:"failed"`**（旧实现只收 `orphaned`，而 `/reload`
  窗口里那一档投不出去记的恰好是 `failed` ⇒ 两边都不接 ⇒ 永久静默）。
- `async:true` 时，派工这次工具调用自己的 `signal` **不接**到后台 run（它在 `execute()` 返回时就失效了）；
  后台 run 的取消通道是 `action:"cancel"`。
- `executionMode: "sequential"` 不变：一个**同步** `erix_run` 在跑时，`action:"status"` 会排在它后面。
- **pi-web 会在空闲后回收会话，而后台 run 从会话角度「不算 running」（issue #875，三件事逐字写清）**：
  1. **回收机制**：pi-web 在**一个 Node 进程里跑 N 个会话**，空闲 `PI_WEB_IDLE_TIMEOUT_MS`（默认 10 分钟）
     就回收，判据是 `isRunning() || hasActiveProvider({sessionId, sessionFile})`。后台 `erix_run` 从会话
     角度看**不算 running**（派工那次工具调用早就返回了），所以不申报就必然被回收 —— 终局通知只能记
     `delivery:"orphaned"`，要等用户下次点开会话（`session_start` → `requeueOrphaned`）才补投一次
     （盘上实测迟到 44 分钟 / 867 分钟）。
  2. **本扩展现在申报活性**（`erix-run-liveness.js` 向宿主的 `globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`
     注册一条 provider）：名下还有 `queued` / `running` 的 job、**或**还有没投出去的投递重试
     （`job.notifyRetry`，5/10/30 秒那段窗口）、**或**唤醒还欠着一轮（`isPending()`）时，宿主不会把它
     当空闲回收；三者都不成立才放行。lease 在 `session_start` 建、在 `session_shutdown` **不分 reason**
     一律放（含 `reload`，与句柄表那条「reload 不摘」的口径**故意相反**，理由见 `erix-run.ts` 那里的注释）。
     registry 缺席（pi CLI / 老版本 pi-web）时整条通道降级成今天的行为，不抛、不造表。
  3. **残余（本刀没修的）**：`session_shutdown` 事件**不携带会话 id**，所以做不了事件级归属（lease 只能
     绑在 factory 那一次注册上，比句柄表的 `sessionId` 键弱一档）；`exec` **不消费 abort signal**，
     所以「看门狗写了 `aborted`」≠「底层命令已停」（见上面「取消与超时」）—— 申报活性只保证「会话还活着、
     通知投得出去」，它不会让一个已死的宿主进程复活。

### 不阻塞实测（真扩展 + 真模型 + 真 relay）

用 pi 自己的扩展装载器（`dist/core/extensions/loader.js`）加载改后的 `erix-run.ts`，真调 `execute()`
（`ERIX_AGENT_LIB=/tmp/wt-234`、`sessionDir=/tmp/234-e2e`、`maxRounds 8`；**只有 `pi.sendMessage` /
`pi.sendUserMessage` 是桩**，用于记录调用时刻与参数）：

| 时刻 | 事件 |
|---|---|
| `T+1004ms` `04:31:06.029Z` | 调用 `execute(async:true)` |
| `T+1009ms` `04:31:06.034Z` | **execute 已返回（差值 5ms）**，拿到句柄 |
| `T+1060ms` | 期间干一件无关工作（读 package.json + `readdir src` + 跑一次 `node`）完成，共 51ms |
| `T+1081ms … T+9086ms` | `action:"status"` 五次轮询均 `running`（内层在后台跑） |
| `T+9385ms` `04:31:14.410Z` | 完成通知到达：`pi.sendMessage(…, {triggerTurn:false})` + `pi.sendUserMessage("erix_run updates above.", {deliverAs:"steer"})` |
| `T+11088ms` | `action:"result"` 拿到四件套：`end_turn` / `rounds=3` / `truncated=false` / `↑10992↓440`，`artifacts` 两条路径均在盘上 |

同一轮里：把 `isIdle()` 翻成 `false` 再派一单 → 只看到 `pi.sendMessage(…, {triggerTurn:true})`、
**没有 steer 排队**（忙分支）；第三单派工 2.5s 后 `action:"cancel"` → 终局 `{"reason":"aborted","partial":true}`
且 `status.json` 同步变 `aborted`。事件总数 4 条（第三条完成通知落在 pending 窗口内 → 不重复排 steer；
迟到的真终局被去重注册表挡住 → 不二次投递）。

⚠ **诚实边界**：上表是在脚本 harness 里跑的（真装载器 + 真 `execute()` + 真模型 run，但 pi 传输层是桩）。
它证明的是「扩展确实以正确参数调了 `pi.sendMessage` / `pi.sendUserMessage`」，**并不能证明父会话真被唤醒**。
后来拿真 pi 进程（`--mode rpc`）跑了一次，那个问题的答案见下面第 6 条（已实测）。
忙分支与 pending 窗口仍是**单元级桩验证**。

### 真进程 rpc e2e（#237 复核：唤醒仍生效 + `auto_retry` 已消失）

上表的 harness 把 pi 传输层做成桩，所以「settle 后能不能真唤醒」当时算未实测。真跑方式：
真 `pi --mode rpc` 常驻进程 + 真扩展（工作树的 `examples/pi-extension/index.ts`）+ 真模型 run，
脚本与事件流归档在 `docs/tasks/active/261010-13-erix-run-async/`（`e2e-wake.mjs` / `e2e-wake-events.txt`）。
本轮（#237 修完）的关键时间戳：

| 时刻 | 事件 |
|---|---|
| `T+001218ms` | 外层 `prompt` 受理，`agent_start`（第一轮） |
| `T+007415ms` → `T+007427ms` | 第一次 `erix_run` 调用被 schema 拒（模型传了 `action:""`，enum 不收空串），当场返 Validation 错 |
| `T+010210ms` → `T+010299ms` | 第二次调用（不传 `action`）**工具执行共 89ms 就回了句柄**（主会话没被 4 轮的 inner run 堵住） |
| `T+013955ms` | **第一轮 `agent_end`（settle）**，此刻盘上仍是 `running/rounds=0` |
| `T+025992ms` | **`agent_start`（第二轮 = 被唤醒）**，距 settle `12_037ms` |
| `T+027957ms` | 第二轮自己调 `erix_run(action:"result", runId=…)` 取回终局 |
| `T+030012ms` | 内层 `status.json` 从 `running` 走到 `completed/rounds=4` |
| `T+034255ms` | 第二轮 `agent_end`（它读到了 `termination=end_turn`） |

全程 `auto_retry` 事件数 **0**（#234 那一版在 `T+004759ms` 就有一条 `auto_retry_start`，
`errorMessage="Converting circular structure to JSON"`，占了一个 `agent_start`/`agent_end` 对）。
这就是 `details` 可序列化修好了的直接证据。
边界：**以上是 `--mode rpc` 下验的**（无 UI，事件流可直接读）；**交互式 TUI 界面层未逐字验**
（消息渲染、`customType:"erix-run-notify"` 的显示效果）。另：跟跑工作树扩展时要加 `--no-extensions`
（只关自动发现，显式 `--extension` 仍生效），否则安装副本也被加载，两个 `erix_run` 撞名 pi 直接退。

## 续跑：resume（issue #207 R2）

一句话：**一次 run 可以从它自己的账本接着跑，而不是整单重跑。** 引擎的续跑入口一直是
`config.run.resume: true` + 原 `runId` + 装着账本的 store（读侧是 `restoreResume`
（`src/loop/resume-manager.js`）：它**只读账本**重建消息历史、轮号、折叠/TTL 状态与治理计数）；
本层（#207 R2）补的是「宿主怎么把这三件东西递进去」，以及**坐标不成立时明确报错**。

### 坐标：`resume` 只认这三种写法

| 写法 | 例子 | 自带什么 | 还要不要 `cwd` |
|---|---|---|---|
| ① `status.json` 的绝对路径 | `<sessionDir>/outputs/<runId>/status.json` | `runId` / `sessionDir` / `cwd` | 不用 |
| ② transcript 的绝对路径 | `<sessionDir>/<runId>.jsonl` | `runId`（文件名反推）/ `sessionDir`（父目录） | **要** |
| ③ `runId` 字符串 | `erix-run-2026-…-a1b2c3` | 只有 `runId` ⇒ **必须**同时给 `sessionDir` | **要** |

终局面里的续跑坐标就在 `diagnostics.resume`：`handle` 是**原样回传给 `resume` 的那个字面值**
（持久化 run 就是 transcript 的绝对路径），`runId` / `sessionDir` / `transcriptPath` 是同一份事实的
可机读全貌。模型可见文本的 `[facts]` 行会把它和 `cwd` 一起打出来（只存在于可机读面等于没给：模型读的是文本）。

### 语义（四件必须知道的事）

1. **历史不重置**：`restoreResume` 从账本重建上下文，所以续跑的第一次请求里就有上一次的
   task / assistant 正文 / 工具结果；轮号接着数（`rounds` 不是从 0 重数），用量也不再从零开始。
2. **新任务 = 一条新的用户轮**：传了 `task` 就用引擎公共导出 `appendUserTurn`
   （`src/store/append-user-turn.js`，与 CLI `-c|--continue` 同一条通道）写进账本；不传 `task` 就是
   「纯接着跑」（账本里不追加任何宿主轮）。`appendUserTurn` 的 round 推导 / 去重键 / 记录形状都是
   引擎的契约，本层不手搭第二份。
3. **沿用原 `runId` 与 `sessionDir`**：transcript / judge.log / status.json 全是同一个文件（坐标说哪里
   就在哪里；宿主另传的 `sessionDir` 不会把账本搬走）。显式给一个不同的 `deps.runId` 是身份冲突，
   当场 `bad_params`。
4. **账本只增不减**：续跑往同一份 `.jsonl` 里追加，不改写已有行。

### 坐标不成立 ⇒ 明确报错（不静默起新 run）

| 情形 | `error.code` |
|---|---|
| 坐标文件不存在 / 账本是 0 字节 | `resume_not_found` |
| 非字符串 / 空白串 / 相对路径 / 不是 `.json`/`.jsonl` / `runId` 却没给 `sessionDir` / `status.json` 不是合法 JSON 或缺 `runId` / 哈希化 transcript 文件名（`run-h-*` 反推不回 runId）/ 与显式 `runId` 冲突 | `bad_params` |

两类都在**装配期**报（`stage: "assembly"`），走的是与其它坏参数同一条路：`ok:false` 的终局载荷 +
`error.code`，**一次 provider 请求都不会发**。

### 与异步作业账本的关系

- **`status.json` 就是续跑坐标**：异步 run 的终局面（`jobView`）整块投 `diagnostics`，**并且**在顶层
  投一份 `resume`（#659 第 6 格，与 `delivery` 同族），所以盘上那份 `status.json` 里既带着
  `diagnostics.resume.handle`、也带着顶层 `resume.handle`，再加上它自己的 `runId` / `sessionDir` / `cwd`。
  `/reload` 或 pi 重启之后（后台 run 已被杀掉），直接 `resume:<statusPath>` 就能接着跑。
- **续跑的 job 沿用原 `runId`**：job 注册表按原 runId 登记，`statusPath` 还是同一个文件，
  `action:"status"`/`"result"`/`"cancel"` 照旧用那个 runId。
- **完成通知按「派工序」去重**（不是按 runId）：续跑让同一个 run 合法地结算多次，每次派工各投一次；
  同一个 job 内部的重复结算（看门狗 + 内层返回、`/reload` 后旧闭包）仍然只投一次（#654 的语义不变）。

### 诚实边界（没覆盖的）

- **不是自动续跑**：进程退出 / `/reload` 之后没有任何东西会自己把 run 拉起来，得宿主（或模型）再发一次
  `resume`。本层只提供通道与坐标。
- **崩溃现场的重放由引擎决定**：文件 store 会写 transcript 账本（`<runId>.jsonl`）、run-state（`<runId>.state.json`）
  与恢复行（`<runId>.recovery.jsonl`），所以「跑到一半被
  杀掉」的 run 续跑时，引擎的 `restoreResume`（`src/loop/resume-manager.js`）会从账本 + run-state + 恢复行
  重建在飞工具与折叠状态（run snapshot 已于 0.33.0 退役，引擎不再靠它）。本层**不额外造**任何
  续跑语义，也不保证每一次都能接回——接不接回是引擎的判据，不是本层的开关。
- **`cwd` 不会自动记住**（transcript / runId 坐标）：续跑的工作目录要么宿主传，要么来自 `status.json`；
  两处都没有就报 `bad_params` 并点名要 `cwd`（猜一个目录去继续跑旧账本比报错更糟）。
- **纯内存 run 不可续跑**：没传 `sessionDir` / `transcript` 时 `resumable=false`，`diagnostics.resume.reason`
  会写明「没落盘」（落盘失败则是另一种文案）。

## 模型配置

读 `~/.erix/config.json`（可用 `ERIX_CONFIG_PATH` 指定别的路径；XDG：`$XDG_CONFIG_HOME/erix/config.json`
优先，与 `bin/config.js` 同口径）的 `slots.default`：

```json
{
  "slots": {
    "default": {
      "endpoint": "https://<relay>/v1",
      "model": "deepseek-flash",
      "apiKey": "***",
      "contextWindowTokens": 131072,
      "maxOutputTokens": 32768
    }
  }
}
```

- 槽位由**库自带**的 `createJsonFileModelConfigProvider(...).resolve("default")` 读取：`apiKey`
  支持 `apiKey` / `apiKeyEnv` / `apiKeyFile` 三选一（`resolveApiKey`），未发版的 key 玩法照常可用。
- provider 用 `createOpenAIProvider`（relay 是 OpenAI 协议），槽位整体摊平进去，`max_tokens`
  取 `maxTokens ?? maxOutputTokens`，provider 侧单次请求/流超时固定 300s（与 `bin/cli.js` 一致）。
- `contextWindowTokens` + `maxOutputTokens` 通过 `modelMetadata` **成对**交给引擎（#182：跨候选不合并，
  缺一个就不给）。**两个都缺 → 压缩与聚合输出预算整轮关闭**，返回里 `diagnostics.modelMetadataMissing`
  会带引擎的 `model_metadata_missing` detail（装配自查断言点）。
- 缺 `endpoint` / `model` / key → `config_invalid`；文件不存在 → `config_missing`（消息里带路径）。

### 思考档（reasoning effort）：工具参数口子里没有，**配置槽位里一行就能设**（主 agent 2026-10-13 抓包实测）

本扩展的**工具参数面没有思考档**（`erix-run.ts` 的参数清单里不含 `thinking` / `reasoning_effort`），
但**配置槽位里任意额外键会一路透传到请求体**——三处都是摊平、**没有白名单**：

| 环节 | 位置 | 行为 |
|---|---|---|
| 读配置文件 | `createJsonFileModelConfigProvider`（`src/config/json-file.js`） | `return apiKey === undefined ? { ...config } : { ...config, apiKey }` |
| erix_run 读槽位 | `loadModelSlot`（`examples/pi-extension/erix-run-core.js`） | `const resolved = { ...slot }` |
| 造 provider | `createProviderForSlot`（`examples/pi-extension/erix-run-core.js`） | `createOpenAIProvider({ ...slot, … })`，而 `src/providers/openai.js` 具名收 `thinking` / `reasoning_effort` / `enable_thinking` / `thinking_format` |

```json
{
  "slots": {
    "default": {
      "endpoint": "https://<relay>/v1",
      "model": "<模型名>",
      "apiKey": "sk-…",
      "contextWindowTokens": 262144,
      "maxOutputTokens": 65536,
      "reasoning_effort": "medium"
    }
  }
}
```

- **可选值只有四个**：`xhigh` / `medium` / `low` / `none`（逐个打真请求实测）。**不写 = 服务端默认 = `xhigh`**（relay 的 400 文案原文就写着 `Supported types are xhigh (default), medium, and low`）。
- **写错不是静默忽略，是整单硬失败**：`high` / `minimal` / `auto` 被 **400 拒**，抛的是 `KitError code=invalid_request status=400 `**`retryable=false`**——因为不可重试，本扩展传的 `retry: { attempts: 2 }`（`erix-run-core.js`，grep `attempts`）**根本不触发**，**第 1 轮就死单**。
- **与 pi 侧的对应关系**（同一个 relay，解释了两边为什么可比）：pi 的 `models.json` 里 `thinkingLevelMap: {"high":"xhigh","max":null,"xhigh":null}` —— pi 的 high 上线就是 `xhigh`，medium/low 原样透传（relay 认这两个）。**所以「pi 的 high」与「erix 不设」是同一档**，不是两档。
- **代价参考**（pi 侧会话日志的 usage，两张同规模单）：`xhigh` 平均 **671** reasoning token/请求、单次请求中位 **12.5s**；`medium` 平均 **294**、中位 **8.9s**。**要不要降是宿主的选择，本扩展不代替你定。**

## 内层工具集

**复用本仓 CLI 的同一装配函数** `bin/tools.js` 的 `createCliTools({ cwd, todo })`（不复制实现）。
system prompt 也复用 `buildCliToolsSystemPrompt()`，再叠加「交付物落盘 + 收尾只写摘要 + 首行写「任务已完成」」。

**工具清单只有一份来源**（issue #312(b)）：清单行由遍历注册面生成，文案住在 `bin/tools.js` 导出的
`CLI_TOOL_PROMPT_PHRASES` 里，本层不抄第二份名单。因此：

- 引擎装配缺席时的兜底不再是手抄名单，而是遍历**实际注册数组**生成（`buildSystemPrompt({ tools })`，
  调用方递进去的就是交给 `runToolLoop` 的那个数组）；两个来源都拿不到 ⇒ `ErixRunError`
  `tool_list_unavailable`，**不**退成一份更短的名单（旧兜底就少列了 `searchText` 与 `edit`）。
- `note_*` 四件套由本层补一行「本工具面另注册：…」写进提示词（引擎清单只认 `bin/` 的注册面，
  而它的散文只提到其中三个）。装配期还有一条 `assertToolListMatchesRegistered`：清单里写到的名字
  必须真在 `tools` 数组里。

- **`todo` 默认关**：`todo_*` 四件套把状态写在 `~/.erix/todos/<cwd-hash>.json`。erix_run 是嵌套执行，
  默认关可以避免污染用户 `~/.erix`、也避免并行 run 互相踩台账。要开就在 core 调用处传 `todo: true`
  （工具层未开参数，避免默认形态带副作用）。
- **工具结果原样进模型视野，本层不再截断**（issue 261013 R1，**推翻此前「对所有工具一律 head+tail 截到
  4096 字符」的口径**）：体积护栏本来就在引擎手里——`outputHygiene`（ADR-015：超限把**原文**归档进
  round record 的 `toolOutputs`，模型只见 stub + 指针，内容随时可取回；给了 `contextWindowTokens` 时
  单次上限是 `min(100000, max(8192, 窗口×15%))`，262144 窗口 = 39,321 字符）+ `aggregate-budget`
  （单轮合计）+ `exec` 自己的 `maxBuffer` 硬顶。宿主先在下游截到 4KB 就把这三层**整个架空**
  （归档分支从未触发），而且是就地销毁：按字符 head+tail 会切在行中间，`readFile` 的
  「整行 + offset 续读」契约当场失效（实测：请求 `offset=0,limit=200` 拿到 1-66 + 182-200，
  中段约 115 行静默消失，模型连补 5 轮回补取证）。transcript 缺省用 `createMemoryTranscriptStore()`
  （**纯内存、不落盘**），传了 `sessionDir` / `transcript:"file"` 才换成 `createFileTranscriptStore()`——见下一节。
- `exec` 由 `bin/tools.js` 自己带超时（`ERIX_EXEC_TIMEOUT_MS`，普通命令 120s / 安装编译类 240s = 默认 idle 300s − 60s），
  它**不吃 abort signal**：erix_run 被取消时，正在跑的 `exec` 会跑到自己的超时为止。
- **`note_*` 四件套已接入**（issue 261013 R2）：`note_take` / `note_read` / `note_list` / `note_forget`
  走引擎公共导出 `createBuiltinNotesTools`（照 `bin/cli.js` 的用法，不是本层自写）。为什么必须接：
  R1 之后引擎的结果 TTL 折叠第一次真会触发，而它的预警文案写着「请现在用 `note_take` 记录要点」、
  占位符写着「先用 `note_list` 查找，再用 `note_read` 读取」——文案点名的工具得真在场。
  落点**跟着 `sessionDir` 走**（`<sessionDir>/notes/run/<runId>/`，与 transcript / judge.log 同根）；
  不传 `sessionDir` 则走**内存 store**（本层自带的 `createMemoryNotesStore()`），**缺省不污染 `~/.erix`**
  ——引擎的 `resolveNotesDir()` 缺省是 `~/.erix/notes`，直用会污染用户目录且并行 run 共抢一个 scope。
- 没有 skills、没有 MCP：最小内置工具集，行为可预期。

## 边界：不得依赖 `bin/`（已知缺口，本单只立规则）

**现状**：内层工具面里的 `exec`（以及 `buildCliToolsSystemPrompt`）**只能**从 `bin/tools.js` 拿——
`src/tools/index.js` 的公共导出是 registry / file-tools / notes / skills loader 再加一整组 `delegation/*`
（派生簿记与 `createDelegateTool` 等共 21 个名字，见 `src/tools/index.js`），里面没有 `exec`，
`grep 'name: "exec"' src/` 为空；而 `bin/` 在 `AGENTS.md` §1 里被定位为「验证器/调试器，不是产品重点」。
于是宿主想给内层 run 一个能跑命令的工具，就只能 `import <libRoot>/bin/tools.js`
（`erix-run-core.js` 里那一处硬编码，也是 `lib_missing` 报错里「找不到内置工具装配」的来源）。

**为什么这是缺口**：`bin/` 不在契约面里（`docs/host-consumer-contract*.md` 只承诺 `src/` 导出），
装配函数名/参数名/结果格式都不算公开面，改了不算 break；而 `examples/**` 会被别的宿主抄去当模板，
等于把「产品路径上的代码骑在验证器代码上」传下去。

**两条出路**（任选其一，**都要另开单**，本单没动公共导出）：
1. 把 `exec` 提到 `src/tools/` 公共面（additive / minor）——同时要补 `test/contract/` 契约与中英契约文档；
2. 宿主自己实现 `exec`（`node:child_process` + 自己的超时与缓冲上限），`erix_run` 那侧只靠
   `deps.createAssembly` 注入工具装配，不再 import `bin/`。

在两条都没落地前，**新增对 `bin/` 的依赖都要先补 `src/` 公共面**（同一口径也写进了
`AGENTS.md` / `AGENTS_cn.md`）。

## 取消与超时

| 触发 | 行为 | 返回 |
|---|---|---|
| pi 取消工具调用（用户中断 / `signal` abort） | `signal ?? ctx.signal` 直连内层 `AbortController` → 引擎 `fail()` 走 abort 分支 | `aborted: true`、`termination.reason: "aborted"`、`termination.partial: true`；**不**报 `isError`（那是人的决定） |
| `timeoutMs` 到点 | 记 `timedOut` 后 abort 同一个 controller | `timeout: true`、`aborted: true`、`termination.reason: "aborted"`；报 `isError` |
| 引擎自身 deadline | `timeoutMs` 同时作为 run 级 deadline 交给引擎，治理层在轮边界上按剩余时间收尾 | 可能先于硬 abort 正常返回（`max_rounds_cap` / `end_turn` 等） |
| **`action:"cancel"`（#234，异步 run 的唯一取消通道）** | job 自己的 `AbortController` abort → 经 `deps.signal` 打进内层 `runToolLoop`（走的仍是上面第一行那条链） | 当场 `status:"aborted"`（不等内层自己醒），终局 `termination.reason:"aborted"` + `partial:true`，`status.json` 同步；发一次唤醒通知 |
| **异步 run 的 `timeoutMs` 到点（#234）** | 定时器由 **job 持有**（不在 `execute()` 里），到点写 `aborted` 进 `status.json` + 发通知 + abort；即使内层连 abort 都不理也能推到终局 | 查询侧 `status:"aborted"`、`timeout:true`；迟到的真终局覆盖落盘但不二次投递 |

取消/超时**都不会丢用量**：抛错路径按 #180 从 `error.usage` / `error.rounds` / `error.finalText`
（以及 `termination.usage` / `rounds` / `partial`）读回来，载荷字段形状恒定（没跑过就是零值，不是缺字段）。

## 返回结构

`content` 是交回模型的文本（终稿 + 一行终局摘要 + 一行 diagnostics + 一行决策事实），
`details` / `structuredContent` 是同一份结构化载荷：

### `details` 必须可 JSON 序列化（issue #237）

**硬规矩**：`AgentToolResult.details`（以及同步面的 `structuredContent`）只能是
**可 JSON 序列化的纯数据**：plain object / array / string / number / boolean / `null`。
不会有函数、定时器句柄、`AbortController`/`AbortSignal`、未结算的 promise，也不会有循环引用。
为什么是硬规矩而不是风格问题：宿主会把 `details` 序列化进会话记录 / 转发给订阅者，
一抛就是 `Converting circular structure to JSON` —— 在真进程里它表现为**白烧一轮 auto-retry**
（可机读面当场作废，而单测当时全绿）。这条规矩由 `erix-run-format.js` 保证（逐 `kind` 组装，
不把 `outcome` 原样交出去）、由 `test/examples/erix-run-details.test.js` 与
`test/examples/erix-run-pi-load.test.js`（真装载器）钉住。

每个 `kind` 的 `details` 形状（**钉死**，多出东西就算测试红）：

| 路径 | `details` |
|---|---|
| `async:true` 派工 | `{ kind: "started", handle }` |
| `action:"status"` | `{ kind: "status", source, view }`（`source` = `memory` \| `disk`） |
| `action:"result"` | `{ kind: "result", source, view }` |
| `action:"list"` | `{ kind: "list", jobs, active }` |
| `action:"cancel"` | `{ kind: "cancel", cancelled, view[, message] }` |
| 查不存在的 run | `{ kind: "unknown-run", runId, message }`（报 `isError`） |
| `action` 参数不对 | `{ kind: "error", code, message }`（报 `isError`） |
| 扩展内部异常 | `{ crashed: true, error }`（报 `isError`） |
| **同步终局**（缺省路径） | `details` === `structuredContent` === core 组装的那份终局载荷（下面那份） |

`view` / `handle` / `jobs` 都是 `erix-run-jobs.js` 里 `jobView` / `handleOf` 组的**纯数据视图**；
活的 job 对象（controller / 定时器 / promise）**只留在 jobs 层内部**，不进返回值。
**三者不是一回事（#276）**：`view` 是**终局面**，携带上面那份同步载荷的每一个字段
（`syncOnlyFields` 为空，含 `diagnostics`）；而 `handle` 与 `jobs` 行是**刻意子集**（理由见「异步
执行」那一节的表）。拿 `handle`/`list` 的存在当「异步面本来就是子集」的借口，就是 #276 发生的原因。
视图里的 `finalText`（#261）是**原样透传、不在视图层截断**（单一真值：4000 字是 `erix-run-format.js`
的显示层口径），而且**只有 `result` 会把它打进文本**（`status` 只给可机读面，轮询不必每次重读一篇报告）；
还没终局 / 载荷没带它是 `""` 而不是缺字段（与四件套的零值形状同口径）。
万一上游哪天还是把活对象混了进来，`detailsForHost` 守卫会把 `details` **退化成**
`{ kind, detailsDropped: true, dropReason: "$.view.controller: 非 plain 对象（AbortController）" }`
而不是让宿主抛——宁可少给数据，不可带崩宿主；看到 `detailsDropped` 就该当缺陷查。
下面那份同步终局载荷（`details` 与 `structuredContent` 是**同一个引用**）。**这份清单同时也是异步终局视图的清单**（#276：`syncOnlyFields` 为空——`status` / `result` / `status.json` 三处逐字携带下面的一切，含 `diagnostics`）：

```jsonc
{
  "ok": true,                              // termination 是 end_turn/judge_done
  "finalText": "任务已完成\n\n- 改动：…",
  "rounds": 4,
  "truncated": false,
  "usage": { "input_tokens": 6003, "output_tokens": 396, "cacheRead": 4096 },
  "termination": { "reason": "end_turn", "errorCode": "…(仅 failed)", "detail": "…" },
  "timeout": false,
  "aborted": false,
  // ↓ #207 R4：决策事实
  "artifacts": {
    "transcriptPath": "/home/eric/.erix/transcripts/erix-run-….jsonl",  // 未落盘 / 没写出这个文件 → null
    "judgeLogPath": "/home/eric/.erix/transcripts/outputs/erix-run-…/judge.log",
  },
  "extensionCount": 0,                     // 本次真扩了几轮（从引擎 reflection.onReflection 数出来）
  "maxExtensions": 0,                      // 本次生效的扩轮上限：judge 没开就是 0；开着且未传参 = 引擎缺省 2
  "resumable": true,                       // #207 R2：**事实**——盘上有可续跑的账本才是 true（纯内存 run 是 false + 原因）
  "verification": { "status": "skipped" },  // 引擎的验证结论（来自 runToolLoop 的返回）；没给时是 undefined，JSON 里不落盘
  // 0.34 #862（feat-261204-05）：终稿正文是一段**被文本化的工具调用**（模型把 tool call 吐进了 content）时才有。
  // **缺席 = 没检测到**：引擎绝不写 false，本层也不写（没检测到就整个键不存在，异步三面同样不出现）。
  "finalTextShape": { "textualizedToolCall": true, "marker": "<invoke name=\"exec\">" },
  "error": { "name": "Error", "message": "…", "code": "…", "stage": "…" },  // **只在抛错路径**：成功载荷里没这个键（#277：两个面都真会返它，schema 已声明）
  "diagnostics": {
    "observerErrors": { "count": 0, "samples": [] },
    "modelMetadataMissing": null,
    "ledgerErrors": { … },
    // 0.34 #881 同批（feat-261204-05，修正版）：**一份**合并账单 = 引擎那份**原样** + 只补引擎没有的。
    // 引擎已按 **9 段** identity 去重（`kind│port│operation│phase│fatal│error.name│error.message│
    // error.phase│failedEvent`）并把「同一条失败发生几次」累在 `repeat` 上 ⇒ 本层**不再按 `kind`/
    // `port`/`operation` 三元组合并第二次**（那是 9 段的子集，会把不同 message / 不同 phase 的失败
    // 压成一条、只留首条 message）。本层**只补 `judgeLog`**（总追加，因为引擎不管审计面、账单里
    // 没这个通道）；`onPersistenceError` **已不再产生记录**——引擎 `reportPersistenceError` 是
    // **先无条件入账、再回调**，所以回调记录必然重复，而按 message 匹配挡不住长消息截断与空消息
    // （两条都已实测）。所以干脆不记，只留给人看的 progress 提示。
    // 边界：引擎账本有上限（100 条），满了之后新失败只累加 `dropped`、回调照调，最终只能从
    // `kind: "ledger_overflow"` 那条的 `dropped` 知道丢了多少 ⇒ 本层把 `dropped` 原值透传，
    // 不让「账本不完整」这件事静默。
    // 抛错路径同样有引擎账单：它挂在**异常**上（`error.unpersisted`，与 `result.unpersisted` 同名）。
    // `judgeLog` 那条没那三个键 ⇒ 条目键集与引擎那份不同，机读面仍分得清谁给的。
    "persistenceErrors": { "count": 3, "samples": [
      { "channel": "unpersisted", "message": "…", "kind": "transcript", "port": "store", "operation": "append", "repeat": 3 },
      { "channel": "judgeLog", "message": "…" },
      { "channel": "unpersisted", "message": "", "kind": "ledger_overflow", "port": "diagnostics", "operation": "unknown", "repeat": 1, "dropped": 7 } ] },
    // 0.34 #881（feat-261204-05）：交付物判据**这一次判不了**（只在配了 finalGuard/deliverables 的 run 里
    // 可能发，每 run 最多一条）。含义是「没结论」，不是「判了不合格」。两个 exec 计数取不到就是 `null`
    // ——写 0 会被读成「数过了，一次也没写过文件」；`observed:false` = 事件流未建立，此时 count=0 不是事实。
    "deliverableBlind": { "count": 0, "observed": true, "source": "onEvent:deliverable_blind",
      "execWriteCount": null, "execWriteUnresolvedCount": null },
    "compaction": { "events": 0, "compactedRounds": 0, "foldedRounds": 0,
      // 0.35 #930（feat-261204-05）：本次发生过几次**上下文超窗自恢复**（条目带 trigger=context_window_exceeded，
      // = 上游把超窗回成 400、引擎强制压一发才继续的那一类折叠）；0 = 本次没这回事（与「预算到了自己折」分开）。
      "contextWindowExceeded": 0,
      // #313 R1：分层削减汇总。零压缩时 `layers.entriesObserved=0`，文本面如实说「本次没有压缩条目」
      //（以前会说「条目没有 layers 字段」——一个条目都没有时那是假事实）。
      "layers": { "roundsObserved": 0, "entriesObserved": 0, "contextWindowExceeded": 0, "tokensBeforePeak": 0, "byLayerId": { … }, "roles": [ … ], "unattributed": [], "source": "runResult.compactionStats", "compactionStatsWindow": null, "truncationNote": "…" } },
    "model": "deepseek-flash", "configPath": "…", "cwd": "…",
    "libSource": "ERIX_AGENT_LIB=…", "strategy": "sliding-window",
    "runId": "…", "maxRounds": 8, "timeoutMs": 300000, "elapsedMs": 6276,
    "sessionDir": "/home/eric/.erix/transcripts",   // 未落盘时 null
    // #207 R2：续跑坐标（顶层 resumable 是同一份事实的布尔投影）。handle 原样回传给 resume 参数即可。
    "resume": {
      "resumable": true,
      "handle": "/home/eric/.erix/transcripts/erix-run-….jsonl",  // = transcriptPath；不可续跑时 null
      "handleKind": "transcript",
      "runId": "erix-run-…", "sessionDir": "/home/eric/.erix/transcripts",
      "transcriptPath": "/home/eric/.erix/transcripts/erix-run-….jsonl",
      "resumedFrom": null,                 // 本次是续跑时给 {handle, kind, runId, sessionDir, transcriptPath}
      "reason": "…"                        // **只在 resumable=false 时**：没落盘 / 落盘失败
    },
    "reflection": { "enabled": false, "requested": {}, "maxExtensions": 0,
      // 只在宿主真传了 judgeDoneAdvisory 时才有这个键（requested = 传了什么，enabled = 本次真下发了吗）
      "judgeDoneAdvisory": { "requested": true, "enabled": false, "reason": "judge 未开启（需 maxRounds ≥ 16 且未设 ERIX_NO_REFLECTION=1）⇒ 开关没下发，本次没生效" } },
    "notesLifecycle": { "attempted": true, "completed": 1, "errors": [] }
      // #266：未装配 notes（如自定义 createAssembly 不给 notes）时整个键不存在
  }
}
```

**`notesLifecycle` 是「收尾只留痕、不改终局」的存证（#266）**：run 终局时本层在公共收尾
`finally` 里调引擎 notes assembler 的 `lifecycle.onRunComplete`（只做 `completeRun`：把本 run scope
的 `active` 笔记收为 `done`），所以传了 `sessionDir` 的 run 事后翻 `<sessionDir>/notes/run/<runId>/`
能看出已收口（`note_list` 默认只列 `active`）。**成功、抛错、`timeoutMs` 到点、`aborted` 四种终局
共用这一条收口路径**；未传 `sessionDir` 时走内存 store，收口照样跑（不落盘）。钩子抛错或返回
`errors[]` 非空时，终局的 `ok` / `termination` / `usage` **一字不动**：错误逐条转成
`{operation, message}` 只写进本字段（与 `observerErrors` 同类），同时进度通道与 `[diagnostics]` 行
（`notesClosed=<完成数>/errors=<错误数>`）各留一行——收尾失败不等于任务失败，也不进 `finalText`。
本层**不调 `purge`**：它是无视 `scopeRef` 的全量清扫，属宿主策略（`src/tools/notes.js` 的端口注释同此）。

**`artifacts` 宁给 `null` 也不猜路径**：只有「传了 `sessionDir`」且「该文件此刻真在盘上」才给路径。
未落盘、装配期就失败、`judge.log` 一行也没写过（连 `run_outcome` 都没发出）都是 `null`；
宿主自己注入 `createStore` 时本层不知道它把东西写到哪，也给 `null`。

**`extensionCount` / `maxExtensions` 的口径**：前者是引擎**真的执行了扩轮**的次数（唯一可靠入口是
`reflection.onReflection`，它在 `governorState.extensionCount += 1` 旁边被调），后者是**生效上限**：
judge 闸门关着 = `0`（根本没额度），闸门开着且没传参 = 引擎缺省 `2`（这个 2 是引用引擎默认值，
本层**不把它下发**，不传就是引擎自己定）。**`resumable` 是事实而不是能力声明**（#207 R2）：判据只有
一条——**盘上有没有可续跑的账本**（`artifacts.transcriptPath` 此刻是不是真路径）。所以它由
`resumeFactsOf` 现算（在 `examples/pi-extension/erix-run-core.js` 里），而不是一个常量；不可续跑时
`diagnostics.resume.reason` 会写明是「没落盘」还是「落盘失败」。

`termination.reason` 一律是**引擎给的**（`end_turn` / `judge_done` / `no_tool` / `stall` /
`max_rounds_cap` / `continuation_exhausted` / `final_guard_unverified` / `aborted` / `failed` /
`persistence_failed`），语义与宿主处置建议见
[`docs/host-consumer-contract.md`「Termination decision table」](../../docs/host-consumer-contract.md#termination-decision-table-issue-170)。
本层不发明 reason、不把 abort 粉饰成成功。`failed` 时读 `termination.errorCode`（#176：引擎只透传，
没分类就是 `unknown`）再决定重试。

非 `ok` 的终局以 `isError: true` 返回（模型看得见，同时 `structuredContent` 仍在）。

## 进度

内层事件（`round_start` / `tool_use` / `tool_result` / `round_end` / `compaction` /
`model_metadata_missing` / `persistence_error` / `recovering` / `final_guard` / `run_outcome`）
经 `formatLoopEvent` 压成一行，走 pi 的 `onUpdate` 进度通道（节流 150ms，窗口保留最后 12 行，
终局强制刷一次）。观察者一律自防：进度通道抛错只计入 `diagnostics.observerErrors`，绝不反打内层 run。
落盘模式还会多两行：启动时的「落盘：transcript=… judgeLog=…」与每次扩轮的
「↻ 扩轮 n/N：round r → 上限 M」。

**进度行里那截耗时的字段来源**（issue #284 / #285 收尾，工单 261015 T5）：`tool_result` 行的 `<n>ms`
读的是 **`event.toolResult.erix.durationMs`**（引擎命名空间），顶层旧名 `duration` 只在读到
「没写 `erix` 的旧记录 / 旧事件」时作**一代回退** —— 与仓内其余读路径同一口径（`erix` 优先、顶层只兜旧记录）。
只写 `event.toolResult.duration` 在 T2 停写顶层摊平字段之后是一个**静默缺陷**（不报错，耗时的
那一截直接消失），现由 `examples/pi-extension/erix-run-e2e.test.mjs` 钉住（其中**不联网那一段始终跑**，
真机段 `ERIX_E2E_MODEL=1` 再拿一次真进度行的证据）。

⚠ **部署同步义务**：本目录是**源码**，宿主真正加载的是 `~/.pi/agent/extensions/erix-run/` 那份**安装副本**——
改了这里不等于改了那里。每次改动都要把 `erix-run-core.js` / `erix-run-jobs.js` / `erix-run-format.js` /
`index.ts` 同步过去并 `md5` 对账，随后在 pi 里 `/reload`（或重启 pi）。本仓不存「装了哪一版」的盘上痕迹，
所以这一步漏了不会有任何东西变红。**部署动作由主 agent 执行，不在改动单内**（改动单只动 `examples/`）。

**异步派工（`async:true`）没有 `onUpdate` 可刷**（那个工具调用早就返回了）：进度改由 job 自己缓存
（上限 400 行），取回入口是 `action:"status"` / `action:"result"` 里的 `progressTail`（最后 10 行）。

## 成本提示

- **一次 `erix_run` = 一次完整多轮 run**：每轮一次主力模型调用，外加治理/压缩的辅助调用。上面的
  冒烟样本（4 轮、改一行代码）实测 ↑6003 / ↓396 tokens、6.3s。
- **judge 自身也有成本**：开 judge（`maxRounds ≥ 16`）后每个 end_turn 轮多一次评估调用；工具透传
  审计（intercept）也按频率抽样的 judge 调用。要压住扩轮的花费就 `maxExtensions: 0`（一次也不扩），
  要控住总量就同时传 `maxRoundsCap` / `extensionStep`（扩轮后的总轮数硬顶与步长）。
- **`fold-llm` 每压缩一次多花一次主力模型调用**（输入约等于被折叠轮次的大小，见契约「Compaction
  strategy selection」）。本扩展删了扁平 `strategy` 选项后**不传策略**，即走引擎内置 `fold-llm`
  （注入默认 summarizer）；折叠不会因此关闭，要关掉折叠得**不给预算**。零 LLM 机械策略
  （`sliding-window`）只在「LLM 折完仍超预算」时由引擎作预算兜底接手
  （`degradeReason = "budget_fallback_mechanical"`）。
- **`maxRounds ≥ 16` 会自动开 judge**（每轮 end_turn 一次评估 + 可能的扩轮），`ERIX_NO_REFLECTION=1` 关。
  开着的 run 可以用 `maxExtensions` / `maxRoundsCap` / `extensionStep` 调扩轮形状（直传引擎
  `reflection:{…}`，**本层不改引擎默认值**：不传就一个键都不写）；`maxExtensions: 0` 是「一次也不许扩」。
  ⚠ 这三个参数在 judge 没开的 run 里**不生效**（会被整体不下发，`diagnostics.reflection.enabled:false`
  + 模型文本里一行「扩轮参数未生效」），本单不为了它们擅自把 judge 打开（那会多花模型调用）。
- 收尾用 `completion.signals`（中文完成词表，与 `bin/cli.js` 同一份）+ system prompt 里的
  「首行写「任务已完成」」提前收口，否则模型纯文本收尾会白烧到 `no_tool`（默认 3 轮无工具才停）。
- `wrapup: false`：对话型宿主不收 JSON 信封，终稿就是模型原文。
- **终稿核验 `finalGuard` 默认关** ⇒ `verification.status` 恒为 `skipped` —— **`end_turn` 不是交付证明**，
  验证要靠内层自己跑的 `exec`（或外层 pi 再跑一次测试）。**显式传 `finalGuard: true` 开启后才可能
  `verified`**，代价：最坏多 **≤2 个模型往返**（被打回重写，引擎 `finalGuardMaxRetries` 默认 2）+ **≤3 次
  guard 等待**（本层显式下发 `finalGuardTimeoutMs=10000`，不用引擎默认的 30000）。开启后的四段格式、
  两个坑与成本口径见下文「终稿核验 finalGuard（issue #314，默认关）」与契约「Host-side guard wiring
  and the deadline tail（issue #314）」。
- **声明交付物判据（`requireDeliverable` / `deliverablePaths`）会再加一份等待预算**（#391）：判据在**每次**
  guard 调用**之前**核，且与 guard 共用同一个 `finalGuardTimeoutMs`（引擎不新增旋钮）⇒ 每条判据让每次
  attempt 的上限再加一个该上限。1 条判据：`10000ms → 20000ms`，最坏额外开销 `3 × 10s = 30s → 3 × 20s = 60s`；
  N 条判据就是 `3 × (10s + N × 10s)`（本层的硬 abort 余量按这个数顺延，
  `diagnostics.finalGuard.worstCaseExtraMs` 与终局面那一行都会写出 `交付物判据 N 条`）。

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

## 测试

```bash
node --test test/examples/*.test.js                                   # 离线：core 单测 + 异步面 + details 形状 + pi 装载自证
ERIX_PI_SMOKE=1 node --test test/examples/erix-run-core.smoke.test.js   # 真机冒烟（一次真调用）
```

- **异步 steer 的投/拒/账（issue #753 C2）**：`test/examples/erix-run-steer.test.js` 钉住上节「行为」与
  「拒绝面」两张表的每一格：真 `runToolLoop` 下轮边界真的被问、队首那条真的进内层 run 的 `messages`、
  多条按 FIFO 每轮一条、队列空后回 `null`；**没 steer ⇒ 不装钩子**（`options.capabilities.hooks` 里连那个键
  都没有，且「装了但始终回 `null`」与「从不装」两个 run 的账本行与事件序列逐字全等）；`disk-only` 与
  `settled` 两面被拒且 `steerPending` 不变；`steerPending` 与 `diagnostics.steer` 在 `status`/`result`/
  `status.json`/同步载荷四面同形；`bad_params`（缺 `runId` / 缺 `message` / 空串 / 只含空白 / 非字符串）。
- 冒烟默认跳过（`npm test` 必须离线可重复）；`ERIX_PI_SMOKE=1` 才打真 relay，用 `~/.erix/config.json`
  真配置、在 `mkdtemp` 的临时目录里修一个注入的小 bug，断言「`node check.js` 打印 OK + 载荷形状正确 +
  `model_metadata_missing` 不出现」；它同时跑一次 `sessionDir` 落盘，断言 `artifacts` 里的路径真在盘上。
- `erix-run-pi-load.test.js` 在找不到已安装的 `@earendil-works/pi-coding-agent` 时整条跳过；
  指路变量：`PI_CODING_AGENT_ROOT=<pi-coding-agent 安装目录>`。
- `erix-run-async.test.js`（#234）全离线：内层 run 走注入的 `runJob`（或假 lib + 假 provider 的真
  `runToolLoop`），`cwd` / `home` / `sessionDir` 一律临时目录 —— 不碰真实 `~/.erix`（跑完
  `find ~/.erix -newermt '-25 minutes'` 应为空）。看门狗那两条用 `timeoutMs = MIN_TIMEOUT_MS`（1s），
  所是整个文件比纯静态用例多花约 2s。
- `erix-run-readchain.test.js`（**issue 261013**）也全离线（真 `src/index.js` + 真 `bin/tools.js` + 临时 cwd）：
  钉住「宿主层不截工具结果」（>4,096 字符的 `readFile`/`exec` 结果逐字等于工具原样输出、中段哨兵在场）、
  「`note_*` 四件在内层工具面里且真可执行」、以及「**不传 `sessionDir` 时真实 `~/.erix` 不得多出文件**」
  （只**读** home 做前后对比）与「`readFile` 的续读 marker 带 `formatSize` 形态的文件大小」。
  反向证入口：把截断加回 `executeTool` → 前两条当场红；把 `createInnerNotesTools` 的注册拆掉 → notes 那三条红。
- `erix-run-details.test.js`（**#237 R2**）也全离线：把形状层（`erix-run-format.js`）的**每一条返回路径**
  跑一遍——`JSON.stringify(details)` 不抛、`content[0].text` 非空、`details` 只含 plain 数据（拿
  `test/examples/plain-data.js` 里**独立实现**的扫描器判，不回读生产码的守卫）、每个 `kind` 的键集合钉死。
  它能杀什么：把活对象 `job` 塞回返回值（即 #237 的原始缺陷形式）它就红。
  **#276 另补 2 条**：终局视图加了嵌套的 `diagnostics` / `verification` 之后 `status`/`result` 两条路径仍须
  机读（不触发 `detailsDropped` 退化），且失败终局的 `details` 与**文本面**都点名 `termination.errorCode`
  （工具描述让模型「先读 `termination.errorCode` / `diagnostics`」，而模型读的是文本）。
- `erix-run-async.test.js` 里的 **#237 R4** 四条钉 `status.json` 的 tmp + rename 原子写（顺序、
  旧内容不被破坏、不留 `.tmp-` 残留、错误进 `statusWriteError` 而不抛）；注入缝是
  `writeStatusFile(input, deps)` 与 `createAsyncRuntime({deps})`。
- `erix-run-resume.test.js`（**#207 R2**）全离线：真 `runToolLoop` + 假 provider + 临时目录（`makeTmp`），
  不触网、不碰 `~/.erix`。它能杀什么：把 `config.run.resume` 从装配里摘掉 ⇒ 第二次 run 变成整单重跑
  （上下文里就没有第一次的 task / 工具结果，`rounds` 也从 1 重数）当场红；把坐标不成立的分支改成
  「静默起新 run」⇒ `provider.requests.length === 0` 那条断言红。
- `erix-run-pi-load.test.js` 除了装载自证，#237 之后还拿**真 `execute()`** 把 `started` / `status` /
  `cancel` / `result` / `list` / `unknown-run` / `error` / 同步失败八条路径的 `details` 各序列化一次
  （内层库指到不存在的路径 → 后台 run 秒回 `lib_missing`，不触网、不花模型钱）。

## 待主 agent `/reload` 实测的清单

1. **`onUpdate` 的可见性**：`onUpdate` 是文档化的进度通道（`AgentToolUpdateCallback`，
   `examples/extensions/shutdown-command.ts` 同一用法），但 TUI 里渲染成什么样 / RPC 与 `--mode json`
   / print 下会不会丢，需要真机 `/reload` 后看一次（print/json 模式无 UI，预期只是不可见、不影响结果）。
2. **`structuredContent` 是否被二次校验**：`outputSchema` 声明了终局载荷形状（`additionalProperties`
   未收紧）。若 pi 对 `structuredContent` 做严格校验，`termination` 在 abort 路径上会多带
   `usage` / `rounds` / `partial` 三个字段，届时需要把它们写进 schema。
3. **`usage` 归集口径**：`AgentToolResult.usage` 明确「不计入主 LLM 上下文」，且 `cost` 字段我们
   只能填 0（relay 侧记账）。pi 会话总额统计里会出现 `cost: 0` 的这条，是否符合预期需实测确认。
4. **`ctx.executeTool` 复用 pi 内置 read/edit/write/bash**：本实现**没走**这条路（任务书要求复用本仓
   `bin/tools.js` 的装配函数）。`ctx.executeTool` 在本机 dist 类型与 `docs/extensions.md` 里都存在，
   但示例里没有用例；若要改成复用 pi 内置工具（少一套文件/shell 实现），需要先实测该 API 的
   参数与结果形状。
5. **`exposure` / `defaultActive`**：当前是缺省 `direct` + 注册即激活。若希望它默认不声明给模型
   （按需 `pi.setActiveTools()` 再开），要确认 `/reload` 后 `pi.getAllTools()` 的可见行为。
6. **（#234 → #237 已实测）`agent_settled` 之后异步通知能不能真唤醒父会话**：✅ **已实测（`pi --mode rpc` 真进程）**。
   真常驻进程 + 真扩展 + 真模型 run：第一轮 `agent_end`（settle）在 `T+013955ms`（此刻内层 `status.json` 仍是
   `running/rounds=0`）→ **`T+025992ms` 真的又起了一轮 `agent_start`（距 settle 12 037ms）**→ 第二轮自己调
   `erix_run(action:"result", runId=…)` 取回终局四件套（`T+027957ms`），内层 `status.json` 在 `T+030012ms`
   从 `running` 走到 `completed/rounds=4`。事件流归档在同目录
   `docs/tasks/active/261010-13-erix-run-async/e2e-wake-events.txt`，时刻表与本单复核结果见上面
   「真进程 rpc e2e」那张表。
   ⚠ **边界（写清）**：验的是 **rpc 模式**（事件流可直读）；**交互式 TUI 界面层未逐字验**——具体是
   `customType: "erix-run-notify"` 在界面上渲染成什么样（本扩展没注册 renderer，预期按普通消息显示）与
   steer 在 TUI 里的排队表现。唤醒本身（「能不能再起一轮」）已不再是问号；如果 TUI 里真有显示差异，
   `action:"status"` / `action:"result"` 仍是可用入口。
