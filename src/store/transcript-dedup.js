// @ts-check
// TranscriptStore 去重的 **payload 判据**（issue #326 事实①，引擎内部模块，不发公共面）。
//
// 为什么存在：`appendRound` 的幂等判据一直只看 key（`dedupKey ?? roundKey ?? <runId>:round:<n>`），
// 于是**同 key 换 payload 也被静默接受**——第二次的 payload 既不落盘也不报错（memory 侧
// `records.some(...)` 直接 return、file 侧 `entry.keys.has(key)` 直接 return false），
// 宿主与引擎都拿不到任何信号。本模块把「同 key 时这两份 payload 算不算同一份」抽成一份实现，
// `createMemoryTranscriptStore` 与 `createFileTranscriptStore` 共用，杜绝「两个内置 store 各抄
// 一套判据再各自漂」。先例：`src/assembly-validators.js`、`src/store/notes-port.js`。
//
// 介质特有物不在这里：缓存/戳/文件修复（file 版）、Map 与克隆（memory 版）——它们只负责
// 「这条 key 在不在」，在不在之后「payload 一不一样」一律回到本模块判。
//
// ── 判定口径（可解释性写在文档里，这里只留实现要点）────────────────────────
// · **摘要 = sha256(规范化 JSON of 记录减去身份/派生字段)**，前缀 `sha256:`、取前 24 位十六进制
//   （与 `src/store/notes-port.js#digest` 同口径，够做比较与日志指认，不当作密码学承诺）。
// · 规范化：对象**逐层排序键**（字段顺序不是语义）、数组**保序**（消息顺序是语义）、
//   `undefined`/函数/symbol 作为对象成员被丢弃、`NaN`/`Infinity` 记成 `null`——全部照
//   `JSON.stringify` 的取舍，保证「内存里的记录」与「file store 读回来的同一行」摘要相等。
// · 排除的是**顶层**四个字段：`dedupKey`/`roundKey`（它们就是 key 本身，比过一遍了）与
//   `round`/`ts`（写盘时派生/墙钟：`appendUserTurn` 的 round 取 store 现有最大 round、`ts` 取
//   `new Date()`，崩溃重跑必然漂）。嵌套字段一律参与摘要——消息正文里的 `ts` 是内容不是信封。
// · 非 JSON 叶子的确定性兜底：`bigint` 记成十进制字符串字面量、循环引用记成 `"[Circular]"`。
//   （issue #1251 之前这两条兜底是「memory store 用 `structuredClone` 入账、能让 bigint 活着」的补丁；
//   两个内置 store 的快照改成 JSON 往返后，这类叶子在**入账时**就按 `JSON.stringify` 的取舍定格，
//   兜底只剩给宿主自研 store（它爱怎么存怎么存）与历史数据用。）

import { createHash } from "node:crypto";

/** 可判定的错误码：宿主不必 `instanceof` 也能分流（`error.code === DEDUP_CONFLICT_CODE`）。 */
export const DEDUP_CONFLICT_CODE = "dedup_payload_conflict";

/**
 * 顶层「身份 / 派生 / 墙钟 / 实例」字段：它们说明这条记录是谁、哪一次写的，**不**属于 payload。
 * 只排除顶层同名键，嵌套层级照常参与摘要。
 *
 * 只服务**轮记录 / 恢复行**通道（既有语义逐字不动）。
 */
// issue #1279（store v2 阶段 3-c）：`append_seq` 是账本级**追加序信封**（与 `ts` 同族：重放/回填
// 都可能换号，不是内容身份），从三张表的 payload 摘要里豁免——否则幂等重放会因新分配的 `append_seq`
// 与既存行的原号不同，把「同键同正文」误判成冲突。`PAYLOAD_VOLATILE_FIELDS` 是三张表的基础表，加
// 在这里 ⇒ round/message/event 三条 `payloadOf` 路径都剥掉它（`EVENT_*`/`MESSAGE_*` 都 `...` 展开它）。
export const PAYLOAD_VOLATILE_FIELDS = Object.freeze(["dedupKey", "roundKey", "round", "ts", "append_seq"]);

const VOLATILE = new Set(PAYLOAD_VOLATILE_FIELDS);

