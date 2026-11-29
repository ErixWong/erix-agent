/**
 * 撤回一条宿主预写的 user 轮（issue #1006 裁决、issue #1013 实现面）。
 *
 * 落盘形状是一条「取消标记行」，经 `store.appendRound` 追加到**同一本账本**，
 * 而不是另开 `<runId>.cancelled.jsonl`、也不是给内置 store 加原地改写。理由写死在此：
 *
 * 1. **另开一条取消通道**要新增 store 能力 + 一次能力协商：宿主不实现就静默失效；
 *    而且正文行与取消标记落在两本账上，崩溃时两次独立写入对不齐，无法判定标记是否生效。
 * 2. **内置 store 没有 update / 原地改写**：`appendRound` 同 key 异 payload 是**抛**
 *    `TranscriptDedupConflictError`（见 transcript-dedup 纪律），而 recall 的行主键
 *    `(round_no, row_key, msg_seq)` 靠「行不可变」立命；file store 是 JSONL，开原地改写
 *    等于给账本开一条崩溃截断路径（partial-text 槽位的 `replacePartialTextSlot` 是引擎
 *    内部特例，不外扩）。
 * 3. 因此取消 = **同账本追加一行**：`cancelled` 是**读侧投影字段**，只在真取消时出现、
 *    绝不写 `false`、绝不进 payload（见 `projectCancelledRows`），既守住了「同 key 重放
 *    撞 dedup_payload_conflict」这条红线，又天然幂等——标记行自身有稳定 `dedupKey`。
 *
 * 读侧（`message-rows.js` 的 `projectCancelledRows` / `foldLedgerMessages`）认「账本行上
 * `cancelled === true`」，拼模型上下文时整行不读；`load()` 照旧交出这一行（账本仍是账本）。
 * 这里不直接给目标行打 `cancelled: true`（那要改写已落账的行），而是追加标记行，由读侧投影
 * 还原出 `cancelled`。宿主自有可写面（直接投影目标行）与本 helper（追加标记行）等价。
 */

export const CANCEL_ROW_KIND = "cancel";

/** 宿主预写 user 行：无 `kind` 字段、恰好 1 条消息、`role === "user"`、`content` 非空且全是 `text` 块。 */
function isHostPreWrittenUserRow(record) {
  if (record === null || typeof record !== "object") return false;
  if (record.kind !== undefined) return false;
  const messages = record.messages;
  if (!Array.isArray(messages) || messages.length !== 1) return false;
  const message = messages[0];
  if (message === null || typeof message !== "object" || message.role !== "user") return false;
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((block) => block !== null && typeof block === "object" && block.type === "text");
}

/**
 * 目标行之后出现「引擎行」即视为已被消费。判据二选一：
 * - 行 key 命中 `/:engine:/`（引擎写的 assistant 轮 / carrier 行键 `<key>:engine:round:<n>...`）；
 * - 该行带 `kind` 字段（`"message"` / `"recovery"` / `"fold"` / `"cancel"` 都算）。
 * `kind: "cancel"` 是**别的** messageId 的取消标记，它出现在目标行之后即说明账本在目标行之后
 * 又动了笔，同样算消费证据。
 */
function isEngineRow(record) {
  if (record === null || typeof record !== "object") return false;
  if (record.kind !== undefined) return true;
  const key = record.dedupKey ?? record.roundKey;
  return typeof key === "string" && /:engine:/.test(key);
}

/**
 * @param {{ load: Function, appendRound: Function }} store
 * @param {{ key: string, messageId: string | number, ts?: string }} opts
 * @returns {Promise<{ key: string, dedupKey: string, messageId: string | number, round?: number, status: string, written: boolean, reason?: string, record?: object }>}
 */
