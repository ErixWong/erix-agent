// @ts-check
//
// `append_seq` —— 账本级单调序号（issue #1279，store v2 阶段 3-c；设计口径
// `docs/design/2026-12-27-store-v2-shape.md` §6）。
//
// **为什么**：读侧过去依赖「落盘顺序」来定 `load()` 的顺序，`src/loop/resume-manager.js` 与
// `src/store/message-rows.js` 里还有三处直接吃行位置。落盘顺序是文件介质的偶然属性，换到
// Postgres（`nextval` 的分配序 ≠ 提交可见序）就不再成立。`append_seq` 把这层顺序**显式化**成
// 一个持久字段：`messages` / `rounds` / `events` 三张表**共用同一个序列**，读侧按它排序，兜住
// `load()` 顺序（实验 V1「与今天逐条一致: true」）。
//
// **三条件（都在别处落实，这里只给纯函数口径）**：
//   · 幂等重放保留原序号：同键重落在介质侧直接交回既存行，绝不重新分配 ⇒ 原 `append_seq` 不动
//     （`append_seq` 已从 payload 摘要豁免，重放不会因换号被误判成冲突）。
//   · 按账本串行写：同一 run 的写只有一个写者（file 侧 `withAppendLock`、memory 侧同步 appendRow、
//     契约要求宿主自研介质同做），所以下面 `nextAppendSeq` 的「读 max + 1」在写者眼里是单调的。
//   · 旧数据回填只能近似：旧行没有 `append_seq`，读侧按落盘顺序近似给号（见 `sortByAppendSeq`：
//     无号行**排在有号行之前**、彼此按落盘顺序），写进契约与升级指南。
//
// 本模块只做**纯函数**口径，不碰介质；序号的**分配**在 `./transcript-core.js`（跨三张表读 max），
// **落盘**由介质写整行时自动带上，**读侧排序**也在 `./transcript-core.js`。

/** 共用同一序列的三张表（通道名）。`recovery` / `folds` 不在内（各自另有语义与 seq 口径）。 */
export const APPEND_SEQ_CHANNELS = Object.freeze(["round", "message", "event"]);

/** `append_seq` 的字段名（写侧 stamp、读侧排序、payload 豁免都引这一个常量）。 */
export const APPEND_SEQ_FIELD = "append_seq";

/**
 * 读出一条行的 `append_seq`：安全正整数才算有号，其余（缺键 / 非整数 / 负 / 超安全整数）都算
 * 「无号」（旧行、或写入方没给）。返回 `undefined` = 无号。
 * @param {any} record
 * @returns {number | undefined}
 */
export function readAppendSeq(record) {
  const value = record?.[APPEND_SEQ_FIELD];
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 一批行里最大的**有号** `append_seq`（无号行不计）。空数组 / 全无号 ⇒ `0`。
 * 分配新号即 `maxAppendSeq(三张表全部行) + 1`，保证跨表单调。
 * @param {any[]} rows
 * @returns {number}
 */
export function maxAppendSeq(rows) {
  let max = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const seq = readAppendSeq(row);
    if (seq !== undefined && seq > max) max = seq;
  }
  return max;
}

/**
 * 给定三张表的既存行，算下一个 `append_seq`（从 1 起）。
 * @param {any[][]} channelRowsLists 三张表各自的既存行（顺序无关，只取 max）
 * @returns {number}
 */
export function nextAppendSeq(channelRowsLists) {
  let max = 0;
  for (const rows of Array.isArray(channelRowsLists) ? channelRowsLists : []) {
    const local = maxAppendSeq(rows);
    if (local > max) max = local;
  }
  return max + 1;
}

