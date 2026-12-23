// @ts-check
// issue #261202-08 → 261202-09：`recall_ask` 的 subagent 子循环改用**原生 tool calling**后的离线判据。
// 全程假 provider，不发网络、不调真实 API。每条判据都配一条**变异自检**注释：把对应实现改回去 ⇒ 该条应变红。
// 协议：模型用 tool_use 块调 grep/slice（不是 JSON 文本协议）；**终态 = 不再调工具**，从文本里抽 {answer, refs}。
// grep 是主路、slice 是兜底；缺省（pointers）路径的逐字节回归见判据 9。

import test from "node:test";
import assert from "node:assert/strict";

import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import {
  recallOnce,
  parseRecallDecision,
  extractJsonObject,
  sha256Hex,
  RECALL_SUBAGENT_SYSTEM_PROMPT,
  RECALL_SUBAGENT_TOOLS,
} from "../../src/loop/recall-runner.js";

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

/**
 * 指向 round r 的**合法**指针。#1052 复审③后，子代理只能引用**真的被展示过的那一段**：
 * grep 只展示命中片段 ⇒ 缺省给**命中片段**的指针（`MARK<r>` 那 5 个字符）。
 * 要测「整行合法」请另用 `fullRefFor`（只有 slice 读过该行才算展示过）。
 */
function refFor(/** @type {number} */ r, /** @type {string} */ rowKey) {
  const token = `MARK${r}`;
  const start = contentOf(r).indexOf(token);
  return {
    round: r,
    row_key: rowKey ?? `msg-row:${r}:0`,
    msg_seq: 0,
    charRange: [start, start + token.length],
  };
}

/** 指向 round r **整行**的指针：只有 slice 读过该行时才算「已展示」（#1052 复审③）。 */
function fullRefFor(/** @type {number} */ r, /** @type {string} */ rowKey) {
  return {
    round: r,
    row_key: rowKey ?? `msg-row:${r}:0`,
    msg_seq: 0,
    charRange: [0, contentOf(r).length],
  };
}

/**
 * 把一条 spec 翻成 provider 的 content 块。spec 形态：
 *   - 字符串                ⇒ 终态纯文本（无 tool_use），用于测「文本无结构 / 散文」
 *   - { tool:"grep"|"slice", ...input } ⇒ 单个 tool_use（name=tool，input = 其余键，含可选 acc）
 *   - { toolUses:[{name,input},...] }   ⇒ 多个 tool_use
 *   - { text:"..." }                    ⇒ 终态文本（原样，无 tool_use）
 *   - 其余对象（{answer,refs,sufficient?}）⇒ 终态：把对象 JSON 化进 text（无 tool_use）
 * @param {any} spec
 * @param {number} seq 第几轮（1 起），用于生成稳定的 tool_use id
 */
function specToBlocks(spec, seq) {
  if (spec && Array.isArray(spec.blocks)) return spec.blocks;
  if (typeof spec === "string") return [{ type: "text", text: spec }];
  if (spec && typeof spec.tool === "string") {
    const { tool, id, text, ...input } = spec;
    /** @type {any[]} */
    const out = [];
    if (typeof text === "string") out.push({ type: "text", text });
    out.push({ type: "tool_use", id: id ?? `call_${seq}`, name: tool, input });
    return out;
  }
  if (spec && Array.isArray(spec.toolUses)) {
    return spec.toolUses.map((/** @type {any} */ u, /** @type {number} */ k) => ({
      type: "tool_use", id: u.id ?? `call_${seq}_${k}`, name: u.name, input: u.input ?? {},
    }));
  }
  if (spec && typeof spec.text === "string") return [{ type: "text", text: spec.text }];
  return [{ type: "text", text: JSON.stringify(spec) }];
}

/**
 * 子循环假 provider：按脚本数组（或函数）逐轮返回块。**永不发网络**。
 * @param {{ turns: any[] | ((i:number, req:any)=>any), noUsage?: boolean }} opts
 */
