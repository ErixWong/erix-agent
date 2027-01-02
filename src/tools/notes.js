import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

import {
  createFileNotesStore,
  assertNotesStore,
  normalizeNoteRecord,
  NotesStoreError,
} from "../store/notes.js";
import { createToolRegistry } from "./registry.js";
import { createScene } from "./scene.js";

export const MAX_CONTENT_LENGTH = 4000;
/**
 * @deprecated issue #429: removed in 0.31 — no in-tree replacement; the
 *   constant is not wired into any tool schema (the `content` limit is
 *   `MAX_CONTENT_LENGTH`), so nothing in-tree can be migrated to it.
 */
export const NOTE_VALUE_MAX_CHARS = 256;
// issue #570：目录行（renderNotesDirectory）一直读 current.summary，但工具面从来没有
// 写入口——读侧有槽、写侧无门，经工具面写出的记录只能退化成「正文首行截 60 字符」。
// summary 是「一行主题」，只服务目录/清单的展示；120 是写侧形状约束（比目录的 60
// 字符窗口宽，比 content 的 4000 窄得多），不是目录窗口。
export const MAX_SUMMARY_LENGTH = 120;
const MAX_SUPERSEDED = 3;
const MISSING_NEXT = "该 key 从未记录（never recorded）；未记录、不可恢复；不得重跑命令、不得凭记忆给值";
let clock = () => Date.now();

function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 24);
}

function now() {
  return new Date(clock()).toISOString();
}

/**
 * @deprecated issue #429: removed in 0.31 — no in-tree replacement; there is no
 *   supported clock-injection seam on the public surface (only the notes tests
 *   drive this hook).
 */
export function setNotesClock(nextClock) {
  if (typeof nextClock !== "function") throw new TypeError("nextClock must be a function");
  const previous = clock;
  clock = nextClock;
  return () => {
    clock = previous;
  };
}

/**
 * Resolve the notes root directory the same way everywhere (factory default,
 * assembly root, standalone tool fallback): explicit host value first, then
 * ERIX_NOTES_DIR, then ~/.erix/notes.
 */
export function resolveNotesDir(notesDir) {
  return notesDir ?? process.env.ERIX_NOTES_DIR ?? path.join(homedir(), ".erix", "notes");
}

/**
 * issue #1321（P1）：**引擎侧注入的 scope 走专属 Symbol 键**，不再占用模型可见的 `__erix` 字符串键。
 *
 * 为什么要换通道：`injectedNotesDir` / `injectedNotesStore` 直读 `input.__erix`，而 `__erix` 是普通
 * 字符串键——模型只要在工具入参里拼一个 `__erix: { notesDir, notesStore }` 就能把笔记写到宿主任意
 * 目录，或塞进一个自定义 store 让工具去调它送进来的函数。Symbol 键不进 JSON / `Object.keys`，
 * 经 JSON 往返的模型入参**造不出它** ⇒ 引擎在场的路径上 scope 只能来自引擎注入；schema 校验也因此
 * 不必再为 `__erix` 开例外（notes 的 registry / scene 不再声明 `internalInputFields: ["__erix"]`）。
 *
 * `input.__erix` 仍是**宿主直调独立执行器**（`import { note_take } from "erix-agent"`）的既有 seam
 * （契约见 docs/host-consumer-contract）：只在**没有**引擎注入时兜底，引擎注入在场时优先且不回看。
 * @type {symbol}
 */
const ERIX_ENGINE_SCOPE = Symbol("erixNotesEngineScope");

/**
 * 本次调用的 scope：引擎注入（Symbol 键，模型不可伪造）优先；无注入 ⇒ 退回宿主直调时的 `__erix`。
 * @param {any} input
 * @returns {any}
 */
function notesScope(input) {
  const injected = input?.[ERIX_ENGINE_SCOPE];
  if (injected && typeof injected === "object" && !Array.isArray(injected)) return injected;
  return input?.__erix;
}

