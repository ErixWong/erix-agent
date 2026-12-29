// @ts-check
/**
 * issue #626（C1）—— 父 run 读「子 run 现在在干什么」：**有界的文件尾读**。
 *
 * 病根（对标实测）：名册（`roster.js`，21 项）只回答「子死没死」——`state` / `endedAt` /
 * `termination` 全是终态词汇。无人在环的宿主对长任务只能盲等：子 run 在跑哪个工具、参数是什么、
 * 最后几行正文写了什么，父 run 一个都问不出来。pi 的对照面（`pi-subagents` 的状态面）有
 * `currentTool` / `currentToolArgs` / `recentTools` / `recentOutput`。
 *
 * 本切片的裁决：**不做事件转发，只做有界的文件尾读**。子 run 的 transcript 本来就落盘，读它比
 * 转发事件便宜，而且**不占父上下文**——父只在自己想问的时候读一次最近几行，事件流却会在父的
 * 上下文里常驻。
 *
 * 但「本来就落盘」不等于「父找得到」（#626 C1 真机实测的教训）：名册里的 `transcriptPath` 是
 * **宿主登记**的字段，库不知道宿主把子 run 写在哪。宿主没接 `createDelegateTool` 的
 * `transcriptPathFor` 时，记录里就**没有**这个字段，`tail` 必须报 `no_transcript_path`（配置缺陷），
 * 而不是与「子还没落第一行」的 `no_transcript`（正常时序）混成一个理由。
 *
 * 三条硬约束（都在代码里兑现，不是文案）：
 *   1. **只读、不修复**：走 `src/store/file.js` 的 `readTranscriptTailLines`（只读句柄 + 反向分块），
 *      不走 `createFileTranscriptStore().load()`。issue #626 当初拓这道口子的理由是「`load()` 会
 *      `repairTranscriptTail`，对一个**别的进程正在追加写**的文件动刀」；issue #1231 之后读路径
 *      已经不改盘了，但本口子仍不被 `load()` 顶替：它**只读文件尾**（行数与字节都是硬上限），而
 *      `load()` 要整本读全量并跑折叠——「看子现在在干什么」不该把子的整份账本摄进父上下文。
 *   2. **不另起投影**：原始行交给 `src/store/message-rows.js` 的 `foldLedgerMessages`（与恢复路径
 *      同一个口径：`partOf` 分片接回同一条消息、`kind: "message"` 行与老账本轮行都认）。本模块只做
 *      「一条逻辑消息 → 若干行」这一步投影，不解析 JSONL、不重写折叠规则。
 *   3. **限额是硬的**：行数缺省 8、上限 20；每行正文缺省 300 字符、硬上限 1000。调用方给的超限值
 *      一律**夹住**（不报错、不静默忽略——夹住后的值就是实际生效的值）。
 *
 * 返回行形状（工单钉死，不自创）：`{ seq, round?, kind, role?, tool?, argsDigest?, text }`
 *   · `tool` / `argsDigest` 是本切片存在的理由——「子在跑哪个工具、参数摘要」必须从 `tool_use`
 *     块里取出来，而不是把整段 JSON 当正文倒给父；
 *   · `seq` 是**本次返回里的行号**（1 起、单调），不是档案里的轮内序号；
 *   · `text` 恒为字符串（截断到 `textLimit`，超长时末位是 `…`，长度不会超过上限）。
 *
 * 「不给的字段不写」沿用 #617 的纪律：`round` / `role` / `tool` / `argsDigest` 拿不到就不落键；
 * `partial` 只在真为真时才出现（它不是 `false` 的占位）。
 */

import { foldLedgerMessages, mergeMessageChannelRows } from "../../store/message-rows.js";
import { readTranscriptTailLines } from "../../store/file.js";

/** 行数缺省（与工具 description 里写死的数字同源）。 */
export const TAIL_LIMIT_DEFAULT = 8;
/** 行数硬上限。 */
export const TAIL_LIMIT_MAX = 20;
/** 每行正文缺省长度。 */
export const TAIL_TEXT_LIMIT_DEFAULT = 300;
/** 每行正文硬上限。 */
export const TAIL_TEXT_LIMIT_MAX = 1000;

