// @ts-check
//
// TranscriptStore 的**文件**介质（issue #1251 / D10 之后）：只实现介质原语（`appendRow` /
// `scanRows` / `appendRaw` / `repairTail` / `inWriteLock` / `clearChannel` / 两个 latest-only
// 单槽），语义住在 `./transcript-core.js`（键派生、指纹与冲突、写侧守卫、读侧折叠、恢复行编排、
// 折叠通道 seq、run-state 合并与保守关门）。
//
// **耐久级别（issue #1266 D13）**：追加是 `append` 写完即返回，**不做 fsync / fdatasync**。
// 强度到「已交给内核」为止：进程崩溃（含本进程被 kill）**不丢已经返回的写**——数据已在
// page cache，内核会继续写盘；但**掉电 / 内核崩溃可能丢尾部**最后几行，这正是 `repairTail`
// 要修的残段（它修的是“尾部残段不拆行”，不是“把未落盘的数据找回来”）。宿主需要
// 「返回即耐久」就得在自己的写点之外自己 fsync：本介质不提供这个强度，也不假装提供。
// （同样的句子在契约 `docs/host-consumer-contract.md` 与其 `_cn` 同步一份。）
//
// 留在本文件的只有介质特有物：路径命名（`safeRunId` 与侧车，见下面的公开面）、单写者追加锁、
// 崩溃留下的尾部残段修复、进程内 `(size, mtimeMs)` 新鲜度的幂等 key 缓存（issue #160）、
// 逐行 JSONL 读、崩溃留下的尾部残段修复与抛错形状。issue #1261（store v2 阶段 2-d）起本文件
// 不再有 latest-only 单槽（`.state.json` / `.status.json` 与 `writeSlot` / `readSlot` / `quarantineSlot`
// 一起删除）——run-state 快照通道退役后没有非追加落点需要原子覆盖写。
//
// **公开面一个都没动**：`safeRunId` / `transcriptPath` / `recoveryRowsPath` / `foldsPath` /
// `readTranscriptTailLines` 仍是导出（宿主登记子 run 路径、`tail` 只读尾窗都在用它们），
// `createFileTranscriptStore({dir})` 的签名与返回值逐字不变。`FoldSeedUnavailableError` 的
// 实现搬进了核心（它跟的是「播种」这条语义，不是文件），这里**重导出**同名符号 ⇒ 宿主的
// `import` 与 `instanceof` 面不变。issue #1255（store v2 2-a）是**加法**：新导出 `eventsPath`
// （事件侧车 `<runId>.events.jsonl` 的命名算子，与 `foldsPath` 同族），`.events` 进保留侧车后缀
// （#1232 同一个坑 ⇒ 以它结尾的 runId 改走哈希名，CHANGELOG 写清）。

import { createReadStream, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createTranscriptStore } from "./transcript-core.js";

// 播种读不动轮记录时的 fail-closed 错误（实现见 `./transcript-core.js`）。重导出是公开面的一部分。
export { FoldSeedUnavailableError } from "./transcript-core.js";

const HASHED_RUN_ID_PREFIX = "run-h-";

/**
 * 轮记录形状（store v2 #1281 口径）：`textPreview` / `l0facts` / `foldedPayload` 已从引擎
 * 停写（均为从账本可重算/冗余的派生副本），但仍作为**可选字段**保留——旧账本行可能带它们，
 * `load()` 需原样读回（读侧兼容）。新写入的记录不再带这三个键。`foldedPayloadMeta` 仍在写。
 *
 * @typedef {{
 *   round:number,
 *   messages: object[],
 *   folded?:boolean,
 *   ts?:string,
 *   foldedPayload?:any,
 *   dedupKey?:string,
 *   roundKey?:string,
 *   navigationRecord?:object,
 *   foldedRoundRange?:{from:number,to:number},
 *   response?:{content:object[], stopReason?:string, usage?:object},
 *   sentRequestParams?:{reasoningEffort:{hostValue:any,sentValue:any,source:string,translated?:boolean}},
 *   textPreview?:string,
 *   toolUses?:number,
 *   summary?:{action:string,note:string}|"missing",
 *   foldedFacts?:{text:string,title?:string,origin:"mechanical"|"semantic"|"host",increment?:{text:string,origin:"mechanical"|"semantic"|"host",from?:number,to?:number,rounds?:number,bytes:number,truncated?:boolean,bytesBefore?:number},summary?:string,toolCalls?:{name:string,argsSummary:string}[],summaryDropped?:boolean,descriptionTruncated?:boolean,source:string,strategy:string,bytes:number,from?:number,to?:number,rounds?:number,truncated?:boolean,bytesBefore?:number,degradeReason?:string,fingerprint?:string},
 *   l0facts?:object
 * }} RoundRecord
 */

