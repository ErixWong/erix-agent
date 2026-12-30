// @ts-check
//
// issue #1284（阶段 3-d）：**被折的替代文本就读 `folds` 表的列**（读侧原语）。
//
// 方向变更（用户 2026-12-30 裁决，新单 #1289：折叠一律走模型、机械折叠要去掉）：本模块原先承担的是
// 设计稿 §10 P6 那版裁决——「folds 表不存 `text` ⇒ 替代文本**读取时现场拼**」，为此机械折的正文要从
// 被折的那批轮次重抽，还得靠 `description` 首行一行哨兵来证明「这段正文是引擎写的」。现在
// **正文就存 `description` 列，读侧直接读**：不区分机械折与模型折、不重抽，也就不再需要来源证明。
// 于是本模块只剩一件事——把一折的替代文本从列里取出来，顺带对**旧账本**做只读兼容。
//
// 两条口径：
//   ① **旧行自带 `text`**（#470-A1 兼容期双写、停写之前的轮记录形状）⇒ **逐字返回**，一个字都不碰
//      （改写就毁了「续跑回填的字节 == 崩溃前模型看到的字节」那条 #738 承诺）。
//   ② 否则读**列内正文**：`description`（九列行）→ `summary`（旧语义折）→ `increment.text`（旧形状的
//      本折增量）。**旧机械行**的第一行带着当年那版写侧落的引擎哨兵
//      （`[erix:fold-text mechanical sig=… round=… whole=… head=…]`，见
//      `src/store/fold-record.js#decodeFoldTextSentinel`）⇒ 只剥掉那一行，其余一字不改；
//      剥不剥都不重抽。
//
// 取不到任何正文 ⇒ `undefined`：调用方自己决定是降级还是报缺，本函数不猜、不抛。
//
// 纯函数纪律：不读时钟、不碰 IO、不调模型；只 import 上层同层的纯计算零件。

import { decodeFoldTextSentinel } from "../store/fold-record.js";

/** 非空（trim 后非空）字符串：与 `fold-record.js#textColumn` 同一把尺子。 */
function textValue(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * 取一折的**列内**替代物：`description`（九列行）→ `summary`（旧语义折）→ `increment.text`
 * （旧形状的本折增量）。三格同源的差别只在形状，不在内容。
 *
 * @param {any} fold
 * @returns {string|undefined}
 */
export function foldColumnText(fold) {
  return textValue(fold?.description)
    ?? textValue(fold?.summary)
    ?? textValue(fold?.increment?.text);
}

/**
 * 这一折的替代文本（旧 `foldedFacts.text` 的读侧替代物）。
 *
 * 优先级只有两条（「现场拼」那版作废之后）：
 *   ① `fold.text` 非空 ⇒ **原样返回**（旧账本只读兼容，零改写）；
 *   ② 列内正文 ⇒ **原样返回**，只在它是当年那版写侧落过哨兵的旧机械行时剥掉首行那一行。
 * 都不成立 ⇒ `undefined`。
 *
 * 只吃 `fold` 一个入参：重抽那版需要的 `rounds` / `partialRounds` / `recoveryHint` / `maxBytes` /
 * `navigationRecord` 已随机制一起删掉（第五轮 P3 收口，调用点同步）。
 *
 * @param {{ fold?: any }} input
 * @returns {string|undefined}
 */
export function composeFoldFactsText(input = {}) {
  const direct = textValue(input.fold?.text);
  if (direct !== undefined) return direct;
  const column = foldColumnText(input.fold);
  return column === undefined ? undefined : decodeFoldTextSentinel(column).body;
}

/**
 * 读出**并**产出一份旧形状 `foldedFacts`（读侧消费者仍按旧形状读：`resume-fold-trim` 挑裁切
 * 替代物、`recall-runner` 取归档正文）。
 *
 * 只补两格：`text`（列内那一份）与 `bytes`（它的 UTF-8 字节数，与写侧同一把尺子）；
 * 拿不到就**不加键**（无事实不写键），其余键原样带过去。
 *
 * @param {{ fold?: any }} input
 * @returns {any|undefined} 入参 `fold` 缺席时返回 `undefined`
 */
export function composeFoldFacts(input = {}) {
  const fold = input.fold;
  if (fold === null || typeof fold !== "object") return undefined;
  const text = composeFoldFactsText(input);
  /** @type {Record<string, any>} */
  const composed = { .../** @type {Record<string, any>} */ (fold) };
  if (typeof text === "string" && text !== "") {
    composed.text = text;
    composed.bytes = new TextEncoder().encode(text).length;
  } else {
    // **口径判无效就清掉浅拷贝带进来的 `text`**（issue #1291）：`fold.text` 为纯空白 / 非字符串、
    // 且列内（`description` / `summary` / `increment.text`）也拿不到正文时，`composeFoldFactsText`
    // 正确返回 `undefined` ⇒ 既不补 `bytes`，而浅拷贝里那个 `"  "` 又还在 ⇒ 结果带一个「按口径无效
    // 却长得像有效」的 `text`，下游消费者会当它是正文。无事实不写键：删掉它，连同只描述它的 `bytes`。
    delete composed.text;
    delete composed.bytes;
  }
  return composed;
}
