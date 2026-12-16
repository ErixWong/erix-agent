// issue #1035 切片 S1b 判据：**单条消息内部切片**（码点安全）。
//
// S1a 把「事务超上界」一律判 `fold_chunk_oversized` 明确失败——一个 40k token 的单轮直接让 run
// 崩。S1b 把「事务超上界 ⇒ 失败」升级成「**事务内部再切**」：单条纯文本消息按**码点边界**切
// （UTF-16 代理对永不切开），每片带 `splitFrom` / `partRange` 可追溯；**只有真的切不动**
// （多消息事务、或单条 `tool_result` 正文本身超上界）才退回失败。
//
// 判据（离线，零真实 LLM / 零真实 ~/.erix）：
//   1  单条 40k 消息、上界 8k ⇒ 切成 ≥ 5 片，每片 tokens ≤ 上界，partRange 首尾相接、拼接逐字等于原文
//   2  码点安全：纯 emoji（代理对）长文本 ⇒ 拼回逐字相等，每片无孤立代理、Buffer 往返、JSON 往返
//   3  切不动才失败：单条 `tool_result` 正文 40k、上界 8k ⇒ #1149 后**切成多片**（每片仍是
//      合法 `tool_result` 块）；真正不可切的形状（image / 上界太小）仍抛（钉「不许无限细分」）
//   4  oversizedPolicy:"throw" 行为不变：与 S1a（无选项默认）抛出的 message / details 逐字相同（回归闸）
//   5  切片仍按顺序喂摘要器：rollingSummarize 收到有序片序列，draft 逐片累积
//   ④  fold-llm `chunkedFold:true` ⇒ 改用 split：超大文本被切开、不再抛，chunkCalls = 实际调用次数、一条不丢
//
// 变异反向锁（每条只打一格）：partRange 边界错一位 → 1 红；按 UTF-16 `slice()` 切 emoji → 2 红；
// 把「切不动」当可切 → 3 红（死循环或空片）。
import assert from "node:assert/strict";
import test from "node:test";

import { createFoldLlmStrategy } from "../../src/compact/fold-llm.js";
import { chunkFoldPayload, rollingSummarize } from "../../src/compact/rolling-fold.js";
import { estimateMessageTokens } from "../../src/tokens.js";

// ───────────────────────────── 夹具 ─────────────────────────────

function filler(chars) {
  return "ab ".repeat(Math.max(0, Math.round(chars / 3)));
}

function msg(role, text, extra = {}) {
  return { role, content: [{ type: "text", text }], ...extra };
}

/** 造一条 token 估算 ≥ 目标值的纯文本（"ab " 单元 ≈ 每 3 字符 0.99 token）。 */
function bigText(minTokens) {
  let reps = Math.ceil((minTokens * 3) / 0.99);
  let text = "ab ".repeat(reps);
  while (estimateMessageTokens([{ role: "user", content: text }]) < minTokens) {
    reps += 1_000;
    text = "ab ".repeat(reps);
  }
  return text;
}

/** 逐片把 content 拼回来（片是字符串 content）。 */
function pieceText(chunk) {
  const content = chunk.messages[0].content;
  return typeof content === "string" ? content : "";
}

// ───────────────────── 判据 1：40k 单条切成多片、可拼回 ─────────────────────

