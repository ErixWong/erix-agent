// @ts-check
// 行表渲染（issue #1027 裁决）：一折一行，老的分组；确定性、零 LLM。
//
// 形状（用户定稿）：
//   #<seq>  HH:MM  第 <fromRound>–<toRound> 轮  <title>
//                 遗留：<遗留内容>    ← 有才写，没有就不写这行
//   折数多了：最老的每 GROUP_SIZE 折并成一行 `第 a–b 轮 · 共 n 折`
//
// 保留：按 seq 顺序 + 老的分组 + 覆盖不变量（不许丢折）。
// 预算：只用来决定「多少老折并成分组」。
// 已删：三档预算（60/30/10）、detailed 档塞 description、塌缩行、no_description_fit 降级阶梯。

import { estimateTokens } from "../tokens.js";

/**
 * @typedef {Object} HistoryFold
 * @property {number} seq 折叠序号（folds 按 seq 升序传入）
 * @property {number} fromRound 本折起始轮
 * @property {number} toRound 本折结束轮
 * @property {string} [title] 模型给的短标题
 * @property {string} [description] 本折日志正文（从中提取 ## 遗留）
 * @property {string} [legacy] `## 遗留` 节首行（issue #1159；优先于从 description 提取）
 * @property {string} [createdAt] ISO 时间戳（可选）
 */

/**
 * @typedef {Object} RenderHistoryLayersInput
 * @property {HistoryFold[]} [folds] 按 seq 升序
 * @property {string} [board] runs.board 整块
 * @property {number} [contextWindowTokens] 用于算 B
 * @property {number} [budgetTokens] 调用方给的上限
 * @property {number} [boardBudgetTokens] 默认 1500
 */

/**
 * @typedef {Object} RenderHistoryLayersResult
 * @property {string} text
 * @property {{
 *   board: { text: string, tokens: number, budgetTokens: number },
 *   rows: { entries: number, tokens: number },
 *   grouped: { entries: number, tokens: number },
 * }} layers
 * @property {number} budgetTokens
 * @property {boolean} cannotFit
 */

/** 白板预算默认值。 */
export const DEFAULT_BOARD_BUDGET_TOKENS = 1500;

/** cannotFit 时顶替历史层的说明行。 */
export const CANNOT_FIT_NOTE = "（历史层：预算装不下任何记录）";

/** 组内区间有缺口时的后缀。 */
export const GROUP_GAP_SUFFIX = "（不连续）";

const GROUP_SIZE = 10;

const WINDOW_RATIO = 0.025;
const ABSOLUTE_MAX_TOKENS = 1500;

/**
 * 一行的代价 = 行文本 + 结尾换行的 token 估算。
 * @param {string} line
 * @returns {number}
 */
function lineCost(line) {
  return estimateTokens(`${line}\n`);
}

/**
 * 从 description 里提取 `## 遗留` 节的内容（首行）。
 * @param {string|null|undefined} description
 * @returns {string|null}
 */
