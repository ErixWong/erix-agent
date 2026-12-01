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
 * 去重并升序排列轮号（丢掉拿不到轮号的消息——它们不该被记成「整轮已折」）。
 *
 * @param {(number | undefined)[]} numbers
 * @returns {number[]}
 */
function uniqueRoundNumbers(numbers) {
  return [...new Set(numbers.filter((n) => Number.isSafeInteger(n)))].sort((a, b) => a - b);
}

/**
 * 给拆轮结果补上**账本要的那三格**（整轮数 / 整轮轮号 / 部分折的那一轮）。
 *
 * @param {object} result
 * @param {{ fullRoundNumbers: number[], partialRoundNumber: number | undefined }} accounting
 */
function account(result, { fullRoundNumbers, partialRoundNumber }) {
  return {
    ...result,
    foldedRounds: fullRoundNumbers.length,
    foldedRoundNumbers: fullRoundNumbers,
    ...(partialRoundNumber === undefined ? {} : { partialRoundNumber }),
  };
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
 *   foldedRounds: number,
 *   foldedRoundNumbers: number[],
 *   partialRoundNumber: number | undefined,
 * } | null>} null = 无法拆（无轮次 / 单事务不可切 / **摘要失败 ⇒ 整体回滚**）
 *
 * 账本口径（copilot 复审 #1044 阻断 ②）：拆轮**如实回报**它折掉了什么——
 *   · `foldedRounds` / `foldedRoundNumbers`：**整轮**被折掉的轮号（绝对轮号 = `roundOffset` + 相对序号）；
 *   · `partialRoundNumber`：只折了**一部分**（保留尾部）的那一轮——它**不算**已折整轮，
 *     尾部仍在 `messages` 里，水位线也不许越过它。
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
  const keptMessages = rounds.flatMap((r) => r.messages);
  if (keptMessages.length === 0) return null;

  // 保留预算：head + 保留事务 总量 ≤ budgetTokens
  // head 的 token 不可压缩，所以保留事务的预算 = budgetTokens - tokensOfHead
  const headTokens = estimateMessageTokens(head);
  const transactionBudget = Math.max(1, budgetTokens - headTokens);

  // 消息 → **绝对轮号** 映射（按对象身份）：回报账本时要知道每条被折的消息属于哪一轮。
  // 口径与 `helpers.js#roundRangeForIndexes` 逐字相同：绝对轮号 = roundOffset + 相对下标 + 1。
  /** @type {Map<object, number>} */
  const roundNumberByMessage = new Map();
  rounds.forEach((round, index) => {
    const absolute = roundOffset + index + 1;
    for (const message of round.messages) roundNumberByMessage.set(message, absolute);
  });

  // 按事务边界切保留区
  const transactions = groupIntoTransactions(keptMessages);
  if (transactions.length === 0) return null;

  let finalKept;
  /** @type {object[]} */
  let foldedMessages = [];
  /** @type {number[]} 整轮已折的绝对轮号 */
  let fullRoundNumbers = [];
  /** @type {number | undefined} 只折了一部分的轮（尾部仍在保留区） */
  let partialRoundNumber;

  if (transactions.length === 1) {
    // 只有一个事务 → 尝试码点切（该轮**只折了前半**，尾部还在 ⇒ 记为 partial）
    const tx = transactions[0];
    if (tx.length === 1) {
      const split = splitMessageTail(tx[0], transactionBudget);
      if (split === null) return null;
      finalKept = [split.kept];
      foldedMessages = [split.folded];
      partialRoundNumber = roundNumberByMessage.get(tx[0]);
    } else {
      return null; // 多消息单事务不可切
    }
  } else {
    // 多事务 → 保留最后一个，前面的进摘要
    finalKept = transactions[transactions.length - 1];
    foldedMessages = transactions.slice(0, -1).flat();
    fullRoundNumbers = uniqueRoundNumbers(foldedMessages.map((m) => roundNumberByMessage.get(m)));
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
        // 被拆下来的事务常常单条就超块上界（单轮超大的典型形状）：`"split"` 让块在**事务内部**
        // 按码点边界继续切（#1035 S1b），摘要仍然打得成。这不是降级：只有真的切不动（多消息事务）
        // 才报错，而报错了就按下面那样**整体回滚**。
        oversizedPolicy: "split",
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
      // 摘要失败 ⇒ **整体回滚**（copilot 复审 #1044 阻断 ①）：被折的内容已经从 `messages` 里
      // 移除，却没有替代物，返回它就是把「静默丢失」换个位置再犯一次。返回 null = 这次拆轮
      // 没做成，调用方保持原消息不动 ⇒ 继续走「拆不动就让请求自己失败」那条路。
      return null;
    }
  }

  // 仍超 && 保留的是整个事务 → 尝试对保留事务做码点切
  if (tokensAfter > budgetTokens && transactions.length > 1) {
    const keptTx = transactions[transactions.length - 1];
    if (keptTx.length === 1) {
      const split = splitMessageTail(keptTx[0], transactionBudget);
      if (split !== null) {
        foldedMessages = [...foldedMessages, split.folded];
        partialRoundNumber = roundNumberByMessage.get(keptTx[0]);
        const retryMessages = [...head, split.kept];
        tokensAfter = estimateMessageTokens(retryMessages);
        return account({ messages: retryMessages, foldedPayload: foldedMessages, foldedSummaryText, tokensAfter }, { fullRoundNumbers, partialRoundNumber });
      }
    }
  }

  return account({ messages: resultMessages, foldedPayload: foldedMessages, foldedSummaryText, tokensAfter }, { fullRoundNumbers, partialRoundNumber });
}
