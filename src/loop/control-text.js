// @ts-check
// issue #1127：引擎注入主模型上下文的**控制文案**（6 类注入点、8 个构造函数）从「硬编码中文」
// 改成「跟随任务语言」。本模块是这些字面的**唯一之家**：`src/loop/termination.js`、
// `src/loop/run-snapshot-executor.js`、`src/loop/orchestrator.js`、`src/loop/reflection.js`
// 都从这里取，不再各自持有第二份字符串。
//
// 两条不可动的边界（工单的验收判据）：
//   1. `"auto"`（缺省）+ 中文 task brief ⇒ 输出与今天**逐字相同**。zh 那一套不是「翻译回来的」，
//      而是从四个注入点原样搬过来的字符串，一个标点都没改（`test/control-text-1127.test.js`
//      的 C 组逐条 `assert.equal` 钉住）；
//   2. 只有语言这一维可变。截断宽度（评审意见 200 / 400、方向提示 200）、拼接顺序、空串语义
//      （`on_track` / `uncertain` 关 ⇒ 空串）都不因语言而变——en 那一套是同一形状的英文，
//      不是另一套行为。
//
// 本单**范围外**（保持中文，工单明列）：aggregate-budget 桩文案、截断标记、
// `OMIT_UNRECORDED_CLAUSE`、恢复通知、note 提示、参数修复提示。

/** 语言旋钮的取值集（`config.run.controlTextLanguage`）。 */
export const CONTROL_TEXT_LANGUAGES = ["auto", "zh", "en"];

/** 显式指定这两档时直接采用，不再看 task brief。 */
const EXPLICIT_LANGUAGES = ["zh", "en"];

// 判语言的计数口径：CJK 字符数 vs 拉丁字母数。两边都用 Unicode 脚本属性而不是手写码位区间
// （评审 #1127：手写 `[A-Za-z]` 漏掉 `é` 这类带音标的拉丁字母、手写 BMP 区间漏掉扩展区汉字
// `𠮷`，会让 `éé你` / `𠮷a` 判错语言）。假名 / 谚文仍按 CJK 计（它们也不是 Han，所以单列）。
// 代码路径 / 标识符（`src/a.js`）天然计入拉丁，这是有意的：一份「`Fix the bug in src/a.js`」
// 的简报确实该拿英文文案。
const CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LATIN_PATTERN = /\p{Script=Latin}/gu;

/**
 * 按 task brief 判控制文案语言。
 *
 * 判据是**计数比较**而不是「含不含中文」：混排简报（中文任务里带一堆标识符）今天全部走中文，
 * 只有当拉丁字母**严格多于** CJK 字符时才判英文；空简报（没 task、没 context、没消息）按 `zh`
 * ——那正是今天的行为，缺省路径因此逐字不变。
 *
 * @param {unknown} taskBrief `resolveTaskBrief` 的产物（任意类型都安全）
 * @returns {"zh" | "en"}
 */
export function detectControlTextLanguage(taskBrief) {
  const text = typeof taskBrief === "string" ? taskBrief : "";
  const cjk = text.match(CJK_PATTERN)?.length ?? 0;
  const latin = text.match(LATIN_PATTERN)?.length ?? 0;
  return latin > cjk ? "en" : "zh";
}

/**
 * 配置优先、否则按 task brief 判。
 *
 * `configured` 只认 `"zh"` / `"en"`：`"auto"`、`undefined`（宿主没配）以及任何其它值都落到
 * `detectControlTextLanguage`。非法值的 fail-loud 在 `runToolLoop` 的入参校验里做（那里能点名
 * 旋钮名），本函数只负责「不认识的就不当显式指定」。
 *
 * @param {{configured?: unknown, taskBrief?: unknown}} options
 * @returns {"zh" | "en"}
 */
export function resolveControlTextLanguage({ configured, taskBrief } = {}) {
  if (typeof configured === "string" && EXPLICIT_LANGUAGES.includes(configured)) {
    return /** @type {"zh" | "en"} */ (configured);
  }
  return detectControlTextLanguage(taskBrief);
}

