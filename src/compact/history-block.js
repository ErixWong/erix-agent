// @ts-check
// 历史块身份前缀与渲染输入适配。
// 已删（issue #1027）：multisetOfTextBlocks / addedTextBlockCounts / stripHistorySummaryBlocks /
//   removeStrategySummaryBlocks（多重集合差整套退役，表是唯一历史文本）。

import { FOLD_SUMMARY_MARKER } from "./fold-statistical.js";
import { decodeFoldTextSentinel } from "../store/fold-record.js";

/** 历史块前缀：resume 注入靠它做身份判定。 */
export const HISTORY_BLOCK_PREFIX = "【历史层·v1】";

/**
 * 引擎标记（与 `fold-summary-journal` 写入的正文首行一致）。
 * issue #1174：从 `fold-statistical.js` 导入**真值**（#1032 行表改造时曾写成字面量 `【已折叠`，
 * 那是 TTL 占位符的前缀、不是折叠 marker ⇒ `stripEngineMarker` 成了一个空操作）。
 * @type {string}
 */
export { FOLD_SUMMARY_MARKER };

/**
 * @param {any} message
 * @returns {object[]}
 */
function blocksOf(message) {
  if (typeof message?.content === "string") return [{ type: "text", text: message.content }];
  return Array.isArray(message?.content) ? message.content : [];
}

/**
 * @param {object[]} blocks
 * @returns {object[]}
 */
function textBlocksOf(blocks) {
  return blocks.filter((b) => b?.type === "text" && typeof b.text === "string");
}

/**
 * @param {any} message
 * @returns {string[]}
 */
export function textBlockTextsOf(message) {
  return textBlocksOf(blocksOf(message)).map((b) => b.text);
}

/**
 * 剥掉正文里引擎自己写的 marker（`FOLD_SUMMARY_MARKER`）。
 *
 * @param {string|undefined} text
 * @returns {string|undefined}
 */
export function stripEngineMarker(text) {
  if (typeof text !== "string" || text === "") return text;
  if (!text.includes(FOLD_SUMMARY_MARKER)) return text;
  return text.split(FOLD_SUMMARY_MARKER).join("").trim();
}

/**
 * 「本折正文」的退路（issue #1174，设计稿 §3.1 详细日志 = title + description）：
 *
 *   · `origin === "semantic"`（`fold-llm` 那条路）：`text` 是**累计**正文，拿它当单折正文就是
 *     「每折把整份累计文本再渲染一遍」⇒ 只认 `increment.text`（本折机械替代物）。
 *   · 其余（`host` / `mechanical`）：策略/统计交的 `text` 本来就只讲本折（#566 ③「策略的 text
 *     只讲本折」）⇒ 先认它；再也只有 `increment.text`。
 *
 * ⚠ 宿主显式报的 `increment` 是**只进账本**的那一份（#566-5 哨兵：它出现在请求里就算泄漏）：
 * 本函数只在「没有别的本折正文」时才退到它，所以当宿主同时交了 `text` 时不会漏。
 *
 * @param {any} row
 * @returns {string|undefined}
 */
function renderDescriptionFallback(row) {
  const nonEmpty = (/** @type {unknown} */ value) => (typeof value === "string" && value.trim() !== ""
    ? value
    : undefined);
  const increment = nonEmpty(row.increment?.text);
  if (row.origin === "semantic") return increment;
  return nonEmpty(row.text) ?? increment;
}

/**
 * 这一行的 `title` 是不是**模型写的短标题**（设计稿 §3.4 硬前提 1：「`title` 必须是模型写的短标题，或者没有」）。
 *
 * issue #1174：**新写的行已不再派生 title**（`buildFoldedFacts` 只在模型给了才写，`titleFallback` 字段也删了）。
 * 这里只**兜旧账本行**：旧行里有两种不是标题的 `title`：
 *   · `titleFallback === true`——旧语义折没拿到模型的 `标题：` ⇒ 当时用正文首行派生；
 *   · `origin` 在场且 `!== "semantic"`——旧机械/宿主折的 `title` 同样是首行派生，而它们**不带**标记。
 * `origin` 缺席（九列行 / orchestrator 现造的当折行）照旧透传——它们上游已经过滤过。
 *
 * @param {any} row
 * @returns {boolean}
 */
export function hasModelTitle(row) {
  if (row?.titleFallback === true) return false;
  if (row?.origin !== undefined && row.origin !== "semantic") return false;
  return true;
}

/**
 * 账本行（引擎边界形状 `foldedFacts`，或 `folds` 表的九列行）→ 渲染器输入行。
 *
 * 两种形状都收：`seq` / `fromRound|from` / `toRound|cutRound|to` /
 * `description|summary|increment.text`（issue #1174：`foldedFacts` 形状下先认模型可见的那份正文，
 * 再退 `increment.text`；见函数内的派生说明）。
 *
 * issue #1174（设计稿 §3.4 硬前提 1）：`title` 必须是模型写的短标题，或者没有——见 {@link hasModelTitle}（只兜旧账本行的首行派生 title；新写的行已不再派生）。
 * 九列行（`toFoldRecord`）只在 `facts.title` 非空时才带 `title`（`src/store/fold-record.js`）。
 *
 * @param {any} row
 * @param {number} index
 * @returns {object}
 */
export function foldRowToRenderInput(row = {}, index = 0) {
  const int = (/** @type {any} */ value) => (Number.isSafeInteger(value) ? value : undefined);
  const seq = int(row.seq) ?? index + 1;
  const fromRound = int(row.fromRound) ?? int(row.from);
  const toRound = int(row.toRound) ?? int(row.cutRound) ?? int(row.to);
  const description = stripEngineMarker(decodeFoldTextSentinel(
    typeof row.description === "string" && row.description.trim() !== ""
      ? row.description
      : (typeof row.summary === "string" && row.summary.trim() !== ""
        ? row.summary
        : renderDescriptionFallback(row)),
  ).body);
  // 设计稿 §3.4 硬前提 1：不是模型写的标题（旧账本的首行派生）⇒ 当作没有 title。
  const title = hasModelTitle(row)
    ? stripEngineMarker(
      typeof row.title === "string" && row.title.trim() !== "" ? row.title : undefined,
    )
    : undefined;
  const createdAt = typeof row.createdAt === "string" && row.createdAt !== ""
    ? row.createdAt
    : undefined;
  return {
    seq,
    ...(fromRound === undefined ? {} : { fromRound }),
    ...(toRound === undefined ? {} : { toRound }),
    ...(description === undefined || description === "" ? {} : { description }),
    ...(title === undefined || title === "" ? {} : { title }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}
