// issue #237 R2：`erix_run` 的**每一条返回路径**的 `AgentToolResult.details` 必须可 JSON 序列化。
//
// 缺陷原文（#234 的真进程 rpc e2e 抓出来的，单元测试当时全绿）：`erix-run-jobs.js` 的
// `start()` 返回 `{kind, handle, job}`，第三个字段 `job` 是**活对象**（AbortController /
// `setTimeout` 句柄 / 未结算 promise，内部还有循环引用），而 `erix-run.ts` 把整个 `outcome`
// 原样当 `details` 交出去 → pi 序列化 `details` 时抛
// `Converting circular structure to JSON` → 白烧一轮 auto-retry，可机读面在真进程里是坏的。
//
// 本文件的三条主张（每条都用**独立实现**的扫描器判「是不是活对象」，不回读生产代码的扫描器，
// 否则就是自证）：
//   1. `JSON.stringify(result.details)` 与 `JSON.stringify(result)` 都不抛；
//   2. `content[0].text` 非空（文本面不能因为组装而变空）；
//   3. `details` 递归扫描后只含 plain 数据（plain object / array / string / number / boolean /
//      null/undefined），**没有函数、类实例（Promise / AbortController / Timeout）、循环引用**；
//      并且**形状是钉死的**（每个 `kind` 的键集合逐个断言）——「塞进更多东西」也算红。
//
// 覆盖路径：`started` | `status` | `result` | `list` | `cancel` | `unknown-run` | `error`
// | `crashed` + **同步终局**（`details: payload` / `structuredContent: payload` 一并纳入）。
// 全部离线：内层 run 走注入的 `runJob`，`cwd` / `home` / `sessionDir` 一律临时目录。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  createAsyncJobRegistry,
  createAsyncRuntime,
  createCompletionSendRegistry,
} from "../../examples/pi-extension/erix-run-jobs.js";
import {
  formatAsyncResult,
  formatCrashResult,
  formatSyncResult,
} from "../../examples/pi-extension/erix-run-format.js";
import {
  assertMachineReadableResult,
  findLivePath,
} from "./plain-data.js";
import {
  buildErrorPayload,
  buildSuccessPayload,
  engineFailureFacts,
} from "../../examples/pi-extension/erix-run-core.js";
import { makeTmp } from "../helpers/tmp.js";

async function tempDir(prefix = "erix-run-details-") {
  return makeTmp(prefix);
}

