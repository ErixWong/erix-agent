// @ts-check
// issue #1277（阶段 3-b，方案 C）：**宿主预写只「收件」，引擎物化**的待办队列原语。
//
// 背景（为什么要换分工，见 docs/design/2026-12-27-store-v2-shape.md §5）：今天宿主经
// `appendUserTurn` 自己决定 `(round, seq)` 并把正文直接写进 `messages`（复用 `max(round)`）。
// 宿主看不到引擎私有状态 ⇒ 三种崩法都对不上号（crash1 问答序错、读到写之间引擎又开一轮号过期、
// #1192 作废轮撞 `rounds (key, round)` 主键 ⇒ `persistence_failed`）。
//
// 方案 C 把分工改成：
//   · 宿主**只收件**：`appendUserTurn` 不再写 `(round, seq)` 的 message 行，而是往 `events` 通道
//     追加一行 `kind: "input-pending"`（`ext_id` + 正文 + `ts`）。宿主不碰 `messages`、不碰轮号。
//   · 引擎**物化**：在「结清/补跑完崩溃现场之后、开新轮之前」把待办写成 message 行
//     （`round = 新轮, seq = 0, origin: "host"`）。
//   · 未物化的待办由 `load()` 投影在**尾部**（宿主/显示仍看得见「还有一句在等」）。
//
// 本模块只放**数据形状 + 编解码 + 取未物化**这一层纯函数（不含写盘/读盘、不含轮号），
// 这样宿主侧（appendUserTurn 收件）与引擎侧（物化）共用同一份口径，且能单测。
//
// **C1「取待办 + 写消息」原子的落点**：待办事件行**只追加、永不删除**（与所有 events 行同命）。
// 「已消费」是一个**派生谓词**——待办的 `extId` 是否已作为 message 行的 `extId` 落进账本。于是
// 物化 = 「读未物化待办 → 按 `extId` 写一条 message 行（其幂等键绑死 `extId`）」：重放时同一
// `extId` 的 message 行已在场 ⇒ `appendMessage` 幂等跳过 ⇒ **提问恰一次**，无需「先撤回待办」。
// 把「撤回成功但消息照样被消费」这个分两步的坑消在结构里，而不是靠调用顺序。

/** `events` 通道里待办输入行的 `kind`（宿主写、引擎读）。 */
export const INPUT_PENDING_EVENT_KIND = "input-pending";

/**
 * issue #1277（方案 C，评审二轮 P1）：`projectPendingInputs` 造的**投影伪行**上的专属 Symbol 哨兵。
 * 真实 JSON 账本行经盘上往返不可能带 Symbol 键，故它是「投影伪行 vs 真实行」的可靠分界；占用判据
 * 只排带此哨兵的行，而不排 `pending: true`（真实行也可能带 `pending`）。`pending: true` 仍供宿主显示/引擎剥离。
 * @type {symbol}
 */
export const PENDING_PROJECTION_MARKER = Symbol("inputPendingProjection");

/**
 * issue #1313：**引擎读口的统一剥离判据**——一行是否 `projectPendingInputs` 造的投影伪行。
 * 判据与投影侧同源、与 `appendUserTurn`（`src/store/append-user-turn.js`）/ 占用判据
 * （`src/loop/run-start-guard.js`）同一份口径：只认 Symbol 哨兵 `PENDING_PROJECTION_MARKER`，
 * **不认 `pending: true`**——内置 `appendRound` 不拒额外字段，真实账本行也可能带它
 * （排它会把真实行当伪行）。`load()` 把伪行投在尾部，任何遍历 `load()` 输出的引擎读口
 * （含 recall，#1313）都必须先按本判据剥离：伪行不是已落位的账本内容。
 * @param {any} row
 * @returns {boolean}
 */
export function isPendingProjectionRow(row) {
  return row?.[PENDING_PROJECTION_MARKER] === true;
}

/**
 * 待办事件行的幂等键（`appendEvent` 的 `eventKey`）。绑死 `extId` ⇒ 同一句重复收件 = 同键同
 * payload ⇒ 幂等 no-op（不会攒出两条待办）。`extId` 缺失时调用方应先生成一个稳定 id 再进来。
 * @param {string} extId 宿主侧 messageId（run 内唯一，对应 §2.1 的 `UNIQUE (key, ext_id)`）。
 * @returns {string}
 */
