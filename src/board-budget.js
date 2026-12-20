// @ts-check
// issue #1195（里程碑 2）：折叠上下文预算的**窗口派生单点**——白板 0.5%（夹在 300–4000）与
// 摘要器输出上限（= max(1400, 白板上限 + 700)）都在这里算，三处使用点同源：
//   · `src/run-state.js`（`createDeterministicRunState` / `applyBoardUpdate` 的白板长度闸）；
//   · `src/compact/fold-llm.js`（`decideBoard` 的拒收闸 / 提示词里的 `≤N token` / 摘要输出默认上限）；
//   · `src/loop/orchestrator.js`（摘要那一发的 `maxTokens` 与上面两处的窗口来源）。
//
// 叶子模块：**零 import**（`run-state.js` 是底层模块，不许反向依赖 `src/compact/*` 的业务逻辑；
// 这里只是两条纯算术，放叶子谁都能引，也不会成环）。
//
// 窗口非正 / 非有限（宿主没给 `contextWindowTokens`）⇒ **逐字退回旧默认常量**（`boardBudgetTokensForWindow`
// 退 1500、`summaryMaxTokensForWindow` 退传入的 floor 即 1400）：没有窗口就无从按比例派生，
// 老调用方与老测试的形状不该因为这个 PR 变化。

/**
 * 白板预算的旧默认常量（261128 沿用的 1500）：**只在拿不到窗口时兜底**。
 * 同时是 `renderHistoryLayers` 的 `boardBudgetTokens` 缺省（那一格只用于报告，不裁 board）。
 */
export const DEFAULT_BOARD_BUDGET_TOKENS = 1500;

/**
 * 白板预算占窗口的比例（issue #1195：与历史层的 4% 同族，白板更小——它是常驻的「现状」块）。
 * issue #1200：0.3% → 0.4%——真机 heavy4/heavy5 复验，786 上限（256k）两次拒收真实白板 885 / 794 token。
 * issue #1202：0.4% → 0.5%——真机 heavy7 复验，1,048 上限（256k）拒收了 1,049 token 的白板（差 1 token）。
 */
export const BOARD_BUDGET_RATIO = 0.005;
/** 白板预算下界（小窗口也不许把白板压到写不下一条约束）。 */
export const BOARD_BUDGET_MIN_TOKENS = 300;
/** 白板预算上界（大窗口也不许把白板堆成一本账）。 */
export const BOARD_BUDGET_MAX_TOKENS = 4000;

/**
 * 摘要器输出上限里**白板之外**的固定开销：描述 500 token（`SUMMARIZER_DESCRIPTION_MAX_TOKENS`）
 * + 标题 20 + 余量 100 + 恢复提示/小节抬头等零头 80（issue #1195 拍板取整到 700）。
 */
export const SUMMARY_BOARD_OVERHEAD_TOKENS = 700;

/** @param {unknown} value @returns {boolean} */
function isUsableWindow(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * 归一白板上限：合法正数 ⇒ `clamp(floor(value), 300, 4000)`（与 {@link boardBudgetTokensForWindow}
 * 同一把夹子）；没给 / 非法 ⇒ `fallback`（缺省 {@link DEFAULT_BOARD_BUDGET_TOKENS} = 1500）。
 *
 * issue #1195（PR #1197 复审 N5）：`run-state.js` 的「白板上限」归一与 `fold-llm.js` 的
 * `normalizedBoardMaxTokens` 原本各写一份，谁都不夹逼、还各自硬编码一个 1500 ⇒ 直接传进来的
 * 越界值（比如 50000）在两个闸门里不同源，兜底常量也有两处会漂移。现在两处都调这一个函数。
 *
 * @param {unknown} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function normalizeBoardBudget(value, fallback = DEFAULT_BOARD_BUDGET_TOKENS) {
  if (!isUsableWindow(value)) return fallback;
  return Math.min(
    BOARD_BUDGET_MAX_TOKENS,
    Math.max(BOARD_BUDGET_MIN_TOKENS, Math.floor(/** @type {number} */ (value))),
  );
}

/**
 * 白板预算 = `clamp(floor(窗口 × 0.5%), 300, 4000)`。
 * 256k → 1310、128k → 655、512k → 2621、1M → 4000（被上界夹住）。
 * 窗口非正 / 非法 ⇒ 退回 {@link DEFAULT_BOARD_BUDGET_TOKENS}（旧默认常量）。
 *
 * @param {number | undefined} contextWindowTokens
 * @returns {number}
 */
export function boardBudgetTokensForWindow(contextWindowTokens) {
  if (!isUsableWindow(contextWindowTokens)) return DEFAULT_BOARD_BUDGET_TOKENS;
  return Math.min(
    BOARD_BUDGET_MAX_TOKENS,
    Math.max(
      BOARD_BUDGET_MIN_TOKENS,
      Math.floor(/** @type {number} */ (contextWindowTokens) * BOARD_BUDGET_RATIO),
    ),
  );
}

/**
 * 摘要器输出上限 = `max(floor, 白板上限 + 700)`：白板是整份输出的最后一段，输出上限小于
 * 「白板上限 + 描述 + 标题 + 余量」就会让模型写满再被剪回（issue #493 那条教训的同族）。
 * 白板上限非法 ⇒ 退回 `floor`。
 *
 * @param {number | undefined} boardBudgetTokens
 * @param {number} floor 旧默认值（`DEFAULT_SUMMARY_MAX_TOKENS` = 1400），由调用方传进来
 *   （不在本文件另抄一份，避免两处 1400 漂移）
 * @returns {number}
 */
export function summaryMaxTokensForBoardBudget(boardBudgetTokens, floor) {
  if (!isUsableWindow(boardBudgetTokens)) return floor;
  return Math.max(floor, Math.floor(/** @type {number} */ (boardBudgetTokens)) + SUMMARY_BOARD_OVERHEAD_TOKENS);
}

/**
 * 摘要器输出上限（按窗口）：`max(floor, clamp(floor(窗口 × 0.5%), 300, 4000) + 700)`。
 * 256k → 2010、128k → 1400（被 floor 兜住）、512k → 3321、1M → 4700。
 * 窗口非正 / 非法 ⇒ 退回 `floor`（旧默认 1400，**不放大**）。
 *
 * @param {number | undefined} contextWindowTokens
 * @param {number} floor
 * @returns {number}
 */
export function summaryMaxTokensForWindow(contextWindowTokens, floor) {
  if (!isUsableWindow(contextWindowTokens)) return floor;
  return summaryMaxTokensForBoardBudget(boardBudgetTokensForWindow(contextWindowTokens), floor);
}