function extractLegacy(description) {
  if (typeof description !== "string" || description === "") return null;
  const match = description.match(/## 遗留\n([\s\S]*?)(?=\n## |\n白板|$)/);
  if (!match) return null;
  const content = match[1].trim();
  if (content === "" || content === "本折无具体事务") return null;
  // 取首行
  const firstLine = content.split("\n")[0].trim();
  return firstLine !== "" ? firstLine : null;
}

/**
 * 从 ISO 时间串提取 HH:MM（UTC）。
 * @param {string|null|undefined} createdAt
 * @returns {string|null}
 */
function formatTime(createdAt) {
  if (typeof createdAt !== "string" || createdAt === "") return null;
  const match = createdAt.match(/T(\d{2}:\d{2})/);
  return match ? match[1] : null;
}

/**
 * 渲染一折的行文本（可能含遗留行）。
 * @param {HistoryFold} fold
 * @returns {string}
 */
function rowLine(fold) {
  const time = formatTime(fold.createdAt);
  let line = `#${fold.seq}`;
  if (time) line += `  ${time}`;
  line += `  第 ${fold.fromRound}–${fold.toRound} 轮`;
  // ⚠ `title` 列**只有语义折才写**（`toFoldRecord` 的判据是 `origin === "semantic"`）⇒ 机械折
  // 那行没有「干了啥」。**不许**在这里从 `description` 现算：机械折 / 宿主折的 `description`
  // 就是**增量正文**（`increment.text`），拿它首行当标题等于把宿主写的正文漏进模型上下文
  // ——`#566-5` 的哨兵断言正是拦这个（实测：现算会让 `HOST_INCREMENT_SENTINEL` 出现在请求里）。
  // 正确落点在**写入点**（`toFoldRecord` 决定 `title` 列写不写），不是渲染时猜。
  if (fold.title) line += `  ${fold.title}`;
  const legacy = typeof fold.legacy === "string" && fold.legacy.trim() !== ""
    ? fold.legacy.trim()
    : extractLegacy(fold.description);
  if (legacy !== null) {
    line += `\n              遗留：${legacy}`;
  }
  return line;
}

/**
 * 组行：`第 a–b 轮 · 共 n 折`；组内区间不连续 ⇒ 追加 `（不连续）`。
 *
 * issue #1032 复审②：范围与缺口都不许按「首尾折 + 区间长度求和」判——
 *   · 范围取组内 `fromRound` 的**最小值** / `toRound` 的**最大值**（`seq` 相同或轮次乱序时，
 *     首尾折会写出 `第 5–2 轮` 这种倒挂范围）；
 *   · 缺口按区间**并集**判（求和被重叠抵消：`1–2, 2–3, 5–6` 长度和 = 6 = span ⇒ 漏报连续）。
 *
 * @param {HistoryFold[]} group
 * @returns {string}
 */
function groupLine(group) {
  let fromRound = group[0].fromRound;
  let toRound = group[0].toRound;
  /** @type {Array<[number, number]>} */
  const intervals = [];
  for (const fold of group) {
    if (fold.fromRound < fromRound) fromRound = fold.fromRound;
    if (fold.toRound > toRound) toRound = fold.toRound;
    intervals.push([fold.fromRound, fold.toRound]);
  }
  // 并集长度：按起点排序后合并**相接或重叠**的区间（相接 `[1,2]`+`[3,4]` 连续，不是缺口）。
  intervals.sort((a, b) => a[0] - b[0]);
  let union = 0;
  let curFrom = intervals[0][0];
  let curTo = intervals[0][1];
  for (let i = 1; i < intervals.length; i += 1) {
    const next = intervals[i];
    if (next[0] <= curTo + 1) {
      if (next[1] > curTo) curTo = next[1];
    } else {
      union += curTo - curFrom + 1;
      curFrom = next[0];
      curTo = next[1];
    }
  }
  union += curTo - curFrom + 1;
  const span = toRound - fromRound + 1;
  const gap = union !== span ? GROUP_GAP_SUFFIX : "";
  return `第 ${fromRound}–${toRound} 轮 · 共 ${group.length} 折${gap}`;
}

/**
 * @param {HistoryFold[]} folds
 * @returns {HistoryFold[][]}
 */
function chunkGroups(folds) {
  /** @type {HistoryFold[][]} */
  const groups = [];
  for (let g = 0; g < folds.length; g += GROUP_SIZE) {
    groups.push(folds.slice(g, g + GROUP_SIZE));
  }
  return groups;
}

/**
 * 渲染行表历史（白板 + 行表 + 分组行），确定性、零 LLM。
 *
 * @param {RenderHistoryLayersInput} input
 * @returns {RenderHistoryLayersResult}
 */
export function renderHistoryLayers(input) {
  const rawFolds = Array.isArray(input.folds) ? input.folds : [];
  const folds = rawFolds;

  // 白板
  const boardBudgetTokens = Number.isSafeInteger(input.boardBudgetTokens)
    && /** @type {number} */ (input.boardBudgetTokens) > 0
    ? input.boardBudgetTokens
    : DEFAULT_BOARD_BUDGET_TOKENS;
  const board = typeof input.board === "string" ? input.board : "";

  // 预算
  const capTokens = input.budgetTokens !== undefined && Number.isFinite(input.budgetTokens)
    ? Math.max(0, Math.floor(/** @type {number} */ (input.budgetTokens)))
    : undefined;
  const windowBudgetTokens = Number.isSafeInteger(input.contextWindowTokens)
    && /** @type {number} */ (input.contextWindowTokens) > 0
    ? Math.min(
      Math.floor(/** @type {number} */ (input.contextWindowTokens) * WINDOW_RATIO),
      ABSOLUTE_MAX_TOKENS,
    )
    : ABSOLUTE_MAX_TOKENS;
  const budgetTokens = capTokens === undefined
    ? windowBudgetTokens
    : Math.min(windowBudgetTokens, capTokens);

  // ── 算法：从最新折往回，逐条塞行；装不下则老的分组。
  // 组行装不下时从行表最老端借预算（被借出的折退回待分组池），重算。
  // 行表全空了组行还装不下 ⇒ cannotFit。

  /** @type {Array<{ line: string, cost: number }>} 最新在前 */
  const rowsNewestFirst = [];
  {
    let used = 0;
    for (let i = folds.length - 1; i >= 0; i -= 1) {
      const fold = folds[i];
      const line = rowLine(fold);
      const cost = lineCost(line);
      if (used + cost > budgetTokens) break;
      used += cost;
      rowsNewestFirst.push({ line, cost });
    }
  }

  /** @type {string[]} */
  let rowLines = [];
  let rowTokens = 0;
  /** @type {string[]} */
  let groupedLines = [];
  let groupedTokens = 0;
  let cannotFit = false;

  let kept = rowsNewestFirst.length;
  for (;;) {
    rowLines = rowsNewestFirst.slice(0, kept).map((item) => item.line).reverse();
    rowTokens = rowsNewestFirst.slice(0, kept).reduce((sum, item) => sum + item.cost, 0);
    // 剩余折 = folds[0..(folds.length - kept - 1)]
    const restCount = folds.length - kept;
    const rest = folds.slice(0, restCount);
    /** @type {Array<{ line: string, cost: number }>} */
    const groupItems = chunkGroups(rest).map((group) => {
      const line = groupLine(group);
      return { line, cost: lineCost(line) };
    });
    const groupTotal = groupItems.reduce((sum, item) => sum + item.cost, 0);

    // 组行预算 = 总预算 - 行表已用。issue #1032 复审①：这里**不许**再加被移出行的代价（旧写法
    // `+ freed`）——`rowTokens` 已经只算留下的行，`budgetTokens - rowTokens` 就是全部可用空间，再加一次
    // `freed` 等于把同一笔空间算两遍；实测 60 折每格都超预算（rows 250 + grouped 64 > 300，以及
    // 414 > 400、813 > 800），后果是整块被降级成 `CANNOT_FIT_NOTE`（细节全丢）。
    // 不变量：`rows.tokens + grouped.tokens <= budgetTokens`（判据：history-render 测试的随机折集格）。
    const groupAvail = budgetTokens - rowTokens;
    if (groupTotal <= groupAvail) {
      groupedLines = groupItems.map((item) => item.line);
      groupedTokens = groupTotal;
      break;
    }
    if (kept > 0) {
      kept -= 1;
      continue;
    }

    // 行表全空了，组行还装不下 ⇒ cannotFit
    groupedLines = [];
    groupedTokens = 0;
    cannotFit = folds.length > 0;
    break;
  }

  // ── 拼装：白板在前，空行，历史行按轮次升序（分组行最老 → 行表最新）。
  /** @type {string[]} */
  const parts = [];
  if (board.length > 0) parts.push(board);
  const historyLines = [...groupedLines, ...rowLines];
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
      rows: { entries: rowLines.length, tokens: rowTokens },
      grouped: { entries: groupedLines.length, tokens: groupedTokens },
    },
    budgetTokens,
    cannotFit,
  };
}
