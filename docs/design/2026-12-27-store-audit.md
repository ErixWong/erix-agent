# erix-llm-kit 持久化层第一性原理审计（第二意见）

> 2026-12-27 落库。原文件为审计临时目录 `/tmp/store-audit-261227/report.md`；文中提到的 `/tmp/...` 路径与 `design-v2-and-gaps.md` / `prior-run-findings*.md` 是当时的临时材料（未入库）。审计基线 `daf135a6`。

审计基线：`/home/eric/projects/erix-llm-kit` @ `daf135a6`。只读审计，审计前后 `git status --porcelain` 均为空。

## 取证边界

以下路径都相对仓库根，是我实际打开过的文件。括号里写了读取范围，没标的是通读或读了主体。

**transcript store**
- `src/store/file.js`
- `src/store/memory.js`
- `src/store/message-rows.js`
- `src/store/recovery-rows.js`
- `src/store/folds.js`
- `src/store/fold-record.js`
- `src/store/transcript-dedup.js`
- `src/store/append-user-turn.js`
- `src/store/cancel-user-turn.js`

**其他 store**
- `src/store/notes.js`、`src/store/notes-memory.js`、`src/store/notes-port.js`（主体）
- `src/tools/notes.js`（只看了 grep 大纲，对它的结论很少）
- `src/run-state.js`（定界、校验、构建、todo 等关键段）
- `src/tools/scene-store.js`、`src/tools/scene-surface.js`（1–80 行）
- `src/tools/tool-load-state.js`

**读写调用点与消费方**
- `src/loop/orchestrator.js`（7415 行，分段读加 grep，**没有通读**）
- `src/loop/resume-manager.js`、`src/loop/tool-surface.js`、`src/loop/run-snapshot-executor.js`（分段）
- `src/loop/aggregate-budget.js`、`src/loop/messages.js`（定点）
- `src/compact/fold-archive.js`、`src/index.js`（grep）
- `bin/display/projection.js`（约 255–480）、`bin/final-guard-support.js`（约 210–250）、`bin/cli.js`（定点）
- `package.json`（grep）

**文档**
- `docs/decisions/002-transcript-store.md`、`019-run-state-store-authority.md`、`020-transcript-single-source.md`、`022-store-as-relational-model.md`
- `docs/design/2026-11-27-context-and-fold-shape.md`（1–552、820–951）
- `docs/host-consumer-contract.md`（约 646–650、2460–2600、6220–6256、6672–6720、7452–7520、7620–7628、8052–8216）

**测试**
- `test/contract/transcript-store.js`（开头与大纲）、`test/contract/notes-store.js`（部分）
- `test/store/file.test.js`（定点）、`test/loop-tool-load-record-1091.test.js`、`test/loop-resume.test.js`（定点）
- `test/loop-resume-retired-files-838.test.js`（开头）、`test/helpers/run-direct.js`、`test/helpers/fake-provider.js`（开头）、`test/cli-process.test.js`（定点）

`BLOCKED`：无。

**跑过什么**
- 现有测试：`test/store/file.test.js`、`memory.test.js`、`notes-memory.test.js`、`loop-resume`、`loop-tool-load-record-1091`、`output-hygiene`、`store-folds-channel`，全部通过。也就是说，下面的缺陷现有测试抓不到。
- 临时探针：文中的命令我都实跑过。
- 一处修法在 `/tmp` 的仓库副本里验证过，副本已删。
- 没跑全量 `npm test`，没有 npm install。

---

## 理想形状

这一节只从用途推导，不参照现有实现。

### 谁读持久化数据

1. **续跑**（崩溃或暂停后）。要重建出协议合法的上下文（`tool_use` 与 `tool_result` 配对），不重复执行副作用，不丢已付费的产出，不重领一次性额度。
2. **下一次请求的构建**。要重建"模型看到的视图"（含折叠、撤回之后）。
3. **宿主**。读历史、追加或撤回用户输入、审计计费、展示状态。
4. **跨 run**。笔记。

### 七条规则

| # | 规则 |
|---|---|
| R1 | 只持久化"不能从其他已落盘事实重算、且有人读"的东西。派生物只能是缓存，丢了或坏了不能改变行为。 |
| R2 | 写前顺序：意图先于动作；内容先于引用它的指针；额度消费先于使用。 |
| R3 | 事实只追加。更正靠新事实（撤回、折叠、墓碑），不改旧行。latest-only 只给可丢弃的数据。 |
| R4 | 每条事实有写方能确定性生成的幂等键。 |
| R5 | **读操作不改盘。** 修复只发生在持有写锁的写路径上。 |
| R6 | 任意一个 run 的任意通道，不能与别的 run 的任意通道落到同一个物理键。 |
| R7 | 耐久级别要明说（扛进程崩溃，还是扛掉电）。 |

