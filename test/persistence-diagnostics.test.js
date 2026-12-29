import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { createRunStateEventWriter } from "../src/loop/run-state-events.js";

// issue #78 立的「必需面」 originally 只有账本追加/读出两格；issue #1261（阶段 2-d 评审①）把
// events 通道也升为必需 —— 快照通道删除后它是「账本重算不出的事实」的唯一 durable 归宿。
// issue #1270（阶段 3-a-1）把 messages 通道也升为必需 ⇒ 本文件那条「缺必需方法 ⇒ 启动期 TypeError」的钉子**同时**覆盖这六格。
const REQUIRED_STORE_METHODS = [
  "appendRound",
  "load",
  "appendEvent",
  "loadEvents",
  "appendMessage",
  "loadMessages",
];

// issue #78 时代的「可选 run-state 方法」名单：issue #1261（阶段 2-d）起这四个方法已从
// 契约面删除，而 `events` 通道反过来升为**必需**面 ⇒ 本文件里「最小 store」的定义随之改变。
const RETIRED_STORE_METHODS = [
  "saveRunState",
  "loadRunState",
  "markRunState",
  "loadRunStateStatus",
];

function fullStore() {
  return createMemoryTranscriptStore();
}

function textProvider(text = "done") {
  return createFakeProvider([{
    content: [{ type: "text", text }],
    stopReason: "end_turn",
  }]);
}

function toolProvider(id = "tool-1") {
  return createFakeProvider([{
    content: [{ type: "tool_use", id, name: "work", input: {} }],
    stopReason: "tool_use",
  }]);
}

test("required persistence validates required store methods before provider or tool execution", async () => {
  for (const missing of REQUIRED_STORE_METHODS) {
    const store = fullStore();
    delete store[missing];
    const provider = textProvider();
    let executions = 0;

    await assert.rejects(
      runDirect({
        provider,
        store,
        runId: `missing-${missing}`,
        initialUserMessage: "validate",
        executeTool: async () => {
          executions += 1;
          return "unreachable";
        },
      }),
      (error) => error instanceof TypeError
        && error.message.includes(missing)
        && error.message.includes("required persistence store is missing methods"),
    );
    assert.equal(provider.requests.length, 0, missing);
    assert.equal(executions, 0, missing);
  }
});

test("已删除的快照四方法缺席不影响启动；必需六法逐个缺席则启动即拒（issue #78 → #1261 → #1270）", async () => {
  // 旧口径（#78）：run-state 那组是可选能力，缺席照常跑完。issue #1261 把这组方法整个删掉
  // ⇒ 缺席仍是合法的（它们本来就不该存在），但**新增**的必需面缺席必须当场拒。
  for (const missing of RETIRED_STORE_METHODS) {
    const store = fullStore();
    delete store[missing];
    const result = await runDirect({
      provider: textProvider(),
      store,
      runId: `missing-retired-${missing}`,
      initialUserMessage: "validate",
      executeTool: async () => "unused",
    });
    assert.equal(result.finalText, "done", missing);
  }
  for (const missing of REQUIRED_STORE_METHODS) {
    const store = fullStore();
    delete store[missing];
    await assert.rejects(
      runDirect({
        provider: textProvider(),
        store,
        runId: `missing-required-${missing}`,
        initialUserMessage: "validate",
        executeTool: async () => "unused",
      }),
      (error) => error instanceof TypeError && error.message.includes(missing),
      `缺必需方法 ${missing} 必须启动期 TypeError`,
    );
  }
});

test("required persistence retries appendRound and terminates with a transcript diagnostic", async () => {
  const store = fullStore();
  let appendAttempts = 0;
  const originalAppendRound = store.appendRound.bind(store);
  store.appendRound = async (runId, record) => {
    appendAttempts += 1;
    if (appendAttempts > 1) throw new Error("transcript unavailable");
    return originalAppendRound(runId, record);
  };
  const events = [];
  const sleeps = [];
  const provider = createFakeProvider([
    {
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
    },
  ]);

  await assert.rejects(
    runDirect({
      provider,
      store,
      runId: "append-failure",
      initialUserMessage: "persist",
      executeTool: async () => "unused",
      completion: false,
      config: { timing: { retry: { attempts: 2, backoffBaseMs: 1, backoffMaxMs: 2 } } },
      capabilities: { ports: { sleepImpl: async (ms) => sleeps.push(ms) } },
      diagnostics: { error: (event) => events.push(event) },
    }),
    (error) => error.termination?.reason === "persistence_failed"
      && error.operation === "appendRound"
      && error.phase === "transcript"
      && error.sideEffect === "not_started",
  );
  assert.equal(provider.requests.length, 1);
  assert.equal(appendAttempts, 4);
  assert.deepEqual(sleeps, [1, 2]);
  assert.deepEqual(
    events.map(({ type, phase, operation, runId, fatal, sideEffect }) => (
      { type, phase, operation, runId, fatal, sideEffect }
    )),
    [{
      type: "persistence_error",
      phase: "transcript",
      operation: "appendRound",
      runId: "append-failure",
      fatal: true,
      sideEffect: "not_started",
    }],
  );
});

