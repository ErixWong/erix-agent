// issue #1035 切片 S1a：**分块顺序滚动改写**（rolling fold）。
//
// 治的病（现状缺陷，设计 v3 §2）：待折内容超过摘要器输入上界时，`fold-llm` 今天走
// `trimFoldedPayloadToLimits` **悄悄丢消息**——被丢掉的那些消息在摘要里根本没有，
// 而摘要看起来是完整的（读者无法分辨「没发生」与「没喂进去」）。
//
// 本模块的做法：先按**事务**分组（一条含 `tool_use` 的消息 + 紧随其后、按 `tool_use_id` 配对的
// 那些 `tool_result` 消息，copilot 复审 #1038 ①），再按**事务边界**装箱（缺省不在消息内部切，也
// 绝不把 `tool_use` 与它的 `tool_result` 分到两块，否则摘要器看到一次没有结果的调用），然后顺序
// 滚动改写 `draft_i = rewrite(draft_{i-1} + chunk_i)`，最终 draft 即本折摘要。
// 一条消息都不丢，代价是多发摘要调用（记账字段 `chunkCalls`）。
//
// 超上界的事务怎么处置（`oversizedPolicy`）：
//   · `"throw"`（默认）—— 明确抛 `fold_chunk_oversized`，绝不退回「悄悄丢」；
//   · `"collect"` —— 只收进 `oversized` 列表，交给调用方决定（测试观测用）；
//   · `"split"`（切片 S1b 已落地，issue #1149 扩充）—— 单条**纯文本**消息按码点再切
//     （`Array.from`，UTF-16 代理对永不切开），每片带 `splitFrom` / `partRange`；**含
//     `tool_result` 的消息**也可切（issue #1149）：每片仍是一个合法的 `tool_result` 块
//     （`tool_use_id` / `is_error` 保留 + `partRange` 声明残缺），所以不会被摘要器当成完整结果；
//     多消息事务切成「opener 原样 + 其余消息各自分片」。**切不动**（`tool_use` opener 自身超界、
//     `image` 等不可文本化块、上界小到连一个码点都放不下、空正文）仍抛 `fold_chunk_oversized`，
//     并逐项报出真实原因（`details.reason` / `details.items`）。
//     混合 `text`/`tool_use` 的消息**不切**（`tool_use` 是原子块）；纯文本切的 `partRange` 指的是
//     **拼接后文本**的码点区间、会丢 block 结构，`tool_result` 切的 `partRange` 是**那块正文**的
//     码点区间；切片只喂摘要器，永不作为协议消息回放。
// 仍**不做**的（S2 的事）：不动 `sliding-window` 兜底 / `safeTruncateMessages` 安全层 /
// `degradeReason`，也不删任何既有判据。（#1289 续：机械折叠兜底与 `summarizeFoldedPayload` 那族已从产品路径删除。）
import {
  estimateMessageTokens,
  estimateTokens,
  countEstimateCharacters,
  estimateTokensFromCharacterCounts,
  MESSAGE_OVERHEAD,
} from "../tokens.js";
import { KitError } from "../providers/errors.js";
import { assembleLogicalMessages } from "../store/message-rows.js";

/**
 * 每轮输出预算的压缩比：`O = floor(chunk.tokens / ratio)`。
 * 依据 S0 实验台（`scripts/experiments/s0-rolling-rewrite.mjs`，PR #1037）：定长滚动改写
 * 在 20:1 的压缩比下决策结论存活、噪声被丢、交接可答。
 */
export const DEFAULT_CHUNK_COMPRESSION_RATIO = 20;

/** 单轮输出预算的**下限**：再小就写不出五节形状合同。 */
export const MIN_ROLLING_OUTPUT_TOKENS = 160;

/**
 * 单轮输出预算的**绝对上限**（与 `SUMMARIZER_BOARD_MAX_TOKENS` 同数量级；再高就没有
 * 「压缩」可言了）。实际上限是 `min(ABSOLUTE, maxSummaryTokens)`。
 */
export const ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS = 1500;

/**
 * 一轮请求里除**块正文**之外的固定开销预留（token）：滚动改写前言 + 草稿前言。
 * 块上界 = 摘要器输入上界 − 这个预留 − 上一轮输出预算（draft 最多吃掉一个 `O`），
 * 否则「块刚好等于输入上界」的请求必然带着 draft 超窗。
 */
export const ROLLING_REQUEST_RESERVE_TOKENS = 64;

/** 预留换算成字节时按每 token 4 字节算（CJK 3 字节/字 ≈ 2 字节/token、ASCII ≈ 3.04，取宽的一侧）。 */
export const ROLLING_RESERVE_BYTES_PER_TOKEN = 4;

function normalizedBound(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function finiteNumber(value) {
  return Number.isFinite(value) ? Math.floor(value) : undefined;
}

/** 字节预算换算成 token 预算：按 `estimateTokens` 口径（宁可高估 token，块切小一点不亏）。 */
export function tokensForByteBudget(maxBytes) {
  const bytes = normalizedBound(maxBytes);
  return bytes === undefined ? undefined : estimateTokens("x".repeat(bytes));
}

function bytesOfMessage(message) {
  const body = typeof message?.content === "string"
    ? message.content
    : JSON.stringify(message?.content ?? "");
  return 16 + Buffer.byteLength(String(body ?? ""), "utf8");
}

/**
 * 稳定位置：`round` / `seq` 两种拼写都认（消息行 stamp 用 `round_no` / `msg_seq`）。
 *
 * issue #1149 诊断：连续运行（resume / 多轮）时**消息体上根本没有** `round` / `seq`——轮号活在
 * 账本行与宿主的 `compactOptions.roundNumbers` 里，于是错误永远报成 `round=unknown seq=unknown`，
 * 现场无法定位。这里加两个**可选回调**（`roundOf` / `seqOf`，经 `chunkFoldPayload` 的 limits
 * 传入）作**后备**取值：消息体自带的 stamp 仍然优先，回调只在消息体没有时兜底。
 * **绝不把轮号写回消息体**——消息体要过 `foldMessageFingerprint` / `store.appendRound` 序列化。
 */
function positionOf(message, { roundOf, seqOf } = {}) {
  const round = finiteNumber(
    message?.round ?? message?.round_no ?? roundOf?.(message),
  );
  const seq = finiteNumber(
    message?.seq ?? message?.msg_seq ?? seqOf?.(message),
  );
  return { round, seq };
}

/** 一条消息 content 里所有 `tool_use` 块的 id（非字符串 id 忽略）。 */
function toolUseIdsOf(message) {
  const content = message?.content;
  const ids = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === "tool_use" && typeof block.id === "string" && block.id !== "") {
        ids.push(block.id);
      }
    }
  }
  return ids;
}

