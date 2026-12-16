// issue #1149 判据：超界事务里的 `tool_result` 可以 **fold-only 分片**（不再判死整条 run）。
//
// 现场：一轮里并发读了多个大文件 ⇒ 一条 assistant（多个 `tool_use`）+ 一条 user（多个
// `tool_result`）被 `groupIntoTransactions` 绑成**一个不可拆的事务**，S1b 的 `trySplitTransaction`
// 只在 `transaction.length === 1` 时才切、且 `splittableTextOf` 只认纯文本 ⇒ 事务进 `oversized`
// ⇒ `chunkFoldPayload` 抛 `fold_chunk_oversized`（retryable:false）⇒ 摘要器**一次都没调**，
// orchestrator 把整条 run 判 `termination.reason = "failed"`。
//
// 修法（只在 `oversizedPolicy: "split"` 下生效）：新增 `splitToolResultMessageIntoPieces` ——
// 每片仍是**合法的** `tool_result` 块（`tool_use_id` / `is_error` 保留 + `partRange` 声明残缺），
// 片之间用**真实测量**（`bytesOfMessage` / `estimateMessageTokens`）判上界；多消息事务切成
// 「opener 原样 + 其余消息各自分片」，任何一条消息自身放不进一片 ⇒ 整个事务仍然 fail-closed。
//
// 判据（离线，零真实 LLM / 零真实 ~/.erix）：
//   1 两消息事务（1 tool_use + 1 超大 tool_result）⇒ 不再抛、切成多片；每片 ≤ byte/token 双上界；
//     `tool_use_id` / `is_error` / `partRange` 正确；拼回**逐码点**等于原文；**原消息对象未改动**
//   2 现场形状：1 assistant 多个 tool_use + 1 user 多个 tool_result ⇒ 同样可切，逐 id 拼回原文
//   3 纯文本单消息切分（S1b 现有行为）**逐字不变**（回归）
//   4 不可切（只有 image 块 / 上界小到连一个码点都放不下）⇒ 仍抛，且 `summarizer` 调用次数 0
//   5 `"throw"` / 缺省仍抛（回归）；`details.oversized` 计数正确、`details.items` 列出**全部**超限项
//   6 连续运行（消息体没有 round 字段）⇒ 传入轮号映射后 `details.round` 是精确数字，不是 unknown
//
// 变异反向锁：`partRange` 错一位 → 1 红；丢掉 `is_error` → 1 红；把 canonical 就地改写 → 1 红；
// 把 `throw` 也走切片 → 5 红；轮号写进消息体（持久化）→ 6 的另一半（消息体多一个键）红。
import assert from "node:assert/strict";
import test from "node:test";

import { createFoldLlmStrategy } from "../../src/compact/fold-llm.js";
import { createProviderSummarizer } from "../../src/compact/provider-summarizer.js";
import { chunkFoldPayload } from "../../src/compact/rolling-fold.js";
import { estimateMessageTokens } from "../../src/tokens.js";

// ───────────────────────────── 夹具 ─────────────────────────────

function filler(chars) {
  return "ab ".repeat(Math.max(0, Math.round(chars / 3)));
}

function msg(role, text, extra = {}) {
  return { role, content: [{ type: "text", text }], ...extra };
}

/** 造一条 token 估算 ≥ 目标值的纯文本（与 S1b 测试同一口径）。 */
function bigText(minTokens) {
  let reps = Math.ceil((minTokens * 3) / 0.99);
  let text = "ab ".repeat(reps);
  while (estimateMessageTokens([{ role: "user", content: text }]) < minTokens) {
    reps += 1_000;
    text = "ab ".repeat(reps);
  }
  return text;
}

/** `bytesOfMessage` 的独立复算（不借实现里报出的数）：数组 content = 16 + JSON 字节数。 */
function bytesOf(message) {
  const body = typeof message?.content === "string"
    ? message.content
    : JSON.stringify(message?.content ?? "");
  return 16 + Buffer.byteLength(String(body ?? ""), "utf8");
}

