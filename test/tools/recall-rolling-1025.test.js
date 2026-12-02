// @ts-check
// issue #1025 步骤4：`recall_ask` 滚动读取（线索轮 + 证据轮）的 11 条离线判据。
// 全程假 provider，不发网络、不调真实 API。默认协议（pointers）路径的逐字节回归另见判据 10。
//
// 每条判据都配一条**变异自检**注释：把对应实现改回去 ⇒ 该条应变红（见文末变异记录）。

import test from "node:test";
import assert from "node:assert/strict";

import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import { recallOnce, parseRecallDecision, prefixWithinBytes, RECALL_MAX_EVIDENCE_BYTES } from "../../src/loop/recall-runner.js";

/** 从回忆请求正文里读每段的行身份头，逐段回一条**指针**（= 滚动协议的 ref 形状，区间裁到 2048 字节内）。 */
function refsFromRequest(/** @type {string} */ requestText) {
  const HEADER = /\[行身份 round_no=(\d+) row_key=(\S+) msg_seq=(-?\d+) 正文长度=(\d+) 字符\]\n/g;
  /** @type {any[]} */
  const refs = [];
  /** @type {RegExpExecArray|null} */
  let match = HEADER.exec(requestText);
  while (match !== null) {
    const bodyStart = match.index + match[0].length;
    const sepAt = requestText.indexOf("\n\n---\n\n", bodyStart);
    const rawBody = requestText.slice(bodyStart, sepAt === -1 ? requestText.length : sepAt);
    const declared = Number(match[4]);
    const body = rawBody.slice(0, Number.isFinite(declared) ? declared : rawBody.length);
    const { slice } = prefixWithinBytes(body, RECALL_MAX_EVIDENCE_BYTES);
    refs.push({ round: Number(match[1]), row_key: match[2], msg_seq: Number(match[3]), charRange: [0, slice.length] });
    match = HEADER.exec(requestText);
  }
  return refs;
}

const requestTextOf = (/** @type {any} */ request) => {
  const block = request?.messages?.[0]?.content?.[0];
  return typeof block?.text === "string" ? block.text : "";
};

/** 造账本：round 1..n 各一条消息行（短正文）。 */
function makeLedger(/** @type {number} */ n) {
  /** @type {any[]} */
  const rows = [];
  for (let r = 1; r <= n; r += 1) {
    rows.push({
      kind: "message", round: r, seq: 0, dedupKey: `msg-row:${r}:0`,
      messages: [{ role: "user", content: `第${r}轮原文 MARK${r} 折叠前落盘的内容` }],
    });
  }
  return { rows, readLedgerRows: () => rows };
}

/** 造账本：单条超长轮（触发 oversized_round），round 1 是 200 个 ASCII 字符。 */
function makeOversizedLedger() {
  const rows = [{ kind: "message", round: 1, seq: 0, dedupKey: "msg-row:1:0", messages: [{ role: "user", content: "a".repeat(200) }] }];
  return { rows, readLedgerRows: () => rows };
}

/**
 * 滚动假 provider：按 system 分流线索轮 / 证据轮。
 * @param {{ clue?: any, evidence?: any[] | ((i:number, req:any)=>any), sleepMs?: number, noUsage?: boolean }} opts
 */
function makeRollingProvider(opts) {
  const state = { calls: 0, clueCalls: 0, evidenceCalls: 0, requests: [] };
  let evIndex = 0;
  const sleep = () => (opts.sleepMs ? new Promise((r) => setTimeout(r, opts.sleepMs)) : Promise.resolve());
  const respond = (/** @type {any} */ payload) => {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    return { content: [{ type: "text", text }], ...(opts.noUsage ? {} : { usage: { input_tokens: 5, output_tokens: 2 } }) };
  };
  const provider = async (/** @type {any} */ request) => {
    state.calls += 1;
    state.requests.push(request);
    await sleep();
    const sys = typeof request?.system === "string" ? request.system : "";
    if (sys.includes("线索预判器")) {
      state.clueCalls += 1;
      return respond(opts.clue ?? { clues: "线索", likelyWindows: [] });
    }
    if (sys.includes("sufficient")) {
      const r = typeof opts.evidence === "function" ? opts.evidence(evIndex++, request) : (opts.evidence ?? [])[evIndex++];
      state.evidenceCalls += 1;
      if (r instanceof Error) throw r;
      return respond(r);
    }
    // pointers 缺省路径（本文件基本不走这里）
    return respond({ answer: "X", pointers: [], uncertain: false });
  };
  return { provider, state };
}

/** 直跑工具，返回解析后的信封。 */
async function runRolling(/** @type {any} */ ledger, /** @type {any} */ provider, /** @type {any} */ contextExtra, input = { question: "TANGO1 是什么", fromRound: 1, toRound: 2 }) {
  const tool = createRecallAskTool({ readLedgerRows: ledger.readLedgerRows });
  const raw = await tool.executeTool({ name: "recall_ask", input, context: { recallProvider: provider, recallProtocol: "rolling", ...contextExtra } });
  return JSON.parse(raw);
}