async function waitUntil(predicate, { timeoutMs = 3_000, stepMs = 5, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

// ---------------------------------------------------------------------------
// 判据来自 ./plain-data.js（**独立实现**，不回读生产码的守卫）
// ---------------------------------------------------------------------------

/** 从真 runtime 拿到一条 `kind:"started"` 的真实 outcome（内层 run 是可控的假 run）。 */
function okPayload(extra = {}) {
  return {
    ok: true,
    finalText: "任务已完成：改好了",
    rounds: 3,
    truncated: false,
    usage: { input_tokens: 11, output_tokens: 4 },
    termination: { reason: "end_turn" },
    timeout: false,
    aborted: false,
    artifacts: { transcriptPath: null, judgeLogPath: null },
    extensionCount: 0,
    maxExtensions: 0,
    resumable: false,
    ...extra,
  };
}

function gatedJob(extra = {}) {
  const state = { started: 0, settled: 0 };
  let unblock = null;
  const gate = new Promise((resolve) => { unblock = resolve; });
  state.release = () => unblock();
  state.job = async () => {
    state.started += 1;
    await gate;
    state.settled += 1;
    return okPayload(extra.payload ?? {});
  };
  return state;
}

async function makeRuntime({ job, sent = [] } = {}) {
  const home = await tempDir("erix-run-details-home-");
  const registry = createAsyncJobRegistry();
  const runtime = createAsyncRuntime({
    home,
    registry,
    sendRegistry: createCompletionSendRegistry(),
    notify: (runJob, content, options) => { sent.push({ runId: runJob.runId, content, ...options }); return true; },
    ...(job === undefined ? {} : { runJob: job }),
  });
  return { runtime, home, registry, sent };
}

// ---------------------------------------------------------------------------
// 全路径矩阵：每一条返回路径都过一遍 assertMachineReadable
// ---------------------------------------------------------------------------

test("#237 R2：全部返回路径（started/status/result/list/cancel/unknown-run/error/crashed/同步）的 details 都可序列化", async () => {
  const job = gatedJob();
  const { runtime } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-sess-");

  const started = runtime.start({ task: "改点东西", cwd: sessionDir, sessionDir, async: true, maxRounds: 4 });
  const runId = started.handle.runId;
  await waitUntil(() => runtime.registry.get(runId).status === "running", { label: "running" });

  const cases = [
    ["started", started],
    ["status", runtime.act({ action: "status", runId })],
    ["list", runtime.act({ action: "list" })],
    ["unknown-run", runtime.act({ action: "status", runId: "no-such-run-237" })],
    ["error", runtime.act({ action: "cancel" })],
    // crashed 这一条走 formatAsyncResult 的委托分支（`kind === "crashed"` → 同一个形状）
    ["crashed", { kind: "crashed", message: "boom" }],
  ];
  for (const [label, outcome] of cases) {
    assertMachineReadableResult(formatAsyncResult(outcome), `路径 ${label}`);
  }

  // cancel（活跃 run → cancelled:true）
  const cancel = runtime.act({ action: "cancel", runId });
  assert.equal(cancel.kind, "cancel");
  assertMachineReadableResult(formatAsyncResult(cancel), "路径 cancel(已取消)");

  // 放行 → 内层终局 → result 路径
  job.release();
  await waitUntil(() => runtime.registry.get(runId).payload !== undefined, { label: "settled" });
  assertMachineReadableResult(formatAsyncResult(runtime.act({ action: "result", runId })), "路径 result");
  // 已结束的 run 再取消 → 「无需取消」是另一条形状
  assertMachineReadableResult(formatAsyncResult(runtime.act({ action: "cancel", runId })), "路径 cancel(已结束)");
  // 空注册表的 list（`jobs: []` 也要能序列化，且文本非空）
  const empty = await makeRuntime({ job: job.job });
  assertMachineReadableResult(formatAsyncResult(empty.runtime.act({ action: "list" })), "路径 list(空表)");
});

// ---------------------------------------------------------------------------
// started：#237 的原始缺陷点
// ---------------------------------------------------------------------------

test("#237 R1/R2：async 派工 —— jobs 层返回值本身不带活对象，details 只有 handle", async () => {
  const job = gatedJob();
  const { runtime } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-start-");

  const outcome = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });

  // ① jobs 层的返回值自身必须可序列化（离线复现脚本 repro-circular-details.mjs 量的就是这一层；
  //    活对象 job 一旦回来，这里就抛 Converting circular structure to JSON）
  const live = findLivePath(outcome);
  assert.equal(live, undefined, `dispatch 的返回值里不许有活对象，实测 ${live}`);
  assert.doesNotThrow(() => JSON.stringify(outcome), "outcome 自身必须可序列化");
  assert.equal("job" in outcome, false, "job 只留在 dispatch 内部用，绝不进返回值");

  // ② 工具结果面：details 只有 {kind, handle}，形状钉死
  const result = formatAsyncResult(outcome);
  assertMachineReadableResult(result, "started");
  assert.deepEqual(Object.keys(result.details).sort(), ["handle", "kind"]);
  assert.equal(result.details.kind, "started");
  assert.deepEqual(result.details.handle, outcome.handle);
  assert.deepEqual(
    Object.keys(result.details.handle).sort(),
    // #1295：句柄子集新增 `modelRequested`（派工 override 的唯一可见面；`model` 改报解析后的真值）。
    ["cwd", "maxRounds", "model", "modelRequested", "quiet", "runId", "sessionDir", "status", "statusPath", "timeoutMs"],
  );
  assert.equal(result.isError, undefined, "派工成功不是错误");
  assert.match(result.content[0].text, new RegExp(outcome.handle.runId, "u"));

  job.release();
  await waitUntil(() => runtime.registry.get(outcome.handle.runId).status === "completed", { label: "completed" });
});

test("#237 R2：status / result 的 details 只有 {kind, source, view}，view 里也不许有活对象", async () => {
  const job = gatedJob();
  const { runtime, registry } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-view-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });

  await waitUntil(() => registry.get(handle.runId).status === "running", { label: "running" });
  const statusResult = formatAsyncResult(runtime.act({ action: "status", runId: handle.runId }));
  assertMachineReadableResult(statusResult, "status");
  assert.deepEqual(Object.keys(statusResult.details).sort(), ["kind", "source", "view"]);
  assert.equal(statusResult.details.kind, "status");
  assert.equal(statusResult.details.source, "memory");
  assert.equal(statusResult.details.view.status, "running");
  assert.equal(statusResult.details.view.termination, null);

  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: "completed" });
  const resultOutcome = runtime.act({ action: "result", runId: handle.runId });
  const resultResult = formatAsyncResult(resultOutcome);
  assertMachineReadableResult(resultResult, "result");
  assert.deepEqual(Object.keys(resultResult.details).sort(), ["kind", "source", "view"]);
  assert.equal(resultResult.details.kind, "result");
  assert.equal(resultResult.details.view.status, "completed");
  assert.equal(resultResult.details.view.termination.reason, "end_turn");
  assert.deepEqual(resultResult.details.view.usage, { input_tokens: 11, output_tokens: 4 });
  // 文本面要把四件套播报出来（组装细节不许被顺手删掉）。
  // ⚠ 这里不断言 `finalText`：查询视图 `jobView` 从来不含 `finalText`（见报告「发现的文档漂移」）。
  assert.match(resultResult.content[0].text, /termination=end_turn/u);
  assert.match(resultResult.content[0].text, /↑11\/↓4/u);
});