// 载体已退役（#838 S2），上述四格随之退役。

test("appendRound failure after a tool preserves the result in the recovery ledger", async () => {
  const store = fullStore();
  const originalAppendRound = store.appendRound.bind(store);
  // 工单 261021 写侧之后，一轮里不再只有一条 `appendRound`：本轮 assistant 正文行（seq 0）在
  // **工具执行前**就落盘，工具结果行（seq 1）才是「工具已经执行」之后的那一条。
  // 结果行拒写后，`tool-result-unledgered` 恢复行是其正文载体；只对带走 `tool_result` 的行注入故障。
  store.appendRound = async (runId, record) => {
    const carriesToolResult = (record.messages ?? []).some((message) => (
      (Array.isArray(message?.content) ? message.content : [])
        .some((block) => block?.type === "tool_result")
    ));
    if (record.round === 1 && carriesToolResult) throw new Error("transcript unavailable after tool");
    return originalAppendRound(runId, record);
  };
  // issue #1274（阶段 3-a-2）：结果行现在走 `appendMessage`（messages 侧车）⇒ 故障注入跟着换道。
  // 本格钉的是「**工具已执行、结果行写不进账本** ⇒ 正文进恢复行 + 经 diagnostics 暴露」，
  // 与那个行落在哪个容器无关；只注入 `appendRound` 会让故障静默不发生（那一写根本没走过那条腿）。
  const originalAppendMessage = store.appendMessage.bind(store);
  store.appendMessage = async (runId, record) => {
    const carriesToolResult = (Array.isArray(record?.message?.content) ? record.message.content : [])
      .some((block) => block?.type === "tool_result");
    if (record?.round === 1 && carriesToolResult) throw new Error("transcript unavailable after tool");
    return originalAppendMessage(runId, record);
  };
  const events = [];
  let executions = 0;

  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "append-after-tool", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    store,
    runId: "append-after-tool",
    initialUserMessage: "work",
    executeTool: async () => {
      executions += 1;
      return "executed";
    },
    completion: false,
    diagnostics: { error: (event) => events.push(event) },
  });
  assert.equal(result.finalText, "done");
  assert.equal(provider.requests.length, 2);
  assert.equal(executions, 1);
  const recovered = (await store.listRecoveryRows("append-after-tool"))
    .filter((row) => row.recoveryEvent === "tool-result-unledgered");
  assert.equal(recovered.length, 1, "无法写消息行的结果必须恰有一条恢复行");
  assert.equal(recovered[0].toolResult.content, "executed",
    "恢复行必须保留本次执行的正文，而不是声称执行状态未知");
  assert.ok(events.some((event) => event.operation === "appendRound" || event.operation === "appendMessage"),
    // issue #1274：换道后那条失败写叫 `appendMessage`；两种都认（回落腿 / 旧宿主仍是 `appendRound`），
    // 但必须有一条点名失败操作的诊断——「静默丢掉一行」不许过。
    "结果行写入失败仍必须经 diagnostics 暴露");
});

test("appendRound failure preserves the independent failed run-state", async () => {
  const store = fullStore();
  store.appendRound = async () => {
    throw new Error("transcript unavailable");
  };

  await assert.rejects(
    runDirect({
      provider: textProvider("done"),
      store,
      runId: "append-failure-state",
      initialUserMessage: "persist",
      executeTool: async () => "unused",
      completion: false,
      config: { timing: { retry: { attempts: 0 } } },
    }),
    (error) => error.termination?.reason === "persistence_failed"
      && error.operation === "appendRound",
  );

  // issue #1261：`.state.json` 状态槽已删 ⇒ 终态由**抛出的错误**派生（升级指南那条映射），
  // 而这一格真正还有信息量的 durable 断言是：appendRound 全抛 ⇒ 账本里没留下半截轮记录。
  assert.equal(store.loadRunState, undefined, "引擎不再依赖 run-state 读口（store 上没有也不该有）");
  assert.equal((await store.load("append-failure-state")).length, 0,
    "appendRound 一直失败 ⇒ 不许留下半截轮记录");
});

