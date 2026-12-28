import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  boundRunState,
  createDeterministicRunState,
  renderRunState,
  RUN_STATE_MAX_CHARS,
  RUN_STATE_MAX_SERIALIZED_BYTES,
  appendRunStateToRequestView,
  upsertRunStateInMessages,
  withSemanticRunState,
} from "../src/run-state.js";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFileTranscriptStore } from "../src/store/file.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";
import { HISTORY_BLOCK_PREFIX } from "../src/compact/history-block.js";
import { projectDurableRunState } from "./helpers/durable-run-state.js";

test("run state carries the persistence bill so a mid-run crash does not lose it (issue #109 修正 4)", () => {
  const state = createDeterministicRunState({
    runId: "bill",
    unpersisted: [
      { ts: "2026-09-17T00:00:00.000Z", kind: "persistence_error", port: "notes", operation: "note_write", phase: "tool", fatal: false, repeat: 4, error: { name: "Error", message: "disk full" } },
      { ts: "2026-09-17T00:00:01.000Z", kind: "persistence_error", port: "transcript", operation: "appendRound", fatal: true, error: { name: "Error", message: "db down" } },
    ],
  });
  assert.equal(state.deterministic.errors.unpersisted.count, 2);
  assert.equal(state.deterministic.errors.unpersisted.items.length, 2);
  assert.equal(state.deterministic.errors.unpersisted.items[0].repeat, 4);
  assert.equal(state.deterministic.errors.unpersisted.items[1].fatal, true);
  // 渲染行只给条数，不把宿主错误正文灌进模型上下文
  const rendered = renderRunState(state);
  assert.match(rendered, /errors=0\/0\/2/u);
  assert.doesNotMatch(rendered, /disk full/u);

  // 条目数封顶，但总数不丢
  const many = createDeterministicRunState({
    runId: "bill-many",
    unpersisted: Array.from({ length: 40 }, (_unused, index) => ({
      ts: "2026-09-17T00:00:00.000Z",
      port: "notes",
      operation: `op-${index}`,
      error: { name: "Error", message: "boom" },
    })),
  });
  assert.equal(many.deterministic.errors.unpersisted.count, 40);
  assert.equal(many.deterministic.errors.unpersisted.items.length, 10);
});


test("run state is bounded and marked when truncated (no agent-side credential redaction)", () => {
  const state = createDeterministicRunState({
    runId: "bounded",
    stateVersion: 3,
    rounds: 12,
    maxRounds: 20,
    toolStats: new Map(
      Array.from({ length: 20 }, (_unused, index) => [`tool-${index}`, { calls: 4, failures: 1 }]),
    ),
    filesWritten: Array.from({ length: 20 }, (_unused, index) => `/tmp/file-${index}.js`),
    foldedRounds: 8,
    navigationRecords: 3,
  });
  // issue #55：agent 层凭据启发式脱敏已退役，凭据样式的 semantic 文本原样渲染——
  // 防敏感信息到达上游 LLM 是 token hub 的职责，不是 run-state 的。
  const withSemantic = withSemanticRunState(state, {
    text: "Bearer sk-secret-value-123456789",
    version: 3,
  });
  const rendered = renderRunState(withSemantic);
  assert.ok(rendered.length <= RUN_STATE_MAX_CHARS);
  assert.match(rendered, /Bearer sk-secret-value-123456789/u);

  // 预算 400→1600 后上面的小 fixture 不再溢出，但截断路径仍必须可达：
  // 宿主 notes 目录形态的长 semantic 文本（1200 字上限）依然超出整块预算。
  const longState = withSemanticRunState(state, {
    text: "note-entry ".repeat(120),
    version: 3,
  });
  const longRendered = renderRunState(longState);

  assert.ok(
    longRendered.length <= RUN_STATE_MAX_CHARS,
    `rendered=${longRendered.length} > RUN_STATE_MAX_CHARS=${RUN_STATE_MAX_CHARS}`,
  );
  assert.match(longRendered, /\[run state truncated\]/u);
  assert.ok(longRendered.endsWith("[/run state]"), "closing marker must survive truncation");

  // 语义目录最长 1200 字符：整块必须放得下；行数封顶时截断必须可见
  const longSemantic = withSemanticRunState(state, {
    text: Array.from({ length: 200 }, (_unused, index) => `note line ${index}`).join("\n"),
    version: 3,
  });
  const longSemanticRendered = renderRunState(longSemantic);
  assert.ok(
    longSemanticRendered.length <= RUN_STATE_MAX_CHARS,
    `rendered=${longSemanticRendered.length} > RUN_STATE_MAX_CHARS=${RUN_STATE_MAX_CHARS}`,
  );
  assert.match(longSemanticRendered, /\.\.\. \(semantic lines truncated: \d+ more\)/u);
});