/** 事务里的 tool_result 块，按 `tool_use_id` 归组（保留片顺序）。 */
function toolResultPieces(chunks) {
  /** @type {Map<string, Array<{chunkIndex:number, block:any, piece:any}>>} */
  const byId = new Map();
  chunks.forEach((chunk, chunkIndex) => {
    for (const piece of chunk.messages) {
      const blocks = Array.isArray(piece?.content) ? piece.content : [];
      for (const block of blocks) {
        if (!block || block.type !== "tool_result") continue;
        const list = byId.get(block.tool_use_id) ?? [];
        list.push({ chunkIndex, block, piece });
        byId.set(block.tool_use_id, list);
      }
    }
  });
  return byId;
}

/** 断言片序列的 partRange 首尾相接、拼回逐码点等于原文。 */
function assertReassembles(pieces, originalText, label) {
  const codePoints = Array.from(originalText);
  let cursor = 0;
  let reassembled = "";
  pieces.forEach((entry, i) => {
    const range = entry.block.partRange;
    assert.ok(
      range && Number.isInteger(range.from) && Number.isInteger(range.to),
      `${label} 第 ${i} 片必须带整数 partRange（实测 ${JSON.stringify(range)}）`,
    );
    assert.equal(range.from, cursor, `${label} 第 ${i} 片 from 必须接上一片 to（变异：错一位即红）`);
    assert.ok(range.to > range.from, `${label} 第 ${i} 片不许是空片`);
    assert.equal(
      entry.block.content,
      codePoints.slice(range.from, range.to).join(""),
      `${label} 第 ${i} 片的内容必须与 partRange 描述的码点区间逐字相等`,
    );
    // 代理对不许被切开：每片都能被 `JSON.stringify` / `Buffer` 干净往返。
    assert.ok(
      JSON.parse(JSON.stringify(entry.block.content)) === entry.block.content
        && Buffer.from(entry.block.content, "utf8").toString("utf8") === entry.block.content,
      `${label} 第 ${i} 片含孤立代理对（码点不安全）`,
    );
    cursor = range.to;
    reassembled += entry.block.content;
  });
  assert.equal(cursor, codePoints.length, `${label} partRange 必须正好覆盖整条正文`);
  assert.equal(reassembled, originalText, `${label} 拼回必须逐码点等于原文`);
}

// ─────────── 判据 1：两消息事务（1 tool_use + 1 超大 tool_result）可切 ───────────

test("判据 1：assistant(1 tool_use) + user(超大 tool_result) 在 split 下不再抛，切成多片且可拼回、原消息未改动", () => {
  const body = bigText(30_000);
  const opener = {
    role: "assistant",
    content: [{ type: "tool_use", id: "call-1", name: "readFile", input: { path: "/big.txt" } }],
  };
  const result = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call-1", is_error: true, content: body }],
  };
  // 夹具前提：事务整体超上界，而 opener 自己放得进一片（超的是 tool_result 那条）。
  assert.ok(
    estimateMessageTokens([opener, result]) > 8_000,
    "事务必须真的超上界",
  );
  const snapshot = JSON.stringify([opener, result]);
  const openerContentRef = opener.content;
  const resultBlockRef = result.content[0];

  const { chunks, oversized } = chunkFoldPayload([opener, result], {
    maxChunkTokens: 8_000,
    maxChunkBytes: 20_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, [], "切得动就不该有 oversized（原缺陷正是这里判死整条 run）");
  assert.ok(chunks.length >= 4, `必须切成多片（实测 ${chunks.length}）`);

  // 双上界：**独立复算**每片的 bytes / tokens（不是取实现报出的数）。
  chunks.forEach((chunk, i) => {
    assert.ok(chunk.messages.length >= 1, `第 ${i} 片至少含一条消息`);
    for (const piece of chunk.messages) {
      assert.ok(bytesOf(piece) <= 20_000, `第 ${i} 片 bytes=${bytesOf(piece)} 必须 ≤ maxChunkBytes`);
      assert.ok(
        estimateMessageTokens([piece]) <= 8_000,
        `第 ${i} 片 tokens=${estimateMessageTokens([piece])} 必须 ≤ maxChunkTokens`,
      );
    }
  });

  // 顺序：opener（含 tool_use）**原样**在第一片，且就是同一个对象（没被复制、没被改写）。
  assert.equal(chunks[0].messages[0], opener, "opener 必须原样（同一对象）进第一片");
  assert.equal(chunks[0].messages[0].content[0].type, "tool_use");

  const byId = toolResultPieces(chunks);
  assert.deepEqual([...byId.keys()], ["call-1"], "只该有那一条 tool_result 的片");
  const pieces = byId.get("call-1");
  assert.equal(pieces.length, chunks.length - 1, "除 opener 那片之外每片都是一条 tool_result 片");
  pieces.forEach((entry, i) => {
    assert.equal(entry.block.tool_use_id, "call-1", `第 ${i} 片必须保留 tool_use_id`);
    assert.equal(entry.block.is_error, true, `第 ${i} 片必须保留 is_error（变异：丢掉即红）`);
    assert.equal(entry.block.type, "tool_result", `第 ${i} 片必须是合法 tool_result 块`);
    assert.equal(entry.piece.role, "user", "片保留原消息 role");
    assert.notEqual(entry.piece, result, "片必须是**新对象**，不能是 canonical 消息本身");
    assert.notEqual(entry.block, resultBlockRef, "片里的块必须是新对象");
  });
  assertReassembles(pieces, body, "判据 1");

  // canonical 不被修改：原对象与数组内容逐字节不变。
  assert.equal(JSON.stringify([opener, result]), snapshot, "canonical 消息必须逐字节不变");
  assert.equal(opener.content, openerContentRef, "原 content 数组必须还是同一个引用");
  assert.equal(result.content.length, 1, "原消息的 content 数组长度不变");
  assert.equal(result.content[0], resultBlockRef, "原 tool_result 块对象没被换掉");
  assert.equal(result.content[0].content, body, "原 tool_result 正文没被截短");
  assert.ok(result.content[0].partRange === undefined, "partRange 只加在片上，不写回原块");
});

