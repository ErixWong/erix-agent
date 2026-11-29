// @ts-check
// issue 261129-04：折叠账本（folds 表 12 列行）→ 四层渲染器输入的适配器。
// 纯函数 + 判据，不接线（orchestrator / 策略 / store 不 import 本文件，直到后续切片）。
//
// 职责：从 folds 表的原始行中提取渲染器 `renderHistoryLayers` 所需的 `folds` 数组，
// 并把不满足数据前提的行标进 `skipped`（带 reason）。
//
// 纪律：
//   - 零 npm 依赖，只 import 本地模块（只 import `FOLD_SUMMARY_MARKER` 常量，见规则 3/4 之后）。
//   - 不修改输入（调用前后 JSON.stringify(rows) 逐字相等）。
//   - 输出对象只有 seq/fromRound/toRound/description（+ 可选 title），防止把整行漏进渲染器。

// issue #1012 ②：description / title 进渲染器前要剥掉 `FOLD_SUMMARY_MARKER` 这一个 token（只剥
// token、不剥正文）——分层块会把每折 description/title 逐字嵌进块里，而 `fold-statistical` 在文本
// 任意位置搜这个 marker，留着会让后续统计折把 marker 后面的正文当摘要剥掉。
import { FOLD_SUMMARY_MARKER } from "./fold-statistical.js";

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
    //
    // issue #1012 ② 加**内存账本派生行**后备（`foldRecordLedger` = `mergeFoldRecords(...)` 的产物，
    // 形状 `{from, to, text, summary, increment, title, seq}`，**没有** fromRound/cutRound）：
    // `fromRound = row.fromRound ?? row.from`、`toRound = row.toRound ?? row.cutRound ?? row.to`。
    // 后备**不是替换**：列形状优先，派生字段只在列缺失时兜。
    const fromRound = row.fromRound ?? row.from;
    const toRound = Number.isSafeInteger(row.toRound)
      ? row.toRound
      : (Number.isSafeInteger(row.cutRound) ? row.cutRound : row.to);
    if (
      !Number.isSafeInteger(fromRound) ||
      !Number.isSafeInteger(toRound) ||
      /** @type {number} */ (fromRound) > /** @type {number} */ (toRound)
    ) {
      skipped.push({ ...(foldId !== undefined ? { foldId } : {}), seq, reason: "bad_range" });
      continue;
    }

    // 规则 3：description 必须是一个非空字符串来源（trim 后非空）。
    // issue #1012 ②：加派生行后备 `description = row.description ?? row.summary ?? row.increment?.text`；
    // 三源全缺 / 全不是字符串 / trim 空 ⇒ `no_description`（跳过，与旧行为一致）。
    let description = row.description ?? row.summary ?? row.increment?.text;
    if (typeof description !== "string" || description.trim() === "") {
      skipped.push({ ...(foldId !== undefined ? { foldId } : {}), seq, reason: "no_description" });
      continue;
    }

    // 规则 3 之续（issue #1012 ②）：**进渲染器之前**把 description 里的 `FOLD_SUMMARY_MARKER`
    // **这一个 token** 剥掉、正文留着（机械摘要的形状是 marker 作首行前缀、正文排在它后面，
    // 若照 `stripMarkedFoldSummaries`「从 marker 删到末尾」会把整段正文删光 ⇒ 内容倒退）。
    // 剥完为空（本来就只有 marker）⇒ 保留空串（**不**跳过），渲染器把空 description 当「没有正文」。
    if (description.includes(FOLD_SUMMARY_MARKER)) {
      description = description.split(FOLD_SUMMARY_MARKER).join("").trim();
    }

    // 规则 4：title 仅在 typeof string 且 trim 非空时带上（键缺席 vs 存在）。
    // issue #1012 ②：title 同样**只剥 marker 这一个 token**（不剥正文）——之前 marker 只从
    // description 剥、title 没剥，分层块内嵌 title 时 `fold-statistical` 的 marker 扫描会误伤
    // （矛盾 5 marker 语义混用）。剥完 trim 为空 ⇒ 不带 title 键（与「无 title」同口径）。
    /** @type {RenderFold} */
    const entry = { seq: /** @type {number} */ (seq), fromRound: /** @type {number} */ (fromRound), toRound: /** @type {number} */ (toRound), description };
    let title = row.title;
    if (typeof title === "string") {
      if (title.includes(FOLD_SUMMARY_MARKER)) {
        title = title.split(FOLD_SUMMARY_MARKER).join("").trim();
      }
    } else {
      title = "";
    }
    if (title.trim() !== "") {
      entry.title = title;
    }

    folds.push(entry);
  }

  // 规则 1（排序）：按 seq 升序
  folds.sort((a, b) => a.seq - b.seq);

  return { folds, skipped };
}
