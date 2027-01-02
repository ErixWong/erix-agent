# ADR-003：压缩策略谱系——sliding-window 到 fold-llm 三级 + 谱系外 psyche（后按 ADR-010 修正），可插拔

> **状态（2026-10-29）——正文用的是已退役拼写。** 本文记录的是**当时**作出的决定。它写于扁平拼写
> 时代（≤ 0.27，而 **0.27 从未发布**），因此正文里的选项名是名称闸口现在当场拒的扁平拼写
> （`timeoutMs`、`toolResultTtl`、`initialMessages` …）。这些扁平拼写已退役；同一个旋钮今天在役的拼写是 `config.*`
> 路径，权威对照表见 `docs/host-consumer-contract.md`。下面正文**一字未改**，这是**有意**的：
> 把决定记录改写成今天的拼写等于伪造历史。

> English version: [003-compaction-strategies.md](003-compaction-strategies.md)

- 状态：已决策（2026-08-29；2026-08-31 按 ADR-010 修正 psyche 条目）
- 背景：两边现有实现各代表一级：app_container 的固定 10 轮硬滑窗（静默丢弃）、
  touwaka 的预算折叠 + 统计摘要（R19-1）、touwaka 的 Psyche（持续反思状态）。
  用户指定谱系两端：**psyche 最激进，外加滑动窗口兜底**。
  （2026-08-31：psyche 已按 ADR-010 移出本谱系，重新定义为对话场景的事前整形哲学，见表格④行。）

## 决策

统一策略接口（`shouldCompact(messages, budget)` / `compact(messages, opts)`），按激进程度排列：
（④psyche 原属本谱系，2026-08-31 按 ADR-010 移出，表格中保留划线原貌以示历史）

| 级 | 策略 | 机制 | 信息保留 | LLM 成本 | 适用 |
|---|---|---|---|---|---|
| ①a | `clear-results`（调研补记，v1.x） | 旧 tool_result 换占位符，**保留 tool_use 足迹与最近 N 个完整结果**；protect 名单可配 | 工具足迹 + 近期结果 | 0 | 结果可重获取的工具循环（实证：成本降 52% 解决率反升，见 docs/research §3.1） |
| ① | `sliding-window` | 超预算整组丢弃早期轮 | 无（可配 recall 兜底） | 0 | 短任务兜底、预算极紧 |
| ② | `fold-statistical` | 整组折叠为**确定性统计摘要**（"共14轮 writeProjectFile×12, exec×5，可 recall 取回"） | 工具调用足迹 | 0 | **工具循环默认**（v0.1） |
| ③ | `fold-llm` | 折叠点注入一次 LLM 调用，把被折叠轮次合并成**工作日志**（阶段/已改文件/已验证项/下一步），结果必过确定性尺寸执法 | 叙事级 | 每次折叠 1 次 | 长开发任务二次折叠后升级（v0.2） |
| ④ | ~~`psyche`~~（**2026-08-31 按 ADR-010 移出谱系**） | ~~持续维护结构化状态对象替代原始消息进上下文~~ → 重新定义为**对话场景的事前整形哲学**，工程形态 = 冷循环蒸馏 + L3 注入（ADR-007 决策三/四），非本接口实现 | ~~状态级~~ | ~~每轮 1 次~~（正确形态为低频/异步，不碰请求路径） | ~~长期对话场景（v2）~~ → 触发重估条件见 ADR-010 |

公共件：`computeBudget`（窗口 − 输出 − max(2000, 10%) 余量）、`estimateTokens`
（中文 1.5 tok/字、其余 3.5 字/tok、+15%，系数可配——取两边实现中保守的那个）、
`groupIntoRounds`（双协议整组规则，孤儿消息零容忍）。

**折叠 + recall 融合**（本库相对两个前身的增量）：②③④折叠时把原文经 `foldedPayload`
进 TranscriptStore（ADR-002），摘要文本统一带"可 recall(round X–Y) 取回原文"指引。
折叠从有损变近无损。