export async function cancelUserTurn(store, { key, messageId, ts } = {}) {
  // 参数校验照 `append-user-turn.js` 的纪律：store 契约面（load/appendRound）与 key/messageId
  // 的形态都在**触盘之前**断掉，违约是 TypeError（调用方的错），不是可恢复的降级返回。
  if (store === null || typeof store !== "object"
    || typeof store.load !== "function"
    || typeof store.appendRound !== "function") {
    throw new TypeError("cancelUserTurn: store with load/appendRound is required");
  }
  if (typeof key !== "string" || key === "") {
    throw new TypeError("cancelUserTurn: key must be a non-empty string");
  }
  if (typeof messageId !== "string" && typeof messageId !== "number") {
    throw new TypeError("cancelUserTurn: messageId must be a string or a number");
  }

  const dedupKey = `${key}:cancel:${String(messageId)}`;
  const targetKey = `${key}:input:${String(messageId)}`;

  // 取消是一次性动作、不是热路径，所以走契约必备的 `load`，不用点查快路径（也不给 store 加探针）。
  const records = await store.load(key);
  if (!Array.isArray(records)) {
    throw new TypeError(
      "cancelUserTurn: store contract violation — load(key) must resolve to an array of records",
    );
  }

  // 幂等：标记行自身有稳定 dedupKey，已存在即视为撤回已生效，不再追加第二行。
  const existing = records.find((record) => (record?.dedupKey ?? record?.roundKey) === dedupKey);
  if (existing !== undefined) {
    return { key, dedupKey, messageId, status: "already_cancelled", written: false, record: existing };
  }

  // 目标行 = 那条预写 user 轮（`<key>:input:<messageId>`）。
  const targetIndex = records.findIndex((record) => (record?.dedupKey ?? record?.roundKey) === targetKey);
  if (targetIndex === -1) {
    return { status: "refused", reason: "turn_absent" };
  }
  const target = records[targetIndex];

  // 幂等的第二判据（issue #1013 验收补丁）：内置两个 store 的 `load()` 会经 `projectCancelledRows`
  // 把标记行**吃掉**，所以第二次调用在 `load()` 里看不见自己那条标记 ⇒ 上面的 `existing` 判据只对
  // 「load 返回原始行」的宿主有效。真实 store 上认「已撤回」要读**投影后的目标行**：`cancelled === true`
  // 就是「这条已经撤回过」。两种写法（宿主自己投影 / 本 helper 追加标记行）在这一格收敛成同一个判据，
  // 否则第二次调用会谎报 `status:"cancelled" / written:true`（实测：真实 memory store 上必现）。
  if (target !== null && typeof target === "object" && target.cancelled === true) {
    return { key, dedupKey, messageId, status: "already_cancelled", written: false, record: target };
  }

  if (!isHostPreWrittenUserRow(target)) {
    return { status: "refused", reason: "not_a_user_turn" };
  }

  // 已被消费 ⇒ 拒撤（run 已起跑的取消不属于本语义）：目标行之后存在任意引擎行即拒。
  for (let index = targetIndex + 1; index < records.length; index += 1) {
    if (isEngineRow(records[index])) {
      return { status: "refused", reason: "turn_already_consumed" };
    }
  }

  // 标记行 round 必须取目标行的 round，且必须是安全整数。非安全整数说明调用方/store 把行键与
  // 轮次交错了（与 #811 同一纪律）：这是不可恢复的契约断裂，抛 TypeError，不静默降级。
  const round = target.round;
  if (!Number.isSafeInteger(round)) {
    throw new TypeError(
      "cancelUserTurn: target row round must be a safe integer — "
      + `entry cancelUserTurn(store, { key, messageId }), row ${targetKey}, `
      + `got ${typeof round} (${String(round)})`,
    );
  }

  await store.appendRound(key, {
    round,
    messages: [],
    kind: CANCEL_ROW_KIND,
    dedupKey,
    targetKey,
    ts: ts ?? new Date().toISOString(),
  });

  return { key, dedupKey, messageId, round, status: "cancelled", written: true };
}