// issue #1232（store 审计 D3）：侧车后缀。`.recovery` / `.partial` / `.folds` 会以
// `<safeRunId(base)><后缀>.jsonl` 成为某个 run 的侧车（见 recoveryRowsPath / foldsPath）。
// 于是 id 若**以这些后缀结尾**，它的主账本 `<id>.jsonl` 恰好等于 base 的侧车路径
// （`job.partial` → `job.partial.jsonl` = `job` 的那份半截正文侧车）——两个 run 共用一份文件，
// `clearRecoveryRows("job")`（非续跑启动即调）删侧车 = 删掉 `job.partial` 的整本账本。
// 这类 id 归入不安全 ⇒ 走哈希名，从源头杜绝别名。`.state` / `.status` 侧车以 `.json` 结尾，
// 与主账本的 `.jsonl` 不会相撞，不在其列。
//
// `.partial` 为什么还在表里（issue #1250 删了半截正文通道之后）：引擎从 0.41 起**不再写**
// `<base>.partial.jsonl`，但**存量文件仍在盘上**（旧版本的 run 写过，`clearRecoveryRows` 也不再
// 删它）⇒ 以 `.partial` 结尾的 runId 仍会与那份残留同名。把它从表里摘掉还会让这类 id 的账本名
// 从哈希名**改回**可读名——那是第二次路径迁移，与 #1232 刚告知宿主的改名相拧。
//
// `.events` 是 issue #1255（store v2 阶段 2-a）新加的同款坑：新侧车 `<base>.events.jsonl` 一落地，
// 以 `.events` 结尾的 runId（`job.events`）的主账本 `job.events.jsonl` 就恰好是 `job` 的那份侧车
// ——同一个别名，同一条修法（归入不安全 ⇒ 哈希名）。这也是 #1232 已告知宿主的哈希集合的**又一次
// 路径迁移**（以 `.events` 结尾的存量 id 从本版起改走哈希名），CHANGELOG 写清。
// issue #1270（store v2 3-a-1）：`.messages` 是同款坑——messages 侧车 `<base>.messages.jsonl` 一落地，
// 以 `.messages` 结尾的 runId（`job.messages`）的主账本 `job.messages.jsonl` 就恰好是 `job` 的那份
// 侧车 ⇒ 与上面同一条迁移口径适用（以 `.messages` 结尾的存量 id 从本版起改走哈希名）。
const RESERVED_RUN_ID_SIDECAR_SUFFIXES = [
  ".recovery", ".partial", ".folds", ".events", ".messages",
];
export { RESERVED_RUN_ID_SIDECAR_SUFFIXES };

export function safeRunId(runId) {
  const value = String(runId);
  if (/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(value)
    && value !== "." && value !== ".."
    && !value.startsWith(HASHED_RUN_ID_PREFIX)
    // issue #1232：以侧车后缀结尾的 id 会让自己的主账本撞成 base 的侧车 ⇒ 一并哈希。
    // 后缀比对**大小写不敏感**（评审）：在不区分大小写的卷（macOS / Windows）上 `job.PARTIAL`
    // 的 `<id>.jsonl` 与 `job` 的那份侧车仍是同一个文件，只按小写比会漏掉。
    && !RESERVED_RUN_ID_SIDECAR_SUFFIXES.some((suffix) => value.toLowerCase().endsWith(suffix))) {
    // Keep existing safe-id filenames readable; the reserved prefix prevents
    // a user id from colliding with the hashed namespace. Legacy unsafe
    // run-<hash> names are intentionally not read because they are ambiguous.
    //
    // 迁移（issue #1232）：此前以 `.recovery`/`.partial`/`.folds` 结尾的 id 走的是原样路径，
    // 本版起改走哈希名 ⇒ **存量账本路径会变**；issue #1255 把同一坑的 `.events` 也加了进来，
    // 同一条迁移口径适用到以 `.events` 结尾的 id。这里**不做**读侧旧路径回退：旧路径
    // `<base><后缀>.jsonl` 在本版仍是 base 合法侧车（`safeRunId(base)` 不变），回退读它会在
    // 「base 与 base+后缀 并存」这一正是本 bug 的场景里，把 base 的侧车当成另一 run 的账本读回——
    // 引入的错与要修的错同源，且无廉价确定性判据可区分二者。故走 **CHANGELOG 手工改名**
    // 口径：宿主把这类存量文件重命名到新的 `run-h-<sha256 前 24 位>.jsonl`。
    return value;
  }
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 24);
  return `${HASHED_RUN_ID_PREFIX}${digest}`;
}

/**
 * transcript 的落盘路径——**命名口径的唯一实现**（`<dir>/<safeRunId(runId)>.jsonl`）。
 *
 * issue #626 C1：从私有 helper 提成导出，是因为宿主需要**登记**子 run 的 transcript 路径
 * （`createDelegateTool` 的 `transcriptPathFor`）给父 run 的 `tail` 读。宿主**不许**自己拼
 * `${runId}.jsonl`：`safeRunId` 会把不安全的 id 哈希成 `run-h-<sha256>`，手拼的路径对那类 id
 * 恒错，而错法是「文件永远不存在」这种静默形状。
 *
 * @param {string} dir
 * @param {string} runId
 * @returns {string}
 */
export function transcriptPath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.jsonl`);
}

/**
 * issue #769：**恢复行通道**的落盘路径（`<dir>/<safeRunId(runId)>.recovery.jsonl`）。
 *
 * 为什么不挤在 transcript 同一份 `.jsonl` 里（设计裁决，契约里也写了）：`appendRound` 那条是
 * **轮记录通道**，行进去就成了一条轮记录——读轮记录的每一处（`store.load()` 的行序与索引、
 * final guard、聚合预算、`onRound` 观察器、261021 golden 夹具）都会读到它，实测弄红 29 例；
 * 而恢复行**不是一轮**，它带的是「某个 `tool_use` 执行过了」这种事件。
 * ⇒ 同目录另开一份 append-only 文件：**轮记录通道的每一个读口零改动**，恢复行走自己的读口
 * `listRecoveryRows()`。一行一个事件、只追加、永不改写、永不丢弃。
 * （issue #827 曾在这里另开一份文件放半截正文槽，issue #1250 把那条通道整条删了；
 * 升级前混写的旧行里残留的那种 `recoveryEvent` 仍从这里原样读出，读侧不认 ⇒ 等价于不存在。）
 * @param {string} dir @param {string} runId @returns {string}
 */
export function recoveryRowsPath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.recovery.jsonl`);
}

