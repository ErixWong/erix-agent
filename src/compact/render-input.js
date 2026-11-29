// @ts-check
// issue 261129-04：折叠账本（folds 表 12 列行）→ 四层渲染器输入的适配器。
// 纯函数 + 判据，不接线（orchestrator / 策略 / store 不 import 本文件，直到后续切片）。
//
// 职责：从 folds 表的原始行中提取渲染器 `renderHistoryLayers` 所需的 `folds` 数组，
// 并把不满足数据前提的行标进 `skipped`（带 reason）。
//
// 纪律：
//   - 零 npm 依赖，只 import 本地模块（当前不需要任何 import）。
//   - 不修改输入（调用前后 JSON.stringify(rows) 逐字相等）。
//   - 输出对象只有 seq/fromRound/toRound/description（+ 可选 title），防止把整行漏进渲染器。

/**
 * @typedef {Object} RenderFold
 * @property {number} seq
 * @property {number} fromRound
 * @property {number} toRound
 * @property {string} description
 * @property {string} [title] 仅当 row.title 是非空 trim 字符串时带上（键缺席，不是 undefined）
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
 * @param {object[]} rows folds 表的行（12 列形状），顺序不可信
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
    //
    // ⚠ **`toRound` 不是账本列**：`folds` 表的 12 列里表达「这一折吃到哪一轮」的列叫
    // `cutRound`（`src/store/folds.js` 的 `FOLD_RECORD_COLUMNS` 没有 `toRound`），
    // `fromFoldRecords` 也是拿 `cutRound` 当 `to` 用（`src/store/fold-record.js` 的
    // `fromFoldRecords` 里 `const to = intColumn(last.record.cutRound)`）。
    // 只认 `toRound` 会让**真实账本每一行都被跳过**——而手写夹具看不出来，正是
    // 「测试按想象的数据形状写」那个坑。两个名字都收，`toRound` 优先（派生对象走它）。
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

    // 规则 3：description 必须是非空字符串（trim 后非空）
    const description = row.description;
    if (typeof description !== "string" || description.trim() === "") {
      skipped.push({ ...(foldId !== undefined ? { foldId } : {}), seq, reason: "no_description" });
      continue;
    }

    // 规则 4：title 仅在 typeof string 且 trim 非空时带上（键缺席 vs 存在）
    /** @type {RenderFold} */
    const entry = { seq: /** @type {number} */ (seq), fromRound: /** @type {number} */ (fromRound), toRound: /** @type {number} */ (toRound), description };
    const title = row.title;
    if (typeof title === "string" && title.trim() !== "") {
      entry.title = title;
    }

    folds.push(entry);
  }

  // 规则 1（排序）：按 seq 升序
  folds.sort((a, b) => a.seq - b.seq);

  return { folds, skipped };
}
