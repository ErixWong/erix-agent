/**
 * Shared boundary validators for the assembly port and the fine-grained
 * loop options. Both entry shapes (createAssemblyPort/assemblyPortOptions
 * and runToolLoop with fine-grained options) must report the same missing
 * capability descriptions, so the checks live here as the single source.
 *
 * Internal module: zero runtime dependencies, pure ESM, not re-exported
 * from the public entry point (src/index.js).
 */

import { KitError } from "./providers/errors.js";

export const MODEL_CONFIG_RESOLVER_HINT =
  "modelConfig must expose resolve(slot); wrap plain config with createModelConfigResolver(...)";

/**
 * issue #469：四个折叠摘要上限的键名（装配期校验 + 装配期透传的**同一份**真相）。
 *
 * @type {string[]}
 */
export const FOLD_SUMMARIZER_CAP_NAMES = [
  "summarizerTimeoutMs",
  "summarizerBudgetMs",
  "maxSummarizerInputBytes",
  "maxPriorSummaryBytes",
  // issue #493（下游 fde-station 反馈）：它偏偏是唯一没开的那个 —— 直连路径静默无效、
  // 装配口反倒报错，于是「摘要该写多长」在两条入口上各有各的答案。
  "maxSummaryTokens",
];

/**
 * The required TranscriptStore surface (issue #78, widened by issue #1261
 * store v2 phase 2-d, and again by issue #1270 store v2 phase 3-a-1): the
 * transcript append/load pair, **the events channel**, and **the messages
 * channel** (`appendMessage` / `loadMessages`). Once the `.state.json` snapshot
 * channel is gone, `appendEvent` / `loadEvents` are the only durable home of
 * the facts the ledger cannot recompute (the board, todo, the semantic slot,
 * the two one-shot quotas and the two fold-channel degradations). The messages
 * channel (design §12.1) is the durable home of the per-message rows
 * (`round, seq, role, origin, message, extId?, ts`); like the events pair it is
 * required from 3-a-1 so a store that cannot carry it fails at assembly rather
 * than silently degrading — even though the engine does not write it yet.
 * A missing method is an assembly `TypeError` naming the method.
 */
export const TRANSCRIPT_STORE_METHODS = [
  "appendRound",
  "load",
  "appendEvent",
  "loadEvents",
  "appendMessage",
  "loadMessages",
];


/**
 * Provider capability check: a provider satisfies the boundary when it
 * exposes at least one of chat / chatStream.
 *
 * @param {object} provider
 * @returns {string[]} missing capability descriptions (empty when satisfied)
 */
export function validateProviderBoundary(provider) {
  if (!provider
    || (typeof provider.chat !== "function"
      && typeof provider.chatStream !== "function")) {
    return ["provider.chat or provider.chatStream"];
  }
  return [];
}

/**
 * ModelConfig resolver check. A plain config object is not accepted at the
 * boundary; the message carries the resolver hint.
 *
 * @param {object} modelConfig
 * @returns {string[]} missing capability descriptions (empty when satisfied)
 */
export function validateModelConfigResolver(modelConfig) {
  if (!modelConfig || typeof modelConfig.resolve !== "function") {
    return [`modelConfig.resolve (${MODEL_CONFIG_RESOLVER_HINT})`];
  }
  return [];
}

/**
 * TranscriptStore required-method check (issue #78, widened by issue #1261 and
 * again by issue #1270): `appendRound`, `load`, `appendEvent`, `loadEvents`,
 * `appendMessage` and `loadMessages` are required; a missing
 * method is a startup `TypeError`, not a degraded-capability diagnostic, since
 * the events channel is the only durable home of the facts the ledger cannot
 * recompute (and, since issue #1270, the messages channel owns the per-message
 * rows). Returns one `store.<method>` entry
 * per missing required method. Callers own the surrounding semantics
 * (optional vs required store, error prefix).
 *
 * @param {object} store
 * @returns {string[]} missing method descriptions (empty when required methods present)
 */
export function validateTranscriptStore(store) {
  return TRANSCRIPT_STORE_METHODS
    .filter((method) => typeof store?.[method] !== "function")
    .map((method) => `store.${method}`);
}

/**
 * Aggregated loop-startup capability check for runToolLoop. Preserves the
 * historical check order so the produced message stays byte-compatible:
 * provider boundary, executeTool, then modelConfig/session for the
 * fine-grained port shape (or an explicit modelConfig override on an
 * assembly port).
 *
 * **`session` here is presence only, never type (issue #552).** The type test this function used to
 * carry (`!session` / `typeof session !== "object"` / `Array.isArray(session)`) could not decide
 * anything: see the internal invariant at its former place. Only `session.id` — a member the
 * engine really reads (`SESSION_MEMBER_READ_POINTS`) — is reported as a missing capability, and
 * only when the container is present.
 *
 * @param {object} input
 * @param {object} input.provider
 * @param {Function} input.executeTool
 * @param {object} [input.modelConfig]
 * @param {object} [input.session]
 * @param {boolean} [input.fineGrainedPortShape]
 * @param {boolean} [input.hasExplicitModelConfigOverride]
 * @returns {string[]} missing capability descriptions (empty when satisfied)
 * @throws {TypeError} only on a broken internal invariant (a non-object `session` reaching this
 *   line), never for a host mistake — both entry routes refuse that shape in the semantic phase.
 */
