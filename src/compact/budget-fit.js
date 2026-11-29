// @ts-check
// issue #643 —— 预算兜底（库层 `sliding-window` 那一发）的两处行为修正。
//
// 病根（0.29.0 实测，issue 正文 §1/§2）：上下文略超预算（14,692 / 12,000 = 1.22）且
// 可折轮数 ≤ `keepRounds`（默认 6）时，配置的策略折 **0** 轮，接着引擎兜底写死
// `keepRounds: 0`（= 把所有可折轮次全折掉）⇒ 14,692 tok 被清成 **150 tok**，而摘要器
// 一次都没被调用（`foldLlm.triggered` 恒 0、`slidingWindow.triggered` 恒 1）。模型手里
// 只剩任务原文 + 一行通用 stub，只好把同一批文件重读一遍又一遍。
//
// 本模块只做两件事，且都发生在**引擎侧**：
//   ① `foldWithinBudget`：兜底的 `keepRounds` 从「数量」退化成**保留上界**——从最老一轮
//      开始逐轮多折，`estimate <= budgetTokens` 即停（= #464 C 档「折到够用就停」）；
//   ② `prependFoldSummary`：把 `sliding-window` **已经算好的**机械摘要（范围句 / 工具足迹 /
//      清单 / stub，`summarizeFoldedPayload` 的产物）prepend 进 head（= #464 B 档
//      「兜底也产摘要」），模型不再只拿到结构骨架。
//
// 四条边界（改之前先读，改错会静默改语义）：
//   · **不改 `sliding-window` 本身**：`test/compact/folded-facts.test.js` 钉着「直接调用时
//     摘要只落账、不进 `compactedMessages`」——那是它自己的契约。拟合与 prepend 都在这里。
//   · **不改默认策略、不改 `keepRounds` 默认值 6**：默认值 6 是宿主语义（#614 只换了默认
//     策略名），本模块只在兜底那一发把它当上界用。
//   · **预算装不下可折内容时不静默清空**：折到 `keepRounds: 0`（= 能折的都折了）即收手，
//     交给引擎既有的显式劣化闸门（#608 `budget_below_working_set`）与安全层——那两处的
//     语义本模块一个字都没动。
//   · 拟合只认**保留轮数**这一个旋钮：`protectedMessage` / 续接块 / 工作集地板都由
//     `selectFoldedRounds` 在策略内部守（本模块不另写一套「哪些轮能折」）。

import { groupIntoRounds } from "../messages/rounds.js";
import { estimateMessageTokens, estimateTokens } from "../tokens.js";
import { isRealUser } from "./helpers.js";
// 261129-09 修复轮：判「这一块是不是引擎自己写进去的摘要块」要用到那两个形状（分层块降级行与
// 机械摘要 marker）。两边都不 import 本模块（`history-render.js` 只 import `../tokens.js`，
// `fold-statistical.js` 不碰 `budget-fit.js`）⇒ 无循环依赖。
import { CANNOT_FIT_NOTE } from "./history-render.js";
import { FOLD_SUMMARY_MARKER } from "./fold-statistical.js";

/**
 * 换 `keepRounds` 而**保住非枚举选项**（`roundNumbers` / `foldRecords` / `workingSetRecentRounds`
 * 都是 `Object.defineProperty` 挂上去的，展开语法会把它们静默丢掉——那等于让兜底看不见
 * 工作集地板与轮号，正是 #608 / #601 花了两单才修好的通道）。
 *
 * @param {Record<string, any>} options
 * @param {number} keepRounds
 * @returns {Record<string, any>}
 */
function withKeepRounds(options, keepRounds) {
  const next = { ...options, keepRounds };
  for (const key of Object.getOwnPropertyNames(options)) {
    if (Object.prototype.propertyIsEnumerable.call(options, key)) continue;
    Object.defineProperty(next, key, Object.getOwnPropertyDescriptor(options, key));
  }
  return next;
}

/**
 * 这一次折叠**要额外占的** token（摘要 prepend 进已有消息 ⇒ 只多一段 text 块，不多一条消息）。
 *
 * @param {{ foldedSummaryText?: string }} result
 * @returns {number}
 */
