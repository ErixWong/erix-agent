// @ts-check
// issue #1156 发版（0.38.4）前补的覆盖缺口 —— 上一轮列出的 7 条缺口里的 2–7：
//   G1 真 `store.load()` 的 `partOf` 合片视图 → `recall_read` 逐块命中（#1154 的真实路径；
//      原测试只用手搓 rows，一条消息的 content 直接就是多块数组）。
//   G2 `tool_use` 的 `input` 是循环引用（`JSON.stringify` 抛异常）⇒ 不产 unit、绝不抛。
//   G3 `tool_use` 的 `input` 是数组 ⇒ `JSON.stringify(input)` 一个 unit，可命中。
//   G4 `recall_ask` 的工具入口带 `context.recallScanOnly === true` ⇒ 真的走到穷尽式
//      （`grepCalls:0` / `sliceCalls >= 1`；原测试直接调 `runRecallExhaustive`）。
//   G5 grep 渲染被外层截断时，**被半刀切的最后一行**不得记 shown（可见性按偏移判的保守边界；
//      原 B1 只测了整行被切掉的末块）。
//   G6 正则 pattern 在 unit 模式下逐 unit 匹配：多 unit 命中各报一条，跨块合成串不得命中。
// 全程假 provider / 内存 store，零网络。

import test from "node:test";
import assert from "node:assert/strict";

import { createBuiltinRecallTools, createMemoryTranscriptStore } from "../../src/index.js";
import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import { collectRoundMessagesInRange } from "../../src/tools/recall.js";
import { runRecallSubagent } from "../../src/loop/recall-runner.js";

// ─── 夹具 ─────────────────────────────────────────────────────────────────────────────

/** @param {any[]} rows */
const tool = (rows) => createBuiltinRecallTools({ readLedgerRows: () => rows });

