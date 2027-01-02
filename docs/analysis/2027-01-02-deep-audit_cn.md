# 深度架构与一致性审计 — erix-llm-kit

日期：2027-01-02（UTC+8）· 审计版本：0.44.0（`package.json`）· 基线：`NO_VCS`（无 diff）

方法：六个 wave 的对抗式代码审查（BMad `bmad-code-review`，级别 `high`，no-code / handoff）。
每个 wave 都对一个已排序的切片派 6–10 个独立视角：enclosing-flow（冷视角）、
cross-file-history（冷视角）、verification-gap、security-concurrency（冷视角）、standards-and-context、
cross-cluster seam，以及一个有界的 gap-sweep。每个候选在记录前都对照当前代码验证过；
严重度按单次出现计算，不按修复难度计算。
逐 wave 的 triage 完整记录在 `_bmad-output/code-review-whole-repo/campaign-manifest.md`；
deferred 项在 `_bmad-output/deferred-work.md`。

覆盖范围（6 个 wave，整个树上约 10,800 个文件、约 5.7 万行产品代码）：

| Wave | 切片 | Findings |
|---|---|---|
| 1 | `src/loop`（40 个文件，23,125 行） | 63 |
| 2 | `src/compact` + `src/store`（33 个文件，13,691 行） | 60 |
| 3 | `src/tools` + 顶层 `src`（26 个文件，12,207 行） | 82 |
| 4 | `src/messages`、`src/text`、`src/normalization`、`src/reflection`、`src/providers`、`src/config`、`src/skills`（24 个文件，6,683 行） | 60 |
| 5 | `bin` + `examples/pi-extension`（30 个文件，约 19,400 行） | 74 |
| 6 | 契约文档、架构文档、需求、ADR、设计文档（约 51 个文件） | 约 60 |

以下非目标未纳入审查：`test/**`（仅作证据）、`scripts/**`（一次性实验工具）、`_bmad/**`、
`.erix-sessions/**`、各版本的历史升级指南。

---

## 1. 审计结论一页纸

这个库的埋点异常丰富，失败模式大多是**静默**的，而不是崩溃。三个结构性问题在各 wave 中反复出现
（每一条都有 §3 中列出的具体代码点佐证，不是对整个代码库的笼统判断）：

1. **一个契约，两个事实源。** 同一个常量、谓词或派生值被写了两遍（甚至四遍），副本会漂移——
   token 尺子、near-limit 系数、`safeRunId`、控制文本字面量、轮级作用域、provenance 表、
   模型名载体、`MAX_SUPERSEDED`、短语表。每个都有一个 parity 测试，但都不覆盖最新加上的那个用例。
2. **"读失败"在某些路径上被当成"什么都没有"，在另一些路径上却是 fail-closed。** 同一个模块里，
   `loadEvents` 强制"读不到 ≠ 没有"，紧接着两块代码就把 `loadMessages`/`load` 的失败吞成 `[]`。
3. **按对象身份键和轮级作用域的状态应用不均匀。** `messageRounds` 是按对象身份键的 WeakMap，
   任何替换消息对象的操作（重试克隆、`normalizeMessages`）都会静默让它失效；
   `archivedOutputs` 按轮过滤，而 `toolResultsById` 和 `unrecoverableIds` 是按 run 作用域的。

还有一个本项目特有的第四个问题：**文档滞后于 #1261 / #1266 / #1289 / #928 / #929 的删除。**
run-state 快照通道、机械压缩策略、配置工厂和显示投影在代码里都已删除，但在契约、ADR、
图表和需求文档里仍用现在时描述。

---

## 2. 最高影响发现（已对照当前代码验证）

### 2.1 数据丢失 / 结果错误

