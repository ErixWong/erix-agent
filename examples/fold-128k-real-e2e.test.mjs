// @ts-check
// 128k 上下文窗口真机折叠 e2e：**fold-llm 正常折（场景 A）+ `splitRoundForBudget` 拆轮（场景 B）**。
//
// 用法（闸门与其余真机脚本同一口径，缺省 skip + 分类原因 + exit 0）：
//   ERIX_E2E_MODEL=1 node --test examples/fold-128k-real-e2e.test.mjs
//
// ---------------------------------------------------------------------------
// 为什么是 **128k 窗口**
//
// 折叠在「小窗口（如 `examples/fold-default-real-e2e.mjs` 的 5 000 预算）+ 短历史」下只能看见
// 「策略折了一折」这一种形态，看不见真实部署里最常见的那条路：**窗口很大，历史要长到十几万
// token 才超预算**。上一轮合并的 7 个 PR（#1174 历史层四层梯度渲染、#1176/#1178 拆轮摘要剥元信息 +
// `source=llm` + 白板进 `compactionStats`、#1177 多行描述解析、#1146 工具面外提、#1180 ESM 环、
// #1179/#1150 delegation 隔离）改的正是这条路径上的渲染与落账形状。所以本文件把窗口钉在
// 128k（`contextWindowTokens: 131072`、`maxOutputTokens: 8192`），把历史造到「预算是十万量级」
// 才够得着的规模。这一档也是**真机实测过**的规模：预置历史 ~116k / ~188k 两条，走真模型端点
// 两分钟量级跑完（不是靠脚本化夹具，坏行为只有真模型给得出：摘要不守格式 / 超输出预算 / 空返回）。
//
// ---------------------------------------------------------------------------
// 为什么不钉 `budgetTokens`（走引擎 `computeBudget` 派生）
//
// 预算是**引擎从窗口算出来的**（`src/compact/budget.js#computeBudget`：
// `窗口 − 输出上限 − max(2000, 10% 窗口) − 工具面`）。本文件**不写** `folding.context.budgetTokens`
// ——那会把「窗口 ⇒ 预算」这条派生链整个绕过，于是「宿主只给了窗口，引擎自己算出来的预算还在不在
// 合理量级」就没人测了。口径写成断言：`computeBudget` 的派生值必须与脚本自算同式（离线不变量
// 第 ② 条），历史构造器必须超过这个派生值（同条第 ③ 条，防「没折也算过」）。
//
// ---------------------------------------------------------------------------
// 两个场景各自触发哪条路径
//
//   · 场景 A（fold-llm 正常折）：历史 ~116k > 预算 ≈109.8k，最近几轮很小 ⇒ 策略折一折就把总量
//     压回预算之内，`splitRoundForBudget` **不**触发。钉的是 #1174 的历史层四层渲染（主请求含
//     `【历史层·v1】` 与 `第 a–b 轮 · <title>：<description>` 的详细日志行、`白板` 恰好渲染一次）
//     与 #1176/#1177 的元信息剥离（折叠后消息里行首 `标题：`/`描述：`/`白板：` 残留 0 条、
//     `compactionStats[].foldSummary` 带白板三态）。
//   · 场景 B（拆轮）：历史 = 12 段普通文档 + 末尾**一条超大的 `user` 文本消息**（约 120 000 字符，
//     单条就 > 预算），总历史 ~181k。`fold-llm` 按 `keepRatio`（默认 0.5）算保留窗口，末尾那一轮
//     单独就超 keep 预算 ⇒ 只保留它 ⇒ 引擎落进 `splitRoundForBudget` 的**单事务码点切**分支
//     （issue 261201-07）：切掉那条消息的前半、尾部留在上下文里，并把那一轮记成
//     `foldedFacts.partialRound`（#1176/#1178 修的正是这一支的 `text` 剥元信息 / `source=llm` /
//     白板三态并进 `compactionStats`）。这一支把预算吃满 ⇒ 历史层块可能插不进去，引擎走 §3.5
//     降级并报 `{ channel: "history_render", reason: "degrade_still_over_budget" }`。
//
// 断言各自防什么（每条都带中文说明，红了能看出是哪条判据）：
//   ① 终局 `end_turn` —— 折叠没把 run 拖死（失败路见 `examples/fold-default-real-e2e.mjs`）。
//   ② 摘要器请求 ≥ 1 —— 按 `SUMMARIZER_PROMPT_GUIDE` 首行认那一发，不按 `tools` 空不空猜。
//   ③ 至少一次折叠（`onAfterFold` 快照非空）—— 防「预置历史没超预算所以什么都没发生」也算过。
//   ④ 主请求含 `【历史层·v1】` 且含 `第 a–b 轮 · <title>：<description>` 详细日志行（#1174；场景 A 收）。
//   ⑤ 主请求里 `白板` 恰好出现 1 次（#1174：白板只渲染一次，不许被详细日志/正文再抄一遍；场景 A 收）。
//   ⑥ 折叠后消息里行首 `标题：`/`描述：`/`白板：` 残留 0 条（#1176a / #1177）。
//   ⑦ `compactionStats[].foldSummary` 带白板三态之一（`board` / `boardMissing` / `boardRejected`，#1176b）。
//   ⑧ `onFoldSummary` 载荷 `source === "llm"` 且 `origin === "semantic"`（#1178：拆轮那发也记 llm）。
//   ⑨ 场景 B 额外：`onFoldSummary` 载荷带整型的 `partialRound`（**拆轮的直接证据**：只有单事务码点切
//      那一支写这个键，普通折叠 / 多事务分支都不写）—— 评审 #1191：旧版钉的「摘要器 ≥ 2 + tokensAfter
//      小于「最近几段」的下界」不是拆轮专属（默认 keepRatio 0.5 的普通折叠也能满足，已整条删除）；
//      另外要么历史层块在场、要么 `onObserverError` 报了 `degrade_still_over_budget`（§3.5 降级）。
//
// 隔离：**不给 store**（`runToolLoop` 不落盘，`runToolLoop` 一个字节也不写），只读 `~/.erix` 配置；
// 模型名从 `slots.default` 解析（`ERIX_E2E_CONFIG` 可覆盖），源码零硬编码。
// 零依赖红线：只用 `node:` 内置 + 仓内相对路径；纯 ESM。

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { computeBudget, createOpenAIProvider, runToolLoop } from "../src/index.js";
import { SUMMARIZER_PROMPT_GUIDE } from "../src/compact/fold-llm.js";
import { estimateMessageTokens } from "../src/tokens.js";
import {
  assertGateNotRetired,
  formatSkip,
  GAP_CODES,
  printableEndpoint,
  REAL_GATE_ENV,
  resolveRealUpstream,
} from "./e2e-real-gate.mjs";

