// @ts-check
import { isMessageRow, messageRowPosition, assembleLogicalMessages } from "../store/message-rows.js";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { estimateTokens } from "../tokens.js";
// issue #896 §3-C（PR #969 复审③）：2 KiB 上限验证侧也要拦，与 recall-runner 生成侧共用同一常量。recall-runner 不 import 本文件，无循环。
import { RECALL_MAX_EVIDENCE_BYTES } from "../loop/recall-runner.js";
import { createScene } from "./scene.js";
// issue #1311：pattern 的匹配判据（子串 / 正则 / 非法回落）合并到 pattern-matcher 一份实现；
// 正则路径的 `exec` 改跑在 worker 线程里、由硬超时兜底——同步 exec 遇灾难性回溯会挂死整个进程。
import { compilePatternMatcher } from "./pattern-matcher.js";
// issue #1313：`load()` 会把未物化待办投影成尾部**伪行**（#1277 C3）；recall 直接遍历 `store.load()`
// 输出，必须先按引擎读口的同一判据剥离——否则伪行会被当成账本内容回给模型，据此生成的
// evidenceRef（charRange/sha256 落在伪行文本上）回验必失败（伪行不落盘，指不到真实行）。
import { isPendingProjectionRow } from "../store/input-pending.js";

/** 硬顶（issue #896 §3-B 写死的数，照抄）：单段摘录 300 tok、最多 5 段、单次返回总 1500 tok、概览 500 tok。 */
const MAX_SEGMENT_TOKENS = 300;
const MAX_SEGMENTS = 5;
/** 单次返回的段 token 总顶与概览顶——导出给测试引用（别在测试里手抄数字）。 */
export const MAX_TOTAL_TOKENS = 1500;
export const MAX_OVERVIEW_TOKENS = 500;
/** 摘录前后各保留的上下文字符数（§3-B「前后各留一点上下文窗口以便模型读懂」）。 */
const CONTEXT_CHARS = 80;
/**
 * 回显 `pattern` 的字符上限（copilot #964 ②）：pattern 也计入返回总量，无上限原样回显
 * 会让「段 ≤1500 + 概览 ≤500」的预算被一个超长 pattern 击穿。截断带 `patternTruncated:true`。
 */
export const MAX_PATTERN_ECHO_CHARS = 200;

/**
 * 计算 JSON 序列化后的 UTF-8 字节长度。
 * @param {any} value
 * @returns {number}
 */
function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** @param {any} v @returns {boolean} */
function isPositiveInt(v) {
  return Number.isSafeInteger(v) && v >= 1;
}

/**
 * 账本行是否被宿主撤销（issue #896 缺陷②：cancelled 三路统一）。
 * 撤销轮（`cancelled === true`，宿主 steer/abort 后作废的轮）对「账本里有什么」一律**不算数**：
 * 模型不该看到一份「成功形状的旧内容」。三处共用此判据，绝不复制三份：
 *   ① 逐字模式 recallRead（消息行 / 轮载体行两条拼接路）；
 *   ② grep 模式 collectHits（命中收集）；
 *   ③ collectRoundMessagesInRange（`recall_ask` 与 evidence 回验共用）。
 * `row?.` 不是洁癖：访问器是宿主注入的，可能给出 null / 非对象行。
 * @param {any} row
 * @returns {boolean}
 */
function isCancelledRow(row) {
  return row?.cancelled === true;
}

/**
 * evidenceRef 形状校验（§3-C + issue #261127-15：**行主键**）：合法返回 null，否则返回报错原因（上层据此报 invalid）。
 * 只校结构（round_no/row_key/msg_seq/charRange/sha256 都在且形对），不对内容做真假判断。
 * 身份口径是**行主键**：`round_no` + `row_key` + `msg_seq` 合起来才是本轮内**唯一**的消息地址（口径在
 * `src/store/message-rows.js` 的 `messageRowPosition`：消息行取行上的 `seq`、轮载体行取该消息在
 * **该行自己的** `messages` 里的下标——两者都是行上的不可变位置，消息行被 `store.load()` 折进载体
 * 也不变，同轮再落一条消息行也不改既有消息的地址）。
 * 上一版的内容寻址（`round` + `textSha256` + `occurrence`）与更早的位置寻址（`round`+`messageIndex`）
 * 一律 invalid——**不迁移**（该能力尚未发布，明确不兼容）：旧 ref 里没有 `msg_seq` / `row_key`，这里直接判 invalid。
 * @param {any} ref
 * @returns {string|null}
 */
function evidenceRefShapeError(ref) {
  if (ref === null || typeof ref !== "object" || Array.isArray(ref)) {
    return "evidenceRef 必须是指纹对象（round_no/row_key/msg_seq/charRange/sha256）";
  }
  if (!isPositiveInt(ref.round_no)) return "evidenceRef.round_no 必须是 ≥1 的正整数（行主键下定位必需）";
  // `row_key` 是地址的**行身份**分量：同一轮里可以有多条带正文的行（引擎为不同 control slot 各写一条），
  // 只靠 `msg_seq` 会撞号 ⇒ 缺它一律 invalid，不猜。
  if (typeof ref.row_key !== "string" || ref.row_key === "") {
    return "evidenceRef.row_key 必须是非空字符串（行身份；只靠 msg_seq 在同一轮里不唯一）";
  }
  if (!(Number.isSafeInteger(ref.msg_seq) && ref.msg_seq >= 0)) {
    return "evidenceRef.msg_seq 必须是 ≥0 的整数（本轮内的稳定消息位置）：缺失 ⇒ invalid（旧的内容寻址格式不迁移）";
  }
  const cr = ref.charRange;
  if (!Array.isArray(cr) || cr.length !== 2 || !cr.every((/** @type {any} */ n) => Number.isSafeInteger(n) && n >= 0)) {
    return "evidenceRef.charRange 必须是两个 ≥0 整数的数组 [start, end]";
  }
  if (cr[0] > cr[1]) return "evidenceRef.charRange 的 start 不得大于 end";
  if (typeof ref.sha256 !== "string" || ref.sha256.length === 0) return "evidenceRef.sha256 必须是非空字符串";
  return null;
}

/**
 * 从一条消息里取出**逐块**的原文数组（copilot #964 ④：绝不拼接）。
 * 拼成整条正文再 grep 会让正则跨拼接边界命中，返回的 excerpt 就成了「原文里没有的切片」。
 * string content ⇒ 单元素；块数组 ⇒ 每个 text 块一项（string 块直接用其原文，不改写）；其余 ⇒ 空数组。
 * issue #1152：`tool_result` 块的正文也要取出来——被折叠的工具结果恰恰都装在这里，旧版把整个
 * `tool_result` 丢弃 ⇒ grep（collectHits）与 slice（collectRoundMessagesInRange / recall_ask）恒看不到，
 * 逐字模式省掉大 tool_result 后 hint 又教「改用 pattern 检索」= 死路。内层口径与外层一致：
 * `block.content` 是字符串 ⇒ 一个 unit；是 text 块数组 ⇒ **每个内层 text 块各一个 unit**（沿用「绝不
 * 跨块拼接」口径：拼接会让正则跨边界命中，返回原文里不存在的 excerpt，见 recall-pattern-896）。
 * 其余块（image / 无 content 的 tool_result 等）仍 ⇒ 空数组，逐字不变。
 * issue #1155：`tool_use` 块（`{type:"tool_use", id, name, input}`）的**入参**也要能搜——工具调用的
 * `path` / `command` 等字面值常常是账本里唯一留下的线索。口径：**只搜 input，`name` 不单独产 unit**；
 * `input` 是字符串 ⇒ 原样一个 unit；是对象（非 null，含数组）⇒ `JSON.stringify(input)` 一个 unit
 * （确定性序列化，键序即写入序）；`input` 缺席 / null / 空串 ⇒ 不产 unit（末尾 `.filter(Boolean)`
 * 也兜住空串，不让它参与匹配）。仍是**逐块独立 unit、不跨块拼接**：excerpt 永远只可能是某一块的切片。
 * @param {any} message
 * @returns {string[]}
 */
