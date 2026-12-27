# Store 设计 v2 与 Gap 清单 —— 独立第三方审计（第二意见）

> 2026-12-27 落库（已按 `2026-12-27-store-audit-experiments.md` 的结论修订）。原文件为 `/tmp/store-audit-261227/gap-audit.md`。文中 `design-v2-and-gaps.md` / `prior-run-findings*.md` 是当时的临时材料（未入库）。

## 取证边界

**基线**：`erix-llm-kit` @ `daf135a6`（本地 `package.json` 为 0.40.0）；`erix-station` @ `e7047031`。开工时两仓 `git status --porcelain` 均为空。
`git diff daf135a6 v0.40.1 -- src/store src/loop src/tools test/contract docs/host-consumer-contract.md` 只动了 `src/tools/delegation/*`、`src/tools/index.js` 和契约文档 ⇒ 本文的 `src/store`、`src/loop` 锚点对 station 实装的 0.40.1（`runner/package.json:11`）同样成立（契约文档行号可能漂移）。

**输入材料**（`/tmp/store-audit-261227/`）：`design-v2-and-gaps.md`、`prior-run-findings.md`、`prior-run-findings-2.md`、`report.md`，均通读。`copilot-findings-raw.md` 未读（任务单未列）。

**`BLOCKED: /home/eric/.copilot/session-state/609b036b-f1b8-4915-8400-372d1ab3848e/files/`**（权限拒绝，未换工具绕过）。这是任务单标「需要时看」的可选材料，所以我**没有因此停工**；`/home/eric/.copilot/pi-runs/*/output.log` 我也没去读。后果：凡标「第一轮 / 第二轮实跑」的结论，我只从两份 findings 文件转引，**没看过原始日志**，我自己核过的另标「本轮核验」。

**实际打开过的仓库文件**：见文末「取证清单」。

**记号**：`✅ 本轮核验` = 我本轮读代码或跑命令确认；`⟲ 转引` = 只引前两轮结论；`推断` = 读代码推断、没有跑过。
路径缩写：`kit/` = `/home/eric/projects/erix-llm-kit/`，`station/` = `/home/eric/projects/erix-station/`；不带前缀的 `src/…`、`test/…`、`docs/…`、`bin/…` 都在 kit。

## 逐条裁决

| 项 | 裁决 | 一句话 |
|---|---|---|
| 1-1 key 列名 | 部分同意 | port 叫 `key` 可以；物理列名不该由引擎定；`run` / `runId` / `run_id` 三个名字会打架 |
| 1-2 写口形状 | 部分同意 | 纯加法可以；legacy 路由远不止按 `kind` 分 |
| 1-3 预写 `seq` | **反对 A（按现写法）** | 三处踩空；B 原样也不行，建议「先收件、后定位」 |
| 1-4 events 闭集与 key | 部分同意 | 闭集漏项；key 缺轮次或代际 |
| 1-5 `origin` | 部分同意 | 写入方声明对；旧行反推是有损的 |
| 1-6 代际边界 | **反对** | 按现写法 resume 会丢执行证据 |
| 2-1 D5b | 同意方向 | 可先做更小的现网修复；还有第二个配额 |
| 2-2 `exec-intent` | **反对「取代」** | 改了重放语义 |
| 2-3 `partOf` | 部分同意 | 判据要先定剥离规则；`partOf` 不只服务折叠 |
| 3-① golden | 同意要做，反对「现有的就够」 | 覆盖太窄，且与停写清单冲突 |
| 3-② 加法 + 兼容层 | 部分同意 | 引擎会长期双写路径，要定退出版本 |
| 3-③ station | 部分同意 | station 没有 `appendFold`，停写即丢功能 |
| 3-④ `loadRawRows` | 同意保留 | 但 v2 下它返回什么没有定义 |
| 4 顺序 | **反对现排法** | 第 3 步依赖第 4 步才建的表 |

### 1-1　key 列叫什么 —— 部分同意

- ✅ 依据属实：`bin/cli.js:1047`（`runId = options.session ?? …`）、`station/runner/worker.js:844`（`sessionId ?? runId`）与 `:1686`。契约本来就写着 `runId` 是「持久化血缘，不是一次逻辑运行」（`docs/host-consumer-contract.md:8166`，0.40.1 在 `:8199`）。port 参数叫 `key` 与 `appendUserTurn` / `cancelUserTurn` 一致（`src/store/cancel-user-turn.js:57` 起的签名）。
- 不同意「表列名 `ledger_key`」写进引擎设计：引擎没有表，只有 port。station 现有列叫 `transcript_key`（`station/deploy/migrations/0006-session-transcript.sql:24`、`0038-transcript-recovery-rows.sql:49,63`），没有理由要求它改名。契约只需定义语义。
- 要一起定的撞名：设计里 `folds` 的 12 列仍有 `runId`（指账本键），`rounds`/`events` 又新增 `run`（指实例 uuid），station 的 `transcript_rounds` 还有自己的 `run_id`（站内 run 行 id，`0006:12-19,23`）。三个近名三个含义。建议实例列叫 `invocation_id`，账本键在所有表里统一一个名字。

### 1-2　写口形状 —— 部分同意

- 同意不做「一个 `appendRow` + table 字段」。
- 不同意「按 `kind`/形状路由」够用。今天走进 `appendRound` 的至少有这些形状，多数**没有 `kind`**：

