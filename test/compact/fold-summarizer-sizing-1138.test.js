// @ts-check
// issue #1138：折叠摘要器的**两处扁平常量**必须按窗口/块数派生，且「注定跑不完」时提前收手。
//
// 真机事故（issue #1138 原文）：1Mi 窗口模型（声明 1_048_576 token，maxOutput=262_144）首折要折
// 674_375 token / 2_090_804 字节；引擎缺省 `maxSummarizerInputBytes` 恒为 48 KiB ⇒ 块上限
// 43_296 B ⇒ **49 发**顺序摘要调用；宿主整折死线 `summarizerBudgetMs=300_000`、每发只拿剩余时间
// ⇒ 第 25 发只剩 4_565 ms 超时 ⇒ `summarizer_failed`（kind=timeout，终局、水位线不前进、重试
// 必然复现）。
//
// 三格对应三处改动：
//   格 A  缺省输入字节上限随 `maxSummarizerInputTokens` 缩放（`max(48 KiB, floor(tokens/8)*4)`），
//         证据是**块正文的字节数**能越过旧上限 43_296 B —— 那是 48 KiB 时代不可能出现的形状。
//   格 B  未配置 `summarizerBudgetMs` 的**分块**折叠：整折死线 = `max(30_000, 块数 × 15_000)`；
//         显式配置值逐字权威，不被放大也不被缩小。
//   格 C  `rollingSummarize` 的 fail-fast：剩余预算付不起剩余块数 ⇒ 立刻抛 `summarizer_timeout`
//         且 `details.failFast === true`，**不派发下一发**；预算够时必须跑满（反向锁）。
//   格 D  端到端缩比：1Mi 级 token 上界 + 数百 KB 载荷 ⇒ 摘要请求数是个位数（旧上限下是十几发）。
//
// 全部离线：假 summarizer + 注入假时钟，零真实 LLM，不碰 `~/.erix` / `~/.pi`。
import assert from "node:assert/strict";
import test from "node:test";

import { createFoldLlmStrategy } from "../../src/compact/fold-llm.js";
import { rollingSummarize } from "../../src/compact/rolling-fold.js";

// ───────────────────────────── 夹具 ─────────────────────────────

/** 定长 ASCII 填充（与 `rolling-fold-261201-01` 同口径：≈ 每 3.04 字符 1 token）。 */
function filler(chars) {
  return "ab ".repeat(Math.max(0, Math.round(chars / 3)));
}

function msg(role, text) {
  return { role, content: [{ type: "text", text }] };
}

/**
 * 造 `rounds` 轮、每轮约 `roundChars` 字符的会话（user+assistant 成对 = 一个事务，
 * 装箱时不会被切开，块数因此只由**字节上界**决定）。
 */
function makeRounds(rounds, roundChars) {
  const messages = [];
  for (let round = 0; round < rounds; round += 1) {
    messages.push(msg("user", `MK-${round}-u ${filler(roundChars / 2)}`));
    messages.push(msg("assistant", `MK-${round}-a ${filler(roundChars / 2)}`));
  }
  return messages;
}

/** 与 `fold-llm.payloadBytes` 同口径：角色开销 16 B/条 + content 的 JSON 字节数。 */
function payloadBytes(messages) {
  let total = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    const body = typeof message?.content === "string"
      ? message.content
      : JSON.stringify(message?.content ?? "");
    total += 16 + Buffer.byteLength(String(body ?? ""), "utf8");
  }
  return total;
}

/** 一发请求里**块正文**的字节数（折内草稿消息 `__rollingDraft` 不算块正文）。 */
function chunkBytesOfRequest(messages) {
  return payloadBytes((Array.isArray(messages) ? messages : [])
    .filter((message) => message?.__rollingDraft !== true));
}

/** 旧缺省上限（48 KiB）下的块上界：`49_152 - min(reserve*4, bound/4)`，`reserve = 64 + 1400`。 */
const OLD_DEFAULT_INPUT_BYTES = 48 * 1024;
const OLD_MAX_CHUNK_BYTES = OLD_DEFAULT_INPUT_BYTES - Math.min((64 + 1_400) * 4, OLD_DEFAULT_INPUT_BYTES >> 2);