| # | 发现 | 位置 |
|---|---|---|
| W1-F1 | `persistClassified` 在所有不抛错的路径上都返回 `true`（store 契约是 `Promise<void>`，写入要么 resolve 要么 reject——根本没有布尔值可读）。因此两处 `if (!persisted) return undefined` 分支都是死代码 | `src/loop/orchestrator.js:1555-1556,3638,3649` |
| W1-F2 | 重试克隆和 `normalizeMessages` 会替换消息对象，让 `messageRounds` WeakMap 失效 ⇒ 折叠的轮次标签漂移 | `src/loop/provider-runner.js:161,310`；`src/loop/messages.js:128-146` |
| W1-F3 | 摘要器 wrapper 把逐调用的滚动输出预算覆盖成 run 级上限（没有 `Math.min`）⇒ 每块最多多花约 5.6 倍 | `src/loop/orchestrator.js:1908-1924` |
| W2-F1 | 轮内的压缩结果（`recovery`、`continuationCompaction`）从不落盘；只有轮顶的折叠能进入账本 | `src/loop/orchestrator.js:6138,6244,6317` 对比 `:7039,:7081` |
| W2-F2 | `appendUserTurn` 的全量 `load` 路径不剥掉 pending 投影伪行 ⇒ 宿主行落到 `maxRound+1`，悬空的 `tool_use` 未结算 | `src/store/append-user-turn.js:449-478` |
| W2-F3 | recall 工具把 pending 伪行当作账本内容，并生成无法验证的 `evidenceRef` | `src/tools/recall.js:381-382,845-864` |
| W2-F4 | `interleaveMaterializedRows` 把插入点钳制到第一个宿主边界行，与位置无关 ⇒ 崩溃轮次的正文可能被提到更早的轮次之前 | `src/store/message-rows.js:678-690` |
| W3-F1 | `edit` 的命中计数按 needle 长度前进，跳过重叠出现——歧义守卫恰恰在文本最歧义时被绕过 | `src/tools/file-tools.js:1975` |
| W4-F2 | `reasoning_content: ""` 让 #1189 的回退失效（正是它要防的那个 400 用例） | `src/messages/canonical.js:444-447,205-212` |
| W4-F3 | `validateMessages` 完全跳过配对的 user 消息——非法块能通过并在下游被静默丢弃 | `src/messages/rounds.js:91-114` |
| W4-F50 | `stopReason: "stop"` + `tool_use` 内容：派发块由 `stopReason === "tool_use"` 守卫（`:6442`），所以工具**从未被派发**，且 `shouldContinue`（`:6588`）为 false ⇒ run 以一个悬空的 `tool_use` 块结束，没有 `tool_result`（破坏配对不变量，静默丢弃模型本想调用的工具） | `src/loop/orchestrator.js:6397-6401,6442,6588-6589` |
| W5-F5 | REPL `/reset` 残留 `.messages/.events/.folds/.recovery` 侧车 ⇒ "已清空"的上下文在下一轮复活 | `bin/repl.js:460-471,917-919` |
| W5-F6 | 会话扫描把 store 的侧车文件当作 transcript ⇒ `erix chat -r` 出现幽灵行，`-c` 可能选到 `<id>.events`（已用探针验证：含 `<runId>.jsonl` + `.events/.folds/.messages` 的目录返回 4 行） | `bin/session-scan.js:50-90` |

### 2.2 崩溃与挂起

| # | 发现 | 位置 |
|---|---|---|
| W5-F1 | MCP server 已死 ⇒ 下一次 `tools/call` 往断开的管道写，终止 CLI（任何地方都没有 `stdin` 的 error 监听） | `bin/mcp.js:177-189,289,321` |
| W5-F2 | 后台 `exec`（`cmd &`）在 `spawn` 失败时崩进程（`unref` 之前没有 `error` 监听） | `bin/tools.js:986-993` |
| W5-F3 | 异步 job 的 watchdog 按普通 `timeoutMs` 武装，丢掉了 core 算出的 `finalGuard` 余量——默认派发路径丢了它 | `examples/pi-extension/erix-run-jobs.js:1228-1238` |
| W3-F2 | `AGENTS.md` 会跟随符号链接且无界读——克隆的仓库可以把它指向凭据文件，巨大的文件会被整个缓冲并扫描 | `src/project-instructions.js:183-212` |
| W4-F49 | 缺 usage 的探测失败会丢弃已经组装好的流结果 | `src/providers/openai.js:783-789` |
| W3-F3 | `acquire` 之后任何一步抛错都会泄租约——一次失败的派发永久占掉一个 `maxConcurrent` 槽位 | `src/tools/delegation/tool.js:526-585` |
| W3-F8/F79 | `readFile` 和 `edit` 没有 `isFile()` 守卫：`/dev/zero` 死循环，FIFO 阻塞 | `src/tools/file-tools.js:1754,783-877,1936` |
| W4-F9 | `addToolCallDelta` 直接把上游给的数组下标拿来用 ⇒ 不可信输入决定数组长度 | `src/messages/openai-normalization.js:132-145` |
| W1-F28 / W3-F76 | 模型提供的正则被同步编译并运行，无界（两个位置） | `src/loop/recall-runner.js:738-760,897`；`src/tools/recall.js:190-199` |