// issue #315：`state.json` 里那份 `compactionStats` 是只留最后 32 条的窗口，
// 而 run 返回值上那份是全量。窗口大小/丢弃条数/原本条数必须**写在同一份文件里**，
// 读者不读源码也能判断手里这份是全量还是尾巴（不许再靠人数列）。
const compactionStatFixture = (index) => ({
  compacted: true,
  foldedRounds: 1,
  tokensBefore: 1000 + index,
  tokensAfter: 100,
});






test("truncated run state keeps the closing marker so replacement stays idempotent", () => {
  // 2026-09-18 全面评审 M2 回归：超预算时 END_MARKER 曾被截掉，
  // upsert 正则匹配不到旧块 → 第二次 upsert 追加第二个块（上下文累积）。
  const state = createDeterministicRunState({
    runId: "trunc-marker",
    stateVersion: 3,
    rounds: 9,
    maxRounds: 16,
    toolStats: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`very-long-tool-name-${i}-aaaaaaaaaaaaaaaa`, [20, 1]])),
    filesWritten: Array.from({ length: 8 }, (_, i) => `src/very/long/path/component-${i}/bbbbbbbbbbbbbbbbbbbb.js`),
    todo: { status: "active", items: Array.from({ length: 6 }, (_, i) => ({ id: `todo-item-${i}-cccccc`, status: "in_progress" })) },
  });
  const withSemantic = withSemanticRunState(state, {
    text: Array.from({ length: 16 }, (_, i) => `note-key-${i}: ${"value-".repeat(13)}`).join("\n"),
    semanticStateVersion: 1,
  });
  const rendered = renderRunState(withSemantic);

  assert.ok(rendered.length > 1000, "fixture should overflow the old 400 cap");
  assert.ok(rendered.endsWith("[/run state]"), "closing marker must survive truncation");

  const next = renderRunState({ ...withSemantic, stateVersion: 4 });
  const original = [{ role: "user", content: [{ type: "text", text: `摘要\n${rendered}` }] }];
  const once = upsertRunStateInMessages(original, next);
  const twice = upsertRunStateInMessages(once, next);

  assert.equal(
    (twice[0].content[0].text.match(/\[run state deterministic v/gu) ?? []).length,
    1,
    "repeated upserts must replace, not accumulate",
  );
});

test("run state replacement is idempotent across repeated folds", () => {
  const oldState = renderRunState(createDeterministicRunState({
    runId: "replace",
    stateVersion: 1,
    rounds: 4,
    maxRounds: 8,
  }));
  const newState = renderRunState(createDeterministicRunState({
    runId: "replace",
    stateVersion: 2,
    rounds: 7,
    maxRounds: 8,
  }));
  const original = [{
    role: "user",
    content: [{ type: "text", text: `【上下文折叠】历史摘要\n${oldState}` }],
  }];
  const once = upsertRunStateInMessages(original, newState);
  const twice = upsertRunStateInMessages(once, newState);
  const text = twice[0].content[0].text;

  assert.equal((text.match(/\[run state deterministic v1\]/gu) ?? []).length, 1);
  assert.match(text, /run=replace v=2 r=7\/8/u);
  assert.doesNotMatch(text, /run=replace v=1/u);
  assert.deepEqual(twice, once);
});

