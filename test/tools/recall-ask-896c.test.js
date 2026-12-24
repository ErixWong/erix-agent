// @ts-check
// issue #896 §3-C（PR #969 复审①）：`recall_ask` 工具的可达性与端到端判据。
//
// 核心判据（复审①「断线即不通过」）：**用一条真的经过 orchestrator 的测试**证明 recall_ask 能从
// `createRecallAskTool` 工厂拿得到、且 orchestrator 把 `recallProvider` 端口透传进了工具上下文——
// 假 provider、不联网。其余：端到端只装指定轮区间原文（诱饵轮排除）、evidenceRefs 经 recall_read
// 回账本 found 且逐字、改一个字⇒stale、端口不提供⇒unavailable 且不降级到主 provider。
//
// 既有 15 格（evidence 三态 / maxTokens / 单发 / engine 桶 / uncertain）在
// `test/loop/recall-evidence-896c.test.js` 兜，本文件只补复审①③新增的格子。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import { buildRecallRequest } from "../../src/loop/recall-runner.js";
import { createBuiltinRecallTools } from "../../src/tools/recall.js";
import { RECALL_MAX_EVIDENCE_BYTES, RECALL_MAX_TOKENS, RECALL_SYSTEM_PROMPT, sha256Hex, estimateTokens, prefixWithinBytes } from "../../src/loop/recall-runner.js";
import { MSG_SEQ_CARRIER_BASE } from "../../src/store/message-rows.js";
import { runDirect } from "../helpers/run-direct.js";

/** 区间内两轮的账本原文（一条消息行 + 一条轮载体行，覆盖 recall_read 的两条口径）。 */
const R1_TEXT = "第1轮原文 R1_MARK 折叠前落盘的内容";
const R2_TEXT = "第2轮原文 R2_MARK 也是被折叠的那几轮";
const BAIT_TEXT = "第9轮诱饵 BAIT_MARK 区间外绝不该出现在请求里";

/** 造账本：round 1（消息行）、round 2（轮载体行）、round 9（区间外诱饵）。 */
function makeLedger() {
  /** @type {any[]} */
  const rows = [
    { kind: "message", round: 1, seq: 0, dedupKey: `msg-row:1:0`, messages: [{ role: "user", content: R1_TEXT }] },
    // 轮载体行**不带 seq**（照真实写侧：orchestrator 的轮 record 只有 round/roundKey/dedupKey/ts…，
    // 只有消息行带轮内 seq）。evidence 现在按**行主键** `(round_no, msg_seq)` 寻址（#261127-15）：
    // 消息行取 `row.seq`、轮载体行取 `MSG_SEQ_CARRIER_BASE + 该行 messages 的下标`（两套区间不相交）。
    { kind: "round", round: 2, roundKey: "run-ask:round:2", messages: [{ role: "user", content: R2_TEXT }] },
    { kind: "round", round: 9, roundKey: "run-ask:round:9", messages: [{ role: "assistant", content: BAIT_TEXT }] },
  ];
  return { rows, readLedgerRows: () => rows };
}

/**
 * `makeLedger()` 区间 1–2 的**行身份指针**（照 makeLedger 的行主键写死）：假模型「照指令指」。
 * fix-261201-03：ref 由指针生成 ⇒ 想让格子拿到证据，就得给指针。
 */
function ledgerPointers() {
  return [
    { round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [0, R1_TEXT.length] },
    { round: 2, row_key: "run-ask:round:2", msg_seq: MSG_SEQ_CARRIER_BASE, charRange: [0, R2_TEXT.length] },
  ];
}

/** 假回忆 provider：记调用次数、抓最后一次请求、返回可解析 JSON。
 * 不传 `payload` ⇒ 扮演一个**照指令办事的模型**：从请求正文里读每段的行身份头，逐段回一条指针
 * （fix-261201-03：ref 是指针驱动的，没指针就没 ref；默认行为必须给指针，否则旧格子拿不到证据）。
 * 指针区间收在 2048 字节的回验上限内（照纪律文案办事）。
 */
function makeRecallProvider(payload) {
  /** @type {{calls:number, lastRequest:any}} */
  const state = { calls: 0, lastRequest: null };
  const provider = (/** @type {any} */ request) => {
    state.calls += 1;
    state.lastRequest = request;
    const text = typeof payload === "string"
      ? payload
      : JSON.stringify(payload ?? {
        answer: "RECALL_ANSWER",
        pointers: pointersFromRequest(requestTextOf(request)),
        uncertain: false,
      });
    return Promise.resolve({
      content: [{ type: "text", text }],
      usage: { input_tokens: 9, output_tokens: 3 },
    });
  };
  return { provider, state };
}

/** 取请求的 user 正文文本（假 provider 要像模型一样“读得懂行身份”）。 */
function requestTextOf(/** @type {any} */ request) {
  const block = request?.messages?.[0]?.content?.[0];
  return typeof block?.text === "string" ? block.text : "";
}

/**
 * 从回忆请求正文里把每段的**行身份头**与紧随其后的正文读出来，逐段回一条指针。
 * 区间上界：按 UTF-8 字节裁到 2048 以内（超了引擎会把指针作废）。
 * @param {string} requestText
 */
function pointersFromRequest(requestText) {
  const HEADER = /\[行身份 round_no=(\d+) row_key=(\S+) msg_seq=(-?\d+) 正文长度=(\d+) 字符\]\n/g;
  /** @type {any[]} */
  const pointers = [];
  /** @type {RegExpExecArray|null} */
  let match = HEADER.exec(requestText);
  while (match !== null) {
    const bodyStart = match.index + match[0].length;
    const sepAt = requestText.indexOf("\n\n---\n\n", bodyStart);
    const rawBody = requestText.slice(bodyStart, sepAt === -1 ? requestText.length : sepAt);
    // 段首已标注**正文长度** ⇒ 假模型照它裁（最后一段后面还跟着换行/通知，不照长度裁就会越界）。
    const declared = Number(match[4]);
    const body = rawBody.slice(0, Number.isFinite(declared) ? declared : rawBody.length);
    const { slice } = prefixWithinBytes(body, RECALL_MAX_EVIDENCE_BYTES);
    pointers.push({
      round: Number(match[1]),
      row_key: match[2],
      msg_seq: Number(match[3]),
      charRange: [0, slice.length],
    });
    match = HEADER.exec(requestText);
  }
  return pointers;
}

/**
 * 自定义主 provider（记请求、不耗尽）：第 1 次发 recall_ask 的 tool_use，之后发 end_turn 正文。
 * 引擎会对纯文本 end_turn 发「请继续完成任务」的 nudge、多跑几轮才以 no_tool 收尾，故不用有限脚本。
 * @param {{name?: string, question?: string, fromRound?: number, toRound?: number}} toolUseInput
 */
function makeModelProvider(toolUseInput) {
  /** @type {any[]} */
  const requests = [];
  const state = { calls: 0, requests };
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(/** @type {any} */ request) {
      state.calls += 1;
      requests.push(request);
      const content = state.calls === 1
        ? [{ type: "tool_use", id: "tu1", name: toolUseInput.name ?? "recall_ask", input: toolUseInput }]
        : [{ type: "text", text: "收尾" + state.calls }];
      return { content, stopReason: state.calls === 1 ? "tool_use" : "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
    },
  };
  return { provider, state };
}