// ── 截断宽度：家在本模块（`src/loop/reflection.js` 同名导出从这里 re-export，公开面不变）──
/** `judgeDoneAdvisory` 里 reason 的截断宽度（issue #322 第一刀，原 `JUDGE_DONE_ADVISORY_REASON_LIMIT`）。 */
export const JUDGE_DONE_ADVISORY_REASON_LIMIT = 200;
/** `judgeDoneAdvisory` 整句的截断宽度（issue #322 第二刀：一条意见不许顶掉上下文）。 */
export const JUDGE_DONE_ADVISORY_LIMIT = 400;
/** `directionHint` 里 directionReason 的截断宽度（与今天 `directionHintText` 的 200 同值）。 */
export const DIRECTION_HINT_REASON_LIMIT = 200;

/** zh 那一套：`neutral` 的 `uncertain` 兜底正文（今天 reflection.js 的 `UNCERTAIN_HINT_FALLBACK`）。 */
const ZH_UNCERTAIN_HINT_FALLBACK = "评审未判定方向，也未判定已达成";
/** en 那一套：同位置的兜底正文。 */
const EN_UNCERTAIN_HINT_FALLBACK = "the judge neither decided the direction nor judged the goal achieved";

/**
 * 某语言下的控制文案构造函数集（8 个 + 1 个交付物补齐的 lead 助手）。
 *
 * zh 的每个字面都必须与搬过来之前**逐字相同**；en 是语义等价的译文，保持同样的
 * 「前缀标签 + 正文」结构与同样的拼接条件（可选片段在两侧同条件出现）。
 *
 * @param {"zh" | "en"} lang
 */
export function controlText(lang) {
  return lang === "en" ? EN_CONTROL_TEXT : ZH_CONTROL_TEXT;
}

/** @param {unknown} reason @param {string} fallback @returns {string} */
function trimmedReason(reason, fallback) {
  const text = typeof reason === "string" && reason.trim()
    ? reason.trim().slice(0, DIRECTION_HINT_REASON_LIMIT)
    : "";
  return text || fallback;
}