test("#237 R2：list 的 details 是 {kind, jobs, active}，表里每行都必须是 plain 数据", async () => {
  const job = gatedJob();
  const { runtime } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-list-");
  runtime.start({ task: "a", cwd: sessionDir, sessionDir, async: true });
  runtime.start({ task: "b", cwd: sessionDir, sessionDir, async: true, quiet: true });

  const result = formatAsyncResult(runtime.act({ action: "list" }));
  assertMachineReadableResult(result, "list");
  assert.deepEqual(Object.keys(result.details).sort(), ["active", "jobs", "kind"]);
  assert.equal(result.details.kind, "list");
  assert.equal(result.details.active, 2);
  assert.equal(result.details.jobs.length, 2);
  for (const row of result.details.jobs) {
    assert.equal("job" in row, false, "list 的每行也不能带活对象 job");
    assert.equal(findLivePath(row), undefined);
  }
  assert.match(result.content[0].text, /2 个 run/u);

  job.release();
  await waitUntil(() => runtime.act({ action: "list" }).active === 0, { label: "all settled" });
});

test("#237 R2：unknown-run / error 的小对象可序列化且报 isError", async () => {
  const { runtime } = await makeRuntime({ job: gatedJob().job });

  const unknown = formatAsyncResult(runtime.act({ action: "status", runId: "ghost-237" }));
  assertMachineReadableResult(unknown, "unknown-run");
  assert.deepEqual(Object.keys(unknown.details).sort(), ["kind", "message", "runId"]);
  assert.equal(unknown.details.kind, "unknown-run");
  assert.equal(unknown.details.runId, "ghost-237");
  assert.equal(unknown.isError, true, "查不存在的 run 要让模型看得见");

  const badParams = formatAsyncResult(runtime.act({ action: "status" }));
  assertMachineReadableResult(badParams, "error(bad_params)");
  assert.deepEqual(Object.keys(badParams.details).sort(), ["code", "kind", "message"]);
  assert.equal(badParams.details.code, "bad_params");
  assert.equal(badParams.isError, true);
});

test("#237 R2：crashed（扩展内部异常）的小对象可序列化", () => {
  const result = formatCrashResult("Cannot read properties of undefined");
  assertMachineReadableResult(result, "crashed");
  assert.deepEqual(Object.keys(result.details).sort(), ["crashed", "error"]);
  assert.equal(result.details.crashed, true);
  assert.equal(result.details.error, "Cannot read properties of undefined");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Cannot read properties of undefined/u);
});

// ---------------------------------------------------------------------------
// 同步终局面（#207 的形状，#237 只是补断言）
// ---------------------------------------------------------------------------

test("#237 R1/R2：同步终局的 details / structuredContent 可序列化且形状与 payload 逐字相同", () => {
  const payload = okPayload({ diagnostics: { observerErrors: { count: 0, samples: [] }, runId: "r-1" } });
  const result = formatSyncResult(payload);

  assertMachineReadableResult(result, "sync");
  assert.deepEqual(result.details, payload, "details 必须还是那份结构化载荷（组装不许改形状）");
  assert.deepEqual(result.structuredContent, payload, "structuredContent 与 details 同源");
  assert.equal(result.isError, undefined, "ok:true 不报 isError");
  assert.match(result.content[0].text, /任务已完成/u);
  assert.deepEqual(result.usage, {
    input: 11, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }, "usage 仍按 #207 的口径交给 pi");

  // 失败终局：isError 仍然要报（形状不变，只是多一个 isError 键）
  const failed = formatSyncResult(okPayload({ ok: false, termination: { reason: "failed", errorCode: "unknown" } }));
  assertMachineReadableResult(failed, "sync(failed)");
  assert.equal(failed.isError, true);

  // 用户取消不算工具失败（那是人的决定）
  const aborted = formatSyncResult(okPayload({ ok: false, aborted: true, termination: { reason: "aborted" } }));
  assertMachineReadableResult(aborted, "sync(aborted)");
  assert.notEqual(aborted.isError, true);

  // 抛错路径的载荷里 error 是 plain 对象（jobs 层组装的），也不能被当成活对象
  const thrown = formatSyncResult(okPayload({
    ok: false,
    termination: { reason: "failed", detail: "boom", errorCode: "unknown" },
    error: { name: "Error", message: "boom" },
  }));
  assertMachineReadableResult(thrown, "sync(throw)");
  assert.deepEqual(thrown.details.error, { name: "Error", message: "boom" });
});