### 事实分类与建议的表/通道

| 事实 | 性质 | 丢了会怎样 | 主键 / 关键列 |
|---|---|---|---|
| **messages** 消息 | append-only | 上下文丢失 | PK `(run_id, round, msg_seq)`；`role`（协议角色）、`origin`（host/model/tool/engine/judge）、`content`（块数组 JSON）、`part`（分片归组）、`ext_key`（宿主 messageId，唯一）、`created_at` |
| **blobs** 工具全文产出 | 不可变 | stub 指向空 | PK `(run_id, tool_use_id, content_hash)`；`content`、`bytes` |
| **folds** 折叠 | append-only | 摘要由 LLM 生成，重算不出同一份 | PK `(run_id, seq)`；`fold_id` 唯一；覆盖区间、摘要、是否成功 |
| **events** 控制事实 | append-only | 额度被重领、决定丢失 | PK `(run_id, event_key)`；`kind`（撤回墓碑 / 额度消费 / 治理决定 / 终止 / 验收结论 / 白板更新 / 可选的执行意图）、`round`、`payload` |
| **rounds** 轮账 | append-only，每轮一行 | 计费与审计缺口 | PK `(run_id, round)`；usage、stop_reason、实际发送参数、judge、wrapup、工具声明面增量 |
| **checkpoint** 检查点 | latest-only 缓存 | 无（可重算） | PK `run_id`；`as_of=(round, msg_seq)`、计数器 |
| **partial** 流式半截槽 | latest-only，短命 | 少量已看到的文本 | PK `run_id`；`round`、`text` |
| **runs** 状态头 | latest-only | 宿主列表显示（可由终止事件推出） | PK `run_id`；`status` |
| **notes** 笔记 | 版本化记录，跨 run | 记忆丢失 | PK `(scope, scope_ref, key)` |

两点说明：
- **不需要全局 seq。** 自然键加 `(round, msg_seq)` 水位线够用；事件引用目标键即可。
- **执行意图默认不记。** 只有执行**之前**写的意图记录才能提供新信息（区分"没开始"和"可能跑过了"）。执行之后的"已执行"标记，在结果消息已落盘时是冗余的。

### 三层划分

| 层 | 职责 | 原语 |
|---|---|---|
| **介质层** | 只管字节 | `append(channel,key,row) → inserted \| existing`、`scan`、单槽 put/get/delete、blob put-if-absent/get；边界统一为 JSON 值域；读无副作用 |
| **语义核心**（纯函数，全部实现共用一份） | 语义 | 键派生、指纹与冲突判定、轮折叠、撤回投影、分片合并、折叠合并、定界与校验、seq 分配 |
| **宿主 port** | 对外契约 | 现有 `TranscriptStore` 能力面；`load()` 等都是**投影** |

---

## 当前实现地图

本节及以后的锚点用缩写路径：`file.js`、`memory.js`、`message-rows.js`、`cancel-user-turn.js`、`append-user-turn.js`、`transcript-dedup.js`、`notes*.js` 在 `src/store/`；`orchestrator.js`、`resume-manager.js`、`run-snapshot-executor.js`、`tool-surface.js` 在 `src/loop/`；`tool-load-state.js` 在 `src/tools/`；`host-consumer-contract.md` 在 `docs/`。

### 文件与行数（约数：总行 / 代码 / 注释）

| 文件 | 总 / 代码 / 注释 |
|---|---|
| `store/file.js` | 967 / 537 / 385 |
| `store/memory.js` | 282 / 149 / 118 |
| `store/message-rows.js` | 567 / 204 / 343 |
| `store/recovery-rows.js` | 265 / 129 / 118 |
| `store/folds.js` | 262 / 116 / 134 |
| `store/fold-record.js` | 230 / 89 / 126 |
| `store/transcript-dedup.js` | 257 / 125 / 116 |
| `store/append-user-turn.js` | 380 / 196 / 171 |
| `store/cancel-user-turn.js` | 138 / 76 / 48 |
| **transcript 合计** | **≈3348 / 1621 / 1559**（注释量与代码量相当） |
| notes 三件 | ≈913 / 604 / 243 |
| `run-state.js` | 1059 / 686 / 331 |
| `tools/notes.js` | 845 / 673 / 116 |
| `tools/scene-store.js` | 114 / 59 / 49 |

### 公开方法面

