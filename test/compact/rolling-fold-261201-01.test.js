// issue #1035 切片 S1a 判据：`fold-llm` 的**分块顺序滚动改写**（不丢消息）。
//
// 治的病：待折内容超过摘要器输入上界时，今天走 `trimFoldedPayloadToLimits` **悄悄丢消息**——
// 被丢的消息在摘要里根本没有，而摘要看起来是完整的。本文件的七格全部离线（fake provider /
// 直接调策略），零真实 LLM、零真实 `~/.erix`。
//
//   判据 1  不丢消息：6 轮 × 每轮 ~5k tok、上界 8k ⇒ 分块 ≥ 2、`droppedMessages === 0`、
//           `chunkCalls === 实际摘要调用次数`，并且**每条待折消息都在某一发请求里出现过**
//   判据 2  块边界不切逻辑消息：一条 3 分片（`partOf`）的逻辑消息整体落在同一块里
//   判据 3  单条超大 ⇒ 明确失败 `fold_chunk_oversized`（带 round/seq/tokens），摘要器一次都不调
//   判据 4  总 deadline 共享：每发只拿剩余时间，超时抛 `summarizer_timeout`（不是 N 份预算各跑满）
//   判据 5  `priorSummary` 只喂第一块；后续各块带的是**折内 rollingDraft**
//   判据 6  每轮输出预算随块大小变（2:1 ⇒ maxTokens ≈ 2:1），且被 clamp 在
//           `[MIN_ROLLING_OUTPUT_TOKENS, min(1500, maxSummaryTokens)]`
//   判据 7  旧路径可对拍：`chunkedFold: false` 的结果与改造前逐字相同（基线常量 = HEAD `14abca93`
//           的实现跑同一输入采下来的，见下方 BASELINE 注释）
//
// 反向锁的口径：每格都配一条「能把它变红」的断言，而不是只断言「跑通了」——
// 悄悄丢 → 3 红；每块各自算 deadline → 4 红；rollingDraft 换成 priorSummary → 5 红。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createFoldLlmStrategy } from "../../src/compact/fold-llm.js";
import { createProviderSummarizer } from "../../src/compact/provider-summarizer.js";
import {
  chunkFoldPayload,
  rollingSummarize,
  rollingOutputBudget,
  DEFAULT_CHUNK_COMPRESSION_RATIO,
  MIN_ROLLING_OUTPUT_TOKENS,
  ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS,
  ROLLING_REQUEST_RESERVE_TOKENS,
} from "../../src/compact/rolling-fold.js";
import { KitError } from "../../src/providers/errors.js";
import { estimateMessageTokens } from "../../src/tokens.js";

// ───────────────────────────── 夹具 ─────────────────────────────

/** 定长填充文本（ASCII，`estimateTokens` 口径 ≈ 每 3.04 字符 1 token）。 */
function filler(chars) {
  return "ab ".repeat(Math.max(0, Math.round(chars / 3)));
}

function msg(role, text, extra = {}) {
  return { role, content: [{ type: "text", text }], ...extra };
}

/**
 * 造 `rounds` 个轮次，每轮约 `roundTokens` token，每条消息带唯一标记 `MK-r-c`。
 * @returns {{ messages: any[], markers: string[] }}
 */
function makeRounds(rounds, roundTokens) {
  const messages = [];
  /** @type {string[]} */
  const markers = [];
  const perMessageChars = Math.round((roundTokens / 2) * 3.04);
  for (let round = 0; round < rounds; round += 1) {
    for (const [role, slot] of [["user", "u"], ["assistant", "a"]]) {
      const marker = `MK-${round}-${slot}`;
      markers.push(marker);
      messages.push(msg(role, `${marker} ${filler(perMessageChars)}`));
    }
  }
  return { messages, markers };
}

/** 把一发请求里的正文按消息顺序摊平成字符串数组。 */
function requestTexts(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => (
    typeof message?.content === "string"
      ? message.content
      : (Array.isArray(message?.content) ? message.content : [])
        .map((block) => (typeof block?.text === "string" ? block.text : "")).join("")
  ));
}

/**
 * 假摘要器：记录每一发请求（含 `maxTokens` / `timeoutMs` / `priorSummary` / 摊平正文），
 * 行为可配——`reply(n)` 决定第 n 发返回什么，`sleepMs + honorTimeout` 模拟「这发跑不完剩余预算」。
 *
 * @param {{ reply?: (n:number)=>string, sleepMs?: number, honorTimeout?: boolean,
 *   throwOn?: (n:number)=>any }} [options]
 */
