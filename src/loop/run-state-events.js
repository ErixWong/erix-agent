// @ts-check
//
// issue #1257（store v2 阶段 2-b）：run state 里那批**不可重算事实**的 events 通道双写与续跑合并。
//
// 设计口径（`docs/design/2026-12-27-store-v2-shape.md` §2.3 / §8 步骤 1）：
//   · 写侧把「变化」追加成事件行，`eventKey = <kind>:<该 kind 的单调计数>`（1, 2, 3…）；
//   · 读侧（续跑）把事件 **OR** 进快照恢复出来的状态——**不是替换**：旧账本一行事件都没有，
//     必须仍能只靠快照恢复（阶段 2-d 才删快照通道，本阶段是**双写**）。
//
// 为什么计数序号而不是内容哈希 / 轮号（工单已定，别改）：
//   · 内容哈希：A→B→A 回退会撞键被幂等跳过 ⇒ 账本最后一行不再是真值；
//   · 轮号：同一轮内可能改多次（白板被两次工具调用改了）⇒ 同键异 payload ⇒
//     `TranscriptDedupConflictError`（store 侧幂等口径见 `src/store/transcript-dedup.js`）。
// 续跑时该计数由 `loadEvents(runId)` 里该 kind 的**最大序号**接上（见 `maxOrdinalByKind`——不是
// 行数：写失败会留空洞，按行数播种会重新发出一个已存在的键）。
//
// 读侧的**优先级**（评审三/四/五轮）：快照那一腿存在时，**事件只有在它比快照新时才覆盖**。判据是
// 快照自己带的**事件水位** `deterministic.eventsWatermark`（`{ [kind]: 已收编的最大序号 }`）——
// 与快照同一个 JSON 原子落盘（轮号只到轮粒度、独立提交标记又有「快照落了水位没落」的窗口，两版都
// 被评审否掉）。`round` 列仍照写，只作观测。单调旗标（两个配额 + 两个 folds 旗标）不看水位，永远 OR。
//
// 本模块是纯函数 + 一个不碰 store 的写手：`appendEvent` 由调用方（orchestrator）闭包递进来，
// 读侧的赋值目标（`ctx.*`）由 resume-manager 递进来，这样两侧共用同一份 kind 词表与同一套投影口径。

import { stableFingerprint } from "../compact/fold-summary-journal.js";

/**
 * 引擎侧 kind 词表（§2.3 的 v1 闭集里本阶段用到的那几格；store 侧**不**校 kind 闭集）。
 * @type {Readonly<Record<string, string>>}
 */
export const RUN_STATE_EVENT_KIND = Object.freeze({
  quotaConsumed: "quota-consumed",
  whiteboardUpdate: "whiteboard-update",
  governance: "governance",
  todoUpdate: "todo-update",
  semanticState: "semantic-state",
  foldsChannelAbsent: "store-folds-channel-absent",
  foldsChannelWriteFailed: "store-folds-channel-write-failed",
});

/** 两个一次性配额的 `payload.name`（读侧按名字的存在性判，不按整 key，见 §2.3）。 */
export const QUOTA_EVENT_NAMES = Object.freeze({
  guardExtension: "guardExtension",
  contextWindowRecovery: "contextWindowRecovery",
});

/** 本模块会写的全部 kind（写侧计数、读侧投影、测试断言共用的唯一词表）。 */
export const RUN_STATE_EVENT_KINDS = Object.freeze(Object.values(RUN_STATE_EVENT_KIND));

/**
 * 每个 kind 已落多少行——写侧的 `eventKey` 序号从这里接上。
 * @param {readonly any[]} rows `loadEvents(runId)` 的原样返回
 * @returns {Map<string, number>}
 */
export function countEventKinds(rows) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const row of rows ?? []) {
    const kind = typeof row?.kind === "string" ? row.kind : "";
    if (kind === "") continue;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return counts;
}

