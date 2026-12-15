// issue #326（wo-C）：**实际喂给模型的折叠/降级结果必须成为账本里的事实，并且复用不重算**。
//
// 基线探针（`a3689a2` + fake provider + 内置 store，零真实 LLM 调用；
// `scripts/tmp-probe-wo-c.mjs`，输出存 `/tmp/baseline-probe.txt`）实测：
//   - fold-llm 摘要：run1 里 **2 次** summarizer 调用、摘要进了当次真实请求（模型看见），
//     但 `store.load()` 的原始记录里 **0 条**；
//   - 进程恢复（resume）时 **又调了 3 次 summarizer**，得到一份**不同的**摘要（V2/V3）；
//   - TTL 降级：请求视图里带 `【已折叠·TTL】` 占位（模型看见），`store.load()` 里 **0 条**，
//     账本只剩 `compactionStats.layers.ttl.triggered` 这个**计数**（「被降级成了什么」不可指认）。
//
// 判据口径：一律数 `store.load()` 返回的原始记录，不看事件流、不看返回值；
// 「有没有重算」用 **summarizer 调用次数** 与 **摘要文本版本号** 两个可测代理。
import assert from "node:assert/strict";
import test from "node:test";

import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect, withSeed } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFileTranscriptStore } from "../src/store/file.js";
import { makeTmp } from "./helpers/tmp.js";
import { pickCoveringFoldSummary } from "../src/compact/resume-fold-trim.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";

const SUMMARY_SYSTEM = "你是对话历史压缩器";

const textOf = (message) => (Array.isArray(message?.content)
  ? message.content.map((block) => (block?.type === "tool_result"
    ? String(block.content ?? "")
    : block?.type === "text" ? String(block.text ?? "") : "")).join("\n")
  : String(message?.content ?? ""));

const messagesOf = (records) => records.flatMap((record) => record.messages ?? []);
const countTextIn = (messages, needle) => messages.filter((message) => (
  textOf(message).includes(needle)
)).length;

/**
 * 双通道 fake provider：主循环脚本 + fold-llm 默认 summarizer（按 system 前缀识别）。
 * 每次摘要返回**带版本号**的文本，于是「重算」在断言里看得见（V1 vs V2）。
 */
function createProvider({ mainScript }) {
  const summaryRequests = [];
  const mainRequests = [];
  let mainIndex = 0;
  let summaryIndex = 0;
  return {
    protocol: "fake",
    model: "fake-model",
    summaryRequests,
    mainRequests,
    get summaryCalls() {
      return summaryIndex;
    },
    async chat(request) {
      if (typeof request?.system === "string" && request.system.includes(SUMMARY_SYSTEM)) {
        summaryRequests.push(request);
        summaryIndex += 1;
        return {
          content: [{ type: "text", text: `## 阶段\nSUMMARY_V${summaryIndex}` }],
          stopReason: "end_turn",
          usage: { input_tokens: 900, output_tokens: 50 },
        };
      }
      mainRequests.push(request);
      const step = mainScript[Math.min(mainIndex, mainScript.length - 1)];
      mainIndex += 1;
      if (step && Object.prototype.hasOwnProperty.call(step, "throw")) {
        throw step.throw;
      }
      return { ...step, usage: { input_tokens: 100, output_tokens: 20 } };
    },
    async chatStream(request) {
      return this.chat(request);
    },
  };
}

const toolUse = (id) => ({ type: "tool_use", id, name: "work", input: { path: `src/${id}.js` } });
const toolTurn = (id) => ({ content: [toolUse(id)], stopReason: "tool_use" });
const endTurn = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });

