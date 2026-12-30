// @ts-check
//
// TranscriptStore 的**语义核心**（issue #1251，store v2 阶段 1-c / D10）：两个内置 store
// （`./file.js` / `./memory.js`）与宿主自研 store 共用的那**一份**编排。
//
// 为什么这一刀才抽：此前每一刀都只把**单条判据**搬进共享模块（#326 的指纹与轮号守卫 →
// `transcript-dedup.js`，#401 的折叠 → `message-rows.js`，ADR-022 的 seq 口径 → `folds.js`），
// 「怎么把判据串成一次读写」始终在两个 store 里各写一遍。D10 记的就是那份重复的账，且它已付过
// 两次利息：`appendRound` 的编排两侧各抄一份，memory 用 `structuredClone` 快照、file 落 JSON 盘 ⇒
// 同一序列 memory 读出 2 条正文、file 读出 1 条（`store-audit.md:332` 判据一——现已对齐：两侧
// 快照同走 JSON 往返，见两个 store 的 `copy` 原语与契约里新加的那格）。notes 侧的同款分叉
// （`revoke` 不刷 scope 时钟）修在 `./notes-memory.js`，判据二钉在 notes 契约套件。
//
// **导出面逐字不变**是这一刀的硬约束（P2-1「纯内部，导出不变」）：`createFileTranscriptStore` /
// `createMemoryTranscriptStore` 的签名与返回值、`src/index.js` 的导出，以及 `safeRunId` /
// `transcriptPath` / `recoveryRowsPath` / `foldsPath` / `readTranscriptTailLines` /
// `FoldSeedUnavailableError`（那些路径函数仍是公开面：宿主登记子 run 路径要用，见 `bin/delegation.js`
// 与 `src/tools/delegation/tail.js`）都留在原处——`file.js` 只是不再**实现**这些语义。
//
// ── 介质原语表（`createTranscriptStore(medium)` 需要的面）────────────────────────────
// 两边的共性只到「一条 append-only 序列 + 按 key 找回既有的那一行」与「一个可整份替换的单槽」为止。
// 再往上就是语义（在下面这些方法里），再往下就两边不同（file 要修尾/戳/key 缓存/追加锁，memory 只要
// 一份 Map 副本），所以原语表停在：
//   · `appendRow(channel, runId, record, { key, keyOf, conflicts, precheck? })` → `{appended, existing?, conflictKey?}`：
//     **一次调用给齐**「这次到底落没落新行」与「冲突时既存那一行的正文」。必须同一次给：冲突判定要
//     落在写者的临界区里（file 侧原本就是「修尾 → 判 key → 取既存正文 → 比对 → 落行」在追加锁内，
//     拆成两次调用就会在两次之间插进另一个写者）。`keyOf(stored)` 是核心的键派生、`conflicts(stored)`
//     是核心的指纹比对——介质**不许**自己判「算不算同一份」。`precheck?(rows)` 是可选的**二级判据**
//     （messages 的 `extId` 唯一），同样必须在介质锁内拿既存行跑（与 `conflicts` 同命）：返回 `null` ⇒
//     无二级命中、走正常 key 流程；返回 `{appended:false}` ⇒ 幂等跳过；返回 `{appended:false,existing,conflictKey}`
//     ⇒ 交回核心按 `conflictKey` 抛冲突。介质对无 `precheck` 的调用（轮/事件/恢复行）行为逐字不变。
//   · `scanRows(channel, runId, keyOf)`：只读逐行读口；**返回的行归调用方所有**（memory 侧必须出
//     副本，file 侧天然是新解析的对象）。「什么算一行记录」是介质事实（file 丢非对象行与尾部残段）。
//   · `appendRaw(channel, runId, record)` / `repairTail(channel, runId)` / `inWriteLock(runId, fn)`：
//     折叠通道的写序列（读已存行 → 播种 seq → 按 foldId 挡重 → 分配 → 落行）整条要跑在介质的
//     临界区里（file 侧还要先修尾，否则崩溃残行会被粘成中间行的残骸），而 seq 分配与幂等判据是
//     **语义** ⇒ 由核心的 `appendFold` 编排，介质只提供锁、修尾、读、裸追加。
//   · `clearChannel(channel, runId)` → boolean：清掉一个通道的落点（只有 `clearRecoveryRows` 用
//     得到 ⇒ 可选，核心兜成 `false`）。
//   · `copy(value)`：值快照（JSON 往返口径）。写侧入账、`appendFold` 的入参与出口都过它。
// `runId` 的落盘命名（`safeRunId` 与哈希名迁移）是 file 侧的介质事实，不在原语表里；memory 的
// runId 就是 Map 的键。

import { annotateMessageRowOrigins, foldMessageRows, mergeMessageChannelRows } from "./message-rows.js";
import {
  assertEventKey, assertMessageRow, assertSafeRound, dedupConflictError, payloadFingerprint, recordKey,
} from "./transcript-dedup.js";
import {
  createFoldChannelBookkeeping, foldRecordsFromRoundRecords, mergeFoldRecords,
  nextFoldSeq, projectFoldFactsOntoRoundRecords, seedFoldAllocator, sortFoldsBySeq,
} from "./folds.js";
// issue #1277（阶段 3-b，方案 C）：`load()` 尾部投影未物化待办（宿主/显示视图）。
import { collectMaterializedExtIds, isInputPendingEvent, projectPendingInputs } from "./input-pending.js";
// issue #1279（store v2 阶段 3-c）：`append_seq` 跨表全局序——三张表共用一个单调序号，写侧分配、
// 读侧排序（纯函数口径在 `./append-seq.js`）。
import { hideAppendSeq, nextAppendSeq, sortByAppendSeq } from "./append-seq.js";