### 2.3 安全 / 信任边界

| # | 发现 | 位置 |
|---|---|---|
| W3-F2 | 符号链接的 `AGENTS.md` 每轮都注入系统提示（见上） | `src/project-instructions.js:183-212` |
| W3-F4 | 独立 notes 执行器会认调用方传入的 `__erix` 对象；`validationError` 从不强制 `additionalProperties: false` | `src/tools/notes.js:61-87` |
| W3-F53 | `note_take` 的 `provenance.verified` 来自模型 | `src/tools/notes.js:290-292` |
| W4-F10 | `applyExtraBody` 用 `payload[key] = value` 拷贝；自有键 `__proto__` 会替换 payload 的原型 | `src/providers/http-shared.js:199` |
| W3-F52 | store 的错误文本（宿主绝对路径）被嵌进模型可见的结果 | `src/tools/notes.js:287` |
| W1-F6 | 波浪号展开没有被当作未解析的 exec 写目标 ⇒ 猜测的路径进入 `fileWrites` 账本，而 `finalGuard`/`--require-deliverable` 随后要验证它 | `src/loop/exec-writes.js:443-459` |
| W5-F69 | 三个交付物判据中有两个用原始相对 `fileWrites[].path` 对着 `process.cwd()` 做 stat，而不是 `facts.cwd`（具名判据解析正确并记录了原因，#391）⇒ `--cwd` ≠ 启动 cwd 时，真实交付物被报缺失（`unverified: deliverables_failed`），启动 cwd 里同名的文件会假通过 | `bin/final-guard.js:190`；`bin/final-guard-support.js:405,411`；对照 `bin/final-guard.js:236-249` |
| W5-F70 | `--no-notes` / `ERIX_NO_NOTES=1` 没有传给委托的子 run——`runChild` 无条件构建 notes 工具，违反模块自己的"子权限 ⊆ 父权限"规则 | `bin/delegation.js:291` 对比 `bin/cli.js:1268` |
| W5-F33 | transcript 内容和 cwd 的 basename 里的终端控制字符被原样渲染进会话选择器 | `bin/session-scan.js:108-112`；`bin/sessions.js:94-98` |

---

## 3. 架构层主题（"不自洽"那一部分）

### 3.1 一个契约，两种实现

| 契约 | 副本 | 漂移 |
|---|---|---|
| Token 尺子 | `src/tokens.js` 对比 `src/loop/recall-runner.js:82` | 本地副本比标准尺子低约 42% ⇒ "永不超预算发送"按设计就失败（W1-F5） |
| Near-limit 系数 `0.8` | 四个位置（`judge.js:661`、`judge-runner.js:65`、`orchestrator.js:6720`、`run-snapshot-executor.js:497`） | judge 提示词和 governor 可能对"是否要求了扩轮裁决"判断不一致（W1-F23、W4-F59） |
| `safeRunId` | 引擎对比 `examples/pi-extension` | 扩展的副本漏了 `.events`/`.messages` ⇒ 产物路径指向另一个 run 的侧车（W5-F8） |
| 控制文本字面量 | `src/loop/control-text.js` 的"唯一之家"对比 `orchestrator.js:6871-6879` | judge 的 nudge 仍硬编码中文方向提示和两个回退（W1-F15） |
| 轮级作用域 | `archivedOutputs`（轮）对比 `toolResultsById` / `unrecoverableIds`（run） | resume 时上一轮的结果被记到新一轮头上（W1-F8/F9） |
| Provenance 表 | `src/loop/run-state-derived.js:20-34` | 引用的每个行号现在都指向无关代码（W1-F17） |
| 模型名载体 | `budget.js` 对比 `judge-record.js` | 加一个载体，judge 记录就看不见（W1-F24） |
| 引擎桩谓词 | `recovery-rows.js` 对比 `run-state-derived.js` | 精确相等对比 `startsWith`（W1-F51） |
| `MAX_SUPERSEDED` | `tools/notes.js` 对比 `store/notes-port.js` | 一个驱动写入，另一个做校验（W3-F82） |
| 工具面生产者 | `assembleToolSurface`（`surface.js:148`）返回 `definitions` + **位置参数** `executeTool(name, input, ctx)`；`createSceneSurface`（`scene-surface.js:165-181`）返回 `tools`（不是 `definitions`）+ 结构化可用的 `executeTool`；loop 调用的是 `executeTool({ id, name, input, context, signal })` | 两种不同的不兼容：把 `assembleToolSurface` 当作 port 的 `tools`，每次调用都坏（`Unknown tool: [object Object]`）；把 `createSceneSurface` 当作 port，`validateAssemblyPort` 失败（缺 `tools.definitions`，`src/assembly.js:667`）（W1-F4） |
| Slot provider | `static.js` / `json-file.js` / `env.js` | 一个契约三种错误载体；`env` 完全忽略 slot 参数（W4-F29） |
| `usage` 事件 | 流式原始值对比非流式规范值 | 一个事件名，两种词汇（W4-F4） |