function injectedNotesDir(input) {
  const value = notesScope(input)?.notesDir;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function notesRoot(input) {
  return path.resolve(resolveNotesDir(injectedNotesDir(input)));
}

function injectedNotesStore(input) {
  const store = notesScope(input)?.notesStore;
  return store
    && typeof store.write === "function"
    && typeof store.read === "function"
    && typeof store.list === "function"
    && typeof store.complete === "function"
    && typeof store.revoke === "function"
    && typeof store.purge === "function"
    ? store
    : undefined;
}

function notesStoreFor(input) {
  return injectedNotesStore(input) ?? createFileNotesStore({
    dir: notesRoot(input),
    clock: () => clock(),
  });
}

function storeRequest(input, key) {
  return {
    scope: "run",
    scopeRef: currentScopeRef(input),
    ...(key === undefined ? {} : { key }),
  };
}

function injectedScopeRef(input) {
  const erix = notesScope(input);
  if (typeof erix === "string" && erix.trim()) return erix.trim();
  if (!erix || typeof erix !== "object" || Array.isArray(erix)) return undefined;
  const scope = erix.scope && typeof erix.scope === "object" ? erix.scope : undefined;
  const value = erix.runId
    ?? erix.scopeRef
    ?? (typeof erix.scope === "string" ? erix.scope : undefined)
    ?? scope?.runId
    ?? scope?.scopeRef
    ?? scope?.ref
    ?? scope?.id;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function currentScopeRef(input) {
  const explicit = injectedScopeRef(input);
  if (explicit) return explicit;
  const cwd = process.cwd();
  return `${path.basename(cwd) || "root"}-${digest(cwd).slice(0, 8)}`;
}

function json(value) {
  return JSON.stringify(value);
}

function missing(key) {
  return json({ status: "missing", key, next: MISSING_NEXT });
}

function invalid(key, reason) {
  return json({
    status: "invalid",
    ...(key === undefined ? {} : { key }),
    reason,
    next: "请修正输入或检查笔记存储后重试",
  });
}

/**
 * issue #1327（P2）：store 的原始错误文本**不逐字回给模型**。
 *
 * `src/store/notes.js` 抛的 `NotesStoreError` 文案里嵌着宿主绝对路径（
 * `拒绝使用符号链接目录：/home/<user>/.erix/notes/run/<id>`、`笔记路径不是普通文件：…`），
 * 旧写法 `invalid(key, error?.message ?? String(error))` 把这些直接回显 ⇒ 宿主的目录布局、
 * 用户名与磁盘结构泄进模型上下文，而且同一事实的文案随宿主而变，模型拿它什么都做不了。
 *
 * 口径：**错误码 + 路径打码后的文案**。码（`unsafe_path` / `invalid_record` …，见
 * `NotesStoreError.code`）机器可判；非 `NotesStoreError`（宿主自研 store 抛的普通 Error）
 * 无码 ⇒ 归 `store_error`。文案保留可读部分，但把绝对路径换成 `<path>`。
 * @param {any} error
 * @returns {string}
 */
function storeErrorReason(error) {
  const code = typeof error?.code === "string" && error.code !== "" ? error.code : "store_error";
  const raw = typeof error?.message === "string" && error.message !== ""
    ? String(error.message)
    : String(error);
  return `${code}：${scrubHostPaths(raw)}`;
}

/**
 * 把文本里的绝对路径打码成 `<path>`。
 * 两道：① 已知宿主根目录（homedir / cwd）整串替换——连不带前导 `/` 的后缀也打掉；
 * ② 通用形状：边界（行首/空白/引号/全形冒号/开括号）后紧跟 `/…` 或 `C:\…` 的一串。
 * 不碰 URL（`https://x/y` 的前导是 ASCII 冒号，不在边界集里）也不碰 `read/write` 这类词内斜杠。
 * `(` 一律是边界（**包括** `](` 形态）—— 宁可把 Markdown 链接打坏，不可漏路径；取舍见下方注释。
 * @param {string} text
 * @returns {string}
 */
function scrubHostPaths(text) {
  let out = String(text);
  for (const root of [homedir(), process.cwd()]) {
    if (typeof root === "string" && root.length > 1) out = out.split(root).join("<path>");
  }
  // issue #1327 复审（major）：边界集里原本只有全角括号，没有 ASCII `(` / `[` / `{` ⇒
  // `failed (/srv/tenant/db)` 这类文案里的路径根本进不了打码分支（路径又不在 home/cwd 下时
  // 连根替换也拦不住）。边界集补上 ASCII 开括号与常见的 `,;=`（英文文案里路径前面常是它们）。
  //
  // issue #1327 复审三轮（minor）曾把 `(` 拆出字符类、用 `(?<!\])\()` 放过 Markdown 链接
  // （`[guide](/docs/setup)`）；**四轮复审撤回了那个例外**：它挡不住 `[mount](/srv/tenant/db)`
  // 这种把**真的宿主绝对路径**包成链接目标的形状（`](` 后面的绝对路径一律不打码）。
  // 取舍：**宁可把链接打坏，不可漏路径**——错误文案里的站内链接被打成 `[guide](<path>)` 只是可读性损失，
  // 漏一个 `/srv/tenant/db` 是泄漏。要区分两者只能靠猜语义（路径形状里没有可机械判定的信号）。
  // 真正的宿主根目录仍由①（homedir/cwd 整串替换）兜底。
  return out.replace(
    /(^|[\s"'`：（【\[{,;=(])((?:[A-Za-z]:[\\/]|\/)[^\s"'`)）】\]]*)/g,
    (_all, lead) => `${lead}<path>`,
  );
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stable(item)]),
    );
  }
  return value;
}

function canonical(value) {
  return JSON.stringify(stable(value));
}

// breaking（issue #67 PR 3）：schema 收敛为 run-only；project/user 直接
// invalid（提示「当前仅支持 run 作用域」），不再是「暂不支持」的将来 API 表面。
function validateScope(input) {
  const scope = input?.scope ?? "run";
  return scope === "run" ? "run" : null;
}

