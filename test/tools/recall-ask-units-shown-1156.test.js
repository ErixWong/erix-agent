// @ts-check
// issue #1156 评审打回的两条阻塞（PR #1156，分支 fix-261216-03-recall-hits 的第二个 commit）：
//   阻塞① `recall_ask` 的 grep 会**跨块命中**：`collectRoundMessagesInRange` 的 `text` 是
//          `messageTextUnits(message).join("")` 的合成串（无分隔），`grepFolds` 整行匹配 ⇒ text 块
//          `"alpha"` + `tool_use.input` `"beta"` 拼成 `"alphabeta"` 被命中，返回的 charRange / excerpt
//          不属于任何原始块，evidenceRef 还按同一合成串“验得过”⇒ 证据可追溯被击穿。
//          修法：`unitRanges`（每个 unit 在 text 里的 `[start,end)`）沿 folds → lines 透传，
//          `grepFolds` 逐 unit 匹配（上下文夹在该 unit 内），多块命中逐块各报一条（#1154 同口径）。
//   阻塞② `markShown` 发生在**渲染截断之前**：`for (const h of res.hits) markShown(...)` 早于
//          `lastResultText = truncateToTokenBudget(rendered, ACC_MAX*2)` ⇒ 被切掉、模型没看到的命中
//          也记进 shown，`wasShown` 放行 ⇒ 指针引用了没展示过的内容。修法：候选留到轮末，
//          先算可见文本，再按「真的出现在可见文本里」登记（slice 同样按可见前缀重算）。
// 全程假 provider，不发网络。每条判据都配**变异自检**注释：把实现改回去 ⇒ 该条应变红。

import test from "node:test";
import assert from "node:assert/strict";

import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import { collectRoundMessagesInRange, MAX_TOTAL_TOKENS } from "../../src/tools/recall.js";
import { runRecallSubagent, RECALL_SUBAGENT_ACC_MAX_TOKENS } from "../../src/loop/recall-runner.js";

// ─── 夹具 ─────────────────────────────────────────────────────────────────────────────

/** @param {any[]} rows */
const askTool = (rows) => createRecallAskTool({ readLedgerRows: () => rows });

/** 单轮账本：round 1 一条消息行，正文是给定的 content。 */
function ledgerOneMessage(/** @type {any} */ content, /** @type {string} */ rowKey = "msg-row:1:0") {
  return [{
    kind: "message", round: 1, seq: 0, dedupKey: rowKey,
    messages: [{ role: "assistant", content }],
  }];
}

/** 按脚本逐轮返回块的真 provider 替身：spec.tool ⇒ tool_use 块，其余 ⇒ 终态文本。 */
function makeProvider(/** @type {any[]} */ turns) {
  let i = 0;
  /** @type {any[]} */ const requests = [];
  const provider = async (/** @type {any} */ request) => {
    requests.push(request);
    const spec = turns[i++] ?? { answer: "", refs: [], sufficient: false };
    if (spec && typeof spec.tool === "string") {
      const { tool, ...input } = spec;
      return {
        content: [{ type: "tool_use", id: `call_${i}`, name: tool, input }],
        usage: { input_tokens: 5, output_tokens: 2 },
      };
    }
    return {
      content: [{ type: "text", text: typeof spec === "string" ? spec : JSON.stringify(spec) }],
      usage: { input_tokens: 5, output_tokens: 2 },
    };
  };
  return { provider, requests };
}

/** 跑 `recall_ask`（subagent 缺省协议），返回信封。 */
async function runAsk(/** @type {any[]} */ rows, /** @type {any} */ provider, /** @type {any} */ contextExtra = {}) {
  const raw = await askTool(rows).executeTool({
    name: "recall_ask",
    input: { question: "找那个词", fromRound: 1, toRound: 1 },
    context: { recallProvider: provider, ...contextExtra },
  });
  return JSON.parse(raw);
}

