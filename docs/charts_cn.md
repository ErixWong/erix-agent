# 架构图（中文版）
> 英文版：[charts.md](charts.md)。

> 三张图：① 简化数据流（PPT 级）② 模块架构 ③ 端到端时序（单任务生命周期）。
> 术语：**宿主（Host）** = 调用 `runToolLoop` 的应用（app_container / touwaka / CLI）；
> **run** = 一次 `runToolLoop` 调用；**规范消息** = 引擎内部 CanonicalMessage/Block 格式；
> **档案** = `TranscriptStore` 持久化的 round 记录（转录即档案）；**小抄** = note 工具的运行期要点存储（note-first 取回，ADR-016 退休补充）。
> 另附：**机制解析**（上下文塑形 / 检查点续接 / Judge 治理 / 档案与小抄）与**架构评审说明**（文末 Q&A）。
>
> 姊妹篇（接口契约级描述）：[architecture_cn.md](architecture_cn.md)；本文聚焦"图 + 为什么"。

---

## 图 1 · 简化数据流（PPT 级）

```mermaid
flowchart LR
    HOST["宿主应用<br/>app_container / touwaka / CLI"]
    LOOP["runToolLoop<br/>单任务生命周期"]
    PROV["Provider<br/>OpenAI 兼容"]
    LLM[("LLM API")]
    TOOLS["executeTool<br/>宿主工具边界"]
    STORE[("TranscriptStore<br/>转录档案")]
    JUDGE["Reflection 治理<br/>round judge + intercept judge<br/>+ governor（可选）"]
    GUARD["交付物闸门<br/>（宿主声明判据 + 引擎事实）"]

    HOST -- "① 注入 provider / executeTool /<br/>store / modelConfig / deliverables 判据" --> LOOP
    LOOP -- "② 规范消息 + 工具 schema" --> PROV
    PROV -- "③ HTTPS 流式请求" --> LLM
    LLM -- "④ SSE / JSON 流" --> PROV
    PROV -- "⑤ 规范响应（Block + stopReason + usage）" --> LOOP
    LOOP -- "⑥ tool_use → 结构化执行对象" --> TOOLS
    TOOLS -- "⑦ tool_result（is_error 归一）" --> LOOP
    LOOP -- "⑧ 每轮 appendRound（账本）+ appendEvent（run-state 事实）" --> STORE
    LOOP -- "⑨ round judge 评估 end_turn / 定期工具审计" --> JUDGE
    JUDGE -- "⑩ 裁决：放行 / 拦截 / 纠偏" --> LOOP
    LOOP -- "⑪ 交付物闸门：判据 vs run 事实" --> GUARD
    GUARD -- "⑫ verified / unverified / skipped" --> LOOP
    LOOP -- "⑬ result + 事件流<br/>onRound/onDelta/onToolCall/onUsage/onJudge/onEvent" --> HOST
```

### 要点

- **四个注入点全部显式**：`provider`（模型 I/O）、`executeTool`（工具边界）、`store`（持久化）、`modelConfig`（模型配置）。交付物闸门不是注入点：宿主声明**判据**，引擎拿自己的事实去评估（issue #1338 删掉了原先作为第五个注入点的 `finalGuard` 回调）。引擎不发现工具、不实现工具、不读凭据——库源码零密钥
- **单向数据流**：任务进、事件出。`runToolLoop` 只拥有**一个**任务生命周期（start/run/stop/resume/event stream）；队列、仲裁、重试调度、收割都属于宿主（ADR-012）
- **模型视图 ≠ 档案源**：compaction 只改写发给模型的上下文。折叠改变"模型看到什么"，不改"档案存了什么"——被折轮原文作为其自身的 `messages` 行留在账本里（`load()` 折回）。轮记录上旧的那个 `foldedPayload` 副本已于 issue #1281 停写；恢复读的是持久的 `messages`，不是那份副本。
- **治理在环内、策略在环外**：judge/governor 是引擎内可选层（做“建议与纠偏”），但**执行什么策略**（哪个项目跑哪个 agent、什么操作要确认、网络与写权限）由宿主负责（ADR-009）
- **缓存对账**：OpenAI 响应里的 `cached_tokens` 归一化为 `usage.cacheRead`（`src/messages/openai-normalization.js`）；OpenAI 的前缀缓存是自动的，库**不打任何断点**（`config.input.cacheStablePrefix` 随 Anthropic 适配器一并退役，issue #926）。`config.tuning.cacheCapable` 端点下工具结果 TTL 默认取 0（显式 `config.folding.toolResultTtl` 始终优先），保住 provider 前缀缓存命中率

---

## 图 2 · 模块架构

