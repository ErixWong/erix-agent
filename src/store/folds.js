// @ts-check
//
// ADR-022 §1.3 / §3：折叠记录（`folds`）升为**独立事实通道**。本模块只放**两侧 store 必须逐字
// 一致**的纯函数——`seq` 分配口径、`seq` 升序排序、以及合并读的身份键——这样 `memory` 与 `file`
// 对同一操作序列必然产出逐字节相同的 `loadFolds()` 序列化结果（判据 8）。
//
// `seq` 的分配**复用** `src/compact/fold-summary-journal.js` 的 `createFoldIdentityAllocator()`
// （ADR §1.3 末段点名，不许另写一套）：`allocate(foldId)` 命中已投的 `foldId` 拿回首次那个号
// （幂等），新 `foldId` 接在已见最大值之后（严格递增）。没有可用 `foldId` 的折叠退回「已存行
// 的最大 `seq` + 1」，仍严格递增、不断档。

import { createHash } from "node:crypto";
import {
  createFoldIdentityAllocator, FOLDED_FACTS_RECORD_FIELD,
} from "../compact/fold-summary-journal.js";
import { decodeFoldTextSentinel, fromFoldRecords } from "./fold-record.js";
import { composeFoldFactsText } from "../compact/fold-text-compose.js";

/**
 * ADR-022 §1.3 folds 记录的列集合（九列 + 幂等键 + 区间两列）。
 * 这张表是**表驱动断言**的判据（测试判据 1：恰好是这十二项，多一个少一个都红）。
 *
 * @type {ReadonlySet<string>}
 */
export const FOLD_RECORD_COLUMNS = new Set([
  "runId", "seq", "foldId", "cutRound", "cutMsgSeq",
  // `from_round` / `rounds` 是 261128-13 补的两列：**切点单独表达不了「这一折吃了哪些轮」**。
  // 真机现场 `1–5, 6–6, 8–8`（`fold-statistical.js:834` 的原始数据）有口子——第 7 轮一轮未折，
  // 而只按「上一折切点 + 1」推会把第 7 轮误报成已折。`rounds` 同理：它不总等于区间长度。
  "fromRound", "rounds",
  "title", "description", "tokensBefore", "tokensAfter", "createdAt",
]);

/**
 * 一个 run 的折叠通道簿记：`seq` 分配器（来自复用的 `createFoldIdentityAllocator`）＋ 已存行。
 * 内存侧直接拿它当存储；文件侧拿它当**分配器**（行仍落盘），但两侧的 `seq` 口径共用同一份实现。
 *
 * @returns {{
 *   allocator: ReturnType<typeof createFoldIdentityAllocator>,
 *   seedFromRows: (rows: object[]) => void,
 * }}
 */
export function createFoldChannelBookkeeping() {
  const allocator = createFoldIdentityAllocator();
  let seeded = false;
  return {
    allocator,
    /**
     * 从**已存在的行**（内存 Map 里的、或从盘上读回的）灌回分配器：把 `lastSeq` 抬到已见最大值、
     * 并把每个 `foldId → seq` 记进分配器，于是「重投同 `foldId` 拿回同一个号」与「新折叠接在
     * 最大值之后」在跨进程 / 重新打开文件后仍成立。只灌一次（重复灌是幂等的 no-op）。
     *
     * issue #971 ②：调用方传进来的应是**合并集**（`folds` 通道 ∪ 轮记录 `foldedFacts`），
     * 而不是只有通道——否则拿不到通道（旧 transcript）或通道不完整时，新折叠会从头编号、
     * 与轮记录里已存在的 `seq` 撞车。播种口径见 `seedFoldAllocator`（有 `foldId` 走 `seed`、
     * 无 `foldId` 但有 `seq` 走 `record`）。
     * @param {object[]} rows
     */
    seedFromRows(rows) {
      if (seeded) return;
      seeded = true;
      seedFoldAllocator(allocator, rows);
    },
  };
}

/**
 * 给一条**新**折叠分配 `seq`（已投过的 `foldId` 应在此之前由调用方挡掉、根本不会走到这里）。
 *
 * - 有可用 `foldId`：直接问分配器（它即「幂等 + 严格递增」的唯一实现）；
 * - 无可用 `foldId`（非字符串 / 空串 ⇒ `allocate` 返回 `undefined`）：退回「已存行最大 `seq` + 1」，
 *   并**把这个新号按内容身份登记回分配器**（issue #971 ③）。不登记的话，`lastSeq` 不会前进：
 *   下一次无 `foldId` 的折叠（`existingRows` 未含它时）会重发同一个号，且有 `foldId` 的折叠
 *   会接在被低估的 `lastSeq` 之后、与它撞车。内容身份用 `foldIdentityKey`（与合并读同一口径）。
 *
 * @param {ReturnType<typeof createFoldIdentityAllocator>} allocator
 * @param {object[]} existingRows 该 run 已入账的折叠行（用于无 `foldId` 时取最大 `seq`）
 * @param {any} fold 待分配的折叠记录（读它的 `foldId` 与内容身份）
 * @returns {number}
 */