| 行形状 | 写点 | `kind` |
|---|---|---|
| 轮记录 | `src/loop/orchestrator.js:6708-6808`，写在 `:6892` | 无 |
| 消息行 | `orchestrator.js:3384-3420` | `message` |
| `:control:` 正文行 | `orchestrator.js:3358-3371` | 无 |
| `:resume` 行（`messages` + `toolOutputs`） | `orchestrator.js:5819-5840` | 无 |
| 引擎事实行（`messages: []`） | `orchestrator.js:3635-3647` | 无 |
| 续跑种子行 `round:0:seed` | `src/loop/resume-manager.js:1165-1175` | 无 |
| 宿主 `:input:` 行 | `src/store/append-user-turn.js:365-372`（全量路径同形） | 无 |
| 取消标记 | `src/store/cancel-user-turn.js`（末尾 `appendRound`） | `cancel` |

  恢复行走**另一个方法** `appendRecoveryRow`（`src/store/memory.js:113`，引擎侧 `orchestrator.js:3670-3697`），设计没说它怎么映射到 `events`。路由只能靠 key 模式和字段嗅探，而 key 模式正是 v2 要删的东西 ⇒ 路由表要作为契约的一部分逐行写清，含 L7 的混合行。
- 漏了反方向：新引擎遇到只实现 `appendRound` 的旧宿主怎么办？新方法只能是可选能力，引擎就要长期保留旧写路径。station 现在实现的写方法只有 `appendRound` / `appendRecoveryRow` 那几个（`station/runner/lib/store.js:89-198`）。

### 1-3　预写 user turn 的 `seq` —— 反对 A（按现写法）

现状（✅）：预写行 `round = max(round)`、无 `seq`（`append-user-turn.js:344-372`，设计意图注释在 `:199-202`）；续跑 `ctx.rounds = max(records.round)`（`resume-manager.js:821`），崩溃轮另算且只取大（`:918` 一带 `Math.max(ctx.rounds, crashRound)`）；主循环 `round = rounds + 1`（`orchestrator.js:5889`）。

A 的三个踩空点：

1. **补跑结果落错轮**（⟲ 第二轮 N8；**已限定**，见 `gap-audit-experiments.md` E-A/E-D）：**只对「只改写侧」成立** —— 预写占了 `max+1`，`rounds` 就等于预写轮，结果进了预写轮而不是崩溃轮（实跑得 `msg:2:1`，现状是 `msg:1:2`）。设计稿的**完整方案 A** 还要改轮号推导，实测**不落错轮**（`msg:1:2@r1`）；但它仍不该落地，理由换成：crash1 下今天读序的问答仍错（E-A 矩阵），以及下面第 2 点的 #1192 撞键（E-A 实证）。
2. **新推导规则有反例**（L1，✅ 本轮核验代码；**已实测**）：#1192 作废轮弹掉 assistant、不写消息行（`orchestrator.js:6129-6139, 6185-6190`），但轮记录照写（`:6425`、`:6892`）。「最后一个有 assistant 消息的轮 + 1」会**复用作废轮号** ⇒ 与它的 `rounds (key, round)` 主键 / `:engine:round:<n>` 键相撞 —— 实测 `persistence_failed`，且**不带追问也挂**（问题在推导本身，不在预写）。
3. **适用面比设想小**（N2，✅ 本轮核验）：station 有活跃 run 时 `postMessage` 直接抛 409 `run_in_progress`（`station/portal/src/sessions.js:1149-1155`），不预写。预写撞上「崩溃现场」只发生在前一个 run 已死之后——正是第 1 点的场景。

B 原样也不够：同轮取 `最大 seq + 1` 后，续跑补的 `tool_result` 拿到更大的 `seq`，按 `(round, seq)` 排就是 `assistant[tool_use] → user[新追问] → user[tool_result]`，非法消息序。快路径还得多一根「某轮最大 seq」探针（现在只有 `loadMaxRound`，`append-user-turn.js:315`）。

**建议的第三案 C**：宿主只「收件」（`ext_id` + 正文 + ts，不分配 `(round, seq)`），引擎在**结清/补跑完崩溃现场之后**物化进 `messages`（`round = 新轮, seq = 0`）。「轮 = 请求-响应」成立，取消未消费输入变成删待办语义，#1192 也不影响。代价：`load()` 要把未物化的输入投影在尾部；新增一种 events kind。

**✅ 已实验**（`gap-audit-experiments.md` E-A）：v2 读序下 **10 个场景全部合法、问答序对、提问恰一次、无主键碰撞**，且不受 #1192 影响。落地必须补四条：**C1**「取待办 + 写消息」必须原子（分两步会「撤回成功但消息照样被消费」）；**C2** 全新启动路径也要消费待办（否则同一句话问两遍）；**C3** 引擎读账本的口不得混入待办投影；**C4** 空账本续跑要引擎处理（今天会抛）。两处行为变化：crash0 + `replay:"safe"` 下重放 **0→2 次**；续跑前 `load()` 在 crash0 就不合法（现状合法）。

### 1-4　events 的 kind 与 key 规则 —— 部分同意

同意闭集 + 确定性 key + 不含时间戳。`partial-text` 不列入可以接受（L12，随 `partial` 退役）。要补：

