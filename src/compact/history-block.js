// @ts-check
// issue #1012：摘要块**唯一插入点**所用的纯函数（编排层调用，本身零状态）。
//
// 背景：前五版都把「插入摘要块」放进某条分支（机械兜底那一支），于是「策略折完已经装得下」
// 那条路整条绕过 ⇒ 分层块根本不出现。第六版把插入点定在 `orchestrator.js` 里
// `pinFedSummaryBlock(` 之前那一刻（折叠层已定稿、安全层与 user-turn 守卫未动），并且
// **循环总是拥有那块**：先把别人写的块摘掉，再插自己这一份。
//
// 「摘掉谁」只有两种身份来源，都不按形状猜：
//   ① **循环自己写的块** —— 带 `HISTORY_BLOCK_PREFIX`（前缀是**身份**，不是来源证明，见
//      `stripHistorySummaryBlocks` 的注释：任何以它开头的宿主/用户文本都会被当成自己人摘掉）；
//   ② **策略这次自己插的块** —— 调 `compact()` 前对入参做**值级**快照（多重集合），返回后做
//      多重集合差，「返回里有、基线里没有」的那些 text 块就是策略新写的正文 ⇒ 摘掉，由循环
//      按账本分层重渲染取代（摘掉的策略原文仍逐字记在账本那一折的 `description` 里，但模型
//      真正看到的是循环重渲染那份——二者不是同一段文本，详见下方「口径差」注释）。
//
// 零 npm 依赖；不修改入参（重建的消息/块都是新对象，原对象逐字不动）。
//
// 「已移除正文」记账与本模块的口径差（issue #1012 未验证第 3 条，**已知、未修**）：
//   `removeStrategySummaryBlocks` 在唯一插入点把策略这次自插的那块摘要**摘掉**，循环紧接着按账本
//   （含这一折）分层重渲染一份块取代它。于是**真正送进模型的是分层重渲染那份**，而折叠账本里那一折
//   的 `description`/`increment.text` **仍是策略写的那份原文**（见上「摘掉的策略原文仍逐字记在账本」）。
//   ⇒ 这是一处**正文/来源不一致**，不是「多出一个块」：账本登记的「已移除/已摘要正文」是策略原文，
//   真实送进模型的那一块是循环重排后的措辞/聚合，两段文本字面就对不上（拿账本去核对喂给模型的
//   正文，会对不上这一折的措辞与聚合边界）。
//   ⚠ **未验证**：重渲染那份与策略原文是否信息**等价**——本模块既没断言、也没有测试覆盖这件事；
//   这里只写明「字面不同、来源不同」，**不**声称二者等价，也**不**据此声称「不影响正确性」。
//   未修原因：要一致就得统一折叠账本→投影→resume replay 三处的正文来源口径，牵动面大且会动既有
//   精确断言，故本单只写明口径、不动账。

import { FOLD_SUMMARY_MARKER } from "./fold-statistical.js";

/**
 * 循环自己写的历史块的身份前缀（issue #1012 正文 C-3：「我们自己拥有的稳定前缀」）。
 * 用途只有一个：下一次替换时认得自己写的那块。换代时这里跟着换代。
 */
export const HISTORY_BLOCK_PREFIX = "【历史层·v1】";

/** 一条消息的 `content` 块数组（字符串正文归一成一个 text 块，与 `pinFedSummaryBlock` 同口径）。 */
function blocksOf(message) {
  if (typeof message?.content === "string") {
    return [{ type: "text", text: /** @type {string} */ (message.content) }];
  }
  return Array.isArray(message?.content) ? message.content : [];
}

/** 一条消息里的全部 text 块（**不只 `content[0]`**——判据 ② 要求逐块扫）。 */
function textBlocksOf(message) {
  return blocksOf(message).filter((block) => block?.type === "text");
}

/** 一条消息里全部 text 块的正文（按原序）。 */
export function textBlockTextsOf(message) {
  return textBlocksOf(message)
    .map((block) => (typeof block.text === "string" ? block.text : ""));
}

/**
 * 全部 text 块正文的**多重集合**（`Map<text, count>`）——差集比较的基线形状。
 *
 * 为什么是值级快照而不是引用集合：`compact()` 可以**原地改并返回同一个数组**（copilot 复审
 * #1018 第 1 条之一），那时入参对象与返回对象根本分不开；而正文的计数是拷贝出来的**值**，
 * 原地追加照样看得见。
 *
 * @param {object[]} messages
 * @returns {Map<string, number>}
 */