// ─── 格 1（工厂）：recall_ask 从工厂拿得到、定义形状对 ─────────────────────────
test("#896A-1 createRecallAskTool 可拿到；定义 name=recall_ask、required=question/fromRound/toRound", () => {
  assert.equal(typeof createRecallAskTool, "function");
  const { definitions } = createRecallAskTool({ readLedgerRows: () => [] });
  assert.equal(definitions.length, 1);
  const tool = definitions[0];
  assert.equal(tool.name, "recall_ask");
  assert.deepEqual(tool.inputSchema.required, ["question", "fromRound", "toRound"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.throws(() => createRecallAskTool({}), TypeError, "缺 readLedgerRows ⇒ TypeError");
});

// ─── 格 2（可达性·经过 orchestrator）：recall_ask 能在工具上下文拿到 recallProvider ──
test("#896A-2 可达性：真经 orchestrator，recall_ask 从工具上下文拿到 recallProvider（假 provider，不联网）", async () => {
  const { readLedgerRows } = makeLedger();
  const evidenceSink = [];
  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({
    readLedgerRows,
    recordEvidence: (/** @type {any} */ e) => evidenceSink.push(e),
  });
  // fix-261201-03：ref 由指针生成 ⇒ 这里给两行的行身份指针，才拿得到「每行一片证据」。
  const recall = makeRecallProvider({ answer: "RECALL_ANSWER", pointers: ledgerPointers(), uncertain: false });
  const main = makeModelProvider({ name: "recall_ask", question: "折叠里写过什么", fromRound: 1, toRound: 2 });

  /** @type {string[]} */
  const toolResults = [];
  const executeTool = async (/** @type {any} */ opts) => {
    if (opts.name === "recall_ask") {
      // 把引擎给的整包（含 context）转给工厂的 executeTool——context.recallProvider 由 orchestrator 注入。
      // 本格测旧 pointers 单发路径（断言 parsed.pointers 旧信封），且 orchestrator 不注入 recallProtocol ⇒ 测试侧显式 opt-in。
      const out = await recallAskExecute({ ...opts, context: { ...opts.context, recallProtocol: "pointers" } });
      toolResults.push(out);
      return out;
    }
    return "ok";
  };

  await runDirect({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: recall.provider } },
    initialUserMessage: "开始",
    maxRounds: 8,
    // #229 退役了 `config.run.maxTokenContinuations`：这一格的 provider 只发 tool_use / end_turn，
    // 一次也不截断 ⇒ 那个入参从来是饰物，随叶子一起摘掉。
  });

  // 端口被 recall_ask 真调用了一次 ⇒ orchestrator 把 recallProvider 送进了工具上下文（断线即不通过）。
  assert.equal(recall.state.calls, 1, "recall_ask 必须经 orchestrator 注入的端口真调了一次回忆 provider");
  assert.equal(toolResults.length, 1, "recall_ask 必须被真执行了一次");
  const parsed = JSON.parse(toolResults[0]);
  assert.equal(parsed.status, "found");
  assert.equal(parsed.answer, "RECALL_ANSWER");
  assert.equal(parsed.uncertain, false);
  assert.ok(Array.isArray(parsed.evidenceRefs) && parsed.evidenceRefs.length === 2, "区间内两轮各一片证据");
  assert.equal(evidenceSink.length, 2, "每片经 recordEvidence 落 record.recallEvidence");
  // 请求里只含区间内原文（诱饵轮 9 不出现）。
  const sent = JSON.stringify(recall.state.lastRequest);
  assert.ok(sent.includes("R1_MARK") && sent.includes("R2_MARK"), "区间内两轮原文必须在请求里");
  assert.ok(!sent.includes("BAIT_MARK"), "区间外诱饵轮（round 9）不许出现在请求里");
  // maxTokens 硬顶 / temperature:0（单发纪律）也随请求下去。
  assert.equal(recall.state.lastRequest.maxTokens, 1024);
  assert.equal(recall.state.lastRequest.temperature, 0);
});

// ─── 格 3（不降级）：端口不提供 ⇒ unavailable，且一条 provider 都不调（含主 provider 不降级）──
test("#896A-3 端口不提供 ⇒ unavailable；不降级到主 provider（经 orchestrator）", async () => {
  const { readLedgerRows } = makeLedger();
  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({ readLedgerRows });
  const main = makeModelProvider({ name: "recall_ask", question: "q", fromRound: 1, toRound: 2 });
  /** @type {string[]} */
  const toolResults = [];
  const executeTool = async (/** @type {any} */ opts) => {
    if (opts.name === "recall_ask") {
      const out = await recallAskExecute(opts);
      toolResults.push(out);
      return out;
    }
    return "ok";
  };
  // 关键：capabilities 里**不给** ports.recallProvider。
  await runDirect({
    provider: main.provider,
    tools: definitions,
    executeTool,
    initialUserMessage: "开始",
    maxRounds: 8,
    // #229 退役了 `config.run.maxTokenContinuations`：同上，脚本不截断，该入参从来是饰物。
  });
  const parsed = JSON.parse(toolResults[0]);
  assert.equal(parsed.status, "unavailable", "端口缺失 ⇒ unavailable");
  assert.ok(/不可用|未提供/.test(parsed.reason ?? ""), "话术含「不可用/未提供」");
  // 不降级：recall_ask 没拿主 provider 凑数——主 provider 的所有请求里都没有回忆请求（系统提示「回忆检索器」）。
  assert.ok(!main.state.requests.some((/** @type {any} */ r) => JSON.stringify(r).includes("回忆检索器")),
    "recall_ask 不许把回忆请求发给主 provider（不降级）");
});

// ─── 格 4（e2e 单元）：请求只含指定轮区间原文，诱饵轮排除 ─────────────────────
test("#896A-4 e2e：recall_ask 请求里只有指定轮区间的原文（区间外诱饵不出现）", async () => {
  const { readLedgerRows } = makeLedger();
  const recall = makeRecallProvider();
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "REAL_Q", fromRound: 1, toRound: 2 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.equal(out.status, "found");
  const sent = JSON.stringify(recall.state.lastRequest);
  assert.ok(sent.includes("REAL_Q") && sent.includes("R1_MARK") && sent.includes("R2_MARK"));
  assert.ok(!sent.includes("BAIT_MARK"), "只装 [1,2]，round 9 诱饵不出现");
});

