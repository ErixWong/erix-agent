// @ts-check
//
// TranscriptStore 的**内存**介质（issue #1251 / D10 之后）：只实现介质原语，语义（键派生、指纹
// 与冲突、写侧守卫、读侧折叠、恢复行编排、折叠通道 seq、run-state 合并）全部住在
// `./transcript-core.js`——两个内置 store 从此共用那一份，不可能再各抄一套再各漂。
//
// 值快照（`copy`）此前是 `structuredClone`，现改 **JSON 往返**（store-audit P1-3 / D10 判据一）：
// 端口语义是 JSON 值相等（issue #183 裁决 6 的同一条纪律，`transcript-dedup` 的指纹也照
// `JSON.stringify` 的取舍算），`structuredClone` 却会留住 `undefined` 成员与 `Date` 对象 ⇒
// 同一序列 memory 读出 2 条正文、file 读出 1 条（载体里多出的 `meta: undefined` 把折叠守卫的
// 深比较打穿，消息行没被判成重复副本）。对齐后两侧逐字节同读。行为变化（不再保留 `undefined`、
// `Date` 等）已写 CHANGELOG。

import { createTranscriptStore } from "./transcript-core.js";

/**
 * @typedef {{
 *   round:number,
 *   messages: import("../messages/canonical.js").CanonicalMessage[],
 *   folded?:boolean,
 *   ts?:string,
 *   foldedPayload?:any,
 *   dedupKey?:string,
 *   roundKey?:string,
 *   navigationRecord?:object,
 *   foldedRoundRange?:{from:number,to:number},
 *   foldedPayloadMeta?:{count:number,bytes:number,droppedMessages?:number,droppedBytes?:number,capBytes?:number,dedupedMessages?:number},
 *   response?:{content:object[], stopReason?:string, usage?:object},
 *   textPreview?:string,
 *   toolUses?:number,
 *   summary?:{action:string,note:string}|"missing",
 *   foldedFacts?:{text:string,title?:string,origin:"mechanical"|"semantic"|"host",increment?:{text:string,origin:"mechanical"|"semantic"|"host",from?:number,to?:number,rounds?:number,bytes:number,truncated?:boolean,bytesBefore?:number},summary?:string,toolCalls?:{name:string,argsSummary:string}[],summaryDropped?:boolean,descriptionTruncated?:boolean,source:string,strategy:string,bytes:number,from?:number,to?:number,rounds?:number,truncated?:boolean,bytesBefore?:number,degradeReason?:string,fingerprint?:string},
 *   l0facts?:object
 * }} RoundRecord
 */

/**
 * Create an in-process transcript store backed by a Map.
 *
 * @returns {{
 *   appendRound: (runId:string, record:RoundRecord) => Promise<void>,
 *   load: (runId:string) => Promise<RoundRecord[]>,
 *   markRunState: (runId:string, state:string) => Promise<void>,
 *   saveRunState: (runId:string, snapshot:object) => Promise<void>,
 *   loadRunState: (runId:string) => Promise<object|undefined>,
 *   loadRunStateStatus: (runId:string) => Promise<string|undefined>,
 *   loadRawRows: (runId:string) => Promise<RoundRecord[]>,
 *   appendRecoveryRow: (runId:string, record:object) => Promise<boolean>,
 *   listRecoveryRows: (runId:string) => Promise<object[]>,
 *   clearRecoveryRows: (runId:string) => Promise<boolean>,
 *   appendFold: (runId:string, fold:object) => Promise<object>,
 *   loadFolds: (runId:string) => Promise<object[]>,
 *   appendEvent: (runId:string, event:object) => Promise<boolean>,
 *   loadEvents: (runId:string) => Promise<object[]>
 * }}
 */
export function createMemoryTranscriptStore() {
  // issue #827 第 3 刀（工单 261113-08）留下的口径：**每份通道一个容器** = file store 的每份通道
  // 一个文件。幂等与冲突判定只在**同一份容器内**比（与 file store 的按文件分缓存同口径）。
  // 轮记录账本、恢复行通道（issue #769：`load()` 永远看不到恢复行）、折叠通道（ADR-022 §1.3：
  // `load()` 也永远看不到它）、事件通道（issue #1255，store v2 2-a：`load()` 同样看不到事件行，
  // 幂等键是行自带的 `eventKey`）各一份 Map。
  const transcripts = /** @type {Map<string, object[]>} */ (new Map());
  const recoveryEvents = /** @type {Map<string, object[]>} */ (new Map());
  const foldRows = /** @type {Map<string, object[]>} */ (new Map());
  const eventRows = /** @type {Map<string, object[]>} */ (new Map());
  /** @type {Record<string, Map<string, object[]>>} */
  const channels = { round: transcripts, recovery: recoveryEvents, folds: foldRows, event: eventRows };
  // run-state 两个 latest-only 单槽（快照 / 终态标记），与 file store 的 `.state.json` /
  // `.status.json` 两份文件同结构。
  const runStates = /** @type {Map<string, object>} */ (new Map());
  const runStatuses = /** @type {Map<string, object>} */ (new Map());

  /**
   * 值快照 = **JSON 往返**（与 file store 落 JSON 盘同值域；见文件头判据一）。
   * `undefined` 进出都是 `undefined`（快照读口的缺键语义）。
   * @param {any} value @returns {any}
   */
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  /** @type {import("./transcript-core.js").TranscriptMedium} */
  const medium = {
    copy,

    appendRow(channel, runId, record, { key, keyOf, conflicts }) {
      const container = channels[channel];
      const rows = container.get(runId) ?? [];
      const existing = rows.find((/** @type {any} */ stored) => keyOf(stored) === key);
      if (existing !== undefined) {
        // 命中同 key：同 payload ⇒ 幂等 no-op（不落行、不报冲突）；异 payload ⇒ 把既存正文交回
        // 核心去抛 `TranscriptDedupConflictError`。判据本身在核心与 `transcript-dedup.js`。
        return conflicts(existing) ? { appended: false, existing } : { appended: false };
      }
      rows.push(copy(record));
      container.set(runId, rows);
      return { appended: true };
    },

    scanRows(channel, runId) {
      // 返回的行归调用方所有：Map 里那份内部引用必须快照出去（file 侧天然是新解析的对象）。
      return (channels[channel].get(runId) ?? []).map(copy);
    },

    appendRaw(channel, runId, record) {
      const container = channels[channel];
      const rows = container.get(runId) ?? [];
      rows.push(copy(record));
      container.set(runId, rows);
    },

    // 「清」与「追加」不得交叉这件事在这侧不存在（同一次事件循环里两个 Map 操作不交错），
    // 折叠通道也因此不需要修尾——不提供 `inWriteLock` / `repairTail`，核心直接执行。
    clearChannel(channel, runId) {
      return channels[channel].delete(runId);
    },

    writeSlot(slot, runId, value) {
      (slot === "status" ? runStatuses : runStates).set(runId, copy(value));
    },

    readSlot(slot, runId) {
      const persisted = (slot === "status" ? runStatuses : runStates).get(runId);
      // 内存介质没有「坏档」：写进去的 JSON 值读得出来，读失败只有「从没写过」。
      return persisted === undefined ? undefined : { value: copy(persisted) };
    },
  };

  return createTranscriptStore(medium);
}