function messageTextUnits(message) {
  if (message === null || typeof message !== "object") return [];
  let content = message.content;
  if (content === undefined) content = message.text;
  if (typeof content === "string") return [content];
  if (Array.isArray(content)) {
    return content
      .flatMap((/** @type {any} */ block) => {
        if (typeof block === "string") return [block];
        if (block && block.type === "text" && typeof block.text === "string") return [block.text];
        // tool_result：把内层正文逐个摊成 unit（不拼接），与外层 text 块同一口径。
        if (block && block.type === "tool_result") {
          const inner = block.content;
          if (typeof inner === "string") return [inner];
          if (Array.isArray(inner)) {
            return inner
              .map((/** @type {any} */ b) => {
                if (typeof b === "string") return b;
                if (b && b.type === "text" && typeof b.text === "string") return b.text;
                return "";
              })
              .filter(Boolean);
          }
          return [];
        }
        // tool_use：只摊入参（`name` 不产 unit）。字符串原样；对象确定性序列化成一个 unit；
        // 缺席 / null / 空串 ⇒ 不产 unit。循环引用等 stringify 异常按「取不到正文」处理，绝不抛。
        if (block && block.type === "tool_use") {
          const input = block.input;
          if (typeof input === "string") return input === "" ? [] : [input];
          if (input !== null && typeof input === "object") {
            try {
              const serialized = JSON.stringify(input);
              return typeof serialized === "string" && serialized !== "" ? [serialized] : [];
            } catch {
              return [];
            }
          }
          return [];
        }
        return [];
      })
      .filter(Boolean);
  }
  return [];
}

/**
 * 取 `s` 的前缀，使其 token 数 ≤ `cap`。返回 cut=true 表示被切过。
 * 前缀 token 数随长度单调不减，故二分找最大可行长度。
 * @param {string} s
 * @param {number} cap
 * @returns {{ text: string, cut: boolean }}
 */
function fitPrefix(s, cap) {
  if (estimateTokens(s) <= cap) return { text: s, cut: false };
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(s.slice(0, mid)) <= cap) lo = mid;
    else hi = mid - 1;
  }
  return { text: s.slice(0, lo), cut: true };
}

/**
 * 把回显给调用方的 `pattern` 截到 {@link MAX_PATTERN_ECHO_CHARS} 字符（copilot #964 ②）。
 * 只取前缀，绝不改写：返回的截断值必须是原 pattern 的切片。
 * @param {string} pattern
 * @returns {{ text: string, truncated: boolean }}
 */
function clipPattern(pattern) {
  if (pattern.length <= MAX_PATTERN_ECHO_CHARS) return { text: pattern, truncated: false };
  return { text: pattern.slice(0, MAX_PATTERN_ECHO_CHARS), truncated: true };
}

// （旧版的 `compileMatcher` 已删：与 recall-runner 的 `compileSubMatcher` 是同一判据拄了两遍，
// issue #1311 合并成一份 → `src/tools/pattern-matcher.js` 的 `compilePatternMatcher`。）
/**
 * 从命中位置切一段逐字原文，前后各带一点上下文；整段 token 超单段硬顶则收窄上下文，
 * 连命中本身都装不下时从前缀截（此时 clamped=true ⇒ 上层据此报 truncated）。
 * @param {string} text
 * @param {number} matchStart
 * @param {number} matchEnd
 * @returns {{ excerpt: string, clamped: boolean }}
 */
function clampExcerpt(text, matchStart, matchEnd) {
  let radius = CONTEXT_CHARS;
  let clamped = false;
  for (;;) {
    const start = Math.max(0, matchStart - radius);
    const end = Math.min(text.length, matchEnd + radius);
    const excerpt = text.slice(start, end);
    if (estimateTokens(excerpt) <= MAX_SEGMENT_TOKENS) return { excerpt, clamped };
    if (radius === 0) {
      const fit = fitPrefix(text.slice(matchStart), MAX_SEGMENT_TOKENS);
      return { excerpt: fit.text, clamped: true };
    }
    radius = Math.floor(radius / 2);
    clamped = true;
  }
}

/**
 * 创建 `recall_read` 内置工具的工厂（issue #896 C1，B 层加 pattern/区间/硬顶/三态 §3-B）。
 *
 * 默认不挂进任何既有默认工具列表——由宿主显式挂载。
 *
 * 数据源是**账本本身**（`store.load(runId)` 的行），不是折叠快照 `foldedPayload`：
 * `foldedPayload` 是有界去重后的快照、不是轮的完整切片，天生还原不出轮；而账本完整、
 * 且每条消息都记着自己的轮号。轮号直接取账本上记的 `record.round`，不重算、不按下标猜。
 *
 * 两种模式：
 * - **逐字模式**（不给 `pattern`）：按 `round` 取回整轮原始消息，`status` 为 found / not_folded。
 * - **grep 模式**（给非空字符串 `pattern`）：在 `[fromRound, toRound]`（缺省用 `round` 当锚，
 *   再缺省全区间）里逐字检索，返回命中段列表；`status` 为 found / no_match / truncated /
 *   unrecoverable / empty 三态之一。
 *
 * @param {{ readLedgerRows?: () => Promise<any[]> | any[], patternTimeoutMs?: number }} [options]
 *   `readLedgerRows`：只读访问器，返回该 run 的账本行（`store.load(runId)` 的输出）。
 *   `patternTimeoutMs`（issue #1311）：单次正则匹配的硬超时（毫秒），缺省走
 *   `pattern-matcher` 的 `DEFAULT_PATTERN_TIMEOUT_MS`；超时 ⇒ 结果里 `matchedBy:"regex_timeout"`
 *   + `patternTimedOut:true`，**不会被当成「没命中」**。
 * @returns {{ definitions: object[], executeTool: (req: any) => Promise<string> }}
 */
