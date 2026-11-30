// Issue #172：token 估算热路径三连的回归网。
//
// 三件事都宣称「零行为变化」，所以这里的断言全部是**等价性**断言，而不是新口径断言：
//   A3 ASCII 快路径  → 与旧实现（for...of + CJK_RANGES.some）逐字节同值
//   A4 trim 线性化   → 与旧 O(n²) while 循环保留完全相同的条目集合
//   A2 复用估算      → compactionStats 的 tokensBefore/tokensAfter 与独立重算逐位相同
import test from "node:test";
import assert from "node:assert/strict";

import {
  GOVERNOR_HISTORY_TOKEN_LIMIT,
  runToolLoop,
  trimGovernorHistory,
} from "../src/loop/orchestrator.js";
import {
  countEstimateCharacters,
  estimateMessageTokens,
  estimateTokens,
  estimateTokensFromCharacterCounts,
} from "../src/tokens.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { withSeed } from "./helpers/run-direct.js";

// ────────────────────────── 旧实现（HEAD 口径）逐字复刻 ──────────────────────────

const LEGACY_CJK_RANGES = [
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0x20000, 0x2a6df],
  [0x2a700, 0x2b73f],
  [0x2b740, 0x2b81f],
  [0x2b820, 0x2ceaf],
  [0x2ceb0, 0x2ebef],
  [0x30000, 0x3134f],
];

function legacyEstimateTokens(text, opts = {}) {
  const value = typeof text === "string" ? text : String(text ?? "");
  const cjkTokensPerChar = opts.cjkTokensPerChar ?? 1.5;
  const charsPerToken = opts.charsPerToken ?? 3.5;
  const margin = opts.margin ?? 1.15;
  const isCjk = (character) => {
    const codePoint = character.codePointAt(0);
    return LEGACY_CJK_RANGES.some(([start, end]) => codePoint >= start && codePoint <= end);
  };
  let cjkCharacters = 0;
  let otherCharacters = 0;
  for (const character of value) {
    if (isCjk(character)) cjkCharacters += 1;
    else otherCharacters += 1;
  }
  return Math.ceil((cjkCharacters * cjkTokensPerChar + otherCharacters / charsPerToken) * margin);
}

// 旧消息级估算：块口径与 src/tokens.js 完全一致，只有字符计数走上面的旧实现
function legacyEstimateBlock(block, opts) {
  if (block?.type === "image" || block?.type === "image_url") {
    return opts?.imageTokenCost ?? opts?.imageTokens ?? 1000;
  }
  if (block?.type === "text") return legacyEstimateTokens(block.text, opts);
  if (block?.type === "reasoning"
    || (block?.type === "raw" && block?.payload?.kind === "reasoning")) {
    const text = block?.type === "reasoning" ? block.text : block.payload.text;
    return legacyEstimateTokens(text, opts)
      + (opts?.reasoningBlockCost ?? opts?.reasoningTokenCost ?? 0);
  }
  if (block?.type === "tool_use") {
    return legacyEstimateTokens(JSON.stringify(block.input ?? {}), opts)
      + legacyEstimateTokens(block.id ?? "", opts)
      + legacyEstimateTokens(block.name ?? "", opts);
  }
  if (block?.type === "tool_result") {
    // 真实实现走 `estimateTokens(block.content, opts)`：content 为数组时逐块估算，
    // 不是整块 JSON.stringify（旧复刻这里最容易错）
    return legacyEstimateValue(block.content, opts)
      + legacyEstimateTokens(block.tool_use_id ?? "", opts);
  }
  if (block?.type === "raw") {
    return legacyEstimateTokens(JSON.stringify(block.payload), opts)
      + (opts?.rawBlockCost ?? opts?.rawTokenCost ?? 0);
  }
  return legacyEstimateTokens(JSON.stringify(block), opts);
}

