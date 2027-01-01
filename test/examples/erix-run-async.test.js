// issue #234：erix_run 异步执行面的离线单测（派工即返回句柄 / status→result 生命周期 /
// cancel 终局 aborted / status.json 落盘 / 投递去重 / parent-wake 两条分支 + pending 窗口 +
// reload 安全 / run 级看门狗 / quiet 唤醒策略）。
// issue #654：末尾一节把「投递可观测性」与「按会话隔离投递句柄」也钉在这里（见那节的节头注释）。
//
// 全部离线：内层 run 走注入的 runJob（或假 lib + 假 provider 的真 runToolLoop），
// cwd/home/sessionDir 一律注入临时目录 —— 不碰真实 ~/.erix，不触网。
//
// 机制出处：docs/research/2026-10-13-pi-subagents-async-attribution.md（照 pi-subagents 的逐行实现）

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createFileTranscriptStore,
  createMemoryTranscriptStore,
  runToolLoop,
} from "../../src/index.js";
// issue #929：createJsonFileModelConfigProvider 已从包入口摘掉；本测试只把它当配置夹具，
// 按模块路径直引（与 bin/config.js 同一口径）。
import { createJsonFileModelConfigProvider } from "../../src/config/json-file.js";
import * as core from "../../examples/pi-extension/erix-run-core.js";
import * as jobsApi from "../../examples/pi-extension/erix-run-jobs.js";
import {
  COMPLETION_SEND_TTL_MS,
  NOTIFY_RETRY_DELAYS_MS,
  createAsyncJobRegistry,
  createAsyncRuntime,
  createCompletionSendRegistry,
  jobView,
  statusFilePath,
  writeStatusFile,
} from "../../examples/pi-extension/erix-run-jobs.js";
import {
  PARENT_WAKE_TEXT,
  WAKE_PENDING_MS,
  createParentWake,
} from "../../examples/pi-extension/erix-run-parent-wake.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { makeTmp } from "../helpers/tmp.js";
import { formatAsyncResult } from "../../examples/pi-extension/erix-run-format.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 同步结果的字段全集（测试侧从 jobs 导出的派生表取，① 那条断言负责验它没骗人）。 */
const SYNC_FIELDS = jobsApi.SYNC_RESULT_FIELDS;

async function tempDir(prefix = "erix-run-async-") {
  return makeTmp(prefix);
}