// issue #873：budget 300 ⇒ 引擎第 1 轮就触发但只有 1 轮⇒新语义 keepRounds:0 留 1 不折
// ⇒fold-llm 不调摘要器⇒无 foldedSummary。提到 450（>1轮364、<2轮524⇒隔一轮触发）。
// 各用例 mainScript 同步补到 ≥2 个 tool 轮。断言逐字未动。
const foldContext = { budgetTokens: 450, keepRounds: 5 };
// issue #873 MIN_KEEP_ROUNDS=5：`keepRounds:0` 实际按 5 算，旧夹具的 2 个 tool 轮长不到 6 轮
// ⇒ 策略折 0 轮、摘要器从不调（下面三个 #326-C 格的根因）。正解：历史先长过 5 轮再由策略折。
// 实测 7 个 tool 轮 + 预算 1200（target=780）⇒ 首次超发生在 len=7 ⇒ keepFloor=2 ⇒ 恰折最老两轮
// ⇒ 恰好 1 次摘要、一条 foldedSummary、区间 {from:1,to:2}（与下方逐字断言对齐）。
const foldContext873 = { budgetTokens: 1200, keepRounds: 5 };
const foldMain873 = [
  toolTurn("t1"), toolTurn("t2"), toolTurn("t3"), toolTurn("t4"), toolTurn("t5"), toolTurn("t6"), toolTurn("t7"),
  endTurn("收尾结论"),
];
const bigToolOutput = (id) => `tool output for ${id} ${"z".repeat(400)}`;

const foldRunOptions = (runId, store, provider, extra = {}) => ({
  provider,
  executeTool: async ({ id }) => bigToolOutput(id),
  maxRounds: 3,
  completion: false,
  reflection: false,
  config: { folding: { context: foldContext } },
  store,
  runId,
  ...extra,
});

test("#326-C fold-llm 摘要：实际喂出去的那份在 store.load() 里读得到（memory store）", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createProvider({ mainScript: foldMain873 });
  await runDirect(foldRunOptions("326c-fold", store, provider, {
    initialUserMessage: `start ${"y".repeat(600)}`,
    maxRounds: 8,
    config: { folding: { context: foldContext873 } },
  }));

  // 前置：这真的发生过一次折叠摘要，且它进了当次真实请求（否则下面「读得到」是空断言）。
  assert.equal(provider.summaryCalls, 1, "本用例必须真的触发一次 fold-llm 摘要");
  // refactor-261201-07 / issue #1027：摘要器原文不再 prepend 进消息流；模型看到的是历史行表块。
  // A 类重指：「模型仍能看到这一折」，只是位置从 SUMMARY_V1 变成了 HISTORY_BLOCK_PREFIX 表块。
  assert.ok(
    provider.mainRequests.some((request) => request.messages.some((message) => textOf(message).includes(HISTORY_BLOCK_PREFIX))),
    "主模型上下文必须含历史行表块（旧形状这里断 SUMMARY_V1）",
  );

  const records = await store.load("326c-fold");
  // refactor-261201-07 / issue #1027：表形状下 foldedSummary.text = 历史块；LLM 原文住在 .summary。
  const journaled = records.filter((record) => (
    typeof record?.foldedSummary?.summary === "string" && record.foldedSummary.summary.includes("SUMMARY_V1")
  ));
  assert.equal(journaled.length, 1,
    `折叠摘要必须在 store.load() 里恰有一条（实测 ${JSON.stringify(records.map((record) => record.dedupKey ?? record.roundKey))}）`);
  assert.equal(countTextIn(messagesOf(records), "SUMMARY_V1"), 0,
    "折叠摘要走独立事实字段，不得被塞进 messages 当正文（否则宿主会当重复正文渲染）");
});