/**
 * 把一批行的顶层 `append_seq` 重新定义为**非可枚举**（保留可读的值）后就地把这批行返回。
 *
 * 用途：store 的读侧出口（`load` / `loadRawRows` / `loadMessages` / `loadEvents`）在把行交出去
 * 之前过一下。`append_seq` 是引擎内部的跨表排序列，不是投影形状的一部分：写成非可枚举后，
 * `assert.deepStrictEqual` / `JSON.stringify` / `Object.keys` 都**看不见**它 ⇒ 读出形状与改造前逐字
 * 一致；但 `row.append_seq` 仍**读得到** ⇒ 依赖行序的三处消费者可以拿它排序。写侧落盘时才带枚举
 * 版（快照经 JSON 序列化会写入）；读到的行再入账会因 JSON 往返丢掉非可枚举版 ⇒ 重新分配新号。
 * 就地修改（读侧行都是介质刚复制出的新对象）；非对象 / 无号 / 已非可枚举原样跳过。
 * @template {{ [k:string]: any }} T
 * @param {T[]} rows @returns {T[]}
 */
export function hideAppendSeq(rows) {
  if (!Array.isArray(rows)) return rows;
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const desc = Object.getOwnPropertyDescriptor(row, APPEND_SEQ_FIELD);
    if (desc === undefined || !desc.enumerable) continue;
    Object.defineProperty(row, APPEND_SEQ_FIELD, {
      value: desc.value, enumerable: false, writable: true, configurable: true,
    });
  }
  return rows;
}

/**
 * 剥掉一批行的顶层 `append_seq`（返回新数组，不改入参）。侧车读口（`loadMessages` / `loadEvents`）
 * 用它：`append_seq` 是引擎内部的跨表排序机制，不是侧车行的内容列；读侧先按它排好序再剥掉，
 * 使侧车读出形状与改造前逐字一致（幂等/冲突/逐字段保真契约零改动）。需要时另从 `load()` /
 * `loadRawRows()` 拿带号行。非数组原样返回。
 * @template {{ [k:string]: any }} T
 * @param {T[]} rows @returns {T[]}
 */
export function stripAppendSeq(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((/** @type {any} */ row) => {
    if (row === null || typeof row !== "object" || !(APPEND_SEQ_FIELD in row)) return row;
    const copy = { ...row };
    delete copy[APPEND_SEQ_FIELD];
    return copy;
  });
}

/**
 * 读侧排序（兜住 `load()` 顺序的兜底）。**近似回填**口径（写进契约 / 升级指南）：
 *   · **全都有 `append_seq`**（新账本）⇒ 按 `append_seq` 升序稳定排。这是本机制真正要兑的保
 *     证：新账本里 `append_seq` 就是追加序（单写者下等于落盘顺序），物理乱序（如 Postgres
 *     `nextval` 分配序 ≠ 提交可见序）仍按号排回追加序。
 *   · **有任何一行无号**（旧账本 / 外部直写的行）⇒ **不动，保持入参顺序**（= 落盘顺序）。因为无号行
 *     既可能是“更旧”（升级前的行）也可能是“更新”（同会话外部直写的行），光靠有无号无法定序，
 *     而磁盘顺序对这两种都是对的 ⇒ 近似回退到落盘顺序。
 *
 * 两种常见极性与全量旧测试一致：全新账本（全有号且序==盘序）⇒ 按号排 = 盘序；全无号（旧盘）或
 * 混合（外部补写）⇒ 盘序。全有号且物理乱序 ⇒ 按号纠正（核心目标）。
 * @template {{ [k:string]: any }} T
 * @param {T[]} rows
 * @returns {T[]} 新数组（不改入参）
 */
export function sortByAppendSeq(rows) {
  if (!Array.isArray(rows) || rows.length <= 1) return Array.isArray(rows) ? rows.slice() : rows;
  // 有任何一行无号 ⇒ 无法跨号可靠定序 ⇒ 近似：保持入参（落盘）顺序。
  for (const row of rows) {
    if (readAppendSeq(row) === undefined) return rows.slice();
  }
  return rows
    .map((/** @type {any} */ row, /** @type {number} */ index) => ({ row, index, seq: /** @type {number} */ (readAppendSeq(row)) }))
    .sort((/** @type {{index:number,seq:number}} */ left, /** @type {{index:number,seq:number}} */ right) =>
      left.seq !== right.seq ? left.seq - right.seq : left.index - right.index)
    .map((/** @type {{row:any}} */ entry) => entry.row);
}