test("判据 1：单条 ~49k tok 文本、上界 8k ⇒ 切成 ≥ 5 片、每片 ≤ 上界、partRange 首尾相接且拼接逐字等于原文", () => {
  const text = bigText(40_000);
  const huge = { role: "user", content: text };
  const codePoints = Array.from(text);
  assert.ok(
    estimateMessageTokens([huge]) >= 40_000,
    "夹具必须真的 ≥ 40k token（钉死这一格的规模前提）",
  );

  const { chunks, oversized } = chunkFoldPayload([huge], {
    maxChunkTokens: 8_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, [], "纯文本单条可切 ⇒ 不该有 oversized");
  assert.ok(chunks.length >= 5, `必须切成 ≥ 5 片（实测 ${chunks.length}）`);

  // 每片 ≤ 上界 + partRange 与真实切出的内容严格一致
  let prevTo = 0;
  let reassembled = "";
  chunks.forEach((chunk, i) => {
    assert.ok(chunk.tokens <= 8_000, `第 ${i} 片 tokens=${chunk.tokens} 必须 ≤ 上界`);
    assert.ok(chunk.bytes > 0 && chunk.messages.length === 1, "每片恰含一条消息");
    assert.deepEqual(chunk.splitFrom, { transactionIndex: 0, messageIndex: 0 }, "来源标注");
    assert.equal(chunk.partRange.from, prevTo, `第 ${i} 片 from 必须接上一片 to（变异：错一位即红）`);
    const slice = pieceText(chunk);
    // partRange 必须描述真实内容：码点区间与切出的文本一致
    assert.equal(slice, codePoints.slice(chunk.partRange.from, chunk.partRange.to).join(""));
    assert.equal(Array.from(slice).length, chunk.partRange.to - chunk.partRange.from);
    prevTo = chunk.partRange.to;
    reassembled += slice;
    assert.equal(chunk.index, i, "index 递增");
  });
  assert.equal(prevTo, codePoints.length, "最后一片 to 必须覆盖到末尾");
  assert.equal(chunks[0].partRange.from, 0, "第一片 from=0");
  assert.equal(reassembled, text, "拼接起来逐字等于原文");
});

// ───────────────────── 判据 2：码点安全（代理对） ─────────────────────

test("判据 2：纯 emoji（代理对）长文本切片 ⇒ 拼回逐字相等、无孤立代理、Buffer/JSON 往返", () => {
  const text = "🐙".repeat(20_000); // 20k 码点 = 40k UTF-16 单元，全是代理对
  const codePoints = Array.from(text);
  const { chunks, oversized } = chunkFoldPayload([{ role: "assistant", content: text }], {
    maxChunkTokens: 1_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, []);
  assert.ok(chunks.length >= 3, `代理对文本也要切 ≥ 3 片（实测 ${chunks.length}）`);

  function hasLoneSurrogate(s) {
    for (let i = 0; i < s.length; i += 1) {
      const unit = s.charCodeAt(i);
      if (unit >= 0xD800 && unit <= 0xDBFF) {
        const next = s.charCodeAt(i + 1);
        if (!(next >= 0xDC00 && next <= 0xDFFF)) return true; // 高代理后面不是低代理
        i += 1;
      } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
        return true; // 落单的低代理
      }
    }
    return false;
  }

  let reassembled = "";
  let prevTo = 0;
  let bytesSum = 0;
  chunks.forEach((chunk, i) => {
    const slice = pieceText(chunk);
    assert.ok(!hasLoneSurrogate(slice), `第 ${i} 片出现孤立代理项（变异：按 UTF-16 slice 切即红）`);
    // Buffer 往返：utf8 编解码不丢不增
    assert.equal(Buffer.from(slice, "utf8").toString("utf8"), slice);
    // JSON 往返
    assert.deepEqual(JSON.parse(JSON.stringify(chunk.messages)), chunk.messages);
    // 代理对完整：每片 UTF-16 单元数 = 码点数 × 2（全代理对）
    assert.equal(slice.length, Array.from(slice).length * 2);
    assert.equal(chunk.partRange.from, prevTo);
    prevTo = chunk.partRange.to;
    bytesSum += Buffer.byteLength(slice, "utf8");
    reassembled += slice;
  });
  assert.equal(prevTo, codePoints.length, "码点区间覆盖到末尾");
  assert.equal(reassembled, text, "拼回逐字相等");
  assert.equal(bytesSum, Buffer.byteLength(text, "utf8"), "所有片 UTF-8 字节和 == 原文（无丢/无重）");
});

// ───────────────── 判据 3：切不动才失败（#1149 改口）─────────────────

// issue #1149：本格原来钉的是「单条 `tool_result` 正文超上界 ⇒ split 下也抛」（当时认为
//  `tool_result` 是原子最小单元）。那一口径会把真实现场直接判死：一轮里并发读了几个大文件 ⇒
// 事务超界且切不动 ⇒ `fold_chunk_oversized` ⇒ 摘要器一次没调、整条 run `termination.reason
// = "failed"`。#1149 后 `tool_result` 可按块分片（每片仍是**合法的** `tool_result` 块，
// `tool_use_id` / `is_error` 保留 + `partRange` 声明残缺），所以「不许无限细分」的钉子改由
// **真正不可切**的形状钉住（下面那条 image 夹具）。
test("判据 3：单条 tool_result 正文 40k、上界 8k ⇒ split 下切成多片（#1149，不再判死整条 run）", () => {
  const body = bigText(40_000);
  // 单条 tool_result 消息（没有 tool_use opener ⇒ 自成一事务）。
  const tr = { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: body }] };
  assert.ok(estimateMessageTokens([tr]) > 8_000, "夹具必须真的超上界");
  const snapshot = JSON.stringify(tr);

  const { chunks, oversized } = chunkFoldPayload([tr], {
    maxChunkTokens: 8_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, [], "切得动 ⇒ 不该再进 oversized");
  assert.ok(chunks.length >= 5, `必须切成多片（实测 ${chunks.length}）`);

  // 每片都是合法块、非空（反向锁：空片 / 死循环 ⇒ 这里红）、上界达标，且拼回逐字等于原文。
  const codePoints = Array.from(body);
  let cursor = 0;
  let reassembled = "";
  chunks.forEach((chunk, i) => {
    const block = chunk.messages[0].content[0];
    assert.equal(block.type, "tool_result", `第 ${i} 片必须是 tool_result 块`);
    assert.equal(block.tool_use_id, "call-1", `第 ${i} 片必须留住 tool_use_id`);
    assert.ok(block.content.length > 0, `第 ${i} 片不许是空片（变异：把切不动当可切即红）`);
    assert.ok(chunk.tokens <= 8_000 && chunk.bytes > 0, `第 ${i} 片必须 ≤ 上界`);
    assert.equal(chunk.partRange.from, cursor, `第 ${i} 片 from 必须接上一片 to`);
    assert.equal(block.content, codePoints.slice(chunk.partRange.from, chunk.partRange.to).join(""),
      `第 ${i} 片内容必须与 partRange 逐码点一致`);
    cursor = chunk.partRange.to;
    reassembled += block.content;
  });
  assert.equal(cursor, codePoints.length, "partRange 必须覆盖整条正文");
  assert.equal(reassembled, body, "拼回逐码点等于原文");
  assert.equal(JSON.stringify(tr), snapshot, "canonical 消息逐字节不变");

  // collect 模式下仍进 oversized（不走任何切片代码 ⇒ 与 S1a 逐字一致）。
  const collected = chunkFoldPayload([tr], { maxChunkTokens: 8_000, oversizedPolicy: "collect" });
  assert.equal(collected.oversized.length, 1, "tool_result 正文超上界 ⇒ 算一项 oversized");
  assert.equal(collected.oversized[0].transactionSize, 1);
});