// ---------------------------------------------------------------------------
// 守卫：上游（jobs/core）哪天把活对象混进视图时，details 退化但绝不抛
// ---------------------------------------------------------------------------

test("#237 R2：守卫 —— view 里混进活对象时 details 退化而不是把宿主带崩", async () => {
  const job = gatedJob();
  const { runtime } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-guard-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  await waitUntil(() => runtime.registry.get(handle.runId).status === "running", { label: "running" });

  // 模拟「上游回归」：查询视图里混进了活 job（AbortController + 定时器 + 未结算 promise）
  const polluted = runtime.act({ action: "status", runId: handle.runId });
  polluted.view.controller = new AbortController();
  polluted.view.timer = setTimeout(() => {}, 10_000);
  polluted.view.callback = () => {};
  polluted.view.tailPromise = Promise.resolve(1);

  const result = formatAsyncResult(polluted);
  assert.doesNotThrow(() => JSON.stringify(result.details), "守卫必须挡住活对象（宁可退化也不抛）");
  assert.equal(findLivePath(result.details), undefined, "退化后的 details 仍须是 plain 数据");
  assert.equal(result.details.detailsDropped, true);
  assert.equal(result.details.kind, "status");
  assert.match(result.details.dropReason, /controller|timer|callback|tailPromise/u, "要指名丢在哪，别静默吞掉");
  assert.equal(
    typeof result.content[0].text === "string" && result.content[0].text.includes(handle.runId),
    true,
    "退化只影响 details，文本面照常",
  );
  clearTimeout(polluted.view.timer);
  job.release();
});

// ---------------------------------------------------------------------------
// issue #276：终局视图现在带 `diagnostics`（嵌套对象 + 数组 + 可能含 null），
// 它必须仍然是 #237 意义上的纯数据——否则 `details` 会整块退化成 `detailsDropped`，
// 模型看到的可机读面反而更少。这一节把「加了 diagnostics 之后每条路径仍机读」钉住。
// ---------------------------------------------------------------------------

/** 载荷形态照 core 的真实 `diagnostics`（嵌套 + 数组 + null + 数字，全部 JSON 可见）。 */
function payloadWithDiagnostics(extra = {}) {
  return okPayload({
    diagnostics: {
      observerErrors: { count: 1, samples: [{ channel: "onProgress", message: "onUpdate exploded" }] },
      modelMetadataMissing: null,
      ledgerErrors: { count: 0, samples: [] },
      persistenceErrors: { count: 0, samples: [] },
      compaction: { events: 3, compactedRounds: 1, foldedRounds: 2 },
      model: "slot-model",
      configPath: "/fake/erix-config.json",
      strategy: "sliding-window",
      runId: "erix-run-276",
      maxRounds: 8,
      timeoutMs: 600_000,
      elapsedMs: 1_234,
      sessionDir: null,
      reflection: { enabled: false, requested: {}, maxExtensions: 0 },
      notesLifecycle: { attempted: true, completed: 1, errors: [] },
    },
    verification: { status: "skipped" },
    ...extra,
  });
}

test("#276：details 里的 view 现在带 diagnostics/verification，且仍是可序列化的纯数据", async () => {
  const job = gatedJob({ payload: payloadWithDiagnostics() });
  const { runtime, registry } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-diagnostics-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: "completed" });

  for (const kind of ["status", "result"]) {
    const outcome = runtime.act({ action: kind, runId: handle.runId });
    const result = formatAsyncResult(outcome);
    assertMachineReadableResult(result, `路径 ${kind}（带 diagnostics）`);
    assert.equal(result.details.detailsDropped, undefined, "diagnostics 是纯数据，不该触发守卫退化");
    assert.equal(result.details.view.diagnostics.model, "slot-model", `${kind}: details 里要给模型看到 diagnostics`);
    assert.deepEqual(result.details.view.diagnostics.notesLifecycle, { attempted: true, completed: 1, errors: [] });
    assert.deepEqual(result.details.view.verification, { status: "skipped" });
    // 文本面（模型真正读的那一面）也得报 diagnostics 与 errorCode——视图里有、文本不报 = 模型没拿到
    assert.match(result.content[0].text, /\[diagnostics\] model=slot-model/u, `${kind}: 文本面要报 diagnostics`);
    assert.match(result.content[0].text, /modelMetadataMissing=no/u);
    assert.match(result.content[0].text, /notesClosed=1\/errors=0/u);
  }
});

