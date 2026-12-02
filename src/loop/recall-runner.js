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
 * issue #1025（滚动读取·证据轮）：证据轮的 system 提示词。与旧协议的区别只有一处——输出的**结构**
 * 换成 `{sufficient, answer, refs, nextWindows}`：模型必须自评「读完这些窗够不够」（`sufficient`），
 * 不够就点名还要读哪些窗（`nextWindows`，窗号即线索轮/上一轮给过的 `window_index`）。
 * 纪律与指针口径**逐字沿用** `DISCIPLINE_TEXT`：`refs` 就是旧协议的指针形状（`{round, row_key, msg_seq, charRange}`），
 * 引擎照旧用 `buildEvidenceForPointers` 在**本轮读到的窗原文**上重算 sha256 命中——不命中即作废。
 */
export const RECALL_ROLLING_SYSTEM_PROMPT =
  "你是回忆检索器，只在给定归档正文里找证据。只输出 JSON："
  + "{sufficient, answer, refs:[{round, row_key, msg_seq, charRange:[start,end]}], nextWindows:[整数窗号]}。"
  + "sufficient=true 表示这些窗已足以回答且每条答案都有窗内证据；不足以回答时 sufficient=false 并在 nextWindows 里点名还要读哪些窗（给不出就留空数组）；"
  + "answer 只在 sufficient=true 时给结论，否则留空串。"
  + DISCIPLINE_TEXT;

/**
 * issue #1025（滚动读取·线索轮）：线索轮的 system 提示词。这一轮**不给全文**，只给每窗的窗头 +
 * 每轮首行的前若干字符（线索），让模型据此判断「答案大概落在哪几窗」——所以它只输出
 * `{clues, likelyWindows}`：**绝不给答案**，线索文本本身永远不能变成 ref（ref 只在证据轮由指针生成）。
 */
export const RECALL_CLUE_SYSTEM_PROMPT =
  "你是回忆检索的线索预判器：下面只是每个窗的窗头与每轮首行的开头片段（不是全文），不要据此下结论、不要给答案。"
  + "只输出 JSON：{clues, likelyWindows:[整数窗号]}——likelyWindows 是你认为最可能藏着答案的窗号（照抄窗头里的 window_index，"
  + "给不出就留空数组）；clues 是你据片段对答案落点的简短描述（不得当作证据）。"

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
 * @returns {{ text: string, notice: string, lines: Array<{ round_no: number, row_key: string, msg_seq: number, body: string }>, dropped: Array<{ round_no: number, row_key: string, msg_seq: number, body: string }> }}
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
 * issue #1025（滚动读取·证据轮）：严格解析 `{sufficient, answer, refs, nextWindows}`。
 *
 * 与共享的 `parseRecallDecision` 的**关键区别**（issue #1025 修正 6）：这里**绝不**把原文当答案。
 * 只要 JSON 解析失败 / 缺字段 / 类型错 ⇒ 一律返回 `null`（由调用方按 `parse_failed` 处理）。
 * 但“JSON 合法但结构不合格”（例如 `sufficient:true` 却没 `refs`）**不算**解析失败——那是引擎
 * 的**结构断言**（视为 sufficient=false），所以本函数只校字段**存在且类型对**，不校语义。
 *
 * @param {string} rawText
 * @returns {{ sufficient: boolean, answer: string, refs: any[], nextWindows: number[] } | null}
 */
export function parseRollingDecision(rawText) {
  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (typeof parsed.sufficient !== "boolean") return null;
  if (typeof parsed.answer !== "string") return null;
  if (!Array.isArray(parsed.refs)) return null;
  if (!Array.isArray(parsed.nextWindows)) return null;
  // nextWindows 只收整数窗号（非整数的元素丢掉，不影响合法性：窗号越界由调用方处理）。
  const nextWindows = parsed.nextWindows.filter((/** @type {any} */ w) => Number.isInteger(w));
  return {
    sufficient: parsed.sufficient,
    answer: parsed.answer,
    refs: parsed.refs,
    nextWindows,
  };
}

/**
 * issue #1025（滚动读取·线索轮）：严格解析 `{clues, likelyWindows}`。同样**严格**：解析失败 /
 * 缺字段 / `likelyWindows` 不是数组 ⇒ `null`。`clues` 允许字符串或字符串数组（都不得当作证据）。
 *
 * @param {string} rawText
 * @returns {{ clues: string, likelyWindows: number[] } | null}
 */