const ZH_CONTROL_TEXT = Object.freeze({
  /** 原 `src/loop/termination.js` 的强制收尾指令（issue #323 / #467 / #475 / #1029）。
   * @param {{reason?: unknown, textualizedDraft?: boolean}} [options] */
  forcedFinal({ reason, textualizedDraft = false } = {}) {
    return `【强制收尾】循环因 ${reason} 结束。禁止调用任何工具；请立即给出最终结论，或明确声明不可恢复。`
      + (textualizedDraft
        ? "上一轮正文里出现了工具调用标记（那是没发出去的调用，不是结论）；如果标记之外已经有结论，请原样保留它再补齐。"
        : "");
  },
  /** 原 `src/loop/run-snapshot-executor.js#budgetHintFor` 的低预算催收尾句。 */
  budgetHint(remaining) {
    return `[预算] 本轮后仅剩 ${Math.max(0, remaining)} 轮；请立即给出结论，或明确声明不可恢复`;
  },
  /** 原 `src/loop/run-snapshot-executor.js` 的审计拦截 `tool_result` 正文。 */
  auditIntercept(reason, evidence) {
    return `【审计拦截】方向可能偏: ${reason}/${evidence}。原工具调用未执行，请重新评估方向后继续。`;
  },
  /** 原 `src/loop/orchestrator.js` 的 judge_done 缺口 nudge（issue #473）。 */
  judgeDoneGapNudge(detail) {
    return `【Judge 评审意见】评审判「已完成」，但${detail}。`
      + "请给出真正完成该任务的交付正文（不要只写进度自述或下一步计划）；"
      + "若确实无法完成，请明确声明不可恢复。";
  },
  /** 原 `src/loop/orchestrator.js` 的 judge 意见 nudge（`directionHint` 由调用方拼好后传入）。 */
  judgeOpinionNudge(reason, evidence, directionHint) {
    return `【Judge 评审意见】${reason}\n证据：${evidence}${directionHint}\n请根据评审意见继续完成任务。`;
  },
  /** issue #1192：`max_tokens` 截断且响应里已带 `tool_use` ⇒ 这一轮作废，告诉模型为什么失败 +
   *  下次怎么做（`maxTokens` 是这一发请求的**实际**上限，由调用点从 run 的解析值传入，不硬编码）。
   * @param {{names?: string, count?: number, maxTokens?: number}} [options] */
  maxTokensToolUseDropped({ names = "", count = 0, maxTokens } = {}) {
    const limit = typeof maxTokens === "number" && Number.isFinite(maxTokens)
      ? `max_tokens=${maxTokens}`
      : "max_tokens";
    return `【本轮作废】上一轮响应被 ${limit} 截断时已经带上了工具调用（${count} 个：${names}）`
      + "——这些调用**没有执行**，本轮已输出的内容也不保留。"
      + `单次输出达到 ${limit}（这就是硬上限），所以超长内容写不完。`
      + `请拆小批次重新调用：每次输出控制在约 ${limit} 的 1/4 以内，先写骨架，再分段 edit/append。`;
  },
  /** 交付物补齐的 lead 句（原 `src/loop/orchestrator.js` 停机原因分叉，issue #435 / #436）。 */
  deliverableBackfillLead(reason) {
    return reason === "judge_done"
      ? "评审判「已完成」，但宿主声明的交付物判据没有通过"
      : `停机原因是 ${reason}（预算/续写已到顶），但宿主声明的交付物判据没有通过`;
  },
  /** 原 `src/loop/orchestrator.js` 的【交付物补齐】补跑指令。 */
  deliverableBackfill({ lead = "", failedCount = 0, listed = "" } = {}) {
    return `【交付物补齐】${lead}（失败 ${failedCount} 条）。`
      + "落盘优先：先用写工具把已经算出来的结论写进交付物路径，再做一次只读核对；"
      + "不要开启新的计算，也不要只在正文里声称已经做完。"
      + (listed === "" ? "" : `\n${listed}`);
  },
  /** 原 `src/loop/reflection.js#judgeDoneAdvisoryText`（issue #322 的软性意见）。 */
  judgeDoneAdvisory(reason) {
    const detail = String(reason ?? "").trim().slice(0, JUDGE_DONE_ADVISORY_REASON_LIMIT);
    const body = "评审认为本任务可能已达成原始目标——这是评审的主观判断，引擎未独立核验，"
      + "请对照用户最初的要求自行确认；若确已满足，只需给出交付总结，不要新增工作；"
      + "若仍有缺项，只补齐必要项后即可。"
      + (detail ? `（评审理由：${detail}）` : "");
    return `（附评审意见：${body}）`.slice(0, JUDGE_DONE_ADVISORY_LIMIT);
  },
  /** 原 `src/loop/reflection.js#directionHintText`（issue #322 裁决 B：`uncertain` 默认空串）。
   * @param {{direction?: unknown, directionReason?: unknown, uncertainNeutral?: boolean}} [options] */
  directionHint({ direction, directionReason, uncertainNeutral = false } = {}) {
    if (direction === "uncertain") {
      return uncertainNeutral
        ? `（附方向提示：${trimmedReason(directionReason, ZH_UNCERTAIN_HINT_FALLBACK)} —— 评审未判定当前路线偏离，无需为此换思路；按你的判断继续。）`
        : "";
    }
    if (direction !== "off_track") return "";
    return `（附方向提示：${trimmedReason(directionReason, "当前路线可能偏")} —— 当前路线可能偏，可考虑换思路/方法）`;
  },
});

