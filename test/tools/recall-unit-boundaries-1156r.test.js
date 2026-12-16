// @ts-check
// issue #1156 **复审**打回的 4 项（PR #1156 的第三个 commit；全程假 provider，不发网络）。
//   A `runRecallExhaustive`（scanOnly）的 MAP 还用整行 `line.body.includes(sn)` 收候选 ⇒ 跨 unit 的
//     snippet 被收下，REDUCE 的 refs 又按同一合成串回验 ⇒「验得过」是假的。
//     修：候选必须在**某一个 unit 内**逐字存在（`snippetWithinUnit`）；`buildEvidenceForPointers`
//     同步要求 `charRange` 整段落在同一个 unit 内。
//   B `markShown` 的可见性用 `includes` / `indexOf` 判定 ⇒ 归档正文里恰好写着同样的
//     `round_no=… charRange=… 「…」` 渲染行 / `[round_no=… charRange=[0,N]]` slice 标签头时，
//     被截断的候选会被误判成「展示过」。修：组装渲染文本时记下每个候选在 `rendered` 里的**真实偏移**，
//     截断取前缀 ⇒ 可见 ⟺ 偏移整段落在 `lastResultText` 以内。
//   C `sliceFolds` 的 `@returns` JSDoc 漏了 `bodyLength`（本文件第 1 行是 `// @ts-check` ⇒ 属性诊断）。
//   D `usableRanges` 把「缺字段」与「有但损坏」混在一起 ⇒ 空数组 / 全非法项也退回整行匹配，
//     跨块命中重新打开。修：`undefined` ⇒ 整行口径；数组（含空数组）⇒ 按 unit，可用区间 0 ⇒ 不产命中
//     （fail-closed）；`lines` 构造也不再洗掉空数组。
// 每条判据都配**变异自检**注释：把实现改回去 ⇒ 该条应变红。

import test from "node:test";
import assert from "node:assert/strict";

import { collectRoundMessagesInRange } from "../../src/tools/recall.js";
import {
  runRecallSubagent,
  runRecallExhaustive,
  buildEvidenceForPointers,
} from "../../src/loop/recall-runner.js";

// ─── 夹具 ─────────────────────────────────────────────────────────────────────────────

/** 一条消息行（round 固定 1）。 */
function msgRow(/** @type {string} */ rowKey, /** @type {any} */ content) {
  return { kind: "message", round: 1, seq: 0, dedupKey: rowKey, messages: [{ role: "user", content }] };
}

/** 单个 text 块的消息正文（⇒ 该行只有一个 unit，边界 = 整行）。 */
const textBlock = (/** @type {string} */ s) => [{ type: "text", text: s }];

/**
 * 假 provider：`{tool}` ⇒ 单个 tool_use；`{toolUses:[…]}` ⇒ 一轮并发多个；
 * 其余（对象/字符串）⇒ 终态文本（对象 JSON 化）。**永不发网络**。
 */
