// issue #619 真机 e2e：**默认压缩策略**（`fold-llm`）在真模型端点下的完整形态。
//
// 为什么要有这一条：`check:release:model-e2e` 原来的 5 步（工具事实 / 崩溃续跑 / 跨版本 / pi extension /
// 装后 CLI）**没有一步碰压缩**，而 #614（CLI 默认策略从
// `fold-statistical` 换成 `fold-llm`）改的正是这条路径。当时唯一碰折叠的真机脚本
// （`examples/fold-605-real-e2e.mjs`，钉死 `strategy: "fold-statistical"`；**该脚本已于 261128 删除**，
// 它测的策略在形状稿里也不存在了）⇒ **#614 之后，默认路径（fold-llm）在真机上零覆盖**。语义折叠的核心是一次**真实的模型调用**，坏行为只有真模型给得出
// （超时 / 不守分节格式 / 超输出预算 / 空返回 / 摘要没用），脚本化夹具永远给不出 ⇒ 这一条必须真跑。
//
// 用法（闸门与其余真机脚本同一口径，缺省 skip + 分类原因 + exit 0）：
//   ERIX_E2E_MODEL=1 node --test examples/fold-default-real-e2e.mjs
//
// issue #661（破坏性，本文件已跟上）：**摘要器失败不再是降级**。改前失败那一折返回一份统计摘要
// 替代物（块里多一段 `[fold-llm 摘要失败，已降级为统计摘要（原因: …）]`），run 照常 `end_turn`；
// 现在失败即抛 `KitError("summarizer_failed")`，run 以 `termination.reason === "failed"` 收尾，
// 那一折**什么都不应用**（无块、无 `compactionStats` 条目、无 `type:"compaction"` 事件）。所以下面
// 第 ⑤ 条已从「降级臂」反转成「失败臂」：判据是终局错误码，而那条降级标记降为**反向锁**。
//
// ---------------------------------------------------------------------------
// 为什么「预置历史 + 真模型只跑 1 轮」，而不是「10 段逐段翻译让模型自己跑 10 轮」
//
// 折叠的硬前提是**历史必须长到 `keepRounds`（默认 6）之外且超预算**。第一版照 issue 正文的题面
// （10 段逐段翻译 / 预算 10 000）让模型自己跑满 10 轮，实测**两次都不可用**：
//   · 预算 10 000 + keep 6 ⇒ 策略折完 `retained(6×~1.5k) + 摘要(≤1.4k) > 10 000` ⇒ 引擎落进
//     **预算兜底**（`sliding-window` 以 `keepRounds: 0` 把历史清空到 158 token）⇒ 模型看不见做到
//     第几段，重读重做：一次 run 从 11 轮涨到 **33 轮 / 98 257 ↑ / 237 s**，另一次 **40 轮 / 801 s**；
//   · 把预算收到 5 000 + keep 3 之后仍不稳：同一条用例两次跑，一次 11 轮全对，一次模型卡在第 4–6
//     段反复重读（编号行 `[1,2,3,4,2,3,4,5,3,4,5,6,…]`）。
// 结论：那是**在断言模型行为**（「10 段都做完」「按序推进」），而这道题正好踩在「模型会忘事」的
// 边界上——门禁不该建在一个不稳定现象上。改成「历史由测试预置、真模型只跑最后一轮」之后：
// **折叠必然发生**（历史是我们造的）、**run 只花一次主请求 + 一次摘要请求**（~1 分钟）、
// **模型行为方差与判据无关**（判据全落在引擎不变量上：块在不在、详细日志行在不在、
// 摘要器被调了几次、失败路是不是终局错误）。
//
// 预置历史走的是**文档化的输入通道** `config.input.messages`（= 顶层 `initialMessages`，
// `src/loop/config-namespace.js#CONFIG_LEAF_ALIASES` 里唯一那条别名）：它正是「这次要发什么」，
// 与 `store.load()` 折叠出来的消息流同形。没走 `store` + `run.resume` 是因为那是
// `examples/resume-real-e2e.test.mjs` 的**专有判据**（崩溃点矩阵 / 账本闭合），本文件不需要续跑语义，
// 也不想为了喂历史而在磁盘上落一份账本（本文件**一个字节也不写**）。
//
// ---------------------------------------------------------------------------
// 「默认」从哪里读（**这是本文件最容易写错的一处**）
//
// 库层 `resolveCompactionStrategy(undefined)` 返回 `undefined` = **不折叠**：「默认用哪个策略」是
// **宿主/CLI 的选择**，不是引擎的默认（`src/compact/strategy-resolution.js` 的注释也写死了这条
// 边界）。名字形态删后「默认」只剩一种含义：**不写策略** ⇒ 引擎内置 fold-llm（注入默认
// summarizer）。所以本文件不传 `strategy: "fold-llm"` 字面量（那只是把「写死一条路径」从 605
// 挪到这里），而是直接**省略** `strategy`——于是「引擎缺省若变成机械摘要」，默认臂的第 ①②
// 条断言必红（反向证见报告）。
//
// ---------------------------------------------------------------------------
// 断言各自防什么（issue #619 判据表逐条落地；**测模型的那些已按裁决删掉**）
//
//   ① 折叠块出现，且是**语义层**（`DETAILED_LINE_RE`：带正文的详细日志行 `第 a–b 轮 · <title>：<desc>`
//      或 `第 a–b 轮：<desc>`，见 `src/compact/history-render.js#detailedLine`）—— 语义层真的在。
//      ⚠ issue #1174 把折叠块换成了历史层渲染（`【历史层·v1】`），旧裸摘要的 `## 行动` / `## 关键词`
//      Markdown 分节已不在块里，所以改钉详细日志行（`标题：`/`描述：` 只可能来自摘要器，#1177）。
//      同条还钉两件硬事实：块里**不含**机械摘要字样（`MECHANICAL_SUMMARY_MARK`，反向证语义层在），
//      且 `compactionStats` 里真有一条 `strategyName === "fold-llm"` 并带 `foldSummary`（摘要器真被调）。
//   ② **摘要器请求数 ≥ 1**（包装 provider 计数，按 `SUMMARIZER_PROMPT_GUIDE` 首行认）—— 防
//      「跑成了统计摘要」蒙过关：统计摘要也产块、块里也有锚点节，只看块形状分不出语义与机械。
//      （#661 起失败不再降级，所以这一条的反向证只有第 ④ 条：显式统计策略那臂计数必须是 0。）
//   ③ 折叠块里 **被折轮次的 TOK 标记逐字保留** —— 机械保真层没被语义层挤掉，这是「语义 + 机械
//      两者都做」的回归守卫。**不要求**没被折的轮次（它们还在上下文里，不该出现在块里）。
//   ④ 显式统计策略（`createFoldStatisticalStrategy()` 对象形态）的第二跑 ⇒ **摘要器 0 次**、
//      块里**有**机械摘要字样（`MECHANICAL_SUMMARY_MARK`）—— 反向证，证明第 ①② 条测的是真的。
//   ⑤ 失败路：摘要器超时配成 1ms（`folding.context.summarizerTimeoutMs`，`createProviderSummarizer`
//      的旋钮）⇒ **终局 `summarizer_failed`**（`details.kind === "timeout"`）、run 以 `failed` 收尾、
//      且块里**没有**降级标记 —— 失败路用自己的旋钮构造，不等模型抽风。issue #661 改前这一格断的是
//      「块里出现降级标记 + run 正常 `end_turn`」，那条替代物已被删（见文件头 #661 段）。
//
// 已删除（裁决：测的是模型行为，不是引擎不变量）：~~10 段全译完 / 编号行按序 1..10~~。
//
// ---------------------------------------------------------------------------
// 第 ③ 条为什么把标记长在**路径**里（`notes/TOK-<i>-<rand>.md`）
//
// 机械保真层（`src/compact/anchors.js`）只机械抽取 URL / 路径 / SHA / issue 号 / 错误行——**任意
// token 不在抽取面内**。所以「TOK 标记逐字保留」若指望模型复述，就变成赌模型自由（真机 e2e 赌
// 这个 = 随机假红）；把它放进路径形态，测的才是**产品真有的那一层**：语义摘要之后，机械锚点节
// 是否还在（`appendFoldFidelity` 在 `enforceSummarySize` **之后**追加，预算削不掉它）。
// ⚠ 这一段是历史：锚点索引已随 issue #261127-19 整块删除，判据 ③ 因此退役（见该处注释）。
//
// 隔离：不给 store（`runToolLoop` 不落盘），只读 `~/.erix` 的配置；唯一的输出是 stdout 上的诊断行与块原文。

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createOpenAIProvider, runToolLoop } from "../src/index.js";
import { SUMMARIZER_PROMPT_GUIDE } from "../src/compact/fold-llm.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { createFoldStatisticalStrategy } from "../test/helpers/fold-statistical-strategy.js";
import { estimateMessageTokens } from "../src/tokens.js";
import { assertGateNotRetired, formatSkip, GAP_CODES, printableEndpoint, resolveRealUpstream } from "./e2e-real-gate.mjs";