function summaryTokens(result) {
  const text = result?.foldedSummaryText;
  return typeof text === "string" && text !== "" ? estimateTokens(text) : 0;
}

/**
 * 兜底折叠：从最老一轮开始折，**进入预算即停**。
 *
 * 与 `strategy.compact(messages, { keepRounds: 0 })` 的差别只有一个方向：后者是「折到底」，
 * 这里是「折到够用」。两者在「折到 0 轮仍装不下」时收敛到同一发（全折），随后由引擎的
 * 显式劣化闸门 / 安全层接管——所以本函数**不会**把「预算真的装不下」伪装成「已经装下了」。
 *
 * 起手点用「逐轮估算累减」算一个近似解（`estimateMessageTokens` 是逐消息可加的），再向
 * 两侧各校正一两步：装不下就多折一轮，装得下就试少折一轮。于是常见路径只调 1~3 次
 * `compact()`，不必把每一档 keepRounds 都跑一遍。
 *
 * @param {{ compact: (messages: object[], options?: object) => Promise<any> }} strategy
 * @param {object[]} messages
 * @param {{ budgetTokens?: number } & Record<string, any>} [options]
 * @returns {Promise<any>} 策略的 `compact()` 返回值（与直接调用同形）
 */
export async function foldWithinBudget(strategy, messages, options = {}) {
  const budgetTokens = options?.budgetTokens;
  const { rounds } = groupIntoRounds(messages);
  // 上界是 `rounds.length`（= 一轮都不折）：调用方是「已经超预算」才会进来，但「预算充裕」那一格
  // （库消费者直接调 / 估算器与真实用量有偏差）必须能如实返回「没折」，不许强行折一轮。
  const maxKeep = rounds.length;
  // issue #873：本模块自己按 keepRounds **逐轮探**、并拿**外层** `budgetTokens` 跑 `fits()`——它要的是
  // 「折到装得下预算」，与策略新引入的「折到预算×`FOLD_TARGET_RATIO`」是两个不同的目标。为不把
  // 策略的新目标掺进这一发探轮（那会让 `keep` 的二分失效、把 `foldWithinBudget` 的语义改掉），转发
  // 给 `strategy.compact` 的选项里**删掉 `budgetTokens`** ⇒ 策略逐字退回旧行为（按 keepRounds 计数折）。
  // `fits()` 读的仍是下面闭包里的 `budgetTokens`，与转发无关。
  const compact = (keepRounds) => {
    const probe = withKeepRounds(options, keepRounds);
    delete probe.budgetTokens;
    return strategy.compact(messages, probe);
  };
  // 「够用」= 折后的估算 + 摘要块自己的开销都装进预算（摘要也是模型要读的 token）。
  const fits = (result) => !Number.isFinite(budgetTokens)
    || result.tokensAfter + summaryTokens(result) <= budgetTokens;

  // 没有预算（库消费者直接调）⇒ 逐字沿用旧行为（折到底），不在这里发明新语义。
  let keep = Number.isFinite(budgetTokens) ? maxKeep : 0;
  if (Number.isFinite(budgetTokens)) {
    const roundTokens = rounds.map((round) => estimateMessageTokens(round.messages));
    let remaining = estimateMessageTokens(messages);
    let folded = 0;
    while (remaining > budgetTokens && folded < rounds.length) {
      remaining -= roundTokens[folded];
      folded += 1;
    }
    keep = Math.max(0, Math.min(maxKeep, rounds.length - folded));
  }

  let result = await compact(keep);
  // 估算起手点装不下 ⇒ 逐轮多折（最多到 keepRounds: 0）。
  while (!fits(result) && keep > 0) {
    keep -= 1;
    result = await compact(keep);
  }
  // 装得下 ⇒ 逐轮少折，直到「再少一轮就装不下」——这一发才是「够用就停」。
  while (fits(result) && keep < maxKeep) {
    const fewer = await compact(keep + 1);
    if (!fits(fewer)) break;
    keep += 1;
    result = fewer;
  }
  return result;
}