// ─── 格 5（e2e 回账本）：evidenceRefs 拿去 recall_read ⇒ found 且逐字等于账本原文 ──
test("#896A-5 e2e：recall_ask 的 evidenceRefs 经 recall_read({evidenceRef}) ⇒ found 且逐字等于账本原文", async () => {
  const { rows, readLedgerRows } = makeLedger();
  const recall = makeRecallProvider();
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 2 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.equal(out.evidenceRefs.length, 2);
  const { executeTool: readTool } = createBuiltinRecallTools({ readLedgerRows });
  const expectByRound = { 1: R1_TEXT, 2: R2_TEXT };
  for (const ref of out.evidenceRefs) {
    const back = JSON.parse(await readTool({ name: "recall_read", input: { evidenceRef: ref } }));
    assert.equal(back.status, "found", `ref round_no=${ref.round_no} 必须回账本 found`);
    assert.equal(back.text, expectByRound[ref.round_no], "回验文本必须逐字等于账本原文");
    assert.ok(rows.some((/** @type {any} */ r) => JSON.stringify(r.messages).includes(back.text)), "回验文本必须能在账本里找到");
  }
});

// ─── 格 6（回账本改字⇒stale）：账本原文改了 ⇒ 同一 evidenceRef ⇒ stale ──────
test("#896A-6 把账本原文改一个字 ⇒ 同一 evidenceRef ⇒ stale（绝不回一份差不多的）", async () => {
  const { rows, readLedgerRows } = makeLedger();
  const recall = makeRecallProvider();
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 2 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  const refOld = out.evidenceRefs.find((/** @type {any} */ r) => r.round_no === 1);
  assert.ok(refOld, "应有 round 1 的 ref");
  // 账本改一个字（等长替换：原文→原纹）。行主键下这条消息的**地址一字未动**（还是第 1 轮位置 0 那条），
  // 但它当初记录的**切片 sha256 是旧正文**的 ⇒ 重算不一致 ⇒ stale（影子对不上原文）。
  const NEW = R1_TEXT.replace("原文", "原纹");
  rows[0].messages[0].content = NEW;
  const ref = refOld; // ref 逐字不动：不许为了「仍然 stale」去改它
  const { executeTool: readTool } = createBuiltinRecallTools({ readLedgerRows });
  const back = JSON.parse(await readTool({ name: "recall_read", input: { evidenceRef: ref } }));
  assert.equal(back.status, "stale");
  assert.notEqual(back.actualSha, ref.sha256, "改字后 sha 必须对不上");
});

// ─── 格 7（invalid）：question 空 / 轮区间非法 ⇒ invalid（不调 provider）──────────
test("#896A-7 invalid：question 空 / fromRound>toRound / 非正整数 ⇒ invalid（不调 provider）", async () => {
  const { readLedgerRows } = makeLedger();
  let calls = 0;
  const provider = () => { calls += 1; return Promise.resolve({ content: [{ type: "text", text: "{}" }] }); };
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const emptyQ = JSON.parse(await executeTool({ name: "recall_ask", input: { question: "", fromRound: 1, toRound: 2 }, context: { recallProvider: provider } }));
  assert.equal(emptyQ.status, "invalid");
  const reversed = JSON.parse(await executeTool({ name: "recall_ask", input: { question: "q", fromRound: 5, toRound: 2 }, context: { recallProvider: provider } }));
  assert.equal(reversed.status, "invalid");
  const nonInt = JSON.parse(await executeTool({ name: "recall_ask", input: { question: "q", fromRound: 0, toRound: 2 }, context: { recallProvider: provider } }));
  assert.equal(nonInt.status, "invalid");
  assert.equal(calls, 0, "invalid 输入一条 provider 都不调");
});

// ─── 格 8（单一真相）：验证侧 2 KiB 常量与生成侧同值 ─────────────────────────
test("#896A-8 验证侧 2 KiB 上限与 recall-runner 生成侧同值（单一真相 2048）", () => {
  assert.equal(RECALL_MAX_EVIDENCE_BYTES, 2048);
});

// ─── 格 9 / 10（PR #969 合并后终验的真缺陷）：轮内**位置**漂移不许误报 stale ──────
// 缺陷：evidence 曾用 `(round, messageIndex)` 寻址，而那个下标是「消息行在前、轮载体行在后」当场
// 数出来的 ⇒ 同一轮再落一条消息行（resume 补工具结果、普通工具结果入账）或把消息行折进轮载体，
// 都会把载体行里那条消息的**轮内下标**挪位，而它的文本一个字都没变 ⇒ 重算 sha256 对不上 ⇒ 假 stale。
// 修法（#261127-15）：evidence 改**行主键** `(round_no, msg_seq)`——消息行取行上 `seq`、轮载体行取
// `MSG_SEQ_CARRIER_BASE + 该行自己的 messages 下标`；两者都是行上的不可变位置，位置怎么漂地址都不变。
// （上一版的内容寻址 (round, textSha256, occurrence) 整块删除：它的唯一理由是「折行后位置会变」。）
const CARRIER_TEXT = "载体里的引擎控制正文 CARRIER_MARK";
const TOOL_RESULT_TEXT = "同轮后补的工具结果 TOOLRESULT_MARK 这条比载体那条长，好让切片不越界";
const ABSORBED_TEXT = "被折进轮载体的那条消息行 ABSORB_MARK 也比载体那条长，好让切片不越界";

/**
 * 造一份「轮 1 有一条轮载体行 + 一条消息行」的账本：轮内口径把消息行排在载体行**前面**。
 * 载体行**不带 seq**（照真实写侧：只有消息行带轮内 seq，轮 record 没 seq）。
 */
function makeDriftLedger() {
  /** @type {any[]} */
  const rows = [
    { kind: "round", round: 1, roundKey: "run-ask:round:1", messages: [{ role: "assistant", content: CARRIER_TEXT }] },
    { kind: "message", round: 1, seq: 0, dedupKey: `msg-row:1:0`, messages: [{ role: "user", content: R1_TEXT }] },
  ];
  return { rows, readLedgerRows: () => rows };
}

/** 对 round 1 发一次 recall_ask，取回**载体那条**的 evidenceRef（按 sha256 认领，不靠位置下标）。 */
async function carrierRefFor(readLedgerRows) {
  const recall = makeRecallProvider();
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 1 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  const carrierSha = sha256Hex(CARRIER_TEXT);
  const ref = out.evidenceRefs.find((/** @type {any} */ r) => r.sha256 === carrierSha);
  assert.ok(ref, `recall_ask 必须交出载体那条的 ref（实有 ${JSON.stringify(out.evidenceRefs)}）`);
  return ref;
}

test("#896D-1 同轮再落一条消息行（轮内下标漂移、文本未变）⇒ 同一 evidenceRef 仍 found（不许假 stale）", async () => {
  const { rows, readLedgerRows } = makeDriftLedger();
  const ref = await carrierRefFor(readLedgerRows);

  // resume 往**同一轮**追加一条工具结果消息行：账本只追加、既有行的文本一字未动，
  // 但轮内位置口径下载体那条从下标 1 被顶到下标 2（copilot 指的就是这一步）。
  rows.push({ kind: "message", round: 1, seq: 2, dedupKey: `msg-row:1:2`, messages: [{ role: "user", content: TOOL_RESULT_TEXT }] });

  const { executeTool: readTool } = createBuiltinRecallTools({ readLedgerRows });
  const back = JSON.parse(await readTool({ name: "recall_read", input: { evidenceRef: ref } }));
  assert.equal(back.status, "found", `文本未变、只是位置挪了 ⇒ 必须仍 found（实得 ${back.status}：${back.reason ?? ""}）`);
  assert.equal(back.text, CARRIER_TEXT, "回验文本必须逐字等于那条没变过的载体正文");
});