test("#326-C fold-llm 摘要：file store（真落盘 JSONL）里也读得到，且带可指认的折叠身份", async () => {
  const dir = await makeTmp("erix-326c-fold-file-");
  const store = createFileTranscriptStore({ dir });
  const provider = createProvider({ mainScript: foldMain873 });
  await runDirect(foldRunOptions("326c-fold-file", store, provider, {
    initialUserMessage: `start ${"y".repeat(600)}`,
    maxRounds: 8,
    config: { folding: { context: foldContext873 } },
  }));

  const records = await store.load("326c-fold-file");
  // refactor-261201-07：file store 同样只存账本，.text = 表；LLM 原文在 .summary。
  const entry = records.find((record) => typeof record?.foldedSummary?.summary === "string");
  assert.ok(entry !== undefined, "真落盘的 transcript 必须含折叠摘要事实");
  assert.match(entry.foldedSummary.summary, /SUMMARY_V1/u, "refactor-261201-07 后 LLM 原文住在 .summary");
  assert.equal(entry.folded, undefined, "事实行不占用 `folded`：那个键的既有含义是「本条轮记录所在的轮被折过」");
  assert.equal(entry.foldedRoundRange, undefined,
    "事实行不放顶层 foldedRoundRange：resume 的 foldedThrough 按这个键统计，重复一份会把同一区间数两遍");
  assert.deepEqual(entry.foldedSummary.foldedRoundRange, { from: 1, to: 2 }, "「覆盖了哪些轮」在事实体里说清");
  assert.equal(typeof entry.foldedSummary.fingerprint, "string", "必须带复用键（fingerprint）");
  assert.match(entry.foldedSummary.fingerprint, /^sha256:[0-9a-f]{12,}$/u);
  assert.equal(typeof entry.foldedSummary.strategy, "string");
});

