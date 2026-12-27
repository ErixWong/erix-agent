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
//   · `appendRow(channel, runId, record, { key, keyOf, conflicts })` → `{appended, existing?}`：
//     **一次调用给齐**「这次到底落没落新行」与「冲突时既存那一行的正文」。必须同一次给：冲突判定要
//     落在写者的临界区里（file 侧原本就是「修尾 → 判 key → 取既存正文 → 比对 → 落行」在追加锁内，
//     拆成两次调用就会在两次之间插进另一个写者）。`keyOf(stored)` 是核心的键派生、`conflicts(stored)`
//     是核心的指纹比对——介质**不许**自己判「算不算同一份」。
//   · `scanRows(channel, runId, keyOf)`：只读逐行读口；**返回的行归调用方所有**（memory 侧必须出
//     副本，file 侧天然是新解析的对象）。「什么算一行记录」是介质事实（file 丢非对象行与尾部残段）。
//   · `appendRaw(channel, runId, record)` / `repairTail(channel, runId)` / `inWriteLock(runId, fn)`：
//     折叠通道的写序列（读已存行 → 播种 seq → 按 foldId 挡重 → 分配 → 落行）整条要跑在介质的
//     临界区里（file 侧还要先修尾，否则崩溃残行会被粘成中间行的残骸），而 seq 分配与幂等判据是
//     **语义** ⇒ 由核心的 `appendFold` 编排，介质只提供锁、修尾、读、裸追加。
//   · `clearChannel(channel, runId)` → boolean：清掉一个通道的落点（只有 `clearRecoveryRows` 用
//     得到 ⇒ 可选，核心兜成 `false`）。
//   · `copy(value)`：值快照（JSON 往返口径）。写侧入账、`appendFold` 的入参与出口都过它。
//   · run-state 三件：`readSlot(slot, runId)` → `undefined`（不在场）/ `{value, where?}` /
//     `{corrupt, raw, where, cause}`（损坏 ⇒ 核心做隔离存档与「保守关门」）、`writeSlot(slot, runId,
//     value)`、`quarantineSlot(slot, runId, raw)`（可选，只有报得出损坏的介质需要）。合并、`boundRunState`、剥 `state`、`ts`、保守关门是**语义**（在核心）；
//     文件形状、损坏隔离、`.status.json` 的抛错口径是介质事实（在 `file.js`）。
//
// `runId` 的落盘命名（`safeRunId` 与哈希名迁移）是 file 侧的介质事实，不在原语表里；memory 的
// runId 就是 Map 的键。

import { boundRunState } from "../run-state.js";
import { foldMessageRows } from "./message-rows.js";
import {
  assertEventKey, assertSafeRound, dedupConflictError, payloadFingerprint, recordKey,
} from "./transcript-dedup.js";
import {
  createFoldChannelBookkeeping, foldRecordsFromRoundRecords, mergeFoldRecords,
  nextFoldSeq, sortFoldsBySeq,
} from "./folds.js";

/** 核心知道的 append-only 通道名。`round` = 轮记录账本，`recovery` = 恢复行通道，`folds` = 折叠通道，
 * `event` = 事件通道（issue #1255，store v2 阶段 2-a：事实行的幂等另开一条只追加序列，键是行自带的
 * `eventKey`，形状见 `docs/design/2026-12-27-store-v2-shape.md` §2.3）。 */
export const TRANSCRIPT_CHANNELS = Object.freeze(["round", "recovery", "folds", "event"]);

/** 核心知道的单槽名。`state` = run-state 快照，`status` = 终态标记。 */
export const TRANSCRIPT_SLOTS = Object.freeze(["state", "status"]);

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
 * @param {{ requireRound?: boolean }} [guards] `requireRound`（缺省 `true`）：轮号守卫是否必查。
 *   events 通道的 `round` 是**可选列**（§2.3：`round | int?`）⇒ 传 `false`，由入口自己保证
 *   「在场则必是安全整数」（`appendEvent` 里直调 `assertSafeRound`，消息同口径）。
 * @returns {Promise<boolean>} 真的落了一行才是 `true`
 */