/**
 * 摘要器提示词指南的**首行**：包装 provider 靠它把「摘要器那一发」与「主循环那一发」分开。
 * 从 `src/compact/fold-llm.js` 导入（**不抄字面量**）：指南改一个字，这里的分类跟着改，不会静默失效。
 */
const GUIDE_FIRST_LINE = SUMMARIZER_PROMPT_GUIDE.split("\n")[0];

/**
 * issue #661 **删掉**的那条降级前言的字面形态（`src/compact/fold-llm.js` 里已无此模板，也没有导出
 * 常量 ⇒ 只能按形状匹配）。本文件里它是**反向锁**：失败臂必须证明这条标记**不**出现。
 * 反向锁自己也要有正向对照（见下面离线自检 ⑤），否则「不许出现」可能只是因为正则永远匹配不上。
 */
const DEGRADE_PATTERN = /\[fold-llm 摘要失败，已降级为统计摘要（原因: .+）\]/u;

// 机械统计摘要的**渲染后字样**（`summarizeFoldedPayload` 的「工具调用清单（机械摘要，…）」）。
// 两个臂用它互为正反：默认臂不许出现它（否则语义摘要没在）、统计臂必须出现它（否则统计策略没产块）。
const MECHANICAL_SUMMARY_MARK = "机械摘要，不代表执行成功";

/**
 * 历史层**详细日志行**（语义描述层）的正面判据（issue #1189 nit 1/2）。
 *
 * 行形态两种（`src/compact/history-render.js` 的 `detailedLine`）：
 *   · `第 a–b 轮 · <title>：<desc>`（有 title）；
 *   · `第 a–b 轮：<desc>`（无 title，**「轮」后无空格**）。
 * 旧版 `/^第 \d+–\d+ 轮 [·：]/` 要求「轮」后有空格 ⇒ 把无标题形态漏掉了。
 *
 * `：` 之后必须**紧跟非空白字符**（`\S`）⇒ 标题行（`第 a–b 轮 · <title>`）与分组/塌缩行
 * （`第 a–b 轮 · 共 n 折`）都不满足它（它们根本没有 `：`），所以这条不是恒真；离线自检 ⑥ 把
 * 正反两向都钉住。
 */
const DETAILED_LINE_RE = /^第 \d+–\d+ 轮(?: · [^：\n]+)?：\S/mu;

/** 预置历史的段数（每段 = 2 轮：工具轮 + 译文轮 ⇒ 20 轮 ≫ `keepRounds` 默认 6）。 */
const SEGMENTS = 10;
/**
 * 预算：预置历史实测 ~6.0k token ⇒ 取 5 000（留 20% 余量，诊断行会打出实测值）。
 *
 * 为什么留余量：`estimateMessageTokens` 在引擎里跑的是**同一把尺子**，但 `compactBeforeRound` 会先
 * `normalizeMessages`，贴着预算线（实测差 16 token 那次）就会「测试算超了、引擎算没超」⇒ 不折。
 * 余量 20% 之后折后 ≈ `retained(3 段≈1.8k) + 摘要(≤1.4k) < 5 000`，也不会落进预算兜底。
 */