- **漏了引擎事实行**：`foldedSummary` / `ttlDegradations`（`orchestrator.js:3628-3647`，`src/compact/fold-summary-journal.js:37-43`）。里面是模型生成的逐字摘要和降级占位符，续跑要用（`resume-manager.js:770-772`），不可重算（L8）。
- **配额不止一个**：超窗自恢复是独立的一次性配额（`orchestrator.js:5981-5991`，续跑读 `resume-manager.js:594`）。`semantic` 与 `storeFoldsChannelAbsent` 也没有 kind（见下节 M7）。
- `quota:<name>:<round>`：配额是「每条血缘一次」不是「每轮一次」，读侧必须按 `kind + name` 存在性判断，不能按整 key。
- `exec-intent` / `tool-result-unledgered` 的自然键必须带轮次：`tool_use_id` 不保证 run 内唯一（`orchestrator.js:3143` 注释，#284）。今天的键就是 `round + event + toolUseId`（`src/store/recovery-rows.js:62-63`），不能退化成 `<kind>:<id>`。
- `board:<seq>` 的 `seq` 没有来源，要改成可从事实推导的东西（触发它的 `round + tool_use_id`）。
- 代际必须进 key，见 1-6。

### 1-5　`origin` 怎么定 —— 部分同意

同意「写入方声明、不从内容反推」，同意放列上（不能塞进 `message`：契约套件钉住未知字段和 source 标记逐字往返，`test/contract/transcript-store.js:255-270`）。两点保留：

- `meta.source` **不只是显示子类**：`judge-control` 参与续跑判定（`resume-manager.js:326`）。`origin` 与它会并存，要写死「行为判定仍看 `meta.source`」或者一次迁完。
- 5 值里的 `engine` / `judge` 分不开旧数据：guard 扩轮、终局、续跑告示等都盖 `judge-control`（`orchestrator.js:4216,5465,5806,5863`、`termination.js:675`）；宿主插话是 `host-steer`（`orchestrator.js:3430,3468`）。兼容层反推只能合成一类或留空，别承诺能还原。

### 1-6　代际边界 —— 反对

设计写「代际边界 = 最新那个 run 的 events，读侧只认当前 run 的事实」，`run` = 每次 `runToolLoop` 一个 uuid。

- `clearRecoveryRows` **只在 `resume !== true` 时执行**（`orchestrator.js:2537-2539`）。续跑进程必须读到上一个进程的恢复行（`resume-manager.js:93-108` → `:943-947` 装进执行证据 → `:989-1010` 决定重放）。续跑本身是一次新的 `runToolLoop`，只认「当前 run」= **零证据**：副作用工具可能重放、配额重发、白板/todo 丢失。
- 换成「最新的 run」也不行：run1 执行工具后崩，run2 续跑写了任意一条事件又崩，run3 只看 run2 ⇒ run1 的证据丢了。
- `events` 主键是 `(key, event_key)`、不含 `run`：同一 key 全新启动后轮号从头数，`quota:x:3` 这类键撞上旧代行，新事实被当幂等跳过或报冲突。今天靠清盘避免，v2 把清盘删了。

**替代**：加 `epoch`（代际号）。只有全新启动（`resume !== true`）时 +1，续跑继承；`epoch` 进 `events` 主键；读侧取当前 epoch 的全部事实。实例 uuid 可以另存作审计，不参与过滤。开代本身写一条事件即可，append-only 成立。

**✅ 已实验**（`gap-audit-experiments.md` E-B）：三条反对理由全部得到实测支持（只认当前 run ⇒ 副作用工具执行 2 次、配额每进程重发、白板/todo 丢；「认最新 run」在 G 场景读到旧代行）。**但只改 `events` 主键不够**：同 key 第二次全新启动时 `messages`/`rounds` 照撞（输出不同 ⇒ `persistence_failed`；输出相同 ⇒ **整代静默消失**）⇒ 要么四张表主键都带 `epoch`（`folds` 也要按代过滤），要么走更小的备选：**非空账本拒绝全新启动**（fail-closed，新一代 = 新 key；代价是收紧契约里「复用 `runId` 新起会清恢复行」那条）。另：开代口必须是**强制能力**（今天 `clearRecoveryRows` 缺席只降级告警 ⇒ 换成 epoch 后缺席 = 永远停在旧代）；并发全新启动的代号分配未测。

### 2-1　D5b —— 同意方向，三处要补

- ✅ 代码：内存置位（`orchestrator.js:5528`）→ 写 control 行 → 刷快照且失败不致命（`:5540` 起）；续跑**只读快照**（`resume-manager.js:590`）。⟲ 第二轮 N6 实跑复现：对照 `1→0`，注入后 `1→1`。
- **现网修复不用等 `events` 表**：control 行已经先于快照落盘，续跑时「账本有该行 OR 快照为 true」即可（`report.md:322-328` 早已这么提）。注意 slot 有两个：`guard-extend` 与 `deliverables-gap` 共用同一配额（`orchestrator.js:5529`、`:5627`）。
- 超窗自恢复配额要一起做：它的账本兜底看 `compactionStats` 里的 `trigger`（`orchestrator.js:5977-5979`），那是 32 条滚动窗口且要压缩完才有。第一轮 L5 指出真实窗口在「配额已领、折叠进行中」——**✅ 已复现**（`gap-audit-experiments.md` E-D：折叠中有缺口，重试中没有）。
- 旧账本升级期必须保留「快照 OR events」，只从 events 推导会让升级瞬间全部重发。

### 2-2　D11 / `exec-intent` —— 反对「用它取代 `tool-executed`」