export function multisetOfTextBlocks(messages) {
  const counts = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const text of textBlockTextsOf(message)) {
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * 多重集合差：`messages` 里有、`baseline` 里没有的那些 text 块（含「基线有 1 块、返回有 3 块」
 * 这种**新增的那 2 块**）。
 *
 * ⚠ 已知坑（copilot 复审 #1018 第 1 条，三个都写在这里而不是藏在调用点）：
 *   · **原地修改并返回同一数组** ⇒ 已由调用方的值级基线解决（`multisetOfTextBlocks` 取的是正文值）；
 *   · **文本块拆分 / 合并** ⇒ 拆成两半时两半都不在基线里 ⇒ **两块都被判成新增并摘掉**。这是
 *     刻意接受的代价：策略不该去拆**别人**的块（它要摘的是被折轮，摘完由循环重渲染），而摘掉
 *     并不丢内容——正文早已进归档与账本；
 *   · **策略把摘要替换进已有 user 消息**（差集为空）⇒ 单靠差集会漏，所以另有一条兜底：
 *     以 `FOLD_SUMMARY_MARKER` 开头的块**无条件**摘掉（见 `removeStrategySummaryBlocks`）。
 *
 * @param {Map<string, number>} baseline 调 `compact()` **之前**的入参快照
 * @param {object[]} messages `compact()` 的返回值
 * @returns {Map<string, number>}
 */
export function addedTextBlockCounts(baseline, messages) {
  const now = multisetOfTextBlocks(messages);
  const added = new Map();
  for (const [text, count] of now) {
    const before = baseline instanceof Map ? (baseline.get(text) ?? 0) : 0;
    if (count > before) added.set(text, count - before);
  }
  return added;
}

/**
 * 把「以 `HISTORY_BLOCK_PREFIX` 开头」的块按**位置**拆掉（判据 ②：前缀不是万能的）。
 *
 * 两条规则，逐条对应 issue #1012 的 ②：
 *   · 块**以**前缀开头 ⇒ 整块删掉（这一整块都是循环自己写的）；
 *   · 块**包含**前缀但不在块首（策略把两块合并了）⇒ 从该前缀起切到块尾（前缀之后必然是循环
 *     自己写的内容），切完为空则删该块；
 *   · 扫描范围是**每条消息的每个 text 块**，不是只看 `content[0]`。
 *
 * ⚠ 前缀是**身份**而不是来源证明：以它开头的宿主/用户文本会被一起摘掉（第六版判据 4 钉住的
 * 就是这个取舍——「宿主写了引擎的开头」这种碰撞认下来，换「永不错堆两块」）。
 *
 * @param {object[]} messages
 * @returns {{ messages: object[], removed: string[], rebuilt: object[] }} `rebuilt` = 换了对象的
 *   那些**新**消息（调用方要把它们记进「折叠前就有的消息」集合，否则它们会被当成折叠新造的块）
 */
export function stripHistorySummaryBlocks(messages) {
  const removed = [];
  /** @type {object[]} */
  const rebuilt = [];
  /** @type {object[]} */
  const result = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (typeof message?.content === "string") {
      const cut = cutFromPrefix(message.content);
      if (cut === undefined) {
        result.push(message);
        continue;
      }
      if (cut === null || cut === "") {
        removed.push(message.content);
        continue;
      }
      const clone = { ...message, content: cut };
      rebuilt.push(clone);
      result.push(clone);
      continue;
    }
    const blocks = blocksOf(message);
    if (!Array.isArray(message?.content)) {
      result.push(message);
      continue;
    }
    /** @type {object[]} */
    const kept = [];
    let changed = false;
    for (const block of blocks) {
      const text = block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
      if (text === undefined) {
        kept.push(block);
        continue;
      }
      if (text.startsWith(HISTORY_BLOCK_PREFIX)) {
        removed.push(text);
        changed = true;
        continue;
      }
      const cut = cutFromPrefix(text);
      if (cut === undefined) {
        kept.push(block);
        continue;
      }
      changed = true;
      if (cut === null) {
        removed.push(text);
        continue;
      }
      removed.push(text.slice(text.indexOf(HISTORY_BLOCK_PREFIX)));
      if (cut !== "") kept.push({ ...block, text: cut });
    }
    if (!changed) {
      result.push(message);
      continue;
    }
    // 块被摘空 ⇒ 这条消息没有正文了，整条删掉（留一条空消息会被安全层/user-turn 守卫当成内容）。
    if (kept.length === 0) continue;
    const clone = { ...message, content: kept };
    rebuilt.push(clone);
    result.push(clone);
  }
  return { messages: result, removed, rebuilt };
}

