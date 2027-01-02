// @ts-check
// issue #1257（store v2 阶段 2-b）：引擎把 run state 里的**不可重算事实**双写进 `events` 通道，
// 续跑读「快照 **OR** 事件」。设计：`docs/design/2026-12-27-store-v2-shape.md` §2.3 / §8 步骤 1。
//
// 判据（工单「必须能红」那一节）：
//   写侧 W1-W3：`eventKey = <kind>:<该 kind 单调计数>`；board 变两次 ⇒ `whiteboard-update:1`/`:2`；
//     `guardExtensionUsed` false→true ⇒ 一行 `quota-consumed`；**值没变 ⇒ 不追加**。
//   读侧 R1-R4：只有事件、没有快照（旧账本 / 陈旧快照）时 resume 仍能恢复 board / boardEvents / todo /
//     两个配额旗标 / 两个 folds 旗标 / semantic；快照有而事件无 ⇒ 照旧从快照恢复；续跑后序号接上。
//   判据 D1：删掉 `.state.json` 后 resume 行为不变，且续跑后首次保存的派生量键集不小于续跑前。
//   能力面 W4-W5：store 没有 `appendEvent` ⇒ 静默跳过（不报错、不发降级事件）；写失败 ⇒ 非致命。
//
// 反向证（做完在工单里报告）：删掉 `refreshRunState` 里那句 `appendRunStateEvents()` ⇒ W1c/W2/W3 红；
// 删掉 `resume-manager.js` 里那句 `applyRunStateEventsToResumeContext(...)` ⇒ R1/R3/R4 红。

import assert from "node:assert/strict";
import test from "node:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFileTranscriptStore, safeRunId } from "../src/store/file.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";
import { runDirect } from "./helpers/run-direct.js";
import {
  RUN_STATE_EVENT_KIND,
  RUN_STATE_EVENT_KINDS,
  applyRunStateEventsToResumeContext,
  collectRunStateEventFacts,
  countEventKinds,
  createRunStateEventWriter,
  readRunStateEvents,
} from "../src/loop/run-state-events.js";
import { projectDurableRunState } from "./helpers/durable-run-state.js";
import { RUN_STATE_EVENTS_UNREADABLE } from "../src/loop/resume-manager.js";

// ───────────────────────────── 公共零件 ─────────────────────────────

const text = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });
const wrapup = (object) => ({
  content: [{ type: "text", text: JSON.stringify(object) }],
  stopReason: "end_turn",
});
const toolUse = (id, name = "noop") => ({
  content: [{ type: "tool_use", id, name, input: {} }],
  stopReason: "tool_use",
});
/** 扩轮参数显式给全（同 `test/loop-guard-extend.test.js`：默认 step 会随 `maxRounds` 漂）。 */
const REFLECTION = { enabled: true, extensionStep: 2, maxExtensions: 2, maxRoundsCap: 8 };

const byKind = (rows, kind) => rows.filter((row) => row?.kind === kind);

/** 只保留引擎会写的 kind，别的（`cancel` 等宿主自己写的）不参与断言。 */
/** 引擎写的**事实**行（不含 `run-state-committed` 提交标记——那是落盘顺序的水位，不是事实）。 */
const engineRows = (rows) => rows.filter((row) => (
  RUN_STATE_EVENT_KINDS.includes(row?.kind) && row?.kind !== RUN_STATE_EVENT_KIND.committed
));

/** 最小可读的一次跑（纯文本收尾，不碰折叠、不碰工具）。 */
function plainRun(store, runId, { resume = false, extra = {} } = {}) {
  return runDirect({
    provider: createFakeProvider([text("跑完了")]),
    executeTool: async () => "ok",
    maxRounds: 2,
    completion: false,
    reflection: false,
    store,
    runId,
    seed: "把事做完",
    config: { run: { stallDetection: false, ...(resume ? { resume: true, runId } : {}) }, input: { wrapup: false } },
    ...extra,
  });
}

const TODO_V1 = { status: "ok", items: [{ id: "t1", status: "done" }, { id: "t2", status: "pending" }] };
const TODO_V2 = { status: "ok", items: [{ id: "t1", status: "done" }, { id: "t2", status: "done" }] };
const SEMANTIC_V1 = { status: "ok", text: "小抄：先看 src/loop", semanticStateVersion: 3 };
const BOARD_V1 = "## 约束\n只改 src 不碰 scripts";
const BOARD_V2 = "## 约束\n只改 src 不碰 scripts\n## 当前阶段\n双写已落地";