export function inputPendingEventKey(extId) {
  return `${INPUT_PENDING_EVENT_KIND}:${String(extId)}`;
}

/**
 * 把一句宿主输入编成待办 payload 里的**正文消息对象**。
 * 优先用调用方给的规范化 `message`（逐字保留，含 `meta.source` 等）；只给 `text` 时兜底成一条
 * 普通 user 文本消息。引擎物化时原样写这条 message，保证「宿主递进来的话」不丢形状。
 * @param {{ message?: any, text?: string }} source
 * @param {string} extId
 * @returns {any} 规范化消息对象（`role: "user"`）。
 */
export function pendingUserMessage(source, extId) {
  if (source && source.message !== undefined && source.message !== null) {
    // 逐字存：不反推 origin、不改 meta（§12.2：origin 由写入方声明，正文逐字存）。
    return source.message;
  }
  const text = typeof source?.text === "string" ? source.text : "";
  return {
    role: "user",
    meta: { source: "host-input", extId },
    content: [{ type: "text", text }],
  };
}

/**
 * 编一条待办事件行（交给 `store.appendEvent(runId, row)`）。
 * @param {{ extId: string, message?: any, text?: string, ts?: string }} input
 * @returns {{ eventKey: string, kind: string, payload: { extId: string, message: any, ts?: string }, ts?: string }}
 */
export function encodeInputPendingEvent(input) {
  const extId = String(input.extId);
  const message = pendingUserMessage(input, extId);
  const payload = /** @type {{ extId: string, message: any, ts?: string }} */ ({
    extId,
    message,
    ...(input.ts === undefined ? {} : { ts: input.ts }),
  });
  return {
    eventKey: inputPendingEventKey(extId),
    kind: INPUT_PENDING_EVENT_KIND,
    payload,
    ...(input.ts === undefined ? {} : { ts: input.ts }),
  };
}

/**
 * 这行是不是待办事件行（读侧过滤用；store 侧不校 kind 闭集，所以读侧自己认）。
 * @param {any} row `loadEvents` 返回的一行。
 * @returns {boolean}
 */
export function isInputPendingEvent(row) {
  return Boolean(row) && row.kind === INPUT_PENDING_EVENT_KIND;
}

/**
 * 解一条待办事件行。形状不对（非该 kind / 缺 payload / 缺 extId）⇒ `null`（读侧跳过，不抛）。
 * @param {any} row
 * @returns {{ extId: string, message: any, ts?: string } | null}
 */
export function decodeInputPendingEvent(row) {
  if (!isInputPendingEvent(row)) return null;
  const payload = row.payload;
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.extId !== "string" || payload.extId === "") return null;
  if (payload.message === undefined || payload.message === null) return null;
  return {
    extId: payload.extId,
    message: payload.message,
    ...(typeof payload.ts === "string" ? { ts: payload.ts } : {}),
  };
}

/**
 * 取**未物化**的待办（按 `loadEvents` 的追加顺序）。
 * 「已物化」判据：该待办的 `extId` 已作为 message 行的 `extId` 在场。`materializedExtIds` 由调用方
 * 从账本里已落位的 message 行收集（引擎物化侧 / `load()` 投影侧各自提供）。
 * @param {any[]} eventRows `loadEvents(runId)` 的返回。
 * @param {Iterable<string>} [materializedExtIds] 已落进 `messages` 的 `extId` 集合。
 * @returns {{ extId: string, message: any, ts?: string }[]} 未物化待办，追加序。
 */
export function collectUnmaterializedPending(eventRows, materializedExtIds) {
  const done = new Set(materializedExtIds ? [...materializedExtIds] : []);
  /** @type {{ extId: string, message: any, ts?: string }[]} */
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(eventRows) ? eventRows : []) {
    const item = decodeInputPendingEvent(row);
    if (item === null) continue;
    // 同 extId 去重（正常不会重，appendEvent 已幂等；这里防读侧拿到重复行时投影两次）。
    if (done.has(item.extId) || seen.has(item.extId)) continue;
    seen.add(item.extId);
    out.push(item);
  }
  return out;
}

