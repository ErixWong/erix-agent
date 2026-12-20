// @ts-check
// 形状稿 §3.1–3.5（docs/design/2026-11-27-context-and-fold-shape.md）：四层历史渲染。
// 纯函数 + 判据，零 LLM、零 npm 依赖；不接线（orchestrator / 策略不 import 本文件，直到后续切片）。
//
// 关键性质（§3.1「不重写」）：同一批 folds + 同一个预算 ⇒ 同一输出（确定性）。
// 每折日志行只在渲染时现拼，旧折的内容永不被改写或再摘要。
//
// 三档预算（§3.2 / §3.3）：B = min(floor(窗口 × 4%), 32000)；详细日志 60%、遥远的回忆 30%、分组行余额。
// §3.1「越近越详细」+ §3.2「从最新一折往回：①60%B 给 description ②30%B 给 title ③剩下给分组行」
// 读作**一次往回走、切成三段互不重叠**：每个折至多进一层。
//
// **硬不变量（§3.4 硬前提 4「必须有分组行」+ 工单 261129-02 ①）：每个折恰好出现一次。**
// 「至多一次」不够——老折无声消失意味着模型以为自己只看到那些折。所以分组行**先保**：
// 组行装不进 grouped 余额时，**从详细段末尾（最老的那条）借预算**，被借出的折退回待分组池，
// 直到组行装得下或详细段空；详细段空了还装不下 ⇒ 把 title 层的预算也让给组行、退化成**一条
// 塌缩行**（`第 首–末 轮 · 共 n 折（预算不足，未展开）`）兜住全部折 ⇒ 硬不变量「cannotFit 或全覆盖」
// 成立（工单 261129-02：旧路径「只保最新 1 组」会丢更老的组）；连塌缩行都装不下 ⇒ cannotFit。
//
// §3.5 的降级顺序第一档「最新一条 description」= **只给正文、不给 title**（工单 ②）：
// 带 title 的完整行装不下时，再试一次 `第 a–b 轮：<description>`；装上它之后详细段就此结束
// （梯度不许在降级形态之后又跳回完整形态），更老的折继续走 title 段。
//
// §1.5：真实折叠区间**可能有口子**（真机现场 `1–5, 6–6, 8–8, 9–14`，第 7 轮没折）。组行写
// `第 a–b 轮` 会被读成连续覆盖，所以组内不连续时加后缀 `（不连续）`（工单 ③）。
//
// 输入归一化（工单 ④）：`description` 空串/纯空白 ⇒ 当作没有正文（这种折只能走 title 行，
// 不许渲染出 `第 a–b 轮：` 这种空壳）；`title` 纯空白 ⇒ 当作没有 title（走无标题形态，且不进
// title 层）。只判空白、不裁剪内容（不重写原则）。
//
// 与形状稿的两处已知偏差（详见工单回报）：
//   ① 分组行格式用工单口径 `第 a–b 轮 · 共 n 折`（文档 §3.2 草图 `第 a–b 折 · <首折 title>` 在
//      title 缺失时无定义）；
//   ② §3.5 的「按 0.9B 渲染 + provider 报超窗降一档重试」属于调用方/编排层职责，本纯函数不做。
//
// **不采纳** copilot 建议「title 段遇无 title 改 continue」：`rest = folds[0..j]` 的游标已经越过
// 那个折，continue 会让它**同时**掉出 title 段和待分组池 ⇒ 直接消失，比「停下来让它进组行」更糟。
// ①落地之后这条不再有争议：任何没进 detailed/title 的折都由组行兜住。

import { estimateTokens } from "../tokens.js";
// issue #1195：白板预算的派生单点与旧默认常量都在叶子模块 `src/board-budget.js`（`run-state.js`
// 也要引它，所以不能只住在 `src/compact/*`）。`DEFAULT_BOARD_BUDGET_TOKENS` 从本文件转出，兼容者不变。
import { DEFAULT_BOARD_BUDGET_TOKENS } from "../board-budget.js";

export { DEFAULT_BOARD_BUDGET_TOKENS, boardBudgetTokensForWindow } from "../board-budget.js";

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
 * @property {number} [budgetTokens] issue #1012（预算口径统一）：调用方给的**上限**，通常是插入点的
 *   剩余预算（`budgetTokens − tokensBeforeSummary`）。给了 ⇒ `B = min(floor(窗口 × 4%), 该值)`，
 *   **非正数视为 0**（不是「回退窗口口径」：回退会把装不下的块照样渲染出来）。不给 ⇒ 逐字保持
 *   今天的窗口口径。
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