export function nextFoldSeq(allocator, existingRows, fold) {
  const foldId = /** @type {{ foldId?: unknown }} */ (fold ?? {}).foldId;
  if (typeof foldId === "string" && foldId !== "") {
    const allocated = allocator.allocate(foldId);
    if (allocated !== undefined) return allocated;
  }
  let max = allocator.lastSeq();
  for (const row of existingRows) {
    const seq = /** @type {{ seq?: unknown }} */ (row ?? {}).seq;
    if (Number.isSafeInteger(seq) && /** @type {number} */ (seq) > max) {
      max = /** @type {number} */ (seq);
    }
  }
  const seq = max + 1;
  // ③：无论有无 `foldId`，发出一个 `seq` 就必须记进分配器（无 `foldId` 时按内容哈希登记）。
  allocator.record(foldIdentityKey(fold), seq);
  return seq;
}

/**
 * 分配器播种的唯一口径（issue #971 ②③）。对合并集（通道 ∪ 轮记录 `foldedFacts`）：
 *   · 有 `foldId` 的行：走 `allocator.seed`（登记 `foldId → seq`、抬 `lastSeq`）；
 *   · 无 `foldId` 但带正安全整数 `seq` 的行：`seed` 会跳过它们（只认 `foldId`），
 *     所以改用 `record`按内容身份登记，否则这些已存在的 `seq` 抬不动 `lastSeq`、
 *     新折叠会从头编号。
 *
 * @param {{ seed: (rows: object[]) => number, record: (key: string, seq: number) => void }} allocator 只用到 `seed` / `record` 这两面（结构类型，不写
 *   `ReturnType<typeof createFoldIdentityAllocator>`：那个写法会让 tsc 在 `seed` 的回指上判
 *   TS2502 循环注解，而本函数根本不碰分配器其余方法）
 * @param {object[]} rows
 * @returns {void}
 */
export function seedFoldAllocator(allocator, rows) {
  allocator.seed(rows);
  for (const row of rows) {
    const foldId = /** @type {{ foldId?: unknown }} */ (row ?? {}).foldId;
    if (typeof foldId === "string" && foldId !== "") continue;
    const seq = /** @type {{ seq?: unknown }} */ (row ?? {}).seq;
    if (Number.isSafeInteger(seq) && /** @type {number} */ (seq) > 0) {
      allocator.record(foldIdentityKey(row), /** @type {number} */ (seq));
    }
  }
}

/**
 * 从轮记录数组里取出 `foldedFacts`（与 orchestrator 的 resume 合并读同口径，issue #971 ②）。
 * 只取「存在且是对象」的那些；非数组入参 ⇒ `[]`。
 *
 * @param {any[]} roundRecords
 * @returns {object[]}
 */
export function foldRecordsFromRoundRecords(roundRecords) {
  return (Array.isArray(roundRecords) ? roundRecords : [])
    .map((record) => record?.[FOLDED_FACTS_RECORD_FIELD])
    .filter((facts) => facts !== null && typeof facts === "object");
}

/**
 * 判定一条通道行是否是**九列**形状。九列特征：有 `description` 或 `cutRound`，
 * 且没有 `text` 与 `increment`（旧 21 键形状有 `text`，有的还有 `increment`）。
 *
 * @param {any} row
 * @returns {boolean}
 */
export function isFoldRecord(row) {
  if (row === null || typeof row !== "object") return false;
  const hasNine = row.description !== undefined || row.cutRound !== undefined;
  const hasOld = row.text !== undefined || row.increment !== undefined;
  return hasNine && !hasOld;
}

/**
 * 把九列行按 `seq` 升序折成旧形状 `foldedFacts` 数组。
 * 逐行：传前缀 `sorted[0..i]`，`previousCutRound` 取 `sorted[i-1]?.cutRound`。
 * `source`/`strategy` 不传（九列里没有来源）。
 *
 * @param {object[]} rows 九列行（不必已排序，内部会排）
 * @returns {object[]} 与入参同序的旧形状数组（按 seq 升序）
 */