/**
 * 摘要器提示词指南的**首行**：包装 provider 靠它把「摘要器那一发」与「主循环那一发」分开。
 * 从 `src/compact/fold-llm.js` 导入（**不抄字面量**）：指南改一个字，这里的分类跟着改，不会静默失效。
 */
const GUIDE_FIRST_LINE = SUMMARIZER_PROMPT_GUIDE.split("\n")[0];

// ---------------------------------------------------------------------------
// 窗口与预算（**不钉 `budgetTokens`**：预算由引擎 `computeBudget` 从窗口派生）
// ---------------------------------------------------------------------------

/** 128k 上下文窗口（真机部署档）。 */
const CONTEXT_WINDOW_TOKENS = 131_072;
/** 输出上限（与 `contextWindowTokens` 一起喂 provider 元数据，预算由它派生）。 */
const MAX_OUTPUT_TOKENS = 8_192;

/**
 * 脚本自算的预算：与 `src/compact/budget.js#computeBudget` **同式**（不含工具面扣项）。
 * 离线不变量第 ② 条拿它跟 `computeBudget` 的派生值对账 —— 两处不一致就红（说明公式漂了）。
 */
const SELF_COMPUTED_BUDGET = CONTEXT_WINDOW_TOKENS - MAX_OUTPUT_TOKENS
  - Math.max(2_000, Math.ceil(CONTEXT_WINDOW_TOKENS * 0.1));

/** 引擎派生预算（工具面扣项为 0 的那一档；引擎真跑时还会再扣工具定义 token）。 */
const BUDGET = computeBudget({
  contextWindowTokens: CONTEXT_WINDOW_TOKENS,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
});

/** 历史构造器必须**明显**超预算才折（1.02 倍余量：贴着线会被 normalize 后的估算差吃掉）。 */
const HISTORY_OVER_BUDGET_RATIO = 1.02;

/** 场景 A：历史 ~116k > 预算 ≈109.8k，最近 3 轮很小 ⇒ 策略折一折就够（`splitRoundForBudget` 不触发）。 */
const SCENARIO_A = Object.freeze({ oldSegments: 22, recentSegments: 3, oldChars: 4_200, recentChars: 400 });
/**
 * 场景 B（**单事务码点切**那一支）：12 段普通文档（每段 3 000 字符）+ 末尾**一条超大的 user 文本消息**
 * （约 120 000 字符 ≈ 126k token，**这一条本身就 > 派生预算**）。
 *
 * 为什么必须长成这样（评审 #1191 阻断项）：`fold-llm` 的保留窗口按 `keepRatio`（默认 0.5）算，最新
 * 一轮单独就超 keep 预算 ⇒ 只保留它这一轮；于是 `splitRoundForBudget` 拿到的保留区是「1 条消息 =
 * 1 个事务」，走 `transactions.length === 1 && tx.length === 1` 的**码点切**分支。旧形状
 * （最近 2 轮各 62k 字符）用「摘要器 ≥2 次 + tokensAfter 低于某下界」判拆轮并不成立——那两条在
 * 默认 50% 保留比例的普通折叠下也成立（`keepWindowFloor` 按最近几段算，不是策略必须保留的窗口）。
 */
const SCENARIO_B = Object.freeze({
  oldSegments: 12,
  recentSegments: 0,
  oldChars: 3_000,
  recentChars: 0,
  finalHugeUserChars: 120_000,
});

/** 真模型只需要跑 1 轮收尾；6 是「模型非要调两次工具」的余量，不是让它跑长跑。 */
const MAX_ROUNDS = 6;

// 长任务默认会开 judge（>=16 轮）；本文件只要折叠，把反思整条关掉：**只**走显式
// `config.run.reflection: false`（评审 nit 1：不再写 `process.env.ERIX_NO_REFLECTION`，那是往
// 共享的测试进程里塞状态，跑完不还原就污染同进程的其它用例）。