- **file transcript store**（`src/store/file.js`，工厂在 `:642`）与 **memory store**（`src/store/memory.js:52`）方法面相同，共 12 个：`appendRound`、`load`、`loadRawRows`、`appendRecoveryRow`、`listRecoveryRows`、`clearRecoveryRows`、`appendFold`、`loadFolds`、`saveRunState`、`loadRunState`、`markRunState`、`loadRunStateStatus`。两者都没有实现 `loadByDedupKey` / `loadMaxRound`。
- **账本 helper**（经 `src/index.js:43-53` 导出）：`foldMessageRows`、`appendUserTurn`、`cancelUserTurn`、`CANCEL_ROW_KIND`、`projectCancelledRows`。
- **notes store**（file：`src/store/notes.js:222`；memory：`src/store/notes-memory.js`）：`write`、`read`、`list`、`complete`、`revoke`、`purge`。`notes-port.js` 放两者共用的校验与语义函数。
- **scene store**（`src/tools/scene-store.js:26`）：`register`、`list`、`get`、`resolve`。文件头声明它不做持久化（`:7-11` 一带），**不属于持久化层**；工具装载状态由宿主持有（`src/tools/tool-load-state.js:68`）。这两项没发现持久化问题。
- **run-state**（`src/run-state.js`）是纯函数模块：`boundRunState`（`:384`）、`createDeterministicRunState`（`:628`）、`renderRunState`（`:853`）等。落盘由 store 的 run-state 方法负责。

### 每个 run 落几个文件（file store，最多 6 个）

| 文件 | 路径函数 | 性质 |
|---|---|---|
| `<id>.jsonl` 主账本 | `file.js:62` | 追加 |
| `<id>.recovery.jsonl` | `file.js:79` | 追加 |
| `<id>.partial.jsonl` | `file.js:95` | 单槽重写 |
| `<id>.folds.jsonl` | `file.js:106` | 追加 |
| `<id>.state.json` | `file.js:133` | latest-only |
| `<id>.status.json` | `file.js:137` | latest-only |

另外会出现 `.corrupt.*` 和 `.tmp`。

### 行类型与判别方式

| 行 | 在哪 | 靠什么认出来 |
|---|---|---|
| 消息行 | 主账本 | `kind:"message"` 加 `seq` |
| 取消标记 | 主账本 | `kind:"cancel"`（`cancel-user-turn.js:24`） |
| 轮记录 | 主账本 | **没有 kind**；key 为 `…:engine:round:<n>`（`orchestrator.js:6713`） |
| 控制/注入载体 | 主账本 | key 含 `:control:`（`orchestrator.js:3367`） |
| 续跑载体 | 主账本 | key 后缀 `:resume` |
| 种子 | 主账本 | key `…:engine:round:0:seed`（`resume-manager.js:1169`） |
| 引擎事实行 | 主账本 | **形状**：`messages` 为空且带特定字段（`resume-manager.js:770`） |
| 宿主输入 / 结算 | 主账本 | key 含 `:input:`（`append-user-turn.js:285`）/ `:settle:`（`:151`） |
| 宿主默认轮行 | 主账本 | `message-rows.js:130` 的载体判定 |
| tool-executed、未落账结果、partial-text | 侧车 | `kind:"recovery"` 加 `recoveryEvent`（`recovery-rows.js:29-38`） |
| 九列折叠行 | `.folds.jsonl` | 按文件区分 |

判别手段混用了五种：`kind`、key 子串、行形状、所在文件、消息上的 `meta.source`。

---

## 差异分析

最严重的是 D1–D4，前两条会丢已经写成功或已经付费的数据。

