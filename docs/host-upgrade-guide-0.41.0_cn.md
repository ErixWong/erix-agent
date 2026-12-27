<!-- doc-version: 0.41.0 -->
# 宿主升级指南：0.41.0
> English version: [host-upgrade-guide-0.41.0.md](host-upgrade-guide-0.41.0.md).

> 范围：0.41.0 切版（issue #1250，store v2 阶段 1-b）。**破坏性改动：**一枚 `config.run` 叶子、一种
> 恢复事件、一份侧车文件被**删除**——不是废弃、不是改名、不是搬家，也没有任何东西接替它们。按
> `docs/maintenance-policy.md`，0.x 的破坏性改动走 minor 并配本指南。已在跑的进程不做原地迁移。

## 1. 先读这一张

| 如果你…… | 那么在 0.41.0 |
|---|---|
| 传 `partialPersistence`（扁平）或 `config.run.partialPersistence` | 两种拼写都是**启动即抛**，绝不是静默忽略。扁平：`TypeError: unknown runToolLoop option: "partialPersistence"`——最短那句，**没有** `its canonical home is …` 尾巴（闸口答不出新家，因为叶子没了）。规位：`TypeError: unknown config.run option: "partialPersistence" (accepted: …)`——未知叶子闸口，会把 `run` 还接受的叶子列出来。**删掉这个选项**，没有替代键 |
| 依赖崩溃后还能拿回半截 assistant 正文 | 不再有了。续跑时中止那一轮的正文会被**重新生成**（该轮多一次模型请求）。崩溃**现场**仍从账本重建——未结清的 `tool_use` 加上 `tool-result-unledgered` 行——所以**不会重跑任何工具副作用** |
| 中止后在屏幕上显示部分正文 | 什么都没变：`error.finalText` 就是那份正文，本来就是唯一有保证的渠道；`termination.partial` 是一枚布尔标记（不是正文），也未变 |
| 自己解析 `<runId>.recovery.jsonl` | `.partial.jsonl` **不再写**：从监视里去掉它。`listRecoveryRows` 现在返回**一份文件**的行，按**落盘顺序**（不再有「先事件行、后槽行」那套合并顺序） |
| 手里有更老引擎写的账本 | 残存的 `partial-text` 行会像任何不认识的 `recoveryEvent` 一样被交回，而读侧**就是不认**——不抛错、没有兼容垫片、没有迁移。遗留的 `<runId>.partial.jsonl` 文件根本不会被读，什么时候删都行 |
| 用以 `.partial` 结尾的 `runId` | 与 0.40.1 一致：`.partial` 仍是保留的侧车后缀，这类 id 仍走哈希名（`run-h-…`，issue #1232）。保留它**是因为旧文件还在**，不是因为引擎还会写 |
| 自己的测试断言了旧判词 | 去掉 `partialPersistence requires stream: true`（这句判词随通道删除：已没有任何东西要求 `stream`）以及这个键那句点名新家的扁平判词 |

## 2. 删了什么

**一枚选项叶子。** `config.run.partialPersistence`（`{ intervalMs, minBytes? }`，缺省 `false`）承担
「按间隔节流持久化流式 assistant 正文」。它已从 `CONFIG_NAMESPACE_SCHEMA.run`、取值规则表与配置
绑定表里移除——配置面是 **39 叶 / 7 组**（原 40）。

**一种恢复事件。** `recoveryEvent: "partial-text"`（`RECOVERY_EVENT_PARTIAL_TEXT`）已从
`RECOVERY_EVENTS` 移除 ⇒ 恢复行只剩两种事件：`tool-executed` 与 `tool-result-unledgered`。它的构造与
读取函数（`buildPartialTextRecoveryRow`、`readPartialTextRecoveryRounds`、`readPartialTextRecoveryRow`、
`partialTextEventDiscriminator`）都从 `src/store/recovery-rows.js` 删除。

**一份侧车文件与它的整套「槽」机制。** `<runId>.partial.jsonl`（`src/store/file.js` 里的
`partialSlotPath`）不再派生、不再写入；随之删除的还有 issue #827 为它建的全套槽实现：整文件原子重写、
跨轮剪枝、「旧轮不许挤掉活轮」守卫、写者撞车时的 `(size, mtimeMs)` 复核重合并，以及那次重写必需的
恢复行去重缓存失效。`listRecoveryRows` 只读一份文件，`clearRecoveryRows` 只删一份文件。

**内部管线。** provider runner 不再调用 `ctx.onPartialDelta` / `ctx.onPartialAttemptEnd`；编排器不再
排间隔定时器、不再做 `minBytes` 阈值判断、不再保持在途写入栅栏。这些是引擎内部的 ctx 钩子，**不是**
宿主端口——宿主从来无法注册它们。

**刻意没动的东西。** `partialRound`（中止 / 终态报告里的字段）、`termination.partial`、工具结果里的
`partial` 字段与 `partialArgs` 是**不同名字的不同的东西**，一律照常工作——它们不属于这条通道。

## 3. 语义里留在原地的部分

- **恢复行的去重没有放松。** 同一事件键 + 同一 payload ⇒ `appendRecoveryRow` 返回 `false`；同键不同
  payload ⇒ `TranscriptDedupConflictError`（是拒绝，不是覆盖）。
- `tool-executed` / `tool-result-unledgered` 行仍然**只追加、永不改写**，并且仍然**只在 run 起跑时**由
  `clearRecoveryRows` 清掉。
- 三个 store 方法（`appendRecoveryRow` / `listRecoveryRows` / `clearRecoveryRows`）仍是可选能力，
  「没有」与「失败」仍是两件事。
- 续跑仍然不会重跑有 `tool-executed` 正证据的工具，仍然会补写孤儿轮的账本行（#1237）。

## 4. 迁移，按顺序

1. `grep -rn "partialPersistence" <你的宿主>` 并删掉每一处。不要翻译这个键：最接近「替代品」的答案是
   **「没有」**，因为它买的那条保证（这段正文不必重新生成）不再提供。
2. 从每一处配置 / 适配器 / JSON 夹具里删掉这个选项。先在**还带着它**的状态启动一次，要求它抛错：
   扁平拼写必须给 `unknown runToolLoop option: "partialPersistence"`（短句、没有新家尾巴），
   `config.run.partialPersistence` 必须给 `unknown config.run option: "partialPersistence" (accepted: …)`。
   这里若只是静默无操作，说明你的配置层在引擎看到之前就吞掉了未知叶子。
3. 如果你监视或镜像 store 的文件，从监视器里去掉 `.partial.jsonl`，并去掉解析器里
   `recoveryEvent === "partial-text"` 那个分支。如果你依赖过 `listRecoveryRows` 的合并顺序，重读一遍：
   现在它就是那份文件自己的落盘顺序。
4. 如果「重新生成崩溃轮的正文」对你很贵（很长的流式回答，或**没有**正证据的昂贵工具），这份成本现在
   归你接受，或在宿主层自己兜（例如带上你自己的缓存正文再重排队）——引擎不再存它。

## 5. 为什么这份删除是安全的

这个选项缺省就是 `false`，而当初提出它的宿主量完自己的崩溃重排队率之后也没有打开它。半截正文在
构造上就是**尽力而为**（一次提交既要 `minBytes` 增量、又要间隔定时器真的触发；中止和将死的尝试都
不强制 flush），所以宿主本来就不能围着它做规划；而同一份正文的有保证渠道（`error.finalText`）早就
存在。账本真正承载的事实——哪些工具跑过、哪些结果没能进消息账本——一点没动，这正是删掉那个正文槽
不会重跑副作用的原因。
