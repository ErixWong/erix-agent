const layer = (definition) => Object.freeze({
  ...definition,
  strategyNames: Object.freeze([...(definition.strategyNames ?? [])]),
});

/**
 * The canonical compaction pipeline declaration.
 *
 * The registry order is the product mental model. Since issue 261201-07 there is **no**
 * post-strategy fallback any more: when the fold cannot reach the budget, the engine splits the
 * newest round (`splitRoundForBudget`, part of the budget phase rather than a layer of its own —
 * the ids below are the stable `compactionStats.layers` keys and must not churn) and otherwise
 * lets the request fail. `slidingWindow` stays in the list only as that stable stats key; nothing
 * runs there, and the `sliding-window` strategy name no longer maps to a layer. `enforceSize` only
 * sizes fold-llm summaries — the final message safety truncation was deleted with the safety layer.
 */
export const COMPACTION_PIPELINE = Object.freeze([
  layer({
    id: "ttl",
    order: 1,
    phase: "request",
    granularity: "single-result",
    trigger: "provider attempt with an eligible aged and large tool_result; triggered counts folded results, not warning-only views",
    output: "request-only TTL handle with digest/retrieval hint",
    strategyNames: [],
    shouldSchedule: ({ budgetRounds, effectiveMaxRounds, lowBudgetPrompted } = {}) => {
      const remaining = Number(effectiveMaxRounds) - Number(budgetRounds);
      return Number.isFinite(remaining)
        && Number(budgetRounds) < Number(effectiveMaxRounds)
        && remaining > 2
        && lowBudgetPrompted !== true;
    },
  }),
  layer({
    id: "slidingWindow",
    order: 2,
    phase: "budget",
    granularity: "whole-round",
    // issue 261201-07：机械滑动窗口策略与「折完仍超 ⇒ 再折一轮」的预算兜底都已删除。
    // 这个 id 只剩一个存在理由：它是 `compactionStats.layers` / `state.json` 里的**稳定键**，
    // 删了它等于改统计形状 ⇒ 保留并如实标 retired（运行时这里一次都不触发）。
    trigger: "retired since issue 261201-07: nothing runs here (the id is kept only as a stable compactionStats.layers key)",
    output: "nothing — no strategy maps to this layer, and there is no post-strategy budget fallback",
    strategyNames: [],
  }),
  layer({
    id: "foldStatistical",
    order: 3,
    phase: "budget",
    granularity: "whole-round",
    // issue #1289：机械折叠（`summarizeFoldedPayload` 那族）已从产品路径整个删除——策略侧与定稿处
    // 都不再产出机械替代物正文，折叠正文只由 LLM（`fold-llm`）写。与 `slidingWindow` 同一处置：
    // 这个 id 只剩一个存在理由——它是 `compactionStats.layers` / `state.json` 里的**稳定键**，
    // 删了它等于改统计形状 ⇒ 保留 id 并如实标 retired。`strategyNames` 保留 `fold-statistical`：
    // 确定性统计折叠作为测试夹具仍以该名自报，保留名字才能让历史 compactionStats 归因照旧可寻址
    //（产品运行时不再有任何东西跑到这一层）。
    trigger: "retired since issue #1289: no product strategy runs here (the deterministic mechanical fold text was removed; folding text is LLM-only)",
    output: "nothing at runtime — the mechanical fold family is no longer produced by the product; the id/name are kept only as a stable compactionStats.layers key",
    strategyNames: ["fold-statistical"],
  }),
  layer({
    id: "foldLlm",
    order: 4,
    phase: "budget",
    granularity: "whole-round",
    trigger: "configured fold-llm strategy requests compaction",
    output: "LLM summary bounded by enforce-size and foldedPayload",
    strategyNames: ["fold-llm"],
  }),
  layer({
    id: "enforceSize",
    order: 5,
    phase: "safety",
    granularity: "fields-and-messages",
    // issue 261201-07：「最后关头逐条裁消息」的安全截断（`safeTruncateMessages`）已删，
    // 裁完不进 `foldedPayload` 就是静默丢失。这里只剩 fold-llm 摘要的**字段尺寸**约束。
    trigger: "fold-llm summary sizing (the final message safety truncation was retired in issue 261201-07)",
    output: "deterministic field pruning for fold-llm summaries; no message-level truncation",
    strategyNames: [],
  }),
]);