- ✅ `tool-executed` 写在**结果行之后**（`src/loop/run-snapshot-executor.js:433-437`：先 `journalToolResult`，再写身份事实）。所以「它大概率冗余」说得通（`report.md:187` D11，标的是推断）；但 `exec-intent` 写在执行**之前**，含义从「执行过」变成「打算执行」，这不是去冗余。
- ✅ 实跑（复核，见 `gap-audit-experiments.md` E-D）：`replay:"safe"` 工具崩溃时无恢复行，现行重放 **1 次**，变体 **0 次**（N7 成立，用变体代码本身复跑也是 0 次）；变体红 3 条成立；第一轮 L4 的数字应为 **287 过 / 4 红（共 291）**，第二轮报的「730 条基线」**无法复现**（文件集没记录）。
- ✅ 原因：重放条件是「不在已执行集合里」（`resume-manager.js:999-1006`），意图被当成执行 ⇒ 声明了可安全重放的工具也不放了。同一集合还喂 `judgeInterceptCount`（`:947`）和「同批更早调用已完成 ⇒ 后续可放」（`:1002-1004`）。
- **建议拆成两个决定**：① 删 `tool-executed`，执行证据改从结果行 / `tool-result-unledgered` 推导（先证明等价）；② 若要 R2「意图先于动作」，`exec-intent` 作为**新增**证据，三态处理：`safe` / `always-replay` 照旧重放（不看意图）；非 safe 有意图无结果 ⇒ 桩写「可能已执行」；无意图 ⇒ 桩写「未开始」。

### 2-3　`partOf` 归并 —— 部分同意

「不相等就不删 `partOf`」这个兜底是对的。但判据现在不可执行，规则也有盲区：

- **逐字节相等不可能直接成立**：`load()` 输出的每条消息带 `round_no` / `row_key` / `msg_seq`（`src/store/message-rows.js:271-282` 及其后的 stamp），设计要删后两套地址。要先写死剥离/映射规则。
- `row_key` 是**模型可见**的：`recall_read` 的 evidence 入参把它列为必填（`src/tools/recall.js:309`，运行时校验 `:75-76`）。删它是工具 schema 的破坏性变更。
- `partOf` 的消费者不止折叠：结清判尾行（`append-user-turn.js:56-70`）、续跑定锚（`resume-manager.js:369-370,418,706`）、`foldLedgerMessages`（`message-rows.js`），station 还**抄了两份**折叠实现（`runner/lib/transcript-fold.js`、`portal/src/transcript-fold.js`）。
- 规则「同轮全 `tool_result` 行归并」要覆盖不带 `partOf` 的结清行（L6）和**不相邻**的结果行——station 注释记了真标本：`tool_use` 与 `tool_result` 之间夹着 `:input:` 文本（`station/runner/lib/store.js:97-99`）。
- ⟲ 复核（`gap-audit-experiments.md` E-D）：**336 次 `foldMessageRows` 调用**零差异（不是「201 条账本」；探针只比 `round`/`role`/`content`，不比较戳），且只证明正常路径；归并只在该轮有载体行时发生（`message-rows.js:405` 的 `group.carrier === -1` 分支），golden 投影定义要说清无载体时怎么办。`partOf` 指向本组**第一条结果行**（N11 修正，成立）。
- **新增现网缺陷（与 v2 无关）**：结果全落盘、轮记录未写时崩溃 ⇒ 续跑没有桩要补 ⇒ 不写 `:resume` 载体 ⇒ `load()` **永久**返回两条相邻 `tool_result`（`message-rows.js:405`）。v2 投影改成不依赖载体即可消除。

### 3-① golden 安全网 —— 同意要做，现有的不够

✅ 本轮跑了 `node --test test/store/message-journal-golden.test.js`：5/5 过。但夹具只有 `single-run`、`crash-resume` 两个场景、16 条记录、11 个键（`round, roundKey, dedupKey, messages, summary, l0facts, response, textPreview, toolUses, runState, judge`）；**没有一条真 summary**，没有折叠、取消、结清、恢复行、`toolOutputs`、`compactionStats`。自述是「对照老账本透传」（`message-journal-golden.test.js:107-116` 一带）。⇒ 要先补这些场景的夹具（N3 成立）。
还有一处直接冲突：这 11 个键里有 `summary` / `l0facts` / `textPreview` / `runState`，设计要停写 ⇒ 「`load()` 逐字节一致」要么靠投影重算（`summary` 算不回来，见下节第 1 条），要么改判据。

### 3-② 写纯加法 + 读兼容层 —— 部分同意

方向同意。问题见 1-2（双写路径长期存在）。「留一个大版本」与仓库版本口径对不上：破坏性变更走 minor 并附宿主升级指南（0.40.1 `AGENTS.md:81-82`），要写清哪个 minor 删。

### 3-③ station —— 部分同意

- 同意先实现新方法、`record jsonb` 保留。
- ✅ **station 没有 `appendFold` / `loadFolds`**（全仓只有注释提及，方法面见 `runner/lib/store.js:89-198`；`portal/test/event-surface-contract.test.js:167`）。折叠事实今天只活在轮记录里 ⇒ 「`foldedFacts` 归 folds、轮记录停写」在 station 上等于删功能。前置条件必须是「station 先落 folds 表」。
- 「`record` 列留作投影缓存」要说清真相源是谁；否则就是新旧两处双写，漂移无人发现。

### 3-④ `loadRawRows` 保留 —— 同意，但定义不足

它是引擎的硬依赖（补上了前两轮「下游未查」）：续跑的去重键空间与 `seq` 播种、补跑定锚（`resume-manager.js:650` 一带、`:1045` 一带的 `anchorRows`）、`appendUserTurn` 快路径结清（`append-user-turn.js:322`，缺它返回 `ledger_probe_absent`）。这些读者用的是 `dedupKey` / `partOf` / `seq`——v2 全删了两个。「保留 = 未投影的原始行」要给出 v2 下的行形状和跨三张表的排序规则。

