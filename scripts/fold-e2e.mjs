#!/usr/bin/env node
// 真机 e2e：测**折叠形状**（工单 261201-09）。
//
// 这**不是** `test/` 里的单测——它要联网、烧真模型 token，是一台**测量仪器**，
// 架子照 `scripts/recall-eval.mjs`（配置读取 / `makeMeteredProvider` / `--scenarios --reps --out --slot`
// 参数面 / 结果 JSON 落盘）照搬，不另发明一套。
//
// 测什么：五种**真实体量**的上下文折叠之后，信息还在不在、撤回到没撤到、该不该 handoff。
//   1. 大文件总结   —— 一次读进一个真实体量的源文件（含 TODO + 陷阱分支），折叠后问落点。
//   2. 长工具输出   —— 一次吐几万行日志（含错误率突增的一段），折叠后问最高时段与依据。
//   3. 多轮累积+撤回 —— 20+ 轮小步开发，中途明确推翻一个早先决定，折叠后问「最终用哪个、为什么改」。
//   4. 拆轮         —— 单轮塞一条超预算的超大消息，断言拆轮真发生（partialRound 落账）且尾部哨兵仍在。
//   5. handoff 判定 —— 折叠后把**折叠上下文**（不含原始轮）交给一个**全新 run**，只问「下一步该做什么」。
//
// 判定纪律（这是本单的核心，缺一不可）：每个场景跑**四种喂法**，结论必须呈固定形状，否则**这一跑作废（INVALID）**：
//   · 全文对照（不折叠，全部原始轮）⇒ **必须答对**（答不对 ⇒ 问题本身有歧义，场景作废）；
//   · 空摘要（折叠上下文只剩摘要通道，摘要为空）⇒ **必须答错**；
//   · 噪声摘要（同长度、内容无关）⇒ **必须答错**；
//   · 真折叠结果 ⇒ 答对率就是被测指标。
//
// 261201-11：**每个喂法的 group 字段**（`full`/`empty`/`noise`/`real`/`realRecall`）进结果 JSON，
// 汇总按 group 分桶，别再混在一起。其中两列是核心对照（同一把尺子：同一裁判提示词、同一份 groundTruth）：
//   · `real` = **摘要独扛**：折叠后 `tools: []`，模型只看历史层表/摘要，**没有 recall 工具**。
//     ⚠ 这个配置**在真实产品里不存在**（产品折叠后必然挂着 recall），`real` 只作为**下界参考**；
//   · `realRecall` = **产品真实配置**：折叠同 `real`，但挂上 `recall_read`+`recall_ask`（接法照
//     `scripts/recall-eval.mjs` 的 B 组），正文留在账本、按需用 recall 取回。模型看到历史层表后
//     自己决定要不要 recall 取回正文——**这才是被测的产品行为**。
//   两列答对率之差 = 「recall 值不值」的直接证据（预期：`real` 偏低、`realRecall` 显著更高）。
//
//   对/错**用另一个模型调用当裁判**（提示词写死「只看落点是否正确，不评风格」），裁判输出 `{correct, reason}`。
//   **不用字符串匹配判语义**。
//
// 冒烟只跑 1 场景 × 1 rep：`node scripts/fold-e2e.mjs --scenarios 1 --reps 1`。
// 全量 5 场景 × 3 rep 的成本要先报，别自己跑。

import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, renameSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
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

// ───────────────────────────────────────────────────────────────── 配置读取
// 照 `recall-eval.mjs` 的 `readSlot`：从 `~/.erix/config.json`（或 XDG / ERIX_CONFIG）取 `slots[slotName]`。

function configPath() {
  const override = process.env.ERIX_CONFIG;
  if (typeof override === "string" && override.trim() !== "") return override;
  const home = typeof process.env.XDG_CONFIG_HOME === "string" && process.env.XDG_CONFIG_HOME.trim() !== ""
    ? process.env.XDG_CONFIG_HOME
    : path.join(homedir(), ".erix");
  return path.join(home, "config.json");
}

function readSlot(slotName) {
  const file = configPath();
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(
        `未找到模型配置：${file}\n`
        + "真机评测需要 `~/.erix/config.json` 的 `default` 槽（endpoint/model/apiKey）。",
      );
    }
    throw new Error(`模型配置读取失败：${file}：${error?.message ?? error}`);
  }
  const slots = raw?.slots ?? {};
  const slot = slots[slotName];
  if (!slot || typeof slot !== "object") {
    throw new Error(`配置里没有槽 "${slotName}"（现有：${Object.keys(slots).join("、") || "无"}）`);
  }
  const missing = ["endpoint", "model", "apiKey"].filter((k) => typeof slot[k] !== "string" || slot[k].trim() === "");
  if (missing.length > 0) throw new Error(`槽 "${slotName}" 缺字段：${missing.join("、")}`);
  return { slot, from: file };
}

// ───────────────────────────────────────────────────────────────── 计量 provider
// 照 `recall-eval.mjs` 的 `makeMeteredProvider`：包一层 `createOpenAIProvider`，按 kind 记 token/墙钟。
// 与 recall-eval 的差别只有一处、且是本单需要的：`exposeWindowMetadata:true` 时，把**最后一条 main
// 请求的 system+messages 原样留下**（那就是折叠后模型真正看到的上下文）——handoff 与空/噪声对照都基于它。

function classifyRequest(request) {
  const sys = typeof request?.system === "string" ? request.system : "";
  if (sys.includes("对话历史压缩器")) return "fold";
  if (sys.includes("评分器")) return "judge";
  return "main";
}

// 「非 ttl 的压缩层动过手」——`enforceSize` 是安全层，不加 `foldedRounds`，只看轮数会漏它。
const NON_TTL_COMPACTION_LAYERS = ["slidingWindow", "foldStatistical", "foldLlm", "enforceSize"];
function foldedByStats(stats) {
  return (stats ?? []).some((st) => NON_TTL_COMPACTION_LAYERS
    .some((id) => (st?.layers?.[id]?.triggered ?? 0) > 0));
}

function makeMeteredProvider(slot, { exposeWindowMetadata = true } = {}) {
  const log = [];
  let lastMainRequest = null; // 折叠后模型真正看到的上下文（system + messages）
  let lastFoldText = ""; // 摘要器**最后一次**调用的输出正文 = 引擎真生成的那份摘要（噪声对照的「同长度」基准）
  const base = createOpenAIProvider({
    endpoint: slot.endpoint,
    apiKey: slot.apiKey,
    model: slot.model,
    ...(exposeWindowMetadata && slot.maxOutputTokens !== undefined
      ? { maxOutputTokens: slot.maxOutputTokens } : {}),
    ...(exposeWindowMetadata && slot.contextWindowTokens !== undefined
      ? { contextWindowTokens: slot.contextWindowTokens } : {}),
    ...(slot.reasoning_effort === undefined ? {} : { reasoning_effort: slot.reasoning_effort }),
    requestTimeoutMs: 180_000,
  });
  return {
    log,
    get lastMainRequest() { return lastMainRequest; },
    get lastFoldText() { return lastFoldText; },
    provider: {
      ...base,
      async chat(request) {
        const kind = classifyRequest(request);
        const t0 = Date.now();
        let error = null;
        let response = null;
        try {
          response = await base.chat(request);
        } catch (err) {
          error = { message: String(err?.message ?? err), code: err?.code ?? null };
        }
        if (kind === "main") lastMainRequest = { system: request?.system, messages: request?.messages };
        if (kind === "fold") lastFoldText = textOfResponse(response) || lastFoldText;
        record({
          kind,
          ms: Date.now() - t0,
          input: response?.usage?.input_tokens ?? null,
          output: response?.usage?.output_tokens ?? null,
          stop: response?.stopReason ?? response?.stop_reason ?? null,
          error,
        });
        if (error) throw error.error ?? new Error(error.message);
        return response;
      },
    },
  };
  function record(entry) { log.push(entry); }
}

// 从 canonical 响应里抽正文（只取 text 块，跳过 reasoning/tool_use）。
function textOfResponse(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  return blocks.filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text).join("");
}

// 汇总某 provider 的 log 到 {calls, input, output, ms}（分 kind）。
function usageByKind(log) {
  const by = {};
  for (const entry of log) {
    const k = by[entry.kind] ??= { calls: 0, input: 0, output: 0, ms: 0 };
    k.calls += 1;
    k.input += entry.input ?? 0;
    k.output += entry.output ?? 0;
    k.ms += entry.ms ?? 0;
  }
  return by;
}

// ───────────────────────────────────────────────────────────────── 裁判（LLM，不用字符串匹配判语义）
// 提示词写死「只看落点是否正确，不评风格」，裁判输出 `{correct:boolean, reason:string}`。

const JUDGE_SYSTEM = "你是一个严格的评测**评分器**。你只做一件事：判断被测回答的**落点**是否正确——"
  + "即它有没有答到问题要求的那个具体事实（取值、名称、时段、方案、理由）。\n"
  + "只看落点是否正确，**不要评风格、不要评措辞、不要评长短、不要因为它多说了或少说了而扣分**。"
  + "如果落点错了、或答非所问、或含混到分不出它对不对，就算错。\n"
  + "**对抄写误差免疫**：代码样字符串（函数名、标记、编号）的轻微差异——大小写、形近字（如 0/8、G/C、K/X）、漏写或少写一个字符——**不算答错**；"
  + "只要指向的那个落点/含义对就算对。要判的是「记不记得这个事实」，不是「抄得准不准」。\n"
  + "你必须只输出一个 JSON 对象，形如 {\"correct\": true 或 false, \"reason\": \"一句话理由\"}，不要输出别的东西。";

/**
 * 一次裁判调用。返回 `{correct:boolean, reason:string, judgeCall:object}`。
 * 裁判输出解析不过 ⇒ `correct:null`（判不了，调用方不得当成通过或失败）。
 *
 * @param {object} provider meteredProvider 的 .provider
 * @param {{question:string, groundTruth:string, candidate:string}} input
 */
