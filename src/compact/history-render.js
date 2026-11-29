// @ts-check
// 形状稿 §3.1–3.5（docs/design/2026-11-27-context-and-fold-shape.md）：四层历史渲染。
// 纯函数 + 判据，零 LLM、零 npm 依赖；不接线（orchestrator / 策略不 import 本文件，直到后续切片）。
//
// 关键性质（§3.1「不重写」）：同一批 folds + 同一个预算 ⇒ 同一输出（确定性）。
// 每折日志行只在渲染时现拼，旧折的内容永不被改写或再摘要。
//
// 三档预算（§3.2 / §3.3）：B = floor(窗口 × 2.5%)；详细日志 60%、遥远的回忆 30%、分组行余额。
// §3.1「越近越详细」+ §3.2「从最新一折往回：①60%B 给 description ②30%B 给 title ③剩下给分组行」
// 读作**一次往回走、切成三段互不重叠**：每个折至多进一层。
// 不变量：每个折的 (fromRound, toRound) 在 text 里至多出现一次。
//
// 与形状稿的两处已知偏差（详见工单回报）：
//   ① 分组行格式用工单口径 `第 a–b 轮 · 共 n 折`（文档 §3.2 草图 `第 a–b 折 · <首折 title>` 在
//      title 缺失时无定义）；
//   ② §3.5 的「按 0.9B 渲染 + provider 报超窗降一档重试」属于调用方/编排层职责，本纯函数不做。

import { estimateTokens } from "../tokens.js";

/**
 * @typedef {Object} HistoryFold
 * @property {number} seq 折叠序号（folds 按 seq 升序传入）
 * @property {number} fromRound 本折起始轮
 * @property {number} toRound 本折结束轮
 * @property {string} [title] 模型给的短标题；没给就是 undefined（§3.4 硬前提 1：不许顶替）
 * @property {string} description 本折日志（自解释）
 */

/**
 * @typedef {Object} RenderHistoryLayersInput
 * @property {HistoryFold[]} [folds] 按 seq 升序
 * @property {string} [board] runs.board 整块；上限由调用方控制，本函数不裁
 * @property {number} contextWindowTokens 用于算 B
 * @property {number} [boardBudgetTokens] 默认 1500，**只用于报告**（layers.board.budgetTokens），不裁 board
 */

/**
 * @typedef {Object} RenderHistoryLayersResult
 * @property {string} text 白板在前、历史层在后，两者之间一个空行
 * @property {{
 *   board: { text: string, tokens: number, budgetTokens: number },
 *   detailed: { entries: number, tokens: number },
 *   distant: { entries: number, tokens: number },
 *   grouped: { entries: number, tokens: number },
 * }} layers 各档只报告**实际渲染进 text** 的量
 * @property {number} budgetTokens B
 * @property {undefined | "no_description_fit" | "grouped_only"} degradeReason
 * @property {boolean} cannotFit 连一条分组行都装不下
 */

/** 白板预算默认值（§3.3：固定 1500 token，不随窗口缩放）。 */
export const DEFAULT_BOARD_BUDGET_TOKENS = 1500;

/** cannotFit 时顶替历史层的说明行（§3.5：不许静默零历史）。 */
export const CANNOT_FIT_NOTE = "（历史层：预算装不下任何记录）";

const GROUP_SIZE = 10;

/**
 * 一行的代价 = 行文本 + 结尾换行的 token 估算。
 * 每行**整条**装，装不下就换下一档（§3.5「降档，不夹断」）。
 *
 * @param {string} line
 * @returns {number}
 */
function lineCost(line) {
  return estimateTokens(`${line}\n`);
}

/**
 * @param {HistoryFold} fold
 * @returns {string}
 */
function detailedLine(fold) {
  const head = `第 ${fold.fromRound}–${fold.toRound} 轮`;
  // title 缺失（undefined / 空串）⇒ 无标题形态；**不许**拿 description 首行顶替（§3.4 硬前提 1）。
  return fold.title ? `${head} · ${fold.title}：${fold.description}` : `${head}：${fold.description}`;
}

/**
 * @param {HistoryFold} fold
 * @returns {string}
 */
function titleLine(fold) {
  return `第 ${fold.fromRound}–${fold.toRound} 轮 · ${fold.title}`;
}

/**
 * 渲染四层历史（白板 + 分组行 + 遥远的回忆 + 详细日志），确定性、零 LLM。
 *
 * @param {RenderHistoryLayersInput} input
 * @returns {RenderHistoryLayersResult}
 */
