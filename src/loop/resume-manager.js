import { cloneState } from "./budget.js";
import { blocksFor } from "./messages.js";
import { MESSAGE_ROW_KIND, isRoundCarrier, nextMessageSeqByRound, foldLedgerMessages, foldMessageRows } from "../store/message-rows.js";
// issue #1279（store v2 阶段 3-c）：续跑定锚信任 store 交出的行序——内置 store 的 `load()` /
// `loadRawRows()` 读路径已按 `append_seq` 把轮通道排好序（见 `transcript-core.js` 的
// `readUnprojectedRows`），锚点直接吃这个序，**不再二次排序**（理由见 `countResumeAnchor`）。
import { extractL0Facts } from "../reflection/l0.js";
import { buildTimeline } from "../reflection/judge.js";
import { findUnpairedToolUseGroups, pendingTailToolUses, answerPendingMidSequenceToolUses, RESUME_JOURNAL_SKIP_DETAIL_PROBE_ABSENT, RESUME_JOURNAL_SKIP_DETAIL_ROUND_CARRIER_HAS_BODY, RESUME_JOURNAL_SKIP_DETAIL_ROW_NOT_IN_LEDGER } from "./pending-tool-result.js";
import { planResumeNotice } from "./resume-notice.js";
// issue #769 R3（B）：恢复行读失败要抛**宿主可见错误码**，因此需要 `KitError` 与根因分类函数
// （字段面沿用 `persistence_failed` / `persistence_error` 的当前口径，见 `recoveryRowsUnreadableError`）。
import { KitError } from "../providers/errors.js";
import { terminationErrorCodeForError } from "./termination.js";
import { injectFoldSummaryIntoHead, planFoldedHistoryTrim } from "../compact/resume-fold-trim.js";
import { HISTORY_BLOCK_PREFIX } from "../compact/history-block.js";
// P8（#1285）：折叠 provenance（`foldedSummary`/`ttlDegradations`）住在轮记录上，
// 读侧统一经 `readFoldProvenance`（见 `fold-summary-journal.js#FOLD_PROVENANCE_STORAGE`），不直读字段。
import { readFoldProvenance } from "../compact/fold-summary-journal.js";
// issue #1257（store v2 阶段 2-b）：读侧的「快照 **OR** events」合并（kind 词表与写侧同源）。
import { applyRunStateEventsToResumeContext } from "./run-state-events.js";
// issue #1259（store v2 阶段 2-c）：可重算派生量的**账本重算**（纯函数 + 续跑接线）。
// 与 2-b 那一半的分工：`run-state-events.js` 是「不可重算事实」，本模块是「本就能重算的量」。
import { applyDerivedRunStateToResumeContext, deriveRunStateFromLedger } from "./run-state-derived.js";
// issue #437（copilot 复审 P1）：逐轮输出账的窗口常量——与写侧（`run-state.js` 的
// `normalizeRoundOutputTokens`）同一个口径，不另写一个 32。
import { COMPACTION_STATS_STATE_LIMIT } from "../compact/pipeline.js";
// issue #1234（D5b）：一次性配额的账本读侧（词表与写侧同源：`quota-ledger.js`）。
import {
  CONTEXT_WINDOW_RECOVERY_LEDGER_FIELD,
  ledgerShowsContextWindowRecoveryConsumed,
  ledgerShowsGuardExtensionConsumed,
} from "./quota-ledger.js";

/**
 * issue #326（wo-C）/ #1234：引擎事实行守卫——「有轮号但没有轮正文」的补充记录（折叠 provenance、
 * TTL 降级、超窗配额领用）不进治理历史。折叠 provenance 的读取经唯一入口 `readFoldProvenance`
 * （#1285 P8）。模块级导出仅为让行为用例直接钉「取值经 `readFoldProvenance`」（#1285 第三轮）。
 *
 * @param {any} record
 * @returns {boolean}
 */
export function isEngineFactRow(record) {
  const provenance = readFoldProvenance(record);
  return (record?.messages?.length ?? 0) === 0
    && (provenance.foldedSummary !== undefined || provenance.ttlDegradations !== undefined
      || record?.[CONTEXT_WINDOW_RECOVERY_LEDGER_FIELD] !== undefined);
}

/**
 * issue #769 R3（B）：恢复行**读失败**的宿主可见错误码。
 *
 * 为什么必须有它（而不是继续 `.catch(() => [])`）：恢复行是「这个 `tool_use` 真的执行过了」的唯一证据。
 * 把读失败吞成空集，等于把「执行过了」判成
 * 「没执行」⇒ 续跑重放该工具、**重放它的外部副作用**。而吞错的几种常见成因（权限错、I/O 错、坏行——
 * `src/store/file.js#readRecords` 对非 `ENOENT` 一律抛）全都是「读不到」，不是「没有」。
 *
 * 与**合法降级**的分界（两件事不能混）：
 *   · `typeof store.listRecoveryRows !== "function"` ⇒ 可选能力缺席，**维持**读空；没有快照兜底，
 *     只保留 transcript / run-state 中已有的事实（与写侧能力位跳过对称，登记在契约的能力分级表里）；
 *   · 方法在而调用 reject ⇒ 本码，**硬终止**：伪装成「没有恢复行」比失败更贵；
 *   · 方法在、调用也 resolve，但 resolve 出的**不是数组** ⇒ **同一个码**硬终止（issue #769 R5 M1）：契约里
 *     能安静回落的只有**空数组**，`undefined` / `{}` / 字符串同样是坏形状的读通道而不是「没有」。
 *     不另立新码——宿主侧处置（修 store 或换 `runId`）与 reject 那条完全相同，多一个码只会让契约多一格
 *     同样的话；此时 `errorCode` 是 `"unknown"`（这类返回没有底层错误码可透出，仍走 `terminationErrorCodeForError`
 *     的既有口径），根因细节留在 `cause.message` 里点名收到的形状）。
 *
 * 字段面（沿用当前持久化错误口径，取值不新造）：`operation` / `phase` / `sideEffect` 三件套齐全
 * ⇒ `fail`（`src/loop/orchestrator.js#persistenceInfoFor`）据此把终局定为 `persistence_failed` 并透出同名
 * 字段。`phase` 取 `"resume_recovery_rows"`（issue #769 R4：**按失败点分格**，取值风格沿用
 * `transcript` 那种「说清楚是哪一步坏了」）：写侧 `appendRecoveryRow` 失败仍在 `transcript`
 * 那一格（同属账本侧只追加通道），而**读**失败与 fresh-start **清盘**失败（`recovery_rows_clear`，见
 * `orchestrator.js#persistClassified`）各自一格 —— 三者排障现场不同，宿主只看 `phase` 就能分流。
 * `sideEffect` 取 `"not_started"`：失败发生在**续跑期**，本次 run 还没执行过任何工具 ⇒ 没有「已发生的
 * 外部副作用」可宣告（与 `not_started` 的既有含义一致：可以安全重放整个 run，不欠副作用）。
 * `errorCode` 是**根因**分类（底层那条错的 `error.code`，取不到即 `"unknown"`），与两个既有出口同规则；
 * 本码自身在 `code` 上。
 */
export const RECOVERY_ROWS_UNREADABLE = "recovery_rows_unreadable";
// issue #1261（store v2 阶段 2-d 评审①）：快照通道删除后 `events` 是唯一持久化面，
// `loadEvents` 随之从「可选能力」升为**必需契约方法**。续跑期读不到它 ⇒ 硬终止，不许
// 再退化成「当没有事件、按引擎初值静默恢复」（那会把白板/todo/配额当成从没发生过）。
export const RUN_STATE_EVENTS_UNREADABLE = "run_state_events_unreadable";
// issue #1277（方案 C，评审二轮 P2）：`run_state_events_unreadable` 的 `phase` 要**按调用场景区分**。
// 续跑读 run-state events 用 `resume_run_state_events`；新起/物化腿读待办用 `input_pending_materialize`——
// 别让宿主看到 `resume_*` 却其实是新起（诊断字段误导排障）。
export const RESUME_RUN_STATE_EVENTS_PHASE = "resume_run_state_events";
export const INPUT_PENDING_MATERIALIZE_PHASE = "input_pending_materialize";

/**
 * 造 `run_state_events_unreadable`：events 这一腿**读不到**（方法缺席 / 读抛错 / 返回非数组）。
 * 口径与 `recoveryRowsUnreadableError` 一致 —— 把「读不到」判成「没有」会让续跑丢掉事实。
 * @param {unknown} cause @param {string} runId @returns {any}
 */
/** issue #1277：导出供 orchestrator 物化腿复用同名终局（待办读 events 失败不静默降级）；`phase` 按调用场景传。 */
export function runStateEventsUnreadableError(cause, runId, phase = RESUME_RUN_STATE_EVENTS_PHASE) {
  const failure = new KitError(
    RUN_STATE_EVENTS_UNREADABLE,
    `Run-state event rows could not be read for runId=${String(runId)}; refusing to treat an unreadable `
      + "events channel as \"no events\" (since issue #1261 this channel is the only durable home of the "
      + "board / todo / semantic slot / one-shot quotas, and `loadEvents` is a required store method)",
    { retryable: false, cause },
  );
  return Object.assign(failure, {
    operation: "loadEvents",
    phase,
    sideEffect: "not_started",
    errorCode: terminationErrorCodeForError(cause),
  });
}

/**
 * 读 events 通道，读不到就**拒**（issue #1261 评审①：不再静默返回 `[]`）。
 * @param {any} ctx @returns {Promise<any[]>}
 */
async function readRunStateEventsOrRefuse(ctx) {
  if (typeof ctx.store?.loadEvents !== "function") {
    throw runStateEventsUnreadableError(
      new Error("store.loadEvents is missing (required TranscriptStore method since issue #1261)"),
      ctx.runId,
    );
  }
  let rows;
  try {
    rows = await ctx.store.loadEvents(ctx.runId);
  } catch (error) {
    throw runStateEventsUnreadableError(error, ctx.runId);
  }
  if (!Array.isArray(rows)) {
    throw runStateEventsUnreadableError(
      new Error(`store.loadEvents resolved a ${typeof rows}; the event read surface must resolve an array`),
      ctx.runId,
    );
  }
  return rows;
}

/**
 * 造 `recovery_rows_unreadable`（取值口径见 `RECOVERY_ROWS_UNREADABLE`）。
 * @param {unknown} cause 底层失败（store 抛的那个错）
 * @param {string} runId
 */
function recoveryRowsUnreadableError(cause, runId) {
  const failure = new KitError(
    RECOVERY_ROWS_UNREADABLE,
    `Recovery rows could not be read for runId=${String(runId)}; refusing to treat an unreadable ` +
      "recovery-row channel as \"no recovery rows\" (a swallowed read error here can replay a tool "
      + "whose side effect already happened)",
    { retryable: false, cause },
  );
  // **全部** additive 字段走 `Object.assign`（`operation` / `sideEffect` / `errorCode` 都没写进
  // `KitError` 的 JSDoc，直接赋值会让 `--checkJs` / `--strict` 棘轮各多背一个 TS2339，#214「只减不增」；
  // 同 `orchestrator.js#makePersistenceFailure` 的处理，那里那几条是既存债）。
  // 不写 `@returns` 交叉类型：让 TS 自己从 `Object.assign` 推，推出来的就是真实形状。
  return Object.assign(failure, {
    operation: "listRecoveryRows",
    phase: "resume_recovery_rows",
    sideEffect: "not_started",
    errorCode: terminationErrorCodeForError(cause),
  });
}