// ---------------------------------------------------------------------------
// 工具面与预置历史
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "getDoc",
    description: "取回第 id 份文档的正文（一次一份）",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "文档编号，形如 doc-7" } },
      required: ["id"],
    },
  },
  {
    name: "listDocs",
    description: "列出当前任务已经取回的文档编号与大小",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];

const THEMES = ["上下文折叠", "发布清单", "账本写入", "工具结果", "摘要器", "预算", "跨版本", "宿主契约", "文档审计", "真机验证"];
const VARIANTS = ["一个可复现的失败", "一条必须保留的约束", "一次代价很高的试错", "一个被误读的数字"];

/**
 * 第 index 份文档正文（长度按 chars 控制，内容随 index 变 ⇒ 锚点/摘要都不可能靠模板猜出来）。
 * @param {number} index 1..
 * @param {number} chars 目标字符数
 * @param {string} marker 该段的唯一标记（长在路径里：`notes/<marker>.md`）
 * @returns {string}
 */
function paragraphOf(index, chars, marker) {
  const [topic, concern] = [THEMES[index % THEMES.length], THEMES[(index + 3) % THEMES.length]];
  const parts = [];
  let n = 0;
  while (parts.join("").length < chars) {
    n += 1;
    parts.push(`第 ${index} 份第 ${n} 句只谈${topic}与${concern}：${VARIANTS[(index + n) % VARIANTS.length]}`
      + `在第 ${n} 次检查里出现，编号 ${index}${String.fromCharCode(65 + (index % 26))}${n} 的观测要求先取回原文再动手，`
      + `不能凭猜测补齐，否则后面的段落会对不上；这一段的草稿来源 notes/${marker}.md。`);
  }
  return `第 ${index} 份文档（草稿来源 notes/${marker}.md）：${parts.join("")}`;
}

/**
 * 历史 assistant 消息里的思考块。真模型（thinking 模式，如 `deepseek-flash`）要求历史 assistant
 * 回传 `reasoning_content`（canonical 形态就是 content 里的 `{ type: "reasoning", text }` 块，
 * 见 `src/messages/canonical.js`）—— 少了这一块真机直接 `invalid_request`。
 */
const REASONING = "（历史轮次的思考记录）先读文档，再确认要点，不要跳步。";

/**
 * 造历史：`oldSegments + recentSegments` 份文档，每段 = 工具轮（assistant `reasoning`+`text`+`tool_use`
 * + user `tool_result`）+ 文本轮（assistant `reasoning`+`text`）。前 oldSegments 段用 oldChars 字符，
 * 最后 recentSegments 段用 recentChars 字符。
 *
 * `finalHugeUserChars > 0` 时再在**末尾**追加一条超大的 `user` 文本消息（场景 B 的构造前提：
 * 「单轮本身超预算」⇒ 保留区只剩一条消息 ⇒ `splitRoundForBudget` 走码点切那一支）。
 *
 * @param {{ oldSegments: number, recentSegments: number, oldChars: number, recentChars: number,
 *           finalHugeUserChars?: number }} spec
 * @returns {{ messages: object[], markers: string[] }}
 */
function buildHistory({ oldSegments, recentSegments, oldChars, recentChars, finalHugeUserChars = 0 }) {
  const markers = [];
  const total = oldSegments + recentSegments;
  const messages = [{
    role: "user",
    content: [{
      type: "text",
      text: `逐份读文档：第 i 步调用 getDoc(i) 取第 i 份原文，读完后用一行「已读 i|<要点>」确认，`
        + `从 1 到 ${total} 依次做完，最后一行写 DONE。`
        + `（历史里 1–${total} 份已经读完；本轮不要再调用任何工具，只用一行输出 ALL-DONE。）`,
    }],
  }];
  for (let i = 1; i <= total; i += 1) {
    const marker = `DOC-${i}-${randomBytes(3).toString("hex")}`;
    markers.push(marker);
    const chars = i <= oldSegments ? oldChars : recentChars;
    messages.push({
      role: "assistant",
      content: [
        { type: "reasoning", text: REASONING },
        { type: "text", text: `取第 ${i} 份文档。` },
        { type: "tool_use", id: `hist-${i}`, name: "getDoc", input: { id: `doc-${i}` } },
      ],
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `hist-${i}`, content: paragraphOf(i, chars, marker) }],
    });
    messages.push({
      role: "assistant",
      content: [
        { type: "reasoning", text: REASONING },
        { type: "text", text: `已读 ${i}|第 ${i} 份要点：${THEMES[i % THEMES.length]}（${marker}）` },
      ],
    });
  }
  if (finalHugeUserChars > 0) {
    const hugeMarker = `HUGE-${randomBytes(3).toString("hex")}`;
    markers.push(hugeMarker);
    messages.push({
      role: "user",
      content: [{ type: "text", text: paragraphOf(total + 1, finalHugeUserChars, hugeMarker) }],
    });
  }
  return { messages, markers };
}

// ---------------------------------------------------------------------------
// 判据用的纯函数（离线不变量那一条直接钉它们，防止悄悄退化成「永远为真」）
// ---------------------------------------------------------------------------

/** 摘要器那一发的分类器：指南首行在场 ⇒ 摘要器；不在场 ⇒ 主循环请求。 */
const isSummarizerRequest = (request) => JSON.stringify(request?.messages ?? []).includes(GUIDE_FIRST_LINE);

/** 一条消息的纯文本（`reasoning`/`tool_use` 块不算正文）。 */
function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text").map((block) => String(block.text ?? "")).join("\n");
}

