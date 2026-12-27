import {
  COMPACTION_LAYER_IDS,
  COMPACTION_STATS_STATE_LIMIT,
  normalizeCompactionStats,
} from "./compact/pipeline.js";
// issue #548: the pairing predicate has exactly one home (`src/loop/pending-tool-result.js`,
// `#394`); this file only reads it through the shared read-side entry.
import { pendingTailToolUses } from "./loop/pending-tool-result.js";
// 白板长度上限用与摘要预算同一把尺子（issue：不许自己写字符数换算）。
import { estimateTokens } from "./tokens.js";
// issue #1195：白板预算的旧默认常量与归一（夹逼到 [300, 4000]）单点在叶子模块；
// `fold-llm.js` 的 `normalizedBoardMaxTokens` 与本文件共用同一个函数（PR #1197 复审 N5）。
import { DEFAULT_BOARD_BUDGET_TOKENS, normalizeBoardBudget } from "./board-budget.js";

const MAX_RENDERED_CHARS = 1600;
// 序列化超限时的第二道压缩把 compactionStats 再切成最后 8 条（体积约束），窗口账要跟着改口。
const COMPACTION_STATS_SERIALIZED_LIMIT = 8;
export const RUN_STATE_SCHEMA_VERSION = 1;
export const RUN_STATE_MAX_SERIALIZED_BYTES = 64 * 1024;
export const RUN_STATE_MAX_TOOL_ENTRIES = 128;
export const RUN_STATE_MAX_FILE_ENTRIES = 128;
export const RUN_STATE_MAX_TODO_ENTRIES = 64;
export const RUN_STATE_MAX_FIELD_CHARS = 120;
/** `last=` 一格的字符上界（issue #608）：与 `tools=` 一格同量级，~10 token 的成本承诺。 */
export const RUN_STATE_MAX_LAST_TOOL_CHARS = 60;
/**
 * 白板（`runs.board`）的 token 上限**旧默认常量**：与折叠摘要预算同一把尺子（`estimateTokens`）。
 * issue #1195：窗口已知时改按窗口派生（{@link boardMaxTokensFor}），这个常量只剩下「拿不到窗口」
 * 与老调用方/老单测的兜底（缺省值逐字还是 1500；数值单点在 `board-budget.js`，这里只留导出名）。
 * 超了 ⇒ 拒收新板（不静默截断）；旧板非空时的空板覆盖同样拒收（§3.7）。
 */
export const RUN_STATE_BOARD_MAX_TOKENS = DEFAULT_BOARD_BUDGET_TOKENS;

/**
 * 本层的白板 token 上限：调用方（`orchestrator`）把窗口派生的上限递下来（issue #1195，
 * `boardBudgetTokensForWindow(contextWindowTokens)`）；没给 / 非法 ⇒ 逐字退回旧常量
 * {@link RUN_STATE_BOARD_MAX_TOKENS}（老调用方与老单测的形状不变）。
 * 归一（含 `[300, 4000]` 夹逼）走 `board-budget.js#normalizeBoardBudget`，与 `fold-llm#decideBoard` 同源。
 *
 * @param {unknown} boardMaxTokens
 * @returns {number}
 */
function boardMaxTokensFor(boardMaxTokens) {
  return normalizeBoardBudget(boardMaxTokens, RUN_STATE_BOARD_MAX_TOKENS);
}
/**
 * 白板注入进上下文的**独立**字符上限（与会话状态块的 `MAX_RENDERED_CHARS` 分开算）。
 *
 * issue #1195（PR #1197 复审 B4）：它只是「拿不到窗口时」的兼容底线——大窗口下白板上限被窗口
 * 派得比 1500 token 大（1M 窗口 `boardMaxTokens = 4000`，上界夹住），而 6000 ASCII 字符只有约
 * 1972 token ⇒ 已过三道闸的合规白板会在每轮注入时被静默截尾。所以字符上限跟 token 上限同源
 * 派生：`max(6000, 白板上限 × 4)`（4 = 每 token 最多 ~3 字符的宽裕上界）。
 * 无窗口调用时（白板上限退 1500）逐字还是 6000。
 */
export const RUN_STATE_BOARD_MAX_RENDER_CHARS = 6000;
const BOARD_MARKER = "[白板 runs.board｜本 run 现状・整块]";
const DETERMINISTIC_MARKER = "[run state deterministic v1]";
const SEMANTIC_MARKER = "[run state semantic derived]";
const END_MARKER = "[/run state]";
/**
 * 历史块前缀（`src/compact/history-block.js` 的 `HISTORY_BLOCK_PREFIX` 的**字面量镜像**）。
 *
 * issue #1174：`upsertRunStateInMessages` 找不到既有 run-state 块时，把块前置进历史块那条消息
 *（与 #1032 之前插进 `【上下文折叠】` 消息同口径；该消息的 role 可能是 `user` 也可能是
 *`system`——`summaryRole: "system"` 时历史块就插在 system 消息里）—— 本模块是底层模块，不许反向依赖 `src/compact/*`，
 * 也不把这条接线约定散给每个调用方（可选锚点参数）⇒ 选字面量常量，两边逐字相等由
 * `test/run-state.test.js` 的一致性断言钉住（漂移即红）。
 */
const HISTORY_BLOCK_ANCHOR = "【历史层·v1】";

/** 一段正文是不是 run-state 块该挂上去的锚（折叠/摘要块、历史块、或已经带 run-state 块的容器）。 */
function isRunStateAnchorText(/** @type {string} */ text) {
  return text.includes(HISTORY_BLOCK_ANCHOR)
    || text.includes("上下文折叠")
    || text.includes("[本 run 状态]");
}

function boundedText(value, maxChars) {
  const text = String(value ?? "").replaceAll(/\s+/gu, " ").trim();
  return Array.from(text).slice(0, maxChars).join("");
}

// semantic 文本是多行目录（notes 小抄目录）——不能像单行字段那样把换行压平，
// 否则"多行渲染"退化成一行连写，模型读不出条目边界（2026-09-17 发布前评审）。
function boundedMultilineText(value, maxChars) {
  const text = String(value ?? "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    // 控制字符先删（\v/\f 直接删掉而不是折成空格；含 C1 区 \u0080-\u009f），
    // 再把其余空白（含制表符）压成单个空格；\n 保留
    .replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "")
    .replaceAll(/[^\S\n]+/gu, " ")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();
  return Array.from(text).slice(0, maxChars).join("");
}

// 只负责 bounding，不做凭据启发式判定：防敏感信息到达上游 LLM 是 token hub
// （relay/LiteLLM 网关）的职责（issue #55，ADR-009 层级一致性）。
function safeText(value, maxChars = 120) {
  return boundedText(value, maxChars);
}