export function collectLoopCapabilitiesMissing({
  provider,
  executeTool,
  modelConfig,
  session,
  fineGrainedPortShape = false,
  hasExplicitModelConfigOverride = false,
}) {
  const missing = [
    ...validateProviderBoundary(provider),
  ];
  if (typeof executeTool !== "function") missing.push("executeTool");
  if (fineGrainedPortShape) {
    missing.push(...validateModelConfigResolver(modelConfig));
    // #552 (#545 discipline): the three type sub-conditions that used to share the test below
    // (`!session` / `typeof session !== "object"` / `Array.isArray(session)`) could never be true.
    // Who can still reach them? **Nobody** — the six entry shapes are closed one by one, and
    // `test/loop-capabilities-invariant-552.test.js` walks all of them with `null`, a string, a
    // number and an array (`session must be an object (got …)`, never this gate):
    //   ① the assembly route never enters this branch at all (`fineGrainedPortShape` requires
    //      `assemblyPort === undefined`), and `createAssemblyPort` refuses a non-object `session`
    //      at construction, `via:"assembly"`;
    //   ② the direct route runs the semantic phase first (`assertSemanticOptionValues` inside
    //      `normalizeRunToolLoopOptions`) and `collectSessionContainerProblems` refuses the same
    //      shapes with the same sentence, `via:"direct"`;
    //   ③ every other producer of a merged option tree (translated `policy` leaves, the port's
    //      derived keys, `config.metadata.session`) is folded **before** that phase and answers to
    //      the same gate — no source lands in the merged tree unvalidated.
    // So by this line `session` is `undefined` or a non-array object, and all that is left to decide
    // is **presence** of `session.id` — the reachable half #551's `D2` pins.
    // The type test stays as an **internal invariant with teeth** instead of a capability report: a
    // future option source that skips its semantic gate must fail loudly here, not be reported as a
    // missing port method (a sentence about the host's port for a mistake the engine would be making).
    if (session !== undefined && (!session || typeof session !== "object" || Array.isArray(session))) {
      throw new TypeError(
        "internal invariant: the loop capability check received"
        + ` ${describeSessionValue(session)} as session, but both entry routes refuse that shape in`
        + " the semantic phase (issue #552). A new option source is bypassing its semantic gate.",
      );
    }
    if (session !== undefined && (typeof session.id !== "string" || session.id.length === 0)) {
      missing.push("session.id");
    }
  } else if (hasExplicitModelConfigOverride) {
    missing.push(...validateModelConfigResolver(modelConfig));
  }
  return missing;
}

/**
 * issue #469（宿主 2026-10-26 审计 + 裁决 B1）：四个折叠摘要上限的**装配期校验**。
 *
 * 为什么要在装配期校：这四个键以前只在工厂选项上生效，写进 `context` 里是
 * **静默无效**（`strategy-resolution.js` 只透传 `recoveryHint` / `stubFor`）——
 * 与 `#331` 那根「没人读的旋钮」同形状。现在它们真的被读，写错（`0` / 负数 / 小数 /
 * 字符串 / `null`）一律在这里 `TypeError`，不等到真发生折叠那一轮才发现。
 *
 * 名字有两层语义，**刻意不下沉成一个键**：
 *   · `summarizerTimeoutMs` —— provider 层**单发**超时（`createProviderSummarizer`）；
 *   · `summarizerBudgetMs` —— 策略层**整条步骤死线**（`fold-llm`：首发 + 超窗自愈共用）。
 *
 * @param {unknown} context
 * @returns {string[]} 问题列表（空 = 通过）
 */
export function validateFoldSummarizerCaps(context) {
  if (context === undefined || context === null || typeof context !== "object") return [];
  const problems = [];
  for (const key of FOLD_SUMMARIZER_CAP_NAMES) {
    const raw = /** @type {Record<string, unknown>} */ (context)[key];
    // 只有省略才退回默认；`null` / `0` / 字符串都是「给了但给错」。
    if (raw === undefined) continue;
    // 先窄化成 number 再比大小：`unknown <= 0` 在 `--checkJs` 下是 TS2365（棘轮只减不增）。
    const value = typeof raw === "number" ? raw : Number.NaN;
    if (!Number.isSafeInteger(value) || value <= 0) {
      problems.push(`${key} must be a positive integer`);
    }
  }
  // issue #1126：折叠摘要器提示词覆盖（`system` / `promptGuide` 两个可选非空字符串键，逐字使用）。
  // 与上面那一族同一口径：**只有省略才退回默认**；非纯对象 / 未知键 / 空串都错（fail-loud），
  // 但**合法的缺省值（两键都不给）不得报错**。文案与 `orchestrator.js` 直连路线那一段逐字相同
  // （#496：两条路线必须给同一句话）。
  const summarizerPrompt = context.summarizerPrompt;
  if (summarizerPrompt !== undefined) {
    const summarizerPromptProto = summarizerPrompt !== null && typeof summarizerPrompt === "object"
      ? Object.getPrototypeOf(summarizerPrompt)
      : undefined;
    if (summarizerPrompt === null || typeof summarizerPrompt !== "object"
      || Array.isArray(summarizerPrompt)
      || (summarizerPromptProto !== Object.prototype && summarizerPromptProto !== null)) {
      problems.push("config.folding.context.summarizerPrompt must be a plain object");
    } else {
      const summarizerPromptKeys = ["system", "promptGuide"];
      for (const key of Object.keys(summarizerPrompt)) {
        if (!summarizerPromptKeys.includes(key)) {
          problems.push(`config.folding.context.summarizerPrompt.${key} is not accepted (accepted: ${summarizerPromptKeys.join(", ")})`);
          continue;
        }
        const value = summarizerPrompt[key];
        if (typeof value !== "string" || value.trim() === "") {
          problems.push(`config.folding.context.summarizerPrompt.${key} must be a non-empty string`);
        }
      }
    }
  }
  return problems;
}