test("判据 3b：真正不可切的形状在 split 下仍抛 fold_chunk_oversized（钉「不许无限细分」）", () => {
  // 只有 `image` 块：无正文可展平 ⇒ 没有更小的可切单元 ⇒ 明确失败（不静默丢、也不无限细分）。
  const image = { role: "user", content: [{ type: "image", source: { data: "z".repeat(60_000) } }] };
  let error;
  try {
    chunkFoldPayload([image], { maxChunkBytes: 20_000, oversizedPolicy: "split" });
    assert.fail("image 块不可文本化 ⇒ 必须明确失败");
  } catch (thrown) {
    error = thrown;
  }
  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(error.details.reason, "non-text-block", "错误必须报真实原因");
  // 上界小到连一个码点都放不下 ⇒ 也是明确失败（不是空片、不是死循环）。
  assert.throws(
    () => chunkFoldPayload(
      [{ role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: bigText(1_000) }] }],
      { maxChunkBytes: 10, oversizedPolicy: "split" },
    ),
    (thrown) => {
      assert.equal(/** @type {any} */ (thrown)?.code, "fold_chunk_oversized");
      assert.equal(/** @type {any} */ (thrown)?.details?.reason, "atom-exceeds-bound");
      return true;
    },
  );
});

// ───────────────────── 判据 4：throw 逐字不变（回归闸） ─────────────────────