function safeInteger(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function normalizeCountMap(values, keyNames = {}) {
  const entries = values instanceof Map
    ? [...values.entries()]
    : Object.entries(values ?? {});
  const normalized = entries
    .map(([name, value]) => {
      const item = value && typeof value === "object" ? value : { calls: value };
      return {
        name: safeText(name, RUN_STATE_MAX_FIELD_CHARS),
        calls: safeInteger(item.calls),
        failures: safeInteger(item.failures),
      };
    })
    .filter((item) => item.name !== "")
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((item) => ({
      [keyNames.name ?? "name"]: item.name,
      calls: item.calls,
      failures: item.failures,
    }));
  return {
    items: normalized.slice(0, RUN_STATE_MAX_TOOL_ENTRIES),
    omitted: Math.max(0, normalized.length - RUN_STATE_MAX_TOOL_ENTRIES),
  };
}

function normalizeFiles(files) {
  const normalized = [...new Set((files ?? [])
    .map((file) => typeof file === "object" ? file?.path : file)
    .filter((file) => typeof file === "string" && file.trim() !== "")
    .map((file) => safeText(file, RUN_STATE_MAX_FIELD_CHARS)))];
  return {
    items: normalized.slice(-RUN_STATE_MAX_FILE_ENTRIES),
    omitted: Math.max(0, normalized.length - RUN_STATE_MAX_FILE_ENTRIES),
  };
}

function normalizeTodo(todo) {
  if (todo === undefined || todo === null) return undefined;
  const items = Array.isArray(todo) ? todo : todo.items;
  if (!Array.isArray(items)) {
    return { status: safeText(todo.status ?? "unknown", 24) };
  }
  return {
    status: safeText(todo.status ?? "ok", 24),
    items: items
      .filter((item) => item && typeof item === "object")
      .map((item) => ({
        id: safeText(item.id ?? item.key ?? "", 48),
        status: safeText(item.status ?? "unknown", 24),
      }))
      .filter((item) => item.id !== "")
      .slice(0, RUN_STATE_MAX_TODO_ENTRIES),
    ...(items.length > RUN_STATE_MAX_TODO_ENTRIES
      ? { truncated: true, omitted: items.length - RUN_STATE_MAX_TODO_ENTRIES }
      : {}),
  };
}

/**
 * issue #608：run-state 的 `last=` 格子 —— **最近一次不同入参**的工具调用，以及「同一个入参又被
 * 调了几次」。
 *
 * 为什么要这一格：真机 64k 现场（#607）里 1214 次工具调用去重只有 242 个 index，300 段里 58 段从未
 * 取过 —— 模型不是「需要原文所以重读」，而是**丢了游标**、反复重扫。旧的 `tools=getParagraph=1214/0`
 * 只告诉它「调了多少次」，对「我做到哪了」毫无帮助；这一格给的是**进度游标**本身。
 *
 * 去重语义（判据 3 要钉的那一条）：`summary` 存**最近一次**的调用摘要（与 TTL 占位符 / 折叠清单
 * 同一个 `summarizeToolCall`），`streak` 数「它已经被连续调了几次」。于是：
 *   · 换了入参 ⇒ `last=` 跟着换，`streak` 回到 1（不印 `×1`，省 token）；
 *   · **同一入参又调一次 ⇒ 不是把 `last=` 刷成同一个值假装只有一次**，而是 `×2` / `×3` 地长上去
 *     ——「我原地重读了三次」对读者是可见事实，不是静默吞掉。
 *
 * @param {{summary?: string, streak?: number}|string|undefined} previous
 * @param {unknown} summary 本次调用的摘要（`summarizeToolCall` 的产物）
 * @returns {{summary: string, streak: number}|undefined} 摘要为空 ⇒ `undefined`（不写假值）
 */
export function advanceLastToolCall(previous, summary) {
  const next = boundedText(summary, RUN_STATE_MAX_LAST_TOOL_CHARS);
  if (next === "") return undefined;
  const previousSummary = typeof previous === "string" ? previous : previous?.summary;
  const previousStreak = safeInteger(
    typeof previous === "object" && previous !== null ? previous.streak : 0,
    0,
  );
  const streak = previousSummary === next ? Math.max(1, previousStreak) + 1 : 1;
  return { summary: next, streak };
}

/**
 * issue #608：**折叠窗口**的边界——一次成功折叠之后，游标的「同入参连击」重新计数。
 *
 * 为什么必须重置：`streak` 是「同一个入参被连续调了几次」，它同时被显式劣化的循环判据当证据用。
 * 不设窗口的话，一次很早的 `×3` 会一直挂在那里，之后任何一次「工作集 > 预算」的尝试都会被它
 * 污染成「模型在打转」——那是**假证据**。窗口 = 两次成功折叠之间，正好是「这一折之后模型又重读了
 * 几遍」这个可审计的问题。
 *
 * 只重置连击数、不丢摘要：`last=` 那格在折叠后仍然要能回答「我刚做到哪了」（#608 的第三件交付）。
 *
 * @param {{summary?: string, streak?: number}|string|undefined} previous
 * @returns {{summary: string, streak: number}|string|undefined} 无游标时原样返回（不造空壳）
 */
export function resetLastToolCallStreak(previous) {
  if (previous === undefined || previous === null) return previous;
  if (typeof previous === "string") return previous;
  const summary = boundedText(previous.summary, RUN_STATE_MAX_LAST_TOOL_CHARS);
  if (summary === "") return undefined;
  return { summary, streak: 1 };
}

function normalizeLastToolCall(value) {
  if (value === undefined || value === null) return undefined;
  const summary = boundedText(
    typeof value === "string" ? value : value.summary,
    RUN_STATE_MAX_LAST_TOOL_CHARS,
  );
  if (summary === "") return undefined;
  const streak = safeInteger(value.streak, 1);
  return { summary, ...(streak > 1 ? { streak } : {}) };
}

const SEMANTIC_TEXT_MAX_CHARS = 1200;
const SEMANTIC_RENDER_MAX_LINES = 16;

function normalizeSemantic(semantic, expectedVersion) {
  if (!semantic) return { status: "absent" };
  // ADR-015：semantic 槽位承载宿主目录（如 notes 小抄目录），220→1200 字符
  const sourceText = boundedMultilineText(semantic.text, SEMANTIC_TEXT_MAX_CHARS);
  const version = semantic.version ?? semantic.semanticStateVersion;
  const versionMatches = Number.isSafeInteger(version)
    && version === expectedVersion;
  const status = versionMatches
    ? (["ok", "truncated", "conflict", "error"].includes(semantic.status)
      ? semantic.status
      : "ok")
    : "stale";
  return {
    status,
    text: sourceText,
    semanticStateVersion: Number.isSafeInteger(version) ? version : null,
    ...(Array.from(String(semantic.text ?? "")).length > SEMANTIC_TEXT_MAX_CHARS
      ? { truncated: true }
      : {}),
  };
}

function serializedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * 量本轮 run-state 快照的体积账（issue #742；issue #843 起不再等同于轮记录副本）。
 *
 * `runStateMeta` 观测每轮刷新的状态快照；是否把它作为轮记录副本写入，取决于 store 是否有
 * `saveRunState` 能力。无论通道如何，超出单状态上限（`bounds.truncated`）与快照的实际字节数
 * 都是不同事实，宿主可据此观测状态体积。
 * 参照先例：折叠归档侧的 `foldedPayloadMeta = { bytes, capBytes, droppedMessages, droppedBytes }`
 * （`src/compact/fold-archive.js`），本站正是靠 `capBytes` / `droppedBytes` 才发现归档夹掉了消息。
 *
 * 三条口径（都写死在这里，调用方不得自己另算一遍）：
 *   1. **字节尺与截断判据同一把**：`bytes` 走 `serializedBytes` —— 就是 `boundRunState` 判
 *      `bounds.truncated` 用的那一句（`Buffer.byteLength(JSON.stringify(v), "utf8")`）。两条尺不一致
 *      会让 `truncated` 与 `bounds.truncated` 在同一份副本上打架，那比没有观测更糟。
 *   2. **上限从导出常量取**：`capBytes = RUN_STATE_MAX_SERIALIZED_BYTES`。写字面量（`65536`）等于把
 *      这把尺复制第二份，常量以后调整时元数据会静默说谎 —— 钉在
 *      `test/run-state-meta-742.test.js` 的源码格。
 *   3. **两个截断事实取或**：`truncated` = 副本**自己超出上限**（`bytes > capBytes`）**或**引擎已在
 *      `bounds.truncated` 上盖了夹断章。只要前者会永久假：实测一份 128 个工具 / 128 个文件 /
 *      64 条 todo / 1200 字 semantic 的极端轮，夹断**后**写到轮记录上的副本是 64 893 B —— 只比 64 KiB
 *      的上限低 643 B（夹断发生在
 *      写点**上游**的 `boundRunState`）——只报「超上限」就把真被夹断的那一轮报成没截断，而夹断章
 *      （`omittedTools` / `reason: "serialized_size"`）就是现成的那一笔。两者取或才不会谎报；
 *      两个事实各自仍在 `bytes` / `bounds` 里分得开，这一格不把两者揉成一个数。
 *   4. **无值就不给值**：非普通对象（`undefined` / `null` / 数组 / 标量）或序列化不了的副本（循环引用 /
 *      `BigInt` ⇒ `JSON.stringify` 抛）⇒ 返回 `undefined`，**不返回** `{ bytes: 0, truncated: false }`。
 *      调用方据此**不写这一格**；读侧拿到缺格必须当「不知道」，不得伪报成「没截断」。
 *
 * 这一格描述将要持久化的状态快照有多大，不改快照、不改 `bounds` 语义；有独立保存能力时，
 * 它仍会出现在轮记录上，但不代表 `runState` 副本也写进了该记录。
 *
 * @param {unknown} state 本轮刷新后的 run-state 快照（引擎侧是 `cloneState(roundRunState)`）
 * @returns {{bytes: number, capBytes: number, truncated: boolean} | undefined}
 *   `bytes` = 该副本的 UTF-8 序列化字节数；`capBytes` = 单状态上限常量；
 *   `truncated` = 该副本是否被截断（超出上限，或带着引擎的夹断章；恰好等于上限算没超出）；
 *   拿不到值 ⇒ `undefined`（不是零值对象）。
 */
export function measureRunStateMeta(state) {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return undefined;
  let bytes;
  try {
    bytes = serializedBytes(state);
  } catch {
    // 序列化不了的副本：引擎的 `bounds` 也算不出来，这里同样选择不写，而不是写一个假数。
    return undefined;
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0) return undefined;
  const overCap = bytes > RUN_STATE_MAX_SERIALIZED_BYTES;
  // 夹断章从副本自己身上读（`bounds.truncated`）——它是 `boundRunState` / `compactStateForSize`
  // 已经盖好的章，不是这一格的新发明；读它不改变任何写入内容。
  const clamped = state?.bounds?.truncated === true;
  return {
    bytes,
    capBytes: RUN_STATE_MAX_SERIALIZED_BYTES,
    truncated: overCap || clamped,
  };
}

/**
 * `deterministic.compactionStatsWindow` 的唯一构造点（issue #315）。
 * `state.json` 里那份 `compactionStats` 是**定长窗口**（只留最后 `limit` 条），字段名本身
 * 说不出来；这个结构化账把「窗口多大 / 丢了几条 / 原本几条」写在同一份文件里，
 * 读者不读源码也能知道手里这份是全量还是尾巴。
 */
function compactionStatsWindow(kept, total, limit) {
  const safeTotal = safeInteger(total);
  const safeKept = Math.min(safeInteger(kept), safeTotal);
  return {
    limit: safeInteger(limit),
    dropped: Math.max(0, safeTotal - safeKept),
    total: safeTotal,
  };
}

function compactStateForSize(state) {
  const compact = structuredClone(state);
  const deterministic = compact.deterministic ?? {};
  deterministic.tools = (deterministic.tools ?? []).slice(0, 16);
  deterministic.filesWritten = (deterministic.filesWritten ?? []).slice(-16);
  // 第二道截断（体积）改的是同一个窗口：`total` 沿用原账里的真值，`dropped` 跟着重算，
  // 否则窗口账会跟实际数组对不上（issue #315）。旧档没有窗口账时只能以现存条数为 total。
  const previousCompactionWindow = deterministic.compactionStatsWindow;
  const previousCompactionStats = deterministic.compactionStats ?? [];
  const compactionTotal = Number.isSafeInteger(previousCompactionWindow?.total)
    ? previousCompactionWindow.total
    : previousCompactionStats.length;
  deterministic.compactionStats = previousCompactionStats
    .slice(-COMPACTION_STATS_SERIALIZED_LIMIT);
  if (previousCompactionWindow !== undefined || compactionTotal > 0) {
    deterministic.compactionStatsWindow = compactionStatsWindow(
      deterministic.compactionStats.length,
      compactionTotal,
      COMPACTION_STATS_SERIALIZED_LIMIT,
    );
  }
  if (deterministic.todo?.items) {
    deterministic.todo = {
      ...deterministic.todo,
      items: deterministic.todo.items.slice(0, 8),
      truncated: true,
    };
  }
  if (compact.semantic?.text) {
    compact.semantic = {
      ...compact.semantic,
      text: `${Array.from(compact.semantic.text).slice(0, 64).join("")}[truncated]`,
      truncated: true,
    };
  }
  compact.deterministic = deterministic;
  compact.bounds = {
    ...(compact.bounds ?? {}),
    maxSerializedBytes: RUN_STATE_MAX_SERIALIZED_BYTES,
    truncated: true,
    reason: "serialized_size",
  };
  return compact;
}

/**
 * Bound the object written to a TranscriptStore. The rendered
 * RUN_STATE_MAX_CHARS-character block is not a substitute for bounding the
 * persisted state itself.
 */
export function boundRunState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new TypeError("run state must be an object");
  }
  let bounded = structuredClone(state);
  if (serializedBytes(bounded) > RUN_STATE_MAX_SERIALIZED_BYTES) {
    bounded = compactStateForSize(bounded);
  }
  if (serializedBytes(bounded) <= RUN_STATE_MAX_SERIALIZED_BYTES) return bounded;

  const deterministic = bounded.deterministic ?? {};
  return {
    schemaVersion: RUN_STATE_SCHEMA_VERSION,
    runId: safeText(bounded.runId, RUN_STATE_MAX_FIELD_CHARS),
    stateVersion: safeInteger(bounded.stateVersion),
    asOfRound: safeInteger(bounded.asOfRound),
    stateStatus: "available",
    deterministic: {
      budget: deterministic.budget ?? {},
      tools: [],
      filesWritten: [],
      ...(deterministic.fileWritesBlind === true ? { fileWritesBlind: true } : {}),
      // issue #608：体积兜底也不许把游标丢掉——它是模型「做到哪了」的唯一读面，只有一个短串。
      ...(deterministic.lastToolCall === undefined
        ? {}
        : { lastToolCall: deterministic.lastToolCall }),
      fold: deterministic.fold ?? {},
      // 白板与 `guardExtension` 同一条纪律：最后一级体积兜底也不许丢（丢了 = 现状静默消失）。
      ...(typeof deterministic.board === "string" && deterministic.board !== ""
        ? { board: deterministic.board }
        : {}),
      ...(Array.isArray(deterministic.boardEvents) && deterministic.boardEvents.length > 0
        ? { boardEvents: deterministic.boardEvents.slice(-8) }
        : {}),
      // issue #1257：水位同样活过最后一级体积兜底（丢了就会让旧事件盖掉新快照）。
      ...(deterministic.eventsWatermark && typeof deterministic.eventsWatermark === "object"
        ? { eventsWatermark: deterministic.eventsWatermark }
        : {}),
      compactionStats: deterministic.compactionStats ?? [],
      ...(deterministic.compactionStatsWindow === undefined
        ? {}
        : { compactionStatsWindow: deterministic.compactionStatsWindow }),
      // issue #437：与 `compactionStats` 同一条纪律——最后一级体积兜底也不许丢逐轮输出账
      // （丢掉 = 「每轮输出了多少」事后查不到）；它已是定长 ≤32 条短对象，不占多少体积。
      ...(Array.isArray(deterministic.roundOutputTokens) && deterministic.roundOutputTokens.length > 0
        ? { roundOutputTokens: deterministic.roundOutputTokens.slice(-COMPACTION_STATS_STATE_LIMIT) }
        : {}),
      // issue #1091（M4）：装载集快照同样活过最后一级体积兜底——它丢了就等于「这个 run 装载过什么」
      // 事后查不到，而重建声明集需要它（轮记录上的逐轮增量仍是事实来源）。
      ...(Array.isArray(deterministic.loadedTools?.names) && deterministic.loadedTools.names.length > 0
        ? { loadedTools: deterministic.loadedTools }
        : {}),
      // issue #386 切片 3：最后一级体积兜底也**不许把配额丢掉**——丢掉就等于「状态被压小过一次」
      // 让同一个 run 又能领一份补跑（无界成本）。它只有一个布尔，留着不占体积。
      ...(deterministic.guardExtension === undefined
        ? {}
        : { guardExtension: deterministic.guardExtension }),
      // issue #930：上下文超窗自恢复的**一次性配额**，与 `guardExtension` 同一条纪律——
      // 「跑 → 崩 → resume 每次都能领一份 = 无界成本」。它不能靠 `compactionStats` 里那条
      // `trigger` 记录来推：那份列表是 32 条滚动窗口，32 次折叠之后那条记录会被挤掉，
      // 于是配额**静默重置**（copilot 验收点出来的）。
      ...(deterministic.contextWindowRecovery === undefined
        ? {}
        : { contextWindowRecovery: deterministic.contextWindowRecovery }),
      // issue #971 ④：折叠通道降级与 `guardExtension`/`contextWindowRecovery` 同一条纪律——
      // 最后一级体积兜底也不许丢（丢了这个布尔就「事后查不到」，等于「无 listener 时静默」）。
      ...(deterministic.storeFoldsChannelAbsent === true
        ? { storeFoldsChannelAbsent: true }
        : {}),
      // issue #971 终验：「宿主没实现」与「这次写不成」是两件事 ⇒ 各自一个键，同样只在发生时出现。
      ...(deterministic.storeFoldsChannelWriteFailed === true
        ? { storeFoldsChannelWriteFailed: true }
        : {}),
      termination: deterministic.termination ?? { reason: "running" },
      errors: deterministic.errors ?? {},
    },
    bounds: {
      maxSerializedBytes: RUN_STATE_MAX_SERIALIZED_BYTES,
      truncated: true,
      reason: "serialized_size",
    },
  };
}

