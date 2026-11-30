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
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ slice: string, bytes: number }}
 */
function prefixWithinBytes(text, maxBytes) {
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
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  let tokens = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2E80) tokens += 1;
    else if (cp <= 0x7F) tokens += 0.25;
    else tokens += 0.4;
  }
  return Math.ceil(tokens);
}

/** 固定的纪律文案（视野提示词）。 */
const DISCIPLINE_TEXT =
  "纪律：只许在已装入的可见正文内作答；可见范围外一律说「未装入/可见范围内未见」并说明还需要哪一轮/哪个关键词，禁止断言「不存在」「未出现」。";

/** 固定的 system 提示词。 */
const RECALL_SYSTEM_PROMPT =
  "你是回忆检索器，只在给定归档正文里找证据。只输出 JSON。纪律：只许在已装入的可见正文内作答；可见范围外一律说「未装入/可见范围内未见」并说明还需要哪一轮/哪个关键词，禁止断言「不存在」「未出现」。";

/**
 * 组装单发回忆请求。`folds` 里每一折只贡献它的**归档正文**（完整全文），拼成 user 文本；
 * 未被传进来的折（诱饵）不会出现在请求里。同时按「引擎实际读进请求的那段切片」算指纹。
 *
 * fix-261201-01：视野 = 全文（不截断）；RECALL_MAX_EVIDENCE_BYTES 只约束 evidence[] 的证据单元上界。
 * 宿主声明了 `contextWindowTokens` ⇒ 按它算预算，装不下则截断并明说哪些轮未装入；
 * 未声明 ⇒ 不截断，provider 装不下会报错（按 #996 口径把失败传出去）。
 * 典型触发场景：宿主从 1M 窗口模型换到 256k 窗口模型，而归档正文是按 1M 攒的。
 *
 * 指纹的地址口径（issue #261127-15：**行主键**）：`round_no` + `row_key` + `msg_seq` ——稳定消息地址
 * （定义在 `src/store/message-rows.js` 的 `messageRowPosition`，由调用方从 `store.load()` 的消息上读出
 * 后透传）：消息行取行上的 `seq`、轮载体行取该消息在该行自己 `messages` 里的下标，两者都是行上的
 * 不可变位置 ⇒ 消息行被 `store.load()` 折进轮载体后地址仍同一个值（折行时已 stamp 上消息）。
 * （旧的内容寻址两个键已删：`textSha256`（那条消息整段正文的 sha256）与 `occurrence`（同轮内同正文
 * 第几次出现）——它们存在的唯一理由是「折进载体后位置会变」，那个前提不再成立。）
 * @param {string} question
 * @param {any[]} folds
 * @param {{ contextWindowTokens?: number }} [opts]
 * @returns {{ text: string, evidence: Array<{ round_no: number, row_key: string, msg_seq: number, charRange: [number, number], sha256: string, bytes: number }> }}
 */