function makeSummarizer({ reply, sleepMs = 0, honorTimeout = false, throwOn } = {}) {
  /** @type {any[]} */
  const requests = [];
  const summarizer = async (input) => {
    const index = requests.length;
    requests.push({
      ...input,
      index,
      texts: requestTexts(input.messages),
      draftNote: (Array.isArray(input.messages) ? input.messages : [])
        .some((message) => message?.__rollingDraft === true),
    });
    const limit = Number.isFinite(input?.timeoutMs) ? input.timeoutMs : undefined;
    if (honorTimeout && sleepMs > 0 && limit !== undefined && sleepMs > limit) {
      throw new KitError(
        "summarizer_timeout",
        `fake summarizer: 需要 ${sleepMs}ms > 剩余预算 ${limit}ms`,
        { retryable: false },
      );
    }
    if (sleepMs > 0) await new Promise((resolve) => { setTimeout(resolve, sleepMs); });
    const forced = throwOn === undefined ? undefined : throwOn(index);
    if (forced !== undefined) throw forced;
    return reply === undefined ? `DRAFT-${index}` : reply(index);
  };
  return { summarizer, requests };
}

const SUMMARY_TEXT = [
  "## 阶段", "完成初始化。",
  "## 已改文件", "src/example.js",
  "## 已验证项", "node --test",
  "## 下一步", "已完成项禁止重做；继续收尾。",
].join("\n");

// ─────────────────────────── 判据 1：不丢消息 ───────────────────────────

test("判据 1：超上界的 6 轮 payload ⇒ 分块 ≥ 2、droppedMessages === 0、chunkCalls === 实际调用次数", async () => {
  const { messages, markers } = makeRounds(6, 5_000);
  const { summarizer, requests } = makeSummarizer();
  const strategy = createFoldLlmStrategy({ summarizer, maxSummaryTokens: 900 });

  const result = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 8_000,
  });

  const payloadTokens = estimateMessageTokens(result.foldedPayload);
  assert.ok(payloadTokens > 8_000, `待折内容必须真的超上界（实测 ${payloadTokens}）`);
  assert.equal(result.compacted, true);
  // 分块 ≥ 2
  assert.ok(requests.length >= 2, `必须切成多块（实测 ${requests.length} 发）`);
  // 落账：chunkCalls = 实际摘要调用次数；一条不丢
  assert.equal(result.foldSummary.chunkCalls, requests.length);
  assert.equal(result.foldSummary.droppedMessages, 0);
  assert.equal(result.foldSummary.chunkedFold, true);
  // 反向锁：走的是分块路径 ⇒ 今天那条丢消息的路径一个字节都没碰过
  assert.equal(result.foldSummary.inputTruncated, undefined);
  assert.equal(result.foldSummary.droppedRounds, undefined);
  assert.ok(requests.every((request) => request.messages.every((m) => m.__omissionNote !== true)),
    "分块路径不许再加「已省略 N 条」的省略注");
  // **真判据**：每条**被折的**消息都确实进过某一发请求（不是只断言计数；head 没被折 ⇒ 不属比较集）
  const foldedMarkers = markersOf(result.foldedPayload).filter((marker) => marker !== "?");
  assert.ok(foldedMarkers.length >= 10, `夹具必须真把大部分消息折进去（实测 ${foldedMarkers.length}）`);
  const seen = requests.flatMap((request) => request.texts).join("\n");
  for (const marker of foldedMarkers) {
    assert.ok(seen.includes(marker), `消息 ${marker} 没进任何一发摘要请求（被丢了）`);
  }
  assert.equal(seen.includes(foldedMarkers[0]), true, "最老那条被折消息必须在（今天的路径正是先丢它）");
});

// ───────────────────── 判据 2：块边界不切逻辑消息 ─────────────────────

test("判据 2：partOf 分片的逻辑消息整体落在同一块里（绝不在消息内部切）", () => {
  // 一条逻辑消息 = 首片 + 3 个 partOf 分片（约 1.2k tok）；再加几条 1k tok 的 filler 把总量
  // 顶过 2k 的上界 ⇒ 必须切 ≥ 2 块，而那条 4 块的逻辑消息不许被拆开。
  const head = msg("user", `HEAD ${filler(900)}`);
  const rows = [
    { messages: [head], dedupKey: "run:msg:3:0" },
    { messages: [msg("user", `PART-1 ${filler(900)}`)], dedupKey: "run:msg:3:1", partOf: "run:msg:3:0" },
    { messages: [msg("user", `PART-2 ${filler(900)}`)], dedupKey: "run:msg:3:2", partOf: "run:msg:3:0" },
    { messages: [msg("user", `PART-3 ${filler(900)}`)], dedupKey: "run:msg:3:3", partOf: "run:msg:3:0" },
    { messages: [msg("assistant", `FILL-1 ${filler(2400)}`)], dedupKey: "run:msg:3:4" },
    { messages: [msg("user", `FILL-2 ${filler(2400)}`)], dedupKey: "run:msg:4:0" },
  ];

  const { chunks, oversized } = chunkFoldPayload(rows, { maxChunkTokens: 2_000 });

  assert.deepEqual(oversized, [], "没有单条超上界（超的是总量）");
  assert.ok(chunks.length >= 2, `必须切块（实测 ${chunks.length}）`);
  // 首片 + 3 分片拼回**一条**消息（4 个 content block），且整体在一块里
  const holders = chunks.filter((chunk) => chunk.messages.some((m) => requestTexts([m])[0].includes("HEAD ")));
  assert.equal(holders.length, 1, "含首片的那条逻辑消息只能出现在一块里");
  const merged = holders[0].messages.find((m) => requestTexts([m])[0].includes("HEAD "));
  assert.equal(merged.content.length, 4, "3 个 partOf 分片必须已拼回首片那条消息");
  const mergedText = requestTexts([merged])[0];
  for (const part of ["PART-1", "PART-2", "PART-3"]) {
    assert.ok(mergedText.includes(part), `${part} 必须与首片同块`);
    // 反向锁：分片不许自起一条消息（那意味着被拆散）
    const alone = chunks.some((chunk) => chunk.messages.some(
      (m) => requestTexts([m])[0].startsWith(part),
    ));
    assert.equal(alone, false, `${part} 不该作为独立消息出现在任何块里`);
  }
});