export function validateRunState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return { ok: false, status: "state_unavailable", reason: "missing" };
  }
  if (state.stateStatus && state.stateStatus !== "available") {
    return {
      ok: false,
      status: "state_unavailable",
      reason: String(state.stateStatus),
    };
  }
  // stateAvailability records the current resume observation, not an intrinsic
  // property of the persisted data. Rejecting it here creates a ratchet where
  // one damaged resume makes every later resume reject the same state.
  if (state.schemaVersion !== RUN_STATE_SCHEMA_VERSION) {
    return { ok: false, status: "state_unavailable", reason: "unknown_schema" };
  }
  if (typeof state.runId !== "string"
    || !Number.isSafeInteger(state.stateVersion)
    || !Number.isSafeInteger(state.asOfRound)
    || !state.deterministic
    || typeof state.deterministic !== "object"
    || !state.deterministic.budget
    || !Array.isArray(state.deterministic.tools)
    || !Array.isArray(state.deterministic.filesWritten)
    || (state.deterministic.fileWritesBlind !== undefined
      && state.deterministic.fileWritesBlind !== true)
    || !state.deterministic.fold
    || !state.deterministic.termination
    || !state.deterministic.errors) {
    return { ok: false, status: "state_unavailable", reason: "missing_fields" };
  }
  // issue #315：`deterministic.compactionStatsWindow` 是**增量**字段——旧档没有它照旧可读
  // （不判坏档）；只有「有、但形状坏了」才判坏，免得拿半份窗口账去算削减。
  const compactionWindow = state.deterministic.compactionStatsWindow;
  if (compactionWindow !== undefined && !isValidCompactionStatsWindow(compactionWindow)) {
    return { ok: false, status: "state_unavailable", reason: "missing_fields" };
  }
  return { ok: true, status: "available", state };
}