/**
 * **events 通道**（issue #1255，store v2 2-a）自己的顶层豁免表：基础四键 + 两个事件信封键。
 * 为什么**不**直接并进 `PAYLOAD_VOLATILE_FIELDS`（评审 P2）：那两个键名在轮记录 / 恢复行上是
 * **宿主自有字段**（契约：未知宿主字段属于 payload）——全局豁免会改掉带这两个字段的既有轮记录
 * 的指纹与去重键（同 key 异值可能从「冲突」变成「幂等跳过」）。所以事件通道的语义**按通道限定**：
 * 只有 `channel === "event"` 的那几处调用才传 `{ eventChannel: true }`。
 *   · `eventKey` 是事件行的幂等键本身（§2.3），身份不进 payload 摘要；
 *   · `invocationId` 是本次 `runToolLoop` 的 uuid（审计用、不参与过滤）——崩溃续跑重放同一条事件
 *     必然换 uuid，与 `ts` 同族（墙钟 / 实例派生）。
 */
export const EVENT_PAYLOAD_VOLATILE_FIELDS = Object.freeze([...PAYLOAD_VOLATILE_FIELDS, "eventKey", "invocationId"]);

const EVENT_VOLATILE = new Set(EVENT_PAYLOAD_VOLATILE_FIELDS);

/**
 * **messages 通道**（issue #1270，store v2 3-a-1）自己的顶层豁免表（§2.1）：基础四键 + 轮内序号
 * `seq`。为什么单独开一份、不并进 events 那份：messages 通道的幂等键是 `(round, seq)` 而不是
 * `eventKey`——`round`（在 `PAYLOAD_VOLATILE_FIELDS` 里）与 `seq` 都是这条行的键的组成部分（身份），
 * `ts` 是信封墙钟（重放必漂，也在 `PAYLOAD_VOLATILE_FIELDS` 里），三者都不进 payload 摘要；而
 * `role`/`origin`/`message`/`extId` 是这条消息的内容与宿主关联号，**留在 payload 里**——同一个
 * `(round,seq)` 槽位换 `extId` 是冲突，不是幂等跳过。`extId` 自身的唯一性另走 `ext:<extId>` 那条
 * 独立去重判据（§2.1 的 UNIQUE `(key, ext_id)`），不靠这张表实现。
 */
export const MESSAGE_PAYLOAD_VOLATILE_FIELDS = Object.freeze([
  ...PAYLOAD_VOLATILE_FIELDS, "seq",
]);

const MESSAGE_VOLATILE = new Set(MESSAGE_PAYLOAD_VOLATILE_FIELDS);

/**
 * 同 key 携带不同 payload 时抛出的错误（两个内置 store 抛的是同一份实现产出的同一形状）。
 * `code` 是公开判据，`name` 与 `NotesStoreError`（`src/store/notes-port.js`）同风格。
 */