/** 一条消息 content 里所有 `tool_result` 块的 `tool_use_id`。 */
function toolResultIdsOf(message) {
  const content = message?.content;
  const ids = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && block.type === "tool_result"
        && typeof block.tool_use_id === "string" && block.tool_use_id !== "") {
        ids.push(block.tool_use_id);
      }
    }
  }
  return ids;
}

/**
 * 按**事务**分组（copilot 复审 #1038 ①）：把 `tool_use` 和它配对的 `tool_result` 钉在同一组，
 * 装箱时才不会被块边界切开。
 *
 * 事务 = 一条含 `tool_use` 的消息 + 紧随其后、携带其**尚未配对** `tool_use_id` 那些 `tool_result`
 * 的消息（按 id 配对，**配齐即止**）；其余消息各自成一个单消息事务。
 * **闭合条件是 pending 清空**（copilot 复审 #1038 第二轮）：结果迟到（中间夹着别的消息）也
 * 照样吸收；未结清的调用吞到序列末尾，超上界就走 oversized 明确失败——绝不让块边界把调用与
 * 结果切开。`partOf` 分片已在上一步
 * 拼回一条逻辑消息，故分组发生在装配之后，分片不会自成一事务。
 *
 * @param {any[]} logical 已装配的逻辑消息序列
 * @returns {any[][]} 事务列表，保持原顺序
 */
export function groupIntoTransactions(logical) {
  /** @type {any[][]} */
  const transactions = [];
  for (let i = 0; i < logical.length;) {
    const opener = logical[i];
    const pending = new Set(toolUseIdsOf(opener));
    if (pending.size === 0) {
      transactions.push([opener]);
      i += 1;
      continue;
    }
    // 事务**只在 pending 清空时**才闭合（copilot 复审 #1038 第二轮）：
    //   · 结果可能不在紧接着的下一条（中间夹着别的消息）⇒ 一律吸收，不 break；
    //   · `tool_use` 永远没有结果（未结清的调用）⇒ 事务**吞到序列末尾**，而不是被当成
    //     「已闭合」后让后来的结果自成一事务（那正好会把调用和结果切到两个块里）。
    // 代价：未结清的调用会让事务变大；超过块上界就走 oversized 明确失败，不静默。
    const transaction = [opener];
    i += 1;
    while (i < logical.length && pending.size > 0) {
      const next = logical[i];
      for (const id of toolResultIdsOf(next)) pending.delete(id);
      transaction.push(next);
      i += 1;
    }
    transactions.push(transaction);
  }
  return transactions;
}

/**
 * 把折 payload 变成 `assembleLogicalMessages` 认的**账本行**形状。
 *
 * payload 里的条目通常是已经装配好的逻辑消息（`store.load()` 出来的），这里给每条造一个
 * 自成一行的行壳；**行形状**（自带 `messages` / `partOf` / `dedupKey`）原样透传，
 * 于是 `partOf` 分片仍按读侧**同一条**口径拼回一条逻辑消息 —— 分片绝不会被切到两块里。
 */
function payloadRows(list) {
  const rows = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (Array.isArray(item?.messages)) {
      rows.push(item);
      continue;
    }
    const key = typeof item?.dedupKey === "string" && item.dedupKey !== ""
      ? item.dedupKey
      : `payload:${index}`;
    const partOf = typeof item?.partOf === "string" && item.partOf !== "" ? item.partOf : undefined;
    rows.push({
      messages: [item],
      dedupKey: key,
      ...(partOf === undefined ? {} : { partOf }),
      ...(item?.round === undefined ? {} : { round: item.round }),
    });
  }
  return rows;
}

/**
 * 判断一条逻辑消息是否**可按码点切**，并取出它的「原文」（issue #1035 S1b）。
 *
 * 可切的充要条件：`content` 是字符串，或 `content` 是**全是 `text` block** 的数组。
 * 其余（含 `tool_use` / `tool_result` / `image` / `raw` 等非文本块）一律**原子**——
 * 半截 `tool_result` 是「看起来成功的错事实」（本模块开头的设计红线），绝不切；
 * 因此一条 `tool_result` 的正文本身超上界时走**另一条**路：`splitToolResultMessageIntoPieces`
 * （issue #1149）——它不展平成文本，而是逐块切片并**保留合法的 `tool_result` 块**。
 *
 * 备注：这行旧口径里的「只能明确失败（判据 3）」已被 issue #1149 推翻（那里一次并发读多个
 * 大文件就能让整条 run 直接死掉），但**本函数自身的行为逐字不变**。
 *
 * @param {any} message
 * @returns {string | undefined} 可切 ⇒ 原文；不可切 ⇒ `undefined`
 */
function splittableTextOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length > 0) {
    let text = "";
    for (const block of content) {
      if (!block || block.type !== "text" || typeof block.text !== "string") return undefined;
      text += block.text;
    }
    return text;
  }
  return undefined;
}

/**
 * 把一条**可按码点切**的消息切成若干片，每片 bytes / tokens 都不超上界（`fits` 口径）。
 *
 * 码点安全：用 `Array.from(text)` 拆到**完整码点**（UTF-16 代理对永不切开），逐码点累加
 * `countEstimateCharacters`（可加，故与整段一次估算逐字相等）与 `Buffer.byteLength` 估算
 * bytes / tokens；单片再加一个码点就超上界即收尾、另起一片。**连一个码点都放不下**
 * ⇒ 返回 `null`（无解），绝不产出空片、绝不死循环（判据 3 的死循环反向锁）。
 *
 * 片用**字符串 content**，于是 `bytes`/`tokens` 与 `bytesOfMessage`/`estimateMessageTokens`
 * 对同一片精确相等（字符串路径无 JSON 包装，可逐码点增量精确累加）。
 *
 * @param {any} message
 * @param {{ fits: (bytes:number, tokens:number)=>boolean, transactionIndex:number, messageIndex:number }} ctx
 * @returns {Array<{messages:any[], bytes:number, tokens:number,
 *   splitFrom:{transactionIndex:number,messageIndex:number}, partRange:{from:number,to:number}}> | null}
 *   成功 ⇒ 片列表（`partRange` 首尾相接、拼接 = 原文）；放不下任何码点 ⇒ `null`
 */