/** 记录每发请求、可按脚本抛错的假摘要器。 */
function makeSummarizer({ onCall } = {}) {
  /** @type {any[]} */
  const requests = [];
  const summarizer = async (input) => {
    const index = requests.length;
    requests.push({
      ...input,
      index,
      chunkBytes: chunkBytesOfRequest(input.messages),
    });
    const forced = onCall === undefined ? undefined : onCall(index, input);
    if (forced !== undefined) throw forced;
    return `DRAFT-${index}`;
  };
  return { summarizer, requests };
}

function timeoutError() {
  return Object.assign(new Error("fake summarizer: timed out"), { code: "summarizer_timeout" });
}

// ─────────── 格 A：缺省字节上限随 token 上界缩放（不是恒 48 KiB） ───────────

test("#1138-A 传 maxSummarizerInputTokens 不传 maxSummarizerInputBytes ⇒ 块正文越过 48 KiB 上限", async () => {
  const messages = makeRounds(24, 12_000); // ≈ 300 KB 载荷
  const total = payloadBytes(messages);
  assert.ok(total > 250_000 && total < 400_000, `夹具前提：载荷约 300 KB，实测 ${total} B`);

  const { summarizer, requests } = makeSummarizer();
  const strategy = createFoldLlmStrategy({ summarizer, maxSummaryTokens: 1_400 });
  const result = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 200_000,
    // 故意**不传** `maxSummarizerInputBytes`：缺省必须按 token 上界派生。
  });

  assert.ok(result.foldSummary !== undefined, "必须真的折叠了");
  assert.ok(requests.length >= 2, `必须走分块，实测 ${requests.length} 发`);
  // 派生上界 = max(48 KiB, floor(200_000 / 8) * 4) = 100_000 B ⇒ 块上界 ≈ 94 KB ⇒ 约 4 块。
  assert.ok(
    requests.length <= 8,
    `一次满预算折叠必须切成个位数块（派生上界下 ≤ 8）：实测 ${requests.length} 发`,
  );
  // 直接证据：块正文字节数越过旧上限 43_296 B（旧缺省 48 KiB 下**不可能**出现）。
  const maxChunkBytes = Math.max(...requests.map((request) => request.chunkBytes));
  assert.ok(
    maxChunkBytes > OLD_MAX_CHUNK_BYTES,
    `存在一块大于旧上限 ${OLD_MAX_CHUNK_BYTES} B 才证明缺省字节上限已随 token 上界缩放，实测最大块 ${maxChunkBytes} B`,
  );
  // 反向锁：按旧 48 KiB 上限算出的块数明显更多 ⇒ 本格的调用数确实变少了。
  const oldBoundChunkCount = Math.ceil(total / OLD_MAX_CHUNK_BYTES);
  assert.ok(
    requests.length < oldBoundChunkCount,
    `调用数必须少于旧上限的 ${oldBoundChunkCount} 块（实测 ${requests.length}）`,
  );
  // 且新上界仍是「有界」的：不许把整包塞成一发（那样等于没裁剪）。
  assert.ok(maxChunkBytes < total, "仍要分块，不许退化成单发整包");
});

// ─────────── 格 B：未配置时整折死线按块数派生；显式值逐字权威 ───────────

test("#1138-B1 未配 summarizerBudgetMs 的分块折叠：details.budgetMs = max(30_000, 块数 × 15_000)", async () => {
  const messages = makeRounds(20, 12_000); // ≈ 240 KB ⇒ 派生上界下 3 块
  const options = { keepRounds: 0, maxSummarizerInputTokens: 200_000 };

  // 先跑一次成功的，量出**同一输入**的块数（两次跑的装箱完全一致）。
  const counting = makeSummarizer();
  const okResult = await createFoldLlmStrategy({
    summarizer: counting.summarizer, maxSummaryTokens: 1_400,
  }).compact(messages, options);
  assert.ok(okResult.foldSummary !== undefined);
  const chunkCount = counting.requests.length;
  assert.ok(chunkCount >= 3, `夹具前提：块数 ≥ 3，实测 ${chunkCount}`);

  const failing = makeSummarizer({ onCall: () => timeoutError() });
  const error = await createFoldLlmStrategy({
    summarizer: failing.summarizer, maxSummaryTokens: 1_400,
  }).compact(messages, options).then(
    () => assert.fail("摘要器超时必须抛终局错误"),
    (thrown) => thrown,
  );

  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.details.kind, "timeout");
  assert.equal(
    error.details.budgetMs,
    Math.max(30_000, chunkCount * 15_000),
    `未配置时整折死线必须按块数派生（块数 ${chunkCount}）`,
  );
  assert.ok(error.details.budgetMs > 30_000, "块数 ≥ 3 时派生值必须大于旧的扁平常量 30 s");
  assert.ok(Number.isFinite(error.details.spentMs) && error.details.spentMs >= 0);
  // 发下去的 per-call 超时也必须以**生效**死线为零点，而不是旧的 30 s 常量。
  assert.ok(
    failing.requests[0].timeoutMs > 30_000,
    `首发拿到的剩余时间必须来自派生死线，实测 ${failing.requests[0].timeoutMs}ms`,
  );
  assert.ok(failing.requests[0].timeoutMs <= error.details.budgetMs);
});

