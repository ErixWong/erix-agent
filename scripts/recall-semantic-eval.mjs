#!/usr/bin/env node
// @ts-check
// scripts/recall-semantic-eval.mjs — issue #261202-07
//
// 在**语义型**回忆题库（`scripts/recall-semantic-fixture.mjs`，判据 A：题面内容词 grep 不到答案轮）上
// 跑四组对比，回答「`recall_ask` 到底有没有存在理由」。
//
// 单变量纪律（照 `scripts/fold-e2e.mjs`）：
//   ① 归档只生成一次（`generateFixture`，确定 seed）。
//   ② 只折**一次**（真折叠 = 引擎缺省 fold-llm 策略 + 生产折叠配置），把 provider 实际收到的
//      `messages` 数组在**发请求之前**深拷贝冻结成快照。
//   ③ 四组全部在同一份快照上提问；除 `tools` 外，首个请求体 `JSON.stringify` 必须逐字节相同
//      （不等 ⇒ 该题四组全记 INVALID，不硬跑）。
//
// 四组（只差 `tools`）：
//   real       = 无工具
//   grepOnly   = 仅 recall_read
//   askOnly    = 仅 recall_ask
//   realRecall = recall_read + recall_ask
//
// 本地小循环：执行 tool_use → 追加 tool_result → 重发，最多 4 轮；撞上限补一发 `tools: []` 强制作答。
// 判对错：另一次模型调用当裁判（两票，`temperature:0`，不一致 ⇒ UNDECIDABLE）。
// 会计纪律：强制作答返回空 ⇒ UNDECIDABLE（不算答错）；请求异常 ⇒ INVALID（不算答错）；
//          UNDECIDABLE / INVALID 单列，不混进分母。
// 测量缺口：按工具分开记 grepCalls / askCalls（回答「模型偏好哪个」的唯一依据）。
//
// 用法：node scripts/recall-semantic-eval.mjs [--validate] [--dry-run] [--questions N]
//          [--limit N] [--out <json>] [--slot default] [--budget-tokens N] [--timeout-ms N]
//
// 只加 `scripts/`，不改 `src/`。

import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs as nodeParseArgs } from "node:util";

import {
  createOpenAIProvider,
  createMemoryTranscriptStore,
  createBuiltinRecallTools,
  createRecallAskTool,
  runToolLoop,
  estimateTokens,
  parseModelJson,
} from "../src/index.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { generateFixture } from "./recall-semantic-fixture.mjs";

// ───────────────────────────────────────────────────────────────── 常量（单变量的唯一真相源）

const MODEL = "qwen3.8-flash-next"; // 一律用它（endpoint/key 从 slot 读，模型名强制覆盖）
const GEN_MAX_TOKENS = 8192;        // 所有组、所有请求统一上限（含裁判、含强制作答）
const MAX_TOOL_ROUNDS = 8;          // 小循环工具轮（261202 由 4 提到 8：4 轮时 grep 驱动的检索常在给答案前就被截断，测出来的是 harness 上限而不是能力）上限（照工单口径）
const KEEP_ROUNDS = 4;              // 折叠保留的最近轮数（照 fold-e2e）
const DEFAULT_BUDGET_TOKENS = 60_000; // 折叠预算（<129k ⇒ 触发真折叠；无窗口元数据时引擎按内置小窗派生）
const RECALL_TIMEOUT_MS = 45_000;

// 四组共用的系统提示（一字不改；recall 的存在感只靠工具 description，不由系统提示替模型拿主意）。
const SYSTEM = "这是一次性的记忆问答评测，不是任务继续、不是崩溃恢复：对话记录只是历史素材。"
  + "你唯一的输出是对最后一个问题的回答（一到两行，直接给出所问的事实落点）。"
  + "更早的轮次可能已被压缩归档；你能看到的是摘要与索引，不是原文。"
  + "只依据你现在能看到的内容、或你用工具取回的内容作答。"
  + "禁止输出恢复状态汇报或等待指令式的回应。";

const GROUPS = ["real", "grepOnly", "askOnly", "realRecall", "scanOnly"];
const GROUP_TOOLS = {
  real: [],
  grepOnly: ["recall_read"],
  askOnly: ["recall_ask"],
  realRecall: ["recall_read", "recall_ask"],
  // 261202-13 实验组：只挂 recall_ask，但 context 里 `recallScanOnly:true` ⇒ 子代理
  // 只拿得到 slice（顺序读），测「读到原文之后能不能认出答案」——这条路此前从未被执行。
  scanOnly: ["recall_ask"],
};

// 结果文件的稳定 schema（供报告读取）。
const RESULTS_SCHEMA = "erix-recall-semantic-eval/v1";
const DEFAULT_RESULTS_PATH = "scripts/recall-semantic-results-261202.json";

// ───────────────────────────────────────────────────────────────── 配置 / 工具

function configPath() {
  const override = process.env.ERIX_CONFIG;
  if (typeof override === "string" && override.trim() !== "") return override;
  const xdg = typeof process.env.XDG_CONFIG_HOME === "string" && process.env.XDG_CONFIG_HOME.trim() !== ""
    ? process.env.XDG_CONFIG_HOME
    : path.join(homedir(), ".config");
  const candidates = [path.join(xdg, "erix", "config.json"), path.join(homedir(), ".erix", "config.json")];
  return candidates.find((/** @type {string} */ p) => existsSync(p)) ?? candidates[0];
}

