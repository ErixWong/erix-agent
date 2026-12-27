import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { boundRunState } from "../run-state.js";
import { foldMessageRows } from "./message-rows.js";
import {
  assertSafeRound, dedupConflictError, payloadFingerprint, recordKey,
} from "./transcript-dedup.js";
import { createFoldChannelBookkeeping, foldRecordsFromRoundRecords, mergeFoldRecords, nextFoldSeq, sortFoldsBySeq } from "./folds.js";

const HASHED_RUN_ID_PREFIX = "run-h-";

/**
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
const RESERVED_RUN_ID_SIDECAR_SUFFIXES = [".recovery", ".partial", ".folds"];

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
    // 本版起改走哈希名 ⇒ **存量账本路径会变**。这里**不做**读侧旧路径回退：旧路径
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
 * ADR-022 §1.3（工单本刀）：**折叠通道**的落盘路径 `<dir>/<safeRunId(runId).folds.jsonl`。
 *
 * 与 recovery 侧车同款写法：一表一文件、只追加、走自己的读口 `loadFolds()`——**轮记录通道的
 * 每一个读口零改动**（ADR 对恢复行同款的理由）。命名口径仍由 `safeRunId` 唯一实现。
 * @param {string} dir @param {string} runId @returns {string}
 */
export function foldsPath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.folds.jsonl`);
}

// 去重缓存按**文件**分键（`dedupKeysFor` 的 `cacheKeySuffix`）：恢复行通道用 `recoveryDedupCaches`
// 这张独立的表，与轮记录账本的 `dedupCaches` 互不相干。issue #827 第 3 刀曾在这张表里再加一层
// 文件后缀（事件 / 槽各一份），那一刀随 issue #1250 退役 ⇒ 只剩默认的空后缀。

/**
 * 播种读不动轮记录（PR #971 终验）：`appendFold` 宁可失败也不许发出**可能已被占用**的 `seq`。
 * 调用方（orchestrator）按**可检测的降级**处理：折叠事实仍写轮记录，通道这次不落，并留痕。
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

function statePath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.state.json`);
}