test("#276：失败终局的 details/文本把 errorCode 报到（工具描述让模型「先读 termination.errorCode / diagnostics」）", async () => {
  const job = gatedJob({ payload: payloadWithDiagnostics({
    ok: false,
    termination: { reason: "failed", detail: "upstream 502", errorCode: "provider_error" },
  }) });
  const { runtime, registry } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-failed-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "failed", { label: "failed" });

  const result = formatAsyncResult(runtime.act({ action: "result", runId: handle.runId }));
  assert.equal(result.isError, true, "非采纳终局要报 isError（既有口径）");
  assert.equal(result.details.view.termination.errorCode, "provider_error", "errorCode 不能被视图层削掉");
  assert.match(result.content[0].text, /termination=failed errorCode=provider_error/u, `文本面要点名 errorCode，实测：${result.content[0].text}`);
});

// ---------------------------------------------------------------------------
// feat-261204-05（M1）：新增的终局事实（0.34 #862 `finalTextShape`、0.35 #930
// `compactionStats[].trigger` 的超窗自恢复计数）必须同时活在**三处可机读面**：
// 同步 `details`（= 那份载荷）、异步 `view`（result / status / status.json）、以及两边的文本面。
// 键集依旧钉死（与上面 #237 那批 `Object.keys(...).sort()` 同口径）：新键要显式登记，多塞也算红。
// ---------------------------------------------------------------------------

test("feat-261204-05 ①④：finalTextShape 与 compaction.contextWindowExceeded 进 details / view / 两侧文本", async () => {
  const diagnostics = {
    observerErrors: { count: 0, samples: [] },
    ledgerErrors: { count: 0, samples: [] },
    persistenceErrors: { count: 0, samples: [] },
    // 0.35 #930：诊断面新增的超窗自恢复计数（与 events 分开报）。
    compaction: { events: 3, compactedRounds: 1, foldedRounds: 2, contextWindowExceeded: 2 },
    model: "slot-model",
    runId: "erix-run-261204-05",
  };
  const shape = { textualizedToolCall: true, marker: "<invoke name=\"writeFile\">" };
  const payload = okPayload({ finalTextShape: shape, diagnostics, verification: { status: "skipped" } });

  // 同步面：details / structuredContent 仍是那份载荷，新键原样活着且是纯数据。
  const sync = formatSyncResult(payload);
  assertMachineReadableResult(sync, "sync（带终局新事实）");
  assert.deepEqual(Object.keys(sync.details).sort(), [
    "aborted", "artifacts", "diagnostics", "extensionCount", "finalText", "finalTextShape", "maxExtensions",
    "ok", "resumable", "rounds", "termination", "timeout", "truncated", "usage", "verification",
  ], "同步 details 的键集钉死：新增终局事实必须显式登记在这里");
  assert.deepEqual(sync.details.finalTextShape, shape);
  assert.equal(sync.details.diagnostics.compaction.contextWindowExceeded, 2);
  assert.match(sync.content[0].text, /终稿形状=被文本化的工具调用/u);
  assert.match(sync.content[0].text, /本次发生过 2 次上下文超窗自恢复/u);

  const job = gatedJob({ payload });
  const { runtime, registry } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-261204-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: "completed" });

  for (const kind of ["status", "result"]) {
    const result = formatAsyncResult(runtime.act({ action: kind, runId: handle.runId }));
    assertMachineReadableResult(result, `路径 ${kind}（带终局新事实）`);
    assert.deepEqual(result.details.view.finalTextShape, shape, `${kind}: 异步 view 必须同形带上 finalTextShape`);
    assert.equal(result.details.view.diagnostics.compaction.contextWindowExceeded, 2, `${kind}: diagnostics 整块同形`);
    assert.match(result.content[0].text, /终稿形状=被文本化的工具调用/u, `${kind}: 异步文本面也要报终稿形状`);
    assert.match(result.content[0].text, /contextWindowExceeded=2/u, `${kind}: [diagnostics] 行要带超窗自恢复计数`);
  }

  // `status.json` 是 /reload 后唯一残留：两个新键落盘回读也不许丢。
  const disk = JSON.parse(readFileSync(runtime.act({ action: "status", runId: handle.runId }).view.statusPath, "utf8"));
  assert.deepEqual(disk.finalTextShape, shape, "status.json 必须带着 finalTextShape");
  assert.equal(disk.diagnostics.compaction.contextWindowExceeded, 2, "status.json 必须带着超窗自恢复计数");
});