function makeSubProvider(opts) {
  const state = { calls: 0, requests: [] };
  let i = 0;
  const provider = async (/** @type {any} */ request) => {
    state.calls += 1;
    state.requests.push(request);
    const spec = typeof opts.turns === "function"
      ? opts.turns(i++, request)
      : (opts.turns[i++] ?? { answer: "", refs: [], sufficient: false });
    return {
      content: specToBlocks(spec, i),
      ...(opts.noUsage ? {} : { usage: { input_tokens: 5, output_tokens: 2 } }),
    };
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

/** 在 provider 记录的第 n 个请求里找最后一条带某类型块的消息。 */
function lastBlockRole(/** @type {any} */ request, /** @type {string} */ type) {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const msg = request.messages[i];
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    if (blocks.some((/** @type {any} */ b) => b?.type === type)) return msg;
  }
  return undefined;
}

// —— 判据 1：假 provider 返回 tool_use 块 ⇒ 引擎执行对应工具，并把结果作为 tool_result 追加到会话 ——
// 变异：引擎若无视 tool_use（仍按旧的 JSON 文本协议找 decision.tool）⇒ grep 永不执行 ⇒ grepCalls=0 ⇒ 本条红。
test("判据1 tool_use 块被引擎执行，且结果以 tool_result 块追加进下一轮会话", async () => {
  const ledger = makeLedger(2);
  const { provider, state } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2" },
      { answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2 是什么", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1, `grep tool_use 必须被执行：${env.grepCalls}`);
  // 请求确实带上了工具声明（原生 tool calling）。
  const toolNames = (state.requests[0].tools ?? []).map((/** @type {any} */ t) => t.name).sort();
  assert.deepEqual(toolNames, ["grep", "slice"], `请求应带 grep/slice 工具：${JSON.stringify(toolNames)}`);
  // 261202-14：每轮是**全新请求**（不累积会话历史）⇒ 第二轮只有一条 user 文本消息，
  // 上一轮 grep 的命中以**文本**形式带在里面（不再以 tool_result 块追加）。
  const second = state.requests[1];
  assert.equal(second.messages.length, 1, "每轮必须只发一条全新 user 消息（不累积历史）");
  const text = JSON.stringify(second.messages[0].content);
  assert.ok(text.includes("round_no=2"), `上一轮命中必须带进下一轮提示：${text.slice(0, 200)}`);
});

// —— 判据 2：grep 优先——第一次 tool_use 是 grep 而非 slice（引擎执行模型点的工具，不自作主张 slice）——
// 变异：引擎若无视模型选择而先 slice ⇒ grepCalls 变 0 / sliceCalls 变 ≥1 ⇒ 本条红。
test("判据2 有抓手时第一次执行的工具是 grep 而非 slice", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2", acc: "找到 MARK2 在 round2" },
      { answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2 是什么", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.ok(env.grepCalls >= 1, `应有 grep 调用：${env.grepCalls}`);
  assert.equal(env.sliceCalls, 0, `有抓手时不该 slice：sliceCalls=${env.sliceCalls}`);
});

// —— 判据 3：没抓手才 slice（grep 没命中 ⇒ 模型退到 slice，引擎放行并执行）——
// 统一后的不变式（#1052 复审②）：**先用 `grep` 至少试一次；确实没抓手（或命中不足以回答）时可以改用 `slice` 顺序读**。
// 旧口径是「grep 全部 `no_match` 才退 slice」——噪声归档里 grep 永远不会全 no_match ⇒ 兜底永不触发，是死路。
// 变异：引擎若永不走 slice 兜底 ⇒ sliceCalls 变 0 ⇒ 本条红。
test("判据3 grep 没抓手（no_match）后退到 slice", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "ZZZ_不存在_ZZZ" }, // 全 no_match
      { tool: "slice", fromRound: 1, toRound: 2 },
      { answer: "答案在 round1", refs: [refFor(1)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "找不存在的词", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1);
  assert.equal(env.sliceCalls, 1, `no_match 后应退到 slice：sliceCalls=${env.sliceCalls}`);
});

// —— 判据 3b（grep-first 引擎不变式）：**先用 `grep` 至少试一次；确实没抓手（或命中不足以回答）时可以改用 `slice` 顺序读**。
// 引擎只要求「至少 grep 过一次」：命中过也算试过了 ⇒ 之后的 slice 放行并计数；
// 一次 grep 都没做过就请求 slice ⇒ 被软提示挡回（不执行、不计数）。
// 变异：去掉 grepCalls===0 的前置闸 ⇒ 首次 slice 直接执行 ⇒ sliceCalls 变 2 ⇒ 本条红。
test("判据3b 没先 grep 就 slice ⇒ 引擎挡回，grep 至少试过一次后的 slice 才计数", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "slice", fromRound: 1, toRound: 2 }, // 还没 grep ⇒ 被挡回（不计数）
      { tool: "grep", pattern: "MARK1" },          // grep 读 round1
      { tool: "slice", fromRound: 1, toRound: 1 }, // 已 grep ⇒ 放行并计数
      { answer: "ok", refs: [refFor(1)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK1", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1);
  assert.equal(env.sliceCalls, 1, `只有「先用 grep 至少试一次」之后的 slice 该计数：sliceCalls=${env.sliceCalls}`);
});

// —— 判据 3c（#1052 复审③：粒度旁路已堵）——
// grep 只把**命中片段**展示给模型 ⇒ 引用同一行里没展示的部分必须被拒收；
// slice 逐行渲染**整行** ⇒ 同一根整行指针在 slice 读过之后就是合法的。
// 变异：把已展示范围改回「只记轮号」（`readRounds`）或去掉 `wasShown` 区间判据
// ⇒ 第一格的整行指针会被收下 ⇒ status 变 found ⇒ 本条红。
test("判据3c grep 只覆盖命中片段：同一行未展示的片段被拒收，slice 读过整行后同一指针即合法", async () => {
  const ledger = makeLedger(2);
  // 格 A：只 grep 过（命中 MARK1）⇒ 引用 round1 **整行**超出已展示范围。
  const a = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK1" },
      { answer: "引用整行", refs: [fullRefFor(1)] },
    ],
  });
  const envA = await runSub(ledger, a.provider, {}, { question: "MARK1", fromRound: 1, toRound: 2 });
  assert.equal(envA.status, "insufficient", `整行引用应被拒收（无可回验 ref）：${envA.status}`);
  assert.equal(envA.answer, "", "被拒收后不得带着未展示的答案返回");
  assert.equal(envA.evidenceCount, 0, `不应生成任何 ref：${envA.evidenceCount}`);
  assert.equal(envA.pointerRejections.length, 1, `应落一条拒收：${JSON.stringify(envA.pointerRejections)}`);
  assert.equal(envA.pointerRejections[0].reason, "引用了未展示的片段",
    `拒收原因必须点名「未展示的片段」：${envA.pointerRejections[0].reason}`);

  // 格 B：同一根整行指针，但模型**真的**用 slice 读过 round1 ⇒ 合法。
  const b = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "不存在的东西_ZZZ" }, // 先试一次 grep（满足主路前置）
      { tool: "slice", fromRound: 1, toRound: 1 },  // slice 展示 round1 整行
      { answer: "引用整行", refs: [fullRefFor(1)] },
    ],
  });
  const envB = await runSub(ledger, b.provider, {}, { question: "MARK1", fromRound: 1, toRound: 2 });
  assert.equal(envB.status, "found", `slice 读过整行后同一指针应合法：${envB.status}`);
  assert.equal(envB.evidenceCount, 1, `整行 ref 应生成：${envB.evidenceCount}`);
  assert.equal(envB.evidenceRefs[0].bytes > 0, true, "ref 要带非零字节数（在原文上切出来的）");
});

