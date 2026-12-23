// 工具结果 TTL 折叠（issue #35）：已消费的大体积 tool_result 在存活 ttl 轮后，
// 从发往 provider 的请求视图里替换为占位符。
// 纯函数：返回浅拷贝视图，不改原数组、不改原块对象；ctx.messages 始终保留全文，
// run snapshot/归档语义不受影响。叠加在既有压缩（fold-statistical 等）之上，
// 互不干扰。
//
// 增强（issue #35 探索项，v4 A/B 实测驱动）：
// 1. 预警轮：age === ttl-1（下一轮即折叠）的大结果，content 末尾追加一行预警，
//    提示模型趁全文在场用 note_take 记录要点（拷贝块后追加，绝不动原块）。
// 2. 结构化导航摘要：折叠占位符内嵌确定性 digest（定义行签名 + 行号）。

import { createHash } from "node:crypto";

import { estimateTokens } from "../tokens.js";

export const TOOL_RESULT_TTL_DEFAULT = 2;
export const TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT = 4000;

// ---------------------------------------------------------------------------
// issue #741 —— 笔记断言的**条件式**出口（prompt 级修复，不是机制级）
//
// 病根：TTL 降级占位符与折叠替代物的广告语都**无条件**断言「要点见已有笔记 / 先用 note_list 查」，
// 而引擎既不写笔记（机制级缺口），也不知道宿主到底有没有装配 `note_*`（配置级缺口）。
// 生产证据（run b3eeba0f）：折叠后整场 `note_*` 调用 = 0，模型改用 cat/grep/sed 取回原文。
// 于是那句话同时犯两错：① 指一条不存在的道路；② 把「我不知道有没有记录」伪报成「有记录」。
//
// 本模块只做**引擎真能核实**的两件事，且只用来决定措辞，不引入任何写笔记的机制：
//   · 工具面：宿主传进来的 `tools` 里有没有完整的 `note_take`/`note_list`/`note_read`；
//   · 账本：可见消息里有没有一次**成功**的 `note_take` 写入（有 tool_use 且配对 tool_result 未报错）。
// 拿不到证据 ⇒ 走显式未知口径（「无可复原的决策记录」+ 原因），**不许**伪报知道。
//
// ⚠ 与 `src/loop/orchestrator.js` 里「引擎不认识 notes」那条注释的边界：那条约束的是**诊断投影**
// 不许解析笔记载荷。这里只做**工具名/调用是否发生**的只读判定（不解析笔记内容、不读宿主存储），
// 目的是让模型可见文本不再撒谎 —— 属于 prompt 级，不是把笔记机制搬进引擎。
// ---------------------------------------------------------------------------

/** 笔记召回这条路需要的工具；**缺任何一个**都不给 `note_*` 指引（整族全有或全无）。 */
export const NOTE_RECALL_TOOL_NAMES = Object.freeze(["note_take", "note_list", "note_read"]);

/** 三种「没有笔记可指」的原因；字符串本身就是模型可见文本，改动 = 改模型看到的句子。 */
export const NOTE_RECALL_REASONS = Object.freeze({
  // 三个原因都要短：它们最终出现在**模型可见文本**里，而折叠摘要有字节夹断（#460 尺蠖）。
  /** 工具面上没有完整的笔记工具族 ⇒ 连路都不存在。 */
  noSurface: "无笔记工具",
  /** 工具有，但可见账本里一次**可证实**的写入都没有 ⇒ 路在，格子是空的。 */
  emptyNotes: "无笔记写入",
  /** 写过，但载荷不是成功形状，或随后被 `note_forget` 撤销 ⇒ 写过不等于现在还能查（评审必修 1）。 */
  revoked: "笔记已撤销",
  /** 调用方没给工具面/账本证据 ⇒ 引擎确实不知道。 */
  unknown: "无笔记证据",
});

/**
 * `note_take` / `note_forget` 的载荷状态字面。来源已核：`src/tools/notes.js` 的 `writeNote` 成功返回
 * `{status:"found", action:"saved"|"updated", key, …}`（失败走 `invalid` / `missing`），
 * `note_forget` 撤销成功返回 `{status:"revoked", key, …}` 并写墓碑。**只读这三个字段**：
 * 载荷正文（笔记内容）一个字都不解析，也不碰宿主存储（同「引擎不认识 notes」那条边界）。
 * 成功集合里多收几个同义词，是为了宿主自实现笔记工具时不要把「真有笔记」说成「没笔记」。
 */
const NOTE_WRITE_OK_STATUSES = new Set(["found", "ok", "saved", "written", "updated", "created"]);
const NOTE_REVOKE_OK_STATUSES = new Set(["revoked"]);

/**
 * 账本里的一条消息（`content` 是块数组，块可能是 tool_use / tool_result / 文本）。
 * 这里的证据判定只做**只读**嗅探，形状按引擎与宿主两种发法都收，所以用 `Record<string, any>`
 * 而不是 `object`：`object` 上任何属性访问都是 TS2339（现测两处），而 `any` 是**显式**写出的
 * 未知形状（#213 R4 记的两种会**静默**退化成 `any` 的 JSDoc 形状与此不同 —— 这里是明说）。
 * @typedef {Record<string, any>} LedgerMessageView
 */