const BUDGET_TOKENS = 5_000;
/** 真模型只需要跑 1 轮（降级路也一样）；8 是「模型非要调两次工具」的余量，不是让它跑长跑。 */
const MAX_ROUNDS = 8;

// 长任务默认会开 judge（>=16 轮）；本文件只要折叠，把反思整条关掉：**只**走显式
// `config.run.reflection: false`（评审 nit 1：不再写 `process.env.ERIX_NO_REFLECTION`，那是往
// 共享的测试进程里塞状态，跑完不还原就污染同进程的其它用例）。

// ---------------------------------------------------------------------------
// 预置历史（内容每段不同 ⇒ 锚点/摘要都不可能靠模板猜出来）
// ---------------------------------------------------------------------------

const THEMES = [
  ["上下文折叠", "长任务", "记忆负担"],
  ["发布清单", "真机验证", "闸门"],
  ["账本写入", "崩溃续跑", "行序"],
  ["工具结果", "降级", "占位符"],
  ["摘要器", "超时", "语义分节"],
  ["锚点索引", "机械抽取", "逐字保留"],
  ["预算", "触发阈值", "保留轮次"],
  ["跨版本", "读窗口", "兼容"],
  ["宿主契约", "端口注入", "能力面"],
  ["文档审计", "命令存在性", "中英成对"],
];
const VARIATIONS = [
  "一个可复现的失败", "一条必须保留的约束", "一次代价很高的试错", "一个被误读的数字",
];

/**
 * 第 index 段中文原文（~350 汉字 ≈ 600 token）：主题、句式、编号都随 index 变。
 *
 * 标记长在路径里（`notes/TOK-<i>-<rand>.md`）—— 理由见文件头「第 ③ 条为什么把标记长在路径里」。
 *
 * @param {number} index 1..SEGMENTS
 * @param {string} marker 该段的唯一标记
 * @returns {string}
 */
function paragraphOf(index, marker) {
  const [topic, concern, symptom] = THEMES[(index - 1) % THEMES.length];
  const parts = [];
  for (let line = 1; line <= 4; line += 1) {
    parts.push(`第 ${index} 段的第 ${line} 句只谈${topic}与${concern}：${symptom}在第 ${line} 次检查里表现为`
      + `${VARIATIONS[(index + line) % VARIATIONS.length]}，`
      + `编号 ${index}${String.fromCharCode(65 + (index % 26))}${line} 的观测要求逐段取回原文再动手，`
      + `不能凭猜测补齐，否则后面的段落会对不上。`);
  }
  return `第 ${index} 段（草稿来源 notes/${marker}.md）：${parts.join("")}`;
}

/** 任务提示词（head 里那条真实 user 消息）：历史已做完，本轮只收尾 ⇒ 模型只跑 1 轮。 */
function headPrompt() {
  return `逐段翻译：第 i 步调用 getParagraph(i) 取第 i 段中文原文，把这一段译成英文，`
    + `然后输出一行「<i>|<英文译文>」，并在行尾原样保留该段里的 TOK 标记（形如 TOK-<i>-<随机数>）。`
    + `不要复述原文、不要合并多段；从 1 到 ${SEGMENTS} 依次做完，最后一行写 DONE。`
    + `（历史里第 1–${SEGMENTS} 段已经逐段取回并译完；本轮不要再调用任何工具，只用一行输出 ALL-DONE。）`;
}

const TOOLS = [{
  name: "getParagraph",
  description: `取回第 index 段中文原文（一次一段，共 ${SEGMENTS} 段）`,
  inputSchema: {
    type: "object",
    properties: { index: { type: "string", description: `段号，1 到 ${SEGMENTS}` } },
    required: ["index"],
  },
}];

/**
 * 历史 assistant 消息里的思考块（**短**：判据 ④ 的构造只要超 1.15× 预算，别把 token 撑破）。
 *
 * 为什么必须有：真模型的 thinking 模式（如 `deepseek-flash`）要求历史 assistant 消息回传
 * `reasoning_content`（canonical 形态就是 content 里的 `{ type: "reasoning", text }` 块，见
 * `src/messages/canonical.js` 的序列化）。夹具里历史 assistant 不带这一块，真机直接
 * `invalid_request: The reasoning_content in the thinking mode must be passed back to the API.`
 * —— 与折叠改动无关（基线一样红），纯夹具缺口。
 */
const HISTORY_REASONING = "（历史轮次的思考记录）先取原文再翻译。";

/**
 * 造一份「已经跑到第 SEGMENTS 段」的历史：每段 = 工具轮（assistant `tool_use` + user `tool_result`）
 * + 译文轮（assistant 正文）。轮数因此是 `2 × SEGMENTS`，**远多于** `keepRounds` 默认 6 ⇒ 开圈必折。
 *
 * @param {Map<number, string>} markers
 * @returns {object[]}
 */
function buildHistory(markers) {
  const messages = [{ role: "user", content: [{ type: "text", text: headPrompt() }] }];
  for (let index = 1; index <= SEGMENTS; index += 1) {
    messages.push({
      role: "assistant",
      content: [
        { type: "reasoning", text: HISTORY_REASONING },
        { type: "text", text: `取第 ${index} 段。` },
        { type: "tool_use", id: `hist-${index}`, name: "getParagraph", input: { index: String(index) } },
      ],
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `hist-${index}`, content: paragraphOf(index, markers.get(index)) }],
    });
    messages.push({
      role: "assistant",
      content: [{
        type: "reasoning",
        text: HISTORY_REASONING,
      }, {
        type: "text",
        text: `${index}|Paragraph ${index} is about ${THEMES[(index - 1) % THEMES.length][0]}. ${markers.get(index)}`,
      }],
    });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// 判据用的纯函数（离线自检那一条直接钉它们，防止悄悄退化成「永远为真」）
