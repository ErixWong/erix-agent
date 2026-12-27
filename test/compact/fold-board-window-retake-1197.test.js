// @ts-check
// issue #1195（PR #1197 复审返修）：B1–B4 + N5 / N6 / N7 的行为面。
//
// 每条都是「修之前会红、修之后绿」的真行为格（不是源码字面断言）：
//   B1 拆轮路径的实例级 promptGuide 跟着窗口派生（128k ⇒ `不超过 655 token`，不是静态的 1500）；
//   B2 没有内容小节的摘要（当前默认形状）超预算 ⇒ 整体截断（保前缀），不塌成 `[已修剪]`；
//   B3 分块滚动路径的硬上界跟摘要预算联动（512k 摘要 3321 ⇒ 单块输出 > 1500 的上限仍可达）；
//   B4 `renderRunStateBoard` / `renderRunState` 的字符上限跟窗口派生的白板上限同源（大窗口不静默截尾）；
//   N5 跨窗口 resume 的缩窗拒收：内存与落盘一致地清空旧板 + 一条 `board_rejected`（detail `over-limit`）；
//   N6 无小节 + preamble 非空时 body 仍退到 `描述：`；
//   N7 `renderHistoryLayers` 拿不到窗口时退 1500（不是 32000）。

import assert from "node:assert/strict";
import test from "node:test";

import {
  estimateTokens,
  createMemoryTranscriptStore,
  renderRunState,
  runToolLoop,
} from "../../src/index.js";
import { runDirect } from "../helpers/run-direct.js";
import { renderRunStateBoard } from "../../src/run-state.js";
import { renderHistoryLayers } from "../../src/compact/history-render.js";
import { createFoldLlmStrategy, parseSummarizerMeta } from "../../src/compact/fold-llm.js";

// ───────────────────────── B4：render 字符上限同源 ─────────────────────────

/** 9000 ASCII 字符 ≈ 2958 token：落在 1M 窗口派生的白板上限 4000 之下，但远超老的 6000 字符上限。 */
const WIDE_BOARD = `## 约束\n${"x".repeat(9000)}\n尾巴MARK`;

test("B4 renderRunStateBoard 的字符上限跟窗口派生的白板上限同源（大窗口不静默截尾）", () => {
  const state = { deterministic: { board: WIDE_BOARD } };
  assert.ok(estimateTokens(WIDE_BOARD) <= 4000, "前置：这块板在 1M 窗口的 4000 token 上限之内");

  // 不给窗口（老调用方）⇒ 逐字还是 6000 字符上限：尾巴被截掉，旧形状不变。
  const legacy = renderRunStateBoard(state);
  assert.ok(!legacy.includes("尾巴MARK"), "无窗口调用时必须逐字保持旧的 6000 字符上限");

  // 1M 窗口（boardMaxTokens = 4000 ⇒ 字符上限 16000）⇒ 整块过关，尾巴必须在。
  const wide = renderRunStateBoard(state, { boardMaxTokens: 4000 });
  assert.ok(wide.includes("尾巴MARK"), `大窗口下合规模板不许被字符上限截尾：${wide.slice(-40)}`);

  // renderRunState 透传 options（引擎真正走的那个入口）。
  const rendered = renderRunState(state, { boardMaxTokens: 4000 });
  assert.ok(rendered.includes("尾巴MARK"), "renderRunState 必须把 options 透到白板块");
});

// ───────────────────────── B2：无内容小节 ⇒ 整体截断 ─────────────────────────

