# store v2 形状设计草案（2026-12-27）

> 状态：**草案，未开工**。依据两轮独立审计 + 四轮实验（见同目录三份审计文档），追踪 issue
> [#1238](https://github.com/ErixWong/erix-agent/issues/1238)（epic）与 #1231–#1237（现网缺陷）。
> 本文件只写形状与判据；不写实现细节。

## 1. 为什么要改

当前 transcript store 的问题（详见 `2026-12-27-store-audit.md`）：

- 一个 run 落 **6 个文件**（`.jsonl` / `.recovery.jsonl` / `.partial.jsonl` / `.folds.jsonl` / `.state.json` / `.status.json`）
  —— **阶段 1-b（issue #1250）已删掉 `.partial.jsonl`，现为 5 个**，
  主账本里 **7 种行族**混在一张表，行类型靠 `kind`、key 子串、行形状、所在文件、`meta.source` **五种手段**判别。
- 正文有两种物理形态（消息行 + 载体行自带 `messages[]`）；轮记录是杂物袋（assistant 文本存三份）。
- 快照（`run_state`）里混着可重算与不可重算的事实，两处 store 语义已分叉。
- 端口是「轮记录」形状的 `appendRound`，什么都收；可选能力 5 组。

## 2. 目标形状：引擎 store = 5 张表

key 列（账本键）在文档里称 **`key`**；port 参数名沿用 `key`（`appendUserTurn` 已这么叫）。
**不规定宿主的物理列名**（station 叫 `transcript_key`）；契约只定义语义：
**「`key` = 账本键，宿主可传 sessionId；`runId` 实参名与它同义」**（依据 `bin/cli.js:1047`、
`station/runner/worker.js:1686`、`docs/host-consumer-contract.md:8166`）。

### 2.1 `messages` —— PK `(key, round, seq)`，UNIQUE `(key, ext_id)`

| 列 | 类型 | 说明 |
|---|---|---|
| key | text | 账本键 |
| round | int | |
| seq | int | 轮内单调 0 起；写方确定性生成（重放同值） |
| role | text | `system` / `user` / `assistant` |
| origin | text | `host` / `model` / `tool` / `engine` / `judge`（写入方声明，**不从内容反推**） |
| message | json | 规范化消息对象**逐字存**（契约要求未知字段与 `meta.source` 往返） |
| ext_id | text? | 宿主 messageId；run 内唯一 |
| ts | text | 信封时刻 |

- `origin` 闭集 5 值；`meta.source` **保留**（显示/可见性子类，且 `judge-control` 参与续跑判定
  `resume-manager.js:326` ⇒ 行为判定仍看 `meta.source`，规则写进契约）。
- 旧行没有 `origin` ⇒ 读兼容层反推（能确定的填，其余留空，不承诺可还原）。

### 2.2 `rounds` —— PK `(key, round)`

| 列 | 说明 |
|---|---|
| key, round | |
| response | json：`content` / `stopReason` / `usage`（契约字段，保留） |
| usage | 本轮累计用量 |
| engine_usage | 引擎自发起调用（judge / 收尾 / 折叠摘要） |
| judge / wrapup / compaction_stats / sent_request_params / tool_surface_delta | 同现状 |
| **summary** | **必须保留**（模型输出里 `<erix-summary>` 的内容，落盘前已从正文剥掉
  `src/reflection/l0.js:112-134` ⇒ 停写即永久丢失；续跑读它 `resume-manager.js:777-796`） |
| folded_round_range / folded / folded_payload_meta / navigation_record / tool_uses / round_key | **待定**（M3：都有读者，见 §10 P2） |
| ts | |

**停写**：`textPreview`、`l0facts`、`foldedPayload`、`foldedFacts`（归 folds，见 §10 P6）、
`toolOutputs`（见 §10 P9）、`runState` / `runStateMeta`（快照退役）。

### 2.3 `events` —— PK `(key, event_key)`

| 列 | 说明 |
|---|---|
| key, event_key | 幂等键 = `<kind>:<自然键>`，由写方从事实内容确定性派生（不含时间戳/随机数） |
| invocation_id | 本次 `runToolLoop` 的 uuid（审计/观测，**不参与过滤**） |
| kind | 见下（v1 闭集，待 P8 定稿） |
| round | int? |
| payload | json? |
| ts | |

**v1 kind 闭集（草案）**：`cancel`（撤回墓碑，按 `ext_id` 引用）· `quota-consumed`
（`quota:<name>:<round>`；配额是**每条血缘一次**，读侧按 `kind + name` 存在性判，不按整 key）·
`whiteboard-update` · `todo-update` · `termination` · `acceptance` · `governance` ·
`tool-result-unledgered` · `folded-summary` / `ttl-degradation`（M4：折叠事实行）·
`semantic-state` / `store-folds-channel-*`（M7）。

**key 规则要点**：`exec-intent` / `tool-result-unledgered` 的自然键**必须带轮次**
（`tool_use_id` 不保证 run 内唯一，`orchestrator.js:3143`）；`board:<seq>` 的 `seq` 没有来源，
要改成可从事实推导（触发它的 `round + tool_use_id`）。

> **2-a 已落地（issue #1255，store 侧能力面）。** 两个内置 store 经语义核心新增**可选能力**
> `appendEvent(runId, event)` / `loadEvents(runId)`：幂等键 = 行自带的 `eventKey`（`recordKey` 回落链
> 首位），幂等/冲突与 `appendRound` 同口径（同键同 payload ⇒ `false`，异 payload ⇒
> `TranscriptDedupConflictError`；`ts`/`invocationId` 属顶层信封，不进 payload 指纹）；文件侧另开
> 只追侧车 `<runId>.events.jsonl`（`eventsPath` 导出，`.events` 进保留侧车后缀，#1232 同一个坑）；
> 契约套件加了 `events` 能力组（四格，可选能力守卫）。store 侧**不校 kind 闭集**（§2.3 的 v1 集
> 是引擎侧的事，P8 定稿后再说）；**引擎写点（双写）是 2-b**，本版引擎不往 events 写任何东西。
> → **2-b 已落地（issue #1257）：引擎开始双写、续跑开始读「快照 OR 事件」；本节的「引擎不写」自
> 该单起失效，但 store 侧语义一行没动**（幂等/冲突口径、`kind` 闭集不校、侧车命名全部原样）。
> 2-b 对 `eventKey` 规则的一处改定（计数序号而不是内容自然键）与完整 kind 表见 §8 步骤 1。

### 2.4 `folds` —— PK `(key, seq)`，UNIQUE `(key, fold_id)`

12 列不变：`runId`（= key）· `seq` · `foldId` · `cutRound` · `cutMsgSeq` · `fromRound` ·
`rounds` · `title` · `description` · `tokensBefore` · `tokensAfter` · `createdAt`。
**但**：12 列装不下 `foldedFacts` 的 `text` / `source` / `origin` / `truncated`（M4/E9）⇒
「12 列不变」与「`foldedFacts` 归 folds」**不能同时成立**，见 §10 P6/P8。

> **2026-12-30 裁决（#1284 落地 / 后续 #1289）已推翻这里的推论**：`text` 并不需要额外一列——
> 折叠正文逐字存进 `description`，读侧直接读它（那一版「表里不存 `text` ⇒ 读取时现场拼 + 哨兵证来源」
> 已整块删除）。`source` / `origin` / `truncated` 仍然没有列 ⇒ 依旧以 `onFoldSummary` 为准。
> 本段保留为当时的推理过程，不再代表现状。
（P1 已定 (b)：不用代际号 ⇒ `folds` 不需要按代过滤。）

### 2.5 `notes` —— PK `(scope, scope_ref, key)`：不变

### 2.6 退役 / 移出引擎 port

**P9 裁决（2026-12-27，用户拍板）：`toolOutputs` 删掉，超限工具输出的全文不保留，只留 stub。**
依据：全文**只有 CLI 的 `--final-guard`（opt-in、默认关闭）在读**（`bin/final-guard.js:31` →
`collectTranscriptCaptures`，`bin/final-guard-support.js:232-244`，`outputs.get(tool_use_id) ?? blockContentText(block.content)`），
外加引擎内部两处搬运（`resume-manager.js:985-994` 回填 `ctx.archivedOutputs`、`orchestrator.js:5731` 中断重放）；
**模型看不到**（只看 stub：前 `limit` 个字符，默认 = contextWindowTokens 的 15% 钳 [8192, 100000]，否则 4096），
**宿主（station）不读**。为一个默认关闭的 CLI 选项在 v2 里新开归档表/改消息形状不划算。
配套口径：final-guard 的候选值池 = stub 文本 + 非超限结果；契约 ADR-016 那两句
（`docs/host-consumer-contract_cn.md:4467` / `:4909`）跟着改成「证据 = 账本里的 tool_result 文本」。


| 项 | 去处 |
|---|---|
| `checkpoint`（`run_state` 快照） | 删：不可重算事实 → `events`；可重算的 → 续跑从账本重算（§8） |
| `blobs` / `toolOutputs` | 删（**P9 已定：超限全文不保留**，只留 stub）；stub 改 fail-closed |
| `partial` / `partialPersistence` | 删（三个宿主都没开；崩溃重跑该轮是安全的）—— **阶段 1-b（issue #1250）已删**：选项叶子、`partial-text` 恢复事件、`.partial.jsonl` 侧车与定时器管线整条移除（终态里的 `partial` / `partialRound` 等**别名**不在此列） |
| `runs`（`run_status`） | 移到**宿主侧**：宿主消费 `run_outcome` / `termination` 事件自己写 |
| `markRunState` / `loadRunStateStatus` | 退役（引擎从不读 status；`loadRunStateStatus` 零调用点） |
| `rendered` / `textPreview` / `l0facts` | 删（派生/投影）；**`summary` 不删** |
| `dedupKey` / `partOf` / `(row_key, msg_seq)` 三段地址 | 删（= PK / 归并规则 / `(round, seq)`）；`recall` 的兼容见 P4 |

## 3. 读侧投影（`load()` 仍返回 `RoundRecord[]`，契约形状不变）

规则（**成文**，这是「宿主看到的形状不变」的全部依据）：

1. `rounds` 提供轮信封；`messages` 按 `(round, seq)` 分组拼回正文。
2. **同轮所有 `tool_result` 行归并成一条 user 消息**（不依赖 `partOf`、不依赖是否相邻、不依赖载体行）。
3. `events(kind=cancel)` 按 `ext_id` 标 `cancelled: true`（墓碑行本身不进投影）。
4. `folds` 区间 `from_round..cut_round` → 对应轮的 `folded` / 摘要。
5. 未物化的待办输入（§6）投影在尾部。
6. 消息地址戳 `round_no` / `row_key` / `msg_seq`（`message-rows.js:271-282`）：**待定**（P4）。

`loadRawRows` 保留 = 「未投影的原始行」；v2 下要给出三张表的行形状与**跨表排序规则**（P3）。

## 4. 代际模型（P1）—— **已定：选项 (b) 非空账本拒绝全新启动（fail-closed）**

**裁决（2026-12-27，用户拍板）：不使用 `epoch`。** 规则：**账本非空且 `resume !== true` ⇒ 明确拒绝**
（fail-closed）；新一代必须换新 key。`events` 直接读整个 key，`messages` / `rounds` / `events` / `folds`
主键都不带代际号。

> **已落地（issue #1263，P1(b) 的实现落点）。** 引擎侧 fail-closed 已实装在 `src/loop/run-start-guard.js`（由
> `orchestrator.js` 在 `clearRecoveryRows` **之前**调用）：新起先把三张表各读一遍（`load` / `loadEvents` /
> `listRecoveryRows`，**任一**有行即算非空），非空就当场拒绝，终局
> `termination.reason: "run_id_not_fresh"`（错误自己的 `code` 同名，另带 `runId` / `nonEmptyChannels` /
> `ledgerRowCounts`）。**读口缺席分两种（评审一轮 P1）**：`listRecoveryRows` 缺失但 `appendRecoveryRow` 在 ⇒
> 那张表**可能**装着上一代的证据，「读不到」不等于「读到是空的」⇒ 占用**未知**也 fail-closed，另开一个
> `run_id_occupancy_unknown`（字段面同形，没读过的表行数记 `null` 而不是 `0`，出路多一条：把读口实现出来）；
> > 而判「这张表是活的」的面是**恢复行通道的方法**（评审**二轮** P1）：写侧 `appendRecoveryRow` **或**清盘侧
> `clearRecoveryRows` 在场就算活（后者尤其要紧——「能清不能读」等于清一张自己从没读过的表）；三件**全缺**才跳过
> 并放行，而那是**宿主的声明**：契约把它写成宿主义务（混用 store 形状时宿主自己换 `runId`，引擎既不读也不清那张
> 表）。**没有**升成必需方法——实测会红 12 格，其中两格是「只实现契约必需面的最小 store 必须跑得完」，等于在同一
> 个 PR 里再改一次必需面（该照 `loadEvents` 那条路单独走）。「看见非空」优先于「读不准」。**为什么不复用 `persistence_failed`**：store 把每个读都答上了，不合法的是「复用已有账本的
> `runId` + 不续跑」这个组合——把两者混成一格，宿主就会去查自己的磁盘与权限，而该改的是它递的 `runId`。
> 被拒的新起盘上**一行都不许多**（探测在任何写之前）。**「什么算新起」= 严格拼写 `resume !== true`**（评审一轮 P2 后与那次 `clearRecoveryRows` **同一条**）：
> 只有 `resume === true` 算续跑，`'yes'` / `1` 这类非布尔真值算新起。曾经闸门用 `!resume`、清盘用严格拼写
> ⇒ `'yes'` 跳过探针（被当成续跑）却被清盘（被当成新起），同一个函数里两道判据互相打脸；两处统一后，
> 一个不等于 `true` 的值不可能再靠真值绕过 P1(b)。`resume-manager.js:619` 那条真值判断回答的是「要不要
> 从账本重建现场」，与本判据无关。两个内置宿主都递真布尔。`clearRecoveryRows` 的语义随之收敛为
> 「探针能证明为空的账本上的**残留**恢复行」。宿主侧同源：`bin/delegation.js` 的子 run 自动续跑判据
> (`childLedgerIsContinuation`) **复用这支探针**（三张表都看），不再自己写一份只看 `store.load` 的判据 ——
> 后者会在「子账本只有 events 或只有恢复行」时漏判，然后被引擎以 `run_id_not_fresh` 拒掉（评审一轮 P3）。契约面已同步：`docs/host-consumer-contract.md` / `_cn.md` 的
> 「runId 生命周期」段与终止裁决表。

**为什么不是 `epoch`**：这个场景（同 key 全新启动）在仓内两个宿主里走不到（CLI 账本非空自动
`resume=true`，`bin/cli.js:1194`；station 只在账本空时 `resume:false`），契约本来就把 `runId` 定义为
一条持久化 lineage（`docs/host-consumer-contract_cn.md:6323`），而且**今天它本来就是坏的**：账本非空 +
`resume:false` ⇒ 输出不同就 `persistence_failed`（`appendRound` 去重冲突），输出相同就整代被幂等吞掉
（实测见 `2026-12-27-store-audit-experiments.md` 的「对照：今天的内置 store，同一账本键第二次 fresh start」）。
`epoch` 的代价（四张表主键带代 + 开代口必须强制能力 + 并发开代分配未测）不值得为一个没人走、今天还坏
的用法付。

**背景（仍成立）**：`clearRecoveryRows` 只在 `resume !== true` 时执行（`orchestrator.js:2537-2539`），
续跑必须读到上一进程的执行证据；「只认当前 run」= 零证据（实验 E-B：副作用工具执行 2 次、配额每进程重发、
白板/todo 丢）。所以续跑读「整个 key」的全部事实 —— 由上面的 fail-closed 保证同一 key 上只有一代。

**实现落点**：① 引擎侧：非空账本 + `resume !== true` 时响亮失败（不是 `persistence_failed` 那种
dedup 冲突）；② 契约「runId 生命周期」一段改写（`clearRecoveryRows` 的语义收敛为「账本为空时的残留恢复行」）。

## 5. 预写输入：方案 C（P…，阻塞项 1-3）

**现状**：宿主预写行放 `round = max(round)`、无 `seq`（`append-user-turn.js:199-202`）。

**方案 A（弃）**：放 `(max+1, seq0)` + 引擎取「最后一个有 assistant 的轮 + 1」—— #1192 作废轮撞键
（实测 `persistence_failed`）、crash1 问答序仍错。
**方案 B（弃）**：同轮取最大 seq+1 —— 续跑补的 `tool_result` 拿到更大 seq ⇒ 非法消息序。

**方案 C（采用）**：宿主只**收件**（`ext_id` + 正文 + ts，不分配 `(round, seq)`）；引擎在**结清/补跑完
崩溃现场之后**物化进 `messages`（`round = 新轮, seq = 0`）。

实验（E-A）：v2 读序下 10 个场景全部合法、问答序对、提问恰一次、无主键碰撞，不受 #1192 影响。
**落地必须补四条**：C1「取待办 + 写消息」原子；C2 全新启动路径也消费待办；C3 引擎读口不得混入
待办投影；C4 空账本续跑要引擎处理（今天会抛）。
**两处行为变化待接受**：crash0 + `replay:"safe"` 重放 0→2 次；续跑前 `load()` 在 crash0 不合法。
未测：host steer 谁物化；与 `append_seq` 的组合没一起跑过。

## 6. 跨表全局序（P3）—— **已定：只要 `append_seq`；撤回语义不进 v2**

**裁决（2026-12-27，用户拍板）**：撤回（`cancelUserTurn`）**不在 v2 范围** —— 平台（erix-station）
没有这个功能，唯一在用的是 CLI REPL 的 abort 撤回（`bin/repl.js:1192`，issue #1013；且实测它在真实
续跑里就是坏的：resume 时引擎在发请求前写的 `…:control:resume-notice` 控制行落在输入行之后 ⇒
`cancelUserTurn` 总是 `refused: turn_already_consumed`）。用户裁决「目前先别折腾这个撤回」，所以
**不做**显式「已消费」事实（`input-consumed` 事件取消），`cancel` 标记投影保留现状。

**仍然依赖行位置的三处**（撤回那条剔掉之后）：
- 续跑定锚 `countResumeAnchor`（`resume-manager.js:249-256`）
- 补水切分（`resume-manager.js:505-535`）
- 消息折叠载体下标（`message-rows.js:374-446`）

不补 = 不可行（实测 V0a/V0b：锚点 5/4 ✗、补水把宿主追问插到工具结果前面、二次续跑错序）。

**方案：`append_seq`** —— 账本级单调序号，三张表（`messages` / `rounds` / `events`）共用同一个序列，
读侧按它排序，兜住 `load()` 顺序（实验 V1「与今天逐条一致: true」）。
条件：幂等重放**保留原序号**；Postgres `nextval` 分配序 ≠ 提交可见序 ⇒ **按账本串行写**；旧数据回填只能近似。

## 7. 折叠仍按 **round** 不按 run

`foldedRoundRange {from,to}` / `cut_round` 是轮号；`computeKeepWindow` 只按轮数/token/比例；
`src/compact/*` 无 run 边界逻辑。轮号在账本上全局单调（跨 run 延续）。

## 8. `checkpoint` 退役三步

1. 不可重算事实迁 `events`：`board` / `boardEvents` / `guardExtensionUsed` /
   `contextWindowRecoveryUsed` / `storeFoldsChannelAbsent` / `storeFoldsChannelWriteFailed` /
   `todo` / `semantic`（M7）。
   > **2-b 已落地（issue #1257）。** 引擎在 `refreshRunState`（唯一 `saveRunState` 点）**之前**追事件，
   > 续跑在 `restoreResume` 里读 `loadEvents` 并把事实 **OR** 进快照恢复出来的状态（**不是替换**：
   > 2-a 之前的账本一行事件都没有，必须照旧只靠快照恢复）。快照通道仍写，到 2-d 才删。
   > 词表与投影口径单源：`src/loop/run-state-events.js`。
   >
   > **`eventKey` 偏离 §2.3 草案的一点，已按实测改定：`<kind>:<该 kind 的单调计数>`（1, 2, 3…），
   > 续跑时从 `loadEvents` 里该 kind 的**最大序号**接上**（不是行数——写失败时序号照常前进、账本里
   > 留空洞，按行数播种会让续跑第一行拿已存在的键撞 `TranscriptDedupConflictError`），不是「由事实
   > 内容确定性派生的自然键」：
   > 内容哈希在 A→B→A 回退时撞键被幂等跳过 ⇒ 账本最后一行不再是真值；用 `round` 则在一轮内改两次
   > （白板被两次工具调用改了）时同键异 payload ⇒ `TranscriptDedupConflictError`。写侧只在**值真变了**
   > 时才追加（内存记上次写过的值，续跑由读侧从各 kind 最后一行初始化）。本阶段 kind 与 payload：
   >
   > | 事实（run state） | kind | payload |
   > |---|---|---|
   > | `guardExtension.used` | `quota-consumed` | `{ name: "guardExtension" }` |
   > | `contextWindowRecovery.used` | `quota-consumed` | `{ name: "contextWindowRecovery" }` |
   > | `board`（变化，**含清空**） | `whiteboard-update` | `{ board }`（清空 ⇒ `{ board: "" }`；冷启动无板不写） |
   > | `boardEvents` 新增条目 | `governance` | `{ type, detail, round }`（一条一行，按窗口差分判「新增」） |
   > | `todo` | `todo-update` | todo 状态对象 |
   > | `semantic`（有正文才算） | `semantic-state` | semantic 状态对象 |
   > | `storeFoldsChannelAbsent` | `store-folds-channel-absent` | `{}` |
   > | `storeFoldsChannelWriteFailed` | `store-folds-channel-write-failed` | `{}` |
   >
   > 读侧：配额按 `payload.name` 的**存在性**判（§2.3：每条血缘一次，不按整 key）；`board` / `todo` /
   > `semantic` 取该 kind **最后一行**的 payload（追加序 = 真值序）；`boardEvents` 取 `governance` 的
   > **最后 8 行**（与 `run-state.js` 的 `slice(-8)` 同一个窗口口径）；两个 folds 旗标按存在性（其中
   > `storeFoldsChannelWriteFailed` 快照那一腿本来不恢复，事件这一腿补上）。**该 kind 一行都没有 ⇒
   > 不表态**，保留快照值（旧账本行为逐字不变）。
   >
   > 评审（PR #1258 两轮）逼出的收紧：① **清空白板要发一行** `whiteboard-update {board:""}`
   > （不发的话读侧「最后一行 = 真值」会把旧板复活）；② 写失败**不丢事实**：失败的那条记录进
   > `pending`，下一轮刷新用**同一个键**重试（上一次其实落盘了就是幂等 `false`，不会多出一行；没落盘
   > 就补上），序号分配出去就不回退、永不复用，续跑按**最大序号**播种；③ `governance` 按**窗口差分**
   > 判新增（内容指纹集合会把同一窗口里的重复项吞成一条、滑出窗口后重现也被永久跳过），差分拿
   > **未截断**的内存列表（`runLoopState.boardEvents`，不是快照里那份 `slice(-8)`）——8 条全一样时
   > 第 9 条才分得出来；④ 快照自带**事件水位** `deterministic.eventsWatermark`（`{ [kind]: 已收编的
   > 最大序号 }`——**只算真的落盘的行**、**只含引擎自己的 kind**；与快照同一个 JSON **原子**落盘），读侧的**值型事实**（`board` / `todo` / `semantic` /
   > `boardEvents`）改成「**快照在场时，该 kind 最后一行的事件序号严格大于水位才覆盖**」——轮号只到轮
   > 粒度（同轮内事件落盘、快照没落时判不出谁新），独立的提交标记事件又有「快照落了、标记没落」的
   > 窗口，两版都被评审否掉（四/五轮 P1）；没有快照 ⇒ 事件全权；单调旗标（两个配额 + 两个 folds
   > 旗标）不看水位，永远 OR；⑤ `governance` 的 pending 没写成时**这一轮不排新条目**
   > （否则重试落盘会排在更新的事件后面，追加序错乱）；⑥ pending 有界进展：某槽位的当前值已经变了
   > ⇒ 丢掉过期 pending、改排当前值（别让一个一直写失败的槽位把新值堵死）。
   >
   > 2-b 留下的一件待办：`semantic` 的判据是「有没有正文」（落盘的 `{status:"absent"}` 被续跑归一成
   > `{status:"stale",text:""}`，拿 status 判会凭空写行）。另：`lastToolCall` 是步骤 2 的**可重算**
   > 派生量，今天续跑不恢复它 ⇒ 「派生量键集不缩小」这条判据暂时靠步骤 2 落地才能闭合。
2. 续跑改成从账本重算派生量：`loadedTools`（`rebuildLoadedToolNames` 已有）、`toolStats`、
   `filesWritten`、`lastToolCall`、`compactionStats`、`roundOutputTokens`、`foldedRounds`、
   `navigationRecords`、`toolErrorCount` —— 集中成一个纯函数。
3. 删快照通道 + 契约四方法 + station 的 `chat_sessions.engine_run_state` 列。

判据：删掉 `.state.json` 后 resume 行为不变；续跑后首次保存的派生量键集不小于续跑前。

## 9. 分四阶段

| 阶段 | 内容 | 依赖 | 风险 |
|---|---|---|---|
| **0** | 7 个现网缺陷（#1231–#1237） | 无，不改形状不动契约 | 低 |
| **1** | 删 `partial`；抽语义核心 + medium 接口（D10）；扩 golden 夹具 | 无 | 低 |
| **2** | 建 `events` 并双写 → 快照退役 → 迁不可重算事实 | P8 | 中（**不动 messages/rounds**）。**2-a 已落地（#1255）：store 侧 events 通道（能力面，引擎不写）；2-b 已落地（#1257）：引擎双写 + 续跑读「快照 OR 事件」，快照仍写（退役是 2-d）** |
| **3** | `messages` / `rounds` 单一形态 + 方案 C + `append_seq` + 删 `partOf` | P3/P4/P6/P7 + station | **高** |

阶段 2 结束就拿到大头；阶段 3 等阶段 2 稳了再开。

## 10. 待拍板（P1–P12）

| # | 事项 | 倾向 |
|---|---|---|
| P1 | 代际模型 | **已定 (b)：非空账本拒绝全新启动（fail-closed），不用 `epoch`** |
| P2 | `rounds` 保留哪些列（`summary` 必留；`foldedRoundRange`/`folded`/`foldedPayloadMeta`/`navigationRecord`/`toolUses`/`roundKey` 待定） | 保留列 |
| P3 | 跨表全局序 | **已定：只 `append_seq`；撤回语义不进 v2（不做「已消费」事实）** |
| P4 | `recall` 地址是否换掉 `row_key`/`msg_seq` | 保留一个版本作兼容列 |
| P5 | `tool-executed` 删不删、`exec-intent` 加不加 | 两个独立决定；先不加（实测 safe 工具重放 1→0） |
| P6 | station 先落 folds 表，还是引擎继续写 `foldedFacts` 到轮记录 | station 先落表 |
| P7 | 新写方法可选还是必选；legacy `appendRound` 哪个版本删 | **已定（#1285）**：新写方法（`appendMessage`/`loadMessages`）与 `appendEvent`/`loadEvents` 同档＝必需。**`appendRound` 暂不拍板具体删除版本**——0.43.0 后它只承载轮信封、且 port 上还没有 `rounds` 通道写方法作替代，硬拍版本＝承诺一个无替代可落的删除。退役充要条件（与同一 0.x 版一起）：(a) 落一个承载信封的 `rounds` 写方法 + (b) `load()` 改从该通道构造信封；两条成立前宿主必须继续实现。落点：`docs/host-consumer-contract.md`（+`_cn.md`）TranscriptStore 能力档一节、`docs/host-upgrade-guide-0.43.0.md`（+`_cn.md`）|
| P8 | 折叠事实行（`foldedSummary`/`ttlDegradations`）与 `semantic` 的归处 | **已定（#1285）：`foldedSummary`/`ttlDegradations` 留在轮记录，不迁 events**（与 P6「折叠事实先落 folds/station」同向；`events` 是 run-state 变更流，与折叠 provenance 正交；`foldedSummary` 已在 folds 通道有镜像、轮记录那份是 resume 取源；`ttlDegradations` 已自带 `origin`）。`semantic` 仍在 events。代码化落点：`src/compact/fold-summary-journal.js#FOLD_PROVENANCE_STORAGE`；契约见 `docs/host-consumer-contract.md`（+`_cn.md`）折叠 provenance 一节 |
| P9 | `toolOutputs` 退役后全文放哪 | **已定：删掉 `toolOutputs`，超限全文不保留（只留 stub）** |
| P10 | 实例列叫什么 | `invocation_id` |
| P11 | 旧数据的 `origin` | 能确定的填，其余留空 |
| P12 | 现网缺陷是否脱离重构单独发 patch | 是（已开 #1231–#1237） |

## 11. 相关文档

- `2026-12-27-store-audit.md` —— 当前实现审计（D1–D16）
- `2026-12-27-store-audit-gap.md` —— v2 + gap 审计（已按实验修订）
- `2026-12-27-store-audit-experiments.md` —— 三个替代方案实验 + ⟲ 复核
- `2026-11-27-context-and-fold-shape.md` —— 折叠形状设计稿（既有）
- `docs/decisions/002|019|020|022` —— 既有 ADR

> **落地状态（issue #1261，阶段 2-d 已完成）**：`<runId>.state.json` 快照通道与四个契约方法
> (`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus`)、槽原语、轮记录上的
> `runState` / `runStateMeta` 与 `deterministic.eventsWatermark` 已全部删除；宿主迁移见
> `docs/host-upgrade-guide-0.42.0.md`（版本号待用户确认）。

---

## 12. 阶段 3 的 port 形状（3-a 起，2026-12-29 主 agent 拟定）

设计稿 §2.1/§2.2 给了 `messages` / `rounds` 两张表的**列**，没给**方法面**。这一节把 port 定死，
3-a 起按它实现（口径照抄 2-a/2-d 的先例）。

### 12.1 新方法对：`appendMessage(runId, message)` / `loadMessages(runId)`

- **必需**（与 `appendEvent`/`loadEvents` 同档，`TRANSCRIPT_STORE_METHODS` 四格 → 六格）：缺则装配期
  `TypeError`，名字点名。P7 的「定版本 + 升级指南」= 与 2-d 同一条路（`docs/host-upgrade-guide-0.42.0.md`
  起的新版指南里写迁移清单）。
- **行形状**（`message` 实参）：
  `{ round, seq, role, origin, message, extId?, ts }`
  - `round` 安全整数（#811 守卫同款）；`seq` 非负整数，轮内 0 起，写方确定性生成（重放同值）；
  - `role` ∈ `system`/`user`/`assistant`；`origin` ∈ `host`/`model`/`tool`/`engine`/`judge`（闭集，
    **写入方声明，不从内容反推**；旧行没有 `origin` ⇒ 读兼容层反推，能确定的填、其余留空）；
  - `message` = 规范化消息对象**逐字存**（契约要求未知字段与 `meta.source` 往返）；
  - `extId?` = 宿主 messageId，run 内唯一；`ts` 信封时刻。
- **幂等键** = `recordKey` 回落链首位，即 `round:seq`（与 `appendEvent` 的 `eventKey` 同一条纪律）：
  同键同 payload ⇒ `false`；同键异 payload ⇒ `TranscriptDedupConflictError`（key = `round:seq`）。
- **`extId` 唯一**（§2.1 的 UNIQUE `(key, ext_id)`）：同 `extId` + 同 payload ⇒ 幂等 `false`；
  同 `extId` + 异 payload ⇒ `TranscriptDedupConflictError`（key = `ext:<extId>`）。
- **文件介质**：另开只追侧车 `<runId>.messages.jsonl`（`messagesPath(dir, runId)` 导出，
  `.messages` 进 `RESERVED_RUN_ID_SIDECAR_SUFFIXES`——#1232 同一个坑）；一表一文件。
- `loadMessages(runId)` 返回该表行、**按追加顺序**（没写过 ⇒ `[]`）；`load()` / `loadRawRows()` /
  `listRecoveryRows()` 不折叠它（折叠是引擎 `load()` 投影的事，见 §3）。
- 契约套件 `transcriptStoreContract` 加一个**必需**能力组 `messages`（幂等/冲突/extId 唯一/守卫/往返）。

### 12.2 引擎侧（3-a-2）

- 写：`src/loop/orchestrator.js#appendMessageRowToTranscript` 从「写一条 `kind: "message"` 的
  `appendRound` 行」改成 `appendMessage(runId, message)`；**不再**写 `dedupKey = <runId>:msg:<round>:<seq>`
  与 `partOf`（`partOf` 的拼接职责由 `(round, seq)` + 同轮 `tool_result` 归并接管，见 §3 第 2 条）。
- 读：`store.load()` 的投影 = `rounds` 提供轮信封 + `messages` 按 `(round, seq)` 分组拼回正文
  （`foldMessageRows` 的现行口径搬过来；**旧账本**里 `kind: "message"` 的行照旧读兼容）。
- 宿主预写（`appendUserTurn` 的 `:input:` 行）**3-b（方案 C）**才动，3-a 保持现状。

### 12.3 分片

| 片 | 内容 |
|---|---|
| **3-a-1** | store 侧 `messages` 通道（方法对 + 侧车 + 契约套件能力组）——引擎不写 |
| **3-a-2** | 引擎改写读 + `load()` 投影 + 删 `partOf` / `dedupKey` 三段地址 |
| **3-b** | 方案 C（预写输入：宿主收件、引擎物化）+ C1–C4 |
| **3-c** | `append_seq` 跨表全局序 |
| **3-d** | `folds` 通道（`foldedFacts` 停写、正文存 `description` 列 ⇒ 读列；「读取时现场拼」已被 2026-12-30 裁决作废，见 #1289）——等 station |