/** 手工往 events 通道塞一批事实行（读侧不该关心是谁写的）。 */
async function seedFactEvents(store, runId) {
  const ts = "2026-12-28T00:00:00.000Z";
  /** @type {[string, string, any][]} */
  const rows = [
    ["whiteboard-update:1", RUN_STATE_EVENT_KIND.whiteboardUpdate, { board: BOARD_V1 }],
    ["governance:1", RUN_STATE_EVENT_KIND.governance, { type: "board_rejected", detail: "over-limit", round: 2 }],
    ["todo-update:1", RUN_STATE_EVENT_KIND.todoUpdate, TODO_V1],
    ["quota-consumed:1", RUN_STATE_EVENT_KIND.quotaConsumed, { name: "guardExtension" }],
    ["quota-consumed:2", RUN_STATE_EVENT_KIND.quotaConsumed, { name: "contextWindowRecovery" }],
    ["store-folds-channel-absent:1", RUN_STATE_EVENT_KIND.foldsChannelAbsent, {}],
    ["store-folds-channel-write-failed:1", RUN_STATE_EVENT_KIND.foldsChannelWriteFailed, {}],
    ["semantic-state:1", RUN_STATE_EVENT_KIND.semanticState, SEMANTIC_V1],
  ];
  for (const [eventKey, kind, payload] of rows) {
    assert.equal(await store.appendEvent(runId, { eventKey, kind, payload, ts }), true, `${eventKey} 必须落行`);
  }
}

// ─────────────────── 写侧 W1-W3：纯函数口径 ───────────────────

test("W1 写侧纯函数：key=<kind>:<序号>；board 变两次 ⇒ :1/:2；值没变 ⇒ 不追加；A→B→A 回退写第三行", async () => {
  /** @type {any[]} */
  const rows = [];
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => { rows.push(record); return true; },
  });

  await writer.syncRunState({ deterministic: { board: BOARD_V1 } });
  assert.deepEqual(byKind(rows, "whiteboard-update").map((row) => row.eventKey), ["whiteboard-update:1"]);
  assert.deepEqual(rows[0].payload, { board: BOARD_V1 });
  assert.equal(typeof rows[0].ts, "string", "ts 是信封字段，必须带上");

  // 同一份值再来一次：一行都不许多（「每轮重写同一条」就是这个洞）。
  await writer.syncRunState({ deterministic: { board: BOARD_V1 } });
  await writer.syncRunState({ deterministic: { board: BOARD_V1 } });
  assert.equal(byKind(rows, "whiteboard-update").length, 1, "值没变 ⇒ 不许追加");

  await writer.syncRunState({ deterministic: { board: BOARD_V2 } });
  assert.deepEqual(byKind(rows, "whiteboard-update").map((row) => row.eventKey),
    ["whiteboard-update:1", "whiteboard-update:2"]);

  // A→B→A：内容哈希会撞键被幂等跳过 ⇒ 账本最后一行不再是真值。计数序号必须写第三行。
  await writer.syncRunState({ deterministic: { board: BOARD_V1 } });
  assert.deepEqual(byKind(rows, "whiteboard-update").map((row) => `${row.eventKey}`),
    ["whiteboard-update:1", "whiteboard-update:2", "whiteboard-update:3"],
    "回退必须另起一行（否则「最后一行 = 真值」的读侧口径失效）");

  // 空板 / 没板 ⇒ 不写行（「无事实不写键」，`run-state.js` 的 board 只在真非空时存在）。
  const fromEmpty = [];
  const emptyWriter = createRunStateEventWriter({
    appendEvent: async (record) => { fromEmpty.push(record); return true; },
  });
  await emptyWriter.syncRunState({ deterministic: {} });
  await emptyWriter.syncRunState({ deterministic: { board: "" } });
  assert.deepEqual(fromEmpty, [], "空板不是事实 ⇒ 一行都不写");
});

