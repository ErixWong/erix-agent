import { groupIntoRounds } from "../messages/rounds.js";
import { estimateMessageTokens } from "../tokens.js";
import {
  cloneFoldPayload,
  foldOptions,
  optionValue,
  roundRangeForIndexes,
  runFoldHook,
  appendFoldStubsToHead,
  selectFoldedRounds,
  resolveFoldStubs,
  FOLD_TARGET_RATIO,
} from "./helpers.js";
import { buildFoldNavigationRecord, summarizeFoldedPayload } from "./fold-statistical.js";

/**
 * `keepRounds` 归一：**未配置 ⇒ `undefined`**（不是 6）。
 *
 * 261201-05：保留窗口改成按比例算之后，「没配」与「宿主显式配了 6」是两件事——
 * 前者应当由 `computeKeepWindow` 按 `budgetTokens × DEFAULT_KEEP_RATIO` 算出来，
 * 后者才是宿主的显式选择。旧版把未配置归一成 6，会让默认配置被当成 explicit，
 * 比例化等于没生效（copilot 复审 #1041 的阻断项）。
 */
function normalizedKeepRounds(value) {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

/**
 * Create the whole-round sliding-window compaction strategy.
 *
 * @returns {{
 *   name: string,
 *   shouldCompact: (messages: object[], budgetTokens: number) => boolean,
 *   compact: (messages: object[], options?: object) => Promise<object>
 * }}
 */
export function createSlidingWindowStrategy(options = {}) {
  return {
    name: "sliding-window",

    shouldCompact(messages, budgetTokens) {
      return estimateMessageTokens(messages) > budgetTokens;
    },

    async compact(messages, callOptions = {}) {
      const tokensBefore = estimateMessageTokens(messages);
      const settings = foldOptions(options, callOptions);
      const { head, rounds } = groupIntoRounds(messages);
      const keepRounds = normalizedKeepRounds(
        optionValue(callOptions, options, "keepRounds", undefined),
      );
      // issue #873：折多少由**预算比例**定（`FOLD_TARGET_RATIO`），不再由 `keepRounds` 定。
      // 无预算（未定义 / 非正数）⇒ `targetTokens` 为 undefined ⇒ 选择器逐字退回旧行为（折到 keepRounds）。
      const budgetTokens = optionValue(callOptions, options, "budgetTokens", undefined);
      const targetTokens = Number.isFinite(budgetTokens) && budgetTokens > 0
        ? budgetTokens * FOLD_TARGET_RATIO
        : undefined;
      const { folded, retained, foldedIndexes } = selectFoldedRounds(
        rounds,
        keepRounds,
        // issue #608：工作集地板（`0` = 关闭，引擎显式开成 `WORKING_SET_RECENT_ROUNDS`）。
        settings.workingSetRecentRounds,
        {
          targetTokens,
          // issue #1035 v3 S2a：完整预算传入 selectFoldedRounds 的 computeKeepWindow。
          // 本策略传了 keepRounds，但 selectFoldedRounds 新口径下用 computeKeepWindow 结果覆盖（
          // 走 ratio 路径）；本策略将在 S2b 删除，届时这条路径不再存在。
          budgetTokens,
          headMessages: head,
          // 摘要开销 = `0`：`sliding-window` 不往模型输入里 prepend 摘要（`foldedSummaryText`
          // 只落账，不进 `compactedMessages`）⇒ 折叠不额外带进摘要 token（issue #873 验收阻断②）。
          summaryOverheadTokens: 0,
        },
      );
      const foldedPayload = cloneFoldPayload(
        folded.flatMap((round) => round.messages),
        settings.stripHistoricalImages,
      );
      const roundRange = roundRangeForIndexes(
        foldedIndexes,
        settings.roundOffset,
        settings.roundNumbers,
      );
      const navigationRecord = buildFoldNavigationRecord(
        foldedPayload,
        roundRange ?? (folded.length > 0 ? { from: 1, to: folded.length } : undefined),
      );
      await runFoldHook(settings.onBeforeFold, {
        messages,
        folded,
        retained,
        foldedPayload,
        roundRange,
      });
      const foldedStubs = await resolveFoldStubs(foldedPayload, settings.stubFor);
      // issue #470（C 档，零 LLM）：这一档此前**任何摘要文本都不产** ⇒ 账本上除了计数什么都没有。
      // 现在用现成零件（范围句 + 工具足迹 + stub + 导航记录）现算一份，**只用于落账**：
      // 它不 prepend 进 `compactedMessages` ⇒ 模型输入逐字不变（判据：见 `test/compact/folded-facts.test.js`）。
      const foldedSummaryText = folded.length > 0
        ? summarizeFoldedPayload(foldedPayload, {
          from: roundRange?.from ?? 1,
          to: roundRange?.to ?? folded.length,
          count: folded.length,
          recoveryHint: settings.recoveryHint,
          // issue #741：零 LLM 档的落账文本也不能无条件说「查看持久笔记」。
          noteTools: settings.noteTools,
          stubs: foldedStubs,
          ...(navigationRecord === undefined ? {} : { navigationRecord }),
        })
        : undefined;
      const compactedMessages = [
        ...appendFoldStubsToHead(head, foldedStubs),
        ...retained.flatMap((round) => round.messages),
      ];
      const tokensAfter = estimateMessageTokens(compactedMessages);
      const result = {
        messages: compactedMessages,
        compacted: folded.length > 0,
        foldedRounds: folded.length,
        tokensBefore,
        tokensAfter,
        foldedPayload,
        ...(roundRange === undefined ? {} : { foldedRoundRange: roundRange }),
        ...(navigationRecord === undefined ? {} : { navigationRecord }),
        ...(foldedSummaryText === undefined ? {} : { foldedSummaryText }),
      };
      await runFoldHook(settings.onAfterFold, { ...result, roundRange });

      return result;
    },
  };
}