// ─────────── 判据 2：现场形状（多个 tool_use + 多个 tool_result）───────────

test("判据 2：一轮并发读多个大文件（assistant 多 tool_use + user 多 tool_result）同样可切，逐 id 拼回原文", () => {
  const bodies = {
    "call-a": bigText(12_000),
    "call-b": bigText(16_000),
    "call-c": bigText(9_000),
  };
  const opener = {
    role: "assistant",
    content: [
      { type: "text", text: "并发读三个文件" },
      { type: "tool_use", id: "call-a", name: "readFile", input: { path: "/a" } },
      { type: "tool_use", id: "call-b", name: "readFile", input: { path: "/b" } },
      { type: "tool_use", id: "call-c", name: "readFile", input: { path: "/c" } },
    ],
  };
  const result = {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "call-a", content: bodies["call-a"] },
      { type: "tool_result", tool_use_id: "call-b", is_error: false, content: bodies["call-b"] },
      { type: "tool_result", tool_use_id: "call-c", is_error: true, content: bodies["call-c"] },
    ],
  };
  const snapshot = JSON.stringify([opener, result]);
  assert.ok(estimateMessageTokens([opener, result]) > 8_000, "夹具必须超上界");

  const { chunks, oversized } = chunkFoldPayload([opener, result], {
    maxChunkTokens: 8_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, [], "#1149 现场形状不该再判死");
  assert.ok(chunks.length >= 5, `多份大结果必须切成多片（实测 ${chunks.length}）`);

  const byId = toolResultPieces(chunks);
  assert.deepEqual(
    [...byId.keys()],
    ["call-a", "call-b", "call-c"],
    "片顺序必须保持原消息里的块顺序（fail-closed：一个 id 都不许丢）",
  );
  assertReassembles(byId.get("call-a"), bodies["call-a"], "call-a");
  assertReassembles(byId.get("call-b"), bodies["call-b"], "call-b");
  assertReassembles(byId.get("call-c"), bodies["call-c"], "call-c");
  assert.equal(byId.get("call-b")[0].block.is_error, false, "is_error:false 也必须保留");
  assert.ok(byId.get("call-a")[0].block.is_error === undefined, "原块没有 is_error ⇒ 片也不凭空加");
  byId.get("call-c").forEach((entry) => {
    assert.equal(entry.block.is_error, true, "call-c 每片都保留 is_error:true");
  });

  chunks.forEach((chunk, i) => {
    for (const piece of chunk.messages) {
      assert.ok(
        estimateMessageTokens([piece]) <= 8_000,
        `第 ${i} 片 tokens 超上界（${estimateMessageTokens([piece])}）`,
      );
    }
  });
  assert.equal(JSON.stringify([opener, result]), snapshot, "canonical 逐字节不变");
  assert.equal(chunks[0].messages[0], opener, "opener 原样在第一片");
});