export function foldRecordsToFacts(rows) {
  const sorted = sortFoldsBySeq(rows);
  /** @type {object[]} */
  const results = [];
  for (let i = 0; i < sorted.length; i++) {
    const prefix = sorted.slice(0, i + 1);
    const row = sorted[i] ?? {};
    // **第一折的 `from` 是 0，不是「拿不到」**（copilot 复审 #993 ①）：`from` 的语义是
    // 「已折到的水位」，水位起点就是 0。这里写 0 是**定义**，不是猜。不写的话
    // `foldRecordSegments`（`fold-statistical.js:520`）会因为缺 `from`/`to` **整份账本放弃**、
    // 退回解析块 ⇒ resume 之后统计折的读法静默退化。
    // 上一折的切点（第一折 = 0，即「还没有折过任何轮」）；`fromFoldRecords` 会把它 +1 变成
    // 本折覆盖的第一轮（261128-12 实测：`from` 是闭区间左端，不是水位）。
    const previousCutRound = i > 0
      ? Number.isSafeInteger(sorted[i - 1]?.cutRound) ? sorted[i - 1].cutRound : undefined
      : 0;
    const facts = fromFoldRecords(prefix, { previousCutRound });
    // **本折自己的那份**（copilot 复审 #993 ①）：`fromFoldRecords` 的 `text` 是**累计**正文
    // （契约语义），而 `foldRecordSegments` 把 `record.text` 当**单折**正文用。所以补三个派生键，
    // 让读侧拿到的每一折都带着「这一折是什么」：
    //   · `summary` = 这一行的 `description`（语义折的模型正文，`ledgerSummary` 读它）；
    //   · `increment.text` = 同一个 `description`（`detailText` 读它，单折文本）；
    //   · `increment.{from,to,rounds}` = 与父键同值（`foldRecordSegments` 也从 increment 兜底取）。
    // 这三个键**不是列**，是从列导出的；写进派生对象是因为旧形状的读侧就是按旧形状写的。
    const description = typeof row.description === "string" ? row.description : undefined;
    if (description !== undefined) {
      // 评审三轮 P2-2：这两格是**渲染适配器**优先吃的那两格（`history-block.js` 先读 `summary`），
      // 哨兵行不是正文的一部分 ⇒ 合并读这条路也必须剥（`load()` 投影那条早就剥了）。
      const body = decodeFoldTextSentinel(description).body;
      facts.summary = body;
      facts.increment = {
        text: body,
        ...(Number.isSafeInteger(facts.from) ? { from: facts.from } : {}),
        ...(Number.isSafeInteger(facts.to) ? { to: facts.to } : {}),
        ...(Number.isSafeInteger(facts.rounds) ? { rounds: facts.rounds } : {}),
      };
    }
    results.push(facts);
  }
  return results;
}

/**
 * issue #1284（阶段 3-d）：把 `folds` 通道的行**投影回轮记录上的 `foldedFacts`**（设计稿 §3 规则 4：
 * 「`folds` 区间 `from_round..cut_round` → 对应轮的 `folded` / 摘要」）。
 *
 * 为什么需要它：轮记录那份 `foldedFacts` 自本单起**停写**（§2.2 停写清单），而 `load()` 的契约形状
 * 不能变——宿主（erix-station）与引擎自己的续跑读口都在读 `record.foldedFacts`。于是：
 *   · **盘上**只剩通道（写侧一份事实只存一处）；
 *   · **读侧**把通道行经 `foldRecordsToFacts`（旧形状）+ `composeFoldFactsText`（读列内正文）补到
 *     **切点那一轮**的轮记录上 ⇒ 宿主读出形状不变。
 * 三条硬口径：
 *   ① **旧账本优先**：记录自己已经带着 `foldedFacts`（停写之前落的）⇒ **一个字节都不改**，
 *      不拿投影覆盖它（那会把「模型当时见过的那一份」换成重算值）；
 *   ② **无九列行 ⇒ 逐字返回原数组**（零折叠的 run 一个对象都不新造 ⇒ 既有宿主与 golden 零回归）；
 *   ③ 同一轮多条折（拆轮那一发）⇒ 取 `seq` 最大的那一条（最新那一折才是当前水位线）。
 *
 * 纯函数：不读时钟、不碰 IO；入参行可以乱序（内部按 `seq` 排）。
 *
 * @param {object[]} records `load()` 已折叠的轮记录
 * @param {object[]} foldRows `folds` 通道的行（九列，或已经就是旧形状）
 * @returns {object[]} 需要补键的那些记录被**浅拷贝**后替换，其余保持原引用
 */