test("#896D-2 消息行被折进轮载体（载体留在原行位、文本未变）⇒ 同一 evidenceRef 仍 found", async () => {
  const { rows, readLedgerRows } = makeDriftLedger();
  const ref = await carrierRefFor(readLedgerRows);

  // `foldMessageRows` 的读侧效果：同轮消息行被**吸收**（不再单独出现在 `store.load()` 里），
  // 正文接到轮载体行尾部（载体行留在原来的行位上）⇒ 载体那条的轮内位置下标又变了，文本照旧没变。
  const absorbed = rows.filter((/** @type {any} */ r) => r.kind === "message");
  const carrier = rows.find((/** @type {any} */ r) => r.kind === "round");
  const foldedRows = [{
    ...carrier,
    messages: [...carrier.messages, ...absorbed.map((/** @type {any} */ r) => ({ role: "user", content: ABSORBED_TEXT }))],
  }];
  const { executeTool: readTool } = createBuiltinRecallTools({ readLedgerRows: () => foldedRows });
  const back = JSON.parse(await readTool({ name: "recall_read", input: { evidenceRef: ref } }));
  assert.equal(back.status, "found", `折进来一条也不会让载体正文变 ⇒ 必须仍 found（实得 ${back.status}：${back.reason ?? ""}）`);
  assert.equal(back.text, CARRIER_TEXT);
});

// ─── 格 11（PR #973 拒 PR #973 的根因）：真实形状账本（轮载体行**无** seq）⇒ found ─────
// 上一版按 `rowSeq` 寻址：轮 record 不带 seq（只有消息行带、且是每轮计数器），而 store.load() 又把
// 消息行折进轮载体 ⇒ 载体行上的 rowSeq 恒 null ⇒ 真实路径上必 invalid、功能整体不可用。本格钉死这一点。
test("#896D-7 真实形状账本（轮载体行**无** seq）⇒ recall_ask 交出的每个 evidenceRef 回账本都 found", async () => {
  const carrierRow = {
    kind: "round", round: 4, roundKey: "run-ask:round:4",
    messages: [
      { role: "assistant", content: CARRIER_TEXT },
      { role: "user", content: TOOL_RESULT_TEXT },
    ],
  };
  assert.ok(!("seq" in carrierRow), "夹具必须是真实形状：轮载体行没有 seq");
  const readLedgerRows = () => [carrierRow];
  const recall = makeRecallProvider();
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 4, toRound: 4 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.equal(out.status, "found");
  assert.equal(out.evidenceRefs.length, 2, "两条正文各出一个 evidenceRef");
  const expectedBySha = {
    [sha256Hex(CARRIER_TEXT)]: CARRIER_TEXT,
    [sha256Hex(TOOL_RESULT_TEXT)]: TOOL_RESULT_TEXT,
  };
  // 载体行下标 → 该条正文：下面据此核对 msg_seq 真的是 `MSG_SEQ_CARRIER_BASE + 下标`。
  const expectedByIndex = new Map([[sha256Hex(CARRIER_TEXT), 0], [sha256Hex(TOOL_RESULT_TEXT), 1]]);
  const { executeTool: readTool } = createBuiltinRecallTools({ readLedgerRows });
  for (const ref of out.evidenceRefs) {
    assert.equal(ref.round_no, 4, "行主键下 round_no 定位必需");
    assert.ok(!("rowSeq" in ref), "新 ref 不再带 rowSeq");
    assert.ok(!("messageIndex" in ref), "新 ref 不再带 messageIndex");
    assert.ok(!("textSha256" in ref) && !("occurrence" in ref), "内容寻址那两键已整块删除");
    // 载体行**无 seq** ⇒ msg_seq 必须是 `MSG_SEQ_CARRIER_BASE + 该消息在载体行 messages 里的下标`，
    // 两条正文各占一个位置（这钉住「载体行按下标、消息行按 seq」两套命名空间在同轮里不串）。
    assert.ok(ref.msg_seq >= MSG_SEQ_CARRIER_BASE && ref.msg_seq < MSG_SEQ_CARRIER_BASE + carrierRow.messages.length,
      `载体行 msg_seq 必须落在载体命名空间里（实得 ${ref.msg_seq}）`);
    assert.equal(ref.msg_seq, MSG_SEQ_CARRIER_BASE + expectedByIndex.get(ref.sha256),
      "msg_seq 必须逐字对回该消息在载体行 messages 里的下标");
    const back = JSON.parse(await readTool({ name: "recall_read", input: { evidenceRef: ref } }));
    assert.equal(back.status, "found", `真形状账本的 ref 必须 found（实得 ${back.status}：${back.reason ?? ""}）`);
    assert.equal(back.text, expectedBySha[ref.sha256], "回验文本必须逐字等于账本原文");
  }
});

// ═══ #261127-13：返回形状改造（真机评测：答案拿到了、模型不采纳——56 条指纹淹没答案）═══════
// 判据：① refs 收窄到与 pointers 按 round 重叠的那些；② 落账不受影响（recordEvidence 收全部）；
// ③ 无 pointers 取前 3；④ 上限 5；⑤ nextStep 两态钉字面且非命令式；⑥ 键顺序 answer 在 evidenceRefs 之前。

/** 造 `count` 轮账本：每轮一条消息行 ⇒ 切片数 = count（文本按轮可辨认）。 */
function makeWideLedger(count) {
  /** @type {any[]} */
  const rows = [];
  for (let r = 1; r <= count; r += 1) {
    rows.push({ kind: "message", round: r, seq: 0, dedupKey: `msg-row:r:0`, messages: [{ role: "user", content: `轮${r}原文 WIDE_${r}_MARK` }] });
  }
  return { rows, readLedgerRows: () => rows };
}

/**
 * 造 pointers：每个给定轮一条，指向那一轮的消息行（行主键与 `makeWideLedger` 一致：
 * `row_key = "msg-row:r:0"`（20 行共用同一个字面量）、`msg_seq = 0`）。
 * fix-261201-03：旧形状 `{round, messageIndex, charRange}` 定不到行 ⇒ 一律作废，这里改给行身份三元组。
 */
function pointersFor(rounds) {
  return rounds.map((round) => ({ round, row_key: "msg-row:r:0", msg_seq: 0, charRange: [0, 4] }));
}