async function waitUntil(predicate, { timeoutMs = 3_000, stepMs = 5, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

const P_OK = {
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
};

/** 可控延迟的 runJob：派工必须不等它。`release()` 在建好就可调，不必等 runJob 起跑。 */
function gatedJob(extra = {}) {
  const state = { started: 0, settled: 0, signals: [] };
  let unblock = null;
  const gate = new Promise((resolve) => { unblock = resolve; });
  state.release = () => unblock();
  state.job = async (params, opts) => {
    state.started += 1;
    state.signals.push(opts.signal);
    await gate;
    state.settled += 1;
    return { ...P_OK, ...(extra.payload ?? {}) };
  };
  return state;
}

async function makeRuntime({ job, sent, registry = createAsyncJobRegistry(), sendRegistry = createCompletionSendRegistry(), now, extra = {} } = {}) {
  const home = await tempDir("erix-run-async-home-");
  const runtime = createAsyncRuntime({
    home,
    registry,
    sendRegistry,
    ...(now === undefined ? {} : { now }),
    notify: (runJob, content, options) => {
      sent.push({ runId: runJob.runId, content, ...options });
      return true;
    },
    ...(job === undefined ? {} : { runJob: job }),
    ...extra,
  });
  return { runtime, home, registry, sendRegistry, sent };
}

/**
 * 假时钟（issue #659 第 1 格）：投递重试的三档是 5s / 10s / 30s，真等一轮要 45 秒。
 *
 * `setTimeout` / `clearTimeout` / `now` 三个注进 `createAsyncRuntime`（看门狗与重试共用同一对），
 * 所以 `tick()` 推的是**真代码路径**，不是重写一份重试逻辑。
 */
function fakeClock(start = 1_000_000) {
  let current = start;
  let seq = 0;
  /** @type {Map<number, {fn:Function, at:number, delay:number}>} */
  const timers = new Map();
  return {
    timers,
    now: () => current,
    setTimeout: (fn, delay) => {
      seq += 1;
      timers.set(seq, { fn, at: current + delay, delay });
      return seq;
    },
    clearTimeout: (id) => { timers.delete(id); },
    /** 还挂着的定时器延迟（升序）：钉「档位」用。 */
    pendingDelays: () => [...timers.values()].map((timer) => timer.delay).sort((a, b) => a - b),
    /** 推到**最早**那个定时器并执行它；一个都没有就返回 false。 */
    tick() {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (next === undefined) return false;
      const [id, timer] = next;
      timers.delete(id);
      current = timer.at;
      timer.fn();
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// R1（issue #1144 翻缺省）：不传 async 就是异步派工；显式 async:false 才是原有同步语义
// ---------------------------------------------------------------------------

test("#234 R1 + #1144：不传 async / async:true 都是异步派工（回句柄，返回时内层 run 还没跑）", async () => {
  for (const raw of [{ task: "t", cwd: repoRoot }, { task: "t", cwd: repoRoot, async: true }]) {
    const sent = [];
    const job = gatedJob();
    const { runtime } = await makeRuntime({ job: job.job, sent });
    const sessionDir = await tempDir("erix-run-async-dir-");

    const startedAt = Date.now();
    // 哨兵必须留，且**不能 unref**：少了这段 `Promise.race`（或把定时器 unref 掉），退化成分支时这一格
    // **不是干净的红**——它挂在 `sync()` 里等一个永不放闸的 gated job，而循环上再没别的活句柄，
    // 于是 node:test 报「Promise resolution is still pending but the event loop has already resolved」：
    // 实测变异 `!== true` ⇒ `pass 0 / fail 0 / cancelled 73`，看不出坏在哪一格。
    let hangTimer;
    let outcome;
    let returnedAt;
    try {
      // race 本体也在 try 里：`dispatch()` 意外 reject 时也要放闸（否则那一格吊到测试超时）。
      outcome = await Promise.race([
        runtime.dispatch(
          { ...raw, sessionDir, maxRounds: 6, timeoutMs: core.MIN_TIMEOUT_MS },
          {},
        ),
        new Promise((resolve) => { hangTimer = setTimeout(() => resolve("__sync_hang__"), 2_000); }),
      ]);
      returnedAt = Date.now();

      assert.notEqual(outcome, "__sync_hang__", `${JSON.stringify(raw)} 不能落进同步分支等内层 run（#1144：缺省必须秒级回句柄）`);
      assert.equal(outcome.kind, "started", `${JSON.stringify(raw)} 必须走异步分支（#1144：缺省即异步）`);
      // 句柄形状与下方 `async:true` 那格逐字同形：翻缺省不许顺手改句柄字段面
      assert.deepEqual(
        Object.keys(outcome.handle).sort(),
        ["cwd", "maxRounds", "model", "modelRequested", "quiet", "runId", "sessionDir", "status", "statusPath", "timeoutMs"],
        "缺省路径交出的句柄字段面必须与显式 async:true 同形",
      );
      assert.equal(runtime.registry.get(outcome.handle.runId).status, "running", "缺省派工的 job 必须进了注册表");
      assert.ok(returnedAt - startedAt < 1_000, `派工必须秒级返回，实测 ${returnedAt - startedAt}ms`);
      assert.equal(job.settled, 0, "返回时内层 run 一个字节都还没跑完（这是本单的核心主张）");
      assert.deepEqual(sent, [], "派工那一刻不发完成通知");
    } finally {
      // 红的时候也要放闸，否则内层 run 永远吊着（断言红 ≠ 可以不结算）
      clearTimeout(hangTimer);
      job.release();
    }
    await waitUntil(() => job.settled === 1, { label: "内层 run 结算" });
  }
});

test("#1144：显式 async:false 才走同步语义（完整终局载荷、不进注册表、不发通知）", async () => {
  const sent = [];
  const { runtime } = await makeRuntime({ job: async () => ({ ...P_OK }), sent });

  const outcome = await runtime.dispatch({ task: "t", cwd: repoRoot, async: false }, {});
  assert.equal(outcome.kind, "sync", "显式 async:false 必须是同步分支");
  assert.equal(outcome.payload.ok, true);
  assert.equal(outcome.payload.termination.reason, "end_turn");
  // 同步面一个 job 也不进注册表（否则显式同步也留下了状态）
  assert.equal(runtime.registry.size, 0, "同步分支不落异步注册表");
  assert.deepEqual(sent, [], "同步分支不发完成通知（它本来就是自己等回来的）");
});

test("#1144：显式 async:false 确实「等到底」——内层 run 没结算时这次调用不返回", async () => {
  // 上面那一格的 job 立即 resolve，它只证了「交出的是终局载荷」，证不了**等**（那才是同步语义的全部内容）。
  // 这一格用 gated job 钉住它：未放闸前 promise 不得结算；缺省若漂回异步，这里当场红（started 会立刻 settle）。
  const sent = [];
  const job = gatedJob();
  const { runtime } = await makeRuntime({ job: job.job, sent });

  let returned = false;
  let settled = null;
  const pending = runtime.dispatch({ task: "t", cwd: repoRoot, async: false }, {}).then((outcome) => {
    returned = true;
    settled = outcome;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(returned, false, "未放闸前不得返回（漂成异步就是在这里红）");
  assert.equal(job.started, 1, "内层 run 已经开跑，只是还没终局");

  job.release();
  await pending;
  assert.equal(settled.kind, "sync", "放闸后交出的必须是终局载荷，不是句柄");
  assert.equal(settled.payload.termination.reason, "end_turn");
  assert.equal(runtime.registry.size, 0, "同步分支不进注册表");
  assert.deepEqual(sent, [], "同步分支不发完成通知");
});

test("#234 R1：async:true 立即返回句柄，且返回时内层 run 还没结束", async () => {
  const sent = [];
  const job = gatedJob();
  const { runtime, registry } = await makeRuntime({ job: job.job, sent });
  const sessionDir = await tempDir("erix-run-async-dir-");

  const startedAt = Date.now();
  const outcome = await runtime.dispatch({
    task: "改点东西", cwd: repoRoot, sessionDir, async: true, maxRounds: 6, timeoutMs: core.MIN_TIMEOUT_MS,
  }, {});
  const returnedAt = Date.now();

  assert.equal(outcome.kind, "started");
  assert.ok(returnedAt - startedAt < 1_000, `派工必须秒级返回，实测 ${returnedAt - startedAt}ms`);
  assert.equal(job.settled, 0, "返回时内层 run 一个字节都还没跑完（这是本单的核心主张）");
  // 再给一个宏任务：后台仍未结束、状态仍是 running（证明定时器与 run 都真的活在 execute 之外）
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(job.settled, 0, "过了一个宏任务仍未结束");
  assert.equal(runtime.registry.get(outcome.handle.runId).status, "running");
  assert.deepEqual(
    Object.keys(outcome.handle).sort(),
    ["cwd", "maxRounds", "model", "modelRequested", "quiet", "runId", "sessionDir", "status", "statusPath", "timeoutMs"],
  );
  assert.equal(outcome.handle.status, "running");
  assert.equal(outcome.handle.cwd, repoRoot);
  assert.equal(outcome.handle.maxRounds, 6);
  // #1295：`model` = 本次 run 真用的模型——**终局前解析值未知 ⇒ null**（不替引擎编一个）；
  // `modelRequested` = 派工 override，没传就是 null。
  assert.equal(outcome.handle.model, null, "终局前解析值未知 ⇒ null，不编一个模型名");
  assert.equal(outcome.handle.modelRequested, null, "没传 model override 就是 null");
  assert.equal(outcome.handle.timeoutMs, core.MIN_TIMEOUT_MS);
  assert.equal(outcome.handle.sessionDir, sessionDir);
  assert.equal(
    outcome.handle.statusPath,
    path.join(sessionDir, "outputs", outcome.handle.runId, "status.json"),
    "status.json 与 judge.log 同一棵树（#207 已有布局，不新造一棵）",
  );

  // status → 还在跑（内层已被排上微任务：此时已起跑但没结束）
  await waitUntil(() => job.started === 1, { label: "inner run started after the handle returned" });
  assert.equal(job.settled, 0, "查状态时内层仍未结束");
  const running = runtime.act({ action: "status", runId: outcome.handle.runId });
  assert.equal(running.kind, "status");
  assert.equal(running.view.status, "running");
  assert.equal(running.view.termination, null, "没终局就不替引擎发明一个 termination.reason");

  // 放行 → 终局
  job.release();
  await waitUntil(() => registry.get(outcome.handle.runId).status === "completed", { label: "completed" });
  const done = runtime.act({ action: "result", runId: outcome.handle.runId });
  assert.equal(done.kind, "result");
  assert.equal(done.view.status, "completed");
  // R2：result 必须回终局四件套 + #207 R4 的 artifacts
  assert.equal(done.view.termination.reason, "end_turn");
  assert.equal(done.view.truncated, false);
  assert.equal(done.view.rounds, 3);
  assert.deepEqual(done.view.usage, { input_tokens: 11, output_tokens: 4 });
  assert.deepEqual(done.view.artifacts, { transcriptPath: null, judgeLogPath: null });
  assert.equal(done.view.ok, true);
  assert.equal(done.view.resumable, false);
  assert.equal(sent.length, 1, "完成只通知一次");
  assert.match(sent[0].content, new RegExp(`\\[erix_run ${outcome.handle.runId}\\] completed`, "u"));
  assert.equal(sent[0].triggersTurn, true, "quiet 缺省时成功完成也唤醒");

  // 盘上的 status.json 与内存视图一致（查询侧两条路同一形状）
  const disk = JSON.parse(readFileSync(outcome.handle.statusPath, "utf8"));
  assert.equal(disk.status, "completed");
  assert.equal(disk.termination.reason, "end_turn");
  assert.deepEqual(disk.usage, { input_tokens: 11, output_tokens: 4 });
  assert.equal(disk.rounds, 3);
  assert.equal(disk.truncated, false);
  assert.deepEqual(disk.artifacts, { transcriptPath: null, judgeLogPath: null });
});

test("#234 R6：不传 sessionDir 的异步 run 不落盘（内存可查，句柄里 statusPath 是 null）", async () => {
  const home = await tempDir("erix-run-async-nohome-");
  const dir = await tempDir("erix-run-async-nodir-");
  const job = gatedJob();
  const runtime = createAsyncRuntime({ home, registry: createAsyncJobRegistry(), runJob: job.job, notify: () => true });
  const { handle } = runtime.start({ task: "t", cwd: dir, async: true });
  assert.equal(handle.statusPath, null);
  assert.deepEqual(readdirSync(dir), [], "工作目录里没有 status.json");
  assert.deepEqual(readdirSync(home), [], "注入的 home 下也没建东西（不污染 ~/.erix）");
  assert.equal(runtime.act({ action: "status", runId: handle.runId }).view.status, "running");
  job.release();
  await waitUntil(() => runtime.registry.get(handle.runId).status === "completed");
  assert.deepEqual(readdirSync(dir), [], "终局也不该凭空造目录");
});

// ---------------------------------------------------------------------------
// R2：action 面
// ---------------------------------------------------------------------------

test("#234 R2：action:list / 未知 runId / 缺 runId 的形状", async () => {
  const job = gatedJob();
  const { runtime } = await makeRuntime({ job: job.job, sent: [] });
  const a = runtime.start({ task: "a", cwd: repoRoot, async: true }).handle;
  const b = runtime.start({ task: "b", cwd: repoRoot, async: true, quiet: true }).handle;

  const list = runtime.act({ action: "list" });
  assert.equal(list.kind, "list");
  assert.equal(list.active, 2);
  assert.deepEqual(list.jobs.map((entry) => entry.runId).sort(), [a.runId, b.runId].sort());
  assert.deepEqual(Object.keys(list.jobs[0]).sort(), [
    "createdAt", "cwd", "elapsedMs", "finishedAt", "model", "ok", "rounds", "runId",
    "sessionDir", "status", "statusPath", "termination",
  ]);

  assert.equal(runtime.act({ action: "status", runId: "no-such-run" }).kind, "unknown-run");
  assert.equal(runtime.act({ action: "cancel" }).kind, "error", "cancel 没给 runId 要当场报");
  assert.equal(runtime.act({ action: "cancel" }).code, "bad_params");
  assert.equal(runtime.act({ action: "result", runId: "no-such-run" }).kind, "unknown-run");

  job.release();
  await waitUntil(() => runtime.act({ action: "list" }).active === 0);
  assert.equal(runtime.act({ action: "list" }).active, 0);
});

test("#234 R2：跨 /reload 查询 —— 内存表空了仍能从 status.json 读回终局", async () => {
  const sessionDir = await tempDir("erix-run-async-reload-");
  const runId = "erix-run-old-1";
  const written = writeStatusFile({
    sessionDir, runId,
    view: { runId, status: "completed", termination: { reason: "judge_done" }, rounds: 9, usage: { input_tokens: 1, output_tokens: 2 } },
  });
  assert.equal(written.error, undefined);
  assert.equal(written.path, path.join(sessionDir, "outputs", runId, "status.json"));

  // 新实例（模拟 /reload 之后的扩展实例）：内存表空的，但知道这个 sessionDir
  const registry = createAsyncJobRegistry();
  registry.noteDir(sessionDir);
  const runtime = createAsyncRuntime({ registry, runJob: async () => P_OK, notify: () => true });
  const found = runtime.act({ action: "result", runId });
  assert.equal(found.kind, "result");
  assert.equal(found.source, "disk", "内存 miss → 必须回落到盘上的 status.json");
  assert.equal(found.view.termination.reason, "judge_done");
  assert.equal(found.view.rounds, 9);

  // 坏文件（半截 JSON）不能把查询面带崩：当作「没有」
  writeFileSync(path.join(sessionDir, "outputs", "broken", "status.json").replace("broken", runId), "{not json", "utf8");
  mkdirSync(path.join(sessionDir, "outputs", "broken"), { recursive: true });
  writeFileSync(path.join(sessionDir, "outputs", "broken", "status.json"), "{not json", "utf8");
  assert.equal(runtime.act({ action: "status", runId: "broken" }).kind, "unknown-run");
});

// ---------------------------------------------------------------------------
// R3：取消
// ---------------------------------------------------------------------------

test("#234 R3：cancel 把 signal 打进内层 runToolLoop，终局是 aborted 而不是悬挂", async () => {
  // 真 runToolLoop + 第二轮永悬的 provider：只有 signal 真打进去才能拿到 aborted
  const dir = await tempDir("erix-run-async-cancel-");
  const home = await tempDir("erix-run-async-cancel-home-");
  let calls = 0;
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat() {
      calls += 1;
      if (calls > 1) return new Promise(() => {});
      return {
        content: [{ type: "tool_use", id: "c1", name: "exec", input: { command: "sleep 1" } }],
        stopReason: "tool_use",
        usage: { input_tokens: 120, output_tokens: 30 },
      };
    },
  };
  const lib = {
    source: "fake://lib",
    index: {
      runToolLoop,
      createMemoryTranscriptStore,
      createFileTranscriptStore,
      createJsonFileModelConfigProvider,
      createOpenAIProvider: (config) => ({ ...config }),
    },
    binTools: {
      buildCliToolsSystemPrompt: () => "TOOLS",
      createCliTools: () => ({ tools: [{ name: "exec", description: "exec", input_schema: {} }], executeTool: async () => "ok", truncateResult: (t) => t }),
      truncateResult: (t) => t,
    },
  };
  const sent = [];
  const runtime = createAsyncRuntime({
    home,
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    notify: (job, content, options) => { sent.push({ runId: job.runId, content, ...options }); return true; },
    deps: {
      env: {},
      home,
      loadLib: async () => lib,
      loadSlot: async () => ({ slot: { endpoint: "https://r/v1", model: "slot-model", apiKey: "k" }, configPath: "/tmp/fake.json" }),
      createProvider: () => provider,
      createAssembly: () => ({ tools: [{ name: "exec", description: "exec", input_schema: {} }], executeTool: async () => "ok" }),
      createStore: () => createMemoryTranscriptStore(),
    },
  });

  const { handle } = runtime.start({ task: "长跑", cwd: dir, async: true, sessionDir: dir });
  await waitUntil(() => calls >= 2, { label: "inner run reached round 2" });
  const cancel = runtime.act({ action: "cancel", runId: handle.runId });
  assert.equal(cancel.kind, "cancel");
  assert.equal(cancel.cancelled, true);
  assert.equal(cancel.view.status, "aborted", "取消必须当场可见，不能等内层自己醒");

  await waitUntil(() => runtime.registry.get(handle.runId).payload !== undefined, { label: "inner run settled" });
  const job = runtime.registry.get(handle.runId);
  assert.equal(job.payload.aborted, true, "内层终局必须是 aborted");
  assert.equal(job.payload.termination.reason, "aborted");
  assert.equal(job.payload.termination.partial, true, "#180：中止的 partial 事实要带回来");
  assert.deepEqual(
    { input_tokens: job.payload.usage.input_tokens, output_tokens: job.payload.usage.output_tokens },
    { input_tokens: 120, output_tokens: 30 },
    "#180：花过 token 的中止不能记成零用量",
  );
  assert.equal(job.payload.rounds, 1);

  const disk = JSON.parse(readFileSync(handle.statusPath, "utf8"));
  assert.equal(disk.status, "aborted");
  assert.equal(disk.termination.reason, "aborted");
  assert.equal(disk.aborted, true);
  assert.equal(sent.length, 1, "取消只通知一次");
  assert.match(sent[0].content, /aborted/u);
  assert.equal(sent[0].triggersTurn, true, "中止是可动作的结果，必须唤醒");

  // 再取消一次：不重复投递、不假装取消成功
  const again = runtime.act({ action: "cancel", runId: handle.runId });
  assert.equal(again.cancelled, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 1, "重复 cancel 不得二次投递");
});

// ---------------------------------------------------------------------------
// R5 / 机制 5：timeoutMs 定时器搬出 execute()
// ---------------------------------------------------------------------------

test("#234 R5：异步分支返回后 timeoutMs 到点仍把终局写成 aborted 并落进 status.json（内层连 abort 都不理）", async () => {
  const sent = [];
  const dir = await tempDir("erix-run-async-watchdog-");
  // 内层连 signal 都不看、永远不返回：只有 run 级看门狗能把状态从 running 推到 aborted
  const job = async (_params, { signal }) => {
    await new Promise((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); });
    return new Promise(() => {});
  };
  const { runtime } = await makeRuntime({ job, sent });
  const { handle } = runtime.start({ task: "卡死", cwd: dir, async: true, sessionDir: dir, timeoutMs: core.MIN_TIMEOUT_MS });
  assert.equal(runtime.registry.get(handle.runId).status, "running");
  assert.equal(JSON.parse(readFileSync(handle.statusPath, "utf8")).status, "running");

  await waitUntil(() => JSON.parse(readFileSync(handle.statusPath, "utf8")).status === "aborted", {
    timeoutMs: 4_000, label: "watchdog wrote aborted into status.json",
  });
  const view = runtime.act({ action: "status", runId: handle.runId }).view;
  assert.equal(view.status, "aborted");
  assert.equal(view.timeout, true, "看门狗写的终局要如实标 timeout");
  assert.equal(sent.length, 1, "看门狗也要发一次通知（否则父会话永远等不到）");
  assert.match(sent[0].content, /aborted/u);
  assert.equal(runtime.registry.get(handle.runId).status, "aborted", "内存视图与盘上不能分叉");
});

test("#234 R5：看门狗到点之后内层真终局仍要落盘，但不得二次投递", async () => {
  const sent = [];
  let release;
  const dir = await tempDir("erix-run-async-late-");
  const { runtime } = await makeRuntime({
    sent,
    job: async () => { await new Promise((resolve) => { release = resolve; }); return { ...P_OK, timeout: true, aborted: true, termination: { reason: "aborted" } }; },
  });
  const { handle } = runtime.start({ task: "t", cwd: dir, async: true, sessionDir: dir, timeoutMs: core.MIN_TIMEOUT_MS });
  await waitUntil(() => runtime.registry.get(handle.runId).status === "aborted", { timeoutMs: 4_000 });
  release();
  await waitUntil(() => runtime.registry.get(handle.runId).payload !== undefined, { timeoutMs: 4_000 });
  assert.equal(runtime.registry.get(handle.runId).latePayload, true, "迟到的真终局要留痕");
  const view = runtime.act({ action: "result", runId: handle.runId }).view;
  assert.equal(view.termination.reason, "aborted");
  assert.deepEqual(view.usage, { input_tokens: 11, output_tokens: 4 }, "迟到终局的四件套也要能查到");
  assert.equal(sent.length, 1, "去重：看门狗与迟到终局只投一次");
});

// ---------------------------------------------------------------------------
// 机制 4：投递去重注册表
// ---------------------------------------------------------------------------

test("#234 机制4：createCompletionSendRegistry —— 同一 key 只 owned 一次；没投成功让位重试；TTL 与容量上限", () => {
  let now = 1_000;
  const registry = createCompletionSendRegistry(100, 2);

  const first = registry.claim("run-1", now);
  assert.equal(first.owned, true);
  const dup = registry.claim("run-1", now);
  assert.equal(dup.owned, false, "同一 run 的完成不能投两次");
  first.settle(true, now);

  // 投失败 → 条目让出去，允许重试（照上游：settle(false) 直接删条目）
  const failed = registry.claim("run-2", now);
  failed.settle(false, now);
  const retry = registry.claim("run-2", now);
  assert.equal(retry.owned, true, "没投成功就不该占着去重位");
  retry.settle(true, now);
  assert.equal(registry.claim("run-2", now).owned, false, "投成功之后必须占住");
  assert.equal(registry.size, 2);

  // TTL：两条都是「已投递且过期」→ 下一次 claim 先 prune，然后允许再占
  now += 101;
  const again1 = registry.claim("run-1", now);
  assert.equal(again1.owned, true, "TTL 过期后条目要能淘汰");
  again1.settle(true, now);
  const again2 = registry.claim("run-2", now);
  assert.equal(again2.owned, true, "两条都过期了，都要能重占");
  again2.settle(true, now);

  // 容量上限 cap=2：第三条已投递条目挤掉最老的已投递条目（未投递的 in-flight 不动，照上游）
  registry.claim("run-3", now).settle(true, now);
  assert.ok(registry.size <= 2, `容量上限必须生效，实测 size=${registry.size}`);
  assert.equal(registry.has("run-1"), false, "淘汰从插入序升始");
  assert.equal(COMPLETION_SEND_TTL_MS, 10 * 60 * 1000, "TTL 与 pi-subagents 同一对常量");
});

test("#234 机制4：同一 run 的完成被多个来源触发时只投递一次（去重注册表在 runtime 里真起作用）", async () => {
  const sent = [];
  const { runtime, registry } = await makeRuntime({ job: async () => ({ ...P_OK }), sent });
  const { handle } = runtime.start({ task: "t", cwd: repoRoot, async: true });
  await waitUntil(() => registry.get(handle.runId).status === "completed");
  assert.equal(sent.length, 1);
  // 另外两个触发源：reload 之后旧闭包再投一次、宿主手动重试
  assert.equal(runtime.notifySettled(registry.get(handle.runId)).delivered, false);
  assert.equal(runtime.notifySettled(registry.get(handle.runId)).delivered, false);
  assert.equal(sent.length, 1, "去重注册表改成不去重时这条必须变红");
});

// ---------------------------------------------------------------------------
// 机制 2/3：parent-wake 双分支 + pending 窗口 + reload 安全 + 唤醒策略
// ---------------------------------------------------------------------------

function fakePi() {
  const calls = { sendMessage: [], sendUserMessage: [] };
  return {
    calls,
    pi: {
      // #670 第 4 格：pi 的契约是 `void`。**块体**（不返回 `push` 的长度）才能证明「生产代码不消费
      // 投递返回值」——表达式体返回数字，一旦有人写了 `if (pi.sendMessage(…))` 这类消费，这套桩也不会红。
      sendMessage(message, options) { calls.sendMessage.push({ message, options }); },
      sendUserMessage(content, options) { calls.sendUserMessage.push({ content, options }); },
    },
  };
}

/**
 * 一行源码是不是「**消费**投递返回值」的调用点（`#670` 第 4 格）。
 * 语句式 `pi.sendMessage(...)` / `await pi.sendMessage(...)` ⇒ false；
 * 赋值 / `return` / 当条件 / 传参 / 链式 ⇒ true。注释行不算调用点（本仓注释里大量引用调用形态）。
 */
function consumesDeliveryResult(line) {
  if (!/\.send(?:User)?Message\(/u.test(line)) return false;
  if (/^\s*(?:\/\/|\*|\/\*)/u.test(line)) return false;
  return !/^\s*(?:await\s+)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.send(?:User)?Message\(/u.test(line);
}

test("#670 第4格：假投递口返回 undefined（pi 的 `void` 契约），不再返回 Array.push 的长度", () => {
  const { calls, pi } = fakePi();
  assert.equal(pi.sendMessage({ content: "x" }, { triggerTurn: false }), undefined,
    "sendMessage 必须返回 undefined——表达式体会返回 push 的长度（数字），那套桩就证明不了「生产代码不消费返回值」");
  assert.equal(pi.sendUserMessage("y", { deliverAs: "steer" }), undefined);
  assert.equal(calls.sendMessage.length, 1, "返回 undefined 不妨碍收件箱记账");
  assert.equal(calls.sendUserMessage.length, 1);
});

test("#670 第4格：投递调用点都是语句式，没人消费 sendMessage / sendUserMessage 的返回值（静态守卫）", () => {
  // ① 装置自证：判据必须有牙齿（否则下面那条在「匹配器接受一切」的世界里照样绿）
  assert.equal(consumesDeliveryResult("  const id = pi.sendMessage(m, o);"), true, "赋值 = 消费返回值");
  assert.equal(consumesDeliveryResult("  return pi.sendMessage(m, o);"), true, "return = 消费返回值");
  assert.equal(consumesDeliveryResult("  if (pi.sendMessage(m, o)) {}"), true, "当条件用 = 消费返回值");
  assert.equal(consumesDeliveryResult("  pi.sendMessage(m, o);"), false, "语句式不算消费");
  assert.equal(consumesDeliveryResult("  await wake.sendUserMessage(t, o);"), false, "await 语句式不算消费");
  assert.equal(consumesDeliveryResult("  // 注释里提到 pi.sendMessage(m, o) 不算调用点"), false);

  // ② 本体：真调用点（parent-wake 的 pi 直调 + erix-run.ts 的两处投递）
  const offenders = [];
  for (const file of ["erix-run-parent-wake.js", "erix-run.ts"]) {
    const src = readFileSync(new URL(`../../examples/pi-extension/${file}`, import.meta.url), "utf8");
    src.split("\n").forEach((line, index) => {
      if (consumesDeliveryResult(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [],
    `pi 的 sendMessage / sendUserMessage 契约是 void：调用点必须是语句，不许赋值/return/当条件：\n${offenders.join("\n")}`);
});

/**
 * pi 侧 `invalidate()` 的原文（`dist/core/extensions/runner.js` 的 `invalidate` 默认文案，逐字取）。
 * #659 第 4 格要求 reload 窗口内的 `notifyError` 带上它——那是这个窗口里唯一可机读的根因。
 */const STALE_CTX_MESSAGE = "This extension ctx is stale after session replacement or reload."
  + " Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload()."
  + " For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession."
  + " For reload, do not use the old ctx after await ctx.reload().";

function fakeCtx({ idle = true, sessionId = "s-1", sessionManager, stale = false } = {}) {
  const manager = sessionManager ?? { getSessionId: () => sessionId };
  let isStale = stale;
  return {
    isIdle: () => {
      // 真 pi 的 `ExtensionContext` 在 `AgentSession.reload()` 里 `oldRunner.invalidate()` 之后，
      // 每个访问器都 `assertActive()` 抛原文（`dist/core/extensions/runner.js` 的 `invalidate` 默认文案）。
      if (isStale) throw new Error(STALE_CTX_MESSAGE);
      return idle;
    },
    sessionManager: manager,
    /** 模拟 `oldRunner.invalidate()`：此后旧 ctx 的访问器一律抛失效上下文原文。 */
    markStale() { isStale = true; },
  };
}

test("#234 机制2：idle 分支 —— 消息只追加（triggerTurn:false），另发一条 steer 用户消息起一轮", () => {
  const { pi, calls } = fakePi();
  const wake = createParentWake(pi);
  wake.bindSession(fakeCtx({ idle: true }));

  const triggered = wake.sendMessage({ customType: "erix-run-notify", content: "done" }, { triggerTurn: true });
  assert.equal(triggered, true);
  assert.deepEqual(calls.sendMessage, [{ message: { customType: "erix-run-notify", content: "done" }, options: { triggerTurn: false } }],
    "idle 时不能把 triggerTurn:true 原样交给 pi");
  assert.deepEqual(calls.sendUserMessage, [{ content: PARENT_WAKE_TEXT, options: { deliverAs: "steer" } }]);
});

test("#234 机制2：父会话忙时退化为「原样追加 + 不排 steer」，不硬触发", () => {
  const { pi, calls } = fakePi();
  const wake = createParentWake(pi);
  wake.bindSession(fakeCtx({ idle: false }));

  const triggered = wake.sendMessage({ customType: "erix-run-notify", content: "done" }, { triggerTurn: true });
  assert.equal(triggered, false, "isIdle 硬编码成永远 idle 时这条必须变红");
  assert.deepEqual(calls.sendMessage, [{ message: { customType: "erix-run-notify", content: "done" }, options: { triggerTurn: true } }],
    "忙时原样透传，由 pi 按当前投递策略处理");
  assert.deepEqual(calls.sendUserMessage, [], "忙时不能排 steer（否则会把消息塞进正在跑的一轮）");
});

test("#234 机制2：triggerTurn 不是 true 时一律透传（不建 reservation）", () => {
  const { pi, calls } = fakePi();
  const wake = createParentWake(pi);
  wake.bindSession(fakeCtx({ idle: true }));
  assert.equal(wake.sendMessage({ content: "x" }, { triggerTurn: false }), false);
  assert.equal(wake.sendMessage({ content: "x" }), false);
  assert.equal(calls.sendUserMessage.length, 0);
  assert.equal(calls.sendMessage.length, 2);
});

test("#659 第2格：rearmIfUnstarted —— pending 且从未起轮才补排 steer（有界：同一个 reservation 只补一次）", () => {
  let now = 200_000;
  const { pi, calls } = fakePi();
  const wake = createParentWake(pi, () => now);
  wake.bindSession(fakeCtx({ idle: true }));

  // 没有欠账时什么都不做（session_start / agent_end 每次都会调它，不能无中生有一条 steer）
  assert.equal(wake.rearmIfUnstarted(), false);
  assert.equal(calls.sendUserMessage.length, 0);

  wake.sendMessage({ content: "a" }, { triggerTurn: true });
  assert.equal(calls.sendUserMessage.length, 1);
  assert.equal(wake.isPending(), true, "排了 steer 但还没有 agent_start ⇒ 欠着一轮");

  // 补偿回路：不干等 WAKE_PENDING_MS，直接补排一次
  assert.equal(wake.rearmIfUnstarted(), true);
  assert.equal(calls.sendUserMessage.length, 2, "补排的也是同一条 steer 提示（走同一个投递口）");
  assert.deepEqual(calls.sendUserMessage[1], { content: PARENT_WAKE_TEXT, options: { deliverAs: "steer" } });

  // 有界：同一个 reservation 只补一次（否则每个 agent_end 都再排一条，父会话变成永动机）
  assert.equal(wake.rearmIfUnstarted(), false);
  assert.equal(calls.sendUserMessage.length, 2);

  // agent_start 清位 ⇒ 欠账结清，再调什么都不做
  wake.agentStarted();
  assert.equal(wake.isPending(), false);
  assert.equal(wake.rearmIfUnstarted(), false);
  assert.equal(calls.sendUserMessage.length, 2);

  // 新排一条 steer 是**新的一次欠账**：补偿额度跟着重置（不会因为上一轮用掉就再也不补）
  wake.sendMessage({ content: "b" }, { triggerTurn: true });
  assert.equal(calls.sendUserMessage.length, 3);
  assert.equal(wake.rearmIfUnstarted(), true, "新欠账要有新的补偿额度");
  assert.equal(calls.sendUserMessage.length, 4);
});

test("#659 第3格：`sent` 的上界是「宿主接受了这次调用」—— pi 返回 void 不算已送达，只有 agent_start 才是确认", () => {
  const { pi, calls } = fakePi();
  const wake = createParentWake(pi);
  wake.bindSession(fakeCtx({ idle: true }));

  // 投递口把消息交给了 pi（`sendMessage` / `sendUserMessage` 的契约都是 void，不抛 ≠ 送达）
  assert.equal(wake.sendMessage({ customType: "erix-run-notify", content: "done" }, { triggerTurn: true }), true);
  assert.equal(calls.sendMessage.length, 1);
  assert.equal(calls.sendUserMessage.length, 1);
  assert.equal(wake.isPending(), true,
    "宿主接受了调用，但观察侧还没看到 agent_start ⇒ 这条唤醒仍然欠着（sent 不是已送达）");

  // 观察侧确认：`agent_start` 真的来了，才算「进了会话」
  wake.agentStarted();
  assert.equal(wake.isPending(), false, "只有 agent_start 能结清欠账");

  // 文档面同一条边界（#659 第 3 格要求在代码注释与 README 里写准确，不许写成「已送达」）
  // README 现在中英两面成对（`README.md` 英文、`README_cn.md` 中文）：每个面按自己的语言断言同一条边界。
  const docFaces = [
    { relative: "examples/pi-extension/erix-run-jobs.js", phrase: /宿主接受了这次(投递)?调用/u, negated: /不是\*{0,2}「已送达」/u },
    { relative: "examples/pi-extension/ASYNC_cn.md", phrase: /宿主接受了这次(投递)?调用/u, negated: /不是\*{0,2}「已送达」/u },
    { relative: "examples/pi-extension/ASYNC.md", phrase: /host accepted this call/iu, negated: /not\*{0,2} "the message really entered the session"/iu },
  ];
  for (const { relative, phrase, negated } of docFaces) {
    const text = readFileSync(path.join(repoRoot, relative), "utf8");
    assert.match(text, phrase, `${relative} 要写清 sent 的上界是「宿主接受了这次调用」（该面自己的语言）`);
    assert.match(text, negated, `${relative} 必须显式否掉「已送达」这个读法`);
  }
});

test("#234 机制2：WAKE_PENDING_MS 窗口 —— 窗口内不重复排 steer，超窗后重新排，agent_start 清位", () => {
  let now = 100_000;
  const { pi, calls } = fakePi();
  const wake = createParentWake(pi, () => now);
  wake.bindSession(fakeCtx({ idle: true }));

  wake.sendMessage({ content: "a" }, { triggerTurn: true });
  assert.equal(calls.sendUserMessage.length, 1);
  assert.equal(wake.isPending(), true);

  // 窗口内再来一条：消息照常追加，但不再排第二条 steer
  now += WAKE_PENDING_MS - 1;
  assert.equal(wake.sendMessage({ content: "b" }, { triggerTurn: true }), true);
  assert.equal(calls.sendUserMessage.length, 1, "去掉 pending 窗口时这条必须变红");
  assert.equal(calls.sendMessage.length, 2, "通知本身仍然要追加");

  // 超窗：那条唤醒那一轮丢了（被处理掉/失败的 prompt 不发 agent_start），允许再排
  now += 2;
  assert.equal(wake.sendMessage({ content: "c" }, { triggerTurn: true }), true);
  assert.equal(calls.sendUserMessage.length, 2);

  // 正常路径：唤醒换来了 agent_start → 清位，下一条立刻能再排
  wake.agentStarted();
  assert.equal(wake.isPending(), false);
  wake.sendMessage({ content: "d" }, { triggerTurn: true });
  assert.equal(calls.sendUserMessage.length, 3);
});

test("#234 机制2：reservation 挂 Symbol.for + WeakMap（按 sessionManager）→ 扩展 /reload 不丢 pending", () => {
  let now = 500_000;
  const manager = { current: "s-reload", getSessionId() { return this.current; } };
  const first = fakePi();
  const wakeA = createParentWake(first.pi, () => now);
  wakeA.bindSession(fakeCtx({ idle: true, sessionManager: manager }));
  wakeA.sendMessage({ content: "a" }, { triggerTurn: true });
  assert.equal(first.calls.sendUserMessage.length, 1);

  // 模拟 /reload：新扩展实例、新唤醒器，但 sessionManager 与 sessionId 都没变
  const second = fakePi();
  const wakeB = createParentWake(second.pi, () => now);
  wakeB.bindSession(fakeCtx({ idle: true, sessionManager: manager }));
  wakeB.sendMessage({ content: "b" }, { triggerTurn: true });
  assert.equal(second.calls.sendUserMessage.length, 0, "reload 后 pending 必须还在（WeakMap 按 sessionManager 键）");

  // 换成另一个会话（sessionManager 不同）→ 独立的 reservation，该排就排
  const third = fakePi();
  const wakeC = createParentWake(third.pi, () => now);
  wakeC.bindSession(fakeCtx({ idle: true, sessionManager: { getSessionId: () => "s-other" } }));
  wakeC.sendMessage({ content: "c" }, { triggerTurn: true });
  assert.equal(third.calls.sendUserMessage.length, 1);

  // 同一个 sessionManager 但 sessionId 变了（会话被替换）→ reservation 重建，不串台
  manager.current = "s-reload-v2";
  const fourth = fakePi();
  const wakeD = createParentWake(fourth.pi, () => now);
  wakeD.bindSession({ isIdle: () => true, sessionManager: manager });
  wakeD.sendMessage({ content: "d" }, { triggerTurn: true });
  assert.equal(fourth.calls.sendUserMessage.length, 1, "sessionId 变了就不能延用旧 pending");

  // session_shutdown：reload **不**清 pending（那条唤醒仍然欠着一轮），quit 清
  wakeD.sessionShutdown("reload");
  assert.notEqual(wakeD.peekReservation().sentAt, undefined, "reload 不能把欠着的唤醒抹掉");
  now += WAKE_PENDING_MS + 1;
  const fifth = fakePi();
  const wakeE = createParentWake(fifth.pi, () => now);
  wakeE.bindSession(fakeCtx({ idle: true, sessionManager: manager }));
  wakeE.sendMessage({ content: "e" }, { triggerTurn: true });
  assert.equal(fifth.calls.sendUserMessage.length, 1, "超窗之后新实例该排就排（pending 不会永远卡住投递）");
  wakeE.sessionShutdown("quit");
  assert.equal(wakeE.peekReservation().sentAt, undefined, "quit 必须清 pending");
});

test("#234 机制3：唤醒策略 —— quiet 的成功完成不唤醒，失败/中止仍然唤醒", async () => {
  const sent = [];
  const { runtime } = await makeRuntime({ job: async () => ({ ...P_OK }), sent });
  runtime.start({ task: "quiet", cwd: repoRoot, async: true, quiet: true });
  await waitUntil(() => sent.length === 1);
  assert.equal(sent[0].triggersTurn, false, "quiet + completed 不打扰父会话（只落 status.json）");
  assert.equal(sent[0].outcome, "completed");

  const noisy = [];
  const rt2 = await makeRuntime({ job: async () => ({ ...P_OK, ok: false, termination: { reason: "failed", errorCode: "unknown" } }), sent: noisy });
  rt2.runtime.start({ task: "quiet-fail", cwd: repoRoot, async: true, quiet: true });
  await waitUntil(() => noisy.length === 1);
  assert.equal(noisy[0].triggersTurn, true, "quiet 也不能吞掉失败（那是可动作的结果）");
  assert.equal(noisy[0].outcome, "failed");
});

// ---------------------------------------------------------------------------
// 机制 6：session_shutdown 幂等清理 + 落盘面的 artifacts 口径
// ---------------------------------------------------------------------------

test("#658/#875：shutdown 按会话归属收口 —— A 的 session_shutdown 不动 B 的任何定时器；看门狗归 run，quit 也不摘", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-658-shutdown-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("658-A", { deliver: () => true });
  sessionHandles.set("658-B", { deliver: () => true });
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-658-shutdown-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    // 永不 settle：看门狗是这两个 job 唯一的终局来源（被摘掉就永远停在 running）。
    runJob: gatedJob().job,
    notify: () => "sent",
  });
  const params = { task: "t", cwd: sessionDir, sessionDir, async: true, timeoutMs: core.MIN_TIMEOUT_MS };
  const a = runtime.start(params, { sessionId: "658-A" });
  const b = runtime.start(params, { sessionId: "658-B" });
  const jobA = runtime.registry.get(a.handle.runId);
  const jobB = runtime.registry.get(b.handle.runId);
  assert.notEqual(jobA.watchdog, undefined, "派工后定时器必须在");
  assert.notEqual(jobB.watchdog, undefined);

  // 会话 A 走了：只碰 A 的。修前这里碰的是 `registry.list()`（全进程），B 会被一起摘掉。
  // issue #875 S2：这里返回 **false** —— 这两条 job 都挂在 `gatedJob()` 上（永不 settle）⇒ 手里没有
  // 投递重试，而看门狗**归 run**（会话事件一律不摘）⇒ 本次无可清的。
  assert.equal(runtime.shutdown("658-A"), false, "这两条 job 都没有投递重试 ⇒ 没有可清的（看门狗归 run）");
  assert.notEqual(jobA.watchdog, undefined, "看门狗归 run：会话 quit 也不摘（摘了就没有任何路径再写终局）");
  assert.notEqual(jobB.watchdog, undefined,
    "B 的看门狗不能被 A 的 session_shutdown 摘掉（#658 修前这条必红：任一会话的 /new·/resume·/reload 都摘全进程）");
  // 幂等：重复调用不重复清、不抛（#875 S2 之后理由更强：本来就没东西可清）
  assert.equal(runtime.shutdown("658-A"), false, "第二次仍是 false：本来就没东西可清（看门狗不归会话事件管）");
  assert.equal(runtime.shutdown("658-A"), false);

  // 端到端事实：**两根**看门狗都还活着（A 的也没被摘）⇒ 到点各自把终局写成 aborted 并落进 status.json
  assert.equal(clock.tick(), true, "A 的看门狗也还在（#875 S2：quit 不摘）");
  assert.equal(jobA.status, "aborted", "A 自己的 run 到点也写了终局 —— 归 run，不归会话");
  assert.equal(clock.tick(), true, "B 的看门狗同样到点");
  assert.equal(jobB.status, "aborted", "B 的超时终局还得发生（摘掉看门狗就不会有这一下）");
  assert.equal(jobB.timedOut, true);
  assert.equal(clock.tick(), false, "只有两根 ⇒ 没有第三根定时器（会话事件一根也没摸掉）");
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: b.handle.runId }), "utf8"));
  assert.equal(disk.status, "aborted");
  assert.equal(disk.timeout, true, "盘上要读得到「是超时终局」，不能永远停在 running");

  // 没有归属的 job（`delivery:"no-owner"` 那一族）不归任何会话 ⇒ 谁都清不掉
  const anonymous = runtime.start(params, {});
  const jobAnon = runtime.registry.get(anonymous.handle.runId);
  assert.notEqual(jobAnon.watchdog, undefined);
  assert.equal(runtime.shutdown(), false, "没有归属就不清（摘别人的定时器不是清理）");
  assert.equal(runtime.shutdown(""), false);
  assert.notEqual(jobAnon.watchdog, undefined, "匿名 job 的定时器只能由它自己的 settle / 看门狗 / cancel 收口");
});

// ---------------------------------------------------------------------------
// #659 第 1 格：投失败后的有界重试（5s / 10s / 30s 三档，每次重算 isIdle()）
//
// 为什么必须有：`claim.settle(false)` 只把去重条目删掉（#656 已修好那半边），而 `notifySettled` 的三个
// 调用点全在 settle 路径上 —— **没有任何第二个调用者会再来一次**，释放的去重位白白空着。
// 这里用假时钟（`fakeClock`）推真代码路径，不真等 45 秒。
// ---------------------------------------------------------------------------

test("#659 第1格：重试档位是显式契约（5s / 10s / 30s 三档，重试上限 3 次）", () => {
  assert.deepEqual([...NOTIFY_RETRY_DELAYS_MS], [5_000, 10_000, 30_000],
    "档数与上限是显式契约（README 同一份值），不是隐式默认");
});

test("#659 第1格：投失败 ⇒ 到点重投，三档走完（5s / 10s）就成功；每次重投都重算 isIdle()", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-659-retry-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("659-retry", { deliver: () => true });
  /** @type {{at:number, idle:boolean}[]} */
  const attempts = [];
  let idle = false;
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-659-retry-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    runJob: async () => ({ ...P_OK }),
    // 投递口每次被调时**重新问一次**父会话忙不忙（生产里就是 `wake.sendMessage` 的 `ctx.isIdle()`）
    notify: () => {
      attempts.push({ at: clock.now(), idle });
      if (attempts.length <= 2) return { delivery: "failed", error: "父会话忙（isIdle=false）" };
      return "sent";
    },
  });

  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true }, { sessionId: "659-retry" });
  await waitUntil(() => runtime.registry.get(handle.runId).status === "completed");
  const job = runtime.registry.get(handle.runId);
  assert.equal(jobView(job).delivery, "failed", "首次投失败就是 failed（不谎报 sent）");
  assert.equal(job.notifyRetries, 1, "失败后立即排第一档");
  assert.deepEqual(clock.pendingDelays(), [NOTIFY_RETRY_DELAYS_MS[0]], "第一档是 5s");

  // 父会话现在空闲了：重投要能拿到这个新事实（每档重算 isIdle）
  idle = true;
  const firstAt = attempts[0].at;
  assert.equal(clock.tick(), true, "第一档到点必须真的重投");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].idle, true, "重投时读的是当下的 isIdle()，不是首次投递时那个值");
  assert.equal(jobView(job).delivery, "failed");
  assert.deepEqual(clock.pendingDelays(), [NOTIFY_RETRY_DELAYS_MS[1]], "第二档是 10s");

  assert.equal(clock.tick(), true);
  assert.equal(attempts.length, 3);
  assert.equal(jobView(job).delivery, "sent", "第三档投成 ⇒ 盘上变 sent");
  assert.deepEqual(clock.pendingDelays(), [], "投成之后剩下的档要撤掉（不再排）");
  // 三档的时间线逐字钉住：0 / +5s / +15s
  assert.deepEqual(attempts.map((attempt) => attempt.at - firstAt), [0, 5_000, 15_000]);

  // 盘上的事实也是 sent（重投成功必须跟着落盘，否则「重投成功但盘上还写 failed」）
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: handle.runId }), "utf8"));
  assert.equal(disk.delivery, "sent");
  assert.equal(disk.notifyError, null);
  assert.equal(disk.notifyRetries, 2, "已发生的重试次数是历史事实");
});