// issue #1174（设计稿 §3.1）：#1032 起折叠块的前缀是 `【历史层·v1】`，不再是 `【上下文折叠】`；
// 锚点认不得它 ⇒ run-state 块（含白板）根本插不进 messages（#1167 实测计数 0）。
test("run state anchors on the history block 【历史层·v1】 without breaking its prefix identity", () => {
  const rendered = renderRunState(createDeterministicRunState({
    runId: "anchor",
    stateVersion: 2,
    rounds: 3,
    maxRounds: 8,
  }));
  const historyBlockText = `${HISTORY_BLOCK_PREFIX}\n第 1–3 轮 · 旧折标题：旧折正文`;
  const original = [{
    role: "user",
    content: [{ type: "text", text: historyBlockText }],
  }];

  const once = upsertRunStateInMessages(original, rendered);
  assert.notEqual(once, original, "找不到既有 run-state 块时必须把块插进去（不是空转）");
  const blocks = once[0].content;
  assert.equal(blocks.length, 2,
    `历史块那条 user 消息里应前置一个独立正文块（不拼进历史块），实测 ${JSON.stringify(blocks)}`);
  assert.equal(blocks[0].text, rendered, "前置块就是 run-state 块正文");
  assert.equal(blocks[1].text, historyBlockText, "历史块必须逐字不动");
  assert.equal(blocks[1].text.startsWith(HISTORY_BLOCK_PREFIX), true,
    "历史块的身份（startsWith(HISTORY_BLOCK_PREFIX)）不许被破坏——下一折的剥块靠它");
  assert.equal(
    once.map((message) => JSON.stringify(message)).join("\n").split("[run state deterministic v1]").length - 1,
    1,
    "run-state 块只能有一份",
  );
  // 幂等：再 upsert 一次走的是「已有 run-state 块」的替换分支，不堆叠、也不再插块。
  // （替换分支会按 `\n${rendered}\n` 包一层 ⇒ 首轮替换后多两个换行，之后逐字固定。）
  const twice = upsertRunStateInMessages(once, rendered);
  assert.equal(twice[0].content.length, 2, "不得再插第二个 run-state 块");
  assert.equal(twice[0].content[1].text, historyBlockText, "历史块仍然逐字不动");
  assert.equal(
    twice[0].content.map((block) => block.text).join("\n").split("[run state deterministic v1]").length - 1,
    1,
    "run-state 块只能有一份",
  );
  assert.deepEqual(upsertRunStateInMessages(twice, rendered), twice, "替换分支已收敛（逐字固定）");
});

// issue #1174：`summaryRole: "system"` 时历史块是 system 消息 ⇒ upsert 必须同样能锚定/替换
// system 消息里的 run-state 块（只放开 user/system，不得放宽到 assistant/tool）。
test("run state upsert accepts role=system (anchor + replace) but never assistant/tool", () => {
  const rendered = renderRunState(createDeterministicRunState({
    runId: "sys-anchor",
    stateVersion: 1,
    rounds: 2,
    maxRounds: 8,
  }));
  const historyBlockText = `${HISTORY_BLOCK_PREFIX}\n第 1–2 轮 · T：D`;
  const original = [
    { role: "system", content: [{ type: "text", text: historyBlockText }] },
    { role: "assistant", content: [{ type: "text", text: `${HISTORY_BLOCK_PREFIX}\nassistant 里的块不算锚` }] },
    { role: "tool", content: `${HISTORY_BLOCK_PREFIX}\n工具里的块不算锚` },
  ];

  const once = upsertRunStateInMessages(original, rendered);
  assert.notEqual(once, original, "system 消息里的历史块必须能被锚定");
  const systemBlocks = once[0].content;
  assert.equal(systemBlocks.length, 2, `system 消息应前置一个独立正文块，实测 ${JSON.stringify(systemBlocks)}`);
  assert.equal(systemBlocks[0].text, rendered);
  assert.equal(systemBlocks[1].text, historyBlockText, "历史块逐字不动");
  assert.equal(once[1].content.length, 1, "assistant 消息不得被动");
  assert.equal(once[2].content, original[2].content, "tool 消息不得被动");

  // 替换分支：system 消息里已有 run-state 块 ⇒ 整块替换，不堆叠。
  const next = renderRunState(createDeterministicRunState({
    runId: "sys-anchor",
    stateVersion: 2,
    rounds: 3,
    maxRounds: 8,
  }));
  const replaced = upsertRunStateInMessages(once, next);
  assert.equal(replaced[0].content.length, 2, "替换分支不得再插块");
  assert.equal(replaced[0].content[0].text, `\n${next}\n`, "system 消息里的旧 run-state 块被整块替换");
  assert.match(replaced[0].content[0].text, /run=sys-anchor v=2 r=3\/8/u);
  assert.deepEqual(upsertRunStateInMessages(replaced, next), replaced, "替换后收敛（幂等）");
});