// ─────────── 判据 3：纯文本单消息切分逐字不变（回归）───────────

test("判据 3：纯文本单消息的 S1b 切分逐字不变（片是字符串 content、splitFrom {0,0}、可拼回）", () => {
  const text = bigText(30_000);
  const huge = { role: "user", content: text };
  const { chunks, oversized } = chunkFoldPayload([huge], {
    maxChunkTokens: 8_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, []);
  assert.ok(chunks.length >= 4, `纯文本仍应切成多片（实测 ${chunks.length}）`);
  const codePoints = Array.from(text);
  let cursor = 0;
  let reassembled = "";
  chunks.forEach((chunk, i) => {
    assert.equal(chunk.messages.length, 1, "纯文本片恰含一条消息");
    const piece = chunk.messages[0];
    assert.equal(typeof piece.content, "string", "纯文本片仍是**字符串** content（未改成块形状）");
    assert.deepEqual(chunk.splitFrom, { transactionIndex: 0, messageIndex: 0 }, "来源标注不变");
    assert.ok(chunk.tokens <= 8_000 && chunk.bytes === 16 + Buffer.byteLength(piece.content, "utf8"),
      `第 ${i} 片的 bytes/tokens 口径与 S1b 逐字一致`);
    assert.equal(chunk.partRange.from, cursor, `第 ${i} 片 from 必须接上一片 to`);
    cursor = chunk.partRange.to;
    reassembled += piece.content;
  });
  assert.equal(cursor, codePoints.length, "partRange 覆盖整段");
  assert.equal(reassembled, text, "拼回逐字等于原文");
});

// ─────────── 判据 4：切不动仍然明确失败，且摘要器一次都不调 ───────────

test("判据 4a：只有 image 块的消息（不可文本化）在 split 下仍抛，原因 non-text-block", () => {
  const image = {
    role: "user",
    content: [{ type: "image", source: { type: "base64", data: "z".repeat(60_000) } }],
  };
  // 图片正文按 `bytesOfMessage`（JSON 包装）计字节，拿字节上界卡它（token 口径不认图片）。
  assert.ok(bytesOf(image) > 20_000, "夹具必须超上界");
  let error;
  try {
    chunkFoldPayload([image], { maxChunkBytes: 20_000, oversizedPolicy: "split" });
    assert.fail("image 块不可文本化 ⇒ 必须明确失败");
  } catch (thrown) {
    error = thrown;
  }
  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(error.details.reason, "non-text-block", `真实原因必须报出来（实测 ${error.details.reason}）`);
  assert.equal(error.details.items.length, 1);
  assert.equal(error.details.items[0].reason, "non-text-block");
  assert.ok(!/本切片不切消息内部/u.test(error.message), "split 下不再说「本切片不切消息内部」");
  assert.match(error.message, /原因=non-text-block/u);
});

test("判据 4b：上界小到连一个码点都放不下 ⇒ 仍抛，原因 atom-exceeds-bound（不是空片、不死循环）", () => {
  const text = bigText(1_000);
  for (const fixture of [
    { role: "user", content: text },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: text }] },
  ]) {
    let error;
    try {
      chunkFoldPayload([fixture], { maxChunkBytes: 10, oversizedPolicy: "split" });
      assert.fail("一个码点都放不下 ⇒ 必须明确失败");
    } catch (thrown) {
      error = thrown;
    }
    assert.equal(error.code, "fold_chunk_oversized");
    assert.equal(error.details.reason, "atom-exceeds-bound");
  }
});

test("判据 4c：切不动时策略层明确失败，且 summarizer 调用次数 = 0（含多消息事务原因分类）", async () => {
  /** @type {any[]} */
  const requests = [];
  const summarizer = async (request) => {
    requests.push(request);
    return "## 行动\n折了\n## 遗留\n无";
  };
  const strategy = createFoldLlmStrategy({ summarizer });
  // opener 自己（含 tool_use 的原子块）就超上界 ⇒ 任何一条消息放不进一片 ⇒ fail-closed。
  const opener = {
    role: "assistant",
    content: [{
      type: "tool_use",
      id: "call-huge",
      name: "readFile",
      input: { blob: "z".repeat(200_000) },
    }],
  };
  const result = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call-huge", content: "小结果" }],
  };
  const messages = [
    msg("user", "热身"),
    msg("assistant", `R0 ${filler(600)}`),
    opener,
    result,
    msg("assistant", `R1 ${filler(600)}`),
  ];
  const error = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 8_000,
  }).then(() => assert.fail("必须明确失败"), (thrown) => thrown);

  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(requests.length, 0, "结构前提不成立 ⇒ 摘要器根本不该被调用");
  assert.equal(error.details.reason, "multi-message-transaction",
    `多消息事务的原因必须报对（实测 ${error.details.reason}）`);
  assert.equal(error.details.transactionSize, 2, "事务含两条消息");
});