test("#1138-B2 显式 summarizerBudgetMs 仍是宿主权威：不被放大也不被缩小", async () => {
  const messages = makeRounds(20, 12_000);
  const options = {
    keepRounds: 0,
    maxSummarizerInputTokens: 200_000,
    summarizerBudgetMs: 42_000, // 既不等于 30_000 也不等于任何 `块数 × 15_000`
  };
  const { summarizer, requests } = makeSummarizer({ onCall: () => timeoutError() });
  const error = await createFoldLlmStrategy({
    summarizer, maxSummaryTokens: 1_400,
  }).compact(messages, options).then(
    () => assert.fail("摘要器超时必须抛终局错误"),
    (thrown) => thrown,
  );
  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.details.budgetMs, 42_000, "显式值必须逐字生效");
  assert.ok(requests[0].timeoutMs <= 42_000, "传下去的剩余预算不许超过宿主配的 42 s");
  assert.equal(error.details.perCallTimeoutMs, requests[0].timeoutMs);

  // 反向锁（宿主配得比派生值小）：引擎不许「好心」把它抬到派生值。
  const tightened = makeSummarizer({ onCall: () => timeoutError() });
  const low = await createFoldLlmStrategy({
    summarizer: tightened.summarizer, maxSummaryTokens: 1_400,
  }).compact(messages, { ...options, summarizerBudgetMs: 9_000 }).then(
    () => assert.fail("摘要器超时必须抛终局错误"),
    (thrown) => thrown,
  );
  assert.equal(low.details.budgetMs, 9_000, "宿主配的短死线同样逐字生效");
  assert.ok(tightened.requests[0].timeoutMs <= 9_000);
});

// ─────────────── 格 C：注定失败的折叠提前失败（fail-fast） ───────────────

/** 每块 2_000 token 的假块（`rollingSummarize` 只看 `tokens` / `messages`）。 */
function chunksOf(count) {
  return Array.from({ length: count }, (unused, index) => ({
    index, messages: [], bytes: 0, tokens: 2_000,
  }));
}

/** 由 `invoke` 自己推进的假时钟：那一发推进多少，就「耗时」多少。 */
function fakeClock() {
  const clock = { value: 0 };
  return { clock, now: () => clock.value };
}

test("#1138-C1 剩余预算付不起剩余块数 ⇒ 第 1 发后立刻抛 summarizer_timeout，不派发第 2 发", async () => {
  const { clock, now } = fakeClock();
  let dispatched = 0;
  const error = await rollingSummarize({
    chunks: chunksOf(5),
    outputBudget: 1_400,
    deadlineMs: 4_500,
    now,
    invoke: async (request) => {
      dispatched += 1;
      clock.value += 1_000; // 这一发烧掉 1 s
      return `D${request.index}`;
    },
  }).then(() => assert.fail("必须提前失败"), (thrown) => thrown);

  assert.equal(error.code, "summarizer_timeout", "归因仍是超时（经 summarizerFailure ⇒ kind=timeout）");
  assert.equal(error.retryable, false);
  assert.equal(dispatched, 1, "只许派发第 1 发：第 2 发是白烧");
  assert.equal(error.details.failFast, true);
  assert.equal(error.details.calls, 1);
  assert.equal(error.details.remainingChunks, 4);
  assert.equal(error.details.observedCallMs, 1_000);
  assert.equal(error.details.wouldNeedMs, 4_000);
  assert.equal(error.details.chunkIndex, 1, "停在下一块（第 2 块）的门口");
  assert.ok(
    error.details.remainingMs < error.details.wouldNeedMs,
    "报出来的两个数必须自己就说得通：剩的 < 需要的",
  );
  assert.match(error.message, /剩余预算付不起剩余块数/u);
});