export function projectFoldFactsOntoRoundRecords(records, foldRows) {
  const rows = (Array.isArray(foldRows) ? foldRows : [])
    .filter((row) => row !== null && typeof row === "object");
  if (rows.length === 0 || !Array.isArray(records) || records.length === 0) return records;
  const sorted = sortFoldsBySeq(rows);
  // 九列行 → 旧形状（带 `text`：`foldRecordsToFacts` 里已由 `description` 导出）；
  // 已经是旧形状的行原样。两者混装时逐行分流，不让一种形状污染另一种。
  const nineCol = sorted.filter(isFoldRecord);
  const converted = new Map();
  // （提早声明：下面的重抽要按区间列取被折轮次，循环里就得用。）
  const intOf = (/** @type {unknown} */ value) => (Number.isSafeInteger(value) ? /** @type {number} */ (value) : undefined);
  // **逐行单独折**（不是 `foldRecordsToFacts(sorted)` 的累计 join）：`fromFoldRecords` 的 `text`
  // 是「按 `seq` 拼接」的累计体，而停写前那份轮记录上的 `foldedFacts.text` 已被
  // `buildFoldedFacts` 夹断到 `FOLDED_FACTS_MAX_BYTES`（4096）以内 ⇒ 投影必须同样给**本折那一份**。
  // 实测差异：用累计 join 时 `bytes` 逐折是 4096 / 8194 / 12292（破尺寸纪律），改成单折后回到 ≤4096。
  for (const row of nineCol) {
    const rangeFrom = intOf(row.fromRound) ?? intOf(row.from);
    const rangeTo = intOf(row.cutRound) ?? intOf(row.toRound) ?? intOf(row.to);
    // 方向变更（用户 2026-12-30 裁决，新单 #1289）：**正文就存 `description` 列，读侧直接读**——
    // 原先那套「folds 表不存 text ⇒ 从被折轮次现场重抽 + 哨兵证明来源」（设计稿 §10 P6 那版）整块
    // 删掉：不区分机械折与模型折，也就不需要往被折区间去取消息。旧机械行首行的哨兵由读侧剥掉
    // （`foldRecordsToFacts` / 这里都经 `composeFoldFactsText` 走同一份剥除）。
    const composedText = composeFoldFactsText({ fold: row });
    // `description` 是 not null 列，但**宿主自写的行**或被别人裁过的行可能带空串：那种行喂给
    // `fromFoldRecords` 会当场 TypeError（它把 description 当 `text` 的唯一来源）⇒ 先按列搭骨架，
    // 正文那格**不伪造**（无事实不写键；方向变更后这里也不再从被折轮次补正文）。
    const hasColumnText = typeof row.description === "string" && row.description.trim() !== "";
    const facts = /** @type {Record<string, any>} */ (hasColumnText
      ? foldRecordsToFacts([row])[0]
      : {
        ...(row.foldId === undefined ? {} : { foldId: row.foldId }),
        ...(intOf(row.seq) === undefined ? {} : { seq: intOf(row.seq) }),
        ...(rangeFrom === undefined ? {} : { from: rangeFrom }),
        ...(rangeTo === undefined ? {} : { to: rangeTo }),
        ...(rangeFrom === undefined || rangeTo === undefined
          ? {} : { rounds: intOf(row.rounds) ?? rangeTo - rangeFrom + 1 }),
      });
    if (typeof composedText === "string" && composedText !== "") {
      facts.text = composedText;
      facts.bytes = Buffer.byteLength(composedText, "utf8");
    }
    // **不伪造 `summary` / `increment`**：`foldRecordsToFacts` 把 `description` 同时塞进 `summary`
    // 与 `increment.text`（那是合并读给渲染层用的退路），但旧形状里这两格语义各是「模型写的三节」
    // 与「本折机械增量」——一列里猜不出这两个东西，凭一列造出来就是伪事实。
    // 停写前后逐字对齐的只有 `text`（= 当年 `foldedFacts.text`），所以投影只交 `text` 那一格。
    delete facts.summary;
    delete facts.increment;
    converted.set(row, facts);
  }
  /** 拆出轮记录上的折叠区间（三种落盘形状都收：单个对象、对象数组、`{from,to,ranges:[]}`）。 */
  const rangesOf = (/** @type {any} */ record) => {
    const raw = record?.foldedRoundRange;
    return [
      ...(raw && typeof raw === "object" && !Array.isArray(raw) ? [raw] : []),
      ...(Array.isArray(raw) ? raw : []),
      ...(Array.isArray(raw?.ranges) ? raw.ranges : []),
    ]
      .map((part) => ({ from: intOf(part?.from), to: intOf(part?.to) }))
      .filter((part) => part.from !== undefined && part.to !== undefined);
  };
  // **载体 = 带 `foldedRoundRange` 的那一行**（按**行下标**认，不按轮号）：写侧 `foldedRoundRange`
  // 与停写前的 `foldedFacts` 是同一个条件、同一处落笔（`orchestrator.js` 里两者都跟在 `compaction`
  // 后面），所以那批行恰好就是「当年真挂过 `foldedFacts` 的那些行」。按轮号认会挂错：同一轮号在
  // 账本里可以有多条行（普通轮信封 + 折叠摘要消息行），实测 facts 会挂到后一条行上去。
  const carriers = [];
  records.forEach((record, index) => {
    const ranges = rangesOf(record);
    if (ranges.length > 0) carriers.push({ index, ranges });
  });
  /** @type {Set<number>} 已被占的行 */
  const taken = new Set();
  /** @type {Set<number>} 「无处可放」折被迫并入的行（收尾 map 对这些行放行旧 `foldedFacts` 跳过） */
  const forced = new Set();
  /** @type {Map<number, object[]>} 行下标 → 落到该行的折（同一行多折时下面合并区间） */
  const byIndex = new Map();
  const push = (/** @type {number} */ index, /** @type {object} */ facts) => {
    const list = byIndex.get(index) ?? [];
    list.push(facts);
    byIndex.set(index, list);
  };
  const assigned = (/** @type {object} */ facts) => {
    for (const list of byIndex.values()) {
      if (list.includes(facts)) return true;
    }
    return false;
  };
  const entries = sorted
    .map((row) => ({
      facts: converted.get(row) ?? (typeof row.text === "string" ? row : undefined),
      from: intOf(row.fromRound) ?? intOf(row.from),
      to: intOf(row.cutRound) ?? intOf(row.toRound) ?? intOf(row.to),
      rounds: intOf(row.rounds),
    }))
    .filter((entry) => entry.facts !== undefined);
  // 三遍对号（依次放宽）：① 精确区间 `from..to` → ② 只按切点 `to` → ③ 按 `seq` 顺序配剩余载体行
  // → ④ 连载体行都没有（旧行缺区间列 / 那一轮的行没落盘）时退回「第一条 `round > 切点` 的行」，
  //   再没有就挂最后一行：**不丢事实**，只是位置不精确。
  for (const pass of ["exact", "cut", "contain", "order", "loose"]) {
    for (const entry of entries) {
      if (assigned(entry.facts)) continue;
      /** @type {any} */
      let hit;
      // ①② 两遍**不看 `taken`**：一个载体行可以带多个区间（一轮里连折两次，写侧把两次的区间都
      // 留在了同一条行上），此时两折都必须落在这条行上、由 `mergeSameRoundFacts` 合成一条。
      // 评审 P2-4 点名的错法：一旦「已占就不再匹配」，第二折会被 ③④ 的宽松回退派到**另一条**载体去。
      if (pass === "exact" && entry.from !== undefined && entry.to !== undefined) {
        hit = carriers.find((carrier) => carrier.ranges.some(
          (range) => range.from === entry.from && range.to === entry.to));
      } else if (pass === "cut" && entry.to !== undefined) {
        hit = carriers.find((carrier) => carrier.ranges.some((range) => range.to === entry.to));
      } else if (pass === "contain" && entry.from !== undefined && entry.to !== undefined) {
        // 载体行的区间**包住**这一折（一轮里连折两次 ⇒ 写侧把两次的区间并成一条，逐折的精确区间
        // 对不上任何一条行）。评审 P2-4：这一遍必须排在「按顺序找空位」之前，否则第二折会被派到
        // **另一条**载体上去（区间明明在它肚子里）。
        hit = carriers.find((carrier) => carrier.ranges.some(
          (range) => range.from <= /** @type {number} */ (entry.from)
            && range.to >= /** @type {number} */ (entry.to)));
      } else if (pass === "order") {
        hit = carriers.find((carrier) => !taken.has(carrier.index));
      } else if (pass === "loose") {
        // 兜底要挑一条**能接住这一折**的行：没被本次投影占过（`!taken`）、且**没带旧 `foldedFacts`**
        // ——收尾 map 对已带旧格的行按「旧账本原样」整行跳过 ⇒ 挂上去的折会**静默消失**（issue #1291：
        // 老做法无脑挂 `records.length - 1`，那条恰好是带旧格的老行时，这一折既没合并也没落到别处）。
        const receptive = (/** @type {number} */ index) => !taken.has(index)
          && records[index] !== null && typeof records[index] === "object" && !Array.isArray(records[index])
          && records[index][FOLDED_FACTS_RECORD_FIELD] === undefined;
        let index = records.findIndex((record, i) => receptive(i)
          && entry.to !== undefined && intOf(record?.round) !== undefined
          && /** @type {number} */ (record.round) > entry.to);
        // 找不到 `round > 切点` 的能接行 ⇒ 退回**最靠后的一条能接的行**（贴近「挂最后一行」的旧语义），
        // 而不是硬挂最后一行（那条可能带旧格接不住）。
        for (let i = records.length - 1; index < 0 && i >= 0; i -= 1) {
          if (receptive(i)) index = i;
        }
        // 一条能接的都没有 ⇒ 这一折留到循环后统一兜底（见 `forced`），**不静默丢**。
        if (index < 0) continue;
        hit = { index };
      }
      if (hit === undefined) continue;   // 这一遍配不上：留给下一遍（更宽的口径）
      taken.add(hit.index);
      push(hit.index, entry.facts);
    }
  }
  // **无处可放的折兜底**（issue #1291）：`loose` 也挑不到一条能接的行（混合账本里全是带旧
  // `foldedFacts` 的老行）⇒ 照本函数「不丢事实」的口径，把仍未落位的折并进**最后一行**
  // （`mergeSameRoundFacts` 只增不丢，旧事实与新折一起留得住）。代价：那一行不再逐字等于改前——
  // 但只在「无处可放」时发生，是两害取轻（旧行为是整折静默消失）。
  for (const entry of entries) {
    if (assigned(entry.facts)) continue;
    const index = records.length - 1;
    forced.add(index);
    push(index, entry.facts);
  }
  if (byIndex.size === 0) return records;
  return records.map((record, index) => {
    if (record === null || typeof record !== "object") return record;
    // ① 旧账本原样：已带 `foldedFacts` 的行整行跳过；**除非**它是「无处可放」折被迫并入的那一行
    // （`forced`）——那种行宁可与旧格合并也不让新折消失（issue #1291）。
    if (record[FOLDED_FACTS_RECORD_FIELD] !== undefined && !forced.has(index)) return record;
    const list = byIndex.get(index);
    if (list === undefined || list.length === 0) return record;
    // 合并前先按 `seq` 排一遍：上面那四遍对号是**按口径**依次派发的（精确区间 → 切点 → 包住 → 顺序），
    // 同一行上多折时的入表顺序不等于折叠顺序（实测：切点命中的那一折会先进表）。不排序就会把
    // 「最后被赋值的那一折」挑错，正文与 `foldId` 都会取到前一折。
    const ordered = sortSameRoundFoldFacts(list);
    // **forced 行**（issue #1291「无处可放」兜底）：与该行原有 `foldedFacts` 合并，且**旧正文与新折
    // 正文都留住**（`mergeSameRoundFacts` 的 `text` 只取最后一折、会盖掉旧正文 ⇒ 这里把两段接上）。
    if (forced.has(index) && record[FOLDED_FACTS_RECORD_FIELD] !== undefined) {
      const prior = /** @type {Record<string, any>} */ (record[FOLDED_FACTS_RECORD_FIELD]);
      // **先按身份去重**（评审 P2）：`prior` 是轮记录退路那份，`ordered` 是从 `foldRows` 通道匹到的折。
      // 若前面某遍已把与 `prior` 同一条折（`foldIdentityKey` 相同）放进了 `ordered`，`mergeSameRoundFacts`
      // 会把同一条折算两次（`rounds` 是各折自算之和 ⇒ 直接翻倍、正文重复一段）。口径同合并读
      // `mergeFoldRecords`：按 `foldIdentityKey` 去重、**通道行赢** ⇒ `prior` 重复的那一条丢掉、只留
      // 通道侧（`ordered`）那一份；`prior` 若有通道没匹到的旧折才保留（那才是「不丢旧事实」）。
      const orderedKeys = new Set(ordered.map((fold) => foldIdentityKey(/** @type {any} */ (fold))));
      const combined = orderedKeys.has(foldIdentityKey(prior)) ? [...ordered] : [prior, ...ordered];
      const mergedForced = mergeSameRoundFacts(combined);
      const texts = combined
        .map((fold) => /** @type {any} */ (fold).text)
        .filter((value) => typeof value === "string" && value.trim() !== "");
      if (texts.length > 0) {
        mergedForced.text = texts.join("\n");
        mergedForced.bytes = Buffer.byteLength(mergedForced.text, "utf8");
      }
      return { ...record, [FOLDED_FACTS_RECORD_FIELD]: structuredClone(mergedForced) };
    }
    return { ...record, [FOLDED_FACTS_RECORD_FIELD]: structuredClone(mergeSameRoundFacts(ordered)) };
  });
}