/**
 * issue #569：`context.foldAtRatio` —— 折叠可以**提前**到预算的一个比例。
 *
 * 它和 `FOLD_SUMMARIZER_CAP_NAMES` 那一族**不是**同类：那五个是摘要器自己的上限（正整数），
 * 这一个是**折叠触发判据**的系数（`0 < r <= 1` 的小数，默认 `1.0`）。所以它不并进那张表
 * （`contextOptionNameSelfCheck()` 只管摘要旋钮家族），但**必须在 `CONTEXT_OPTION_NAMES`
 * 白名单里**——#493 的现场就是「装配期校值认这个键、白名单不认 ⇒ 宿主给对了值反被
 * `context_unknown_option` 抛掉」。
 *
 * 校值口径（#493 / #469 同一条）：**只有省略才退回默认**。`null` / `"0.5"` / `NaN` /
 * `0` / `-1` / `1.5` 都是「给了但给错」⇒ 装配期 `TypeError` 并点名键名，不静默回落。
 *
 * @param {unknown} context
 * @returns {string[]} 问题列表（空 = 通过）
 */
export function validateContextFoldAtRatio(context) {
  if (context === undefined || context === null || typeof context !== "object") return [];
  const raw = /** @type {Record<string, unknown>} */ (context).foldAtRatio;
  if (raw === undefined) return [];
  // 先窄化成 number 再比大小：`unknown <= 0` 在 `--checkJs` 下是 TS2365（棘轮只减不增）。
  const value = typeof raw === "number" ? raw : Number.NaN;
  // `NaN` 落到 `Number.isFinite` 的假分支；`Infinity` / `-Infinity` 同理（后者也 `<= 0`）。
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    return ["context.foldAtRatio must be a number in (0, 1]"];
  }
  return [];
}

/**
 * issue 261201-06：`context.keepRatio` —— 「折叠后**原始轮**最多占可用预算 B 的比例 k」（默认 0.5）。
 *
 * 与 `foldAtRatio` 同形（`0 < k <= 1`）但**抛法不同**：非法值（≤ 0 / > 1 / NaN / 非有限 / 非数字）
 * 直接抛 `KitError(invalid_keep_ratio)`，**不静默夹紧、不回落默认**（谁给参数谁负责）。
 * 只有**缺席**才退回 `DEFAULT_KEEP_RATIO`（策略层的 `keepRatio ?? DEFAULT`）。
 *
 * @param {unknown} context
 * @returns {void}
 */
export function validateContextKeepRatio(context) {
  if (context === undefined || context === null || typeof context !== "object") return;
  const raw = /** @type {Record<string, unknown>} */ (context).keepRatio;
  if (raw === undefined) return;
  const value = typeof raw === "number" ? raw : Number.NaN;
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    throw new KitError(
      "invalid_keep_ratio",
      `config.folding.context.keepRatio must be a finite number in (0, 1] (received: ${JSON.stringify(raw)})`,
      { retryable: false },
    );
  }
}

/**
 * fix-261201-02 / 261202-08：`context` 上回忆子调用旋钮的**正整数校值族**（五个）：
 * `recallTimeoutMs` / `recallContextWindowTokens` / `recallSubagentMaxToolCalls` /
 * `recallSubagentBudgetTokens` / `recallSliceTokens`。
 *
 * 口径与 `validateFoldSummarizerCaps` 逐字一致：
 * **只有省略才退回默认**；`null` / `"4096"` / `0` / `-1` / `NaN` 都是「给了但给错」
 * ⇒ 装配期抛并点名键名。
 *
 * #1052 复审①：这份名单与接线现在对得上（`orchestrator.js` 的 `baseToolContext` 逐个条件展开
 * 注入）；行为级接线判据在 `test/loop/recall-wiring-261202.test.js`（`#1052-①` 四格）。
 *
 * @param {unknown} context
 * @returns {string[]} 问题列表（空 = 通过）
 */
const RECALL_KNOB_NAMES = [
  "recallTimeoutMs",
  "recallContextWindowTokens",
  // issue #1025 / 261202-08（subagent + grep）：三个宿主旋钮（#1052 复审①已确认与接线同步）。
  // `recallProtocol` 是**字符串**（"pointers" / "subagent"），不进这份正整数校值名单（会被误判），
  // 只进 `CONTEXT_OPTION_NAMES` 白名单——与其他「字符串模式选择器」同一处理方式。
  // `recallScanOnly`（261202-13 测量开关）**两份名单都不进**：不许宿主在配置面上误开。
  "recallSubagentMaxToolCalls",
  "recallSubagentBudgetTokens",
  "recallSliceTokens",
];

/** `recallProtocol` 的封闭枚举（#1052 复审：此前只白名单、不校验值）。 */
const RECALL_PROTOCOLS = new Set(["pointers", "subagent"]);

/**
 * `context.recallProtocol` 的枚举校值（#1052 终验补）。
 *
 * 口径同本文件其它旋钮：**只有省略才退回缺省（subagent）**；给了但不在枚举里 ⇒
 * 装配期抛并点名键名。**不许**把 `"rolling"` 这类退役名字静默当缺省处理——
 * 那正是 261202 两轮测量作废的原因（引擎不报错、静默退回旧路径）。
 *
 * @param {unknown} context
 * @returns {string[]} 问题列表（空 = 通过）
 */
export function validateContextRecallProtocol(context) {
  if (context === undefined || context === null || typeof context !== "object") return [];
  const raw = /** @type {Record<string, unknown>} */ (context).recallProtocol;
  if (raw === undefined) return [];
  if (typeof raw !== "string" || !RECALL_PROTOCOLS.has(raw)) {
    return [`recallProtocol must be one of: pointers, subagent`];
  }
  return [];
}

export function validateContextRecallKnobs(context) {
  if (context === undefined || context === null || typeof context !== "object") return [];
  const problems = [];
  for (const key of RECALL_KNOB_NAMES) {
    const raw = /** @type {Record<string, unknown>} */ (context)[key];
    if (raw === undefined) continue;
    const value = typeof raw === "number" ? raw : Number.NaN;
    if (!Number.isSafeInteger(value) || value <= 0) {
      problems.push(`${key} must be a positive integer`);
    }
  }
  return problems;
}