test("W2 写侧纯函数：两个配额按名字各一行、两个 folds 旗标按存在性、todo/semantic/boardEvents 形状", async () => {
  /** @type {any[]} */
  const rows = [];
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => { rows.push(record); return true; },
  });

  await writer.syncRunState({
    deterministic: {
      guardExtension: { used: true },
      contextWindowRecovery: { used: true },
      storeFoldsChannelAbsent: true,
      storeFoldsChannelWriteFailed: true,
      todo: TODO_V1,
      boardEvents: [
        { type: "board_rejected", detail: "over-limit", round: 2 },
        { type: "board_rejected", detail: "empty-over-nonempty", round: 3 },
      ],
    },
    semantic: { status: "ok", text: "小抄", semanticStateVersion: 1 },
  });

  assert.deepEqual(byKind(rows, "quota-consumed").map((r) => `${r.eventKey}|${r.payload.name}`),
    ["quota-consumed:1|guardExtension", "quota-consumed:2|contextWindowRecovery"],
    "同一 kind 内两个事实共用一个单调计数（不按整 key 判存在性）");
  assert.deepEqual(byKind(rows, "store-folds-channel-absent").map((r) => [r.eventKey, r.payload]),
    [["store-folds-channel-absent:1", {}]]);
  assert.deepEqual(byKind(rows, "store-folds-channel-write-failed").map((r) => [r.eventKey, r.payload]),
    [["store-folds-channel-write-failed:1", {}]]);
  assert.deepEqual(byKind(rows, "governance").map((r) => [r.eventKey, r.payload]), [
    ["governance:1", { type: "board_rejected", detail: "over-limit", round: 2 }],
    ["governance:2", { type: "board_rejected", detail: "empty-over-nonempty", round: 3 }],
  ], "boardEvents 的新增条目一条一行");
  assert.deepEqual(byKind(rows, "todo-update").map((r) => r.payload), [TODO_V1]);
  assert.deepEqual(byKind(rows, "semantic-state").map((r) => r.payload),
    [{ status: "ok", text: "小抄", semanticStateVersion: 1 }]);

  // 全部值不变 ⇒ 第二次一行都不写；`semantic` 的「没东西可写」形状（`status:"absent"`）也不写。
  const before = rows.length;
  await writer.syncRunState({
    deterministic: {
      guardExtension: { used: true },
      contextWindowRecovery: { used: true },
      storeFoldsChannelAbsent: true,
      storeFoldsChannelWriteFailed: true,
      todo: TODO_V1,
      boardEvents: [
        { type: "board_rejected", detail: "over-limit", round: 2 },
        { type: "board_rejected", detail: "empty-over-nonempty", round: 3 },
      ],
    },
    semantic: { status: "ok", text: "小抄", semanticStateVersion: 1 },
  });
  assert.equal(rows.length, before, "整份状态没变 ⇒ 一行都不许多");
  await writer.syncRunState({ deterministic: {}, semantic: { status: "absent" } });
  assert.equal(rows.length, before, "semantic 缺席不是事实 ⇒ 不写噪声行");

  // governance 的槽位按内容指纹、不按 `boardEvents` 下标：`deterministic.boardEvents` 是 `slice(-8)`
  // 的滑动窗口，按下标数会在窗口开始滑动后永久错位（重复写同一条已写过的拒收事件）。
  const slid = await writer.syncRunState({
    deterministic: { boardEvents: Array.from({ length: 8 }, (_, i) => ({ type: "board_rejected", detail: `r${i}`, round: i })) },
  });
  assert.equal(byKind(slid, "governance").length, 8, "窗口里 8 条都是新内容 ⇒ 写 8 行");
  const slidAgain = await writer.syncRunState({
    deterministic: { boardEvents: Array.from({ length: 8 }, (_, i) => ({ type: "board_rejected", detail: `r${i}`, round: i })) },
  });
  assert.equal(byKind(slidAgain, "governance").length, 0, "窗口滑动后仍是同 8 条 ⇒ 一行都不许多");
});

test("W3 写侧纯函数：seedFromEventRows 接上序号、并把最后一行当「上次写过的值」（续跑不重写、不撞键）", async () => {
  /** @type {any[]} */
  const rows = [];
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => { rows.push(record); return true; },
  });
  await writer.syncRunState({ deterministic: { board: BOARD_V1, guardExtension: { used: true } } });
  assert.deepEqual(rows.map((r) => r.eventKey), ["quota-consumed:1", "whiteboard-update:1"]);

  // 模拟续跑：新写手 + `loadEvents` 的行播种。
  const reloaded = rows.map((row) => ({ ...row }));
  assert.deepEqual([...countEventKinds(reloaded).entries()].sort(),
    [["quota-consumed", 1], ["whiteboard-update", 1]], "countEventKinds 是序号的唯一来源");

  /** @type {any[]} */
  const rows2 = [];
  const resumed = createRunStateEventWriter({
    appendEvent: async (record) => { rows2.push(record); return true; },
  });
  resumed.seedFromEventRows(reloaded);

  // 同值 ⇒ 不重写（播种把「上次写过的值」初始化成了各 kind 最后一行）。
  await resumed.syncRunState({ deterministic: { board: BOARD_V1, guardExtension: { used: true } } });
  assert.deepEqual(rows2, [], "续跑后第一次刷新不许把已入账的事实再写一遍");

  // 变了 ⇒ 序号从行号接上（若从 1 起就会拿 `whiteboard-update:1` 撞已存在的键 ⇒ 同键异 payload 冲突）。
  await resumed.syncRunState({ deterministic: { board: BOARD_V2 } });
  assert.deepEqual(rows2.map((r) => r.eventKey), ["whiteboard-update:2"]);
  assert.equal(resumed.kindCounts()["whiteboard-update"], 2);
});