/** 直接跑子循环（便于用手造 folds 与 knobs）。 */
function runSub(/** @type {any} */ provider, /** @type {any} */ folds, /** @type {any} */ knobs = {}) {
  return runRecallSubagent(
    {
      recallProviderPort: provider,
      addUsage: () => {},
      awaitWithAbort: (/** @type {any} */ p) => Promise.resolve(p),
    },
    { question: "找那个词", folds, knobs: { maxToolCalls: 6, budgetTokens: 100000, sliceTokens: 15000, ...knobs } },
  );
}

/** 子循环的 tool_result 文本在下一轮请求里（每轮全新 user 消息）⇒ 取它做断言。 */
function turnText(/** @type {any[]} */ requests, /** @type {number} */ n) {
  const req = requests[n];
  assert.ok(req, `第 ${n + 1} 次请求不存在（只发了 ${requests.length} 次）`);
  return JSON.stringify(req.messages ?? []);
}

// ─── 阻塞①：grep 必须按 unit 匹配，绝不跨块 ──────────────────────────────────────────

// 变异自检：把 grepFolds 改回整行 `match(line.body)` ⇒ A1 的跨块 pattern 会命中 ⇒ 本条红。
test("#1156-①A1 text 块 + tool_use 入参拼出的串，在 recall_ask 的 grep 里必须 no_match", async () => {
  const rows = ledgerOneMessage([
    { type: "text", text: "alphaVAL" },
    { type: "tool_use", id: "t1", name: "exec", input: "betaVAL" },
  ]);
  // 夹具前提：合成串确实存在（旧实现就是整行匹配它才会跨块命中）。
  const slices = collectRoundMessagesInRange(rows, 1, 1);
  assert.equal(slices.length, 1);
  assert.equal(slices[0].text, "alphaVALbetaVAL", "join(\"\") 无分隔 ⇒ 合成串里确实含跨块子串");
  assert.deepEqual(slices[0].unitRanges, [[0, 8], [8, 15]], "unitRanges 必须按 unit 长度累加，且与 text 对齐");

  const { provider: crossProvider, requests: crossRequests } = makeProvider([
    { tool: "grep", pattern: "alphaVALbetaVAL" },
    { answer: "", refs: [], sufficient: false },
  ]);
  const envCross = await runAsk(rows, crossProvider);
  assert.equal(envCross.grepCalls, 1, "grep 必须真的跑过");
  assert.ok(turnText(crossRequests, 1).includes("→ no_match"),
    `跨块合成串不得命中（那拼接处不是原文）：${turnText(crossRequests, 1).slice(0, 300)}`);

  // 单块内的命中照旧，且 charRange 落在**第二个 unit** 内（不是合成串的第 0 位）。
  const { provider: singleProvider, requests: singleRequests } = makeProvider([
    { tool: "grep", pattern: "betaVAL" },
    { answer: "", refs: [], sufficient: false },
  ]);
  await runAsk(rows, singleProvider);
  const rendered = turnText(singleRequests, 1);
  assert.ok(rendered.includes("charRange=[8,15]"),
    `charRange 必须是第二块内的全局偏移 [8,15]：${rendered.slice(0, 400)}`);
  assert.ok(!rendered.includes("alphaVAL"),
    "命中第二块时，excerpt 的 ±40 上下文不得溢出到前一块");
});

// 变异自检：去掉「逐 unit 各报一条 hit」的循环 ⇒ 只剩第一条 ⇒ 本条红。
test("#1156-①A2 多个 unit 都命中 ⇒ 逐 unit 各报一条（与 collectHits #1154 同口径）", async () => {
  const rows = ledgerOneMessage([
    { type: "tool_result", tool_use_id: "a", content: "fileA TWIN_MARK one" },
    { type: "tool_result", tool_use_id: "b", content: "fileB TWIN_MARK two" },
  ]);
  const { provider, requests } = makeProvider([
    { tool: "grep", pattern: "TWIN_MARK" },
    { answer: "", refs: [], sufficient: false },
  ]);
  await runAsk(rows, provider);
  const rendered = turnText(requests, 1);
  const hitLines = new Set(rendered.match(/charRange=\[\d+,\d+\]/g) ?? []);
  assert.deepEqual([...hitLines].sort(), ["charRange=[25,34]", "charRange=[6,15]"],
    `两个块应各报一条命中（只数不同的 charRange；首条还会在「已试过」摘要里重复）：${[...hitLines]}`);
  assert.ok(rendered.includes("fileA") && rendered.includes("fileB"), "两段 excerpt 各自来自各自块");
});