/**
 * `context` 上被引擎**真的读过**的子键全集（装配期未知键检查用）。
 *
 * 口径：宁可多放（多列一个不存在的键只少报一次错），不可少列——少列一个就是把
 * 宿主合法配置打成 `TypeError`。来源：`orchestrator.js` 对 `compactionContext.*` /
 * `context.*` 的全部读取点 + `compactOptions` 透传名单 + 四个新旋钮。
 *
 * **退役（issue #499）**：`onFoldSummary` 曾在这份名单里，但引擎**从不从 `context` 读它**
 * （真实投递点是顶层 `onFoldSummary` / 装配口 `policy.onFoldSummary`）⇒ 它在名单里只买到
 * 「配了、不生效、连 `context_unknown_option` 事件都没有」的三重静默，比未知键更糟。
 * 现在按处置 2 退役：从名单移除 ⇒ 它落**宿主元数据**分支（装配口报一条事件、直连静默放行、
 * 都不抛——抛是破坏，它与已知旋钮名的编辑距离 > 2，不属于 #493 的旋钮家族）。
 * 红线：退役只动 `context.` 侧；顶层 `onFoldSummary` 仍是活选项（`RUN_TOOL_LOOP_OPTION_NAMES`
 * 里那一个不许动，它有自己的投递路径与次数断言）。
 *
 * **退役（issue #510 / #498 S4b）**：`channel` 曾在这份名单里，而引擎**从不从 `context` 读它**
 * （`orchestrator.js` 里那个 `context?.channel` 是**观察者错账户**的第二参，与 `context` 选项
 * 无关；`persistence_error` 事件上的 `channel` 是引擎自己算的，也不是读这个键）⇒ 它就是
 * 「配了、不生效、连事件都没有」的静默键，比未知键更糟。与 `onFoldSummary` 同一处置：从名单移除
 * ⇒ 落**宿主元数据**分支（装配口报一条 `context_unknown_option`、直连静默放行、都不抛）。
 *
 * @type {string[]}
 */

export const CONTEXT_OPTION_NAMES = [
  "budgetTokens",
  "strategy",
  "keepRounds",
  // issue 261201-06：折叠后原始轮占可用预算的比例 `k`（0 < k ≤ 1，默认 0.5）。白名单不收 ⇒
  // 宿主给对了值会被装配口判「未知 context 子键」（#493 形状）；校值在 `validateContextKeepRatio`。
  "keepRatio",
  "stripHistoricalImages",
  "stubFor",
  "recoveryHint",
  "task",
  "summaryRole",
  "onBeforeFold",
  "onAfterFold",
  // `onFoldSummary` 不在这里：issue #499 退役（见函数头注释）。它只是**看起来**该在这里——
  // 引擎从不从 `context` 读这个键，留在白名单里等于给它发一张「合法」的假证明。
  // `protectedMessage` 也不在这里：issue #898 退役整条「不可折叠」机制（遗忘是常态，
  // 召回才是配套手段：`recall_read` 已从账本逐字取回被折原文）。传它 ⇒ 落宿主元数据分支
  // （装配口一条 `context_unknown_option`、直连静默放行），不再有任何读取点。
  "maxFoldedPayloadBytes",
  "maxFoldedFactsBytes",
  // issue #493（下游 fde-station 反馈）：这五个键引擎自己在 `budget.js` 里读
  // （`context.toolContext` / `.expert` / `.user` / `.session` / `.requestId`），
  // 而契约第 21-22 行明说「宿主私有元数据放 `toolContext` 或 `context`」——
  // 漏列它们就是「把宿主合法配置打成 TypeError」，白名单少列一个都算事故。
  "toolContext",
  "expert",
  "user",
  "session",
  "requestId",
  // issue #469：四个新旋钮（两层语义见 `validateFoldSummarizerCaps`）。
  "summarizerTimeoutMs",
  // issue #1126：折叠摘要器提示词覆盖（两个可选非空字符串键 `system` / `promptGuide`，逐字使用；
  // 缺省不传 ⇒ 摘要请求逐字不变）。白名单不收 ⇒ 宿主给对了值会被判「未知 context 子键」（#493 形状）；
  // 校值在 `validateFoldSummarizerCaps`。
  "summarizerPrompt",
  "summarizerBudgetMs",
  "maxSummarizerInputBytes",
  "maxPriorSummaryBytes",
  // issue #569：折叠提前到预算比例的系数（默认 1.0）。它不在 `FOLD_SUMMARIZER_CAP_NAMES` 里
  // （那是摘要器的五个上限），校值在 `validateContextFoldAtRatio`；但白名单**必须**收它，
  // 否则宿主给 `0.5` 会被判成未知子键——正是 #493 的形状。
  "foldAtRatio",
  // issue #493 复核：`maxSummaryTokens` 只加进了 `FOLD_SUMMARIZER_CAP_NAMES`、漏在白名单里
  // ⇒ 宿主给对了值仍然被判「未知 context 子键」抛 TypeError，等于把「静默无效」翻成「装配口报错」，
  // 分裂没变。现在两条名单都收，并有 `contextOptionNameSelfCheck()` 交叉核对兜住下一个漏项。
  "maxSummaryTokens",
  // issue #1035 切片 S1a：分块滚动改写的两个旋钮。读取点在 `orchestrator.js` 的
  // `foldLlmOptions`（默认 `chunkedFold: true`），白名单不收它 ⇒ 宿主传 `chunkedFold: false`
  // （退回旧的丢消息路径对拍）会被装配口判「未知 context 子键」——就是 #493 那形状。
  "chunkedFold",
  "chunkCompressionRatio",
  // fix-261201-02：recall_ask 子调用的两个旋钮（超时 / 上下文窗口）。引擎在 `recall-ask.js:147-148`
  // 从 tool context 读，但此前**没有写入点**——宿主无处声明。现接上配置面：
  // `config.folding.context.recallTimeoutMs` / `.recallContextWindowTokens`。
  // 校值在 `validateContextRecallKnobs`（正整数，与摘要旋钮族同一口径），不并入
  // `FOLD_SUMMARIZER_CAP_NAMES`（那是摘要器专属，白名单交叉自检不管这两个）。
  "recallTimeoutMs",
  "recallContextWindowTokens",
  // issue #1025 / 261202-08：subagent + grep 的三个正整数旋钮（校值走 `validateContextRecallKnobs`）
  // + 模式选择器 `recallProtocol`（字符串，不做正整数校，只进白名单免被当未知键抛）。
  "recallSubagentMaxToolCalls",
  "recallSubagentBudgetTokens",
  "recallSliceTokens",
  "recallProtocol",
];