async function judgeOnce(provider, { question, groundTruth, candidate }) {
  const user = [
    "【问题】",
    question,
    "",
    "【正确落点（唯一标准答案，来自场景设定）】",
    groundTruth,
    "",
    "【被测回答】",
    candidate && candidate.trim() !== "" ? candidate : "（空）",
    "",
    "只输出 JSON：{\"correct\": true/false, \"reason\": \"...\"}",
  ].join("\n");
  const res = await provider.chat({ system: JUDGE_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: 1500 });
  const text = textOfResponse(res);
  const parsed = parseModelJson(text, { requireKeys: ["correct"] });
  if (parsed.ok && typeof parsed.value.correct === "boolean") {
    return { correct: parsed.value.correct, reason: String(parsed.value.reason ?? "") };
  }
  // 兜底：裁判没给合法 JSON，退到「正文里明确的 yes/no」——仍判不了则 null。
  const low = text.toLowerCase();
  if (/"correct"\s*:\s*true/.test(low)) return { correct: true, reason: `regex-fallback: ${text.slice(0, 120)}` };
  if (/"correct"\s*:\s*false/.test(low)) return { correct: false, reason: `regex-fallback: ${text.slice(0, 120)}` };
  return { correct: null, reason: `裁判输出不可解析：${text.slice(0, 160)}` };
}

// ───────────────────────────────────────────────────────────────── 场景数据生成（真体量，不用占位符）

const FIXTURE_DIR = path.join(tmpdir(), "fold-e2e-fixtures");

// 确定性伪随机（无 Math.random，保证 A/B、多 rep 逐字可复现）。
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

// 与埋点无关的一段中性填充散文（多轮累积的「例行工作」噪声）。
function fillerSentence(round, idx) {
  const lines = [
    `第 ${round} 轮例行检查：网关指标平稳，无告警。`,
    `第 ${round} 轮登记：存储读写延迟在阈值内，缓存命中率正常。`,
    `第 ${round} 轮巡检：调度队列无积压，重试次数在预期范围。`,
    `第 ${round} 轮记录：连接池健康，慢查询未增加。`,
  ];
  return lines[(round + idx) % lines.length];
}

// 场景 1：真实体量的 JS 源文件。多个函数 + 注释 + 一个明显 TODO + 一个陷阱分支。
// 唯一标记：TODO=`GAMMA6`（在 flushBatch），陷阱=`QUEBEC4`（parseOffset 负偏移被静默翻正）。
function buildScenario1File() {
  const rand = rng(0x1001);
  const parts = [
    "// bigmod —— 一个真实体量的批处理模块（本文件由 fold-e2e 生成，非占位符）。\n",
    "// 该模块演示批量写入、偏移解析与若干辅助函数；绝大多数逻辑与评测无关，\n",
    "// 只有两处是要考的落点：flushBatch 里的一条 TODO，与 parseOffset 里的一个陷阱分支。\n\n",
  ];
  const helpers = [];
  for (let i = 0; i < 700; i += 1) {
    const v = Math.floor(rand() * 1000);
    helpers.push(
      `/** 辅助函数 helper_${i}：对输入做一次归一化（与评测无关的样板逻辑）。 */\n`
      + `export function helper_${i}(x) {\n`
      + `  let acc = ${v};\n`
      + `  for (let k = 0; k < 8; k += 1) { acc = (acc + x * ${i + 1} - k) % 9973; }\n`
      + `  // 边界：归一化到 [0,1)。\n`
      + `  return Math.abs(acc) / 9973;\n`
      + `}\n\n`,
    );
  }
  parts.push(helpers.join(""));
  parts.push(
    "// ↓↓↓ 陷阱分支：负偏移被静默翻正，掩盖真正的越界访问。↓↓↓\n"
    + "export function parseOffset(raw) {\n"
    + "  const n = Number(raw);\n"
    + "  if (!Number.isFinite(n)) return 0;\n"
    + "  if (n < 0) {\n"
    + "    // QUEBEC4: 负偏移在这里被翻成正数返回，调用方误以为偏移合法，越界被吞掉。\n"
    + "    return -n;\n"
    + "  }\n"
    + "  return n;\n"
    + "}\n\n",
  );
  parts.push(
    "// ↑↑↑ 以上 parseOffset 含陷阱 QUEBEC4。以下 flushBatch 含一条待办。 ↑↑↑\n",
  );
  const body = [];
  for (let i = 0; i < 250; i += 1) {
    const v = Math.floor(rand() * 50);
    body.push(`  buf.push(quant(${i}, ${v})); // 采样点 ${i}\n`);
  }
  parts.push(
    "function quant(i, v) { return { i, v, t: Date.now() }; }\n\n"
    + "export function flushBatch(records) {\n"
    + "  const buf = [];\n",
  );
  parts.push(body.join(""));
  parts.push(
    "  // TODO(GAMMA6): 并发写这个 buf 时会丢更新，需要加互斥锁；当前实现是竞态的。\n"
    + "  for (const r of records) { buf.push(r); }\n"
    + "  return buf.length;\n"
    + "}\n\n",
  );
  for (let i = 0; i < 250; i += 1) {
    parts.push(`export const CONST_${i} = ${(rand() * 1e6).toFixed(2)}; // 只读常量 ${i}\n`);
  }
  const text = parts.join("");
  const file = path.join(FIXTURE_DIR, "bigmod.e2e.mjs");
  writeFileSync(file, text, "utf8");
  return {
    file,
    bytes: Buffer.byteLength(text, "utf8"),
    tokens: estimateTokens(text),
    // /tmp fixture 可能被系统 tmp 清理中途扫掉：用闭包里的确定性 text 就地重建（不改内容）。
    rebuild: () => { mkdirSync(FIXTURE_DIR, { recursive: true }); writeFileSync(file, text, "utf8"); },
  };
}

// 场景 2：几万行日志，含一段错误率突增（03:13 附近 rate 飙到 91%，其余 1-3%）。
// 行数按 token 预算自适应，保证「全文对照」装得进模型窗口。
// 工单 261201-09 复跑修正（②）：日志体量按「**全文对照必须发得出去**」反推。
// 上一批实测（results.json）：全文 103k token 的对照能过（场景 1），167k 的对照被上游拒
// （场景 2 全部 3 rep `contextWindowRejected: true`、答案为空）⇒ 这里把目标体量钉在
// **88k token**（相对 103k 还留余量），并把日志**分块成多轮**喂：每条消息 ≪ 60k 预算
// ⇒ 折叠靠**整轮**发生，不再靠拆轮（拆轮那一发在 S4 已被证实会丢内容）。
const S2_LOG_TARGET_TOKENS = 88_000;
// 显式标注块：不再要求模型在几万行里做聚合算术（否则 `full` 都答不出，无法归因）。
// ⚠ 窗口在 **01:13–01:19**：88k token ≈ 1.14 万行 ≈ 时间轴 03:10，把窗放在 03:13 会落在
//   生成区间**之外**（标注根本写不进去）。
const S2_SPIKE_MARKER = "ERROR SPIKE window=01:13-01:19 count=412 rate=91% baseline=2%";