// 变异自检：unit 匹配时忘了把坐标换回全局偏移（直接用 m.start）⇒ ref 的 charRange 对不上 ⇒ 本条红。
test("#1156-①A3 单块命中的 charRange 坐标系不变 ⇒ evidenceRef 仍逐字回验通过", async () => {
  const rows = ledgerOneMessage([
    { type: "text", text: "alphaVAL" },
    { type: "tool_use", id: "t1", name: "exec", input: "betaVAL" },
  ]);
  const { provider } = makeProvider([
    { tool: "grep", pattern: "betaVAL" },
    { answer: "入参是 betaVAL", refs: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [8, 15] }] },
  ]);
  const env = await runAsk(rows, provider);
  assert.equal(env.status, "found", `合法指针必须验过：${JSON.stringify(env).slice(0, 300)}`);
  assert.equal(env.answerUnbacked, false);
  assert.ok(Number(env.evidenceCount ?? 0) >= 1, `必须落账至少一条 ref：${env.evidenceCount}`);
});

// 变异自检：给不带 unitRanges 的行也强行按「整行 = 一个 unit」之外的路径处理 ⇒ 命中丢了 ⇒ 本条红。
test("#1156-①A4 手造 folds（无 unitRanges）⇒ 整行匹配，行为逐字不变", async () => {
  const folds = [{ round_no: 1, row_key: "k1", msg_seq: 0, text: "alphabeta" }];
  const { provider } = makeProvider([
    { tool: "grep", pattern: "alphabeta" },
    { answer: "整行命中", refs: [{ round: 1, row_key: "k1", msg_seq: 0, charRange: [0, 9] }] },
  ]);
  const res = await runSub(provider, folds);
  assert.equal(res.status, "found", `无边界时整行匹配必须照旧：${JSON.stringify(res).slice(0, 300)}`);
  assert.equal(res.grepCalls, 1);
});

// ─── 阻塞②：markShown 必须在截断之后，按「真的出现在可见文本里」登记 ──────────────────

/** 造 N 个**等长**块（`PING` 居块中 ⇒ 上下文两侧各 40 字都装得下），使 grep 渲染必然超外层顶。 */
function manyBlocks(/** @type {number} */ n) {
  /** @type {any[]} */ const blocks = [];
  for (let i = 0; i < n; i += 1) blocks.push({ type: "tool_result", tool_use_id: `t${i}`, content: blockText(i) });
  return blocks;
}
const blockText = (/** @type {number} */ i) => `BLK${String(i).padStart(3, "0")} ${"x".repeat(60)} PING ${"x".repeat(60)}`;
const BLOCK_LEN = blockText(0).length; // 等长 ⇒ 偏移可确定性算
const PING_OFFSET = blockText(0).indexOf("PING");
/** 一条 grep 命中渲染行的量级（标签头 + 被 ±40 夹在块内的 excerpt）。 */
const HIT_LINE_LEN = `round_no=1 row_key=msg-row:1:0 msg_seq=0 charRange=[99999,100003] 「`.length + 84 + 1;
/** 第 i 块的 PING 在合成 text 里的 [start,end)。 */
const pingRange = (/** @type {number} */ i) => [i * BLOCK_LEN + PING_OFFSET, i * BLOCK_LEN + PING_OFFSET + 4];