async function appendGuarded(medium, channel, entry, runId, record, { requireRound = true } = {}) {
  if (requireRound) assertSafeRound(entry, { runId, record });
  // 评审 P2：**先固定写入快照**，再从同一份快照算 key / 指纹，并把快照交给介质落盘。
  // 修前：key 与指纹先算、`record` 原样传给介质（文件介质在锁内才 `JSON.stringify(record)`）——
  // 调用方在 `await` 之间改了 record 的 key，就会「盘上按新 key、缓存登记旧 key」。
  const snapshot = medium.copy(record);
  // events 通道的键/豁免语义按通道限定（评审 P2）：`eventKey` 优先、`eventKey`/`invocationId`
  // 不进 payload 摘要，都**只**对 `channel === "event"` 生效。
  const eventChannel = channel === "event";
  const key = recordKey(runId, snapshot, { eventChannel });
  const incomingFingerprint = payloadFingerprint(snapshot, { eventChannel });
  const { appended = false, existing } = await medium.appendRow(channel, runId, snapshot, {
    key,
    keyOf: (/** @type {any} */ stored) => recordKey(runId, stored, { eventChannel }),
    conflicts: (/** @type {any} */ stored) => (
      payloadFingerprint(stored, { eventChannel }) !== incomingFingerprint
    ),
  });
  if (appended !== true && existing !== undefined && existing !== null) {
    throw dedupConflictError({
      runId,
      key,
      existing,
      incoming: snapshot,
      existingFingerprint: payloadFingerprint(existing, { eventChannel }),
      incomingFingerprint,
      eventChannel,
    });
  }
  return appended === true;
}

/**
 * run-state 损坏旧值的保守关门（issue #1233 / 审计 D4 的语义半边）：两条一次性配额
 * （`guardExtension` #386 / `contextWindowRecovery` #930，跨 resume 不许重置的成本闸）在旧值读不出
 * 时按「已用过」落盘——宁可白扣一格额度，不给出「崩→坏档→续跑每轮重发一份配额」的无界成本。
 * ⚠ 只作用于「读失败」这一支：槽不在场的全新 run 不走这里，快照形状逐字不变。
 * @param {Record<string, any>} merged
 * @returns {void}
 */
function closeOneShotQuotas(merged) {
  const deterministic = merged.deterministic !== null && typeof merged.deterministic === "object"
    && !Array.isArray(merged.deterministic) ? merged.deterministic : {};
  const conservativeQuota = (/** @type {string} */ key) => ({
    ...(deterministic[key] !== null && typeof deterministic[key] === "object"
      && !Array.isArray(deterministic[key]) ? deterministic[key] : {}),
    used: true,
  });
  merged.deterministic = {
    ...deterministic,
    guardExtension: conservativeQuota("guardExtension"),
    contextWindowRecovery: conservativeQuota("contextWindowRecovery"),
  };
}

