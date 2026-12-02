#!/usr/bin/env node
// 真机 e2e：测**折叠形状**（工单 261201-09）。
//
// 这**不是** `test/` 里的单测——它要联网、烧真模型 token，是一台**测量仪器**，
// ─── 已知边界（复审四轮抓到的会计缺口，**未全部修复**，读数字前必看）───────────────
// 这个脚本是**测量工具，不是判据**。它自己有一套「什么算答对」的会计口径，而那套口径
// 经四轮复审仍有缺口。已知的有：
//
//   1. **空/残答可能被算成答错**：收到「成功但无文本、也无工具调用」的结束响应时，空串
//      仍会交给裁判；撞工具轮数上限时，之前工具轮留下的部分文本不清空，强制作答若也无
//      文本，仍可能被视为「已回答」。⇒ 结果里少数 `VALID` 且判错的格，可能是「其实没答」。
//   2. **消融组的异常结果先送裁判、再由有效性检查作废**（顺序反了）。
//   3. **S4 分不清「拆轮尝试失败」与「根本没发生拆轮」**：两者都落到 `no_split_observed`。
//   4. 结果 JSON 里 `writtenAt` 有，但**没有 harness 版本/提交标识** ⇒ 读的人分不清是
//      修复前还是修复后生成的。
//   5. `maxTokens: 8192` 是**统一的实验上限**（provider 会用请求级 maxTokens 覆盖 slot
//      默认），**不是**「产品真实预算」。早期用 2048 时 reasoning 吃光预算、返回空 content，
//      造成了「折叠代价 10%」的假结论——抬到 8192 后同一批夹具变成 59/59。
//
// 这些缺口的**方向**：让「有没有答」只由最后一个响应决定，且任何非 `VALID` 的格不送裁判。
// 修到一半的分支存在过（`fix-261201-11-accounting2`），但为控制范围没有合进来。
// ⇒ 引用本脚本的数字时，请连着这条边界一起引用。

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
//
// ─────────────────────────────────────────────────────────────────────────────────
// 261210 复审修正（复审判定：上一版 `real` vs `realRecall` **不可归因**）——四条单变量纪律：
//
// ① **`real` 与 `realRecall` 只差 `tools` 一项**，其余逐项相同（`groupRequestConfig()` 是唯一真相源，
//    启动时逐项打印，见 `printGroupConfigMatrix()`）：
//   · `maxTokens` 两组都是 `GEN_MAX_TOKENS = 8192`：这是**统一的实验上限**，**不是「产品真实预算」**——
//    provider 会用**请求级 `maxTokens` 覆盖 slot 默认**（走 `config.tuning.maxTokens`），所以 8192 只是
//    本次评测自己钉的一个够用的天花板，与产品端各槽位实际用的输出预算无关（旧注释里把它当「真实预算」是错的）。
//    **为什么是这个数**：S1 那种 103k token 窗口 + 思考型模型，低上限（旧的 2048）下强制作答那一发会
//    `stop=end_turn` 但**可见正文为空** ⇒ 输出上限成了混淆项；抬到 8192、且**两组同步抬**（含 full/消融/
//    handoff），既排掉该混淆项又不破坏单变量，而答案本身只有一到两行（`SYSTEM` 明写）也不会因「能说更多
//    而答对」。**关键：上一版是 1024/2048 之差，光这一条就能解释 1/3→3/3，因此那组数字不许引用。**
//   · `input.system` 两组**逐字相同**（都用 `SYSTEM`）。旧那个 recall 专用提示变体（追加「必须用 recall 查证」
//    的指引）已删除——那是第二个自变量。recall 的存在感**只通过工具定义本身**传达：
//    `recall_read` / `recall_ask` 的 `description` 里本来就写了 when-to-use 与入参口径
//    （`src/tools/recall.js` / `src/tools/recall-ask.js`），启动打印里带两条工具定义的字节数佐证。
//   · `metadata.toolContext` **两组都给同一个值** `{ recallTimeoutMs: 45_000 }`。它只被 recall 工具
//    的**执行侧**读取（`recall_ask` 那次回忆调用的超时），不参与生成 ⇒ 给无工具组一个不被读的值，
//    换来的是两次 main 请求的 body 除 `tools` 外逐字段相同。
//   · **共用同一份折叠结果 = 直接重放 `real` 真发出去的那串消息**（`runFoldRun({ windowReplay })`）：
//    把 `real` 那次 main 请求的 `messages` 逐条当材料种进新 store（沿用 `real` 的 runId、按 user
//    边界分组、剔掉引擎自己插的 `【恢复运行】` 告示），引擎侧用 `full` 那套「无预算 = 不跑压缩」
//    的配置 ⇒ 不会再折、也不会调摘要器（实测：无预算路径不会剥掉预先存在的 `【历史层·v1】` 那一条）。
//    为什么不能只重放折叠账本：实测（261210 冒烟 S2）那样仍会**重跑滚动摘要**（12 次 fold 调用、
//    历史层 596B vs 807B）⇒ 摘要文本仍是第二个变量。现在摘要那一条是**复制**过去的，两组逐字相同
//    是构造保证而不是巧合（也不依赖 `seedFoldSummaries` 那条复用路能接住滚动摘要）。
//    `recall_*` 读的是**另一个 store**（装 `real` 的原始轮记录）——产品里 recall 读的是账本、窗口
//    只是折叠后的投影；轮号因此与历史层里写的 `第 a–b 轮` 对得上。纯度核验：重放组新调了摘要器
//    （`replayNewFoldCalls > 0`）、历史层与 `real` 不一致、或剔除恢复告示后窗口不逐字相同
//    ⇒ 该 rep `INVALID`（`replay_refolded` / `history_block_diverged` / `window_diverged`）。
//    ⚠ `full` 与两组**不**共用折叠（它按定义不折叠，是「问题本身答得对吗」的基线）。
//
// ② **分母对称**：所有组过**同一套**有效性检查（`groupInvalidReason()`），任一组命中 ⇒ 整个 rep
//    `INVALID` 并记原因；消融组**调用出错**算 INVALID，不许「空回答被判错」蒙过门槛。
//
// ③ **消融是同上下文替换**：`empty`/`noise` 不再另起「摘要+问题」短请求，而是取 `real` 那次
//    **真发出去的 main 请求**（`lastMainRequest`：system+messages 原样），只把以
//    `HISTORY_BLOCK_PREFIX`（`【历史层·v1】`）开头的那条消息换成空/同字节长噪声，其余逐字节不动，
//    `maxTokens` 同其它组。窗口里找不到历史层 ⇒ `INVALID`（`ablation_no_history_block`）。
//
// ④ **S4 的 VALID 必须「拆轮真发生 + 尾部哨兵在窗口」两条同时成立**（旧版只验后者）。
//
// ⑤ **裁判收紧**：删掉「单字符增删/形近字可算正确」——关键数值/标记错一个字符就是错；只容忍
//    纯排版差异（空格、大小写、Markdown 符号）。每个答案**判两次**（同一提示词 + `temperature:0`），
//    不一致 ⇒ `UNDECIDABLE` 单列计数（`judgeDisagreements`），不硬判。

import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, renameSync } from "node:fs";
// ① 快照指纹用（两组窗口的逐字哈希对撞）。
import { createHash } from "node:crypto";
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
// 折叠摘要进窗口的身份（`【历史层·v1】` 开头的那条消息）：③ 的「只换摘要那一段」与两组历史层
// 文本一致性核验都认这个前缀。`src/index.js` 没导出它，从定义处直接取，避免字面量漂移。
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";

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

