# erix_run — pi extension（pi 调度 erix 修代码）
> English version: [README.md](README.md)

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

**已移到 [ASYNC_cn.md](ASYNC_cn.md)**（英文：[ASYNC.md](ASYNC.md)）：`async:true` 立即返回句柄、job 注册表与
`status.json`、`action` 面、完成通知与唤醒、轮边界转向 `steer`、定时器归属与已知限制。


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
  `verified`**；代价账、四段格式与两个坑见 [FINAL-GUARD_cn.md](FINAL-GUARD_cn.md)，引擎侧对应契约
  「Host-side guard wiring and the deadline tail（issue #314）」。
- **声明交付物判据（`requireDeliverable` / `deliverablePaths`）会再加一份等待预算**（#391）：每条判据让每次 attempt
  的上限再加一个 `finalGuardTimeoutMs`。逐条算式与验收见 [FINAL-GUARD_cn.md](FINAL-GUARD_cn.md)。

## 终稿核验 finalGuard（issue #314，默认关）

**已移到 [FINAL-GUARD_cn.md](FINAL-GUARD_cn.md)**（英文：[FINAL-GUARD.md](FINAL-GUARD.md)）：四段格式、基点溯源
这道唯一硬闸、证据面（存活窗口 ∪ 账本，issue #797）、交付物判据的两种语义（#391）、最坏开销与红线。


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
