// @ts-check
// issue #1263（store v2 **P1(b)**，设计稿 `docs/design/2026-12-27-store-v2-shape.md` §4）：
// 「同一个 `runId` 上开新一代」的 fail-closed 落点。
//
// 裁决（§4，2026-12-27 拍板）：**不用 `epoch`**，规则是「**账本非空且 `resume !== true` ⇒ 明确拒绝**」，
// 新一代必须换新 `runId`。本模块只做这一格判定：读三张表的行数 ⇒ 非空就造那个专门终局。
//
// 为什么必须在**任何写之前**探：P1(b) 之前的行为是「`resume !== true` 只清恢复行就继续跑」，于是同一
// `runId` 上的新起会往一份**非空**账本里继续写 —— 轮记录 `appendRound` 的 `dedupKey` 带轮号、可能与既有
// 行撞键；`events` 通道更硬（`eventKey = <kind>:<序号>`，新起不读 `loadEvents` 播种 ⇒ 第一次写
// `todo-update:1` 就撞已存在的键）⇒ `TranscriptDedupConflictError` ⇒ 自 issue #1261 起是**致命**的
// `persistence_failed`。那个终局说的是「store 写坏了」，而真相是「宿主复用了一个已有账本的 `runId`」——
// 报错完全看不懂，且**已经往盘上写了东西**。所以判定必须发生在 `clearRecoveryRows` 之前：被拒的 run
// 在盘上一行都不许多。
//
// 为什么不复用 `persistence_failed`（设计稿 §4 实现落点①就点名了这条）：那个 reason 的既有含义是
// 「**store 这次没写/读成**」（`src/loop/run-error-helpers.js#persistenceInfoFor` 判的就是这个），
// 而本格 store 好好地答了读请求、只是答案让这次新起不合法。把两者混成一格，宿主就会去查自己的磁盘
// 与权限，而该改的是它传的 `runId`。
//
// 「什么算新起」由**调用方**（`orchestrator.js`）定：它用**严格拼写** `resume !== true`，与同一个函数里
// 那次 `clearRecoveryRows` **同一条判据**（评审一轮 P2）——只有 `resume === true` 算续跑，`'yes'` / `1`
// 那类非布尔真值算新起。曾经调用方用真值判断 `!resume` 而清盘用严格拼写 ⇒ `'yes'` 跳过探针却被清盘，
// 两道判据互相打脸。`resume-manager.js:619` 那条真值判断回答的是另一个问题（会不会去读账本）。
// 本模块不读 `resume`，只回答「这本账本是不是非空（或读不读得准）」。
import { KitError } from "../providers/errors.js";
import { terminationErrorCodeForError } from "./termination.js";

/**
 * issue #1263：账本非空 + `resume !== true` 的**终局 reason**（抛错路径，与 `persistence_failed` 并列）。
 *
 * 命名跟着仓内既有那一族走（`recovery_rows_unreadable` / `run_state_events_unreadable` /
 * `store_folds_channel_absent`）：主语是**宿主递进来的那个东西**、谓语是**引擎当场判出的性质**。
 * 选「说宿主的错」而不是「说引擎看到的事实」（`ledger_not_empty` 那种形状），是因为只有宿主能修这一格
 * ——reason 本身就该读出「换个新 `runId`」；观察到的行数另放 termination 的 `nonEmptyChannels` /
 * `ledgerRowCounts` 两个 additive 字段。
 */
export const RUN_ID_NOT_FRESH_REASON = "run_id_not_fresh";

/**
 * issue #1263：探针**自己读不到**（不是「读到空」）时根因错误的 `code`。
 *
 * 与 `recovery_rows_unreadable`（`src/loop/resume-manager.js`）同一条红线：**「读不到」不是「没有」**。
 * 吞掉读错 ⇒ 把一份非空账本判成空 ⇒ 恰恰放行这次要拒的新起，之后又落回 dedup 冲突那个看不懂的终局。
 * 所以这里照旧抛，走既有的 `persistenceInfoFor` 通道收成 `persistence_failed`（那一次说的确实是
 * 「store 没答上」，与本格的 `run_id_not_fresh` 是两件事，不合并）。
 */