```mermaid
flowchart TB
    subgraph host["宿主侧（库外，显式注入）"]
        MC["ModelConfigProvider<br/>static / env / json-file"]
        EX["executeTool + ToolSchema<br/>工具实现归宿主"]
        POL["策略：配额 / 权限 / 网络 / 确认<br/>引擎不执行（ADR-009）"]
    end

    subgraph entry["入口层"]
        IDX["src/index.js<br/>公共导出（无 tools 以外的隐式面）"]
        ASM["assembly.js<br/>AssemblyPort 一次性校验 → 细粒度选项"]
    end

    subgraph core["loop/ 编排核心"]
        ORC["orchestrator.js<br/>runToolLoop 主循环：轮循环 + wrapup 解析"]
        PRV["provider-runner.js<br/>调用 / 重试 / 快照回滚"]
        CPE["run-snapshot-executor.js<br/>执行工具块 + judge 拦截审计 + 单轮聚合闸门"]
        BUD["budget.js<br/>aggregate-budget.js<br/>预算与单轮输出闸门"]
        TERM["termination.js<br/>终态归类（10 种 reason）"]
        RESM["resume-manager.js<br/>断点恢复 + run-state 校验"]
        ELG["error-ledger.js<br/>重复错误记账"]
        TBR["task-brief.js / reflection.js / messages.js<br/>任务简报 / 治理提示 / 消息操作"]
    end

    subgraph msg["messages/ 规范消息模型"]
        CAN["canonical.js<br/>Block ↔ OpenAI 消息"]
        ONM["openai-normalization.js<br/>usage/stopReason/流聚合"]
        RND["rounds.js<br/>校验 + 整轮分组"]
        TOK["tokens.js（根）<br/>零依赖 token 估算"]
    end

    subgraph cpt["compact/ 上下文塑形"]
        CB["budget.js<br/>computeBudget"]
        SW["split-round.js<br/>折不下的最新轮切分（261201-07）"]
        FA["fold-archive.js<br/>有界折叠归档（#1281 起只剩 meta）"]
        PSM["provider-summarizer.js<br/>引擎自带的默认 summarizer"]
        FS["fold-statistical.js<br/>摘要/导航 helper（机械折叠已退役，#1289）"]
        FL["fold-llm.js<br/>LLM 摘要 + enforce-size"]
        ES["enforce-size.js<br/>确定性裁剪兜底"]
        PIPE["pipeline.js<br/>五个 compactionStats 稳定键（两个还在跑）<br/>+ 逐层统计（声明）"]
    end

    subgraph refl["reflection/ 治理"]
        GOV["governor.js<br/>确定性续停裁决（无副作用）"]
        JUD2["judge.js<br/>时间线 + 轮判 / 拦截审计"]
        L0["l0.js<br/>客观事实抽取"]
        WU["wrapup.js<br/>收尾 JSON 解析 / LLM 归一"]
    end

    subgraph store2["store/ 档案"]
        TS["TranscriptStore 端口<br/>必需：appendRound、load、appendEvent、loadEvents、<br/>appendMessage、loadMessages（#1261、#1270）；<br/>可选：folds / 恢复行 / 探针（ADR-002，issue #78）"]
        MEM["memory.js<br/>进程内 Map（参考实现）"]
        FIL["file.js<br/>JSONL 账本 + events/messages/folds/恢复行 侧车（参考实现）"]
        NSTORE["store/notes.js<br/>NotesStore（run 级要点）"]
    end

    subgraph cfg["config / tools / run-state"]
        CFG["config/<br/>static · env · json-file · api-key"]
        TR["tools/<br/>registry（executor 代码持有）<br/>recall.js（账本回忆层）；无 providers.js（#1163）"]
        NTOOL["tools/notes.js<br/>createBuiltinNotesTools 装配器"]
        RS["run-state.js<br/>有界确定性运行状态"]
    end

    subgraph cli["bin/ CLI（校验器 / 调试器，非产品）"]
        CLI1["cli.js chat<br/>单发任务入口（可作 bench 入口）"]
        REPL["repl.js<br/>交互 TUI"]
        MCPB["mcp.js / skills.js<br/>MCP 代理工具 / 技能发现"]
        FGB["交付物判据 + verification metrics<br/>机械闸门实现"]
        ASMROOT["assembly-root.js<br/>composition root：文件 store +<br/>notesStore + archiveDir"]
    end

    MC --> ASM
    EX --> ASM
    ASM --> ORC
    ORC --> PRV
    ORC --> CPE
    ORC --> BUD
    ORC --> TERM
    ORC --> RESM
    ORC --> ELG
    PRV --> CAN
    PRV --> ANT
    CAN --> RND
    ORC --> CB
    CB --> SW
    CB --> FS
    CB --> FL
    CB --> ES
    ORC --> PIPE
    ORC --> GOV
    ORC --> JUD2
    JUD2 --> L0
    RESM --> L0
    ORC --> WU
    ORC -. "只消费 store 端口（options.store）" .-> TS
    MEM -. "参考实现" .-> TS
    FIL -. "参考实现" .-> TS
    NTOOL -- "executeTool → NotesStore<br/>（同一 store 实例）" --> NSTORE
    ASMROOT -- "createFileTranscriptStore" --> FIL
    ASMROOT -- "createFileNotesStore" --> NSTORE
    TR --> ORC
    RS --> RESM
    IDX --> ORC
    CLI1 --> ASMROOT
    REPL --> ASMROOT
    CLI1 -- "细粒度 options → runToolLoop" --> ORC
    REPL -- "细粒度 options → runToolLoop" --> ORC
    CLI1 -. "createBuiltinNotesTools" .-> NTOOL
    REPL -. "createBuiltinNotesTools" .-> NTOOL
    MCPB -- "MCP 代理 / 技能工具" --> CLI1
    MCPB --> REPL
    FGB --> CLI1
    FGB --> REPL
    POL -. 宿主责任 .-> EX
```

### 要点

