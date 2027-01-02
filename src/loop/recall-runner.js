// @ts-check
// issue #896 §3-C：单发**回忆调用**单元（仿 judge-runner，但语义只加不减）。
//
// 六条纪律逐字照 `src/loop/judge-runner.js`：
//   · **单发**：一次 provider 调用，无工具、无轮次；
//   · `maxTokens` 硬顶（常量缺省 1024，与 judge 同量级）、`temperature: 0`；
//   · 超时错误码 `recall_timeout`；
//   · 用量 `trackLatest: false` + `account: "engine"`（回忆调用同 judge 是引擎自发起 ⇒ 只进
//     engine 桶、不进模型轮账）；
//   · **不反向 import orchestrator**：run 作用域的东西（`recallProviderPort` / `signal` /
//     `addUsage` / `awaitWithAbort`）全部由调用方**每次调用**经 `deps` 显式传入；
//   · **不是公共导出面**：不被 `src/index.js` 再导出，只被 orchestrator 内部 import。
//
// 与 judge 的唯一语义差异：回忆端口**没有主 provider 兜底**——宿主不提供 `recallProvider`
// ⇒ 该能力**不可用**（返回 `{available:false}`，不抛、不静默降级）。这是 §3-C 的设计点，
// 不是缺陷：回忆是可选增强，缺了它主流程照常跑，但绝不能悄悄拿主 provider 凑数。

import { createHash } from "node:crypto";
// issue #1311：模型可控 pattern 的匹配判据合并到 `src/tools/pattern-matcher.js`（旧版本文件里
// 抄了第二遍），正则的 `exec` 改走 worker + 硬超时。pattern-matcher 不 import 任何 loop/tools 模块，
// 无循环依赖。
import { compilePatternMatcher } from "../tools/pattern-matcher.js";
import { blocksFor, textFromBlocks } from "./messages.js";

/** `maxTokens` 硬顶：与 judge 同量级（只输出一段 JSON，过大纯浪费）。 */
export const RECALL_MAX_TOKENS = 1024;
/** 每条指纹切片的字节上限（≤2 KiB，§3-C）。 */
export const RECALL_MAX_EVIDENCE_BYTES = 2048;

/**
 * 取一折的**归档正文**（§3-C：只认 `foldedFacts.text` / `.increment`，不是 `compactionStats`——
 * `title`/`description` 只活在 `foldedFacts` 上，#931 实测）。
 * @param {any} fold
 * @returns {string}
 */
function archivedBody(fold) {
  if (typeof fold?.text === "string") return fold.text;
  const inc = fold?.increment;
  if (typeof inc === "string") return inc;
  if (typeof inc?.text === "string") return inc.text;
  return "";
}

/**
 * 把正文切成**不超过 `maxBytes` 字节**的前缀，切在 Unicode 码点边界（绝不切在半截多字节序列上，
 * 否则 UTF-8 重算字节会错）。返回切片与其字节数。
 *
 * fix-261201-03：证据单元改由**指针区间**决定（见 `evidenceRefForPointer`），不再按行取前缀 ⇒ 本函数
 * 只保留给「按字节上限裁一段前缀」这一口径本身（超限判定仍用 `RECALL_MAX_EVIDENCE_BYTES`）。
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ slice: string, bytes: number }}
 */
export function prefixWithinBytes(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { slice: text, bytes: Buffer.byteLength(text, "utf8") };
  let slice = "";
  let bytes = 0;
  for (const ch of text) {
    const next = Buffer.byteLength(ch, "utf8");
    if (bytes + next > maxBytes) break;
    slice += ch;
    bytes += next;
  }
  return { slice, bytes };
}

/**
 * 对**切片原文**（UTF-8 字节）算 sha256（§3-C 指纹口径：不是 hash JSON、不是 hash title）。
 * @param {string} slice
 * @returns {string}
 */
export function sha256Hex(slice) {
  return createHash("sha256").update(slice, "utf8").digest("hex");
}

/**
 * 粗略 token 估算（不依赖真实 tokenizer，保守偏少估算 ⇒ 只在"确定装不下"时才截断，
 * provider 真装不下会报错，按 #996 口径传出去）。规则：
 *   · CJK 及全角（cp ≥ 0x2E80）：1 token/char
 *   · ASCII：0.25 token/char
 *   · 其他（拉丁扩展、希腊、西里尔等）：0.4 token/char
 * fix-261201-03：导出给测试用——判据「请求总估算 ≤ 声明窗口」必须与引擎同口径估算，不许在测试里另抄一份。
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  let tokens = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2E80) tokens += 1;
    else if (cp <= 0x7F) tokens += 0.25;
    else tokens += 0.4;
  }
  return Math.ceil(tokens);
}

/**
 * 固定的纪律文案（视野提示词）。
 * fix-261201-03（copilot 复审 PR #1024 阻塞①）：视野是全文，而可回验的证据单元只有 2 KiB ⇒ 「只许指」
 * 必须说清**指到哪才算数**：指针给行身份 + 该行正文内的字符区间，且这段 ≤ 2048 字节才可回验。
 */
const DISCIPLINE_TEXT =
  "纪律：只许在已装入的可见正文内作答；可见范围外一律说「未装入/可见范围内未见」并说明还需要哪一轮/哪个关键词，禁止断言「不存在」「未出现」。"
  + "每条答案必须给指针 {round, row_key, msg_seq, charRange:[start,end]}：round/row_key/msg_seq 照抄段首标注的行身份（只有已装入的行可指），"
  + "charRange 是**该行正文内**的字符下标（含 start、不含 end，end 不得超过段首标注的正文长度），且这段的 UTF-8 字节数不得超过 2048 字节"
  + "——越界或超过 2048 字节的指针会被作废，不生成可回验的证据。";

/** 固定的 system 提示词（fix-261201-03：把指针形状与 2 KiB 可回验上限一并写进纪律，与用户侧同一口径）。 */
export const RECALL_SYSTEM_PROMPT =
  "你是回忆检索器，只在给定归档正文里找证据。只输出 JSON：{answer, pointers:[{round, row_key, msg_seq, charRange:[start,end]}], uncertain}。"
  + DISCIPLINE_TEXT;

/**
 * issue #1025 / 261202-08（subagent + grep）→ 261202-09：**原生 tool calling**。
 * 子模型用**原生工具调用**（不是 JSON 文本协议）访问两个工具——**grep 是主路，slice 是兜底**：
 * 先用题面能想到的抓手（实体名 / 错误码 / 日期 / 数字 / 中文关键词）调 `grep`，命中才读命中附近原文；
 * 不够就换 pattern 再 `grep`；**先用 `grep` 至少试一次；确实没抓手（或命中不足以回答）时可以改用 `slice` 顺序读**。
 * **终态 = 不再调用工具**：用一句话给答案，
 * 并在文本里附 `{answer, refs:[...]}`（引擎此刻才用 `extractJsonObject` 抽这一处；抽不出 ⇒ `parse_failed`，
 * 绝不把散文当答案）。为什么终态选「文本 JSON」而不是「再来一个 answer 工具」：判据把终态定义为
 * 「无 `tool_use` + 文本含 `{answer, refs}`」，且旧故障是「每一轮（连工具调用都算）都要吐文本 JSON」——
 * 现在工具调用走原生通道，只剩最后一轮需要文本结构，`extractJsonObject` 足以兜住散文前缀，风险面大幅缩小。
 * 纪律与指针口径**逐字沿用** `DISCIPLINE_TEXT`：`refs` 就是旧协议的指针形状，引擎在**原文**上重算
 * sha256 命中——不命中即作废；**只能引用本轮真的读过（grep 命中或 slice 读到）的轮**。
 */
/**
 * 261202-13：**扫描模式**（实验）——只给 `slice`、不给 `grep`。
 *
 * 为什么需要它：缺省子循环是「grep 优先，先用 grep 至少试一次、确实没抓手（或命中不足以回答）
 * 才退 slice」。但归档里噪声很多时 grep **永远不会** no_match，于是兜底 slice 在实测里
 * 几乎从不触发 ⇒ 「顺序读全部」这条路
 * 在实测里从未被执行过。本模式强制走它，用来测「读到原文之后模型能不能认出答案」。
 *
 * 不是产品模式，是测量开关：`context.recallScanOnly === true` 才生效。
 */
export const RECALL_SCAN_SYSTEM_PROMPT =
  "你是回忆子代理，只能按轮区间顺序读取归档正文，不能检索。"
  + "每次用 `slice` 读一段（区间由你决定，读过的轮不要重复读），读到的片段会带轮号与行身份。"
  + "读到足以回答问题的证据就停：用一段话给出答案，并在同一段里给出 JSON 证据 "
  + '{answer:"…", refs:[{round,row_key,msg_seq,charRange:[start,end]}]}。'
  + "refs 只能引用你**真的读过**的行。找不到就明确说找不到，不要编。";

/** 扫描模式下可用的工具：只有 slice。 */

export const RECALL_SUBAGENT_SYSTEM_PROMPT =
  "你是回忆子代理，只能在引擎提供的工具结果里找证据，不得凭记忆编造（没真的执行过工具就别声称「从结果来看」）。你有两个工具，**grep 是主路，slice 是兜底**："
  + "先用题面能想到的抓手（实体名 / 错误码 / 日期 / 数字 / 中文关键词）调用 `grep` 工具；命中就只读命中附近原文判够不够；"
  + "不够就换 pattern 再 `grep`；先用 `grep` 至少试一次；确实没抓手（或命中不足以回答）时可以改用 `slice` 顺序读"
  + "（引擎强制这条不变式：还没 `grep` 过一次就调 `slice` 会被挡回，不执行也不计数）。"
  + "判够了就**停止调用工具**，用一句话给出答案，并在最后附一个 JSON 对象："
  + "{answer:\"...\", refs:[{round, row_key, msg_seq, charRange:[start,end]}]}（判定不够时加 sufficient:false 并说明还缺什么）。"
  + "refs 只能引用你**真的被展示过的那一段**：grep 只展示了命中片段（charRange 就是那段），slice 展示整行；"
  + "charRange 照抄工具结果里给你的标签，不许比它宽（引用没展示过的片段会被引擎拒收）。"
  + "每条答案都有可回验证据就立即停，不要再读。"
  + DISCIPLINE_TEXT;

/**
 * 261202-09：子循环暴露给模型的**原生工具声明**（canonical 形状 `{name, description, inputSchema}`，
 * provider 侧 `canonicalToolsToOpenAI` 会转成 OpenAI 的 `{type:"function", function:{...}}` 并按名字排序，
 * 故这里**不要**自己写 `type:"function"`）。形状照 `recall.js` 的 `recall_read`（`type:"object"` + `properties`）。
 * `acc` 是跨轮「已找到 / 还缺什么」累加器（引擎限长），挂在工具入参上随调用携带。
 */
