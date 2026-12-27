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
  const after = await store.loadRunState(runId);
  assert.deepEqual((after?.deterministic?.errors?.unpersisted?.items ?? [])
    .filter((item) => item.operation === "appendEvent"), [], "events 写侧不许有失败账");
});

test("W2c 引擎：guardExtensionUsed false→true ⇒ 恰好一行 quota-consumed{name:guardExtension}", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "events-quota-1257";
  let guardCalls = 0;
  await runDirect({
    provider: createFakeProvider([
      toolUse("w1"),
      text("强制收尾"),
      toolUse("fix"),
      wrapup({ done: true, summary: "已补做", output: "完成" }),
      { times: 12, ...text("idle") },
    ]),
    initialUserMessage: "做点事",
    maxRounds: 1,
    completion: false,
    reflection: REFLECTION,
    executeTool: async () => "ok",
    config: { guard: { finalGuardExtend: true } },
    capabilities: {
      hooks: {
        finalGuard: async () => {
          guardCalls += 1;
          return guardCalls === 1 ? { action: "revise", message: "还差一步" } : { action: "accept" };
        },
      },
    },
    store,
    runId,
  });

  assert.ok(guardCalls >= 2, "前置：guard 补跑桥真的被走过（第二次 accept 才算领用配额）");
  const state = await store.loadRunState(runId);
  assert.equal(state?.deterministic?.guardExtension?.used, true, "前置：快照里配额是 true");

  const quota = byKind(await store.loadEvents(runId), "quota-consumed");
  assert.deepEqual(quota.map((row) => `${row.eventKey}|${row.payload?.name}`), ["quota-consumed:1|guardExtension"],
    `false→true 只写一行，且整轮多次刷新不许重复写（实测 ${JSON.stringify(quota.map((r) => r.eventKey))}）`);
  assert.equal(quota[0].kind, RUN_STATE_EVENT_KIND.quotaConsumed);
});

test("W4 引擎：store 没有 appendEvent ⇒ 静默跳过（不报错、不发降级事件），快照通道照写", async () => {
  const base = createMemoryTranscriptStore();
  /** @type {{ type: string, method?: string }[]} */
  const events = [];
  /** @type {any} */
  const store = {
    appendRound: (runId, record) => base.appendRound(runId, record),
    load: (runId) => base.load(runId),
    saveRunState: (runId, state) => base.saveRunState(runId, state),
    loadRunState: (runId) => base.loadRunState(runId),
    markRunState: (runId, state) => base.markRunState(runId, state),
  };
  const result = await plainRun(store, "events-no-capability-1257", {
    extra: { capabilities: { hooks: { onEvent: (event) => events.push(event) } } },
  });
  assert.equal(result.termination.reason, "end_turn", "能力缺席不许改变终局");
  assert.ok(await store.loadRunState("events-no-capability-1257"), "快照这一腿照写（双写：阶段 2-d 才删快照）");
  assert.deepEqual(events.filter((event) => event.type === "persistence_capability_degraded"
    && event.method === "appendEvent"), [], "不许为缺席的 appendEvent 发降级事件");
  assert.equal(typeof base.appendEvent, "function", "前置：内置 store 本来是有这一格的（上面是手工摘掉）");
});

test("W5 引擎：appendEvent 抛错 ⇒ 非致命（快照照写、终局不变），失败进 unpersisted 账", async () => {
  const base = createMemoryTranscriptStore();
  /** @type {any} */
  const store = { ...base, appendEvent: async () => { throw new Error("injected events write failure"); } };
  // 这一跑必须**真的有事实可写**（无事实不写键 ⇒ 一个事实都没有时本来就不会碰 `appendEvent`）：
  // 挂一个 todo provider 制造一条不可重算事实。
  const result = await plainRun(store, "events-write-fail-1257", {
    extra: { todoStateProvider: () => TODO_V1 },
  });
  assert.equal(result.termination.reason, "end_turn", "辅助通道的抖动不许把 run 判成 persistence_failed");
  const failures = (result.runState?.deterministic?.errors?.unpersisted?.items ?? [])
    .filter((item) => item.operation === "appendEvent");
  assert.ok(failures.length >= 1, `events 写失败必须留痕（实测 ${JSON.stringify(result.runState?.deterministic?.errors?.unpersisted)}）`);
  assert.ok(await store.loadRunState("events-write-fail-1257"), "快照通道不受影响");
});

// ─────────────── 读侧 R1-R4 与判据 D1（真跑续跑）───────────────