// ─────────────── 写侧 W1c/W2/W3（引擎真实跑一遍）───────────────

test("W1c 引擎：一次 run 里白板变两次 ⇒ 恰好两行 whiteboard-update（:1 / :2），不写第三行", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "events-board-1257";
  const SUMMARY_ANCHOR = "整理成一份可继续工作的日志";
  let summaryCalls = 0;
  let turns = 0;
  const chat = async (request) => {
    const haystack = JSON.stringify(request?.messages ?? "");
    if (haystack.includes(SUMMARY_ANCHOR)) {
      summaryCalls += 1;
      const board = summaryCalls === 1 ? BOARD_V1 : BOARD_V2;
      return {
        content: [{
          type: "text",
          text: `标题：阶段标题\n描述：一句描述\n## 行动\n做了事。\n## 遗留\n无\n## 关键词\nZQ${String(summaryCalls)}\n## 教训与坑\n无\n白板：${board.split("\n").join(" / ")}\n`,
        }],
        stopReason: "end_turn",
      };
    }
    if (turns < 16) {
      turns += 1;
      return {
        content: [{ type: "tool_use", id: `tu_${turns}`, name: "exec", input: { command: `echo ${turns}` } }],
        stopReason: "tool_use",
      };
    }
    return text("收尾结论");
  };
  const provider = { protocol: "fake", model: "fake-model", chat };
  provider.chatStream = (request) => chat(request);

  await runDirect({
    provider,
    executeTool: async () => `tool output ${"z".repeat(400)}`,
    maxRounds: 20,
    completion: false,
    reflection: false,
    config: { folding: { context: { budgetTokens: 1300, keepRounds: 0 } } },
    store,
    runId,
    seed: `start ${"y".repeat(600)}`,
  });

  assert.ok(summaryCalls >= 2, `前置：至少要折两次才有「白板变两次」（实测 summarizer ${summaryCalls} 次）`);
  const boards = byKind(await store.loadEvents(runId), "whiteboard-update");
  assert.deepEqual(boards.map((row) => row.eventKey), ["whiteboard-update:1", "whiteboard-update:2"],
    `白板变两次 ⇒ 恰好两行、序号连排（实测 ${JSON.stringify(boards.map((r) => [r.eventKey, r.payload?.board]))}）`);
  assert.equal(boards.at(-1).payload.board.includes("双写已落地"), true, "最后一行必须是最后一次的值");

  // 「同一轮内改两次」不该被撞键打死：这里没有 `TranscriptDedupConflictError`，写手也没记账失败。
  const after = await projectDurableRunState(store, runId);
  assert.deepEqual((after?.deterministic?.errors?.unpersisted?.items ?? [])
    .filter((item) => item.operation === "appendEvent"), [], "events 写侧不许有失败账");
});