/**
 * 同一轮上落到多条折（一轮里折两次：拆轮、或策略折 + 预算兼底折）⇒ 合成一条，口径与停写前
 * 逐字一致：那份 `foldedFacts` 是**最后被赋值的那一条**（`roundRecord[...]` 重复赋值就是后者赢），
 * 但区间取**并**（写侧 `foldedRoundRange` 本来就是多折合并后的跨度，#326-C 钉的就是这一格）。
 *
 * `rounds` 是**各折自己那一条的 `rounds` 之和**，不是 `max(to) - min(from) + 1`（评审 P2-5）：
 * 折 `1–2` 与 `4–4` 的并区间跨度是 4，真折掉的轮数只有 3——同档口径早就写明「区间可能有空档，
 * `rounds` 不总等于区间长度」（#1046 的 `rounds` 等于**本折**覆盖轮数）。缺 `rounds` 的那一折
 * 才退回按它自己的区间长度算；有一条缺到连自身区间都拼不出 ⇒ 不写 `rounds`（无事实不写键）。
 *
 * @param {object[]} list 按 `seq` 升序的那几折
 * @returns {object}
 */
function mergeSameRoundFacts(list) {
  if (list.length === 1) return list[0];
  const last = /** @type {Record<string, any>} */ ({ ...list[list.length - 1] });
  const intOf = (/** @type {unknown} */ value) => (Number.isSafeInteger(value) ? /** @type {number} */ (value) : undefined);
  const froms = list.map((facts) => intOf(facts.from)).filter((value) => value !== undefined);
  const tos = list.map((facts) => intOf(facts.to)).filter((value) => value !== undefined);
  if (froms.length > 0) last.from = Math.min(...froms);
  if (tos.length > 0) last.to = Math.max(...tos);
  /** @type {(number|undefined)[]} 每一折各自折掉的轮数（`rounds` 列优先，缺了才按它自己的区间算） */
  const perFold = list.map((facts) => intOf(/** @type {any} */ (facts).rounds)
    ?? (() => {
      const from = intOf(/** @type {any} */ (facts).from);
      const to = intOf(/** @type {any} */ (facts).to);
      return from !== undefined && to !== undefined && to >= from ? to - from + 1 : undefined;
    })());
  if (perFold.every((value) => value !== undefined)) {
    last.rounds = /** @type {number[]} */ (perFold).reduce((total, value) => total + (value ?? 0), 0);
  } else {
    delete last.rounds;
  }
  return last;
}