export const COMPACTION_LAYER_IDS = Object.freeze(
  COMPACTION_PIPELINE.map(({ id }) => id),
);

const LAYERS_BY_ID = new Map(
  COMPACTION_PIPELINE.map((definition) => [definition.id, definition]),
);
const LAYERS_BY_STRATEGY = new Map(
  COMPACTION_PIPELINE
    .filter((definition) => definition.phase === "budget")
    .flatMap((definition) => (
      definition.strategyNames.map((name) => [name, definition])
    )),
);
const COMPACTION_FALLBACK_CHAIN = Object.freeze(
  COMPACTION_PIPELINE
    .filter((definition) => definition.fallback === true)
    .sort((left, right) => left.order - right.order),
);

export function getCompactionLayer(id) {
  return LAYERS_BY_ID.get(id);
}

export function getCompactionLayerForStrategy(strategy) {
  return LAYERS_BY_STRATEGY.get(strategy?.name);
}

export function getCompactionFallbackLayer(phase) {
  return COMPACTION_FALLBACK_CHAIN.find((definition) => definition.phase === phase);
}

export function getCompactionFallbackChain() {
  return COMPACTION_FALLBACK_CHAIN;
}

export function createEmptyCompactionLayers() {
  return Object.fromEntries(COMPACTION_LAYER_IDS.map((id) => [
    id,
    { triggered: 0, tokensSaved: 0 },
  ]));
}

export function observeCompactionLayer(
  layers,
  id,
  { triggered = 1, tokensBefore = 0, tokensAfter = 0 } = {},
) {
  const target = layers?.[id];
  if (!target) return layers;
  const count = Number.isSafeInteger(triggered) && triggered > 0 ? triggered : 0;
  const before = Number.isFinite(tokensBefore) ? tokensBefore : 0;
  const after = Number.isFinite(tokensAfter) ? tokensAfter : before;
  target.triggered += count;
  target.tokensSaved += Math.max(0, Math.floor(before - after));
  return layers;
}

/**
 * @param {{
 *   compacted?: boolean,
 *   foldedRounds?: number,
 *   tokensBefore?: number,
 *   tokensAfter?: number,
 *   budgetUnreachable?: "protected_message_exceeds_budget"|"cannot_fit",
 *   userTurnGuard?: string,
 *   userTurnGuardChannel?: string,
 *   layers?: Record<string, { triggered: number, tokensSaved: number }>,
 *   strategyName?: string,
 *   trigger?: string,
 *   foldSummary?: Record<string, any>,
 *   foldArchive?: { droppedMessages?: number, droppedBytes?: number, capBytes?: number, dedupedMessages?: number }
 * }} [input]
 * @returns {{
 *   compacted: boolean,
 *   foldedRounds: number,
 *   tokensBefore: number,
 *   tokensAfter: number,
 *   layers: Record<string, { triggered: number, tokensSaved: number }>,
 *   budgetUnreachable?: "protected_message_exceeds_budget"|"cannot_fit",
 *   userTurnGuard?: string,
 *   userTurnGuardChannel?: string,
 *   strategyName?: string,
 *   trigger?: string,
 *   foldSummary?: {
 *     source?: string,
 *     degradeKind?: string,
 *     degradeReason?: string,
 *     inputTruncated?: boolean,
 *     droppedMessages?: number,
 *     finishReason?: string,
 *     inputTokens?: number,
 *     outputTokens?: number,
 *     estimatedInputTokens?: number,
 *     inputMessages?: number,
 *     reused?: boolean,
 *     priorSummaryTruncated?: boolean,
 *     priorSummaryBytes?: number,
 *     droppedRounds?: number,
 *     attempts?: number,
 *     budgetExhausted?: boolean,
 *     board?: string,
 *     boardMissing?: string,
 *     boardRejected?: string,
 *   },
 *   foldArchive?: { droppedMessages: number, droppedBytes: number, capBytes?: number, dedupedMessages?: number }
 * }}
 *   `foldArchive`（issue #741）：归档夹断丢掉原文时的计数，**只在真丢了东西时出现**（口径同
 *   `foldSummary` 的「无事实不写键」；#898 退役了 `protectedMessage`，那份计数一并消失）。宿主侧契约见 docs/host-consumer-contract.md
 *   的 `compaction` 事件格。
 */
