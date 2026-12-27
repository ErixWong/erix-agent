// issue #926：本模块不再 import `markStablePrefix`——Anthropic 缓存断点打标随协议适配器一起退役。
import { answerPendingTailToolUses } from "./pending-tool-result.js";
import { runDeliverables } from "./deliverables.js";
import { EXEC_TOOL_NAME } from "./exec-writes.js";
import { tryParseWrapupJson } from "../reflection/wrapup.js";
import { validateMessages } from "../messages/rounds.js";
import { cloneState } from "./budget.js";
import { blocksFor, hasToolUse, textFromBlocks } from "./messages.js";
// issue #862：终稿正文的「文本化工具调用」形态判据（纯函数，零状态）。
import { textualizedToolCallField } from "./final-text-shape.js";
// issue #1127：强制收尾指令的字面已搬进 `control-text.js`（引擎控制文案的唯一之家）；
// 本模块只在 `ctx.controlStrings` 缺席时拿它退到 zh。
import { controlText } from "./control-text.js";

export const TRUNCATED_TERMINATION_REASONS = new Set([
  "max_rounds_cap",
  "continuation_exhausted",
  "stall",
  "final_guard_unverified",
]);

export const FINAL_GUARD_TERMINATION_REASONS = new Set([
  "end_turn",
  "no_tool",
  "judge_done",
  "max_rounds_cap",
  "stall",
  "continuation_exhausted",
]);

export const FINAL_GUARD_NON_CONTINUABLE_REASONS = new Set([
  "max_rounds_cap",
  "stall",
  "continuation_exhausted",
]);

/**
 * issue #386 切片 3：`FINAL_GUARD_NON_CONTINUABLE_REASONS` 里**允许补跑**的那两类。
 *
 * ⚠ 它不是上面那个集合的改名，也不是它的子集变量：两个集合的**内容都一个字没改**（上面那个仍是
 * 三类，`TRUNCATED_TERMINATION_REASONS` 也不动）。本集合只回答「预算类停机里哪些可以借中途扩轮
 * 的机制再跑一次」，而 `stall` 被**显式排除**——stall 的定义就是「连续无进展」，给它轮次是纯烧钱，
 * 这一条由 `test/loop-guard-extend.test.js` 单独钉住（含 opt-in 下的反向证）。
 *
 * 补跑是否真的发生还取决于另外三个条件（宿主 opt-in / guard 判 `revise` / 扩轮准入与预算闸），
 * 见 `src/loop/orchestrator.js#extendAfterGuard`。
 */
export const FINAL_GUARD_EXTENDABLE_REASONS = new Set([
  "max_rounds_cap",
  "continuation_exhausted",
]);

export function makeTermination(reason, detail) {
  return {
    reason,
    ...(detail === undefined ? {} : { detail: String(detail) }),
  };
}

export function terminationDetailForError(error) {
  return error?.message === undefined ? String(error) : String(error.message);
}

// issue #176：`failed` 终局的根因分类。引擎不解释语义、不维护枚举，只把错误上已有的分类字段
// （`KitError.code`：timeout / rate_limited / auth / server / …；`checkpoint_failed` 已退役）
// 原样透出；没有分类字段时回落到 `unknown`，宿主因此总能在终局里读到该字段。
export function terminationErrorCodeForError(error) {
  const code = error?.code;
  return typeof code === "string" && code.trim() !== ""
    ? code
    : "unknown";
}

// issue #176：additive 字段——只有 `reason === "failed"` 才挂 `errorCode`，
// 其余 reason 的终局形状保持不变（宿主既有 deepEqual 断言不受影响）。
export function withErrorCode(termination, error) {
  if (termination?.reason !== "failed" || termination.errorCode !== undefined) {
    return termination;
  }
  return { ...termination, errorCode: terminationErrorCodeForError(error) };
}

// issue #180（方案 A）：抛错路径同样携带终局载荷。`aborted` 的 run 真花了 token，
// 宿主却只能在 catch 里写 0，因此把已累计量同步进 termination（additive 字段，
// 「abort = 抛错」语义不变）。
export function withTerminationPayload(termination, payload) {
  if (termination?.reason !== "aborted" || termination.usage !== undefined) {
    return termination;
  }
  return {
    ...termination,
    usage: payload.usage,
    rounds: payload.rounds,
    partial: true,
  };
}

export function annotateTermination(error, termination, payload) {
  const target = error && (typeof error === "object" || typeof error === "function")
    ? error
    : (() => {
        const wrapped = new Error(String(error));
        wrapped.cause = error;
        return wrapped;
      })();
  target.termination = termination;
  // issue #180（方案 A）：与 `makeResult` 同一对象口径的 usage/rounds/finalText 挂到
  // 同一个错误对象上（finalText 为已产出的部分终稿，无则为空串）。
  if (payload !== undefined) {
    target.usage = payload.usage;
    target.rounds = payload.rounds;
    target.finalText = payload.finalText ?? "";
  }
  return target;
}

export function terminationReasonForAction(action, continuationExhausted) {
  if (action?.value === "judge_done") return "judge_done";
  if (continuationExhausted) return "continuation_exhausted";
  if (action?.value === "noTool") return "no_tool";
  if (action?.value === "stall") return "stall";
  if (action?.value === "cap") return "max_rounds_cap";
  return "end_turn";
}

// ── issue #386 切片 1：finalGuard payload 的富化（**纯加法**）───────────────────────────────
// 背景：guard 是引擎里唯一**有牙**的复核（它能改写终局），但它从前只拿到 7 个键
// （finalText / findings / messages / round / rounds / signal / termination），验收要用的
// 事实一项都没有，宿主只能去重解析 `messages`（小 run 611 字节，真实 run 几十 KB~MB）。
//
// 纪律（三条，缺一条就退化成假数据）：
//   1. 每个新键都来自引擎**既有**状态（零新采集），现有 7 个键的名字/类型/取值逐字不变；
//   2. 探不到就**不写该键**（不写假值、不写空壳）：`undefined` / 非预期类型一律跳过；
//   3. 每个可变长键都有明确上限，超限时截断并在**同键旁**留一个可判定的 `…Truncated:true`。
// 不改任何裁决语义：本模块只多交事实，accept/skip/revise 的判定与终局 reason 一字未动。

/** 文件台账的**唯一**上限（issue #388）：
 *  `governorState.filesWritten` / `governorState.fileWrites` 的裁剪（orchestrator 的 `trimFilesWritten` /
 *  `trimFileWrites`）与 payload 里对应键的截断（`FINAL_GUARD_PAYLOAD_LIMITS`）都读这一个常量。
 *
 *  为什么必须是共享常量：切片 1 的报告点名过「payload 里一份 50、引擎 `trimFilesWritten` 一份 50」——
 *  改一处就会出现「引擎留着 50 条、payload 只发 30 条」这类隐蔽不一致，而两边都不会报错。
 *  本常量是**台账**口径（条目数），不是字节口径。 */
export const FILE_LEDGER_LIMIT = 50;

/** `finalGuard` payload 各可变长键的上限（超限截断 + 截断标记，见 `buildFinalGuardPayload`）。
 *
 * 上限不是审美：`messages` 才是 payload 的字节大头（30 轮 × 4KB 工具输出 ≈ 130KB），新键必须
 * 小到可以忽略（探针 `scripts/final-guard-probe.mjs` 把「新键总字节 < messages 字节的 2%」
 * 当断言跑）。数值口径：`filesWritten` / `fileWrites` / `toolStats` 取**最新/最活跃**的那一头
 * （旧尾巴丢掉），`taskBrief` / `selfReport` 的文本按 Unicode 码点截断（与 `capTaskBrief` 同口径，
 * 不会切碎代理对）。两个文件台账键的上限都指 `FILE_LEDGER_LIMIT`（同一个数，不是两个 50）。
 */
export const FINAL_GUARD_PAYLOAD_LIMITS = Object.freeze({
  filesWritten: FILE_LEDGER_LIMIT,
  fileWrites: FILE_LEDGER_LIMIT,
  toolStats: 40,
  taskBrief: 2000,
  selfReportText: 2000,
});