| # | 理想 vs 现状 | 分类 | 证据 | 代价 |
|---|---|---|---|---|
| **D1** | R5 读不改盘。**现状：`load()` / `loadRawRows()` 会隔离并截断尾部，而且不拿写锁，能删掉正在追加、随后返回成功的那一行** | 缺失 | `src/store/file.js:656`（读路径调修尾）、`:304`（`truncate`）、`:689`（锁只给写方用）；仓库自己在 `:193-195` 写明这对正在追加的账本"是动刀"，但只给尾读开了只读口（`:216`） | **已确认写成功的数据丢失**。每组 200 次：4 MB 行在多组探针里丢 15–29 次（单实例、双实例都丢），512 KB 丢 12 次，64 KB 丢 0 次。`.corrupt` 旁路只留下半截，找不回 |
| **D2** | R2 内容先于引用。**现状：超长工具输出的 stub 当场落盘（stub 承诺可取回全文），全文要到轮末随轮记录落盘** | 缺失 | `src/loop/run-snapshot-executor.js:375`、`:383`；`src/loop/orchestrator.js:6213`（结果行即时入账）、`:6761`（`toolOutputs` 到轮记录才写）、`:965`（注释自认丢档即"纯丢失"） | 轮中途崩溃，全文永久丢失，账本只剩指向空处的 stub。已用探针复现 |
| **D3** | R6 命名空间隔离。**现状：runId 允许含点，`job.partial` 的主账本就是 `job` 的 partial 侧车** | 缺失 | `src/store/file.js:36`（`safeRunId`）、`:79`、`:95`、`:106`、`:864`（`clearRecoveryRows`）；`src/loop/orchestrator.js:2537`（非续跑启动即清） | `job` 一次全新启动就**删掉另一个 run 的整本账本**；memory store 无此问题。概率低，后果不可逆 |
| **D4** | R1 缓存坏了不该改变行为。**现状：损坏的 `state.json` 读侧容忍，写侧读旧值做合并时直接抛** | 缺失 | `src/store/file.js:674`（读侧容忍）、`:923`、`:925`（写侧只放过 ENOENT） | 每次 `saveRunState` 都抛，该 run 续跑永远以 `persistence_failed` 收场，只能人工删文件 |
| **D5** | 不可重算的事实应是追加事实。**现状：放在 latest-only 快照里，每个字段要在四处手工同步**（构建、定界白名单、写快照、续跑恢复） | 缺失 / 兼容性债 | `src/run-state.js:628`、`:398`；`src/loop/orchestrator.js:3848`（写 `loadedTools`）；`src/loop/resume-manager.js:597`（只恢复 `storeFoldsChannelAbsent`）；`src/loop/tool-surface.js:266`（续跑从空集开始） | 已复现：续跑后 `deterministic.loadedTools` 从 `["db_query"]` 变成消失。`storeFoldsChannelWriteFailed`（`orchestrator.js:3839`）同样丢。前者还会让延迟工具从声明面消失 |
| **D5b** | R2 额度先消费后使用。**现状：内存置位，快照随后整份重写，写失败不致命** | 缺失（代码推断，未做故障注入） | `src/loop/orchestrator.js:5528`（置位）、`:5452`（写 control 行）、`:5542`（刷新快照） | 两步之间崩溃可能重领一次性额度 |
| **D6** | R1 派生物不落盘。**现状：`rendered`（状态的纯投影）随每个快照持久化** | 过度设计 | `src/loop/orchestrator.js:3880`；引擎只用内存值（`:5378`） | 探针里约占 `state.json` 的 31%（约 950 B 中约 300 B）；多一份可能漂移的副本 |
| **D7** | 消息只有一种物理形态。**现状：消息行与"载体行自带 `messages[]`"并存** | 兼容性债 | `orchestrator.js:3384`（消息行）、`:3367`（载体）；`append-user-turn.js:285`；`resume-manager.js:1169`；`message-rows.js:229`（载体 seq 基址 2³¹）、`:270`（三段地址）、`:374` 与 `:499`（两套折叠算法）；`cancel-user-turn.js:27`、`:46`（靠形状和 key 正则猜来源） | **"凌乱"的主因**。物理行 key 进了消息地址，存储形状难改；每个读者都要懂两种形态 |
| **D8** | 轮账只放轮账。**现状：轮记录是杂物袋且无上界** | 兼容性债 | `orchestrator.js:6708`–`:6808`；`:6718`（`response`）、`:6731`（`textPreview`）、`:6761`（`toolOutputs`）、`:6792`（`foldedPayload`）；失败重试只剥 `foldedPayload`（`:6896`） | assistant 文本存三份（消息行、`response.content`、`textPreview`）。若超限元凶是 `toolOutputs`，run 直接 `persistence_failed`（代码推断） |
| **D9** | 一类事实一个落点、一个分配器。**现状：折叠双写（轮记录 `foldedFacts` 加折叠通道）** | 兼容性债（代码自称过渡期） | `orchestrator.js:6806`、`:6847`；`file.js:777`（`appendFold`）、`:798-799`（每次折叠重读整本账本做播种） | 每次折叠 O(账本) 读；两套 seq 来源要合并、要报分歧 |
| **D10** | 语义核心只有一份。**现状：两个内置 store 各抄一份编排，且已分叉** | 缺失（分层） | `memory.js:75`、`:146`（注释要求"两份不得分叉"）；值域：`memory.js:30`（`structuredClone`）对 `message-rows.js:430`（严格深相等）；笔记：`notes-memory.js:72` 对 `notes.js:361` | **违反"两 store 读结果一致"不变量**。同一序列 memory 读出 2 条消息、file 读出 1 条。`revoke` 后 `purge`：memory 删 1、file 删 0（契约 `:6230` 一带按"最近写入"定义） |
| **D11** | 执行后标记冗余。**现状：结果行或兜底行落盘后再写 `tool-executed`** | 兼容性债（推断，未穷举） | `run-snapshot-executor.js:433`；`orchestrator.js:6223`（兜底行）；`resume-manager.js:693`、`:943`（消费方） | 每个工具调用多一次写（约 226 B）。仓库设计稿 `:924` 明说不记执行证据，与实现相反 |
| **D12** | 消息体与定位元数据分开。**现状：`load()` 返回的消息对象被盖上 `ts`、`round_no`、`row_key`、`msg_seq`** | 兼容性债 | `message-rows.js:211`、`:295`、`:555`（读侧判等时又要剥掉） | 读出的消息不等于写入的消息；宿主再落盘会带着旧地址 |
| **D13** | R7 耐久级别要声明。**现状：`src/store` 全部没有 fsync，文档也没写成承诺** | 缺失（声明） | `file.js:428`（写完即返回） | 掉电可能丢尾部。作为默认取舍合理，但应写明 |
| **D14** | 与理想一致的部分 | 必要复杂度 | `orchestrator.js:6184`（先记 assistant 再执行工具）、`:6213`（逐结果落行）、`:6223`（兜底行）；`file.js:95`（半截槽单独文件）、`:400`（写前修尾）；`transcript-dedup.js:187`（payload 指纹）；`file.js:800` 一带（折叠播种失败即关门）；notes 的 port/adapter 拆分 | 这些不要动 |
| **D15** | 仓库自己的目标形状尚未落地 | 兼容性债 | 设计稿 `docs/design/2026-11-27-context-and-fold-shape.md:207`（一条消息一行）、`:132`（不要 state jsonb）、`:143`（rendered 是纯投影）、`:181`、`:194`、`:202`（去掉 summary / l0facts / textPreview） | 新旧两套概念并存 |
| **D16** | 文档与实现一致。**现状有漂移** | 缺失 | `host-consumer-contract.md:7456` 称 `textPreview` 是 "Bounded"，实现未截断（`src/loop/messages.js:93`）；`:8064-8065` 现在时称轮记录文件"逐字不变、消息正文仍在里面"，实际已有消息行；`src/store/recovery-rows.js:18` 称恢复行在 `.jsonl` 里，实际在侧车 | 误导宿主与后续维护者 |