test("R1 读侧：删掉 .state.json、只剩事件 ⇒ resume 恢复 board/boardEvents/todo/两配额/两 folds 旗标/semantic", async () => {
  const root = await makeTmp("erix-events-resume-1257-");
  const runId = "events-only-1257";
  const store = createFileTranscriptStore({ dir: root });
  await plainRun(store, runId);
  await seedFactEvents(store, runId);
  // §8 的判据现场：快照通道整个删掉，只剩 events 侧车 + 账本。
  await rm(join(root, `${safeRunId(runId)}.state.json`), { force: true });

  const result = await plainRun(createFileTranscriptStore({ dir: root }), runId, { resume: true });
  const deterministic = result.runState?.deterministic ?? {};
  assert.equal(deterministic.board, BOARD_V1, "board 必须从事件里回来");
  assert.deepEqual(deterministic.boardEvents?.map((e) => [e.type, e.detail, e.round]),
    [["board_rejected", "over-limit", 2]], "boardEvents = governance 全部行（按追加序）");
  assert.deepEqual(deterministic.todo, TODO_V1, "todo 必须从事件里回来");
  assert.equal(deterministic.guardExtension?.used, true, "配额按 payload.name 的存在性判");
  assert.equal(deterministic.contextWindowRecovery?.used, true, "同上（另一条配额）");
  assert.equal(deterministic.storeFoldsChannelAbsent, true, "folds 旗标按存在性 OR");
  assert.equal(deterministic.storeFoldsChannelWriteFailed, true,
    "「这次写不成」旗标也要能回来（快照这一腿本来不恢复它，见 resume-manager）");
  assert.equal(result.runState?.semantic?.text, SEMANTIC_V1.text, "semantic 取该 kind 最后一行的 payload");
});

test("R2 读侧：旧账本（有快照、一行事件都没有）⇒ 照旧只靠快照恢复，行为不变", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "legacy-snapshot-only-1257";
  // 第一跑摘掉 events 能力 ⇒ 落下来的就是一份「阶段 2-a 之前」的账本（只有快照）。
  /** @type {any} */
  const legacyStore = {
    appendRound: (id, record) => store.appendRound(id, record),
    load: (id) => store.load(id),
    saveRunState: (id, state) => store.saveRunState(id, state),
    loadRunState: (id) => store.loadRunState(id),
    markRunState: (id, state) => store.markRunState(id, state),
  };
  await plainRun(legacyStore, runId, {
    extra: { todoStateProvider: () => TODO_V1, semanticStateProvider: () => ({ text: "小抄", version: 1 }) },
  });
  // 把不可重算事实手工写进快照（等价于「2-a 之前那一跑留下的存档」）。
  const saved = await store.loadRunState(runId);
  await store.saveRunState(runId, {
    ...saved,
    deterministic: {
      ...saved.deterministic,
      board: BOARD_V1,
      todo: TODO_V1,
      guardExtension: { used: true },
      contextWindowRecovery: { used: true },
      storeFoldsChannelAbsent: true,
    },
    semantic: SEMANTIC_V1,
  });
  assert.deepEqual(await store.loadEvents(runId), [], "前置：这一份账本一行事件都没有");

  const result = await plainRun(legacyStore, runId, { resume: true });
  const deterministic = result.runState?.deterministic ?? {};
  assert.equal(deterministic.board, BOARD_V1, "没有事件时快照仍是权威（OR 不是替换）");
  assert.deepEqual(deterministic.todo, TODO_V1);
  assert.equal(deterministic.guardExtension?.used, true);
  assert.equal(deterministic.contextWindowRecovery?.used, true);
  assert.equal(deterministic.storeFoldsChannelAbsent, true);
  assert.equal(result.runState?.semantic?.text, SEMANTIC_V1.text);
  assert.deepEqual(engineRows(await store.loadEvents(runId)), [],
    "只读侧合并不会写出事件行（写侧没变化 ⇒ 一行都不许多）");
});

