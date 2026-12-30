// @ts-check
//
// issue #1284（阶段 3-d）：**被折正文的替代文本读取时现场拼**。
//
// 背景（设计稿 `docs/design/2026-12-27-store-v2-shape.md` §2.4 / §10 P6 已拍板）：`folds` 表的
// 十二列装不下旧 `foldedFacts` 的 `text`，而「12 列不变」与「`foldedFacts` 归 folds」不能同时
// 成立 ⇒ 裁决是 **folds 表只存摘要 + 元数据，不存 `text`**，替代文本在**读侧**现拼。于是轮记录上
// 那份 `foldedFacts`（#470-A1 的兼容期双写）停写，本模块就是它唯一的替代来源。
//
// 三条口径（实测依据写在 issue #1284 的收尾报告里，这里只复述结论）：
//   ① **旧账本原样读**：停写之前落的行带着 `text` ⇒ 逐字返回，**不重算**（重算就毁了「续跑回填
//      的字节 == 崩溃前模型看到的字节」那条 #738 承诺）。
//   ② **模型折：`text` 就是 `description`**——`src/compact/fold-llm.js` 在无 `## ` 小节时
//      把 `body` 退成 `描述` 的文本（issue #1195），而写侧 `toFoldRecord` 的 `description` 列
//      存的就是这一份（本单把它的优先序改成 `summary ?? text ?? increment.text`，见该函数注释）。
//   ③ **机械折：纯函数重抽**——区间行 + 工具足迹 + 工具调用清单 + 取回提示，全部从**被折的那批
//      轮次**重算（那些轮次仍在账本里，只是不再出现在模型上下文里）。这条是 ② 的兜底：列里
//      `description` 空白/缺失（宿主自写行、被裁过的行）才走到。
//
// 纯函数纪律：不读时钟、不碰 IO、不调模型；只 import 同层的既有零件（同一把字节尺子、同一个
// 机械摘要器），这样「现场拼」与「当年写下的」在机械路径上**按构造同形**。

import { clampFactsText, FOLDED_FACTS_MAX_BYTES } from "./fold-summary-journal.js";
import { summarizeFoldedPayload } from "./fold-statistical.js";