/** cannotFit 时顶替历史层的说明行（§3.5：不许静默零历史）。 */
export const CANNOT_FIT_NOTE = "（历史层：预算装不下任何记录）";

/** 组内区间有缺口时的后缀（§1.5：不许让 `第 a–b 轮` 暗示连续覆盖）。 */
export const GROUP_GAP_SUFFIX = "（不连续）";

const GROUP_SIZE = 10;

/**
 * issue #1195：窗口比例是历史层预算的**上界**（不是唯一口径）——小窗口按比例，大窗口被绝对上界夹住。
 * 4%：256k → 10,485；128k → 5,242；512k → 20,971（`Math.floor` 实值；旧 2.5% 会让 256k 窗口
 * 的历史层只有 6,553，折叠越多越装不下摘要，等于把折叠的收益还给上下文）。
 */
const WINDOW_RATIO = 0.04;
/**
 * issue #1195：历史层绝对上界，从 1500 提到 32000——它**只挡极端大窗口**（1M → 41,943 被夹到 32000），
 * 不再是「小窗口中途就封顶」的那道墙。常驻文本的护栏交给插入点剩余预算（`budgetTokens` 收窄）。
 */
const ABSOLUTE_MAX_TOKENS = 32000;
/**
 * 拿不到窗口（非正 / 非安全整数）时的兜底：**旧行为的 1500**（PR #1197 复审 N7）。绝对不能
 * 退到 `ABSOLUTE_MAX_TOKENS`（32000）——那是把无窗口兜底放大 21 倍，小窗口/无窗口的老调用方
 * 会突然多拿 3 万字的历史层。
 */
const FALLBACK_WINDOW_BUDGET_TOKENS = 1500;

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
 * 归一化（工单 ④）：空串 / 纯空白 ⇒ 没有这一项；非空白内容**原样保留**（不重写）。
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeText(value) {
  if (typeof value !== "string") return null;
  return value.trim().length === 0 ? null : value;
}

/**
 * @param {HistoryFold & { description: string | null, title: string | null }} fold
 * @param {string | null} title 传 null 走 §3.5 首级降级的「只给正文」形态
 * @returns {string}
 */
function detailedLine(fold, title) {
  const head = `第 ${fold.fromRound}–${fold.toRound} 轮`;
  // title 缺失（undefined / 空串 / 纯空白）⇒ 无标题形态；**不许**拿 description 首行顶替（§3.4 硬前提 1）。
  return title ? `${head} · ${title}：${fold.description}` : `${head}：${fold.description}`;
}

/**
 * @param {HistoryFold & { description: string | null, title: string | null }} fold
 * @returns {string}
 */
function titleLine(fold) {
  return `第 ${fold.fromRound}–${fold.toRound} 轮 · ${fold.title}`;
}

/**
 * 组行：`第 a–b 轮 · 共 n 折`；组内区间不连续 ⇒ 追加 `（不连续）`（工单 ③）。
 * 判据：组内各折覆盖的轮数之和 === 首尾跨度 ⇒ 无缺口。
 *
 * @param {Array<HistoryFold & { description: string | null, title: string | null }>} group
 * @returns {string}
 */
function groupLine(group) {
  const first = group[0];
  const last = group[group.length - 1];
  let covered = 0;
  for (const fold of group) covered += fold.toRound - fold.fromRound + 1;
  const span = last.toRound - first.fromRound + 1;
  const gap = covered !== span ? GROUP_GAP_SUFFIX : "";
  return `第 ${first.fromRound}–${last.toRound} 轮 · 共 ${group.length} 折${gap}`;
}

/**
 * @param {Array<HistoryFold & { description: string | null, title: string | null }>} folds
 * @returns {Array<Array<HistoryFold & { description: string | null, title: string | null }>>}
 */
function chunkGroups(folds) {
  /** @type {Array<Array<HistoryFold & { description: string | null, title: string | null }>>} */
  const groups = [];
  for (let g = 0; g < folds.length; g += GROUP_SIZE) {
    groups.push(folds.slice(g, g + GROUP_SIZE));
  }
  return groups;
}

/**
 * 塌缩行：组行也装不下时的**最后兜底**——用一条行覆盖全部未渲染的折（工单 261129-02）。
 * 形如 `第 <首折起>–<末折止> 轮 · 共 <n> 折（预算不足，未展开）`。首尾跨度是**超集**（含缺口），
 * 所以这一行覆盖 rest 里每个折的每个轮次 ⇒ 硬不变量「cannotFit 或全覆盖」成立。
 * 这条取代旧路径「只保最新 1 组、丢掉更老的组」——那条是丢折，正是本切片要修的病。
 *
 * @param {Array<HistoryFold & { description: string | null, title: string | null }>} rest 未渲染的折（升序，非空）
 * @returns {string}
 */