// ────────────────────── 判据 3：单条超大 ⇒ 明确失败 ──────────────────────

test("判据 3a：单条 40k tok 的消息、块上界 8k ⇒ 抛 fold_chunk_oversized 并带 round/seq/tokens", () => {
  const huge = msg("user", `HUGE ${filler(120_000)}`, { round: 7, seq: 3 });
  assert.ok(estimateMessageTokens([huge]) > 30_000, "夹具必须真的远超 8k");

  let error;
  try {
    chunkFoldPayload([msg("user", filler(300)), huge], { maxChunkTokens: 8_000 });
    assert.fail("必须明确失败（不许退回「悄悄丢」）");
  } catch (thrown) {
    error = thrown;
  }
  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(error.details.round, 7);
  assert.equal(error.details.seq, 3);
  assert.ok(error.details.tokens > 8_000, `tokens 必须交代实际值（${error.details.tokens}）`);
  assert.equal(error.details.maxChunkTokens, 8_000);
  // 反向锁：不是「悄悄丢」——错误里必须点名那条消息，且不许有块被交出去
  assert.match(error.message, /round=7/u);
  assert.match(error.message, /tokens=/u);
});

test("判据 3b：策略层遇到切不动的超大事务⇒明确失败，且摘要器一次都没调（不是 summarizer_failed）", async () => {
  // S1b 适配：策略层现在用 `oversizedPolicy: "split"`，单条**纯文本**超大消息会被**切**开（不再
  // 失败）——那一格改由新文件 rolling-fold-split-261201-03 的「策略层切分」判据覆盖。
  // issue #1149 适配：S1b 那句「多消息事务一律不切」已被推翻——正文超界的 `tool_result` 现在
  // **可切**（每片仍是合法的 `tool_result` 块，带 partRange），所以旧那条夹具不再是「无解」。
  // 真正无解的形状是 **opener 自己**就超上界（`tool_use` 是原子块，永不切）：本格改钉这一种，
  // S1a 的原意不变（无解 ⇒ 策略层明确失败且摘要器一次都不调）。
  const huge = [
    {
      role: "assistant",
      content: [{
        type: "tool_use",
        id: "call-huge",
        name: "x",
        input: { blob: `HUGE ${filler(200_000)}` },
      }],
      round: 11,
      seq: 0,
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call-huge", content: "小结果" }] },
  ];
  const { summarizer, requests } = makeSummarizer();
  const strategy = createFoldLlmStrategy({ summarizer });
  // 前面垫一小轮，否则首条 user 会当 head 留在上下文里（不被折 ⇒ 根本不进摘要器）
  const messages = [
    msg("user", "热身"),
    msg("assistant", `R0 ${filler(600)}`),
    ...huge,
    msg("assistant", `R1 ${filler(600)}`),
  ];

  const error = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 8_000,
  }).then(() => assert.fail("必须明确失败"), (thrown) => thrown);

  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(error.details.round, 11);
  assert.equal(error.details.tokens > 8_000, true);
  assert.equal(requests.length, 0, "结构前提不成立 ⇒ 摘要器根本不该被调用");
  // issue #1149：错误要报**真实原因**（而不是笼统一句「本切片不切消息内部」）。
  assert.equal(error.details.reason, "multi-message-transaction",
    `多消息事务里 opener 自身超界 ⇒ 原因必须是 multi-message-transaction（实测 ${error.details.reason}）`);
  assert.ok(!/本切片不切消息内部/u.test(error.message), "split 路径的文案不再说「不切消息内部」");
});

// ────────────────────── 判据 4：总 deadline 共享 ──────────────────────