/** 把任意值收成一个正整数限额：给了合法正整数就用它（再夹上限），否则用缺省值。 */
function clampLimit(value, fallback, max) {
  const numeric = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : NaN;
  if (!Number.isInteger(numeric) || numeric < 1) return fallback;
  return Math.min(numeric, max);
}

/**
 * 截断到 `limit` 个字符。超长时末位换成 `…`，所以**长度恒 ≤ limit**（不给宿主一个「以为没截断」的
 * 长度：上限 1000 就是 1000，不会是 1001）。
 * @param {string} value
 * @param {number} limit
 * @returns {string}
 */
function bound(value, limit) {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (text.length <= limit) return text;
  if (limit <= 1) return "…".slice(0, limit);
  return `${text.slice(0, limit - 1)}…`;
}

/** 工具入参的**一行摘要**（`argsDigest` 的来源）：紧凑 JSON，再按 textLimit 夹住。 */
function digestArgs(input, limit) {
  if (input === undefined) return "";
  /** @type {string} */
  let raw;
  try {
    raw = typeof input === "string" ? input : JSON.stringify(input) ?? "";
  } catch {
    raw = String(input);
  }
  return bound(raw, limit);
}

/** 把一个 content block 的「正文」摊平成字符串（tool_result 的 content 可能是字符串或块数组）。 */
function blockText(value, limit) {
  if (typeof value === "string") return bound(value, limit);
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === "string") parts.push(item);
      else if (item !== null && typeof item === "object" && typeof (/** @type {any} */ (item).text) === "string") {
        parts.push(/** @type {any} */ (item).text);
      }
    }
    return bound(parts.join("\n"), limit);
  }
  if (value !== null && typeof value === "object" && typeof (/** @type {any} */ (value).text) === "string") {
    return bound(/** @type {any} */ (value).text, limit);
  }
  return "";
}

/** 一条消息的 content 摊平成块数组（字符串正文按一个 text 块算）。 */
function contentBlocks(message) {
  const content = /** @type {any} */ (message)?.content;
  if (Array.isArray(content)) return content;
  if (content === undefined || content === null) return [];
  return [content];
}

/**
 * 一条逻辑消息 → 若干行（每个 content block 一行）。
 * `kind` 用块自己的类型词汇（`text` / `tool_use` / `tool_result` / 其它块类型原样），不另造一套。
 *
 * @param {any} message
 * @param {number|undefined} round
 * @param {number} textLimit
 * @returns {Array<{kind: string, role?: string, tool?: string, argsDigest?: string, text: string}>}
 */
function projectMessage(message, round, textLimit) {
  const role = typeof message?.role === "string" && message.role !== "" ? message.role : undefined;
  /** @type {Array<{kind: string, role?: string, tool?: string, argsDigest?: string, text: string}>} */
  const rows = [];
  for (const block of contentBlocks(message)) {
    if (typeof block === "string") {
      rows.push({ kind: "text", ...(role === undefined ? {} : { role }), text: bound(block, textLimit) });
      continue;
    }
    if (block === null || typeof block !== "object") continue;
    const type = typeof block.type === "string" && block.type !== "" ? block.type : "unknown";
    /** 基础行：`kind` 与 `role` 恒在，`round` 由调用方补。 */
    const base = { kind: type, ...(role === undefined ? {} : { role }) };
    if (type === "tool_use") {
      const tool = typeof block.name === "string" && block.name !== "" ? block.name : undefined;
      const argsDigest = digestArgs(block.input, textLimit);
      // tool_use 的「正文」就是参数摘要：父只读一个字段也能看见「在跑什么、带什么参数」。
      rows.push({
        ...base,
        ...(tool === undefined ? {} : { tool }),
        ...(argsDigest === "" ? {} : { argsDigest }),
        text: argsDigest,
      });
      continue;
    }
    if (type === "tool_result") {
      const tool = typeof block.name === "string" && block.name !== "" ? block.name : undefined;
      rows.push({ ...base, ...(tool === undefined ? {} : { tool }), text: blockText(block.content, textLimit) });
      continue;
    }
    rows.push({ ...base, text: blockText(block.text ?? block.content, textLimit) });
  }
  return rows;
}