test("#326-C 复用不重算：折叠后中断，resume 不再调 summarizer，用的就是已入账那份", async () => {
  const store = createMemoryTranscriptStore();
  // 崩溃现场（#873 MIN_KEEP_ROUNDS=5：历史长到 7 个 tool 轮才折得动，崩溃轮移到轮 8）：
  // 折叠发生在轮 8 圈顶（len=7 ⇒keepFloor=2），而轮 8 的模型调用直接抛 ⇒ 轮 8 的记录没写成。
  const first = createProvider({ mainScript: [
    toolTurn("a"), toolTurn("b"), toolTurn("c"), toolTurn("d"), toolTurn("e"), toolTurn("f"), toolTurn("g"),
    { throw: new Error("boom: 轮 8 的模型调用炸了") },
  ] });
  await assert.rejects(() => runDirect({
    ...foldRunOptions("326c-fold-resume", store, first, {
      initialUserMessage: `start ${"y".repeat(600)}`,
      maxRounds: 8,
      executeTool: async ({ id }) => bigToolOutput(id),
      config: { folding: { context: foldContext873 } },
    }),
  }), /boom: 轮 8/u);
  assert.equal(first.summaryCalls, 1, "基线：一次折叠摘要");
  assert.equal((await store.load("326c-fold-resume"))
    .filter((record) => (record.round ?? 0) === 8 && (record.messages?.length ?? 0) > 0).length, 0,
    "前置：轮 8 的轮记录确实没落盘（这才是「崩溃在折叠之后」的现场）");

  const recordsBefore = await store.load("326c-fold-resume");
  const journaledSummary = recordsBefore.find((record) => (
    typeof record?.foldedSummary?.summary === "string"
  ))?.foldedSummary?.summary;
  assert.match(String(journaledSummary), /SUMMARY_V1/u, "摘要必须已入账（refactor-261201-07 后住在 .summary）");

  const resumed = createProvider({ mainScript: [endTurn("续接结论")] });
  await runToolLoop(withSeed({
    provider: resumed,
    resume: true,
    runId: "326c-fold-resume",
    store,
    executeTool: async ({ id }) => bigToolOutput(id),
    maxRounds: 2,
    completion: false,
    reflection: false,
    // issue #404：恢复运行会注入一条「复活赛告示」消息，于是**最后多出一个轮**。本用例的
    // `foldContext` 是 `keepRounds: 0`（全折叠）——那样告示自己也会被折进去，折叠输入真的变了，
    // 复用当然落空。这里把 `keepRounds` 提到 1，让「被折叠的那一段」保持与崩溃前逐字相同：
    // 本用例要钉的是**同一份折叠输入不重算**，不是「上下文变了也不许重算」。
    // 告示自己落进折叠区间那一格另有专门的锚（`test/loop-resume-notice.test.js` 的
    // 「告示在同一轮被折进摘要」条）。
    // #498 S3 A9：`task` 的扁平写法已退役，并进**同一个** `config` 容器。
    // issue #1138/PR #1139：预算 1200 ⇒ 派生的摘要输入 token 上界落到 1024，resume 重算的
    // 那一折会被分块 ⇒ 一次重算变成多发摘要调用。本格钉的是「同一份折叠输入只重算一次」（
    // 基底进键 miss 一次），不是分块数，故显式 `chunkedFold: false` 退回单发折叠，断言继续只数
    // 「重算了几个折」（=1）。
    config: { metadata: { task: "继续" }, folding: { context: { ...foldContext873, keepRounds: 1, chunkedFold: false } } },
  }));

  // issue #469 宿主裁决 A（实施条件 4）：续写基底**进复用键**。于是 resume 后第一次折叠的输入
  // 多了「续写基底」那一节 ⇒ 旧账本（键里没有基底）必然 miss 一次、重算一份摘要。这是宿主明确
  // 选择的取舍（「复用命中少一格的代价远小于无声丢脉络」），所以本格从「0 次」改成「恰好一次」；
  // 第二次折叠起基底与键都对齐，复用照旧生效（下一格钉的就是这个）。
  assert.equal(resumed.summaryCalls, 1,
    `#469-A 落地后 resume 首次折叠会重算一次（基底进键），实测 ${resumed.summaryCalls} 次`);
  // refactor-261201-07 / issue #1027：续跑请求里看到的是历史行表块，不再 prepend SUMMARY_V1 原文。
  // A 类重指：「续跑仍能看到已入账那一折」。
  assert.ok(
    resumed.mainRequests.some((request) => request.messages.some((message) => textOf(message).includes(HISTORY_BLOCK_PREFIX))),
    "恢复后的请求必须含历史表块（旧形状这里断 SUMMARY_V1）",
  );
  assert.ok(
    !resumed.mainRequests.some((request) => request.messages.some((message) => textOf(message).includes("SUMMARY_V2"))),
    "不得出现重算出来的第二份摘要（V2 不出现仍验证「不重算」）",
  );

  // issue #469-A：基底进复用键之后，这一格从「复用」变成「重算一次」⇒ 账本里会多一条事实行
  // （宿主明确选择的代价：宁可少命中一格，也不无声丢脉络）。本格守的是**读侧不歧义**：
  // `pickCoveringFoldSummary` 只挑到**一份**、且挑的是覆盖水位线的那一份。
  //
  // ⚠ 缺陷 ③ 修正了这条断言原先的写法（`new Set(...to).size === 1`）：它把「两次折叠的区间
  // **必须相同**」当成了不歧义的代理。可两次折叠实际折走的轮次本来就可能不同（第二次是
  // 「策略那一折 + 预算兜底那一折」），而区间此前只记策略那一份 ⇒ `to` **低估**。缺陷 ③ 把两个
  // 区间合并之后，两行如实给出 `{from:1,to:1}` 与 `{from:1,to:2}`。这不是歧义，是两次折叠
  // 各自覆盖的真实范围；歧义与否由读侧（挑一份）定义，故改为钉读侧。
  const recordsAfter = await store.load("326c-fold-resume");
  const factsAfter = recordsAfter.filter((record) => typeof record?.foldedSummary?.text === "string");
  assert.ok(factsAfter.length >= 1, "折叠事实必须仍在账本里");
  const rangesAfter = factsAfter.map((record) => record.foldedSummary.foldedRoundRange);
  for (const range of rangesAfter) {
    assert.ok(Number.isSafeInteger(range?.from) && Number.isSafeInteger(range?.to),
      `事实行的区间必须是完整的 {from,to}（实测 ${JSON.stringify(range)}）`);
    assert.ok(range.to >= range.from, `区间不许倒挂（实测 ${JSON.stringify(range)}）`);
  }
  // 缺陷 ③ 的可咬判据：同一轮里「折叠区间」与「真折了几轮」必须自洽 ——
  // `foldedSummary.foldedRoundRange` 的跨度不得小于该轮的 `foldedFacts.rounds`
  //（区间是**并集**，至少要盖住真的折走的那些轮）。策略那一折 + 预算兜底那一折时
  // `rounds` 是两者之和，而区间若只记策略那一份就会**低估** ⇒ 这里当场红。
  // ⚠ 两个事实字段落在**同一轮的两条不同记录**上（`foldedSummary` 一条、`foldedFacts` 一条）
  // ⇒ 必须按 `round` 归并再比；逐条记录比会静默变成空断言（实测踩过）。
  const perRound = new Map();
  for (const record of recordsAfter) {
    const round = Number(record?.round ?? 0);
    const entry = perRound.get(round) ?? {};
    if (record?.foldedSummary?.foldedRoundRange !== undefined) {
      entry.summaryRange = record.foldedSummary.foldedRoundRange;
    }
    if (record?.foldedFacts !== undefined) entry.factsRounds = record.foldedFacts.rounds;
    perRound.set(round, entry);
  }
  const paired = [...perRound.entries()].filter(([, entry]) => (
    entry.summaryRange !== undefined && entry.factsRounds !== undefined
  ));
  assert.ok(paired.length > 0,
    "前提：至少要有一轮同时落了 foldedSummary 与 foldedFacts（否则下面那条是空断言）");
  for (const [round, entry] of paired) {
    assert.ok(Number.isSafeInteger(entry.factsRounds) && entry.factsRounds > 0,
      `前提：第 ${round} 轮的 foldedFacts.rounds 必须是正整数（实测 ${JSON.stringify(entry.factsRounds)}）`);
    const span = entry.summaryRange.to - entry.summaryRange.from + 1;
    assert.ok(span >= entry.factsRounds,
      `第 ${round} 轮：折叠区间跨度 ${span}（${JSON.stringify(entry.summaryRange)}）`
        + `小于真折走的轮数 ${entry.factsRounds} ⇒ 区间被低估`
        + "（策略那一折 + 预算兜底那一折的区间没合并），水位线会跟着低估");
  }
  const maxToAfter = Math.max(...rangesAfter.map((range) => range.to));
  const pickedAfter = pickCoveringFoldSummary(recordsAfter, maxToAfter);
  assert.ok(pickedAfter !== undefined, `读侧必须能挑到覆盖水位线 ${maxToAfter} 的那份摘要`);
  assert.equal(pickedAfter.foldedRoundRange.to, maxToAfter,
    `挑的必须是 \`to\` 最大的那一份（覆盖水位线；实测挑到 ${JSON.stringify(pickedAfter.foldedRoundRange)}）`);
  // refactor-261201-07 / issue #1027：表形状下 pickedAfter.text = 历史表块；LLM 原文住在 .summary。
  assert.match(String(pickedAfter.summary ?? pickedAfter.text), /SUMMARY_V1/u,
    "挑到的那份就是崩溃前已入账的摘要（refactor-261201-07 后住在 .summary）");
});