export const LEDGER_PROBE_UNREADABLE = "ledger_probe_unreadable";

/** issue #1263：探针失败的 `phase` 取值（与 `recovery_rows_clear` / `resume_recovery_rows` 并列的一格）。 */
export const LEDGER_PROBE_PHASE = "run_start_ledger_probe";

/**
 * 探哪三张表、各用哪个读口（顺序 = 判定优先级 = 报错优先级，固定不许改）。
 *
 * 三张都算，**不是**只挑一张：`events` 那一格最容易先撞（见文件头），而一个只写过恢复行的账本
 * （上一代崩在第一条轮记录之前）同样不能当新一代的容器。
 *
 * `required: false` 的那一格是契约里的**可选能力**（`listRecoveryRows`）：方法缺席 ⇒ 该通道不参与判定
 * （合法降级，与 `resume-manager#readRecoveryRowsOrRefuse` 的「缺席 ⇒ 空集」同一口径）。`load` /
 * `loadEvents` 自 issue #1261 起是**必需**方法（装配期 `validateTranscriptStore` 会拦），缺席只可能
 * 出现在直接构造 ctx 的调用里 ⇒ 同样按「不参与判定」处理，不另造第三种行为。
 */
export const LEDGER_PROBE_CHANNELS = Object.freeze([
  Object.freeze({ channel: "rounds", method: "load", required: true }),
  Object.freeze({ channel: "events", method: "loadEvents", required: true }),
  Object.freeze({ channel: "recoveryRows", method: "listRecoveryRows", required: false }),
]);

/**
 * @typedef {object} LedgerOccupancy
 * @property {Record<string, number>} counts 探到的行数，**只含真读到的通道**（缺席能力不写键，不写 0）
 * @property {string[]} probed 真读到过的通道名
 * @property {string[]} skipped 因方法缺席而没探的通道名
 * @property {string[]} nonEmptyChannels `counts` 里 > 0 的那些（顺序同 `LEDGER_PROBE_CHANNELS`）
 */

/** 读口 resolve 出非数组 ⇒ 一条点名「实际收到什么」的根因错（它自己不带 code ⇒ `errorCode` 为 `unknown`）。 */
function probeShapeError(method, received) {
  return new TypeError(
    `store.${method}() resolved to ${received} instead of an array of ledger rows`,
  );
}

/**
 * 造 `ledger_probe_unreadable`：字段面与 `recoveryRowsUnreadableError` 逐字同族
 * （`operation` / `phase` / `sideEffect` / `errorCode` ⇒ `persistenceInfoFor` 认得 ⇒ 终局
 * `persistence_failed`）。additive 字段一律 `Object.assign`（`#214`「只减不增」棘轮口径）。
 */
function ledgerProbeUnreadableError(method, cause, runId) {
  const failure = new KitError(
    LEDGER_PROBE_UNREADABLE,
    `Ledger occupancy could not be read for runId=${String(runId)} via store.${method}(); refusing to `
      + "treat an unreadable channel as \"empty\" (a swallowed read error here would let a fresh start "
      + "onto an existing lineage through, straight into the dedup-conflict `persistence_failed` that "
      + "issue #1263 exists to replace)",
    { retryable: false, cause },
  );
  return Object.assign(failure, {
    operation: method,
    phase: LEDGER_PROBE_PHASE,
    sideEffect: "not_started",
    errorCode: terminationErrorCodeForError(cause),
  });
}

/**
 * 读三张表的行数。任一读口 reject（或 resolve 出非数组）⇒ **抛** `ledger_probe_unreadable`；
 * 方法缺席 ⇒ 该通道跳过（记进 `skipped`）。顺序固定：先 `load`、再 `loadEvents`、最后 `listRecoveryRows`，
 * 第一个坏掉的读口就是报出去的那个（不并发：并发会把「哪个读口坏了」变成竞态结果）。
 *
 * @param {{ store: any, runId: string }} ctx
 * @returns {Promise<LedgerOccupancy>}
 */