function validateKey(input) {
  return typeof input?.key === "string" && input.key.length > 0 ? input.key : null;
}

function contentProvided(input) {
  return input?.content !== undefined && input?.content !== null;
}

// summary 显式给了（含给了非字符串，交给校验报 invalid）。
function summarySupplied(input) {
  return input?.summary !== undefined && input?.summary !== null;
}

// 真正要落盘的 summary：空白串按「未提供」处理——写进去会让目录行变成空白
//（renderNotesDirectory 用 `??` 兜底，不吃空串），而「不传 summary 时不得写入
// summary 键」这条老记录形状约束必须逐字成立。
function summaryProvided(input) {
  return summarySupplied(input)
    && typeof input.summary === "string"
    && input.summary.trim() !== "";
}

function artifactProvided(input) {
  return input?.artifactRef !== undefined
    && input?.artifactRef !== null
    && !(typeof input.artifactRef === "string" && input.artifactRef.length === 0);
}

function normalizeTags(tags) {
  if (tags === undefined) return [];
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) return null;
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
}

function normalizeRelevance(value, fallback = 0.5) {
  if (value === undefined) return fallback;
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function payloadOf(entry) {
  if (!entry || typeof entry !== "object") return {};
  return {
    ...(entry.content !== undefined ? { content: entry.content } : {}),
    ...(entry.artifactRef !== undefined ? { artifactRef: entry.artifactRef } : {}),
    // issue #570：current 与每一条 superseded 都要带 summary（note_read 的
    // current/superseded 投影都经这里，缺了就等于读侧又少一格）。
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
  };
}

function currentEntry(payload, provenance, timestamp) {
  return { ...payload, provenance, ts: timestamp };
}

function publicEntry(entry, { invalid: markInvalid = false } = {}) {
  if (!entry || typeof entry !== "object") return null;
  return {
    ...payloadOf(entry),
    ...(entry.provenance === undefined ? {} : { provenance: entry.provenance }),
    ...(entry.ts === undefined ? {} : { ts: entry.ts }),
    ...(markInvalid || entry.invalid === true ? { invalid: true } : {}),
  };
}

function validateInput(input) {
  const scope = validateScope(input);
  const key = validateKey(input);
  if (!scope) return { error: invalid(key, "当前仅支持 run 作用域（scope 仅接受 run）") };
  if (!key) return { error: invalid(key, "key 必须是非空字符串") };
  if (contentProvided(input) && typeof input.content !== "string") {
    return { error: invalid(key, "content 必须是字符串") };
  }
  if (contentProvided(input) && input.content.length > MAX_CONTENT_LENGTH) {
    return { error: invalid(key, `content 不得超过 ${MAX_CONTENT_LENGTH} 个字符`) };
  }
  if (summarySupplied(input) && typeof input.summary !== "string") {
    return { error: invalid(key, "summary 必须是字符串") };
  }
  // 越界按既有 invalid() 口径报错（不抛异常、不静默截断）：静默截断会让模型以为
  // 主题写全了，而目录里看到的已经是被切过的另一句话。
  if (summaryProvided(input) && input.summary.length > MAX_SUMMARY_LENGTH) {
    return { error: invalid(key, `summary 不得超过 ${MAX_SUMMARY_LENGTH} 个字符`) };
  }
  if (!contentProvided(input) && !artifactProvided(input)) {
    return { error: invalid(key, "content 与 artifactRef 至少提供一个") };
  }
  const tags = normalizeTags(input.tags);
  if (tags === null) return { error: invalid(key, "tags 必须是字符串数组") };
  const relevance = input.relevance === undefined
    ? undefined
    : normalizeRelevance(input.relevance);
  if (relevance === null) return { error: invalid(key, "relevance 必须是 0 到 1 之间的数字") };
  if (input.pinned !== undefined && typeof input.pinned !== "boolean") {
    return { error: invalid(key, "pinned 必须是布尔值") };
  }
  if (
    input.provenance !== undefined
    && (!input.provenance || typeof input.provenance !== "object" || Array.isArray(input.provenance))
  ) {
    return { error: invalid(key, "provenance 必须是对象") };
  }
  return { scope, key, tags, relevance };
}

// ADR-016：auto-capture 桥退役，写入口只剩 agent 源（note_take）。
async function writeNote(input = {}) {
  const checked = validateInput(input);
  if (checked.error) return checked.error;
  const { key, tags, relevance } = checked;
  let payload;
  try {
    payload = {
      ...(contentProvided(input) ? { content: input.content } : {}),
      ...(artifactProvided(input) ? { artifactRef: input.artifactRef } : {}),
      // 未提供时不写这个键（老记录形状逐字不变）；同 key 更新时旧 summary
      // 随旧 current 一起进 superseded（见下方 superseded 链）。
      ...(summaryProvided(input) ? { summary: input.summary } : {}),
    };
    canonical(payload);
  } catch {
    return invalid(key, "artifactRef 必须可序列化为 JSON");
  }
  const store = notesStoreFor(input);
  let old;
  try {
    old = await store.read(storeRequest(input, key));
  } catch (error) {
    // issue #1327：不回 store 的原始文案（里面嵌着宿主绝对路径）。
    return invalid(key, storeErrorReason(error));
  }
  const timestamp = now();
  const supplied = input.provenance ?? {};
  const provenance = {
    source: "agent",
    // issue #1322（P1）：`verified` 是「这条正文经独立核验」的**引擎侧**判据，不接受模型自证。
    // 旧写法 `supplied.verified ?? contentProvided(input)`：模型在 `provenance` 里写一句
    // `verified: true` 就能把未经核验的正文标成已核验（下游与宿主据此可免重读），而工具根本没
    // 做任何验证。现在模型给的 `verified` 一律忽略，只由引擎侧判据决定（与旧缺省同一口径：
    // 带正文即已落盘的内容；artifact-only 不算）。`source` 不接模型值（上方写死 "agent"）同理。
    verified: contentProvided(input),
    ...(supplied.toolUseId === undefined ? {} : { toolUseId: supplied.toolUseId }),
    ...(supplied.round === undefined ? {} : { round: supplied.round }),
    ts: timestamp,
  };
  const superseded = old
    ? [
        ...old.superseded.map((entry) => publicEntry(entry, { invalid: true })),
        publicEntry(old.current, { invalid: true }),
      ]
    : [];
  const retained = superseded.slice(-MAX_SUPERSEDED);
  const folded = (old?.folded ?? 0) + Math.max(0, superseded.length - MAX_SUPERSEDED);
  const record = {
    key,
    scope: "run",
    scopeRef: currentScopeRef(input),
    current: currentEntry(payload, provenance, timestamp),
    superseded: retained,
    folded,
    pinned: input.pinned ?? old?.pinned ?? false,
    tags: input.tags === undefined ? (old?.tags ?? tags) : tags,
    relevance: relevance ?? old?.relevance ?? 0.5,
    state: "active",
    created_at: old?.created_at ?? timestamp,
    updated_at: timestamp,
    // expires_at 已退役（ADR-018 D7）：0.12.0 起不再写入/透传——清理只看
    // scope 级 mtime，该字段是历史遗留，随 revive 覆写自然消失。
    ...(old?.state === "revoked" ? { revived_at: timestamp } : {}),
  };
  try {
    await store.write({
      ...storeRequest(input, key),
      record,
    });
  } catch (error) {
    // issue #1327 复审（major）：旧写法只按 `error?.name === "NotesStoreError"` 分流，其余错误
    // `throw error` 原样上抛；而工具执行层（`run-snapshot-executor.js`）会把 `error.message` 放进
    // **模型可见结果** ⇒ store 的普通 `Error`（文案里嵌着宿主绝对路径）照样泄漏。
    // 口径与写入路径上其它 catch（read/revoke/list）一致：**任何** store 错误都走
    // `storeErrorReason(error)`（内部已 `scrubHostPaths`，无码 ⇒ `store_error` 前缀）。
    return invalid(key, storeErrorReason(error));
  }
  return json({
    status: "found",
    action: old ? "updated" : "saved",
    key,
    scope: "run",
    folded,
    superseded: retained.length,
    pinned: record.pinned,
    next: "已保存；后续需要该值时先用 note_read 精确读取",
  });
}

export async function note_take(input = {}) {
  return writeNote(input);
}

function noteReadValue(record) {
  const current = record.current;
  const response = {
    status: "found",
    key: record.key,
    state: record.state,
    pinned: record.pinned,
    tags: record.tags,
    folded: record.folded,
    current: publicEntry(current),
    superseded: record.superseded.map((entry) => publicEntry(entry, { invalid: true })),
    provenance: current.provenance,
    next: "已找到当前记录；superseded 条目已作废，不得当作当前值使用",
  };
  if (current.content !== undefined) response.value = current.content;
  if (current.artifactRef !== undefined) response.artifactRef = current.artifactRef;
  if (current.content === undefined && current.artifactRef !== undefined) {
    const archivePath = typeof current.artifactRef.archivePath === "string"
      ? current.artifactRef.archivePath
      : "<artifactRef.archivePath>";
    response.next = `当前值是 artifactRef；读取 ${archivePath} 的 locator 后核对。superseded 条目已作废，不得当作当前值使用`;
  }
  return response;
}

export async function note_read(input = {}) {
  const scope = validateScope(input);
  const key = validateKey(input);
  if (!scope) return invalid(key, "当前仅支持 run 作用域（scope 仅接受 run）");
  if (!key) return invalid(key, "key 必须是非空字符串");
  let record;
  try {
    record = await notesStoreFor(input).read(storeRequest(input, key));
  } catch (error) {
    return invalid(key, storeErrorReason(error));
  }
  if (!record) return missing(key);
  // 注入 store 不经过 file adapter 的 readRecord 统一出口：防御性 normalize。
  record = normalizeNoteRecord(record, { key });
  if (record.state === "revoked") {
    return json({
      status: "revoked",
      key,
      folded: record.folded,
      superseded: record.superseded.map((entry) => publicEntry(entry, { invalid: true })),
      next: "该记录已撤销；不得把它当作当前值",
    });
  }
  return json(noteReadValue(record));
}

function listEntry(record) {
  const current = record.current;
  return {
    key: record.key,
    tags: record.tags,
    pinned: record.pinned,
    state: record.state,
    folded: record.folded,
    superseded: record.superseded.length,
    hasContent: typeof current.content === "string",
    hasArtifactRef: current.artifactRef !== undefined,
    // issue #570：清单条目带 summary（缺失时不写这个键，形状与旧输出一致）。
    ...(current?.summary !== undefined ? { summary: current.summary } : {}),
    updated_at: record.updated_at,
    relevance: Number.isFinite(record.relevance) ? record.relevance : 0.5,
    source: current?.provenance?.source === "auto" ? "auto" : "agent",
  };
}

export async function note_list(input = {}) {
  const scope = validateScope(input);
  if (!scope) return invalid(undefined, "当前仅支持 run 作用域（scope 仅接受 run）");
  if (input.tag !== undefined && typeof input.tag !== "string") {
    return invalid(undefined, "tag 必须是字符串");
  }
  // source/minRelevance 过滤参数已随 schema 瘦身移除（ADR-018 D7）：模型侧
  // 几乎不用；store 层 filters 能力保留（内部消费方/远程 store 契约完整性）。
  // 过滤与排序全部下沉 store（本地不再全量排序、不再裸调 localeCompare）。
  const filters = {};
  if (input.includeInactive !== true) filters.state = "active";
  if (input.tag !== undefined) filters.tag = input.tag;
  let records;
  try {
    // 无 limit/游标协议（ADR-018 D3 决策反转）：始终返回该 scope 全部匹配
    // 记录——实测单 run 平均约 2 条、峰值 9 条笔记，LLM 完全可应对。
    records = await notesStoreFor(input).list({
      ...storeRequest(input),
      filters,
      sort: "relevance",
    });
  } catch (error) {
    return invalid(undefined, storeErrorReason(error));
  }
  // 注入 store 的记录缺时间字段时 normalize 兜底（排序/展示不崩）。
  const notes = records.map((record) => listEntry(normalizeNoteRecord(record)));
  return json({
    status: "found",
    count: notes.length,
    notes,
    next: "清单仅含当前记录元数据；需要具体值时用 note_read 精确读取",
  });
}

export async function note_forget(input = {}) {
  const scope = validateScope(input);
  const key = validateKey(input);
  if (!scope) return invalid(key, "当前仅支持 run 作用域（scope 仅接受 run）");
  if (!key) return invalid(key, "key 必须是非空字符串");
  const store = notesStoreFor(input);
  let record;
  try {
    record = await store.read(storeRequest(input, key));
  } catch (error) {
    return invalid(key, storeErrorReason(error));
  }
  if (!record) return missing(key);
  if (record.state === "revoked") return json({ status: "revoked", key });
  try {
    // forget = 经 store.revoke 写墓碑（不再读后自写，撤销语义单一来源）。
    const result = await store.revoke(storeRequest(input, key));
    if (result.status === "missing") return missing(key);
  } catch (error) {
    return invalid(key, storeErrorReason(error));
  }
  return json({ status: "revoked", key, next: "已写入撤销墓碑；历史 current 与 superseded 均不可作为当前值" });
}

export async function completeRun(input = {}) {
  return notesStoreFor(input).complete(storeRequest(input));
}

const TOOL_DEFINITIONS = [
  {
    name: "note_take",
    description: "记录 run 作用域的事实、具体值或 artifact 引用；旧 current 会保留为已作废的 superseded。when-to-use：产生后续还要用的关键事实、一次性值或决策时调用；key 保持稳定可复用，content 写具体值而不是大段原文。笔记只是摘要——没记过的原文细节若工具面上有 recall_read，可回账本检索。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        content: { type: "string", maxLength: MAX_CONTENT_LENGTH },
        // issue #570：目录读 current.summary，工具面必须有写入口（≤120）。
        summary: { type: "string", maxLength: MAX_SUMMARY_LENGTH },
        // issue #1099 收尾：这里原来是 `{}`（任何类型都没声明）——与 `scene_tools.scene` 同类的坑：
        // 模型拿到无形状的属性会自己发明形状。写入侧读的是 `.archivePath`（见 note_read 的 next 文案），
        // 所以就是对象；内部字段由归档器决定，这里不收紧。
        artifactRef: {
          // 实现（`artifactProvided`）接受**任意可 JSON 序列化的值**，读侧只认 `.archivePath`。
          // 所以 schema 不收紧成 object（那会把宿主传字符串路径挡在模型侧），只把两种常见形状说清。
          anyOf: [{ type: "object" }, { type: "string" }],
          description: "归档引用（形如 { archivePath, locator? }，或归档路径字符串），与 content 至少给一个",
        },
        scope: { type: "string", enum: ["run"], default: "run" },
        tags: { type: "array", items: { type: "string" } },
        relevance: { type: "number", minimum: 0, maximum: 1 },
        pinned: { type: "boolean" },
        provenance: { type: "object" },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "note_read",
    description: "按精确 key 读取 current，并返回已作废的 superseded 与 folded。when-to-use：上下文被折叠时先 note_list，再 note_read key=...；不要遍历归档目录凭记忆补值。笔记是摘要——没记过的原文细节若工具面上有 recall_read，可用它回账本逐字检索。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        scope: { type: "string", enum: ["run"], default: "run" },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
  {
    name: "note_list",
    description: "列出 run 作用域笔记的 key、标签和 current 元数据（全部 active 记录，不返回完整内容）。when-to-use：上下文被折叠时先 note_list，再 note_read key=...；结果过多时用 tag 过滤；不要遍历归档目录凭记忆补值。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["run"], default: "run" },
        tag: { type: "string" },
        includeInactive: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: "note_forget",
    description: "撤销一个 run 作用域笔记并保留墓碑。when-to-use：值已失效或写错、必须明确撤销时调用；撤销后历史 current 与 superseded 均不可作为当前值。",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        scope: { type: "string", enum: ["run"], default: "run" },
      },
      required: ["key"],
      additionalProperties: false,
    },
  },
];