export const RECALL_SUBAGENT_TOOLS = [
  {
    name: "grep",
    description:
      "在已装入的归档正文里做确定性检索（默认子串；pattern 含正则元字符时按正则、非法回落子串）。"
      + "返回每条命中的行身份 {round_no,row_key,msg_seq,charRange:[start,end],excerpt}——refs 照抄这些标签。"
      + "主路工具：先想抓手再 grep，命中不够就换 pattern 再 grep。只展示命中片段（外加左右各 40 字上下文 excerpt），"
      + "refs 的 charRange 只能落在命中的那段里。正则没跑完会返回 `→ timeout` 而不是 no_match（那代表尚未搜完，"
      + "请换更简单的 pattern 或直接给子串）。",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, description: "检索词；含 . * + ? ( ) [ ] { } | ^ $ \\ 时按正则，否则按子串" },
        acc: { type: "string", description: "跨轮累加器「已找到 / 还缺什么」（可选，引擎会限长）" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "slice",
    description:
      "兜底工具：按轮区间 [fromRound, toRound]（含端点）顺序读回正文，每片段带行身份标签与 charRange=[0,正文长度]。"
      + "先用 `grep` 至少试一次；确实没抓手（或命中不足以回答）时可以改用 `slice` 顺序读；还没 `grep` 过一次就调它会被引擎挡回。"
      + "整段结果会截到 sliceTokens token（截断时带截断标记）；超长时改用更窄轮区间或 grep。",
    inputSchema: {
      type: "object",
      properties: {
        fromRound: { type: "integer", description: "区间下界（含端点）" },
        toRound: { type: "integer", description: "区间上界（含端点）" },
        acc: { type: "string", description: "跨轮累加器「已找到 / 还缺什么」（可选，引擎会限长）" },
      },
      required: ["fromRound", "toRound"],
      additionalProperties: false,
    },
  },
];

/** 扫描模式下可用的工具：只有 slice（261202-13 实验）。 */
export const RECALL_SCAN_TOOLS = RECALL_SUBAGENT_TOOLS.filter((t) => t.name === "slice");


/**
 * 261202-09：子循环执行工具后回给模型的 `tool_result` 块（canonical 形状）。
 * 包成工厂而非就地 `push({ type: ... })`：一是 DRY，二是让调用点不以 `{ type:` 开场（与 event-tier
 * 守卫对齐：content block 的 `type` 是块类型、不是事件名，不应被当作发射点）。
 * @param {any} id 对应 tool_use 的 id
 * @param {string} content 工具结果正文
 * @param {boolean} [isError]
 */
function subToolResultBlock(id, content, isError) {
  return {
    type: "tool_result",
    tool_use_id: id,
    content,
    ...(isError ? { is_error: true } : {}),
  };
}

/** 段间分隔符（计入预算，旧版手抄的「约 2 tokens」改成按同一口径实算）。 */
const SEGMENT_SEPARATOR = "\n\n---\n\n";

/**
 * 段首的**行身份头**（fix-261201-03）：ref 不再按行预生成 ⇒ 模型必须能报出精确指针，而指针的三个
 * 行身份分量与「该行有多长」（charRange 的上界）都得在请求里明给。不写这些，“指针驱动”就无法执行。
 * @param {{ round_no: number, row_key: string, msg_seq: number, body: string }} line
 * @returns {string}
 */
function lineIdentityHeader(line) {
  return `[行身份 round_no=${line.round_no} row_key=${line.row_key} msg_seq=${line.msg_seq}`
    + ` 正文长度=${line.body.length} 字符]`;
}

/**
 * 未装入通知。copilot 复审 PR #1024 阻塞②：逐项必须给 **`round_no` + `row_key` + `msg_seq`**——
 * 只给轮号与 `msg_seq` 时，同轮同 `msg_seq` 有歧义就无法指出是哪一行被丢（`row_key` 才是行身份）。
 * 这段文本由调用方计入窗口预算（见 `buildRecallRequest` 的定点迭代）。
 * @param {Array<{ round_no: number, row_key: string, msg_seq: number }>} dropped
 * @returns {string}
 */
export const NOTICE_MAX_LISTED_ROWS = 8;

function truncationNoticeOf(dropped) {
  if (dropped.length === 0) return "";
  // 列表**有上限**（copilot 复审 PR #1024 阻塞②后半）：被丢行很多时，逐项列出会让**通知本身**
  // 顶爆窗口 ⇒「丢更多行 ⇒ 通知更长 ⇒ 更装不下」没有尽头。上限 +「另有 N 行」让通知代价对
  // dropped 单调且**有界**，定点迭代才真的收敛。
  const listed = dropped.slice(0, NOTICE_MAX_LISTED_ROWS);
  const rest = dropped.length - listed.length;
  const restNote = rest > 0 ? `，另有 ${rest} 行未装入（行身份略，可按轮号用 recall_read 检索）` : "";
  return "\n[以下内容未装入可见范围："
    + listed.map((l) => `round ${l.round_no} (row_key ${l.row_key}, msg_seq ${l.msg_seq})`).join("、")
    + restNote
    + "。指针只能指上面已装入的行（未装入的行不生成可回验证据）；若答案在其中，只许说「未装入/可见范围内未见」，"
    + "可用 recall_read({pattern, fromRound, toRound}) 在全文检索。]\n";
}

/**
 * 组装单发回忆请求。`folds` 里每一折只贡献它的**归档正文**（完整全文），拼成 user 文本；
 * 未被传进来的折（诱饵）不会出现在请求里。
 *
 * fix-261201-03（copilot 复审 PR #1024 阻塞①）：**本函数不再预生成 evidence ref**。
 * 旧版按行取前 2 KiB 算指纹并把全文交给模型 ⇒ 指针可以指到那 2 KiB 之外，而 `recall_read({evidenceRef})`
 * 验的是无关前缀；且被预算丢弃的折也已拿到 ref（筛选只看轮号）。现在：请求正文里每段前置**行身份**
 * （`round_no` + `row_key` + `msg_seq` + 正文长度），模型回指针 `{round, row_key, msg_seq, charRange}`，
 * 引擎再按指针区间在原文上切片生成 ref（`evidenceRefForPointer`）——未装入的行不在返回的 `lines` 里，
 * 因而**不生成 ref、也不能被指针命中**。
 *
 * fix-261201-01：视野 = 全文（不截断）；RECALL_MAX_EVIDENCE_BYTES 只约束**证据单元**上界。
 * 宿主声明了 `contextWindowTokens` ⇒ 按它算预算（**含未装入通知本身与行身份头**），装不下则整行不装入
 * 并明说哪一行未装入；未声明 ⇒ 不截断，provider 装不下会报错（按 #996 口径把失败传出去）。
 * 典型触发场景：宿主从 1M 窗口模型换到 256k 窗口模型，而归档正文是按 1M 攒的。
 *
 * 行身份口径（issue #261127-15：**行主键**）：`round_no` + `row_key` + `msg_seq` ——稳定消息地址
 * （定义在 `src/store/message-rows.js` 的 `messageRowPosition`，由调用方从 `store.load()` 的消息上读出
 * 后透传）：消息行取行上的 `seq`、轮载体行取该消息在该行自己 `messages` 里的下标，两者都是行上的
 * 不可变位置 ⇒ 消息行被 `store.load()` 折进轮载体后地址仍同一个值（折行时已 stamp 上消息）。
 * @param {string} question
 * @param {any[]} folds
 * @param {{ contextWindowTokens?: number }} [opts]
 * @returns {{ text: string, notice: string, lines: Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>, dropped: Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>, overBudget?: { contextWindowTokens: number, requiredTokens: number } }}
 */
export function buildRecallRequest(question, folds, opts) {
  /**
   * 本次候选的每一**行**（行身份 + 全文正文）。fix-261201-03：这里**不再预生成 evidence ref**
   * ——旧版按行取前 2 KiB 算指纹，而模型的指针**不受那个区间约束** ⇒ 指针可以指到 2 KiB 之后的事实，
   * 而 `recall_read({evidenceRef})` 验到的是无关前缀 ⇒ 「指过的内容根本没被核验」。现在 ref 只由指针生成。
   * @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>}
   */
  const lines = [];

  for (const fold of folds ?? []) {
    // 行主键（issue #261127-15）：地址由调用方（有全轮消息的 recall_ask）按 `messageRowPosition`
    // 的口径算好透传；取不到稳定位置的折不会到这里（生成侧已跳过不可寻址的消息）。
    // `row_key` 是行身份（同一轮里可能有多条带正文的行 ⇒ 只靠 `msg_seq` 会撞号，见
    // `src/store/message-rows.js` 的 `positionOfRowMessage`）。
    lines.push({
      round_no: Number.isInteger(fold?.round_no) ? fold.round_no : 0,
      row_key: typeof fold?.row_key === "string" ? fold.row_key : "",
      msg_seq: Number.isInteger(fold?.msg_seq) ? fold.msg_seq : -1,
      body: archivedBody(fold),
    });
  }

  const HEADER_LINE =
    "以下是可回忆的归档正文（每段是一条消息行的完整原文，段首一行是它的行身份，只许指不许说）。";

  /**
   * 把「已装入的行 + 未装入的行」拼成最终请求正文。抽成一个函数是因为预算迭代要反复重拼：
   * **通知本身也占正文位置**，丢得越多 ⇒ 通知越长 ⇒ 能装的正文越少。
   */
  const assemble = (
    /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} */ kept,
    /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} */ dropped,
  ) => {
    // `noticeCompact`：降档到最小形态——不带逐行列表，但**保留轮号区间**（列表有上限之后仍可能装不下）。
    const droppedRounds = dropped.map((l) => l.round_no).filter((n) => Number.isInteger(n));
    // 与完整形态同口径（`round N`），单轮不写成 `3–3`：两种形态的措辞要能被同一条断言识别。
    const compactRange = droppedRounds.length === 0
      ? "?"
      : (Math.min(...droppedRounds) === Math.max(...droppedRounds)
        ? `round ${Math.min(...droppedRounds)}`
        : `round ${Math.min(...droppedRounds)}–${Math.max(...droppedRounds)}`);
    const notice = noticeCompact && dropped.length > 0
      // 降档**必须保住「可按轮号检索」这条可执行性**：只报条数等于把「哪几轮没装入」这个唯一
      // 可用于构造 `fromRound/toRound` 的信息也删了（copilot 复审阻塞②要求的正是「不只报数量」）。
      // 所以最小形态给**轮号区间**（几十字节），行身份才略。
      ? `\n[以下内容未装入可见范围：${compactRange}（共 ${dropped.length} 行，行身份略，逐行列表本身装不下）。指针只能指上面已装入的行；若答案在其中，可用 recall_read({pattern, fromRound, toRound}) 在全文检索。]\n`
      : truncationNoticeOf(dropped);
    const text = [
      "问题：",
      question ?? "",
      "",
      HEADER_LINE,
      DISCIPLINE_TEXT + "\n",
      kept.map((l) => lineIdentityHeader(l) + "\n" + l.body).join(SEGMENT_SEPARATOR),
      notice,
    ].join("\n");
    return { text, notice };
  };

  // fix-261201-01：视野 = 全文（不截断）。fix-261201-03：每段前置行身份头，让模型**能**给出精确指针。
  // 宿主声明了 `contextWindowTokens` ⇒ 按它算预算，装不下则整行不装入并明说；未声明 ⇒ 不截断。
  const contextWindowTokens = opts?.contextWindowTokens;

  /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} */
  let kept = lines;
  /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} */
  let dropped = [];

  let noticeCompact = false;

  if (contextWindowTokens !== undefined && contextWindowTokens !== null) {
    // 固定开销 = system + （问题 + 抬头 + 纪律） + 输出保留。
    const overheadTokens = estimateTokens(RECALL_SYSTEM_PROMPT)
      + estimateTokens(["问题：", question ?? "", "", HEADER_LINE, DISCIPLINE_TEXT + "\n"].join("\n"))
      + RECALL_MAX_TOKENS;
    const bodyBudget = contextWindowTokens - overheadTokens;
    const separatorCost = estimateTokens(SEGMENT_SEPARATOR);
    // 每段 = 行身份头 + "\n" + 全文正文（行身份头也占预算，不记它等于少算 ⇒ 顶超）。
    const segmentCost = (
      /** @type {{ round_no: number, row_key: string, msg_seq: number, body: string }} */ l,
    ) => estimateTokens(lineIdentityHeader(l)) + 1 + estimateTokens(l.body);
    // **通知文本本身计入预算**（copilot 复审 PR #1024 阻塞②）：先算通知、再算能装多少正文。
    const noticeCost = (
      /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} */ d,
    ) => (d.length === 0 ? 0 : 1 + estimateTokens(truncationNoticeOf(d)));

    const fillWithin = (
      /** @type {number} */ budget,
    ) => {
      /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} */
      const keptLines = [];
      /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} */
      const droppedLines = [];
      let accumulated = 0;
      for (const line of lines) {
        const sep = keptLines.length > 0 ? separatorCost : 0;
        const cost = segmentCost(line);
        if (accumulated + sep + cost > budget) {
          droppedLines.push(line);
        } else {
          accumulated += sep + cost;
          keptLines.push(line);
        }
      }
      return { keptLines, droppedLines };
    };

    // 定点迭代：被丢集合 ⇒ 通知长度 ⇒ 可用预算 ⇒ 新的被丢集合。被丢集合单调只增、上界是全部行
    // ⇒ 最多 `lines.length + 1` 轮收敛（不需要迭代次数“猜”得对，不收敛也会停）。
    kept = [];
    dropped = [];
    for (let iteration = 0; iteration <= lines.length; iteration += 1) {
      const filled = fillWithin(bodyBudget - noticeCost(dropped));
      const stable = filled.droppedLines.length === dropped.length
        && filled.droppedLines.every((d, i) => d === dropped[i]);
      kept = filled.keptLines;
      dropped = filled.droppedLines;
      if (stable) break;
    }

    // 安全网（copilot 复审 PR #1024 阻塞②）：**不再以 `kept.length > 0` 为条件**——把行全丢光
    // 之后**通知自己**仍可能顶爆窗口。逐级降档：① 还有行 ⇒ 再丢一行；② 行丢光了 ⇒ 通知降到
    // 最小形态（不带逐行列表）；③ 连最小通知都装不下 ⇒ **不发**（返回 overBudget，由调用方明说
    // 「声明的窗口连指令都放不下」），绝不发出超预算请求。
    const totalTokens = () => estimateTokens(RECALL_SYSTEM_PROMPT)
      + estimateTokens(assemble(kept, dropped).text)
      + RECALL_MAX_TOKENS;
    while (totalTokens() > contextWindowTokens && kept.length > 0) {
      dropped = [...dropped, /** @type {any} */ (kept.pop())];
    }
    // 降档：先把通知缩成最小形态（只有**有行被丢**时才谈得上「通知」）。
    if (totalTokens() > contextWindowTokens && dropped.length > 0) {
      noticeCompact = true;
    }
    // 收尾判定**不许以 `dropped.length > 0` 为条件**（copilot 复审 PR #1024 阻塞②第三轮）：
    // 没有任何账本行（`folds = []`）时 `dropped` 恒空，但**固定开销本身**就可能超窗口
    // （system + 输出保留 + 问题/抬头/纪律 ≈1524）。这时同样不许发请求。
    if (totalTokens() > contextWindowTokens) {
      return {
        text: "",
        notice: "",
        lines: [],
        dropped,
        overBudget: { contextWindowTokens, requiredTokens: totalTokens() },
      };
    }
  }

  const { text, notice } = assemble(kept, dropped);

  // 返回里 `lines` 是**本次实际装入视野的行**（只有它们能被指针命中，见 `evidenceRefForPointer`）；
  // `dropped` 是未装入的行（它们不生成 ref、也不能被指针命中）。
  return { text, notice, lines: kept, dropped };
}

