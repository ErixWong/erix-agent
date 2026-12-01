// issue #182：预算元数据缺失的一次性诊断事件（model_metadata_missing）。
//
// 背景：宿主不传 contextWindowTokens/maxOutputTokens 时，budgetTokens 推不出来 → 压缩总开关
// 不进入、单轮聚合输出预算（#120）整体关闭、输出截断上限退回 4096，而全链路零告警
// （真机 92 轮 run compaction=0）。本文件锁住「看得见」这件事：
//   无 metadata 装配 → 恰好一条；传齐 metadata → 零条；多轮不重复发。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createAssemblyPort } from "../src/assembly.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { modelMetadataFor, resolveBudgetTokens } from "../src/loop/budget.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";

const EVENT_TYPE = "model_metadata_missing";
// issue #182 约定的 detail 原文（无显式 outputHygiene.limit 时的完整形态）。
const DETAIL = "contextWindowTokens/maxOutputTokens unavailable; compaction and aggregate output"
  + " budget are disabled for this run; output limit falls back to 4096";

function textProvider(text = "done") {
  return createFakeProvider([{ content: [{ type: "text", text }], stopReason: "end_turn" }]);
}

/** 生成 rounds 轮工具调用 + 一轮收尾文本的 provider 脚本。 */
function toolProvider(rounds, idPrefix = "call") {
  return createFakeProvider([
    ...Array.from({ length: rounds }, (_, index) => ({
      content: [{
        type: "tool_use",
        id: `${idPrefix}-${index + 1}`,
        name: "work",
        input: {},
      }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
}

const noticesOf = (events) => events.filter((event) => event.type === EVENT_TYPE);

test("no model metadata assembly emits exactly one model_metadata_missing (issue #182)", async () => {
  const events = [];
  const result = await runDirect({
    provider: textProvider(),
    initialUserMessage: "start",
    executeTool: async () => "unused",
    store: createMemoryTranscriptStore(),
    runId: "metadata-missing-none",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  assert.equal(result.finalText, "done");
  const notices = noticesOf(events);
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0], {
    type: EVENT_TYPE,
    runId: "metadata-missing-none",
    detail: DETAIL,
  });
  // 诊断事件在启动期发出：宿主在任何轮次事件之前就能拿到它。
  assert.equal(events[0].type, EVENT_TYPE);
});

test("the diagnostic also reaches the assemblyPort emit sink and a store-less run", async () => {
  const emitted = [];
  const port = createAssemblyPort({
    modelConfig: { async resolve() { return { model: "slot-model" }; } },
    provider: textProvider(),
    tools: { definitions: [], executeTool: async () => "unused" },
    session: { id: "metadata-missing-port" },
    emit: (type, payload) => emitted.push({ type, payload }),
  });
  await runDirect({ assemblyPort: port, initialUserMessage: "start" });
  assert.deepEqual(emitted.filter((entry) => entry.type === EVENT_TYPE), [{
    type: EVENT_TYPE,
    payload: { type: EVENT_TYPE, runId: "metadata-missing-port", detail: DETAIL },
  }]);

  // 无 store（persistence 全旁路）时元数据缺失同样成立：事件必须照发。
  const events = [];
  await runDirect({
    provider: textProvider(),
    initialUserMessage: "start",
    executeTool: async () => "unused",
    runId: "metadata-missing-storeless",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });
  assert.equal(noticesOf(events).length, 1);
});

test("complete model metadata emits zero model_metadata_missing and keeps compaction enabled", async () => {
  const events = [];
  const result = await runDirect({
    provider: toolProvider(2),
    initialUserMessage: "start",
    // 小窗口 → budgetTokens = 4096 - 512 - max(2000, 410) = 1584，工具输出足以越预算。
    // #498 S3（`metadata` A8）：扁平 `modelMetadata` 已退役，写点搬进规位 `config.metadata.*`
    // （展开相写回 `effectiveOptions.modelMetadata`，`modelMetadataFor` 读侧一字未动）。
    config: { metadata: { modelMetadata: { contextWindowTokens: 4096, maxOutputTokens: 512 } } },
    executeTool: async () => "y".repeat(20000),
    maxRounds: 4,
    completion: false,
    store: createMemoryTranscriptStore(),
    runId: "metadata-missing-complete",
    capabilities: { ports: { strategy: createFoldStatisticalStrategy() }, hooks: { onEvent: (event) => events.push(event) } },
  });

  assert.equal(result.finalText, "done");
  assert.equal(noticesOf(events).length, 0);
  // 反向防回归：metadata 齐 → 压缩确实启用（否则本 issue 的"关掉压缩"就无从对照）。
  assert.ok(
    events.some((event) => event.type === "compaction"),
    "budgetTokens derived from metadata must keep compaction running",
  );
});

test("the diagnostic does not repeat across rounds or runs (issue #182)", async () => {
  const events = [];
  const result = await runDirect({
    provider: toolProvider(5),
    initialUserMessage: "start",
    executeTool: async () => "x".repeat(200),
    maxRounds: 7,
    completion: false,
    store: createMemoryTranscriptStore(),
    runId: "metadata-missing-multiround",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  assert.equal(result.rounds, 6);
  assert.equal(noticesOf(events).length, 1, "多轮运行只允许一条诊断事件");
  assert.equal(events.filter((event) => event.type === "round_start").length, 6);

  // 每个 run 各一条（去重是 run 作用域，不是进程作用域）。
  const second = [];
  await runDirect({
    provider: textProvider(),
    initialUserMessage: "again",
    executeTool: async () => "unused",
    store: createMemoryTranscriptStore(),
    runId: "metadata-missing-second-run",
    capabilities: { hooks: { onEvent: (event) => second.push(event) } },
  });
  assert.equal(noticesOf(second).length, 1);
  assert.equal(second[0].runId, "metadata-missing-second-run");
});

test("partial metadata still disables the budget and reports the resolved output limit", async () => {
  // 只有 contextWindowTokens：computeBudget 需要两个字段，缺 maxOutputTokens 同样推不出预算。
  const events = [];
  await runDirect({
    provider: textProvider(),
    initialUserMessage: "start",
    executeTool: async () => "unused",
    config: { metadata: { modelMetadata: { contextWindowTokens: 131072 } } },
    store: createMemoryTranscriptStore(),
    runId: "metadata-missing-partial",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  const notices = noticesOf(events);
  assert.equal(notices.length, 1);
  assert.equal(
    notices[0].detail,
    "contextWindowTokens/maxOutputTokens unavailable; compaction and aggregate output budget"
      + " are disabled for this run; output limit resolves to 19660",
    "detail 必须报实际解析上限（floor(0.15 × 131072) = 19660），不得谎报 4096",
  );
});

test("an explicit outputHygiene.limit is reported instead of the 4096 fallback", async () => {
  const events = [];
  await runDirect({
    provider: textProvider(),
    initialUserMessage: "start",
    executeTool: async () => "unused",
    outputHygiene: { limit: 1234 },
    store: createMemoryTranscriptStore(),
    runId: "metadata-missing-explicit-limit",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  const notices = noticesOf(events);
  assert.equal(notices.length, 1);
  assert.match(notices[0].detail, /^contextWindowTokens\/maxOutputTokens unavailable/u);
  assert.match(notices[0].detail, /output limit resolves to 1234$/u);
  assert.doesNotMatch(notices[0].detail, /falls back to 4096/u);
});

test("no diagnostic when the host supplies its own budgetTokens (compaction stays on)", async () => {
  const events = [];
  await runDirect({
    provider: textProvider(),
    initialUserMessage: "start",
    executeTool: async () => "unused",
    config: { folding: { context: { budgetTokens: 5000 } } },
    store: createMemoryTranscriptStore(),
    runId: "metadata-missing-explicit-budget",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  assert.equal(noticesOf(events).length, 0);
});

test("complete metadata keeps the derived output limit and budget numbers unchanged", async () => {
  // 防改口径：补上 maxOutputTokens 后，输出截断上限仍是 floor(0.15 × 131072) = 19660（ADR-015），
  // 不得因为走“预算元数据齐备”分支而漂移；同时不得误发诊断事件。
  const store = createMemoryTranscriptStore();
  const events = [];
  const result = await runDirect({
    provider: toolProvider(1),
    initialUserMessage: "start",
    config: { metadata: { modelMetadata: { contextWindowTokens: 131072, maxOutputTokens: 8192 } } },
    executeTool: async () => "a".repeat(20000),
    maxRounds: 3,
    completion: false,
    store,
    runId: "metadata-missing-hygiene-unchanged",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  assert.equal(noticesOf(events).length, 0);
  const stub = String(result.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "call-1")?.content);
  assert.ok(stub.startsWith("a".repeat(19660)), "阈值应为 floor(0.15 × 131072) = 19660");
  assert.ok(!stub.startsWith("a".repeat(19661)), "阈值不得大于 19660");
  assert.match(stub, /完整输出已由引擎归档/u);
});

test("metadata reachable through modelConfig or a metadata-carrying context also silences it", async () => {
  for (const [runId, options] of [
    ["metadata-missing-via-model-config", {
      modelConfig: { async resolve() { return { contextWindowTokens: 32768, maxOutputTokens: 1024 }; } },
    }],
    ["metadata-missing-via-context", {
      // #498 S3: `context` is retired as a top-level option; the data bag lives at
      // `config.folding.context` and the expansion phase writes it back to `effectiveOptions.context`
      // — which is the same object `metadataFor`/`budget.js` dereferences, so this cell still proves
      // "metadata reachable through a metadata-carrying context silences the notice".
      config: { folding: { context: { contextWindowTokens: 32768, maxOutputTokens: 1024 } } },
    }],
  ]) {
    const events = [];
    await runDirect({
      provider: textProvider(),
      initialUserMessage: "start",
      executeTool: async () => "unused",
      store: createMemoryTranscriptStore(),
      runId,
      capabilities: { hooks: { onEvent: (event) => events.push(event) } },
      ...options,
    });
    assert.equal(noticesOf(events).length, 0, runId);
  }
});

test("the diagnostic fires before the first provider call, so a host can bail out early", async () => {
  const seen = [];
  const controller = new AbortController();
  const provider = textProvider();
  // issue #173 PR-B：宿主想提前停机只能用 signal.abort()（抛错不再是控制流，见下一条用例）。
  await assert.rejects(
    runDirect({
      provider,
      initialUserMessage: "start",
      executeTool: async () => "unused",
      store: createMemoryTranscriptStore(),
      runId: "metadata-missing-host-abort",
      signal: controller.signal,
      capabilities: {
        hooks: {
          onEvent: (event) => {
            seen.push(event.type);
            // 宿主看到诊断就停机：证明事件在调 provider 之前就到达。
            if (event.type === EVENT_TYPE) controller.abort();
          },
        },
      },
    }),
  );
  assert.equal(seen[0], EVENT_TYPE);
  assert.equal(provider.requests.length, 0, "诊断事件必须在首次 provider 调用前送达");
});

test("startup diagnostic host-callback throw is isolated and the run continues (issue #173 PR-B)", async () => {
  // PR-A 锁的是「启动期 onEvent 抛错 → 按 fail() 同口径注解终局后抛出」；PR-B 删除了那段：
  // 抛错现在走观察者隔离，run 继续跑完，model_metadata_missing 仍然恰好一条。
  const events = [];
  const observerErrors = [];
  const provider = textProvider();

  const result = await runDirect({
    provider,
    initialUserMessage: "go",
    executeTool: async () => "ok",
    persistence: "none",
    completion: false,
    capabilities: {
      hooks: {
        onEvent: (event) => {
          events.push(event);
          throw new Error("host onEvent blew up");
        },
        onObserverError: (error, context) => observerErrors.push({ error, context }),
      },
    },
  });

  assert.equal(result.finalText, "done");
  assert.deepEqual(result.termination, { reason: "end_turn" }, "抛错不再是拒绝 run 的机制");
  assert.equal(provider.requests.length, 1, "首次 provider 调用照常发生");
  assert.equal(noticesOf(events).length, 1, "去重语义不受抛错影响：仍然恰好一条");
  // onEvent 每条事件都在抛，因此每个事件各记一笔；这里只取启动诊断那一笔
  const notice = observerErrors.filter((entry) => entry.context.type === EVENT_TYPE);
  assert.equal(notice.length, 1);
  assert.equal(notice[0].error.message, "host onEvent blew up");
  assert.equal(notice[0].context.channel, "onEvent");
  assert.equal(notice[0].context.runId, undefined, "未传 runId 时不编造字段");
});

test("startup diagnostic throw plus abort: the abort is the only thing that ends the run (issue #173/#180)", async () => {
  // PR-B 后的口径：抛错被隔离，run 继续；终局由宿主自己的 abort 决定（不再是「startup throw
  // 注解 failed/aborted」），载荷仍按 #180 携带。
  const controller = new AbortController();
  const observerErrors = [];
  await assert.rejects(
    runDirect({
      provider: textProvider(),
      initialUserMessage: "go",
      executeTool: async () => "ok",
      persistence: "none",
      completion: false,
      signal: controller.signal,
      capabilities: {
        hooks: {
          onEvent: () => { controller.abort(); throw new Error("host onEvent blew up"); },
          onObserverError: (error) => observerErrors.push(error),
        },
      },
    }),
    (error) => {
      assert.equal(error.termination.reason, "aborted", "终局来自 abort，不是来自抛错");
      assert.ok(error.usage && typeof error.rounds === "number");
      assert.equal(error.termination.usage, error.usage);
      assert.equal(error.termination.partial, true);
      return true;
    },
  );
  // 抛错至少记一笔（具体笔数取决于 abort 前已发出几个事件，属发射时序细节，不在本用例
  // 承诺范围）；关键是每一笔都是宿主自己的错、终局由 abort 决定。
  assert.ok(observerErrors.length >= 1);
  assert.ok(observerErrors.every((error) => error.message === "host onEvent blew up"));
});

// ── issue #682：引擎侧叶子 `config.metadata.modelMetadata.budgetTokens` ─────────────────────
test("#682 判据：引擎侧预算四态各一格（context > modelMetadata.budgetTokens > 派生 > 关闭）", () => {
  // ① 宿主/CLI 已经解析好的那一格（含 --compact-budget 旗标）最优先，来源原样带出。
  assert.deepEqual(
    resolveBudgetTokens({
      contextBudgetTokens: 8000,
      contextBudgetSource: "flag",
      metadata: { contextWindowTokens: 20000, maxOutputTokens: 2000, budgetTokens: 7000 },
    }),
    { budgetTokens: 8000, source: "flag" },
  );
  // ② 没有 context 预算 ⇒ 引擎叶子（显式值优先于 computeBudget 派生）。
  assert.deepEqual(
    resolveBudgetTokens({
      metadata: { contextWindowTokens: 20000, maxOutputTokens: 2000, budgetTokens: 7000 },
    }),
    { budgetTokens: 7000, source: "config" },
  );
  // ③ 没有显式值 ⇒ 窗口派生（公式本体未动）。
  assert.deepEqual(
    resolveBudgetTokens({ metadata: { contextWindowTokens: 20000, maxOutputTokens: 2000 } }),
    { budgetTokens: 16000, source: "derived" },
  );
  // ④ 既没有显式值也没有窗口 ⇒ 关闭（undefined = 不折叠）。
  assert.deepEqual(
    resolveBudgetTokens({ metadata: { maxOutputTokens: 2000 } }),
    { budgetTokens: undefined, source: "disabled" },
  );
  // 只带 budgetTokens 的载体也必须被 modelMetadataFor 认出来（以前它被整个跳过）。
  assert.deepEqual(
    modelMetadataFor({ modelMetadata: { budgetTokens: 1234 } }),
    { budgetTokens: 1234 },
  );
});

test("#682 判据：modelMetadata.budgetTokens 真的被引擎消费（小预算触发折叠、无缺失事件）", async () => {
  const events = [];
  const provider = createFakeProvider([
    ...Array.from({ length: 3 }, (_, index) => ({
      content: [{ type: "tool_use", id: `budget-leaf-${index}`, name: "work", input: {} }],
      stopReason: "tool_use",
    })),
    ...Array.from({ length: 6 }, () => ({
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
    })),
  ]);
  const result = await runDirect({
    provider,
    seed: "start",
    executeTool: async () => "x".repeat(2000),
    config: { run: { completion: false }, metadata: { modelMetadata: { budgetTokens: 64 } } },
    store: createMemoryTranscriptStore(),
    runId: "metadata-explicit-budget-leaf",
    capabilities: { ports: { strategy: createFoldStatisticalStrategy() }, hooks: { onEvent: (event) => events.push(event) } },
  });

  assert.equal(result.finalText, "done");
  assert.equal(noticesOf(events).length, 0, "有显式预算 ⇒ 不是「预算元数据缺失」");
  assert.ok(
    events.some((event) => event.type === "compaction"),
    "预算 64 必须真的触发折叠（显式值被消费，而不是被当成没配）",
  );
});

test("#682 判据：非法 modelMetadata.budgetTokens 在 config 闸口点名完整路径", async () => {
  for (const value of [0, -1, 1.5, "4096", true]) {
    await assert.rejects(
      runDirect({
        provider: textProvider(),
        seed: "start",
        executeTool: async () => "unused",
        config: { metadata: { modelMetadata: { budgetTokens: value } } },
        store: createMemoryTranscriptStore(),
        runId: "metadata-bad-budget-leaf",
      }),
      /config\.metadata\.modelMetadata\.budgetTokens must be a positive integer/u,
      `非法值 ${JSON.stringify(value)} 必须在 config 闸口被拒`,
    );
  }
  // 反向证：合法正整数被接受（且不需要窗口）。
  const events = [];
  const result = await runDirect({
    provider: textProvider(),
    seed: "start",
    executeTool: async () => "unused",
    config: { metadata: { modelMetadata: { budgetTokens: 5000 } } },
    store: createMemoryTranscriptStore(),
    runId: "metadata-good-budget-leaf",
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });
  assert.equal(result.finalText, "done");
  assert.equal(noticesOf(events).length, 0);
});
