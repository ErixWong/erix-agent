import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { normalizedLabel } from "../src/text/label.js";
// issue #746（B2/B3）：这两处的「先 note_list 再 note_read」以前是无条件的，而 guard 手里**本来就握着
// 账本**（`store.load(runId)`）——它比谁都清楚本场有没有笔记可查，却依旧照谱宣科。现在接 #741 的
// 同一口径（证据住在 `src/`：`bin → src` 是 AGENTS.md §1 允许的方向；`src/` 永不 import `bin/`）。
import { noteRecallHint } from "../src/loop/note-prompt-hint.js";

/**
 * guard 侧的取回指引（issue #746）：把「笔记工具面 + 可见账本」交给 `src/` 的派生器，拿回一句真话。
 *
 * @param {{ noteTools?: readonly string[], messages?: readonly unknown[] }} [evidence]
 * @returns {string} 拼在提示文本里的从句（无证据 ⇒ 「重读 + 原因」，不出现 `note_*`）
 */
export function guardRecallClause(evidence = {}) {
  return noteRecallHint(evidence).clause;
}

const LABEL_PATTERN = /^\s*([^:=\s][^:=\s]{0,80}?)\s*=\s*(.*?)\s*$/u;

export function candidateLines(output) {
  const candidates = [];
  for (const rawLine of String(output ?? "").replaceAll(/\r\n|\r/gu, "\n").split("\n")) {
    const match = LABEL_PATTERN.exec(rawLine);
    if (!match) continue;
    const label = normalizedLabel(match[1]);
    const value = match[2].trim();
    if (label && value) candidates.push({ label, value });
  }
  return candidates;
}
async function legacyArchivedOutput(block) {
  // 旧会话兼容：tool_result content 是指针文本，原文在归档文件里
  const artifact = block?.artifact && typeof block.artifact === "object" ? block.artifact : block;
  const archivePath = typeof artifact?.archivePath === "string" ? artifact.archivePath : undefined;
  if (!archivePath) return undefined;
  try {
    return await readFile(archivePath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return undefined;
  }
}

async function captureStubForResult(block, evidence) {
  let output = blockContentText(block?.content);
  if (block?.artifact !== undefined && output.length === 0) {
    const legacy = await legacyArchivedOutput(block);
    if (typeof legacy === "string") output = legacy;
  } else if (output.length === 0 && block?.archivePath !== undefined) {
    const legacy = await legacyArchivedOutput(block);
    if (typeof legacy === "string") output = legacy;
  }
  const candidates = candidateLines(output);
  // issue #746（B3）：后缀从证据里取，不再硬写「先 note_list 查找，再 note_read 读取」——没有笔记可查时
  // 那句既指了不存在的道路，又把「我不知道有没有记录」伪报成「有记录」。无证据那一份同时带原因。
  const suffix = guardRecallSuffix(evidence);
  if (candidates.length > 0) {
    const lines = candidates
      .slice(0, 3)
      .map(({ label, value }) => `${label}=${value}`);
    const prefix = "[已折叠] 值：";
    let result = `${prefix}${lines.join("；")}${suffix}`;
    if (Array.from(result).length > 200) {
      const available = Math.max(0, 200 - Array.from(`${prefix}${suffix}`).length - 1);
      const bounded = Array.from(lines.join("；")).slice(0, available).join("");
      result = `${prefix}${bounded}${suffix}`;
    }
    return Array.from(result).slice(0, 200).join("");
  }
  return `[已折叠]${suffix}`.slice(0, 200);
}

/**
 * 折叠桩的后缀（200 字码点预算内）。两格的取回动作指哪里不同（issue #1338：尾部「请省略 findings」已随 findings 协议删掉，
 * 现在只剩取回动作本身）：
 * 有证据 ⇒ note-first；无证据 ⇒ 重读 + 一句「本场无可复原的笔记记录」（不伪报「有记录」）。
 *
 * ⚠ 本处的无证据分支**不**拄 `noteRecallHint().clause` 的全文：那个 `clause` 带 #741 的完整原因子
 * （「本场没装配笔记工具（宿主没给整族 `note_*` 工具）；…」，近 50 字），拄进来会把 200 码点的桩顶到
 * 上限、并在 `budgetTokens` 很紧的折叠场景里直接撞 `invalid_budget`（memento S1/S2 实测）。
 * 「完整原因」在 #741 那条 TTL 占位符里已经有；桩这只需说清「没记录 + 走重读」这一件事。
 */
function guardRecallSuffix(evidence) {
  // 受预算约束：这里取 **短版**（`shortClause`）——完整原因全文在 #741 的 TTL 占位符里已经有。
  // 三格（有写入 / 面上有但账本没递到 / 无证据）拼的是同一个模板，措辞全在 `src/` 那一侧：
  // 本文件里**一个 `note_*` 字面都没有**（守卫 G4 按现值钉着），于是口径不可能在这里独自漂掉。
  // 尾部只有一句，**不按格子分叉**：「有没有可复原的记录」全部由 `shortClause` 那一侧决定
  // （无证据那一格它本身就写着「本场无可复原的笔记记录」）。在这里再分叉一次就是第二把尺——
  // 实测会把同一句话写两遍，而这条桩是 200 码点 + `budgetTokens` 双预算的受保护消息（memento S2
  // 就是这样死在 `invalid_budget` 上的）。
  return `；后续${noteRecallHint(evidence).shortClause}`;
}

/**
 * @param {unknown} message 待折叠的那条消息
 * @param {{ noteTools?: readonly string[], messages?: readonly unknown[] }} [evidence]
 *   issue #746：**宿主传给引擎的真工具面** + 可见账本。没给 = 不知道 ⇒ 走无证据那一份（fail-closed）。
 */
export async function buildCaptureStub(message, evidence = {}) {
  // ADR-016：折叠值锚点对全部 tool_result 生效（不再区分可重放）
  const results = Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === "tool_result")
    : [];
  const stubs = [];
  for (const result of results) {
    stubs.push(await captureStubForResult(result, evidence));
  }
  return [...new Set(stubs)].join("\n");
}