test("B2 无内容小节的摘要超预算时整体截断（保描述前缀），不塌成 [已修剪]", async () => {
  const description = `描述：${"甲乙丙丁.".repeat(60)}正文尾部AAAA`;
  const summarizerText = ["标题：无小节摘要", description, "", "白板：", "## 约束", "只改 src"].join("\n");
  const conversation = [
    { role: "user", content: "initial request" },
    { role: "assistant", content: [{ type: "text", text: "phase one" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
    { role: "assistant", content: [{ type: "text", text: "phase two" }] },
  ];
  const result = await createFoldLlmStrategy({
    summarizer: async () => summarizerText,
    maxSummaryTokens: 300,
  }).compact(conversation, { keepRounds: 1, board: "旧板" });

  const text = String(result.foldSummary.text ?? "");
  assert.ok(text !== "", "摘要正文必须存在");
  assert.ok(!text.includes("[已修剪]"),
    `无内容小节时不许整段塌成 [已修剪]（那是 B2 的病）：${JSON.stringify(text)}`);
  assert.ok(text.startsWith("甲乙丙丁"),
    `整体截断必须保住描述前缀（引擎剥掉了标题行与白板段，正文就是描述）：${JSON.stringify(text.slice(0, 60))}`);
  // 也是旧病形的反证：旧行为会把整段正文换成 `[已修剪]`。
  assert.ok(text.includes("甲乙丙丁"), "描述正文必须在（不能被剪空）");
});

// ───────────────────────── N6：无小节时 body 退到描述 ─────────────────────────

test("N6 无小节 + preamble 非空时 body 仍退到 `描述：`（不只剩那行引导语）", () => {
  const summary = [
    "下面是本折的归档：",
    "标题：N6 摘要",
    "描述：真实正文内容AAA",
  ].join("\n");
  const meta = parseSummarizerMeta(summary);
  assert.equal(meta.title, "N6 摘要");
  assert.equal(meta.description, "真实正文内容AAA");
  assert.equal(meta.body, "真实正文内容AAA",
    `无小节时 body 必须是描述文本，实测 ${JSON.stringify(meta.body)}`);
});

// ───────────────────────── N7：无窗口兜底 1500 ─────────────────────────

test("N7 renderHistoryLayers 拿不到窗口时退回 1500（不是 32000）", () => {
  const folds = Array.from({ length: 3 }, (_, index) => ({
    roundFrom: index * 10 + 1,
    roundTo: index * 10 + 10,
    roundCount: 10,
    title: `折 ${index + 1}`,
    description: `描述 ${index + 1}`,
  }));
  for (const bad of [undefined, 0, -1, Number.NaN, 1.5]) {
    const rendered = renderHistoryLayers({ folds, contextWindowTokens: /** @type {any} */ (bad) });
    assert.equal(rendered.budgetTokens, 1500,
      `窗口 ${String(bad)} 不是可用窗口 ⇒ 预算退 1500（旧行为），实测 ${rendered.budgetTokens}`);
  }
  // 对照：真窗口仍按 4% 派生。
  assert.equal(renderHistoryLayers({ folds, contextWindowTokens: 256 * 1024 }).budgetTokens, 10485);
});

// ───────────────────────── B3：分块滚动的硬上界联动 ─────────────────────────

test("B3 分块滚动路径的硬上界跟摘要预算联动（512k ⇒ 3321，不再被 1500 封顶）", async () => {
  // 512k 窗口的默认摘要输出上限 = max(1400, 2621 + 700) = 3321。
  const summaryBudget = 3321;
  // 分块滚动：`chunkCompressionRatio: 4` 让单块输出预算 = 块 token / 4（足以越过旧的 1500 硬上界）；
  // `maxSummarizerInputBytes: 45_000` 把块压到 ~15k token ⇒ 单块 /4 > 3321（夹到 3321）且仍要分块。
  const bigLine = "y".repeat(6000);
  const conversation = [{ role: "user", content: `初始任务${bigLine}` }];
  for (let round = 0; round < 6; round += 1) {
    conversation.push({ role: "assistant", content: [{ type: "text", text: `第${round}段${bigLine}` }] });
    conversation.push({ role: "user", content: `续${round}${bigLine}` });
  }
  const chunkMaxTokens = [];
  await createFoldLlmStrategy({
    summarizer: async (input) => {
      chunkMaxTokens.push(/** @type {number} */ (/** @type {any} */ (input).maxTokens));
      return ["标题：B3", "描述：分块摘要"].join("\n");
    },
    maxSummaryTokens: summaryBudget,
    chunkCompressionRatio: 4,
    maxSummarizerInputBytes: 45_000,
  }).compact(conversation, { keepRounds: 1, board: "旧板" });

  assert.ok(chunkMaxTokens.length >= 2, `前置：必须走分块滚动（实测 ${chunkMaxTokens.length} 发）`);
  const observed = chunkMaxTokens.filter((value) => Number.isFinite(value));
  assert.ok(observed.length > 0, "每块都要有输出预算");
  assert.ok(observed.every((value) => value <= summaryBudget),
    `单块输出预算不得超过摘要预算本身：${JSON.stringify(observed)}`);
  assert.equal(Math.max(...observed) > 1500, true,
    `硬上界必须跟预算联动（512k ⇒ 3321），不许被 1500 封顶：实测 ${JSON.stringify(observed)}`);
});

// ───────────────────────── N5：跨窗口 resume 的缩窗拒收 ─────────────────────────

/** 约 1385 token 的板（超 256k 派生的 1310、在 512k 派生的 2621 之内）。 */
const WIDE_RESUMED_BOARD = "## 约束\n" + "约束".repeat(400);

/** @param {string} text */
function fakeProvider(text) {
  const chat = async () => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
  return { protocol: "fake", model: "fake-model", chat, chatStream: chat };
}

test("N5 跨窗口 resume 的白板超当前窗口预算 ⇒ 内存与落盘一致清空 + board_rejected(over-limit)", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "board-resume-shrink-1195";
  await runDirect({
    provider: fakeProvider("第一跑"),
    executeTool: async () => "unused",
    maxRounds: 1,
    config: { input: { wrapup: false } },
    store,
    runId,
  });
  // issue #1261（store v2 阶段 2-d）：快照通道已删 ⇒ 「首跑落了一块板」的 durable 事实
  // 由 `events` 通道的 `whiteboard-update` 行承载（该 kind 的最后一行 = 当前值）。
  await store.appendEvent(runId, {
    eventKey: "whiteboard-update:1",
    kind: "whiteboard-update",
    round: 1,
    payload: { board: WIDE_RESUMED_BOARD },
  });
  assert.ok(estimateTokens(WIDE_RESUMED_BOARD) > 1310, "前置：这块板超 256k 窗口的 1310 上限");

  /** @type {any[]} */
  const events = [];
  await runDirect({
    provider: fakeProvider("续跑"),
    executeTool: async () => "unused",
    maxRounds: 1,
    store,
    onEvent: (event) => { events.push(event); },
    config: {
      input: { wrapup: false },
      run: { resume: true, runId },
      // 窄窗口：256k ⇒ boardMaxTokens = 1310 < 这块板的 ~1385 token。
      metadata: { modelMetadata: { contextWindowTokens: 262144, maxOutputTokens: 4096 } },
    },
  });

  const rejected = events.filter((event) => event?.type === "board_rejected");
  assert.ok(rejected.length >= 1, "缩窗拒收必须发一条 board_rejected（不许静默丢板）");
  assert.equal(rejected[0].detail, "over-limit");

  // 判据面（issue #1261 删快照后）：白板当前值 = `whiteboard-update` 的**最后一行**。
  // 「内存与落盘一致清空」因此等价于：拒收之后必须再写一行 `{"board":""}`，
  // 并且留下一条 governance 审计行（原来这两件事分别是快照的 `board` 键与 `boardEvents`）。
  const rows = await store.loadEvents(runId);
  const boardRows = rows.filter((row) => row.kind === "whiteboard-update");
  assert.equal(boardRows.at(-1).payload.board, "",
    "拒收后落盘必须出现清空那一行（实测最后一行仍带着那块板）");
  assert.ok(boardRows.some((row) => row.payload.board === WIDE_RESUMED_BOARD),
    "播种那一行仍在（事件通道是追加序，历史不被改写）");
  const gov = rows.filter((row) => row.kind === "governance" && row.payload?.type === "board_rejected");
  assert.equal(gov.length, 1, `缩窗拒收必须留下一条 board_rejected 审计行；实测 ${gov.length}`);
  assert.equal(gov[0].payload.detail, "over-limit");
  assert.equal(gov[0].payload.round, 0, "缩窗续跑拒收的事件轮号是 0");
});

// ───────────────────────── B1：拆轮路径的 promptGuide 跟窗口派生 ─────────────────────────

/** 摘要器请求的判据：system 是引擎那句压缩器开场白。 */
function isSummarizerRequest(request) {
  const sys = typeof request?.system === "string" ? request.system : "";
  return sys.includes("对话历史压缩器");
}

/** 拆轮那一发**不传 roundRange** ⇒ 序列化头是「（未知）」；策略那折恒传 roundRange。 */
function isSplitSummarizerCall(request) {
  const body = (request?.messages ?? [])
    .map((message) => (typeof message?.content === "string"
      ? message.content
      : JSON.stringify(message?.content ?? "")))
    .join("\n");
  return body.includes("【被折叠的轮次】（未知）");
}

function fillerRound(round, perRoundTokens = 800) {
  let text = `[第 ${round} 轮 · 例行巡检，无关键决策]\n`;
  let guard = 0;
  while (estimateTokens(text) < perRoundTokens && guard < 200) {
    text += `第 ${round} 轮巡检记录 #${guard}：网关指标平稳，队列无积压，缓存命中率正常。\n`;
    guard += 1;
  }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}

function giantRound(tokens = 26_000) {
  let big = "[超长工具输出：一次读进的大对象清单]\n";
  let guard = 0;
  while (estimateTokens(big) < tokens && guard < 20_000) {
    big += `row ${guard} value=${(guard * 7919) % 1_000_000} ${"x".repeat(6)}\n`;
    guard += 1;
  }
  return { user: big };
}

async function seedRounds(store, runId) {
  const rounds = [];
  for (let round = 1; round <= 12; round += 1) rounds.push(fillerRound(round));
  rounds.push(giantRound());
  let round = 0;
  for (const entry of rounds) {
    round += 1;
    const key = `${runId}:round:${round}`;
    const messages = [{ role: "user", content: [{ type: "text", text: entry.user }] }];
    if (typeof entry.assistant === "string" && entry.assistant !== "") {
      messages.push({ role: "assistant", content: [{ type: "text", text: entry.assistant }] });
    }
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1_700_000_000_000 + round * 1000).toISOString(),
      messages,
    });
  }
}