const TOOL_EXECUTORS = {
  note_take,
  note_read,
  note_list,
  note_forget,
};

// ADR-015：notes 小抄目录语义——仅 active、最多 20 条、pinned 优先后按 updated_at 排序，
// 以 state.stateVersion 作版本（否则被判 stale）。list 失败或全空返回 undefined（不装懂）。
function renderNotesDirectory(records, state) {
  if (!Array.isArray(records)) return undefined;
  const entries = records
    .filter((record) => record?.state === "active"
      && typeof record?.key === "string" && record.key !== "")
    .sort((a, b) => (
      (b?.pinned === true ? 1 : 0) - (a?.pinned === true ? 1 : 0)
      || String(b?.updated_at ?? "").localeCompare(String(a?.updated_at ?? ""))
    ))
    .slice(0, 20);
  if (entries.length === 0) return undefined;
  const summaryOf = (record) => {
    const current = record.current;
    const raw = typeof current === "string"
      ? current
      : String(current?.summary ?? current?.content ?? "");
    const firstLine = raw.split("\n")[0]?.trim() ?? "";
    if (firstLine !== "") {
      return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
    }
    // artifact-only（无 content）条目不留空摘要，渲染占位标记。
    return current?.artifactRef !== undefined ? "artifact 引用" : "";
  };
  const lines = entries.map((record) => {
    // source 与 note_list 一致从 current.provenance.source 派生；
    // 真实落盘记录的顶层没有 source 字段，读顶层会让 @agent 标记永远不出现。
    const flags = [
      record.pinned === true ? "★" : null,
      `@${record.current?.provenance?.source === "auto" ? "auto" : "agent"}`,
    ].filter(Boolean).join(" ");
    return `- ${record.key}${flags ? ` (${flags})` : ""}: ${summaryOf(record)}`;
  });
  return {
    text: ["[notes 小抄目录]（note_read key=... 取全文）", ...lines].join("\n"),
    version: state?.stateVersion,
    status: "ok",
  };
}