/** 窗口账的形状校验：旧档缺这个字段是正常的（由调用方判 `undefined` 放过），不在这里当成缺字段。 */
function isValidCompactionStatsWindow(value) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Number.isSafeInteger(value.limit) && value.limit >= 0
    && Number.isSafeInteger(value.dropped) && value.dropped >= 0
    && Number.isSafeInteger(value.total) && value.total >= 0;
}

function renderLines(lines, budget = MAX_RENDERED_CHARS) {
  const marker = "[run state truncated]";
  const output = [];
  let length = 0;
  for (const line of lines) {
    const separator = output.length === 0 ? 0 : 1;
    if (length + separator + Array.from(line).length + 1 > budget) break;
    output.push(line);
    length += separator + Array.from(line).length;
  }
  if (output.length < lines.length) {
    while (output.length > 0
      && length + (output.length === 0 ? 0 : 1) + Array.from(marker).length
        > budget) {
      const removed = output.pop();
      length -= Array.from(removed).length + (output.length === 0 ? 0 : 1);
    }
    if (length + (output.length === 0 ? 0 : 1) + Array.from(marker).length
      <= budget) {
      output.push(marker);
    }
  }
  return output.join("\n").slice(0, budget);
}

/**
 * Build the engine-known half of a run state. Inputs are structured facts
 * collected by the loop; this function never inspects tool result prose.
 */
const RUN_STATE_MAX_UNPERSISTED_ITEMS = 10;