// 字面量镜像的一致性：`src/run-state.js` 是底层模块（不许反向依赖 `src/compact/*`）⇒ 两侧各持一份，
// 由本格钉住二者逐字相等（历史块前缀改名就红）。
test("run-state history anchor literal equals HISTORY_BLOCK_PREFIX", () => {
  const rendered = renderRunState(createDeterministicRunState({ runId: "anchor-eq", stateVersion: 1, rounds: 1, maxRounds: 4 }));
  const messages = [{ role: "user", content: [{ type: "text", text: `${HISTORY_BLOCK_PREFIX}\n第 1–2 轮 · T：D` }] }];
  const out = upsertRunStateInMessages(messages, rendered);
  assert.notEqual(out, messages,
    `upsert 必须认得 ${HISTORY_BLOCK_PREFIX} 这个锚点（两侧字面量漂移就会变成空转）`);
});

test("run state request view appends without modifying persistent messages", () => {
  const rendered = "[run state deterministic v1]\n[/run state]";
  const original = [
    { role: "assistant", content: [{ type: "text", text: "先前回复" }] },
    { role: "user", content: [{ type: "text", text: "继续" }] },
  ];

  const view = appendRunStateToRequestView(original, rendered);
  assert.notEqual(view, original);
  assert.deepEqual(view.slice(0, -1), original);
  assert.deepEqual(view.at(-1), {
    role: "user",
    content: [{ type: "text", text: rendered }],
  });
  assert.deepEqual(original, [
    { role: "assistant", content: [{ type: "text", text: "先前回复" }] },
    { role: "user", content: [{ type: "text", text: "继续" }] },
  ]);
});

test("run state request view returns the original input for empty or invalid data", () => {
  const messages = [{ role: "user", content: "继续" }];
  assert.equal(appendRunStateToRequestView(messages, ""), messages);
  assert.equal(appendRunStateToRequestView(messages, 42), messages);
  assert.equal(appendRunStateToRequestView(null, "state"), null);
});

test("run state records tool facts, files, budget prompts, todo status, and persists", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "write-1", name: "writeFile", input: { path: "src/new.js" } }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "write a file",
    executeTool: async () => ({ success: true, data: "written" }),
    maxRounds: 2,
    config: { run: { completion: false } },
    store,
    runId: "facts",
    todoStateProvider: () => ({
      items: [{ id: "task-1", status: "done" }],
    }),
  });
  const state = result.runState;

  assert.equal(state.deterministic.budget.rounds, 2);
  assert.equal(state.deterministic.budget.remainingRounds, 0);
  assert.equal(state.deterministic.budget.lowBudgetPrompted, true);
  assert.deepEqual(state.deterministic.tools, [{
    name: "writeFile",
    calls: 1,
    failures: 0,
  }]);
  assert.deepEqual(state.deterministic.filesWritten, ["src/new.js"]);
  assert.deepEqual(state.deterministic.todo.items, [{ id: "task-1", status: "done" }]);
  // issue #1261：`stateVersion` 只在注入时 +1，不再是落盘字段 ⇒ 这一格退出 durable 断言。
});