// —— 判据 4：终态 = 无 tool_use + 文本含 {answer, refs} ⇒ found，且 refs 在原文上验过 sha256 ——
// 变异：引擎若不做 buildEvidenceForPointers 验签（把模型给的 ref 原样收）⇒ evidenceRefs 里没有 sha256/bytes ⇒ 本条红。
test("判据4 终态文本 {answer,refs} ⇒ found 且 refs 验过 sha256", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2" },
      // 终态文本：先讲一句散文，再给 JSON（extractJsonObject 应剥掉散文前缀）。
      { text: `证据在 round2。\n\`\`\`json\n${JSON.stringify({ answer: "TANGO2", refs: [refFor(2)] })}\n\`\`\`` },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.answer, "TANGO2");
  assert.equal(env.evidenceCount, 1);
  const ref = env.evidenceRefs[0];
  assert.equal(ref.round_no, 2);
  assert.match(ref.sha256, /^[0-9a-f]{64}$/, `验过的 ref 必带 64 位 sha256：${ref.sha256}`);
  assert.ok(ref.bytes > 0);
});

// —— 判据 4b：验不过的 ref 被丢弃并记进 pointerRejections ——
// 变异：去掉 buildEvidenceForPointers ⇒ 坏 ref 混入、pointerRejections 空 ⇒ 本条红。
test("判据4b 验不过的 ref 被丢弃并记进 pointerRejections", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK1" }, // 命中 ⇒ 该行已展示范围 = MARK1 那段（片段级）
      {
        answer: "ok",
        refs: [
          refFor(1),                                              // 合法：round1 全文 ⇒ sha256 必中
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

// —— 判据 4c：终态显式 sufficient:false ⇒ model_insufficient（答案不被采用）——
// 变异：引擎若无视 sufficient=false 强行 found ⇒ 本条红。
test("判据4c 终态 sufficient:false ⇒ insufficient/model_insufficient", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2" },
      { answer: "", refs: [], sufficient: false },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "model_insufficient");
  assert.equal(env.answer, "");
});

// —— 判据 5：终态文本完全无结构 ⇒ parse_failed 且 answer 为空 ——
// 变异：引擎若把原文当答案（旧 parseRecallDecision 的保守回落）⇒ status found + answer=原文 ⇒ 本条红。
test("判据5 终态文本完全无结构 ⇒ parse_failed 且 answer 空", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({ turns: ["完全没结构 {{{ 这不是 JSON 的乱码"] });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "parse_failed");
  assert.equal(env.answer, "");
});

