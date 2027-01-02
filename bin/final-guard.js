import { existsSync } from "node:fs";
import path from "node:path";

import {
  buildCaptureStub,
  collectTranscriptCaptures,
  inspectRun,
  readCaptureManifests,
  readLedger,
} from "./final-guard-support.js";
import { normalizedLabel } from "../src/text/label.js";
// issue #746（B2）：取回指引从证据里取，不再硬写「先用 note_list 查找，再用 note_read 读取」。
import { noteRecallHint } from "../src/loop/note-prompt-hint.js";
// #391 R2：交付物判据的条数上限只有一份真值（引擎侧）；宿主侧前置挡直接引用它。
import { DELIVERABLES_LIMIT as ENGINE_DELIVERABLES_LIMIT } from "../src/loop/deliverables.js";

export { buildCaptureStub };
// issue #435：内容判据的**本体**住在 `final-guard-support.js`（ADR-013 的 300 行上限约束的是本文件，
// 而这条判据带一整段「为什么判得这么松」的说明）。本文件只做转出，调用方 import 路径不变。
export { PLACEHOLDER_MARKERS, createContentDeliverableChecks } from "./final-guard-support.js";
function warningMessage(message) {
  return `finalGuard warning: ${message}`;
}

export async function buildCaptureRecoveryHint({ archiveDir, foldedPayload, store, runId, noteTools } = {}) {
  // issue #746（B2 第一处 + 必修 3）：这句「[本 run 状态]」里的取回指引以前是无条件的，而 `--no-notes` 时
  // `note_list` / `note_read` 根本不在场上。指引现在从工具面证据里取；账本走 `readLedger` 的**三态**
  // （读到 / 读到空 / 读不出来），读不出来时退成条件档，而不是伪装成「无笔记写入」那条断言。
  const ledger = await readLedger(store, runId);
  const records = ledger.records;
  const { captures: transcriptCaptures } = collectTranscriptCaptures(records);
  const loaded = await readCaptureManifests(archiveDir);
  const legacyManifests = loaded.manifests
    .map(({ manifest }) => manifest);
  const archivedOutputs = transcriptCaptures.length > 0
    ? new Set(transcriptCaptures.map((capture) => capture.artifact?.digest)).size
    : legacyManifests.length;
  const recall = noteRecallHint({ noteTools, messages: ledger.messages }).shortClause;
  // issue #1266（D2）：这一格以前数的是「已归档的输出全文」；全文归档键已删，现在数的是
  // 「账本里可核验的 `tool_result` 文本」条数（超限结果也在内，只是那份 = 开头片段 + 桩）。
  return `[本 run 状态] 已折叠 ${countFoldedOutputs(foldedPayload)} 条早期输出；其中 ${archivedOutputs} 条输出可在账本里核验。需要精确值时${recall}；若无可复原的决策记录且无法确定性重算，请省略对应 findings 声明。${captureIndex(transcriptCaptures.length > 0 ? transcriptCaptures : legacyManifests.map((manifest) => ({ display: manifest.display ?? manifest.archivePath, command: manifest.command })))}`;
}
function countFoldedOutputs(foldedPayload) {
  if (!Array.isArray(foldedPayload)) return 0;
  return foldedPayload.reduce((total, message) => {
    if (!Array.isArray(message?.content)) return total;
    return total + message.content.filter((block) => block?.type === "tool_result").length;
  }, 0);
}
function captureDisplayName(capture) {
  if (typeof capture?.display === "string" && capture.display.length > 0) {
    return capture.display;
  }
  if (typeof capture?.archivePath === "string") return path.basename(capture.archivePath);
  return capture?.artifact?.artifactId;
}
function captureIndex(captures) {
  const entries = [...captures].sort((left, right) => (
    String(captureDisplayName(left)).localeCompare(String(captureDisplayName(right)))
  ));
  const visible = entries.slice(0, 10).map((capture) => captureDisplayName(capture));
  const remaining = entries.length - visible.length;
  if (remaining > 0) visible.push(`另有 ${remaining} 条捕获`);
  return visible.length === 0
    ? ""
    : `\n捕获目录视图（最多 10 条）：\n${visible.join("\n")}`;
}
function capturePointer(capture, recallClause) {
  // ADR-016：capture 无自动笔记 key；指针必须指向可执行的取回动作，不借用来源文本让模型去文件系统盲目搜索。
  // issue #746（B2 第二处）：那个「可执行动作」现在由证据决定——有笔记证据才指 note-first，
  // 没证据就指重读（旧文无条件指 note-first，`--no-notes` 下那是一个不存在的动作）。
  const target = capture?.display
    ?? (capture?.archivePath ? path.basename(String(capture.archivePath)) : "");
  const recall = recallClause ?? noteRecallHint({}).clause;
  if (!target) return `没有可执行取回指针（原因：${recall}）；若无可复原的决策记录且无法确定性重算，请省略对应 findings 声明`;
  return `归档输出 ${target}（需要时${recall}；若无可复原的决策记录且无法确定性重算，请省略对应 findings 声明）`;
}
/**
 * Build the deterministic CLI-side provenance gate for one run.
 *
 * 2026-09-17 裁定（用户）：终稿关键值声明的唯一权威载体 = 结束协议信封的
 * `findings` 字段（label→精确值）。guard 只做 findings ↔ 归档捕获值的字符串
 * 相等比对，**不解析终稿散文**——正则从自由文本里猜值边界已被实证不可靠
 * （「TARGET=gold-4173」被抽成 gold-4173」导致诚实终稿被误杀）。
 */