/**
 * 「同一轮上的那几折」按折叠顺序排一遍（`seq` 升序，缺 `seq` 排最后并退回比 `from`）。
 * 上面那四遍对号是**按口径**依次派发的（精确区间 → 切点 → 包住 → 顺序），同一行上多折时的入表顺序
 * 不等于折叠顺序（实测：切点命中的那一折会先进表）。不排序就会把「最后被赋值的那一折」挑错，
 * 正文与 `foldId` 都会取到前一折。
 *
 * 读侧（`applyFoldRecordsToRoundRecords`）与写侧（`mergeSameRoundFoldFacts`）共用这一份比较器：
 * `mergeSameRoundFacts` 的「后者赢」只有在入参是折叠顺序时才成立。
 *
 * @param {object[]} list
 * @returns {object[]}
 */
function sortSameRoundFoldFacts(list) {
  return [...list].sort((left, right) => {
    const leftSeq = Number.isSafeInteger(/** @type {any} */ (left).seq) ? /** @type {number} */ (left.seq) : Number.MAX_SAFE_INTEGER;
    const rightSeq = Number.isSafeInteger(/** @type {any} */ (right).seq) ? /** @type {number} */ (right.seq) : Number.MAX_SAFE_INTEGER;
    if (leftSeq !== rightSeq) return leftSeq - rightSeq;
    const leftFrom = Number.isSafeInteger(/** @type {any} */ (left).from) ? /** @type {number} */ (left.from) : 0;
    const rightFrom = Number.isSafeInteger(/** @type {any} */ (right).from) ? /** @type {number} */ (right.from) : 0;
    return leftFrom - rightFrom;
  });
}