// ─────────── 判据 5：throw / 缺省仍抛（回归）+ 超限项全列 ───────────

test("判据 5：oversizedPolicy 缺省/\"throw\" 下 tool_result 超界仍抛（不切片），details 列出全部超限项", () => {
  const bodyA = bigText(20_000);
  const bodyB = bigText(20_000);
  const mk = (id, body, round) => [
    { role: "assistant", content: [{ type: "tool_use", id, name: "readFile", input: {} }], round, seq: 0 },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: body }] },
  ];
  const payload = [...mk("call-a", bodyA, 21), msg("user", filler(300)), ...mk("call-b", bodyB, 22)];

  function capture(limits) {
    try {
      chunkFoldPayload(payload, limits);
      return { thrown: false };
    } catch (thrown) {
      return { thrown: true, code: thrown.code, message: thrown.message, details: thrown.details };
    }
  }

  const legacy = capture({ maxChunkTokens: 8_000 });
  const explicit = capture({ maxChunkTokens: 8_000, oversizedPolicy: "throw" });
  assert.equal(legacy.thrown, true, "缺省（S1a）必须抛：tool_result 可切只在 split 下生效");
  assert.equal(explicit.thrown, true, "显式 throw 必须抛");
  assert.equal(explicit.code, "fold_chunk_oversized");
  assert.equal(explicit.message, legacy.message, "throw 与缺省的 message 逐字相同");
  assert.deepEqual(explicit.details, legacy.details, "throw 与缺省的 details 逐字相同");
  // 旧字段一个不删、不改名。
  for (const key of ["round", "seq", "tokens", "bytes", "transactionSize",
    "oversized", "maxChunkBytes", "maxChunkTokens"]) {
    assert.ok(key in explicit.details, `旧字段 ${key} 必须还在 details 上`);
  }
  assert.equal(explicit.details.oversized, 2, "两个超限事务 ⇒ 计数 2");
  assert.equal(explicit.details.transactionSize, 2);
  assert.equal(explicit.message.includes("本切片不切消息内部"), true,
    "throw / 缺省的文案逐字保持原样");
  // #1149 新增：列出**全部**超限项。
  assert.equal(explicit.details.items.length, 2, "必须列出全部超限项，不只第一条");
  assert.deepEqual(explicit.details.items.map((item) => item.round), [21, 22]);
  for (const item of explicit.details.items) {
    assert.equal(item.reason, "multi-message-transaction");
    assert.equal(item.transactionSize, 2);
    assert.ok(item.tokens > 8_000 && item.bytes > 0);
    for (const key of ["round", "seq", "tokens", "bytes", "transactionSize", "reason"]) {
      assert.ok(key in item, `超限项必须带 ${key}`);
    }
  }
  // collect 行为逐字不变：不抛、只收集。
  const collected = chunkFoldPayload(payload, { maxChunkTokens: 8_000, oversizedPolicy: "collect" });
  assert.equal(collected.oversized.length, 2, "collect 下两个事务都算 oversized");
  assert.equal(collected.chunks.length, 1, "只有那条装得进上界的小消息能成块");
  assert.equal(collected.chunks[0].messages.length, 1);
});

// ─────────── 判据 6：轮号映射（非持久化）⇒ details.round 是精确数字 ───────────