/**
 * 「resolve 得动但形状不合」的返回值 ⇒ 一条**点名收到的形状**的根因错（喂给
 * `recoveryRowsUnreadableError` 的 `cause`）；它自身不带 `code`，因此终局的 `errorCode` 是 `"unknown"`。
 * @param {unknown} rows
 * @returns {Error}
 */
function recoveryRowsShapeError(rows) {
  const received = rows === null ? "null" : typeof rows;
  return new TypeError(
    `store.listRecoveryRows() resolved to ${received} instead of an array of recovery rows`,
  );
}

/**
 * 续跑期读恢复行：能力缺席 ⇒ `[]`（合法降级）；调用 reject **或 resolve 出非数组** ⇒ 抛
 * `recovery_rows_unreadable`（同码，issue #769 R5 M1）。
 * @param {{ store: any, runId: string }} ctx
 * @returns {Promise<any[]>}
 */
async function readRecoveryRowsOrRefuse(ctx) {
  if (typeof ctx.store?.listRecoveryRows !== "function") return [];
  let rows;
  try {
    rows = await ctx.store.listRecoveryRows(ctx.runId);
  } catch (error) {
    throw recoveryRowsUnreadableError(error, ctx.runId);
  }
  // issue #769 R5（M1）：**成功返回**一个非数组同样是坏形状的读通道 ⇒ 同码硬终止。契约里可以安静回落的
  // 只有**空数组**（`docs/host-consumer-contract.md` 生命周期段），`undefined` / `{}` 都没把「有哪些行」说
  // 清楚，和上一段修掉的「reject 被吞」同罪：把「读不到」判成「没有」⇒ 续跑重放已发生副作用的工具。
  if (!Array.isArray(rows)) {
    throw recoveryRowsUnreadableError(recoveryRowsShapeError(rows), ctx.runId);
  }
  return rows;
}
// issue #769：账本恢复行保存未入账的工具结果；「执行过没有」的证据改从消息账本结果行推（#1273）。
// 行形状与事件键见 `src/store/recovery-rows.js`。
import {
  readToolResultToolUseIds,
  readUnledgeredToolResultRecoveryRows,
} from "../store/recovery-rows.js";

const rowKeyOf = (record) => {
  const key = record?.dedupKey ?? record?.roundKey;
  return typeof key === "string" ? key : "";
};

function insertRecoveredToolResult(ledgerEntries, recovered) {
  const { round, toolUseId, toolResult } = recovered;
  if (ledgerEntries.some((entry) => entry.round === round
    && blocksFor(entry.message?.content).some((block) => (
      block?.type === "tool_result" && block.tool_use_id === toolUseId
    )))) return false;
  const assistantIndex = ledgerEntries.findIndex((entry) => entry.round === round
    && entry.message?.role === "assistant"
    && blocksFor(entry.message?.content).some((block) => (
      block?.type === "tool_use" && block.id === toolUseId
    )));
  if (assistantIndex < 0) return false;
  const assistant = ledgerEntries[assistantIndex].message;
  const next = ledgerEntries[assistantIndex + 1];
  if (next?.round === round && next.message?.role === "user"
    && blocksFor(next.message.content).some((block) => block?.type === "tool_result")) {
    // issue #328 A3：这处 `.filter((block) => block?.type === "tool_use")` **必须保留**（本来删了，
    // copilot 复审 #1019 拦下）。它不是冗余防御，两条理由：
    //   ① `blocksFor` 原样返回内容数组，里面**可能有 `null`**（畸形存档）；`block?.type` 会跳过它，
    //      而裸 `block.id` 直接抛 TypeError ⇒ 续跑崩在畸形数据上。
    //   ② 没有 `type` 却带 `id` 的块（其它协议/宿主塞进来的块）若 id 恰好等于某个
    //      `tool_result.tool_use_id`，它的下标会参与 `indexOf` ⇒ 改变 `uses` 的排序键；
    //      而「键值」不是「稳定排序」能弥补的东西。
    const uses = blocksFor(assistant.content)
      .filter((block) => block?.type === "tool_use")
      .map((block) => block.id);
    const results = [
      ...blocksFor(next.message.content).filter((block) => block?.type === "tool_result"),
      toolResult,
    ];
    results.sort((left, right) => uses.indexOf(left.tool_use_id) - uses.indexOf(right.tool_use_id));
    ledgerEntries[assistantIndex + 1] = {
      ...next,
      message: {
        ...next.message,
        content: [
          ...results,
          ...blocksFor(next.message.content).filter((block) => block?.type !== "tool_result"),
        ],
      },
    };
  } else {
    ledgerEntries.splice(assistantIndex + 1, 0, {
      message: { role: "user", content: [toolResult] },
      round,
    });
  }
  return true;
}

// issue #425：**恢复锚点必须在恢复时现算**。`persistedTranscriptLength` 不是账本锚点；
// `countResumeAnchor(records)` 才能排除尾部宿主追问并保留中间历史消息。
//
// 现算口径统计折叠后的逻辑消息条数，**尾部**的宿主追问行不算（它属于尾队列，补跑结果之后再接回）。
// 只排除**尾部**的宿主行：上一次恢复留下的追问行夹在中间时，它已经在模型的上下文里了，必须计入
// （否则按条数切片会切在一条逻辑消息中间，或者把历史追问挤进尾队列）。
//
// 归属判据 = **键 + 形状**两件事实，顺序是「键优先、形状兜底」（issue #425 评审阻塞）：
//   ① 键是引擎**独占**命名空间 = `:engine:`（`<runId>:engine:…`；`:resume` / `:control:` / `:fold:` /
//      `:ttl:` 这些载体**都写在 `:engine:` 下面**）⇒ 引擎行。**必须按键先判**：这些载体的形状**也可能**是
//      「单条 user/text」（`…:engine:round:<n>:control:resume-notice` 带一条真消息就是那一格），形状判据
//      优先就会把引擎自己的载体误判成宿主尾队列。⚠ 独占命名空间**只有** `:engine:`：裸 `:control:` 不是
//      （把它并进来，`myapp:control:x` 这类契约内合法的宿主自定键会被判成引擎行 ⇒ 0 请求 + `invalid_messages`）。
//   ② 键是宿主命名空间（`<runId>:input:…`，`src/store/append-user-turn.js`）或宿主自定键 ⇒ 宿主行。
//   ③ 键**不足以**定归属——`<runId>:round:<n>`（契约 `docs/host-consumer-contract.md` 自己叫它
//      "host default key"，宿主照抄它完全合法）、`<runId>:msg:<round>:<seq>`（引擎逐条消息行用过的
//      命名空间）、以及**根本没有键**的远古行 ⇒ 看**形状**：`appendUserTurn` 的产出形状是
//      `{ round, messages: [user(text)], dedupKey, roundKey, ts }`，即「没有 `kind`、没有安全整数
//      `seq`、恰好一条 `role:"user"` 消息、content 全是 text」⇒ 宿主预写行；其余 ⇒ 引擎行。
//      引擎自己的 `<runId>:msg:` 行**恒带** `kind:"message"` 与安全整数 `seq`，老账本的
//      `<runId>:round:<n>` 轮行带的是整轮正文（assistant / tool_result），两者都落不进那个形状。
//
// 为什么不能只认键（旧口径，`key === "" || /:(?:engine|msg|round):/`）：宿主用引擎形态的键或干脆
// 不写键时，它的追问行被算进**崩溃现场** ⇒ 补跑结果插错位置 ⇒ `invalid_messages` + **零请求**
// （现场已落 1 条结果行时是**静默改序**：宿主追问排到【恢复运行】告示**之前**，与契约的形状相反）。
// 契约只写宿主 **should** 走 `appendUserTurn`（`:1090`），`:964` 还允许 dedup 回落到 store 生成的
// `<runId>:round:<n>`，`orchestrator.js` 的注释也明写「宿主可能已用默认键」——按「必须走
// `appendUserTurn`」立论，就是把 main 上可恢复的现场改成永久不可恢复。
const ENGINE_ONLY_KEY = /:engine:/u;
const AMBIGUOUS_KEY = /:(?:msg|round):/u;

/** `appendUserTurn` 的产出形状（宿主预写行）：没有 `kind` / 安全整数 `seq`，恰好一条 `user` 消息，
 * content 全是 `text` 块。形状判据只回答「像不像宿主预写行」，**不**单独决定归属（见上面的顺序）。
 * @param {any} record
 * @returns {boolean}
 */
function hasHostPreWriteShape(record) {
  if (record?.kind !== undefined) return false;
  if (Number.isSafeInteger(record?.seq)) return false;
  const messages = record?.messages;
  if (!Array.isArray(messages) || messages.length !== 1) return false;
  const [message] = messages;
  if (message?.role !== "user") return false;
  const content = Array.isArray(message.content) ? message.content : [];
  return content.length > 0 && content.every((block) => block?.type === "text");
}

/** 这一行是不是引擎自己写的账本行。判别顺序见上面那段注释：键独占 ⇒ 引擎；宿主命名空间/自定键 ⇒
 * 宿主；**键不足以定归属时**（`:round:` / `:msg:` / 无键）才看形状。
 * 实例（「形状像预写、但按键归引擎」）：`{ dedupKey: "r:engine:round:1:control:resume-notice",
 * messages: [userText("【恢复运行】…")] }` 形状与宿主预写行逐字相同，但键是引擎独占命名空间 ⇒ 引擎行。
 * @param {any} record
 * @returns {boolean}
 */
function isEngineLedgerRow(record) {
  const key = rowKeyOf(record);
  if (ENGINE_ONLY_KEY.test(key)) return true;
  if (key !== "" && !AMBIGUOUS_KEY.test(key)) return false;
  return !hasHostPreWriteShape(record);
}

/**
 * 恢复锚点：账本里「崩溃那一刻**已经落盘**」的折叠逻辑消息条数（issue #425）。
 *
 * 纯函数，单一职责：输入账本行（`store.load()` 的折叠行或原始行都行），输出条数。
 * 口径 = 去掉**尾部**宿主行之后，按 `foldLedgerMessages` 折出来的逻辑消息数
 * （`partOf` 分片接回它指认的那条消息，分片不加）。
 *
 * 为什么不是「全账本条数」：宿主追问行（`…:input:…`，或宿主用默认键 / 无键写的预写行）是崩溃之后
 * 才写的，把它算进崩溃现场会让补跑结果插到它前面（`validateMessages` 当场 `invalid_messages`）。
 * 为什么不是「只数引擎行」：上一次恢复留下的追问行夹在中间，只数引擎行会把条数压小，
 * 切片同样会错位。
 *
 * @param {Array<object>} records
 * @returns {number}
 */
export function countResumeAnchor(records) {
  // issue #1279：信任入参顺序——内置 store 的 `load()` / `loadRawRows()` 已按 `append_seq` 排好轮通道，
  // 定尾队列直接用它。这里**不**再 `sortByAppendSeq`：折叠视图里宿主预写行 / 恢复重写行按 round 落在
  // 中间，其 `append_seq`（落盘时刻）却可能更高，二次按号排会把它们甩到末尾、被当宿主追问行误删。
  const rows = Array.isArray(records) ? records : [];
  let end = rows.length;
  // `end > 1`：账本的**第一行**是这个 run 的种子（round 0，引擎在任何请求之前写的），它不是「崩溃之后
  // 宿主追加的」东西，尾队列最多从第二行开始。这一条同时把「无键的远古种子行」从形状判据的歧义里救回来：
  // 它与宿主预写行都是「单条 user/text」形状，区别只在**位置**（种子在最前、追问在末尾）。
  while (end > 1 && !isEngineLedgerRow(rows[end - 1])) end -= 1;
  return foldLedgerMessages(rows.slice(0, end)).length;
}