export class TranscriptDedupConflictError extends Error {
  /**
   * @param {string} message
   * @param {{
   *   runId?: string,
   *   key?: string,
   *   existingFingerprint?: string,
   *   incomingFingerprint?: string,
   *   differingFields?: string[]
   * }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = "TranscriptDedupConflictError";
    this.code = DEDUP_CONFLICT_CODE;
    this.runId = details.runId;
    this.key = details.key;
    this.existingFingerprint = details.existingFingerprint;
    this.incomingFingerprint = details.incomingFingerprint;
    this.differingFields = details.differingFields ?? [];
  }
}

/**
 * 去重键（与两个内置 store 历史上的两份实现逐字同式；抽到这里就是为了不再各抄一遍）。
 *
 * issue #1255（store v2 2-a）：`eventKey` 优先——它是 events 通道（§2.3）的幂等键，形如
 * `<kind>:<自然键>`，由写方从事实内容确定性派生。轮记录/消息行/恢复行都不带 `eventKey`，
 * 回落链对既有通道逐字不变；但**读写两侧必须用同一份派生**（`payloadOf` 已把 `eventKey`
 * 当身份剥掉，键派生若不看它，扫描既存行时会落进 `<runId>:round:undefined` 兜底，幂等失效）。
 * @param {string} runId
 * @param {any} record
 * @returns {string}
 */
export function recordKey(runId, record, { eventChannel = false, messageChannel = false } = {}) {
  // `eventKey` 只在 **events 通道**里优先（评审 P2：全局优先会让带 `eventKey` 宿主字段的轮记录 /
  // 恢复行换键）。其余通道的回落链逐字不变。
  if (eventChannel) return record?.eventKey ?? "";
  // messages 通道（issue #1270，§12.1）：幂等键就是回落链首位 `(round, seq)`，形如 `<round>:<seq>`，
  // 由写方确定性生成、重放同值。与 events 的 `eventKey` 同档——只对本通道生效，不动其余通道的回落链。
  if (messageChannel) return `${String(record?.round)}:${String(record?.seq)}`;
  return record?.dedupKey
    ?? record?.roundKey
    ?? `${String(runId)}:round:${String(record?.round)}`;
}

// ── 第二件共用的写侧判据：轮号必须可用（issue #811）────────────────────────
// 为什么同一条规则放在这里（而不是每个 store 各写一遍）：本模块的存在理由就是「两个内置 store
// 与写侧助手共用同一份写侧判据」，而轮号正是同一种判据 —— 账本的键就是轮号（`recordKey` 的兜底
// `<runId>:round:<n>`、消息行的 `<runId>:msg:<round>:<seq>`、恢复行的事件键都含它）。轮号不可用
// 的行落进账本，**写侧不会有任何信号**（今天的实测：`src/store/file.js` / `memory.js` 零校验），
// 而读侧两条折叠对它的处理**本来就不一致**（`foldMessageRows` 丢掉该行不参与折叠，
// `foldLedgerMessages` 旧口径把它当 `round: 0`）—— 一个没人管、没人验的写入口。
// 最省事的一条把它变真的路：PG 驱动对 `int8`/`bigint` 列默认返回 JS **字符串**（本机 129 份归档
// 1,283 个轮号全是整数 ⇒ 到今天代价仍为零）。所以：**写侧响亮地拒绝，读侧对既有档案保持宽容。**
//
// 异常类型是**契约**，不是风格：宿主只把 `TypeError` 映射成 4xx，其他异常一律 5xx
// （`erix-station:portal/src/sessions.js`）。调用方参数错了 = 4xx。

/**
 * 把收到的轮号说成一句能指认的话：**值**与**类型**都要在（「不是整数」不够 —— 宿主拿到的是
 * 驱动返回的 `"2"`、`2.5`、`null` 还是压根没这个键，修法各不相同）。
 * @param {any} value
 * @returns {string}
 */
function describeRoundValue(value) {
  if (value === undefined) return "undefined (the row carries no `round` key at all)";
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string") return `${JSON.stringify(value)} (string)`;
  if (type === "number") return `${String(value)} (number)`;
  if (type === "object") return Array.isArray(value) ? "an array (object)" : "an object";
  return `${String(value)} (${type})`;
}

/**
 * 写侧轮号守卫：一条行交进账本之前，它的 `round` 必须是**安全整数**。
 *
 * 只挡**写**：读侧（`src/store/message-rows.js` 的两条折叠、`loadRawRows`）对既有档案照旧宽容，
 * 那种行读得回来，只是**不参与折叠**（issue #811 第 2 条）。所以这句话的范围是「经写侧边界写入的
 * 行不可能带非整数轮号」，不是「账本里不可能有非整数轮号」。
 *
 * @param {string} entry 交进来了的入口名（错误消息要点名它：`appendRound` / `appendRecoveryRow` /
 *   `appendUserTurn`）
 * @param {{ runId?: any, record?: any, detail?: string }} at 哪一次写（`record` = 要落的行；
 *   `detail` 是可选的补充一句，用于「轮号不是调用方直接交的、而是从账本里读回来的」那种入口）
 * @returns {void}
 * @throws {TypeError} 轮号不是安全整数（宿主据此映射 4xx）
 */
export function assertSafeRound(entry, { runId, record, detail = "" }) {
  const round = record?.round;
  if (Number.isSafeInteger(round)) return;
  // 行名回落链与 recordKey 同序（#1255：events 行没有 dedupKey/roundKey，点名要用 eventKey）。
  const key = record?.dedupKey ?? record?.roundKey ?? record?.eventKey ?? "<no dedupKey/roundKey/eventKey>";
  throw new TypeError(
    `${entry}: the row \`${String(key)}\` (runId=${String(runId)}) carries a \`round\` that is`
      + ` not a safe integer — received ${describeRoundValue(round)}.`
      + (detail === "" ? "" : ` ${detail}`),
  );
}

/**
 * 写侧守卫（issue #1255，store v2 2-a）：一条事件交进 events 通道之前，它的 `eventKey` 必须是
 * **非空字符串**——它就是这条行的幂等键（§2.3：`<kind>:<自然键>`，由写方从事实内容确定性派生）。
 * 没有它，这一行既无法判重也无法报冲突（`recordKey` 会落进 `<runId>:round:undefined` 兜底，
 * 同一次写里所有无键事件共享同一个键）⇒ 写侧响亮地拒绝，不留一行。
 *
 * 异常类型与 `assertSafeRound` 同一纪律：`TypeError`（宿主只把 `TypeError` 映射成 4xx）。
 * 消息点名入口、runId、收到的值与类型（与轮号守卫的「值与类型都要在」同口径）。
 *
 * @param {string} entry 入口名（`appendEvent`）
 * @param {{ runId?: any, record?: any }} at 哪一次写
 * @returns {void}
 * @throws {TypeError} `eventKey` 不是非空字符串
 */
export function assertEventKey(entry, { runId, record }) {
  const eventKey = record?.eventKey;
  if (typeof eventKey === "string" && eventKey !== "") return;
  let received;
  if (eventKey === undefined) received = "undefined (the row carries no `eventKey` key at all)";
  else if (eventKey === null) received = "null";
  else if (typeof eventKey === "string") received = JSON.stringify(eventKey) + " (empty string)";
  else if (typeof eventKey === "object") received = Array.isArray(eventKey) ? "an array (object)" : "an object";
  else received = `${String(eventKey)} (${typeof eventKey})`;
  const kind = typeof record?.kind === "string" && record.kind !== "" ? ` (kind=${String(record.kind)})` : "";
  throw new TypeError(
    `${entry}: the event (runId=${String(runId)}${kind}) carries an \`eventKey\` that is not a`
    + ` non-empty string — received ${received}. The events channel (store v2 §2.3) dedups by the`
    + ` row's own \`eventKey\` (\`<kind>:<natural key>\`, derived deterministically from the fact`
    + ` content); without it the row cannot be deduped, so the write is rejected and nothing lands.`,
  );
}

/**
 * **messages 通道**（issue #1270，store v2 3-a-1，§2.1/§12.1）的 `role` 闭集。
 * 写入方**声明**，不从内容反推（读兼容层对旧行才反推）。契约与守卫都引这一份。
 */
export const MESSAGE_ROLES = Object.freeze(["system", "user", "assistant"]);

/**
 * **messages 通道**（§2.1）的 `origin` 闭集：`host`/`model`/`tool`/`engine`/`judge`。
 * 同样是写入方声明的闭集，不从内容反推。
 */
export const MESSAGE_ORIGINS = Object.freeze(["host", "model", "tool", "engine", "judge"]);

/**
 * 写侧守卫（issue #1270，store v2 3-a-1）：一条消息交进 messages 通道之前的逐字段守卫。
 *
 * 逐字面形状 `{ round, seq, role, origin, message, extId?, ts }`（§2.1 / §12.1）：
 *   · `round` 必须是**安全整数**（与 `assertSafeRound` 同一条 #811 纪律：写侧响亮拒绝、读侧宽容，
 *     值与类型都要进错误消息）；
 *   · `seq` 必须是**非负安全整数**（轮内 0 起，写方确定性生成、重放同值）；
 *   · `role` ∈ {system,user,assistant}、`origin` ∈ {host,model,tool,engine,judge}（闭集，越界即拒）；
 *   · `message` 必须是**规范化消息对象**（非 `null`、非数组的对象；逐字存）；
 *   · `extId` 若在场必须是**非空字符串**（它是 run 内唯一的宿主关联号，缺席合法）。
 *
 * 异常类型与 `assertSafeRound`/`assertEventKey` 同纪律：`TypeError`（宿主只把 `TypeError` 映射成 4xx），
 * 消息点名入口、runId、以及收到的**值与类型**；一次被拒的写在落盘之前抛出，一行都不留。
 *
 * @param {string} entry 入口名（`appendMessage`）
 * @param {{ runId?: any, record?: any }} at 哪一次写（`record` = 要落的行）
 * @returns {void}
 * @throws {TypeError} 任一字段不合形状
 */
export function assertMessageRow(entry, { runId, record }) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError(
      `${entry}: the message row (runId=${String(runId)}) must be a plain object`
      + ` — received ${describeRoundValue(record)}. The messages channel (store v2 §2.1)`
      + ` takes \`{ round, seq, role, origin, message, extId?, ts }\`.`,
    );
  }
  // 行的标识用 `(round, seq)`（幂等键首位），错误消息里指认到具体是哪一行。
  const at = `\`${String(record.round)}:${String(record.seq)}\` (runId=${String(runId)})`;
  // `round`：安全整数（#811 同款纪律，与 `assertSafeRound` 同口径：值与类型都要在）。
  if (!Number.isSafeInteger(record.round)) {
    throw new TypeError(
      `${entry}: the message row ${at} carries a \`round\` that is not a safe integer`
      + ` — received ${describeRoundValue(record.round)}.`,
    );
  }
  // `seq`：非负安全整数（轮内 0 起，写方确定性生成、重放同值）。
  if (!Number.isSafeInteger(record.seq) || /** @type {number} */ (record.seq) < 0) {
    throw new TypeError(
      `${entry}: the message row ${at} carries a \`seq\` that is not a non-negative safe integer`
      + ` — received ${describeRoundValue(record.seq)}.`,
    );
  }
  // `role`：闭集（写入方声明，不从内容反推）。
  if (!MESSAGE_ROLES.includes(record.role)) {
    throw new TypeError(
      `${entry}: the message row ${at} carries a \`role\` outside the closed set`
      + ` ${MESSAGE_ROLES.join("/")} — received ${describeRoundValue(record.role)}.`,
    );
  }
  // `origin`：闭集。
  if (!MESSAGE_ORIGINS.includes(record.origin)) {
    throw new TypeError(
      `${entry}: the message row ${at} carries an \`origin\` outside the closed set`
      + ` ${MESSAGE_ORIGINS.join("/")} — received ${describeRoundValue(record.origin)}.`,
    );
  }
  // `message`：规范化消息对象，逐字存（非 `null`、非数组的对象）。
  if (record.message === null || typeof record.message !== "object" || Array.isArray(record.message)) {
    throw new TypeError(
      `${entry}: the message row ${at} carries a \`message\` that is not a message object`
      + ` (a non-null, non-array object) — received ${describeRoundValue(record.message)}.`,
    );
  }
  // `extId`（可选）：缺席合法；在场必须是 run 内唯一的非空字符串宿主关联号。
  if (record.extId !== undefined && !(typeof record.extId === "string" && record.extId !== "")) {
    throw new TypeError(
      `${entry}: the message row ${at} carries an \`extId\` that is present but not a non-empty`
      + ` string — received ${describeRoundValue(record.extId)}.`,
    );
  }
  // `ts`（可选）：设计稿 §2.1 把 `ts` 列为 `text` 列 ⇒ 缺席合法，在场必是字符串（不校内容格式，
  // 只钉住值域：写方给的是 ISO 串或别的字符串都行，但不能是数字/对象）。与 `seq`/`ts` 不进
  // payload 摘要（信封不是 payload）同口径：它是写方自报的时间戳，校形不校语义。
  if (record.ts !== undefined && typeof record.ts !== "string") {
    throw new TypeError(
      `${entry}: the message row ${at} carries a \`ts\` that is present but not a string`
      + ` — received ${describeRoundValue(record.ts)}.`,
    );
  }
}