/** 从宿主给的 `tools` 里挑出笔记工具名（不做前缀猜测，只认这三个确定名）。 */
/**
 * @param {Array<{ name?: unknown }> | undefined} [tools] 宿主 supplied 的工具面
 * @returns {string[]} 命中的笔记工具名（去重）
 */
export function noteToolNamesOnSurface(tools) {
  const found = new Set();
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = typeof tool?.name === "string" ? tool.name : "";
    if (NOTE_RECALL_TOOL_NAMES.includes(name)) found.add(name);
  }
  return [...found];
}

/**
 * issue #1205：recall 召回这条路**相关**的工具名（不做前缀猜测，只认这两个确定名，同 note 族口径）。
 * 但构成占位符指引的**只有 `recall_read`**：`recall_ask` 还额外依赖 `recallProvider` 端口（CLI 装配见
 * `bin/cli.js` 的 `recallAskMounted`：只留 `recall_read` 不接端口，只留 `recall_ask` 才会接），
 * 端口缺席时它只会回 `unavailable`，而且它自己有工具调用/预算上限（默认 6 次 / 32000 tokens），
 * 生产里模型正是撞在那个上限上——把路指到那儿等于再指一次死路。
 */
export const RECALL_TOOL_NAMES = Object.freeze(["recall_read", "recall_ask"]);

/**
 * 从宿主给的 `tools` 里挑出 recall 工具名（与 `noteToolNamesOnSurface` 同形：只认确定名，不猜前缀）。
 * @param {Array<{ name?: unknown }> | undefined} [tools] 宿主 supplied 的工具面
 * @returns {string[]} 命中的 recall 工具名（去重）
 */
export function recallToolNamesOnSurface(tools) {
  const found = new Set();
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = typeof tool?.name === "string" ? tool.name : "";
    if (RECALL_TOOL_NAMES.includes(name)) found.add(name);
  }
  return [...found];
}

/**
 * tool_result 正文：字符串与 `[{type:"text",text}]` 两种形状都收；拿不到就是空串。
 * @param {LedgerMessageView | undefined} [block] tool_result 块（或任意带 `content` 的块）
 * @returns {string}
 */
function toolResultText(block) {
  const content = block?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : String(part?.text ?? ""))).join("\n");
  }
  return "";
}

/**
 * 载荷能不能**证实**某个状态。口径：解不出 JSON 对象 = 不能证实（宁可说不知道，不许伪报有）。
 * 引擎自己发的 tool_result 都是 `JSON.stringify(...)`，所以这条不会误伤引擎面；宿主自实现的笔记
 * 工具若只回一句纯文本，代价只是退到「显式未知」口径（安全方向：少一句广告，不撒一句谎）。
 * @param {LedgerMessageView | undefined} [block] 配上的 tool_result 块
 * @param {Set<string>} statuses 视为「证实成功」的状态集合
 * @returns {boolean}
 */
function payloadConfirms(block, statuses) {
  if (!block || block.is_error === true) return false;
  let parsed;
  try {
    parsed = JSON.parse(toolResultText(block));
  } catch {
    return false;
  }
  return !!parsed && typeof parsed === "object" && !Array.isArray(parsed)
    && typeof parsed.status === "string" && statuses.has(parsed.status);
}

/**
 * @param {LedgerMessageView | undefined} [block] tool_result 块
 * @returns {string | undefined} 载荷里认得出的笔记 key；认不出返回 undefined
 */
