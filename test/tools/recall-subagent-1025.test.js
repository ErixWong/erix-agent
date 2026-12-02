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
  // 第二轮请求里必须有一条 user 消息携带 tool_result 块，且它回填的是上一轮 grep 的 id 与命中行身份。
  const lastUser = lastBlockRole(state.requests[1], "tool_result");
  assert.ok(lastUser && lastUser.role === "user", "第二轮请求应含带 tool_result 的 user 消息");
  const tr = lastUser.content.find((/** @type {any} */ b) => b?.type === "tool_result");
  assert.equal(tr.tool_use_id, "call_1", "tool_result 必须回填对应 tool_use 的 id");
  assert.ok(tr.content.includes("round_no=2"), `tool_result 内容应含命中行身份：${tr.content}`);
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

// —— 判据 3：没抓手才 slice（grep 全 no_match ⇒ 模型退到 slice，引擎执行之）——
// 变异：引擎若永不走 slice 兜底 ⇒ sliceCalls 变 0 ⇒ 本条红。
test("判据3 grep 全 no_match 才退到 slice", async () => {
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

// —— 判据 3b（grep-first 引擎不变式）：没先 grep 就请求 slice ⇒ 引擎挡回（不执行、不计数），grep 后才放行 ——
// 变异：去掉 grepCalls===0 的前置闸 ⇒ 首次 slice 直接执行 ⇒ sliceCalls 变 2 ⇒ 本条红。
test("判据3b 没先 grep 就 slice ⇒ 引擎挡回，grep 之后的 slice 才计数", async () => {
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
  assert.equal(env.sliceCalls, 1, `只有 grep 之后的 slice 该计数：sliceCalls=${env.sliceCalls}`);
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
      { tool: "grep", pattern: "MARK1" }, // 读 round1 ⇒ round1 进 readRounds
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
  const env = await runSub(ledger, provider, { recallSubagentMaxToolCalls: 2 }, { question: "MARK1", fromRound: 1, toRound: 2 });
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "budget_exhausted");
  assert.equal(env.answer, "");
  assert.equal(env.grepCalls, 2, `额度=2 就只该执行 2 次 grep：${env.grepCalls}`);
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