// ─── 格 12（refs 收窄 + 落账不受影响）：20 片、pointers 指 2 片 ───────────────────
// fix-261201-03（copilot 复审 PR #1024 阻塞①）：旧版"20 行各预生成一条 ref ⇒ evidenceCount=20、落账 20"
// 已不成立——ref 只由指针生成 ⇒ 20 行里只有被指过的 2 行有 ref。本格判据不变：给模型的面不被撑大，
// 而落账拿到的是 ≤5 上限前的全部生成量。数字跟着新契约走（判据本身一格没删）。
test("#261127-13-1 refs 只来自指针：20 行切片、pointers 指其中 2 行 ⇒ 返回只 2 条、evidenceCount=2；recordEvidence 收到全部 2 条", async () => {
  const { readLedgerRows } = makeWideLedger(20);
  /** @type {any[]} */
  const sink = [];
  const recall = makeRecallProvider({ answer: "WIDE_ANSWER", pointers: pointersFor([3, 7]), uncertain: false });
  const { executeTool } = createRecallAskTool({ readLedgerRows, recordEvidence: (/** @type {any} */ e) => sink.push(e) });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 20 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.equal(out.status, "found");
  assert.equal(out.evidenceRefs.length, 2, "pointers 只指 2 行 ⇒ 只有那两行有 ref（不再把 20 行全倒给模型）");
  assert.deepEqual([...out.evidenceRefs.map((/** @type {any} */ r) => r.round_no)].sort((a, b) => a - b), [3, 7],
    "留下的必须是 pointers 指过的那两行");
  assert.equal(out.evidenceCount, 2, "evidenceCount = 本次生成的 ref 总数（指针驱动 ⇒ 与指针同量，不再是行数）");
  assert.equal(sink.length, 2, "落账拿到的是 ≤5 上限前的全部生成 ref（一条不少）");
});

// 旧版无 pointers 时"取前 3 条"充数；fix-261201-03 后那些 ref 与答案无关（不是指针指的那段），
// 不再生成——本格改钉这个新口径（判据没删，只是跟着契约换了方向）。
test("#261127-13-2 无 pointers ⇒ 返回 0 条（不取前 3 充数）、evidenceCount=0、answerUnbacked=true", async () => {
  const { readLedgerRows } = makeWideLedger(20);
  const recall = makeRecallProvider({ answer: "WIDE_ANSWER", pointers: [], uncertain: false });
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 20 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.equal(out.evidenceRefs.length, 0, "无 pointers ⇒ 没有任何一段被指过 ⇒ 不生成 ref（不用无关切片充数）");
  assert.equal(out.evidenceCount, 0, "总数同步为 0");
  assert.equal(out.answerUnbacked, true, "没指针 ⇒ 账本上核不动（引擎说得出）");
  assert.deepEqual(out.pointerRejections, [], "没指针也就没有作废的指针");
});
// ─── 格 14（上限 5）：pointers 命中 8 片 ⇒ 返回 ≤5 ──────────────────────────
test("#261127-13-3 上限：pointers 命中 8 行 ⇒ 返回 ≤5 条（实为 5），evidenceCount 仍 8（fix-261201-03：总数 = 生成量）", async () => {
  const { readLedgerRows } = makeWideLedger(20);
  const recall = makeRecallProvider({ answer: "WIDE_ANSWER", pointers: pointersFor([1, 2, 3, 4, 5, 6, 7, 8]), uncertain: false });
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 20 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.ok(out.evidenceRefs.length <= 5, `上限 5 条（实得 ${out.evidenceRefs.length}）`);
  assert.equal(out.evidenceRefs.length, 5, "命中 8 行 ⇒ 截到 5 条");
  assert.equal(out.evidenceCount, 8, "被指过的 8 行都生了 ref ⇒ 总数由 evidenceCount 告知");
});

// ─── 格 15（nextStep 两态）：钉字面、互不相同、非命令式 ────────────────────
const NEXT_CALM = "uncertain=false 是模型自评（引擎不校验答案内容）；可核对的入口："
  + "recall_read({evidenceRef}) 逐字回账本、recall_read({pattern}) 在账本上检索。";
const NEXT_ASK = "uncertain=true 是模型自评（引擎不校验答案内容）；可核对的入口："
  + "recall_read({pattern}) 在账本上检索、recall_read({evidenceRef}) 逐字回账本。";

/** 「事实陈述」的守卫：既不许命令，也不许替模型背书（引擎不校验答案内容）。 */
function isNonDirective(text) {
  return !/你(必须|务必|不许|禁止|应该|应当)/.test(text)
    && !/直接用它|这就是事实|放心使用|需要.*时用/.test(text);
}

test("#261127-13-4 nextStep 两态：uncertain false/true 各钉一句字面，互不相同且都不是命令式", async () => {
  const { readLedgerRows } = makeWideLedger(3);
  const ask = async (/** @type {boolean} */ uncertain) => {
    const recall = makeRecallProvider({ answer: "A", pointers: [], uncertain });
    const { executeTool } = createRecallAskTool({ readLedgerRows });
    return JSON.parse(await executeTool({
      name: "recall_ask",
      input: { question: "q", fromRound: 1, toRound: 3 },
      // issue #1205：本格的 NEXT_CALM / NEXT_ASK 两句字面是「**有** `recall_read`」面的变体 ⇒ context 需带 recallTools。
      context: { recallProvider: recall.provider, recallProtocol: "pointers", recallTools: ["recall_read"] },
    }));
  };
  const calm = await ask(false);
  const un = await ask(true);
  assert.equal(calm.nextStep, NEXT_CALM, "uncertain:false ⇒ 那句「到此为止」必须逐字对得上");
  assert.equal(un.nextStep, NEXT_ASK, "uncertain:true ⇒ 那句「还能怎么核」必须逐字对得上");
  assert.notEqual(calm.nextStep, un.nextStep, "两态必须互不相同");
  for (const s of [calm.nextStep, un.nextStep]) {
    // 事实陈述 ≠ 命令 ≠ 背书：引擎不校验答案内容，`uncertain` 只是模型自评（copilot 复审点出来的）。
    assert.ok(isNonDirective(s), `nextStep 只许陈述事实：${s}`);
  }
  // 守卫本身要能咬住——否则上面那条断言是空的（用一个已知违规的串自证）。
  assert.ok(!isNonDirective("直接用它就好。"), "守卫必须能咬住「替模型背书」");
  assert.ok(!isNonDirective("需要逐字核对时用 recall_read。"), "守卫必须能咬住「指令式措辞」");
});

// —— 格 15-反（issue #1205）：同一调用**不给** recallTools（或只给 ["recall_ask"]）⇒ nextStep 一个字也不提 recall_read ——
// 变异自检：把 recall-ask.js 里 `recallReadAvailable` 的判定写反（缺省当可用）⇒ 下面 `includes` 断言全红。
test("#1205 nextStep 无 recall_read 面 ⇒ 一个字也不提它，且仍满足 isNonDirective", async () => {
  const { readLedgerRows } = makeWideLedger(3);
  const askNoRead = async (/** @type {boolean} */ uncertain, /** @type {any} */ recallTools) => {
    const recall = makeRecallProvider({ answer: "A", pointers: [], uncertain });
    const { executeTool } = createRecallAskTool({ readLedgerRows });
    return JSON.parse(await executeTool({
      name: "recall_ask",
      input: { question: "q", fromRound: 1, toRound: 3 },
      context: {
        recallProvider: recall.provider,
        recallProtocol: "pointers",
        ...(recallTools === undefined ? {} : { recallTools }),
      },
    }));
  };
  for (const tools of [undefined, ["recall_ask"]]) {
    for (const uncertain of [false, true]) {
      const out = await askNoRead(uncertain, tools);
      assert.ok(!String(out.nextStep).includes("recall_read"),
        `无 recall_read 面（recallTools=${JSON.stringify(tools)}, uncertain=${uncertain}）nextStep 不得提 recall_read：${out.nextStep}`);
      assert.ok(isNonDirective(out.nextStep), `无 recall_read 变体仍须是事实陈述：${out.nextStep}`);
    }
  }
});

