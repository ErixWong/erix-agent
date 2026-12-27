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
 * 一条 `tool_use` 的**全部可用身份键**（登记侧）。与下面 `resultIdentityKeys` 同构，两边只要
 * 有一个键对得上就算同一次逻辑调用。
 *
 * 首选 `erix.toolCallKey`：它是「一次逻辑调用」的唯一键，而且**复放时沿用已记录的那个值**
 * （`src/loop/orchestrator.js` 的 `acceptedToolCallKey` / `ensureToolCallKeyOnBlock`），于是「崩溃前
 * 落的那条 `tool_use` 行」与「续跑复放同一次调用」在账本里天然是同一个身份 ⇒ 不会重计。
 * `tool_use.id` 当补位（provider 不保证 run 内全局唯一，issue #284）；两样都没有的旧记录退化成
 * 位置身份（**只有调用侧会拿它登记**，结果侧无法复原 ⇒ 不会误对）。
 *
 * @param {any} block @param {string} name @param {number} round @param {number} ordinal 本轮内块序号
 * @returns {string[]}
 */
function toolUseIdentityKeys(block, name, round, ordinal) {
  const keys = [];
  const key = block?.erix?.toolCallKey;
  if (typeof key === "string" && key !== "") keys.push(`key:${key}`);
  if (typeof block?.id === "string" && block.id !== "") keys.push(`id:${name}:${block.id}`);
  keys.push(`pos:${name}:${round}:${String(ordinal)}`);
  return keys;
}

/**
 * 一条 `tool_result` 的候选身份键（查找侧，不含位置身份）。补桩不写 `erix.toolCallKey` ⇒
 * 只能拿 `tool_use_id` 去对，这正是「一条调用不得因身份缺失而裂成两条」的那一环。
 *
 * @param {any} block @param {string} name @returns {string[]}
 */
function resultIdentityKeys(block, name) {
  const keys = [];
  const key = block?.erix?.toolCallKey;
  if (typeof key === "string" && key !== "") keys.push(`key:${key}`);
  if (typeof block?.tool_use_id === "string" && block.tool_use_id !== "") {
    keys.push(`id:${name}:${block.tool_use_id}`);
  }
  return keys;
}

/**
 * 这个 `tool_use` 是不是「引数解析不了 ⇒ 从未执行」的那一类（不计入 `calls`）。
 * 判据与写侧同一处：`src/loop/run-snapshot-executor.js:253-259`（判词由
 * `src/messages/tool-arguments.js` 写在 `erix.argumentsParseError` 上，随 `erix` 一起落盘）。
 *
 * @param {any} block @returns {boolean}
 */