function scopedToolInput(input, name, scope) {
  const properties = new Set(
    TOOL_DEFINITIONS.find((tool) => tool.name === name)?.inputSchema?.properties
      ? Object.keys(TOOL_DEFINITIONS.find((tool) => tool.name === name).inputSchema.properties)
      : [],
  );
  const filtered = input && typeof input === "object" && !Array.isArray(input)
    // issue #1321：`__erix` 不在 schema 属性里 ⇒ 到这里就被剔掉：模型传的 `__erix` 根本不进执行器，
    // scope 只从下面的引擎注入通道拿。
    ? Object.fromEntries(Object.entries(input).filter(([key]) => properties.has(key)))
    : {};
  // issue #1321：引擎注入用 Symbol 键（旧版是 `__erix: scope`，与模型可传键同名⇒要靠这里覆盖）。
  return Object.keys(scope).length > 0
    ? { ...filtered, [ERIX_ENGINE_SCOPE]: scope }
    : filtered;
}

const REPORTABLE_STORE_METHODS = ["read", "write", "list", "complete", "revoke", "purge"];
// complete/revoke/purge 与 write 一样会真实写文件（purge 直接 unlink），
// 按写副作用分类；read/list 是纯读。
const WRITE_SIDE_EFFECT_METHODS = new Set(["write", "complete", "revoke", "purge"]);
// 已上报过的 (error, operation) 组合（防 decorator 与调用点重复上报同一组合；
// 同一 Error 对象被 complete/revoke 等多个操作复用时，每个 operation 各报一次）。
const reportedStoreFailures = new WeakMap();