/**
 * 按**指针的 charRange** 在账本原文（该行正文）上切一段，生成一个 evidence ref。
 *
 * 为什么是指针驱动（copilot 复审 PR #1024 阻塞①）：视野改成全文后，模型看得到的比旧版多得多，
 * 如果 ref 仍按行预生成前 2 KiB，指针就能指到 ref 覆盖不到的地方 ⇒ 「指针 + 可回验」契约断了。
 * 现在反过来：以指针的区间为准在原文上切 ⇒ `sha256` / `bytes` / `charRange` 全是**指针所指那段**的，
 * `recall_read({evidenceRef})` 验的就是指针指的那段（逐字可回验）。
 *
 * 作废（不生成 ref）的三种情形，原因原样带到返回里：
 *   1. 行身份 `(round, row_key, msg_seq)` 没命中**本次装入视野的行**（被截断未装入、或行身份不存在）；
 *   2. `charRange` 越出该行正文（旧版只筛轮号 ⇒ 指到同一轮另一行也算命中，那个洞就在这里堵）；
 *   3. 切片的 UTF-8 字节数 > `RECALL_MAX_EVIDENCE_BYTES`（账本上回验不了 ⇒ 宁可作废）。
 *
 * `charRange` 单位与旧版一致：JS 字符串（UTF-16 下标）的 `[start, end)`；recall_read 在同一行主键
 * 定位出的整段正文上按同样下标切片，两侧口径一致才能比对 sha256。
 *
 * @param {{ round?: number, row_key?: string, msg_seq?: number, charRange?: [number, number] }} pointer
 * @param {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} loadedLines `buildRecallRequest` 返回的 `lines`（只含已装入视野的行）
 * @returns {{ ref: { round_no: number, row_key: string, msg_seq: number, charRange: [number, number], sha256: string, bytes: number } | null, reason: string | null }}
 */
export function evidenceRefForPointer(pointer, loadedLines) {
  const round = pointer?.round;
  const row_key = pointer?.row_key;
  const msg_seq = pointer?.msg_seq;
  // 筛选判据 = **行身份 + 区间重叠**（旧版是「轮号重叠」）：三元组全等才算命中一行，而可回验区间
  // 就是下一段的 charRange 本身。未装入的折不在 `loadedLines` 里 ⇒ 自然不可被命中。
  const line = (loadedLines ?? []).find((l) => l.round_no === round
    && l.row_key === row_key
    && l.msg_seq === msg_seq);
  if (line === undefined) {
    return {
      ref: null,
      reason: `指针的行身份 (round=${round}, row_key=${row_key}, msg_seq=${msg_seq}) 没命中本次装入视野的任何一行`
        + "（被截断未装入，或行身份不存在）",
    };
  }
  const range = pointer?.charRange;
  if (!Array.isArray(range) || range.length !== 2 || !Number.isInteger(range[0]) || !Number.isInteger(range[1])) {
    return { ref: null, reason: "指针的 charRange 必须是两个整数的数组 [start, end]" };
  }
  const start = range[0];
  const end = range[1];
  if (start < 0 || end <= start || end > line.body.length) {
    return {
      ref: null,
      reason: `指针范围越界：charRange [${start}, ${end}] 必须落在该行正文 [0, ${line.body.length}] 内且 end > start`,
    };
  }
  // #1156 复审 A：行带 unit 边界时，`charRange` 必须整段落在**同一个 unit** 内——跨 unit 的区间是从
  // `join("")` 合成串上切出来的，不是任何原始块的切片（sha256 能对上也不等于证据可追溯）。
  // 行不带 `unitRanges`（pointers 协议的 lines、手造 folds）⇒ 保持原样。
  const units = usableUnitRanges(line);
  if (units !== null && !units.some(([a, b]) => start >= a && end <= b)) {
    return {
      ref: null,
      reason: `指针范围跨了原文 unit 边界：charRange [${start}, ${end}] 必须整个落在同一个 unit 内`
        + `（该行可用 unit：${units.length === 0 ? "无" : units.map(([a, b]) => `[${a},${b}]`).join(" ")}）`,
    };
  }
  const slice = line.body.slice(start, end);
  const bytes = Buffer.byteLength(slice, "utf8");
  if (bytes > RECALL_MAX_EVIDENCE_BYTES) {
    return {
      ref: null,
      reason: `指针范围超过可回验上限：切片 ${bytes} 字节 > ${RECALL_MAX_EVIDENCE_BYTES} 字节上限 ⇒ 该指针作废，不生成 ref`,
    };
  }
  return {
    ref: {
      round_no: line.round_no,
      row_key: line.row_key,
      msg_seq: line.msg_seq,
      charRange: /** @type {[number, number]} */ ([start, end]),
      sha256: sha256Hex(slice),
      bytes,
    },
    reason: null,
  };
}

/**
 * 把模型给的**全部**指针过一遍 `evidenceRefForPointer`：合法的成 ref，作废的带着原因交出去。
 * 同一定位（行主键 + 区间）重复指只算一条 ref。
 *
 * @param {Array<any>|undefined} pointers `parseRecallDecision` 产出的指针
 * @param {Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>} loadedLines 本次装入视野的行
 * @returns {{ refs: Array<{ round_no: number, row_key: string, msg_seq: number, charRange: [number, number], sha256: string, bytes: number }>, rejected: Array<{ pointer: any, reason: string }> }}
 */
