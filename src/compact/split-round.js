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
 * 判断一条消息是否可按码点切，并取出它的纯文本原文：**多个文本块按顺序拼**，只要有一个块不是
 * 纯文本就整体不可切。
 *
 * 导出给 `src/compact/fold-text-compose.js` 用（评审三轮 P2-3）：读侧复现「只折了一半」那轮的头部
 * 必须与这里**同口径**——读侧曾只认「恰好一个文本块」，多块消息就停在新边界、把被折走的头部漏掉。
 *
 * @param {any} message
 * @returns {string | undefined}
 */
export function splittableMessageText(message) {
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
 * 给拆轮结果补上**账本要的那几格**（整轮数 / 整轮轮号 / 部分折的那一轮 / 那一轮的**折叠边界**）。
 *
 * `partialFolded` 是评审二轮 P2-2 要的：`foldedRoundRange` / `foldedRounds` 只统计**整轮**，而机械
 * 替代物的正文是从**含**那一轮被切走的头部的 `foldedPayload` 算出来的 ⇒ 读侧只按整轮区间取消息就会
 * 少掉那几条工具足迹。边界用「整条折走几条 + 下一条切了多少码点」表达，读侧可逐字复现（写进折叠行
 * 的哨兵行，见 `src/store/fold-record.js#encodeFoldTextSentinel`）。
 *
 * @param {object} result
 * @param {{ fullRoundNumbers: number[], partialRoundNumber: number | undefined,
 *   partialFolded?: { round: number, wholeMessages: number, headChars: number }|undefined }} accounting
 */
function account(result, { fullRoundNumbers, partialRoundNumber, partialFolded }) {
  return {
    ...result,
    foldedRounds: fullRoundNumbers.length,
    foldedRoundNumbers: fullRoundNumbers,
    ...(partialRoundNumber === undefined ? {} : { partialRoundNumber }),
    ...(partialFolded === undefined ? {} : { partialFolded }),
  };
}

/** 一条消息的码点数（取不到正文 ⇒ 0）；与 `splitMessageTail` 的切分口径一致。 */
function codePointsOf(message) {
  const text = splittableMessageText(message);
  return text === undefined ? 0 : Array.from(text).length;
}

/**
 * 按码点把一条可切消息分成「前半（进摘要）」和「尾部（保留）」两段。
 * 保留的尾部 token 数 ≤ targetTokens。
 *
 * @param {any} message
 * @param {number} targetTokens
 * @returns {{ kept: any, folded: any } | null}
 */
/**
 * 换掉一条消息的正文文本，**保持切分器认得的那两种形状**（字符串正文仍是字符串；数组正文换成
 * 单个文本块）。写侧的 `kept` / `folded` 与读侧复现被折头部用的是同一个函数 ⇒ 逐字可复现由构造保证。
 *
 * @param {any} message
 * @param {string} text
 * @returns {any}
 */
export function withMessageTextHead(message, text) {
  return typeof message?.content === "string"
    ? { ...message, content: text }
    : { ...message, content: [{ type: "text", text }] };
}

function splitMessageTail(message, targetTokens) {
  const text = splittableMessageText(message);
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

  const kept = withMessageTextHead(message, tail);
  const folded = withMessageTextHead(message, head);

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
  /** @type {{ round: number, wholeMessages: number, headChars: number }|undefined} 那一轮的折叠边界 */
  let partialBoundary = undefined;

  if (transactions.length === 1) {
    // 只有一个事务 → 尝试码点切（该轮**只折了前半**，尾部还在 ⇒ 记为 partial）
    const tx = transactions[0];
    if (tx.length === 1) {
      const split = splitMessageTail(tx[0], transactionBudget);
      if (split === null) return null;
      finalKept = [split.kept];
      foldedMessages = [split.folded];
      partialRoundNumber = roundNumberByMessage.get(tx[0]);
      if (Number.isSafeInteger(partialRoundNumber)) {
        partialBoundary = {
          round: /** @type {number} */ (partialRoundNumber), wholeMessages: 0, headChars: codePointsOf(split.folded),
        };
      }
    } else {
      return null; // 多消息单事务不可切
    }
  } else {
    // 多事务 → 保留最后一个，前面的进摘要
    finalKept = transactions[transactions.length - 1];
    foldedMessages = transactions.slice(0, -1).flat();
    fullRoundNumbers = uniqueRoundNumbers(foldedMessages.map((m) => roundNumberByMessage.get(m)));
  }

  // 拆后的保留序列：先按事务边界保留最后一个事务；下面（在摘要**之前**）再决定是否对它做
  // 码点切——切下来的头部必须**先进待摘要集合**，那唯一一次摘要才盖得到它（见阻断③）。
  let resultMessages = [...head, ...finalKept];
  let tokensAfter = estimateMessageTokens(resultMessages);

  // 仍超 && 保留的是单消息事务 → 对保留事务做码点切。这一步必须在摘要**之前**：`split.folded`
  // （被切下来的头部）并入 `foldedMessages` 之后，下面**唯一一次**摘要才会把它一起折进
  // `foldedSummaryText`。若放在摘要之后，头部既不在 `messages` 也不在摘要里 ⇒ 又一次
  // 「内容被移除、没有替代物」（copilot 复审 #1044 阻断③）。
  if (tokensAfter > budgetTokens && transactions.length > 1) {
    const keptTx = transactions[transactions.length - 1];
    if (keptTx.length === 1) {
      const split = splitMessageTail(keptTx[0], transactionBudget);
      if (split !== null) {
        // 头部进**待摘要集合**（不是只塞进 `foldedPayload` 就完事）；本轮**只折了一半** ⇒ 记 partial。
        const roundOfKept = roundNumberByMessage.get(keptTx[0]);
        const wholeFromPartial = roundOfKept === undefined
          ? 0
          : foldedMessages.filter((m) => roundNumberByMessage.get(m) === roundOfKept).length;
        foldedMessages = [...foldedMessages, split.folded];
        partialRoundNumber = roundOfKept;
        if (Number.isSafeInteger(roundOfKept)) {
          partialBoundary = {
            round: /** @type {number} */ (roundOfKept),
            wholeMessages: wholeFromPartial,
            headChars: codePointsOf(split.folded),
          };
        }
        resultMessages = [...head, split.kept];
        tokensAfter = estimateMessageTokens(resultMessages);
      }
    }
  }

  // 折被拆掉的部分（chunkFoldPayload + rollingSummarize）——**一次**摘要覆盖**完整**的
  // `foldedMessages`（含上面可能刚并入的 `split.folded`）。不变式：`foldedSummaryText` 恒等于对
  // `foldedPayload` 的摘要 ⇒ 凡是离开 `messages` 的正文都在摘要里有替代物，不会二次丢内容。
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
      // 摘要失败 ⇒ **整体回滚**（copilot 复审 #1044 阻断①，同样覆盖阻断③的第二次切片）：被折的
      // 内容已经从 `messages` 里移除，却没有替代物，返回它就是把「静默丢失」换个位置再犯一次。
      // 返回 null = 这次拆轮没做成，调用方保持原消息不动 ⇒ 继续走「拆不动就让请求自己失败」那条路。
      return null;
    }
  }

  return account(
    { messages: resultMessages, foldedPayload: foldedMessages, foldedSummaryText, tokensAfter },
    { fullRoundNumbers, partialRoundNumber, ...(partialBoundary === undefined ? {} : { partialFolded: partialBoundary }) },
  );
}
