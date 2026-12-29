# 升级指南：0.43.0（破坏性）——消息行换到 `messages` 通道，`load()` 负责投影回来

> 版本号是**待定候选**（`package.json` 仍写 `0.40.1`，而 `0.41.0` / `0.42.0` 已有指南）。工单 #1274，总单 #1238，store v2 阶段 3-a-2。

## 改了什么

| 3-a-1 及以前 | 3-a-2 起 |
| --- | --- |
| 引擎把正文当轮通道的 `kind: "message"` 行写（`appendRound`） | 引擎改用**必需方法** `appendMessage(runId, { round, seq, role, origin, message, extId?, ts })` |
| 正文住在 `<dir>/<safeRunId>.jsonl` | 正文住在 `<dir>/<safeRunId>.messages.jsonl`；主账本只剩轮记录、种子行与宿主行 |
| `load()` / `loadRawRows()` 永远看不到消息行 | 它们在**折叠之前**把轮通道与 `loadMessages(runId)` 合并 ⇒ 消息行又看得见了，而且被归一成旧 `kind: "message"` 行形状 |
| `partOf` 串起一条逻辑消息的分片；`dedupKey` 是落盘的三段地址 | 侧车行两者都不再写：`dedupKey` = `<runId>:msg:<round>:<seq>`、`roundKey` = `<runId>:round:<round>` 全由 `(round, seq)` **派生**，同轮 `tool_result` 的归并也由 `(round, seq)` 驱动（设计稿 §3 第 2、6 条） |
| `origin` 只被 store 校验 | 每个引擎写入点**自己声明**：`model`（模型可见正文）/ `tool`（只给引擎看的工具结果）/ `host`（宿主递进来的文本，例如 `nextUserTurnHook` 返回的那一段），绝不从内容反推 |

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

## 怎么验宿主升对了

* 一个跑完的 run：主账本里**没有**引擎写的 `kind: "message"` 行，而它的 `.messages.jsonl` 里正好是按 `(round, seq)` 排序的正文行。
* 用 `load()` 读回来，应与升级前对同一个 run 得到的 `RoundRecord[]` 完全一致（金样测试钉的就是这件事）。
* 一条 `tool_result` 与它要结清的 assistant `tool_use` 仍落在模型可见的同一轮里（设计稿 §3 第 2 条），历史行表渲染出的折叠记录也不变。