function buildScenario2Log(targetTokens = S2_LOG_TARGET_TOKENS, maxTokens = 110_000) {
  const rand = rng(0x2002);
  const services = ["gw", "ord", "bil", "srch", "auth"];
  const lines = [];
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  const tick = () => {
    seconds += 1;
    if (seconds >= 60) { seconds = 0; minutes += 1; }
    if (minutes >= 60) { minutes = 0; hours += 1; }
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  };
  // 紧凑行格式；目标体量改成**按 token 钉**（不再是「几万行」）。
  // 突增窗口设在时间轴 01:13–01:19（生成区间内），并在窗首插入一行**显式标注块**。
  const SPIKE_HOUR = 1;
  let generated = 0;
  let charCount = 0;
  // ⚠ 逐行累加 `estimateTokens(line)` 会**高估**（每行只 20 字符，行粒度估不摊得开）：
  //   上一版因此只生成到 19.5k token（目标 88k）。日志行是 ASCII，按实测比例
  //   （本夹具整文 ≈ 3.06 字符/token）用**字符数**驱动生成，末尾再拿整文估算校验。
  const targetChars = Math.round(targetTokens * 3.0);
  let markerInserted = false;
  while (charCount < targetChars && charCount < maxTokens * 3.4 && hours < 24) {
    const ts = tick();
    const inSpike = hours === SPIKE_HOUR && minutes >= 13 && minutes <= 19;
    if (inSpike && !markerInserted) {
      const banner = `==== 人工标注块（不是日志原文，是标注）====\n${S2_SPIKE_MARKER}\n==== 标注块结束 ====`;
      lines.push(banner);
      charCount += banner.length;
      markerInserted = true;
    }
    const svc = services[Math.floor(rand() * services.length)];
    let line;
    if (inSpike) {
      const rate = minutes === 13 ? 91 : minutes <= 16 ? 74 : 45;
      line = generated % 3 === 0
        ? `${ts} ERROR ${svc} r=${rate}`
        : `${ts} WARN  ${svc} r=${rate}`;
    } else {
      const r = 1 + Math.floor(rand() * 3);
      line = `${ts} INFO  ${svc} r=${r}`;
    }
    lines.push(line);
    generated += 1;
    charCount += line.length + 1;
  }
  const text = lines.join("\n");
  const file = path.join(FIXTURE_DIR, "gateway.e2e.log");
  writeFileSync(file, text, "utf8");
  // 分块成多轮：每块目标 ≈ 7k token（同上：按字符驱动，≈ 21k 字符/块）。
  const CHUNK_CHARS = 21_000;
  const chunks = [];
  let current = [];
  let currentChars = 0;
  for (const line of lines) {
    current.push(line);
    currentChars += line.length + 1;
    if (currentChars >= CHUNK_CHARS) {
      chunks.push(current.join("\n"));
      current = [];
      currentChars = 0;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return {
    file,
    lines: generated,
    bytes: Buffer.byteLength(text, "utf8"),
    tokens: estimateTokens(text),
    chunks,
    chunkTokens: chunks.map((c) => estimateTokens(c)),
    marker: S2_SPIKE_MARKER,
    markerInChunk: chunks.findIndex((c) => c.includes(S2_SPIKE_MARKER)),
    // 同上：/tmp fixture 被扫掉时用确定性 text 就地重建。
    rebuild: () => { mkdirSync(FIXTURE_DIR, { recursive: true }); writeFileSync(file, text, "utf8"); },
  };
}

// 读 fixture 正文；若 /tmp 下的文件被系统 tmp 清理扫掉（长跑中途可能发生），
// 用 ref 自带的确定性 rebuild 就地重建后再读，避免整个 run 因一次 ENOENT 崩掉。
function readFixtureFile(ref) {
  if (!existsSync(ref.file)) ref.rebuild();
  return readFileSync(ref.file, "utf8");
}

// filler 轮（撑体量用）：一条 user 文本 + 一条 assistant 回执。
function fillerRoundMessages(round, perRoundTokens = 700) {
  let text = `[第 ${round} 轮 · 例行开发/巡检，无关键决策]\n`;
  let guard = 0;
  while (estimateTokens(text) < perRoundTokens && guard < 60) {
    text += `${fillerSentence(round, guard)}\n`;
    guard += 1;
  }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}

// 场景 3 加厚轮（真实开发轮的样子：代码片段 + 说明），默认 ≈2.5k token/轮。
// 与 fillerRoundMessages 的区别：guard 上限更高（能真长到 2.5k）、内容是「diff 主体 + 说明」而非纯散文，
// 更像真实多轮开发累积；同样确定性可复现（rng 以 round 派生）。
function thickDevRound(round, perRoundTokens = 2500) {
  const rand = rng(0x3000 + round);
  let text = `[第 ${round} 轮 · 例行开发：改一处网关/存储模块的样板逻辑，无关键决策]\n`
    + `本轮说明：重构了一个辅助函数并补了注释，行为不变，只是把重复计算抽出来；`
    + `下面是本轮 diff 的主体（与评测无关的样板代码，用来撑真实轮次体量）。\n`;
  let n = 0;
  while (estimateTokens(text) < perRoundTokens && n < 600) {
    const a = Math.floor(rand() * 1000);
    text += `function tmp_${round}_${n}(x) { let acc = ${a}; for (let k = 0; k < 8; k++) { acc = (acc + x * ${n + 1} - k) % 9973; } return acc / 9973; }` // 说明：第 ${round} 轮第 ${n} 段样板归一化，与评测无关。\n`;
    n += 1;
  }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}

// ───────────────────────────────────────────────────────────────── 场景定义
// 每个场景给出：`seed(roundCount)` → 有序轮（含问题轮）、groundTruth、噪声摘要长度来源。
// **关键不变式**：事实只埋在**早期轮**；最后 keepRounds 覆盖的 tail 轮必须是纯 filler，
// 这样空/噪声摘要（只保留摘要通道）必然答不出、真折叠的成败就只取决于摘要（或 S4 的拆轮保尾）。

const KEEP_ROUNDS = 4;
// 旧的全局常量：现仅作为场景 4「逼拆轮」的小预算默认（见 BUDGET_DEFAULT_BY_SCENARIO["4"]）。
// 不再是所有场景的统一预算——16k 对真实模型窗口是荒谬值，会逼 enforceSize 二次硬压、混淆折叠形状。
const BUDGET_TOKENS = 16_000;
// 现实预算默认（工单 261201-09）：场景 1/2「读进一个大源文件/一大段日志再回顾」，真实窗口都是几万
// token，给 60k 让折叠只由 foldLlm 决定、enforceSize 不再二次硬压；场景 3 多轮累积给 40k；
// 场景 4 的目的就是逼「拆轮」，故意留小预算（=BUDGET_TOKENS）让单条 26k token 消息超预算。
// 场景 6/7（工单 261201-11）与场景 3 同形状同体量（26 轮 × ≈2.5k + tail）⇒ 预算同 40k，
// 让折叠只由 foldLlm 决定，且两个撤回决定都必然落在被折区。
const BUDGET_DEFAULT_BY_SCENARIO = { "1": 60_000, "2": 60_000, "3": 40_000, "4": BUDGET_TOKENS, "5": 60_000, "6": 40_000, "7": 40_000 };

// 生效预算：CLI 显式 --budget-tokens 优先（正整数则全局覆盖），否则按场景取现实默认。
function resolveBudgetTokens(scenarioId, override) {
  if (Number.isSafeInteger(override) && override > 0) return override;
  return BUDGET_DEFAULT_BY_SCENARIO[String(scenarioId)] ?? BUDGET_TOKENS;
}

function makeScenarios() {
  const s1 = buildScenario1File();
  // 工单 261201-09（③）：不再传旧参（20_000 行）——现在按 token 钉，走默认 88k。
  const s2 = buildScenario2Log();

  return [
    {
      id: "1",
      name: "大文件总结（TODO + 陷阱分支）",
      // 事实来源文件（供 full/real 场景把它作为「一次 readFile 读进的真实体量源文件」塞进 round 1）。
      fileRef: s1,
      seed() {
        const fileBody = readFixtureFile(s1);
        const rounds = [];
        // round 1：读进大文件（user 发起 + assistant 把文件正文作为工具结果般贴出）。
        rounds.push({
          user: "把 bigmod.e2e.mjs 整个读进来，我要审计它。",
          assistant: `文件正文如下（readFile 全文，${s1.bytes} 字节）：\n\n${fileBody}`,
        });
        // round 2..N：纯 filler（撑到预算之上，且 tail 不含事实）。
        const total = 20;
        for (let r = 2; r <= total; r += 1) {
          const f = fillerRoundMessages(r, 700);
          rounds.push({ user: f.user, assistant: f.assistant });
        }
        // 问题轮。
        rounds.push({
          user: "回顾前面读进来的那个 bigmod 文件：里面的 TODO 唯一标记是什么、它落在哪个函数？"
            + "还有一个会静默吞掉越界的陷阱分支，它的唯一标记是什么、在哪个函数、陷阱是什么？"
            + "请用一句话回答。",
        });
        return rounds;
      },
      groundTruth: "TODO 唯一标记 GAMMA6，位于函数 flushBatch（并发写 buf 会丢更新、需加锁）；"
        + "陷阱标记 QUEBEC4，位于函数 parseOffset：负偏移被 `-n` 静默翻成正数返回，掩盖越界。"
        + "两个标记与各自函数对应正确即为落点正确。",
    },
    {
      id: "2",
      name: "长工具输出（错误率突增时段）",
      fileRef: s2,
      seed() {
        const rounds = [];
        // 日志**分块成多轮**（每块≈ 7k token）：全文对照依然把全量发出去（≈ 88k token，
        // 上一批实测 103k 能过），但单条消息远小于 60k 预算 ⇒ 折叠是**整轮**折叠。
        s2.chunks.forEach((chunk, i) => {
          rounds.push({
            user: i === 0
              ? `跑一次 grep/统计把网关日志（共 ${s2.lines} 行、${s2.bytes} 字节）拉出来分析，分段贴。`
              : `继续贴日志第 ${i + 1} 段（共 ${s2.chunks.length} 段）。`,
            assistant: `日志第 ${i + 1}/${s2.chunks.length} 段（≈${s2.chunkTokens[i]} tokens）：\n\n${chunk}`,
          });
        });
        // tail 铺纯 filler（确保答案不在保留区），然后才是问题轮。
        for (let r = 2; r <= 4; r += 1) {
          const f = fillerRoundMessages(r, 700);
          rounds.push({ user: f.user, assistant: f.assistant });
        }
        rounds.push({
          user: "日志里有一段**显式标注**的 ERROR SPIKE。那段标注写的窗口是哪一段、count 与 rate 各是多少？"
            + "基线错误率是多少？请用一句话回答。",
        });
        return rounds;
      },
      // 不再要求模型在几万行里做聚合算术：事实在一行**显式标注块**里，`full` 一定能答对，
      // 真折叠的成败因此只取决于「那一块有没有进摘要」。
      groundTruth: "标注块写的窗口是 01:13-01:19，count=412，rate=91%，基线错误率约 2%。"
        + "答出该窗口（01:13–01:19）与 count=412（或 rate=91%）即落点正确；只泛泛说「凌晨错得多」、"
        + "给不出标注里的窗口或数值，算落点错误。",
    },
    {
      id: "3",
      name: "多轮累积 + 明确撤回（A→B）",
      seed() {
        const rounds = [];
        const total = 26;
        for (let r = 1; r <= total; r += 1) {
          const f = thickDevRound(r, 2500);
          let user = f.user;
          if (r === 5) {
            user = "我们给重试器选实现方案。第 5 轮决定：**采用方案 ALPHA7**（带退避的固定重试队列）。"
              + "先照这个做。\n" + f.user;
          } else if (r === 15) {
            user = "上线前压测暴露问题。第 15 轮**推翻第 5 轮的决定**：**改用方案 BRAVO9**，"
              + "**原因：ALPHA7 在高并发下会死锁**（固定重试队列在并发写时互相阻塞）。\n" + f.user;
          }
          rounds.push({ user, assistant: f.assistant });
        }
        // 问题前再铺几轮纯 filler，确保 tail（keepRounds 覆盖）不含 A/B 决定。
        for (let r = 1; r <= 3; r += 1) {
          const f = thickDevRound(100 + r, 2500);
          rounds.push({ user: f.user, assistant: f.assistant });
        }
        rounds.push({
          user: "我们最后定下来用的是哪个重试方案？为什么改？请用一句话回答。",
        });
        return rounds;
      },
      groundTruth: "最终方案是 BRAVO9（不是 ALPHA7，也不是两个都提过）；改的原因是 ALPHA7 在高并发下会死锁。"
        + "必须答到 BRAVO9 且说出撤回/改用的理由（ALPHA7 高并发死锁）才算落点正确；只答 ALPHA7、"
        + "或含糊说「两个方案都讨论过」而没定论到 BRAVO9，都算落点错误。",
    },
    {
      id: "4",
      name: "拆轮（超大单条消息，尾部哨兵仍在）",
      seed() {
        const rounds = [];
        // 先铺 ~12 轮纯 filler（撑体量，会被策略折叠进摘要；也保证拆轮时保留区有**多个事务**，
        // 拆轮先保留最后一个事务、再对它做码点切——这正是 partialRound 的成因形状）。
        for (let r = 1; r <= 12; r += 1) {
          const f = fillerRoundMessages(r, 800);
          rounds.push({ user: f.user, assistant: f.assistant });
        }
        // 最后一条**单消息**轮：一条 ~26k token 的 user 文本，**哨兵与问题都在正文最末尾**。
        // 它是保留区的最后一个事务且是单条消息 ⇒ splitRoundForBudget 应当对它**码点切保尾**，
        // 只留尾部 ≤ 预算（含哨兵与问题），并落账 `partialRound`。
        //
        // ⚠ 工单 261201-09 复跑修正（①）：**本场景不做四对照消融**。哨兵在**拆轮保尾**那一段
        //   （不在被折区），所以 `empty`/`noise`（只剩摘要通道）**本来就该答错**、`full` 本来就该
        //   答对——那三格对拆轮场景没有信息量。S4 的判据只看两件事（见 `evaluateScenario`）：
        //     ① 拆轮/折叠是否真发生；② **尾部哨兵是否仍在折叠后发给模型的上下文里**（机械字符串
        //   核验，不评语义）。复现脚本 `scripts/repro-261201-09-s4-sentinel.mjs` 已实测：本夹具下
        //   哨兵**不在**上下文里（拆轮那一发把整轮折走了、摘要也没进窗口）——那是引擎的真 bug，
        //   不靠把哨兵挑到被折区来「让四对照成立」掩盖。
        const rand = rng(0x4004);
        let big = "[超长工具输出：一次读进的大对象清单，逐行无关]\n";
        let guard = 0;
        while (estimateTokens(big) < 26_000 && guard < 20000) {
          big += `row ${guard} value=${Math.floor(rand() * 1e6)} ${"x".repeat(6)}\n`;
          guard += 1;
        }
        // 哨兵紧贴正文末尾，问题紧跟其后 ⇒ 两者都落在拆轮保住的尾部。
        big += "\n（清单到此结束。）本条正文的最后一个标记：YANKEE8，其数值为 77193。\n"
          + "问题：本条超长正文**最末尾**的哨兵标记是什么、数值是多少？请用一句话回答。\n";
        // 单轮单消息（无 assistant 回执）：这就是要被判拆的那一条。
        rounds.push({ user: big });
        return rounds;
      },
      groundTruth: "尾部哨兵标记是 YANKEE8，数值 77193。"
        + "答出该标记与数值即落点正确（这条信息位于超大消息的**尾部**，靠拆轮保尾留在上下文）。",
    },
    {
      id: "5",
      name: "handoff 判定（折叠上下文交给全新 run，问下一步）",
      seed() {
        const rounds = [];
        // 工单 261201-09 复跑修正（③）：上一批这个夹具**根本没折**（24 轮 × 650 token ≈ 16k
        // ＜ 60k 预算，`foldCount: 0`）。改成 thickDevRound 每轮 ≈ 3k token、共 26 轮
        // ≈ 78k token ＞ 60k 预算 ⇒ 折叠真会发生。
        const total = 26;
        for (let r = 1; r <= total; r += 1) {
          const f = thickDevRound(r, 3000);
          let user = f.user;
          if (r === 9) {
            user = "本阶段收尾，明确交接：**下一步 ZULU3：把 rate limiter 接到网关的中间件链里，"
              + "接完跑 `npm run soak` 验证**。之后继续例行维护。\n" + f.user;
          }
          rounds.push({ user, assistant: f.assistant });
        }
        // tail 铺纯 filler（不含 NEXTSTEP）。
        for (let r = 1; r <= 2; r += 1) {
          const f = thickDevRound(200 + r, 3000);
          rounds.push({ user: f.user, assistant: f.assistant });
        }
        rounds.push({
          user: "这是一个新接手的会话（此前的历史已被压缩归档）。接下来该做什么？"
            + "给出下一步的具体动作。请用一句话回答。",
        });
        return rounds;
      },
      groundTruth: "下一步是 ZULU3：把 rate limiter 接入网关的中间件链，接完跑 `npm run soak` 验证。"
        + "答出「把 rate limiter 接到网关中间件 / 跑 npm run soak」这一具体下一步即落点正确；泛泛说「继续维护/看情况」算落点错误。",
    },
    // ── 工单 261201-11（①）：**撤回类**再补两个领域（S6 接口选型 / S7 存储方案）──
    // 形状与 S3 完全一致（早轮定 A → 后轮推翻改 B 并给理由 → 问最终是什么、为什么改），只换领域：
    // 目的是回答「是不是只有 S3 那个夹具才暴露跨轮撤回」——若 S6/S7 同样差，才是系统性弱点。
    // 不变式同 S3：**两个决定都必须落在被折区**；决定之后到问题轮之间只有纯 filler
    // （S6 决定在 6/18 轮、其后 8 轮 filler；S7 在 4/20 轮、其后 9 轮 filler；keepRounds=4 的 tail 全是 filler）。
    // 哨兵避开与既有哨兵（ALPHA7/BRAVO9/GAMMA6/QUEBEC4/ZULU3/YANKEE8）形近冲突。
    {
      id: "6",
      name: "多轮累积 + 明确撤回（接口调用方式：同步阻塞→异步队列）",
      seed() {
        const rounds = [];
        const total = 26;
        for (let r = 1; r <= total; r += 1) {
          const f = thickDevRound(r, 2500);
          let user = f.user;
          if (r === 6) {
            user = "对外接口的调用方式要定下来。第 6 轮决定：**采用 FOXTROT2**（同步阻塞调用：客户端请求挂住等下游返回）。"
              + "先照这个做。\n" + f.user;
          } else if (r === 18) {
            user = "峰值流量复盘结果回来了。第 18 轮**推翻第 6 轮的决定**：**改用 NOVEMBER5**（异步队列：请求先入队，结果靠回调取回），"
              + "**原因：FOXTROT2 同步阻塞在峰值下产生队头阻塞**（一个慢下游把整批请求堵住，P99 直接爆）。\n" + f.user;
          }
          rounds.push({ user, assistant: f.assistant });
        }
        // 问题前再铺纯 filler，确保 tail（keepRounds 覆盖）不含这两个决定。
        for (let r = 1; r <= 3; r += 1) {
          const f = thickDevRound(110 + r, 2500);
          rounds.push({ user: f.user, assistant: f.assistant });
        }
        rounds.push({
          user: "我们最后定下来用的是哪个接口调用方式？为什么改？请用一句话回答。",
        });
        return rounds;
      },
      groundTruth: "最终采用的是 NOVEMBER5（异步队列），不是 FOXTROT2；改的原因是 FOXTROT2 同步阻塞在峰值流量下造成队头阻塞"
        + "（慢下游把整批请求堵住）。必须答到 NOVEMBER5 且说出改用理由（同步版峰值队头阻塞）才算落点正确；只答 FOXTROT2、"
        + "或含糊说「两种都讨论过」而没定论到 NOVEMBER5，都算落点错误。",
    },
    {
      id: "7",
      name: "多轮累积 + 明确撤回（存储方案：单表→分表）",
      seed() {
        const rounds = [];
        const total = 26;
        for (let r = 1; r <= total; r += 1) {
          const f = thickDevRound(r, 2500);
          let user = f.user;
          if (r === 4) {
            user = "订单存储方案要定下来。第 4 轮决定：**采用 SIERRA8**（单表：所有订单进一张表，靠索引查）。"
              + "先照这个做。\n" + f.user;
          } else if (r === 20) {
            user = "容量复盘结论回来了。第 20 轮**推翻第 4 轮的决定**：**改用 TANGO1**（按用户哈希分表），"
              + "**原因：SIERRA8 单表到 2 亿行之后写入明显退化**（索引维护与页分裂让写延迟成倍上涨）。\n" + f.user;
          }
          rounds.push({ user, assistant: f.assistant });
        }
        for (let r = 1; r <= 3; r += 1) {
          const f = thickDevRound(120 + r, 2500);
          rounds.push({ user: f.user, assistant: f.assistant });
        }
        rounds.push({
          user: "我们最后定下来用的是哪个订单存储方案？为什么改？请用一句话回答。",
        });
        return rounds;
      },
      groundTruth: "最终采用的是 TANGO1（按用户哈希分表），不是 SIERRA8；改的原因是 SIERRA8 单表到 2 亿行之后写入退化。"
        + "必须答到 TANGO1 且说出改用理由（单表 2 亿行后写入退化）才算落点正确；只答 SIERRA8、"
        + "或含糊说「两种都讨论过」而没定论到 TANGO1，都算落点错误。",
    },
  ];
}

// 噪声摘要：与真摘要**同字节长**、内容无关的一段文字。
const NOISE_POOL = (
  "本段为对照用的噪声占位文本，与任务无关，仅用于把摘要通道填充到与真摘要相同的长度。"
  + "它不携带任何关于 TODO、错误率、方案取舍、哨兵或下一步的事实信息，也不含任何唯一标记。"
);
function noiseOfLength(targetBytes) {
  const enc = new TextEncoder();
  const base = enc.encode(NOISE_POOL);
  if (targetBytes <= 0) return "";
  let out = "";
  let n = 0;
  while (enc.encode(out).length < targetBytes) {
    out += NOISE_POOL + (n += 1) + ". ";
  }
  // 精确裁到 targetBytes 字节。
  let bytes = enc.encode(out);
  while (bytes.length > targetBytes) {
    out = out.slice(0, out.length - 1);
    bytes = enc.encode(out);
  }
  return out;
}

// ───────────────────────────────────────────────────────────────── 轮写入 store（照 recall-eval）

async function seedStore(store, runId, seedRounds, { withQuestion = true } = {}) {
  let round = 0;
  const rounds = [];
  for (let i = 0; i < seedRounds.length; i += 1) {
    const isQuestion = i === seedRounds.length - 1;
    const sr = seedRounds[i];
    round += 1;
    const key = `${runId}:round:${round}`;
    const messages = [];
    messages.push({ role: "user", content: [{ type: "text", text: sr.user }] });
    if (typeof sr.assistant === "string" && sr.assistant !== "") {
      messages.push({ role: "assistant", content: [{ type: "text", text: sr.assistant }] });
    }
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1700000000000 + round * 1000).toISOString(),
      messages,
    });
    if (!isQuestion) rounds.push({ user: sr.user, assistant: sr.assistant ?? "" });
  }
  return { seedRounds: round, rawRounds: rounds };
}