test("判据 4a：rollingSummarize 每发只拿剩余时间；用尽 ⇒ summarizer_timeout（不是每块一份预算）", async () => {
  const chunks = [0, 1, 2, 3, 4].map((index) => ({ index, messages: [], bytes: 0, tokens: 2_000 }));
  // 注入的时钟：每发烧掉 400ms，整折预算 1000ms ⇒ 第 3 发只剩 200ms < 400ms ⇒ 超时
  let clock = 0;
  const { summarizer, requests } = makeSummarizer({ sleepMs: 400, honorTimeout: true });
  const fakeNow = () => { const at = clock; clock += 400; return at; };

  const error = await rollingSummarize({
    chunks,
    outputBudget: 1_400,
    deadlineMs: 1_000,
    now: fakeNow,
    invoke: async (request) => {
      const left = request.timeoutMs;
      requests.push(request);
      if (left !== undefined && 400 > left) {
        throw new KitError("summarizer_timeout", `需要 400ms > 剩余 ${left}ms`, {});
      }
      return `D${request.index}`;
    },
  }).then(() => assert.fail("必须超时"), (thrown) => thrown);

  assert.equal(error.code, "summarizer_timeout");
  assert.equal(summarizer.requests, undefined);
  // 反向锁：若每块各自算预算（每发都给 1000ms），5 发都会跑完 ⇒ 这里必须 < 5
  assert.ok(requests.length < chunks.length, `不该跑满 ${chunks.length} 发（实测 ${requests.length}）`);
  assert.ok(requests.length <= 3);
  const budgets = requests.map((request) => request.timeoutMs);
  assert.deepEqual(budgets, [...budgets].sort((a, b) => b - a), "剩余预算必须单调递减");
  assert.equal(budgets[0] <= 1_000, true, "首发也不许超过整折预算");
});

test("判据 4b：策略层共用同一条 summarizerBudgetMs 死线，超时归因仍是 timeout", async () => {
  const { messages } = makeRounds(8, 4_000);
  // 每发要 260ms、整折预算 500ms ⇒ 第二发拿到的剩余时间必然 < 260ms ⇒ 超时
  const { summarizer, requests } = makeSummarizer({ sleepMs: 260, honorTimeout: true });
  const strategy = createFoldLlmStrategy({ summarizer, maxSummaryTokens: 900 });

  const error = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 8_000,
    summarizerBudgetMs: 500,
  }).then(() => assert.fail("必须超时"), (thrown) => thrown);

  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.details.kind, "timeout");
  assert.equal(error.cause?.code, "summarizer_timeout", "根因仍是那一发的超时（#661 口径）");
  // 反向锁：每块各给 500ms 的话，4 块全能在各自预算内跑完 ⇒ 不会抛
  assert.ok(requests.length <= 2, `不该跑满（实测 ${requests.length} 发）`);
  assert.ok(requests[0].timeoutMs <= 500);
  if (requests.length > 1) {
    assert.ok(requests[1].timeoutMs < requests[0].timeoutMs, "第二发拿到的只剩更少的时间");
  }
});

// ─────────────── 判据 5：priorSummary 只喂第一块 ───────────────

test("判据 5：跨折续写种子只随第一块走，后续各块带的是折内 rollingDraft", async () => {
  const { messages } = makeRounds(6, 5_000);
  const { summarizer, requests } = makeSummarizer();
  const strategy = createFoldLlmStrategy({ summarizer, maxSummaryTokens: 900 });

  const result = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 8_000,
    previousSummary: "PRIOR-SEED-跨折基底",
  });

  assert.ok(requests.length >= 2, "必须真的分块，否则这一格是空转");
  // 第一发：带 prior（`priorSummary` 是**独立字段**，由摘要器自己渲染成正文那一节）
  assert.equal(requests[0].priorSummary, "PRIOR-SEED-跨折基底");
  assert.equal(requests[0].draftNote, false, "第一发没有折内草稿");
  // 后续各发：**不带** prior，带的是上一轮的 rollingDraft
  for (const request of requests.slice(1)) {
    assert.equal(request.priorSummary, undefined, `第 ${request.index + 1} 发不该再喂 priorSummary`);
    assert.equal(request.texts.some((text) => text.includes("PRIOR-SEED")), false,
      "prior 文本也不许从别处漏进后续块");
  }
  for (let index = 1; index < requests.length; index += 1) {
    assert.equal(requests[index].draftNote, true, `第 ${index + 1} 发必须带折内草稿消息`);
    assert.ok(requests[index].texts.some((text) => text.includes(`DRAFT-${index - 1}`)),
      `第 ${index + 1} 发带的草稿必须是上一发（DRAFT-${index - 1}）的输出`);
  }
  // 最终摘要 = 最后一发的 draft（滚动改写的收尾）
  assert.equal(result.foldSummary.text.includes(`DRAFT-${requests.length - 1}`), true);
});