test("#659 第1格：一直投不出去 ⇒ 三档后停（有界，不无限重试）", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-659-retry-exhaust-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("659-exhaust", { deliver: () => true });
  let attempts = 0;
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-659-exhaust-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    runJob: async () => ({ ...P_OK }),
    notify: () => { attempts += 1; return { delivery: "failed", error: "宿主一直在拒" }; },
  });
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true }, { sessionId: "659-exhaust" });
  await waitUntil(() => runtime.registry.get(handle.runId).status === "completed");

  // 首次 + 三档 = 4 次尝试，之后彻底停手
  for (let index = 0; index < NOTIFY_RETRY_DELAYS_MS.length; index += 1) {
    assert.equal(clock.tick(), true, `第 ${index + 1} 档重试必须排上`);
  }
  assert.equal(attempts, NOTIFY_RETRY_DELAYS_MS.length + 1, "首次 + 三档 = 4 次，不多不少");
  assert.deepEqual(clock.pendingDelays(), [], "用尽三档后不再挂定时器");
  assert.equal(clock.tick(), false, "没有第四档（有界）");
  const job = runtime.registry.get(handle.runId);
  assert.equal(job.notifyRetries, NOTIFY_RETRY_DELAYS_MS.length);
  assert.equal(jobView(job).delivery, "failed", "用尽重试仍然是 failed —— 不粉饰成 sent");
  assert.match(jobView(job).notifyError ?? "", /宿主一直在拒/u, "盘上留得住根因");
});

test("#659 第1格 / #658：重试定时器与看门狗是**同一份 job 生命周期** —— settle 清、shutdown 按归属清", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-659-retry-lifecycle-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("659-life", { deliver: () => true });
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-659-life-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    runJob: async () => ({ ...P_OK }),
    notify: () => ({ delivery: "failed", error: "宿主拒" }),
  });
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true }, { sessionId: "659-life" });
  await waitUntil(() => runtime.registry.get(handle.runId).status === "completed");
  const job = runtime.registry.get(handle.runId);
  assert.notEqual(job.notifyRetry, undefined);
  assert.equal(job.watchdog, undefined, "settle 已经把看门狗清了（同一个 `clearJobTimers`）");

  // session_shutdown 必须把**新加的**这根投递重试定时器也清掉（#875 S2：它归投递，quit 归它管；
  // 看门狗归 run，本条 job 早已由 settle 清掉了）
  assert.equal(runtime.shutdown("659-life"), true);
  assert.equal(job.notifyRetry, undefined, "session_shutdown 要清投递重试定时器");
  assert.deepEqual(clock.pendingDelays(), [], "清完之后一根定时器都不剩");
});

test("#234 R6：status.json 的 artifacts 沿用 core 的 resolveArtifacts 口径（文件真在盘上才给路径）", async () => {
  const dir = await tempDir("erix-run-async-artifacts-");
  const runId = "erix-run-artifact-run";
  const paths = core.artifactPaths({ sessionDir: dir, runId });
  const { runtime } = await makeRuntime({ job: gatedJob(), sent: [] });
  // 直接给一个已知的 runId（走 jobView，不依赖真引擎命名）
  const job = {
    runId, status: "aborted", cwd: dir, maxRounds: 8, timeoutMs: 1_000, sessionDir: dir,
    createdAt: 1, startedAt: 2, finishedAt: 3, progress: [], persistence: paths, timedOut: true,
  };
  assert.deepEqual(jobView(job).artifacts, { transcriptPath: null, judgeLogPath: null }, "文件不在就是 null，不猜路径");
  mkdirSync(path.dirname(paths.judgeLogPath), { recursive: true });
  writeFileSync(paths.transcriptPath, "{}\n", "utf8");
  writeFileSync(paths.judgeLogPath, "{}\n", "utf8");
  assert.deepEqual(jobView(job).artifacts, { transcriptPath: paths.transcriptPath, judgeLogPath: paths.judgeLogPath });

  const written = writeStatusFile({ sessionDir: dir, runId, view: jobView(job) });
  assert.equal(written.path, statusFilePath({ sessionDir: dir, runId }));
  const disk = JSON.parse(readFileSync(written.path, "utf8"));
  assert.deepEqual(disk.artifacts, { transcriptPath: paths.transcriptPath, judgeLogPath: paths.judgeLogPath });
  assert.equal(disk.status, "aborted");
  assert.equal(disk.termination, null, "内层还没给出终局时不替引擎发明 termination.reason");
  assert.equal(disk.timeout, true, "看门狗致因要如实标在盘上");
  // #670 第 3 格：`assert.ok(runtime.registry.size >= 0)` 对 `Map.size` 恒真（等于没断言）。
  // 这条用例的意图是「**全程没派工**，只是拿 jobView / writeStatusFile 看一个手搓 job」⇒
  // 注册表必须还是空的：多登记一条就意味着有人在这个只读路径上偷偷开了一个 job。
  assert.equal(runtime.registry.size, 0,
    `这条用例没派工 ⇒ job 注册表必须还是空的（实测 ${runtime.registry.size}，说明有代码在只读路径上登记了 job）`);
  assert.equal(runtime.registry.get(runId), undefined, "手搓的那个 job 也不许被登记进注册表");
});

// ---------------------------------------------------------------------------
// #237 R4：`status.json` 的 tmp + rename 原子写（折带的 #234 遗留）
//
// 为什么单独一节：主 agent 实测把 `writeStatusFile` 的「写 `.tmp-` 再 rename」退化成
// 「直接 `writeFileSync(最终路径)`」，**全量测试零红** —— 原子写当时没有任何覆盖。
// 下面三条把「先写临时文件、再 rename」这条**顺序**钉住，并补上「写中途失败」的三条后果
// （旧内容不被破坏 / 不留 `.tmp-` 残留 / 错误进 `statusWriteError` 而不抛）。
// 注入缝照 `erix-run-core.js` 的 `deps.createStore` 风格：`writeStatusFile(input, deps)`，
// deps 可换 `mkdirSync` / `writeFileSync` / `renameSync` / `unlinkSync`；`createAsyncRuntime({deps})`
// 把它透传给内部每一次 `persistStatus`。
// ---------------------------------------------------------------------------

test("#237 R4：writeStatusFile 必须先写 .tmp- 再 rename（退化成直接写同名文件必须变红）", async () => {
  const sessionDir = await tempDir("erix-run-atomic-");
  const runId = "erix-run-atomic-1";
  const file = statusFilePath({ sessionDir, runId });
  const calls = [];
  const written = writeStatusFile(
    { sessionDir, runId, view: { runId, status: "running" }, now: () => 1_700_000_000_000 },
    {
      writeFileSync: (p, data, enc) => { calls.push(["write", p]); writeFileSync(p, data, enc); },
      renameSync: (from, to) => { calls.push(["rename", from, to]); renameSync(from, to); },
    },
  );

  assert.equal(written.error, undefined);
  assert.equal(written.path, file);
  assert.deepEqual(
    calls.map((entry) => entry[0]),
    ["write", "rename"],
    "顺序必须是「写临时文件 → rename」；少一步 rename（直接写同名）就不是原子写",
  );
  const tmp = calls[0][1];
  assert.notEqual(tmp, file, "写入的目标不能就是最终文件本身");
  assert.match(path.basename(tmp), /^status\.json\.tmp-/, `临时文件名要认得出来，实测 ${tmp}`);
  assert.deepEqual(calls[1].slice(1), [tmp, file], "rename 必须把那个临时文件搬到最终路径");
  assert.equal(
    readFileSync(file, "utf8"),
    `${JSON.stringify({ runId, status: "running" }, null, 2)}\n`,
    "rename 之后盘上内容就是那个视图",
  );
  assert.deepEqual(
    readdirSync(path.dirname(file)).filter((name) => name.includes(".tmp-")),
    [],
    "成功路径也不能留 .tmp- 残留",
  );
});

test("#237 R4：rename 失败时旧 status.json 不被破坏、不留 .tmp- 残留、错误被回报而不是抛出", async () => {
  const sessionDir = await tempDir("erix-run-atomic-rename-fail-");
  const runId = "erix-run-atomic-rename-fail";
  const first = writeStatusFile({ sessionDir, runId, view: { runId, status: "running", marker: "old" } });
  assert.equal(first.error, undefined);
  const before = readFileSync(first.path, "utf8");
  assert.match(before, /"old"/u);

  const second = writeStatusFile(
    { sessionDir, runId, view: { runId, status: "completed", marker: "new" } },
    { renameSync: () => { throw new Error("EXDEV: cross-device link not permitted"); } },
  );

  assert.equal(typeof second.error, "string", "写失败要回报错误，不能抛出去打断调用方");
  assert.match(second.error, /EXDEV/u);
  assert.equal(second.path, first.path);
  assert.equal(
    readFileSync(first.path, "utf8"),
    before,
    "写中途失败绝不能破坏旧文件（读者要么看到旧的完整内容，要么看到新的完整内容）",
  );
  assert.match(readFileSync(first.path, "utf8"), /"old"/u);
  assert.doesNotMatch(readFileSync(first.path, "utf8"), /"new"/u);
  assert.deepEqual(
    readdirSync(path.dirname(first.path)),
    ["status.json"],
    `中途失败必须把半截 .tmp- 清掉，实测目录：${readdirSync(path.dirname(first.path)).join(", ")}`,
  );
});

test("#237 R4：写临时文件中途抛错（半截文件已在盘上）同样要清干净并回报错误", async () => {
  const sessionDir = await tempDir("erix-run-atomic-write-fail-");
  const runId = "erix-run-atomic-write-fail";
  const first = writeStatusFile({ sessionDir, runId, view: { runId, status: "running", marker: "old" } });
  const before = readFileSync(first.path, "utf8");

  const second = writeStatusFile(
    { sessionDir, runId, view: { runId, status: "failed", marker: "new" } },
    {
      // 真写一半再抛：模拟磁盘写了一半就 ENOSPC
      writeFileSync: (p, data) => { writeFileSync(p, String(data).slice(0, 12), "utf8"); throw new Error("ENOSPC: no space left on device"); },
    },
  );

  assert.match(second.error ?? "", /ENOSPC/u);
  assert.equal(readFileSync(first.path, "utf8"), before, "旧文件原样");
  assert.deepEqual(
    readdirSync(path.dirname(first.path)),
    ["status.json"],
    `半截临时文件不能留在盘上，实测：${readdirSync(path.dirname(first.path)).join(", ")}`,
  );
});

test("#237 R4：status.json 写失败不打断派工，错误经 job.statusWriteError 进查询视图（不抛）", async () => {
  const sessionDir = await tempDir("erix-run-atomic-runtime-");
  const job = gatedJob();
  const { runtime, registry } = await makeRuntime({
    job: job.job,
    extra: { deps: { writeFileSync: () => { throw new Error("EROFS: read-only file system"); } } },
  });

  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  assert.equal(handle.statusPath, statusFilePath({ sessionDir, runId: handle.runId }), "写失败不改变落点");
  const running = runtime.act({ action: "status", runId: handle.runId });
  assert.equal(running.view.status, "running", "派工照常进行（写盘失败不是内层 run 的失败）");
  assert.match(running.view.statusWriteError ?? "", /EROFS/u, "写失败要成为可机读事实，别让查询侧以为落盘成功");

  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: "completed despite write failure" });
  assert.match(registry.get(handle.runId).statusWriteError, /EROFS/u);
  assert.equal(existsSync(handle.statusPath), false, "写不进去就是没有这个文件（不假装落盘成功）");
});

// ---------------------------------------------------------------------------
// issue #261：终稿正文进查询视图（jobView）→ `action:"result"` 文本 + `status.json`。
// 修之前视图里没有 `finalText`：format.js 里那一支 `typeof view?.finalText === "string"` 永不
// 成立（死分支），派工跑完几十轮后宿主既拿不到正文、也读不到盘上的正文。
// 全部离线：假 runJob 产出可控 finalText，cwd/home/sessionDir 一律临时目录。
// ---------------------------------------------------------------------------

const FINAL_TEXT = "任务已完成：R1 落地了\n验证：node --test 全绿\nfindings={\"nonce\":\"x-261\"}";

/** 派一条会成功结束的异步 run，等它终局（内层 run 是可控假 run）。 */
async function settledRun({ payload = {}, prefix = "erix-run-finaltext", outcome = "completed" } = {}) {
  const sessionDir = await tempDir(`${prefix}-`);
  const sent = [];
  const job = gatedJob({ payload });
  const { runtime, registry } = await makeRuntime({ job: job.job, sent });
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });
  job.release();
  await waitUntil(() => registry.get(handle.runId).status === outcome, { label: `${prefix} ${outcome}` });
  return { runtime, registry, sent, sessionDir, runId: handle.runId };
}

function textOf(result) {
  return result.content[0].text;
}

test("#261 R4①：异步 run 跑完后 action:\"result\" 的返回文本含终稿正文（此前是死分支）", async () => {
  const { runtime, runId } = await settledRun({ payload: { finalText: FINAL_TEXT } });

  const outcome = runtime.act({ action: "result", runId });
  assert.equal(outcome.kind, "result");
  assert.equal(outcome.view.finalText, FINAL_TEXT, "视图必须原样透传终稿（不截断、不缺字段）");

  const text = textOf(formatAsyncResult(outcome));
  assert.ok(text.includes("R1 落地了"), `result 文本必须带交付物正文，实测：${text}`);
  assert.ok(text.includes(FINAL_TEXT), "正文整段在场（短文本不该被切）");
  assert.doesNotMatch(text, /终稿为空/u, "有正文时不该冒「终稿为空」");
});

test("#261 R4②：status.json（复用同一 jobView，不另写拼装）里含同一份终稿", async () => {
  const { runId, sessionDir } = await settledRun({ payload: { finalText: FINAL_TEXT } });

  const file = statusFilePath({ sessionDir, runId });
  assert.ok(existsSync(file), `status.json 应落在 ${file}`);
  const raw = readFileSync(file, "utf8");
  assert.ok(raw.includes("R1 落地了"), "盘上的状态文件同样要带终稿（派工没传 sessionDir 之外的场景）");
  assert.equal(JSON.parse(raw).finalText, FINAL_TEXT, "status.json 的 finalText 与视图同一份值");

  // 盘上兜底查询（内存注册表之外的那条 lookup 分支）也是同一形状
  const fromDisk = JSON.parse(raw);
  assert.equal(typeof fromDisk.finalText, "string");
});

test("#261 R4③：还没终局时 jobView.finalText === \"\"（字段恒在场，不是缺字段）", async () => {
  const sessionDir = await tempDir("erix-run-finaltext-running-");
  const job = gatedJob();
  const { runtime, registry } = await makeRuntime({ job: job.job, sent: [] });
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });

  const running = jobView(registry.get(handle.runId));
  assert.ok("finalText" in running, "字段必须恒在场（查询侧不必分两种形状解析）");
  assert.equal(running.finalText, "", "未终局给空串而不是 undefined");
  assert.equal(runtime.act({ action: "status", runId: handle.runId }).view.finalText, "");

  // 载荷没带 finalText 的终局（抛错归一化那类）同样给 ""
  assert.equal(jobView({ runId: "r-261", status: "failed", payload: { ok: false } }).finalText, "");
  assert.equal(jobView({ runId: "r-261", status: "failed", payload: { ok: false, finalText: null } }).finalText, "");

  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: "released" });
});