---

## 优化方案

下列命令都在仓库根执行。标 ✅ 的我已实跑过，当前输出是"坏"的那个值。

### P0：丢数据或永久卡死

#### P0-1 读路径只读（D1）

**改什么**：`src/store/file.js` 的 `loadRecords`（`:654-656`）去掉 `repairTranscriptTail`；修尾只留在持锁的写路径。读路径还要跳过非对象尾行（`null`、数组、标量），这类行原来靠隔离挡住。

**我在副本里验证过两种改法**（都不含上述非对象过滤）：

| 改法 | 丢失 | 测试（file、memory、loop-resume） |
|---|---|---|
| A 完全去掉读时修尾（**推荐**） | 0/200 | 104 过 103。唯一失败是 `test/store/file.test.js:86` 那条"`load` 会补 `\n`"的磁盘断言，需改 |
| B 读时只补 LF、不截断 | 0/200（两种读口） | 104/104 |

B 改动更小，但它用 `stat` 时的旧偏移写 `\n`，理论上仍有极窄的覆盖窗口（代码推断），所以推荐 A。

**风险**：很低。写路径本来就会先修尾（`:400`）。

**契约/迁移**：不改 API。`host-consumer-contract.md:2534-2537` 写着"读可能改盘字节"，需更新；`.corrupt.*` 改为在下一次写时产生。

**判据** ✅（现在输出 `unchanged: false`，应为 `true`）：

```bash
node --input-type=module -e '
import { mkdtemp, readFile, writeFile } from "node:fs/promises"; import { join } from "node:path"; import { tmpdir } from "node:os";
import { createFileTranscriptStore } from "./src/index.js";
const d = await mkdtemp(join(tmpdir(), "ro-")); const f = join(d, "r.jsonl");
await writeFile(f, "{\"round\":1,\"messages\":[]}\n{\"round\":2,\"mess");
const before = await readFile(f, "utf8");
await createFileTranscriptStore({ dir: d }).load("r");
console.log("unchanged:", before === await readFile(f, "utf8"));'
```

**竞态复现** ✅（现在约 29/200，应为 0；这是紧循环读的最坏情形，真实频率取决于宿主读得多勤）：

```bash
node --input-type=module -e '
import { mkdtemp, rm } from "node:fs/promises"; import { join } from "node:path"; import { tmpdir } from "node:os";
import { createFileTranscriptStore } from "./src/index.js";
const root = await mkdtemp(join(tmpdir(), "race-")); const big = "x".repeat(4 << 20); let lost = 0;
for (let i = 0; i < 200; i += 1) {
  const s = createFileTranscriptStore({ dir: join(root, String(i)) });
  await s.appendRound("r", { round: 1, dedupKey: "a", messages: [] });
  let done = false;
  const w = s.appendRound("r", { round: 2, dedupKey: "b", messages: [{ role: "user", content: big }] }).then(() => { done = true; });
  const r = (async () => { while (!done) await s.load("r"); })();
  await Promise.all([w, r]);
  if ((await s.load("r")).length !== 2) lost += 1;
}
await rm(root, { recursive: true, force: true });
console.log("acked-but-lost:", lost, "/ 200");'
```