/** 折叠产物里不许残留的行首元信息（#1176a / #1177：半角/全角冒号都算）。 */
const META_RESIDUE_LINE = /^(标题|描述|白板)[：:]/u;

/** 历史层的**详细日志行**形态（`src/compact/history-render.js#detailedLine`：`第 a–b 轮 · <title>：<desc>`）。 */
// 评审 nit 2：标题与描述两段都用 `\S.*`（改名 `.+`）——整段纯空白不再算「在场」。
const DETAILED_LOG_LINE = /^第 \d+–\d+ 轮 · \S.*：\S.*$/mu;

/** 非空白字符串（`null` / `false` / `""` 都不算——评审 nit 2：旧版 `!== undefined` 把它们全收了）。 */
const isNonEmptyString = (value) => typeof value === "string" && value.trim() !== "";

/**
 * `compactionStats[].foldSummary` 的白板三态（#1176b）：三者必有其一在场。
 *
 * 口径逐键钉类型（`src/compact/pipeline.js:288` 同一把尺子）：`board` 是字符串（**允许空串** =
 * 显式清空白板）、`boardRejected` / `boardMissing` 是非空白字符串；`false` / `null` 一律不认。
 */
const hasBoardTriState = (foldSummary) => foldSummary !== undefined
  && (typeof foldSummary.board === "string"
    || isNonEmptyString(foldSummary.boardRejected)
    || isNonEmptyString(foldSummary.boardMissing));

// ---------------------------------------------------------------------------
// 闸门（口径与 `examples/delegate-real-e2e.test.mjs` 逐字同源）
// ---------------------------------------------------------------------------

/**
 * @param {import("node:test").TestContext} t
 * @returns {Promise<Record<string, any> | undefined>} 闸门开着返回 gate，缺省形态返回 undefined（已 skip）
 */
async function gateOrSkip(t) {
  const gate = await resolveRealUpstream({ probeTimeoutMs: 8_000 });
  if (!gate.ok) {
    // 旧名 `ERIX_E2E_REAL` 已退役 ⇒ 必须红，不许落到下面那条无条件 skip（#817）。
    assertGateNotRetired(gate);
    if (gate.code === GAP_CODES.GATE_MISSING) {
      t.skip(`真模型端点门禁默认关闭：${formatSkip(gate)}（跑法：${REAL_GATE_ENV}=1 node --test examples/fold-128k-real-e2e.test.mjs）`);
      return undefined;
    }
    // 闸门开着但真模型端点不可用：**红**。「没跑成」不是「通过」。
    assert.fail(`闸门开着（${REAL_GATE_ENV}=1）但真模型端点不可用 ⇒ 本用例没跑成，不许报绿：${formatSkip(gate)}`);
  }
  return gate;
}

// ---------------------------------------------------------------------------
// 跑一个场景（真模型端点；provider 包一层计数，折叠钩子留快照）
// ---------------------------------------------------------------------------

/**
 * **宿主侧显式给整折死线**（issue #1283 的真机现象记录，不是放宽断言）。
 *
 * 现象（`/tmp/e2e-real-261230.log` 与 `/tmp/e2e-real-261230b.log` 两轮同形状）：
 *   · 场景 A（116k 历史→4 块）：`剩 44460ms，还剩 3 块，按已观测平均单发 15540ms 需要 46620ms`；
 *     重跑一次仍是同一算式（`剩 44616ms / 3 块 / 均 15384ms 需 46152ms`）；
 *   · 场景 B（184k→3 块）上一轮绿、本轮也红（`剩 28593ms / 2 块 / 均 16407ms 需 32814ms`）。
 *
 * 真因（不是抖动）：没配 `summarizerBudgetMs` 时，引擎把整折死线派生成
 * `max(30s, 块数 × 15s)`（`src/compact/fold-llm.js` 的 `DEFAULT_SUMMARIZER_CALL_ALLOWANCE_MS`，
 * #1138 当时按「实测单发 10–12s，15s 留余量」定的）。fail-fast 的判据是「剩余额 < 剩余块数 ×
 * 已观测均速」；单发时长近似相等时它等价于「均速 > 15s」——而 `qwen3.8-flash-next` 在这个 128k
 * 窗口的摘要请求上实测单发 **15.4–16.4s**，稳定高于那个预留 ⇒ 只要需要 ≥2 块就必红。
 * 两轮都红、B 从绿转红、数字只在 ±1s 里飘 ⇒ 系统性延迟-预算错配，不是偶发抖动。
 *
 * 处置口径：引擎注释自己给的出路是「宿主据此抬预算而不是重跑同一配置」（`rollingFailFastTimeout`），
 * 所以抬的是**本夹具作为宿主的那份配置**（`folding.context.summarizerBudgetMs`），**不动**引擎默认、
 * **不动**任何断言：本文件钉的是折叠后的四层渲染 / 白板恰一次 / 元信息零残留 / `source=llm` /
 * `partialRound` 形状，不是这台端点的绝对速度。120s = 实测最坏单发 16.4s × 4 块（≈ 66s）
 * 再留一倍余量（含超窗自愈重试与主循环那一发）。
 */
const REAL_FOLD_SUMMARIZER_BUDGET_MS = 120_000;