async function reportStoreFailure(reporter, operation, error) {
  if (typeof reporter !== "function") return;
  const dedupable = error !== null && (typeof error === "object" || typeof error === "function");
  const reported = dedupable ? reportedStoreFailures.get(error) : undefined;
  if (reported?.has(operation)) return;
  try {
    await reporter({
      port: "notes",
      operation,
      phase: WRITE_SIDE_EFFECT_METHODS.has(operation) ? "write" : "read",
      sideEffect: WRITE_SIDE_EFFECT_METHODS.has(operation)
        ? "executed_uncommitted"
        : "not_started",
      error,
    });
    if (!dedupable) return;
    if (reported) reported.add(operation);
    else reportedStoreFailures.set(error, new Set([operation]));
  } catch {
    // 报告桥自身失败不得阻断工具原有的错误路径。
  }
}

/**
 * Decorate a NotesStore so persistence failures are reported through the
 * engine's generic host-persistence bridge (`context.reportPersistenceFailure`,
 * port="notes") instead of being silently swallowed into tool-level "invalid"
 * JSON. The original error is always re-thrown so existing tool error paths
 * keep working. The reporter is bound per tool execution (and per lifecycle
 * call) by the assembler.
 */
function withPersistenceReporting(store, getReporter) {
  const decorated = {};
  for (const method of REPORTABLE_STORE_METHODS) {
    decorated[method] = async (request) => {
      try {
        return await store[method](request);
      } catch (error) {
        await reportStoreFailure(getReporter(), method, error);
        throw error;
      }
    };
  }
  return decorated;
}