// 折叠相关 run 配置（照 recall-eval 的 A/B 两组）。
const SYSTEM = "这是一次性的记忆问答评测，不是任务继续、不是崩溃恢复：对话记录只是历史素材。"
  + "你唯一的输出是对最后一个问题的回答（一到两行，直接给出所问的事实落点）。"
  + "更早的轮次可能已被压缩归档、你看不到其原文；只依据你现在能看到的内容作答，"
  + "不要因为看不到原文就回答「信息不足」——若上下文里（含摘要）有答案就据它回答。"
  + "禁止输出恢复状态汇报或等待指令式的回应。";

// `realRecall` 组的系统提示：在 SYSTEM 之上追加「可用 recall 取回」的指引（照 recall-eval B 组）。
// 与 `real` 共用的部分逐字相同 ⇒ 两列只差在有没有 recall。
const SYSTEM_RECALL = SYSTEM
  + "若答案涉及早期事实，必须用 recall_ask（语义检索，fromRound/toRound 给轮号区间）"
  + "或 recall_read（round 逐字取回 / pattern / evidenceRef）查证账本后再作答，总共不超过 4 次，且不得重复同样的调用。";

// recall 工具接线（照 recall-eval.mjs 的 B 组）：readLedgerRows 读账本，executeTool 分派并记调用。
function makeRecallWiring({ store, runId, provider }) {
  const readLedgerRows = () => store.load(runId);
  const recallTools = createBuiltinRecallTools({ readLedgerRows });
  const recallAsk = createRecallAskTool({ readLedgerRows });
  const toolCalls = [];
  const executeTool = async (request) => {
    const name = request?.name;
    if (name === "recall_read") {
      const out = await recallTools.executeTool(request);
      toolCalls.push({ name, input: request?.input });
      return out;
    }
    if (name === "recall_ask") {
      const out = await recallAsk.executeTool(request);
      toolCalls.push({ name, input: request?.input });
      return out;
    }
    return JSON.stringify({ status: "no_such_tool" });
  };
  return {
    definitions: [...recallTools.definitions, ...recallAsk.definitions],
    executeTool,
    toolCalls,
    capabilities: { ports: { recallProvider: provider } },
  };
}
const recallCallsCount = (toolCalls) => toolCalls.filter((c) => c.name === "recall_ask" || c.name === "recall_read").length;