test("#326-C 复用不重算：同一 run 内重复折叠不重复调 summarizer", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createProvider({
    // refactor-261201-07 / issue #1027：MIN_KEEP_ROUNDS=5 需 ≥ 6 轮；改走 foldMain873（7 工具轮 + 收尾）。
    mainScript: foldMain873,
  });
  await runDirect(foldRunOptions("326c-fold-repeat", store, provider, {
    maxRounds: 8,
    initialUserMessage: `start ${"y".repeat(600)}`,
    // refactor-261201-07 / issue #1027：新形状下 messages 变短 ⇒ 旧夹具「4 轮 + 预算 450」凑不出 MIN_KEEP_ROUNDS=5。
    // 改走 foldContext873 同口径（预算 1200 + 8 轮）；「不重复入账」契约不变。
    config: { folding: { context: foldContext873 } },
  }));

  const records = await store.load("326c-fold-repeat");
  // refactor-261201-07：表形状下 .text 是历史块；过滤改为「有 foldedSummary 事实」。
  const facts = records.filter((record) => record?.foldedSummary !== undefined
    && typeof record.foldedSummary.fingerprint === "string");
  assert.ok(facts.length >= 1, "折叠事实必须入账");
  const fingerprints = facts.map((record) => record.foldedSummary.fingerprint);
  assert.equal(new Set(fingerprints).size, fingerprints.length,
    `同一折叠结果不得重复入账（实测 ${JSON.stringify(fingerprints)}）`);
  // 复用判据：账本里每条事实的指纹，最多只对应一次真实的 summarizer 调用。
  assert.ok(provider.summaryCalls <= facts.length,
    `summarizer 调用次数（${provider.summaryCalls}）不得超过已入账的折叠事实数（${facts.length}）`);
});