test("#261 R4④：带终稿之后 details 与视图仍可 JSON.stringify（守 #237 R1：纯数据）", async () => {
  const { runtime, registry, runId } = await settledRun({ payload: { finalText: FINAL_TEXT } });

  const details = formatAsyncResult(runtime.act({ action: "result", runId })).details;
  const roundTripped = JSON.parse(JSON.stringify(details));
  assert.equal(roundTripped.kind, "result");
  assert.equal(roundTripped.view.finalText, FINAL_TEXT, "JSON 往返之后终稿原样");
  assert.equal(roundTripped.detailsDropped, undefined, "不能因为多了字符串就触发守卫退化");

  const viewJson = JSON.stringify(jobView(registry.get(runId)));
  assert.ok(viewJson.includes("R1 落地了"), "视图本身也是纯数据，直接序列化得动");
});

test("#261 R1/R3：视图层不截断，显示层保持 4000 字截断口径", async () => {
  const long = "长".repeat(4_500);
  const { runtime, registry, runId } = await settledRun({ payload: { finalText: long } });

  const view = jobView(registry.get(runId));
  assert.equal(view.finalText.length, 4_500, "jobView 原样透传，不在视图层切（单一真值）");

  const text = textOf(formatAsyncResult(runtime.act({ action: "result", runId })));
  assert.ok(text.includes("长".repeat(4_000)), "显示层仍给出前 4000 字");
  assert.ok(!text.includes("长".repeat(4_001)), "显示层 4000 字口径不许变宽");
});

test("#261 R3：终稿为空时 result 文本明说「终稿为空」，别让宿主以为被截断", async () => {
  const { runtime, runId } = await settledRun({ payload: { finalText: "" } });
  const text = textOf(formatAsyncResult(runtime.act({ action: "result", runId })));
  assert.match(text, /终稿为空/u, `空终稿要写明，实测：${text}`);
  assert.match(text, /不是被 4000 字截断/u);

  // 载荷干脆没有 finalText 键（老形状）也必须走到这条明说分支
  const noKey = await settledRun({ payload: { finalText: undefined }, prefix: "erix-run-finaltext-nokey" });
  assert.match(textOf(formatAsyncResult(noKey.runtime.act({ action: "result", runId: noKey.runId }))), /终稿为空/u);
});

// ---------------------------------------------------------------------------
// issue #276：**异步投影视图必须覆盖同步结果的每个字段**。
//
// 缺陷原文：`runJob` 的返回（= 同步面的终局载荷，`erix-run-core.js` 的
// `buildSuccessPayload`/`buildErrorPayload` 产出）里有 `diagnostics`，工具描述也向模型承诺了
// （`erix-run.ts`：返回形状含 `diagnostics`、「ok:false 先读 termination.errorCode / diagnostics」），
// 但 `jobView` 是**手抄**投影，`diagnostics` 没抄进去 → `action:"result"` / `action:"status"` /
// `status.json` 三处全都没有它（`status.json` 是 `/reload`、pi 重启后唯一残留）。
// 同型缺陷已第二例（A3/`d14f0f7`：`status.json` 缺 `runId`/`sessionDir`），两次都没有断言看守。
//
// 复现用的是**真同步终局**（离线 `core.runErixRun` + 假 lib/假 provider，不打 LLM），
// 不是手搓夹具：否则「同步面有、异步面没有」这句话就只是夹具之间对账。
// ---------------------------------------------------------------------------

/** `runErixRun` 的离线装配（照 test/examples/erix-run-core.test.js 的 fakeDeps 口径）。 */
function offlineFakeLib() {
  return {
    source: "fake://lib",
    libEntry: "/fake/src/index.js",
    binToolsEntry: "/fake/bin/tools.js",
    index: {
      runToolLoop,
      createMemoryTranscriptStore,
      createFileTranscriptStore,
      createJsonFileModelConfigProvider,
      createOpenAIProvider: (config) => ({ ...config, chat: async () => ({ content: [], stopReason: "end_turn" }) }),
    },
    binTools: {
      buildCliToolsSystemPrompt: () => "TOOLS",
      createCliTools: () => ({ tools: [], executeTool: async () => "unused", truncateResult: (t) => t }),
      truncateResult: (text) => text,
    },
  };
}

/** 真跑一次 `core.runErixRun`（假 provider，离线）拿**真同步终局载荷**——异步面的真值源就是它。 */
async function offlineSyncPayload({ sessionDir } = {}) {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "任务已完成：修好了 a.js" }], stopReason: "end_turn", usage: { input_tokens: 5, output_tokens: 3 } },
  ]);
  return core.runErixRun(
    { task: "修 bug", cwd: repoRoot, maxRounds: 4, strategy: "fold-llm", ...(sessionDir === undefined ? {} : { sessionDir }) },
    {
      env: {},
      home: await tempDir("erix-run-276-home-"),
      now: () => 1_700_000_000_000,
      loadLib: async () => offlineFakeLib(),
      loadSlot: async () => ({ slot: { endpoint: "https://relay.example/v1", model: "slot-model", apiKey: "k", contextWindowTokens: 200_000, maxOutputTokens: 4_096 }, configPath: "/tmp/fake-erix-config.json" }),
      createProvider: () => provider,
      createAssembly: () => ({ tools: [], executeTool: async () => "tool-ok" }),
      createStore: () => createMemoryTranscriptStore(),
      runLoop: (options) => runToolLoop(options),
    },
  );
}

/** 视图缺了同步结果里的哪些键（undefined 值的键也算「在场」——它与同步面同形）。 */
function missingSyncFields(syncPayload, view) {
  return Object.keys(syncPayload).filter((field) => view === undefined || !(field in view));
}

/**
 * 盘上比较的口径：`JSON.stringify` 会把值为 `undefined` 的键**整个丢掉**（同步面自己也不例外，
 * 比如 `verification: undefined`），所以盘上那一处只能拿「JSON 里看得见的键」对账。
 */
function jsonKeys(value) {
  return Object.keys(JSON.parse(JSON.stringify(value)));
}

test("#276 复现：同一个 run 的同步终局有 diagnostics，异步视图此前整键丢失", async () => {
  const syncPayload = await offlineSyncPayload({ sessionDir: await tempDir("erix-run-276-syncdir-") });

  // 真值源自己先自证：同步面确实有 diagnostics / termination（工具描述承诺的就是它）
  assert.ok("diagnostics" in syncPayload, "同步面（runJob 的返回）必须有 diagnostics");
  assert.equal(typeof syncPayload.diagnostics.model, "string", "diagnostics 得有实际内容，不是空壳");

  const { runtime, runId, sessionDir } = await settledRun({ payload: syncPayload, prefix: "erix-run-276-repro" });

  const resultView = runtime.act({ action: "result", runId }).view;
  assert.deepEqual(missingSyncFields(syncPayload, resultView), [], "action:\"result\" 的视图不许缺同步结果里的任何键");
  assert.deepEqual(resultView.diagnostics, syncPayload.diagnostics, "diagnostics 必须整块同形");
  assert.deepEqual(resultView.termination, syncPayload.termination, "termination 必须整块同形（含 errorCode）");

  const statusView = runtime.act({ action: "status", runId }).view;
  assert.deepEqual(statusView.diagnostics, syncPayload.diagnostics, "action:\"status\" 与 result 是同一个 jobView，也必须带");

  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));
  assert.deepEqual(missingSyncFields(Object.fromEntries(jsonKeys(syncPayload).map((k) => [k, syncPayload[k]])), disk), [],
    "status.json 落盘后回读也不许缺键（只比 JSON 看得见的键：值为 undefined 的键同步面自己也不落盘）");
  assert.deepEqual(disk.diagnostics, syncPayload.diagnostics, "status.json 是 /reload 后唯一残留，必须带 diagnostics");
});

test("#276 复现（抛错终局）：error 载荷的 diagnostics 同样不许丢", async () => {
  const syncPayload = await offlineSyncPayload();
  const failed = { ...syncPayload, ok: false, termination: { reason: "failed", detail: "boom", errorCode: "provider_error" } };

  const { runtime, runId } = await settledRun({ payload: failed, prefix: "erix-run-276-failed", outcome: "failed" });
  const view = runtime.act({ action: "result", runId }).view;

  assert.deepEqual(view.diagnostics, failed.diagnostics);
  assert.equal(view.diagnostics.model, "slot-model");
  assert.equal(view.termination.errorCode, "provider_error", "「ok:false 先读 termination.errorCode」这条指导依赖的字段");
  assert.deepEqual(missingSyncFields(failed, view), [], "抛错终局也不许缺键");

  const text = textOf(formatAsyncResult(runtime.act({ action: "result", runId })));
  assert.match(text, /modelMetadataMissing|diagnostics/u, "result 文本面也要把 diagnostics 的自查结论播报出来（模型读的是文本）");
});

test("#276 复现：#266 的 notesLifecycle 是 diagnostics 的子键，因此也一并丢了", async () => {
  const syncPayload = await offlineSyncPayload({ sessionDir: await tempDir("erix-run-276-notesdir-") });
  const withNotes = { ...syncPayload, diagnostics: { ...syncPayload.diagnostics, notesLifecycle: { attempted: true, completed: 1, errors: [] } } };

  const { runtime, runId, sessionDir } = await settledRun({ payload: withNotes, prefix: "erix-run-276-notes" });
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));

  assert.deepEqual(disk.diagnostics?.notesLifecycle, { attempted: true, completed: 1, errors: [] },
    "主 agent 实测盘上没有 notesLifecycle：它挂在 diagnostics 下面，父键丢了它就一起丢");
});

// ---------------------------------------------------------------------------
// #276 R2：**结构看守**——「异步视图覆盖同步结果的每个字段」是一条可断言的性质，
// 不是「这次记得把 diagnostics 加上」的一次性补丁。
//
// 三层（缺任何一个，同类静默都会回来；A3/`d14f0f7` 缺 `runId`/`sessionDir` 与本单
// 缺 `diagnostics` 是同一条病因：`jobView` 是手抄投影，而 `runJob` 的返回才是真值源）：
//   1. **派生**：`SYNC_RESULT_FIELDS` 在装载期从 core 的两个载荷构造器探出来（不是手抄清单），
//      所以上游加字段 → 这张表当场变长；
//   2. **口径表覆盖派生表**：`UNPROJECTED_SYNC_FIELDS` 恒为空——非空就是「有字段没定投影口径」；
//   3. **覆盖断言 + 穿透**：同步结果里出现的每个键，在 `action:"result"` / `action:"status"` /
//      `status.json` 三处都必须出现（含一个**本层根本不认识的假字段**）——把视图改回手抄
//      白名单，第 3 条必红（反向证②）。
// ---------------------------------------------------------------------------

/** 测试侧**独立**探一次同步字段表（不回读 jobs 的常量，否则就是自证）。 */
function truthSourceFields() {
  const probeInput = {
    timeout: false,
    aborted: false,
    observerErrors: [],
    metadataEvents: [],
    ledgerErrors: [],
    persistenceErrors: [],
    context: {},
  };
  const fields = new Set([
    ...Object.keys(core.buildSuccessPayload({}, probeInput)),
    ...Object.keys(core.buildErrorPayload(new Error("truth probe"), probeInput)),
  ]);
  return [...fields].sort();
}

test("#276 R2①：字段表是从真值源**派生**的，不是手抄清单（上游加字段当场进表）", () => {
  const truth = truthSourceFields();
  assert.deepEqual([...jobsApi.SYNC_RESULT_FIELDS].sort(), truth,
    "jobs 的字段表必须逐字等于 core 两个载荷构造器的键集——不相等就是手抄没跟上");
  // 现场示范「加一个同步字段不需要改异步层」：探针多吐一个键，表就得多一个（反向证②的前提）。
  assert.ok(truth.includes("diagnostics"), "探到的字段集自身得含 diagnostics（否则本节的断言 ① 是空转）");
});

test("#276 R2②：UNPROJECTED_SYNC_FIELDS 恒为空（有字段没定投影口径就红）", () => {
  assert.deepEqual([...jobsApi.UNPROJECTED_SYNC_FIELDS], [],
    `这些同步字段没在 TERMINAL_FIELD_SHAPES 里登记口径：${jobsApi.UNPROJECTED_SYNC_FIELDS.join(",")}`);
});

test("#276 R2③：同步结果里出现的每个键，三处异步面都得有（含一个本层不认识的假字段）", async () => {
  // `brandNewFieldFromUpstream` 模拟「上游新加了一个同步字段而异步层没改一行」：
  // 派生式视图要自动带上它；手抄白名单在这里必红（反向证②）。
  const payloadWithNewField = {
    ...P_OK,
    diagnostics: { observerErrors: { count: 0, samples: [] }, model: "slot-model", compaction: { events: 0 } },
    brandNewFieldFromUpstream: { addedBy: "core", value: 42 },
  };
  const { runtime, runId, sessionDir } = await settledRun({ payload: payloadWithNewField, prefix: "erix-run-276-coverage" });

  const places = {
    "action:result": runtime.act({ action: "result", runId }).view,
    "action:status": runtime.act({ action: "status", runId }).view,
    "status.json": JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8")),
  };
  for (const [label, view] of Object.entries(places)) {
    assert.deepEqual(missingSyncFields(payloadWithNewField, view), [], `${label} 缺同步结果的键`);
    assert.deepEqual(view.brandNewFieldFromUpstream, { addedBy: "core", value: 42 },
      `${label}：本层不认识的字段也不许静默丢（派生式视图的地板）`);
    assert.deepEqual(view.diagnostics, payloadWithNewField.diagnostics, `${label}：diagnostics 整块同形`);
  }
  // 三处之间也必须同形（共用一个 jobView，不存在第二份拼装）。比之前两边都过一次 JSON，
  // 否则「内存里有 `error: undefined` / 盘上没这个键」会假报不同形（JSON.stringify 本来就不落 undefined）。
  const throughJson = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(places["status.json"], throughJson(places["action:status"]), "status.json 与 status 视图同形");
  assert.deepEqual(throughJson(places["action:result"]), throughJson(places["action:status"]),
    "result 与 status 是同一个 jobView：JSON 口径下逐字同形");
  for (const field of ["termination", "diagnostics", "artifacts", "usage"]) {
    assert.deepEqual(places["action:result"][field], places["status.json"][field], `三处同形：${field}`);
  }
});

test("#276 R2④：还没终局时同步字段也恒在场（零值形状，查询侧不必分两种形状）", async () => {
  const sessionDir = await tempDir("erix-run-276-preterminal-");
  const job = gatedJob();
  const { runtime, registry } = await makeRuntime({ job: job.job, sent: [] });
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });

  const running = jobView(registry.get(handle.runId));
  assert.deepEqual(missingSyncFields(Object.fromEntries(SYNC_FIELDS.map((field) => [field, null])), running), [],
    "未终局的视图也得带全同步字段（本单修前就缺 diagnostics/verification 两个）");
  assert.equal(running.diagnostics, null, "未终局不替 core 发明一份 diagnostics");
  assert.equal(running.verification, null);

  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed");
});

test("#276 R2⑤：刻意只给子集的两个视图要钉死，并在 README 写明理由", async () => {
  const sessionDir = await tempDir("erix-run-276-subset-");
  const job = gatedJob();
  const { runtime } = await makeRuntime({ job: job.job, sent: [] });
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });

  // 派工句柄与 list 摘要行是**终局面之外**的刻意子集（字段少 = 设计），键集合钉死。
  assert.deepEqual(Object.keys(handle).sort(), ["cwd", "maxRounds", "model", "modelRequested", "quiet", "runId", "sessionDir", "status", "statusPath", "timeoutMs"]);
  const summaryKeys = Object.keys(runtime.act({ action: "list" }).jobs[0]).sort();
  assert.ok(!summaryKeys.includes("diagnostics"), "list 是摘要表，不搬 diagnostics（撑爆上下文）");

  // 而这两个子集不能反过来被当成「异步面本来就是子集」的借口：README 必须写明它们是子集、
  // 而终局视图不是（本单选的是全覆盖，所以 syncOnlyFields 为空）。
  const readme = readFileSync(path.join(repoRoot, "examples", "pi-extension", "ASYNC.md"), "utf8");
  assert.match(readme, /syncOnlyFields/u, "ASYNC.md 要显式写 syncOnlyFields（哪些字段只在同步面有）");
  assert.match(readme, /handleOf[^"]{0,400}(?:刻意|deliberate)/iu, "ASYNC.md 要写明 handleOf / list 是刻意子集（中英文任一表述都算）");

  job.release();
  await waitUntil(() => runtime.act({ action: "list" }).active === 0);
});

// ---------------------------------------------------------------------------
// issue #1295：异步面顶层 `model` 改报「本次 run 真用的模型」（终局后 = diagnostics.model，
// 终局前解析值未知 ⇒ null）；派工参数里的 override 另起 `modelRequested`。两个名字答两个
// 问题：旧形状把 override 冒充 model，没传 override 时三处异步面里「真用了什么」永远是 null。
// ---------------------------------------------------------------------------

test("#1295：异步面顶层 model 终局后报解析后的真值，override 另记 modelRequested", async () => {
  // ① 不传 model：真跑一次离线 run（loadSlot 桩给 slot-model）拿真终局载荷灌进异步面。
  const syncPayload = await offlineSyncPayload();
  assert.equal(syncPayload.diagnostics.model, "slot-model");
  const { runtime, runId, sessionDir } = await settledRun({ payload: syncPayload, prefix: "erix-run-1295-slot" });
  const view = runtime.act({ action: "result", runId }).view;
  assert.equal(view.model, "slot-model", "顶层 model = 本次 run 真用的模型（= diagnostics.model）");
  assert.equal(view.model, view.diagnostics.model, "同源：终局面里两处的值必须是同一个");
  assert.equal(view.modelRequested, null, "没传 override 就是 null，不编一个");
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));
  assert.equal(disk.model, "slot-model", "status.json（/reload 后唯一残留）也带解析后的真值");
  assert.equal(disk.modelRequested, null);

  // ② 传 model: "X"：句柄当场报 modelRequested（model 仍 null，解析值要到终局才知道）；
  //    终局后顶层 model 跟 diagnostics.model 同源。载荷里的 diagnostics.model 由假 runJob 按
  //    「引擎报真用了的模型」的口径给出（真面由 ① 的真 run 钉）。
  const job = gatedJob({ payload: { ...P_OK, diagnostics: { model: "X" } } });
  const { runtime: rt2, registry } = await makeRuntime({ job: job.job, sent: [] });
  const started = rt2.start({ task: "t", cwd: repoRoot, async: true, model: "X" });
  const { handle } = started;
  assert.equal(handle.modelRequested, "X", "override 在派工那一刻就是事实，句柄直接报");
  assert.equal(handle.model, null, "终局前解析值未知 ⇒ null，不拿 override 冒充");
  // 文本面（模型读的那行）不许因为语义改名就把 override 弄丢：没解析值时报请求值。
  assert.match(formatAsyncResult(started).content[0].text, /model=X/u, "派工文本仍要看得见 override");
  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed");
  const done = rt2.act({ action: "result", runId: handle.runId }).view;
  assert.equal(done.modelRequested, "X", "override 是派工参数里的事实，终局后仍然在场");
  assert.equal(done.model, "X", "顶层 model = 真用的模型（这里 override 被真用了）");
  assert.equal(done.model, done.diagnostics.model, "同源等式对 override 路径同样成立");
});

// #1295 评审补丁（P2）：旧形状 job / 旧 status.json 的兼容——旧形状把 override 记在 `model`，
// 新语义 `model` 只认 `diagnostics.model`（解析值）；旧值迁进 `modelRequested`，绝不让 override
// 冒充「真用的模型」。
test("#1295：旧形状 job/盘面——override 迁进 modelRequested，model 只认 diagnostics.model", async () => {
  // ① 内存里的旧形状 job（没有 modelRequested，job.model 记的是 override），payload 没报解析值 ⇒
  //    model 必须是 null（不许把 override 冒充成真用的模型）。
  const legacyJob = {
    runId: "erix-run-legacy-1295",
    status: "completed",
    cwd: repoRoot,
    model: "X",
    maxRounds: 8,
    timeoutMs: 60_000,
    sessionDir: null,
    createdAt: 1,
    startedAt: 2,
    finishedAt: 3,
    payload: { ...P_OK, diagnostics: { model: null } },
  };
  const legacyView = jobView(legacyJob);
  assert.equal(legacyView.model, null, "解析值缺席 ⇒ model 是 null，不拿 override 冒充");
  assert.equal(legacyView.modelRequested, "X", "旧 job.model 记的是 override ⇒ 迁进 modelRequested");
  assert.equal(jobsApi.handleOf(legacyJob).model, null);
  assert.equal(jobsApi.handleOf(legacyJob).modelRequested, "X");

  // ② 盘上的旧形状 status.json（无 modelRequested，顶层 model 是 override）⇒ lookup 规范化成
  //    新语义：model = diagnostics.model（解析值），modelRequested = 旧 model。
  const sessionDir = await tempDir("erix-run-async-1295-legacy-");
  const runId = "erix-run-legacy-1295-disk";
  mkdirSync(path.join(sessionDir, "outputs", runId), { recursive: true });
  writeFileSync(
    path.join(sessionDir, "outputs", runId, "status.json"),
    JSON.stringify({
      ...P_OK, runId, status: "completed", cwd: repoRoot, model: "X",
      maxRounds: 8, timeoutMs: 60_000, sessionDir, createdAt: 1, startedAt: 2, finishedAt: 3,
      diagnostics: { model: "slot-model" },
    }),
    "utf8",
  );
  const registry = createAsyncJobRegistry();
  registry.noteDir(sessionDir);
  const runtime = createAsyncRuntime({ registry, runJob: async () => P_OK, notify: () => true });
  const found = runtime.act({ action: "status", runId });
  assert.equal(found.source, "disk");
  assert.equal(found.view.model, "slot-model", "旧盘面规范化：model 取 diagnostics.model（解析值）");
  assert.equal(found.view.modelRequested, "X", "旧盘面的 model（override）迁进 modelRequested");

  // 新形状盘面（两键都在）不动：model 保持真值，modelRequested 保持 override。
  const newRunId = "erix-run-1295-new-disk";
  mkdirSync(path.join(sessionDir, "outputs", newRunId), { recursive: true });
  writeFileSync(
    path.join(sessionDir, "outputs", newRunId, "status.json"),
    JSON.stringify({
      ...P_OK, runId: newRunId, status: "completed", cwd: repoRoot, model: "slot-model",
      modelRequested: null, maxRounds: 8, timeoutMs: 60_000, sessionDir,
      createdAt: 1, startedAt: 2, finishedAt: 3, diagnostics: { model: "slot-model" },
    }),
    "utf8",
  );
  const fresh = runtime.act({ action: "status", runId: newRunId });
  assert.equal(fresh.view.model, "slot-model");
  assert.equal(fresh.view.modelRequested, null, "新形状盘面有 modelRequested ⇒ 不触发旧形状规范化");
});