function collapseLine(rest) {
  const first = rest[0];
  const last = rest[rest.length - 1];
  return `第 ${first.fromRound}–${last.toRound} 轮 · 共 ${rest.length} 折（预算不足，未展开）`;
}

/**
 * 渲染四层历史（白板 + 分组行 + 遥远的回忆 + 详细日志），确定性、零 LLM。
 *
 * @param {RenderHistoryLayersInput} input
 * @returns {RenderHistoryLayersResult}
 */
export function renderHistoryLayers(input) {
  const rawFolds = Array.isArray(input.folds) ? input.folds : [];
  /** @type {Array<HistoryFold & { description: string | null, title: string | null }>} */
  const folds = rawFolds.map((fold) => ({
    ...fold,
    title: normalizeText(fold.title),
    description: normalizeText(fold.description),
  }));
  const board = typeof input.board === "string" ? input.board : "";
  const boardBudgetTokens = input.boardBudgetTokens ?? DEFAULT_BOARD_BUDGET_TOKENS;

  // issue #1012（预算口径统一）：`B` 的上限可以由调用方收窄到「插入点还剩多少预算」，于是渲染器
  // 与插入点用**同一条口径**——#1018 复审那两条口径不一致的代价：要么绕过闸门把正文挤给安全层，
  // 要么留下旧块。没给 `budgetTokens` 时逐字保持今天的窗口口径（现有金样不受影响）。
  const capTokens = Number.isFinite(input.budgetTokens)
    ? Math.max(0, Math.floor(/** @type {number} */ (input.budgetTokens)))
    : undefined;
  // 窗口不是正安全整数 ⇒ **不能**让它算出 `NaN`（`Math.min(NaN, 1500)` 仍是 `NaN`，
  // 下游所有 `tokens <= budget` 判定恒假 ⇒ 标题层会失去预算约束）。渲染器的契约要求
  // `contextWindowTokens` 必填，但纯函数不该靠调用方守约：拿不到就退到旧行为兜底 1500
  //（PR #1197 复审 N7：不能退 `ABSOLUTE_MAX_TOKENS`，那是把兜底放大 21 倍）。
  const windowBudgetTokens = Number.isSafeInteger(input.contextWindowTokens)
    && /** @type {number} */ (input.contextWindowTokens) > 0
    ? Math.min(
      Math.floor(/** @type {number} */ (input.contextWindowTokens) * WINDOW_RATIO),
      ABSOLUTE_MAX_TOKENS,
    )
    : FALLBACK_WINDOW_BUDGET_TOKENS;
  const budgetTokens = capTokens === undefined
    ? windowBudgetTokens
    : Math.min(windowBudgetTokens, capTokens);
  const detailedBudget = Math.floor(budgetTokens * 0.6);
  const distantBudget = Math.floor(budgetTokens * 0.3);
  const groupedBudget = budgetTokens - detailedBudget - distantBudget;

  // ── 段 1（详细日志）：从最新一折往回，每条整条塞，装不下就**停**（不夹断、不跳条）。
  // 无正文（④）⇒ 当场停，这种折退回待分组池走 title 行；带 title 的完整行装不下 ⇒ 再试一次
  // 「只给正文」的降级形态（§3.5 第一档），装上它之后详细段结束（②）。
  /** @type {Array<{ line: string, cost: number, degraded: boolean }>} 最新在前 */
  const detailedNewestFirst = [];
  {
    let used = 0;
    for (let i = folds.length - 1; i >= 0; i -= 1) {
      const fold = folds[i];
      if (fold.description === null) break; // ④ 无正文 ⇒ 不许渲染 `第 a–b 轮：` 空壳
      /** @type {{ line: string, cost: number, degraded: boolean } | null} */
      let candidate = null;
      if (fold.title !== null) {
        const full = detailedLine(fold, fold.title);
        const fullCost = lineCost(full);
        if (used + fullCost <= detailedBudget) {
          candidate = { line: full, cost: fullCost, degraded: false };
        } else {
          // ② §3.5 第一级降级：最新一条 description（只给正文，不给 title）。
          const bare = detailedLine(fold, null);
          const bareCost = lineCost(bare);
          if (used + bareCost <= detailedBudget) candidate = { line: bare, cost: bareCost, degraded: true };
        }
      } else {
        const bare = detailedLine(fold, null);
        const bareCost = lineCost(bare);
        if (used + bareCost <= detailedBudget) candidate = { line: bare, cost: bareCost, degraded: false };
      }
      if (candidate === null) break;
      used += candidate.cost;
      detailedNewestFirst.push(candidate);
      if (candidate.degraded) break; // ② 降级形态收尾即止：梯度不许在降级形态后又跳回完整形态
    }
  }

  // ── ① 分组行先保：组行装不下就从详细段**最老**的一端借预算，借出的折退回待分组池，重算。
  /** @type {string[]} */
  let detailedLines = [];
  let detailedTokens = 0;
  /** @type {string[]} */
  let titleLines = [];
  let titleTokens = 0;
  /** @type {string[]} */
  let groupedLines = [];
  let groupedTokens = 0;
  let cannotFit = false;

  let kept = detailedNewestFirst.length;
  for (;;) {
    // 借出的折退回池里 ⇒ 详细段留 newest-first 的前 kept 条（即最老的若干条被挪走）。
    detailedLines = detailedNewestFirst.slice(0, kept).map((item) => item.line).reverse();
    detailedTokens = detailedNewestFirst.slice(0, kept).reduce((sum, item) => sum + item.cost, 0);
    let freed = 0;
    for (let k = kept; k < detailedNewestFirst.length; k += 1) freed += detailedNewestFirst[k].cost;

    // ── 段 2（遥远的回忆）：只给带 title 的折；走到无 title 的折**就停**——梯度必须从最新端
    // 连续，跳过它去捞更老的折会在段 1 与段 2 之间留出空洞，而 rest 的游标已经越过它，
    // 那个折会**同时**掉出两段直接消失（比停下来更糟，见文件头「不采纳」注）。
    /** @type {string[]} */
    const titleReversed = [];
    titleTokens = 0;
    let j = folds.length - 1 - kept;
    for (; j >= 0; j -= 1) {
      const fold = folds[j];
      if (fold.title === null) break;
      const line = titleLine(fold);
      const cost = lineCost(line);
      if (titleTokens + cost > distantBudget) break;
      titleTokens += cost;
      titleReversed.push(line);
    }
    titleLines = titleReversed.reverse();

    // ── 段 3（分组行）：剩下的全部折 folds[0..j]，每 GROUP_SIZE 折一组，最老在前，**全都要**。
    const rest = folds.slice(0, j + 1);
    /** @type {Array<{ line: string, cost: number }>} */
    const groupItems = chunkGroups(rest).map((group) => {
      const line = groupLine(group);
      return { line, cost: lineCost(line) };
    });
    const groupTotal = groupItems.reduce((sum, item) => sum + item.cost, 0);

    if (groupTotal <= groupedBudget + freed) {
      groupedLines = groupItems.map((item) => item.line);
      groupedTokens = groupTotal;
      break;
    }
    if (kept > 0) {
      kept -= 1; // 借最老的一条详细行的预算，重算 rest / 组行
      continue;
    }

    // ── 详细段空了、组行还是装不下 ⇒ title 层的预算也让给组行，改成**一条塌缩行**兜住全部未渲染的折
    // （放弃 detailed 与 title 后未渲染 = 全部 folds）；连塌缩行都装不下 ⇒ cannotFit（显式失败，不静默丢折，§3.5）。
    // 不再走旧的「只保最新 1 组」——那条会丢掉更老的组（丢折），正是本切片要修的病。
    titleLines = [];
    titleTokens = 0;
    const avail = groupedBudget + distantBudget + freed;
    if (folds.length > 0) {
      const line = collapseLine(folds);
      const cost = lineCost(line);
      if (cost <= avail) {
        groupedLines = [line];
        groupedTokens = cost;
        break;
      }
    }
    groupedLines = [];
    groupedTokens = 0;
    cannotFit = folds.length > 0;
    break;
  }

  // ── 降级判定（§3.5，互斥回退）：详细日志空 ⇒ 只给 title；title 也空 ⇒ 只给分组行；分组也空 ⇒ cannotFit。
  /** @type {undefined | "no_description_fit" | "grouped_only"} */
  let degradeReason = undefined;
  if (!cannotFit && folds.length > 0 && detailedLines.length === 0) {
    degradeReason = titleLines.length > 0 ? "no_description_fit" : "grouped_only";
  }

  // ── 拼装：白板在前，空行，历史层按轮次升序（分组行最老 → 遥远的回忆 → 详细日志最新）。
  /** @type {string[]} */
  const parts = [];
  if (board.length > 0) parts.push(board);
  const historyLines = [...groupedLines, ...titleLines, ...detailedLines];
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
      detailed: { entries: detailedLines.length, tokens: detailedTokens },
      distant: { entries: titleLines.length, tokens: titleTokens },
      grouped: { entries: groupedLines.length, tokens: groupedTokens },
    },
    budgetTokens,
    degradeReason,
    cannotFit,
  };
}