/** 按**码点**截断（不按 UTF-16 码元：那会把 emoji/生僻字切成半个）。
 *  @returns {{text:string, truncated:boolean}} */
function capCodePoints(value, limit) {
  const chars = Array.from(String(value ?? ""));
  if (chars.length <= limit) return { text: chars.join(""), truncated: false };
  return { text: chars.slice(0, limit).join(""), truncated: true };
}

/** `Map` → plain object（`JSON.stringify(new Map())` 是 `{}`，宿主会读到空对象）。
 *  保留**调用次数最多**的 `limit` 个工具（calls 降序、同数按名字升序 ⇒ 可复现）；
 *  字段只搬引擎已有的 `calls` / `failures`，不新造统计。
 *  @returns {{stats:Record<string,{calls:number,failures:number}>, truncated:boolean}|null} */
function plainToolStats(toolStats, limit) {
  if (!(toolStats instanceof Map)) return null;
  const rows = [];
  for (const [name, value] of toolStats) {
    rows.push({
      name: String(name),
      calls: Number.isFinite(value?.calls) ? value.calls : 0,
      failures: Number.isFinite(value?.failures) ? value.failures : 0,
    });
  }
  rows.sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const kept = rows.slice(0, limit);
  /** @type {Record<string, {calls:number, failures:number}>} */
  const stats = {};
  for (const row of kept) stats[row.name] = { calls: row.calls, failures: row.failures };
  return { stats, truncated: kept.length < rows.length };
}

/** 写文件台账 → `[{path, round}]`，只留**最后** `limit` 条（= 最新；`governorState.filesWritten`
 *  本来就是 append 顺序）。`round` 缺失时写 `null` 而不是编一个 0（0 是一个合法轮号，编不得）。
 *  @returns {{files:{path:string,round:number|null}[], truncated:boolean}|null} */
function plainFilesWritten(filesWritten, limit) {
  if (!Array.isArray(filesWritten)) return null;
  const rows = [];
  for (const entry of filesWritten) {
    if (entry === null || typeof entry !== "object") continue;
    rows.push({
      path: String(entry.path ?? ""),
      round: Number.isFinite(entry.round) ? entry.round : null,
    });
  }
  const kept = rows.slice(Math.max(0, rows.length - limit));
  return { files: kept, truncated: kept.length < rows.length };
}

/** 原始写路径台账 → `[{path, round, tool}]`（issue #388）。
 *
 *  与 `plainFilesWritten` 的区别只有一处，但那一处是本单的根因：这里的 `path` 是
 *  `tool_use.input[pathKey]` 的**原始值**（逐字，不摘要、不截断），可以直接拿去 `stat()`；
 *  `filesWritten[].path` 是 judge timeline 的 40 码点摘要（`summarizeArgument`，且不带截断标记）。
 *  三个键总是写全（`round` 探不到写 `null`，`tool` 探不到写 `""`）：形状固定，宿主不用判空。
 *
 *  @returns {{files:{path:string,round:number|null,tool:string}[], truncated:boolean}|null}
 */
function plainFileWrites(fileWrites, limit) {
  if (!Array.isArray(fileWrites)) return null;
  const rows = [];
  for (const entry of fileWrites) {
    if (entry === null || typeof entry !== "object") continue;
    rows.push({
      path: String(entry.path ?? ""),
      round: Number.isFinite(entry.round) ? entry.round : null,
      tool: typeof entry.tool === "string" ? entry.tool : "",
      // issue #711 乙：第四个键只在 **exec 来源**条目上出现（`heredoc` / `redirect` / `tee` / `sed-i`）。
      // 写工具条目**不写**这个键：#386 的纪律是「探不到就不写」，不是补一个 `""`，
      // 而且写工具条目的形状已被既有用例逐字钉住（不得回改）。
      ...(typeof entry.via === "string" && entry.via !== "" ? { via: entry.via } : {}),
    });
  }
  const kept = rows.slice(Math.max(0, rows.length - limit));
  return { files: kept, truncated: kept.length < rows.length };
}