// ─────────────── 判据 6：输出预算随块大小变 ───────────────

test("判据 6：每轮输出预算 = clamp(floor(chunk.tokens/ratio), MIN, min(1500, maxSummaryTokens))", async () => {
  assert.equal(DEFAULT_CHUNK_COMPRESSION_RATIO, 20);
  assert.equal(ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS, 1_500);

  // 两块大小 2:1 ⇒ maxTokens 之比 ≈ 2:1
  const chunks = [
    { index: 0, messages: [], bytes: 0, tokens: 8_000 },
    { index: 1, messages: [], bytes: 0, tokens: 4_000 },
  ];
  const { summarizer, requests } = makeSummarizer();
  const seen = [];
  await rollingSummarize({
    chunks,
    outputBudget: 1_400,
    invoke: async (request) => { seen.push(request.maxTokens); return `D${request.index}`; },
  });
  assert.equal(summarizer.requests, undefined);
  assert.equal(seen.length, 2);
  const upper = Math.min(1_500, 1_400);
  for (const tokens of seen) {
    assert.ok(tokens >= MIN_ROLLING_OUTPUT_TOKENS, `${tokens} 必须 ≥ 下限 ${MIN_ROLLING_OUTPUT_TOKENS}`);
    assert.ok(tokens <= upper, `${tokens} 必须 ≤ min(1500, maxSummaryTokens)=${upper}`);
  }
  const ratio = seen[0] / seen[1];
  assert.ok(ratio > 1.8 && ratio < 2.2, `块大小 2:1 ⇒ maxTokens 必须 ≈ 2:1（实测 ${ratio}）`);

  // 两端的 clamp：极大块被压到 min(1500, maxSummaryTokens)，极小块抬到下限
  assert.equal(rollingOutputBudget({ chunkTokens: 60_000, maxOutputTokens: 1_400 }), 1_400);
  assert.equal(rollingOutputBudget({ chunkTokens: 60_000, maxOutputTokens: 2_000 }), 1_500);
  assert.equal(rollingOutputBudget({ chunkTokens: 100, maxOutputTokens: 1_400 }), MIN_ROLLING_OUTPUT_TOKENS);
  assert.equal(rollingOutputBudget({ chunkTokens: 8_000, ratio: 4, maxOutputTokens: 1_400 }), 1_400);
});

test("判据 6b：策略层每发的 maxTokens 随块大小变，且不超过 maxSummaryTokens", async () => {
  const { messages } = makeRounds(6, 5_000);
  const { summarizer, requests } = makeSummarizer();
  const strategy = createFoldLlmStrategy({ summarizer, maxSummaryTokens: 1_400 });

  await strategy.compact(messages, { keepRounds: 0, maxSummarizerInputTokens: 8_000 });

  assert.ok(requests.length >= 2);
  for (const request of requests) {
    assert.ok(Number.isFinite(request.maxTokens) && request.maxTokens > 0, "每发都必须带输出预算");
    assert.ok(request.maxTokens <= Math.min(ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS, 1_400));
    assert.ok(request.maxTokens >= MIN_ROLLING_OUTPUT_TOKENS);
    assert.ok(request.maxTokens > ROLLING_REQUEST_RESERVE_TOKENS);
  }
});

// ─────────────── 判据 7：旧路径可对拍 ───────────────

// 基线常量：`PARITY_FIXTURE` 这一输入在 **HEAD `14abca93`** 的 `fold-llm.js` 上跑出来的指纹。
// ⚠ `foldSummarySha256x16` 在 issue #1160 重新采过：删掉机械保真层（fold-fidelity.js）之后
// `foldSummary.text` 不再拼「## 用户最新未解决输入」那一段，其余字段一字未动。
// 采法（可重跑）：`git show 14abca93:src/compact/fold-llm.js > src/compact/fold-llm-baseline-tmp.js`，
// 与改造后的实现（`chunkedFold: false`）跑**同一 fixture + 同一假摘要器 + 同一 callOptions**，
// 比 `result` 整体——采下来时 `JSON.stringify(旧) === JSON.stringify(新)` 为 `true`。
// 指纹跨进程稳定（`FOLD_SUMMARY_MARKER` 是写死的字面量，不是随机 id）。这些值是**采**的，
// 不是手写的：判据 7 因此能挡住「旧路径顺手改了一点」。
// ⚠ `foldSummarySha256x16` / `foldSummaryKeys` 在 issue #1289 重新采过：删掉机械折叠后
// `fold-llm` 不再自报 `increment` / `incrementOrigin`（本折增量改到定稿处取模型正文），
// `foldSummary` 只剩模型正文相关键；`text`/`source` 等其余字段逐字未动（messagesSha256x16 未变）。
const BASELINE_OLD_PATH = {
  messagesSha256x16: "164c05fadd2fa2b4",
  foldSummarySha256x16: "d03638f70e181645",
  tokensBefore: 7_272,
  tokensAfter: 2_424,
  droppedMessages: 5,
  retainedMarkers: ["MK-0-u", "MK-4-a", "MK-5-u", "MK-5-a"],
  foldSummaryKeys: [
    "boardMissing", "descriptionMissing", "droppedMessages",
    "inputTruncated", "source", "text", "titleMissing",
  ],
  omissionNoteText: "（为守住摘要器输入上限，前 5 条最旧消息已省略，共 8 条）",
  sentMarkers: ["NOTE", "MK-3-u", "MK-3-a", "MK-4-u"],
};

