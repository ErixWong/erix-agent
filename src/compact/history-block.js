// @ts-check
// 历史块身份前缀与渲染输入适配。
// 已删（issue #1027）：multisetOfTextBlocks / addedTextBlockCounts / stripHistorySummaryBlocks /
//   removeStrategySummaryBlocks（多重集合差整套退役，表是唯一历史文本）。

/** 历史块前缀：resume 注入靠它做身份判定。 */
export const HISTORY_BLOCK_PREFIX = "【历史层·v1】";

/**
 * 引擎标记（与 `fold-summary-journal` 写入的正文首行一致）。
 * @type {string}
 */
export const FOLD_SUMMARY_MARKER = "【已折叠";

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
 * 账本行（引擎边界形状 `foldedFacts`，或 `folds` 表的九列行）→ 渲染器输入行。
 *
 * 两种形状都收：`seq` / `fromRound|from` / `toRound|cutRound|to` / `description|summary|increment.text`。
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
  const description = stripEngineMarker(
    typeof row.description === "string" && row.description.trim() !== ""
      ? row.description
      : (typeof row.summary === "string" && row.summary.trim() !== ""
        ? row.summary
        : (typeof row.increment?.text === "string" && row.increment.text.trim() !== ""
          ? row.increment.text
          : undefined)),
  );
  const title = stripEngineMarker(
    typeof row.title === "string" && row.title.trim() !== "" ? row.title : undefined,
  );
  const createdAt = typeof row.createdAt === "string" && row.createdAt !== ""
    ? row.createdAt
    : undefined;
  // issue #1159：「遗留」小节首行（行表 `遗留：…` 行的来源）。
  const legacy = typeof row.legacy === "string" && row.legacy.trim() !== ""
    ? row.legacy
    : undefined;
  return {
    seq,
    ...(fromRound === undefined ? {} : { fromRound }),
    ...(toRound === undefined ? {} : { toRound }),
    ...(description === undefined || description === "" ? {} : { description }),
    ...(title === undefined || title === "" ? {} : { title }),
    ...(legacy === undefined ? {} : { legacy }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}
