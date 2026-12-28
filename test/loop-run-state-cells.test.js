import test from "node:test";
import assert from "node:assert/strict";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { createDeterministicRunState } from "../src/run-state.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #177 刀5 D 组的**行为锚定**测试（纯新增，不改任何既有断言语义）。
//
// 为什么存在：D 组把 `runStateVersion` / `runStateAvailability` / `todoState` / `semanticState`
// / `currentRunState` 五个闭包 `let` 迁进 `runLoopState` 后，反向证里有四条变异**红了 0 条**，
// 逐个判定下来不是「等价变异」就是「非等价但现有用例一条都没锚定」：
//   · `set runStateVersion`——restore 回来的 `stateVersion` 会经 `refreshRunState` 的
//     `stateVersion:` 流入下一次落盘与终局 run-state（实测：改成写死值后 `result.runState.stateVersion`
//     从 4 变成写死值），但既有 resume 用例只断言恢复出来的 toolStats，没人看版本号；
//   · `set todoState` / `set semanticState`——唯一写入者是 `resume-manager.js` 的
//     `ctx.todoState = deterministic.todo` / `ctx.semanticState = restored.semantic`，而既有
//     resume fixture 两者恒为 `undefined`（写 undefined 覆盖 undefined ⇒ 变异等价）；
//   · `set currentRunState` + `fail()` 里的恢复态终局注解——需要「restore 已经吃到 run-state、
//     但首轮还没跑就失败」这个形状，既有用例没有这个形状。
// 下面两条用例把这些值真正钉住：迁移前的代码必须过，任何一格被搬坏（写错格子 / set 不生效 /
// 分支被掏空）都必须变红。

const RUN_ID = "run-state-cells";

// `createDeterministicRunState` 不收 `semantic`（它只产确定性那半），故 semantic 槽位按
// 真实落盘形状手工挂上（`restored.semantic` 就是 `resume-manager.js:49` 读的那个字段）。
const restoredRunState = (runId) => ({
  ...createDeterministicRunState({
    runId,
    stateVersion: 4,
    rounds: 7,
    maxRounds: 1,
    toolStats: new Map([["restored-tool", { calls: 7, failures: 2 }]]),
    todo: { status: "active", items: [{ id: "task-1", status: "done" }] },
  }),
  semantic: { text: "restored semantic directory line", semanticStateVersion: 4 },
});

const textMessage = (text) => ({
  role: "user",
  content: [{ type: "text", text }],
});

test("resume restores run-state cells (stateVersion / todo / semantic) into the next run state", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound(RUN_ID, { round: 0, messages: [textMessage("seed")] });
  // issue #1261（store v2 阶段 2-d）：`.state.json` 已删 ⇒ todo / 语义态的 durable 面是
  // `events` 通道（该 kind 的最后一行 = 当前值）。这一格现在从事件行播种，其余断言不变。
  await store.appendEvent(RUN_ID, {
    eventKey: "todo-update:1",
    kind: "todo-update",
    round: 0,
    payload: { status: "active", items: [{ id: "task-1", status: "done" }] },
  });
  await store.appendEvent(RUN_ID, {
    eventKey: "semantic-state:1",
    kind: "semantic-state",
    round: 0,
    payload: { text: "restored semantic directory line", semanticStateVersion: 4 },
  });

  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runToolLoop({
    provider,
    config: { run: { resume: true, runId: RUN_ID, completion: false } },
    store,
    executeTool: async () => "unused",
  });

  // `stateVersion` 现在**不再持久化**：它只在注入时 +1，快照删后没有任何 durable 来源
  // ⇒ 续跑从 0 重新计数。这条断言钉的是「别拿旧快照那个 4 复活它」。
  assert.equal(result.runState.stateVersion, 0,
    `stateVersion 必须由本次计数重新起算（不许复活旧快照那个 4），实测 ${result.runState.stateVersion}`);
  // `set todoState`：恢复出来的 todo 要在没有 todoStateProvider 时原样带下去
  assert.deepEqual(result.runState.deterministic.todo.items, [{ id: "task-1", status: "done" }]);
  // `set semanticState`：恢复出来的 semantic 同样要活着（版本相同 ⇒ 不该被标 stale）
  assert.match(String(result.runState.semantic?.text ?? ""), /restored semantic directory/);
  assert.equal(result.runState.semantic?.semanticStateVersion, 4);
  // 行为变化（issue #1261，升级指南里写明的那条）：`stateVersion` 不再持久化 ⇒ 续跑第一段
  // 拿不到可比的上一代版本号，语义槽只能保守地标 `stale`。这里**钉住它**（不是放过）：
  // 文本与版本号必须活着（上面两条断言），状态必须显式说"这是旧的"，不许冒充新的。
  assert.equal(result.runState.semantic?.status, "stale",
    `无上一代版本号可比 ⇒ 恢复的语义槽必须显式标 stale，实测 ${JSON.stringify(result.runState.semantic?.status)}`);
});