/** 指纹（sha256 前 16 位）：比「逐字相同」而不把 4 KB 正文拄进测试文件。 */
function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/** 每条消息留下哪个标记（注消息记成 `NOTE`）——旧路径「丢了谁」的可读形式。 */
function markersOf(messages) {
  return (Array.isArray(messages) ? messages : []).map(
    (message) => (message?.__omissionNote === true
      ? "NOTE"
      : requestTexts([message])[0].match(/MK-\d+-[ua]/u)?.[0] ?? "?"),
  );
}

test("判据 7：chunkedFold:false ⇒ 与改造前逐字相同（含省略注与 droppedMessages）", async () => {
  const { messages } = makeRounds(6, 1_200);
  const { summarizer, requests } = makeSummarizer({ reply: () => SUMMARY_TEXT });
  const strategy = createFoldLlmStrategy({
    summarizer,
    maxSummaryTokens: 900,
    chunkedFold: false,
  });

  const result = await strategy.compact(messages, {
    keepRounds: 3,
    maxSummarizerInputTokens: 2_000,
  });

  assert.equal(requests.length, 1, "旧路径只有一发摘要调用");
  assert.equal(result.foldSummary.chunkCalls, undefined, "旧路径不落 chunkCalls");
  assert.equal(result.foldSummary.chunkedFold, undefined);
  assert.deepEqual(
    fingerprint(result.messages), BASELINE_OLD_PATH.messagesSha256x16,
    "旧路径产出的消息流必须与改造前逐字相同",
  );
  assert.deepEqual(
    fingerprint(result.foldSummary), BASELINE_OLD_PATH.foldSummarySha256x16,
    "旧路径的账本必须与改造前逐字相同",
  );
  assert.deepEqual(markersOf(result.messages), BASELINE_OLD_PATH.retainedMarkers);
  assert.deepEqual(Object.keys(result.foldSummary).sort(), BASELINE_OLD_PATH.foldSummaryKeys);
  assert.deepEqual(
    [result.tokensBefore, result.tokensAfter],
    [BASELINE_OLD_PATH.tokensBefore, BASELINE_OLD_PATH.tokensAfter],
  );
  // 今天那条路的样子：省略注 + 只喂剩下的消息（与判据 1 的「一条不丢」正相反）
  assert.equal(result.foldSummary.droppedMessages, BASELINE_OLD_PATH.droppedMessages);
  assert.equal(result.foldSummary.inputTruncated, true);
  assert.equal(requests[0].messages[0].__omissionNote, true);
  assert.equal(requestTexts([requests[0].messages[0]])[0], BASELINE_OLD_PATH.omissionNoteText);
  assert.deepEqual(markersOf(requests[0].messages), BASELINE_OLD_PATH.sentMarkers);
  // 同一输入走分块路径 ⇒ 一条不丢（与上面那发形成对照）
  const chunked = makeSummarizer({ reply: () => SUMMARY_TEXT });
  const chunkedResult = await createFoldLlmStrategy({
    summarizer: chunked.summarizer,
    maxSummaryTokens: 900,
  }).compact(messages, { keepRounds: 3, maxSummarizerInputTokens: 2_000 });
  assert.equal(chunkedResult.foldSummary.droppedMessages, 0);
  assert.ok(chunkedResult.foldSummary.chunkCalls >= 2);
  const seenMarkers = chunked.requests.flatMap((request) => markersOf(request.messages))
    .filter((marker) => marker !== "NOTE" && marker !== "?");
  const lost = [...new Set(chunked.requests.length > 0
    ? markersOf(result.foldedPayload).filter((marker) => !seenMarkers.includes(marker))
    : [])];
  assert.deepEqual(lost, [], `分块路径不许丢消息，丢了：${lost.join(", ")}`);
});

// ──────────── 判据 8（copilot 复审 #1038 ①）：块边界按事务切 ────────────
//
// 病：`assembleLogicalMessages` 只把 `partOf` 分片合回一条，**不保证** `tool_use` 与配对的
// `tool_result` 同块 ⇒ 某块块尾可能是一条只有 `tool_use` 的 assistant，配对结果落到下一块 ⇒
// 摘要器看到一次没有结果的调用。修法：先按事务分组再装箱。