// ---------------------------------------------------------------------------
// feat-261204-05 ①④：新增终局事实的**异步面同形**（#276 那条性质对新字段同样成立）。
//
// 两类字段要分开钉：
//   - `finalTextShape`（0.34 #862）：**缺席 = 没检测到**，零值口径对它不适用——载荷里有就三处同形，
//     没有就三处都不得出现（也不能被 `TERMINAL_FIELD_SHAPES` 造成 `null`）。
//   - `diagnostics.compaction.contextWindowExceeded`（0.35 #930）：在 `diagnostics` 整块里，
//     靠整块透传跟进三处，并在异步文本面的 `[diagnostics]` 行里报出来（与同步面同形）。
// ---------------------------------------------------------------------------

test("feat-261204-05 ①：finalTextShape 在载荷里 ⇒ 三处异步面同形；不在 ⇒ 三处都不出现（也不许造 null）", async () => {
  const shape = { textualizedToolCall: true, marker: "<invoke name=\"edit\">" };
  const diagnostics = {
    observerErrors: { count: 0, samples: [] },
    model: "slot-model",
    // 0.35 #930：超窗自恢复计数（跟着 diagnostics 整块走）。
    compaction: { events: 2, compactedRounds: 0, foldedRounds: 0, contextWindowExceeded: 3 },
  };

  const withShape = await settledRun({
    payload: { ...P_OK, diagnostics, finalTextShape: shape },
    prefix: "erix-run-261204-shape",
  });
  const presentPlaces = {
    "action:result": withShape.runtime.act({ action: "result", runId: withShape.runId }).view,
    "action:status": withShape.runtime.act({ action: "status", runId: withShape.runId }).view,
    "status.json": JSON.parse(readFileSync(statusFilePath({ sessionDir: withShape.sessionDir, runId: withShape.runId }), "utf8")),
  };
  for (const [label, view] of Object.entries(presentPlaces)) {
    assert.deepEqual(view.finalTextShape, shape, `${label}: 同步面有的键，异步面必须同形带上`);
    assert.equal(view.diagnostics.compaction.contextWindowExceeded, 3, `${label}: 超窗自恢复计数不许丢`);
  }
  assert.deepEqual(
    missingSyncFields({ ...P_OK, diagnostics, finalTextShape: shape }, presentPlaces["action:result"]),
    [],
    "带 finalTextShape 的同步载荷对异步面仍是「一个键都不缺」",
  );
  // 异步文本面也要报（与同步面 `formatPayloadForModel` 同形）：终稿形状一句 + `[diagnostics]` 行里的计数。
  const shapeText = textOf(formatAsyncResult(withShape.runtime.act({ action: "result", runId: withShape.runId })));
  assert.match(shapeText, /终稿形状=被文本化的工具调用/u);
  assert.match(shapeText, /contextWindowExceeded=3/u);

  const withoutShape = await settledRun({
    payload: { ...P_OK, diagnostics: { observerErrors: { count: 0, samples: [] }, compaction: { events: 0 } } },
    prefix: "erix-run-261204-noshape",
  });
  const absentPlaces = {
    "action:result": withoutShape.runtime.act({ action: "result", runId: withoutShape.runId }).view,
    "action:status": withoutShape.runtime.act({ action: "status", runId: withoutShape.runId }).view,
    "status.json": JSON.parse(readFileSync(statusFilePath({ sessionDir: withoutShape.sessionDir, runId: withoutShape.runId }), "utf8")),
  };
  for (const [label, view] of Object.entries(absentPlaces)) {
    assert.equal("finalTextShape" in view, false, `${label}: 没检测到就不许出现这个键`);
    assert.doesNotMatch(JSON.stringify(view), /"finalTextShape":(null|false)/u, `${label}: 也不许造 null/false`);
  }

  // 字段表自身的口径：这类「缺席即事实」的字段不进零值口径表，所以不会被探进字段表，
  // 也不会让 UNPROJECTED_SYNC_FIELDS 报红。
  assert.deepEqual([...jobsApi.ABSENT_MEANS_UNDETECTED_SYNC_FIELDS], ["finalTextShape"]);
  assert.equal(jobsApi.TERMINAL_FIELD_SHAPES.finalTextShape, undefined,
    "不进 TERMINAL_FIELD_SHAPES：那里的口径全是「未终局也给个零值」，对这类字段是假事实");
  assert.equal(jobsApi.SYNC_RESULT_FIELDS.includes("finalTextShape"), false);
  assert.deepEqual([...jobsApi.UNPROJECTED_SYNC_FIELDS], []);
});

// ---------------------------------------------------------------------------
// issue #654：异步完成唤醒的「投递可观测性」与「按会话隔离投递句柄」。
//
// 现场：pi-web 在**一个 Node 进程里跑 N 个会话**，扩展 factory 对每个会话各调一次（pi 的
// `dist/core/extensions/loader.js` 把 factory 缓存在进程级 `extensionCache`，但 `await factory(api)`
// 那一处是每会话各调一次）。修前 `erix-run.ts` 把唤醒器与 `pi` 放在**模块级单槽**里 ⇒ 后启动的
// 会话覆盖前一个：A 会话派工的 run 结算时把通知投到了 B 会话的 `pi` 上，连「父会话忙不忙」
// （`ctx.isIdle()`）读的也是 B 的。reservation 的隔离当时有测试（上面那组共享 sessionManager 的
// 用例），**投递句柄的隔离一条都没有**。
//
// 三条缺陷（下面逐条钉住）：
//   1. 投递句柄是进程级单槽 ⇒ 改成按 `sessionId` 键的句柄表（`globalSessionHandleRegistry`），
//      投递时按 `job.ownerSessionId` 查；查不到记 `delivery:"orphaned"`，**没有「投给最后启动的会话」这条路**；
//   2. 投递事实不落盘（`delivery` / `notifyTargetSessionId` / `notifyError` 不在 `jobView` 里），
//      而且三处 settle 路径是「先落盘、后投递」⇒ 只加字段也读不到（顺序坑）；
//   3. 成功判定过松（`notify(...) !== false` ⇒ `claim.settle(true)` 锁死去重位，再没有重投机会）。
//
// 怎么在离线单测里跑**真的**扩展 factory：`erix-run.ts` 是 TS，而且 import 了三个没装进本仓的包
// （零依赖红线）。这里用 Node 自带的模块钩子（`module.register` + `data:` URL 的 resolve hook）
// 把那三个裸包名解析成三行桩，于是 `import()` 能加载**同一份**扩展模块——两个假 pi 各跑一次
// factory、各发一次 `session_start`，就是 pi 在多会话宿主里对两个会话做的事。
// 内层 run 不碰网络：`HOME` 指空临时目录（没有 `~/.erix/config.json` ⇒ `runErixRun` 以
// `config_missing` 当场终局，实测 ~34ms），走的是**真的** settle → notify 链，不是手搓的假 settle。
// ---------------------------------------------------------------------------

/** pi 的三个裸包名 → 三行桩（只为让 `erix-run.ts` 能被 import；本层不测它们的语义）。 */
const PI_MODULE_STUBS = {
  "@earendil-works/pi-ai": "export const StringEnum = (values) => ({ type: 'string', enum: values });",
  "@earendil-works/pi-coding-agent": "export const defineTool = (definition) => definition;",
  "typebox": "const node = () => ({});\nexport const Type = new Proxy({}, { get: () => () => node() });",
};

/** 已加载的扩展模块（同一份模块多次 factory 调用，正是 pi 在多会话宿主里的行为）。 */
let extensionModule;

/**
 * 加载 `examples/pi-extension/erix-run.ts`（**同一份**模块）。
 * `module.register` 的钩子必须在 `import()` 之前注册，且只在**本进程**生效
 * （`node --test` 每个测试文件一个子进程 ⇒ 不会污染别的文件）。
 */
async function loadExtensionModule() {
  if (extensionModule !== undefined) return extensionModule;
  const stubUrls = Object.fromEntries(Object.entries(PI_MODULE_STUBS)
    .map(([specifier, source]) => [specifier, `data:text/javascript,${encodeURIComponent(source)}`]));
  const hook = `const STUBS = ${JSON.stringify(stubUrls)};
export async function resolve(specifier, context, next) {
  if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) return { url: STUBS[specifier], shortCircuit: true };
  return next(specifier, context);
}`;
  register(`data:text/javascript,${encodeURIComponent(hook)}`, import.meta.url);
  extensionModule = await import("../../examples/pi-extension/erix-run.ts");
  return extensionModule;
}

/**
 * 一个「会话」：假 pi + 假 ctx + 各自的收件箱；跑一次 factory + 一次 `session_start`
 * （= pi 在多会话宿主里对每个会话做的事）。
 */
function startSession(extension, { sessionId, idle = true, sessionManager } = {}) {
  const calls = { sendMessage: [], sendUserMessage: [] };
  const handlers = new Map();
  const pi = {
    registerTool: () => {},
    on: (name, handler) => { handlers.set(name, handler); },
    // #670 第 4 格：契约是 `void` ⇒ 块体（表达式体会返回 push 的长度，那会掩盖「生产代码消费返回值」）
    sendMessage(message, options) { calls.sendMessage.push({ message, options }); },
    sendUserMessage(content, options) { calls.sendUserMessage.push({ content, options }); },
  };
  extension.default(pi);
  // `sessionManager` 显式传入时两次 `startSession` 可以共享它 = 同一个会话被 `/reload` 换了个扩展实例
  // （reservation 的 WeakMap 按 `sessionManager` 键，所以这是「pending 跨 reload 不丢」的建模方式）。
  const ctx = fakeCtx({ idle, sessionId, ...(sessionManager === undefined ? {} : { sessionManager }) });
  handlers.get("session_start")?.({}, ctx);
  return { calls, handlers, ctx, pi, received: () => calls.sendMessage.length + calls.sendUserMessage.length };
}

/**
 * 让「真 settle」在离线环境里发生：`HOME` 指空临时目录（没有配置 ⇒ `config_missing`），
 * `ERIX_AGENT_LIB` 指本仓（不依赖裸包名自解析）。返回 `restore()`。
 *
 * ⚠ `HOME` 必须在**第一次** `session_start` 之前改：扩展的进程级 runtime 在那时才建（`home = homedir()`）。
 */
async function offlineRunEnv() {
  const home = await tempDir("erix-run-654-home-");
  const before = { HOME: process.env.HOME, ERIX_AGENT_LIB: process.env.ERIX_AGENT_LIB };
  process.env.HOME = home;
  process.env.ERIX_AGENT_LIB = repoRoot;
  return {
    restore() {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

/** 走**真的** `execute()` 派工并等它终局；返回 runId 与内存里的 job。 */
async function dispatchAndSettle(extension, session, params) {
  const result = await extension.erixRunTool.execute("tc-654", params, undefined, undefined, session.ctx);
  const runId = result.details?.handle?.runId;
  assert.equal(typeof runId, "string", `派工必须回句柄，实测 details=${JSON.stringify(result.details)}`);
  const registry = jobsApi.globalAsyncJobRegistry();
  await waitUntil(() => {
    const job = registry.get(runId);
    return job !== undefined && !["queued", "running"].includes(job.status);
  }, { label: "#654 settle", timeoutMs: 5_000 });
  return { runId, job: registry.get(runId), result };
}

test("#654 缺陷1+2：A 派工的 run 结算后收到消息的是 A（不是后启动的 B），且 delivery/notifyTargetSessionId 进 status.json", async () => {
  const env = await offlineRunEnv();
  const sessionDir = await tempDir("erix-run-654-two-sessions-");
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionA = "654-two-A";
  const sessionB = "654-two-B";
  try {
    const extension = await loadExtensionModule();
    // 先 A 后 B：修前 B 会覆盖 A 的模块级单槽（`piRef = pi` / `wake = createParentWake(pi)`）
    const a = startSession(extension, { sessionId: sessionA });
    const b = startSession(extension, { sessionId: sessionB });

    const { runId, job } = await dispatchAndSettle(extension, a, {
      task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2,
    });

    // ① 收件人：派工的那个会话，不是最后启动的那个
    assert.equal(a.calls.sendMessage.length, 1,
      `A（派工会话）必须收到完成通知，实测 ${a.calls.sendMessage.length} 条`);
    assert.equal(a.calls.sendUserMessage.length, 1, "A 应该被排一条 steer 唤醒（idle 分支）");
    assert.equal(b.calls.sendMessage.length, 0,
      "B（后启动的会话）绝不能收到 A 派工的完成通知——修前这条必红（通知投到了 B）");
    assert.equal(b.calls.sendUserMessage.length, 0, "B 也不能被排 steer 唤醒");
    assert.deepEqual(a.calls.sendMessage[0].options, { triggerTurn: false }, "idle 分支：通知只追加");
    assert.deepEqual(a.calls.sendUserMessage[0], { content: PARENT_WAKE_TEXT, options: { deliverAs: "steer" } },
      "起一轮靠 steer 用户消息（分支结构没变）");

    // ② 投递事实在 jobView 里（= action:"status" / action:"result" 的 view）
    const view = jobView(job);
    assert.equal(view.delivery, "sent", "投递事实要能在视图里读到");
    assert.equal(view.notifyTargetSessionId, sessionA, "投递目标必须是派工会话");
    assert.equal(view.ownerSessionId, sessionA, "job 上要记着派工那一刻的会话身份");
    assert.equal(view.notifyError, null, "投成功不该留错误");
    assert.equal(view.deduped, 0, "这条 run 只投了一次");

    // ③ 同一份事实在 status.json 上（/reload 之后唯一残留 ⇒ 盘上读不到等于永久丢）
    const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));
    assert.equal(disk.delivery, "sent", "status.json 必须带 delivery（「先投递后落盘」的看守：顺序反了这里恒为 null）");
    assert.equal(disk.notifyTargetSessionId, sessionA);
    assert.equal(disk.ownerSessionId, sessionA);

    // ④ action:"status" 走的是同一条查询面
    const statusResult = await extension.erixRunTool.execute(
      "tc-654-status", { action: "status", runId }, undefined, undefined, a.ctx,
    );
    assert.equal(statusResult.details?.view?.delivery, "sent", "action:\"status\" 也带同一份投递事实");
    assert.equal(statusResult.details?.view?.notifyTargetSessionId, sessionA);
  } finally {
    sessionHandles.delete(sessionA);
    sessionHandles.delete(sessionB);
    env.restore();
  }
});

test("#654 缺陷1：owner 会话的句柄查不到 ⇒ delivery:\"orphaned\"，且不投给任何存活会话", async () => {
  const env = await offlineRunEnv();
  const sessionDir = await tempDir("erix-run-654-orphaned-");
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionA = "654-orphan-A";
  const sessionB = "654-orphan-B";
  try {
    const extension = await loadExtensionModule();
    const a = startSession(extension, { sessionId: sessionA });
    const b = startSession(extension, { sessionId: sessionB });

    // 派工之后、结算之前，会话 A 走了（`session_shutdown("quit")` 做的就是这一件事，见下一条用例）
    const pending = extension.erixRunTool.execute(
      "tc-654-orphan", { task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2 }, undefined, undefined, a.ctx,
    );
    sessionHandles.delete(sessionA);
    const result = await pending;
    const runId = result.details.handle.runId;
    const registry = jobsApi.globalAsyncJobRegistry();
    await waitUntil(() => {
      const job = registry.get(runId);
      return job !== undefined && !["queued", "running"].includes(job.status);
    }, { label: "#654 orphaned settle", timeoutMs: 5_000 });

    const job = registry.get(runId);
    assert.equal(a.received(), 0, "owner 的句柄没了就不投（连 A 自己也不投）");
    assert.equal(b.received(), 0, "更不能改投给别的存活会话（B）——修前正是「投给最后一个会话」");
    assert.equal(jobView(job).delivery, "orphaned");
    assert.equal(jobView(job).notifyTargetSessionId, sessionA, "orphaned 仍要记下**本来该投给谁**");

    const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));
    assert.equal(disk.delivery, "orphaned", "status.json 上也要读得到（否则 /reload 之后这件事就没人知道）");
    assert.equal(disk.notifyTargetSessionId, sessionA);
  } finally {
    sessionHandles.delete(sessionA);
    sessionHandles.delete(sessionB);
    env.restore();
  }
});

test("#654 缺陷2：派工时拿不到会话身份 ⇒ delivery:\"no-owner\"，一个会话都不投（不猜目标）", async () => {
  const env = await offlineRunEnv();
  const sessionDir = await tempDir("erix-run-654-no-owner-");
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionA = "654-no-owner-A";
  try {
    const extension = await loadExtensionModule();
    // A 是个正常会话（句柄在表里）；派工的那个会话拿不到 sessionId（宿主没给 / 给了空串）
    const a = startSession(extension, { sessionId: sessionA });
    const anonymous = startSession(extension, { sessionId: "" });

    const { job } = await dispatchAndSettle(extension, anonymous, {
      task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2,
    });

    assert.equal(a.received(), 0, "没有会话身份时不能退化成「投给某个存活会话」");
    assert.equal(anonymous.received(), 0, "连匿名会话自己也不投（没有可靠目标就不猜）");
    assert.equal(jobView(job).delivery, "no-owner");
    assert.equal(jobView(job).notifyTargetSessionId, null, "没有目标就是 null，不编一个 id");
    assert.equal(jobView(job).ownerSessionId, null);
  } finally {
    sessionHandles.delete(sessionA);
    env.restore();
  }
});