// ⚠ 本格能证的只有「显式 "throw" 与当前默认路径一致」，**不能**证明与历史 S1a 逐字相同
// （那需要把 S1a 的代码留在树里对拍）。历史一致性靠 S1a 自己的 12 格回归闸 + 本 PR 未改
// `"throw"` 分支来保证，别把这一格读成「跨版本字节对拍」。
test("判据 4：显式 oversizedPolicy:\"throw\" 与当前默认（不传该选项）抛出的 message / details 逐字相同", () => {
  const huge = msg("user", `HUGE ${filler(120_000)}`, { round: 9, seq: 4 });
  assert.ok(estimateMessageTokens([huge]) > 8_000);

  function capture(limits) {
    try {
      chunkFoldPayload([msg("user", filler(300)), huge], limits);
      return { thrown: false };
    } catch (thrown) {
      return { thrown: true, code: thrown.code, message: thrown.message, details: thrown.details };
    }
  }

  const explicit = capture({ maxChunkTokens: 8_000, oversizedPolicy: "throw" });
  const legacy = capture({ maxChunkTokens: 8_000 }); // S1a：不传 oversizedPolicy ⇒ 默认 throw
  assert.equal(explicit.thrown, true, "显式 throw 必须抛");
  assert.equal(legacy.thrown, true, "默认（S1a）必须抛");
  assert.equal(explicit.code, "fold_chunk_oversized");
  assert.equal(explicit.code, legacy.code, "code 逐字相同");
  assert.equal(explicit.message, legacy.message, "message 逐字相同");
  assert.deepEqual(explicit.details, legacy.details, "details 逐字相同");
  assert.equal(explicit.details.round, 9);
  assert.equal(explicit.details.seq, 4);
  assert.equal(explicit.details.maxChunkTokens, 8_000);
  assert.ok(explicit.details.tokens > 8_000);
});

// ───────────────────── 判据 5：切片按顺序喂摘要器、draft 逐片累积 ─────────────────────

test("判据 5：rollingSummarize 收到有序片序列（小轮 + 大文本），draft 逐片累积、chunkCalls = 片数", async () => {
  const big = bigText(30_000);
  const { chunks } = chunkFoldPayload(
    [msg("user", "开场小轮"), { role: "user", content: big }],
    { maxChunkTokens: 8_000, oversizedPolicy: "split" },
  );
  assert.ok(chunks.length >= 4, `夹具应切出多片（实测 ${chunks.length}）`);

  /** @type {Array<{index:number, draft:string, partFrom:number|undefined, chunkIndex:number}>} */
  const seen = [];
  const rolling = await rollingSummarize({
    chunks,
    outputBudget: 900,
    invoke: ({ index, chunk, draft }) => {
      const from = chunk.partRange === undefined ? undefined : chunk.partRange.from;
      seen.push({ index, draft, partFrom: from, chunkIndex: chunk.index });
      return `D${index}`;
    },
  });

  // 收到的片序列 = chunks 数组顺序（index 严格递增）
  assert.deepEqual(seen.map((s) => s.chunkIndex), chunks.map((c) => c.index), "按 chunks 顺序喂");
  assert.deepEqual(seen.map((s) => s.index), [...seen.keys()], "invoke.index 递增");
  // 切片按 partRange.from 升序喂到大文本各片（第一片是小轮正常块，partFrom=undefined）
  const splitFors = seen.filter((s) => s.partFrom !== undefined).map((s) => s.partFrom);
  assert.deepEqual(splitFors, [...splitFors].sort((a, b) => a - b), "切片按 partRange.from 升序");
  // draft 逐片累积：第 0 片 draft=""，第 n 片 draft = 第 n-1 片返回的 D{n-1}
  assert.equal(seen[0].draft, "", "首片 draft 为空");
  for (let i = 1; i < seen.length; i += 1) {
    assert.equal(seen[i].draft, `D${i - 1}`, `第 ${i} 片应带上一片返回的 draft（rolling 累积）`);
  }
  assert.equal(rolling.chunkCalls, chunks.length, "chunkCalls = 片数（切片也算进去，无重复计）");
  assert.equal(rolling.draft, `D${chunks.length - 1}`);
});