/**
 * round-0 种子正文（`taskBriefSource` 的来源）。
 *
 * issue #1013（验收评审必修②）：`taskBriefSource` 进 `resolveTaskBrief`（`src/loop/orchestrator.js:2683`）
 * ⇒ 再进 judge 的提示词。被撤回的 round-0 行（`cancelled === true`；`records` 已经是 `store.load()`
 * 折过的形状）必须在这里就剔掉：它不进模型上下文（`foldLedgerMessages` 已跳），若还能从这条旁路回到
 * judge 眼前，就是「撤回不彻底」的第二种形状。
 *
 * 无撤回时逐字返回原口径（`round === 0` 那些行的 `messages` 展平）。
 * @param {Array<{ round?: number, cancelled?: boolean, messages?: object[] }>} records
 * @returns {object[]}
 */
export function roundZeroSeedMessages(records) {
  return (Array.isArray(records) ? records : [])
    .filter((record) => (record?.round ?? 0) === 0 && record?.cancelled !== true)
    .flatMap((record) => record.messages ?? []);
}

/**
 * issue #736：**崩溃边界必须从账本推导**。
 *
 * 边界依据账本中的未结清工具行与恢复行，不依赖可覆盖的缓存状态。
 *
 * 所以边界只吃账本。判据（工单 #736 原文，别改写成第二套）：
 *   最大下标 `i`，使 `ledgerEntries[i]` 是一条所有 `tool_use` 都缺少紧邻 `tool_result` 的 assistant，
 *   且 `i` **之后**的每一行要么带 `tool_result`、要么是宿主预写的纯文本用户行、要么是引擎控制行。
 *
 * 三条实现取舍（都有理由，别顺手简化）：
 *   ① **候选行要求「该条 assistant 的 `tool_use` 全部未结清」**（不是「有一个未结清就算」）。
 *      部分结清（`assistant[X,Y]` + `user[result X]`）是 #421 的**中段**形状：它的出口是同页合并桩
 *      （下一条 user 已经带着结果），不是尾部结清。按这种行裁切会把**已落账的那条结果行**挤进尾
 *      队列，尾部结清再补一张同 id 的桩 ⇒ 同一个 id 两份结果 ⇒ 把可恢复现场变成不可恢复。
 *   ② **其后行的归属沿用 `isEngineLedgerRow`**（由调用方经 `isEngineRow` 注入），本函数**不**新写
 *      第二份配对逻辑（#394 的纪律）。带 `tool_result` 的行一律放行：它不会把悬空块从尾部挤走。
 *      「引擎控制行 / 宿主预写行」共有的形状是「一条 `user` + 纯文本」，而**合法的消息序里
 *      悬空 `tool_use` 之后不可能跟着这样一行**（`validateMessages` 当场拒），所以按这个形状放行
 *      不会把「崩溃之后继续跑的正文」误算进崩溃现场。
 *   ③ 归属**未知**（调用方没给 `isEngineRow`，或镜像条数对不上）时走宽松档：只按 ② 的形状放行，
 *      引擎正文行（assistant）照旧判 false ⇒ 宁可判成「边界不成立」（= 修复前的行为），也不误裁。
 *
 * 边界成立之后**不做**任何新的消息页形状：调用方按 `i + 1` 切片 ⇒ 悬空块变成**尾部** ⇒ 走既有
 * `answerPendingTailToolUses`（注入告示之前那一步）结清，宿主预写行照旧最后接回（#421 的候选 (b)
 * 「插页」在有边界之后不需要）。
 *
 * @param {Array<{message?: any, round?: number}>} ledgerEntries `foldLedgerMessages(records)` 的输出
 * @param {(entry: any, index: number) => boolean|undefined} [isEngineRow] 这一行的**归属**：
 *   `true` = 引擎行，`false` = 宿主行，`undefined` = 未知（取舍 ③）。判据本身是 `isEngineLedgerRow`。
 * @returns {number|null} 最大下标 `i`；`null` = 边界不成立（正常收口，不结清也不裁切）
 */
export function deriveLedgerCrashBoundary(ledgerEntries, isEngineRow) {
  const entries = Array.isArray(ledgerEntries) ? ledgerEntries : [];
  const unpairedByIndex = new Map(findUnpairedToolUseGroups(entries.map((entry) => entry?.message))
    .map((group) => [group.assistantIndex, group]));
  // 取舍 ②：`i` 之后允许出现的行
  // ——结果行 / 宿主预写行 / 引擎控制行，三者共有的特征是
  // 「这一行不可能是崩溃**之前**的对话正文」。
  const isPostCrashEntry = (entry, index) => {
    const blocks = blocksFor(entry?.message?.content);
    if (blocks.some((block) => block?.type === "tool_result")) return true;
    if (typeof isEngineRow === "function" && isEngineRow(entry, index) === false) return true;
    // 引擎控制行（#323 的 marker：
    // `meta.source === "judge-control"`）——恢复告示 / 方向提示 / 扩轮指令。
    // **不**用「user + 纯文本」那个形状当判据：宿主把预写行带上
    // `kind:"message"`（`#425` 钉过的契约外
    // 形状）时形状与告示逐字相同，按形状放行会推翻
    // #425 那条「判引擎 ⇒ 零请求」的边界。
    const message = entry?.message;
    return message?.role === "user" && message?.meta?.source === "judge-control";
  };
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const group = unpairedByIndex.get(index);
    if (group === undefined || group.missing.length !== group.uses.length) continue;
    // Partially paired groups belong to the same-page repair path, not tail settlement.
    // 「最大下标」+ 取舍 ②：后缀里只要有一行是崩溃**之前**的正文，边界就不成立（更早的下标后缀更长，
    // 同样不成立 ⇒ 直接返回 null，不必继续回溯）。
    for (let tail = index + 1; tail < entries.length; tail += 1) {
      if (!isPostCrashEntry(entries[tail], tail)) return null;
    }
    return index;
  }
  return null;
}

/**
 * 给 {@link deriveLedgerCrashBoundary} 造**逐条**归属：`ledgerEntries[index]` 那一行是不是引擎写的。
 *
 * `foldLedgerMessages` 的输出只有 `{message, round}`（`dedupKey` 在行上，折叠后拿不到），而归属判别
 * （#425 的口径）**必须先看键**——`…:engine:round:<n>:control:resume-notice` 与宿主预写行形状逐字相同，
 * 只看形状会把引擎自己的告示判成宿主行。所以这里按 `foldLedgerMessages` **同一条**「`partOf` 分片不加
 * 条目」的规则，把每条逻辑消息对应回它自己那一行，再问 `isEngineLedgerRow`。
 *
 * 条数对不上（调用方传的 rows 与折出 entries 的口径不一致）⇒ 返回 `undefined`，让边界走取舍 ③ 的
 * 宽松档；这里**不**猜归属。
 *
 * @param {Array<object>} records `store.load()`（必要时先 `foldMessageRows`）的行序列
 * @param {number} expected `ledgerEntries.length`
 * @returns {((entry: any, index: number) => boolean)|undefined}
 */
function ledgerRowAttribution(records, expected) {
  const rows = Array.isArray(records) ? records : [];
  const flags = [];
  /** @type {Map<string, number>} 与 `foldLedgerMessages` 同一个 key → 下标表（分片 key 指向「下一条」） */
  const keyToIndex = new Map();
  for (const record of rows) {
    // issue #1013：被撤回的轮不进模型视图 ⇒ 这里必须同样跳过，否则 flags 条数与
    // `foldLedgerMessages` 不一致 ⇒ 本函数 `return undefined` ⇒ 崩溃边界静默退回宽松档。
    if (record?.cancelled === true) continue;
    const key = rowKeyOf(record);
    if (key !== "") keyToIndex.set(key, flags.length);
    const messages = Array.isArray(record?.messages) ? record.messages : [];
    const partOf = typeof record?.partOf === "string" ? record.partOf : "";
    if (partOf !== "" && keyToIndex.get(partOf) !== undefined && messages.length === 1) continue;
    for (let offset = 0; offset < messages.length; offset += 1) {
      flags.push(isEngineLedgerRow(record));
    }
  }
  if (flags.length !== expected) return undefined;
  return (_entry, index) => flags[index];
}

/**
 * issue #421：把「上下文里那条聚合 `tool_result` user 消息」映射回**账本里承载它的那一行**的 key。
 *
 * 为什么需要：中段补桩要落成一条 `partOf` 指向**该聚合消息首片**的分片行（#430 的纪律：锚点只钉在
 * 首片、分片 key 不是合法的 `partOf` 目标），而折叠后的逻辑消息序列里看不出「这条消息是哪一行落的」。
 * 判据：`kind:"message"` + 安全整数 `seq` + **首片**（无 `partOf`）+ 轮号相同 + user 消息，且**第一个
 * block** 就是那条聚合消息的第一个 `tool_result`（写侧每个结果单独落一行，首片 content 就是
 * `[toolResult]` ⇒ 首个 `tool_use_id` 足以认人）。
 *
 * 找不到 ⇒ 返回 `undefined`，调用方**不入账**、只留内存里的桩。硬写一行会被折叠层当成「该轮多出来的
 * 一条正文」⇒ 桩变成另一条 user 消息（孤立 `tool_result`），比修前更坏。
 *
 * 入参是**落盘行**：`store.load()` 的返回值，或（issue #714）store 提供的可选原始行读口
 * `loadRawRows` 的未折叠行。后者是**已完成轮**那一格的唯一出路：内置两个 store 的 `load()` 都跑
 * `foldMessageRows`，那种轮的消息行已被吸进轮载体 ⇒ 折叠后的行里没有合法的 `partOf` 目标。store
 * 不提供这个读口 ⇒ 这一格退回修前口径（只修本次内存 + `resume_journal_skipped`），那是**缺能力时的
 * 降级**，不是设计终态。
 *
 * 残留风险（有意接受）：provider `id` 不保证 run 内唯一（issue #284），同轮两条聚合消息首个
 * `tool_use_id` 相同时会认到先出现的那一行 ⇒ 桩落进同轮另一条聚合消息（不报错、不丢块，形状不对）。
 *
 * **该轮载体已带正文 ⇒ 不给锚点（issue #729）**：见 `roundHasBodyCarrier`。宿主把折好的载体行与
 * 原始消息行**两份都留**时（`#401` R3 的事故现场就是它），桩一落账就绕开 R3 守卫（折出来的那份多
 * 出桩这一块 ⇒ 判不等）⇒ 整轮正文拼第二遍、`load()` 出一份重复轮的账。宁可退回 #421 的降级（桩只
 * 修本次上下文 + 发一条 `resume_journal_skipped`），也不写一份会翻倍的账。
 *
 * @param {any[]} rows `store.load()` 返回的行
 * @param {any} message 上下文里的那条聚合消息
 * @param {number|undefined} round 该消息的轮号
 * @returns {string|undefined}
 */