/** @param {string} slotName */
function readSlot(slotName) {
  const file = configPath();
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`模型配置读取失败：${file}：${/** @type {any} */(error)?.message ?? error}`);
  }
  const slot = raw?.slots?.[slotName];
  if (!slot || typeof slot !== "object") {
    throw new Error(`配置 ${file} 里没有槽 "${slotName}"（现有：${Object.keys(raw?.slots ?? {}).join("、") || "无"}）`);
  }
  const missing = ["endpoint", "apiKey"].filter((k) => typeof slot[k] !== "string" || slot[k].trim() === "");
  if (missing.length > 0) throw new Error(`槽 "${slotName}" 缺字段：${missing.join("、")}`);
  return { slot, from: file };
}

function deepCloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function textOfResponse(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  return blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
}

function describeResponse(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  return {
    blockTypes: blocks.map((b) => String(b?.type ?? "?")),
    textChars: blocks.filter((b) => b?.type === "text").reduce((n, b) => n + String(b?.text ?? "").length, 0),
    reasoningChars: blocks.filter((b) => b?.type === "reasoning").reduce((n, b) => n + String(b?.text ?? "").length, 0),
    toolNames: blocks.filter((b) => b?.type === "tool_use").map((b) => String(b?.name ?? "?")),
    stopReason: response?.stopReason ?? response?.stop_reason ?? null,
  };
}

function clip(s, n) {
  const str = String(s ?? "");
  return str.length <= n ? str : `${str.slice(0, n)}…`;
}

// ───────────────────────────────────────────────────────────────── 计量 provider（捕获冻结 body）

function classifyRequest(request) {
  const sys = typeof request?.system === "string" ? request.system : "";
  // 按精确前缀判（不用 include("摘要")&&include("历史") 这类关键字组合——
  // 主 SYSTEM 里同时含「含摘要」与「历史素材」，会被误判成 fold ⇒ firstMainBody 永远为空）。
  if (sys.startsWith("你是对话历史压缩器") || sys.startsWith("你是严格的一次性历史摘要器")) return "fold";
  if (sys.startsWith("你是一个严格的评测")) return "judge";
  return "main";
}

/**
 * 包一层 createOpenAIProvider；按 kind 记 token/墙钟，并在**发第一个 main 请求之前**深拷贝
 * 存下完整 body（=折叠后 provider 实际收到的东西，四组冻结源的基准）。
 * @param {any} slot
 * @param {{ maxTokens: number, timeoutMs: number, model?: string }} opts
 */
function makeMeteredProvider(slot, opts) {
  /** @type {any[]} */
  const log = [];
  /** @type {any} */
  let firstMainBody = null;
  /** @type {any} */
  let lastMainBody = null;
  const base = createOpenAIProvider({
    endpoint: slot.endpoint,
    apiKey: slot.apiKey,
    model: opts.model ?? slot.model,
    ...(slot.reasoning_effort === undefined ? {} : { reasoning_effort: slot.reasoning_effort }),
    // 故意不传 contextWindowTokens / maxOutputTokens：实测 slot 的 contextWindowTokens=262144
    // 会让引擎认为 129k 归档装得下、折叠路径异常（折很久却不发 main）。去掉窗口元数据后
    // 引擎按内置小窗口派生预算 ⇒ fold-llm 正常滚动摘要并发出 main（与 fold-e2e 折叠组同口径）。
    requestTimeoutMs: opts.timeoutMs,
  });
  return {
    log,
    get firstMainBody() { return firstMainBody; },
    get lastMainBody() { return lastMainBody; },
    provider: {
      ...base,
      async chat(/** @type {any} */ request) {
        const kind = classifyRequest(request);
        const t0 = Date.now();
        if (kind === "main") {
          const clone = deepCloneJson(request ?? null);
          if (firstMainBody === null) firstMainBody = clone;
          lastMainBody = clone;
        }
        /** @type {any} */ let response = null;
        /** @type {any} */ let error = null;
        try {
          response = await base.chat({ ...request, maxTokens: request?.maxTokens ?? opts.maxTokens });
        } catch (err) {
          error = { message: String(err?.message ?? err), code: err?.code ?? null, retryable: err?.retryable ?? null };
        }
        log.push({
          kind,
          ms: Date.now() - t0,
          input: response?.usage?.input_tokens ?? null,
          output: response?.usage?.output_tokens ?? null,
          stop: response?.stopReason ?? response?.stop_reason ?? null,
          error,
        });
        if (error) throw Object.assign(new Error(error.message), { code: error.code, retryable: error.retryable });
        return response;
      },
    },
  };
}

// ───────────────────────────────────────────────────────────────── 归档 → 账本行

/** 把题库正文（每轮 `[round_no=N msg_seq=M] 文本`）重建为 {round, dedupKey, messages:[...]} 行。 */
function buildRowsFromFixtureText(text, runId) {
  const HEADER = /^\[round_no=(\d+) msg_seq=(\d+)\] ([\s\S]*)$/;
  /** @type {Map<number, string[]>} */
  const byRound = new Map();
  /** @type {{round:number, text:string}|null} */
  let cur = null;
  const flush = () => {
    if (cur === null) return;
    if (!byRound.has(cur.round)) byRound.set(cur.round, []);
    byRound.get(cur.round)?.push(cur.text);
    cur = null;
  };
  for (const line of text.split("\n")) {
    const m = HEADER.exec(line);
    if (m !== null) { flush(); cur = { round: Number(m[1]), text: m[3] }; }
    else if (cur !== null) { cur.text += "\n" + line; }
  }
  flush();
  const rounds = [...byRound.keys()].sort((a, b) => a - b);
  return rounds.map((round) => ({
    round,
    dedupKey: `${runId}:round:${round}`,
    roundKey: `${runId}:round:${round}`,
    messages: (byRound.get(round) ?? []).map((t) => ({ role: "assistant", content: t })),
  }));
}