test("none persistence mode is a no-op even with an incomplete failing store", async () => {
  let calls = 0;
  const result = await runDirect({
    provider: textProvider("no persistence needed"),
    store: {
      appendRound: async () => {
        calls += 1;
        throw new Error("must not be called");
      },
    },
    persistence: "none",
    runId: "none-mode",
    initialUserMessage: "run once",
    executeTool: async () => "unused",
  });

  assert.equal(result.finalText, "no persistence needed");
  assert.equal(calls, 0);
});

test("persistence_error events carry the port field", async () => {
  const store = fullStore();
  store.appendRound = async () => {
    throw new Error("append down");
  };
  const events = [];
  await assert.rejects(
    runDirect({
      provider: textProvider(),
      store,
      runId: "port-field",
      initialUserMessage: "work",
      executeTool: async () => "unused",
      diagnostics: { error: (event) => events.push(event) },
    }),
    (error) => error.termination?.reason === "persistence_failed",
  );
  const event = events.at(-1);
  assert.equal(event.type, "persistence_error");
  assert.equal(event.port, "transcript");
});

test("diagnostics sink failure is recorded in result.unpersisted as a delivery failure", async () => {
  const store = fullStore();
  let sinkCalls = 0;
  const sinkErrors = [];
  const result = await runDirect({
    provider: textProvider("sink broken"),
    store,
    runId: "sink-failure",
    initialUserMessage: "work",
    executeTool: async () => "unused",
    diagnostics: {
      error: () => {
        sinkCalls += 1;
        throw new Error("sink exploded");
      },
    },
    // 观察者通道仍正常：保证 loop 不会因缺 diagnostics 语义而改变终止行为。
    capabilities: {
      hooks: {
        onPersistenceError: (error) => {
          sinkErrors.push(error);
        },
      },
    },
  });

  // run 本身正常完成（sink 失败不改变主流程语义）
  assert.equal(result.finalText, "sink broken");
  assert.equal(sinkCalls, 0); // 本场景无持久化失败，sink 不该被调
  assert.deepEqual(result.unpersisted, []);
  assert.deepEqual(result.completionErrors, []);

  // 真正的 teeth：持久化失败 + sink 抛错 → delivery_failure 必须进账单
  const failingStore = fullStore();
  failingStore.appendRound = async () => {
    throw new Error("append down");
  };
  const events = [];
  const result2 = await runDirect({
    provider: textProvider(),
    store: failingStore,
    runId: "sink-failure-real",
    initialUserMessage: "work",
    executeTool: async () => "unused",
    completion: false,
    diagnostics: {
      error: (event) => {
        events.push(event);
        throw new Error("sink exploded too");
      },
    },
  }).catch((error) => error);

  assert.equal(result2?.termination?.reason ?? result2?.code, "persistence_failed");
  assert.equal(events.length, 1);
  // 异常终止时账单必须挂在异常上（run 不会返回 result）
  const ledgerEntries = result2?.unpersisted ?? [];
  assert.ok(ledgerEntries.length > 0, "terminated run must carry the ledger on the exception");
  const delivery = ledgerEntries.find((entry) => entry.kind === "delivery_failure");
  assert.equal(delivery?.port, "diagnostics");
  assert.equal(delivery?.failedEvent?.port, "transcript");
  assert.equal(delivery?.error?.message, "sink exploded too");
  assert.equal(delivery?.failedEvent?.operation, "appendRound");
  const persisted = ledgerEntries.find((entry) => entry.kind === "persistence_error");
  assert.equal(persisted?.port, "transcript");
  assert.equal(persisted?.operation, "appendRound");
});

test("happy-path result always exposes unpersisted and completionErrors", async () => {
  const result = await runDirect({
    provider: textProvider("clean run"),
    store: fullStore(),
    runId: "ledger-schema",
    initialUserMessage: "work",
    executeTool: async () => "unused",
  });
  assert.deepEqual(result.unpersisted, []);
  assert.deepEqual(result.completionErrors, []);
  assert.ok(Object.isFrozen(Object.getPrototypeOf(result)) || Array.isArray(result.unpersisted));
});