/** run 累计 usage → plain object（只搬引擎自己写的四个计数，不做换算、不补 0）。 */
function plainUsage(usage) {
  if (usage === null || typeof usage !== "object") return undefined;
  const out = {};
  for (const key of ["input_tokens", "output_tokens", "cacheRead", "cacheWrite"]) {
    if (Number.isFinite(usage[key])) out[key] = usage[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 模型最后一次 wrap-up 对象（**已归一化**的那一份，不重新解析）→ JSON-safe 的 `{done,summary,output,findings}`。
 *
 *  `findings` **不是**从这里原样搬的：它取 `ctx.declaredFindings`（即 payload 的 `findings` 键），
 *  两者同源 ⇒ 永远不会出现「`findings` 有值而 `selfReport` 缺该键」的分裂。
 *  @returns {{report:object, summaryTruncated:boolean, outputTruncated:boolean}|null} */
function plainSelfReport(raw, findings, limit) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const summary = capCodePoints(raw.summary, limit);
  const output = capCodePoints(raw.output, limit);
  const report = { done: raw.done === true, summary: summary.text, output: output.text };
  if (findings !== undefined) report.findings = findings;
  return {
    report,
    summaryTruncated: summary.truncated,
    outputTruncated: output.truncated,
  };
}

/**
 * 组装 `finalGuard` 的 payload。
 *
 * 前 7 个键（`finalText` / `findings` / `messages` / `round` / `rounds` / `signal` / `termination`）
 * 是既有契约，名字、类型、取值与顺序**逐字不变**（`test/loop-final-guard.test.js` 钉住）。
 * 其后全是 issue #386 的加法键，每个都「探不到就不写」。
 *
 * @param {object} ctx 引擎侧终局上下文（`createTerminationManager` 的入参）
 * @param {string} reason 终局 reason
 * @param {string|undefined} detail 终局 detail
 * @param {number} attempt 第几次 guard 调用（1 起，单调递增）
 * @returns {object} 可直接 `JSON.stringify` 的 payload（无 Map、无函数、无循环引用、无 Error）
 */
export function buildFinalGuardPayload(ctx, reason, detail, attempt) {
  const payload = {
    finalText: ctx.finalText,
    findings: ctx.declaredFindings,
    messages: cloneState(ctx.messages),
    round: ctx.rounds,
    rounds: ctx.rounds,
    signal: ctx.toolSignal,
    termination: makeTermination(reason, detail),
  };
  // ── 以下为 issue #386 加法键。顺序固定，便于宿主与探针逐键对账。
  if (typeof ctx.cwd === "string") payload.cwd = ctx.cwd;
  if (typeof ctx.runId === "string") payload.runId = ctx.runId;
  const files = plainFilesWritten(ctx.filesWritten, FINAL_GUARD_PAYLOAD_LIMITS.filesWritten);
  if (files !== null) {
    payload.filesWritten = files.files;
    if (files.truncated) payload.filesWrittenTruncated = true;
  }
  // issue #388：原始写路径（可直接 `stat()`）。与 `filesWritten` 的分工写进契约：
  // `filesWritten` = 提示用摘要，`fileWrites` = 机器判据用原值。
  const writes = plainFileWrites(ctx.fileWrites, FINAL_GUARD_PAYLOAD_LIMITS.fileWrites);
  if (writes !== null) {
    payload.fileWrites = writes.files;
    if (writes.truncated) payload.fileWritesTruncated = true;
  }
  if (isFileWritesBlind(ctx.toolStats, ctx.fileWrites)) payload.fileWritesBlind = true;
  // issue #711：exec 写形态的三面（**计数面**、**未解析面**、**盲区旗**），都是加法键，探不到就不写。
  //   - `execWriteCount`：出现写形态（heredoc / `>` / `>>` / `tee` / `sed -i`）的 exec **命令条数**，
  //     解析不出目标也算 —— 它说的是「这里有写、我不全知道」，不是「我写了几次文件」。
  //   - `execWriteUnresolvedCount`（阻断④）：这些写形态里「没进台账」的**目标个数**（目标解析不出 /
  //     结构读不懂 / 被截断 / 不可执行）—— 比一个布尔更可诊断（「有几个我没解析出来」）。
  //     不透明包装（`bash -c '… > …'`）处它数的是载荷里的写形态个数（上界 32）⇒ 是**下界**（至少这么多处
  //     没解析），不是精确目标数；判据 6。
  //   - `fileWritesBlindToExec`：`execWriteUnresolvedCount > 0` ⇒ 台账对 exec 不完整，宿主别把
  //     「台账没东西」读成「没写文件」。**不再看「台账里有没有 exec 条目」**：混合命令
  //     `echo a > known && echo b > "$OUT"` 有已知条目但仍有未解析的一半 ⇒ 旗必须举。
  // 与 #386 的 `fileWritesBlind` 并存不合并：那条是「台账完全空 + 跑过 exec」的粗旗，
  // 这条是「读过命令内容」的细旗（见 `isFileWritesBlind` 的分工注释）。裁决一字未动。
  const execWriteCount = Number.isSafeInteger(ctx.execWriteCount) && ctx.execWriteCount > 0 ? ctx.execWriteCount : 0;
  if (execWriteCount > 0) payload.execWriteCount = execWriteCount;
  const execWriteUnresolvedCount = Number.isSafeInteger(ctx.execWriteUnresolvedCount)
    && ctx.execWriteUnresolvedCount > 0 ? ctx.execWriteUnresolvedCount : 0;
  if (execWriteUnresolvedCount > 0) {
    payload.execWriteUnresolvedCount = execWriteUnresolvedCount;
    payload.fileWritesBlindToExec = true;
  }
  const stats = plainToolStats(ctx.toolStats, FINAL_GUARD_PAYLOAD_LIMITS.toolStats);
  if (stats !== null) {
    payload.toolStats = stats.stats;
    if (stats.truncated) payload.toolStatsTruncated = true;
  }
  if (typeof ctx.taskBrief === "string" && ctx.taskBrief !== "") {
    const brief = capCodePoints(ctx.taskBrief, FINAL_GUARD_PAYLOAD_LIMITS.taskBrief);
    payload.taskBrief = brief.text;
    if (brief.truncated) payload.taskBriefTruncated = true;
  }
  const selfReport = plainSelfReport(
    ctx.selfReport,
    ctx.declaredFindings,
    FINAL_GUARD_PAYLOAD_LIMITS.selfReportText,
  );
  if (selfReport !== null) {
    payload.selfReport = selfReport.report;
    if (selfReport.summaryTruncated) payload.selfReportSummaryTruncated = true;
    if (selfReport.outputTruncated) payload.selfReportOutputTruncated = true;
  }
  const usage = plainUsage(ctx.usage);
  if (usage !== undefined) payload.usage = usage;
  if (typeof ctx.elapsedMs === "function") {
    const elapsed = ctx.elapsedMs();
    if (Number.isFinite(elapsed)) payload.elapsedMs = elapsed;
  }
  if (Number.isSafeInteger(attempt) && attempt > 0) payload.attempt = attempt;
  if (Number.isSafeInteger(ctx.finalGuardRetryLimit)) {
    payload.guardBudget = ctx.finalGuardRetryLimit;
  }
  return payload;
}

export function createTerminationManager(ctx) {
  // issue #386：`attempt` 是「这是第几次 guard 调用」（1 起，单调递增）。计数器放在本模块的闭包里
  // 而不是 `guardMetrics`：后者是**结果**计数（verified/skipped/revised/unverified/guard_error），
  // 一个 run 里多次 revise 会让它们分散增长，反推不出调用序号。
  let guardAttempt = 0;
  const callFinalGuard = async (reason, detail) => {
    guardAttempt += 1;
    const payload = buildFinalGuardPayload(ctx, reason, detail, guardAttempt);
    // ── issue #881（新事件，纯加法）：交付物判据这次**判不了** ⇒ 说出来 ──────────────────
    // 现场：#711 让 exec 落盘进台账，但「看不见」只写在 payload 的三个盲区键里——宿主不读 payload
    // 就只会看到「判据通过」，与「真的通过」无法区分；裸 `--require-deliverable` 命中盲区时返回
    // `ok:true` + 一句 detail，人眼面什么都没变。这条事件就是「这次判不了」唯一 durable 的副本
    //（三个计数只在 payload 里、随内存消失）⇒ 分级表 `fact`（`src/loop/event-tiers.js`）。
    // 判定**直接读刚构造好的 payload 自己的三个键**（任一成立即盲区），不另写一份判定逻辑——
    // 两份口径迟早会漂。**不在 `buildFinalGuardPayload` 里发**：它是导出的纯构造器，测试与
    // `scripts/final-guard-probe.mjs` 当纯函数调，在里面发事件会让纯函数产生副作用。
    // **one-shot**：本函数按 `guardAttempt` 1..3 反复调（guard 判 revise ⇒ 补做 ⇒ 再来一次），
    // 不设旗标一个 run 会发 3 条。旗标 `ctx.deliverableBlindEmitted` 住在 `runLoopState`，与
    // `finalTextShapeEmitted` / `lowBudgetInjectFired` 同族（本次进程的现场，不是跨 resume 的
    // 持久判据）。**中性事实**：不改任何裁决（`ok:true` 语义一字未动，见 `bin/final-guard.js` 的
    // `createDeliverableChecks`）。载荷：`runId` 只在宿主传了时才写键（与 #182 /
    // #862 同口径，引擎不自编标识），两个计数**只在 payload 里有值时才写**。
    // 三个键的读法套一个**局部视图类型**：`buildFinalGuardPayload` 的返回声明是 `object`（#417 的
    // strict 存量债，本单不还），而这里只是**读同一份 payload**、不另造一份事实。
    const blindView = /** @type {{ fileWritesBlind?: boolean, fileWritesBlindToExec?: boolean, execWriteCount?: number, execWriteUnresolvedCount?: number }} */ (
      payload
    );
    const deliverableBlind = blindView.fileWritesBlind === true
      || blindView.fileWritesBlindToExec === true
      || (blindView.execWriteUnresolvedCount ?? 0) > 0;
    if (deliverableBlind && ctx.deliverableBlindEmitted !== true) {
      ctx.deliverableBlindEmitted = true;
      // 与本文件其余发射点同一口径：先接住 `ctx.emitEvent` 再调（直调会多造一族被调名，
      // `test/event-tier-coverage-743.test.js` 的 T11 正是拦这个）。
      const emitEvent = ctx.emitEvent;
      emitEvent({
        type: "deliverable_blind",
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        round: ctx.rounds,
        ...(blindView.execWriteCount === undefined ? {} : { execWriteCount: blindView.execWriteCount }),
        ...(blindView.execWriteUnresolvedCount === undefined
          ? {}
          : { execWriteUnresolvedCount: blindView.execWriteUnresolvedCount }),
      });
    }
    // ── issue #386 切片 2 R2：**每次**调用 guard 之前核一遍宿主声明的交付物判据 ─────────────
    // 「每次」是核心：guard 判 revise → 模型补做 → 下一轮 attempt 的判据自动重算，补做之后才可能
    // 拿到 verified。只核一次（比如只在第一次调用前核）会把「补做后通过」的 run 永久拦在门外。
    //
    // 判据拿到的 `payload` 就是**这次**要交给 guard 的那一份事实（`buildFinalGuardPayload` 的输出，
    // 此时还没挂 `deliverables` 键，所以宿主判据看不到自己的结论——不会出现自我指涉的判据）。
    // 结果随后**写回同一份 payload**：guard 因此能看见机器判据的结论，而不只是模型的自报。
    const deliverables = ctx.deliverables;
    let deliverablesAllPassed = true;
    let deliverablesFailed = 0;
    // issue #435：**失败的条目本身**要带出去。宿主声明的判据是「什么算交付完成」的唯一表达，
    // 所以「哪几条没过、为什么」只有它自己说得清；补齐轮（`orchestrator.js` 的
    // `deliverableGapAfterStop`，#435 的 `judge_done` 与 #436 的预算类停机共用那一个闭包）
    // 要把它写进引擎控制消息，模型才知道该补什么。
    // 形状与 payload 里那份 `deliverables` 同源（同一次 `runDeliverables` 的结果），不重算。
    let deliverablesFailures = [], failedChecks = /** @type {{name:string, detail?:any}[]} */ ([]);
    if (deliverables !== undefined) {
      const outcome = await runDeliverables(deliverables, payload, {
        timeoutMs: ctx.finalGuardTimeout,
      });
      payload.deliverables = outcome.results;
      payload.deliverablesAllPassed = outcome.allPassed;
      ctx.guardMetrics.deliverables_checked += outcome.checked;
      ctx.guardMetrics.deliverables_failed += outcome.failed;
      deliverablesAllPassed = outcome.allPassed;
      deliverablesFailed = outcome.failed;
      const failedResults = outcome.results.filter((result) => result.ok !== true); deliverablesFailures = failedResults; failedChecks = /** @type {{name:string, detail?:any}[]} */ (failedResults);
    }
    let timeoutId;
    try {
      const finalGuard = ctx.finalGuard;
      const guardPromise = Promise.resolve().then(() => finalGuard(payload));
      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          const error = new Error("Final guard timed out");
          error.code = "timeout";
          reject(error);
        }, ctx.finalGuardTimeout);
      });
      const awaitWithAbort = ctx.awaitWithAbort;
      const decision = await Promise.race([
        awaitWithAbort(guardPromise),
        timeoutPromise,
      ]);
      if (decision?.action === "accept") {
        const emitEvent = ctx.emitEvent;
        // ── issue #386 切片 2 R3：**机器闸门**。guard 说 accept，但宿主声明的判据没过 ⇒
        // 不许盖 `verified` 章（这就是「橡皮章」的解药：机器证据压过 LLM 意见）。
        // 只改 `verification`，**不动** `termination.reason`：闸门不引入新的停机原因，
        // `final_guard_unverified` 那条既有路径也一字未改（它在 orchestrator 里，不在这里）。
        // 未声明 `deliverables` 时 `deliverablesAllPassed` 恒为 true ⇒ 这条分支永不进入（纯加法）。
        if (!deliverablesAllPassed) {
          ctx.guardMetrics.unverified += 1;
          ctx.verification = { status: "unverified", reason: "deliverables_failed" };
          emitEvent({
            type: "final_guard",
            round: ctx.rounds,
            action: "accept",
            deliverables_failed: deliverablesFailed,
          });
          // issue #435：把失败清单一起带出去（`deliverablesAllPassed:false` 是「控制流要用的那一位」，
          // `deliverablesFailures` 是「补齐轮要念给模型听的那几句」）。两个都是**同一次核验**的结果。
          return {
            action: "accept",
            deliverablesAllPassed: false,
            deliverablesFailed,
            deliverablesFailures,
          };
        }
        ctx.guardMetrics.verified += 1;
        ctx.verification = { status: "verified" };
        emitEvent({
          type: "final_guard",
          round: ctx.rounds,
          action: "accept",
          // 新增字段只在声明了判据时出现（未声明 ⇒ 事件形状与今天逐字一致）。
          ...(deliverables === undefined ? {} : { deliverables_failed: 0 }),
        });
        return { action: "accept" };
      }
      if (
        decision?.action === "skip"
        && typeof decision.reason === "string"
        && decision.reason.length > 0
      ) {
        ctx.guardMetrics.skipped += 1; recordGuardVerdict("skip", decision.reason, { failures: failedChecks });
        const emitEvent = ctx.emitEvent;
        // ── issue #392：**机器判据在任何 guard 裁决下都算数** ─────────────────────────────
        // `skip` 的意思是「guard 这次没验」（没有捕获证据 / 没有可抽取候选 / 宿主自己放弃），
        // 不是「交付物没交付」。它从前把机器证据整包丢掉，两个方向的代价都是真的：
        //   · 判据全通过的 run 永远拿不到 `verified`（真上游：`erix chat --final-guard
        //     --require-deliverable` 且交付物真在盘上 ⇒ 退出码 4）；
        //   · 判据失败的 run 报 `skipped`（状态说「没验」，而机器其实说了「没过」）。
        // 两条都以「证据优先于『我验不了』」收口：
        //   · 有失败 ⇒ `unverified / deliverables_failed`（与 accept 那格同一个 reason、同一个形状）
        //   · 全通过 ⇒ `verified` + `reason: "machine_only"`（机器证据本身构成验收，但**可区分**：
        //     它不是 guard 验收，宿主据此知道自己该收紧判据）
        // 未声明 `deliverables` 时这两条都不进入 ⇒ 逐字回到今天（`test/loop-deliverables.test.js`
        // 的 R4-1 回归锚钉的就是这一格）。
        if (deliverables !== undefined) {
          if (!deliverablesAllPassed) {
            ctx.guardMetrics.unverified += 1;
            ctx.verification = { status: "unverified", reason: "deliverables_failed" };
            emitEvent({
              type: "final_guard",
              round: ctx.rounds,
              action: "skip",
              reason: decision.reason,
              deliverables_failed: deliverablesFailed,
            });
            return { action: "skip", reason: decision.reason };
          }
          // 这个键**只**在这一格出现：未声明 / accept / revise / error / skip+失败 都不写它
          // （`deliverables_machine_only` 就是「这条 verified 不是 guard 给的」的可计数凭据）。
          ctx.guardMetrics.deliverables_machine_only =
            (ctx.guardMetrics.deliverables_machine_only ?? 0) + 1;
          ctx.verification = { status: "verified", reason: "machine_only" };
          emitEvent({
            type: "final_guard",
            round: ctx.rounds,
            action: "skip",
            reason: decision.reason,
            deliverables_failed: 0,
            machine_only: true,
          });
          return { action: "skip", reason: decision.reason };
        }
        ctx.verification = { status: "skipped", reason: decision.reason };
        emitEvent({
          type: "final_guard",
          round: ctx.rounds,
          action: "skip",
          reason: decision.reason,
        });
        return { action: "skip", reason: decision.reason };
      }
      if (
        decision?.action === "revise"
        && typeof decision.message === "string"
        && decision.message.length > 0
      ) {
        ctx.guardMetrics.revised += 1; recordGuardVerdict("revise", "unverified", { message: decision.message, failures: failedChecks });
        const emitEvent = ctx.emitEvent;
        emitEvent({
          type: "final_guard",
          round: ctx.rounds,
          action: "revise",
          reason: "unverified",
        });
        return { action: "revise", message: decision.message };
      }
      throw new TypeError("finalGuard returned an invalid decision");
    } catch (error) {
      if (ctx.signal?.aborted) {
        const throwIfAborted = ctx.throwIfAborted;
        throwIfAborted(ctx.signal);
      }
      const errorReason = error?.code === "timeout"
        || error?.name === "TimeoutError"
        ? "timeout"
        : "error";
      ctx.guardMetrics.unverified += 1; recordGuardVerdict("error", errorReason, { message: terminationDetailForError(error), failures: failedChecks });
      ctx.guardMetrics.guard_error += 1;
      const emitEvent = ctx.emitEvent;
      // ── issue #392：guard 崩了 / 超时，机器判据仍然算数（**只有一个方向**）────────────────
      // 判据**有失败** ⇒ `unverified / deliverables_failed`：机器给出了「没过」这个可判定结论，
      // 它比「guard 崩了，所以不知道」更强，而且它与 accept/skip 两格是同一个 reason、同一个形状。
      // 判据**全通过** ⇒ **刻意保持 `error`**：guard 抛异常/超时是**基础设施故障**（宿主回调写错、
      // 依赖挂了），把它升级成 `verified: machine_only` 等于用一条机器判据盖掉一次真实的故障——
      // 宿主会以为「这条 verified 至少是机器验过的」，而这次 run 的 guard 面根本没跑成。
      // 未声明 `deliverables` ⇒ 逐字回到今天（这一格是回归锚的一半）。
      if (deliverables !== undefined && !deliverablesAllPassed) {
        ctx.verification = { status: "unverified", reason: "deliverables_failed" };
        emitEvent({
          type: "final_guard",
          round: ctx.rounds,
          action: "error",
          reason: errorReason,
          deliverables_failed: deliverablesFailed,
        });
        return { action: "error", reason: errorReason };
      }
      ctx.verification = {
        status: "error",
        reason: errorReason,
        detail: terminationDetailForError(error),
      };
      emitEvent({
        type: "final_guard",
        round: ctx.rounds,
        action: "error",
        reason: errorReason,
        ...(deliverables === undefined ? {} : { deliverables_failed: deliverablesFailed }),
      });
      return { action: "error", reason: errorReason };
    } finally {
      clearTimeout(timeoutId);
    }
  };

  // issue #475：强制收尾里**保留 `hasFinalDraft()` 截断语义**的那三条 reason（函数作用域内私有，**不导出**）。
  // 它回答的是「这一路的停机是被预算/截断掐断的吗」，只有这一问需要「末轮正文非空也要再问一发」；
  // 其余 reason 一律只看「手里有没有终稿正文」。**不复用** `TRUNCATED_TERMINATION_REASONS`：那个集合还含
  // `final_guard_unverified`，而它今天从不走到强制收尾（两个调用点只喂 `stop` 动作与 `max_rounds_cap`）。
  // **为什么开在函数里而不是模块顶层**：原 `docs-drift-check --self-test` 的三个变异体把靶子钉在
  // `termination.js:111`（`terminationReasonForAction`）与 `:116`（`max_rounds_cap` 字面量）上，模块顶层插 19 行
  // 会把这两个声明行推走 ⇒ 自测报「变异没落上」（按 #210 R2，变异没落上就算失败）。位置选在这里，
  // 111 / 116 两个声明行**一字不动**，契约的符号锚点与自测变异体同时成立。
  const FORCED_FINAL_TRUNCATED_REASONS = new Set([
    "max_rounds_cap",
    "stall",
    "continuation_exhausted",
  ]);

  const hasFinalDraft = () => (
    ctx.finalText.trim() !== ""
    && ctx.roundStopReason === "end_turn"
    && !hasToolUse(ctx.lastAssistantContent)
    // issue #1029：正文是「被文本化的工具调用」时**不算终稿** —— 否则强制收尾那一发永远不发，
    // 一段标记文本直接被当成结论收下（真机：末轮 DSML 的 run 全部落在预算边界上）。
    // 判据复用 #862 的同一份实现（含 stripCode：代码块/行内代码里引用标记不算命中）。
    && textualizedToolCallField(ctx.finalText).finalTextShape === undefined
  );

  const forceFinalIfNeeded = async (reason) => {
    // ── issue #467：`judge_done` 必须在白名单里 ────────────────────────────────────────────────────────
    // 病灶：评审卡是 end_turn 轮的**后置**调用（`orchestrator.js` 的 `isEndTurn` 门），于是存在一种形状：
    // 模型末轮**只出 reasoning 不出正文**（真机：167 个 reasoning delta + 0 个正文字块），judge 仍按
    // `done:true / confidence>=0.7` 直接终局 ⇒ 白名单不含 `judge_done` 时，那条路上
    // `hasFinalDraft()` 的三个条件里后两项与 `isEndTurn` 同式、恒真 ⇒ 它**只等价于「正文非空吗」**，
    // 而那个「正文非空」恰好就是我们要的判据——早就写好了，只是这条路一个字节都没读它。
    // 真机形状：宿主时间线上最后一条可见内容是评审卡，模型没有终稿（同库 90 次 `judge_done` 里 6 次）。
    //
    // 为什么放开不会「收不住」：这条结构上开不出新轮——下面那次请求是 `tools: []`（无工具面，写
    // 「我还得去改 X」也不会执行任何东西）、调用点在本轮记录落盘之后、`rounds` 与 termination reason
    // 都不变、`ctx.forcedFinal` 一次性不重试。而成本由 `hasFinalDraft()` 兜住：末轮已有正文就一发不发
    // （真机账：90 次里挡掉 84 次，只有真需要的那 6 次掏钱）。
    //
    // ── issue #475：判据从**原因枚举**下沉到**状态** ────────────────────────────────────────────────
    // #467 的修法是往白名单上贴一条 `judge_done`，而白名单回答的是一个状态问题（手里有没有终稿正文），
    // 所以它天然会漏：把停机 reason 全集穷举一遍，未覆盖的是且仅是 `end_turn` / `no_tool`（`aborted`
    // 结构上不经过本收口点），而这两格上「末轮只出 reasoning ⇒ 终局零正文」与 #467 完全同构。
    // 现在判据自己说话：
    //   · 被预算/截断掐断的（`FORCED_FINAL_TRUNCATED_REASONS`）→ 沿用 `hasFinalDraft()`（它的判据
    //     本身在 #1029 之后多了一条「文本化工具调用不算终稿」，见上面那个函数）；
    //   · 其余 reason（`end_turn` / `no_tool` / `judge_done` / 未来新增的）→ 只看「终稿正文是否为空」。
    // ⇒ 对未来新增的 reason 免疫（不再需要「新增一个 reason 就记得回来贴一条」），且 `judge_done` 的
    //   口径**实际没变**：评审卡是 end_turn 轮的后置调用，那条路上 `hasFinalDraft()` 的后两个条件与
    //   `isEndTurn` 同式、恒真 ⇒ 它与「正文非空吗」等价（#467 上面那段已经写过这件事）。
    // 成本面：`end_turn` / `no_tool` 只在**哑局**（终稿正文为空）才多一发请求，末轮有正文照旧一发不发；
    // `tools: []` + `ctx.forcedFinal` 一次性 ⇒ 开不出新轮、不重试，与 #467 同一道界。
    // ⚠ 二阶风险不在本单里改：`FINAL_GUARD_TERMINATION_REASONS` **含** `end_turn` / `no_tool`，宿主接了
    //   finalGuard 时这两格本来就会跑 guard；「guard 覆盖了这两格」≠「这两格是安全的」。
    if (
      ctx.forcedFinal
      || !(FORCED_FINAL_TRUNCATED_REASONS.has(reason)
        ? !hasFinalDraft()
        : ctx.finalText.trim() === "")
      || process.env.ERIX_NO_FORCED_FINAL?.trim() === "1"
    ) return;

    // issue #1029：终稿被判成「文本化的工具调用」而补发收尾时，正文里**可能**本来就有一段真结论
    // （裸子串误伤：正文直接写了 `<invoke>` 之类）。这一句让收尾那一发保留它，而不是把答案换掉。
    // 复用同一个检测器，不写第二套判据：就是 hasFinalDraft 里那一刀的同一个函数。
    const textualizedDraft = textualizedToolCallField(ctx.finalText).finalTextShape !== undefined;
    // issue #1127：这句是引擎自写的控制文本，字面家已搬进 `src/loop/control-text.js`（`ctx.controlStrings`
    // 由 orchestrator 按 `config.run.controlTextLanguage` + task brief 选好语言后递进来）。
    // 缺省中文 brief 下 `ctx.controlStrings` 就是 `controlText("zh")` ⇒ 文本与今天逐字相同；
    // 没递（外部直接使 `createTerminationManager`，如单测）时退到 zh，与旧行为一致。
    const controlStrings = ctx.controlStrings ?? controlText("zh");
    const instruction = {
      role: "user",
      // issue #323：强制收尾指令是引擎自写的控制文本，打 marker 防 judge 自读回（主模型仍可见）。
      meta: { source: "judge-control" },
      content: [{
        type: "text",
        text: controlStrings.forcedFinal({ reason, textualizedDraft }),
      }],
    };
    // ── issue #394：注入**之前**先结清尾部悬空 `tool_use` ────────────────────────────────────
    // 病根不在判据也不在构造器，而在「结清点只有一个」：#393 把结清动作放进了 orchestrator 的
    // `applyGovernorExtension` 闭包，而**本函数是另一个注入点**（强制收尾的指令也是引擎自写的 user
    // 控制文本）。于是「被截断的工具调用轮」——`stopReason:"max_tokens"` 且 content 带 `tool_use`
    // （`src/messages/openai-normalization.js#normalizeOpenAIStopReason` 的 `length → max_tokens`、
    // Anthropic 原生 `max_tokens` 同理）——在续写预算用尽时尾部正是一条没有 `tool_result` 的
    // `assistant[tool_use]`；先 push 指令、再 `validateMessages(..., { allowPendingToolUse: true })`
    // 而该档唯一容忍的形状是「悬空 `tool_use` 之后什么都没有」⇒ 必然抛 ⇒ `runToolLoop` reject
    // `invalid_messages`、**终稿丢失**（默认关就复现，只花 1 次请求）。
    //
    // 结清动作走共享实现（`src/loop/pending-tool-result.js`，判据 / 结果块 / 正文三件事实都在那一份里），
    // 入账回调由 orchestrator 在建 termination manager 时注入——本模块不持有 store、不碰 persist。
    // 畸形尾巴（`tool_use` 的 id 读不出来）沿用 #393 的退路 B：共享实现不结清，下面那条
    // `validateMessages` 继续如实报 `invalid_messages`（不在这里发明第三种兜底）。
    await answerPendingTailToolUses(ctx.messages, {
      round: ctx.rounds,
      executedToolIds: ctx.executedToolIds,
      messageRounds: ctx.messageRounds,
      onMessage: ctx.journalPendingTailToolResult,
    });
    ctx.messages.push(instruction);
    ctx.messageRounds.set(instruction, ctx.rounds);
    validateMessages(ctx.messages, { allowPendingToolUse: true });
    // issue #926：旧 Anthropic 缓存打标（`markStablePrefix`）已退役——OpenAI 前缀缓存自动。
    // `.slice()` 同上：交给 provider 的必须是快照，不是实时 `ctx.messages` 的引用。
    const request = {
      system: ctx.mainSystem,
      messages: ctx.messages.slice(),
      tools: [],
      signal: ctx.signal,
      // issue #419 ② 的**终态裁定：有意不发 `reasoning_effort`**（见 CHANGELOG #419 ① 的覆盖面清单里
      // 「强制收尾」那一格）：强制收尾同时是终稿正文载体（`finalText` / `declaredFindings` / `selfReport`
      // 都从它取），预算用 run 的 `maxTokens`（不是归一化那种 120 小预算）⇒ 不适用「小预算被思考吃光」的现场。
    };
    if (ctx.maxTokens !== undefined) request.maxTokens = ctx.maxTokens;
    if (ctx.temperature !== undefined) request.temperature = ctx.temperature;
    if (ctx.topP !== undefined) request.topP = ctx.topP;
    const awaitWithAbort = ctx.awaitWithAbort;
    const response = await awaitWithAbort(ctx.provider.chat(request));
    const addUsage = ctx.addUsage;
    const estimateMessageTokens = ctx.estimateMessageTokens;
    // issue #438：强制收尾是**引擎自己发起**的调用（不是模型自己想说话）⇒ 只进 engine 桶。
    // 它发生在最后一条轮记录落盘之后 ⇒ 这笔开销只出现在 run 级 `result.engineUsage` 上。
    addUsage(response, estimateMessageTokens(ctx.messages), { account: "engine" });
    const content = blocksFor(response?.content);
    const assistant = { role: "assistant", content };
    ctx.messages.push(assistant);
    ctx.messageRounds.set(assistant, ctx.rounds);
    ctx.lastAssistantContent = content;
    ctx.roundStopReason = response?.stopReason;
    const responseText = textFromBlocks(content);
    const wrapup = ctx.wrapupEnabled && response?.stopReason === "end_turn"
      ? tryParseWrapupJson(responseText)
      : null;
    ctx.finalText = wrapup === null
      ? responseText
      : wrapup.output || wrapup.summary;
    ctx.declaredFindings = wrapup?.findings;
    // issue #386：强制收尾同样产出一份 wrap-up（与 `declaredFindings` 同源、同一时刻），
    // 所以自报对象也要跟着换——否则 guard 拿到的是收尾**之前**那份自报，甚至没有。
    ctx.selfReport = wrapup ?? undefined;
    ctx.forcedFinal = true;
    const emitEvent = ctx.emitEvent;
    emitEvent({ type: "forced_final", round: ctx.rounds, reason });
  };

  const makeResult = (reason, detail, error) => {
    // issue #176：成功返回路径上 `failed` 目前不是可达 reason（失败统一走 fail() 抛错），
    // 此处只保持与抛错路径同一口径的字段规则，避免两条终路形状分叉。
    const termination = withErrorCode({
      ...makeTermination(reason, detail),
      ...(ctx.forcedFinal ? { forcedFinal: true } : {}),
    }, error);
    return {
      finalText: forcedFinalFallbackApplies() ? FORCED_FINAL_FALLBACK_TEXT : ctx.finalText,
      messages: ctx.messages,
      transcript: [...ctx.messages],
      rounds: ctx.rounds,
      truncated: TRUNCATED_TERMINATION_REASONS.has(termination.reason),
      termination,
      // issue #1219（新键，纯加法，**只在 reflection 生效时出现**）：扩轮额度状态。
      // `ctx.extensionState` 缺席（reflection 未生效）⇒ 没事实 ⇒ 不写键，绝不写 `false`/`null`。
      // 宿主据此区分 `max_rounds_cap` 来自「扩轮额度用完」还是其他原因；
      // **本键不改任何终态语义**——`termination` / `rounds` / `usage` / `verification` 一字未动。
      ...(ctx.extensionState === undefined
        ? {}
        : {
          extensionCount: ctx.extensionState.extensionCount,
          maxExtensions: ctx.extensionState.maxExtensions,
        }),
      verification: {
        ...ctx.verification,
        ...(lastGuardVerdict === undefined ? {} : { guardVerdict: lastGuardVerdict }),
        metrics: { ...ctx.guardMetrics },
      },
      ...(ctx.currentRunState === undefined
        ? {}
        : { runState: cloneState(ctx.currentRunState) }),
      usage: ctx.usage,
      // issue #438（新键，纯加法）：`usage` 的**分账**。`usage` = 两者逐字段相加（缺键当 0），
      // 口径与形状一字未动。`modelUsage` = 主循环自己的响应（含续写每一发）；
      // `engineUsage` = 引擎自发起的调用（judge / 收尾归一化 / 折叠摘要 / 强制收尾）。
      // `finalGuard` 是宿主回调 ⇒ 两边都不计。
      modelUsage: ctx.modelUsage,
      engineUsage: ctx.engineUsage,
      compactionStats: ctx.compactionStats,
      // 错误账单（issue #109 第 1 步）：可靠交付通道之二；默认空数组（schema 冻结）。
      // completionErrors 由第 4 步接线（收尾失败不覆盖主结果）。
      unpersisted: ctx.errorLedger.toUnpersisted(),
      completionErrors: [],
      // issue #476（新键，纯加法，只在真的兜底时出现）：`finalText` 是**引擎兜底文案**，不是模型正文。
      // 宿主因此能分支处理（例如「没有可交付结论」⇒ 转人工 / 重跑），不必去比字符串。
      ...(forcedFinalFallbackApplies() ? { finalTextFallback: true } : {}),
      // issue #862（新键，纯加法，**只在命中时出现**）：终稿正文本身是一段**被文本化
      // 的工具调用**（上游把 tool call 编进了 `content`，引擎那一轮只看到「无 `tool_use`
      // + `end_turn`」）。缺席 = 未命中，**绝不写 `false`**（与 `finalTextFallback` 同一
      // 条「没事实就没键」的口径）。判据住在 `src/loop/final-text-shape.js`；**本键不改
      // 任何终态语义**——`termination.reason` 仍是 `end_turn`，`rounds` / `usage` /
      // `verification` 一个字节都不动（停门是修法 B，单开一单）。
      ...textualizedToolCallField(ctx.finalText),
    };
  };

  // issue #476：兜底判据的**唯一一处**（`makeResult` 的 `finalText` 与 `finalTextFallback` 两处都读它）。
  // 两个条件缺一不可：① 强制收尾真的跑过（`forcedFinal`）—— 没跑过时正文为空是今天的正常形状
  // （`ERIX_NO_FORCED_FINAL=1`、或末轮本来就只出 reasoning 而这一路不收尾的 run），不许凭空造正文；
  // ② 终局正文仍是空白（空白也算空）。判据落在 `makeResult` 而不是收尾那一发里：guard 判 `revise`
  // 之后治理可能继续、`finalText` 会被后续轮次重写，兜底只能按**最终**状态判。
  const forcedFinalFallbackApplies = () => (
    ctx.forcedFinal === true && ctx.finalText.trim() === ""
  );

  // ── issue #648：guard 的非 accept 判定必须留下**机器可读**的结论 ─────────────────────────────
  // 病灶：`revise` 从前只涨 `metrics.revised` 并发一条 `final_guard` 事件，终局 `verification`
  // 里一个字都没有。宿主因此只看得见「有没有被重写过」这个计数，分不清
  // 「guard 判过 revise、但预算/重试先耗尽」与「guard 从来没跑过」——两者的 `verification`
  // 在 revise 那条路上都停在 `unverified/pending` 或只带一个降级 reason。
  //
  // 口径（纯加法，不动任何裁决语义与 exit code）：
  //   · 只在 guard **真的裁决过且不是 accept** 时写（accept / 从未调用 ⇒ 一个字节都不加）；
  //   · `action` / `reason` 沿用 guard 决策与 `final_guard` 事件的字段名；`failures` 沿用
  //     `deliverablesFailures` 的 `{name, detail?}` 形状（不新造第三套命名）；
  //   · 记录的是**最后一次**非 accept 判定；`attempt` 是那次调用的序号（1 起），
  //     重试预算的消耗因此可复算，不必从 `messages` 里反推。
  // 为什么不写进 `guardMetrics`：那一组是**计数**（一个 run 内累计），塞进对象会让
  // `Object.keys(metrics)` 的形状随裁决漂移，正是 #392 用 deepEqual 钉死的那一格。
  /** @type {{action:string, reason:string, attempt:number, message?:string, messageTruncated?:boolean, failures?:{name:string, detail?:string}[]}|undefined} */
  let lastGuardVerdict;
  /** 上限只保护控制消息（guard 自己写的散文），与 payload 的 `selfReport` 同口径按码点截断。 */
  const GUARD_VERDICT_MESSAGE_LIMIT = 2000;
  /**
   * @param {string} action guard 的裁决（`revise` / `skip` / `error`）
   * @param {string} reason 原因类别（revise 固定 `unverified`；skip 用 guard 自己给的 reason；
   *   error 用 `timeout` / `error`）
   * @param {{message?:string, failures?:{name?:string, detail?:string}[]}} [facts]
   */
  const recordGuardVerdict = (action, reason, { message, failures } = {}) => {
    /** @type {{action:string, reason:string, attempt:number, message?:string, messageTruncated?:boolean, failures?:{name:string, detail?:string}[]}} */
    const verdict = { action, reason, attempt: guardAttempt };
    if (typeof message === "string" && message !== "") {
      const capped = capCodePoints(message, GUARD_VERDICT_MESSAGE_LIMIT);
      verdict.message = capped.text;
      if (capped.truncated) verdict.messageTruncated = true;
    }
    if (Array.isArray(failures) && failures.length > 0) {
      verdict.failures = failures.map((failure) => ({
        name: typeof failure?.name === "string" && failure.name !== "" ? failure.name : "<unnamed>",
        ...(typeof failure?.detail === "string" && failure.detail !== ""
          ? { detail: failure.detail }
          : {}),
      }));
    }
    lastGuardVerdict = verdict;
    // 抛错路径（fail / abort）读的是 `ctx.verification`，不经过 `makeResult`；同步挂一份，
    // 让「guard 判过 revise 之后 run 被中止」也带得出原因。后续分支若整包替换 verification，
    // `makeResult` 会再从 `lastGuardVerdict` 补回来。
    ctx.verification = { ...ctx.verification, guardVerdict: verdict };
  };

  const finish = async (reason, detail, error) => {
    ctx.currentTerminationReason = reason;
    const refreshRunState = ctx.refreshRunState;
    try {
      await refreshRunState();
      // issue #1261（store v2 阶段 2-d）：这里原本有一句「把终态写进状态槽」的调用（把
      // `succeeded` / `unverified_error` / `guard_error` 写进 `<runId>.status.json`）——随快照
      // 通道一起删。终态的对外事实现在是 `result.termination` + `run_outcome` 事件（宿主自己
      // 的会话状态列由宿主从它们派生；`RUN_TERMINAL_STATUSES` / `RUN_CLEANUP_SAFE_STATUSES` 仍是
      // 宿主侧清理判据的词汇表，见 `src/loop/event-tiers.js`）。
      const result = makeResult(reason, detail, error);
      // ── issue #862（新事件，纯加法）：终稿是**被文本化的工具调用** ⇒ 一条告警 ──────
      // 每次**终局**至多一条（`finish` 的 10 个调用点都是 `return finish(...)` ⇒ 一个 run 只
      // 走一次终局；resume 重跑是**新的终局**，会再发一条）。载荷 `marker` = 命中的
      // 那一条特征原文。`runId` 只在宿主传了时才写键（与 #182 `model_metadata_missing`
      // 同口径：引擎不自编标识）。**不改终态**：这条只是提示，`termination.reason` /
      // `verification` / 退出码都不因它变。它是这条事实**唯一**的 durable 副本
      // ⇒ 分级表里是 `fact`（`src/loop/event-tiers.js`）。
      // one-shot 旗标 `ctx.finalTextShapeEmitted`（住在 `runLoopState`，与 `lowBudgetInjectFired`
      // 同族：本次进程的现场，不是跨 resume 的持久判据）。诚实标注：`&& … !== true` 这一半
      // **今天结构上不可达**——一个 run 里 `finish` 只被 `return` 调用一次，永远只从 `false`
      // 读它。这面旗是给「以后有人在 `finish` 之后再补一条终局路径」留的冗余护栏：那种路径
      // 出现后，第二次 `finish` 会被它挡成一条。**今天走引擎主循环没有能触发它的用例**；
      // `test/loop-final-text-shape-862.test.js` 的 ⑩ 只能直接对同一个 ctx 连调两次 `finish`
      // 来咬住这面旗（端到端主循环造不出「同一 ctx 两次终局」）。
      if (result.finalTextShape !== undefined && ctx.finalTextShapeEmitted !== true) {
        ctx.finalTextShapeEmitted = true;
        // 与本文件其余发射点同一口径：先接住 `ctx.emitEvent` 再调（直调 `ctx.emitEvent(...)`
        // 会多造一族被调名，`test/event-tier-coverage-743.test.js` 的 T11 正是拦这个）。
        const emitEvent = ctx.emitEvent;
        emitEvent({
          type: "final_text_textualized_tool_call",
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          round: ctx.rounds,
          marker: result.finalTextShape.marker,
        });
      }
      // issue #165：终局追加一条 run 级 outcome 汇总记录（方案 ①：append-only，**不回写**
      // 已流出的 judge 决策记录，宿主按 `runId` join）。放在持久化之后（issue #1261 起 `finish`
      // 已不再写状态槽）：持久化失败时走 catch → ctx.fail()，由它发唯一一条终局记录（发射口有
      // 去重门，不会双发）。
      const emitRunOutcome = ctx.emitRunOutcome;
      if (typeof emitRunOutcome === "function") {
        emitRunOutcome({
          rounds: result.rounds,
          termination: result.termination,
          verification: result.verification,
        });
      }
      return result;
    } catch (error) {
      return ctx.fail(error);
    }
  };

  return {
    callFinalGuard,
    forceFinalIfNeeded,
    finish,
  };
}