const CONTEXT_OPTION_NAME_SET = new Set(CONTEXT_OPTION_NAMES);

/**
 * issue #493 复核：**每个旋钮都必须同时在 `context` 白名单里**（单条顶五条）。
 *
 * 只往 `FOLD_SUMMARIZER_CAP_NAMES` 加、忘了往 `CONTEXT_OPTION_NAMES` 加，就会出现
 * 「装配期校验认这个键、白名单不认」⇒ 宿主给对了值反而被抛 `TypeError`（#493 现场）。
 * 两个名单本来就是这个模块里的两份手抄，靠人记必漏 ⇒ 用这条自检把漏项钉在测试里。
 *
 * @returns {string[]} 缺在白名单里的旋钮名（空 = 通过）
 */
export function contextOptionNameSelfCheck() {
  return FOLD_SUMMARIZER_CAP_NAMES.filter((name) => !CONTEXT_OPTION_NAME_SET.has(name));
}

/**
 * `context` 的未知子键检查（issue #469，宿主要求「未知键报错」）。
 *
 * 以前写错的键名会被**静默丢弃**——宿主以为配上了，实际用的是默认值（`#331` 的病）。
 * 只做装配期（`createAssemblyPort`）；直接入口 `runToolLoop(options)` 不受影响。
 *
 * @param {unknown} context
 * @returns {string[]}
 */
const KNOB_FAMILY_PATTERN = /summar|PriorSummary/iu;
/** 编辑距离（Levenshtein，带长度剪枝）：判「这个键是不是某个已知旋钮名的手滑」。 */
function editDistanceWithin(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return false;
  const prev = new Array(b.length + 1);
  const cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > limit) return false;
    for (let j = 0; j <= b.length; j += 1) prev[j] = cur[j];
  }
  return prev[b.length] <= limit;
}


/**
 * 这个 `context` 子键是否属于「折叠摘要旋钮家族」（#493）。
 *
 * 强校验只对家族生效：写错一个旋钮名（`maxPriorSummaryByte`、`summarizeBudgetMs`）是**明确的事故**，
 * 而宿主往 `context` 里放业务元数据是**契约允许的**（第 21-22 行）。
 * @param {string} key
 * @returns {boolean}
 */
export function isSummarizerKnobKey(key) {
  const needle = String(key ?? "").toLowerCase();
  if (needle === "") return false;
  // 只认「某个已知旋钮名的手滑」（距离 ≤ 2），不在字面上立规矩：`summaryStyle`、
  // `summarizerNote` 这类业务键与任何旋钮名都差得远 ⇒ 不算旋钮（上游现场实测过）。
  return FOLD_SUMMARIZER_CAP_NAMES.some((name) => editDistanceWithin(needle, name.toLowerCase(), 2));
}

/** 未知的 `context` 子键全集（**不**分家族，供 diagnostics 用）。 */
export function collectUnknownContextOptions(context) {
  if (context === undefined || context === null || typeof context !== "object") return [];
  return Object.keys(/** @type {object} */ (context))
    .filter((key) => !CONTEXT_OPTION_NAME_SET.has(key));
}

export function validateContextOptionNames(context) {
  if (context === undefined || context === null || typeof context !== "object") return [];
  const problems = [];
  for (const key of Object.keys(/** @type {object} */ (context))) {
    // 只有「旋钮家族的拼错」才抛（#493）：其余未知键是宿主业务字段，见
    // `collectUnknownContextOptions` 的 diagnostics 口径。
    if (!CONTEXT_OPTION_NAME_SET.has(key) && isSummarizerKnobKey(key)) {
      problems.push(`unknown assembly policy context option: ${JSON.stringify(key)}`);
    }
  }
  return problems;
}

/**
 * issue #470-D：折叠替代物投递钩子 `onFoldSummary` 的形状校验（返回问题列表，空 = 通过）。
 *
 * 口径：`undefined` = 不订阅（逐字等于今天的行为，纯加法）；给了就必须是函数。
 * 只校到这一层——payload 的**形状由引擎写侧唯一产出点 `buildFoldedFacts()` 决定**，
 * 钩子只能读，不能反过来影响投递内容。
 *
 * @param {unknown} hook
 * @returns {string[]}
 */
export function validateFoldSummaryHook(hook) {
  // `undefined` = 未订阅（纯加法，逐字等于今天的行为）；`null` 属于「给了但给错」⇒ 与其余端口
  // （`NotesStore clock must be a function` 等）同口径：只有省略才放行，非函数一律报错。
  if (hook === undefined) return [];
  if (typeof hook !== "function") {
    return ["assembly policy option onFoldSummary must be a function (or omitted)"];
  }
  return [];
}