暴露面：宿主在 run 进行中读历史，或调用 `appendUserTurn`（`append-user-turn.js:341`）、`cancelUserTurn`（`cancel-user-turn.js:77`）。引擎循环内部的读写我看到的是串行的，但没有穷举。

#### P0-2 全文先于 stub 落盘（D2）

**改什么**：在写 stub 消息行之前（`orchestrator.js:6207-6215` 一带，或 `run-snapshot-executor.js:373` 处的回调），先写一条引擎事实行 `{ messages: [], toolOutputs: [entry] }`。聚合预算归档走同一路径。

两个坑：
- **key 必须带内容指纹**，如 `…:tool-output:<toolUseId>:<hash>`。否则续跑重放工具、输出不同，同一个 key 会抛 `dedup_payload_conflict`。现有事实行已用指纹后缀（`orchestrator.js:3635-3640`）。
- **要扩展 `isEngineFactRow`**（`resume-manager.js:770`），否则续跑历史里多出一条 `summary:missing`。

续跑从 `toolOutputs` 恢复的逻辑（`resume-manager.js:959`）能直接读到新行。过渡期轮记录继续带 `toolOutputs`，代价是全文写两份。

**风险**：中。多一类行。

**契约**：纯加法（用必选的 `appendRound`）。`load()` 会多出事实行（已有同类先例），写进 CHANGELOG。

**判据**：在 `test/output-hygiene.test.js` 加一例。输出上限设小，让 `…:engine:round:1` 轮记录的 `appendRound` 抛错，断言 `store.loadRawRows(runId)` 里能找到长度等于原文的 `toolOutputs[].content`。运行 `node --test test/output-hygiene.test.js`。

#### P0-3 堵住侧车文件名碰撞（D3）

**改什么**：`safeRunId`（`file.js:36-47`）把以 `.recovery`、`.partial`、`.folds` 结尾的 id 视为不安全，走哈希名。

**风险**：已经用这类 id 的存量账本路径会变。读侧需要为这几种后缀做一次旧路径回退（回退前确认它不是别人的侧车），或在 CHANGELOG 要求手工改名。

**契约**：不改 API；受影响 id 需要迁移说明。

**判据** ✅（现在输出 `rows left: 0`，应为 `1`）：

```bash
node --input-type=module -e '
import { mkdtemp } from "node:fs/promises"; import { join } from "node:path"; import { tmpdir } from "node:os";
import { createFileTranscriptStore } from "./src/index.js";
const s = createFileTranscriptStore({ dir: await mkdtemp(join(tmpdir(), "c-")) });
await s.appendRound("job.partial", { round: 1, dedupKey: "k", messages: [] });
await s.clearRecoveryRows("job");
console.log("rows left:", (await s.load("job.partial")).length);'
```

#### P0-4 损坏的 `state.json` 不许卡死 run（D4）

概率低，但后果是永久的，改动很小。

**改什么**：`saveRunState`（`file.js:917-936`）遇到 `SyntaxError` 时把旧文件改名为 `.corrupt.<ts>`，按空对象合并。续跑时一次性额度按"已用过"处理（保守关门）。

**契约**：行为收窄（从抛错变成成功）。续跑仍会报一次 state 不可用；`test/loop-resume.test.js:173` 钉的"不回退"语义不受影响。

**判据** ✅（现在输出 `threw SyntaxError`，应为 `saved`）：

```bash
node --input-type=module -e '
import { mkdtemp, writeFile } from "node:fs/promises"; import { join } from "node:path"; import { tmpdir } from "node:os";
import { createFileTranscriptStore } from "./src/index.js";
const d = await mkdtemp(join(tmpdir(), "s-")); await writeFile(join(d, "r.state.json"), "{bad");
try { await createFileTranscriptStore({ dir: d }).saveRunState("r", { stateVersion: 1 }); console.log("saved"); }
catch (e) { console.log("threw", e.name); }'
```

### P1：正确性与不变量

#### P1-1 续跑不再抹掉状态（D5）

**改什么**：
- 续跑时用 `rebuildLoadedToolNames(records)`（`tool-load-state.js:31`，契约 `:646-650` 指定轮记录为事实来源）给 `createToolSurface` 灌初值（`tool-surface.js:265-266` 目前没有入参）。
- `applyRestoredRunState`（`resume-manager.js:564` 起）恢复 `storeFoldsChannelWriteFailed`。
- 加一条通用不变量测试：续跑后首次保存的 `deterministic` 键集不小于续跑前，明确列出的瞬态键除外。

**契约**：修复行为。续跑后的请求工具声明面会变多。