- **纯 ESM、零 npm 依赖**：只 import `node:` 内置模块 + 相对路径；编排核心集中在一个 `orchestrator.js`（行数不写死，用 `wc -l` 现查），周边模块按职责切小文件，依赖单向指向（compact/reflection/store/tools 不反向依赖 loop）
- **编排核心（`src/loop/`）是心脏**：主循环、provider 调用、检查点执行、预算、终态、恢复、错误记账全部在这里被组装；`src/reflection/` 与 `src/compact/` 是由 loop 驱动的“决策/变换”模块、只被 loop 调用——governor/judge 提示构造是纯函数，fold-llm/wrapup 可调用注入的 summarizer/evaluator（外部调用，绝不硬编码）
- **消息层是唯一适配点**：内部只有一套 CanonicalMessage/Block；OpenAI 兼容的转换 + 流式聚合在 `src/messages/` + `src/providers/`，别的协议由宿主自带 provider 对象、在库外转换，新增协议只需加一对适配器
- **CLI 不是产品**：`bin/` 是校验器/调试器（chat 单发 + repl 交互 + MCP/技能/交付物判据实现），真正验收面是外部 erix-bench 无头 harness；CLI 的 archive/输出捕获行为不属于库契约
- **`erix-agent/tools` 是可选子路径**：工具注册表、文件工具、笔记工具、技能 loader、以及派生工具（`createDelegateTool` + roster/capacity/notify 簿记）。旧的工具 provider（static/json-file/composite）已随 0.31 bundle 退役、不再是发布面（`src/tools/index.js` 不导出）——宿主可按需取用，不是隐式安装进 runToolLoop 的工具集。issue #36 退役的是**面向模型的历史检索对**（`recall` / `bounded-recall`）；后来加的账本回忆层（`src/tools/recall.js` → `recall_read` / `recall_ask`，issue #896）是另一回事，还活着。

---

## 图 3 · 端到端时序（一次 runToolLoop 调用之后发生什么）

```mermaid
sequenceDiagram
    autonumber
    actor H as 宿主（Host）
    participant L as runToolLoop<br/>（orchestrator）
    participant P as Provider<br/>（OpenAI 兼容）
    participant M as LLM API
    participant T as executeTool<br/>（宿主实现）
    participant S as TranscriptStore
    participant J as Judge<br/>（可选治理）

    rect rgb(240, 244, 255)
    Note over H,L: 阶段 0 —— 组装校验（一次，失败即抛 TypeError）
    H->>L: runToolLoop({provider, executeTool, store, modelConfig, ...})
    L->>L: 选项白名单校验（含近似名提示）+ AssemblyPort 方法断言
    Note over L: config.run.outputHygiene 能力检查<br/>（显式 true 但能力缺失 = 抛错，不静默承诺）
    end

    rect rgb(240, 255, 240)
    Note over L,S: 阶段 1 —— 恢复（仅 config.run.resume=true）
    L->>S: load(runId) + loadRunState + listRecoveryRows
    S-->>L: 消息 / pending tool_use / 运行状态
    Note over L: 按原序重放 pending 工具调用<br/>（副作用幂等由宿主保证）
    end

    rect rgb(255, 250, 235)
    Note over L,M: 阶段 2 —— 轮循环（每轮）
    L->>L: compactBeforeRound（塑形管道，见机制 1）
    L->>P: chat / chatStream（规范消息 + 工具 schema + 采样参数）
    P->>M: HTTPS + SSE
    M-->>P: 流式块（delta / reasoning / tool_call）
    P-->>L: ChatResponse（Block[] + stopReason + usage）
    alt stopReason = tool_use
        L->>J: 每 judgeIntervalRound（默认 10）次真实工具执行 → 透明审计下一次调用
        J-->>L: done:false 拦截并回审计结果 / off_track 加方向提示 / 放行
        L->>S: （执行前不写盘——持久化只发生在 executeTool 之后）
        L->>T: executeTool({id, name, input, context, signal})
        T-->>L: tool_result（大输出归档为 stub，模型只见摘要）
        L->>S: appendRecoveryRow（tool-executed）+ appendRound（幂等去重）
    else stopReason = end_turn
        L->>L: wrapup JSON 解析（done:true → 收尾；false → 注入继续）
        L->>J: round judge 评估 end_turn（独立或共享 provider）
        J-->>L: done:true + confidence≥0.7 → judge_done<br/>否则注入纠偏消息续跑
    end
    L->>L: governor 确定性裁决（停滞 / 无工具 streak / 时限 / 扩预算）
    Note over L,J: nearLimit（轮数 ≥ 80% effectiveMaxRounds）+ judge extend/plan<br/>→ decideWithEvaluation → effectiveMaxRounds += extensionStep，<br/>plan 注入为 continuation（round 与 intercept 路径同效；off_track → extend+redirect）
    end

    rect rgb(255, 240, 240)
    Note over H,L: 阶段 3 —— 终止与终稿核验
    L->>L: 交付物闸门：声明的判据 vs run 事实<br/>（fileWrites / execWriteCount / cwd）
    L-->>H: verified / unverified（deliverables_failed）/ skipped（no_checks）
    Note over L: 每条判据的超时上限 deliverablesTimeoutMs；<br/>judge_done / 预算类停机上只补一轮
    end

    rect rgb(245, 240, 255)
    Note over H,S: 阶段 4 —— 结果与事件流
    L-->>H: result{finalText, termination, verification, usage, compactionStats}
    L-->>H: 全程事件 onRound / onDelta / onToolCall / onUsage / onJudge / onEvent
    Note over S: 档案完整：每消息一行 + 仅元数据的轮行 + 恢复行<br/>+ events 侧车（账本重算不出的 run-state 事实）<br/>——宿主可对账、回放、审计
    end
```