### 3.2 "读失败" ≠ "什么都没有"——但只有一半路径这样

`src/loop/orchestrator.js` 对 `loadEvents` 强制 fail-closed（`run_state_events_unreadable`，
:3675-3690），紧接着在 :3693-3697 把 `loadMessages`/`load` 的失败吞成 `[]`，让读不到的账本看起来像
"什么都没物化"，并在请求视图里把宿主消息重复一遍（W1-F14）。`resume-manager.js:695-703` 对空账本
分支做同样的事（W1-F13）。`src/store/transcript-core.js:489-494` 在 `load()` 里吞掉通道读失败。

### 3.3 按身份键与替换对象相关的状态

`messageRounds` 是按消息对象身份键的 WeakMap。两个操作替换消息对象却不重新登记：provider 重试
克隆（`provider-runner.js:310`）和 `normalizeMessages`（`messages.js:128-146`）。两者都会静默丢掉
所有轮次标签（W1-F2）。`ctx.verification` 在三个 guard 分支里被整体替换，丢掉 `guardVerdict`
（W1-F56）。`planResumeNotice` 在任何人赋值之前就读 `currentRunState`（W1-F31）。

### 3.4 不可信输入上的无界工作

`parseModelJson` 的候选扫描在模型输出上是 O(n²)（W4-F41）；recall 正则无界（W1-F28/W3-F76）；
`addToolCallDelta` 用上游给的数组下标（W4-F9）；`readResponseBody` 和 `upstreamErrorMessage`
没有大小上限（W4-F17/F18）；`src/project-instructions.js` 把整个 `AGENTS.md` 读进来（W3-F2）；
`sqlite_query`/`glob` 的上限是在全量物化之后才施加的（W3-F9）；`interleaveMaterializedRows`
和几个 folds helper 是 O(n²)（W2-F40、W3-F71）。

### 3.5 run-state 块没有注入防护

块内插值的标记没有被中和（W1-F13），`String.replace` 的替换串会在模型作者的内容里展开 `$&`/`$$`
（W3-F75）。一行看板内容里含 `[/run state]` 会截断下一次 upsert 的匹配。

### 3.6 `bin/` 边界主张错在三处

`AGENTS.md` §1 说唯一的借用是 `exec`；扩展却 import 了三个 `bin/` 模块和七个导出（W5-F55），
绕过包的 `exports` map 拿到它们（W5-F56），契约文档自己还把 `bin/` 导出写成宿主可见面（W5-F57）。
ADR-013 的 300 行上限靠把代码搬到兄弟文件规避（W5-F58），宿主侧 guard 违反 ADR-013 的规则 1 和 2
（W5-F59）。

### 3.7 文档滞后于删除