**判据**：在 `test/loop-tool-load-record-1091.test.js` 加续跑例，断言续跑请求声明了 `db_query`，且保存的 `loadedTools.names` 含它。运行 `node --test test/loop-tool-load-record-1091.test.js test/loop-resume.test.js`。

#### P1-2 一次性额度从账本推导（D5b）

**改什么**：扩轮已有先写的 control 行（`orchestrator.js:5452`），续跑时用"账本里有这行"与快照取 OR。`:5626`、`:5991` 两处先确认有没有对应账本行，没有就先写事实行再动作。

**契约**：纯加法。

**判据**：在 `test/loop-resume.test.js` 让扩轮后的那次 `saveRunState` 抛错，然后续跑，断言不会出现第二次扩轮提示。同时这一例能确认或证伪我的推断。

#### P1-3 对齐两个内置 store（D10）

**改什么**：
- `memory.js:30` 的 `copyRecord` 改成 JSON 往返。
- `notes-memory.js:106-134` 的 `complete` / `revoke` 同步更新 `scope.lastWriteMs`。
- 把这两个序列加进 `test/contract/`。

**契约**：memory store 行为变化（不再保留 `undefined`、`Date` 等），写 CHANGELOG。

**判据一** ✅（现在打印 `2`、`1`，应两行都是 `1`）：

```bash
node --input-type=module -e '
import { mkdtemp } from "node:fs/promises"; import { join } from "node:path"; import { tmpdir } from "node:os";
import { createFileTranscriptStore, createMemoryTranscriptStore } from "./src/index.js";
const d = await mkdtemp(join(tmpdir(), "p-"));
const m = { role: "user", content: [{ type: "text", text: "x" }] };
for (const s of [createMemoryTranscriptStore(), createFileTranscriptStore({ dir: d })]) {
  await s.appendRound("r", { round: 1, dedupKey: "r:msg:1:0", kind: "message", seq: 0, messages: [m] });
  await s.appendRound("r", { round: 1, roundKey: "r:round:1", dedupKey: "r:engine:round:1", messages: [{ ...m, meta: undefined }] });
  console.log((await s.load("r")).flatMap((r) => r.messages).length);
}'
```

**判据二** ✅（现在是 `memory 1` / `file 0`，应两个都是 `0`）：

```bash
node --input-type=module -e '
import { mkdtemp, readdir, utimes } from "node:fs/promises"; import { join } from "node:path"; import { tmpdir } from "node:os";
import { createFileNotesStore } from "./src/store/notes.js"; import { createMemoryNotesStore } from "./src/store/notes-memory.js";
const d = await mkdtemp(join(tmpdir(), "n-")); const old = Date.now() - 31 * 864e5; let now = old;
const rec = { key: "a", scope: "run", scopeRef: "r1", current: { content: "v" }, superseded: [], folded: 0, tags: [], state: "active" };
for (const [name, s] of [["memory", createMemoryNotesStore({ clock: () => now })], ["file", createFileNotesStore({ dir: d })]]) {
  now = old; await s.write({ scopeRef: "r1", key: "a", record: rec });
  if (name === "file") for (const f of await readdir(join(d, "run", "r1"))) await utimes(join(d, "run", "r1", f), old / 1000, old / 1000);
  now = Date.now(); await s.revoke({ scopeRef: "r1", key: "a" });
  console.log(name, (await s.purge()).purged);
}'
```

### P2：收敛结构（按此顺序做）

| # | 改什么 | 风险 | 契约 / 迁移 | 判据 |
|---|---|---|---|---|
| P2-1 抽语义核心 | 做一个 `createTranscriptStore(medium)`，file 和 memory 只实现介质原语（D10）。**放在改形状之前做** | 中（搬代码） | 纯内部，导出不变 | `node --test test/store/memory.test.js test/store/file.test.js` 全过；两个 store 文件里不再有指纹、守卫逻辑 |
| P2-2 停存 `rendered` | 存盘前剥掉（`orchestrator.js:3880` 一带）；宿主可用已导出的 `renderRunState`（`src/index.js:72`） | 低 | 读 `loadRunState().rendered` 的宿主受影响，**需要 migration guide** | `node --test test/run-state.test.js test/loop-resume.test.js`，并断言 `state.json` 无 `rendered` |
| P2-3 结束折叠双写 | 有 `appendFold` 时停写 `foldedFacts`（`orchestrator.js:6806`）；旧账本继续读；分配器播种结果缓存，不再每次重读账本 | 中 | 读 `record.foldedFacts` 的宿主**需要 migration guide**（按 ADR-022 §4）；无 `appendFold` 的宿主保持现状 | `node --test test/store-folds-channel.test.js test/store/folds-nine-261128.test.js` |
| P2-4 轮记录瘦身 | 先让 `bin/display/projection.js:278`、`:382` 改从消息行派生，再停写 `foldedPayload`；之后废 `textPreview`；`toolOutputs` 在 P0-2 稳定后移出。**`response.content` 保留**（契约字段） | 中 | **需要 migration guide** | `node --test test/display/projection.test.js test/app-container-p0.test.js`（后者 `:263` 现在断言 `textPreview`，需改） |
| P2-5 消息单一物理形态 | 引擎与宿主的注入都写消息行，加显式 `origin`；载体行只读兼容（D7） | 高：`load()` 现在把载体行当独立记录返回，改后会折进轮记录；消息地址里的 `row_key` 会变 | **需要 migration guide**；旧账本读兼容代码得长期留着 | 用旧账本夹具做 golden，`foldLedgerMessages` 输出逐字节不变；再跑两套契约测试 |
| P2-6 文档与声明 | 修 D16 三处；写明耐久级别（D13）；对 `tool-executed` 做出书面取舍（D11） | 无 | 文档 | 逐条对照行号 |