// ───────────────────────────────────────────────────────────────── 种子跑：真折叠一次

const foldTaskName = (/** @type {string} */ taskId) => `recall-semantic fold ${taskId}`;

/**
 * 生成归档 → seed 账本 → 真折叠（引擎缺省 fold-llm + 生产折叠配置）跑一发 → 冻结 provider 收到的窗口。
 * @param {{ slot: any, budgetTokens: number, timeoutMs: number, maxTokens: number, runId: string, quiet?: boolean }} args
 */
async function seedAndFold(args) {
  const { slot, budgetTokens, timeoutMs, maxTokens, runId } = args;
  const { text, manifest } = generateFixture();
  const rows = buildRowsFromFixtureText(text, runId);

  const store = createMemoryTranscriptStore();
  let round = 0;
  for (const row of rows) {
    round += 1;
    const key = `${runId}:round:${round}`;
    // 照 recall-eval 的种子形状：每轮 user 载正文 + assistant 一条登记回执（引擎按 user 载体算折叠范围；
    // 单条 assistant 轮会让折叠记录算出 bad_range，折叠前就抛 ⇒ 捕不到 main 请求）。
    const body = row.messages.map((/** @type {any} */ m) => String(m.content ?? "")).join("\n");
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1700000000000 + round * 1000).toISOString(),
      messages: [
        { role: "user", content: [{ type: "text", text: body }] },
        { role: "assistant", content: [{ type: "text", text: `第 ${round} 轮登记在案。` }] },
      ],
    });
  }
  // 末尾追加一个中性哨兵 user 轮：驱动 runToolLoop 产生一次（折叠后的）main 请求；提问时会替换/追加真问题。
  const sentinelRound = round + 1;
  await store.appendRound(runId, {
    round: sentinelRound,
    dedupKey: `${runId}:round:${sentinelRound}`,
    roundKey: `${runId}:round:${sentinelRound}`,
    ts: new Date(1700000000000 + sentinelRound * 1000).toISOString(),
    messages: [{ role: "user", content: [{ type: "text", text: "（以上是历史归档，暂无新问题）" }] }],
  });

  const mp = makeMeteredProvider(slot, { maxTokens, timeoutMs, model: MODEL });
  let runError = null;
  try {
    await runToolLoop({
      provider: mp.provider,
      store,
      tools: [],
      executeTool: async () => JSON.stringify({ status: "no_tool" }),
      config: {
        tuning: { maxTokens },
        metadata: { toolContext: { recallTimeoutMs: RECALL_TIMEOUT_MS } },
        run: { runId, maxRounds: 3, resume: true, persistence: "required", stallDetection: false },
        input: { system: SYSTEM },
        folding: {
          context: {
            budgetTokens,
            keepRounds: KEEP_ROUNDS,
            task: foldTaskName("archive"),
            maxSummaryTokens: 2000,
            summarizerTimeoutMs: 60_000,
            summarizerBudgetMs: 300_000,
          },
          toolResultTtl: 8,
        },
      },
    });
  } catch (error) {
    runError = { message: String(/** @type {any} */(error)?.message ?? error), code: /** @type {any} */(error)?.code ?? null };
  }

  const folded = mp.log.filter((e) => e.kind === "fold");
  // 捕提冻结源：优先首个 main 请求；若 resume 把首个 main 跳过了（实测过），退到最后一个 main。
  const firstBody = mp.firstMainBody && Object.keys(mp.firstMainBody).length > 0 ? mp.firstMainBody : null;
  const lastBody = mp.lastMainBody && Object.keys(mp.lastMainBody).length > 0 ? mp.lastMainBody : null;
  const frozenBody = firstBody ?? lastBody;
  const frozenSource = firstBody ? "firstMain" : (lastBody ? "lastMain" : "none");
  const frozenMessages = Array.isArray(frozenBody?.messages) ? frozenBody.messages : [];
  const historyBlock = historyBlockOfWindow(frozenMessages);

  return {
    manifest,
    rows,
    runId,
    bodyTokensEstimated: estimateTokens(text),
    foldCalls: folded.length,
    foldInputTokens: folded.reduce((n, e) => n + (e.input ?? 0), 0),
    foldOutputTokens: folded.reduce((n, e) => n + (e.output ?? 0), 0),
    runError,
    frozenSource,
    mainCallCount: mp.log.filter((e) => e.kind === "main").length,
    frozenBody,
    frozenMessages: deepFreeze(deepCloneJson(frozenMessages)),
    frozenSystem: frozenBody?.system ?? null,
    historyBlockChars: historyBlock.length,
    historyBlockPresent: historyBlock.startsWith(HISTORY_BLOCK_PREFIX),
    windowEstTokens: estimateTokens(frozenMessages.map((/** @type {any} */ m) => messageText(m)).join("\n")),
    roundRecordsForReplay: rows.length,
  };
}