### 4　顺序 —— 反对现排法

1. **第 3 步依赖第 4 步**：「不可重算事实迁 `events`」时 `events` 表还没建。
2. **golden 排在第 4 步**，但第 2、3 步已经改 `load()` 形状（删 `toolOutputs`、快照退役带走 `runState`），与 Gap 3-①「先立安全网」自相矛盾。
3. **D10 抽语义核心不该硬挡 P0**：D1（`src/store/file.js:656` 读路径截断）、D3（`:36` `safeRunId`）、D4（`:923-925`）都是单点现网 bug（`report.md:176-179`）。先修。
4. P0 还应加：D5b 的最小修法、L2 / 半结清（见下节）。

**建议顺序**：补 golden 夹具 → P0（D1/D3/D4/D2/D5b/半结清）→ D10 → 建 `events`（含 epoch）并双写 → 快照退役（续跑改读账本）→ `messages`/`rounds` → station（含 folds 表）→ 删 legacy、删 `partOf`。删 `partial` 与其他步骤无依赖，随时可做；删 `toolOutputs` 要等全文去处定了（M9）。

## 我漏掉的 gap

M1–M8 大致按严重度排（M9 为定稿前补查，级别「高」）。M1、M2、M9 是「不解决就别动手」。

### M1　`summary` 不是派生物，停写即永久丢失（高；本轮新发现，前两轮未列）

设计把 `summary` 归为「派生/投影」。实际它是模型输出里 `<erix-summary>` 标记的内容，`parseL1Summary` 提取后**把标记从正文里删掉**（`src/reflection/l0.js:112-134`），而且删在任何落盘之前（`orchestrator.js:6159` 提取、`:6168` 改写 `content`，之后才写消息行 `:6185` 起）。账本里再没有第二份。
读者：续跑灌 governor 历史（`resume-manager.js:780-796`）、CLI 展示（`bin/display/projection.js:296,343`）、station（`portal/src/display-projection.js:317,364`、`portal/src/session-view.js:186-190` → DTO `hasSummary`）。✅ `node --test test/loop-resume-summary-history.test.js` 2/2 过，它钉的正是续跑透传 `summary`。
注：station 测试注释称现网 17 条**折叠行**的 `summary` 都是 `"missing"`（`portal/test/session-view.test.js:1591`），现网影响面可能不大，但丢的是能力。**处置**：`rounds` 保留 `summary` 列。`l0facts` 可以停写（已有回退重算 `resume-manager.js:781-785`），`textPreview` 也可以（展示有回退读它，`projection.js:455`，需改投影）。

### M2　拆成三张表后丢了「跨类追加序」（高；本轮新发现）

今天账本是一条追加序列，有逻辑直接靠行位置判断：
- 撤回：目标行之后出现任何引擎行 ⇒ `turn_already_consumed`（`src/store/cancel-user-turn.js:108-115`）。
- 续跑定锚：`countResumeAnchor` 去掉尾部宿主行（`resume-manager.js:249`）；补水逻辑按「尾部宿主追问排在引擎正文之后」切分（`:517` 起）。
`messages` 按 `(round, seq)`、`rounds` 按 `round`、`events` 按 `event_key`，彼此没有先后。需要账本级单调 `append_seq`（station 为此专门补过：`0016-transcript-append-seq.sql:28-54`），或把「已消费」改成显式事实。设计里没有。

**✅ 已实验**（`gap-audit-experiments.md` E-C）：依赖跨表顺序的是**四处**（本报告原来只列了三处）——补上第四处：**消息折叠** `foldMessageRows` 把整轮正文挂在**轮载体行所在下标**上（`message-rows.js:374-446`），载体换表后相对预写行的位置一变，整轮正文就跟着搬家（二次续跑那格）。**不补全局序 = 不可行**（撤回假拒、锚点偏 1、补水与二次续跑错序）；`append_seq` 与显式「已消费」事实**都有条件可行**，且**不是二选一**：`append_seq` 做 `load()` 顺序兜底（与今天一致），撤回判定改认显式事实（随方案 C 几乎白送，还能关掉「在途撤回」那个缺口）。

### M3　`rounds` 缺列，且有一个是续跑必读（高；L9，补证）

轮记录实际写的字段（`orchestrator.js:6708-6808`）里，下列既没进列、也不在停写清单：

| 字段 | 读者 | 丢了会怎样 |
|---|---|---|
| `foldedRoundRange` | `resume-manager.js:822-825`（`foldedThrough`）、`orchestrator.js:1896-1906`（水位线） | 续跑不知道折到哪。宿主实现了 `folds` 才可能从 `cutRound` 推回，station 没实现 |
| `folded` / `foldedPayloadMeta` / `navigationRecord` | `projection.js:278-303,376-383`、station `display-projection.js:299-324,397-404`、`portal/src/sessions.js:728-813`（归档读口） | 折叠展示消失 |
| `toolUses`（N10） | `projection.js:342`、station `display-projection.js:363` | 展示元数据消失（可从消息重算，但要写投影） |
| `roundKey`（N10） | `append-user-turn.js:356`、`cancel-user-turn.js:91`、`message-rows.js:84`（载体判定）、`src/tools/recall.js:509` | 旧账本的 key 回退失效 |

另外 `foldedPayload` 在停写清单里：它是被折走正文的归档。消息行永久保留时确实冗余，但要确认归档读口改读 `messages`，且旧账本（正文只在归档里的情况）迁移时不丢。

### M4　折叠事实行无归处（高；L8）