test("判据 6a：消息体没有 round 时，chunkFoldPayload 的 roundOf 回调给出精确轮号（不写回消息体）", () => {
  const opener = { role: "assistant", content: [{ type: "image", source: { data: "z".repeat(60_000) } }] };
  assert.ok(opener.round === undefined && opener.round_no === undefined, "夹具必须没有轮号字段");
  assert.ok(bytesOf(opener) > 20_000, "夹具必须超上界");
  let error;
  try {
    chunkFoldPayload([opener], {
      maxChunkBytes: 20_000,
      oversizedPolicy: "split",
      roundOf: (message) => (message === opener ? 4_242 : undefined),
    });
    assert.fail("必须明确失败");
  } catch (thrown) {
    error = thrown;
  }
  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(error.details.round, 4_242, "轮号必须是精确数字，不是 unknown/undefined");
  assert.equal(error.details.items[0].round, 4_242, "逐项也带轮号");
  assert.ok(!/round=unknown/u.test(error.message), `message 里不该再有 round=unknown：${error.message}`);
  assert.equal("round" in opener, false, "轮号绝不写回消息体（会被指纹/账本序列化）");
  assert.equal("round_no" in opener, false);
  // 消息体自带 stamp 时优先用它（回调只是兜底）。
  const stamped = { role: "assistant", round: 7, content: [{ type: "image", source: { data: "z".repeat(60_000) } }] };
  let stampedError;
  try {
    chunkFoldPayload([stamped], {
      maxChunkBytes: 20_000,
      oversizedPolicy: "split",
      roundOf: () => 999,
    });
  } catch (thrown) {
    stampedError = thrown;
  }
  assert.equal(stampedError.details.round, 7, "消息体自带的 round 优先于回调");
});

test("判据 6b：连续运行形状（消息无 round 字段）经 fold-llm 的 roundNumbers ⇒ details.round 是精确轮号", async () => {
  const summarizer = async () => "## 行动\n折了\n## 遗留\n无";
  const strategy = createFoldLlmStrategy({ summarizer });
  const opener = {
    role: "assistant",
    content: [{ type: "tool_use", id: "call-huge", name: "readFile", input: { blob: "z".repeat(200_000) } }],
  };
  const result = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call-huge", content: "小结果" }],
  };
  const messages = [
    msg("user", "热身"),
    msg("assistant", `R0 ${filler(600)}`),
    opener,
    result,
    msg("assistant", `R1 ${filler(600)}`),
  ];
  for (const message of messages) {
    assert.equal(message.round ?? message.round_no, undefined, "夹具：连续运行时消息体没有轮号");
  }
  // 轮号映射：轮下标 → 1000+下标（与 `roundRangeForIndexes` 同一套口径）。
  const roundNumbers = Array.from({ length: 20 }, (_, i) => 1_000 + i);
  // **先**量出这条 opener 落在第几轮：不传 `roundNumbers` 时 fold-llm 退回
  // `roundOffset + index + 1`（`roundOffset` 缺省 0）⇒ 报回来的轮号减 1 就是轮下标。
  // 有了下标才能断言**确切**轮号（只断言「落在取值集合里」偏一位也过得去）。
  const baseline = await createFoldLlmStrategy({ summarizer })
    .compact(messages, { keepRounds: 0, maxSummarizerInputTokens: 8_000 })
    .then(() => assert.fail("基线也必须明确失败"), (thrown) => thrown);
  assert.equal(baseline.code, "fold_chunk_oversized");
  assert.ok(
    Number.isSafeInteger(baseline.details.round),
    `退回口径必须报出轮下标+1（实测 ${JSON.stringify(baseline.details.round)}）`,
  );
  const openerRoundIndex = baseline.details.round - 1;

  const error = await strategy.compact(messages, {
    keepRounds: 0,
    maxSummarizerInputTokens: 8_000,
    roundNumbers,
  }).then(() => assert.fail("必须明确失败"), (thrown) => thrown);

  assert.equal(error.code, "fold_chunk_oversized");
  assert.equal(
    error.details.round,
    roundNumbers[openerRoundIndex],
    `details.round 必须是 opener 所在轮的**确切**轮号（轮下标 ${openerRoundIndex} ⇒ 期望 `
      + `${roundNumbers[openerRoundIndex]}，实测 ${JSON.stringify(error.details.round)}）`,
  );
  assert.equal(
    error.details.items[0].round,
    roundNumbers[openerRoundIndex],
    "逐项列表里的轮号必须是同一个确切值",
  );
  // 非持久化：轮号没被写进任何消息体。
  assert.equal("round" in opener, false, "canonical 消息体不得多出 round 键");
  assert.equal("round" in result, false);
});

// ─────────── 判据 7：残缺对摘要器**真的可见**（否则提示词那句是空话）───────────