/**
 * Full notes assembler. One call binds the run scope (runId/scopeRef), the
 * notes directory, and a single NotesStore instance; every returned view
 * (executors, executeTool, lifecycle, semanticStateProvider) reuses them and
 * forcibly overrides any caller-forged `__erix` injection.
 *
 * @param {{notesDir?: string, notesStore?: object, runId?: string, scopeRef?: string}} options
 * @returns {{
 *   definitions: object[],
 *   executors: Function, executeTool: Function, resolveTools: Function,
 *   lifecycle: {onRunComplete: Function},
 *   semanticStateProvider: Function,
 * }}
 */
export function createBuiltinNotesTools(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  // scope 固定：创建时解析并绑定 runId/scopeRef、notesDir、notesStore。
  const boundScopeRef = opts.runId !== undefined
    ? String(opts.runId)
    : opts.scopeRef !== undefined ? String(opts.scopeRef) : undefined;
  const resolvedNotesDir = path.resolve(resolveNotesDir(opts.notesDir));
  // 单一 store 实例：executeTool、lifecycle、semanticStateProvider 共用，
  // 禁止各自隐式创建。
  const boundStore = opts.notesStore ?? createFileNotesStore({
    dir: resolvedNotesDir,
    clock: () => clock(),
  });
  // 创建期即校验端口完整性：缺 revoke/purge 等方法立即 TypeError，
  // 不静默回退到隐式 file store。
  assertNotesStore(boundStore);

  // 并发约定：assembler 假定宿主串行调用（runToolLoop 单线程循环）；
  // activeReporter 的 set/restore 不防并发交错，并发复用同一 assembler
  // 需宿主在宿主边界自行串行化（与 NotesStore 的 single-writer 约定一致）。
  let activeReporter;
  const reportedStore = withPersistenceReporting(boundStore, () => activeReporter);
  // issue #67 PR 2 / ADR-018 D3 决策反转：semantic 缓存的本地失效锚。store
  // 是单写者（file adapter 约定），assembler 内任何变更（write/complete/
  // revoke/purge）都会经过这里并推进 epoch；epoch 未变则目录文本
  // 不可能变，semantic 直接复用缓存文本，连 list 都不调（ADR-018 D3）。
  let semanticEpoch = 0;
  const store = { ...reportedStore };
  for (const method of ["write", "complete", "revoke", "purge"]) {
    store[method] = async (request) => {
      const result = await reportedStore[method](request);
      semanticEpoch += 1;
      return result;
    };
  }
  const scope = {
    ...(boundScopeRef === undefined ? {} : { runId: boundScopeRef }),
    notesDir: resolvedNotesDir,
    notesStore: store,
  };

  // lifecycle 输入同样强制覆盖调用方伪造的 __erix（评审修正项）。
  // issue #1321：同样改走 Symbol 通道，于是 lifecycle 面上模型/宿主传的 `__erix` 也进不了 scope。
  const lifecycleInput = (input) => {
    const base = input && typeof input === "object" && !Array.isArray(input)
      ? input
      : {};
    const { __erix: _discarded, ...rest } = base;
    return { ...rest, [ERIX_ENGINE_SCOPE]: scope };
  };

  const registry = createToolRegistry({
    executors: Object.fromEntries(
      Object.entries(TOOL_EXECUTORS).map(([name, executor]) => [
        name,
        (input, context) => executor(input, context),
      ]),
    ),
    schemas: TOOL_DEFINITIONS,
    // issue #1321：不再豁免 `__erix`。引擎注入已改走 Symbol 键（对 `Object.keys` 不可见），于是
    // 模型侧传进来的 `__erix` 在这里被 `additionalProperties: false` 直接拒掉——豁免后门关掉。
  });

  // registry 位置参数形态：(name, input, context)。
  const executors = async (name, input, context) => {
    const previousReporter = activeReporter;
    activeReporter = context?.reportPersistenceFailure;
    try {
      return await registry.executeTool(name, scopedToolInput(input, name, scope), context);
    } finally {
      activeReporter = previousReporter;
    }
  };

  // issue #1093（M1）：双形态 executeTool 适配器已删，分发收进 `createScene`（下方 return）。
  // 结构化形态现由 createScene 统一接手（context.toolUseId / signal），内部仍经 `executors` 走 registry
  // 的输入校验与 scopedToolInput（行为逐字不变）。

  // lifecycle 调用（complete/revoke 会写文件）同样绑定 reporter：
  // 宿主可经 lifecycle 输入的 reportPersistenceFailure 注入；
  // set/restore 模式与 executor 视图一致。
  const withLifecycleReporter = async (input, fn) => {
    const previousReporter = activeReporter;
    const reporter = input?.reportPersistenceFailure;
    if (typeof reporter === "function") activeReporter = reporter;
    try {
      return await fn();
    } finally {
      activeReporter = previousReporter;
    }
  };

  // lifecycle 收敛为单一收尾钩子（ADR-018 D8）：onRunComplete 只调
  // completeRun（active → done），返回 { completed, errors }。run 起点
  // 无 no-op 兼容桩；统一保留期清理（purge）与 active orphan 清理
  // （宿主用 store.list + store.revoke 原语自建循环）都是宿主职责。
  const lifecycle = {
    onRunComplete: (input) => withLifecycleReporter(input, async () => {
      const completionErrors = [];
      let completed;
      try {
        completed = await completeRun(lifecycleInput(input));
      } catch (error) {
        completionErrors.push({ operation: "notes_complete_run", error });
      }
      return { completed, errors: completionErrors };
    }),
  };

  // ADR-015：notes 小抄目录 → semantic 槽位；复用绑定的同一 store 实例。
  // fold 点调用不在 executor 上下文内，activeReporter 恒为 undefined：
  // 失败诊断改为可选注入——宿主显式传 reportPersistenceFailure 才上报。
  const semanticScopeRef = boundScopeRef ?? currentScopeRef(undefined);
  // issue #67 PR 2 / ADR-018 D3 决策反转：进程内缓存退化为纯 epoch
  // { epoch, text }。assembler 内任何变更（write/complete/revoke/
  // purge）都会推进 epoch；epoch 未变 → 直接复用缓存文本（零 list 调用、
  // 不读任何记录文件）；epoch 变了才调 list 重渲染并替换缓存。无 revision
  // 协议。list 只取 pinned_updated 前 20 条（= 目录全部内容）。
  let semanticCache;
  const semanticStateProvider = async ({ state, reportPersistenceFailure } = {}) => {
    if (semanticCache !== undefined && semanticCache.epoch === semanticEpoch) {
      return {
        text: semanticCache.text,
        version: state?.stateVersion,
        status: "ok",
      };
    }
    let records;
    try {
      records = await store.list({
        scopeRef: semanticScopeRef,
        limit: 20,
        filters: { state: "active" },
        sort: "pinned_updated",
      });
    } catch (error) {
      // 不装懂：list 失败返回 undefined（显式注入 reporter 时补发可观察诊断），
      // 绝不拿旧 cache 冒充最新。
      await reportStoreFailure(reportPersistenceFailure, "list", error);
      return undefined;
    }
    // 注入 store 不经过 file adapter 出口：渲染（updated_at 排序）前 normalize。
    const rendered = renderNotesDirectory(
      records.map((record) => normalizeNoteRecord(record)),
      state,
    );
    if (rendered === undefined) return undefined;
    semanticCache = { epoch: semanticEpoch, text: rendered.text };
    return rendered;
  };

  const scene = createScene({
    id: "notes",
    summary: "记录与读回 run 作用域笔记",
    // issue #1321：不在此声明 `internalInputFields: ["__erix"]`——引擎注入走 Symbol 键，
    // 模型侧的 `__erix` 应该被 schema 校验拒掉（而不是经豁免进执行器并被当真）。
    tools: TOOL_DEFINITIONS.map((definition) => ({
      ...definition,
      execute: (input, context) => executors(definition.name, input, context),
    })),
  });

  return {
    ...scene,
    executors,
    resolveTools: registry.resolveTools,
    lifecycle,
    semanticStateProvider,
  };
}