/**
 * 每个 kind 的**最大序号**（`eventKey` 的 `:<n>` 后缀）——写侧播种用这一份，**不是**行数。
 * 为什么（评审 P1）：写失败时序号照常前进（见 `syncRunState` 的失败分支），所以账本里会出现
 * 空洞（`quota-consumed:1` 失败、`:2` 成功 ⇒ 只有 1 行）。按行数播种 ⇒ 续跑第一行又拿 `:2`
 * 去撞已存在的 `quota-consumed:2`（同键异 payload ⇒ `TranscriptDedupConflictError`，被吞掉，
 * 该事实永远补不上）。
 * 兜底：没有可解析后缀的既有行（不该出现）⇒ 取行数，至少不会算成 0。
 * @param {readonly any[]} rows
 * @returns {Map<string, number>}
 */
export function maxOrdinalByKind(rows) {
  /** @type {Map<string, number>} */
  const ordinals = new Map();
  for (const row of rows ?? []) {
    const kind = typeof row?.kind === "string" ? row.kind : "";
    if (kind === "") continue;
    const key = typeof row?.eventKey === "string" ? row.eventKey : "";
    const match = /:(\d+)$/u.exec(key);
    const ordinal = match ? Number(match[1]) : 0;
    const safe = Number.isSafeInteger(ordinal) ? ordinal : 0;
    ordinals.set(kind, Math.max(ordinals.get(kind) ?? 0, safe));
  }
  for (const [kind, count] of countEventKinds(rows)) {
    ordinals.set(kind, Math.max(ordinals.get(kind) ?? 0, count));
  }
  return ordinals;
}

/**
 * 一份 run state 的**会话累计轮号**（跨 resume 单调）——`asOfRound`，缺省退回
 * `deterministic.budget.rounds`（两处同值，`src/run-state.js:699,703`）。读不到 ⇒ `undefined`。
 * @param {any} runState
 * @returns {number|undefined}
 */
export function sessionRoundOf(runState) {
  if (Number.isSafeInteger(runState?.asOfRound)) return runState.asOfRound;
  const budgetRounds = runState?.deterministic?.budget?.rounds;
  return Number.isSafeInteger(budgetRounds) ? budgetRounds : undefined;
}

/** 白板拒收审计（`deterministic.boardEvents`）的滑动窗口大小——与 `run-state.js` 的 `slice(-8)` 同源。 */
export const GOVERNANCE_WINDOW = 8;

/**
 * 窗口差分：`next` 相对 `prev` **新追加**的那几项（下标）。
 * 为什么不用「内容指纹集合」判新（评审 P2）：同一窗口里两条 payload 完全相同的拒收事件只写一条；
 * 滑出窗口后再次出现也会被永久跳过 —— 与「新增条目一条一行」不符。
 * 做法：找**最小 k** 使 `next` 以 `prev.slice(k)` 开头（窗口只会在尾部追加、头部滑出），
 * 追加项 = `next.slice(prev.length - k)`。
 * @param {readonly string[]} prev @param {readonly string[]} next
 * @returns {number[]} 追加项在 `next` 里的下标
 */