// ───────────────────── ④：策略层 chunkedFold 默认 split ─────────────────────

test("判据 ④：chunkedFold:true 时单条超大文本被切开（不再抛），chunkCalls=调用次数、一条不丢", async () => {
  const big = bigText(30_000);
  const huge = { role: "user", content: `START ${big} END` };
  const calls = [];
  const summarizer = async (input) => {
    calls.push(input);
    return `D${calls.length - 1}`;
  };
  const strategy = createFoldLlmStrategy({ summarizer, maxSummaryTokens: 900 });

  const messages = [
    msg("user", "热身"), // 首条 user 当 head 留下
    msg("assistant", `R0 ${filler(600)}`),
    huge,
    msg("assistant", `R1 ${filler(600)}`),
  ];

  // 不抛：await 直接拿结果（若走 throw 路径这里会 reject）
  const result = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 8_000,
  });

  assert.equal(result.compacted, true);
  assert.ok(calls.length >= 4, `超大文本应被切成多块、摘要器被多发调用（实测 ${calls.length} 发）`);
  assert.equal(result.foldSummary.chunkCalls, calls.length, "chunkCalls = 实际摘要调用次数");
  assert.equal(result.foldSummary.chunkedFold, true);
  assert.equal(result.foldSummary.droppedMessages, 0, "一条不丢");
  assert.equal(result.foldSummary.inputTruncated, undefined, "没走今天那条悄悄丢消息的路径");

  // 反向锁：头尾标记都在某一发里 ⇒ 切片把整条文本喂全了，没丢首尾
  const seen = calls.flatMap((c) => (c.messages || []).map((m) => (
    typeof m.content === "string" ? m.content
      : (Array.isArray(m.content) ? m.content : []).map((b) => (typeof b?.text === "string" ? b.text : "")).join("")
  ))).join("\n");
  assert.ok(seen.includes("START "), "首段必须进过某一发");
  assert.ok(seen.includes(" END"), "尾段必须进过某一发");
});

// ─── 判据 7（copilot 复审 #1039）：空正文不许被「切成零片」静默吞掉 ────────────────
//
// `Array.from("")` ⇒ `[]` ⇒ 切片循环一次都不进 ⇒ 返回空片列表；调用方把「非 null」
// 当成切成功 ⇒ 这条消息既不进 chunk、也不进 oversized ⇒ **静默丢失**。
// 零片必须等于「切不动」⇒ 明确失败。
test("判据 7：空正文消息在 split 下不许被静默吞掉（零片 = 切不动 ⇒ 明确失败）", () => {
  assert.throws(
    () => chunkFoldPayload(
      [{ role: "user", content: "" }],
      { maxChunkTokens: 1, oversizedPolicy: "split" },
    ),
    (error) => {
      assert.equal(/** @type {any} */ (error)?.code, "fold_chunk_oversized",
        `空正文被当成「切成功但零片」= 静默丢失；实测 ${JSON.stringify(/** @type {any} */ (error)?.code)}`);
      return true;
    },
  );
});