export function createFinalGuard({
  archiveDir,
  onWarning = (message) => console.warn(warningMessage(message)),
  runId,
  store,
  noteTools,
} = {}) {
  return async function finalGuard({
    findings,
  } = {}) {
    const inspected = await inspectRun({ archiveDir, store, runId });
    // issue #746（B2 + 必修 3）：guard 打回文案里那条取回指针，两条证据**它都拿得到**——工具面是宿主
    // 传进来的 `noteTools`，账本就是 `inspectRun` 为核验而读过的那一份（不第二次 `store.load`：同一个
    // 问题拿两份可能不一致的事实，不如复用已读到的那份）。以前它手里握着账本却照旧硬写「先用 note_list
    // 查找，再用 note_read 读取」；而「读不出来」又被折成空账本，于是同一个 guard 对「没写过」与「不知道」
    // 给同一句断言。现在三格各自分开：读到且有写入 / 读到但为空 / 读不出来（条件式，并由 `inspectRun`
    // 的 warning 留痕「transcript 读取失败」）。
    const ledger = inspected.ledger ?? { messages: undefined, readable: false };
    const recallClause = noteRecallHint({ noteTools, messages: ledger.messages }).clause;
    for (const warning of inspected.warnings) onWarning(warning);
    if (inspected.readableArtifacts === 0) {
      return { action: "skip", reason: "no_capture_evidence" };
    }
    if (inspected.captures.length === 0) {
      return { action: "skip", reason: "no_extractable_candidates" };
    }

    const knownLabels = new Map();
    for (const capture of inspected.captures) {
      const captures = knownLabels.get(capture.label) ?? [];
      captures.push(capture);
      knownLabels.set(capture.label, captures);
    }

    const revise = (message) => ({ action: "revise", message });

    // 归档里有可核验值、终稿却没声明任何 findings：这是模型没走声明流程，
    // 不是"本任务没有可核验值"（后者在前面 no_extractable_candidates 已拦），
    // 打回一次逼它声明；仍不声明则由 guard 重试上限兜底 → unverified。
    const declarations = normalizeDeclarations(findings);
    if (declarations.length === 0) {
      const labels = [...knownLabels.keys()].slice(0, 10).join("、");
      return revise(
        `终稿信封没有声明 findings 关键值，但本 run 的归档输出里有 ${inspected.captures.length} 条可核验捕获值（可用 label：${labels}）。请在结束信封的 findings 中声明结论用到的值（label→精确值，逐字取自归档原文）；guard 只读 findings，不解析终稿散文——若结论确实不依赖任何归档值，本次运行在重试耗尽后将以 unverified 收尾（fail-closed）。${capturePointer(inspected.captures[0], recallClause)}`,
      );
    }
    for (const { label, value } of declarations) {
      const captures = knownLabels.get(label) ?? [];
      if (captures.length === 0) {
        // 未知 label ≠ 伪造：归档里从未出现该 label，无法核验也无法证伪
        //（实测：模型把"重跑次数=0"这类派生结论塞进 findings 会被误打回，引发绕路风暴）。
        // 警告并忽略该条，继续核验其余声明。
        onWarning(`终稿 findings 声明了归档中不存在的 label「${label}」（无法核验，已跳过该条）`);
        continue;
      }
      const matched = captures.filter((capture) => capture.value === value);
      if (matched.length === 0) {
        const observed = [...new Set(captures.map((capture) => capture.value))].slice(0, 5);
        return revise(
          `终稿 findings 声明的 ${label}=${value} 与归档捕获值不符（捕获值：${observed.join(" | ")}）。${capturePointer(captures[0], recallClause)}；不得重跑命令；若确认无法恢复，请明确说明不可恢复。`,
        );
      }
    }
    return { action: "accept" };
  };
}