// ─── 格 17（#261127-16 防幻觉）：answerUnbacked 是引擎算的，不是模型自评 ──────
// 真机评测场景 4：模型答对了却一条指针都没给 ⇒「影子当事实」。引擎读不懂答案对不对，
// 但它算得动「这条答案在账本上有没有落脚点」——指针与切片的交集为空就是没有。
const ASK = async (/** @type {any} */ { readLedgerRows, pointers, uncertain }) => {
  const recall = makeRecallProvider({ answer: "A", pointers, uncertain });
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  return JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 20 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
};

test("#261127-16-1 指针为空 ⇒ answerUnbacked=true（哪怕模型自报 uncertain=false）", async () => {
  const { readLedgerRows } = makeWideLedger(20);
  const out = await ASK({ readLedgerRows, pointers: [], uncertain: false });
  assert.equal(out.answerUnbacked, true, "一条指针都没有 ⇒ 账本上核不动，引擎必须说出来");
  assert.equal(out.uncertain, false, "模型自评原样透传：引擎不改写模型说的把握");
});

test("#261127-16-2 指针指了轮、那些轮不在切片区（幻觉轮号）⇒ answerUnbacked=true", async () => {
  // 切片区是 1..20，指针指 99 —— 模型编了一个不存在的轮号
  const { readLedgerRows } = makeWideLedger(20);
  const out = await ASK({ readLedgerRows, pointers: pointersFor([99]), uncertain: false });
  assert.equal(out.answerUnbacked, true, "指针指的轮不在台账切片里 ⇒ 没有落脚点");
  assert.equal(out.evidenceRefs.length, 0, "与 pointers 无交集 ⇒ 返回 0 条（不退回「前 3 条」充数）");
});

test("#261127-16-3 指针命中切片区 ⇒ answerUnbacked=false，且 refs 就是那几片", async () => {
  const { readLedgerRows } = makeWideLedger(20);
  const out = await ASK({ readLedgerRows, pointers: pointersFor([3, 7]), uncertain: true });
  assert.equal(out.answerUnbacked, false, "指针指到的轮真在台账里 ⇒ 有落脚点");
  // 单向判据：false 不等于「答案被支撑」，只等于「有轮号交集」——工具描述必须这么说，否则 `false`
  // 会被读成「已核实」（copilot 复审点出来的）。
  const desc = createRecallAskTool({ readLedgerRows }).definitions[0].description;
  // fix-261201-03：口径从「轮号交集」换成「至少一个指针按区间切出了可回验切片」——单向性必须照写。
  // issue #1162：描述瘦身之后，模型可见面只留「found / answerUnbacked:false 不等于已核实」这句；
  // 被挪走的三口径（反过来不成立 / 不证明内容被支持 / ref 按指针区间生成）逐字落在契约文档里。
  // 判据一条不删：描述必须说单向性，三口径必须在 EN + CN 契约文档里（同一处、语义一致）。
  assert.match(desc, /不等于答案已被核实|不等于答案已经核实/, "描述必须写明 false / found 不是「已核实」");
  assert.doesNotMatch(desc, /pointerRejections|2048/,
    "#1162：实现细节（pointerRejections / 2048 字节上限）不得再写回模型可见的 description");
  const docEn = readFileSync(new URL("../../docs/host-consumer-contract.md", import.meta.url), "utf8");
  const docCn = readFileSync(new URL("../../docs/host-consumer-contract_cn.md", import.meta.url), "utf8");
  assert.match(docEn, /the converse does not hold/u, "EN 契约必须写明 false 只是「有可回验切片」，不是「已核实」");
  assert.match(docCn, /反过来不成立/u, "CN 契约必须写明 false 只是「有可回验切片」，不是「已核实」");
  assert.match(docEn, /does \*\*not\*\* prove the answer content is supported/u, "EN 契约必须写明 false 不证明内容被支持");
  assert.match(docCn, /不证明答案内容被那段原文支持/u, "CN 契约必须写明 false 不证明内容被支持");
  assert.match(docEn, /slices each pointer's `charRange` out of the/u, "EN 契约必须写明 ref 是按指针区间生成的");
  assert.match(docCn, /拿\*\*每个指针的 `charRange`\*\*.*在\*\*账本原文\*\*上切一段/u, "CN 契约必须写明 ref 是按指针区间生成的");
  // 地址口径是行主键（#261127-15）：`round` 已不在 ref 上，改看 `round_no`。
  assert.deepEqual(out.evidenceRefs.map((/** @type {any} */ r) => r.round_no), [3, 7]);
  assert.equal(out.uncertain, true, "自评仍原样透传（与 answerUnbacked 相互独立）");
});

// ─── 格 16（键顺序）：answer 在 evidenceRefs 之前 ─────────────────────────
test("#261127-13-5 键顺序：JSON.stringify 里「answer」出现在「evidenceRefs」之前（status 后第一眼就是答案）", async () => {
  const { readLedgerRows } = makeWideLedger(20);
  const recall = makeRecallProvider({ answer: "FIRST_KEY_ANSWER", pointers: [], uncertain: false });
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const raw = await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 20 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  });
  assert.ok(raw.includes('"answer"') && raw.includes('"evidenceRefs"'), "两个键都必须在返回里");
  assert.ok(raw.indexOf('"answer"') < raw.indexOf('"evidenceRefs"'),
    `键顺序就是模型读到的顺序：answer 必须在 evidenceRefs 之前（实得 ${raw.slice(0, 80)}…）`);
  assert.ok(raw.startsWith('{"status":"found","answer":"FIRST_KEY_ANSWER"'), "status 之后第一眼就是 answer");
  assert.ok(raw.indexOf('"evidenceRefs"') > raw.indexOf('"pointers"'), "refs 沉到指针之后");
});

// ─── 格 17（found 新形状全家福）：七键齐备、旧状态面不动 ────────────────────
test("#261127-13-6 found 形状：status/answer/answerUnbacked/nextStep/uncertain/pointers/evidenceRefs/evidenceCount 齐备；invalid/unavailable 面不变", async () => {
  const { readLedgerRows } = makeWideLedger(4);
  const recall = makeRecallProvider({ answer: "SHAPE", pointers: pointersFor([2]), uncertain: false });
  const { executeTool } = createRecallAskTool({ readLedgerRows });
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 4 },
    context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.deepEqual(Object.keys(out),
    ["status", "answer", "answerUnbacked", "nextStep", "uncertain", "pointers", "evidenceRefs", "evidenceCount",
      // fix-261201-03：新增 pointerRejections（作废指针逐项带原因），排在沉底位置、不挤答案。
      "pointerRejections"],
    "found 的键必须按这个顺序齐备（answerUnbacked 紧贴 answer 之后）");
  assert.equal(out.pointers.length, 1, "pointers 原样透传（不被收窄）");
  // 旧状态面（invalid）一字不变：不带 nextStep / evidenceCount。
  const bad = JSON.parse(await executeTool({
    name: "recall_ask", input: { question: "", fromRound: 1, toRound: 2 }, context: { recallProvider: recall.provider, recallProtocol: "pointers" },
  }));
  assert.equal(bad.status, "invalid");
  assert.ok(!("nextStep" in bad) && !("evidenceCount" in bad), "invalid 面保持旧形状不变");
});