/**
 * ADR-022 §1.3：**折叠通道**的落盘路径 `<dir>/<safeRunId(runId)>.folds.jsonl`。
 *
 * 与 recovery 侧车同款写法：一表一文件、只追加、走自己的读口 `loadFolds()`——**轮记录通道的
 * 每一个读口零改动**（ADR 对恢复行同款的理由）。命名口径仍由 `safeRunId` 唯一实现。
 * @param {string} dir @param {string} runId @returns {string}
 */
export function foldsPath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.folds.jsonl`);
}

/**
 * issue #1255（store v2 阶段 2-a）：**事件通道**的落盘路径 `<dir>/<safeRunId(runId)>.events.jsonl`。
 *
 * 与 recovery / folds 侧车同款写法：一表一文件、只追加、走自己的读口 `loadEvents()`——轮记录与
 * 恢复行的读口零改动。事件形状见 `docs/design/2026-12-27-store-v2-shape.md` §2.3（幂等键 = 行自带的
 * `eventKey`，写入口 `appendEvent`）。命名口径仍由 `safeRunId` 唯一实现；`.events` 已随本刀进保留
 * 侧车后缀（#1232 同一个坑）。
 * @param {string} dir @param {string} runId @returns {string}
 */
export function eventsPath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.events.jsonl`);
}

/**
 * issue #1270（store v2 阶段 3-a-1）：**messages 通道**的落盘路径 `<dir>/<safeRunId(runId)>.messages.jsonl`。
 *
 * 与 recovery / folds / events 侧车同款写法：一表一文件、只追加、走自己的读口 `loadMessages()`——
 * 轮记录与恢复行的读口零改动。消息行形状见 `docs/design/2026-12-27-store-v2-shape.md` §2.1（幂等键
 * = `(round, seq)`，写入口 `appendMessage`）。命名口径仍由 `safeRunId` 唯一实现；`.messages` 已随本刀
 * 进保留侧车后缀（#1232 同一个坑，迁移说明见上方 `RESERVED_RUN_ID_SIDECAR_SUFFIXES`）。
 * @param {string} dir @param {string} runId @returns {string}
 */
export function messagesPath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.messages.jsonl`);
}

/**
 * 通道名 → 落盘文件。`round` = 主账本，`recovery` / `folds` / `event` = 三份侧车（issue #1255
 * 加了 `event` ⇒ `<runId>.events.jsonl`，见 eventsPath）。
 * @param {string} channel @param {string} dir @param {string} runId @returns {string}
 */
function channelPath(channel, dir, runId) {
  if (channel === "recovery") return recoveryRowsPath(dir, runId);
  if (channel === "folds") return foldsPath(dir, runId);
  if (channel === "event") return eventsPath(dir, runId);
  if (channel === "message") return messagesPath(dir, runId);
  return transcriptPath(dir, runId);
}

// issue #160：(size, mtimeMs) 新鲜度戳。文件缺失时 size/mtimeMs 均为 null。
async function statStamp(path) {
  try {
    const { size, mtimeMs } = await stat(path);
    return { size, mtimeMs };
  } catch (error) {
    if (error?.code === "ENOENT") return { size: null, mtimeMs: null };
    throw error;
  }
}

function stampsMatch(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/**
 * issue #1279 P2：`append_seq` 缓存的三表组合新鲜度戳（同步）。三张通道文件各取 `size:mtimeMs`，
 * 缺失记 `0:0`。任一文件被（本实例写 / 外部 / 跨实例）改动 ⇒ 戳变 ⇒ 触发核心侧重建。
 * @param {string} dir @param {string} runId @returns {string}
 */
export function appendSeqStampOf3(dir, runId) {
  const one = (/** @type {string} */ p) => {
    try {
      const { size, mtimeMs } = statSync(p);
      return `${String(size)}:${String(mtimeMs)}`;
    } catch (error) {
      // 只有「文件不存在」才算「还没写过」（记 `0:0`）。**其他错误一律抛出**（评审 PR #1280 二轮）：
      // 把 EACCES / ELOOP 这类 stat 错误也当 `0:0`，缓存就会存下一个看起来有效的戳，之后外部串行
      // 追加而 stat 仍报错时命中缓存、跳过三表扫描 ⇒ 复用旧序号。fail-closed 与写侧扫盘同口径。
      if (/** @type {any} */ (error)?.code === "ENOENT") return "0:0";
      throw error;
    }
  };
  return `${one(transcriptPath(dir, runId))}#${one(channelPath("message", dir, runId))}#${one(channelPath("event", dir, runId))}`;
}