function isRejectedArgumentsBlock(block) {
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
 *   · `writeToolNames` / `writeToolPathKeys`：与引擎同一个默认值（`DEFAULT_WRITE_TOOL_NAMES`）。
 *
 * 输出是**内存态形状**（`ctx.*` 那一层），不是快照形状：快照那层的裁剪 / 归一化仍由
 * `src/run-state.js#createDeterministicRunState` 做（两处各管一段，别在这里提前裁一遍）。
 * 例外：`compactionStats` / `roundOutputTokens` 给的是**账本全长**，窗口由接线处或快照写侧决定
 * （`compactionStatsWindow.total` 因此能拿到真全长，而不是「窗口里数出来的条数」）。
 *
 * @param {{
 *   records?: any[],
 *   foldRows?: any[],
 *   writeToolNames?: Set<string>|string[],
 *   writeToolPathKeys?: string[],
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
 *   diagnostics: {
 *     toolUses: number,
 *     rejectedToolUses: number,
 *     toolResults: number,
 *     nonExecutedResults: number,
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
  const diagnostics = {
    toolUses: 0,
    rejectedToolUses: 0,
    toolResults: 0,
    nonExecutedResults: 0,
    foldRoundsFromChannel: /** @type {number|undefined} */ (undefined),
    foldRoundCountDiscrepancy: /** @type {number|undefined} */ (undefined),
  };

  const bump = (/** @type {string} */ name, /** @type {"calls"|"failures"} */ field) => {
    const stat = toolStats.get(name) ?? { calls: 0, failures: 0 };
    stat[field] += 1;
    toolStats.set(name, stat);
  };

  /**
   * 一条调用的登记表：一个身份键 → 同一个记录对象。
   * 一条 `tool_use` 会同时用**它能拿到的所有身份**登记（`erix.toolCallKey` 与 `tool_use.id`），
   * 结果侧也按同一组键去找 ⇒ 两边只要有一个键对得上就是同一次逻辑调用（补桩没有 `toolCallKey`、
   * 旧记录可能没有 `id`，两种缺席都不能把一次调用裂成两条）。
   * @type {Map<string, {name: string, rejected: boolean, executed: boolean, neverExecuted: boolean, fromToolUse: boolean}>}
   */
  const calls = new Map();

  const registerCall = (/** @type {string[]} */ keys, /** @type {string} */ name, /** @type {boolean} */ rejected, /** @type {boolean} */ fromToolUse) => {
    const existing = keys.map((key) => calls.get(key)).find((record) => record !== undefined);
    if (existing !== undefined) {
      // 已登记：只在调用侧信息更完整时补上「引数被拒」与「有 `tool_use` 行」这两个事实。
      if (fromToolUse) {
        existing.fromToolUse = true;
        existing.rejected = existing.rejected || rejected;
      }
      return existing;
    }
    const created = { name, rejected, executed: false, neverExecuted: false, fromToolUse };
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
    // 折叠窗口边界：一次成功折叠 ⇒ 「同入参连击」重新计数（写侧 `orchestrator.js:5293-5295` 就在
    // 轮首、本轮正文之前 ⇒ 这里也必须在处理本轮 `tool_use` **之前**重置）。
    if (record?.folded === true) lastToolCall = resetLastToolCallStreak(lastToolCall);

    let ordinal = 0;
    for (const message of messages) {
      for (const block of blocksFor(message?.content)) {
        if (block?.type === "tool_use") {
          ordinal += 1;
          const name = String(block?.name ?? "");
          diagnostics.toolUses += 1;
          const rejected = isRejectedArgumentsBlock(block);
          if (rejected) diagnostics.rejectedToolUses += 1;
          if (typeof block?.id === "string" && block.id !== "") nameByToolUseId.set(block.id, name);
          // 游标对**每个** `tool_use` 都走一次（含被拒 / 被拦 / 命中复放缓存那几支）：模型看到的是
          // 「我刚调了什么」，与这次调用有没有真执行无关（写侧 `orchestrator.js:6249-6258` 同口径）。
          const advanced = advanceLastToolCall(lastToolCall, summarizeToolCall(block?.name, block?.input));
          if (advanced !== undefined) lastToolCall = advanced;
          registerCall(toolUseIdentityKeys(block, name, round, ordinal), name, rejected, true);
        } else if (block?.type === "tool_result") {
          diagnostics.toolResults += 1;
          const status = block?.erix?.executionStatus;
          // 「真执行过」的唯一判据是 `erix.success` **有键**（工单 261014 T2 之后引擎一律写这一格）：
          // 被拒 / 被拦 / 被打断都**不写**它（「没跑过就没有成败可言」），全仓那两张补桩也不写它
          // （`src/loop/pending-tool-result.js#buildUnpersistedToolResultStub`）。
          const executed = block?.erix?.success === true || block?.erix?.success === false;
          const neverExecuted = !executed && NOT_COUNTED_EXECUTION_STATUSES.has(/** @type {string} */ (status));
          if (neverExecuted) diagnostics.nonExecutedResults += 1;
          const name = nameByToolUseId.get(block?.tool_use_id) ?? String(block?.name ?? "");
          const identities = resultIdentityKeys(block, name);
          // 结果行可能是账本里唯一的证据（它的 `tool_use` 行没落盘）：登记成一条调用，但只有
          // 「真执行过」那条正面证据才让它进 `calls`（补桩不能凭空造一次调用）。
          const call = lookupCall(identities) ?? registerCall(identities, name, false, false);
          if (executed) {
            call.executed = true;
            call.neverExecuted = false;
          } else if (neverExecuted) {
            call.neverExecuted = true;
          }
          const failed = block.erix.success === false;
          if (!failed) continue;
          // 失败计数：同一次调用只算一次（`interrupted` 之后又被复放真跑一遍 ⇒ 两个结果行、
          // 同一个 `toolCallKey`）。名字从调用侧回推（结果块只带 `tool_use_id`）。
          const failureIdentity = identities[0] ?? `id:${name}:${String(block?.tool_use_id ?? "")}`;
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

    // 逐轮输出账：`record.usage` 恒在（零值也是 `{0,0}`），所以「本轮到底见没见过 usage」只能由
    // `record.response.usage` 有没有键来判（写侧 `orchestrator.js:6721` 的同一个存在性判据）。
    if (round > 0 && record?.response?.usage !== undefined) {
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
  // 计数口径与写侧 `run-snapshot-executor.js:291-297` 一致：
  //   · 引数解析不了（`erix.argumentsParseError`）⇒ 从未执行 ⇒ 不计；
  //   · 结果行明写 `rejected` / `intercepted` / `interrupted` 且没有真执行过的结果 ⇒ 不计；
  //   · **没有结果行**计一次（写侧的 `calls += 1` 就发生在执行**之前**，崩溃现场那一发确实被算过）；
  //   · 只有补桩（`is_error` 但没有 `erix.success`）且这一条本来就有 `tool_use` 行 ⇒ 由那条 `tool_use`
  //     自己承担一次计数（补桩不另计一次，否则一次调用会被算成两次）。
  for (const call of new Set(calls.values())) {
    if (call.rejected || call.neverExecuted) continue;
    if (!call.fromToolUse && !call.executed) continue;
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
    diagnostics,
  };
}

/**
 * 把重算值接到续跑上下文上（`restoreResume` 里、`applyRestoredRunState` **之后**调用）。
 *
 * 三条口径：
 *   1. **账本为准**：快照已经写进 `ctx` 的这些格子被整体替换（不是 max、不是合并）。2-d 删掉快照
 *      通道后，这一腿就是唯一来源，所以它必须能独立成立（判据：删掉 `.state.json` 后 resume 一致）。
 *   2. **窗口口径不变**：`compactionStats` / `roundOutputTokens` 落到 `ctx` 时用与今天**同一个**
 *      窗口（`COMPACTION_STATS_STATE_LIMIT = 32`，写侧 `createDeterministicRunState` 就是切这个数），
 *      于是「删快照前后」的续跑行为逐字一致；纯函数给的全长只用于写快照时算 `compactionStatsWindow.total`。
 *   3. 只动本单表格里那几格（外加 `loadedToolNames` 的复用），其余 `ctx.*` 一律不碰——
 *      白板 / todo / 语义态 / 配额是 `run-state-events.js` 的地盘（阶段 2-b）。
 *
 * @param {any} ctx 续跑上下文（`createRunContext` 那一层）
 * @param {ReturnType<typeof deriveRunStateFromLedger>} derived
 * @returns {{ applied: string[] }} 供接线处留痕/断言
 */
export function applyDerivedRunStateToResumeContext(ctx, derived) {
  const applied = [];
  if (!derived || typeof derived !== "object") return { applied };

  // `toolStats`：整体替换（快照里那份是被裁到 128 项的计数表，账本这份是全长、且不含复放重复）。
  if (ctx?.toolStats instanceof Map) {
    ctx.toolStats.clear();
    for (const [name, stat] of derived.toolStats) ctx.toolStats.set(name, { ...stat });
    applied.push("toolStats");
  }
  if (typeof ctx?.toolErrorCount === "number" || ctx?.toolErrorCount === undefined) {
    ctx.toolErrorCount = safeInteger(derived.toolErrorCount, 0);
    applied.push("toolErrorCount");
  }
  if (Array.isArray(ctx?.governorState?.filesWritten)) {
    ctx.governorState.filesWritten = derived.filesWritten.map((file) => ({ ...file }));
    ctx.trimFilesWritten?.();
    applied.push("filesWritten");
  }
  if (derived.lastToolCall !== undefined) {
    ctx.lastToolCall = { ...derived.lastToolCall };
    applied.push("lastToolCall");
  }
  if (Array.isArray(ctx?.compactionStats)) {
    // 与快照写侧同一个窗口（快照落盘时已经切过 `-COMPACTION_STATS_STATE_LIMIT`，读回来的就是那份），
    // 所以这里也切同一个数：删快照前后 `ctx.compactionStats` 的条数必须逐字相同，否则续跑后第一次
    // 保存的 `compactionStatsWindow.total` 就会差两条（那是可观察的行为差异，不是内部细节）。
    const window = derived.compactionStats.slice(-COMPACTION_STATS_STATE_LIMIT);
    ctx.compactionStats.splice(0, ctx.compactionStats.length, ...window);
    applied.push("compactionStats");
  }
  if (ctx && typeof ctx === "object") {
    ctx.roundOutputTokens = derived.roundOutputTokens.slice(-COMPACTION_STATS_STATE_LIMIT);
    applied.push("roundOutputTokens");
  }
  if (ctx && typeof ctx === "object") {
    ctx.foldedRoundCount = safeInteger(derived.foldedRoundCount, 0);
    ctx.navigationRecordCount = safeInteger(derived.navigationRecordCount, 0);
    applied.push("foldedRoundCount", "navigationRecordCount");
  }
  return { applied };
}