function firstSliceRowKeyOf(rows, message, round) {
  const head = blocksFor(message?.content).find((block) => block?.type === "tool_result");
  if (head === undefined || head.tool_use_id === undefined) return undefined;
  const scanned = Array.isArray(rows) ? rows : [];
  if (roundHasBodyCarrier(scanned, round)) return undefined;
  for (const row of scanned) {
    if (row?.kind !== MESSAGE_ROW_KIND) continue;
    if (!Number.isSafeInteger(row.seq)) continue;
    if (typeof row.partOf === "string" && row.partOf !== "") continue;
    // issue #811：轮号不可用的候选行**也不当锚点**（#729：折叠层不认它 ⇒ 桩落成孤儿 `user` 消息）：
    // 修前下面那条严格相等顺带挡住了它（坏轮号被归成 `0` ⇒ `round` 恒是整数），现在轮号可以是「未知」。
    if (!Number.isSafeInteger(row.round)) continue;
    // issue #729：轮号是整数时 `row.round` 必须**严格相等**。旧写法把「`row.round` 不是安全整数」
    // 当成「不排除」，而折叠层（`src/store/message-rows.js`）对没有整数 `round` 的行一律不当折叠
    // 目标 ⇒ 命中那种行等于保证桩落成**孤儿 `user` 消息**（`user tool_result has no matching
    // assistant tool_use`），另一种 `invalid_messages`。
    if (Number.isSafeInteger(round) && row.round !== round) continue;
    // 轮号未知（`messageRounds` 没有这条消息）：退回逐行判据——候选行自己那一轮已有带正文的载体 ⇒
    // 同样不给锚点（同一条纪律，不因为「轮号算不出来」就放开）。
    if (!Number.isSafeInteger(round) && roundHasBodyCarrier(scanned, row.round)) continue;
    const [only] = Array.isArray(row.messages) ? row.messages : [];
    if (only?.role !== "user") continue;
    const first = blocksFor(only.content)[0];
    if (first?.type === "tool_result" && first.tool_use_id === head.tool_use_id) return rowKeyOf(row);
  }
  return undefined;
}

/**
 * issue #729：这一轮在**同一份落盘行**里是否已经有「带着正文的载体行」。
 *
 * 判据与折叠层逐字同源：载体形态 = `isRoundCarrier`（key 以 `:round:<n>` / `:round:<n>:resume` 结尾），
 * 「带着正文」= `messages.length > 0`。为什么这一格必须由**定锚侧**判：折叠层唯一的守卫（#401 R3）
 * 是「载体现有正文 **逐字段深比较** 从消息行折出来的正文」，桩分片行进了消息行集合之后，折出来的
 * 那份多出桩那一块 ⇒ 判不等 ⇒ 走 `attached` 分支把整轮正文再拼一遍。定锚侧看不见「深比较」的结果，
 * 只能看「载体有没有正文」——所以口径取**宁可保守**：有正文就不给锚点（退回 #421 的降级）。
 *
 * 反例（`…:round:<n>:resume` 载体带的是方向提示那几条引擎控制正文，同轮消息行装的是崩溃轮正文、
 * **必须**照常折进去）只影响「折叠怎么折」，不影响「桩能不能落账」：那种轮上写桩同样是「折出来的
 * 那份 ≠ 载体现有正文」⇒ 一样进 `attached` 分支。降级在这一格是**正确**选择，不是损失。
 *
 * @param {any[]} rows
 * @param {number|undefined} round
 * @returns {boolean}
 */
function roundHasBodyCarrier(rows, round) {
  if (!Number.isSafeInteger(round)) return false;
  return (Array.isArray(rows) ? rows : []).some((row) => (
    Array.isArray(row?.messages) && row.messages.length > 0 && isRoundCarrier(row, round)
  ));
}

/**
 * issue #1043：把**已落盘、但读出的账本视图里完全看不见**的消息行读回 `records`。
 *
 * 病根：`store.load()` 的折叠视图（`foldMessageRows` 的 `consumed`）会把消息行吸进轮载体行，宿主
 * 自己折叠时也可能把崩溃轮那一轮折丢（`load()` 只剩别的轮）。于是「消息行已落盘、整轮未完成」
 * 这个窗口里，引擎读到的上下文**没有**崩溃轮正文 ⇒ 它把这一轮当成「还没跑」⇒ 重新向模型要一遍
 * ⇒ 新正文写向账本里已经占掉的 `(round, seq)` ⇒ `dedup_payload_conflict`（#326 拒绝覆盖，整 run
 * 顶死在 `persistence_failed`）。这正是 SIGKILL / OOM / 超时落进去的窗口。
 *
 * 判据刻意只认「**整轮**在读出的视图里一条正文都没有」：
 *   · 部分可见 = 折叠已经把该轮正文折进载体（内容在，只是看不见 `seq`）⇒ 那一半由 **seq 播种**
 *     （`nextMessageSeqByRound(原始行)`）负责，这里一行都不插，避免把已可见的正文接第二遍；
 *   · 整轮不可见 ⇒ 读回该轮的原始消息行（`kind:"message"` + 带 `seq` + 未撤回），按 `seq` 升序，
 *     插在轮号序位置上，宿主追问行照旧留在最后（与 `countResumeAnchor` 的尾扫描同口径），
 *     然后重跑一遍 `foldMessageRows`：空载体 + 读回的行 ⇒ 正文恰好拼一次；无载体 ⇒ 原样留着。
 *
 * 幂等：第二次 resume 时该轮在读出的视图里已可见 ⇒ 一条都不插。
 * `rawRows` 与 `records` 同源（宿主没提供 `loadRawRows` 时两者同一份）⇒ 判据自然不触发，逐字退回
 * 修前口径。
 *
 * @param {Array<object>} records `foldMessageRows(store.load())` 的输出
 * @param {Array<object>} rawRows `store.loadRawRows()` 的未折叠原始行（缺席时传 `load()` 的输出）
 * @returns {{ records: object[], hydratedRounds: number[] }}
 */
export function hydratePersistedMessageRows(records, rawRows) {
  const base = Array.isArray(records) ? records : [];
  const rows = Array.isArray(rawRows) ? rawRows : [];
  /** @type {Map<number, object[]>} 轮号 → 该轮已落盘的消息行 */
  const rowsByRound = new Map();
  for (const row of rows) {
    if (row?.kind !== MESSAGE_ROW_KIND) continue;
    if (!Number.isSafeInteger(row?.round) || !Number.isSafeInteger(row?.seq)) continue;
    if (row?.cancelled === true) continue;
    const bucket = rowsByRound.get(row.round) ?? [];
    bucket.push(row);
    rowsByRound.set(row.round, bucket);
  }
  if (rowsByRound.size === 0) return { records: base, hydratedRounds: [] };
  // ⚠ 可见性判据是「该轮**任意**记录带正文」，不是「该轮的消息行都已还原」（复审 #1045）。
  // 因此本函数只支持两种形状：**整轮可见**（跳过 hydration，内容已在视图里）或**整轮不可见**
  // （全部消息行按 seq 补回）。若宿主只保留了同轮的控制消息/部分正文、却隐藏了其余原始
  // 消息行，整轮会被跳过 ⇒ 那些行不会补回。这条限制是有意的：混合形状无法判断「缺的是被
  // 宿主藏起来的，还是本来就没写」；真要支持，得先有「这一轮一共该有几条」的证据。
  /** @type {Set<number>} 读出的视图里**看得见正文**的轮 */
  const visibleRounds = new Set();
  for (const record of base) {
    if (!Number.isSafeInteger(record?.round)) continue;
    if ((record.messages ?? []).length > 0) visibleRounds.add(record.round);
  }
  const missing = [...rowsByRound.entries()]
    .filter(([round]) => !visibleRounds.has(round))
    .map(([round, bucket]) => [round, [...bucket].sort((left, right) => left.seq - right.seq)]);
  if (missing.length === 0) return { records: base, hydratedRounds: [] };
  // 插入位置的两条约束：① 轮号升序；② 尾部宿主追问行（`:input:` / 无键预写行）永远排在引擎
  // 正文之后——否则补回来的正文会插到宿主那句追问**前面**，`validateMessages` 当场 `invalid_messages`。
  let engineEnd = base.length;
  while (engineEnd > 1 && !isEngineLedgerRow(base[engineEnd - 1])) engineEnd -= 1;
  const head = base.slice(0, engineEnd);
  const tail = base.slice(engineEnd);
  /** @type {number[]} */
  const hydratedRounds = [];
  for (const [round, bucket] of missing.sort((left, right) => left[0] - right[0])) {
    const index = head.findIndex((record) => (record?.round ?? 0) > round);
    head.splice(index < 0 ? head.length : index, 0, ...bucket);
    hydratedRounds.push(round);
  }
  return { records: foldMessageRows([...head, ...tail]), hydratedRounds };
}

/**
 * 桩拿不到锚点时，把「**哪一种**拿不到」写成宿主可读的 `detail`（issue #730）。
 *
 * 修前这三件完全不同的事共用一个 `reason`：① 宿主没提供 `loadRawRows`（补上探针下一次就闭合）；
 * ② 该轮载体已带正文（#729，**有行也不给用**，补探针也闭合不了）；③ 探针给了、轮也干净，账本里
 * 确实没有那条首片行。只读 reason 的宿主会把 ① 当成 ③ 而不去补探针。判据与 `firstSliceRowKeyOf`
 * **同源**（同一个 `rows`、同一个 `round`、同一个 `roundHasBodyCarrier`），不另写一套。
 *
 * @param {{probeAvailable: boolean, rows: object[], round: any}} input
 * @returns {string}
 */
function midSequenceAnchorMissDetail({ probeAvailable, rows, round }) {
  if (!probeAvailable) return RESUME_JOURNAL_SKIP_DETAIL_PROBE_ABSENT;
  if (roundHasBodyCarrier(rows, round)) return RESUME_JOURNAL_SKIP_DETAIL_ROUND_CARRIER_HAS_BODY;
  return RESUME_JOURNAL_SKIP_DETAIL_ROW_NOT_IN_LEDGER;
}