test("B1 拆轮路径的实例级 promptGuide 跟窗口派生（128k ⇒ 不超过 655 token）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "split-guide-window-1195";
  await seedRounds(store, runId);
  /** @type {{ split: boolean, text: string }[]} */
  const summarizerCalls = [];
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(request) {
      if (isSummarizerRequest(request)) {
        const split = isSplitSummarizerCall(request);
        const text = (request.messages ?? [])
          .map((message) => (typeof message?.content === "string"
            ? message.content
            : JSON.stringify(message?.content ?? "")))
          .join("\n");
        summarizerCalls.push({ split, text });
        return {
          content: [{ type: "text", text: ["标题：拆轮", "描述：拆轮描述", "", "白板：", "## 约束", "只改 src"].join("\n") }],
          stopReason: "end_turn",
        };
      }
      return { content: [{ type: "text", text: "（桩答复）" }], stopReason: "end_turn" };
    },
  };
  provider.chatStream = (request) => provider.chat(request);

  await runToolLoop({
    provider,
    store,
    tools: [],
    executeTool: async () => JSON.stringify({ status: "no_tool" }),
    config: {
      tuning: { maxTokens: 1024 },
      metadata: {
        toolContext: {},
        modelMetadata: { contextWindowTokens: 131_072, maxOutputTokens: 4096 },
      },
      run: { runId, maxRounds: 2, resume: true, persistence: "required", stallDetection: false },
      input: { system: "这次只做记忆问答。" },
      folding: {
        context: {
          budgetTokens: 16_000,
          keepRounds: 4,
          task: "1195-split-guide",
          summarizerTimeoutMs: 60_000,
          summarizerBudgetMs: 300_000,
        },
        toolResultTtl: 8,
      },
    },
  });

  const splitCalls = summarizerCalls.filter((call) => call.split);
  assert.ok(splitCalls.length >= 1,
    `前置：必须走到拆轮那一发；实测摘要器调用 ${summarizerCalls.length} 发`);
  assert.match(splitCalls[0].text, /不超过 655 token/u,
    "拆轮路径吃的是实例级 guide，必须带窗口派生的白板上限（128k ⇒ 655）");
  assert.ok(!splitCalls[0].text.includes("不超过 1500 token"),
    "拆轮路径不许再吃静态 guide 里的 1500（B1 的病）");
});