/** 假 provider：`{tool}` ⇒ 单个 tool_use；其余（对象/字符串）⇒ 终态文本（对象 JSON 化）。 */
function makeProvider(/** @type {any[]} */ turns) {
  let i = 0;
  /** @type {any[]} */ const requests = [];
  const provider = async (/** @type {any} */ request) => {
    requests.push(request);
    const spec = turns[i++] ?? { answer: "", refs: [], sufficient: false };
    if (spec && typeof spec.tool === "string") {
      const { tool: name, ...input } = spec;
      return {
        content: [{ type: "tool_use", id: `call_${i}`, name, input }],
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

/** 直接跑子循环（手造 folds / knobs）。 */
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

/** 子循环请求里的纯文本（user 消息里的 text 块拼起来）。 */
function promptTextOf(/** @type {any} */ req) {
  return (req?.messages ?? [])
    .map((/** @type {any} */ m) => (Array.isArray(m?.content) ? m.content : [])
      .map((/** @type {any} */ b) => (typeof b?.text === "string" ? b.text : ""))
      .join(""))
    .join("\n");
}

/** 从第 n 次请求里取「上一轮工具结果」那一段（引擎给模型的可见文本）。 */
function lastResultOf(/** @type {any} */ req) {
  const text = promptTextOf(req);
  const marker = "【上一轮工具结果】\n";
  const at = text.lastIndexOf(marker);
  assert.ok(at >= 0, `请求里必须带上一轮工具结果：${text.slice(0, 300)}`);
  return text.slice(at + marker.length);
}

// ─── G1：#1154 的真实路径（store.load 的 partOf 合片视图 → recall_read 逐块命中）────────

test("#1156-G1 真 store 的 partOf 合片（一轮 4 个 tool_result 折成一条逻辑消息）⇒ recall_read 逐块命中 4 条", async () => {
  const runId = "recall-gap-partof";
  const store = createMemoryTranscriptStore();
  // 轮载体行（`:engine:round:1` 结尾）—— 没有它 foldMessageRows 不折消息行。
  await store.appendRound(runId, {
    round: 1, dedupKey: `${runId}:engine:round:1`, roundKey: `${runId}:round:1`, messages: [],
  });
  // 首片 + 3 个 partOf 分片（真实写侧形状：一轮并发 4 个工具，每个 tool_result 一行）。
  for (let i = 0; i < 4; i += 1) {
    await store.appendRound(runId, {
      round: 1, seq: i, kind: "message", dedupKey: `${runId}:msg:1:${String(i)}`,
      ...(i === 0 ? {} : { partOf: `${runId}:msg:1:0` }),
      messages: [{
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t${String(i)}`, content: `file${String(i)} MERGED_NEEDLE body${String(i)}` }],
      }],
    });
  }
  const rows = await store.load(runId);

  // 夹具前提：读侧视图真的把它们合成了一条逻辑消息、content 里有 4 个 tool_result 块。
  const msgRows = rows.filter((/** @type {any} */ r) => r.kind === "message");
  const merged = (msgRows.length === 1 ? msgRows : rows).flatMap((/** @type {any} */ r) => r.messages ?? [])
    .filter((/** @type {any} */ m) => Array.isArray(m.content)
      && m.content.filter((/** @type {any} */ b) => b?.type === "tool_result").length === 4);
  assert.equal(merged.length, 1, `夹具前提：合片后必须是一条含 4 个 tool_result 块的消息（rows=${JSON.stringify(rows.map((r) => r.messages?.length))}）`);

  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "MERGED_NEEDLE" } }));
  assert.equal(r.status, "found");
  assert.equal(r.matchCount, 4, "合片视图里 4 个命中块必须各报一条（#1154 的真实路径）");
  assert.equal(r.segments.length, 4);
  assert.deepEqual(r.segments.map((/** @type {any} */ s) => s.round), [1, 1, 1, 1]);
  // 每段 excerpt 只来自自己那块：fileN 与 bodyN 必须同号。
  for (let i = 0; i < 4; i += 1) {
    const excerpt = r.segments[i].excerpt;
    assert.ok(excerpt.includes(`file${String(i)}`) && excerpt.includes(`body${String(i)}`),
      `第 ${i} 段必须来自第 ${i} 块：${excerpt}`);
  }
});

// ─── G2/G3：tool_use 入参的两种边角（循环引用 / 数组）─────────────────────────────────

test("#1156-G2 tool_use 的 input 是循环引用 ⇒ 不产 unit、绝不抛（fail-closed）", async () => {
  /** @type {any} */ const circular = { name: "loop" };
  circular.self = circular;
  const rows = [{
    round: 1, roundKey: "r:round:1",
    messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "exec", input: circular }] }],
  }];
  // `Z*` 能匹配空串：只要产出任何 unit（哪怕空串）就会冒出一条命中。
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "Z*" } }));
  assert.equal(r.status, "no_match", "循环引用取不到正文 ⇒ 不产 unit（不抛、不造文本）");
  assert.equal(r.matchCount, 0);

  const slices = collectRoundMessagesInRange(rows, 1, 1);
  assert.equal(slices.length, 1);
  assert.equal(slices[0].text, "", "序列化失败不得贡献任何正文");
  assert.deepEqual(slices[0].unitRanges, [], "没有 unit ⇒ 区间表为空");
});

test("#1156-G3 tool_use 的 input 是数组 ⇒ JSON.stringify(input) 一个 unit，可命中", async () => {
  const input = [{ q: "ARR_MARK_1156" }, "second"];
  const rows = [{
    round: 2, roundKey: "r:round:2",
    messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "exec", input }] }],
  }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "ARR_MARK_1156" } }));
  assert.equal(r.status, "found", "数组入参也必须可搜（同一 stringify 分支）");
  const serialized = JSON.stringify(input);
  assert.ok(serialized.includes(r.segments[0].excerpt), "excerpt 必须是序列化块的逐字切片");
  assert.ok(r.segments[0].excerpt.includes('"q":"ARR_MARK_1156"'));
});

// ─── G4：recall_ask 工具入口 + context.recallScanOnly ⇒ 穷尽式 ─────────────────────────

test("#1156-G4 recall_ask 带 context.recallScanOnly=true ⇒ 走穷尽式（grepCalls=0 / sliceCalls>=1）", async () => {
  const rows = [{
    kind: "message", round: 1, seq: 0, dedupKey: "msg-row:1:0",
    messages: [{ role: "user", content: [{ type: "text", text: "alpha NEEDLE_1156 tail" }] }],
  }];
  const { provider, requests } = makeProvider([
    { candidates: [{ round: 1, snippet: "NEEDLE_1156" }] },
    { answer: "找到 NEEDLE_1156", refs: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [6, 17] }] },
  ]);
  const env = JSON.parse(await createRecallAskTool({ readLedgerRows: () => rows }).executeTool({
    name: "recall_ask",
    input: { question: "找 NEEDLE_1156", fromRound: 1, toRound: 1 },
    context: { recallProvider: provider, recallScanOnly: true },
  }));
  assert.equal(env.status, "found", `穷尽式路径必须给出 found：${JSON.stringify(env).slice(0, 300)}`);
  assert.equal(env.grepCalls, 0, "穷尽式不给 grep 工具（scanOnly 的分派必须真的走到 runRecallExhaustive）");
  assert.ok(env.sliceCalls >= 1, "穷尽式按块 MAP 读取（sliceCalls = 块数）");
  assert.equal(env.recallCalls, env.sliceCalls + 1, "recallCalls = 块数 + 1（MAP 全块 + REDUCE）");
  assert.ok(env.evidenceCount >= 1, "合法 ref 必须落成 evidenceRef");
  assert.ok(requests.length >= 2, "MAP + REDUCE 至少两次模型调用");
});

// ─── G5：grep 半刀切的最后一行不得记 shown ────────────────────────────────────────────

/** 等长块（`PING` 居块中 ⇒ 上下文两侧各 40 字都装得下），使 grep 渲染必然超外层截断顶。 */
const blockText = (/** @type {number} */ i) => `BLK${String(i).padStart(3, "0")} ${"x".repeat(60)} PING ${"x".repeat(60)}`;
const manyBlocks = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({
  type: "tool_result", tool_use_id: `t${String(i)}`, content: blockText(i),
}));

test("#1156-G5 grep 渲染被外层截断：被半刀切的最后一行也不得记 shown（首行仍可引用）", async () => {
  const rows = [{
    kind: "message", round: 1, seq: 0, dedupKey: "msg-row:1:0",
    messages: [{ role: "user", content: manyBlocks(200) }],
  }];
  const folds = collectRoundMessagesInRange(rows, 1, 1);

  // 第一步：跑一次 grep，从下一次请求里读出**模型实际看到的**可见文本（外层那一刀之后）。
  const probe = makeProvider([{ tool: "grep", pattern: "PING" }, { answer: "", refs: [] }]);
  await runSub(probe.provider, folds);
  const visible = lastResultOf(probe.requests[1]);
  const lines = visible.split("\n");
  const lastLine = lines[lines.length - 1];
  assert.ok(!lastLine.endsWith("」"), `夹具前提：最后一行必须被半刀切（实得尾 30 字：${lastLine.slice(-30)}）`);
  const cut = lastLine.match(/charRange=\[(\d+),(\d+)\]/);
  assert.ok(cut, `被切半的行仍带着它的 charRange（切点在 charRange 之后）：${lastLine.slice(0, 120)}`);
  const cutStart = Number(cut[1]);
  const cutEnd = Number(cut[2]);
  const firstLine = lines[0];
  const first = firstLine.match(/charRange=\[(\d+),(\d+)\]/);
  assert.ok(first, `第一行必须完整可见并带 charRange：${firstLine.slice(0, 120)}`);
  const firstStart = Number(first[1]);
  const firstEnd = Number(first[2]);

  // 第二步：被半刀切的那条 ⇒ 不得放行（方向安全：宁少不假）。
  const cutRun = makeProvider([
    { tool: "grep", pattern: "PING" },
    { answer: "半截那行", refs: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [cutStart, cutEnd] }] },
  ]);
  const resCut = await runSub(cutRun.provider, folds);
  assert.notEqual(resCut.status, "found", "半刀切的行没完整展示 ⇒ ref 不得放行");
  assert.ok((resCut.pointerRejections ?? []).some((/** @type {any} */ r) => String(r.reason).includes("未展示")),
    `拒收原因必须是「未展示」：${JSON.stringify(resCut.pointerRejections)}`);

  // 正向对照：第一行完整可见 ⇒ 照旧放行。
  const okRun = makeProvider([
    { tool: "grep", pattern: "PING" },
    { answer: "首行", refs: [{ round: 1, row_key: "msg-row:1:0", msg_seq: 0, charRange: [firstStart, firstEnd] }] },
  ]);
  const resOk = await runSub(okRun.provider, folds);
  assert.equal(resOk.status, "found", `完整可见的首行必须放行：${JSON.stringify(resOk).slice(0, 300)}`);
});

// ─── G6：正则 pattern 在 unit 模式下逐 unit 匹配 ─────────────────────────────────────

test("#1156-G6 正则 pattern 在 unit 模式：多 unit 命中各报一条、跨块合成串不命中", async () => {
  const rows = [{
    kind: "message", round: 1, seq: 0, dedupKey: "msg-row:1:0",
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "ALPHA_END" },
        { type: "tool_result", tool_use_id: "t", content: "BETA_START PING" },
      ],
    }],
  }];
  // 夹具前提：合成串里确实存在跨块子串（旧实现整行匹配会命中它）。
  const slices = collectRoundMessagesInRange(rows, 1, 1);
  assert.equal(slices[0].text, "ALPHA_ENDBETA_START PING");
  assert.deepEqual(slices[0].unitRanges, [[0, 9], [9, 24]]);

  // 跨块正则（`END.*BETA` 只在合成串上成立）⇒ no_match。
  const cross = makeProvider([{ tool: "grep", pattern: "END.*BETA" }, { answer: "", refs: [] }]);
  await runSub(cross.provider, collectRoundMessagesInRange(rows, 1, 1));
  const crossVisible = lastResultOf(cross.requests[1]);
  assert.ok(crossVisible.includes("→ no_match"), `跨块正则不得命中：${crossVisible.slice(0, 300)}`);

  // 正则 `P[I]NG` 在两个 unit 里都能命中（第二块命中；第一块无 PING）——逐 unit 各报一条。
  const both = [{
    kind: "message", round: 1, seq: 0, dedupKey: "msg-row:1:0",
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "one PING here" },
        { type: "tool_result", tool_use_id: "t", content: "two PING there" },
      ],
    }],
  }];
  const hit = makeProvider([{ tool: "grep", pattern: "P[I]NG" }, { answer: "", refs: [] }]);
  await runSub(hit.provider, collectRoundMessagesInRange(both, 1, 1));
  const hitVisible = lastResultOf(hit.requests[1]);
  const ranges = new Set(hitVisible.match(/charRange=\[\d+,\d+\]/g) ?? []);
  assert.equal(ranges.size, 2, `两个 unit 各报一条（不同 charRange）：${[...ranges]}`);
  assert.ok(ranges.has("charRange=[4,8]"), `第一块命中坐标：${[...ranges]}`);
  assert.ok(ranges.has("charRange=[17,21]"), `第二块命中坐标（全局偏移）：${[...ranges]}`);
});