/**
 * @param {string} label
 * @param {{ oldSegments: number, recentSegments: number, oldChars: number, recentChars: number,
 *           finalHugeUserChars?: number }} spec
 * @param {Record<string, any>} gate `resolveRealUpstream` 的成功结果
 */
async function runScenario(label, spec, gate) {
  const { messages: history } = buildHistory(spec);
  const historyTokens = estimateMessageTokens(history);
  assert.ok(historyTokens > BUDGET * HISTORY_OVER_BUDGET_RATIO,
    `${label}: 预置历史只有 ${historyTokens} token，没超过派生预算 ${BUDGET} 的 ${HISTORY_OVER_BUDGET_RATIO} 倍`
    + " ⇒ 构造不成立（引擎侧 normalize 后可能算不超，折叠不会发生 ⇒「没折也算过」）");
  console.log(`[128k] ${label} 预置历史=${historyTokens} token（派生预算=${BUDGET}，窗口=${CONTEXT_WINDOW_TOKENS}）`
    + `｜整折死线=${REAL_FOLD_SUMMARIZER_BUDGET_MS}ms（#1283：实测单发 15.4–16.4s > 引擎缺省 15s/块预留）`);

  // 模型名/端点/凭据全部来自配置（`slots.default`），零硬编码；窗口与输出上限是本文件的判据面。
  const inner = createOpenAIProvider({
    endpoint: gate.endpoint,
    apiKey: gate.apiKey,
    model: gate.slot.model,
    contextWindowTokens: CONTEXT_WINDOW_TOKENS,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  });
  /** @type {Array<{ isSum: boolean, messages: any[] }>} 请求留证（只留 messages，不留凭据）。 */
  const requests = [];
  const counts = { summarizer: 0, main: 0 };
  const provider = {
    ...inner,
    chat: async (request) => {
      const isSum = isSummarizerRequest(request);
      counts[isSum ? "summarizer" : "main"] += 1;
      requests.push({ isSum, messages: request.messages });
      return inner.chat(request);
    },
  };

  /** `onAfterFold` 快照（折叠后的消息流 + 被折区间）。 */
  const foldSnapshots = [];
  /** `onFoldSummary` 载荷（`foldedFacts`：source/origin/partialRound/…）。 */
  const foldSummaryPayloads = [];
  /** `onObserverError` 收到的错账户（拆轮把预算吃满 ⇒ 历史层块降级成 `degrade_still_over_budget`）。 */
  const observerErrors = [];

  const startedAt = Date.now();
  const result = await runToolLoop({
    provider,
    tools: TOOLS,
    executeTool: async ({ name, input }) => {
      if (name === "getDoc") return `（本轮不该取文档；历史已读完）${String(input?.id ?? "")}`;
      if (name === "listDocs") return `已读 ${spec.oldSegments + spec.recentSegments} 份`;
      return `unknown tool ${name}`;
    },
    config: {
      input: { messages: history, wrapup: false },
      run: { runId: `e2e-128k-${label}-${randomBytes(3).toString("hex")}`, maxRounds: MAX_ROUNDS, completion: false, reflection: false },
      // issue #1283：宿主侧抬整折死线（上面那个常量里记了实测与真因）；其余折叠旋钮一律不碰，
      // 预算仍由引擎按窗口派生（本文件不写 `budgetTokens` 这条纪律不变）。
      folding: { context: { summarizerBudgetMs: REAL_FOLD_SUMMARIZER_BUDGET_MS } },
    },
    capabilities: {
      hooks: {
        onAfterFold: ({ messages, foldedRoundRange }) => { foldSnapshots.push({ messages, foldedRoundRange }); },
      },
    },
    onFoldSummary: (payload) => { foldSummaryPayloads.push(payload); },
    onObserverError: (error, context) => {
      observerErrors.push({ message: String(error?.message ?? error), ...context });
    },
  });
  const elapsedMs = Date.now() - startedAt;

  const stats = Array.isArray(result.compactionStats) ? result.compactionStats : [];
  console.log(`[128k] ${label} 耗时=${(elapsedMs / 1000).toFixed(1)}s termination=${JSON.stringify(result.termination)}`
    + ` rounds=${result.rounds} ↑${result.usage?.input_tokens ?? "-"}/↓${result.usage?.output_tokens ?? "-"}`
    + ` 摘要器请求=${counts.summarizer} 主循环请求=${counts.main} 折叠快照=${foldSnapshots.length}`);
  console.log(`[128k] ${label} compactionStats=${JSON.stringify(stats.map((stat) => ({
    strategyName: stat.strategyName,
    foldedRounds: stat.foldedRounds,
    tokensBefore: stat.tokensBefore,
    tokensAfter: stat.tokensAfter,
  })))}`);

  const mainRequests = requests.filter((request) => !request.isSum);
  const lastMain = mainRequests.at(-1);
  const mainText = (lastMain?.messages ?? []).map(textOf).join("\n");
  const lastFold = foldSnapshots.at(-1);
  const foldText = lastFold ? lastFold.messages.map(textOf).join("\n") : "";
  const metaResidue = foldText.split("\n").map((line) => line.trim()).filter((line) => META_RESIDUE_LINE.test(line));

  // 评审 #1191：旧版这里算过一个 `keepWindowFloor`（「最近 recentSegments×3 条消息」的 token 量）
  // 当作拆轮判据的下界。那是错的：`fold-llm` 的保留窗口按 `keepRatio`（默认 0.5）算，不是
  // `keepRounds` 6 轮，也不是那个「floor」⇒ 普通折叠也能低于它。拆轮现在直接钉 `partialRound`。
  return {
    result,
    elapsedMs,
    counts,
    stats,
    foldSnapshots,
    foldSummaryPayloads,
    mainText,
    foldText,
    metaResidue,
    historyTokens,
    observerErrors,
  };
}

