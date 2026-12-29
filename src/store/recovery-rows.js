// @ts-check
// issue #769：run-snapshot 退役后承载恢复事实的 **append-only ledger rows**。
//
// 为什么是「新增一种账本行」而不是「往既有行上加字段」：
//   · `:control:<slot>` 行（`src/loop/orchestrator.js#appendEngineMessagesToTranscript`）**载着
//     `messages`**，而 `restoreResume`（`src/loop/resume-manager.js`）用 `records.flatMap(record.messages)`
//     重建上下文 ⇒ 把正文塞进那种行就是把同一份正文恢复两遍（工单 261021 的「正文翻倍」老问题）；
//   · 曾经的 `.state.json` 快照是 **latest-only 覆盖写**，给不了「按事件重放」的语义，也不是
//     账本——issue #1261（store v2 阶段 2-d）已把它整条删除，恢复事实只剩账本与事件通道。
//   ⇒ 本模块的形状取自仓内**已有**先例 `orchestrator.js#appendEngineFactToTranscript`：一条一个事件、
//     `messages: []`（不载正文）、`dedupKey` 带**唯一事件键**（同事件重放幂等、不同事件换键）。
//
// 语义红线（本模块存在的理由，也是契约里那句话的出处）：
//   **「`tool_use` 没有对应 `tool_result`」推不出「工具没执行」**——工具副作用先于结果行落盘；
//   若结果行写入被拒，`tool-result-unledgered` 行会保留同一份结果内容，避免只剩身份。
//   issue #1273：「执行过没有」的证据即「消息账本的 `tool_result` 行 ∪ 本模块的 `tool-result-unledgered`
//   兜底行」。旧的 `tool-executed` 恢复行恒是这两者的子集（#1272 等价性证明），已删；旧账本残留的
//   `tool-executed` 行读侧一律忽略（不崩不抛，与 #1266 删 `toolOutputs` 同口径）。
//
// 宿主可见面：恢复行**侧车** `<runId>.recovery.jsonl`（路径 = `src/store/file.js#recoveryRowsPath`）里
// 从此多一种 `kind: "recovery"` 的行——它**不进**轮记录账本 `<runId>.jsonl`，`store.load()` 也读不到它
//（issue #769 的裁决：恢复行不是一轮，挤进轮记录通道会让每一处读口都读到它）。它是**新行类型**，
// 契约（`docs/host-consumer-contract.md` / `_cn.md` 的「Ledger recovery rows」一节）写清了形状、
// 写入时机，以及**宿主遇到不认识的 `kind` 该怎么办**——在此之前契约里**没有**「未知 kind 忽略」
// 这句承诺（现查：两份契约里 `unrecognized/未知 kind` 只出现在 provider 槽位 / notes 计数 / JSON 字段三处）。

// run snapshot 退役后，「结果正文没能写进消息账本」这一类恢复事实只通过本模块的恢复行读写
// （`src/loop/resume-manager.js#restoreResume`）；没有快照兜底。载荷表将其账本来源钉在上面那一行，
// 改本模块的形状记得同步改 `scripts/cell-axes-anchors.mjs` 的登记。

import { blocksFor } from "../loop/block-helpers.js";
import {
  PENDING_TOOL_RESULT_TEXT,
  UNPERSISTED_TOOL_RESULT_TEXT,
  NO_EVIDENCE_TOOL_RESULT_TEXT,
} from "../loop/pending-tool-result.js";

/**
 * 引擎自写的三句**结算桩**正文（`src/loop/pending-tool-result.js`）：它们是给悬空 `tool_use` 补上的
 * 「结账户」占位，不是某次调用真跑出来的结果。把结算桩当「这次调用已知完成」会让同批后面的悬空
 * 调用被提升为重放（`src/loop/resume-manager.js` 的 `earlierCallCompleted`）——而桩恰恰只说
 * 「没跑 / 未知 / 跑过但结果没入账」，没有任何一句支持「后面的调用没轮到」。**结算桩不是完成证据。**
 */
