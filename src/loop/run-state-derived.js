// @ts-check
//
// issue #1259（store v2 阶段 2-c）：**续跑派生量的账本重算**——集中成这一个纯函数。
//
// 为什么要有它（设计稿 `docs/design/2026-12-27-store-v2-shape.md` §8 步骤 2）：`run-state` 快照里的
// `deterministic.{tools,filesWritten,lastToolCall,compactionStats,roundOutputTokens,fold.*,errors.tool}`
// 全是**派生量**——它们本就能从账本（轮记录 + 消息行 + 折叠通道）推出来。快照通道要在 2-d 删掉，
// 删之前续跑必须先做到「没有 `.state.json` 也拿到同一份值」。本模块就是那条重算路：
//
//   · **纯函数**：入参只有账本行（`store.load()` 的 `records`、可选的 `loadRawRows` 形状、折叠通道行、
//     恢复行），不碰 store、不发 I/O、不读全局；
//   · **口径与写侧同源**：不新造判据，逐条复用引擎写这些量时用的那些函数/存在性口径（下面每处都标了
//     写侧的 `file:line`）。判据不同源 = 下一把「两份事实」的刀；
//   · **账本是事实来源**：与快照不一致时以这里算出的为准（`restoreResume` 的接线纪律）。
//
// 与 `src/loop/run-state-events.js`（阶段 2-b）的分工：那一半装**不可重算**的事实（白板 / todo /
// 语义态 / 两个配额 / 两个 folds 旗标），这一半装**可重算**的派生量。两边的读侧接线同一条纪律：
// 都排在 `applyRestoredRunState` **之后**（快照那一腿是赋值，会把前面算好的值压回去）。
//
// ## 逐字段来源（实测调研，判据表见 issue #1259 的收尾报告）
//
// | 派生量 | 账本来源 | 写侧同源的口径 |
// |---|---|---|
// | `toolStats[name].calls` | 消息行里的 `tool_use` 块（`record.messages`） | `src/loop/run-snapshot-executor.js:291-297` |
// | `toolStats[name].failures` | 配对的 `tool_result` 块上 `erix.success === false` | 同上 `:399`、`:427-429` |
// | `toolErrorCount` | 同一条分支上的 `ctx.toolErrorCount += 1`（= Σ failures） | 同上 `:428` |
// | `filesWritten` | `buildTimeline(record.messages, …).toolCalls` 里写工具那几条 | `src/loop/orchestrator.js:6438-6450` |
// | `lastToolCall` | 按账本顺序对每个 `tool_use` 走 `advanceLastToolCall(summarizeToolCall(…))`，折叠轮先 `resetLastToolCallStreak` | `src/loop/orchestrator.js:6253-6258`、`:5293-5295` |
// | `compactionStats` | 轮记录上的**本轮切片** `record.compactionStats`，按记录顺序串起来 | `src/loop/orchestrator.js:6741-6743`（起点 `:5897`） |
// | `roundOutputTokens` | `record.usage.output_tokens`；「本轮见过 usage」的账本判据 = `record.response.usage` 有键 | `src/loop/orchestrator.js:6721`、`:6671-6690` |
// | `foldedRoundCount` | Σ `record.compactionStats[].foldedRounds` | `src/loop/orchestrator.js:4979` 与 `:5212-5216` 用同一个局部量 |
// | `navigationRecordCount` | 有 `record.navigationRecord` 键的轮记录条数 | `src/loop/orchestrator.js:4980`、`:6800-6802` |
// | `loadedToolNames` | `record.toolSurface.added`（已有纯函数，这里直接复用） | `src/tools/tool-load-state.js:31` |

import { cloneState } from "./budget.js";
import { blocksFor } from "./messages.js";
import { COMPACTION_STATS_STATE_LIMIT } from "../compact/pipeline.js";
import { FILE_LEDGER_LIMIT } from "./termination.js";
import { advanceLastToolCall, resetLastToolCallStreak } from "../run-state.js";
import { summarizeToolCall } from "./tool-result-ttl.js";
import { buildTimeline, DEFAULT_WRITE_TOOL_NAMES } from "../reflection/judge.js";
import { rebuildLoadedToolNames } from "../tools/tool-load-state.js";
// 引擎自写的三张 `tool_result` 桩（全仓唯一构造点在同文件）。本模块拿它们做「这条结果**不是**
// 工具输出、因而也不是派发证据」的判据——不另写一份 `[erix]` 字符串，拿常量本身比对。
import {
  NO_EVIDENCE_TOOL_RESULT_TEXT,
  PENDING_TOOL_RESULT_TEXT,
  UNPERSISTED_TOOL_RESULT_TEXT,
} from "./pending-tool-result.js";

/**
 * 本模块重算的快照字段名（`deterministic.*` 里那些**可重算**的格子）。
 * 2-d 删快照通道时，这一格就是「删了也不丢」的清单。
 */
export const DERIVED_RUN_STATE_FIELDS = Object.freeze([
  "tools",
  "filesWritten",
  "lastToolCall",
  "fold",
  "compactionStats",
  "compactionStatsWindow",
  "roundOutputTokens",
  "errors.tool",
  "loadedTools",
]);