export function archiveSourceTarget(capture) {
  const display = String(capture?.display ?? "");
  if (capture?.legacy === true) {
    return display || path.basename(String(capture?.archivePath ?? ""));
  }
  return display;
}

export async function readCaptureManifests(archiveDir) {
  if (typeof archiveDir !== "string" || archiveDir.length === 0) {
    return { manifests: [], warnings: [] };
  }
  const root = path.resolve(archiveDir);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { manifests: [], warnings: [] };
    throw error;
  }
  const manifests = [];
  const warnings = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (
      (!entry.isFile() && !entry.isSymbolicLink())
      || !entry.name.endsWith(".meta.json")
    ) continue;
    const manifestPath = path.join(root, entry.name);
    try {
      const stat = await lstat(manifestPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("capture manifest 不是普通文件或是符号链接");
      }
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifests.push({ manifest, manifestPath });
    } catch (error) {
      warnings.push(`${manifestPath}: ${error?.message ?? String(error)}`);
      manifests.push({ manifest: null, manifestPath });
    }
  }
  return { manifests, warnings };
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative !== ""
    && !relative.startsWith(`..${path.sep}`)
    && relative !== ".."
    && !path.isAbsolute(relative);
}

async function readArtifact(reference, archiveDir, manifestPath) {
  if (typeof archiveDir !== "string" || archiveDir.length === 0) {
    throw new Error("缺少本 run 归档根目录");
  }
  if (reference?.kind !== "erix.tool-capture" || reference?.schemaVersion !== 1) {
    throw new Error("不是 CLI capture manifest");
  }
  if (reference.truncated !== false) throw new Error("归档已截断，不可用于核验");
  if (typeof reference.digest !== "string" || !/^[a-f0-9]{64}$/iu.test(reference.digest)) {
    throw new Error("capture manifest 缺少有效 digest");
  }
  if (reference.archivePath !== undefined && (
    !reference.locator
      || !Number.isSafeInteger(reference.locator.lineStart)
      || !Number.isSafeInteger(reference.locator.lineEnd)
      || reference.locator.lineStart < 1
      || reference.locator.lineEnd < reference.locator.lineStart
  )) {
    throw new Error("locator 行范围无效");
  }
  let content;
  if (reference.archivePath === undefined) {
    throw new Error("opaque locator 引用已随 ResourceStore 退役，无法核验");
  } else {
    const resolvedRoot = path.resolve(archiveDir);
    const resolvedPath = path.resolve(reference.archivePath);
    const expectedPath = manifestPath.slice(0, -".meta.json".length) + ".txt";
    if (resolvedPath !== expectedPath) throw new Error("capture manifest 与同名归档不匹配");
    if (!isWithin(resolvedRoot, resolvedPath)) {
      throw new Error("归档不在本 run 归档根目录内");
    }
    const rootRealPath = await realpath(resolvedRoot);
    const stat = await lstat(resolvedPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("归档路径不是普通文件或是符号链接");
    }
    const artifactRealPath = await realpath(resolvedPath);
    if (!isWithin(rootRealPath, artifactRealPath)) {
      throw new Error("归档路径经 realpath 后逃逸本 run 归档根目录");
    }
    content = await readFile(artifactRealPath, "utf8");
  }
  const digest = createHash("sha256").update(content, "utf8").digest("hex");
  if (digest !== reference.digest) throw new Error("归档 digest 不匹配");
  if (reference.archivePath === undefined) return content;
  return content
    .replaceAll(/\r\n|\r/gu, "\n")
    .split("\n")
    .slice(reference.locator.lineStart - 1, reference.locator.lineEnd)
    .join("\n");
}