function messageText(/** @type {any} */ message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((/** @type {any} */ b) => (typeof b?.text === "string" ? b.text : "")).join("\n");
}

function historyBlockOfWindow(/** @type {any[]} */ messages) {
  for (const m of messages) {
    const c = m?.content;
    if (typeof c === "string" && c.startsWith(HISTORY_BLOCK_PREFIX)) return c;
    if (Array.isArray(c)) {
      for (const b of c) if (typeof b?.text === "string" && b.text.startsWith(HISTORY_BLOCK_PREFIX)) return b.text;
    }
  }
  return "";
}

// ───────────────────────────────────────────────────────────────── 裁判（两票）

const JUDGE_SYSTEM = "你是一个严格的评测**评分器**。你只做一件事：判断被测回答的**落点**是否正确——"
  + "即它有没有答到问题要求的那个具体事实（取值、名称、时段、方案、理由）。\n"
  + "只看落点是否正确，**不要评风格、不要评措辞、不要评长短**。\n"
  + "语义型题允许同义/等价表述：落点指向同一个事实即算对（例：正确落点是「north」，回答「north 分区 / 北部那块 / north 那个区」都算对；"
  + "回答「南部」或答非所问或含混到分不出对错才算错）。数值/名称类落点必须实质命中（比例、时长、倍数、人名、包名、步骤号要对得上）。\n"
  + "你必须只输出一个 JSON 对象，形如 {\"correct\": true 或 false, \"reason\": \"一句话理由\"}，不要输出别的东西。";

/**
 * @param {any} provider
 * @param {{question:string, groundTruth:string, candidate:string}} input
 */
async function judgeOnce(provider, { question, groundTruth, candidate }) {
  const user = [
    "【问题】", question, "",
    "【正确落点（唯一标准答案，来自场景设定）】", groundTruth, "",
    "【被测回答】", candidate && candidate.trim() !== "" ? candidate : "（空）", "",
    "只输出 JSON：{\"correct\": true/false, \"reason\": \"...\"}",
  ].join("\n");
  const res = await provider.chat({ system: JUDGE_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: 1500, temperature: 0 });
  const text = textOfResponse(res);
  const parsed = parseModelJson(text, { requireKeys: ["correct"] });
  if (parsed.ok && typeof parsed.value.correct === "boolean") {
    return { correct: parsed.value.correct, reason: String(parsed.value.reason ?? "") };
  }
  const low = text.toLowerCase();
  if (/"correct"\s*:\s*true/.test(low)) return { correct: true, reason: `regex-fallback: ${clip(text, 120)}` };
  if (/"correct"\s*:\s*false/.test(low)) return { correct: false, reason: `regex-fallback: ${clip(text, 120)}` };
  return { correct: null, reason: `裁判输出不可解析：${clip(text, 160)}` };
}

/** 两票：一致才出结论；不一致或任一票不可解析 ⇒ correct:null（UNDECIDABLE）。 */
async function judgeAnswer(provider, input) {
  const a = await judgeOnce(provider, input);
  const b = await judgeOnce(provider, input);
  const agree = a.correct !== null && a.correct === b.correct;
  return {
    correct: agree ? a.correct : null,
    agree,
    votes: [a.correct, b.correct],
    reasons: [a.reason, b.reason],
  };
}

// ───────────────────────────────────────────────────────────────── 冻结窗口上的小循环（按组分工具计数）

/**
 * @param {{ group: string, provider: any, bodyBase: any, frozenMessages: any[], question: string,
 *           tools: any[], executeTool?: (req: any) => Promise<string> }} args
 */