// —— 判据 5b：grep 之后终态文本仍无结构 ⇒ parse_failed（不采用任何文本，且 grep 已发生）——
// 变异：把无结构的散文当答案 ⇒ found + answer=散文 ⇒ 本条红。
test("判据5b grep 之后终态文本无结构 ⇒ parse_failed", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2" },
      "我已经查过了，答案应该是 MARK2 那一轮，但没给结构。",
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "parse_failed");
  assert.equal(env.grepCalls, 1);
});

// —— 判据 6：工具额度用尽 ⇒ insufficient/budget_exhausted 且 answer 为空 ——
// 变异：去掉 toolCallCount>=maxToolCalls 的额度闸 ⇒ 第 3 次 grep 也会执行 ⇒ grepCalls 变 3 ⇒ 本条红（严格相等）。
test("判据6 工具额度用尽 ⇒ budget_exhausted 且 answer 空", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: () => ({ tool: "grep", pattern: "MARK1" }), // 永远要 grep，永不终态
  });
  const env = await runSub(ledger, provider, { recallSubagentMaxToolCalls: 2, recallTools: ["recall_read"] }, { question: "MARK1", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "budget_exhausted");
  assert.equal(env.answer, "");
  assert.equal(env.grepCalls, 2, `额度=2 就只该执行 2 次 grep：${env.grepCalls}`);
  // issue #1205：撞额度不能是死胡同——信封要给出 `recall_read` 这条不需子模型额度的退路（与
  // `parse_failed` / `model_insufficient` 同口径）。本条走**有 `recall_read`** 的面（contextExtra 传
  // `recallTools: ["recall_read"]`）。变异：把 `selectSubNextStep` 的 `recallReadAvailable` 判反 / 删掉
  // `SUB_NEXT_STEP.budget_exhausted` 末尾那半句 ⇒ 本条红。
  assert.ok(String(env.nextStep).includes("recall_read({pattern})"),
    `有 recall_read 面时 budget_exhausted 的 nextStep 必须给出 recall_read 退路，实际：${env.nextStep}`);
});