test("W2c 引擎：guardExtensionUsed false→true ⇒ 恰好一行 quota-consumed{name:guardExtension}", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "events-quota-1257";
  /** @type {any[]} */
  const gateRuns = [];
  // issue #1338：配额的现活触发面是**交付物补齐轮**（`deliverables-gap` 与旧 `guard-extend`
  // 共用同一份 `guardExtensionUsed` 旗标与同一个事件名）：判据不过 ⇒ 引擎多给一轮 ⇒ 旗标置 true。
  await runDirect({
    provider: createFakeProvider([
      toolUse("w1"),
      text("强制收尾"),
      text("补齐轮正文"),
      { times: 12, ...text("idle") },
    ]),
    initialUserMessage: "做点事",
    maxRounds: 1,
    completion: false,
    reflection: REFLECTION,
    executeTool: async () => "ok",
    capabilities: {
      checks: {
        deliverables: [{
          name: "always-fail",
          check: (facts) => {
            gateRuns.push(facts.attempt);
            return false;
          },
        }],
      },
    },
    store,
    runId,
  });

  assert.ok(gateRuns.length >= 2, "前置：补齐轮真的发生过（闸门跑了不止一发）");
  const state = await projectDurableRunState(store, runId);
  assert.equal(state?.deterministic?.guardExtension?.used, true, "前置：快照里配额是 true");

  const quota = byKind(await store.loadEvents(runId), "quota-consumed");
  assert.deepEqual(quota.map((row) => `${row.eventKey}|${row.payload?.name}`), ["quota-consumed:1|guardExtension"],
    `false→true 只写一行，且整轮多次刷新不许重复写（实测 ${JSON.stringify(quota.map((r) => r.eventKey))}）`);
  assert.equal(quota[0].kind, RUN_STATE_EVENT_KIND.quotaConsumed);
});



// ─────────────── 读侧 R1-R4 与判据 D1（真跑续跑）───────────────




test("R4 读侧：续跑后事件序号从 loadEvents 行数接上（todo 变了 ⇒ todo-update:2，不撞键、无写失败）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "events-counter-1257";
  await plainRun(store, runId, { extra: { todoStateProvider: () => TODO_V1 } });
  const first = engineRows(await store.loadEvents(runId));
  assert.deepEqual(first.map((row) => row.eventKey), ["todo-update:1"], "前置：第一跑写了一行 todo");

  // 续跑：provider 侧换成新的 todo 清单 ⇒ 值变了，必须写第二行且序号接上。
  // 少了「读侧播种」这一步，序号会从 1 起 ⇒ 拿 `todo-update:1` 携新 payload 撞已存在的键 ⇒
  // `TranscriptDedupConflictError`，被非致命的写侧吞进 unpersisted 账 ⇒ 这里两格都会红。
  const resumed = await plainRun(store, runId, { resume: true, extra: { todoStateProvider: () => TODO_V2 } });
  const rows = byKind(await store.loadEvents(runId), "todo-update");
  assert.deepEqual(rows.map((row) => row.eventKey), ["todo-update:1", "todo-update:2"],
    `序号必须从行数接上（实测 ${JSON.stringify(rows.map((r) => r.eventKey))}）`);
  assert.deepEqual(rows.at(-1).payload, TODO_V2, "第二行是续跑期间的新值");
  assert.deepEqual((resumed.runState?.deterministic?.errors?.unpersisted?.items ?? [])
    .filter((item) => item.operation === "appendEvent"), [], "续跑期间的 events 写侧不许有失败账（撞键就是失败）");
  assert.deepEqual(resumed.runState?.deterministic?.todo, TODO_V2);
});

test("R5 读侧：一次什么都不加的续跑不许造出事件行（守「空 semantic 被归一成 stale」那个真 bug）", async () => {
  // 现场（开发过程中实测拓到、已修）：上一跑落盘的 `semantic:{status:"absent"}` 被续跑重新归一时
  // 因版本对不上长成 `{status:"stale",text:""}`，写侧拿它当事实⇒ 什么都没干的续跑写出了
  // `semantic-state:1`，还在磁盘上多出一个 `.events.jsonl` 侧车（弄红了 CLI 的「不产生第二个
  // transcript」那两格）。判据：空 text = 没有这件事，一行都不许写。
  const store = createMemoryTranscriptStore();
  const runId = "events-quiet-resume-1257";
  await plainRun(store, runId);
  assert.deepEqual(await store.loadEvents(runId), [], "前置：这一跑没有不可重算事实 ⇒ 零事件");
  await plainRun(store, runId, { resume: true });
  assert.deepEqual(engineRows(await store.loadEvents(runId)), [],
    `续跑本身不是事实，不许造行（实测 ${JSON.stringify(await store.loadEvents(runId))}）`);
});


// ─────────────── 纯函数：读侧投影 / 合并的边界 ───────────────


// ─────────────────── 评审回归（PR #1258 第一轮） ───────────────────