### 要点

- **阶段 0 是 fail-fast 契约**：未知选项（含拼写近似提示）、缺*必需* store 方法（`appendRound`、`load`、`appendEvent`、`loadEvents`、`appendMessage`、`loadMessages`）、策略键非法全部在调 provider 之前抛错——宿主集成错误不可能拖到运行期才炸。缺*可选* capability（恢复行 / folds）不抛错：引擎对每个缺失方法只发一条 `persistence_capability_degraded` 事件（`{type, runId, method, detail}`），run 照常执行（issue #78）
- **阶段 2 的工具路径带 judge 审计**：拦截 judge 只拦“写路径”（readFile/tree/glob/note_read/note_list 只读工具豁免）；执行前不再有 checkpoint 写盘——executeTool 之后落一条 `tool-executed` 恢复行作执行证据，尚未提交进账本的结果标记 `executed_uncommitted` 但保留
- **max_tokens 截断在同轮内续写**：reasoning 模型推理过长触发截断时最多续 3 次（这是**引擎内部默认**：`src/loop/orchestrator.js` 里的 `maxTokenContinuations = 3`；issue #229 已把 `config.run.maxTokenContinuations` 这个宿主旋钮摘掉），续写前若已超预算先压缩——不会把预算耗死在截断循环（issue #11）
- **阶段 3 只有 `verified` 能当"已核验"用**：`skipped` 与 `unverified` 都要求宿主自行处理（issue #1338 连同它所描述的 guard 一起删掉了 `error` 状态）
- **阶段 4 的 result.transcript 只是内存快照**：权威档案在 `TranscriptStore`；两者刻意分离，宿主可换 DB 后端（实现六个必需方法 + 需要的可选 capability 即可，见 ADR-002、issue #78）

---

## 机制解析 1 · 上下文塑形管道（compaction ladder）

> 心智模型：**TTL 管“单结果生命周期”，整轮策略管“预算超限应急”**。TTL
> 不改变规范消息、不写档案；整轮折叠才改变下一次请求的模型视图，并把被折原文作为其自身的
> `messages` 行留在档案里（issue #1281 起不再把 `foldedPayload` 副本写进轮记录；账本仍存原文）。声明集中在
> `src/compact/pipeline.js`，是**五个**稳定统计键——`ttl`、`slidingWindow`、`foldStatistical`、`foldLlm`、`enforceSize`——其中只有 `ttl` 与 `foldLlm` 还会运行（issue #1289 / 261201-07 把另两个退役成「只剩键、后面没有东西」，`enforceSize` 现在只给 fold-llm 摘要定尺寸）；本文描述的是该声明驱动的运行时行为。

```mermaid
flowchart TD
    subgraph reg["src/compact/pipeline.js —— 五个统计键（声明）"]
        REG["① ttl → ② slidingWindow（已退役）→ ③ foldStatistical（已退役）→ ④ foldLlm → ⑤ enforceSize<br/>issue 261201-07 起没有策略后的兜底 · 逐层 compactionStats"]
    end
    REG -. "orchestrator 按注册表顺序逐层调度" .-> A
    A["compactBeforeRound：<br/>策略主动触发或预算超限?"] --> B{"需要整轮链?"}
    B -- 否 --> CC{"config.tuning.cacheCapable 且<br/>未显式指定 config.folding.toolResultTtl?"}
    B -- 是 --> C["④ foldLlm——唯一的整轮策略<br/>（只接受策略对象，#261127-12）"]
    C --> F{"本地估算或 API 投影仍超预算?"}
    F -- 否 --> CC
    F -- 是 --> G["拆最新一轮<br/>splitRoundForBudget（预算阶段，不是一个层）"]
    G --> H{"仍超预算?"}
    H -- 否 --> CC
    H -- 是 --> I["原样发出 → provider 报 context_window_exceeded<br/>（安全截断随 261201-07 删除）"]
    I --> CC
    CC -- 是 --> T0["① 该请求 TTL 默认 = 0<br/>（整轮折叠不受影响）"]
    CC -- 否 --> J["① TTL：单个 tool_result<br/>只构造请求视图"]
    T0 --> Z["发送请求副本"]
    J --> Z
    Z --> ADAPT["usage 对账<br/>OpenAI cached_tokens → usage.cacheRead"]
```

### 注册表键（顺序、触发、粒度与产物）

注册表的顺序是稳定的心智模型（TTL 是包住 provider 调用的外层请求机制），但它**不是**六道折叠的链子。
issue 261201-07 之后根本没有「策略之后的兜底」：`slidingWindow` 与 `foldStatistical` 都不再触发
（它们的 id 只为 `compactionStats.layers` 保形而留），`enforceSize` 只在 `foldLlm` 内部触发；
折叠之后仍可能执行的只有「拆最新一轮」——那属于预算阶段，不是它自己的一个层。