async function runFrozenQuestion(args) {
  const { group, provider, bodyBase, frozenMessages, question, tools, executeTool } = args;
  const questionMsg = { role: "user", content: [{ type: "text", text: question }] };
  // 提问 = 在冻结快照上落一个真实问题：若快照末条是中性哨兵 user 轮就替换它，否则追加。四组同一变换。
  const msgs = [...frozenMessages];
  const last = msgs[msgs.length - 1];
  if (last && last.role === "user") msgs[msgs.length - 1] = questionMsg;
  else msgs.push(questionMsg);

  let grepCalls = 0;
  let askCalls = 0;
  let recallInTokens = 0;
  let recallOutTokens = 0;
  /** @type {any[]} */
  const callTrace = [];

  let toolErrors = 0;
  const callTool = async (/** @type {any} */ u) => {
    const name = String(u?.name ?? "?");
    if (name === "recall_read") grepCalls += 1;
    else if (name === "recall_ask") askCalls += 1;
    /** @type {string} */
    let out;
    if (executeTool) {
      try {
        // recallProtocol:"subagent" ⇒ 子模型自己 grep/slice（原生 tool calling）。
        // ⚠ 261202 复审抓到的坑：这里曾写已退役的 "rolling"，引擎不报错、静默退回旧一次性
        //   路径 ⇒ askOnly/realRecall 那两组的数**根本没测到 subagent**。协议名改了必须同步改这里。
        out = await executeTool({ id: u.id, name: u.name, input: u.input, context: { recallProvider: provider, recallTimeoutMs: RECALL_TIMEOUT_MS, recallProtocol: "subagent", recallScanOnly: group === "scanOnly" } });
      } catch (err) {
        // 工具执行异常（如回忆超窗/超时）不能崩掉整轮：给模型一个错误 tool_result（可收窄区间重试）。
        toolErrors += 1;
        out = JSON.stringify({ status: "tool_exception", error: String(/** @type {any} */(err)?.message ?? err).slice(0, 300) });
      }
    } else out = JSON.stringify({ status: "no_tool" });
    let parsed = null;
    try { parsed = JSON.parse(String(out)); } catch { /* 保留原文 */ }
    if (parsed && typeof parsed === "object") {
      recallInTokens += Number(parsed.inputTokens ?? 0) || 0;
      recallOutTokens += Number(parsed.outputTokens ?? 0) || 0;
    }
    callTrace.push({ name, input: u.input ?? null, status: parsed?.status ?? null, resultChars: String(out ?? "").length, head: clip(String(out ?? ""), 160) });
    return String(out ?? "");
  };

  let answerText = "";
  let error = null;
  let termination = null;
  let forcedAnswer = false;
  /** @type {any[]} */
  const roundTrace = [];

  // 一次尝试；瞬时错误（retryable）重试一次。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    answerText = ""; error = null; termination = null; forcedAnswer = false;
    grepCalls = 0; askCalls = 0; recallInTokens = 0; recallOutTokens = 0;
    callTrace.length = 0; roundTrace.length = 0;
    const msgs2 = [...msgs];
    let broke = false;
    for (let round = 0; round <= MAX_TOOL_ROUNDS && !broke; round += 1) {
      /** @type {any} */ let response = null;
      try {
        response = await provider.chat({ ...bodyBase, messages: msgs2, tools });
      } catch (err) {
        error = { message: String(/** @type {any} */(err)?.message ?? err), code: /** @type {any} */(err)?.code ?? null, retryable: /** @type {any} */(err)?.retryable ?? null };
        termination = `error:${error.code ?? "unknown"}`;
        broke = true;
        break;
      }
      const blocks = Array.isArray(response?.content) ? response.content : [];
      const texts = blocks.filter((/** @type {any} */ b) => b?.type === "text").map((/** @type {any} */ b) => b.text);
      if (texts.length > 0) answerText = texts.join("\n");
      const uses = blocks.filter((/** @type {any} */ b) => b?.type === "tool_use");
      roundTrace.push({ round, ...describeResponse(response) });
      if (uses.length === 0) { termination = response?.stopReason ?? "end_turn"; broke = true; break; }
      if (round === MAX_TOOL_ROUNDS) {
        // 撞上限：补一发 tools:[] 强制作答（除 tools 外逐字同）。仍无 text ⇒ max_tool_rounds_no_answer（UNDECIDABLE）。
        termination = "max_tool_rounds";
        forcedAnswer = true;
        broke = true;
        try {
          const forced = await provider.chat({ ...bodyBase, messages: msgs2, tools: [] });
          const ftexts = (Array.isArray(forced?.content) ? forced.content : [])
            .filter((/** @type {any} */ b) => b?.type === "text").map((/** @type {any} */ b) => b.text);
          roundTrace.push({ round: "forced", ...describeResponse(forced) });
          if (ftexts.length > 0) answerText = ftexts.join("\n");
          termination = answerText.trim() !== "" ? "max_tool_rounds_answered" : "max_tool_rounds_no_answer";
        } catch (err) {
          error = { message: String(/** @type {any} */(err)?.message ?? err), code: /** @type {any} */(err)?.code ?? null, retryable: /** @type {any} */(err)?.retryable ?? null };
          termination = `error:${error.code ?? "unknown"}`;
        }
        break;
      }
      msgs2.push({ role: "assistant", content: deepCloneJson(blocks) });
      /** @type {any[]} */
      const results = [];
      for (const u of uses) {
        const out = await callTool(u);
        results.push({ type: "tool_result", tool_use_id: u.id, content: out });
      }
      msgs2.push({ role: "user", content: results });
    }
    const transient = error !== null && error.retryable === true;
    if (!transient || attempt === 1) break;
  }

  const mains = /** @type {any[]} */ (roundTrace);
  return {
    group, answerText, error, termination, forcedAnswer,
    grepCalls, askCalls, recallInTokens, recallOutTokens,
    callTrace: deepCloneJson(callTrace), roundTrace: deepCloneJson(mains),
  };
}

// 首请求体除 tools 外逐字节比对基准。
function bodyWithoutTools(/** @type {any} */ body) {
  const b = { ...(body ?? {}) };
  delete b.tools;
  return JSON.stringify(b);
}

// ───────────────────────────────────────────────────────────────── 分类（会计纪律）

/** @returns {"CORRECT"|"INCORRECT"|"UNDECIDABLE"|"INVALID"} */
function classify({ loopResult, judged }) {
  if (loopResult.error !== null) return "INVALID";                       // 请求异常 ⇒ INVALID（不算答错）
  if (loopResult.answerText.trim() === "") return "UNDECIDABLE";         // 空/强制作答空 ⇒ UNDECIDABLE
  if (judged == null || judged.correct === null) return "UNDECIDABLE";   // 两票不一致/不可解析 ⇒ UNDECIDABLE
  return judged.correct ? "CORRECT" : "INCORRECT";
}

// ───────────────────────────────────────────────────────────────── 结果落盘

function writeResultsAtomic(/** @type {string} */ file, /** @type {any} */ data) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

