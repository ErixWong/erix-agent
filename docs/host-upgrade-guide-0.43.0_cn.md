# 升级指南：0.43.0（破坏性）——消息行换到 `messages` 通道，`load()` 负责投影回来

> 版本号是**待定候选**（`package.json` 仍写 `0.40.1`，而 `0.41.0` / `0.42.0` 已有指南）。工单 #1274，总单 #1238，store v2 阶段 3-a-2。

> **从 0.40.1 升上来的请看这里**：本指南只是 0.43.0 这一段。请按 **0.41.0 → 0.42.0 → 0.43.0** 的顺序读这三份，因为破坏性清单是**叠加**的：0.41.0 删 `partialPersistence` 与 `.partial.jsonl` 侧车，0.42.0 删 `.state.json` 快照与它的四个 store 方法，0.43.0 把正文换到 `messages` 通道，并额外带上 **3-b / 3-c / #1281**（见下）。漏读一份就是漏掉一处删除；这里没有任何东西会在原地迁移一个已在跑的进程。

## 改了什么

| 3-a-1 及以前 | 3-a-2 起 |
| --- | --- |
| 引擎把正文当轮通道的 `kind: "message"` 行写（`appendRound`） | 引擎改用**必需方法** `appendMessage(runId, { round, seq, role, origin, message, extId?, ts })` |
| 正文住在 `<dir>/<safeRunId>.jsonl` | 正文住在 `<dir>/<safeRunId>.messages.jsonl`；主账本只剩轮记录、种子行与宿主行 |
| `load()` / `loadRawRows()` 永远看不到消息行 | 它们在**折叠之前**把轮通道与 `loadMessages(runId)` 合并 ⇒ 消息行又看得见了，而且被归一成旧 `kind: "message"` 行形状 |
| `partOf` 串起一条逻辑消息的分片；`dedupKey` 是落盘的三段地址 | 侧车行两者都不再写：`dedupKey` = `<runId>:msg:<round>:<seq>`、`roundKey` = `<runId>:round:<round>` 全由 `(round, seq)` **派生**，同轮 `tool_result` 的归并也由 `(round, seq)` 驱动（设计稿 §3 第 2、6 条） |
| `origin` 只被 store 校验 | 每个引擎写入点**自己声明**：`model`（模型可见正文）/ `tool`（只给引擎看的工具结果）/ `host`（宿主递进来的文本，例如 `nextUserTurnHook` 返回的那一段），写入侧绝不从内容反推。读侧旧行兼容（#1285）：**旧**行没有声明的 `origin` 时读侧兜底反推（`tool_result`⇒`tool`、`assistant`⇒`model`、`user` 无结果⇒`host`、其余留空）；声明恒优先 |

## 保证不变的部分

* `load()` 交给宿主的 `RoundRecord[]` 形状：消息行照旧折进它那一轮的载体行。所有拿原始行做判据的读口（`seq` 播种、崩溃轮回灌、中段补桩锚点探针、孤儿载体修复）判据一行未改——两条基线场景的金样夹具**逐字节相同**，`BASELINE_FIXTURE_SHA256` 未动。
* `loadMessages(runId)` 仍只返这条通道的行、按追加顺序；`listRecoveryRows()` 仍看不到消息行。
* 续跑锚点与 `recall` 的 `evidenceRef`：派生出来的 `dedupKey` 与旧落盘值**再逐字相同一个版本**（设计稿 §3 第 6 条 / P4），旧引用仍解得开。

## 宿主必须做什么