function payloadKey(block) {
  try {
    const key = JSON.parse(toolResultText(block))?.key;
    return typeof key === "string" && key !== "" ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 可见账本里的笔记写入台账（评审必修 1：旧口径把三种假证据都当成「有笔记可查」）。
 *
 * 旧实现只问「有没有一个没被 `is_error` 覆盖的 `note_take` tool_use」，于是
 *   ① **未配对**（结果没回来 / 根本不会回来）、
 *   ② **失败载荷**（`{status:"invalid"}`，`is_error` 都没置）、
 *   ③ **写过又被 `note_forget` 撤销**（墓碑已写，历史 current 不可作当前值）
 * 都会让模型被指去查一个查不到的东西。新口径三条都要过：
 *   · 必须存在与该 `tool_use_id` **配对**的 `tool_result`；
 *   · 该结果不能是 `is_error`，且载荷要能证实为成功状态（`NOTE_WRITE_OK_STATUSES`）；
 *   · 同 key 后续出现成功的 `note_forget` ⇒ 这条写入作废（写过 ≠ 现在还能读）。
 * key 认不出（载荷与入参都没有）⇒ 无法追踪撤销 ⇒ 保守地不算可查。
 *
 * @param {Array<LedgerMessageView>} messages 可见账本（消息数组）
 * @returns {{available: boolean, reason: string, hadWrite: boolean}}
 */
export function noteWriteEvidence(messages) {
  const results = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const block of message?.content ?? []) {
      // 同一个 id 多条结果时取**后一条**：重试语义下最后一次答复才是当前事实。
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        results.set(block.tool_use_id, block);
      }
    }
  }

  const live = new Set();
  let failedWrite = false;   // 配对结果明确失败（is_error / status 不是成功值）⇒「没写成」
  let unverifiable = false;  // 有结果但证实不了（载荷不是 JSON、没有 status、写入认不出 key）⇒「不知道」
  let sawRevoke = false;     // 成功的 note_forget 作废过一条可查写入
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const block of message?.content ?? []) {
      if (block?.type !== "tool_use") continue;
      const paired = results.get(block.id);
      if (block.name === "note_take") {
        if (!paired) continue;                       // ① 未配对：结果没回来 ⇒ 什么都不说
        if (!payloadConfirms(paired, NOTE_WRITE_OK_STATUSES)) {
          if (hasStatusField(paired) || paired.is_error === true) failedWrite = true;
          else unverifiable = true;
          continue;
        }
        const key = payloadKey(paired) ?? (typeof block.input?.key === "string" ? block.input.key : "");
        // 写入成功但认不出 key ⇒ 追不到后续撤销 ⇒ 不许算可查（宁可少一句广告）。
        if (key === "") unverifiable = true;
        else live.add(key);
      } else if (block.name === "note_forget") {
        if (!paired || !payloadConfirms(paired, NOTE_REVOKE_OK_STATUSES)) continue;
        const key = payloadKey(paired) ?? (typeof block.input?.key === "string" ? block.input.key : "");
        if (key === "") { live.clear(); sawRevoke = true; continue; }   // 认不出撤销了谁 ⇒ 整本都不再可信
        if (live.delete(key)) sawRevoke = true;
      }
    }
  }

  if (live.size > 0) return { available: true, reason: "", hadWrite: true };
  // 三格「查不到」互不覆盖：被撤销 ≠ 无法证实 ≠ 从没写成。优先级按「引擎实际知道什么」排。
  const reason = sawRevoke
    ? NOTE_RECALL_REASONS.revoked
    : (unverifiable ? NOTE_RECALL_REASONS.unknown : NOTE_RECALL_REASONS.emptyNotes);
  return { available: false, reason, hadWrite: failedWrite || unverifiable };
}

/** 载荷里有没有 `status` 字段（有 ⇒ 这是引擎/宿主自己发的状态机；没有 ⇒ 无法证实）。 */
/**
 * @param {LedgerMessageView | undefined} [block] tool_result 块
 * @returns {boolean}
 */
function hasStatusField(block) {
  try {
    const parsed = JSON.parse(toolResultText(block));
    return !!parsed && typeof parsed === "object" && typeof parsed.status === "string";
  } catch {
    return false;
  }
}

/**
 * 可见账本里是否有过**现在还能查**的 `note_take` 写入（口径见 `noteWriteEvidence`）。
 * 名字保留是为了不拆既有调用面；语义比旧口径严格得多。
 * @param {Array<LedgerMessageView> | undefined} [messages] 可见账本
 * @returns {boolean}
 */
export function hasNoteWriteEvidence(messages) {
  return noteWriteEvidence(messages).available;
}

/**
 * 笔记可用性判定（纯函数，无副作用）。`available: true` 的唯一条件是「整族工具在面上 **且**
 * 账本里有成功写入」—— 两者都是引擎看得见的事实，不是推断。
 *
 * @param {{ noteTools?: string[], messages?: Array<LedgerMessageView> }} [evidence]
 * @returns {{ available: boolean, reason: string, surfaceKnown: boolean }}
 */
export function resolveNoteRecall({ noteTools, messages } = {}) {
  if (!Array.isArray(noteTools)) return { available: false, reason: NOTE_RECALL_REASONS.unknown, surfaceKnown: false };
  if (!NOTE_RECALL_TOOL_NAMES.every((name) => noteTools.includes(name))) {
    return { available: false, reason: NOTE_RECALL_REASONS.noSurface, surfaceKnown: true };
  }
  const ledger = noteWriteEvidence(messages);
  if (!ledger.available) return { available: false, reason: ledger.reason, surfaceKnown: true };
  return { available: true, reason: "", surfaceKnown: true };
}

/** 显式未知口径那半句；`reason` 传的就是文本本体（`NOTE_RECALL_REASONS` 的值），空/缺席回退「无证据」。 */
/**
 * @param {string | undefined | null} [reason] 原因文本本体
 * @returns {string}
 */
export function unverifiedRecallClause(reason) {
  const text = typeof reason === "string" && reason.trim() !== ""
    ? reason
    : NOTE_RECALL_REASONS.unknown;
  // 判据钉的字面是「无可复原的决策记录」；不带「本区间」这类限定词，省下的都是折叠摘要的字节预算。
  return `无可复原的决策记录（原因：${text}）`;
}