/**
 * 介质原语表 —— `createTranscriptStore(medium)` 的唯一入参。`src/store/file.js` 与
 * `src/store/memory.js` 各实现一份（`@type {TranscriptMedium}` 引用本 typedef）。
 *
 * @typedef {{
 *   appendRow: (channel:string, runId:string, record:any,
 *     probe:{key:string, keyOf:(stored:any)=>string, conflicts:(stored:any)=>boolean}) => any,
 *   scanRows: (channel:string, runId:string, keyOf:(stored:any)=>string) => any,
 *   copy: (value:any) => any,
 *   appendRaw?: (channel:string, runId:string, record:any) => any,
 *   repairTail?: (channel:string, runId:string) => any,
 *   inWriteLock?: (runId:string, operation:() => any) => any,
 *   clearChannel?: (channel:string, runId:string) => any,
 *   readSlot?: (slot:string, runId:string) => any,
 *   writeSlot?: (slot:string, runId:string, value:any) => any,
 *   quarantineSlot?: (slot:string, runId:string, raw:any) => any,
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
    (/** @type {any} */ stored) => recordKey(runId, stored, { eventChannel: channel === "event" })
  );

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
      await withRoundLock(runId, () => appendGuarded(medium, "round", "appendRound", runId, snapshot));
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
     * issue #1255（store v2 阶段 2-a，可选能力）：把一条**事实事件**写进 events 通道（§2.3 形状：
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
      return await withRoundLock(runId, () =>
        appendGuarded(medium, "event", "appendEvent", runId, snapshot, { requireRound: false }));
    },

    /**
     * issue #1255（store v2 阶段 2-a，可选能力）：读回该 run 的 events 通道全部行（落盘顺序，
     * 与 `listRecoveryRows` 同口径）。没写过 ⇒ `[]`。读侧不认识 `kind`（§2.3 的闭集是引擎侧的
     * 事），也不折叠不排序：一行一事件，只追加、永不改写。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadEvents(runId) {
      return await medium.scanRows("event", runId, keyOfFor(runId, "event"));
    },

    /**
     * 工单 261021：读侧折叠（`kind: "message"` 行的正文按轮拼回轮行，宿主可见形状与「一条消息一
     * 落盘」改造前逐字一致）走介质自己的 `scanRows`——不缓存、不重读，两个 store 从此共用同一条
     * 读链。没有消息行的老账本由 `foldMessageRows` 原样透传。
     */
    async load(runId) {
      return foldMessageRows(await medium.scanRows("round", runId, keyOfFor(runId)));
    },

    /**
     * issue #714：可选**原始行读口**（anchor probe）——`load()` 的**未折叠输入**（同一批行、同一顺序、
     * 同一内容，不过 `foldMessageRows`）。宿主最小实现可以不给（缺它就退回修前口径）。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadRawRows(runId) {
      return await medium.scanRows("round", runId, keyOfFor(runId));
    },

    /** run-state 终态标记（latest-only 单槽；file 侧落 `<runId>.status.json`）。 */
    async markRunState(runId, state) {
      if (typeof medium.writeSlot !== "function" || typeof medium.readSlot !== "function") {
        throw new TypeError("transcript store 未实现 run-state 面");
      }
      await medium.writeSlot("status", runId, { runId, status: state, ts: new Date().toISOString() });
    },

    /**
     * run-state 快照（latest-only 覆盖写，只用于中断恢复现场）：与上一份浅合并、`ts` 由核心写、
     * `state` 字段剥掉（终态自 `markRunState` 那枚槽读，契约「新写入的 run-state 快照不包含终态
     * state」那一格）。旧值读不出（损坏）⇒ 先让介质把它隔离存档（`quarantineSlot`，复制不是改名：
     * 发布没发生时目标仍是那份坏 JSON），再按空对象合并 + 两条一次性配额保守关门（issue #1233 /
     * 审计 D4：写侧与读侧同口径容忍，不再每次抛）。真 I/O 错误（读口自己抛的）照旧抛：那是盘的
     * 问题，不是数据的问题，不许吞。
     */
    async saveRunState(runId, snapshot) {
      if (typeof medium.writeSlot !== "function" || typeof medium.readSlot !== "function") {
        throw new TypeError("transcript store 未实现 run-state 面");
      }
      const previous = await medium.readSlot("state", runId);
      const previousCorrupt = previous !== undefined && previous !== null && previous.corrupt === true;
      if (previousCorrupt && typeof medium.quarantineSlot === "function") {
        await medium.quarantineSlot("state", runId, previous.raw);
      }
      const previousValue = !previousCorrupt && previous !== undefined && previous !== null
        && previous.value !== null && typeof previous.value === "object" ? previous.value : {};
      /** @type {Record<string, any>} */
      const merged = {
        ...previousValue,
        ...medium.copy(snapshot),
        runId,
        ts: new Date().toISOString(),
      };
      if (previousCorrupt) closeOneShotQuotas(merged);
      const persisted = boundRunState(merged);
      delete persisted.state;
      await medium.writeSlot("state", runId, persisted);
    },

    /** 槽不在场 ⇒ `undefined`；旧快照损坏 ⇒ 显式 `state_unavailable` 哨兵（不静默当没写过）。 */
    async loadRunState(runId) {
      if (typeof medium.readSlot !== "function") throw new TypeError("transcript store 未实现 run-state 面");
      const read = await medium.readSlot("state", runId);
      if (read === undefined || read === null) return undefined;
      if (read.corrupt === true) {
        return { runId, stateStatus: "state_unavailable", stateError: "corrupt" };
      }
      return read.value;
    },

    /**
     * 终态优先读那枚标记槽；不在场时回退读旧快照里内嵌的 `state`（旧内嵌终态的读侧兼容）。
     * 标记槽这条通道只有一个干净类型（`string | undefined`）：损坏 / 畸形的数据必须响亮可见，
     * 不许静默回退到一个可能是陈旧的旧终态。旧快照侧的损坏不在回退里报（读口自己会报一次）。
     */
    async loadRunStateStatus(runId) {
      if (typeof medium.readSlot !== "function") throw new TypeError("transcript store 未实现 run-state 面");
      const read = await medium.readSlot("status", runId);
      if (read !== undefined && read !== null) {
        const where = typeof read.where === "string" ? `: ${read.where}` : "";
        if (read.corrupt === true) {
          throw new Error(`run-state status file is corrupt (runId=${String(runId)})${where}`,
            { cause: read.cause });
        }
        if (typeof read.value?.status !== "string") {
          throw new Error(`run-state status file is malformed (runId=${String(runId)})${where}`);
        }
        return read.value.status;
      }
      const snapshot = await medium.readSlot("state", runId);
      if (snapshot === undefined || snapshot === null || snapshot.corrupt === true) return undefined;
      return snapshot.value !== null && typeof snapshot.value === "object" ? snapshot.value.state : undefined;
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