// 未落盘清单在 `state.json` 这条路径上的归一化口径（`deterministic.errors.unpersisted`，形状
// `{ count, items }`）。它**不是**错误对象上的形状：`persistence_failed` 的 `unpersisted` 是 #109
// 冻结的原始数组；已弃用的 `checkpoint_failed` 从 run snapshot 退役后不再发出。
function normalizeUnpersisted(value) {
  if (!Array.isArray(value) || value.length === 0) return { count: 0, items: [] };
  const items = value.slice(-RUN_STATE_MAX_UNPERSISTED_ITEMS).map((entry) => ({
    ts: safeText(entry?.ts, 32),
    kind: safeText(entry?.kind, 32),
    port: safeText(entry?.port, 32),
    operation: safeText(entry?.operation, 48),
    ...(entry?.phase === undefined ? {} : { phase: safeText(entry.phase, 32) }),
    fatal: entry?.fatal === true,
    ...(Number.isSafeInteger(entry?.repeat) && entry.repeat > 1 ? { repeat: entry.repeat } : {}),
    error: {
      name: safeText(entry?.error?.name, 40),
      message: safeText(entry?.error?.message, 240),
    },
  }));
  return { count: value.length, items };
}

/**
 * issue #437：`deterministic.roundOutputTokens` 的归一化（唯一口径）。
 * 只保留形状合法的条目（`round` / `outputTokens` 均为非负安全整数），按入参顺序取最后
 * `limit` 条（与 `compactionStats` 同一个定长窗口），输出固定为 `{ round, outputTokens }` 两键。
 * 非数组 / 空 ⇒ 空数组（调用方据此不写键）。
 */
function normalizeRoundOutputTokens(value, limit = COMPACTION_STATS_STATE_LIMIT) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => ({
      round: safeInteger(entry?.round),
      outputTokens: safeInteger(entry?.outputTokens),
    }))
    .slice(-limit);
}

/** issue #1091（M4）：已装载工具名集的定长窗口（与 `deterministic.tools` 的 16 项裁剪无关）。 */
const LOADED_TOOLS_STATE_LIMIT = 64;

/**
 * issue #1091（M4）：装载集快照的归一——去重、去空、字典序（稳定形状，不依赖宿主插入顺序），
 * 超窗只留前 N 个并**记账**（`total` / `omitted`），不静默丢名字。
 * @param {unknown} value
 * @returns {{ names: string[], total: number, omitted: number }}
 */
function normalizeLoadedTools(value) {
  const unique = [...new Set((Array.isArray(value) ? value : [])
    .filter((name) => typeof name === "string" && name.trim() !== "")
    .map((name) => name.trim()))].sort();
  const kept = unique.slice(0, LOADED_TOOLS_STATE_LIMIT);
  return { names: kept, total: unique.length, omitted: Math.max(0, unique.length - kept.length) };
}

/**
 * @param {{
 *   runId?: string,
 *   stateVersion?: number,
 *   rounds?: number,
 *   runRounds?: number,
 *   maxRounds?: number,
 *   lowBudgetPrompted?: boolean,
 *   toolStats?: any,
 *   filesWritten?: any,
 *   fileWritesBlind?: boolean,
 *   todo?: any,
 *   foldedRounds?: number,
 *   navigationRecords?: number,
 *   lastToolCall?: { summary?: string, streak?: number }|string,
 *   terminationReason?: string,
 *   toolErrorCount?: number,
 *   unpersisted?: any,
 *   compactionStats?: any,
 *   guardExtensionUsed?: boolean,
 *   contextWindowRecoveryUsed?: boolean,
 *   storeFoldsChannelAbsent?: boolean,
 *   storeFoldsChannelWriteFailed?: boolean,
 *   roundOutputTokens?: { round: number, outputTokens: number }[],
 *   boardEvents?: any,
 *   boardMaxTokens?: number,
 * }} [options]
 */