/**
 * ADR-015 4b / ADR-016（issue #1266 改口径）：transcript capture 采集器——证据源 = 账本里的
 * `tool_result` 文本本身。曾经的「字节保真全文」（轮记录上的全文归档键）已删：超限输出只留
 * 开头片段 + 桩，所以**桩文本也是候选值**，而非超限结果仍是全文。
 * 返回 capture 形状与 legacy manifest 采集一致（label/value/display/round/key/artifact）。
 */
function blockContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => typeof part?.text === "string")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

export function collectTranscriptCaptures(records) {
  const captures = [];
  const warnings = [];
  let readable = 0;
  for (const record of Array.isArray(records) ? records : []) {
    for (const message of Array.isArray(record?.messages) ? record.messages : []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        // ADR-016：全部 tool_result 都进核验证据面（不再区分可重放/不可重放）
        if (block?.type !== "tool_result") continue;
        // issue #1266（D2）：证据 = 账本里的 `tool_result` 文本，不再查轮记录的全文归档键（该
        // 通道已删）。超限结果的这一份就是「开头片段 + 桩」：从它抽取到的候选值仍字节保真，
        // 只是桩里不会提供被丢掉那些字节。
        const output = blockContentText(block.content);
        readable += 1;
        const candidates = candidateLines(output);
        if (candidates.length === 0) {
          warnings.push(`transcript round=${record.round ?? "?"}: 未抽取到可核验值`);
          continue;
        }
        const round = Number.isSafeInteger(record.round) ? record.round : null;
        const reference = {
          toolUseId: block.tool_use_id,
          round,
          digest: createHash("sha256").update(output, "utf8").digest("hex"),
        };
        const display = `transcript:round=${round ?? "?"}:${reference.digest.slice(0, 8)}`;
        captures.push(...candidates.map((candidate) => ({
          ...candidate,
          display,
          transcript: true,
          artifact: reference,
          round,
        })));
      }
    }
  }
  return { captures, warnings, readable };
}

/**
 * 读一个 run 的账本，**三态**（issue #746，评审必修 3）。
 *
 * 旧的形状是「没 store ⇒ `[]`；`store.load()` 抛 ⇒ `[]`」，于是「账本读不出来」与「读到了、里面真的
 * 没记过笔记」在下游完全同形；而后者是一条**断言**（`resolveNoteRecall` 会给出原因「无笔记写入」）。
 * 磁盘坏 / store 没接 / 路径被删时，宿主就向模型断言「本场没记过笔记，走重读」——与 #741 原本要修的
 * 「把『不知道』伪报成『有记录』」同罪，只是方向相反。
 *
 * 现在：读到 ⇒ `messages` 是展平后的消息（可以是空数组 = **已知**的空账本）；没 store / 读失败 ⇒
 * `messages` 是 `undefined`（= `noteRecallHint` 的「账本缺席」条件档）且 `unreadable` 为真。
 * 捕获目录那一侧仍然拿 `records`（读失败就是没捕获，那是事实，不是未知）——两个问题不拼成一份事实。
 *
 * @param {{load?: Function} | undefined} store
 * @param {string | undefined} runId
 * @returns {Promise<{records: unknown[], messages: unknown[] | undefined, unreadable: boolean, error?: string}>}
 */