/**
 * 块**中间**出现前缀时切掉「从前缀起到块尾」那一段。
 *
 * @param {string} text
 * @returns {string|null|undefined} `undefined` = 块里没有前缀（别动）；`null` = 整块都是循环写的
 *   （删块）；其余 = 切剩下的前段（可能是空串 ⇒ 调用方删块）
 */
function cutFromPrefix(text) {
  const index = text.indexOf(HISTORY_BLOCK_PREFIX);
  if (index < 0) return undefined;
  if (index === 0) return null;
  return text.slice(0, index).trimEnd();
}

/**
 * 摘掉**策略这次**写进返回值的块：多重集合差命中的那些正文，加上「以 `FOLD_SUMMARY_MARKER`
 * 开头」的块（兜底「策略把摘要替换进已有 user 消息 ⇒ 差集为空」那一格，以及引擎兜底
 * `prependFoldSummary` 写的那一块——它的正文就是机械摘要，天然以该 marker 开头）。
 *
 * 摘掉的正文不会丢：账本里那一折的 `description` 就是同一份正文，循环紧接着按「账本 + 本折」
 * 重渲染。
 *
 * @param {object} input
 * @param {object[]} input.messages
 * @param {Map<string, number>} [input.added] `addedTextBlockCounts` 的结果（计数会被本次消耗）
 * @param {string} [input.marker]
 * @returns {{ messages: object[], removed: string[], rebuilt: object[] }}
 */
export function removeStrategySummaryBlocks(input = { messages: [] }) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const marker = typeof input.marker === "string" && input.marker !== ""
    ? input.marker
    : FOLD_SUMMARY_MARKER;
  const remaining = input.added instanceof Map ? new Map(input.added) : new Map();
  const removed = [];
  /** @type {object[]} */
  const rebuilt = [];
  /** @type {object[]} */
  const result = [];
  for (const message of messages) {
    const blocks = blocksOf(message);
    const isArrayContent = Array.isArray(message?.content);
    /** @type {object[]} */
    const kept = [];
    let changed = false;
    for (const block of blocks) {
      const text = block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
      if (text === undefined) {
        kept.push(block);
        continue;
      }
      let hit = text.startsWith(marker);
      if (!hit) {
        const count = remaining.get(text) ?? 0;
        if (count > 0) {
          remaining.set(text, count - 1);
          hit = true;
        }
      }
      if (!hit) {
        kept.push(block);
        continue;
      }
      changed = true;
      removed.push(text);
    }
    if (!changed) {
      result.push(message);
      continue;
    }
    if (!isArrayContent) {
      // 字符串正文：整条消息就是一块。摘空 ⇒ 删条，否则换成剩下的部分（这里没有「剩下」的形状）。
      if (kept.length > 0) {
        const clone = { ...message, content: kept };
        rebuilt.push(clone);
        result.push(clone);
      }
      continue;
    }
    if (kept.length === 0) continue;
    const clone = { ...message, content: kept };
    rebuilt.push(clone);
    result.push(clone);
  }
  return { messages: result, removed, rebuilt };
}

/**
 * 剥掉正文里引擎自己写的 marker（`FOLD_SUMMARY_MARKER`）。
 *
 * 为什么在这里剥而不动 `render-input.js`：分层块的正文会把这一折的 `description` **嵌进去**，
 * 而机械 `description` 的开头正是那个 marker——不剥的话循环自己那块里会留着 marker，
 * 「策略那块被摘掉 ⇒ marker 块数 0」这条判据根本不可能成立。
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
 * 缺必需列的行**不在这里判死**，交给 `renderInputFromFoldRecords` 归进 `skipped`（口径唯一）。
 *
 * @param {any} row
 * @param {number} index 入账序（旧 → 新），没有 `seq` 时按序补号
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
  return {
    seq,
    ...(fromRound === undefined ? {} : { fromRound }),
    ...(toRound === undefined ? {} : { toRound }),
    ...(description === undefined || description === "" ? {} : { description }),
    ...(title === undefined || title === "" ? {} : { title }),
  };
}