// ---------------------------------------------------------------------------

const blocksOf = (message) => (Array.isArray(message?.content) ? message.content : []);

/**
 * 从「真发出去的那一发请求」里取出历史层块正文。
 *
 * 观测面为什么是**请求体**、不是 `onAfterFold` 的快照（issue #1012/#1027/#1174 之后的真实形状）：
 *   · 旧形态 `prependSummary` 早就不在了（#1027）——摘要**不再**被塞进第一条真实 user 消息的
 *     `content[0]`，于是旧版 `foldBlockOf(afterFold.messages)` 永远取不到块（它只看 `content[0]`，
 *     那还是原始提示词）；
 *   · 历史层块（`【历史层·v1】`，见 `src/compact/history-block.js#HISTORY_BLOCK_PREFIX`）由
 *     orchestrator 在折叠**之后**渲染并插成一条 `role=user` 的消息，而 `onAfterFold` 拿到的
 *     `messages` 是插入**之前**的那份快照 ⇒ 那里本来就没有块；
 *   · run-state 块会被插在它**前面**的同一个 `content[]` 里（`src/run-state.js#upsertRunStateInMessages`）
 *     ⇒ **按前缀认块，不认下标**（扫全量消息的正文块）。
 * 模型真正收到的那一块只在请求体里，所以这里从 `request.messages` 里找前缀块（并剥掉前缀，
 * 返回的就是行表正文）。
 *
 * 三种「没有块」必须能分开：
 *   · 没折叠 ⇒ 请求里根本没有前缀块 ⇒ 返回 `undefined`；
 *   · 块只有前缀没有正文 ⇒ 也返回 `undefined`（不许把空壳当摘要块）；
 *   · `messages` 不是数组 / 请求缺字段 ⇒ `undefined`（不抛）。
 *
 * @param {{ messages?: object[] }|undefined} request
 * @returns {string|undefined}
 */
function historyBlockOfRequest(request) {
  for (const message of Array.isArray(request?.messages) ? request.messages : []) {
    for (const block of blocksOf(message)) {
      if (typeof block?.text !== "string" || !block.text.startsWith(HISTORY_BLOCK_PREFIX)) continue;
      const body = block.text.slice(HISTORY_BLOCK_PREFIX.length).trim();
      if (body === "") return undefined;
      return body;
    }
  }
  return undefined;
}

/** 请求是不是「摘要器那一发」（按指南首行认，不按 `tools` 是否为空猜）。 */
const isSummarizerRequest = (request) => JSON.stringify(request?.messages ?? []).includes(GUIDE_FIRST_LINE);

// ---------------------------------------------------------------------------
// 跑一条臂（真模型端点；provider 包一层计数，折叠钩子留快照）
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   runId: string,
 *   gate: Awaited<ReturnType<typeof resolveRealUpstream>> & { ok: true },
 *   strategy?: string,
 *   summarizerTimeoutMs?: number,
 * }} options
 */
async function runArm({ runId, gate, strategy, summarizerTimeoutMs }) {
  const markers = new Map();
  for (let index = 1; index <= SEGMENTS; index += 1) {
    markers.set(index, `TOK-${index}-${randomBytes(4).toString("hex")}`);
  }
  const history = buildHistory(markers);

  // provider 与真实 CLI 同形：把闸门解析出来的**整个槽位**摊进来（`examples/delegate-real-e2e.test.mjs`
  // 同一口径）。槽位里不只有 endpoint/apiKey/model/窗口，还有思考选项（`reasoning_effort` /
  // `thinking` / `enable_thinking` / `thinking_format`）——真实 CLI 会把它们摊给 provider；
  // 只传四个键会让 `isReasoningProvider` 判假，issue #1189 的 `reasoning_content` 兜底当场
  // 不触发（真机因此多了一发 invalid_request）。
  const inner = createOpenAIProvider({
    ...gate.slot,
    contextWindowTokens: gate.slot.contextWindowTokens,
    maxOutputTokens: gate.slot.maxOutputTokens,
  });
  const counts = { summarizer: 0, main: 0 };
  /** 主循环请求里真正发出去的历史层块（从请求视图按前缀认，最后一次为准；没折叠 ⇒ 空）。 */
  const historyBlocks = [];
  const provider = {
    ...inner,
    chat: (request) => {
      if (isSummarizerRequest(request)) counts.summarizer += 1;
      else {
        counts.main += 1;
        const block = historyBlockOfRequest(request);
        if (block !== undefined) historyBlocks.push(block);
      }
      return inner.chat(request);
    },
  };

  /** 折叠后快照（块原文 + 被折区间）。 */
  const afterFold = [];

  const executeTool = async ({ name, input }) => {
    if (name !== "getParagraph") return `unknown tool: ${name}`;
    const index = Number.parseInt(String(input?.index ?? ""), 10);
    if (!Number.isSafeInteger(index) || index < 1 || index > SEGMENTS) {
      return `段号越界：${String(input?.index)}（合法范围 1–${SEGMENTS}；本任务已做完）`;
    }
    return paragraphOf(index, markers.get(index));
  };

  const startedAt = Date.now();
  // issue #661：摘要器失败是**终局错误** ⇒ `runToolLoop` 直接 reject（不再返回降级替代物）。
  // 失败臂要断的正是这个异常，所以在这里接住它，而不是让整条 e2e 以未捕获拒绝崩掉
  // （那样连「哪一条断言红了」都看不出来）。成功臂 `failure === undefined`。
  let result;
  let failure;
  try {
    result = await runToolLoop({
      provider,
      tools: TOOLS,
      executeTool,
      config: {
        input: { messages: history, wrapup: false },
        run: { runId, maxRounds: MAX_ROUNDS, completion: false, reflection: false },
        folding: {
          context: {
            budgetTokens: BUDGET_TOKENS,
            // 名字是**数据** ⇒ 住 config；策略**对象**带函数，config 子树必须过 JSON round-trip，
            // 所以对象只能走 `capabilities.ports.strategy`（否则 `config.folding.context.strategy.
            // shouldCompact is not accepted` 当场抛）。
            ...(strategy === undefined || typeof strategy === "object" ? {} : { strategy }),
            ...(summarizerTimeoutMs === undefined ? {} : { summarizerTimeoutMs }),
          },
        },
      },
      capabilities: {
        ...(typeof strategy === "object" ? { ports: { strategy } } : {}),
        hooks: {
          onAfterFold: ({ messages, foldedRoundRange }) => { afterFold.push({ messages, foldedRoundRange }); },
        },
      },
    });
  } catch (error) {
    failure = error;
  }

  const stats = (Array.isArray(result?.compactionStats) ? result.compactionStats : []).map((stat) => ({
    strategy: stat.strategyName,
    foldedRounds: stat.foldedRounds,
    tokensBefore: stat.tokensBefore,
    tokensAfter: stat.tokensAfter,
    // issue #661：这一格改前报 `foldSummary.degradeKind`，那条降级路径删掉后它永远是 `undefined`
    // （一个空格子）。降级事实现在只能随异常走 ⇒ 改报**真实存在**的字段：摘要器那一发的结果状态
    // （`createProviderSummarizer` 的 `onMeta` → 引擎写进 `compactionStats[].foldSummary`，
    // 字段实测为 `finishReason` / `inputTokens` / `outputTokens` / `inputTruncated` / `droppedMessages`）。
    // 口径与契约同源：**无事实 ⇒ 无键**——`fold-statistical` 那臂根本不调摘要器、没有 `foldSummary`，
    // 就不许给它编一个数（那只是把一个空格子换成一个假格子）。
    ...(stat.foldSummary === undefined
      ? {}
      : {
        ...(stat.foldSummary.finishReason === undefined
          ? {}
          : { summarizerFinishReason: stat.foldSummary.finishReason }),
        ...(stat.foldSummary.inputTokens === undefined && stat.foldSummary.outputTokens === undefined
          ? {}
          : { summarizerTokens: `${stat.foldSummary.inputTokens ?? "-"}↑/${stat.foldSummary.outputTokens ?? "-"}↓` }),
      }),
  }));

  return {
    result,
    failure,
    counts,
    markers,
    stats,
    historyTokens: estimateMessageTokens(history),
    elapsedMs: Date.now() - startedAt,
    // 块取自**真发出去的主循环请求**（最后一次为准）：`onAfterFold` 的快照里没有它（#1012/#1027）。
    block: historyBlocks.length === 0 ? undefined : historyBlocks.at(-1),
    foldedRoundRange: afterFold.length === 0 ? undefined : afterFold.at(-1).foldedRoundRange,
    folds: afterFold.length,
  };
}