/** 核心知道的 append-only 通道名。`round` = 轮记录账本，`recovery` = 恢复行通道，`folds` = 折叠通道，
 * `event` = 事件通道（issue #1255，store v2 阶段 2-a：事实行的幂等另开一条只追加序列，键是行自带的
 * `eventKey`，形状见 `docs/design/2026-12-27-store-v2-shape.md` §2.3）。 */
export const TRANSCRIPT_CHANNELS = Object.freeze(["round", "recovery", "folds", "event", "message"]);


/**
 * 播种读不动轮记录（PR #971 终验）：`appendFold` 宁可失败也不许发出**可能已被占用**的 `seq`。
 * 调用方（orchestrator）按**可检测的降级**处理：折叠事实仍写轮记录，通道这次不落，并留痕。
 *
 * 实现自 issue #1251 起住在 core（此前住 `file.js`——它跟的是「播种」这条语义，不是文件）；
 * `./file.js` 仍重导出同名符号 ⇒ 宿主的 `import` 与 `instanceof` 面不变。
 */
export class FoldSeedUnavailableError extends Error {
  /**
   * @param {string} runId
   * @param {unknown} cause
   */
  constructor(runId, cause) {
    super(`appendFold(${String(runId)}): 读不动轮记录的 foldedFacts，无法安全分配 folds.seq（fail-closed）`);
    this.name = "FoldSeedUnavailableError";
    this.code = "FOLD_SEED_UNAVAILABLE";
    this.cause = cause;
  }
}

/**
 * 写侧守卫 + 幂等/冲突判定（此前是 memory 的「查一遍 Map 再 push」与 file 的「查一遍 key 缓存、
 * 命中再扫文件取正文」两份写法；落行本身在介质的 `appendRow` 里）。
 *
 * 守卫必须在**落盘之前**：一次被拒的写不留目录、不留文件、不进锁队列（issue #811）。
 * 冲突比对用**介质给回的既存正文**——file 侧那就是盘上那份（比对永远拿真实持久化结果做，不拿
 * 进程内缓存副本：缓存顶多把「有没有命中」判错，不会把 payload 内容判错）。
 *
 * @param {object} medium
 * @param {string} channel @param {string} entry 入口名（错误消息点名它：`appendRound`/`appendRecoveryRow`/`appendEvent`）
 * @param {string} runId @param {any} record
 * @param {{ requireRound?: boolean, precheck?: ((rows:any[]) => { appended: boolean, existing?: any, conflictKey?: string } | null), appendSeq?: { next: () => Promise<number>, commit: (appended:boolean, seqStamp?:any) => void } }} [guards] `requireRound`（缺省 `true`）：轮号守卫是否必查。
 *   events 通道的 `round` 是**可选列**（§2.3：`round | int?`）⇒ 传 `false`，由入口自己保证
 *   「在场则必是安全整数」（`appendEvent` 里直调 `assertSafeRound`，消息同口径）。
 *   `precheck`（issue #1270 评审 P2）：messages 的 `extId` 二级判据，递给介质的 `appendRow`，
 *   在介质锁内拿既存行跑（返回 `null` ⇒ 无二级命中、走正常 key 流程）。
 *   `appendSeq`（issue #1279 评审 P1）：`append_seq` 分配句柄 `{ next }`；核心把 `next()` 包成
 *   `probe.allocateSeq` 递给 `appendRow`，由介质在**自己的写锁内、真正落行前**调一次 ⇒ 分配与落盘同临界区。
 * @returns {Promise<boolean>} 真的落了一行才是 `true`
 */
