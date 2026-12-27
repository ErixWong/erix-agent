// issue #1234（D5b）：两个**一次性配额**的账本侧证据 —— resume 判据从「只读快照」改成「账本 OR 快照」。
//
// 两个配额：guard 补跑 / 交付物补齐共用的 `guardExtensionUsed`（写者 `extendAfterGuard` /
// `deliverableGapAfterStop`），与上下文超窗自恢复的 `contextWindowRecoveryUsed`。它们的旧形状都是
// 「内存置位 → 快照刷写（`refreshRunState`，失败**非致命**）」，而 resume 只读快照 ⇒ 在
// 「已领用 → 下一次成功快照落盘」这段窗口里崩溃 / 被杀，盘上快照仍是 false ⇒ 新进程 resume 后
// **再领一份** = 成本闸不闭合（guard 那条甚至每次都是真扩轮 + 真模型请求）。
//
// 修法：resume 判据两条腿 **账本有消费行 OR 快照为 true**。账本证据永远**先于**快照落盘
// （写者都在 `src/loop/orchestrator.js`，槽位词表由本模块单一定义）：
//   · guard 面：`applyGovernorExtension` 落的控制行 `…:control:<slot>`，slot ∈
//     {`guard-extend`, `deliverables-gap`}（两个消费点共用一份配额，见到任一即算用完）；
//     控制行在领用点当场落账，先于该点的任何 `refreshRunState`。
//   · 超窗面：领用事实行 `…:context-window-recovery:<fp>`（在置位那一刻、**压缩开始之前**落账
//     ——exp4 复现的真实窗口正是「已领用、折叠进行中」，那段时间里 `compactionStats` 的 trigger
//     行还不存在：它要等折叠完成且轮记录落盘）＋ 轮记录 `compactionStats` 里的 trigger 行
//     （**升级兼容**：旧档账本没有领用行，这条是它们唯一的账本证据）。
//
// 为什么保留「快照为 true」这一腿而不是账本派生唯一：旧版本存档的账本可能两条形态都没有
// （配额落账本本身是本单才补齐的纪律），只有快照带了这个事实——只认账本会让升级瞬间的旧 run
// 重新领用，同一个病灶只是提前一个版本复发。
//
// 写者是 `src/loop/orchestrator.js`、读者是 `src/loop/resume-manager.js`，两边都 import 本模块：
// orchestrator 已 import resume-manager，反向再挂一条边就是循环导入。与 `pending-tool-result.js`
// 的「词表与事实同源」先例同一形状。

/**
 * guard 补跑 / 交付物补齐两个消费点的账本槽位名。控制行的 dedupKey 形如
 * `<runId>:engine:round:<n>:control:<slot>`（见 orchestrator 的 `appendEngineMessagesToTranscript`）
 * ——两个槽位共用同一份一次性配额，账本里出现**任一**即算用完。
 * 注意 `:control:extend`（中途 judge 扩轮）**不在**这里：那条花的是扩轮预算，不是一次性配额。
 */
export const GUARD_EXTENSION_CONSUMPTION_SLOTS = Object.freeze(["guard-extend", "deliverables-gap"]);

/**
 * issue #930：超窗自恢复那一发在 `compactionStats` 上的留痕值。定义从 `orchestrator.js` 搬进本模块
 * （resume 侧读者也要这个值，而 resume-manager → orchestrator 的反向边会是循环导入）；
 * orchestrator 依旧再导出它，既有调用点/测试的 import 路径不变——先例同 `PENDING_TOOL_RESULT_TEXT`。
 */
export const CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER = "context_window_exceeded";

/**
 * issue #1234：超窗配额的**领用事实行**——槽位名与摊平进行里的字段名。
 * 行由 `appendEngineFactToTranscript` 落盘：`messages: []`（不载正文，免得 resume 重建上下文时
 * 掺进空轮），dedupKey = `<runId>:engine:round:<n>:<slot>:<payload 指纹>` ⇒ 同轮同 payload 幂等。
 */
export const CONTEXT_WINDOW_RECOVERY_LEDGER_SLOT = "context-window-recovery";
export const CONTEXT_WINDOW_RECOVERY_LEDGER_FIELD = "contextWindowRecovery";

/**
 * 账本里有没有 guard 配额（补跑 / 交付物补齐，共用一份）的消费行。
 * @param {any[]} rows 原始账本行（`loadRawRows` 输出；无该读口时退回 `load()` 返回值）
 * @returns {boolean}
 */
export function ledgerShowsGuardExtensionConsumed(rows) {
  if (!Array.isArray(rows)) return false;
  return rows.some((row) => {
    const dedupKey = typeof row?.dedupKey === "string" ? row.dedupKey : "";
    if (dedupKey === "") return false;
    // 精确后缀匹配：`…:control:guard-extend-tool-result`（#393 的结清行）是另一种形态，
    // 它只在尾巴悬空时才有，不是消费判据；这里只认两个消费点各自的控制行。
    return GUARD_EXTENSION_CONSUMPTION_SLOTS.some(
      (slot) => dedupKey.endsWith(`:control:${slot}`),
    );
  });
}

/**
 * 账本里有没有超窗自恢复配额的消费证据。两条形态任一命中即算用完：
 *   ① 领用事实行（#1234 新增，压缩**开始前**落账，覆盖「已领用、折叠进行中」的真实窗口）；
 *   ② 轮记录 `compactionStats` 里的 `trigger` 行（升级兼容：旧档没有 ①，而轮记录里的这一格
 *      不受快照那份 32 条滚动窗口的挤压——账本每轮一条，全量都在）。
 * @param {any[]} rows 原始账本行
 * @returns {boolean}
 */
export function ledgerShowsContextWindowRecoveryConsumed(rows) {
  if (!Array.isArray(rows)) return false;
  return rows.some((row) => {
    if (row?.[CONTEXT_WINDOW_RECOVERY_LEDGER_FIELD]?.used === true) return true;
    return Array.isArray(row?.compactionStats) && row.compactionStats.some(
      (stat) => stat?.trigger === CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER,
    );
  });
}