/** 每条臂开跑前的固定诊断行（报告要贴的就是这些数字）。失败臂没有 `result`，改打终局异常。 */
function reportArm(label, arm, strategyName) {
  const { result, failure } = arm;
  const termination = result?.termination ?? failure?.termination;
  console.log(`[619] ${label} strategy=${strategyName} 耗时=${(arm.elapsedMs / 1000).toFixed(1)}s`
    + ` termination=${JSON.stringify(termination)} rounds=${result?.rounds ?? 0}`
    + ` ↑${result?.usage?.input_tokens ?? "-"}/↓${result?.usage?.output_tokens ?? "-"}`
    + (failure === undefined
      ? ""
      : ` 终局异常=${failure.code}/${String(failure.details?.kind)}（errorCode=${String(failure.errorCode)}）`));
  console.log(`[619] ${label} 预置历史=${arm.historyTokens} token（预算 ${BUDGET_TOKENS}）`
    + `｜摘要器请求=${arm.counts.summarizer} 主循环请求=${arm.counts.main} 折叠次数=${arm.folds}`
    + `｜被折区间=${JSON.stringify(arm.foldedRoundRange)}`);
  console.log(`[619] ${label} compactionStats=${JSON.stringify(arm.stats)}`);
  console.log(`[619] ${label} 模型终稿=${JSON.stringify(String(result?.finalText ?? "").slice(0, 200))}`);
}

/** 真模型端点闸门：关着 ⇒ `t.skip` 分类原因（与其余真机脚本同形，`npm test` 必须离线可重复）。
 *
 * 评审 nit 4：skip 的**只有**「闸门默认关闭」（`GAP_CODES.GATE_MISSING`）；其余 `!gate.ok`
 * （配置缺失 / 不可解析 / 端点不可达 / 凭据空…）是「闸门开着但机器坏了」⇒ **判红**。
 */
async function gateOrSkip(t) {
  const gate = await resolveRealUpstream({ probeTimeoutMs: 8_000 });
  if (!gate.ok) {
    // 旧名 `ERIX_E2E_REAL` 已退役 ⇒ 必须红，不许落到下面那条无条件 skip（#817）。
    assertGateNotRetired(gate);
    if (gate.code === GAP_CODES.GATE_MISSING) {
      t.skip(`真模型端点门禁默认关闭：${formatSkip(gate)}（跑法：ERIX_E2E_MODEL=1 node --test examples/fold-default-real-e2e.mjs）`);
      return undefined;
    }
    // 闸门开着但配置/端点不可用：「没跑成」不是「通过」。
    assert.fail(`闸门开着（ERIX_E2E_MODEL=1）但真模型端点不可用 ⇒ 本用例没跑成，不许报绿：${formatSkip(gate)}`);
  }
  console.log(`[619] 闸门开：model=${gate.model} endpoint=${printableEndpoint(gate.endpoint)}`
    + `｜折叠策略=引擎内置 fold-llm（不写策略即此）`);
  return gate;
}