export function createBuiltinRecallTools(options = {}) {
  const accessor = options?.readLedgerRows;
  if (typeof accessor !== "function") {
    throw new TypeError("createBuiltinRecallTools requires options.readLedgerRows to be a function");
  }
  // issue #1311：超时预算可配（宿主/测试），不传则由 pattern-matcher 取缺省值。
  const patternTimeoutMs = options?.patternTimeoutMs;

  const TOOL_DEFINITION = {
    name: "recall_read",
    // issue #1162：描述瘦身——只留「何时用 / 参数 / 返回」。被删掉的实现细节（逐字模式按整条逻辑消息
    // 截断与 `messagesOmitted` / `totalBytes`、grep 模式的 `segmentsOmitted`、`partOf` 分片口径、
    // `scope` 只有 run 等）逐条落在 `docs/host-consumer-contract.md` / `_cn.md`（EN/CN 同步）。
    description:
      "when-to-use：首选回忆入口——确定性、逐字回账本、不花模型钱的回忆手段，优先于 recall_ask"
      + "（账本始终保留每轮正文；不做改写，摘录是原文切片）。"
      + "给 round ⇒ 取回该轮整段原始消息；给 pattern（可配 fromRound / toRound 收窄）⇒ grep 式检索："
      + "默认子串，pattern 含正则元字符时按正则（非法回落子串；超过 500 字符按子串）；正则没跑完会如实报"
      + " matchedBy=regex_timeout + patternTimedOut:true（未搜完 ≠ 没命中）；给 evidenceRef ⇒ 按指纹切片逐字回验。"
      + "round 与 pattern 至少给一个（都没给 ⇒ status: invalid；给了 evidenceRef 时除外）；round 是账本轮号（1 起）。"
      + "pattern 打捞策略：先猜高辨识度字面（函数名、路径、行号、错误文案等），不命中就换 pattern 或收窄"
      + " fromRound / toRound 多次尝试，不要只试一次就放弃。注意 pattern 也会搜到本轮自己的 tool_use 入参"
      + "与本报告文本，宽 pattern 会自匹配（例如只搜 `文件名:行号`），优先加高辨识度上下文或收窄轮区间规避。"
      + "round 模式受 1500 token 顶约束（量的是序列化回包 `estimateTokens(JSON.stringify(messages))` 的估算 token）："
      + "超限按连续前缀保留整条逻辑消息，返回 truncated:true 并带 messagesOmitted / totalBytes / hint"
      + "（这些报告字段另计，不在 1500 顶内）；大结果改用 pattern 分段取。"
      + "返回 status：found / no_match / empty / not_folded / invalid / error / stale / unrecoverable / truncated；"
      + "截断时不静默，带 truncated:true 与省略量。",
    inputSchema: {
      type: "object",
      properties: {
        round: { type: "integer", minimum: 1 },
        pattern: { type: "string", minLength: 1, description: "grep 式检索；含 . * + ? ( ) [ ] { } | ^ $ \\ 时按正则，否则按子串；回显时截到 200 字符并带 patternTruncated" },
        fromRound: { type: "integer", minimum: 1, description: "检索轮区间下界（含端点）" },
        toRound: { type: "integer", minimum: 1, description: "检索轮区间上界（含端点）" },
        scope: { type: "string", enum: ["run"], default: "run" },
        // issue #896 §3-C：第三种模式——按引擎落下的指纹切片逐字取回并验影子。
        evidenceRef: {
          type: "object",
          description: "引擎落进 record.recallEvidence 的切片指纹；给了它就进 evidence 模式（优先级高于 round/pattern）。定位口径是**行主键**：round_no + row_key + msg_seq 三者合起来才是一条正文的稳定地址（row_key 是行身份：同一轮可有多条带正文的行，只靠 msg_seq 会撞号；msg_seq 是本轮内的消息位置，折进载体也不变）；三者定位都必需",
          properties: {
            round_no: { type: "integer", minimum: 1, description: "定位必需的轮号（1 起）" },
            // copilot 复审（PR #981 终验）：schema 少写 `row_key` 而运行时强制它 ⇒ 合规调用方按 schema
            // 构造会被判 invalid。`additionalProperties: true` 允许这个字段，但**允许**不等于**告知**。
            row_key: {
              type: "string",
              minLength: 1,
              description: "行身份（`dedupKey` ?? `roundKey`）：同一轮里可以有多条带正文的行（引擎为不同 control slot 各写一条），"
                + "只靠 msg_seq 会撞号 ⇒ 缺它一律 invalid",
            },
            msg_seq: { type: "integer", minimum: 0, description: "本轮内的稳定消息位置：消息行是行上的 seq，轮载体行是该消息在该行 messages 里的下标" },
            charRange: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 2, maxItems: 2 },
            sha256: { type: "string", minLength: 1 },
            bytes: { type: "integer", minimum: 0 },
          },
          required: ["round_no", "row_key", "msg_seq", "charRange", "sha256"],
          additionalProperties: true,
        },
      },
      // ①（copilot #964 P0）：不再 required:["round"]——本功能的全部价值就是「记不得第几轮」时
      // 用 pattern 检索，硬 required 会让合规调用方没法只给 pattern。“至少给一个”在入口处校。
      additionalProperties: false,
    },
  };

  // issue #1093（M1）：分发骨架已收进 `createScene`（见下方 return）——本工厂不再各写 executeTool 适配器。

  async function recallRead(/** @type {any} */ input) {
    // issue #896 §3-C：第三模式——给了 `evidenceRef` 就进 evidence 校验（优先级最高）。
    // 放在最前面，既有的 round / pattern 输入从不带 `evidenceRef`，两条既有路径逐字不变。
    if (input?.evidenceRef !== undefined && input?.evidenceRef !== null) {
      return evidenceRead(input.evidenceRef);
    }
    // ①（copilot #964 P0）：round 与 pattern 至少给一个——schema 已不再 required round，
    // 两个都没给才在这里判 invalid（只给 round 的逐字模式行为逐字不变）。
    const hasPattern = input.pattern !== undefined && input.pattern !== null;
    const hasRound = input.round !== undefined && input.round !== null;
    if (!hasPattern && !hasRound) {
      return JSON.stringify({
        status: "invalid",
        reason: "round 与 pattern 至少给一个（round 逐字取回整轮，pattern 做 grep 式检索）",
      });
    }

    // 给了 pattern（哪怕类型不对）⇒ 进 grep 模式，那里再校验；不给 pattern 才走逐字模式，
    // 逐字模式先校验 round 再校验 scope（与既有行为逐字一致）。
    if (hasPattern) {
      return grepRead(input);
    }

    const { round } = input;

    if (!isPositiveInt(round)) {
      return JSON.stringify({ status: "invalid", reason: "round 必须是 ≥1 的正整数", round });
    }

    const scope = input.scope ?? "run";
    if (scope !== "run") {
      return JSON.stringify({ status: "invalid", reason: "scope 仅支持 run", round });
    }

    let rows;
    try {
      rows = await accessor();
    } catch {
      return JSON.stringify({ status: "error", reason: "无法读取账本", round });
    }
    if (!Array.isArray(rows)) rows = [];
    // issue #1313：剥掉 pending 投影伪行（与 `load()` 读口同一判据），否则逐字模式会把
    // 还没物化的待办正文当成第 N 轮账本内容回给模型。
    rows = rows.filter((/** @type {any} */ row) => !isPendingProjectionRow(row));

    // 口径①：消息行（kind==="message"）里 round===N 的那些，按 seq 升序（含 `partOf` 分片行）
    //   （seq 相同保持落盘先后：V8 的 Array#sort 稳定，先按原序入桶再按 seq 排序即可）。
    //   正常轮的正文已被 store.load() 折进轮载体、消息行被吸走，所以这里只剩崩溃轮（无载体）。
    const orderedMessageRows = rows
      .map((/** @type {any} */ row, /** @type {number} */ index) => ({ row, index }))
      // `row?.` 不是洁癖：访问器是**宿主注入**的（`readLedgerRows`），返回 `null` / 非对象行时
      // `row.round` 会抛 `Cannot read properties of null`——工具里抛异常等于整轮 run 死掉，
      // 而「账本里有一行是 null」这种事不该有这种代价（#896 C1 的 null 安全洞，fuzz 实测到）。
      // #896 缺陷②：cancelled 行不算数——与 grep / collectRoundMessagesInRange 同一判据（isCancelledRow）。
      // copilot 复审 PR #1028 终验：**空 `messages` 行也要排除**——它会登记 `partOf` 键，后续分片
      // 命中时对着 `undefined` 合并 ⇒ 工具内抛异常（工具抛异常 = 整轮 run 死）。折叠侧早有这条
      // （`isFoldableMessageRow` 的 `messages.length > 0`），这里漏了。
      .filter(({ row }) => !isCancelledRow(row) && isMessageRow(row) && row?.round === round
        && Array.isArray(row?.messages) && row.messages.length > 0)
      .sort((/** @type {any} */ a, /** @type {any} */ b) => (a.row.seq - b.row.seq) || (a.index - b.index))
      .map(({ row }) => row);

    // 口径②：轮载体行（非消息行、自带 messages 的旧/正常格式）里 round===N 的，直接取其 messages。
    const carrierRows = rows
      .filter((/** @type {any} */ row) => !isCancelledRow(row) && !isMessageRow(row) && row?.round === round && Array.isArray(row?.messages));

    // **先装配成逻辑消息，再截断**（copilot 复审 PR #1028 阻塞①）：`partOf` 行是**同一条逻辑消息的
    // 分片**（一轮的多个 `tool_result` 每个一成型就落一行），不是独立消息。旧版直接
    // `[...①.flatMap(messages), ...②.flatMap(messages)]` 拼**物理数组项**再按项从尾部截断 ⇒ 分片会被
    // 截在一条逻辑消息的**中间**：实测一条 3 片的 `tool_result` 只返回 seq 0 那一小片（另两片被丢）
    // ⇒ `tool_use` 还在、它的 `tool_result` 只剩第一片 ⇒ 模型看到一条**看起来成功的残缺工具结果**
    // （比“少一条消息”更糟）。装配口径不另造一份：直接走折叠侧的 `assembleLogicalMessages`
    // （`src/store/message-rows.js`，`foldMessageRows` 内层循环就是它）⇒ 同一 `partOf` 组内按 `seq`、
    // 组间按首片 `seq`，与账本折叠结果逐字一致；无 `partOf` 的行自成一条。
    const messages = assembleLogicalMessages([...orderedMessageRows, ...carrierRows]);

    if (messages.length === 0) {
      return JSON.stringify({
        status: "not_folded",
        round,
        message: `账本里没有第 ${round} 轮的正文（recall_read 读的是账本，不限于已折轮次）`,
      });
    }

    // issue #896 缺陷①：逐字模式加顶（「折叠正文不进主上下文」这条不变量此前在逐字模式上是破的）。
    // **预算口径（依据）**：grep 模式实际是「摘录 ≤ MAX_TOTAL_TOKENS + 概览 ≤ MAX_OVERVIEW_TOKENS」；
    //   逐字模式没有「概览」概念 ⇒ 只用 **MAX_TOTAL_TOKENS 一档**（=1500），不照抄 1500+500。
    //   量的是**序列化后的回包**（`estimateTokens(JSON.stringify(payload))`），与 grep 的整包硬顶同口径
    //   （copilot #964 第三轮：量原文会被 JSON 转义击穿，故一律量回包）。
    // **装载粒度（copilot 复审 PR #1028 阻塞①改写）**：单位是**一条逻辑消息**（已按 `partOf` 装配完，
    //   见上）——一条要么**整条进**、要么**整条不进**，不许半条、也不许只给半组分片：半条会让
    //   `tool_use` / `tool_result` 配对断掉，且返回的每条逻辑消息必须与账本折出来的那条 deepEqual。
    //   丢弃从尾部往前推 ⇒ 返回恒为「从第一条起的连续若干整条」，绝不跳着装后面的。
    // **报账口径（写死）**：**没超顶时返回里不出现 `truncated` 键**（不在每发请求里念一遍废话）；
    //   超顶才带 `truncated:true` + `messagesOmitted` + `totalBytes`（**全部**逻辑消息的真实字节数，
    //   非返回子集）+ 一句可执行的收窄指引。
    //   `messagesOmitted` 与 `messageCount` **同口径**：两者数的都是**逻辑消息条数**（一条带 N 片的
    //   聚合 `tool_result` 算 **1** 条），不是物理行数——二选一，不混（阻塞①第 3 条）。
    const totalBytes = byteLength(messages);
    /** @param {any[]} kept @param {boolean} trunc @returns {any} */
    const build = (kept, trunc) => {
      const base = {
        status: "found",
        round,
        messageCount: kept.length,
        byteLength: byteLength(kept),
        messages: kept,
      };
      if (!trunc) return base;
      return {
        ...base,
        truncated: true,
        messagesOmitted: messages.length - kept.length,
        totalBytes,
        // 可执行的收窄指引：怎么把这一轮压回预算内。
        hint: `第 ${round} 轮正文超出 ${MAX_TOTAL_TOKENS} token 顶，已按整条逻辑消息粒度截断（省略 ${messages.length - kept.length} 条逻辑消息（同一 partOf 的分片算一条），共 ${totalBytes} 字节）；改用 pattern 检索该轮、或用 fromRound/toRound 收窄轮区间再取`,
      };
    };

    // 先试整轮原样返回——没超顶就不出现 truncated（口径见上）。
    let payload = build(messages, false);
    // 预算只量**正文（messages 序列化后的回包）**，不量报账字段：
    //   copilot #964 的提醒是「grep 实际是摘录 ≤1500 + 概览 ≤500，不是整个 JSON 1500」——
    //   即**内容一档 + 报告一档**分开算。逐字模式没有「概览」，但 `truncated` / `messagesOmitted` /
    //   `totalBytes` / `hint` 是与 grep 概览同类的**报告开销**（都是小而固定的串），允许叠在顶之上。
    //   ⇒ 一条接近顶的单条真实消息仍能被**整条**取回（#898-3 的召回兜底不因此破），
    //     而整包也因此与 grep 同量级封顶（≈ MAX_TOTAL_TOKENS + 报告串），不会失控。
    // 装载：超顶就从末尾**整条逻辑消息**丢到正文回到预算内（一条装不下就整条不装；丢到空仍超也只留报账字段）。
    if (estimateTokens(JSON.stringify(messages)) > MAX_TOTAL_TOKENS) {
      let end = messages.length;
      do {
        end -= 1;
        payload = build(messages.slice(0, end), true);
      } while (end > 0 && estimateTokens(JSON.stringify(messages.slice(0, end))) > MAX_TOTAL_TOKENS);
    }
    return JSON.stringify(payload);
  }

  /**
   * 按**行主键** `(round_no, row_key, msg_seq)` 在账本里取回那条消息的整段正文；取不到返回 null。
   * 地址口径不另造一套：直接走 `collectRoundMessagesInRange`，它逐条问 `messageRowPosition`
   * （`src/store/message-rows.js`，与折叠侧 `stampRowPosition` 同一份定义）——生成侧与校验侧因此
   * 对同一条消息算出的地址逐字相同，这是「折行不变性」的实现前提（上一版内容寻址的理由——
   * 「行身份在 `store.load()` 后会漂」——已经被折行时 stamp 上去的**不可变行位置**替掉）。
   * 轮内顺序口径与生成侧一致（消息行按 seq 升序在前、轮载体行在后）。
   * @param {any[]} rows
   * @param {number} round_no 轮号（定位必需）
   * @param {number} msg_seq 本轮内的稳定消息位置
   * @returns {string|null}
   */
  function ledgerTextAtRowKey(rows, round_no, row_key, msg_seq) {
    const bound = Number.isSafeInteger(round_no) ? round_no : -1;
    const entries = collectRoundMessagesInRange(Array.isArray(rows) ? rows : [], bound, bound);
    const hit = entries.find(
      (/** @type {any} */ e) => e.round_no === round_no
        && e.row_key === row_key
        && e.msg_seq === msg_seq,
    );
    return hit === undefined ? null : hit.text;
  }

  /**
   * evidence 模式（§3-C + issue #261127-15 行主键）：拿引擎落下的指纹回账本逐字取回并**重算 sha256** 验影子。
   * 定位口径：行主键 (round_no, row_key, msg_seq)（见 `ledgerTextAtRowKey`）。三态：重算一致⇒found + 逐字原文；
   * 定位到了但 sha256 不一致⇒stale（影子对不上原文，绝不回一份“差不多的”）；
   * `(round_no, row_key, msg_seq)` 指不到任何消息⇒invalid。
   * 四既有校验（空切片 / 越界 / bytes 不符 / >2 KiB）全部保留，且全在 sha 比较之前判。
   * @param {any} ref
   * @returns {Promise<string>}
   */
  async function evidenceRead(ref) {
    const shapeReason = evidenceRefShapeError(ref);
    if (shapeReason !== null) {
      return JSON.stringify({ status: "invalid", reason: shapeReason, evidenceRef: ref });
    }
    const { round_no, row_key, msg_seq, charRange, sha256 } = ref;

    let rows;
    try {
      rows = await accessor();
    } catch {
      return JSON.stringify({ status: "error", reason: "无法读取账本", evidenceRef: ref });
    }
    if (!Array.isArray(rows)) rows = [];

    const text = ledgerTextAtRowKey(rows, round_no, row_key, msg_seq);
    if (text === null) {
      // issue #1013：ref 指向的行被撤回（账本里仍在、但不再进模型视图）⇒ 给一条**专门原因**，
      // 不混进通用的「找不到」，也不冒充 `not_folded`（撤回与「没折」是两回事）。原因码 `retracted`。
      const retracted = rows.some((row) => row?.cancelled === true
        && row?.round === round_no
        && (row?.dedupKey ?? row?.roundKey) === row_key);
      if (retracted) {
        return JSON.stringify({
          status: "invalid",
          reasonCode: "retracted",
          reason: "该 ref 指向的轮次已被撤回（retracted）：那一行仍在账本里，但不再进任何模型视图，evidence 也不再回验",
          evidenceRef: ref,
        });
      }
      return JSON.stringify({
        status: "invalid",
        reason: `台账里没有这个 ref（第 ${round_no} 轮里没有 msg_seq=${msg_seq} 那条可寻址的消息）`,
        evidenceRef: ref,
      });
    }

    const rangeStart = charRange[0];
    const rangeEnd = charRange[1];
    // PR #969 复审③：三条校验缺一不可，全在 sha 比较之前判（否则空/越界会先被判成 stale）。
    // 校验 1：空切片一律 invalid（旧 bug：[0,0] + 空串 sha256 恒 found，账本怎么改都对得上）。
    if (!(rangeEnd > rangeStart)) {
      return JSON.stringify({ status: "invalid", reason: `空切片：charRange [${rangeStart}, ${rangeEnd}] 的 end 必须严格大于 start（空区间一律 invalid）`, evidenceRef: ref });
    }
    // 校验 2：越界 invalid（JS 的 slice 会把越界夹成整段，不先拦就误判 stale/found）。
    if (rangeEnd > text.length) {
      return JSON.stringify({ status: "invalid", reason: `越界：charRange end=${rangeEnd} 超出原文长度 ${text.length}`, evidenceRef: ref, textLength: text.length });
    }
    const slice = text.slice(rangeStart, rangeEnd);
    const bytes = Buffer.byteLength(slice, "utf8");
    // 校验 3a：2 KiB 上限在验证侧同样拦（不能只在生成侧夹断）。
    if (bytes > RECALL_MAX_EVIDENCE_BYTES) {
      return JSON.stringify({ status: "invalid", reason: `切片 ${bytes} 字节超过 ${RECALL_MAX_EVIDENCE_BYTES} 字节上限（验证侧也拦）`, evidenceRef: ref, actualBytes: bytes });
    }
    // 校验 3b：bytes 对不上 invalid（ref 声明字节数 ≠ 账本原文切片实际字节数）。
    if (ref.bytes !== undefined && ref.bytes !== bytes) {
      return JSON.stringify({ status: "invalid", reason: `bytes 对不上：ref.bytes=${ref.bytes} 不等于账本原文切片实际字节 ${bytes}`, evidenceRef: ref, actualBytes: bytes });
    }
    const actualSha = createHash("sha256").update(slice, "utf8").digest("hex");
    if (actualSha === sha256) {
      return JSON.stringify({
        status: "found",
        evidenceRef: ref,
        text: slice,
        bytes,
      });
    }
    return JSON.stringify({
      status: "stale",
      reason: "影子对不上原文：台账里的切片与指纹的 sha256 不一致（绝不回一份差不多的）",
      evidenceRef: ref,
      expectedSha: sha256,
      actualSha,
      actualBytes: bytes,
    });
  }

  /**
   * grep 模式：pattern + [fromRound, toRound] 区间内的确定性回忆。
   * @param {any} input
   * @returns {Promise<string>}
   */
  async function grepRead(input) {
    const scope = input.scope ?? "run";
    if (scope !== "run") {
      return JSON.stringify({ status: "invalid", reason: "scope 仅支持 run" });
    }

    const { pattern } = input;
    if (typeof pattern !== "string") {
      return JSON.stringify({ status: "invalid", reason: "pattern 必须是字符串" });
    }
    if (pattern.length === 0) {
      return JSON.stringify({ status: "invalid", reason: "pattern 不能为空字符串" });
    }
    // ②（copilot #964）：回显的 pattern 截到 200 字符，否则硬顶管不住返回 JSON 总量。
    const echo = clipPattern(pattern);

    const { fromRound, toRound } = input;
    if (fromRound !== undefined && !isPositiveInt(fromRound)) {
      return JSON.stringify({ status: "invalid", reason: "fromRound 必须是 ≥1 的正整数", fromRound });
    }
    if (toRound !== undefined && !isPositiveInt(toRound)) {
      return JSON.stringify({ status: "invalid", reason: "toRound 必须是 ≥1 的正整数", toRound });
    }
    if (fromRound !== undefined && toRound !== undefined && fromRound > toRound) {
      return JSON.stringify({ status: "invalid", reason: "fromRound 不得大于 toRound", fromRound, toRound });
    }

    let rows;
    try {
      rows = await accessor();
    } catch {
      return JSON.stringify({ status: "error", reason: "无法读取账本" });
    }
    if (!Array.isArray(rows)) rows = [];
    // issue #1313：剥掉 pending 投影伪行（同上：与 `load()` 读口同一判据）——伪行既不该
    // 被 grep 命中，也不该参与「账本里有什么」的 empty / unrecoverable 分类。
    rows = rows.filter((/** @type {any} */ row) => !isPendingProjectionRow(row));

    // 账本级分类（三态里的 empty / unrecoverable 是对整个 run 的判断，与检索区间无关）。
    let ledgerHasAnyMessage = false;
    let ledgerHasRoundRows = false;
    for (const /** @type {any} */ row of rows) {
      // #896 缺陷②：cancelled 行不算数——与逐字 / collectHits 同一判据，使「账本里有什么」的三态分类也一致。
      if (isCancelledRow(row)) continue;
      if (isPositiveInt(row?.round)) ledgerHasRoundRows = true;
      if (Array.isArray(row?.messages) && row.messages.length > 0) ledgerHasAnyMessage = true;
    }
    if (!ledgerHasAnyMessage && !ledgerHasRoundRows) {
      return JSON.stringify({
        status: "empty",
        pattern: echo.text,
        patternTruncated: echo.truncated,
        message: "账本里一条正文都没有（既没折过、也没跑过任何轮）",
        segments: [],
        matchCount: 0,
        segmentsOmitted: 0,
        truncated: false,
      });
    }
    if (!ledgerHasAnyMessage && ledgerHasRoundRows) {
      return JSON.stringify({
        status: "unrecoverable",
        pattern: echo.text,
        patternTruncated: echo.truncated,
        message: "账本里有轮行，但没有任何 messages（正文没存）",
        segments: [],
        matchCount: 0,
        segmentsOmitted: 0,
        truncated: false,
      });
    }

    // 检索区间：显式 fromRound/toRound 优先，其次用 round 当锚，再缺省全区间。
    const anchor = isPositiveInt(input.round) ? input.round : null;
    const windowFrom = fromRound ?? anchor ?? 1;
    const windowTo = toRound ?? anchor ?? Number.MAX_SAFE_INTEGER;

    // issue #1311：判据合并到 pattern-matcher；正则路径的 exec 跑在 worker 里、由硬超时兜底，
    // 故这里必须 await，并把「没跑完」（超时 / worker 故障）当**独立结局**回报。
    const matcher = compilePatternMatcher(pattern, { timeoutMs: patternTimeoutMs });
    // ③（copilot #964）：夹断是 **run 级事实**，扫全部行、不受检索窗口限制
    // ⇒ 宁可多报 truncated，不许漏报（变量名也从 clampedInWindow 改为 archiveClamped）。
    const { hits, archiveClamped, scan } = await collectHits(rows, windowFrom, windowTo, matcher);
    // 回显给调用方的 matchedBy：超时是独立结局 ⇒ `regex_timeout`（不是 `regex`，更不是「没命中」）。
    const matchedBy = scan.timedOut ? "regex_timeout" : matcher.matchedBy;

    // worker 本身跑不起来（故障）⇒ 正则**一条都没扫**，报 error；绝不回一份「没命中」的假成功。
    if (scan.error !== null) {
      return JSON.stringify({
        status: "error",
        reason: `正则没能跑完（worker 匹配引擎故障：${scan.error}）——绝不把「没跑完」当成「没命中」`,
        pattern: echo.text,
        patternTruncated: echo.truncated,
        matchedBy: matcher.matchedBy,
        patternTimedOut: false,
        patternTooLong: matcher.patternTooLong,
        segments: [],
        matchCount: 0,
        segmentsOmitted: 0,
        truncated: false,
      });
    }

    if (hits.length === 0) {
      // issue #1311：正则超时 ⇒ **没搜完**，不能报 no_match（那句「确实没有匹配」就是谎报）。
      // 不新增 status 枚举：复用既有 `truncated`（含义正是「结果不完整、别当全」），另带
      // `matchedBy:"regex_timeout"` + `patternTimedOut:true` 让这个结局可被程序分辨。
      if (scan.timedOut) {
        return JSON.stringify({
          status: "truncated",
          pattern: echo.text,
          patternTruncated: echo.truncated,
          matchedBy,
          fromRound: windowFrom,
          toRound: windowTo === Number.MAX_SAFE_INTEGER ? null : windowTo,
          message: `正则匹配在 ${matcher.timeoutMs}ms 硬超时内没跑完（未搜完 ⇒ 没命中不代表这段历史不存在；请换更安全的 pattern，或直接给子串）`,
          segments: [],
          matchCount: 0,
          segmentsOmitted: 0,
          truncated: true,
          clamped: archiveClamped,
          patternTimedOut: true,
          patternTooLong: matcher.patternTooLong,
        });
      }
      // 无命中：本次 run 的归档曾经夹断过 ⇒ 报 truncated（比 no_match 更保守），否则 no_match。
      if (archiveClamped) {
        return JSON.stringify({
          status: "truncated",
          pattern: echo.text,
          patternTruncated: echo.truncated,
          matchedBy,
          fromRound: windowFrom,
          toRound: windowTo === Number.MAX_SAFE_INTEGER ? null : windowTo,
          message: "命中的轮次里归档夹断过正文（droppedMessages/droppedBytes>0）——没命中可能是残片所致，不等于这段历史不存在",
          segments: [],
          matchCount: 0,
          segmentsOmitted: 0,
          truncated: true,
          clamped: true,
          patternTimedOut: false,
          patternTooLong: matcher.patternTooLong,
        });
      }
      return JSON.stringify({
        status: "no_match",
        pattern: echo.text,
        patternTruncated: echo.truncated,
        matchedBy,
        fromRound: windowFrom,
        toRound: windowTo === Number.MAX_SAFE_INTEGER ? null : windowTo,
        message: "区间内逐字搜过，确实没有匹配（账本别处仍有正文，非 empty）",
        segments: [],
        matchCount: 0,
        segmentsOmitted: 0,
        truncated: false,
        clamped: false,
        patternTimedOut: false,
        patternTooLong: matcher.patternTooLong,
      });
    }

    // 有命中：按硬顶装配段列表（单段 300 / 段数 5 / 总 1500）。
    const segments = [];
    let totalTokens = 0;
    let segmentClamped = false;
    let segmentsOmitted = 0;
    for (let i = 0; i < hits.length; i += 1) {
      if (segments.length >= MAX_SEGMENTS) {
        segmentsOmitted = hits.length - segments.length;
        break;
      }
      const hit = hits[i];
      const { excerpt, clamped } = clampExcerpt(hit.text, hit.start, hit.end);
      if (clamped) segmentClamped = true;
      const tokens = estimateTokens(excerpt);
      if (totalTokens + tokens > MAX_TOTAL_TOKENS) {
        segmentsOmitted = hits.length - segments.length;
        break;
      }
      totalTokens += tokens;
      segments.push({
        round: hit.round,
        messageIndex: hit.messageIndex,
        excerpt,
        bytes: Buffer.byteLength(excerpt, "utf8"),
        // 段级 matchedBy = **真的产出这条命中的匹配方式**（超上是扫描结局，不是段的匹配方式：
        // 超时前拿到的命中确实是被 regex 命中的）。
        matchedBy: matcher.matchedBy,
      });
    }

    const truncated = segmentsOmitted > 0 || segmentClamped || scan.timedOut;
    const overviewRaw = `pattern "${echo.text}" 在轮 [${windowFrom}, ${windowTo === Number.MAX_SAFE_INTEGER ? "∞" : windowTo}] 命中 ${hits.length} 处，返回 ${segments.length} 段（matchedBy=${matchedBy}${segmentsOmitted > 0 ? `，省略 ${segmentsOmitted} 段` : ""}${scan.timedOut ? `，正则超时（${matcher.timeoutMs}ms 内没搜完）⇒ 命中数只是已扫到的部分` : ""}）。`;
    const overview = fitPrefix(overviewRaw, MAX_OVERVIEW_TOKENS).text;

    // copilot #964 第三轮：上面的三个硬顶（单段 / 段数 / 总 1500）都是拿 `estimateTokens` 量**原文**的，
    // 而模型读到的其实是 `JSON.stringify` 之后的串。控制字符（`\u0000` 等）在 JSON 里会被转义成 6 个字符，
    // 于是「原文 296 tok 的摘录」序列化后可以远超它——把预算击穿。这里对**序列化后的整包**再收一次口：
    // 超了就从末尾丢段（并如实报 `segmentsOmitted` / `truncated`），丢到只剩一段仍超就只留概览。
    const build = () => ({
      status: "found",
      pattern: echo.text,
      patternTruncated: echo.truncated,
      matchedBy,
      fromRound: windowFrom,
      toRound: windowTo === Number.MAX_SAFE_INTEGER ? null : windowTo,
      matchCount: hits.length,
      segments,
      segmentsOmitted,
      truncated,
      clamped: archiveClamped,
      // issue #1311：超时 / 超长降级都是「跟结果完整性有关」的事实，逐字回给调用方。
      patternTimedOut: scan.timedOut,
      patternTooLong: matcher.patternTooLong,
      overview,
    });
    // 概览是单独的一条预算（issue：概览 500 tok），整包预算 = 1500 + 500。
    const PACKAGE_TOKEN_BUDGET = MAX_TOTAL_TOKENS + MAX_OVERVIEW_TOKENS;
    let payload = build();
    while (estimateTokens(JSON.stringify(payload)) > PACKAGE_TOKEN_BUDGET && payload.segments.length > 0) {
      payload.segments = payload.segments.slice(0, -1);
      payload.segmentsOmitted = hits.length - payload.segments.length;
      payload.truncated = true;
    }
    return JSON.stringify(payload);
  }

  /**
   * 在 `[fromRound, toRound]` 区间内收集命中（每条命中 = 某轮某条消息**某一个原文块**的首次匹配；
   * 一条消息可含多个命中块 ⇒ 一条消息可贡献多条命中，issue #1154：不再只报第一个块）。
   * 轮内顺序：消息行按 seq 升序（seq 相同按落盘先后），其后接轮载体行——与逐字模式同口径。
   * ④（copilot #964）：逐块匹配、摘录只从一块里切——拼成整条正文会让正则跨 `"\n"` 拼接边界
   * 命中，返回的 excerpt 就不是任何原始块的切片（等于自己造了原文里没有的字符）。
   * 同时回报「本次 run 的归档曾经夹断过正文」：这是 run 级事实（foldedPayloadMeta 挂在归档行上，
   * 描述的是“归档到此轮之前的正文被夹断过”），③（copilot #964）**扫全部行、不受窗口限制**：
   * 窗口收窄到受影响的轮时，旧实现会把夹断记录切在窗口外⇒漏报 truncated。
   * @param {any[]} rows
   * @param {number} fromRound
   * @param {number} toRound
   * @param {{ matchedBy: "substring" | "regex", patternTooLong: boolean, timeoutMs: number, match: (text: string) => any }} matcher
   *   由 `compilePatternMatcher` 产出（issue #1311：正则路径返回 Promise，故本函数改 async）。
   * @returns {Promise<{ hits: { round: number, messageIndex: number, text: string, start: number, end: number }[], archiveClamped: boolean, scan: { timedOut: boolean, error: string | null } }>}
   *   `scan`：本次扫描**跑完没有**——`timedOut` / `error` 都是「没跑完」，调用方必须如实回报，
   *   绝不把它们当成「区间内确实没有匹配」。
   */
  async function collectHits(rows, fromRound, toRound, matcher) {
    // 夹断检测：故意比窗口更粗（宁可多报，不许漏报）。
    let archiveClamped = false;
    for (const /** @type {any} */ row of rows) {
      const meta = row?.foldedPayloadMeta;
      if (meta && ((meta.droppedMessages > 0) || (meta.droppedBytes > 0))) archiveClamped = true;
    }

    /** @type {Map<number, { items: { message: any, order: number }[] }>} */
    const byRound = new Map();
    rows.forEach((/** @type {any} */ row, /** @type {number} */ index) => {
      const round = row?.round;
      if (!isPositiveInt(round) || round < fromRound || round > toRound) return;
      // #896 缺陷②：cancelled 行不算数——与逐字 / collectRoundMessagesInRange 同一判据（isCancelledRow）。
      if (isCancelledRow(row)) return;
      if (!Array.isArray(row?.messages)) return;
      const isMsg = isMessageRow(row);
      const entry = byRound.get(round) ?? { items: [] };
      // 消息行按 seq 排在前面，载体行排后面；order 单调，保证轮内确定性顺序。
      const orderBase = isMsg ? (Number.isSafeInteger(row.seq) ? row.seq : 0) : Number.MAX_SAFE_INTEGER - 1;
      row.messages.forEach((/** @type {any} */ message, /** @type {number} */ mi) => {
        entry.items.push({ message, order: orderBase * 1e6 + index * 1000 + mi });
      });
      byRound.set(round, entry);
    });

    /** @type {{ round: number, messageIndex: number, text: string, start: number, end: number }[]} */
    const hits = [];
    // issue #1311：正则跑在 worker 里 ⇒ 每个正文块的匹配要 await；一旦超时/故障就**停扫**并把
    // 结局记进 `scan`。为什么不接着扫：worker 已被 terminate，剩下的块会一块接一块各自再撞一次
    // 超时（N × timeoutMs），而「只扫了一半」这个事实本来就必须由 scan 向调用方说明。
    let scanTimedOut = false;
    /** @type {string | null} */
    let scanError = null;
    const rounds = [...byRound.keys()].sort((a, b) => a - b);
    scan:
    for (const round of rounds) {
      const entry = byRound.get(round);
      if (entry === undefined) continue;
      entry.items.sort((a, b) => a.order - b.order);
      // `forEach` 换成 `for...of`：异步匹配要能中途 `break scan`（`messageIndex` 语义逐字不变）。
      for (let messageIndex = 0; messageIndex < entry.items.length; messageIndex += 1) {
        const item = entry.items[messageIndex];
        // issue #1154：逐块各报一条命中——一条逻辑消息（经 `partOf` 合并）可含多个 tool_result 块
        // （一轮并发 4 个 readFile ⇒ 一条消息 4 个块），旧版 `break` 只报第一个块，后面的命中被吞。
        // 现在每个命中的原文块各 push 一条 hit、excerpt 仍只从**自己那块**切（不跨块拼接），
        // 段数 / 单段 / 总 token 三个硬顶与 `segmentsOmitted` 逻辑照旧在装配层生效。
        for (const unit of messageTextUnits(item.message)) {
          if (unit === "") continue;
          const m = await matcher.match(unit);
          if (m.timedOut === true) {
            scanTimedOut = true;
            break scan;
          }
          if (typeof m.error === "string" && m.error !== "") {
            scanError = m.error;
            break scan;
          }
          if (!m.matched) continue;
          hits.push({ round, messageIndex, text: unit, start: m.start, end: m.end });
        }
      }
    }
    return { hits, archiveClamped, scan: { timedOut: scanTimedOut, error: scanError } };
  }

  return createScene({
    id: "recall",
    summary: "从账本逐字取回/检索历史",
    tools: [{ ...TOOL_DEFINITION, execute: (input) => recallRead(input ?? {}) }],
  });
}