test("semantic state with an old version is explicitly stale", () => {
  const state = createDeterministicRunState({ stateVersion: 2 });
  const stale = renderRunState(withSemanticRunState(state, {
    text: "old derived note",
    version: 1,
  }));
  assert.match(stale, /status=stale version=1/u);
});

test("single-session runs keep both counters equal and drain remainingRounds monotonically", async () => {
  const store = createMemoryTranscriptStore();
  // issue #1261（store v2 阶段 2-d）：轮记录上的 `runState` 副本随快照通道删除 ⇒
  // `onRound(record)` 里的 `record.runState` 不复存在。每轮预算现在有两处宿主可见面：
  //   · `round_end` 事件的 `runStateInject.remainingRounds`（本轮请求前实际注入用的剩余轮数）
  //   · 终局 `result.runState.deterministic.budget`（两个计数器）
  // 于是「两计数器恒等 + 剩余轮数单调耗尽」这条判据换到这两面上钉，强度不降。
  const roundsSeen = [];
  const events = [];
  const result = await runDirect({
    provider: createFakeProvider([
      {
        content: [{ type: "tool_use", id: "a", name: "work", input: { step: 1 } }],
        stopReason: "tool_use",
      },
      {
        content: [{ type: "tool_use", id: "b", name: "work", input: { step: 2 } }],
        stopReason: "tool_use",
      },
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "work",
    executeTool: async () => "worked",
    maxRounds: 3,
    config: { run: { completion: false } },
    store,
    runId: "budget-monotonic",
    capabilities: { hooks: {
      onRound: (record) => roundsSeen.push(record.round),
      onEvent: (event) => events.push(event),
    } },
  });

  // 非 resume 单段调用：身份轮号与预算轮数恒等
  assert.deepEqual(roundsSeen, [1, 2, 3], "三轮逐轮落库后 onRound 各触发一次，轮号单调");
  // `runStateInject` 只在**真有注入**的那轮带（无变化的轮次不发这一格），因此它钉的是
  // 「阈值进入点」：maxRounds=3 ⇒ 第一轮请求前剩余就是 2，正是 `remaining <= 2` 的窗口，
  // 必须当场注入并逐字报出剩余轮数。旧的逐轮三元组 [2,1,0] 里「递减到 0」那一半，
  // 现在由终局 `budget.remainingRounds === 0` 钉（下面两条）。
  const lowBudgetInjections = events
    .filter((event) => event?.type === "round_end" && event?.runStateInject?.lowBudget === true)
    .map((event) => [event.round, event.runStateInject.remainingRounds]);
  assert.deepEqual(lowBudgetInjections, [[1, 2]],
    "低预算注入必须发生在剩余 2 轮那一轮，并逐字带出剩余轮数");
  assert.equal(result.termination.reason, "end_turn");
  assert.equal(result.runState.deterministic.budget.rounds, 3, "两个计数器恒等：会话轮数");
  assert.deepEqual(result.runState.deterministic.budget.runRounds, 3);
  assert.match(result.runState.rendered, /r=3\/3 left=0/u);
  assert.doesNotMatch(result.runState.rendered, /session=/u);
});

// 评审④引入、评审二轮 finding 2 更正定位：这条**不是**「同一 run 内逐轮递减」的证据
// （每档只跑一轮，证的是「不同 maxRounds 下首轮的剩余轮数」）。逐轮递减由下面那条
// `round_end.budget` 用例承担。本条保留下来，因为它覆盖的是另一维：注入阈值判断对
// 首轮就生效（`maxRounds` 小到 1 时首轮即低预算），这是逐轮用例覆盖不到的边界。
test("预算扫描：不同 maxRounds 下首轮剩余轮数为 2/1/0（评审④，注入阈值边界）", async () => {
  /** @type {Array<[number, number]>} */
  const observed = [];
  for (const [index, maxRounds] of [3, 2, 1].entries()) {
    const store = createMemoryTranscriptStore();
    const events = [];
    /** @type {number[]} */
    const rounds = [];
    const result = await runDirect({
      provider: createFakeProvider([
        { content: [{ type: "text", text: `done-${index}` }], stopReason: "end_turn" },
      ]),
      initialUserMessage: "work",
      executeTool: async () => "worked",
      maxRounds,
      config: { run: { completion: false } },
      store,
      runId: `budget-scan-${maxRounds}`,
      capabilities: { hooks: {
        onRound: (record) => rounds.push(record.round),
        onEvent: (event) => events.push(event),
      } },
    });
    const injections = events
      .filter((event) => event?.type === "round_end" && event?.runStateInject?.lowBudget === true)
      .map((event) => [event.round, event.runStateInject.remainingRounds]);
    assert.deepEqual(injections, [[1, maxRounds - 1]],
      `maxRounds=${maxRounds} 时首轮必须报出剩余 ${maxRounds - 1} 轮，实得 ${JSON.stringify(injections)}`);
    assert.deepEqual(rounds, [1], "这一 run 只消耗一轮");
    // 两组计数器每轮恒等（非 resume 单段调用：会话轮数 == 本次 run 轮数 == 1）。
    assert.equal(result.runState.deterministic.budget.rounds, 1);
    assert.deepEqual(result.runState.deterministic.budget.runRounds, 1);
    // 终局的剩余轮数是「本次预算 − 本次消耗的轮数」：本扫描每档只消耗一轮 ⇒ 剩余必须是
    // maxRounds-1（跑满才归零，那条由上面 maxRounds=3 跑满三轮的用例钉）。
    assert.equal(result.runState.deterministic.budget.remainingRounds, maxRounds - 1,
      `maxRounds=${maxRounds} 消耗一轮后剩余必须是 ${maxRounds - 1}`);
    observed.push([maxRounds, injections[0][1]]);
  }
  assert.deepEqual(observed, [[3, 2], [2, 1], [1, 0]], "三个预算档位必须覆盖原序列 2→1→0");
});

// 评审⑤：这条随快照通道一起被删过，但它测的**不是**已退役的快照 API —— `boundRunState`
// 仍是导出的公开工具，约束的是内存态 / `result.runState` 这一族对象的序列化体积（快照写点
// 删除后引擎内部不再有调用点，宿主侧仍要拿它 bound）。字节上限、`bounds.reason`、以及
// 「第二道截断必须改窗口账」这三件事因此必须继续有钉子。`validateRunState` 那一格随校验器
// 一起退场，这里不再断言。
test("#315 序列化字节上限与第二道截断的窗口账（boundRunState 仍是公开工具，评审⑤）", () => {
  const state = createDeterministicRunState({
    runId: "window-size-cut",
    compactionStats: Array.from({ length: 40 }, (_unused, index) => compactionStatFixture(index)),
  });
  // 撑爆上限：boundRunState 只负责 bounding，不重新归一化，所以这里直接挂一个大字段。
  const inflated = {
    ...state,
    semantic: { status: "ok", text: "s".repeat(80_000), semanticStateVersion: 0 },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(inflated), "utf8") > RUN_STATE_MAX_SERIALIZED_BYTES,
    "前置：未 bound 的载荷必须真的超过上限，否则本用例是在空集上变绿");
  const bounded = boundRunState(inflated);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") <= RUN_STATE_MAX_SERIALIZED_BYTES,
    "bound 之后必须落回字节上限之内");
  assert.equal(bounded.bounds.reason, "serialized_size");
  assert.equal(bounded.deterministic.compactionStats.length, 8);
  // 窗口账不能停在 32：它必须说真话（limit=8，丢 32 条，原本 40 条）。
  assert.deepEqual(bounded.deterministic.compactionStatsWindow, { limit: 8, dropped: 32, total: 40 });
});

