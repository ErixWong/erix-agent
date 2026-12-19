// @ts-check
// issue 261129-04：折叠账本行 → 行表渲染器输入的适配器。
// 纯函数，不修改输入。

/**
 * @typedef {Object} RenderFold
 * @property {number} seq
 * @property {number} fromRound
 * @property {number} toRound
 * @property {string} [description]
 * @property {string} [title]
 * @property {string} [legacy]
 * @property {string} [createdAt]
 */

/**
 * @typedef {Object} SkippedFold
 * @property {string} [foldId]
 * @property {number} [seq]
 * @property {string} reason
 */

/**
 * @typedef {Object} RenderInputResult
 * @property {RenderFold[]} folds 按 seq 升序
 * @property {SkippedFold[]} skipped
 */

/**
 * 从 folds 表的原始行产出渲染器输入。
 *
 * @param {object[]} rows
 * @returns {RenderInputResult}
 */
export function renderInputFromFoldRecords(rows) {
  /** @type {RenderFold[]} */
  const folds = [];
  /** @type {SkippedFold[]} */
  const skipped = [];

  for (const row of rows) {
    const foldId = typeof row.foldId === "string" ? row.foldId : undefined;
    const seq = row.seq;

    // 规则 1：seq 必须是安全整数
    if (!Number.isSafeInteger(seq)) {
      skipped.push({ ...(foldId !== undefined ? { foldId } : {}), reason: "no_seq" });
      continue;
    }

    // 规则 2：fromRound / toRound 必须是安全整数且 fromRound <= toRound
    const fromRound = row.fromRound;
    const toRound = Number.isSafeInteger(row.toRound) ? row.toRound : row.cutRound;
    if (
      !Number.isSafeInteger(fromRound) ||
      !Number.isSafeInteger(toRound) ||
      /** @type {number} */ (fromRound) > /** @type {number} */ (toRound)
    ) {
      skipped.push({ ...(foldId !== undefined ? { foldId } : {}), seq, reason: "bad_range" });
      continue;
    }

    /** @type {RenderFold} */
    const entry = { seq: /** @type {number} */ (seq), fromRound: /** @type {number} */ (fromRound), toRound: /** @type {number} */ (toRound) };

    // description 可选（行表只提取 ## 遗留；没有 description 就只渲染标题行）
    const description = row.description;
    if (typeof description === "string" && description.trim() !== "") {
      entry.description = description;
    }

    // title
    const title = row.title;
    if (typeof title === "string" && title.trim() !== "") {
      entry.title = title;
    }

    // legacy（issue #1159：`## 遗留` 节首行，行表 `遗留：…` 行的来源）
    const legacy = row.legacy;
    if (typeof legacy === "string" && legacy.trim() !== "") {
      entry.legacy = legacy;
    }

    // createdAt
    const createdAt = row.createdAt;
    if (typeof createdAt === "string" && createdAt !== "") {
      entry.createdAt = createdAt;
    }

    folds.push(entry);
  }

  // 规则 1（排序）：按 seq 升序
  folds.sort((a, b) => a.seq - b.seq);

  return { folds, skipped };
}
