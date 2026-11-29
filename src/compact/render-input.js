// @ts-check
// issue 261129-04：折叠账本（folds 表 12 列行）→ 四层渲染器输入的适配器。
// 纯函数 + 判据，不接线（orchestrator / 策略 / store 不 import 本文件，直到后续切片）。
//
// 职责：从 folds 表的原始行中提取渲染器 `renderHistoryLayers` 所需的 `folds` 数组，
// 并把不满足数据前提的行标进 `skipped`（带 reason）。
//
// 纪律：
//   - 零 npm 依赖，只 import 本地模块（只 import `FOLD_SUMMARY_MARKER` 常量，见规则 3 之后）。
//   - 不修改输入（调用前后 JSON.stringify(rows) 逐字相等）。
//   - 输出对象只有 seq/fromRound/toRound/description（+ 可选 title），防止把整行漏进渲染器。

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
    // 261129-09 加**派生事实**后备（`foldRecordLedger` = `mergeFoldRecords(...)` 的产物，
    // 形状是 `{from, to, text, summary, increment, title, seq}`，**没有** fromRound/cutRound）：
    //   · `fromRound = row.fromRound ?? row.from`
    //   · `toRound   = row.toRound ?? row.cutRound ?? row.to`
    // 加后备**不是替换**：列形状优先，派生字段只在列缺失时兜。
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
    //
    // 261129-09 加**派生事实**后备：`description = row.description ?? row.summary ?? row.increment?.text`。
    // 三个来源全缺 / 全不是字符串 / trim 后为空 ⇒ `no_description`（跳过，与旧行为一致）。
    let description = row.description ?? row.summary ?? row.increment?.text;
    if (typeof description !== "string" || description.trim() === "") {
      skipped.push({ ...(foldId !== undefined ? { foldId } : {}), seq, reason: "no_description" });
      continue;
    }

    // 规则 3 之续（261129-09 ②）：**进渲染器之前**把 description 里的 `FOLD_SUMMARY_MARKER`
    // **这一个 token** 剥掉，**正文留着**（261129-09 修复轮：上一版把正文整段删掉了）。
    //
    // 为什么要剥：`fold-statistical` 在文本**任意位置**搜这个 marker（见 `src/compact/fold-statistical.js`
    // 的 `stripMarkedFoldSummaries` / `foldSummarySegments`）。分层块把每折 description 逐字嵌进去
    // ⇒ 机械折的 description 自带 marker ⇒ 后续统计折会把 marker 后面的内容当摘要剥掉。
    //
    // 为什么**只**剥 token：机械摘要的形状是「marker + 区间行 + 足迹行 + …」（marker 是**首行前缀**，
    // 正文排在它**后面**，`formatFoldSummary` 的首行就是 `lines.slice(0, 2).join("")`）。上一版照
    // `stripMarkedFoldSummaries` 的口径「从 marker 起删到 description 末尾」，正好把**整段正文**删光
    // ⇒ 机械折的 description 恒为空 ⇒ 分层块只剩分组行，比今天的整块机械摘要**内容更少**（内容倒退）。
    // 所以这里只把 marker 这个 token 摘掉，写法照 `fold-summary-journal.js` 的 `foldedFactsTitle`
    // （`startsWith` → `slice`）与 `fold-statistical.js:684`（同一条剥法）：只用常量，不写字面量。
    // 剥完为空（description 本来就只有 marker）⇒ 保留为空串（**不**跳过）：`renderHistoryLayers`
    // 把空 description 当「没有正文」（走 title 行或分组行，`第 a–b 轮 · 共 n 折`），既不渲染空壳、
    // 也不让这一折消失。
    if (description.includes(FOLD_SUMMARY_MARKER)) {
      description = description.split(FOLD_SUMMARY_MARKER).join("").trim();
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