/**
 * **宿主收件写**（方案 C 的宿主侧入口）：把一句输入写成一行 `input-pending` 事件，不碰 `messages`、
 * 不碰轮号。宿主用 `store.appendEvent(runId, row)`，幂等键绑 `extId` ⇒ 同句重复收件幂等 no-op。
 * 与 `appendUserTurn` 的旧行为不同：这里**不**结算悬空 `tool_use`（结清是引擎物化时的事，宿主看不到
 * 引擎私有状态，也不该碰轮通道）。
 * @param {{ appendEvent?: (runId:string, event:object)=>Promise<boolean> }} store
 * @param {{ key: string, extId: string, message?: any, text?: string, ts?: string }} input
 * @returns {Promise<{ key: string, eventKey: string, extId: string, written: boolean, record?: any }>}
 */
export async function appendUserInputPending(store, input) {
  if (!store || typeof store.appendEvent !== "function") {
    throw new TypeError("store.appendEvent is required to receive a pending input (issue #1277)");
  }
  const key = String(input.key);
  const extId = String(input.extId);
  // issue #1277（评审 P3）：空 `extId` 会编出一条解码器拒收、永不物化的待办事件 ⇒ 写入口就拒（防直接调用绕过 appendUserTurn）。
  if (extId === "") {
    throw new TypeError("appendUserInputPending: extId must be a non-empty string (issue #1277)");
  }
  const record = encodeInputPendingEvent({ extId, message: input.message, text: input.text, ts: input.ts });
  const written = await store.appendEvent(key, record);
  return { key, eventKey: record.eventKey, extId, written: Boolean(written), record };
}

/**
 * **`load()` 尾部投影**（方案 C 的宿主/显示侧）：把未物化的待办接在账本行**尾部**，让宿主仍看得见
 * 「还有一句在等」。返回**新数组**（不改 `records`）。
 *
 * **C3 的落点**：每条伪行带 `pending: true` 标记 + `extId`。引擎自己读账本的口（resume 锚点/结清/
 * 补水、折叠等）必须把这些 `pending` 伪行**剥离**后再算——它们不是「已落位的消息」，混进去会让模型
 * 看到一条还没物化的正文。所以「投影在尾部」与「引擎读口不混入」不矛盾：投影是给宿主视图的，伪行
 * 自带可剥离的标记。
 *
 * 伪行形状与宿主预写行同形（单条 `user` + 纯 text），额外挂 `pending` / `extId`，轮号取
 * 「账本最大轮 + 1」占位（不代表已开轮，仅投影显示用）。
 * @param {any[]} records `store.load()` / `foldMessageRows` 的行序列。
 * @param {any[]} eventRows `loadEvents(runId)` 的返回（用于挑出待办）。
 * @param {Iterable<string>} [materializedExtIds] 已物化的 extId（已落进 messages 的）。
 * @returns {any[]} 新数组：`records` + 尾部待办伪行。
 */
export function projectPendingInputs(records, eventRows, materializedExtIds) {
  const base = Array.isArray(records) ? [...records] : [];
  const pending = collectUnmaterializedPending(eventRows, materializedExtIds);
  if (pending.length === 0) return base;
  let maxRound = 0;
  for (const row of base) {
    if (row && Number.isSafeInteger(row.round) && row.round > maxRound) maxRound = row.round;
  }
  pending.forEach((item) => {
    base.push({
      round: maxRound + 1,
      seq: 0,
      messages: [item.message],
      extId: item.extId,
      pending: true,
      // 专属 Symbol 哨兵：占用判据据此区分投影伪行与真实行（评审二轮 P1）。Symbol 键不进 JSON/Object.keys。
      [PENDING_PROJECTION_MARKER]: true,
      ...(item.ts === undefined ? {} : { ts: item.ts }),
      // roundKey 仅投影占位（宿主视图去重/显示用），不是已开轮的事实。
      roundKey: `pending:${String(item.extId)}`,
    });
  });
  return base;
}