// ---------------------------------------------------------------------------
// 判据（两个场景共用；每条带中文说明，红了能看出是哪条判据）
// ---------------------------------------------------------------------------

/**
 * @param {string} label
 * @param {Awaited<ReturnType<typeof runScenario>>} run
 * @param {{ expectHistoryBlock?: boolean }} [options]
 *   `expectHistoryBlock: false` = 本场景的折叠会把预算吃满 ⇒ 历史层块可能根本插不进去（§3.5 降级）；
 *   此时 ④/⑤ 不收，改由调用方钉那份降级契约（`degrade_still_over_budget`）。
 */
function assertCommon(label, run, { expectHistoryBlock = true } = {}) {
  // ① 终局 end_turn（折叠没把 run 拖死）
  assert.equal(run.result.termination?.reason, "end_turn",
    `${label}: 终局不是 end_turn（实测 ${JSON.stringify(run.result.termination)}）`);

  // ② 摘要器请求 ≥ 1（按指南首行认，不按 tools 空不空猜）
  assert.ok(run.counts.summarizer >= 1,
    `${label}: 摘要器一次都没被调用（主循环请求=${run.counts.main}）⇒ 跑成了机械折叠或根本没折`);

  // ③ 至少一次折叠（onAfterFold 快照非空）—— 防「预置历史没超预算所以什么都没发生」也算过
  assert.ok(run.foldSnapshots.length >= 1,
    `${label}: 没发生任何折叠（历史=${run.historyTokens} token / 派生预算=${BUDGET}）⇒ 是产品没折，不是模型没跑`);

  // ④ 历史层四层渲染（#1174）：主请求含 `【历史层·v1】` 且含 `第 a–b 轮 · <title>：<description>` 详细日志行
  // ⑤ 白板恰好出现 1 次（#1174：白板只渲染一次，不许被详细日志/正文再抄一遍）
  //   —— 这两条都要求历史层块**真的插进了上下文**；块被 §3.5 降级掉的场景由调用方改钉降级契约。
  const boardMentions = (run.mainText.match(/白板/gu) ?? []).length;
  if (expectHistoryBlock) {
    assert.ok(run.mainText.includes("【历史层·v1】"),
      `${label}: 主请求里没有历史层块（【历史层·v1】）⇒ #1174 的渲染没进上下文`);
    assert.match(run.mainText, DETAILED_LOG_LINE,
      `${label}: 主请求里没有「第 a–b 轮 · <title>：<description>」开头的详细日志行 ⇒ #1174 的详细层没渲染`);
    assert.equal(boardMentions, 1,
      `${label}: 主请求里「白板」出现 ${boardMentions} 次（应恰好 1 次）⇒ 白板被重复渲染或整块丢了`);
  }

  // ⑥ 折叠后消息里行首 `标题：`/`描述：`/`白板：` 残留 0 条（#1176a / #1177 剥元信息）
  assert.deepEqual(run.metaResidue, [],
    `${label}: 折叠后消息里仍有元信息行残留：${JSON.stringify(run.metaResidue).slice(0, 300)}`);

  // ⑦ compactionStats[].foldSummary 带白板三态之一（#1176b）
  const foldSummaries = run.stats.map((stat) => stat.foldSummary).filter(Boolean);
  assert.ok(foldSummaries.some(hasBoardTriState),
    `${label}: compactionStats[].foldSummary 没有白板三态（board/boardMissing/boardRejected）`
    + ` ⇒ #1176b 的投影丢了：${JSON.stringify(foldSummaries).slice(0, 400)}`);

  // ⑧ onFoldSummary 载荷 source=llm / origin=semantic（#1178）
  const payload = run.foldSummaryPayloads.at(-1);
  assert.notEqual(payload, undefined, `${label}: onFoldSummary 一次都没收到载荷 ⇒ 折叠没落账`);
  assert.equal(payload.source, "llm",
    `${label}: onFoldSummary 载荷 source=${JSON.stringify(payload.source)}（应 "llm"）`);
  assert.equal(payload.origin, "semantic",
    `${label}: onFoldSummary 载荷 origin=${JSON.stringify(payload.origin)}（应 "semantic"）`);
}

// ---------------------------------------------------------------------------
// 离线不变量（始终跑，不联网）：钉住窗口常量 / 派生预算 / 构造规模 / 摘要器分类器
// ---------------------------------------------------------------------------