test("判据 7：片上的 partRange 与 tool_use_id 必须进摘要器输入（渲染成 [tool_result id=… part from-to]）", async () => {
  const body = bigText(12_000);
  const opener = {
    role: "assistant",
    content: [{ type: "tool_use", id: "call-1", name: "readFile", input: {} }],
  };
  const result = {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call-1", content: body }],
  };
  const { chunks } = chunkFoldPayload([opener, result], {
    maxChunkTokens: 6_000,
    oversizedPolicy: "split",
  });
  assert.ok(chunks.length >= 3, `夹具必须切成多片（实测 ${chunks.length}）`);

  /** @type {any[]} */
  const requests = [];
  const summarizer = createProviderSummarizer({
    chat: async (request) => {
      requests.push(request);
      return { content: [{ type: "text", text: "## 行动\n折了\n## 遗留\n无" }] };
    },
  });
  await summarizer({ messages: chunks[1].messages, roundRange: { from: 1, to: 2 } });
  const prompt = String(requests[0].messages[0].content);
  const range = chunks[1].messages[0].content[0].partRange;
  assert.match(
    prompt,
    new RegExp(`\\[tool_result id=call-1 part ${range.from}-${range.to}\\]`, "u"),
    `残缺与 id 必须写进发给摘要器的文本（片段：${prompt.slice(0, 400)}）`,
  );
  // 阻塞 2：opener 那一块里也必须看得到 `tool_use` 的 id，否则摘要器无法把片与调用配对。
  await summarizer({ messages: chunks[0].messages, roundRange: { from: 1, to: 2 } });
  assert.ok(
    String(requests[1].messages[0].content).includes("[tool_use readFile id=call-1]"),
    `opener 渲染必须带 id（片段：${String(requests[1].messages[0].content).slice(0, 400)}）`,
  );
  // 反向锁：没 `partRange` 的普通结果不多出 part 标记（但 id 照带）。
  const plain = { role: "user", content: [{ type: "tool_result", tool_use_id: "c9", content: "ok" }] };
  await summarizer({ messages: [plain], roundRange: { from: 1, to: 2 } });
  const plainPrompt = String(requests[2].messages[0].content);
  assert.ok(plainPrompt.includes("[tool_result id=c9] ok"), `普通结果渲染：${plainPrompt.slice(-200)}`);
  assert.equal(plainPrompt.includes("part "), false, "无 partRange 不得凭空多出 part 标记");
  // id 缺席（手写消息）⇒ 不写 `id=undefined` 这类噪声。
  await summarizer({ messages: [{ role: "user", content: [{ type: "tool_result", content: "x" }] }], roundRange: undefined });
  const noId = String(requests[3].messages[0].content);
  assert.ok(noId.includes("[tool_result] x"), `无 id 就不写 id 键：${noId.slice(-200)}`);
  assert.equal(noId.includes("id=undefined"), false);
});

// ─────────── 判据 8（评审阻塞 1）：空正文块不许静默丢 ───────────

test("判据 8：一条消息里「空正文 tool_result + 超大 tool_result」⇒ 空块不静默丢（id/is_error 保留）", () => {
  const body = bigText(20_000);
  const result = {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "call-empty", is_error: true, content: "" },
      { type: "tool_result", tool_use_id: "call-big", content: body },
      { type: "tool_result", tool_use_id: "call-absent", is_error: false },
    ],
  };
  const snapshot = JSON.stringify(result);
  assert.ok(estimateMessageTokens([result]) > 8_000, "夹具必须真的超上界");

  const { chunks, oversized } = chunkFoldPayload([result], {
    maxChunkTokens: 8_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, [], "切得动 ⇒ 不该进 oversized");
  const byId = toolResultPieces(chunks);
  assert.deepEqual(
    [...byId.keys()],
    ["call-empty", "call-big", "call-absent"],
    "评审阻塞 1：三个 id 一个都不许静默消失（顺序也必须保持）",
  );

  const empties = byId.get("call-empty");
  assert.equal(empties.length, 1, "空块成**一**片（不拆、不丢）");
  assert.equal(empties[0].block.content, "", "空片正文是空串");
  assert.deepEqual(empties[0].block.partRange, { from: 0, to: 0 }, "空片的 partRange 是 {0,0}");
  assert.equal(empties[0].block.is_error, true, "空片的 is_error 必须保留");
  assert.equal(byId.get("call-absent")[0].block.is_error, false, "正文缺席也算空块：is_error:false 保留");
  assert.ok(byId.get("call-absent")[0].block.content === "", "正文缺席也成一空片");
  assert.equal(byId.get("call-big")[0].block.is_error, undefined, "原本没 is_error ⇒ 不凭空加");
  assertReassembles(byId.get("call-big"), body, "判据 8 的 call-big");
  // 空片也是合法片：自己满足上界（真实测量），不拉低整块。
  chunks.forEach((chunk, i) => {
    assert.ok(
      chunk.tokens <= 8_000 && chunk.bytes > 0,
      `第 ${i} 片必须满尺（实测 bytes=${chunk.bytes} tokens=${chunk.tokens}）`,
    );
  });
  assert.equal(JSON.stringify(result), snapshot, "canonical 逐字节不变");
});