test("#654 缺陷1 / #659 第4格：quit 摘句柄；reload 保留 —— 但 reload 窗口内结算 ⇒ failed + 失效上下文原文，且重试已排", async () => {
  const env = await offlineRunEnv();
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionDir = await tempDir("erix-run-659-reload-window-");
  const quitSession = "654-shutdown-quit";
  const reloadSession = "654-shutdown-reload";
  try {
    const extension = await loadExtensionModule();

    const quit = startSession(extension, { sessionId: quitSession });
    assert.equal(sessionHandles.has(quitSession), true, "session_start 之后句柄必须在表里");
    quit.handlers.get("session_shutdown")({ reason: "quit" });
    assert.equal(sessionHandles.has(quitSession), false,
      "quit 之后投递按 owner 查不到 ⇒ orphaned（而不是投进一个已经不存在的会话）");

    // reload：句柄**保留**（取舍没变：新实例会以同一个 sessionId 覆盖登记，摘掉只会制造一段假 orphaned）。
    const reload = startSession(extension, { sessionId: reloadSession });
    reload.handlers.get("session_shutdown")({ reason: "reload" });
    assert.equal(sessionHandles.has(reloadSession), true,
      "reload 不算会话走了：句柄留着，新实例会以同一个 sessionId 重新注册");

    // 但「保留」的**代价**必须被断言，而不是只断言「键还在」：
    // `AgentSession.reload()` 会 `oldRunner.invalidate()`，旧 ctx 的每个访问器此后抛失效上下文原文
    // （`ctx.isIdle()` 就是唤醒器双分支要读的第一句）⇒ 这个窗口里结算必然投不出去。
    reload.ctx.markStale();
    const { job } = await dispatchAndSettle(extension, reload, {
      task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2,
    });
    assert.equal(jobView(job).delivery, "failed",
      "reload 窗口里投不出去就是 failed（不是 sent，也不是假装 orphaned）");
    assert.match(jobView(job).notifyError ?? "", /Do not use a captured pi/u,
      "notifyError 要带 pi 侧 invalidate() 的原文（这个窗口里唯一可机读的根因）");
    const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: job.runId }), "utf8"));
    assert.equal(disk.delivery, "failed", "status.json 上也要读得到（/reload 之后唯一残留）");
    assert.match(disk.notifyError ?? "", /Do not use a captured pi/u);

    // #659 第 1 格：这个窗口**有救回通道** —— 失败后已排下一档重投，由新实例重新登记的句柄接住。
    assert.notEqual(job.notifyRetry, undefined, "投失败必须排下一档重试（否则这个窗口永远静默）");

    // 会话真的走了（quit）⇒ 投递重试摘掉（看门狗归 run，这一条 job 早已 settle 所以本来就没有）。
    reload.handlers.get("session_shutdown")({ reason: "quit" });
    assert.equal(job.notifyRetry, undefined, "session_shutdown 要清投递重试定时器");
    assert.equal(job.watchdog, undefined);
  } finally {
    sessionHandles.delete(quitSession);
    sessionHandles.delete(reloadSession);
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// issue #800（判据 1 + 判据 2）：**同一个 `sessionId` 被两次 `session_start`**时的摘键归属。
//
// 现场（盘上 `status.json`）：同一个 owner 会话先 `delivery:"sent"`，随后三次结算全 `orphaned`
// + `notifyRetries:3` 全空，而这期间该会话一直在正常跑轮。`notifyTargetSessionId === ownerSessionId`
// ⇒ 没投错人，是**查不到句柄**。根因：`erix-run.ts` 两处摘键都是裸 `delete(sessionId)`，
// 不检查「表里这一条还是不是我那个句柄」，而句柄是 **factory 作用域**的（每次 factory 调用一份）、
// 键却是 `sessionId` ⇒ 旧实例迟到的 `session_shutdown("quit")` 会抹掉**活实例**的登记，
// 而唯一的再登记时机是 `session_start`，已经过去了 ⇒ 此后永不恢复。
//
// ⚠ 上面那格 `#654 缺陷1`（手工 `sessionHandles.delete(sessionA)` 模拟会话走了）**不是**本形状的
// 覆盖：它从不走「同 id 双实例 + 旧实例迟到 shutdown」这个顺序。本格是这个形状的第一份覆盖。
//
// ⚠ **断言顺序是载荷**：`delivery` 那条必须在「句柄身份」那条**之前**。反向证（把 `release` 的
// 归属校验拆掉 ⇒ 退回裸 `delete`）要求红在 `delivery`；把身份断言放前面就会红在那条上，
// 拿不到「投递链真的断了」这一条证据。
// ---------------------------------------------------------------------------

test("#800 判据1+2：同一个 sessionId 两个实例 ⇒ 旧实例迟到的 quit 不许抹掉活实例的句柄（活实例结算仍 sent）", async () => {
  const env = await offlineRunEnv();
  const sessionDir = await tempDir("erix-run-800-owner-");
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const owner = "800-same-session-id";
  try {
    const extension = await loadExtensionModule();

    // ① 同一个 `sessionId` 走两次 `session_start` = 接管（真 pi 的 `/reload`、或宿主以同一个 id
    //    重建会话）。两次都是**真的** factory 调用 ⇒ 两个不同的 `sessionHandle` 对象。
    const a = startSession(extension, { sessionId: owner });
    const handleA = sessionHandles.get(owner);
    assert.notEqual(handleA, undefined, "session_start 之后表里必须有 A 的句柄");
    const b = startSession(extension, { sessionId: owner });
    const handleB = sessionHandles.get(owner);
    assert.notEqual(handleB, handleA, "第二次 session_start 必须以**新实例自己的**句柄覆盖登记");

    // ② 缺陷本体：A **后发** `session_shutdown("quit")`。以前这里是一句裸 `delete(sessionId)`，
    //    它抹掉的是 B 刚登记的那一条。
    a.handlers.get("session_shutdown")({ reason: "quit" });

    // ③ 活实例 B 派一张真异步 job 并结算（离线：`HOME` 指空临时目录 ⇒ `config_missing` 当场终局，
    //    走的是**真的** settle → notify 链）。拆掉归属校验时红就红在这一条。
    const { job } = await dispatchAndSettle(extension, b, {
      task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2,
    });
    assert.equal(jobView(job).delivery, "sent",
      "摘键要有归属：A 迟到的 quit 不许抹掉 B 的登记，抹掉了这条就是 orphaned（现场那三条全空重试）");
    assert.equal(jobView(job).notifyTargetSessionId, owner, "投递目标仍是同一个 owner（没投错人，只是查得到/查不到的差别）");

    // ④ 结构事实：表里这一条**还是** B 的那个句柄对象（不是「有个句柄就行」）。
    assert.equal(sessionHandles.get(owner), handleB,
      "归属不匹配 ⇒ **保留**：表里这条必须逐字是 B 的句柄，A 无权删一条已经不是它的登记");

    // ⑤ 出声（不许静默）：被归属校验挡下来的摘键次数进 `jobView` / `status.json`。
    assert.equal(jobView(job).handleReleaseRefusals, 1,
      "拒一次就要在盘上数得出来：这一格是「有人试过摘这个 owner 的句柄但没摘成」的唯一痕迹");
    const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: job.runId }), "utf8"));
    assert.equal(disk.delivery, "sent", "status.json 上也是 sent（先投递后落盘的顺序坑没退化）");
    assert.equal(disk.handleReleaseRefusals, 1, "同一份计数在盘上读得到（只读 status.json 的会话也看得见）");

    // ⑥ 对照：B 自己走 quit（归属**匹配**）⇒ 该摘还得摘，别修成「谁也摘不掉」。
    b.handlers.get("session_shutdown")({ reason: "quit" });
    assert.equal(sessionHandles.has(owner), false,
      "归属匹配时 `quit` 照常摘句柄（owner 真走了 ⇒ 之后的 job 该记 orphaned，#654 那条语义不许退）");
    assert.equal(sessionHandles.releaseRefusals(owner), 1, "匹配的那次摘键不算拒绝（计数不动）");
  } finally {
    sessionHandles.delete(owner);
    env.restore();
  }
});

test("#800 判据3：owner 以同一个 sessionId 回来 ⇒ session_start 把它名下 orphaned 的 job 补投一次（只一次、不双投）", async () => {
  const env = await offlineRunEnv();
  const sessionDir = await tempDir("erix-run-800-recover-");
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const owner = "800-orphan-returns";
  try {
    const extension = await loadExtensionModule();
    // ① owner 真的走了一次：A 派工后**自己** quit（归属**匹配** ⇒ `release` 真摘，判据 1 的界不挡这条）。
    //    结算发生在句柄已摘之后 ⇒ 这一条落在 `orphaned` 上，就是 issue 里盘上那三条的形状。
    const a = startSession(extension, { sessionId: owner });
    const dispatched = await extension.erixRunTool.execute(
      "tc-800-orphan", { task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2 }, undefined, undefined, a.ctx,
    );
    a.handlers.get("session_shutdown")({ reason: "quit" });
    const runId = dispatched.details.handle.runId;
    const registry = jobsApi.globalAsyncJobRegistry();
    await waitUntil(() => registry.get(runId)?.delivery !== undefined, { label: "#800 orphaned 落账", timeoutMs: 5_000 });
    const job = registry.get(runId);
    assert.equal(jobView(job).delivery, "orphaned",
      `前置事实：owner 走了 ⇒ 投递那一刻记 orphaned（实测 note=${JSON.stringify(jobView(job).deliveryNote)}）`);
    assert.match(jobView(job).deliveryNote, /句柄查不到/u, "判据 4：orphaned 那句说机制，不断言会话不存在");
    assert.equal(jobView(job).orphanRecoveries, 0, "还没补投过 ⇒ 计数在 0");
    assert.equal(sessionHandles.has(owner), false, "表里这条真的没了（不然下面就不是「owner 回来」）");
    const diskOrphaned = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));
    assert.equal(diskOrphaned.delivery, "orphaned", "盘上那一份也停在 orphaned（这就是修前的终态）");

    // ② owner 以**同一个 sessionId** 回来（新 factory 实例、新 `session_start`）⇒ 恢复回路补投一次。
    //    把补投那一环拆掉，红就红在下面这条 `delivery`（不是文案断言）。
    const b = startSession(extension, { sessionId: owner });
    assert.equal(jobView(job).delivery, "sent",
      "重新登记后要补投：orphaned 只是「那一刻句柄查不到」，会话回来了它就该变（否则盘上永远停在孤儿）");
    assert.equal(jobView(job).notifyTargetSessionId, owner, "补投目标仍是 owner 自己那个会话（不捐给任何存活会话）");
    assert.equal(jobView(job).orphanRecoveries, 1, "「补过」本身是结构化事实，要在视图上数得出");
    assert.notEqual(jobView(job).orphanRecoveredAt, null, "什么时候补的也要看得见");
    assert.equal(jobView(job).deliveryNote, null, "#670 口径：整句按结构化事实重算 ⇒ sent 不贴噪音（不是手抹文案）");
    assert.equal(jobView(job).deduped, 0, "第一次补投是真投出去了，不是被去重挡下");
    assert.equal(b.calls.sendMessage.length, 1, "补投真的进了重新登记的那个会话（新实例自己的 ctx / 投递口）");
    const diskSent = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));
    assert.equal(diskSent.delivery, "sent", "盘上那份也要跟着变（查询侧不能停在 orphaned）");
    assert.equal(diskSent.orphanRecoveries, 1, "status.json 上也是 1（同一份 jobView，不是两处拼装）");

    // ③ 有界：owner 再回来一次不许再投同一个 `runId`（`orphanRecoveries` 那道闸在前，去重注册表在后）。
    const c = startSession(extension, { sessionId: owner });
    assert.equal(b.calls.sendMessage.length, 1, "同一个 runId 不双投：再登记也不许第三次投它");
    assert.equal(c.calls.sendMessage.length, 0, "新实例自己没派过工 ⇒ 一声不响");
    assert.equal(jobView(job).orphanRecoveries, 1, "计数停在 1");
  } finally {
    sessionHandles.delete(owner);
    env.restore();
  }
});

test("#800 判据5：同一个 sessionId 跨实例 ⇒ 旧实例迟到的 shutdown 不许清掉活实例名下 job 的定时器", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-800-timers-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  const owner = "800-timers";
  const handleA = { deliver: () => true };
  const handleB = { deliver: () => true };
  sessionHandles.set(owner, handleA);
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-800-timers-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    // 永不 settle：看门狗是这些 job 唯一的终局来源（被摘掉就永远停在 running —— issue 里那张图）。
    runJob: gatedJob().job,
    notify: () => "sent",
  });
  const params = { task: "t", cwd: sessionDir, sessionDir, async: true, timeoutMs: core.MIN_TIMEOUT_MS };
  const first = runtime.start(params, { sessionId: owner });
  const jobOld = runtime.registry.get(first.handle.runId);
  // 同一个 id 被新实例接管（`/reload`）：`release` 不摘，这条现在是 B 的句柄
  sessionHandles.set(owner, handleB);
  const second = runtime.start(params, { sessionId: owner });
  const jobLive = runtime.registry.get(second.handle.runId);
  assert.notEqual(jobOld.watchdog, undefined);
  assert.notEqual(jobLive.watchdog, undefined, "派工后定时器必须在");

  // 旧实例迟到的 `session_shutdown`（递上**自己那个**句柄）⇒ 一个定时器都不许清。
  assert.equal(runtime.shutdown(owner, handleA), false, "归属不匹配 ⇒ 什么都没清（返回 false）");
  assert.notEqual(jobLive.watchdog, undefined,
    "活实例名下 job 的看门狗不能被旧实例摘掉（摘了就没有任何路径再写终局 ⇒ status.json 永远 running）");
  assert.notEqual(jobOld.watchdog, undefined,
    "旧实例自己派的那条也保留：owner 会话**还活着**（只是实例换了），它的 run 还能投出去");
  assert.equal(jobView(jobLive).shutdownTimerSkips, 1, "被归属挡下来要出声（不许静默）");
  assert.equal(jobView(jobOld).shutdownTimerSkips, 1);

  // 端到端事实：到点仍写 aborted 并投递（定时器活着才有这一步）。`clock.tick()` 一次只推**最早**那一根，
  // 两条 job 都还挂着 ⇒ 要 tick 两次（旧实例派的那条也仍然会自己走到终局）。
  assert.equal(clock.tick(), true, "两根看门狗都还挂着（被旧实例模过但没清掉）");
  assert.equal(clock.tick(), true);
  assert.equal(clock.tick(), false, "只有两根 ⇒ 没有第三根定时器（迟到的 shutdown 一个也没清、也没多清）");
  assert.equal(jobLive.status, "aborted", "B 名下 job 的超时终局还得发生");
  assert.equal(jobOld.status, "aborted", "旧实例派的那条也得有终局（修前它直接被摘了看门狗 ⇒ 永远 running）");
  assert.equal(jobLive.timedOut, true);
  assert.equal(jobLive.delivery, "sent", "迟到 shutdown 之后定时器仍到点，终局仍按 owner 现在那个句柄投出去");
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: second.handle.runId }), "utf8"));
  assert.equal(disk.status, "aborted");
  assert.equal(disk.timeout, true, "盘上要读得到「是超时终局」，不能永远停在 running");

  // 对照：活实例自己走（归属**匹配**）⇒ 它该摘的那一根仍摘得掉，别修成「谁也清不掉」。
  // #875 S2：这条 job 没有投递重试 ⇒ 本次**无可清的**（看门狗归 run，归属匹配的 quit 也不摸它）。
  const third = runtime.start(params, { sessionId: owner });
  const jobThird = runtime.registry.get(third.handle.runId);
  assert.notEqual(jobThird.watchdog, undefined);
  assert.equal(runtime.shutdown(owner, handleB), false, "归属匹配、但这条 job 没有投递重试 ⇒ 没有可清的（看门狗归 run）");
  assert.notEqual(jobThird.watchdog, undefined, "看门狗归 run：归属匹配的 quit 也不摸");
  assert.equal(jobView(jobThird).shutdownTimerSkips, 0, "匹配的清理事件不计数");
});

test("#800 判据5（接线）：真 session_shutdown 会递上自己那个句柄 ⇒ 迟到的 quit 清不掉活实例名下正在跑的 job 的定时器", async () => {
  // 上面那格拿的是注入过的 runtime，**碰不到 `erix-run.ts` 的接线**（拆掉接线它照样绿，实测 62/62）。
  // 这一格拿的是**真 factory + 真 handler**：要证的正是「`session_shutdown` 有没有把自己那个句柄递下去」。
  const env = await offlineRunEnv();
  const sessionDir = await tempDir("erix-run-800-wire-");
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const owner = "800-wire-timers";
  try {
    const extension = await loadExtensionModule();
    const a = startSession(extension, { sessionId: owner });
    const handleA = sessionHandles.get(owner);
    const b = startSession(extension, { sessionId: owner });
    assert.notEqual(handleA, undefined);
    assert.notEqual(sessionHandles.get(owner), handleA, "前置：同一个 id 已被 B 的句柄接管");

    const registry = jobsApi.globalAsyncJobRegistry();
    const before = [...registry.jobs.keys()];
    // **不 await** 就下一句：`async:true` 的派工在 `execute` 的同步段里就落了注册表，而内层 run 要到
    // 终局还得过至少一个轮转 + I/O ⇒ 下一句就是「这张 job 正在跑、定时器挂在上面」那一刻。
    const pending = extension.erixRunTool.execute(
      "tc-800-wire", { task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2 }, undefined, undefined, b.ctx,
    );
    const [runId] = [...registry.jobs.keys()].filter((key) => !before.includes(key));
    assert.equal(typeof runId, "string", "派工必须已在注册表里（这一格的前提）");
    const job = registry.get(runId);
    assert.notEqual(job.watchdog, undefined, "派工后看门狗必须在");

    // 迟到的旧实例现在走。拆掉接线（`shutdown(sessionId)` 不递句柄）⇒ 下面两条必红：没句柄就比不出归属，
    // runtime 只能照旧 #658 清掉活实例的定时器。
    a.handlers.get("session_shutdown")({ reason: "quit" });
    assert.notEqual(job.watchdog, undefined,
      "真接线：迟到的 quit 不许摸掉活实例名下 job 的看门狗（不递句柄就比不出归属 ⇒ 这里会变成 undefined）");
    assert.equal(jobView(job).shutdownTimerSkips, 1, "真接线：归属不匹配要数得出来（不递句柄 ⇒ 永远是 0）");

    // 定时器留着不是搁着：这张 job 之后照旧结算、照旧投给现在那个句柄。
    await pending;
    await waitUntil(() => !["queued", "running"].includes(job.status), { label: "#800 接线 settle", timeoutMs: 5_000 });
    assert.equal(jobView(job).delivery, "sent", "迟到 quit 之后那张 job 仍要正常投递（本会话自己那个句柄）");
  } finally {
    sessionHandles.delete(owner);
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// issue #875 第二刀（S2）：定时器的归属是 **run / 投递**，不是**会话**。
//
// 两条已证实的缺陷（本单主判据，三格一一对应）：
//   1. `shutdown()` 的签名里没有 `reason`，而 `erix-run.ts` 是先调它**再**读 `reason` ⇒ `/reload` 也走
//      `clearJobTimers` ⇒ `job.notifyRetry` 被清；而 `requeueOrphaned` 的筛选只认 `orphaned` ⇒ 一条
//      `delivery:"failed"` 且还有重试预算的 job，在新会话回来时**没人接**（永久静默）。
//   2. 看门狗被会话摘掉 ⇒ run 卡死时没有任何路径再写终局，`status.json` 永远停在 `running`；
//      #875 第一刀（会话活性 lease）之后这更重：`isActive()` 会因那条 job 恒真 ⇒ 会话永不被回收。
//
// 三格都跑**假时钟**（`clock.tick()` 推的是真代码路径），并且都断言「不摘 / 保留」换来的**后果**
// （通知真的投出去了、终局真的落盘了），不是只断言「字段还在」。
// ---------------------------------------------------------------------------

test("#875 S2 格1（主判据）：/reload 一根都不摘 ⇒ 那一档投递重试真的投出去了（不是「单纯没清」）", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-875-s2-reload-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  const owner = "875-s2-reload";
  const handleOld = { deliver: () => true, which: "old-instance" };
  const handleNew = { deliver: () => true, which: "new-instance" };
  sessionHandles.set(owner, handleOld);
  let attempts = 0;
  const deliveredTo = [];
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-875-s2-reload-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    runJob: async () => ({ ...P_OK }),
    // 首次投不出去（#659 第 4 格那个 `/reload` 窗口的形状），之后由重新登记的句柄投出去
    notify: (job, content, options) => {
      attempts += 1;
      deliveredTo.push(options?.session);
      // 首次投不出去（#659 第 4 格那个 `/reload` 窗口的形状：旧实例的 ctx 已失效）
      return attempts === 1 ? { delivery: "failed", error: "reload 窗口：旧 ctx 已失效" } : "sent";
    },
  });
  const { handle: started } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true }, { sessionId: owner });
  const job = runtime.registry.get(started.runId);
  await waitUntil(() => job.status === "completed", { label: "#875 S2 格1 settle" });
  assert.equal(jobView(job).delivery, "failed", "首次投不出去就是 failed");
  assert.notEqual(job.notifyRetry, undefined, "投失败必须排上下一档（这一格的前提）");
  assert.equal(job.watchdog, undefined, "settle 已清看门狗（这一格的前提）");
  const retryHandle = job.notifyRetry;

  // `/reload`：会话**没走** —— 新实例会以同一个 `sessionId` 重新登记句柄 ⇒ 一根都不许摘。
  const reloadCleared = runtime.shutdown(owner, handleOld, "reload");
  // 红位顺序是载荷：反向证 1（去掉 `reason !== "reload"` 守卫）必须红在「那一档还在」这一条上，
  // 而不是红在返回值上（返回值只是那一件事的副产物）。
  assert.equal(job.notifyRetry, retryHandle, "reload 不许摘投递重试（摘掉 = 那条终局永久静默）");
  assert.deepEqual(clock.pendingDelays(), [NOTIFY_RETRY_DELAYS_MS[0]], "那一档仍挂在时钟上");
  assert.equal(reloadCleared, false, "reload 无可清的 ⇒ false（旧实现在这里返回 true：它摘了那一档）");
  assert.equal(job.watchdog, undefined, "看门狗的状态不因 reload 改变（它归 run，这里早已由 settle 收口）");

  // 「不摘」换来的必须是**真的投出去了**，而且必须落在**新实例**那个句柄上（这正是 `/reload` 的形状：
  // 旧实例把登记放掉、新实例以同一个 `sessionId` 重新登记，那一档是**事后**才到点的）。
  assert.equal(sessionHandles.release(owner, handleOld).released, true, "前置：旧实例的登记放掉了");
  sessionHandles.set(owner, handleNew);
  assert.equal(clock.tick(), true, "那一档还在 ⇒ 推得动");
  assert.equal(jobView(job).delivery, "sent", "新句柄接住了那一档 ⇒ 通知真的投出去（#875 复核 H1 的静默没了）");
  assert.equal(deliveredTo[1], handleNew, "那一档投的是**重新登记后**那个句柄（不是旧实例那个）");
  assert.equal(attempts, 2, "首次 + 一档 = 2 次，投成就不排剩下的档");
  assert.deepEqual(clock.pendingDelays(), [], "投成之后撤掉余下的档");
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: started.runId }), "utf8"));
  assert.equal(disk.delivery, "sent", "盘上也要跟着变 sent（同一条投递链，不是两处拼装）");
  sessionHandles.delete(owner);
});

test("#875 S2 格2（主判据）：quit 只摘投递重试 ⇒ 看门狗留着、到点仍把 aborted 写进 status.json", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-875-s2-quit-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  const owner = "875-s2-quit";
  const handle = { deliver: () => true };
  sessionHandles.set(owner, handle);
  const failing = new Set();
  const gated = gatedJob();
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-875-s2-quit-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    // 永不 settle：看门狗是那条 run **唯一**会写出终局的路径（摘掉就永远停在 running）。
    runJob: gated.job,
    notify: (job) => (failing.has(job.runId) ? { delivery: "failed", error: "宿主在拒" } : "sent"),
  });
  const params = { task: "t", cwd: sessionDir, sessionDir, async: true, timeoutMs: core.MIN_TIMEOUT_MS };
  const running = runtime.start(params, { sessionId: owner });
  const jobRunning = runtime.registry.get(running.handle.runId);
  // 同一会话再来一条**已结算**的 job，并让它首次投失败 ⇒ 它手里挂着一档待投的投递重试。
  // 用它是为了钉「quit 该摘的那一根**真的**被摘了」—— 否则「quit 没摘看门狗」可以靠
  // 「这条 job 本来就没东西可摘」蒙过去（空集恒真）。
  const settled = runtime.start(params, { sessionId: owner });
  const jobSettled = runtime.registry.get(settled.handle.runId);
  failing.add(jobSettled.runId);
  runtime.settle(jobSettled, { ...P_OK });
  assert.equal(jobView(jobSettled).delivery, "failed", "前置：这条已结算的 job 首次投递失败");
  assert.notEqual(jobSettled.notifyRetry, undefined, "前置：它手里有一档待投的重试");
  assert.notEqual(jobRunning.watchdog, undefined, "前置：在跑那条的看门狗必须在");

  assert.equal(runtime.shutdown(owner, handle, "quit"), true, "quit 要真的清掉点东西（本会话名下那档投递重试）");
  // 归属是 **run**：quit 也摸不到看门狗（反向证 2 必须红在这一条上）。
  assert.notEqual(jobRunning.watchdog, undefined,
    "看门狗归 run：owner 的 quit 也不摘（摘了就再也没有任何路径写终局 ⇒ status.json 永远 running）");
  assert.equal(jobSettled.notifyRetry, undefined, "投递重试归投递：quit 把它摘掉（别修成「谁也清不掉」）");
  assert.deepEqual(clock.pendingDelays(), [core.MIN_TIMEOUT_MS], "只剩那根看门狗");

  // 留着不是搁着：到点它仍要写终局，**并且落盘**（内存字段不算，盘上是查询侧唯一残留）。
  assert.equal(clock.tick(), true, "看门狗到点");
  assert.equal(jobRunning.status, "aborted", "会话走了之后 run 的超时终局仍然发生");
  assert.equal(jobRunning.timedOut, true);
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: running.handle.runId }), "utf8"));
  assert.equal(disk.status, "aborted", "status.json 不许停在 running（假事实比「没醒」更糟）");
  assert.equal(disk.timeout, true, "盘上要读得到「是超时终局」");
  assert.equal(jobView(jobRunning).delivery, "sent", "终局仍按 owner 现在那个句柄投出去");
  sessionHandles.delete(owner);
});