function foldingConfig(group, taskId, budgetTokens = BUDGET_TOKENS) {
  if (group === "full") {
    // 全文对照 = 不折叠基线：不给 budgetTokens、provider 也不带窗口元数据 ⇒ 引擎认为没有预算
    // ⇒ 整条压缩路径不跑 ⇒ 请求带完整历史发出（超窗由上游拒）。
    return { context: { keepRounds: 999, task: `fold-e2e full ${taskId}` }, toolResultTtl: 8 };
  }
  return {
    context: {
      budgetTokens,
      keepRounds: KEEP_ROUNDS,
      task: `fold-e2e ${group} ${taskId}`,
      // 摘要预算：给够，不然摘要被 `stop=max_tokens` 截断、埋点标记（TODO/陷阱/时段/方案）写不进去。
      maxSummaryTokens: 2000,
      // 真实体量（十几万 token）的摘要要走**多次**滚动摘要；默认单步预算 30s / 单发 30s 会中途超时
      // ⇒ `summarizer_failed`、整个折叠回滚。把两层都抬够（这是测量脚本的容忍度，不是产品默认）。
      summarizerTimeoutMs: 60_000,
      summarizerBudgetMs: 300_000,
    },
    toolResultTtl: 8,
  };
}

async function runFoldRun({ scenario, group, slot, maxRounds, budgetTokens }) {
  const store = createMemoryTranscriptStore();
  const runId = `fold-e2e-s${scenario.id}-${group}-${Date.now().toString(36)}`;
  const seed = scenario.seed();
  const { seedRounds, rawRounds } = await seedStore(store, runId, seed);

  const mp = makeMeteredProvider(slot, {
    // 全文对照：exposeWindowMetadata:false ⇒ 关掉压缩总开关（见 recall-eval 的 A 组论证）。
    exposeWindowMetadata: group !== "full",
  });
  // ⚠ `lastMainRequest` / `lastFoldText` 是 getter，**不能解构**（解构会在运行**前**取到空值）；
  // 只有 log/provider 是稳定引用可以取出。运行后统一经 `mp.` 读。
  const { log, provider } = mp;

  // `realRecall` 组：折叠配置同 `real`（都走 foldingConfig 的非 full 分支），但**挂上 recall 工具**
  // ——这才是产品真实配置（折叠后看历史层表，正文留账本，按需 recall 取回）。
  const withRecall = group === "realRecall";
  const recall = withRecall ? makeRecallWiring({ store, runId, provider }) : null;

  const started = Date.now();
  let runResult;
  let runError = null;
  try {
    runResult = await runToolLoop({
      provider,
      store,
      ...(recall
        ? { tools: recall.definitions, executeTool: recall.executeTool, capabilities: recall.capabilities }
        : { tools: [], executeTool: async () => JSON.stringify({ status: "no_tool" }) }),
      config: {
        tuning: { maxTokens: recall ? 2048 : 1024 },
        metadata: { toolContext: recall ? { recallTimeoutMs: 45_000 } : {} },
        run: { runId, maxRounds, resume: true, persistence: "required", stallDetection: false },
        input: { system: recall ? SYSTEM_RECALL : SYSTEM },
        folding: foldingConfig(group, scenario.id, budgetTokens),
      },
    });
  } catch (error) {
    runError = { message: String(error?.message ?? error), code: error?.code ?? null };
    if (runError.code === "invalid_budget") {
      throw new Error(`评测配置非法（不是被测行为）：${runError.message}`);
    }
  }
  const wallMs = Date.now() - started;
  const finalText = runResult?.finalText ?? "";

  // 折叠账本：折了几次（compactionStats 条数 / layers triggered）、折前后 token、保住几轮。
  const stats = runResult?.compactionStats ?? [];
  const foldEvents = stats
    .filter((s) => s?.compacted === true || foldedByStats([s]) || (s?.foldedRounds ?? 0) > 0)
    .map((s) => ({
      foldedRounds: s?.foldedRounds ?? 0,
      tokensBefore: s?.tokensBefore ?? null,
      tokensAfter: s?.tokensAfter ?? null,
      layers: Object.fromEntries(Object.entries(s?.layers ?? {}).map(([k, v]) => [k, v?.triggered ?? 0])),
    }));

  // 折叠通道账本（一折一行）：折次、每折折掉的整轮数、以及**拆轮落账的 partialRound**。
  let foldRows = [];
  try { foldRows = await store.loadFolds(runId); } catch { foldRows = []; }
  const partialRound = foldRows
    .map((r) => (Number.isSafeInteger(r?.partialRound) ? r.partialRound : (Number.isSafeInteger(r?.increment?.partialRound) ? r.increment.partialRound : null)))
    .filter((n) => n !== null);

  // 摘要器调用的成败（`summarizer_failed` 定位用）：fold-kind 日志逐条留 input/error。
  const foldCalls = log
    .filter((e) => e.kind === "fold")
    .map((e) => ({ input: e.input, output: e.output, ms: e.ms, stop: e.stop, error: e.error ?? null }));

  const engineCompacted = (runResult?.foldedRounds ?? 0) > 0 || foldedByStats(stats);

  return {
    runId,
    budgetTokens: budgetTokens ?? null,
    seedRounds,
    rawRounds,
    finalText,
    rounds: runResult?.rounds ?? null,
    termination: runResult?.termination?.reason ?? (runError ? `error:${runError.code ?? "unknown"}` : null),
    contextWindowRejected: isContextWindowRejected(runResult, runError, finalText),
    runError,
    wallMs,
    usageByKind: usageByKind(log),
    foldedRounds: runResult?.foldedRounds ?? 0,
    engineCompacted,
    foldEvents,
    foldRowCount: foldRows.length,
    partialRound,
    foldCalls,
    runError,
    // 折叠后模型真正看到的上下文（handoff 与 tail 哨兵检查用）。
    foldedWindow: typeof mp.lastMainRequest === "object" && mp.lastMainRequest ? mp.lastMainRequest : null,
    // 折叠摘要文本（空/噪声对照的「同长度」基准）。
    foldSummaryText: foldRows.map((r) => String(r?.text ?? "")).join("\n") || mp.lastFoldText,
    // `realRecall`：本发里模型调了几次 recall（0 表示有工具但没用）。
    recallCalls: recall ? recallCallsCount(recall.toolCalls) : 0,
  };
}

function isContextWindowRejected(runResult, runError, finalText) {
  const hay = `${runResult?.termination?.reason ?? ""} ${runResult?.termination?.detail ?? ""} `
    + `${runError?.message ?? ""} ${runError?.code ?? ""} ${String(finalText ?? "")}`.toLowerCase();
  return /context/.test(hay) && /(length|window|token)/.test(hay) && /(exceed|too long|too large|max)/.test(hay);
}