#1261 的 run-state 快照删除、#1289 的机械折叠删除、#928 的投影迁移和 #929 的配置工厂删除，
在 `docs/host-consumer-contract.md`、`docs/architecture.md`、`docs/charts.md`、
`docs/requirements.md`、`docs/testing.md`、`docs/maintenance-policy.md` 以及九个 ADR
（001、002、003、006、007、014、016、019、020——都没有状态注）里仍用现在时描述。见 §5。

---

## 4. 待决策事项（需要人拍板）

| # | 问题 | 选项 | 推荐 |
|---|---|---|---|
| 1 | **W1-F4** 两个库内工具面生产者不满足 assembly port 契约（`tools/surface.js:148`、`scene-surface.js:165-181`、`assembly.js:507,665`） | (a) 在 `assemblyPortBaseOptions` 里做适配 + 给 `createSceneSurface` 加 `definitions` 访问器；(b) 改 `assembleToolSurface` 返回结构化兼容的执行器；(c) 把 loop 改成位置参数 | **(a)** —— 保持 loop 的公开 `executeTool` 契约不变，同时修好两个生产者 |
| 2 | **W1-F28 / W3-F76** 模型提供的正则被无界编译运行（两个位置） | (a) 限模式长度 + 输入大小、拒绝嵌套量词；(b) 正则路径改成字面子串扫描（去掉模型提供的模式）；(c) 在 worker 里跑匹配并设硬超时 | **(b)** —— 光限长给不了 JS 正则硬时间上限；若模式必须保留，(c) 才是唯一的真上限 |
| 3 | **W1-F55** ADR-013 guard 宪章与现在 gate `judge_done` 的文本化工具调用启发式冲突 | (a) 加 ADR-013 修订注记录这个例外；(b) 把 gate 改回 advisory；(c) 把标记集收窄到精确的代码块 token | **(a)** —— 启发式是承重的，ADR 是必须记录它的权威 |
| 4 | **W2-F34** ADR-003 与已发货的压缩契约严重脱节 | (a) 追加状态注并重指受影响的行；(b) 重写 ADR-003；(c) 保持历史并在契约文档加一个"当前压缩契约"章节 | **(a)** —— 与 ADR-002/007/020/022 已用的惯例一致 |
| 5 | **W3-F57** ADR-005 / ADR-016 与已发货的 recall 面矛盾 | (a) 加修订注，写明 `recall_read`/`recall_ask` 是 opt-in 继任者；(b) 保持 ADR 为历史，把规则文件指向宿主契约；(c) 重写两个 recall 章节 | **(a)** |
| 6 | **W5-F58** ADR-013 的 300 行上限是**按文件**的；guard 家族靠把代码搬进 `bin/final-guard-support.js`（295 + 450 + 751 行）保持在上限内。上限到底是约束文件还是整个家族，是政策问题，不是已证实的违规 | (a) 修订 ADR-013，写明上限按文件，并记录 guard 家族为何可以跨三个文件；(b) 把 ADR 收紧成家族级上限并合并/精简 | **(a)** —— 拆分是有意为之且代码里有记录，缺的是 ADR |
| 7 | **W5-F59** 宿主侧 final guard 违反 ADR-013 规则 1 和 2（对终稿散文做正则抽取、子串包含） | (a) 让宿主 guard 像 CLI guard 一样消费**结构化 `findings`**（`bin/final-guard.js:158-166` 对传入值做 `capture.value === value`），删掉散文正则；(b) 记录宪章修订注，把宿主 guard 排除出 ADR-013 | **(a)** —— 值仍是正则从散文里抽出来的，光改成精确比较还不够 |

---

## 5. 文档漂移（Wave 6 压缩版）

**`docs/requirements.md`（+ CN）** —— 声称与 0.39.2 的实现对账，但包已是 0.44.0；FR-3.4 说策略名
不可选，FR-3.5 两行之后又让宿主显式选择 `fold-statistical`（文档内部矛盾；两个机械策略都已退役）；
FR-3.3 承诺 `protectedMessage` 和安全截断回退（#898 / 261201-07 已退役）；FR-3.6 说
`foldedPayload` 写在轮记录上（#1281 起停止写入）；FR-4.1 发布了 #929 删除的配置工厂；FR-4.2 说
`TranscriptStore` 需要四个必备方法（#1270 起是六个）；FR-1.4 说"两个 provider"（只发货一个）；
`v0.9.0–v0.39.2` 表在 EN/CN 之间逐行漂移。