function emptyCell() {
  return {
    verdict: null, // CORRECT | INCORRECT | UNDECIDABLE | INVALID
    grepCalls: 0, askCalls: 0,
    inputTokens: 0, outputTokens: 0,
    recallInputTokens: 0, recallOutputTokens: 0,
    termination: null, forcedAnswer: false,
    answerText: "", judgeVotes: null, judgeReasons: null,
    note: "",
  };
}

// ───────────────────────────────────────────────────────────────── CLI

function parseCliArgs(/** @type {string[]} */ argv) {
  return nodeParseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      out: { type: "string", default: DEFAULT_RESULTS_PATH },
      slot: { type: "string", default: "default" },
      budget: { type: "string", default: String(DEFAULT_BUDGET_TOKENS) },
      "max-tokens": { type: "string", default: String(GEN_MAX_TOKENS) },
      "timeout-ms": { type: "string", default: "240000" },
      questions: { type: "string", default: "10" },
      limit: { type: "string" },
      validate: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
}

function loadManifestQuestions() {
  // 优先读清单文件（含 factRound），退化到 generateFixture 现算（确定 seed，同一份）。
  const candidates = ["/tmp/recall-semantic-fixture.manifest.json", path.resolve("scripts/recall-semantic-fixture.json")];
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const m = JSON.parse(readFileSync(p, "utf8"));
        if (Array.isArray(m?.questions) && m.questions.length >= 1) return m.questions;
      } catch { /* 试下一个 */ }
    }
  }
  const { manifest } = generateFixture();
  return manifest.questions;
}