test("W6 评审 P1：写失败留空洞后，续跑按最大序号接上（不撞已存在的键），失败的事实会被补写", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w6";
  const state = { deterministic: { guardExtension: { used: true }, contextWindowRecovery: { used: true } } };
  let calls = 0;
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => {
      calls += 1;
      if (calls === 1) throw new Error("boom"); // guardExtension 那一行（quota-consumed:1）写失败
      return await store.appendEvent(runId, record);
    },
    now: () => "t",
  });
  await writer.syncRunState(state);
  let rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => `${row.eventKey}|${row.payload.name}`),
    ["quota-consumed:2|contextWindowRecovery"], "第一条失败、第二条成功 ⇒ 账本里留一个空洞（:1 缺）");

  // 续跑：新写手从账本播种（**按最大序号**，不是行数——行数是 1，会再拿 :2 撞已存在的行）。
  const resumed = createRunStateEventWriter({
    appendEvent: async (record) => await store.appendEvent(runId, record),
    now: () => "t",
  });
  resumed.seedFromEventRows(rows);
  await resumed.syncRunState(state);
  rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.eventKey), ["quota-consumed:2", "quota-consumed:3"],
    "补写拿新序号 :3，不许拿 :2 去撞已存在的行（同键异 payload ⇒ TranscriptDedupConflictError）");
  assert.equal(rows.at(-1).payload.name, "guardExtension", "失败的那条事实必须被补上");
  assert.equal(rows.length, 2, "另一条（已落盘的 contextWindowRecovery）不得重复写");
});

test("W7 评审 P1：清空白板发一行 whiteboard-update{board:''}——读侧不复活旧板；冷启动无板不发", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w7";
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => await store.appendEvent(runId, record),
    now: () => "t",
  });
  // 冷启动：没板 ⇒ 一行都不写（空板不是事实）。
  await writer.syncRunState({ deterministic: {} });
  assert.deepEqual(await store.loadEvents(runId), [], "冷启动的空板不是事实");
  await writer.syncRunState({ deterministic: { board: BOARD_V1 } });
  await writer.syncRunState({ deterministic: {} }); // 清空
  const rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.eventKey), ["whiteboard-update:1", "whiteboard-update:2"]);
  assert.deepEqual(rows[1].payload, { board: "" }, "清空必须发一行空板（否则读侧把旧板抬回来）");
  // 读侧：最后一行是空板 ⇒ 续跑恢复成空，旧板不复活。
  const ctx = { governorState: {}, board: BOARD_V1 };
  applyRunStateEventsToResumeContext(ctx, rows);
  assert.equal(ctx.board, "", "旧事件里的旧板不得覆盖「已清空」这个事实");
  // 再刷一次同样的空板 ⇒ 不重复写。
  await writer.syncRunState({ deterministic: {} });
  assert.equal((await store.loadEvents(runId)).length, 2, "空板值没变 ⇒ 不追加");
});

test("W8 评审 P2：governance 按窗口差分写——重复项各一行，滑出窗口后重现也再写", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w8";
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => await store.appendEvent(runId, record),
    now: () => "t",
  });
  const dup = { type: "board_rejected", detail: "over-limit", round: 1 };
  // 同一窗口里两条完全相同的拒收事件 ⇒ 两行（内容指纹去重会把它们吞成一条）。
  await writer.syncRunState({ deterministic: { boardEvents: [dup, dup] } });
  assert.deepEqual((await store.loadEvents(runId)).map((row) => row.eventKey),
    ["governance:1", "governance:2"], "重复项各写一行");
  // 窗口整体换血（8 条新的）。
  const others = Array.from({ length: 8 }, (_, i) => ({ type: "x", detail: `d${i}`, round: i + 2 }));
  await writer.syncRunState({ deterministic: { boardEvents: others } });
  let rows = await store.loadEvents(runId);
  assert.equal(byKind(rows, "governance").length, 10, "窗口整体换血 ⇒ 8 条新的各写一行");
  // dup 滑出窗口后又出现 ⇒ 再写一行（永久内容指纹集合会把它当「写过」跳过）。
  await writer.syncRunState({ deterministic: { boardEvents: [...others.slice(1), dup] } });
  rows = await store.loadEvents(runId);
  assert.equal(byKind(rows, "governance").length, 11, "滑出后重现的 dup 也要写一行");
  assert.deepEqual(byKind(rows, "governance").at(-1).payload, dup);
  // 同一份窗口再来一次 ⇒ 一行都不多。
  await writer.syncRunState({ deterministic: { boardEvents: [...others.slice(1), dup] } });
  assert.equal(byKind(await store.loadEvents(runId), "governance").length, 11, "窗口没变 ⇒ 不追加");
});