/** 有笔记证据时的取回指引（沿用 #224/#241 的口径：值没记下来就省略，别猜）。 */
/** 占位符里「没记就别编」那半句（261126-45 导出：测试逐字钉过它）。 */
export const OMIT_UNRECORDED_CLAUSE = "未记录且无法确定性重算时请省略，不要猜测";

const NOTE_RECALL_HINT = "后续需要时先用 note_list 查找，再用 note_read 读取；未记录且无法确定性重算时请省略，不要猜测";

/**
 * issue #1205：账本侧全文**一直在**（TTL 只改发往 provider 的请求视图，不改 `ctx.messages`），
 * 而 `recall_read` 的 `messageTextUnits` 已含 tool_result 正文（`src/tools/recall.js`）——所以「账本仍有全文、
 * 可 recall_read 检索」是**可核实的事实**，不是广告。旧占位符只指 `note_*` 与「重读源文件」，256k 档长任务里
 * 模型因此重读源文件 41 次、或去调 `recall_ask` 撞它自己的额度上限。
 * 短语压到最短：它进的是占位符**首行**，而首行要过 `FOLD_STUB_LINE_PATTERN` 的单行匹配与总量上限。
 */
const RECALL_READ_HINT = '账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索';

/**
 * recall 召回指引（issue #1205）：**只有 `recallTools` 里确有 `recall_read` 才给**。
 * 缺席 = 工具面未知（与 `noteTools` 同口径）⇒ 一个字也不提，不伪报有一条能走的路；
 * 只有 `recall_ask` 在面上同样不算（理由见 `RECALL_TOOL_NAMES`）。
 *
 * @param {string[] | undefined} [recallTools] 本 run 工具面上的 recall 工具名
 * @returns {string | undefined} 指引整句；不在面上时 undefined
 */
function recallReadHintFor(recallTools) {
  return Array.isArray(recallTools) && recallTools.includes("recall_read")
    ? RECALL_READ_HINT
    : undefined;
}

/**
 * 无证据时的取回指引：能给出一条**可直接执行**的重读命令就给（生产里模型本来就在跑 cat/grep/sed），
 * 否则退回「重读源文件」。两种都保留「不要猜测」半句 —— 修的是「有没有记录」，不是放松反幻觉约束。
 */
function unverifiedRetrievalHint(retrievalCommand, reason) {
  // 命令本身另起一行（`取回: …`），那行整行可直接粘进 exec；句子里只留指向，不塞第二份命令。
  const lead = retrievalCommand === undefined
    ? "需要原文请重读源文件（路径见本条工具调用）"
    : "需要原文请执行下方「取回」行那一条命令";
  // 「不要猜测」半句**保留**：本切片修的是「有没有记录」，不是放松反幻觉约束。
  return `${lead}；${unverifiedRecallClause(reason)}；${OMIT_UNRECORDED_CLAUSE}`;
}

/** 入参没给 limit 时的重读窗口（行数）；比 readFile 的默认 200 窄，宁小不许谎称是全文。 */
const RETRIEVAL_WINDOW_LINES = 120;

/** 单引号包住，内部的 `'` 按 shell 规则转义（路径里有空格/引号也不破功）。 */
/**
 * @param {string | number} value 待包成 shell 单词的值
 * @returns {string}
 */
function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * 拼取回命令的**白名单**：工具名必须逐字命中这里列出的、入参契约已被核实的 readFile 形态。
 * 依据：`src/tools/file-tools.js` 的 `readFile`（工具名 `readFile`）读 `input.path` / `input.offset`
 * （0 基行号）/ `input.limit`（行数）——只有这一种入参形状能逐字翻译成 `sed -n '<from>,<to>p'`。
 *
 * 为什么不靠「有 `path` 就当它是读文件」（评审必修 2）：MCP 工具的 `path`+`limit` 是**它自己的语义**
 * （比如 `mcp__server__search` 的 `limit` 是命中条数、`offset` 是游标），拼成 sed 会指到完全不同的行；
 * exec / 宿主自定义工具同理。宁可退回「重读源文件」那句，也不发一条把模型指到错地方的命令。
 * 宿主若真有 readFile 的别名，在这里加上那个名字（加了就要有对应入参契约的依据）。
 */
export const READFILE_RETRIEVAL_TOOL_NAMES = Object.freeze(["readFile"]);

/**
 * 从**配对的 tool_use 入参**里拼一条可执行的原文取回命令（issue #741）。
 *
 * @param {string} name 工具名；**只认 `READFILE_RETRIEVAL_TOOL_NAMES`**，exec / MCP / 未知工具一律不算
 * @param {unknown} input 该 tool_use 的入参
 * @returns {string|undefined} 形如 `sed -n '1,120p' 'src/x.js'`；不在白名单或入参里没有路径时 undefined
 */
