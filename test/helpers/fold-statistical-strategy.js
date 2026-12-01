// ============================================================================
// 测试夹具（TEST FIXTURE）——**不是产品路径**。
//
// `createFoldStatisticalStrategy` 是**确定性统计折叠策略**：零 LLM、逐字可预测，专门给测试当
// 可复现的折叠夹具用。产品折叠**只有一条** `fold-llm`（语义折叠，`src/compact/fold-llm.js`）；
// 机械折叠策略已在 **261130-02** 从产品面退役（`src/index.js` 不再导出它，`src/` 里也没有
// 任何消费者）。它原先住在 `src/compact/fold-statistical.js`，整段搬到这里，判据一条没改。
//
// 依赖里 `summarizeFoldedPayload` / `formatFoldSummary` / `toolCallInventory` /
// `buildFoldNavigationRecord` 仍从 `src` 正常 import（**机械文本**是产品零件，`sliding-window`
// 预算兜底与 `fold-llm` 每折增量都在用）；只被本策略用的私有件 `normalizedKeepRounds` 与
// `countToolUses`（连它的 `blocksFor`）随策略一起搬进来，`src` 里那份 `countToolUses` 因仍被
// `summarizeFoldedPayload`/`toolFootprint` 使用而保留。
// ============================================================================

import { groupIntoRounds } from "../../src/messages/rounds.js";
import { estimateMessageTokens, estimateTokens } from "../../src/tokens.js";
import {
  cloneFoldPayload,
  collectTtlFoldStubs,
  foldOptions,
  optionValue,
  roundRangeForIndexes,
  resolveFoldStubs,
  runFoldHook,
  resolveFoldRecoveryHint,
  selectFoldedRounds,
} from "../../src/compact/helpers.js";
import {
  buildFoldNavigationRecord,
  formatFoldSummary,
  summarizeFoldedPayload,
  toolCallInventory,
} from "../../src/compact/fold-statistical.js";