// `estimateTokens` 对数组入参走「逐块」分支，tool_result.content 正靠它
function legacyEstimateValue(value, opts) {
  if (Array.isArray(value)) {
    return value.reduce((total, block) => total + legacyEstimateBlock(block, opts), 0);
  }
  return legacyEstimateTokens(value, opts);
}

function legacyEstimateMessageTokens(messages, opts = {}) {
  const messageOverhead = opts?.messageOverhead ?? opts?.messageOverheadTokens ?? opts?.overhead ?? 4;
  let total = 0;
  for (const message of messages ?? []) {
    total += messageOverhead;
    if (typeof message?.content === "string") {
      total += legacyEstimateTokens(message.content, opts);
      continue;
    }
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) total += legacyEstimateBlock(block, opts);
  }
  return total;
}

// 旧 trim（#172 A4 前 orchestrator.js:959-965）：每移出一条就对剩余全量重估两遍
function legacyTrimGovernorHistory(state, limit = GOVERNOR_HISTORY_TOKEN_LIMIT) {
  while (state.runningLog.length > 1
    && legacyEstimateTokens(JSON.stringify(state.runningLog))
      + legacyEstimateTokens(JSON.stringify(state.l0Facts)) > limit) {
    state.runningLog.shift();
    state.l0Facts.shift();
  }
  return state;
}

// ─────────────────────────────── A3：逐字节同值 ───────────────────────────────

const SAME_TEXTS = [
  ["空串", ""],
  ["纯 ASCII", "hello world, 42 tabs\tand\nnewlines"],
  ["中英混排", "compactBeforeRound 压缩判断：主用本地估算（真实上下文大小）"],
  ["纯 CJK（BMP）", "你好，世界。这是一段纯中文文本，用于验证口径不变。"],
  ["纯 CJK 扩展 A 区", "㐀䶁䶂㐁㐂"],
  ["emoji 代理对", "😀😁😂🤣 result same? true ✅"],
  ["emoji 与汉字混排", "结果逐字节相同 😀 与汉字 漢字 混排 🈳"],
  ["CJK 扩展 B 代理对", "𠀀𠀁𠀂 𪜶 𬓵"],
  ["孤立高代理", "\ud83d"],
  ["孤立低代理", "\ude00"],
  ["代理对撕裂", "\ud83dx\ude00y\ud83d\ud83d\ude00\ude00"],
  ["假名/CJK 标点（低于 CJK_FLOOR）", "ぁあぃいヴヶンー「」・、。〆〇"],
  ["拉丁扩展与音标", "éàüñçßøåœæ ʰˡ ẞ"],
  ["希腊/西里尔/希伯来/阿拉伯", "ΑΒΓ Γειά σου Привет мир שלום مرحبا"],
  ["韩文（高于 CJK_FLOOR 但非 CJK）", "안녕하세요 한자"],
  ["全角与货币符号", "￥＄€₹①②③㈠㈡"],
  ["Combining marks", "é́ŵ̃ ́̃"],
];

test("#172 A3：ASCII 快路径与旧实现逐字节同值（固定文本 × 系数组合）", () => {
  const coefficientSets = [
    {},
    { cjkTokensPerChar: 2.5 },
    { charsPerToken: 1 },
    { margin: 1 },
    { cjkTokensPerChar: 1, charsPerToken: 4, margin: 2 },
    { cjkTokensPerChar: 0.25, charsPerToken: 7.7, margin: 1.0001 },
    { cjkTokensPerChar: 3, charsPerToken: 2.5, margin: 1.3 },
  ];
  for (const [label, text] of SAME_TEXTS) {
    for (const opts of coefficientSets) {
      assert.equal(
        estimateTokens(text, opts),
        legacyEstimateTokens(text, opts),
        `${label} / ${JSON.stringify(opts)}`,
      );
    }
  }
});