const ENGINE_SETTLEMENT_STUB_TEXTS = Object.freeze(new Set([
  PENDING_TOOL_RESULT_TEXT,
  UNPERSISTED_TOOL_RESULT_TEXT,
  NO_EVIDENCE_TOOL_RESULT_TEXT,
]));

/** 这条 `tool_result` 块是不是引擎自写的结算桩（正文逐字等于三句之一）。 */
function isEngineSettlementStub(block) {
  return typeof block?.content === "string" && ENGINE_SETTLEMENT_STUB_TEXTS.has(block.content);
}

/** 行类型判别键（宿主过滤账本行时看的就是它）。与 `kind: "message"`（`src/store/message-rows.js`）并列。 */
export const RECOVERY_ROW_KIND = "recovery";

/** 事件：结果正文尚未写入消息账本，事件键 = `toolUseId`。 */
export const RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED = "tool-result-unledgered";

/** 本模块认识的恢复事件（**不认识的 `recoveryEvent` 一律忽略**：行类型内部的扩展与行类型本身一样是 add-on）。 */
export const RECOVERY_EVENTS = Object.freeze([
  RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED,
]);

/** 引擎命名空间前缀：与 `:control:` / `:fold:` / `:ttl:` 同一命名空间风格（issue #326 先例）。 */
const RECOVERY_KEY_SEGMENT = "recovery";

/**
 * 唯一事件键：同一条 run 里「同一个事件」重放必然得到同一个键，「另一个事件」必然换键。
 * `appendRound` 的幂等判据就是它（`src/store/transcript-dedup.js#recordKey`），
 * 而 payload 指纹**不含**顶层 `round`/`ts`（`PAYLOAD_VOLATILE_FIELDS`）⇒ 崩溃重跑同一事件
 * 是「同 key 同 payload」= 幂等跳过，不产生第二行。
 *
 * @param {string} runId
 * @param {number} round
 * @param {string} event
 * @param {string} discriminator `toolUseId`
 * @returns {string}
 */
export function recoveryEventKey(runId, round, event, discriminator) {
  return `${String(runId)}:engine:round:${String(round)}:${RECOVERY_KEY_SEGMENT}:${String(event)}:${String(discriminator)}`;
}

/**
 * A settled result that could not be written to the message ledger.
 * @param {{ runId: string, round: number, toolUseId: string, toolResult: object, ts?: string }} input
 * @returns {{round:number, roundKey:string, dedupKey:string, kind:string, recoveryEvent:string,
 *   notYetLedgered:true, toolUseId:string, toolResult:object, messages: object[], ts:string}}
 */
export function buildUnledgeredToolResultRecoveryRow({ runId, round, toolUseId, toolResult, ts }) {
  return {
    round: Number(round),
    roundKey: `${String(runId)}:round:${String(round)}`,
    dedupKey: recoveryEventKey(runId, round, RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED, toolUseId),
    kind: RECOVERY_ROW_KIND,
    recoveryEvent: RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED,
    notYetLedgered: true,
    toolUseId,
    toolResult,
    messages: [],
    ts: ts ?? new Date().toISOString(),
  };
}

/**
 * 是不是一条恢复行（只认 `kind`，**不认事件名**：事件名不认识是「以后新增的事件」，由调用侧忽略）。
 * @param {any} row
 * @returns {boolean}
 */
export function isRecoveryRow(row) {
  return row !== null && typeof row === "object" && !Array.isArray(row)
    && row.kind === RECOVERY_ROW_KIND;
}