- **`config.tuning.cacheCapable` 只改 TTL 默认值**（`resolvedToolResultTtl`（`src/loop/orchestrator.js`））：`config.tuning.cacheCapable: true`
  且未显式指定 `config.folding.toolResultTtl` 时，该请求 TTL 解析为 0（单结果折叠关闭，保住
  provider 前缀缓存）；显式 `config.folding.toolResultTtl` 始终优先；整轮折叠策略完全不受影响——
  不是“删除 whole-round compaction”。
- **不打缓存断点（issue #926）**：`config.input.cacheStablePrefix` 与 `cacheBoundary` 标记一并退役——
  它们本来只为产出 Anthropic 的 `cache_control` 标记。留下的只有对账：OpenAI `cached_tokens`
  → `usage.cacheRead`。

| 层（注册表顺序） | 触发条件 | 粒度 | 进入模型/档案的产物 |
|---|---|---|---|
| `ttl` | 每次 provider attempt；配置允许且结果估算 token 达到 `minTokens`：`currentRound - erixRound >= ttl` 时折为句柄，`age === ttl - 1` 时只追加预警。错误结果、`note_`/`todo_`、缺少轮号的旧结果保守不折。其 `triggered` 只统计实际折叠的 `tool_result` 数量，不统计仅预警的请求 | 单个 `tool_result` | 仅请求视图中的 `【已折叠·TTL】`句柄，含工具/入参片段、估算 token、读取轮、取回提示；可附 `导航` digest 与 JSON `骨架`。临界前一轮只追加 TTL 预警。`ctx.messages`、round archive 保留全文 |
| `slidingWindow` | **退役键（issue 261201-07）：这里什么都不跑**——这个 id 只为 `compactionStats.layers` 保形而留 | — | 运行期什么都没有；没有策略映射到这一层，也没有策略后的预算兜底 |
| `foldStatistical` | **退役键（issue #1289）：这里什么都不跑**——折叠正文只由 LLM 写 | — | 运行期什么都没有；产品不再产出机械折叠（测试夹具仍以 `fold-statistical` 自报） |
| `foldLlm` | `config.folding.context.strategy` **以对象形态**要求压缩（名字形态已删除，issue #261127-12）；不配策略时拿到引擎内置的 `fold-llm`（provider 支撑的 summarizer，`src/compact/provider-summarizer.js`） | 整轮 | 注入的 summarizer 生成摘要；摘要先过 `enforceSize`，失败时是**终局错误**（`summarizer_failed`，issue #661），折不出正文则是 `fold_body_missing`（issue #1289）——两者都不降级为统计摘要；原文仍在消息账本 |
| `enforceSize` | 只在 `fold-llm` 内部做摘要尺寸强制——最终的消息级安全截断已随安全层删除（issue 261201-07） | 折叠摘要的字段 | 低优先级字段替换为 `[已修剪]`；没有消息级截断，`protectedMessage` / `protectedDowngraded` 已由 issue #898 退役 |

### 一轮请求的精确时序

1. `compactBeforeRound` 先在**原始规范消息**上估算 token；只要配置了策略，
   就会无条件调用 `config.folding.context.strategy.shouldCompact(...)`，即使没有预算。整轮折叠在
   该钩子返回真、或存在预算且本地估算/最近一次 API 输入超过预算时启动。
   未配置策略时跑的是引擎内置的 `fold-llm`（provider 支撑的 summarizer）——
   没有任何机械替身（issue #1289）。
2. 策略折叠完整轮次；system head 与第一条真实 user 消息留在正常路径上（`protectedMessage`
   这个开关已由 issue #898 退役）。它产出摘要/存根产物，并重算 token 估算。
3. 结果仍超过预算时，引擎拆最新一轮（`splitRoundForBudget`），且只有当最后一笔交易是一条可拆的
   纯文本消息时才拆；仍装不下就**什么都不截断**——请求原样发出，由 provider 报
   `context_window_exceeded`（issue 261201-07 删了 `safeTruncateMessages` 与预算兜底）。
4. 消息回写 `ctx.messages` 后刷新 run-state；随后 provider-runner 才按本轮 TTL
   配置构造请求副本，校验 tool_use/tool_result 配对，再发送给 provider。TTL
   只作用于这个副本，因此不会被 `foldedPayload` 或档案恢复语义混入。

### TTL digest 与导航记录的边界

两者都可能出现“原文长什么样”的文字，但职责不同，不能互相替代：

- **TTL digest** 是单个大 `tool_result` 的短期、请求级句柄：服务于模型在当前
  对话中识别“这是哪个工具结果、如何回到已有笔记”，不表示整轮已经归档，也不
  统计被折轮范围；请求结束后不单独持久化。
- **`navigationRecord`** 是整轮折叠的档案索引：从 `foldedPayload` 的 artifact
  元数据构造，记录轮范围、artifact locator/digest/status，并随 round record
  保存；服务于宿主审计、恢复和 note-first 取回，不复述 tool-result 正文。

### 产物、统计与恢复不变量

- `tool_use` 必须和匹配的 `tool_result` 保持协议配对；整轮策略以完整轮为单位，
  provider 调用前再次 `validateMessages`。
- 摘要只是模型视图；被折原文留在消息账本里（新轮记录不再带 `foldedPayload` 归档副本，issue #1281）。
  恢复仍先取在场笔记，再用 `note_list`/`note_read`，不猜测未记录且不可确定性重算的值。