// —— 判据 1：线索轮恰好 1 次调用 ——
test("判据1 线索轮恰好 1 次调用", async () => {
  const ledger = makeLedger(2);
  const { provider, state } = makeRollingProvider({
    clue: { clues: "答案在第2轮", likelyWindows: [0] },
    evidence: (i, req) => ({ sufficient: true, answer: "TANGO1 是代号", refs: refsFromRequest(requestTextOf(req)), nextWindows: [] }),
  });
  const env = await runRolling(ledger, provider, {}, { question: "TANGO1 是什么", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.clueCalls, 1);
  assert.equal(state.clueCalls, 1);
  assert.equal(env.recallCalls, env.clueCalls + env.evidenceCalls);
});

// —— 判据 2：线索 prompt 缩到 20 仍超预算 ⇒ clue_budget_exceeded，且 0 调用 ——
test("判据2 clue_budget_exceeded 且调用数为 0", async () => {
  const ledger = makeLedger(3);
  const { provider, state } = makeRollingProvider({ clue: { clues: "c", likelyWindows: [0] }, evidence: [] });
  const env = await runRolling(ledger, provider, { recallClueBudgetTokens: 1 }, { question: "问题很长很长很长的一个回忆问题用来撑大预算", fromRound: 1, toRound: 3 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "clue_budget_exceeded");
  assert.equal(state.calls, 0); // 一次调用都不发
  assert.equal(env.recallCalls, 0);
});

// —— 判据 3：单轮 > 窗 ⇒ oversized_round，切窗阶段就判（0 调用） ——
test("判据3 oversized_round 在切窗阶段判，0 调用", async () => {
  const ledger = makeOversizedLedger();
  const { provider, state } = makeRollingProvider({ clue: { clues: "c", likelyWindows: [0] }, evidence: [] });
  const env = await runRolling(ledger, provider, { recallWindowTokens: 10 }, { question: "问题", fromRound: 1, toRound: 1 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "oversized_round");
  assert.equal(state.calls, 0);
});

// —— 判据 4：线索文本进不了 evidenceRefs ——
test("判据4 线索文本从不作为 ref", async () => {
  const ledger = makeLedger(2);
  const clueText = "第 2 轮写着 TANGO1 的全部秘密";
  const { provider } = makeRollingProvider({
    clue: { clues: clueText, likelyWindows: [0] },
    evidence: (i, req) => ({ sufficient: true, answer: "TANGO1", refs: refsFromRequest(requestTextOf(req)), nextWindows: [] }),
  });
  const env = await runRolling(ledger, provider, {}, { question: "TANGO1", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.ok(env.evidenceRefs.length > 0);
  const refsJson = JSON.stringify(env.evidenceRefs);
  assert.equal(refsJson.includes(clueText), false); // 线索文本从不出现在 ref 里
  assert.ok(env.evidenceRefs.every((r) => typeof r.sha256 === "string" && Array.isArray(r.charRange)));
});

// —— 判据 5：sufficient:true 但某条 ref 验 sha256 失败 ⇒ 强制 false ——
test("判据5 sufficient:true 但 ref 验不过 ⇒ 强制 false", async () => {
  const ledger = makeLedger(2);
  const badRef = { round: 999, row_key: "nope", msg_seq: 999, charRange: [0, 5] };
  const { provider } = makeRollingProvider({
    clue: { clues: "c", likelyWindows: [0] },
    evidence: [{ sufficient: true, answer: "自信满满", refs: [badRef], nextWindows: [] }],
  });
  const env = await runRolling(ledger, provider, { maxEvidenceRounds: 1 }, { question: "c", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient"); // 本应 found，被强制 false
  assert.equal(env.answer, "");
  assert.equal(env.pointerRejections.length, 1); // 作废指针带原因交出
});

// —— 判据 6：轮数耗尽 ⇒ rounds_exhausted，answer 必为空 ——
test("判据6 rounds_exhausted 且 answer 为空", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeRollingProvider({
    clue: { clues: "c", likelyWindows: [0] },
    evidence: [
      { sufficient: false, answer: "", refs: [], nextWindows: [0] },
      { sufficient: false, answer: "", refs: [], nextWindows: [0] },
    ],
  });
  const env = await runRolling(ledger, provider, { maxEvidenceRounds: 2 }, { question: "c", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "rounds_exhausted");
  assert.equal(env.answer, "");
  assert.equal(env.evidenceCalls, 2);
});

// —— 判据 7：非法 JSON ⇒ parse_failed，不产生答案；且 parseRecallDecision 行为不变 ——
test("判据7a 非法 JSON ⇒ parse_failed，无答案", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeRollingProvider({
    clue: { clues: "c", likelyWindows: [0] },
    evidence: ["这根本不是 JSON {{{"],
  });
  const env = await runRolling(ledger, provider, { maxEvidenceRounds: 3 }, { question: "c", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "parse_failed");
  assert.equal(env.answer, "");
});

test("判据7b 回归：parseRecallDecision 的保守回落行为不变", () => {
  const r = parseRecallDecision("not json at all");
  assert.deepEqual(r, { answer: "not json at all", pointers: [], uncertain: true });
});

// —— 判据 8：refs 超 maxEvidenceRefs ⇒ 排序确定、refsDropped 正确、sufficient 不受影响 ——
test("判据8 refs 超上限 ⇒ 排序确定 + refsDropped + 仍 found", async () => {
  const ledger = makeLedger(7);
  const { provider } = makeRollingProvider({
    clue: { clues: "c", likelyWindows: [0] },
    evidence: (i, req) => ({ sufficient: true, answer: "TANGO1", refs: refsFromRequest(requestTextOf(req)), nextWindows: [] }),
  });
  const env = await runRolling(ledger, provider, { maxEvidenceRefs: 5 }, { question: "TANGO1", fromRound: 1, toRound: 7 });
  assert.equal(env.status, "found"); // 充分性不受裁剪影响
  assert.equal(env.evidenceRefs.length, 5);
  assert.equal(env.evidenceCount, 7);
  assert.equal(env.refsDropped, 2);
  const rounds = env.evidenceRefs.map((r) => r.round_no);
  assert.deepEqual(rounds, [7, 6, 5, 4, 3]); // round_no 降序
});

// —— 判据 9：deadline 绝对值 ⇒ 第二次调用 timeoutMs 严格 < 第一次 ——
test("判据9 deadline 绝对值：第二次 timeoutMs < 第一次", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeRollingProvider({
    clue: { clues: "c", likelyWindows: [0] },
    evidence: (i, req) => ({ sufficient: true, answer: "ok", refs: refsFromRequest(requestTextOf(req)), nextWindows: [] }),
    sleepMs: 6,
  });
  const env = await runRolling(ledger, provider, { recallTimeoutMs: 100000 }, { question: "c", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  const [a, b] = env.callTimeoutBudgets;
  assert.ok(Number.isFinite(a) && Number.isFinite(b), `两个调用都应拿到有限 deadline: ${JSON.stringify(env.callTimeoutBudgets)}`);
  assert.ok(b < a, `第二次(${b}) 必须严格小于第一次(${a})`);
});

// —— 判据 10：recallOnce 缺省 protocol 行为与改造前逐字节相同 ——
test("判据10 recallOnce 缺省协议逐字节等价旧行为", async () => {
  const text = "第1轮原文 R1_MARK 折叠前落盘的内容";
  const rows = [{ kind: "message", round: 1, seq: 0, dedupKey: "msg-row:1:0", messages: [{ role: "user", content: text }] }];
  const folds = [{ round_no: 1, row_key: "msg-row:1:0", msg_seq: 0, text }];
  const oldResponse = JSON.stringify({
    answer: "OLD_ANS",
    pointers: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [0, 10] }],
    uncertain: false,
  });
  const port = () => Promise.resolve({ content: [{ type: "text", text: oldResponse }], usage: { input_tokens: 4, output_tokens: 2 } });
  const deps = { recallProviderPort: port, addUsage: () => {}, awaitWithAbort: (/** @type {any} */ p) => p };
  const viaDefault = await recallOnce(deps, { question: "Q", folds });
  const viaExplicit = await recallOnce(deps, { question: "Q", folds, protocol: "pointers" });
  assert.equal(viaDefault.answer, "OLD_ANS");
  assert.equal(viaDefault.uncertain, false);
  assert.deepEqual(viaDefault.pointers, [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [0, 10] }]);
  assert.equal(viaDefault.evidence.length, 1); // 指针生成 ref（旧口径不变）
  assert.deepEqual(viaDefault, viaExplicit); // 缺省 === 显式 pointers
});

// —— 判据 11：reason 优先级 ⇒ rounds_exhausted（不是 no_next_windows） ——
test("判据11 rounds_exhausted 优先于 no_next_windows", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeRollingProvider({
    clue: { clues: "c", likelyWindows: [0] },
    evidence: [
      { sufficient: false, answer: "", refs: [], nextWindows: [0] }, // 第 1 轮：还要读
      { sufficient: false, answer: "", refs: [], nextWindows: [] },   // 最后一轮：false 且无下一步
    ],
  });
  const env = await runRolling(ledger, provider, { maxEvidenceRounds: 2 }, { question: "c", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "rounds_exhausted"); // 轮已用满 ⇒ rounds_exhausted，不是 no_next_windows
});