function splitTextMessageIntoPieces(message, { fits, transactionIndex, messageIndex }) {
  const text = splittableTextOf(message);
  if (text === undefined) return null;
  const codePoints = Array.from(text);
  // copilot 复审 #1039：**空串**（或若干空 `text` 块拼出来的空文本）会得到
  // `codePoints = []`，循环一次都不进
  // ⇒ 返回空片列表；调用方把「非 null」当成切成功 ⇒ **这条消息被静默吞掉**（既不进 chunk
  // 也不进 oversized）。零片必须等于「切不动」。
  if (codePoints.length === 0) return null;
  /** @type {Array<{messages:any[], bytes:number, tokens:number, splitFrom:{transactionIndex:number,messageIndex:number}, partRange:{from:number,to:number}}> } */
  const pieces = [];
  let cursor = 0;
  while (cursor < codePoints.length) {
    let cjk = 0;
    let other = 0;
    let byteLength = 0;
    let end = cursor;
    while (end < codePoints.length) {
      const unit = codePoints[end];
      const [deltaCjk, deltaOther] = countEstimateCharacters(unit);
      const nextCjk = cjk + deltaCjk;
      const nextOther = other + deltaOther;
      const nextBytes = 16 + byteLength + Buffer.byteLength(unit, "utf8");
      const nextTokens = MESSAGE_OVERHEAD + estimateTokensFromCharacterCounts([nextCjk, nextOther]);
      if (!fits(nextBytes, nextTokens)) break;
      cjk = nextCjk;
      other = nextOther;
      byteLength += Buffer.byteLength(unit, "utf8");
      end += 1;
    }
    if (end === cursor) return null; // 连一个码点都放不下 ⇒ 无解（不是空片，也不死循环）
    const from = cursor;
    cursor = end;
    pieces.push({
      messages: [{ ...message, content: codePoints.slice(from, end).join("") }],
      bytes: 16 + byteLength,
      tokens: MESSAGE_OVERHEAD + estimateTokensFromCharacterCounts([cjk, other]),
      splitFrom: { transactionIndex, messageIndex },
      partRange: { from, to: end },
    });
  }
  return pieces;
}

/**
 * 一个 `tool_result` 块的正文展平成文本（issue #1149）。
 *
 * 只认与 `splittableTextOf` **同口径**的两种正文：`content` 是字符串，或 `content` 是**全是
 * `text` block** 的数组。其余（`image` / 未知块 / 非字符串 `text`）⇒ `undefined`
 * ＝不可文本化 ⇒ 整条消息不切（fail-closed）。
 * 正文缺席（`{ type: "tool_result", tool_use_id }`）算**空正文**（返回 `""`）：它不是被丢掉的内容，
 * 而是由 `splitToolResultMessageIntoPieces` 单独成一**片**（`partRange {from:0,to:0}`，`tool_use_id`
 * / `is_error` 照旧保留）—— issue #1149 评审阻塞 1：静默省略就是丢内容。
 *
 * @param {any} block
 * @returns {string | undefined} 可文本化 ⇒ 正文；否则 `undefined`
 */
function toolResultBlockTextOf(block) {
  if (!block || block.type !== "tool_result") return undefined;
  const content = block.content;
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length > 0) {
    const texts = [];
    for (const inner of content) {
      if (!inner || inner.type !== "text" || typeof inner.text !== "string") return undefined;
      // issue #1149 评审阻塞 3：分隔符必须与摘要器侧的渲染（`provider-summarizer.js#textOfContent`）
      // **同一口径**——那边对同一个数组是「非空文本用 `\n` 连接」。折叠侧原先是无分隔直连，两边
      // 不一致 ⇒ `partRange` 的坐标与摘要器**实际看到的正文**错位，“片拼回去 == 模型读过的
      // 那段”只对折叠侧自己成立（多 text block 的工具结果正好碰到这条）。
      if (inner.text !== "") texts.push(inner.text);
    }
    return texts.join("\n");
  }
  return undefined;
}

/**
 * 这条消息可否按 `tool_result` 分片（issue #1149）。
 *
 * 充要条件：`content` 是**非空数组**，且**每一条都是**正文可文本化的 `tool_result` 块。
 * 混进任何别的块（`tool_use` / `image` / 未知块、`tool_result` 里夹 `image`）⇒ `null`：
 * 分片只搬 `tool_result` 的正文，**别的一概不搬**——宁可不切，也不能把原子块丢掉。
 *
 * @param {any} message
 * @returns {{ blocks: any[], texts: string[] } | null}
 */
function textualizableToolResultBlocksOf(message) {
  const content = message?.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  /** @type {any[]} */
  const blocks = [];
  /** @type {string[]} */
  const texts = [];
  for (const block of content) {
    if (!block || block.type !== "tool_result") return null;
    const text = toolResultBlockTextOf(block);
    if (text === undefined) return null;
    blocks.push(block);
    texts.push(text);
  }
  return { blocks, texts };
}