test("#875 S2 格3（主判据）：requeueOrphaned 现在也收 delivery:\"failed\"（且仍受「只补一次」上界）", async () => {
  const clock = fakeClock();
  const sessionDir = await tempDir("erix-run-875-s2-requeue-");
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  const owner = "875-s2-requeue";
  sessionHandles.set(owner, { deliver: () => true });
  const attempts = new Map();
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-875-s2-requeue-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    runJob: async () => ({ ...P_OK }),
    notify: (job) => {
      const n = (attempts.get(job.runId) ?? 0) + 1;
      attempts.set(job.runId, n);
      // recoverable：只有首次失败（补投要能投成）；stuck：一直失败（用来说「上界」而不是「已 sent」）
      if (n === 1 || job.runId === stuckRunId) return { delivery: "failed", error: "宿主在拒" };
      return "sent";
    },
  });
  const params = { task: "t", cwd: sessionDir, sessionDir, async: true };
  const stuck = runtime.start(params, { sessionId: owner });
  const stuckRunId = stuck.handle.runId;
  const recoverable = runtime.start(params, { sessionId: owner });
  for (const id of [stuckRunId, recoverable.handle.runId]) {
    await waitUntil(() => runtime.registry.get(id).status === "completed", { label: `#875 S2 格3 settle ${id}` });
  }
  const jobStuck = runtime.registry.get(stuckRunId);
  const jobRecoverable = runtime.registry.get(recoverable.handle.runId);
  assert.equal(jobView(jobStuck).delivery, "failed", "前置：两条都是 failed（旧筛选根本不收它们）");
  assert.equal(jobView(jobRecoverable).delivery, "failed");

  // ① 筛选扩到 `orphaned ∪ failed` ⇒ 新会话回来时**有人接**（旧实现返回空数组 ⇒ 这里必红）。
  const first = runtime.requeueOrphaned(owner);
  assert.deepEqual([...first].sort(), [stuckRunId, recoverable.handle.runId].sort(),
    "failed 也要收：两条的 runId 都要出现在补投返回值里");
  assert.equal(jobView(jobRecoverable).delivery, "sent", "补投走同一条投递链 ⇒ 真的投出去了");
  assert.equal(jobView(jobStuck).delivery, "failed", "补不成也不粉饰（仍 failed，回到 #659 的有界重试链）");
  assert.equal(jobView(jobStuck).orphanRecoveries, 1, "计数覆盖 orphaned ∪ failed（字段名与口径都是既有的）");
  assert.equal(jobView(jobRecoverable).orphanRecoveries, 1);

  // ② 上界不变：同一条 job 不补第二次（`stuck` 那条**仍是 failed** ⇒ 这一条只可能是 `orphanRecoveries` 挡的）。
  const second = runtime.requeueOrphaned(owner);
  assert.deepEqual(second, [], "只补一次：扩了筛选也没开第二个重试循环");
  assert.equal((attempts.get(stuckRunId) ?? 0), 2, "首次 + 一次补投 = 2 次，没有第三次");
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: recoverable.handle.runId }), "utf8"));
  assert.equal(disk.delivery, "sent", "盘上也是 sent");
  assert.equal(disk.orphanRecoveries, 1);
  sessionHandles.delete(owner);
});

test("#659 第2格：agent_end / session_start 发现 pending 且从未起轮 ⇒ 补排一次 steer（isPending 的生产消费者）", async () => {
  const env = await offlineRunEnv();
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionDir = await tempDir("erix-run-659-rearm-");
  const agentEndSession = "659-rearm-agent-end";
  const reloadSession = "659-rearm-reload";
  try {
    const extension = await loadExtensionModule();

    // ① `agent_end` 补偿：一条完成通知排了 steer，但那一轮没起（没有 agent_start）
    const session = startSession(extension, { sessionId: agentEndSession });
    await dispatchAndSettle(extension, session, { task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2 });
    assert.equal(session.calls.sendUserMessage.length, 1, "idle 分支：完成通知后面排一条 steer（reservation 建立）");

    session.handlers.get("agent_end")({});
    assert.equal(session.calls.sendUserMessage.length, 2,
      "agent_end 时 isPending() 仍为 true ⇒ 补排一次 steer（修前 isPending 生产面零调用者 ⇒ 这里永远只有 1 条）");
    assert.deepEqual(session.calls.sendUserMessage[1], { content: PARENT_WAKE_TEXT, options: { deliverAs: "steer" } },
      "补排走同一个投递口与同一条提示文本");

    // 有界：同一个 reservation 只补一次（否则每个 agent_end 都再排一条）
    session.handlers.get("agent_end")({});
    assert.equal(session.calls.sendUserMessage.length, 2, "有界：同一个 reservation 只补一次");

    // agent_start 才算「换来了这一轮」⇒ 清位，之后 agent_end 不再补
    session.handlers.get("agent_start")({});
    session.handlers.get("agent_end")({});
    assert.equal(session.calls.sendUserMessage.length, 2, "欠账结清之后不许再补");

    // ② `session_start` 补偿（/reload 窗口）：同一个 sessionManager + 同一个 sessionId，
    //    旧实例排的 steer 没换来一轮就被 reload 打断 ⇒ 新实例的 session_start 用**新 pi** 补排。
    const manager = { getSessionId: () => reloadSession };
    const before = startSession(extension, { sessionId: reloadSession, sessionManager: manager });
    await dispatchAndSettle(extension, before, { task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2 });
    assert.equal(before.calls.sendUserMessage.length, 1);

    const after = startSession(extension, { sessionId: reloadSession, sessionManager: manager });
    assert.equal(after.calls.sendUserMessage.length, 1,
      "session_start 也要消费 isPending()：reload 窗口里欠着的那一轮由新实例补排（且用的是新 pi）");
    assert.equal(before.calls.sendUserMessage.length, 1, "旧实例不能再被用来投递（它的 pi 已经失效）");
  } finally {
    sessionHandles.delete(agentEndSession);
    sessionHandles.delete(reloadSession);
    env.restore();
  }
});

test("#659 第5格：getSessionId() 真抛异常 ⇒ 仍是 no-owner，但盘上带根因（ownerSessionError / notifyError）", async () => {
  const env = await offlineRunEnv();
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionDir = await tempDir("erix-run-659-owner-throw-");
  const throwingSession = "659-owner-throw";
  try {
    const extension = await loadExtensionModule();

    // 会话正常启动（session_start 里 getSessionId 还能用），之后派工那一刻才真抛
    const session = startSession(extension, { sessionId: throwingSession });
    session.ctx.sessionManager.getSessionId = () => { throw new Error("session manager exploded"); };
    const { job } = await dispatchAndSettle(extension, session, {
      task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2,
    });

    assert.equal(jobView(job).delivery, "no-owner", "拿不到会话身份就是 no-owner（不猜目标）");
    assert.match(jobView(job).ownerSessionError ?? "", /session manager exploded/u,
      "真异常的原文要进 ownerSessionError（以前 `catch { return undefined }` 把它吃掉了）");
    assert.match(jobView(job).notifyError ?? "", /session manager exploded/u,
      "no-owner 的根因也要进 notifyError（否则盘上只有一句 no-owner，没有任何解释字段）");
    const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: job.runId }), "utf8"));
    assert.equal(disk.delivery, "no-owner");
    assert.match(disk.ownerSessionError ?? "", /session manager exploded/u, "status.json 上读得到根因");
    assert.match(disk.notifyError ?? "", /session manager exploded/u);

    // 对照：**正常缺失**（宿主没给 sessionManager）不是异常 ⇒ 不留假根因
    const anonymous = startSession(extension, { sessionId: "" });
    anonymous.ctx.sessionManager = undefined;
    const normal = await dispatchAndSettle(extension, anonymous, {
      task: "t", cwd: sessionDir, sessionDir, async: true, maxRounds: 2,
    });
    assert.equal(jobView(normal.job).delivery, "no-owner");
    assert.equal(jobView(normal.job).ownerSessionError, null, "没有异常就不许编一条根因");
    assert.equal(jobView(normal.job).notifyError, null);
  } finally {
    sessionHandles.delete(throwingSession);
    env.restore();
  }
});

test("#654 缺陷2：未终局时 delivery / notifyTargetSessionId / notifyError 恒在场（null），取值域只有五个", async () => {
  assert.deepEqual([...jobsApi.DELIVERY_VALUES], ["sent", "deduped", "failed", "orphaned", "no-owner"],
    "投递事实的取值域是契约（README 同口径）");

  const sessionDir = await tempDir("erix-run-654-preterminal-");
  const job = gatedJob();
  const { runtime, registry } = await makeRuntime({ job: job.job, sent: [] });
  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true });

  const running = jobView(registry.get(handle.runId));
  for (const field of ["delivery", "notifyTargetSessionId", "notifyError", "ownerSessionId", "deduped",
    "ownerSessionError", "notifyRetries", "deliveryNote", "resume"]) {
    assert.ok(field in running, `${field} 必须恒在场（查询侧不必分两种形状解析）`);
  }
  assert.equal(running.delivery, null, "还没投递就给 null（不编一个 sent）");
  assert.equal(running.notifyTargetSessionId, null);
  assert.equal(running.notifyError, null);
  assert.equal(running.ownerSessionId, null);
  assert.equal(running.deduped, 0);
  assert.equal(running.ownerSessionError, null, "没有真异常就是 null（不编根因）");
  assert.equal(running.notifyRetries, 0, "还没排过重试");
  assert.equal(running.deliveryNote, null, "还没投递 = 没有诊断句（#665：null 也是恒在场的事实，不是缺键）");
  assert.equal(running.resume, null, "还没终局 = 还没有坐标事实（不是「不能续跑」，那是 resumable 的事）");

  job.release();
  await waitUntil(() => registry.get(handle.runId).status === "completed");
});

test("#654 缺陷2（顺序坑）：投递事实必须**先产生再落盘**——status.json 上读得到 delivery / notifyTargetSessionId", async () => {
  const sessionDir = await tempDir("erix-run-654-order-");
  const sent = [];
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  const handleOfOwner = { deliver: () => true };
  sessionHandles.set("654-order-sess", handleOfOwner);
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-654-order-home-"),
    registry: createAsyncJobRegistry(),
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    runJob: async () => ({ ...P_OK }),
    // 只收下「投递口拿到的句柄」：断言「拿到的是 owner 会话的句柄」这一件事
    notify: (runJob, content, options) => {
      sent.push(options.session);
      return "sent";
    },
  });

  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true }, { sessionId: "654-order-sess" });
  await waitUntil(() => runtime.registry.get(handle.runId).status === "completed");

  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId: handle.runId }), "utf8"));
  assert.equal(disk.delivery, "sent",
    "先落盘后投递会让这里永远是 null（缺陷 2 的顺序坑：只加字段不调顺序等于没修）");
  assert.equal(disk.notifyTargetSessionId, "654-order-sess");
  assert.equal(sent.length, 1);
  assert.equal(sent[0], handleOfOwner, "投递口拿到的必须是 **owner 会话的** 句柄");
});

test("#654 缺陷3：投递失败不再被记成「已投递」——false / 抛异常都记 failed，且去重位没被锁死", async () => {
  const sessionDir = await tempDir("erix-run-654-failed-");
  const attempts = [];
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("654-fail-sess", { deliver: () => true });
  const registry = createAsyncJobRegistry();
  const sendRegistry = createCompletionSendRegistry();
  const runtime = createAsyncRuntime({
    home: await tempDir("erix-run-654-failed-home-"),
    registry,
    sendRegistry,
    sessionHandles,
    runJob: async () => ({ ...P_OK }),
    notify: (runJob, content, options) => {
      attempts.push(options.session);
      if (attempts.length === 1) return false;                     // 宿主显式拒绝
      if (attempts.length === 2) throw new Error("host exploded");  // 调用抛异常
      return "sent";
    },
  });

  const { handle } = runtime.start({ task: "t", cwd: sessionDir, sessionDir, async: true }, { sessionId: "654-fail-sess" });
  await waitUntil(() => registry.get(handle.runId).status === "completed");
  const job = registry.get(handle.runId);
  assert.equal(jobView(job).delivery, "failed", "显式 false 不能记成已投递");

  // 旧代码在这里就锁死了（`notify(...) !== false` ⇒ `claim.settle(true)`），下面两次都只会是 deduped。
  assert.equal(runtime.notifySettled(job).delivery, "failed", "抛异常也要记 failed");
  assert.match(jobView(job).notifyError ?? "", /host exploded/u, "失败原因要可机读（进 status.json）");

  assert.equal(runtime.notifySettled(job).delivery, "sent");
  assert.equal(attempts.length, 3, "三次都真的调了投递口（失败没有被记成已投递）");
  assert.equal(jobView(job).notifyError, null, "成功之后不该留着上一次的错误");

  const dedupedAgain = runtime.notifySettled(job);
  assert.equal(dedupedAgain.deduped, true, "投成功之后才允许去重");
  assert.equal(jobView(job).delivery, "sent", "去重不能把「已经投出去」改写成 deduped");
  assert.equal(jobView(job).deduped, 1);
  assert.equal(attempts.length, 3, "deduped 不再调投递口");
});

// ---------------------------------------------------------------------------
// issue #665：投递失败在会话面**完全静默** —— 把 delivery 诊断写进调用方会读的文案。
//
// 现场：投递事实（`delivery` / `notifyError` / `notifyRetries` / `ownerSessionError`）早就落在
// `jobView` / `status.json` 上（#654 缺陷 2），但**会话面一句都没有**：`failed` / `orphaned` /
// `no-owner` 三态刻意不投（或投不出去），于是通知正文里那行 `[erix_run …]` 根本没送到过，故障只能靠
// 读盘反推。这一节钉住的是**文案**那一面（不是再加字段）：只要 `delivery` 不是 `sent`，调用方
// （`action:"status"` / `action:"result"` 的返回文本）就必须读到一句解释；`sent` 时一句都不许加。
//
// 四处断言各自对应一条变异：把某个分支改回「静默」⇒ 点名的那条变红；把「正文与整句分开存」改回
// 「从上一版文案里猜 marker 边界」⇒ 最后那条「只留最后一条」与 #670 第 1 格（正文含 `delivery:`）变红。
// ---------------------------------------------------------------------------

/** 文本面里的投递诊断行（`delivery:` 开头）；正常路径应当是空数组。 */
function deliveryLines(text) {
  return text.split("\n").filter((line) => line.startsWith("delivery:"));
}

/** 一条 job 走完（含用尽三档重试）的 runtime；`notify` 决定投递事实，时钟是假的（不真等 45s）。 */
async function deliveryRuntime({ prefix, sessionId, sessionOwnerError, notify, sessionHandles = jobsApi.createSessionHandleRegistry() }) {
  const clock = fakeClock();
  const sessionDir = await tempDir(`${prefix}-`);
  const registry = createAsyncJobRegistry();
  const runtime = createAsyncRuntime({
    home: await tempDir(`${prefix}-home-`),
    registry,
    sendRegistry: createCompletionSendRegistry(),
    sessionHandles,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    runJob: async () => ({ ...P_OK }),
    notify,
  });
  const { handle } = runtime.start(
    { task: "t", cwd: sessionDir, sessionDir, async: true },
    { ...(sessionId === undefined ? {} : { sessionId }), ...(sessionOwnerError === undefined ? {} : { sessionOwnerError }) },
  );
  await waitUntil(() => registry.get(handle.runId).status === "completed", { label: `${prefix} completed` });
  return { clock, runtime, registry, sessionDir, runId: handle.runId };
}