async function appendGuarded(medium, channel, entry, runId, record, { requireRound = true, precheck = undefined, appendSeq = undefined } = {}) {
  if (requireRound) assertSafeRound(entry, { runId, record });
  // 评审 P2：**先固定写入快照**，再从同一份快照算 key / 指纹，并把快照交给介质落盘。
  // 修前：key 与指纹先算、`record` 原样传给介质（文件介质在锁内才 `JSON.stringify(record)`）——
  // 调用方在 `await` 之间改了 record 的 key，就会「盘上按新 key、缓存登记旧 key」。
  const snapshot = medium.copy(record);
  // issue #1279 P1：`append_seq` **不在这里**盖章——改由介质的写锁在真正落行前回调 `appendSeq.next()`
  // 现场分配并 stamp 到 `snapshot`（同键重放走进 miss 分支之外、不触发回调 ⇒ 既存行原号不动）。
  // 它已从 payload 摘要豁免、也不是 `recordKey` 的组成部分 ⇒ 晚一步 stamp 不影响 key / 指纹。
  // events 通道的键/豁免语义按通道限定（评审 P2）：`eventKey` 优先、`eventKey`/`invocationId`
  // 不进 payload 摘要，都**只**对 `channel === "event"` 生效。
  // messages 通道（issue #1270）同档：幂等键 = `(round, seq)`，`seq` 不进 payload 摘要，都**只**对
  // `channel === "message"` 生效（两个开关不会同时为真：通道名互斥）。
  const eventChannel = channel === "event";
  const messageChannel = channel === "message";
  const key = recordKey(runId, snapshot, { eventChannel, messageChannel });
  const incomingFingerprint = payloadFingerprint(snapshot, { eventChannel, messageChannel });
  const { appended = false, existing, conflictKey, seqStamp } = await medium.appendRow(channel, runId, snapshot, {
    key,
    keyOf: (/** @type {any} */ stored) => recordKey(runId, stored, { eventChannel, messageChannel }),
    conflicts: (/** @type {any} */ stored) => (
      payloadFingerprint(stored, { eventChannel, messageChannel }) !== incomingFingerprint
    ),
    // issue #1270 评审 P2：messages 通道的 `extId` 唯一是**第二条**幂等判据，必须与 `(round,seq)`
    // 那一条同跑在介质的临界区里（否则 file 侧 scan 与 append 分属两个 await ⇒ 并发同 extId 会落两条）。
    // `precheck(rows)` 在介质锁内拿既存行跑：返回 null ⇒ 无二级命中、走正常 key 流程；返回
    // `{appended:false}` ⇒ 幂等跳过；返回 `{appended:false,existing,conflictKey}` ⇒ 交回核心抛冲突。
    ...(precheck === undefined ? {} : { precheck }),
    // issue #1279 P1：`append_seq` 分配回调递进介质——在介质写锁内、真正落行前调一次：`next()`
    // 算出下一个号并 stamp 到同一份 `snapshot`，介质随即序列化落盘 ⇒ 分配与落盘同临界区。
    ...(appendSeq === undefined ? {} : {
      allocateSeq: async () => {
        snapshot["append_seq"] = await appendSeq.next();
      },
    }),
  });
  if (appended !== true && existing !== undefined && existing !== null) {
    throw dedupConflictError({
      runId,
      // 二级判据（`extId`）抛的冲突要点名 `ext:<extId>`；一级 `(round,seq)` 冲突仍用 `key`。
      key: conflictKey ?? key,
      existing,
      incoming: snapshot,
      existingFingerprint: payloadFingerprint(existing, { eventChannel, messageChannel }),
      incomingFingerprint,
      eventChannel,
      messageChannel,
    });
  }
  // issue #1279 P1/P2：真落了一行才刷缓存——用介质在**锁内算出的写后组合戳** `seqStamp`（权威）；
  // 介质没回戳时退回现算。同键重放（`appended !== true`）不进这里 ⇒ 既存行原号不动。
  if (appended === true && appendSeq !== undefined) appendSeq.commit(true, seqStamp);
  return appended === true;
}


/**
 * 介质原语表 —— `createTranscriptStore(medium)` 的唯一入参。`src/store/file.js` 与
 * `src/store/memory.js` 各实现一份（`@type {TranscriptMedium}` 引用本 typedef）。
 *
 * @typedef {{
 *   appendRow: (channel:string, runId:string, record:any,
 *     probe:{key:string, keyOf:(stored:any)=>string, conflicts:(stored:any)=>boolean,
 *       precheck?:((rows:any[])=>{appended:boolean, existing?:any, conflictKey?:string}|null),
 *       allocateSeq?:() => any}) => any,
 *   scanRows: (channel:string, runId:string, keyOf:(stored:any)=>string) => any,
 *   copy: (value:any) => any,
 *   appendRaw?: (channel:string, runId:string, record:any) => any,
 *   repairTail?: (channel:string, runId:string) => any,
 *   inWriteLock?: (runId:string, operation:() => any) => any,
 *   clearChannel?: (channel:string, runId:string) => any,
 *   appendSeqStamp?: (runId:string) => any,
 * }} TranscriptMedium
 */

/**
 * 把一张介质原语表组装成一个 TranscriptStore。
 *
 * 返回值即契约面（`test/contract/transcript-store.js`）：`appendRound` / `load` 是必需面，
 * run-state、`loadRawRows`、恢复行与折叠通道是可选能力——**核心不检查能力**，能力探测在
 * `src/assembly-validators.js` 与契约套件里（宿主最小实现只给 `appendRow` + `scanRows` + `copy`
 * 也照样组装出必需面，见 `test/store/minimal-store-contract.test.js` 同款口径）。
 *
 * @param {TranscriptMedium} medium
 * @returns {object} TranscriptStore
 */