test("离线不变量：128k 窗口常量、computeBudget 派生与脚本自算一致、历史构造器超预算、摘要器分类器正反两向（始终跑，不联网）", () => {
  // ① 窗口常量就是 128k 这一档（判据面改一个字都不行）
  assert.equal(CONTEXT_WINDOW_TOKENS, 131_072, "上下文窗口常量必须是 131072（128k）");
  assert.equal(MAX_OUTPUT_TOKENS, 8_192, "输出上限常量必须是 8192");

  // ② 派生预算与脚本自算一致（不钉 budgetTokens，走 computeBudget；两处公式漂了就在这里红）
  assert.equal(BUDGET, SELF_COMPUTED_BUDGET,
    `computeBudget 派生预算 ${BUDGET} 与脚本自算 ${SELF_COMPUTED_BUDGET} 不一致 ⇒ 预算派生链漂了`);
  assert.ok(BUDGET > 100_000 && BUDGET < CONTEXT_WINDOW_TOKENS,
    `派生预算 ${BUDGET} 不在 128k 窗口的合理量级（应 > 100k 且 < 窗口）`);

  // ③ 历史构造器真的够大（两个场景都要明显超预算，否则「没折也算过」）
  for (const [label, spec] of [["A", SCENARIO_A], ["B", SCENARIO_B]]) {
    const { messages } = buildHistory(spec);
    const tokens = estimateMessageTokens(messages);
    assert.ok(tokens > BUDGET * HISTORY_OVER_BUDGET_RATIO,
      `场景 ${label} 的历史构造只有 ${tokens} token，没超过派生预算 ${BUDGET} 的 ${HISTORY_OVER_BUDGET_RATIO} 倍`
      + " ⇒ 折叠不一定会发生，判据会退化成恒真");
    // 每段 = 3 条消息（工具轮 assistant + tool_result user + 文本轮 assistant）+ 开头 1 条 user
    // （场景 B 另有末尾 1 条超大 user 文本消息）
    const expectedCount = 1 + 3 * (spec.oldSegments + spec.recentSegments)
      + (spec.finalHugeUserChars > 0 ? 1 : 0);
    assert.equal(messages.length, expectedCount,
      `场景 ${label} 的历史消息条数不符合构造（1 + 3×段数 + 末尾超大 user）`);
    // 历史 assistant 消息必须都带 reasoning 块（thinking 模式要求回传 reasoning_content）
    const assistantMessages = messages.filter((message) => message.role === "assistant");
    assert.ok(assistantMessages.every((message) => message.content.some((block) => block?.type === "reasoning")),
      `场景 ${label} 的历史 assistant 消息缺 reasoning 块 ⇒ 真机 thinking 模式会 invalid_request`);
  }

  // ③-b 场景 B 的**构造前提**：末尾那条超大 user 消息**单条本身就超预算**（≈126k > 109.8k）。
  // 它超预算 ⇒ `fold-llm` 的 keep 窗口（`budgetTokens × keepRatio`）就只能留住它这一轮 ⇒ 保留区 =
  // 1 条消息 = 1 个事务 ⇒ `splitRoundForBudget` 走码点切那一支（唯一会写 `partialRound` 的分支）。
  // 旧版这里钉的是「最近几段的 token > 预算一半」（拆轮下界），那条不成立：默认 `keepRatio = 0.5`
  // 的普通折叠也能把 `tokensAfter` 做到那么低（评审 #1191 阻断项）。
  const bHistory = buildHistory(SCENARIO_B);
  const bHugeUser = bHistory.messages.at(-1);
  assert.equal(bHugeUser.role, "user",
    `场景 B 末尾应是那条超大 user 消息（实测 ${JSON.stringify(bHugeUser?.role)}）`);
  const bHugeUserTokens = estimateMessageTokens([bHugeUser]);
  assert.ok(bHugeUserTokens > BUDGET,
    `场景 B 末尾那条超大 user 消息只有 ${bHugeUserTokens} token（没超过派生预算 ${BUDGET}）`
    + " ⇒ 保留区不会是「1 条消息 = 1 个事务」⇒ 走不到拆轮那条码点切分支");

  // ④ 摘要器分类器正反两向（按指南首行认，不抄字面量）
  assert.equal(isSummarizerRequest({ messages: [{ role: "user", content: `${GUIDE_FIRST_LINE}\n【被折叠的轮次】…` }] }), true,
    "带摘要器指南首行的请求必须判成摘要器那一发");
  assert.equal(isSummarizerRequest({ messages: [{ role: "user", content: "逐份读文档：第 i 步调用 getDoc(i) …" }] }), false,
    "主循环请求不许被算成摘要器（否则判据 ② 恒真）");
});

// ---------------------------------------------------------------------------
// 场景 A：fold-llm 正常折（历史 ~116k > 预算 ≈109.8k，最近 3 轮很小）
// ---------------------------------------------------------------------------

test("真机 128k 折叠（场景 A）：fold-llm 正常折 ⇒ 历史层四层渲染 + 白板恰一次 + 元信息零残留 + source=llm", {
  timeout: 10 * 60 * 1000,
}, async (t) => {
  const gate = await gateOrSkip(t);
  if (gate === undefined) return;
  console.log(`[128k] A 闸门开：model=${gate.model} endpoint=${printableEndpoint(gate.endpoint)}`);

  const run = await runScenario("A-fold-llm", SCENARIO_A, gate);
  assertCommon("A", run);

  // 场景 A 的额外构造判据：策略折一折就该够 —— compactionStats 至少一条
  assert.ok(run.stats.length >= 1, "A: compactionStats 为空 ⇒ 引擎没记这一折");

  console.log(`[128k] A 判据全过：折叠=${run.stats.length} 折`
    + ` foldSummary=${JSON.stringify(run.stats[0].foldSummary).slice(0, 400)}`);
});

// ---------------------------------------------------------------------------
// 场景 B：拆轮（单事务码点切）—— 12 段普通文档 + 末尾一条超大的 user 文本消息（单条 > 预算）
//   折叠把前面 12 段折掉，keep 窗口只能留住末尾这一轮 ⇒ `splitRoundForBudget` 走单事务码点切。
// ---------------------------------------------------------------------------