test("#172 A3：BMP 全码点逐一与非 BMP 采样均同值", () => {
  for (let codePoint = 0; codePoint <= 0xffff; codePoint += 1) {
    const text = `a${String.fromCharCode(codePoint)}b`;
    assert.equal(estimateTokens(text), legacyEstimateTokens(text), `U+${codePoint.toString(16)}`);
  }
  for (let codePoint = 0x10000; codePoint <= 0x10ffff; codePoint += 89) {
    const text = `x${String.fromCodePoint(codePoint)}y`;
    assert.equal(estimateTokens(text), legacyEstimateTokens(text), `U+${codePoint.toString(16)}`);
  }
});

test("#172 A3：CJK 区间上下边界逐点同值", () => {
  for (const [start, end] of LEGACY_CJK_RANGES) {
    for (const codePoint of [start - 1, start, start + 1, end - 1, end, end + 1]) {
      if (codePoint < 0 || codePoint > 0x10ffff) continue;
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
      const text = String.fromCodePoint(codePoint);
      assert.equal(
        estimateTokens(text),
        legacyEstimateTokens(text),
        `boundary U+${codePoint.toString(16)}`,
      );
      assert.equal(
        estimateTokens(`前${text}后`),
        legacyEstimateTokens(`前${text}后`),
        `wrapped boundary U+${codePoint.toString(16)}`,
      );
    }
  }
});

test("#172 A3：随机 fuzz（多字符池混合）与旧实现同值", () => {
  const pools = [
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 \n\t{}\"':;,()",
    "中文漢字語彙表測試內容，標點符號。",
    "ぁあヴヶンー「」・、。漢字混じり",
    "Привет мир ☃ ✨ 😀 🈳 漢字",
    "\ud83d",
    "\ude00",
    "éàüñ",
  ];
  let seed = 123456789;
  const rand = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let iteration = 0; iteration < 800; iteration += 1) {
    const pool = pools[rand(pools.length)];
    let text = "";
    for (let index = 0; index < rand(180); index += 1) text += pool[rand(pool.length)];
    assert.equal(estimateTokens(text), legacyEstimateTokens(text), `fuzz #${iteration}`);
  }
});

test("#172 A3：消息级估算（image/tool_use/raw/reasoning/tool_result/未知块）同值", () => {
  const messages = [
    { role: "user", content: "中英 mixed 混排 with emoji 😀 and code: const x = 1;" },
    { role: "system" },
    { role: "user", content: null },
    {
      role: "assistant",
      content: [
        { type: "text", text: "漢字のみテキスト" },
        { type: "image", source: { type: "base64", data: "AAA" } },
        { type: "image_url", image_url: { url: "https://example.test/漢😀.png" } },
        {
          type: "tool_use",
          id: "toolu_01",
          name: "bash",
          input: { command: "ls -la /tmp/漢字 😀", nested: { deep: [1, 2, null] } },
        },
        { type: "reasoning", text: "推理内容 reasoning" },
        { type: "raw", payload: { kind: "reasoning", text: "raw reasoning 漢😀" } },
        { type: "raw", payload: { kind: "other", blob: [1, 2, "漢😀"] } },
        { type: "tool_result", tool_use_id: "toolu_01", content: [{ type: "text", text: "ok 結果" }] },
        { type: "tool_result", tool_use_id: "toolu_02", content: "纯字符串结果 漢" },
        { type: "unknown", nested: { deep: "漢字 and 😀" } },
        { type: "text", text: "" },
      ],
    },
  ];
  for (const opts of [
    {},
    { imageTokenCost: 0 },
    { rawBlockCost: 12 },
    { reasoningBlockCost: 7, margin: 1.3 },
    { cjkTokensPerChar: 2, charsPerToken: 2, margin: 1.7 },
    { messageOverhead: 0 },
  ]) {
    assert.equal(
      estimateMessageTokens(messages, opts),
      legacyEstimateMessageTokens(messages, opts),
      `message-level ${JSON.stringify(opts)}`,
    );
  }
  // 非字符串 content 归一化（String(text ?? "")）也必须同口径
  for (const value of [undefined, null, 0, false, NaN, {}]) {
    assert.equal(estimateTokens(value), legacyEstimateTokens(value), `coerced ${String(value)}`);
  }
});