/** 一条逻辑工具调用的证据累积（`tool_use` 与它的所有配对 `tool_result` 归到同一个身份下）。 */
const NOT_COUNTED_EXECUTION_STATUSES = new Set(["rejected", "intercepted", "interrupted"]);

/**
 * 安全整数（非负）：与 `src/run-state.js#safeInteger` 同语义，但本模块不依赖那份私有实现。
 * @param {unknown} value @param {number} [fallback] @returns {number}
 */
function safeInteger(value, fallback = 0) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 一次调用的**主身份**（登记侧）。
 *
 * 1. 有 `erix.toolCallKey` ⇒ **只认 `key:<k>`**，不再把 `tool_use.id` 也当身份：它是「一次逻辑调用」
 *    的唯一键，且**复放时沿用已记录的那个值**（`src/loop/orchestrator.js` 的 `acceptedToolCallKey`
 *    / `ensureToolCallKeyOnBlock`）⇒ 崩溃前那行与续跑复放行天然同身份，不会重计。
 *    为什么不拿 id 补位（PR #1260 第 2 条）：provider 不保证 `tool_use.id` run 内全局唯一
 *    （issue #284），两次**不同**的调用可以共用一个 id；「任一键对上就算同一次」会把它们并成一条
 *    ⇒ 少计 `calls`。key 在场时它已经充分，再拿 id 登记只会引入误并。
 * 2. 没有 key 的旧记录 / 手写行 ⇒ 退化身份**带轮号**（`id:<name>:<round>:<id>`）；两样都没有再退化成
 *    位置身份（只有调用侧会登记它 ⇒ 结果侧无法复原，不会误对）。
 *
 * @param {any} block @param {string} name @param {number} round @param {number} ordinal 本轮内块序号
 * @returns {{primary: string|undefined, fallback: string[]}}
 */
function toolUseIdentityKeys(block, name, round, ordinal) {
  const key = block?.erix?.toolCallKey;
  const fallback = [];
  if (typeof block?.id === "string" && block.id !== "") fallback.push(`id:${name}:${round}:${block.id}`);
  fallback.push(`pos:${name}:${round}:${String(ordinal)}`);
  return { primary: typeof key === "string" && key !== "" ? `key:${key}` : undefined, fallback };
}

/**
 * 结果侧的候选身份键：`key` 优先；没有 key 才按 id 找，且**只在本轮与上一轮**的范围内找。
 * 结果行与调用行同轮是常态（宿主预写用户轮 / 结清那一发也落在同一轮），跨到下一轮是补跑的极限；
 * 更远的同 id 记录就是**另一次调用**，不能被并掉（issue #284 的 id 复用面）。
 * 补桩不写 `erix.toolCallKey` ⇒ 它只能走 id 这一支，这正是「一条调用不得因身份缺失而裂成两条」。
 *
 * @param {any} block @param {string} name @param {number} round 结果块所在轮
 * @returns {{primary: string|undefined, fallback: string[]}}
 */
function resultIdentityKeys(block, name, round) {
  const key = block?.erix?.toolCallKey;
  const id = block?.tool_use_id;
  const fallback = typeof id === "string" && id !== ""
    ? [`id:${name}:${round}:${id}`, `id:${name}:${String(round - 1)}:${id}`]
    : [];
  return { primary: typeof key === "string" && key !== "" ? `key:${key}` : undefined, fallback };
}

/**
 * 一条 `tool_result` 的正文首行（正文可以是字符串，也可以是文本块数组）。
 * @param {any} content @returns {string}
 */
function firstLineOfResultContent(content) {
  if (typeof content === "string") return content.split("\n")[0];
  if (Array.isArray(content)) {
    const text = content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
    return text.split("\n")[0];
  }
  return "";
}

/**
 * 这张结果块是不是**引擎自写的桩**（`[erix]` 那三句）。
 *
 * 为什么需要这个判据：一张 `tool_result` 块在账本里可以有两种完全不同的身份——工具真的回了话
 * （那是派发了的证据），或者引擎在结清 / 补跑时替工具说了一句（那不是）。两者都没有
 * `erix.success`（没跑过就没有成败可言）⇒ 只能从正文认。三句常量就是唯一来源，比首行
 * （预算提示会被拼在后面 ⇒ 用 `startsWith` 不用全等）。
 *
 * @param {any} block @returns {boolean}
 */
function isEngineAuthoredStubResult(block) {
  const firstLine = firstLineOfResultContent(block?.content).trim();
  if (firstLine === "") return false;
  return [PENDING_TOOL_RESULT_TEXT, UNPERSISTED_TOOL_RESULT_TEXT, NO_EVIDENCE_TOOL_RESULT_TEXT]
    .some((text) => firstLine.startsWith(text));
}

/**
 * 这个 `tool_use` 块上有没有「引数解析不了」的判词（`erix.argumentsParseError`）。
 * 判词由 `src/messages/tool-arguments.js` 写、随 `erix` 落盘。
 *
 * **它不等于「这次调用被拒了」**（PR #1260 第 3 条）：写侧只在
 * `ctx.invalidArguments !== "execute"` 时才因此不执行（`run-snapshot-executor.js:253-259`）；
 * `"execute"` 那一档假对象照旧塞给工具，`calls += 1` 照常发生。
 * ⇒ 本模块只把它当「**完全没有结果行** 时」的辅助判据（见下方计数口径）。
 *
 * @param {any} block @returns {boolean}
 */