test("minimal store (required surface only) runs to completion with one-shot capability diagnostics (issue #78)", async () => {
  // issue #1261（阶段 2-d 评审①）+ #1270（阶段 3-a-1）：必需面是 appendRound/load **+ appendEvent/
  // loadEvents + appendMessage/loadMessages** ⇒ 这个「最小 store」必须给全六格，否则装配期就拒。
  const store = {
    appendRound: async () => {},
    load: async () => [],
    appendEvent: async () => true,
    loadEvents: async () => [],
    appendMessage: async () => true,
    loadMessages: async () => [],
  };
  // 已删除的四个快照方法一格都不许在场（契约面守卫同口径，这里再钉一次本地事实）。
  for (const method of RETIRED_STORE_METHODS) {
    assert.equal(store[method], undefined, `最小 store 不该还带已删除的 ${method}`);
  }
  const events = [];
  let executions = 0;
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "tool-1", name: "work", input: {} }],
      stopReason: "tool_use",
    },
    {
      content: [{ type: "text", text: "minimal store done" }],
      stopReason: "end_turn",
    },
  ]);

  const result = await runDirect({
    provider,
    store,
    runId: "minimal-store-run",
    initialUserMessage: "work",
    executeTool: async () => {
      executions += 1;
      return "worked";
    },
    completion: false,
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  // run 正常执行（含工具调用），仅不支持 run-state resume
  assert.equal(result.finalText, "minimal store done");
  assert.equal(executions, 1);
  assert.equal(provider.requests.length, 2);
  assert.equal(result.unpersisted.length, 0);

  // 缺失的可选 run-state 与恢复行方法各只诊断一次（不每轮刷屏）。
  const degraded = events.filter((event) => event.type === "persistence_capability_degraded");
  // issue #769 R3（A/C1）：fresh start（`resume !== true`）要清上一代的恢复行，而最小 store
  // 没有 `clearRecoveryRows` ⇒ 一条降级诊断。它是**载重的**：没实现就等于本宿主放弃了同 runId
  // 的代际隔离，必须能在事件流里看到这句话。
  // issue #1273：引擎不再每跑一个工具写一条 `tool-executed` 恢复行 ⇒ 干净 run 不再走 `appendRecoveryRow`；
  // 那一格只在「结果行写失败需兜底」时才被触达（那一形的能力位降级另有测试钉住）⇒ 本场景只剩 1 格。
  assert.equal(degraded.length, 1, `降级诊断总数必须为 1，实际：${degraded.map((e) => e.method).join(",")}`);
  const byMethod = new Map(degraded.map((event) => [event.method, event]));
  for (const method of ["clearRecoveryRows"]) {
    assert.ok(byMethod.has(method), `必须诊断缺失的 ${method}`);
    const event = byMethod.get(method);
    assert.equal(event.runId, "minimal-store-run");
    assert.match(event.detail, new RegExp(method), "detail 必须点名缺失方法");
  }
});

// ── issue #1261（阶段 2-d 评审 ①）：events 通道是**唯一**持久化面 ⇒ 写侧对齐 appendRound 纪律 ──
// 修前的口径是「辅助通道，抖动不判失败」，理由是快照那一腿照写；快照通道已删，这个理由不
// 存在了。下面两条把新口径钉住：写失败 ⇒ 致命；能力缺席 ⇒ 响亮降级诊断（不再静默）。
const TODO_V1 = { status: "ok", items: [{ id: "t1", status: "done" }] };
const TODO_V2 = { status: "ok", items: [{ id: "t1", status: "done" }, { id: "t2", status: "pending" }] };