/**
 * 把一条**含 `tool_result` 块**的消息按块、按码点切片（issue #1149 核心修复）。
 *
 * 为什么这里可以切（S1b 判据 3「半截 `tool_result` 是错事实」被推翻的理由）：
 * S1b 不敢切是因为**展平成文本**后块结构一丢，摘要器就分不清「这条结果到底成没成」。
 * 本函数每片都是一个**合法的** `tool_result` 块——`tool_use_id` 与 `is_error` 原样保留，
 * 并带 `partRange` 显式声明「本片只是这条结果正文的 `from..to` 这一段」⇒ 残缺是**看得见**的，
 * 不会被当成完整结果（配套的提示词见 `fold-llm.js#rollingRewriteGuide`）。
 *
 * 片形状：`{ role, content: [ { type: "tool_result", tool_use_id, ...(is_error 保留),
 * content: <该片文本>, partRange: { from, to } } ] }`——**新建**对象，canonical 消息与其数组
 * 逐字节不变（片是喂摘要器的临时消息，不进账本）。
 *
 * **真实测量**：每片的 `bytes` / `tokens` 用 `bytesOfMessage` / `estimateMessageTokens` 现算，
 * 不按字符串长度估（块有 JSON 包装，正文里的引号 / 换行还要转义 ⇒ 字符串口径会低估）。
 * 上界用**二分**找最大可放前缀（加码点只会让两个测量都变大 ⇒ `fits` 对前缀单调），片数不失控。
 *
 * 码点安全：`Array.from` 拆到完整码点，UTF-16 代理对永不切开。
 * **连一个码点都放不下** ⇒ `null`（不产空片、不死循环）。
 *
 * `partRange` 的坐标系是**该块自己的正文**（每块从 0 起）：同一 `tool_use_id` 的各片按 `from`
 * 排序拼回，逐码点等于那块原文。
 *
 * @param {any} message
 * @param {{ fits: (bytes:number,tokens:number)=>boolean,
 *   transactionIndex:number, messageIndex:number }} ctx
 * @returns {Array<{messages:any[], bytes:number, tokens:number,
 *   splitFrom:{transactionIndex:number,messageIndex:number},
 *   partRange:{from:number,to:number}, toolUseId?: string, blockIndex:number}> | null}
 */
function splitToolResultMessageIntoPieces(message, { fits, transactionIndex, messageIndex }) {
  const parts = textualizableToolResultBlocksOf(message);
  if (parts === null) return null;
  const { blocks, texts } = parts;
  /** @type {Array<{messages:any[], bytes:number, tokens:number, splitFrom:any, partRange:any, blockIndex:number}>} */
  const pieces = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex];
    const codePoints = Array.from(texts[blockIndex]);
    /** 造一片的消息：新消息 + 新 `tool_result` 块，`partRange` 是本块正文的码点区间。 */
    const pieceMessage = (from, to) => ({
      ...message,
      content: [{
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        ...(block.is_error === undefined ? {} : { is_error: block.is_error }),
        content: codePoints.slice(from, to).join(""),
        partRange: { from, to },
      }],
    });
    /** 真实测量（不是字符串长度估算）。 */
    const measure = (from, to) => {
      const built = pieceMessage(from, to);
      return { bytes: bytesOfMessage(built), tokens: estimateMessageTokens([built]) };
    };
    if (codePoints.length === 0) {
      // issue #1149 评审阻塞 1：空正文的 `tool_result` **不许静默省略**。「空块 + 大块」同处一条
      // 消息是合法形状（工具没产出）：原先直接 `continue` 会让那个 `tool_use_id`（与 `is_error`）
      // 在片序列里**凭空消失** —— 不报错、也不进 `oversized`，只默默少一块，而
      // `trySplitTransaction` 已经把这条消息判成「切开了」（配对关系被改写）。
      // 口径：空块**单独成一片**（正文空串、`partRange {from:0,to:0}`）并用**真实测量**判它自己
      // `fits`；连空块都放不进一片 ⇒ 整条消息返回 `null`（fail-closed，不静默丢）。
      const measured = measure(0, 0);
      if (!fits(measured.bytes, measured.tokens)) return null;
      pieces.push({
        messages: [pieceMessage(0, 0)],
        bytes: measured.bytes,
        tokens: measured.tokens,
        splitFrom: { transactionIndex, messageIndex },
        partRange: { from: 0, to: 0 },
        ...(typeof block.tool_use_id === "string" && block.tool_use_id !== ""
          ? { toolUseId: block.tool_use_id }
          : {}),
        blockIndex,
      });
      continue;
    }
    let cursor = 0;
    while (cursor < codePoints.length) {
      // 一个码点都放不下 ⇒ 整条消息无解（不是「这片小一点」，是根本没片）。
      const single = measure(cursor, cursor + 1);
      if (!fits(single.bytes, single.tokens)) return null;
      // 二分最大可放 `end`：不变量 `fits(cursor, lo) === true`，答案落在 `[lo, hi]`。
      let lo = cursor + 1;
      let hi = codePoints.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const probe = measure(cursor, mid);
        if (fits(probe.bytes, probe.tokens)) lo = mid;
        else hi = mid - 1;
      }
      const measured = measure(cursor, lo);
      pieces.push({
        messages: [pieceMessage(cursor, lo)],
        bytes: measured.bytes,
        tokens: measured.tokens,
        splitFrom: { transactionIndex, messageIndex },
        partRange: { from: cursor, to: lo },
        ...(typeof block.tool_use_id === "string" && block.tool_use_id !== ""
          ? { toolUseId: block.tool_use_id }
          : {}),
        blockIndex,
      });
      cursor = lo;
    }
  }
  // 全是空正文 ⇒ 每块各成一空片（#1149 阻塞 1：空块也要保留 id / is_error）；一块都造不出才 `null`。
  return pieces.length > 0 ? pieces : null;
}

/** 超限项的原因 → 人读口径（issue #1149 诊断）。 */
const OVERSIZED_REASON_TEXT = Object.freeze({
  "multi-message-transaction": "多消息事务里有消息自身放不进一片（含 tool_use 的 opener 超界，或某个 tool_result 切不动）",
  "non-text-block": "含不可文本化的块（tool_use / image / 未知块），没有更小的可切单元",
  "atom-exceeds-bound": "单条消息连一个码点都放不下块上界（上界太小）",
});

/**
 * 判一条超限事务**为什么**切不动（issue #1149：错误要说清真实原因，别笼统一句）。
 *
 * - `"multi-message-transaction"`：多消息事务里至少一条消息自身放不进一片。
 * - `"atom-exceeds-bound"`：单条消息、正文可文本化（纯文本或可文本化的 `tool_result`），
 *   但连一个码点都放不下。
 * - `"non-text-block"`：单条消息且含不可文本化块（`tool_use` / `image` / 未知块）。
 *
 * @param {any[]} transaction
 * @returns {"multi-message-transaction" | "non-text-block" | "atom-exceeds-bound"}
 */
function oversizedReasonFor(transaction) {
  if (!Array.isArray(transaction) || transaction.length > 1) return "multi-message-transaction";
  const message = transaction[0];
  if (splittableTextOf(message) !== undefined) return "atom-exceeds-bound";
  if (textualizableToolResultBlocksOf(message) !== null) return "atom-exceeds-bound";
  return "non-text-block";
}