- `compactionStats` 保留既有 `compacted`、`foldedRounds`、`tokensBefore`、
  `tokensAfter` 字段，并新增逐层（五个键）统一明细：

  ```js
  layers: {
    ttl: { triggered: 0, tokensSaved: 0 },
    slidingWindow: { triggered: 0, tokensSaved: 0 },
    foldStatistical: { triggered: 0, tokensSaved: 0 },
    foldLlm: { triggered: 0, tokensSaved: 0 },
    enforceSize: { triggered: 0, tokensSaved: 0 },
  }
  ```

  `triggered` 是该层实际产出/执行的次数；对 `ttl` 特别表示实际折叠的单个
  `tool_result` 数量，仅预警不计数。`tokensSaved` 是该层前后估算 token 的
  非负节省量。这些统计是有界保留而非无限
  历史：`normalizeCompactionStats` 保留最近 32 条；run-state 序列化超出大小
  上限时再缩至最近 8 条。每条统计同时挂在返回结果、当前 run-state、
  round archive 与 `onEvent({ type: "compaction" })` 事件上，便于
  宿主按层查询。

---

## 机制解析 2 · 检查点 / 续接（checkpoint & resume）

> 目标：进程被杀、provider 挂了、容器被回收之后，run 能从断点继续，且副作用不重复。

- **恢复行记录执行证据**（issue #769，取代已退役的 run snapshot / 旧「检查点」面）：`executeTool` 返回后向恢复行通道追加一条 `tool-executed` 行，于是在结果行落盘前崩溃也留有「这个 tool_use 执行过了」的证据；工具执行前后**没有** checkpoint 写盘，`sideEffect` 由「是否已执行」推导（`executed_uncommitted` vs `not_started`）
- **恢复 = 按原序重放 pending tool_use**：resume 加载账本（消息）+ run-state + 恢复行，把未完成的 pending 工具调用重新交给 `executeTool`，跳过恢复行已证明执行过的 `tool_use`。**引擎保证顺序与记账，不保证副作用幂等**——宿主必须让有副作用的 executeTool 实现幂等（契约明示，不是隐藏假设）
- **持久化两档语义**：配了 store 默认 `required`（只验必需 `appendRound`/`load`；可选 run-state / 恢复行 方法缺失 → 单条 `persistence_capability_degraded` 降级，不报错；已实现的方法写入走重试策略，耗尽 → `persistence_failed` 终止）；显式 `none` 则全旁路。存档写不进 = 明确终止，绝不"假装存档成功"继续跑
- **run-state 有界且确定性**：`run-state.js` 维护工具统计、折叠计数、预算提示等确定性状态（`RUN_STATE_MAX_CHARS` 上限），resume 时校验版本与形状，损坏则标记不可用而**不**静默沿用；`lowBudgetPrompted` 这类"本次预算"状态不跨 resume 继承

---

## 机制解析 3 · Judge 治理（round judge + 工具拦截 + governor）

> 目标：无头场景没人盯着，引擎要自己能发现"跑偏了/卡住了/该收尾了"——但治理只给**建议与纠偏**，越权决策不做。

- **round judge（end_turn 评估）**：模型说"做完了"不等于做完。独立（或共享）provider 用客观时间线（工具调用、文件足迹、L0 事实）评估终稿，`done:true` 且 `confidence ≥ 0.7` 才判 `judge_done`；否则注入纠偏消息续跑。解析失败/评估器错误**降级**到普通 governor，连续失败 3 次后停用 judge——治理故障永远不把 run 卡死
- **工具透明审计（intercept）**：每 `judgeIntervalRound` 次真实工具执行（默认 **10**；`config.run.reflection.judgeIntervalRound` 或 `ERIX_JUDGE_INTERVAL` 可覆盖——解析处在 `runToolLoop` 选项解析段，grep `judgeIntervalRound`），审计下一次调用：`done:false` 拦截原执行并把审计结果当 tool_result 还给模型（模型得到“为什么不该这么做”而不是静默失败）；`off_track` 不拦工具，只给下一轮上下文加方向提示。`env ERIX_NO_ROUND_JUDGE=1` 可独立关轮判
- **只读工具豁免**：readFile / tree / glob / note_read / note_list 被拦净收益为负（实测拦 readFile 反而漏缺陷）——审计对这类调用直接放行，写路径（exec/writeFile/mcp 等）维持拦截语义
- **governor 是确定性的**：纯函数、无副作用，输入信号（停滞 streak、无工具 streak、错误重复数、剩余时间、扩预算次数）输出续/停/收尾动作。硬预算到期前以"引导收尾"软着陆（注入 wrap-up 提示），而非硬杀
- **自适应预算**：越过 reflection 触发点（`nearLimit`，轮数 ≥ `effectiveMaxRounds` 的 80%）后 governor 进入扩轮考虑——真正扩轮需要 judge 裁决（`extend:true` + plan）：`effectiveMaxRounds += extensionStep`（`extensionStep` 默认 `Math.max(8, Math.floor(config.run.maxRounds * 0.5))`——默认 `config.run.maxRounds = 8` 时即 8——扩后封顶 `maxRoundsCap`），最多 `maxExtensions` 次——缺省 `maxExtensions` 就是 `maxRoundsCap` 能容纳的次数（issue #1219），硬顶是 cap 而不是次数——长任务不被初始轮数拍死，也不会无限膨胀
- **nearLimit 扩轮（round 与 intercept 路径共用）**：`nearLimit` 时携带 `extend`/`extendReason`/`plan` 的 judge 裁决进入 `governor.decideWithEvaluation`（`governor.js:158-203`）：`extend:true` → `effectiveMaxRounds += extensionStep`，plan 注入为 continuation user 消息；判 `off_track`（打转模式）→ `extend+redirect`（换思路）；`extend:false` → 收敛 nudge；超时守卫则只跑完剩余轮次不扩轮。不能扩轮时（额度用完或已到 cap），`nearLimit` **不再是停点**（issue #1219）：裁决落到 `decideRoundAction`，run 把剩余轮次跑完后以 `max_rounds_cap` / `truncated:true` 收口。intercept 审计在工具途中命中 nearLimit 时把决策回传，轮末走同一路径（`run-snapshot-executor` → `interceptJudgeDecision` → `decideWithEvaluation`）