export function renderHistoryLayers(input) {
  const folds = Array.isArray(input.folds) ? input.folds : [];
  const board = typeof input.board === "string" ? input.board : "";
  const boardBudgetTokens = input.boardBudgetTokens ?? DEFAULT_BOARD_BUDGET_TOKENS;

  const budgetTokens = Math.floor(input.contextWindowTokens * 0.025);
  const detailedBudget = Math.floor(budgetTokens * 0.6);
  const distantBudget = Math.floor(budgetTokens * 0.3);
  const groupedBudget = budgetTokens - detailedBudget - distantBudget;

  // 三段互不重叠：i 是单一游标，从最新一折往回单向走，每折只会被一段认领。
  let i = folds.length - 1;

  // ── 段 1（详细日志）：从最新一折往回，每条整条塞，装不下就停（不夹断、不跳条）。
  /** @type {string[]} */
  const detailedReversed = [];
  let detailedTokens = 0;
  for (; i >= 0; i -= 1) {
    const line = detailedLine(folds[i]);
    const cost = lineCost(line);
    if (detailedTokens + cost > detailedBudget) break;
    detailedTokens += cost;
    detailedReversed.push(line);
  }
  const detailedLines = detailedReversed.reverse();

  // ── 段 2（遥远的回忆）：只给带 title 的折；走到无 title 的折**就停**——梯度必须从最新端
  // 连续，跳过它去捞更老的折会在段 1 与段 2 之间留出空洞，且该折没别处可去（§3.4 硬前提 1）。
  /** @type {string[]} */
  const titleReversed = [];
  let titleTokens = 0;
  for (; i >= 0; i -= 1) {
    const fold = folds[i];
    if (typeof fold.title !== "string" || fold.title.length === 0) break;
    const line = titleLine(fold);
    const cost = lineCost(line);
    if (titleTokens + cost > distantBudget) break;
    titleTokens += cost;
    titleReversed.push(line);
  }
  const titleLines = titleReversed.reverse();

  // ── 段 3（分组行）：剩下的全部折 folds[0..i]，每 GROUP_SIZE 折一组；从最新组往回塞，
  // 装不下就停 ⇒ 从**最老**的组开始丢，只保最新的若干组。
  const rest = folds.slice(0, i + 1);
  /** @type {HistoryFold[][]} */
  const groups = [];
  for (let g = 0; g < rest.length; g += GROUP_SIZE) {
    groups.push(rest.slice(g, g + GROUP_SIZE));
  }
  /** @type {string[]} */
  const groupLinesNewestFirst = [];
  let groupedTokens = 0;
  for (let g = groups.length - 1; g >= 0; g -= 1) {
    const group = groups[g];
    const line = `第 ${group[0].fromRound}–${group[group.length - 1].toRound} 轮 · 共 ${group.length} 折`;
    const cost = lineCost(line);
    if (groupedTokens + cost > groupedBudget) break;
    groupedTokens += cost;
    groupLinesNewestFirst.push(line);
  }
  const groupedLines = groupLinesNewestFirst.reverse();

  // ── 降级判定（§3.5，互斥回退）：详细日志空 ⇒ 只给 title；title 也空 ⇒ 只给分组行；分组也空 ⇒ cannotFit。
  /** @type {undefined | "no_description_fit" | "grouped_only"} */
  let degradeReason = undefined;
  let cannotFit = false;
  if (folds.length > 0 && detailedLines.length === 0) {
    if (titleLines.length === 0) {
      if (groupedLines.length === 0) {
        cannotFit = true;
      } else {
        degradeReason = "grouped_only";
      }
    } else {
      degradeReason = "no_description_fit";
    }
  }

  // ── 互斥回退下被略过的档，报告里记 0（layers 报告的是 text 里实际有什么）。
  let renderedGrouped = groupedLines;
  let renderedGroupedTokens = groupedTokens;
  let renderedTitle = titleLines;
  let renderedTitleTokens = titleTokens;
  let renderedDetailed = detailedLines;
  let renderedDetailedTokens = detailedTokens;
  if (cannotFit) {
    renderedGrouped = [];
    renderedGroupedTokens = 0;
  } else if (degradeReason === "no_description_fit") {
    renderedGrouped = [];
    renderedGroupedTokens = 0;
  }

  // ── 拼装：白板在前，空行，历史层按轮次升序（分组行最老 → 遥远的回忆 → 详细日志最新）。
  /** @type {string[]} */
  const parts = [];
  if (board.length > 0) parts.push(board);
  const historyLines = [...renderedGrouped, ...renderedTitle, ...renderedDetailed];
  if (historyLines.length > 0) {
    parts.push(historyLines.join("\n"));
  } else if (cannotFit) {
    parts.push(CANNOT_FIT_NOTE);
  }
  const text = parts.join("\n\n");

  return {
    text,
    layers: {
      board: {
        text: board,
        tokens: board.length > 0 ? estimateTokens(board) : 0,
        budgetTokens: boardBudgetTokens,
      },
      detailed: { entries: renderedDetailed.length, tokens: renderedDetailedTokens },
      distant: { entries: renderedTitle.length, tokens: renderedTitleTokens },
      grouped: { entries: renderedGrouped.length, tokens: renderedGroupedTokens },
    },
    budgetTokens,
    degradeReason,
    cannotFit,
  };
}