/**
 * The members of the top-level `session` container, **derived from the engine's real read points**
 * (issue #513). `session` is the only container whose members are all optional (`initialMessages`
 * may be omitted), so a misspelled member hits no gate at all: every other container
 * (`provider` / `tools` / `store` / `modelConfig`) has *required* members, and a typo there collides
 * with the missing-methods gate. Here a typo just evaporates — `session.intialMessages` used to be
 * accepted on **both** routes and the seed history was never played.
 *
 * This table is the **one** place the accepted set is written; every message below interpolates it
 * (`sessionMemberPaths()`), so no name is ever spelled twice and a message cannot drift from the
 * gate. The read points recorded here are the engine's actual readers, not a copy of the docs:
 *   · `id` — `sessionDerivedConfigLeaves()` (`src/assembly.js`, → `config.run.runId`, now folded on
 *     **both** routes) and `missingAssemblyMethods()` / `collectLoopCapabilitiesMissing()` (the
 *     required `session.id`);
 *   · `modelSlot` — `assemblyPortOptions()` (`src/assembly.js`) and `runToolLoop`
 *     (`src/loop/orchestrator.js`), both feeding `modelConfig.resolve(session.modelSlot)`;
 *   · `initialMessages` — `sessionDerivedConfigLeaves()` (→ `config.input.messages`, both routes
 *     since #550; the assembly route was the only reader before it).
 *
 * The list is not trusted on its own: `test/session-container-513.test.js` re-derives the set from
 * `src/**` by scanning for `session.<name>` / `session?.<name>` member reads and asserts equality in
 * **both** directions — a name here with no read point fails, and a new read point missing here
 * fails. That is what keeps the "accepted" clause of the message from becoming a lie the next time
 * somebody reads one more member.
 *
 * @type {ReadonlyArray<{name: string, readBy: string}>}
 */
export const SESSION_MEMBER_READ_POINTS = Object.freeze([
  {
    name: "id",
    readBy: "src/assembly.js sessionDerivedConfigLeaves() → config.run.runId (both entry routes)"
      + "; src/assembly.js missingAssemblyMethods() / src/assembly-validators.js"
      + " collectLoopCapabilitiesMissing() (required session.id)",
  },
  {
    name: "modelSlot",
    readBy: "src/assembly.js assemblyPortOptions() and src/loop/orchestrator.js"
      + " → modelConfig.resolve(session.modelSlot)",
  },
  {
    name: "initialMessages",
    readBy: "src/assembly.js sessionDerivedConfigLeaves() → config.input.messages"
      + " (both entry routes)",
  },
]);

/**
 * Members the engine reads **only in order to refuse them** (issue #498 S4b). They are excluded from
 * the accepted set but must not be reported as unknown either: each has its own rule with its own
 * advice (`pass it as config.run.resume`), and two competing messages for one key is exactly the
 * failure mode that keeps `provider` / `tools` on the missing-methods gate instead of a name list.
 *
 * @type {string[]}
 */
export const SESSION_RETIRED_MEMBERS = ["resume"];

/** The accepted `session` members, derived from {@link SESSION_MEMBER_READ_POINTS}. */
export const SESSION_MEMBER_NAMES = SESSION_MEMBER_READ_POINTS.map(({ name }) => name);

/**
 * The accepted `session` members as **full paths** (`session.id`), for messages.
 *
 * @returns {string[]}
 */
export function sessionMemberPaths() {
  return SESSION_MEMBER_NAMES.map((name) => `session.${name}`);
}

/**
 * How a `session` value reads in a message (`a string` / `an array` / `null`).
 *
 * @param {unknown} value
 * @returns {string}
 */
function describeSessionValue(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "function") return "a function";
  return `a ${typeof value}`;
}

/**
 * The one message a non-object `session` gets on **both** entry routes (issue #513 ④, #550 ①).
 *
 * It has to be its own sentence: without it the assembly port reported `assembly port is missing
 * methods: session`, which talks about methods for a value that is not a port and hides the real
 * problem (`session: "abc"` is a *shape* mistake, not a missing capability).
 *
 * #550 appended the second half. Until then the sentence named only the container's members, so a
 * host whose string used to travel as an opaque payload was told what `session` *is* but not where
 * its value went — the one thing a breaking narrowing owes the host.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function sessionContainerTypeProblem(value) {
  return `session must be an object (got ${describeSessionValue(value)}):`
    + ` the run identity lives in its members (${sessionMemberPaths().join(", ")})`
    + "; the opaque payload that reaches executeTool as context.session lives in"
    + " config.folding.context.session";
}

/**
 * The `session` container's member allowlist and member shapes (issue #513 ①②, #550).
 *
 * Runs on **both** entry routes through {@link collectSemanticOptionProblems} (the shared semantic
 * phase) and, earlier, on the assembly port member in `createAssemblyPort` — one function, one
 * message, so the two routes cannot disagree about what a legal `session` is.
 *
 * Scope (widened by #550, which adjudicated the one-name-two-meanings shape #513 left open):
 *   · an **object** is the identity container ⇒ unknown members are refused, and
 *     `session.initialMessages` must be an array (the seed is a message list, and it is now folded
 *     into `config.input.messages` on both routes — a string there would be spread into characters
 *     by the loop's `[...initialMessages]`);
 *   · **anything that is not an object** — array, string, number, boolean, function, `null` — is
 *     refused with the type message. Before #550 only arrays were: a string was read as the opaque
 *     payload on the direct route and refused on the assembly route, i.e. one key, two verdicts for
 *     one shape. The ruling made `session` **the container only**; the payload's home is
 *     `config.folding.context.session` (already read by `toolContextFor`'s fallback chain), which is
 *     why the message can name a destination instead of just closing the door.
 *
 * @param {unknown} session
 * @returns {string[]} problems (empty = accepted)
 */