/** 「块没出现」时的统一诊断：先点名**构造**（预置历史够不够大），别让它退化成「什么都没发生也算过」。 */
function assertBlockPresent(arm, label) {
  assert.notEqual(arm.block, undefined,
    `${label}没折出块。先看构造：预置历史 ${arm.historyTokens} token / 预算 ${BUDGET_TOKENS}`
    + `（要 > 预算才折）、折叠次数=${arm.folds}、compactionStats=${JSON.stringify(arm.stats)}`
    + `、termination=${JSON.stringify(arm.result?.termination)}。构造够大还不折 ⇒ 是产品没折，不是模型没跑。`);
}

// ---------------------------------------------------------------------------
// 离线自检（始终跑，不联网）：钉住判据本身，防止它们悄悄退化成永远为真
// ---------------------------------------------------------------------------

test("断言集自身的不变量：摘要器分类 / 折叠块定位 / 机械锚点保真 / 降级前言反向锁（始终跑，不联网）", () => {
  const marker = "TOK-3-deadbeef";
  const original = headPrompt();

  // ① 摘要器分类：指南首行在场 ⇒ 摘要器；主循环请求（无指南）⇒ 主循环。
  assert.equal(isSummarizerRequest({ messages: [{ role: "user", content: `${GUIDE_FIRST_LINE}\n【被折叠的轮次】…` }] }), true,
    "带摘要器指南首行的请求必须判成摘要器那一发");
  assert.equal(isSummarizerRequest({ messages: [{ role: "user", content: original }] }), false,
    "主循环请求不许被算成摘要器（否则判据 ② 恒真）");

  // ② 历史层块定位（观测面 = 真发出去的请求）：前缀块能取出正文；没折叠 / 空壳 / 缺字段
  //    必须返回 undefined——否则「没折」会被读成「折了」，失败臂的反向锁恒假。
  assert.equal(
    historyBlockOfRequest({
      messages: [
        { role: "user", content: [{ type: "text", text: original }] },
        { role: "user", content: [{ type: "text", text: `${HISTORY_BLOCK_PREFIX}\n第 1–6 轮：取了第 3 段` }] },
      ],
    }),
    "第 1–6 轮：取了第 3 段",
    "历史层块必须从前缀块里取正文（并剥掉前缀）",
  );
  assert.equal(historyBlockOfRequest({ messages: [{ role: "user", content: original }] }), undefined,
    "没折叠（无前缀块）时必须返回 undefined");
  assert.equal(
    historyBlockOfRequest({ messages: [{ role: "user", content: [{ type: "text", text: HISTORY_BLOCK_PREFIX }] }] }),
    undefined,
    "只有前缀没有正文时不许当成摘要块",
  );
  assert.equal(historyBlockOfRequest(undefined), undefined, "请求缺字段不许抛");
  // ②-b issue #1027/#1174：run-state 块可能插在历史层块**前面**的同一个 content[] 里
  //     ⇒ 必须按前缀认块（不认下标）。
  assert.equal(
    historyBlockOfRequest({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "[run state deterministic v1]\n…\n[/run state]" },
          { type: "text", text: `${HISTORY_BLOCK_PREFIX}\n第 1–7 轮 · 标题：描述` },
        ],
      }],
    }),
    "第 1–7 轮 · 标题：描述",
    "run-state 块在历史块前面时也必须按前缀认出历史块（不认下标）",
  );

  // ③ **已退役（issue #261127-19）**：这一条原来钉的是「机械锚点节逐字保住被折轮次的 TOK 标记」。
  //    锚点索引整套删掉之后，那个机制不存在了 —— 被折轮次的逐字取回改由 `recall_read` 负责
  //    （issue #896，覆盖在 `test/tools/recall-*.test.js`）。这里**不**改成「赌模型复述标记」：
  //    那正是这条判据当初要躲的随机假红。

  // ④ 预置历史真的够大：轮数 > keepRounds 默认 6，且估算 token > 预算（判据「折叠必然发生」的前提）。
  const markers = new Map(Array.from({ length: SEGMENTS }, (_, position) => [position + 1, `TOK-${position + 1}-cafebabe`]));
  const history = buildHistory(markers);
  assert.ok(estimateMessageTokens(history) > BUDGET_TOKENS * 1.15,
    `预置历史只有 ${estimateMessageTokens(history)} token，离预算 ${BUDGET_TOKENS} 太近（要 > 1.15 倍）`
    + " ⇒ 引擎侧 normalize 之后可能算不超，折叠就不会发生");
  assert.ok((history.length - 1) / 2 > 6, `预置历史只有 ${(history.length - 1) / 2} 轮，没超过 keepRounds 默认 6`);

  // ⑤ issue #661 降级前言的反向锁：先证明这个正则**真的认得出**那条被删掉的标记，否则失败臂的
  //    「不许出现」可能只是因为正则永远匹配不上（恒真的反向锁比没有锁更坏）。
  assert.equal(DEGRADE_PATTERN.test("[fold-llm 摘要失败，已降级为统计摘要（原因: timeout）]"), true,
    "DEGRADE_PATTERN 认不出 #661 删掉的那条标记 ⇒ 失败臂的反向锁是恒真的");
  assert.equal(DEGRADE_PATTERN.test("## 阶段\n取了第 3 段"), false,
    "DEGRADE_PATTERN 匹配正常摘要 ⇒ 失败臂的反向锁会假红");

  // ⑥ 历史层详细日志行的判据（issue #1189 nit 1/2）：**两种形态都要认**（无标题形态「轮」后没空格），
  //    且必须**拒绝**只有标题 / 只有分组 / 冒号后空正文的行 —— 否则默认臂那条正面断言会被它们蒙过去。
  assert.equal(DETAILED_LINE_RE.test("第 1–6 轮 · 发布清单：发布了 3 个包"), true,
    "带标题的详细日志行必须被认出");
  assert.equal(DETAILED_LINE_RE.test("第 1–6 轮：取了第 3 段"), true,
    "无标题的详细日志行（第 a–b 轮：<desc>，轮后无空格）必须被认出（nit 1）");
  assert.equal(DETAILED_LINE_RE.test("第 1–6 轮 · 发布清单"), false,
    "只有标题没有正文的行不许被当成详细日志行（否则判据 ①-a 恒真）");
  assert.equal(DETAILED_LINE_RE.test("第 1–6 轮 · 共 3 折"), false,
    "分组行不许被当成详细日志行");
  assert.equal(DETAILED_LINE_RE.test("第 1–6 轮 · 共 3 折（预算不足，未展开）"), false,
    "塌缩行不许被当成详细日志行");
  assert.equal(DETAILED_LINE_RE.test("第 1–6 轮："), false,
    "`：` 之后没有正文的行不许被当成详细日志行");
});