1. **用内置 store 的宿主：什么都不用做。** `createFileTranscriptStore` / 内存 store 已经在 `load()` / `loadRawRows()` 里把侧车投影好了。**自定义 store 必须自己做那道投影**：引擎是直接消费 `store.load()` / `store.loadRawRows()` 的（恢复路径也一样——`src/loop/resume-manager.js` 只拿 `loadMessages()` 补每轮 `seq` 的播种），所以你的 store 不把 `<runId>.messages.jsonl` 合进这两个读口，引擎就**看不见正文**。`src/store/message-rows.js#mergeMessageChannelRows` 就是为这件事导出的——请复用它，别再造一份归并。
2. **直接读文件的宿主**：凡是读 `<runId>.jsonl` 取正文的，必须同时读 `<runId>.messages.jsonl`（或改用 `loadMessages`）；钉「会话目录文件名单」的断言要把多出来的侧车算进去——只要一个 run 写过正文，目录里就多出这一份。
3. **自定义 store**：`appendMessage` / `loadMessages` 自 3-a-1 起就是必需方法（装配期抛 `TypeError`），所以本来就能装配的宿主已经有这一对。若你的实现是测试里那种**把行吞掉**的桩，现在必须真的把行留下来：引擎的正文只写在这一处，吞掉的桩会让每一轮 assistant 正文静默消失。
4. **确实带不动这一对的 store**：引擎在写入时发现 `appendMessage` 不在场，就回落成换道前那条轮通道 `kind: "message"` 行（`dedupKey` / `roundKey` / `partOf` 全留），于是一行正文都不会丢、旧账本逐字可用。这条回落**只服务「绕过装配校验、在可选持久化模式下手注 store」那一格**（`persistence: "optional"` 且 store 只有换道前那一半）：`persistence: "required"` 下 `appendMessage` 不在场会在循环开始前就抛 `TypeError`（`validateTranscriptStore`），根本走不到这条腿。若方法**跑中途消失**（循环开始时还在），引擎仍写旧形状行（一行正文不丢）**并且**报出来（`reason: "message_channel_capability_lost"`）——静默退回轮通道不是可接受的结果。这条腿计划在本版之后的一版撤除——请把这一对补上。
5. **读 `partOf` / 三段 `dedupKey` 的宿主**：本版把它们当**派生兼容列**，别再当落盘事实依赖；下一版撤除。身份请从 `(round, seq)` 推。
6. **追读别人账本的宿主**：`src/tools/delegation/tail.js` 现在两份文件都读（侧车路径由名册里的 `transcriptPath` 派生）。自己写了「只读 `<runId>.jsonl` 尾部」的宿主必须照做，否则只会看到轮次行，从而**误判**成「那个 run 什么也没干」。别再造第二份归并：请复用 `tail.js` 导出的 `mergeLedgerWithMessageChannel(rows, channelRows, transcriptPath, runId?)`——它就是读侧那一个 `mergeMessageChannelRows`，侧车行以它落成的地址正好是结清行 `partOf` 指的 `<runId>:msg:<round>:<seq>`，落位规则也只留一处。**手里有名册记录的子 runId 就传第四个参**：从行上反推的那条退路是拿每行**自带的** `round` / `seq` 做尾部锚定 + 多数投票，因为原始 `runId` 自己就能含 `:round:` / `:msg:`（`roster.js` 不拒冒号，`file.js` 对这类 id 取哈希名而不是拒收），按「第一个片段」截断会把整本账本的锚都错位。侧车**缺文件**仍容忍（旧账本）；**真读错**不容忍：`tail` 返 `ok: false, reason: "sidecar_unreadable"` 并带 `detail`。
 7. **`appendRound` 仍必需——它的删除版本故意不拍板（issue #1285，设计稿 §10 P7）。** 自 3-a-2（0.43.0）消息**正文**已搬到 `messages` 通道，它现在只承载**轮信封**（`round` / `roundKey` / `response` / `usage` / …），`load()` 把那个信封投影回 `RoundRecord[]`。它仍是那个信封的**唯一写入口**——port 上还没有 `rounds` 通道写方法——所以**继续实现它，别因为本版就删它**。退役条件：与（a）落一个承载轮信封的 `rounds` 通道写方法、**且**（b）`load()` 改从那个通道构造信封（而不是从轮行）的**同一个 0.x 版**一起退役；两条没同时成立前没有版本可拍（硬拍一个版本＝承诺一个没有替代可落的删除，正是 0.42.0 快照 removal 先落重算路径所避开的那个坑）。**别与第 4 点的回落行、第 5 点的 `partOf` / `dedupKey` 兼容列混为一谈**——那两条与它无关、确实走「晚一版撤除」的日程；`appendRound` 不走。权威口径见 `docs/host-consumer-contract.md`（TranscriptStore 能力档一节，`appendRound` 退役）。

## 本版一并带的其它宿主可见变化（阶段 3-b / 3-c，以及 #1281）

和 3-a-2 同一个 0.x 版里还带了另外三条宿主可见变化，它们在此之前只写在 CHANGELOG 里：

### 3-b —— 宿主预写语义变成「只收件」（方案 C）

`appendUserTurn(runId, text, options?)` 新增 `options.mode`：

* **默认 `"row"`** —— 换到 3-b 之前的行为逐字不变（这正是保住崩溃续跑金样基线的那一条）。这条路径上宿主什么都不用做。
* **`mode: "pending"`** —— 宿主**只记一次收件**：往 `events` 通道追加一条 `input-pending` 事件，**既不碰** `messages` 通道、**也不碰**轮号。幂等键（`inputPendingEventKey`）绑宿主的 `extId`，所以同一句重发是幂等的（一条事件，不是两条）。没有 `appendEvent` 的 store 会抛点名它的 `TypeError`。