test("#172 A3/A4：字符计数拆分与 estimateTokens 同值且对拼接可加", () => {
  const parts = ["abcdef", "漢字テキスト", "😀 emoji", "！，。", "\ud83d", "\ude00"];
  assert.deepEqual(
    countEstimateCharacters(""),
    [0, 0],
  );
  const merged = [0, 0];
  for (const part of parts) {
    const [cjk, other] = countEstimateCharacters(part);
    merged[0] += cjk;
    merged[1] += other;
    assert.equal(
      estimateTokensFromCharacterCounts(countEstimateCharacters(part)),
      estimateTokens(part),
      `part ${JSON.stringify(part)}`,
    );
  }
  assert.equal(
    estimateTokensFromCharacterCounts(merged),
    estimateTokens(parts.join("")),
    "逐段计数相加 === 整串估算",
  );
  assert.equal(estimateTokensFromCharacterCounts([0, 0]), 0);
});

// ─────────────────────────── A4：trim 线性化等价 ───────────────────────────

const makeLcg = (initial) => {
  let seed = initial;
  return (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
};
const TEXT_POOLS = [
  "abcdefghijklmnopqrstuvwxyz  ,\":;[]{}",
  "中文摘要内容，包含标点符号。",
  "😀🈳✨ mixed 混排 text",
];
const randomText = (rand, max) => {
  const pool = TEXT_POOLS[rand(TEXT_POOLS.length)];
  let out = "";
  for (let index = 0; index < rand(max); index += 1) out += pool[rand(pool.length)];
  return out;
};
const makeHistory = (rand, size) => {
  const runningLog = [];
  const l0Facts = [];
  for (let index = 0; index < size; index += 1) {
    runningLog.push({
      round: index + 1,
      summary: { planned: randomText(rand, 50), actual: randomText(rand, 120), source: "json" },
      ts: new Date(1700000000000 + index * 1000).toISOString(),
      ...(rand(4) === 0 ? { judge: { decision: "continue", why: randomText(rand, 30) } } : {}),
      ...(rand(5) === 0 ? { missing: undefined } : {}),
    });
    l0Facts.push({
      round: index + 1,
      errors: rand(3),
      files: [randomText(rand, 10)],
      ...(rand(6) === 0 ? { note: randomText(rand, 160) } : {}),
    });
  }
  return { runningLog, l0Facts };
};

test("#172 A4：线性修剪与旧 O(n²) 循环保留完全相同的条目（随机历史 × 限额扫描）", () => {
  const rand = makeLcg(987654321);
  let droppedTotal = 0;
  let floored = 0;
  for (let trial = 0; trial < 400; trial += 1) {
    const history = makeHistory(rand, rand(35));
    const limit = trial % 5 === 0 ? GOVERNOR_HISTORY_TOKEN_LIMIT : 1 + rand(6000);
    const expected = legacyTrimGovernorHistory({
      runningLog: structuredClone(history.runningLog),
      l0Facts: structuredClone(history.l0Facts),
    }, limit);
    const state = { runningLog: history.runningLog, l0Facts: history.l0Facts };
    const before = state.runningLog.length;
    const dropped = trimGovernorHistory(state, limit);
    assert.equal(dropped, before - state.runningLog.length, "dropped 必须等于实际弹出数");
    droppedTotal += dropped;
    if (state.runningLog.length === 1 && expected.runningLog.length === 1) floored += 1;
    assert.deepEqual(state.runningLog, expected.runningLog, `trial ${trial} limit ${limit}`);
    assert.deepEqual(state.l0Facts, expected.l0Facts, `trial ${trial} limit ${limit} (l0)`);
  }
  assert.ok(droppedTotal > 200, `随机历史应当真的触发修剪（实际弹出 ${droppedTotal} 条）`);
  assert.ok(floored > 0, "应当覆盖「至少留 1 条」的兜底路径");
});

test("#172 A4：阈值与「至少留 1 条」语义不变", () => {
  assert.equal(GOVERNOR_HISTORY_TOKEN_LIMIT, 4000);
  // 恰好不超 → 不修剪；刚好超 1 token → 修剪（与旧实现同一判据 `> limit`）
  const entry = (text) => ({ round: 1, actual: text });
  const fit = { runningLog: [entry("a"), entry("b")], l0Facts: [{ round: 1 }, { round: 2 }] };
  const fitLimit = legacyEstimateTokens(JSON.stringify(fit.runningLog))
    + legacyEstimateTokens(JSON.stringify(fit.l0Facts));
  assert.equal(trimGovernorHistory(structuredClone(fit), fitLimit), 0);
  assert.equal(trimGovernorHistory(structuredClone(fit), fitLimit - 1), 1);
  // 单条就超预算也必须留 1 条
  const huge = {
    runningLog: [entry("漢".repeat(4000))],
    l0Facts: [{ round: 1 }],
  };
  assert.equal(trimGovernorHistory(huge, 10), 0);
  assert.equal(huge.runningLog.length, 1);
  // 空历史不炸、不动
  const empty = { runningLog: [], l0Facts: [] };
  assert.equal(trimGovernorHistory(empty), 0);
  assert.deepEqual(empty, { runningLog: [], l0Facts: [] });
  // 默认 4000 上限下的行为与旧实现同值
  const rand = makeLcg(2468013579);
  const busy = makeHistory(rand, 60);
  const expectedBusy = legacyTrimGovernorHistory(structuredClone(busy));
  const actualBusy = structuredClone(busy);
  trimGovernorHistory(actualBusy);
  assert.deepEqual(actualBusy, expectedBusy);
  assert.ok(actualBusy.runningLog.length < busy.runningLog.length);
});

test("#172 A4：逐条 JSON 与整串 JSON 同口径（undefined 在数组位上归一化为 null）", () => {
  // undefined 在对象里会被 JSON 丢掉、在数组位上变成 "null"；逐条序列化必须走同一口径，
  // 否则递减账本会漂，修剪结果与旧实现不一致
  const state = {
    runningLog: [{ round: 1, a: undefined }, { round: 2, a: "漢字" }, { round: 3, a: "x" }],
    l0Facts: [{ round: 1 }, { round: 2, note: "内容" }, { round: 3 }],
  };
  for (const limit of [1, 3, 10, 20, 100, GOVERNOR_HISTORY_TOKEN_LIMIT]) {
    const expected = legacyTrimGovernorHistory(structuredClone(state), limit);
    const actual = structuredClone(state);
    trimGovernorHistory(actual, limit);
    assert.deepEqual(actual, expected, `limit ${limit}`);
  }
  // 极低限额下仍保留 1 条
  const floored = structuredClone(state);
  assert.equal(trimGovernorHistory(floored, 1), 2);
  assert.equal(floored.runningLog.length, 1);
  assert.equal(floored.l0Facts.length, 1);
});

// ─────────────────────── A2：复用估算不改 compaction 数字 ───────────────────────
//
// issue #1032 复审③ 带来的**夹具迁移**（C 类：前提被裁决改掉，判据本体一条不删）。
//   旧夹具让匿名策略返回一份**新建的**合成文本消息（`[摘要] 已折叠…`）充当「选层输出」，再用
//   `estimateMessageTokens(那份合成数组) − ΣtokensSaved === tokensAfter` 证「复用值不是伪造」。
//   #1027 之后消息流里只有行表那一份历史文本，复审③ 又把「策略本次**新增**对象里的 text 块」按
//   对象身份抑制 ⇒ 那份合成正文根本不再进入定稿，旧公式的**输入**消失了（不是估算算错）。
//   迁移做法：选层输出改成策略**收到**的那一串（对象身份原样保留 ⇒ 抑制是空操作），A2 的两条腿
//   逐字保留，而且比旧口径更贴定稿：
//     · `tokensBefore === 对压缩前那一份独立克隆的一次重算`
//     · `tokensAfter  === 对定稿正文（折叠后真正发出去的那一发请求）的一次重算`
//   旧公式里没算进去的「定稿追加正文」（行表块 / user-turn 守卫钉回的那条）现在由第二条腿吃掉；
//   兜底链的正确性用「不放大 + 严格变小 + 回到预算内」这三条夹住（层记录只有 triggered/tokensSaved，
//   没有逐层 before，见 `createEmptyCompactionLayers` 的形状）。

const A2_TOOLS = [{
  name: "echo",
  description: "回显输入",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
}];

/**
 * 真实轮次 + 「攒够就折」的匿名策略。折叠刻意安排在**最后一轮之前**发生：于是最后一发请求逐字
 * 就是折叠定稿正文（安全层与 user-turn 守卫都动完之后的那一串），可以直接被独立重算。
 *
 * @param {{budgetTokens: number, keepRounds?: number, runId: string, rounds?: number,
 *   minMessages?: number, fillerRepeat?: number, seedText?: string}} input
 */
const compactsOnce = async ({
  budgetTokens,
  keepRounds = 2,
  runId,
  rounds = 2,
  minMessages = 5,
  fillerRepeat = 6,
  seedText = "start 开始",
}) => {
  let snapshotBefore = null;
  const strategy = {
    shouldCompact(messages) {
      if (messages.length < minMessages) return false;
      if (snapshotBefore === null) snapshotBefore = structuredClone(messages);
      return true;
    },
    async compact(messages) {
      // 原对象原样返回 ⇒ 复审③ 的对象身份抑制在这里是空操作。
      return {
        messages,
        compacted: true,
        foldedRounds: 1,
        foldedPayload: structuredClone(messages.slice(0, 2)),
        foldedRoundRange: { from: 1, to: 1 },
      };
    },
  };
  const provider = createFakeProvider([
    ...Array.from({ length: rounds }, (_unused, index) => ({
      content: [{
        type: "tool_use",
        id: `tu_${index + 1}`,
        name: "echo",
        input: { text: `R${index + 1}` },
      }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "done 完成" }], stopReason: "end_turn" },
  ]);
  const result = await runToolLoop(withSeed({
    capabilities: {
      ports: { strategy },
      // 行表跳行 / 抑制等诊断事件不该刷测试输出；本文件的判据不看它们（复审②③ 的信号有专门文件）。
      hooks: { onObserverError: () => {} },
    },
    provider,
    tools: A2_TOOLS,
    executeTool: async (call) => `result ${String(call?.id ?? "")} 漢😀 ${"内容漢字😀".repeat(fillerRepeat)}`,
    initialUserMessage: seedText,
    maxRounds: rounds + 1,
    completion: false,
    config: { folding: { context: { budgetTokens, keepRounds } } },
    store: createMemoryTranscriptStore(),
    runId,
  }));
  return { result, snapshotBefore, provider };
};

/**
 * 折叠定稿正文 = 折叠真正生效那一发的请求 messages。认两个信号（都不靠文字形状猜）：
 *   1. 第一次带上历史块的请求（块只在定稿那一刻插进去）；预算太紧不插块时退回 2。
 *   2. 第一次「比上一发短」的请求：每轮只多 2 条，只有折叠会让长度不升反降。
 */
function finalizedMessages(provider) {
  const lists = provider.requests
    .map((request) => (Array.isArray(request?.messages) ? request.messages : null))
    .filter((list) => list !== null);
  const withBlock = lists.find((list) => list.some((message) => {
    const content = typeof message?.content === "string"
      ? [{ type: "text", text: message.content }]
      : (Array.isArray(message?.content) ? message.content : []);
    return content.some((block) => (block?.type === "text"
      && typeof block.text === "string" && block.text.startsWith(HISTORY_BLOCK_PREFIX)));
  }));
  if (withBlock !== undefined) return withBlock;
  for (let index = 1; index < lists.length; index += 1) {
    if (lists[index].length < lists[index - 1].length) return lists[index];
  }
  return lists.at(-1);
}

test("#172 A2：tokensBefore 复用轮首估算后，仍与压缩前全量独立重算逐位相同", async () => {
  const { result, snapshotBefore } = await compactsOnce({
    budgetTokens: 100000, runId: "hotpath-a2-before",
  });
  assert.equal(result.compactionStats.length, 1);
  const stat = result.compactionStats[0];
  assert.ok(snapshotBefore !== null, "前置：策略必须真的看到过压缩前那一份消息");
  // tokensBefore 直接复用轮首的 estimatedTokens（#172 A2 第 1 对）⇒ 必须 === 对压缩前全量的一次独立重算
  assert.equal(stat.tokensBefore, estimateMessageTokens(snapshotBefore));
  assert.equal(stat.tokensBefore, legacyEstimateMessageTokens(snapshotBefore));
  assert.ok(stat.tokensBefore > 0);
});

test("#172 A2：tokensAfter 与定稿正文独立重算一致（无兜底层介入）", async () => {
  const { result, provider } = await compactsOnce({
    budgetTokens: 100000, runId: "hotpath-a2-after",
  });
  const stat = result.compactionStats[0];
  const finalized = finalizedMessages(provider);
  assert.equal(stat.tokensAfter, estimateMessageTokens(finalized));
  assert.equal(stat.tokensAfter, legacyEstimateMessageTokens(finalized));
  assert.ok(stat.tokensAfter > 0);
  for (const layer of Object.values(stat.layers)) {
    assert.equal(layer.triggered, 0, "本场景不应触发任何兜底层");
  }
});

test("#172 A2：budget 兜底层干活时，复用链不放大且定稿可独立重算", async () => {
  // 选层输出仍超预算 ⇒ slidingWindow 兜底再折叠。兜底层没有逐层 `tokensBefore`（层记录只有
  // triggered/tokensSaved，见 `createEmptyCompactionLayers`），所以 A2 的「复用」在这里这样坐实：
  // 兜底前那个数就是**复用的** tokensBefore（同一个数，不是第二次重算），于是
  // `tokensBefore − Σsaved` 只能**不大于**定稿正文的独立重算（差值恰好是定稿追加的行表块 /
  // 守卫钉回的那条），并且必须严格变小、回到预算内。
  const { result, provider } = await compactsOnce({
    budgetTokens: 200, runId: "hotpath-a2-budget", rounds: 3, minMessages: 7, fillerRepeat: 6,
  });
  const stat = result.compactionStats[0];
  assert.equal(stat.layers.slidingWindow.triggered, 1);
  assert.equal(stat.layers.enforceSize.triggered, 0);
  assert.ok(stat.layers.slidingWindow.tokensSaved > 0, "兜底必须真的省了 token");
  assert.equal(
    stat.tokensAfter,
    estimateMessageTokens(finalizedMessages(provider)),
    "定稿正文必须能被一次独立重算坐实",
  );
  assert.ok(
    stat.tokensBefore - stat.layers.slidingWindow.tokensSaved <= stat.tokensAfter,
    `复用链不许放大：before ${stat.tokensBefore} − saved ${stat.layers.slidingWindow.tokensSaved}`
      + ` 必须 <= after ${stat.tokensAfter}`,
  );
  assert.ok(stat.tokensAfter < stat.tokensBefore, "兜底后必须严格变小");
  assert.ok(stat.tokensAfter <= 200, "兜底后应当回到预算内");
});

test("#172 A2：兜底链两段的 before 都复用同一个出口（上层够用则 safety 不动，钉住的那条超预算才动）", async () => {
  // 旧格测的是「slidingWindow → enforceSize 串成一条链」。#1027 之后消息流只剩行表 + 真实轮次，
  // 同一次折叠里这两段不再同场出现：滑动窗口一次就把正文落回预算内（regime A），只有当**被钉住的
  // 那条**（任务正文，滑动窗口不许折）自己就超预算时才轮到 safety 层（regime B）。
  // 判据本体一条不删：两段的 before 都是**复用**的那一个出口，数字要么被独立重算坐实，要么与
  // 「before − Σsaved」严格吻合，且永不放大。
  const budgetA = 450;
  const a = await compactsOnce({
    budgetTokens: budgetA, runId: "hotpath-a2-chain-a",
    rounds: 3, minMessages: 7, fillerRepeat: 20,
  });
  const statA = a.result.compactionStats[0];
  assert.equal(statA.layers.slidingWindow.triggered, 1, "regime A：滑动窗口必须真的折了");
  assert.equal(
    statA.layers.enforceSize.triggered,
    0,
    "regime A：上层已把正文落回预算内 ⇒ safety 层不许再补一刀",
  );
  assert.equal(statA.tokensBefore, estimateMessageTokens(a.snapshotBefore));
  assert.equal(statA.tokensAfter, estimateMessageTokens(finalizedMessages(a.provider)));
  assert.ok(
    statA.tokensBefore - statA.layers.slidingWindow.tokensSaved <= statA.tokensAfter,
    `复用链不许放大：before ${statA.tokensBefore} − saved ${statA.layers.slidingWindow.tokensSaved}`
      + ` 必须 <= after ${statA.tokensAfter}`,
  );
  assert.ok(statA.tokensAfter < statA.tokensBefore);
  assert.ok(statA.tokensAfter <= budgetA);

  const budgetB = 900;
  const b = await compactsOnce({
    budgetTokens: budgetB, runId: "hotpath-a2-chain-b",
    rounds: 3, minMessages: 5, fillerRepeat: 20, seedText: "漢字内容😀 ".repeat(120),
  });
  const statB = b.result.compactionStats[0];
  assert.equal(statB.layers.slidingWindow.triggered, 0, "regime B：可折轮次不是瓶颈（瓶颈是被钉住的那条）");
  assert.equal(statB.layers.enforceSize.triggered, 1, "regime B：safety 层必须动手裁超预算的那条");
  assert.equal(
    statB.tokensAfter,
    statB.tokensBefore - statB.layers.enforceSize.tokensSaved,
    "safety 层裁完的那一串就是定稿 ⇒ 它的 before（复用值）减省下的就是 tokensAfter，不许多算也不许少算",
  );
  assert.ok(statB.tokensAfter <= budgetB);
});

test("#172 A2：单条消息就超预算时 safety 层的 before 也是复用值", async () => {
  // 没有完整轮可折（只有一条超大的任务正文）⇒ slidingWindow 不动，只有 enforceSize 动。
  const { result, provider, snapshotBefore } = await compactsOnce({
    budgetTokens: 200, keepRounds: 0, runId: "hotpath-a2-safety",
    rounds: 0, minMessages: 1, fillerRepeat: 1, seedText: "漢字内容😀 ".repeat(300),
  });
  const stat = result.compactionStats[0];
  assert.equal(stat.layers.slidingWindow.triggered, 0);
  assert.equal(stat.layers.enforceSize.triggered, 1);
  assert.equal(stat.tokensBefore, estimateMessageTokens(snapshotBefore));
  assert.equal(
    stat.tokensAfter,
    estimateMessageTokens(finalizedMessages(provider)),
    "定稿正文必须能被一次独立重算坐实",
  );
  assert.ok(
    stat.tokensBefore - stat.layers.enforceSize.tokensSaved <= stat.tokensAfter,
    `复用链不许放大：before ${stat.tokensBefore} − saved ${stat.layers.enforceSize.tokensSaved}`
      + ` 必须 <= after ${stat.tokensAfter}`,
  );
  assert.ok(stat.tokensAfter <= 200, "兜底后应当回到预算内");
});