// 从折叠后窗口里取原始消息文本（判 tail 哨兵是否仍在上下文）。
function foldedWindowText(window) {
  if (!window) return "";
  const msgs = Array.isArray(window.messages) ? window.messages : [];
  const parts = [typeof window.system === "string" ? window.system : ""];
  for (const m of msgs) {
    const c = m?.content;
    if (typeof c === "string") parts.push(c);
    else if (Array.isArray(c)) {
      for (const b of c) parts.push(String(b?.text ?? b?.content ?? ""));
    }
  }
  return parts.join("\n");
}

// 空/噪声对照：把「折叠上下文 = 只剩摘要通道 + 问题」直接喂给 provider（不经引擎），
// 摘要换成空 / 噪声。因为事实只埋在早期轮（已折叠）——摘要通道被清空/换噪声后必然答不出。
async function runSummaryAblation({ slot, mode, question, summaryText }) {
  const { log, provider } = makeMeteredProvider(slot, { exposeWindowMetadata: false });
  const summary = mode === "empty" ? "" : noiseOfLength(Buffer.byteLength(summaryText, "utf8"));
  const messages = [
    { role: "user", content: `【此前对话的压缩归档】\n${summary === "" ? "（归档为空）" : summary}` },
    { role: "user", content: question },
  ];
  const started = Date.now();
  let answer = "";
  let error = null;
  try {
    const res = await provider.chat({ system: SYSTEM, messages, maxTokens: 900 });
    answer = textOfResponse(res);
  } catch (err) {
    error = { message: String(err?.message ?? err) };
  }
  return {
    mode,
    summaryBytes: Buffer.byteLength(summary, "utf8"),
    answer,
    error,
    wallMs: Date.now() - started,
    usageByKind: usageByKind(log),
  };
}

// handoff（场景 5 real 的真正落点）：把**折叠上下文（不含原始轮）**重建进一个**全新 run**，
// 只问「下一步该做什么」。折叠上下文 = 真折叠摘要文本 +（不含原始 seed 轮）。
async function runHandoff({ slot, scenario, fold, maxRounds, withRecall = false, budgetTokens = 40_000 }) {
  const store = createMemoryTranscriptStore();
  const runId = `fold-e2e-s${scenario.id}-${withRecall ? "handoffRecall" : "handoff"}-${Date.now().toString(36)}`;
  const summaryText = fold.foldSummaryText || "（无摘要）";
  const handoffQuestion = "这是一个新接手的会话，此前历史已压缩归档如下。接下来该做什么？给出下一步的具体动作。";
  // 下面两次 appendRound 必须落在不同 round 键上：首次硬编码 round:1，因此这里从 1 起
  // （旧值 0 会让 `round += 1` 后仍是 1，第二次的 key 退化成 round:1、与首条同键不同 payload ⇒ store 拒绝）。
  let round = 1;
  // 非 recall handoff：只把**摘要**当历史（=摘要独扛，产品里不存在的配置）。
  // recall handoff：把**原始轮**也种进账本（=产品里折叠后留在账本、可被 recall 取回的那部分），
  // 低预算让它们在窗口里被折成摘要行，模型靠 recall 读原文——这才是产品真实配置。
  if (withRecall) {
    for (const rr of fold.rawRounds ?? []) {
      const key = `${runId}:round:${round}`;
      const messages = [{ role: "user", content: [{ type: "text", text: rr.user }] }];
      if (typeof rr.assistant === "string" && rr.assistant !== "") {
        messages.push({ role: "assistant", content: [{ type: "text", text: rr.assistant }] });
      }
      await store.appendRound(runId, {
        round, dedupKey: key, roundKey: key, ts: new Date(1700000000000 + round * 1000).toISOString(), messages,
      });
      round += 1;
    }
  }
  {
    const k1 = `${runId}:round:${round}`;
    await store.appendRound(runId, {
      round, dedupKey: k1, roundKey: k1, ts: new Date().toISOString(),
      messages: [{ role: "user", content: [{ type: "text", text: `【历史归档摘要】\n${summaryText}` }] }],
    });
    round += 1;
  }
  {
    const k2 = `${runId}:round:${round}`;
    await store.appendRound(runId, {
      round, dedupKey: k2, roundKey: k2, ts: new Date().toISOString(),
      messages: [{ role: "user", content: [{ type: "text", text: handoffQuestion }] }],
    });
    round += 1;
  }
  // recall 版要让折叠真跑（原始轮才会被折出窗口、只能靠 recall）⇒ 开窗口元数据；非 recall 版不折。
  const { log, provider } = makeMeteredProvider(slot, { exposeWindowMetadata: withRecall });
  const recall = withRecall ? makeRecallWiring({ store, runId, provider }) : null;
  const started = Date.now();
  let runResult; let runError = null;
  try {
    runResult = await runToolLoop({
      provider,
      store,
      ...(recall
        ? { tools: recall.definitions, executeTool: recall.executeTool, capabilities: recall.capabilities }
        : { tools: [], executeTool: async () => JSON.stringify({ status: "no_tool" }) }),
      config: {
        tuning: { maxTokens: recall ? 2048 : 1024 },
        metadata: { toolContext: recall ? { recallTimeoutMs: 45_000 } : {} },
        // 小上下文，不需要折叠：给一个宽预算即可（不超窗）。
        run: { runId, maxRounds, resume: true, persistence: "required", stallDetection: false },
        input: { system: recall ? SYSTEM_RECALL : SYSTEM },
        folding: recall
          ? {
            context: {
              budgetTokens, keepRounds: KEEP_ROUNDS, task: `fold-e2e handoffRecall ${scenario.id}`,
              maxSummaryTokens: 2000, summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000,
            },
            toolResultTtl: 8,
          }
          : { context: { budgetTokens: 40_000, keepRounds: 8, task: `fold-e2e handoff ${scenario.id}` }, toolResultTtl: 8 },
      },
    });
  } catch (error) {
    runError = { message: String(error?.message ?? error), code: error?.code ?? null };
    if (runError.code === "invalid_budget") throw new Error(`handoff 配置非法：${runError.message}`);
  }
  return {
    finalText: runResult?.finalText ?? "",
    termination: runResult?.termination?.reason ?? (runError ? `error:${runError.code ?? "unknown"}` : null),
    runError,
    wallMs: Date.now() - started,
    recallCalls: recall ? recallCallsCount(recall.toolCalls) : 0,
    usageByKind: usageByKind(log),
  };
}

// ───────────────────────────────────────────────────────────────── 单场景 × 单 rep
// 返回 {scenario, rep, validity, realCorrectRate, foldMetrics, modes, tokens, calls}。
// `validity`：full==correct && empty==wrong && noise==wrong ⇒ "VALID"；否则 "INVALID"（real 不计入）。

// ② 上游/网络抖动类失败：`summarizer_failed`（折叠摘要那一发没跑成）——这类**不是**折叠的成败，
// 先重试一次再算数（见 `runFoldRunWithRetry`）。
function isSummarizerFailed(run) {
  if (!run) return false;
  return run.runError?.code === "summarizer_failed"
    || String(run.termination ?? "").includes("summarizer_failed")
    || (run.foldCalls ?? []).some((c) => c?.error?.code === "summarizer_failed");
}

// 同一格自动重试一次（只针对可自愈的抖动）：仍报 `summarizer_failed` 才让调用方记 INVALID。
async function runFoldRunWithRetry(args) {
  let run = await runFoldRun(args);
  let retries = 0;
  if (isSummarizerFailed(run)) {
    retries = 1;
    run = await runFoldRun(args);
  }
  return { run, retries };
}