---

## 机制解析 4 · 档案与小抄（转录即档案，note-first 取回）

```mermaid
flowchart TB
    subgraph run["run 运行期"]
        ORC2["orchestrator"]
        CPE2["run-snapshot-executor"]
        EXB["executeTool boundary<br/>（宿主工具边界）"]
        NASS["src/tools/notes.js<br/>createBuiltinNotesTools 装配器"]
    end

    subgraph archive["档案（每 run 一份）"]
        JSONL["<runId>.jsonl<br/>元数据轮行 + 每条消息一行<br/>(kind:\"message\", seq / partOf?)；load() 折回"]
        ST["run-state 由账本 +<br/><runId>.events.jsonl 事件行重算<br/>（<runId>.state.json 快照已删——#1261）"]
        CK["<runId>.recovery.jsonl<br/>tool-executed / tool-result-unledgered 恢复行<br/>（run snapshot 文件与 .partial.jsonl 槽已退役 RETIRED：不写不读）"]
    end

    subgraph surfaces["消费通道"]
        NOTES["NotesStore（src/store/notes.js）<br/>note_list → note_read（note-first）<br/>面向模型的 recall/bounded-recall 已退役（#36）；<br/>账本回忆层（#896）是另一回事"]
        HOST2["宿主直接读 store<br/>（DB 适配器后端）"]
    end

    ORC2 -- "appendRound（幂等去重）" --> JSONL
    ORC2 --> ST
    CPE2 --> CK
    CPE2 -- "大输出 → 只留「开头 + 桩」，全文不保留（#1266）" --> JSONL
    EXB -- "note_take / note_read / note_list / note_forget<br/>（无凭据拦截——#55）" --> NASS
    NASS -- "createBuiltinNotesTools().executeTool → NotesStore<br/>（同一 store 实例）" --> NOTES
    NASS -. "semanticStateProvider → run-state<br/>（注入 notes 目录，ADR-015）" .-> ORC2
    JSONL --> HOST2
```

### 要点

- **大输出不爆上下文**：`config.run.outputHygiene`（默认 limit = 宿主 `contextWindowTokens` 的 15%，夹在 [8192, 100000]；无窗口时才 4096）把超长 tool_result 收成「开头 `limit` 字符 + 引擎桩」，**全文不再持久化**（issue #1266 删了轮记录的 `toolOutputs` 归档；全文只在**进程内**的单轮聚合闸门字节缓冲里活到进程结束）；单轮合计还有聚合闸门（`aggregate-budget`）兜底——上下文不炸，代价是可取回性：要么用只读工具重算，要么调高 `outputHygiene.limit`
- **取回走 note-first（ADR-016 退休补充，issue #36）**：要点趁在场 `note_take` 外置；之后 `note_list → note_read` 取回。recall / bounded-recall 协议已退役——笔记是模型策划的高信号内容，优于对归档原文的模糊检索；未记录且无法确定性重算的值，正确动作是省略而非猜测（bench 实测：四 run 中 recall 2/0/6/0 次，笔记闭环 31 写/21 读完全替代）
- **档案仍可由宿主直接读**：round 记录 / 恢复行 完整落盘，宿主（DB 后端）可对账与审计——只是 issue #36 退役的是**面向模型的历史检索通道**；而后来的账本回忆层（`recall_read` / `recall_ask`，issue #896）是另一套确定性机制，仍然在线；而且 issue #1266 起，超限工具结果被丢掉那段尾部**谁也读不到**（账本里只有 head + 桩）
- **file store 是参考实现**：JSONL 每行一条记录、修复缺尾换行、隔离残缺尾部片段；约定**单写者**（每 runId 每进程一份），跨进程锁在契约之外——DB 后端（touwaka 等宿主）实现同一套契约即可替换（必需 `appendRound`/`load` + 可选 run-state / 恢复行 capability）

---

## 边界总表：引擎拥有 vs 宿主拥有