function statusPath(dir, runId) {
  return join(dir, `${safeRunId(runId)}.status.json`);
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
 * 一条管「这行像不像记录」，一条管「这行能不能入账」。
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
 *     （`isRecordShaped`）。这里不偷偷过滤：`dedupKeysFor` / `findRecordByKey` / `listRecoveryRows`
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
 * 这里这个开文件的版本只还留给 `appendFold`（追加前），它在 `withAppendLock` 里。它**不是**读路径的准备动作：读一个正在被别的进程追加的账本时
 * 跑它，会把对方已经写完的那一行截掉（锁只包本实例的写方，管不住并发读者）。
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
 * @param {string} path
 * @param {string} runId
 * @param {{size:number|null, mtimeMs:number|null}} stamp 修复尾部后的当前戳
 * @param {Map<string, {keys:Set<string>, size:number|null, mtimeMs:number|null}>} dedupCaches
 * @param {string} [cacheKeySuffix] 同一 runId 下区分**哪一份文件**（默认空 = 轮记录账本）
 */
async function dedupKeysFor(path, runId, stamp, dedupCaches, cacheKeySuffix = "") {
  const cacheKey = `${safeRunId(runId)}${cacheKeySuffix}`;
  const cached = dedupCaches.get(cacheKey);
  if (cached && stampsMatch(cached, stamp)) return cached;

  // 空文件无记录可扫——免读全文，直接构造可信空集并落缓存
  if (stamp.size === 0) {
    const entry = { keys: new Set(), size: 0, mtimeMs: stamp.mtimeMs, transient: false };
    dedupCaches.set(cacheKey, entry);
    return entry;
  }

  const keys = new Set();
  try {
    // fail-closed：中间损坏行抛错（与旧全量 parse 语义一致），失败不落缓存
    for await (const existing of readRecords(path)) {
      if (isRecordShaped(existing)) keys.add(recordKey(runId, existing));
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
  dedupCaches.set(cacheKey, entry);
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
 * @param {string} runId
 * @param {string} key
 * @returns {Promise<any|undefined>} 没找到（缓存陈旧 / 外部改写过）时 undefined
 */
async function findRecordByKey(path, runId, key) {
  try {
    for await (const existing of readRecords(path)) {
      if (isRecordShaped(existing) && recordKey(runId, existing) === key) return existing;
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Transcript contains a malformed line: ${path}`, { cause: error });
    }
    throw error;
  }
  return undefined;
}

async function appendRecord(path, runId, record, dedupCaches, cacheKeySuffix = "") {
  const handle = await open(path, "a+");
  try {
    await repairTrailingFragment(path, handle);
    // 幂等判定（防无 LF 尾部绕过幂等检查——审计发现）：issue #160 起优先用进程内
    // dedup key 缓存（修复尾部后 stat 戳一致即命中，O(1)，不再全文读）；不一致时
    // 流式重建（见 dedupKeysFor）
    const stamp = await statStamp(path);
    const entry = await dedupKeysFor(path, runId, stamp, dedupCaches, cacheKeySuffix);
    const key = recordKey(runId, record);
    if (entry.keys.has(key)) {
      // issue #326 事实①：命中同 key 不再直接丢弃来写的 payload。同 payload → 幂等 no-op
      // （历史行为）；异 payload → 抛 TranscriptDedupConflictError，既不覆盖也不静默丢弃。
      // 判据与 memory store 共用 src/store/transcript-dedup.js，两侧同一份实现。
      const existing = await findRecordByKey(path, runId, key);
      if (existing !== undefined) {
        const existingFingerprint = payloadFingerprint(existing);
        const incomingFingerprint = payloadFingerprint(record);
        if (existingFingerprint !== incomingFingerprint) {
          throw dedupConflictError({
            runId,
            key,
            existing,
            incoming: record,
            existingFingerprint,
            incomingFingerprint,
          });
        }
      }
      return false;
    }
    await handle.write(`${JSON.stringify(record)}\n`, null, "utf8");
    // 写后：新 key 入 set、刷新戳（仅当缓存条目可信；transient 条目不落缓存）
    if (!entry.transient) {
      if (record !== null && record !== undefined) entry.keys.add(key);
      const afterWrite = await statStamp(path);
      entry.size = afterWrite.size;
      entry.mtimeMs = afterWrite.mtimeMs;
    }
    return true;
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
 * @param {{dir:string}} options
 * @returns {{
 *   appendRound: (runId:string, record:RoundRecord) => Promise<void>,
 *   load: (runId:string) => Promise<RoundRecord[]>,
 *   markRunState: (runId:string, state:string) => Promise<void>,
 *   saveRunState: (runId:string, snapshot:object) => Promise<void>,
 *   loadRunState: (runId:string) => Promise<object|undefined>,
 *   loadRunStateStatus: (runId:string) => Promise<string|undefined>,
 *   loadRawRows: (runId:string) => Promise<RoundRecord[]>,
 *   appendRecoveryRow: (runId:string, record:object) => Promise<boolean>,
 *   listRecoveryRows: (runId:string) => Promise<object[]>,
 *   clearRecoveryRows: (runId:string) => Promise<boolean>,
 *   appendFold: (runId:string, fold:object) => Promise<object>,
 *   loadFolds: (runId:string) => Promise<object[]>
 * }}
 */
export function createFileTranscriptStore({ dir }) {
  const appendLocks = new Map();
  // issue #160：进程内 dedup key 缓存（safeRunId → { keys, size, mtimeMs }）。
  // keys 恒等于文件里全部记录的 key（与全量 parse 结果相同）→ 幂等语义逐字不变；
  // 新鲜度由 (size, mtimeMs) 戳校验，外部改动/跨实例写会因戳不一致触发流式重建。
  const dedupCaches = new Map();
  // issue #769：恢复行通道的 dedup 缓存（与轮记录那份**分开**：两份文件各自的 key 集不得互相污染，
  // 否则一个 `…:recovery:…` 键会被当成轮记录的 key 参与幂等判定）。
  const recoveryDedupCaches = new Map();
  // ADR-022 §1.3：折叠通道的 `seq` 分配器簿记（每个 runId 一份）。`seq` 分配与内存 store 共用
  // `./folds.js` 的同一份实现⇒ 同一操作序列两侧的 `loadFolds()` 序列化逐字节相同。
  const foldChannels = /** @type {Map<string, ReturnType<typeof createFoldChannelBookkeeping>>} */ (new Map());
  const loadRecords = async (runId) => {
    const path = transcriptPath(dir, runId);
    // issue #1231：**读路径不改盘**。原先这里先跑 `repairTranscriptTail(path)`（`open(path, "r+")`
    // + 把半行残段隔离成 `.corrupt.*` 再 `truncate`），而 `withAppendLock` 只包写方 ⇒ 另一个进程
    // 正在追加时读一次，就能把**已经返回写成功**的那一行截掉（实测 4 MB 行 29/200 丢）。
    // 修尾只留在持锁的写路径（`appendRecord` 里 `repairTrailingFragment`，本来就有），`.corrupt.*`
    // 因此改为**下一次写**时产生。
    // 代价：读侧不再靠隔离挡住非对象尾行 ⇒ 由 `isRecordShaped` 丢掉（不返回垃圾，也不抛）。
    // 顺手填充 dedup 缓存（issue #160）：本次扫描本来就要全量读，把 key 收进集合，
    // 扫描前后各 stat 一次，仅当戳一致才落缓存（防止"扫到一半被外部改动"的集合被当成新鲜）
    const stampBefore = await statStamp(path);
    const records = [];
    const keys = new Set();
    for await (const record of readRecords(path)) {
      // issue #1231：非对象行（`null` / 数组 / 标量）不是记录 —— 跳过，既不进返回值也不进 key 集
      // （修前它们已被修尾隔离，永远走不到这里；旧 `record !== null` 守卫是那段历史的痕迹）。
      if (!isRecordShaped(record)) continue;
      records.push(record);
      keys.add(recordKey(runId, record));
    }
    const stampAfter = await statStamp(path);
    if (stampsMatch(stampBefore, stampAfter)) {
      dedupCaches.set(safeRunId(runId), {
        keys, size: stampAfter.size, mtimeMs: stampAfter.mtimeMs, transient: false,
      });
    }
    return records;
  };
  const readStateSnapshot = async (runId) => {
    try {
      return JSON.parse(await readFile(statePath(dir, runId), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return undefined;
      if (error instanceof SyntaxError) {
        return {
          runId,
          stateStatus: "state_unavailable",
          stateError: "corrupt",
        };
      }
      throw error;
    }
  };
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

  return {
    async appendRound(runId, record) {
      // issue #811：轮号不可用的行**进不来**（`TypeError` ⇒ 宿主映射 4xx）。守卫在拿锁与建目录
      // 之前：一次被拒的写不留目录、不留文件、不进锁队列。读侧照旧宽容。
      assertSafeRound("appendRound", { runId, record });
      await withAppendLock(runId, async () => {
        await mkdir(dir, { recursive: true });
        // dedup 在 appendRecord 内修复尾部后判断（防无 LF 尾部绕过幂等）；issue #160：
        // 判定优先走进程内 key set 缓存（(size, mtimeMs) 校验），未命中才流式重建
        await appendRecord(transcriptPath(dir, runId), runId, record, dedupCaches);
      });
    },

    /**
     * issue #769（可选能力）：追加一条**恢复行**（`kind: "recovery"`）到恢复行通道。
     * 幂等与轮记录通道同口径（共用 `src/store/transcript-dedup.js`）：同事件键 + 同 payload ⇒
     * 跳过并返回 `false`；同键异 payload ⇒ 抛 `TranscriptDedupConflictError`（既不覆盖也不静默丢）。
     * issue #827 的第 1/2/3 刀（半截正文槽：同轮覆盖 + 跳轮剪枝 + 两份文件分流）已由 issue #1250
     * 整条删除 ⇒ 这里只剩一种语义：**只追加、永不替换、一行不丢**。
     * @param {string} runId @param {object} record 恢复行（形状见 `src/store/recovery-rows.js`）
     * @returns {Promise<boolean>} 真正落了一行才是 `true`
     */
    async appendRecoveryRow(runId, record) {
      // issue #811：与 `appendRound` 同一份写侧判据（恢复行的事件键同样含轮号）。
      assertSafeRound("appendRecoveryRow", { runId, record });
      return await withAppendLock(runId, async () => {
        await mkdir(dir, { recursive: true });
        return await appendRecord(recoveryRowsPath(dir, runId), runId, record, recoveryDedupCaches);
      });
    },

    /**
     * issue #769（可选能力）：读回恢复行通道的全部行（落盘顺序）。文件不在场 ⇒ `[]`。
     * 旧数据兼容：升级前混写的行（含 issue #1250 删掉的那种半截正文行）从这里**原样**返回，
     * 读侧按 `recoveryEvent` 筛 ⇒ 不认识的就不认（不抛）。顺序是宿主会看的东西，别改。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async listRecoveryRows(runId) {
      /** @type {object[]} */
      const rows = [];
      for await (const row of readRecords(recoveryRowsPath(dir, runId))) if (isRecordShaped(row)) rows.push(row);
      return rows;
    },

    /**
     * ADR-022 §1.3（可选能力）：把一次折叠追加进**折叠通道** `<runId>.folds.jsonl`（一折一行），
     * 形状与 `buildFoldedFacts` 逐键对齐，再由本 store 赋 `seq`。
     *
     * 幂等（ADR §1.3 末段）：**盘上是真相源**——先读回已存行，同 `foldId` 已入账 ⇒ 直接返回
     * 那一条（同一个 `seq`），**不新增行**；新折叠的 `seq` 由 `./folds.js` 的分配器接在已见
     * 最大值之后（严格递增、不断档）。分配器首次为该 run 使用时从盘上已存行 seed ⇒
     * 重新打开目录后重投同 `foldId` 仍拿回同一个号。
     * @param {string} runId @param {object} fold 折叠记录（不含 `seq`）
     * @returns {Promise<object>} 落账那一条（带 `seq`）
     */
    async appendFold(runId, fold) {
      return await withAppendLock(runId, async () => {
        await mkdir(dir, { recursive: true });
        const path = foldsPath(dir, runId);
        // ①（崩溃安全）：与 recovery 侧车 `appendRecord` / `appendRound` 同法——追加**前**先修复
        // 文件尾部（完整 JSON 缺 LF ⇒ 补 `\n`；半行残段 ⇒ 隔离 `.corrupt.*` + 截断）。不先修的话，
        // 一次崩溃留下的尾部残行会被本次 append 粘成「中间行的残骸」，`readRecords` 只会在 EOF
        // 跳残行、粘在新行前面的残行从此再也读不出 ⇒ 整份 `.folds.jsonl` 解析坏掉。
        await repairTranscriptTail(path);
        /** @type {object[]} */
        const rows = [];
        for await (const row of readRecords(path)) if (isRecordShaped(row)) rows.push(row);
        // ②（合并播种）：分配器必须从「通道 ∪ 轮记录 `foldedFacts`」播种——与 resume 的合并读
        // 同一份数据、同一口径（`mergeFoldRecords`）。兼容期同一批折叠**也**在轮记录里；只播
        // 通道 ⇒ 拿不到通道（旧 transcript）或通道不完整时，新折叠会从头编号、与轮记录里已存在的
        // `seq` 撞车。读轮记录只为播种 ⇒ 失败时退化为「只播通道」（与修复前同口径，不会更差）。
        /** @type {object[]} */
        const roundFacts = [];
        try {
          /** @type {object[]} */
          const roundRecords = [];
          for await (const rec of readRecords(transcriptPath(dir, runId))) if (isRecordShaped(rec)) roundRecords.push(rec);
          roundFacts.push(...foldRecordsFromRoundRecords(roundRecords));
        } catch (error) {
          // **fail-closed**（PR #971 终验）：轮记录读不动（如中途损坏）时**不许**退回「只播通道」。
          // 兼容期同一批折叠也在轮记录里；只播通道会发出一个**可能已被占用**的 `seq`，
          // 于是「同一折叠拿回同一个号」这条幂等判据在崩溃/损坏的账本上静默失效。
          // 折叠事实宁可这次不落通道（由调用方按降级处理并留痕），也不许写出一个错的号。
          throw new FoldSeedUnavailableError(runId, error);
        }
        const merged = mergeFoldRecords({ channelRows: rows, roundFacts });
        /** @type {ReturnType<typeof createFoldChannelBookkeeping>} */
        let channel = foldChannels.get(runId);
        if (channel === undefined) {
          channel = createFoldChannelBookkeeping();
          foldChannels.set(runId, channel);
        }
        // 首次为该 run 使用 ⇒ 从合并集灌回分配器（seed 幂等，只真正 seed 一次）。
        channel.seedFromRows(merged);
        const copy = structuredClone(fold);
        const foldId = /** @type {{ foldId?: unknown }} */ (copy ?? {}).foldId;
        // 幂等：同 foldId 已在**通道**入账 ⇒ 返回已存那条（同一 seq），不新增行。
        if (typeof foldId === "string" && foldId !== "") {
          const existing = rows.find((row) => (/** @type {{ foldId?: unknown }} */ (row).foldId) === foldId);
          if (existing !== undefined) return structuredClone(existing);
        }
        const record = { ...copy, seq: nextFoldSeq(channel.allocator, merged, copy) };
        const handle = await open(path, "a+");
        try {
          await handle.write(`${JSON.stringify(record)}\n`, null, "utf8");
        } finally {
          await handle.close();
        }
        return record;
      });
    },

    /**
     * ADR-022 §1.3（可选能力）：读回 `<runId>.folds.jsonl` 的全部折叠行，按 `seq` **升序**返回。
     * 文件不在场 ⇒ `[]`。排序口径与内存 store 共用 `./folds.js`⇒ 两侧对同一操作序列产出
     * 逐字节相同的序列化结果。
     * @param {string} runId @returns {Promise<object[]>}
     */
    async loadFolds(runId) {
      /** @type {object[]} */
      const rows = [];
      for await (const row of readRecords(foldsPath(dir, runId))) if (isRecordShaped(row)) rows.push(row);
      return sortFoldsBySeq(rows);
    },

    /**
     * issue #769 R3（C1，并为阻断 A 提供代际边界；可选能力）：清掉该 run 的**恢复行通道**
     * （删 `<runId>.recovery.jsonl`）。
     *
     * 为什么必需（不是“打扫”）：事件键只有 `runId + round + event + 判别子`（`src/store/recovery-rows.js`），
     * **没有** run 代际 ⇒ 「这个文件」就是代际边界。引擎在 `resume !== true` 的 fresh start 调一次
     * （`src/loop/orchestrator.js`），**且这一步只在持久化开着时才会走到**：`persistence` 不是 `"none"` 时 `persistenceRequired` 才为真，而 `persistClassified` 第一行 `if (!persistenceRequired) return false;` 就先短路 ⇒ 持久化关着时既不删文件也不发诊断。这一清之后，「同一 `runId` 上第二次非续跑」不会再把上一代的 `tool-executed`
     * 当成新 run 的执行事实。**只清恢复行**：轮记录账本 `<runId>.jsonl` 的历史行不动（那是宿主
     * 的账本，契约里写明了）。
     *
     * 与追写共用 `withAppendLock`：同一 `runId` 上「清」与「追加」不得交叉（交叉会把新行连文件一起删）。
     * 幂等：文件不在场（含从无恢复行）⇒ `false`，**不抛**；真删了文件 ⇒ `true`。
     * issue #827 第 3 刀的「删两个文件 + 抖两份缓存」已由 issue #1250 收回到一份：半截正文侧车
     * 不再被写，也不再被删（存量 `<base>.partial.jsonl` 归宿主处置，读侧本来就不认它）。
     *
     * @param {string} runId @returns {Promise<boolean>} 真的删掉了文件才是 `true`
     */
    async clearRecoveryRows(runId) {
      return await withAppendLock(runId, async () => {
        let removed = false;
        try {
          await rm(recoveryRowsPath(dir, runId));
          removed = true;
        } catch (error) {
          // strict 下 `catch` 的 `error` 是 `{}`，直读 `.code` 就 TS2339（issue #417 棘轮）：就地断言收窄。
          // 写法沿用同文件 `readTranscriptTailLines` 的先例；**行为一字不变**，仍「非 ENOENT 就重新抛」。
          if (/** @type {{ code?: string }} */ (error)?.code !== "ENOENT") throw error;
        }
        // 文件已不在，旧键集不能再参与幂等判定。
        recoveryDedupCaches.delete(safeRunId(runId));
        return removed;
      });
    },

    async load(runId) {
      // 工单 261021：读侧折叠——`kind: "message"` 行的正文按轮拼回轮行，宿主可见形状与
      // 「一条消息一落盘」改造前逐字一致；没有消息行的老账本由 foldMessageRows 原样透传。
      return foldMessageRows(await loadRecords(runId));
    },

    /**
     * issue #714：可选**原始行读口**（anchor probe）——`load()` 的**未折叠输入**。
     *
     * 为什么需要：`load()` 折叠后，已完成轮的消息行已被吸进轮载体，引擎的中段补桩找不到
     * `partOf` 锚点（首片行 key）。把「落盘行」单独交出来，锚点与 `seq` 地板就都能在**折叠之后**
     * 也算得出来。语义 = `load()` 读到的同一批行、同一顺序、同一内容，**不过** `foldMessageRows`；
     * 它不是新的写面、不改变 `load()` 的形状（不折叠的宿主 store 不必实现：缺它就退回修前口径）。
     * @param {string} runId
     * @returns {Promise<RoundRecord[]>}
     */
    async loadRawRows(runId) {
      return loadRecords(runId);
    },

    async markRunState(runId, state) {
      await mkdir(dir, { recursive: true });
      const target = statusPath(dir, runId);
      const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(
        temporary,
        `${JSON.stringify({ runId, status: state, ts: new Date().toISOString() })}\n`,
        "utf8",
      );
      await rename(temporary, target);
    },

    async saveRunState(runId, snapshot) {
      await mkdir(dir, { recursive: true });
      const target = statePath(dir, runId);
      const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
      let previous = {};
      // issue #1233（store 审计 D4）：旧 `state.json` 损坏（非合法 JSON）时**写侧与读侧同口径容忍**。
      // 修前只放过 `ENOENT`，`JSON.parse` 的 `SyntaxError` 直接抛 ⇒ 该 run 之后**每次** saveRunState
      // 都抛，续跑永远以 `persistence_failed` 收场，只能人工删文件。现在：`SyntaxError` ⇒ 把旧文件
      // 隔离成 `.corrupt.<ts>`（与 transcript 修尾同一个「隔离存档、不就地改」口径，见
      // `repairTrailingFragment`），按空对象合并继续写——行为从抛错收窄成成功；读侧口径不变
      // （`readStateSnapshot` 对损坏仍报 `state_unavailable`，续跑照旧报一次）。
      // **保守关门**：一次性配额（`guardExtension` #386 / `contextWindowRecovery` #930，两条跨
      // resume 不许重置的成本闸）在旧值读不出时按「已用过」落盘——宁可白扣一格额度，不给出
      // 「崩→坏档→续跑每轮重发一份配额」的无界成本。⚠ 只作用于损坏这一支：文件不在场
      // （ENOENT）的全新 run 不走这里，state.json 形状逐字不变。
      // 真 I/O 错误（EACCES / EISDIR …）照旧抛：那是盘的问题，不是数据的问题，不许吞。
      let previousCorrupt = false;
      /** @type {Buffer|null} 原文件的**字节**（不是解码后的字符串）—— 隔离档要逐字节存档。 */
      let raw = null;
      try {
        raw = await readFile(target);
        previous = JSON.parse(raw.toString("utf8"));
      } catch (error) {
        if (error?.code === "ENOENT") {
          // 文件不在场 ⇒ 按空对象合并（原语义）。
        } else if (error instanceof SyntaxError) {
          // 隔离是**复制**，不是改名（评审 P2：改名会开出「隔离后、发布前」的失败窗口——
          // 那一步崩溃后目标文件成了 ENOENT，下一次保存会把损坏档当全新 run，保守关门失效）。
          // 原文件留在原处，直到下面新状态的原子 rename 到位才被覆盖；发布没发生 ⇒ 目标仍是
          // 那份坏 JSON ⇒ 下一次保存照样走损坏分支、照样保守关门。
          await writeFile(`${target}.corrupt.${Date.now()}.${randomUUID()}`, raw);
          previousCorrupt = true;
        } else {
          throw error;
        }
      }
      const merged = {
        ...previous,
        ...snapshot,
        runId,
        ts: new Date().toISOString(),
      };
      if (previousCorrupt) {
        // 保守关门（见上）：两条一次性配额按 `used: true` 写下去；快照里其余键原样保留。
        const deterministic = isRecordShaped(merged.deterministic) ? merged.deterministic : {};
        const conservativeQuota = (key) => ({
          ...(isRecordShaped(deterministic[key]) ? deterministic[key] : {}),
          used: true,
        });
        merged.deterministic = {
          ...deterministic,
          guardExtension: conservativeQuota("guardExtension"),
          contextWindowRecovery: conservativeQuota("contextWindowRecovery"),
        };
      }
      const persisted = boundRunState(merged);
      delete persisted.state;
      await writeFile(temporary, `${JSON.stringify(persisted)}\n`, "utf8");
      await rename(temporary, target);
    },

    async loadRunState(runId) {
      return readStateSnapshot(runId);
    },

    async loadRunStateStatus(runId) {
      const target = statusPath(dir, runId);
      let persisted;
      try {
        persisted = JSON.parse(await readFile(target, "utf8"));
      } catch (error) {
        if (error?.code === "ENOENT") {
          return (await readStateSnapshot(runId))?.state;
        }
        if (error instanceof SyntaxError) {
          throw new Error(
            `run-state status file is corrupt (runId=${runId}): ${target}`,
            { cause: error },
          );
        }
        throw error;
      }
      // This channel has one clean type (string | undefined): damaged data must remain visible,
      // not silently fall back to a potentially stale legacy state.
      if (typeof persisted?.status !== "string") {
        throw new Error(`run-state status file is malformed (runId=${runId}): ${target}`);
      }
      return persisted.status;
    },
  };
}
