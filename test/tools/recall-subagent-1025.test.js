// @ts-check
// issue #261202-08：`recall_ask` 的 subagent + grep 子循环的离线判据（9 条）。
// 全程假 provider，不发网络、不调真实 API。每条判据都配一条**变异自检**注释：把对应实现改回去 ⇒ 该条应变红。
// grep 是主路、slice 是兜底；缺省（pointers）路径的逐字节回归见判据 8（从旧 rolling 测试 10/7b 搬来）。

import test from "node:test";
import assert from "node:assert/strict";

import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import { recallOnce, parseRecallDecision, extractJsonObject } from "../../src/loop/recall-runner.js";

/** 造账本：round 1..n 各一条消息行，正文固定可 grep 词 MARK<round>。 */
function contentOf(/** @type {number} */ r) {
  return `第${r}轮原文 MARK${r} 折叠前落盘的内容`;
}
function makeLedger(/** @type {number} */ n) {
  /** @type {any[]} */
  const rows = [];
  for (let r = 1; r <= n; r += 1) {
    rows.push({
      kind: "message", round: r, seq: 0, dedupKey: `msg-row:${r}:0`,
      messages: [{ role: "user", content: contentOf(r) }],
    });
  }
  return { rows, readLedgerRows: () => rows };
}

/** 指向 round r 全文的合法指针（charRange 覆盖整段正文，sha256 必中）。 */
function refFor(/** @type {number} */ r, /** @type {string} */ rowKey) {
  return {
    round: r,
    row_key: rowKey ?? `msg-row:${r}:0`,
    msg_seq: 0,
    charRange: [0, contentOf(r).length],
  };
}

/**
 * 子循环假 provider：按脚本数组（或函数）逐轮回 payload（对象 ⇒ JSON；字符串 ⇒ 原样，用于测鲁棒抽取）。
 * @param {{ decisions: any[] | ((i:number, req:any)=>any), noUsage?: boolean }} opts
 */
function makeSubProvider(opts) {
  const state = { calls: 0, requests: [] };
  let i = 0;
  const provider = async (/** @type {any} */ request) => {
    state.calls += 1;
    state.requests.push(request);
    const payload = typeof opts.decisions === "function"
      ? opts.decisions(i++, request)
      : (opts.decisions[i++] ?? { done: true, sufficient: false, answer: "", refs: [] });
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    return { content: [{ type: "text", text }], ...(opts.noUsage ? {} : { usage: { input_tokens: 5, output_tokens: 2 } }) };
  };
  return { provider, state };
}

/** 直跑工具（subagent 协议），返回解析后的信封。 */
async function runSub(
  /** @type {any} */ ledger,
  /** @type {any} */ provider,
  /** @type {any} */ contextExtra,
  /** @type {any} */ input = { question: "MARK2 是什么", fromRound: 1, toRound: 2 },
) {
  const tool = createRecallAskTool({ readLedgerRows: ledger.readLedgerRows });
  const raw = await tool.executeTool({
    name: "recall_ask",
    input,
    context: { recallProvider: provider, recallProtocol: "subagent", ...contextExtra },
  });
  return JSON.parse(raw);
}

// —— 判据 1：有抓手时先 grep（第一次工具调用是 grep，不是 slice）——
// 变异：引擎若无视模型选择而先 slice ⇒ grepCalls 变 0 / sliceCalls 变 ≥1 ⇒ 本条红。
test("判据1 有抓手时第一次执行的工具是 grep 而非 slice", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    decisions: [
      { tool: "grep", pattern: "MARK2", acc: "找到 MARK2 在 round2" },
      { done: true, sufficient: true, answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2 是什么", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.ok(env.grepCalls >= 1, `应有 grep 调用：${env.grepCalls}`);
  assert.equal(env.sliceCalls, 0, `有抓手时不该 slice：sliceCalls=${env.sliceCalls}`);
});

// —— 判据 2：没抓手才 slice（grep 全 no_match ⇒ 退到 slice）——
// 变异：引擎若永不走 slice 兜底 ⇒ sliceCalls 变 0 ⇒ 本条红。
test("判据2 grep 全 no_match 才退到 slice", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    decisions: [
      { tool: "grep", pattern: "ZZZ_不存在_ZZZ" }, // 全 no_match
      { tool: "slice", fromRound: 1, toRound: 2 },
      { done: true, sufficient: true, answer: "答案在 round1", refs: [refFor(1)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "找不存在的词", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1);
  assert.equal(env.sliceCalls, 1, `no_match 后应退到 slice：sliceCalls=${env.sliceCalls}`);
});

// —— 判据 3：refs 验 sha256 —— 不命中的 ref 被丢弃并记 pointerRejections ——
// 变异：引擎若不做 buildEvidenceForPointers 验签（把模型给的 ref 原样收） ⇒ 坏 ref 混入、pointerRejections 空 ⇒ 本条红。
test("判据3 验不过的 ref 被丢弃并记进 pointerRejections", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    decisions: [
      { tool: "grep", pattern: "MARK1" }, // 读 round1 ⇒ round1 进 readRounds
      {
        done: true, sufficient: true, answer: "ok",
        refs: [
          refFor(1),                       // 合法：round1 全文 ⇒ sha256 必中
          { round: 1, row_key: "bogus-key", msg_seq: 0, charRange: [0, 3] }, // 行主键没命中 ⇒ 作废
        ],
      },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK1", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.evidenceRefs.length, 1);
  assert.equal(env.evidenceRefs[0].round_no, 1);
  assert.equal(env.pointerRejections.length, 1, `坏 ref 应落 pointerRejections：${JSON.stringify(env.pointerRejections)}`);
});

// —— 判据 4a：JSON 鲁棒抽取 —— 先散文再 ```json 围栏 ⇒ 能解析成功 ——
// 变异：抽取器若退化成裸 JSON.parse(raw) ⇒ 散文前缀解析失败 ⇒ parse_failed ⇒ 本条红。
test("判据4a 散文 + ```json 围栏仍能解析（不把散文当答案）", async () => {
  const ledger = makeLedger(2);
  const fence = (/** @type {any} */ obj) => `我先分析推理一番……\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\`\n以上。`;
  const { provider } = makeSubProvider({
    decisions: [
      fence({ tool: "grep", pattern: "MARK2" }),
      fence({ done: true, sufficient: true, answer: "TANGO2", refs: [refFor(2)] }),
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.answer, "TANGO2");
  assert.ok(env.evidenceRefs.length >= 1);
});

// —— 判据 4b：完全无结构 ⇒ parse_failed ——
// 变异：引擎若把原文当答案（旧 parseRecallDecision 的保守回落）⇒ status found + answer=原文 ⇒ 本条红。
test("判据4b 完全无结构 ⇒ parse_failed 且 answer 为空", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({ decisions: ["完全没结构 {{{ 这不是 JSON 的乱码"] });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "parse_failed");
  assert.equal(env.answer, "");
});

// —— 判据 5：预算用尽 ⇒ insufficient/budget_exhausted 且 answer 为空 ——
// 变异：去掉 toolCallCount>=maxToolCalls 的额度闸 ⇒ 第 3 次 grep 也会执行 ⇒ grepCalls 变 3 ⇒ 本条红（严格相等）。
test("判据5 工具额度用尽 ⇒ budget_exhausted 且 answer 空", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    decisions: () => ({ tool: "grep", pattern: "MARK1" }), // 永远要 grep，永不 done
  });
  const env = await runSub(ledger, provider, { recallSubagentMaxToolCalls: 2 }, { question: "MARK1", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "budget_exhausted");
  assert.equal(env.answer, "");
  assert.equal(env.grepCalls, 2, `额度=2 就只该执行 2 次 grep：${env.grepCalls}`);
});