// 评审二轮 finding 2：三点预算扫描证的是「不同 maxRounds 下首轮值」，**不等价于**「同一 run 内
// 逐轮 2→1→0」。修前也没有任何面能证后者——实测：三轮 run 里只有轮 1 带 `runStateInject`
// （`lowBudgetInjectFired` 是一次性旗标），`onRound(record)` 的键集合是
// `[round, roundKey, dedupKey, ts, response, usage, textPreview, toolUses, summary, l0facts]`
// （`runState` 副本随快照通道删除），`round_end` 其余轮一个预算字段都没有。
// 于是补了一个纯加法观测面：`round_end.budget = {rounds, runRounds, maxRounds, remainingRounds}`，
// 每轮都带，口径与主循环里 `isLowBudget` 的算法逐字一致（用本次调用的 `budgetRounds`）。
test("同一 run 内逐轮预算递减：remainingRounds 2→1→0，两个计数器逐轮可见（评审二轮 finding 2）", async () => {
  /** @type {Array<[number, number, number, number, number]>} */
  const perRound = [];
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "a", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "tool_use", id: "b", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "work",
    executeTool: async () => "worked",
    maxRounds: 3,
    config: { run: { completion: false } },
    store,
    runId: "budget-per-round",
    capabilities: { hooks: {
      onEvent: (event) => {
        if (event?.type !== "round_end") return;
        perRound.push([
          event.round,
          event.budget.rounds,
          event.budget.runRounds,
          event.budget.maxRounds,
          event.budget.remainingRounds,
        ]);
      },
    } },
  });

  assert.deepEqual(perRound, [
    [1, 1, 1, 3, 2],
    [2, 2, 2, 3, 1],
    [3, 3, 3, 3, 0],
  ], "每一轮都要带出预算账，且剩余轮数在同一个 run 内逐轮 2→1→0");
  // 非 resume 单段调用：两个计数器逐轮恒等（这条正是修前无法逐轮断言的那半）。
  for (const [round, rounds, runRounds, maxRounds, remaining] of perRound) {
    assert.equal(rounds, round);
    assert.equal(runRounds, round);
    assert.equal(remaining, Math.max(0, maxRounds - round));
  }
  const finalBudget = result.runState.deterministic.budget;
  assert.deepEqual(
    [finalBudget.rounds, finalBudget.runRounds, finalBudget.remainingRounds],
    // perRound 每格是 [round, rounds, runRounds, maxRounds, remainingRounds]，这里比后三个量。
    [perRound.at(-1)[1], perRound.at(-1)[2], perRound.at(-1)[4]],
    "终局预算账必须与最后一轮带出的那份逐字一致（观测面与内存态不许两套说法）",
  );
});