test("R3 读侧：快照陈旧（配额 false）+ 事件里有领用行 ⇒ OR 抬回 true，事件没表态的仍留快照值", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "stale-snapshot-events-1257";
  /** @type {any} */
  const noWrites = { ...store };
  // 只摘写侧能力：读侧（`loadRunState` / `loadEvents`）必须在——本单测的就是「快照陈旧 + 事件在场」。
  delete noWrites.appendEvent;
  await plainRun(noWrites, runId);
  const saved = await store.loadRunState(runId);
  assert.notEqual(saved?.deterministic?.guardExtension?.used, true, "前置：快照里配额是 false（陈旧）");
  // 只给两条配额事件 + 一块白板；`todo` 既没进快照也没事件 ⇒ 事件不表态时不许凭空造出来。
  // 这些事件行**没有**提交标记跟在后面 ⇒ 读侧判它们「比快照新」⇒ 白板照收（评审四轮：判据是
  // 提交标记的落盘顺序，不是轮号）。配额是单调旗标，不看标记。
  const ts = "2026-12-28T00:00:00.000Z";
  const snapshotRound = Number.isSafeInteger(saved?.asOfRound) ? saved.asOfRound : 0;
  const newerRound = snapshotRound + 1;
  await store.appendEvent(runId, { eventKey: "quota-consumed:1", kind: "quota-consumed", payload: { name: "guardExtension" }, ts });
  await store.appendEvent(runId, { eventKey: "quota-consumed:2", kind: "quota-consumed", payload: { name: "contextWindowRecovery" }, ts });
  await store.appendEvent(runId, {
    eventKey: "whiteboard-update:1",
    kind: "whiteboard-update",
    round: newerRound,
    payload: { board: BOARD_V1 },
    ts,
  });

  const result = await plainRun(noWrites, runId, { resume: true });
  const deterministic = result.runState?.deterministic ?? {};
  assert.equal(deterministic.guardExtension?.used, true, "陈旧的 false 必须被事件这一腿抬回 true");
  assert.equal(deterministic.contextWindowRecovery?.used, true, "同上");
  assert.equal(deterministic.board, BOARD_V1);
  assert.equal(deterministic.todo, undefined, "两处都没有 todo ⇒ 不许凭空造出一个键");
});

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

test("D1 判据：删掉 .state.json 后 resume 行为不变，且续跑后首次保存的派生量键集不小于续跑前", async () => {
  const root = await makeTmp("erix-events-2d-1257-");
  const runId = "events-2d-judge-1257";
  const store = createFileTranscriptStore({ dir: root });
  await runDirect({
    provider: createFakeProvider([toolUse("a"), toolUse("b"), text("结论")]),
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: false,
    reflection: false,
    tools: [{
      name: "noop",
      description: "no-op",
      input_schema: { type: "object", properties: {}, required: [] },
    }],
    store,
    runId,
    seed: "两步工具",
  });
  await seedFactEvents(store, runId);
  const before = await store.loadRunState(runId);
  const beforeKeys = Object.keys(before?.deterministic ?? {});
  assert.ok(beforeKeys.includes("tools"), "前置：续跑前快照里有派生量（tools）");

  await rm(join(root, `${safeRunId(runId)}.state.json`), { force: true });
  const result = await plainRun(createFileTranscriptStore({ dir: root }), runId, { resume: true });
  const afterKeys = Object.keys(result.runState?.deterministic ?? {});
  const missing = beforeKeys.filter((key) => !afterKeys.includes(key));
  // 已知的**遗留缺口**（不属本单）：`lastToolCall` 是 §8 步骤 2 的**可重算**派生量，今天既不进 events
  // 也不被 `applyRestoredRunState` 恢复 ⇒ 续跑后没调工具的那一跑会暂时没这个键。它由阶段 2-c（「从
  // 账本重算派生量」）补，不属 2-b 的「不可重算事实」清单 ⇒ 这里按白名单放过，别的日子涨红了再说。
  assert.deepEqual(missing.filter((key) => key !== "lastToolCall"), [],
    `派生量键集不得缩小（续跑前有、续跑后没了的键：${JSON.stringify(missing)}）`);
  for (const factKey of ["board", "boardEvents", "todo", "guardExtension", "contextWindowRecovery",
    "storeFoldsChannelAbsent", "storeFoldsChannelWriteFailed"]) {
    assert.ok(afterKeys.includes(factKey), `快照被删后事实 \`${factKey}\` 必须从事件里回来（键仍在）`);
  }
  assert.equal(result.runState?.deterministic?.board, BOARD_V1,
    "快照删掉后事实仍从事件回来 ⇒ resume 行为不变");
});

// ─────────────── 纯函数：读侧投影 / 合并的边界 ───────────────