// ── issue #476：强制收尾**问过之后**终局仍是空正文时，落的那一条固定终稿文案 ──────────────────────
// 现场：`termination.forcedFinal === true` 而 `finalText === ""`——收尾那一发被要求只出正文，模型仍然
// 什么都没写（#467 交付时登记的残留 1 就是这个形状）。#467 / #475 的「再问一发」到这里已经用掉了
// 收尾预算，补一发既不保证有内容、又要再吃一次收尾预算 ⇒ **用户裁决：落一条固定文案，不补发**。
//
// 三条硬约束（改之前先读）：
//   1. **它是事实句**：说清「收尾未产出正文」，不冒充模型结论、不含任何编造的结果。宿主拿到的
//      `result.finalText` 因此永远可读；「这条不是模型写的」由 `finalTextFallback: true` 判定。
//   2. **它只落在 `result.finalText` 这一面**：`messages` / 账本里那条 assistant 仍是模型真正产出的
//      那一条（空正文就是空正文）。往对话历史里塞一段模型没说过的话，`store.load()` 之后的分支会把它
//      当成模型的话读回来——那不是兜底，那是伪造。
//   3. **它不改任何裁决**：兜底在 `makeResult` 里做，晚于 `callFinalGuard` ⇒ guard 的 payload 里
//      `finalText` 仍是空的那一份，交付物判据读到的也是同一份 ⇒ `verification` 不会因为多了一条兜底
//      正文变好（没跑 guard 仍 `skipped`，跑了没过仍 `unverified`）。兜底正文**不是**已验证交付物。
//
// 英文只在这里写一次：文档与测试都引用本常量，不另抄字面量。
export const FORCED_FINAL_FALLBACK_TEXT =
  "No final text was produced: the forced wrap-up request returned no body, so this run has no"
  + " conclusion to report. This text is an engine-generated placeholder, not model output, and must"
  + " not be treated as a result.";