test("resume 后 `round_end.budget` 仍按本次调用算剩余，身份轮号继续累加（口径逐字对齐 isLowBudget）", async () => {
  const store = createMemoryTranscriptStore();
  const run = (/** @type {boolean} */ resumed, /** @type {number} */ maxRounds) => {
    /** @type {Array<{round:number, rounds:number, runRounds:number, maxRounds:number, remainingRounds:number}>} */
    const seen = [];
    return runDirect({
      provider: createFakeProvider([
        { content: [{ type: "text", text: resumed ? "resumed" : "first" }], stopReason: "end_turn" },
      ]),
      initialUserMessage: resumed ? "resume" : "first",
      executeTool: async () => "unused",
      maxRounds,
      config: { run: { completion: false, ...(resumed ? { resume: true, runId: "budget-resume-split" } : {}) } },
      store,
      runId: "budget-resume-split",
      capabilities: { hooks: {
        onEvent: (event) => { if (event?.type === "round_end") seen.push(event.budget); },
      } },
    }).then((result) => ({ result, seen }));
  };

  const first = await run(false, 3);
  assert.deepEqual(first.seen, [{ rounds: 1, runRounds: 1, maxRounds: 3, remainingRounds: 2 }]);
  const second = await run(true, 5);
  assert.deepEqual(
    second.seen,
    [{ rounds: 2, runRounds: 1, maxRounds: 5, remainingRounds: 4 }],
    "续跑第一轮：身份轮号累加到 2，但本次 run 只消耗 1 轮 ⇒ 剩余必须按 runRounds 算成 4。"
    + " 用 rounds 算会得到 3 —— 那正是「低预算提前触发」的那个 bug 口径",
  );
});