/** @param {any} value @param {WeakSet<object>} seen @returns {string} */
function canonicalJson(value, seen) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "undefined" || type === "function" || type === "symbol") return "null";
  if (type === "bigint") return JSON.stringify(String(value));
  if (type !== "object") return JSON.stringify(value) ?? "null";
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    const toJSON = /** @type {{ toJSON?: () => any }} */ (value).toJSON;
    if (typeof toJSON === "function") return canonicalJson(toJSON.call(value), seen);
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item, seen)).join(",")}]`;
    }
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const child = value[key];
      const childType = typeof child;
      // 与 JSON.stringify 同取舍：对象成员里的 undefined/函数/symbol 整个丢掉。
      if (childType === "undefined" || childType === "function" || childType === "symbol") continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(child, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * 参与摘要的那一份：顶层身份/派生字段剥掉，其余原样。
 * @param {any} record
 * @returns {any}
 */
function payloadOf(record, { eventChannel = false, messageChannel = false } = {}) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) return record;
  const volatile = messageChannel
    ? MESSAGE_VOLATILE
    : eventChannel ? EVENT_VOLATILE : VOLATILE;
  const kept = {};
  for (const [field, value] of Object.entries(record)) {
    if (volatile.has(field)) continue;
    kept[field] = value;
  }
  return kept;
}

/** @param {any} value @returns {string} */
function digest(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(value, new WeakSet())).digest("hex").slice(0, 24)}`;
}