// ═══ fix-261201-03（copilot 复审 PR #1024 阻塞①②）：ref 由**指针区间**生成 ═══════════
// 旧行为：`buildRecallRequest` 按行预生成前 2 KiB 的 ref，而模型的指针不受那个区间约束
// ⇒ 指针可以指到 2 KiB 之后的事实，`recall_read({evidenceRef})` 验的却是无关前缀
// ⇒ 「指针所指的内容根本没被核验」。下面的判据 1–5 逐条钉住新契约。

/** 一行 5 KiB 的正文（ASCII ⇒ 字符数 == 字节数，charRange 口径不含糊），事实埋在 3000 之后。 */
const FACT_5K = "SECRET_FACT_XYZ_win";
const BODY_5K = "a".repeat(3000) + FACT_5K + "b".repeat(2000);

function ledgerWithRows(rows) {
  return { rows, readLedgerRows: () => rows };
}

/** 直接驱动 recall_ask：返回解析后的输出 + 捕获的请求正文。 */
async function runAsk({ rows, input, providerPayload, context = {} }) {
  const { executeTool } = createRecallAskTool({ readLedgerRows: () => rows });
  const seen = [];
  const recallProvider = (/** @type {any} */ request) => {
    seen.push(request);
    return Promise.resolve({
      content: [{ type: "text", text: JSON.stringify(providerPayload ?? { answer: "A", pointers: [], uncertain: false }) }],
      usage: {},
    });
  };
  const out = JSON.parse(await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 1, toRound: 2, ...input },
    // 本文件整片都是旧 pointers 单发路径的测试（假 provider 回单发 {answer,pointers}）⇒ 显式 opt-in。
    context: { recallProvider, recallProtocol: "pointers", ...context },
  }));
  const text = String(seen[0]?.messages?.[0]?.content?.[0]?.text ?? "");
  return { out, text, seen };
}

test("fix-261201-03-判据1 指针可回验：5 KiB 行、指针指 3000–3019 ⇒ ref 的区间/ sha / 回验文本都是那一小段", async () => {
  const { rows } = ledgerWithRows([
    { kind: "message", round: 1, seq: 0, dedupKey: "msg-row:5k:0", messages: [{ role: "user", content: BODY_5K }] },
  ]);
  const { out, text } = await runAsk({
    rows,
    input: { fromRound: 1, toRound: 1 },
    providerPayload: {
      answer: "甲方案胜出",
      pointers: [{ round: 1, row_key: "msg-row:5k:0", msg_seq: 0, charRange: [3000, 3000 + FACT_5K.length] }],
      uncertain: false,
    },
  });

  // 视野仍是全文：5 KiB 正文必须整段在里面（指针驱动 ref ≠ 把视野缩回 2 KiB）
  assert.ok(text.includes(BODY_5K), "请求正文必须含 5 KiB 全文");
  assert.equal(out.evidenceRefs.length, 1, "必须恰好生成一条 ref");
  const ref = out.evidenceRefs[0];
  assert.deepEqual(ref.charRange, [3000, 3000 + FACT_5K.length], "ref 的 charRange 必须等于指针给的区间");
  assert.equal(ref.bytes, Buffer.byteLength(BODY_5K.slice(3000, 3000 + FACT_5K.length), "utf8"));
  assert.equal(ref.sha256, sha256Hex(BODY_5K.slice(3000, 3000 + FACT_5K.length)), "sha 必须按切片原文算");

  const { executeTool: readTool } = createBuiltinRecallTools({ readLedgerRows: () => rows });
  const back = JSON.parse(await readTool({ name: "recall_read", input: { evidenceRef: ref } }));
  assert.equal(back.status, "found");
  assert.equal(back.text, FACT_5K, "回验逐字文本必须就是指针所指的那一段");
  assert.ok(back.text.includes("SECRET_FACT"), "回验文本必须含指针所指的那个事实");
});

test("fix-261201-03-判据2 超限指针作废：charRange 跨 3000 字节 ⇒ 不生成 ref 且说明原因、answerUnbacked=true", async () => {
  const { rows } = ledgerWithRows([
    { kind: "message", round: 1, seq: 0, dedupKey: "msg-row:5k:0", messages: [{ role: "user", content: BODY_5K }] },
  ]);
  const { out } = await runAsk({
    rows,
    input: { fromRound: 1, toRound: 1 },
    providerPayload: {
      answer: "A",
      // 区间必须**落在正文内**（5000 字符）却又超过 2048 字节——否则先命中「越界」分支，
      // 测不到「超可回验上限」这条（[3000,6000] 会越界，是造错现场）。
      pointers: [{ round: 1, row_key: "msg-row:5k:0", msg_seq: 0, charRange: [1000, 3300] }],
      uncertain: false,
    },
  });
  assert.equal(out.evidenceRefs.length, 0, "切片 3000 字节 > 2048 ⇒ 该指针作废，不许生成 ref");
  assert.equal(out.evidenceCount, 0);
  assert.equal(out.answerUnbacked, true, "没有任何指针能生成合法 ref ⇒ answerUnbacked 必须为 true");
  assert.ok(
    JSON.stringify(out.pointerRejections ?? {}).includes("超过可回验上限"),
    `返回必须说明作废原因，实得 ${JSON.stringify(out.pointerRejections)}`,
  );
});

test("fix-261201-03-判据3 越界指针作废：charRange 超出该行正文 ⇒ 不生成 ref", async () => {
  const { rows } = ledgerWithRows([
    { kind: "message", round: 1, seq: 0, dedupKey: "msg-row:5k:0", messages: [{ role: "user", content: BODY_5K }] },
  ]);
  const { out } = await runAsk({
    rows,
    input: { fromRound: 1, toRound: 1 },
    providerPayload: {
      answer: "A",
      pointers: [{ round: 1, row_key: "msg-row:5k:0", msg_seq: 0, charRange: [BODY_5K.length - 10, BODY_5K.length + 500] }],
      uncertain: false,
    },
  });
  assert.equal(out.evidenceRefs.length, 0, "越出该行正文的切片必须作废");
  assert.equal(out.answerUnbacked, true);
  assert.ok((out.pointerRejections ?? []).length >= 1, "越界也要逐项给出原因");
});