function normalizeDeclarations(findings) {
  if (findings === undefined || findings === null
    || typeof findings !== "object" || Array.isArray(findings)) {
    return [];
  }
  const declarations = [];
  for (const [key, item] of Object.entries(findings)) {
    if (typeof key !== "string" || key.length === 0) continue;
    if (!["string", "number", "boolean"].includes(typeof item)) continue;
    const label = normalizedLabel(key);
    if (label.length === 0) continue;
    declarations.push({ label, value: String(item) });
  }
  return declarations;
}

/**
 * issue #386 切片 2：CLI 侧**默认关闭**的交付物判据（`--require-deliverable`）。
 *
 * 判据只有一条，但它是**磁盘事实**而不是模型的嘴：「本 run 用写工具声明过的每个路径，
 * 收尾时都必须真的在盘上」。它读 `fileWrites`（原始 `tool_use.input[pathKey]`，见 issue #388），
 * 不读 `filesWritten`——后者是 40 码点摘要，拿去 `existsSync()` 会把长路径的 run 系统性误杀。
 * 若 `fileWritesBlind` 为真，空台账仍不判失败，但会通过 `detail` 显示「无法判定」的降级。
 *
 * 为什么默认关闭：CLI 的退出码承诺（`release-check` / `cli-real-smoke` 两套真机冒烟，均已随门禁删除）以
 * 「成功 + 无 `--final-guard` ⇒ exit 4」为准；一条默认开启的判据会把「正常收尾但没写文件」
 * 的 run 判成 `unverified`（exit 2），那是**另一个**产品承诺，必须是宿主的显式选择。
 *
 * @param {{exists?: (path: string) => boolean}} [options] `exists` 只为测试注入
 * @returns {{name: string, check: (facts: object) => true|{ok:boolean, detail:string}}[]}
 */
export function createDeliverableChecks({ exists = existsSync } = {}) {
  return [{
    name: "files_written_exist",
    check: (facts) => {
      const writes = Array.isArray(facts?.fileWrites) ? facts.fileWrites : [];
      // issue #1310：相对路径按**判据收到的 `facts.cwd`** 解析，而不是进程 `process.cwd()`。
      // `--cwd` ≠ 启动 cwd 时，按进程 cwd 解析会把真实交付物报成缺失（unverified:
      // deliverables_failed），而启动 cwd 里的同名文件反而假通过。口径对齐同文件的
      // `createNamedDeliverableChecks`（#391 已按 `facts.cwd` 解析）；`facts.cwd` 缺位时
      // 退回 `process.cwd()`（保留改造前行为，不把没接线的宿主新弄坏）。
      const base = typeof facts?.cwd === "string" && facts.cwd !== "" ? facts.cwd : process.cwd();
      const missing = writes.filter((write) => (
        typeof write?.path !== "string"
        || !exists(path.resolve(base, write.path))
      ));
      if (missing.length > 0) {
        return {
          ok: false,
          detail: `这些声明写入的文件不在盘上：${missing.map((write) => write?.path ?? "<无路径>").join(", ")}`,
        };
      }
      if (facts?.fileWritesBlind === true) {
        return {
          ok: true,
          detail: "fileWritesBlind: 本次 run 出现过 exec 调用，但写入台账为空，交付物判据无法判定",
        };
      }
      return true;
    },
  }];
}