export function buildEvidenceForPointers(pointers, loadedLines) {
  /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, charRange: [number, number], sha256: string, bytes: number }>} */
  const refs = [];
  /** @type {Array<{ pointer: any, reason: string }>} */
  const rejected = [];
  const seen = new Set();
  for (const pointer of pointers ?? []) {
    const { ref, reason } = evidenceRefForPointer(pointer, loadedLines);
    if (ref === null || ref === undefined) {
      rejected.push({ pointer, reason: reason ?? "指针作废" });
      continue;
    }
    const key = `${ref.round_no}|${ref.row_key}|${ref.msg_seq}|${ref.charRange[0]}|${ref.charRange[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return { refs, rejected };
}

/**
 * 解析回忆响应：`{answer, pointers[], uncertain}`。解析不出合法 JSON 时保守回落
 * （`answer` 用原始文本、`pointers=[]`、`uncertain=true`——宁可说不确定，不许假装笃定）。
 *
 * 指针形状（fix-261201-03，copilot 复审 PR #1024 阻塞①）：`{round, row_key, msg_seq, charRange}`——
 * 行身份三分量与 ref 侧同名同口径（ref 侧叫 `round_no`，pointer 侧的 `round` 是模型输出、名字不变）。
 * 旧的 `{round, messageIndex, charRange}` 不再接受：只有轮号与轮内下标的指针**定不到行**（同轮可以有多条
 * 带正文的行），而定不到行就生成不了可回验的 ref ⇒ 这类指针在 `evidenceRefForPointer` 里作废。
 * @param {string} rawText
 * @returns {{ answer: string, pointers: Array<{ round: number, row_key: string, msg_seq: number, charRange: [number, number] }>, uncertain: boolean }}
 */
export function parseRecallDecision(rawText) {
  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== "object") {
    return { answer: rawText, pointers: [], uncertain: true };
  }
  const answer = typeof parsed.answer === "string" ? parsed.answer : "";
  const pointers = Array.isArray(parsed.pointers)
    ? parsed.pointers
      .filter((/** @type {any} */ p) => p && typeof p === "object" && Array.isArray(p.charRange))
      .map((/** @type {any} */ p) => ({
        round: Number.isInteger(p.round) ? p.round : 0,
        // 行身份分量：缺 `row_key` / `msg_seq` 的旧形状指针这里不拒（留在返回里给模型看），
        // 但在 `evidenceRefForPointer` 里命不中行 ⇒ 作废并给出原因。
        row_key: typeof p.row_key === "string" ? p.row_key : "",
        msg_seq: Number.isInteger(p.msg_seq) ? p.msg_seq : -1,
        charRange: /** @type {[number, number]} */ ([p.charRange[0], p.charRange[1]]),
      }))
    : [];
  const uncertain = typeof parsed.uncertain === "boolean" ? parsed.uncertain : true;
  return { answer, pointers, uncertain };
}

/**
 * run 作用域依赖（全部在调用点读，同 judge）。
 * @param {{
 *   recallProviderPort: any,
 *   signal?: any,
 *   addUsage: (response: any, round: number | undefined, opts: { trackLatest: boolean, account: string }) => void,
 *   awaitWithAbort: (promise: Promise<any>) => Promise<any>,
 *   timeoutMs?: number,
 *   contextWindowTokens?: number,
 * }} deps
 * @param {{ question: string, folds: any[], protocol?: string }} input
 * @returns {Promise<any>}
 */
export async function recallOnce(deps, { question, folds, protocol = "pointers" }) {
  const { recallProviderPort, contextWindowTokens } = deps;

  // 端口优先，且**没有主 provider 兜底**：不提供 ⇒ 不可用（不抛、不降级）。
  const evaluator = recallProviderPort;
  if (evaluator === undefined || evaluator === null) {
    return { available: false, reason: "recallProvider 未提供：回忆能力不可用（不是降级）" };
  }

  // issue #261202-08：单发指针协议是本函数的**唯一/缺省**路径（逐字不变）；
  // 子循环（subagent + grep）不再走这里，改由 `runRecallSubagent` 承接（见 recall-ask.js 的 protocol 分发）。

  const built = buildRecallRequest(question, folds, { contextWindowTokens });
  const { text, lines, dropped } = built;
  // 声明窗口连「指令 + 最小通知 + 输出保留」都放不下 ⇒ **不发请求**（copilot 复审 PR #1024
  // 阻塞②的收尾：不许发出超预算请求，也不许把空正文发给 provider 让它去猜）。
  if (built.overBudget !== undefined) {
    return {
      available: true,
      refused: true,
      reason: `声明的回忆窗口 ${built.overBudget.contextWindowTokens} token 装不下最小请求`
        + `（指令 + 未装入通知 + 输出保留需要 ${built.overBudget.requiredTokens} token）⇒ 未发出请求`,
    };
  }
  // issue #1025：单发调用体（request 组装 / 超时 / engine 桶用量 / raw 提取）抽成共享 helper，
  // pointers 与 rolling 两条路径逐字共用（纪律：单发、maxTokens 硬顶、temperature:0、超时码 recall_timeout、engine 桶）。
  const { raw: rawText, usage } = await runRecallProviderCall(evaluator, deps, {
    system: RECALL_SYSTEM_PROMPT,
    text,
  });
  const parsed = parseRecallDecision(rawText);
  // fix-261201-03（copilot 复审 PR #1024 阻塞①）：ref 由**指针**生成——在账本原文（该行正文）上按
  // 指针的 charRange 切片 ⇒ sha256/bytes/charRange 全是指针所指那段，`recall_read({evidenceRef})` 验的
  // 就是模型指的那段。作废的指针（行身份没命中 / 越界 / 超过 2048 字节）不生成 ref，原因原样带出去。
  const { refs: evidence, rejected: pointerRejections } = buildEvidenceForPointers(parsed.pointers, lines);
  return {
    available: true,
    answer: parsed.answer,
    pointers: parsed.pointers,
    uncertain: parsed.uncertain,
    usage,
    raw: rawText,
    evidence,
    pointerRejections,
    // 本次实际装入视野的行（只给行身份，不回正文）与未装入的行：供调用方说明「指针指不到的原因」。
    loadedLines: lines.map(({ body, ...id }) => id),
    droppedLines: dropped.map(({ body, ...id }) => id),
  };
}

/**
 * issue #1025：两条协议路径（pointers / rolling）与线索轮**共用**的单发 provider 调用体。
 * 逐字沿用原 `recallOnce` 的调用纪律：单发、`maxTokens` 硬顶、`temperature:0`、超时码
 * `recall_timeout`、用量只进 engine 桶。额外把本次用的 `timeoutMs` 回带（`effectiveTimeoutMs`）
 * 供调用方观测滚动 deadline 逐次递减。
 *
 * @param {any} evaluator recallProvider 端口（函数或带 `.chat` 的对象）
 * @param {any} deps 含 `signal` / `addUsage` / `awaitWithAbort` / `timeoutMs`
 * @param {{ system: string, text?: string, messages?: any[], tools?: any[] }} built 已组装好的 system 提示与 user 正文
 * @returns {Promise<{ response: any, raw: string, blocks: any[], usage: { input_tokens?: number, output_tokens?: number } | undefined, effectiveTimeoutMs: number | undefined }>}
 */
async function runRecallProviderCall(evaluator, deps, { system, text, messages, tools }) {
  const { signal, addUsage, awaitWithAbort, timeoutMs } = deps;

  const request = {
    system,
    // 缺省单发（pointers/judge 旧路径）：只给一句 text；子循环（261202-09）直接传整段多轮 messages。
    messages: messages ?? [{ role: "user", content: [{ type: "text", text }] }],
    maxTokens: RECALL_MAX_TOKENS,
    temperature: 0,
  };
  // 原生 tool calling：子循环带上工具声明，provider 侧 canonicalToolsToOpenAI 会转成 OpenAI tools。
  if (Array.isArray(tools) && tools.length > 0) request.tools = tools;

  let timeoutController;
  let timeoutId;
  let removeParentAbort;
  if (timeoutMs !== undefined) {
    timeoutController = new AbortController();
    request.signal = timeoutController.signal;
    if (signal !== undefined) {
      const onParentAbort = () => timeoutController.abort(signal.reason);
      if (signal.aborted) onParentAbort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
      removeParentAbort = () => signal.removeEventListener("abort", onParentAbort);
    }
  } else if (signal !== undefined) {
    request.signal = signal;
  }

  const responsePromise = Promise.resolve().then(() => (
    typeof evaluator === "function"
      ? evaluator(request)
      : evaluator.chat(request)
  ));

  let response;
  try {
    if (timeoutMs === undefined) {
      response = await awaitWithAbort(responsePromise);
    } else {
      response = await Promise.race([
        awaitWithAbort(responsePromise),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => {
            timeoutController.abort(new Error("Recall timed out"));
            /** @type {Error & {code?: string}} */
            const error = new Error("Recall timed out");
            error.code = "recall_timeout";
            reject(error);
          }, timeoutMs);
        }),
      ]);
    }
  } finally {
    clearTimeout(timeoutId);
    removeParentAbort?.();
  }

  // 回忆调用是引擎自发起 ⇒ 只进 engine 桶（不进模型轮账），与 judge 逐字同款。
  addUsage(response, undefined, { trackLatest: false, account: "engine" });

  const inputTokens = response?.usage?.input_tokens;
  const outputTokens = response?.usage?.output_tokens;
  const usage = Number.isFinite(inputTokens) || Number.isFinite(outputTokens)
    ? {
      ...(Number.isFinite(inputTokens) ? { input_tokens: inputTokens } : {}),
      ...(Number.isFinite(outputTokens) ? { output_tokens: outputTokens } : {}),
    }
    : undefined;

  const blocks = blocksFor(response?.content);
  const raw = textFromBlocks(blocks);
  return { response, raw, blocks, usage, effectiveTimeoutMs: timeoutMs };
}

/**
 * issue #261202-08（subagent + grep）：跨轮累加器「已找到 / 还缺什么」的 token 硬上限。
 * 引擎把 `acc` 截到这份预算内，超了就记 `accTruncated:true`。
 */
export const RECALL_SUBAGENT_ACC_MAX_TOKENS = 2000;

// （旧版的 `SUB_REGEX_META` / `compileSubMatcher` 已删：那是 `recall.js` 的 `compileMatcher`
// 同一判据抄的第二遍，issue #1311 合并成一份 → `compilePatternMatcher`。）
/**
 * 按 token 预算截断（与 `estimateTokens` 同口径）：逐字累加，超过预算即止。
 * @param {string} text
 * @param {number} budgetTokens
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateToTokenBudget(text, budgetTokens) {
  if (estimateTokens(text) <= budgetTokens) return { text, truncated: false };
  let acc = 0;
  let cut = 0;
  for (const ch of text) {
    acc += estimateTokens(ch);
    if (acc > budgetTokens) break;
    cut += ch.length;
  }
  return { text: text.slice(0, cut), truncated: true };
}

/**
 * **鲁棒 JSON 抽取**（261202-08 细节 1）：reasoning 模型会先讲一段散文再给结构。
 * ① 剥 ``` / ```json 围栏；② 直接 `JSON.parse` 剥后文本；③ 仍不行就扫第一个**平衡**的 `{...}`
 * （尊重字符串与转义）再 `JSON.parse`。全失败 ⇒ `null`（调用方按 `parse_failed`，**绝不**把原文当答案）。
 * @param {string} rawText
 * @returns {any} 解析出的对象，或 `null`
 */
export function extractJsonObject(rawText) {
  if (typeof rawText !== "string") return null;
  const tryParse = (/** @type {string} */ s) => {
    try {
      const v = JSON.parse(s);
      return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  // ① 剥围栏（贪婪取首尾围栏之间）。
  let body = rawText;
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) body = fence[1];
  // ② 直接解析。
  let direct = tryParse(body.trim());
  if (direct !== undefined) return direct;
  // ③ 扫第一个平衡的 {...}。
  const start = body.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < body.length; i += 1) {
      const ch = body[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const balanced = tryParse(body.slice(start, i + 1));
          if (balanced !== undefined) return balanced;
          break;
        }
      }
    }
  }
  return null;
}

/**
 * 行上**可用**的 unit 区间（issue #1156 复审 D：把「缺字段」与「有但损坏」分开）。
 * ・`unitRanges` **缺字段**（`undefined`：测试里手造的 folds，与 `buildRecallRequest` 给 pointers 协议的
 *   lines）⇒ `null`：调用方退回整行口径（行为逐字不变）。
 * ・是数组 ⇒ 返回过滤后的可用区间（非法项 / 空区间 / 越界项被剔除），**可能是空数组**：调用方必须按
 *   unit 模式处理，空数组 ⇒ 什么都不匹配（fail-closed）。绝不能因为「全被剔除」就退回整行匹配——
 *   那等于把跳块命中重新打开。
 * ・显式 `null` / 其它非数组（脏数据）⇒ `[]`（fail-closed）：字段在场却拿不出可用边界，不该换来整行匹配。
 * @param {{body:string, unitRanges?: any}} line
 * @returns {Array<[number, number]>|null}
 */
function usableUnitRanges(line) {
  const raw = line?.unitRanges;
  if (raw === undefined) return null;
  if (raw === null) return []; // 显式 null = 字段在场但损坏 ⇒ fail-closed（不是「缺字段」）
  if (!Array.isArray(raw)) return [];
  /** @type {Array<[number, number]>} */
  const ok = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length !== 2) continue;
    const a = r[0];
    const b = r[1];
    if (!Number.isInteger(a) || !Number.isInteger(b)) continue;
    if (a < 0 || b < a || typeof line.body !== "string" || b > line.body.length) continue;
    if (b === a) continue; // 空 unit 不参与匹配
    ok.push([a, b]);
  }
  return ok;
}

/**
 * 片段是否在这行的**某一个 unit 内**逐字出现（#1156 复审 A：scanOnly 的 MAP 候选校验）。
 * 整行 `includes` 会把 `join("")` 合成串里跨块拼出的串当正文（旧行为）。
 * @param {{body:string, unitRanges?: any}} line @param {string} snippet
 */
function snippetWithinUnit(line, snippet) {
  const units = usableUnitRanges(line);
  if (units === null) return line.body.includes(snippet); // 无边界（手造 folds）⇒ 原口径
  return units.some(([a, b]) => line.body.slice(a, b).includes(snippet));
}

/**
 * 子模型的 grep：在给定行（每行 `{round_no,row_key,msg_seq,body}`）的 `body` 上做确定性检索，
 * 命中回 `{round_no,row_key,msg_seq,charRange:[start,end],excerpt}`。charRange 就是命中在**原文 body**
 * 上的区间，模型照抄进 refs 后引擎在同一 body 上重算 sha256 必中。
 * issue #1156 评审阻塞①：`body` 是 `messageTextUnits(message).join("")` 的**合成串**（无分隔），整行匹配
 * 会跨块命中：text 块 `"alpha"` + `tool_use.input` `"beta"` ⇒ `"alphabeta"`，而那个串不在任何原始块里，
 * excerpt / charRange / evidenceRef 却全都“验得过”⇒ 证据可追溯被击穿。故行带 `unitRanges`（每个原文
 * unit 在 body 里的 `[start,end)`）时**逐 unit 匹配**，多个 unit 都命中则逐 unit 各报一条 hit（与 #1154
 * `collectHits` 逐块报命中同口径）；不带（测试里手造的 folds）行为逐字不变。
 * @param {Array<{round_no:number,row_key:string,msg_seq:number,body:string,unitRanges?:Array<[number,number]>}>} lines
 * @param {string} pattern
 * @param {number} [timeoutMs] issue #1311：单次正则匹配的硬超时（缺省走 pattern-matcher 的 2000ms）。
 * @returns {Promise<{ status: "found" | "no_match" | "empty" | "invalid" | "timeout" | "error", matchedBy: string, hits: any[], patternTimedOut: boolean, patternTooLong?: boolean, timeoutMs?: number, scanError?: string }>}
 *   `status`：正则超时 ⇒ `"timeout"`、worker 故障 ⇒ `"error"`——两者都是**没搜完**，绝不能混进
 *   `no_match`（那会告诉子模型「确实没有」，它就此换路或答 insufficient）。
 */
async function grepFolds(lines, pattern, timeoutMs) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { status: "invalid", matchedBy: "none", hits: [], patternTimedOut: false };
  }
  if (lines.length === 0) return { status: "empty", matchedBy: "none", hits: [], patternTimedOut: false };
  const { matchedBy, match, patternTooLong, timeoutMs: appliedTimeoutMs } = compilePatternMatcher(pattern, { timeoutMs });
  /** @type {any[]} */
  const hits = [];
  // issue #1311：正则跑在 worker 里 ⇒ 逐行匹配要 await；超时/故障就**停扫**并如实回报。
  // 为什么不接着扫剩下的行：worker 已被 terminate，剩下的行会一块接一块各自再撞一次超时
  // （N × timeoutMs），而「只扫了一半」这个事实本来就必须告知子模型。
  let timedOut = false;
  /** @type {string | null} */
  let scanError = null;
  scan:
  for (const line of lines) {
    // #1156 复审 D：`null` = 行根本没带 `unitRanges`（手造 folds）⇒ 整行匹配；数组（含空数组）⇒ 按 unit
    // 匹配，可用区间为 0 时该行**不产命中**（fail-closed，绝不退回整行，否则跳块命中复活）。
    const ranges = usableUnitRanges(line);
    if (ranges === null) {
      const m = await match(line.body);
      if (m.timedOut === true) { timedOut = true; break scan; }
      if (typeof m.error === "string" && m.error !== "") { scanError = m.error; break scan; }
      if (!m.matched) continue;
      hits.push(hitInUnit(line, m.start, m.end, 0, line.body.length));
      continue;
    }
    // 逐 unit 匹配：命中坐标换回 body 全局偏移；多个 unit 都命中 ⇒ 逐 unit 各报一条 hit（#1154 同口径）。
    for (const [a, b] of ranges) {
      const m = await match(line.body.slice(a, b));
      if (m.timedOut === true) { timedOut = true; break scan; }
      if (typeof m.error === "string" && m.error !== "") { scanError = m.error; break scan; }
      if (!m.matched) continue;
      hits.push(hitInUnit(line, a + m.start, a + m.end, a, b));
    }
  }
  if (scanError !== null) {
    return { status: "error", matchedBy, hits: [], patternTimedOut: false, scanError };
  }
  return {
    // 命中优先：超时前拿到的命中是真的（`patternTimedOut` 另说「没搜完」）；无命中且超时 ⇒ timeout。
    status: hits.length > 0 ? "found" : (timedOut ? "timeout" : "no_match"),
    matchedBy: timedOut ? "regex_timeout" : matchedBy,
    hits,
    patternTimedOut: timedOut,
    patternTooLong,
    timeoutMs: appliedTimeoutMs,
  };
}

/**
 * 在 `[lo,hi)` 这一个**可匹配区间**内围绕命中切 ±40 上下文（#1156：上下文**不得溢出该区间**，
 * 否则 excerpt 又会掺进邻块文本）；整行匹配时区间就是 `[0, body.length]`。
 * 坐标 `start`/`end` 是 body 的全局偏移（与 evidenceRef 同一坐标系）。
 * @param {{round_no:number,row_key:string,msg_seq:number,body:string}} line
 * @param {number} start @param {number} end @param {number} lo @param {number} hi
 */
function hitInUnit(line, start, end, lo, hi) {
  const from = Math.max(lo, start - 40);
  const to = Math.min(hi, end + 40);
  return {
    round_no: line.round_no, row_key: line.row_key, msg_seq: line.msg_seq,
    charRange: [start, end],
    excerpt: line.body.slice(from, to),
  };
}

/**
 * 子模型的 slice（兜底）：按轮区间 `[fromRound, toRound]` 从行里取正文，每片段带行身份标签
 * （`round_no` / `row_key` / `msg_seq` / `charRange=[0,len]`）；整段截到 `sliceTokens`。
 * @param {Array<{round_no:number,row_key:string,msg_seq:number,body:string}>} lines
 * @param {number} fromRound
 * @param {number} toRound
 * @param {number} sliceTokens
 * @returns {{ status: "found" | "empty", text: string, rounds: number[], truncated: boolean, shown: Array<{round_no:number,row_key:string,msg_seq:number,charRange:[number,number],bodyLength:number,bodyStart:number}> }}
 *   `shown` 是 #1052 复审③的**已展示口径**：每行**真的出现在返回文本里**的那一段。
 *   未截断时就是标签里写的整行 `[0, body.length]`（与渲染口径逐字一致）；被 `sliceTokens`
 *   夹断时，截到一半的那行只记已展示的前缀，完全落在刀口之后的行**不记**。
 */
function sliceFolds(lines, fromRound, toRound, sliceTokens) {
  const lo = Math.min(fromRound, toRound);
  const hi = Math.max(fromRound, toRound);
  const picked = lines.filter((l) => l.round_no >= lo && l.round_no <= hi);
  if (picked.length === 0) return { status: "empty", text: "", rounds: [], truncated: false, shown: [] };
  const rounds = [...new Set(picked.map((l) => l.round_no))];
  const blocks = picked.map((l) =>
    `[round_no=${l.round_no} row_key=${l.row_key} msg_seq=${l.msg_seq} charRange=[0,${l.body.length}]]\n${l.body}`);
  const SEP = "\n\n---\n\n";
  const clipped = truncateToTokenBudget(blocks.join(SEP), sliceTokens);
  // `truncateToTokenBudget` 取的是**前缀**，所以每块在拼接串里的偏移可以确定性算出：
  // 已展示的 body 长度 = 刀口 - 本块起点 - 标签头长度（负数 = 完全没展示，不记）。
  /** @type {Array<{round_no:number,row_key:string,msg_seq:number,charRange:[number,number],bodyLength:number,bodyStart:number}>} */
  const shown = [];
  let offset = 0;
  for (let i = 0; i < picked.length; i += 1) {
    const line = picked[i];
    const block = blocks[i];
    const headerLen = block.length - line.body.length; // 标签 + 一个 `\n`
    const bodyShown = Math.max(0, Math.min(line.body.length, clipped.text.length - offset - headerLen));
    if (bodyShown > 0) {
      shown.push({
        round_no: line.round_no, row_key: line.row_key, msg_seq: line.msg_seq, charRange: [0, bodyShown],
        // #1156 评审阻塞②／复审 B：报出**行全长**与**正文在 `text` 里的起点**，调用方才能在**外层
        // 截断之后**用真实偏移算可见前缀（不再靠 `indexOf` 在正文里找标签——正文里可能写着伪造标签）。
        bodyLength: line.body.length,
        bodyStart: offset + headerLen,
      });
    }
    offset += block.length + SEP.length;
  }
  return { status: "found", text: clipped.text, rounds, truncated: clipped.truncated, shown };
}

/**
 * 261202-15：**穷尽式读取**（scanOnly 的实现）。
 *
 * 为什么改成两段式：把「读」和「判断」分开。
 *   MAP   —— 遍历**每一块**归档（一块不漏、没有「够就停」），每块一次小请求，
 *            只做一件事：逐字摘出「可能回答该问题的句子」+ 坐标（没有就空）。
 *   REDUCE —— 拿**全部候选**做一次判断，选答案 + 引证。
 *
 * 为什么必须分开：单段循环里「读」和「判断」是同一个动作 ⇒ 模型读到第一个看着像的
 * 候选就 `found`（实测：q01 读了第 14/15/17 轮，把「3.9MB 最大」当成「最先吃不消」，
 * 而真事实在第 92 轮的 `14:02 触顶，比另外两块早了十八分钟`）。穷尽读 + 统一判断，
 * 才能保证「所有候选同时在桌上」。
 *
 * @param {any} deps
 * @param {{question:string, folds:any[], knobs:any}} args
 * @returns {Promise<any>}
 */
export async function runRecallExhaustive(deps, { question, folds, knobs }) {
  const evaluator = deps.recallProviderPort;
  if (evaluator === undefined || evaluator === null) {
    return { available: false, reason: "recallProvider 未提供：回忆能力不可用（不是降级）" };
  }
  const start = Date.now();
  const usage = { sumIn: 0, sumOut: 0, incomplete: false };
  const accUsage = (/** @type {any} */ u) => {
    if (u === undefined || u === null) { usage.incomplete = true; return; }
    if (Number.isFinite(u.input_tokens)) usage.sumIn += u.input_tokens; else usage.incomplete = true;
    if (Number.isFinite(u.output_tokens)) usage.sumOut += u.output_tokens; else usage.incomplete = true;
  };
  const usageView = () => (usage.incomplete
    ? { inputTokens: null, outputTokens: null, usageIncomplete: true }
    : { inputTokens: usage.sumIn, outputTokens: usage.sumOut, usageIncomplete: false });

  const lines = (Array.isArray(folds) ? folds : [])
    .map((/** @type {any} */ f) => ({
      round_no: f.round_no, row_key: f.row_key, msg_seq: f.msg_seq, body: archivedBody(f),
      // #1156 复审 D：原样透传，**不要把空数组洗成 `undefined`**——「数组但空」是“有边界但全非法”
      // 的信号，交给 grep 就必须 fail-closed（不产命中），洗成缺字段会让它退回整行匹配。
      unitRanges: f.unitRanges === undefined ? undefined : f.unitRanges,
    }))
    .filter((/** @type {any} */ l) => typeof l.body === "string" && l.body.length > 0);

  // ── 切块：按轮累加到 sliceTokens 就封块（一轮不切两半）───────────────────────
  const chunkTokens = Math.max(1000, knobs.sliceTokens ?? 15000);
  /** @type {Array<{from:number,to:number,text:string}>} */
  const chunks = [];
  let cur = { from: 0, to: 0, parts: /** @type {string[]} */ ([]), tokens: 0 };
  const flushChunk = () => {
    if (cur.parts.length === 0) return;
    chunks.push({ from: cur.from, to: cur.to, text: cur.parts.join("\n\n---\n\n") });
    cur = { from: 0, to: 0, parts: [], tokens: 0 };
  };
  for (const l of lines) {
    const piece = `[round_no=${l.round_no} row_key=${l.row_key} msg_seq=${l.msg_seq} charRange=[0,${l.body.length}]] ${l.body}`;
    const t = estimateTokens(piece);
    if (cur.parts.length > 0 && cur.tokens + t > chunkTokens) flushChunk();
    if (cur.parts.length === 0) cur.from = l.round_no;
    cur.to = l.round_no;
    cur.parts.push(piece);
    cur.tokens += t;
  }
  flushChunk();

  let mapFailures = 0;
  const finalize = (/** @type {any} */ o) => ({
    available: true, protocol: "exhaustive",
    grepCalls: 0, sliceCalls: chunks.length, recallCalls: chunks.length + 1,
    elapsedMs: Date.now() - start, accTruncated: false,
    ...usageView(), ...o,
  });
  const insufficient = (/** @type {string} */ reason, /** @type {any} */ extra = {}) => finalize({
    status: "insufficient", reason, answer: "", answerUnbacked: true, uncertain: true,
    nextStep: selectSubNextStep(reason, knobs.recallReadAvailable),
    verifiedRefs: [], pointerRejections: [], refsDropped: 0,
    // #1052 复审③：已算过的拒收必须随信封带出（否则模型只被告知「不够」，不知道为什么）。
    ...extra,
    // 诊断：穷尽式失败时最需要知道的就是「切了几块、摘了几条、几块解析失败」。
    candidateCount: candidates.length, chunkCount: chunks.length, mapFailures,
  });

  // ── MAP：每块一次小请求，只摘候选，不判断 ─────────────────────────────────
  /** @type {Array<{round:number,row_key:string,msg_seq:number,snippet:string}>} */
  const candidates = [];
  const MAX_CANDIDATES = 60;
  for (const chunk of chunks) {
    if (usage.sumIn >= knobs.budgetTokens) return insufficient("budget_exhausted");
    const { blocks, usage: callUsage } = await runRecallProviderCall(evaluator, deps, {
      system: RECALL_MAP_SYSTEM_PROMPT,
      messages: [{ role: "user", content: [{ type: "text",
        text: `问题：\n${question}\n\n本段归档原文（第 ${chunk.from}–${chunk.to} 轮）：\n${chunk.text}` }] }],
      tools: [],
    });
    accUsage(callUsage);
    const decision = extractJsonObject(textFromBlocks(blocks));
    if (decision === null) { mapFailures += 1; continue; }
    for (const c of Array.isArray(decision.candidates) ? decision.candidates : []) {
      if (candidates.length >= MAX_CANDIDATES) break;
      const rn = Number.isInteger(c?.round) ? c.round : undefined;
      const sn = typeof c?.snippet === "string" ? c.snippet : "";
      if (rn === undefined || sn === "") continue;
      const line = lines.find((l) => l.round_no === rn);
      // #1156 复审 A：候选必须在**某一个原文 unit 内**逐字存在。整行 `includes` 会把 `join("")`
      // 合成串里跨块拼出的串当正文收下来（而 REDUCE 的 refs 又按同一合成串回验 ⇒ “验得过”是假的）。
      if (line === undefined || !snippetWithinUnit(line, sn)) continue; // 只收**逐字**命中原文的
      candidates.push({ round: rn, row_key: line.row_key, msg_seq: line.msg_seq, snippet: sn });
    }
  }
  if (candidates.length === 0) {
    return insufficient(mapFailures > 0 && mapFailures === chunks.length ? "parse_failed" : "model_insufficient");
  }

  // ── REDUCE：全部候选一次判断 ──────────────────────────────────────────────
  if (usage.sumIn >= knobs.budgetTokens) return insufficient("budget_exhausted");
  const rendered = candidates.map((c, i) =>
    `${i + 1}. [round_no=${c.round} row_key=${c.row_key} msg_seq=${c.msg_seq}] ${c.snippet}`).join("\n");
  const { blocks, usage: reduceUsage } = await runRecallProviderCall(evaluator, deps, {
    system: RECALL_REDUCE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: [{ type: "text",
      text: `问题：\n${question}\n\n全部候选（已穷尽读取归档 ${chunks.length} 块，共 ${lines.length} 行）：\n${rendered}` }] }],
    tools: [],
  });
  accUsage(reduceUsage);
  const decision = extractJsonObject(textFromBlocks(blocks));
  if (decision === null) return insufficient("parse_failed");
  const answer = typeof decision.answer === "string" ? decision.answer : "";
  if (answer === "") return insufficient("model_insufficient");
  /** @type {any[]} */
  const reject = [];
  const allowed = [];
  for (const ref of Array.isArray(decision.refs) ? decision.refs : []) {
    const rn = ref && typeof ref === "object" ? ref.round : undefined;
    if (!Number.isInteger(rn) || !candidates.some((c) => c.round === rn)) {
      reject.push({ pointer: ref, reason: "引用了候选之外的轮（只能引用 MAP 摘出的候选）" });
      continue;
    }
    allowed.push(ref);
  }
  const { refs: kept, rejected } = buildEvidenceForPointers(allowed, lines);
  for (const rj of rejected) reject.push(rj);
  // #1156 复审 A：一条都没验过（例如 refs 都跨了 unit 边界）也要把逐项原因带出去，
  // 否则调用方只看到「证据不足」，不知道该改哪里（与子循环同口径）。
  if (kept.length === 0) return insufficient("model_insufficient", { pointerRejections: reject, refsDropped: reject.length });
  return finalize({
    status: "found", answer, answerUnbacked: false, uncertain: false,
    nextStep: selectSubNextStep("found", knobs.recallReadAvailable), verifiedRefs: kept, pointerRejections: reject, refsDropped: 0,
    candidateCount: candidates.length, chunkCount: chunks.length, mapFailures,
  });
}

export const RECALL_MAP_SYSTEM_PROMPT =
  "你是归档扫描器。只做一件事：从给定的这一小段归档原文里，**逐字**摘出所有「可能回答该问题」的句子。"
  + "不要判断哪条最好，不要总结，不要改写——摘录必须是原文里的连续字面。"
  + '没有就返回 {"candidates":[]}。只输出 JSON：{"candidates":[{"round":整数,"snippet":"原文连续字面"}]}。'
  + "宁可多摘（把像的都摘上），也不要漏；判断留给下一段。";

export const RECALL_REDUCE_SYSTEM_PROMPT =
  "你是归档判断题。给定问题与**全部候选**（已穷尽读取整个归档），选出唯一满足题目全部判据的答案。"
  + "注意：候选里可能有多条「看起来像」的，但它们各自满足的判据不同（例如「最大」≠「最早」）；"
  + "要按题目实际问的那个判据选。"
  + '只输出 JSON：{"answer":"一句话","refs":[{"round":整数,"row_key":"…","msg_seq":整数,"charRange":[起,止]}]}。'
  + "refs 只能引用候选中出现过的轮。";

const SUB_NEXT_STEP = {
  found: "found 只表示引擎给出了答案（**不**表示答案正确）；answerUnbacked=false 只表示≥一条 ref 可逐字回账本，**不**表示 ref 支持该结论；引擎不做语义校验。可核对入口：recall_read({evidenceRef}) 逐字回账本、recall_read({pattern}) 检索。",
  budget_exhausted: "子循环已达工具调用 / 预算上限仍未判定充分；可缩小 fromRound/toRound，或提高 recallSubagentMaxToolCalls / recallSubagentBudgetTokens 后重试，或用 recall_read({pattern}) 自行检索。",
  parse_failed: "子模型某一轮未能产出可解析的 JSON 结构，引擎未采用其中任何文本（绝不把散文当答案）；可重试，或用 recall_read({pattern}) 自行检索。",
  model_insufficient: "子模型判定证据不足（sufficient=false 或给不出可回验的证据）；可缩小 fromRound/toRound，或用 recall_read({pattern}) 自行检索。",
};

// issue #1205：工具面上**没有** `recall_read` 时（CLI/REPL `--tools recall_ask` 只留 recall_ask、没有 recall_read）的
// 变体：把 `recall_read(...)` 那半句去掉，其余可执行指引原样保留（budget_exhausted 仍给「缩小轮区间 / 提高额度后重试」，
// parse_failed 仍给「可重试」）。与 TTL 折叠占位符 #1205 同一证据门：缺席 / 未知 ⇒ 一个字也不提。
const SUB_NEXT_STEP_NO_RECALL = {
  found: "found 只表示引擎给出了答案（**不**表示答案正确）；answerUnbacked=false 只表示≥一条 ref 可逐字回账本，**不**表示 ref 支持该结论；引擎不做语义校验。",
  budget_exhausted: "子循环已达工具调用 / 预算上限仍未判定充分；可缩小 fromRound/toRound，或提高 recallSubagentMaxToolCalls / recallSubagentBudgetTokens 后重试。",
  parse_failed: "子模型某一轮未能产出可解析的 JSON 结构，引擎未采用其中任何文本（绝不把散文当答案）；可重试。",
  model_insufficient: "子模型判定证据不足（sufficient=false 或给不出可回验的证据）；可缩小 fromRound/toRound。",
};

/**
 * issue #1205：按 recall 工具面选 `nextStep` 退路文案。`recallReadAvailable === true`
 * （`recall_read` 真的在这个工具面上）才用含 `recall_read(...)` 的 `SUB_NEXT_STEP`；缺席 / 未知（非 `true`）
 * ⇒ 用不含 `recall_read` 的 `SUB_NEXT_STEP_NO_RECALL`（指一条不存在的路比不给退路更糟）。`reason` 不在表里退 `model_insufficient`。
 * @param {string} reason `found` | `budget_exhausted` | `parse_failed` | `model_insufficient`
 * @param {unknown} recallReadAvailable 仅 `=== true` 视为可用；其余（缺省 / 非真值）按缺席处理 ⇒ 不提 `recall_read`
 * @returns {string}
 */
function selectSubNextStep(reason, recallReadAvailable) {
  const table = recallReadAvailable === true ? SUB_NEXT_STEP : SUB_NEXT_STEP_NO_RECALL;
  return table[/** @type {keyof typeof SUB_NEXT_STEP} */ (reason)] ?? table.model_insufficient;
}

/**
 * issue #261202-08（subagent + grep）：**子循环**。子模型只有两个工具——`grep`（主路）与 `slice`（兜底）；
 * 引擎本地执行、把工具结果连同**行身份标签**喂回下一轮，模型**只能引用读过的轮**。够且 refs 在原文上
 * 重算 sha256 命中即停。预算：`maxToolCalls`（工具调用数）与 `budgetTokens`（累计输入 token）用尽 ⇒
 * `insufficient/budget_exhausted`（answer 空）；累加器超 `RECALL_SUBAGENT_ACC_MAX_TOKENS` ⇒ 截断 + `accTruncated`。
 *
 * 返回一个结果对象（由 recall-ask 组装成信封 JSON）；**正文不回主上下文**（只回 answer + refs + 计数）。
 * @param {{ recallProviderPort: any, signal?: any, addUsage: Function, awaitWithAbort: Function, timeoutMs?: number }} deps
 * @param {{ question: string, folds: any[], knobs: { maxToolCalls: number, budgetTokens: number, sliceTokens: number, scanOnly?: boolean, recallReadAvailable?: boolean } }} input
 * @returns {Promise<any>}
 */
export async function runRecallSubagent(deps, { question, folds, knobs }) {
  const evaluator = deps.recallProviderPort;
  if (evaluator === undefined || evaluator === null) {
    return { available: false, reason: "recallProvider 未提供：回忆能力不可用（不是降级）" };
  }
  // 261202-15：scanOnly 现在是**穷尽式**（MAP 全块 + REDUCE 全候选），不再是单段循环。
  if (knobs?.scanOnly === true) return runRecallExhaustive(deps, { question, folds, knobs });

  // 归一化行：body 取归档正文（与缺省 pointers 路径同一口径），行身份三分量原样带。
  /** @type {Array<{round_no:number,row_key:string,msg_seq:number,body:string,unitRanges?:Array<[number,number]>}>} */
  const lines = (Array.isArray(folds) ? folds : [])
    .map((/** @type {any} */ f) => ({
      round_no: f.round_no, row_key: f.row_key, msg_seq: f.msg_seq, body: archivedBody(f),
      // #1156 评审阻塞①：unit 边界透传（由 `collectRoundMessagesInRange` 算出）⇒ `grepFolds` 能逐块匹配。
      // #1156 复审 D：同上——保留「数组但空」这个信号（缺字段才退回整行匹配）。
      unitRanges: f.unitRanges === undefined ? undefined : f.unitRanges,
    }))
    .filter((/** @type {any} */ l) => typeof l.body === "string" && l.body.length > 0);

  const start = Date.now();
  const usage = { sumIn: 0, sumOut: 0, incomplete: false };
  const accUsage = (/** @type {any} */ u) => {
    if (u === undefined || u === null) { usage.incomplete = true; return; }
    if (Number.isFinite(u.input_tokens)) usage.sumIn += u.input_tokens; else usage.incomplete = true;
    if (Number.isFinite(u.output_tokens)) usage.sumOut += u.output_tokens; else usage.incomplete = true;
  };
  const usageView = () => (usage.incomplete
    ? { inputTokens: null, outputTokens: null, usageIncomplete: true }
    : { inputTokens: usage.sumIn, outputTokens: usage.sumOut, usageIncomplete: false });

  let grepCalls = 0;
  let sliceCalls = 0;
  let toolCallCount = 0;
  let accText = "";
  let accTruncated = false;
  // 261202-14：**每轮一个全新请求**，不再累积会话历史。
  //
  // 为什么改：旧实现把每轮 tool_result 追加进 `messages`，而每轮都把整个 `messages` 重发一次
  // ⇒ 输入 token 按**平方**增长（读 129k 归档要 ~675k，600k 预算读完之前就耗尽）。
  // 折叠的滚动（`rollingSummarize`）是「每块只发 {draft, chunk}」⇒ 线性；回忆却把省下的
  // 成本又花了回去。现在同形：每轮只发
  //   [问题] + [限长累加器 acc] + [引擎维护的「已试过」清单] + [上一轮工具结果]
  // 工具调用仍是原生 tool calling（tools 每轮都带），只是 assistant 的 tool_use 不入历史。
  /** @type {string[]} */
  const toolLog = [];
  /** 上一轮工具结果的文本（只有这一轮，不累积）。 */
  let lastResultText = "";
  const MAX_TOOL_LOG_LINES = 12;
  const buildTurnPrompt = () => {
    const parts = [`问题：\n${question}`];
    if (accText !== "") parts.push(`【已记录】\n${accText}`);
    if (toolLog.length > 0) parts.push(`【已试过】\n${toolLog.slice(-MAX_TOOL_LOG_LINES).join("\n")}`);
    if (lastResultText !== "") parts.push(`【上一轮工具结果】\n${lastResultText}`);
    return parts.join("\n\n");
  };
  /**
   * #1052 复审③：**已展示范围**（行级/区间级），取代旧的 `readRounds: Set<round_no>`。
   *
   * 为什么要改：只记轮号是个**粒度旁路**——grep 命中或 slice 选中某轮后，模型可以引用
   * **该轮里根本没展示过的行 / 片段**，而 `buildEvidenceForPointers` 仍会从全部已装入账本行
   * 里生成 ref（能在原文上算出合法 sha256）——「引用了没读过的东西」因此不被拦住。
   * 口径：grep 只展示命中片段 ⇒ **片段级**覆盖；slice 逐行渲染整行 ⇒ **整行**覆盖
   * （被 `sliceTokens` 夹断时只算已展示前缀，见 `sliceFolds.shown`）。
   */
  /** @type {Map<string, Array<[number, number]>>} */
  const readSpans = new Map();
  const spanKey = (/** @type {any} */ roundNo, /** @type {any} */ rowKey, /** @type {any} */ msgSeq) =>
    `${roundNo}:${rowKey}:${msgSeq}`;
  const markShown = (
    /** @type {any} */ roundNo, /** @type {any} */ rowKey, /** @type {any} */ msgSeq,
    /** @type {any} */ start, /** @type {any} */ end,
  ) => {
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return;
    const k = spanKey(roundNo, rowKey, msgSeq);
    const list = readSpans.get(k);
    if (list === undefined) readSpans.set(k, [[start, end]]);
    else list.push([start, end]);
  };
  /**
   * ref 是否落在已展示范围内。行身份不在 `readSpans` 里 ⇒ 否；
   * `charRange` 形状非法（非两整数区间）⇒ **不拦**，留给 `buildEvidenceForPointers` 报它自己的原因
   * （否则同一个坏指针会被两条判据重复拒收，原因还会替错）。
   */
  const wasShown = (/** @type {any} */ ref) => {
    const list = readSpans.get(spanKey(ref?.round, ref?.row_key, ref?.msg_seq));
    if (list === undefined) return false;
    const range = ref?.charRange;
    if (!Array.isArray(range) || range.length !== 2) return true;
    const start = Number(range[0]);
    const end = Number(range[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return true;
    return list.some(([a, b]) => start >= a && end <= b);
  };

  const elapsedMs = () => Date.now() - start;
  const maxTurns = knobs.maxToolCalls + 4; // 硬闸：防无进展空转（含终态与 slice 前置 grep 的软提示轮）。

  const finalize = (/** @type {any} */ o) => ({
    available: true,
    protocol: "subagent",
    grepCalls,
    sliceCalls,
    recallCalls: grepCalls + sliceCalls,
    elapsedMs: elapsedMs(),
    accTruncated,
    ...usageView(),
    ...o,
  });
  const insufficient = (/** @type {string} */ reason, /** @type {any} */ extra = {}) => finalize({
    status: "insufficient", reason, answer: "", answerUnbacked: true, uncertain: true,
    nextStep: selectSubNextStep(reason, knobs.recallReadAvailable),
    verifiedRefs: [], pointerRejections: [], refsDropped: 0,
    // #1052 复审③：终态已经算过的拒收（含「引用了未展示的片段」）必须随信封带出——
    // 否则模型只被告知「不够」，不知道为什么，也改不了（契约承诺拒收逐项带原因）。
    ...extra,
  });

  // 原生 tool calling（261202-09）：会话历史逐轮累积——assistant 带 tool_use，工具结果以 tool_result 块回填，
  // 照主循环 runToolLoop 的形状。grep-first 引擎不变式保留：没先 grep 过一次就请求 slice ⇒ 软提示、不执行、不计数、不占额度。
  try {
    for (let turn = 0; ; turn += 1) {
      // 261203 复审⑤：`turn` 从 0 起算，`turn >= maxTurns` 才是**恰好 maxTurns 次请求**
      // （旧写法 `turn > maxTurns` 会多发一次 ⇒ 实际上界比契约写的大 1）。
      if (turn >= maxTurns) return insufficient("budget_exhausted");
      if (usage.sumIn >= knobs.budgetTokens) return insufficient("budget_exhausted");

      const { blocks, usage: callUsage } = await runRecallProviderCall(evaluator, deps, {
        // scanOnly 在上面的入口处已整体分派给 runRecallExhaustive，**本函数其后不再读它**；
        // 不写成「恒为 false」：knobs 是调用方的对象引用，等待期间被改写时那句话就不成立了。
        system: RECALL_SUBAGENT_SYSTEM_PROMPT,
        messages: [{ role: "user", content: [{ type: "text", text: buildTurnPrompt() }] }],
        tools: RECALL_SUBAGENT_TOOLS,
      });
      accUsage(callUsage);
      const uses = blocks.filter((/** @type {any} */ b) => b && b.type === "tool_use");

      // 无 tool_use ⇒ 终态：从**文本**里抽 {answer, refs}（这里才用 extractJsonObject；抽不出 ⇒ parse_failed，绝不把散文当答案）。
      if (uses.length === 0) {
        const decision = extractJsonObject(textFromBlocks(blocks));
        if (decision === null) return insufficient("parse_failed");
        if (typeof decision.acc === "string" && decision.acc.length > 0) {
          const clipped = truncateToTokenBudget(decision.acc, RECALL_SUBAGENT_ACC_MAX_TOKENS);
          accText = clipped.text;
          if (clipped.truncated) accTruncated = true;
        }
        /** @type {any[]} */
        const reject = [];
        const allowed = [];
        for (const ref of Array.isArray(decision.refs) ? decision.refs : []) {
          if (!wasShown(ref)) {
            // 行身份从未展示过，或 charRange 超出了真的读过的那一段（#1052 复审③）。
            reject.push({ pointer: ref, reason: "引用了未展示的片段" });
            continue;
          }
          allowed.push(ref);
        }
        const { refs: kept, rejected } = buildEvidenceForPointers(allowed, lines);
        for (const rj of rejected) reject.push(rj);
        // sufficient 默认真（判据允许终态文本只给 {answer, refs}）；但显式 sufficient:false，或答案为空 / 无可回验证据 ⇒ 作废。
        let sufficient = decision.sufficient !== false;
        if (sufficient && (typeof decision.answer !== "string" || decision.answer.length === 0)) sufficient = false;
        if (sufficient && kept.length === 0) sufficient = false;
        if (sufficient) {
          // 够且 refs 验过 ⇒ 立即停，不再读。
          return finalize({
            status: "found", answer: decision.answer, answerUnbacked: false, uncertain: false,
            nextStep: selectSubNextStep("found", knobs.recallReadAvailable), verifiedRefs: kept, pointerRejections: reject, refsDropped: 0,
          });
        }
        return insufficient("model_insufficient", { pointerRejections: reject, refsDropped: reject.length });
      }

      // 有 tool_use ⇒ 把整条 assistant（含 tool_use 块）并入会话，逐个本地执行、结果以 tool_result 块追加，继续下一轮。
      /** @type {any[]} */
      const resultBlocks = [];
      /**
       * #1156 评审阻塞②：本轮的**候选**已展示区间——不在工具分支里直接 `markShown`：渲染文本随后还要
       * 被外层截断（`RECALL_SUBAGENT_ACC_MAX_TOKENS * 2`）切掉一截，旧写法把被切掉、模型根本没看到的
       * 命中也记进 shown ⇒ `wasShown` 放行并生成 ref，违背「指针只能引用实际展示过的内容」。故轮末
       * 先算出 `lastResultText`（真的回给模型的可见文本），再按可见性登记。
       * #1156 复审 B：可见性靠**真实偏移**判（每个候选记下它在 `rendered` 里的起止），不靠字符串搜索
       * ——归档正文里可能恰好写着同样的 `round_no=… charRange=… 「…」` / slice 标签头。
       * @type {Array<{kind:"grep"|"slice",round_no:number,row_key:string,msg_seq:number,start:number,end:number,blockSeq:number,inBlockOffset:number,renderLen?:number}>}
       */
      const pendingShown = [];
      for (const use of uses) {
        const input = use.input && typeof use.input === "object" ? use.input : {};
        if (typeof input.acc === "string" && input.acc.length > 0) {
          const clipped = truncateToTokenBudget(input.acc, RECALL_SUBAGENT_ACC_MAX_TOKENS);
          accText = clipped.text;
          if (clipped.truncated) accTruncated = true;
        }
        const id = use.id;
        if (use.name === "grep") {
          if (toolCallCount >= knobs.maxToolCalls) return insufficient("budget_exhausted");
          // issue #1311：grep 的正则匹配走 worker + 硬超时 ⇒ 必须 await（子循环本就是 async）。
          const res = await grepFolds(lines, input.pattern, knobs.patternTimeoutMs);
          // #1052 复审③：grep 只把**命中片段**展示给模型 ⇒ 已展示范围记到片段级（不是整行、不是整轮）。
          // #1156 复审 B：候选带上自己的渲染行在 rendered 里的**偏移**（块序号 + 块内偏移 + 行长），
          // 轮末按偏移判可见；第一行紧跟在 `[grep …] ` 前缀之后，后续行用 `\n` 连接。
          // issue #1311：超时/故障必须在给子模型的文本里逐字说明——「没搜完」不是「没命中」。
          // （只改前缀 `head`，偏移口径不变：下面的 lineCursor 仍从 `head.length` 起算。）
          // 返工（#1311 验收）：`patternTimedOut` 与 `status` 是**两件事**。「先命中、后超时」这一格
          // status 是 `found`（超时前拿到的命中是真的），但扫描同样**没搜完**。旧写法只在 status 为
          // timeout / error 时说话 ⇒ 那一格模型只看见 `→ found`，会把部分结果当成完整结果。
          const grepNote = res.status === "timeout"
            ? `（正则超时：${res.timeoutMs}ms 内没搜完 ⇒ 没命中不代表不存在，请换更安全的 pattern 或直接给子串）`
            : res.status === "error"
              ? `（正则没能跑完：${res.scanError}）`
              : res.patternTimedOut === true
                ? `（部分结果：正则超时（${res.timeoutMs}ms 内没搜完）⇒ 扫描停在半途，下面的命中只覆盖**已扫过**的那部分，后面还有没扫的，别当成完整结果）`
                : "";
          const head = `[grep pattern=${JSON.stringify(String(input.pattern ?? ""))} → ${res.status}]${grepNote} `;
          const hitLines = res.hits.map((h) => `round_no=${h.round_no} row_key=${h.row_key} msg_seq=${h.msg_seq} charRange=[${h.charRange[0]},${h.charRange[1]}] 「${h.excerpt}」`);
          const blockSeq = resultBlocks.length;
          resultBlocks.push(subToolResultBlock(id, head + hitLines.join("\n")));
          let lineCursor = head.length;
          res.hits.forEach((/** @type {any} */ h, /** @type {number} */ i) => {
            pendingShown.push({
              kind: "grep", round_no: h.round_no, row_key: h.row_key, msg_seq: h.msg_seq,
              start: h.charRange[0], end: h.charRange[1],
              blockSeq, inBlockOffset: lineCursor, renderLen: hitLines[i].length,
            });
            lineCursor += hitLines[i].length + 1;
          });
          grepCalls += 1;
          toolCallCount += 1;
          continue;
        }
        if (use.name === "slice") {
          // scanOnly 实验模式没有 grep 工具 ⇒ 该前置不适用；但 scanOnly 已在入口分派走，这里不适用分支。
          if (grepCalls === 0) {
            // 兜底工具的主路前置：还没 grep 过 ⇒ 软提示，不执行、不计数、不占额度。
            resultBlocks.push(subToolResultBlock(id, "[slice 被引擎挡回：先用 `grep` 至少试一次；确实没抓手（或命中不足以回答）时可以改用 `slice` 顺序读]"));
            continue;
          }
          if (toolCallCount >= knobs.maxToolCalls) return insufficient("budget_exhausted");
          const from = Number.isInteger(input.fromRound) ? input.fromRound : -Infinity;
          const to = Number.isInteger(input.toRound) ? input.toRound : Infinity;
          const res = sliceFolds(lines, from, to, knobs.sliceTokens);
          // #1052 复审③：slice 逐行渲染整行 ⇒ 已展示范围是**整行** `[0, body.length]`；
          // 被 `sliceTokens` 夹断的部分不在 `res.shown` 里 ⇒ 引用被刀口切掉的内容同样拒收。
          // #1156 复审 B：外层还有一刀（`ACC_MAX*2`）可以比 `sliceTokens` 更紧 ⇒ 候选同样留到轮末，
          // 并带上**正文在 rendered 里的偏移**（块起点 + 标题行 + 该行正文在 `res.text` 里的起点）。
          const sliceBlockSeq = resultBlocks.length;
          const sliceHead = `[slice rounds=${res.rounds.join(",")} → ${res.status}${res.truncated ? " (已截到 sliceTokens)" : ""}]\n`;
          for (const s of res.shown) pendingShown.push({
            kind: "slice", round_no: s.round_no, row_key: s.row_key, msg_seq: s.msg_seq,
            start: s.charRange[0], end: s.charRange[1],
            blockSeq: sliceBlockSeq, inBlockOffset: sliceHead.length + s.bodyStart,
          });
          resultBlocks.push(subToolResultBlock(id, `${sliceHead}${res.text}`));
          sliceCalls += 1;
          toolCallCount += 1;
          continue;
        }
        // 未知工具名 ⇒ 以错误 tool_result 回明可用工具，不计数不占额度（会话继续，最终由 maxTurns 兜底）。
        resultBlocks.push(subToolResultBlock(id, `[未知工具 ${JSON.stringify(String(use.name ?? ""))}；只有 grep / slice 可用]`, true));
      }
      // 轮末：只保留**这一轮**的结果文本（限长）；历史压进 toolLog，跨轮靠 acc。
      const rendered = resultBlocks
        .map((/** @type {any} */ b) => (typeof b?.content === "string" ? b.content : ""))
        .filter((/** @type {string} */ t) => t !== "")
        .join("\n");
      lastResultText = truncateToTokenBudget(rendered, RECALL_SUBAGENT_ACC_MAX_TOKENS * 2).text;
      // #1156 复审 B：**按真实偏移**判可见——截断取的是前缀 ⇒ 候选可见 ⟺ 其偏移区间整段落在
      // `lastResultText` 以内。每个块在 `rendered` 里的起点可以确定性重算（按序 `join("\n")`，
      // 空 content 的块不参与拼接）。不再用 `includes` / `indexOf` 在文本里找候选——归档正文里
      // 写着伪装的渲染行 / 伪装的 slice 标签头时，字符串搜索会把被切掉的候选误判成“展示过”。
      /** @type {Map<number, number>} 块序号（`resultBlocks` 下标）→ 该块在 `rendered` 里的起点 */
      const blockStarts = new Map();
      let renderCursor = 0;
      resultBlocks.forEach((/** @type {any} */ b, /** @type {number} */ bi) => {
        const t = typeof b?.content === "string" ? b.content : "";
        if (t === "") return;
        blockStarts.set(bi, renderCursor);
        renderCursor += t.length + 1; // join("\n") 的分隔符
      });
      const visibleLen = lastResultText.length;
      for (const cand of pendingShown) {
        const blockStart = blockStarts.get(cand.blockSeq);
        if (blockStart === undefined) continue; // 该块是空正文 ⇒ 根本没进 rendered
        const absStart = blockStart + cand.inBlockOffset;
        if (cand.kind === "grep") {
          // 整行渲染必须**整段**在可见前缀内；被切掉或只露半行 ⇒ 不记（宁少不假）。
          if (absStart + (cand.renderLen ?? 0) <= visibleLen) {
            markShown(cand.round_no, cand.row_key, cand.msg_seq, cand.start, cand.end);
          }
          continue;
        }
        // slice：可见前缀 = 可见长度 - 正文起点；只记那段前缀（与 `sliceFolds` 同一套前缀口径）。
        const visible = Math.min(cand.end - cand.start, Math.max(0, visibleLen - absStart));
        if (visible > 0) markShown(cand.round_no, cand.row_key, cand.msg_seq, cand.start, cand.start + visible);
      }
      for (const b of resultBlocks) {
        const t = typeof b?.content === "string" ? b.content : "";
        const first = t.split("\n")[0] ?? "";
        if (first !== "") toolLog.push(first.slice(0, 160));
      }
      if (toolLog.length > MAX_TOOL_LOG_LINES * 4) {
        toolLog.splice(0, toolLog.length - MAX_TOOL_LOG_LINES * 4);
      }
    }
  } catch (error) {
    if (error && /** @type {any} */ (error).code === "recall_timeout") {
      usage.incomplete = true;
      return finalize({
        status: "timeout", reason: "recall_timeout", answer: "", answerUnbacked: true, uncertain: true,
        nextStep: "回忆端口超时（recall_timeout）：可缩小轮区间或提高 recallTimeoutMs 后重试。",
        verifiedRefs: [], pointerRejections: [], refsDropped: 0,
      });
    }
    throw error;
  }
}