const EN_CONTROL_TEXT = Object.freeze({
  /** @param {{reason?: unknown, textualizedDraft?: boolean}} [options] */
  forcedFinal({ reason, textualizedDraft = false } = {}) {
    return `[FORCED WRAP-UP] The loop ended because of ${reason}. No tool may be called; give your final conclusion now, or state explicitly that the task is unrecoverable.`
      + (textualizedDraft
        ? "The previous round's text contained tool-call markers (those were calls that never went out, not a conclusion); if a conclusion already exists outside the markers, keep it verbatim and complete it from there."
        : "");
  },
  budgetHint(remaining) {
    return `[BUDGET] Only ${Math.max(0, remaining)} round(s) left after this one; give your conclusion now, or state explicitly that the task is unrecoverable`;
  },
  auditIntercept(reason, evidence) {
    return `[AUDIT INTERCEPT] The direction may be off: ${reason}/${evidence}. The original tool call was not executed; reassess the direction and continue.`;
  },
  judgeDoneGapNudge(detail) {
    return `[JUDGE OPINION] The judge ruled "done", but ${detail}.`
      + " Provide the deliverable text that actually completes the task (not a progress report or a next-step plan);"
      + " if the task truly cannot be finished, state explicitly that it is unrecoverable.";
  },
  judgeOpinionNudge(reason, evidence, directionHint) {
    return `[JUDGE OPINION] ${reason}\nEvidence: ${evidence}${directionHint}\nContinue the task following the review opinion.`;
  },
  /** issue #1192：见 zh 版同名字段。 @param {{names?: string, count?: number, maxTokens?: number}} [options] */
  maxTokensToolUseDropped({ names = "", count = 0, maxTokens } = {}) {
    const limit = typeof maxTokens === "number" && Number.isFinite(maxTokens)
      ? `max_tokens=${maxTokens}`
      : "max_tokens";
    return `[ROUND DISCARDED] The previous response hit ${limit} while it already carried tool call(s) (${count}: ${names}) `
      + "— none of those calls were executed, and nothing produced this round is kept. "
      + `A single response is capped at ${limit}, so the long content did not fit. `
      + `Split the work into smaller batches and call again: keep each response to about 1/4 of ${limit}, write a skeleton first, then edit/append in chunks.`;
  },
  deliverableBackfillLead(reason) {
    return reason === "judge_done"
      ? 'the judge ruled "done", but the host-declared deliverable checks did not pass'
      : `the stop reason is ${reason} (round/continuation budget exhausted), but the host-declared deliverable checks did not pass`;
  },
  deliverableBackfill({ lead = "", failedCount = 0, listed = "" } = {}) {
    return `[DELIVERABLE BACKFILL] ${lead} (${failedCount} failed).`
      + " Write to disk first: use a write tool to put the conclusion you already computed into the deliverable path, then do one read-only verification;"
      + " do not start new computation, and do not merely claim in the text that it is already done."
      + (listed === "" ? "" : `\n${listed}`);
  },
  judgeDoneAdvisory(reason) {
    const detail = String(reason ?? "").trim().slice(0, JUDGE_DONE_ADVISORY_REASON_LIMIT);
    const body = "The judge thinks this task may have achieved its original goal — this is the judge's subjective judgement, not independently verified by the engine;"
      + " check it against what the user originally asked; if it really is satisfied, only give the delivery summary and add no new work;"
      + " if items are still missing, fill in only the necessary ones."
      + (detail ? ` (judge reason: ${detail})` : "");
    return `(Judge opinion: ${body})`.slice(0, JUDGE_DONE_ADVISORY_LIMIT);
  },
  /** @param {{direction?: unknown, directionReason?: unknown, uncertainNeutral?: boolean}} [options] */
  directionHint({ direction, directionReason, uncertainNeutral = false } = {}) {
    if (direction === "uncertain") {
      return uncertainNeutral
        ? ` (direction hint: ${trimmedReason(directionReason, EN_UNCERTAIN_HINT_FALLBACK)} —— the judge did not find the current route off track, so there is no need to change approach for this; continue at your own judgement.)`
        : "";
    }
    if (direction !== "off_track") return "";
    return ` (direction hint: ${trimmedReason(directionReason, "the current route may be off track")} —— the current route may be off track; consider a different route or method)`;
  },
});