/**
 * 把机械摘要 prepend 进 head（issue #643 B 档）。
 *
 * 落点与 `fold-statistical` / `fold-llm` 的 `prependSummary` 同口径：
 *   · `summaryRole: "system"` ⇒ 拼进**最后一条** system 消息的 `content[0]`；
 *     没有 system 消息时在最前面补一条（`validateMessages` 允许 system 打头）。
 *   · 否则 ⇒ 拼进 head 里**第一条真实 user 消息**的 `content[0]`（`groupIntoRounds` 的 head
 *     定义就是「到第一条真实 user 为止」，所以它一定在 head 里，不会误伤保留轮次里的
 *     `tool_result` 消息）。
 *
 * 空摘要 ⇒ 原样返回（不造空块；与 #470-A2「不写占位字面量」同口径）。
 *
 * @param {object[]} messages
 * @param {string | undefined} summaryText
 * @param {"user" | "system"} [summaryRole]
 * @returns {object[]}
 */
export function prependFoldSummary(messages, summaryText, summaryRole = "user") {
  if (typeof summaryText !== "string" || summaryText.trim() === "") return messages;
  const list = Array.isArray(messages) ? messages : [];
  const block = { type: "text", text: summaryText };

  if (summaryRole === "system") {
    const systemIndex = list.findLastIndex((message) => message?.role === "system");
    if (systemIndex < 0) {
      return [{ role: "system", content: [block] }, ...list];
    }
    const system = list[systemIndex];
    const content = typeof system.content === "string"
      ? [{ type: "text", text: system.content }]
      : Array.isArray(system.content) ? system.content : [];
    const updated = list.slice();
    updated[systemIndex] = { ...system, content: [block, ...content] };
    return updated;
  }

  const userIndex = list.findIndex((message) => isRealUser(message));
  if (userIndex < 0) return list;
  const user = list[userIndex];
  const content = typeof user.content === "string"
    ? [{ type: "text", text: user.content }]
    : Array.isArray(user.content) ? user.content : [];
  const updated = list.slice();
  updated[userIndex] = { ...user, content: [block, ...content] };
  return updated;
}

/** 分层块的块头：`history-render.js` 的分组行 / title 行 / 详细行 / 塌缩行**都以它开头**。 */
const LAYERED_BLOCK_HEAD_PATTERN = /^第 \d+–\d+ 轮/;

/**
 * 一块 text 是不是**引擎自己写进去的摘要块**（机械摘要或分层历块）。
 *
 * 为什么需要这个判据：`prependFoldSummary` 只会**追加**（它只把新块放到 `content` 首位，从不碰
 * 已有的块），所以连折两次就会**堆两块**（实测：4 次兜底折 ⇒ head 里 4 个块头）。而它也不能
 * 无条件拆掉首位那块：首位完全可能是用户的**任务原文**（首折时就是）。所以拆之前先问一句：
 * 这块像不像引擎自己写的？
 *
 * 三条形状都是引擎自己产的，不猜用户的写法：
 *   · 开头是 `第 a–b 轮` ⇒ 分层块（分组行 / title 行 / 详细行 / 塌缩行都仍它开头）；
 *   · 开头是 `CANNOT_FIT_NOTE` ⇒ 分层块的「什到装不下」降级行；
 *   · 开头是 `FOLD_SUMMARY_MARKER` ⇒ 机械摘要（`formatFoldSummary` 的首行就是 marker）。
 *
 * 口径边界（故意窄）：只看**开头**，不做子串搜索 ⇒ 一段提到 marker 的用户任务原文不会被误拆。
 * 代价：策略（`fold-llm` 等）写的摘要块如果既不仍 `第 a–b 轮` 也不以 marker 开头，本函数**不拆**
 * ⇒ 分层块可能与策略块共存。那是**不同作者**的两块，不在本片的替换范围内。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isFoldSummaryBlock(text) {
  if (typeof text !== "string") return false;
  const head = text.replace(/^\s+/, "");
  return LAYERED_BLOCK_HEAD_PATTERN.test(head)
    || head.startsWith(CANNOT_FIT_NOTE)
    || head.startsWith(FOLD_SUMMARY_MARKER);
}

/** 宿主控制句的锚子（`bin/final-guard.js` 的「[本 run 状态] …」那一句）。 */
const HOST_CONTROL_TEXT_MARK = "[本 run 状态]";