test("W9 评审二轮 P1/P2：清空白板写失败 ⇒ 下一轮用同一个键重试（不丢清空、不重复行）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w9";
  let failNext = false;
  let landedButThrew = false;
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => {
      if (landedButThrew) {
        landedButThrew = false;
        await store.appendEvent(runId, record); // 落盘了
        throw new Error("statStamp boom"); // 但调用抛了（不确定结果）
      }
      if (failNext) {
        failNext = false;
        throw new Error("boom");
      }
      return await store.appendEvent(runId, record);
    },
    now: () => "t",
  });
  await writer.syncRunState({ deterministic: { board: BOARD_V1 } });
  failNext = true;
  await writer.syncRunState({ deterministic: {} }); // 清空写失败
  assert.deepEqual((await store.loadEvents(runId)).map((row) => row.eventKey), ["whiteboard-update:1"],
    "前置：清空那一行没落盘");
  // 下一轮刷新：重试用**同一个键** `whiteboard-update:2` ⇒ 清空补上（不会被 `omitIfUnwritten` 当冷启动跳过）。
  await writer.syncRunState({ deterministic: {} });
  let rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.eventKey), ["whiteboard-update:1", "whiteboard-update:2"]);
  assert.deepEqual(rows[1].payload, { board: "" }, "清空必须补上（否则读侧把旧板抬回来）");
  const ctx = { governorState: {}, board: BOARD_V1 };
  applyRunStateEventsToResumeContext(ctx, rows);
  assert.equal(ctx.board, "", "补写成功后读侧看到的是清空");
  // 不确定结果：写已落盘但调用抛错 ⇒ 重试同键 ⇒ 幂等 false，不多出一行。
  landedButThrew = true;
  await writer.syncRunState({ deterministic: { board: BOARD_V2 } });
  await writer.syncRunState({ deterministic: { board: BOARD_V2 } });
  rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.eventKey),
    ["whiteboard-update:1", "whiteboard-update:2", "whiteboard-update:3"],
    "落盘后抛错的重试必须幂等，不得多出一行");
  assert.deepEqual(rows[2].payload, { board: BOARD_V2 });
});

test("W10 评审二轮 P1：governance 写失败 ⇒ 下一轮用同一个键补写（不丢、不重复）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w10";
  let failOnce = true;
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("boom");
      }
      return await store.appendEvent(runId, record);
    },
    now: () => "t",
  });
  const g1 = { type: "board_rejected", detail: "over-limit", round: 1 };
  await writer.syncRunState({ deterministic: { boardEvents: [g1] } });
  assert.deepEqual(await store.loadEvents(runId), [], "前置：第一轮写失败");
  await writer.syncRunState({ deterministic: { boardEvents: [g1] } });
  const rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.eventKey), ["governance:1"], "用同一个键补写（不是另开一条）");
  assert.deepEqual(rows[0].payload, g1);
});

test("W11 评审二轮 P2：8 条全相同的治理窗口再追加一条相同的 ⇒ 仍要写", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w11";
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => await store.appendEvent(runId, record),
    now: () => "t",
  });
  const dup = { type: "board_rejected", detail: "same", round: 7 };
  const eight = Array.from({ length: 8 }, () => dup);
  // 未截断列表（orchestrator 递的就是 `runLoopState.boardEvents`）。
  await writer.syncRunState({ deterministic: { boardEvents: eight.slice(-8) } }, { boardEvents: eight });
  assert.equal(byKind(await store.loadEvents(runId), "governance").length, 8);
  const nine = [...eight, dup];
  await writer.syncRunState({ deterministic: { boardEvents: nine.slice(-8) } }, { boardEvents: nine });
  assert.equal(byKind(await store.loadEvents(runId), "governance").length, 9,
    "第 9 条同样的拒收也要落一行（截断窗口里两条序列逐字相同，不可分辨）");
});


test("W13 评审三轮 P2：governance 写失败时不许超车——新条目等重试成功后再写，追加序保持", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w13";
  const g1 = { type: "board_rejected", detail: "g1", round: 1 };
  const g2 = { type: "board_rejected", detail: "g2", round: 2 };
  const g3 = { type: "board_rejected", detail: "g3", round: 3 };
  let failKey = null;
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => {
      if (failKey !== null && record.eventKey === failKey) throw new Error("boom");
      return await store.appendEvent(runId, record);
    },
    now: () => "t",
  });
  await writer.syncRunState({ deterministic: { boardEvents: [g1] } });
  failKey = "governance:2";
  await writer.syncRunState({ deterministic: { boardEvents: [g1, g2] } });
  // g2 还没写成，这一轮又来了 g3 ⇒ g3 不许超车。
  await writer.syncRunState({ deterministic: { boardEvents: [g1, g2, g3] } });
  let rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.payload.detail), ["g1"], "g2 没写成时 g3 不许先落盘");
  // 故障恢复 ⇒ g2 先补写，然后 g3。
  failKey = null;
  await writer.syncRunState({ deterministic: { boardEvents: [g1, g2, g3] } });
  rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.payload.detail), ["g1", "g2", "g3"], "追加序必须是 g1,g2,g3");
});