test("events 通道写失败 ⇒ 重试耗尽后判 persistence_failed（issue #1261 评审①）", async () => {
  const store = fullStore();
  let attempts = 0;
  store.appendEvent = async () => {
    attempts += 1;
    throw new Error("event channel unavailable");
  };
  /** @type {any[]} */
  const diagnostics = [];
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);

  await assert.rejects(
    runDirect({
      provider,
      store,
      runId: "event-write-failure",
      initialUserMessage: "persist",
      executeTool: async () => "unused",
      // todo 是「账本重算不出」的事实 ⇒ 给了 provider 首轮就必有一行要写（同 1257 的写侧判据）。
      todoStateProvider: () => TODO_V1,
      completion: false,
      config: { timing: { retry: { attempts: 2, backoffBaseMs: 1, backoffMaxMs: 2 } } },
      diagnostics: { error: (event) => diagnostics.push(event) },
    }),
    (error) => error.termination?.reason === "persistence_failed"
      && error.operation === "appendEvent"
      && error.phase === "transcript",
  );
  assert.ok(attempts >= 2, `写失败必须走重试链（与 appendRound 同一配置），实际尝试 ${attempts} 次`);
  assert.ok(
    diagnostics.some((event) => event.type === "persistence_error"
      && event.operation === "appendEvent" && event.fatal === true),
    `必须有一条 fatal 的 appendEvent persistence_error，实得：`
      + JSON.stringify(diagnostics.map((event) => [event.type, event.operation, event.fatal])),
  );
});

test("运行中摘掉 appendEvent ⇒ 一条响亮的 capability 降级诊断（issue #1261 评审①）", async () => {
  const store = fullStore();
  const originalAppendRound = store.appendRound.bind(store);
  let roundsSeen = 0;
  store.appendRound = async (runId, record) => {
    roundsSeen += 1;
    return originalAppendRound(runId, record);
  };
  // 装配期已把 events 列为必需面，因此「没有 appendEvent」只能来自运行中被删（宿主自研 store
  // 中途改形）：第一行事件落地后把能力摘掉 ⇒ 下一次有事实要写时必须发
  // `persistence_capability_degraded`，而不是静默丢掉这一腿（修前那条就是静默 return []）。
  const originalAppendEvent = store.appendEvent.bind(store);
  let eventWrites = 0;
  store.appendEvent = async (runId, event) => {
    const written = await originalAppendEvent(runId, event);
    if (++eventWrites === 1) delete store.appendEvent;
    return written;
  };
  /** @type {any[]} */
  const events = [];
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "tool-1", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "tool_use", id: "tool-2", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "carried on" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    store,
    runId: "event-capability-absent",
    initialUserMessage: "persist",
    executeTool: async () => "unused",
    // 每轮给一份**不同**的清单 ⇒ 每轮都确有不可重算事实要写（同 1257 的写侧判据）。
    todoStateProvider: () => ({
      status: "ok",
      items: Array.from({ length: roundsSeen + 1 }, (_unused, index) => ({
        id: `t${index + 1}`, status: index === 0 ? "done" : "pending",
      })),
    }),
    completion: false,
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  assert.equal(result.finalText, "carried on", "能力缺席只降级，不把 run 判死");
  assert.ok(store.appendEvent === undefined, "前置：appendEvent 确实已被摘掉");
  assert.ok(roundsSeen >= 2, `前置：至少要跑到第二轮才有「先写后缺」的窗口，实得 ${roundsSeen} 轮`);
  const degraded = events.filter((event) => event.type === "persistence_capability_degraded");
  assert.ok(
    degraded.some((event) => event.method === "appendEvent"),
    `必须点名 appendEvent 缺席，实得：${JSON.stringify(degraded.map((event) => event.method))}`,
  );
});

// 评审二轮 finding 1（P1）：`appendEvent` 失败原先一律报 `sideEffect: "not_started"`，但
// `refreshRunState()` 的轮末调用点在轮记录 `appendRound` **之前** ⇒ 工具已执行、账本未提交时，
// 这个字段会骗宿主「整轮可安全重放」。现在 `appendEvent` 与 `appendRound` 同一口径。
//
// 证法分三面：
//   · 口径守卫（源码级）：`sideEffect` 的分支必须让两个方法共用 `toolExecutedThisRound`，
//     并钉住「轮末事件写早于轮记录提交」这个前提（写点顺序变了，本条要红，因为前提没了）。
//   · 行为面 A：本轮**没**执行工具时，事件写失败仍必须是 `not_started`（防过度修正成一律就绪）。
//   · 行为面 B：失败前已落盘的事件行**不回滚**，且错误里带出这一批已落的行数。
test("事件写失败的 sideEffect 口径与 appendRound 一致（源码守卫，评审二轮 finding 1）", () => {
  const source = readFileSync(new URL("../src/loop/orchestrator.js", import.meta.url), "utf8");
  const branch = /const sideEffect = method === "appendRound"[^\n]*\n[^\n]*toolExecutedThisRound[^\n]*/u.exec(source);
  assert.ok(branch, "读不到 `sideEffect` 的判定分支 —— persistClassified 的形状改了，本守卫失效");
  assert.ok(/method === "appendEvent"/u.test(branch[0]),
    "appendEvent 必须与 appendRound 共用 toolExecutedThisRound 分支，否则工具已执行时报 not_started 会误导重放");
  // 只比「同一轮末路径」上的先后：先定位轮末那次 refreshRunState（它后面紧跟本单的注释），
  // 再取它**之后**最近的轮记录写点 —— 文件里更早处还有 guard/取消路径的 appendRound，不能拿来比。
  const refreshAt = source.indexOf("await refreshRunState();\n    // issue #1261");
  assert.ok(refreshAt > 0, "读不到轮末那次 refreshRunState 的调用点（后面应紧跟本单的注释）");
  const appendAt = source.indexOf('persist("appendRound", runId, record)', refreshAt);
  assert.ok(appendAt > refreshAt,
    `轮末事件写必须早于轮记录提交（实得 refreshRunState@${refreshAt} 之后找不到轮记录写点：${appendAt}）`
    + " —— 这个先后关系就是 sideEffect 必须查 toolExecutedThisRound 的理由");
});