真正的 user `message` 行稍后由**引擎**在物化时写（`materializePendingInputs`，`origin: "host"`，一个新轮）。「已物化」是一个**派生谓词**：一旦那个 `extId` 已落成 message 行，对应待办就算已消费——待办只追加不删，崩溃续跑重放靠 `appendMessage` 的 `extId` 唯一性跳过已落地的（没有「撤回成功但消息照样被消费」的两步窗口）。`projectPendingInputs(rows)` 把未物化的待办输入作为尾部伪行返回，带 `pending: true` + `extId`；引擎自己的读口会剥离它们，宿主读侧也应如此。

**宿主必须做什么**：除非你显式选了 `mode: "pending"`，否则什么都不用做——默认路径逐字就是旧行为。若你选了，就别再假设「宿主预写会立刻落一条 message 行」：去看那条 `input-pending` 事件，把 message 行当成引擎该写的东西。

### 3-c —— `append_seq`：跨表单一全局序

三条通道（`messages`、主账本上的 rounds、`events`）的行现在共用一个账本级**单调**整数 `append_seq`（`src/store/append-seq.js`）。每次写都盖章；幂等重放保留该行原始序号，且该字段被排除在去重冲突指纹之外（所以换个序号不会被当成 payload 冲突）。

* **宿主可见**：`load()` / `loadRawRows()` / `loadMessages()` / `loadEvents()` 在**每一行都带号**时按 `append_seq` 排序返回；只要有任一行没号（旧账本，或外部写方直接塞进去的行），就回退到落盘顺序。读时该列被盖成**非可枚举**——`row.append_seq` 可读，但 `Object.keys(row)` 与 `JSON.stringify(row)` 都不显示它，所以你拿到的对象与升级前逐字节同形。

* **宿主必须做什么**：没有强制项。若你过去依赖跨表的数组位置，现在可以在有号时按 `row.append_seq` 排序、无号时当作「用数组顺序」。

### #1281 —— 轮记录停写 `textPreview` / `l0facts` / `foldedPayload`

新写的轮记录（由 `appendRound` 写的）不再带这三个键——每一个都是派生或重复副本（`textPreview` 是 `response.content` 的纯文本副本；`l0facts` 由 `extractL0Facts` 从 messages 现算；`foldedPayload` 是被折正文的咨询性归档副本，其正文早已在 `messages` 通道、续跑从不回读）。

* **读侧兼容不变**：读**旧**记录里仍带这三个键的照旧可用——投影为显示兜底用 `textPreview`，续跑优先用带着的 `l0facts`、否则重算，`recall` 从完整账本的 messages 逐字取回被折正文。`foldedPayloadMeta` 保留（它的 `rejectedByHost` 位置不再置），旧的「为塞进上限而剥掉归档」降级已退役（归档不再写，触发面消失）。
* **宿主必须做什么**：别再依赖**新**轮记录上一定带这三个键——按「仅旧记录」防御性地读。若你靠 `foldedPayload` 归档完整被折正文，现在这份归档归你自己维护。

### #1284 — 轮记录停写 `foldedFacts`，替代物就存在 `description` 列里

默认情况下——准确说：**通道的确收下这一折**的时候（下面「通道没接住时的退路」列了三条例外）——新的轮记录不再带 `foldedFacts`。折叠替代物的持久副本是 **`folds` 通道行**（一折一行，十二列）：`foldedFacts.text` 逐字存进 `description`，读回时由 `store.load()` 把这个键补到承载该折叠的那条轮记录上。

> **为什么删掉那套机制（2026-12-30 裁决；「折叠一律走模型」是后续单 #1289 的方向，**不在本次改动之内**）**：这条改动的早期版本是「`folds` 表不存正文 ⇒ 读取时现场拼」（设计稿 §10 P6）——机械折的正文从被折轮次重抽，`description` 里再落一行哨兵作来源证明。它成立的前提本来就是「机械正文可以从被折的那几轮复现」。**本版仍会产生机械折叠**（删掉它是 #1289 自己的改动）；本次改动做的事是把正文存进列、原样读回——**列里那份就是正文**，机械折与模型折一视同仁：不写哨兵、不重算，读侧也不需要再区分两类折叠。