/**
 * 台账为空、且本 run 跑过 `exec` ⇒ 「引擎看不见 exec 写了什么」（payload 键 `fileWritesBlind`，
 * 会随 run-state 落盘）。
 *
 * 与 issue #711 的 `fileWritesBlindToExec` **分工**（两面都在，不许合并成一个）：
 *   - 本函数**不读命令内容**：只要「台账完全空 + 有 exec 调用」就举旗，所以一条纯只读的
 *     `rg foo` 也会举旗（保守、宁多勿少，#386 的口径）；
 *   - `fileWritesBlindToExec` **读过命令内容**：只在「确实有写形态没解析进台账（未解析计数 > 0）」
 *     时举旗，所以纯只读的 exec 与能完整解析出目标的写都不会举它的旗，而 `> "$OUT"` /
 *     `bash -c '… > …'` 这种「有写但读不出目标」一定会举。
 * 两者都不改裁决；宿主拿到的都是「这份台账能不能当完整清单用」的事实。
 *
 * @param {unknown} toolStats @param {unknown} fileWrites
 */
export function isFileWritesBlind(toolStats, fileWrites) {
  const execCalls = toolStats instanceof Map ? toolStats.get(EXEC_TOOL_NAME)?.calls : undefined;
  return Array.isArray(fileWrites)
    && fileWrites.length === 0
    && Number.isFinite(execCalls)
    && execCalls > 0;
}