// ─────────── 判据 9（非阻塞建议）：混入非文本块 ⇒ 仍拒 ───────────

test("判据 9：tool_result 里混入 image / 未知块 ⇒ 整条消息不切，原因 non-text-block", () => {
  const big = bigText(20_000);
  const cases = [
    ["并列一个 image 块", [
      { type: "tool_result", tool_use_id: "c1", content: big },
      { type: "image", source: { data: "zzz" } },
    ]],
    ["tool_result 正文里嵌套 image", [
      { type: "tool_result", tool_use_id: "c1", content: [
        { type: "text", text: big },
        { type: "image", source: { data: "zzz" } },
      ] },
    ]],
    ["并列一个未知块", [
      { type: "tool_result", tool_use_id: "c1", content: big },
      { type: "mystery_block", foo: 1 },
    ]],
  ];
  for (const [label, content] of cases) {
    const message = { role: "user", content };
    let error;
    try {
      chunkFoldPayload([message], { maxChunkTokens: 8_000, oversizedPolicy: "split" });
      assert.fail(`${label} ⇒ 必须明确失败（不能只搬能搬的那块）`);
    } catch (thrown) {
      error = thrown;
    }
    assert.equal(error.code, "fold_chunk_oversized", label);
    assert.equal(error.details.reason, "non-text-block", `${label}：原因必须是 non-text-block`);
  }
});

// ─────────── 判据 10（评审阻塞 3）：多 text block 的坐标与渲染同口径 ───────────

test("判据 10：tool_result 正文是多个 text block ⇒ partRange 拼回的文本 == 摘要器实际看到的正文", async () => {
  const first = "第一段：读到 3 个文件\n第二个文件较大";
  const third = `第三段：${bigText(20_000)}`;
  const result = {
    role: "user",
    content: [{
      type: "tool_result",
      tool_use_id: "call-multi",
      content: [
        { type: "text", text: first },
        { type: "text", text: "" },
        { type: "text", text: third },
      ],
    }],
  };
  const { chunks, oversized } = chunkFoldPayload([result], {
    maxChunkTokens: 6_000,
    oversizedPolicy: "split",
  });
  assert.deepEqual(oversized, []);
  const pieces = toolResultPieces(chunks).get("call-multi");
  assert.ok(pieces.length >= 4, `必须切成多片（实测 ${pieces.length}）`);
  // 口径：非空 text 用 `\n` 连（空 text block 与摘要器侧一致地丢弃）。
  const expected = [first, third].join("\n");
  assertReassembles(pieces, expected, "判据 10");

  // 拿**真实渲染**对账（而不是再算一遍）：摘要器看到的那段正文必须与坐标系同一段。
  /** @type {any[]} */
  const requests = [];
  const summarizer = createProviderSummarizer({
    chat: async (request) => {
      requests.push(request);
      return { content: [{ type: "text", text: "## 行动\n折了\n## 遗留\n无" }] };
    },
  });
  await summarizer({ messages: [result], roundRange: { from: 1, to: 2 } });
  const prompt = String(requests[0].messages[0].content);
  const marker = "[tool_result id=call-multi] ";
  assert.ok(prompt.includes(marker), `渲染必须带上这条结果的 id：${prompt.slice(0, 300)}`);
  assert.equal(
    prompt.slice(prompt.indexOf(marker) + marker.length),
    expected,
    "摘要器看到的正文必须与 partRange 坐标系是**同一段**（阻塞 3：两侧分隔符必须同口径）",
  );
});
