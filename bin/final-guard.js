import { existsSync } from "node:fs";
import path from "node:path";

import {
  buildCaptureStub,
  collectTranscriptCaptures,
  inspectRun,
  readCaptureManifests,
  readLedger,
  deliverableBase,
} from "./final-guard-support.js";
import { normalizedLabel } from "../src/text/label.js";
// issue #746（B2）：取回指引从证据里取，不再硬写「先用 note_list 查找，再用 note_read 读取」。
import { noteRecallHint } from "../src/loop/note-prompt-hint.js";
// #391 R2：交付物判据的条数上限只有一份真值（引擎侧）；宿主侧前置挡直接引用它。
import { DELIVERABLES_LIMIT as ENGINE_DELIVERABLES_LIMIT } from "../src/loop/deliverables.js";

export { buildCaptureStub };
// issue #435：内容判据的**本体**住在 `final-guard-support.js`（这条判据带一整段「为什么判得这么松」的说明，
// 与入口的转出代码分层放）。本文件只做转出，调用方 import 路径不变。
// 2027-01-02 issue #1334：当年拆出本 support 文件的理由写的是「ADR-013 的 300 行上限约束的是本文件」，而那条上限
// 已撤销（见 ADR-013 修订注）；拆文件的理由自此只剩「判据本体与转出分层」，不再引用那条上限。
export { PLACEHOLDER_MARKERS, createContentDeliverableChecks, deliverableBase } from "./final-guard-support.js";

// issue #1338：这里原有过一个 `warningMessage()`（文案前缀 `finalGuard warning:`），唯一的读者
// 是已删掉的宿主侧 guard；它既没被转出也没人调用，随 guard 一起删（不留旧契约的词面）。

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
// issue #1338：final guard(A) 的 createFinalGuard 已删——deliverables 判据由引擎自跑，
export function createDeliverableChecks({ exists = existsSync } = {}) {
  return [{
    name: "files_written_exist",
    check: (facts) => {
      const writes = Array.isArray(facts?.fileWrites) ? facts.fileWrites : [];
      // issue #1310：相对路径按 `facts.cwd` 解析（见 `deliverableBase`）。
      const base = deliverableBase(facts);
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