**`docs/architecture.md`（+ CN）** —— §5 不变量 3 仍描述安全截断回退，而同一文档 §3.3 说它已被
删除；§3.5 列四个必备 store 方法并漏掉 `.folds`/`.messages` 侧车；§3.4 发布已删除的配置工厂且
关于 env provider 自相矛盾；`computeBudget` 公式在三份文档里都漏了 `toolDefinitionTokens` 项；
§4 把"Module map"指向 `src/`，实际在 `README.md`；CN 版还带着已不存在的 `rerun_cited` 指标，
并把旧的两参数 `executeTool` 列为受支持。

**`docs/charts.md`（+ CN）** —— run-state 快照通道在六处被描述为仍存活；Mechanism 1 描述一个
六层管线，含不存在的 `anchors` 层和 `sliding-window.js` 节点；一条悬空的 `PRV --> ANT` mermaid
边；termination 计数写 10（实际 12）；"recall / bounded-recall 已退役"与仍存活的账本 recall
层矛盾。

**`docs/host-consumer-contract.md`（+ CN）** —— `runToolLoop` 白名单漏了 `systemCatalog` 且带一个
手抄的计数；`config.input` 列着已退役的 `cacheStablePrefix`；`config.run` / `capabilities.ports`
表漏了 `recall` 和 `recallProvider`；"十八个宿主回调"后面跟了 17 个名字；"九个叶子没有扁平别名"
列了十个里的九个；Required store 层说两个方法（实际六个）；Event 通道一节把通道说成可选，
而它自己的首段说必需；suite 清单行描述已删除的可选组；`engine-api.js` 说导出
`projectTranscriptForDisplay`（它断言的是相反的）；§Fold summary structure 描述 `prependSummary`
（#1027 已删）；三节仍读 `<runId>.state.json`；:5009/:5011 重复标题；§Run state 一节有一句被
删除编辑弄坏的残句；snapshot-cell-axes 表引用了一个不存在的测试文件和两个超出 EOF 的行号。

**`docs/testing.md`（+ CN）** —— 点名三个不存在的测试文件；写 Node `>=22`（实际 `>=22.5`）；
E2E glob 的说法与目录对不上。

**`docs/maintenance-policy.md`（+ CN）** —— 三个过期计数；说 `0.3.x` 没有 `_cn` 孪生（有）；
说 `docs/delivery/` 不存在（存在）；`docs/soak.md` 是活文档但没有 EN 孪生和归类。

**状态横幅只覆盖拼写、不覆盖退役的 ADR** —— 003 带 2026-10-29 的"退役拼写"横幅，却仍把
`fold-statistical` 称为工具循环的默认（261130-02 / #1289 已退役）；其余都没有状态注：001（env
适配器退役，#929）、002（recall + checkpoint，#36/#838/#1261）、006（工具 provider，0.31 包）、
007（recall 工具，#36/#896）、014（port 表，#926/#1261）、016（recall 重引入，#896）、
019（整个 run-state 权威模型，#1261）、020（投影路径，#928）。CN 孪生还缺 005 和 008 的
#1050/#1051 修订、013 的整段修订注。

**README 的模块地图** —— 漏了 `src/assembly-validators.js` 和 `src/board-budget.js`；仍点名
`fold-statistical`、`tools/providers` 和一个 run-state store 通道。

---

## 6. 覆盖与限制

- 每个 wave 切片里的每个文件至少派了三个冷视角，外加 verification-gap、standards-and-context
  和 cross-cluster seam 审查员；53 个 lens 运行全部返回且都有 `Checked:` 行。`failed_layers`：
  无。每个 wave 都跳过 `intent-alignment`（没有提供 intent 文件——这是通用缺陷审计，不是规格符合性审计）。
- `base_revision: NO_VCS` —— 没有 diff 和基线，所以每个仅靠历史的检查（被删的守卫、被回滚的修复、
  blame、"当时写的时候是否属实"）都记为 `Cannot verify from diff` 并写明定案检查。
