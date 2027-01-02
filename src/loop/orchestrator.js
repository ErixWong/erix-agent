// ── 分区目录（**按职责分区**的阅读导航，不是行号清单：行号每一刀都会漂，只认第二列的符号锚点）──────
//   分节口径 = issue #1146 的 P1–P9 拆解计划（P1–P9 是分段编号，不是版本号）；节内沿用既有「先声明后使用」顺序。
//   定位一律 grep 符号名，别信任何行号。工具面簇已外提（issue #1146）⇒ P1 建面、P3 每轮重算各留薄壳。
//
//   P1 选项校验与初始工具面        runToolLoop 开头 → normalizeRunToolLoopOptions / 标量校验 /
//                                  `createToolSurface`（工具面建面：`tool-surface.js`）→ `toolSurface`
//   P2 状态字面量与持久化/失败通道  runLoopState / errorLedger / persistClassified /
//                                  emitRunOutcome / fail
//   P3 预算·摘要器·压缩·治理台账    metadata / resolvedBudget / derivedBudgetTokensFor / budgetTokens /
//                                  assertBudgetFitsWindow / compactionSummarizer / compactionContext /
//                                  refreshToolSurfaceForRound / baseToolContext / systemSurface /
//                                  governorState / 写文件台账
//   P4 初始消息与 Resume 恢复        messages / budgetRounds / 恢复容器 / clearRecoveryRows / restoreResume
//   P5 续跑后派生量与四大子语境接线  taskBrief / 用量桶 / emitEvent / providerContext（makeStateView#1）/
//                                  transcript 与 recovery 写手 / injectHostSteerTurn /
//                                  refreshRunState / terminationContext / finish / toolExecutorContext（#2）
//   P6 轮前压缩                      compactBeforeRound（策略折叠 / 工作集 / 历史块重排 / fold 事实落账）
//   P7 Guard 扩轮桥与进圈前补跑      mainLoop: for (;;) / applyGovernorExtension / extendAfterGuard /
//                                  deliverableGapAfterStop / 进圈前 resume 结清与重放
//   P8 单轮执行与治理 while          while 圈顶 / callProvider（含超窗自愈与 max_tokens 续写）/ 工具执行 /
//                                  wrapup 归一化 / callRoundJudge / 轮记录落盘与 round_end / 分支派发
//   P9 轮预算耗尽终局与回跳桥        外层 catch → fail / max_rounds_cap / 回跳 mainLoop
//
//   已外置的模块级 helper：`tool-surface.js`（工具面簇 #1146）/ governor-history.js /
//   run-error-helpers.js / compact/fold-range.js
// ────────────────────────────────────────────────────────────────────────────────────────────

import { KitError } from "../providers/errors.js";
import { createProviderSummarizer, summarizerThinkingMode } from "../compact/provider-summarizer.js";
import {
  DEFAULT_SUMMARY_MAX_TOKENS,
  createSummarizerPromptGuide,
  decideBoard,
  derivedSummarizerInputMaxBytes,
  parseSummarizerMeta,
} from "../compact/fold-llm.js";
import { resolveCompactionStrategy } from "../compact/strategy-resolution.js";
// issue #469（裁决 A）：resume 后的续写基底从账本播种，取源就复用 #462 的「按水位线挑覆盖事实」。
import { pickCoveringFoldAlternative } from "../compact/resume-fold-trim.js";
import { splitRoundForBudget } from "../compact/split-round.js";
// issue #608：工作集地板 + 预算不足显式劣化。三个符号同源（`compact/helpers.js`）：
// 常量是「最近几轮算工作集」，`workingSetTokens` 是同一把估算尺子，`suggestedBudgetTokens` 是
// 诊断里那个「宿主该配多少」的数。引擎只读它们，不新增 `config.*` 叶子。
import {
  WORKING_SET_LOOP_ATTEMPTS,
  WORKING_SET_RECENT_ROUNDS,
  suggestedBudgetTokens,
  workingSetTokens,
} from "../compact/helpers.js";
import { mergeFoldNavigationRecords } from "../compact/fold-statistical.js";
import {
  buildFoldedRecordArchive,
  createFoldArchiveLedger,
  mergeRoundFoldedPayloadMeta,
  payloadByteLength,
} from "../compact/fold-archive.js";
import { mergeFoldedRoundRanges } from "../compact/fold-range.js";
import {
  estimateMessageTokens,
  estimateTokens,
} from "../tokens.js";
import { groupIntoRounds } from "../messages/rounds.js";
// issue #394：结清尾部悬空 `tool_use` 的**共享实现**（判据 / 结果块 / 正文三件事实都在那一份里）。
// 本文件只负责给它注入入账口径（`:control:` 行的槽位名），不再自己拼 `tool_result`。
import {
  answerPendingTailToolUses as settlePendingTailToolUses,
  pendingTailToolUses,
  pendingTailToolUsesAreAnswerable,
  // issue #730：「引擎放弃兜底」的成因码只在 `pending-tool-result.js` 里定义一份（事件在这里发，
  // 码在那一份里），中英两份契约的成因表与它们是双向对账的（`test/loop-resume-abandon-signals-730.test.js`）。
  MID_SEQUENCE_ABANDON_ROW_WRITE_REFUSED,
  // issue #790：「只视图修了、账本仍开着」那一格（同上：码只定义一份，中英两份契约双向对账）。
  MID_SEQUENCE_REQUEST_VIEW_STUB,
  RESUME_JOURNAL_SKIP_DETAIL_APPEND_SKIPPED,
} from "./pending-tool-result.js";
import { MESSAGE_ROW_KIND, isFoldableMessageRow, isRoundCarrier } from "../store/message-rows.js";
// issue #1277（阶段 3-b，方案 C）：引擎物化宿主收件。每轮开轮前把未物化的 `input-pending`
// 写成 message 行（`round = 本轮, seq = 0, origin: "host"`）。无待办⇒no-op（现有 run 零回归）。
import { materializePendingInputs, collectMaterializedExtIds } from "../store/input-pending.js";
// issue #769：执行结果的 append-only 恢复行载体（行形状与事件键的单一定义在 `src/store/recovery-rows.js`）。
import {
  buildUnledgeredToolResultRecoveryRow,
} from "../store/recovery-rows.js";
import {
  decideRoundAction,
  decideWithEvaluation,
  // issue #386 切片 3：guard 补跑桥复用**同一份**扩轮准入判据（判定表一字未动，只是改了可见性）。
  extensionAllowed,
} from "../reflection/governor.js";
import { extractL0Facts, parseL1Summary } from "../reflection/l0.js";
// issue #406 B2-b：收尾归一化**只有一个实现**——`normalizeWrapupText`（`src/reflection/wrapup.js`）
// 转调 `normalizeModelJson`。引擎与公开入口 `normalizeWrapupWithLlm` 都走它 ⇒ 同一份提示词、
// 同一道闸门、同一个「思考恒关」取值、同一份失败事实。`tryParseWrapupJson` 仍是每轮先用一次的
// 同步严格档（零修复、零请求），两者分工见 `src/reflection/wrapup.js` 的文件头。
import { normalizeWrapupText, tryParseWrapupJson } from "../reflection/wrapup.js";
import {
  buildJudgePrompt,
  buildTimeline,
  DEFAULT_WRITE_TOOL_NAMES,
  INTERCEPT_CONVERSATION_TOKENS,
  judgeDoneBlocker,
  parseJudgeDecision,
  rawWritePaths,
  renderConversation,
  roundDeliverableFacts,
} from "../reflection/judge.js";
import {
  advanceLastToolCall,
  resetLastToolCallStreak,
  createDeterministicRunState,
  applyBoardUpdate,
  renderRunState,
  upsertRunStateInMessages,
  withSemanticRunState,
} from "../run-state.js";
import {
  appendAssistantContent,
  blocksFor,
  hasSuccessfulToolResult,
  hasToolUse,
  hasToolUseInMessages,
  mergeToolResultsIntoMessages,
  normalizeMessages,
  textFromBlocks,
} from "./messages.js";
import {
  DEFAULT_REFLECTION_MIN_ROUNDS,
  JUDGE_DONE_CONFIDENCE_THRESHOLD,
  WRAPUP_INSTRUCTION,
  isLikelyWelcomeResponse,
  judgeDoneAdvisoryText,
  parseReflectionDecision,
} from "./reflection.js";
import {
  resolveTaskBrief,
} from "./task-brief.js";
// issue #1127：引擎注入主模型的控制文案（6 类注入点）按任务语言取字面；旋钮是
// `config.run.controlTextLanguage`（"auto" | "zh" | "en"，缺省 "auto" 按 task brief 判）。
import {
  controlText,
  resolveControlTextLanguage,
} from "./control-text.js";
import {
  FILE_LEDGER_LIMIT,
  FINAL_GUARD_EXTENDABLE_REASONS,
  FINAL_GUARD_NON_CONTINUABLE_REASONS,
  FINAL_GUARD_TERMINATION_REASONS,
  annotateTermination,
  createTerminationManager,
  failureFactsForRunState,
  isFileWritesBlind,
  makeTermination,
  terminationDetailForError,
  terminationReasonForAction,
  withErrorCode,
  withTerminationPayload,
} from "./termination.js";
import { normalizeDeliverables } from "./deliverables.js";
import { EXEC_TOOL_NAME, scanExecWrites } from "./exec-writes.js";
import { createErrorLedger } from "./error-ledger.js";
import {
  judgeRecordFields,
  resolveModelName,
  resolveRunModelName,
  runOutcomeRecord,
} from "./judge-record.js";
import {
  cloneState,
  isApiInputOverBudget,
  modelMetadataFor,
  normalizeToolNameSet,
  projectedApiInputTokens,
  resolveBudgetTokens,
  toolContextFor,
  validateBudget,
} from "./budget.js";
import { abortError, defaultSleep, throwIfAborted } from "./abort.js";
import { callProvider as runProvider } from "./provider-runner.js";
import { ensureUserTurnView, isUserTurnGuardAction } from "./request-user-view.js";
import {
  createCompactionStat,
  createEmptyCompactionLayers,
  getCompactionLayer,
  getCompactionLayerForStrategy,
  observeCompactionLayer,
} from "../compact/pipeline.js";
import {
  TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT,
  TOOL_RESULT_TTL_DEFAULT,
  // issue #608：run-state 的 `last=` 游标与 TTL 占位符 / 折叠清单共用同一个「一次调用长什么样」
  // 摘要器（`summarizeToolCall`），不另写一套。
  summarizeToolCall,
} from "./tool-result-ttl.js";
// issue #1146（第一刀）：工具面簇外提 —— `declaredTools` / `providerTools` / `noteToolSurface` /
// `toolDefinitionTokens` / `windowInputLimitTokens` / `toolSchemaByName` / `roundToolSurfaceDelta` 与它们
// 唯一的写点（每轮重算）都在那一份里，本文件只在读点取当前值。
import {
  assertBudgetFitsWindowFor,
  createDerivedBudgetTokensFor,
  createSystemSurface,
  createToolSurface,
  replayForToolUseIn,
} from "./tool-surface.js";
import {
  buildFoldedFacts,
  createFoldIdentityAllocator,
  createFoldSummaryLedger,
  FOLDED_FACTS_RECORD_FIELD,
  FOLDED_SUMMARY_FED_TEXT_KEY,
  foldSummaryFingerprint,
  pickFedSummaryTextBlock,
  pinFedSummaryBlock,
  readFoldProvenance,
  stableFingerprint,
} from "../compact/fold-summary-journal.js";
import { foldRecordsFromRoundRecords, mergeFoldRecords, mergeSameRoundFoldFacts } from "../store/folds.js";

/**
 * issue #469（裁决 A）：账本自己声明的最大已折轮号（三种落盘形状都收）。只在 run 的水位线还
 * 没推出来时兜底——播种要的是「账本折到哪了」。折叠 provenance（`foldedSummary`）这条读侧经唯一
 * 入口 `readFoldProvenance`（#1285 P8）。模块级导出仅为让行为用例直接钉「取值经
 * `readFoldProvenance`」（#1285 第三轮：闸只配管可机械判定的事实，不用正则扫源码证语义）。
 *
 * @param {object[]|undefined} records
 * @returns {number}
 */
export function ledgerWatermark(records) {
  if (!Array.isArray(records)) return 0;
  let watermark = 0;
  for (const record of records) {
    const candidates = [
      record?.foldedRoundRange?.to,
      readFoldProvenance(record).foldedSummary?.foldedRoundRange?.to,
      record?.foldedFacts?.to,
    ];
    for (const value of candidates) {
      if (Number.isSafeInteger(value) && value > watermark) watermark = value;
    }
  }
  return watermark;
}
// issue #1257（store v2 阶段 2-b）：不可重算事实的 events 通道双写（写侧）；kind 词表与投影口径
// 与读侧（`resume-manager.js`）同源，都在这一个模块里。
import { createRunStateEventWriter } from "./run-state-events.js";
import { toFoldRecord } from "../store/fold-record.js";
import { FOLD_SUMMARY_MARKER } from "../compact/fold-statistical.js";
// issue #1012：摘要块的**唯一插入点**（折叠层定稿后、安全层之前）所用的纯函数与四层渲染器。
import {
  foldRowToRenderInput,
  HISTORY_BLOCK_PREFIX,
} from "../compact/history-block.js";
import { renderInputFromFoldRecords } from "../compact/render-input.js";
import { CANNOT_FIT_NOTE, renderHistoryLayers } from "../compact/history-render.js";
// issue #1195：白板预算（0.5%，issue #1200 由 0.3% 上调到 0.4%、issue #1202 再上调到 0.5%）与摘要输出上限（`max(1400, 白板上限 + 700)`）的窗口派生单点。
import { boardBudgetTokensForWindow, normalizeBoardBudget, summaryMaxTokensForWindow } from "../board-budget.js";
import { createRunSnapshotExecutor } from "./run-snapshot-executor.js";
import { callRoundJudge as callRoundJudgeImpl } from "./judge-runner.js";
import { makeStateView } from "./state-view.js";
import {
  buildToolResultFact,
  createToolCallKeyRegistry,
  ensureToolCallKeyOnBlock,
} from "../tool-fact.js";
import { restoreResume, runStateEventsUnreadableError, INPUT_PENDING_MATERIALIZE_PHASE } from "./resume-manager.js";
// issue #1234（D5b）：一次性配额的账本词表（写侧；读侧 `resume-manager` import 同一模块）。
import {
  CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER,
  CONTEXT_WINDOW_RECOVERY_LEDGER_FIELD,
  CONTEXT_WINDOW_RECOVERY_LEDGER_SLOT,
} from "./quota-ledger.js";
// issue #872（阻断修复）：同一轮内两次注入观测的合并器（纯函数，见模块头注释）。
import { mergeRoundRunStateInject } from "./round-run-state-inject.js";
import {
  collectLoopCapabilitiesMissing,
  validateTranscriptStore,
} from "../assembly-validators.js";
import { CAPABILITY_CONTEXT_HOOK_NAMES, assertCapabilitiesNamespace } from "./capabilities-namespace.js";
import {
  assertRunToolLoopOptionNames,
  normalizeRunToolLoopOptions,
  RUN_TOOL_LOOP_OPTION_SET,
} from "./option-normalization.js";
import {
  CONFIG_NAMESPACE_GROUPS,
  assertConfigNamespace,
  configBindingForLeaf,
  configBindingForLeafName,
  configLeafNamesForBinding,
  configLeafPathForName,
  configPathForOption,
} from "./config-namespace.js";
// #571 片2：包装层要从端口 `policy.config` 取一份**拷贝**当种子（见
// `assemblyPortPolicyConfigSeed`）。这条 import 与 `option-normalization.js` 那条同源，环在 ESM 下
// 只在**调用时**求值，模块顶层只用到它导出的函数。
import { assemblyPortPolicyConfigSeed } from "../assembly.js";
import { stripNewlyAddedText } from "./summary-suppression.js";
// issue #261215-04：三块模块级纯函数从本文件原样搬出（零行为变化，只改文件归属与可见性）：
// governor 历史的估算与修剪、持久化失败的错误事实装配、两折轮次区间的并集合并。
import { GOVERNOR_HISTORY_TOKEN_LIMIT, trimGovernorHistory } from "./governor-history.js";
import {
  copyErrorCarrier,
  makePersistenceFailure,
  persistenceErrorEvent,
  persistenceInfoFor,
} from "./run-error-helpers.js";
// issue #1263（store v2 P1(b)）：「同一 `runId` 上开新一代」的 fail-closed 判定（探三张表的行数 +
// 那个专门终局错误 + `fail()` 用的分类器）。判定本体在 `./run-start-guard.js`，这里只接线。
import {
  LEDGER_OCCUPANCY_UNKNOWN_REASON,
  RUN_ID_NOT_FRESH_REASON,
  makeLedgerOccupancyUnknownFailure,
  makeRunIdNotFreshFailure,
  readLedgerOccupancy,
  runIdNotFreshInfoFor,
} from "./run-start-guard.js";

export { parseReflectionDecision };

// issue #1167 之类的前例：reason 常量的**实现**可以在别的模块，导出面留在本模块（宿主与测试都从
// orchestrator 找终局 reason，见上面 `BUDGET_BELOW_WORKING_SET_REASON` 就定义在这里）。
export { LEDGER_OCCUPANCY_UNKNOWN_REASON, RUN_ID_NOT_FRESH_REASON };

// issue #261215-04：这两个名字的**实现**已在 `./governor-history.js`，导出面留在本模块
// （`test/tokens-estimate-hotpath.test.js:10-14` 直接从 orchestrator 导入它们，不能断）。
export { GOVERNOR_HISTORY_TOKEN_LIMIT, trimGovernorHistory };

/**
 * issue #1167：把**拆轮那一折**解析出的摘要元信息并进本折的 `strategyFoldSummary`。
 *
 * 拆轮用的摘要器就是 `compactionSummarizer`（与策略那折同一份 `SUMMARIZER_PROMPT_GUIDE`）
 * ⇒ 模型输出里照样有标题/描述两行、遗留小节、白板段。不并进来，`foldedFacts` 就没有
 * `title`（issue #1174：首行派生已删，模型没给就没标题）、`summary` 缺席。
 *
 * 口径（只做加法，不覆盖策略那折已有的事实）：
 *   · `title` / `description`：策略那折已有非空值就留策略的，没有才用拆轮的；拿到值就把对应的
 *     `*Missing` 摘掉（「拿到了」推翻了先前的「没拿到」）。
 *   · `descriptionTruncated`：拆轮有（`true`）就带上（无事实不写键）。
 *   · 白板三态（issue #1176(b)）：`board` / `boardMissing` / `boardRejected` 互斥，与策略折同一口径。
 *     拆轮决策有 `board` 或 `boardRejected` 就覆盖策略那折的同族键（并清掉另两个）；只有
 *     `boardMissing`（「这一折没提白板」）时不抹掉 base 已有的 `board`/`boardRejected`，
 *     `base` 本来也没有事实才落 `boardMissing` 键。「无事实不写键」⇒ 决策三键全缺席时一个键都不动。
 *
 * @param {Record<string, any> | undefined} base 策略那折的 foldSummary（可能不存在）
 * @param {ReturnType<typeof parseSummarizerMeta>} meta 拆轮摘要解析出的 meta
 * @param {{ board?: string, boardMissing?: string, boardRejected?: string }} [boardDecision] 拆轮白板决策
 * @returns {Record<string, any>}
 */
function mergeSplitRoundMeta(base, meta, boardDecision = {}) {
  const merged = { ...(base ?? {}) };
  const nonEmpty = (value) => (typeof value === "string" && value !== "" ? value : undefined);
  const title = nonEmpty(merged.title) ?? nonEmpty(meta.title);
  if (title !== undefined) {
    merged.title = title;
    delete merged.titleMissing;
  } else if (merged.titleMissing === undefined && meta.titleMissing !== undefined) {
    merged.titleMissing = meta.titleMissing;
  }
  const baseDescription = nonEmpty(merged.description);
  const description = baseDescription ?? nonEmpty(meta.description);
  if (description !== undefined) {
    merged.description = description;
    delete merged.descriptionMissing;
  } else if (merged.descriptionMissing === undefined && meta.descriptionMissing !== undefined) {
    merged.descriptionMissing = meta.descriptionMissing;
  }
  // 只在**采用了拆轮那份 description** 时才带它的截断标记：策略那折的描述没被截断时，
  // 给它挂上 `descriptionTruncated` 就是说谎（评审 nit）。
  if (baseDescription === undefined && nonEmpty(meta.description) !== undefined
    && meta.descriptionTruncated === true) {
    merged.descriptionTruncated = true;
  }
  if (boardDecision.board !== undefined) {
    delete merged.boardMissing;
    delete merged.boardRejected;
    merged.board = boardDecision.board;
  } else if (boardDecision.boardRejected !== undefined) {
    delete merged.board;
    delete merged.boardMissing;
    merged.boardRejected = boardDecision.boardRejected;
  } else if (boardDecision.boardMissing !== undefined
    && merged.board === undefined
    && merged.boardRejected === undefined) {
    merged.boardMissing = boardDecision.boardMissing;
  }
  return merged;
}

/**
 * issue #473：`judge` 判 `done:true` 但**该轮没有交付物正文**时，允许「把它降级成一次 nudge」的次数。
 *
 * 为什么必须是一次性配额：不设限的实测形状是「评审恒 done + 该轮恒无正文 ⇒ 剩余轮次全被烧掉」
 * （#435 评论里记着同一条教训：4 轮烧成 8 次 provider 调用）。一次 nudge 的代价是**一轮**主模型
 * 请求，而它的收益是让模型真的写出交付正文；给一次就够证明这条路径可行，给两次以上只是把钱花在
 * 同一个判据上。
 *
 * 为什么是**内存态**（不像 `guardExtensionUsed` 那样落盘）：它不新增轮次预算、只把「本来要停」
 * 改成「再跑一轮」，而轮次本身由 `maxRounds` 兜住 ⇒ 「跑 → 崩 → resume」最多按段重来一次，
 * 上界仍是 `maxRounds`。落盘要多动 `run-state.js` / `resume-manager.js` 两个模块的字段面，
 * 与本单的行为变化不成比例。
 */
export const JUDGE_DONE_GAP_NUDGE_LIMIT = 1;

/**
 * issue #608：预算装不下工作集时的终局原因。
 *
 * 为什么不复用既有枚举（`src/loop/termination.js` 里查全过）：`max_rounds_cap` 是「轮数用完」
 * （issue 正文明确禁止把它当成本格的出口——那正是「静默打转」的形状）；`continuation_exhausted`
 * 是「续写预算用完」；`stall` 是「连续无进展」；`failed` 是「抛错」；`final_guard_unverified` 是
 * 「guard 没验过」。这一格是**请求预算小于工作集**这一件独立的事实（引擎当场算得出来，且给出
 * 建议预算），任何既有 reason 都会让宿主读错根因 ⇒ 新增一个。
 *
 * ⚠ 它**不**进 `TRUNCATED_TERMINATION_REASONS`（`termination.js` 不在本单的可改范围）：于是
 * `result.truncated` 保持 `false`——本格不是「答案被截断」，是「预算装不下，明确停」。
 */
export const BUDGET_BELOW_WORKING_SET_REASON = "budget_below_working_set";

/**
 * issue #930：上游把上下文超窗回成 400（分类后为 `context_window_exceeded`）时，引擎允许的
 * **有界自恢复次数**。写死为常量并注释，是因为「只给一次」是本单的硬约束：第二次还超窗
 * 就直接失败，绝不循环——否则会变成「压 → 还超 → 再压」的空转，每圈白烧一发上游请求。
 * 改这个数 = 改「安全网允许几次重试」这一契约。
 */
export const CONTEXT_WINDOW_EXCEEDED_RECOVERY_ATTEMPTS = 1;

/**
 * issue #930：自恢复那一发在账本（`compactionStats`）上的留痕值。**静默自愈是不允许的**：
 * 宿主必须能从账本上区分「本轮是被上游打回来才压的」与「本轮是预算到了自己折的」。
 * 它写在**顶层 `trigger`** 上——那是 `createCompactionStat` 的一等可选字段（与 `strategyName`
 * 同口径），`normalizeCompactionStats` 也透传，所以内存态 `result.compactionStats` 与
 * `state.json` 重读都看得见。（早期原型把它镜像进 `foldSummary.degradeReason` 绕道，那是在
 * `trigger` 还不是一等字段时的权宜；现在已删，`degradeReason` 仍归机械降级原因。）
 *
 * issue #1234（D5b）：定义搬进 `src/loop/quota-ledger.js`（resume 侧的账本读者也要这个值，而
 * resume-manager → orchestrator 的反向边会是循环导入）。这里保留一次再导出只是为了让既有
 * 调用点/测试的 import 路径不变——先例同 `PENDING_TOOL_RESULT_TEXT`。
 */
export { CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER } from "./quota-ledger.js";

/**
 * issue #393 / #394：那条引擎自写的 `tool_result` 正文，**定义**已搬到共享实现
 * `src/loop/pending-tool-result.js`（与结清动作放在一起：正文、构造器、判据三件事实同源）。
 *
 * 这里保留一次再导出只是为了让既有调用点/测试的 import 路径不变；`src/index.js` 依旧不转出它
 * （不属公开契约面）。
 */
export { PENDING_TOOL_RESULT_TEXT } from "./pending-tool-result.js";

/**
 * The complete host-visible observer event surface (`runToolLoop({ onEvent })` and the assembly
 * port's `emit` sink). The `type` union is reconciled against the **emission sites** by
 * `test/loop-event-type-emissions-641.test.js` (`emitEvent(...)`, the direct `onEvent`
 * diagnostics, `port.emit(...)`, and the `runOutcomeRecord` assembly helper) — a name the engine
 * really emits but the union omits makes the host's `switch (event.type)` branch unreachable.
 * That is a **different** reconciliation from `test/loop-event-type-surface-595.test.js`, which
 * guards the contract's additive event table against this union; the two run side by side because
 * "the additive table is a subset of the union" does not imply "the emitters are a subset".
 *
 * @typedef {object} LoopEvent
 * @property {"round_start"|"attempt"|"recovering"|"recovered"|"usage"|"round_usage"|"tool_use"|"tool_result"|"tool_output_aggregate"|"tool_replay_decision_required"|"round_end"|"compaction"|"compaction_deferred"|"max_tokens_tool_use_dropped"|"compaction_strategy_fallback"|"board_rejected"|"final_guard"|"final_guard_extend"|"forced_final"|"persistence_capability_degraded"|"model_metadata_missing"|"store_folds_channel_absent"|"resume_journal_skipped"|"resume_input_dropped"|"config_override_conflict"|"context_unknown_option"|"budget_below_working_set"|"user_turn_guard_unrecoverable"|"host_steer_injected"|"final_text_textualized_tool_call"|"deliverable_blind"|"history_block_budget"|"run_outcome"} type
 * @property {number} [round]
 * @property {string[]} [fields] issue #261127-17（additive）：`resume_input_dropped` 专用——这次续跑
 *   被丢掉的调用方输入字段名（`initialUserMessage` / `initialMessages`）。续跑只认账本，这些字段本来
 *   就不进上下文；本事件只是把「一声不响地丢」变成可观测。其它事件不带这个键。
 * @property {number} [attempt] 1-based provider attempt within the round.
 * @property {number} [apiInputBefore] issue #1012 ②（additive）：`history_block_budget` 专用——插入/刷新
 *   分层历史块**之前**的原 API 输入 token（`apiInputTokens`，未估算时的原值）。只在有限时写键；其余事件不写。
 * @property {number} [apiEstimateBefore] issue #1012 ②（additive）：`history_block_budget` 专用——插入**前**
 *   引擎对「将被发给 API 的那些消息」的估算（`apiEstimateBefore`）；与 `projectedApiInputTokens` 同源。
 * @property {number} [apiInputAfter] issue #1012 ②（additive）：`history_block_budget` 专用——块定稿后
 *   重算的 API 输入投影（`projectedApiInputTokens(apiInputBefore, apiEstimateBefore, tokensAfter)`），
 *   与下面的 `tokensAfter` 同源于最终 `compactedMessages`（格 9 钉这条自洽）。
 * @property {number} [tokensAfter] issue #1012 ②（additive）：`history_block_budget` 专用——对最终
 *   `compactedMessages` 的统一引擎估算（`estimateMessageTokens`），与 `apiInputAfter` 同一口径同一时刻。
 * @property {number} [maxAttempts] Retry count plus the initial attempt.
 * @property {object} [usage] Provider usage reported after a successful call.
 * @property {object} [toolUse] Completed canonical tool_use block.
 * @property {object} [toolResult] Canonical tool_result block.
 * @property {number} [maxTokens] issue #1192（additive）：`max_tokens_tool_use_dropped` 专用——这一发请求
 *   实际的单次输出上限（run 的 `maxTokens`，缺省时退到模型元数据的 `maxOutputTokens`）；推不出这个数时
 *   **不写该键**（不写假值）。其余事件不写该键。
 * @property {{id?: string, name?: string, toolCallKey?: string}[]} [droppedToolCalls] issue #1192（additive）：
 *   `max_tokens_tool_use_dropped` 专用——本轮被丢弃的 `tool_use` 块（`id` / `name` / **流式阶段已绑**的
 *   `toolCallKey`，`peek` 口径、不分配；没绑过时那一个子键缺席，块本身照旧在列）。其余事件不写该键。
 * @property {string} [runId] Run identity on host-facing diagnostics.
 * @property {string} [marker] issue #862（additive）：`final_text_textualized_tool_call`
 *   专用——命中的那一条特征**原文**（逐字取自 `DEFAULT_TOOLCALL_MARKERS`，不做任何
 *   改写/截断）。它只是界面上的一段引用文本：下游渲染一律按**中性提示**，
 *   不是「run 失败了」。只在命中那条事件上出现；其余事件**不写该键**。
 * @property {number} [execWriteCount] issue #881（additive）：`deliverable_blind` 专用——本 run 里
 *   **出现写形态的 exec 命令条数**，与 finalGuard payload 的同名键**同源同口径**（解析不出目标也
 *   算）：说的是「这里有写、我不全知道」，不是「写了几次文件」。只在 payload 里有值时才写键
 *   （0 不写，同 payload 口径）；其余事件不写该键。
 * @property {string} [code] issue #971（additive）：`store_folds_channel_absent` 这一族用 `code` 区分
 *   两种**不同**情形——`store_folds_channel_absent`（宿主没实现端口）与
 *   `store_folds_channel_write_failed`（实现了，但这次写不成，见 `FoldSeedUnavailableError`）。
 *   只在带 `code` 的那几条诊断上出现；其余事件不写该键。
 * @property {string} [error] issue #971（additive）：同上——失败原因的一句话（`Error.message` 或
 *   `String(error)`），只在该族事件上出现。它**不是**给模型看的，是给宿主排障的。
 * @property {number} [execWriteUnresolvedCount] issue #881（additive）：`deliverable_blind` 专用——
 *   上述写形态里**没进台账**的目标个数（目标解析不出 / 结构读不懂 / 被截断 / 来自不透明包装如
 *   `bash -c '… > …'`；不透明包装处是**下界**，口径同 payload 同名键）。三个盲区键就是本事件的
 *   存在条件，而 `execWriteUnresolvedCount > 0` 本身就是其中之一 ⇒ 举细旗时它必在；仅粗旗
 *   `fileWritesBlind` 成立时本键缺席（与 payload 同一口径：0 不写）。其余事件不写该键。
 * @property {string} [parentRunId] issue #617（P0，additive）：子 run 的发起者关联，只镜像不解释；
 *   宿主没给 `parentRunId` 时该字段缺省（不写假值）。
 * @property {string} [detail] One-shot capability diagnostic text (persistence_capability_degraded, model_metadata_missing).
 *   issue #730（additive）：`resume_journal_skipped` 也用它把同一 `reason` 下的分支分细（**缺席就不带
 *   那个键** ⇒ 既有事件形状不变，是纯加法）：`anchor_probe_absent` / `round_carrier_has_body` /
 *   `aggregate_row_not_in_ledger`（同一个 `mid_sequence_aggregate_row_not_in_ledger` 下三件不同的事，
 *   只有第一种是「宿主补上 `loadRawRows` 就能闭合」）、`aggregate_carries_foreign_result_ids`、
 *   `next_message_is_not_user` / `aggregate_has_no_tool_result`、`append_row_not_persisted`。
 * @property {string} [toolUseId] Tool invocation requiring host replay decision.
 * @property {string} [toolName] Tool name requiring host replay decision.
 * @property {boolean} [requiresHostDecision] Whether the host must decide whether to retry.
 * @property {boolean} [partialOutputAvailable] Whether captured output was included in the interrupted result.
 * @property {string} [finalText] Text accumulated at round end.
 * @property {string} [stopReason] Canonical provider stop reason.
 * @property {{lowBudget: boolean, request: boolean, persist: boolean, remainingRounds: number, injections: number}} [runStateInject] issue #872（additive）：`round_end` 专用——本轮**真的**发生了 run-state 注入时出现；**缺席 = 没注入**（绝不写 `false`，与 `finalTextFallback` / `finalTextShape` 同口径），其余事件不写该键。子键：`lowBudget` = 本轮是否处于低预算门（`remainingRounds <= 2`）；`request` = 是否走通道 B（请求视图尾部追加）；`persist` = 是否走通道 A（持久挂到摘要块）；`remainingRounds` = 当时的剩余轮数；`injections` = 本轮注入次数（同一轮内二次注入被 `mergeRoundRunStateInject` 合并后为 2，见 src/loop/round-run-state-inject.js）。
 * @property {"accept"|"skip"|"revise"|"degraded"|"error"} [action]
 * @property {string} [reason] `compaction_deferred` 与 `user_turn_guard_unrecoverable`（issue #296，
 *   取值 `"empty_view"` / `"no_user_turn"` / `"invalid_view"`，逐字取自 `unrecoverableReason`，
 *   `src/loop/request-user-view.js`）共用这个字段。载荷形状：
 *   `{ type, runId?, parentRunId?, round, reason, detail }`（`parentRunId` 是 issue #617 的加法字段）。
 *   **记一笔 ≠ 失败**：这类事件只记账，run 的终局、轮数与消息流都不因它改变。
 *   （issue #595 点名的「续接注入跳过」事件曾与这两家共用本字段、另有两枚闭集取值；那一整套
 *   会话续接功能退役后该事件不在事件清单里，那两枚取值也不存在了。）
 *   issue #730（additive）：`resume_journal_skipped` 也用这个字段说清**哪一种放弃**，闭集五个取值
 *   （逐字取自发射处；中英两份契约「中段补桩的放弃路径」那张表与它双向对账，守卫是
 *   `test/loop-resume-abandon-signals-730.test.js`）：`crash_round_assistant_not_in_ledger`（#424）、
 *   `mid_sequence_aggregate_row_not_in_ledger`（#714/#729）、`mid_sequence_merge_refused`、
 *   `mid_sequence_shape_not_supported`、`mid_sequence_stub_row_write_refused`。**本单没新增事件类型**：
 *   这五个都骑在 `resume_journal_skipped`（#743 分级表里的 `fact`，不可删）上。
 * @property {number} [count] issue #424（additive）：被跳过/涉及的消息条数（`resume_journal_skipped` 用它报 A 集合大小）
 * @property {number} [chars] issue #753 C1（additive）：`host_steer_injected` 报注入那条 user 轮的正文字符数（契约钉了它，所以有消费确认测试）
 * @property {Array<{path: string, key: string}>} [conflicts] issue #497（S2，additive）：`config_override_conflict`
 *   的载荷——冲突叶子的 schema 路径（`"run.maxRounds"`）与顶层键名，**只带路径与键名**（值可能是
 *   函数/大对象，不进事件）。两个来源都算：`config.*` vs 同名扁平键、调用级 `config` vs 装配口
 *   `policy.config`（复审 R4）。按 path 去重，顺序 = schema 分组顺序 + 组内顺序。
 *   issue #498（S4a，additive）：第二个容器同一条出口——`capabilities.hooks.*` vs 同名扁平回调，
 *   path 形如 `"hooks.onEvent"`（同一个载荷、同一个去重与排序规则）。
 */

/**
 * @typedef {object} JudgeEvent
 * @property {number} [round]
 * @property {"round"|"intercept"} kind
 * @property {{id?:string, name?:string, input?:object}} [tool]
 * @property {{done:boolean, confidence:number, reason:string, evidence:string}|null} [decision]
 * @property {"judge_done"|"nudge"|"continue"|"executed"|"blocked"|"degraded"} action
 * @property {"timeout"|"error"|"parse"} [error]
 * @property {string} [runId] issue #165（additive）：宿主传入的 run 标识，用于与本 run 的
 *   `run_outcome` 事件 join；宿主没给 `runId` 时该字段缺省（不写假值）。
 * @property {string} [parentRunId] issue #617（P0，additive）：子 run 的发起者关联（宿主传入，
 *   opaque）；宿主没给 `parentRunId` 时该字段缺省（不写假值）。
 * @property {string} [model] issue #165（additive）：被评决策发生时 run 实际使用的模型标识，
 *   由 run 选项 / provider 配置解析而来（`src/loop/judge-record.js`）；探不到则缺省。
 * @property {string} [judgeModel] issue #165（additive）：仅当 judge 走了与 run 不同的
 *   evaluator 模型时出现（校准指标要能区分被评模型与评它的模型）。 */

/**
 * Run the minimum tool-calling loop against an injected provider.
 *
 * When `config.run.reflection` is omitted, the basic judge is enabled
 * automatically for runs with `config.run.maxRounds >= 16`; pass
 * `config.run.reflection: false` to disable it.
 *
 * Stall detection defaults to `consecutive`, which requires the entire window to
 * hold the same signature (legitimate re-reads of a file no longer count as a
 * stall); pass `{ mode: "appear" }` as `config.run.stallDetection` to detect a
 * signature anywhere in the window instead. `ERIX_STALL_MODE` overrides the mode
 * unless `config.run.stallDetection` is explicitly `false`.
 *
 * The top-level property set of the `options` type below is **exactly**
 * `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`) — the single
 * source of "which options `runToolLoop` accepts". Every retired flat spelling
 * moved into the nested `config` / `capabilities` containers and is rejected at
 * startup when written flat, so declaring it here would advertise a spelling the
 * runtime refuses. `test/type-surface-522.test.js` compares the two sets both
 * ways, so a name added to one side only goes red.
 *
 * @param {{
 *   assemblyPort?: import("../assembly.js").AssemblyPort,
 *   provider?: {chat?: (request: object) => Promise<object>, chatStream?: (request: object) => Promise<object>},
 *   tools?: object[] | (() => object[]),
 *   executeTool?: (options:{id:string, name:string, input:object, context:object, signal:AbortSignal})
 *     => Promise<string|{content:any, metadata?:object, success?:boolean}|Error>,
 *   finalGuard?:(payload:{finalText:string,messages:object[],round:number,rounds:number,signal:AbortSignal,termination:object}) => Promise<{action:"accept"}|{action:"skip",reason:string}|{action:"revise",message:string}>,
 *   deliverables?: {name: string, check: (facts: object) => any}[], // issue #386 slice 2: host-declared delivery checks, verified before every guard call (the canonical home is `capabilities.checks.deliverables`; the flat spelling is a live option).
 *   config?: { // issue #497（S2）：嵌套配置命名空间，八组见下（叶子名逐字等于同名顶层选项，类型也一致；唯一例外是 `input.messages` → `initialMessages`，见 `CONFIG_LEAF_ALIASES`）。
 *     input?: {system?: string, initialUserMessage?: string, messages?: object[], wrapup?: boolean, tools?: object[]},
 *     run?: {maxRounds?: number,
 *       stallDetection?: {window?: number, mode?: "appear"|"consecutive"}|false,
 *       completion?: {signals?: string[], maxNoToolRounds?: number}|false,
 *       replayPolicy?: "always-replay"|"per-tool-declaration", invalidArguments?: "reject"|"execute",
 *       persistence?: "none"|"required",
 *       outputHygiene?: false|{limit?: number}, // #229: writeToolNames / writeToolPathKeys / maxTokenContinuations are NOT here — engine-internal defaults, not host knobs.
 *       resume?: boolean, stream?: boolean, reflection?: object|false,
 *       controlTextLanguage?: "auto"|"zh"|"en", // issue #1127: language of the control text the engine injects into the main model's context (nested-only, like every other `run` leaf — #530).
 *       runId?: string, cwd?: string, parentRunId?: string},
 *     tuning?: {maxTokens?: number, temperature?: number, topP?: number, cacheCapable?: boolean},
 *     timing?: {timeoutMs?: number, deadlineMs?: number,
 *       retry?: {attempts?: number, backoffBaseMs?: number, backoffMaxMs?: number,
 *         sleepImpl?: (ms: number) => Promise<void>}|false},
 *     folding?: {context?: {strategy?: object, budgetTokens?: number,
 *       keepRounds?: number, foldAtRatio?: number, toolContext?: object, task?: string, session?: any},
 *       toolResultTtl?: number, toolResultFoldMinTokens?: number},
 *     guard?: {finalGuardMaxRetries?: number, finalGuardTimeoutMs?: number, finalGuardExtend?: boolean},
 *     metadata?: {expert?: any, user?: any, task?: any, requestId?: string, toolContext?: object,
 *       model?: {contextWindowTokens?: number, maxOutputTokens?: number},
 *       modelMetadata?: {contextWindowTokens?: number, maxOutputTokens?: number}},
 *   },
 *   capabilities?: { // issue #498 (S4a / S4b / S4c): the capability container. Three groups: `hooks` (17 host callbacks + 2 polymorphic knobs), `checks` (deliverables checks), `ports` (infrastructure / strategy implementations).
 *     hooks?: {onEvent?: (event: LoopEvent) => void, onObserverError?: (error: Error, context: {channel: string, runId?: string, parentRunId?: string, type?: string, round?: number, toolName?: string, method?: string, reason?: string}) => void, // channel 通常是回调名；引擎主动上报的缺陷用一个自定的通道名（目前：`transcript_write` + `reason: "message_channel_capability_lost"` + `round`），字段清单见契约「onObserverError」那张表
 *       onPersistenceError?: (error: Error) => void,
 *       onRound?: (record: object) => void, onJudge?: (info: JudgeEvent) => void,
 *       onToolResult?: (name: string, result: string, metadata?: object) => any,
 *       onDelta?: (chunk: string) => void, onReasoningDelta?: (chunk: string) => void,
 *       onToolCall?: (fragment: object) => void, onUsage?: (usage: object) => void,
 *       onFoldSummary?: (payload: object) => void|Promise<void>,
 *       finalGuard?: (payload: object) => Promise<{action: "accept"}|{action: "skip", reason: string}|{action: "revise", message: string}>,
 *       onReflection?: (info: {round: number, decision: object, extendedTo: number}) => void,
 *       onBeforeFold?: (payload: object) => void|Promise<void>, onAfterFold?: (payload: object) => void|Promise<void>,
 *       stubFor?: (message: object) => string|Promise<string|undefined>, // per-message fold stub text
 *       recoveryHint?: (context: object) => string|Promise<string>}, // function form of the polymorphic knob
 *     checks?: {deliverables?: {name: string, check: (facts: object) => any}[]},
 *     ports?: {sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *       judgeProvider?: object|((request: object) => Promise<object>), // callable or `{chat}`
 *       strategy?: {shouldCompact: Function, compact: Function}}, // a strategy object, not a built-in name (a name is data: use context.strategy / config.folding.context.strategy)
 *   },
 *   todoStateProvider?:(payload:{runId?:string,rounds:number})=>object|Promise<object>,
 *   semanticStateProvider?:(payload:{runId?:string,state:object,previous?:object})=>{text:string,version:number}|Promise<{text:string,version:number}>,
 *   systemCatalog?:(()=>string|undefined)|undefined,
 *   modelConfig?: {contextWindowTokens?:number, maxOutputTokens?:number},
 *   session?:any,
 *   store?: {appendRound?: Function, load?:Function, // required pair (issue #78)
 *     appendEvent?:Function}, // optional events channel (issue #1255; run-state 四方法已随 #1261 删)
 *   diagnostics?: {error:(event:object)=>void|Promise<void>},
 *   onRound?: (record:object) => void,      // 观察者（issue #173 PR-B）：抛错/rejected Promise 均被隔离
 *   onJudge?:(info:JudgeEvent) => void,     // 观察者（issue #173 PR-B）：抛错被隔离
 *   onToolResult?: (name:string, result:string, metadata?:object) => any,
 *   onPersistenceError?: (error:Error) => void,
 *   onFoldSummary?: ((payload: object) => void | Promise<void>)|undefined,
 *   onObserverError?: (error:Error, context:{channel:string, runId?:string, parentRunId?:string, type?:string, round?:number, toolName?:string, method?:string, reason?:string}) => void, // `runId`/`parentRunId` 由记账口统一注入（没传就不编字段）；`reason` 只出现在引擎主动上报的通道上（`transcript_write`）
 *   signal?: AbortSignal,
 *   onDelta?: (chunk:string) => void,       // 观察者（issue #173 PR-B）：抛错被隔离
 *   onReasoningDelta?: (chunk:string) => void, // 同上
 *   onToolCall?: (fragment:object) => void, // 同上
 *   onUsage?: (usage:object) => void,       // 同上
 *   onEvent?: (event:LoopEvent) => void,    // 观察者（issue #173 PR-B）：抛错被隔离（启动期直调路径同口径）
 * }} options
 *
 * Per-option notes (behaviour defaults and boundaries). These are prose, deliberately
 * **outside** the `{{ … }}` type literal: TypeScript's JSDoc type parser rejects a
 * standalone `//` line inside an inline object type and silently degrades the whole
 * `options` parameter to `any` (issue #213 R4 — this exact silent fallback is what
 * left the single most host-facing type of the package untyped). A trailing `//` on a
 * property line is safe; a comment line of its own is not. Grouped by the option.
 *
 * `provider` / `executeTool` (why both are declared optional):
 *   The assembly-port route supplies them (`assemblyPort.provider` /
 *   `assemblyPort.tools.executeTool`), and since issue #519 giving the same key twice throws at
 *   startup — so a host that passes `assemblyPort` must **not** write them at the call site.
 *   Declaring them required made the published type surface refuse the only legal assembly-port
 *   call (measured: `tsc --strict` answered TS2322 for `provider: undefined` and a missing-properties
 *   error, TS2739, for a call with neither key). The fine-grained route is still guarded at startup: a missing
 *   `provider.chat` / `chatStream` or `executeTool` throws with the key named.
 *
 * `config.input.wrapup`:
 *   Defaults to true (omit = enabled). ERIX_NO_WRAPUP_INSTRUCTION=1 env overrides even an
 *   explicit wrapup:true — either off disables the whole protocol.
 *
 * `config.run.outputHygiene`:
 *   When enabled, tool results larger than `limit` characters are **stubbed in the context
 *   view and the full text is not retained anywhere** (issue #1266, P9): the result keeps its
 *   first `limit` characters plus an engine stub saying how long the output was, and the tail is
 *   discarded on the spot. There used to be an archive channel (a per-round record key holding
 *   the byte-faithful full outputs, retired in issue #1266) — it is **gone**, so there is nothing
 *   to retrieve the full text from.
 *   A transcript store is still required (gate below): with no ledger the run keeps no auditable
 *   trace that the truncation happened at all. Defaults to enabled when a
 *   store is present; pass false to opt out. Default limit: 15% of the host-provided
 *   contextWindowTokens clamped to [8192, 100000], else 4096; an explicit limit wins.
 *
 *   A second, round-level layer (issue #32 #2) chains onto the per-result limit:
 *   the combined inline cost of one round's tool results is capped at
 *   clamp(0.30 x budgetTokens, 16000, 200000) **estimated tokens** (estimateTokens,
 *   stub text and per-result framing included; intercepted control results excluded,
 *   failed results counted). Budget base is the engine's existing budgetTokens
 *   (computeBudget / context.budgetTokens) — no second window source. Admission is
 *   incremental in arrival order: results keep declaration order and ids, nothing is rewritten after its
 *   round record, so resume semantics are unchanged.
 *   The layer is off when budgetTokens is absent or outputHygiene is false.
 *
 * `writeToolNames` / `writeToolPathKeys` / `maxTokenContinuations`（引擎内部默认值，不是宿主旋钮）:
 *   They are engine-internal defaults, not host-configurable leaves (issue #229 retired the three
 *   `config.run.*` leaves: no host ever passed them, so they were internal defaults mis-exposed as
 *   knobs). `writeToolNames` defaults to ["writeFile", "edit"] (DEFAULT_WRITE_TOOL_NAMES in
 *   src/reflection/judge.js — the single truth shared by this default, the normalizeToolNameSet
 *   fallback below, and the judge timeline; issue #191 added `edit`); `writeToolPathKeys` defaults to
 *   ["path", "file_path"]; `maxTokenContinuations` defaults to 3. Writing `config.run.<name>` is now
 *   an unknown leaf and throws at startup.
 *
 * `config.run.stallDetection`:
 *   {window:4, mode:"consecutive"} (the entire window must hold the same signature);
 *   ERIX_STALL_MODE overrides the mode unless the option is explicitly false.
 *
 * `config`:
 *   issue #497（S2）：`config` 是一棵**嵌套命名空间**，叶子是既有顶层扁平键的别名（别名 = schema
 *   路径，叶子名逐字等于顶层键名，唯一例外是 `input.messages` → `initialMessages`）。七个分组
 *   **就是**这七个：`input` / `run` / `tuning` / `timing` / `folding` / `guard` / `metadata`
 *   （schema 见 `CONFIG_NAMESPACE_SCHEMA`（`src/loop/config-namespace.js`）；写错组名启动即抛）。
 *   同名时 `config.*` 赢，扁平键继续接受；两种写法给了**不同的值**时发一条
 *   `config_override_conflict`（`conflicts: [{ path, key }]`，只带路径与键名）。装配口的
 *   `policy.config` 与调用级 `config` 同时在场时取值仍是「后写者胜、整棵覆盖」，但逐叶冲突走
 *   同一条事件（复审 R4）——只写在被覆盖那棵树里的叶子会被丢掉，别把它当逐叶合并用。
 *   能力面（`provider` / `executeTool` / `store` / `modelConfig` / `assemblyPort` /
 *   `signal` / 状态源 / 回调出口 / `finalGuard` / `deliverables` …）写进 `config` 一律启动即抛
 *   并点名该键。
 *   **`config` 里不许有函数值**（#498 S4a）：整棵树逐节点扫，函数一律启动即抛并点名完整路径
 *   （`config.folding.context.onBeforeFold`），报错说清规范之家（`capabilities.hooks.<name>` /
 *   `capabilities.checks.deliverables` / `capabilities.ports.<slot>` — since #498 S4c the third tier
 *   names the real destination, e.g. `config.timing.retry.sleepImpl` ⇒
 *   `capabilities.ports.sleepImpl`).
 *   `runId` / `cwd` / `tools` 是配置面（`config.run.runId` / `config.run.cwd` /
 *   `config.input.tools`）：它们是字符串标量 / 工具声明数组，而「`config` 子树过 JSON round-trip
 *   等值」要求能力面只剩函数/端口对象（见 `src/loop/config-namespace.js` 文件头约束 3 / 4）。
 *   **不透明 per-run 载荷的家（#551 裁决甲）是 `config.folding.context.session`**——折叠壳的**保留键**，
 *   引擎把它作为 `context.session` 交给 `executeTool`。`config.metadata.*` 装的是引擎**按字段名**读的
 *   宿主数据（`expert` / `user` / `task` / `requestId` / `toolContext` / `model` / `modelMetadata`），
 *   所以它**不是**载荷的家：写 `config.metadata.session` 会被拒，判词直接点名折叠壳那个键。
 *   顶层 `session` 是**身份容器**（`session.id` / `session.modelSlot` / `session.initialMessages`），
 *   不是第二个载荷入口。
 *
 * `capabilities`:
 *   issue #498 (S4a / S4b / S4c): the capability container, treated **exactly like `config`** (same
 *   pre-check phase, same "container beats flat" precedence, same conflict event). Three groups:
 *   · `hooks` — the canonical home of the **16 host callbacks** (`onEvent` / `onObserverError` /
 *     `onPersistenceError` / `onRound` / `onJudge` / `onToolResult` / `onDelta` / `onReasoningDelta` /
 *     `onToolCall` / `onUsage` / `onFoldSummary` / `finalGuard` / `onReflection` / `onBeforeFold` /
 *     `onAfterFold` / `stubFor`; see `CAPABILITY_HOOK_NAMES`
 *     (`src/loop/capabilities-namespace.js`)) **plus** the function form of the one remaining
 *     polymorphic knob (`recoveryHint`, see `CAPABILITY_POLYMORPHIC_HOOK_NAMES`; `protectedMessage`
 *     was retired by #898). Every `hooks`
 *     value must be a function (that is not relaxed for it);
 *   · `checks` — deliverables checks (`deliverables`, each entry `{name, check}`, `check` a function);
 *   · `ports` — infrastructure / strategy implementations the engine **dereferences or calls**
 *     (#498 S4c): `sleepImpl` / `judgeProvider` (a callable or a `{chat}` object) / `strategy` (a
 *     strategy object). The difference from `hooks`: a port slot may be an object, a hook must be
 *     callable.
 *   The flat top-level spellings of the 12 observer channels / `finalGuard` / `deliverables` **keep
 *   working** (the published 0.26 surface; this release removes none of them); the eight leaves added
 *   by this slice (`ports.*` and
 *   `hooks.{onReflection,onBeforeFold,onAfterFold,stubFor,recoveryHint}`) have **no**
 *   top-level flat alias (they never were top-level options) — which is why none of them ever entered the allowlist.
 *   Unknown sub-keys (`capabilities.hoks` / `capabilities.check` / `capabilities.ports.sleeplmp`) and
 *   "given but wrong shape" all throw at startup with the full path named. The `config.observers`
 *   group is gone entirely (0.27 was never published ⇒ zero cost).
 *
 * `onToolResult`:
 *   改写钩子（非纯观察者）：返回值会替换工具结果。抛错/rejected Promise 被隔离，
 *   fallback 是【保留引擎原始执行结果】后继续跑——改写/脱敏逻辑必须在本 hook 内自防（issue #173 PR-B）
 *
 * `onObserverError`:
 *   统一观察者错账户（issue #173 PR-B）：第二参带出错通道与定位上下文。channel 恒存在，取值
 *   "onEvent"|"onRound"|"onToolResult"|"onJudge"|"onDelta"|"onReasoningDelta"|"onToolCall"|"onUsage"；
 *   宿主传了 runId 时每条上报都带 runId（并行多 run 的宿主靠它归因）；其余字段按通道附送
 *   （type/round/toolName/method）。本回调同步抛错时退到 console，不影响 run
 *
 * 宿主观察者回调的统一语义（issue #173 PR-B，行为放宽 = semver minor）：
 *   1. 九个宿主观察者回调——八条通道 onEvent / onRound / onToolResult / onJudge / onDelta /
 *      onReasoningDelta / onToolCall / onUsage，加上一条不承诺异步的错账户 onObserverError
 *      自身（它炸了退到 console）——抛错后一律「记一笔、继续跑」：经
 *      onObserverError(error, {channel, runId?, ...}) 报告，run 的 termination 不因观察者抛错
 *      而改变（旧行为：onEvent/onRound/onToolResult 会杀 run、onJudge 静默吞）。onEvent 的两条
 *      启动期直调诊断路径（model_metadata_missing / persistence_capability_degraded）同口径。
 *   2. 抛错不是控制流。要终止 run 请 `signal.abort()`（抛出的错误带 #180 载荷），
 *      或依靠引擎自身的治理/失败裁决；宿主不得依赖回调抛错来中止或降级 run。
 *   3. 回调必须**同步返回**。async 回调的 rejected Promise 仅在被 await 的两个通道
 *      （onRound、onToolResult）上承诺隔离；其余通道（含 onEvent）只接同步 throw，
 *      开异步回调请自带 try/catch。
 *   4. 观察者错误是 best-effort：不落持久化错误账本（`delivery_failure` 不覆盖它们），
 *      宿主应自己计数 onObserverError；`onToolResult` 是数据改写钩子，其异常 fallback 为
 *      保留原始结果（详见 docs/host-consumer-contract.md「Observer callback errors」）。
 *   5. 不在这条通道里的宿主回调各有各的错误口径，别外推：`executeTool`（工具错误）、
 *      `onPersistenceError`/`diagnostics.error`（持久化账本 + delivery_failure）、
 *      `finalGuard`（核验状态）、`reflection.onReflection`（仍按未隔离处理，抛错杀 run）。
 * @returns {Promise<{
 *   finalText:string, finalTextFallback?:boolean, // issue #476：终稿是引擎兜底文案（收尾问过仍无正文）时出现且为 true，否则**缺席**
 *   finalTextShape?:{textualizedToolCall:true, marker:string}, // issue #862：终稿正文是一段**被文本化的工具调用**（模型把 tool call 吐进了 content）时出现；**缺席 = 未命中**（绝不写 false，与 finalTextFallback 同口径）；marker = 命中的那条特征原文
 *   messages:object[],
 *   transcript:object[],
 *   rounds:number,
 *   truncated:boolean,
 *   termination:{
 *     reason:"end_turn"|"no_tool"|"stall"|"max_rounds_cap"|"judge_done"|"continuation_exhausted"|"final_guard_unverified"|"aborted"|"failed"|"run_id_not_fresh"|"run_id_occupancy_unknown",
 *     // issue #1263（评审二轮 P3）：`run_id_occupancy_unknown` 是运行时真会发出的第 12 个 reason（恢复行
 *     // 那张表读不准 ⇒ 占用未知 ⇒ 新起被拒），漏在联合里 ⇒ 宿主按返回类型 narrow 时接不住。
 *     // 两个 `run_id_*` 与 `persistence_failed` 一样**只在抛错路径**出现（`fail()` 之后还 `throw`），
 *     // 列进来是为了让 `catch` 侧读 `error.termination.reason` 的类型也接得住；
 *     // `persistence_failed` 至今不在这个联合里（既存缺口，本单不动，见 issue #1263 收尾报告遗留）。
 *     detail?:string,
 *     errorCode?:string,   // issue #176：仅 reason==="failed" 携带（根因 KitError.code，探不到则 "unknown"）
 *     usage?:object,       // issue #180：仅 reason==="aborted" 携带，与抛出的 error.usage 同一个对象
 *     rounds?:number,      // issue #180：仅 reason==="aborted" 携带
 *     partial?:boolean     // issue #180：reason==="aborted" 时恒为 true
 *   },
 *   verification:{status:"verified"|"unverified"|"skipped"|"error", reason?:string, detail?:string},
 *   runState?:object,
 *   usage:{input_tokens:number, output_tokens:number, cacheRead?:number, cacheWrite?:number},
 *   modelUsage:{input_tokens:number, output_tokens:number, cacheRead?:number, cacheWrite?:number},  // issue #438：run 累计里主模型自己的那份（含续写每一发）
 *   engineUsage:{input_tokens:number, output_tokens:number, cacheRead?:number, cacheWrite?:number}, // issue #438：run 累计里引擎自发起的调用那份（judge / 归一化 / 折叠摘要 / 强制收尾）
 *   compactionStats:{compacted:boolean, foldedRounds:number, tokensBefore:number, tokensAfter:number, layers:object, userTurnGuard?:string, userTurnGuardChannel?:string}[]
 * }>}
 */
export async function runToolLoop(options) {
  // 选项规范化（形状/未知键白名单 + 未知键建议 + assemblyPort 合并）已外提到
  // src/loop/option-normalization.js（issue #177 刀1）；检查次序不变：
  // 形状检查 → 未知键检查 → assemblyPortOptions → 显式值合并（`!== undefined` 才覆盖）。
  const {
    assemblyPort,
    explicitOptions,
    effectiveOptions,
    configConflicts,
    capabilitySlots,
  } = await normalizeRunToolLoopOptions(options);

  const {
    provider,
    system,
    // issue #926：这里原本还解构一个 `cacheStablePrefix = true`。它开关的是 Anthropic 缓存断点
    // 打标（`markStablePrefix` / `markTailCacheBoundary`），随协议适配器一起退役。
    wrapup = true,
    initialUserMessage,
    initialMessages,
    tools = [],
    outputHygiene,
    writeToolNames = DEFAULT_WRITE_TOOL_NAMES,
    writeToolPathKeys = ["path", "file_path"],
    executeTool,
    replayPolicy = "per-tool-declaration",
    // issue #409 需求②：引数解析失败 ⇒ 不执行该工具（默认），判词经 `is_error` 的 `tool_result`
    // 回给模型。`"execute"` 是显式回退，行为逐字等于 #409 之前。
    invalidArguments = "reject",
    // issue #1127：控制文案语言。`"auto"`（缺省）按 task brief 判，中文简报 ⇒ 文案与今天逐字相同。
    controlTextLanguage = "auto",
    maxRounds = 8,
    cacheCapable = false,
    toolResultTtl,
    toolResultFoldMinTokens = TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT,
    maxTokens,
    temperature,
    topP,
    timeoutMs,
    deadlineMs,
    reflection,
    stallDetection = { window: 4, mode: "consecutive" },
    retry = false,
    completion = { signals: [], maxNoToolRounds: 3 },
    finalGuard,
    finalGuardMaxRetries = 2,
    finalGuardTimeoutMs = 30_000,
    // issue #386 切片 3：预算类停机上的补跑开关。**默认 `false`** ⇒ 不传时行为与今天逐字一致
    // （这一条会改停机时的行为，不是纯加法；默认关让升级风险为零，宿主侧启用放在切片 4）。
    finalGuardExtend = false,
    // issue #386 切片 2：宿主声明的交付物判据（引擎在每次 guard 调用前核一遍）。
    deliverables,
    maxTokenContinuations = 3,
    context,
    todoStateProvider,
    semanticStateProvider,
    // issue #1093（M4）：每轮重算的 system 追加段（目录段）：`() => string | undefined`。
    systemCatalog,
    modelConfig,
    modelMetadata,
    model,
    expert,
    user,
    task,
    session,
    requestId,
    toolContext,
    store,
    persistence,
    runId,
    parentRunId,
    cwd,
    resume = false,
    onRound,
    onJudge,
    onToolResult,
    onPersistenceError,
    onFoldSummary,
    diagnostics,
    onObserverError,
    signal,
    stream = false,
    onDelta,
    onReasoningDelta,
    onToolCall,
    onUsage,
    onEvent,
  } = effectiveOptions;
  // #498 S4c: the nine capability leaves that have **no flat alias** (see
  // `CAPABILITY_SLOT_DESTINATIONS` in `src/loop/capabilities-namespace.js`). They are the canonical
  // home of behaviour carriers that used to live in a nested shell slot (`retry.sleepImpl`,
  // `reflection.judge.provider`, `context.strategy`, `reflection.onReflection`,
  // `context.{onBeforeFold,onAfterFold,stubFor,recoveryHint}`). Expansion hands them
  // over on this side channel instead of inventing flat keys, so the top-level allowlist stays at 67;
  // every consumption point below resolves `capabilityPorts.X ?? shell.X` (the container wins, the
  // same direction `config.*` wins over the flat key).
  const capabilityPorts = capabilitySlots?.ports ?? {};
  const capabilityHooks = capabilitySlots?.hooks ?? {};
  // issue #753 C1: the host-steer turn hook. A **nested-slot** capability leaf
  // (`capabilities.hooks.nextUserTurn`, registered in `CAPABILITY_SLOT_DESTINATIONS` with the
  // `reflection` shell, no top-level flat alias): unlike the observer hooks **its return value
  // becomes a message the model reads**. Consumer: `injectHostSteerTurn` below, called once per
  // round at the round boundary.
  const nextUserTurnHook = capabilityHooks.nextUserTurn;
  // The five capability hooks whose legacy home is a `context` sub-key (not `onReflection`, which
  // lives in the `reflection` shell). Resolved once so the two consumers below cannot drift:
  // `resolveCompactionStrategy` (name-form strategies read `recoveryHint` / `stubFor`) and
  // `compactionContext` (which `compactOptions` copies the fold hooks out of).
  const foldHookValue = (name) => capabilityHooks[name] ?? context?.[name];
  const capabilityFoldHooks = {};
  for (const name of CAPABILITY_CONTEXT_HOOK_NAMES) {
    if (capabilityHooks[name] !== undefined) capabilityFoldHooks[name] = capabilityHooks[name];
  }
  const resolvedToolResultTtl = toolResultTtl === undefined && cacheCapable === true
    ? 0
    : toolResultTtl ?? TOOL_RESULT_TTL_DEFAULT;
  // #551 (#545 discipline): the `typeof session === "object"` test that used to sit here could
  // never be false. The semantic phase runs earlier (`assertSemanticOptionValues` inside
  // `normalizeRunToolLoopOptions`, above) and `collectSessionContainerProblems` refuses every
  // non-object `session` on **both** routes, so by this line "session is an object" is already
  // guaranteed — the criterion was permanently true. The live discriminator is **presence**: a
  // session container means the direct route must satisfy the assembly-port member contract.
  const fineGrainedPortShape = assemblyPort === undefined && (
    session !== undefined
    || Object.hasOwn(explicitOptions, "modelConfig")
    || typeof modelConfig?.resolve === "function"
  );
  const startupMissing = collectLoopCapabilitiesMissing({
    provider,
    executeTool,
    modelConfig,
    session,
    fineGrainedPortShape,
    hasExplicitModelConfigOverride: assemblyPort !== undefined
      && explicitOptions.modelConfig !== undefined,
  });
  if (startupMissing.length > 0) {
    throw new TypeError(`assembly port is missing methods: ${startupMissing.join(", ")}`);
  }
  let resolvedModelConfig = modelConfig;
  if (typeof modelConfig?.resolve === "function") {
    resolvedModelConfig = await modelConfig.resolve(session?.modelSlot);
  }
  if (!Number.isSafeInteger(maxRounds) || maxRounds <= 0) {
    throw new TypeError("maxRounds must be a finite positive integer");
  }
  if (replayPolicy !== "always-replay" && replayPolicy !== "per-tool-declaration") {
    throw new TypeError('replayPolicy must be "always-replay" or "per-tool-declaration"');
  }
  // issue #409：只认两个字面量。显式错型不许静默折成默认值——「要不要执行一个引数写坏的调用」
  // 是宿主的安全决策，猜错的代价是工具带着假参数跑起来。
  if (invalidArguments !== "reject" && invalidArguments !== "execute") {
    throw new TypeError('invalidArguments must be "reject" or "execute"');
  }
  // issue #1093（M4）：与 `tools` 同构——`systemCatalog` 是一个**每轮重算**的函数，产出一段追加在
  // 固定 system 之后的文本（目录段）。缺省（不是函数）⇒ system 逐字不变（固定形态）。
  const systemAugmenter = typeof systemCatalog === "function" ? systemCatalog : undefined;
  if (systemCatalog !== undefined && systemAugmenter === undefined) {
    throw new TypeError("systemCatalog must be a function returning a string or undefined");
  }
  // ── 工具面簇外提（`tool-surface.js`，issue #1146）──────────────────────────────────────────
  // 建面仍在**这一行**：`tools` 的 `replay` 校验（以及首轮 / 启动那一次解析，#1091 F6）必须 fail-loud
  // 且早于后面的所有选项校验与任何宿主端口被调用。对象属性都是**当前轮**值（读点调用时取值）。
  // `metadata` 到预算段才定稿 ⇒ 传 getter，窗口上限那个 getter 只在那之后才被读。
  const toolSurface = createToolSurface({ tools, metadata: () => metadata });

  const persistenceMode = persistence ?? (store === undefined ? "none" : "required");
  if (persistenceMode !== "none" && persistenceMode !== "required") {
    throw new TypeError('persistence must be "none" or "required"');
  }
  // issue #386 切片 1：`cwd` 是**纯透传**选项（只进 `finalGuard` payload），所以这里只校类型。
  // 引擎不解释它：不 chdir、不校验目录存在、不把它拼进任何路径。`undefined`（未提供）与
  // `""`（提供了空串）必须可区分——缺省时 payload 里根本不写 `cwd` 键。
  if (cwd !== undefined && typeof cwd !== "string") {
    throw new TypeError("cwd must be a string");
  }
  // issue #386 切片 2：`deliverables` 的校验必须**早于**任何宿主端口被调用（与其它选项同一口径），
  // 且校验结果就是后续唯一被读的那一份（`undefined` = 未声明 ⇒ 下面所有分支都走「今天」的路）。
  const resolvedDeliverables = normalizeDeliverables(deliverables);
  // issue #386 切片 3：`finalGuardExtend` 只接受布尔。`undefined`（未提供）已由解构默认值折成
  // `false`，所以这里拒的是 `null` / 数字 / 字符串这类显式错型——静默当 truthy 处理会让
  // 「补跑」这个**会改停机行为**的开关被 `"false"` 这种写法意外打开。
  if (typeof finalGuardExtend !== "boolean") {
    throw new TypeError("finalGuardExtend must be a boolean");
  }
  // 输出卫生（issue #1266）：全文归档通道（旧轮记录上的那一个键）已删，超限尾部当场丢弃——这里保留
  // 「必须有 store」的闸口，理由换了：没有账本就没有任何可审计的地方记下「这一条被截过」，
  // 桩本身也只是模型上下文里一句会随会话消失的话。闸口行为不变（不静默放宽宿主契约）。
  if (outputHygiene !== undefined && outputHygiene !== false
    && (outputHygiene === null || typeof outputHygiene !== "object"
      || Array.isArray(outputHygiene))) {
    throw new TypeError("outputHygiene must be false or an object like { limit: 4096 }");
  }
  if (
    outputHygiene && outputHygiene !== false
    && outputHygiene.limit !== undefined
    && (!Number.isSafeInteger(outputHygiene.limit) || outputHygiene.limit <= 0)
  ) {
    throw new TypeError("outputHygiene.limit must be a positive integer");
  }
  const outputHygieneCapable = store !== undefined && persistenceMode !== "none";
  if (outputHygiene && outputHygiene !== false && !outputHygieneCapable) {
    throw new TypeError("outputHygiene requires a transcript store (the truncation has no auditable trace without one)");
  }
  const outputHygieneEnabled = outputHygiene !== false && outputHygieneCapable;
  const archivedOutputs = [];
  const persistenceRequired = persistenceMode === "required";
  // issue #1274 评审 P2#4：`appendMessage` 是**必需**方法（`validateTranscriptStore` 在
  // `persistence:"required"` 下于循环开始前就拦），所以下面那条「缺能力回落」只服务**绕过装配
  // 校验手注 store + 可选持久化**那一格。这里记下**循环开始时**的能力面，是为了把另一种情形
  // 分开：方法**跑中途消失**（同一个 store 实例上被删 / 换了原型）不是「宿主本来就带不动」，
  // 而是一种缺陷 ⇒ 仍写旧形状行（一行正文不丢）**并且**报出来，不静默退回轮通道。
  const messageChannelCapableAtStart = typeof store?.appendMessage === "function";
  if (persistenceRequired) {
    const missingMethods = validateTranscriptStore(store);
    if (missingMethods.length > 0) {
      throw new TypeError(
        `required persistence store is missing methods: ${missingMethods.join(", ")}`,
      );
    }
  }
  const retryOptions = retry && typeof retry === "object" ? retry : null;
  const retryAttempts = retryOptions === null
    ? 0
    : Number.isInteger(retryOptions.attempts)
      ? Math.max(0, retryOptions.attempts)
      : 2;
  const backoffBaseMs = Number.isFinite(retryOptions?.backoffBaseMs)
    ? Math.max(0, retryOptions.backoffBaseMs)
    : 1500;
  const backoffMaxMs = Number.isFinite(retryOptions?.backoffMaxMs)
    ? Math.max(0, retryOptions.backoffMaxMs)
    : 10000;
  // #498 S4c: `capabilities.ports.sleepImpl` is the canonical home of the timer injection point,
  // and since issue #498 S3 (timing slice) it is the **only** host-reachable spelling: the flat
  // `retry` spelling is refused by the name gate (its home is `config.timing.retry`), and a
  // function inside `config.timing.retry` is refused by the "config holds data only" rule. #520
  // removed the `retryOptions?.sleepImpl` term that used to sit in the middle of this chain: no
  // producer could reach it (the producer sweep is in that issue), so it was a dead read. The
  // `?? defaultSleep` fallback is load-bearing: without it a run that retries with no injected
  // timer would call `undefined` (pinned by `test/loop-option-gate-496.test.js` D③).
  const sleepImpl = capabilityPorts.sleepImpl ?? defaultSleep;
  // issue #896 §3-C（PR #969 复审①）：把 `capabilities.ports.recallProvider` 端口透传进**工具上下文**
  // （下方 `baseToolContext`），让显式挂载的 `recall_ask` 工具能在调用点拿到它——本轮接线的核心
  // （断线即不通过：`recall_ask` 从 `request.context.recallProvider` 读端口）。口径同 `judgeProvider` 端口。
  const recallProviderPort = capabilityPorts.recallProvider;
  // issue #177 刀5：runToolLoop 可变状态收口对象（闭包 `let` → 显式状态对象，分组迁入）。
  // 初值与语义与原 `let` 逐字一致（`foldedThrough` 原初值就是数字 `0`，不是 `false`）：
  // 【A 轮次记账 + 一次性去重标记】`rounds` / `foldedThrough`（原 :1235 / :1237，双计数器口径
  //   见下方 issue #32 #8 原注释；与仍留在闭包里的 `budgetRounds` 是两个不同语义，**没有**合并）、
  //   `modelMetadataNoticeSent` / `runOutcomeEmitted`（#182 / #165 去重标记，原 :749 / :846）。
  // 【B 本轮进度 / stall 判定】`toolExecutedThisRound`（原 :647）、`hadToolUse`（原 :1488，
  //   初值由 `hasToolUseInMessages(messages)` 现算，求值点仍留在原声明处，见下方那条赋值）、
  //   `stallStreak` / `lastStallSignature`（原 :1175 / :1176）。
  // 声明点取本组已迁入符号里最早的**可读点**之前（原 `toolExecutedThisRound` 的声明处）：
  // 后到的四个符号在原声明点之前没有任何语句能读到（逐符号 `rg` 核过），把它们从 TDZ 变成
  // 已初始化不改变可观察行为；其余声明（含 `emitEvent` 在 `notifyModelMetadataMissing` 下方
  // 这个次序）一行没动。
  // 【C resume 尾队列】`resumePendingTools` / `resumeTailMessages` 与 `resumeTranscriptStart`。
  /** @type {{ rounds: number, foldedThrough: number, maxTokensToolUseStreak: number, modelMetadataNoticeSent: boolean, runOutcomeEmitted: boolean, toolExecutedThisRound: boolean, hadToolUse: boolean, stallStreak: number, lastStallSignature: any, resumePendingTools: any[], resumeUnledgeredToolResults: any[], resumeTailMessages: any[], resumeToolResultRowKey: string|undefined, resumeTranscriptStart: number|undefined, runStateVersion: number, runStateAvailability: any, todoState: any, semanticState: any, currentRunState: any, ttlInjectArmed: boolean, ttlInjectConsumed: boolean, lowBudgetInjectFired: boolean, roundRunStateInject: { lowBudget: boolean, request: boolean, persist: boolean, remainingRounds: number, injections: number }|undefined, deliverableBlindEmitted: boolean, foldedRoundCount: number, navigationRecordCount: number, board: string, boardEvents: { type: string, detail: string, round: number }[], lowBudgetPrompted: boolean, toolErrorCount: number, aggregateBudgetHit: boolean, lastToolCall: { summary: string, streak?: number }|undefined, budgetBelowWorkingSetStreak: number, currentTerminationReason: string, readLoopPayload: () => { usage: any; rounds: number; finalText: string }, verificationReader: () => any, judgeRecordCorrelation: Record<string, any>, judgeRecordCount: number, roundJudgeEnabled: boolean, roundJudgeFailures: number, wrapupNormalizationEnabled: boolean, judgeInterceptCount: number, interceptJudgeDecision: any, messageSeqByRound: Map<number, number>, usage: { input_tokens: number, output_tokens: number, cacheRead?: number, cacheWrite?: number }, latestApiInputTokens: number|undefined, latestApiEstimatedTokens: number|undefined, finalText: string, declaredFindings: any, roundStopReason: string|undefined, roundOutputTokens: { round: number, outputTokens: number }[] }} */
  const runLoopState = {
    rounds: 0,
    foldedThrough: 0,
    // issue #1192（新格）：**跨轮**连续「`max_tokens` 截断且响应里已带 `tool_use`」的次数。
    // 与轮内那个局部计数 `tokenContinuationCount` 是两回事：本格跟的是「连续几轮都只能把本轮
    // 作废」，本轮丢弃 +1、下一轮正常（`tool_use` / `end_turn` / 纯文本续写补完）清零；连续
    // `continuationLimit` 次 ⇒ `continuationExhausted` ⇒ 既有 `continuation_exhausted` 终局。
    // **跨 resume 不延续（有意）**：resume 是宿主显式续跑，计数按本次执行重新起算（持久化它是
    // run-state 形状改动，本单不做）。
    maxTokensToolUseStreak: 0,
    modelMetadataNoticeSent: false,
    runOutcomeEmitted: false,
    toolExecutedThisRound: false,
    hadToolUse: false,
    stallStreak: 0,
    lastStallSignature: null,
    // 【C resume 尾队列】（初值与语义与原闭包 `let` 逐字一致）
    resumePendingTools: [],
    resumeUnledgeredToolResults: [],
    resumeTailMessages: [],
    // 工单 261021（第三刀·恢复只认账本）：崩溃轮里那条已落盘的 `tool_result` 聚合消息的首片行 key，
    // 由 `restoreResume` 从账本读出；补跑跑出来的结果靠 `partOf` 接回它（见 resume 补跑段）。
    resumeToolResultRowKey: undefined,
    // 工单 261021（第二刀·写侧）：轮内消息序号计数器（`round → 下一个可用 seq`）；`seq` 从 0 单调递增，
    // 写进展见 `appendMessageRowToTranscript`，读侧口径见 `src/store/message-rows.js`。
    messageSeqByRound: new Map(),
    // 【C resume 尾队列（续）】无初值格子：原 `let X;` 的初值就是 undefined，逐字保住。
    resumeTranscriptStart: undefined,
    // 【D run-state 可用性】`runStateVersion`（原 :1188）与 `runStateAvailability`（原 :1193）——
    //   两个**有初值**的格子，初值逐字原样搬（`0` 与 `{ status: "available" }`）：版本号的起点决定
    //   落盘 run-state 的 `stateVersion` 与 semantic stale 判定基准，availability 的起点决定「未发生
    //   校验失败」时渲染出的 `stateAvailability.status`，两者都是可观察行为，不做任何「顺手归一」。
    //   TDZ：原声明点（:1188/:1193）就是这两个符号的全文件首次出现（逐符号 `rg -n '\b<符号>\b'` 数过：
    //   9 行 / 6 行，全部在声明之后），提先初始化不可观察。
    runStateVersion: 0,
    runStateAvailability: { status: "available" },
    // 【D run-state 可用性（续）】`todoState`（原 :1195）、`semanticState`（原 :1196）、`currentRunState`
    //   （原 :1192）——三个**无初值**的格子：原 `let X;` 的初值就是 `undefined`，此处显式写 `undefined`，
    //   不拿 `null`/`0` 假冒——“provider 还从未被调用过”与“调用了但返回 null”在多处判定上是两种语义：
    //   `termination.js:272` 的 `ctx.currentRunState === undefined` 决定终局载荷是否携 `runState`，
    //   `semanticState` 的 `if (semanticState && …)` 假值短路、`todoState` 的 `todo:` 字段在
    //   `createDeterministicRunState` 里对 `undefined` 与 `null` 的渲染也不同。
    //   `currentRunState` 的 TDZ：原 :1192 声明，但 `fail()`（原 :917 定义的闭包）在原 :922-926 就读取它；
    //   逐行核过 `fail(` 的**调用点**只有原 :1462 与 :3230，两者都晚于 :1192（`fail` 是本函数私有闭包，
    //   不可能被外部提前调），故在「任何可观察时点」读到的仍是 `undefined`，提先初始化不可观察。
    todoState: undefined,
    semanticState: undefined,
    currentRunState: undefined,
    // 【E 轮内量】`ttlInjectArmed`（原 :1210）、`ttlInjectConsumed`（原 :1211）、`lowBudgetInjectFired`
    //   （原 :1212）——三个**有初值**的格子，初值逐字原样搬（三个都是 `false`），不做任何「顺手归一」：
    //   它们是 TTL 首折注入（通道 B）与低预算注入的「各只消费一次」旗标，起点若是 `true` 就等于
    //   首轮直接宣称「已消费过」，本次 run 的 run-state 注入形状整段消失，属可观察行为。
    //   三格都**没有任何 ctx 访问器**（纯闭包状态：写者只有 `recordCompactionLayer` 回调、注入判定
    //   分支与 resume 后的重置段，读者只有注入判定表达式），故本组只改读写点前缀、无访问器形状问题。
    //   TDZ：原声明点（:1210/:1211/:1212）就是这三个符号的全文件首次出现（逐符号
    //   `grep -nE "(^|[^.a-zA-Z0-9_])<符号>\b"` 数过：6 / 4 / 5 行，全部落在声明之后），提先初始化不可观察。
    ttlInjectArmed: false,
    ttlInjectConsumed: false,
    lowBudgetInjectFired: false,
    // issue #872（新格，纯观测面）：**本轮**是否真的发生了 run-state 注入、走的哪条通道。
    //   写者只有注入决策点（`persistInject || requestInject` 为真的那一轮、`compactBeforeRound`
    //   内写一次），读者只有 `round_end` 发射点；圈顶随 `roundStopReason` 一族复位为
    //   `undefined`（缺席 = 本轮没注入 ⇒ `round_end` 不写 `runStateInject` 键，绝不写 `false`，
    //   与 #476 `finalTextFallback` / #862 `finalTextShape` 同一条口径）。初值 `undefined`
    //   逐字是「还没进过任何一轮」；它**不参与任何判定**——本格只为观测面存在，注入行为
    //   （阈值、内容、轮次）逐字不动，与上面三格的「各只消费一次」门无耦合。
    roundRunStateInject: undefined,
    // issue #862（新格）：本 run 是否已经发过那条 `final_text_textualized_tool_call`
    //   告警。**one-shot 旗标**，与上面三格同族（本次进程的现场，不是跨 resume 的
    //   持久判据）：它只被 `termination.js` 的终局面读写一次，而 resume 之后本来就会
    //   重跑收尾、终局也重新做一次 ⇒ 不需要入账，也不需要进 resume 后的重置段
    //   （重置段只服务注入旗标）。初值 `false` 逐字是「本 run 还没发过」；起点若是
    //   `true` 就等于首条告警静默消失。
    finalTextShapeEmitted: false,
    // issue #881（新格）：本 run 是否已经发过那条 `deliverable_blind`（交付物判据这次**判不了**）。
    //   与上一格同族的 **one-shot 旗标**：读与写都只在 `termination.js` 的 `callFinalGuard` 里，而
    //   那个函数按 `guardAttempt` 1..3 反复调（guard 判 revise ⇒ 模型补做 ⇒ 下一轮再调）——不设旗标
    //   就是 3 条。初值 `false` 逐字是「本 run 还没说过判不了」；起点若为 `true` 就等于首条静默消失。
    //   它是本次进程的现场，不是跨 resume 的持久判据（resume 重跑会重新问 guard，本来就该再有一次
    //   机会说一次）⇒ 不入 run-state、也不进 resume 后的重置段（重置段只服务注入旗标）。
    deliverableBlindEmitted: false,
    // 【E 轮内量（续）】`foldedRoundCount`（原 :1204）与 `navigationRecordCount`（原 :1205）——两个
    //   **有初值**的累计计数器，初值逐字原样搬（都是 `0`）：它们的值经 `createDeterministicRunState` 的
    //   `foldedRounds:` / `navigationRecords:` 两个键落盘并渲染进模型可见的 run-state 文本，起点不是装饰。
    //   ⚠ 两个**跨符号近名陷阱**原样保住：① 写入点 `+= foldedRounds` 里的 `foldedRounds` 是当轮折叠数的
    //   局部量，与本格 `foldedRoundCount` 是两个符号；② `navigationRecord`（局部量）与本格只差后缀。
    //   ⚠ 对象键名 `foldedRounds:` / `navigationRecords:` 与符号名**不同名**（是 run-state 的导出选项键，
    //   宿主/持久化契约），只改值、不改键。访问器只有一对（`restoreResume` 的 ctx 对象），形状原样。
    //   TDZ：原声明点（:1204/:1205）就是这两个符号的全文件首次出现（逐符号
    //   `grep -nE "(^|[^.a-zA-Z0-9_])<符号>\b"` 数过：7 / 7 行，全部在声明之后），提先初始化不可观察。
    foldedRoundCount: 0,
    navigationRecordCount: 0,
    // 白板（第一刀）：本 run 现状整块 + 拒收审计。初值 = 无板（空串）/ 无事件（不注入、不落盘）。
    board: "",
    boardEvents: /** @type {{ type: string, detail: string, round: number }[]} */ ([]),
    lowBudgetPrompted: false,
    toolErrorCount: 0,
    // issue #386 切片 3：**单轮聚合输出预算**是否已经撞过线（本 run 内一旦为真就不再复位）。
    // 写者只有 `toolExecutorContext.markAggregateBudgetHit`（聚合层把某条工具输出归档/stub 化时记账），
    // 读者只有 guard 补跑桥的预算闸——它回答「再补一轮会不会继续撕输出预算」。
    // 初值 `false` 逐字照「未发生过」；不入 run-state（它只影响本次进程的补跑决定，
    // 而配额本身已经由 `governorState.guardExtensionUsed` 落盘，不需要第二个跨 resume 判据）。
    aggregateBudgetHit: false,
    // issue #608：run-state 的 `last=` 游标（最近一次工具调用的摘要 + 同入参连击次数）。
    // 写者只有工具循环（每个 `tool_use` 块一次，`advanceLastToolCall`），读者只有 `refreshRunState`
    // → `createDeterministicRunState`。初值 `undefined` 逐字是「本 run 还没调过工具」：
    // 那一格整格缺席，旧档 / 未调工具的 run 渲染逐字不变。不跨 resume 恢复（游标是本次 run 的现场）。
    lastToolCall: undefined,
    // issue #608：**预算不足的循环计数**——连续多少次折叠尝试都是「工作集 > 预算 且模型在重读同一入参」。
    // 只在 `compactBeforeRound` 里读写；达 `WORKING_SET_LOOP_ATTEMPTS` 才走显式劣化（见那里的注释）。
    budgetBelowWorkingSetStreak: 0,
    // 【E 轮内量（四）】`currentTerminationReason`（原 :1213）——**有初值**的格子，初值 `"running"` 逐字
    //   原样搬（它是 run-state `termination.reason` 的起点，也是「本次 run 还没结束」这个语义的唯一表示）。
    //   ⚠ 两处写在 `fail()` 里，位置**早于**原声明点（原 :941 / :965，声明在原 :1213）：迁移前它们读的就是
    //   那个尚未执行的 `let`，靠的是「`fail()` 的调用点全部晚于声明」。TDZ 复证（当前行号，别引用旧刀结论）：
    //   `fail(` 的调用点只有 `:1528`（`restoreResume` 的早退 catch）与 `:3298`（主 try/catch），跨文件两处是
    //   `resume-manager.js:272`（经 `restoreResume` 实参，`await restoreResume({...})` 在 `:1366`）与
    //   `termination.js:310` 的 `ctx.fail(...)`（`terminationManager` 在 `:2130` 才建出来）——全部晚于本状态
    //   对象的声明点（`:673`），也晚于原 `let` 的声明点 ⇒ 任何可观察时点读到的值不变，提先初始化不可观察；
    //   搬进 `:673` 的对象之后，`fail()` 里的两次写反而**不再有** TDZ 暴露面。
    //   ⚠ run-state 的导出键名是 `terminationReason:`（与符号名不同名），只改值；`terminationContext` 上
    //   `get/set currentTerminationReason` 是唯一一对访问器（`get currentRunState` 那种「只有 get」的形状这里没有）。
    currentTerminationReason: "running",
    // 【F-1 治理记账（M1）】`readLoopPayload`（原 :955）与 `verificationReader`（原 :965）——
    //   两个**函数型**格子，即 issue #180 / #165 的「可变槽位」手法：`fail()`（调用点 `:1563`
    //   与 `:3333`）里 `:1563` 这一次（`restoreResume` 的 catch）**早于**两处接管赋值（`:1596` /
    //   `:1613`），必须读到**默认桩**
    //   ——`usage` 全 0 / `rounds: 0` / `finalText: ""`，以及 `verificationReader()` 返回
    //   `undefined`（于是 `emitRunOutcome` 的条件展开 `:1016` 不写 `verification` 字段）。⇒ 初值
    //   **不许**写成 `undefined`：源码里**没有** `typeof readLoopPayload === "function"` 这类守卫
    //   （`grep` 现在唯一的一行命中就是本注释自己），`:1067` / `:1011` 是**裸调用**，格子非
    //   函数就是 TypeError；也不许照抄 `termination.js` 的 `typeof … === "function"` 风格。
    //   ⚠ 一律「属性 + 箭头函数」，**不是方法简写**——`test/loop-callback-this.test.js` 钉住
    //   「loop 回调以 `this === undefined` 调用」，方法简写会把 this 绑到这个状态对象上。
    //   ⚠ 接管闭包读 `runLoopState.rounds`（`:1596`）：本组是第一个「格子的值引用同一状态对象
    //   其它格」的形状（A–E 无先例）；读发生在**调用时**，那时 `:673` 早已初始化完，无 TDZ。
    //   TDZ：原声明点（`:955` / `:965`）就是这两个符号的全文件首次出现（逐符号
    //   `grep -nE "(^|[^.a-zA-Z0-9_])<符号>\b"` 数过：4 / 3 行，全部落在声明之后），提先初始化不可观察。
    readLoopPayload: () => ({
      usage: { input_tokens: 0, output_tokens: 0 },
      rounds: 0,
      finalText: "",
    }),
    verificationReader: () => undefined,
    // 【F-1 治理记账（M2）】`judgeRecordCorrelation`（原 :982）与 `judgeRecordCount`（原 :983）。
    //   `judgeRecordCorrelation`（issue #165）同样是**晚接管**格子：初值是纯函数
    //   `judgeRecordFields({ runId })`（`judge-record.js`，只铺 runId、探不到模型就不写字段），
    //   模型名要等 provider/模型配置与 reflection 段解析完才可得 ⇒ 接管赋值仍在原位置（`:1242`）。
    //   初值可提先：`runId` 在 `:507` 解构、全文件**无任何再赋值**（`grep -nE "runId *=[^=]"` 空），
    //   `judgeRecordFields` 是 `:62` 的 import ⇒ 在 `:673` 求值与在原声明点求值**取到同一个值**。
    //   ⚠ 两处**展开读点**（`emitRunOutcome` 的 `...runLoopState.judgeRecordCorrelation` 与
    //   `emitJudge` 的 `{ ...runLoopState.judgeRecordCorrelation, ...info }`）同样是读点，
    //   不许漏——展开不是属性访问，看着像但它是一整格的浅拷贝。
    //   `judgeRecordCount`：初值 `0` 逐字原搬；⚠ `emitRunOutcome` 里原先是**对象简写**
    //   `judgeRecordCount,`，加前缀会**改键名** ⇒ 必须写成 `judgeRecordCount: runLoopState.judgeRecordCount`；
    //   `+= 1` 留在 `emitJudge` 内 `typeof onJudge !== "function"` 早退**之后**的原分支里
    //   （宿主没挂 `onJudge` 就不计数——这条计数口径是 run_outcome 的公开字段）。
    //   TDZ：原声明点（`:982` / `:983`）就是这两个符号的全文件首次出现（逐符号
    //   `grep -nE "(^|[^.a-zA-Z0-9_])<符号>\b"` 数过：3 / 3 行，全部落在声明之后），提先初始化不可观察。
    judgeRecordCorrelation: judgeRecordFields({ runId, parentRunId }),
    judgeRecordCount: 0,
    // 【F-2 治理开关】`roundJudgeEnabled`（原 :1202）、`roundJudgeFailures`（原 :1209）、
    //   `wrapupNormalizationEnabled`（原 :1256）——三格都是**运行期可关断**的治理开关与其失败计数：
    //   roundJudge 连续失败到 `roundJudgeFailureLimit`（const，现 :1236，**不是**本格的一分子）就
    //   永久关断（`:3100`/`:3146` 两处 `= false`），wrapup LLM 归一化失败一次就关断（`:3017`），
    //   `roundJudgeFailures` 在 judge 判成功后复位为 `0`（`:3114`）——三处写点都是真行为，不是死存储。
    //   ⚠ `roundJudgeEnabled` / `wrapupNormalizationEnabled` 的**初值不在这里**：它们读 `:1227` 的
    //   `const reflectionEnabled`、`:1263` 的 `const wrapupEnabled` 与 `:1222` 的 `effectiveReflection`，
    //   这三个 const 全部声明在**本字面量之后** ⇒ 把初值提进来不是「不可观察」而是 **TDZ
    //   `ReferenceError` 直接抛错**。故走 `hadToolUse` 先例：此处只放**占位 `false`**，真值在原声明
    //   位置（现 `:1233` / `:1292`）赋值，赋值点仍早于各自的全文件首读点（`:3092` / `:2975`）。
    //   `roundJudgeFailures` 的初值是常量 `0`，无 TDZ 问题，逐字原搬进字面量。
    roundJudgeEnabled: false,
    roundJudgeFailures: 0,
    wrapupNormalizationEnabled: false,
    // 【F-2 双 ctx 拦截记账】`judgeInterceptCount`（原 :1228，初值是常量 `0` ⇒ 直接进字面量，无 TDZ）
    //   与 `interceptJudgeDecision`（原 :1229，**无初值** ⇒ 显式写 `undefined`）。
    //   这两格在 orchestrator 内**没有任何裸读写点**，全部经**两个 ctx 对象上的四枚访问器**
    //   （`restoreResume` 入参 ctx 一对，现 `:1585`–`:1596`；`toolExecutorContext` 一对）被跳文件读写：
    //   工具执行器读写 `judgeInterceptCount` 与 `interceptJudgeDecision`；
    //   `:416` 与 `:516` 复位 `= 0`、`:424` 判 `ctx.interceptJudgeDecision === undefined`、
    //   `:425` 写入 decision；`resume-manager.js:227` 用已执行工具数给计数播种。
    //   ⚠ `interceptJudgeDecision` 的 `undefined` **本身就是语义**：`:424` 那一判是「本轮尚未
    //   拦到扩轮决策」的跳文件判据，不能拿 `null` / `{}` 假冒初值（那会让扩轮决策被丢弃）。
    //   ⚠ 四枚访问器一对都不许删、不许只改一半：只委托一处，另一对会在原 `let` 被删后踩
    //   `ReferenceError`（静默断链，不是红测试）。
    judgeInterceptCount: 0,
    interceptJudgeDecision: undefined,
    // 【G provider 面（issue #246 第 1 步）】`usage` / `latestApiInputTokens` / `latestApiEstimatedTokens`
    //   / `finalText` / `declaredFindings` / `roundStopReason` 六格原本是
    //   `runToolLoop` 里的闭包 `const`/`let`，由 `providerContext` 上五对手写 get/set 加
    //   一枚只读 getter（`usage`）转发给 `src/loop/provider-runner.js`。本刀把**存储**搬进本状态对象，
    //   转发面改由 `makeStateView()` 按显式字段清单生成（接线点见 `providerContext` 字面量之后）。
    //   初值逐字原搬：`usage` 是 `{ input_tokens: 0, output_tokens: 0 }`，**对象身份**是契约——
    //   provider-runner 用 `ctx.usage.input_tokens = …` 原地累加它，每次新建对象就是行为变化；
    //   `finalText` 是 `""`；其余四格原 `let X;` 的初值就是 `undefined`，
    //   显式写出来（不拿 `null` 假冒「未发生」）。
    //   TDZ：六个符号的原声明点就是它们在文件里的**首次出现**（逐符号 `grep` 数过：之前的命中
    //   只有 JSDoc 与 `fail()` 的默认桩字面量，都不是对该符号的读取），故提先初始化不改变任何
    //   可观察时点读到的值；`fail()` 早退路径读的是 `readLoopPayload` 的可变槽位（默认桩仍是
    //   `{ usage: 0, rounds: 0, finalText: "" }`），与这六格无关。
    usage: { input_tokens: 0, output_tokens: 0 },
    latestApiInputTokens: undefined,
    latestApiEstimatedTokens: undefined,
    finalText: "",
    declaredFindings: undefined,
    roundStopReason: undefined,
    // issue #437 观测面（纯加法，不改任何行为）：**逐轮输出账**，每元素 `{ round, outputTokens }`，
    // 每轮收尾追加一条、同一轮重试/续写累加到同一条，只留最后 32 条（与 compactionStats 同窗口口径）。
    // 此前逐轮输出只活在闭包 `roundUsage`（每轮清零）与轮记录 `record.usage` 里——**不进 run state**，
    // 事后无法从 `state.json` 查「每轮输出了多少」。本格补的就是这一层可事后查的账。
    roundOutputTokens: [],
  };
  const errorLedger = createErrorLedger();

  const reportPersistenceError = async (error, event) => {
    // 账本 = 权威记录：失败无条件入账，不依赖 sink 是否送达。
    errorLedger.record({
      port: event.port,
      operation: event.operation,
      phase: event.phase,
      fatal: event.fatal,
      error,
    });
    if (typeof onPersistenceError === "function") {
      try {
        await onPersistenceError(error);
      } catch (observerFailure) {
        errorLedger.recordDeliveryFailure({ event, error: observerFailure });
      }
    }
    if (typeof diagnostics?.error === "function") {
      try {
        await diagnostics.error(event);
      } catch (sinkError) {
        // 事件通道自身降级必须留痕：sink 抛错 → 账本记 delivery_failure（评审修正 1/遗漏面）。
        errorLedger.recordDeliveryFailure({ event, error: sinkError });
      }
    }
  };
  // #109 第2步：通用持久化失败报告桥——宿主端口（notes 等）写失败的唯一入账通道。
  // 引擎不认识 notes：宿主只报 port/operation/phase/error；非致命（继续 + 事件 + 账单）。
  // 经 executeTool context 注入，宿主调它即可获得与 transcript 同构的事件/账单/observer 链路。
  const reportHostPersistenceFailure = async (info = {}) => {
    const event = persistenceErrorEvent({
      port: typeof info.port === "string" && info.port !== "" ? info.port : "host",
      operation: typeof info.operation === "string" && info.operation !== ""
        ? info.operation
        : "unknown",
      phase: typeof info.phase === "string" && info.phase !== "" ? info.phase : "write",
      runId,
      parentRunId,
      sideEffect: info.sideEffect,
      error: info.error,
      fatal: false,
    });
    await reportPersistenceError(info.error, event);
  };
  // issue #173 PR-B：观察者回调抛错的唯一记账口。九个观察者通道（onEvent / onRound /
  // onToolResult / onJudge，以及流式 onDelta / onReasoningDelta / onToolCall / onUsage）的
  // 宿主异常一律经此上报后**继续跑**，不再改写 run 的终局（要终止 run 请 signal.abort()）。
  // context 至少带 {channel}（回调名）与定位所需的最小上下文（type/round/toolName），宿主据此
  // 分流与计数。best-effort 语义不变：宿主 onObserverError 自己抛错时退到 console，绝不二次抛出。
  const reportObserverError = (error, context = {}) => {
    const channel = typeof context?.channel === "string" && context.channel !== ""
      ? context.channel
      : "unknown";
    // runId 在记账口统一注入而不是各通道自己拼：宿主（touwaka / erix-station）并行跑多个 run，
    // 拿不到 runId 的观察者错误无法归因。没传 runId 时不编造字段。
    const detail = {
      ...(runId === undefined ? {} : { runId }),
      // issue #617（P0）：子 run 发起者关联与 runId 同口径统一注入（没传就不编字段）。
      ...(parentRunId === undefined ? {} : { parentRunId }),
      ...context,
      channel,
    };
    if (typeof onObserverError === "function") {
      try {
        onObserverError(error, detail);
        return;
      } catch (reportError) {
        console.error("Observer error reporter failed:", reportError);
      }
    }
    console.error("Observer callback error:", error, detail);
  };
  // issue #78：可选 run-state capability 缺失时跳过对应持久化，只发一次诊断事件（不每轮刷屏）。
  const skippedCapabilityMethods = new Set();
  const notifyCapabilitySkipped = (method) => {
    if (skippedCapabilityMethods.has(method)) return;
    skippedCapabilityMethods.add(method);
    // 直接用 onEvent（函数参数，任何时点可用）；emitEvent 的 const 定义在下方，
    // restoreResume 早于它执行，不能引用。
    // issue #173 PR-B 边界③：这条直调路径绕过 emitEvent，因此隔离防护在此本地复刻一份，
    // 口径与 emitEvent 完全一致（同一 reportObserverError、同一 channel:"onEvent" 上下文）。
    try {
      onEvent?.({
        type: "persistence_capability_degraded",
        runId,
        ...(parentRunId === undefined ? {} : { parentRunId }),
        method,
        detail: `store does not implement ${method}; the corresponding persistence is skipped for this run`,
      });
    } catch (hostError) {
      reportObserverError(hostError, {
        channel: "onEvent",
        type: "persistence_capability_degraded",
        method,
      });
    }
  };
  // issue #497（S2）：`config` 与同名扁平键同时给了**不同的值**时 config 赢，且必须让宿主看见
  // （范围 2：冲突不许静默）。复审 R4：装配口 `policy.config` 与调用级 `config` 两个源同时在场时
  // 也一样——取值仍是「后写者胜、整棵覆盖」，但逐叶冲突走**同一条事件、同一套字段**
  // （`conflicts: [{ path, key }]`），否则同一棵树的两种来源会比「扁平 vs config」更静默。
  // issue #498（S4a）：第二个容器 `capabilities` 走同一条出口——`capabilities.hooks.<name>` 与同名
  // 扁平回调都给了不同的值 ⇒ 同一条事件、同一套字段，只是 path 形如 `hooks.onEvent`。
  // 不新增事件类型是刻意的：载荷说的是「一个旋钮两个真相来源」，path 说明是哪个容器。
  // 与上面两条启动期诊断同口径：直调 `onEvent`（`emitEvent` 定义在
  // 下方，引用会踩 TDZ），本地复刻隔离防护。与它们不同的是本事件**只可能在启动期发生一次**，
  // 所以不需要去重标记。载荷只带路径与键名（值可能是函数/大对象，不进事件）。
  const notifyConfigOverrideConflicts = () => {
    if (configConflicts.length === 0) return;
    try {
      onEvent?.({
        type: "config_override_conflict",
        runId,
        ...(parentRunId === undefined ? {} : { parentRunId }),
        conflicts: configConflicts,
        detail: "config.* / capabilities.hooks.* win over the same-named flat option (the flat key is"
          + " still accepted), and a call-level config or capabilities tree overrides the assembly port's"
          + " policy.config / policy.capabilities as a whole tree; every leaf that both sources set to"
          + " different values is listed in conflicts",
      });
    } catch (hostError) {
      reportObserverError(hostError, {
        channel: "onEvent",
        type: "config_override_conflict",
      });
    }
  };
  notifyConfigOverrideConflicts();
  // issue #182：预算元数据缺失时本 run 的压缩总开关不进入（budgetTokens 未定义 → overBudget 恒
  // false）、单轮聚合输出预算（#120）整体关闭、输出截断上限退回 4096，而此前全链路零告警
  // （真机 92 轮 run compaction=0）。一次性诊断事件让宿主能在验收/CI 里直接断言「我的装配是否
  // 把压缩关掉了」；去重与直调 onEvent?.() 的风格照抄上方 notifyCapabilitySkipped（同样绕开
  // 定义在下方的 emitEvent，本事件在启动期预算推导段触发，引用会踩 TDZ），每 run 最多一条。
  // 同理，detail 引用的 outputHygieneLimit 也在下方声明：本函数的唯一调用点在它之后，更早调用会踩 TDZ。
  // `modelMetadataNoticeSent`（#182 去重标记）已迁入上方 `runLoopState`（issue #177 刀5-A）。
  const notifyModelMetadataMissing = () => {
    if (runLoopState.modelMetadataNoticeSent) return;
    runLoopState.modelMetadataNoticeSent = true;
    // detail 前三句是 issue #182 约定的固定原文（宿主可直接断言）；输出上限一句按实际解析值
    // 说真话——显式 outputHygiene.limit 或只带了 contextWindowTokens 时并不是 4096。
    // issue #173 PR-B 边界③：同 notifyCapabilitySkipped，直调路径本地复刻 emitEvent 的隔离防护。
    // 去重标记先置位：宿主抛错也视作「本 run 已发过」，保证事件恰好一条。
    try {
      onEvent?.({
        type: "model_metadata_missing",
        runId,
        ...(parentRunId === undefined ? {} : { parentRunId }),
        detail: "contextWindowTokens/maxOutputTokens unavailable; compaction and aggregate output"
          + " budget are disabled for this run;"
          + (outputHygieneLimit === 4096
            ? " output limit falls back to 4096"
            : ` output limit resolves to ${outputHygieneLimit}`),
      });
    } catch (hostError) {
      // runId 由 reportObserverError 统一注入，此处不重复拼。
      reportObserverError(hostError, {
        channel: "onEvent",
        type: "model_metadata_missing",
      });
    }
  };
  // ADR-022 §4（可选端口）：宿主 store 没有 `appendFold` ⇒ 折叠只写轮记录（今天的旧行为），
  // 但**必须可检测**：一次性 `store_folds_channel_absent` 诊断（不许静默）。去重与直调
  // `onEvent` 的风格照抄上方 `notifyModelMetadataMissing`（同样绕开定义在下方的 `emitEvent`，
  // 避免踩 TDZ）；每 run 最多一条。
  let foldsChannelAbsentNotified = false;
  /**
   * @param {"appendFold" | "loadFolds"} [missingMethod] 缺的是**哪一端**（评审二轮 P1：只有写端、
   *   没有读端的 store 同样算「通道没接住」——续跑的合并读拿不到 `loadFolds` 就把通道当空）。
   */
  const notifyFoldsChannelAbsent = (missingMethod = "appendFold") => {
    if (foldsChannelAbsentNotified) return;
    foldsChannelAbsentNotified = true;
    // ④（非静默降级的真正保证）：先落进 run state 的 `deterministic` 层（`storeFoldsChannelAbsent`），
    // 再发 `onEvent`。`onEvent` 缺席（宿主没注册 listener）时事件会静默丢失，但 run state 里仍查得到。
    governorState.storeFoldsChannelAbsent = true;
    try {
      onEvent?.({
        type: "store_folds_channel_absent",
        runId,
        ...(parentRunId === undefined ? {} : { parentRunId }),
        method: missingMethod,
        detail: `store does not implement ${missingMethod} — the folds channel needs BOTH \`appendFold\``
          + " and `loadFolds` to be durable; this run's folds therefore keep the durable fallback on the"
          + " round record (`foldedFacts`, the pre-#1284 shape) — the fact stays readable after a restart,"
          + " but it is one row per round and is not the channel's twelve-column shape",
      });
    } catch (hostError) {
      reportObserverError(hostError, {
        channel: "onEvent",
        type: "store_folds_channel_absent",
        method: missingMethod,
      });
    }
  };

  // PR #971 终验：`appendFold` 存在但**这次写不成**（fail-closed）——与「宿主没实现」是两件事，
  // 所以走独立诊断码 `store_folds_channel_write_failed`；同样先落 run state 再发事件。
  let foldsChannelWriteFailedNotified = false;
  /** @param {unknown} error */
  const notifyFoldsChannelWriteFailed = (error) => {
    if (foldsChannelWriteFailedNotified) return;
    foldsChannelWriteFailedNotified = true;
    governorState.storeFoldsChannelWriteFailed = true;
    try {
      onEvent?.({
        // 事件 `type` 必须是 `LoopEvent.type` 联合里已有的那个（新增 type 要同步联合与分级表）；
        // 所以这里复用 `store_folds_channel_absent` 这一族，靠 `code` 区分「没实现」与「这次写不成」。
        type: "store_folds_channel_absent",
        code: "store_folds_channel_write_failed",
        // issue #1178(b)：与同族 `store_folds_channel_absent` 事件同口径补 `runId` / `parentRunId`
        // （`parentRunId` 缺席就不写键，保持「无事实不写键」）。
        runId,
        ...(parentRunId === undefined ? {} : { parentRunId }),
        method: "appendFold",
        detail: "appendFold did not persist this fold (failed closed, or the fold carries no"
          + " cut_round); the fold keeps its durable fallback on this round's record"
          + " (`foldedFacts`, the pre-#1284 shape) so the fact is not lost — but it never reaches the"
          + " folds channel, so channel readers and `loadFolds()` will not see it",
        error: error instanceof Error ? error.message : String(error),
      });
    } catch (hostError) {
      reportObserverError(hostError, {
        channel: "onEvent",
        hook: "persistence_degraded",
        detail: "host onEvent threw while reporting a folds-channel write failure",
      });
    }
  };
  /**
   * @param {string} method store 方法名
   * @param {...any} args 交给 store 的原样参数
   * @returns {Promise<boolean>}
   */
  const persistClassified = async (method, ...args) => {
    if (!persistenceRequired) return false;
    if (typeof store?.[method] !== "function") {
      notifyCapabilitySkipped(method);
      return false;
    }
    const phase = method === "appendRound"
      // issue #1274（阶段 3-a-2）：`appendMessage` 与轮记录同属账本侧的只追加通道（正文换了个
      // 容器，排障现场没变）⇒ phase 同走 `transcript`。
      || method === "appendMessage"
        ? "transcript"
      // issue #769：恢复行与轮记录同属账本侧的只追加通道 ⇒ phase 同走 `transcript`。
      // issue #769 R4：`clearRecoveryRows` **另开一格** —— 它发生在 fresh start，坏的是「清盘」这一步，
      // 与「账本少写了一行」是两种排障现场；phase 仍点名当前失败的账本操作。
      : method === "appendRecoveryRow"
        ? "transcript"
        : method === "clearRecoveryRows"
          ? "recovery_rows_clear"
          // issue #1261（store v2 阶段 2-d）：快照写 / 状态标记两个方法连同 `run_state` 这一格
          // phase 一并退役 —— 快照通道没了，`persist()` 服务的只剩账本侧的只追加通道。
          : "transcript";
    // issue #1261（评审二轮 finding 1）：`appendEvent` 与 `appendRound` **同一口径**。
    // `refreshRunState()` 的主调用点在轮记录 `appendRound` 之前（本文件 :6693 vs :6880），
    // 所以事件写失败同样可能落在「工具副作用已发生、轮记录尚未提交」的窗口里；那时
    // 报 `not_started` 会让宿主以为整轮可安全重放，实际工具已经跑过。
    // issue #1274：`appendMessage` 同一条判据——正文行正是落在那个窗口里（工具执行期逐条成型），
    // 拿 `not_started` 报出去会把「工具已跑、轮未提交」误报成整轮可重放。
    const sideEffect = method === "appendRound" || method === "appendEvent" || method === "appendMessage"
      ? (runLoopState.toolExecutedThisRound ? "executed_uncommitted" : "not_started")
      : "not_started";
    let lastError;
    for (let attempt = 0; attempt <= retryAttempts; attempt += 1) {
      throwIfAborted(signal);
      try {
        await store[method](...args);
        return true;
      } catch (error) {
        lastError = error;
        if (attempt >= retryAttempts) break;
        const delay = Math.min(
          backoffMaxMs,
          backoffBaseMs * (2 ** attempt),
        );
        await sleepImpl(delay, signal);
        throwIfAborted(signal);
      }
    }
    const event = persistenceErrorEvent({
      operation: method,
      phase,
      runId,
      parentRunId,
      sideEffect,
      error: lastError,
    });
    await reportPersistenceError(lastError, event);
    throw makePersistenceFailure({
      operation: method,
      phase,
      sideEffect,
      runId,
      error: lastError,
      event,
      errorLedger,
    });
  };
  const persist = async (method, ...args) => persistClassified(method, ...args);
  // ── issue #1257（store v2 阶段 2-b）→ #1261（2-d）：不可重算事实 → `events` 通道 ──────────────
  // 唯一写点是下面 `refreshRunState` 里那一句。issue #1261 起这条通道是**唯一来源**（`.state.json`
  // 快照已删，双写结束），因此也不再有「这条事件比快照新吗」的判据——账本的追加序就是真值序。
  // 事实清单、`eventKey` 规则
  // （`<kind>:<该 kind 单调计数>`）、以及「只在值真变了时才写」的比较，全部在
  // `src/loop/run-state-events.js`（读侧共用同一份词表）。
  //
  // 口径与 `persist()`（即 `persistClassified`）**一致**（issue #1261 阶段 2-d 评审①）：
  //   · **写失败致命**：走 `persist("appendEvent", …)` ⇒ 同一条重试链，耗尽即
  //     `makePersistenceFailure`（`persistence_failed`）。快照那一腿已随通道删除，事件行没有
  //     兜底者，少一行就是永久丢掉这件事实 ⇒ 不再「辅助通道抖动不判失败」。
  //   · **能力缺席响亮**：缺 `appendEvent` 由 `persistClassified` 发一条
  //     `persistence_capability_degraded`（装配期已把 events 列为必需面，这里只兜住运行中被删）。
  //   · **序号由读侧播种**：续跑时按 `loadEvents` 里该 kind 的**最大序号**接上计数（见
  //     `restoreResume` 的 `seedRunStateEvents`），否则续跑后第一行就会拿已存在的键去撞
  //     （同键异 payload ⇒ `TranscriptDedupConflictError`）。
  let eventWriteFailure = null;
  // 本批已落盘的事件行数（写失败时挂到错误上）。writer 的语义是「捕获单条失败后继续尝试
  // 同批其余行、整批结束后才交回首个失败」⇒ 失败时**已成功的行不回滚**，这是事实而非 bug；
  // 但错误里必须说清「这一批有几行已经落了」，否则宿主只能靠重放幂等去猜。
  let eventRowsWrittenThisBatch = 0;
  const runStateEvents = createRunStateEventWriter({
    // 与轮记录同一条写通道：重试、响亮降级、耗尽抛 `makePersistenceFailure`。
    appendEvent: async (record) => {
      await persist("appendEvent", runId, record);
      eventRowsWrittenThisBatch += 1;
    },
    onWriteError: (error) => {
      // writer 会把同批其余行写完再交回这里：先记账（→ `deterministic.unpersisted`），
      // 再留下首个失败由 `appendRunStateEvents` 原样抛出 ⇒ 这次 run 判 `persistence_failed`。
      eventWriteFailure ??= error;
      errorLedger.record({
        port: "transcript",
        operation: "appendEvent",
        phase: "transcript",
        fatal: true,
        error,
      });
    },
  });
  /**
   * 把 `runLoopState.currentRunState` 里**变了**的不可重算事实追加进 events 通道。
   * @returns {Promise<any[]>} 本次写出去的事件行（能力缺席 ⇒ `[]`）
   */
  const appendRunStateEvents = async () => {
    if (!persistenceRequired) return [];
    // 递进**未截断**的白板拒收列表（`deterministic.boardEvents` 是 `slice(-8)` 的窗口：8 条
    // 「窗口没变」与「又新增一条一样的」不可分辨，评审 P2）。
    eventRowsWrittenThisBatch = 0;
    const written = await runStateEvents.syncRunState(runLoopState.currentRunState, {
      boardEvents: runLoopState.boardEvents,
    });
    if (eventWriteFailure !== null) {
      const failure = eventWriteFailure;
      eventWriteFailure = null;
      const writtenBeforeFailure = eventRowsWrittenThisBatch;
      eventRowsWrittenThisBatch = 0;
      // 已落盘不回滚：把数字原样交给宿主（additive 字段，同 `makePersistenceFailure` 的处理，
      // 走 `Object.assign` 以免 `--checkJs` 棘轮多背一条交叉类型）。
      throw Object.assign(failure, { eventRowsWrittenBeforeFailure: writtenBeforeFailure });
    }
    return written;
  };
  // issue #180（方案 A）：抛错路径的终局载荷来源。fail() 在累计量声明之前也可能被调用
  // （ctx 构建的早退 catch，那时 usage/finalText 还在 TDZ），所以这里用可变槽位持有读取器，
  // 累计量就绪后由下方赋值接管；未接管前按「无用量 = 0」交付，保证字段形状恒成立。
  // `readLoopPayload`（原 :955）与 `verificationReader`（原 :965）这两个可变槽位已迁入上方
  // `runLoopState`（issue #177 刀5 F-1）：默认桩在 `:673` 的字面量里，接管赋值仍留在原位置
  // （`usage`/`finalText` 就绪处与 `verification` 就绪处），早退 fail() 读到的仍是默认桩。
  // issue #165：judge 记录的关联字段（runId + 模型标识）与 run 级 outcome 汇总。
  // 沿用 #180 `readLoopPayload` 的可变槽位手法：模型名要等 provider/模型配置与 reflection 段
  // 解析完才可得（下方 `judgeRecordCorrelation` 在那里接管），`verification` 则到累计量声明区才存
  // 在（早退 catch 时还在 TDZ），所以未就绪时一律「不写字段」而非写假值。
  // `judgeRecordCorrelation`（原 :982）与 `judgeRecordCount`（原 :983）已迁入上方 `runLoopState`
  // （issue #177 刀5 F-1）：默认值在 `:673` 的字面量里，接管赋值仍留在下方原位置（`:1242`）。
  // `runOutcomeEmitted`（#165 去重标记）已迁入上方 `runLoopState`（issue #177 刀5）。
  // run 级 outcome 汇总走既有 onEvent 通道（新增事件类型 `run_outcome`，不新增回调）：
  // `onJudge` 的 payload 语义是「一条 judge 决策」，把终局裁决塞进去会让宿主按决策计数/过滤
  // 的代码静默跑偏。宿主回调抛错经 reportObserverError 记账（#173 PR-B 统一口径：一切观察者
  // 抛错都上报、都不改变终局——这条是审计面记录，run 已跑完，宿主日志失败不会让它变 `failed`）。
  const emitRunOutcome = (outcome) => {
    if (typeof onEvent !== "function" || runLoopState.runOutcomeEmitted) return;
    runLoopState.runOutcomeEmitted = true;
    try {
      const verification = outcome?.verification ?? runLoopState.verificationReader();
      onEvent(runOutcomeRecord({
        ...runLoopState.judgeRecordCorrelation,
        ...outcome,
        judgeRecordCount: runLoopState.judgeRecordCount,
        ...(verification === undefined ? {} : { verification }),
      }));
    } catch (hostError) {
      reportObserverError(hostError, { channel: "onEvent", type: "run_outcome" });
    }
  };
  const fail = async (error) => {
    let finalError = error;
    const originalPersistence = persistenceInfoFor(error);
    const initialReason = signal?.aborted ? "aborted" : "failed";
    runLoopState.currentTerminationReason = initialReason;
    if (!originalPersistence && runLoopState.currentRunState?.deterministic) {
      runLoopState.currentRunState.deterministic.termination = { reason: initialReason };
      // issue #1195（PR #1197 复审 B4）：渲染时的白板字符上限跟窗口派生的白板上限同源。
      // issue #1261（2-d）：这里只改内存态与渲染——那份渲染跟着 `fail()` 抛出的错误对象走，
      // 不再往盘上写快照（快照通道已删）。
      runLoopState.currentRunState.rendered = renderRunState(runLoopState.currentRunState, boardRenderOptions);
    }
    const persistenceFailure = persistenceInfoFor(finalError);
    // issue #1263（P1(b)）：**账本非空 + `resume !== true` 的拒绝**既不是「store 写坏了」也不是「未知抛错」。
    // 优先级放在持久化分类**之前**：那个新起本来就是被引擎主动拦下的，就算错误上碰巧带着
    // `operation`/`phase`（实测不会，两个分类器读的是不同的键）也不能被读成 `persistence_failed`。
    // `aborted` 仍最高（与修前一致：信号已置 ⇒ 一切抛错都算 aborted）。
    const notFresh = runIdNotFreshInfoFor(finalError);
    const reason = signal?.aborted
      ? "aborted"
      : notFresh !== undefined
        ? notFresh.reason
        : persistenceFailure === undefined
          ? "failed"
          : "persistence_failed";
    runLoopState.currentTerminationReason = reason;
    // issue #176：reason === "failed" 时把根因分类（error.code，无则 unknown）一并交出，
    // 宿主无需解析 detail 字符串就能按根因分流（#170 裁决表的数据面）。
    const termination = withErrorCode(
      makeTermination(reason, terminationDetailForError(finalError)),
      finalError,
    );
    if (persistenceFailure !== undefined) {
      Object.assign(termination, {
        operation: persistenceFailure.operation,
        phase: persistenceFailure.phase,
        sideEffect: persistenceFailure.sideEffect,
      });
    }
    // issue #1263：那三个是 `persistence_failed` 家族的面，本格**不写**（写了宿主就会按持久化分支排障）；
    // 这里交的是宿主能直接行动的那几份：哪个 `runId`、哪几张表非空（或哪几张读不准）、各几行。
    // 两种拒绝（`run_id_not_fresh` / `run_id_occupancy_unknown`）共用这一处装配，reason 由载荷自己带。
    if (notFresh !== undefined) {
      Object.assign(termination, {
        runId: notFresh.runId,
        nonEmptyChannels: [...(notFresh.nonEmptyChannels ?? [])],
        ledgerRowCounts: { ...notFresh.ledgerRowCounts },
      });
      // 占用未知那一格多带一份「哪几张表读不准」；`run_id_not_fresh` 那一格不许多出这个键（棘轮：
      // 宿主对既有终局的字段面只该看到加法，不该看到凭空的形状变化）。
      if (notFresh.unknownChannels !== undefined) {
        Object.assign(termination, { unknownChannels: [...notFresh.unknownChannels] });
      }
    }
    // issue #180（方案 A）：抛错也要带已累计量——「停止」的 run 在宿主账面上不再是 0。
    // 语义不变：abort 仍然抛错，只是同一个错误对象上多了 usage/rounds/finalText，
    // aborted 时 termination 里同步 {usage, rounds, partial:true}。
    const loopPayload = runLoopState.readLoopPayload();
    const annotated = annotateTermination(
      finalError,
      withTerminationPayload(termination, loopPayload),
      loopPayload,
    );
    // issue #1081：把引擎自有的失败事实补写进 run state（早写只有 {reason}，那时 errorCode 还不存在）。
    // ⚠ 这次写盘的失败**只静默丢弃**（best-effort，权威仍是抛出的错误对象）：盘上缺一份 enrichment
    // 不该让一个已经定性的失败再变一次身。也别照抄早写那条 `finalError = persistenceError`——
    // 此处已在 `withErrorCode` 之后，改它对终局**不生效**（实测：变异后 8 格全绿），它只会让下一个
    // 人以为补写参与终局分类；真把它挪到分类之前，那才会把 failed 变成 persistence_failed。
    const failureFacts = failureFactsForRunState(termination, finalError);
    if (failureFacts !== undefined && runLoopState.currentRunState?.deterministic) {
      Object.assign(runLoopState.currentRunState.deterministic.termination, failureFacts);
      runLoopState.currentRunState.rendered = renderRunState(runLoopState.currentRunState, boardRenderOptions);
      // issue #1261（2-d）：这份补写只进内存态（跟着抛出的错误对象交给宿主）——快照通道已删，
      // 「盘上的错误事实」不再是独立事实源，`deterministic.termination` 的 durable 副本在账本里。
    }
    // issue #165：抛错终局（aborted/failed/persistence_failed）同样留一条 run 级 outcome 记录——
    // 没终局的 run 在 per-model 账面上会被当成「没跑过」。
    emitRunOutcome({
      rounds: loopPayload.rounds,
      termination,
    });
    throw annotated;
  };
  const metadata = modelMetadataFor({
    modelConfig: resolvedModelConfig,
    modelMetadata,
    model,
    provider,
    context,
  });
  // issue #1192：这一发请求**实际**的单次输出上限——`maxTokens`（run 显式给的值）缺省时退到模型
  // 元数据的 `maxTokens` / `maxOutputTokens`（与 `src/providers/openai.js` 的 `req.maxTokens ??
  // defaults.maxTokens ?? defaults.maxOutputTokens` 同一口径：provider 返回对象两格都暴露，只配
  // `maxTokens` 的宿主也算得出真实数值）。只用于把上限的**真实数值**写进 nudge 文案与事件载荷
  // （模型要知道上限才知道该拆多小）；推不出来时那个键缺席，不硬编码一个数。
  // 评审 nit：`modelMetadataFor` 只按 `contextWindowTokens` / `maxOutputTokens` / `budgetTokens`
  // 选候选（`src/loop/budget.js:58-62`）⇒ 只配 `maxTokens` 的 provider 压根不会被选成 `metadata`。
  // 所以最后一格直接读 provider 自己（provider 返回对象两格都暴露，见 `src/providers/openai.js`）。
  const effectiveMaxTokens = Number.isFinite(maxTokens)
    ? maxTokens
    : (Number.isFinite(metadata?.maxTokens)
      ? metadata.maxTokens
      : (Number.isFinite(metadata?.maxOutputTokens)
        ? metadata.maxOutputTokens
        : (Number.isFinite(provider?.maxTokens) ? provider.maxTokens : undefined)));
  // ADR-015：截断阈值按窗口缩放——宿主提供 contextWindowTokens 时取 15% 窗口（夹在 8k–100k），
  // 否则维持 4096（未接模型元数据的宿主行为不变）。显式 outputHygiene.limit 优先级最高。
  const outputHygieneExplicitLimit = outputHygiene && outputHygiene !== false
    ? outputHygiene.limit
    : undefined;
  const outputHygieneWindowTokens = Number.isFinite(metadata?.contextWindowTokens)
    && metadata.contextWindowTokens > 0
    ? metadata.contextWindowTokens
    : undefined;
  // issue #1195：白板预算按窗口派生（`clamp(floor(窗口 × 0.5%), 300, 4000)`，单点在 `src/board-budget.js`）。
  // 窗口缺席 ⇒ `undefined`（下游三处各自退回旧常量 1500 / 1400 兜底，与改前逐字一致）。
  // 三处使用点（run-state 白板闸门、摘要器 `decideBoard` + 提示词里的 `≤N token`、摘要输出上限）全读这
  // 一个变量 ⇒ 同源，不会出现「提示词说 1310、闸门卡 1500」。
  const boardMaxTokens = outputHygieneWindowTokens === undefined
    ? undefined
    : boardBudgetTokensForWindow(outputHygieneWindowTokens);
  // issue #1195（PR #1197 复审 B4）：渲染时的白板字符上限跟这个 token 上限同源（`renderRunStateBoard`
  // 按 `max(6000, 白板上限 × 4)` 算）。窗口缺席 ⇒ 空对象 ⇒ 字符上限逐字退回 6000（旧行为）。
  // 注意：`fail`（上方定义）也读它——但那两只只在 run 跑起来之后才被调到，那时早已初始化。
  const boardRenderOptions = boardMaxTokens === undefined ? {} : { boardMaxTokens };
  const outputHygieneLimit = outputHygieneExplicitLimit ?? (outputHygieneWindowTokens === undefined
    ? 4096
    : Math.min(100000, Math.max(8192, Math.floor(outputHygieneWindowTokens * 0.15))));
  const resolvedWriteToolNames = normalizeToolNameSet(writeToolNames, DEFAULT_WRITE_TOOL_NAMES);
  const resolvedWriteToolPathKeys = Array.isArray(writeToolPathKeys)
    ? writeToolPathKeys.filter((key) => typeof key === "string" && key.trim() !== "")
    : ["path", "file_path"];
  // issue #182：预算元数据齐备性是压缩的隐含总开关——computeBudget 需要 contextWindowTokens 与
  // maxOutputTokens 同时可得，缺一个就推不出 budgetTokens。把它抽成一个判据，推导段与诊断段共用，
  // 避免两处口径漂移。
  const budgetMetadataComplete = metadata?.contextWindowTokens !== undefined
    && metadata?.maxOutputTokens !== undefined;
  // 工具项 `toolDefinitionTokens` 与派生预算的扣减公式在 `tool-surface.js`（`createDerivedBudgetTokensFor`）。
  // issue #682：引擎侧叶子 `config.metadata.modelMetadata.budgetTokens`（显式预算）优先于
  // `computeBudget` 派生。裁决点只有一个（`resolveBudgetTokens`（`src/loop/budget.js`）），
  // 于是「显式值 / 派生 / 关闭」不会再在两处各答一次（#682 的原始缺陷形状）。
  const resolvedBudget = resolveBudgetTokens({
    contextBudgetTokens: context?.budgetTokens,
    // `flag` / `config` 的前半段由宿主（CLI）解析，引擎原样带出；没给就是 `undefined`。
    contextBudgetSource: context?.budgetSource,
    metadata,
  });
  // issue #892：`resolveBudgetTokens` 内部的 `computeBudget` 拿不到工具面（它的调用点在
  // `src/loop/budget.js`，不属本单改动面），所以对「派生」这一支用同一个公式重算一次，把
  // `toolDefinitionTokens` 从预算里扣掉（`computeBudget` 仍是唯一公式之家）。默认 `0` ⇒ 重算
  // 结果与 `resolvedBudget.budgetTokens` 逐字相等；显式预算（宿主声明的总额）不在这里再动。
  // `any` 是**刻意**的（#417 的 strict 棘轮只减不增）：这一格以前由 `let budgetTokens = context?.budgetTokens`
  // 推断成 `any`，下游十来处使用点都按「已判非 undefined」写。收窄成 `number | undefined` 会在那些
  // 使用点新增 strict 错误（本轮不还这笔债），而这里也不该靠 `!` 掩盖——`validateBudget` 就在下一行
  // 做真正的运行期校验。
  // issue #892（copilot 验收 P1）：**「派生」这一支有两条来路**——引擎自己从完整元数据算（下面第一支），
  // 或者宿主/CLI 已经算好了带着 `budgetSource: "derived"` 交进来（`src/loop/budget.js` 的
  // `resolveBudgetTokens` 对 `contextBudgetTokens` 原样返回）。只处理第一支会漏掉第二支：
  // 后者在元数据不齐时**永远拿不到工具项扣减**，折叠判据于是又变回乐观口径。
  // 两条来路都不许各自减一次（`resolveBudgetTokens` 自己从不扣），所以这里按来源**恰好扣一次**。
  const resolvedBudgetTokens = resolvedBudget.budgetTokens;
  // issue #1091（M1）：派生预算收成一个**按当轮工具项重算**的函数（实现与公式在 `tool-surface.js`）：
  // 工具面变了就要重算，不能再拿启动时那份。
  const derivedBudgetTokensFor = createDerivedBudgetTokensFor({
    resolvedBudget, resolvedBudgetTokens, budgetMetadataComplete, metadata,
  });
  // 261128-21（#996 用户裁决）：**谁给参数谁负责**。宿主声明了 `budgetTokens` 就必须自己保证
  // 它能装下——装不下的声明是**永远失败**的配置（模型窗口是硬上限），引擎不替它夹小
  // （夹小 = 宿主永远看不到自己的错），而是在启动期直接拒掉。
  //
  // 判据用**硬上限**，不是 `computeBudget` 的派生值（copilot 复审 #1002 拦下的第一版）：
  // `computeBudget` 额外扣了 `max(2000, 10% 窗口)` 的**估算余量**（framing / 估算偏差），那是
  // 建议值不是物理上限。窗口 262144 / 输出预留 2048 / 无工具时派生值是 233881，但宿主声明
  // 250000（250000 + 2048 < 262144，物理上装得下）会被那一版误拒。
  // 物理上限 = 窗口 − 输出预留 − 工具定义：`messages` 估算要与 `budgetTokens` 比，
  // 而请求里还带 `payload.tools`（#892：工具定义从来没算进估算）与 `maxOutputTokens` 的生成位。
  // 元数据不全或不是安全整数 ⇒ 判不了 ⇒ **不校验**，照旧跑；此时宿主给的数就是唯一依据，
  // 超了由上游 400 兜，失败照样回到宿主。
  let budgetTokens = /** @type {any} */ (derivedBudgetTokensFor(toolSurface.toolDefinitionTokens));
  if (budgetTokens !== undefined) validateBudget(budgetTokens);
  // 窗口硬上限（= 窗口 − 输出预留 − 当轮工具定义）是 `toolSurface.windowInputLimitTokens`（派生 getter）；
  // `assertBudgetFitsWindowFor`（`tool-surface.js`）拿的是 #996 那道硬上限判据与同一个 `invalid_budget` 消息。
  const assertBudgetFitsWindow = () => assertBudgetFitsWindowFor({
    budgetTokens,
    windowInputLimitTokens: toolSurface.windowInputLimitTokens,
    toolDefinitionTokens: toolSurface.toolDefinitionTokens,
    metadata,
  });
  assertBudgetFitsWindow();
  // issue #182：预算推不出来且原因确实是元数据不齐（宿主自己给了 context.budgetTokens 时
  // 压缩仍然启用，不该告警）——发一次性诊断事件。
  // issue #173 PR-B 决策③：启动期这条直调 onEvent 路径不再是 run 的终止机制。原先「宿主回调
  // 抛错 → 按 fail() 同口径注解终局后抛出（abort 优先于 failed）」的整段逻辑删除：抛错现在由
  // notifyModelMetadataMissing 内部的 try/catch 吸收，经 reportObserverError(channel:"onEvent")
  // 记账后 run 继续（要终止 run 请用 signal.abort()，载荷见 #180）。
  if (budgetTokens === undefined && !budgetMetadataComplete) {
    notifyModelMetadataMissing();
  }
  // 单轮聚合输出预算（issue #32 #2）：口径统一写在 src/loop/aggregate-budget.js 顶部（估算 token、
  // 计入 stub 开销与 framing）。预算基准**复用**上面算出的 budgetTokens，不新引 contextWindowTokens
  // 第二套口径；budgetTokens 不存在（宿主无窗口配置）或 outputHygiene 被 opt-out 时聚合层整体关闭。
  // issue #1091（M1）：`let` + 每轮重算（基准是当轮 `budgetTokens`）；读侧（工具执行器上下文）
  // 已改成 getter，拿到的是当轮值而不是启动时那份快照。
  let aggregateBudgetTokens = outputHygieneEnabled ? budgetTokens : undefined;
  // issue #167 方案 C：`context.strategy` 允许内置策略名字符串。名字形态时引擎注入默认
  // summarizer = 本 run 的主力 provider（宿主不再需要自己写调模型的胶水）。用法记账走
  // addUsage（trackLatest:false，与 wrapup judge 同口径：并入 run 总账但不污染压缩判断用的
  // latestApiInputTokens），并转发宿主 onUsage；这次调用在轮次循环之外，故天然不计轮次/stall。
  // 闭包引用后文才声明的 awaitWithAbort/addUsage：只在压缩触发时才被调用，无 TDZ 风险。
  // issue #469-②③：摘要这一发的**输入上限**与**结果状态**。上限复用上面算出的 `budgetTokens`（
  // 不新引第二套窗口口径），预留 prompt guide / 省略注 / 分词误差的余量；无窗口配置 ⇒ 不设上限。
  // issue #1091（M1）边界：**这一格仍是启动期快照**——`createProviderSummarizer` 在构造时把
  // `maxSummarizerInputTokens` 解构走了（`src/compact/provider-summarizer.js`），实例级字段不是活的，
  // 这里改成 `let` 也传不进去。装载工具后摘要器的输入上限不随轮变（它守的是「摘要这一发能不能装下」，
  // 与「本轮声明了哪些工具」不是同一件事）；真正的折叠判据读的是下面 `budgetTokens` 那个 `let`。
  const summarizerInputBoundTokens = Number.isFinite(budgetTokens) && budgetTokens > 0
    ? Math.max(1024, Math.floor(budgetTokens) - 2048)
    : undefined;
  /** @type {{finishReason?: string, inputTokens?: number, outputTokens?: number, inputTruncated?: boolean}|undefined} */
  let lastSummarizerMeta = undefined;
  // issue #493（下游 fde-station 实测）：摘要那一发的 `maxTokens` 以前**原样继承 run 的**
  // （实测 32768），与摘要预算 `maxSummaryTokens`（默认 1400）完全脱钩 ⇒ 模型按 32k 写满、
  // 再被 1400 剪回，白烧 token。这里**取小对齐**：`min(run 的 maxTokens, context.maxSummaryTokens)`。
  // issue #1195：宿主没显式传 `context.maxSummaryTokens` 时，默认值不再写死 1400，而是
  // `max(1400, 白板上限 + 700)`（白板是整份输出的最后一段）；宿主的显式值逐字权威，不被放大。
  const summaryMaxTokens = Math.min(
    maxTokens === undefined ? Number.POSITIVE_INFINITY : maxTokens,
    context?.maxSummaryTokens
      ?? summaryMaxTokensForWindow(outputHygieneWindowTokens, DEFAULT_SUMMARY_MAX_TOKENS),
  );
  const compactionSummarizer = createProviderSummarizer({
    chat: async (request) => {
      if (typeof provider?.chat !== "function" && typeof provider?.chatStream !== "function") {
        throw new TypeError("fold-llm default summarizer requires a provider with chat/chatStream");
      }
      // issue #1307：`summaryMaxTokens` 是 **run 级**上界（`maxTokens` 与 `context.maxSummaryTokens`
      // 取小），而 `request.maxTokens` 是**逐调用**滚动输出预算（`src/compact/provider-summarizer.js`
      // 的 `perCallMaxTokens`）。两者必须**都**参与取小：逐调用更小就用逐调用那个（否则它被盖成
      // run 级大预算，#493 那笔「写满再剪」的白烧又回来了）；逐调用缺席 ⇒ 逐字退回 `summaryMaxTokens`。
      const effectiveSummaryMaxTokens = Math.min(
        Number.isFinite(summaryMaxTokens) ? summaryMaxTokens : Number.POSITIVE_INFINITY,
        typeof request.maxTokens === "number" && request.maxTokens > 0
          ? request.maxTokens
          : Number.POSITIVE_INFINITY,
      );
      const summarizerRequest = {
        ...request,
        // issue #469-①：摘要器自带超时时它已把 `request.signal` 换成子 controller 的 signal
        // （父 signal 已转发进去），这里不得再用 run 的 signal 覆盖；没配超时时无处赋值 ⇒ 逐字不变。
        signal: request.signal ?? signal,
        // issue #493：与摘要预算取小对齐（不再原样继承 run 的 maxTokens）。
        // issue #1307：这里还得对**逐调用**的 `request.maxTokens` 再取一次小——那个键是
        // `fold-llm` 滚动改写逐块算出的输出预算（`provider-summarizer.js` 的 `perCallMaxTokens`，
        // #1038 ② 才接进请求体），以前被下面的 `summaryMaxTokens` 直接盖掉 ⇒ 逐块预算白算、
        // 模型按 run 级大预算写满再被剪回来。`request.maxTokens` 缺席时回落到 `summaryMaxTokens`，
        // 与今天逐字一致。
        ...(Number.isFinite(effectiveSummaryMaxTokens) ? { maxTokens: effectiveSummaryMaxTokens } : {}),
      };
      const response = await awaitWithAbort(
        typeof provider.chat === "function"
          ? provider.chat(summarizerRequest)
          : provider.chatStream({ ...summarizerRequest, onDelta: () => {} }),
      );
      // issue #438：折叠摘要器是**引擎自己发起**的调用 ⇒ 只进 engine 桶（不进模型轮账）。
      addUsage(response, undefined, { trackLatest: false, account: "engine" });
      return response;
    },
    ...(onUsage === undefined ? {} : { onUsage }),
    ...(summarizerInputBoundTokens === undefined
      ? {}
      : { maxSummarizerInputTokens: summarizerInputBoundTokens }),
    // issue #469（宿主要求「上限开成 `context` 旋钮」）：provider 层**单发**超时。
    // 不传 = 逐字等于今天（`createProviderSummarizer` 自己的 30 s 默认）；非法值已在装配期
    // 被 `validateFoldSummarizerCaps` 拦下。注意它只管**单发**，整条步骤的死线是另一个
    // 键 `context.summarizerBudgetMs`（两层语义刻意不合并）。
    // issue #1126：折叠摘要器的 system 句覆盖（缺省用 createProviderSummarizer 自己的 DEFAULT_SUMMARY_SYSTEM）。
    ...(context?.summarizerPrompt?.system === undefined ? {} : { system: context.summarizerPrompt.system }),
    // issue #1126：guide 也装到实例级——拆轮路径（`split-round.js` 的 `summarizer({ messages })`）不传
    // per-call guide，只吃实例级那份；`fold-llm` 的 per-call guide 仍优先（`perCallGuide ?? promptGuide`）。
    // issue #1195（PR #1197 复审 B1）：缺省时实例级 guide 也得是**窗口派生**那份——否则拆轮路径吃的是
    // 静态 `SUMMARIZER_PROMPT_GUIDE`（里面写死 `不超过 1500 token`），而拆轮的白板闸 `decideBoard` 用的
    // 是窗口派生的 `boardMaxTokens`（128k=655 / 256k=1310 / 512k=2621）⇒ 模型按提示词合法写 656–1400
    // token 的白板（128k 下超 655）会被拒收；512k/1M 下提示词又没随窗口放大。宿主的显式 `promptGuide` 仍逐字权威；
    // 没窗口（`boardMaxTokens === undefined`）⇒ 不传，保持旧默认（静态 guide 里的 1500）。
    ...(context?.summarizerPrompt?.promptGuide !== undefined
      ? { promptGuide: context.summarizerPrompt.promptGuide }
      : boardMaxTokens === undefined
        ? {}
        : { promptGuide: createSummarizerPromptGuide(undefined, { boardMaxTokens }) }),
    ...(context?.summarizerTimeoutMs === undefined
      ? {}
      : { summarizerTimeoutMs: context.summarizerTimeoutMs }),
    // issue #486 P1-B：父 signal 必须真的接进摘要器。超时恒开（默认 30 s）⇒
    // `request.signal` 恒存在，上面 chat 包装的 `request.signal ?? signal` 就把 run 的
    // signal 永久短路了；子 controller 没接父 abort ⇒ 宿主 abort 之后这一发 HTTP 继续跑
    // （token 照扣且不进 engineUsage，因为 `awaitWithAbort` 已经抛出）。这里补上转发。
    signal,
    // issue #469-①（评审 P1）：关思考的**形态**按协议选——vLLM/Qwen 用
    // `enable_thinking` + `chat_template_kwargs`，Anthropic 不认这两个键（400）且思考默认就关，
    // 那边退回 `"inherit"`。判据只有 provider 自己声明的 `protocol`，不猜模型名。
    thinkingMode: summarizerThinkingMode(provider?.protocol),
    // issue #469-③：今天引擎**从不看**这次调用的结果状态（被 `max_tokens` 截成半截也当完整
    // 摘要嗬下去）；先把 finish_reason / token / 被裁条数暂存在闭包，由 `recordCompactionStat`
    // 写进 `compactionStats[].foldSummary`（#469-④）。观察性质，失败不得影响折叠。
    onMeta: (meta) => { lastSummarizerMeta = meta; },
  });
  // issue #326（wo-C）：**折叠摘要的「落账 + 复用」缝在引擎自产摘要这一处**（三档内置策略的生成
  // 逻辑一字不动）。账本 = 折叠输入指纹 → 已经喂出去的那份摘要：
  //   - 命中 ⇒ 直接返回，**不再调 provider**（同一 run 的后续折叠与 resume 都走这条路）；
  //   - 未命中 ⇒ 真调一次，随即记账，由 `compactBeforeRound` 把它写成轮记录上的 `foldedSummary` 事实。
  // 为什么缝在这里而不是策略里：策略的 `compact()` 内部自己调 summarizer，引擎只有在**注入的
  // summarizer** 上才有确定性钩子；宿主自带的策略对象（自带 summarizer）由宿主自己负责重算，
  // 引擎照旧把喂出去的摘要入账（可解释性不受影响）。见 docs/host-consumer-contract.md「折叠摘要与 TTL 降级事实」。
  const foldSummaryLedger = createFoldSummaryLedger();
  // issue #567：**折叠身份分配器**（`foldId` → run 内单调 `seq`）。
  // 为什么要引擎给、不让宿主自己数：宿主侧那套（erix-station `runner/lib/fold-notes.js`）的 `seq`
  // 是**每 worker 从 0 起**的局部计数器，key = `fold-<时刻>-r<round>-s<seq>` ⇒ 重放 / 重启会造
  // 重复条目，同秒同轮同 seq 又会撞同一个 key（`note_take` 同 key 是更新 current，不是追加冲突）。
  // 这里给的两个键各自回答一个不同的问题：`foldId` 回答「是不是同一次折叠」（幂等去重），
  // `seq` 回答「在这个 run 里它排第几」（排序）。`foldId` 就是 `foldSummaryFingerprint` 的值
  // （见 `createFoldIdentityAllocator()` 的注释：一个身份，不是两个）。
  const foldIdentity = createFoldIdentityAllocator();
  /**
   * issue #469（裁决 A）：resume 灌回来的账本（`seedFoldSummaries` 里赋值）。
   * 续写基底播种只能取这份——策略实例是新造的，in-run 闭包在 resume 后第一次折叠时是空的。
   * @type {object[]|undefined}
   */
  let resumedLedgerRecords;
  /**
   * issue #601：**折叠记录账本**（一折一条，`foldedFacts` 形状），按入账序（旧 → 新）。
   *
   * 为什么要有它：折叠摘要被塞进第一条真实 user 消息的 `content[0]`，下一次折叠必须先解析旧块再合并
   * ——那是位置约束带来的历史包袱。账本本来就是逐折一条（`roundRecord[FOLDED_FACTS_RECORD_FIELD]`），
   * 把它线到渲染处，摘要就能「从列表生成」而不是「解析块再合并」。
   *
   * 两个入口：① 本轮每折一次 push（落轮记录处，与落盘同一条件）；② resume 时从 store 的
   * 记录列表重建（`seedFoldSummaries` 拿到的是 `store.load()` 的全量 ⇒ 恢复后列表是完整的）。
   * 拿不到 / 覆盖不到块时，策略侧自己退回解析块（`ledgerCoversBlock` 闸门），不静默丢折。
   * @type {object[]}
   */
  let foldRecordLedger = [];
  // issue #1032 终审②：一条缺/无效轮次范围的账本记录会在**后续每次渲染**时被 `renderInputFromFoldRecords`
  // 重新跳过 ⇒ 同一件事在每个后续渲染轮重复报。按 `seq` 去重：每个 run 每个 seq 只报一次。
  /** @type {Set<string>} */
  const reportedFoldRowSkippedKeys = new Set();
  // `ledgerWatermark` 已上提到模块级并导出（#1285 P8 第三轮：折叠 provenance 读侧经唯一入口
  // `readFoldProvenance`；上提后行为用例能直接钉它的取值口径，不用文本形状做闸）。定义见文件顶部。
  /** @type {{ fingerprint: string, summary: string, reused: boolean, roundRange?: any}|undefined} */
  let lastFoldSummaryOutcome = undefined;
  const reusableCompactionSummarizer = async (input = {}) => {
    const fingerprint = foldSummaryFingerprint(input);
    const reused = foldSummaryLedger.lookup(fingerprint);
    const roundRangePart = input?.roundRange === undefined
      ? {}
      : { roundRange: input.roundRange };
    if (reused !== undefined) {
      lastFoldSummaryOutcome = { fingerprint, summary: reused, reused: true, ...roundRangePart };
      return reused;
    }
    const summary = await compactionSummarizer(input);
    // issue #661（「先失败后应用」第 ④ 条）：**不可用的摘要不记账**。空串 / 空白 / 非字符串在
    // `fold-llm` 里会被 `assertUsableSummary` 判死并抛 `summarizer_failed`；若这里已经把那份
    // 空串写进复用账本、把 `lastFoldSummaryOutcome` 设成它，失败就留下了「上一份摘要」残值
    // （下一次折叠会把它当续写基底与指纹来源）。判据与 `assertUsableSummary` 同一口径，
    // 但**不在这里抛**：抛点只有一处（`fold-llm` 的 `callSummarizerWithBound`）。
    if (typeof summary !== "string" || summary.trim() === "") {
      return summary;
    }
    foldSummaryLedger.remember(fingerprint, summary);
    lastFoldSummaryOutcome = { fingerprint, summary, reused: false, ...roundRangePart };
    return summary;
  };
  // main 的 ADR-016 退役了 resourceStore 端口——compactionContext 不再拼它（两侧语义合并）
  // issue #261127-12：策略**名字形态已删**（唯一名字 `"fold-llm"` 与不写等价 ⇒ 纯税，用户裁决）。
  // 折叠策略现在**永不为空**：宿主给对象就原样透传（同一引用，下游 configuredStrategy 通道零改动；
  // 对象形态依旧**不吃** `foldLlmOptions` / context 级 `recoveryHint`/`stubFor`——那两个字段仍由宿主
  // 自己在策略对象上给，语义不变）；没给（`undefined`/`null`）就用引擎内置 fold-llm
  // （`resolveCompactionStrategy(undefined)` 把下面的 `foldLlmOptions` 展进工厂，注入 reusableCompactionSummarizer）。
  // 名字（`"fold-llm"` 等）一律启动期 TypeError。
  // #498 S4c: the strategy object may arrive on the port (`capabilities.ports.strategy`) or in the
  // legacy `context.strategy` slot. `resolveCompactionStrategy` returns an object verbatim, so an
  // injected strategy keeps its identity and its `shouldCompact` / `compact` methods are the ones called.
  const configuredStrategyInput = capabilityPorts.strategy ?? context?.strategy;
  const resolvedContextStrategy = resolveCompactionStrategy(configuredStrategyInput, {
      options: {
        ...(foldHookValue("recoveryHint") === undefined ? {} : { recoveryHint: foldHookValue("recoveryHint") }),
        ...(foldHookValue("stubFor") === undefined ? {} : { stubFor: foldHookValue("stubFor") }),
      },
      // issue #469（宿主要求 B1）：三个**策略层**上限经这里透传。落点必须是 `foldLlmOptions`
      // —— `resolveCompactionStrategy` 只对**缺省的内置 fold-llm**（`strategy` 为 `undefined`）把
      // `foldLlmOptions` 展进工厂（`strategy-resolution.js`），所以：宿主用对象形态自带策略时这三个键**不适用**
      // （契约里写明，不让它变成静默无效）。
      // `optionValue()` 是「callOptions 优先、构造 options 兜底」，所以这里透传即生效。
      foldLlmOptions: {
        summarizer: reusableCompactionSummarizer,
        // issue #1195：白板上限（窗口派生）——决定允许的白板大小、提示词里的 `≤N token`，
        // 并联动默认摘要输出上限（`max(1400, 白板上限 + 700)`）。窗口缺席 ⇒ 不给键 ⇒ 旧常量兜底。
        ...(boardMaxTokens === undefined ? {} : { boardMaxTokens }),
        // issue #469（宿主裁决 A）：**账本播种**。resume 出来的 run 第一次折叠的续写基底
        // = 「按水位线覆盖当上下文的那份折叠摘要」。取源走 `pickCoveringFoldAlternative`
        // （不只 `foldedSummary` 事实行，`foldedFacts` 策略替代物也算；嵌套 `foldedRoundRange.{from,to}`
        // 与平铺 `{from,to}` 两种形状都在它里面收）。
        // 优先级**最低**（见 `fold-llm.js#resolveContinuationBase`）：显式参数 > 构造参数 >
        // in-run 闭包 > 账本；非 resume 或挑不出覆盖事实 ⇒ 返回空 ⇒ 逐字退回今天的形状。
        // 取值器而非常量：水位线要到恢复之后才定，且同一 run 内折叠后它会被 in-run 闭包接管。
        ledgerPreviousSummary: () => pickCoveringFoldAlternative(
          resumedLedgerRecords,
          // 水位线优先用 run 自己的那份（restore 从账本推导）；它为 0 时退回「账本自己声明的
          // 最大已折轮号」——否则「账本里有折叠事实、但本轮 run state 还没推出水位线」这一格
          // 会让播种静默失效（A 在最需要它的那一次折叠上归零）。三种落盘形状都要收：
          // 顶层 `foldedRoundRange.to`、`foldedSummary.foldedRoundRange.to`、`foldedFacts.to`。
          runLoopState.foldedThrough >= 1
            ? runLoopState.foldedThrough
            : ledgerWatermark(resumedLedgerRecords),
          // issue #1284：轮记录那份 `foldedFacts` 已停写 ⇒ 新账本的替代物只能从**折叠通道**拿。
          // `foldRecordLedger` 是合并读（通道 ∪ 轮记录）的那一份，旧账本照旧命中；通道行的正文
          // 就从 `description` 列读（旧行自带的 `text` 优先），不重算。
          { foldRows: foldRecordLedger },
        )?.fact?.text,
        ...(context?.summarizerBudgetMs === undefined
          ? {}
          : { summarizerBudgetMs: context.summarizerBudgetMs }),
        ...(context?.maxSummarizerInputBytes === undefined
          ? {}
          : { maxSummarizerInputBytes: context.maxSummarizerInputBytes }),
        // issue #1138（PR #1139 复审返修）：宿主没配 `maxSummarizerInputBytes` 时，把「按 token 上界
        // 派生的**字节**上限」交给内置 fold-llm——派生公式只在 `fold-llm.js` 一处（`derivedSummarizerInputMaxBytes`）。
        // **不能**直传 token 上界：fold-llm 会拿它当分块 token 上界（`rollingChunkLimits`），小预算派生的
        // 1024 token 会算出 maxChunkTokens≈768，一条原子事务（tool_use+tool_result）切不开 ⇒
        // `fold_chunk_oversized` 抛死（回归现场 prompt-note-round2-746）。基线上 fold-llm 从没收到 token 上界，
        // 走单发由 provider summarizer 自己裁；这里只喂派生**字节**上限，`exceedsInputBound`/`chunkFoldPayload`
        // 的 `maxTokens` 恒 `undefined` ⇒ 逐字退回基线字节口径。与上面宿主显式值互斥（宿主配了就走显式、这里不给键），
        // `fold-llm.js` 里 `explicit ?? derived` 语义不变；小预算 3000 ⇒ bound 1024 ⇒ max(49152, 512)=49152 B
        // ⇒ 与基线逐字一致。`resolveCompactionStrategy` 把本对象**原样**展进 `createFoldLlmStrategy`（无键白名单），
        // 所以这一键只给内置 fold-llm（对象形态自带策略不吃）。
        ...(context?.maxSummarizerInputBytes === undefined && summarizerInputBoundTokens !== undefined
          ? { maxSummarizerInputBytes: derivedSummarizerInputMaxBytes(summarizerInputBoundTokens) }
          : {}),
        ...(context?.maxPriorSummaryBytes === undefined
          ? {}
          : { maxPriorSummaryBytes: context.maxPriorSummaryBytes }),
        // issue #493：它以前是唯一没开的那个（直连路径静默无效、装配口反倒报错）。
        ...(context?.maxSummaryTokens === undefined
          ? {}
          : { maxSummaryTokens: context.maxSummaryTokens }),
        // issue #1035 S1a：分块滚动改写的开关与压缩比。同一个教训（#331「没人读的旋钮」）：
        // 新旋钮必须在这里也有写入点，否则宿主无处声明「退回旧的丢消息路径对拍」。
        // issue #1126：折叠摘要 guide 覆盖（缺省用 fold-llm 的 createSummarizerPromptGuide(recoveryHint)）。
        ...(context?.summarizerPrompt?.promptGuide === undefined
          ? {}
          : { promptGuideOverride: context.summarizerPrompt.promptGuide }),
        ...(context?.chunkedFold === undefined
          ? {}
          : { chunkedFold: context.chunkedFold }),
        ...(context?.chunkCompressionRatio === undefined
          ? {}
          : { chunkCompressionRatio: context.chunkCompressionRatio }),
      },
    });
  const compactionContext = context === undefined && budgetTokens === undefined
      && Object.keys(capabilityFoldHooks).length === 0
    ? undefined
    : {
        ...(context ?? {}),
        // #498 S4c: the capability hooks that live in the `context` shell win over the nested slot
        // (container over legacy spelling, the same direction as everywhere else). They reach the
        // strategies exactly where the old slot did: `compactOptions` below copies
        // `onBeforeFold` / `onAfterFold` / `stubFor` out of this object, and
        // `resolveCompactionStrategy` reads `recoveryHint` / `stubFor` when it builds the default built-in fold-llm.
        ...capabilityFoldHooks,
        ...(budgetTokens === undefined ? {} : { budgetTokens }),
        strategy: resolvedContextStrategy,
      };
  // ── issue #1091（M1）：**工具面与预算的每轮重算**（工具面那一半已外提到 `tool-surface.js`，#1146）────
  // 位置：轮圈顶、`compactBeforeRound` **之前**——折叠判据（含 #930 的超窗自恢复那一发，同一轮内）
  // 读的就是这些当轮值；`providerContext.tools` 是 getter，请求装配时读的也是刚刷新的那份。
  // 为什么必须每轮：`toolDefinitionTokens` 是派生预算（`computeBudget`）与窗口硬上限的**减项**，而工具面
  // 在 run 内可变（`tools` 的函数形态；装载 deferred 工具后下一轮声明集更大）——沿用启动时那份 ⇒ 装载后
  // 预算依旧乐观 ⇒ 折叠不够、`context_window_exceeded` 恢复判错。
  // 分工：`toolSurface.refreshForRound` 管「同轮去重 + 重新解析 + 派生状态 + 装载增量记账」（#1091 F1/F6/M4
  // 那几条契约就写在那边）；本文件管它交不出的三格（`mainSystem` / `budgetTokens` / `aggregateBudgetTokens`）。
  const refreshToolSurfaceForRound = (round) => {
    if (!toolSurface.refreshForRound(round)) return;
    // issue #1093（M4）：system 与声明集同批重算（函数形态）——装载变化后目录段随本轮更新。
    systemSurface.refresh();
    budgetTokens = derivedBudgetTokensFor(toolSurface.toolDefinitionTokens);
    if (budgetTokens !== undefined) validateBudget(budgetTokens);
    assertBudgetFitsWindow();
    aggregateBudgetTokens = outputHygieneEnabled ? budgetTokens : undefined;
    // 折叠策略读的是这个对象上的 `budgetTokens`（`compactBeforeRound` 与策略实现都在调用时取值），
    // 所以装载后折叠判据跟着走当轮预算。没装配折叠面 ⇒ 不动。
    if (compactionContext !== undefined && budgetTokens !== undefined) {
      compactionContext.budgetTokens = budgetTokens;
    }
  };
  const baseToolContext = {
    // issue #617（P0）：把当前 run 的身份递进工具上下文——派生工具（子 agent）据此自填父身份
    // （`parentRunId`），不靠模型或宿主传。只加 `runId` 这一个键。
    runId,
    // #550: `session` is not a term here any more — the container must not leak into the tool
    // context, and the opaque payload's one reader is the fold-context shell (`context.session`).
    ...toolContextFor({
      toolContext,
      context,
      expert,
      user,
      task,
      requestId,
    }),
    // #109 第2步：宿主侧端口（notes 等）持久化失败的通用报告桥
    reportPersistenceFailure: reportHostPersistenceFailure,
    // issue #896 §3-C（PR #969 复审①）：回忆端口透传进工具上下文——`recall_ask` 从这里取 `recallProvider`
    // （端口不给就不注入该键 ⇒ `recall_ask` 报 unavailable、不降级）。仿 `noteTools` / 宿主端口的注入先例。
    ...(recallProviderPort === undefined ? {} : { recallProvider: recallProviderPort }),
    // fix-261201-02：recall_ask 子调用的超时与上下文窗口（宿主经 `config.folding.context` 声明，
    // 经 `context` 变量流入此处）。不给就不注入该键 ⇒ `recall-ask.js` 的 `Number.isFinite` 兆底走默认。
    ...(context?.recallTimeoutMs === undefined ? {} : { recallTimeoutMs: context.recallTimeoutMs }),
    ...(context?.recallContextWindowTokens === undefined ? {} : { recallContextWindowTokens: context.recallContextWindowTokens }),
    // #1052 复审①：子代理协议的模式选择器与三个子代理预算旋钮**同样必须接线**。
    // 此前契约 EN/CN 都写了这四个宿主键，但这里只透传了上面三个 ⇒ 宿主按文档配的
    // `recallProtocol: "pointers"` 与三个预算旋钮**全都不生效**（`recall-ask.js` 只从 tool context
    // 读它们，读不到就退内部默认，宿主既拿不到报错也看不到差异——就是 #493 的「配了、不生效」形状）。
    // 口径照上面两行：`undefined` 就不注入该键（注入 `undefined` 会让「省略」与「显式给 undefined」
    // 无法区分，且白名单交叉自检按键存在性判断）。
    // **不透传 `recallScanOnly`**：它是 261202-13 的**测量开关**（穷尽式扫描实验，实测 3/10 且贵 ~40 倍），
    // 只给探针直接经 context 注入用；接进宿主配置面就是让人误开一条已知更差的路。
    ...(context?.recallProtocol === undefined ? {} : { recallProtocol: context.recallProtocol }),
    ...(context?.recallSubagentMaxToolCalls === undefined ? {} : { recallSubagentMaxToolCalls: context.recallSubagentMaxToolCalls }),
    ...(context?.recallSubagentBudgetTokens === undefined ? {} : { recallSubagentBudgetTokens: context.recallSubagentBudgetTokens }),
    ...(context?.recallSliceTokens === undefined ? {} : { recallSliceTokens: context.recallSliceTokens }),
    // issue #1205：recall 工具面（与 toolResultFold 的 `recallTools` 同源—3288行 `recallTools: toolSurface.recallToolSurface`，
    // 每轮随声明集重算）。必须是 getter（不能烘启动快照）：工具执行处（run-snapshot-executor.js）以
    // `{ ...ctx.baseToolContext, round }` 展开 ⇒ 每次调用现取。`recall_ask` 据此决定退路文案提不提 `recall_read`；
    // 缺席/未知 ⇒ 一个字也不提（CLI/REPL 可 `--tools recall_ask` 只留 recall_ask、没有 recall_read）。
    get recallTools() {
      return toolSurface.recallToolSurface;
    },
  };
  const toolSignal = signal ?? new AbortController().signal;
  // reflection 未显式配置时，长任务（>=16 轮）默认开启基础 judge——无头宿主零配置获得保护
  const resolvedReflectionOption = reflection === undefined
    && maxRounds >= DEFAULT_REFLECTION_MIN_ROUNDS
    && process.env.ERIX_NO_REFLECTION?.trim() !== "1"
    ? { enabled: true }
    : reflection;
  const effectiveReflection = resolvedReflectionOption === true
    ? {}
    : resolvedReflectionOption && typeof resolvedReflectionOption === "object"
      ? resolvedReflectionOption
      : undefined;
  const reflectionEnabled = resolvedReflectionOption === true
    || (effectiveReflection !== undefined && effectiveReflection.enabled !== false);
  // #498 S4c: the extension notification is a capability hook (`capabilities.hooks.onReflection`)
  // whose legacy home is the nested slot `reflection.onReflection`. Resolved once here so the
  // delivery point inside the loop cannot drift from the documented precedence.
  const onReflectionHook = capabilityHooks.onReflection ?? effectiveReflection?.onReflection;
  // `roundJudgeEnabled` 已迁入 `runLoopState`（issue #177 刀5 F-2）：初值**必须**留在本处原声明点
  // 现算——它读上面 `:1227` 的 `const reflectionEnabled` 与 `:1222` 的 `effectiveReflection`，两者都
  // 晚于状态对象字面量（`:673`–`:833`），提先进字面量就是 TDZ `ReferenceError`（工单 §3.1）。
  // 字面量里的 `false` 只是占位；真值在此赋值，且早于全文件首读点（`:3092`），求值点/副作用不变。
  runLoopState.roundJudgeEnabled = reflectionEnabled
    && effectiveReflection?.roundJudge !== false
    && process.env.ERIX_NO_ROUND_JUDGE?.trim() !== "1";
  const roundJudgeFailureLimit = Number.isSafeInteger(effectiveReflection?.judgeFailureLimit)
    && effectiveReflection.judgeFailureLimit > 0
    ? effectiveReflection.judgeFailureLimit
    : 3;
  // `roundJudgeFailures` 已迁入 `runLoopState`（issue #177 刀5 F-2）：初值是常量 `0`，直接写进
  // 状态对象字面量（无 TDZ 问题）；`+= 1` 与 `= 0` 复位在 `:3099`/`:3145`/`:3114`。
  // 透明拦截审计开关：与 roundJudge 正交（roundJudge:false 只关 end_turn 评估，审计可独立关）
  const judgeInterceptEnabled = reflectionEnabled
    && effectiveReflection?.judgeIntercept !== false;
  // 工具透明审计频率：每 judgeIntervalRound 次真实工具执行后，审计下一次调用。
  // 默认 10（运行时评估 §5.1：默认 5 过密，任务中途 done:false 必然成立 → 大量误拦截与成本税）。
  // 无有效配置时取 ERIX_JUDGE_INTERVAL；非法值（非正整数）忽略并回退默认 10。
  const envJudgeInterval = Number(process.env.ERIX_JUDGE_INTERVAL);
  const judgeIntervalRound = Number.isSafeInteger(effectiveReflection?.judgeIntervalRound)
    && effectiveReflection.judgeIntervalRound > 0
    ? effectiveReflection.judgeIntervalRound
    : Number.isSafeInteger(envJudgeInterval) && envJudgeInterval > 0
      ? envJudgeInterval
      : 10;
  const judgeInterceptTimeoutMs = Number.isFinite(effectiveReflection?.judgeInterceptTimeoutMs)
    && effectiveReflection.judgeInterceptTimeoutMs > 0
    ? effectiveReflection.judgeInterceptTimeoutMs
    : 30_000;
  const judgeInterceptConversationTokens = INTERCEPT_CONVERSATION_TOKENS;
  // issue #322：中途审计判定「目标已达成」时，把评审意见回灌给主模型的开关（默认关）。
  // 非法值（非布尔）报错沿用本文件既有选项校验的形态：`TypeError` +
  // `<父键>.<子键> must be a boolean`（同 `reflection.judgeOutputLanguage must be a non-empty string`
  // 与 `assembly port session.resume must be a boolean` 两条既有文案）。
  // 开关只控「多一条软提示」：不改判定、不拦写、不提前终止。
  if (effectiveReflection?.judgeDoneAdvisory !== undefined
    && typeof effectiveReflection.judgeDoneAdvisory !== "boolean") {
    throw new TypeError("reflection.judgeDoneAdvisory must be a boolean");
  }
  // issue #1119：judge 自由文本字段的语言。缺省 "task" = 跟随任务目标语言；非空字符串按字面使用。
  if (effectiveReflection?.judgeOutputLanguage !== undefined
    && (typeof effectiveReflection.judgeOutputLanguage !== "string"
      || effectiveReflection.judgeOutputLanguage.trim() === "")) {
    throw new TypeError("reflection.judgeOutputLanguage must be a non-empty string");
  }
  // issue #1124：judge 语义提示词覆盖（5 个键，非空字符串，逐字使用）。未知键一律拒（fail-loud）。
  if (effectiveReflection?.judgePrompt !== undefined) {
    const judgePromptConfig = effectiveReflection.judgePrompt;
    const judgePromptProto = judgePromptConfig !== null && typeof judgePromptConfig === "object"
      ? Object.getPrototypeOf(judgePromptConfig)
      : undefined;
    if (judgePromptConfig === null || typeof judgePromptConfig !== "object" || Array.isArray(judgePromptConfig)
      || (judgePromptProto !== Object.prototype && judgePromptProto !== null)) {
      throw new TypeError("reflection.judgePrompt must be a plain object");
    }
    const judgePromptKeys = ["system", "intro", "instruction", "direction", "appendix"];
    for (const key of Object.keys(judgePromptConfig)) {
      if (!judgePromptKeys.includes(key)) {
        throw new TypeError(`reflection.judgePrompt.${key} is not accepted (accepted: ${judgePromptKeys.join(", ")})`);
      }
      const value = judgePromptConfig[key];
      if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`reflection.judgePrompt.${key} must be a non-empty string`);
      }
    }
  }
  // issue #1126：折叠摘要器提示词覆盖（2 个键，非空字符串，逐字使用）。未知键一律拒。
  if (context?.summarizerPrompt !== undefined) {
    const summarizerPromptConfig = context.summarizerPrompt;
    const summarizerPromptProto = summarizerPromptConfig !== null && typeof summarizerPromptConfig === "object"
      ? Object.getPrototypeOf(summarizerPromptConfig)
      : undefined;
    if (summarizerPromptConfig === null || typeof summarizerPromptConfig !== "object"
      || Array.isArray(summarizerPromptConfig)
      || (summarizerPromptProto !== Object.prototype && summarizerPromptProto !== null)) {
      throw new TypeError("config.folding.context.summarizerPrompt must be a plain object");
    }
    const summarizerPromptKeys = ["system", "promptGuide"];
    for (const key of Object.keys(summarizerPromptConfig)) {
      if (!summarizerPromptKeys.includes(key)) {
        throw new TypeError(`config.folding.context.summarizerPrompt.${key} is not accepted (accepted: ${summarizerPromptKeys.join(", ")})`);
      }
      const value = summarizerPromptConfig[key];
      if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`config.folding.context.summarizerPrompt.${key} must be a non-empty string`);
      }
    }
  }
  const judgeDoneAdvisoryEnabled = effectiveReflection?.judgeDoneAdvisory === true;
  // issue #1127：引擎注入主模型的控制文案语言（"auto" 按 task brief 判；"zh"/"en" 显式指定）。
  if (controlTextLanguage !== "auto" && controlTextLanguage !== "zh" && controlTextLanguage !== "en") {
    throw new TypeError('controlTextLanguage must be "auto", "zh" or "en"');
  }
  // `judgeInterceptCount` / `interceptJudgeDecision` 已迁入 `runLoopState`（issue #177 刀5 F-2）：
  // 前者初值是常量 `0`、后者无初值（`undefined`），两格都已在状态对象字面量里建行（`:831`/`:832`）；本处原本两行
  // `let` 删除后，四个访问器（`:1585`–`:1596` 与 `:2376`–`:2387`）与两处裸读写点全部改读格子，键名/形状一字未动。
  const wrapupEnabled = wrapup !== false
    && process.env.ERIX_NO_WRAPUP_INSTRUCTION?.trim() !== "1";
  // issue #1093（M4）：`systemCatalog`（若给）产出一段**每轮重算**的追加文本，拼在固定 `system` 之后；
  // 固定前缀逐字不变，目录段只在装载变化时变。函数形态在启动时先解析一次（= 首轮那份，与
  // `declaredTools` 的启动解析同源）；装载变化后由 `refreshToolSurfaceForRound` 逐轮重算（`systemSurface.refresh`）。
  const systemSurface = createSystemSurface({
    system,
    systemAugmenter,
    wrapupEnabled,
    wrapupInstruction: WRAPUP_INSTRUCTION,
  });
  // 归一化 evaluator：复用 judge/provider 配置（无 judge 时主 provider），供 wrapup LLM 归一化用
  const judgeConfig = effectiveReflection?.judge;
  // #498 S4c: `capabilities.ports.judgeProvider` is the canonical home of the judge evaluator; the
  // legacy nested slot `reflection.judge.provider` still wins over the main provider, and the pure
  // alias `judge.evaluator` is retired (it throws in the semantic phase). The port feeds the same
  // three places the old slot fed: judge evaluation, the wrapup normalizer and the reported
  // `judgeModel`.
  const judgeProviderPort = capabilityPorts.judgeProvider;
  const wrapupEvaluator = judgeProviderPort ?? judgeConfig?.provider ?? provider;
  // issue #165：接管 judge 记录的关联字段——每个 judge 决策（round / intercept / degraded，
  // 含工具执行器里的拦截决策）都经下方 `emitJudge` 这个唯一收口打上 runId 与
  // 模型标识。模型名一律从 run 选项/provider 配置探（`judge-record.js`），探不到就不写字段；
  // judge 走独立 evaluator 时额外写 `judgeModel`，与 run 同名时不写（无冗余字段）。
  runLoopState.judgeRecordCorrelation = judgeRecordFields({
    runId,
    parentRunId,
    model: resolveRunModelName({
      modelConfig: resolvedModelConfig,
      modelMetadata,
      model,
      provider,
      context,
    }),
    judgeModel: resolveModelName(judgeProviderPort ?? judgeConfig?.provider),
  });
  // wrapup LLM 归一化（默认关闭：保持既有纯文本轮行为与旧测试兼容）。
  // 开启：ERIX_WRAPUP_NORMALIZE=1 或 reflection.wrapupNormalize===true。
  // benchmark/harness 场景应开启——找不到 JSON（含空文本）就该归一化。
  // `wrapupNormalizationEnabled` 已迁入 `runLoopState`（issue #177 刀5 F-2）：同 `roundJudgeEnabled`，
  // 初值读上面 `:1263` 的 `const wrapupEnabled`（晚于状态对象字面量）⇒ 提先是 TDZ，故字面量放占位
  // `false`、真值留在本处原声明点赋值，仍早于首读点 `:2975`。
  runLoopState.wrapupNormalizationEnabled = wrapupEnabled && (
    process.env.ERIX_WRAPUP_NORMALIZE?.trim() === "1"
      || effectiveReflection?.wrapupNormalize === true
  );
  const reflectionExtensionStep = Number.isSafeInteger(effectiveReflection?.extensionStep)
    && effectiveReflection.extensionStep > 0
    ? effectiveReflection.extensionStep
    // 默认按当前上限的一半扩——固定 +32 是给大任务调的数，16 轮的任务一次加到 48 比例失衡
    : Math.max(8, Math.floor(maxRounds * 0.5));
  // issue #1219：`maxRoundsCap` 先于 `maxExtensions` 解析——缺省额度**就是**它真能容纳的扩轮次数。
  const reflectionMaxRoundsCap = Math.max(
    maxRounds,
    Number.isSafeInteger(effectiveReflection?.maxRoundsCap)
      && effectiveReflection.maxRoundsCap > 0
      ? effectiveReflection.maxRoundsCap
      : 256,
  );
  const reflectionMaxExtensions = Number.isSafeInteger(effectiveReflection?.maxExtensions)
    && effectiveReflection.maxExtensions >= 0
    ? effectiveReflection.maxExtensions
    // issue #1219：缺省额度 = `maxRoundsCap` 真能容纳的扩轮次数——**扩不扩由 judge 说了算**，
    // 次数闸不再是独立的成本闸，它只到 cap 为止；`maxRoundsCap` 是唯一的轮数硬顶。
    // 不再夹 `ceil(3 * maxRounds / step)`：那个「有效上限约 4 倍起始预算 / 0.8 nearLimit 停点
    // ≈ 3.2 倍」的推导连同「不能扩轮就在 80% 处提前 `stop cap`」一起废掉——现在不能扩轮也
    // 由轮循环跑满 `effectiveMaxRounds`，出圈后以 `max_rounds_cap` / `truncated:true` 收口
    // （见 `src/reflection/governor.js#decideWithEvaluation`）。
    // `cap === maxRounds`（显式 cap ≤ maxRounds 也算）时容纳 0 次 ⇒ 取下界 `1`。
    : reflectionMaxRoundsCap > maxRounds
      ? Math.max(1, Math.ceil((reflectionMaxRoundsCap - maxRounds) / reflectionExtensionStep))
      : 1;
  const governorState = {
    effectiveMaxRounds: maxRounds,
    extensionCount: 0,
    // issue #386 切片 3：guard 补跑的**一次性配额**（每个 run 最多 1 次，独立于 `extensionCount`——
    // governor 还有扩轮额度也不许 guard 领第二份）。它必须**跨 resume 不重置**：否则
    // 「跑 → 崩 → resume」每次都领一份新配额 = 无界成本，所以它随 run-state 落盘、由
    // `resume-manager.js` 恢复（见 `deterministic.guardExtension`）。
    guardExtensionUsed: false,
    // issue #930：上下文超窗自恢复的**一次性配额**，与 `guardExtensionUsed` 同一条纪律——
    // 必须**跨 resume 不重置**，否则「跑 → 崩 → resume」每次都领一份新配额 = 无界成本。
    // 为什么不能只靠 `compactionStats` 里那条 `trigger` 记录：那份列表是 32 条**滚动窗口**，
    // 32 次折叠之后记录会被挤掉 ⇒ 配额静默重置（copilot 验收点出来的）。
    contextWindowRecoveryUsed: false,
    // issue #971 ④：`store` 缺 `appendFold`/`loadFolds` ⇒ 折叠降级只写轮记录。这个标记与
    // `contextWindowRecoveryUsed` 同一类「事后要能查」的一次性事实：诊断除 `onEvent` 外还落进
    // run state 的 `deterministic` 层，使「没有 listener 时诊断仍不静默」。
    storeFoldsChannelAbsent: false,
    storeFoldsChannelWriteFailed: false,
    // issue #473：`judge_done` 的「无交付物正文」降级配额（见 `JUDGE_DONE_GAP_NUDGE_LIMIT`）。
    judgeDoneGapNudges: 0,
    noToolStreak: 0,
    wrapUpNudged: false,
    errorSeen: new Map(),
    runningLog: [],
    l0Facts: [],
    timeline: [],
    filesWritten: [],
    // issue #388：**原始**写路径台账（与 `filesWritten` 并列、同源、同上限）。
    // 分工：`filesWritten` = judge 提示用的摘要（40 码点、不裁斜杠、无截断标记）；
    // `fileWrites` = 判据用的原值（可直接 `stat()`）。两个键名不许混用。
    fileWrites: [],
    // issue #711：**出现写形态的 exec 命令条数**（heredoc / `>` / `>>` / `tee` / `sed -i`）。
    // 它是 payload 加法键 `execWriteCount` 的唯一来源，也在 `recordFileWrites` 里累加 ——
    // 计数与台账同一条通道，所以 resume 重放轮记录后的值与非 resume 一路跑完必然相等。
    // 它**不是**「写了几次文件」：解析不出目标的命令也算一条（那是「我看不见」的面，不是交付面）。
    execWriteCount: 0,
    // issue #711（阻断④）：**有写形态但没进台账**的写目标个数（目标解析不出 / 结构读不懂 /
    // 被截断 / 来自不透明包装）。它是 payload 加法键 `execWriteUnresolvedCount` 与细盲区旗
    // `fileWritesBlindToExec` 的唯一来源，与 `execWriteCount` 同一条通道、同样 resume 同口径。
    execWriteUnresolvedCount: 0,
  };
  const toolStats = new Map();
  // `lowBudgetPrompted` 已迁入 `runLoopState`（issue #177 刀5-E）。
  // `foldedRoundCount` / `navigationRecordCount`
  //   已迁入 `runLoopState`（issue #177 刀5-E）。
  // `toolErrorCount` 已迁入 `runLoopState`（issue #177 刀5-E）。
  // `runStateVersion` / `runStateAvailability` / `currentRunState` / `todoState` / `semanticState`
  //   已迁入 `runLoopState`（issue #177 刀5-D）。
  // `ttlInjectArmed` / `ttlInjectConsumed` / `lowBudgetInjectFired`
  //   已迁入 `runLoopState`（issue #177 刀5-E）。
  // `currentTerminationReason` 已迁入 `runLoopState`（issue #177 刀5-E）。
  const compactionStats = [];
  // issue #930：上游超窗自恢复的**一次性配额**计数器（run 作用域）。上限是
  // `CONTEXT_WINDOW_EXCEEDED_RECOVERY_ATTEMPTS`（=1）：用过一次后若还超窗 ⇒ 直接失败，不再循环。
  let contextWindowExceededRecoveries = 0;
  const trimFilesWritten = () => {
    const seen = new Set();
    const kept = [];
    for (let index = governorState.filesWritten.length - 1;
      index >= 0 && kept.length < FILE_LEDGER_LIMIT;
      index -= 1) {
      const file = governorState.filesWritten[index];
      if (!seen.has(file.path)) {
        seen.add(file.path);
        kept.push(file);
      }
    }
    governorState.filesWritten = kept.reverse();
  };
  // issue #388：`fileWrites` 用**同一个**上限常量（`FILE_LEDGER_LIMIT`）与同一套去重/保新语义。
  // 为什么不另写一个数字：切片 1 报告点名的就是「两处各一个 50」那种会静默不一致的形状。
  const trimFileWrites = () => {
    const seen = new Set();
    const kept = [];
    for (let index = governorState.fileWrites.length - 1;
      index >= 0 && kept.length < FILE_LEDGER_LIMIT;
      index -= 1) {
      const file = governorState.fileWrites[index];
      if (!seen.has(file.path)) {
        seen.add(file.path);
        kept.push(file);
      }
    }
    governorState.fileWrites = kept.reverse();
  };
  // issue #388：把一段消息里写工具声明的**原始**路径记进 `fileWrites` 台账。
  // 主循环与 resume 都只调这一个函数（两份实现 = 两种口径，那正是 #388 的根因形状）。
  // issue #711：exec 的写形态与写目标也走**这一个**入口 —— 同一个 `trimFileWrites`、
  // 同一个 `FILE_LEDGER_LIMIT`，**没有第二份台账**。
  const recordFileWrites = (sourceMessages, round) => {
    for (const write of rawWritePaths(sourceMessages, 0, {
      writeToolNames: resolvedWriteToolNames,
      writeToolPathKeys: resolvedWriteToolPathKeys,
    })) {
      governorState.fileWrites.push({ path: write.path, round, tool: write.name });
      trimFileWrites();
    }
    const execWrites = scanExecWrites(sourceMessages, { cwd });
    // 计数面（甲）：出现写形态的命令条数 —— 解析不出目标的也算，它说的是「这里有写、我不全知道」。
    governorState.execWriteCount += execWrites.writeFormCount;
    // 未解析面（阻断④）：有写形态但没进台账的目标个数 —— 细盲区旗的唯一判据。
    governorState.execWriteUnresolvedCount += execWrites.unresolvedWriteCount;
    // 台账面（乙）：**只把解析得出来、且能绝对化**的目标并进台账，条目第四个键 `via` 记写形态。
    // 猜一个错路径进去比不记更坏：宿主会去 `stat()` 一个模型根本没写的文件。
    for (const write of execWrites.writes) {
      governorState.fileWrites.push({ path: write.path, round, tool: EXEC_TOOL_NAME, via: write.via });
      trimFileWrites();
    }
  };
  // `stallStreak` / `lastStallSignature` 已迁入 `runLoopState`（issue #177 刀5-B）。
  const startedAt = Date.now();
  const configuredDeadline = Number.isFinite(deadlineMs) && deadlineMs > 0
    ? deadlineMs
    : Number.isFinite(timeoutMs) && timeoutMs > 0
      ? startedAt + timeoutMs
      : undefined;
  const elapsedMs = () => Date.now() - startedAt;
  const remainingMs = () => configuredDeadline === undefined
    ? undefined
    : configuredDeadline > startedAt
      ? configuredDeadline - Date.now()
      : configuredDeadline - elapsedMs();
  // #172 A4：修剪逻辑已上提为模块级 `trimGovernorHistory`（线性化、可单测）。
  const addGovernorHistory = (round, summary, l0facts, ts, wrapup, judge) => {
    governorState.runningLog.push({
      round,
      summary,
      ...(summary && typeof summary === "object" ? summary : {}),
      ...(wrapup === undefined || wrapup === null ? {} : {
        planned: "",
        actual: wrapup.summary,
        next: "",
        source: wrapup.done ? "json-done" : "json",
      }),
      ...(judge === undefined || judge === null ? {} : { judge }),
      ts,
    });
    governorState.l0Facts.push({ round, ...l0facts });
    // #172 A4：线性修剪（原为闭包内 O(n²) 的 while 全量重估）
    trimGovernorHistory(governorState);
  };
  const restoreErrorSeen = (l0facts) => {
    // 优先 errorCounts（每轮持久化的累计 count，resume 精确重建）；
    // 旧 schema fallback：errorHashes 每 hash +1（近似，同轮多次同错会少计）
    const counts = l0facts?.errorCounts;
    if (counts && typeof counts === "object") {
      for (const [errorHash, count] of Object.entries(counts)) {
        const current = governorState.errorSeen.get(errorHash)?.count ?? 0;
        governorState.errorSeen.set(errorHash, {
          count: Math.max(current, Number.isFinite(count) ? count : 0),
        });
      }
      return;
    }
    const errorHashes = l0facts?.errorHashes
      ?? (l0facts?.errorHash ? [l0facts.errorHash] : []);
    for (const errorHash of errorHashes) {
      const previous = governorState.errorSeen.get(errorHash);
      const previousCount = Number.isSafeInteger(previous?.count) ? previous.count : 0;
      governorState.errorSeen.set(errorHash, {
        ...(previous ?? {}),
        count: previousCount + 1,
      });
    }
  };
  let messages = initialMessages !== undefined
    ? [...initialMessages]
    : initialUserMessage !== undefined
      ? [{ role: "user", content: [{ type: "text", text: initialUserMessage }] }]
      : [];
  let taskBriefSource = messages;
  // issue #404（工单 BB「复活赛告示」）：`restoreResume`（`src/loop/resume-manager.js`）造好的那条告示
  // 先存在这里，由主循环圈前（`appendResumeTailMessages()` 之后）注入。写成**普通局部变量 + 一对
  // 访问器**（与紧邻的 `taskBriefSource` 同一个先例）：它是「本次 resume 的一次性事实」，不归
  // `runLoopState`（那里放的是要跟整个 run 走、跨 resume 有语义的格子）；注入完就清空，所以
  // guard 补跑桥绕回主循环时不会再注入一次。
  /** @type {{ text: string, slot: string, round: number } | undefined} */
  let resumeNotice;
  // issue #421（中段悬空 `tool_use` 的读侧兜底）：`restoreResume` 在重建好的上下文里找到的「中段悬空、
  // 账本里也没有任何一行结清过它」的 `tool_use`，已经就地补了桩 `tool_result`（并进了它所属那条
  // assistant 紧接的下一条 user 消息）。这里交出来的是**待入账的那几张桩**，每张带自己的 `partOf`
  // （= 它所属那条聚合消息**首片**行的 key，`undefined` = 账本里找不到可接的锚点 ⇒ 只留内存）。
  // 同一个先例（普通局部变量 + 一对访问器）：`restoreResume` 只读账本，写一律在本文件
  // （`appendMessageRowToTranscript` / `persist`），写入口是 `journalResumeMidSequenceToolResults`。
  /** @type {Array<{toolResult: object, round: any, partOf: any, anchorMissDetail?: string}>} */
  let resumeMidSequenceToolResults = [];
  // issue #730（**放弃兜底要可观测**）：`restoreResume` 普查到「悬空而引擎补不出合法桩」的每一格从这里
  // 交出来，成因写在 `reason` / `detail` 里。同一个先例（局部变量 + 一对访问器）：事实由
  // `restoreResume` 算，发事件一律在本文件（事件面只有一处）。修前三格都是**静默**放弃：宿主只读到
  // 下一次请求出网前的 `invalid_messages`（0 次 HTTP），读不出「引擎放弃了这个 run」。
  /** @type {Array<{reason: string, detail?: string, round: any}>} */
  let resumeMidSequenceAbandons = [];
  // issue #1237（crash2 账本形状「结果全落、轮记录未写」的孤儿轮补载体）：一次性标记，
  // 只在圈前第一段跑一次（那里本轮正文尚未开始落盘，不会把「正在进行的轮」误判成孤儿）。
  let resumeOrphanCarriersRepaired = false;
  const messageRounds = new WeakMap();
  for (const message of messages) messageRounds.set(message, 0);
  // 双计数器约定（issue #32 #8）——改这两处语义前先读这里：
  // - `rounds`：**身份**轮号。跨 resume 单调递增（resume 从 transcript 最大 round 续起），
  //   用于 round 编号 / `roundKey` / messageRounds / judge 的"已运行轮数"展示 /
  //   结果 `result.rounds`。它**不是**轮预算。
  // - `budgetRounds`：**本次 runToolLoop 的预算消耗**。每次调用从 0 起计，
  //   resume **不**继承历史（否则续接轮轮号已到顶，主循环一次进不去，
  //   直接被 max_rounds_cap 强制收尾）。用于主循环条件 / `remainingRounds` /
  //   budget hint / reflection `nearLimit` / memory-loss 阈值。
  // 契约：非 resume 单段调用两者数值恒等（都从 0 起、同步自增）。
  // `rounds`（身份轮号）已迁入 `runLoopState.rounds`（issue #177 刀5）；下方口径注释仍然成立。
  // `budgetRounds` 是**另一个**计数器（本次调用的预算消耗），本组未动。
  let budgetRounds = 0;
  // `foldedThrough` 已迁入 `runLoopState.foldedThrough`（issue #177 刀5）。
  // 【C 组】`resumePendingTools` / `resumeTailMessages` / `resumeTranscriptStart` 位于 `runLoopState`。
  const resumeExecutedToolIds = new Set();
  // issue #790：**只服务出网措辞**的「执行过没有」证据集，与上面那格**分开**。
  // 为什么不开一个共用：`resumeExecutedToolIds` 只在「有崩溃现场」那个分支里被填（见
  // `src/loop/resume-manager.js` 里 `if (crashSiteRound || ledgerBoundary !== null)` 那一段），而本单
  // 要补的那一类砖化档案**根本没有崩溃现场**（悬空在**中段**、后面还有引擎正文）⇒ 读那一格永远是空集
  // ⇒ 「执行过」会被说成「无证据」。而把账本恢复行无条件并进去那一格会挪到复放判据
  // （`executedToolIds.has(id) && recordedToolResult !== undefined`）与账本结算状态，超出本单范围
  // ⇒ 宁可多一个只读证据格：它**不参与**任何复放/去重判据，只决定桩的那一句怎么说。
  // 恢复措辞只认账本里的执行证据（消息账本结果行 ∪ `tool-result-unledgered` 兜底行，issue #1273）；
  // 没有账本证据时不推断工具是否执行过。
  const executedEvidenceToolIds = new Set();
  const resumeLedgerToolResults = new Map();
  // issue #769 R3（阻断 A）：**代际边界 = 恢复行通道的生命周期**。恢复行的事件键只有
  // `runId + round + event + 判别子`（`src/store/recovery-rows.js#recoveryEventKey`），**没有** run 代际，
  // 所以「同一个 `runId` 上第二次非续跑」如果不清盘，上一代留下的 `tool-result-unledgered` 兜底行会在下一次续跑时
  // 进入恢复集合并参与过滤 pending 工具（`src/loop/resume-manager.js` 的 pending 过滤），
  // 后果是**跳过那次执行本该发生的副作用**。契约（`docs/host-consumer-contract.md` / `_cn.md` 的
  // 「Ledger recovery rows」）已写明 `runId` = 一条持久化 run lineage、新逻辑 run 必须换新 ID；
  // 这句是那个语义的运行面：`resume !== true` ⇒ 先清恢复行（**只**清恢复行，轮记录账本历史不动）。
  // 这一清**只在持久化开着时才会走到**：`persistence` 不是 `"none"` 时 `persistenceRequired` 才为真，而 `persistClassified` 第一行 `if (!persistenceRequired) return false;` 就先短路 ⇒ 持久化关着时既不碰 store、也不发任何诊断（宿主不能把「没收到诊断」读成「清过了」）。
  // 走能力位：store 没实现 `clearRecoveryRows` ⇒ `persist` 发一条 `persistence_capability_degraded` 并跳过（不抛），与其余可选能力同一口径。
  //
  // issue #769 R5（M2）：**能力缺席与调用失败是两回事**（与上面 `listRecoveryRows` 的 M1/B 同规则）：
  //   · **方法缺席** = 宿主**从未承诺**过这项能力 ⇒ 降级合法（契约已要求这种宿主自己换新 `runId`），
  //     走上面的能力位诊断；
  //   · **方法在而调用失败** = 宿主**承诺了**，而这一次的「已清理」是**假话** ⇒ 不许静默继续：清盘没
  //     成功而旧恢复行仍在场上，下一次续跑就会把**上一代**的 `tool-result-unledgered` 兜底行当本代证据（阻断 A 的脏读）。
  // 因此失败必须走 `fail()`：那才是造 `termination` 的那条路（`reason: "persistence_failed"` +
  // `operation: "clearRecoveryRows"` + `phase: "recovery_rows_clear"` + `sideEffect: "not_started"`）。
  // 修前这一行在那个 `try`/`fail()` 之外：错误对象自己带着 `code`/`phase`，**termination 却缺失**。
  // 续跑只认账本（`ctx.messages = ledgerMessages`），所以调用方这次递进来的 `initialUserMessage` /
  // `initialMessages` **不会**进上下文。这是**设计**（`test/run-state.test.js` 那格的用例名就叫
  // 「ignored on resume」），但修前它是**一声不响**的：宿主把新问题塞进 `initialUserMessage` 再续跑，
  // 模型只会回应「【恢复运行】」告示、完全看不到那个问题（真机评测 `scripts/recall-eval.mjs` 就踩了
  // 这一格，最后靠 `appendUserTurn` 才把问题写进账本）。
  // 这里只**记下**候选字段，是否真的丢了要等 `restoreResume` 跑完才知道——`resume: true` 但没开持久化
  // （`persistence: "none"`）时 `restoreResume` 在 `src/loop/resume-manager.js:448` 直接返回，上面初始化
  // 的那份输入**照旧进请求**（copilot 复审抓到的误报：只判 `resume === true` 会把「没丢」说成「丢了」）。
  // 事件本身在 `emitEvent` 定义之后发（那是 `const`，此处调用会撞 TDZ）。
  const droppedResumeInput = resume === true
    ? [
      ...(typeof initialUserMessage === "string" && initialUserMessage !== "" ? ["initialUserMessage"] : []),
      ...(Array.isArray(initialMessages) && initialMessages.length > 0 ? ["initialMessages"] : []),
    ]
    : [];
  // ── issue #1263（store v2 **P1(b)**）：新一代必须换新 `runId` —— fail-closed 探测 ──────────────────
  // 设计稿 `docs/design/2026-12-27-store-v2-shape.md` §4（拍板：不用 `epoch`）：**账本非空 + `resume !== true`
  // ⇒ 当场明确拒绝**。判据、行数读法、错误形状全在 `src/loop/run-start-guard.js`（那里写了为什么不复用
  // `persistence_failed`：那个 reason 说的是「store 这次没答上」，本格说的是「宿主递的 `runId` 已有账本」）。
  //
  // 为什么必须在 `clearRecoveryRows` **之前**（工单硬约束「不许先写/先清任何东西」）：
  //   · 判据要读的是「上一代留下的账本」。先清恢复行，就会把「只写过恢复行」那种账本（上一代崩在第一条
  //     轮记录之前）擦成空 ⇒ 拒绝判据自己把自己的证据删掉；
  //   · 被拒的 run 必须**盘上一行都不许多**：清盘是一次写（file store 侧删侧车），无论成败都改了盘上状态，
  //     而宿主接下来要拿同一个 `runId` 去续跑、或换个新 ID 从头跑。
  // 这也是 fresh start 路径上进轮循环之前唯一一处 store 调用（`appendRound` / `appendEvent` /
  // `appendRecoveryRow` 全在轮循环里），所以「探到非空就拒」确实拦在第一次写之前。
  //
  // 三个**不探**的分支（工单要求「照旧」）：在续跑（判据见下面那条）；
  // `persistenceRequired === false`（`persistence: "none"`，没有 store 可探，与上面那次清盘同一短路条件，
  // 宿主同样收不到任何诊断）；探针里**方法缺席**的那一张表不参与判定（`listRecoveryRows` 是契约里的可选能力）。
  //
  // **判据是严格拼写 `resume !== true`，与下面那次清盘同一条**（评审一轮 P2）：只有 `resume === true`
  // 才算续跑。这里曾经是 `!resume`（真值判断，想收下 `resume: 'yes'` 那类写法），于是同一个函数里并存
  // 两条判据：`'yes'` / `1` 会**跳过探针**（被当成续跑），随后却因 `resume !== true` **把恢复行清掉** ——
  // 一道闸说「这是接着这本账本跑」、下一行说「这是新一代」，清掉的正是它声称要接着用的那一代证据。
  // 统一后：缺省 / `false` / `null` / `0` / 空串 / `'yes'` / `1` ⇒ 新起 ⇒ 先探（非空即拒）再清，两处
  // 同口径；只有 `resume === true` 放行且不清盘。`resume-manager.js:619` 那条「要不要从账本重建现场」
  // 仍是真值判断（它回答的是另一个问题：会不会去读账本），但它改变不了这里的判定 —— `resume: 'yes'`
  // 加非空账本现在在**第一次写之前**就被拒，不会再出现「一边重建现场一边清掉上一代恢复行」。
  // 两个内置宿主都递真布尔 ⇒ 对它们两种写法同值，差别只在非布尔真值。
  if (resume !== true && persistenceRequired) {
    try {
      const occupancy = await readLedgerOccupancy({ store, runId });
      if (occupancy.nonEmptyChannels.length > 0) {
        throw makeRunIdNotFreshFailure({ runId, occupancy });
      }
      // 评审一轮 P1：恢复行**能写却读不到**（store 有 `appendRecoveryRow`、没有 `listRecoveryRows`）
      // ⇒ 那张表可能装着上一代的执行证据，而探针读不到 ⇒ 占用**未知** ≠ 空 ⇒ 同样 fail-closed。
      // 优先级「非空 > 未知」写在调用处（上面那条先判）：已经看见非空时那条诊断更强（宿主看得见是哪张
      // 表、各几行），不必退到「读不准」这一格。旧口径「缺席 ⇒ 当空集放行」随即会把那份证据清掉。
      if (occupancy.unknownChannels.length > 0) {
        throw makeLedgerOccupancyUnknownFailure({ runId, occupancy });
      }
    } catch (error) {
      // `fail()` 必然抛出**带 termination 的**同一个错误；这里之后 run 一个轮次也没跑、盘上零新增。
      // 三条出口共用 `fail()`：看见非空被拒（`run_id_not_fresh`）、占用读不准被拒
      // （`run_id_occupancy_unknown`）、探针自己读不到（`persistence_failed` + `operation` 点名坏掉的
      // 那个读口 + `phase: "run_start_ledger_probe"`）。
      await fail(error);
      throw error;
    }
  }
  if (resume !== true) {
    try {
      await persist("clearRecoveryRows", runId);
    } catch (error) {
      // `fail()` 必然抛出**带 termination 的**同一个错误（见 `annotateTermination`）；下面那行只是
      // 「万一它哪天不抛了也不静默继续」的兜底，不是第二条出口。
      await fail(error);
      throw error;
    }
  }
  // 判「这次续跑真的从账本重建了对话」：`restoreResume` 只在真恢复时把 `ctx.messages` 换成账本那串
  // （经 setter 写回本函数的 `messages`）⇒ **身份变了**才算重建。身份没变 = 输入照旧在上下文里，
  // 那条 `resume_input_dropped` 就是误报。用身份而不是「有没有 store」：store 在但账本为空时
  // 输入同样被换成空串，那一次确实丢了，该报。
  const messagesBeforeResume = messages;
  try {
    await restoreResume({
    resume,
    store,
    persistenceRequired,
    runId,
    // issue #1259（PR #1260 第二轮第 1 条）：派生量重算里「引数解析失败算不算一次调用」是**配置
    // 门控**的（`src/loop/run-snapshot-executor.js:253`：`"execute"` 那一档照常 `calls += 1`），而
    // `restoreResume` 读的是自己那个 `ctx`（`resume-manager.js:751`）——不是 `runToolLoop` 的形参。
    // 不把它接进来，显式配 `"execute"` 的宿主在续跑时会把「带解析判词且没有结果行」的调用漏计。
    invalidArguments,
    archivedOutputs,
    // issue #1012 ①：续跑侧现在**无条件**注入历史块（带 `HISTORY_BLOCK_PREFIX`，见 resume-manager
    // 的注入点）——那块的所有权交给前缀身份，不再传 `ownsHistoryBlock` 去猜「唯一插入点这轮会不会跑」。
    // issue #78 验收修正：resume 消费可选能力缺失时走与 persist 守卫同一的单条去重诊断通道。
    notifyCapabilitySkipped,
    // issue #326（wo-C）：恢复时把**已入账的折叠摘要**灌回引擎的复用账本 ⇒ 同一折叠输入不再调摘要器。
    // 写成「属性 + 箭头函数」（`test/loop-callback-this.test.js` 钉住的口径），不是方法简写。
    seedFoldSummaries: async (records) => {
      foldSummaryLedger.seedFromRecords(records);
      // issue #601：resume 的折叠账本 = **合并读**（ADR-022 §4）：`folds` 通道 ∪ 轮记录里的
      // `foldedFacts`，按身份去重（`foldId ?? fingerprint ?? sha256(from,to,text)`）、**通道行优先**。
      // **不许**「通道空才回退扫旧记录」：迁移中途失败时两处各有一半，回退式读会漏。
      // 拿不到通道（无 `loadFolds`）时 channelRows=[] ⇒ 退回与旧代码等价的「只读轮记录」（不静默丢折）。
      // 合并读口径唯一（issue #971 ②）：与两侧 store 的 `appendFold` 播种共用 `./folds.js` 的
      // `mergeFoldRecords` / `foldRecordsFromRoundRecords`——身份去重（`foldIdentityKey`）、**通道行
      // 优先**、按 `seq` 升序，全部在那一处。拿不到通道（无 `loadFolds`）⇒ `channelRows=[]` ⇒ 退回
      // 与旧代码等价的「只读轮记录」（不静默丢折）。`cloneState` 逐值副本（与修复前同形）。
      const channelRows = typeof store?.loadFolds === "function"
        ? await store.loadFolds(runId)
        : [];
      const roundFacts = foldRecordsFromRoundRecords(records);
      foldRecordLedger = mergeFoldRecords({ channelRows, roundFacts }).map(cloneState);
      // issue #567：把已入账的折叠身份（`foldId`/`seq`）灌回分配器 ⇒ resume 之后
      // ① 重放同一次折叠拿回**同一个** `seq`（宿主去重不会被 resume 打穿）；
      // ② 新折叠的 `seq` 接在账本最大值之后（严格递增不断档）。#567 之前写的记录没有 `seq`，
      // 按账本顺序（旧 → 新）补号——它本来就只可能是「更早的折」。
      foldIdentity.seed(foldRecordLedger);
      // issue #469（裁决 A）：把账本留给「续写基底播种」用——resume 出来的 run 第一次折叠
      // 拿不到 in-run 闭包（策略实例是新造的），只能靠这份账本。非 resume ⇒ 永不赋值。
      resumedLedgerRecords = records;
    },
    // issue #1257（阶段 2-b）：把 `loadEvents` 的行交给写侧播种（每个 kind 的序号接上、并把「上次
    // 写过的值」初始化为各 kind 最后一行）——与上面 `seedFoldSummaries` 同一个「属性 + 箭头函数」
    // 写法（`test/loop-callback-this.test.js` 钉住的口径）。合并本身在 `resume-manager.js` 里做（OR 进
    // `ctx.*`，位置必须排在两次 `applyRestoredRunState` 之后）；这里只接计数，不反写状态。
    seedRunStateEvents: (rows) => {
      runStateEvents.seedFromEventRows(rows);
    },
    get currentRunState() {
      return runLoopState.currentRunState;
    },
    set currentRunState(value) {
      runLoopState.currentRunState = value;
    },
    get runStateAvailability() {
      return runLoopState.runStateAvailability;
    },
    set runStateAvailability(value) {
      runLoopState.runStateAvailability = value;
    },
    get runStateVersion() {
      return runLoopState.runStateVersion;
    },
    set runStateVersion(value) {
      runLoopState.runStateVersion = value;
    },
    get messages() {
      return messages;
    },
    set messages(value) {
      messages = value;
    },
    get taskBriefSource() {
      return taskBriefSource;
    },
    set taskBriefSource(value) {
      taskBriefSource = value;
    },
    get resumeNotice() {
      return resumeNotice;
    },
    set resumeNotice(value) {
      resumeNotice = value;
    },
    get resumeMidSequenceToolResults() {
      return resumeMidSequenceToolResults;
    },
    set resumeMidSequenceToolResults(value) {
      resumeMidSequenceToolResults = Array.isArray(value) ? value : [];
    },
    get resumeMidSequenceAbandons() {
      return resumeMidSequenceAbandons;
    },
    set resumeMidSequenceAbandons(value) {
      resumeMidSequenceAbandons = Array.isArray(value) ? value : [];
    },
    messageRounds,
    get rounds() {
      return runLoopState.rounds;
    },
    set rounds(value) {
      runLoopState.rounds = value;
    },
    get foldedThrough() {
      return runLoopState.foldedThrough;
    },
    set foldedThrough(value) {
      runLoopState.foldedThrough = value;
    },
    get resumePendingTools() {
      return runLoopState.resumePendingTools;
    },
    set resumePendingTools(value) {
      runLoopState.resumePendingTools = value;
    },
    get resumeTailMessages() {
      return runLoopState.resumeTailMessages;
    },
    set resumeTailMessages(value) {
      runLoopState.resumeTailMessages = value;
    },
    get resumeTranscriptStart() {
      return runLoopState.resumeTranscriptStart;
    },
    set resumeTranscriptStart(value) {
      runLoopState.resumeTranscriptStart = value;
    },
    // 工单 261021（第三刀）：恢复路径要从账本播 `seq` 计数器与崩溃轮的首片行 key。
    get messageSeqByRound() {
      return runLoopState.messageSeqByRound;
    },
    get resumeToolResultRowKey() {
      return runLoopState.resumeToolResultRowKey;
    },
    set resumeToolResultRowKey(value) {
      runLoopState.resumeToolResultRowKey = value;
    },
    get resumeUnledgeredToolResults() {
      return runLoopState.resumeUnledgeredToolResults;
    },
    set resumeUnledgeredToolResults(value) {
      runLoopState.resumeUnledgeredToolResults = Array.isArray(value) ? value : [];
    },
    resumeExecutedToolIds,
    // issue #1043：崩溃轮里「`tool_use` 已落盘、结果行没落盘」的调用该不该**执行一次**，取决于宿主
    // 选的重放档与工具自己的 `replay` 声明，而这两样只有这里拿得到。
    // 都不传 ⇒ 恢复层逐字退回 #833 的默认语义（不替宿主补跑）。
    replayPolicy,
    // issue #1091（M1）：`get` 而不是值拷贝——`resume-manager` 读 `ctx.tools` 拿 `replay: "safe"` 集，
    // 工具面在 run 内可变（函数形态）时它必须读到当轮那份，而不是启动时的快照。
    get tools() {
      return toolSurface.declaredTools;
    },
    // issue #790：出网桩措辞的证据格（上面那段为什么与 `resumeExecutedToolIds` 分开）。
    executedEvidenceToolIds,
    resumeLedgerToolResults,
    toolStats,
    governorState,
    resolvedWriteToolNames,
    resolvedWriteToolPathKeys,
    persist,
    fail,
    restoreErrorSeen,
    addGovernorHistory,
    trimFilesWritten,
    // issue #388：原始写路径台账的裁剪器（与 `trimFilesWritten` 共用 `FILE_LEDGER_LIMIT`）
    // 与台账写入口（resume 从账本重建时调它，不另写一份解析）。
    trimFileWrites,
    recordFileWrites,
    get lowBudgetPrompted() {
      return runLoopState.lowBudgetPrompted;
    },
    set lowBudgetPrompted(value) {
      runLoopState.lowBudgetPrompted = value;
    },
    get foldedRoundCount() {
      return runLoopState.foldedRoundCount;
    },
    set foldedRoundCount(value) {
      runLoopState.foldedRoundCount = value;
    },
    get navigationRecordCount() {
      return runLoopState.navigationRecordCount;
    },
    set navigationRecordCount(value) {
      runLoopState.navigationRecordCount = value;
    },
    get toolErrorCount() {
      return runLoopState.toolErrorCount;
    },
    set toolErrorCount(value) {
      runLoopState.toolErrorCount = value;
    },
    // issue #1259（store v2 阶段 2-c）：`lastToolCall` 以前**只能写在 `runLoopState` 上**（写者是
    // 工具循环里那一处 `advanceLastToolCall`），于是续跑无入口可写 ⇒ 游标在 resume 后归零，
    // `deterministic.lastToolCall` 只能靠重新跑工具才能长回来（设计稿 §8 步骤 1 末段把它列为
    // 「派生量键集不缩小」那条判据的欠账）。这里开一个与 `foldedRoundCount` 同形状的访问器，
    // 让 `restoreResume` 能把账本重算的那份接回来。
    get lastToolCall() {
      return runLoopState.lastToolCall;
    },
    set lastToolCall(value) {
      runLoopState.lastToolCall = value;
    },
    // issue #1259（PR #1260 第 7 条）：装载集的**账本来源**接入口。`toolSurface.loadedToolNames`
    // 每次 `createToolSurface` 都是新建空集（`src/loop/tool-surface.js:266`），而快照写侧读的
    // 就是它（`orchestrator.js:3785`）⇒ 续跑第一次保存会把「崩溃前装载过的工具」全部忘掉。
    // 只开**读**：接线器往这个 Set 里做并集（不替换——续跑这一自己新装载的名字还要继续加）。
    get loadedToolNames() {
      return toolSurface.loadedToolNames;
    },
    get semanticState() {
      return runLoopState.semanticState;
    },
    set semanticState(value) {
      runLoopState.semanticState = value;
    },
    get compactionStats() {
      return compactionStats;
    },
    set compactionStats(value) {
      compactionStats.splice(0, compactionStats.length, ...(Array.isArray(value) ? value : []));
    },
    get todoState() {
      return runLoopState.todoState;
    },
    set todoState(value) {
      runLoopState.todoState = value;
    },
    // 白板（issue 261128-03）：`restoreResume` 经这对访问器把存档里的板灌回来。
    // 没有它，`runLoopState.board` 恒为初值 `""`，随后 `refreshRunState()` 会用空板重建并保存
    // 状态 ⇒ **续跑把白板清空**（copilot 复审判 P1 的现场）。
    get board() {
      return runLoopState.board;
    },
    set board(value) {
      runLoopState.board = typeof value === "string" ? value : "";
    },
    get boardEvents() {
      return runLoopState.boardEvents;
    },
    set boardEvents(value) {
      runLoopState.boardEvents = Array.isArray(value) ? value : [];
    },
    // 逐轮输出账（issue #437，copilot 复审 P1）：`restoreResume` 经这对访问器把存档里的
    // `deterministic.roundOutputTokens` 灌回来，写法与上面 `board` / `boardEvents` **同构**。
    // 没有它，`runLoopState.roundOutputTokens` 恒为初值 `[]`，随后的 `refreshRunState()` 会用这份
    // 空账重建并保存状态 ⇒ **续跑一次之后，逐轮账只剩续跑期间那几条**（与 #986 白板被清空同一个
    // 形状、同一个修法）。`set` 里做 `Array.isArray` 守卫（同 `boardEvents`）：坏形状读成空账，
    // 绝不让非数组进到后面按数组用的地方（轮尾的 `push` / `.at(-1)` 与 `refreshRunState`）。
    get roundOutputTokens() {
      return runLoopState.roundOutputTokens;
    },
    set roundOutputTokens(value) {
      runLoopState.roundOutputTokens = Array.isArray(value) ? value : [];
    },
    get judgeInterceptCount() {
      return runLoopState.judgeInterceptCount;
    },
    set judgeInterceptCount(value) {
      runLoopState.judgeInterceptCount = value;
    },
    get interceptJudgeDecision() {
      return runLoopState.interceptJudgeDecision;
    },
    set interceptJudgeDecision(value) {
      runLoopState.interceptJudgeDecision = value;
    },
    });
  } catch (error) {
    await fail(error);
  }
  const taskBrief = resolveTaskBrief({ task, context, messages: taskBriefSource });
  // issue #1127：文案语言在 task brief 定下来那一刻才能定（"auto" 要读它）。本轮之下所有注入点
  // （强制收尾 / 预算提示 / 审计拦截 / 两条评审意见 / 交付物补齐 / 两个提示文案）共用这一份。
  const controlTextLang = resolveControlTextLanguage({ configured: controlTextLanguage, taskBrief });
  const controlStrings = controlText(controlTextLang);
  const recentSignatures = [];
  const envStallMode = process.env.ERIX_STALL_MODE;
  // 默认 stallDetection 为 {window:4, mode:"consecutive"}（参数默认值，真实项目评估 §5.2：appear 误杀合法重读）。
  // stallDetection:false 显式关闭优先于环境变量（调用方显式关闭不应被 env 重新打开）。
  // 调用方显式传对象时缺省 mode 仍为 appear（只有引擎默认值才是 consecutive）。
  const resolvedStallDetection = stallDetection === false
    ? false
    : envStallMode
      ? { window: stallDetection?.window ?? 4, mode: envStallMode }
      : stallDetection;
  const stallWindow = resolvedStallDetection === false
    ? 0
    : Number.isInteger(resolvedStallDetection?.window) && resolvedStallDetection.window > 0
      ? resolvedStallDetection.window
      : 4;
  const stallMode = resolvedStallDetection?.mode === "consecutive" ? "consecutive" : "appear";
  // `usage`（累计用量）已迁入上方 `runLoopState.usage`（issue #246 第 1 步）：**对象身份不变**
  //（那个格子里的对象就是原来这里新建的那个，初值逐字相同），读写点改走那一格。
  // ── issue #438：用量分账（**纯加法**：`usage` 的口径与形状一字不动）────────────────────────
  // 病根：主循环里 `response` 在续写循环（`stopReason:"max_tokens"`）里被**逐发覆盖**，而轮记录
  // `record.response.usage` 读的就是这同一个变量 ⇒ 一轮真花 700+700+7 = 1407 个 `output_tokens`，
  // 档案只记最后一发的 7（评审实测，200 倍量级失真），而「它只含最后一发」从没写进契约。
  // 分账口径（四个桶，互不重叠）：
  //   · `modelUsage` / `roundUsage` —— 主模型自己的响应（含续写每一发）；
  //   · `engineUsage` / `roundEngineUsage` —— **引擎自发起的调用**：round judge / 收尾归一化 /
  //     折叠摘要 / 强制收尾。混进模型账里，宿主就分不开「模型话多」与「引擎开销大」。
  // `finalGuard` 是宿主回调（引擎不发起、也测不到它的用量）⇒ 两个桶都不计，见契约。
  const modelUsage = { input_tokens: 0, output_tokens: 0 };
  const engineUsage = { input_tokens: 0, output_tokens: 0 };
  let roundUsage = { input_tokens: 0, output_tokens: 0 };
  // issue #437 观测面：**这一轮到底有没有拿到过 usage**。
  // 为什么需要它：`roundUsage` 初值是 `{0, 0}`，provider 不回报 usage 与「真的产出 0 个
  // token」在它上面长得一模一样。把后者写成 0 是**假事实**（仓里的规矩是「拿不到就缺席，
  // 不用 0 顶替」），所以只在见过 usage 时才写 `roundOutputTokens` / 发 `round_usage`。
  let roundSawUsage = false;
  let roundEngineUsage = { input_tokens: 0, output_tokens: 0 };
  let roundEngineCallCount = 0;
  // `latestApiInputTokens` / `latestApiEstimatedTokens` 已迁入上方 `runLoopState`（issue #246 第 1 步，
  // 初值都是 `undefined`）；它们唯一的跨模块读侧是 `providerContext`（本刀改由视图转发）。
  const completionEnabled = completion !== false;
  const completionSignals = Array.isArray(completion?.signals) ? completion.signals : [];
  const maxNoToolRounds = Number.isInteger(completion?.maxNoToolRounds)
    ? Math.max(0, completion.maxNoToolRounds)
    : 3;
  const continuationLimit = Number.isInteger(maxTokenContinuations)
    ? Math.max(0, maxTokenContinuations)
    : 3;
  // `finalText` / `declaredFindings` 已迁入上方 `runLoopState`（issue #246 第 1 步，初值 `""` / `undefined`）。
  // issue #180：累计量就绪，接管 fail() 的载荷读取器（闭包在调用时读实值，含逐轮累加的
  // cacheRead/cacheWrite；usage 与 makeResult 交出的是同一个对象）。
  runLoopState.readLoopPayload = () => ({
    usage: runLoopState.usage,
    rounds: runLoopState.rounds,
    finalText: runLoopState.finalText,
  });
  // issue #386 切片 1：模型最后一次 wrap-up 对象（**已归一化**的那一份，不重新解析）。
  // 与 `declaredFindings` 永远在同一处赋值（`wrapupJson` / `normalizedWrapup` / 强制收尾三处），
  // 所以 `finalGuard` payload 的 `selfReport` 与 `findings` 是同源的。
  let selfReport;
  let forcedFinal = false;
  let lastAssistantContent = [];
  const finalGuardRetryLimit = Number.isSafeInteger(finalGuardMaxRetries)
    && finalGuardMaxRetries >= 0
    ? finalGuardMaxRetries
    : 2;
  const finalGuardTimeout = Number.isFinite(finalGuardTimeoutMs) && finalGuardTimeoutMs > 0
    ? finalGuardTimeoutMs
    : 30_000;
  let finalGuardRetries = 0;
  let verification = typeof finalGuard !== "function"
    ? { status: "skipped", reason: "no_final_guard" }
    : { status: "unverified", reason: "pending" };
  // issue #165：verification 已进入作用域，接管读取器（在此之前的早退 fail() 读到 undefined
  // → run_outcome 记录不带 verification 字段，而不是写一个假状态）。
  runLoopState.verificationReader = () => verification;
  // issue #386 切片 3：`guard_extensions` 只在**真的补跑过**时由 `extendAfterGuard` 现写（未 opt-in
  // 或 opt-in 但一次没补的 run，`metrics` 必须与今天逐字一致），所以这里只声明成可选键——纯注解，
  // 不往字面量里加任何键（加了就等于给未补跑的 run 多一个 `guard_extensions: 0`）。
  // issue #392：`deliverables_machine_only` 同理——只在 guard `skip` + 判据全通过（机器证据单独构成
  // 验收）那一格由 `callFinalGuard` 现写，其余任何一格都不出现这个键。
  /** @type {{ verified: number, skipped: number, revised: number, unverified: number, guard_error: number, deliverables_checked?: number, deliverables_failed?: number, deliverables_machine_only?: number, guard_extensions?: number, deliverable_gap_rounds?: number }} */
  const guardMetrics = {
    verified: 0,
    skipped: 0,
    revised: 0,
    unverified: 0,
    guard_error: 0,
    // issue #386 切片 2：这两个键**只在声明了 `deliverables` 时才存在**——未声明时 metrics 必须与
    // 今天逐字一致（`test/loop-deliverables.test.js` 的 R4-1 回归锚逐字比的就是这份对象）。
    // 语义与既有五个计数同口径：一个 run 内**累计**（多次 guard 调用/多次 revise 各自累加）。
    ...(resolvedDeliverables === undefined
      ? {}
      : { deliverables_checked: 0, deliverables_failed: 0 }),
  };
  // issue #753 C1（新键，纯加法）：宿主 steer 的**计数账**（`diagnostics.steer`）。
  // **不传钩子 ⇒ 整个对象是 `undefined`**，`finish` 因此一个键都不加 ⇒ 「不传钩子 = 逐字零行为变化」
  // 连结果对象的形状都包括在内（判据见 `.steer-753-contract.md` / `docs/host-consumer-contract.md`）。
  // 传了钩子 ⇒ 四个计数恒在：`offered` 是本 run 给了钩子几次机会（= 进圈的轮数），
  // `injected` 是真注入成功的次数，`rejected` 是钩子抛错 / 返回非字符串的次数（**降级不致命**，
  // 口径同 `finalGuard` 失败：只计数、只走 `reportObserverError`，绝不改终局），
  // `lastRound` 是最后一次注入落到的轮号（从未注入 ⇒ `null`）。
  /** @type {{ offered: number, injected: number, rejected: number, lastRound: number|null }|undefined} */
  const steerMetrics = typeof nextUserTurnHook === "function"
    ? { offered: 0, injected: 0, rejected: 0, lastRound: null }
    : undefined;
  // `hadToolUse` 已迁入 `runLoopState`（刀5-B）：初值仍在本行原来声明处现算（求值点/副作用不变），
  // 之前没有任何语句读它，所以只是把存储位置换成状态对象的一格。
  runLoopState.hadToolUse = hasToolUseInMessages(messages);
  // `roundStopReason` 已迁入上方 `runLoopState`（issue #246 第 1 步，
  // 初值 `undefined`）；它的唯一跳文件读侧是 `providerContext`（本刀改由视图转发）。

  const emitEvent = (event) => {
    // issue #173 PR-B：onEvent 抛错从「杀 run」改为「记一笔、继续跑」，与流式观察者同构。
    // 契约（docs/host-consumer-contract.md）：观察者抛错永不改变 run 的终局；要终止 run 用
    // signal.abort()。回调必须同步返回——async 回调的 rejected Promise 不在本通道承诺范围
    // （只有被 await 的 onRound/onToolResult 覆盖）。
    try {
      onEvent?.(event);
    } catch (hostError) {
      reportObserverError(hostError, {
        channel: "onEvent",
        ...(event?.type === undefined ? {} : { type: event.type }),
        ...(event?.round === undefined ? {} : { round: event.round }),
      });
    }
  };

  // issue #261127-17：把「续跑丢掉了调用方这次递进来的输入」变成可观测事实（修前完全静默）。
  // 发在 `emitEvent` 之后是刻意的：它是 `const` 箭头函数，提前调用会撞 TDZ。
  if (droppedResumeInput.length > 0 && messages !== messagesBeforeResume) {
    emitEvent({
      type: "resume_input_dropped",
      runId,
      round: 0,
      fields: droppedResumeInput,
    });
  }

  // issue #1195（PR #1197 复审 N5）：**跳窗口 resume 的缩窗拒收**。旧会话在宽窗口落的板
  // （比如 512k 下写了 1500 token）在窄窗口（256k，闸 1310）resume 时超了当前窗口的预算：
  // `createDeterministicRunState` 那句防御性过滤会静默不写 `board` 键，而内存里的
  // `runLoopState.board` 还是旧值 ⇒ 内存与落盘分裂、且宿主看不到原因。口径：**拒收就是拒收，
  // 但必须响亮** —— 内存与落盘一致地清空旧板，并记一条 `board_rejected`（`detail: "over-limit"`）
  // 说明它在缩窗后被挡掉；窗口够宽时逐字不动（没 resume / 无板的 run 根本进不了这个分支）。
  // 放在 `emitEvent` 之后是刻意的（同上）；也早于首次 `refreshRunState()`（否则那一发会用旧板落盘）。
  // PR #1197 二轮 nit 1：守卫**不再按 `boardMaxTokens !== undefined` 跳过无窗口情况**——下游
  // `createDeterministicRunState` 拿不到窗口时用兜底 1500 卡，这里跳过就会变成「盘上 1500 没写、
  // 内存里还留着 4000 token 的旧板」的分裂。两边读同一个 `normalizeBoardBudget`。
  // PR #1197 二轮 nit 2：`restoreResume` 克隆出的 `currentRunState` 快照也要同步（删掉旧 `board`、
  // 补上这条 `boardEvents`）——首轮还没走到 `refreshRunState()` 就进 `fail()` 的话，那一发会把
  // 带旧板、缺 `board_rejected` 的快照重存落盘。
  if (runLoopState.board !== ""
    && estimateTokens(runLoopState.board) > normalizeBoardBudget(boardMaxTokens)) {
    runLoopState.board = "";
    // 事件对象先建成常量再 push：`boardEvents.push({ type: ... })` 这种写法会被
    // `test/event-tier-coverage-743.test.js` 的 T11 当成未登记的发射原语（它按 `被调名({ type:` 扫）。
    const boardRejectedEvent = { type: "board_rejected", detail: "over-limit", round: 0 };
    runLoopState.boardEvents.push(boardRejectedEvent);
    const snapshot = runLoopState.currentRunState?.deterministic;
    if (snapshot !== undefined && typeof snapshot === "object") {
      delete snapshot.board;
      snapshot.boardEvents = Array.isArray(snapshot.boardEvents)
        ? [...snapshot.boardEvents, boardRejectedEvent]
        : [boardRejectedEvent];
    }
    emitEvent({ type: "board_rejected", detail: "over-limit", round: 0 });
  }

  const recordCompactionStat = (stat, round) => {
    // issue #930：静默自愈不允许——把「这一发是被上游打回来才压的」写进账本。
    // `trigger` 是 `createCompactionStat` 的**一等**可选字段（与 `strategyName` / `userTurnGuard`
    // 同口径：非空才出现），并且 `normalizeCompactionStats` 会把它透传重建 ⇒ 内存态
    // `result.compactionStats` 与 `state.json` 重读**都**看得见它。
    // 早期原型还把它镜像进 `foldSummary.degradeReason`，那是在 `trigger` 还不是一等字段时的绕道；
    // 现在它是一等字段，镜像就成了多余的第二份真相，已删（`degradeReason` 仍归机械降级原因）。
    const normalized = createCompactionStat(stat);
    compactionStats.push(normalized);
    emitEvent({
      type: "compaction",
      round,
      compaction: cloneState(normalized),
    });
    return normalized;
  };

  // issue #326（wo-C）：**TTL 降级事实的产生即入账**。`compactionStats.layers.ttl.triggered` 只有一个计数，
  // 回答不了「这条工具结果被降级成了什么」⇒ provider-runner 每次 attempt 逐条上报，这里立刻写成引擎
  // 命名空间的补充记录（`…:ttl:<fp>`）。生成策略未动：`foldToolResultsForRequest` 仍只改请求视图，
  // `ctx.messages` 依旧存全文；同一 attempt 重试上报同一事实 ⇒ 同指纹同键 ⇒ 幂等（#326 第1步判据）。
  const rememberTtlDegradations = async (roundNumber, degradations) => {
    const byToolUseId = new Map();
    for (const entry of Array.isArray(degradations) ? degradations : []) {
      if (entry === null || typeof entry !== "object" || entry.toolUseId === undefined) continue;
      byToolUseId.set(entry.toolUseId, entry);
    }
    if (byToolUseId.size === 0) return false;
    return appendEngineFactToTranscript(roundNumber, "ttl", {
      ttlDegradations: [...byToolUseId.values()],
    });
  };

  const emitJudge = (info) => {
    if (typeof onJudge !== "function") return;
    // issue #165（additive）：先铺关联字段再铺决策字段——既有字段名与语义一律不动，
    // 只增 runId/model/judgeModel（探不到时字段缺省）；旧宿主按原字段读，行为不变。
    runLoopState.judgeRecordCount += 1;
    try {
      onJudge({ ...runLoopState.judgeRecordCorrelation, ...info });
    } catch (hostError) {
      // issue #173 PR-B：原先是裸 `catch {}`（连 onObserverError 都不通知）。观察者抛错一律
      // 记账：宿主自此能数出自己哪个回调在炸，run 仍照常收尾。
      reportObserverError(hostError, {
        channel: "onJudge",
        ...(info?.round === undefined ? {} : { round: info.round }),
        ...(info?.kind === undefined ? {} : { kind: info.kind }),
      });
    }
  };

  // 把一份 provider usage 累加进一个计数器（issue #438）：只搬四个计数字段，不换算、不补 0、
  // 不改写来源。`cacheRead`/`cacheWrite` 只在来源报过时才出现（与 `usage` 既有口径同构）。
  const accumulateUsage = (target, source) => {
    if (source === null || typeof source !== "object") return target;
    for (const key of ["input_tokens", "output_tokens", "cacheRead", "cacheWrite"]) {
      const value = source[key];
      if (Number.isFinite(value)) target[key] = (target[key] ?? 0) + value;
    }
    return target;
  };

  /**
   * 记一次 provider 调用的用量。
   * `account:"engine"` = 引擎自发起的调用（judge / 归一化 / 折叠摘要 / 强制收尾），
   * 缺省 `"model"` = 主循环里模型自己的响应（含续写每一发）。
   */
  const addUsage = (response, estimatedTokens, { trackLatest = true, account = "model" } = {}) => {
    const source = response?.usage;
    accumulateUsage(runLoopState.usage, source);
    if (account === "engine") {
      accumulateUsage(engineUsage, source);
      accumulateUsage(roundEngineUsage, source);
      roundEngineCallCount += 1;
    } else {
      accumulateUsage(modelUsage, source);
      accumulateUsage(roundUsage, source);
      if (Number.isFinite(source?.output_tokens)) roundSawUsage = true;
    }
    const inputTokens = source?.input_tokens;
    if (Number.isFinite(inputTokens) && trackLatest) {
      runLoopState.latestApiInputTokens = inputTokens > 0 ? inputTokens : undefined;
      runLoopState.latestApiEstimatedTokens = Number.isFinite(estimatedTokens)
        ? estimatedTokens
        : undefined;
    }
  };

  const awaitWithAbort = async (promise) => {
    if (!signal) return promise;
    throwIfAborted(signal);
    let removeAbortListener;
    const aborted = new Promise((_, reject) => {
      const onAbort = () => reject(abortError(signal));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    });
    try {
      return await Promise.race([promise, aborted]);
    } finally {
      removeAbortListener?.();
    }
  };

  const waitForRetry = async (delay) => {
    const sleeping = Promise.resolve().then(() => sleepImpl(delay, signal));
    await awaitWithAbort(sleeping);
    throwIfAborted(signal);
  };

  // 跳通道身份键（工单 261014 T1 / issue #284）：一次调用只分配一次，同值从「第一个可识别的
  // 流式片段」一路带到 tool_use 块、onToolCall fragment、tool_result、事件与投影。
  // 一个 provider attempt 一具注册表：被重试丢弃的那次 attempt 不该与真正执行的那次共用身份；
  // 而 resume 复放的块带着旧值回来，`ensureToolCallKeyOnBlock` 只复用不重生。
  // provider `id` / `tool_use_id` 是协议配对键（`src/messages/rounds.js` 的配对校验、结果复放
  // 查找都靠它），本单只读它、绝不改写它。
  let toolCallKeys = createToolCallKeyRegistry();
  const beginToolCallAttempt = () => {
    toolCallKeys = createToolCallKeyRegistry();
  };
  // 新调用（含 resume 里那条尚未产结果的 pending 调用）的认领：块上已带的值优先（那是同一次
  // 调用的复放把旧值带回来了），本 attempt 的流式片段已绑过的值其次，最后才现场分配。
  const claimToolCallKey = (block, confirmedReplay) => {
    const known = toolCallKeys.peek(block);
    if (known !== undefined) return known;
    return toolCallKeys.claimForBlock(block, confirmedReplay);
  };
  // resume 崩溃现场里那条**尚未产出结果**的 pending 调用：账本重建的上下文里同 id、且**没有配对
  // tool_result** 的那个 tool_use 块就是它本人，它的 key 就是要沿用
  // 的旧值（工单 261014 T1-fix 第 1 项明列的两个确认继承路之一）。已配过结果的同 id 旧块一律
  // 排除 —— 那正是 provider id 跳轮重复时会串号的那一类，所以这里不是「按 id 扫历史」。
  // 确认不到（升级前的旧账本，两端都没有该字段）则交回调用点现场分配：本轮的 tool_use 与
  // 它的 interrupted 结果共用同一个新值，两端仍然一致。
  const crashSitePendingKey = (
    /** @type {any} */ block,
  ) => {
    const id = typeof block?.id === "string" && block.id !== "" ? block.id : undefined;
    if (id === undefined) return undefined;
    let answered = false;
    let pending;
    for (const message of messages) {
      for (const candidate of (Array.isArray(message?.content) ? message.content : [])) {
        if (candidate?.tool_use_id === id && candidate?.type === "tool_result") answered = true;
        if (candidate?.type === "tool_use" && candidate?.id === id
          && typeof candidate?.erix?.toolCallKey === "string"
          && candidate.erix.toolCallKey !== "") pending = candidate.erix.toolCallKey;
      }
    }
    return answered ? undefined : pending;
  };
  // `toolCallKey` 的继承**只认「能确认是同一次调用的复放」**（工单 261014 T1-fix 第 1、2 项）：
  //   · 块上已带值 —— `claimToolCallKey` 的 `peek` 那条路；
  //   · 本轮复放窗口 `toolResultsById` 命中（与工具循环的复放分支同一份数据、同一个键），
  //     此时这次调用的身份**就是那条已记录结果里的身份**。
  // 绝不按 provider `id` 扫历史消息继承：provider 的 tool-call id **不保证 run 内唯一**（轮内
  // index 前缀，或畸形响应兜底成常量 `call_legacy`，见 issue #284），扫历史等于把串号从 `id`
  // 原样搬进 `toolCallKey`；复放也只按结果缓存取，没有「扫历史」这一路。
  // id 仍是协议配对键：只读，不改写，也不拼进 key。
  // 返回 `null` = **本轮不认领任何 key**：复放的记录是升级前写入的（没有 `erix.toolCallKey`），
  // 于是 `tool_use` 与 `tool_result` **两端一致地缺失**——给老记录补一个 key 会比两端都缺更糟
  //（一端有身份、另一端没有，宿主无法判断该信谁），见契约《The field lists》。
  const acceptedToolCallKey = (
    /** @type {any} */ block,
    /** @type {any} */ recordedToolResult,
  ) => {
    if (recordedToolResult === undefined) return claimToolCallKey(block);
    const recorded = recordedToolResult?.erix?.toolCallKey;
    return typeof recorded === "string" && recorded !== "" ? recorded : null;
  };
  const toolCallKeyForFragment = (fragment) => toolCallKeys.keyForFragment(fragment);

  // issue #790：本 run 已经报过的**请求视图桩**（去重面：同一张桩每轮重补只报一次）。
  // 身份 = `(那一单的下标, tool_use id)`——`tool_use_id` 不保证 run 内唯一（#284 实测过 id 复用），
  // 只用 id 会把第二单同一 id 的那张桩说成「已经报过」。集合在本闭包外面，因为它是**跨轮**去重面。
  const requestViewStubSeen = new Set();
  const requestViewStubKey = (stub) => typeof stub?.toolUseId === "string" && stub.toolUseId !== ""
    ? `${String(stub.assistantIndex)}\u0000${stub.toolUseId}`
    : undefined;

  const providerContext = {
    provider,
    // issue #1093（M4）：getter —— 目录段随工具面逐轮变，system 必须读本轮那份（`mainSystem` 逐轮重算）。
    get mainSystem() {
      return systemSurface.mainSystem;
    },
    // issue #1091（M1）：getter —— 请求装配（`provider-runner` 的 `request.tools = ctx.tools`）每次
    // 拿的都是**本轮**解析出的声明集（`refreshToolSurfaceForRound` 已在本轮 `compactBeforeRound` 前刷过）。
    get tools() {
      return toolSurface.providerTools;
    },
    signal,
    // issue #1340：把 run 剩余预算闭包透给 provider runner，重试前据此裁剪。
    remainingMs,
    maxTokens,
    temperature,
    topP,
    stream,
    onDelta,
    onReasoningDelta,
    onToolCall,
    onUsage,
    // 流式片段身份键（跳通道同一 key）：attempt 开始时换一具新注册表，每个 fragment 取（或分配）
    // 一个 key；宿主在流式阶段建的卡因此能在 tool_use 到达时接上同一张卡。
    beginToolCallAttempt,
    toolCallKeyForFragment,
    claimToolCallKey,
    retryOptions,
    retryAttempts,
    backoffBaseMs,
    backoffMaxMs,
    emitEvent,
    // issue #790：出网桩措辞的证据格（上面与 `resumeExecutedToolIds` 分开的那段注释）。
    executedEvidenceToolIds,
    // issue #790：请求视图里插了桩必须能被宿主看到（沿 #730 的 `resume_journal_skipped` 口径，
    // **不新增事件类型**，`reason` 是新值，`detail` 说明插页形状或同页缺口）。去重靠 `requestViewStubSeen`：
    // 砖化的形状**每一轮**都会重新补同一批桩（账本不修），逐轮重报会把一个静态事实当噪声重报
    // （#769 对 `listRecoveryRows` 缺席保持沉默是同一口径）。
    recordRequestViewStub: ({ round, stubs }) => {
      const fresh = (Array.isArray(stubs) ? stubs : []).filter((stub) => {
        const key = requestViewStubKey(stub);
        if (key === undefined || requestViewStubSeen.has(key)) return false;
        requestViewStubSeen.add(key);
        return true;
      });
      if (fresh.length === 0) return;
      // 同一批里不同成因（`detail`）各一条，与 #730 的「共享 `(reason, detail)` 归并成一条」同口径。
      for (const group of groupResumeJournalSkips(fresh.map((stub) => ({
        reason: MID_SEQUENCE_REQUEST_VIEW_STUB,
        detail: stub?.detail,
        round,
      })))) {
        emitResumeJournalSkip({
          round: group.round,
          reason: group.reason,
          count: group.count,
          detail: group.detail, resumed: resume === true,
          // 「给哪些 id」只在新增的这一格里带（既有四条事件逐字不变，#730 钉过旧形状不许动）。
          toolUseIds: fresh
            .filter((stub) => String(stub?.detail) === String(group.detail))
            .map((stub) => stub.toolUseId),
        });
      }
    },
    // issue #292（additive 仓内可观测信号）：请求视图定稿处的 user 轮守卫生效过一次，
    // 就记一条带 userTurnGuard 的压缩统计（并走同一条 compaction 事件通道）。
    recordUserTurnGuard: ({
      round,
      action,
      channel,
      tokensBefore,
      tokensAfter,
    }) => {
      recordCompactionStat({
        tokensBefore,
        tokensAfter,
        layers: createEmptyCompactionLayers(),
        userTurnGuard: action,
        userTurnGuardChannel: channel,
      }, round);
    },
    // issue #296（additive 宿主可见信号）：请求视图守卫退到最后一格（`unrecoverable`）——
    // 视图违反 I1 且源里没有可回补的 user 轮，**这一请求照原样发**。之前这一格对外零信号
    // （`recordUserTurnGuard` 被 `unrecoverable` 滤掉、终局里也看不出），宿主只能看到一个
    // 「No user query found in messages」的 400，无法归因。
    //
    // 为什么是**事件**而不是终局字段：终局形状是公开面，加键要么是 breaking（宿主照旧写死
    // 字段的会错），要么得造一个「成功 run 也带一个永远为空的字段」；而事件是纯加法——不认识的
    // 类型宿主本来就忽略。事件在**请求发出之前**就到，宿主能把随后的 400 归到它身上。
    // 形状对齐同一族的「记账不改变终局」事件（如 `compaction_deferred`）：`{ type, runId?,
    // parentRunId?, round, channel, reason, detail }`，`detail` 首句是固定原文，宿主可直接断言。
    recordUserTurnUnrecoverable: ({ round, channel, reason }) => {
      emitEvent({
        type: "user_turn_guard_unrecoverable",
        ...(runId === undefined ? {} : { runId }),
        ...(parentRunId === undefined ? {} : { parentRunId }),
        round,
        channel,
        reason,
        detail: "the request view still violates the user-turn invariant after every fallback"
          + " (the view and the unfolded source both fail it); the request is sent unchanged and"
          + " an upstream that requires a user query will reject it"
          + ` (reason: ${String(reason)}, channel: ${channel})`,
      });
    },
    recordCompactionLayer: async ({
      layerId,
      round,
      triggered,
      tokensBefore,
      tokensAfter,
      degradations,
    }) => {
      // issue #326（wo-C）：除了计数，还要把「这条工具结果被降级成了什么」逐条留事实（轮末入账）。
      if (layerId === "ttl" && Array.isArray(degradations) && degradations.length > 0) {
        await rememberTtlDegradations(round, degradations);
      }
      if (
        layerId === "ttl"
        && Number.isFinite(triggered)
        && triggered > 0
        && !runLoopState.ttlInjectConsumed
      ) {
        runLoopState.ttlInjectArmed = true;
      }
      const layers = createEmptyCompactionLayers();
      observeCompactionLayer(layers, layerId, {
        triggered,
        tokensBefore,
        tokensAfter,
      });
      recordCompactionStat({
        tokensBefore,
        tokensAfter,
        layers,
      }, round);
    },
    reportObserverError,
    awaitWithAbort,
    waitForRetry,
    estimateMessageTokens,
    // TTL 折叠配置（issue #35）。终稿保护口径与 run-snapshot-executor 的 budgetHintFor 对齐：
    // 剩余轮数 <= 2 / 已发低预算提示时不折叠——
    // 收尾阶段模型常要回头引用早期证据，此时折叠净收益为负。返回 null = 本轮关闭。
    get toolResultFold() {
      const ttlLayer = getCompactionLayer("ttl");
      if (!ttlLayer?.shouldSchedule({
        budgetRounds,
        effectiveMaxRounds: governorState.effectiveMaxRounds,
        lowBudgetPrompted: runLoopState.lowBudgetPrompted,
      })) return null;
      return {
        ttl: resolvedToolResultTtl,
        minTokens: toolResultFoldMinTokens,
        // issue #741：笔记可用性的工具面证据。缺席即未知 ⇒ 占位符走显式未知口径。
        noteTools: toolSurface.noteToolSurface,
        // issue #1205：recall 召回指引的工具面证据；与 `noteTools` 同源（`deriveFrom` 每轮与声明集同批重算）。
        recallTools: toolSurface.recallToolSurface,
      };
    },
    get messages() {
      return messages;
    },
    set messages(value) {
      messages = value;
    },
  };
  // issue #246 第 1 步（正文 §4 step 1 点名的那一条）：`providerContext` 的**状态转发面**改由
  // `makeStateView()` 按这份**显式字段清单**生成——清单 = 本 ctx 能碰的 provider 面状态白名单。
  // 原来这里是五对手写 get/set（`finalText` / `declaredFindings` /
  // `latestApiInputTokens` / `latestApiEstimatedTokens` / `roundStopReason`）加一枚只读 getter
  // （`usage`）；语义逐字相同：活引用、可写（`usage` 仍只读：ESM 严格模式下对它整体赋值抛
  // `TypeError`，而它的**内容**必须可改——provider-runner 用 `ctx.usage.input_tokens = …` 原地
  // 累加与回滚）。
  // 两枚**不是**状态格子的访问器留在字面量里，不在清单里：`messages`（正文 §4 第 5 步整组迁）与
  // `toolResultFold`（§3 的计算型 getter，实现必须留在本文件）。
  //
  // ⚠ 挂回 ctx 一律走 `getOwnPropertyDescriptors`（搬**描述符**：get/set 闭包原样搬过去 ⇒ 仍是活引用）；
  // `Object.assign` / `{ ...view }` 会**调用** getter 把值快照下来。本 ctx 上两种姿势**无可观察差别**
  // （探针实测：值快照挂法下五场景 JSON 逐字节不变——provider-runner 对这六格只做「写回原值」），
  // 但姿势仍与第一刀保持一致：后面的消费者（`terminationContext` / `restoreResume`）里读-改-写承重。
  Object.defineProperties(providerContext, Object.getOwnPropertyDescriptors(
    makeStateView(runLoopState, [
      "finalText",
      "declaredFindings",
      { key: "usage", getOnly: true },
      "latestApiInputTokens",
      "latestApiEstimatedTokens",
      "roundStopReason",
    ]),
  ));
  const callProvider = (options) => runProvider(providerContext, options);

  const executedToolIds = new Set(resumeExecutedToolIds);
  const toolResultsById = new Map(resumeLedgerToolResults);
  // issue #1043：`replay` 档判定（暂存槽 + 本轮声明集的 `replay` 字段），实现住在 `tool-surface.js`。
  const replayForToolUse = (toolUse) => replayForToolUseIn({
    toolUse,
    resumePendingTools: runLoopState.resumePendingTools,
    declaredTools: toolSurface.declaredTools,
  });

  // issue #326（B1）：**引擎自产文本的「产生即入账」**。
  // 轮记录只写 `messages.slice(roundStart)`，而 `roundStart` 在下一次进圈时重新取 `messages.length`
  // （见上方圈顶）⇒ **轮记录落盘之后**才 push 进 `messages` 的引擎消息永远落不进任何一条记录：
  // judge 评审意见（nudge）、扩轮续跑提示、finalGuard revise 意见、强制收尾指令与终稿 assistant。
  // 后果是「模型见过、档案里没有」：`store.load()` 的原始记录里 0 条，追问/审计/resume 都读不到
  // 引擎自己说过什么（探针实测 main 97bd957：messages 有、journal 无）。
  // 这里给这批消息开一条**引擎命名空间的补充记录**，在产生的那一刻写入：
  //   - 不新增 record kind、不新增消息标记字段：形状仍是既有 RoundRecord + 普通 message
  //     （注入内容本身带 #323 的 `meta.source === "judge-control"`，本轮不新造 marker）；
  //   - dedupKey 沿用 `:resume` 先例（引擎命名空间 + 轮号 + 槽位名）⇒ 宿主用默认键写过同行号的行
  //     不会被去重丢掉，同轮同槽位重放幂等（崩溃后重跑不产生第二行）；
  const appendEngineMessagesToTranscript = async (produced, roundNumber, slot) => {
    const messagesToJournal = Array.isArray(produced) ? produced : [produced];
    if (messagesToJournal.length === 0) return false;
    const persisted = await persist("appendRound", runId, {
      round: roundNumber,
      roundKey: `${String(runId)}:round:${String(roundNumber)}`,
      dedupKey: `${String(runId)}:engine:round:${String(roundNumber)}:control:${String(slot)}`,
      messages: cloneState(messagesToJournal),
      ts: new Date().toISOString(),
    });
    return persisted;
  };

  // 工单 261021（第二刀·写侧）→ issue #1274（阶段 3-a-2·换道）：**一条消息一成型就落盘**。
  // 轮记录原本把整轮正文（`messages.slice(roundStart)`）留到轮末才写，于是「模型已经看到、
  // 档案里还没有」的窗口覆盖整轮（工具执行期崩溃 ⇒ 本轮 assistant 正文与已完成的工具结果全丢）。
  //
  // **换道（设计稿 §12.2）**：这一行不再走 `appendRound`（轮通道），而是走 `store.appendMessage`
  // （messages 通道，侧车 `<runId>.messages.jsonl`），行形状是 §2.1 的
  // `{ round, seq, role, origin, message, extId?, ts }`：
  //   · `seq` 轮内从 0 单调递增（计数器仍在 `runLoopState`）⇒ 通道的幂等键就是 `(round, seq)`：
  //     崩溃重跑同 `(round, seq)` 同正文 = 同 payload = 幂等跳过（返 `false`）；同 `(round, seq)`
  //     异正文 = `TranscriptDedupConflictError`（与换道前拿 `dedupKey` 当键的口径等价）；
  //   · `role` 取消息自己的 `role`（闭集 system/user/assistant）；`origin` **由写入方逐点声明**
  //     （`host`/`model`/`tool`/`engine`/`judge`），**不从内容反推**——写侧知道自己是谁产的文，
  //     读侧不需要猜；
  //   · **不再写** `dedupKey = <runId>:msg:<round>:<seq>` 与 `partOf`（§12.3）：分片拼接职责由
  //     `(round, seq)` + 「同轮 `tool_result` 归并」接管（§3 第 2 条，实现在
  //     `src/store/message-rows.js#mergeMessageChannelRows`）；
  //   · 返回值仍是那个**派生行地址** `<runId>:msg:<round>:<seq>`：它不再落盘，只给调用方做锚点
  //     簿记（中段补桩的「有锚才写」判据、崩溃轮的 `resumeToolResultRowKey`），与读侧投影为通道行
  //     派生的 `row_key` 兼容列**逐字同形**（`message-rows.js#materializeMessageChannelRow`）⇒ 旧账本
  //     的锚与新账本的锚在簿记里同一口径；写被拒（幂等跳过 / 冲突）仍返 `undefined`。
  /**
   * @param {any} message
   * @param {number} roundNumber
   * @param {{ partOf?: string, origin?: "host"|"model"|"tool"|"engine"|"judge", extId?: string }} [options]
   *   `origin` 是**声明**不是推导；`partOf` 换道后不再落盘，只留作调用方「该轮已有聚合首片」的
   *   锚点簿记（§12.3：`partOf` 写点 0）。
   */
  const appendMessageRowToTranscript = async (message, roundNumber, options = {}) => {
    if (message === undefined || message === null) return undefined;
    // 轮号不可用 ⇒ 不写这一行（返回 `undefined` = 调用方自己报「那一写没落盘」）。
    // 为什么这里**不**抛 `TypeError`（与两个内置 store 的写侧守卫不同，#811）：送进来的轮号是
    // **引擎自己推出来的**（续跑路径上从账本行 / `messageRounds` 算的），不是宿主直接交的原始行；
    // 而 #811 第 2 条之后非整数轮号的行**根本不参与折叠**，那种值到不了这一格。所以这一格是
    // **存储边界上的最后一道防御**，而「交错了」的响亮信号放在**宿主直接调用的写 API**（store 的
    // append 系列 + `appendUserTurn`）——那才是宿主听得到的地方；在这里抛只会为一个构造上到不了的
    // 输入新增一条 run 级致命路径。调用方里唯一可能递坏轮号的那一格（④ 中段桩）已在发射前自己
    // 跳过它，不令这一道防御替它说话。
    if (!Number.isSafeInteger(roundNumber)) return undefined;
    const seq = runLoopState.messageSeqByRound.get(roundNumber) ?? 0;
    runLoopState.messageSeqByRound.set(roundNumber, seq + 1);
    // 派生行地址（P4 的兼容列：不落盘，只供锚点簿记与读侧 `row_key` 同形）。
    const rowAddress = `${String(runId)}:msg:${String(roundNumber)}:${String(seq)}`;
    const extId = typeof options.extId === "string" && options.extId !== "" ? options.extId : undefined;
    // **能力回落**（换道期唯一允许的分支）：`appendMessage` 是这一轮新开的通道，宿主的 store 可以只
    // 实现换道前那一半。正文「模型看到过的一行，账本里必须有一行」是改造前后都成立的第一判据，
    // 不许因为换了容器就丢 ⇒ 这里探测能力：
    //   · 有 `appendMessage` ⇒ 走 messages 侧车（§12.2 的新形状，`origin` 由调用方声明）；
    //   · 没有 ⇒ 原样回落成换道前那条**轮通道**的 `kind:"message"` 行（`dedupKey` / `roundKey` /
    //     `partOf` 一个不少）⇒ 旧宿主读到的账本与换道前逐字相同，也不发「能力缺席」诊断（没丢事）。
    // 一个 run 用的是同一个 store 实例 ⇒ 同一本账本只会有一种形状，不存在半本混写。
    if (typeof store?.appendMessage !== "function") {
      if (messageChannelCapableAtStart) {
        // 开始时在场、现在不在 ⇒ 不是「带不动」而是能力**掉了**：正文照旧落一条（不丢），
        // 但必须让宿主看得见——静默换通道会让同一个 run 的账本出现两种形状而无人知晓。
        reportObserverError(new Error(
          "transcript store lost appendMessage mid-run: body text fell back to the pre-swap round-channel message row",
        ), {
          channel: "transcript_write",
          reason: "message_channel_capability_lost",
          round: roundNumber,
        });
      }
      const legacyPartOf = typeof options.partOf === "string" ? options.partOf : "";
      const persistedLegacy = await persist("appendRound", runId, {
        round: roundNumber,
        roundKey: `${String(runId)}:round:${String(roundNumber)}`,
        dedupKey: rowAddress,
        kind: MESSAGE_ROW_KIND,
        seq,
        messages: cloneState([message]),
        ts: new Date().toISOString(),
        ...(legacyPartOf === "" ? {} : { partOf: legacyPartOf }),
      });
      return persistedLegacy ? rowAddress : undefined;
    }
    const persisted = await persist("appendMessage", runId, {
      round: roundNumber,
      seq,
      role: message?.role,
      origin: options.origin,
      message: cloneState(message),
      ...(extId === undefined ? {} : { extId }),
      ts: new Date().toISOString(),
    });
    if (!persisted) return undefined;
    return rowAddress;
  };

  // ── issue #1277（阶段 3-b，方案 C）：引擎侧**物化宿主收件** ─────────────────────
  // 把账本里**未物化**的 `input-pending` 事件写成 message 行，并 push 进内存 `messages`（模型本轮要看见）。
  // 姿势与 `injectHostSteerTurn` 同构（宿主注入的一条真用户轮）：走同一条 `appendMessageRowToTranscript`
  // 写侧（seq 由其轮内计数器给，0 起），origin 声明为 `host`。每轮开轮前调：新一轮里新到的待办下一轮会被
  // 接住；已物化的 extId 不再写（C1 恰一次，靠 `appendMessage` 的 extId 幂等）。fresh/resume 同走循环⇒C2。
  // 无 `loadEvents` / 无待办 ⇒ 直接返回 0（现有 run 零回归）。返回本轮实际物化的条数。
  /** @param {number} roundNumber @returns {Promise<number>} */
  const materializePendingInputsIntoRound = async (roundNumber) => {
    // `persistence: "none"` ⇒ 一个读口都不碰（#1263-5）：持久化关着时既不读 events、也不写正文，
    // 物化自然不发生（没有 store 可物化）。
    if (!persistenceRequired) return 0;
    // issue #1277（方案 C，评审二轮 P2）：`loadEvents` 自 #1261 起是**必需**方法；启动校验后若方法消失，
    // 不能当「无待办」静默跳过——缺方法这一支也 fail-closed，phase 传物化腿名（非 resume_*）。
    if (typeof store?.loadEvents !== "function") {
      throw runStateEventsUnreadableError(
        new Error("store.loadEvents is missing (required TranscriptStore method since issue #1261); refusing to skip pending inputs on the materialise leg"),
        runId,
        INPUT_PENDING_MATERIALIZE_PHASE,
      );
    }
    /** @type {any[]} */
    let eventRows;
    try {
      eventRows = await store.loadEvents(runId);
    } catch (error) {
      // issue #1277（方案 C，评审 P2）：**读不到 ≠ 没有**。loadEvents 在物化腿报错不能当「无待办」静默
      // 降级（否则这一句可能不问就跑完、无失败面）。复用既有同名终局 `run_state_events_unreadable`。
      throw runStateEventsUnreadableError(error, runId, INPUT_PENDING_MATERIALIZE_PHASE);
    }
    if (!Array.isArray(eventRows)) {
      throw runStateEventsUnreadableError(
        new Error(`store.loadEvents resolved a ${typeof eventRows}; the event read surface must resolve an array`),
        runId,
        INPUT_PENDING_MATERIALIZE_PHASE,
      );
    }
    if (eventRows.length === 0) return 0;
    // 已物化判据：extId 已落进 messages（新行有 extId，旧行有 messages[].meta.extId）。
    /** @type {any[]} */
    let matRows = [];
    if (typeof store?.loadMessages === "function") {
      try { matRows = await store.loadMessages(runId); } catch { matRows = []; }
    }
    if (matRows.length === 0) {
      try { matRows = await store.load(runId); } catch { matRows = []; }
    }
    // 回退路拿到的 `load()` 可能已把待办投影成伪行（`pending: true`）——它们不是已物化行，
    // 否则伪行的 extId 会被 `collectMaterializedExtIds` 自认已物化⇒该待办永远不物化。先剔伪行。
    matRows = (Array.isArray(matRows) ? matRows : []).filter((row) => row?.pending !== true);
    const materialized = collectMaterializedExtIds(matRows);
    const writtenExtIds = await materializePendingInputs({
      appendMessageRow: async (message, round, options) => {
        messages.push(message);
        if (Number.isSafeInteger(round)) messageRounds.set(message, round);
        return appendMessageRowToTranscript(message, round, options);
      },
      eventRows,
      materializedExtIds: materialized,
      newRound: roundNumber,
    });
    return writtenExtIds.length;
  };

  // ── issue #753 C1：宿主的**轮边界注入口** ──────────────────────────────────────────────
  // 病根（#753 正文现验）：`task` 起跑给死之后宿主**零注入口**，跑偏了只能弃单——引擎内部早就有
  // 「在安全点注入一条 user 文本」的机器件（judge nudge / 扩轮提示 / finalGuard revise / 强制收尾），
  // 能力面却没有一个「宿主把文本递进来」的槽位。本闭包就是把那台机器件**对宿主开的入口**。
  //
  // 与引擎自产控制文本的两点差别（判据，不是风格）：
  //   · 它是 `role:"user"` 的**真用户轮**（`meta.source === "host-steer"`），不是
  //     `judge-control` 控制文本 ⇒ 天然满足 `isRealUserTurn`（`src/loop/request-user-view.js`，#292），
  //     折叠层因此有义务在请求视图里把它留住；
  //   · 它走 `appendMessageRowToTranscript` 的 **`kind:"message"` + `seq` 消息行**，所以它折进本轮
  //     轮记录、`store.load()` 读得到正文、resume 重放同 `(round, seq)` = 同 dedupKey = 幂等跳过；
  //     **不需要**另开一条 `:control:` 行（那是「轮记录落盘之后才产生的文本」的待遇）。
  //
  // 失败口径（`finalGuard` 失败的同族，见 `src/loop/termination.js` 的 guard error 分支）：
  // 钩子抛错 / 返回非字符串 ⇒ 记一笔 + `reportObserverError(..., { channel: "nextUserTurn" })` +
  // 本轮跳过，**绝不改终局**。返回 `null` / `undefined` / 空串 ⇒ 本轮无事，零事件零账本变化。
  // 钩子是**同步**的：引擎不等它（没有超时 ⇒ 也就不需要 `config.*` 新叶）。
  const HOST_STEER_SOURCE = "host-steer";
  const injectHostSteerTurn = async (roundNumber) => {
    if (typeof nextUserTurnHook !== "function" || steerMetrics === undefined) return false;
    steerMetrics.offered += 1;
    /** @type {unknown} */
    let offered;
    let rejected = false;
    try {
      offered = nextUserTurnHook({
        runId,
        round: roundNumber,
        rounds: runLoopState.rounds,
        usage: { ...runLoopState.usage },
      });
    } catch (error) {
      rejected = true;
      reportObserverError(error, { channel: "nextUserTurn", round: roundNumber });
    }
    if (!rejected && offered !== null && offered !== undefined && typeof offered !== "string") {
      rejected = true;
      reportObserverError(
        new TypeError(
          "capabilities.hooks.nextUserTurn must return a string, null or undefined"
          + ` (got ${typeof offered})`,
        ),
        { channel: "nextUserTurn", round: roundNumber, returned: typeof offered },
      );
    }
    if (rejected) {
      steerMetrics.rejected += 1;
      return false;
    }
    // `null` / `undefined` / 空串：本轮无事。**空串不注入**——注入一条空 user 消息是把噪声
    // 塞进请求视图，而它既不是「宿主递进来的话」也过不了「有内容」的常识；也不记 observer error
    // （钩子返回的是一个合法的字符串，只是没话可说），所以它既不算 injected 也不算 rejected。
    if (typeof offered !== "string" || offered === "") return false;
    const steerMessage = {
      role: "user",
      meta: { source: HOST_STEER_SOURCE },
      content: [{ type: "text", text: offered }],
    };
    messages.push(steerMessage);
    messageRounds.set(steerMessage, roundNumber);
    // 入账与其余正文同一条写侧：失败语义（`persist` 的持久化账本）与 `seq` 计数器只有一处。
    // `origin: "host"` 是**声明**：这条正文是宿主在轮边界递进来的（`meta.source === "host-steer"`），
    // 不是引擎从内容里猜出来的（§12.2：origin 由写入方声明）。
    await appendMessageRowToTranscript(steerMessage, roundNumber, { origin: "host" });
    // `injected` 记的是「模型看得见」这一事实（消息已进 `messages`），不是「盘上那一行写成了」：
    // 存储故障走的是持久化那条既有终局路（与所有正文行同口径），不在本计数里降级。
    steerMetrics.injected += 1;
    steerMetrics.lastRound = roundNumber;
    emitEvent({ type: "host_steer_injected", round: roundNumber, chars: offered.length });
    return true;
  };

  // issue #421（中段悬空 `tool_use` 的读侧兜底）：把 `restoreResume` 补在上下文里的那几张桩
  // **落进账本**。
  //
  // 写侧复用消息行 + `partOf`，锚点**逐张自带**（中段悬空可能发生在**任何一轮**），
  // 而每张桩只能并进它自己那条聚合消息。锚点由 `restoreResume` 在**落盘行**上算好
  // （`firstSliceRowKeyOf` = 该聚合消息**首片**行的 key）—— #430 的纪律在这里同样成立：
  //   · 锚点只在首片；分片 key 不是合法的 `partOf` 目标（`foldLedgerMessages` 对分片不新增条目，
  //     它的 key 指向的是「下一条逻辑消息」）；
  //   · 本函数每张桩都 `partOf` 同一个（首片）锚点，**从不推进**成刚写那条分片的 key。
  //
  // 幂等：桩一旦落账，它的 `tool_use_id` 就进了账本的结果集合 ⇒ 下一次恢复的
  // `ledgerToolResultIds` 认它 ⇒ `pendingMidSequenceToolUses` 不再返回它，本函数拿到的就是空数组。
  // 所以不需要额外去重键：
  // 「该不该补」的判据只有一份（账本），不是「写完再查一遍重不重」。
  //
  // 锚点缺失（升级前的旧账本：正文在轮载体行里、根本没有消息行）⇒ **不入账**，只留内存里的桩。
  // 那种账本上新写消息行会被折叠层拼到载体行后面（桩变成**另一条** user 消息 ⇒ 孤立 `tool_result`），
  // 比今天更坏。走既有 `onEvent` 通道报一声，宿主可以据此知道「下次恢复还得再补一次」。
  //
  // issue #730（**四条放弃路径都要出声**）：这个函数是「引擎放弃兜底」的集中出口，现在逐条报：
  //   ① 普查判悬空、而同页合并拒了（聚合消息串了味）与 ② 非目标形状（紧接的不是 user / 一条结果
  //      都没有）——两者都在 `restoreResume` 里定了成因，经 `resumeMidSequenceAbandons` 交过来；
  //      它们**一张桩都不产出** ⇒ 必须排在下句早退**之前**，否则无声消失。
  //   ③ 锚点缺失（既有那条）——现在额外带一个 `detail` 说清是哪一种（探针缺席 / 载体已带正文 /
  //      账本真没那一行），这三件事对宿主完全不同：只有第一种补上探针就能闭合。
  //   ④ 有锚点、该落账，而 `appendMessageRowToTranscript` 返回 `undefined`（轮号不是安全整数，或
  //      写被返回 `false`）——修前这里一声不响，账本里没那一行而宿主以为已闭合。
  /** 同一条 `resume_journal_skipped` 的形状只在这里拼一次（`detail` 缺席时**不带**那个键）。
   * issue #790：`toolUseIds` 同样「缺席就不带」⇒ 既有四条事件的字节逐字不变（纯加法）。
   * @param {{round: any, reason: string, count?: number, detail?: string, toolUseIds?: any[], resumed?: boolean}} skip */
  const emitResumeJournalSkip = ({ round, reason, count, detail, toolUseIds, resumed }) => emitEvent({
    type: "resume_journal_skipped",
    runId,
    ...(parentRunId === undefined ? {} : { parentRunId }),
    round,
    reason,
    count,
    ...(detail === undefined || detail === null ? {} : { detail }),
    ...(Array.isArray(toolUseIds) && toolUseIds.length > 0 ? { toolUseIds, ...(resumed === true ? { resumed: true } : {}) } : resumed === true ? { resumed: true } : {}),
  });

  /** 同一批成因按 `(reason, detail)` 归并成**一条**事件（数量在 `count`，轮号取第一条）。 */
  const groupResumeJournalSkips = (entries) => {
    /** @type {Map<string, {reason: any, detail: any, round: any, count: number}>} */
    const groups = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const key = `${String(entry?.reason)}\u0000${String(entry?.detail)}`;
      const found = groups.get(key);
      if (found !== undefined) {
        found.count += 1;
        continue;
      }
      groups.set(key, { reason: entry?.reason, detail: entry?.detail, round: entry?.round, count: 1 });
    }
    return [...groups.values()];
  };

  const journalResumeUnledgeredToolResults = async () => {
    const recovered = runLoopState.resumeUnledgeredToolResults;
    runLoopState.resumeUnledgeredToolResults = [];
    /** @type {Map<number, string>} */
    const anchors = new Map();
    for (const entry of recovered) {
      if (!Number.isSafeInteger(entry?.round)) {
        throw new Error("unledgered tool_result recovery row has an invalid round");
      }
      const anchor = entry.partOf ?? anchors.get(entry.round)
        ?? (entry.round === runLoopState.rounds ? runLoopState.resumeToolResultRowKey : undefined);
      const persistedRowKey = await appendMessageRowToTranscript(
        { role: "user", content: [entry.toolResult] },
        entry.round,
        {
          origin: "tool",
          ...(typeof anchor === "string" && anchor !== "" ? { partOf: anchor } : {}),
        },
      );
      if (persistedRowKey === undefined) {
        throw new Error(`unledgered tool_result ${String(entry.toolUseId)} could not be restored to the message ledger`);
      }
      if (typeof anchor === "string" && anchor !== "") {
        anchors.set(entry.round, anchor);
      } else {
        anchors.set(entry.round, persistedRowKey);
      }
      if (entry.round === runLoopState.rounds && runLoopState.resumeToolResultRowKey === undefined) {
        runLoopState.resumeToolResultRowKey = anchors.get(entry.round);
      }
    }
  };

  const journalResumeMidSequenceToolResults = async () => {
    const stubs = resumeMidSequenceToolResults;
    // 一次性交接：guard 补跑桥会回到主循环，这批不得被第二次入账。
    resumeMidSequenceToolResults = [];
    const abandons = resumeMidSequenceAbandons;
    resumeMidSequenceAbandons = [];
    // ①② 放弃兜底的成因：它们在下面的早退**之前**就要发完（一张桩都没有的放弃才是今天听不见的那些）。
    for (const group of groupResumeJournalSkips(abandons)) {
      emitResumeJournalSkip({ round: group.round, reason: group.reason, count: group.count, detail: group.detail });
    }
    if (!Array.isArray(stubs) || stubs.length === 0) return;
    const unanchored = stubs.filter((stub) => typeof stub?.partOf !== "string" || stub.partOf === "");
    if (unanchored.length > 0) {
      // ③ 同一个成因码下的几种详情（`anchorMissDetail` 由 `restoreResume` 在落盘行上算好）。
      for (const group of groupResumeJournalSkips(unanchored.map((stub) => ({
        reason: "mid_sequence_aggregate_row_not_in_ledger",
        detail: stub?.anchorMissDetail,
        round: stub?.round,
      })))) {
        emitResumeJournalSkip({ round: group.round, reason: group.reason, count: group.count, detail: group.detail });
      }
    }
    const writeRefused = [];
    for (const stub of stubs) {
      if (typeof stub?.partOf !== "string" || stub.partOf === "") continue;
      // issue #811（裁决 A）：轮号不可用的桩**不进 ④ 的发射路径**，也不写。
      // 为什么不是「写被拒」：④ 那句话讲的是「store 收了这一行却没落盘」，而这里 **store 根本没被
      // 调用过**；借用那个码会把「轮号不可用」报成「append 没落盘」，那是假话。为什么不抛：这一格的
      // 轮号是**引擎自己从账本推出来的**（不是宿主交进来的原始行），而 #811 第 2 条之后非整数轮号的
      // 行根本不参与折叠 ⇒ 这条路已经关掉；为一个构造上到不了的输入新增一条 run 级致命路径，正是
      // 本单在删的那类债。取值集不许新增 ⇒ 「跳过不发射」是唯一诚实的形状：桩仍活在本次上下文
      // （合法性不塌），只是不落账，下一次恢复还得再补（与 #421 的降级同一代价）。
      if (!Number.isSafeInteger(stub.round)) continue;
      const persistedRowKey = await appendMessageRowToTranscript(
        { role: "user", content: [stub.toolResult] },
        stub.round,
        { origin: "tool", partOf: stub.partOf },
      );
      // ④ 写被拒（返回 `undefined`）不是「无事发生」：那张桩只活在本次上下文里，下一次恢复还得再补。
      if (persistedRowKey === undefined) {
        writeRefused.push({
          reason: MID_SEQUENCE_ABANDON_ROW_WRITE_REFUSED,
          // 轮号合法已经在上面那行守卫里担下了 ⇒ 这一格只剩「store 自己没收」这一件事。
          detail: RESUME_JOURNAL_SKIP_DETAIL_APPEND_SKIPPED,
          round: stub.round,
        });
      }
    }
    for (const group of groupResumeJournalSkips(writeRefused)) {
      emitResumeJournalSkip({ round: group.round, reason: group.reason, count: group.count, detail: group.detail });
    }
  };

  // issue #326（wo-C）：**引擎自产「上下文事实」的产生即入账**——沿用上面同一先例的形状与命名空间风格
  // （引擎命名空间 + 轮号 + 槽位名），只多一个**事实指纹**后缀：同一事实崩溃后重跑幂等，不同事实
  // 换键 ⇒ 不会被 #326 第1步的「同 key 异 payload = 冲突」判据误伤（一轮里可能发生两次不同折叠）。
  //
  // 覆盖两类「模型见过、档案里没有」：
  //   - `fold:<fp>`：本次折叠**实际喂给模型的那份摘要**（轮记录只写 `messages.slice(roundStart)`，
  //     而 `roundStart` 取的是折叠**后**的长度 ⇒ 摘要消息永远不进任何轮记录；探针实测 journal 0 条）；
  //   - `ttl:<fp>`：某条工具结果在请求视图里**被降级成了什么**（占位符逐字 + 原始体积 + 原文指纹）。
  //
  // 与 `:control:` 行的唯一差别：这类事实不是消息 ⇒ `messages: []`。不往 `messages` 里掺正文是因为
  // `restoreResume()` 用 `records.flatMap(record.messages)` 重建上下文，掺进去就是把同一份正文恢复两遍；
  // 也不计入 `persistedTranscriptLength`（那个计数按「已落盘消息数」口径，空行加 0）。
  const appendEngineFactToTranscript = async (roundNumber, slot, facts) => {
    const factFingerprint = stableFingerprint(facts ?? {});
    const persisted = await persist("appendRound", runId, {
      round: roundNumber,
      roundKey: `${String(runId)}:round:${String(roundNumber)}`,
      dedupKey: `${String(runId)}:engine:round:${String(roundNumber)}:${String(slot)}:${factFingerprint.slice("sha256:".length)}`,
      messages: [],
      ts: new Date().toISOString(),
      ...(facts ?? {}),
    });
    return persisted;
  };

  // ── issue #769：恢复事实的**恢复行写入口**（两种事件各一个）─────────────────────────────
  // 形状沿用上面 `appendEngineFactToTranscript` 那条先例：一条一个事件、`messages: []`（**不载正文**，
  // 否则 `restoreResume` 的 `records.flatMap(record.messages)` 会把同一份正文恢复两遍）、
  // `dedupKey` = 唯一事件键（同事件重放 = 同 key 同 payload = `appendRound` 幂等跳过；payload 指纹
  // 不含顶层 `round`/`ts`，见 `src/store/transcript-dedup.js#PAYLOAD_VOLATILE_FIELDS`）。
  // 不计入 `persistedTranscriptLength`：那个计数按「已落盘的**逻辑消息**条数」口径，空行加 0。
  // 失败口径与任何其它账本 append 相同（`persist` 重试耗尽后抛持久化失败）——本切片不新增例外。
  //
  // **通道（第 2 段的换道裁决）：走 `store.appendRecoveryRow`，不再走 `appendRound`。**
  // `appendRound` 是**轮记录通道**：行一进去就成了一条「轮记录」，而恢复行**不是一轮**——实测把 29 个
  // 读轮记录的用例弄红了（`store.load()` 的行序/索引与 `messages`、聚合预算、`onRound` 观察器、
  // 261021 golden 夹具、`interceptJudgeDecision` 那条「当轮记录带 judge 字段」……）。新通道与轮记录
  // 同目录、同样 append-only、同样靠 `src/store/transcript-dedup.js` 幂等，但**不进** `load()` /
  // `loadRawRows()`（实现：`src/store/file.js#recoveryRowsPath` 与 `src/store/memory.js`）。
  // store 没实现 `appendRecoveryRow` 时走现成的能力位机制：`persistClassified` 开头那一问就会
  // **跳过并上报一次** `persistence_capability_degraded`，**不抛**（同一方法只报一次）；恢复只信账本，
  // 不再依赖 run snapshot 兜底。
  /**
   * Preserve the exact result when its message row is rejected.
   * @param {any} toolResult @param {number} roundNumber @returns {Promise<boolean>}
   */
  const appendUnledgeredToolResultRecoveryRow = async (toolResult, roundNumber) => {
    const toolUseId = toolResult?.tool_use_id;
    if (typeof toolUseId !== "string" || toolUseId === "") return false;
    if (!Number.isSafeInteger(roundNumber)) return false;
    return persist("appendRecoveryRow", runId, buildUnledgeredToolResultRecoveryRow({
      runId, round: roundNumber, toolUseId, toolResult: cloneState(toolResult),
    }));
  };
  const refreshRunState = async ({
    semantic = false,
    inject = false,
  } = {}) => {
    if (typeof todoStateProvider === "function") {
      try {
        runLoopState.todoState = await todoStateProvider({ runId, rounds: runLoopState.rounds });
      } catch (error) {
        runLoopState.todoState = {
          status: "error",
          detail: String(error?.message ?? error).slice(0, 80),
        };
      }
    }
    const deterministic = createDeterministicRunState({
      runId,
      stateVersion: runLoopState.runStateVersion,
      // issue #1261（store v2 阶段 2-d）：`deterministic.eventsWatermark` 随快照通道一起删——
      // 事件已是不可重算事实的唯一来源，没有「快照收编到哪」需要记账。
      rounds: runLoopState.rounds,
      runRounds: budgetRounds,
      maxRounds: governorState.effectiveMaxRounds,
      lowBudgetPrompted: runLoopState.lowBudgetPrompted,
      toolStats,
      // issue #608：`last=` 一格（最近一次不同入参的调用；同入参重调长成 `×N`）。
      lastToolCall: runLoopState.lastToolCall,
      filesWritten: governorState.filesWritten,
      fileWritesBlind: isFileWritesBlind(toolStats, governorState.fileWrites),
      todo: runLoopState.todoState,
      foldedRounds: runLoopState.foldedRoundCount,
      navigationRecords: runLoopState.navigationRecordCount,
      terminationReason: runLoopState.currentTerminationReason,
      toolErrorCount: runLoopState.toolErrorCount,
      unpersisted: errorLedger.toUnpersisted(),
      compactionStats,
      // issue #386 切片 3：guard 补跑配额随 run-state 落盘（**跨 resume 不重置**的成本闸）。
      guardExtensionUsed: governorState.guardExtensionUsed,
      // issue #930：超窗自恢复配额随 run-state 落盘（同上，跨 resume 不重置）。
      contextWindowRecoveryUsed: governorState.contextWindowRecoveryUsed,
      // issue #971 ④：折叠通道缺失的降级事实随 run-state 落盘（无 listener 时仍可事后查，不静默）。
      storeFoldsChannelAbsent: governorState.storeFoldsChannelAbsent,
      storeFoldsChannelWriteFailed: governorState.storeFoldsChannelWriteFailed,
      // 白板（第一刀）：本 run 现状整块 + 拒收审计随 run-state 落盘（每轮整块注入、resume 可读回）。
      board: runLoopState.board,
      boardEvents: runLoopState.boardEvents,
      // issue #1195：白板闸门的权重跟着窗口派生（与 fold-llm 的 decideBoard 同一个数）。
      ...(boardMaxTokens === undefined ? {} : { boardMaxTokens }),
      // issue #437 观测面：逐轮输出账随 run-state 落盘（可事后从 state.json 查每轮输出）。
      roundOutputTokens: runLoopState.roundOutputTokens,
      // issue #1091（M4）：已装载集快照（名字集，**不是** `toolStats` 那张计数表）。
      loadedTools: [...toolSurface.loadedToolNames],
    });
    if (semantic && typeof semanticStateProvider === "function") {
      try {
        const provided = await semanticStateProvider({
          runId,
          state: deterministic,
          previous: runLoopState.semanticState,
        });
        if (provided !== undefined) runLoopState.semanticState = provided;
      } catch (error) {
        runLoopState.semanticState = {
          status: "error",
          text: "",
          semanticStateVersion: runLoopState.runStateVersion,
          detail: String(error?.message ?? error).slice(0, 80),
        };
      }
    } else if (
      runLoopState.semanticState
      && runLoopState.semanticState.semanticStateVersion !== undefined
      && runLoopState.semanticState.semanticStateVersion !== runLoopState.runStateVersion
    ) {
      runLoopState.semanticState = {
        ...runLoopState.semanticState,
        status: "stale",
      };
    }
    runLoopState.currentRunState = withSemanticRunState({
      ...deterministic,
      stateAvailability: { ...runLoopState.runStateAvailability },
    }, runLoopState.semanticState);
    runLoopState.currentRunState.rendered = renderRunState(runLoopState.currentRunState, boardRenderOptions);
    if (inject) {
      messages = upsertRunStateInMessages(messages, runLoopState.currentRunState.rendered);
    }
    // issue #1257（阶段 2-b）→ #1261（2-d）：这个刷新点现在只做**一条**落盘动作——把变了的事实追成
    // 事件行。它走 `persist("appendEvent", ...)` 同一条重试链：能力缺席走响亮降级诊断，**重试耗尽即抛
    // `persistence_failed`**（见 `appendRunStateEvents` 上方那段）——也就是说它**是**一个新的致命点，
    // 与 `appendRound` 同档。原来的第二腿（写快照）已随快照通道一起删除。
    await appendRunStateEvents();
    return runLoopState.currentRunState;
  };

  // issue #394：强制收尾那一路的**入账口**（`forceFinalIfNeeded` 结清尾部悬空 `tool_use` 时用）。
  // 为什么是回调而不是在 `src/loop/termination.js` 里写一份：那个模块不持有 store、不碰 persist
  // （journal 写入一直是 orchestrator 的职责面），结清动作的**入账口径**必须与这里同一份。
  // 为什么 `forceFinalAndJournal` 要把它排除在自己的切片之外：这条消息已经当场落了一行，
  // 再跟着切片落一次就是同一条 `tool_result` 两行 ⇒ `load()` 折回来会有两条结果指向同一个
  // `tool_use`，`validateMessages` 以「多余的结果」拒掉历史（resume 复发）。
  const journaledPendingTailToolResult = new WeakSet();
  const journalPendingTailToolResult = async (message, roundNumber) => {
    await appendEngineMessagesToTranscript(message, roundNumber, "forced-final-tool-result");
    journaledPendingTailToolResult.add(message);
  };

  const terminationContext = {
    finalGuard,
    finalGuardTimeout,
    // issue #386 切片 2：已规范化的判据清单（`undefined` = 未声明 ⇒ 引擎侧一条分支都不走）。
    deliverables: resolvedDeliverables,
    toolSignal,
    signal,
    awaitWithAbort,
    emitEvent,
    guardMetrics,
    addUsage,
    estimateMessageTokens,
    // issue #1093（M4）：getter —— 与 providerContext 同源，终态/收尾也读本轮重算后的 system。
    get mainSystem() {
      return systemSurface.mainSystem;
    },
    // issue #926：`cacheStablePrefix` 不再递给下面这个上下文——请求视图原样发出。
    maxTokens,
    temperature,
    topP,
    provider,
    wrapupEnabled,
    throwIfAborted,
    messageRounds,
    usage: runLoopState.usage,
    // issue #438：run 级分账两桶（`usage` 仍是两者之和，逐字不动）。
    modelUsage,
    engineUsage,
    compactionStats,
    refreshRunState,
    fail,
    // issue #165：终局汇总记录的发射口（实现在上方 fail 附近，自己吞宿主回调抛错）。
    emitRunOutcome,
    errorLedger,
    get messages() {
      return messages;
    },
    // issue #394：结清尾部悬空 `tool_use` 的入账回调（强制收尾那一路；见上面那个 WeakSet）。
    journalPendingTailToolResult,
    // Tail wording uses the same execution evidence as request-view repair.
    get executedToolIds() {
      return new Set([...executedToolIds, ...executedEvidenceToolIds]);
    },
    // 下面三对手写访问器读的是 `runLoopState` 的格子（issue #246 第 1 步把存储搬过去了）；
    // 本 ctx 自己的迁移是正文 §4 的 step 3，届时这三对也换成同一套视图（不要提前删）。
    get finalText() {
      return runLoopState.finalText;
    },
    set finalText(value) {
      runLoopState.finalText = value;
    },
    get declaredFindings() {
      return runLoopState.declaredFindings;
    },
    set declaredFindings(value) {
      runLoopState.declaredFindings = value;
    },
    // issue #386 切片 1：`finalGuard` payload 的加法键读取口（全部读引擎**既有**状态，零新采集）。
    cwd,
    runId,
    // issue #862：`final_text_textualized_tool_call` 的 one-shot 旗标（读写都在
    // `runLoopState`，与 `finalText` 那一族同一条访问器口径：本模块不持有状态）。
    get finalTextShapeEmitted() {
      return runLoopState.finalTextShapeEmitted;
    },
    set finalTextShapeEmitted(value) {
      runLoopState.finalTextShapeEmitted = value;
    },
    // issue #881：`deliverable_blind` 的 one-shot 旗标（读写都在 `runLoopState`，与上面
    // `finalTextShapeEmitted` 同一条访问器口径：本模块不持有状态）。
    get deliverableBlindEmitted() {
      return runLoopState.deliverableBlindEmitted;
    },
    set deliverableBlindEmitted(value) {
      runLoopState.deliverableBlindEmitted = value;
    },
    taskBrief,
    toolStats,
    elapsedMs,
    finalGuardRetryLimit,
    // issue #1219：终局加法字段（extensionCount / maxExtensions）的读取口。
    // reflection 未生效 ⇒ 无事实 ⇒ undefined（makeResult 因此不写键）。
    get extensionState() {
      return reflectionEnabled
        ? { extensionCount: governorState.extensionCount, maxExtensions: reflectionMaxExtensions }
        : undefined;
    },
    get filesWritten() {
      return governorState.filesWritten;
    },
    // issue #388：原始写路径台账（与 `filesWritten` 并列的第二个键，不是替换）。
    get fileWrites() {
      return governorState.fileWrites;
    },
    // issue #711：出现写形态的 exec 命令条数（payload 加法键 `execWriteCount` 的来源）。
    get execWriteCount() {
      return governorState.execWriteCount;
    },
    // issue #711（阻断④）：有写形态但未解析进台账的目标个数（`execWriteUnresolvedCount` / 细盲区旗的来源）。
    get execWriteUnresolvedCount() {
      return governorState.execWriteUnresolvedCount;
    },
    get selfReport() {
      return selfReport;
    },
    set selfReport(value) {
      selfReport = value;
    },
    get rounds() {
      return runLoopState.rounds;
    },
    get lastAssistantContent() {
      return lastAssistantContent;
    },
    set lastAssistantContent(value) {
      lastAssistantContent = value;
    },
    get roundStopReason() {
      return runLoopState.roundStopReason;
    },
    set roundStopReason(value) {
      runLoopState.roundStopReason = value;
    },
    get forcedFinal() {
      return forcedFinal;
    },
    set forcedFinal(value) {
      forcedFinal = value;
    },
    get verification() {
      return verification;
    },
    set verification(value) {
      verification = value;
    },
    get currentRunState() {
      return runLoopState.currentRunState;
    },
    get currentTerminationReason() {
      return runLoopState.currentTerminationReason;
    },
    set currentTerminationReason(value) {
      runLoopState.currentTerminationReason = value;
    },
    // issue #1127：强制收尾指令的字面（文案家在 `src/loop/control-text.js`）。
    controlStrings,
    controlTextLang,
  };
  const terminationManager = createTerminationManager(terminationContext);
  const {
    callFinalGuard,
    forceFinalIfNeeded,
    finish: finishTermination,
  } = terminationManager;
  // issue #753 C1（新键，纯加法）：终局面挂上 `diagnostics.steer` 的计数。
  // 为什么在此包装而不改 `makeResult`：`steerMetrics` 是本文件的局部账（注入点在这里），而
  // `termination.js` 的 ctx  typedef 是宿主面的形状声明，为一个新键去扩它等于把计数账塞进
  // guard 那一组的老问题（#392 用 deepEqual 钉死过 `Object.keys(metrics)` 的形状漂移）。
  // 不传钩子 ⇒ `steerMetrics === undefined` ⇒ 这个包装是纯透传，终局对象逐字节不变。
  const finish = async (reason, detail, error) => {
    const result = await finishTermination(reason, detail, error);
    if (steerMetrics !== undefined && result !== undefined && result !== null) {
      // 写这一格走一个 `Record<string, any>` 别名：终局对象的形状声明里没有 `diagnostics`（扩它要动
      // `termination.js` 的宿主面 typedef），而**返回值本身保持原类型**——在这里 cast 返回值会让
      // 10 个消费点一起报 TS2740（当场量到过）。
      const additive = /** @type {Record<string, any>} */ (result);
      additive.diagnostics = { steer: { ...steerMetrics } };
    }
    return result;
  };

  // issue #326（B1）：跑一次强制收尾，并把**它新产生的那几条消息**当场入账。
  // `forceFinalIfNeeded`（src/loop/termination.js）往 `ctx.messages` 里 push 两条：【强制收尾】指令
  //（纯文本 `judge-control`）与终稿 assistant。它只在「本轮记录已落盘之后」跑（`stop` 分支与出圈
  // 收尾两条路都是），而轮记录写的是 `messages.slice(roundStart)`、`roundStart` 下一轮重新取值
  // ⇒ 这两条不会出现在任何一条既有记录里：终稿是**终局正文**，宿主从 `store.load()` 里拼不出来。
  // 为什么入账口放在调用点而不是 termination.js 内部：那个模块不持有 store、不碰 persist（journal
  // 写入一直是 orchestrator 的职责面），而它又被 #271 的 readFile 行容量锚钉在 ±2% 内（HEAD 已用
  // 到 +1.5%，再加不下一行注释）。代价：崩溃正好落在收尾那一次 provider 调用里时，这两条要等
  // resume 重跑收尾时才会入账——那个窗口里本来也没有任何消息落盘（resume 从账本重建现场）。
  const forceFinalAndJournal = async (reason) => {
    const producedFrom = messages.length;
    await forceFinalIfNeeded(reason);
    // issue #394：结清动作产生的那条 `tool_result` 已由 `journalPendingTailToolResult` 当场落行，
    // 从切片里剔掉——否则同一条结果会落两行（见上面那个 WeakSet 的理由）。
    await appendEngineMessagesToTranscript(
      messages.slice(producedFrom).filter((message) => !journaledPendingTailToolResult.has(message)),
      runLoopState.rounds,
      "forced-final",
    );
  };

  // issue #177 刀4：实现已搬到 `src/loop/judge-runner.js`；名字留在本文件，是为了让旧契约锚点/外部引用不失效。
  // `messages` / `budgetRounds` 是闭包 `let` ⇒ `deps` 每次调用现建（创建时快照会读到旧值）。
  const callRoundJudge = (round, currentL0, options) => callRoundJudgeImpl({
    governorState,
    effectiveReflection,
    judgeProviderPort,
    provider,
    taskBrief,
    reflectionMaxExtensions,
    messages,
    budgetRounds,
    signal,
    addUsage,
    awaitWithAbort,
  }, round, currentL0, options);

  // issue #409：判词里的「正确形状示例」用工具自己的 `inputSchema` 渲染（有就用，没有就泛化示例）。
  // 这张表（`toolSchemaByName`）随本轮声明集重建，现在住在 `tool-surface.js`（#1146），读点是 `schemaFor`。
  const toolExecutorContext = {
    runId,
    executeTool,
    invalidArguments,
    toolSchemaFor(name) {
      return toolSurface.schemaFor(name);
    },
    baseToolContext,
    outputHygieneEnabled,
    outputHygieneLimit,
    // issue #746：两条归档桩（逐条超限 / 单轮聚合）的笔记证据门需要工具面事实。
    // 只传名字数组（不传整个 `tools`）：引擎不解析笔记载荷，只读只读地知道「整族在不在面上」。
    // issue #1091（F1）：`toolExecutorContext` 启动时只构造一次，`noteTools` 必须是 getter——直接写值会把
    // 启动快照烘进对象里，动态工具面下（`toolSurface` 已重算 `noteToolSurface`）读到的就是旧集合。
    get noteTools() {
      return toolSurface.noteToolSurface;
    },
    // issue #1091（M1）：聚合输出预算的基准随轮变 ⇒ 这里用 getter，不烘入启动时那份快照。
    get aggregateBudgetTokens() {
      return aggregateBudgetTokens;
    },
    emitEvent,
    archivedOutputs,
    toolSignal,
    signal,
    onToolResult,
    // issue #173 PR-B：onToolResult 的异常 fallback（保留原始结果）要把错误记回同一个观察者
    // 通道，故在此透传 reportObserverError（不新建平行机制）。
    reportObserverError,
    toolStats,
    governorState,
    get budgetRounds() {
      return budgetRounds;
    },
    awaitWithAbort,
    emitJudge,
    callRoundJudge,
    judgeInterceptEnabled,
    judgeIntervalRound,
    judgeInterceptTimeoutMs,
    judgeInterceptConversationTokens,
    judgeDoneAdvisoryEnabled,
    // issue #1127：【审计拦截】/ `[预算]` / 两个提示文案的字面语言（文案家在 `control-text.js`）。
    controlStrings,
    controlTextLang,
    get messages() {
      return messages;
    },
    markToolExecuted() {
      runLoopState.toolExecutedThisRound = true;
    },
    // issue #386 切片 3：聚合层撞线记账（写者见 `run-snapshot-executor.js#applyRoundAggregate`，
    // 读者见 `guardExtensionBudgetAllows`）。单向、幂等、无返回值。
    markAggregateBudgetHit() {
      runLoopState.aggregateBudgetHit = true;
    },
    executedToolIds,
    journalToolResult: async (/** @type {any} */ _toolResult, /** @type {number} */ _round) => {},
    // issue #1273：`tool-executed` 恢复行已删——执行证据即 `journalToolResult` 写下的结果行 ∪
    // `tool-result-unledgered` 兜底行，执行器不再需要第二个「执行过」写点。
    toolResultsById,
    // 「没存上」账本（ADR-016）：聚合层 fail-closed 丢原文时必须留痕——
    // main 退役了 run-state 的 errors.archive 计数，账本是其继任通道
    errorLedger,
  };
  // issue #246 第一刀：`toolExecutorContext` 的 **run-state 转发面**（原本是上面字面量里的 6 对
  // 手写 get/set）改由 `makeStateView()` 按这份**显式字段清单**生成：清单 = 本 ctx 能碰的 run-state
  // 字段白名单，语义与手写版逐字相同（活引用、可写）。`budgetRounds` / `messages` 留在字面量里，
  // 因为它们读的是**闭包 `let`** 而不是 run-state 的格子（`messages` 整组留到 #246 第 5 步）。
  //
  // ⚠ 挂回 ctx 只能用 `getOwnPropertyDescriptors`（搬**描述符**：get/set 闭包原样搬过去 ⇒ 仍是活引用）。
  // `Object.assign` / `{ ...view }` / `{ key: view.key }` 都会**调用** getter 把值快照下来，于是
  // `ctx.toolErrorCount += 1` 这类读-改-写只写进快照、回不到 `runLoopState`，run-state 的 `errors.tool` /
  // `budget.lowBudgetPrompted` 与 judge 拦截计数会静默停在初值
  // （捕获者：`test/loop-error-budget-cells.test.js`、`test/loop-intercept-count-cells.test.js`）。
  Object.defineProperties(toolExecutorContext, Object.getOwnPropertyDescriptors(
    makeStateView(runLoopState, [
      "lowBudgetPrompted",
      "toolErrorCount",
      "judgeInterceptCount",
      "interceptJudgeDecision",
    ]),
  ));
  const toolExecutor = createRunSnapshotExecutor(toolExecutorContext);
  const {
    executeToolWithIntercept,
    pendingDirectionHints,
    pendingJudgeDoneAdvisory,
  } = toolExecutor;

  // issue #322：达成 advisory 的**单槽**投递。正常 flush 与 resume flush 共用本函数，两处
  // 策略逐字一致；它**不**并入 `pendingDirectionHints` 那条 FIFO（也不参与它的 `slice(0, 2)`
  // 计数与「另有多次方向提示已合并」）。单槽天生消灭溢出：后到的达成意见覆盖先到的，
  // 所以不需要条数上限 / 合并去重 / 终身额度。文案不进 `tool_result`（独立 user text 消息）。
  const flushJudgeDoneAdvisory = (roundNumber) => {
    const text = pendingJudgeDoneAdvisory.text;
    if (typeof text !== "string" || text === "") return undefined;
    pendingJudgeDoneAdvisory.text = undefined;
    const advisoryMessage = {
      role: "user",
      // issue #323 刚确认的机制：引擎控制文本打 `meta.source`，`renderConversation()` 按它排除，
      // 于是主模型看得见、judge 读不回。不新增 marker 值，也不改排除判据。
      meta: { source: "judge-control" },
      content: [{ type: "text", text }],
    };
    messages.push(advisoryMessage);
    if (roundNumber !== undefined) messageRounds.set(advisoryMessage, roundNumber);
    return advisoryMessage;
  };

  const roundNumbersForMessages = (currentMessages) => {
    const grouped = groupIntoRounds(currentMessages).rounds;
    return grouped.map((group, index) => {
      const known = group.messages
        .map((message) => messageRounds.get(message))
        .find((roundNumber) => Number.isSafeInteger(roundNumber) && roundNumber > 0);
      return known ?? runLoopState.foldedThrough + index + 1;
    });
  };

  // issue #460：会话级归档去重账本（同一份正文只往轮记录里写一次）。
  // 它必须活在 run 作用域（`compactBeforeRound` 每次折叠都调），所以跟折叠入口同层声明。
  const foldArchiveLedger = createFoldArchiveLedger({ store, runId });
  // issue #261127-12：`compactionFallbackNoticeSent` 去重标记已删——它去重的
  // `compaction_strategy_fallback` 诊断随「策略永不为空」一起没了（见折叠入口内那段注释）。
  /**
   * @param {number} [round]
   * @param {{ trigger?: string }|undefined} [recovery]
   *   issue #930：上游超窗自恢复那一发的强制参数。**只有 `trigger`**——写进 `compactionStats`
   *   的留痕值（静默自愈不允许）。这一发**复用既有折叠入口自己的预算**（run 作用域 `budgetTokens`），
   *   不另设「窗口 × X%」之类的强制目标：上游超窗后本就该按既有预算折；发明一个更小的目标反而
   *   可能比刚被上游拒掉的预算还大（等于没压）。`recovery` 存在**这件事本身**就是「强制折一发、
   *   走已装配 LLM 策略」的开关（见下方 `overBudget` / `strategyRequestsCompaction`）。
   */
  // 返回类型**不写** `@returns {Promise<void>}`：它实际返回折叠结果对象（`folded` / `foldedPayload`
  // / `foldedRoundRange` / `navigationRecord` / `requestStateBlock` / `budgetBelowWorkingSet` …），
  // 下游十几处都在读这些字段。写错成 `void` 会让 TS 把它们全判成不存在（实测一次多出 17 条
  // `Property '…' does not exist on type 'void'`）——宁可不写，让它按实现推断。
  const compactBeforeRound = async (round = runLoopState.rounds + 1, recovery = undefined) => {
    // issue #930：本函数体内的 `budgetTokens` 即 run 作用域那个绑定（issue #1091 M1 后是**每轮重算**
    // 的 `let`，轮圈顶 `refreshToolSurfaceForRound` 已刷成当轮值）——自恢复那一发不再发明
    // 预算覆盖，直接复用既有折叠预算（也就是**本轮**那份）。（旧写法在此 shadow 一个
    // `recovery.targetBudgetTokens`，已删：那个「窗口 × 0.7」没有实测依据，还可能大于刚被上游拒掉的预算。）
    normalizeMessages(messages);
    // 每次折叠前清空「引擎自产摘要现场」：只有本次 compact 真的调了摘要器才会重新赋值（#326 wo-C）。
    lastFoldSummaryOutcome = undefined;
    const configuredStrategy = compactionContext?.strategy;
    // API input usage is per request; keep the aggregate for billing output.
    // 压缩判断：主用本地估算（真实上下文大小），API usage 辅助取单轮完整输入
    // Some APIs report full historical input; cumulative usage is billable input
    // and can otherwise trigger compaction too early.
    const apiInputTokens = runLoopState.latestApiInputTokens;
    const estimatedTokens = estimateMessageTokens(messages);
    // issue #569：折叠可以**提前**到预算的一个比例（`context.foldAtRatio`，`0 < r <= 1`，默认 `1.0`）。
    // `r = 1.0` 时这条判据与今天**逐字等价**：`budgetTokens * 1.0 === budgetTokens`（IEEE-754 里乘 1
    // 是恒等），两个操作数、`||` 的两侧、以及「`budgetTokens` 未定义就整条不进」的那个守卫都不变——
    // 乘上的只是阈值本身。默认值 `1.0` 是兼容边界，改它属 breaking。
    // 它**只**作用于本地估算这一侧；API usage 那一侧（`isApiInputOverBudget`）的口径不归本单。
    const foldAtRatio = compactionContext?.foldAtRatio ?? 1;
    // issue #930：超窗自恢复那一发是**强制**的——上游已经明确告诉我们装不下了，本地估算
    // 可能偏乐观，所以不依赖 `overBudget` 自己成立（`recovery` 存在 ⇒ 直接判超）。
    const overBudget = recovery !== undefined
      || (budgetTokens !== undefined
        && (estimatedTokens > budgetTokens * foldAtRatio || isApiInputOverBudget(apiInputTokens, budgetTokens)));
    // issue #930（#898）：自恢复那一发必须走**已装配的 LLM 折叠策略**，不许退回机械摘要。
    // 选策略那行（下方）用 `strategyRequestsCompaction` 决定用 `configuredStrategy` 还是机械
    // `sliding-window` 兑底，所以 recovery 存在时把它强置为真 ⇒ 选中 `configuredStrategy`。
    const strategyRequestsCompaction = configuredStrategy === undefined
      ? false
      : (recovery !== undefined || await configuredStrategy.shouldCompact(messages, budgetTokens));
    let foldedPayload = [];
    // issue #898（#894 的收尾）：安全层逐条删掉的消息**不再并进 `foldedPayload`**。那份只收
    // 折叠层（策略那一发 + 预算兜底那一发）删掉的轮，而 `foldedRoundRange` / `foldedRounds`
    // 也只由这两发写 ⇒ 到定稿点为止「素材 + 区间 + 轮数」天然同源同时刻，增量读者直接读它就
    // 是自洽的（#894 的三元组快照因此不再需要，见下面定稿点那一段）。
    /** issue #460：写进轮记录的归档（差分 + 字节夹断后的那一份），与上面的内存全量分开。 */
    let foldedArchive;
    let foldedRoundRange;
    let navigationRecord;
    let foldedRounds = 0;
    // issue 261201-07（copilot 复审 #1044 阻断 ②）：拆轮**只折了一部分**的那一轮（绝对轮号）。
    // 它的尾部仍在 `messages` 里 ⇒ **不算**已折整轮，不进 `foldedRounds` / `foldedRoundRange`，
    // 而是以 `foldedFacts.partialRound` 单独落账（见 `buildFoldedFacts`）。
    /** @type {number | undefined} */
    let splitPartialRound = undefined;
    let compacted = false;
    /** @type {{ text: string, fingerprint: string, strategy: string, summary?: string, foldedRoundRange?: any }|undefined} */
    let foldedSummaryFact = undefined;
    // issue #470（A1）：策略顺手带出的**机械替代物**（`fold-statistical` 的统计摘要 /
    // `fold-llm` 降级分支的那份）。没配内置策略、或宿主自带策略不产它 ⇒ `undefined`，语义照旧。
    // issue #566：`increment` = **本折自己那份**（合并前的增量）。只在「策略的 `text` 不是增量」时
    // 才需要策略显式给出（今天只有 `fold-llm`：它的 `text` 是历次摘要叠起来的累计体）。
    /** @type {{ source: string, text?: string, increment?: string, incrementOrigin?: string, degradeReason?: string, title?: string, description?: string, descriptionTruncated?: boolean }|undefined} */
    let strategyFoldSummary = undefined;
    /** @type {ReturnType<typeof buildFoldedFacts>} 投影到本轮轮记录的 `foldedFacts`（#470-B 已夹字节） */
    let pendingFoldedFacts = undefined;
    // issue #608：**预算不足显式劣化**的现场（三个数 + `repeatStreak` + `foldLayersOverBudget`）。
    // 只在循环判据（工作集 > 预算 ∧ 模型在重读同一入参，连续 `WORKING_SET_LOOP_ATTEMPTS` 次）成立时
    // 赋值——那一格再折就是把模型马上要用的东西拿走，引擎停手并交主循环明确收尾
    //（而不是静默跑到 `max_rounds_cap`）。
    /** @type {{ budgetTokens: number, workingSetTokens: number, suggestedBudgetTokens: number, repeatStreak: number, foldLayersOverBudget: boolean }|undefined} */
    let budgetBelowWorkingSet;
    // issue #326 wo-C：折叠前的消息**引用集合**——用来认出折叠新造出来、实际喂给模型的那份摘要消息
    // （折叠策略把摘要 prepend 进 head，而轮记录只写 `messages.slice(roundStart)`⇒它永远不入账）。
    const preCompactionMessages = new Set();
    // issue #292 可观测信号（additive，只在守卫真的生效时出现）：
    // "preserved_latest_user_turn" | "abandoned_fold" | "unrecoverable"
    let userTurnGuard;
    let userTurnGuardChannel;
    if ((strategyRequestsCompaction || overBudget) && configuredStrategy) {
      // issue #261127-12：`configuredStrategy` **永不为空**（缺省即引擎内置 fold-llm），所以「宿主没配
      // 策略 ⇒ 不折」这一支随名字形态一起删——折叠照常发生，且**由 LLM 完成**（#898 口径不变：不许用
      // 机械折叠冒充摘要）。守卫 `(strategyRequestsCompaction || overBudget) && configuredStrategy` 里那个
      // `&& configuredStrategy` 现在只表达「`compactionContext` 存在」（无预算⇒不折，判据 4：没有可比的
      // 目标才不折，而不是「没配策略」）。
      // issue 261201-07：**机械兜底与安全层截断都已删除**。LLM 折完仍超预算时不再降级到
      // 「丢最老消息」或「砍消息内容」，而是 `splitRoundForBudget` 拆轮（见下面那一发）；
      // 拆完仍超就让它自己去失败（provider 会报 `context_window_exceeded`），不新造错误码、
      // 不再有任何降级阶梯。`degradeReason = "budget_fallback_mechanical"` 随之不再产生。
      const strategy = configuredStrategy;
      // issue #464 A 的 `compaction_strategy_fallback` 事件已随 `sliding-window` 策略删除；
      // 现在引擎始终用 `configuredStrategy`（即使 `shouldCompact()` 返回 false，
      // 引擎仍强制折叠，因为 `overBudget` 成立）。
      // 后不再存在（策略永不为空）。
      // 「机械兜底真折了」这条可观测面已随兜底一起删除（issue 261201-07）：不再有
      // `foldedFacts.degradeReason = "budget_fallback_mechanical"`，也没有第二套折叠口径。
      // issue #608：**工作集**（最近 `WORKING_SET_RECENT_ROUNDS` 个带 `tool_result` 的轮次里的
      // tool_result 总量）。现算、不留新状态：折叠决策要的就是「模型当下手里有多少原文」。
      // 口径与 `estimatedTokens` 同一把尺子（`estimateMessageTokens`）。
      //
      // 地板是**排序偏好**（不是「永不折工作集」）：引擎给策略一条「最近 N 轮优先不折」的线，由
      // `selectFoldedRounds` 优先保留最近那几轮；它自带**进度保证**（无可折时照旧折最老的
      // 一轮），所以不会把折叠锁死。要不要因此**停机**是另一件事，由下面的循环计数决定。
      const workingSetTokensBeforeFold = workingSetTokens(groupIntoRounds(messages).rounds);
      const workingSetOverBudget = budgetTokens !== undefined
        && workingSetTokensBeforeFold > budgetTokens;
      // issue #612：地板改为 **opt-in（默认关）**——机制保留，默认值从 `WORKING_SET_RECENT_ROUNDS`
      // 收成 `0`。**为什么默认关**（#608 / PR #610 交付后的实测，本单只改默认值、不改机制）：
      // 成本已证、收益未证。同一 `bigdoc` 场景（单结果 119k token / 64k 预算）对照 main：每任务
      // 总输入 **11,467 → 46,476**、重读次数 **3 → 9**，而事实命中两臂都是 **0/5** —— 地板阻止
      // 折叠 ⇒ 模型拿不到摘要、只能反复重试 ⇒ 更贵且没变好。收益侧两个形状也测不出：串行翻译
      // 200 段两臂重复读取率都是 0%（地板无对象可修），64k / 300 段的对照被模型行为漂移污染
      // （main 每段 2 轮、分支每段 1 轮），不能归因给地板。方向上地板是「保留细节」，而实测模型缺
      // 的是**经验**（哪些做完了 / 做到第几段 / 什么不能重做）⇒ 与「经验 > 细节」相反，真正该投的
      // 是语义折叠（#611）。
      //
      // 通道保留：宿主显式给 `context.workingSetRecentRounds`（与 `budgetTokens` / `keepRounds`
      // 同一个折叠上下文壳，下面非枚举地转成 `compactOptions.workingSetRecentRounds`）就沿用宿主的
      // 值；不给 = `0` = 关，`selectFoldedRounds` 的第 4 参默认值本来就是 `0` ⇒ 行为逐字回到 #608
      // 之前。⚠ 显式劣化闸门（`budgetBelowWorkingSetStreak` / `WORKING_SET_LOOP_ATTEMPTS`）与
      // `last=` 游标都不看这个数，本单一个字都没动它们。
      const requestedWorkingSetRounds = compactionContext?.workingSetRecentRounds;
      const workingSetRecentRounds = Number.isSafeInteger(requestedWorkingSetRounds)
        && requestedWorkingSetRounds > 0
        ? requestedWorkingSetRounds
        : 0;
      // messages 自 estimatedTokens 起只被读取（shouldCompact 为纯判定），直接复用（#172 A2）
      const tokensBefore = estimatedTokens;
      const layers = createEmptyCompactionLayers();
      const selectedLayer = getCompactionLayerForStrategy(strategy);
      // issue 261201-06：宿主**没配** `folding.context.keepRounds` ⇒ **不注入这个键**（`undefined`），
      // 让策略走比例路径（`computeKeepWindow` 的 `reason === "ratio"`）——旧代码写死 `?? 6` 会让策略
      // 永远看到 "explicit"、比例路径从引擎入口走不到。宿主**配了**才原样传，且**只在宿主显式配置时**
      // 才做「上下文超预算 2 倍 ⇒ 收紧到 2 轮」（防折叠后立刻再超预算的恶性循环）。
      const configuredKeepRounds = compactionContext.keepRounds;
      let keepRounds = configuredKeepRounds;
      if (keepRounds !== undefined && estimatedTokens / budgetTokens > 2) {
        keepRounds = Math.min(keepRounds, 2);
      }
      const compactOptions = {
        budgetTokens,
      };
      // 只在宿主显式配置时带上 `keepRounds`（未配置 ⇒ 缺键 ⇒ 策略走比例）。
      if (keepRounds !== undefined) compactOptions.keepRounds = keepRounds;
      // issue 261201-06：宿主可调的保留比例 `keepRatio`（`config.folding.context.keepRatio`，已在校验
      // 阶段保证合法）——配了才透传，让策略层 `computeKeepWindow` 用宿主的比例；未配 ⇒ 缺键 ⇒
      // `computeKeepWindow` 退回 `DEFAULT_KEEP_RATIO`。显式 `keepRounds` 在策略层仍优先于 `keepRatio`。
      if (compactionContext.keepRatio !== undefined) compactOptions.keepRatio = compactionContext.keepRatio;
      Object.defineProperty(compactOptions, "roundNumbers", {
        value: roundNumbersForMessages(messages),
        enumerable: false,
      });
      // issue #601：折叠记录账本（一折一条）线到渲染处 ⇒ 摘要「从列表生成」，不再依赖解析上一块。
      // 非枚举：选项键面逐字不变（与上面的 `roundNumbers` 同一口径）。
      Object.defineProperty(compactOptions, "foldRecords", {
        value: foldRecordLedger.slice(),
        enumerable: false,
      });
      // issue #608：工作集地板（最近 N 个带 `tool_result` 的轮次不折）。非枚举：与
      // `roundNumbers` / `foldRecords` 同一口径——宿主策略看到的选项键面逐字不变，内置策略经
      // `foldOptions` 仍读得到（`Object.hasOwnProperty` 不区分枚举性）。
      Object.defineProperty(compactOptions, "workingSetRecentRounds", {
        enumerable: false,
        value: workingSetRecentRounds,
      });
      // issue #741：笔记工具面（折叠替代物广告语的证据）。非枚举：宿主策略看到的选项键面逐字不变。
      Object.defineProperty(compactOptions, "noteTools", {
        enumerable: false,
        value: toolSurface.noteToolSurface,
      });
      if (runLoopState.foldedThrough > 0) compactOptions.roundOffset = runLoopState.foldedThrough;
      // 白板：把当前现状整块递下去（`fold-llm#decideBoard` 用它判「空板覆盖非空板」）。非枚举：
      // 宿主策略看到的选项键面逐字不变（与 `roundNumbers` / `foldRecords` 同口径）。
      Object.defineProperty(compactOptions, "board", {
        enumerable: false,
        value: runLoopState.board,
      });
      Object.defineProperty(compactOptions, "onLayer", {
        enumerable: false,
        value: ({
        layerId,
        tokensBefore: layerTokensBefore,
        tokensAfter: layerTokensAfter,
        }) => {
          observeCompactionLayer(layers, layerId, {
            tokensBefore: layerTokensBefore,
            tokensAfter: layerTokensAfter,
          });
        },
      });
      for (const key of [
        "summaryRole",
        "stripHistoricalImages",
        "onBeforeFold",
        "onAfterFold",
        "stubFor",
      ]) {
        if (compactionContext[key] !== undefined) compactOptions[key] = compactionContext[key];
      }
      // issue #661：摘要器失败是**终局错误**（`KitError("summarizer_failed")`，由
      // `fold-llm` 的 `callSummarizerWithBound` 抛出），不再被吞回一份「降级为统计摘要」的
      // 替代物。两条口径在这里落地：
      //   ① 异常一路穿出去 ⇒ `fail()` 把它落成 `termination.reason = "failed"` /
      //      `errorCode = "summarizer_failed"`（`withErrorCode` 读的就是 `error.code`）；
      //   ② 账单随异常走（#109 口径，与 `makePersistenceFailure` 同一先例）：异常路径不返回
      //      result ⇒ `errorLedger` 里那些「没能落盘的条目」只能挂在异常上，否则一起消失。
      // issue #1027：多重集合差已退役（折叠后消息流只有表，策略不再 prependSummary）。
      // issue #1032 终审③④：折叠前抓**引用快照 + 文本多重集**——两者都必须在
      // `strategy.compact()` **之前**做完。`messages.slice()` 只是数组浅拷贝，元素还是
      // 同一批对象：策略就地往某条消息的 `content` 里追加摘要时，调用之后再读
      // `message.content` 读到的是改过的内容 ⇒ 摘要被算成「折叠前就有」⇒ 绕过抑制。
      // 快照的用途有两处：① 回滚不变量（输入非空 ⇒ 输出不许空）；② 下面 `#326`
      // 识别「本次喂出去的摘要」（那里问的是「哪些消息对象是新的」，用身份是对的）。
      const preCompaction = messages.slice();
      for (const message of preCompaction) preCompactionMessages.add(message);
      // 文本多重集（终审③判据 2）：快照里每条消息每个 text 块字符串 → 出现次数。**克隆件不是新内容**：
      // 只要某 text 字符串还能从多重集扣掉一份，就是折叠前已存在的正文，保留它；扣不掉的才是策略这次
      // 新增的正文（摘要），才剥。判据问「这段文字之前存不存在」，绝不按前缀/形状猜（#1012 判据 3 病根）。
      /** @type {Map<string, number>} */
      const preCompactionTextMultiset = new Map();
      for (const message of preCompaction) {
        const snapshotContent = message?.content;
        const snapshotBlocks = typeof snapshotContent === "string"
          ? [{ type: "text", text: snapshotContent }]
          : (Array.isArray(snapshotContent) ? snapshotContent : null);
        if (snapshotBlocks === null) continue;
        for (const block of snapshotBlocks) {
          if (block?.type !== "text" || typeof block.text !== "string") continue;
          preCompactionTextMultiset.set(block.text,
            (preCompactionTextMultiset.get(block.text) ?? 0) + 1);
        }
      }
      // ⚠ 必须在**调用之前**抄下这些字符串：`messages.slice()` 只是数组浅拷贝，元素还是同一批
      // 对象；策略就地往某条消息的 `content` 里追加摘要时，调用之后再读 `message.content`
      // 读到的是改过的内容 ⇒ 摘要被算成「折叠前就有」⇒ 直接绕过抑制（终审第四轮抓到的这条）。
      let result;
      try {
        result = await strategy.compact(messages, compactOptions);
      } catch (compactionError) {
        // issue #661（审计 A3）：账单挂到**本次新建的载体**上再抛，绝不就地改写宿主抛上来的错误
        // 对象——宿主策略复用同一个 Error 实例时，就地写会让第一次的 `[]` 永久挡住第二次（账单串档）。
        // 前置判断保留（来者自带账单就不覆盖），但它现在读的是**来者自己的**字段：引擎不再往
        // 来者身上写东西，所以「上一次 run 留下的陈旧空数组」这个串档来源已经不存在了。
        if (compactionError?.code === "summarizer_failed") {
          // `unpersisted` 是宿主可加的字段（`KitError` 的 JSDoc 没声明它），从 `any` 视图读：
          // 直接点属性会给 `--checkJs` 棘轮添新错（#214 只减不增）。
          const incoming = /** @type {any} */ (compactionError).unpersisted;
          const unpersisted = incoming === undefined
            ? errorLedger.toUnpersisted()
            : incoming;
          throw copyErrorCarrier(compactionError, { unpersisted });
        }
        throw compactionError;
      }
      if (!Array.isArray(result?.messages)) {
        throw new TypeError("Compaction strategy must return a messages array");
      }
      let compactedMessages = result.messages;
      // ── issue #1032 复审③：策略自己塞进消息流的摘要正文要剥掉（判据与实现见
      // `src/loop/summary-suppression.js`：只认内容、按位置记、清空则整次回滚）。
      const suppression = stripNewlyAddedText({
        messages: compactedMessages,
        preCompactionTextMultiset,
        registerClone: (clone) => preCompactionMessages.add(clone),
      });
      if (suppression.aborted) {
        reportObserverError(new Error(
          "compaction strategy's newly-added-message suppression would have emptied the message "
          + "stream; the suppression was rolled back to keep at least one copy of the summary",
        ), {
          channel: "history_render",
          reason: "strategy_summary_suppress_aborted",
          round,
          bytes: suppression.suppressedTextBytes,
        });
      } else {
        compactedMessages = suppression.messages;
        if (suppression.suppressedTextBytes > 0) {
          reportObserverError(new Error(
            "compaction strategy returned newly added messages carrying text blocks; the history "
            + "row table is the only history text in the request, so those text blocks were removed"
          ), {
            channel: "history_render",
            reason: "strategy_summary_suppressed",
            round,
            bytes: suppression.suppressedTextBytes,
          });
        }
      }

      foldedPayload = Array.isArray(result.foldedPayload)
        ? result.foldedPayload
        : [];
      foldedRoundRange = result.foldedRoundRange;
      navigationRecord = result.navigationRecord;
      strategyFoldSummary = result.foldSummary
        // issue #470（判据②）：零 LLM 策略（`sliding-window`）带出的键名是 `foldedSummaryText`，
        // 不是 `foldSummary` —— 只读后者的话，C 档那份机械文本**没有任何消费者**（既不进
        // `record.foldedFacts`，也不进消息流），"落账"就只是 return 对象上的一个死键。
        ?? (typeof result.foldedSummaryText === "string" && result.foldedSummaryText !== ""
          ? {
            text: result.foldedSummaryText,
            source: "strategy",
            strategy: typeof strategy?.name === "string" ? strategy.name : "unknown",
          }
          : undefined);
      // #1289（R1）：机械替代物已删 ⇒ 策略折了轮次却既不自报 `foldSummary`、也不自报
      // `foldedSummaryText` 时，引擎手里没有任何正文可入账。照 #661「失败即终局」先例 fail-closed
      // 报错——宿主自带策略对象必须自报本折正文，引擎不再就地拼机械替代物。
      if (strategyFoldSummary === undefined
        && Array.isArray(foldedPayload) && foldedPayload.length > 0
        && Number.isSafeInteger(result.foldedRounds) && result.foldedRounds > 0) {
        throw new KitError(
          "fold_body_missing",
          `折叠策略「${typeof strategy?.name === "string" ? strategy.name : "unknown"}」折了 `
          + `${result.foldedRounds} 轮，却未自报本折正文（result 既无 foldSummary 也无 foldedSummaryText）`
          + "——机械替代物已删除（#1289），宿主自带策略对象必须自报本折正文（fail-closed）。",
          { retryable: false },
        );
      }
      // 白板（第一刀）：把本折的 board 决策落进 run 状态。`boardRejected` ⇒ 保留旧板 +
      // 记一条 `board_rejected` 事件；`board`（含显式清空的空串）⇒ 整块覆盖；`boardMissing`
      //（没提）⇒ 不动不记。决策与持久化层的 `applyBoardUpdate` 同一口径（双保险）。
      if (strategyFoldSummary?.board !== undefined
        || strategyFoldSummary?.boardRejected !== undefined) {
        const boardUpdate = applyBoardUpdate(
          { deterministic: { board: runLoopState.board } },
          {
            board: strategyFoldSummary.board,
            boardRejected: strategyFoldSummary.boardRejected,
            // issue #1195：持久化层的闸门与摘要器的 `decideBoard` 同一个上限。
            ...(boardMaxTokens === undefined ? {} : { boardMaxTokens }),
          },
        );
        runLoopState.board = boardUpdate.board;
        if (boardUpdate.event !== undefined) {
          runLoopState.boardEvents.push({ ...boardUpdate.event, round });
          // `type` 写成字面量（事件扫描器要求发射点有顶层 `type: "…"` 字面量），`detail` 取判定结果。
          emitEvent({ type: "board_rejected", detail: boardUpdate.event.detail, round });
        }
      }
      // issue #657：**策略这一折折了几轮**（入口选中的那个策略实例自己报的，兜底那一发之前）。
      // 单独留一份是因为 `foldedRounds` 随后会被兜底加上去——而「谁真干了活」要分两层看。
      const strategyFoldedRounds = Number.isSafeInteger(result.foldedRounds)
        ? result.foldedRounds
        : 0;
      foldedRounds = strategyFoldedRounds;
      compacted = result.compacted === true;
      let tokensAfter = estimateMessageTokens(compactedMessages);
      if (selectedLayer !== undefined && foldedRounds > 0) {
        observeCompactionLayer(layers, selectedLayer.id, {
          tokensBefore,
          tokensAfter,
        });
      }
      // issue #608：**策略这一折之后**的估算（预算兜底 / 安全层动手之前）。它是循环判据的第 ② 条：
      // 「配置的那个折叠策略折完仍超预算」⇒ 引擎不得不继续动预算兜底 / 安全层。
      //
      // ⚠ 为什么不在**全部**折叠层之后再量：安全层会把内容裁到刚好装进预算（`safeTruncateMessages`
      // 的契约），于是「折完仍超预算」在任何一次成功的尝试之后都会变成假——实测交替出现
      // （round 3 true / round 4 false / round 5 true …），连续计数永远到不了 K。量在策略那一折之后
      // 才是稳定的「这一折没解决问题」信号。
      const strategyTokensAfter = tokensAfter;
      const apiEstimateBefore = runLoopState.latestApiEstimatedTokens ?? tokensBefore;
      let apiTokensAfter = projectedApiInputTokens(
        apiInputTokens,
        apiEstimateBefore,
        tokensAfter,
      );
      // issue 261201-07：折不动就拆轮（取代旧机械兜底+安全层）
      if (
        budgetTokens !== undefined
        && tokensAfter > budgetTokens
        && strategyFoldedRounds > 0
      ) {
        const splitResult = await splitRoundForBudget({
          messages: compactedMessages,
          budgetTokens,
          keepRatio: compactionContext.keepRatio,
          summarizer: compactionSummarizer,
          // 拆轮的输入是**策略折完之后**的保留区，所以它的相对第 1 轮对应的绝对轮号不是旧水位线，
          // 而是「策略这一折切完后的水位线」：优先拿刚拿到的 `foldedRoundRange.to`，拿不到退回
          // 「旧水位线 + 策略本折轮数」（与 `roundRangeForIndexes` 同口径）。
          roundOffset: foldedRoundRange?.to
            ?? (runLoopState.foldedThrough + strategyFoldedRounds),
        });
        if (splitResult !== null) {
          compactedMessages = splitResult.messages;
          foldedPayload = [...foldedPayload, ...splitResult.foldedPayload];
          // 账本口径（copilot 复审 #1044 阻断 ②）：**加实际折掉的整轮数**，不是 +1；拆轮可能
          // 一次折掉多个完整轮，也可能只折掉最新一轮的一部分。
          const splitFullRounds = Array.isArray(splitResult.foldedRoundNumbers)
            ? splitResult.foldedRoundNumbers.filter((n) => Number.isSafeInteger(n))
            : [];
          foldedRounds += Number.isSafeInteger(splitResult.foldedRounds)
            ? splitResult.foldedRounds
            : splitFullRounds.length;
          // `foldedRoundRange` 只覆盖**真的整轮被折掉**的那段（部分折的那一轮不算）；与策略
          // 那一折已有的区间合并（拆轮发生在策略折之后，区间在它右边，合并就是取 min/max）。
          if (splitFullRounds.length > 0) {
            const splitFrom = Math.min(...splitFullRounds);
            const splitTo = Math.max(...splitFullRounds);
            foldedRoundRange = {
              from: Math.min(foldedRoundRange?.from ?? splitFrom, splitFrom),
              to: Math.max(foldedRoundRange?.to ?? splitTo, splitTo),
            };
          }
          // 只折了一部分的那一轮（尾部仍在 messages 里）如实带进账本，不记成「整轮已折」。
          if (Number.isSafeInteger(splitResult.partialRoundNumber)) {
            splitPartialRound = splitResult.partialRoundNumber;
          }
          compacted = true;
          tokensAfter = splitResult.tokensAfter;
          if (typeof splitResult.foldedSummaryText === "string"
            && splitResult.foldedSummaryText.trim() !== "") {
            // issue #1176(a)：拆轮交回的是摘要器**原文**（含 `标题：` / `描述：` / `白板：` 整段）。
            // 策略折路径喂给 `text` 的是 `parseSummarizerMeta().body`；拆轮这一支以前直接拼原文
            // ⇒ `foldedFacts.text` 把元信息行与白板混进了正文。这里先解析，拼 `text` 只用 body。
            // ⚠ 顺序：`strategyFoldSummary` 的 `text` 赋值必须在 `parseSummarizerMeta` 之后。
            const splitMeta = parseSummarizerMeta(splitResult.foldedSummaryText);
            // 评审 nit（空白 body）：纯元信息摘要的 body 可能不是 `""` 而是**纯空白**——按 trim 后
            // 是否为空定性（与 `buildFoldedFacts` 的 `text.trim()` 同一把尺子），否则纯空白会被当成
            // 非空候选拼进去，最后被 `buildFoldedFacts` trim 掉 ⇒ 连机械回退也一并绕过。
            const splitBody = splitMeta.body.trim() === "" ? "" : splitMeta.body;
            // issue #1176(c)：拆轮那一发**恒**由 `compactionSummarizer`（LLM 摘要器）写成——
            // `splitRoundForBudget` 只在 `rollingSummarize` 成功后才交出 `foldedSummaryText` ⇒
            // `source` 记既有词汇里的 `"llm"`（`ORIGIN_BY_SOURCE` 映射到 `semantic`）。
            // 改前：`strategyFoldSummary` 缺席时记 `"strategy"`（⇒ `mechanical`）⇒
            // `buildFoldedFacts` 只在 `origin === "semantic"` 时写 `summary`，模型写的 description
            // 被静默丢掉；策略那折原本给的是机械文本（`source: "strategy"`）而拆轮这发是 LLM 时，
            // 合并后的正文主体来自 LLM 摘要器 ⇒ 同样改记 `"llm"`。
            const priorFoldText = typeof strategyFoldSummary?.text === "string"
              ? strategyFoldSummary.text
              : "";
            const priorFoldIncrement = typeof strategyFoldSummary?.increment === "string"
              ? strategyFoldSummary.increment
              : "";
            strategyFoldSummary = {
              ...(strategyFoldSummary ?? {}),
              text: splitBody === ""
                ? (strategyFoldSummary === undefined ? "" : strategyFoldSummary.text)
                : (priorFoldText.trim() === ""
                  ? splitBody
                  : `${priorFoldText}\n\n${splitBody}`),
              // 评审 nit（拆轮增量镜像）：当策略那一折已经带了 `increment`（`fold-llm` 交的是
              // 本折机械替代物）时，拆轮这一折的 LLM 正文必须追进 `increment`——否则读侧
              // `incrementText` 永远优先旧 `increment`，拆轮正文只进了 `text`；语义行没有
              // description 时历史层回退到 `increment`（`history-block` 的 `renderDescriptionFallback`）
              // ⇒ 拆轮正文压根不出现。策略没给 `increment` 时本来就走 `text` 退路（已含拆轮正文），
              // 不改口径（既有对拍逐字不变）。
              // #1289 评审（P1）：拆轮这一发的 LLM 正文（`splitBody`）是**真实的本折增量** ⇒
              // 恒写入 `increment`（不再只在旧 `increment` 存在时才有，因为 `fold-llm` 已不再
              // 自报 increment）。宿主策略若自带 increment 则并上拆轮正文，否则增量即本次 `splitBody`。
              ...(splitBody === ""
                ? {}
                : {
                  increment: priorFoldIncrement.trim() === ""
                    ? splitBody
                    : `${priorFoldIncrement}\n\n${splitBody}`,
                  incrementOrigin: "semantic",
                }),
              source: "llm",
              strategy: strategyFoldSummary?.strategy
                ?? (typeof strategy?.name === "string" ? strategy.name : "unknown"),
            };
            // 白板（第一刀）：与策略折路径（见上面 `decideBoard`/`applyBoardUpdate` 那段）同口径——
            // `boardRejected` ⇒ 保留旧板 + 记一条 `board_rejected` 事件；`board`（含显式清空的空串）
            // ⇒ 整块覆盖；没提 ⇒ 不动不记。
            const splitBoardDecision = decideBoard({
              board: splitMeta.board,
              boardMissing: splitMeta.boardMissing,
              previousBoard: runLoopState.board,
              // issue #1195：拆轮这条路径与策略折、持久化层同口径。
              ...(boardMaxTokens === undefined ? {} : { boardMaxTokens }),
            });
            // issue #1167：拆轮摘要的标题/描述两行、白板段以前整个被丢在这里
            // （`splitRoundForBudget` 只交回裸文本，调用方没解析）⇒ `foldedFacts` 没有 `title`、
            // `summary` 缺席、白板停在上一次注入的旧值。这里按策略那折的
            // 同一口径补齐：先并 meta（issue #1176(b)：白板三态一并并进 `strategyFoldSummary`，
            // 好让 `compactionStats[].foldSummary` 也反映拆轮的值），再落白板决策。
            // ⚠ 顺序：必须在下面的 `buildFoldedFacts` / `refreshRunState` 之前生效（本分支在
            // 策略折与它那次白板更新之后、渲染与落账之前）。
            strategyFoldSummary = mergeSplitRoundMeta(strategyFoldSummary, splitMeta, splitBoardDecision);
            if (splitBoardDecision.board !== undefined
              || splitBoardDecision.boardRejected !== undefined) {
              const boardUpdate = applyBoardUpdate(
                { deterministic: { board: runLoopState.board } },
                {
                  board: splitBoardDecision.board,
                  boardRejected: splitBoardDecision.boardRejected,
                  ...(boardMaxTokens === undefined ? {} : { boardMaxTokens }),
                },
              );
              runLoopState.board = boardUpdate.board;
              if (boardUpdate.event !== undefined) {
                runLoopState.boardEvents.push({ ...boardUpdate.event, round });
                emitEvent({ type: "board_rejected", detail: boardUpdate.event.detail, round });
              }
            }
          }
        }
      }
      // ── issue #657：**真正干活的层**（四个写点共用这一个局部）────────────────────────────
      //
      // `strategyName` 的契约（#464 A，`docs/host-consumer-contract.md`）是「**真正执行了这次折叠**
      // 的那个策略」。而折叠入口里有**两个**可能的执行者：
      //   · `strategy`——入口选中的那个（宿主配的 / 未配时库层 `sliding-window`）；
      //   · `budgetFallbackStrategy`——策略折完仍超预算时**另建**的库层 `sliding-window`。
      // 改前四个写点读的都是 `typeof strategy?.name`（= 入口选了谁），而兜底从不回写它 ⇒ 配置策略
      // 折 0 轮、兜底替它干完活那一格里，账上把功劳记给了**没动手**的那一个（#657 缺陷一）。
      //
      // 真值表（真值 = 上面两个 `*FoldedRounds`，不是「配了什么」）：
      //   ① 配置策略折了 ≥1 轮             ⇒ 配置名（不管兜底随后折没折：它确实做了它那份）
      //   ② 配置策略折 0 轮 + 兜底折了 ≥1 轮 ⇒ **兜底实例名**（"sliding-window"）
      //   ③ 未配策略（入口那一发就是库层兜底）⇒ 两个名字本来都是 "sliding-window"，不变
      //   ④ 谁都没折                       ⇒ `undefined` ⇒ 不写键（「无事实 ⇒ 无键」，
      //      `createCompactionStat` 同口径）；改前这里会写出「入口选了谁」，而它一次都没折
      //
      // ⚠ 故意**不**新增 `foldedBy` 之类的键（#657 已否决乙方案）：`layers` 里 `triggered > 0` 的
      // budget 相层就是同一件事，多一个键只多一份会漂的拷贝；而「我配了什么」宿主自己知道，引擎
      // 独占的信息只有「谁真做了」。
      const actualFolderName = strategyFoldedRounds > 0
        ? (typeof strategy?.name === "string" ? strategy.name : undefined)
        : undefined;
      // ── issue #608：**显式劣化**（折不动就说出来，别打转）────────────────────────────────
      // 判据是**循环**，不是单次：连续 `WORKING_SET_LOOP_ATTEMPTS` 次折叠尝试都满足
      //   ① 工作集（最近 N 轮 tool_result）本身就超过预算；**且**
      //   ② 折叠层（策略 + 预算兜底）折完 `estimate` 仍超预算；**且**
      //   ③ **本折叠窗口内**游标连击 `streak >= 2`（模型刚把同一个入参又调了一次）
      // 才判定「预算装不下模型手里的东西、而且模型在重读」⇒ 停手并明确收尾。
      //
      // 为什么三条缺一不可（每一条都是实测买来的）：
      //   · 只要①②（#608 第一版）：单次成立在小预算短跑里很常见（budget 10/248 那类夹具），
      //     第一次就停会把 27 个既有夹具变红；只加「连续 K 次」也救不了——#568 的 22 轮夹具
      //     每轮都满足①②、合法地折 21 次并正常收尾（实测：K=5 ⇒ 第 6 次被掐，报错
      //     「只折叠了 6 次（本格要 ≥ 21 次）」）。**折叠次数分不开「打转」和「合法紧预算长跑」。**
      //   · 加③才分开：#607 的病是**重读**（1214 次调用去重只有 242 个 index、重复读取率 80.3%），
      //     而合法长跑每轮都是新入参（`streak` 恒 1）。
      // 窗口边界见 `resetLastToolCallStreak`（一次成功折叠之后重新计数，防旧 streak 污染）。
      // 判据放在**安全层之前**：安全层的逐轮删除正是「把工作集拿走」，已经判定要停手时不该再折。
      // ② 只作为**诊断事实**记录，不参与闸门（理由见上面那段：安全层会把内容裁到刚好装进预算，
      // 「折完仍超预算」在任何一次成功的尝试之后都变成假 ⇒ 它无法连续成立 K 次；实测探针数据见报告）。
      const foldLayersOverBudget = budgetTokens !== undefined
        && strategyTokensAfter > budgetTokens;
      const repeatStreak = Number.isSafeInteger(runLoopState.lastToolCall?.streak)
        ? runLoopState.lastToolCall.streak
        : 1;
      const loopEvidence = workingSetOverBudget && repeatStreak >= 2;
      runLoopState.budgetBelowWorkingSetStreak = loopEvidence
        ? runLoopState.budgetBelowWorkingSetStreak + 1
        : 0;
      if (runLoopState.budgetBelowWorkingSetStreak >= WORKING_SET_LOOP_ATTEMPTS) {
        budgetBelowWorkingSet = {
          budgetTokens,
          workingSetTokens: workingSetTokensBeforeFold,
          suggestedBudgetTokens: suggestedBudgetTokens(workingSetTokensBeforeFold),
          repeatStreak,
          foldLayersOverBudget,
        };
        // 观察者通道（纯加法）：宿主能在事件流里当场看到「预算配小了 + 该配多少」，
        // 不必等终局去解析 detail 字符串。
        emitEvent({
          type: "budget_below_working_set",
          ...(runId === undefined ? {} : { runId }),
          ...(parentRunId === undefined ? {} : { parentRunId }),
          round,
          ...budgetBelowWorkingSet,
          attempts: runLoopState.budgetBelowWorkingSetStreak,
          repeatStreak,
          foldLayersOverBudget,
          detail: "compaction stopped: for "
            + `${WORKING_SET_LOOP_ATTEMPTS} consecutive compaction attempts the working set (tool`
            + " results of the last " + `${WORKING_SET_RECENT_ROUNDS} rounds) alone exceeded`
            + " budgetTokens and folding still left the request over budget while the model kept"
            + " re-calling the same input (repeatStreak=" + `${repeatStreak}), so the budget cannot`
            + " hold what the model is working with; the run ends explicitly instead of re-reading"
            + " until max_rounds_cap",
        });
      }
      // ── issue #898（#894 的收尾）：增量素材与区间的同源现在是**结构保证**，不再是快照 ──────
      // 两种读者的分工不变，只是不再需要拷贝：
      //   · **读者 A（本折增量）**：⓪（`budgetFallbackFoldedRounds > 0` 那一支）与 ③
      //     （#1289：机械兜底已删 ⇒ 增量取策略自报/模型本折正文）读 `foldedPayload` + `foldedRoundRange` + `foldedRounds`；
      //   · **读者 B（落盘归档与折叠身份）**：`buildFoldedRecordArchive` 与 `foldSummaryFingerprint`
      //     读下面现算的 `archivePayload`（= `foldedPayload` 再加安全层删掉的那几条），所以
      //     `record.foldedPayload` 的内容与 `foldedFingerprint`（= 契约上的 `foldId`）逐字不变——
      //     没有拿契约面去换内部自洽。
      // 为什么这次可以删掉快照：`foldedPayload` 只有**两个写点**（策略那一发与预算兜底那一发），
      // 而这两发**同时**写 `foldedRoundRange` / `foldedRounds` ⇒ 走到这一刻（兜底摘要已 prepend、
      // 安全层与 user-turn 守卫都还没动手）三者已经定稿且互相对得上。安全层那一发被挪出去
      // （改道 `safetyRemovedPayload`，见它自己的位置）：它「逐条删了几条」根本不是「折了几轮」，
      // **区间涨不了、素材却会涨**正是 #894 的病根形状——把它移出增量的素材面，那个症状就
      // 结构上不可表示，而不是靠一次浅拷贝兜着（旧快照连「将来有人改成就地 push」都要防，
      // 现在那条路直接不存在：安全层的结果根本不进这个数组）。
      // ⚠ 唯一前提：以后新增写 `foldedPayload` 的层必须**同时**写区间与轮数，否则读者 A 又会失配。
      // ── issue #738 第二步（评审必修）：**摘要块的对象身份要在安全层动手之前钉住** ──────────
      // 逐字承诺只能在**定稿后**的 `messages` 上证，但那时候「哪一块是摘要块」可能已经被后面的层
      // 搅浑：安全层把摘要截成 `SUMMARY\n[已修剪]`，而它**同一条消息里**保留下来的正文块恰好还是
      // `SUMMARY`（评审用探针坐实的误认）。到那时再按文字搜「哪个块等于候选」，就会把那个正文块
      // 认成摘要块 —— 写进账的是一串**保留正文**，而它自称「这就是当年 fed 的摘要」。
      // ⇒ 在折叠层已全部定稿（策略那一发 + 预算兜底 + 兜底摘要 prepend）、而安全层与 user-turn 守卫
      //   **都还没动手**的这一刻，把块对象身份钉下来（三条硬条件见 `pinFedSummaryBlock`：新消息 +
      //   插入约定那个下标 + 唯一）。钉不住 ⇒ 后面直接证不过 ⇒ 不写这一格。
      // issue #1027：唯一插入点（行表版）：摘旧块、渲染行表、插入。窗口缺席走 ABSOLUTE_MAX_TOKENS 兜底。
      let historyBlockText = undefined;
      const historyWindowTokens = Number.isFinite(metadata?.contextWindowTokens)
        && /** @type {number} */ (metadata?.contextWindowTokens) > 0
        ? metadata.contextWindowTokens
        : undefined;
      {
        // 摘掉旧的引擎块（HISTORY_BLOCK_PREFIX 前缀过滤）
        compactedMessages = compactedMessages.filter((msg) => {
          const content = msg?.content;
          if (typeof content === "string") return !content.startsWith(HISTORY_BLOCK_PREFIX);
          if (!Array.isArray(content)) return true;
          const hasNonBlock = content.some((b) => b?.type !== "text"
            || (typeof b.text === "string" && !b.text.startsWith(HISTORY_BLOCK_PREFIX)));
          return hasNonBlock;
        }).map((msg) => {
          const content = msg?.content;
          if (!Array.isArray(content)) return msg;
          const kept = content.filter((b) => !(b?.type === "text"
            && typeof b.text === "string" && b.text.startsWith(HISTORY_BLOCK_PREFIX)));
          if (kept.length === content.length) return msg;
          const clone = { ...msg, content: kept };
          preCompactionMessages.add(clone);
          return clone;
        });
        // 本次折要到「落轮记录」那一步才进账本，所以渲染输入在账本之后现场补上本折那一行。
        const currentFoldIndex = foldRecordLedger.length;
        const renderRows = [
          ...foldRecordLedger.map((row, index) => foldRowToRenderInput(row, index)),
          foldRowToRenderInput({
            seq: currentFoldIndex + 1,
            ...(Number.isSafeInteger(foldedRoundRange?.from)
              ? { fromRound: foldedRoundRange.from } : {}),
            ...(Number.isSafeInteger(foldedRoundRange?.to) ? { toRound: foldedRoundRange.to } : {}),
            // issue #1174：描述层只渲染**模型可见的那份正文**（模型写的 description，没有摘要时
            // 退回策略的 `text`）。`increment` 是只进账本的增量（#566-5 哨兵：它进请求就是泄漏）。
            description: strategyFoldSummary?.description
              ?? strategyFoldSummary?.text,
            ...(strategyFoldSummary?.title !== undefined
              ? { title: strategyFoldSummary.title } : {}),
            createdAt: new Date().toISOString(),
          }, currentFoldIndex),
        ];
        const { folds: renderFolds, skipped: renderSkipped } = renderInputFromFoldRecords(renderRows);
        // issue #1032 复审②：缺/无效轮次范围的折会被渲染器跳过 ⇒ 它在账本里但**不在表里**。
        // 旧写法把 `skipped` 丢了 ⇒ 今天这折没有 `foldedRoundRange` 时，它默默从表里消失，宿主与
        // 模型都拿不到任何信号。不许静默：报一条事件把被跳过的 `seq` 与原因交出去。
        if (renderSkipped.length > 0) {
          // issue #1032 终审②：一条缺轮次范围的账本记录会在**后续每次渲染**时重复报同一件事 ⇒
          // 按 seq 去重（每个 run 每个 seq 只报一次），并在事件里带上 `seq`。
          for (const entry of renderSkipped) {
            const dedupKey = Number.isSafeInteger(entry.seq)
              ? `seq:${entry.seq}`
              : (entry.foldId !== undefined ? `fold:${entry.foldId}` : null);
            if (dedupKey !== null) {
              if (reportedFoldRowSkippedKeys.has(dedupKey)) continue;
              reportedFoldRowSkippedKeys.add(dedupKey);
            }
            reportObserverError(new Error(
              "1 fold record was skipped by the history row table (missing or invalid round range)"
              + " — it stays in the ledger but is not in the table",
            ), {
              channel: "history_render",
              reason: "fold_row_skipped",
              round,
              seq: entry.seq,
              count: 1,
              seqs: [entry.seq],
              reasons: [entry.reason],
            });
          }
        }
        // 预算口径只有一条尺子：与下面安全层闸门口径一致（tokensAfter > budgetTokens）。
        const tokensBeforeSummary = estimateMessageTokens(compactedMessages);
        const remainingBudgetTokens = budgetTokens === undefined
          ? undefined
          : budgetTokens - tokensBeforeSummary;
        // 设计稿 §3.1 注：白板由引擎经 `renderRunState`（`src/run-state.js`，带 `BOARD_MARKER`）
        // 渲染进 run-state 块、每轮整块替换 ⇒ 引擎接线**不传** `board`，否则白板会在上下文里出现两次。
        const rendered = renderHistoryLayers({
          folds: renderFolds,
          ...(historyWindowTokens !== undefined
            ? { contextWindowTokens: historyWindowTokens } : {}),
          ...(remainingBudgetTokens === undefined
            ? {} : { budgetTokens: remainingBudgetTokens }),
          // issue #1195（PR #1197 复审 N7）：观测字段也该报**真实生效**的白板上限——不传时默认值恒为
          // `DEFAULT_BOARD_BUDGET_TOKENS`（1500），而窗口已知时真实闸门是窗口派生的那个数。
          ...(boardMaxTokens === undefined ? {} : { boardBudgetTokens: boardMaxTokens }),
        });
        if (rendered.text !== "") {
          const summaryRole = compactionContext.summaryRole === "system" ? "system" : "user";
          const projectWith = (/** @type {string} */ blockText) => estimateMessageTokens([
            { role: summaryRole, content: [{ type: "text", text: blockText }] },
            ...compactedMessages,
          ]);
          let blockText = `${HISTORY_BLOCK_PREFIX}\n${rendered.text}`;
          if (budgetTokens !== undefined && projectWith(blockText) > budgetTokens) {
            blockText = `${HISTORY_BLOCK_PREFIX}\n${CANNOT_FIT_NOTE}`;
            if (projectWith(blockText) > budgetTokens) {
              blockText = "";
              reportObserverError(new Error(
                "history block degraded to CANNOT_FIT_NOTE and still exceeds budgetTokens"
                  + " — the block is not inserted (the fold itself happened; the ledger keeps it)",
              ), {
                channel: "history_render",
                reason: "degrade_still_over_budget",
                round,
                budgetTokens,
              });
            }
          }
          if (blockText !== "") {
            historyBlockText = blockText;
            const lastSystemIndex = compactedMessages
              .findLastIndex((message) => message?.role === "system");
            const withBlock = compactedMessages.slice();
            withBlock.splice(lastSystemIndex + 1, 0, {
              role: summaryRole,
              content: [{ type: "text", text: blockText }],
            });
            compactedMessages = withBlock;
          }
        }
      }
      // issue #1012 ②：唯一插入点已把 `compactedMessages` 定稿（可能插了块、也可能剥掉旧块后没插）。
      //   两个预算估算按**最终**那份消息统一重算——不在两处各算一半：插在分支里只补 `tokensAfter`
      //   会漏 `apiTokensAfter`；剥块后不插时 `tokensAfter` 又停在剥块前的旧值。两者都会让下面的
      //   安全层判定漏报 API 超限、或按旧估算多裁一刀。口径与首次计算（`projectedApiInputTokens(
      //   apiInputTokens, apiEstimateBefore, tokensAfter)`）逐字一致。
      tokensAfter = estimateMessageTokens(compactedMessages);
      apiTokensAfter = projectedApiInputTokens(apiInputTokens, apiEstimateBefore, tokensAfter);
      // issue #1012 ②：留一条独立诊断事件（故意不进 compactionStats 形状，以免动既有的精确断言
      //   与「内存态 == run-state」的 deepEqual）：定稿那一刻安全层真正读到的两个预算估算 + 定稿
      //   消息的本地估算。三者应自洽：apiInputAfter === projectedApiInputTokens(apiInputBefore,
      //   apiEstimateBefore, tokensAfter)。只在 apiTokensAfter 有限时发（无 usage ⇒ undefined ⇒ 不发）。
      if (Number.isFinite(apiTokensAfter)) {
        // 载荷形状与 `LoopEvent` 的声明**逐字对齐**（copilot 复审 #1020）：四个数都是
        // **顶层数值字段**，不是塞进 `fields`——`fields` 在类型里是 `string[]`，专给
        // `resume_input_dropped` 用；把数值放进去会让 TS 宿主按声明读不到。
        emitEvent({
          type: "history_block_budget",
          round,
          apiInputBefore: apiInputTokens,
          apiEstimateBefore,
          apiInputAfter: apiTokensAfter,
          tokensAfter,
        });
      }
      const fedSummaryPin = pinFedSummaryBlock({
        // issue #1012（⑤）：候选 = **这次真正插入的那块**（含前缀）；没插 ⇒ 退回策略那份。
        // 前四版拿 `strategyFoldSummary?.text` 当候选，而实际插进去的是渲染块 ⇒ pin 不上 ⇒
        // `fedSummaryText` 不写 ⇒ 兼容值退化成新消息全文（含任务正文）。
        candidate: historyBlockText ?? strategyFoldSummary?.text,
        messages: compactedMessages,
        preCompactionMessages,
      });
      // issue #292 不变量 I1 的另一半：压缩不许把持久列表里唯一的 user 轮删光。
      // 写回前在「持久视图定稿处」校一遍，回补来源是压缩前的 messages；
      // 不这么做的后果就是真上游那一枪：视图定稿处已经没有任何可回补的源。
      const compactionUserTurnGuard = {};
      const guardedMessages = ensureUserTurnView(compactedMessages, messages, compactionUserTurnGuard);
      if (isUserTurnGuardAction(compactionUserTurnGuard.action)) {
        compactedMessages = guardedMessages;
        tokensAfter = estimateMessageTokens(compactedMessages);
        userTurnGuard = compactionUserTurnGuard.action;
        userTurnGuardChannel = "persisted";
      }
      messages = compactedMessages;
      runLoopState.latestApiInputTokens = undefined;
      runLoopState.latestApiEstimatedTokens = undefined;
      runLoopState.hadToolUse = runLoopState.hadToolUse || hasToolUseInMessages(messages);
      // issue #460：落进轮记录的归档 ≠ 内存里的全量原文。内容源是上面现算的 `archivePayload`
      //（折叠层给的「被折轮原文」+ 安全层逐条删掉的那几条，#898 起），但落盘前过两道：
      //   ① 去重 —— 真机那条放大链是 resume 把整段账本重灌回上下文 ⇒ 每次折叠从 round 1 重抄
      //      一遍（差分总量 O(n²)），这里把「会话里已经归档过的正文」按指纹剔掉；
      //   ② 字节上限 —— 默认 256 KiB，`context.maxFoldedPayloadBytes` /
      //      `ERIX_FOLD_ARCHIVE_MAX_BYTES` 可调，保证「单条记录」这一维度对定界宿主有界。
      if (runLoopState.foldedThrough > 0) {
        // 只有 resume 过的会话才需要读账本把旧归档入账（一次 run 最多一次），且**只算早于
        // 本轮的归档** —— 把本轮上一次尝试写的那份算进来会让崩溃重跑同 key 不同 payload，
        // 被 store 的去重判据报成 `dedup_payload_conflict`（#460 review）。
        await foldArchiveLedger.ensureSeeded(round);
      }
      // issue #894 / #898：**另一种读者**——落盘归档读**全量**（`foldedPayload` 再加安全层逐条删掉
      // 的那几条），与增量读者不是同一份 ⇒ 增量不写它们，归档仍留原文（不丢证据：#896 的
      // `recall_read` 就从这份归档逐字取回）。
      const archivePayload = foldedPayload;
      foldedArchive = buildFoldedRecordArchive({
        foldedPayload: archivePayload,
        ledger: foldArchiveLedger,
        stripHistoricalImages: compactionContext.stripHistoricalImages,
        maxBytes: compactionContext.maxFoldedPayloadBytes,
      });
      if (foldedRoundRange?.to !== undefined) {
        runLoopState.foldedThrough = Math.max(runLoopState.foldedThrough, foldedRoundRange.to);
      }
      if (
        foldedRounds > 0
        || foldedRoundRange !== undefined
        || navigationRecord !== undefined
      ) {
        runLoopState.foldedRoundCount += foldedRounds;
        if (navigationRecord !== undefined) runLoopState.navigationRecordCount += 1;
      }
      // issue #326（wo-C）：**实际喂出去的折叠摘要成为账本事实**。
      // 识别口径用**对象身份**：折叠策略把摘要 prepend 进 head（新对象），于是「不在折叠前引用集合里」
      // 的消息就是本次折叠造出来、确实进了请求的那份摘要。它走轮记录上的**独立事实字段**
      // `foldedSummary`（不新增 record kind、不新增消息标记字段、不往 messages 里掺正文——
      // 掺了就会被 resume 的 `records.flatMap(record.messages)` 恢复成两份正文）。
      // 复用同一折叠不重复入账：指纹已由 `foldSummaryLedger` / 已入账事实判过 ⇒ 只记首条。
      const fedSummaryText = messages
        .filter((message) => !preCompactionMessages.has(message))
        .map((message) => textFromBlocks(blocksFor(message?.content)))
        .filter((summaryText) => summaryText !== "")
        .join("\n\n");
      // issue #567：这个指纹现在有**两个名字、一个值**——引擎侧的复用键（`foldSummaryLedger`）
      // 与宿主侧的契约身份 `foldId`（进 `foldedFacts` 与 `onFoldSummary` 载荷）。刻意不另算一层：
      // 「同一次折叠」只应该有一个身份，两个哈希迟早会漂（#469 加续写基底时就漂了一次）。
      // 两条分支都是「本次折叠的输入」：
      //   · 摘要器真跑过 ⇒ 用它的指纹（已被 #326 的复用账本用作键，含轮区间 / 恢复提示 / 续写基底）；
      //   · 零 LLM 的机械策略（`sliding-window` / `fold-statistical`）⇒ 就地按**同一口径**算：
      //     被折负载 + 轮区间 + 恢复提示（后两个是 #567 反向证的靶子：去掉区间 ⇒ 不同折叠会撞同一个 id）。
      // issue #894 / #898：**另一种读者**——折叠身份（`foldedFingerprint` = 契约上的 `foldId`）**不读
      // 增量素材**，但它本身是**两条路**：
      //   · 零 LLM 的机械路径 ⇒ 就地按**全量** `archivePayload`（折叠层素材 + 安全层逐条删掉的那几条）现算；
      //   · 摘要器真跑过 ⇒ 直接取 `lastFoldSummaryOutcome?.fingerprint` 这个**缓存分支**（在
      //     `reusableCompactionSummarizer` 里写入、每次 `compactBeforeRound` 开头清空），**根本不重算**。
      // ⇒ 口径是「`foldId` 与轮记录那份**全量归档**同源」——不是「与某个历史版本逐字相同」。
      const foldedFingerprint = lastFoldSummaryOutcome?.fingerprint
        ?? foldSummaryFingerprint({
          messages: archivePayload,
          roundRange: foldedRoundRange ?? null,
          recoveryHint: compactionContext?.recoveryHint ?? null,
        });
      // 「这条新消息是摘要」的判据。为什么不能只看「文本非空」：安全层 / user-turn 守卫也会
      // 造新消息对象（实测把 `[已修剪]开始任务` 当成摘要入账，resume 会把这段垃圾回填进上下文）。
      // 兜底**没跑过** ⇒ 照 #326 的既有口径（新消息 = 摘要；宿主自带策略就靠这一条）。
      // 兜底跑过 ⇒ 要求至少一条正向信号：marker（零 LLM 机械摘要）/ 摘要器真跑过（fold-llm）/
      // 兜底那一发真塞过（#643）。三条都没有，那条「新消息」是回显，不是摘要。
      // refactor-261201-07 / issue #1027：折叠后消息流里只有表 ⇒ `prependedFallbackSummary` 永远 false，
      // 兜底折的机械摘要不再走消息流 ⇒ 上面三个正向信号都拿不到。但兜底自己算的 `strategyFoldSummary`
      // 仍在手里（上面 #643 那一段写的）⇒ 加为第四个正向信号，让 #657 的账仍能落。
      const fedSummaryIsFoldSummary = fedSummaryText !== "";
      if (fedSummaryIsFoldSummary && !foldSummaryLedger.journaled(foldedFingerprint)) {
        foldSummaryLedger.markJournaled(foldedFingerprint);
        // issue #738 第一步（**纯加法**）：除上面两格之外，再把「本次折叠**实际插入上下文的那一串字节**」
        // 单独记一格。写入门槛不是「策略报了一个 text」，而是 `pickFedSummaryTextBlock` 的**当场自证**，
        // 而它认的是**上面刚钉住的那个块对象身份**（不是文字命中，见 `fedSummaryPin` 那段）：候选串
        //（`foldSummary.text`，`fold-llm` 那一档就是 `compactedSummary`）必须逐字等于钉住的摘要块，
        // 而那块在**所有压缩层定稿之后**还得能按对象身份找回来（被截过或被重建过就证不过）。证不过 ⇒ **不写这一格**：宁可旧数据继续走今天的兼容回填，也不拿拼接投影
        //（`fedSummaryText` 局部变量）或策略估算值（#1289：定稿处机械替代物已删）凑一份逐字承诺。
        // 读侧的选择在 `src/compact/resume-fold-trim.js#pickFoldSummaryReplay`（这一格在场 ⇒ 逐字回放）。
        const fedSummaryExactBlock = pickFedSummaryTextBlock({
          candidate: historyBlockText ?? strategyFoldSummary?.text,
          messages,
          pin: fedSummaryPin,
        });
        foldedSummaryFact = {
          text: fedSummaryText,
          fingerprint: foldedFingerprint,
          // issue #657：事实行上的 `strategy` 也写**真正干活的那一层**（改前写入口选中的名字，
          // 配置策略折 0 轮、兜底真折时它是一句假话）。真值表见 `actualFolderName` 那处注释。
          strategy: actualFolderName ?? "unknown",
          ...(lastFoldSummaryOutcome === undefined
            ? {}
            : { summary: lastFoldSummaryOutcome.summary }),
          // issue #738：无精确插入串 ⇒ 不写键（本仓「无事实不写键」口径；写了就等于向读侧伪报「这就是
          // 当年 fed 的那一串」）。上面的 `text` / `summary` 两格语义一字未动。
          ...(fedSummaryExactBlock === undefined
            ? {}
            : { [FOLDED_SUMMARY_FED_TEXT_KEY]: fedSummaryExactBlock }),
          ...(foldedRoundRange === undefined ? {} : { foldedRoundRange }),
        };
        // ⚠ 行上**不放**顶层 `foldedRoundRange`：resume 用它算 `foldedThrough`（`records.map(r => r.foldedRoundRange?.to)`），
        // 事实行再带一份就会把同一区间数两遍（`loop-v020-rc` 的先例断言即此）。区间留在 `foldedSummary.foldedRoundRange` 里，
        // 由轮记录那份承担「档案字段」的角色。也不放 `folded: true`：那个键的既有含义是「本条轮记录所在的轮被折过」。
        await appendEngineFactToTranscript(round, "fold", {
          foldedSummary: foldedSummaryFact,
        });
      }
      // issue #470（A1，纯加法）：同一份替代物**同时投影到轮记录**的新键 `foldedFacts`。
      // 此前它只进消息流（`compactedHead`）：模型看得见，而读轮记录的两面——宿主横幅与
      // `resume_manager` 喨给 judge 的轮次历史（`record.summary ?? "missing"`，#470 ④）——什么也看不见。
      // 文本优先级：**策略带出的机械替代物**（零 LLM、形状稳定、天然有界）> 实际喂出去的那份正文
      // > **在定稿处就地现算的机械替代物**；三者都空 ⇒ `undefined` ⇒ 调用方**不写该键**
      //（#470-A2 的「不写占位字面量」口径）。
      // 实测红因（#470 判据②，现场探针输出见 docs/tasks/wip-470/tmp-dbg-470.txt）：
      //   `strategy.compact()` 那一层返回的对象键面只有
      //   `["messages","compacted","foldedRounds","tokensBefore","tokensAfter","foldedPayload"]`
      //   ⇒ **没有** `foldedSummaryText`；且那一层 `foldedRounds` 是 **0**，真正折走的轮是**后面
      //   预算兜底 / safety 兜底那两发**加进来的。所以只读策略键、或在 3109 那一层用
      //   `result.foldedRounds > 0` 当兜底闸门，都必然落空 ⇒ 必须在 `foldedPayload`/`foldedRounds`
      //   **定稿处** fail-closed：#1289 起引擎不再就地现算机械替代物——策略/模型没交回非空正文即抛错，不再有 `source:"strategy"` 的机械兜底。
      const factsTextFromSummary = strategyFoldSummary?.text ?? fedSummaryText;
      // #1289：机械替代物（就地现算的零 LLM 正文）已从定稿处删除。本折正文只可能来自策略自报
      // （`foldSummary.text` / `foldedSummaryText`）或在途摘要（`fedSummaryText`）。
      // 评审 nit（空白 body）：按 **trim 后**是否为空判定——纯空白正文等同没有正文。
      const factsText = typeof factsTextFromSummary === "string" && factsTextFromSummary.trim() !== ""
        ? factsTextFromSummary
        : "";
      // #1289（R1）：折叠真发生了（compacted 且折了轮）却没有任何正文可入账 ⇒ fail-closed。
      // 这是 Region A（策略连自报对象都没有）之外的另一半：策略自报了正文为空的 foldSummary，
      // 或在途摘要也为空。照 #661「失败即终局」先例报错，不再由引擎就地拼机械替代物。
      if (compacted && Number.isSafeInteger(foldedRounds) && foldedRounds > 0 && factsText === "") {
        throw new KitError(
          "fold_body_missing",
          "折叠已发生（compacted 且 foldedRounds>0），但本折正文为空——机械兜底已删除（#1289），"
          + "策略必须自报非空的本折正文（fail-closed）。",
          { retryable: false },
        );
      }
      // issue #566：**本折增量**（append-only 记录，只进账本，不进模型上下文）。
      // 取源优先级（全部是「本折那份」，**没有**一条是「累计体」）：
      //   ⓪ issue #873 回归修复：预算兜底**真的追加折了轮**（`budgetFallbackFoldedRounds > 0`）时，
      //     本折实际删掉的是「配置策略那一折 + 兜底那一折」的**并集**，而策略自带的 `increment`
      //     只描述策略自己折的那几轮 ⇒ 增量正文的区间会**窄于**最终 `foldedRoundRange`/`foldedRounds`
      //     写进键的那段（`increment.text` 与 `increment.from/to/rounds` 各说一套，#566 判据「增量
      //     自己写出它折的是哪一段」红）。这种一格必须用**定稿处全量 `foldedPayload`** 就地重算，
      //     它天然覆盖并集区间。`#873` 之前策略总是折到够预算 ⇒ 兜底不接手 ⇒ 从不触发；本单把
      //     折的目标改成 `0.65×budget` 后策略常够不着预算 ⇒ 兜底接手变常见，这条不一致才暴露。
      //   ① `strategyFoldSummary.increment` —— 策略显式自报的本折产物（宿主策略自报，或拆轮路径
      //     写入的 `splitBody`）；
      //   #1289 评审（P1）：删去旧 ②（`strategyFoldSummary.text` 回退）与 ③（机械替代物）——
      //     `text` 是累计体、不能当本折增量；机械替代物已整体删除。没有真实本折增量⇒不写。
      // ⚠ 故意**不**用 `fedSummaryText`：那是「折叠后那条 user 消息的全文」= 累计体 + 原任务正文，
      // 拿它当增量就等于把「本折删掉了什么」重新变成「截至本折的历史长什么样」——本单要消灭的正是这个。
      // issue #894 / #898：⓪ 与 ③ 是**两个产生点**，形状相同（都读折叠层素材 + 同一份区间与轮数），
      // 两处必须读**同一份** `foldedPayload` / `foldedRoundRange` / `foldedRounds`。安全层逐条删掉的那
      // 几条不在这份素材里（#898 起改道 `safetyRemovedPayload`，只喂归档与 `foldId`），所以增量正文
      // 结构上盖不过自己声明的那段区间——旧版靠快照 + 一份专门判据钉这件事，现在是数据形状本身。
      // #1289：删掉了「就地现算的机械替代物」与「回退到 `text`」两档——增量只可能来自策略显式
      // 自报的 `increment`（本折产物）；`text` 是累计体，不再充当增量。
      // #1289 评审（P1）：本折增量**只**取策略显式自报的 `increment`（宿主自报，或拆轮路径写入的
      // `splitBody`）——绝不回退到 `text`：`fold-llm` 的 `text` 是带续写基底的**累计体**，拿它填
      // `increment` 会把「之前的摘要」带进标着本折区间的增量里，违背增量约定（见
      // `fold-summary-journal.js` 的 `#566` 第四条）。没有真实的本折增量就**不写 `increment`**
      //（键缺席，照「无事实不写键」口径），不拿累计体冒充。
      const incrementText = typeof strategyFoldSummary?.increment === "string"
        && strategyFoldSummary.increment.trim() !== ""
        ? strategyFoldSummary.increment
        : "";
      // issue #567：**给这次折叠一个 run 内单调的 `seq`**（`foldId` 就是上面那个指纹）。
      // 只有**真的会产出替代物**时才占号：没有正文 ⇒ `buildFoldedFacts()` 返回 `undefined`、
      // 既不投递也不落账，让它占号只会在 seq 上留一个「查无此折」的空洞（判据「严格递增」仍绿，
      // 但宿主看到的号段会莫名跳）。同一 `foldId` 重投 ⇒ 分配器拿回首次那个号（工单判据②）。
      const foldSeq = typeof factsText === "string" && factsText.trim() !== ""
        ? foldIdentity.allocate(foldedFingerprint)
        : undefined;
      pendingFoldedFacts = buildFoldedFacts({
        text: factsText,
        // issue #897：把摘要器解析出的模型 title/description 传下去（两个纯加法键）。
        // title 缺省时不传 ⇒ 落账层不写 `title` 键（issue #1174：不再用正文首行派生）；
        // description 传进既有的 `input.summary` 读取点（不新建读取点、不改其语义）。
        ...(typeof strategyFoldSummary?.title === "string" && strategyFoldSummary.title !== ""
          ? { title: strategyFoldSummary.title }
          : {}),
        ...(typeof strategyFoldSummary?.description === "string" && strategyFoldSummary.description !== ""
          ? { summary: strategyFoldSummary.description }
          : {}),
        ...(strategyFoldSummary?.descriptionTruncated === true
          ? { descriptionTruncated: true }
          : {}),
        // issue #567：折叠的契约身份（两个纯加法键，与轮记录那份同源：同一个对象、同一个值）。
        foldId: foldedFingerprint,
        ...(foldSeq === undefined ? {} : { seq: foldSeq }),
        // issue #566：同一份投影里另开一个键 `increment`，**不改 `text` 的语义**（它仍是累计替代物，
        // 宿主横幅/契约与 resume 的 `pickCoveringFoldSummary` 都还读它）。
        incrementText,
        // issue #566 修复：策略可以如实交代「这份增量是谁写的」（`fold-llm` 现在交的是机械替代物 ⇒
        // `mechanical`）。不传 ⇒ 沿用父键的 `origin`（既有口径，逐字不变）。
        ...(typeof strategyFoldSummary?.incrementOrigin === "string"
          ? { incrementOrigin: strategyFoldSummary.incrementOrigin }
          : {}),
        source: strategyFoldSummary?.source
          ?? (lastFoldSummaryOutcome === undefined ? "strategy" : "llm"),
        // issue #657：同一真值表的第四个写点（轮记录 `foldedFacts.strategy`）。
        strategy: actualFolderName ?? "unknown",
        roundRange: foldedRoundRange ?? undefined,
        rounds: foldedRounds,
        // issue 261201-07：拆轮部分折掉的那一轮（账本里不许被当成「整轮已折」）。
        ...(splitPartialRound === undefined ? {} : { partialRound: splitPartialRound }),
        degradeReason: strategyFoldSummary?.degradeReason,
        fingerprint: foldedFingerprint,
        // issue #470-D：夹断上界开了 `context` 旋钮（默认不变 = `FOLDED_FACTS_MAX_BYTES`），
        // 让宿主的「输入上限 / 输出预算 / 容器上限」三者可以同源；非法值（非正整数）
        // 由 `buildFoldedFacts` 自己退回默认，不静默变成 0 字节的空横幅。
        maxBytes: compactionContext.maxFoldedFactsBytes,
      });
      // issue #470-D：折叠替代物的**强制投递出口**。落点就在替代物定稿处，递的是
      // **落进轮记录的那一份**（`cloneState` 后加 `round` 供宿主归档），不给“更漂亮的副本”。
      // 三条口径（与契约同步）：
      //   ① **无 `text` 不调用**——`buildFoldedFacts()` 无文本时返回 `undefined` ⇒ 本块整体
      //      不发生，既不占通道也不造空横幅（与 A2「不写占位字面量」同口径）；
      //   ② 投递失败**不许改写 run 的终局**：经 `reportHostPersistenceFailure` 落
      //      `persistence_error{port:"notes"}`（账本 + `diagnostics.error` + `onPersistenceError`）；
      //   ③ 钩子自己抱错不能拖死循环：与其余观察者通道一样是 best-effort。⚠ 故意**不用**
      //      `reportObserverError`：它的出口是 `console.error`，而替代物是宿主侧的**数据**
      //      而不是诊断噪声，必须进持久化账本（口径由 #109 的 notes 端口同构而来）。
      if (pendingFoldedFacts !== undefined && typeof onFoldSummary === "function") {
        try {
          // issue #567：**投递时序写死**（契约里逐字同一句）：投递发生在**轮记录 append 之前**。
          // 现场：本块在 `compactBeforeRound` 内（折叠定稿处），而承载 `foldedFacts` 的那条轮记录
          // 要到本轮结束才 `persist("appendRound", …)`（调用方 `roundRecord[FOLDED_FACTS_RECORD_FIELD] = …`）。
          // 为什么选「之前」而不是「之后」（两害取轻，不是含糊）：
          //   · 「之前」留下的半截状态是「**注写了、轮记录没有**」——`foldId` 让它是**可发现、可修复**的：
          //     宿主去账本里找不到这个 `foldId` 就知道这一折没落账；下一轮 run 重折同一输入会拿到
          //     **同一个 `foldId` / `seq`**（分配器按 `foldId` 去重）⇒ 补写是 update，不是追加重复条目；
          //   · 「之后」会把半截状态翻成「**账本有了、注没写**」——对「折叠笔记是唯一折叠索引」的宿主
          //     而言是**静默丢失**（没有任何信号告诉它少了一条），而 #470 的投递点就是「替代物定稿处」，
          //     改到轮末还会让宿主等到一轮跑完（可能几分钟）才收到折叠事实；
          //   · 钩子失败仍然**不重试、不改写终局**（下面 ②③ 两条口径一字未动）。
          // issue #479：宿主写「折走第 a–b 轮」需要的三个数，全部取自本轮的**同一份**事实，
          // 不让宿主侧二次推导（`runLoopState` 的水位线与累计已在上面 :3293-3301 更新过）：
          //   · `foldedRoundRange{from,to}` —— 本次折叠的区间（与轮记录同源，同形）；
          //   · `foldedThrough` —— 折叠后的水位线（run 作用域，最大已折轮号）；
          //   · `foldedRoundCount` —— run 内累计折过的轮数。
          // 三个键都是纯加法：既有键逐字不动，老宿主忽略它们时看到的形状与从前一致。
          // issue #567：`foldId` / `seq` **随 `...pendingFoldedFacts` 一起到**（不在这里二次计算）——
          // 「递的就是落进轮记录的那一份」是 #470 的不变量，身份也一样：宿主拿 `foldId` 去账本里
          // 找那条轮记录的 `foldedFacts.foldId`，命中唯一一条就是「被折的那批轮」。
          await onFoldSummary(cloneState({
            ...pendingFoldedFacts,
            round,
            ...(foldedRoundRange === undefined ? {} : { foldedRoundRange }),
            foldedThrough: runLoopState.foldedThrough,
            foldedRoundCount: runLoopState.foldedRoundCount,
          }));
        } catch (foldSummaryError) {
          await reportHostPersistenceFailure({
            port: "notes",
            operation: "onFoldSummary",
            phase: "fold_summary_delivery",
            error: foldSummaryError,
          });
        }
      }
      const compactionStat = {
        compacted,
        foldedRounds,
        tokensBefore,
        tokensAfter,
        layers,
      };
      recordCompactionStat({
        ...compactionStat,
        // issue #930：顶层留痕（内存态 `result.compactionStats` 可直读；`createCompactionStat`
        // 不认未知顶层字段，所以在下面拿到归一化返回后手动补上）。
        ...(recovery?.trigger === undefined ? {} : { trigger: recovery.trigger }),
        // issue #464 A：写实例上的名字（含库层兜底的 `"sliding-window"`），不是配置项原文。
        // issue #657：而「实例」必须是**真正干了这一折活的那个**——配置策略折 0 轮、预算兜底
        // 替它折了时写兜底实例名（`undefined` ⇒ 不写键，与「无事实 ⇒ 无键」同口径）。
        strategyName: actualFolderName,
        ...(userTurnGuard === undefined ? {} : { userTurnGuard, userTurnGuardChannel }),
        // issue #469-④：“为什么没拿到摘要”与“成本去哪了”同时入账（只取小字段，不搬正文）。
        foldSummary: {
          ...(strategyFoldSummary ?? {}),
          ...(lastFoldSummaryOutcome?.reused === true ? { reused: true } : {}),
          ...(lastSummarizerMeta ?? {}),
          // 正文与指纹不进这里（#460/#470-B 尺寸尺蠖），`foldedFacts` 已有完整一份。
          text: undefined,
        },
        // issue #741：归档夹断丢掉多少原文，从 2024 年起就一直只活在轮记录的
        // `foldedPayloadMeta` 里 —— 不进事件、不进模型可见文本 ⇒ 宿主不主动挖就完全静默。
        // 这里把它接进 `compaction` 事件 / `compactionStats` / `state.json` 三条出口（无丢弃 ⇒ 无键）。
        ...(foldedArchive?.meta === undefined ? {} : { foldArchive: foldedArchive.meta }),
      }, round);
    }
    const foldedStateChanged = foldedRounds > 0
      || foldedRoundRange !== undefined
      || navigationRecord !== undefined;
    // 低预算按本次调用的 budgetRounds 计算；resume 时不能用跨会话身份轮号 rounds。
    const remainingRounds = governorState.effectiveMaxRounds - budgetRounds;
    const isLowBudget = remainingRounds <= 2;
    const persistInject = foldedStateChanged;
    const requestInject = !persistInject
      && (runLoopState.ttlInjectArmed || (isLowBudget && !runLoopState.lowBudgetInjectFired));
    // 折叠轮优先把新鲜状态持久挂到摘要块（通道 A）；只有没有持久挂载时，
    // 才追加请求视图尾部（通道 B），避免同一轮同时产生两个 run-state 块。
    if (persistInject || requestInject) {
      runLoopState.runStateVersion += 1;
      // issue #872（纯加法观测面）：把「本轮注入了、走的哪条通道」当轮存进观测格，
      //   供同轮圈底的 `round_end` 拼 `runStateInject` 键。只记录——上面三个判据表达式与
      //   下面两条旗标写入一个字都没动，注入行为不变（本单硬约束）。
      //   用 `mergeRoundRunStateInject` 而非直接赋值：一轮内 `compactBeforeRound` 可能被调两次
      //   （轮首 + `max_tokens` 续写），直接赋值会让第二次覆盖第一次、`round_end` 漏报本轮实际
      //   用过的通道。合并后布尔三键是「本轮用过的并集」、`injections` 是本轮注入次数。
      runLoopState.roundRunStateInject = mergeRoundRunStateInject(
        runLoopState.roundRunStateInject,
        {
          lowBudget: isLowBudget,
          request: requestInject,
          persist: persistInject,
          remainingRounds,
        },
      );
      if (requestInject && runLoopState.ttlInjectArmed) {
        // TTL 首折和低预算门各只消费一次，避免每轮改写破坏前缀缓存。
        runLoopState.ttlInjectArmed = false;
        runLoopState.ttlInjectConsumed = true;
      }
      if (requestInject && isLowBudget && !runLoopState.lowBudgetInjectFired) {
        runLoopState.lowBudgetInjectFired = true;
      }
    }
    const runState = (
      strategyRequestsCompaction
      || overBudget
      || persistInject
      || requestInject
    )
      ? await refreshRunState({
          semantic: persistInject || requestInject,
          inject: persistInject,
        })
      : undefined;
    // issue #608：一次成功折叠 = 一个**折叠窗口**的边界 ⇒ 游标的「同入参连击」重新计数
    // （判据在上面已经用过本窗口的值；这里只负责不让它污染下一次判定）。
    if (compacted) {
      runLoopState.lastToolCall = resetLastToolCallStreak(runLoopState.lastToolCall);
    }
    normalizeMessages(messages);
    return {
      folded: compacted,
      // issue #460：轮记录里那份是**有界差分**；`foldedPayload` 局部量（全量原文）继续喂给
      // 指纹 / 宿主折叠钩子这些内存侧消费者，语义一字未动。
      foldedPayload: compacted ? foldedArchive?.payload : undefined,
      foldedPayloadMeta: compacted ? foldedArchive?.meta : undefined,
      foldedRoundRange,
      navigationRecord,
      // issue #470（A1）：只在**发生折叠的那一轮**出现，不往每轮重复写 ⇒ 天然不累积（#470 判据 4）。
      foldedFacts: pendingFoldedFacts,
      runState,
      requestStateBlock: requestInject ? runState?.rendered : undefined,
      // issue #608：预算装不下工作集的现场（三个数）。`undefined` = 本发没有发生，调用方不做任何事
      // ⇒ 既有形状逐字不变。
      ...(budgetBelowWorkingSet === undefined ? {} : { budgetBelowWorkingSet }),
    };
  };

  const appendToolResultsToTranscript = (toolResults, roundNumber) => {
    if (toolResults.length === 0) return;
    const target = mergeToolResultsIntoMessages(messages, toolResults);
    if (target !== false) {
      if (roundNumber !== undefined) {
        messageRounds.set(target, roundNumber);
      }
      return;
    }
    const message = { role: "user", content: toolResults };
    messages.push(message);
    if (roundNumber !== undefined) messageRounds.set(message, roundNumber);
  };

  const appendResumeTailMessages = () => {
    for (const entry of runLoopState.resumeTailMessages) {
      const message = cloneState(entry.message);
      messages.push(message);
      messageRounds.set(message, entry.round);
    }
    runLoopState.resumeTailMessages = [];
  };

  // issue #386 切片 3：补跑桥要在「出圈收尾之后」回到主循环，所以把「主循环 + 出圈收尾」包进
  // 一层可重入的外层循环。**默认关时它只转一圈**（两段 try 的所有出口都是 return/throw）⇒
  // 行为与今天逐字一致；opt-in 时最多转两圈（配额 `guardExtensionUsed` 保证第二圈必被拒绝）。
  // 内层那 ~670 行的缩进刻意不动：那是既有代码，为一行括号重排整段只会让本切片的 diff 不可审。
  // 两个桥函数声明在 `try` **之外**：出圈收尾那段 try 是这个 try 的兄弟（不在它内部），
  // 声明在 try 里会让尾段读不到它们（`ReferenceError`，不是红测试）。
  mainLoop: for (;;) {
    // ── issue #393：注入控制文本之前先把尾部的悬空 `tool_use` 结清 ────────────────────────
    // 中途扩轮永远发生在纯文本 `end_turn` 上（末条 assistant 不可能带 `tool_use`），所以这一步
    // 对它是空操作；但 guard 补跑桥是在**终局收尾之后**被调的，末条 assistant 完全可能带着
    // 未被回答的 `tool_use`（实测形状：`max_rounds_cap` ⇒ 强制收尾那一轮模型仍回了工具调用，
    // 而强制收尾的请求本身就带 `tools: []`，于是那条 `tool_use` 没有任何结果）。
    // 直接 push 控制文本就把它与应有的 `tool_result` 隔开 ⇒ **本库自己的消息校验器**在任何
    // 请求发出之前本地抛 `invalid_messages`（`assistant tool_use has no immediately following user
    // tool_result`）拒掉整份历史，宿主拿到 `termination: failed`（issue #393 实测 index 4 / 8 两处；
    // 2026-10-22 更正归因：**零 HTTP**，拒的是 `validateMessages`，不是 provider）。
    //
    // 判据（`pendingTrailingToolUses`，与 `validateMessages` 的配对规则同源）、结果块（唯一构造点
    // `buildToolResultFact`）与正文选择（`buildSettlementStubFor`）都在共享实现
    // `src/loop/pending-tool-result.js` 里；本文件只注入**入账口径**：
    //   · `:control:` 行（**不是** `kind:"message"` 消息行：消息行会被 `foldMessageRows` 折回轮
    //     载体行，从而在恢复时插到「强制收尾」那两条控制消息**之前**，把配对重新打散）；
    //   · 槽位名按注入点分（同一个 run 的同一轮里两个注入点都要结清时，dedupKey 不能互相顶掉）。
    // issue #394：这是**两个注入点共用的唯一实现**（另一个在 `src/loop/termination.js`），本文件里
    // 任何往尾部注入 user 控制消息的地方都必须先走它——第二份配对逻辑就是下一个 #394。
    const answerPendingTailToolUses = async (roundNumber, slot) => settlePendingTailToolUses(
      messages,
      {
        round: roundNumber,
        executedToolIds: new Set([...executedToolIds, ...executedEvidenceToolIds]),
        messageRounds,
        onMessage: (message, round) => appendEngineMessagesToTranscript(message, round, slot),
      },
    );

    // ── issue #386 切片 3：guard 补跑桥的两个唯一实现 ────────────────────────────────────
    // 背景（#386 探针 E4）：`max_rounds_cap` 掐停时模型还在正常调工具、交付物还差一步，guard
    // 明确知道差什么（`revise`），但 `FINAL_GUARD_NON_CONTINUABLE_REASONS` 那三类停机上它没有
    // continuation 可走 ⇒ 只能贴标签。本切片给它开一条**窄桥**：不是再发明一套扩轮，而是复用
    // 中途 judge 扩轮的同一份判据（`extensionAllowed`）与同一段落地动作（下面这个闭包）。
    //
    // 落地动作 = 中途扩轮那一段的**逐字搬移**（`Math.min(当前 + step, cap)` / `extensionCount += 1` /
    // `meta.source:"judge-control"` 的 user 消息）。两处调用同一个闭包，所以不存在第二份实现。
    // 唯一新增参数是 `journalSlot`（落账本的槽位名，决定 dedupKey 后缀），中途扩轮仍传 `"extend"`。
    const applyGovernorExtension = async (text, roundNumber, journalSlot) => {
      // issue #393：注入**之前**先结清尾部悬空 `tool_use`（理由与两种形状见上面那个闭包）。
      // 放在这个共享闭包里而不是只放桥里：这里是「引擎往尾部注入 user 控制消息」的唯一实现，
      // 任何将来的调用点都不该有机会重新引入同一个非法消息序。
      await answerPendingTailToolUses(roundNumber, "guard-extend-tool-result");
      governorState.effectiveMaxRounds = Math.min(
        governorState.effectiveMaxRounds + reflectionExtensionStep,
        reflectionMaxRoundsCap,
      );
      governorState.extensionCount += 1;
      const continuationMessage = {
        role: "user",
        // issue #323：引擎自写的续跑控制文本，打 marker 防 judge 自读回（主模型仍可见）。
        meta: { source: "judge-control" },
        content: [{ type: "text", text }],
      };
      messages.push(continuationMessage);
      messageRounds.set(continuationMessage, roundNumber);
      // issue #326（B1）：同 nudge——轮尾注入的续跑提示必须在产生的那一刻入账。
      await appendEngineMessagesToTranscript(continuationMessage, roundNumber, journalSlot);
    };

    // 桥的预算闸（R2 第 4 条后半）：**复用引擎既有的两份预算事实**，不新起第三套口径。
    // 补一轮的代价是一次完整的主模型请求，所以「预算已经撞线」时拒绝——否则本单就成了
    // 用「补跑」撕掉预算承诺的后门（AGENTS 里那根累计输入 token 的弦）。
    const guardExtensionBudgetAllows = () => {
      // ① 上下文预算：`budgetTokens` 是压缩与单轮聚合输出预算的共同基准（`src/loop/budget.js`）。
      //    最近一次**真实 API 输入 token** 已经越过它 ⇒ 上下文已经装不下，再补一轮只会在超预算的
      //    上下文里再要一次请求。判据本身是既有导出 `isApiInputOverBudget`，这里不另写一份。
      if (isApiInputOverBudget(runLoopState.latestApiInputTokens, budgetTokens)) return false;
      // ② 单轮聚合输出预算（`src/loop/aggregate-budget.js`）：本 run 已经有工具输出被聚合层
      //    归档/stub 化（`runLoopState.aggregateBudgetHit`，写者是 run-snapshot-executor）⇒
      //    输出预算已经撞线，再补一轮只会继续 stub 化。
      if (runLoopState.aggregateBudgetHit === true) return false;
      return true;
    };

    /** guard 补跑桥的**唯一**准入 + 落地收口。
     *  @param {string} reason 停机原因（`terminationReasonForAction` 的取值）
     *  @param {{action?:string, message?:string}} guardDecision `callFinalGuard` 的返回
     *  @returns {Promise<boolean>} true = 已经补跑，调用方应回到主循环；false = 一律走既有降级分支
     *
     *  四个条件必须**同时**成立（缺一个都退回今天的行为，逐字一致）：
     *    1. 停机原因 ∈ `{max_rounds_cap, continuation_exhausted}`；`stall` 永远不补；
     *    2. 宿主 opt-in（`finalGuardExtend === true`）；
     *    3. guard 本轮裁决是 `revise`（`accept` / `skip` / `error` 都不触发——桥只服务
     *       「guard 知道还差什么」那一格）；
     *    4. `extensionAllowed` 等价判据通过（复用同一份 `extensionCount` / `effectiveMaxRounds`）、
     *       配额没用过、且预算闸放行。
     */
    const extendAfterGuard = async (reason, guardDecision) => {
      if (finalGuardExtend !== true) return false;
      if (guardDecision?.action !== "revise") return false;
      // `stall` 永远不补：stall 的定义就是「连续无进展」，给它轮次是纯烧钱。写成**显式**判据
      // （而不是只靠集合里没有它），并由 `test/loop-guard-extend.test.js` 单独钉住。
      if (reason === "stall") return false;
      if (!FINAL_GUARD_EXTENDABLE_REASONS.has(reason)) return false;
      // 一次性配额：每个 run 最多 1 次，即使 governor 还有扩轮额度（成本闸，R3）。
      if (governorState.guardExtensionUsed === true) return false;
      // issue #393 的退路 B（兜底，不是主路）：尾部悬空 `tool_use` 的 id 必须是**非空字符串**
      // （canonical 的配对要求，见 `validateMessages`），连 id 都读不出来的畸形尾巴补不出一条
      // 合法的 `tool_result`。这一格**不补跑**、落回今天的 `unverified / non_continuable`，
      // 而不是让宿主收到 `failed / invalid_messages`（工单明禁的那一格）。判据取共享实现那一份
      // （`pendingTailToolUsesAreAnswerable`），本文件不再自己写一遍 id 校验。
      if (!pendingTailToolUsesAreAnswerable(messages)) return false;
      // 复用 governor 的**同一份**判据与**同一份**计数器，不另写「还剩几次」的第二套算术。
      if (!extensionAllowed({
        extensionCount: governorState.extensionCount,
        maxExtensions: reflectionMaxExtensions,
        effectiveMaxRounds: governorState.effectiveMaxRounds,
        maxRoundsCap: reflectionMaxRoundsCap,
      })) return false;
      if (!guardExtensionBudgetAllows()) return false;
      const fromMaxRounds = governorState.effectiveMaxRounds;
      // 配额先记账再落地：`applyGovernorExtension` 里有 await（落账本），若那一步抛错，
      // 「已经领过配额」这个事实不该被抹掉（否则重跑又会领一份）。
      governorState.guardExtensionUsed = true;
      await applyGovernorExtension(guardDecision.message, runLoopState.rounds, "guard-extend");
      guardMetrics.guard_extensions = (guardMetrics.guard_extensions ?? 0) + 1;
      emitEvent({
        type: "final_guard_extend",
        round: runLoopState.rounds,
        from_max_rounds: fromMaxRounds,
        to_max_rounds: governorState.effectiveMaxRounds,
        guard_extension: true,
      });
      // 配额**消费即入账**：这里的 `refreshRunState` 把旗标追成事件行（`quota-consumed`）；
      // 跨 resume 的主证据还是 `applyGovernorExtension` 刚落的 `…:control:guard-extend` 账本行
      // ——issue #1234（D5b）：若只靠一份可陈旧的存档，「补跑 → 崩 → resume」会让新进程读到
      // `guardExtensionUsed:false` 再领一份（无界成本）；resume 侧按「账本有那条行 OR 事件有那一行」
      // 判据（见 `quota-ledger.js` 与 `run-state-events.js`）。issue #1261（2-d）：快照腿已删，
      // 事件写走 `persist("appendEvent", ...)` —— 与 `appendRound` 同一条重试链，重试耗尽即抛
      // `persistence_failed`（**会**致命），所以这里不再另套一层落盘失败的 try/catch 壳。
      await refreshRunState();
      return true;
    };

    /** issue #435 + #436：**交付物补齐轮**（唯一实现，与上面的 guard 补跑桥共用落地动作）。
     *
     * 病灶：机器判据在停机格只做到「不许盖 `verified` 章」（`termination.js` 的 accept 分支把
     * `verification` 压成 `unverified / deliverables_failed`），却**不影响控制流**——
     * `deliverablesAllPassed` 从前在 orchestrator 里一个读者都没有。于是宿主声明的「什么算交付
     * 完成」只能记账，不能要东西：#435 先接上了 `judge_done` 那条**最省钱**的停机路径，本闭包
     * （#436）再把**预算类停机**接上——那两类停机恰恰是「算出来了但没时间写」最常撞上的两格。
     *
     * 为什么这是**行为变更**（对声明了 `deliverables` 的宿主是 breaking）：从前这些格子必然终局，
     * 现在可能多跑一轮。闸门由三个条件共同把住，缺一个就逐字回到今天：
     *   1. 停机原因 ∈ `{judge_done}` ∪ `FINAL_GUARD_EXTENDABLE_REASONS`（= `max_rounds_cap` /
     *      `continuation_exhausted`）。`stall` **不在**这个并集里 ⇒ 如实收尾、不硬扩（stall 的
     *      定义就是连续无进展，给它轮次是纯烧钱；那条由 `test/loop-guard-extend.test.js` 钉着）。
     *      这两个面共用**同一个闭包**，不存在第二套 nudge；
     *   2. guard 本轮裁决是 `accept`（`skip` / `error` 那两格的语义是「没人验收」，不该向模型要东西；
     *      而且机器证据只在这一格被带出来——见 `callFinalGuard` 的 accept 分支）；
     *   3. 判据**有失败**（`deliverablesAllPassed === false`）——未声明判据时这一位恒为 `true`
     *      ⇒ 健康的 run 一个字都不会多说。
     * 再加三道既有的成本闸，一个都不新造：一次性配额（与补跑桥**共用** `guardExtensionUsed`，
     * 所以一个 run 最多领一次「额外一轮」）、`extensionAllowed`（governor 的扩轮判据与计数器）、
     * `guardExtensionBudgetAllows`（上下文/聚合输出两份预算事实）。
     *
     * @param {string} reason 停机原因
     * @param {{action?:string, deliverablesAllPassed?:boolean, deliverablesFailed?:number,
     *   deliverablesFailures?:{name:string, detail?:any}[]}} guardDecision `callFinalGuard` 的返回
     * @returns {Promise<boolean>} true = 已注入补齐指令并回到主循环
     */
    const deliverableGapAfterStop = async (reason, guardDecision) => {
      // ① 停机面：`judge_done`（#435）与预算类停机（#436）共用同一段落地动作。写成**两个判据**
      //    而不是往 `FINAL_GUARD_EXTENDABLE_REASONS` 里塞 `judge_done`：那个集合的语义是「预算类
      //    停机里哪些可以借中途扩轮再跑一次」，`judge_done` 不是预算类停机，混进去会让
      //    `extendAfterGuard` 也开始对 `judge_done` 生效（那是另一张单的事）。
      if (reason !== "judge_done" && !FINAL_GUARD_EXTENDABLE_REASONS.has(reason)) return false;
      // ② `skip` / `error` 两格的语义是「没人验收」，不该向模型要东西（#435 的既有边界）。
      if (guardDecision?.action !== "accept") return false;
      // ③ **机器证据**：本轮核验真的有失败才补。这一位是「判据全过」与「判据没过」的唯一分界，
      //    未声明判据时它恒为 `true` ⇒ 健康的 run 一个字都不会多说（#436 的第一格）。
      if (guardDecision.deliverablesAllPassed !== false) return false;
      // ④ 一次性配额：与补跑桥共用同一份**落盘**的旗标（`guardExtensionUsed`），不是第二个计数器。
      if (governorState.guardExtensionUsed === true) return false;
      if (!pendingTailToolUsesAreAnswerable(messages)) return false;
      if (!extensionAllowed({
        extensionCount: governorState.extensionCount,
        maxExtensions: reflectionMaxExtensions,
        effectiveMaxRounds: governorState.effectiveMaxRounds,
        maxRoundsCap: reflectionMaxRoundsCap,
      })) return false;
      if (!guardExtensionBudgetAllows()) return false;
      const failures = Array.isArray(guardDecision.deliverablesFailures)
        ? guardDecision.deliverablesFailures
        : [];
      // 控制消息只说**机器判据说的话**（判据名 + 它自己给的 detail）：引擎不解释判据语义，
      // 也不替模型猜该补什么。没有明细时退化成一句可读的事实，而不是静默什么都不说。
      const listed = failures
        .map((failure) => {
          const name = typeof failure?.name === "string" && failure.name !== "" ? failure.name : "<未命名判据>";
          return typeof failure?.detail === "string" && failure.detail !== ""
            ? `- ${name}：${failure.detail}`
            : `- ${name}：未通过`;
        })
        .join("\n");
      // 触发面不同、指令面**同一句**：无论哪一类停机把模型叫回来，第一件事都是「落盘优先」。
      // 为什么是引擎说而不是提示词说（#436 正文的口径）：提示词管不到「根本没得到收尾那一轮」的
      // run——它们连「把答案说一遍」都没做——所以「先写文件」必须由引擎写进控制文本，而不是靠
      // 系统提示词里一句泛泛的「确保产物可判定」。
      const failedCount = Number.isSafeInteger(guardDecision.deliverablesFailed)
        ? guardDecision.deliverablesFailed
        : failures.length;
      const lead = controlStrings.deliverableBackfillLead(reason);
      const text = controlStrings.deliverableBackfill({ lead, failedCount, listed });
      const fromMaxRounds = governorState.effectiveMaxRounds;
      // 配额先记账再落地（与补跑桥同一条纪律：落地里有 await，抛错也不该抹掉「已领过」）。
      governorState.guardExtensionUsed = true;
      await applyGovernorExtension(text, runLoopState.rounds, "deliverables-gap");
      // 计数键**只在真的发生过时才出现**（与 `deliverables_machine_only` 同一条加法纪律：
      // 没走这条路的 run，`verification.metrics` 的键集合与今天逐字一致）。
      guardMetrics.deliverable_gap_rounds = (guardMetrics.deliverable_gap_rounds ?? 0) + 1;
      emitEvent({
        type: "final_guard_extend",
        round: runLoopState.rounds,
        from_max_rounds: fromMaxRounds,
        to_max_rounds: governorState.effectiveMaxRounds,
        // 复用同一个事件名（它就是「引擎又给了一轮」这件事），但把触发面标清楚：
        // 不是 guard 判 revise，而是机器判据说交付物没交付。
        guard_extension: false,
        reason: "deliverables_failed",
        deliverables_failed: failures.length,
        // #436：同一段落地动作现在服务两类停机面，宿主必须能区分「这一轮是为哪个停机给的」
        // （两者的终局 reason 不同）。只在真的发生过补齐轮时才发这个事件 ⇒ 纯加法。
        stop_reason: reason,
      });
      // issue #1261（2-d）：与 guard 补跑那一路同一个口径——事件写失败重试耗尽会抛
      // `persistence_failed`（不再有快照兜底、也不再吞错）。
      await refreshRunState();
      return true;
    };

  try {
    await refreshRunState();
    // resume 后注入旗标按本次 run 重置；后续 TTL 折叠/低预算会重新注入请求视图，
    // 无需把 run-state 写入持久 transcript。
    runLoopState.ttlInjectArmed = false;
    runLoopState.ttlInjectConsumed = false;
    runLoopState.lowBudgetInjectFired = false;
    throwIfAborted(signal);
    // 工单 261021（第三刀）：resume 补跑段新产生的**引擎控制正文**（方向提示 / 达成 advisory）在此
    // 暂存，由下面那条 `…:resume` 行带走（它是该轮的折叠载体）。工具结果不走这里。
    const resumeEngineText = [];
    await journalResumeUnledgeredToolResults();
    // issue #421：中段悬空的桩先于补跑工具入账；每张桩按账本首片锚点接回所属消息。
    await journalResumeMidSequenceToolResults();
    if (runLoopState.resumePendingTools.length > 0) {
      const resumedToolResults = [];
      // 工单 261021（第三刀）：**补跑跑出来的工具结果也逐条入账**，用 `partOf` 接回崩溃轮里
      // 已落盘的那条聚合消息（`ctx.resumeToolResultRowKey`，从账本里读）。于是：
      //   · 「崩溃在轮中途 ⇒ 已产出的工具输出必须还在」由账本中已有的 assistant/tool_result 行保证；
      //   · 下一次恢复折出来的 `flatMap(record.messages)` 仍是**一条**含全部结果的 user 消息，
      //     `validateMessages` 的严格配对不会报重复 id（旧写法靠 `…:resume` 行重抄整条聚合消息，
      //     逐条入账后就会把已完成的那个结果存两遍）。
      // issue #430：锚点同样**只在首片落定一次**，不随分片推进（分片行的 key 不是合法的 `partOf`
      // 寻址目标，链到上一片会让第三片起新起一条消息）。
      const journaledResumedResults = new Set();
      let resumedResultRowKey = runLoopState.resumeToolResultRowKey;
      const journalResumedToolResults = async () => {
        for (const toolResult of resumedToolResults) {
          if (journaledResumedResults.has(toolResult)) continue;
          journaledResumedResults.add(toolResult);
          const persistedRowKey = await appendMessageRowToTranscript(
            { role: "user", content: [toolResult] },
            runLoopState.rounds,
            {
              origin: "tool",
              ...(resumedResultRowKey === undefined ? {} : { partOf: resumedResultRowKey }),
            },
          );
          if (resumedResultRowKey === undefined && persistedRowKey !== undefined) {
            resumedResultRowKey = persistedRowKey;
          }
        }
      };
      for (const [index, resumePendingTool] of runLoopState.resumePendingTools.entries()) {
        const resumedToolUse = { ...resumePendingTool };
        delete resumedToolUse.replay;
        // 续跑复放的调用沿用账本 tool_use 上的 key；旧账本缺少该字段时才现场补一个。
        const resumedToolCallKey = ensureToolCallKeyOnBlock(
          resumedToolUse,
          claimToolCallKey(resumedToolUse, crashSitePendingKey(resumedToolUse)),
        );
        emitEvent({ type: "tool_use", round: runLoopState.rounds, toolUse: cloneState(resumedToolUse) });
        if (replayPolicy === "per-tool-declaration" && replayForToolUse(resumePendingTool) !== "safe") {
          const existingToolResult = messages
            .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
            .find((block) => (
              block?.type === "tool_result"
              && block.tool_use_id === resumePendingTool.id
            ));
          const partialOutput = [
            archivedOutputs.find((output) => output.toolUseId === resumePendingTool.id)?.content,
            existingToolResult?.content,
          ]
            .filter((content, outputIndex, outputs) => (
              typeof content === "string"
              && content.length > 0
              && outputs.indexOf(content) === outputIndex
            ))
            .join("\n\n");
          // 中断重放的事实同样只由构造器产生（工单 §5）：`is_error` 在顶层（wire 字段），
          // `executionStatus: "interrupted"` 只进 `erix.*`（T2 停写后顶层不再有旧同名键）；
          // **不写 `erix.round` 也不写 `erix.durationMs`**——本次重放没跑过，耗时是未知而不是 0。
          const toolResult = buildToolResultFact({
            toolUseId: resumePendingTool.id,
            content: executedToolIds.has(resumePendingTool.id)
              ? "The previous execution DID run, but its result was never recorded. "
                + "Do not blindly re-issue it: inspect the current state first."
              : "The previous execution was interrupted before it could run. "
                + "It was not replayed; re-issue it yourself if you still need it."
              + (typeof partialOutput === "string" && partialOutput.length > 0
                ? `\n\nPreviously captured partial output:\n${partialOutput}`
                : ""),
            isError: true,
            engine: {
              toolCallKey: resumedToolCallKey,
              executionStatus: "interrupted",
            },
          });
          if (existingToolResult) {
            existingToolResult.content = toolResult.content;
            existingToolResult.is_error = true;
            // 就地改写也只能写引擎命名空间（工单 261014 T2 §2.3）：顶层那个旧名已退役。
            // 升级前的块可能带着一个**过期**的顶层 `executionStatus`（旧 attempt 的状态），
            // 而本块现在说的是「没跑完」这件新事实，所以下面整块换 `erix` 时顺手把它扫掉，
            // 不给读路径留两份互相矛盾的事实（投影已改成 `erix` 优先，不扫也只是冗余）。
            delete existingToolResult.executionStatus;
            // 同一条理由适用于**旧 attempt 的成败与耗时**（PR #288 审阅实证）：本块的 `erix` 已换成
            // 「没跑完」，而 `judge.js:128` / `l0.js:50,68` 的读路径是 `erix.success ?? block.success`。
            // 引擎口径下「中断」不带 `success`（成败未知），所以新 `erix` 里没有这个字段——缺字段就会
            // **回退到升级前那块上过期的一次成败**，judge 于是把一次没跑完的调用算成成功。
            // 删掉它，让「未知」真的是未知（而不是回退出一个 `true`）。
            delete existingToolResult.success;
            // 耗时同理：本 attempt 没有耗时这件事实（`erix.durationMs` 刻意不写），留着旧值只是
            // 一句迟早会被某个新读路径捡走的废话（今天投影只读 `erix.durationMs`，所以它是惰性的）。
            delete existingToolResult.duration;
            // **不扫**顶层 `erixRound`：它是升级前记录的**创建轮**，`readRoundMarker` 在 `erix.round`
            // 缺席时正是回退到它算年龄的；扫掉 = 这条记录永不参与 TTL 折叠（静默退化）。
            // 也**不扫**宿主摊平键：那是宿主自己的数据，不承载引擎事实，清扫不由引擎代行。
            // 那个块现在代表的是「没跑完」这件新事实，不是丢失那次 attempt 的已完成结果：
            // 整块 `erix` 换成本次重放的事实（沿用同一个身份键，丢掉属于旧 attempt 的耗时与轮号）。
            existingToolResult.erix = {
              ...(typeof resumedToolCallKey === "string" && resumedToolCallKey !== ""
                ? { toolCallKey: resumedToolCallKey }
                : {}),
              executionStatus: "interrupted",
            };
          }
          resumedToolResults.push(toolResult);
          emitEvent({
            type: "tool_replay_decision_required",
            runId,
            ...(parentRunId === undefined ? {} : { parentRunId }),
            round: runLoopState.rounds,
            toolUseId: resumePendingTool.id,
            toolName: resumePendingTool.name,
            replay: "unsafe",
            requiresHostDecision: true,
            partialOutputAvailable: partialOutput.length > 0,
          });
          emitEvent({ type: "tool_result", round: runLoopState.rounds, toolResult: cloneState(toolResult) });
          await journalResumedToolResults();
          continue;
        }
        await executeToolWithIntercept(
          resumedToolUse,
          runLoopState.rounds,
          resumedToolResults,
        );
        await journalResumedToolResults();
      }
      appendToolResultsToTranscript(resumedToolResults, runLoopState.rounds);
      // resume 路径也 flush 方向提示（与主循环一致，限 2 条；独立 user text 消息）
      // ⚠ **必须在下面那条 `…:resume` 行落盘之前 flush**：提示正文是靠 `messages.slice(runLoopState
      // .resumeTranscriptStart)` 被那一行带走的；挪到落盘之后就落不进任何记录（档案 0 条）。
      // 反向证与「档案恰有一条」的断言在 `test/loop-persist-engine-text.test.js`（#326 续·方向提示）。
      if (pendingDirectionHints.length > 0) {
        const hints = pendingDirectionHints.length > 2
          ? [...pendingDirectionHints.slice(0, 2), "（另有多次方向提示已合并）"]
          : [...pendingDirectionHints];
        const hintMessage = {
          role: "user",
          meta: { source: "judge-control" },
          content: hints.map((text) => ({ type: "text", text })),
        };
        messages.push(hintMessage);
        resumeEngineText.push(hintMessage);
        if (runLoopState.rounds !== undefined) messageRounds.set(hintMessage, runLoopState.rounds);
        pendingDirectionHints.length = 0;
      }
      // resume 路径同样投达成 advisory（与主循环同一个单槽策略，issue #322）
      const resumeAdvisoryMessage = flushJudgeDoneAdvisory(runLoopState.rounds);
      if (resumeAdvisoryMessage !== undefined) resumeEngineText.push(resumeAdvisoryMessage);
      runLoopState.resumePendingTools = [];
    }
    if (runLoopState.resumeTranscriptStart !== undefined) {
      // 锚点之后新产生的**引擎控制正文**（方向提示 / 达成 advisory）。**工具结果不在这里**——
      // 它们已按「一条消息一成型就落盘」逐条入账（上面那段 `journalResumedToolResults`），
      // 在这里重抄就是同一份正文存两遍（第三次刀要销掉的正是这种双喂）。
      await persist("appendRound", runId, {
        round: runLoopState.rounds,
        roundKey: `${String(runId)}:round:${String(runLoopState.rounds)}`,
        // 引擎命名空间：宿主可能已用默认键 `${runId}:round:N` 写入自己的行（追问/历史种子），
        // 同键会被 appendRound 去重 → 续接轮（含补跑工具结果）落盘被静默丢弃，
        // transcript 只剩宿主那条近空行（issue #32 #8）。`:resume` 幂等，重启重跑不重复写。
        dedupKey: `${String(runId)}:engine:round:${String(runLoopState.rounds)}:resume`,
        messages: cloneState(resumeEngineText),
        // issue #1266（D2）：这里原先条件写本轮归档输出（旧键已删）。通道已删——
        // 超限输出的全文不再落盘，续跑也从这里不回填（见 resume-manager）。
        ts: new Date().toISOString(),
      });
      runLoopState.resumeTranscriptStart = undefined;
    }
    // ── issue #1237（crash2）：「结果全落、轮记录未写」崩溃轮的孤儿载体补写 ──────────────
    // 崩溃形状（store 审计第四轮实验的 crash2）：引擎逐条入账正文行（`kind:"message"`，带
    // `round`+`seq`），轮收尾才写轮载体；最后一条正文落盘后、轮记录落盘前被杀 ⇒ 该轮只剩
    // 正文行、没有载体行，`foldMessageRows` 的「无载体：正文行原样留着」口径把一条逻辑消息
    // （`partOf` 分片）永久留在物理分片态：`load()` 从此返回两条相邻的 `user[tool_result]`，
    // 每一次读都过不了消息合法性校验，没有任何自愈路径。对照 crash1（结果有洞）：有桩可补，
    // 补跑收口写 `…:resume` 载体 ⇒ 合法；crash2「没有桩要补」⇒ 上面那条锚点支路整个不进 ⇒
    // 载体永远缺。引擎自己的上下文不受影响（本次续跑在内存里把分片并回去了），坏的是**档案**。
    // 为什么写在这里而不是 `resume-manager.js` 的恢复支路：
    //   · 恢复支路的既定纪律是「`restoreResume` 只读账本，写一律在本文件」（#421/#730 先例，
    //     见上面 `resumeMidSequenceToolResults` 那段注释）：那里没有 persist 通道，为这一条补写
    //     开写权限比补丁本身更贵；且 crash2 根本没有「恢复支路」（无现场可派生），要在那里做就得
    //     新造一支只为了写行；
    //   · 必须排在上面那条 `:resume` 写入**之后**：crash1 族（有桩要补）的崩溃轮刚被那条行收口，
    //     在 `isRoundCarrier` 口径下不再是孤儿 ⇒ 自然跳过；反过来若空载体抢先把同一个去重键占了，
    //     真 `:resume` 行会被去重吞掉——那条行带的是方向提示/达成 advisory 的正文，落不进任何
    //     记录就是静默丢档案（#326 反向证，`test/loop-persist-engine-text.test.js`）。
    // 判据复用折叠侧的**同一对**谓词（`isFoldableMessageRow`/`isRoundCarrier`，#729 同源纪律）；
    // 重扫原始行而不是复用 `restoreResume` 的视图：本轮刚写的 `:resume` 行因此看得见「已修」，
    // 多孤儿账本（升级前留下的好几轮分片态）随续跑逐次收敛，不需要跨函数多传状态。
    // 幂等：dedupKey 固定 `…:engine:round:<n>:resume`（空正文 ⇒ 同键同 payload，重启重跑幂等
    // 跳过）；只在圈的第一段跑（此刻本轮正文尚未开始落盘，不会把「正在进行的那一轮」误判成孤儿）。
    if (resume === true && store !== undefined && resumedLedgerRecords !== undefined
      && !resumeOrphanCarriersRepaired) {
      resumeOrphanCarriersRepaired = true;
      // `loadRawRows` 是 #714 的可选读口；缺席时退回 `load()` 的输出（宿主若自己折过，孤儿轮
      // 在其视图里要么已被吸走要么仍分片可见，两种都判得对）。
      const ledgerRows = typeof store.loadRawRows === "function"
        ? await store.loadRawRows(runId)
        : await store.load(runId);
      /** @type {Set<number>} 看得见正文行（可折分片）的轮 */
      const bodyRounds = new Set();
      /** @type {Set<number>} 已有载体行的轮（含本轮刚写的 `:resume`） */
      const carrierRounds = new Set();
      for (const row of Array.isArray(ledgerRows) ? ledgerRows : []) {
        if (!Number.isSafeInteger(row?.round)) continue;
        // `else if` 与 `foldMessageRows` 同口径：一行既像正文又像载体时，折叠侧只把它当正文。
        if (isFoldableMessageRow(row)) bodyRounds.add(row.round);
        else if (isRoundCarrier(row, row.round)) carrierRounds.add(row.round);
      }
      for (const orphanRound of [...bodyRounds].sort((left, right) => left - right)) {
        if (carrierRounds.has(orphanRound)) continue;
        await persist("appendRound", runId, {
          round: orphanRound,
          roundKey: `${String(runId)}:round:${String(orphanRound)}`,
          // 与上面那条引擎 `:resume` 同一个命名空间/同一个键形：载体形态的口径只有这一套
          // （`isRoundCarrier`），补写的行也必须落在这套口径认得的形状里。空 `messages`：正文
          // 由折叠从消息行吸进来，这里只补「该轮已收口」的那具载体。
          dedupKey: `${String(runId)}:engine:round:${String(orphanRound)}:resume`,
          messages: [],
          ts: new Date().toISOString(),
        });
      }
    }
    // ── issue #404（工单 BB「复活赛告示」）：恢复运行告诉模型「这是复活赛」────────────────
    // 位置：上下文重建完（`restoreResume`）、补跑结果接回之后、**宿主这次追问之前**，也就是
    // 第一次请求之前。为什么在 `appendResumeTailMessages()` 之前而不是之后：告示是「接下来这段上下文
    // 是什么」的前言，用户/宿主的真请求应该留在最后一条（模型对最后一条 user 的权重最高，且
    // 「最后一条 user 是宿主写的那句」是既有可观察形状）。
    // 三条硬约束的落点：
    //   · 只有真恢复才有：`resumeNotice` 只由 `restoreResume` 的 `resume: true` 账本分支赋值，
    //     首次运行拿到的是 `undefined` ⇒ 一个字节都不多（回归锚在 `test/loop-resume-notice.test.js`）；
    //   · 入账走**既有**的 `:control:` 行（`appendEngineMessagesToTranscript`），不是
    //     `kind:"message"` 消息行（后者会被 `foldMessageRows` 折回轮载体行、恢复时插到
    //     `tool_use` 之前把配对重新打散——#393 的结论）；
    //   · 注入前先结清尾部（#394 的共享实现）：到这里尾部通常已经由补跑结清，这一步是空操作；
    //     但「账本尾部就是一条悬空 `tool_use`」的格（无快照/升级前账本）靠它把消息序守住。
    if (resumeNotice !== undefined) {
      const notice = resumeNotice;
      resumeNotice = undefined;
      await answerPendingTailToolUses(notice.round, "resume-notice-tool-result");
      const noticeMessage = {
        role: "user",
        // issue #323 的 marker：引擎自写的控制文本，judge 不把它当成用户说的话自读回
        // （主模型仍可见——它就是要给主模型看的）。
        meta: { source: "judge-control" },
        content: [{ type: "text", text: notice.text }],
      };
      messages.push(noticeMessage);
      messageRounds.set(noticeMessage, notice.round);
      await appendEngineMessagesToTranscript(noticeMessage, notice.round, notice.slot);
    }
    appendResumeTailMessages();

    // 预算条件用 budgetRounds（本次 runToolLoop 的消耗），不是身份轮号 rounds：
    // resume 续接时 rounds 已到顶，用它当预算会导致续接轮一次进不了循环。
    while (budgetRounds < governorState.effectiveMaxRounds) {
    // PR #291 必修 1（issue #282 的漏网面 · 路径 A）：圈顶先查一次中止。**进圈条件**只看轮数、不看 signal，而圈底
    // （judge 的 nudge/continue、以及 persist + onRound + governor 收尾那一大段 await）里一个 abort
    // 检查都没有 ⇒ #282 只在 `action.kind === "stop"` 分支入口与最后一次 finish 前补的两处
    // `throwIfAborted`，管不到「judge 判 done:false → nudge → continue」这条路：宿主在 judge 已返回、
    // 终局未定的窗口里点停止，循环会**再多烧一次主模型调用**，最后由出圈的 cap 收尾伪装成轮数耗尽
    // 返回 max_rounds_cap，#180 的 {usage, rounds, partial:true} 载荷全丢。放在圈顶（而非圈底）的
    // 理由：本轮已经跑完的记录照旧落库（#283 β 的口径是「不追溯补写」，不是「该写的也不写」），
    // 只是不再为它发起下一轮请求。它同时覆盖 nudge / extend / decideRoundAction 三条 continue 路径；
    // 无 abort 时 throwIfAborted 是空操作，end_turn / judge_done / stall / no_tool / max_rounds_cap
    // 在无中止时的返回形态一个字节都不动。
    throwIfAborted(signal);
    // 轮预算在进入本轮时自增（与既有 `round` 语义对齐：budgetRounds === 本轮序号），
    // 这样预算提示 / 剩余轮数在工具执行期读到的就是正确值
    budgetRounds += 1;
    const round = runLoopState.rounds + 1;
    // issue #1091（M1）：**本轮声明集与当轮预算**在此解析重算一次。位置的两半都是判据：
    //   · 在 `compactBeforeRound` **之前** ⇒ 本轮折叠判据与 #930 超窗自恢复都走当轮预算；
    //   · 在 `callProvider` **之前** ⇒ `providerContext.tools` 这个 getter 递出去的是新声明集。
    refreshToolSurfaceForRound(round);
    runLoopState.toolExecutedThisRound = false;
    runLoopState.interceptJudgeDecision = undefined;
    runLoopState.roundStopReason = undefined;
    // issue #872：本轮注入观测格圈顶复位（与 `roundStopReason` 同族同点）——复位后若本轮
    // 注入决策没写它，`round_end` 就没有 `runStateInject` 键（缺席 = 没注入）。
    runLoopState.roundRunStateInject = undefined;
    let stallSuspicion = false;
    let stallSignature = null;
    let lastSignatureThisRound = null;
    emitEvent({ type: "round_start", round });
    // issue #438：本轮两个桶从零开始（放在 `compactBeforeRound` 之前——折叠摘要器的用量属于本轮）。
    roundUsage = { input_tokens: 0, output_tokens: 0 };
    roundSawUsage = false;
    roundEngineUsage = { input_tokens: 0, output_tokens: 0 };
    roundEngineCallCount = 0;
    const compactionStatsStart = compactionStats.length;
    const compaction = await compactBeforeRound(round);
    // issue #1308：**本轮每一次折叠**都要落盘。轮顶这一折与后面两处轮内压缩（超窗自恢复 /
    // max_tokens 续写）攢进同一份列表，轮末走**同一个写点**（九列折叠行 + 通道没接住时退回
    // 轮记录 `foldedFacts`），一折一行、不重复。`stat` 必须**当场**取：此刻 `at(-1)` 就是这次
    // 压缩自己那一行；轮末再取 `at(-1)` 会拿本轮最后一次压缩的行，九列行的 tokens 两列张冠李戴。
    /** @type {{outcome: any, stat: any}[]} */
    const foldOutcomes = compaction.folded
      ? [{ outcome: compaction, stat: compactionStats.at(-1) }]
      : [];
    let requestStateBlock = compaction.requestStateBlock;
    // ── issue #608：**显式劣化**的落地 ──────────────────────────────────────────────────────────
    // 折到这一步，工作集本身已经超过预算（`compactBeforeRound` 现算并已发过
    // `budget_below_working_set` 事件）⇒ 不再请求下一轮、不再折，**明确收尾**：
    //   ① 先跑一发强制收尾，让模型把手里的结论落成终稿（与 `max_rounds_cap` 同一条收尾路径）；
    //   ② 终局 reason 是本格自己的原因，`detail` 里带三个数（宿主不解析事件流也能读到）。
    // 不跑 finalGuard：本格没有可验收的「完成」，guard 一旦 accept 就会把 `verification` 盖成
    // `verified`（issue 正文硬禁），所以这条路径连 guard 都不进。
    if (compaction.budgetBelowWorkingSet !== undefined) {
      const {
        budgetTokens: belowBudgetTokens,
        workingSetTokens: belowWorkingSetTokens,
        suggestedBudgetTokens: belowSuggestedBudgetTokens,
        repeatStreak: belowRepeatStreak,
      } = compaction.budgetBelowWorkingSet;
      throwIfAborted(signal);
      await forceFinalAndJournal(BUDGET_BELOW_WORKING_SET_REASON);
      return finish(
        BUDGET_BELOW_WORKING_SET_REASON,
        `budgetTokens=${belowBudgetTokens}`
          + ` workingSetTokens=${belowWorkingSetTokens}`
          + ` suggestedBudgetTokens=${belowSuggestedBudgetTokens}`
          + ` repeatStreak=${belowRepeatStreak}`,
      );
    }
    // issue #1277（阶段 3-b，方案 C）：**开轮前物化宿主收件**（与宿主 steer 同构的宿主注入轮）。
    //   · 在崩溃现场结清（`restoreResume`，进圈前）之后、本轮 `callProvider` 之前 ⇒ 待办成为本轮的输入；
    //   · 在 `const roundStart = messages.length` 之前 ⇒ 这条宿主话术折进**本轮**账、不算本轮输出（同 steer）。
    // 无待办⇒no-op；已物化 extId 不再写（C1 恰一次）。fresh/resume 同走循环⇒C2。
    await materializePendingInputsIntoRound(round);
    // issue #753 C1：宿主 steer 的**消费点**（每轮至多一条）。位置的两半都是判据：
    //   · 圈顶 `throwIfAborted(signal)` **之后** ⇒ 已中止的 run 不再注入（中止优先，#282 口径）；
    //   · `const roundStart = messages.length` **之前** ⇒ 这条真用户轮不在 `messages.slice(roundStart)`
    //     那一段里，于是它**不是本轮的输出**：不进本轮的 L0 事实 / 轮摘要 / judge 时间线
    //     （`currentRoundMessages` 与 `buildTimeline(messages, roundStart)` 都从 roundStart 起算），
    //     而它自己那条 `seq` 消息行按 `round` 折进**本轮**的轮记录（= 宿主那句话落在下一轮的账里）。
    // 放在 `compactBeforeRound` **之后**：折叠决策看的是本轮开始前的工作集，「宿主递一句话」不该
    // 改写上一轮的折叠账；它到**下一次**折叠才可见。
    await injectHostSteerTurn(round);
    const roundStart = messages.length;
    // 工单 261021 写侧：轮末才入账的引擎控制文本（方向提示 / 达成 advisory）在此暂存，
    // 在本轮轮记录落盘**之后**写成 `…:control:` 行（不带 `seq`，折叠层原样透传）：
    // 它们的 `messages.push` 位置不动（模型下一轮照旧看得见），只是档案行改排在轮行后面，
    // 于是 `flatMap(record.messages)` 的序列与改造前（正文靠轮记录 `messages.slice(roundStart)`
    // 带走）逐字一致。写在前会让折叠后的顺序变成 [提示, assistant, tool_result]。
    const engineTextAfterRound = [];
    // issue #1029：**最后一轮不再撤工具面**。原做法（最后一个预算轮 `omitTools: true`）的
    // 代价是：模型仍想调工具、但请求里没有 tools 字段 ⇒ 它把调用写成文本（DSML 那族标记）
    // 落进 content，而 `hasFinalDraft()` 又把这段文本当终稿 ⇒ 标记直接成了交付报告。
    // 收尾本来就有专门的载体：强制收尾那一发是 `tools: []` + 「禁止调用任何工具」指令
    // （src/loop/termination.js 的 `forceFinalIfNeeded`），且不计入轮预算。
    // ⇒ 最后一轮保留工具面：调用走 `tool_calls` 被真正执行，收尾交给强制收尾那一发。
    // issue #930：一次有界自恢复。上游把上下文超窗回成 400（`context_window_exceeded`）时，
    // 强制一发有界压缩（**复用既有折叠入口的预算**，不发明目标）后重试一次。**只给一次**：第二次还超窗
    // （`contextWindowExceededRecoveries` 已达配额）就直接抛出，交给外层 catch 以 `failed` 收尾。
    const providerRequestArgs = {
      round,
      requestStateBlock,
    };
    let providerResult;
    try {
      providerResult = await callProvider(providerRequestArgs);
    } catch (error) {
      // issue #930 P1（copilot 两轮验收）：配额**不能只看局部计数器**——它是 run 循环里的变量，
      // resume 之后从 0 重来，同一个 run 就能再领一次自恢复。
      // 配额判据**两条腿**，任一为真即算用完：
      //   ① 一次性配额旗标（`contextWindowRecoveryUsed`）——跨 resume 的取值由 resume 侧按
      //      「快照 OR 账本」装配（issue #1234，见 `quota-ledger.js` / `resume-manager.js`）；
      //      本进程内领用后它立即为 true，同一进程里的第二次超窗靠它直接拦下；
      //   ② 内存 `compactionStats` 里那条 `trigger` 记录 —— 同一进程内的第二道兜底（旗标被
      //      旁路时仍拦得住）。跨 resume 的账本证据不在这里读：`compactionStats` 是从快照
      //      恢复的 32 条滚动窗口，#1234 之前正是这个「看起来有兜底、其实两个读者同源」的
      //      形状漏了配额——真账本扫描在 resume-manager 里做。
      const recoveredPerLedger = compactionStats.some(
        (stat) => stat?.trigger === CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER,
      );
      if (error?.code !== "context_window_exceeded"
        || governorState.contextWindowRecoveryUsed === true
        || recoveredPerLedger
        || contextWindowExceededRecoveries >= CONTEXT_WINDOW_EXCEEDED_RECOVERY_ATTEMPTS
        // 没装配折叠策略（`compactionContext?.strategy` 空）时无折可压，#898 也不允许退回机械摘要
        // ⇒ 不自恢复，直接抛出。
        || !compactionContext?.strategy) {
        throw error;
      }
      contextWindowExceededRecoveries += 1;
      // 落盘配额（跨 resume 不重置的主判据）。
      governorState.contextWindowRecoveryUsed = true;
      // issue #1234（D5b）：**领用的账本证据必须先于压缩落盘**。`refreshRunState`（事件行那一腿）
      // 要到轮末才有一次，而 exp4 复现的真实窗口正是「已领用、折叠进行中」——那段时间里
      // `compactionStats` 的 `trigger` 行还不存在（要等折叠完成、且轮记录落盘才进得了账本），
      // 只读事件行的 resume 会把配额再领一次。（issue #1261 起事件写失败重试耗尽是致命的
      // `persistence_failed`，所以这里不靠「反正轮末会写」——领用当场落账是唯一正确顺序。）
      // dedupKey = 轮号 + payload 指纹 ⇒ 崩溃重放幂等；落账失败按普通 append 纪律重试后抛
      // 持久化失败——宁可 run 以 `persistence_failed` 收场，也不让成本闸静默重置。
      await appendEngineFactToTranscript(round, CONTEXT_WINDOW_RECOVERY_LEDGER_SLOT, {
        [CONTEXT_WINDOW_RECOVERY_LEDGER_FIELD]: { used: true },
      });
      // 强制一发压缩——**复用既有折叠入口**：不传任何预算覆盖，让它按 run 作用域 `budgetTokens`
      // 自己折。`trigger` 只是账本留痕（静默自愈不允许）。（旧写法这里传一个「窗口 × 0.7」的
      // `targetBudgetTokens`，已删：没有实测依据，还可能比刚被上游拒掉的预算更大 ⇒ 压了等于没压。）
      // **P4：必须拿压缩返回的那份 `requestStateBlock` 重建请求**。正常路径本来就用 `compactBeforeRound`
      // 的返回值（见上方 `let requestStateBlock = compaction.requestStateBlock`）；自恢复分支过去把它
      // 丢了、拿旧 `providerRequestArgs` 重试 ⇒ 压缩后的正文配**压缩前**的 run-state 块（自相矛盾）。
      // 这里复用**同一份** args 对象（正常路径装配的那一份），只把 `requestStateBlock` 换成压缩返回的。
      const recovery = await compactBeforeRound(round, { trigger: CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER });
      requestStateBlock = recovery.requestStateBlock;
      providerRequestArgs.requestStateBlock = requestStateBlock;
      // issue #1308：这一折以前只更新内存里的 `requestStateBlock`，账本里查不到 ⇒ 续跑与审计
      // 看不见它。现在只**登记**给轮末那同一个写点（不另造格式、不在这里抢写）。
      if (recovery.folded) foldOutcomes.push({ outcome: recovery, stat: compactionStats.at(-1) });
      // 重试恰好一次。若重试又抛超窗，下一圈不会进这里（配额已用），直接冒泡到外层 catch。
      providerResult = await callProvider(providerRequestArgs);
    }
    let response = providerResult.response;
    let content = blocksFor(response?.content);

    // issue #1192 评审：`roundAssistantMessage` 是「本轮当前那条 assistant 消息」的引用。续写循环里
    // 若发现尾部已经不是 assistant（`compactBeforeRound` 把 `messages` 整体替换过），那一发会**另建
    // 并 push 一条**新的（见下面的续写分支）——丢弃分支必须弹**那一条**，否则悬空 `tool_use` 留在
    // 内存历史里，下一轮 `invalid_messages`，事件/账本与内存也不一致。
    const assistantMessage = { role: "assistant", content };
    messages.push(assistantMessage);
    messageRounds.set(assistantMessage, round);
    let roundAssistantMessage = assistantMessage;
    // 工单 261021 写侧：正文的入账点在下面「本轮正文定型之后」（L1 标记剥离 / 续写合并都已完成，
    // 但仍在工具执行**之前**）——append-only 行没有更新，写早了就把处理前的正文当成档案正文。
    addUsage(response, providerResult.estimatedTokens);
    if (!providerResult.usageEmitted && response?.usage !== undefined) {
      emitEvent({ type: "usage", round, usage: response.usage });
    }
    runLoopState.roundStopReason = response?.stopReason;

    let tokenContinuationCount = 0;
    // issue #1192：**纯文本截断才续写**。响应里已经带了 `tool_use`（参数 JSON 被 `max_tokens` 切半）
    // 时，续写请求的尾部就是 `assistant[tool_calls]` 后面没有 `tool` 消息——上游直接 400
    // `An assistant message with 'tool_calls' must be followed by tool messages ...`，整个 run 打死。
    // 所以这一格不进续写循环，交给循环后的「这一轮作废」处理（见下方 `maxTokensToolUseDropped`）。
    while (response?.stopReason === "max_tokens"
      && !hasToolUse(content)
      && tokenContinuationCount < continuationLimit) {
      // reasoning 模型单次响应常因推理过长触发 max_tokens 截断；
      // 若 messages 已超预算，先压缩再补全，避免截断循环耗尽预算（Issue #11）
      if (budgetTokens !== undefined
        && (
          estimateMessageTokens(messages) > budgetTokens
          || isApiInputOverBudget(runLoopState.latestApiInputTokens, budgetTokens)
        )) {
        // issue #588：**尾部是未完成的续写回合时，这一发不压**。此前这一格以 `invalid_messages`
        // 打死整个 run，而且抛点在**本地**（那一发续写请求根本没发出去）：`compactBeforeRound` 里
        // `roundNumbersForMessages` → `groupIntoRounds` → `validateMessages`，以及三个内置策略各自的
        // `groupIntoRounds`，都按严格配对校验，而续写轮的尾部正是「`assistant[tool_use]` 还没有
        // `tool_result`」——续写**正在进行**，那条结果这一轮还没到。
        //
        // 为什么不走 #393/#394 的「先结清」：那条 `tool_use` 不是「永远不会执行」——续写完成后它
        // 照常执行（下面的 `stopReason:"tool_use"` 分支），补一条「This tool call was never
        // executed」是**假事实**；而且结清会把「截断的 assistant」与「续写内容」隔开（续写只能落进
        // 一条新的 assistant 消息），同一轮还会出现两个指向同一 id 的 `tool_result`。同一个判断见
        // #548 对 run-state 追加的处置（同一条路线、同一个形状、同样选「跳过而不是说谎」）。
        //
        // 也不放宽校验（`groupIntoRounds` 的严格配对是别人依赖的不变量）：形状**合法**（引擎自己以
        // `allowPendingToolUse: true` 发这条请求），只是**不可折叠**——折掉一个没跑完的回合会把半截
        // 工具调用写成摘要，那是另一种谎。
        //
        // 所以处置是**推迟**：本轮不压、续写继续；续写若以 `tool_use` 收尾，工具结果落盘后主循环
        // 开圈那次 `compactBeforeRound` 面对的就是合法历史。代价最多是
        // 这一发请求按本地估算略超预算——真实窗口不受影响（预算推导已扣掉 `maxOutputTokens`）。
        // 推迟动作必须**可见**：走既有观察者通道，事件类型 `compaction_deferred`（纯加法）。
        if (pendingTailToolUses(messages).length > 0) {
          emitEvent({
            type: "compaction_deferred",
            ...(runId === undefined ? {} : { runId }),
            ...(parentRunId === undefined ? {} : { parentRunId }),
            round,
            reason: "pending_tool_use",
            detail: "compaction was deferred: the request tail is an assistant tool_use without its"
              + " tool_result (a max_tokens continuation still in flight). Folding an unfinished"
              + " round would either summarize a partial tool call or break the tool_use/tool_result"
              + " pairing; the next round's compaction sees the completed round.",
          });
        } else {
          const continuationCompaction = await compactBeforeRound(round);
          requestStateBlock = continuationCompaction.requestStateBlock;
          // issue #1308：续写前的这一折同样只改内存 ⇒ 登记给轮末同一个写点。
          if (continuationCompaction.folded) {
            foldOutcomes.push({ outcome: continuationCompaction, stat: compactionStats.at(-1) });
          }
        }
      }
      tokenContinuationCount += 1;
      providerResult = await callProvider({
        allowPendingToolUse: true,
        round,
        requestStateBlock,
      });
      response = providerResult.response;
      const continuation = blocksFor(response?.content);
      const assistant = messages.at(-1);
      if (assistant?.role === "assistant") {
        assistant.content = appendAssistantContent(assistant.content, continuation);
        content = appendAssistantContent(content, continuation);
      } else {
        content = appendAssistantContent(content, continuation);
        // 压缩替换过 `messages` ⇒ 尾部不再是本轮那条 assistant，只能另起一条；同步更新「本轮当前
        // assistant」引用：丢弃分支要弹的是它（外层 `assistantMessage` 已被压缩换掉，身份比较必然失败）。
        const continuationAssistantMessage = { role: "assistant", content };
        messages.push(continuationAssistantMessage);
        messageRounds.set(continuationAssistantMessage, round);
        roundAssistantMessage = continuationAssistantMessage;
      }
      addUsage(response, providerResult.estimatedTokens);
      if (!providerResult.usageEmitted && response?.usage !== undefined) {
        emitEvent({ type: "usage", round, usage: response.usage });
      }
      runLoopState.roundStopReason = response?.stopReason;
    }
    // ── issue #1192：`max_tokens` 截断且响应里已带 `tool_use` ⇒ **这一轮作废** ──────────────────
    // 拍板口径（真机长任务暴露的 400）：**不抢救**、**不合成 `tool_result`**、**不保留半截
    // `tool_calls`**：整条 assistant 消息从 `messages` 弹出（`messageRounds` 里的伴随条目一并清）、
    // **不写它的消息行**（账本里不留这条 ⇒ resume 重建出来的历史与内存一致），只告诉模型
    // 「为什么失败 + 下次怎么做」（走既有的 `nudge` 通道，不手写裸 user 消息）。
    //
    // 为什么整条丢而不是只剥 `tool_use`：被截断的那份参数 JSON 已经作废，剩下的半截正文也是
    // 「一气写完」被切断的一截——留着它只会让模型以为那一半已经交差了。
    const droppedToolUses = response?.stopReason === "max_tokens"
      ? blocksFor(content)
        .filter((block) => block?.type === "tool_use")
        .map((block) => {
          // `toolCallKey` 只取**流式已绑**的那一个（`tool-fact.js` 的 `peek` 口径，不分配）：
          // 宿主流式阶段已经为它建了 `tool_call` 卡片，这条事实事件是它收口那张卡片的唯一凭据。
          const key = toolCallKeys.peek(block);
          return {
            ...(typeof block?.id === "string" && block.id !== "" ? { id: block.id } : {}),
            ...(typeof block?.name === "string" && block.name !== "" ? { name: block.name } : {}),
            ...(key === undefined ? {} : { toolCallKey: key }),
          };
        })
      : [];
    const maxTokensToolUseDropped = droppedToolUses.length > 0;
    // 跨轮连续计数：本轮丢弃 +1，**下一轮正常就清零**（不是轮内那个 `tokenContinuationCount`）。
    if (maxTokensToolUseDropped) runLoopState.maxTokensToolUseStreak += 1;
    else runLoopState.maxTokensToolUseStreak = 0;
    if (maxTokensToolUseDropped) {
      // 弹的是「本轮当前 assistant」——可能是续写循环里新建的那一条：只有它恰在 `messages` 末尾
      // 才 pop；若它已不在 `messages` 里（被压缩替换掉了），只删 `messageRounds` 里的伴随条目，
      // 别误弹别人的消息。
      if (messages.at(-1) === roundAssistantMessage) {
        messages.pop();
      }
      messageRounds.delete(roundAssistantMessage);
      content = [];
      emitEvent({
        type: "max_tokens_tool_use_dropped",
        ...(runId === undefined ? {} : { runId }),
        ...(parentRunId === undefined ? {} : { parentRunId }),
        round,
        ...(effectiveMaxTokens === undefined ? {} : { maxTokens: effectiveMaxTokens }),
        droppedToolCalls: droppedToolUses,
      });
    }
    const continuationExhausted = (response?.stopReason === "max_tokens"
      && tokenContinuationCount >= continuationLimit)
      || runLoopState.maxTokensToolUseStreak >= continuationLimit;
    lastAssistantContent = content;
    const responseText = textFromBlocks(content);
    // OpenAI 规范：finish_reason=stop 是模型自然停止的唯一标识。
    // 但社区实测存在 stop 但 content 带 tool_calls 的边界（非标准）——双保险：stop && 无 tool_use
    // 才算真正说完（tool_calls 轮即使报 stop 也是要调工具，不该 judge/wrapup）
    const isEndTurn = runLoopState.roundStopReason === "end_turn" && !hasToolUse(content);
    const wrapupJson = wrapupEnabled && isEndTurn
      ? tryParseWrapupJson(responseText)
      : null;
    const parsedSummary = parseL1Summary(responseText);
    runLoopState.declaredFindings = wrapupJson?.findings;
    // issue #386：自报对象与 `declaredFindings` 同源同刻（`null` 就是不写该键）。
    selfReport = wrapupJson ?? undefined;
    let roundSummary = wrapupJson === null
      ? parsedSummary.summary
      : wrapupJson.summary;
    content = content.map((block) => (
      block?.type === "text"
        ? { ...block, text: parseL1Summary(block.text).text }
        : block
    ));
    const assistant = messages.at(-1);
    // 作废轮（#1192）已经把那条 assistant 弹出了：这里**不许**再去改 `messages.at(-1)` 的正文，
    // 否则改的是上一轮的 assistant（或别的角色），把别人的正文抹掉。
    if (!maxTokensToolUseDropped && assistant?.role === "assistant") assistant.content = content;
    // 工单 261021 写侧·写入点 1：**本轮 assistant 正文一成型就入账**（此刻 L1 标记已剥离、续写已
    // 合并，而工具还没执行 ⇒ 「工具执行期崩溃 ⇒ 本轮 assistant 正文全丢」那个窗口关掉了）。
    // 先把本轮 tool_use 的 `toolCallKey` 按工具循环里同一口径认领好（`claimToolCallKey` 自带
    // `peek`、重复认领幂等），否则账本里的 tool_use 块会少了改造前就有的 `erix.toolCallKey`。
    for (const block of content) {
      if (block?.type !== "tool_use") continue;
      const claimedKey = acceptedToolCallKey(block, toolResultsById.get(block.id));
      if (claimedKey !== null) ensureToolCallKeyOnBlock(block, claimedKey);
    }
    // 作废轮（#1192）不写消息行：那条 assistant 已经从 `messages` 弹出，账本里也不该留它。
    if (!maxTokensToolUseDropped) {
      await appendMessageRowToTranscript(
        assistant?.role === "assistant" ? assistant : { role: "assistant", content },
        round,
        { origin: "model" },
      );
    }
    runLoopState.finalText = textFromBlocks(content);
    if (wrapupJson !== null) {
      runLoopState.finalText = wrapupJson.output || wrapupJson.summary;
    }

    if (hasToolUse(content)) {
      runLoopState.hadToolUse = true;
      governorState.noToolStreak = 0;
    }

    // issue #1299（返工）：**带 `tool_use` 的轮一律进派发**。判据只看正文，不看 `stopReason`：
    // 上一版补的是 `stopReason === "stop" && hasToolUse(content)`，但那是条**死分支**——内建
    // OpenAI 适配器把 `finish_reason: "stop"` 映成 `end_turn`（`src/messages/openai-normalization.js`
    // 的 `normalizeOpenAIStopReason`，`src/providers/openai.js` 与 `src/messages/canonical.js` 都走它），
    // 于是 `stopReason === "stop"` 永不出现，真机可达的形状是 **`end_turn` + `tool_use`**，
    // 它仍然不进派发、仍以悬空 `tool_use` 收尾。代码自己的意图早已写在 `isEndTurn` 那两条
    // 注释里：「tool_calls 轮即使报 stop 也是要调工具」。
    //
    // 保留 `stopReason === "tool_use"` 那一支（**只扩不缩**）：上游报了 `tool_use` 却没带任何
    // `tool_use` 块那一副退化形状，修前是进派发块的，本刀不顺手改它。
    //
    // 不会被 #1192 绕过：`max_tokens` + `tool_use` 那一格在**上方**就已整轮作废
    //（`maxTokensToolUseDropped` 把 `content` 清成 `[]` 并弹出那条 assistant），走到这一刻
    // `hasToolUse(content)` 已是 `false` ⇒ 那一轮照旧走下面的 `nudge`（整轮作废 + nudge 优先于
    // 派发，`test/loop-forced-final-pending-tool-use.test.js` 钉着）。
    // `end_turn` 且**无** `tool_use` 的普通结清路径逐字不变：`isEndTurn`（上方）依旧为真，
    // wrapup 归一化 / judge / 结清那几处的 `!hasToolUse(content)` 一字未动。
    if (response?.stopReason === "tool_use" || hasToolUse(content)) {
      const toolResults = [];
      // 工单 261021 写侧：本轮 `tool_result` 聚合消息的首片行 key（后续结果靠 `partOf` 接回同一条）。
      let toolResultRowKey = undefined;
      const journaledToolResults = new Set();
      const journalToolResult = async (toolResult, roundNumber) => {
        if (journaledToolResults.has(toolResult)) return;
        journaledToolResults.add(toolResult);
        if (!persistenceRequired) return;
        let persistedRowKey;
        let ledgerError;
        try {
          persistedRowKey = await appendMessageRowToTranscript(
            { role: "user", content: [toolResult] },
            roundNumber,
            {
              origin: "tool",
              ...(toolResultRowKey === undefined ? {} : { partOf: toolResultRowKey }),
            },
          );
        } catch (error) {
          ledgerError = error;
        }
        if (persistedRowKey === undefined) {
          try {
            const recovered = await appendUnledgeredToolResultRecoveryRow(toolResult, roundNumber);
            if (!recovered) {
              throw new Error("tool_result could not be written to the message ledger or recovery rows");
            }
          } catch (recoveryError) {
            if (ledgerError !== undefined) {
              throw new AggregateError(
                [ledgerError, recoveryError],
                "tool_result could not be persisted in either ledger channel",
              );
            }
            throw recoveryError;
          }
          return;
        }
        if (toolResultRowKey === undefined) toolResultRowKey = persistedRowKey;
      };
      toolExecutorContext.journalToolResult = journalToolResult;
      for (const block of content) {
        if (block?.type !== "tool_use") continue;
        // 复放判定**先于**身份键认领（工单 261014 T1-fix 第 1、2 项）：本轮要走复放的话，
        // 这次调用的身份就是那条已记录结果里的身份，而不是现分配的一个新值。
        const recordedToolResult = toolResultsById.get(block.id);
        const acceptedKey = acceptedToolCallKey(block, recordedToolResult);
        // 调用被接受时认领身份键（就地挂到块上：assistant.content 与 RoundRecord.response.content
        // 是同一引用，所以持久化块、事事件克隆、投影拿到的都是同一个值）。`acceptedKey === null`
        // 是「复放升级前的旧记录」：两端一致地缺失，所以下面既不认领也不删块上已有的值。
        if (acceptedKey !== null) ensureToolCallKeyOnBlock(block, acceptedKey);
        emitEvent({ type: "tool_use", round, toolUse: cloneState(block) });
        // issue #608：run-state 的 `last=` 游标。**每个 `tool_use` 块都记**（含下面命中复放缓存那一支）：
        // 模型看到的是「我刚调了什么」，与这次调用是否命中复放缓存无关。摘要器与 TTL 占位符 / 折叠
        // 清单同源（`summarizeToolCall`）；同一入参重调 ⇒ `streak` 长上去（`last=… ×3`），不静默覆盖。
        const nextLastToolCall = advanceLastToolCall(
          runLoopState.lastToolCall,
          summarizeToolCall(block.name, block.input),
        );
        if (nextLastToolCall !== undefined) runLoopState.lastToolCall = nextLastToolCall;

        const signature = `${block.name}${JSON.stringify(block.input)}`;
        const stalled = stallMode === "consecutive"
          ? recentSignatures.length >= stallWindow
            && recentSignatures.slice(-stallWindow).every((recent) => recent === signature)
          : recentSignatures.length >= stallWindow
            && recentSignatures.includes(signature);
        if (stallWindow > 0 && stalled) {
          stallSuspicion = true;
          stallSignature = signature;
          recentSignatures.length = 0;
        }
        lastSignatureThisRound = signature;
        if (stallWindow > 0) {
          recentSignatures.push(signature);
          if (recentSignatures.length > stallWindow) recentSignatures.shift();
        }

        const toolResult = executedToolIds.has(block.id) && recordedToolResult !== undefined
          ? cloneState(recordedToolResult)
          : await executeToolWithIntercept(
            block,
            round,
            toolResults,
          );
          if (!toolResults.includes(toolResult)) toolResults.push(toolResult);
          if (!journaledToolResults.has(toolResult)) {
            // 工单 261021 写侧：**工具结果一产生就写**——这是全循环里唯一有外部副作用的边界，
            // 改造前它与同轮其余结果挤在同一条 user 消息里、等轮末才落盘。
            // 去重口径不能拄 `toolResults.includes(...)`：执行器自己也会把结果 push 进 `toolResults`，
            // 那个判据在正常路径下恒为真 ⇒ 一个结果都不会入账 ⇒ 按身份集合自己记。
            // 执行器已先写结果行；这里只覆盖没有经过执行器写点的结果来源。
            await journalToolResult(toolResult, round);
          }
        emitEvent({ type: "tool_result", round, toolResult: cloneState(toolResult) });
      }
      if (toolResults.length > 0) {
        const toolResultMessage = { role: "user", content: toolResults };
        messages.push(toolResultMessage);
        messageRounds.set(toolResultMessage, round);
      }
      if (pendingDirectionHints.length > 0) {
        // 方向提示独立 user text 消息（模型可见，但不混入 tool_result 事实链——避免污染后续 judge 输入）
        // 限 2 条/轮防膨胀（同轮多个 off_track 合并）
        // ⚠ **必须在本轮的 `persist("appendRound", runId, record)` 之前 flush**：正文是靠轮记录的
        //   `messages: messages.slice(roundStart)`（`roundStart` = 圈顶的 `messages.length`）入账的；
        //   挪到落盘之后它就落不进任何记录（档案 0 条），而另开一条 `…:control:` 行则会把同一份正文
        //   存两遍并在 resume 重建时双喂。两侧都由 `test/loop-persist-engine-text.test.js`
        //   （#326 续·方向提示）钉住；本行上方与圈底的 `persist` 在同一次迭代里，不要拆散。
        const hints = pendingDirectionHints.length > 2
          ? [...pendingDirectionHints.slice(0, 2), "（另有多次方向提示已合并）"]
          : [...pendingDirectionHints];
        const hintMessage = {
          role: "user",
          meta: { source: "judge-control" },
          content: hints.map((text) => ({ type: "text", text })),
        };
        messages.push(hintMessage);
        messageRounds.set(hintMessage, round);
        pendingDirectionHints.length = 0;
        engineTextAfterRound.push({ message: hintMessage, slot: "direction-hint" });
      }
      // 达成 advisory 与方向提示同批发出，但走自己的单槽（issue #322）
      const advisoryMessageThisRound = flushJudgeDoneAdvisory(round);
      if (advisoryMessageThisRound !== undefined) {
        engineTextAfterRound.push({ message: advisoryMessageThisRound, slot: "judge-advisory" });
      }
    }
    // streak 只累积 stalled 命中；出现不同签名（模型转向）才清零
    if (stallSuspicion) {
      runLoopState.stallStreak += 1;
      runLoopState.lastStallSignature = stallSignature;
    } else if (runLoopState.lastStallSignature !== null && lastSignatureThisRound !== null
      && lastSignatureThisRound !== runLoopState.lastStallSignature) {
      // 本轮调用了与上次 stalled 不同的签名 → 模型转向，清零
      runLoopState.stallStreak = 0;
      runLoopState.lastStallSignature = null;
    }

    // issue #1299（返工）：与上面的派发判据**同一口径**（带 `tool_use` 就续轮，不看 `stopReason`）。
    let shouldContinue = response?.stopReason === "tool_use" || hasToolUse(content)
      || (wrapupJson !== null && wrapupJson.done === false);
    let normalizedWrapup = null;
    let completionSignalDetected = wrapupJson?.done === true
      || (wrapupJson === null && completionSignals.some(
      (completionSignal) => typeof completionSignal === "string"
        && runLoopState.finalText.includes(completionSignal),
      ));
    // LLM 归一化兑底：end_turn + 无工具 + 没解析出 JSON（含空文本/自然语言/杂讯）→
    // 调 judge 归一化为 {done,summary,output}，统一交给下游判定。
    // 触发条件刻意宽松：找不到 JSON 就该归一化（覆盖空文本/难任务放弃场景）。
    if (
      wrapupJson === null
      && response?.stopReason === "end_turn"
      && !hasToolUse(content)
      && runLoopState.wrapupNormalizationEnabled
    ) {
      try {
        // issue #406 B2-b：改调**同一个入口**（`normalizeWrapupText` → `normalizeModelJson`）。
        // 旧的内联请求（自带一份提示词、自己拼 taskBrief/轮数、自己解析、自己滤 findings）已删：
        // 两份提示词必然漂移，且那份没有闸门（summary/output 从不核验）、失败只有一句 `catch {}`。
        // `provider` 只做两件引擎侧的事：把 provider 的 Promise 挂上本 run 的 abort，并把这次
        // 引擎自发起的调用记进 engine 用量桶（issue #438）。请求体本身一个字都不改。
        const normalized = await normalizeWrapupText(responseText, {
          provider: {
            async chat(request) {
              const judgeResponse = await awaitWithAbort(wrapupEvaluator.chat(request));
              // issue #438：收尾归一化同样是引擎自发起的调用 ⇒ 只进 engine 桶。
              addUsage(judgeResponse, undefined, { trackLatest: false, account: "engine" });
              return judgeResponse;
            },
          },
          ...(signal === undefined ? {} : { signal }),
          ...(maxTokens === undefined ? {} : { maxTokens }),
          ...(temperature === undefined ? {} : { temperature }),
        });
        if (normalized.ok === true) {
          // 归一化只许“搬运”：`normalizeWrapupText` 的闸门已经按 agent 原文把非逐字的
          // finding 丢掉了（旧的内联 `filterFindingsBySource` 已删——同一件事只有一处实现）。
          const candidate = normalized.value;
          normalizedWrapup = candidate;
          if (candidate.summary !== "" || candidate.output !== "") {
            roundSummary = candidate.summary || candidate.output || roundSummary;
          }
          if (candidate.done === true) {
            shouldContinue = false;
            completionSignalDetected = true;
            if (candidate.output !== "" || candidate.summary !== "") {
              runLoopState.finalText = candidate.output || candidate.summary || runLoopState.finalText;
            }
          } else {
            shouldContinue = true;
          }
        } else {
          // 归一化失败：关闭开关，避免每轮都烧 token
          runLoopState.wrapupNormalizationEnabled = false;
        }
      } catch {
        // 归一化失败降级：走现有 noToolStreak/completion 兑底，不崩 loop
      }
    }
    // LLM 归一化路径也要把 findings 透给 guard——否则模型没用 JSON 信封时，
    // 归一化出来的声明会静默消失，guard 只能看到“没声明”
    if (normalizedWrapup?.findings !== undefined) {
      runLoopState.declaredFindings = normalizedWrapup.findings;
    }
    // issue #386：归一化产出的那一份才是「模型自报」的可读版本（LLM 归一化只许搬运，不改写），
    // 所以自报对象换成它；`findings` 仍以 `declaredFindings` 为准（上面那条 `if` 的语义没动）。
    if (normalizedWrapup !== null) selfReport = normalizedWrapup;
    // 失忆兑底：超过 5 轮后模型若输出欢迎语（误以为新会话），注入任务提醒并继续
    // （上下文折叠可能让模型丢失任务感；此处把主线拉回，避免空转）
    const memoryLossDetected = budgetRounds > 5
      && wrapupJson === null
      && !hasToolUse(content)
      && isLikelyWelcomeResponse(runLoopState.finalText);
    const noToolRound = !hasToolUse(content)
      && completionEnabled
      && !completionSignalDetected
      && runLoopState.hadToolUse;
    if (hasToolUse(content)) {
      governorState.noToolStreak = 0;
    } else if (noToolRound) {
      governorState.noToolStreak += 1;
    }

    // 身份轮号自增（非 resume 单段调用 budgetRounds 与 rounds 恒等；resume 后 rounds 领先）
    runLoopState.rounds = round;
    const currentRoundMessages = messages.slice(roundStart);
    // ── issue #473：「这段文本到底是不是被声明为交付物」的唯一口径 ─────────────────────────────
    // 一次算好、两处读：① 交给评审当**判据输入**（`buildJudgePrompt` 的 `facts`）；
    // ② 停门自己判 `judge_done`（`judgeDoneBlocker`）。两处读同一个对象，所以不可能出现
    // 「评审被告知这轮没有交付物、停门却当它有」这种自相矛盾。
    const roundFacts = {
      roundDeliverable: roundDeliverableFacts(currentRoundMessages, 0),
      roundStopReason: runLoopState.roundStopReason ?? "unknown",
    };
    const currentL0 = extractL0Facts(currentRoundMessages, {
      seenErrors: governorState.errorSeen,
    });
    const currentTimeline = buildTimeline(messages, roundStart, {
      writeToolNames: resolvedWriteToolNames,
      writeToolPathKeys: resolvedWriteToolPathKeys,
    });
    governorState.timeline.push({ round, ...currentTimeline });
    governorState.timeline = governorState.timeline.slice(-12);
    for (const call of currentTimeline.toolCalls) {
      if (resolvedWriteToolNames.has(call.name) && call.arg) {
        governorState.filesWritten.push({ path: call.arg, round });
        trimFilesWritten();
      }
    }
    // issue #388：写工具命中那一刻的**原始**路径台账。与上面那个循环并列而不合并：
    // `filesWritten` 的既有语义（`call.arg` 为真才记）一字不动，`fileWrites` 只多记一份原值。
    recordFileWrites(currentRoundMessages, round);
    const actionSignals = {
      round,
      // 治理层的 rounds 只用于推进速率估算（elapsedMs / rounds），跟预算同域：
      // resume 后 elapsedMs 是本次会话的，必须配本次会话的轮数（budgetRounds）
      rounds: budgetRounds,
      hasToolUse: hasToolUse(content),
      shouldContinue,
      noToolRound,
      noToolStreak: governorState.noToolStreak,
      maxNoToolRounds,
      errorRepeat: currentL0.errorRepeat,
      hasProgress: hasSuccessfulToolResult(currentRoundMessages),
      memoryLoss: memoryLossDetected,
      completionSignalDetected,
      continuationExhausted,
      stallSuspicion,
      stallStreak: runLoopState.stallStreak,
      wrapUpNudged: governorState.wrapUpNudged,
      nearLimit: budgetRounds >= Math.floor(governorState.effectiveMaxRounds * 0.8),
      extensionCount: governorState.extensionCount,
      maxExtensions: reflectionMaxExtensions,
      effectiveMaxRounds: governorState.effectiveMaxRounds,
      maxRoundsCap: reflectionMaxRoundsCap,
      extensionStep: reflectionExtensionStep,
      elapsedMs: elapsedMs(),
      remainingMs: remainingMs(),
    };
    let judgeDecision = runLoopState.interceptJudgeDecision;
    let judgeUsage;
    // ── issue #473：`judge_done` 的**前置判据**（工单 §2 那条判据链的落点）────────────────────
    // 它在评审**返回之后**才可能非空（见下面 `else` 分支里的赋值），这里只声明。
    //   · `judgeDoneBlocker` 拿的就是上面 `roundFacts.roundDeliverable`——与交给评审的那一份
    //     **同一个对象**（渲染器同一个 `deliverableKindOfBlock`），所以「评审看到的分类」与
    //     「停门用的分类」不可能分叉；
    //   · 命中时**不改写 judge 的评分模型/阈值**（工单明禁）：`done`/`confidence` 一字不动，
    //     只是不拿它当停机许可 ⇒ 降级成一次 nudge，让模型真的把交付正文写出来；
    //   · 配额见 `JUDGE_DONE_GAP_NUDGE_LIMIT`：用完就回到今天的行为（含 #467 的强制收尾，
    //     所以「终局正文不再为空」那条保证不被本单吃掉）。
    let judgeDoneGap = null;
    // end_turn 轮完整评估；工具中途审计的 nearLimit 扩轮决策已由拦截器回传。
    // issue #282（期望 2）：**中止已置位就跳过整次 judge 调用**——judge 是「终局前的增值调用」，用户已按下
    // 停止后再烧一次模型费用毫无收益（停止体感延迟从「一次 LLM 往返」降到「立即」）。跳过之后
    // 终局仍由下方 stop 分支的 aborted 收口（裁决表：docs/termination-decision-table.md）。
    if (runLoopState.roundJudgeEnabled && isEndTurn && !signal?.aborted) {
      try {
        const judged = await callRoundJudge(round, currentL0, { roundFacts });
        judgeDecision = judged.decision;
        judgeUsage = judged.usage;
        const judgeRaw = judged.raw;
        if (judgeDecision === null) {
          runLoopState.roundJudgeFailures += 1;
          if (runLoopState.roundJudgeFailures >= roundJudgeFailureLimit) runLoopState.roundJudgeEnabled = false;
          emitJudge({
            round,
            kind: "round",
            decision: null,
            action: "degraded",
            error: "parse",
            // parse 失败但 response.usage 已可取得（issue #33 评审修复）：
            // degraded 事件同样带 usage，judge.log 可对账这部分消耗。
            ...(judgeUsage ? { usage: judgeUsage } : {}),
            // 原文落盘（可审计性）：parse 失败时最需要看 judge 到底输出了什么
            ...(typeof judgeRaw === "string" && judgeRaw !== "" ? { raw: judgeRaw } : {}),
          });
        } else {
          runLoopState.roundJudgeFailures = 0;
          // issue #473：`done:true` 只在这一刻才成立，所以前置判据也只能在这一刻算。
          if (judgeDecision.done === true
            && judgeDecision.confidence >= JUDGE_DONE_CONFIDENCE_THRESHOLD
            && isEndTurn
            && governorState.judgeDoneGapNudges < JUDGE_DONE_GAP_NUDGE_LIMIT) {
            judgeDoneGap = judgeDoneBlocker({
              facts: roundFacts.roundDeliverable,
              selfReport,
            });
          }
          const extensionAction = judgeDecision.extend === true
            ? (judgeDecision.direction === "off_track" ? "extend+redirect" : "extend")
            : judgeDecision.extend === false
              ? "decline_extend"
              : undefined;
          emitJudge({
            round,
            kind: "round",
            decision: {
              done: judgeDecision.done,
              confidence: judgeDecision.confidence,
              reason: judgeDecision.reason,
              evidence: judgeDecision.evidence,
              direction: judgeDecision.direction,
              directionReason: judgeDecision.directionReason,
              ...(judgeDecision.extend === undefined ? {} : { extend: judgeDecision.extend }),
              ...(judgeDecision.extendReason === undefined
                ? {}
                : { extendReason: judgeDecision.extendReason }),
              ...(judgeDecision.plan === undefined ? {} : { plan: judgeDecision.plan }),
            },
            // issue #473：**停门与这条事件读同一个结论**。以前这条事件无条件写
            // `judge_done`，而真正的停机判据是下面那段；一旦停门开始看交付物分类，事件就会
            // 在「其实没停」的那一轮里说「停了」——可观测面说谎比没有观测更糟。
            action: judgeDoneGap !== null
              ? "nudge"
              : judgeDecision.done === true
                && judgeDecision.confidence >= JUDGE_DONE_CONFIDENCE_THRESHOLD
                ? "judge_done"
                : (extensionAction ?? (judgeDecision.done === false ? "nudge" : "continue")),
            ...(judgeUsage ? { usage: judgeUsage } : {}),
            ...(typeof judgeRaw === "string" && judgeRaw !== "" ? { raw: judgeRaw } : {}),
          });
        }
      } catch (error) {
        if (signal?.aborted) throwIfAborted(signal);
        runLoopState.roundJudgeFailures += 1;
        if (runLoopState.roundJudgeFailures >= roundJudgeFailureLimit) runLoopState.roundJudgeEnabled = false;
        emitJudge({
          round,
          kind: "round",
          decision: null,
          action: "degraded",
          error: error?.code === "judge_intercept_timeout" ? "timeout" : "error",
        });
      }
    }

    let action;
    if (maxTokensToolUseDropped) {
      // issue #1192：本轮作废的处置**优先于**其他裁决（judge / 治理层）——形状已经不合法，先把
      // 「为什么失败 + 下次怎么做」告诉模型。连续撞限（`continuationLimit`）⇒ 走既有
      // `continuation_exhausted` 终局（`termination.js#terminationReasonForAction` 见到
      // `continuationExhausted` 就返回它；`extendAfterGuard` / `deliverableGapAfterStop` 那两条桥照旧接通）。
      action = continuationExhausted
        ? { kind: "stop", value: "cap", truncated: true }
        : {
            kind: "nudge",
            reason: "maxTokensToolUse",
            text: controlStrings.maxTokensToolUseDropped({
              names: [...new Set(droppedToolUses
                .map((block) => block.name)
                .filter((name) => typeof name === "string" && name !== ""))].join(", "),
              count: droppedToolUses.length,
              ...(effectiveMaxTokens === undefined ? {} : { maxTokens: effectiveMaxTokens }),
            }),
            // 评审核实：不设它就会被 `decideRoundAction` 判成 `no_tool` / `end_turn` 提前停机
            // （`src/reflection/governor.js` 的 `noToolStreak` 那一支）。
            resetNoToolStreak: true,
            continue: true,
          };
    } else if (judgeDoneGap !== null) {
      // 配额在**落地那一刻**记账（与 guard 补跑桥同一条纪律）：万一下面抛错，「已经领过」这个
      // 事实不该被抹掉，否则重跑会再领一份。
      governorState.judgeDoneGapNudges += 1;
      action = {
        kind: "nudge",
        reason: "judge",
        text: controlStrings.judgeDoneGapNudge(judgeDoneGap.detail),
        continue: true,
      };
    } else if (judgeDecision?.done === true
      && judgeDecision.confidence >= JUDGE_DONE_CONFIDENCE_THRESHOLD
      && isEndTurn) {
      action = {
        kind: "stop",
        value: "judge_done",
        truncated: false,
      };
    } else if (actionSignals.nearLimit
      && typeof judgeDecision?.extend === "boolean") {
      action = decideWithEvaluation(actionSignals, judgeDecision);
    } else if (judgeDecision?.done === false) {
      const reason = judgeDecision.reason || "任务尚未完成";
      const evidence = judgeDecision.evidence || "评审未提供更多证据";
      const directionHint = judgeDecision.direction === "off_track"
        ? `\n方向提示：${judgeDecision.directionReason || "当前路线可能偏，可考虑换思路/方法"}（仅提示，可考虑替代路线）`
        : "";
      action = {
        kind: "nudge",
        reason: "judge",
        text: controlStrings.judgeOpinionNudge(reason, evidence, directionHint),
        continue: true,
      };
    } else {
      action = decideRoundAction(actionSignals);
    }
    if ((action.kind === "extend" || action.kind === "extend+redirect")
      && typeof onReflectionHook === "function") {
      await onReflectionHook({
        round,
        decision: judgeDecision,
        extendedTo: Math.min(
          governorState.effectiveMaxRounds + reflectionExtensionStep,
          reflectionMaxRoundsCap,
        ),
      });
    }
    addGovernorHistory(
      round,
      roundSummary,
      currentL0,
      new Date().toISOString(),
      wrapupJson,
      judgeDecision,
    );
    // issue #437 观测面（纯加法，不改任何行为）：把本轮主模型的输出量记进可事后查的逐轮账，
    // 并沿既有 `emitEvent` 通道发一条 `round_usage` 事件（不新开事件通道）。
    // **语义钉死**（写进 JSDoc 与判据）：
    //   · 本条 `outputTokens` = 本轮 `roundUsage.output_tokens` 的**整轮终值**——`roundUsage`
    //     在圈顶清零（见上方 `roundUsage = { input_tokens: 0, output_tokens: 0 }`），并在本轮每一次
    //     **成功的主模型响应**上累加（初次响应 + `max_tokens` 续写每一发），故续写天然并入同一条；
    //   · 被重试丢弃的 attempt 从不产出响应、从不调 `addUsage` ⇒ **不贡献** output（与轮记录
    //     `record.usage` 的 roundUsage 逐字同口径：被丢弃的那一发本来也不在 roundUsage 里）；
    //   · 「同一轮只有一条」用 merge-by-round 保证：同 `round` 号则更新最后一条（取整轮终值，
    //     不是增量），否则追加新条——因此重试/续写都**绝不重复占位**。
    // 窗口：只留最后 32 条（与 `compactionStats` 的 `COMPACTION_STATS_STATE_LIMIT` 同口径），超出丢最老。
    //
    // **事件与落盘的先后（copilot 复审提出，这里定论：留在原地不挪）**：`round_usage` 发在
    // `refreshRunState()` 落盘与轮记录 `appendRound` **之前** ⇒ 事件与账目**不保证原子**：
    //   ① 持久化失败或中途崩溃 ⇒ 宿主可能「已收到事件、账上还没这一条」；
    //   ② 崩溃后 resume 重放同一轮 ⇒ 同一 `round` 可能**再发一条**（重放那一轮确实又跑了一次）。
    // 为什么不挪到落盘之后：这是分工不是省事——事件是「这一轮**发生了**」的即时信号（宿主看进度用），
    // `deterministic.roundOutputTokens` 与轮记录 `usage` 才是「已落盘」的事实；挪过去等于让一次 I/O
    // 失败吃掉即时信号（模型确实产出了那么多 token，跟存档成不成功无关），还要在每轮多等一次写。
    // 本仓先例同样是「载荷先发、通道后写，分歧处留痕而不重排」（见下方 `appendFold` 与
    // `onFoldSummary` 的 `seq` 分歧注释）。⇒ 宿主读法：**以落盘账目为准，事件按 `round` 幂等去重**；
    // 这个边界同样写进两份 host-consumer-contract 的 `round_usage` 行。
    const ROUND_OUTPUT_TOKENS_WINDOW = 32;
    const roundOutputLedger = runLoopState.roundOutputTokens;
    // **没拿到 usage ⇒ 不写、不发**（`roundSawUsage`）：provider 不回报 usage 与「真的产出 0」
    // 在这条账上必须分得开，否则 run state 会声称「这些轮产出了 0 个 token」——那是假事实。
    if (roundSawUsage) {
      const roundOutputValue = Number.isFinite(roundUsage.output_tokens) ? roundUsage.output_tokens : 0;
      const lastRoundOutputEntry = roundOutputLedger.at(-1);
      if (lastRoundOutputEntry !== undefined && lastRoundOutputEntry.round === round) {
        lastRoundOutputEntry.outputTokens = roundOutputValue;
      } else {
        roundOutputLedger.push({ round, outputTokens: roundOutputValue });
        if (roundOutputLedger.length > ROUND_OUTPUT_TOKENS_WINDOW) {
          roundOutputLedger.splice(0, roundOutputLedger.length - ROUND_OUTPUT_TOKENS_WINDOW);
        }
      }
      emitEvent({
        type: "round_usage",
        round,
        outputTokens: roundOutputValue,
        ...(Number.isFinite(roundUsage.input_tokens) && roundUsage.input_tokens > 0
          ? { inputTokens: roundUsage.input_tokens }
          : {}),
      });
    }
    await refreshRunState();
    // issue #1261（store v2 阶段 2-d）：轮记录不再带 `runState` 副本，`runStateMeta` 体积观测也一起
    // 删（两者服务的都是快照通道：副本曾是无快照方法时的回退落盘面，`runStateMeta` 量的
    // 是那份快照的体积）。派生量由 `run-state-derived.js` 从账本重算，不可重算事实走事件通道。

    const record = {
      round,
      roundKey: `${String(runId)}:round:${String(round)}`,
      // 引擎命名空间（同 resume 预落盘，见上方注释）：宿主若已用默认键
      // `${runId}:round:N` 写了同行号的行，引擎本轮的完整记录不会被去重丢掉。
      dedupKey: `${String(runId)}:engine:round:${String(round)}`,
      // 工单 261021 写侧：轮记录不再写正文（`messages: messages.slice(roundStart)`）——正文已在
      // 成型的那一刻逐条入账（`appendMessageRowToTranscript`），这里只留元数据；读侧折叠层
      // （`src/store/message-rows.js`）把那些消息行折回本行，所以 `store.load()` 的形状不变。
      ts: new Date().toISOString(),
      response: {
        content,
        stopReason: response?.stopReason,
        ...(response?.usage === undefined ? {} : { usage: response.usage }),
      },
      // issue #438（新键，纯加法）：本轮**全部**响应的累计用量——逐轮账（预算/计费/「每轮输出多少」）
      // 读这个。上面 `response.usage` 仍是「最后一次响应的 usage」（历史形状，逐字不动：续写轮里
      // 它只有最后一发）。零值恒在（`{input_tokens:0, output_tokens:0}`），不是缺字段。
      usage: { ...roundUsage },
      // issue #1259（PR #1260 第二轮第 3 条，纯加法新键）：把内存态的 `roundSawUsage`（**任一**响应
      // 回报过 usage 就置真，`:3096`；轮首重置 `:5912`）落进轮记录。不落它，「较早响应回报 0 输出、
      // 末次响应没回报」那一形与「provider 从没回报 usage」在账本上**同形**，续跑重算只能给近似值。
      // 旧档没这个键 ⇒ 读侧照旧退化成「累计输出 > 0 || 末次响应带 usage」（不假装旧档能算准）。
      ...(roundSawUsage ? { usageReported: true } : {}),
      // 本轮**引擎自发起的调用**（round judge / 收尾归一化 / 折叠摘要）的用量。缺键 = 本轮没有
      // 这类调用；有键才写（同 `judge`/`compactionStats` 的缺省口径）。强制收尾发生在最后一条轮记录
      // 之后 ⇒ 它只出现在 run 级 `result.engineUsage` 里。
      ...(roundEngineCallCount === 0 ? {} : { engineUsage: { ...roundEngineUsage } }),
      // issue #1281（D8 剩余，停写）：轮记录不再写 `textPreview`。它是 `textFromBlocks(content)`
      // 的纯文本副本，而 `content` 本身已在 `response.content` 与 `messages` 通道里逐字入账 ⇒ 可
      // 从账本重算，不是独立事实。读侧对旧记录兼容：`bin/display/projection.js` 仍把旧行的
      // `textPreview` 当「无 `response` / 无 assistant 消息」时的最后一档兜底（新记录带 `response`，
      // 投影轮不到它）。契约见 `docs/host-consumer-contract*.md` 的 `textPreview`（已改「停写/仅旧」）。
      toolUses: content.filter((block) => block?.type === "tool_use").length,
      summary: roundSummary,
      // issue #1281（D8 剩余，停写）：轮记录不再写 `l0facts`。它是 `extractL0Facts(currentRoundMessages)`
      // 从本轮消息现算的派生物，可从 `messages` 通道重算 ⇒ 不是「不可重算事实」（无需按 #1257 搬
      // events）。续跑读侧本就有一条重算兜底（`resume-manager.js` 的 `record.l0facts ?? extractL0Facts(
      // record.messages, {seenErrors})`，是「无 l0facts 的远古记录」的既有路径）；停写后续跑恒走该路径，
      // 逐轮以共享 `errorSeen` 重放 ⇒ 与写入时同一口径。旧记录带 `l0facts` 时读侧照旧优先用它，不抛。
      ...(compactionStats.length > compactionStatsStart
        ? { compactionStats: cloneState(compactionStats.slice(compactionStatsStart)) }
        : {}),
      ...(judgeDecision === null || judgeDecision === undefined ? {} : {
        judge: {
          done: judgeDecision.done,
          confidence: judgeDecision.confidence,
          reason: judgeDecision.reason,
          evidence: judgeDecision.evidence,
          direction: judgeDecision.direction,
          directionReason: judgeDecision.directionReason,
          ...(judgeDecision.extend === undefined ? {} : { extend: judgeDecision.extend }),
          ...(judgeDecision.extendReason === undefined
            ? {}
            : { extendReason: judgeDecision.extendReason }),
          ...(judgeDecision.plan === undefined ? {} : { plan: judgeDecision.plan }),
        },
      }),
      ...(wrapupJson === null ? {} : { wrapup: wrapupJson }),
      // issue #1266（D2 / P9 拍板）：轮记录的全文归档通道已删——超限工具输出的全文
      // 不再保留（只留结果行里的桩 + 开头片段）。`archivedOutputs` 仍住在内存里，只给单轮
      // 聚合闸门算字节账，**不写进任何记录**，所以旧 transcript 里的全文键已无人读。
      // issue #785 P1 ②（新键，纯加法）：**实际写进请求体的** reasoning 相关值，由引擎自带 provider 在
      // 拼完 payload（含 GLM `none→low` 翻译与 extraBody 注入）之后交上来。`hostValue` 是宿主给的原值，
      // `sentValue` 是发出去的值——GLM 那一格两者**可以不同**（`none` vs `low`），谁都不是对方的替身。
      // **无相关键 ⇒ 整个键缺席**（不写空对象）；宿主自建 provider 交不出 ⇒ 同样缺席，读作「未观测」，
      // 不是「没发」（引擎看不见它的 wire body）。契约里 `Which RoundRecord fields a host may render` 有这格。
      ...(response?.sentRequestParams === undefined
        ? {}
        : { sentRequestParams: response.sentRequestParams }),
      // issue #1091（M4，纯加法）：**本轮声明集变了什么**（`added` = 进入声明集的工具名，含 `scene_tools`
      // 装载的 deferred 工具；`removed` = 这轮不再声明的）。只在真的变了时出现（没变 ⇒ 整个键缺席，
      // 没有 deferred 工具的 run 的轮记录逐字不变）。轮号就是 `record.round`，不另存。
      // 这是「装载状态可重建」的**事实来源**：折叠只删正文与折叠通道里的行，轮记录里的这个键跟着
      // 轮记录一起活着 ⇒ `rebuildLoadedToolNames(load())` 能把已装载集读回来（run-state 里那份只是快照）。
      ...(toolSurface.roundToolSurfaceDelta === undefined
        ? {}
        : { toolSurface: { ...toolSurface.roundToolSurfaceDelta } }),
    };
    // issue #460：`record` 的字面量推断里没有折叠字段（`folded`/`foldedPayload`/`foldedRoundRange`/
    // `navigationRecord` 本来就在 --checkJs 的名册里），用一个带显式类型的别名承载这些咨询性
    // 字段，顺带把这批已有类型错一并减掉（#214 棘轮只许降不许升）。
    /** @type {Record<string, any>} */
    const roundRecord = record;
    // issue #1308：逐折走这**一个**写点——轮顶那一折与轮内两折（超窗自恢复 / max_tokens 续写）
    // 都在 `foldOutcomes` 里，九列行格式、幂等与「通道没接住 ⇒ 退回轮记录」的退路完全共用。
    // issue #1308 返工：**一轮里多折时，轮记录上的折叠元数据必须满足读侧契约**。
    // 契约在 `src/store/folds.js#mergeSameRoundFacts` 的头注释里写死了（#326-C 钉的那一格）：
    // 同一轮上落到多条折 ⇒ 那份 `foldedFacts` 是**最后被赋值的那一条**，但区间取**并**，
    // `rounds` 是各折自己那一份之和。修前：`foldedRoundRange` / `foldedPayloadMeta` /
    // `navigationRecord` 在循环里被**后一折覆盖**，而 `attachFoldedFactsFallback` 的
    // `=== undefined` 守卫只留**第一折**的 facts ⇒ 同一轮里两折的元数据被写成两种相反的语义，
    // 且区间与读侧 `applyFoldRecordsToRoundRecords` 的 `contain` 那遍对不上（它的注释原文：
    // 「一轮里连折两次 ⇒ 写侧把两次的区间并成一条」）。
    // 现在四格各自按契约合，并且**复用既有那一份口径**（不另造第二套）：
    //   · `foldedRoundRange`：`mergeFoldedRoundRanges`（from 取小、to 取大，就是轮顶那两折用的同一个）；
    //   · 退路那份 `foldedFacts`：`mergeSameRoundFoldFacts`（就是读侧那个 `mergeSameRoundFacts`）；
    //   · `navigationRecord`：`mergeFoldNavigationRecords`（artifact 并集 + 同一份尺寸夹断，
    //     `fold-statistical` 重渲染多折摘要块用的就是它）；
    //   · `foldedPayloadMeta`：`mergeRoundFoldedPayloadMeta`（丢了多少是逐折累加的事实，
    //     后一折「没丢」不许抹掉前一折的留痕）。
    // 单折时四格都**逐字不变**（三个合并入口在只有一条时原样返回，区间合并也只有一条时直接返原值）。
    /** @type {{from?: number, to?: number}|undefined} 本轮各折区间的并 */
    let roundFoldedRangeUnion;
    /** @type {object[]} 已退回轮记录的折事实（折叠顺序），交给读侧那一份合并逻辑 */
    const roundFallbackFacts = [];
    /** @type {object[]} 本轮各折的导航记录（折叠顺序） */
    const roundNavigationRecords = [];
    /** @type {Record<string, any>[]} 本轮各折的归档夹断留痕（折叠顺序） */
    const roundPayloadMetas = [];
    for (const { outcome: compaction, stat: foldStat } of foldOutcomes) {
      roundRecord.folded = true;
      // issue #1281（D8 剩余，停写）：轮记录不再写 `foldedPayload`（被折原文的咨询性归档副本）。
      // 它是「账本已有行的逐字节复制」——被折轮次的正文早已作为消息行入 `messages` 通道（fold-archive.js
      // #460 头注释实测：归档字节 ≈ 那些行自身 messages 字节），`resume-manager` 从不回读这一份；
      // 需要原文时 `recall_read` 从完整账本逐字取回（见 `src/tools/recall.js` 口径）。策略/定稿处对
      // `result.foldedPayload`（全量内存量）的依赖（摘要 / navigationRecord / stub）不依赖轮记录这一份。
      // 夹断留痕 `foldedPayloadMeta`（§2.2 待定、有读者）照旧写；旧记录带 `foldedPayload` 时读侧照旧兼容。
      // issue #460：丢了多少要留痕，否则「归档被夹断」与「本来就没折过」在账本上同形。
      if (compaction.foldedPayloadMeta !== undefined) {
        // 多折：留痕按「逐折累加」合（只有一条时原样，单折形状逐字不变）。
        roundPayloadMetas.push(compaction.foldedPayloadMeta);
        roundRecord.foldedPayloadMeta = mergeRoundFoldedPayloadMeta(roundPayloadMetas);
      }
      if (compaction.foldedRoundRange !== undefined) {
        // 区间取并：与轮顶那两折（策略折 + 预算兼底折）用的同一个合并函数。
        roundFoldedRangeUnion = mergeFoldedRoundRanges(
          roundFoldedRangeUnion,
          compaction.foldedRoundRange,
        );
        roundRecord.foldedRoundRange = roundFoldedRangeUnion;
      }
      if (compaction.navigationRecord !== undefined) {
        roundNavigationRecords.push(compaction.navigationRecord);
        if (roundNavigationRecords.length === 1) {
          roundRecord.navigationRecord = compaction.navigationRecord;
        } else {
          // 多折 ⇒ artifact 取并。**顺序必须与读侧一致**：`mergedFoldSummaryContent`
          // （`src/compact/fold-statistical.js`）传入的是 `[...merged].reverse()`，而 `merged` 是
          // 「最新在最前」⇒ 读侧给的入参是**最旧在前**（折叠顺序）。`boundedNavigationRecord`
          // 按入参顺序保留前 10 项、超长从尾部剔 ⇒ 顺序反了会在截断时留下不同的产物。
          // 收集侧 `roundNavigationRecords` 本来就是折叠顺序（最旧在前）⇒ **不反转**。
          const navRange = mergeFoldedRoundRanges(roundFoldedRangeUnion, {
            from: compaction.navigationRecord?.roundFrom,
            to: compaction.navigationRecord?.roundTo,
          }) ?? { from: undefined, to: undefined };
          const mergedNavigation = mergeFoldNavigationRecords(
            roundNavigationRecords,
            navRange,
          );
          if (mergedNavigation !== undefined) roundRecord.navigationRecord = mergedNavigation;
        }
      }
      // issue #1284（阶段 3-d，设计稿 §2.2 停写清单最后一项）：轮记录**停写 `foldedFacts`**。
      // #470-A1 那份是「兼容期双写」，折叠事实从 #971 起就有独立通道（`store.appendFold`），
      // 双写的代价是把同一份替代物在轮记录里存一遍（而它带 4KB 夹断，不是小键）。
      // 从此【唯一事实源 = `folds` 通道】，模型可见的替代文本由读侧**从列里读**
      // （`src/compact/fold-text-compose.js`：旧行自带的 `text` 原样 / `description` 列，
      // 当年落过哨兵的旧机械行剥掉那一行；**不重算**——§10 P6 的现场拼已被 2026-12-30 裁决作废，见 #1289）。
      // 旧账本（停写之前落的）仍带 `record.foldedFacts` ⇒ 读侧全部保留只读兼容：
      //   · `mergeFoldRecords` / `foldRecordsFromRoundRecords`（合并读仍是「通道 ∪ 轮记录」）；
      //   · `pickCoveringFoldAlternative` 的 ② 那一路（续跑裁切替代物）；
      //   · `foldRowToRenderInput` 的 `summary`/`increment.text` 退路。
      // ⚠ 通道没接住时（无 `appendFold` / 写不成 / 缺切点）折叠事实**退回轮记录那一份**（见下面
      //   `attachFoldedFactsFallback`），同时 `notifyFoldsChannelAbsent()` / `…WriteFailed()` 保持
      //   可检测，不得静默。停写只发生在通道确实收下这一折的时候（评审 P1-2）。
      // 评审 P1-2（PR #1288）：**通道没接住这一折 ⇒ 轮记录那份恢复为持久退路**。
      // issue #1284 停写的全部前提是「`folds` 通道确实把这一折收下了」。下面三种情况它没接住：
      //   ① 宿主 store 没有 `appendFold`（erix-station 现状）；
      //   ② `appendFold` 这一次写不成（fail-closed / IO 失败）；
      //   ③ 这一折拿不到 `cut_round`（九列行缺切点会把整份折叠账本读废，宁可不写）。
      // 那时若只推内存账本，事实就只剩 `foldRecordLedger` 与**可选**钩子 `onFoldSummary`：宿主重启后
      // 读账本、以及续跑挑裁切替代物，都会看见「折叠发生过，却没有任何替代物」——事实静默消失。
      // 所以这三种情况把当年那份 `foldedFacts` 原样写回轮记录（读侧投影对已带这一格的行从不改写，
      // 与旧账本口径逐字同形）。正常路径（通道收下）仍然停写，一条都不多写。
      const attachFoldedFactsFallback = () => {
        if (compaction.foldedFacts === undefined) return;
        const target = /** @type {Record<string, any>} */ (record);
        // issue #1308 返工：这里不能再是「只留第一折」。本轮已退回的 facts 攢起来，每次重写
        // **按读侧契约合成的那一份**（后者赢 + 区间取并 + rounds 求和）。
        // 只攒「通道没接住」的那几折：通道收下的那一折事实已在 `folds` 通道里，再进轮记录会被
        // 合并读算成两折（去重按 `foldId`，合成体与通道行不同身份）。
        roundFallbackFacts.push(cloneState(compaction.foldedFacts));
        const mergedFacts = mergeSameRoundFoldFacts(roundFallbackFacts);
        if (mergedFacts !== undefined) {
          target[FOLDED_FACTS_RECORD_FIELD] = cloneState(mergedFacts);
        }
      };
      if (compaction.foldedFacts !== undefined) {
        // ADR-022 §1.3/§4：折叠升为**独立通道**；轮记录那份双写已于 issue #1284 停写。
        // 账本（`foldRecordLedger`）的来源是**通道返回的那一条**（带通道分配的 `seq`）；
        // 「通道接住了」= **可写且可读**：`appendFold` 与 `loadFolds` 都在。缺任何一端都享受轮记录
        // 那份持久退路，并发一次可检测的降级诊断（不静默）——评审二轮 P1：只有写端时折行写得进去，
        // 但续跑的合并读把通道当空 ⇒ 那份事实永远读不回来。
        if (typeof store?.appendFold === "function") {
          try {
            // 切片 2：持久化形状换成九列，边界仍给旧形状（由九列导出）。
            // cutRound = foldedRoundRange.to；cutMsgSeq 从 messageSeqByRound 取（拿不到就不传）
            // issue #1308：`foldStat` 由登记处当场取下（带着在 `foldOutcomes` 里），不在这里再
            // `at(-1)`——那一取会拿本轮**最后一次**压缩的行，轮内多折时 tokens 两列会张冠李戴。
            // copilot 复审 #993：**缺 `cut_round` 就不许写成九列行**。切点是局部日志的必需列，
            // 而 `foldRecordsToFacts` 拿不到 `to` 时，`foldRecordSegments` 会**整份账本放弃** ⇒
            // 一条缺切点的行会把整个折叠账本读废。这种情况下退回「只写轮记录」并留痕，不写坏行。
            if (!Number.isSafeInteger(compaction.foldedRoundRange?.to)) {
              // 不写坏行、也不中断本轮：事实仍进账本与轮记录，只是这次不走通道。
              foldRecordLedger.push({ ...cloneState(compaction.foldedFacts), createdAt: new Date().toISOString() });
              attachFoldedFactsFallback();   // 退路 ③：缺切点 ⇒ 事实留在轮记录
              notifyFoldsChannelWriteFailed(new Error(
                "appendFold skipped: this fold has no cut_round (foldedRoundRange.to 缺席) —— "
                  + "九列行必须有切点，否则 foldRecordSegments 会整份放弃",
              ));
            } else {
              const nineCol = toFoldRecord(compaction.foldedFacts, {
                ...(compaction.foldedRoundRange?.to !== undefined
                  ? { cutRound: compaction.foldedRoundRange.to } : {}),
                ...(compaction.foldedRoundRange?.to !== undefined
                  && runLoopState.messageSeqByRound.get(compaction.foldedRoundRange.to) !== undefined
                  ? { cutMsgSeq: runLoopState.messageSeqByRound.get(compaction.foldedRoundRange.to) } : {}),
                // `from_round` / `rounds`（261128-13）：切点单独表达不了「这一折吃了哪些轮」。
                ...(Number.isSafeInteger(compaction.foldedRoundRange?.from)
                  ? { fromRound: compaction.foldedRoundRange.from } : {}),
                ...(Number.isSafeInteger(compaction.foldedFacts?.rounds)
                  ? { rounds: compaction.foldedFacts.rounds } : {}),
                ...(foldStat?.tokensBefore !== undefined ? { tokensBefore: foldStat.tokensBefore } : {}),
                ...(foldStat?.tokensAfter !== undefined ? { tokensAfter: foldStat.tokensAfter } : {}),
                // `created_at` 是形状稿 §1.4 的 not null 列（copilot 复审 #993 ③）。信封时刻由**调用方**
                // 给（纯函数不读时钟）。
                createdAt: new Date().toISOString(),
                runId,
              });
              const persistedNineCol = await store.appendFold(runId, nineCol);
              // 账本仍给旧形状（引擎边界 = 旧形状，持久化 = 九列）。
              // seq 从通道返回的九列行取回（这是 appendFold 分配的那个）。
              const ledgerEntry = /** @type {Record<string, any>} */ (cloneState(compaction.foldedFacts));
              if (persistedNineCol?.seq !== undefined) ledgerEntry.seq = persistedNineCol.seq;
              // copilot 复审 #993 ②：**通道是 `seq` 的权威**（它按 `foldId` 分配），但轮记录与
              // `onFoldSummary` 的载荷在 `appendFold` **之前**就已经发出去了，拿到的是引擎分配器那个号。
              // 两个分配器播种口径相同（都从「通道 ∪ 轮记录」合并集播），所以正常路径恒相等；
              // 一旦不等，**不许静默**——把分歧报出来，让宿主/日志看得见。
              if (persistedNineCol?.seq !== undefined
                && compaction.foldedFacts?.seq !== undefined
                && persistedNineCol.seq !== compaction.foldedFacts.seq) {
                await reportHostPersistenceFailure({
                  // issue #1178(a)：`appendFold` 是 TranscriptStore 的方法（与其余账本写失败同口径）。
                  port: "transcript",
                  operation: "appendFold",
                  phase: "folds_seq_divergence",
                  error: new Error(
                    `folds.seq 分歧：通道分配 ${persistedNineCol.seq}，轮记录/载荷是 ${compaction.foldedFacts.seq}`
                      + `（foldId=${String(compaction.foldedFacts.foldId ?? "-")}）——两个分配器的播种口径不一致`,
                  ),
                });
              }
              ledgerEntry.createdAt = new Date().toISOString();
              foldRecordLedger.push(ledgerEntry);
              // 评审二轮 P1：**可写不等于通道接住了这一折**。只有 `appendFold`、没有 `loadFolds` 的
              // store（写端齐全、读端缺位）在续跑时会把通道当空（见上面合并读那一处 `channelRows`
              // 的取法）⇒ 折行写进去了却再也读不回来。这种 store 同样享受轮记录退路；合并读按
              // `foldId` 去重（通道行优先）⇒ 两处各存一份不会读成两折。
              if (typeof store?.loadFolds !== "function") {
                attachFoldedFactsFallback();
                notifyFoldsChannelAbsent("loadFolds");
              }
            }
          } catch (foldChannelError) {
            // PR #971 终验：`appendFold` 的 fail-closed（播种读不动轮记录 ⇒ 拒绝发出可能被占用的 seq）
            // 落到这里。**折叠本身不失败**——事实仍写轮记录，账本仍推进；只是这次不落通道，并留痕。
            foldRecordLedger.push({ ...cloneState(compaction.foldedFacts), createdAt: new Date().toISOString() });
            attachFoldedFactsFallback();   // 退路 ②：这次写不成 ⇒ 事实留在轮记录
            notifyFoldsChannelWriteFailed(foldChannelError);
          }
        } else {
          // issue #601：同一份事实进 run 作用域的折叠记录账本（与落盘同一条件 ⇒ 列表与账本同源）。
          foldRecordLedger.push({ ...cloneState(compaction.foldedFacts), createdAt: new Date().toISOString() });
          attachFoldedFactsFallback();   // 退路 ①：宿主没有 `appendFold` ⇒ 事实留在轮记录
          notifyFoldsChannelAbsent();
        }
      }
    }
    // issue #1281（D8 剩余）：`#460` 的「剥归档降级」路径已移除——轮记录不再写 `foldedPayload`
    // 归档副本，记录不会因归档撑爆而超宿主定界，旧路径的触发面（剥掉咨询性归档后重试）已不存在。
    // 正文入 `messages` 通道、夹断留痕入 `foldedPayloadMeta`，两者都不受这一改动影响。
    // 若轮记录因**其它**原因写不下，`persist` 自带退避重试；耗尽仍失败即抛（与其他账本写失败同口径）。
    await persist("appendRound", runId, record);
    // 工单 261021 写侧：正文的计数已跟着消息行走（`appendMessageRowToTranscript`），轮行只剩元数据。
    for (const entry of engineTextAfterRound) {
      await appendEngineMessagesToTranscript(entry.message, round, entry.slot);
    }
    if (onRound) {
      // issue #173 PR-B：onRound 是被 await 的钩子，同步 throw 与 rejected Promise 都在此吸收。
      // 轮次此刻已经落库，宿主回调失败不得改写 run 终局——记一笔后继续跑下一轮。
      try {
        await onRound(record);
      } catch (hostError) {
        reportObserverError(hostError, { channel: "onRound", round });
      }
    }

    executedToolIds.clear();
    toolResultsById.clear();
    runLoopState.toolExecutedThisRound = false;
    emitEvent({
      type: "round_end",
      round,
      finalText: runLoopState.finalText,
      stopReason: runLoopState.roundStopReason,
      usage: { ...runLoopState.usage },
      // issue #1261（评审二轮 finding 2，纯加法观测面）：**每轮**的预算账。
      // 存在的理由：`runStateInject` 受一次性旗标（`lowBudgetInjectFired` / `ttlInjectArmed`
      // 用完即熄）控制 ⇒ 一个 run 里通常只有一轮带 `remainingRounds`，轮记录又不再携带
      // `runState` 副本（快照通道已删），于是「同一 run 内剩余轮数逐轮递减」在修前**根本没有
      // 观测面**（实测：三轮 run 只有轮 1 有 `runStateInject`）。宿主排障「为什么这一轮就收尾了」
      // 只能看终局那一份，看不到过程。
      // 口径与主循环内 `isLowBudget` 的算法**逐字一致**：用本次调用的 `budgetRounds`，
      // 不用跨会话身份轮号 `runLoopState.rounds`（后者 resume 后继续累加，用它算会把
      // 「还剩几轮」算成负数并提前判定低预算）。`rounds` 仍一起给出，两个计数器的关系
      // 因此逐轮可见（非 resume 单段调用两者恒等；resume 后 `runRounds` 从 0 重算）。
      // #835 绊线：既有四键（round/finalText/stopReason/usage）一字未动，本键是追加。
      budget: {
        rounds: runLoopState.rounds,
        runRounds: budgetRounds,
        maxRounds: governorState.effectiveMaxRounds,
        remainingRounds: Math.max(0, governorState.effectiveMaxRounds - budgetRounds),
      },
      // issue #872（纯加法）：本轮**真的**发生了 run-state 注入才出现；缺席 = 没注入
      // （绝不写 `false`，与 #476 `finalTextFallback` / #862 `finalTextShape` 同口径）。
      // 四个既有键（round/finalText/stopReason/usage）一字未动（#835 绊线）。
      ...(runLoopState.roundRunStateInject === undefined
        ? {}
        : { runStateInject: { ...runLoopState.roundRunStateInject } }),
    });
    if (action.kind === "nudge") {
      const continuationMessage = {
        role: "user",
        meta: { source: "judge-control" },
        content: [{ type: "text", text: action.text }],
      };
      messages.push(continuationMessage);
      messageRounds.set(continuationMessage, round);
      // issue #326（B1）：本轮记录已在上面落盘，这条评审意见不会被任何后续轮记录覆盖，当场入账。
      await appendEngineMessagesToTranscript(continuationMessage, round, "judge-nudge");
      if (action.resetNoToolStreak) governorState.noToolStreak = 0;
      if (action.wrapUpNudged === true) governorState.wrapUpNudged = true;
      continue;
    }
    if (action.kind === "extend" || action.kind === "extend+redirect") {
      // issue #386 切片 3：这一段原先是**就地**写的，现在与 guard 补跑桥共用
      // `applyGovernorExtension` 那一个闭包（`Math.min(当前 + step, cap)` / `extensionCount += 1` /
      // `meta.source:"judge-control"` 的 user 消息 / 当场入账，逐字不变，槽位名仍是 `"extend"`）。
      // 唯一目的：让「第二份扩轮实现」没有存在的理由。
      await applyGovernorExtension(action.text, round, "extend");
      continue;
    }
    if (action.kind === "stop") {
      // issue #282（期望 1）：终局裁决处**统一收口**「aborted 永远优先于 judge / finalGuard」——原先 reason
      // 只由 action 推导、全程不看 signal ⇒ 用户在「judge 已返回、终局未定」的窗口里点停止，终态会被
      // 改写成 judge_done，中止语义（partial / usage / rounds）全丢。在这里抛 AbortError 交给外层 catch
      // → fail()：由它产出带 {usage, rounds, partial:true} 的 aborted 终局（#180 载荷语义不变）。
      throwIfAborted(signal);
      const reason = terminationReasonForAction(action, continuationExhausted);
      await forceFinalAndJournal(reason);
      if (
        typeof finalGuard === "function"
        && FINAL_GUARD_TERMINATION_REASONS.has(reason)
      ) {
        const guardDecision = await callFinalGuard(reason);
        if (guardDecision.action === "error") {
          return finish(reason);
        }
        if (guardDecision.action === "skip") {
          return finish(reason);
        }
        if (FINAL_GUARD_NON_CONTINUABLE_REASONS.has(reason)) {
          // issue #386 切片 3：预算类停机（`max_rounds_cap` / `continuation_exhausted`）+ guard 判
          // `revise` + 宿主 opt-in ⇒ 借中途扩轮那套机制补跑一次，然后回到主循环。
          // 任一条件不成立 ⇒ 下面这段与今天**逐字一致**（`unverified / non_continuable` +
          // `final_guard_unverified`）。`stall` 在 `extendAfterGuard` 里被显式拒绝。
          if (await extendAfterGuard(reason, guardDecision)) continue;
          // issue #436：预算类停机（`max_rounds_cap` / `continuation_exhausted`）上，机器判据说
          // 「交付物没交付」时也补一轮——与 #435 的 `judge_done` **同一个闭包、同一份配额**。
          // 触发面是机器证据（不是 guard 的 `revise`），所以它与上面那条 opt-in 桥互不顶替：
          // 桥管「guard 知道还差什么」，本闸门管「宿主声明的判据说没交付」。`stall` 在闭包里
          // 被 reason 闸挡掉（如实收尾，不硬扩）。
          if (await deliverableGapAfterStop(reason, guardDecision)) continue;
          guardMetrics.unverified += 1;
          verification = {
            status: "unverified",
            reason: "non_continuable",
            detail: reason,
          };
          emitEvent({
            type: "final_guard",
            round: runLoopState.rounds,
            action: "degraded",
            reason: "non_continuable",
          });
          return finish("final_guard_unverified");
        }
        if (guardDecision.action === "revise") {
          if (finalGuardRetries >= finalGuardRetryLimit) {
            guardMetrics.unverified += 1;
            verification = {
              status: "unverified",
              reason: "max_retries",
            };
            emitEvent({
              type: "final_guard",
              round: runLoopState.rounds,
              action: "degraded",
              reason: "max_retries",
            });
            return finish("final_guard_unverified");
          }
          finalGuardRetries += 1;
          // ── issue #394（兄弟洞）：这条续跑消息也是一个「往尾部注入 user 控制文本」的注入点 ────
          // 形状：`stopReason:"end_turn"` 但 content 带 `tool_use`（非标准边界，`isEndTurn` 那条
          // 注释点名的那个）⇒ 不进工具执行 ⇒ 尾部留一条悬空 `tool_use`，而 reason 落到 `end_turn`
          // ⇒ `forceFinalIfNeeded` 直接早退（不结清，也不报错），run 正常返回。于是**下一次**请求
          // （下面那条 `continue` 回到主循环）在 `src/loop/provider-runner.js#callProvider`
          // （`allowPendingToolUse:false`）以同一句 `invalid_messages` 崩。修法同源：注入之前先
          // 结清（共享实现），入账走 `:control:` 行。这是**行为变化**（多一条 `tool_result` +
          // 一条 `:control:` 行），契约与 CHANGELOG 已写。
          await answerPendingTailToolUses(round, "guard-revise-tool-result");
          const continuationMessage = {
            role: "user",
            // issue #323：finalGuard revise 的 message 是引擎注入的控制文本，打 marker 防 judge
            // 自读回（主模型仍可见）。
            meta: { source: "judge-control" },
            content: [{ type: "text", text: guardDecision.message }],
          };
          messages.push(continuationMessage);
          messageRounds.set(continuationMessage, round);
          // issue #326（B1）：finalGuard revise 的意见同样是轮记录落盘后才注入的引擎文本。
          await appendEngineMessagesToTranscript(continuationMessage, round, "guard-revise");
          continue;
        }
        // ── issue #435：机器判据说「交付物没交付」时，**最省钱的停机路径不许一停了之** ────────
        // 位置说明：它在 `revise` 那一段**之后**（`revise` 是 guard 自己的意见，走它自己的重试预算），
        // 在 `error` / `skip` / `non_continuable` 三条 return 之后 ⇒ 走到这里的 `judge_done` 只可能是
        // `accept`。未声明 `deliverables` 时 `deliverablesAllPassed` 恒为 `true` ⇒ 本闸门不触发，
        // 行为与今天逐字一致。
        if (await deliverableGapAfterStop(reason, guardDecision)) continue;
      }
      // finalGuard 同样是「终局前的增值调用」：中止若落在它自己那一次调用里，也必须以 aborted 收口，
      // 不得把用户的中止改写成 final_guard 给出的终态（issue #282 期望 3）。
      throwIfAborted(signal);
      return finish(reason);
    }
    if (action.kind === "continue") continue;
    }
  } catch (error) {
    await fail(error);
  }

  // PR #291 必修 1（issue #282 的漏网面 · 路径 B）：出圈收尾原先整段落在 `} catch (error) { await fail(error); }` **之外**，
  // 两个后果：
  //   1. 收尾里的 await（`forceFinalIfNeeded` 内那一次 `awaitWithAbort(provider.chat(...))`、以及
  //      `callFinalGuard`）在被中止时抛出的 AbortError **没人接**，会裸抛出 runRunLoop——全仓只有
  //      `fail()`（:1100）会 `annotateTermination`，所以宿主拿到的是一个没有 `termination` 载荷的
  //      原始错误（#180 的 {usage, rounds, partial:true} 全缺）。abort **不需要**在这里另加检查：
  //      `awaitWithAbort` 进门先 `throwIfAborted`、`callFinalGuard` 的 `catch` 里也有
  //      `throwIfAborted(ctx.signal)`（src/loop/termination.js），中止在 await 边界上一定会抛；
  //      本层只负责接住它并交给 `fail()`。（在两次 await 之后各加一次检查已经做过变异证：删了
  //      **无一条测试变红** ⇒ 那是死守卫，没加。）
  //   2. 收尾**不经过任何 await** 就能返回的那一格（`ERIX_NO_FORCED_FINAL=1` / `hasFinalDraft()` ⇒
  //      `forceFinalIfNeeded` 直接空转，且没挂 `finalGuard`）里，刚出的圈完全没查过 signal ⇒
  //      照样返回 max_rounds_cap。下面那一次 `throwIfAborted` 钉的就是这一格（变异证：删掉它 ⇒
  //      「收尾里没有任何 await 可守」那条测试红）。
  // 行为变化只一处：宿主收尾回调（forceFinalizer / finalGuard）自己抛错原先会冒出整次调用，
  // 现在降级成 `reason:"failed"` 的终局（带 errorCode，根因探不到则为 unknown），与仓内
  // 「宿主回调错误不杀 run」的统一口径一致（docs/host-consumer-contract*.md）。
  try {
    throwIfAborted(signal);
    await forceFinalAndJournal("max_rounds_cap");
    if (typeof finalGuard !== "function") return finish("max_rounds_cap");
    const guardDecision = await callFinalGuard("max_rounds_cap");
    if (guardDecision.action === "error") return finish("max_rounds_cap");
    if (guardDecision.action === "skip") return finish("max_rounds_cap");
    // issue #386 切片 3：**E4 那一格**——轮预算被掐停、模型还在正常调工具、guard 明确知道差什么
    // （`revise`）时，opt-in 的宿主可以让它补跑一轮再收尾。条件不成立 ⇒ 下面与今天逐字一致。
    if (await extendAfterGuard("max_rounds_cap", guardDecision)) continue mainLoop;
    // issue #436：轮预算自然跑完（撞墙）这条出口与上面 stop 分支那条是**同一个停机面**，
    // 所以接同一个补齐轮。少接这一处，最常见的「算完了但没时间写」就正好漏在门外。
    if (await deliverableGapAfterStop("max_rounds_cap", guardDecision)) continue mainLoop;
    guardMetrics.unverified += 1;
    verification = {
      ...verification,
      status: "unverified",
      reason: "non_continuable",
      detail: "max_rounds_cap",
    };
    emitEvent({
      type: "final_guard",
      round: runLoopState.rounds,
      action: "degraded",
      reason: "non_continuable",
    });
    return finish("final_guard_unverified");
  } catch (error) {
    return await fail(error);
  }
    }
}

// ── issue #571（片1）：`createAgent` —— 给「初始化一次的配置」一个位置 ─────────────────────────
//
// 病根（issue #524，已 by-design 关闭）：0.28 之后 `runToolLoop` 是唯一入口、**没有 agent 对象**，
// 于是「初始化一次的配置」与「这一次的数据」挤在同一个参数对象里；而 `config` 容器的合并规则是
// **整棵覆盖**，所以「发一条消息」这个动作（`config.input.messages`）会把装配口的 `policy.config`
// 整棵顶掉——折叠 TTL / 上下文预算 / 持久化开关一起消失。
//
// #571 的解**不是**改覆盖语义（不做深合并、不加诊断字段），而是给「初始化」一个位置：本函数拿住
// 「初始化那一份」，`run(input)` 只接受 `call` 绑定的叶子（外加每次的 `signal`），逐叶并进**同一棵**
// `config` 再交给 `runToolLoop`。于是「宿主自己那棵树」只有一棵，而不是靠约定。
//
// #574 的补充：那棵树**只在宿主真给了东西时**才递给 `runToolLoop`。以前是无条件递（初始化没写就是
// 一棵 `{}`），于是「旋钮全写在端口 `policy.config` 上」的宿主每调一次就把自己的旋钮整棵顶掉、
// 且因为 `{}` 一个叶都不设而零诊断。判据是**在场性**（见 `run(input)` 里的注释），不是内容非空。
//
// 三件刻意不做的事（片1 的边界）：
//   · **不动 `runToolLoop`**：覆盖语义、两条输入通道、既有拒绝文案一个字都没变（收敛是片2）；
//   · **不退役任何写法**：`runToolLoop` 照旧可以直接调；本函数是纯增量包装，不是第二套引擎；
//   · **不做深合并**：初始化那棵树按组浅拷贝、逐叶取值，叶子里的对象原样带过去（引擎的取值口径不变）。
//
// #571 **片2**（本段）：把「发一条消息顺带顶掉部署级配置」这个行为**翻面**。
//
// 片1 + #574 之后仍然漏着的那个形状是：`createAgent({ assemblyPort })` + `agent.run({ messages })`。
// `messages` 是 `call` 叶 ⇒ 递给 `runToolLoop` 的树「在场」⇒ `:491` 整棵顶掉 `policy.config`；
// 而覆盖之后那两道填充只补「平移自扁平 `policy.*` 的叶」与「`session` 派生叶」，**补不回宿主写在
// `policy.config` 里的叶**。于是最常见的动作（发一条消息）静默丢掉折叠 TTL / 上下文预算 / 轮数上限，
// 而且因为两侧没有共同叶子，连一条 `config_override_conflict` 都不发。
//
// 修法仍是**包装层**的（引擎那两条语义一个字都没动）：没有初始化 `config` 时，把端口的
// `policy.config` **拷一份**当种子，再逐叶并进本次的 `call` 叶（`assemblyPortPolicyConfigSeed`）。
// 递出去的树于是与端口那棵**内容等价**——「整棵覆盖」照旧发生，只是顶掉等于没顶掉。三个刻意的选择：
//   · **只取 `policy.config`**，不把 `policy.<leaf>`（平移叶）与 `session` 派生叶也写进种子：那两层
//     本来就由引擎在覆盖之后逐叶补回（`withAssemblyPolicyConfigLeaves`），种子重复它们只会让
//     「谁是来源」变模糊；
//   · **冲突事件不增加**：`collectConfigSourceConflicts` 只报「两侧都给了且**值不同**」的叶子，种子与
//     端口那棵逐叶等值 ⇒ 本形状下事件条数 = 0（J1 把它钉住）；本次调用真把某个端口叶子改成别的值
//     时照旧恰一条（那是「一个旋钮两个来源」的既有语义，不是噪声）；
//   · **种子是拷贝**：端口对象属于宿主（`Object.freeze` 过的也不少见），包装层只新建组级浅拷贝的
//     对象、从不写宿主的树（J2 对 `assemblyPort.policy` 做 run 前后深比较）。
//
// 绑定事实的唯一来源是 `CONFIG_LEAF_BINDING`（`src/loop/config-namespace.js`），本文件不抄第二份。

/**
 * `createAgent({ … })` —— 把「初始化一次的配置」与「每一次调用的数据」分成两个位置（issue #571 片1；
 * 片2 把「发一条消息顺带顶掉端口配置」翻面，见上面那段注释）。
 *
 * 接受今天 `runToolLoop` 的**全部行为面**与 `config` / `capabilities`（同一个白名单、同一道闸口），
 * 并在**初始化时**把校验做完：
 *   · **退役扁平名里的 `call` 叶**（`initialMessages` / `runId` / `resume` / `stream` / `metadata.*`）⇒
 *     一次就指名最终家 `agent.run({ <leaf> })`（片2，`collectRetiredFlatCallLeaves`）；
 *   · 未知键 ⇒ `assertRunToolLoopOptionNames`（与 `runToolLoop` 同一个函数、同一句判词）；
 *   · `config` 的名称/形状/函数值/逐叶值规则 ⇒ `assertConfigNamespace`（同上）；
 *   · `capabilities` 的名称/形状 ⇒ `assertCapabilitiesNamespace`（同上）；
 *   · **绑定冲突** ⇒ 只出现在 `agent.run({ … })` 的叶子（`CONFIG_LEAF_BINDING` 里的 `call`）写在
 *     `config` 里就是初始化错误，判词点名它在 `agent.run` 里的写法（#571 要求两个方向都硬拒）。
 *
 * 返回的对象只有一个方法 `run(input)`：
 *   · 只接受 `call` 绑定的**叶子名**（`messages` / `initialUserMessage` / `runId` / `resume` / `stream`
 *     / `metadata.*`）外加每次调用的 `signal`；别的键一律硬拒并指名去处（`init` 叶 ⇒
 *     `createAgent({ config })`，顶层行为面 ⇒ `createAgent({ … })`）；
 *   · 内部把「初始化那份」（没有就用端口 `policy.config` 的拷贝当种子）与这次的叶子**逐叶**并进同一棵
 *     `config`；`run(input)` 连第二个 `config` 都递不进去。那棵树只在**初始化时写了 `config`、或本次
 *     调用带了 `call` 叶**时才递给 `runToolLoop`（issue #574）；两侧都没给时**不带 `config` 这个键**，
 *     端口 `policy.config` 生效。递了树时「整棵覆盖 `policy.config`」仍是既有语义、逐叶事件照发
 *     （本包装不改它——片2 只是让那棵树与端口那棵**内容等价**）；
 *   · 返回 `runToolLoop` 的 promise，一次调用一个 run，agent 对象本身无状态。
 *
 * @param {Record<string, any>} init `runToolLoop` 的选项面（`config` / `capabilities` + 顶层行为面）
 * @returns {{run: (input?: Record<string, any>) => Promise<Record<string, any>>}}
 */
export function createAgent(init) {
  if (init === null || typeof init !== "object" || Array.isArray(init)) {
    throw new TypeError("createAgent options must be an object");
  }
  const retiredFlatProblems = collectRetiredFlatCallLeaves(init);
  if (retiredFlatProblems.length > 0) throw new TypeError(retiredFlatProblems.join("; "));
  assertRunToolLoopOptionNames(init);
  const { config: initConfig, capabilities, ...initOptions } = init;
  const bindingProblems = collectInitBindingProblems(initConfig);
  if (bindingProblems.length > 0) throw new TypeError(bindingProblems.join("; "));
  assertConfigNamespace(initConfig);
  assertCapabilitiesNamespace(capabilities);
  return {
    /**
     * 跑一次。绑定冲突与未知键**同步**抛（编程错误，不必等一次 I/O）；正常路径返回
     * `runToolLoop` 的 promise。
     *
     * @param {Record<string, any>} [input] 这一次的数据（`call` 绑定的叶子 + `signal`）
     * @returns {Promise<Record<string, any>>}
     */
    run(input) {
      const call = collectCallInput(input);
      // 这里必须显式声明为 any：`runToolLoop` 的 JSDoc 入参类型要求 `provider` / `executeTool` 这两个
      // **必填**键，而初始化面是 `Record<string, any>`（宿主给什么就是什么，形状由引擎自己的闸口校）。
      // 不加这一层，`--checkJs` 会多一条 TS2345（本片不允许抬 type 棘轮基线）。
      /** @type {Record<string, any>} */
      const options = {
        ...initOptions,
        ...call.options,
        capabilities,
      };
      // issue #574：**没有东西要传就不要带 `config` 这个键**。
      //
      // `runToolLoop` 的合并规则是「调用级 `config` 在场 ⇒ 整棵顶掉端口 `policy.config`」
      // （`src/loop/option-normalization.js`，既有语义、有逐叶事件、本单一个字都不改）。而这里以前是
      // **无条件**递 `config: call.config`，于是「宿主只把旋钮写在端口 `policy.config` 上」这个形状
      // （0.28 之后推荐的位置）每次调用都被递进一棵（可能为空的）树：`:491` 整棵顶掉，`:506`
      // 只填「平移自扁平 `policy.*` 的洞 + session 派生叶」，**填不回宿主写在 `policy.config` 里的值**。
      // `{}` 一个叶都不设，所以逐叶冲突事件也不发 ⇒ 旋钮全丢且零诊断（#574 实测表）。
      //
      // 判据是**在场性**，不是「内容非空」：初始化时写了 `config`（哪怕写的是 `{}`），或本次调用带了
      // 任一 `call` 叶，都算「宿主真给了」，照旧递合并后的树（此时整棵覆盖 + 逐叶事件是对的语义）。
      // 只有「两侧都没给」这一种形状不带这个键——此时端口 `policy.config` 就是唯一的那棵树。
      if (initConfig !== undefined || call.hasLeaves) {
        // issue #571 片2：**递出去的那棵树以「端口那棵」为底**。
        //
        // 初始化没写 `config` 时，底子就是端口 `policy.config` 的一份**拷贝**
        // （`assemblyPortPolicyConfigSeed`（`src/assembly.js`）），本次的 `call` 叶逐叶压在它上面。
        // 于是「整棵覆盖」照旧发生（引擎语义一字未改），但那棵树与端口那棵**内容等价**：
        // 没被本次调用点名的叶子值不变 ⇒ 宿主的折叠 TTL / 上下文预算 / 轮数上限都还在，
        // 且 `collectConfigSourceConflicts` 只报「值不同」的叶子 ⇒ 本形状下事件条数 = 0。
        //
        // 初始化**写了** `config` 时底子仍是初始化那棵（#571 片1 的裁决：`createAgent({ config })`
        // 是对**整棵**树的声明）——种子只补「初始化没写」那一半，不把两份宿主树混起来。
        const base = initConfig !== undefined
          ? initConfig
          : assemblyPortPolicyConfigSeed(initOptions.assemblyPort);
        options.config = mergeConfigLeaves(base, call.leaves);
      }
      return runToolLoop(/** @type {any} */ (options));
    },
  };
}

/**
 * 顶层**扁平退役名**里那些 `call` 叶：一次调用就指名最终家（issue #571 片2，J3）。
 *
 * 两跳的样子（本片修掉）：`createAgent({ initialMessages })` 先被名称闸口送去 `config.input.messages`，
 * 宿主照着写 `createAgent({ config: { input: { messages } } })`，又被绑定闸口送去
 * `agent.run({ messages })`——同一个错误吃两次才找对位置。扁平名本身就是**退役拼写**，不需要中间站：
 * 这里在名称闸口之前把「扁平名 ⇒ `call` 叶」这一档直接指到 `agent.run({ <leaf> })`。
 *
 * 只收**不在白名单里**的名字（`RUN_TOOL_LOOP_OPTION_SET`）：还在接受面里的键（`signal` / `session` /
 * 端口成员）由名称闸口按原样判，本闸口不动它们——否则就是在收窄接受面（#571 §1.3）。
 * `init` 绑定的扁平名（`maxRounds` / `system` …）也不在这里：它们的下一站 `config.<group>.<leaf>`
 * 就是终点，名称闸口那一句已经一次说清。
 *
 * 名字集合与去处都**派生**：扁平名 → 配置路径走 `configPathForOption`，绑定走
 * `configBindingForLeaf`，`agent.run` 的键就是路径的第二段（叶子名）。本函数不手抄任何一张名单。
 *
 * @param {Record<string, any>} init
 * @returns {string[]} 问题列表（空 = 通过）
 */
function collectRetiredFlatCallLeaves(init) {
  const problems = [];
  for (const key of Object.keys(init)) {
    if (RUN_TOOL_LOOP_OPTION_SET.has(key)) continue;
    const path = configPathForOption(key);
    if (path === undefined) continue;
    const [group, leaf] = /** @type {[string, string]} */ (path.split("."));
    if (configBindingForLeaf(group, leaf) !== "call") continue;
    problems.push(
      `createAgent({ ${key}: … }): ${key} is per-call data —`
      + ` write it in agent.run({ ${leaf}: … }) instead (issue #571: the config tree is fixed at`
      + " initialization and is the agent's single config source)",
    );
  }
  return problems;
}

/**
 * `createAgent({ config })` 里的 **`call` 叶**：硬拒并指名新家（issue #571，方向一）。
 *
 * 形状错误（`config` 不是对象、组不是对象）**不在这里报**——那是 `assertConfigNamespace` 的活，
 * 在这里重复一遍只会让同一个形状拿到两句话（两套判词的经典来源）。
 *
 * @param {unknown} config
 * @returns {string[]} 问题列表（空 = 通过）
 */
function collectInitBindingProblems(config) {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return [];
  const problems = [];
  for (const group of CONFIG_NAMESPACE_GROUPS) {
    const bag = /** @type {Record<string, any>} */ (config)[group];
    if (bag === null || typeof bag !== "object" || Array.isArray(bag)) continue;
    for (const [leaf, value] of Object.entries(/** @type {Record<string, any>} */ (bag))) {
      if (value === undefined) continue;
      if (configBindingForLeaf(group, leaf) !== "call") continue;
      problems.push(
        `createAgent({ config: { ${group}: { ${leaf}: … } } }): config.${group}.${leaf} is per-call data —`
        + ` write it in agent.run({ ${leaf}: … }) instead (issue #571: the config tree is fixed at`
        + " initialization and is the agent's single config source)",
      );
    }
  }
  return problems;
}

/**
 * `agent.run(input)` 的键 ⇒ `{ leaves, options, hasLeaves }`（issue #571，方向二；#574 加了 `hasLeaves`）。
 *
 * 三档判词分开说，因为修法不同：`init` 叶 ⇒ 去 `createAgent({ config })`；顶层行为面（`provider` /
 * `capabilities` / `onEvent` …）⇒ 去 `createAgent({ … })`；真未知的名字 ⇒ 枚举接受名单（`call` 叶 +
 * `signal`，名单从绑定表派生，不手抄）。
 *
 * `leaves` 是这一次调用真正带来的 `call` 叶（组 → 叶 → 值）。合并成树由调用方做（`run(input)`）：
 * 底子既可能是初始化那棵，也可能是端口 `policy.config` 的拷贝（#571 片2），而「用哪一棵当底」
 * 是包装层的决定，不是本函数的事——本函数只管**这次调用给了什么**与**键名对不对**。
 *
 * `hasLeaves`（issue #574）回答的是「这一次调用有没有真的带来一个 `config` 叶」——它是「要不要把
 * `config` 这个键递给 `runToolLoop`」的判据之一（另一半是初始化时 `config` 是否在场）。注意它只数
 * **实际写进树的叶**：`run({ messages: undefined })` 与 `run({})` 一样是「没给」（值与「没写」
 * 不区分，与引擎既有取值口径同一句），而 `signal` 不算 config 叶（它进顶层选项）。
 *
 * @param {Record<string, any>} [input]
 * @returns {{leaves: Map<string, Record<string, any>>, options: Record<string, any>, hasLeaves: boolean}}
 */
function collectCallInput(input) {
  const source = input === undefined ? {} : input;
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    throw new TypeError("agent.run input must be an object (or omitted)");
  }
  const problems = [];
  /** @type {Map<string, Record<string, any>>} */
  const callLeaves = new Map();
  /** @type {Record<string, any>} */
  const options = {};
  for (const [key, value] of Object.entries(source)) {
    // `signal` 是每次调用的东西（中止信号天然属于一次调用），不是配置叶子 ⇒ 原样进顶层。
    if (key === "signal") {
      options.signal = value;
      continue;
    }
    const path = configLeafPathForName(key);
    if (path === undefined) {
      problems.push(RUN_TOOL_LOOP_OPTION_SET.has(key)
        ? `agent.run({ ${key}: … }): ${key} is an initialization option — pass it to createAgent({ … })`
          + " instead (issue #571)"
        : `unknown agent.run option: ${JSON.stringify(key)} (accepted:`
          + ` ${configLeafNamesForBinding("call").join(", ")}, signal)`);
      continue;
    }
    const [group, leaf] = /** @type {[string, string]} */ (path.split("."));
    if (configBindingForLeafName(key) !== "call") {
      problems.push(
        `agent.run({ ${key}: … }): ${key} is an initialization knob (config.${path}) —`
        + ` write it in createAgent({ config: { ${group}: { ${leaf}: … } } }) instead (issue #571)`,
      );
      continue;
    }
    if (value === undefined) continue;
    const bag = callLeaves.get(group) ?? {};
    bag[leaf] = value;
    callLeaves.set(group, bag);
  }
  if (problems.length > 0) throw new TypeError(problems.join("; "));
  return {
    leaves: callLeaves,
    options,
    hasLeaves: callLeaves.size > 0,
  };
}

/**
 * 「底子那棵树」+「这次的叶子」⇒ 交给 `runToolLoop` 的**唯一一棵** `config`（issue #571）。
 *
 * 底子有两种：初始化写的 `config`（片1），或端口 `policy.config` 的拷贝（片2，见 `run(input)`）。
 * 两者形状相同（组 → 叶），所以合并在同一处——**不**因为底子是谁而换一套规则。
 *
 * 只做**组级浅拷贝 + 逐叶覆盖**：叶子里的对象按引用带过去（`config.folding.context` 这类壳的取值
 * 口径因此一字不变）。没有深合并——那不是本单要的东西，而且深合并会让「这次没给」与「这次给了
 * `undefined`」变成两件事。
 *
 * @param {unknown} baseConfig
 * @param {Map<string, Record<string, any>>} callLeaves
 * @returns {Record<string, any>}
 */
function mergeConfigLeaves(baseConfig, callLeaves) {
  /** @type {Record<string, any>} */
  const merged = {};
  if (baseConfig !== null && typeof baseConfig === "object" && !Array.isArray(baseConfig)) {
    for (const [group, bag] of Object.entries(/** @type {Record<string, any>} */ (baseConfig))) {
      merged[group] = bag !== null && typeof bag === "object" && !Array.isArray(bag) ? { ...bag } : bag;
    }
  }
  for (const [group, bag] of callLeaves) {
    const previous = merged[group];
    merged[group] = previous !== null && typeof previous === "object" && !Array.isArray(previous)
      ? { ...previous, ...bag }
      : { ...bag };
  }
  return merged;
}