function hasArgumentsParseError(block) {
  const parseError = block?.erix?.argumentsParseError;
  return parseError !== null && typeof parseError === "object";
}

/**
 * 「这一写工具集合」的解析（缺省与引擎同一个默认名单，不另写一份字符串）。
 * @param {unknown} writeToolNames @returns {Set<string>}
 */
function resolveWriteToolNames(writeToolNames) {
  if (writeToolNames instanceof Set) return /** @type {Set<string>} */ (writeToolNames);
  if (Array.isArray(writeToolNames)) return new Set(writeToolNames.map((name) => String(name)));
  return new Set(DEFAULT_WRITE_TOOL_NAMES);
}

/**
 * 与 `src/loop/orchestrator.js#trimFilesWritten` **同一套**裁剪语义（按 path 去重、保新、同上限）：
 * 从尾往前扫，同一路径只留最新那条，最多 `FILE_LEDGER_LIMIT` 条。
 * 不新造第二个上限数字——它改的时候这里跟着改，正是「一个可改点」的意义。
 *
 * @param {Array<{path: string, round: number}>} files
 * @returns {Array<{path: string, round: number}>}
 */
function trimFilesWritten(files) {
  const seen = new Set();
  /** @type {Array<{path: string, round: number}>} */
  const kept = [];
  for (let index = files.length - 1; index >= 0 && kept.length < FILE_LEDGER_LIMIT; index -= 1) {
    const file = files[index];
    if (!file || typeof file.path !== "string" || file.path === "" || seen.has(file.path)) continue;
    seen.add(file.path);
    kept.push({ path: file.path, round: file.round });
  }
  return kept.reverse();
}

/**
 * 从**账本**重算 run-state 的全部派生量（本单的唯一入口，纯函数）。
 *
 * 入参形状（都不要求是内置 store 的返回，宿主给同形状的行列即可）：
 *   · `records`：`store.load(runId)` 的返回（轮记录，正文已由 `src/store/message-rows.js` 折回）；
 *     **顺序按给定顺序**读（内置 store 已按轮号排；同轮号的两条行之间落盘顺序有意义 ⇒ 不重排）；
 *   · `foldRows`：`store.loadFolds(runId)` 的返回，**只用于交叉校验**（`rounds` 列与
 *     `compactionStats[].foldedRounds` 同值；通道缺席时不参与任何取值）；
 *   · `writeToolNames` / `writeToolPathKeys`：与引擎同一个默认值（`DEFAULT_WRITE_TOOL_NAMES`）；
 *   · `invalidArguments`：运行配置 `config.run.invalidArguments`。它是**唯一**从运行配置渗进来的
 *     入参，因为写侧的「引数解析不了 ⇒ 不执行也不计数」本身就是配置门控的
 *     （`run-snapshot-executor.js:253`：`ctx.invalidArguments !== "execute"` 才拒）。传 `"execute"`
 *     时，解析失败的那一发照常执行 ⇒ 不拿 `erix.argumentsParseError` 做排除判据。
 *
 * 输出是**内存态形状**（`ctx.*` 那一层），不是快照形状：快照那层的裁剪 / 归一化仍由
 * `src/run-state.js#createDeterministicRunState` 做（两处各管一段，别在这里提前裁一遍）。
 * `evidence` 三格说的是「账本对这一格表过态没有」，不是「算出来非空」——已知为零与账本沉默
 * 是两件事，只有前者才能保留快照（PR #1260 第 8 条）。
 * 例外：`compactionStats` / `roundOutputTokens` 给的是**账本全长**，窗口由接线处或快照写侧决定
 * （`compactionStatsWindow.total` 因此能拿到真全长，而不是「窗口里数出来的条数」）。
 *
 * @param {{
 *   records?: any[],
 *   foldRows?: any[],
 *   writeToolNames?: Set<string>|string[],
 *   writeToolPathKeys?: string[],
 *   invalidArguments?: string,
 * }} [input]
 * @returns {{
 *   toolStats: Map<string, {calls: number, failures: number}>,
 *   toolErrorCount: number,
 *   filesWritten: Array<{path: string, round: number}>,
 *   lastToolCall: {summary: string, streak?: number}|undefined,
 *   compactionStats: any[],
 *   roundOutputTokens: Array<{round: number, outputTokens: number}>,
 *   foldedRoundCount: number,
 *   navigationRecordCount: number,
 *   loadedToolNames: Set<string>,
 *   evidence: { tools: boolean, compaction: boolean, toolSurface: boolean },
 *   diagnostics: {
 *     toolUses: number,
 *     rejectedToolUses: number,
 *     toolResults: number,
 *     nonExecutedResults: number,
 *     stubbedOnlyCalls: number,
 *     roundRecords: number,
 *     roundsWithUsage: number,
 *     foldRoundsFromChannel: number|undefined,
 *     foldRoundCountDiscrepancy: number|undefined,
 *   },
 * }}
 */