export function createTranscriptStore(medium) {
  if (medium === null || typeof medium !== "object") {
    throw new TypeError("createTranscriptStore(medium) 需要一张介质原语表");
  }
  // 介质没给 `inWriteLock`（内存介质 / 宿主自研介质）时的兜底：按 run 串行化折叠写。
  // 没有它，「读通道 → 播种 → 按 foldId 挡重 → 落行」的 `await` 之间会被并发重投插进来 ⇒ 两个
  // 同 foldId 的调用都读到空通道、各写一行，幂等失效（评审 P2）。串行化只护这一段（appendFold），
  // 其余写方法在内存介质里是同步 Map 操作、本来就不会交错。
  /** @type {Map<string, Promise<unknown>>} */
  const localWriteTails = new Map();
  /** @type {(runId: string, operation: () => Promise<any>) => Promise<any>} */
  const localWriteLock = (runId, operation) => {
    const prior = localWriteTails.get(runId) ?? Promise.resolve();
    const run = prior.then(operation, operation);
    const tail = run.then(() => undefined, () => undefined);
    localWriteTails.set(runId, tail);
    tail.then(() => {
      if (localWriteTails.get(runId) === tail) localWriteTails.delete(runId);
    });
    return run;
  };
  /** 折叠写的临界区：介质有 `inWriteLock`（文件）就用它的文件锁；没有（内存 / 宿主自研）用本地队列。 */
  const withFoldLock = (/** @type {string} */ runId, /** @type {() => Promise<any>} */ operation) => (
    typeof medium.inWriteLock === "function"
      ? medium.inWriteLock(runId, operation)
      : localWriteLock(runId, operation)
  );
  /** 轮记录 / 恢复行写的临界区（评审 P2）：介质**没有** `inWriteLock` 时走同一把本地锁，于是
   *  `appendRound` 与 `appendFold` 不会交错（否则 `appendFold` 的 `await` 期间并发 `appendRound`
   *  写进更高 `foldedFacts.seq` 的轮记录 ⇒ 折叠按旧扫描结果分到重复 seq）。
   *  介质**有** `inWriteLock` 时**不**再包一层：文件介质的 `appendRow` 内部已持同一把锁
   *  （`withAppendLock` 不可重入，再包会自锁）。 */
  const withRoundLock = (/** @type {string} */ runId, /** @type {() => Promise<any>} */ operation) => (
    typeof medium.inWriteLock === "function"
      ? operation()
      : localWriteLock(runId, operation)
  );
  for (const name of ["appendRow", "scanRows", "copy"]) {
    if (typeof medium[name] !== "function") {
      throw new TypeError(`createTranscriptStore(medium): 介质原语 ${name} 缺失（必须是函数）`);
    }
  }
  /** 折叠通道的 `seq` 分配器簿记（每个 runId 一份，store 实例态）。seq 口径与排序共用 `./folds.js`
   * ⇒ 两个内置 store 对同一操作序列产出逐字节相同的 `loadFolds()` 序列化结果。 */
  const foldChannels = /** @type {Map<string, ReturnType<typeof createFoldChannelBookkeeping>>} */ (new Map());

  /** 本 runId 的账本键派生（介质维持自己的幂等缓存时用它，不自己再派一份）。 */
  const keyOfFor = (/** @type {string} */ runId, /** @type {string} */ channel = "round") => (
    (/** @type {any} */ stored) => recordKey(runId, stored, {
      eventChannel: channel === "event", messageChannel: channel === "message",
    })
  );

  // issue #1274（阶段 3-a-2）：折叠层的**未折叠输入**现在跨两个通道。一次读把轮通道的原始行与
  // `messages` 侧车的行拼成同一批「一条消息一行」的行（拼的口径在 `message-rows.js`，这里只管读）。
  // `load()` 与 `loadRawRows()` 共用这一条腿 ⇒ 「原始行就是 `load()` 的未折叠输入」那条契约逐字不变。
  // 侧车没写过 ⇒ `scanRows("message")` 交回空数组 ⇒ `mergeMessageChannelRows` 原样返回轮通道的行。
  // issue #1279：**账本级 `append_seq` 分配器**——`messages` / `rounds` / `events` 三张表共用同一个
  // 单调序号，取三张表既存行的最大 `append_seq` + 1（无号旧行不计，见 `./append-seq.js`）。
  // 只对三张表分配；`recovery` / `folds` 不参与（各自另有序列）。
  //
  // 评审 P1+P2：分配**不再在锁外**——`nextAppendSeqFor` 只在介质的写锁内被 `appendRow` 的
  // `probe.allocateSeq` 回调；评审 P2 的 O(N²)：每个 runId 缓存一份 `{ seq, stamp }`，`stamp` 取
  // `medium.appendSeqStamp(runId)`（三表组合新鲜度戳，照 `dedupCaches` 同口径：外部/跨实例写会因
  // 戳不一致触发重建）。命中只比戳 + 加法（常数），未命中才扫三表。介质不提供 `appendSeqStamp`
  // （宿主最小实现）⇒ `stamp` 为 `null` ⇒ 不缓存、每写扫三表（仍正确，只是不优化）。
  /** @type {Map<string, { seq: number, stamp: any }>} */
  const appendSeqCache = new Map();
  /** @param {string} runId @returns {any} 三表组合新鲜度戳；介质不支持 ⇒ `null` */
  const appendSeqStampOf = (runId) => (
    typeof medium.appendSeqStamp === "function" ? medium.appendSeqStamp(runId) : null
  );
  // fail-closed 与 appendRow 同口径：扫盘遇到中间损坏行（SyntaxError）抛「malformed line」。
  const scanForSeq = async (/** @type {() => Promise<any[]>} */ read) => {
    try {
      return await read();
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error("Transcript contains a malformed line", { cause: error });
      }
      throw error;
    }
  };
  /** 下一个 `append_seq`（在介质写锁内被调）：缓存命中→常数；否则扫三表重建。@param {string} runId @returns {Promise<number>} */
  const nextAppendSeqFor = async (runId) => {
    const cached = appendSeqCache.get(runId);
    const stamp = appendSeqStampOf(runId);
    if (cached !== undefined && stamp !== null && cached.stamp === stamp) return cached.seq + 1;
    const roundRows = await scanForSeq(() => medium.scanRows("round", runId, keyOfFor(runId)));
    const messageRows = await scanForSeq(() => medium.scanRows("message", runId, keyOfFor(runId, "message")));
    const eventRows = await scanForSeq(() => medium.scanRows("event", runId, keyOfFor(runId, "event")));
    return nextAppendSeq([roundRows, messageRows, eventRows]);
  };
  // 每次写一份分配句柄：`next()` 分配并记下号（在锁内）；`commit(appended)` 只在真落行后刷缓存
  // （戳取当前，与下次预写戳一致⇒命中；有外部写则下次戳不一致⇒重建）。重放不落行⇒不 commit。
  /** @param {string} runId */
  const makeAppendSeqAllocation = (runId) => {
    /** @type {number|null} */
    let assigned = null;
    return {
      next: async () => { assigned = await nextAppendSeqFor(runId); return assigned; },
      commit: (/** @type {boolean} */ appended, /** @type {any} */ seqStamp) => {
        if (!appended || assigned === null) return;
        // 优先用介质在锁内算出的权威写后戳；没回戳时退回现算。
        const stamp = seqStamp !== undefined ? seqStamp : appendSeqStampOf(runId);
        if (stamp !== null && stamp !== undefined) appendSeqCache.set(runId, { seq: assigned, stamp });
      },
    };
  };

  /** @param {string} runId */
  const readUnprojectedRows = async (runId) => {
    const roundRows = await medium.scanRows("round", runId, keyOfFor(runId));
    const messageRows = await medium.scanRows("message", runId, keyOfFor(runId, "message"));
    // issue #1279：轮通道按 `append_seq` 排序兜住 `load()` 顺序（无号旧行按落盘顺序近似在前）。
    // 消息行折进轮载体按 `(round, seq)` 归并、与轮序无关，故只需排轮通道 ⇒ 与今天的落盘顺序逐条一致。
    // issue #1285 gap 2：读兼容层——给旧账本里没有 `origin` 的 `kind: "message"` 行反推补上
    // （能确定的填、推不出的留空，见 `annotateMessageRowOrigins`）；新通道行的 origin 已在物化时带过来。
    return annotateMessageRowOrigins(
      mergeMessageChannelRows(sortByAppendSeq(roundRows), messageRows, { runId }),
    );
  };

  return {
    /**
     * 幂等/冲突语义（issue #326 事实①）：同 key 同 payload → 不重复写入（返回 `undefined`）；
     * 同 key 异 payload → 抛 `TranscriptDedupConflictError`，既不覆盖也不静默丢弃。
     * 判据在 `src/store/transcript-dedup.js`、编排在**这里** ⇒ 两个内置 store 不可能再各漂一套。
     */
    async appendRound(runId, record) {
      // 评审 P1：**快照 + 校验都在进队列之前**——`withRoundLock` 的本地队列是异步的，排队期间
      // 调用方改/删字段（如换 key、把 round 改成非安全整数）不能影响本次写。
      const snapshot = medium.copy(record);
      assertSafeRound("appendRound", { runId, record: snapshot });
      // issue #1279 P1：`append_seq` 分配经 `alloc.next()` 递进介质写锁（`appendGuarded` 包成
      // `probe.allocateSeq`）⇒ 分配与落盘同临界区；落行成功后 `alloc.commit()` 刷缓存（评审 P2）。
      const alloc = makeAppendSeqAllocation(runId);
      await withRoundLock(runId, async () => appendGuarded(medium, "round", "appendRound", runId, snapshot, { appendSeq: alloc }));
    },

    /**
     * issue #769（可选能力）：追加一条恢复行（`kind: "recovery"`）到恢复行通道。幂等与
     * `appendRound` 同口径（同键同 payload ⇒ 跳过并返回 `false`；同键异 payload ⇒ 抛冲突）；
     * 只追加、永不替换、一行不丢。
     * @param {string} runId @param {object} record @returns {Promise<boolean>}
     */
    async appendRecoveryRow(runId, record) {
      const snapshot = medium.copy(record);
      assertSafeRound("appendRecoveryRow", { runId, record: snapshot });
      return await withRoundLock(runId, () =>
        appendGuarded(medium, "recovery", "appendRecoveryRow", runId, snapshot));
    },

    /**
     * issue #769（可选能力）：读回恢复行通道的全部行（落盘顺序）。没写过 ⇒ `[]`。
     * 旧数据兼容：升级前混写的行（含 issue #1250 删掉的那种半截正文行）原样返回，读侧按
     * `recoveryEvent` 筛 ⇒ 不认识的就不认（不抛）。顺序是宿主会看的东西，别改。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async listRecoveryRows(runId) {
      return await medium.scanRows("recovery", runId, keyOfFor(runId));
    },

    /**
     * issue #769 R3（C1，并为阻断 A 提供代际边界；可选能力）：清掉该 runId 的恢复行通道
     * （file 侧 = 删 `<runId>.recovery.jsonl`）。事件键里没有 run 代际 ⇒ 「这个容器/文件」就是
     * 代际边界，引擎在 `resume !== true` 的 fresh start 调它。只清恢复行：轮记录账本一条不少。
     * 幂等：本来没写过 ⇒ `false`，不抛；真的清掉了 ⇒ `true`。
     * @param {string} runId @returns {Promise<boolean>}
     */
    async clearRecoveryRows(runId) {
      if (typeof medium.clearChannel !== "function") return false;
      return await medium.clearChannel("recovery", runId) === true;
    },

    /**
     * issue #1255（store v2 阶段 2-a）+ #1261（2-d 评审①）：**必需**方法。把一条**事实事件**写进 events 通道（§2.3 形状：
     * `eventKey` / `kind` / `round?` / `payload?` / `invocationId?` / `ts`）。幂等与 `appendRound`
     * **同口径**（同 `eventKey` 同 payload ⇒ 跳过返 `false`；同 `eventKey` 异 payload ⇒ 抛
     * `TranscriptDedupConflictError`；新 key ⇒ 落一行返 `true`）——编排复用 `appendGuarded`，
     * 只是幂等键是行自带的 `eventKey`（`recordKey` 的回落链已把它排在最前），而 `round` 是可选列
     * （在场时仍必须是安全整数，守卫消息与 `appendRound` 同式）。写侧守卫（缺/非串/空串
     * `eventKey` ⇒ `TypeError`）全部跑在落盘之前：一次被拒的写不留文件、不进锁队列。
     * 与恢复行同族：另开一份只追侧车（file 侧 = `<runId>.events.jsonl`），**轮记录通道的每个
     * 读口零改动**。
     * @param {string} runId @param {object} event 事件行（`eventKey` 必填，其余按 §2.3）
     * @returns {Promise<boolean>}
     */
    async appendEvent(runId, event) {
      // 评审 P1：先固定快照，校验与落盘看**同一份值**（排队期间调用方删 `eventKey` / 把 `round`
      // 改成非安全整数，修前会写进非法行）。
      const snapshot = medium.copy(event);
      assertEventKey("appendEvent", { runId, record: snapshot });
      // `round` 是可选列：缺席合法；在场则与轮记录同判据（非安全整数 ⇒ TypeError，#811 口径）。
      if (snapshot?.round !== undefined) assertSafeRound("appendEvent", { runId, record: snapshot });
      // issue #1279 P1：事件行取三张表共用的下一个 `append_seq`，分配经回调递进写锁。
      const alloc = makeAppendSeqAllocation(runId);
      return await withRoundLock(runId, async () => appendGuarded(medium, "event", "appendEvent", runId, snapshot, {
        requireRound: false,
        appendSeq: alloc,
      }));
    },

    /**
     * issue #1255（store v2 阶段 2-a）+ #1261（2-d 评审①）：**必需**方法。读回该 run 的 events 通道全部行（落盘顺序，
     * 与 `listRecoveryRows` 同口径）。没写过 ⇒ `[]`。读侧不认识 `kind`（§2.3 的闭集是引擎侧的
     * 事），也不折叠不排序：一行一事件，只追加、永不改写。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadEvents(runId) {
      // issue #1279：先按账本级 `append_seq` 排序（= 今天的落盘顺序），再把该列藏成非可枚举
      // ⇒ 读出形状与改造前逐字一致（deepStrictEqual/JSON 看不见），`row.append_seq` 仍可读。
      return hideAppendSeq(sortByAppendSeq(await medium.scanRows("event", runId, keyOfFor(runId, "event"))));
    },

    /**
     * issue #1270（store v2 阶段 3-a-1）：**必需**方法。把一条**消息**写进 messages 通道（§2.1 形状：
     * `{ round, seq, role, origin, message, extId?, ts }`）。幂等与 `appendEvent`/`appendRound`
     * **同一条纪律**（同 `(round, seq)` 同 payload ⇒ 跳过返 `false`；同 `(round, seq)` 异 payload ⇒ 抛
     * `TranscriptDedupConflictError`，key = `<round>:<seq>`；新键 ⇒ 落一行返 `true`）——编排复用
     * `appendGuarded`，只是幂等键是回落链首位 `(round, seq)`（`recordKey` 的 `messageChannel` 分支），
     * `seq` 不进 payload 摘要。
     *
     * `extId` 唯一（§2.1 的 UNIQUE `(key, ext_id)`，`key` = runId）是**另一条**独立判据：同一个
     * `extId` 同 payload ⇒ 幂等 `false`；同 `extId` 异 payload ⇒ `TranscriptDedupConflictError`
     * （key = `ext:<extId>`）。它与 `(round, seq)` 那一条同跑在**介质的临界区里**（评审 P2）：核心不
     * 自己 `scanRows` 后再追写（那是锁外的 check-then-act），而是把一个 `precheck` 闭包递给 `appendRow`，
     * 由两个介质在各自的写锁内调用它（memory 是同步原子的 appendRow，file 是 `withAppendLock`）——于是
     * 两个内置 store 对任意写序列产出一致结果（file 并发同 `extId` 不会落两条）。
     * 代价：每个带 `extId` 的 `appendMessage` 都要在锁内全量扫一遍侧车找同 `extId` 行 ⇒ 单 run 内
     * O(n²)（已知残留风险，未改：引擎写量下可接受，真要改得给侧车加一份 extId 索引）。
     *
     * 与 events/recovery 同族：另开一份只追侧车（file 侧 = `<runId>.messages.jsonl`），**轮记录通道
     * 的每个读口零改动**。写侧守卫（`assertMessageRow`）全部跑在落盘之前。
     * @param {string} runId @param {object} message 消息行（`round`/`seq`/`role`/`origin`/`message` 必填）
     * @returns {Promise<boolean>}
     */
    async appendMessage(runId, message) {
      // 先固定快照，校验与落盘看**同一份值**（与 appendEvent 同纪律）。
      const snapshot = medium.copy(message);
      assertMessageRow("appendMessage", { runId, record: snapshot });
      // `extId` 唯一是**第二条**独立判据，评审 P2 要求它与 `(round,seq)` 同跑在介质临界区内 ⇒ 不再
      // 在核心里 `scanRows` 后再 `appendGuarded`（那是锁外的 check-then-act：file 侧两次 await 之间会
      // 插进另一写者，并发同 extId 会落两条）。改把一个 `precheck` 闭包递给 `appendRow`，由介质在
      // 自己的锁里调用它（与 `conflicts` 同形状：判据在核心、执行点落在介质的临界区里）。
      const extId = /** @type {{ extId?: unknown }} */ (snapshot ?? {}).extId;
      /** @type {((rows: any[]) => { appended: boolean, existing?: any, conflictKey?: string } | null) | undefined} */
      let precheck;
      if (typeof extId === "string" && extId !== "") {
        precheck = (rows) => {
          const existing = rows.find(
            (/** @type {any} */ row) => (/** @type {{ extId?: unknown }} */ (row)?.extId) === extId,
          );
          if (existing === undefined) return null;
          // 同 `extId` 同 payload ⇒ 幂等跳过（不落新行）；异 payload ⇒ 冲突（key = `ext:<extId>`）。
          const existingFingerprint = payloadFingerprint(existing, { messageChannel: true });
          const incomingFingerprint = payloadFingerprint(snapshot, { messageChannel: true });
          if (existingFingerprint === incomingFingerprint) return { appended: false };
          return { appended: false, existing, conflictKey: `ext:${extId}` };
        };
      }
      // `(round, seq)` 幂等/冲突与 `extId` 二级判据都落进 `appendRow` 的一次调用（介质锁内）——
      // 与 appendEvent 同一条纪律（key = `round:seq`）。
      // issue #1279 P1：`append_seq` 分配经回调递进介质写锁（与 `precheck` 同处一个临界区）；
      // `appendMessage` 现走 `withRoundLock`（内存介质下与其余写同序串行），不再裸调 `appendGuarded`。
      const alloc = makeAppendSeqAllocation(runId);
      return await withRoundLock(runId, async () => appendGuarded(medium, "message", "appendMessage", runId, snapshot, {
        requireRound: false,
        precheck,
        appendSeq: alloc,
      }));
    },

    /**
     * issue #1270（store v2 阶段 3-a-1）：**必需**方法。读回该 run 的 messages 通道全部行（**追加
     * 顺序**，与 `loadEvents` 同口径）。没写过 ⇒ `[]`。不折叠不排序：一行一条消息，只追加、永不
     * 改写；`load()` / `loadRawRows()` / `listRecoveryRows()` 都不读这份侧车。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadMessages(runId) {
      // issue #1279：先按账本级 `append_seq` 排序（= 追加顺序），再把该列藏成非可枚举
      // ⇒ 读出形状与改造前逐字一致（deepStrictEqual/JSON 看不见），`row.append_seq` 仍可读。
      return hideAppendSeq(sortByAppendSeq(await medium.scanRows("message", runId, keyOfFor(runId, "message"))));
    },

    /**
     * 工单 261021 → issue #1274（阶段 3-a-2）：读侧投影 = **跨两个通道的未折叠行** 过 `foldMessageRows`。
     * `rounds` 通道给轮信封（以及**旧账本**里 `kind: "message"` 的行 —— 照旧读兼容），`messages` 侧车
     * 给「一条消息一行」的正文；拼回的口径在 `src/store/message-rows.js#mergeMessageChannelRows`，
     * 折叠（分组 / 载体 / R3 守卫 / 逐条 `ts` 与位置戳）仍在 `foldMessageRows`。没写过侧车的旧账本走
     * 「同一引用透传」那一腿 ⇒ 宿主读出逐字节不变。
     */
    async load(runId) {
      let records = foldMessageRows(await readUnprojectedRows(runId));
      // issue #1284（阶段 3-d）：轮记录那份 `foldedFacts` 已**停写**（设计稿 §2.2 停写清单），
      // 事实只在 `folds` 通道一份。读侧按 §3 规则 4 把它**投影**回切点那一轮（替代文本**从
      // `description` 列读**：旧行自带的 `text` 原样、落过哨兵的旧机械行剥掉那一行，**不重算**——
      // §10 P6 的「读取时现场拼」已被 2026-12-30 裁决作废，见 #1289），宿主读出形状一字不变。
      // 旧账本（行里自己带 `foldedFacts`）逐字不动；读不动通道 ⇒ 退回未投影，绝不因投影而抛。
      try {
        records = projectFoldFactsOntoRoundRecords(
          records,
          await medium.scanRows("folds", runId, keyOfFor(runId)),
        );
      } catch {
        // 通道读不动（旧侧车缺失/宿主自写 store 报错）：保持未折叠视图，不静默丢内容。
      }
      // issue #1277（方案 C）：未物化待办投影在**尾部**（宿主/显示仍看得见「还有一句在等」）。
      // C3：引擎读账本的口按 `pending` 标记剥离（见 resume-manager）——伪行不是已落位的消息。
      // 只在**确有未物化待办**时追加伪行：零待办⇒逐字返回 `records`（既有宿主 / golden 基线零回归）。
      // 已物化判据只取 `messages` 侧车行（含 top-level `extId`），不取折叠视图 / 伪行（否则伪行 extId 会自认已物化）。
      // 任何读 events/messages 的异常都退回未投影——绝不因投影而让 `load()` 抛。
      try {
        const eventRows = await medium.scanRows("event", runId, keyOfFor(runId, "event"));
        if (!Array.isArray(eventRows) || !eventRows.some(isInputPendingEvent)) return hideAppendSeq(records);
        const messageRows = await medium.scanRows("message", runId, keyOfFor(runId, "message"));
        // issue #1279：`load()` 输出把 `append_seq` 藏成非可枚举（折叠已在带号行上跑完，载体下标可用号；
        // 该列仍可通过 `row.append_seq` 读到）⇒ 投影形状与改造前逐字一致。
        return hideAppendSeq(projectPendingInputs(records, eventRows, collectMaterializedExtIds(
          Array.isArray(messageRows) ? messageRows : [],
        )));
      } catch {
        return hideAppendSeq(records);
      }
    },

    /**
     * issue #714：可选**原始行读口**（anchor probe）——`load()` 的**未折叠输入**（同一批行、同一顺序、
     * 同一内容，不过 `foldMessageRows`）。宿主最小实现可以不给（缺它就退回修前口径）。
     *
     * issue #1274：这一串行现在**跨两个通道** —— 轮通道的原始行 + `messages` 侧车的行（归一化成旧
     * 消息行形状后按轮落位）。交出去的是「未投影」而不是「未折叠」：一行一消息，没进载体。拿它做
     * `seq` 播种 / 崩溃轮回灌 / 锚点探针的那些读口因此一行判据都没改；**自研 store** 的宿主也要给出
     * 同一形状（契约「Messages channel」那一节）。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadRawRows(runId) {
      // issue #1279：先按 `append_seq` 排序（在 `readUnprojectedRows` 里），再把该列藏成非可枚举
      // ⇒ 与 `load()` 同口径（契约：`foldMessageRows(loadRawRows()) === load()`），`row.append_seq` 仍可读。
      return hideAppendSeq(await readUnprojectedRows(runId));
    },

    /**
     * ADR-022 §1.3（可选能力）：把一次折叠写进**折叠通道**——一次折叠一行，形状与 `buildFoldedFacts`
     * 的返回逐键对齐，`seq` 由 store 分配。整条「读已存行 → 播种 → 按 foldId 挡重 → 分配 → 落行」
     * 跑在介质的临界区里（`inWriteLock`，file 侧还要先 `repairTail`），播种与幂等判据是这里的语义。
     * @param {string} runId @param {object} fold 折叠记录（不含 `seq`）
     * @returns {Promise<object>} 落账的那一条（带 `seq`）
     */
    async appendFold(runId, fold) {
      if (typeof medium.appendRaw !== "function") {
        throw new TypeError("transcript store 未实现折叠通道（appendFold）");
      }
      return await withFoldLock(runId, async () => {
        if (typeof medium.repairTail === "function") await medium.repairTail("folds", runId);
        const channelRows = await medium.scanRows("folds", runId, keyOfFor(runId));
        // ②（合并播种）：分配器必须从「通道 ∪ 轮记录 `foldedFacts`」播种——与 resume 的合并读
        // 同一份数据、同一口径（`mergeFoldRecords`）。兼容期同一批折叠**也**在轮记录里；只播通道 ⇒
        // 拿不到通道（旧 transcript）或通道不完整时，新折叠会从头编号、与轮记录里已存在的 `seq` 撞车。
        /** @type {object[]} */
        let roundFacts;
        try {
          roundFacts = foldRecordsFromRoundRecords(await medium.scanRows("round", runId, keyOfFor(runId)));
        } catch (error) {
          // **fail-closed**（PR #971 终验）：轮记录读不动（如中途损坏）时**不许**退回「只播通道」——
          // 那会发出一个可能已被占用的 `seq`，「同一折叠拿回同一个号」这条幂等判据在崩溃/损坏的账本上
          // 静默失效。折叠事实宁可这次不落通道（由调用方按可检测的降级处理并留痕），也不许写出错的号。
          throw new FoldSeedUnavailableError(String(runId), error);
        }
        const merged = mergeFoldRecords({ channelRows, roundFacts });
        /** @type {ReturnType<typeof createFoldChannelBookkeeping>} */
        let bookkeeping = foldChannels.get(runId);
        if (bookkeeping === undefined) {
          bookkeeping = createFoldChannelBookkeeping();
          foldChannels.set(runId, bookkeeping);
        }
        // 首次为该 run 使用 ⇒ 从合并集灌回分配器（seed 幂等，重复灌是 no-op）。
        bookkeeping.seedFromRows(merged);
        const copy = medium.copy(fold);
        const foldId = /** @type {{ foldId?: unknown }} */ (copy ?? {}).foldId;
        // 幂等（ADR §1.3 末段，**不用** `ON CONFLICT DO NOTHING` 那种把冲突吞掉的写法）：同 `foldId`
        // 已在**通道**入账 ⇒ 返回已存的那一条（同一个 `seq`），**不新增行**。盘上是真相源。
        if (typeof foldId === "string" && foldId !== "") {
          const existing = channelRows.find(
            (/** @type {any} */ row) => (/** @type {{ foldId?: unknown }} */ (row).foldId) === foldId,
          );
          if (existing !== undefined) return medium.copy(existing);
        }
        const record = { ...copy, seq: nextFoldSeq(bookkeeping.allocator, merged, copy) };
        await medium.appendRaw("folds", runId, record);
        return medium.copy(record);
      });
    },

    /**
     * ADR-022 §1.3（可选能力）：读回该 run 的折叠通道，按 `seq` **升序**返回（副本）。
     * 容器不在场 ⇒ `[]`。排序口径与 seq 分配同在 `./folds.js`，两个 store 共用同一份实现。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadFolds(runId) {
      return sortFoldsBySeq(await medium.scanRows("folds", runId, keyOfFor(runId)));
    },
  };
}