export async function readLedgerOccupancy({ store, runId }) {
  /** @type {Record<string, number>} */
  const counts = {};
  /** @type {string[]} */
  const probed = [];
  /** @type {string[]} */
  const skipped = [];
  for (const { channel, method } of LEDGER_PROBE_CHANNELS) {
    if (typeof store?.[method] !== "function") {
      skipped.push(channel);
      continue;
    }
    /** @type {unknown} */
    let rows;
    try {
      rows = await store[method](runId);
    } catch (error) {
      throw ledgerProbeUnreadableError(method, error, runId);
    }
    if (!Array.isArray(rows)) {
      throw ledgerProbeUnreadableError(
        method,
        probeShapeError(method, rows === null ? "null" : typeof rows),
        runId,
      );
    }
    counts[channel] = rows.length;
    probed.push(channel);
  }
  const nonEmptyChannels = LEDGER_PROBE_CHANNELS
    .map((entry) => entry.channel)
    .filter((channel) => (counts[channel] ?? 0) > 0);
  return { counts, probed, skipped, nonEmptyChannels };
}

/** 行数那份人读的短串：`rounds=2, events=1, recoveryRows=0`（缺席的通道不写键，也不冒充 0）。 */
function formatCounts(counts) {
  const entries = Object.entries(counts);
  return entries.length === 0 ? "no channel could be probed" : entries.map(([k, v]) => `${k}=${v}`).join(", ");
}

/**
 * 造那一次拒绝的终局错误：`code` 与 `termination.reason` 同名（宿主在 `catch` 里两条路都能分流），
 * `runIdNotFresh` 那份载荷是给 `orchestrator#fail` 的 —— 它据此挑 reason，并把 `runId` /
 * `nonEmptyChannels` / `ledgerRowCounts` 原样搬进 `termination`（**没有** `operation`/`phase`/`sideEffect`：
 * 那三个是 `persistence_failed` 家族的面，本格不是持久化故障，写了就会让宿主按持久化那条分支去排障）。
 *
 * @param {{ runId: string, occupancy: LedgerOccupancy }} input
 * @returns {any}
 */
export function makeRunIdNotFreshFailure({ runId, occupancy }) {
  const { counts, nonEmptyChannels, skipped } = occupancy;
  const detail = `Run start refused: the persisted ledger of runId=${String(runId)} is not empty `
    + `(${formatCounts(counts)}${skipped.length > 0 ? `; not probed: ${skipped.join(", ")}` : ""}). `
    + "A fresh start (no `resume` option, or `resume: false`) requires a NEW runId — `runId` names one "
    + "persisted run lineage, not one logical run (issue #1263, P1(b): a new generation on a non-empty "
    + "ledger is refused fail-closed instead of appending into the previous one). To continue this "
    + "lineage, pass resume: true. See docs/host-consumer-contract.md, \"runId lifecycle\".";
  const failure = new KitError(
    RUN_ID_NOT_FRESH_REASON,
    detail,
    { retryable: false },
  );
  return Object.assign(failure, {
    errorCode: terminationErrorCodeForError(failure),
    runIdNotFresh: {
      runId,
      nonEmptyChannels: [...nonEmptyChannels],
      ledgerRowCounts: { ...counts },
    },
  });
}

/**
 * `fail()` 用那个分类器：错误带着 `runIdNotFresh` 那份载荷 ⇒ 终局 reason 取 `run_id_not_fresh`。
 * 与 `persistenceInfoFor` 同一形状（只认对象、不抛、认不出就 `undefined`）。
 *
 * @param {unknown} error
 * @returns {{ runId: string, nonEmptyChannels: string[], ledgerRowCounts: Record<string, number> } | undefined}
 */
export function runIdNotFreshInfoFor(error) {
  if (!error || typeof error !== "object") return undefined;
  const info = /** @type {any} */ (error).runIdNotFresh;
  return info && typeof info === "object" ? info : undefined;
}