/**
 * issue #1231：「这一行算不算一条记录」的判据（**读写两侧共用**）—— 只有 JSON 对象行算。
 *
 * 为什么要有它：`readRecords` 的解析单位是「一行一个 JSON 值」，`null` / `[]` / `"str"` 这类行
 * 解析得出来但不是记录（`record.messages` 取不到，resume 侧会崩）。在修前它们由**读路径的修尾**
 * 挡掉（`repairTrailingFragment` 把非对象尾行隔离成 `.corrupt.*` 再截断），而 issue #1231 把修尾
 * 收回了持锁的写路径 ⇒ 读路径必须自己把这类行丢掉，否则「不抛」与「不返回垃圾」只能二选一。
 *
 * 用在哪两处（同一条判据，不留第二份写法）：读侧 `loadRecords`（非对象行不进返回值）、写侧
 * `repairTrailingFragment`（「补 `\n`」仍然「隔离截断」的分叉就在它）。两者口径必须同式，否则
 * 「补了换行、下次却当垃圾跳过」这种自相矛盾会留在两份内联判据里漂出来。
 * 它**不顶替**写侧入口守卫 `src/store/transcript-dedup.js#assertSafeRound`（轮号必须是安全整数）：
 * 一条管「这行像不像记录」，一条管「这行能不能入账」。守卫本身在核心（`./transcript-core.js`）。
 *
 * @param {any} value `JSON.parse` 出来的一个值
 * @returns {boolean} `true` = 是一个 JSON 对象（非 `null`、非数组）
 */
function isRecordShaped(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 逐行读 JSONL，**只读不改盘**。
 *
 * 两条读侧口径（`loadRecords` 与其余调用方共用，见各自调用点）：
 *   · 解析不出来的**尾部**残段（崩溃/并发写留下的半行）跳过 —— 那是写盘进行中的正常形状；
 *     中间行解析不了照旧抛（fail-closed，见 `dedupKeysFor`）。
 *   · 解析得出来但**不是对象**的行（`null` / 数组 / 标量）会原样 yield —— 是不是记录由调用方判
 *     （`isRecordShaped`）。这里不偷偷过滤：`dedupKeysFor` / `findRecordByKey` / `scanChannel`
 *     这些调用方要的是「文件里有哪几行」，替它们丢行会改幂等判定的输入面。
 *
 * @param {string} path
 * @returns {AsyncGenerator<any>} 每行 `JSON.parse` 出来的值（不做形状过滤）
 */
async function* readRecords(path) {
  try {
    const stream = createReadStream(path, { encoding: "utf8" });
    let buffer = "";

    for await (const chunk of stream) {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const jsonLine = line.endsWith("\r") ? line.slice(0, -1) : line;
        yield JSON.parse(jsonLine);
        newlineIndex = buffer.indexOf("\n");
      }
    }

    // A crash can leave a complete JSON record after the final newline.
    // Ignore an incomplete tail, matching repairTrailingFragment semantics.
    if (buffer.length > 0) {
      const jsonLine = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      try {
        yield JSON.parse(jsonLine);
      } catch {
        // An incomplete EOF fragment is not a readable record.
      }
    }
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
}

/**
 * issue #626 C1 —— **非破坏性**的「文件尾原始行」读取：只读、不修复尾部、不截断、不写盘。
 *
 * 为什么要它（而不是直接 `createFileTranscriptStore().load()`）：父 run 要看**子 run 现在在干什么**。
 * 在 issue #626 拓下这道口子时，`load()` 还会先跑 `repairTranscriptTail`（`open(path, "r+")` + 半行
 * 残段隔离成 `.corrupt.*` + 截断）——对一个**正在被别的进程追加写**的 transcript，那不是读，那是动刀：
 * 父读一次就可能把子还没写完的那一行截掉。所以尾读必须有自己的只读口子。
 * **issue #1231 之后 `load()` 也不再改盘了**（修尾全部收回持锁的写路径），但本口子仍不被 `load()`
 * 顶替：它**只读文件尾**（反向分块 + `maxBytes` 硬上限），而 `load()` 要整本读全量、还要跑折叠 ——
 * 看「现在在干什么」不该把子的整份账本摄进父内存。
 *
 * 口径（与 `readRecords` 同一个解析单位——一行一个 JSON 对象，**没有第二个 JSONL 解析器**）：
 *   · 从文件尾**反向分块**读，凑够 `lines + 1` 个换行就停（多要一个是为了丢掉可能被切开的半截首行），
 *     或者读到文件头，或者撞上 `maxBytes` 硬上限（病态文件不许把父 run 的内存吃掉）；
 *   · 首行是「窗口切出来的半截」⇒ 丢掉（它不是文件里的半截，是我们读法的边界）；
 *   · 尾行没有换行收尾且 `JSON.parse` 不了 ⇒ `partial: true`（写盘进行中的正常现象），**不抛**；
 *     尾行没有换行但能解析 ⇒ 完整 JSON 缺 LF（崩溃形状），照收，不算 partial——与
 *     `repairTrailingFragment` 的判据同源（那种尾部它会补 `\n` 而不是隔离）；
 *   · 窗口内**非尾部**的坏行按「读不动的行」跳过，不改 `partial`（单写者追加写只可能坏在尾部；
 *     真坏了也不该让父 run 拿不到后面那些好行）。
 *
 * 返回 `{ rows, partial, hasMore, missing }`：`rows` 是解析成功的对象行（落盘顺序），
 * `hasMore` 表示窗口之外**还有更早的行没给**（= 只回了文件尾），`missing` 表示文件不存在/打不开。
 *
 * @param {string} path transcript 文件路径
 * @param {{lines?: number, chunkBytes?: number, maxBytes?: number}} [options]
 *   `lines` 至少要凑够的行数（不含可能被丢掉的那半截），缺省 9；`chunkBytes` 单次读的字节数，缺省 64 KiB；
 *   `maxBytes` 反向读的总字节硬上限，缺省 4 MiB。
 * @returns {Promise<{rows: any[], partial: boolean, hasMore: boolean, missing: boolean}>}
 */
export async function readTranscriptTailLines(path, { lines = 9, chunkBytes = 64 * 1024, maxBytes = 4 * 1024 * 1024 } = {}) {
  const empty = { rows: [], partial: false, hasMore: false, missing: false };
  const want = Number.isInteger(lines) && lines > 0 ? lines + 1 : 9;
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === "ENOENT") return { ...empty, missing: true };
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return empty;
    /** @type {Buffer[]} */
    const chunks = [];
    let position = size;
    let newlines = 0;
    let read = 0;
    while (position > 0 && newlines < want && read < maxBytes) {
      const take = Math.min(chunkBytes, position, maxBytes - read);
      if (take <= 0) break;
      const buffer = Buffer.alloc(take);
      const { bytesRead } = await handle.read(buffer, 0, take, position - take);
      if (bytesRead <= 0) break;
      const slice = bytesRead === take ? buffer : buffer.subarray(0, bytesRead);
      position -= bytesRead;
      read += bytesRead;
      for (const byte of slice) if (byte === 0x0a) newlines += 1;
      chunks.unshift(slice);
    }
    const reachedStart = position === 0;
    let text = Buffer.concat(chunks).toString("utf8");
    if (!reachedStart) {
      // 窗口的起点落在某一行的中间：丢掉这半截（它前面还有更早的行，`hasMore` 会说明）。
      const firstNewline = text.indexOf("\n");
      text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }
    const segments = text.split("\n");
    const endsWithNewline = segments.length > 0 && segments[segments.length - 1] === "";
    if (endsWithNewline) segments.pop();
    /** @type {any[]} */
    const rows = [];
    let partial = false;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (segment.trim() === "") continue;
      const isTail = index === segments.length - 1 && !endsWithNewline;
      try {
        rows.push(JSON.parse(segment.endsWith("\r") ? segment.slice(0, -1) : segment));
      } catch {
        // 尾行解析不了 ⇒ 写盘进行中（partial）；窗口内的其它坏行 ⇒ 跳过，不牵连后面的好行。
        if (isTail) partial = true;
      }
    }
    return { rows, partial, hasMore: !reachedStart, missing: false };
  } finally {
    await handle.close();
  }
}