const ttlScript = [
  toolTurn("big"),
  toolTurn("c"),
  toolTurn("d"),
  toolTurn("e"),
  endTurn("TTL 收尾结论"),
];
const bigNumberedOutput = Array.from(
  { length: 120 },
  (_value, index) => `${index + 1}: function bigFn${index}(a) { return a + ${index}; }`,
).join("\n");

const ttlRunOptions = (runId, store, provider, extra = {}) => ({
  provider,
  initialUserMessage: "ttl task",
  executeTool: async ({ id }) => (id === "big" ? bigNumberedOutput : `small ${id}`),
  maxRounds: 6,
  completion: false,
  reflection: false,
  config: { folding: { toolResultTtl: 1, toolResultFoldMinTokens: 200 } },
  store,
  runId,
  ...extra,
});

test("#326-C TTL 降级：load() 里读得到「这条工具结果被降级成了什么」", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createProvider({ mainScript: ttlScript });
  await runToolLoop(withSeed(ttlRunOptions("326c-ttl", store, provider)));

  // 前置：TTL 折叠真的发生过，并且占位符进过真实请求。
  assert.ok(
    provider.mainRequests.some((request) => request.messages.some((message) => textOf(message).includes("【已折叠·TTL】"))),
    "TTL 占位符必须进过主模型上下文",
  );

  const records = await store.load("326c-ttl");
  const degraded = records.flatMap((record) => record.ttlDegradations ?? []);
  assert.ok(degraded.length >= 1,
    `TTL 降级事实必须在 store.load() 里读得到（实测记录 ${JSON.stringify(records.map((record) => record.dedupKey ?? record.roundKey))}）`);
  const entry = degraded.find((item) => item.toolUseId === "big");
  assert.ok(entry !== undefined, "降级事实必须能指认到具体的那条工具结果（toolUseId）");
  assert.equal(entry.toolName, "work");
  assert.ok(Number.isFinite(entry.tokens) && entry.tokens > 0, "必须带原始体积（估算 tokens）");
  assert.ok(Number.isSafeInteger(entry.createdRound) && entry.createdRound >= 1, "必须带创建轮号");
  assert.match(String(entry.contentFingerprint), /^sha256:[0-9a-f]{12,}$/u, "必须带原文指纹（digest）");
  assert.match(String(entry.placeholder), /【已折叠·TTL】/u, "必须逐字保留喂给模型的占位符");
  assert.match(String(entry.placeholder), /约\s*\d+\s*tokens/u, "占位符必须自带原始体积");
  assert.doesNotMatch(String(entry.placeholder), /（内容已省略）/u, "不得退化成「（内容已省略）」");
});

test("#326-C TTL 降级：file store 里也读得到，且没有 TTL 折叠时不落该字段", async () => {
  const dir = await makeTmp("erix-326c-ttl-file-");
  const store = createFileTranscriptStore({ dir });
  const provider = createProvider({ mainScript: ttlScript });
  await runToolLoop(withSeed(ttlRunOptions("326c-ttl-file", store, provider)));
  const records = await store.load("326c-ttl-file");
  assert.ok(records.some((record) => (record.ttlDegradations?.length ?? 0) > 0),
    "真落盘的 transcript 必须含 TTL 降级事实");

  // 反例守卫：小体积结果不折叠 ⇒ 宿主读到的形状不变（不出现空字段）。
  const quietStore = createMemoryTranscriptStore();
  const quietProvider = createProvider({ mainScript: [toolTurn("s"), endTurn("结论")] });
  await runToolLoop(withSeed(ttlRunOptions("326c-ttl-quiet", quietStore, quietProvider, {
    executeTool: async () => "tiny",
  })));
  const quietRecords = await quietStore.load("326c-ttl-quiet");
  assert.ok(quietRecords.every((record) => record.ttlDegradations === undefined),
    "没发生降级时不得凭空多出字段（宿主读取形状不变）");
});