/**
 * 试着把一个**超上界的事务**在内部再切（仅 `oversizedPolicy: "split"` 下调用）。
 *
 * - **单消息**事务（issue #1149）：先走 S1b 的纯文本切分；**切不动才**再试 `tool_result`
 *   分片（`splitToolResultMessageIntoPieces`）。两条路都切不动 ⇒ `null`。
 * - **多消息**事务（S1b 一律不切，#1149 起可切）：切成「**opener 原样** + 其余消息各自分片」
 *   ——opener（含 `tool_use` 的那条）必须**自己**就放得进一片（`tool_use` 是原子块，永不切），
 *   其余每条要么整条放得进一片（**原样**、同一对象），要么按 `tool_result` 分片。
 *   **任何一条消息自身放不进一片 ⇒ 整个事务 `null`**（fail-closed：宁可判 oversized，也绝不
 *   把 `tool_use` 或超界的原子块丢掉，也绝不把一次调用和它的结果拆到两块去）。
 * - 片列表顺序 = 原顺序（opener 在前，其后按消息顺序展开各片）。
 *
 * @param {any[]} transaction
 * @param {{ fits: (bytes:number, tokens:number)=>boolean, transactionIndex:number }} ctx
 * @returns {any[] | null} 成功 ⇒ 片列表；切不动 ⇒ `null`（调用方据此进 `oversized`）
 */
function trySplitTransaction(transaction, { fits, transactionIndex }) {
  if (transaction.length === 1) {
    const message = transaction[0];
    const textPieces = splitTextMessageIntoPieces(message, {
      fits,
      transactionIndex,
      messageIndex: 0,
    });
    if (textPieces !== null) return textPieces;
    return splitToolResultMessageIntoPieces(message, {
      fits,
      transactionIndex,
      messageIndex: 0,
    });
  }
  /** @type {any[]} */
  const pieces = [];
  for (let messageIndex = 0; messageIndex < transaction.length; messageIndex += 1) {
    const message = transaction[messageIndex];
    const bytes = bytesOfMessage(message);
    const tokens = estimateMessageTokens([message]);
    if (fits(bytes, tokens)) {
      // 整条放得进一片 ⇒ **原样**进片（就是 canonical 那个对象本身，不复制、不改写）。
      pieces.push({
        messages: [message],
        bytes,
        tokens,
        splitFrom: { transactionIndex, messageIndex },
      });
      continue;
    }
    const subPieces = splitToolResultMessageIntoPieces(message, {
      fits,
      transactionIndex,
      messageIndex,
    });
    // 这条消息自己放不进一片 ⇒ 整个事务判 oversized（不许丢掉它继续切后面的）。
    if (subPieces === null) return null;
    pieces.push(...subPieces);
  }
  return pieces.length > 0 ? pieces : null;
}

/**
 * 按**事务边界**把待折消息切块（copilot 复审 #1038 ①）。
 *
 * 先 `assembleLogicalMessages` 把 `partOf` 分片拼回逻辑消息，再 `groupIntoTransactions` 按事务分组
 * （含 `tool_use` 的消息 + 紧随其后、按 `tool_use_id` 配对的结果消息；其余各自单消息事务），最后
 * **整事务装箱**：装入当前块会超上界 ⇒ 先结束当前块、整个事务起新块 ⇒ `tool_use` 与配对的
 * `tool_result` 永远同块。块内消息顺序与 payload 一致，`index` 从 0 递增。
 *
 * 上界口径：`maxChunkTokens ?? maxChunkBytes 换算`；**两者都给时取更紧的**（逐块判定要求
 * 同时满足两个上界）。
 *
 * 单个事务（含单条消息）就超上界的处理由 `oversizedPolicy` 决定（issue #1035 S1b）：
 *   · `"throw"`（默认，与 S1a 逐字一致）⇒ 收进 `oversized`，结尾直接抛 `KitError("fold_chunk_oversized")`，
 *     错误上带发起消息的 `round` / `seq` / `tokens` / `bytes` 与实际生效的上界；
 *   · `"collect"`（S1a 旧名 `onOversized`）⇒ 只收进 `oversized` 返回，不抛；
 *   · `"split"`（新增）⇒ 在**事务内部**再切：单条纯文本消息按**码点边界**切（代理对永不切开），
 *     含 `tool_result` 的消息按块分片（issue #1149，每片仍是合法 `tool_result` 块），每片带
 *     `splitFrom` / `partRange` 供追溯；**只有真的切不动**（`tool_use` opener 自身超界、不可文本化
 *     块、单条消息连一个码点都放不下）才退回 `oversized` 并抛错——明确失败，绝不悄悄丢，也绝不
 *     无限细分。
 *
 *
 * @param {any[]} messages 待折 payload（逻辑消息，或带 `partOf` 的账本行）
 * @param {{ maxChunkBytes?: number, maxChunkTokens?: number,
 *   onOversized?: "throw" | "collect",
 *   oversizedPolicy?: "throw" | "split" | "collect",
 *   roundOf?: (message:any)=>number|undefined,
 *   seqOf?: (message:any)=>number|undefined }} [limits]
 *   `oversizedPolicy` 缺省时退回旧名 `onOversized`，再缺省退回 `"throw"`。
 *   `roundOf` / `seqOf`（issue #1149）：消息体上没 `round` / `seq` 时的**非持久化**位置回调
 *   （`fold-llm` 从 `compactOptions.roundNumbers` 造 `WeakMap` 递进来）——轮号只用于**报错**，
 *   绝不写回消息体（消息体要过 `foldMessageFingerprint` / `store.appendRound` 序列化）。
 * @returns {{ chunks: Array<{index:number, messages:any[], bytes:number, tokens:number,
 *   splitFrom?: {transactionIndex:number, messageIndex:number},
 *   partRange?: {from:number, to:number}}>,
 *   oversized: any[], bounds: { maxChunkBytes?: number, maxChunkTokens?: number } }}
 *   `oversized` = 单条/单事务就超过块上界、且（`split` 下）切不动的消息（`collect` 时才会非空）
 */