* **投影出来的 `foldedFacts` 有什么**：`{ text, title?, from, to, rounds, bytes, foldId, seq }`——正好是那些列。`text` 与当年写进去的正文逐字相同（同一个字节上界，且仍在写侧施加）。从来就不是列的那几格——`source`、`origin`、`strategy`、`fingerprint`、`summary`、`increment`、`toolCalls`、`truncated`、`degradeReason`——**缺席**：投影不造事实。
* **那几格现在在哪**：引擎边界的 `onFoldSummary` 载荷里，逐字照旧（`truncated` / `degradeReason` / `source` 也仍以那里为准）。原先从轮记录上读这些键的宿主，只能在**折叠当时**订阅 `onFoldSummary`：这些键**不在十二列里**，事后回头读 `folds` 通道也取不回来。
* **载体怎么认**：投影挂在**自身 `foldedRoundRange` 与该折 `{from, to}` 相符**的那条行上（这两个键当年就是同一条件、同一处落笔），其次按切点，再按折叠顺序。同一行落到两折时区间取并，与当年「后一次赋值赢」等价。
* **列里就是正文，不重算**：`description` 里存的是什么，读回来的 `foldedFacts.text` 就是什么，逐字一致，机械折与模型折一视同仁。两个值得知道的后果：事后改写**被折的那些轮**不再改变替代物说了什么（方向变更之前，机械折会变）；`description` 是空白的行**不给** `text` 键，而不是拿重算结果补一份——投影仍然不造事实。
* **老行的哨兵（只读兼容）**：中间那版写侧曾在 `description` 最前面落一行 `[erix:fold-text mechanical sig=<10 位 hex>]`（必要时再带 `… round=7 whole=2 head=12`），意思是「这段正文是引擎算的，可以重算」。现在**不再写**它，但**旧账本里那些行还在**，所以三条读路仍然只剥掉这一行——`load()` 投影、`foldRecordsToFacts`（续跑用的合并读，含它导出的 `summary` / `increment.text`）、`foldRowToRenderInput`；宿主自己裸读 `loadFolds()` 才看得见它。`decodeFoldTextSentinel` 会校验 `sig`（它盖的是正文本身）⇒ 模型正文恰好以一行像哨兵的东西开头也不会被误认：签名对不上就整段原样交回，那一行照留。其余一切——哨兵之前写的行（含 golden 夹具）、方向变更之后写的行——都照列内原文读。
* **只折了一半的那一轮**：那套「整条折走几条 + 下一条切了多少码点」的边界只有重抽在用，重抽删掉后这条 plumbing 也一起收回（`split-round` 不再输出它）。折叠当时仍照旧把那一轮的轮号记在 `foldedFacts.partialRound` 上——只是它没有对应的列，因此投影出来的 `foldedFacts` 不带这一格。
* **通道没接住时的退路**：store 没有 `appendFold` / 有 `appendFold` 但**没有 `loadFolds`**（「写得进去」不等于「通道接住了」——续跑的合并读把这个 store 读不回来的通道当空，于是折行照写通道、**同时**留在轮记录上，诊断点名 `method: "loadFolds"`）/ 这一折 `appendFold` 写不成 / 这一折没有 `cut_round` ⇒ 引擎把该折的 `foldedFacts` 原样写回轮记录（#1284 之前那份形状），并经 `store_folds_channel_absent` 报出。停写只发生在通道确实收下这一折的时候——折叠事实不会只活在内存账本里。
* **旧账本**：逐字不变。本来就带 `foldedFacts` 的轮记录原样返回——投影永不改写已有的键。
* **宿主必须做什么**：(1) 不要再从**新**账本读 `record.foldedFacts.source` / `.strategy` / `.truncated`，改从 `onFoldSummary` 拿；(2) 自定义 store 要**同时**实现 `appendFold` 与 `loadFolds`——只实现一端时折叠事实照样持久（走轮记录退路），但拿不到通道那份十二列形状；重启后 `source` / `origin` 仍不可判；(3) 想自己从折叠记录读回这份正文，用导出的 `composeFoldFactsText({ fold })`（`src/compact/fold-text-compose.js`）——它做的就是把上面两条口径过一遍（旧行的 `text` 原样；否则读列，并在那是老机械行时剥掉哨兵首行），免得你抄第二份规则。

## 怎么验宿主升对了

* 一个跑完的 run：主账本里**没有**引擎写的 `kind: "message"` 行，而它的 `.messages.jsonl` 里正好是按 `(round, seq)` 排序的正文行。
* 用 `load()` 读回来，应与升级前对同一个 run 得到的 `RoundRecord[]` 完全一致（金样测试钉的就是这件事）。
* 一条 `tool_result` 与它要结清的 assistant `tool_use` 仍落在模型可见的同一轮里（设计稿 §3 第 2 条），历史行表渲染出的折叠记录也不变。