/** 非空（trim 后非空）字符串：与 `fold-record.js#textColumn` 同一把尺子。 */
function textValue(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** 安全正整数列值；拿不到 `undefined`（无事实不写键，不用 0 顶替）。 */
function intValue(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) > 0
    ? /** @type {number} */ (value)
    : undefined;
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
 * 从轮记录里取出**被折区间**那些轮的消息（重抽工具清单的原料）。
 *
 * 轮号来源按现实现的三种形状依次认：`round` / `round_no` / `roundNumber`；一条轮记录可能带
 * `messages`（引擎轮行折叠视图）或直接自己就是一条消息（宿主自写行）。**区间外的一律不收**，
 * 区间内没有消息的轮次跳过——机械摘要器只数它拿得到的 `tool_use`。
 *
 * @param {any[]} roundRecords
 * @param {{ from?: number, to?: number }} range 闭区间；`from` 缺 ⇒ 从 1 起，`to` 缺 ⇒ 不设上界
 * @returns {any[]} 按轮号升序拼接的消息数组
 */
export function messagesFromRoundRecords(roundRecords, range = {}) {
  const from = intValue(range.from) ?? 1;
  const to = intValue(range.to) ?? Number.POSITIVE_INFINITY;
  const rows = (Array.isArray(roundRecords) ? roundRecords : [])
    .map((record) => {
      const round = intValue(record?.round)
        ?? intValue(record?.round_no)
        ?? intValue(record?.roundNumber);
      return { round, record };
    })
    .filter(({ round }) => round !== undefined && round >= from && round <= to)
    .sort((left, right) => /** @type {number} */ (left.round) - /** @type {number} */ (right.round));
  /** @type {any[]} */
  const messages = [];
  for (const { record } of rows) {
    if (Array.isArray(record?.messages)) messages.push(...record.messages);
    else if (record && typeof record === "object" && record.kind !== "message"
      && (typeof record.role === "string" || record.content !== undefined)) {
      messages.push(record);
    }
  }
  return messages;
}

/**
 * 现场拼出**这一折**的替代文本（`foldedFacts.text` 的替代物）。
 *
 * 优先级（逐条对应文件头的 ①②③）：
 *   ① `fold.text` 非空 ⇒ **原样返回**（旧账本只读兼容，零重算）；
 *   ② `description` / `summary` / `increment.text` 首个非空 ⇒ 原样返回（模型折就落在这里：
 *      `description` 就是当年 fed 进上下文的那一份）；
 *   ③ 都拿不到 ⇒ 从 `rounds`（被折轮次）重抽机械替代物，并按 `maxBytes` 前缀夹断——与写侧
 *      `buildFoldedFacts` 用的是**同一个** `summarizeFoldedPayload` 与**同一个** `clampFactsText`。
 *
 * 三条都拿不到（既没有列内文本、也没有可重抽的轮次）⇒ `undefined`：调用方自己决定是降级还是
 * 报缺，本函数不猜、不抛。
 *
 * @param {{
 *   fold?: any,
 *   rounds?: any[],
 *   recoveryHint?: string,
 *   maxBytes?: number,
 *   navigationRecord?: any,
 * }} input
 * @returns {string|undefined}
 */
/**
 * 这一折是不是**引擎自写的机械替代物**？判据不是猜来源（`origin` / `source` 从来不是列，事后
 * 无从查起），而是**逐字复核引擎自写的那句范围行**：`summarizeFoldedPayload` 的第一句
 * 「【上下文折叠·vN·…】早期第 X–Y 轮（共 N 轮）已折叠。」完全由 `from_round` / `cut_round` /
 * `rounds` 三列算出，模型写的正文不会以它开头（模型折的 `text` 是摘要器交回的正文，最多带
 * `## ` 小节）。评审 P2-3 要的正是这个区分：机械折的正文**属于被折的那些轮次**，列里那份只是
 * 当年算好的副本，读侧应当从轮次重抽，而不是把列当成权威来源。
 *
 * @param {string} column 列内文本
 * @param {any} fold 折叠行（取区间三列）
 * @returns {boolean}
 */
function looksLikeEngineMechanicalText(column, fold) {
  const from = intValue(fold?.fromRound) ?? intValue(fold?.from);
  const to = intValue(fold?.cutRound) ?? intValue(fold?.toRound) ?? intValue(fold?.to);
  if (from === undefined || to === undefined) return false;
  const count = intValue(fold?.rounds) ?? (to >= from ? to - from + 1 : undefined);
  const probe = String(summarizeFoldedPayload([], {
    from, to, ...(count === undefined ? {} : { count }), recoveryHint: "",
  }));
  const marker = probe.slice(0, probe.indexOf("已折叠。") + "已折叠。".length);
  return marker.length > 0 && column.startsWith(marker);
}

/**
 * 把列内文本拆成「骨架 + 引擎自写的取回提示行」。提示行**不是**从轮次能重算的东西（它取决于
 * 折叠当时有没有笔记工具、笔记状态如何），所以重抽时要把它**原样接回去**，否则同一份账本读两次
 * 会差那几个字（实测差异：落盘的是「原因：无笔记工具」，默认句是「原因：无笔记证据」）。
 * 共有前缀取默认句与三种无证据变体都有的那半句；宿主自定义的提示认不出来 ⇒ 返回 `hint: undefined`，
 * 调用方据此**退回列内原文**（宁可不重抽，也不把宿主写的句子换成默认句）。
 */
function splitEngineHint(column) {
  const index = column.indexOf("\n需要原文请重读");
  return index >= 0
    ? { body: column.slice(0, index), hint: column.slice(index + 1) }
    : { body: column, hint: undefined };
}

/** 从**被折轮次**重抽机械替代物（区间行 + 工具足迹 + 工具清单 + 取回提示），按 `maxBytes` 前缀夹断。 */
function recomposeMechanicalText(input, recoveryHint) {
  const fold = input.fold ?? {};
  const from = intValue(fold.fromRound) ?? intValue(fold.from);
  const to = intValue(fold.cutRound) ?? intValue(fold.toRound) ?? intValue(fold.to);
  const messages = Array.isArray(input.rounds) ? input.rounds : [];
  if (messages.length === 0 && to === undefined) return undefined;
  const count = intValue(fold.rounds) ?? (to !== undefined ? to - (from ?? 1) + 1 : undefined);
  const raw = summarizeFoldedPayload(messages, {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(count === undefined ? {} : { count }),
    ...(recoveryHint === undefined ? {} : { recoveryHint }),
    ...(input.navigationRecord === undefined ? {} : { navigationRecord: input.navigationRecord }),
  });
  const budget = Number.isSafeInteger(input.maxBytes) && /** @type {number} */ (input.maxBytes) > 0
    ? /** @type {number} */ (input.maxBytes)
    : FOLDED_FACTS_MAX_BYTES;
  return clampFactsText(String(raw).trim(), budget).text;
}

/**
 * 现场拼出**这一折**的替代文本（`foldedFacts.text` 的替代物）。
 *
 * 优先级：
 *   ① `fold.text` 非空 ⇒ **原样返回**（旧账本只读兼容，零重算——重算就毁了「续跑回填的字节 ==
 *      崩溃前模型看到的字节」那条 #738 承诺）；
 *   ② `fold.rounds`（被折轮次）在场**且**列内文本被认出是引擎自写的机械替代物 ⇒ **从轮次重抽**
 *      （评审 P2-3：工具清单属于被折的那些轮，列里那份只是副本；轮次内容变了，拼出来就得跟着变），
 *      提示行从列里原样接回；认不出提示行（宿主自定义）⇒ 退回列内原文，不拿默认句顶替；
 *   ③ 列内文本是模型写的正文（`description` / `summary` / `increment.text`）⇒ 原样返回：模型折
 *      的正文**不能**从轮次重算，列就是唯一权威；
 *   ④ 列内根本没有文本 ⇒ 从轮次重抽（宿主自写行、被裁过的行）。
 *
 * 全都没有 ⇒ `undefined`：调用方自己决定是降级还是报缺，本函数不猜、不抛。
 *
 * @param {{
 *   fold?: any,
 *   rounds?: any[],
 *   recoveryHint?: string,
 *   maxBytes?: number,
 *   navigationRecord?: any,
 * }} input
 * @returns {string|undefined}
 */
export function composeFoldFactsText(input = {}) {
  const direct = textValue(input.fold?.text);
  if (direct !== undefined) return direct;

  const column = foldColumnText(input.fold);
  const rounds = Array.isArray(input.rounds) ? input.rounds : [];
  if (column === undefined) {
    return recomposeMechanicalText(input, input.recoveryHint);
  }
  if (rounds.length > 0 && looksLikeEngineMechanicalText(column, input.fold)) {
    const { hint } = splitEngineHint(column);
    if (hint !== undefined || input.recoveryHint !== undefined) {
      const recomposed = recomposeMechanicalText(input, input.recoveryHint ?? hint);
      if (recomposed !== undefined) return recomposed;
    }
  }
  return column;
}

/**
 * 现场拼**并**产出一份旧形状 `foldedFacts`（读侧消费者仍按旧形状读：`resume-fold-trim` 挑裁切
 * 替代物、`recall-runner` 取归档正文）。
 *
 * 只补两格：`text`（现场拼的那一份）与 `bytes`（它的 UTF-8 字节数，与写侧同一把尺子）；
 * 拼不出来就**不加键**（无事实不写键），其余键原样带过去。
 *
 * @param {{ fold?: any, rounds?: any[], recoveryHint?: string, maxBytes?: number }} input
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
  }
  return composed;
}