/**
 * issue #1274 评审 P2#1：把 `messages` 侧车的行接回主账本要用**读侧那一个**归并函数，而它需要
 * 一个 `runId` 往 `dedupKey` 里坑——那个串正是主账本里宿主结清行 `partOf` 指的东西。
 *
 * **这是退路，不是正路**：正路是把 `runId` 交下来（调用点手里就有名册记录），见
 * `mergeLedgerWithMessageChannel` 的第 4 参。本函数只在**真拿不到**时用，而且不能简单取
 * 「第一个分隔符之前的前缀」——评审 P2#1 指出的坑：**原始 `runId` 自己就能含这些片段**（如
 * `svc:round:7`；`roster.js#assertSafeRunId` 只拒路径字符，不拒冒号；`file.js` 对这类 id 是
 * **哈希命名而非拒收**）。那种 id 被截短后，侧车 `dedupKey` 与主账本 `partOf` 整体错一位。
 *
 * 口径（不靠猜片段，靠**行上已有的数值反推**）：一行自己就能钉出它属于哪个 `runId`，因为
 * 行上同时带着 `round` / `seq` 这些数值与由它们拼成的键：
 *   · `roundKey` 以 `:round:<round>` 结尾 ⇒ 前缀是 `runId`；
 *   · `dedupKey` 以 `:msg:<round>:<seq>` / `:engine:round:<round>` / `:input:<round>` /
 *     `:settle:<round>` 结尾 ⇒ 前缀是 `runId`。
 * 每个行可能交不出（没数值 / 手写行不合形），交得出的行**投一票**，取支持票数最多的候选（
 * 票数相同的取更长的）——这同时就是「多行一致性校验」：`svc:round:7` 这类 id 只有完整前缀才能
 * 同时对得上每一行的 `round`，截短的前缀只可能偶尔对上一行。全都交不出 ⇒ 退回旧的首个片段法，
 * 再退文件名（两种退路在含标记的 id 上都可能偏，已写在这里，不假装可靠）。
 *
 * @param {any[]} rows
 * @param {string} transcriptPath
 * @returns {string}
 */
function deriveRunIdFromRows(rows, transcriptPath) {
  const list = Array.isArray(rows) ? rows : [];
  /** @type {Map<string, number>} 候选 runId → 支持它的行数 */
  const votes = new Map();
  const vote = (candidate) => {
    if (typeof candidate !== "string" || candidate === "") return;
    votes.set(candidate, (votes.get(candidate) ?? 0) + 1);
  };
  for (const row of list) {
    const round = Number.isSafeInteger(row?.round) ? String(row.round) : "";
    const seq = Number.isSafeInteger(row?.seq) ? String(row.seq) : "";
    const roundKey = typeof row?.roundKey === "string" ? row.roundKey : "";
    const dedupKey = typeof row?.dedupKey === "string" ? row.dedupKey : "";
    // 尾部锚定：已知的尾巴是 `<标记><行上已有的数值>`，剔掉它剩下的就是 runId。
    // **一行只投一票**（评审 PR #1276 第三轮）：同时带 `roundKey` 与 `dedupKey` 的行不能比只带一个键的行
    // 权重更高——否则混合/手写账本里行数少的候选能靠「一票顶两票」翻盘。行内先按上面的次序取**第一个**
    // 命中，那一票才算数；同一行给出的多个候选若不一致，说明这行本身不自洽，仍只认第一个。
    /** @type {string | null} */
    let rowVote = null;
    const consider = (candidate) => {
      if (rowVote === null && typeof candidate === "string" && candidate !== "") rowVote = candidate;
    };
    if (round !== "" && roundKey.endsWith(`:round:${round}`)) consider(roundKey.slice(0, -`:round:${round}`.length));
    if (round !== "" && dedupKey.endsWith(`:engine:round:${round}`)) {
      consider(dedupKey.slice(0, -`:engine:round:${round}`.length));
    }
    if (round !== "" && dedupKey.endsWith(`:msg:${round}:${seq}`) && seq !== "") {
      consider(dedupKey.slice(0, -`:msg:${round}:${seq}`.length));
    }
    if (round !== "" && dedupKey.endsWith(`:input:${round}`)) consider(dedupKey.slice(0, -`:input:${round}`.length));
    if (round !== "" && dedupKey.endsWith(`:settle:${round}`)) consider(dedupKey.slice(0, -`:settle:${round}`.length));
    if (rowVote !== null) vote(rowVote);
  }
  let best = "";
  let bestVotes = 0;
  for (const [candidate, count] of votes) {
    if (count > bestVotes || (count === bestVotes && candidate.length > best.length)) {
      best = candidate;
      bestVotes = count;
    }
  }
  if (best !== "") return best;
  // 退路一：行上没数值可反推（手写行）⇒ 取第一个分隔片段之前的前缀（含标记的 id 下会偏，不假装可靠）。
  const markers = [":round:", ":msg:", ":input:", ":settle:", ":engine:"];
  for (const row of list) {
    for (const field of ["roundKey", "dedupKey"]) {
      const value = row?.[field];
      if (typeof value !== "string" || value === "") continue;
      let at = -1;
      for (const marker of markers) {
        const found = value.indexOf(marker);
        if (found > 0 && (at < 0 || found < at)) at = found;
      }
      if (at > 0) return value.slice(0, at);
    }
  }
  // 退路二：文件名（哈希命名时与行里的 runId 不同，只在“整本账本一行带键的行都没有”时无可奈）。
  const base = String(transcriptPath ?? "").split("/").pop() ?? "";
  return base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
}