export function buildRecallRequest(question, folds, opts) {
  /** @type {Array<{ round_no: number, row_key: string, msg_seq: number, charRange: [number, number], sha256: string, bytes: number }>} */
  const evidence = [];
  /** @type {Array<{ body: string, tokens: number, round_no: number, msg_seq: number }>} */
  const entries = [];

  for (const fold of folds ?? []) {
    const body = archivedBody(fold);
    const { slice, bytes } = prefixWithinBytes(body, RECALL_MAX_EVIDENCE_BYTES);
    // 行主键（issue #261127-15）：地址由调用方（有全轮消息的 recall_ask）按 `messageRowPosition`
    // 的口径算好透传；取不到稳定位置的折不会到这里（生成侧已跳过不可寻址的消息）。
    const round_no = Number.isInteger(fold?.round_no) ? fold.round_no : 0;
    // `row_key` 是行身份（同一轮里可能有多条带正文的行 ⇒ 只靠 `msg_seq` 会撞号，见
    // `src/store/message-rows.js` 的 `positionOfRowMessage`）。
    const row_key = typeof fold?.row_key === "string" ? fold.row_key : "";
    const msg_seq = Number.isInteger(fold?.msg_seq) ? fold.msg_seq : -1;
    // charRange 单位是 UTF-16 下标（`slice` 是 `body` 的前缀）；recall_read 在同一 (round_no, row_key, msg_seq)
    // 定位出的整段正文上按同样的下标切片，两侧口径一致才能比对 sha256。
    const charRange = /** @type {[number, number]} */ ([0, slice.length]);
    evidence.push({
      round_no,
      row_key,
      msg_seq,
      charRange,
      sha256: sha256Hex(slice),
      bytes,
    });
    entries.push({ body, tokens: estimateTokens(body), round_no, msg_seq });
  }

  // fix-261201-01：视野 = 全文（不截断）；RECALL_MAX_EVIDENCE_BYTES 只约束 evidence[] 的证据单元上界。
  // 宿主声明了 `contextWindowTokens` ⇒ 按它算预算，装不下则截断并明说哪些轮未装入；
  // 未声明 ⇒ 不截断，provider 装不下会报错（按 #996 口径把失败传出去）。
  const contextWindowTokens = opts?.contextWindowTokens;

  /** @type {string[]} */
  let parts;
  /** @type {string} */
  let truncationNotice = "";

  if (contextWindowTokens === undefined || contextWindowTokens === null) {
    // 未声明窗口：全文发，不截断。
    parts = entries.map((e) => e.body);
  } else {
    // 已声明窗口：算预算，判断装不装得下。
    // 固定开销 = system + 指令与固定文案 + 问题 + 输出保留
    const fixedUserText =
      "问题：\n" + (question ?? "") + "\n\n以下是可回忆的归档正文（每段是一条折的完整原文，只许指不许说）。\n" + DISCIPLINE_TEXT + "\n";
    const overheadTokens = estimateTokens(RECALL_SYSTEM_PROMPT) + estimateTokens(fixedUserText) + RECALL_MAX_TOKENS;
    const bodyBudget = contextWindowTokens - overheadTokens;

    // 按折累计 token，装不下的整折丢弃（不拆折）
    let accumulated = 0;
    parts = [];
    /** @type {string[]} */
    const droppedRounds = [];
    for (const entry of entries) {
      // 每折之间用 "\n\n---\n\n" 分隔（约 2 tokens）
      const separatorCost = parts.length > 0 ? 2 : 0;
      if (accumulated + separatorCost + entry.tokens > bodyBudget) {
        droppedRounds.push(`round ${entry.round_no} (msg_seq ${entry.msg_seq})`);
      } else {
        accumulated += separatorCost + entry.tokens;
        parts.push(entry.body);
      }
    }

    if (droppedRounds.length > 0) {
      truncationNotice = "\n[以下内容未装入可见范围：" + droppedRounds.join("、") +
        "。若答案在其中，请用 recall_read({pattern, fromRound, toRound}) 在全文检索。]\n";
    }
  }

  const text = [
    "问题：",
    question ?? "",
    "",
    "以下是可回忆的归档正文（每段是一条折的完整原文，只许指不许说）。",
    DISCIPLINE_TEXT + "\n",
    parts.join("\n\n---\n\n"),
    truncationNotice,
  ].join("\n");

  return { text, evidence };
}

/**
 * 解析回忆响应：`{answer, pointers[], uncertain}`。解析不出合法 JSON 时保守回落
 * （`answer` 用原始文本、`pointers=[]`、`uncertain=true`——宁可说不确定，不许假装笃定）。
 * @param {string} rawText
 * @returns {{ answer: string, pointers: Array<{ round: number, messageIndex: number, charRange: [number, number] }>, uncertain: boolean }}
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
        messageIndex: Number.isInteger(p.messageIndex) ? p.messageIndex : 0,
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
 * @param {{ question: string, folds: any[] }} input
 * @returns {Promise<any>}
 */
export async function recallOnce(deps, { question, folds }) {
  const { recallProviderPort, signal, addUsage, awaitWithAbort, timeoutMs, contextWindowTokens } = deps;

  // 端口优先，且**没有主 provider 兜底**：不提供 ⇒ 不可用（不抛、不降级）。
  const evaluator = recallProviderPort;
  if (evaluator === undefined || evaluator === null) {
    return { available: false, reason: "recallProvider 未提供：回忆能力不可用（不是降级）" };
  }

  const { text, evidence } = buildRecallRequest(question, folds, { contextWindowTokens });
  const request = {
    system: RECALL_SYSTEM_PROMPT,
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

  const rawText = textFromBlocks(blocksFor(response?.content));
  const parsed = parseRecallDecision(rawText);
  return {
    available: true,
    answer: parsed.answer,
    pointers: parsed.pointers,
    uncertain: parsed.uncertain,
    usage,
    raw: rawText,
    evidence,
  };
}