// —— 判据 6-反（issue #1205）：面上**没有** recall_read（缺席 / [] / 只有 recall_ask）⇒ nextStep 一个字也不提它 ——
// 变异自检：把 `selectSubNextStep` 的缺省当成可用（把 `=== true` 改成真值判断），或删掉
// `SUB_NEXT_STEP_NO_RECALL` 退回 `SUB_NEXT_STEP` ⇒ 下面三条 `includes` 断言全红。
test("判据6-反 无 recall_read 面 ⇒ budget_exhausted 的 nextStep 不含 recall_read", async () => {
  const cases = [
    { name: "无 recallTools", extra: {} },
    { name: "空 recallTools", extra: { recallTools: [] } },
    { name: "只有 recall_ask", extra: { recallTools: ["recall_ask"] } },
  ];
  for (const c of cases) {
    const ledger = makeLedger(2);
    const { provider } = makeSubProvider({ turns: () => ({ tool: "grep", pattern: "MARK1" }) });
    const env = await runSub(ledger, provider, { recallSubagentMaxToolCalls: 2, ...c.extra }, { question: "MARK1", fromRound: 1, toRound: 2 });
    assert.equal(env.status, "insufficient", c.name);
    assert.equal(env.reason, "budget_exhausted", c.name);
    assert.ok(!String(env.nextStep).includes("recall_read"),
      `【${c.name}】nextStep 不得提 recall_read，实际：${env.nextStep}`);
    // 可执行指引仍要保留（只是不能提那条不存在的路）。
    assert.ok(String(env.nextStep).includes("提高") || String(env.nextStep).includes("缩小"),
      `【${c.name}】budget_exhausted 仍要给可执行退路：${env.nextStep}`);
  }
});

// —— 判据 7：累加器超长 ⇒ 截断 + accTruncated:true ——
// 变异：不做截断 ⇒ accTruncated 恒 false ⇒ 本条红。
test("判据7 累加器超 2000 token ⇒ 截断并记 accTruncated", async () => {
  const ledger = makeLedger(2);
  const huge = "字".repeat(2500); // CJK ⇒ estimateTokens ≈ 2500 > 2000
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2", acc: huge },
      { answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.accTruncated, true, "超长累加器必须被截断并记 accTruncated");
});

// —— 判据 8：早停 —— 模型说够（终态）且 refs 验过 ⇒ 工具调用数远小于上限 ——
// 变异：found 后不 return、继续读满 ⇒ 工具调用数 = 上限 ⇒ 本条红。
test("判据8 判定充分即早停（工具调用数远小于上限）", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2" },
      { answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  // 缺省 maxToolCalls=6；只用了 1 次 grep 就停 ⇒ 远小于上限。
  const env = await runSub(ledger, provider, {});
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1);
  assert.ok(env.recallCalls < 6, `应早停（recallCalls=${env.recallCalls} < 6）`);
});