// ---------------------------------------------------------------------------
// 判据 ①②③：默认臂（不写策略 ⇒ 引擎内置 fold-llm，注入默认 summarizer）
// ---------------------------------------------------------------------------

test("真模型端点 e2e（默认策略臂）：默认 fold-llm ⇒ 块在（详细日志行、非机械摘要）+ compactionStats 有 foldSummary + 摘要器请求 ≥1", {
  timeout: 10 * 60 * 1000,
}, async (t) => {
  const gate = await gateOrSkip(t);
  if (gate === undefined) return;

  // 「默认」= 不写策略 ⇒ 引擎内置 fold-llm（注入默认 summarizer）。名字形态删后这是唯一缺省；
  // 这里也**不写**字面量策略对象：省略即走引擎缺省（写死就等于又钉了一条路径）。
  const arm = await runArm({ runId: "fold-default-real-619", gate });
  reportArm("默认臂", arm, "引擎内置 fold-llm（缺省）");

  // 判据 ① 折叠块出现，且是**模型写的语义摘要**（而不是机械统计摘要）：
  //    行表自 #1027 起不写 `## 行动/遗留/关键词` 分节了，旧版分节标题不再出现在消息流里。
  //    ①-a **带正文的详细日志行在场**（语义描述层，`DETAILED_LINE_RE`）：行形态两种
  //      （`src/compact/history-render.js` 的 `detailedLine`）：`第 a–b 轮 · <title>：<desc>`（有 title）
  //      与 `第 a–b 轮：<desc>`（无 title，**「轮」后无空格**）。正则要求 `：` 之后紧跟非空白字符
  //      ⇒ 标题行（`第 a–b 轮 · <title>`）与分组/塌缩行（`第 a–b 轮 · 共 n 折`）都不满足它，不是恒真。
  //    ①-b **语义层真的被跑过**：`compactionStats` 里必须真有一条 `strategyName === "fold-llm"` 且带
  //      `foldSummary`（摘要器那一发的结果状态；`fold-statistical` 那臂根本不调摘要器、没有 `foldSummary`）。
  //      只钉行表会被标题/分组行蒙过去，这一条钉的是「模型摘要器真被调且回了」，比块形状硬。
  //    反向：块里不允许出现统计策略那份机械摘要字样（两份得能分开，否则各臂的反向证白做）。
  assertBlockPresent(arm, "默认臂");
  console.log("=== 默认臂折叠块原文 ===");
  console.log(arm.block);
  assert.ok(DETAILED_LINE_RE.test(arm.block),
    `折叠块里没有带正文的详细日志行（第 a–b 轮 [· <title>]：<desc>）——语义描述层没在？块原文：${arm.block.slice(0, 600)}`);
  assert.equal(arm.block.includes(MECHANICAL_SUMMARY_MARK), false,
    `默认臂的块里出现了统计策略那份机械摘要（${MECHANICAL_SUMMARY_MARK}）——语义层没在？块原文：${arm.block.slice(0, 600)}`);
  const rawStats = Array.isArray(arm.result?.compactionStats) ? arm.result.compactionStats : [];
  assert.ok(rawStats.some((stat) => stat.strategyName === "fold-llm"),
    `默认臂 compactionStats 里必须真有一条 strategyName="fold-llm"（缺省策略没跑成 fold-llm？）：${JSON.stringify(arm.stats)}`);
  assert.ok(rawStats.some((stat) => stat.foldSummary !== undefined),
    `默认臂 compactionStats 里没有 foldSummary ⇒ 摘要器那一发的结果状态没落账（摘要器没被调？）：${JSON.stringify(arm.stats)}`);

  // 判据 ② 摘要器请求数 ≥ 1：防「降级成统计摘要」蒙过关（降级也产块，块里也有锚点节）。
  assert.ok(arm.counts.summarizer >= 1,
    `摘要器一次都没被调用（默认策略跑成了统计摘要？）：counts=${JSON.stringify(arm.counts)}`
    + ` compactionStats=${JSON.stringify(arm.stats)}`);

  // 判据 ③ **已退役（issue #261127-19）**：原来钉「块里的锚点节逐字保住被折轮次的 TOK 标记，且没有编造」。
  // 锚点索引删掉后这个机制不存在了；被折轮次的逐字取回是 `recall_read` 的活（issue #896，离线全覆盖）。
  // 反过来这里也**不**去断言「块里没有 TOK 标记」：模型完全可以自己提到某个路径，那是它的自由，
  // 钉住会把一次合规输出判成红。

  // 隔离：不给 store ⇒ 真实 `~/.erix/transcripts` 下不许出现本次 runId 的产物。
  const realTranscript = join(process.env.HOME ?? homedir(), ".erix", "transcripts", "fold-default-real-619.jsonl");
  assert.equal(existsSync(realTranscript), false, `真实 ~/.erix/transcripts 下出现了本次 run 的账本：${realTranscript}`);

  console.log(`[619] PASS ① 详细日志行在场（非机械摘要）+ fold-llm 记 foldSummary ② 摘要器请求=${arm.counts.summarizer}`
    + ` ③ 已退役（锚点索引随 #261127-19 删除）`
    + `｜被折区间=${JSON.stringify(arm.foldedRoundRange)}`);
});

// ---------------------------------------------------------------------------
// 判据 ④：显式统计策略那一臂 ⇒ 摘要器 **0** 次（反向证：判据 ② 测的是真的）
// ---------------------------------------------------------------------------