/**
 * 取 [fromRound, toRound]（含端点）轮区间内的账本原文，逐条返回 {round_no, row_key, msg_seq, text}（issue #261127-15 行主键）。
 * 与 createBuiltinRecallTools 里 evidenceRead/逐字模式同一套账本行口径：口径①消息行（isMessageRow
 * && round 命中 && 带 messages）按 seq 升序（seq 相同按落盘先后），口径②轮载体行（非消息行 &&
 * round 命中）接在其后；text = messageTextUnits(message).join("")——与 recall_read 逐字模式取回的原文逐字一致，
 * 因此按同一 (round_no, row_key, msg_seq) 与同一 charRange 算的 sha256 能被 recall_read({evidenceRef}) 重算对上
 * （PR #969 复审②：指纹必须落在账本原文切片上，不是摘要）。
 * **地址口径（issue #261127-15：行主键）**：`round_no` + `msg_seq` 直接问 `messageRowPosition`
 * （`src/store/message-rows.js`，与折叠侧 `stampRowPosition` 同一份定义）：消息行取行上的 `seq`，
 * 轮载体行取该消息在**该行自己的** `messages` 里的下标——两者都是行上的**不可变位置**，消息行被
 * `store.load()` 折进载体后地址不变（位戳已随消息走），同轮再落一条消息行也不改既有消息的地址。
 * 取不到稳定位置的消息（行无轮号 / 消息行缺整数 `seq`）**跳过**：不可寻址就不交出去，宁可少一片
 * 也不发一个会漂的地址。
 * （旧口径已整块删除：上一版用**内容寻址**——那条消息整段正文的 sha256 `textSha256` + 同轮内
 * 同正文第几次出现 `occurrence`——它的唯一理由是「折进载体后行位置会变」，那个前提在折行 stamp 之后
 * 不再成立，重复正文怎么区分的那套计数也一起删了。）
 * @param {any[]} rows 账本行（store.load(runId) 的输出）
 * @param {number} fromRound 区间下界（含）
 * @param {number} toRound 区间上界（含）
 * @returns {Array<{round_no:number, row_key:string, msg_seq:number, text:string, unitRanges:Array<[number,number]>}>} `unitRanges[i]`
 *   = 第 i 个原文 unit 在 `text` 里的 `[start,end)`（UTF-16 偏移）——grep 靠它在**单块内**匹配（#1156）。
 */