export function deriveRunStateFromLedger({
  records = [],
  foldRows = undefined,
  writeToolNames = undefined,
  writeToolPathKeys = undefined,
  invalidArguments = undefined,
} = {}) {
  const writeTools = resolveWriteToolNames(writeToolNames);
  const writeOptions = { writeToolNames: writeTools, writeToolPathKeys };
  /** @type {Map<string, {calls: number, failures: number}>} */
  const toolStats = new Map();
  /** @type {Map<string, string>} tool_use_id → 工具名（结果块只带 `tool_use_id`，名字得从调用侧回推） */
  const nameByToolUseId = new Map();
  /** @type {Map<string, {name: string, failed: boolean}>} 已计过失败的身份（同一次调用只算一次失败） */
  const failureCounted = new Map();
  const filesWritten = [];
  const compactionStats = [];
  /** @type {Array<{round: number, outputTokens: number}>} */
  const roundOutputTokens = [];
  /** @type {Map<number, number>} round → `roundOutputTokens` 下标（同轮 merge-by-round，取终值） */
  const outputTokenSlot = new Map();
  let lastToolCall = undefined;
  let foldedRoundCount = 0;
  let navigationRecordCount = 0;
  let toolErrorCount = 0;
  // 证据位（PR #1260 第 8 条）：这一格账本到底表过态没有。与「算出来是不是空」无关：
  // 账本有工具行且全部成功 ⇒ `toolErrorCount` 是**已知的 0**，必须覆盖快照里陈旧的非零值。
  let sawToolEvidence = false;
  let sawCompactionKey = false;
  let sawToolSurfaceKey = false;
  const diagnostics = {
    toolUses: 0,
    rejectedToolUses: 0,
    toolResults: 0,
    nonExecutedResults: 0,
    stubbedOnlyCalls: 0,
    roundRecords: 0,
    roundsWithUsage: 0,
    foldRoundsFromChannel: /** @type {number|undefined} */ (undefined),
    foldRoundCountDiscrepancy: /** @type {number|undefined} */ (undefined),
  };

  const bump = (/** @type {string} */ name, /** @type {"calls"|"failures"} */ field) => {
    const stat = toolStats.get(name) ?? { calls: 0, failures: 0 };
    stat[field] += 1;
    toolStats.set(name, stat);
  };

  /**
   * 一条调用的登记表：身份键 → 同一个记录对象。登记与查找都用上面那组主身份（key 优先，
   * 没 key 才拿带轮号的 id）。除了主身份，这里还累加**这次调用到底走到哪一步**的证据：
   * `executed`（有 `erix.success` 的结果）、`neverExecuted`（结果明写 rejected/intercepted/interrupted）、
   * `stubbed`（结果正文是引擎自写的桩）、`sawResult`（见过任何结果行）、`parseError`（调用块带引数解析判词）。
   * @type {Map<string, {name: string, parseError: boolean, sawResult: boolean, executed: boolean, neverExecuted: boolean, stubbed: boolean, fromToolUse: boolean}>}
   */
  const calls = new Map();

  /**
   * 登记一条调用。**主身份** `primary`（`erix.toolCallKey`）优先；没有主身份才在 `fallback`
   * （带轮号的 `tool_use_id` / 位置）里找已有记录。
   *
   * 补位身份按「**后来者接管**」写：同轮同名两个不同主身份的调用复用了一个 `tool_use_id`
   * （provider 不保证 id run 内唯一，issue #284）时，后登记的那条接管 id 映射 ⇒ 两条调用在
   * 登记表里**各自存在**（都计数），而后续拿 id 来的结果只对到最新那条（与顺序执行器同序）。
   * 旧实现是「任一键对上就算同一次」⇒ 第二条会被并进第一条，少计一次（PR #1260 第 2 条）。
   *
   * @param {string|undefined} primary @param {string[]} fallback @param {string} name
   * @param {boolean} parseError @param {boolean} fromToolUse
   */
  const registerCall = (primary, fallback, name, parseError, fromToolUse) => {
    if (primary !== undefined) {
      const existing = calls.get(primary);
      if (existing !== undefined) {
        if (fromToolUse) {
          existing.fromToolUse = true;
          existing.parseError = existing.parseError || parseError;
        }
        return existing;
      }
      const created = { name, parseError, sawResult: false, executed: false, neverExecuted: false, stubbed: false, fromToolUse };
      calls.set(primary, created);
      for (const key of fallback) calls.set(key, created);
      return created;
    }
    const found = fallback.map((key) => calls.get(key)).find((record) => record !== undefined);
    if (found !== undefined) return found;
    const created = { name, parseError, sawResult: false, executed: false, neverExecuted: false, stubbed: false, fromToolUse };
    // 只拿**第一个**候选登记（本轮那一格），不拿 `round-1` 那个备选去绑——否则一条迟到的结果
    // 会把上一轮同 id 的另一次调用绑住。候选全空时给一个只属于自己的临时身份。
    const keys = fallback.length > 0 ? [fallback[0]] : [`anon:${String(diagnostics.toolResults)}`];
    for (const key of keys) calls.set(key, created);
    return created;
  };

  /** 结果侧找它属于哪条调用：拿它的所有候选身份去查（写侧与调用侧共享 `toolCallKey`）。 */
  const lookupCall = (/** @type {string[]} */ keys) => {
    for (const key of keys) {
      const found = calls.get(key);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  for (const record of Array.isArray(records) ? records : []) {
    const round = safeInteger(record?.round, 0);
    const messages = Array.isArray(record?.messages) ? record.messages : [];
    if (round > 0) diagnostics.roundRecords += 1;
    if (record?.compactionStats !== undefined) sawCompactionKey = true;
    if (record?.toolSurface !== undefined) sawToolSurfaceKey = true;
    // 折叠窗口边界：一次成功折叠 ⇒ 「同入参连击」重新计数（写侧 `orchestrator.js:5293-5295` 就在
    // 轮首、本轮正文之前 ⇒ 这里也必须在处理本轮 `tool_use` **之前**重置）。
    if (record?.folded === true) {
      // `resetLastToolCallStreak` 对「旧形状的游标（就是一长串纯文本）」原样返回，所以它的返回类型里
      // 带 `string`；本模块自己产生的游标永远是 `{summary, streak}` 形状 ⇒ 在此处收窄。
      lastToolCall = /** @type {{summary: string, streak?: number}|undefined} */ (
        resetLastToolCallStreak(lastToolCall)
      );
    }

    let ordinal = 0;
    for (const message of messages) {
      for (const block of blocksFor(message?.content)) {
        if (block?.type === "tool_use") {
          ordinal += 1;
          const name = String(block?.name ?? "");
          diagnostics.toolUses += 1;
          sawToolEvidence = true;
          const parseError = hasArgumentsParseError(block);
          if (parseError) diagnostics.rejectedToolUses += 1;
          if (typeof block?.id === "string" && block.id !== "") nameByToolUseId.set(block.id, name);
          // 游标对**每个** `tool_use` 都走一次（含被拒 / 被拦 / 命中复放缓存那几支）：模型看到的是
          // 「我刚调了什么」，与这次调用有没有真执行无关（写侧 `orchestrator.js:6249-6258` 同口径）。
          const advanced = advanceLastToolCall(lastToolCall, summarizeToolCall(block?.name, block?.input));
          if (advanced !== undefined) lastToolCall = advanced;
          const useIdentity = toolUseIdentityKeys(block, name, round, ordinal);
          registerCall(useIdentity.primary, useIdentity.fallback, name, parseError, true);
        } else if (block?.type === "tool_result") {
          diagnostics.toolResults += 1;
          sawToolEvidence = true;
          const status = block?.erix?.executionStatus;
          // 「真执行过」的唯一判据是 `erix.success` **有键**（工单 261014 T2 之后引擎一律写这一格）：
          // 被拒 / 被拦 / 被打断都**不写**它（「没跑过就没有成败可言」），全仓那两张补桩也不写它
          // （`src/loop/pending-tool-result.js#buildUnpersistedToolResultStub`）。
          const executed = block?.erix?.success === true || block?.erix?.success === false;
          const neverExecuted = !executed && NOT_COUNTED_EXECUTION_STATUSES.has(/** @type {string} */ (status));
          if (neverExecuted) diagnostics.nonExecutedResults += 1;
          const name = nameByToolUseId.get(block?.tool_use_id) ?? String(block?.name ?? "");
          const identities = resultIdentityKeys(block, name, round);
          // 结果行可能是账本里唯一的证据（它的 `tool_use` 行没落盘）：登记成一条调用，但只有
          // 「真执行过」那条正面证据才让它进 `calls`（补桩不能凭空造一次调用）。
          const call = lookupCall([identities.primary, ...identities.fallback].filter((k) => k !== undefined))
            ?? registerCall(identities.primary, identities.fallback, name, false, false);
          call.sawResult = true;
          if (executed) {
            call.executed = true;
            call.neverExecuted = false;
            call.stubbed = false;
          } else if (neverExecuted) {
            call.neverExecuted = true;
          } else if (isEngineAuthoredStubResult(block)) {
            // 引擎替工具说的那一句：既不是成功也不是失败，而且**不能**拿它当「派发过」的证据。
            call.stubbed = true;
          }
          const failed = block.erix?.success === false;
          if (!failed) continue;
          // 失败计数：同一次调用只算一次（`interrupted` 之后又被复放真跑一遍 ⇒ 两个结果行、
          // 同一个 `toolCallKey`）。名字从调用侧回推（结果块只带 `tool_use_id`）。
          const failureIdentity = identities.primary ?? identities.fallback[0] ?? `anon:${String(diagnostics.toolResults)}`;
          if (!failureCounted.has(failureIdentity)) {
            failureCounted.set(failureIdentity, { name, failed: true });
            bump(name, "failures");
            toolErrorCount += 1;
          }
        }
      }
    }

    // 写文件台账：与 `orchestrator.js:6438-6450` 同一句 `buildTimeline`（写工具名集 / 路径键同源），
    // 也与 `restoreResume` 现有那圈治理历史重建同源（不新造第二份「哪些工具算写文件」的判据）。
    const timeline = buildTimeline(messages, 0, writeOptions);
    for (const call of timeline.toolCalls) {
      if (writeTools.has(call.name) && call.arg) {
        filesWritten.push({ path: call.arg, round });
      }
    }

    // 轮前压缩账：轮记录上的那一段是**本轮新增的切片**（起点 `orchestrator.js:5897`，落盘 `:6741`）。
    // 一轮内 `compactBeforeRound` 可被调 3 次（初折 / 超窗自恢复 / `max_tokens` 续写），每次一条 ⇒
    // 按记录顺序串起来就是全量，天然覆盖「一轮多折」。
    for (const stat of Array.isArray(record?.compactionStats) ? record.compactionStats : []) {
      compactionStats.push(cloneState(stat));
      foldedRoundCount += safeInteger(stat?.foldedRounds, 0);
    }
    // 导航记录：写侧「本轮有 navigationRecord 就 +1」（`orchestrator.js:4977-4980`），轮记录只留本轮
    // 最后一条（`:6800-6802`）⇒ 同一轮内多折都产出导航时这里会**少数**（已登记在收尾报告的差异里）。
    if (record?.navigationRecord !== undefined) navigationRecordCount += 1;

    // 逐轮输出账（PR #1260 第 4 条）。账本能把「本轮见过 usage」说到哪一步（写侧实测）：
    //   · `roundSawUsage` 在**任一** model 响应 `Number.isFinite(usage.output_tokens)` 时置 true
    //     （`orchestrator.js:3089`，轮首重置 `:5905`）；
    //   · `record.usage = {...roundUsage}` **零值恒在**（`:6737`，issue #438）⇒ 键在不在不是判据；
    //   · `record.response.usage` 只存**最后一次**响应（`:6731-6735`）⇒ 单用它会漏「前一发有、
    //     最后一发没」那种轮（本轮总输出口径就是 `roundUsage.output_tokens`）。
    // ⇒ 取两个判据的并：总输出 > 0 必定见过；总输出为 0 但最后一发回了 usage 也算见过。
    // **残余盲区**（写进报告）：「每一发都回报 0 输出、且最后一发没回报 usage」与「从没回报 usage」
    // 在账本上同形 ⇒ 接线处不能拿本数组整体覆盖快照，只能按轮合并（见 `applyDerived...`）。
    const roundOutputSeen = Number.isFinite(record?.usage?.output_tokens)
      && record.usage.output_tokens > 0;
    const lastResponseHadUsage = record?.response?.usage !== undefined;
    if (round > 0 && (roundOutputSeen || lastResponseHadUsage)) {
      diagnostics.roundsWithUsage += 1;
      const outputTokens = safeInteger(record?.usage?.output_tokens,
        safeInteger(record?.response?.usage?.output_tokens, 0));
      const slot = outputTokenSlot.get(round);
      if (slot === undefined) {
        outputTokenSlot.set(round, roundOutputTokens.length);
        roundOutputTokens.push({ round, outputTokens });
      } else {
        roundOutputTokens[slot].outputTokens = outputTokens;
      }
    }
  }

  // 调用计数在**全账本扫完**之后才结算：一条调用可能只有 interrupted（崩溃现场，本次进程没执行它），
  // 也可能 interrupted 之后又被复放并真执行一次（身份沿用 ⇒ 仍然只算一次）。
  // 口径逐条对应写侧 `run-snapshot-executor.js`（PR #1260 第 3 条：按**结果侧的执行事实**判，
  // 不拿 `tool_use` 上的解析判词当结论）：
  //   · 结果行明写 `rejected` / `intercepted` / `interrupted` 且没有真执行过的结果 ⇒ 不计
  //     （被拦在 `executeToolWithIntercept:455-473` 里先于 `executeToolBlock` 发生、被拒走
  //     `rejectInvalidArguments`，两支都不走 `calls += 1`）；
  //   · 结果行只有引擎自写的桩（`[erix]` 那三句）且没有真执行过的结果 ⇒ 不计（金样实测：
  //     宿主预写用户轮后被结清的 `tool_use` 从未进执行器，写侧也没计它们）；
  //   · **一行结果都没有** ⇒ 计一次（写侧 `calls += 1` 就在执行**之前** `:291-297`，崩溃现场那一发
  //     确实被算过），除非这次调用带引数解析判词**且**拒策略开着（那时写侧走的是不计数那一支）；
  //   · 有结果行但不是上面三种（含旧记录只有 `is_error` 正文、无 `erix`）⇒ 计一次（真执行过或至
  //     少派发过，写侧当时也计了）。
  const rejectsInvalidArguments = invalidArguments !== "execute";
  for (const call of new Set(calls.values())) {
    if (call.neverExecuted) continue;
    if (call.stubbed && !call.executed) {
      diagnostics.stubbedOnlyCalls += 1;
      continue;
    }
    if (!call.sawResult) {
      // 没有任何结果行：写侧要么已经 `calls += 1`（执行前），要么根本没走到执行器。
      if (call.parseError && rejectsInvalidArguments) continue;
      if (!call.fromToolUse) continue;
    }
    bump(call.name, "calls");
  }

  if (Array.isArray(foldRows)) {
    let fromChannel = 0;
    for (const row of foldRows) fromChannel += safeInteger(row?.rounds, 0);
    diagnostics.foldRoundsFromChannel = fromChannel;
    diagnostics.foldRoundCountDiscrepancy = foldedRoundCount - fromChannel;
  }

  return {
    toolStats,
    toolErrorCount,
    filesWritten: trimFilesWritten(filesWritten),
    lastToolCall,
    compactionStats,
    roundOutputTokens,
    foldedRoundCount,
    navigationRecordCount,
    loadedToolNames: rebuildLoadedToolNames(Array.isArray(records) ? records : []),
    evidence: {
      tools: sawToolEvidence,
      compaction: sawCompactionKey,
      toolSurface: sawToolSurfaceKey,
    },
    diagnostics,
  };
}

/**
 * 把重算值接到续跑上下文上（`restoreResume` 里、`applyRestoredRunState` **之后**调用）。
 *
 * 五条口径：
 *   1. **「账本表过态」有定义，不是「算出来非空」**（PR #1260 第 8 条）：看
 *      `derived.evidence`——`tools`（见过 `tool_use` / `tool_result`）、`compaction`（至少一条轮
 *      记录带 `compactionStats` 键）、`toolSurface`（至少一条带 `toolSurface` 键）。表过态 ⇒
 *      那一格**包括算出来的 0 / 空**都是事实，必须覆盖快照里陈旧的非零值；没表过态 ⇒ 保留快照。
 *   2. **账本有证据 ⇒ 以账本为准**：快照里那份被**替换**（不是 max）。典型现场：同一逻辑调用
 *      被复放过（内存里 `calls += 1` 两次，账本只有一条 `tool_use`）⇒ 重算值才是「到底调了几次」。
 *      2-d 删掉快照通道后这一腿就是唯一来源，所以它必须能独立成立（判据：删掉 `.state.json`
 *      后 resume 与有快照时逐字一致）。`toolStats` 是**逐工具**合并：账本说得出的工具以它为准，
 *      说不出来的保留快照那一行（旧档可以合法地没工具行，那时「算不出」≠「事实上是 0」；
 *      与阶段 2-b 两条一次性配额同一个「快照 OR 账本」结构，`quota-ledger.js`，只是主角相反）。
 *   3. **窗口的归属**：`ctx.compactionStats` 写**全长**（内存态本来就是全长，窗口是快照写侧
 *      `src/run-state.js:698` 那一刀的事），否则续跑后第一次保存会把 `compactionStatsWindow.total`
 *      从 40 报成 32。`roundOutputTokens` **按轮合并**后切写侧那个 32（账本对某轮沉默时不能拿
 *      不完整数组盖快照，见第 4 条）。于是「删快照前后」的续跑行为逐字一致。
 *   4. **只能算出下界的格子不当精确值用**：`navigationRecordCount` 取 `max(快照, 下界)`（写侧
 *      每次折叠都可能 +1（`orchestrator.js:4991`）而轮记录同轮只留一条（`:6813`））；
 *      `roundOutputTokens` 按轮合并；`loadedToolNames` 做并集。
 *   5. 只动本单表格里那几格（外加 `loadedToolNames` 的复用），其余 `ctx.*` 一律不碰——
 *      白板 / todo / 语义态 / 配额是 `run-state-events.js` 的地盘（阶段 2-b）。
 *
 * @param {any} ctx 续跑上下文（`createRunContext` 那一层；此刻它身上是快照恢复后的值）
 * @param {ReturnType<typeof deriveRunStateFromLedger>} derived
 * @returns {{ applied: string[], keptFromSnapshot: string[] }} 供接线处留痕 / 断言
 */
export function applyDerivedRunStateToResumeContext(ctx, derived) {
  const applied = [];
  /** @type {string[]} */
  const keptFromSnapshot = [];
  if (!ctx || typeof ctx !== "object" || !derived || typeof derived !== "object") {
    return { applied, keptFromSnapshot };
  }

  const evidence = derived.evidence ?? /** @type {any} */ ({});
  const toolsHaveLedgerEvidence = evidence.tools === true;
  const compactionHasLedgerEvidence = evidence.compaction === true;

  // `toolStats`：**逐工具**合并。账本说得出的工具以账本为准（它不含「崩溃前 calls++ 两次而账本
  // 只有一条 `tool_use`」那种重复）；账本说不出来的工具保留快照那一行。
  // 为什么不整体替换：旧档 / 手写快照 / 宿主自己铺的账本可以**合法地**没有工具行，那时
  // 「从账本算不出」不等于「事实上是 0」。另：写侧没有 `calls += 1` 就不建条目 ⇒ 被拒 / 被拦 /
  // 只有引擎桩的调用在两侧都不该有条目（同形，不是遗漏）。
  if (ctx.toolStats instanceof Map) {
    for (const [name, stat] of derived.toolStats) ctx.toolStats.set(name, { ...stat });
    if (toolsHaveLedgerEvidence) {
      applied.push("toolStats");
    } else if (ctx.toolStats.size > 0) {
      keptFromSnapshot.push("toolStats");
    }
  }
  // 错误数与写文件台账：账本表过态就**整体赋值**，包括**已知的 0 / 空**（PR #1260 第 8 条：
  // 账本有成功结果而算不出失败 ⇒ 那个 0 是事实，必须盖掉快照里陈旧的非零值）。
  if (toolsHaveLedgerEvidence) {
    ctx.toolErrorCount = safeInteger(derived.toolErrorCount, 0);
    applied.push("toolErrorCount");
    if (Array.isArray(ctx.governorState?.filesWritten)) {
      ctx.governorState.filesWritten = derived.filesWritten.map((file) => ({ ...file }));
      ctx.trimFilesWritten?.();
      applied.push("filesWritten");
    }
  } else {
    if (safeInteger(ctx.toolErrorCount, 0) > 0) keptFromSnapshot.push("toolErrorCount");
    if (safeInteger(ctx.governorState?.filesWritten?.length, 0) > 0) keptFromSnapshot.push("filesWritten");
  }
  // 最近调用游标：账本表过态就以它为准，包括「账本上一个 `tool_use` 都没有 ⇒ 无游标」；
  // 沉默时保留快照那一格。
  if (toolsHaveLedgerEvidence) {
    ctx.lastToolCall = derived.lastToolCall === undefined ? undefined : { ...derived.lastToolCall };
    applied.push("lastToolCall");
  } else if (ctx.lastToolCall !== undefined) {
    keptFromSnapshot.push("lastToolCall");
  }
  if (Array.isArray(ctx.compactionStats)) {
    if (compactionHasLedgerEvidence) {
      // 写**全长**、不截断（PR #1260 第 5 条）：内存态本来就是全长（写侧 `orchestrator.js:2358`
      // 只追加不裁窗，起点 `:5908`），窗口是快照写侧的事（`src/run-state.js:698` 拿
      // `compactionStats.length` 当 `compactionStatsWindow.total`，`normalizeCompactionStats` 再切 32）。
      // 在这里先切一刀会让续跑后第一次保存把 `total` 从 40 报成 32 —— 那是事实缩水。
      ctx.compactionStats.splice(0, ctx.compactionStats.length, ...derived.compactionStats);
      applied.push("compactionStats");
    } else if (ctx.compactionStats.length > 0) {
      keptFromSnapshot.push("compactionStats");
    }
  }
  // 逐轮输出账：**按轮合并**而不是整体替换（PR #1260 第 4 条）——账本对某一轮的输出一无所知时
  // （provider 从未回报 usage，或落在「全 0 且最后一发没回报」那个同形盲区）不能拿不完整的数组
  // 盖掉快照里已有的那几轮；账本有证据的轮取账本值。窗口仍按写侧那个数切（`:6707-6709`）。
  {
    const byRound = new Map();
    for (const entry of Array.isArray(ctx.roundOutputTokens) ? ctx.roundOutputTokens : []) {
      if (Number.isSafeInteger(entry?.round)) {
        byRound.set(entry.round, { round: entry.round, outputTokens: safeInteger(entry.outputTokens, 0) });
      }
    }
    for (const entry of derived.roundOutputTokens) byRound.set(entry.round, { ...entry });
    ctx.roundOutputTokens = [...byRound.values()].sort((a, b) => a.round - b.round)
      .slice(-COMPACTION_STATS_STATE_LIMIT);
    if (derived.roundOutputTokens.length > 0) {
      applied.push("roundOutputTokens");
    } else if (byRound.size > 0) {
      keptFromSnapshot.push("roundOutputTokens");
    }
  }
  // 折叠轮数：账本表过态（至少一条轮记录带 `compactionStats` 键）就整体赋值，包括已知的 0；
  // 账本一句都没说（旧档 / 手写轮记录）时保留快照。
  if (compactionHasLedgerEvidence) {
    ctx.foldedRoundCount = safeInteger(derived.foldedRoundCount, 0);
    applied.push("foldedRoundCount");
  } else if (safeInteger(ctx.foldedRoundCount, 0) > 0) {
    keptFromSnapshot.push("foldedRoundCount");
  }
  // 导航记录数：账本只给得出**下界**（PR #1260 第 6 条）——写侧每次折叠带 `navigationRecord` 都 +1
  // （`orchestrator.js:4991`），但轮记录同轮只留最后一条（`:6813`）⇒ 同轮多折会少数；
  // `folds` 通道行数只是折叠次数（不等于导航次数）⇒ 连上界都不是。下界不能当精确值
  // ⇒ `max(快照, 下界)`：不丢快照已知的量，也不放过账本算出的更大值。
  {
    const fromSnapshot = safeInteger(ctx.navigationRecordCount, 0);
    const lowerBound = safeInteger(derived.navigationRecordCount, 0);
    ctx.navigationRecordCount = Math.max(fromSnapshot, lowerBound);
    if (lowerBound > fromSnapshot) {
      applied.push("navigationRecordCount");
    } else if (fromSnapshot > 0) {
      keptFromSnapshot.push("navigationRecordCount");
    }
  }
  // 装载集（PR #1260 第 7 条）：事实来源是轮记录 `record.toolSurface.added`（首轮不记账），而
  // `toolSurface.loadedToolNames` 每次新建空集（`src/loop/tool-surface.js:266`）⇒ 续跑第一次保存的
  // 快照会把「崩溃前装载过的工具」忘掉（那个键直接缺席）。这里做**并集**不替换：续跑这一段的
  // 新一轮次还会继续往里加，删任何一边都是假事实。
  if (ctx.loadedToolNames instanceof Set
    && (evidence.toolSurface === true || (derived.loadedToolNames?.size ?? 0) > 0)) {
    for (const name of derived.loadedToolNames ?? []) ctx.loadedToolNames.add(name);
    applied.push("loadedToolNames");
  }
  return { applied, keptFromSnapshot };
}