// —— 判据 8b：grepCalls / sliceCalls 计数与实际执行的 tool_use 一致 ——
// 变异：计数与实际执行脱钩（多记/少记）⇒ 等式不成立 ⇒ 本条红。
test("判据8b grepCalls/sliceCalls 与实际执行的 tool_use 一致", async () => {
  const ledger = makeLedger(3);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK1" },             // grep #1
      { tool: "slice", fromRound: 2, toRound: 3 },    // slice #1
      { answer: "齐了", refs: [refFor(1), refFor(3)] },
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

// —— 判据 8c：多个 tool_use 同轮 ⇒ 引擎逐个执行（grep + slice 都计数）——
// 变异：引擎只处理第一个 tool_use ⇒ sliceCalls=0 ⇒ 本条红。
test("判据8c 同一轮多个 tool_use 都被执行", async () => {
  const ledger = makeLedger(3);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK1" }, // 先 grep（放行 slice 的前置）
      { toolUses: [{ name: "grep", input: { pattern: "MARK3" } }, { name: "slice", input: { fromRound: 2, toRound: 2 } }] },
      { answer: "多个", refs: [refFor(1), refFor(3), refFor(2)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "多路", fromRound: 1, toRound: 3 });
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 2, `同轮两个 grep 都该计数：${env.grepCalls}`);
  assert.equal(env.sliceCalls, 1);
});

// —— 判据 8d：未知工具名 ⇒ 不崩、不计数，回一句错误 tool_result 让模型改用 grep/slice ——
// 变异：未知工具被当 grep/slice 计数或直接抛 ⇒ 计数错 / 未 found ⇒ 本条红。
test("判据8d 未知工具不计数、会话继续到终态", async () => {
  const ledger = makeLedger(2);
  const { provider } = makeSubProvider({
    turns: [
      { tool: "grep", pattern: "MARK2" },
      { tool: "wat", foo: 1 },                       // 未知工具 ⇒ 不计入 grep/slice
      { answer: "TANGO2", refs: [refFor(2)] },
    ],
  });
  const env = await runSub(ledger, provider, {}, { question: "MARK2", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "found");
  assert.equal(env.grepCalls, 1);
  assert.equal(env.sliceCalls, 0);
  assert.equal(env.recallCalls, 1, `未知工具不该计入 recallCalls：${env.recallCalls}`);
});

// —— 判据 9：protocol 缺省回归 —— 旧 pointers 行为逐字节不变（与 tool calling 改造无关）——
test("判据9 recallOnce 缺省协议逐字节等价旧行为", async () => {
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

test("判据9b 回归：parseRecallDecision 的保守回落行为不变（旧 pointers 路径仍把原文当答案）", () => {
  const r = parseRecallDecision("not json at all");
  assert.deepEqual(r, { answer: "not json at all", pointers: [], uncertain: true });
});

// —— 判据 9c：协议改造的形状回归 —— system 提示不再要求「每轮输出 JSON」，工具声明是 canonical 形状 ——
// 变异：提示词若还留着「每轮只输出一个 JSON 对象」/「done:true」，或工具声明退化 ⇒ 本条红。
test("判据9c 子循环提示改走 tool calling，工具声明为 canonical 形状", () => {
  assert.ok(!RECALL_SUBAGENT_SYSTEM_PROMPT.includes("每轮"), "提示词不应再要求『每轮只输出 JSON』");
  assert.ok(!RECALL_SUBAGENT_SYSTEM_PROMPT.includes("done:true"), "提示词不应再有 done:true 终态协议");
  assert.ok(RECALL_SUBAGENT_SYSTEM_PROMPT.includes("停止调用工具"), "提示词应说明终态=停止调用工具");
  const names = RECALL_SUBAGENT_TOOLS.map((/** @type {any} */ t) => t.name).sort();
  assert.deepEqual(names, ["grep", "slice"]);
  for (const t of RECALL_SUBAGENT_TOOLS) {
    assert.equal(t.type, undefined, "canonical 形状不应自带 type:function（provider 侧才转）");
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.inputSchema.properties.acc, "工具应带 acc 累加器入参");
  }
});

// —— 附加：extractJsonObject 纯函数级判据（不依赖 provider）——
test("附 extractJsonObject：剥围栏 + 平衡扫描 + 全失败返回 null", () => {
  assert.deepEqual(extractJsonObject('前言\n```json\n{"a":1}\n```\n后记'), { a: 1 });
  assert.deepEqual(extractJsonObject('看这里 {"done":true,"nested":{"b":[1,2]}} 结束'), { done: true, nested: { b: [1, 2] } });
  assert.equal(extractJsonObject("纯散文没有任何大括号"), null);
  assert.equal(extractJsonObject("{不成对"), null);
});

// —— 附加：sha256Hex 与 buildEvidenceForPointers 口径一致（round 全文切片的 sha256 可复算）——
test("附 sha256Hex：对 round 全文切片的指纹可独立复算", () => {
  assert.match(sha256Hex(contentOf(2)), /^[0-9a-f]{64}$/);
});