> 时序说明：recall 工具 v0.2 才落地。v0.1 期间摘要先写"早期 N 轮已折叠，原文留存 transcript store"，
 v0.2 recall 可用后统一换为带指引文案。

## 理由

- **状态所在地决定摘要方式**：开发任务的真实状态在**磁盘工作副本**（代码可经工具重读），
  统计摘要 + recall 足够；人类对话的意图/决策只存在于**对话本身**，丢了不可重推导，
  才需要 LLM 反思。这解释了为什么 touwaka 的工具循环用统计折叠就够，而 companion 对话需要 Psyche。
- 四级共用同一接口与同一预算/分组原语，调用方按场景选级，升级路径是换策略对象而非重写。
- ② 零 LLM 成本是默认的理由：工具循环每轮都烧钱，压缩不该再常态加钱。

## 后果

- v0.1 只实现 ①②；③ 随 v0.2（依赖 json-file config 的 fold 槽位）；④ 明确 v2 且限对话场景。
- ~~psyche 实现时优先移植 touwaka `lib/psyche/` 已验证代码，不重新发明。~~
  **已作废（2026-08-31，ADR-010）**：touwaka 实现（每轮全量反思）是错误形态，不移植原版；
  psyche 重新定义为"对话场景的事前整形哲学"，正确工程形态 = 冷循环蒸馏 + L3 注入（ADR-007 决策三/四），
  详见 ADR-010。
- **调研补记（2026-08-29，docs/research/2026-08-29-memory-context-research.md）**：
  ①a clear-results 级来自外部最佳实践（先清结果再谈摘要）；与 recall 配合后超越 Anthropic clearing（清了的原文可经 store 取回）。
  触发阈值：外部建议有效窗口 ~70% 即压缩（context rot）；本库公式余量 max(2000,10%) ≈ 90% 触发，
  但 token 估算宁高勿低 +15% 等效提前，默认暂不改，待 app_container 实测校准。
  fold-llm 摘要模板必须含"已完成项禁止重做"（外部实证：摘要掩盖停止信号 → 轨迹延长 13–15%）。


---

## 修订注（2027-01-02，issue #1332）——谱系已收敛为唯一策略 `fold-llm`

本注**不改动**上面记录的决定；它只登记实际发货的东西，因为上面的表格已不再描述本产品。2027-01-02 逐条对照 `src/` 核实。

1. **在役的只有一种策略：`fold-llm`（LLM 摘要），且它是缺省。** `src/compact/strategy-resolution.js` 里，
   `context.strategy` 为 `undefined` / `null` 时解析成 `createFoldLlmStrategy({ ...options, ...foldLlmOptions })`——
   引擎内置策略，携带宿主注入的默认 summarizer；对象形态原样返回（注入策略通道不变）。
2. **① `sliding-window`、② `fold-statistical`、①a `clear-results` 均已退役或未实现。** 机械折叠正文由
   issue #1289 删除（折叠正文只由 LLM 写）；滑动窗口、预算兜底与 `safeTruncateMessages` 安全截断由
   issue 261201-07 删除。`src/` 里没有 `createSlidingWindowStrategy` / `createFoldStatisticalStrategy`；
   ①a `clear-results` 从未有实现。
3. **`src/compact/pipeline.js` 里的 `slidingWindow` / `foldStatistical` 是统计键，不是会跑的层。** 两个 id
   只剩作为 `compactionStats.layers` / `state.json` 稳定键的存在理由，运行时不触发，层自身注释亦如此写明。
4. **策略的名字形态已删（issue 261127-12）。** `context.strategy` 只接受策略对象；字符串——包括曾经的
   `"fold-llm"`——在启动期就抛 `TypeError`，而不是等到第一次折叠。
5. 因此正文有两处作废：表格 ② 行「**工具循环默认**（v0.1）」，以及后果里「v0.1 只实现 ①②；③ 随 v0.2」。
   ③ `fold-llm` 是**唯一**实现且为缺省；① / ② / ①a 没活到它面前。

今天在役的口径记于 `docs/host-consumer-contract.md` § *Compaction strategy selection*。