/** 抽出消息 content 里所有 `tool_use` 的 id。 */
function toolUseIds(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((block) => block?.type === "tool_use").map((block) => block.id);
}

/** 抽出消息 content 里所有 `tool_result` 的 `tool_use_id`。 */
function toolResultIds(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((block) => block?.type === "tool_result").map((block) => block.tool_use_id);
}

/** 逐消息累加 token（与 `chunkFoldPayload` 内部同口径）。 */
function tok(messages) {
  return messages.reduce((sum, m) => sum + estimateMessageTokens([m]), 0);
}

test("判据 8a：tool_use 落在「按消息切就会成边界」的位置 ⇒ 它的 tool_result 必须同块", () => {
  // pre 很大、tu 能塞进当前块、但 tu+tr 会超 ⇒ 按消息切会把 tr 挤到下一块（tool_use 成了块尾）。
  const pre = msg("user", `PRE ${filler(6000)}`);
  const tu = msg("assistant", `TU ${filler(1200)}`);
  tu.content.push({ type: "tool_use", id: "call-42", name: "exec", input: { cmd: "ls" } });
  const tr = msg("user", `TR ${filler(2400)}`);
  tr.content.push({ type: "tool_result", tool_use_id: "call-42", content: [{ type: "text", text: "done" }] });

  // 上界恰好取 pre+tu 的 token：pre+tu 刚好进当前块，再加 tr 就超 ⇒ 按消息切会把 tr 分到下一块。
  const cap = tok([pre, tu]);
  assert.ok(tok([pre, tu, tr]) > cap, "夹具必须让 tr 成为「按消息切」的边界");
  assert.ok(tok([tu, tr]) <= cap, "事务本身（tu+tr）必须能单独进一块，否则测的是 oversized 不是边界");

  const { chunks, oversized } = chunkFoldPayload([pre, tu, tr], { maxChunkTokens: cap });

  assert.deepEqual(oversized, [], "没有单条/单事务超上界");
  assert.ok(chunks.length >= 2, `必须切块，否则「边界」无从谈起（实测 ${chunks.length}）`);
  const chunkOfTu = chunks.findIndex((c) => c.messages.some((m) => toolUseIds(m).includes("call-42")));
  const chunkOfTr = chunks.findIndex((c) => c.messages.some((m) => toolResultIds(m).includes("call-42")));
  assert.notEqual(chunkOfTu, -1, "tool_use 必须在某个块里");
  assert.equal(chunkOfTr, chunkOfTu,
    "tool_use 与配对的 tool_result 必须同块（否则摘要器看到一次没结果的调用）");
});

test("判据 8b：事务本身（tool_use + tool_result）超块上界 ⇒ 进 oversized 并抛 fold_chunk_oversized", () => {
  const tu = msg("assistant", `TU ${filler(2400)}`, { round: 9, seq: 2 });
  tu.content.push({ type: "tool_use", id: "call-7", name: "readFile", input: { path: "x" } });
  const tr = msg("user", `TR ${filler(2400)}`);
  tr.content.push({ type: "tool_result", tool_use_id: "call-7", content: [{ type: "text", text: "y" }] });

  const tuTok = estimateMessageTokens([tu]);
  const trTok = estimateMessageTokens([tr]);
  const cap = Math.max(tuTok, trTok); // 每条单独都 ≤ 上界，合起来（事务）才超 ⇒ 测的是「事务超界」不是「单条超界」
  assert.ok(tuTok <= cap && trTok <= cap, "两条各自都不超上界");
  assert.ok(tuTok + trTok > cap, "事务整体必须超上界");

  // 默认：明确失败，且错误带发起消息的 round/seq/tokens
  let error;
  try {
    chunkFoldPayload([tu, tr], { maxChunkTokens: cap });
    assert.fail("事务超界必须明确失败（不许退回「按消息切、谁都不超」）");
  } catch (thrown) { error = thrown; }
  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(error.details.round, 9);
  assert.equal(error.details.seq, 2);
  assert.ok(error.details.tokens > cap, `tokens 必须交代事务总量（${error.details.tokens}）`);

  // collect 模式：整个事务算一项 oversized（反向锁：按消息切的话 oversized 会是空的）
  const collected = chunkFoldPayload([tu, tr], { maxChunkTokens: cap, onOversized: "collect" });
  assert.equal(collected.chunks.length, 0, "超界事务不该进任何块");
  assert.equal(collected.oversized.length, 1, "整个事务算一项 oversized");
  assert.equal(collected.oversized[0].transactionSize, 2, "必须是「一个 2 条消息的事务」而非两条单消息");
});