### 不建议动

| 项 | 理由 |
|---|---|
| `load()` 返回 `RoundRecord[]` | 宿主契约。它应当继续作为投影存在，改存储不必改它 |
| `appendRound` 的幂等/冲突语义与指纹 | 崩溃重放安全的根基 |
| partial 槽、未落账结果兜底行 | 它们承载主账本拿不到的事实 |
| `tool-executed` 行（暂时） | 大概率冗余，但在契约面上、续跑在消费；缺穷举证明前不删 |
| 取消用追加标记，不改原行 | 符合 R3 |
| 折叠播种失败即关门 | 宁可失败也不撞 seq |
| notes 独立于 transcript、port/adapter 拆分 | 生命周期与作用域都不同 |
| scene-store、宿主持有的工具装载状态 | 本来就不是持久化层 |
| 引入 SQLite 或任何依赖 | 违反零依赖；上述问题都不需要数据库 |
| 默认开 fsync | 每条消息一次 fsync 代价大，写明耐久级别或做成选项即可 |
| 全局 seq | 自然键够用，加了多一个分配器和崩溃窗口 |

---

## 对用户假设的裁决

**部分同意。**

### 成立的部分

- **对话内容应只有一个权威来源，一条消息一行，视图是投影。** 代码已经走到一半（消息行，`orchestrator.js:3384`），仓库设计稿 `:207` 也是这个结论。
- **"凌乱"这个感觉是对的**，但原因不是表或文件太多。真正的原因是：
  - 正文有两种物理形态（D7）。
  - 轮记录是杂物袋（D8）。
  - 行类型靠五种手段混合判别。
  - 快照里混着可重算和不可重算的东西（D5、D6）。
  - 两个 store 各抄一份语义（D10）。

  把独立的通道（半截槽、折叠、笔记）硬并进一张表，反而会更乱。

### 不成立的部分

**一、"角色、轮次、正文"这几个字段不够。** 至少还需要：
- **轮内序号**：一轮有多条消息。
- **幂等键**：崩溃重放与宿主重试。
- **来源 `origin`**：工具结果、judge 意见、引擎提示在协议上都是 `role=user`，现在只能靠 `meta.source` 和 key 子串猜（`cancel-user-turn.js:46`）。
- **分片归组**：一条聚合消息会分多次落盘。
- **正文必须是块数组**（`tool_use`、`tool_result`、图片等），不是一段字符串。

**二、有些事实不是消息，但丢不得：**

| 事实 | 为什么不能从消息推出来 |
|---|---|
| 折叠记录与摘要 | LLM 生成，重算不出同一份 |
| 工具全文产出 | 消息里只有 stub |
| usage、stop_reason、实际发送参数 | 计费与审计 |
| 一次性额度消费、治理决定 | 丢了会被重领 |
| 终止原因、验收结论 | 决定能不能续、怎么续 |
| 撤回墓碑 | 丢了，撤回的消息会复活 |
| 白板（折叠摘要器产出） | 非确定性产物 |
| 流式半截文本 | 消息还没成形 |
| 工具声明面增量 | 决定续跑时的请求形状 |
| 跨 run 笔记 | 生命周期独立于任何 run |

**三、投影不是一句 SELECT。** 撤回过滤、分片合并、折叠区间替换都是有规则的语义，必须集中在一个纯函数核心里，不能让每个读者各写一遍。

### 建议的说法

> 对话内容落一张 messages 表；不可重算的运行事实（大对象、折叠、控制事件、轮账）各有追加通道；快照和视图全部是可丢弃的投影。宿主看到的 `load()` 仍是投影出来的 `RoundRecord[]`，契约上不换成 messages 表。

落地顺序上，先修 P0 的四个丢数据/卡死问题。它们都不需要改表结构，不该等重构。

REPORT_DONE: /tmp/store-audit-261227/report.md