/**
 * issue #1081：落盘用的**引擎自有**失败事实白名单。
 *
 * 只挑**引擎自己产出**的 `details` 键：宿主的 error 上带什么都不**不转发**
 * （引擎不为它的形状背书）。逐键 + 值类型双重过滤（见 {@link failureFactsForRunState}），
 * 全清单都是标量、天然有界（合计 < 300 B），因此不需要 `structuredClone` /
 * `JSON.stringify` / 字节上限。
 *
 * @type {readonly string[]}
 */
export const DETAIL_KEYS_FOR_RUN_STATE = Object.freeze([
  "kind", "droppedMessages", "droppedRounds", "attempts", "budgetExhausted",
  "budgetMs", "spentMs", "timeoutMs", "perCallTimeoutMs", "instanceTimeoutMs",
  "round", "seq", "tokens", "bytes", "transactionSize", "oversized",
  "maxChunkBytes", "maxChunkTokens", "chunkIndex", "calls", "deadlineMs", "remainingMs",
]);

/**
 * issue #1081：把终局错误的**引擎自有事实**抽成可落盘的一份对象，写进
 * `<runId>.state.json` 的 `deterministic.termination`，让宿主事后归因不必扫日志文案。
 *
 * 口径（逐条钉，别扩）：
 * 1. 只在 `termination.reason === "failed"` 且 `termination.errorCode` 是非空字符串时返回对象，
 *    否则返回 `undefined`（调用方据此决定**不写**）——成功 / aborted / 没有根因码一律不产事实。
 * 2. `errorCode`：`termination.errorCode` 原样（与抛出的 termination 同口径 = `error.code`）。
 * 3. `rootErrorCode`：只在 `error.errorCode` 是**非空字符串**时才有这个键（`"unknown"` 是合法值，
 *    照写；缺失就不写键，不写 `null` / `undefined` 顶替）。
 * 4. `details`：仅当 `error.details` 是对象且非数组时构造；**逐键**只收 {@link DETAIL_KEYS_FOR_RUN_STATE}
 *    里的键，且值必须是 `Number.isFinite` 的 number / string / boolean 三者之一，其余
 *    （`Map` / `bigint` / 函数 / 对象 / 数组）跳过该键；过滤后**没有任何键就不加 `details`**。
 * 5. 不做 `structuredClone`、不 `JSON.stringify`、不设字节上限——白名单保证天然有界。
 *
 * @param {{ reason?: unknown, errorCode?: unknown } | null | undefined} termination 抛出的 termination
 * @param {any} error 终局错误（读它的 `errorCode` / `details`，均为引擎自有的 additive 字段）
 * @returns {{ errorCode: string, rootErrorCode?: string, details?: Record<string, string | number | boolean> } | undefined}
 *   可落盘的失败事实；不该写盘时为 `undefined`。
 */
