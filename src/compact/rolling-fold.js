// issue #1035 切片 S1a：**分块顺序滚动改写**（rolling fold）。
//
// 治的病（现状缺陷，设计 v3 §2）：待折内容超过摘要器输入上界时，`fold-llm` 今天走
// `trimFoldedPayloadToLimits` **悄悄丢消息**——被丢掉的那些消息在摘要里根本没有，
// 而摘要看起来是完整的（读者无法分辨「没发生」与「没喂进去」）。
//
// 本模块的做法：按**逻辑消息边界**切块（绝不在消息内部切，半截 `tool_result` 是
// 「看起来成功的错事实」，比报错更糟），然后顺序滚动改写
// `draft_i = rewrite(draft_{i-1} + chunk_i)`，最终 draft 即本折摘要。
// 一条消息都不丢，代价是多发摘要调用（记账字段 `chunkCalls`）。
//
// 刻意**不做**的（切片 S1b / S2 的事）：
//   · 不切单条超大消息的内部 ⇒ `oversized` 非空**明确抛** `fold_chunk_oversized`，
//     绝不退回「悄悄丢」；
//   · 不动 `sliding-window` 兜底 / `safeTruncateMessages` 安全层 / `MIN_KEEP_ROUNDS` /
//     `degradeReason`，也不删任何既有判据。
import { estimateMessageTokens, estimateTokens } from "../tokens.js";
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

/** 稳定位置：`round` / `seq` 两种拼写都认（消息行 stamp 用 `round_no` / `msg_seq`）。 */
function positionOf(message) {
  const round = finiteNumber(message?.round ?? message?.round_no);
  const seq = finiteNumber(message?.seq ?? message?.msg_seq);
  return { round, seq };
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
 * 按**逻辑消息边界**把待折消息切块。
 *
 * 上界口径：`maxChunkTokens ?? maxChunkBytes 换算`；**两者都给时取更紧的**（逐块判定要求
 * 同时满足两个上界）。块内消息顺序与 payload 一致，`index` 从 0 递增。
 *
 * 单条就超上界的消息**不切**（S1b 才切内部），收进 `oversized`；默认（`onOversized: "throw"`）
 * 直接抛 `KitError("fold_chunk_oversized")`，错误上带那条消息的 `round` / `seq` / `tokens` /
 * `bytes` 与实际生效的上界 —— 明确失败，绝不悄悄丢。
 *
 * @param {any[]} messages 待折 payload（逻辑消息，或带 `partOf` 的账本行）
 * @param {{ maxChunkBytes?: number, maxChunkTokens?: number,
 *   onOversized?: "throw" | "collect" }} [limits]
 * @returns {{ chunks: Array<{index:number, messages:any[], bytes:number, tokens:number}>,
 *   oversized: any[], bounds: { maxChunkBytes?: number, maxChunkTokens?: number } }}
 *   `oversized` = 单条就超过块上界的消息（`onOversized: "collect"` 时才会非空）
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

  const logical = assembleLogicalMessages(payloadRows(list));
  /** @type {any[]} */
  const oversized = [];
  /** @type {Array<{index:number, messages:any[], bytes:number, tokens:number}>} */
  const chunks = [];
  let current = null;
  for (const message of logical) {
    const bytes = bytesOfMessage(message);
    const tokens = estimateMessageTokens([message]);
    if (!fits(bytes, tokens)) {
      const { round, seq } = positionOf(message);
      oversized.push({
        message,
        index: logical.indexOf(message),
        bytes,
        tokens,
        round,
        seq,
        maxChunkBytes: byteBound,
        maxChunkTokens: tokenBound,
      });
      continue;
    }
    // 只在**逻辑消息边界**开新块：加入这条会超上界 ⇒ 先结束当前块，这条起新块。
    if (current !== null && !fits(current.bytes + bytes, current.tokens + tokens)) {
      current = null;
    }
    if (current === null) {
      current = { index: chunks.length, messages: [], bytes: 0, tokens: 0 };
      chunks.push(current);
    }
    current.messages.push(message);
    current.bytes += bytes;
    current.tokens += tokens;
  }

  if (oversized.length > 0 && limits.onOversized !== "collect") {
    const first = oversized[0];
    const where = `round=${first.round ?? "unknown"} seq=${first.seq ?? "unknown"}`;
    const error = new KitError(
      "fold_chunk_oversized",
      `滚动折叠：单条消息超过块上界（${where}，tokens=${first.tokens} >`
        + ` maxChunkTokens=${tokenBound ?? "n/a"}/maxChunkBytes=${byteBound ?? "n/a"}），`
        + `共 ${oversized.length} 条；本切片不切消息内部，明确失败`,
      { retryable: false },
    );
    Object.assign(error, {
      details: {
        round: first.round,
        seq: first.seq,
        tokens: first.tokens,
        bytes: first.bytes,
        oversized: oversized.length,
        maxChunkBytes: byteBound,
        maxChunkTokens: tokenBound,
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
    rollingDraft = draft;
    calls[calls.length - 1].outputTokens = estimateTokens(draft);
  }
  return { draft: rollingDraft, chunkCalls: calls.length, calls };
}

function rollingTimeout(left, chunkIndex, calls, deadlineMs) {
  const error = new KitError(
    "summarizer_timeout",
    `滚动折叠超时：整折预算 ${deadlineMs}ms 已用尽（剩 ${left}ms，停在第 ${chunkIndex + 1} 块，已调 ${calls} 次）`,
    { retryable: false },
  );
  Object.assign(error, { details: { chunkIndex, calls, deadlineMs, remainingMs: left } });
  return error;
}
