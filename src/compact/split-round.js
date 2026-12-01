// @ts-check
// issue 261201-07：折不动就拆轮。
//
// 策略折完仍超预算时，不再降级到机械兜底/安全层截断，而是拆最新一轮：
//   1. 按事务边界切最新轮 → 保留最后一个事务，前面的进摘要；
//   2. 仍超 → 把保留的事务按码点切片，保留尾部、前半进摘要；
//   3. 还超 → 什么都不做，让它自己去失败。

import { groupIntoRounds } from "../messages/rounds.js";
import { estimateMessageTokens } from "../tokens.js";
import { chunkFoldPayload, rollingSummarize, groupIntoTransactions } from "./rolling-fold.js";
import { computeKeepWindow, DEFAULT_KEEP_RATIO } from "./helpers.js";

/**
 * 判断一条消息是否可按码点切，并取出它的纯文本原文。
 * 复用 `rolling-fold.js` 的 `splittableTextOf` 口径。
 *
 * @param {any} message
 * @returns {string | undefined}
 */
function splittableTextOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length > 0) {
    let text = "";
    for (const block of content) {
      if (!block || block.type !== "text" || typeof block.text !== "string") return undefined;
      text += block.text;
    }
    return text;
  }
  return undefined;
}

/**
 * 按码点把一条可切消息分成「前半（进摘要）」和「尾部（保留）」两段。
 * 保留的尾部 token 数 ≤ targetTokens；前半进摘要。
 *
 * @param {any} message
 * @param {number} targetTokens 尾部预算（tokens）
 * @returns {{ kept: any, folded: any } | null} 成功 ⇒ 两段；切不动 ⇒ null
 */
function splitMessageTail(message, targetTokens) {
  const text = splittableTextOf(message);
  if (text === undefined) return null;
  const codePoints = Array.from(text);
  if (codePoints.length === 0) return null;

  // 从尾部向前扩展，直到超出 targetTokens
  const totalTokens = estimateMessageTokens([message]);
  if (totalTokens <= targetTokens) return null; // 已装得下，不需切

  // 二分找尾部分界点
  let lo = 0;
  let hi = codePoints.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const tail = codePoints.slice(mid).join("");
    const tailMsg = { ...message, content: tail };
    if (estimateMessageTokens([tailMsg]) <= targetTokens) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  // lo = 尾部的起始码点位置（保证尾部 ≤ targetTokens 的最大范围）
  if (lo >= codePoints.length) return null; // 连一个码点都放不下

  const tail = codePoints.slice(lo).join("");
  const head = codePoints.slice(0, lo).join("");

  // 构造 kept（尾部）和 folded（前半）消息
  const kept = typeof message.content === "string"
    ? { ...message, content: tail }
    : { ...message, content: [{ type: "text", text: tail }] };
  const folded = typeof message.content === "string"
    ? { ...message, content: head }
    : { ...message, content: [{ type: "text", text: head }] };

  return { kept, folded };
}

/**
 * 拆最新一轮以装进预算。
 *
 * @param {{
 *   messages: object[],
 *   budgetTokens: number,
 *   keepRatio?: number,
 *   summarizer: (input: {messages: object[], roundRange?: {from: number, to: number}}) => Promise<string>,
 *   roundOffset?: number,
 * }} input
 * @returns {Promise<{
 *   messages: object[],
 *   foldedPayload: object[],
 *   foldedSummaryText: string | undefined,
 *   tokensAfter: number,
 *   needsSplit: boolean,
 * } | null>} null = 无法拆（无轮次 / 只有单个事务且不可切）
 */
export async function splitRoundForBudget(input) {
  const {
    messages,
    budgetTokens,
    keepRatio = DEFAULT_KEEP_RATIO,
    summarizer,
    roundOffset = 0,
  } = input;

  const { head, rounds } = groupIntoRounds(messages);
  if (rounds.length === 0) return null;

  const latestRound = rounds[rounds.length - 1];
  const latestMessages = latestRound.messages;
  const earlierRounds = rounds.slice(0, -1);

  // 计算保留预算
  const keepBudget = Math.max(1, Math.floor(budgetTokens * keepRatio));

  // 1. 按事务边界切最新轮
  const transactions = groupIntoTransactions(latestMessages);

  if (transactions.length === 0) return null;

  // 2. 保留最后一个事务，前面的进待折内容
  let keptMessages;
  /** @type {object[]} */
  let foldedMessages = [];

  if (transactions.length === 1) {
    // 只有一个事务 → 尝试步骤 3（码点切）
    const tx = transactions[0];
    if (tx.length === 1) {
      const split = splitMessageTail(tx[0], keepBudget);
      if (split === null) return null;
      keptMessages = [split.kept];
      foldedMessages = [split.folded];
    } else {
      // 多消息事务且只有一个事务 → 不可再切
      return null;
    }
  } else {
    // 多事务 → 保留最后一个，前面的进摘要
    const keptTx = transactions[transactions.length - 1];
    const foldTx = transactions.slice(0, -1).flat();
    keptMessages = keptTx;
    foldedMessages = foldTx;
  }

  // 构造拆后的完整消息序列
  const preMessages = [
    ...head,
    ...earlierRounds.flatMap((r) => r.messages),
    ...keptMessages,
  ];

  let tokensAfter = estimateMessageTokens(preMessages);

  // 3. 折被拆掉的部分（走 chunkFoldPayload + rollingSummarize）
  let foldedSummaryText = undefined;
  if (foldedMessages.length > 0) {
    try {
      const chunks = chunkFoldPayload(foldedMessages, {
        maxChunkTokens: Math.max(1024, Math.floor(budgetTokens * 0.4)),
      });
      if (chunks.chunks.length > 0) {
        const result = await rollingSummarize({
          chunks: chunks.chunks,
          invoke: async ({ chunk, draft, maxTokens }) => {
            return summarizer({
              messages: [
                ...(draft === "" ? [] : [{ role: "system", content: `已有摘要：${draft}` }]),
                ...chunk.messages,
              ],
            });
          },
        });
        foldedSummaryText = result.draft;
      }
    } catch {
      // 摘要失败不阻断拆轮——foldedPayload 仍落账，只是没有摘要文本
    }
  }

  // 4. 仍超 && 步骤 2 保留的是事务级 → 尝试码点切保留事务
  if (tokensAfter > budgetTokens && transactions.length > 1) {
    const keptTx = transactions[transactions.length - 1];
    if (keptTx.length === 1) {
      const split = splitMessageTail(keptTx[0], keepBudget);
      if (split !== null) {
        foldedMessages = [...foldedMessages, split.folded];
        const retryMessages = [
          ...head,
          ...earlierRounds.flatMap((r) => r.messages),
          split.kept,
        ];
        tokensAfter = estimateMessageTokens(retryMessages);
        return {
          messages: retryMessages,
          foldedPayload: foldedMessages,
          foldedSummaryText,
          tokensAfter,
          needsSplit: tokensAfter > budgetTokens,
        };
      }
    }
  }

  return {
    messages: preMessages,
    foldedPayload: foldedMessages,
    foldedSummaryText,
    tokensAfter,
    needsSplit: tokensAfter > budgetTokens,
  };
}