// ───────────────────────── 二轮 nit 1/2：无窗口续跑 & fail() 快照 ─────────────────────────

/** 约 2400 token 的板：落在兜底 1500 之上、窗口派生的 4000 上界之内（宽窗口合规、无窗口超限）。 */
const HUGE_RESUMED_BOARD = `## 约束\n${"约束".repeat(700)}`;

/**
 * 首跑落盘一块 `(1500, 4000]` token 的板，再按给定 config 续跑。
 * @param {string} runId
 * @param {{ metadata?: any, provider?: any, onEvent?: (event: any) => void }} [extra]
 */
async function resumeWithHugeBoard(runId, { metadata, provider, onEvent } = {}) {
  const store = createMemoryTranscriptStore();
  await runDirect({
    provider: fakeProvider("第一跑"),
    executeTool: async () => "unused",
    maxRounds: 1,
    config: { input: { wrapup: false } },
    store,
    runId,
  });
  // 同上：用事件行播种「首跑落了一块超兜底上限的板」（issue #1261 起快照通道已删）。
  await store.appendEvent(runId, {
    eventKey: "whiteboard-update:1",
    kind: "whiteboard-update",
    round: 1,
    payload: { board: HUGE_RESUMED_BOARD },
  });
  const resumed = await runDirect({
    provider: provider ?? fakeProvider("续跑"),
    executeTool: async () => "unused",
    maxRounds: 1,
    store,
    ...(onEvent === undefined ? {} : { onEvent }),
    config: {
      input: { wrapup: false },
      run: { resume: true, runId },
      // 关键：**不传** contextWindowTokens ⇒ boardMaxTokens === undefined（兜底 1500）。
      ...(metadata === undefined ? {} : { metadata }),
    },
  }).then((result) => ({ result, error: undefined }), (error) => ({ result: undefined, error }));
  return { store, resumed };
}