/**
 * issue #1274 评审 P2#1：把两份文件的行合成一份「可折叠的行集合」——**引擎自己就这么用**（下面的
 * 尾读走它），也**导出去**：宿主自己写尾读时应当调这一个，而不是拿文件名造 `runId`。
 *
 * 为什么单独开这个接缝：侧车行要落成旧消息行形状，它的 `dedupKey` 必须与主账本里宿主结清行
 * `partOf` 指的那个串逐字相等（`<runId>:msg:<round>:<seq>`）。拿文件名造会整体对不上（哈希命名时
 * 文件名是 `safeRunId`），而从行上猜也有坑（原始 `runId` 自己可以含 `:round:` 这类片段），
 * 所以：**调用点手里有名册给的子 runId 就传进来**（引擎自己的尾读就是这么做的），真拿不到才
 * 退回 `deriveRunIdFromRows` 的反推+投票。“对不上”在尾读的扁平输出上看不出来（折叠前后每个
 * content block 都是一行）⇒ 只能这样钉。
 *
 * @param {any[]} ledgerRows 主账本（轮通道）的行
 * @param {any[]} channelRows `messages` 侧车的原始行（`{round, seq, role, origin, message}`）
 * @param {string} transcriptPath 主账本路径（仅在行上取不到 runId 时当退路）
 * @param {string} [runId] **已知的那个 runId**（名册记录里带的子 runId）：给了就用它，不猜
 * @returns {any[]} 归并并落好位的行集合，直接交给 `foldLedgerMessages`
 */
export function mergeLedgerWithMessageChannel(ledgerRows, channelRows, transcriptPath, runId) {
  const ledger = Array.isArray(ledgerRows) ? ledgerRows : [];
  const knownRunId = typeof runId === "string" && runId !== "" ? runId : "";
  return mergeMessageChannelRows(
    ledger,
    Array.isArray(channelRows) ? channelRows : [],
    { runId: knownRunId !== "" ? knownRunId : deriveRunIdFromRows(ledger, transcriptPath) },
  );
}