/**
 * **写侧**（`src/loop/orchestrator.js` 的轮记录退路）复用的那一个入口（issue #1308 返工）：
 * 一轮里折了多次 ⇒ 轮记录那格 `foldedFacts` 必须是这些折按上面契约合成的那一份
 * （后者赢 + 区间取并 + `rounds` 求和），**不是**「第一折」或「最后一折」那一条原始事实。
 *
 * 存在的理由就是「口径只许有一处」：写侧不许另造第二套合并算法，读侧投影
 * （`applyFoldRecordsToRoundRecords`）与写侧退路必须算出同一个东西。
 * 只有一条折时原样返回那一条（单折形状逐字不变）。
 *
 * @param {object[]} factsList 同一轮各折自己的 `foldedFacts`（顺序不限，内部按折叠顺序排）
 * @returns {object|undefined} 空入参 ⇒ `undefined`（没有事实可写，调用方不落键）
 */
export function mergeSameRoundFoldFacts(factsList) {
  const ordered = sortSameRoundFoldFacts(Array.isArray(factsList) ? factsList : []);
  return ordered.length === 0 ? undefined : mergeSameRoundFacts(ordered);
}

/**
 * 合并读（ADR §4）的**唯一口径**（issue #971 ②）：`folds` 通道 ∪ 轮记录 `foldedFacts`，按
 * `foldIdentityKey` 去重、**通道行优先**（轮记录先占位、通道行后入覆盖），再按 `seq` 升序。
 * 纯函数、不 clone（调用方自己决定要不要副本）。orchestrator 的 resume 合并读与两侧 store 的
 * `appendFold` 播种都走它 ⇒ 「口径只许有一处」。
 *
 * 九列通道行在合并前先经 `foldRecordsToFacts` 转成旧形状；旧形状原样。混装可处理。
 *
 * @param {{ channelRows?: object[], roundFacts?: object[] }} input
 * @returns {object[]}
 */
