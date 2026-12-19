import { boundRunState } from "../run-state.js";
import { RECOVERY_EVENT_PARTIAL_TEXT } from "./recovery-rows.js";
import { foldMessageRows } from "./message-rows.js";
import {
  assertSafeRound, dedupConflictError, payloadFingerprint, recordKey,
} from "./transcript-dedup.js";
import { createFoldChannelBookkeeping, foldRecordsFromRoundRecords, mergeFoldRecords, nextFoldSeq, sortFoldsBySeq } from "./folds.js";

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
 *   foldedFacts?:{text:string,title:string,origin:"mechanical"|"semantic"|"host",increment?:{text:string,title:string,origin:"mechanical"|"semantic"|"host",from?:number,to?:number,rounds?:number,bytes:number,truncated?:boolean,bytesBefore?:number},summary?:string,toolCalls?:{name:string,argsSummary:string}[],titleFallback?:boolean,summaryDropped?:boolean,descriptionTruncated?:boolean,legacy?:string,source:string,strategy:string,bytes:number,from?:number,to?:number,rounds?:number,truncated?:boolean,bytesBefore?:number,degradeReason?:string,fingerprint?:string},
 *   l0facts?:object
 * }} RoundRecord
 */

function copyRecord(record) {
  return structuredClone(record);
}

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
 *   loadFolds: (runId:string) => Promise<object[]>
 * }}
 */