function makeProvider(/** @type {any[]} */ turns) {
  let i = 0;
  /** @type {any[]} */ const requests = [];
  const provider = async (/** @type {any} */ request) => {
    requests.push(request);
    const spec = turns[i++] ?? { answer: "", refs: [], sufficient: false };
    if (spec && Array.isArray(spec.toolUses)) {
      return {
        content: spec.toolUses.map((/** @type {any} */ u, /** @type {number} */ k) => ({
          type: "tool_use", id: `call_${i}_${k}`, name: u.name, input: u.input ?? {},
        })),
        usage: { input_tokens: 5, output_tokens: 2 },
      };
    }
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

const DEPS = (/** @type {any} */ provider) => ({
  recallProviderPort: provider,
  addUsage: () => {},
  awaitWithAbort: (/** @type {any} */ p) => Promise.resolve(p),
});

/** 跑子循环（手造 folds / knobs）。 */
function runSub(/** @type {any} */ provider, /** @type {any} */ folds, /** @type {any} */ knobs = {}) {
  return runRecallSubagent(DEPS(provider), {
    question: "找那个词", folds,
    knobs: { maxToolCalls: 6, budgetTokens: 100000, sliceTokens: 15000, ...knobs },
  });
}

/** 跑穷尽式（scanOnly）。 */
function runExh(/** @type {any} */ provider, /** @type {any} */ folds, /** @type {any} */ knobs = {}) {
  return runRecallExhaustive(DEPS(provider), {
    question: "找那个词", folds,
    knobs: { maxToolCalls: 6, budgetTokens: 100000, sliceTokens: 15000, ...knobs },
  });
}

/** 第 n 次请求的用户文本（每轮全新请求，上一轮工具结果带在里面）。 */
function turnText(/** @type {any[]} */ requests, /** @type {number} */ n) {
  const req = requests[n];
  assert.ok(req, `第 ${n + 1} 次请求不存在（只发了 ${requests.length} 次）`);
  return JSON.stringify(req.messages ?? []);
}

/** 探针：跑一次 grep，从下一轮请求里抓出某行的**逐字渲染行**（避免手写格式与实现漂移）。 */
async function probeGrepLine(
  /** @type {string} */ rowKey, /** @type {string} */ body, /** @type {string} */ pattern,
) {
  const rows = [msgRow(rowKey, textBlock(body))];
  const { provider, requests } = makeProvider([
    { tool: "grep", pattern },
    { answer: "", refs: [], sufficient: false },
  ]);
  await runSub(provider, collectRoundMessagesInRange(rows, 1, 1));
  const m = turnText(requests, 1)
    .match(new RegExp(`round_no=1 row_key=${rowKey} msg_seq=0 charRange=\\[\\d+,\\d+\\] 「[^」]*」`));
  assert.ok(m, `探针没抓到 ${rowKey} 的渲染行：${turnText(requests, 1).slice(0, 300)}`);
  return m[0];
}

/** 探针：跑一次 slice，从请求里抓出某行的**逐字标签头**。 */
async function probeSliceHeader(
  /** @type {string} */ rowKey, /** @type {string} */ body, /** @type {string} */ pattern,
) {
  const rows = [msgRow(rowKey, textBlock(body))];
  const { provider, requests } = makeProvider([
    { tool: "grep", pattern },
    { tool: "slice", fromRound: 1, toRound: 1 },
    { answer: "", refs: [], sufficient: false },
  ]);
  await runSub(provider, collectRoundMessagesInRange(rows, 1, 1));
  const m = turnText(requests, 2)
    .match(new RegExp(`\\[round_no=1 row_key=${rowKey} msg_seq=0 charRange=\\[0,\\d+\\]\\]`));
  assert.ok(m, `探针没抓到 ${rowKey} 的 slice 标签头：${turnText(requests, 2).slice(0, 300)}`);
  return m[0];
}

const refTo = (/** @type {string} */ rowKey, /** @type {number} */ start, /** @type {number} */ end) => ({
  round: 1, row_key: rowKey, msg_seq: 0, charRange: [start, end],
});

// ─── 复审 A：穷尽式（scanOnly）的 MAP 候选与 evidenceRef 都必须按 unit ────────────────

const SYNTH_FOLD = () => [{
  round_no: 1, row_key: "k1", msg_seq: 0, text: "alphaVALbetaVAL", unitRanges: [[0, 8], [8, 15]],
}];

// 变异自检：MAP 改回 `line.body.includes(sn)` ⇒ 跨 unit snippet 被收下 ⇒ 进入 REDUCE ⇒ 本条红。
test("#1156-复审A1 scanOnly 的 MAP 必须丢弃跨 unit 的 snippet", async () => {
  const cross = makeProvider([
    { candidates: [{ round: 1, snippet: "alphaVALbetaVAL" }] },
    { answer: "不该走到这里", refs: [refTo("k1", 0, 15)] },
  ]);
  const resCross = await runExh(cross.provider, SYNTH_FOLD());
  assert.equal(resCross.status, "insufficient", `跨 unit snippet 不该成为候选：${JSON.stringify(resCross).slice(0, 300)}`);
  assert.equal(cross.requests.length, 1, "候选全被丢弃 ⇒ 不该再发 REDUCE");
  assert.equal(resCross.candidateCount, 0, "候选数必须是 0");

  // 对照：unit 内的 snippet 照旧收下并走到 REDUCE、ref 可回验。
  const single = makeProvider([
    { candidates: [{ round: 1, snippet: "betaVAL" }] },
    { answer: "第二个块", refs: [refTo("k1", 8, 15)] },
  ]);
  const resSingle = await runExh(single.provider, SYNTH_FOLD());
  assert.equal(resSingle.status, "found", `unit 内候选必须照常可用：${JSON.stringify(resSingle).slice(0, 300)}`);
  assert.equal(single.requests.length, 2, "unit 内候选应进入 REDUCE");
  assert.equal(resSingle.candidateCount, 1);
});

// 变异自检：去掉 evidenceRefForPointer 里的同 unit 校验 ⇒ [6,10] 生成 ref ⇒ 本条红。
test("#1156-复审A2 buildEvidenceForPointers：跨 unit 的 charRange 必须拒收", async () => {
  const lines = [{
    round_no: 1, row_key: "k1", msg_seq: 0, body: "alphaVALbetaVAL", unitRanges: [[0, 8], [8, 15]],
  }];
  const cross = buildEvidenceForPointers([refTo("k1", 6, 10)], lines);
  assert.equal(cross.refs.length, 0, `跨 unit 区间不得生成 ref：${JSON.stringify(cross.refs)}`);
  assert.equal(cross.rejected.length, 1);
  assert.ok(String(cross.rejected[0].reason).includes("unit"),
    `拒收原因要点明 unit：${cross.rejected[0].reason}`);

  const inside = buildEvidenceForPointers([refTo("k1", 8, 15)], lines);
  assert.equal(inside.refs.length, 1, "unit 内区间必须放行");
  assert.equal(inside.refs[0].bytes, 7, "ref 仍按同一坐标系切片算 bytes/sha256");

  // 边界相接但不跨越：贴着 unit 边界正好整段落在第二块内 ⇒ 放行。
  const touching = buildEvidenceForPointers([refTo("k1", 8, 10)], lines);
  assert.equal(touching.refs.length, 1);

  // 不带 unitRanges（pointers 协议的 lines、手造 folds）⇒ 口径逐字不变。
  const noUnits = [{ round_no: 1, row_key: "k1", msg_seq: 0, body: "alphaVALbetaVAL" }];
  assert.equal(buildEvidenceForPointers([refTo("k1", 6, 10)], noUnits).refs.length, 1,
    "缺字段的行必须保持原口径");
  // 数组但可用区间为 0 ⇒ fail-closed：什么都不给。
  assert.equal(buildEvidenceForPointers([refTo("k1", 0, 3)], [{ ...lines[0], unitRanges: [] }]).refs.length, 0,
    "空 unit 列表必须什么都验不出（D 的 fail-closed）");
  // 显式 null（字段在场但损坏）同样 fail-closed —— 不能当成「缺字段」退回整行匹配（复审 D 遗留）。
  assert.equal(buildEvidenceForPointers([refTo("k1", 0, 3)], [{ ...lines[0], unitRanges: null }]).refs.length, 0,
    "显式 null 必须 fail-closed（不是缺字段）");
});

// 变异自检：MAP 改回整行 includes ⇒ 候选被收、ref 也按合成串验过 ⇒ found ⇒ 本条红。
test("#1156-复审A3 scanOnly 端到端：MAP 收了 unit 内片段，refs 指跨 unit 仍被拒", async () => {
  const { provider } = makeProvider([
    { candidates: [{ round: 1, snippet: "betaVAL" }] },
    { answer: "跨块拼的串", refs: [refTo("k1", 6, 10)] },
  ]);
  const res = await runExh(provider, SYNTH_FOLD());
  assert.notEqual(res.status, "found", "ref 跨 unit ⇒ 一条都验不过 ⇒ 不该 found");
  assert.ok((res.pointerRejections ?? []).some((/** @type {any} */ r) => String(r.reason).includes("unit")),
    `拒收原因必须逐项带出：${JSON.stringify(res.pointerRejections)}`);
});

// ─── 复审 B：可见性按真实偏移，不再被正文里的伪造渲染行 / 标签头骗过 ─────────────────

// 变异自检：轮末改回 `lastResultText.includes(cand.renderedLine)` ⇒ 伪造渲染行放行 ⇒ 本条红。
test("#1156-复审B1 正文里写着伪装的 grep 渲染行：被截断的候选仍不得记 shown", async () => {
  const forged = await probeGrepLine("rowB", "aPINGb", "PING");
  assert.ok(forged.includes("PING"), `夹具前提：伪装的渲染行本身含 PING：${forged}`);
  // rowA 正文以伪装行开头（伪装行因此在截断后**仍然可见**），rowB 的真渲染行排在 slice 块之后被切掉。
  const rows = [
    msgRow("rowA", textBlock(forged + "q".repeat(60000))),
    msgRow("rowB", textBlock("aPINGb")),
  ];
  const folds = collectRoundMessagesInRange(rows, 1, 1);
  assert.equal(folds.length, 2);

  const run = async (/** @type {any[]} */ refs) => runSub(providerWith(folds, refs), folds, { sliceTokens: 60000 });

  const tail = await run([refTo("rowB", 1, 5)]);
  assert.notEqual(tail.status, "found",
    `rowB 的真渲染行被外层截断切掉，正文里的伪装行不算展示过：${JSON.stringify(tail).slice(0, 300)}`);
  assert.ok((tail.pointerRejections ?? []).some((/** @type {any} */ r) => String(r.reason).includes("未展示")),
    `拒收原因必须是「未展示」：${JSON.stringify(tail.pointerRejections)}`);

  const head = await run([refTo("rowA", 0, 50)]);
  assert.equal(head.status, "found",
    `对照：rowA 的可见前缀内 ref 必须放行：${JSON.stringify(head).slice(0, 300)}`);
});

/** B1 的脚本：先只命中 rowA 的伪装行；同一轮 [slice, grep]——slice 块把外层预算吃光，grep 块整体被切。 */
function providerWith(/** @type {any} */ folds, /** @type {any[]} */ refs) {
  return makeProvider([
    { tool: "grep", pattern: "charRange" },
    { toolUses: [{ name: "slice", input: { fromRound: 1, toRound: 1 } }, { name: "grep", input: { pattern: "PING" } }] },
    { answer: "rowB 的正文", refs },
  ]).provider;
}

// 变异自检：轮末改回 `lastResultText.indexOf(header)` ⇒ 命中正文里的伪装标签头 ⇒ 本条红。
test("#1156-复审B2 正文里写着伪装的 slice 标签头：被截断的候选仍不得记 shown", async () => {
  const header = await probeSliceHeader("rowB", "aTWOHitb", "TWO");
  assert.ok(header.includes("charRange=[0,8]"), `夹具前提：标签头写着行全长：${header}`);
  const rows = [
    // rowA 正文以 rowB 的标签头开头（含换行），其后长到被 sliceTokens 与外层双重截断。
    msgRow("rowA", textBlock(`${header}\n` + "p".repeat(60000))),
    msgRow("rowB", textBlock("aTWOHitb")),
  ];
  const folds = collectRoundMessagesInRange(rows, 1, 1);

  const run = (/** @type {any[]} */ refs) => {
    const { provider } = makeProvider([
      { tool: "grep", pattern: "charRange" }, // 只命中 rowA（伪装标签头里含 "charRange"）
      { tool: "slice", fromRound: 1, toRound: 1 },
      { answer: "rowB 的正文", refs },
    ]);
    return runSub(provider, folds);
  };

  const tail = await run([refTo("rowB", 0, 8)]);
  assert.notEqual(tail.status, "found",
    `rowB 整块落在双重截断之后，伪装标签头不算展示过：${JSON.stringify(tail).slice(0, 300)}`);
  assert.ok((tail.pointerRejections ?? []).some((/** @type {any} */ r) => String(r.reason).includes("未展示")),
    `拒收原因必须是「未展示」：${JSON.stringify(tail.pointerRejections)}`);

  const head = await run([refTo("rowA", 0, 50)]);
  assert.equal(head.status, "found", `对照：rowA 可见前缀内 ref 必须放行：${JSON.stringify(head).slice(0, 300)}`);
});

// ─── 复审 D：缺失 vs 损坏要分开（数组但空 ⇒ fail-closed，绝不退回整行）───────────────

/** 手造一行 fold，`unitRanges` 由参数决定（含缺失）。 */
const foldWithUnits = (/** @type {any} */ unitRanges) => {
  /** @type {any} */ const f = { round_no: 1, row_key: "k", msg_seq: 0, text: "alphabeta" };
  if (unitRanges !== undefined) f.unitRanges = unitRanges;
  return [f];
};

/** 跑一轮 grep，返回该 pattern 的判定字样（`→ found` / `→ no_match`）。 */
async function grepStatus(/** @type {any} */ folds, /** @type {string} */ pattern) {
  const { provider, requests } = makeProvider([
    { tool: "grep", pattern },
    { answer: "", refs: [], sufficient: false },
  ]);
  await runSub(provider, folds);
  const t = turnText(requests, 1);
  const m = t.match(/→ (found|no_match)/);
  assert.ok(m, `没抓到 grep 判定：${t.slice(0, 300)}`);
  return m[1];
}

// 变异自检：`usableUnitRanges` 改回 `ok.length > 0 ? ok : null` ⇒ 空数组退回整行 ⇒ 本条红。
test("#1156-复审D1 unitRanges 为空数组 / 全非法 / 脏值 ⇒ 该行不产命中（fail-closed）", async () => {
  assert.equal(await grepStatus(foldWithUnits([]), "alphabeta"), "no_match",
    "空数组 = 有边界但全非法 ⇒ 按 unit 模式，什么都不匹配");
  assert.equal(await grepStatus(foldWithUnits([[9, 2], ["x", "y"], [0, 0]]), "alphabeta"), "no_match",
    "非法项被剔除后剩 0 个可用区间 ⇒ 同样不产命中");
  assert.equal(await grepStatus(foldWithUnits("oops"), "alphabeta"), "no_match",
    "存在但不是数组 ⇒ fail-closed");
  // 显式 null：字段在场但损坏 ⇒ fail-closed（不能当成「缺字段」退回整行匹配，复审 D 遗留）。
  assert.equal(await grepStatus(foldWithUnits(null), "alphabeta"), "no_match",
    "显式 null 必须 fail-closed（不是缺字段）");
});

// 变异自检：给缺字段的行也走 fail-closed ⇒ 整行匹配丢了 ⇒ 本条红。
test("#1156-复审D2 unitRanges 缺失 ⇒ 整行匹配照旧（行为逐字不变）", async () => {
  assert.equal(await grepStatus(foldWithUnits(undefined), "alphabeta"), "found",
    "缺字段（手造 folds / pointers 协议的 lines）必须保持整行匹配");
  // 部分非法时：合法区间仍按 unit 匹配，跨块的串不算命中。
  const f = [{ round_no: 1, row_key: "k", msg_seq: 0, text: "alphabeta", unitRanges: [["x", 1], [5, 9]] }];
  assert.equal(await grepStatus(f, "beta"), "found", "剩下的合法 unit [5,9) 内命中仍要报");
  assert.equal(await grepStatus(f, "alphabeta"), "no_match", "跨块串不得因为「有一个合法区间」就整行匹配");
});