export function chunkFoldPayload(messages, limits = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const byteBound = normalizedBound(limits.maxChunkBytes);
  const tokenBound = normalizedBound(limits.maxChunkTokens)
    ?? tokensForByteBudget(byteBound);
  if (byteBound === undefined && tokenBound === undefined) {
    throw new TypeError("chunkFoldPayload 需要 maxChunkBytes 或 maxChunkTokens 之一");
  }
  const fits = (bytes, tokens) => (byteBound === undefined || bytes <= byteBound)
    && (tokenBound === undefined || tokens <= tokenBound);

  // issue #1035 S1b：超上界事务的处理策略。`"throw"`（默认）/`"collect"` 与 S1a 逐字一致
  // （不走任何切片代码）；`"split"` 新增——超限事务在内部再切，切不动才失败。
  // 旧名 `onOversized` 仍生效，`oversizedPolicy` 优先。
  const policy = limits.oversizedPolicy ?? limits.onOversized ?? "throw";
  // issue #1149：轮号回调（只读、不写回消息体）。`split-round.js` / 宿主没传时行为逐字不变。
  const positionResolvers = {
    roundOf: typeof limits.roundOf === "function" ? limits.roundOf : undefined,
    seqOf: typeof limits.seqOf === "function" ? limits.seqOf : undefined,
  };

  const logical = assembleLogicalMessages(payloadRows(list));
  const transactions = groupIntoTransactions(logical);
  /** @type {any[]} */
  const oversized = [];
  /** @type {Array<{index:number, messages:any[], bytes:number, tokens:number}>} */
  const chunks = [];
  let current = null;
  for (let transactionIndex = 0; transactionIndex < transactions.length; transactionIndex += 1) {
    const transaction = transactions[transactionIndex];
    // 事务的字节 / token = 成员消息逐项累加（与旧的逐条口径一致）。
    let bytes = 0;
    let tokens = 0;
    for (const message of transaction) {
      bytes += bytesOfMessage(message);
      tokens += estimateMessageTokens([message]);
    }
    if (!fits(bytes, tokens)) {
      // S1b：`split` 策略下先试着在事务**内部**再切（消息边界 / 码点边界）。切得动 ⇒ 直接成块。
      // 每片索引 = 当时 `chunks.length`（递增）；切完把 `current` 置空，后续事务另起新块。
      if (policy === "split") {
        const pieces = trySplitTransaction(transaction, { fits, transactionIndex });
        if (pieces !== null) {
          for (const piece of pieces) chunks.push({ index: chunks.length, ...piece });
          current = null;
          continue;
        }
        // 落空 ⇒ 交回「切不动」，走下面的 oversized（判据 3 钉「不许无限细分」）。
      }
      // 事务整体超块上界且切不动 ⇒ oversized（明确失败）。
      // 单消息事务沿用旧字段口径（transactionSize=1）；多消息事务报发起那条 `tool_use` 的位置。
      const opener = transaction[0];
      const { round, seq } = positionOf(opener, positionResolvers);
      oversized.push({
        message: opener,
        index: logical.indexOf(opener),
        bytes,
        tokens,
        round,
        seq,
        transactionSize: transaction.length,
        maxChunkBytes: byteBound,
        maxChunkTokens: tokenBound,
        // issue #1149：记下**为什么**切不动，报错时直接报真实原因。
        reason: oversizedReasonFor(transaction),
      });
      continue;
    }
    // 只在**事务边界**开新块：装入这个事务会超上界 ⇒ 先结束当前块，整个事务起新块。
    if (current !== null && !fits(current.bytes + bytes, current.tokens + tokens)) {
      current = null;
    }
    if (current === null) {
      current = { index: chunks.length, messages: [], bytes: 0, tokens: 0 };
      chunks.push(current);
    }
    for (const message of transaction) current.messages.push(message);
    current.bytes += bytes;
    current.tokens += tokens;
  }

  if (oversized.length > 0 && policy !== "collect") {
    const first = oversized[0];
    const where = `round=${first.round ?? "unknown"} seq=${first.seq ?? "unknown"}`;
    const reason = first.reason ?? "non-text-block";
    // issue #1149：`split` 策略下不再说「本切片不切消息内部」（那时**已经切过**了），改成报
    // **真实原因**；`"throw"` / 缺省路径的文案逐字保持 S1a/S1b 原样（判据 4 的对拍口径）。
    const tail = policy === "split"
      ? `共 ${oversized.length} 项；已试过切片仍切不动，原因=${reason}`
        + `（${OVERSIZED_REASON_TEXT[reason] ?? reason}），逐项见 details.items`
      : `共 ${oversized.length} 项；本切片不切消息内部，明确失败`;
    const error = new KitError(
      "fold_chunk_oversized",
      `滚动折叠：单条消息或事务超过块上界（${where}，tokens=${first.tokens}`
        + `${(first.transactionSize ?? 1) > 1 ? `、事务含 ${first.transactionSize} 条消息` : ""} >`
        + ` maxChunkTokens=${tokenBound ?? "n/a"}/maxChunkBytes=${byteBound ?? "n/a"}），`
        + tail,
      { retryable: false },
    );
    Object.assign(error, {
      // issue #1081 复审：引擎自己构造的 details 打归属标记（落盘投影只认这个标记）。
      detailsOwnedByEngine: true,
      details: {
        round: first.round,
        seq: first.seq,
        tokens: first.tokens,
        bytes: first.bytes,
        // copilot 复审 #1038 第二轮：EN/CN 契约都承诺了这个字段，代码必须给（否则宿主按契约读
        // `details.transactionSize` 会拿到 undefined）。
        transactionSize: first.transactionSize ?? 1,
        oversized: oversized.length,
        maxChunkBytes: byteBound,
        maxChunkTokens: tokenBound,
        // issue #1149：上面的字段一个不删、不改名；这里**新增**「真实原因」与**全部**超限项
        // （每项 `round`/`seq`/`tokens`/`bytes`/`transactionSize`/`reason`），免得一长串超限项
        // 只报第一条、现场猜不出到底卡在哪。
        reason,
        items: oversized.map((item) => ({
          round: item.round,
          seq: item.seq,
          tokens: item.tokens,
          bytes: item.bytes,
          transactionSize: item.transactionSize ?? 1,
          reason: item.reason ?? "non-text-block",
        })),
      },
    });
    throw error;
  }
  return { chunks, oversized, bounds: { maxChunkBytes: byteBound, maxChunkTokens: tokenBound } };
}