export function retrievalCommandFor(name, input) {
  // 名字先过闸：不在白名单就一个字也不拼（MCP 带 `path` 也算不算）。
  if (!READFILE_RETRIEVAL_TOOL_NAMES.includes(String(name ?? ""))) return undefined;
  // 显式收成 Record：`input` 是 `unknown`，不收的话下面每个 `params.path` 都是「Property does not
  // exist on type 'object'」（九条），把 #214 的棘轮顶穿（现测：104 > 基线 103）。
  const params = input && typeof input === "object" && !Array.isArray(input)
    ? /** @type {Record<string, unknown>} */ (input)
    : /** @type {Record<string, unknown>} */ ({});
  if (params.command !== undefined) return undefined;
  const filePath = typeof params.path === "string" ? params.path : "";
  if (filePath === "") return undefined;
  // `params.*` 是 `unknown`：`Number.isSafeInteger()` 不帮它缩型（TS18046），所以把「是个安全正整数」
  // 收成一个子判定，返回值自己就是 `number | undefined` —— 语义与原式逐字相同。
  const positiveInt = (/** @type {unknown} */ value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  const offset = positiveInt(params.offset) ?? 0;
  const limit = positiveInt(params.limit) ?? RETRIEVAL_WINDOW_LINES;
  const from = offset + 1;
  return `sed -n '${from},${from + limit - 1}p' ${shellQuote(filePath)}`;
}

// note/todo 是轻量状态读数，折叠净收益为负，永不折叠。
const NEVER_FOLD_NAME = /^(note_|todo_)/i;
// 占位符里允许出现的原文/入参片段上限（防「换皮重发」）。
const SNIPPET_LIMIT = 100;
const COMMAND_SNIPPET_LIMIT = 80;
// 折叠占位符总量上限（含 digest 行与 JSON 骨架行）。
const PLACEHOLDER_CHAR_LIMIT = 600;
// 预警轮提示文案（单行，追加在原文末尾）。
const TTL_WARNING_LINE =
  "【TTL 预警】此结果下一轮将折叠为句柄；若后续仍需，请现在用 note_take 记录要点";
// issue #741：笔记工具不在面上时，这句在指挥模型去调一个**不存在的工具**。
// 替代文案里不许出现任何 `note_*`（判据②的字面要求）。
const TTL_WARNING_LINE_NO_NOTES =
  "【TTL 预警】此结果下一轮将折叠为句柄；若后续仍需原文，请现在重读源文件";

function compactSnippet(value, limit = SNIPPET_LIMIT) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

// 工具名 + 关键入参摘要：readFile 类显示 path+offset+limit；exec 类显示 command 前 80 字符；
// 其余 JSON 压缩单行显示。全部限长，占位符整体控制在 ~200 字符量级。
//
// issue #564：折叠摘要的「工具调用清单」**复用本函数**（导出，不再复制一份实现），
// 于是 TTL 占位符与摘要清单对「一次调用长什么样」永远同一个口径。
export function summarizeToolCall(name, input) {
  const toolName = String(name ?? "tool");
  const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const keys = Object.keys(params);
  if (params.command !== undefined || /^(exec|bash|sh|run|command)/i.test(toolName)) {
    const command = params.command ?? params.cmd ?? params.script ?? "";
    return `${toolName} ${compactSnippet(command, COMMAND_SNIPPET_LIMIT)}`;
  }
  if (params.path !== undefined || /read|file|cat/i.test(toolName)) {
    const parts = [`path=${String(params.path ?? params.file ?? "?")}`];
    if (params.offset !== undefined) parts.push(`offset=${String(params.offset)}`);
    if (params.limit !== undefined) parts.push(`limit=${String(params.limit)}`);
    return `${toolName} ${compactSnippet(parts.join(" "), SNIPPET_LIMIT)}`;
  }
  if (keys.length === 0) return toolName;
  let serialized;
  try {
    serialized = JSON.stringify(params);
  } catch {
    serialized = String(params);
  }
  return `${toolName} ${compactSnippet(serialized, SNIPPET_LIMIT)}`;
}

// —— 结构化导航摘要 ——
// 从「行号: 内容」格式文本（readFile 类结果）提取定义行：函数/类/def/markdown 标题/
// export 声明。每条取行号 + 签名片段（≤60 字符），供折叠占位符做精确导航。
const DIGEST_FRAG_LIMIT = 60;

function digestFragmentFor(lineText) {
  const text = String(lineText ?? "");
  let match;
  // markdown 标题：`#+ 文本`（取标题文本做片段，总长度 ≤60 字符）。
  if ((match = text.match(/^\s*#{1,6}\s+(.+)$/))) {
    return compactSnippet(match[1], DIGEST_FRAG_LIMIT).slice(0, DIGEST_FRAG_LIMIT);
  }
  // 函数定义（含 export function / async function / 缩进方法）：名 + `(`。
  if ((match = text.match(/(?:^|[^\w$])(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/))) {
    return `${match[1]}(`;
  }
  // 无参函数定义（`function name {` / `function name`）：仅名。
  if ((match = text.match(/(?:^|[^\w$])(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/))) {
    return match[1];
  }
  // Python def：`def name(...)`。
  if ((match = text.match(/(?:^|[^\w$])def\s+([A-Za-z_]\w*)\s*\(/))) {
    return `${match[1]}(`;
  }
  // 类定义（含 export class / extends）。
  if ((match = text.match(/(?:^|[^\w$])class\s+([A-Za-z_$][\w$]*)/))) {
    return match[1];
  }
  // export const/let/var 声明（export function/class 已被上面的分支覆盖）。
  if ((match = text.match(/(?:^|[^\w$])export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/))) {
    return match[1];
  }
  return undefined;
}

function collectDigestEntries(text, maxEntries) {
  if (typeof text !== "string" || text.length === 0) return [];
  const lines = text.split("\n");
  // 非「行号: 内容」格式（无一行匹配）→ 空，调用方返回 undefined。
  const numbered = lines.some((line) => /^\s*\d+:\s/.test(line));
  if (!numbered) return [];
  const entries = [];
  for (const line of lines) {
    const match = line.match(/^\s*(\d+):\s?(.*)$/);
    if (!match) continue;
    const fragment = digestFragmentFor(match[2]);
    if (fragment === undefined || fragment === "") continue;
    entries.push(`L${match[1]} ${fragment}`);
    if (entries.length >= maxEntries) break;
  }
  return entries;
}

/**
 * 提取「行号: 内容」文本的结构化导航摘要（单行、竖线分隔）。
 * 识别 function/class/def/markdown 标题/export 声明的定义行。
 *
 * @param {unknown} content readFile 类文本结果
 * @param {object} [options]
 * @param {number} [options.maxEntries=12] 最多返回条数
 * @returns {string|undefined} 形如 `L120 handleLogin( | L294 postMessage(`；
 *   非行号格式或提取为空时返回 undefined
 */
export function extractContentDigest(content, { maxEntries = 12 } = {}) {
  const limit = Number.isFinite(maxEntries) && maxEntries > 0
    ? Math.floor(maxEntries)
    : 12;
  const entries = collectDigestEntries(content, limit);
  return entries.length === 0 ? undefined : entries.join(" | ");
}

// 折叠占位符：标题行 + 可选 digest 行 + 可选 JSON 骨架行，总量控制在 ~600 字符内
// （digest 不足 maxEntries 条就多少放多少；超限时从尾向前裁剪 digest 条目）。
/**
 * @param {{ inputSummary: string, tokens: number, round: unknown, hint: string,
 *   text?: string | undefined, skeleton?: string | undefined, retrievalCommand?: string | undefined }} spec
 * @returns {string}
 */
function buildFoldPlaceholder({ inputSummary, tokens, round, hint, text, skeleton, retrievalCommand }) {
  const header = `【已折叠·TTL】${inputSummary}` + `（约 ${tokens} tokens，r${round} 读取）— ${hint}`;
  let entries = collectDigestEntries(text, 12);
  for (;;) {
    const lines = [header];
    // 取回命令单独一行：整行就是一条能直接粘进 exec 的命令，不必从长句里抠。
    if (retrievalCommand !== undefined) lines.push(`取回: ${retrievalCommand}`);
    if (entries.length > 0) lines.push(`导航: ${entries.join(" | ")}`);
    if (skeleton !== undefined) lines.push(skeleton);
    const rendered = lines.join("\n");
    if (rendered.length <= PLACEHOLDER_CHAR_LIMIT || entries.length === 0) return rendered;
    entries = entries.slice(0, -1);
  }
}

// content 形如 {success,data,error} 时，占位符额外保留一行结果骨架（成败/总条数）。
function jsonSkeleton(content) {
  if (typeof content !== "string" || content.trimStart()[0] !== "{") return undefined;
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  if (!("success" in parsed) && !("data" in parsed) && !("error" in parsed)) {
    return undefined;
  }
  const parts = [];
  if (parsed.success !== undefined) parts.push(`success=${String(parsed.success)}`);
  if (parsed.error !== undefined && parsed.error !== null && parsed.error !== "") {
    parts.push(`error=${compactSnippet(
      typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error),
      60,
    )}`);
  }
  const data = parsed.data;
  if (Array.isArray(data)) parts.push(`共${data.length}条`);
  else if (data && typeof data === "object" && Array.isArray(data.items)) {
    parts.push(`共${data.items.length}条`);
  }
  return parts.length === 0 ? undefined : `骨架: ${parts.join(" · ")}`;
}

/**
 * @param {{ recall?: { available?: boolean, reason?: string } | undefined,
 *   retrievalCommand?: string | undefined,
 *   recallReadHint?: string | undefined }} spec `recallReadHint` 是 issue #1205 的 recall 指引（不在面上时为 undefined）
 * @returns {string}
 */
function defaultRetrievalHint({ recall, retrievalCommand, recallReadHint }) {
  // issue #1205：两条分支都要挂 recall 指引——「有笔记」不排斥「账本也有全文」，「没笔记」更是。
  // 后缀在两条分支**之外**算：`recallReadHint` 缺席时拼出来与改动前逐字相同（既有断言不受扰）。
  const recallSuffix = recallReadHint === undefined ? "" : `；${recallReadHint}`;
  // issue #741：断言前先问证据。`recall.available` 为假时**一句笔记都不提**，
  // 并把「没有可复原的记录」连同原因明说 —— 而不是指一条可能不存在的 note_* 路。
  if (recall?.available !== true) return `${unverifiedRetrievalHint(retrievalCommand, recall?.reason)}${recallSuffix}`;
  return `${NOTE_RECALL_HINT}${recallSuffix}`;
}

function shouldNeverFold(block, toolName) {
  if (block?.is_error === true) return true;
  if (block?.noFold === true) return true;
  if (NEVER_FOLD_NAME.test(toolName)) return true;
  return false;
}

/**
 * 年龄标记的读路径（工单 261014 T2 §2.1）：**`erix.round` 优先，顶层 `erixRound` 只作旧记录回退**。
 *
 * 顺序是硬的：本模块先改成读 `erix.round`，引擎才允许停写顶层 `erixRound`（T2 第 3 节）。
 * 反过来的话停写就是**静默失效**——`Number.isFinite(undefined)` 永远假，每个块都 `continue`，
 * 旧结果再也折不掉，而没有任何一处会报错。回退保留一代：升级前落盘的 run snapshot 仍按年龄折叠。
 *
 * @param {any} block canonical `tool_result` 块
 * @returns {unknown} 创建轮号（可能是 undefined / 非数字，由调用处过 `Number.isFinite`）
 */
function readRoundMarker(block) {
  return block.erix?.round ?? block.erixRound;
}

/**
 * 构建请求级折叠视图：年龄达标且体积达标的 tool_result 替换为占位符，
 * 保留 type/tool_use_id/工具名配对（OpenAI 协议要求 tool_use 必有配对结果）。
 *
 * @param {Array<object>} messages canonical messages（不改原数组/原块）
 * @param {object} options
 * @param {number} options.currentRound 即将执行的轮号
 * @param {number} [options.ttl=2] 存活轮数：currentRound - 创建轮 >= ttl 时折叠（创建轮读 `erix.round`，旧记录回退顶层 `erixRound`）
 * @param {number} [options.minTokens=4000] 低于此估算 tokens 的结果永不折叠
 * @param {(info:object)=>string} [options.retrievalHint] 自定义取回提示文本生成
 * @param {string[]} [options.noteTools] 本 run 工具面上的笔记工具名（宿主 `tools` 里 `note_*` 那几个）。
 *   **缺席即未知**：issue #741 之后缺省不再是「有笔记」而是「没证据」⇒ 占位符走显式未知口径。
 *   账本证据（本函数拿到的 `messages`）始终会扫，调用方想关掉只能不传 `noteTools`。
 * @param {string[]} [options.recallTools] 本 run 工具面上的 recall 工具名（宿主 `tools` 里 `recall_*` 那几个，
 *   issue #1205）。**缺席即未知**（语义同 `noteTools`）⇒ 占位符里一个 `recall_read` / `recall_ask` 字样都不出现；
 *   只有含 `recall_read` 时才加那句「账本仍有全文」的召回指引（只有 `recall_ask` 不算）。
 * @param {{foldedCount?: number, warnedCount?: number, tokensBefore?: number, tokensAfter?: number, degradations?: object[]}} [options.stats]
 *   可选的可变统计出参；只报告实际折叠/预警，不改变请求视图语义。
 *   `degradations`（issue #326 wo-C，additive，**只在真的折叠时出现**）：逐条降级事实，供引擎入账「这条工具结果被降级成了什么」
 *   ——`{ toolUseId, toolName, toolCallKey, createdRound, tokens, tokensAfter, chars, contentFingerprint, placeholder }`；
 *   `placeholder` 是逐字喂给模型的占位（自带原始体积/引用/导航 digest），绝不退化成「（内容已省略）」。
 * @returns {Array<object>} 折叠后的浅拷贝视图（无折叠时返回原数组引用）
 */
export function foldToolResultsForRequest(messages, {
  currentRound,
  ttl = TOOL_RESULT_TTL_DEFAULT,
  minTokens = TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT,
  retrievalHint,
  noteTools,
  recallTools,
  stats,
} = {}) {
  const report = stats !== null && typeof stats === "object" && !Array.isArray(stats)
    ? stats
    : undefined;
  if (report !== undefined) {
    report.foldedCount = 0;
    report.warnedCount = 0;
    report.tokensBefore = 0;
    report.tokensAfter = 0;
  }
  if (!Array.isArray(messages)) return messages;
  if (!Number.isFinite(currentRound) || !Number.isFinite(ttl) || !Number.isFinite(minTokens)) {
    return messages;
  }
  // issue #741：一次算定笔记可用性（同一份视图里每个占位符共用同一个判定）。
  const noteRecall = resolveNoteRecall({ noteTools, messages });
  // issue #1205：一次算定 recall 指引（同一份视图里每个占位符共用同一个判定，与 `noteRecall` 同构）。
  const recallReadHint = recallReadHintFor(recallTools);
  const warningLine = noteRecall.available ? TTL_WARNING_LINE : TTL_WARNING_LINE_NO_NOTES;
  // ttl=0 / minTokens<=0 = 关闭，no-op（保持引用不变，调用方零成本）。
  if (ttl <= 0 || minTokens <= 0) return messages;

  // 先扫一遍建 tool_use id → {name,input} 映射（配对摘要用）。
  const toolCalls = new Map();
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (block?.type === "tool_use" && typeof block.id === "string") {
        toolCalls.set(block.id, { name: block.name, input: block.input });
      }
    }
  }

  let changedCount = 0;
  const view = messages.map((message) => {
    const content = Array.isArray(message?.content) ? message.content : null;
    if (content === null || message?.role !== "user") return message;

    let nextContent;
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index];
      if (block?.type !== "tool_result") continue;
      const call = toolCalls.get(block.tool_use_id) ?? {};
      const toolName = String(call.name ?? "");
      if (shouldNeverFold(block, toolName)) continue;
      // 年龄标记缺失（旧 run snapshot 恢复的结果）→ 保守不折。
      // 读路径见 `readRoundMarker`：`erix.round` 优先，顶层 `erixRound` 只作旧记录回退（T2 §2.1）。
      const createdRound = readRoundMarker(block);
      if (!Number.isFinite(createdRound)) continue;
      // 上面的 `Number.isFinite` 已经排掉 undefined / 非数字，这里只是把 narrowing 交给类型检查器
      // （`readRoundMarker` 的返回故意是 `unknown`：旧记录里这个位置可能是什么东西）。
      const age = currentRound - /** @type {number} */ (createdRound);
      const text = typeof block.content === "string"
        ? block.content
        : String(block.content ?? "");

      if (age < ttl) {
        // 预警轮：下一轮（age 达 ttl）即折叠，且通过体积门槛 → 末尾追加一行预警。
        // age===ttl-1 且 age>=1 才预警：ttl>=2 才有预警轮，ttl=1 时当轮结果（age=0）
        // 本来就在场，不误伤。视图每次重建、原块不动，天然幂等不重复叠加。
        if (age === ttl - 1 && age >= 1) {
          if (estimateTokens(text) >= minTokens) {
            if (nextContent === undefined) nextContent = content.slice();
            nextContent[index] = { ...block, content: `${text}\n${warningLine}` };
            changedCount += 1;
            if (report !== undefined) report.warnedCount += 1;
          }
        }
        continue;
      }

      const tokens = estimateTokens(text);
      if (tokens < minTokens) continue;

      const inputSummary = summarizeToolCall(call.name, call.input);
      // 能确定性重算的（入参里有路径）就直接给一条可执行命令；exec 类返回 undefined。
      const retrievalCommand = retrievalCommandFor(call.name, call.input);
      const hint = typeof retrievalHint === "function"
        ? retrievalHint({ name: toolName, inputSummary, tokens, round: createdRound, noteRecall: noteRecall })
        : defaultRetrievalHint({
          name: toolName,
          inputSummary,
          tokens,
          round: createdRound,
          recall: noteRecall,
          retrievalCommand,
          recallReadHint,
        });
      const contentSummary = buildFoldPlaceholder({
        inputSummary,
        tokens,
        round: createdRound,
        hint,
        text,
        skeleton: jsonSkeleton(text),
        ...(noteRecall.available ? {} : { retrievalCommand }),
      });

      if (nextContent === undefined) nextContent = content.slice();
      nextContent[index] = { ...block, content: contentSummary };
      changedCount += 1;
      if (report !== undefined) {
        report.foldedCount += 1;
        report.tokensBefore += tokens;
        report.tokensAfter += estimateTokens(contentSummary);
        // 只在**真的发生降级**时挂上（没折叠时 stats 的形状与改动前逐字一致，既有断言不受扰）。
        if (!Array.isArray(report.degradations)) report.degradations = [];
        report.degradations.push({
          toolUseId: block.tool_use_id,
          toolName,
          ...(typeof block.erix?.toolCallKey === "string"
            ? { toolCallKey: block.erix.toolCallKey }
            : {}),
          createdRound: createdRound,
          tokens,
          tokensAfter: estimateTokens(contentSummary),
          chars: text.length,
          contentFingerprint: `sha256:${createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24)}`,
          placeholder: contentSummary,
          // issue #741（additive，**只在真有值时出现**）：宿主能拿到同一条取回命令，不必解析占位符。
          ...(retrievalCommand === undefined ? {} : { retrievalCommand }),
          noteRecall: { available: noteRecall.available, reason: noteRecall.reason },
        });
      }
    }

    if (nextContent === undefined) return message;
    return { ...message, content: nextContent };
  });

  return changedCount === 0 ? messages : view;
}