test("真机 128k 折叠（场景 B）：单事务码点切 ⇒ onFoldSummary 载荷带 partialRound + tokensAfter ≤ 预算 + 历史块降级契约", {
  timeout: 10 * 60 * 1000,
}, async (t) => {
  const gate = await gateOrSkip(t);
  if (gate === undefined) return;
  console.log(`[128k] B 闸门开：model=${gate.model} endpoint=${printableEndpoint(gate.endpoint)}`);

  const run = await runScenario("B-split-round", SCENARIO_B, gate);
  // 这一支会把派生预算吃满 ⇒ 历史层块插不进去是**预期**的（§3.5 降级）：④/⑤ 在这里不收，
  // 改由下面 ⑥ 钉那份降级契约（A 已经把「历史块在场 + 白板恰一次」固定住了）。
  assertCommon("B", run, { expectHistoryBlock: false });

  // ① 拆轮的**直接证据**：`onFoldSummary` 载荷带整型的 `partialRound`。
  //    为什么只有这一支写它（`src/compact/split-round.js`）：`partialRoundNumber` 只在「保留区
  //    是**单条消息单事务**且被码点切掉前半、尾部仍在上下文里」时才有值（两条赋值路径全在码点切
  //    分支里）⇒ 多事务分支与普通 `fold-llm` 折叠一律不写这个键，不会被默认 keepRatio 的
  //    普通折叠蒙对（旧版的「摘要器 ≥2 + tokensAfter < keepWindowFloor」就会被蒙对）。
  const splitPayload = run.foldSummaryPayloads.find((p) => Number.isSafeInteger(p?.partialRound));
  assert.notEqual(splitPayload, undefined,
    "B: onFoldSummary 载荷里没有整型的 partialRound ⇒ 没走到单事务码点切那一支"
    + `（实测载荷=${JSON.stringify(run.foldSummaryPayloads).slice(0, 600)}）`);

  const lastStat = run.stats.at(-1);
  assert.ok(Number.isSafeInteger(lastStat?.tokensAfter),
    `B: 最后一条 compactionStats 没有 tokensAfter：${JSON.stringify(lastStat)}`);

  // ② 终局 `end_turn` 由 assertCommon ① 收；③ 链下：切完真的装得下（tokensAfter ≤ 派生预算）
  assert.ok(lastStat.tokensAfter <= BUDGET,
    `B: tokensAfter=${lastStat.tokensAfter} 仍超派生预算 ${BUDGET} ⇒ 码点切没把这一轮切进预算`);

  // ④ 语义摘要真的落了账（#1178）：source=llm / origin=semantic / summary 或 title 在场；
  //    拆轮那一折的 meta 解析成功由 assertCommon ⑥（元信息行残留 0）兜住（#1176/#1177）。
  assert.equal(splitPayload.source, "llm",
    `B: 拆轮载荷 source=${JSON.stringify(splitPayload.source)}（应 "llm"）`);
  assert.equal(splitPayload.origin, "semantic",
    `B: 拆轮载荷 origin=${JSON.stringify(splitPayload.origin)}（应 "semantic"）`);
  assert.ok((typeof splitPayload.summary === "string" && splitPayload.summary.trim() !== "")
    || (typeof splitPayload.title === "string" && splitPayload.title.trim() !== ""),
    `B: 拆轮载荷 summary 与 title 都不在场 ⇒ 摘要器没写 meta：${JSON.stringify(splitPayload).slice(0, 400)}`);

  // ⑤ 白板三态由 assertCommon ⑦ 收（`compactionStats[].foldSummary`）。

  // ⑥ 历史层块契约：码点切把预算吃满 ⇒ 要么历史块仍在场（且白板恰一次），要么引擎走 §3.5 降级
  //    并报 `{ channel: "history_render", reason: "degrade_still_over_budget", round, budgetTokens }`。
  const historyBlockPresent = run.mainText.includes("【历史层·v1】");
  if (historyBlockPresent) {
    const boardMentions = (run.mainText.match(/白板/gu) ?? []).length;
    assert.equal(boardMentions, 1,
      `B: 历史层块在场但「白板」出现 ${boardMentions} 次（应恰好 1 次）`);
  } else {
    const degrade = run.observerErrors.find((entry) =>
      entry.channel === "history_render" && entry.reason === "degrade_still_over_budget");
    assert.notEqual(degrade, undefined,
      "B: 主请求里没有历史层块，也没收到 degrade_still_over_budget 的 onObserverError"
      + ` ⇒ 历史块既没进上下文、引擎也没如实上报降级（observerErrors=${JSON.stringify(run.observerErrors).slice(0, 400)}）`);
    assert.ok(Number.isSafeInteger(degrade.round) && Number.isSafeInteger(degrade.budgetTokens),
      `B: degrade_still_over_budget 载荷缺 round/budgetTokens：${JSON.stringify(degrade)}`);
  }

  console.log(`[128k] B 判据全过：partialRound=${splitPayload.partialRound} 摘要器=${run.counts.summarizer} 次`
    + ` tokensAfter=${lastStat.tokensAfter} ≤ 预算=${BUDGET}`
    + ` 历史块=${historyBlockPresent ? "在场" : "降级(degrade_still_over_budget)"}`);
});