export function diffGovernanceWindow(prev, next) {
  const before = Array.isArray(prev) ? prev : [];
  const after = Array.isArray(next) ? next : [];
  for (let k = 0; k <= before.length; k += 1) {
    const overlap = before.length - k;
    if (overlap > after.length) continue;
    let match = true;
    for (let i = 0; i < overlap; i += 1) {
      if (before[k + i] !== after[i]) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    const appended = [];
    for (let i = overlap; i < after.length; i += 1) appended.push(i);
    return appended;
  }
  // 两份窗口完全对不上（理论上不会：窗口只增不换）⇒ 保守当作「全是新的」。
  return after.map((_, index) => index);
}

/**
 * 把一条 governance 事件行的 payload 收成引擎内部形状（`{ type, detail, round }`，多余的键丢掉：
 * 指纹只认事实本身，信封字段（`ts` / `eventKey`）不参与「变没变」的判断）。
 * @param {any} payload
 * @returns {{ type: string, detail: string, round?: number }}
 */
function normalizeGovernancePayload(payload) {
  const type = typeof payload?.type === "string" ? payload.type : "";
  const detail = typeof payload?.detail === "string" ? payload.detail : "";
  const round = Number.isSafeInteger(payload?.round) ? payload.round : undefined;
  return { type, detail, ...(round === undefined ? {} : { round }) };
}

/**
 * 一行事件的序号（`eventKey` 的 `:<n>` 后缀）；读不出 ⇒ `0`。
 * @param {any} row @returns {number}
 */
function ordinalOfRow(row) {
  const key = typeof row?.eventKey === "string" ? row.eventKey : "";
  const match = /:(\d+)$/u.exec(key);
  const ordinal = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(ordinal) ? ordinal : 0;
}

/**
 * 从 events 行读出「这批事实的当前值」——**不含**快照，调用方自己做 OR。
 *
 * 口径（§2.3 + 工单）：
 *   · 配额与两个 folds 旗标：按**存在性**判（配额是每条血缘一次，不按整 key）；
 *   · `board` / `todo` / `semantic`：**该 kind 的最后一行**是当前值（追加序 = 真值序）；
 *     该 kind 一行都没有 ⇒ 返回 `undefined`，表示「事件对这件事没表态」，调用方保留快照值；
 *   · `boardEvents`：该 kind 的**最后 `GOVERNANCE_WINDOW` 行**（与 `run-state.js` 的 `slice(-8)`
 *     同一个窗口口径——续跑恢复出来的形状必须与快照那条腿一致）。
 *
 * @param {readonly any[]} rows
 * @returns {{
 *   guardExtensionUsed: boolean,
 *   contextWindowRecoveryUsed: boolean,
 *   storeFoldsChannelAbsent: boolean,
 *   storeFoldsChannelWriteFailed: boolean,
 *   board: string|undefined,
 *   boardEvents: { type: string, detail: string, round?: number }[]|undefined,
 *   todo: any,
 *   semantic: any,
 *   roundOf: { board?: number, boardEvents?: number, todo?: number, semantic?: number },
 *   ordinalOf: { board?: number, boardEvents?: number, todo?: number, semantic?: number },
 *   kindCounts: Map<string, number>,
 * }}
 */
export function readRunStateEvents(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const view = {
    guardExtensionUsed: false,
    contextWindowRecoveryUsed: false,
    storeFoldsChannelAbsent: false,
    storeFoldsChannelWriteFailed: false,
    board: /** @type {string|undefined} */ (undefined),
    boardEvents: /** @type {{ type: string, detail: string, round?: number }[]|undefined} */ (undefined),
    todo: /** @type {any} */ (undefined),
    semantic: /** @type {any} */ (undefined),
    /** @type {{ board?: number, boardEvents?: number, todo?: number, semantic?: number }} 该 kind 最后一行的 `round` */
    roundOf: {},
    /** @type {{ board?: number, boardEvents?: number, todo?: number, semantic?: number }} 该 kind 最后一行的**序号**（`eventKey` 的 `:<n>` 后缀） */
    ordinalOf: {},
    kindCounts: countEventKinds(list),
  };
  /** @type {{ type: string, detail: string, round?: number }[]} */
  const governance = [];
  for (const row of list) {
    const kind = row?.kind;
    if (kind === RUN_STATE_EVENT_KIND.quotaConsumed) {
      const name = row?.payload?.name;
      if (name === QUOTA_EVENT_NAMES.guardExtension) view.guardExtensionUsed = true;
      if (name === QUOTA_EVENT_NAMES.contextWindowRecovery) view.contextWindowRecoveryUsed = true;
    } else if (kind === RUN_STATE_EVENT_KIND.whiteboardUpdate) {
      if (typeof row?.payload?.board === "string") {
        view.board = row.payload.board;
        view.roundOf.board = Number.isSafeInteger(row?.round) ? row.round : undefined;
        view.ordinalOf.board = ordinalOfRow(row);
      }
    } else if (kind === RUN_STATE_EVENT_KIND.governance) {
      governance.push(normalizeGovernancePayload(row?.payload));
      view.roundOf.boardEvents = Number.isSafeInteger(row?.round) ? row.round : undefined;
      view.ordinalOf.boardEvents = ordinalOfRow(row);
    } else if (kind === RUN_STATE_EVENT_KIND.todoUpdate) {
      view.todo = row?.payload;
      view.roundOf.todo = Number.isSafeInteger(row?.round) ? row.round : undefined;
      view.ordinalOf.todo = ordinalOfRow(row);
    } else if (kind === RUN_STATE_EVENT_KIND.semanticState) {
      view.semantic = row?.payload;
      view.roundOf.semantic = Number.isSafeInteger(row?.round) ? row.round : undefined;
      view.ordinalOf.semantic = ordinalOfRow(row);
    } else if (kind === RUN_STATE_EVENT_KIND.foldsChannelAbsent) {
      view.storeFoldsChannelAbsent = true;
    } else if (kind === RUN_STATE_EVENT_KIND.foldsChannelWriteFailed) {
      view.storeFoldsChannelWriteFailed = true;
    }
  }
  if (governance.length > 0) view.boardEvents = governance.slice(-GOVERNANCE_WINDOW);
  return view;
}

/**
 * 读侧合并（**OR，不是替换**）：把事件里的事实并进已经由快照恢复过的 `ctx`。
 *
 * 位置是判据：必须排在两次 `applyRestoredRunState` **之后**（与 `quota-ledger` 那两条腿同一条纪律，
 * 见 `resume-manager.js`）——它们是赋值、能把 true 压回 false，只有排在最后的腿才抬得回来。
 * 只有事件**真的表了态**才赋值：旧账本没有事件 ⇒ 一次赋值都不发生 ⇒ 续跑行为与今天逐字一致。
 *
 * @param {{
 *   governorState: { guardExtensionUsed?: boolean, contextWindowRecoveryUsed?: boolean, storeFoldsChannelAbsent?: boolean, storeFoldsChannelWriteFailed?: boolean },
 *   board?: string, boardEvents?: any[], todoState?: any, semanticState?: any,
 *   currentRunState?: any,
 * }} ctx
 * @param {readonly any[]} rows
 * @returns {ReturnType<typeof readRunStateEvents>} 投影结果（调用方可拿去播种写侧计数）
 */
export function applyRunStateEventsToResumeContext(ctx, rows) {
  const view = readRunStateEvents(rows);
  if (ctx?.governorState && typeof ctx.governorState === "object") {
    if (view.guardExtensionUsed) ctx.governorState.guardExtensionUsed = true;
    if (view.contextWindowRecoveryUsed) ctx.governorState.contextWindowRecoveryUsed = true;
    if (view.storeFoldsChannelAbsent) ctx.governorState.storeFoldsChannelAbsent = true;
    if (view.storeFoldsChannelWriteFailed) ctx.governorState.storeFoldsChannelWriteFailed = true;
  }
  // 值型事实的优先级（评审三/四/五轮）：**快照那一腿在场时，事件只有「快照还没收编它」才覆盖**。
  // 判据是快照自己带的**事件水位** `deterministic.eventsWatermark`（`{ [kind]: 已收编的最大序号 }`）：
  // 与快照同一个 JSON **原子**落盘，所以不存在「快照落了、水位没落」的窗口（前两版的轮号 / 独立提交
  // 标记都有那个窗口，评审四/五轮 P1）。某 kind 的最后一行序号 **严格大于** 水位里该 kind 的序号
  // 才是比快照新的事实；快照没有水位（旧档 / 没写过事件）⇒ 水位按 0 算 ⇒ 事件全权。
  // 没有快照（`ctx.currentRunState` 缺席 / 删掉 `.state.json`）⇒ 事件全权。
  const snapshot = ctx?.currentRunState ?? null;
  const watermark = snapshot?.deterministic?.eventsWatermark;
  const absorbed = (/** @type {string} */ kind) => (
    Number.isSafeInteger(watermark?.[kind]) ? watermark[kind] : 0
  );
  const isFresher = (/** @type {string} */ kind, /** @type {number|undefined} */ ordinal) => (
    snapshot === null || (typeof ordinal === "number" && ordinal > absorbed(kind))
  );
  if (view.board !== undefined && isFresher("whiteboard-update", view.ordinalOf.board)) {
    ctx.board = view.board;
  }
  if (view.boardEvents !== undefined && isFresher("governance", view.ordinalOf.boardEvents)) {
    ctx.boardEvents = view.boardEvents;
  }
  if (view.todo !== undefined && isFresher("todo-update", view.ordinalOf.todo)) ctx.todoState = view.todo;
  if (view.semantic !== undefined && isFresher("semantic-state", view.ordinalOf.semantic)) {
    ctx.semanticState = view.semantic;
  }
  return view;
}

/**
 * 把一份 run state 摊成「要写的事件候选」——顺序即写入顺序。
 *
 * 「无事实不写键」在 run state 侧的体现（`src/run-state.js`）：`deterministic.board` 只在真非空时
 * 存在、`guardExtension` / `contextWindowRecovery` / 两个 folds 旗标只在真为 true 时存在。
 * 所以这里的判据是「键在场 = 事实成立」，不需要再判一次 false。
 *
 * @param {any} runState `runLoopState.currentRunState`（含 `deterministic` 与 `semantic`）
 * @param {{ boardEvents?: readonly any[] }} [options] `boardEvents`：未截断的白板拒收列表（缺省取
 *   `deterministic.boardEvents`，那是 `slice(-8)` 的窗口）
 * @returns {{ slot?: string, sequence?: string, kind: string, payload: object, omitIfUnwritten?: boolean }[]}
 */
export function collectRunStateEventFacts(runState, { boardEvents } = {}) {
  const deterministic = runState?.deterministic ?? {};
  // 白板拒收审计的**未截断**列表（评审 P2）：`deterministic.boardEvents` 是 `slice(-8)` 的窗口，
  // 8 条全一样时「窗口没变」与「又新增一条一样的」不可分辨 ⇒ 调用方递进内存里的完整列表。
  const governanceSource = boardEvents ?? deterministic.boardEvents;
  /** @type {{ slot?: string, sequence?: string, kind: string, payload: object, omitIfUnwritten?: boolean }[]} */
  const facts = [];
  // 配额：一条血缘一次 ⇒ 每个名字一个槽位，写一次就够（A→B→A 的回退不适用于布尔配额）。
  if (deterministic.guardExtension?.used === true) {
    facts.push({
      slot: `quota:${QUOTA_EVENT_NAMES.guardExtension}`,
      kind: RUN_STATE_EVENT_KIND.quotaConsumed,
      payload: { name: QUOTA_EVENT_NAMES.guardExtension },
    });
  }
  if (deterministic.contextWindowRecovery?.used === true) {
    facts.push({
      slot: `quota:${QUOTA_EVENT_NAMES.contextWindowRecovery}`,
      kind: RUN_STATE_EVENT_KIND.quotaConsumed,
      payload: { name: QUOTA_EVENT_NAMES.contextWindowRecovery },
    });
  }
  // 白板整块：**变化**才写，**包括清空**（评审 P1：清空若不发事件，读侧「该 kind 最后一行 =
  // 真值」会把旧白板又抬回来 ⇒ 快照里的空板被旧事件复活）。
  // 冷启动（从没写过白板）不写空板：`omitIfUnwritten` 让写手在「这个槽位从没写过」时跳过。
  const board = typeof deterministic.board === "string" ? deterministic.board : "";
  facts.push({
    slot: "board",
    kind: RUN_STATE_EVENT_KIND.whiteboardUpdate,
    payload: { board },
    omitIfUnwritten: board === "",
  });
  // 白板拒收审计：一条一行。**不做内容指纹去重**（评审 P2：同一窗口里两条一样的拒收事件会被吞成
  // 一条，滑出窗口后再出现也被永久跳过）——这里按窗口顺序原样列出，由写手用 `diffGovernanceWindow`
  // 跟上一轮的窗口差分，只写**新追加**的那几项。
  for (const event of Array.isArray(governanceSource) ? governanceSource : []) {
    const payload = normalizeGovernancePayload(event);
    if (payload.type === "") continue;
    facts.push({
      sequence: "governance",
      kind: RUN_STATE_EVENT_KIND.governance,
      payload,
    });
  }
  if (deterministic.todo !== undefined && deterministic.todo !== null) {
    facts.push({
      slot: "todo",
      kind: RUN_STATE_EVENT_KIND.todoUpdate,
      payload: /** @type {object} */ (deterministic.todo),
    });
  }
  // `semantic` 是顶层键（不在 `deterministic` 里）。「没东西可写」有两个诱饵形状：
  //   · `{ status: "absent" }`——`normalizeSemantic(undefined)` 的无事实形状；
  //   · `{ status: "stale", text: "", semanticStateVersion: null }`——上一跑落盘的 `absent` 被**续跑**
  //     重新归一时因版本对不上长成 stale（实测：没挂 `semanticStateProvider` 的 run 一 resume 就写出
  //     一行空 semantic，还顺手造出 `.events.jsonl` 侧车）。
  // 所以判据不是 status 而是**有没有正文**：空 text = 没有这件事（「无事实不写键」，与 `run-state.js`
  // 的 `board` / `guardExtension` 同一个口径）。有正文的 stale 仍是事实（旧小抄内容本身有信息量）。
  const semantic = runState?.semantic;
  if (semantic && typeof semantic === "object" && typeof semantic.text === "string" && semantic.text !== "") {
    facts.push({
      slot: "semantic",
      kind: RUN_STATE_EVENT_KIND.semanticState,
      payload: /** @type {object} */ (semantic),
    });
  }
  if (deterministic.storeFoldsChannelAbsent === true) {
    facts.push({
      slot: "storeFoldsChannelAbsent",
      kind: RUN_STATE_EVENT_KIND.foldsChannelAbsent,
      payload: {},
    });
  }
  if (deterministic.storeFoldsChannelWriteFailed === true) {
    facts.push({
      slot: "storeFoldsChannelWriteFailed",
      kind: RUN_STATE_EVENT_KIND.foldsChannelWriteFailed,
      payload: {},
    });
  }
  return facts;
}

/**
 * 写侧：把 run state 里**变了**的不可重算事实追加进 events 通道。
 *
 * 三条纪律：
 *   1. **只在值真的变了时追加**：与「上次写过的值」（内存里记一份，续跑由读侧 `seedFromEventRows`
 *      从 `loadEvents` 的最后一行初始化）比指纹，相同 ⇒ 一行都不写。
 *   2. **能力缺席 ⇒ 静默跳过**：`appendEvent` 由调用方递进来，调用方自己先探能力（frozen / notes
 *      那类宿主 store 没有这一格 ⇒ 不许报错、也不发降级事件）。
 *   3. **写失败非致命**：快照这一腿照写、且要到阶段 2-d 才退役，所以事件少一行不丢真值；
 *      失败经 `onWriteError` 记账（orchestrator 递的是 `errorLedger`，会进 `deterministic.unpersisted`），
 *      但**不抛**——否则一个辅助通道的抖动就能把整条 run 判成 `persistence_failed`。
 *      计数器照常前进：那一行的序号已经被用掉了，留着不前进只会让下一次写拿同键携新 payload
 *      ⇒ 撞 store 的幂等冲突口径。
 *
 * @param {{
 *   appendEvent: (record: { eventKey: string, kind: string, payload: object, ts: string }) => Promise<any>,
 *   onWriteError?: (error: unknown, record: any) => void,
 *   now?: () => string,
 * }} options
 * @returns {{
 *   syncRunState: (runState: any, options?: { boardEvents?: readonly any[] }) => Promise<any[]>,
 *   seedFromEventRows: (rows: readonly any[]) => void,
 *   watermark: () => Record<string, number>,
 *   kindCounts: () => Record<string, number>,
 *   appendedCount: () => number,
 * }}
 */
export function createRunStateEventWriter({ appendEvent, onWriteError, now = () => new Date().toISOString() }) {
  /** @type {Map<string, number>} 每个 kind 已分配出去的最大序号（= 下一个序号 - 1） */
  const kindCounts = new Map();
  /**
   * 每个 kind **真的落盘**的最大序号（水位用这一份，不是 `kindCounts`）。评审六轮 P1：写失败时
   * `kindCounts` 照常前进（那一格已经分配出去，回退会让下一行拿同键携新 payload 撞冲突），但那一行
   * **不存在**——把它算进水位，续跑从已落盘行播种后会把同一个序号重新分配出去，而旧快照的水位已经
   * 是那个数 ⇒ 新事实（序号 ≤ 水位）被读侧当「已收编」丢掉。
   * @type {Map<string, number>}
   */
  const writtenOrdinals = new Map();
  /** @type {Map<string, string>} 槽位 → **已成功落盘**的值的指纹（未在场 = 从没写成功过） */
  const written = new Map();
  /** @type {string[]} 已记账的 governance 条目指纹（按追加序，**不截窗口**——窗口差分要对齐完整序列） */
  let governanceAccounted = /** @type {string[]} */ ([]);
  /**
   * 没写成的记录（评审：写失败不许把事实丢掉）。重试时用**同一个键**：
   *   · 上一次其实没落盘 ⇒ 这次落盘；
   *   · 上一次落了盘但调用抛了（文件介质 `statStamp`/`close` 那一带会这样）⇒ 同键同 payload ⇒
   *     `appendEvent` 返 `false`（幂等），**不会多出一行**。
   * @type {{ record: any, slot?: string, fingerprint: string }[]}
   */
  let pending = [];
  let appended = 0;

  /**
   * 续跑播种：**最大序号**接上（不是行数——写失败会留空洞，按行数播种会撞已存在的键，评审 P1），
   * 并把**最后一行的 payload** 当作「上次写过的值」，这样续跑后第一次 `refreshRunState` 不会把
   * 同一件事再写一遍。
   * @param {readonly any[]} rows
   */
  const seedFromEventRows = (rows) => {
    for (const [kind, ordinal] of maxOrdinalByKind(rows)) {
      kindCounts.set(kind, Math.max(kindCounts.get(kind) ?? 0, ordinal));
      writtenOrdinals.set(kind, Math.max(writtenOrdinals.get(kind) ?? 0, ordinal));
    }
    /** @type {string[]} */
    const governanceFingerprints = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const kind = row?.kind;
      if (kind === RUN_STATE_EVENT_KIND.quotaConsumed) {
        const name = row?.payload?.name;
        if (name === QUOTA_EVENT_NAMES.guardExtension) {
          written.set(`quota:${QUOTA_EVENT_NAMES.guardExtension}`, stableFingerprint({ name }));
        }
        if (name === QUOTA_EVENT_NAMES.contextWindowRecovery) {
          written.set(`quota:${QUOTA_EVENT_NAMES.contextWindowRecovery}`, stableFingerprint({ name }));
        }
      } else if (kind === RUN_STATE_EVENT_KIND.whiteboardUpdate) {
        written.set("board", stableFingerprint({ board: row?.payload?.board }));
      } else if (kind === RUN_STATE_EVENT_KIND.governance) {
        governanceFingerprints.push(stableFingerprint(normalizeGovernancePayload(row?.payload)));
      } else if (kind === RUN_STATE_EVENT_KIND.todoUpdate) {
        written.set("todo", stableFingerprint(row?.payload));
      } else if (kind === RUN_STATE_EVENT_KIND.semanticState) {
        written.set("semantic", stableFingerprint(row?.payload));
      } else if (kind === RUN_STATE_EVENT_KIND.foldsChannelAbsent) {
        written.set("storeFoldsChannelAbsent", stableFingerprint({}));
      } else if (kind === RUN_STATE_EVENT_KIND.foldsChannelWriteFailed) {
        written.set("storeFoldsChannelWriteFailed", stableFingerprint({}));
      }
    }
    // **不截窗口**：账本里的 governance 行是完整序列，差分要拿完整序列对齐（读侧才取最后 8 行）。
    if (governanceFingerprints.length > 0) governanceAccounted = governanceFingerprints;

  };

  /** 记一笔「这一行真的落盘了」（水位只认落盘的行）。 @param {any} record */
  const noteWritten = (record) => {
    const kind = typeof record?.kind === "string" ? record.kind : "";
    if (kind === "") return;
    const ordinal = ordinalOfRow(record);
    if (ordinal > (writtenOrdinals.get(kind) ?? 0)) writtenOrdinals.set(kind, ordinal);
  };

  /** @param {{ kind: string, payload: object }} fact @param {number|undefined} round */
  const allocate = (fact, round) => {
    const next = (kindCounts.get(fact.kind) ?? 0) + 1;
    kindCounts.set(fact.kind, next);
    return {
      eventKey: `${fact.kind}:${next}`,
      kind: fact.kind,
      ...(round === undefined ? {} : { round }),
      payload: fact.payload,
      ts: now(),
    };
  };

  /**
   * 与上次写过的值比对，只追加变了的那些。
   * @param {any} runState
   * @param {{ boardEvents?: readonly any[] }} [options] 未截断的白板拒收列表（透传给 `collectRunStateEventFacts`）
   * @returns {Promise<any[]>} 本次真的写出去（或尝试过）的事件行
   */
  const syncRunState = async (runState, options = {}) => {
    /** @type {any[]} */
    const writtenThisRound = [];
    // 事件的 `round` 列 = 写这一刻的会话累计轮号（`asOfRound` / `deterministic.budget.rounds`，
    // 见 `src/run-state.js`）。**只作观测**：读侧判新旧用的是事件序号与快照水位，不看 round。
    const round = sessionRoundOf(runState);
    // ① 先把上一轮没写成的重试掉（**同一个键**：幂等 ⇒ 不会多出一行）。
    const stillPending = [];
    for (const entry of pending) {
      try {
        await appendEvent(entry.record);
        appended += 1;
        noteWritten(entry.record);
        if (entry.slot !== undefined) written.set(entry.slot, entry.fingerprint);
      } catch (error) {
        stillPending.push(entry);
        if (onWriteError) onWriteError(error, entry.record);
      }
    }
    pending = stillPending;

    // ② 新事实。
    const facts = collectRunStateEventFacts(runState, options);
    /** @type {any[]} */
    const queue = [];
    // governance：拿完整序列做窗口差分（重复项各写一行；滑出窗口后重现也再写）。
    // **顺序是口径**（评审三轮 P2）：还有 governance 在 `pending` 里没写成时，这一轮不排新的——
    // 否则重试落盘会排在更新的事件后面（账本追加序变成 g1, g3, g2），读侧按追加序取的窗口就错了。
    const governancePending = pending.some((entry) => entry.slot === undefined);
    if (!governancePending) {
      const governanceFacts = facts.filter((fact) => fact.sequence === "governance");
      const nextWindow = governanceFacts.map((fact) => stableFingerprint(fact.payload));
      for (const index of diffGovernanceWindow(governanceAccounted, nextWindow)) {
        // 记账在**创建时**就占位（写失败由 `pending` 用同一个键重试，续跑则由 `seedFromEventRows`
        // 从账本行重建这份序列）——否则失败的条目下一轮会被当成新条目再分配一个键。
        governanceAccounted.push(nextWindow[index]);
        queue.push(governanceFacts[index]);
      }
    }
    for (const fact of facts) {
      if (fact.sequence === "governance") continue;
      const fingerprint = stableFingerprint(fact.payload);
      // 这一格还有没写成的在重试队列里 ⇒ 别另开一条（否则同一件事会写两行）。
      // 但如果当前值**已经变了**（评审三轮 P2：有界进展），把那条过期的 pending 丢掉、改排当前值：
      // 否则一个一直写失败的槽位会把新值永远堵在后面。
      const pendingIndex = pending.findIndex((entry) => entry.slot === fact.slot);
      if (pendingIndex >= 0) {
        if (pending[pendingIndex].fingerprint === fingerprint) continue;
        pending.splice(pendingIndex, 1);
      }
      if (fact.omitIfUnwritten === true && !written.has(fact.slot)) continue;
      if (written.get(fact.slot) === fingerprint) continue;
      queue.push(fact);
    }
    for (const fact of queue) {
      const record = allocate(fact, round);
      const fingerprint = stableFingerprint(fact.payload);
      writtenThisRound.push(record);
      try {
        await appendEvent(record);
        appended += 1;
        noteWritten(record);
        if (fact.slot !== undefined) written.set(fact.slot, fingerprint);
      } catch (error) {
        // 序号**不回退**（那一格已经分配出去了：回退会让下一行拿同键携新 payload ⇒ 撞 store 的幂等
        // 冲突口径）；这条记录进 `pending`，下一轮用**同一个键**重试。
        pending.push({ record, ...(fact.slot === undefined ? {} : { slot: fact.slot }), fingerprint });
        if (onWriteError) onWriteError(error, record);
      }
    }
    return writtenThisRound;
  };

  return {
    syncRunState,
    seedFromEventRows,
    /**
     * 事件水位：本快照要收编到的事件最大序号（按 kind，**只算真的落盘的行**）。
     * 写进 run state 的 `deterministic.eventsWatermark`。
     * 只导出**引擎自己的 kind**（评审六轮 P2）：`loadEvents` 里可能有宿主自己写的 kind（`cancel`
     * 或任意长名字），把它们抄进快照会把 run state 的体积兜底撑破（`boundRunState` 的 64 KiB 上限）。
     */
    watermark: () => Object.fromEntries(
      [...writtenOrdinals].filter(([kind]) => RUN_STATE_EVENT_KINDS.includes(kind)),
    ),
    kindCounts: () => Object.fromEntries(kindCounts),
    appendedCount: () => appended,
  };
}