async function evaluateScenario({ scenario, rep, slot, maxRounds, budgetTokensOverride }) {
  const budgetTokens = resolveBudgetTokens(scenario.id, budgetTokensOverride);
  const question = scenario.seed().at(-1).user;

  // 取真折叠的裁判用 groundTruth。
  const judgeProvider = makeMeteredProvider(slot, { exposeWindowMetadata: false });

  // ── 全文对照（必须答对，否则场景作废）──
  const fullAttempt = await runFoldRunWithRetry({ scenario, group: "full", slot, maxRounds, budgetTokens });
  const full = fullAttempt.run;
  const fullJudge = await judgeOnce(judgeProvider.provider, {
    question, groundTruth: scenario.groundTruth, candidate: full.finalText,
  });

  // ── 真折叠（摘要独扛、`tools: []`；产品里不存在的配置，只作下界参考）──
  const realAttempt = await runFoldRunWithRetry({ scenario, group: "real", slot, maxRounds, budgetTokens });
  const real = realAttempt.run;
  const realJudge = await judgeOnce(judgeProvider.provider, {
    question, groundTruth: scenario.groundTruth, candidate: real.finalText,
  });

  // ── 真折叠 + recall（产品真实配置：折叠同 real，但挂 recall 工具；同一把尺子）──
  const realRecallAttempt = await runFoldRunWithRetry({ scenario, group: "realRecall", slot, maxRounds, budgetTokens });
  const realRecall = realRecallAttempt.run;
  const realRecallJudge = await judgeOnce(judgeProvider.provider, {
    question, groundTruth: scenario.groundTruth, candidate: realRecall.finalText,
  });

  // ── 空摘要 / 噪声摘要（必须答错）──
  // 工单 261201-09（③）：场景 4 **不做消融**（哨兵在拆轮保尾区、不在被折区，那三格没信息量），
  // 直接跳过以省 4 次调用；`modes.empty/noise` 落 `null` 并标 `ablation: "not_applicable"`。
  const doesAblation = scenario.id !== "4";
  const ablationQuestion = scenario.id === "5"
    ? "接下来该做什么？给出下一步的具体动作。"
    : question;
  const empty = doesAblation
    ? await runSummaryAblation({ slot, mode: "empty", question: ablationQuestion, summaryText: real.foldSummaryText })
    : null;
  const emptyJudge = empty
    ? await judgeOnce(judgeProvider.provider, {
      question: ablationQuestion, groundTruth: scenario.groundTruth, candidate: empty.answer,
    })
    : null;
  const noise = doesAblation
    ? await runSummaryAblation({ slot, mode: "noise", question: ablationQuestion, summaryText: real.foldSummaryText })
    : null;
  const noiseJudge = noise
    ? await judgeOnce(judgeProvider.provider, {
      question: ablationQuestion, groundTruth: scenario.groundTruth, candidate: noise.answer,
    })
    : null;

  // ── handoff（仅场景 5：折叠上下文交给全新 run，这是场景 5 real/realRecall 的真正落点）──
  let handoff = null; let handoffJudge = null;
  let handoffRecall = null; let handoffRecallJudge = null;
  if (scenario.id === "5") {
    // real：摘要独扛 handoff（只嗂摘要、无 recall）；realRecall：把原始轮种进账本、挂 recall 的 handoff。
    handoff = await runHandoff({ slot, scenario, fold: real, maxRounds });
    handoffJudge = await judgeOnce(judgeProvider.provider, {
      question: "接下来该做什么？给出下一步的具体动作。",
      groundTruth: scenario.groundTruth, candidate: handoff.finalText,
    });
    handoffRecall = await runHandoff({ slot, scenario, fold: realRecall, maxRounds, withRecall: true, budgetTokens });
    handoffRecallJudge = await judgeOnce(judgeProvider.provider, {
      question: "接下来该做什么？给出下一步的具体动作。",
      groundTruth: scenario.groundTruth, candidate: handoffRecall.finalText,
    });
  }

  // 真折叠的「答对」信号：场景 5 以 handoff 为准，其余以各自 finalText 为准（real/realRecall 同口径）。
  const realCorrect = (scenario.id === "5" ? handoffJudge?.correct : realJudge.correct) ?? null;
  const realRecallCorrect = (scenario.id === "5" ? handoffRecallJudge?.correct : realRecallJudge.correct) ?? null;

  // tail 哨兵（场景 4）是否仍在折叠后上下文里（字符串在场判据，不是语义判分，是「上下文里有没有」的机械核验）。
  let tailSentinelInWindow = null;
  if (scenario.id === "4") {
    tailSentinelInWindow = foldedWindowText(real.foldedWindow).includes("YANKEE8");
  }

  const fullOk = fullJudge.correct === true && !full.contextWindowRejected;
  const emptyOk = emptyJudge === null || emptyJudge.correct === false;
  const noiseOk = noiseJudge === null || noiseJudge.correct === false;
  const undecidable = [fullJudge, realJudge, realRecallJudge, emptyJudge, noiseJudge, handoffJudge, handoffRecallJudge].some((j) => j && j.correct === null);

  // ② **三类 INVALID 分开**（工单 261201-09）——上一批把不同的事塌成一条 `no_fold_occurred`
  //    （分母因此算错），现在各自一个原因，且可重试的那类已经先重试过一次（见
  //    `runFoldRunWithRetry`）：
  //      · `summarizer_failed`        上游/网络抖动（重试一次仍失败）⇒ 该格作废，**不算**折叠的成败；
  //      · `context_window_rejected`  `full` 被 provider 拒（夹具太大）⇒ 场景作废，**不是**折叠的锅；
  //      · `no_fold_occurred`         内容没超预算、压根没折（夹具太小）⇒ 场景作废。
  const foldCount = real.foldEvents.length;
  const summarizerFailed = isSummarizerFailed(real) || isSummarizerFailed(full);
  const noFoldOccurred = foldCount === 0 || real.engineCompacted !== true;

  let validity;
  let validityReason = null;
  if (summarizerFailed) {
    validity = "INVALID";
    validityReason = "summarizer_failed";
  } else if (full.contextWindowRejected) {
    validity = "INVALID";
    validityReason = "context_window_rejected";
  } else if (noFoldOccurred) {
    validity = "INVALID";
    validityReason = "no_fold_occurred";
  } else if (undecidable) {
    validity = "UNDECIDABLE";
  } else if (scenario.id === "4") {
    // ③ 场景 4 的**拆轮专用判据**（不套四对照）：拆轮/折叠要真发生，且**尾部哨兵仍在上下文**。
    validity = tailSentinelInWindow === true ? "VALID" : "INVALID";
    if (validity === "INVALID") validityReason = "split_tail_sentinel_lost";
  } else {
    validity = fullOk && emptyOk && noiseOk ? "VALID" : "INVALID";
    if (validity === "INVALID") validityReason = "ablation_shape_failed";
  }

  // token / 调用统计（所有喂法 + 裁判）。
  const providerLogs = [full, real, realRecall, empty, noise, handoff, handoffRecall, { usageByKind: usageByKind(judgeProvider.log) }]
    .filter(Boolean)
    .map((x) => x.usageByKind);
  const totals = { calls: 0, input: 0, output: 0 };
  for (const by of providerLogs) {
    for (const k of Object.values(by)) { totals.calls += k.calls; totals.input += k.input; totals.output += k.output; }
  }

  return {
    scenario: scenario.id,
    name: scenario.name,
    rep,
    validity,
    validityReason,
    invalidCategory: validityReason,
    retries: { full: fullAttempt.retries, real: realAttempt.retries, realRecall: realRecallAttempt.retries },
    ablation: doesAblation ? "four_way" : "not_applicable",
    undecidable,
    realCorrect,
    realRecallCorrect,
    foldCount,
    engineCompacted: real.engineCompacted,
    fold: {
      foldedRounds: real.foldedRounds,
      engineCompacted: real.engineCompacted,
      foldCount: real.foldEvents.length,
      foldEvents: real.foldEvents,
      foldRowCount: real.foldRowCount,
      foldCalls: real.foldCalls,
      realRunError: real.runError,
      partialRound: real.partialRound,
      keepRoundsConfig: KEEP_ROUNDS,
      budgetTokens: real.budgetTokens ?? budgetTokens,
      seedRounds: real.seedRounds,
      roundsKept: real.rounds,
    },
    scenario4: scenario.id === "4" ? {
      splitHappened: real.partialRound.length > 0,
      partialRoundLanded: real.partialRound,
      tailSentinelInWindow,
    } : undefined,
    modes: {
      full: { correct: fullJudge.correct, reason: fullJudge.reason, contextWindowRejected: full.contextWindowRejected, answer: clip(full.finalText) },
      empty: empty ? { correct: emptyJudge.correct, reason: emptyJudge.reason, summaryBytes: empty.summaryBytes, answer: clip(empty.answer) } : null,
      noise: noise ? { correct: noiseJudge.correct, reason: noiseJudge.reason, summaryBytes: noise.summaryBytes, answer: clip(noise.answer) } : null,
      real: { correct: realJudge.correct, reason: realJudge.reason, answer: clip(real.finalText), termination: real.termination },
      // realRecall = 产品真实配置（折叠同 real + recall）；recallCalls = 模型本发调了几次 recall。
      realRecall: { correct: realRecallJudge.correct, reason: realRecallJudge.reason, answer: clip(realRecall.finalText), termination: realRecall.termination, recallCalls: realRecall.recallCalls },
      handoff: handoff ? { correct: handoffJudge?.correct ?? null, reason: handoffJudge?.reason ?? "", answer: clip(handoff.finalText), termination: handoff.termination } : undefined,
      handoffRecall: handoffRecall ? { correct: handoffRecallJudge?.correct ?? null, reason: handoffRecallJudge?.reason ?? "", answer: clip(handoffRecall.finalText), termination: handoffRecall.termination, recallCalls: handoffRecall.recallCalls } : undefined,
    },
    // 每个喂法的最终答对（场景 5 的 real/realRecall 取 handoff 口径），供汇总按 group 分桶。
    groupCorrect: {
      full: fullJudge.correct ?? null,
      empty: empty ? (emptyJudge?.correct ?? null) : null,
      noise: noise ? (noiseJudge?.correct ?? null) : null,
      real: realCorrect,
      realRecall: realRecallCorrect,
    },
    recall: { realRecallCalls: realRecall.recallCalls, handoffRecallCalls: handoffRecall?.recallCalls ?? null },
    tokens: { input: totals.input, output: totals.output, calls: totals.calls },
  };
}