| 关切 | 引擎（本库） | 宿主（调用方） |
|---|---|---|
| 单任务生命周期 | start / run / stop / resume / 事件流 | 何时启动、启动哪个任务 |
| 模型 I/O | OpenAI 兼容 provider、超时分类、重试、规范消息转换 | 端点/模型/密钥配置（`modelConfig.resolve(slot)`）、配额与回退策略 |
| 工具 | `executeTool` 唯一执行入口、入参校验、结果归一 | 工具实现、权限策略、哪些操作需人工确认 |
| 安全 | 不执行任何策略（ADR-009）；executor 注册表代码持有，数据无法扩权 | 本地=信任域；沙箱/容器隔离由宿主做 |
| 上下文 | 预算、折叠、兜底截断 | 预算参数（contextWindow/maxOutputTokens）、策略选择 |
| 治理 | judge 建议、拦截、纠偏、governor 续停裁决 | 最终决策权与人工介入通道 |
| 档案 | TranscriptStore 协议 + 内存/文件参考实现 | 存储后端（DB/对象存储）、留存、审计流程 |
| 编排 | —（刻意不做） | 队列、仲裁、重试调度、收割、多角色（ADR-012） |

---

## 架构评审说明

> 以下是被追问最多的问题及简短回答；末条是**明示接受的取舍**。

| 问题 | 回答 |
|---|---|
| 为什么坚持零 npm 依赖？ | 宿主多是嵌入式/审计敏感场景（app_container、touwaka），依赖第三方框架 = 把供应链风险与版本churn转嫁给每个宿主。纯 ESM + `node:` 内置让"包含第三方框架churn"这条需求由引擎一次买断。代价是 SSE 解析、token 估算自己写——用契约测试锁住行为。 |
| 为什么内部要一套规范消息模型，而不是透传 wire 格式？ | wire 格式不是架构中心。规范 Block 层让 compaction/judge 只面向一种结构；新增协议 = 加一对适配器，不动引擎。`validateMessages` 在每次 provider 调用前断言协议不变量。 |
| 为什么用恢复行记录执行证据，而不是在工具前后各打一次 checkpoint？ | 旧的工具前后双 run snapshot 已退役（0.33.0）：执行前后没有 checkpoint 写盘。改为执行后追加一条 `tool-executed` 恢复行，恢复端仍能精确区分 `not_started`（安全重放）与 `executed_uncommitted`（不可盲目重放），把幂等责任边界划清。 |
| judge 拦截会不会拖慢/误拦正常工具调用？ | 审计有 30s 超时、错误/超时一律**降级为直接执行**（fail-open 执行、fail-closed 治理）；只读工具整类豁免；`off_track` 只提示不拦截。治理故障的路径永远回到"没有 judge 的普通循环"。 |
| LLM 生成的折叠摘要不可信怎么办？ | 三层防守：① 摘要在进上下文前过确定性 `enforceSize`（只做字段修剪——已没有消息级截断，issue 261201-07）；② 折叠预警提示趁内容在场时 `note_take` 记录要点，之后经 note_list/note_read 取回，未记录的值不声明；③ 被折原文在账本里始终可定位，于是 `recall_read` 能逐字读回（issue #896）——轮记录本身不再带 `foldedPayload` 副本（issue #1281）。摘要只损失“叙述”，不损失“事实”。 |
| resume 能保证副作用恰好一次吗？ | 不能，且契约明说：引擎保证顺序、记账与检查点语义；"执行了但没提交"的副作用是否重放，只有宿主知道（转账不能重放、读文件可以）。宿主须让 executeTool 幂等。把"恰好一次"包装成引擎能力是谎言，所以不做。 |
| TranscriptStore 支持多进程并发写吗？ | 不支持，契约即"每 runId 单写者单进程"。file store 只做尾部残缺隔离与幂等去重，不做跨进程锁。需要并发/共享存储的宿主走 DB 后端，用数据库自己的事务解决。 |
| 为什么引擎不做队列/重试调度/多角色编排？ | ADR-012：引擎边界止于单任务生命周期。吸收编排 = 把小运行时做成无头平台，零依赖与稳定契约都会被拖垮。宿主（touwaka/app_container）本来就有调度器。 |
| 模型配额、降级到备用模型，谁管？ | 宿主。引擎纪律（AGENTS.md §8）：模型名从不硬编码、不可用时**立即失败**、绝不静默回退——用户换模型通常是成本/配额原因，静默切回是背叛。 |
| compaction 会不会把上下文剪到任务做不完？ | 可能，所以配套：governor 检测“失忆应答”（模型说任务已完成但无工具足迹）并注入恢复提示；模型经 note_list/note_read 取回已记录要点，被折正文也仍可经账本回忆层（`recall_read`，issue #896）读到。引擎承认压缩有损，把“找回”做成 note-first 一等能力而不是假装无损。 |
| 安全模型一句话？ | 引擎不执行安全策略（ADR-009）。本地运行 = 授予本地信任域；嵌入/沙箱部署由宿主隔离。CLI 工具故意允许任意路径与 shell、无 allowlist、无确认提示——"要不要拦"是宿主策略，不在库里藏半个策略。 |
| 这份文档与 architecture.md 什么关系？ | `architecture.md` 是**接口契约**（逐字段、逐选项的规范）；本文是**架构图 + 设计动机**。两者互补。源码布局是**手工维护**的（AGENTS.md §2）：`README.md` 的 **Module map** 是一份**目录级概览**（一个区域一行，随增删区域的同一个 PR 更新），**不是**从目录生成的，也不得重新长成文件清单；本文图 2 画的是依赖形状（`src/loop/` 已目录化，含 aggregate-budget 等新模块）。 |