export function mergeFoldRecords({ channelRows = [], roundFacts = [] }) {
  // 分离九列行与旧形状行
  const nineCol = channelRows.filter(isFoldRecord);
  const legacy = channelRows.filter((row) => !isFoldRecord(row));
  // 九列 → 旧形状
  const converted = nineCol.length > 0 ? foldRecordsToFacts(nineCol) : [];
  const allChannel = [...legacy, ...converted];

  /** @type {Map<string, object>} */
  const byIdentity = new Map();
  for (const facts of roundFacts) byIdentity.set(foldIdentityKey(facts), facts);
  for (const row of allChannel) byIdentity.set(foldIdentityKey(row), row);
  return sortFoldsBySeq([...byIdentity.values()]);
}

/**
 * 按 `seq` 升序返回折叠行（缺 `seq` / 非安全整数的排最前，视作 `0`）。V8 的 `Array#sort` 是**稳定**
 * 排序 ⇒ 同 `seq` 保持入参相对序，两侧（同一份实现）必然同序。这是 `loadFolds()` 的**契约顺序**，
 * 也是「文件 / 内存逐字节相同」的前提。
 *
 * @param {object[]} rows
 * @returns {object[]}
 */
export function sortFoldsBySeq(rows) {
  const num = (/** @type {object} */ row) => {
    const seq = /** @type {{ seq?: unknown }} */ (row ?? {}).seq;
    return Number.isSafeInteger(seq) && /** @type {number} */ (seq) > 0
      ? /** @type {number} */ (seq)
      : 0;
  };
  return [...rows].sort((left, right) => num(left) - num(right));
}

/**
 * 合并读（ADR §4）的**身份键**：`foldId` → `fingerprint` → `sha256(from, to, text)` 三级回退。
 * 两处（`folds` 通道与轮记录 `foldedFacts`）算出同一个键 ⇒ 判为同一条折叠、只留一条。
 *
 * @param {any} fold
 * @returns {string}
 */
export function foldIdentityKey(fold) {
  if (typeof fold?.foldId === "string" && fold.foldId !== "") {
    return `id:${fold.foldId}`;
  }
  if (typeof fold?.fingerprint === "string" && fold.fingerprint !== "") {
    return `fp:${fold.fingerprint}`;
  }
  // 九列行没有 from/to/text 也没有 fingerprint（只有 foldId，上面已命中）；
  // 走到这里的一定是旧形状（至少有 text）。
  const identity = [fold?.from ?? null, fold?.to ?? null, fold?.text ?? ""];
  // **三无行不互相碰撞**（issue #1291）：无 `foldId`/`fingerprint`、且 `from`/`to`/`text` 三格都
  // 拿不到 ⇒ 老实现哈希输入恒为 `[null, null, ""]`，多条这种畸形行同键、`mergeFoldRecords` 去重
  // （及 `mergeSameRoundFacts` / `seedFoldAllocator` 同一口径）时坦缩成一条。拿不到身份就别当同
  // 一条：仅当退化成这副「三无」输入时才补**区分量**（`seq` / 轮号 / `rounds` / 列内正文），让本就
  // 不同的行不再互撞；`from`/`to`/`text` 任一有值的行输入不变 ⇒ 既有键逐字不动。
  if (identity[0] === null && identity[1] === null && identity[2] === "") {
    identity.push(
      fold?.seq ?? null,
      fold?.round ?? fold?.cutRound ?? null,
      fold?.rounds ?? null,
      fold?.description ?? "",
    );
  }
  const digest = createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex");
  return `tx:${digest}`;
}