export function createDeterministicRunState({
  runId,
  stateVersion = 0,
  rounds = 0,
  runRounds,
  maxRounds = 0,
  lowBudgetPrompted = false,
  toolStats,
  filesWritten,
  fileWritesBlind = false,
  todo,
  foldedRounds = 0,
  navigationRecords = 0,
  // issue #608：最近一次工具调用（`{ summary, streak }`，见 `advanceLastToolCall`）。
  // 缺席 ⇒ 不写该键、也不渲染 `last=` 一格（旧档 / 未调过工具的 run 形状逐字不变）。
  lastToolCall,
  terminationReason = "running",
  toolErrorCount = 0,
  unpersisted,
  compactionStats,
  // issue #386 切片 3：guard 补跑的一次性配额。它**不是**「本次预算」类状态（那一类在 resume 时
  // 全部复位，见 `resume-manager.js` 的 `lowBudgetPrompted = false`）——它是**跨 resume 不许重置**
  // 的成本闸：否则「跑 → 崩 → resume」每次都领一份新配额 = 无界成本。
  guardExtensionUsed = false,
  // issue #930：上下文超窗自恢复的一次性配额（同上，跨 resume 不许重置）。
  contextWindowRecoveryUsed = false,
  // issue #971 ④：`store` 缺折叠通道（`appendFold`/`loadFolds`）的降级事实。与
  // `contextWindowRecoveryUsed` 同一条纪律：只在真的发生时才出现这个键（没发生过的 run
  // 的 state.json 逐字不变），且体积兜底也不丢它——因为它是「无 listener 时诊断仍不静默」的
  // 唯一落盘面。
  storeFoldsChannelAbsent = false,
  storeFoldsChannelWriteFailed = false,
  // issue #1257（评审五轮）：**事件水位**——本快照已收编到的事件最大序号（`{ [kind]: ordinal }`）。
  // 与快照同一个 JSON 原子落盘，读侧据此判「这条事件比快照新吗」
  // （`src/loop/run-state-events.js#applyRunStateEventsToResumeContext`）。缺席 ⇒ 旧档 / 没写过事件。
  eventsWatermark,
  // issue #1195：白板 token 上限（窗口派生）。不给 / 非法 ⇒ 退回旧常量 1500。
  boardMaxTokens,
  // 白板（第一刀）：`board` = 本 run 现状整块（已经过 `applyBoardUpdate` 定值，未再变）；
  // `boardEvents` = 拒收审计（`board_rejected` 事件列表）。两者缺席 ⇒ 不写键（旧 run 逐字不变）。
  board,
  boardEvents,
  // issue #437 观测面（纯加法）：**逐轮输出账** `{ round, outputTokens }[]`（每轮一条，同一轮重试/续写
  // 已累加到同一条）。落进 `deterministic.roundOutputTokens`，与 `compactionStats` 同一个定长窗口
  // （`COMPACTION_STATS_STATE_LIMIT` = 32，只留最后 32 条）；空/未给 ⇒ 不写键（旧 run 的 state.json 逐字不变）。
  // 存在的理由：此前逐轮输出只活在闭包 `roundUsage`（每轮清零）与轮记录 `record.usage` 里，**不进 run state**。
  roundOutputTokens,
  // issue #1091（M4，纯加法）：**已装载的 deferred 工具名集合快照**（`string[]`）。它与 `deterministic.tools`
  // **不是同一件事**：后者是「每个工具调了几次、失败几次」的**计数表**，且被 `compactStateForSize`
  // 裁到 16 项（`:294`）——拿它存装载集会静默丢名字。所以另开一个键，**不参与那条裁剪**。
  // 空 / 未给 ⇒ 不写键（没有 deferred 工具的 run 的 state.json 逐字不变）。
  // 事实来源仍是轮记录上的逐轮增量（`record.toolSurface`）；这里是**快照**，供宿主与 resume 直读。
  loadedTools,
} = {}) {
  const safeRounds = safeInteger(rounds);
  // 双计数器（issue #32 #8）：rounds = 会话累计身份轮号（跨 resume 单调递增）；
  // runRounds = 本次 runToolLoop 消耗的轮数（resume 后从 0 重算，缺省等于 rounds，
  // 保证非 resume 单段调用两者一致）；remainingRounds 以本次预算为准。
  const safeRunRounds = safeInteger(runRounds ?? safeRounds);
  const safeMaxRounds = safeInteger(maxRounds);
  const tools = normalizeCountMap(toolStats);
  const files = normalizeFiles(filesWritten);
  const normalizedLastToolCall = normalizeLastToolCall(lastToolCall);
  const normalizedTodo = normalizeTodo(todo);
  // issue #315：state.json 里只留最后 `COMPACTION_STATS_STATE_LIMIT` 条（体积约束），
  // 但窗口账必须与数组同时落盘：读者不读源码就知道「这份是尾巴、丢了几条、原本几条」。
  const compactionStatsTotal = Array.isArray(compactionStats) ? compactionStats.length : 0;
  const persistedCompactionStats = normalizeCompactionStats(compactionStats);
  // issue #437：逐轮输出账（定长窗口 32，同 `compactionStats`）。
  const persistedRoundOutputTokens = normalizeRoundOutputTokens(roundOutputTokens);
  const persistedLoadedTools = normalizeLoadedTools(loadedTools);
  const watermark = eventsWatermark;
  const state = {
    schemaVersion: RUN_STATE_SCHEMA_VERSION,
    runId: safeText(runId, 120),
    stateVersion: safeInteger(stateVersion),
    asOfRound: safeRounds,
    stateStatus: "available",
    deterministic: {
      budget: {
        rounds: safeRounds,
        runRounds: safeRunRounds,
        maxRounds: safeMaxRounds,
        remainingRounds: Math.max(0, safeMaxRounds - safeRunRounds),
        lowBudgetPrompted: lowBudgetPrompted === true,
      },
      tools: tools.items,
      filesWritten: files.items,
      ...(fileWritesBlind === true ? { fileWritesBlind: true } : {}),
      ...(normalizedLastToolCall === undefined ? {} : { lastToolCall: normalizedLastToolCall }),
      ...(normalizedTodo === undefined ? {} : { todo: normalizedTodo }),
      fold: {
        foldedRounds: safeInteger(foldedRounds),
        navigationRecords: safeInteger(navigationRecords),
      },
      // 白板（第一刀）：只在真非空且在限内时写（「无事实不写键」：显式清空 / 从未有板
      // ⇒ 键缺席 = 无板）。防御性再过一次上限：>1500 token 的板不写（宁可当没板，
      // 也不静默塑进上下文）。
      ...(typeof board === "string" && board !== ""
        && estimateTokens(board) <= boardMaxTokensFor(boardMaxTokens)
        ? { board }
        : {}),
      ...(Array.isArray(boardEvents) && boardEvents.length > 0
        ? { boardEvents: boardEvents.slice(-8) }
        : {}),
      compactionStats: persistedCompactionStats,
      // 只在本次 run 真的产出过统计时出现：0 条没有可截断的东西，缺席不是歧义
      // （旧版本落的 state 也没这个字段，读侧必须放过）。
      ...(compactionStatsTotal > 0
        ? {
          compactionStatsWindow: compactionStatsWindow(
            persistedCompactionStats.length,
            compactionStatsTotal,
            COMPACTION_STATS_STATE_LIMIT,
          ),
        }
        : {}),
      // issue #437 观测面：逐轮输出账只在**有内容时**写（空 ⇒ 不写键，旧 run 逐字不变）。
      ...(persistedRoundOutputTokens.length > 0
        ? { roundOutputTokens: persistedRoundOutputTokens }
        : {}),
      // issue #1091（M4）：已装载集快照（名字集，不是计数）。只在真装过东西时写。
      ...(persistedLoadedTools.names.length > 0
        ? {
          loadedTools: {
            names: persistedLoadedTools.names,
            total: persistedLoadedTools.total,
            ...(persistedLoadedTools.omitted > 0 ? { omitted: persistedLoadedTools.omitted } : {}),
          },
        }
        : {}),
      // issue #386 切片 3：**只在真的用过配额时才出现这个键**（未 opt-in / opt-in 但没补跑的 run
      // 的 state.json 与今天逐字一致，与 `compactionStatsWindow` 同一个「缺席不是歧义」口径）。
      ...(guardExtensionUsed === true ? { guardExtension: { used: true } } : {}),
      // issue #930：同上，只在真的用过时才出现这个键（没用过的 run 的 state.json 逐字不变）。
      ...(contextWindowRecoveryUsed === true ? { contextWindowRecovery: { used: true } } : {}),
      // issue #971 ④：折叠通道降级同样只在真的发生过时才出现（与上面两条同一个「缺席不是歧义」口径）。
      ...(storeFoldsChannelAbsent === true ? { storeFoldsChannelAbsent: true } : {}),
      // issue #971 终验：与上一条同族但**不是同一件事**（「宿主没实现」vs「这次写不成」）⇒ 独立键。
      ...(storeFoldsChannelWriteFailed === true ? { storeFoldsChannelWriteFailed: true } : {}),
      // issue #1257（评审五轮）：事件水位（本快照已收编到的事件最大序号，按 kind）。没写过事件
      // 就没有这个键 ⇒ 旧档 / 无 events 能力的宿主形状逐字不变。
      ...(watermark && typeof watermark === "object" && Object.keys(watermark).length > 0
        ? { eventsWatermark: watermark }
        : {}),
      termination: { reason: safeText(terminationReason, 48) || "running" },
      errors: {
        tool: safeInteger(toolErrorCount),
        // 保留旧持久化键以兼容已落盘形状；run snapshot 退役后它永远不增长。
        checkpoint: 0,
        // issue #109 修正 4：账单不只放内存——run 中途崩溃时 run-state 里也有账
        unpersisted: normalizeUnpersisted(unpersisted),
      },
    },
    bounds: {
      maxSerializedBytes: RUN_STATE_MAX_SERIALIZED_BYTES,
      truncated: tools.omitted > 0
        || files.omitted > 0
        || normalizedTodo?.truncated === true,
      ...(tools.omitted > 0 ? { omittedTools: tools.omitted } : {}),
      ...(files.omitted > 0 ? { omittedFiles: files.omitted } : {}),
      ...(normalizedTodo?.omitted > 0 ? { omittedTodoItems: normalizedTodo.omitted } : {}),
    },
  };
  return boundRunState(state);
}

export function withSemanticRunState(state, semantic) {
  const normalized = normalizeSemantic(semantic, state?.stateVersion ?? 0);
  return boundRunState({ ...state, semantic: normalized });
}