test("feat-261204-05 ①：没检测到 ⇒ 三处可机读面都不出现这个键（也不许被零值口径造成 null）", async () => {
  const job = gatedJob({ payload: okPayload({ diagnostics: { observerErrors: { count: 0, samples: [] }, compaction: { events: 0 } } }) });
  const { runtime, registry } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-261204-absent-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });

  // 未终局时也不能提前造这个键（#276 R2④ 的零值形状对这类字段不适用）。
  const running = runtime.registry.get(handle.runId);
  assert.equal("finalTextShape" in (running.payload ?? {}), false);

  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: "completed" });

  const result = formatAsyncResult(runtime.act({ action: "result", runId: handle.runId }));
  assert.equal("finalTextShape" in result.details.view, false,
    "同步载荷没这个键 ⇒ 异步 view 也不许出现（更不能是 null/false 这种替引擎发明的假事实）");
  assert.doesNotMatch(result.content[0].text, /终稿形状/u);
  assert.doesNotMatch(result.content[0].text, /contextWindowExceeded/u, "没发生过就不贴这个噪音");
});

// ---------------------------------------------------------------------------
// feat-261204-05 ②③（引擎 0.34 issue #881）：`diagnostics.deliverableBlind` 与**合成一份**后的
// `diagnostics.persistenceErrors`（引擎 `result.unpersisted` + 本层独有的 `judgeLog`；回调
// `onPersistenceError` 已不再产生账单，但条目上的 channel 只是文本 ⇒ 本格钉的是投影不拆块不丢条）
// 必须同时活在四面上：同步 `details`、异步 `view`（result / status / status.json）、以及两侧文本面。
// 两份事实都住在 `diagnostics` 里 ⇒ **不新增顶层键**，键集断言就此钉死这一点。
// ---------------------------------------------------------------------------

test("feat-261204-05 ②③：deliverableBlind 与合并后的持久化账单进 details / view / status.json（键集钉死）", async () => {
  const bill = {
    count: 3,
    samples: [
      // 引擎账单条目：kind/port/operation/repeat 四个键要在场
      { channel: "unpersisted", message: "disk full", kind: "transcript", port: "store", operation: "append", repeat: 3 },
      // 本层两条 channel 记录：只有 channel/message 两个键，一条也不许被去重去掉
      { channel: "judgeLog", message: "judge.log down" },
      { channel: "onPersistenceError", message: "store threw" },
    ],
  };
  const blind = {
    count: 1, observed: true, source: "onEvent:deliverable_blind",
    execWriteCount: 2, execWriteUnresolvedCount: 1,
  };
  const diagnostics = {
    observerErrors: { count: 0, samples: [] },
    ledgerErrors: { count: 0, samples: [] },
    persistenceErrors: bill,
    deliverableBlind: blind,
    compaction: { events: 0, compactedRounds: 0, foldedRounds: 0 },
    model: "slot-model",
    runId: "erix-run-261204-05-m2",
  };
  assert.deepEqual(Object.keys(bill.samples[0]).sort(), ["channel", "kind", "message", "operation", "port", "repeat"],
    "引擎账单条目的键集钉死（多塞/漏抄都算红）");
  assert.deepEqual(Object.keys(bill.samples[1]).sort(), ["channel", "message"],
    "本层记录只有这两个键：没被塞进 kind=unknown 这种替引擎发明的假事实");

  const payload = okPayload({ diagnostics });
  const sync = formatSyncResult(payload);
  assertMachineReadableResult(sync, "sync（带 M2 两份事实）");
  assert.deepEqual(Object.keys(sync.details).sort(), Object.keys(payload).sort(),
    "details 仍是那份载荷本身；M2 的两份事实住在 diagnostics 里，不新增顶层键");
  assert.deepEqual(sync.details.diagnostics.deliverableBlind, blind, "同步 details 必须带着判盲账");
  assert.deepEqual(sync.details.diagnostics.persistenceErrors, bill, "合并账单在 details 里不许被拆开或丢条目");
  assert.match(sync.content[0].text, /deliverableBlind=1/u, "同步文本面要点名");
  assert.match(sync.content[0].text, /execWriteCount=2\/execWriteUnresolvedCount=1/u);
  assert.match(sync.content[0].text, /persistenceErrors=3/u, "文本面计数要跟合并后的这一份");

  const job = gatedJob({ payload });
  const { runtime, registry } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-261204-m2-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: "completed" });

  for (const kind of ["status", "result"]) {
    const result = formatAsyncResult(runtime.act({ action: kind, runId: handle.runId }));
    assertMachineReadableResult(result, `路径 ${kind}（带 M2 两份事实）`);
    assert.deepEqual(result.details.kind === "status"
      ? Object.keys(result.details).sort() : Object.keys(result.details).sort(), ["kind", "source", "view"],
    `${kind}: details 键集仍是 {kind, source, view}（新事实不塞进 details 顶层）`);
    assert.deepEqual(result.details.view.diagnostics.deliverableBlind, blind, `${kind}: 判盲账必须同形`);
    assert.deepEqual(result.details.view.diagnostics.persistenceErrors, bill, `${kind}: 合并账单必须同形`);
    assert.deepEqual(result.details.view.diagnostics.persistenceErrors.samples.map((sample) => sample.channel),
      ["unpersisted", "judgeLog", "onPersistenceError"],
      `${kind}: 本层两条 channel 记录在异步面也不许被引擎账单顶掉`);
    const text = result.content[0].text;
    assert.match(text, /deliverableBlind=1/u, `${kind}: 异步 [diagnostics] 行要带判盲计数`);
    assert.match(text, /交付物判据这次判不了/u, `${kind}: 异步文本面也要有那一句人话`);
    assert.match(text, /persistenceErrors=3/u, `${kind}: 异步文本面的合并计数`);
  }

  const disk = JSON.parse(readFileSync(runtime.act({ action: "status", runId: handle.runId }).view.statusPath, "utf8"));
  assert.deepEqual(disk.diagnostics.deliverableBlind, blind, "status.json 是 /reload 后唯一残留，判盲账不许丢");
  assert.deepEqual(disk.diagnostics.persistenceErrors, bill, "status.json 里的合并账单一条也不许少");
});