/**
 * 「执行过没有」的**消息账本**侧真相（issue #1273）：全部消息行里 `tool_result` 块携带的 `tool_use_id`
 * 集合。这是被删的 `tool-executed` 恢复行的**继任来源**——#1272 的等价性证明给出那份身份事实恒是本
 * 集合 ∪ `tool-result-unledgered` 兜底行的子集，于是执行证据只剩这两路。恢复只读这两路，不回落到快照。
 *
 * 形状守卫接 `#769 R5 M5`，与 `readUnledgeredToolResultRecoveryRows` 同口径：不是 `tool_result` 块的
 * 块（正文 / `tool_use` / 别的）**跳过**（那是别的消息，不是这条要认的证据）；但一条 `tool_result` 块
 * 连可用的 `tool_use_id` 都拿不出时**不跳过、不猜**——它是「这次调用执行过了」的正向证据，静默丢掉
 * 又是「唯一证据被当没有」⇒ 抛 `TypeError`，由读侧（`src/loop/resume-manager.js`）包成契约面那个
 * `recovery_rows_unreadable`。抛的是普通 `TypeError`：本模块不造宿主可见错误码，消息里点名哪一行、
 * 哪个字段不合（排障要知道的是字段，不是错码）。
 *
 * @param {any[]} rows `store.load()` / `loadRawRows()` 的输出（消息账本行；恢复行 / 无 `messages` 的行原样跳过）
 * @returns {Set<string>}
 * @throws {TypeError} 某条 `tool_result` 块形状不合（判据见下面的 `toolResultBlockShapeProblem`）
 */
export function readToolResultToolUseIds(rows) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const message of Array.isArray(row?.messages) ? row.messages : []) {
      for (const block of blocksFor(message?.content)) {
        if (block?.type !== "tool_result") continue;
        const problem = toolResultBlockShapeProblem(block);
        if (problem !== null) {
          throw new TypeError(
            `message-ledger tool_result block is malformed on field "${problem}" `
            + `(row=${JSON.stringify(row?.dedupKey ?? row?.roundKey ?? null)}, `
            + `tool_use_id=${JSON.stringify(block.tool_use_id ?? null)}): refusing to read a malformed result as "not executed"`,
          );
        }
        // issue #1273：结算桩（`[erix]` 三句）是 settle 产物、不是执行证据 ⇒ **不**计入完成证据。
        // 否则引擎自己给悬空调用补的桩会在下次续跑被当「已知完成」而把同批后面的调用误判为没轮到。
        if (isEngineSettlementStub(block)) continue;
        ids.add(block.tool_use_id);
      }
    }
  }
  return ids;
}

/**
 * `tool_result` 块的形状判据（`readToolResultToolUseIds` 用它，issue #1273）：缺一个可用的 `tool_use_id`
 * （非字符串或空串）⇒ 返回该字段名，否则 `null`。只认 `tool_use_id`——这块到底是替哪次调用结的账；
 * 与 `readUnledgeredToolResultRecoveryRows` 对兜底行 `tool_use_id` 的判据同口径。
 * @param {any} block
 * @returns {string | null}
 */
function toolResultBlockShapeProblem(block) {
  if (typeof block?.tool_use_id !== "string" || block.tool_use_id === "") return "tool_use_id";
  return null;
}

/**
 * Read result payloads saved as a fallback for failed message-row writes.
 * @param {any[]} records
 * @returns {Array<{round:number, toolUseId:string, toolResult:object}>}
 */
export function readUnledgeredToolResultRecoveryRows(records) {
  /** @type {Array<{round:number, toolUseId:string, toolResult:object}>} */
  const results = [];
  for (const row of Array.isArray(records) ? records : []) {
    if (!isRecoveryRow(row)) continue;
    if (row.recoveryEvent !== RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED) continue;
    let problem = null;
    if (row.notYetLedgered !== true) problem = "notYetLedgered";
    else if (typeof row.toolUseId !== "string" || row.toolUseId === "") problem = "toolUseId";
    else if (!Number.isSafeInteger(row.round)) problem = "round";
    else if (typeof row.dedupKey !== "string" || row.dedupKey === "") problem = "dedupKey";
    else if (row.toolResult?.type !== "tool_result") problem = "toolResult";
    else if (row.toolResult.tool_use_id !== row.toolUseId) problem = "toolResult.tool_use_id";
    if (problem !== null) {
      throw new TypeError(`tool-result-unledgered recovery row is malformed on field "${problem}"`);
    }
    results.push({
      round: row.round,
      toolUseId: row.toolUseId,
      toolResult: row.toolResult,
    });
  }
  return results;
}