test("#1138-C2 反向锁：预算付得起剩余块数时必须跑满全部块（不许误伤）", async () => {
  const { clock, now } = fakeClock();
  let dispatched = 0;
  const outcome = await rollingSummarize({
    chunks: chunksOf(5),
    outputBudget: 1_400,
    deadlineMs: 6_000, // 5 发 × 1 s，够用
    now,
    invoke: async (request) => {
      dispatched += 1;
      clock.value += 1_000;
      return `D${request.index}`;
    },
  });
  assert.equal(dispatched, 5);
  assert.equal(outcome.chunkCalls, 5);
  assert.equal(outcome.draft, "D4");
});

test("#1138-C3 端到端：策略层把 failFast 透传进 summarizer_failed.details", async () => {
  const messages = makeRounds(20, 12_000); // 派生上界下 ≫ 1 块
  let calls = 0;
  const slow = async () => {
    calls += 1;
    await new Promise((resolve) => { setTimeout(resolve, 700); }); // 单发实测 700 ms（远大于事件循环抖动，见下）
    return `DRAFT-${calls - 1}`;
  };
  const error = await createFoldLlmStrategy({ summarizer: slow, maxSummaryTokens: 1_400 })
    .compact(messages, {
      keepRounds: 0,
      maxSummarizerInputTokens: 200_000,
      // 余量拉大到不依赖墙钟抖动（#1139 复审 Nit）：单发 700 ms、死线 1200 ms ⇒ 首发不会误超死线
      // （500 ms 余量，远超典型事件循环抖动），但「剩余块数 × 单发 700 ms」 ≫ 死线 ⇒ 首发后必判
      // 付不起 ⇒ 确定性走 failFast（而非因抖动偶然撞成普通 timeout）。
      summarizerBudgetMs: 1_200,
    })
    .then(() => assert.fail("必须失败"), (thrown) => thrown);
  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.details.kind, "timeout");
  assert.equal(error.cause?.code, "summarizer_timeout");
  assert.equal(error.details.failFast, true, "failFast 必须活到宿主可见的终局错误上");
  assert.equal(error.details.budgetMs, 1_200, "显式短死线仍是宿主配的，不被派生放大");
  assert.ok(calls <= 2, `提前收手后不许继续烧，实测 ${calls} 发`);
});

test("#1138-F 宿主自带 summarizer 伪造 details.failFast（无 detailsOwnedByEngine）⇒ 终局 summarizer_failed 不带 failFast（#1139 复审 Minor）", async () => {
  const messages = makeRounds(20, 12_000); // 派生上界下 ≫ 1 块，确保走分块路径（才会经 callSummarizerChunked 的复制口）
  const forged = async () => {
    // 宿主自带的 summarizer：抛一条**普通**错，却自带 `details.failFast`，且**没有** `detailsOwnedByEngine`。
    throw Object.assign(new Error("host summarizer boom"), { details: { failFast: true } });
  };
  const error = await createFoldLlmStrategy({ summarizer: forged, maxSummaryTokens: 1_400 })
    .compact(messages, {
      keepRounds: 0,
      maxSummarizerInputTokens: 200_000,
      summarizerBudgetMs: 300_000, // 足够大：失败只能来自 summarizer 抛错，不能来自死线
    })
    .then(() => assert.fail("summarizer 抛错必须失败"), (thrown) => thrown);
  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.cause?.message, "host summarizer boom", "根因仍是宿主那一发");
  assert.equal(
    "failFast" in (error.details ?? {}),
    false,
    `details 无引擎归属标记 ⇒ 伪造的 failFast 不得透传：${JSON.stringify(error.details)}`,
  );
  // 反向对照（既有格子已覆盖，此处只点名）：引擎自己的 rollingFailFastTimeout 带 detailsOwnedByEngine
  // ⇒ failFast 会活到终局（#1138-C3）；引擎 rollingTimeout 不带 failFast（#1138-E）。
});