/**
 * payload 摘要（幂等/冲突的唯一判据）。同 key 的两份记录摘要相等 ⇒ 同一份 payload ⇒ 幂等跳过；
 * 不等 ⇒ 明确冲突。
 * @param {any} record
 * @returns {string} 形如 `sha256:<24 hex>`
 */
export function payloadFingerprint(record, { eventChannel = false, messageChannel = false } = {}) {
  return digest(payloadOf(record, { eventChannel, messageChannel }));
}

/**
 * 冲突错误：消息里带 runId、key、两份 payload 指纹，以及（拿得出发散点时）顶层差异字段名清单。
 * `existing` 传 `undefined` 表示「既有 payload 取不到正文，只能比指纹」。
 * @param {{
 *   runId: string,
 *   key: string,
 *   existing: any,
 *   incoming: any,
 *   existingFingerprint: string,
 *   incomingFingerprint: string,
 *   eventChannel?: boolean,
 *   messageChannel?: boolean
 * }} input
 * @returns {TranscriptDedupConflictError}
 */
export function dedupConflictError({
  runId,
  key,
  existing,
  incoming,
  existingFingerprint,
  incomingFingerprint,
  eventChannel = false,
  messageChannel = false,
}) {
  const differingFields = differingTopLevelFields(existing, incoming, { eventChannel, messageChannel });
  const volatileList = (
    messageChannel ? MESSAGE_PAYLOAD_VOLATILE_FIELDS
      : eventChannel ? EVENT_PAYLOAD_VOLATILE_FIELDS
        : PAYLOAD_VOLATILE_FIELDS
  ).join(", ");
  const where = differingFields.length > 0
    ? ` differing top-level fields: ${differingFields.join(", ")}.`
    : "";
  // 冲突消息点名真实入口（评审 P3）：messages 点名 `appendMessage`（§1270）、events 点名 `appendEvent`
  // （§1255）；轮记录 / 恢复行仍说 `appendRound`。
  const entryWord = eventChannel ? "appendEvent" : messageChannel ? "appendMessage" : "appendRound";
  return new TranscriptDedupConflictError(
    `transcript ${entryWord} dedup conflict (runId=${runId}, key=${key}):`
      + ` a record with this key is already persisted but its payload differs`
      + ` (existingFingerprint=${existingFingerprint}, incomingFingerprint=${incomingFingerprint}).`
      + ` Same-key append with a different payload is rejected — no overwrite, no silent drop;`
      + ` the stored record stays as-is.${where}`
      + ` Payload fingerprint = sha256 over the canonical JSON of the record with the top-level`
      + ` identity/volatile fields (${volatileList}) removed;`
      + ` object keys are sorted, array order is kept.`,
    {
      runId,
      key,
      existingFingerprint,
      incomingFingerprint,
      differingFields,
    },
  );
}

/**
 * 诊断用：两份记录的顶层差异字段名（含只在一侧出现的字段）。既有侧取不到正文时返回空数组。
 * 名字排序后取前 8 个，避免一条错误消息把整个字段表抄完。
 * @param {any} existing
 * @param {any} incoming
 * @returns {string[]}
 */
export function differingTopLevelFields(existing, incoming, { eventChannel = false, messageChannel = false } = {}) {
  if (!isPlainLike(existing) || !isPlainLike(incoming)) return [];
  const left = payloadOf(existing, { eventChannel, messageChannel });
  const right = payloadOf(incoming, { eventChannel, messageChannel });
  const names = new Set([...Object.keys(left), ...Object.keys(right)]);
  const differing = [];
  for (const name of [...names].sort()) {
    if (digest(left[name]) !== digest(right[name])) {
      differing.push(name);
    }
  }
  return differing.slice(0, 8);
}

/** @param {any} value @returns {boolean} */
function isPlainLike(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