async function repairTrailingFragment(path, handle) {
  const { size } = await handle.stat();
  if (size === 0) return;

  const tail = Buffer.alloc(1);
  const { bytesRead } = await handle.read(tail, 0, 1, size - 1);
  if (bytesRead === 0 || tail[0] === 0x0a) return;

  const contents = await handle.readFile();
  const lastNewline = contents.lastIndexOf(0x0a);
  const trailing = contents.subarray(lastNewline + 1);
  if (trailing.length === 0) return;

  // 完整 JSON 对象但缺末尾换行（syscall 截断在 LF 前）→ 补 \n，不隔离不丢弃
  try {
    const parsed = JSON.parse(trailing.toString("utf8"));
    if (isRecordShaped(parsed)) {   // issue #1231：与读侧 `loadRecords` 共用同一条「是不是对象行」的判据
      await handle.write("\n", size, "utf8");
      return;
    }
  } catch {
    // fall through: 半行残段或非法尾部
  }
  // 半行残段 / 非对象 JSON（null/数组/标量——resume 时会崩 record.messages）→ 隔离存档再截断
  await writeFile(
    `${path}.corrupt.${Date.now()}.${randomUUID()}`,
    trailing,
  );
  await handle.truncate(lastNewline + 1);
}

/**
 * 修文件尾（**会改盘**）：完整 JSON 缺 LF ⇒ 补 `\n`；半行残段 / 非对象尾行 ⇒ 隔离 `.corrupt.*` + 截断。
 *
 * issue #1231：**只给持锁的写路径用**（`appendRecord` 里已直接拿句柄跑 `repairTrailingFragment`；
 * 这里这个开文件的版本只还留给 `appendFold`（追加前），它在 `withAppendLock` 里。它**不是**读路径的
 * 准备动作：读一个正在被别的进程追加的账本时跑它，会把对方已经写完的那一行截掉（锁只包本实例的写方，
 * 管不住并发读者）。
 */