export function createCompactionStat({
  compacted = false,
  foldedRounds = 0,
  tokensBefore = 0,
  tokensAfter = tokensBefore,
  budgetUnreachable,
  // issue #292（additive）：请求视图 / 持久列表定稿处的 user 轮守卫生效时的动作
  // （"preserved_latest_user_turn" | "abandoned_fold"）与所在侧（chat/chatStream/persisted）。
  // 只在真的发生时才出现，既有宿主的读取形状不变（issue #898：`protectedDowngraded` 已随
  // `protectedMessage` 机制一起退役，这份计数不再存在）。
  userTurnGuard,
  userTurnGuardChannel,
  layers,
  // issue #464 A（additive）：本次折叠**实际执行**的策略名。调用方从策略实例取，
  // 因此写的是「真做了折叠的那个」（含引擎库层兜底），不是宿主配置项原文。
  strategyName,
  // issue #930（additive）：本次折叠是**被什么触发**的自由字符串。目前唯一的写入值是
  // `"context_window_exceeded"`（上游把上下文超窗回成 400、引擎强制压一发才有的），
  // 缺席 = 正常预算折叠。它是**留痕**字段：宿主必须能区分「被上游打回来才压」与
  // 「预算到了自己折」——静默自愈是不允许的。
  // 与 `strategyName` / `userTurnGuard` 同口径：**只在真取得到时才出现这个键**。
  trigger,
  // issue #469-④（additive）：
  // 折叠摘要这一发的**结果状态**——「为什么没拿到摘要」与
  // 「被裁过多少」。只存小字段：摘要正文本身走轮记录 
  // `foldedFacts`，不进这里（#460 尺蠖）。
  foldSummary,
  // issue #741（additive）：**归档夹断**丢掉的原文计数。`buildFoldedRecordArchive` 一直在算
  // `droppedMessages` / `droppedBytes`，但这两个数此前只躺在轮记录的 `foldedPayloadMeta` 里，
  // 既不进 `compaction` 事件也不进模型可见文本 ⇒ 「原文被丢了」这件事完整静默。
  // 同一个键同时走事件 / `compactionStats` / `state.json`（下面 `normalizeCompactionStats` 会重建它）。
  foldArchive,
} = {}) {
  const stat = {
    compacted: compacted === true,
    foldedRounds: Number.isSafeInteger(foldedRounds) && foldedRounds >= 0
      ? foldedRounds
      : 0,
    tokensBefore: Number.isFinite(tokensBefore) ? tokensBefore : 0,
    tokensAfter: Number.isFinite(tokensAfter) ? tokensAfter : tokensBefore,
    layers: {
      ...createEmptyCompactionLayers(),
      ...(layers ?? {}),
    },
  };
  if (
    budgetUnreachable === "protected_message_exceeds_budget"
    || budgetUnreachable === "cannot_fit"
  ) {
    Object.assign(stat, { budgetUnreachable });
  }
  if (typeof userTurnGuard === "string" && userTurnGuard !== "") {
    stat.userTurnGuard = userTurnGuard;
    if (typeof userTurnGuardChannel === "string" && userTurnGuardChannel !== "") {
      stat.userTurnGuardChannel = userTurnGuardChannel;
    }
  }
  // issue #464 A（additive）：与 userTurnGuard 同口径——**只在真取得到时才出现这个键**，
  // 未配置/取不到名字时 compactionStats 的读取形状与从前逐字一致（既有宿主零改动）。
  if (typeof trigger === "string" && trigger !== "") {
    stat.trigger = trigger;
  }
  if (typeof strategyName === "string" && strategyName !== "") {
    stat.strategyName = strategyName;
  }
  // issue #469-④（additive）：与 strategyName 
  // 同口径——**只在真取得到时才出现这个键**。
  // 真机 #469 三次折叠全降级而账上只有一个 `layers.enforceSize`，
  // 成本与原因双重隐身。
  if (foldSummary !== null && typeof foldSummary === "object") {
    // 只收**诊断信号**：`source`（llm/statistical/strategy）
    // 不算——它已在轮记录
    // `foldedFacts.source` 上，
    // 再进一份只会把既有精确断言洗脏（无事发生 ⇒ 无键）。
    const projected = {
      ...(typeof foldSummary.degradeKind === "string" && foldSummary.degradeKind !== ""
        ? { degradeKind: foldSummary.degradeKind }
        : {}),
      ...(typeof foldSummary.degradeReason === "string" && foldSummary.degradeReason !== ""
        ? { degradeReason: foldSummary.degradeReason }
        : {}),
      ...(foldSummary.inputTruncated === true ? { inputTruncated: true } : {}),
      ...(Number.isSafeInteger(foldSummary.droppedMessages) && foldSummary.droppedMessages > 0
        ? { droppedMessages: foldSummary.droppedMessages }
        : {}),
      ...(typeof foldSummary.finishReason === "string" && foldSummary.finishReason !== ""
        ? { finishReason: foldSummary.finishReason }
        : {}),
      ...(Number.isSafeInteger(foldSummary.inputTokens) && foldSummary.inputTokens > 0
        ? { inputTokens: foldSummary.inputTokens }
        : {}),
      ...(Number.isSafeInteger(foldSummary.outputTokens) && foldSummary.outputTokens > 0
        ? { outputTokens: foldSummary.outputTokens }
        : {}),
      ...(foldSummary.reused === true ? { reused: true } : {}),
      // issue #1176(b)：白板三态（互斥，与 `fold-llm#decideBoard` 同口径）——此前未投影，
      // `compactionStats[].foldSummary` 看不见本折的白板决策（策略折与拆轮都一样）。
      // `board` 含显式清空的空串 ⇒ 只判类型不判非空；三态只写在场的那一个。
      ...(typeof foldSummary.board === "string"
        ? { board: foldSummary.board }
        : typeof foldSummary.boardRejected === "string" && foldSummary.boardRejected !== ""
          ? { boardRejected: foldSummary.boardRejected }
          : typeof foldSummary.boardMissing === "string" && foldSummary.boardMissing !== ""
            ? { boardMissing: foldSummary.boardMissing }
            : {}),
      // issue #469-③（宿主裁决 2026-10-26）：续写基底被截过要说，
      // 否则「脉络断了」与「本来就没有上一份」在账上分不开。
      ...(foldSummary.priorSummaryTruncated === true ? { priorSummaryTruncated: true } : {}),
    // issue #469（裁决 A）：基底从哪来——`"ledger"` = resume 后从账本播的，`"in-run"` = 本 run 攒的。
    // 口径同「无事实不写键」：没基底（`fold-llm` 不写这个键）就整条不出现。
    ...(foldSummary.priorSummaryOrigin === "ledger" || foldSummary.priorSummaryOrigin === "in-run"
      ? { priorSummaryOrigin: foldSummary.priorSummaryOrigin }
      : {}),
      ...(Number.isSafeInteger(foldSummary.priorSummaryBytes) && foldSummary.priorSummaryBytes > 0
        ? { priorSummaryBytes: foldSummary.priorSummaryBytes }
        : {}),
      // 按**整轮**裁掉的轮数（裁决 ③ 的字节帽）与「这一发试了几次 / 是不是没时间试」。
      ...(Number.isSafeInteger(foldSummary.droppedRounds) && foldSummary.droppedRounds > 0
        ? { droppedRounds: foldSummary.droppedRounds }
        : {}),
      ...(Number.isSafeInteger(foldSummary.attempts) && foldSummary.attempts > 1
        ? { attempts: foldSummary.attempts }
        : {}),
      ...(foldSummary.budgetExhausted === true ? { budgetExhausted: true } : {}),
    };
    if (Object.keys(projected).length > 0) stat.foldSummary = projected;
  }
  // issue #741：归档丢弃量（additive，**只在真丢了东西时出现这个键**，口径同 `foldSummary`）。
  // 不投影 `messages`/`bytes`：那两个是归档本体尺寸，`foldedPayloadMeta` 已有完整一份。
  // `Number.isSafeInteger()` 不帮 `foldArchive?.x` 缩型（`number | undefined` 仍带 undefined，TS18048），
  // 所以把一个子判定收下来：返回值自己就是 `number`，语义与原式逐字相同。
  const positiveCount = (/** @type {unknown} */ value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
  const droppedMessages = positiveCount(foldArchive?.droppedMessages);
  const droppedBytes = positiveCount(foldArchive?.droppedBytes);
  if (droppedMessages > 0 || droppedBytes > 0) {
    // **真丢了原文**才有这个键（同 `protectedDowngraded` / `foldSummary` 口径）：没丢就不许出现，
    // 否则每次折叠都挂一个 `{capBytes: 262144}` 的常数键，把既有精确断言洗脏。
    // 用 `Object.assign` 而不是 `stat.foldArchive = …`：前者不拿局部字面量类型去要求一个它看不见的键
    // （同本文件既有的 additive 键写法，运行时行为逐字相同）。
    Object.assign(stat, {
      foldArchive: {
        droppedMessages,
        droppedBytes,
        ...(Number.isSafeInteger(foldArchive?.capBytes) && (foldArchive?.capBytes ?? 0) > 0
          ? { capBytes: foldArchive?.capBytes }
          : {}),
        ...(Number.isSafeInteger(foldArchive?.dedupedMessages) && (foldArchive?.dedupedMessages ?? 0) > 0
          ? { dedupedMessages: foldArchive?.dedupedMessages }
          : {}),
      },
    });
  }
  return stat;
}

/**
 * `state.json` 里 `deterministic.compactionStats` 的窗口条数（issue #315）。
 * 32 是 state 文件体积的既有约束，不许调大或取消（换掉它等于换权衡）。
 * `createDeterministicRunState`（`src/run-state.js`）用**同一个常量**把窗口大小写进
 * `deterministic.compactionStatsWindow.limit`，读侧不必读源码就知道手里这份是不是全量。
 */
export const COMPACTION_STATS_STATE_LIMIT = 32;

export function normalizeCompactionStats(value, limit = COMPACTION_STATS_STATE_LIMIT) {
  const entries = Array.isArray(value) ? value.slice(-limit) : [];
  return entries.map((entry) => createCompactionStat({
    compacted: entry?.compacted,
    foldedRounds: entry?.foldedRounds,
    tokensBefore: entry?.tokensBefore,
    tokensAfter: entry?.tokensAfter,
    budgetUnreachable: entry?.budgetUnreachable,
    userTurnGuard: entry?.userTurnGuard,
    userTurnGuardChannel: entry?.userTurnGuardChannel,
    // issue #464 A：`strategyName` 同样要过这道重建——runState / `state.json` 里那份是从上一份
    // 归一化副本再推导的，不在此列就会丢键，于是「事件里有、state 里没」与契约声称相反。
    strategyName: entry?.strategyName,
    // issue #930：`trigger` 也要过这道重建，否则 `state.json` 重读后留痕就丢了
    // （与 #464 A 对 `strategyName` 的理由同一条）。
    trigger: entry?.trigger,
    // issue #741：`foldArchive` 同样要过这道重建，否则「`compaction` 事件里有、`state.json` 里没」。
    foldArchive: entry?.foldArchive,
    // issue #469-④：同样要过这道重建，否则「`compaction` 事件里有、
    // state 里没」。
    foldSummary: entry?.foldSummary,
    layers: Object.fromEntries(COMPACTION_LAYER_IDS.map((id) => {
      const layerStats = entry?.layers?.[id];
      return [id, {
        triggered: Number.isSafeInteger(layerStats?.triggered) && layerStats.triggered >= 0
          ? layerStats.triggered
          : 0,
        tokensSaved: Number.isFinite(layerStats?.tokensSaved) && layerStats.tokensSaved >= 0
          ? Math.floor(layerStats.tokensSaved)
          : 0,
      }];
    })),
  }));
}