export async function readLedger(store, runId) {
  if (!store || typeof store.load !== "function") {
    return { records: [], messages: undefined, unreadable: true, error: "本层没有 store 端口（没拿到账本可读）" };
  }
  try {
    const loaded = await store.load(runId);
    const records = Array.isArray(loaded) ? loaded : [];
    // issue #1013：撤回行不进 guard 的正文视图；`records` 本身是账本，原样返回（别删）。
    return {
      records,
      messages: records
        .filter((record) => record?.cancelled !== true)
        .flatMap((record) => record?.messages ?? []),
      unreadable: false,
    };
  } catch (error) {
    return { records: [], messages: undefined, unreadable: true, error: error?.message ?? String(error) };
  }
}

export async function inspectRun({ archiveDir, store, runId }) {
  const captures = [];
  const warnings = [];
  let readableArtifacts = 0;
  const seenEvidence = new Set();

  // 主证据源：transcript（账本里的 `tool_result` 文本；issue #1266 起全文归档键已删）。这一份记录**同时**是取回指引的账本证据，所以它必须
  // 是三态的（读到 / 读到空 / 读不出来）：以前两个失败分支都折成 `[]`，「读不出来」就在下游被当成
  // **已知**的「没写过笔记」——三态口径见 `readLedger`。同一层不读第二遍：guard 复用这里返回的 `ledger`。
  const ledger = await readLedger(store, runId);
  const records = ledger.records;
  if (ledger.unreadable && typeof store?.load === "function") {
    warnings.push(`transcript 读取失败: ${ledger.error}`);
  }
  const collected = collectTranscriptCaptures(records);
  warnings.push(...collected.warnings);
  readableArtifacts += collected.readable;
  for (const capture of collected.captures) {
    // 证据去重：同一输出（digest+label+value）只入一次
    const evidenceKey = `${capture.artifact?.digest ?? ""}|${capture.label}|${capture.value}`;
    if (seenEvidence.has(evidenceKey)) continue;
    seenEvidence.add(evidenceKey);
    captures.push(capture);
  }

  // 兼容证据源：legacy manifest（旧会话落盘的归档，新会话不再产生）
  const loaded = await readCaptureManifests(archiveDir);
  warnings.push(...loaded.warnings);
  for (const { manifest: reference, manifestPath } of loaded.manifests) {
    if (!reference) continue;
    try {
      const output = await readArtifact(reference, archiveDir, manifestPath);
      readableArtifacts += 1;
      const candidates = candidateLines(output);
      if (candidates.length === 0) {
        warnings.push(`${reference.archivePath}: 未抽取到可核验值`);
        continue;
      }
      for (const candidate of candidates) {
        const evidenceKey = `${reference.digest}|${candidate.label}|${candidate.value}`;
        if (seenEvidence.has(evidenceKey)) continue;
        seenEvidence.add(evidenceKey);
        captures.push({
          ...candidate,
          archivePath: reference.archivePath,
          ...(typeof reference.display === "string" ? { display: reference.display } : {}),
          legacy: true,
          artifact: reference,
          round: reference.round ?? null,
        });
      }
    } catch (error) {
      warnings.push(
        `${reference.archivePath ?? reference.display ?? manifestPath}: ${error?.message ?? String(error)}`,
      );
    }
  }
  return {
    references: loaded.manifests,
    captures,
    warnings,
    readableArtifacts,
    ledger,
  };
}