/**
 * 白板落地的**权威闸**（§3.7）：与上层 `fold-llm#decideBoard` 同一口径，但这一层是持久化前的
 * 最后一道，任何调用方都绕不过。返回 `{ board, rejected, event }`：
 *   · `board` = 要写进 `deterministic.board` 的最终值（拒收时为旧值）；
 *   · `rejected` / `event` = 仅在真拒收时在场（`board_rejected` 事件，理由进 `detail`）。
 * 没给（`board === undefined`）⇒ 保持旧值、不记事件（一个没提，一个有病）。
 *
 * @param {any} state 当前 run state（读 `deterministic.board` 作旧值）
 * @param {{ board?: string, boardMissing?: string, boardRejected?: string, boardMaxTokens?: number }} [patch]
 *   `boardMaxTokens`（issue #1195）：窗口派生的白板上限；不给 / 非法 ⇒ 退回旧常量 1500
 * @returns {{ board: string, rejected?: "over-limit" | "empty-over-nonempty", event?: { type: string, detail: string } }}
 */
export function applyBoardUpdate(state, { board, boardRejected, boardMaxTokens } = {}) {
  const prev = typeof state?.deterministic?.board === "string" ? state.deterministic.board : "";
  if (boardRejected === "over-limit" || boardRejected === "empty-over-nonempty") {
    return { board: prev, rejected: boardRejected, event: { type: "board_rejected", detail: boardRejected } };
  }
  if (board === undefined) return { board: prev };
  // 显式清空（`（空）` 标记解析成空串）⇒ 允许清空，哪怕旧板非空。
  if (board === "") return { board: "" };
  if (estimateTokens(board) > boardMaxTokensFor(boardMaxTokens)) {
    return { board: prev, rejected: "over-limit", event: { type: "board_rejected", detail: "over-limit" } };
  }
  return { board };
}

/**
 * 把白板渲染成**独立一段**（每轮整块注入进上下文）。与会话状态块分开算预算；
 * 无板（空 / 从未有）⇒ 空串（不注空段）。长度用 `estimateTokens` 同一把尺子卡的，
 * 渲染时再按字符上限兼一下（双保险；字符上限也跟 token 上限同源派生，见
 * {@link RUN_STATE_BOARD_MAX_RENDER_CHARS}）。
 *
 * @param {any} state
 * @param {{ boardMaxTokens?: number }} [options]
 *   `boardMaxTokens`（issue #1195，PR #1197 复审 B4）：窗口派生的白板上限；不给 / 非法 ⇒
 *   退回旧常量 1500（字符上限逐字还是 6000）。
 * @returns {string}
 */
export function renderRunStateBoard(state, { boardMaxTokens } = {}) {
  const board = state?.deterministic?.board;
  if (typeof board !== "string" || board === "") return "";
  const charLimit = Math.max(
    RUN_STATE_BOARD_MAX_RENDER_CHARS,
    boardMaxTokensFor(boardMaxTokens) * RUN_STATE_BOARD_CHARS_PER_TOKEN,
  );
  return `${BOARD_MARKER}\n${boundedMultilineText(board, charLimit)}`;
}

/**
 * 字符预算与 token 预算的换算因子（PR #1197 复审 B4）：`estimateTokens` 对 ASCII 是 ~3 字符
 * 一个 token，取 4 是宽裕上界——保证字符上限永远不会比 token 上限先卡住合规白板。
 */
const RUN_STATE_BOARD_CHARS_PER_TOKEN = 4;

/**
 * 渲染完整 run-state 块（确定性头 + semantic + 白板，`END_MARKER` 封尾）。
 *
 * @param {any} state
 * @param {{ boardMaxTokens?: number }} [options]
 *   `boardMaxTokens`（issue #1195，PR #1197 复审 B4）：窗口派生的白板上限，透传给
 *   {@link renderRunStateBoard} 定字符上限；不给 / 非法 ⇒ 退回旧常量 1500（字符上限 6000）。
 * @returns {string}
 */
export function renderRunState(state, options = {}) {
  const deterministic = state?.deterministic ?? {};
  const budget = deterministic.budget ?? {};
  const fold = deterministic.fold ?? {};
  const errors = deterministic.errors ?? {};
  const tools = (deterministic.tools ?? [])
    .slice(0, 8)
    .map((tool) => `${safeText(tool.name, 24)}=${safeInteger(tool.calls)}/${safeInteger(tool.failures)}`)
    .join(",");
  const files = (deterministic.filesWritten ?? [])
    .slice(-8)
    .map((file) => safeText(file, 50))
    .join(",");
  const lastToolCall = deterministic.lastToolCall;
  const lastToolCallCell = lastToolCall === undefined
    ? ""
    : ` last=${safeText(lastToolCall.summary, RUN_STATE_MAX_LAST_TOOL_CHARS)}`
      + (safeInteger(lastToolCall.streak, 1) > 1 ? `×${safeInteger(lastToolCall.streak, 1)}` : "");
  const todo = deterministic.todo?.items
    ?.slice(0, 6)
    .map((item) => `${safeText(item.id, 18)}:${safeText(item.status, 12)}`)
    .join(",");
  const compaction = deterministic.compactionStats ?? [];
  const compactionLayers = COMPACTION_LAYER_IDS
    .map((id) => {
      const totals = compaction.reduce((result, stat) => {
        const layer = stat?.layers?.[id];
        result.triggered += safeInteger(layer?.triggered);
        result.tokensSaved += safeInteger(layer?.tokensSaved);
        return result;
      }, { triggered: 0, tokensSaved: 0 });
      return `${id}=${totals.triggered}/${totals.tokensSaved}`;
    })
    .join(",");
  const semantic = state.semantic ?? { status: "absent" };
  // 预算行报本次会话的消耗（runRounds），resume 后与累计身份轮号不同时额外标出 session
  const renderedRunRounds = safeInteger(budget.runRounds ?? budget.rounds);
  const renderedSessionRounds = safeInteger(budget.rounds);
  const lines = [
    DETERMINISTIC_MARKER,
    `run=${safeText(state.runId, 48)} v=${safeInteger(state.stateVersion)} r=${renderedRunRounds}/${safeInteger(budget.maxRounds)} left=${safeInteger(budget.remainingRounds)} low=${budget.lowBudgetPrompted === true ? 1 : 0}${
      renderedRunRounds === renderedSessionRounds ? "" : ` session=${renderedSessionRounds}`
    }`,
    // issue #608：`last=` = 游标（最近一次不同入参的调用；同入参重调就长成 `×N`）。
    // 只加这一格，其余行一字不动；无调用时整格缺席（旧档 / 未调工具的 run 渲染逐字不变）。
    `tools=${tools || "-"} files=${files || "-"}${lastToolCallCell}`,
    `todo=${todo || safeText(deterministic.todo?.status, 16) || "-"} fold=${safeInteger(fold.foldedRounds)}/${safeInteger(fold.navigationRecords)}`,
    `compact=${compactionLayers || "-"}`,
    // `errors=tool/checkpoint/unpersisted` 中的 `checkpoint` 是模型可见文本（issue #83 保留旧名）。
    `termination=${safeText(deterministic.termination?.reason, 32) || "running"} errors=${safeInteger(errors.tool)}/${safeInteger(errors.checkpoint)}/${safeInteger(errors.unpersisted?.count)}`,
    SEMANTIC_MARKER,
    `status=${safeText(semantic.status, 16)} version=${semantic.semanticStateVersion ?? "-"}`,
    // ADR-015：semantic 文本多行渲染（宿主目录如 notes 小抄目录）；行数封顶防膨胀，
    // 但截断必须可见——模型要能知道目录条目不完整，而不是以为就这几条
    ...(semantic.text
      ? (() => {
          const lines = String(semantic.text).split("\n");
          const visible = lines.slice(0, SEMANTIC_RENDER_MAX_LINES);
          if (lines.length > SEMANTIC_RENDER_MAX_LINES) {
            visible.push(`... (semantic lines truncated: ${lines.length - SEMANTIC_RENDER_MAX_LINES} more)`);
          }
          return visible;
        })()
      : []),
  ];
  // 闭合标记必须存活：若把它当作 lines 的最后一行，超预算时会被截掉，
  // upsertRunStateInMessages 的替换正则（要求 END_MARKER 收尾）就匹配不到旧块。
  // 为它预留空间、渲染后永远追加。
  // 白板整块注入：走**独立**预算（不挤占确定性块的 1600 字符），且刻意留在
  // DETERMINISTIC_MARKER..END_MARKER 这一段之内 ⇒ `upsertRunStateInMessages` 每轮整块替换它，
  // 不会在持久消息里堆叠出多份白板。
  const boardBlock = renderRunStateBoard(state, options);
  const core = renderLines(lines, MAX_RENDERED_CHARS - END_MARKER.length - 1);
  const withBoard = boardBlock === "" ? core : `${core}\n${boardBlock}`;
  return `${withBoard}\n${END_MARKER}`;
}