async function main() {
  const { values } = parseCliArgs(process.argv.slice(2));
  if (values.help) {
    process.stdout.write("用法：node scripts/recall-semantic-eval.mjs [--validate] [--dry-run] [--questions N] [--out <json>] [--budget N]\n");
    return 0;
  }
  const maxTokens = Number(values["max-tokens"]);
  const timeoutMs = Number(values["timeout-ms"]);
  const budgetTokens = Number(values.budget);
  const dryRun = Boolean(values["dry-run"]);

  const { slot, from: configFrom } = readSlot(values.slot);
  const runId = "recall-semantic-eval";

  process.stdout.write(`[seed+fold] 生成归档 + 真折叠一次（budget=${budgetTokens} model=${MODEL} maxTokens=${maxTokens} slot=${values.slot}@${configFrom}）\n`);
  const fold = await seedAndFold({ slot, budgetTokens, timeoutMs, maxTokens, runId });

  process.stdout.write(
    `[fold-done] 归档 ${fold.bodyTokensEstimated} tokens / ${fold.roundRecordsForReplay} 轮；`
    + `折叠 ${fold.foldCalls} 次（main 请求 ${fold.mainCallCount} 次，冻结源=${fold.frozenSource}）；`
    + `窗口 ~${fold.windowEstTokens} tokens；历史层=${fold.historyBlockPresent ? `present(${fold.historyBlockChars}c)` : "ABSENT"}；`
    + `runError=${fold.runError ? fold.runError.message : "无"}\n`,
  );

  if (values.validate) {
    process.stdout.write("[validate] 折叠形状检查完成（未提问）。\n");
    const fm = fold.frozenMessages;
    process.stdout.write(`  frozenBody keys=${JSON.stringify(Object.keys(fold.frozenBody ?? {}))}\n`);
    process.stdout.write(`  frozenMessages count=${fm.length}\n`);
    fm.forEach((/** @type {any} */ mm, /** @type {number} */ i) => {
      const t = messageText(mm);
      process.stdout.write(`   [${i}] role=${mm?.role} textLen=${t.length} head=${JSON.stringify(t.slice(0, 90))}\n`);
    });
    process.stdout.write(`  system head=${JSON.stringify(String(fold.frozenSystem ?? "").slice(0, 120))}\n`);
    process.stdout.write(`  anyHasHistoryPrefix=${fm.some((/** @type {any} */ mm) => messageText(mm).includes(HISTORY_BLOCK_PREFIX))} anyHasSummKeyword=${fm.some((/** @type {any} */ mm) => /摘要|历史|归档|层/.test(messageText(mm)))}\n`);
    return fold.historyBlockPresent && fold.runError === null ? 0 : 1;
  }
  if (!fold.historyBlockPresent || fold.runError !== null || !Array.isArray(fold.frozenMessages) || fold.frozenMessages.length === 0) {
    throw new Error(`真折叠未产出可用窗口（historyBlock=${fold.historyBlockPresent} runError=${fold.runError?.message ?? "无"}）——不能继续提问。`);
  }

  const questions = loadManifestQuestions();
  const useN = Math.min(Number(values.questions) || questions.length, questions.length);
  const limit = values.limit ? Number(values.limit) : useN;
  const askedQuestions = questions.slice(0, Math.max(1, Math.min(limit, questions.length)));

  // recall 读原始账本（全部原文，供 recall 取回被折叠轮）。
  const readLedgerRows = async () => fold.rows;
  const recallTools = createBuiltinRecallTools({ readLedgerRows });
  const recallAsk = createRecallAskTool({ readLedgerRows });
  /** @type {Record<string, any[]>} */
  const defsByName = { recall_read: recallTools.definitions, recall_ask: recallAsk.definitions };
  const allTools = [...recallTools.definitions, ...recallAsk.definitions];
  const toolsForGroup = (/** @type {string} */ g) => GROUP_TOOLS[g].map((n) => defsByName[n]).flat();
  const anyExecuteTool = async (/** @type {any} */ req) => {
    if (req?.name === "recall_read") return recallTools.executeTool(req);
    if (req?.name === "recall_ask") return recallAsk.executeTool(req);
    return JSON.stringify({ status: "no_such_tool" });
  };

  const frozenBody = fold.frozenBody;
  /** @type {any} */
  const bodyBase = { ...frozenBody };
  delete bodyBase.tools;
  delete bodyBase.messages; // messages 每次单独传

  const results = {
    schema: RESULTS_SCHEMA,
    issue: "#261202-07：语义型题库四组对比（recall_ask 有没有存在理由）",
    model: MODEL,
    slot: values.slot,
    maxTokens,
    budgetTokens,
    keepRounds: KEEP_ROUNDS,
    maxToolRounds: MAX_TOOL_ROUNDS,
    groups: GROUPS,
    fixture: {
      estimatedTokens: fold.bodyTokensEstimated,
      rounds: fold.roundRecordsForReplay,
      foldCalls: fold.foldCalls,
      windowEstTokens: fold.windowEstTokens,
      historyBlockPresent: fold.historyBlockPresent,
      frozenMessageCount: fold.frozenMessages.length,
    },
    startedAt: new Date().toISOString(),
    outPath: values.out,
    // results[questionId][group] = cell
    cells: {},
    // 每题的快照一致性核验（除 tools 外首请求体逐字节比）。
    snapshotChecks: {},
  };

  const judgeStore = createMemoryTranscriptStore(); // 只为造一个纯裁判 provider（不经 runToolLoop）
  void judgeStore;

  for (let qi = 0; qi < askedQuestions.length; qi += 1) {
    const q = askedQuestions[qi];
    const qid = q.id;
    process.stdout.write(`\n[${qi + 1}/${askedQuestions.length}] ${qid}｜${clip(q.question, 40)}（答="${q.answerLiteral}" 事实轮=${q.factRound}）\n`);
    /** @type {Record<string, any>} */
    const cellRow = {};
    for (const g of GROUPS) cellRow[g] = emptyCell();
    results.cells[qid] = cellRow;

    if (dryRun) {
      for (const g of GROUPS) { cellRow[g].verdict = "SKIPPED"; cellRow[g].note = "dry-run"; }
      writeResultsAtomic(values.out, results);
      continue;
    }

    /** @type {Record<string, any>} */
    const loopByGroup = {};
    try {
    // 每组独立 metered provider（各自 firstMainBody 用于快照核验 + 各自 token 计量）。
    for (const g of GROUPS) {
      const mp = makeMeteredProvider(slot, { maxTokens, timeoutMs, model: MODEL });
      /** @type {any} */
      let loop;
      try {
        loop = await runFrozenQuestion({
          group: g,
          provider: mp.provider,
          bodyBase,
          frozenMessages: fold.frozenMessages,
          question: q.question,
          tools: toolsForGroup(g),
          executeTool: anyExecuteTool,
        });
      } catch (err) {
        // 单组小循环逃逸（任何未预期异常）⇒ 记该组 INVALID，继续下一组，绝不让全量崩。
        loop = { group: g, answerText: "", error: { message: String(/** @type {any} */(err)?.message ?? err), code: null, retryable: null }, termination: "loop_exception", forcedAnswer: false, grepCalls: 0, askCalls: 0, recallInTokens: 0, recallOutTokens: 0, callTrace: [], roundTrace: [] };
      }
      // 分组生成 token（main 类，含强制作答那一发）。
      const genInput = mp.log.filter((e) => e.kind === "main").reduce((n, e) => n + (e.input ?? 0), 0);
      const genOutput = mp.log.filter((e) => e.kind === "main").reduce((n, e) => n + (e.output ?? 0), 0);
      loopByGroup[g] = { loop, genInput, genOutput, firstBodyNoTools: bodyWithoutTools(mp.firstMainBody), firstBodyHasTools: JSON.stringify((mp.firstMainBody ?? {}).tools ?? null) };
    }

    // 快照一致性：四组首请求体除 tools 外必须逐字节相同。
    const stripped = GROUPS.map((g) => loopByGroup[g].firstBodyNoTools);
    const allPresent = GROUPS.every((g) => loopByGroup[g].firstBodyNoTools && loopByGroup[g].firstBodyNoTools !== "null" && loopByGroup[g].firstBodyNoTools !== "{}");
    const identical = allPresent && stripped.every((s) => s === stripped[0]);
    results.snapshotChecks[qid] = {
      identicalExceptTools: identical,
      allFirstBodiesPresent: allPresent,
      toolsByGroup: Object.fromEntries(GROUPS.map((g) => [g, loopByGroup[g].firstBodyHasTools])),
    };
    if (!identical) {
      for (const g of GROUPS) {
        cellRow[g].verdict = "INVALID";
        cellRow[g].note = "快照分叉：除 tools 外首请求体不逐字节相同";
        cellRow[g].grepCalls = loopByGroup[g].loop.grepCalls;
        cellRow[g].askCalls = loopByGroup[g].loop.askCalls;
        cellRow[g].termination = loopByGroup[g].loop.termination;
      }
      writeResultsAtomic(values.out, results);
      process.stdout.write(`  [snapshot] 分叉 ⇒ 该题 INVALID\n`);
      continue;
    }

    // 判分（两票）。
    const judgeMp = makeMeteredProvider(slot, { maxTokens: 1500, timeoutMs, model: MODEL });
    for (const g of GROUPS) {
      const loop = loopByGroup[g].loop;
      cellRow[g].grepCalls = loop.grepCalls;
      cellRow[g].askCalls = loop.askCalls;
      cellRow[g].recallInputTokens = loop.recallInTokens;
      cellRow[g].recallOutputTokens = loop.recallOutTokens;
      cellRow[g].inputTokens = loopByGroup[g].genInput;
      cellRow[g].outputTokens = loopByGroup[g].genOutput;
      cellRow[g].termination = loop.termination;
      cellRow[g].forcedAnswer = loop.forcedAnswer;
      cellRow[g].answerText = clip(loop.answerText, 400);

      let judged = null;
      if (loop.error === null && loop.answerText.trim() !== "") {
        try {
          judged = await judgeAnswer(judgeMp.provider, { question: q.question, groundTruth: q.answerLiteral, candidate: loop.answerText });
        } catch (err) {
          judged = { correct: null, agree: false, votes: [null, null], reasons: [`裁判异常：${String(/** @type {any} */(err)?.message ?? err)}`] };
        }
      }
      cellRow[g].judgeVotes = judged ? judged.votes : null;
      cellRow[g].judgeReasons = judged ? judged.reasons : null;
      cellRow[g].verdict = classify({ loopResult: loop, judged });
      process.stdout.write(
        `  ${g.padEnd(10)} ${String(cellRow[g].verdict).padEnd(11)} grep=${cellRow[g].grepCalls} ask=${cellRow[g].askCalls}`
        + ` term=${cellRow[g].termination ?? "-"} tok(in=${cellRow[g].inputTokens},out=${cellRow[g].outputTokens})`
        + ` recallTok(in=${cellRow[g].recallInputTokens},out=${cellRow[g].recallOutputTokens})\n`,
      );
    }
    writeResultsAtomic(values.out, results); // 每题先落盘
    } catch (qerr) {
      // 该题任一阶段抛异常（含 recall_ask 内部超窗等）⇒ 未定组记 INVALID（不计入分母，不算答错），继续下一题。
      const msg = String(/** @type {any} */(qerr)?.message ?? qerr).slice(0, 300);
      for (const g of GROUPS) {
        if (cellRow[g].verdict === "PENDING") {
          cellRow[g].verdict = "INVALID";
          cellRow[g].note = `题级异常：${msg}`;
        }
      }
      writeResultsAtomic(values.out, results);
      process.stdout.write(`  [question-fatal] ${qid}: ${msg}\n`);
    }
  }

  results.finishedAt = new Date().toISOString();
  results.summary = summarize(results);
  writeResultsAtomic(values.out, results);
  printSummary(results);
  return 0;
}