export function collectRoundMessagesInRange(rows, fromRound, toRound) {
  // issue #1313：剥掉 pending 投影伪行（与 `load()` 读口同一判据）。本函数是 evidenceRef
  // 生成侧与回验侧共用的地址/原文口径：伪行混进来 ⇒ 生成侧会对着一段不落盘的投影文本发
  // 指纹（charRange/sha256 对应伪行），而伪行只在待办未物化期间存在 ⇒ 回验无法稳定对上。
  const safeRows = (Array.isArray(rows) ? rows : [])
    .filter((/** @type {any} */ row) => !isPendingProjectionRow(row));
  /** @type {number[]} */
  const rounds = [];
  for (const /** @type {any} */ row of safeRows) {
    const r = row?.round;
    if (Number.isSafeInteger(r) && r >= fromRound && r <= toRound && Array.isArray(row?.messages)) {
      if (!rounds.includes(r)) rounds.push(r);
    }
  }
  rounds.sort((a, b) => a - b);
  /** @type {Array<{round_no:number, row_key:string, msg_seq:number, text:string, unitRanges:Array<[number,number]>}>} */
  const out = [];
  for (const round of rounds) {
    const numbered = safeRows
      .map((/** @type {any} */ row, /** @type {number} */ index) => ({ row, index }));
    const fromMessageRows = numbered
      // issue #1013：recall 绕开装配自己遍历账本，宿主过滤覆盖不到这一面；evidence 回验共用本函数 ⇒ 一处生效两处对。
      .filter(({ row }) => !isCancelledRow(row) && isMessageRow(row) && row?.round === round && Array.isArray(row?.messages))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => (a.row.seq - b.row.seq) || (a.index - b.index));
    const fromCarrierRows = numbered
      .filter(({ row }) => !isCancelledRow(row) && !isMessageRow(row) && row?.round === round && Array.isArray(row?.messages));
    // 轮内顺序照旧（消息行在前、轮载体行在后）；地址不再自己算，逐条问 `messageRowPosition`。
    for (const { row } of [...fromMessageRows, ...fromCarrierRows]) {
      row.messages.forEach((/** @type {any} */ message, /** @type {number} */ index) => {
        const position = messageRowPosition(message, row, index);
        if (position === null) return; // 取不到稳定位置 ⇒ 这条消息不可寻址，不交出去
        const units = messageTextUnits(message);
        const text = units.join("");
        // issue #1156 评审阻塞①：同时报出**每个 unit 在 `text` 里的 UTF-16 区间**。`text` 本身与其坐标
        // （evidenceRef 的 charRange / sha256）**逐字不变**——加这个只为了让下游 grep 能**在单块内**匹配：
        // `join("")` 无分隔，相邻块会合成一个原文里不存在的串（text 块 `"alpha"` + `tool_use.input`
        // `"beta"` ⇒ `"alphabeta"`），整行 grep 会跨块命中并回一个不属于任何原始块的 charRange。
        // 区间由 `messageTextUnits` 各 unit 的长度累加得出（join 无分隔 ⇒ 累加恰好对上）。
        /** @type {Array<[number, number]>} */
        const unitRanges = [];
        let unitCursor = 0;
        for (const unit of units) {
          unitRanges.push([unitCursor, unitCursor + unit.length]);
          unitCursor += unit.length;
        }
        out.push({ round_no: position.round_no, row_key: position.row_key, msg_seq: position.msg_seq, text, unitRanges });
      });
    }
  }
  return out;
}