function runStateBlockPattern() {
  const escape = (value) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `\\n?${escape(DETERMINISTIC_MARKER)}[\\s\\S]*?${escape(END_MARKER)}\\n?`,
    "gu",
  );
}

/**
 * run-state 块只挂在「宿主/引擎对话内容」的两种角色上（`user` 与 `system`）：
 * `summaryRole: "system"` 时历史块是 system 消息，run-state/白板块也必须能锚进去；
 * 绝不放宽到 `assistant`/`tool`。
 */
function isRunStateCarrierRole(/** @type {unknown} */ role) {
  return role === "user" || role === "system";
}

function blocksForMessage(message) {
  if (typeof message?.content === "string") {
    return [{ type: "text", text: message.content }];
  }
  return Array.isArray(message?.content) ? message.content : [];
}

/**
 * Replace the single run-state block in a message list. This is deliberately
 * marker-based so repeated folds and resume cannot append duplicate state.
 */
export function upsertRunStateInMessages(messages, rendered) {
  if (!Array.isArray(messages) || typeof rendered !== "string" || rendered === "") {
    return messages;
  }
  const updated = messages.map((message) => {
    if (!message || !isRunStateCarrierRole(message.role)) return message;
    const content = typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message.content) ? message.content : [];
    let replaced = false;
    const nextContent = content.map((block) => {
      if (block?.type !== "text" || !runStateBlockPattern().test(String(block.text ?? ""))) {
        return block;
      }
      replaced = true;
      return { ...block, text: String(block.text).replace(runStateBlockPattern(), `\n${rendered}\n`) };
    });
    if (!replaced) return message;
    return {
      ...message,
      content: typeof message.content === "string" ? nextContent[0].text : nextContent,
    };
  });
  if (updated.some((message, index) => message !== messages[index])) return updated;

  const index = updated.findLastIndex((message) => (
    isRunStateCarrierRole(message?.role)
      && blocksForMessage(message).some((block) => (
        block?.type === "text" && isRunStateAnchorText(String(block.text ?? ""))
      ))
  ));
  if (index < 0) return updated;
  const message = updated[index];
  const content = typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : Array.isArray(message.content) ? message.content : [];
  const stateBlockIndex = content.findIndex((block) => (
    block?.type === "text" && isRunStateAnchorText(String(block.text ?? ""))
  ));
  if (stateBlockIndex < 0) return updated;
  const stateBlock = content[stateBlockIndex];
  const anchorText = String(stateBlock.text ?? "");
  const nextContent = content.slice();
  if (anchorText.startsWith(HISTORY_BLOCK_ANCHOR)) {
    // 历史块的身份就是 `startsWith(HISTORY_BLOCK_PREFIX)`（下一折的剥块、宿主所有权判定都读它）：
    // 把 run-state 文本拼进同一块会让历史块失去身份 ⇒ 前置**一个新的正文块**，历史块逐字不动。
    nextContent.splice(stateBlockIndex, 0, { type: "text", text: rendered });
  } else {
    nextContent[stateBlockIndex] = {
      ...stateBlock,
      text: `${rendered}\n${stateBlock.text}`,
    };
  }
  updated[index] = {
    ...message,
    content: typeof message.content === "string" && nextContent.length === 1
      ? String(nextContent[0]?.text ?? "")
      : nextContent,
  };
  return updated;
}

/**
 * Append the run-state block to **this provider request view only** (never to the persistent
 * messages); appending at the tail keeps the original prefix intact so the prefix cache never
 * goes stale.
 *
 * issue #548 — **the one shape where the append must not happen**: a view whose tail is an
 * assistant message carrying `tool_use` blocks that have no `tool_result` yet. That shape is
 * *deliberately* allowed on the `max_tokens` continuation route (`allowPendingToolUse: true`, the
 * only such call site in the tree, `src/loop/orchestrator.js`), so the append is the intruder, not
 * the shape: a bare `user` text message right behind a dangling `tool_use` breaks the pairing, the
 * request-view guard (`src/loop/request-user-view.js`) can no longer pass the view through and
 * falls back to `preserved_latest_user_turn` — which keeps **only the latest user turn**, i.e. the
 * whole context of the request is dropped (`count=1`).
 *
 * Why skip instead of settling the dangling call first (the discipline the *control-text* injection
 * sites follow, `#393`/`#394`): a synthetic `[erix] This tool call was never executed` result would
 * be a **false fact** here — on a `max_tokens` continuation that call is executed right after the
 * continuation finishes. Settling would also need a third settlement implementation (or an `async`
 * public function), which `#394`'s structural criterion forbids.
 *
 * Skipping costs one round of run-state visibility; the alternative costs the entire history. The
 * predicate is the shared read-side entry `pendingTailToolUses` (`src/loop/pending-tool-result.js`,
 * the same pairing rule as `validateMessages`) — never a second copy of the pairing logic.
 *
 * @param {any[]} messages
 * @param {string} [rendered]
 * @returns {any[]}
 */
export function appendRunStateToRequestView(messages, rendered) {
  if (!Array.isArray(messages) || typeof rendered !== "string" || rendered === "") {
    return messages;
  }
  if (pendingTailToolUses(messages).length > 0) return messages;
  return [
    ...messages,
    { role: "user", content: [{ type: "text", text: rendered }] },
  ];
}

export const RUN_STATE_MAX_CHARS = MAX_RENDERED_CHARS;
