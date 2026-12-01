// @ts-check
// issue 261201-07：折不动就拆轮。
//
// 策略折完仍超预算时，不再降级到机械兜底/安全层截断，而是拆最新一轮：
//   1. 按事务边界切保留区 → 保留最后一个事务，前面的进摘要；
//   2. 仍超 → 把保留的事务按码点切片，保留尾部、前半进摘要；
//   3. 还超 → 什么都不做，让它自己去失败。

import { groupIntoRounds } from "../messages/rounds.js";
import { estimateMessageTokens } from "../tokens.js";
import { chunkFoldPayload, rollingSummarize, groupIntoTransactions } from "./rolling-fold.js";
import { DEFAULT_KEEP_RATIO } from "./helpers.js";

/**
 * 判断一条消息是否可按码点切，并取出它的纯文本原文。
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
 * 保留的尾部 token 数 ≤ targetTokens。
 *
 * @param {any} message
 * @param {number} targetTokens
 * @returns {{ kept: any, folded: any } | null}
 */
function splitMessageTail(message, targetTokens) {
  const text = splittableTextOf(message);
  if (text === undefined) return null;
  const codePoints = Array.from(text);
  if (codePoints.length === 0) return null;

  const totalTokens = estimateMessageTokens([message]);
  if (totalTokens <= targetTokens) return null;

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
  if (lo >= codePoints.length) return null;

  const tail = codePoints.slice(lo).join("");
  const head = codePoints.slice(0, lo).join("");

  const kept = typeof message.content === "string"
    ? { ...message, content: tail }
    : { ...message, content: [{ type: "text", text: tail }] };
  const folded = typeof message.content === "string"
    ? { ...message, content: head }
    : { ...message, content: [{ type: "text", text: head }] };

  return { kept, folded };
}

/**
 * 拆保留区以装进预算。策略折完之后若仍超预算，对「head 之后的保留消息」
 * 按事务边界再切：保留最后一个事务，前面的进摘要。
 *
 * @param {{
 *   messages: object[],
 *   budgetTokens: number,
 *   keepRatio?: number,
 *   summarizer: (input: {messages: object[]}) => Promise<string>,
 *   roundOffset?: number,
 * }} input
 * @returns {Promise<{
 *   messages: object[],
 *   foldedPayload: object[],
 *   foldedSummaryText: string | undefined,
 *   tokensAfter: number,
 * } | null>} null = 无法拆（无轮次 / 单事务不可切）
 */
export async function splitRoundForBudget(input) {
  const {
    messages,
    budgetTokens,
    keepRatio = DEFAULT_KEEP_RATIO,
    summarizer,
  } = input;

  const { head, rounds } = groupIntoRounds(messages);
  const keptMessages = rounds.flatMap((r) => r.messages);
  if (keptMessages.length === 0) return null;

  // 保留预算：head + 保留事务 总量 ≤ budgetTokens
  // head 的 token 不可压缩，所以保留事务的预算 = budgetTokens - tokensOfHead
  const headTokens = estimateMessageTokens(head);
  const transactionBudget = Math.max(1, budgetTokens - headTokens);

  // 按事务边界切保留区
  const transactions = groupIntoTransactions(keptMessages);
  if (transactions.length === 0) return null;

  let finalKept;
  /** @type {object[]} */
  let foldedMessages = [];

  if (transactions.length === 1) {
    // 只有一个事务 → 尝试码点切
    const tx = transactions[0];
    if (tx.length === 1) {
      const split = splitMessageTail(tx[0], transactionBudget);
      if (split === null) return null;
      finalKept = [split.kept];
      foldedMessages = [split.folded];
    } else {
      return null; // 多消息单事务不可切
    }
  } else {
    // 多事务 → 保留最后一个，前面的进摘要
    finalKept = transactions[transactions.length - 1];
    foldedMessages = transactions.slice(0, -1).flat();
  }

  // 构造拆后的完整消息序列
  const resultMessages = [...head, ...finalKept];
  let tokensAfter = estimateMessageTokens(resultMessages);

  // 折被拆掉的部分（chunkFoldPayload + rollingSummarize）
  let foldedSummaryText = undefined;
  if (foldedMessages.length > 0) {
    try {
      const chunks = chunkFoldPayload(foldedMessages, {
        maxChunkTokens: Math.max(1024, Math.floor(budgetTokens * 0.4)),
      });
      if (chunks.chunks.length > 0) {
        const result = await rollingSummarize({
          chunks: chunks.chunks,
          invoke: async ({ chunk, draft }) => {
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
      // 摘要失败不阻断拆轮
    }
  }

  // 仍超 && 保留的是整个事务 → 尝试对保留事务做码点切
  if (tokensAfter > budgetTokens && transactions.length > 1) {
    const keptTx = transactions[transactions.length - 1];
    if (keptTx.length === 1) {
      const split = splitMessageTail(keptTx[0], transactionBudget);
      if (split !== null) {
        foldedMessages = [...foldedMessages, split.folded];
        const retryMessages = [...head, split.kept];
        tokensAfter = estimateMessageTokens(retryMessages);
        return { messages: retryMessages, foldedPayload: foldedMessages, foldedSummaryText, tokensAfter };
      }
    }
  }

  return { messages: resultMessages, foldedPayload: foldedMessages, foldedSummaryText, tokensAfter };
}
