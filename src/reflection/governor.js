// issue #746（低风险档，**不接整族证据门**）：这条 memory-loss nudge 只是「任务仍在进行中，回顾指令与
// 已有笔记」，它不命令调用工具、也不断言笔记必然存在——但旧文案里「先用 note_list 查找，再用 note_read
// 读取」是一个**无条件动词**，在 `--no-notes` 下同样指了一条不存在的道路；「已有笔记」也像一个存在断言。
// 改后：笔记那半句改成条件式（「如有可用的既有笔记」），并补上「没有笔记就重读源文件」的退路。
// 判据：不得出现无条件动词，不得声称召回成功（见 `test/prompt-note-evidence-746.test.js` 的 S3 段）。
const MEMORY_LOSS_TEXT = "你的任务仍在进行中。请回顾对话中的任务指令继续执行；如有可用的既有笔记，一并回顾；没有笔记（或笔记里没有这个值）时，请从任务指令与近期工具结果里重读源文件，不要凭记忆。";
const NO_TOOL_TEXT = "（请继续完成任务）";
export const STALL_STREAK_LIMIT = 3;

function numberOr(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function estimatedRoundMs(signals = {}) {
  const rounds = numberOr(signals.rounds, signals.round);
  const elapsed = numberOr(signals.elapsedMs);
  return rounds > 0 && elapsed > 0 ? elapsed / rounds : 30_000;
}

export function isStuckOnRepeatedError(signals = {}) {
  return numberOr(signals.errorRepeat) >= 3
    && signals.hasProgress === false
    && signals.shouldContinue === true;
}

function timeGuarded(signals) {
  if (!Number.isFinite(signals?.remainingMs)) return false;
  return signals.remainingMs < estimatedRoundMs(signals) * 2;
}

export function shouldWrapUp(signals = {}) {
  return Number.isFinite(signals.remainingMs)
    && signals.remainingMs < estimatedRoundMs(signals) * 2
    && !signals.wrapUpNudged
    && numberOr(signals.errorRepeat) < 3;
}

/**
 * 扩轮准入的唯一判据：`extensionCount < maxExtensions && currentMax < cap`。
 *
 * issue #386 切片 3：它从私有函数改成**导出**，因为 guard 补跑桥要复用**同一份判据与同一份计数器**
 * （`governorState.extensionCount` / `effectiveMaxRounds`）——判定表本身一字未动，改的只是可见性，
 * 目的是让「第二份实现」没有存在的理由。语义细节（都是既有行为）：
 *   · `maxExtensions` / `maxRoundsCap` 缺省（非有限数）= 无上限，用 `Infinity` 表示；
 *   · `effectiveMaxRounds` 读的是**被扩过之后**的当前上限，不是构造时的 `maxRounds`。
 *
 * issue #1219：它仍是**唯一**的扩轮准入判据（中途扩轮与 guard 补跑共用，一字未改）；
 * 变的只是它的下游——`decideWithEvaluation` 不再拿它当 `nearLimit` 处的提前停判据，
 * 它现在只回答「这一发 extend / guard 补跑能不能落地」。
 */
export function extensionAllowed(signals) {
  const extensionCount = numberOr(signals?.extensionCount);
  const maxExtensions = Number.isFinite(signals?.maxExtensions)
    ? signals.maxExtensions
    : Number.POSITIVE_INFINITY;
  const currentMax = numberOr(signals?.effectiveMaxRounds);
  const cap = Number.isFinite(signals?.maxRoundsCap)
    ? signals.maxRoundsCap
    : Number.POSITIVE_INFINITY;
  return extensionCount < maxExtensions && currentMax < cap;
}

function normalizeEvaluation(evaluation) {
  if (!evaluation || typeof evaluation !== "object") return {};
  return {
    extend: typeof evaluation.extend === "boolean" ? evaluation.extend : undefined,
    extendReason: String(evaluation.extendReason ?? evaluation.reason ?? ""),
    stalled: evaluation.stalled === true || evaluation.direction === "off_track",
    plan: String(evaluation.plan ?? ""),
    stallPattern: String(evaluation.stallPattern ?? ""),
  };
}

/**
 * Phase one of governance. This function never performs I/O.
 */
export function decideRoundAction(signals = {}) {
  const noToolRound = signals.noToolRound !== false
    && (signals.noToolRound === true || numberOr(signals.noToolStreak) > 0);
  if (signals.continuationExhausted === true) {
    return { kind: "stop", value: "cap", truncated: true };
  }
  // stall 超限 stop 优先于 wrapUp/repeatedError nudge（否则被低优先级 nudge 无限阻塞退化 max_rounds_cap）
  // stop 必须先于 nudge 判定，故此处只留一处 stall 停止分支：再往 nudge 之后补同条件分支必然不可达。
  if (numberOr(signals.stallStreak) >= STALL_STREAK_LIMIT
    && signals.stallSuspicion === true) {
    return { kind: "stop", value: "stall", truncated: true };
  }
  if (signals.memoryLoss === true) {
    return {
      kind: "nudge",
      reason: "memoryLoss",
      text: MEMORY_LOSS_TEXT,
      resetNoToolStreak: true,
      continue: true,
    };
  }
  if (signals.hasToolUse !== false && shouldWrapUp(signals)) {
    const remainingSeconds = Math.max(0, Math.ceil(signals.remainingMs / 1000));
    return {
      kind: "nudge",
      reason: "wrapUp",
      // #436（顺带做，纯文案零行为）：这条 nudge 是「撞墙之前唯一一次带工具的真实轮」，
      // 所以它必须点名**先落盘**——工单里的失败形状是「算完了但没写」，不是「没算出来」。
      text: `外部时间预算将尽（剩余约 ${remainingSeconds} 秒）。请尽快收尾，落盘优先：先把结论写进交付物路径（文件里必须是真答案，不是 TBD），再运行验证命令并给出最终结论。不要开启新的长任务。`,
      wrapUpNudged: true,
      continue: true,
    };
  }
  if (isStuckOnRepeatedError(signals)) {
    return {
      kind: "nudge",
      reason: "repeatedError",
      text: `检测到同一错误重复出现（第 ${numberOr(signals.errorRepeat)} 次）。请换思路：不要重复已失败的尝试。检查错误根因（可能是依赖缺失/路径/版本），或改用完全不同的方法。`,
      continue: true,
    };
  }
  if (signals.stallSuspicion === true
    && numberOr(signals.stallStreak) < STALL_STREAK_LIMIT) {
    return {
      kind: "nudge",
      reason: "stall",
      text: "检测到疑似重复调用（连续无进展）。若确有新目的（如重跑验证），请明确说明；否则请推进新步骤，不要重复相同动作。",
      resetNoToolStreak: true,
      continue: true,
    };
  }
  if (signals.completionSignalDetected === true && signals.shouldContinue === false) {
    return { kind: "stop", value: "completion", truncated: false };
  }
  if (noToolRound
    && signals.noToolStreak >= numberOr(signals.maxNoToolRounds)) {
    return { kind: "stop", value: "noTool", truncated: false };
  }
  if (noToolRound && signals.noToolStreak > 0) {
    return {
      kind: "nudge",
      reason: "noTool",
      text: NO_TOOL_TEXT,
      continue: true,
    };
  }
  return signals.shouldContinue === true
    ? { kind: "continue" }
    : { kind: "stop", value: "complete", truncated: false };
}

/**
 * Phase two of governance. The evaluator result is plain data supplied by
 * the loop; this function remains deterministic and side-effect free.
 *
 * issue #1219：`nearLimit`（0.8 起判）这一段只服务「要不要扩轮」。扩轮额度用完（
 * `extensionCount >= maxExtensions`）或已到硬顶（`effectiveMaxRounds >= maxRoundsCap`）
 * **不再**在这里提前 `stop cap`——那会把「预算还没花完」的 run 在 80% 处掐停。
 * 现在由轮循环继续跑到 `effectiveMaxRounds` 后自然收口，终局仍是 `max_rounds_cap` /
 * `truncated:true`（`orchestrator.js` 出圈后的 `forceFinalAndJournal("max_rounds_cap")`）。
 */
export function decideWithEvaluation(signals = {}, evaluation = {}) {
  if (signals.continuationExhausted === true) {
    return { kind: "stop", value: "cap", truncated: true };
  }
  if (signals.memoryLoss === true) {
    return decideRoundAction(signals);
  }
  if (signals.completionSignalDetected === true && signals.shouldContinue === false) {
    return { kind: "stop", value: "completion", truncated: false };
  }
  if (signals.nearLimit !== true) return decideRoundAction(signals);
  if (timeGuarded(signals)) {
    // 临近超时：不扩轮但继续正常跑完剩余轮次。
    return { kind: "continue", timedOut: true };
  }
  if (!extensionAllowed(signals)) {
    // issue #1219（解耦）：额度用完 / 已到 cap ⇒ **继续跑**，不在 80% 提前停。
    // 返回 `decideRoundAction(signals)` 而不是裸 `{ kind: "continue" }`：stall / 无工具 /
    // 重复错误 / memory-loss 等既有治理必须照旧生效，解耦只摘掉「提前 cap」这一颗牙。
    return decideRoundAction(signals);
  }

  const decision = normalizeEvaluation(evaluation);
  if (decision.extend === undefined) {
    return decideRoundAction(signals);
  }
  if (decision.extend === false) {
    return {
      kind: "nudge",
      reason: "noExtend",
      text: "评审认为无需扩轮，请尽快收敛：确保产物可判定、运行验证并给出最终结论。",
      continue: true,
    };
  }
  const kind = decision.stalled ? "extend+redirect" : "extend";
  const text = decision.stalled
    ? `检测到可能打转：${decision.stallPattern || decision.extendReason}。请换思路：${decision.plan}。不要重复已失败的尝试。`
    : `继续执行。评审建议扩轮：${decision.extendReason || "当前预算不足以可靠完成"}。下一步：${decision.plan}`;
  return {
    kind,
    text,
    reason: decision.extendReason,
    plan: decision.plan,
    extensionStep: signals.extensionStep,
  };
}

export const decide = decideRoundAction;