/**
 * 这一块**可以**被新一轮摘要块替掉吗？= 是摘要块形状，**且不载着别的东西**。
 *
 * 为什么要多这一道（S4 现场）：宿主会把控制句 `[本 run 状态] 已折叠 N 条早期输出…` **拼在**
 * 已有的折叠摘要块里（`src/run-state.js` 的 `upsertRunStateInMessages` 就按那个块就地更新）。
 * 如果只按形状就把它替掉，状态句会跟着旧块一起静默消失（实测：memento S4 末次请求里
 * `[本 run 状态]` 从 1 变成 0）——那与缺陷 1 同性质（内容倒退），比留一块旧摘要更糟。
 * 代价：那一角上旧块会多留一发（到下一轮重注状态句后照旧），而它至少不谎报内容。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
function isDroppableSummaryBlock(text) {
  if (!isFoldSummaryBlock(text)) return false;
  return !String(text).includes(HOST_CONTROL_TEXT_MARK);
}

/**
 * 把摘要块**替换**进消息流（而不是像 `prependFoldSummary` 那样**追加**）。
 *
 * 为什么需要（261129-09 缺陷 2）：兜底每一折都要把「到目前为止的全量历史」那块重发一次，而
 * `prependFoldSummary` 是 append 语义 ⇒ 要么堆出一串旧块（旧块只覆盖到它那一折，新折的轮次在旧块
 * 里根本没出现），要么调用方为了不堆块而「装不下就不塞」⇒ 消息流里留下的恰好是**那一折之前的旧块**
 * ⇒ 后来折掉的轮次**无声消失**。两者都是「老折无声消失」的变体，所以这里把它做成**替换**：
 * 先把目标消息首位那些「引擎自己写的旧摘要块」拆掉（按 `isFoldSummaryBlock`，从首位往下连续拆，
 * 顺便治好已经堆起来的存量），再走 `prependFoldSummary` 把新块放到同一个首位上。
 *
 * 落点与 `prependFoldSummary` **逐字同一套定位**（同一个 `summaryRole` 口径），只是多一步拆旧块；
 * 拆完还是交给它插入 ⇒ 块仍落在 `content[FOLD_SUMMARY_BLOCK_SLOT]`（= 首位），`pinFedSummaryBlock`
 * 那套「插入约定在下标 0」的身份钢依旧成立。
 *
 * 不拆的情况（直接等同 `prependFoldSummary`）：找不到目标消息、首位那块不像摘要块、或那块**载着
 * 宿主的控制句**（见 `isDroppableSummaryBlock`）。
 *
 * @param {object[]} messages
 * @param {string | undefined} summaryText
 * @param {"user" | "system"} [summaryRole]
 * @returns {object[]}
 */
export function replaceFoldSummary(messages, summaryText, summaryRole = "user") {
  if (typeof summaryText !== "string" || summaryText.trim() === "") return messages;
  const list = Array.isArray(messages) ? messages : [];
  const index = summaryRole === "system"
    ? list.findLastIndex((message) => message?.role === "system")
    : list.findIndex((message) => isRealUser(message));
  const dropStale = (candidates) => {
    let dropped = 0;
    while (dropped < candidates.length
      && candidates[dropped]?.type === "text"
      && isDroppableSummaryBlock(candidates[dropped].text)) {
      dropped += 1;
    }
    return dropped;
  };
  if (index < 0) return prependFoldSummary(list, summaryText, summaryRole);
  const message = list[index];
  const content = typeof message?.content === "string"
    ? [{ type: "text", text: message.content }]
    : Array.isArray(message?.content) ? message.content : [];
  const dropped = dropStale(content);
  if (dropped === 0) return prependFoldSummary(list, summaryText, summaryRole);
  const updated = list.slice();
  updated[index] = { ...message, content: content.slice(dropped) };
  return prependFoldSummary(updated, summaryText, summaryRole);
}