/**
 * 读子 run 的 transcript 尾部，回答「它现在在干什么」。
 *
 * @param {Object} options
 * @param {string} options.transcriptPath 子 run 的 transcript 路径。**取自名册记录的
 *   `transcriptPath` 字段**（`roster.js` 的 21 项之一，宿主落盘），不是调用方随手给的路径。
 * @param {number} [options.limit] 返回多少行（缺省 8，上限 20；超限夹住）
 * @param {number} [options.textLimit] 每行正文上限（缺省 300，硬上限 1000；超限夹住）
 * @param {() => number} [options.clock] 宿主时钟（缺省 `Date.now`），只用于 `readAt`
 * @param {string} [options.runId] 子 run 的 **原始 runId**（名册记录里带的那个）。给了就用它给
 *   侧车行建行地址；不给才从行上反推（见 `deriveRunIdFromRows`）。**该给就给**：原始 runId 可以
 *   含 `:round:` 这类片段（`roster.js` 不拒冒号、`file.js` 对这类 id 取哈希名），那时行上的前缀
 *   只能靠投票反推，不如手里这个直接。
 * @returns {Promise<
 *   { ok: true, transcriptPath: string, rows: Array<{seq: number, round?: number, kind: string,
 *     role?: string, tool?: string, argsDigest?: string, text: string}>,
 *     truncated: boolean, partial?: true, readAt: number }
 *   | { ok: false, reason: "no_transcript_path", transcriptPath: * }
 *   | { ok: false, reason: "no_transcript", transcriptPath: *, detail?: string }
 *   | { ok: false, reason: "sidecar_unreadable", transcriptPath: *, detail: string }>}
 *
 * `truncated: true` 表示**还有更早的行没给**（只回最近 `limit` 行）；`partial: true` 表示尾部有一行
 * 解析不了/不完整（写盘进行中的正常现象）——**两种都不抛、都不丢前面的好行**。
 *
 * 三种失败**必须能分开**（真机现场的直接教训：混成一个理由会把「宿主没接」读成「子没干活」）：
 *   · `not_found`（由 `tool.js` 的 `tail` 动作给）：压根没有这条名册记录；
 *   · `no_transcript_path`：名册记录**没有** `transcriptPath` 字段 ⇒ **配置缺陷**——宿主建了记录却
 *     没登记子 run 的 transcript 落在哪（`createDelegateTool` 的 `transcriptPathFor` 没接上）。
 *     这个理由指向宿主，不指向子 run；
 *   · `no_transcript`：字段在、路径有，但文件不存在 / 打不开 ⇒ **正常时序**——子 run 还没落第一行，
 *     或者档案已经被清理。这时父该看 `state`，而不是怀疑装配。
 *
 * `no_transcript` 那条在「打不开」而非「不存在」时多带一个 `detail`（错误码/文本），因为那种失败
 * 与「子还没写」不同类，值得让宿主看见原因。
 */