`foldedSummary` / `ttlDegradations` 是独立的事实行（`orchestrator.js:3635-3647`），五张表都放不下：`folds` 的 12 列没有逐字摘要和指纹，`events` 闭集没有对应 kind。续跑靠它复用摘要、还原 TTL 降级；丢了会重新调付费摘要器，请求前缀也会变。
同类：`foldedFacts` 「归 `folds`」，但 `folds` 的列里没有它的 `text` / `source` / `origin` / `truncated`（station 读这些：`session-view.js:239-315`）——**「12 列不变」和「`foldedFacts` 归 folds」不能同时成立**。

### M5　`messages` 主键要求的 `seq`，多数带正文的行没有（高；N1，扩展）

没有 `seq` 的带正文行不只 `:control:`（`orchestrator.js:3364-3371`），还有 `:resume`（一行多条消息）、续跑种子行、宿主 `:input:` 行。
- 新写：要确定性分配；`nextMessageSeqByRound` 只数已有 `seq` 的行（`message-rows.js` 同名函数），混写期会撞号。
- 旧账本：这些行的顺序是**数组/追加序**，今天用 `2^31 + 下标` 做地址（`message-rows.js:229,278-280`）。迁移要给出确定性合成规则，并且和 `recall` 的旧地址对得上（见 2-3）。

### M6　现网缺陷：两个调用只落了一个结果时，结清什么都不做（高；与重构无关）

第二轮留下「半数结果时结清报 `clean`，原因未查」。本轮查清并复现（单点探针，内存 store，未改仓库）：

```
账本：assistant[tool_use t1, t2] → user[tool_result t1]
appendUserTurn(next) 返回 {"key":"r","dedupKey":"r:input:1","round":1,"written":true}   # 没有 unsettledToolUses
账本变成：assistant[t1,t2] → user[result t1] → user[text "next"]                        # t2 悬空
对照：一个结果都没落时 → status "settled"，补了 t1+t2
```

原因：`trailingToolUseRow`（`append-user-turn.js:56-70`）对每条非 `partOf` 的带正文行重算尾部；第一条结果行是 `role: user` 且不带 `partOf` ⇒ `tail = null` ⇒ `clean`。违反它自己「该结清没结清要出声」的约定（`:72-81` 一带注释）。引擎请求视图是否兜得住，本轮没验。
相关：第一轮 L2（resume 后 `load()` 在 assistant 前多出一条 `user[text]`，只在「落了 1/2 结果」时错序）——⟲ 转引，第二轮未核、本轮也未跑。两条应合并立一张现网单。

### M7　快照里的不可重算项，`events` 闭集没接全（中）

续跑从快照取回的东西（`resume-manager.js:540-618`）中：`todo`、`board` 有 kind；配额两项归 `quota-consumed`（见 2-1）；**`semantic`**（宿主 `semanticStateProvider` 的上次结果，`:617`；provider 返回 `undefined` 时沿用旧值，`orchestrator.js:3852-3857`）、`storeFoldsChannelAbsent`（`:600` 一带）没有归处。`report.md:180`（D5）还列了 `loadedTools` / `storeFoldsChannelWriteFailed` 续跑即丢——`loadedTools` 可由 `rounds.tool_surface_delta` 重建，后者应一起定 kind 或明说放弃。

### M8　station 有两份折叠实现要同步（中）

`station/runner/lib/transcript-fold.js` 与 `station/portal/src/transcript-fold.js` 各自实现了折叠、稳定位置（含 `row_key` / `msg_seq` / `2^31` 基址）和信封剥离。新投影上线而 station 没跟，`load()` 经 station 的那条路径就和引擎口径分叉；`runner/test/store-contract.test.js` 用的是假 peer，**测不出引擎停写了什么字段**。

### M9　退役 `toolOutputs` 会打掉 CLI guard 的证据源（高；本轮定稿前补查到，前两轮未列）

设计把 `blobs` / `toolOutputs` 归为「删，stub 改 fail-closed」，只算了模型取回这一面。实际还有：
- 超限输出的**全文只在轮记录的 `toolOutputs` 里**；结果行（进消息账本的那份）是截断 + 提示的 stub（`src/loop/run-snapshot-executor.js:373-388`）。删掉 = 全文不再持久化。
- `bin/final-guard-support.js:218-244` 把 `record.toolOutputs` 当**主证据源**（字节保真），缺了就退回 stub 正文 ⇒ 截断点之后的值核验不到。
- 这是写进契约的行为：`docs/host-consumer-contract.md:6258-6262`（ADR-016：证据 = 账本归档的 `toolOutputs`），另见 `:7316`。
- 续跑也读它（`resume-manager.js:959-960`）。

**处置**：先决定全文去哪（消息行存全文、请求视图再截断；或保留一张按 `(key, round, tool_use_id)` 的归档表），再谈删。`report.md:177` 的 D2（stub 先于全文落盘）也应按「全文先写」修，不能靠删承诺解决。

### 对 L10 的更正

第一轮称「停写 `foldedFacts` / `summary` 会让宿主测试红」。我读到的情况是**多半不会红**：`store-contract.test.js` 只测 store 往返；portal 的相关测试喂的是手写/夹具记录（如 `session-folds.test.js:103-105`）。例外是跑真引擎的 `runner/test/fold-notes-e2e.test.js:456-470`（断言轮记录里有 `foldedFacts`，station 升级 `erix-agent` 依赖后才会红）。所以真实风险是**大部分功能静默消失而测试仍绿**。以上为读代码判断，station 测试本轮没跑。

## 建议里的错