test("W14 评审三轮 P2：有界进展——槽位 pending 一直失败但值变了，新值不被堵死", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w14";
  let failCalls = 2; // 前两次调用失败：第一轮的新记录 + 下一轮的 pending 重试
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => {
      if (failCalls > 0) {
        failCalls -= 1;
        throw new Error("boom");
      }
      return await store.appendEvent(runId, record);
    },
    now: () => "t",
  });
  await writer.syncRunState({ deterministic: { board: BOARD_V1 } }); // 写失败 ⇒ pending(V1)
  assert.deepEqual(await store.loadEvents(runId), []);
  // 值已经变成 V2：pending 里的 V1 重试仍失败 ⇒ 丢掉过期的 pending，改排当前值 V2（不能被堵死）。
  await writer.syncRunState({ deterministic: { board: BOARD_V2 } });
  const rows = await store.loadEvents(runId);
  assert.equal(rows.length, 1, "只落当前值那一行");
  assert.deepEqual(rows.at(-1).payload, { board: BOARD_V2 }, "最后一行必须是当前值（不是被堵住的旧值）");
});

test("W15 事件行带会话累计轮号 round（asOfRound / deterministic.budget.rounds）", async () => {
  /** @type {any[]} */
  const rows = [];
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => { rows.push(record); },
    now: () => "t",
  });
  await writer.syncRunState({ asOfRound: 7, deterministic: { budget: { rounds: 7 }, board: BOARD_V1 } });
  assert.equal(rows[0].round, 7, "round 来自 asOfRound（run state 上并没有 deterministic.rounds 这一格）");
  /** @type {any[]} */
  const rows2 = [];
  const writer2 = createRunStateEventWriter({
    appendEvent: async (record) => { rows2.push(record); },
    now: () => "t",
  });
  await writer2.syncRunState({ deterministic: { budget: { rounds: 4 }, board: BOARD_V1 } });
  assert.equal(rows2[0].round, 4, "缺 asOfRound 时退回 deterministic.budget.rounds");
});





// issue #1261（阶段 2-d 评审①）：`loadEvents` 已从可选升为**必需**，读侧也不再「缺席就当空事件」。
// 修前的静默会把「读不到」判成「没有」⇒ 续跑悄悄丢掉白板 / todo / 一次性配额。现在两条路径都硬
// 终止：读抛错、以及方法缺席（装配期已拒，这里是运行中被删的那一格）。
test("R6 读侧：`loadEvents` 抛错 ⇒ 续跑拒绝启动（run_state_events_unreadable，不静默按空恢复）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "events-unreadable-1261";
  await plainRun(store, runId);
  const original = store.loadEvents.bind(store);
  assert.ok((await original(runId)).length >= 0, "前置：账本可读");
  store.loadEvents = async () => { throw new Error("event channel unavailable"); };

  await assert.rejects(
    plainRun(store, runId, { resume: true }),
    (error) => error.code === RUN_STATE_EVENTS_UNREADABLE
      && error.operation === "loadEvents"
      && error.phase === "resume_run_state_events",
    `必须是 ${RUN_STATE_EVENTS_UNREADABLE}（operation/phase 也要点名这一腿）`,
  );
});

test("R7 读侧：`loadEvents` 缺席 ⇒ 装配期即拒（必需面，issue #1261 评审①）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "events-method-absent-1261";
  await plainRun(store, runId);
  delete store.loadEvents;

  // 缺席比读失败更早被拦：`validateTranscriptStore` 在启动期就把它判成必需面缺失（比 R6 更响亮，
  // 也解释了为什么 KitError 那一格只覆盖「运行中读不到」）。
  await assert.rejects(
    plainRun(store, runId, { resume: true }),
    (error) => error instanceof TypeError
      && error.message.includes("required persistence store is missing methods")
      && error.message.includes("store.loadEvents"),
    "缺必需方法必须装配期 TypeError 并点名 store.loadEvents",
  );
});