export async function tailChildTranscript({ transcriptPath, limit, textLimit, clock, runId } = /** @type {any} */ ({})) {
  const rowLimit = clampLimit(limit, TAIL_LIMIT_DEFAULT, TAIL_LIMIT_MAX);
  const textMax = clampLimit(textLimit, TAIL_TEXT_LIMIT_DEFAULT, TAIL_TEXT_LIMIT_MAX);
  const now = typeof clock === "function" ? clock : () => Date.now();

  // 名册记录里没有 transcriptPath（宿主没登记落盘位置）⇒ 配置缺陷，不是「子没干活」。
  if (typeof transcriptPath !== "string" || transcriptPath === "") {
    return { ok: false, reason: "no_transcript_path", transcriptPath };
  }

  // 多要一行：尾行可能是写盘进行中的半截（会被丢掉），不能因此少给一行好行。
  /** @type {{rows: any[], partial: boolean, hasMore: boolean, missing: boolean}} */
  let read;
  try {
    read = await readTranscriptTailLines(transcriptPath, { lines: rowLimit + 1 });
  } catch (error) {
    // 有路径但打不开（权限 / 目录被当成文件 / 句柄耗尽）：子没留下可读的档案，仍是 no_transcript。
    return {
      ok: false,
      reason: "no_transcript",
      transcriptPath,
      detail: String(/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message ?? error),
    };
  }
  if (read.missing) return { ok: false, reason: "no_transcript", transcriptPath };

  // issue #1274（阶段 3-a-2）：正文行现在住在 **messages 侧车**（`<safeRunId>.messages.jsonl`）。
  // 本口子只读文件尾、不走 `load()`（上面写了为什么不能拿 `load()` 顶替）⇒ 不跟着换道就会
  // 「子在写正文、父 tail 只看见轮次行」（真机形状：只剩种子行，工具足迹一行都看不见）。
  // 侧车路径由主账本路径唯一派生（与 `src/store/file.js` 的 `messagesPath` 同一命名口径）；
  // 没写过侧车（旧账本 / 子还没开正文）⇒ 缺文件不算错，照旧只看主账本。
  let channelRead = { rows: /** @type {any[]} */ ([]), partial: false, hasMore: false, missing: true };
  if (typeof transcriptPath === "string" && transcriptPath.endsWith(".jsonl")) {
    try {
      channelRead = await readTranscriptTailLines(`${transcriptPath.slice(0, -".jsonl".length)}.messages.jsonl`,
        { lines: rowLimit + 1 });
    } catch (error) {
      // issue #1274 评审 P2#2：`readTranscriptTailLines` 已经把 ENOENT 发成 `missing:true` ⇒
      // 能走到这里的只剩**真读错**（权限 / I/O / 把目录当文件读）。先前把它吞成空侧车，
      // 最后表现成 `ok:true` + 一份缺正文的 tail（宿主会读成「子没写正文」）。
      // 现在只留「缺文件」那条容错，其余如实报失败与原因。
      return {
        ok: false,
        reason: "sidecar_unreadable",
        transcriptPath,
        detail: String(/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message ?? error),
      };
    }
  }
  // issue #1274 评审 P2#1：**不再自己造归并与落位**——直接复用读侧那一个 `mergeMessageChannelRows`
  // （`src/store/transcript-core.js` 的 `load()` / `loadRawRows()` 用的就是它）。两个理由：
  //   · 它落成的 `dedupKey` 是 `<runId>:msg:<round>:<seq>`，而主账本里宿主结清行的 `partOf` 指
  //     的就是这个串 ⇒ `foldLedgerMessages` 才并得回去（先前这里造 `tail:msg:…`，锚点必然对不上，
  //     同轮多条 `tool_result` 也合不出共享锚点）；
  //   · 落位规则（同轮正文在前、轮末簿记/宿主行在后，以及「该轮没有侧车行时插到宿主轮边界行
  //     之前」）也只在那一处（`interleaveMaterializedRows`）——先前按轮号排序会把「较晚写入、
  //     轮号较小」的 `:input:` 行排到后续轮正文之前。
  const mergedRows = mergeLedgerWithMessageChannel(read.rows ?? [], channelRead.rows ?? [], transcriptPath, runId);
  read = { ...read, rows: mergedRows, partial: read.partial || channelRead.partial === true,
    hasMore: read.hasMore || channelRead.hasMore === true };

  // 投影口径复用恢复路径那一份（`foldLedgerMessages`）：`partOf` 分片接回、消息行与老账本轮行都认。
  const entries = foldLedgerMessages(read.rows);
  /** @type {Array<{round?: number, kind: string, role?: string, tool?: string, argsDigest?: string, text: string}>} */
  const projected = [];
  for (const entry of entries) {
    const round = Number.isSafeInteger(entry.round) ? entry.round : undefined;
    for (const row of projectMessage(entry.message, round, textMax)) {
      projected.push(round === undefined ? row : { round, ...row });
    }
  }

  const truncated = projected.length > rowLimit || read.hasMore;
  const kept = projected.length > rowLimit ? projected.slice(projected.length - rowLimit) : projected;

  return {
    ok: true,
    transcriptPath,
    rows: kept.map((row, index) => ({
      seq: index + 1,
      ...(row.round === undefined ? {} : { round: row.round }),
      kind: row.kind,
      ...(row.role === undefined ? {} : { role: row.role }),
      ...(row.tool === undefined ? {} : { tool: row.tool }),
      ...(row.argsDigest === undefined ? {} : { argsDigest: row.argsDigest }),
      text: row.text,
    })),
    truncated,
    ...(read.partial ? { partial: true } : {}),
    readAt: now(),
  };
}