function summarize(/** @type {any} */ results) {
  const byGroup = {};
  for (const g of GROUPS) byGroup[g] = { CORRECT: 0, INCORRECT: 0, UNDECIDABLE: 0, INVALID: 0, SKIPPED: 0, validDenominator: 0, grepCalls: 0, askCalls: 0 };
  for (const qid of Object.keys(results.cells)) {
    for (const g of GROUPS) {
      const cell = results.cells[qid][g];
      const v = cell.verdict ?? "SKIPPED";
      byGroup[g][v] = (byGroup[g][v] ?? 0) + 1;
      byGroup[g].grepCalls += cell.grepCalls ?? 0;
      byGroup[g].askCalls += cell.askCalls ?? 0;
      if (v === "CORRECT" || v === "INCORRECT") byGroup[g].validDenominator += 1;
    }
  }
  for (const g of GROUPS) {
    byGroup[g].accuracyValid = byGroup[g].validDenominator > 0
      ? +(byGroup[g].CORRECT / byGroup[g].validDenominator).toFixed(4) : null;
  }
  return {
    denominatorRule: "VALID 口径 = CORRECT+INCORRECT 进分母；UNDECIDABLE/INVALID 单列，不混进分母",
    byGroup,
  };
}

function printSummary(/** @type {any} */ results) {
  process.stdout.write("\n=== 汇总（VALID 口径；INVALID/UNDECIDABLE 单列）===\n");
  for (const g of GROUPS) {
    const s = results.summary.byGroup[g];
    process.stdout.write(
      `  ${g.padEnd(10)} 正确 ${s.CORRECT}/${s.validDenominator}`
      + `（accuracy=${s.accuracyValid === null ? "n/a" : s.accuracyValid}）`
      + `｜INCORRECT=${s.INCORRECT} UNDECIDABLE=${s.UNDECIDABLE} INVALID=${s.INVALID} SKIPPED=${s.SKIPPED ?? 0}`
      + `｜grepCalls=${s.grepCalls} askCalls=${s.askCalls}\n`,
    );
  }
  process.stdout.write(`结果已写入：${results.outPath ?? DEFAULT_RESULTS_PATH}\n`);
}

main().then((code) => { process.exitCode = code; }).catch((err) => {
  process.stderr.write(`FATAL ${String(/** @type {any} */(err)?.stack ?? err).slice(0, 2000)}\n`);
  process.exitCode = 2;
});