// JSON 深拷贝（冻结 payload 用：请求体全为 JSON-safe，round-trip 即逐字保留结构且确定性）。
function deepCloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function makeMeteredProvider(slot, { exposeWindowMetadata = true } = {}) {
  const log = [];
  let lastMainRequest = null; // 折叠后模型真正看到的上下文（system + messages）
  let firstMainRequest = null; // ① 快照基准：回答那个问题的那一次（工具往返前的原文）
  // ① 冻结 payload：第一次 main 请求的**完整 body**（system/messages/maxTokens/元数据/tools 全含），
  // 在调用 base.chat **之前**深拷贝存下（之后 provider 可能就地改这个引用）。`real` 拿它做冻结源。
  let firstMainBody = null;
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
    get firstMainRequest() { return firstMainRequest; },
    get firstMainBody() { return firstMainBody; },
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
        if (kind === "main") {
          // ① 快照基准取**第一次** main 请求：`realRecall` 调了 recall 工具后还会有第二轮请求
          // （多了 tool_use / tool_result），拿最后一次会把「工具往返」误当成窗口差异
          // （实测：real 6 条 vs recall 8 条 ⇒ `window_diverged` 假阳性）。
          if (firstMainRequest === null) {
            firstMainRequest = { system: request?.system, messages: request?.messages };
            firstMainBody = deepCloneJson(request ?? null);
          }
          lastMainRequest = { system: request?.system, messages: request?.messages };
        }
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

// 工单 261201-11：把一发响应的**形状**原样抽出来（不是只抽 text），用来回答「空回答到底是
// 真没 content、还是 content 里有块但类型不是 `text`（例如 `reasoning`）、还是字段读错了」。
// 口径：`src/providers/openai.js` 把流式响应拼成 `{ content: [{type:"reasoning"|"text"|"tool_use"}], stopReason, usage }`，
// 所以 `content` 是**对的字段**；但 `type:"reasoning"` 的块在小循环里**不算答案**。
function describeResponse(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  const blockChars = blocks.map((b) => ({
    type: String(b?.type ?? "?"),
    chars: typeof b?.text === "string" ? b.text.length
      : b?.input !== undefined ? JSON.stringify(b.input).length : 0,
  }));
  return {
    responseKeys: response && typeof response === "object" ? Object.keys(response) : null,
    contentIsArray: Array.isArray(response?.content),
    blockCount: blocks.length,
    blockTypes: blocks.map((b) => String(b?.type ?? "?")),
    blockChars,
    textChars: blocks.filter((b) => b?.type === "text").reduce((n, b) => n + String(b?.text ?? "").length, 0),
    reasoningChars: blocks.filter((b) => b?.type === "reasoning").reduce((n, b) => n + String(b?.text ?? "").length, 0),
    stopReason: response?.stopReason ?? response?.stop_reason ?? null,
    usage: response?.usage ?? null,
  };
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
  + "**只容忍纯排版差异**：空格、换行、大小写、Markdown 符号（星号/反引号/引号）、标点这类"
  + "不改变内容的写法差异，算正确。\n"
  + "**不容忍内容差异**：关键数值、哨兵标记、函数名、方案名里任何一个字符的增、删、替换都算错"
  + "（例：正确落点是 `YANKEE8` / `77193`，那么 `YANKE7`、`YANKEE9`、`77194`、漏掉一个 `E`、"
  + "数字少一位都算错，哪怕只差一个字符）。要判的是「这个事实对不对」，不是「大致像不像」。\n"
  + "你必须只输出一个 JSON 对象，形如 {\"correct\": true 或 false, \"reason\": \"一句话理由\"}，不要输出别的东西。";

/**
 * 一次裁判调用。返回 `{correct:boolean, reason:string, judgeCall:object}`。
 * 裁判输出解析不过 ⇒ `correct:null`（判不了，调用方不得当成通过或失败）。
 *
 * ⑤：`temperature: 0`——两次判定只在「样本自身不一致」时才会不一致，不再掺采样随机。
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
  const res = await provider.chat({ system: JUDGE_SYSTEM, messages: [{ role: "user", content: user }], maxTokens: 1500, temperature: 0 });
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

/**
 * ⑤：**一个答案判两次**（同一提示词、`temperature:0`）。两次一致才出结论；
 * 不一致或任一次解析不过 ⇒ `correct:null`（`UNDECIDABLE`，调用方单列计数，不得硬判）。
 *
 * @returns {Promise<{correct:boolean|null, reason:string, agree:boolean, disagreement:boolean,
 *                    votes:(boolean|null)[], reasons:string[]}>}
 */
async function judgeAnswer(provider, input) {
  const a = await judgeOnce(provider, input);
  const b = await judgeOnce(provider, input);
  const votes = [a.correct, b.correct];
  const reasons = [a.reason, b.reason];
  if (a.correct === null || b.correct === null) {
    return {
      correct: null, agree: false, disagreement: false, votes, reasons,
      reason: `裁判有一次输出不可解析（${a.correct === null ? a.reason : b.reason}）`,
    };
  }
  if (a.correct === b.correct) {
    return { correct: a.correct, agree: true, disagreement: false, votes, reasons, reason: a.reason };
  }
  // 不一致：不取多数、不取任一次，直接 UNDECIDABLE。
  return {
    correct: null, agree: false, disagreement: true, votes, reasons,
    reason: `两次判定不一致（${votes[0]} vs ${votes[1]}）：${a.reason} ⎮ ${b.reason}`,
  };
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

// `real` / `realRecall` 两组的系统提示**逐字相同**（就是上面的 `SYSTEM`）。
// 旧版这里有个 recall 专用的提示变体（在 `SYSTEM` 后追加「必须用 recall_ask/recall_read 查证、不超过 4 次」），
// 已被删除：它让两组差的不止工具（提示词也是一个自变量），而 recall 的存在感本来就在工具
// `description` 里（when-to-use + 入参口径），不需要系统提示替模型拿主意。

// ① **输出上限：所有组同一个值**（旧版 `real`/`full` 1024 vs `realRecall` 2048 ⇒ 不可归因）。
// ★ 措辞纠正（工单 261201-11 复审）：`GEN_MAX_TOKENS = 8192` 是**统一的实验上限**，**不是产品真实预算**。
//    它是经 `config.tuning.maxTokens` 以**请求级 `maxTokens` 覆盖 slot 默认**后真正生效的值（实测：slot
//    `maxOutputTokens` 是 32768，但请求带 8192 就按 8192）；与产品端各槽位自己用的输出预算无关。
// 为什么要抬到 8192：S1 是 ~103k token 的窗口、要同时答两个事实＋理由，而该 slot 是
// 思考型模型（`src/providers/openai.js` 把 `delta.reasoning*` 拼成 `type:"reasoning"` 块，**不占**可见
// 正文），旧上限（2048）下正文很容易被思考挤空。两组（包括 full / 消融 / handoff）**同步抬**，仍是单变量。
const GEN_MAX_TOKENS = 8192;
// ① `toolContext` **两组同值**（旧版只有 recall 组有）。`recallTimeoutMs` 只被 `recall_ask` 那次
// **工具执行侧**的回忆调用读（见 `src/tools/recall-ask.js`），不进生成请求的语义 ⇒ 给无工具组
// 一份不被读的值，代价为零，换来两次 main 请求 body 除 `tools` 外逐字段相同。
const SHARED_TOOL_CONTEXT = { recallTimeoutMs: 45_000 };

// ① recall 工具的名字（模型侧看到的就是这两个）：`src/tools/recall-ask.js:48` 写死 `"recall_ask"`，
// 读工具由 `createBuiltinRecallTools`（`src/index.js` 导出）提供。名字用字面量写在一处，
// 与 `test/fold-e2e-single-variable.test.mjs` 里从引擎实侧取的名字对撞（不允许多处各自写）。
const RECALL_TOOL_NAMES = ["recall_read", "recall_ask"];

// ① 引擎在 resume 时自己插的那一条告示（`src/loop/resume-manager.js:223`：`userText("【恢复运行】…")`）。
// 两组都是 `resume: true` ⇒ 两边各有一条，但文案里写的轮数不同 ⇒ 比“同上下文”时剔掉再比。
const RESUME_NOTE_PREFIX = "【恢复运行】";

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
}

// ① 快照指纹：把「折叠完、提问前」那串消息（剔除引擎恢复告示）逐字哈希。
// 两组相等就是“同一份上下文”的硬断言（不等 ⇒ 该 rep INVALID，不硬跑）。
function windowSnapshotFingerprint(window) {
  const norm = (Array.isArray(window?.messages) ? window.messages : [])
    .filter((m) => !messageText(m).startsWith(RESUME_NOTE_PREFIX))
    .map((m) => `${m?.role ?? "?"}\u0000${messageText(m)}`)
    .join("\u0001");
  return norm === "" ? null : createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 12);
}

// ① 同上下文核验：剔除引擎自己插的恢复告示后，两个窗口逐字相同？（角色 + 文本都逐字比）
function sameWindowIgnoringResumeNote(a, b) {
  const norm = (win) => (Array.isArray(win?.messages) ? win.messages : [])
    .filter((m) => !messageText(m).startsWith(RESUME_NOTE_PREFIX))
    .map((m) => `${m?.role ?? "?"}\u0000${messageText(m)}`);
  const ta = norm(a);
  const tb = norm(b);
  return ta.length > 0 && ta.length === tb.length && ta.every((t, i) => t === tb[i]);
}

// ① **单变量的唯一真相源**：两组只差 `tools`；`maxTokens`/`system`/`toolContext` 一律不分组。
// `runFoldRun` / `runHandoff` / 消融重放 都从这里的同一个函数取值，不允许就地写数字。
const RECALL_GROUPS = new Set(["realRecall", "handoffRecall"]);
function groupRequestConfig(group) {
  const withTools = RECALL_GROUPS.has(group);
  return {
    group,
    maxTokens: GEN_MAX_TOKENS,
    system: SYSTEM,
    systemHashSource: SYSTEM,
    toolContext: { ...SHARED_TOOL_CONTEXT },
    withTools,
    toolsLabel: withTools ? RECALL_TOOL_NAMES.join("+") : "（无）",
  };
}

// ① 冒烟证明：把每组真正会用的 `maxTokens` / `system` / `toolContext` / `tools` 逐项打印。
function printGroupConfigMatrix() {
  const probeStore = createMemoryTranscriptStore();
  const wiring = makeRecallWiring({ store: probeStore, runId: "matrix", provider: null });
  const toolDescBytes = wiring.definitions
    .map((d) => `${d.name}=${Buffer.byteLength(String(d.description ?? ""), "utf8")}B`)
    .join(" ");
  const groups = ["full", "real", "realRecall", "empty", "noise", "handoff", "handoffRecall"];
  console.log("\n单变量矩阵（① ：除 `tools` 外各组逐项必须相同）：");
  console.log(`  system 唯一版本：${Buffer.byteLength(SYSTEM, "utf8")}B；sha 前缀=${systemFingerprint(SYSTEM)}`);
  console.log(`  recall 存在感只靠工具定义：${toolDescBytes}`);
  for (const g of groups) {
    const c = groupRequestConfig(g);
    console.log(`  组 ${g.padEnd(13)} maxTokens=${String(c.maxTokens).padEnd(5)}`
      + `｜system=${Buffer.byteLength(c.system, "utf8")}B/${systemFingerprint(c.system)}`
      + `｜toolContext=${JSON.stringify(c.toolContext)}`
      + `｜tools=${c.toolsLabel}`
      // `folding.task`：重放组（realRecall）沿用 `real` 的标签 ⇒ 两组逐字相同。
      + `｜folding.task=${foldTaskName(g === "realRecall" ? "real" : g, "<id>")}`);
  }
  console.log("  消融（empty/noise）发的是 `real` 的原窗口的副本（只换 `【历史层·v1】` 那一条），"
    + `maxTokens=${GEN_MAX_TOKENS}，不经二次装配。`);
}

// `system` 是否逐字相同的可审计指纹（不用全长 hash，够比对即可）。
function systemFingerprint(text) {
  const s = String(text ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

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

// 折叠 `task` 标签的唯一拼法（① 要把两组实际用的 task 逐字比，不允许两处各写一份）。
// `realRecall` 的标签沿用 `real`：它根本不折，但不能给它一个不同的标签（那又是一个文字差异）。
const foldTaskName = (label, taskId) => `fold-e2e ${label} ${taskId}`;

function foldingConfig(group, taskId, budgetTokens = BUDGET_TOKENS, taskLabel = group) {
  if (group === "full") {
    // 全文对照 = 不折叠基线：不给 budgetTokens、provider 也不带窗口元数据 ⇒ 引擎认为没有预算
    // ⇒ 整条压缩路径不跑 ⇒ 请求带完整历史发出（超窗由上游拒）。
    return { context: { keepRounds: 999, task: foldTaskName("full", taskId) }, toolResultTtl: 8 };
  }
  return {
    context: {
      budgetTokens,
      keepRounds: KEEP_ROUNDS,
      task: foldTaskName(taskLabel, taskId),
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

async function runFoldRun({ scenario, group, slot, maxRounds, budgetTokens, windowReplay = null }) {
  const store = createMemoryTranscriptStore();
  // ① 窗口复制重放（`realRecall`）：沿用 `real` 的 runId；普通跑用新 runId。
  const runId = windowReplay?.runId ?? `fold-e2e-s${scenario.id}-${group}-${Date.now().toString(36)}`;
  const seed = scenario.seed();
  let seedRounds;
  let rawRounds;
  let replayStripResumeNotes = 0;
  if (windowReplay) {
    // ① **共用同一份折叠结果 = 直接重放 `real` 真发出去的那串消息**（而不是各自重折一遍）。
    // 为什么要这样：实测（261210 冒烟，S2）只重放折叠账本仍然会**重新跑滚动摘要**（12 次 fold 调用、
    // 历史层 596B vs 807B）⇒ 摘要文本仍是第二个变量。现在把 `real` 的窗口逐字节当材料：
    //   · 历史层那一条是**复制**过去的，不是重写的 ⇒ 两组摘要文本逐字相同（构造上保证）；
    //   · 引擎侧用 `full` 那套“无预算 = 不跑压缩”的配置 ⇒ 不会再折、也不会调摘要器（实测：
    //     无预算时引擎不会剥掉预先存在的 `【历史层·v1】` 那一条，见探针）；
    //   · `recall_*` 工具读的是**另一个 store**（`ledgerStore`，装的是 `real` 的原始轮记录）：
    //     产品里 recall 读的是账本（所有原文都在），而窗口只是折叠后的投影——这里同一形状。
    //     这样 `recall_read(round=N)` 的轮号与历史层里写的 `第 a–b 轮` 对得上（同一份编号）。
    const msgs = (Array.isArray(windowReplay.window?.messages) ? windowReplay.window.messages : [])
      .filter((m) => !String(messageText(m) ?? "").startsWith(RESUME_NOTE_PREFIX));
    replayStripResumeNotes = (windowReplay.window?.messages?.length ?? 0) - msgs.length;
    const groups = [];
    for (const m of msgs) {
      if (m?.role === "user" || groups.length === 0) groups.push([]);
      groups.at(-1).push(m);
    }
    let round = 0;
    for (const g of groups) {
      round += 1;
      const key = `${runId}:round:${round}`;
      await store.appendRound(runId, {
        round, dedupKey: key, roundKey: key, ts: new Date(1700000000000 + round * 1000).toISOString(),
        messages: g.map((m) => ({ role: m.role, content: m.content })),
      });
    }
    seedRounds = round;
    // handoff（场景 5）要用原始轮 ⇒ 拿 `real` 的原始轮，保证两组可比的“账本而”一致。
    rawRounds = windowReplay.rawRounds ?? groups.map((g) => ({
      user: String(g[0]?.content?.[0]?.text ?? ""), assistant: "",
    }));
  } else {
    ({ seedRounds, rawRounds } = await seedStore(store, runId, seed));
  }

  const mp = makeMeteredProvider(slot, {
    // 全文对照：exposeWindowMetadata:false ⇒ 关掉压缩总开关（见 recall-eval 的 A 组论证）。
    // ① 窗口重放同样关掉（它拿的是已经折叠完的窗口，不能再跑一次压缩）。
    exposeWindowMetadata: group !== "full" && !windowReplay,
  });
  // ⚠ `lastMainRequest` / `lastFoldText` 是 getter，**不能解构**（解构会在运行**前**取到空值）；
  // 只有 log/provider 是稳定引用可以取出。运行后统一经 `mp.` 读。
  const { log, provider } = mp;

  // `realRecall` 组：折叠**不自己重跑**，用的是 `real` 窗口的副本（`windowReplay`），且与 `real`
  // 只差 `tools`（`groupRequestConfig`）——这才是产品真实配置的可归因对照。
  const cfg = groupRequestConfig(group);
  const withRecall = cfg.withTools;
  // ① `folding.context.task`：重放组沿用 `real` 的标签 ⇒ 两组这个字段也逐字相同。
  const foldTaskLabel = windowReplay ? "real" : group;
  // recall 工具读的账本：重放组用 `real` 的原始轮账本（否则窗口里只有已折的投影，无原文可取）。
  const ledgerStore = windowReplay?.ledgerStore ?? store;
  const ledgerRunId = windowReplay?.runId ?? runId;
  const recall = withRecall
    ? makeRecallWiring({ store: ledgerStore, runId: ledgerRunId, provider })
    : null;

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
        // ① 以下三项全部取自 `groupRequestConfig(group)`：两组只差 `tools`。
        tuning: { maxTokens: cfg.maxTokens },
        metadata: { toolContext: cfg.toolContext },
        run: { runId, maxRounds, resume: true, persistence: "required", stallDetection: false },
        input: { system: cfg.system },
        // ① 窗口重放：用“无预算 = 不跑压缩”的配置（task 标签仍与 `real` 逐字相同），
        //    因为窗口里已经是折完的样子，再跑一次压缩就是引入第二个变量。
        folding: windowReplay
          ? { context: { keepRounds: 999, task: foldTaskName("real", scenario.id) }, toolResultTtl: 8 }
          : foldingConfig(group, scenario.id, budgetTokens, foldTaskLabel),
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
      // ④：除了「触发了几次」还要「真省了多少 token」——`{triggered, tokensSaved}` 是
      // `src/compact/pipeline.js:144` 的口径，只记 triggered 会把「拆了但没省」当成拆成了。
      layers: Object.fromEntries(Object.entries(s?.layers ?? {})
        .map(([k, v]) => [k, { triggered: v?.triggered ?? 0, tokensSaved: v?.tokensSaved ?? 0 }])),
    }));
  // 拆轮的旁证：每一折的 tokensBefore-tokensAfter>0（`partialRound` 是唯一直接落账的拆轮证据，
  // 见 ④ 的 `splitEvidence`）。
  const foldTokensSaved = foldEvents
    .reduce((n, e) => n + Math.max(0, (e.tokensBefore ?? 0) - (e.tokensAfter ?? 0)), 0);

  // 折叠通道账本（一折一行）：折次、每折折掉的整轮数、以及**拆轮落账的 partialRound**。
  // ★ 复审②：读账本失败**不能塌成 `[]`**——旧写法 `catch { foldRows = [] }` 让 `partialRound` 永远是数组，
  //    于是 S4 的「证据读不出来」被误当成「观察到没拆轮」⇒ 记 INVALID 而非承诺的 UNDECIDABLE。
  //    现在把「读失败/不可解析」单独记成 `splitEvidenceUnavailable`，「读到但空」与「没读到」从此两回事。
  let foldRows = [];
  let splitEvidenceUnavailable = false;
  try {
    const rows = await store.loadFolds(runId);
    if (!Array.isArray(rows)) { splitEvidenceUnavailable = true; foldRows = []; } else foldRows = rows;
  } catch { splitEvidenceUnavailable = true; foldRows = []; }
  const partialRound = splitEvidenceUnavailable ? [] : foldRows
    .map((r) => (Number.isSafeInteger(r?.partialRound) ? r.partialRound : (Number.isSafeInteger(r?.increment?.partialRound) ? r.increment.partialRound : null)))
    .filter((n) => n !== null);

  // 摘要器调用的成败（`summarizer_failed` 定位用）：fold-kind 日志逐条留 input/error。
  const foldCalls = log
    .filter((e) => e.kind === "fold")
    .map((e) => ({ input: e.input, output: e.output, ms: e.ms, stop: e.stop, error: e.error ?? null }));

  const engineCompacted = (runResult?.foldedRounds ?? 0) > 0 || foldedByStats(stats);

  // 供 ① 重放：轮记录（去掉引擎自己写的那条回答轮）+ 折叠通道行，逐字节原样递给下一个 run。
  let rawRowRecords = [];
  try { rawRowRecords = await store.loadRawRows(runId); } catch { rawRowRecords = []; }
  const roundRecordsForReplay = rawRowRecords.filter((r) => Number(r?.round) <= seedRounds);
  let foldLedgerRows = [];
  try { foldLedgerRows = await store.loadFolds(runId); } catch { foldLedgerRows = []; }

  return {
    runId,
    group,
    // ① 本组真正用的生成配置（进结果 JSON，供逐项对照与事后审计）。
    requestConfig: {
      maxTokens: cfg.maxTokens,
      systemBytes: Buffer.byteLength(cfg.system, "utf8"),
      systemFingerprint: systemFingerprint(cfg.system),
      toolContext: cfg.toolContext,
      tools: cfg.toolsLabel,
      toolsCount: recall ? recall.definitions.length : 0,
      // ① `folding.context.task` 逐项对照用（重放组 = `real` 的标签）。
      foldingTask: foldTaskName(group === "full" ? "full" : foldTaskLabel, scenario.id),
      foldTaskLabel,
      foldSource: windowReplay
        ? "shared_with_real(window_copy)"
        : (group === "full" ? "none(full)" : "own_fold"),
      maxTokensSent: (() => {
        // 从计量的 main 请求里回看真正发出去的值（provider 层可能另有上限）。
        const seen = log.filter((e) => e.kind === "main");
        return seen.length > 0 ? cfg.maxTokens : null;
      })(),
    },
    // ① 重放用账本（只有 `real` 会被读）。
    roundRecordsForReplay,
    foldLedgerRows,
    // ③ 消融与两组历史层一致性核验：从真发出去的窗口里取历史层那一条。
    historyBlockText: historyBlockOfWindow(typeof mp.firstMainRequest === "object" ? mp.firstMainRequest : null),
    // ① 重放纯度：重放组本应不调摘要器；调了就是又折了一次（残余变量回来了）。
    replayNewFoldCalls: windowReplay ? foldCalls.length : 0,
    // ① 重放时从窗口里剔掉的引擎恢复告示条数。
    replayStripResumeNotes,
    foldTokensSaved,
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
    // ②（复审）：证据本身读不出来的标记（`loadFolds` 抛错/返回非数组），S4 据此分 UNDECIDABLE vs INVALID。
    splitEvidenceUnavailable,
    foldCalls,
    runError,
    // 折叠后模型真正看到的上下文（handoff 与 tail 哨兵检查用）。① 取**第一次** main 请求
    // = 「折叠完、提问前」那一刻的快照（工具往返不进来）。
    foldedWindow: typeof mp.firstMainRequest === "object" && mp.firstMainRequest ? mp.firstMainRequest : null,
    // ① 冻结 payload 源：real 第一次 main 请求的**完整 body**（除 tools 外两组逐字共用的那份）。
    firstMainBody: mp.firstMainBody ?? null,
    // ① 快照指纹（排除引擎自己插的恢复告示后逐字哈希）；两组相等才叫“同一份上下文”。
    snapshotFingerprint: windowSnapshotFingerprint(
      typeof mp.firstMainRequest === "object" ? mp.firstMainRequest : null,
    ),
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

// 从折叠后窗口里取**历史层那一条**正文（引擎把折叠摘要作为一条独立消息插在最后一个 system
// 之后，正文以 `HISTORY_BLOCK_PREFIX` 开头，见 `src/loop/orchestrator.js:4705-4730`）。找不到 ⇒ ""。
function historyBlockOfWindow(window) {
  const found = historyBlockIndex(window);
  if (found.index < 0) return "";
  return found.text;
}

// 定位历史层那一条：返回 `{ index, blockIndex, text }`（`blockIndex=-1` = 整条消息就是一个字符串）。
function historyBlockIndex(window) {
  const msgs = Array.isArray(window?.messages) ? window.messages : [];
  for (let i = 0; i < msgs.length; i += 1) {
    const c = msgs[i]?.content;
    if (typeof c === "string" && c.startsWith(HISTORY_BLOCK_PREFIX)) return { index: i, blockIndex: -1, text: c };
    if (Array.isArray(c)) {
      for (let j = 0; j < c.length; j += 1) {
        const t = c[j]?.text;
        if (typeof t === "string" && t.startsWith(HISTORY_BLOCK_PREFIX)) return { index: i, blockIndex: j, text: t };
      }
    }
  }
  return { index: -1, blockIndex: -1, text: "" };
}

// ③ 同上下文替换：只把历史层那一条换成 `newBlockText`，其余消息**逐字节不动**（深拷贝，不改原窗口）。
function replaceHistoryBlock(window, newBlockText) {
  const { index, blockIndex } = historyBlockIndex(window);
  if (index < 0) return { messages: null, replaced: false };
  const messages = JSON.parse(JSON.stringify(Array.isArray(window.messages) ? window.messages : []));
  const target = messages[index];
  if (blockIndex < 0) target.content = newBlockText;
  else target.content[blockIndex].text = newBlockText;
  return { messages, replaced: true };
}

// ③ 空/噪声对照：**基于 `real` 真发出去的那一次 main 请求**（同一个 `system`、同一串 `messages`），
// 只把历史层那一条换成空 / 同字节长噪声。不再另起「摘要+问题」短请求（旧版省掉了真实折叠窗口的
// 尾部、输出上限也不同 ⇒ 不是同上下文替换）。`maxTokens` 与其它组同值。
async function runWindowAblation({ slot, mode, window, maxTokens = GEN_MAX_TOKENS }) {
  const { log, provider } = makeMeteredProvider(slot, { exposeWindowMetadata: false });
  const hit = historyBlockIndex(window);
  const base = { mode, maxTokens, blockFound: hit.index >= 0, windowMessages: Array.isArray(window?.messages) ? window.messages.length : 0 };
  if (hit.index < 0) {
    // 窗口里没有历史层 ⇒ 这次根本没有「摘要那一段」可换，该组不能计入分母。
    return { ...base, foldSource: "window_ablation(real.foldedWindow)", ablationDiffOnlyHistory: false,
      summaryBytes: 0, answer: "", error: { message: "窗口里没有 HISTORY_BLOCK_PREFIX 那一条，无法做摘要替换" }, wallMs: 0, usageByKind: usageByKind(log) };
  }
  const originalBytes = Buffer.byteLength(hit.text, "utf8");
  const body = mode === "empty" ? "（归档为空）" : noiseOfLength(Buffer.byteLength(hit.text, "utf8") - Buffer.byteLength(`${HISTORY_BLOCK_PREFIX}\n`, "utf8"));
  const blockText = mode === "empty" ? `${HISTORY_BLOCK_PREFIX}\n（归档为空）` : `${HISTORY_BLOCK_PREFIX}\n${body}`;
  const { messages } = replaceHistoryBlock(window, blockText);
  // ② 消融只换历史层那一条（复审认可的做法）：逐字核验除历史层索引外每一条与原文相等、总条数不变。
  const ablationDiffOnlyHistory = messages.length === (window?.messages?.length ?? -1)
    && messages.every((m, i) => i === hit.index || JSON.stringify(m) === JSON.stringify(window.messages[i]));
  const started = Date.now();
  let answer = "";
  let error = null;
  try {
    const res = await provider.chat({ system: window.system, messages, maxTokens });
    answer = textOfResponse(res);
  } catch (err) {
    error = { message: String(err?.message ?? err) };
  }
  return {
    ...base,
    foldSource: "window_ablation(real.foldedWindow)",
    ablationDiffOnlyHistory,
    // 只记“被换那一段”的长度（历史层整条的字节数），与真摘要同尺。
    summaryBytes: originalBytes,
    systemFingerprint: systemFingerprint(window.system),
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
  // ① handoff 两组的 `maxTokens`/`system`/`toolContext` 也走同一个真相源（不再是 1024/2048+两套提示）。
  // 注意：handoff 两组**不是**单变量对照（recall 版必须把原始轮种进账本才谈得上「取回」）；
  // 单变量对照只在 `real` vs `realRecall`。这里统一只是不让输出上限/提示词捣乱。
  const cfg = groupRequestConfig(withRecall ? "handoffRecall" : "handoff");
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
        tuning: { maxTokens: cfg.maxTokens },
        metadata: { toolContext: cfg.toolContext },
        // 小上下文，不需要折叠：给一个宽预算即可（不超窗）。
        run: { runId, maxRounds, resume: true, persistence: "required", stallDetection: false },
        input: { system: cfg.system },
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
    group: withRecall ? "handoffRecall" : "handoff",
    finalText: runResult?.finalText ?? "",
    requestConfig: {
      maxTokens: cfg.maxTokens,
      systemBytes: Buffer.byteLength(cfg.system, "utf8"),
      systemFingerprint: systemFingerprint(cfg.system),
      toolContext: cfg.toolContext,
      tools: cfg.toolsLabel,
    },
    termination: runResult?.termination?.reason ?? (runError ? `error:${runError.code ?? "unknown"}` : null),
    runError,
    contextWindowRejected: isContextWindowRejected(runResult, runError, runResult?.finalText ?? ""),
    engineCompacted: (runResult?.foldedRounds ?? 0) > 0 || foldedByStats(runResult?.compactionStats ?? []),
    // ② handoffRecall 也过「必须真折」那条：把折叠证据同样带回去（否则检查器拿不到数据）。
    foldEvents: (runResult?.compactionStats ?? [])
      .filter((s) => s?.compacted === true || foldedByStats([s]) || (s?.foldedRounds ?? 0) > 0)
      .map((s) => ({
        foldedRounds: s?.foldedRounds ?? 0,
        tokensBefore: s?.tokensBefore ?? null,
        tokensAfter: s?.tokensAfter ?? null,
        layers: Object.fromEntries(Object.entries(s?.layers ?? {})
          .map(([k, v]) => [k, { triggered: v?.triggered ?? 0, tokensSaved: v?.tokensSaved ?? 0 }])),
      })),
    foldTokensSaved: (runResult?.compactionStats ?? [])
      .reduce((n, s) => n + Math.max(0, (s?.tokensBefore ?? 0) - (s?.tokensAfter ?? 0)), 0),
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
// ②：重试面扩到「整个调用出错」（任何一组都可能摊上下游抖动），但**不**重试「窗口被拒」
// （那是夹具体量问题，重跑还是那个结果）。
async function runFoldRunWithRetry(args) {
  let run = await runFoldRun(args);
  let retries = 0;
  if (isSummarizerFailed(run) || (run.runError && !run.contextWindowRejected)) {
    retries = 1;
    run = await runFoldRun(args);
  }
  return { run, retries };
}

// ③ 消融也重试一次（调用出错不能直接当「答错」）。
async function runAblationWithRetry(args) {
  let run = await runWindowAblation(args);
  let retries = 0;
  if (run.error && run.blockFound) {
    retries = 1;
    run = await runWindowAblation(args);
  }
  return { run, retries };
}

// 窗口被拒的判定复用 `isContextWindowRejected` 的口径（只拿到错误文本时同样适用）。
function errorLooksLikeWindowRejection(message) {
  return isContextWindowRejected(null, { message: String(message ?? ""), code: null }, "");
}

// ② **所有组共用的有效性检查**（分母对称）：命中任一条 ⇒ 该组作废，调用方把 rep 记 `INVALID`。
// `expect`：
//   · `own_fold`   该组自己必须真折（`real` / `handoffRecall`）；
//   · `shared`     该组不自己折，但窗口里必须带着 `real` 折出来的历史层（`realRecall`/消融）；
//   · `none`       按定义不折（`full` 基线、非 recall 的 `handoff`）。
function groupInvalidReason(run, { expect = "own_fold", label }) {
  if (!run) return `${label}_missing`;
  if (isSummarizerFailed(run)) return "summarizer_failed";
  if (run.contextWindowRejected) return "context_window_rejected";
  if (run.error && run.blockFound === false) return "ablation_no_history_block";
  // ★ 请求异常（普通请求那一发、或「拿掉工具补一发」的强制作答那一发失败都会置 `error`）：无论来自
  //    哪一支，都**不许**把异常格的答案交给裁判——该组记 `INVALID`，原因 `request_error:<code>`
  //    （工单 261201-11 复审③：旧写法这里只回 `ablation_call_failed`，而 `real` 组的异常格根本没进本判据
  //    ⇒ 空/残缺正文仍被裁判判「答错」，把测量工具的失败记成了被测失败）。
  if (run.error) {
    return errorLooksLikeWindowRejection(run.error.message)
      ? "context_window_rejected"
      : `request_error:${run.error.code ?? "unknown"}`;
  }
  if (run.runError) return "run_error";
  if (expect === "own_fold" && !((run.foldEvents?.length ?? 0) > 0 && run.engineCompacted === true)) {
    return "no_fold_occurred";
  }
  if (expect === "own_fold" && (run.foldTokensSaved ?? 0) <= 0) return "no_fold_occurred";
  if (expect === "shared" && !(run.blockFound === true || String(run.historyBlockText ?? "") !== "")) {
    return "no_history_block";
  }
  return null;
}

// ②（工单 261201-11 复审②）S4 的三态判据抽成**纯函数**，两分支都能真正走到：
//    · 证据读不出来（`loadFolds` 抛错 / 返回不可解析）⇒ `UNDECIDABLE` / `split_evidence_unavailable`；
//    · 证据读到了、但确实没拆轮 ⇒ `INVALID` / `no_split_observed`；
//    · 拆轮真发生 + 尾部哨兵仍在 ⇒ `VALID`；拆了但哨兵没了 ⇒ `split_tail_sentinel_lost`。
//    旧写法用 `!Array.isArray(real.partialRound)` 判「证据不可得」，而 `partialRound` 永远是数组
//    （见 `runFoldRun` 里被吞掉的 `catch { foldRows = [] }`）⇒ UNDECIDABLE 那支恒不成立。
function classifyScenario4({ evidenceUnavailable, splitHappened, tailSentinelInWindow }) {
  if (evidenceUnavailable) return { validity: "UNDECIDABLE", validityReason: "split_evidence_unavailable" };
  if (splitHappened && tailSentinelInWindow === true) return { validity: "VALID", validityReason: null };
  return {
    validity: "INVALID",
    validityReason: splitHappened ? "split_tail_sentinel_lost" : "no_split_observed",
  };
}

// ④（工单 261201-11 复审）：冻结源**只深冻结一次**，两组各自从**同一份冻结源**读（不再是各拷一份、
// 内容相等但不是同一个对象）。冻结后任何一侧试图就地改历史层/系统提示都会抛（严格模式）⇒
// 「两组只差 `tools`」由构造硬保证，而不是靠「别不小心改了」的自觉。
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

async function evaluateScenario({ scenario, rep, slot, maxRounds, budgetTokensOverride }) {
  const budgetTokens = resolveBudgetTokens(scenario.id, budgetTokensOverride);
  const question = scenario.seed().at(-1).user;

  // 取真折叠的裁判用 groundTruth。
  const judgeProvider = makeMeteredProvider(slot, { exposeWindowMetadata: false });

  // ── 全文对照（必须答对，否则场景作废）：按定义不折叠 ⇒ 有效性检查里 `expect:"none"` ──
  const fullAttempt = await runFoldRunWithRetry({ scenario, group: "full", slot, maxRounds, budgetTokens });
  const full = fullAttempt.run;
  const fullJudge = await judgeAnswer(judgeProvider.provider, {
    question, groundTruth: scenario.groundTruth, candidate: full.finalText,
  });

  // ── 真折叠（摘要独扛、`tools: []`；产品里不存在的配置，只作下界参考）──
  // ① 这一跑是**整个 rep 里唯一一次真折叠**：它的账本后面递给 `realRecall` 与两个消融组。
  const realAttempt = await runFoldRunWithRetry({ scenario, group: "real", slot, maxRounds, budgetTokens });
  const real = realAttempt.run;

  // ── ① 冻结 payload + 本地小循环（工单 261201-11 复审：提问不再经 `runToolLoop`）──
  // 根因：只要经过 `runToolLoop`，它就会重建消息、重算配置、翻元数据开关 ⇒ 不是单变量。
  // 唯一干净的做法是绕开它：`real` 那一跑只用来**触发压缩**（本 rep 唯一一次真折叠），
  // 提问阶段两组都在 `real` 第一次 main 请求【provider 实际收到的那份 body】上直接调 provider，
  // 唯一差异是 `tools`。`real` 无工具 ⇒ 一次即自然终止；`realRecall` 返回 tool_use 才进本地小循环。
  // recall 读的账本：`real` 的原始轮记录（产品形状：折叠后原文留账本，recall 读回）。
  const ledgerStore = createMemoryTranscriptStore();
  for (const rec of real.roundRecordsForReplay ?? []) await ledgerStore.appendRound(real.runId, rec);
  // 冻结源：real 第一次 main 请求的**完整 body**，**只深拷贝一次并深冻结**（system/messages/maxTokens/元数据/恢复告示全含，
  // 一条不剔）。两组都从**同一份冻结源**派生、只换 `tools`（复审：不再是各拷一份、内容相等但不是同一对象）。
  // 深冻结后任何一侧试图就地改历史层/系统提示都会抛（严格模式）⇒「两组只差 tools」由构造硬保证。
  const frozenBody = real.firstMainBody ? deepFreeze(deepCloneJson(real.firstMainBody)) : null;
  const frozenMessages = frozenBody?.messages ?? [];

  // 本地小循环：在冻结窗口上直接调 provider；返回 tool_use 就地执行 recall 并追加 tool_result，
  // 最多 4 轮；`tools` 为空（`real`）时模型无工具可调 ⇒ 一次即终止。可自愈的调用错误重试一次。
  async function runFrozenQuestion({ group }) {
    const withTools = group === "realRecall";
    const mp = makeMeteredProvider(slot, {
      // 两组同一个元数据开关（复审点 2：以前 `realRecall` 走重放被翻成 false ⇒ 多出一个变量）。
      // 取 `real` 种子的取值 = true。
      exposeWindowMetadata: true,
    });
    const provider = mp.provider;
    const recall = withTools
      ? makeRecallWiring({ store: ledgerStore, runId: real.runId, provider })
      : null;
    const tools = recall ? recall.definitions : [];
    // 从冻结 body 派生：先剔掉 `tools`（real 种子发的是 `tools: []`），再按组挂上工具 ⇒
    // `tools` 之外的一切逐字相同（同一个对象展开，键序一致）。
    const bodyBase = { ...(frozenBody ?? {}) };
    delete bodyBase.tools;
    const cfg = groupRequestConfig(group);
    // 上限默认 4（=旧行为）；`FOLD_E2E_MAX_TOOL_ROUNDS` 只用于**自测强制作答路径**（设 0 可让每 rep
    // 都必须走「拿掉工具补一发」），正式跑不带这个变量。
    const MAX_TOOL_ROUNDS = Number.isSafeInteger(Number(process.env.FOLD_E2E_MAX_TOOL_ROUNDS))
      && Number(process.env.FOLD_E2E_MAX_TOOL_ROUNDS) >= 0
      ? Number(process.env.FOLD_E2E_MAX_TOOL_ROUNDS)
      : 4;
    let answerText = "";
    let error = null;
    let termination = null;
    // 工单 261201-11：是否走了「撞上限后强制作答」那一发（区分「模型没答」与「工具没给它作答机会」）。
    let forcedAnswer = false;
    let forcedAnswerStopReason = null;
    // 证据（④）：强制作答那一发到底返了什么块（全是 tool_use / 空内容 / 真没文字），才能把「工具缺陷」
    // 与「模型真没答」分开。
    let forcedAnswerBlockTypes = null;
    // 工单 261201-11 追问 1：强制作答那一发的**原始响应形状**（keys / content 是否数组 /
    // 每个块的类型与字数 / stopReason / usage），用来区分「真空 content」 vs 「有块但不是 text」。
    let forcedAnswerRaw = null;
    // 追问 2：逐轮证据（第几轮、stopReason、块类型、工具名、text/reasoning 字数）。
    const roundTrace = [];
    // 工单 261201-11 ④：每次 recall 调用的**逐次证据**（第几轮、pattern/query、返回字数与开头摘要）。
    // 声明在 attempt 循环**外**（return 要用），每次重试清空，保证只留最终那一次尝试的序列。
    const callTrace = [];
    // 整个小循环的可自愈重试（不含「窗口被拒」）。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      answerText = ""; error = null; termination = null; forcedAnswer = false; forcedAnswerStopReason = null;
      if (recall) recall.toolCalls.length = 0;
      callTrace.length = 0;
      roundTrace.length = 0;
      // 两组都从**同一份冻结源**读（复审④）： msgs 是**可变工作数组**（只往后追加工具往返），
      // 里面的消息对象是冻结源里的**同一批**（不再逐组 `deepCloneJson`）⇒ 想就地改它们会直接抛。
      const msgs = Array.isArray(frozenMessages) ? [...frozenMessages] : [];
      let broke = false;
      for (let round = 0; round <= MAX_TOOL_ROUNDS && !broke; round += 1) {
        let response;
        try {
          response = await provider.chat({ ...bodyBase, messages: msgs, tools });
        } catch (err) {
          error = { message: String(err?.message ?? err), code: err?.code ?? null };
          termination = `error:${error.code ?? "unknown"}`;
          broke = true;
          break;
        }
        const blocks = Array.isArray(response?.content) ? response.content : [];
        const texts = blocks.filter((b) => b?.type === "text").map((b) => b.text);
        if (texts.length > 0) answerText = texts.join("\n");
        const uses = blocks.filter((b) => b?.type === "tool_use");
        // 追问 2：每轮都留证据，到底跑了几轮、卡在哪一轮、那一轮到底回了什么。
        roundTrace.push({
          round, phase: "tool_round", ...describeResponse(response),
          tools: uses.map((u) => String(u?.name ?? "?")),
        });
        if (uses.length === 0) { termination = response?.stopReason ?? "end_turn"; broke = true; break; }
        if (round === MAX_TOOL_ROUNDS) {
          // ① 撞上限**不能直接跳出**（旧行为：`answerText` 留空 ⇒ 裁判判「答案为空 ⇒ 错」，测的是
          //    这个小循环的缺陷而不是 recall 的能力）。对齐产品 `runToolLoop` 的「强制收尾」：
          //    **再发一次请求、`tools: []`**（拿掉工具面，逼它用已有信息作答），请求体**除 `tools`
          //    外与前面逐字一致**（同一份累积 messages、同一 system、同一 maxTokens）；仍无 text
          //    才记 `max_tool_rounds_no_answer`（② 那类格记 UNDECIDABLE，不当答错）。
          termination = "max_tool_rounds";
          forcedAnswer = true;
          broke = true;
          try {
            const forced = await provider.chat({ ...bodyBase, messages: msgs, tools: [] });
            const fblocks = Array.isArray(forced?.content) ? forced.content : [];
            const ftexts = fblocks.filter((b) => b?.type === "text").map((b) => b.text);
            forcedAnswerStopReason = forced?.stopReason ?? null;
            forcedAnswerBlockTypes = fblocks.map((b) => b?.type ?? "?");
            forcedAnswerRaw = { phase: "forced_final", ...describeResponse(forced) };
            roundTrace.push({ round: "forced", ...forcedAnswerRaw, tools: [] });
            // 原始形状直接进日志（空回答的那一发到底是啥，不能只存 JSON 里等人事后翻）。
            console.log(`   [loop-trace] 强制作答那一发（tools:[]）：${JSON.stringify(forcedAnswerRaw)}`);
            if (ftexts.length > 0) answerText = ftexts.join("\n");
            if (answerText.trim() !== "") termination = "max_tool_rounds_answered";
            else termination = "max_tool_rounds_no_answer";
          } catch (err) {
            error = { message: String(err?.message ?? err), code: err?.code ?? null };
            termination = `error:${error.code ?? "unknown"}`;
          }
          break;
        }
        msgs.push({ role: "assistant", content: deepCloneJson(blocks) });
        const results = [];
        for (const u of uses) {
          const out = await recall.executeTool({
            id: u.id, name: u.name, input: u.input,
            context: { recallProvider: provider },
          });
          results.push({ type: "tool_result", tool_use_id: u.id, content: String(out ?? "") });
          callTrace.push({
            round,
            name: u.name,
            pattern: u?.input?.pattern ?? u?.input?.query ?? null,
            input: u.input ?? null,
            resultChars: String(out ?? "").length,
            resultHead: clip(String(out ?? ""), 200),
          });
        }
        msgs.push({ role: "user", content: results });
      }
      // 只在「调用出错且不像窗口被拒」时重试一次；否则收工。
      const transient = error !== null && !errorLooksLikeWindowRejection(error.message);
      if (!transient || attempt === 1) break;
    }
    return {
      group,
      finalText: answerText,
      // ① 这组是否走了「撞上限后拿掉工具、强制作答」那一发（`real` 一次就终止 ⇒ 永远 false）。
      forcedAnswer,
      forcedAnswerStopReason,
      forcedAnswerBlockTypes,
      // 计量回看：这一组第一个 main 请求【实际发给 provider 的 body】（除 tools 外逐字比对基准）。
      firstMainBody: mp.firstMainBody ?? null,
      // 冻结窗口 = 小循环实际发出的 messages（第一轮 = 冻结原文，工具轮只在其后追加）。
      foldedWindow: { system: frozenBody?.system, messages: deepCloneJson(frozenMessages) },
      // 本地小循环不跑摘要器 ⇒ 这必须是 0；历史层就是冻结里那一条（与 `real` 逐字同）。
      replayNewFoldCalls: mp.log.filter((e) => e.kind === "fold").length,
      historyBlockText: historyBlockOfWindow({ messages: frozenMessages }),
      blockFound: historyBlockOfWindow({ messages: frozenMessages }) !== "",
      snapshotFingerprint: windowSnapshotFingerprint({ messages: frozenMessages }),
      contextWindowRejected: error !== null && errorLooksLikeWindowRejection(error.message),
      runError: null,
      foldEvents: [],
      foldCalls: [],
      foldTokensSaved: 0,
      engineCompacted: false,
      recallCalls: recall ? recallCallsCount(recall.toolCalls) : 0,
      recallCallTrace: deepCloneJson(callTrace),
      loopRoundTrace: deepCloneJson(roundTrace),
      forcedAnswerRaw: deepCloneJson(forcedAnswerRaw),
      requestConfig: {
        maxTokens: cfg.maxTokens,
        systemBytes: Buffer.byteLength(cfg.system, "utf8"),
        systemFingerprint: systemFingerprint(cfg.system),
        toolContext: cfg.toolContext,
        tools: cfg.toolsLabel,
        toolsCount: recall ? RECALL_TOOL_NAMES.length : 0,
        // 冻结窗口不重折 ⇒ folding.task 与 `real` 逐字同（一个标签，不是两套）。
        foldingTask: foldTaskName("real", scenario.id),
        foldSource: "frozen_payload(shared_with_real)",
      },
      usageByKind: usageByKind(mp.log),
      wallMs: 0,
      error,
      termination,
      // ② 撞上限 + 强制作答后**仍无 text** ⇒ 这一格测不出知不知道（没答），单列 `noAnswerAfterCap`。
      noAnswerAfterCap: termination === "max_tool_rounds_no_answer",
      retries: error === null ? 0 : 1,
    };
  }

  const realAsk = await runFrozenQuestion({ group: "real" });
  const realRecall = await runFrozenQuestion({ group: "realRecall" });
  // ★（复审③）请求异常那一格**不许交给裁判**（空/残缺正文会被判「答错」，把测量工具的失败记成被测失败）。
  //    `skipped: true` 让该答案不进裁判计数（不一致/不可解析/undecidable 都不记在它头上）；
  //    正常返回空正文（noAnswerAfterCap）**不算异常**，仍照旧交给裁判⇒保持那条已正确的 UNDECIDABLE 路。
  const judgeUnlessRequestError = async (run) => (run?.error
    ? { correct: null, reason: `request_error:${run.error.code ?? "unknown"}`, votes: [], disagreement: false, skipped: true }
    : await judgeAnswer(judgeProvider.provider, {
      question, groundTruth: scenario.groundTruth, candidate: run.finalText,
    }));
  // 裁判判的是**本地小循环**的答案（不是种子的 runToolLoop 答案），两组同一口径。
  const realJudge = await judgeUnlessRequestError(realAsk);
  const realRecallJudge = await judgeUnlessRequestError(realRecall);

  // ① 单变量的**硬断言**（不再是「排除恢复告示的 sha」这种近似）：两组实际发出的
  //    第一个请求体，除 `tools` 外的所有字段 `JSON.stringify` 逐字相等。
  const stripToolsFromBody = (b) => { const c = { ...(b ?? {}) }; delete c.tools; return c; };
  const firstRealBody = realAsk.firstMainBody;
  const firstRecallBody = realRecall.firstMainBody;
  const requestBodyIdenticalIgnoringTools = firstRealBody != null && firstRecallBody != null
    && JSON.stringify(stripToolsFromBody(firstRealBody)) === JSON.stringify(stripToolsFromBody(firstRecallBody));
  // 辅助核验（都取两组**第一个请求**的 messages：工具往返只在其后追加，不进比较）。
  const firstRealWin = { messages: firstRealBody?.messages ?? [] };
  const firstRecallWin = { messages: firstRecallBody?.messages ?? [] };
  const sharedFold = {
    foldSource: "frozen_payload(shared_with_real)",
    // 冻结概览（冒烟必打印）：消息条数 / 字节数 / 含不含恢复告示（应含）/ 含不含历史层。
    frozenMessageCount: frozenMessages.length,
    frozenBytes: Buffer.byteLength(JSON.stringify(frozenMessages), "utf8"),
    frozenHasResumeNote: frozenMessages.some((m) => messageText(m).startsWith(RESUME_NOTE_PREFIX)),
    frozenHasHistoryBlock: historyBlockOfWindow({ messages: frozenMessages }) !== "",
    // 两组快照 sha（相等才是同一上下文）。
    snapshotShaReal: windowSnapshotFingerprint(firstRealWin),
    snapshotShaRecall: windowSnapshotFingerprint(firstRecallWin),
    snapshotIdentical: windowSnapshotFingerprint(firstRealWin) !== null
      && windowSnapshotFingerprint(firstRealWin) === windowSnapshotFingerprint(firstRecallWin),
    windowMessagesReal: firstRealWin.messages.length,
    windowMessagesRecall: firstRecallWin.messages.length,
    // 冻结不剔任何东西 ⇒ 剔掉的恢复告示恒为 0。
    resumeNotesStripped: 0,
    // 本地小循环不应再调摘要器；调了就是又折了一次。
    replayNewFoldCalls: realRecall.replayNewFoldCalls ?? 0,
    historyBlockBytesReal: Buffer.byteLength(historyBlockOfWindow(firstRealWin), "utf8"),
    historyBlockBytesRecall: Buffer.byteLength(historyBlockOfWindow(firstRecallWin), "utf8"),
    historyBlockIdentical: historyBlockOfWindow(firstRealWin) !== ""
      && historyBlockOfWindow(firstRealWin) === historyBlockOfWindow(firstRecallWin),
    windowIdenticalIgnoringResumeNote: sameWindowIgnoringResumeNote(firstRealWin, firstRecallWin),
    // ★ 主断言：除 `tools` 外第一个请求体 JSON 逐字相等。
    requestBodyIdenticalIgnoringTools,
    onlyDiffIsTools: realAsk.requestConfig != null && realRecall.requestConfig != null
      && realAsk.requestConfig.maxTokens === realRecall.requestConfig.maxTokens
      && realAsk.requestConfig.systemFingerprint === realRecall.requestConfig.systemFingerprint
      && JSON.stringify(realAsk.requestConfig.toolContext) === JSON.stringify(realRecall.requestConfig.toolContext)
      && realAsk.requestConfig.foldingTask === realRecall.requestConfig.foldingTask
      && realAsk.requestConfig.toolsCount === 0 && realRecall.requestConfig.toolsCount === 2,
  };

  // ── ③ 空摘要 / 噪声摘要（必须答错）：**同上下文替换**——拿 `real` 真发出去的那个窗口，
  //    只把历史层那一条换成空/同字节长噪声，其余逐字节不动，`maxTokens` 同其它组。
  // 工单 261201-09（③）：场景 4 **不做消融**（哨兵在拆轮保尾区、不在被折区，那两格没信息量），
  // 直接跳过以省调用；`modes.empty/noise` 落 `null` 并标 `ablation: "not_applicable"`。
  const doesAblation = scenario.id !== "4";
  const ablationQuestion = scenario.id === "5"
    ? "接下来该做什么？给出下一步的具体动作。"
    : question;
  const realWindow = real.foldedWindow;
  const emptyAttempt = doesAblation
    ? await runAblationWithRetry({ slot, mode: "empty", window: realWindow })
    : null;
  const empty = emptyAttempt?.run ?? null;
  const emptyJudge = empty
    ? await judgeAnswer(judgeProvider.provider, {
      question: ablationQuestion, groundTruth: scenario.groundTruth, candidate: empty.answer,
    })
    : null;
  const noiseAttempt = doesAblation
    ? await runAblationWithRetry({ slot, mode: "noise", window: realWindow })
    : null;
  const noise = noiseAttempt?.run ?? null;
  const noiseJudge = noise
    ? await judgeAnswer(judgeProvider.provider, {
      question: ablationQuestion, groundTruth: scenario.groundTruth, candidate: noise.answer,
    })
    : null;

  // ── handoff（仅场景 5：折叠上下文交给全新 run，这是场景 5 real/realRecall 的真正落点）──
  let handoff = null; let handoffJudge = null;
  let handoffRecall = null; let handoffRecallJudge = null;
  if (scenario.id === "5") {
    // real：摘要独扛 handoff（只嗂摘要、无 recall）；realRecall：把原始轮种进账本、挂 recall 的 handoff。
    handoff = await runHandoff({ slot, scenario, fold: real, maxRounds });
    handoffJudge = await judgeAnswer(judgeProvider.provider, {
      question: "接下来该做什么？给出下一步的具体动作。",
      groundTruth: scenario.groundTruth, candidate: handoff.finalText,
    });
    // handoffRecall 自己重折（把 rawRounds 种进账本），只需 real 的原始轮/摘要 ⇒ 传 `real`（realRecall 现在是冻结提问结果，不含折叠数据）。
    handoffRecall = await runHandoff({ slot, scenario, fold: real, maxRounds, withRecall: true, budgetTokens });
    handoffRecallJudge = await judgeAnswer(judgeProvider.provider, {
      question: "接下来该做什么？给出下一步的具体动作。",
      groundTruth: scenario.groundTruth, candidate: handoffRecall.finalText,
    });
  }

  // ② **这类失败单列，不混进答错**（工单 261201-11）：撞上限后已拿掉工具强制作答（①），
  //    那一发**仍无 text** ⇒ `max_tool_rounds_no_answer`。这种格**测不出模型知不知道**（只能
  //    说明它没答）⇒ 记 `UNDECIDABLE`（`correct: null`）而非 `false`，并进 `noAnswerAfterCap` 计数。
  //    `handoffRecall` 走产品 `runToolLoop`（自己已有强制收尾），那个串只会出自本地小循环，带上只是防御。
  const noAnswerAfterCap = [realAsk, realRecall, handoffRecall]
    .some((g) => g?.noAnswerAfterCap === true || g?.termination === "max_tool_rounds_no_answer");

  // 真折叠的「答对」信号：场景 5 以 handoff 为准，其余以各自 finalText 为准（real/realRecall 同口径）。
  const realCorrect = (scenario.id === "5" ? handoffJudge?.correct : realJudge.correct) ?? null;
  // ② 强制作答后仍无答案 ⇒ 该格 `UNDECIDABLE`（`null`），**不许**当答错（`false`）计入 accuracy。
  const realRecallCorrect = noAnswerAfterCap
    ? null
    : ((scenario.id === "5" ? handoffRecallJudge?.correct : realRecallJudge.correct) ?? null);

  // tail 哨兵（场景 4）是否仍在折叠后上下文里（字符串在场判据，不是语义判分，是「上下文里有没有」的机械核验）。
  let tailSentinelInWindow = null;
  // ④ 拆轮证据：`partialRound` 落账（唯一直接口径）或该折真省下了 token（拆轮发生在**预算阶段**、
  // 不是独立层，所以没有「拆轮层」这个层名可查；tokensSaved 取每折的 tokensBefore-tokensAfter）。
  const splitEvidence = { partialRoundLanded: [], tokensSaved: 0, splitHappened: false, splitEvidenceUnavailable: false };
  if (scenario.id === "4") {
    tailSentinelInWindow = foldedWindowText(real.foldedWindow).includes("YANKEE8");
    // ③（复审②）拆轮直接证据的**可用性**：只有账本**真读不出来**（`loadFolds` 抛错/返回非数组）
    //    才算「证据不可得」⇒ 该 rep UNDECIDABLE；读到但是空数组 = 观察到未拆轮（合法否定 ⇒ INVALID）。
    //    旧写法 `!Array.isArray(real.partialRound)` 永远为 false（partialRound 总是数组）⇒ UNDECIDABLE 不可达。
    splitEvidence.splitEvidenceUnavailable = real.splitEvidenceUnavailable === true;
    splitEvidence.partialRoundLanded = Array.isArray(real.partialRound) ? real.partialRound : [];
    splitEvidence.tokensSaved = real.foldTokensSaved ?? 0;
    // ④ 拆轮直接证据（复审点 3）：只认 `partialRound` 落账这一条**直接**证据（拆轮在预算阶段、
    // 不是独立层，`partialRound` 是唯一直接落账的拆轮记录）；普通折叠也会省 token，所以
    // `tokensSaved`（tokensBefore-tokensAfter）只作**旁证记录**、**不进** `splitHappened` 判据。
    splitEvidence.splitHappened = splitEvidence.partialRoundLanded.length > 0;
  }

  const fullOk = fullJudge.correct === true && !full.contextWindowRejected;
  // ② 消融形状闸：组不存在（非消融场景）⇒ 不扣；组存在时**必须**真命中历史层且只换了那一条，
  //    且裁判判错（摘要真被用了才叫消融成立）。任一不成立 ⇒ `ablation_shape_failed`。
  const emptyOk = empty === null
    || (empty.blockFound === true && empty.ablationDiffOnlyHistory === true && emptyJudge?.correct === false);
  const noiseOk = noise === null
    || (noise.blockFound === true && noise.ablationDiffOnlyHistory === true && noiseJudge?.correct === false);
  // ⑤ 两次判定不一致、或任一次输出不可解析 ⇒ `correct:null`；两类分开计数，不硬判。
  const allJudges = [fullJudge, realJudge, realRecallJudge, emptyJudge, noiseJudge, handoffJudge, handoffRecallJudge]
    // 异常格（`skipped`）已被判 INVALID，不得再往裁判不一致/不可解析/undecidable 里记一笔。
    .filter((j) => j && j.skipped !== true);
  const judgeDisagreements = allJudges.filter((j) => j?.disagreement === true).length;
  const judgeUnparseable = allJudges.filter((j) => j && j.correct === null && j.disagreement !== true).length;
  // ② `noAnswerAfterCap` 也算 UNDECIDABLE（不是裁判不可解析、不是两次不一致，而是「没答」）。
  const undecidable = allJudges.some((j) => j && j.correct === null) || noAnswerAfterCap;

  // ② **三类 INVALID 分开**（工单 261201-09）——上一批把不同的事塌成一条 `no_fold_occurred`
  //    （分母因此算错），现在各自一个原因，且可重试的那类已经先重试过一次（见
  //    `runFoldRunWithRetry`）：
  //      · `summarizer_failed`        上游/网络抖动（重试一次仍失败）⇒ 该格作废，**不算**折叠的成败；
  //      · `context_window_rejected`  `full` 被 provider 拒（夹具太大）⇒ 场景作废，**不是**折叠的锅；
  //      · `no_fold_occurred`         内容没超预算、压根没折（夹具太小）⇒ 场景作废。
  const foldCount = real.foldEvents.length;
  // ② **分母对称**（工单 261201-11 复审）：上一版只对 `full`/`real` 查摘要失败、只对 `full` 查窗口
  //    被拒、只验 `real` 真的折叠；`realRecall` 的摘要失败/未折叠/窗口被拒都没挡，消融组调用
  //    出错也能以「空回答被判错」算通过。现在**所有组过同一套** `groupInvalidReason`，任一组命中
  //    ⇒ 整个 rep `INVALID`。按定义的唯一例外：`full` 与非 recall 的 `handoff` 本来就不折叠（它们是
  //    基线而不是被测量），因此调用出错/窗口被拒/摘要失败照查，“必须折过”对它们不适用。
  const groupInvalid = {
    full: groupInvalidReason(full, { expect: "none", label: "full" }),
    // ★（复审③）`real` 组的「答对」信号来自冻结小循环 `realAsk`，它的请求异常必须进本判据：
    //    `realAsk.error` 非空 ⇒ `request_error:<code>` ⇒ 整 rep INVALID，绝不让空/残缺答案被裁判算成答错。
    //    （旧写法只查折叠 `real`，`realAsk` 的异常根本没进⇒该格被记成答错的 VALID。）
    real: groupInvalidReason(realAsk, { expect: "none", label: "real" })
      ?? groupInvalidReason(real, { expect: "own_fold", label: "real" }),
    // `realRecall` 不自己折 ⇒ 除共用三条外再加「单变量是否真成立」的纯度核验。
    // ★ 主断言：两组第一个请求体除 `tools` 外 JSON 逐字不相等 ⇒ `config_not_single_variable`（即 BLOCKED）。
    realRecall: groupInvalidReason(realRecall, { expect: "shared", label: "realRecall" })
      ?? (!requestBodyIdenticalIgnoringTools ? "config_not_single_variable" : null)
      ?? ((sharedFold.windowMessagesReal ?? 0) === 0 ? "replay_window_empty" : null)
      ?? ((sharedFold.replayNewFoldCalls ?? 0) > 0 ? "replay_refolded" : null)
      ?? (!sharedFold.historyBlockIdentical ? "history_block_diverged" : null)
      ?? (!sharedFold.snapshotIdentical ? "snapshot_diverged" : null)
      ?? (!sharedFold.windowIdenticalIgnoringResumeNote ? "window_diverged" : null)
      ?? (!sharedFold.onlyDiffIsTools ? "config_not_single_variable" : null),
    // 消融组同样过共享判据（`expect:"shared"`：只免掉「必须自己折过」那条，仍查调用错/窗口被拒/无历史层）。
    empty: empty ? groupInvalidReason(empty, { expect: "shared", label: "empty" }) : null,
    noise: noise ? groupInvalidReason(noise, { expect: "shared", label: "noise" }) : null,
    handoff: handoff ? groupInvalidReason(handoff, { expect: "none", label: "handoff" }) : null,
    handoffRecall: handoffRecall ? groupInvalidReason(handoffRecall, { expect: "own_fold", label: "handoffRecall" }) : null,
  };
  const invalidGroups = Object.entries(groupInvalid).filter(([, reason]) => reason !== null);

  let validity;
  let validityReason = null;
  if (invalidGroups.length > 0) {
    validity = "INVALID";
    // 多条同时命中时全量进 `groupInvalid`/`invalidGroups`；`validityReason` 取第一条（兼容旧字段）。
    validityReason = String(invalidGroups[0][1]);
  } else if (undecidable) {
    validity = "UNDECIDABLE";
    // ② 给这类 UNDECIDABLE 一个**可区分的理由**（与裁判不可解析/两次不一致分开）。
    if (noAnswerAfterCap) validityReason = "no_answer_after_cap";
  } else if (scenario.id === "4") {
    // ④ 拆轮判据：**两条同时成立**才算 VALID——拆轮真发生（只认 `partialRound` 直接证据）+ 尾部哨兵仍在窗口。
    //    旧版只验后者（哨兵本来就在未拆的尾部也会误判 VALID）。
    // ②/③（复审）：拆轮三态抽成纯函数 `classifyScenario4`，两分支都能真正走到：证据读不出来⇒UNDECIDABLE
    //    /`split_evidence_unavailable`（不再误记 INVALID）；读到了但没拆轮⇒INVALID/`no_split_observed`。
    const s4 = classifyScenario4({
      evidenceUnavailable: splitEvidence.splitEvidenceUnavailable,
      splitHappened: splitEvidence.splitHappened,
      tailSentinelInWindow,
    });
    validity = s4.validity;
    validityReason = s4.validityReason;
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
    retries: {
      full: fullAttempt.retries,
      real: realAttempt.retries,
      realRecall: realRecall.retries ?? 0,
      empty: emptyAttempt?.retries ?? 0,
      noise: noiseAttempt?.retries ?? 0,
    },
    ablation: doesAblation ? "same_context_swap" : "not_applicable",
    undecidable,
    // ② 单列：本 rep 是否有组「撞上限 + 强制作答后仍无答案」（真 ⇒ validity=UNDECIDABLE）。
    noAnswerAfterCap,
    // ① 每组是否走了「强制作答」那一发（`real` 永远 false：无工具 ⇒ 一次就终止）。
    forcedAnswer: {
      real: realAsk.forcedAnswer === true,
      realRecall: realRecall.forcedAnswer === true,
      handoffRecall: handoffRecall?.forcedAnswer === true,
    },
    // ⑤ 裁判计数：`judgeDisagreements` = 两次判定不一致（计 UNDECIDABLE），`judgeUnparseable` = 输出不可解析。
    judgeDisagreements,
    judgeUnparseable,
    realCorrect,
    realRecallCorrect,
    foldCount,
    engineCompacted: real.engineCompacted,
    // ② 每组的有效性结论（null = 该组有效）与命中列表；任一条非 null ⇒ 本 rep `INVALID`。
    groupInvalid,
    invalidGroups,
    // ① 单变量证据：两组真正用的生成配置逐项 + 共用折叠的纯度核验。
    groupConfigs: {
      full: full.requestConfig,
      real: realAsk.requestConfig,
      realRecall: realRecall.requestConfig,
      // ★ 主证据：两组第一个请求体除 `tools` 外 JSON 逐字相等（不等 ⇒ `config_not_single_variable`）。
      requestBodyIdenticalIgnoringTools,
      config_not_single_variable: !requestBodyIdenticalIgnoringTools,
      // 消融组 = 冻结窗口只换历史层（foldSource 取自冻结消融结果）。
      empty: empty ? { maxTokens: empty.maxTokens, systemFingerprint: empty.systemFingerprint, windowMessages: empty.windowMessages, foldSource: empty.foldSource, ablationDiffOnlyHistory: empty.ablationDiffOnlyHistory } : null,
      noise: noise ? { maxTokens: noise.maxTokens, systemFingerprint: noise.systemFingerprint, windowMessages: noise.windowMessages, foldSource: noise.foldSource, ablationDiffOnlyHistory: noise.ablationDiffOnlyHistory } : null,
      handoff: handoff?.requestConfig,
      handoffRecall: handoffRecall?.requestConfig,
    },
    sharedFold,
    splitEvidence,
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
      splitHappened: splitEvidence.splitHappened,
      partialRoundLanded: splitEvidence.partialRoundLanded,
      // ③ 拆轮直接证据可用性（不可得 ⇒ UNDECIDABLE）；`tokensSaved` 只旁证记录、非判据。
      splitEvidenceUnavailable: splitEvidence.splitEvidenceUnavailable,
      tokensSaved: splitEvidence.tokensSaved,
      tailSentinelInWindow,
      // ④ 两条判据分别的结果（VALID 要两条同时成立）。
      validBecauseBoth: splitEvidence.splitHappened && tailSentinelInWindow === true,
    } : undefined,
    modes: {
      full: { correct: fullJudge.correct, reason: fullJudge.reason, votes: fullJudge.votes, disagreement: fullJudge.disagreement, contextWindowRejected: full.contextWindowRejected, answer: clip(full.finalText) },
      empty: empty ? { correct: emptyJudge.correct, reason: emptyJudge.reason, votes: emptyJudge?.votes ?? null, disagreement: emptyJudge?.disagreement ?? false, summaryBytes: empty.summaryBytes, blockFound: empty.blockFound, error: empty.error, answer: clip(empty.answer) } : null,
      noise: noise ? { correct: noiseJudge.correct, reason: noiseJudge.reason, votes: noiseJudge?.votes ?? null, disagreement: noiseJudge?.disagreement ?? false, summaryBytes: noise.summaryBytes, blockFound: noise.blockFound, error: noise.error, answer: clip(noise.answer) } : null,
      // real / realRecall 都判的是**本地小循环**在冻结窗口上的答案（两组同一口径，只差 tools）。
      real: { correct: realJudge.correct, reason: realJudge.reason, votes: realJudge.votes, disagreement: realJudge.disagreement, answer: clip(realAsk.finalText), termination: realAsk.termination, forcedAnswer: realAsk.forcedAnswer === true, noAnswerAfterCap: realAsk.noAnswerAfterCap === true },
      // realRecall = 产品真实配置（**共用 real 的折叠** + recall）；recallCalls = 模型本发调了几次 recall。
      realRecall: { correct: realRecallJudge.correct, reason: realRecallJudge.reason, votes: realRecallJudge.votes, disagreement: realRecallJudge.disagreement, answer: clip(realRecall.finalText), termination: realRecall.termination, recallCalls: realRecall.recallCalls, recallCallTrace: realRecall.recallCallTrace ?? [], loopRoundTrace: realRecall.loopRoundTrace ?? [], forcedAnswerRaw: realRecall.forcedAnswerRaw ?? null, forcedAnswer: realRecall.forcedAnswer === true, forcedAnswerStopReason: realRecall.forcedAnswerStopReason ?? null, forcedAnswerBlockTypes: realRecall.forcedAnswerBlockTypes ?? null, noAnswerAfterCap: realRecall.noAnswerAfterCap === true },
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
// ① 单变量的逐项对照证明（不联网也打，所以下面的 build-only 自检会带上一份）。
printGroupConfigMatrix();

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
    const g = byScenario[r.scenario] ??= { reps: 0, valid: 0, invalid: 0, invalidNoFold: 0, invalidReasons: {}, undecidable: 0, noAnswerAfterCap: 0, forcedAnswer: 0, recallCallDistribution: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, "5+": 0 }, judgeDisagreements: 0, sharedFoldViolations: 0, realCorrect: 0, realRecallCorrect: 0, realCorrectNonValid: 0, realRecallCorrectNonValid: 0, realRecallCalls: 0, input: 0, output: 0, calls: 0, retries: 0 };
    g.reps += 1;
    // ⑤ 两次判定不一致的答案个数（单列，不混进答对/答错）。
    g.judgeDisagreements += r.judgeDisagreements ?? 0;
    // ① 共用折叠/单变量被破坏的 rep 数（哪条机制在漏，看 `invalidReasons`）。
    if (r.sharedFold && (r.sharedFold.historyBlockIdentical !== true || r.sharedFold.onlyDiffIsTools !== true || (r.sharedFold.replayNewFoldCalls ?? 0) > 0)) {
      g.sharedFoldViolations += 1;
    }
    if (r.validity === "VALID") g.valid += 1;
    else if (r.validity === "INVALID") {
      const reason = r.validityReason ?? "unspecified";
      g.invalid += 1;
      g.invalidReasons[reason] = (g.invalidReasons[reason] ?? 0) + 1;
      if (reason === "no_fold_occurred") g.invalidNoFold += 1;
    } else g.undecidable += 1;
    // ①② 强制作答 / 撞上限后仍未作答（单列），以及 recall 调用次数分布（0/1/2/3/4/5+）。
    if (r.noAnswerAfterCap === true) g.noAnswerAfterCap += 1;
    if (r.forcedAnswer?.realRecall === true || r.forcedAnswer?.real === true || r.forcedAnswer?.handoffRecall === true) g.forcedAnswer += 1;
    {
      const calls = [r.modes?.realRecall?.recallCalls, r.modes?.handoffRecall?.recallCalls];
      for (const c of calls) {
        if (typeof c !== "number" || !Number.isFinite(c)) continue;
        const bucket = c >= 5 ? "5+" : String(Math.max(0, Math.trunc(c)));
        if (bucket in g.recallCallDistribution) g.recallCallDistribution[bucket] += 1;
      }
    }
    // ④ 报表计数（复审点 4）：`realCorrect`/`realRecallCorrect` 只累加 **VALID 行**（与分母
    // `g.valid` 同口径）；非 VALID 行里的“答对”另列，不再混进分子造成比率失真。
    if (r.validity === "VALID") {
      if (r.realCorrect === true) g.realCorrect += 1;
      if (r.realRecallCorrect === true) g.realRecallCorrect += 1;
    } else {
      if (r.realCorrect === true) g.realCorrectNonValid += 1;
      if (r.realRecallCorrect === true) g.realRecallCorrectNonValid += 1;
    }
    g.realRecallCalls += r.recall.realRecallCalls + (r.recall.handoffRecallCalls ?? 0);
    g.retries += (r.retries?.full ?? 0) + (r.retries?.real ?? 0) + (r.retries?.realRecall ?? 0)
      + (r.retries?.empty ?? 0) + (r.retries?.noise ?? 0);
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
      // ② UNDECIDABLE / ① 强制作答 / recall 调用次数分布——按组单列，**不进** `correct`（不算答错）。
      const b = byGroup[grp][r.scenario] ??= {
        valid: 0, correct: 0, undecidable: 0, noAnswerAfterCap: 0, forcedAnswer: 0, notApplicable: 0,
        recallCallDistribution: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, "5+": 0 },
      };
      // ★（复审③）分母只算「这组真正跑过的格」。组结果为 `null`（N/A，例如 S4 的消融）⇒ 分子分母都不加，
      //    单列 `notApplicable`——这样 `answerRateByGroup` 与分析脚本 `cell()`（本就跳过 null）同一个分母。
      if (r.validity === "VALID") {
        const c = r.groupCorrect?.[grp];
        if (c === null || c === undefined) b.notApplicable += 1;
        else { b.valid += 1; if (c === true) b.correct += 1; }
      } else if (r.validity === "UNDECIDABLE") b.undecidable += 1;
      const me = r.modes?.[grp] ?? null;
      if (me?.forcedAnswer === true) b.forcedAnswer += 1;
      if (me?.noAnswerAfterCap === true) b.noAnswerAfterCap += 1;
      if (typeof me?.recallCalls === "number" && Number.isFinite(me.recallCalls)) {
        const bucket = me.recallCalls >= 5 ? "5+" : String(Math.max(0, Math.trunc(me.recallCalls)));
        if (bucket in b.recallCallDistribution) b.recallCallDistribution[bucket] += 1;
      }
    }
  }
  const answerRateByGroup = Object.fromEntries(GROUP_ORDER.map((grp) => [grp,
    Object.fromEntries(Object.entries(byGroup[grp]).map(([id, b]) => [id, `${b.correct}/${b.valid}`]))]));
  // ③（复审）每组每场景的 N/A（未跑该格，例如 S4 的消融）单列，与 `answerRateByGroup` 同形状。
  const notApplicableByGroup = Object.fromEntries(GROUP_ORDER.map((grp) => [grp,
    Object.fromEntries(Object.entries(byGroup[grp]).map(([id, b]) => [id, b.notApplicable ?? 0]))]));

  // ③ 每组 recall 调用次数分布（0/1/2/3/4/5+）+ ① `forcedAnswer` / ② `noAnswerAfterCap` 按组单列。
  const RECALL_BUCKETS = ["0", "1", "2", "3", "4", "5+"];
  const mergeDist = (grp) => {
    const merged = Object.fromEntries(RECALL_BUCKETS.map((k) => [k, 0]));
    let noAnswerAfterCap = 0; let forcedAnswer = 0; let undecidable = 0; let samples = 0;
    for (const b of Object.values(byGroup[grp] ?? {})) {
      for (const k of RECALL_BUCKETS) merged[k] += b.recallCallDistribution[k] ?? 0;
      samples += RECALL_BUCKETS.reduce((x, k) => x + (b.recallCallDistribution[k] ?? 0), 0);
      noAnswerAfterCap += b.noAnswerAfterCap; forcedAnswer += b.forcedAnswer; undecidable += b.undecidable;
    }
    return {
      buckets: RECALL_BUCKETS.map((k) => `${k}:${merged[k]}`).join(" "),
      distribution: merged, samples, noAnswerAfterCap, forcedAnswer, undecidable,
    };
  };
  const recallCallDistributionByGroup = Object.fromEntries(GROUP_ORDER.map((grp) => [grp, mergeDist(grp)]));

  const summary = {
    byScenario,
    byGroup,
    groupResults,
    // 答对率（只算 VALID 的 rep）。`answerRate` = real 列（保留旧字段名）。核心对照看 real vs realRecall 两列。
    answerRate: answerRateByGroup.real,
    answerRateByGroup,
    // ③ N/A（未跑格）按组单列：分母 `answerRateByGroup` 已排除这些格，与 `cell()` 同口径。
    notApplicableByGroup,
    // ①②③ 单变量对照旁的「工具健不健康」计数：强制作答 / 撞上限后未答 / recall 次数分布。
    recallCallDistributionByGroup,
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
    console.log(` ${r.validity}${r.validityReason ? `/${r.validityReason}` : ""}｜real(摘要独扛)=${r.realCorrect}｜realRecall(产品配置)=${r.realRecallCorrect}（recall 调 ${r.recall.realRecallCalls}${r.recall.handoffRecallCalls !== null ? `+handoff ${r.recall.handoffRecallCalls}` : ""} 次）`
      // ①② 「撞上限」与「强制作答后仍未作答」必须和「答错」分家（以前的假失败就碎在这两格）。
      + `｜forcedAnswer=${r.forcedAnswer?.realRecall ? "是" : "否"} noAnswerAfterCap=${r.noAnswerAfterCap ? "是" : "否"} term=${r.modes?.realRecall?.termination ?? "-"}`
      + `｜生效预算 ${r.fold.budgetTokens}｜折 ${r.fold.foldCount} 次/折 ${r.fold.foldedRounds} 轮`
      + `｜token ↑${r.tokens.input} ↓${r.tokens.output}（${r.tokens.calls} 次调用）`);
    if (r.scenario4) {
      console.log(`   [S4] ④ 拆轮真发生=${r.scenario4.splitHappened}（partialRound=${JSON.stringify(r.scenario4.partialRoundLanded)}、tokensSaved=${r.scenario4.tokensSaved}）`
        + ` ∧ 尾部哨兵仍在上下文=${r.scenario4.tailSentinelInWindow} ⇒ 两条同时成立=${r.scenario4.validBecauseBoth}`);
    }
    // ① 两组单变量的**运行时**证据（不只看矩阵：拿两组自己记下的 `requestConfig` 逐项对）。
    const rcA = r.groupConfigs.real; const rcB = r.groupConfigs.realRecall;
    console.log(`   [单变量] real maxTokens=${rcA?.maxTokens} system=${rcA?.systemBytes}B/${rcA?.systemFingerprint} toolContext=${JSON.stringify(rcA?.toolContext)} tools=${rcA?.tools} folding.task=${rcA?.foldingTask} foldSource=${rcA?.foldSource}`);
    console.log(`   [单变量] recall maxTokens=${rcB?.maxTokens} system=${rcB?.systemBytes}B/${rcB?.systemFingerprint} toolContext=${JSON.stringify(rcB?.toolContext)} tools=${rcB?.tools} folding.task=${rcB?.foldingTask} foldSource=${rcB?.foldSource}`
      + `｜只差 tools=${rcA?.maxTokens === rcB?.maxTokens && rcA?.systemFingerprint === rcB?.systemFingerprint && JSON.stringify(rcA?.toolContext) === JSON.stringify(rcB?.toolContext) && rcA?.foldingTask === rcB?.foldingTask && rcA?.toolsCount === 0 && rcB?.toolsCount === 2}`);
    // ★ 冻结 payload + 本地小循环：必须打印冻结概览与「两组首体除 tools 外 JSON 逐字相等」。
    console.log(`   [冻结payload] 消息条数=${r.sharedFold.frozenMessageCount} 字节=${r.sharedFold.frozenBytes}`
      + ` 含恢复告示=${r.sharedFold.frozenHasResumeNote}（应 true） 含历史层=${r.sharedFold.frozenHasHistoryBlock}`
      + `｜两组首体(除tools)JSON逐字相等=${r.sharedFold.requestBodyIdenticalIgnoringTools}`);
    console.log(`   [共用折叠] 快照 sha（排除恢复告示）real=${r.sharedFold.snapshotShaReal}`
      + ` recall=${r.sharedFold.snapshotShaRecall} 相等=${r.sharedFold.snapshotIdentical}`
      + `｜首体窗口消息数 real/recall=${r.sharedFold.windowMessagesReal}/${r.sharedFold.windowMessagesRecall}`
      + ` 剔恢复告示=${r.sharedFold.resumeNotesStripped} 新调摘要器=${r.sharedFold.replayNewFoldCalls}`
      + ` 历史层字节 real/recall=${r.sharedFold.historyBlockBytesReal}/${r.sharedFold.historyBlockBytesRecall}`
      + ` 历史层逐字相同=${r.sharedFold.historyBlockIdentical}`
      + `｜首体窗口逐字相同=${r.sharedFold.windowIdenticalIgnoringResumeNote}`);
    // ③ 消融：证明发的就是 `real` 的原窗口（消息条数相同、只换历史层）。
    if (r.modes.empty || r.modes.noise) {
      console.log(`   [消融] empty: maxTokens=${r.groupConfigs.empty?.maxTokens} 窗口消息数=${r.groupConfigs.empty?.windowMessages}`
        + ` 历史层字节=${r.modes.empty?.summaryBytes} 调用错=${r.modes.empty?.error ? "是" : "否"}`
        + `｜noise: maxTokens=${r.groupConfigs.noise?.maxTokens} 窗口消息数=${r.groupConfigs.noise?.windowMessages}`
        + ` 历史层字节=${r.modes.noise?.summaryBytes} 调用错=${r.modes.noise?.error ? "是" : "否"}`);
    }
    // ② 分母对称：逐组报有效性（null = 这组没拖分母）。
    const gi = Object.entries(r.groupInvalid).map(([k, v]) => `${k}=${v ?? "ok"}`).join(" ");
    console.log(`   [有效性] ${gi}${r.invalidGroups.length > 0 ? `｜命中 ${r.invalidGroups.length} 条` : ""}`
      + `｜⑤ 裁判不一致=${r.judgeDisagreements} 不可解析=${r.judgeUnparseable}`);
    console.log(`   full=${r.modes.full.correct}（票 ${JSON.stringify(r.modes.full.votes)}）｜empty=${r.modes.empty ? r.modes.empty.correct : "n/a"}｜noise=${r.modes.noise ? r.modes.noise.correct : "n/a"}｜real=${r.modes.real.correct}（票 ${JSON.stringify(r.modes.real.votes)}）｜realRecall=${r.modes.realRecall.correct}（票 ${JSON.stringify(r.modes.realRecall.votes)}）`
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
    + `｜token ↑${g.input} ↓${g.output}｜调用 ${g.calls}｜重试 ${g.retries}`
    + `｜⑤ 裁判两次不一致 ${g.judgeDisagreements} 个答案｜① 共用折叠破坏 ${g.sharedFoldViolations} rep`);
  console.log(`     real(摘要独扛) ${g.realCorrect}/${g.valid}  vs  realRecall(带recall) ${g.realRecallCorrect}/${g.valid}（Δ${delta >= 0 ? "+" : ""}${delta}，分子分母同为 VALID=${g.valid}）`
    + `｜非VALID行里答对 real/realRecall=${g.realCorrectNonValid}/${g.realRecallCorrectNonValid}（不计入上面比率）`
    + `｜recall 调用 ${g.realRecallCalls}`);
  // ①②③ 这个场景的强制作答 / 撞上限后仍未作答 / recall 调用次数分布。
  console.log(`     ① 强制作答 ${g.forcedAnswer} rep｜② 撞上限后仍未作答 ${g.noAnswerAfterCap} rep（记 UNDECIDABLE、**不算答错**）｜③ recall 次数分布 ${Object.entries(g.recallCallDistribution).map(([k, v]) => `${k}:${v}`).join(" ")}`);
}
  // ★（复审③）每组分母只算真正跑过的格，N/A 单列；同一格分母与分析脚本 `cell()` 逐字一致。
  const GORDER = ["full", "empty", "noise", "real", "realRecall"];
  console.log("\n【每组 correct/valid（分母=真正跑过的 VALID 格）+ N/A 单列】");
  for (const grp of GORDER) {
    const cells = Object.entries(summary.byGroup[grp] ?? {}).map(([id, b]) => {
      const na = b.notApplicable ?? 0;
      return `S${id}:${b.correct}/${b.valid}${na ? `(N/A ${na})` : ""}`;
    }).join("  ");
    const tot = Object.values(summary.byGroup[grp] ?? {}).reduce((a, b) => ({ c: a.c + b.correct, v: a.v + b.valid, na: a.na + (b.notApplicable ?? 0) }), { c: 0, v: 0, na: 0 });
    console.log(`  ${grp.padEnd(11)} ${cells}｜合计 ${tot.c}/${tot.v}${tot.na ? `（N/A ${tot.na}）` : ""}`);
  }
console.log(`\n总量：model=${totals.model} ↑${totals.input} ↓${totals.output} 调用 ${totals.calls}`);
// ③ 每组的 recall 调用次数分布（0/1/2/3/4/5+）+ ①② 单列计数。
for (const [grp, d] of Object.entries(summary.recallCallDistributionByGroup ?? {})) {
  if (d.samples === 0 && d.forcedAnswer === 0 && d.noAnswerAfterCap === 0) continue;
  console.log(`recall 调用次数分布[${grp}] ${d.buckets}｜样本 ${d.samples}｜① forcedAnswer=${d.forcedAnswer}｜② noAnswerAfterCap=${d.noAnswerAfterCap}｜UNDECIDABLE=${d.undecidable}`);
}

// 收尾再写一次（把 `incremental` 标为 false；中途已被杀则文件留在最后一份增量现场，行数据不丢）。
writeResults("final");
console.log(`结果 JSON：${outPath}（共 ${results.length} 行）`);

// 清理 fixture 目录里的生成物（保留 results JSON）。
if (process.env.FOLD_E2E_KEEP_FIXTURES !== "1") {
  try { rmSync(FIXTURE_DIR, { recursive: true, force: true }); } catch { /* 忽略 */ }
}