test("二轮 nit1 无窗口（窄于落盘窗口）续跑同样过闸：超兜底 1500 的旧板被拒收", async () => {
  assert.ok(estimateTokens(HUGE_RESUMED_BOARD) > 1500 && estimateTokens(HUGE_RESUMED_BOARD) <= 4000,
    "前置：这块板在 1500 之上、4000 之下");
  /** @type {any[]} */
  const events = [];
  const runId = "board-resume-nowindow-nit1";
  const { store, resumed } = await resumeWithHugeBoard(runId, { onEvent: (e) => events.push(e) });
  assert.equal(resumed.error, undefined, "这一跑应当正常结束（不是靠抛错兜住的）");
  const rejected = events.filter((event) => event?.type === "board_rejected");
  assert.ok(rejected.length >= 1, "无窗口续跑同样要发 board_rejected（不许跳过无窗口情况）");
  assert.equal(rejected[0].detail, "over-limit");
  const rows = await store.loadEvents(runId);
  const boardRows = rows.filter((row) => row.kind === "whiteboard-update");
  assert.equal(boardRows.at(-1).payload.board, "",
    "无窗口路径同样必须把被拒的板清空（最后一行是 `{\"board\":\"\"}`）");
  assert.ok(rows.some((row) => row.kind === "governance" && row.payload?.detail === "over-limit"),
    "无窗口续跑必须留下 over-limit 的 governance 审计行");
});

test("二轮 nit2 拒收后立刻 fail()：落盘（事件通道）里 board 被清空且 governance 审计带那条拒收", async () => {
  const runId = "board-resume-fail-nit2";
  const throwingProvider = {
    protocol: "fake",
    model: "fake-model",
    async chat() { throw new Error("provider 炸了"); },
    async chatStream() { throw new Error("provider 炸了"); },
  };
  const { store, resumed } = await resumeWithHugeBoard(runId, { provider: throwingProvider });
  assert.notEqual(resumed.error, undefined, "前置：这一跑必须真的进 fail()");

  // nit2 的判据面（快照删除后）：拒收审计在 `governance` 事件行里，而不是快照的
  // `deterministic.boardEvents`；「fail() 重存不许带旧 board」= 引擎不再把被拒的板提交成新事实。
  const rows = await store.loadEvents(runId);
  const boardRows = rows.filter((row) => row.kind === "whiteboard-update");
  assert.equal(boardRows.at(-1).payload.board, "",
    "fail() 重存不许带着旧 board（清空那一行必须在最后）");
  const rejected = rows.filter((row) => row.kind === "governance" && row.payload?.type === "board_rejected");
  assert.equal(rejected.length, 1, `fail() 前必须已写下那条 board_rejected 审计行；实测 ${rejected.length}`);
  assert.equal(rejected[0].payload.detail, "over-limit");
  assert.equal(rejected[0].payload.round, 0, "缩窗续跑拒收的事件轮号是 0");
});