/**
 * issue #391：**命名**交付物判据（`--require-deliverable <path>` / `deliverablePaths`）。
 *
 * 与上面那条（`createDeliverableChecks`）的语义**必须分开**，这不是重复而是两个不同的问题：
 *
 *   · 布尔那条问「**你说过要写的东西**还在盘上吗」——它读 `fileWrites`，模型**什么都不声明**时
 *     集合是空的、`every()` 恒真 ⇒ 一次工具都没调的 run 也能拿到 `verified`（#391 回帖的实测）。
 *     它是「没撒谎」的判据，不是「做了事」的判据。
 *   · 命名这条问「**这次任务要求的这些文件**在盘上吗」——它不读模型说了什么，只读宿主声明的清单
 *     ⇒ 模型一次工具都没调时照样判 `ok:false`。要「必须交付 report.md」，只能靠这一条。
 *
 * 相对路径按**判据收到的 `facts.cwd`** 解析（不是进程 cwd）：引擎把宿主传给 `runToolLoop({ cwd })`
 * 的那个值原样放进 payload，**自己不 join、不 `chdir`、也不检查它存在**（#391 的原始症状就是
 * 宿主没接线 ⇒ 判据拿到 `undefined`）。绝对路径不需要 `cwd`。
 *
 * @param {string[]} paths 宿主声明的交付物路径（已去过重，条数上限见 `DELIVERABLES_LIMIT`）
 * @param {{exists?: (path: string) => boolean}} [options] `exists` 只为测试注入
 * @returns {{name: string, check: (facts: object) => true|{ok:false, detail:string}}[]}
 */
export function createNamedDeliverableChecks(paths, { exists = existsSync } = {}) {
  return (Array.isArray(paths) ? paths : []).map((declared) => ({
    name: declared,
    check: (facts) => {
      const cwd = typeof facts?.cwd === "string" && facts.cwd !== "" ? facts.cwd : undefined;
      let target = declared;
      if (!path.isAbsolute(declared)) {
        if (cwd === undefined) {
          // fail-closed：相对路径 + 没有 cwd ⇒ 无从解析。这正是 #391 报的原始症状，不许当通过。
          return {
            ok: false,
            detail: `交付物 ${declared} 是相对路径，但宿主没把 cwd 交给 runToolLoop`
              + "（引擎不补、不 chdir）——接线见 docs/host-upgrade-guide-0.24.0.md §9",
          };
        }
        target = path.resolve(cwd, declared);
      }
      if (exists(target)) return true;
      return { ok: false, detail: `交付物不在盘上：${target}` };
    },
  }));
}

/**
 * issue #391 R2：CLI 侧 `--require-deliverable <path>` 的**前置**校验（chat 与 repl 共用这一份，
 * 不许两处各写一遍「什么算合法路径」——那正是三种方言的起点）。
 *
 * 只做「形状」判断：非空字符串、不重复（判据名 = 路径，引擎要求同一 run 内唯一）、
 * 条数 ≤ `DELIVERABLES_LIMIT`。**不**判文件在不在盘上：那正是判据本体要回答的问题。
 *
 * 抛的是普通 `Error`（不是 `CliError`）：调用方各自翻成自己的错误类型
 * （CLI 是 `usageError` ⇒ exit 1 + 帮助；扩展侧是 `bad_params`）。
 *
 * @param {unknown} raw 单个路径或路径数组（两种写法都收：`--require-deliverable a.md` 与重复旗标）
 * @returns {string[]} 规范化后的清单（空输入 ⇒ 空数组）
 */
export function normalizeDeliverablePaths(raw) {
  const list = raw === undefined || raw === null ? [] : (Array.isArray(raw) ? raw : [raw]);
  if (list.length > DELIVERABLES_LIMIT) {
    throw new Error(
      `交付物路径最多 ${DELIVERABLES_LIMIT} 条（引擎 DELIVERABLES_LIMIT），收到 ${list.length} 条`,
    );
  }
  const seen = new Set();
  const paths = [];
  for (const [index, entry] of list.entries()) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`交付物路径必须是非空字符串（第 ${index + 1} 条是 ${JSON.stringify(entry)}）`);
    }
    if (seen.has(entry)) {
      throw new Error(`交付物路径重复：${entry}（判据名 = 路径，引擎要求同一 run 内唯一）`);
    }
    seen.add(entry);
    paths.push(entry);
  }
  return paths;
}

/**
 * `deliverables` 的条数上限，**真值在引擎**（`src/loop/deliverables.js` 的 `DELIVERABLES_LIMIT`）。
 * 这里只转出去给宿主侧做**前置**校验：条数超限要让宿主拿到 `bad_params`（可读、可改），
 * 而不是到引擎才吃一个 `TypeError`（那是引擎内部错误，宿主看不出是自己多写了一条）。
 * `test/cli.test.js` 与 `test/examples/erix-run-core.test.js` 都拿它与引擎常量逐字对账。
 */
export { DELIVERABLES_LIMIT };
const DELIVERABLES_LIMIT = ENGINE_DELIVERABLES_LIMIT;

export const finalGuard = createFinalGuard;