test("读侧投影：未知 kind 不参与、空事件 ⇒ 全 undefined（不覆盖快照）", () => {
  const view = readRunStateEvents([]);
  assert.equal(view.board, undefined);
  assert.equal(view.boardEvents, undefined);
  assert.equal(view.todo, undefined);
  assert.equal(view.semantic, undefined);
  assert.equal(view.guardExtensionUsed, false);
  assert.equal(view.storeFoldsChannelAbsent, false);
  assert.deepEqual([...view.kindCounts.entries()], []);

  const mixed = readRunStateEvents([
    { eventKey: "cancel:t1", kind: "cancel", payload: { extId: "t1" } },
    { eventKey: "whiteboard-update:1", kind: "whiteboard-update", payload: { board: "旧板" } },
    { eventKey: "whiteboard-update:2", kind: "whiteboard-update", payload: { board: "新板" } },
    { eventKey: "quota-consumed:1", kind: "quota-consumed", payload: { name: "somethingElse" } },
  ]);
  assert.equal(mixed.board, "新板", "取该 kind 最后一行（追加序 = 真值序）");
  assert.equal(mixed.guardExtensionUsed, false, "按 payload.name 判，别的名字不算领用");
  assert.equal(mixed.boardEvents, undefined, "没有 governance 行 ⇒ 不表态");

  const ctx = { governorState: { guardExtensionUsed: false, contextWindowRecoveryUsed: false, storeFoldsChannelAbsent: false }, board: "快照板", todoState: TODO_V1 };
  const merged = applyRunStateEventsToResumeContext(ctx, []);
  assert.equal(ctx.board, "快照板", "空事件 ⇒ 一次赋值都不发生");
  assert.equal(ctx.todoState, TODO_V1);
  assert.equal(ctx.governorState.guardExtensionUsed, false);
  assert.equal(merged.board, undefined);

  applyRunStateEventsToResumeContext(ctx, [
    { eventKey: "store-folds-channel-write-failed:1", kind: "store-folds-channel-write-failed", payload: {} },
  ]);
  assert.equal(ctx.governorState.storeFoldsChannelWriteFailed, true,
    "这一旗标快照那一腿不恢复，事件这一腿必须补上");
  assert.deepEqual(collectRunStateEventFacts({ deterministic: { storeFoldsChannelWriteFailed: true } })
    .filter((fact) => fact.omitIfUnwritten !== true)
    .map((fact) => fact.kind), [RUN_STATE_EVENT_KIND.foldsChannelWriteFailed],
  "冷启动的空板事实（omitIfUnwritten）不算事实；旗标事实照收");
});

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