// ─── 判据 9（copilot 复审 #1038 ②）：`maxTokens` 必须真的进 provider 请求 ──────────
//
// 为什么单列一格：判据 6/6b 走的是 `rollingSummarize` 的 `invoke` 假实现，验的是
// **滚动层把预算算对并传下去**；而 copilot 指出的缺陷在更下一层——`provider-summarizer`
// 曾经把这个键默默丢掉（只活在提示词里）⇒ 20:1 不是硬约束。这一格直接对 `chat(request)`
// 断言，改回「不传」必红。
test("判据 9：滚动折叠算出的 maxTokens 真的进 provider 请求（不是只活在提示词里）", async () => {
  /** @type {any[]} */
  const requests = [];
  const summarizer = createProviderSummarizer({
    chat: async (request) => {
      requests.push(request);
      return { content: [{ type: "text", text: "## 行动\n折了\n## 遗留\n无" }] };
    },
  });
  await summarizer({
    messages: [{ role: "user", content: [{ type: "text", text: "待折正文" }] }],
    roundRange: { from: 1, to: 3 },
    maxTokens: 321,
  });
  assert.equal(requests.length, 1, "必须真的发了一发");
  assert.equal(
    requests[0].maxTokens,
    321,
    `provider 请求必须带 maxTokens=321（实测 ${JSON.stringify(requests[0].maxTokens)}）`
      + "——缺了它，「每轮输出预算」只是提示词里的数字",
  );
});

// ─── 判据 10（copilot 复审 #1038 第二轮）：迟到的结果 / 永远不来的结果 ──────────────
//
// `groupIntoTransactions` 曾经「遇到第一条不匹配的消息就闭合事务」，于是：
//   · 结果夹在别的消息后面（迟到）⇒ 结果自成一事务 ⇒ 块边界可能把调用与结果拆开；
//   · 结果永远不来（未结清的调用）⇒ 事务被当成"已闭合"，后面的结果同样被拆开。
// 现在：**只有 pending 清空才闭合**；未结清的调用吞到序列末尾（过大则 oversized 明确失败）。
test("判据 10a：结果迟到（中间夹着别的消息）⇒ 仍归同一个事务（用 onOversized:collect 直接看分组）", () => {
  // 直接观测事务分组的唯一办法：让事务**超限**，它就会出现在 `oversized` 里，
  // 而 `transactionSize` 告诉我们它吞了几条消息。旧实现「第一条不匹配就闭合」时，
  // 发起消息会自成一个**正常块**、根本不会进 oversized ⇒ 这一格必红。
  const opener = {
    role: "assistant",
    content: [{ type: "tool_use", id: "late-1", name: "read", input: { path: "/a.js" } }],
  };
  const unrelated = { role: "user", content: [{ type: "text", text: "中间插一句无关的话" }] };
  const mid = Array.from({ length: 3 }, (_, i) => ({
    role: "user",
    content: [{ type: "text", text: `夹在中间 ${i} `.padEnd(300, "x") }],
  }));
  const lateResult = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "late-1", content: "结果正文" }],
  };
  const { oversized, chunks } = chunkFoldPayload(
    [opener, unrelated, ...mid, lateResult],
    { maxChunkTokens: 200, onOversized: "collect" },
  );
  assert.equal(chunks.length, 0, `整段就是一个事务，不该产出正常块（实测 ${chunks.length}）`);
  assert.equal(oversized.length, 1, `必须恰好一个超限事务（实测 ${oversized.length}）`);
  assert.equal(
    oversized[0].transactionSize,
    2 + mid.length + 1,
    `事务必须把「发起 → 无关消息 → 夹在中间的消息 → 迟到的结果」全吞进来（实测 ${oversized[0].transactionSize} 条）`,
  );
});

test("判据 10b：未结清的调用 ⇒ 不当作已闭合（吞到末尾，过大则 oversized 明确失败）", async () => {
  const opener = {
    role: "assistant",
    content: [{ type: "tool_use", id: "never-1", name: "read", input: { path: "/b.js" } }],
  };
  const tail = Array.from({ length: 8 }, (_, i) => ({
    role: "user",
    content: [{ type: "text", text: `尾随 ${i} `.padEnd(400, "x") }],
  }));
  // 上界很小 ⇒ 这个吞到末尾的事务必然超限 ⇒ 明确失败（不是静默切块）
  assert.throws(
    () => chunkFoldPayload([opener, ...tail], { maxChunkTokens: 150 }),
    (error) => {
      assert.equal(/** @type {any} */ (error)?.code, "fold_chunk_oversized");
      assert.equal(
        /** @type {any} */ (error)?.details?.transactionSize,
        1 + tail.length,
        `未结清的调用必须吞到序列末尾（应为 1+${tail.length}，实测 `
          + `${JSON.stringify(/** @type {any} */ (error)?.details?.transactionSize)}）`,
      );
      return true;
    },
  );
});