export async function restoreResume(ctx) {
  if (!ctx.persistenceRequired) return;

  // issue #1261（store v2 阶段 2-d）：快照通道（`<runId>.state.json` 与它的读方法）已删 ⇒
  // 这里不再有「从快照恢复」那一腿。续跑要的状态值只来自两处：
  //   · **事件通道**（`run-state-events.js`）：不可重算事实（白板、白板拒收审计、todo、semantic、
  //     两个一次性配额、两个 folds 旗标）；
  //   · **账本重算**（`run-state-derived.js`）：派生量（工具计数、写文件台账、最后调用游标、
  //     压缩账、逐轮输出账、折叠轮数、导航记录数、装载集、工具错误数）。
  // 两处都没表过态的格子留在引擎初值（`orchestrator.js` 的 `runLoopState` 字面量）——与 2-b 之前
  // 只写了轮记录的旧档同一口径。原来那句「把状态标成 running」也随状态槽一起删。
  if (ctx.resume && ctx.store && ctx.runId !== undefined) {
    try {
      // issue #401：宿主自研 store 可能**没折**（`load()` 直接返回落盘行）。再折一次，宿主折不折都能
      // 拿到同一份时间线——守卫在 `foldMessageRows` 里（该轮载体已带这一轮正文 ⇒ 该轮跳过），
      // 所以「两份都留」的宿主也不会让正文翻倍。
      // 只有账本里**还看得见消息行**时才需要折（宿主没折 / 折了又留着原始行）；已折过的账本直接原样用，
      // 不多走一遍折叠（内置 store 这条路因此与今天逐字一致，连一次额外的数组遍历都不添）。
      const loadedRecordsAll = await ctx.store.load(ctx.runId);
      // issue #1277（方案 C，**C3**）：`load()` 会把未物化待办投影成尾部伪行（`pending: true`）——
      // 那是给宿主显示用的、**不是已落位的消息**，引擎重建对话前必须剥离（否则模型看到一条还没物化的
      // 正文，且开轮物化时会与真行重复）。内置 store 无待办时 `load()` 不投影⇒既有续跑逐字不变。
      const loadedRecords = loadedRecordsAll.filter((record) => record?.pending !== true);
      let records = loadedRecords.some((record) => (
        record?.kind === MESSAGE_ROW_KIND && Number.isSafeInteger(record.seq)
      ))
        ? foldMessageRows(loadedRecords)
        : loadedRecords;
      // issue #1043：去重键的空间是**原始行**，不是折叠视图。两件事都必须从原始行拿：
      //   ① 崩溃轮已落盘的正文（视图里整轮看不见 ⇒ 引擎会重新向模型要 ⇒ 同 `(round, seq)`
      //      携不同 payload ⇒ `dedup_payload_conflict`）；
      //   ② 该轮下一个可用 `seq`（「崩溃时某一行写失败」会让「正文条数」不等于「最大 `seq` + 1」，
      //      按条数算的地板会算小 ⇒ 新行撞上已存在的行）。
      // `loadRawRows` 是 #714 加的可选读口；缺席时退回 `load()` 的输出（与今天逐字一致）。
      const rawLedgerRows = typeof ctx.store.loadRawRows === "function"
        ? await ctx.store.loadRawRows(ctx.runId)
        : loadedRecords;
      const hydrated = hydratePersistedMessageRows(records, rawLedgerRows);
      records = hydrated.records;
      // seq 计数器从账本接着走（对**所有**轮播种，崩溃现场那一支下面还会取两者较大值）：
      // 这里只抬地板，不压低已有的值。
      for (const [round, nextSeq] of nextMessageSeqByRound(rawLedgerRows)) {
        ctx.messageSeqByRound.set(round, Math.max(ctx.messageSeqByRound.get(round) ?? 0, nextSeq));
      }
      // issue #1274（阶段 3-a-2）：`messages` 通道的行**也**要进 seq 播种。内置 store 的
      // `loadRawRows()` 已把那些行归一化成消息行并插进上面那批行里；**自研 store** 若只把通道行折进
      // `load()` 而没有并进 `loadRawRows()`，这一腿补上——否则续跑后引擎从 0 重新发号，第一次写就撞上
      // 已存在的 `(round, seq)`（同键异 payload ⇒ `TranscriptDedupConflictError` ⇒ `persistence_failed`）。
      // 仍是取 `Math.max` 抬地板，不压低已有的值。
      if (typeof ctx.store?.loadMessages === "function") {
        for (const [round, nextSeq] of nextMessageSeqByRound(await ctx.store.loadMessages(ctx.runId))) {
          ctx.messageSeqByRound.set(round, Math.max(ctx.messageSeqByRound.get(round) ?? 0, nextSeq));
        }
      }
      if (records.length === 0) {
        // issue #1277（方案 C，**C4**）：账本里没有已落位消息（上面的 strip 剔掉了待办伪行），
        // 但**确有未物化的宿主收件** ⇒ 不是「无可恢复」：引擎紧接着会在开轮前把待办物化成 round 1。
        // 放行（不抛）让物化接管空账本；无待办才按原语义抛。
        let pendingInputsExist = false;
        try {
          pendingInputsExist = typeof ctx.store.loadEvents === "function"
            && (await ctx.store.loadEvents(ctx.runId)).some((row) => row?.kind === "input-pending");
        } catch {
          pendingInputsExist = false;
        }
        if (!pendingInputsExist) throw new Error("resume: 无可恢复记录");
      }
      // issue #326（wo-C）：**恢复不得重算折叠摘要**——把已入账的那份灌回引擎的复用账本，
      // 于是本次进程里同一折叠输入直接命中，不再调摘要器，也不会重复落账。
      // ADR-022 §4：`seedFoldSummaries` 现在是异步的（resume 要合并读 `folds` 通道），必须 await
      // ——否则 `foldRecordLedger` 要等到事件循环后一拍才就绪，后面的 `foldedThrough` / 复用都会读到空。
      await ctx.seedFoldSummaries?.(records);
      // issue #1234（D5b）：两个一次性配额的**账本这一腿**——判据是「账本有消费行 ⇒ 已领过」。
      // 消费行在领用点当场落账，是这两格跨 resume 的 durable 证据（issue #1261 起快照没了，
      // 下面那条事件腿按同一判据再 OR 一次）：guard 面是
      // `…:control:guard-extend` / `…:control:deliverables-gap` 控制行（两槽位共用一份配额），
      // 超窗面是 `…:context-window-recovery` 领用事实行（旧档退回轮记录里的 `trigger` 行）。
      // 判据与槽位词表同源于 `quota-ledger.js`。位置：这一腿只把值写成 true（OR），所以排在任何
      // 赋值之前或之后都成立——后续腿同样只在事件表过态时才赋值，不会把它压回 false。
      if (ledgerShowsGuardExtensionConsumed(rawLedgerRows)) {
        ctx.governorState.guardExtensionUsed = true;
      }
      if (ledgerShowsContextWindowRecoveryConsumed(rawLedgerRows)) {
        ctx.governorState.contextWindowRecoveryUsed = true;
      }
      // issue #1257（2-b）→ #1261（2-d）：不可重算事实的 **events 这一腿**现在就是**唯一来源**
      // （`<runId>.state.json` 快照已删，「快照 OR 事件」的 OR 只剩一边）。
      //
      // **该 kind 一行都没有 ⇒ 不表态**：阶段 2-a 之前的账本一行事件都没有（旧账本 / 宿主 store
      // 没有这一格），那时一次赋值都不发生，那一格留在引擎初值（判据：只有事件、没有快照的
      // 用例必须绿；删掉本段合并后读侧断言必须红）。
      //
      // issue #1261（阶段 2-d 评审①）：`loadEvents` 现在是**必需**方法（装配期
      // `validateTranscriptStore` 已硬拒缺它的 store），读侧也不再「缺席就当空事件」：方法缺席 /
      // 读抛错 / 返回非数组 ⇒ `run_state_events_unreadable` 硬终止（与恢复行读通道同一口径）。
      // 这一腿已经没有兜底者 —— 把「读不到」判成「没有」会让续跑悄悄丢掉白板/todo/一次性配额。
      const runStateEventRows = await readRunStateEventsOrRefuse(ctx);
      applyRunStateEventsToResumeContext(ctx, runStateEventRows);
      // 写侧的 `eventKey` 序号从这份行的**最大序号**接上（不播种 ⇒ 续跑后第一行拿已存在的键去撞，
      // 同键异 payload ⇒ `TranscriptDedupConflictError`）。空数组也递：不播种与「播了零行」等效。
      ctx.seedRunStateEvents?.(runStateEventRows);
      /** @type {any[]} */
      const recoveryRows = await readRecoveryRowsOrRefuse(ctx);
      /** @type {Array<{round:number, toolUseId:string, toolResult:object}>} */
      let unledgeredToolResults;
      // 「执行过没有」的证据（issue #1273）：消息账本结果行的 `tool_use_id` ∪ 下面并入的
      // `tool-result-unledgered` 兜底行。旧的 `tool-executed` 恢复行已删（#1272 的等价性证明给出那份
      // 身份事实恒是这两者的子集）。两个读口都带 #769 R5 M5 形状守卫（不合就抛、不跳过不猜），
      // 形状不合都收进下面那个 `recovery_rows_unreadable`。
      /** @type {Set<string>} */
      let ledgerExecutedToolIds;
      try {
        ledgerExecutedToolIds = readToolResultToolUseIds(records);
        unledgeredToolResults = readUnledgeredToolResultRecoveryRows(recoveryRows);
      } catch (error) {
        throw recoveryRowsUnreadableError(error, ctx.runId);
      }
      const ledgerEntries = foldLedgerMessages(records);
      const pendingRecoveryResults = [];
      for (const recovered of unledgeredToolResults) {
        ledgerExecutedToolIds.add(recovered.toolUseId);
        if (insertRecoveredToolResult(ledgerEntries, recovered)) {
          const anchor = records.find((record) => record?.round === recovered.round
            && record?.kind === MESSAGE_ROW_KIND
            && Number.isSafeInteger(record.seq)
            && typeof record.partOf !== "string"
            && (record.messages ?? []).some((message) => blocksFor(message?.content)
              .some((block) => block?.type === "tool_result")));
          pendingRecoveryResults.push({
            ...recovered,
            ...(anchor === undefined ? {} : { partOf: rowKeyOf(anchor) }),
          });
        }
      }
      ctx.resumeUnledgeredToolResults = pendingRecoveryResults;
      // ── issue #1259（store v2 阶段 2-c）：派生量的**账本这一腿** ────────────────────────────────
      // `deterministic.{tools,filesWritten,lastToolCall,compactionStats,roundOutputTokens,fold.*,errors.tool,
      // loadedTools}` 都是可重算量（逐字段来源见 `src/loop/run-state-derived.js` 的文件头调研表）。
      // 账本对某一格**没表过态**时，那一格留在引擎初值（不拿「算不出」抹成 0 / 空）。
      // **判据**：压根没有 `<runId>.state.json`（issue #1261 起它不再被写）时 resume 仍与账本
      // 逐字段一致；把下面这几行去掉（退回不重算）⇒ 那个「无快照」的用例必须红。
      //
      // 位置是判据（与上面两条配额腿、2-b 的事件腿同一条纪律）：
      //   · 必须排在**恢复行解析完之后**（PR #1260 第二轮第 4 条）——结果行可以只落在恢复通道
      //     （`tool-result-unledgered`），那时账本看着就是「一条没结清的调用」：既漏掉那次失败，
      //     又让重算误判「账本已表态」，把快照里真实的 `toolErrorCount` 清成 0。
      // `loadFolds` 缺席 ⇒ 空数组：折叠通道行只用于 `deriveRunStateFromLedger` 的**交叉校验**
      // （`rounds` 列 vs `compactionStats[].foldedRounds`），不参与任何取值 ⇒ 读不到也不影响结果。
      const derivedFoldRows = typeof ctx.store?.loadFolds === "function"
        ? await ctx.store.loadFolds(ctx.runId).catch(() => [])
        : [];
      const derivedRunState = deriveRunStateFromLedger({
        records,
        foldRows: derivedFoldRows,
        writeToolNames: ctx.resolvedWriteToolNames,
        writeToolPathKeys: ctx.resolvedWriteToolPathKeys,
        // 写侧的「引数解析不了 ⇒ 不执行也不计数」是配置门控的（`run-snapshot-executor.js:253`），
        // 所以这一个配置必须跟着进来：`"execute"` 那一档下解析失败也照常 `calls += 1`。
        invalidArguments: ctx.invalidArguments,
        // 恢复通道那一路额外证据：`tool-result-unledgered` 直接带着那条调用的结果行本体（成败都据它判）。
        // issue #1273：`recoveredExecutions`（旧 `tool-executed` 派发证据）已删——派发过但没有结果的调用
        // 如今由未结清判据处理（账本没表态 ⇒ 保留快照），计数口径不变（见 `run-state-derived.js`）。
        recoveredResults: unledgeredToolResults,
      });
      applyDerivedRunStateToResumeContext(ctx, derivedRunState);
      // 装载集沿用已有的那个纯函数（`src/tools/tool-load-state.js`），只是现在从同一个重算结果里取，
      // 于是「派生量只有一个账本入口」这条在 2-d 删快照后仍然成立。
      ctx.resumeDerivedRunState = derivedRunState;
      const ledgerMessages = ledgerEntries.map((entry) => entry.message);
      // 账本侧的「工具**执行过没有**」（issue #1273）：上面 `ledgerExecutedToolIds` 已是「消息账本结果行
      // ∪ `tool-result-unledgered` 兜底行」。结果行**在**即「执行过」（结果行只有执行过才会产生）；
      // 语义红线（同 `src/store/recovery-rows.js` 文件头）在**反方向**仍成立：结果行**不在**推不出「没
      // 执行」（执行先于结果行落盘）——那种调用进未结清，不冒充已执行。旧的 `tool-executed` 恢复行
      // 恒是本集合的子集（#1272），已删；旧账本残留的行两个读口都不认，自然被忽略（不崩不抛）。
      // issue #769：兜底行**不进** `records`（那是轮记录通道）——从它自己的读口 `listRecoveryRows` 取。
      // store 没实现 `listRecoveryRows` 时是空集，表示没有兜底行；不再回落到 run snapshot。
      // issue #769 R3（B）：**能力缺席**与**读失败**是两件事。修前这里是 `.catch(() => [])`，把
      // 「方法在、但读不动」（权限错 / I/O 错 / 坏行）也吞成「没有恢复行」——而上面那段语义红线
      // 说明为什么这样做最贵：读不动的那一路执行证据不能当成「没执行」。
      // 现在：方法缺席 ⇒ `[]`（合法降级，无快照兜底）；调用 reject ⇒ 抛 `recovery_rows_unreadable`，
      // 由本块的 `catch` → `ctx.fail` 收成终局（`reason: "persistence_failed"` + 同名字段）。
      // issue #769 R5（M5）：行**解析得动但形状不合**（缺 `dedupKey` / `round: NaN`，或 `tool_result` 块
      // 缺可用 `tool_use_id`）也不许静默丢。丢掉 = 又一次「唯一证据被当没有」：那一行说的其实是「这次
      // 调用执行过了」，只是它坏了；把它当「没这回事」会让续跑重放一个副作用已经发生的工具。所以两个
      // 读口（`readToolResultToolUseIds` / `readUnledgeredToolResultRecoveryRows`）都走与 reject / 非数组
      // **同一个码**（`recovery_rows_unreadable`），底层那条 `TypeError` 把**哪个字段不合**写在 `cause.message` 里。
      // issue #790：把「执行过」的证据**无条件**另存一份到 `ctx.executedEvidenceToolIds`。
      // 为什么不能等到下面崩溃现场分支里再读那一摞恢复行：那一支的入场券是「有崩溃现场」
      // （`if (crashSiteRound || ledgerBoundary !== null)`），而 #790 要补的那一类砖化档案**没有**崩溃现场
      // （悬空在中段、后面还有引擎正文）⇒ 不提到这里，请求视图那一层拿到的永远是空集，「执行过」会被
      // 说成「无证据」（措辞错了是事实错，不是噪声）。本层仍**不**动 `ctx.resumeExecutedToolIds`：那一格
      // 参与复放/去重判据；本层不改变它，只维护独立的出网证据集。
      for (const id of ledgerExecutedToolIds) {
        ctx.executedEvidenceToolIds?.add(id);
      }
      // 崩溃轮的「半截正文」通道（#827）已由 issue #1250 整条删除 ⇒ 崩溃现场只剩两个账本来源：
      // 未结清的 `tool_use`，与未入账的 `tool-result-unledgered` 恢复行（下面两处判据）。
      const seedMessages = roundZeroSeedMessages(records);
      ctx.taskBriefSource = seedMessages.length > 0 ? seedMessages : [];
      // 工单 261021（第三刀·恢复只认账本）：逻辑消息序列是崩溃/续跑上下文的**唯一正文来源**。
      // 口径不是裸 `records.flatMap(record.messages)`，而是 `foldLedgerMessages(records)`：
      // 它把 `partOf` 分片接回它指认的那条消息（分片不加一条），**与载体行在场无关**
      // （理由见 `src/store/message-rows.js` 里该函数的注释）。
      // issue #425：恢复锚点由 `countResumeAnchor(records)` 在账本上现算；折叠后的正文只负责重建消息序列。
      // 轮号直接带在 `ledgerEntries` 里：切片后的正文是 `cloneState` 的副本，拿身份去查轮号会落空。
      ctx.messages = ledgerMessages;
      ctx.persistedTranscriptLength = ctx.messages.length;
      let pendingTail = pendingTailToolUses(ctx.messages);
      for (const entry of ledgerEntries) {
        ctx.messageRounds.set(entry.message, entry.round);
      }
      // issue #1281 finding-1：把恢复侧车里「消息通道写失败、但 tool-result-unledgered
      // 恢复行写成功」的 tool_result 按轮分桶，供下面的 l0facts 重算并入（恢复行不进 records）。
      /** @type {Map<number, Array<{round:number, toolUseId:string, toolResult:object}>}} */
      const recoveredByRound = new Map();
      for (const recovered of unledgeredToolResults) {
        const key = Number(recovered.round);
        const bucket = recoveredByRound.get(key);
        if (bucket) bucket.push(recovered);
        else recoveredByRound.set(key, [recovered]);
      }
      for (const record of records) {
        // issue #326（wo-C）：**引擎事实行不进治理历史**。`…:engine:round:<n>:fold:<fp>` /
        // `…:ttl:<fp>` 这类补充记录带轮号但没有轮正文（`messages: []`），照旧走下面的分支就会给同一轮
        // 追加一条 `summary: "missing"` 的历史条目，污染 judge 看到的轮次历史。
        // issue #1234：超窗配额的领用事实行（`…:context-window-recovery:<fp>`）同形（无轮正文），
        // 同一条守卫必须认它，否则每个领用过超窗配额的 run 在 resume 后都会多一条脏历史。
        if ((record.round ?? 0) > 0 && !isEngineFactRow(record)) {
          // issue #470 判据②：这一格**不再合成字面量** `"missing"`。写侧 `parseL1Summary` 的既定
          // 兜底串（#465 已确认它是 L1 摘要的既定形状）在这里同样归一成「无摘要」⇒ judge 看到的轮次
          // 历史里不会再出现一串它没法判别真假的占位文本。条目**本身**照旧生成：governor 的历史条数
          // 与 `stalled` 的输入逐字不变，上面 `isEngineFactRow`（#326）的守卫也不动。
          const summary = record.summary === "missing" ? undefined : record.summary;
          // issue #1281 finding-1：被折的 `record.messages` 里没有「消息通道写失败、恢复行
          // 写成功」的那条 tool_result（恢复行不进 records）⇒ 旧写法 `extractL0Facts(record.messages)`
          // 漏计它的错误 ⇒ errorSeen 偏低 ⇒ 后续同一错误的 errorRepeat 偏低 ⇒ governor 重复错误判定失真。
          // 按 tool_use_id 去重后并入恢复结果：消息通道里已有同 id 的 tool_result 时只算一次，
          // 使 errorSeen/errorRepeat 与「写消息通道成功」那条路径逐字一致（既在通道又在侧车也不双计）。
          const messagesForFacts = Array.isArray(record.messages) ? [...record.messages] : [];
          for (const recovered of recoveredByRound.get(Number(record.round)) ?? []) {
            const alreadyLedgered = messagesForFacts.some((message) => (
              blocksFor(message?.content).some((block) => (
                block?.type === "tool_result" && block.tool_use_id === recovered.toolUseId
              ))
            ));
            if (!alreadyLedgered) {
              messagesForFacts.push({ role: "user", content: [recovered.toolResult] });
            }
          }
          const l0facts = record.l0facts
            // 无 l0facts 的远古记录：用共享 errorSeen 重新提取（跨记录累计；
            // 随后 restoreErrorSeen 的 Math.max 幂等，不会双计）
            ?? extractL0Facts(messagesForFacts, {
              seenErrors: ctx.governorState.errorSeen,
            });
          const restoreErrorSeen = ctx.restoreErrorSeen;
          restoreErrorSeen(l0facts);
          const addGovernorHistory = ctx.addGovernorHistory;
          addGovernorHistory(
            record.round,
            summary,
            l0facts,
            record.ts,
            record.wrapup,
            record.judge,
          );
          // `record.messages` 是 `store.load()` 的**折叠后**形状（`src/store/message-rows.js`），不是落盘行形状：
          // 0.23 的正文在 `kind:"message"` 行里，读侧折回轮载体行（issue #353）。判据钉在
          // `test/loop-resume.test.js` 的「#353 resume 从折叠后的账本重建」两条用例。
          const recordedTimeline = buildTimeline(record.messages ?? [], 0, {
            writeToolNames: ctx.resolvedWriteToolNames,
            writeToolPathKeys: ctx.resolvedWriteToolPathKeys,
          });
          if (recordedTimeline.toolCalls.length > 0 || recordedTimeline.outputs.length > 0) {
            ctx.governorState.timeline.push({ round: record.round, ...recordedTimeline });
            ctx.governorState.timeline = ctx.governorState.timeline.slice(-12);
            for (const call of recordedTimeline.toolCalls) {
              if (ctx.resolvedWriteToolNames.has(call.name) && call.arg) {
                ctx.governorState.filesWritten.push({ path: call.arg, round: record.round });
                const trimFilesWritten = ctx.trimFilesWritten;
                trimFilesWritten();
              }
            }
            ctx.recordFileWrites(record.messages ?? [], record.round);
          }
        }
      }
      // 以最大 round 为续跑基数（含 round 0 种子记录时 records.length 会多算一轮）。
      // 双计数器约定（issue #32 #8）：`rounds` 是**身份**轮号，跨 resume 单调递增，
      // 只用于 round 编号 / roundKey / judge 已运行轮数展示；
      // 轮**预算**是 orchestrator 里每次 runToolLoop 从 0 起的 `budgetRounds`，
      // resume **不**把历史轮号当预算恢复（否则续接轮轮号已到顶，主循环一次进不了）。
      // issue #1277（方案 C，**C4**）：空账本（无已落位消息但有未物化收件）时 `records` 为空，
      // `Math.max()` 会给 `-Infinity` ⇒ 开轮 round = -Infinity ⇒ `appendRound` 抛。加 0 地板⇒空账本从
      // round 0 起、开轮落在 round 1（正是物化目标）。非空 records 本就 ≥ 0，地板对其零影响。
      ctx.rounds = Math.max(0, ...records.map((record) => record.round ?? 0));
      ctx.foldedThrough = Math.max(
        0,
        ...records.map((record) => record.foldedRoundRange?.to ?? 0),
      );
      // issue #736：崩溃边界只从账本推导。
      // 这里只交出下标 `i`（崩溃轮那条带未结清 `tool_use` 的 assistant），切片/结清全部复用既有机械。
      const ledgerBoundary = deriveLedgerCrashBoundary(
        ledgerEntries,
        ledgerRowAttribution(records, ledgerEntries.length),
      );
      // 恢复正文、未结清工具、工具结果都只从账本读取。
      // 账本里每条 `tool_use` 都在工具执行**之前**就落了行（`appendMessageRowToTranscript`），
      // 而结果行在 settle 之后 ⇒ 「有 `tool_use`、没有对应 `tool_result`」就是崩溃现场，
      // 与写入是否成功无关。
      const unfinishedToolUses = findUnpairedToolUseGroups(ledgerMessages)
        .flatMap((group) => group.missing);
      // 崩溃现场完全从账本推导：未结清的 tool_use，或未入账的恢复结果。
      // 没有这些事实（例如正常收口后的宿主追问）⇒ 上下文就是完整账本。
      // 工具缺口由统一的逐对配对函数计算，不使用全 run 的结果 id 集合。
      const crashSiteRound = unfinishedToolUses.length > 0 || pendingRecoveryResults.length > 0;
      if (crashSiteRound || ledgerBoundary !== null) {
        // 锚点从账本现算：`countResumeAnchor(records)` 去掉尾部宿主追问行后得到逻辑消息条数。
        // 于是「它之内的正文就是崩溃现场（含本轮已落盘的 assistant 正文与已完成的工具结果），
        // 它之外的行是崩溃**之后**由宿主追加的（`appendUserTurn` 的 `:input:` 行等），
        // 必须延后到补跑结果之后再接回」。
        // issue #736：账本边界也算一个候选锚点，两者取**较早**的那个（`Math.min`）。
        // 为什么不是「边界成立就用边界」：#425 的锚点还兜着「尾部宿主行不算进现场」与「中间夹着的
        // 历史追问要算」两条纪律，而边界只看「崩溃行之后是否全是宿主/控制行」；取较早者只会把
        // 现场切得**更小**（悬空块仍在尾部），不会把已落盘正文挤进尾队列（那才是 #425 的现场）。
        const resumeAnchor = Math.min(
          ledgerEntries.length,
          countResumeAnchor(records) + pendingRecoveryResults.length,
        );
        const anchor = ledgerBoundary === null
          ? resumeAnchor
          : Math.min(resumeAnchor, ledgerBoundary + 1);
        // 崩溃轮轮号来自最后一个未结清工具，或账本边界。
        const unfinishedIds = new Set(unfinishedToolUses.map((toolUse) => toolUse.id));
        let ledgerCrashRound;
        for (let index = ledgerEntries.length - 1; index >= 0; index -= 1) {
          const blocks = blocksFor(ledgerEntries[index].message?.content);
          if (blocks.some((block) => block?.type === "tool_use" && unfinishedIds.has(block.id))) {
            ledgerCrashRound = ledgerEntries[index].round;
            break;
          }
        }
        const crashRound = Number.isSafeInteger(ledgerCrashRound)
          ? ledgerCrashRound
          : ledgerBoundary === null
            ? undefined
            : ledgerEntries[ledgerBoundary]?.round;
        ctx.messages = ledgerEntries.slice(0, anchor).map((entry) => cloneState(entry.message));
        for (const [index, message] of ctx.messages.entries()) {
          ctx.messageRounds.set(message, ledgerEntries[index].round);
        }
        ctx.resumeTailMessages = ledgerEntries.slice(anchor).map((entry) => ({
          message: cloneState(entry.message),
          round: entry.round,
        }));
        // `resumeTranscriptStart` = 锚点（= 已落盘正文的条数）：下面那条 `…:resume` 行只写
        // **锚点之后**的正文（本次补跑跑出来的结果），已落盘的正文一行也不会重抄。
        ctx.resumeTranscriptStart = anchor;
        // 工单 261021（第三刀）：**补跑出来的工具结果也走「一条消息一成型就落盘」**——它们接在
        // 崩溃轮已落盘的那条聚合消息后面（`partOf` 指认它的首片行），于是下一次恢复折出来的仍是
        // 一条合法的 tool_use/tool_result 配对。两个信息只能从账本拿：本轮下一个可用 `seq`、以及
        // 该轮首片行的 dedupKey（无载体行时消息行原样留在 `load()` 输出里，所以两者都看得见）。
        // 两个只能从账本拿的信息：**本轮下一个可用的 `seq`**（否则重跑/续跑会在同 `(round, seq)`
        // 上携不同正文 ⇒ 去重冲突），以及**该轮首片行的 dedupKey**（无载体行时消息行原样留在
        // `load()` 输出里，所以两者都看得见）。seq 的地板取「该轮已有正文的条数」：折叠过的轮里
        // 消息行已被吸进载体、`seq` 看不见，宁可跳号也不能重号（跳号只是空号，重号是冲突）。
        const seqSeed = nextMessageSeqByRound(records);
        for (const record of records) {
          if (!Number.isSafeInteger(record?.round)) continue;
          const messageCount = (record.messages ?? []).length;
          if (messageCount === 0) continue;
          seqSeed.set(record.round, Math.max(seqSeed.get(record.round) ?? 0, messageCount));
        }
        for (const [round, nextSeq] of seqSeed) {
          ctx.messageSeqByRound.set(round, Math.max(ctx.messageSeqByRound.get(round) ?? 0, nextSeq));
        }
        ctx.resumeToolResultRowKey = records.reduce((found, record) => (
          record?.round === crashRound
          && record?.kind === MESSAGE_ROW_KIND
          && Number.isSafeInteger(record.seq)
          && typeof record.partOf !== "string"
          && (record.messages ?? []).some((message) => blocksFor(message?.content)
            .some((block) => block?.type === "tool_result"))
            ? rowKeyOf(record) : found
        ), undefined);
        // 崩溃现场的轮号：账本里本轮的行可能已落（逐条入账），故取两者的较大值，绝不回退轮号。
        // #811：轮号不可用时不参与取较大值（`Math.max(n, undefined)` 是 `NaN`，会把计数器带坑）。
        if (Number.isSafeInteger(crashRound)) ctx.rounds = Math.max(ctx.rounds, crashRound);
        // 「执行过没有」只从账本里的执行证据读（消息账本结果行 ∪ `tool-result-unledgered`，#1273）。
        for (const id of ledgerExecutedToolIds) {
          ctx.resumeExecutedToolIds.add(id);
        }
        ctx.judgeInterceptCount = ctx.resumeExecutedToolIds.size;
        for (const entry of ledgerEntries) {
          if (entry.round !== crashRound) continue;
          for (const block of blocksFor(entry.message?.content)) {
            if (block?.type === "tool_result" && block.tool_use_id !== undefined) {
              ctx.resumeLedgerToolResults.set(block.tool_use_id, block);
            }
          }
        }
        // issue #1266（D2）：这里原先从账本轮记录的全文归档键回填 `ctx.archivedOutputs`，
        // 以保持「崩溃前已归档全文」的字节保真。归档通道已删（全文不再落盘）⇒ **旧 transcript
        // 里残留的那个键也不再被读**：续跑看到的就是结果行里的桩 + 开头片段。
        pendingTail = pendingTailToolUses(ctx.messages);
        // issue #328 A3：此处原先有 `.filter((block) => block?.type === "tool_use")`，已删。
        // `pendingTools` 的唯一消费者是下面的 `pendingTools.filter((toolUse) => replayableToolUses.has(toolUse))`，
        // 而 `replayableToolUses` 只装 `tool_use` 块对象（取自 `findUnpairedToolUseGroups(...).uses`）；非 `tool_use`
        // 块永远不在该集合里 ⇒ 被同一层 `.has` 滤掉，`resumePendingTools` 结果逐字不变。实验：删掉该过滤后
        // 全量 3891 格 3878 通过 / fail 0（红 0 格）——不掩盖任何可观测行为，是冗余防御，故删。
        const pendingTools = ledgerEntries
          .filter((entry) => entry.round === crashRound)
          .flatMap((entry) => blocksFor(entry.message?.content));
        const replayableToolUses = new Set();
        // issue #1043：崩溃现场落在**一条工具调用上**（账本最尾就是那条 `tool_use`，它的结果行没落盘）时，
        // 这半轮唯一能向前推进的动作就是把那条调用**执行一次**（`ctx.resumePendingTools` → orchestrator 的
        // 补跑，`executedToolIds` 保证主循环不会跑第二遍）。条件：
        //   · 宿主显式 `replayPolicy: "always-replay"`，或该工具声明 `replay: "safe"`；
        //   · 且该 id 不在 `resumeExecutedToolIds`（有结果行/兜底行正向证据 ⇒ 上面那一格已给它接上「结果未知」桩，一次都不重跑）。
        // **仅限尾巴**：现场后面还有后续行 ⇒ 这条调用的命运已被后面的行钉死（要么真跑了、要么被 #421/#714
        // 的桩结清），引擎不能拿它当「还没跑」——#425/#421/#714/#729/#736/#833 钉的就是这个口径。
        const alwaysReplayOnResume = ctx.replayPolicy === "always-replay";
        const declaredSafeOnResume = new Set((Array.isArray(ctx.tools) ? ctx.tools : [])
          .filter((tool) => tool?.replay === "safe" && typeof tool?.name === "string")
          .map((tool) => tool.name));
        // 崩溃现场：账本最尾那条消息自己带的 `tool_use`——它后面一行都没有。
        const tailToolUseIds = new Set(blocksFor(ledgerMessages.at(-1)?.content)
          .filter((block) => block?.type === "tool_use" && block.id !== undefined)
          .map((block) => block.id));
        // 完成证据（issue #1273）：`resumeExecutedToolIds` 现在装的是结果行 id（∪ 兜底行）——同组里
        // 早先那条有结果行的调用「已知完成」⇒ 它后面还没结果的调用没被执行器跑到 ⇒ 可重放。
        for (const group of findUnpairedToolUseGroups(ledgerMessages)) {
          if (ledgerEntries[group.assistantIndex]?.round !== crashRound) continue;
          // issue #1273：聚合消息里混进了**别的单**的结果 id（#730 中段串味）⇒ 这条 assistant 的「执行
          // 推进」无从判断（外来 id 不属于本批），不能据「本批早先某条有结果行」就把后面缺失的调用
          // 提升为待重放（那会把它并进 B 集、抑制中段插页桩、丢掉 #730 的放弃诊断）。这一族走中段兜底。
          if (group.foreignResultIds.length > 0) continue;
          let earlierCallCompleted = false;
          for (const toolUse of group.uses) {
            const missing = group.missing.includes(toolUse);
            if (ctx.resumeExecutedToolIds.has(toolUse?.id)) {
              earlierCallCompleted = true;
            } else if (missing && (earlierCallCompleted || (tailToolUseIds.has(toolUse?.id)
              && (alwaysReplayOnResume || declaredSafeOnResume.has(toolUse?.name))))) {
              replayableToolUses.add(toolUse);
            }
          }
        }
        // Without positive progress evidence, an unpaired call is unknown rather than safe to replay.
        // Once an earlier call in the same assistant batch is known complete, later missing calls
        // were not reached by the sequential executor and can be replayed.
        // （issue #1043 加的另一个入口：崩溃现场就在那条调用上 ⇒ 策略/声明允许重放时执行一次。）
        ctx.resumePendingTools = pendingTools.filter((toolUse) => replayableToolUses.has(toolUse));
      }
      // （PR #1260 第 1 条）这里原来有一块「从账本数 `exec` 的 `tool_use` 条数、`Math.max` 写回
      // `ctx.toolStats.exec`」的补丁（commit `e723718a`，当时快照里没有这份账，只能自己数）。
      // 它已被上面的重算取代，而且**必须删**：它不区分被拒 / 被拦 / 只有引擎桩的那几发，
      // 又跑在重算**之后**，`Math.max` 会把重算的排除判据直接揉回原形（实测：一条被拒的
      // `exec` 让 `toolStats.exec.calls` 从 0 变 1，而 finalGuard 面板读的就是这一格）。
      // ⇒ 现在只有一个来源：账本重算。
      // ── issue #421：**中段**悬空 `tool_use` 的读侧兜底 ────────────────────────────────────
      // 位置：上下文重建完之后、**任何模型请求之前**、任何裁剪之前（裁剪只动
      // 上下文，不动账本；桩要跟着它所属的那条聚合消息走）。
      // 判据是**账本**，但**逐对**判（issue #730 第 1 格）：「这一对」= 那条 assistant 与它紧接的聚合
      // 消息，而`pendingMidSequenceToolUses` 的 `missing` 算的就是「这一对的聚合消息里没该 id 的结果块」
      // ——与 `validateMessages`（`src/messages/rounds.js`）同粒度。修前这里并的是**全 run** 的
      // `ledgerToolResultIds`：同一个 `tool_use_id` 在**别的轮**结清过（provider 不保证 id run 内唯一，
      // issue #284）就被当成这一对也结清了 ⇒ 桩被抑制、这一对永不闭合 ⇒ 每次请求出网前本地拒掉，
      // 这个 runId 永久起不来。幂等不受影响：桩落的那一页就是这条聚合消息，下一次恢复时 `missing`
      // 自己就不带它了（#714 那三条「三次恢复」用例钉着）。
      // 排除集只有 B 集合：补跑段会重跑并接回同一条聚合消息，真结果会并进该消息；不能提前补桩。
      const midSequenceInFlightIds = new Set();
      for (const pendingTool of ctx.resumePendingTools) {
        if (pendingTool?.id !== undefined) midSequenceInFlightIds.add(pendingTool.id);
      }
      // 入账由 orchestrator（`journalResumeMidSequenceToolResults`）用 `partOf` 指向**首片**完成；
      // 这里只交出「补了哪几张、该写向哪一行」。锚点在**落盘行**上找，不是引擎再折一遍的 `records`：
      // 后者里的消息行可能已被吸进载体（没有 `seq`、也就没有 `partOf` 目标）。
      // issue #714：可选原始行读口 `loadRawRows` 交出 `load()` 的**未折叠输入**。内置两个 store 的
      // `load()` 都折叠，**已完成轮**的首片行只剩在原始行里 ⇒ 没有它那一格永远拿不到锚点；提供它时
      // 账本才闭合。缺这个读口 ⇒ 逐字退回修前口径（只修内存 + `resume_journal_skipped`），不抛错。
      const anchorProbeAvailable = typeof ctx.store.loadRawRows === "function";
      const anchorRows = anchorProbeAvailable
        ? await ctx.store.loadRawRows(ctx.runId)
        : loadedRecords;
      // issue #730：「引擎放弃了这一格」的成因（普查判悬空而合并拒了 / 非目标形状）从这里交出去，
      // 发事件一律在 orchestrator（事件面只有一处）。本模块不持有 `onEvent`。
      /** @type {Array<{reason: string, detail: string|undefined, round: any, toolUseIds: any[], assistantIndex: number}>} */
      const midSequenceAbandons = [];
      const midSequenceStubs = await answerPendingMidSequenceToolUses(ctx.messages, {
        pendingResultIds: midSequenceInFlightIds,
        roundOf: (message) => ctx.messageRounds.get(message),
        anchorOf: (message) => firstSliceRowKeyOf(
          anchorRows,
          message,
          ctx.messageRounds.get(message),
        ),
        onAbandon: (entry) => { midSequenceAbandons.push(entry); },
      });
      // 找不到锚点的桩：把「**哪一种**找不到」也写成事实（issue #730：同一个 reason 下原来混着两件事，
      // 宿主读不出「补上 `loadRawRows` 就能闭合」那一格）。只对真要入账而锚点缺失的桩算。
      for (const stub of midSequenceStubs) {
        if (typeof stub?.partOf === "string" && stub.partOf !== "") continue;
        stub.anchorMissDetail = midSequenceAnchorMissDetail({
          probeAvailable: anchorProbeAvailable,
          rows: anchorRows,
          round: stub.round,
        });
      }
      ctx.resumeMidSequenceToolResults = midSequenceStubs;
      ctx.resumeMidSequenceAbandons = midSequenceAbandons;
      // 真要落账的那几张桩：把所属轮的 `seq` 地板抬到「落盘行里最大 `seq` + 1」。本单是第一个往
      // **已完成轮**写消息行的调用点，而那种轮的消息行在折叠后的行里已被吸进载体 ⇒ 崩溃现场那一段的
      // 「按正文条数」地板会算小，分片行重号 ⇒ `dedup_payload_conflict`（既不覆盖也不静默丢弃，整 run
      // 崩）。地板与锚点**同源**（`anchorRows`：原始行看得见 `seq`）。没有桩要写 ⇒ 一个字节都不碰。
      const journaledRounds = new Set(midSequenceStubs
        .filter((stub) => typeof stub?.partOf === "string" && stub.partOf !== "")
        .map((stub) => stub.round)
        .filter((round) => Number.isSafeInteger(round)));
      if (journaledRounds.size > 0) {
        const rawSeqSeed = nextMessageSeqByRound(anchorRows);
        for (const round of journaledRounds) {
          const floor = rawSeqSeed.get(round);
          if (floor === undefined) continue;
          ctx.messageSeqByRound.set(round, Math.max(ctx.messageSeqByRound.get(round) ?? 0, floor));
        }
      }
      // issue #462：**按折叠水位线裁续跑正文**（#460 只修了写侧，读侧一个字节都没省）。
      // 今天 `ctx.messages` 是整段未折账本 ⇒ 续跑第一次折叠必然从 round 1 重折：摘要器重算
      // （#326 的复用因区间漂移而 miss）、`keepRounds` 被 2× 判据压到 2、`tokensBefore` 虚高。
      // 这里把水位线以下的轮次从上下文里摘掉，并把**模型本来就在看的那份摘要**（#326 落的
      // `record.foldedSummary` 事实）按折叠自己的形状并回头部 ⇒ 续跑形状回到崩溃前那一刻。
      // 挑不出覆盖水位线的摘要事实时**整段原样保留**（判据 3：被误判成未折的区间必须在上下文
      // 里可见，不许档案与上下文两边都静默）。口径与边界见 `src/compact/resume-fold-trim.js`。
      const foldWatermark = ctx.foldedThrough;
      const contextEntries = ctx.messages.map((message) => ({
        message,
        round: ctx.messageRounds.get(message) ?? 0,
      }));
      const foldTrim = planFoldedHistoryTrim({
        ledgerEntries: contextEntries,
        records,
        foldedThrough: foldWatermark,
      });
      if (foldTrim.applied) {
        const keptMessages = foldTrim.messages.map((entry) => entry.message);
        // issue #1012 ①：resume 注入的块**也带循环前缀** `HISTORY_BLOCK_PREFIX`，于是那块的所有权
        // 交给前缀（身份），不再靠运行时猜「那个唯一插入点这轮会不会跑」：
        //   · 插入点运行 ⇒ 它按前缀把这块摘掉、换成分层重渲染（正确）；
        //   · 插入点不运行（这一轮没再触发压缩）⇒ 它原样留着，而这一轮没有新折叠、快照就是当前真相（也正确）。
        // 旧 `ownsHistoryBlock` 判据（元数据在场 ⇒ 假设插入点必运行）删掉：元数据在场 ≠ 插入点必然运行——
        // 续跑裁掉已折历史但这一轮没再压 ⇒ 不注入就丢了头部摘要（正是被拦下的回归）。恢复因此**无条件**注入。
        // 前缀只拼一次：账本那格 `fedSummaryText` 可能已含前缀，重复拼会叠出两块开头。
        const resumeSummaryText = foldTrim.summaryText.startsWith(HISTORY_BLOCK_PREFIX)
          ? foldTrim.summaryText
          : `${HISTORY_BLOCK_PREFIX}\n${foldTrim.summaryText}`;
        const trimmedMessages = injectFoldSummaryIntoHead(keptMessages, resumeSummaryText);
        // 轮号表按**对象身份**查（`orchestrator.js#roundNumbersForMessages`），而注入会换掉那条
        // head 消息的对象（或插一条新的）⇒ 必须把轮号一并搬过去，否则那条 seed 任务的轮号会从
        // 0 掉进兜底分支，把已折区间重新数进轮号。
        const roundByNewMessage = new Map();
        if (trimmedMessages.length === keptMessages.length) {
          for (const [index, message] of trimmedMessages.entries()) {
            roundByNewMessage.set(message, foldTrim.messages[index].round);
          }
        } else {
          // 注入成独立 user 消息（只有 head 里没有真实 user 消息时才走到这里）：那条正文属于
          // 已折区间，按水位线记轮号最贴近它被折走时的身份。
          let cursor = 0;
          for (const message of trimmedMessages) {
            const entry = foldTrim.messages[cursor];
            if (entry !== undefined && entry.message === message) {
              roundByNewMessage.set(message, entry.round);
              cursor += 1;
            } else {
              roundByNewMessage.set(message, foldWatermark);
            }
          }
        }
        for (const entry of foldTrim.dropped) {
          ctx.messageRounds.delete(entry.message);
        }
        for (const [message, round] of roundByNewMessage) {
          ctx.messageRounds.set(message, round);
        }
        ctx.messages = trimmedMessages;
      }
      // issue #404：恢复运行要告诉模型这是复活赛（拼装/幂等见 `src/loop/resume-notice.js`）。
      ctx.resumeNotice = planResumeNotice(ctx, records, pendingTail);
    } catch (error) {
      const fail = ctx.fail;
      await fail(error);
    }
  } else if (ctx.store && ctx.runId !== undefined && ctx.messages.length > 0) {
    // 种子记录：初始消息（initialMessages/initialUserMessage）先入档，
    // 否则它们永不在 store 中，fold 后的初始历史将无法用于恢复（ADR-002 档案完整性）。
    const persist = ctx.persist;
    const persisted = await persist("appendRound", ctx.runId, {
      round: 0,
      roundKey: `${String(ctx.runId)}:round:0`,
      // 引擎命名空间：宿主/上一次运行的默认键行不应把本次种子去重没（transcript 完整性）
      dedupKey: `${String(ctx.runId)}:engine:round:0:seed`,
      messages: [...ctx.messages],
      summary: "missing",
      // issue #1281（D8 剩余，停写）：种子记录不再写 `l0facts`。与轮记录同口径——它是 `extractL0Facts`
      // 从 `messages` 现算的派生物，续跑侧可按需重算；且种子行 `round: 0` 不进 governor 历史（读侧
      // 的 `record.round > 0` 守卫已把它排除），旧的 `l0facts` 从无人读。旧种子行带 `l0facts` 时读侧照旧兼容。
      ts: new Date().toISOString(),
    });
    if (persisted) ctx.persistedTranscriptLength += ctx.messages.length;
  }
}