// —— 判据 6：累加器超长 ⇒ 截断 + accTruncated:true ——
// 变异：不做截断 ⇒ accTruncated 恒 false ⇒ 本条红。
test("判据6 累加器超 2000 token ⇒ 截断并记 accTruncated", async () => {
  const ledger = makeLedger(2);
  const huge = "字".repeat(2500); // CJK ⇒ estimateTokens ≈ 2500 > 2000
  const { provider } = makeSubProvider({
    decisions: [
      { tool: "grep", pattern: "MARK2", acc: huge },
      { done: true, sufficient: true, answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.accTruncated, true, "超长累加器必须被截断并记 accTruncated");
});

// —— 判据 7：停止 —— 模型说够且 refs 验过 ⇒ 早停（工具调用数 < 上限）——
// 变异：found 后不 break、继续读满 ⇒ 工具调用数 = 上限 ⇒ 本条红。
test("判据7 判定充分即早停（工具调用数远小于上限）", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    decisions: [
      { tool: "grep", pattern: "MARK2" },
      { done: true, sufficient: true, answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  // 缺省 maxToolCalls=6；只用了 1 次 grep 就停 ⇒ 远小于上限。
  const env = await runSub(ledger, provider, {});
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1);
  assert.ok(env.recallCalls < 6, `应早停（recallCalls=${env.recallCalls} < 6）`);
});

// —— 判据 8：protocol 缺省回归 —— 旧 pointers 行为逐字节不变（从旧 rolling 测试 10/7b 搬来）——
test("判据8 recallOnce 缺省协议逐字节等价旧行为", async () => {
  const text = "第1轮原文 R1_MARK 折叠前落盘的内容";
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
  assert.equal(viaDefault.evidence.length, 1);
  assert.deepEqual(viaDefault, viaExplicit);
});

test("判据8b 回归：parseRecallDecision 的保守回落行为不变（旧路径仍把原文当答案）", () => {
  const r = parseRecallDecision("not json at all");
  assert.deepEqual(r, { answer: "not json at all", pointers: [], uncertain: true });
});

// —— 判据 9：grepCalls / sliceCalls 计数与实际执行调用一致 ——
// 变异：计数与实际执行脱钩（多记/少记）⇒ 等式不成立 ⇒ 本条红。
test("判据9 grepCalls/sliceCalls 与实际执行一致", async () => {
  const ledger = makeLedger(3);
  const { provider } = makeSubProvider({
    decisions: [
      { tool: "grep", pattern: "MARK1" },  // grep #1
      { tool: "slice", fromRound: 2, toRound: 3 }, // slice #1
      { done: true, sufficient: true, answer: "齐了", refs: [refFor(1), refFor(3)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK1 + round3", fromRound: 1, toRound: 3 });
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1);
  assert.equal(env.sliceCalls, 1);
  assert.equal(env.recallCalls, env.grepCalls + env.sliceCalls);
  // grep 读到 round1、slice 读到 round2/3 ⇒ 两条 ref 都能验过。
  assert.equal(env.evidenceRefs.length, 2);
});

// —— 附加：extractJsonObject 纯函数级判据（不依赖 provider）——
test("附 extractJsonObject：剥围栏 + 平衡扫描 + 全失败返回 null", () => {
  assert.deepEqual(extractJsonObject('前言\n```json\n{"a":1}\n```\n后记'), { a: 1 });
  assert.deepEqual(extractJsonObject('看这里 {"done":true,"nested":{"b":[1,2]}} 结束'), { done: true, nested: { b: [1, 2] } });
  assert.equal(extractJsonObject("纯散文没有任何大括号"), null);
  assert.equal(extractJsonObject("{不成对"), null);
});
