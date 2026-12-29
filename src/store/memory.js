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
 * 轮记录形状（store v2 #1281 口径）：`textPreview` / `l0facts` / `foldedPayload` 已从引擎
 * 停写（均为从账本可重算/冗余的派生副本），但仍作为**可选字段**保留——旧账本行可能带它们，
 * `load()` 需原样读回（读侧兼容）。新写入的记录不再带这三个键。`foldedPayloadMeta` 仍在写。
 *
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
 *   loadRawRows: (runId:string) => Promise<RoundRecord[]>,
 *   appendRecoveryRow: (runId:string, record:object) => Promise<boolean>,
 *   listRecoveryRows: (runId:string) => Promise<object[]>,
 *   clearRecoveryRows: (runId:string) => Promise<boolean>,
 *   appendFold: (runId:string, fold:object) => Promise<object>,
 *   loadFolds: (runId:string) => Promise<object[]>,
 *   appendEvent: (runId:string, event:object) => Promise<boolean>,
 *   loadEvents: (runId:string) => Promise<object[]>,
 *   appendMessage: (runId:string, message:object) => Promise<boolean>,
 *   loadMessages: (runId:string) => Promise<object[]>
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
  // messages 通道（issue #1270，store v2 3-a-1）：与 events 同款每份通道一个容器，幂等与冲突只在
  // 同一份容器内比（file 侧 = `<runId>.messages.jsonl`）。
  const messageRows = /** @type {Map<string, object[]>} */ (new Map());
  /** @type {Record<string, Map<string, object[]>>} */
  const channels = {
    round: transcripts, recovery: recoveryEvents, folds: foldRows, event: eventRows, message: messageRows,
  };
  /**
   * 值快照 = **JSON 往返**（与 file store 落 JSON 盘同值域；见文件头判据一）。
   * `undefined` 进出都是 `undefined`（快照读口的缺键语义）。
   * @param {any} value @returns {any}
   */
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  // issue #1279 P2：`append_seq` 缓存的三容器组合新鲜度戳（同步）。三张表各自的行数拼成戳；
  // 本进程内没有别的写者能改这几份 Map ⇒ 只要自己记的戳对得上就是新鲜 ⇒ 命中免扫。
  const seqStampOf3 = (/** @type {string} */ runId) => (
    `${String(channels.round.get(runId)?.length ?? 0)}|`
    + `${String(channels.message.get(runId)?.length ?? 0)}|`
    + `${String(channels.event.get(runId)?.length ?? 0)}`
  );

  /** @type {import("./transcript-core.js").TranscriptMedium} */
  const medium = {
    copy,

    async appendRow(channel, runId, record, { key, keyOf, conflicts, precheck, allocateSeq }) {
      const container = channels[channel];
      const rows = container.get(runId) ?? [];
      // issue #1270 评审 P2：二级判据（messages 的 `extId` 唯一）。`precheck` 与下面的 key 判定都在
      // 本方法第一个 `await` 之前同步跑完 ⇒ 它们天然同处一个临界区（与 file 侧 `withAppendLock` 同命）。
      // issue #1279 P1：`allocateSeq`（`append_seq` 分配）在本方法里引入一个 `await`——但核心把
      // `appendRound`/`appendEvent`/`appendMessage` 都包进了 `withRoundLock`（本侧无 `inWriteLock`
      // ⇒ 走本地队列按 runId 串行）⇒ 同一 run 的带号写不会在 `await` 处交错，分配与落盘仍同临界区。
      // （不带 `allocateSeq` 的写——如恢复行——不进 `await`，保持全同步原子。）返回非 null 即定案（幂等/冲突）。
      if (precheck !== undefined) {
        const out = precheck(rows);
        if (out !== null && out !== undefined) return out;
      }
      const existing = rows.find((/** @type {any} */ stored) => keyOf(stored) === key);
      if (existing !== undefined) {
        // 命中同 key：同 payload ⇒ 幂等 no-op（不落行、不报冲突）；异 payload ⇒ 把既存正文交回
        // 核心去抛 `TranscriptDedupConflictError`。判据本身在核心与 `transcript-dedup.js`。
        return conflicts(existing) ? { appended: false, existing } : { appended: false };
      }
      // issue #1279 P1：落行前调一次 `allocateSeq`——回调把 `append_seq` stamp 进 `record`，
      // 下一行 `copy(record)` 就把号一并快照进容器 ⇒ 分配与落盘同临界区。
      if (allocateSeq !== undefined) await allocateSeq();
      rows.push(copy(record));
      container.set(runId, rows);
      // issue #1279 P2：真落了带号行 → 回一份三容器写后组合戳（同步）交核心刷缓存。
      if (allocateSeq !== undefined) return { appended: true, seqStamp: seqStampOf3(runId) };
      return { appended: true };
    },

    // issue #1279 P2：三容器组合新鲜度戳（同步）——供核心 `append_seq` 缓存判新鲜。
    appendSeqStamp: seqStampOf3,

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

  };

  return createTranscriptStore(medium);
}