export function failureFactsForRunState(termination, error) {
  if (!termination || termination.reason !== "failed") return undefined;
  const errorCode = termination.errorCode;
  if (typeof errorCode !== "string" || errorCode === "") return undefined;
  /** @type {{ errorCode: string, rootErrorCode?: string, details?: Record<string, string | number | boolean> }} */
  const facts = { errorCode };
  const rootErrorCode = error?.errorCode;
  if (typeof rootErrorCode === "string" && rootErrorCode !== "") {
    facts.rootErrorCode = rootErrorCode;
  }
  // issue #1081 复审：白名单挡得住**键名**，挡不住「宿主自己写了个同名键」——所以还要看**归属**：
  // 只有引擎自己构造的 details 才带这个标记（`summarizerFailure` / `rolling-fold` 的两处）。
  // 宿主自造的 details 即使键名撞白名单也一律不落盘（引擎不为它的形状与真伪背书）。
  const sourceDetails = error?.detailsOwnedByEngine === true ? error.details : undefined;
  if (sourceDetails && typeof sourceDetails === "object" && !Array.isArray(sourceDetails)) {
    /** @type {Record<string, string | number | boolean>} */
    const details = {};
    let hasAny = false;
    for (const key of DETAIL_KEYS_FOR_RUN_STATE) {
      const value = /** @type {any} */ (sourceDetails)[key];
      if (typeof value === "boolean" || typeof value === "string") {
        details[key] = value;
        hasAny = true;
      } else if (typeof value === "number" && Number.isFinite(value)) {
        details[key] = value;
        hasAny = true;
      }
    }
    if (hasAny) facts.details = details;
  }
  return facts;
}