/**
 * issue #435：**内容判据**（可选、默认关闭）——「非空且不等于占位符」。
 *
 * 为什么需要它（真机口径）：判完成但 0 分的 run 里 **8 个有 7 个是「文件都在但内容错」**，只有 1 个是
 * 文件缺失；而上面那两条出厂判据都只查 `exists` ⇒「文件已存在」被当成「已交付」。提示词实验更直接：
 * 加上「开局先建交付物骨架」之后，两个 0 分 run 是**第 1 轮写了 `TBD` 占位符、再没回去覆盖**。
 *
 * 判据刻意保守（每格都是刻意的）：只判**空**与**整份等于占位符**（`TBD`/`TODO`/`FIXME`/
 * `<placeholder>`，大小写不敏感，忽略 markdown 装饰与句末标点）；**含但不等于必须通过**
 * （`TBD: 明天补数据` 是正常正文）——这条反向锚挡的是「正则一宽就误杀正常内容」，而被误杀的判据会被
 * 宿主直接关掉，关掉的闸门比没有闸门更弱。它**不**声称内容**对**：机器判不了语义。
 *
 * 读 `facts.fileWrites[].path`（原始值，issue #388），不读 40 码点摘要——理由同上一条判据。
 * 模型一次写工具都没调时集合为空 ⇒ 恒真（与布尔那条同一个「没撒谎」语义）。
 *
 * @param {{exists?: (path: string) => boolean, readFile?: (path: string, encoding: string) => string}} [options]
 * @returns {{name: string, check: (facts: object) => true|{ok:false, detail:string}}[]}
 */
/**
 * issue #1310：交付物判据的解析基准。相对路径按 `facts.cwd` 解析，不是进程 `process.cwd()`——
 * `--cwd` ≠ 启动 cwd 时，按进程 cwd 解析会把真实交付物报成缺失，而启动 cwd 里同名文件假通过。
 * `facts.cwd` 缺位时退回 `process.cwd()`（保留改造前行为，不把没接线的宿主新弄坏）。
 * 两个判据共用这一份：本文件的 content 判据与 `final-guard.js` 的 exist 判据。
 * （具名判据 `createNamedDeliverableChecks` **不**走它：那个对「相对路径 + 无 cwd」是
 * fail-closed 报错，而不是回落到 `process.cwd()`，见 #391。）
 * @param {any} facts @returns {string}
 */
export function deliverableBase(facts) {
  return typeof facts?.cwd === "string" && facts.cwd !== "" ? facts.cwd : process.cwd();
}

export function createContentDeliverableChecks({ exists = existsSync, readFile = readFileSync } = {}) {
  return [{
    name: "files_written_content_not_placeholder",
    check: (facts) => {
      const writes = Array.isArray(facts?.fileWrites) ? facts.fileWrites : [];
      // 相对路径按 `deliverableBase` 解析（issue #1310）；文案仍报**声明的原值**。
      const base = deliverableBase(facts);
      const problems = [];
      for (const write of writes) {
        const target = typeof write?.path === "string" ? write.path : "";
        if (target === "") {
          problems.push("<无路径>");
          continue;
        }
        const resolved = path.resolve(base, target);
        if (!exists(resolved)) {
          problems.push(`${target}（不在盘上）`);
          continue;
        }
        let body;
        try {
          body = String(readFile(resolved, "utf8"));
        } catch {
          // fail-closed：读不出来不等于「内容没问题」（可能是目录、权限、编码）⇒ 不许当通过。
          problems.push(`${target}（读不出来）`);
          continue;
        }
        if (body.trim() === "") {
          problems.push(`${target}（空文件）`);
          continue;
        }
        if (placeholderOnly(body)) {
          problems.push(`${target}（内容只有占位符）`);
        }
      }
      if (problems.length === 0) return true;
      return {
        ok: false,
        detail: `这些声明写入的文件没有实际内容：${problems.join(", ")}`,
      };
    },
  }];
}

/** 占位符集合（**唯一**一份；`<placeholder>` 是显式占位符的通用写法）。 */
export const PLACEHOLDER_MARKERS = Object.freeze(["tbd", "todo", "fixme", "<placeholder>"]);

/** 把一份正文归一成「可以拿来跟占位符逐字比」的形状：去空白、去 markdown 装饰、去句末标点、小写。
 *  **只**用于「整份等于占位符」这一问——不参与「包含占位符」那种宽匹配（见函数头）。 */
function placeholderOnly(body) {
  const normalized = String(body)
    .trim()
    .replace(/^#{1,6}\s*/u, "")
    .replace(/^[>*\-+]\s*/u, "")
    .replace(/^[*_`~]+/u, "")
    .replace(/[*_`~]+$/u, "")
    .replace(/[。.!！?？:：;；,，]+$/u, "")
    .trim()
    .toLowerCase();
  return PLACEHOLDER_MARKERS.includes(normalized);
}