test("真模型端点 e2e（统计臂反向证）：显式 fold-statistical ⇒ 统计块在但摘要器 0 次", {
  timeout: 10 * 60 * 1000,
}, async (t) => {
  const gate = await gateOrSkip(t);
  if (gate === undefined) return;

  // issue #925/#926：内置策略名收口到唯一一项 `fold-llm`，`fold-statistical` 不再是可选**名字**
  // （传名字会在 run 启动期抛 `context.strategy must be a strategy object or one of the built-in
  // names (fold-llm)`）。机械策略仍以**对象**形态可达，而这一臂要验的正是「统计折叠产出块、
  // 摘要器 0 次」这条引擎能力，所以这里传对象，不传名字。
  const arm = await runArm({
    runId: "fold-statistical-real-619",
    gate,
    strategy: createFoldStatisticalStrategy(),
  });
  reportArm("统计臂", arm, "fold-statistical");

  assertBlockPresent(arm, "统计臂");
  console.log("=== 统计臂折叠块原文 ===");
  console.log(arm.block);
  assert.equal(arm.block.includes(MECHANICAL_SUMMARY_MARK), true,
    `统计臂的块里没有统计摘要字样（${MECHANICAL_SUMMARY_MARK}）——统计策略没产块？块原文：${arm.block.slice(0, 400)}`);
  // `FOLD_SUMMARY_MARKER`（`【上下文折叠·v1·erix-9f6e2c】`）是统计摘要的**文本首行前缀**，#1027 改行表后
  // 它被盖在 `description` 里、不再是块首（块首固定是 `【历史层·v1】`），所以上面钉的是渲染后的机械摘要字样。
  assert.equal(arm.counts.summarizer, 0,
    `显式 fold-statistical 竟然调了摘要器 ${arm.counts.summarizer} 次 ⇒ 判据 ② 的计数口径不可信`);
  // copilot 验收 nit：原来这条只过滤「不是 fold-statistical 的」，空数组也能过 ⇒ 不能正面证明
  // 「统计臂的折叠记录里真的有一条 fold-statistical」。先正面钉一条，再钉「没有别的策略」。
  assert.ok(
    arm.stats.some((stat) => stat.strategy === "fold-statistical"),
    `统计臂的 compactionStats 里必须真有一条 strategy="fold-statistical"：${JSON.stringify(arm.stats)}`,
  );
  assert.deepEqual(
    arm.stats.map((stat) => stat.strategy).filter((name) => name !== undefined && name !== "fold-statistical"),
    [],
    `统计臂里混进了别的策略：${JSON.stringify(arm.stats)}`,
  );

  console.log(`[619] PASS ④ 统计臂：统计块在（机械摘要字样在场）+ 摘要器 0 次 + 折叠 ${arm.folds} 次全走 fold-statistical`);
});

// ---------------------------------------------------------------------------
// 判据 ⑤（issue #661 反转）：摘要器超时 1ms ⇒ 终局 `summarizer_failed`，没有降级替代物
// ---------------------------------------------------------------------------

test("真模型端点 e2e（失败路）：摘要器超时 1ms ⇒ 终局 summarizer_failed（kind=timeout），块里没有降级标记", {
  timeout: 10 * 60 * 1000,
}, async (t) => {
  const gate = await gateOrSkip(t);
  if (gate === undefined) return;

  const arm = await runArm({
    runId: "fold-summarizer-failed-real-661",
    gate,
    summarizerTimeoutMs: 1,
  });
  reportArm("失败臂", arm, "引擎内置 fold-llm（缺省，summarizerTimeoutMs=1）");

  // 判据 ⑤-a（#661 反转）：失败是**终局错误**，不是「块里多一段降级标记、run 照常收尾」。
  // 改前这三条断的是 `DEGRADE_PATTERN` 在场 + `termination.reason === "end_turn"` +
  // 账上 `degradeKind === "timeout"`；现在那条替代物不存在，所以方向反过来。
  const failure = arm.failure;
  assert.notEqual(failure, undefined,
    `摘要器超时必须让 run 以异常收尾（issue #661）。实测 termination=${JSON.stringify(arm.result?.termination)}`
    + `、块=${JSON.stringify(String(arm.block ?? "").slice(0, 300))}——块在 = 旋钮没生效或降级路径又回来了。`);
  assert.equal(failure.code, "summarizer_failed",
    `终局异常的 code 必须是 summarizer_failed（实测 ${String(failure.code)}）：${failure.message}`);
  assert.equal(failure.details?.kind, "timeout",
    `超时旋钮（folding.context.summarizerTimeoutMs=1）必须归因到 timeout（实测 ${String(failure.details?.kind)}）`
    + `：${failure.message}`);
  assert.equal(failure.termination?.reason, "failed",
    `摘要器失败必须以 failed 收尾：termination=${JSON.stringify(failure.termination)}`);

  // 判据 ⑤-b（反向锁）：被 #661 删掉的那条降级前言**不许**出现，而且失败的这一折连块都不许折出来
  // （「什么都没应用」）。两条一起断：只断正则不在场，可能只是「块根本没取到」。
  assert.equal(arm.block, undefined,
    `失败那一折不许折出块（#661：无 foldedFacts / 无 compactionStats / 无事件）：${String(arm.block).slice(0, 400)}`);
  assert.equal(DEGRADE_PATTERN.test(arm.block ?? ""), false,
    `块里出现了被删掉的降级标记（#661 后这个形状不存在）：${String(arm.block).slice(0, 400)}`);
  assert.equal(arm.folds, 0,
    `失败的这一折不许走完折叠钩子（实测 folds=${arm.folds}）——说明失败被吞了`);

  console.log(`[619] PASS ⑤ 超时 1ms ⇒ ${failure.code}/${String(failure.details?.kind)}`
    + `（errorCode=${String(failure.errorCode)}）→ termination=${String(failure.termination?.reason)}`
    + `｜块未生成（folds=${arm.folds}）+ 无降级标记`);
});