test("#1138-G 最后一发无视 timeout、拖过整条死线才返回 ⇒ 普通 summarizer_timeout、details 无 failFast（#1139 复审 Minor）", async () => {
  const { clock, now } = fakeClock();
  let dispatched = 0;
  const error = await rollingSummarize({
    chunks: chunksOf(2),
    outputBudget: 1_400,
    deadlineMs: 10_000,
    now,
    invoke: async (request) => {
      dispatched += 1;
      // 第一发很快；第二发（**最后一发**）无视 `timeoutMs`、把死线耗完还倒贴才返回。
      clock.value += dispatched === 1 ? 200 : 9_900;
      return `D${request.index}`;
    },
  }).then(() => assert.fail("最后一发已越过死线，必须报错"), (thrown) => thrown);
  assert.equal(error.code, "summarizer_timeout");
  assert.equal(error.retryable, false);
  assert.equal(dispatched, 2, "两发都跑完了：死线是在**最后一发**返回后才结账发现的");
  assert.equal(error.details.chunkIndex, 2, "停在最后一块之后");
  assert.equal(error.details.calls, 2);
  assert.ok(error.details.remainingMs <= 0, `死线已用尽，实测剩 ${error.details.remainingMs}ms`);
  assert.equal(
    "failFast" in (error.details ?? {}),
    false,
    `最后一发拖过死线是「真跑到超时」而非提前收手：${JSON.stringify(error.details)}`,
  );
  assert.match(error.message, /已用尽/u, "文案必须是「已用尽」那条，不是「提前失败」那条");
});

// ─────────────── 格 D：1Mi 级 token 上界下的端到端缩比 ───────────────

test("#1138-E 某一发把整条死线耗完（remainingMs ≤ 0）⇒ 普通超时，**不得**误报 failFast", async () => {
  const { clock, now } = fakeClock();
  let dispatched = 0;
  const error = await rollingSummarize({
    chunks: chunksOf(3),
    outputBudget: 1_400,
    deadlineMs: 10_000,
    now,
    invoke: async (request) => {
      dispatched += 1;
      // 第一发很快，第二发**无视** `timeoutMs`、把剩下的整条死线全部耗完才返回。
      clock.value += dispatched === 1 ? 200 : 9_800;
      return `D${request.index}`;
    },
  }).then(() => assert.fail("死线已用尽，必须报错"), (thrown) => thrown);

  assert.equal(error.code, "summarizer_timeout", "归因仍是超时");
  assert.equal(error.retryable, false);
  assert.equal(dispatched, 2, "第二发已经跑完，停在第 3 块门口");
  assert.equal(
    "failFast" in (error.details ?? {}),
    false,
    `死线真的烧完了就不是「主动收手」，details 不许带 failFast：${JSON.stringify(error.details)}`,
  );
  assert.equal(error.details.remainingMs, 0, "报出来的剩余时间就是 ≤ 0 那个读数");
  assert.ok(error.details.remainingMs <= 0);
  assert.equal(error.details.calls, 2);
  assert.equal(error.details.chunkIndex, 2, "停在第 3 块（index 2）");
  assert.match(error.message, /已用尽/u, "文案必须是「已用尽」那条，不是「提前失败」那条");
});

test("#1138-D 1Mi 级 token 上界 + 数百 KB 载荷 ⇒ 摘要请求是个位数（旧上限下是十几发）", async () => {
  const messages = makeRounds(60, 12_000); // ≈ 700 KB（缩比的 2 MB 级载荷）
  const total = payloadBytes(messages);
  assert.ok(total > 500_000, `夹具前提：载荷数百 KB，实测 ${total} B`);

  const { summarizer, requests } = makeSummarizer();
  const result = await createFoldLlmStrategy({ summarizer, maxSummaryTokens: 1_400 })
    .compact(messages, {
      keepRounds: 0,
      // 1Mi 窗口（1_048_576）在 orchestrator 里的派生值：budget − 2048 一档，取同量级缩比。
      maxSummarizerInputTokens: 679_526,
    });

  assert.ok(result.foldSummary !== undefined);
  assert.ok(requests.length > 1, "必须真的分块");
  assert.ok(
    requests.length <= 10,
    `派生上界下必须 ≤ 10 发，实测 ${requests.length} 发（块正文最大 ${Math.max(...requests.map((r) => r.chunkBytes))} B）`,
  );
  const oldBoundChunkCount = Math.ceil(total / OLD_MAX_CHUNK_BYTES);
  assert.ok(
    requests.length * 2 < oldBoundChunkCount,
    `比旧 48 KiB 上限的 ${oldBoundChunkCount} 发少一半以上才算修好（实测 ${requests.length}）`,
  );
});
