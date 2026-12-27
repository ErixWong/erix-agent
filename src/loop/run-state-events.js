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
// 续跑时该计数由 `loadEvents(runId)` 里**该 kind 的行数**接上（见 `countEventKinds`）。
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
 * 从 events 行读出「这批事实的当前值」——**不含**快照，调用方自己做 OR。
 *
 * 口径（§2.3 + 工单）：
 *   · 配额与两个 folds 旗标：按**存在性**判（配额是每条血缘一次，不按整 key）；
 *   · `board` / `todo` / `semantic`：**该 kind 的最后一行**是当前值（追加序 = 真值序）；
 *     该 kind 一行都没有 ⇒ 返回 `undefined`，表示「事件对这件事没表态」，调用方保留快照值；
 *   · `boardEvents`：该 kind 的**全部**行，按追加序。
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
      if (typeof row?.payload?.board === "string") view.board = row.payload.board;
    } else if (kind === RUN_STATE_EVENT_KIND.governance) {
      governance.push(normalizeGovernancePayload(row?.payload));
    } else if (kind === RUN_STATE_EVENT_KIND.todoUpdate) {
      view.todo = row?.payload;
    } else if (kind === RUN_STATE_EVENT_KIND.semanticState) {
      view.semantic = row?.payload;
    } else if (kind === RUN_STATE_EVENT_KIND.foldsChannelAbsent) {
      view.storeFoldsChannelAbsent = true;
    } else if (kind === RUN_STATE_EVENT_KIND.foldsChannelWriteFailed) {
      view.storeFoldsChannelWriteFailed = true;
    }
  }
  if (governance.length > 0) view.boardEvents = governance;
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
  if (view.board !== undefined) ctx.board = view.board;
  if (view.boardEvents !== undefined) ctx.boardEvents = view.boardEvents;
  if (view.todo !== undefined) ctx.todoState = view.todo;
  if (view.semantic !== undefined) ctx.semanticState = view.semantic;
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
 * @returns {{ slot: string, kind: string, payload: object }[]}
 */
export function collectRunStateEventFacts(runState) {
  const deterministic = runState?.deterministic ?? {};
  /** @type {{ slot: string, kind: string, payload: object }[]} */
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
  // 白板整块：**非空变化**才写。显式清空（`board` 键消失）不发事件——快照这一腿仍照写，
  // 空板由快照那一条腿恢复（阶段 2-d 删快照前要另定「清空」这件事的 kind，见工单遗留项）。
  if (typeof deterministic.board === "string" && deterministic.board !== "") {
    facts.push({
      slot: "board",
      kind: RUN_STATE_EVENT_KIND.whiteboardUpdate,
      payload: { board: deterministic.board },
    });
  }
  // 白板拒收审计：一条一行。槽位用**内容指纹**而不是下标——`deterministic.boardEvents` 是
  // `slice(-8)` 的滑动窗口（`run-state.js`），按下标数会在窗口开始滑动后永久错位。
  for (const event of Array.isArray(deterministic.boardEvents) ? deterministic.boardEvents : []) {
    const payload = normalizeGovernancePayload(event);
    if (payload.type === "") continue;
    facts.push({
      slot: `governance:${stableFingerprint(payload)}`,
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
 *   syncRunState: (runState: any) => Promise<any[]>,
 *   seedFromEventRows: (rows: readonly any[]) => void,
 *   kindCounts: () => Record<string, number>,
 *   appendedCount: () => number,
 * }}
 */
export function createRunStateEventWriter({ appendEvent, onWriteError, now = () => new Date().toISOString() }) {
  /** @type {Map<string, number>} 每个 kind 已写过多少行（= 下一个序号 - 1） */
  const kindCounts = new Map();
  /** @type {Map<string, string>} 槽位 → 上次写过的值的指纹（未在场 = 从没写过） */
  const written = new Map();
  let appended = 0;

  /**
   * 续跑播种：行数接上序号，**最后一行的 payload** 当作「上次写过的值」，
   * 这样续跑后第一次 `refreshRunState` 不会把同一件事再写一遍。
   * @param {readonly any[]} rows
   */
  const seedFromEventRows = (rows) => {
    for (const [kind, count] of countEventKinds(rows)) {
      kindCounts.set(kind, Math.max(kindCounts.get(kind) ?? 0, count));
    }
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
        const payload = normalizeGovernancePayload(row?.payload);
        written.set(`governance:${stableFingerprint(payload)}`, stableFingerprint(payload));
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
  };

  /**
   * 与上次写过的值比对，只追加变了的那些。
   * @param {any} runState
   * @returns {Promise<any[]>} 本次真的写出去（或尝试过）的事件行
   */
  const syncRunState = async (runState) => {
    /** @type {any[]} */
    const writtenThisRound = [];
    for (const fact of collectRunStateEventFacts(runState)) {
      const fingerprint = stableFingerprint(fact.payload);
      if (written.get(fact.slot) === fingerprint) continue;
      written.set(fact.slot, fingerprint);
      const next = (kindCounts.get(fact.kind) ?? 0) + 1;
      kindCounts.set(fact.kind, next);
      const record = {
        eventKey: `${fact.kind}:${next}`,
        kind: fact.kind,
        payload: fact.payload,
        ts: now(),
      };
      appended += 1;
      writtenThisRound.push(record);
      try {
        await appendEvent(record);
      } catch (error) {
        if (onWriteError) onWriteError(error, record);
      }
    }
    return writtenThisRound;
  };

  return {
    syncRunState,
    seedFromEventRows,
    kindCounts: () => Object.fromEntries(kindCounts),
    appendedCount: () => appended,
  };
}