按「照着做会撞上代码里哪条既有约束」列。

| # | 建议里的说法 | 撞上什么 |
|---|---|---|
| E1 | `summary` 是派生/投影，可停写 | 标记在落盘前已从正文剥掉（`orchestrator.js:6159-6168`），算不回来；续跑读它（`resume-manager.js:777-796`），`test/loop-resume-summary-history.test.js` 钉着 |
| E2 | 「additive 是仓库政策」 | 仓库口径是：破坏性变更走 minor + 宿主升级指南，否则 patch（0.40.1 `AGENTS.md:81-82`）。没有「只许加法」。可以为兼容而选加法，但不能拿政策当理由 |
| E3 | 读侧只认当前 `run` 的事实 | 续跑必须读前一进程的证据；清盘只在非续跑时发生（`orchestrator.js:2537-2539`） |
| E4 | `exec-intent` 取代 `tool-executed` | 「已执行集合」决定重放（`resume-manager.js:999-1006`），语义翻转；实跑 1→0 |
| E5 | 预写占 `(max+1, seq0)`，引擎取「最后一个有 assistant 的轮 + 1」 | 补跑结果跟着 `rounds` 走（`orchestrator.js:5689-5708`）；#1192 作废轮有轮记录、无 assistant（`:6185-6190`, `:6892`） |
| E6 | 物理地址 `(row_key, msg_seq)` 由 `(round, seq)` 主键取代 | `row_key` / `msg_seq` 已进模型可见的工具 schema（`src/tools/recall.js:309`），历史对话里模型手上的引用也会失效 |
| E7 | `foldedFacts` 归 `folds`、轮记录停写 | `folds` 通道是可选能力，station 没实现；engine 自己也按三种落盘形状推水位（`orchestrator.js:1896-1906`） |
| E8 | 一边停写 `summary`/`l0facts`/`textPreview`/`runState`，一边要求 `load()` 逐字节一致 | 这些键就在 golden 夹具里（`test/store/message-journal-golden.test.js:50-55` 比整个 `load()`） |
| E9 | 「`folds` 12 列不变」且「`foldedFacts` 归 folds」 | 12 列装不下 `text` / `source` / `origin` / `truncated`（读者 `station/portal/src/session-view.js:239-315`） |
| E10 | 顺序：事实迁 events（3）先于建新表（4） | 依赖倒置 |
| E11 | `board:<seq>` 作自然键 | 没有 `seq` 来源 |
| E12 | `toolOutputs` 可删，stub 写「原文不可恢复」即可 | 契约（ADR-016，`docs/host-consumer-contract.md:6258-6262`）和 `bin/final-guard-support.js:218-244` 把它当证据源（M9） |

建议里**经核对成立**的：`loadRunStateStatus` 引擎无调用方；`partialPersistence` 默认关（`orchestrator.js:780`），station runner 与 kit CLI 都没传（只查了这两个宿主，别的宿主看不到）；`runId` 实为血缘键；「轮号复用是为了让宿主追问排在引擎正文之后」确是现行设计意图（`append-user-turn.js:196-202`）。

## 判据能不能跑

### 本轮实跑（均在 kit 仓库，未改文件）

```bash
node --test test/store/message-journal-golden.test.js     # 5/5 pass
node --test test/loop-resume-summary-history.test.js      # 2/2 pass
```

### 2-1（D5b 额度先消费后使用）

- 设计里的判据依赖 `events` 表，**现在跑不了**。今天可跑的等价判据：
  ```bash
  node --test test/loop-resume.test.js   # 需新增一例：扩轮后那次 saveRunState 抛错 → 续跑 → 不得再出现扩轮提示
  ```
  这例还不存在（`report.md:328` 只是提议）。
- ⟲ 第二轮日志（N6）：故障注入已复现，对照续跑扩轮提示 `1→0`，注入后 `1→1`。脚本没有留下（内存 ESM loader）。
- ⟲ 第一轮日志（L5）：同类实验没对上——注入在超窗自恢复路径上，观察到「没再压缩」，没有证到缺口。两轮不矛盾：打的是两个配额。
- 注入要注意：快照写失败本来就不致命（`orchestrator.js:5540` 起），之后任何一次成功快照都会把旗标补上 ⇒ 必须让进程在下一次成功快照之前结束，否则判据恒绿。

### 2-2（`exec-intent` 不改重放行为）

```bash
node --test test/loop-resume*.test.js
```

- ⟲ 第二轮：现状 730 pass；`exec-intent` 变体红 3 条。第一轮：291 pass / 4 red（其中 3 条是 #838 写序断言）。两轮选的文件集不同，数字不能直接比。
- **现有用例不够**：「`replay:"safe"` 工具执行到一半崩溃、无任何恢复行」这一格要靠自建实验（N7：现状重放 1 次，变体 0 次）。作为判据必须先把它写进仓库。

### 2-3（同轮结果行归并 ≡ `partOf`）

- **现在没有可跑的测试**，新投影还不存在。
- ⟲ 第一轮：201 条账本离线比对零差异（L6）；第二轮 N9 的 A/B/C/D/E 对照实际是针对 1-3 的。我没读到可复跑的脚本。
- 要能当判据，夹具必须含：无 `partOf` 的结清行、无载体行的轮、结果行与调用行之间夹宿主 `:input:`、`:resume` 混合行；并先写明剥离哪些字段。

### golden

- 可跑、本轮绿，但**覆盖不到要改的形状**（Gap 3-① 一节的统计）。绿了不能说明迁移安全（N3）。

### 半结清（M6，建议新增的判据）