// ---------------------------------------------------------------------------
// feat-261204-05 ⑤（erix-agent 0.36 issue #1074）：引擎在终局 `summarizer_failed` 的
// `error.details` 上纯加法备好的**五条预算事实**必须被读进诊断面（`diagnostics.engineFailure`，
// 单键、逐键「有才写」、缺席不拿 0/null 顶替）。三格断言：失败逐键对上（code 取根因码）、
// 缺席纪律（宿主自带 summarizer ⇒ 只有 code+kind）、成功路径零值形状 null + 三处异步面同形。
// ---------------------------------------------------------------------------

const EF_INPUT = {
  timeout: false,
  aborted: false,
  observerErrors: [],
  metadataEvents: [],
  ledgerErrors: [],
  context: { model: "m", cwd: "/w", runId: "r-ef", maxRounds: 4, timeoutMs: 30_000, elapsedMs: 1 },
};

function efFailurePayload() {
  const error = new Error("summarizer timed out after 12411ms");
  error.code = "summarizer_failed"; // 包装码（termination.errorCode 那层）
  error.errorCode = "summarizer_timeout"; // 根因码（engineFailure.code 要的）
  error.details = {
    kind: "timeout", budgetMs: 30_000, spentMs: 29_811,
    timeoutMs: 12_411, perCallTimeoutMs: 12_411, attempts: 2,
  };
  return buildErrorPayload(error, EF_INPUT);
}

test("feat-261204-05 ⑤：失败路径 engineFailure 逐键对上，code 取根因码（不是包装码）", async () => {
  const payload = efFailurePayload();
  assert.equal(payload.diagnostics.engineFailure.code, "summarizer_timeout", "code 必须是 error.errorCode 根因码");
  assert.notEqual(payload.diagnostics.engineFailure.code, "summarizer_failed", "绝不把包装码当根因码");
  assert.deepEqual(payload.diagnostics.engineFailure, {
    code: "summarizer_timeout", kind: "timeout", budgetMs: 30_000, spentMs: 29_811,
    timeoutMs: 12_411, perCallTimeoutMs: 12_411, attempts: 2,
  }, "逐键对上；details 里没有的 budgetExhausted/instanceTimeoutMs/unpersistedCount 不出现");
  assert.deepEqual(Object.keys(payload.diagnostics.engineFailure).sort(),
    ["attempts", "budgetMs", "code", "kind", "perCallTimeoutMs", "spentMs", "timeoutMs"],
    "键集钉死：只读进 details 实际给的那些");

  const sync = formatSyncResult(payload);
  assertMachineReadableResult(sync, "sync（带 engineFailure）");
  assert.equal(sync.details.diagnostics.engineFailure.timeoutMs, 12_411, "engineFailure 住在 diagnostics 里 ⇒ details 整块带着");
  assert.deepEqual(Object.keys(sync.details).sort(), Object.keys(payload).sort(),
    "engineFailure 是 diagnostics 子键，不新增顶层键");
  assert.match(sync.content[0].text, /↳ 引擎失败事实：code=summarizer_timeout kind=timeout budgetMs=30000 spentMs=29811 timeoutMs=12411 perCallTimeoutMs=12411 attempts=2/u,
    `同步文本面要点名，实测：${sync.content[0].text}`);
});