test("#665：投递失败（failed）⇒ 文案里带 notifyError 根因与已重试次数", async () => {
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("665-failed", { deliver: () => true });
  const { clock, runtime, runId } = await deliveryRuntime({
    prefix: "erix-run-665-failed",
    sessionId: "665-failed",
    sessionHandles,
    notify: () => ({ delivery: "failed", error: "宿主一直在拒（isIdle=false）" }),
  });
  // 三档重试走完（用尽）：首次 + 三档 = 4 次尝试，notifyRetries 停在 3
  for (let index = 0; index < NOTIFY_RETRY_DELAYS_MS.length; index += 1) {
    assert.equal(clock.tick(), true, `第 ${index + 1} 档重试必须排上`);
  }
  const view = runtime.act({ action: "result", runId }).view;
  assert.equal(view.delivery, "failed");
  assert.equal(view.notifyRetries, NOTIFY_RETRY_DELAYS_MS.length);

  const lines = deliveryLines(textOf(formatAsyncResult(runtime.act({ action: "result", runId }))));
  assert.equal(lines.length, 1, `failed 必须有一句解释（且只有一句），实测 ${JSON.stringify(lines)}`);
  assert.match(lines[0], /^delivery: failed \(/u, "句首是 marker + 取值，机器也认得出");
  assert.match(lines[0], /宿主一直在拒/u, "根因（notifyError）要进文案——调用方读的是这一句，不是盘");
  assert.match(lines[0], /已重试 3 次/u, "重试次数要与 notifyRetries 对上");

  // `status` 与 `result` 共用同一处拼装（不是两套文案）
  const statusText = textOf(formatAsyncResult(runtime.act({ action: "status", runId })));
  assert.deepEqual(deliveryLines(statusText), lines, "action:\"status\" 与 action:\"result\" 是同一句");
});

test("#665：owner 句柄查不到（orphaned）⇒ 文案说清机制并点名本该投给谁（#800 判据 4：不断言会话不存在）", async () => {
  let attempts = 0;
  // 句柄表里**没有** owner：会话关了 / 扩展实例换了（#654 缺陷 1 的 orphaned 那一档）
  const { runtime, sessionDir, runId } = await deliveryRuntime({
    prefix: "erix-run-665-orphaned",
    sessionId: "665-gone",
    notify: () => { attempts += 1; return "sent"; },
  });
  assert.equal(attempts, 0, "查不到 owner 的句柄就不投（不猜一个存活会话）");

  const view = runtime.act({ action: "status", runId }).view;
  assert.equal(view.delivery, "orphaned");
  const lines = deliveryLines(textOf(formatAsyncResult(runtime.act({ action: "status", runId }))));
  assert.equal(lines.length, 1, `orphaned 必须有一句解释（且只有一句），实测 ${JSON.stringify(lines)}`);
  assert.match(lines[0], /^delivery: orphaned \(/u);
  assert.match(lines[0], /665-gone/u, "要点名**本来该投给**哪个会话");
  // 判据 4（issue #800）：这句要说**机制**（句柄查不到）并交代「会话可能只是换了实例、稍后会回来」，
  // 不许断言 owner 会话不存在 —— 那正是与同文件机制注释（「会话关了 / 扩展实例换了」）互相矛盾的地方。
  assert.match(lines[0], /句柄查不到/u, "要说「句柄查不到」这个机制，不是笼统的「没投出去」");
  assert.match(lines[0], /扩展实例换了/u, "要说出「可能只是实例换了」这个成因（否则读的人只会去查会话在不在）");
  assert.match(lines[0], /补投/u, "要交代 owner 以同一个 sessionId 回来后会发生什么（恢复回路的存在也是事实）");
  assert.doesNotMatch(lines[0], /已不在/u,
    "不许写「owner 会话已不在」：同 id 双实例时那句话是假的（现场：同一 owner 三次全 orphaned 而会话一直在跑轮）");

  // 盘上那一句与文本面逐字相同（同一处拼装：只读 status.json 的会话读到的是同一句人话）
  const disk = JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8"));
  assert.equal(disk.deliveryNote, lines[0], "status.json 上的诊断句与文本面必须逐字同源");
});

test("#665：派工时拿不到会话身份（no-owner）⇒ 文案带 ownerSessionError 根因", async () => {
  const rootCause = "sessionManager 已失效：Do not use a captured pi after reload";
  const withError = await deliveryRuntime({
    prefix: "erix-run-665-no-owner-err",
    sessionId: undefined,
    sessionOwnerError: rootCause,
    notify: () => "no-owner",
  });
  const view = withError.runtime.act({ action: "result", runId: withError.runId }).view;
  assert.equal(view.delivery, "no-owner");
  const lines = deliveryLines(textOf(formatAsyncResult(withError.runtime.act({ action: "result", runId: withError.runId }))));
  assert.equal(lines.length, 1, `no-owner 必须有一句解释（且只有一句），实测 ${JSON.stringify(lines)}`);
  assert.match(lines[0], /^delivery: no-owner \(/u);
  assert.match(lines[0], /ownerSessionError=/u, "必须点名根因字段（不是一句没有出处的「没有会话身份」）");
  assert.match(lines[0], /Do not use a captured pi/u, "根因原文要进文案");

  // 没有真异常时也不许留一个空解释：说清「就是宿主没给 sessionId」，而不是编一个根因
  const noError = await deliveryRuntime({
    prefix: "erix-run-665-no-owner-plain",
    sessionId: undefined,
    notify: () => "no-owner",
  });
  const plainLines = deliveryLines(textOf(formatAsyncResult(noError.runtime.act({ action: "status", runId: noError.runId }))));
  assert.equal(plainLines.length, 1);
  assert.match(plainLines[0], /ownerSessionError=null/u, "没有真异常就明说 null，不编根因");
});

test("#665：投成功（sent）⇒ 文案里一句投递诊断都没有（正常路径不贴噪音）", async () => {
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("665-sent", { deliver: () => true });
  const { runtime, runId } = await deliveryRuntime({
    prefix: "erix-run-665-sent",
    sessionId: "665-sent",
    sessionHandles,
    notify: () => "sent",
  });

  const view = runtime.act({ action: "result", runId }).view;
  assert.equal(view.delivery, "sent");
  assert.equal(view.deliveryNote, null, "sent 时那句人话是 null（不是「delivery: sent」这种噪音）");
  for (const action of ["status", "result"]) {
    const text = textOf(formatAsyncResult(runtime.act({ action, runId })));
    assert.deepEqual(deliveryLines(text), [], `action:"${action}" 的正常路径不许出现投递诊断，实测 ${JSON.stringify(deliveryLines(text))}`);
    assert.doesNotMatch(text, /delivery:/u, "连 marker 都不许出现");
  }
});

test("#665：重试三档后文案只保留最后一条诊断（原位替换，不累积）", async () => {
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("665-accumulate", { deliver: () => true });
  let attempt = 0;
  const { clock, runtime, registry, runId } = await deliveryRuntime({
    prefix: "erix-run-665-accumulate",
    sessionId: "665-accumulate",
    sessionHandles,
    // 每次尝试给一条**不同**的根因：留下的必须是最后那条，不是第一条
    notify: () => { attempt += 1; return { delivery: "failed", error: `第 ${attempt} 次被拒` }; },
  });
  for (let index = 0; index < NOTIFY_RETRY_DELAYS_MS.length; index += 1) {
    assert.equal(clock.tick(), true, `第 ${index + 1} 档重试必须排上`);
  }
  assert.equal(attempt, NOTIFY_RETRY_DELAYS_MS.length + 1, "首次 + 三档 = 4 次尝试");

  const note = jobView(registry.get(runId)).deliveryNote;
  assert.equal((note.match(/delivery:/gu) ?? []).length, 1, `诊断不许累积，实测 ${JSON.stringify(note)}`);
  assert.match(note, /第 4 次被拒/u, "留下的必须是**最后**一条根因（不是第一次那条）");
  assert.match(note, /已重试 3 次/u, "重试次数是历史事实，跟着刷新");

  const lines = deliveryLines(textOf(formatAsyncResult(runtime.act({ action: "result", runId }))));
  assert.equal(lines.length, 1, `文本面也只许有一句，实测 ${JSON.stringify(lines)}`);
  assert.equal(lines[0], note, "文本面与视图是同一句（同一处拼装）");
});

test("#670 第1格：根因正文里含 `delivery:` ⇒ 四档（首次 + 三档重试）之后仍只有一句诊断且正文逐字完整", async () => {
  // 根因是**外部文本**：`notifyError` 原样接受宿主/投递口给的错误串，`Error.message` 什么都可能有。
  // 修前 `withDeliveryNote` 用 `lastIndexOf("delivery:")` 从上一版文案里猜边界 ⇒ 命中正文里这个，
  // 每档重试多嵌一层前缀、尾部逐档截断（三档重试 = 三重前缀）。
  const hostError = "delivery: late";
  const sessionHandles = jobsApi.createSessionHandleRegistry();
  sessionHandles.set("670-marker", { deliver: () => true });
  let attempt = 0;
  const { clock, runtime, registry, runId } = await deliveryRuntime({
    prefix: "erix-run-670-marker",
    sessionId: "670-marker",
    sessionHandles,
    notify: () => {
      attempt += 1;
      return { delivery: "failed", error: `${hostError}（第 ${attempt} 次）` };
    },
  });
  for (let index = 0; index < NOTIFY_RETRY_DELAYS_MS.length; index += 1) {
    assert.equal(clock.tick(), true, `第 ${index + 1} 档重试必须排上`);
  }
  assert.equal(attempt, NOTIFY_RETRY_DELAYS_MS.length + 1, "首次 + 三档 = 4 次尝试");

  const note = jobView(registry.get(runId)).deliveryNote;
  // 逐字：一个 marker + 一句诊断。正文里的 `delivery:` 是**正文的一部分**，不是第二句的边界。
  assert.equal(note, `delivery: failed (${hostError}（第 4 次）, 已重试 3 次)`,
    `诊断只许一句且正文逐字完整（不许嵌套/截断），实测 ${JSON.stringify(note)}`);
  assert.equal((note.match(/failed \(/gu) ?? []).length, 1, `不许嵌套，实测 ${JSON.stringify(note)}`);
  assert.equal(note.endsWith("已重试 3 次)"), true, `结尾不许被截断，实测 ${JSON.stringify(note)}`);

  const lines = deliveryLines(textOf(formatAsyncResult(runtime.act({ action: "result", runId }))));
  assert.deepEqual(lines, [note], "文本面也只许有这一句，且与视图逐字同源（同一处拼装）");
});

// ---------------------------------------------------------------------------
// issue #875（S1）：向 pi-web 申报会话活性 —— **接线面**
//
// `test/examples/erix-run-liveness.test.js` 钉的是 `erix-run-liveness.js` 自己的形状（假 registry、
// 降级路径、`sessionHasLiveWork` 的判据）。这一节钉的是 `erix-run.ts` 的**接线**：
//   · `session_start` 有没有真的去注册（拆掉 `liveness = registerSessionLiveness({...})` ⇒ 接线1 红）；
//   · `isActive` 有没有真的读那张进程级 job 表、并按会话筛（接线2）；
//   · `session_shutdown` 有没有真的放掉、且**不分 reason**（拆掉 `liveness?.release()` ⇒ 接线3 红）。
// 拿的是真 factory + 真 handler（`loadExtensionModule` / `startSession` / `fakeCtx` 都是本文件原有的，
// 不重写装载器），所以「接线本身」是判据，不是模块单测的复述。
//
// ⚠ 假 registry 必须在 `startSession` **之前**挂上（注册发生在 `session_start` 那一刻），
//   并且每格 `finally` 删掉那个 `Symbol.for` 键 —— 否则这张假表会漏给同进程的其它测试文件。
// ---------------------------------------------------------------------------

/**
 * 宿主那张表的键。**故意写字面而不是 import 生产码的常量**：生产码把键改一个字，
 * 就等于另开一张表（宿主读不到我们），这一节的格子必须当场红，而不是跟着改一起绿。
 */
const LIVENESS_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");
const LIVENESS_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 接线面用的假 registry：校验与簿记口径**逐条照抄 pi-web 0.13.0 `lib/session-liveness.ts`**
 * （完整对照表见 `test/examples/erix-run-liveness.test.js` 的 `createFakeHostRegistry`；两份是同一个口径，
 * 各文件自带一份是为了测试文件之间不互相 import）。
 * @returns {{registry:object, rows:()=>object[], rowFor:(sessionId:string)=>object|undefined}}
 */
function createLivenessHost() {
  /** @type {Map<symbol, object>} */
  const providers = new Map();
  const registry = {
    version: 1,
    register(provider) {
      if (!provider || typeof provider !== "object") throw new Error("Session liveness provider must be an object");
      if (typeof provider.name !== "string" || !LIVENESS_NAME_PATTERN.test(provider.name)) {
        throw new Error("Session liveness provider name must match ^[A-Za-z0-9_-]{1,64}$");
      }
      if (typeof provider.sessionId !== "string" || provider.sessionId.trim().length === 0) {
        throw new Error("Session liveness provider sessionId must be a non-empty string");
      }
      if (provider.sessionFile !== undefined
        && (typeof provider.sessionFile !== "string" || provider.sessionFile.trim().length === 0)) {
        throw new Error("Session liveness provider sessionFile must be a non-empty string");
      }
      if (typeof provider.isActive !== "function") throw new Error("Session liveness provider isActive must be a function");
      const token = Symbol(provider.name);
      providers.set(token, provider);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        providers.delete(token);
      };
    },
    hasActiveProvider(session) {
      const identities = new Set([session.sessionId, session.sessionFile].filter((value) => Boolean(value)));
      for (const provider of providers.values()) {
        if (!identities.has(provider.sessionId) && (!provider.sessionFile || !identities.has(provider.sessionFile))) continue;
        try {
          const active = provider.isActive();
          if (typeof active !== "boolean") throw new Error("isActive() must return a boolean");
          if (active) return true;
        } catch {
          return true;   // 宿主原文：provider 抛错 ⇒ fail-safe 保留会话
        }
      }
      return false;
    },
    list: () => [...providers.values()],
  };
  return {
    registry,
    rows: () => registry.list(),
    rowFor: (sessionId) => registry.list().find((row) => row.sessionId === sessionId),
  };
}

/** 把假表挂到 globalThis（`startSession` 之前），返回还原函数。 */
function installLivenessHost() {
  const had = LIVENESS_KEY in globalThis;
  const before = globalThis[LIVENESS_KEY];
  const host = createLivenessHost();
  globalThis[LIVENESS_KEY] = host.registry;
  return { host, uninstall: () => { if (had) globalThis[LIVENESS_KEY] = before; else delete globalThis[LIVENESS_KEY]; } };
}

test("#875 接线1：装了宿主之后 session_start 就注册上 lease（name:\"erix-run\"、sessionId:\"875-A\"），此时没有在飞的 job ⇒ isActive() 为 false", async () => {
  const { host, uninstall } = installLivenessHost();
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionA = "875-A";
  let a;
  try {
    const extension = await loadExtensionModule();
    a = startSession(extension, { sessionId: sessionA });
    const rows = host.rows();
    assert.equal(rows.length, 1, `宿主表里必须恰好一条 erix-run 的 lease，实测 ${JSON.stringify(rows.map((row) => `${row.name}/${row.sessionId}`))}`);
    assert.equal(rows[0].name, "erix-run", "provider 名字面（拆掉注册接线这一条就红）");
    assert.equal(rows[0].sessionId, sessionA, "绑的是派工会话那个 id，不是「最后一个启动的会话」");
    assert.equal(rows[0].isActive(), false, "刚开完会话、没有在飞的 job ⇒ 必须报 false（谎报活性 = 这个会话永不回收）");
    assert.equal(host.registry.hasActiveProvider({ sessionId: sessionA }), false,
      "宿主的空闲回收判据按同一口径问出 false（这条 lease 现在挡不住回收）");
  } finally {
    a?.handlers.get("session_shutdown")?.({ reason: "quit" });
    uninstall();
    sessionHandles.delete(sessionA);
  }
});

test("#875 接线2：A 派一条永不 settle 的 job ⇒ A 的 isActive() 转 true；同时新开的空会话 B 仍是 false（判据按会话，不按进程）", async () => {
  const { host, uninstall } = installLivenessHost();
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionA = "875-A";
  const sessionB = "875-B";
  const sessionDir = await tempDir("erix-run-875-wire-");
  const gated = gatedJob();
  // **同一张进程级 job 表**：`erix-run.ts` 的 runtime 用的就是 `globalAsyncJobRegistry()`，
  // 这里拿同一个注册表建一个注入过 `runJob` 的 runtime，于是那条 job 是**真 job**（真 `start()`、
  // 真 `status:"running"`、真定时器），而扩展的 `isActive` 闭包读到的正是同一张 `jobs` Map。
  const registry = jobsApi.globalAsyncJobRegistry();
  const before = [...registry.jobs.keys()];
  const jobRuntime = createAsyncRuntime({
    home: await tempDir("erix-run-875-wire-home-"),
    registry,
    sendRegistry: createCompletionSendRegistry(),
    // 永不 settle：`isActive` 只能从「还在 ACTIVE_JOB_STATUSES 里」这件事判断（不是从终局判断）
    runJob: gated.job,
    notify: () => "sent",
  });
  let a;
  let b;
  try {
    const extension = await loadExtensionModule();
    a = startSession(extension, { sessionId: sessionA });
    const rowA = host.rowFor(sessionA);
    assert.notEqual(rowA, undefined, "前置：A 的 lease 必须在表里");
    assert.equal(rowA.isActive(), false, "派工之前不许谎报活性");

    const started = jobRuntime.start(
      { task: "t", cwd: sessionDir, sessionDir, async: true, timeoutMs: core.MIN_TIMEOUT_MS },
      { sessionId: sessionA },
    );
    const job = registry.get(started.handle.runId);
    assert.ok(["queued", "running"].includes(job.status), `前置：job 必须真的在飞，实测 ${job?.status}`);
    assert.equal(rowA.isActive(), true,
      "A 名下有在飞的 job ⇒ isActive 必须转 true（这就是替它挡下宿主空闲回收的那一句）");

    // B 在 A 有活的时候才开：进程里有活，但**不是 B 的活**
    b = startSession(extension, { sessionId: sessionB });
    const rowB = host.rowFor(sessionB);
    assert.notEqual(rowB, undefined, "每个会话各一条 lease（不许共用一条）");
    assert.equal(rowB.isActive(), false,
      "B 是空会话：拿「进程里有活」当判据 ⇒ N 个会话全都永不回收（本格钉的就是这个）");
    assert.equal(rowA.isActive(), true, "A 那条不受 B 的存在影响");
    assert.equal(host.registry.hasActiveProvider({ sessionId: sessionB }), false,
      "宿主去回收 B 时，这一条 lease 不许把它算成有活");
    assert.equal(host.registry.hasActiveProvider({ sessionId: sessionA }), true,
      "宿主去回收 A 时必须问出「有活」⇒ 不回收（这就是本单要修的那件事）");
  } finally {
    // 收口：先放 lease（证明摘 lease 与清 job 是两件事），再清 job 与句柄
    a?.handlers.get("session_shutdown")?.({ reason: "quit" });
    b?.handlers.get("session_shutdown")?.({ reason: "quit" });
    uninstall();
    jobRuntime.shutdown(sessionA);
    gated.release();
    for (const runId of [...registry.jobs.keys()]) {
      if (!before.includes(runId) && registry.get(runId)?.ownerSessionId === sessionA) registry.delete(runId);
    }
    sessionHandles.delete(sessionA);
    sessionHandles.delete(sessionB);
  }
});

test("#875 接线3：session_shutdown 不分 reason 一律放 lease —— reload 与 quit 各一次之后表里都查不到，且重复调用不抛", async () => {
  const { host, uninstall } = installLivenessHost();
  const sessionHandles = jobsApi.globalSessionHandleRegistry();
  const sessionC = "875-C";
  const sessionD = "875-D";
  let c;
  let d;
  try {
    const extension = await loadExtensionModule();
    c = startSession(extension, { sessionId: sessionC });
    d = startSession(extension, { sessionId: sessionD });
    assert.notEqual(host.rowFor(sessionC), undefined, "前置：C 的 lease 在表里（拆掉注册接线这里先红）");
    assert.notEqual(host.rowFor(sessionD), undefined, "前置：D 的 lease 在表里");

    // `reload` 也必须放：句柄表**故意**保留（避免假 orphaned 窗口），lease 不能保留 ——
    // 宿主按 `Symbol(name)` 键存 provider，旧实例不放就永久漏一条捕获了失效 `ctx` 的 `isActive`，
    // 而宿主侧 `isActive` 抛错是 fail-safe **保留会话** ⇒ 这个会话从此永不被回收。
    c.handlers.get("session_shutdown")({ reason: "reload" });
    assert.equal(host.rowFor(sessionC), undefined,
      "reload 之后必须查不到 C 这一条（拆掉 session_shutdown 里的 liveness?.release() 就是这一条红）");
    assert.notEqual(host.rowFor(sessionD), undefined, "C 走了不许把 D 的 lease 一起放掉（lease 绑单次注册）");

    c.handlers.get("session_shutdown")({ reason: "quit" });
    assert.equal(host.rowFor(sessionC), undefined, "quit 同样查不到（同一个实例再走一次也不许重新注册）");
    assert.doesNotThrow(() => c.handlers.get("session_shutdown")({ reason: "quit" }), "重复调用必须安静");

    d.handlers.get("session_shutdown")({ reason: "quit" });
    assert.equal(host.rowFor(sessionD), undefined, "quit 也要放");
    assert.deepEqual(host.rows(), [], "两个会话都走完 ⇒ 表里一条都不许剩（漏一条 = 那个会话永不回收）");
  } finally {
    uninstall();
    sessionHandles.delete(sessionC);
    sessionHandles.delete(sessionD);
  }
});

// ---------------------------------------------------------------------------
// feat-261204-05 ②③（引擎 0.34 issue #881）：`diagnostics.deliverableBlind` 与**合成一份**后的
// `diagnostics.persistenceErrors` 的异步面同形。两份事实都住在 `diagnostics` 整块里 ⇒
// 不新增顶层同步字段，`UNPROJECTED_SYNC_FIELDS` 对新字段仍然恒空（#276 那条性质继续成立）。
// ---------------------------------------------------------------------------

test("feat-261204-05 ②③：deliverableBlind 与合并后的持久化账单在三处异步面同形，且不新增顶层字段", async () => {
  const diagnostics = {
    observerErrors: { count: 0, samples: [] },
    model: "slot-model",
    deliverableBlind: {
      count: 1, observed: true, source: "onEvent:deliverable_blind",
      execWriteCount: 2, execWriteUnresolvedCount: 1,
    },
    persistenceErrors: {
      count: 3,
      samples: [
        { channel: "unpersisted", message: "disk full", kind: "transcript", port: "store", operation: "append", repeat: 3 },
        { channel: "judgeLog", message: "judge.log down" },
        { channel: "onPersistenceError", message: "store threw" },
      ],
    },
  };
  const { runtime, runId, sessionDir } = await settledRun({
    payload: { ...P_OK, diagnostics },
    prefix: "erix-run-261204-blind",
  });
  const places = {
    "action:result": runtime.act({ action: "result", runId }).view,
    "action:status": runtime.act({ action: "status", runId }).view,
    "status.json": JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8")),
  };
  for (const [label, view] of Object.entries(places)) {
    assert.deepEqual(view.diagnostics.deliverableBlind, diagnostics.deliverableBlind,
      `${label}: 判据判盲账必须整块同形（含 execWriteCount / execWriteUnresolvedCount）`);
    assert.deepEqual(view.diagnostics.persistenceErrors, diagnostics.persistenceErrors,
      `${label}: 合并后的账单不许在投影时被拆开或丢条目`);
    assert.deepEqual(view.diagnostics.persistenceErrors.samples.map((sample) => sample.channel),
      ["unpersisted", "judgeLog", "onPersistenceError"],
      `${label}: 本层两条 channel 记录在异步面同样一条不少`);
    assert.deepEqual(view.diagnostics.persistenceErrors.samples[0].repeat, 3, `${label}: repeat 是「发生几次」的账，不许丢`);
  }
  assert.deepEqual(missingSyncFields({ ...P_OK, diagnostics }, places["action:result"]), [],
    "两份事实都在 diagnostics 里 ⇒ 同步载荷对异步面仍然一个键也不缺");

  const text = textOf(formatAsyncResult(runtime.act({ action: "result", runId })));
  assert.match(text, /deliverableBlind=1/u, "异步 [diagnostics] 行要与同步面同形");
  assert.match(text, /execWriteCount=2\/execWriteUnresolvedCount=1/u, "异步文本面也要带那两个计数");
  assert.match(text, /交付物判据这次判不了/u);
  assert.match(text, /persistenceErrors=3/u);

  // 字段表口径：没新增顶层字段 ⇒ #276 的「未投影字段恒空」看守对新事实同样成立。
  assert.deepEqual([...jobsApi.UNPROJECTED_SYNC_FIELDS], [], "M2 之后未投影字段仍须恒空");
  assert.equal(jobsApi.SYNC_RESULT_FIELDS.includes("deliverableBlind"), false,
    "deliverableBlind 住在 diagnostics 里，不是顶层同步字段");
});

// ---------------------------------------------------------------------------
// feat-261204-05 ⑤（0.36 #1074）：`diagnostics.engineFailure`（引擎失败预算账）走 `diagnostics`
// **整块投影**进三处异步面，**不新增顶层同步字段** ⇒ #276 的「未投影字段恒空」看守继续成立。
// ---------------------------------------------------------------------------

test("feat-261204-05 ⑤：engineFailure 在三处异步面同形，不新增顶层字段（#276 字段表恒空）", async () => {
  const engineFailure = {
    code: "summarizer_timeout", kind: "timeout", budgetMs: 30_000, spentMs: 29_811,
    timeoutMs: 12_411, perCallTimeoutMs: 12_411, attempts: 2,
  };
  const diagnostics = {
    observerErrors: { count: 0, samples: [] },
    model: "slot-model",
    engineFailure,
  };
  const { runtime, runId, sessionDir } = await settledRun({
    payload: { ...P_OK, ok: false, termination: { reason: "failed", detail: "summarizer failed", errorCode: "summarizer_failed" }, diagnostics },
    prefix: "erix-run-261204-enginefailure",
    outcome: "failed",
  });
  const places = {
    "action:result": runtime.act({ action: "result", runId }).view,
    "action:status": runtime.act({ action: "status", runId }).view,
    "status.json": JSON.parse(readFileSync(statusFilePath({ sessionDir, runId }), "utf8")),
  };
  for (const [label, view] of Object.entries(places)) {
    assert.deepEqual(view.diagnostics.engineFailure, engineFailure,
      `${label}: engineFailure 必须整块同形（逐键，缺席键不出现）`);
    assert.equal("timeoutMs" in view.diagnostics.engineFailure, true);
  }
  assert.deepEqual(missingSyncFields({ ...P_OK, ok: false, termination: { reason: "failed" }, diagnostics }, places["action:result"]), [],
    "engineFailure 住在 diagnostics 里 ⇒ 同步载荷对异步面仍然一个键也不缺");

  const text = textOf(formatAsyncResult(runtime.act({ action: "result", runId })));
  assert.match(text, /↳ 引擎失败事实：code=summarizer_timeout kind=timeout budgetMs=30000 spentMs=29811 timeoutMs=12411 perCallTimeoutMs=12411 attempts=2/u,
    `异步文本面要与同步面逐字同形，实测：${text}`);

  // 字段表口径：没新增顶层字段 ⇒ 「未投影字段恒空」对新事实继续成立；engineFailure 不是顶层同步字段。
  assert.deepEqual([...jobsApi.UNPROJECTED_SYNC_FIELDS], [], "engineFailure 之后未投影字段仍须恒空");
  assert.equal(jobsApi.SYNC_RESULT_FIELDS.includes("engineFailure"), false,
    "engineFailure 住在 diagnostics 里，不是顶层同步字段");
});