/**
 * **引擎物化：把未物化待办排成「写 message 行」的意图**（方案 C 的引擎侧）。
 * 在「结清/补跑完崩溃现场之后、开新轮之前」调用。每条待办排成一行 message 写意：
 *   · `round = newRound`（引擎正要开的那个新轮）；`seq` = 批内序号 0,1,2…（新轮内从 0 起，
 *     与 orchestrator 的 `messageSeqByRound` 自然一致；若走 store 直写就用这个 seq）；
 *   · `origin = "host"`（§12.2：origin 由写入方声明，不是从内容反推）。
 *
 * **C2**：本函数不区分全新启动/续跑——两条路径都调它 ⇒ 全新启动也消费待办。
 * **C4**：空账本续跑不抛——它只看待办与新轮号，不看账本形状。
 * @param {any[]} eventRows `loadEvents(runId)` 的返回。
 * @param {Iterable<string>} materializedExtIds 已物化（已落进 messages）的 extId。
 * @param {number} newRound 引擎正要开的新轮号（安全整数）。
 * @returns {{ extId: string, message: any, round: number, seq: number, origin: "host" }[]}
 */
export function planPendingMaterialization(eventRows, materializedExtIds, newRound) {
  const pending = collectUnmaterializedPending(eventRows, materializedExtIds);
  return pending.map((item, index) => ({
    extId: item.extId,
    message: item.message,
    round: newRound,
    seq: index,
    origin: /** @type {"host"} */ ("host"),
  }));
}

/**
 * **引擎物化：取待办 + 写消息**（C1 的落点）。逐条把未物化待办写成 message 行。
 *
 * **为什么天然恰一次（C1）**：待办事件行只追加、不删；写入走 `appendMessage`，其幂等键含
 * `extId`（§12.1：同 extId + 同 payload ⇒ 幂等 false）。崩溃重放时：已写过的 message 行带 extId
 * ⇒ `collectUnmaterializedPending` 把它们过滤掉（或 `appendMessage` 幂等跳过），不会重发。
 * 不存在「撤回成功但消息照样被消费」的两步窗口——因为根本不撤回待办。
 *
 * `appendMessageRow` 由调用方注入（引擎传 `appendMessageRowToTranscript`；测试传假实现），
 * 签名与它一致：`(message, round, { origin, extId }) => Promise<...>`。seq 交给注入方的轮内计数器。
 * @param {{
 *   appendMessageRow: (message:any, round:number, options:{ origin:string, extId:string })=>Promise<any>,
 *   eventRows: any[],
 *   materializedExtIds?: Iterable<string>,
 *   newRound: number,
 * }} deps
 * @returns {Promise<string[]>} 本轮实际物化（写入意图已交）的 extId 列表（追加序）。
 */
export async function materializePendingInputs(deps) {
  const { appendMessageRow, eventRows, newRound } = deps;
  if (typeof appendMessageRow !== "function") {
    throw new TypeError("materializePendingInputs requires an appendMessageRow callback (issue #1277)");
  }
  const intents = planPendingMaterialization(eventRows, deps.materializedExtIds, newRound);
  /** @type {string[]} */
  const written = [];
  for (const intent of intents) {
    await appendMessageRow(intent.message, intent.round, {
      origin: intent.origin,
      extId: intent.extId,
    });
    written.push(intent.extId);
  }
  return written;
}

/**
 * 收集一批 message 行里已落位的 `extId`（供 `collectUnmaterializedPending` 判「已物化」）。
 * 行形状容忍两种：messages 通道的 `{ extId }`，以及旧轮通道把 extId 藏在 message 里的
 * `messages:[{ meta:{ extId } }]`（收件改造前的行）。
 * @param {any[]} rows `loadMessages` / `load` 的行。
 * @returns {Set<string>}
 */
export function collectMaterializedExtIds(rows) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    if (typeof row.extId === "string" && row.extId !== "") {
      ids.add(row.extId);
      continue;
    }
    if (Array.isArray(row.messages)) {
      for (const msg of row.messages) {
        const id = msg && msg.meta && msg.meta.extId;
        if (typeof id === "string" && id !== "") ids.add(id);
      }
    }
  }
  return ids;
}