// 变异自检：把 markShown 移回 grep 分支（截断之前）⇒ 被切掉的末块也记进 shown ⇒ 末块 ref 被放行 ⇒ 本条红。
test("#1156-②B1 grep 渲染被外层截断：被切掉的命中不得进 shown（首块仍可引用）", async () => {
  const rows = ledgerOneMessage(manyBlocks(200));
  const [headStart, headEnd] = pingRange(0);
  const [tailStart, tailEnd] = pingRange(199);
  // 夹具前提：块确实多到渲染超顶——首块可见、末块不可见（下面两条对照本身也会自证）。
  assert.ok(estimateRough("x".repeat(HIT_LINE_LEN)) * 200 > RECALL_SUBAGENT_ACC_MAX_TOKENS * 2,
    "夹具必须让渲染文本真的超过外层截断顶");

  const head = makeProvider([
    { tool: "grep", pattern: "PING" },
    { answer: "首块命中", refs: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [headStart, headEnd] }] },
  ]);
  const resHead = await runSub(head.provider, collectRoundMessagesInRange(rows, 1, 1));
  assert.equal(resHead.status, "found", `首块在可见文本里，ref 必须放行：${JSON.stringify(resHead).slice(0, 300)}`);
  assert.equal(resHead.verifiedRefs.length, 1);

  const tail = makeProvider([
    { tool: "grep", pattern: "PING" },
    { answer: "末块命中", refs: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [tailStart, tailEnd] }] },
  ]);
  const resTail = await runSub(tail.provider, collectRoundMessagesInRange(rows, 1, 1));
  assert.notEqual(resTail.status, "found", "末块被外层截断切掉，模型没看到 ⇒ ref 不得放行");
  assert.ok((resTail.pointerRejections ?? []).some((/** @type {any} */ r) => String(r.reason).includes("未展示")),
    `拒收原因必须是「未展示」：${JSON.stringify(resTail.pointerRejections)}`);
  // 而且模型确实没看到末块（不是靠运气：可见文本里既没有它的 charRange 也没有它的行）。
  const visible = JSON.stringify(tail.requests[1]?.messages ?? []);
  assert.ok(!visible.includes(`charRange=[${tailStart},${tailEnd}]`), "末块的渲染行必须真的不在可见文本里");
});

// 变异自检：slice 分支照旧在 sliceFolds 之后立即 markShown（不管外层那一刀）⇒ 整行 [0,len] 记全 ⇒ 末段 ref 被放行 ⇒ 本条红。
test("#1156-②B2 slice 被外层截断：只记可见前缀，行末段落不得放行", async () => {
  const body = `NEEDLE_${MAX_TOTAL_TOKENS}` + "y".repeat(24000);
  const rows = ledgerOneMessage([{ type: "text", text: body }]);
  const folds = collectRoundMessagesInRange(rows, 1, 1);
  assert.ok(estimateRough(body) > RECALL_SUBAGENT_ACC_MAX_TOKENS * 2,
    "夹具前提：body 必须超过外层截断顶（否则外层那一刀根本不落）");

  const headRef = { round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [0, 40] };
  const head = makeProvider([
    { tool: "grep", pattern: "NEEDLE" },
    { tool: "slice", fromRound: 1, toRound: 1 },
    { answer: "开头有 NEEDLE", refs: [headRef] },
  ]);
  const resHead = await runSub(head.provider, folds);
  assert.equal(resHead.status, "found", `可见前缀内的 ref 必须放行：${JSON.stringify(resHead).slice(0, 300)}`);

  const tail = makeProvider([
    { tool: "grep", pattern: "NEEDLE" },
    { tool: "slice", fromRound: 1, toRound: 1 },
    { answer: "行末有 y", refs: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [body.length - 30, body.length] }] },
  ]);
  const resTail = await runSub(tail.provider, folds);
  assert.notEqual(resTail.status, "found", "行末落在外层截断刀口之后 ⇒ 不算展示过");
  assert.ok((resTail.pointerRejections ?? []).some((/** @type {any} */ r) => String(r.reason).includes("未展示")),
    `拒收原因必须是「未展示」：${JSON.stringify(resTail.pointerRejections)}`);
});

/** 粗估 token（只用于钉夹具前提，不参与判据）：与引擎同量级即可。 */
function estimateRough(/** @type {string} */ s) {
  return Math.ceil(Buffer.byteLength(s, "utf8") / 3.04);
}