test("本轮没执行工具时，事件写失败仍报 not_started（防过度修正，评审二轮 finding 1）", async () => {
  const store = fullStore();
  store.appendEvent = async () => { throw new Error("event channel unavailable"); };
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  let executions = 0;
  await assert.rejects(
    runDirect({
      provider,
      store,
      runId: "event-write-no-tool",
      initialUserMessage: "persist",
      executeTool: async () => { executions += 1; return "unused"; },
      todoStateProvider: () => TODO_V1,
      completion: false,
      config: { timing: { retry: { attempts: 1, backoffBaseMs: 1, backoffMaxMs: 1 } } },
    }),
    (error) => error.termination?.reason === "persistence_failed"
      && error.operation === "appendEvent"
      && error.sideEffect === "not_started"
      && error.eventRowsWrittenBeforeFailure === 0,
    "没有工具副作用时仍要报 not_started，且本批一行都没落",
  );
  assert.equal(executions, 0, "前置：这一跑确实没执行任何工具");
  assert.deepEqual(await store.loadEvents("event-write-no-tool"), [], "一行都不该在盘上");
});

// 评审三轮 finding 1：上一版只覆盖了 `not_started` 那一半。真实路径确实存在——
// `refreshRunState()` 在轮末（`orchestrator.js:6709`，紧接轮记录之前）会**重读** `todoStateProvider`
// （:3757-3760）并可能写一行 `todo-update`（`run-state-events.js` 的 todoUpdate 格），而那时
// `toolExecutedThisRound` 已经是 true。构造完全不伪造：在 `executeTool` 里把事件通道换成必失败，
// 本轮工具执行之后那次 refresh 就撞上它。
test("工具执行之后的那次事件写失败 ⇒ sideEffect 是真的 executed_uncommitted（评审三轮 finding 1）", async () => {
  const store = fullStore();
  let toolExecutions = 0;
  let todoVersion = 0;
  /** @type {any[]} */
  const diagnostics = [];
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "tool-1", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "unreachable" }], stopReason: "end_turn" },
  ]);

  await assert.rejects(
    runDirect({
      provider,
      store,
      runId: "event-write-after-tool-real",
      initialUserMessage: "persist",
      // 工具跑完的那一刻把事件通道换成必失败 ⇒ 撞上的必然是**工具之后**的那次 refresh。
      executeTool: async () => {
        toolExecutions += 1;
        store.appendEvent = async () => { throw new Error("event channel unavailable"); };
        return "worked";
      },
      // 每轮给一份新清单 ⇒ 轮末那次 refresh 必然有事实要写（同 1257 的写侧判据）。
      todoStateProvider: () => ({
        status: "ok",
        items: [{ id: `t${++todoVersion}`, status: "done" }],
      }),
      completion: false,
      config: {
        run: { completion: false },
        timing: { retry: { attempts: 1, backoffBaseMs: 1, backoffMaxMs: 1 } },
      },
      diagnostics: { error: (event) => diagnostics.push(event) },
    }),
    (error) => error.termination?.reason === "persistence_failed"
      && error.operation === "appendEvent"
      && error.sideEffect === "executed_uncommitted",
    "工具已执行之后失败必须报 executed_uncommitted —— 报 not_started 就是在骗宿主「整轮可安全重放」",
  );
  assert.equal(toolExecutions, 1, "前置：工具确实跑过一次，副作用已发生");
  assert.ok(
    diagnostics.some((event) => event.type === "persistence_error"
      && event.operation === "appendEvent" && event.sideEffect === "executed_uncommitted"),
    "诊断事件必须同口径，实得："
      + JSON.stringify(diagnostics.map((event) => [event.operation, event.sideEffect])),
  );
});