test("fix-261201-03-判据4 被丢弃的折不生成 ref：指针恰好指未装入的那一折 ⇒ 无 ref、answerUnbacked=true", async () => {
  // 窗口 3000：第 1 行（600 CJK ≈ 600 token）装得下，第 2 行（10000 CJK）整行不装入。
  const rows = [
    { kind: "message", round: 1, seq: 0, dedupKey: "msg-row:kept", messages: [{ role: "user", content: "甲".repeat(600) }] },
    { kind: "message", round: 2, seq: 0, dedupKey: "msg-row:dropped", messages: [{ role: "user", content: "乙".repeat(10000) }] },
  ];
  const { out, text } = await runAsk({
    rows,
    input: { fromRound: 1, toRound: 2 },
    context: { recallContextWindowTokens: 3000 },
    providerPayload: {
      answer: "未装入",
      pointers: [{ round: 2, row_key: "msg-row:dropped", msg_seq: 0, charRange: [0, 20] }],
      uncertain: false,
    },
  });
  assert.ok(text.includes("甲".repeat(600)), "装得下的行必须在视野里");
  assert.ok(!text.includes("乙".repeat(400)), "未装入的行必须整行不在视野里");
  assert.equal(out.evidenceRefs.length, 0, "未装入的行不许被指针命中 ⇒ 不生成 ref");
  assert.equal(out.answerUnbacked, true);
});

test("fix-261201-03-判据5 截断通知含 row_key 且通知本身计入预算", async () => {
  const rows = [
    { kind: "message", round: 1, seq: 0, dedupKey: "msg-row:kept", messages: [{ role: "user", content: "甲".repeat(600) }] },
    { kind: "message", round: 2, seq: 0, dedupKey: "msg-row:dropped", messages: [{ role: "user", content: "乙".repeat(10000) }] },
  ];
  const WINDOW = 3000;
  const { out, text } = await runAsk({
    rows,
    input: { fromRound: 1, toRound: 2 },
    context: { recallContextWindowTokens: WINDOW },
  });
  assert.ok(out.noticeSeen !== false);
  assert.ok(text.includes("[以下内容未装入"), "必须有截断通知");
  assert.ok(text.includes("row_key msg-row:dropped"), `通知必须逐项给出被丢行的 row_key，实得尾部：${text.slice(-300)}`);
  assert.ok(text.includes("msg_seq="), "通知还要给 msg_seq，同轮同 seq 才指得准");

  // 总估算（system + 正文 + 输出保留）必须落在声明的窗口内——通知算不进预算时这条会红。
  const total = estimateTokens(RECALL_SYSTEM_PROMPT) + estimateTokens(text) + RECALL_MAX_TOKENS;
  assert.ok(total <= WINDOW, `总估算 ${total} 必须 ≤ 声明窗口 ${WINDOW}`);

  // 「通知计入预算」的可判别面：先大窗口量出每段的真实代价，再把窗口压到
  // 「两段正文装得下、但加上通知装不下」⇒ 必须真的少装一行（不把通知计入就不会丢）。
  const free = await runAsk({ rows, input: { fromRound: 1, toRound: 2 }, context: { recallContextWindowTokens: 100000 } });
  const firstHeader = free.text.indexOf("[行身份 round_no=");
  assert.ok(firstHeader > 0, "大窗口下必须出现行身份头");
  const prefixCost = estimateTokens(free.text.slice(0, firstHeader));
  const segmentCost = estimateTokens(free.text.slice(firstHeader));
  const overhead = estimateTokens(RECALL_SYSTEM_PROMPT) + prefixCost + RECALL_MAX_TOKENS;
  // 「通知计入预算」的可判别面：**必须真的发生截断**（否则压根没有通知，谈不上计入）。
  // 窗口压到「正文装不下」⇒ 一定丢行 ⇒ 一定出通知 ⇒ 此时总估算（含通知）仍须 ≤ 窗口。
  // 通知不计入时，正文会按「窗口 − 开销」装满，再加上通知就**超出窗口** ⇒ 这条会红。
  const tightWindow = Math.max(64, Math.ceil(overhead + segmentCost / 2));
  const tight = await runAsk({
    rows,
    input: { fromRound: 1, toRound: 2 },
    context: { recallContextWindowTokens: tightWindow },
  });
  assert.ok(tight.text.includes("[以下内容未装入"), `窗口 ${tightWindow} 必须触发截断通知，实得尾部：${tight.text.slice(-160)}`);
  const tightTotal = estimateTokens(RECALL_SYSTEM_PROMPT) + estimateTokens(tight.text) + RECALL_MAX_TOKENS;
  assert.ok(
    tightTotal <= tightWindow,
    `含通知的总估算 ${tightTotal} 必须 ≤ 窗口 ${tightWindow}（通知不计入预算时这条会红）`,
  );
});

// ─── fix-261201-03 判据 6：通知列表**有上限**，超出的写「另有 N 行」─────────────
//
// 为什么值得钉：被丢行很多时，逐项列出会让**通知本身**顶爆窗口，于是「丢更多行 ⇒ 通知更长 ⇒
// 更装不下」没有尽头。有上限之后，通知代价对 dropped 单调且有界 ⇒ 定点迭代真收敛。
//
// 可判别面不是「最终总估算 ≤ 窗口」（那条即使不设上限也成立——超了就降档到 compact），而是
// **降档前还能保住多少可执行信息**：有上限时，前 8 行仍逐行给出行身份（模型能精确点回原文），
// 其余写「另有 N 行」；不设上限则整条列表装不下 ⇒ 直接降档到 compact（只给轮号区间，行身份全丢）。
test("fix-261201-03-判据6 通知列表有上限：前 8 行仍给行身份，其余写「另有 N 行」", () => {
  const folds = Array.from({ length: 30 }, (_, i) => ({
    round_no: i + 1,
    row_key: `k${i}`,
    msg_seq: 0,
    text: "巨".repeat(400),
  }));
  // 窗口 2000：正文一行都装不下，但**带上限的通知**装得下（不设上限则整条列表装不下 ⇒ 降档）。
  const built = buildRecallRequest("q", folds, { contextWindowTokens: 2000 });
  assert.equal(built.lines.length, 0, "前提：这个窗口下一行正文都装不下");
  assert.equal(built.dropped.length, 30);
  assert.ok(
    built.notice.includes("row_key k0"),
    `上限内必须逐行给出行身份（模型靠它精确点回原文），实得通知：${built.notice.slice(0, 200)}`,
  );
  assert.ok(
    built.notice.includes("另有 22 行未装入"),
    `超出上限的必须写「另有 N 行」（30 − 8 = 22），实得：${built.notice.slice(0, 200)}`,
  );
});

// issue #1210 A（P1-3）：recall_ask description 必须标注低优先级/最后手段，避免被当首选回忆入口。
test("recall_ask description 标注低优先级/最后手段/预算上限，不当首选", () => {
  const { definitions } = createRecallAskTool({ readLedgerRows: () => [] });
  const desc = definitions[0].description;
  assert.match(desc, /低优先级/, "必须标注低优先级");
  assert.match(desc, /最后手段/, "必须标注最后手段");
  assert.match(desc, /预算上限/, "必须提到有预算上限");
  assert.match(desc, /不要作为首选回忆入口/, "必须写明不要作为首选回忆入口");
});