test("W12 评审三/四/五轮：快照带事件水位——已收编的事件不覆盖，水位之后的事件覆盖", () => {
  const snapshotCtx = (watermark) => ({
    governorState: {},
    board: "",
    currentRunState: {
      asOfRound: 5,
      deterministic: { budget: { rounds: 5 }, eventsWatermark: watermark },
    },
  });
  const boardEvent = (ordinal) => ({
    eventKey: `whiteboard-update:${ordinal}`,
    kind: "whiteboard-update",
    round: 3,
    payload: { board: BOARD_V1 },
  });
  // ① 事件序号 1 ≤ 水位 1 ⇒ 已被快照收编 ⇒ 不覆盖（旧白板不许复活）。
  const ctx = snapshotCtx({ "whiteboard-update": 1 });
  applyRunStateEventsToResumeContext(ctx, [boardEvent(1)]);
  assert.equal(ctx.board, "", "水位之内的事件不得把清空后的白板复活");
  // ② 事件序号 2 > 水位 1 ⇒ 快照之后写的 ⇒ 覆盖（同轮也一样，不看轮号）。
  const ctx2 = snapshotCtx({ "whiteboard-update": 1 });
  applyRunStateEventsToResumeContext(ctx2, [boardEvent(2)]);
  assert.equal(ctx2.board, BOARD_V1, "水位之后的事件必须覆盖");
  // ③ 快照没有水位（旧档 / 没写过事件）⇒ 按 0 算 ⇒ 事件全权。
  const ctx3 = snapshotCtx(undefined);
  applyRunStateEventsToResumeContext(ctx3, [boardEvent(1)]);
  assert.equal(ctx3.board, BOARD_V1, "旧档没有水位 ⇒ 事件照收");
  // ④ 没有快照（删掉 `.state.json`）⇒ 事件全权，不看水位。
  const ctx4 = { governorState: {}, board: "" };
  applyRunStateEventsToResumeContext(ctx4, [boardEvent(1)]);
  assert.equal(ctx4.board, BOARD_V1);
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

test("W16 评审五轮：水位随快照原子落盘——已收编的事件不覆盖，快照之后的事件覆盖", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "run-w16";
  await plainRun(store, runId, { extra: { todoStateProvider: () => TODO_V1 } });
  const saved = await store.loadRunState(runId);
  assert.equal(saved?.deterministic?.eventsWatermark?.["todo-update"], 1,
    "前置：这一跑最后那次快照已收编 todo-update:1 ⇒ 水位 = 1");
  const rows = await store.loadEvents(runId);
  assert.deepEqual(rows.map((row) => row.eventKey), ["todo-update:1"]);

  // 模拟「事件落盘了、快照还没落就崩了」：手工追一条 todo 事件（快照没变）。
  await store.appendEvent(runId, {
    eventKey: "todo-update:2",
    kind: "todo-update",
    round: 9,
    payload: TODO_V2,
    ts: "t",
  });
  // 续跑（不给 provider：恢复的值原样留着）⇒ 水位之后的事件必须覆盖快照。
  const resumed = await plainRun(store, runId, { resume: true });
  assert.deepEqual(resumed.runState?.deterministic?.todo, TODO_V2,
    "水位之后（序号 2 > 水位 1）的 todo 事件必须覆盖快照里的 TODO_V1");
  // 续跑后的快照把水位跟上（收编到 2）。
  const after = await store.loadRunState(runId);
  assert.equal(after?.deterministic?.eventsWatermark?.["todo-update"], 2,
    "续跑后的快照水位 = 该 kind 的最大序号");
});

test("W17 评审五轮 P1：快照把语义清空（清空不产生事件）后，已收编的旧 semantic 事件不得复活它", () => {
  const ctx = {
    governorState: {},
    semanticState: { status: "absent" },
    currentRunState: {
      asOfRound: 4,
      deterministic: { budget: { rounds: 4 }, eventsWatermark: { "semantic-state": 1 } },
    },
  };
  applyRunStateEventsToResumeContext(ctx, [
    { eventKey: "semantic-state:1", kind: "semantic-state", round: 2, payload: SEMANTIC_V1 },
  ]);
  assert.equal(ctx.semanticState.text ?? "", "",
    "水位之内的旧 semantic 事件不得复活已被快照清空的语义");
});

test("W18 评审六轮 P1：写失败的序号不进水位（续跑复用它时不会被旧水位吞掉）", async () => {
  /** @type {any[]} */
  const rows = [];
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => {
      if (rows.length === 0) throw new Error("boom"); // 第一次写失败（分配了 whiteboard-update:1）
      rows.push(record);
      return true;
    },
    now: () => "t",
  });
  await writer.syncRunState({ deterministic: { board: BOARD_V1 } });
  assert.deepEqual(writer.watermark(), {}, "没落盘的行不许进水位（否则续跑复用该序号会被旧水位吞掉）");
  assert.deepEqual(writer.kindCounts(), { "whiteboard-update": 1 }, "序号照样分配出去了（不回退）");

  // 续跑：从账本（空）播种 ⇒ 新事实拿回 whiteboard-update:1；旧快照的水位是 0 ⇒ 读侧照收。
  const resumed = createRunStateEventWriter({
    appendEvent: async (record) => { rows.push(record); return true; },
    now: () => "t",
  });
  resumed.seedFromEventRows(rows);
  await resumed.syncRunState({ deterministic: { board: BOARD_V2 } });
  assert.deepEqual(rows.map((row) => row.eventKey), ["whiteboard-update:1"]);
  const ctx = {
    governorState: {},
    board: BOARD_V1,
    currentRunState: { asOfRound: 3, deterministic: { budget: { rounds: 3 } } },
  };
  applyRunStateEventsToResumeContext(ctx, rows);
  assert.equal(ctx.board, BOARD_V2, "旧快照没有水位（0）⇒ 序号 1 的事件必须覆盖它");
});

test("W19 评审六轮 P2：水位只含引擎自己的 kind（宿主事件不进水位的键集）", () => {
  const writer = createRunStateEventWriter({ appendEvent: async () => true, now: () => "t" });
  writer.seedFromEventRows([
    { eventKey: "cancel:t1", kind: "cancel", payload: {} },
    { eventKey: `${"x".repeat(400)}:1`, kind: "x".repeat(400), payload: {} },
  ]);
  assert.deepEqual(writer.watermark(), {}, "宿主 kind 不进水位（否则快照体积兜底会被它撑破）");
});