// 评审三轮 finding 1 附带项：上一版只钉了「全失败 ⇒ 0」，没覆盖同批部分成功。
// 实测（`store.appendEvent` 观察者）给出两件事：
//   · 一个 run 的**准备阶段**（事件行 `round: 0`）会有**多行同批**（`todo-update` ×2 +
//     `semantic-state`），而**轮内**的 refresh 每批只有 1 行（`todo-update`）；
//   · 写失败走 `persist("appendEvent", ...)`：**重试耗尽即致命**（`persistence_failed`），
//     准备阶段与轮内同一档（评审四轮订正：先前「准备阶段非致命」的结论是错的——那次测试只让
//     第二次调用失败一次，被 `retry.attempts: 1` 的重试救回了）。
// ⇒ 致命批上 `eventRowsWrittenBeforeFailure` 可以非零：失败行之后同批其余行仍照写（见本文件下面
//   那条「重试耗尽」用例）。批语义本身（首条失败后其余行照写、成功的不回滚）由下面的单元级用例钉死。
test("writer 批语义：单条失败后同批其余行照写，成功的行不回滚（评审三轮 finding 1 附带项）", async () => {
  /** @type {any[]} */
  const rows = [];
  let attempts = 0;
  const writer = createRunStateEventWriter({
    appendEvent: async (record) => {
      attempts += 1;
      if (attempts === 2) throw new Error("second row unavailable");
      rows.push(record);
    },
    now: () => "t",
  });
  // 一次 `syncRunState` 里同时变三个事实 ⇒ 同批三行（白板 / todo / 语义槽）。
  const writtenRows = await writer.syncRunState({
    asOfRound: 1,
    deterministic: {
      budget: { rounds: 1 },
      board: "板 v1",
      todo: { status: "ok", items: [{ id: "t1", status: "done" }] },
    },
    semantic: { status: "ok", text: "小抄 v1", semanticStateVersion: 1 },
  });
  assert.ok(attempts >= 3, `前置：同批必须试到第三行（实得 attempts=${attempts}）`);
  assert.ok(rows.length >= 2, `失败的行不算，其余必须照写（实得成功 ${rows.length} 行）`);
  assert.equal(new Set(rows.map((row) => row.kind)).size, rows.length,
    "每种事实各一行，且成功的那几行 kinds 不许互相覆盖（不回滚的正面证据）");
  // 返回值是这一批交回的行（数组）；关键是**单条失败没把整批吞掉**：交回的行数必须
  // 与成功写出的行数一致，且至少两行（失败那条之外的那些）。
  assert.ok(Array.isArray(writtenRows), `返回值必须是行数组（实得 ${typeof writtenRows}）`);
  // 实测语义：交回的是**尝试过的全部行**（含失败那行），真正落盘的只有成功的那些。
  // 两者相减必须恰好是失败的那一条 —— 这就是「不回滚、也不虚报」的对账口径。
  assert.equal(attempts, writtenRows.length,
    `交回行数必须等于尝试次数（${writtenRows.length} vs ${attempts}）`);
  assert.equal(rows.length, attempts - 1,
    `落盘行数必须等于「尝试数 - 失败那一条」（落盘 ${rows.length} vs 尝试 ${attempts}）`);
  assert.ok(rows.length >= 2, "同批至少两行照写（单条失败不短路整批）");
});