- 审计期间没有跑测试、构建或门禁（no-code 审查）。每条发现都是对当前代码的实读；需要运行时证据的
  （探测时序、MCP server 崩溃、并发 fresh start、大小写不敏感卷）标为 PLAUSIBLE 并带定案检查，
  在 `_bmad-output/deferred-work.md` 里。
- **独立第二意见**（`copilot_cli`，readonly，`cp-2701020128-c48mhj`）：抽样 20 条主张。对照当前代码
  仍成立的三条修正已采纳（W1-F1 改写为死代码、W4-F50 改写为"从未派发"、§3.1 工具面后果收窄）；
  三条质疑经探针反驳后原结论保留（W1-F3——wrapper 仍覆盖逐调用的 `request.maxTokens`，
  `provider-summarizer.js:267` 对比 `orchestrator.js:1924`；W5-F6——一次扫描探针对一个 run 返回 4 行；
  §4 #2——给正则限长不是时间上限，因此改了推荐而非发现）。
- Deferred（PLAUSIBLE，带定案检查）：7 项——fresh-start 占用检查-再行动、round-judge 超时不对称、
  文件 store dedup 缓存戳竞态、大小写敏感的保留前缀匹配、`cancelUserTurn` 检查-再行动、
  `revokeGuard` 的非原子守卫、`lastFoldSummaryText` 的 per-instance 状态。

---

## 7. 独立第二意见（copilot_cli，readonly，run `cp-2701020128-c48mhj`）

抽样 20 条主张（12 个代码锚点 + 8 条文档陈述）。逐条对照当前代码复验后：

**采纳（3）** —— copilot 对：

| 报告原话 | 修正 |
|---|---|
| W1-F1 "丢弃 store 布尔值，拒写丢行" | store 契约是 `Promise<void>`；wrapper 在所有不抛错的路径上返回 `true`，所以两处 `if (!persisted)` 分支是死代码。无数据丢失。 |
| W4-F50 "跑了工具却没读结果" | 派发块由 `stopReason === "tool_use"` 守卫，所以工具根本没被派发；run 以悬空的 `tool_use` 结束。 |
| §3.1 "每个工具调用都返回 `Unknown tool: [object Object]`" | 两种不同的不兼容：`assembleToolSurface` 有正确的 `definitions` 但执行器是位置参数；`createSceneSurface` 有结构化执行器却返回 `tools` 而非 `definitions`（`validateAssemblyPort` 失败）。 |
| §4 #2 推荐"给正则限长" | JS 正则没有硬时间上限；推荐改为"去掉模型提供的模式"（或在 worker 里跑）。 |
| §4 #6 / #7 | #6 是关于**按文件**上限的政策问题，不是已证实违规；#7 需要结构化 `findings`，值仍是正则从散文里抽出来的，光精确比较不够。 |

**探针反驳（3）** —— copilot 错，发现保留：

| 发现 | 为何成立 |
|---|---|
| W1-F3 | `createProviderSummarizer` 构建 `request.maxTokens = perCallMaxTokens`（`src/compact/provider-summarizer.js:267`，逐调用滚动输出预算）；orchestrator 的 wrapper 用 `{...request, maxTokens: summaryMaxTokens}` 展开（`src/loop/orchestrator.js:1924`）——那个 `Math.min` 是对 **run** maxTokens 做的，不是对 `request.maxTokens`，所以逐调用预算仍被覆盖。 |
| W5-F6 | 探针：含 `<runId>.jsonl` 加 `.events.jsonl` / `.folds.jsonl` / `.messages.jsonl` 的目录，`scanSessions` 返回 **4 行**（过滤是 `endsWith(".jsonl")`，`belongsToCwd` 会匹配带前缀的侧车 id）。 |
| §5 FR-3.4/3.5 · ADR-003 | FR-3.4 与 FR-3.5 在同一张表里自相矛盾；ADR-003 的横幅只覆盖已退役的*拼写*，不覆盖已退役的策略谱系。 |

copilot 对"静态审计最可能漏掉什么"的回答：多通道写入与工具副作用之间的并发/取消/崩溃交错，
以及需要多进程故障注入才能验证的 TOCTOU / 部分提交 / 重放问题——与 `_bmad-output/deferred-work.md`
里的七条 deferred PLAUSIBLE 项一致。