export function collectSessionContainerProblems(session) {
  if (session === undefined) return [];
  if (session === null || typeof session !== "object" || Array.isArray(session)) {
    return [sessionContainerTypeProblem(session)];
  }
  const container = /** @type {Record<string, unknown>} */ (session);
  const problems = [];
  for (const [key, value] of Object.entries(container)) {
    // `undefined` means "not given" (the repo-wide merge rule), so a spread options object does not
    // turn into an unknown-member report.
    if (value === undefined) continue;
    if (SESSION_MEMBER_NAMES.includes(key)) continue;
    // Retired members keep their own message (see SESSION_RETIRED_MEMBERS).
    if (SESSION_RETIRED_MEMBERS.includes(key)) continue;
    problems.push(`unknown session option: session.${key} (accepted: ${sessionMemberPaths().join(", ")})`);
  }
  if (container.initialMessages !== undefined && !Array.isArray(container.initialMessages)) {
    problems.push("session.initialMessages must be an array");
  }
  return problems;
}

/**
 * 语义相里承载**宿主回调**的字段（issue #496 / #495 v2）：它们是行为，不是数据。
 *
 * 只列「给了就必须是函数」的那一类；`deliverables[].check` 不在表里——它的形状由
 * `normalizeDeliverables`（`src/loop/deliverables.js`）在 orchestrator 侧校，两条路线都汇到那里，
 * 再抄一份只会多出第二套文案（见 `test/loop-option-gate-496.test.js` 的可达性断言）。
 *
 * #520 removed the `retry.sleepImpl` entry this table used to carry. Its only reader was the
 * `retryOptions?.sleepImpl` term in the orchestrator, and no producer could reach that term (a
 * function inside `config.timing.retry` is refused by the "config holds data only" rule before the
 * loop starts), so the entry was a shape rule for a key nothing reads — which is exactly the
 * "validating it implies it is alive" trap the `context.onFoldSummary` note below warns about.
 * The retry timer's one home is `capabilities.ports.sleepImpl` (shape-checked on the capability
 * surface, `src/loop/capabilities-namespace.js`); writing a function into
 * `config.timing.retry.sleepImpl` is still refused at intake, and that message names the home.
 *
 * @type {Array<[string[], string]>}
 */
const CALLBACK_OPTION_PATHS = [
  [["finalGuard"], "finalGuard"],
  [["reflection", "onReflection"], "reflection.onReflection"],
  [["diagnostics", "error"], "diagnostics.error"],
];

/**
 * issue #496（S1）：**语义相**的规则表——合并出 `effectiveOptions` 之后才跑的取值 / 回调形状规则。
 *
 * 为什么要有这一相：校验以前绑在**入口路线**上。`context` 子键只有 `createAssemblyPort` 校
 * （`validateContextOptionNames` 在 `src/assembly.js` 里被调），直连 `runToolLoop` 一个都不校，
 * 于是同一份配置走装配口抛 `TypeError`、走直连**静默按默认跑**（`context.summarizeBudgetMs`
 * 实测能跑完 `end_turn`）。校验绑在路线上而不是绑在**规范化表示**上，这是病根。
 *
 * 现在条件与文案都只在这里写一份，两条路线都调它：
 *   · 装配口（`createAssemblyPort`）在构造期校 `policy`，`via:"assembly"`；
 *   · 直连在 `normalizeRunToolLoopOptions` 合并出 `effectiveOptions` **之后**校，`via:"direct"`。
 *
 * 两相分工（刻意不重叠，见 #496 的更正评论②）：
 *   · **预检相**（`assertRunToolLoopOptionNames`，在 `src/loop/option-normalization.js`）只管
 *     **顶层名称 / 对象形状**，必须在任何宿主端口被读取之前抛——那条次序承诺被
 *     `test/loop-option-normalization.test.js` 的「次序①」用 `Proxy` 钉住；
 *   · **语义相**（本函数）只管**取值与回调形状**，输入是合并后的表示，不碰任何端口；
 *   · 两条路线都会汇到 `orchestrator` 的取值校验（`maxRounds` / `deliverables` /
 *     `maxRounds` / `persistence` …）**留在原地不动**：搬进来只增加次序风险，
 *     不增加覆盖（它们本来就不是路线相关的）。
 *
 * @param {unknown} options 合并后的选项表示（`effectiveOptions`），或装配口的 `policy`
 * @returns {string[]} 问题列表（空 = 通过）
 */