// --- 私有件：随策略一起搬进来的原样副本（在 src 里 `normalizedKeepRounds` 只被本策略用 ⇒ 已随策略删；
//     `countToolUses`/`blocksFor` 在 src 里仍被产品函数使用 ⇒ src 保留，这里带一份自足副本）---
// 261201-06：**未配置 ⇒ `undefined`**（不是 6）。这是同一个 bug 的第四处：把「没配置」
// 伪造成「配置了 6」，策略层就判成 explicit，比例路径永远走不到。
function normalizedKeepRounds(value) {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function blocksFor(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content;
}

function countToolUses(messages) {
  const counts = new Map();
  for (const message of messages) {
    for (const block of blocksFor(message)) {
      if (block?.type !== "tool_use") continue;
      const name = String(block.name ?? "");
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Create the deterministic statistical folding strategy.
 *
 * @returns {{
 *   name: string,
 *   shouldCompact: (messages: object[], budgetTokens: number) => boolean,
 *   compact: (messages: object[], options?: object) => Promise<object>
 * }}
 */
export function createFoldStatisticalStrategy(options = {}) {
  return {
    name: "fold-statistical",

    shouldCompact(messages, budgetTokens) {
      return estimateMessageTokens(messages) > budgetTokens;
    },

    async compact(messages, callOptions = {}) {
      const tokensBefore = estimateMessageTokens(messages);
      const { head, rounds } = groupIntoRounds(messages);
      const settings = foldOptions(options, callOptions);
      // issue #601：引擎把**折叠记录账本**（轮记录 `foldedFacts`，一折一条）线到这里。
      // 非枚举属性（`Object.defineProperty`，与 `roundNumbers` 同口径）⇒ 不进选项键面。
      const foldRecords = Array.isArray(callOptions.foldRecords) ? callOptions.foldRecords : undefined;
      const keep = normalizedKeepRounds(
        optionValue(callOptions, options, "keepRounds", undefined),
      );
      // issue 261201-06：折多少由**保留比例** `keepRatio`（宿主可调，缺席 ⇒ DEFAULT_KEEP_RATIO）定；
      // 无预算 ⇒ 选择器逐字退回旧行为（折到 keepRounds）。口径与 fold-llm 生产策略完全一致。
      const budgetTokens = optionValue(callOptions, options, "budgetTokens", undefined);
      const keepRatio = optionValue(callOptions, options, "keepRatio", undefined);
      const { folded, retained, foldedIndexes } = selectFoldedRounds(
        rounds,
        keep,
        // issue #608：工作集地板（`0` = 关闭，引擎显式开成 `WORKING_SET_RECENT_ROUNDS`）。
        settings.workingSetRecentRounds,
        {
          budgetTokens,
          keepRatio,
          headMessages: head,
          // 摘要开销估算 = 本策略**实际会拼出来的那份**机械摘要，走同一个生产函数
          // `summarizeFoldedPayload`（内含 inventory / stubs / navigation record / recovery hint），
          // 用 `estimateTokens` 估长度（issue #873 验收阻断②）。旧版只传 `{from,to,count}`
          // 的占位串。
          // issue #873 修复②（copilot 拦下的第 ② 条）：选择器折的**不是连续前缀**——
          // 连续性块 / 工作集地板都会让中间轮被保留（#898 之前还多一条 `protectedMessage`）
          // ——所以重建必须按回调第二参 `foldedIndexes`
          //（= 此刻真被选中的轮索引）；旧版 `rounds.slice(0, count)` 会把没被折的轮算进摘要、
          // 又把真被折的轮漏掉，估算对象与实际被折轮次不符（可能低估也可能高估）。
          summaryOverheadTokens: (foldedCount, foldedIndexes) => {
            if (foldedCount <= 0) return 0;
            const indexes = Array.isArray(foldedIndexes)
              ? foldedIndexes.filter((index) => Number.isSafeInteger(index)
                && index >= 0
                && index < rounds.length)
              : Array.from({ length: Math.min(foldedCount, rounds.length) }, (_, index) => index);
            if (indexes.length === 0) return 0;
            const estFolded = indexes.flatMap((index) => rounds[index].messages);
            // 范围句与生产路径同一个口径（`roundRangeForIndexes`：`roundOffset` / `roundNumbers`）。
            const estRange = roundRangeForIndexes(indexes, settings.roundOffset, settings.roundNumbers)
              ?? { from: 1, to: indexes.length };
            const text = summarizeFoldedPayload(estFolded, {
              from: estRange.from,
              to: estRange.to,
              count: indexes.length,
              stubs: [...new Set(collectTtlFoldStubs(estFolded))],
              navigationRecord: buildFoldNavigationRecord(estFolded, estRange),
              recoveryHint: settings.recoveryHint,
              noteTools: settings.noteTools,
            });
            return estimateTokens(text);
          },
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
      const recoveryHint = await resolveFoldRecoveryHint(settings.recoveryHint, {
        foldedPayload,
        folded,
        retained,
        roundRange,
        // issue #741：证据（工具面 + 账本）。`noteTools` 缺席 ⇒ 未知口径，不伪报「有笔记」。
        noteTools: settings.noteTools,
      });
      // issue #564 缺口 1：TTL 句柄（`【已折叠·TTL】…` 首行）从被折负载里自己收，
      // 不依赖宿主传 `stubFor`（真机形态一个钩子都不给）。宿主显式 stub 接在后面。
      const hostStubs = await resolveFoldStubs(foldedPayload, settings.stubFor);
      const foldedStubs = [...new Set([
        ...collectTtlFoldStubs(foldedPayload),
        ...hostStubs,
      ])];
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

      let compactedHead = head;
      // issue #470（A1）：本次折叠的**机械替代物**（进账本用，不进消息流）。
      // issue #1027：折叠后消息流里**只有表**，不再 prependSummary 往消息流塞摘要。
      /** @type {{ source: string, text?: string, degradeReason?: string }|undefined} */
      let foldSummary = undefined;
      if (folded.length > 0) {
        const range = roundRange ?? { from: 1, to: folded.length };
        const foldedMessages = folded.flatMap((round) => round.messages);
        const summary = formatFoldSummary({
          from: range.from,
          to: range.to,
          count: folded.length,
          tools: countToolUses(foldedMessages),
          inventory: toolCallInventory(foldedMessages),
          stubs: foldedStubs,
          navigationRecord,
          recoveryHint,
        });
        // 机械摘要本来就在手里，顺手带一份给轮记录（#470-A1）。
        foldSummary = { source: "statistical", text: summary };
      }

      const compactedMessages = [
        ...compactedHead,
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
        ...(foldSummary === undefined ? {} : { foldSummary }),
      };
      await runFoldHook(settings.onAfterFold, { ...result, roundRange });
      return result;
    },
  };
}