export function parseClueDecision(rawText) {
  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (!Array.isArray(parsed.likelyWindows)) return null;
  if (typeof parsed.clues !== "string" && !Array.isArray(parsed.clues)) return null;
  const clues = Array.isArray(parsed.clues) ? parsed.clues.filter((/** @type {any} */ c) => typeof c === "string").join("\n") : parsed.clues;
  const likelyWindows = parsed.likelyWindows.filter((/** @type {any} */ w) => Number.isInteger(w));
  return { clues, likelyWindows };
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
 * @param {{ question: string, folds: any[] }} input
 * @returns {Promise<any>}
 */
export async function recallOnce(deps, { question, folds, protocol = "pointers" }) {
  const { recallProviderPort, contextWindowTokens } = deps;

  // 端口优先，且**没有主 provider 兜底**：不提供 ⇒ 不可用（不抛、不降级）。
  const evaluator = recallProviderPort;
  if (evaluator === undefined || evaluator === null) {
    return { available: false, reason: "recallProvider 未提供：回忆能力不可用（不是降级）" };
  }

  // issue #1025（滚动读取）：证据轮协议走独立分支（严格解析、只指不说、把本轮窗原文交回调用方验 sha256）。
  // pointers（缺省）路径**逐字不变**；rolling 是新增的第二条路径，二者共用下面的单发调用体。
  if (protocol === "rolling") {
    return recallOnceRolling(deps, { question, folds });
  }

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
 * @param {{ system: string, text: string }} built 已组装好的 system 提示与 user 正文
 * @returns {Promise<{ response: any, raw: string, usage: { input_tokens?: number, output_tokens?: number } | undefined, effectiveTimeoutMs: number | undefined }>}
 */
async function runRecallProviderCall(evaluator, deps, { system, text }) {
  const { signal, addUsage, awaitWithAbort, timeoutMs } = deps;

  const request = {
    system,
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    maxTokens: RECALL_MAX_TOKENS,
    temperature: 0,
  };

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

  const raw = textFromBlocks(blocksFor(response?.content));
  return { response, raw, usage, effectiveTimeoutMs: timeoutMs };
}

/**
 * issue #1025（证据轮）：单发证据调用。与 pointers 路径同一调用体，只换 system 提示为
 * `{sufficient, answer, refs, nextWindows}` 并走严格解析 `parseRollingDecision`。本函数**不做**
 * 任何结构断言 / sha256 重算——那些是调用方（recall-ask）的职责；本函数只把**本轮读到的窗原文**
 * （`linesWithBody`）连同解析结果交回去。`contextWindowTokens` 交回 undefined：窗已由 recall-ask
 * 按 `recallWindowTokens` 切好，这里不二次截断。
 *
 * @param {any} deps
 * @param {{ question: string, folds: any[] }} input
 * @returns {Promise<any>}
 */
async function recallOnceRolling(deps, { question, folds }) {
  const evaluator = deps.recallProviderPort;
  if (evaluator === undefined || evaluator === null) {
    return { available: false, reason: "recallProvider 未提供：回忆能力不可用（不是降级）" };
  }
  const built = buildRecallRequest(question, folds, { contextWindowTokens: undefined });
  const { raw, usage, effectiveTimeoutMs } = await runRecallProviderCall(evaluator, deps, {
    system: RECALL_ROLLING_SYSTEM_PROMPT,
    text: built.text,
  });
  const decision = parseRollingDecision(raw);
  return {
    available: true,
    protocol: "rolling",
    // decision === null ⇒ 本轮解析不出合法结构（由调用方按优先级判 parse_failed）。
    decision,
    raw,
    usage,
    effectiveTimeoutMs,
    // 本轮读到的窗原文（含 body）：调用方据此对 decision.refs 跑 buildEvidenceForPointers 重算 sha256。
    linesWithBody: built.lines,
  };
}

/**
 * issue #1025（线索轮）：单发线索调用。**不给全文**（clueText 已由 recall-ask 按 maxClueChars 裁好），
 * 只输出 `{clues, likelyWindows}`；严格解析，解析失败 ⇒ decision=null。线索文本永远不能变成 ref。
 *
 * @param {any} deps
 * @param {{ question: string, clueText: string }} input
 * @returns {Promise<any>}
 */
export async function recallClueOnce(deps, { question, clueText }) {
  const evaluator = deps.recallProviderPort;
  if (evaluator === undefined || evaluator === null) {
    return { available: false, reason: "recallProvider 未提供：回忆能力不可用（不是降级）" };
  }
  const { raw, usage, effectiveTimeoutMs } = await runRecallProviderCall(evaluator, deps, {
    system: RECALL_CLUE_SYSTEM_PROMPT,
    text: clueText,
  });
  const decision = parseClueDecision(raw);
  return { available: true, protocol: "clue", decision, raw, usage, effectiveTimeoutMs };
}