async function repairTranscriptTail(path) {
  let handle;
  try {
    handle = await open(path, "r+");
    await repairTrailingFragment(path, handle);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * issue #160：appendRecord 的幂等判据取 key set——优先命中进程内缓存（新鲜度以
 * 修复尾部后的 (size, mtimeMs) 戳一致为准），不一致时流式重建（readRecords，保持
 * fail-closed：中间损坏行照旧抛错）。仅当扫描前后戳一致才把重建结果落缓存；
 * 0 字节文件无记录，直接视为可信空集。
 *
 * issue #326 事实①后这份缓存**仍然只存 key**（不存 payload 摘要）：缓存的职责只是
 * 「这条 key 在不在」，而判 payload 要的是正文——正文在命中路径上现取（见
 * `findRecordByKey`）。这样热路径一个字节不多花，也不会把陈旧的摘要当成事实。
 *
 * issue #1251：键的派生**不再由本文件实现**——`keyOf` 是核心递进来的（`src/store/transcript-core.js`
 * 转 `transcript-dedup.js#recordKey`），介质只负责把它扫出来的 key 收进缓存。缓存按**文件**分键：
 * 恢复行通道用另一张表（见 `recoveryDedupCaches` 的调用点），两份文件的 key 集互不相干。
 *
 * @param {string} path
 * @param {{size:number|null, mtimeMs:number|null}} stamp 修复尾部后的当前戳
 * @param {Map<string, {keys:Set<string>, size:number|null, mtimeMs:number|null}>} dedupCaches
 * @param {(stored:any) => string} keyOf
 * @returns {Promise<{keys:Set<any>, size:number|null, mtimeMs:number|null, transient?:boolean}>}
 */
async function dedupKeysFor(path, stamp, dedupCaches, keyOf) {
  const cached = dedupCaches.get(path);
  if (cached && stampsMatch(cached, stamp)) return cached;

  // 空文件无记录可扫——免读全文，直接构造可信空集并落缓存
  if (stamp.size === 0) {
    const entry = { keys: new Set(), size: 0, mtimeMs: stamp.mtimeMs, transient: false };
    dedupCaches.set(path, entry);
    return entry;
  }

  const keys = new Set();
  try {
    // fail-closed：中间损坏行抛错（与旧全量 parse 语义一致），失败不落缓存
    for await (const existing of readRecords(path)) {
      if (isRecordShaped(existing)) keys.add(keyOf(existing));
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Transcript contains a malformed line: ${path}`, { cause: error });
    }
    throw error;
  }
  const afterScan = await statStamp(path);
  if (!stampsMatch(stamp, afterScan)) {
    // 扫描期间被外部改动——本次判定仍用刚扫出的集合（与旧 readFile 同等的瞬时快照），
    // 但不落缓存，避免把不新鲜的 key set 当成有效缓存
    return { keys, size: null, mtimeMs: null, transient: true };
  }
  const entry = { keys, size: afterScan.size, mtimeMs: afterScan.mtimeMs, transient: false };
  dedupCaches.set(path, entry);
  return entry;
}

/**
 * 命中同 key 时取回既有记录正文（issue #326 事实①）：幂等缓存只记 key，判「同 payload 还是
 * 异 payload」需要既有正文，所以**只在命中路径**上多跑一次流式扫（miss 路径照常 O(1)，
 * #160 的优化不打折）。拿到的就是盘上那份——比对永远拿真实持久化结果做，不拿缓存副本，
 * 这样缓存顶多把「有没有命中」判错，不会把 payload 内容判错。
 *
 * fail-closed 与 dedupKeysFor 同口径：中间损坏行照旧抛 malformed line。
 *
 * @param {string} path
 * @param {(stored:any) => string} keyOf
 * @param {string} key
 * @returns {Promise<any|undefined>} 没找到（缓存陈旧 / 外部改写过）时 undefined
 */
async function findRecordByKey(path, keyOf, key) {
  try {
    for await (const existing of readRecords(path)) {
      if (isRecordShaped(existing) && keyOf(existing) === key) return existing;
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Transcript contains a malformed line: ${path}`, { cause: error });
    }
    throw error;
  }
  return undefined;
}

/**
 * 介质原语 `appendRow` 的文件实现：**持锁**（调用方包的 `withAppendLock`）地「修尾 → 判 key →
 * 取既存正文 → 交回判定 → 落行」。
 *
 * 三个返回事实必须同一次给齐（核心的 `appendGuarded` 靠它们决定「幂等跳过 / 冲突抛 / 真落了行」）：
 * `appended` = 这次有没有落新行；`existing` = 没落行时盘上那一行的正文（`undefined` = 缓存说命中
 * 但扫不到了，按幂等跳过，与 issue #160 起的旧口径一致）。冲突**判定**（指纹比对）是核心的
 * `conflicts` 回调，本函数只负责把既存正文递给它——两侧从此不可能各判一套。
 *
 * @param {string} path
 * @param {any} record
 * @param {string} key
 * @param {(stored:any) => string} keyOf
 * @param {(stored:any) => boolean} conflicts
 * @param {Map<string, {keys:Set<string>, size:number|null, mtimeMs:number|null}>} dedupCaches
 * @param {((rows:any[]) => {appended:boolean, existing?:any, conflictKey?:string} | null) | undefined} [precheck] issue #1270 二级判据（`extId` 唯一），锁内拿既存行跑
 * @param {(() => any) | undefined} [allocateSeq] issue #1279 P1：`append_seq` 分配回调——持锁内、落行前调一次，回调把号 stamp 进 `record`（与落盘同临界区）
 * @returns {Promise<{appended:boolean, existing?:any, conflictKey?:string, seqStamp?:any}>}
 */
async function appendRecord(path, record, key, keyOf, conflicts, dedupCaches, precheck, allocateSeq) {
  const handle = await open(path, "a+");
  try {
    await repairTrailingFragment(path, handle);
    // issue #1270 评审 P2：二级判据（messages 的 `extId` 唯一）——在持锁内扫既存行跑 `precheck`。
    // 与下面的 key 流程同一次锁内完成 ⇒ 并发同 `extId` 不会各扫各的再各落一条（修前：核心在锁外
    // `scanRows`、锁内才追写，两次 await 之间会插进另一写者）。命中就交回核心（`{appended:false}` 幂等 /
    // `{appended:false,existing,conflictKey}` 冲突），不动 key 缓存（没落行）。无 `precheck`（轮/事件/恢复行）零改动。
    if (typeof precheck === "function") {
      const rows = [];
      try {
        for await (const existing of readRecords(path)) {
          if (isRecordShaped(existing)) rows.push(existing);
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new Error(`Transcript contains a malformed line: ${path}`, { cause: error });
        }
        throw error;
      }
      const out = precheck(rows);
      if (out !== null && out !== undefined) return out;
    }
    // 幂等判定（防无 LF 尾部绕过幂等检查——审计发现）：issue #160 起优先用进程内
    // dedup key 缓存（修复尾部后 stat 戳一致即命中，O(1)，不再全文读）；不一致时
    // 流式重建（见 dedupKeysFor）
    const stamp = await statStamp(path);
    const entry = await dedupKeysFor(path, stamp, dedupCaches, keyOf);
    if (entry.keys.has(key)) {
      // issue #326 事实①：命中同 key 不再直接丢弃来写的 payload。同 payload → 幂等 no-op
      // （历史行为）；异 payload → 把既存正文交回核心，由它抛 TranscriptDedupConflictError
      // ——既不覆盖也不静默丢弃。
      const existing = await findRecordByKey(path, keyOf, key);
      if (existing !== undefined && conflicts(existing)) return { appended: false, existing };
      return { appended: false };
    }
    // issue #1279 P1：落行前在持锁内调一次 `allocateSeq`，把 `append_seq` stamp 进 `record`——
    // 分配（读 max + 1）与序列化落盘同处这把 `withAppendLock` ⇒ 并发写者不再读到同一个 max。
    if (allocateSeq !== undefined) await allocateSeq();
    await handle.write(`${JSON.stringify(record)}\n`, null, "utf8");
    // 写后：新 key 入 set、刷新戳（仅当缓存条目可信；transient 条目不落缓存）
    if (!entry.transient) {
      if (record !== null && record !== undefined) entry.keys.add(key);
      const afterWrite = await statStamp(path);
      entry.size = afterWrite.size;
      entry.mtimeMs = afterWrite.mtimeMs;
    }
    return { appended: true };
  } finally {
    await handle.close();
  }
}

/**
 * Create a JSONL-backed transcript store.
 *
 * 并发模型：**单写者**（每 runId 单进程写入——宿主单实例/CLI 单跑）。appendRound 的
 * 进程内锁防同实例交错；跨进程写同一 transcript 是设计外场景（需宿主自行加文件锁）。
 * 崩溃恢复：appendRound 前 repairTrailingFragment 修复尾部（半行残段隔离 .corrupt.*，
 * 完整 JSON 缺换行则补 \n）；run snapshot 支持 at-least-once 恢复（副作用工具需宿主幂等）。
 * snapshot 是 latest-only 覆盖写（每轮覆盖、只用于中断恢复现场），不是多版本 checkpoint。
 *
 * issue #1231：**读路径（load / loadRawRows）不改盘**——修尾只发生在持锁的写路径里，于是
 * `.corrupt.*` 隔离由**下一次写**产生（而不是「谁先读谁就修了尾」）；读侧对尾部残段与非对象行
 * （null / 数组 / 标量）一律**跳过**。这让「另一个进程正在追加时读」不再能截掉已落盘的行。
 *
 * issue #1251：幂等/冲突、折叠、恢复行与折叠通道的 seq、run-state 合并全部住在
 * `./transcript-core.js`；本文件只留上面那些介质事实。
 *
 * @param {{dir:string}} options
 * @returns {{
 *   appendRound: (runId:string, record:RoundRecord) => Promise<void>,
 *   load: (runId:string) => Promise<RoundRecord[]>,
 *   loadRawRows: (runId:string) => Promise<RoundRecord[]>,
 *   appendRecoveryRow: (runId:string, record:object) => Promise<boolean>,
 *   listRecoveryRows: (runId:string) => Promise<object[]>,
 *   clearRecoveryRows: (runId:string) => Promise<boolean>,
 *   appendFold: (runId:string, fold:object) => Promise<object>,
 *   loadFolds: (runId:string) => Promise<object[]>,
 *   appendEvent: (runId:string, event:object) => Promise<boolean>,
 *   loadEvents: (runId:string) => Promise<object[]>,
 *   appendMessage: (runId:string, message:object) => Promise<boolean>,
 *   loadMessages: (runId:string) => Promise<object[]>
 * }}
 */
export function createFileTranscriptStore({ dir }) {
  const appendLocks = new Map();
  // issue #160：进程内 dedup key 缓存（`path → { keys, size, mtimeMs }`）。
  // keys 恒等于文件里全部记录的 key（与全量 parse 结果相同）→ 幂等语义逐字不变；
  // 新鲜度由 (size, mtimeMs) 戳校验，外部改动/跨实例写会因戳不一致触发流式重建。
  const dedupCaches = new Map();
  // issue #769：恢复行通道的 dedup 缓存（与轮记录那份**分开**：两份文件各自的 key 集不得互相污染，
  // 否则一个 `…:recovery:…` 键会被当成轮记录的 key 参与幂等判定）。
  // issue #1255：事件通道同款另开一份（`eventKey` 与轮记录的键共用一份缓存会互相污染）。
  const recoveryDedupCaches = new Map();
  const eventDedupCaches = new Map();
  // issue #1270（store v2 3-a-1）：messages 通道同款另开一份（`round:seq` 键与事件/轮记录的键共用
  // 一份缓存会互相污染）。
  const messageDedupCaches = new Map();
  const cachesFor = (/** @type {string} */ channel) => (
    channel === "recovery" ? recoveryDedupCaches
      : channel === "event" ? eventDedupCaches
        : channel === "message" ? messageDedupCaches
          : dedupCaches
  );

  const withAppendLock = async (runId, operation) => {
    const key = safeRunId(runId);
    const previous = appendLocks.get(key) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    appendLocks.set(key, current);
    try {
      return await current;
    } finally {
      if (appendLocks.get(key) === current) appendLocks.delete(key);
    }
  };

  /** 只读地扫一份通道的全部对象行（读不改盘，issue #1231）。@returns {Promise<any[]>} */
  const scanChannel = async (/** @type {string} */ channel, /** @type {string} */ runId) => {
    /** @type {any[]} */
    const rows = [];
    for await (const row of readRecords(channelPath(channel, dir, runId))) {
      if (isRecordShaped(row)) rows.push(row);
    }
    return rows;
  };

  /**
   * 轮记录账本的只读全量（`load()` / `loadRawRows()` 的输入，issue #1231：不改盘）。
   * 顺手填充 dedup 缓存（issue #160）：本次扫描本来就要全量读，把 key 收进集合，扫描前后各 stat
   * 一次，仅当戳一致才落缓存（防止「扫到一半被外部改动」的集合被当成新鲜）。
   */
  const loadRecords = async (/** @type {string} */ runId, /** @type {(stored:any)=>string} */ keyOf) => {
    const path = transcriptPath(dir, runId);
    const stampBefore = await statStamp(path);
    /** @type {any[]} */
    const records = [];
    /** @type {Set<string>} */
    const keys = new Set();
    for await (const record of readRecords(path)) {
      // issue #1231：非对象行（`null` / 数组 / 标量）不是记录 —— 跳过，既不进返回值也不进 key 集
      // （修前它们已被修尾隔离，永远走不到这里；旧 `record !== null` 守卫是那段历史的痕迹）。
      if (!isRecordShaped(record)) continue;
      records.push(record);
      keys.add(keyOf(record));
    }
    const stampAfter = await statStamp(path);
    if (stampsMatch(stampBefore, stampAfter)) {
      dedupCaches.set(path, {
        keys, size: stampAfter.size, mtimeMs: stampAfter.mtimeMs, transient: false,
      });
    }
    return records;
  };

  /** @type {import("./transcript-core.js").TranscriptMedium} */
  const medium = {
    // 值快照 = JSON 往返（与落盘同值域，判据一的对齐口径）。
    copy: (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value))),

    async appendRow(channel, runId, record, probe) {
      return await withAppendLock(runId, async () => {
        await mkdir(dir, { recursive: true });
        // dedup 在 appendRecord 内修复尾部后判断（防无 LF 尾部绕过幂等）；issue #160：
        // 判定优先走进程内 key set 缓存（(size, mtimeMs) 校验），未命中才流式重建
        const result = await appendRecord(
          channelPath(channel, dir, runId), record, probe.key, probe.keyOf, probe.conflicts,
          cachesFor(channel), probe.precheck, probe.allocateSeq,
        );
        // issue #1279 P2：真落了带号行 → 在**仍持锁**时算出三表写后组合戳交回核心（权威的缓存戳）。
        if (result.appended === true && probe.allocateSeq !== undefined) {
          result.seqStamp = appendSeqStampOf3(dir, runId);
        }
        return result;
      });
    },

    // issue #1279 P2：三表组合新鲜度戳（同步 statSync）——供核心 `append_seq` 缓存判新鲜。
    appendSeqStamp: (/** @type {string} */ runId) => appendSeqStampOf3(dir, runId),

    async scanRows(channel, runId, keyOf) {
      // 轮记录通道顺手把 dedup 缓存喂热（本来就要全量读）；两份侧车只扫不缓存。
      return channel === "round"
        ? await loadRecords(runId, keyOf)
        : await scanChannel(channel, runId);
    },

    async appendRaw(channel, runId, record) {
      const handle = await open(channelPath(channel, dir, runId), "a+");
      try {
        await handle.write(`${JSON.stringify(record)}\n`, null, "utf8");
      } finally {
        await handle.close();
      }
    },

    async repairTail(channel, runId) {
      // ①（崩溃安全）：追加**前**先修复文件尾部。不先修的话，一次崩溃留下的尾部残行会被本次
      // append 粘成「中间行的残骸」，`readRecords` 只会在 EOF 跳残行、粘在新行前面的残行从此再也
      // 读不出 ⇒ 整份文件解析坏掉。（轮记录/恢复行走 `appendRow`，那里已直接拿句柄修尾。）
      await repairTranscriptTail(channelPath(channel, dir, runId));
    },

    async inWriteLock(runId, operation) {
      return await withAppendLock(runId, async () => {
        await mkdir(dir, { recursive: true });
        return await operation();
      });
    },

    /**
     * issue #769 R3：清掉一份通道的落点。只 `clearRecoveryRows` 用得到（删 `<runId>.recovery.jsonl`）：
     * 与追写共用 `withAppendLock`（「清」与「追加」不得交叉，交叉会把新行连文件一起删）；文件不在场
     * ⇒ `false` **不抛**；真删了 ⇒ `true`。文件已不在，旧键集不能再参与幂等判定 ⇒ 缓存一并作废。
     * issue #827 第 3 刀的「删两个文件 + 抖两份缓存」已由 issue #1250 收回到一份。
     */
    async clearChannel(channel, runId) {
      return await withAppendLock(runId, async () => {
        let removed = false;
        try {
          await rm(channelPath(channel, dir, runId));
          removed = true;
        } catch (error) {
          // strict 下 `catch` 的 `error` 是 `{}`，直读 `.code` 就 TS2339（issue #417 棘轮）：就地断言收窄。
          // 写法沿用同文件 `readTranscriptTailLines` 的先例；**行为一字不变**，仍「非 ENOENT 就重新抛」。
          if (/** @type {{ code?: string }} */ (error)?.code !== "ENOENT") throw error;
        }
        cachesFor(channel).delete(channelPath(channel, dir, runId));
        return removed;
      });
    },

  };

  return createTranscriptStore(medium);
}