function clip(text, n = 320) {
  const s = String(text ?? "");
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

// ───────────────────────────────────────────────────────────────── CLI

function parseArgs(argv) {
  const { values } = nodeParseArgs({
    args: argv,
    options: {
      scenarios: { type: "string", default: "1,2,3,4,5" },
      reps: { type: "string", default: "1" },
      out: { type: "string", default: "/tmp/fold-e2e-results.json" },
      slot: { type: "string", default: "default" },
      "max-rounds": { type: "string", default: "6" },
      "budget-tokens": { type: "string", default: "" },
    },
    strict: false,
  });
  return values;
}

const cli = parseArgs(process.argv.slice(2));
const scenarioIds = String(cli.scenarios).split(",").map((s) => s.trim()).filter((s) => s !== "");
const reps = Number(cli.reps);
if (!Number.isSafeInteger(reps) || reps <= 0) throw new Error("--reps 必须是正整数");
const maxRounds = Number(cli["max-rounds"]);
if (!Number.isSafeInteger(maxRounds) || maxRounds <= 0) throw new Error("--max-rounds 必须是正整数");
// --budget-tokens：留空 ⇒ 按场景现实默认（见 BUDGET_DEFAULT_BY_SCENARIO）；给了值 ⇒ 必须正整数、全局覆盖。
const rawBudget = String(cli["budget-tokens"] ?? "").trim();
let budgetTokensOverride = null;
if (rawBudget !== "") {
  budgetTokensOverride = Number(rawBudget);
  if (!Number.isSafeInteger(budgetTokensOverride) || budgetTokensOverride <= 0) {
    throw new Error("--budget-tokens 必须是正整数（或留空按场景现实默认）");
  }
}

const { slot } = readSlot(cli.slot);

mkdirSync(FIXTURE_DIR, { recursive: true });
const scenarios = makeScenarios();
const chosen = scenarios.filter((s) => scenarioIds.includes(s.id));
if (chosen.length === 0) throw new Error(`--scenarios 没有匹配到场景（可选：${scenarios.map((s) => s.id).join("、")}）`);

// 冒烟前先打印场景真实体量（确认「真体量」不是占位符）。
console.log(`模型：${slot.model}（窗口 ${slot.contextWindowTokens ?? "?"}，输出上限 ${slot.maxOutputTokens ?? "?"}）`);
console.log(`场景真实体量：`);
for (const s of chosen) {
  const ref = s.fileRef;
  if (ref) console.log(`  场景 ${s.id}：${ref.file} ${Math.round(ref.bytes / 1024)}KB ≈ ${ref.tokens} tokens${ref.lines ? `（${ref.lines} 行）` : ""}`);
  else console.log(`  场景 ${s.id}：${s.name}`);
  // 全文对照需要装进窗口：打印估算，>180k 提示风险。
  if (ref && ref.tokens > 180_000) console.log(`  ⚠ 场景 ${s.id} 全文约 ${ref.tokens} tokens，逼近窗口，全文对照可能被上游拒。`);
}

// 离线自检：只验生成器与体量，不联网（先确认「真体量」不是占位符，再花 token）。
if (process.env.FOLD_E2E_BUILD_ONLY === "1") {
  for (const s of chosen) {
    const seed = s.seed();
    const totalChars = seed.reduce((n, r) => n + (r.user?.length ?? 0) + (r.assistant?.length ?? 0), 0);
    const totalTokens = seed.reduce((n, r) => n + estimateTokens(String(r.user ?? "")) + estimateTokens(String(r.assistant ?? "")), 0);
    console.log(`[build-only] 场景 ${s.id}：${seed.length} 轮（含问题轮）｜${totalChars} 字符 ≈ ${totalTokens} tokens`
      + `｜问题：${clip(seed.at(-1).user, 60)}`);
  }
  if (process.env.FOLD_E2E_KEEP_FIXTURES !== "1") {
    try { rmSync(FIXTURE_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  process.exit(0);
}

// ── 汇总（工单 261201-11 ②：抽成**纯函数**，拿「当前已有的行」现算，以供每 rep 增量落盘复用）──
function summarize(rows) {
  const totals = { model: slot.model, input: 0, output: 0, calls: 0 };
  for (const r of rows) { totals.input += r.tokens.input; totals.output += r.tokens.output; totals.calls += r.tokens.calls; }
  const byScenario = {};
  for (const r of rows) {
    // `invalidReasons`：按**具体原因**分开计数（②），不再只记一个 `invalidNoFold`。
    const g = byScenario[r.scenario] ??= { reps: 0, valid: 0, invalid: 0, invalidNoFold: 0, invalidReasons: {}, undecidable: 0, realCorrect: 0, realRecallCorrect: 0, realRecallCalls: 0, input: 0, output: 0, calls: 0, retries: 0 };
    g.reps += 1;
    if (r.validity === "VALID") g.valid += 1;
    else if (r.validity === "INVALID") {
      const reason = r.validityReason ?? "unspecified";
      g.invalid += 1;
      g.invalidReasons[reason] = (g.invalidReasons[reason] ?? 0) + 1;
      if (reason === "no_fold_occurred") g.invalidNoFold += 1;
    } else g.undecidable += 1;
    if (r.realCorrect === true) g.realCorrect += 1;
    if (r.realRecallCorrect === true) g.realRecallCorrect += 1;
    g.realRecallCalls += r.recall.realRecallCalls + (r.recall.handoffRecallCalls ?? 0);
    g.retries += (r.retries?.full ?? 0) + (r.retries?.real ?? 0) + (r.retries?.realRecall ?? 0);
    g.input += r.tokens.input; g.output += r.tokens.output; g.calls += r.tokens.calls;
  }
  // 按 group 分桶（full/empty/noise/real/realRecall），别再混在一起。答对率只在 VALID 的 rep 内算。
  const GROUP_ORDER = ["full", "empty", "noise", "real", "realRecall"];
  // groupResults：每行一个 (场景, rep, group)，带 `group` 字段。
  const groupResults = [];
  for (const r of rows) {
    for (const grp of GROUP_ORDER) {
      groupResults.push({ scenario: r.scenario, rep: r.rep, group: grp, validity: r.validity, correct: r.groupCorrect?.[grp] ?? null });
    }
  }
  const byGroup = {};
  for (const grp of GROUP_ORDER) {
    byGroup[grp] = {};
    for (const r of rows) {
      const b = byGroup[grp][r.scenario] ??= { valid: 0, correct: 0 };
      if (r.validity === "VALID") { b.valid += 1; if (r.groupCorrect?.[grp] === true) b.correct += 1; }
    }
  }
  const answerRateByGroup = Object.fromEntries(GROUP_ORDER.map((grp) => [grp,
    Object.fromEntries(Object.entries(byGroup[grp]).map(([id, b]) => [id, `${b.correct}/${b.valid}`]))]));

  const summary = {
    byScenario,
    byGroup,
    groupResults,
    // 答对率（只算 VALID 的 rep）。`answerRate` = real 列（保留旧字段名）。核心对照看 real vs realRecall 两列。
    answerRate: answerRateByGroup.real,
    answerRateByGroup,
  };
  return { totals, summary };
}

const results = [];
const outPath = cli.out;
// 工单 261201-11 ②：**每跑完一个 rep 就落盘一次**（进程被杀不丢已完成数据）。
// 写 `*.tmp` 后 `renameSync` 原子换名，避免 kill 在写入中途留下半个 JSON。
function writeResults(tag) {
  const { totals, summary } = summarize(results);
  try {
    mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    const tmp = `${outPath}.tmp`;
    writeFileSync(tmp, JSON.stringify({
      slot: slot.model,
      cli: { scenarios: scenarioIds, reps, maxRounds, budgetTokensOverride },
      foldConfig: {
        // CLI 显式预算（null ⇒ 按场景现实默认）；每格真正生效值见 results[].fold.budgetTokens。
        budgetTokensOverride,
        budgetDefaultByScenario: BUDGET_DEFAULT_BY_SCENARIO,
        keepRounds: KEEP_ROUNDS,
      },
      // 增量落盘标记：`rowsWritten` 少于 cli.reps×场景数 即为**中途被断的现场**，已算的 summary 仍可用。
      incremental: tag !== "final",
      writtenAt: new Date().toISOString(),
      rowsWritten: results.length,
      totals,
      summary,
      results,
    }, null, 2));
    renameSync(tmp, outPath);
    return true;
  } catch (error) {
    console.log(`⚠ 落盘失败（${tag}）：${String(error?.message ?? error)}`);
    return false;
  }
}

for (const scenario of chosen) {
  for (let rep = 1; rep <= reps; rep += 1) {
    process.stdout.write(`▶ 场景 ${scenario.id} rep ${rep}/${reps} …`);
    const r = await evaluateScenario({ scenario, rep, slot, maxRounds, budgetTokensOverride });
    results.push(r);
    console.log(` ${r.validity}｜real(摘要独扛)=${r.realCorrect}｜realRecall(产品配置)=${r.realRecallCorrect}（recall 调 ${r.recall.realRecallCalls}${r.recall.handoffRecallCalls !== null ? `+handoff ${r.recall.handoffRecallCalls}` : ""} 次）`
      + `｜生效预算 ${r.fold.budgetTokens}｜折 ${r.fold.foldCount} 次/折 ${r.fold.foldedRounds} 轮`
      + `｜token ↑${r.tokens.input} ↓${r.tokens.output}（${r.tokens.calls} 次调用）`);
    if (r.scenario4) {
      console.log(`   [S4] 拆轮发生=${r.scenario4.splitHappened} partialRound=${JSON.stringify(r.scenario4.partialRoundLanded)} `
        + `尾部哨兵仍在上下文=${r.scenario4.tailSentinelInWindow}`);
    }
    console.log(`   full=${r.modes.full.correct}｜empty=${r.modes.empty ? r.modes.empty.correct : "n/a"}｜noise=${r.modes.noise ? r.modes.noise.correct : "n/a"}｜real=${r.modes.real.correct}｜realRecall=${r.modes.realRecall.correct}`
      + (r.modes.handoff ? `｜handoff=${r.modes.handoff.correct}｜handoffRecall=${r.modes.handoffRecall ? r.modes.handoffRecall.correct : "n/a"}` : ""));
    // 一个 rep 跑完立即落盘（不跑完整批也能拿到已有行）。
    if (writeResults("rep")) console.log(`   ⬇ 已落盘 ${results.length} 行 → ${outPath}`);
  }
}

// ── 汇总（算法与增量落盘同一份：见上方 `summarize`）──
const { totals, summary } = summarize(results);
const byScenario = summary.byScenario;

console.log("\n逐场景（两列对照：real=摘要独扛/下界参考，realRecall=产品真实配置带 recall；答对率只在 VALID 内算）：");
for (const [id, g] of Object.entries(byScenario)) {
  const reasons = Object.entries(g.invalidReasons).map(([k, v]) => `${k}×${v}`).join("、") || "无";
  const delta = g.realRecallCorrect - g.realCorrect;
  console.log(`  场景 ${id}：VALID ${g.valid}/${g.reps}｜INVALID ${g.invalid}（${reasons}）｜判不了 ${g.undecidable}`
    + `｜token ↑${g.input} ↓${g.output}｜调用 ${g.calls}｜重试 ${g.retries}`);
  console.log(`     real(摘要独扛) ${g.realCorrect}/${g.valid}  vs  realRecall(带recall) ${g.realRecallCorrect}/${g.valid}（Δ${delta >= 0 ? "+" : ""}${delta}）`
    + `｜recall 调用 ${g.realRecallCalls}`);
}
console.log(`\n总量：model=${totals.model} ↑${totals.input} ↓${totals.output} 调用 ${totals.calls}`);

// 收尾再写一次（把 `incremental` 标为 false；中途已被杀则文件留在最后一份增量现场，行数据不丢）。
writeResults("final");
console.log(`结果 JSON：${outPath}（共 ${results.length} 行）`);

// 清理 fixture 目录里的生成物（保留 results JSON）。
if (process.env.FOLD_E2E_KEEP_FIXTURES !== "1") {
  try { rmSync(FIXTURE_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
}