/**
 * 单轮输出预算：`O = clamp(floor(chunk.tokens / ratio), MIN, min(ABSOLUTE, maxSummaryTokens))`。
 *
 * 上界取 `min(ABSOLUTE, maxSummaryTokens)`：本折最终摘要还要过 `enforceSummarySize`，
 * 滚动轮次写得比总预算还长等于白烧 token。
 *
 * @param {{ chunkTokens?: number, ratio?: number, minOutputTokens?: number,
 *   maxOutputTokens?: number, absoluteMaxOutputTokens?: number }} input
 * @returns {number}
 */
export function rollingOutputBudget(input = {}) {
  const ratio = Number.isFinite(input.ratio) && input.ratio > 0 ? input.ratio : DEFAULT_CHUNK_COMPRESSION_RATIO;
  const absolute = normalizedBound(input.absoluteMaxOutputTokens) ?? ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS;
  const cap = normalizedBound(input.maxOutputTokens) ?? absolute;
  const upper = Math.max(1, Math.min(absolute, cap));
  const lower = Math.min(upper, Math.max(1, normalizedBound(input.minOutputTokens) ?? MIN_ROLLING_OUTPUT_TOKENS));
  const wanted = Math.floor(Math.max(0, Number(input.chunkTokens) || 0) / ratio);
  return Math.max(lower, Math.min(upper, wanted));
}

/** 空 / 非字符串的 draft 是「摘要器没产出」，与 `fold-llm` 同一口径单列一类。 */
function assertUsableDraft(draft, index) {
  if (typeof draft !== "string") {
    throw new TypeError(`rollingSummarize invoke #${index} must return a string`);
  }
  if (draft.trim() === "") {
    const error = new TypeError("摘要器返回空内容");
    Object.assign(error, { code: "summarizer_empty_summary" });
    throw error;
  }
  return draft.trim();
}

/**
 * 顺序滚动改写：`draft_0 = ""`，每轮 `draft = rewrite(draft + chunk_i)`，输出 ≤ 当轮预算。
 *
 * 两个**必须分开**的变量（issue #1035 S1a 的硬约束）：
 *   · `priorSummary` —— 跨折续写种子（上一折的摘要），**只喂第一块**；
 *   · `rollingDraft` —— 折内滚动草稿，从第二块起喂给模型改写。
 * 把后者写成前者（或复用同一个变量）就等于「每块都只续写上一折的旧摘要、本折新内容从未被
 * 合并过」，判据 5 专门钉这一格。
 *
 * **总 deadline 共享**：`deadlineMs` 是**整折**的时间上界，每次 `invoke` 只拿得到
 * `deadlineAt - now()` 的**剩余时间**（不是每块各一份预算）；剩余 ≤ 0 或 `invoke` 自己
 * 报超时 ⇒ 抛 `KitError("summarizer_timeout")`。
 *
 * issue #1138 新增第三种收手：每完成一发就按**实测平均单发耗时**结账，剩余预算
 * `deadlineAt - now()` 小于「剩余块数 × 平均单发」⇒ 当场抛带 `details.failFast: true` 的
 * `summarizer_timeout`，**不再派发下一发**（旧做法会把整条死线一块一块白烧完）。
 * 结账时若剩余**已经** ≤ 0（某一发无视 `timeoutMs`、超时后才返回）走的仍是上面的普通
 * `rollingTimeout`（details 不带 `failFast`）——`failFast` 只标「还有剩余时间、但按实测均速
 * 付不起剩余块数」这一格。
 *
 * @param {{
 *   chunks: Array<{index:number, messages:any[], bytes:number, tokens:number}>,
 *   outputBudget?: number,
 *   deadlineMs?: number,
 *   invoke: (request: { index:number, isFirst:boolean, chunk:any, draft:string,
 *     priorSummary?: string, maxTokens:number, timeoutMs?: number }) => Promise<string>|string,
 *   compressionRatio?: number,
 *   priorSummary?: string,
 *   minOutputTokens?: number,
 *   absoluteMaxOutputTokens?: number,
 *   now?: () => number,
 * }} input
 * @returns {Promise<{ draft: string, chunkCalls: number,
 *   calls: Array<{index:number, maxTokens:number, timeoutMs?: number, outputTokens:number}> }>}
 */