export function createMemoryTranscriptStore() {
  const transcripts = new Map();
  // issue #769：恢复行通道（与轮记录 `transcripts` **分开**，语义与 file store 对齐：
  // `load()` / `loadRawRows()` 永远看不到恢复行）。值类型写出来不是装饰：`rows.find((item) => …)` 的
  // `item` 要靠它推断，否则 `--strict` 报 TS7006。
  // issue #827 第 3 刀（工单 261113-08）：**两份容器 = file store 的两份文件**（`.recovery.jsonl` /
  // `.partial.jsonl`）。幂等与冲突判定只在**同一份容器内**比（与 file store 的按文件分缓存同口径）。
  const recoveryEvents = /** @type {Map<string, object[]>} */ (new Map());
  const partialSlots = /** @type {Map<string, object[]>} */ (new Map());
  const runStates = new Map();
  const runStatuses = new Map();
  // ADR-022 §1.3（可选能力）：**折叠通道**（与 `transcripts` / 恢复行**分开**，`load()` 永远看不到它）。
  // 值是按 `seq` 入账的折叠行；每个 run 一份 `seq` 分配器簿记（与 file store 共用 `./folds.js` 的口径）。
  const folds = /** @type {Map<string, object[]>} */ (new Map());
  const foldChannels = /** @type {Map<string, ReturnType<typeof createFoldChannelBookkeeping>>} */ (new Map());
  /** 落盘行的**副本**（`load()` 与 `loadRawRows` 的共同输入；折叠只发生在 `load()` 那一侧）。
   * @param {string} runId @returns {RoundRecord[]} */
  const rawRows = (runId) => (transcripts.get(runId) ?? []).map(copyRecord);

  return {
    /**
     * 幂等/冲突语义（issue #326 事实①）：同 key 同 payload → 不重复写入（与历史一致，返回
     * undefined）；同 key 异 payload → 抛 `TranscriptDedupConflictError`，既不覆盖也不静默丢弃。
     * 判据与 file store 共用 `src/store/transcript-dedup.js`，两侧不得各抄一套。
     */
    async appendRound(runId, record) {
      // issue #811：轮号不可用的行**进不来**（`TypeError` ⇒ 宿主映射 4xx）。读侧照旧宽容。
      assertSafeRound("appendRound", { runId, record });
      const records = transcripts.get(runId) ?? [];
      const key = recordKey(runId, record);
      const existing = records.find((item) => recordKey(runId, item) === key);
      if (existing !== undefined) {
        const incomingFingerprint = payloadFingerprint(record);
        const existingFingerprint = payloadFingerprint(existing);
        if (existingFingerprint !== incomingFingerprint) {
          throw dedupConflictError({
            runId,
            key,
            existing,
            incoming: record,
            existingFingerprint,
            incomingFingerprint,
          });
        }
        return;
      }
      records.push(copyRecord(record));
      transcripts.set(runId, records);
    },

    /**
     * issue #769（可选能力）：追加一条恢复行（`kind: "recovery"`）到恢复行通道。
     * 幂等与 `appendRound` 同口径（同键同 payload ⇒ 跳过并返回 `false`；同键异 payload ⇒ 抛冲突）。
     * issue #827 第 1 刀：`recoveryEvent === "partial-text"` 是**槽**——同 round 同事件只保留一条
     * （新行替旧行，与 file store 的原子整写同语义）；第 2 刀起该分支连带**跨轮自剪枝**：旧轮的
     * partial 行在新轮的行到场时一并丢掉（读侧只认崩溃轮）。其余事件（`tool-executed`）照旧只追加、
     * 永不替换、一行不丢。
     * issue #827 第 3 刀（工单 261113-08）：**两份容器分流**（事件 / 槽）= file store 的两份文件。
     * 幂等与冲突只在**同一份容器内**比（与 file store 的按文件分缓存同口径）；两份实现不得分叉。
     * @param {string} runId @param {object} record @returns {Promise<boolean>}
     */
    async appendRecoveryRow(runId, record) {
      // issue #811：恢复行的事件键含轮号 ⇒ 轮号不可用就当场拒（与 `appendRound` 同一份判据）。
      assertSafeRound("appendRecoveryRow", { runId, record });
      // 分流：槽进 `partialSlots`（= `.partial.jsonl`），其余进 `recoveryEvents`（= `.recovery.jsonl`）。
      // 容器与分流条件**一次算定**：两处分开算就会漏配（本刀要钉的 bug）。
      const isPartialSlot = record !== null
        && record !== undefined
        && /** @type {{ recoveryEvent?: unknown }} */ (record).recoveryEvent
          === RECOVERY_EVENT_PARTIAL_TEXT;
      const rows = (isPartialSlot ? partialSlots : recoveryEvents).get(runId) ?? [];
      const key = recordKey(runId, record);
      const existing = rows.find((item) => recordKey(runId, item) === key);
      if (existing !== undefined) {
        const incomingFingerprint = payloadFingerprint(record);
        const existingFingerprint = payloadFingerprint(existing);
        if (existingFingerprint !== incomingFingerprint) {
          throw dedupConflictError({
            runId,
            key,
            existing,
            incoming: record,
            existingFingerprint,
            incomingFingerprint,
          });
        }
        return false;
      }
      // 只读一个字段，不做形状收窄（`--strict` 下 `record` / `item` 是 `object`，直接点字段就是 TS2339）。
      if (isPartialSlot) {
        // 槽替换 + 跨轮自剪枝：丢掉**全部** `partial-text` 旧行（同 round 同事件的那一条，以及
        // 旧轮的死行），新行落在尾部（与 file store 的整写同位置）。`tool-executed` 一行不丢：
        // 工具真跑过、结果可能没入账，那行必须活到 run 结束（只由 `clearRecoveryRows` 在 run
        // 起跑时清）。理由与 file store 的 `replacePartialTextSlot` 逐字同口径，两份不得分叉。
        // 守卫 ①（与 file store 的 `mergePartialTextSlot` 同语义，两份不得分叉）：旧轮的重放不许挤掉
        // 更新的槽——读侧只认「文件里最后一个 partial 轮的轮号」，被旧行挤掉就等于把崩溃轮弄丢了。
        let newestPartialRound = -Infinity;
        for (const item of rows) {
          const prior = /** @type {{ round?: unknown }} */ (item);
          if (prior === null || prior === undefined) continue;
          if (typeof prior.round === "number" && prior.round > newestPartialRound) {
            newestPartialRound = prior.round;
          }
        }
        const incomingRound = /** @type {{ round?: unknown }} */ (record).round;
        if (typeof incomingRound === "number" && incomingRound < newestPartialRound) return false;
        // 分流后容器里只留新行那一条（= file store 对 `.partial.jsonl` 的整写：恒 0 或 1 行）。
        // `tool-executed` 一行不丢：它们在另一份容器里，本分支碰不到（分流前靠 `kept` 滤保留，
        // 分流后天然不丢）。守卫 ②（并发盖写）是文件层的事，内存 store 没有那个面。
        partialSlots.set(runId, [copyRecord(record)]);
        return true;
      }
      rows.push(copyRecord(record));
      recoveryEvents.set(runId, rows);
      return true;
    },

    /**
     * issue #769（可选能力）：读回恢复行通道的全部行（落盘顺序）。没写过 ⇒ `[]`。
     * issue #827 第 3 刀：顺序与 file store 同为**先事件行、后槽行**（契约：读侧不依赖但宿主会看）。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async listRecoveryRows(runId) {
      return [
        ...(recoveryEvents.get(runId) ?? []),
        ...(partialSlots.get(runId) ?? []),
      ].map(copyRecord);
    },

    /**
     * issue #769 R3（C1，并为阻断 A 提供代际边界；可选能力）：清掉该 runId 的恢复行容器。
     * 与 file store 的「删 `<runId>.recovery.jsonl`」同语义：只动恢复行通道，`transcripts`（轮记录
     * 账本）一条不少。引擎在 `resume !== true` 的 fresh start 调它（`src/loop/orchestrator.js`），
     * 因为事件键里没有 run 代际 ⇒ 「这个容器/文件」就是代际边界。
     * 幂等：本来没写过 ⇒ `false`，不抛；清掉了东西 ⇒ `true`。
     *
     * issue #827 第 3 刀：**两份容器都清**，任一份真清了才是 `true`；两份都没写过 ⇒ `false`，不抛。
     * @param {string} runId @returns {Promise<boolean>}
     */
    async clearRecoveryRows(runId) {
      const removedEvents = recoveryEvents.delete(runId);
      const removedSlot = partialSlots.delete(runId);
      return removedEvents || removedSlot;
    },

    async load(runId) {
      // 工单 261021：与 file store 同一个折叠层（两侧不得各抄一套），宿主看到的 `load()` 形状不变。
      return foldMessageRows(rawRows(runId));
    },

    /**
     * issue #714：可选**原始行读口**（anchor probe）——`load()` 的**未折叠输入**（同一批行、同一顺序，
     * 不过 `foldMessageRows`）。内置两个 store 都提供；宿主最小实现可以不给（缺它就退回修前口径）。
     * @param {string} runId @returns {Promise<RoundRecord[]>}
     */
    async loadRawRows(runId) {
      return rawRows(runId);
    },

    async markRunState(runId, state) {
      runStatuses.set(runId, state);
    },

    async saveRunState(runId, snapshot) {
      const persisted = boundRunState({
        ...(runStates.get(runId) ?? {}),
        ...copyRecord(snapshot),
        runId,
        ts: new Date().toISOString(),
      });
      delete persisted.state;
      runStates.set(runId, persisted);
    },

    async loadRunState(runId) {
      const state = runStates.get(runId);
      return state === undefined ? undefined : copyRecord(state);
    },

    async loadRunStateStatus(runId) {
      if (runStatuses.has(runId)) return runStatuses.get(runId);
      return runStates.get(runId)?.state;
    },

    /**
     * ADR-022 §1.3（可选能力）：把一次折叠写进**折叠通道**——一次折叠一行，形状与 `buildFoldedFacts`
     * 的返回逐键对齐，再由本 store 赋 `seq`。
     *
     * 幂等（ADR §1.3 末段，**不用** `ON CONFLICT DO NOTHING` 那种把冲突吞掉的写法）：同 `foldId`
     * 重投 ⇒ 返回**已存的那一条**（同一个 `seq`），**不新增行**。新折叠的 `seq` 接在 run 内最大值之后
     * （严格递增、不断档），口径由 `./folds.js` 与 file store **共用同一份实现**。
     * @param {string} runId @param {object} fold 折叠记录（`buildFoldedFacts` 的返回，不含 `seq`）
     * @returns {Promise<object>} 落账的那一条（带 `seq`）的副本
     */
    async appendFold(runId, fold) {
      /** @type {ReturnType<typeof createFoldChannelBookkeeping>} */
      let channel = foldChannels.get(runId);
      if (channel === undefined) {
        channel = createFoldChannelBookkeeping();
        foldChannels.set(runId, channel);
      }
      const rows = folds.get(runId) ?? [];
      // ②（合并播种）：与 file store 同口径——分配器从「通道 ∪ 轮记录 `foldedFacts`」播种
      // （`mergeFoldRecords`）。只播通道 ⇒ 拿不到通道 / 通道不完整时，新折叠会从头编号、与轮
      // 记录里已存在的 `seq` 撞车。
      const roundFacts = foldRecordsFromRoundRecords(transcripts.get(runId) ?? []);
      const merged = mergeFoldRecords({ channelRows: rows, roundFacts });
      channel.seedFromRows(merged);
      const copy = copyRecord(fold);
      const foldId = /** @type {{ foldId?: unknown }} */ (copy ?? {}).foldId;
      // 幂等：同 foldId 已在**通道**入账 ⇒ 拿回已存的那一条（同一 seq），不新增行。
      if (typeof foldId === "string" && foldId !== "") {
        const existing = rows.find((row) => (/** @type {{ foldId?: unknown }} */ (row).foldId) === foldId);
        if (existing !== undefined) return copyRecord(existing);
      }
      const record = { ...copy, seq: nextFoldSeq(channel.allocator, merged, copy) };
      rows.push(copyRecord(record));
      folds.set(runId, rows);
      return copyRecord(record);
    },

    /**
     * ADR-022 §1.3（可选能力）：读回该 run 的折叠通道，按 `seq` **升序**返回（副本）。
     * 排序口径与 file store 共用 `./folds.js` ⇒ 两侧对同一操作序列产出逐字节相同的序列化结果。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadFolds(runId) {
      return sortFoldsBySeq((folds.get(runId) ?? []).map(copyRecord));
    },
  };
}