本轮用的单点探针可直接改成测试（放 `test/store/` 现有结清用例旁）：

```js
const s = createMemoryTranscriptStore();
// assistant: tool_use t1,t2（r:msg:1:0）；user: tool_result t1（r:msg:1:1）
const out = await appendUserTurn(s, { key: "r", text: "next", messageId: 1 });
// 现状：out 里没有 unsettledToolUses，t2 悬空。期望：补结 t2 或返回 refused+reason
```

## 需要拍板的事项

除 1-3（A / B / 本报告的 C）之外：

| # | 事项 | 选项 | 我的倾向 |
|---|---|---|---|
| P1 | 代际模型（1-6） | 当前 run / 最新 run / **epoch** | epoch，动手前必须定 |
| P2 | `rounds` 是否保留 `summary` 列；折叠元数据（`foldedRoundRange` 等）进哪 | 列 / events / 丢弃 | 保留列 |
| P3 | 跨表全局序 | 账本级 `append_seq` / 改用显式「已消费」事实 | `append_seq`，三张表共用 |
| P4 | `recall` 地址是否换掉 `row_key` / `msg_seq` | 换（破坏性）/ 保留为兼容列 | 保留一个版本，作为兼容列 |
| P5 | `tool-executed`：删不删、`exec-intent` 加不加 | 两个独立决定 | 先不加；删之前先证等价 |
| P6 | station 先落 folds 表，还是引擎继续把 `foldedFacts` 写在轮记录里 | 二选一 | station 先落表，之前引擎不停写 |
| P7 | 新写方法是可选能力还是必选；legacy `appendRound` 哪个版本删 | — | 定版本号并配宿主升级指南 |
| P8 | 事实行（`foldedSummary` / `ttlDegradations`）与 `semantic` 的归处 | 新 events kind / `folds` 加列 | events 加 kind |
| P9 | `toolOutputs` 退役后超限输出的全文放哪（guard 证据、续跑在读） | 消息行存全文 / 独立归档表 / 接受丢失并改契约 | 不接受丢失；先定去处再删 |
| P10 | 实例列叫什么（避开 `runId` / station `run_id`） | `run` / `invocation_id` | `invocation_id` |
| P11 | 旧数据的 `origin` | 反推 / 留空 | 能确定的填，其余留空 |
| P12 | 现网缺陷是否脱离重构单独发 patch | 是 / 否 | 是：D1、D3、D4、D5b、M6（半结清）、L2、**crash2（结果全落盘、轮记录未写时崩溃 ⇒ `load()` 永久两条相邻 `tool_result`）** |

## 总评

v2 的大方向（消息 / 轮账 / 事件 / 折叠 / 笔记分家，删 checkpoint、partial）可以接受，但**现在这版不宜开工实施**。开工前必须改掉五处：

1. **代际边界**（1-6）：按现写法续跑丢执行证据。
2. **预写定位**（1-3 A）：补跑结果会落错轮。
3. **`summary` 停写**（M1）：不可重算的数据永久丢失。
4. **缺全局序**（M2）：撤回与续跑定锚没有依据。
5. **`toolOutputs` 退役**（M9）：超限输出全文与 guard 证据一起没了。

`exec-intent` 取代 `tool-executed`（2-2）不要并进这次重构。另有几条现网问题（D1/D3/D4/D5b、半结清）不依赖 v2，建议先单独修。

**把握程度**：带 ✅ 的代码锚点和两条单测、半结清探针是本轮核过的；⟲ 的结论已在第四次派单里复核（`gap-audit-experiments.md` E-D）；方案 C、epoch、全局序**已做过实验**（E-A/E-B/E-C）—— 实验用内存 store + 假 provider，v2 的表没有真建，Postgres / 并发写 / station 端到端都没测。

## 取证清单（实际打开过的仓库文件，多数只读了相关区段或 grep 命中段）

**erix-llm-kit**（`/home/eric/projects/erix-llm-kit/`）
- `src/store/`：`append-user-turn.js`、`message-rows.js`、`cancel-user-turn.js`、`recovery-rows.js`、`memory.js`
- `src/loop/`：`orchestrator.js`、`resume-manager.js`、`run-snapshot-executor.js`、`judge-runner.js`、`recall-runner.js`
- `src/reflection/l0.js`、`src/tools/recall.js`
- `bin/cli.js`、`bin/display/projection.js`、`bin/final-guard-support.js`
- `docs/host-consumer-contract.md`（6256–6266、8160–8185 一带及 grep 命中行）、`AGENTS.md`（0.40.1 版 81–82 行）
- `test/contract/transcript-store.js`、`test/store/message-journal-golden.test.js`、`test/loop-resume-summary-history.test.js`、`test/fixtures/message-journal-golden.json`

**erix-station**（`/home/eric/projects/erix-station/`）
- `runner/`：`worker.js`、`lib/store.js`、`package.json`、`test/store-contract.test.js`、`test/fold-notes-e2e.test.js`
- `portal/src/`：`session-view.js`、`display-projection.js`、`sessions.js`、`internal.js`、`transcript-store.js`、`transcript-fold.js`
- `portal/test/`：`session-view.test.js`、`session-folds.test.js`、`event-surface-contract.test.js`（grep 与区段）
- `deploy/migrations/`：`0006`、`0016`、`0038`

BLOCKED: `/home/eric/.copilot/session-state/609b036b-f1b8-4915-8400-372d1ab3848e/files/`（见「取证边界」）

GAP_AUDIT_DONE: /tmp/store-audit-261227/gap-audit.md