export async function rollingSummarize(input = {}) {
  const { chunks, outputBudget, deadlineMs, invoke } = input;
  if (typeof invoke !== "function") {
    throw new TypeError("rollingSummarize 需要 invoke(request) 函数");
  }
  const list = Array.isArray(chunks) ? chunks : [];
  const ratio = Number.isFinite(input.compressionRatio) && input.compressionRatio > 0
    ? input.compressionRatio
    : DEFAULT_CHUNK_COMPRESSION_RATIO;
  const now = typeof input.now === "function" ? input.now : Date.now;
  const priorSummary = typeof input.priorSummary === "string" && input.priorSummary.trim() !== ""
    ? input.priorSummary
    : undefined;
  const deadlineAt = Number.isFinite(deadlineMs) && deadlineMs > 0 ? now() + deadlineMs : undefined;

  /** 折内滚动草稿（与 `priorSummary` 是两个变量，不许复用）。 */
  let rollingDraft = "";
  /** @type {Array<{index:number, maxTokens:number, timeoutMs?: number, outputTokens:number}>} */
  const calls = [];
  // issue #1138：已完成的发数与**实测总耗时**（用来在发下一块之前算清「剩余预算还付不起
  // 剩余块数」）。只从注入的 `now` 取值：测试里那是假时钟，多取/少取一次都会移动别人的读数。
  let completedCalls = 0;
  let observedTotalMs = 0;
  for (let index = 0; index < list.length; index += 1) {
    const left = deadlineAt === undefined ? undefined : deadlineAt - now();
    if (left !== undefined && left <= 0) {
      throw rollingTimeout(left, index, calls.length, deadlineMs);
    }
    const maxTokens = rollingOutputBudget({
      chunkTokens: list[index].tokens,
      ratio,
      minOutputTokens: input.minOutputTokens,
      maxOutputTokens: outputBudget,
      absoluteMaxOutputTokens: input.absoluteMaxOutputTokens,
    });
    const isFirst = index === 0;
    calls.push({
      index,
      maxTokens,
      ...(left === undefined ? {} : { timeoutMs: Math.max(1, left) }),
      outputTokens: 0,
    });
    const invokeStartedAtMs = now();
    const draft = assertUsableDraft(await invoke({
      index,
      isFirst,
      chunk: list[index],
      draft: rollingDraft,
      // 续写种子只喂第一块；后续各块喂的是**折内草稿**（`draft` 字段）。
      ...(isFirst && priorSummary !== undefined ? { priorSummary: priorSummary } : {}),
      maxTokens,
      ...(left === undefined ? {} : { timeoutMs: Math.max(1, left) }),
    }), index);
    const elapsedMs = Math.max(0, now() - invokeStartedAtMs);
    rollingDraft = draft;
    calls[calls.length - 1].outputTokens = estimateTokens(draft);
    // issue #1138：**注定失败的折叠提前失败**。旧做法只在「剩余 ≤ 0」或「某一发自己超时」
    // 才收手，于是整折死线被一块一块地白烧（真机：第 25 发只剩 4_565 ms 才炸，前面 24 发
    // 白跑）。现在每完成一发就结账：按已观测的**平均**单发耗时算「剩下几块要多少」，
    // 付不起就当场抛，不再派发下一发。`averageCallMs > 0` 是必要的：假时钟/瞬时实现下
    // 实测 0 ms，无谓提前失败。
    completedCalls += 1;
    observedTotalMs += elapsedMs;
    // issue #1139 复审补修（Minor）：结账**不再只挂在「还有下一块」上**——**最后一发**也要结账。
    // 旧写法把整个死线检查包在 `if (deadlineAt !== undefined && index + 1 < list.length)` 里，让
    // **最后一发绕过**死线检查：若最后一发**无视** `timeoutMs`（或不尊重 signal）、拖过整条死线才
    // 返回，循环正常收尾、`rollingSummarize` 仍返回成功 ⇒ 整折硬死线对最后一发形同没生效。
    // 修法：`remainingMs = deadlineAt - now()` 上提为「只要整折有死线就算」；`failFast` 那段仍留在
    // `index + 1 < list.length` 里（最后一发已跑完，没有下一发可省，谈不上「提前收手」，也不该被
    // 误标 failFast）。假时钟下 `now()` 是纯读，非末块每发仍恰好读一次，既有读数（判据 4a/4b）不受影响。
    if (deadlineAt !== undefined) {
      const remainingMs = deadlineAt - now();
      if (remainingMs <= 0) {
        // 某一发**无视** `timeoutMs`（或不尊重 signal）、把整条死线耗完才返回 ⇒ 死线已经用尽。
        // 这不是「算过账后主动放弃」，而是「真跑到超时」，归因必须是普通 `summarizer_timeout`
        // （details **不带** `failFast`）——否则宿主会把「预算真的烧完了」读成「引擎提前收手」，
        // 该加预算的场景被当成该改配置（PR #1139 复审 Minor）。
        throw rollingTimeout(remainingMs, index + 1, completedCalls, deadlineMs);
      }
      if (index + 1 < list.length) {
        const remainingChunks = list.length - (index + 1);
        const averageCallMs = observedTotalMs / completedCalls;
        const wouldNeedMs = remainingChunks * averageCallMs;
        if (averageCallMs > 0 && remainingMs < wouldNeedMs) {
          throw rollingFailFastTimeout({
            remainingMs,
            chunkIndex: index + 1,
            calls: completedCalls,
            deadlineMs,
            averageCallMs,
            remainingChunks,
            wouldNeedMs,
          });
        }
      }
    }
  }
  return { draft: rollingDraft, chunkCalls: calls.length, calls };
}

function rollingTimeout(left, chunkIndex, calls, deadlineMs) {
  const error = new KitError(
    "summarizer_timeout",
    `滚动折叠超时：整折预算 ${deadlineMs}ms 已用尽（剩 ${left}ms，停在第 ${chunkIndex + 1} 块，已调 ${calls} 次）`,
    { retryable: false },
  );
  // issue #1081 复审：同上，引擎自造的 details 打归属标记。
  Object.assign(error, {
    detailsOwnedByEngine: true,
    details: { chunkIndex, calls, deadlineMs, remainingMs: left },
  });
  return error;
}

/**
 * issue #1138：**剩余预算付不起剩余块数 ⇒ 提前失败**（fail-fast）。
 *
 * 与 `rollingTimeout` 的区别：那条是「已经用尽」，这条是「按实测均速算过账、注定用尽」。
 * 同为 `summarizer_timeout` / `retryable: false`（经 `summarizerFailure` 归因成
 * `summarizer_failed` + `kind: "timeout"`，#661 终局口径不变），但 `details.failFast` 把
 * 「主动放弃」与「真跑到超时」分开，宿主能据此判断该抬预算而不是重跑同一个配置。
 *
 * @param {{ remainingMs:number, chunkIndex:number, calls:number, deadlineMs?: number,
 *   averageCallMs:number, remainingChunks:number, wouldNeedMs:number }} input
 * @returns {KitError}
 */
function rollingFailFastTimeout(input) {
  const {
    remainingMs, chunkIndex, calls, deadlineMs, averageCallMs, remainingChunks, wouldNeedMs,
  } = input;
  const observedCallMs = Math.round(averageCallMs);
  const neededMs = Math.round(wouldNeedMs);
  const error = new KitError(
    "summarizer_timeout",
    `滚动折叠提前失败：剩余预算付不起剩余块数（剩 ${remainingMs}ms，还剩 ${remainingChunks} 块，`
      + `按已观测平均单发 ${observedCallMs}ms 需要 ${neededMs}ms；已调 ${calls} 次，不再派发下一发）`,
    { retryable: false },
  );
  // issue #1081 复审：引擎自造的 details 打归属标记（与 `rollingTimeout` 同口径）。
  Object.assign(error, {
    detailsOwnedByEngine: true,
    details: {
      chunkIndex,
      calls,
      deadlineMs,
      remainingMs,
      observedCallMs,
      remainingChunks,
      wouldNeedMs: neededMs,
      failFast: true,
    },
  });
  return error;
}