// 评审四轮 finding 1：上一版这条**测的是重试成功**——`timing.retry.attempts: 1` 在引擎侧
// 是 `retryAttempts = 1`（`orchestrator.js:976-980`，循环 `attempt <= retryAttempts` ⇒ 同一调用最多
// 试两次），我只让第二次调用失败 ⇒ 第三次调用其实是**同一行的重试**并被救回，落盘没少一行，
// `calls >= 3` 与 `persisted.length === calls - 1` 都是巧合。⇒ 现在按**记录身份 `eventKey`**
// （`kind:序号`，`run-state-events.js` 的 `allocate`）钉死一条逻辑行「永远失败」，覆盖到重试耗尽，
// 并按**当前契约**断言：发 `persistence_error`、判致命、盘上恰好少那一行、其余照落。
// （上一轮我据此写下的「准备阶段事件写失败是静默的」是**误判**，那条结论已在本条里改对。）
test("引擎侧同批部分成功（重试耗尽）：那一行永久不落盘，其余照落，run 判致命（评审四轮 finding 1）", async () => {
  const store = fullStore();
  const originalAppendEvent = store.appendEvent.bind(store);
  const runId = "event-partial-success";
  const failingKey = "todo-update:2";
  /** @type {string[]} */
  const attemptedKeys = [];
  /** @type {any[]} */
  const diagnostics = [];
  let todoVersion = 0;
  let semanticVersion = 0;
  store.appendEvent = async (rowRunId, event) => {
    attemptedKeys.push(event.eventKey);
    if (event.eventKey === failingKey) throw new Error(`${failingKey} unavailable`); // 重试也失败
    return originalAppendEvent(rowRunId, event);
  };

  await assert.rejects(
    runDirect({
      provider: createFakeProvider([
        { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      ]),
      store,
      runId,
      initialUserMessage: "x".repeat(3000),
      executeTool: async () => "unused",
      maxRounds: 2,
      // todo 每轮换新值 + 语义槽 ⇒ 准备阶段同批写出多行（`todo-update:1/2` + `semantic-state:1`）。
      todoStateProvider: () => ({ status: "ok", items: [{ id: `t${++todoVersion}`, status: "done" }] }),
      semanticStateProvider: () => ({ text: `小抄 v${++semanticVersion}`, version: semanticVersion }),
      completion: false,
      config: {
        run: { completion: false },
        // attempts: 1 ⇒ 引擎侧 retryAttempts=1 ⇒ 失败那一行会被试两次；耗尽后按契约报告并终止。
        timing: { retry: { attempts: 1, backoffBaseMs: 1, backoffMaxMs: 1 } },
      },
      diagnostics: { error: (event) => diagnostics.push(event) },
    }),
    (error) => error.termination?.reason === "persistence_failed"
      && error.operation === "appendEvent"
      && error.sideEffect === "not_started"
      // 致命路径上的**非零**已落盘行数：本批里失败的是 `todo-update:2`（永久失败），writer 捕获后
      // 仍试完同批其余行 ⇒ 后面的 `semantic-state:1` 照写落盘，随后才抛出本批失败。
      // （`todo-update:1` 来自更早的一次同步——每次同步只收集一条 todo 事实，不是本批的。）
      && error.eventRowsWrittenBeforeFailure >= 1,
    "重试耗尽必须按当前契约判 persistence_failed，并带出非零的已落盘行数",
  );

  // 「重试」与「下一逻辑行」用身份区分，不用调用次数：实测序列是
  // [todo-update:1, todo-update:2, todo-update:2, semantic-state:1] —— 第二行试了两次，
  // 第四那次是**另一条逻辑行**，`calls >= 3` 那种计数根本分不开。
  assert.deepEqual(
    attemptedKeys.filter((key) => key === failingKey).length,
    2,
    `失败那一行必须被试到重试耗尽（实得尝试：${JSON.stringify(attemptedKeys)}）`,
  );
  assert.ok(attemptedKeys.includes("semantic-state:1"),
    `失败之后 writer 必须继续试完同批其余行（实得尝试：${JSON.stringify(attemptedKeys)}）`);

  const persisted = (await store.loadEvents(runId)).map((row) => row.eventKey);
  assert.ok(persisted.includes("todo-update:1"), `失败之前写成的那行必须还在盘上，实得 ${JSON.stringify(persisted)}`);
  assert.ok(persisted.includes("semantic-state:1"), `失败之后写成的那行必须在盘上（不回滚），实得 ${JSON.stringify(persisted)}`);
  assert.ok(!persisted.includes(failingKey), `失败那一行必须**永久**不在盘上，实得 ${JSON.stringify(persisted)}`);

  // 报告面：诊断与 unpersisted 账都要有它——「静默丢行」是上一轮的误判，这里钉死反面。
  assert.ok(
    diagnostics.some((event) => event.type === "persistence_error"
      && event.operation === "appendEvent" && event.phase === "transcript"),
    `重试耗尽必须发 persistence_error，实得：${JSON.stringify(diagnostics.map((event) => event.type))}`,
  );
});