test("feat-261204-05 ⑤：缺席纪律——宿主自带 summarizer 时 details 只给 kind ⇒ 只有 code+kind，绝不写 0/null 顶替", () => {
  const error = new Error("summarizer failed");
  error.code = "summarizer_failed";
  error.errorCode = "summarizer_timeout";
  error.details = { kind: "timeout" }; // 宿主注入自己的 summarizer：timeoutMs/instanceTimeoutMs 等全缺席
  const payload = buildErrorPayload(error, EF_INPUT);
  assert.deepEqual(payload.diagnostics.engineFailure, { code: "summarizer_timeout", kind: "timeout" });
  assert.deepEqual(Object.keys(payload.diagnostics.engineFailure).sort(), ["code", "kind"],
    "缺席键不许出现（不 timeoutMs:0 / budgetMs:null 冒充生效值）");
  for (const absent of ["timeoutMs", "budgetMs", "spentMs", "perCallTimeoutMs", "instanceTimeoutMs", "attempts", "budgetExhausted", "unpersistedCount"]) {
    assert.equal(absent in payload.diagnostics.engineFailure, false, `${absent} 缺席就不该这个键`);
  }
  // 缺席的键不打印 ⇒ 文本面也不得出现 `budgetMs=0` / `timeoutMs=0` 这种顶替值
  const absentText = formatSyncResult(payload).content[0].text;
  assert.match(absentText, /↳ 引擎失败事实：code=summarizer_timeout kind=timeout\b/u, "只打 code+kind");
  assert.doesNotMatch(absentText, /引擎失败事实：[^\n]*\b(budgetMs|spentMs|timeoutMs|perCallTimeoutMs|instanceTimeoutMs|attempts)=0\b/u,
    "缺席键不许被渲染成 0");
  // 单元面：连根因码也没有 ⇒ code 退到包装码，再退到 unknown（不抛、不发明）
  assert.deepEqual(engineFailureFacts({ details: {} }), { code: "unknown" });
  assert.deepEqual(engineFailureFacts({ code: "boom", details: {} }), { code: "boom" });
  assert.deepEqual(engineFailureFacts({ details: { unpersisted: [{}, {}] } }), { code: "unknown" },
    "引擎从不产生 `details.unpersisted`（死键 unpersistedCount 已删）⇒ 人工塞进来也不读出任何东西");
});

test("feat-261204-05 ⑤：成功路径 engineFailure===null（零值形状，键恒在），三处异步面同形", async () => {
  const success = buildSuccessPayload(
    { finalText: "任务已完成", rounds: 1, usage: { input_tokens: 1, output_tokens: 1 }, termination: { reason: "end_turn" }, compactionStats: [] },
    EF_INPUT,
  );
  assert.equal(success.diagnostics.engineFailure, null, "成功路径无 error ⇒ 零值形状 null（不是缺键）");
  assert.ok(Object.keys(success.diagnostics).includes("engineFailure"), "键必须恒在场（两条终局形状不分叉）");
  assert.doesNotMatch(core_format(success), /引擎失败事实/u, "成功路径文本面不贴这一行");

  // 异步面：把失败载荷喂进 gatedJob ⇒ result / status / status.json 三处与文本同形
  const failPayload = efFailurePayload();
  const job = gatedJob({ payload: failPayload });
  const { runtime, registry } = await makeRuntime({ job: job.job });
  const sessionDir = await tempDir("erix-run-details-ef-");
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "failed", { label: "failed" });

  for (const kind of ["status", "result"]) {
    const result = formatAsyncResult(runtime.act({ action: kind, runId: handle.runId }));
    assertMachineReadableResult(result, `${kind}（带 engineFailure）`);
    assert.deepEqual(Object.keys(result.details).sort(), ["kind", "source", "view"], `${kind}: 不塞进 details 顶层`);
    assert.deepEqual(result.details.view.diagnostics.engineFailure, {
      code: "summarizer_timeout", kind: "timeout", budgetMs: 30_000, spentMs: 29_811,
      timeoutMs: 12_411, perCallTimeoutMs: 12_411, attempts: 2,
    }, `${kind}: diagnostics 整块投影同形`);
    assert.match(result.content[0].text, /↳ 引擎失败事实：code=summarizer_timeout/u, `${kind}: 异步文本面也要点名`);
  }
  const disk = JSON.parse(readFileSync(runtime.act({ action: "status", runId: handle.runId }).view.statusPath, "utf8"));
  assert.equal(disk.diagnostics.engineFailure.timeoutMs, 12_411, "status.json 是 /reload 后唯一残留，engineFailure 不许丢");
});

function core_format(payload) {
  return formatSyncResult(payload).content[0].text;
}