export function collectSemanticOptionProblems(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) return [];
  const bag = /** @type {Record<string, any>} */ (options);
  const problems = [];
  // `undefined` = 没配 `context`；`null` 逐字等于「没配」（引擎今天对两者的读取结果相同），
  // 所以只把**非 null 的非对象**当配置错误——那一类今天同样是静默按默认跑（`#331` 的形状）。
  const context = bag.context;
  if (context !== undefined && context !== null) {
    if (typeof context !== "object" || Array.isArray(context)) {
      problems.push("context must be an object");
    } else {
      problems.push(...validateContextOptionNames(context));
      problems.push(...validateFoldSummarizerCaps(context));
      // issue #569：折叠触发比例（`0 < r <= 1`，默认 1.0）。与上面两条同一相、同一条抛错路径
      // ⇒ 装配口与直连路线给出同一句话（#496 的判据）。
      problems.push(...validateContextFoldAtRatio(context));
      // issue 261201-06：`context.keepRatio` 非法值直接抛 `KitError(invalid_keep_ratio)`（与
      // config 闸口同一句话、同一个 code），不进 problems（那是 TypeError 路径）。
      validateContextKeepRatio(context);
      // fix-261201-02：recall_ask 子调用超时 / 上下文窗口的正整数校值。
      problems.push(...validateContextRecallKnobs(context));
      // #1052 终验：`recallProtocol` 的封闭枚举（退役名字如 "rolling" 不许静默当缺省）。
      problems.push(...validateContextRecallProtocol(context));
      problems.push(...validateContextCallbackShapes(context));
    }
  }
  problems.push(...validateFoldSummaryHook(bag.onFoldSummary));
  // issue #513: `session` is the only container whose members are all optional, so it was also the
  // only one whose typos were silent on both routes (`session.intialMessages` ran without the seed
  // history, no event, no error). Same gate as `context` / `capabilities`, same message, both routes.
  problems.push(...collectSessionContainerProblems(bag.session));
  // #498 S4b review fix: `session` is data only, so `session.resume` is rejected on **both** entry
  // routes. The assembly port throws in `createAssemblyPort`; without this line the direct route
  // (`normalizeRunToolLoopOptions`) silently dropped the key and ran without resuming — the exact
  // "configured but inert" shape this ticket exists to kill. `config.metadata.session` expands to
  // this same top-level `session`, so the check covers that spelling too.
  if (readOptionPath(bag, ["session", "resume"]) !== undefined) {
    problems.push(
      "session.resume is not accepted: session is data only"
      + " (pass it as config.run.resume; the flat top-level spelling was retired in 0.28)",
    );
  }
  // #498 S4c: `reflection.judge.evaluator` was a pure alias of `reflection.judge.provider`
  // (`judge?.provider ?? judge?.evaluator ?? provider` — the same slot written twice). 0.28 retires
  // it instead of moving it: it throws and names the canonical port. Accepting it silently is the
  // "configured but inert" shape this ticket exists to kill, and the two routes must agree, so the
  // rule lives here (the assembly port calls this same function for its `policy`).
  if (readOptionPath(bag, ["reflection", "judge", "evaluator"]) !== undefined) {
    problems.push(
      "reflection.judge.evaluator is not accepted: it was an alias of reflection.judge.provider"
      + " (pass reflection.judge.provider, or the canonical capabilities.ports.judgeProvider)",
    );
  }
  for (const [path, label] of CALLBACK_OPTION_PATHS) {
    const value = readOptionPath(bag, path);
    // `undefined` = 未订阅（逐字等于今天的行为）；给了就必须是函数。
    if (value !== undefined && typeof value !== "function") {
      problems.push(`${label} must be a function (or omitted)`);
    }
  }
  return problems;
}

/**
 * `context` 上承载回调的两个子键：给了就必须是函数，否则今天会被 `runFoldHook` 的
 * `typeof hook === "function"` 静默跳过——又一根「配了等于没配」的旋钮。
 *
 * 刻意**不含** `context.onFoldSummary`：引擎从不从 `context` 读这个键（真实位置是顶层
 * `onFoldSummary` / 装配口 `policy.onFoldSummary`），给一个没有读取点的键校形状只会反过来暗示它有用。
 * issue #499 起它已从 `CONTEXT_OPTION_NAMES` 退役 ⇒ 落「宿主元数据」分支（装配口报一条
 * `context_unknown_option`、直连静默放行），所以这里更不该有它：一个**被放行的元数据键**
 * 若同时又校形状，就等于用报错把「退役」说成「还活着」。
 *
 * @param {Record<string, any>} context
 * @returns {string[]}
 */
function validateContextCallbackShapes(context) {
  const problems = [];
  for (const key of ["onBeforeFold", "onAfterFold"]) {
    const value = context[key];
    if (value !== undefined && typeof value !== "function") {
      problems.push(`context.${key} must be a function (or omitted)`);
    }
  }
  return problems;
}

/**
 * Read one option along a path (`["reflection", "onReflection"]`): any intermediate layer that is
 * not a non-array object counts as "not given".
 *
 * The shape of the container itself (`retry: false` / `reflection: false` are legal values) belongs
 * to the orchestrator; this helper only reads the leaf.
 *
 * @param {Record<string, any>} options
 * @param {string[]} path
 * @returns {unknown}
 */
function readOptionPath(options, path) {
  let current = /** @type {any} */ (options);
  for (const key of path) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * 校验错误上的**路线标签**（issue #496 裁决④）：只有两个取值，别的地方不许往错误上贴属性。
 *
 * @typedef {{via?: "assembly"|"direct"}} RouteTag
 */

/**
 * 给校验错误贴**路线标签**（issue #496 裁决④）。
 *
 * 只加一个自有属性，**不动消息、不动原型链**：装配口今天那句
 * `unknown assembly policy context option: "…"` 逐字保留，直连侧从此抛**同一句**，
 * 于是宿主按字符串匹配的既有代码不会因为「路线不同」而失效；哪条路线由 `via` 区分。
 *
 * @template {Error} T
 * @param {T} error
 * @param {"assembly"|"direct"|undefined} via
 * @returns {T}
 */
export function tagValidationRoute(error, via) {
  if (error !== null && typeof error === "object" && (via === "assembly" || via === "direct")) {
    // 用 `Object.assign` 而不是 `/** @type {any} */ (error).via = via`：贴标签这一步不该打开
    // 「任何地方都能往任意对象上贴属性」的口子，`RouteTag` 是这条属性的唯一类型来源。
    return /** @type {T & RouteTag} */ (Object.assign(error, { via }));
  }
  return error;
}

/**
 * 语义相的抛错包装：两条路线共用同一份规则与同一条消息，只差 `via` 标签。
 *
 * @param {unknown} options
 * @param {RouteTag} [route]
 * @returns {void}
 */
export function assertSemanticOptionValues(options, route = {}) {
  const problems = collectSemanticOptionProblems(options);
  if (problems.length === 0) return;
  throw tagValidationRoute(new TypeError(problems.join("; ")), route.via);
}
