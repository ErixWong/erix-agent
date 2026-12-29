// issue #1259（store v2 阶段 2-c）：**续跑派生量的账本重算**判据。
//
// 三组判据（对应工单的三条）：
//   A. **对拍**：同一份账本 ⇒ `deriveRunStateFromLedger` 的输出与快照 `deterministic.*` 逐字段相等。
//      不是自比较：快照那一份是引擎在每一轮 `refreshRunState()` 里现写的（`createDeterministicRunState`），
//      重算那一份是 run 跑完后从 `store.load()` + `store.loadFolds()` 反推的，两条路只共享判据、
//      不共享数据。为了不让「归一化差异」冒充「重算差异」，重算侧走**同一个** `createDeterministicRunState`
//      （裁剪 / 排序 / 定长窗口都在它里面），然后逐字段 `deepEqual`。
//   B. **删快照**：删掉 `<runId>.state.json` 后 resume，`toolStats` / `filesWritten` / `compactionStats` /
//      `roundOutputTokens` / `foldedRounds` / `navigationRecords` / `toolErrorCount` 与有快照时一致。
//      **反向证**：把 `restoreResume` 里那两行重算接线去掉 ⇒ 本组必须红（工单点名要求）。
//   C. **纯函数口径格**：不跑引擎，直接喂手搓账本行，钉住那些引擎现场不好造的形状（被拒的引数、
//      被拦的调用、崩溃补桩、interrupted 后复放、折叠窗口的 streak 重置、同轮 merge-by-round 的
//      逐轮输出账、`filesWritten` 的去重与上限）。
//
// 零真实 LLM、零网络：fake provider + 内存 store；B 组用文件 store + 临时目录（判据点名的就是那个文件）。

import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFileTranscriptStore } from "../src/store/file.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { createDeterministicRunState } from "../src/run-state.js";
// 引擎自写的桩正文（金样场景里被结清的 `tool_use` 就靠它认）：三句语义不同——`pending` = 没跑、
// `unpersisted` = **派发过**（是派发证据）、`noEvidence` = 未知（未结清）。
import {
  NO_EVIDENCE_TOOL_RESULT_TEXT,
  PENDING_TOOL_RESULT_TEXT,
  UNPERSISTED_TOOL_RESULT_TEXT,
} from "../src/loop/pending-tool-result.js";
import { makeTmp } from "./helpers/tmp.js";
import {
  applyDerivedRunStateToResumeContext,
  DERIVED_RUN_STATE_FIELDS,
  deriveRunStateFromLedger,
} from "../src/loop/run-state-derived.js";
import { projectDurableRunState } from "./helpers/durable-run-state.js";

/** 把两份值都序列化后比较（快照与重算都只经过 JSON 通道，序列化后相等就是逐字段相等）。 */
const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/**
 * 一个「真跑过、带折叠、带失败、带写文件、带同入参连击、带 usage」的 run。
 * 每个派生量都必须**真的非零**，否则 A 组的逐字段对拍会空转。
 *
 * @param {{store: any, runId: string, dir?: string}} options
 * @returns {Promise<any>}
 */
async function runFoldingRun({ store, runId }) {
  const steps = [
    { name: "writeFile", input: { path: "a.txt", content: "x" } },
    { name: "readFile", input: { path: "a.txt" } },
    { name: "readFile", input: { path: "a.txt" } },
    { name: "boom", input: { n: 1 } },
    { name: "exec", input: { command: "ls" } },
    { name: "exec", input: { command: "ls" } },
  ];
  const provider = createFakeProvider([
    ...steps.map((step, index) => ({
      content: [{ type: "tool_use", id: `call-${index + 1}`, name: step.name, input: step.input }],
      stopReason: "tool_use",
      usage: { input_tokens: 20 + index, output_tokens: 5 + index },
    })),
    { content: [{ type: "text", text: "完成" }], stopReason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 } },
  ]);
  const inner = createFoldStatisticalStrategy();
  let asks = 0;
  let folds = 0;
  const strategy = {
    name: "fold-statistical",
    // **只折一次**（第 2 次被问到起持续重试，直到真折动）：每轮都折会把同入参连击的 streak 钉在 1
    // （折叠窗口边界就是重置点，那条判据就成空转），而一次都不折又拿不到折叠类派生量。
    shouldCompact: () => {
      asks += 1;
      return asks >= 2 && folds === 0;
    },
    async compact(messages, options = {}) {
      options.budgetTokens = undefined;
      const result = await inner.compact(messages, options);
      if (result?.compacted !== true) return result;
      folds += 1;
      // 导航记录：今天引擎自己只在 `tool_result` 带 `artifact` 时造（那条生产通道已退役 ⇒ 恒无），
      // 所以这里由夹具补一条，用来钉住 `navigationRecords` 那一格的**账本来源**（轮记录上的
      // `navigationRecord` 键，`src/loop/orchestrator.js` 的 `:4980` 计数 / `:6800` 落盘）。
      return { ...result, navigationRecord: result.navigationRecord ?? { artifacts: ["a.txt"] } };
    },
  };

  return runDirect({
    capabilities: { ports: { strategy } },
    provider,
    initialUserMessage: "start",
    tools: [
      { name: "writeFile", inputSchema: { type: "object" } },
      { name: "readFile", inputSchema: { type: "object" } },
      { name: "boom", inputSchema: { type: "object" } },
      { name: "exec", inputSchema: { type: "object" } },
    ],
    // `boom` 真失败（`success:false` ⇒ 结果块 `is_error` + `erix.success:false`），其余返回**行号文本**
    // 让写路径 / 读取类的判据都有东西可吃。
    executeTool: async ({ name }) => (name === "boom"
      ? { success: false, content: "kaboom" }
      : "1: def foo()\n2: bar"),
    maxRounds: 10,
    store,
    runId,
    config: {
      input: {},
      folding: { context: { budgetTokens: 1_000_000, keepRounds: 1 } },
      run: { completion: false },
    },
  });
}

/** 重算侧：账本 → 纯函数 → 与快照同一个归一化函数 → 只取派生量那些字段。 */
function recomputedDerived({ records, foldRows }) {
  const derived = deriveRunStateFromLedger({ records, foldRows });
  const state = createDeterministicRunState({
    runId: "recompute",
    toolStats: derived.toolStats,
    lastToolCall: derived.lastToolCall,
    filesWritten: derived.filesWritten,
    foldedRounds: derived.foldedRoundCount,
    navigationRecords: derived.navigationRecordCount,
    toolErrorCount: derived.toolErrorCount,
    compactionStats: derived.compactionStats,
    roundOutputTokens: derived.roundOutputTokens,
    loadedTools: [...derived.loadedToolNames],
  }).deterministic;
  return { derived, snapshotLike: state };
}

const DERIVED_FIELD_KEYS = [
  "tools",
  "filesWritten",
  "lastToolCall",
  "fold",
  "compactionStats",
  "compactionStatsWindow",
  "roundOutputTokens",
  // PR #1260 第 7 条：装载集也是派生量（事实来源 = 轮记录 `toolSurface.added`），必须一起对拍。
  "loadedTools",
];

test("A 组·对拍：账本重算的派生量与 deterministic 快照逐字段相等（#1259）", async () => {
  const store = createMemoryTranscriptStore();
  await runFoldingRun({ store, runId: "derive-parity" });

  const stored = await projectDurableRunState(store, "derive-parity");
  const snapshot = (stored?.runState ?? stored).deterministic;
  const records = await store.load("derive-parity");
  const foldRows = await store.loadFolds("derive-parity");
  const { derived, snapshotLike } = recomputedDerived({ records, foldRows });

  // 前置：这一格必须真的跑到过「每个派生量都非平凡」的现场，否则下面的逐字段相等是空断言。
  assert.ok(snapshot.tools.length >= 4, `前置：至少 4 个工具的计数，实测 ${snapshot.tools.length}`);
  assert.ok(snapshot.tools.some((tool) => tool.failures > 0), "前置：必须有失败计数");
  assert.deepEqual(snapshot.filesWritten, ["a.txt"], "前置：写文件台账非空");
  assert.ok((snapshot.compactionStats ?? []).length > 0, "前置：折叠统计非空");
  assert.ok(snapshot.fold.foldedRounds > 0, "前置：本轮确实折过");
  assert.ok(snapshot.fold.navigationRecords > 0, "前置：导航记录计数非零");
  assert.ok((snapshot.roundOutputTokens ?? []).length >= 2, "前置：逐轮输出账非空");
  assert.equal(snapshot.errors.tool, 1, "前置：tool 错误计数");
  assert.equal(snapshot.lastToolCall?.summary, "exec ls", "前置：最近一次调用游标");
  assert.equal(snapshot.lastToolCall?.streak, 2,
    `前置：同入参连击 streak 必须 >1（否则 streak 那格白测）；实测 ${JSON.stringify(snapshot.lastToolCall)}`);

  for (const field of DERIVED_FIELD_KEYS) {
    assert.ok(sameJson(snapshot[field], snapshotLike[field]),
      `字段 ${field} 必须逐字段相等：\n快照 ${JSON.stringify(snapshot[field])}\n重算 ${JSON.stringify(snapshotLike[field])}`);
  }
  assert.equal(snapshot.errors.tool, snapshotLike.errors.tool, "errors.tool 必须相等");
  // 折叠通道交叉校验：`rounds` 列之和与 `compactionStats[].foldedRounds` 之和必须同数（同一次折叠
  // 的两个读者）。不相等说明两条通道有一边漏记 —— 那是事实来源自身出问题，不是本模块的口径问题。
  assert.equal(derived.diagnostics.foldRoundCountDiscrepancy, 0,
    `折叠轮数两条通道必须一致：${JSON.stringify(derived.diagnostics)}`);
  // `errors.unpersisted` / `board` 等不是派生量（2-b 的地盘），本组不比较；清单本身钉住不退。
  assert.ok(DERIVED_RUN_STATE_FIELDS.includes("roundOutputTokens"));
});

test("A2 组·对拍（无折叠、无失败的平凡 run）也要逐字段相等（#1259）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "derive-plain";
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "c1", name: "writeFile", input: { path: "src/x.js" } }],
      stopReason: "tool_use",
      usage: { input_tokens: 9, output_tokens: 6 },
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } },
  ]);
  await runDirect({
    provider,
    initialUserMessage: "start",
    tools: [{ name: "writeFile", inputSchema: { type: "object" } }],
    executeTool: async () => "written",
    maxRounds: 4,
    store,
    runId,
    config: { input: {}, run: { completion: false } },
  });
  const stored = await projectDurableRunState(store, runId);
  const snapshot = (stored?.runState ?? stored).deterministic;
  const { snapshotLike } = recomputedDerived({ records: await store.load(runId), foldRows: [] });
  for (const field of DERIVED_FIELD_KEYS) {
    assert.ok(sameJson(snapshot[field], snapshotLike[field]),
      `字段 ${field}：\n快照 ${JSON.stringify(snapshot[field])}\n重算 ${JSON.stringify(snapshotLike[field])}`);
  }
  assert.equal(snapshot.errors.tool, snapshotLike.errors.tool);
});

/**
 * B 组：把「有快照 / 删快照」两条路跑成同一份账本，再比对**续跑之后**落盘的那份快照里的派生量。
 *
 * 为什么比「续跑之后落盘的快照」而不是内存 `ctx`：`ctx` 是引擎私有的，而这几格本来就会被写回快照，
 * 于是宿主可见的观测面就在那份 JSON 上——它同时也是 2-d 要删掉的东西，判据钉在这里最省事。
 *
 * @param {boolean} deleteStateFile
 */
async function resumeWithOrWithoutSnapshot(deleteStateFile) {
  const dir = await makeTmp("erix-1259-resume-");
  const runId = "derive-resume";
  try {
    const store = createFileTranscriptStore({ dir });
    await runFoldingRun({ store, runId });
    const stateFile = join(dir, `${runId}.state.json`);
    const beforeDelete = await projectDurableRunState(store, runId);
    assert.ok(beforeDelete !== undefined, "前置：第一轮跑完必须已写下 run-state 快照");
    if (deleteStateFile) {
      // issue #1261（store v2 阶段 2-d）：`.state.json` 已不再被写下，这一腿现在删的是
      // 「一份可能还在的旧档」⇒ 判据是**删了也不改变行为**（下面两条路径必须逐字段相等）。
      await rm(stateFile, { force: true });
    }
    const resumedProvider = createFakeProvider([
      {
        content: [{ type: "tool_use", id: "call-resume", name: "readFile", input: { path: "a.txt" } }],
        stopReason: "tool_use",
        usage: { input_tokens: 11, output_tokens: 8 },
      },
      { content: [{ type: "text", text: "续跑完成" }], stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } },
    ]);
    const resumed = await runDirect({
      provider: resumedProvider,
      initialUserMessage: "must be ignored",
      config: { input: {}, run: { completion: false } },
      executeTool: async () => "1: def foo()\n2: bar",
      maxRounds: 10,
      store,
      runId,
      resume: true,
    });
    const after = await projectDurableRunState(store, runId);
    return {
      deterministic: (after?.runState ?? after).deterministic,
      rounds: resumed.rounds,
      finalText: resumed.finalText,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("B 组·删掉 <runId>.state.json 后 resume，派生量与有快照时逐字段一致（#1259）", async () => {
  const withSnapshot = await resumeWithOrWithoutSnapshot(false);
  const withoutSnapshot = await resumeWithOrWithoutSnapshot(true);

  // 前置：续跑真的跑到了新的一轮，并且这几格在两条路上都非平凡（否则「相等」可以靠两边都空凑出来）。
  assert.equal(withoutSnapshot.finalText, "续跑完成");
  assert.equal(withoutSnapshot.rounds, withSnapshot.rounds, "续跑轮号必须一致");
  const keys = [...DERIVED_FIELD_KEYS.filter((field) => field !== "compactionStatsWindow"), "errors.tool"];
  assert.deepEqual(
    keys.filter((key) => {
      const read = (source) => (key === "errors.tool"
        ? source.deterministic.errors?.tool
        : source.deterministic[key]);
      return !sameJson(read(withSnapshot), read(withoutSnapshot));
    }),
    [],
    `删快照前后这些派生量必须逐字段一致，不一致的是上面那个数组：\n`
      + `有快照 ${JSON.stringify(withSnapshot.deterministic.tools)} …\n`
      + `无快照 ${JSON.stringify(withoutSnapshot.deterministic.tools)} …`,
  );
  assert.ok(withSnapshot.deterministic.tools.length >= 4, "前置：工具计数非平凡");
  assert.ok(withSnapshot.deterministic.filesWritten.length > 0, "前置：写文件台账非空");
  assert.ok(withSnapshot.deterministic.fold.foldedRounds > 0, "前置：折叠计数非零");
  assert.ok((withSnapshot.deterministic.roundOutputTokens ?? []).length >= 2, "前置：逐轮输出账非空");
  assert.equal(withSnapshot.deterministic.errors.tool, 1, "前置：tool 错误计数");
  // `compactionStatsWindow.total` 也是派生量的一部分（它是「窗口里是不是全量」的账）。
  assert.deepEqual(withSnapshot.deterministic.compactionStatsWindow, withoutSnapshot.deterministic.compactionStatsWindow,
    "compactionStatsWindow（含 total）必须一致");
});

/** 手搓账本行：一条 assistant 消息 + 它紧跟的聚合结果消息（与 `store.load()` 的折叠视图同形状）。 */
const ledgerRound = (round, blocks, resultBlocks, extra = {}) => ({
  round,
  roundKey: `r:round:${round}`,
  messages: [
    { role: "assistant", content: blocks },
    ...(resultBlocks.length > 0 ? [{ role: "user", content: resultBlocks }] : []),
  ],
  ...extra,
});
const use = (id, name, input, erix = {}) => ({ type: "tool_use", id, name, input, erix });
const result = (id, erix, isError = false) => ({
  type: "tool_result",
  tool_use_id: id,
  content: "out",
  ...(isError ? { is_error: true } : {}),
  erix,
});

test("C 组·纯函数口径：被拒 / 被拦 / 补桩 / interrupted 复放都不造第二份账（#1259）", () => {
  const records = [
    ledgerRound(1,
      [
        use("u-rejected", "writeFile", undefined, { toolCallKey: "k-rej", argumentsParseError: { reason: "bad json" } }),
        use("u-intercepted", "exec", { command: "rm -rf /" }, { toolCallKey: "k-int" }),
        use("u-ok", "readFile", { path: "a" }, { toolCallKey: "k-ok" }),
      ],
      [
        // 被拒：判词在 `erix.argumentsParseError`，结果块没有 `erix.success`（从未执行）。
        result("u-rejected", { toolCallKey: "k-rej", executionStatus: "rejected" }, true),
        // 被拦：`executionStatus:"intercepted"`，同样没有 `erix.success`。
        result("u-intercepted", { toolCallKey: "k-int", executionStatus: "intercepted" }),
        // 真执行且失败：`is_error` 与 `erix.success:false` 同时写（写侧同一条分支）。
        result("u-ok", { toolCallKey: "k-ok", round: 1, success: false }, true),
      ]),
    // 崩溃现场：只有 interrupted 结果 ⇒ 这次调用不计入 calls（本次进程没执行它）。
    ledgerRound(2, [use("u-crash", "exec", { command: "ls" }, { toolCallKey: "k-crash" })],
      [result("u-crash", { toolCallKey: "k-crash", executionStatus: "interrupted" })]),
    // interrupted 之后被复放并真执行：同一个 `toolCallKey` ⇒ 只算一次调用、一次失败。
    ledgerRound(3,
      [use("u-replay", "exec", { command: "pwd" }, { toolCallKey: "k-replay" })],
      [
        result("u-replay", { toolCallKey: "k-replay", executionStatus: "interrupted" }),
        result("u-replay", { toolCallKey: "k-replay", round: 3, success: false }, true),
      ]),
    // 补桩（`buildUnpersistedToolResultStub` 形状：`is_error:true` 但没有 `erix.success`）⇒ 不算失败。
    ledgerRound(4, [use("u-stub", "scan", { q: 1 }, { toolCallKey: "k-stub" })],
      [result("u-stub", {}, true)]),
    // 引擎自写的 **PENDING** 桩（「循环停了，这一发从未执行」⇒ 结局已知、写侧也没计）⇒ 不计。
    // 另两句桩的语义不同（`UNPERSISTED` = 派发过 ⇒ 计一次；`NO_EVIDENCE` = 未知 ⇒ 整格退回快照），
    // 见 E7 那组。
    ledgerRound(5, [use("u-settled", "settled-tool", { step: 1 }, { toolCallKey: "k-settled" })],
      [{ type: "tool_result", tool_use_id: "u-settled", content: PENDING_TOOL_RESULT_TEXT, is_error: true }]),
  ];
  const derived = deriveRunStateFromLedger({ records });
  assert.deepEqual([...derived.toolStats.entries()].sort(), [
    ["exec", { calls: 1, failures: 1 }],
    ["readFile", { calls: 1, failures: 1 }],
    ["scan", { calls: 1, failures: 0 }],
  ].sort(), `calls/failures 口径：${JSON.stringify([...derived.toolStats])}`);
  assert.equal(derived.toolErrorCount, 2, "toolErrorCount = Σ failures（被拒与补桩都不算）");
  assert.equal(derived.toolStats.has("settled-tool"), false,
    "PENDING 桩 = 引擎知道没跑 ⇒ 这条调用不进计数表（写侧也没计）");
  assert.equal(derived.diagnostics.stubbedOnlyCalls, 1);
  assert.equal(derived.diagnostics.rejectedToolUses, 1);
  // 未执行的结果行共 4 张：被拒 / 被拦 / 崩溃那一发的 interrupted / 复放轮里遗留的那张 interrupted。
  assert.equal(derived.diagnostics.nonExecutedResults, 4);
});

test("C2 组·纯函数口径：streak 与折叠窗口边界、逐轮输出账、写文件台账（#1259）", () => {
  const readA = (id, key) => use(id, "readFile", { path: "a" }, { toolCallKey: key });
  const records = [
    // 轮 1–2：同入参连击；轮 2 带 `folded:true` ⇒ 折叠窗口边界，连击从本轮起重置（写侧 :5293-5295）。
    ledgerRound(1, [readA("u1", "k1")], [result("u1", { toolCallKey: "k1", success: true })],
      {
        response: { content: [], usage: { input_tokens: 1, output_tokens: 7 } },
        usage: { input_tokens: 1, output_tokens: 7 },
      }),
    ledgerRound(2, [readA("u2", "k2")], [result("u2", { toolCallKey: "k2", success: true })],
      {
        response: { content: [], usage: { input_tokens: 1, output_tokens: 9 } },
        usage: { input_tokens: 1, output_tokens: 9 },
        // 同一轮内两次折叠各留一条 stat：concat 之后两条都在，`foldedRounds` 相加。
        compactionStats: [
          { compacted: true, foldedRounds: 2, tokensBefore: 10, tokensAfter: 5, layers: {} },
          { compacted: true, foldedRounds: 1, tokensBefore: 11, tokensAfter: 6, layers: {} },
        ],
        navigationRecord: { artifacts: ["a"] },
        folded: true,
      }),
    // 轮 3：折叠边界后的第一次同入参 ⇒ 连击重新长上去（重置与增长都只能从账本重算）。
    ledgerRound(3, [readA("u3", "k3")], [result("u3", { toolCallKey: "k3", success: true })]),
    // 轮 4：换入参（写工具）⇒ 游标跟着换，连击回 1。
    ledgerRound(4, [use("u4", "writeFile", { path: "b/c.txt", content: "y" }, { toolCallKey: "k4" }),
      use("u5", "edit", { path: "a" }, { toolCallKey: "k5" })],
      [result("u4", { toolCallKey: "k4", success: true }), result("u5", { toolCallKey: "k5", success: true })]),
    // 轮 5–6：又连两次同一入参 ⇒ 游标长成 `×2`（`#608` 那一格的语义）。
    ledgerRound(5, [readA("u6", "k6")], [result("u6", { toolCallKey: "k6", success: true })]),
    ledgerRound(6, [readA("u7", "k7")], [result("u7", { toolCallKey: "k7", success: true })]),
    // 轮 0 种子行与引擎事实行：不该被算成任何计数。
    { round: 0, messages: [{ role: "user", content: [{ type: "text", text: "start" }] }] },
    { round: 2, dedupKey: "r:engine:round:2:fold:x", messages: [], foldedSummary: "摘要" },
  ];
  const derived = deriveRunStateFromLedger({ records });

  // streak：轮 1 = 1 → 轮 2 折叠边界重置为 1 → 轮 3 = 2 → 轮 4 换入参 = 1 → 轮 5 = 1 → 轮 6 = 2。
  assert.deepEqual(derived.lastToolCall, { summary: "readFile path=a", streak: 2 },
    `游标与连击：${JSON.stringify(derived.lastToolCall)}`);
  assert.equal(derived.foldedRoundCount, 3, "foldedRoundCount = Σ compactionStats[].foldedRounds（同轮两条也相加）");
  assert.equal(derived.compactionStats.length, 2);
  assert.equal(derived.navigationRecordCount, 1, "navigationRecord 计数 = 有该键的轮记录条数");
  assert.deepEqual(derived.roundOutputTokens, [{ round: 1, outputTokens: 7 }, { round: 2, outputTokens: 9 }],
    "逐轮输出账只认 `response.usage` 有键的轮");
  assert.deepEqual(derived.filesWritten, [{ path: "b/c.txt", round: 4 }, { path: "a", round: 4 }],
    "写文件台账与 buildTimeline 同源（writeFile / edit 都在默认写工具集里）");
  assert.equal(derived.toolStats.get("readFile").calls, 5);
  assert.equal(derived.toolStats.get("writeFile").calls, 1);
  assert.equal(derived.toolStats.get("edit").calls, 1);
  // 折叠通道交叉校验：`rounds` 列与 `foldedRounds` 不一致时要能在 diagnostics 里看见。
  const cross = deriveRunStateFromLedger({ records, foldRows: [{ rounds: 2 }] });
  assert.equal(cross.diagnostics.foldRoundsFromChannel, 2);
  assert.equal(cross.diagnostics.foldRoundCountDiscrepancy, 1);
});

test("C3 组·纯函数：同轮 merge-by-round 的逐轮输出账、filesWritten 去重与上限（#1259）", () => {
  const records = [];
  // 33 条带 usage 的轮：窗口外的最老一条被丢掉（与写侧 32 条窗口同口径的是**接线处**，纯函数给全长）。
  for (let round = 1; round <= 33; round += 1) {
    records.push(ledgerRound(round, [], [], {
      response: { content: [], usage: { input_tokens: round, output_tokens: round * 2 } },
      usage: { input_tokens: round, output_tokens: round * 2 },
    }));
  }
  // 崩溃重放：同一轮的第二条记录（终值覆盖第一条）。
  records.push(ledgerRound(20, [], [], {
    response: { content: [], usage: { input_tokens: 99, output_tokens: 100 } },
    usage: { input_tokens: 99, output_tokens: 100 },
  }));
  const derived = deriveRunStateFromLedger({ records });
  assert.equal(derived.roundOutputTokens.length, 33, "全长给出去，窗口由接线处/快照写侧决定");
  assert.deepEqual(derived.roundOutputTokens.find((entry) => entry.round === 20), { round: 20, outputTokens: 100 },
    "同轮 merge-by-round：后落的终值覆盖前一条");
  assert.equal(derived.roundOutputTokens[0].round, 1);

  // `filesWritten`：同一路径只留最新一条，且最多 `FILE_LEDGER_LIMIT`(50) 条。
  const manyWrites = [];
  for (let index = 0; index < 60; index += 1) {
    manyWrites.push(use(`w${index}`, "writeFile", { path: `f${index % 55}.js` }, { toolCallKey: `wk${index}` }));
  }
  const writesDerived = deriveRunStateFromLedger({ records: [ledgerRound(9, manyWrites, [])] });
  assert.equal(writesDerived.filesWritten.length, 50, "写文件台账上限与 `FILE_LEDGER_LIMIT` 同源");
  assert.equal(new Set(writesDerived.filesWritten.map((file) => file.path)).size, 50, "同路径去重");
  assert.deepEqual(writesDerived.filesWritten.map((file) => file.path)
    .filter((path) => ["f5.js", "f6.js", "f7.js", "f8.js", "f9.js"].includes(path)), [],
  "被丢的必须是最早写、之后再没写过的那几个路径");
  assert.equal(writesDerived.filesWritten.at(-1).path, "f4.js", "保新：最后写的那条必须在");

  // 纯函数不改动入参（账本是别人的对象）。
  const frozen = [ledgerRound(1, [use("z", "edit", { path: "q" }, { toolCallKey: "zk" })], [])];
  const before = JSON.stringify(frozen);
  deriveRunStateFromLedger({ records: frozen });
  assert.equal(JSON.stringify(frozen), before, "重算不得改写账本行");
});

test("C4 组·接线器：账本有证据以账本为准，账本沉默保留快照，窗口与写侧同一个（#1259）", () => {
  const derived = deriveRunStateFromLedger({
    records: Array.from({ length: 40 }, (_, index) => ledgerRound(index + 1,
      index === 0
        ? [use("w1", "writeFile", { path: "ledger.txt" }, { toolCallKey: "wk1" }),
          use("b1", "boom", { n: 1 }, { toolCallKey: "bk1" })]
        : [],
      index === 0
        ? [result("w1", { toolCallKey: "wk1", success: true }),
          result("b1", { toolCallKey: "bk1", success: false }, true)]
        : [],
      {
        response: { content: [], usage: { input_tokens: 1, output_tokens: index } },
        usage: { input_tokens: 1, output_tokens: index },
        compactionStats: [{ compacted: true, foldedRounds: 1, tokensBefore: 1, tokensAfter: 1, layers: {} }],
      })),
  });
  assert.equal(derived.compactionStats.length, 40);
  const board = "本 run 现状";
  const ctx = {
    // `boom` 是「账本也说得出」的工具 ⇒ 快照那行必须被账本顶掉；`stale-tool` 账本说不出 ⇒ 保留。
    toolStats: new Map([["boom", { calls: 99, failures: 9 }], ["stale-tool", { calls: 99, failures: 9 }]]),
    governorState: { filesWritten: [{ path: "陈旧" }], timeline: [] },
    compactionStats: ["陈旧"],
    roundOutputTokens: [{ round: 999, outputTokens: 1 }],
    foldedRoundCount: 7,
    navigationRecordCount: 7,
    toolErrorCount: 7,
    lastToolCall: { summary: "陈旧", streak: 9 },
    board,
  };
  const { applied } = applyDerivedRunStateToResumeContext(ctx, derived);
  assert.deepEqual(ctx.toolStats.get("boom"), { calls: 1, failures: 1 }, "账本说得出的工具以账本为准");
  assert.deepEqual(ctx.toolStats.get("stale-tool"), { calls: 99, failures: 9 },
    "账本说不出来的工具保留快照（不得因重算而丢计数）");
  assert.deepEqual(ctx.governorState.filesWritten, [{ path: "ledger.txt", round: 1 }]);
  assert.equal(ctx.compactionStats.length, 40,
    "compactionStats 落到 ctx 是**全长**（PR #1260 第 5 条：内存态本来就是全长，窗口是快照写侧那一刀）");
  assert.equal(ctx.roundOutputTokens.length, 32, "roundOutputTokens 按轮合并后仍切写侧那个 32");
  assert.equal(ctx.foldedRoundCount, 40);
  assert.equal(ctx.toolErrorCount, 1);
  assert.deepEqual(ctx.lastToolCall, { summary: "boom {\"n\":1}", streak: 1 }, "最近调用游标从账本接回来");
  // 账本对导航记录一无所知（那一格今天恒 0）⇒ 保留快照的 7，而不是拿 0 盖掉。
  assert.equal(ctx.navigationRecordCount, 7);
  assert.ok(!applied.includes("navigationRecordCount"),
    `下界那一格不许当精确值覆盖 ⇒ 不得进 applied；实测 ${JSON.stringify(applied)}`);
  assert.equal(ctx.board, board, "白板 / todo / 语义态是 `run-state-events.js` 的地盘，这里不碰");
  for (const field of ["toolStats", "toolErrorCount", "filesWritten", "lastToolCall",
    "compactionStats", "roundOutputTokens", "foldedRoundCount"]) {
    assert.ok(applied.includes(field), `${field} 应走到重算赋值：${JSON.stringify(applied)}`);
  }

  // 账本完全沉默（旧档 / 宿主只写了快照）⇒ 一个格子也不准清掉。
  const silent = applyDerivedRunStateToResumeContext(ctx, deriveRunStateFromLedger({ records: [] }));
  assert.deepEqual(silent.applied, []);
  assert.equal(ctx.toolStats.get("stale-tool").calls, 99);
  assert.equal(ctx.toolErrorCount, 1, "账本说不出 ⇒ 保留上一格的值（不拿 0 盖）");
  assert.deepEqual(ctx.governorState.filesWritten, [{ path: "ledger.txt", round: 1 }]);
  assert.equal(ctx.foldedRoundCount, 40);
  assert.deepEqual(ctx.lastToolCall, { summary: "boom {\"n\":1}", streak: 1 });
});

// ── D 组：PR #1260 复审八条的逐条判据（每一条都是先红后修的形状）────────────────────────

const PARSE_ERROR = { code: "invalid_type", path: [], message: "required" };

test("D2·`tool_use.id` 不是全局唯一：同 id 的两次调用必须各自计数（#1260-2）", () => {
  // 跨轮复用 id（provider 不保证 run 内唯一，issue #284）：两条 `tool_use` 的 `toolCallKey` 不同。
  const crossRound = [
    ledgerRound(1, [use("dup", "exec", { c: 1 }, { toolCallKey: "k1" })],
      [result("dup", { toolCallKey: "k1", success: true })]),
    ledgerRound(2, [use("dup", "exec", { c: 2 }, { toolCallKey: "k2" })],
      [result("dup", { toolCallKey: "k2", success: true })]),
  ];
  assert.deepEqual(deriveRunStateFromLedger({ records: crossRound }).toolStats.get("exec"),
    { calls: 2, failures: 0 }, "跨轮同 id、key 不同 ⇒ 两次调用");
  // 同轮复用 id（更狠）：两条调用都在同一轮，旧实现「任一键对上就算同一次」会并成一次。
  const sameRound = [ledgerRound(1,
    [use("dup", "exec", { c: 1 }, { toolCallKey: "ka" }), use("dup", "exec", { c: 2 }, { toolCallKey: "kb" })],
    [result("dup", { toolCallKey: "ka", success: true }), result("dup", { toolCallKey: "kb", success: false }, true)])];
  assert.deepEqual(deriveRunStateFromLedger({ records: sameRound }).toolStats.get("exec"),
    { calls: 2, failures: 1 }, "同轮同 id、key 不同 ⇒ 两次调用、一次失败");
  // 旧档（没有 `toolCallKey`）退化身份也带轮号：跨轮同 id 不合并，而结果行仍对上自己那一轮。
  const legacy = [
    ledgerRound(1, [use("legacy", "exec", { c: 1 })], []),
    ledgerRound(2, [use("legacy", "exec", { c: 2 })], [result("legacy", { success: false }, true)]),
  ];
  assert.deepEqual(deriveRunStateFromLedger({ records: legacy }).toolStats.get("exec"),
    { calls: 2, failures: 1 }, "无 key 时 id 只在同轮（或上一轮的结果行）内配对");
});

test("D3·引数解析判词不等于被拒：有结果行照常计，`invalidArguments:\"execute\"` 下无结果也计（#1260-3）", () => {
  // 写侧在 `invalidArguments: "execute"` 那一档把假对象照旧塞给工具（`run-snapshot-executor.js:253`）
  // ⇒ 账本上有真实结果行就必须计，不能拿 `argumentsParseError` 当「从未执行」的结论。
  const withResult = [ledgerRound(1,
    [use("p1", "exec", { c: 1 }, { toolCallKey: "kp1", argumentsParseError: PARSE_ERROR })],
    [result("p1", { toolCallKey: "kp1", success: false }, true)])];
  assert.deepEqual(deriveRunStateFromLedger({ records: withResult, invalidArguments: "execute" }).toolStats.get("exec"),
    { calls: 1, failures: 1 }, "execute 档：解析失败也执行 ⇒ 计一次、算一次失败");
  assert.equal(deriveRunStateFromLedger({ records: withResult }).toolStats.get("exec").calls, 1,
    "有结果行 ⇒ 它走到了执行器，与配置无关地计一次");
  // 一行结果都没有 + 判词 + 拒策略开着 ⇒ 写侧走的是「不计数」那一支。
  const noResult = [ledgerRound(1, [use("p2", "exec", { c: 2 }, { toolCallKey: "kp2", argumentsParseError: PARSE_ERROR })], [])];
  assert.equal(deriveRunStateFromLedger({ records: noResult }).toolStats.has("exec"), false,
    "无结果行 + 判词 ⇒ 不计（与写侧同形）");
  assert.equal(deriveRunStateFromLedger({ records: noResult, invalidArguments: "execute" })
    .toolStats.get("exec").calls, 1, "同一份账本在 execute 档下计一次（配置不是可选的装饰品）");
});

test("D4·「本轮见过 usage」不能只看最后一次响应；按轮合并不得丢快照已有的轮（#1260-4）", () => {
  // 轮 3：本轮总输出 7（前一发响应回报过 usage），但 `record.response.usage` 只存最后一发 ⇒ 缺席。
  const records = [
    ledgerRound(1, [], [], { response: { content: [] }, usage: { input_tokens: 0, output_tokens: 0 } }),
    ledgerRound(3, [], [], { response: { content: [] }, usage: { input_tokens: 5, output_tokens: 7 } }),
  ];
  const derived = deriveRunStateFromLedger({ records });
  assert.deepEqual(derived.roundOutputTokens, [{ round: 3, outputTokens: 7 }],
    "总输出 > 0 就是「见过 usage」的硬证据（旧实现拿 `response.usage` 判 ⇒ 这轮会没）");
  // 接线：按轮合并 ⇒ 快照里那一轮（2）留着，账本说得出的轮 3 取账本值。
  const ctx = { roundOutputTokens: [{ round: 2, outputTokens: 11 }] };
  applyDerivedRunStateToResumeContext(ctx, derived);
  assert.deepEqual(ctx.roundOutputTokens,
    [{ round: 2, outputTokens: 11 }, { round: 3, outputTokens: 7 }],
    `按轮合并：${JSON.stringify(ctx.roundOutputTokens)}`);
  // 账本对某一轮真的说不出（全 0 且最后一发没回报）⇒ 不能拿不完整的数组盖掉快照那一轮。
  const ctx2 = { roundOutputTokens: [{ round: 3, outputTokens: 42 }] };
  applyDerivedRunStateToResumeContext(ctx2, deriveRunStateFromLedger({
    records: [ledgerRound(3, [], [], { response: { content: [] }, usage: { input_tokens: 0, output_tokens: 0 } })],
  }));
  assert.deepEqual(ctx2.roundOutputTokens, [{ round: 3, outputTokens: 42 }],
    "账本沉默那一轮保留快照值（不拿 0 抹掉）");
});

test("D6·navigationRecordCount 是下界 ⇒ max(快照, 下界)，不当精确值覆盖（#1260-6）", () => {
  const lower = deriveRunStateFromLedger({ records: [ledgerRound(1, [], [], { navigationRecord: { to: 1 } })] });
  assert.equal(lower.navigationRecordCount, 1);
  const stale = { navigationRecordCount: 5 };
  const first = applyDerivedRunStateToResumeContext(stale, lower);
  assert.equal(stale.navigationRecordCount, 5, "下界小于快照 ⇒ 保留快照（写侧同轮只留一条导航记录）");
  assert.ok(!first.applied.includes("navigationRecordCount"), JSON.stringify(first));
  const beyond = { navigationRecordCount: 0 };
  applyDerivedRunStateToResumeContext(beyond, deriveRunStateFromLedger({
    records: [ledgerRound(1, [], [], { navigationRecord: { to: 1 } }), ledgerRound(2, [], [], { navigationRecord: { to: 2 } })],
  }));
  assert.equal(beyond.navigationRecordCount, 2, "账本算出更大值 ⇒ 以账本为准");
});

test("D8·「账本表过态」不等于「算出来非空」：已知的 0 / 空必须覆盖快照（#1260-8）", () => {
  const records = [ledgerRound(1, [use("ok1", "readFile", { path: "a" }, { toolCallKey: "kok" })],
    [result("ok1", { toolCallKey: "kok", success: true })])];
  const derived = deriveRunStateFromLedger({ records });
  assert.equal(derived.evidence.tools, true, "账本有工具行 ⇒ 对工具那几格表过态");
  assert.equal(derived.toolErrorCount, 0);
  const ctx = {
    toolStats: new Map([["stale", { calls: 3, failures: 2 }]]),
    toolErrorCount: 3,
    governorState: { filesWritten: [{ path: "陈旧", round: 9 }], timeline: [] },
    lastToolCall: { summary: "陈旧", streak: 4 },
  };
  const { applied } = applyDerivedRunStateToResumeContext(ctx, derived);
  assert.equal(ctx.toolErrorCount, 0, "账本里全是成功结果 ⇒ 那个 0 是事实，必须盖掉陈旧的 3");
  assert.deepEqual(ctx.governorState.filesWritten, [], "账本上没有写文件 ⇒ 空台账是事实");
  assert.equal(ctx.lastToolCall.summary, "readFile path=a", "游标也按账本走（`summarizeToolCall` 的口径）");
  assert.ok(applied.includes("toolErrorCount") && applied.includes("filesWritten"), JSON.stringify(applied));
  assert.equal(applied.includes("toolErrorCount"), true, JSON.stringify(applied));
  assert.deepEqual(ctx.toolStats.get("stale"), { calls: 3, failures: 2 }, "账本说不出来的工具仍保留");
});

/** 带 `dedupKey` 的手搜存档行（文件 store 要这个键）。 */
const handmadeRound = (round, blocks, resultBlocks, extra = {}) => ({
  ...ledgerRound(round, blocks, resultBlocks, extra),
  dedupKey: `h:round:${String(round)}`,
});
const userTurn = (round, text) => ({
  round,
  roundKey: `h:round:${String(round)}`,
  dedupKey: `h:round:${String(round)}`,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
});
const finalStep = { content: [{ type: "text", text: "续跑完成" }], stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 2 } };

/**
 * 只铺账本（**不写快照**）然后续跑一轮，读回续跑后第一次保存的快照。
 * 三个 resume 级判据都走这里：它们要钉的是「续跑后引擎自己写下的那份快照」，不是内存态。
 */
async function resumeFromHandmadeArchive({ runId, records, providerSteps, tools = [], runConfig = {} }) {
  const dir = await makeTmp("erix-1260-handmade-");
  try {
    const store = createFileTranscriptStore({ dir });
    for (const record of records) await store.appendRound(runId, record);
    const resumed = await runDirect({
      provider: createFakeProvider(providerSteps),
      initialUserMessage: "must be ignored",
      config: { input: {}, run: { completion: false, reflection: false, ...runConfig } },
      executeTool: async () => "1: done",
      maxRounds: 5,
      tools,
      store,
      runId,
      resume: true,
    });
    // 投影必须用**同一条**写侧配置（`invalidArguments` 会改变引数解析失败那一发的计法）。
    const stored = await projectDurableRunState(store, runId, {
      invalidArguments: runConfig.invalidArguments,
    });
    const rows = await store.load(runId);
    return { deterministic: (stored?.runState ?? stored).deterministic, resumed, rows };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("D1·真实续跑：被拒 / 被拦的 `exec` 不得被「数 `tool_use` 取大值」那个旧补丁写回（#1260-1）", async () => {
  const records = [
    userTurn(1, "跑一条命令"),
    // 被拒那一发：引数解析不了 ⇒ 写侧从未走到 `calls += 1`（`run-snapshot-executor.js:270-300`）。
    handmadeRound(2, [use("e-rej", "exec", {}, { toolCallKey: "k-rej", argumentsParseError: PARSE_ERROR })],
      [{
        type: "tool_result",
        tool_use_id: "e-rej",
        content: "缺少必需参数",
        is_error: true,
        erix: { toolCallKey: "k-rej", executionStatus: "rejected" },
      }]),
    // 真跑成功那一发：它是 `exec` 在账上唯一该被计的那一次。
    handmadeRound(3, [use("e-ok", "exec", { command: "ls" }, { toolCallKey: "k-ok" })],
      [result("e-ok", { toolCallKey: "k-ok", success: true })]),
  ];
  const { deterministic, resumed } = await resumeFromHandmadeArchive({
    runId: "handmade-rejected-exec",
    records,
    providerSteps: [finalStep],
  });
  assert.equal(resumed.finalText, "续跑完成", "前置：续跑真的跑了一轮");
  const exec = deterministic.tools.find((tool) => tool.name === "exec");
  assert.deepEqual(exec, { name: "exec", calls: 1, failures: 0 },
    `只该计真执行那一发；旧补丁会把被拒那一发也 Math.max 回来：${JSON.stringify(deterministic.tools)}`);
});

test("D5·续跑后第一次保存不得把 `compactionStatsWindow.total` 改小（#1260-5）", async () => {
  const records = [userTurn(1, "折了很多次")];
  for (let index = 1; index <= 34; index += 1) {
    records.push(handmadeRound(index + 1, [{ type: "text", text: `第 ${String(index)} 轮` }], [], {
      response: { content: [{ type: "text", text: "ok" }] },
      usage: { input_tokens: 0, output_tokens: 0 },
      compactionStats: [{ compacted: true, foldedRounds: 1, tokensBefore: 900, tokensAfter: 300, layers: { l0: 1 } }],
    }));
  }
  const { deterministic } = await resumeFromHandmadeArchive({
    runId: "handmade-fold-window",
    records,
    providerSteps: [finalStep],
  });
  assert.ok(deterministic.compactionStats.length <= 32, "快照仍只存窗口（32 条）");
  assert.ok((deterministic.compactionStatsWindow?.total ?? 0) >= 34,
    `total 不得从 34 缩水成 32；实测 ${JSON.stringify(deterministic.compactionStatsWindow)}`);
  assert.ok(deterministic.fold.foldedRounds >= 34,
    `折叠轮数也得从账本接回来；实测 ${JSON.stringify(deterministic.fold)}`);
});

test("D7·装载集接进续跑：崩溃前装载的工具不得从快照里消失（#1260-7）", async () => {
  const records = [
    userTurn(1, "装一个场景工具"),
    handmadeRound(2, [use("s1", "scene-tool", { q: 1 }, { toolCallKey: "ks1" })],
      [result("s1", { toolCallKey: "ks1", success: true })],
      // 事实来源：轮记录上的装载增量（首轮不记账 ⇒ 场景自带的那批不在这里）。
      { toolSurface: { round: 2, declared: ["readFile", "scene-tool"], added: ["scene-tool"], removed: [] } }),
  ];
  const { deterministic } = await resumeFromHandmadeArchive({
    runId: "handmade-loaded-tools",
    records,
    providerSteps: [finalStep],
  });
  assert.ok((deterministic.loadedTools?.names ?? []).includes("scene-tool"),
    `崩溃前装载的工具必须从账本接回来；实测 ${JSON.stringify(deterministic.loadedTools)}`);
});

// ── E 组：PR #1260 第二轮的三条 REJECT 修正（配对、恢复通道证据、`usageReported`）──────────────
// 每条都写成「旧实现必红」的形状：E1/E2 的旧实现是「任一键对上就算同一次调用」+「失败名取
// id 的后来登记者」，E3/E4/E5 的旧实现不看恢复通道，E6 的旧实现只有「累计输出>0 || 末次响应带 usage」。

test("E1 组·无 key 的同轮同 id 同名两条调用各自计数（第二轮第 2 条）", () => {
  // provider 不保证 `tool_use_id` run 内唯一（issue #284）：旧实现第二条被并进第一条 ⇒ 少计一次。
  const records = [
    ledgerRound(1,
      [use("dup", "scan", { q: 1 }), use("dup", "scan", { q: 2 })],
      [result("dup", { success: true }), result("dup", { success: true })]),
  ];
  const derived = deriveRunStateFromLedger({ records });
  assert.deepEqual(derived.toolStats.get("scan"), { calls: 2, failures: 0 },
    "同轮同 id 同名的两条 `tool_use` 是两次调用（结果按 FIFO 一条配一条）");
  assert.equal(derived.diagnostics.unsettledToolUses, 0, "两条都已结清");
  // **反向证**：同一条调用被复放 ⇒ 两行沿用**同一个** `erix.toolCallKey` ⇒ 仍只计一次（第一轮第 2 条
  // 的修法不得被这次重写弄丢）。
  const replay = [ledgerRound(2,
    [use("r1", "scan", { q: 1 }, { toolCallKey: "k1" }), use("r1", "scan", { q: 1 }, { toolCallKey: "k1" })],
    [result("r1", { toolCallKey: "k1", success: true })])];
  assert.deepEqual(deriveRunStateFromLedger({ records: replay }).toolStats.get("scan"),
    { calls: 1, failures: 0 }, "同一个 `toolCallKey` 的两行是同一次调用");
});

test("E2 组·同轮复用同一个 id 时，失败记在配到的那条调用上（第二轮第 2 条）", () => {
  // 结果块只带 `tool_use_id`：旧实现拿 `nameByToolUseId` 的**最后登记者**当失败名 ⇒ 会记给 `exec`；
  // 现在按 FIFO 配到第一条，失败归 `readFile`。
  const records = [ledgerRound(3,
    [use("shared", "readFile", { path: "a" }), use("shared", "exec", { command: "ls" })],
    [result("shared", { success: false }, true), result("shared", { success: true })])];
  const derived = deriveRunStateFromLedger({ records });
  assert.deepEqual(derived.toolStats.get("readFile"), { calls: 1, failures: 1 },
    "第一个结果（失败）属于第一条调用 ⇒ 失败记 readFile");
  assert.deepEqual(derived.toolStats.get("exec"), { calls: 1, failures: 0 },
    "第二个结果（成功）属于第二条调用 ⇒ exec 不带失败");
  assert.equal(derived.toolErrorCount, 1);
});

test("E3 组·失败结果只落在恢复行时仍计一次失败，不把快照清成 0（第二轮第 4 条）", () => {
  // 账本形状 = 「一条没结清的调用」；真结果（失败）只在恢复通道里。旧实现看不到它 ⇒
  // `toolErrorCount` 算成 0，而 `evidence.tools` 又说「表过态」⇒ 把快照里真实的 1 抹成 0。
  const records = [ledgerRound(1, [use("u-x", "exec", { command: "false" })], [])];
  const recoveredResults = [{
    round: 1,
    toolUseId: "u-x",
    toolResult: result("u-x", { success: false }, true),
  }];
  const derived = deriveRunStateFromLedger({ records, recoveredResults });
  assert.equal(derived.toolErrorCount, 1, "恢复行里的 `erix.success:false` 就是那次失败");
  assert.deepEqual(derived.toolStats.get("exec"), { calls: 1, failures: 1 });
  assert.equal(derived.diagnostics.recoveredToolResults, 1);
  assert.equal(derived.evidence.tools, true, "结清了 ⇒ 账本对这一格表过态");
  const ctx = { toolErrorCount: 1, board: "白板" };
  applyDerivedRunStateToResumeContext(ctx, derived);
  assert.equal(ctx.toolErrorCount, 1, "重算值与快照同为 1 ⇒ 不得被清成 0");
});

test("E4 组·账本里有未结清的调用 ⇒ 工具那几格不表态，保留快照（第二轮第 4 条）", () => {
  const records = [ledgerRound(1, [use("u-open", "exec", { command: "sleep 9" })], [])];
  const derived = deriveRunStateFromLedger({ records });
  assert.equal(derived.diagnostics.unsettledToolUses, 1);
  assert.equal(derived.evidence.tools, false, "有一条调用没结清 ⇒ 算出来的 0 不是事实");
  const ctx = {
    toolErrorCount: 3,
    toolStats: new Map([["exec", { calls: 4, failures: 1 }]]),
    board: "白板",
  };
  const { applied } = applyDerivedRunStateToResumeContext(ctx, derived);
  assert.equal(ctx.toolErrorCount, 3, "快照里那个非零值才是上一轮写下的真相");
  assert.deepEqual(ctx.toolStats.get("exec"), { calls: 4, failures: 1 },
    "同一格没表态 ⇒ 工具账也整体保留");
  assert.ok(!applied.includes("toolErrorCount"),
    `未结清 ⇒ 这一格不许被派生值覆盖（不得进 applied）；实测 ${JSON.stringify(applied)}`);
});

test("E5 组·恢复通道的兜底结果算派发过一次、但不算失败（#1273：tool-executed 已删）", () => {
  const records = [ledgerRound(1, [use("u-e", "scan", { q: 1 })], [])];
  // #1273：旧的「派发身份」入参已删——执行证据只剩「结果行 ∪ `tool-result-unledgered` 兜底行」。
  // 这条 `u-e` 账本里没有结果行，但恢复通道带回了它的结果（兜底行）⇒ 算派发过一次、不算失败、不再未结清。
  const recovered = [{
    round: 1, toolUseId: "u-e",
    toolResult: { type: "tool_result", tool_use_id: "u-e", content: "recovered-e", erix: { success: true } },
  }];
  const derived = deriveRunStateFromLedger({ records, recoveredResults: recovered });
  assert.deepEqual(derived.toolStats.get("scan"), { calls: 1, failures: 0 },
    "兜底行带回真结果 ⇒ 计一次调用，成功不算失败");
  assert.equal(derived.diagnostics.recoveredToolResults, 1);
  assert.equal(derived.diagnostics.unsettledToolUses, 0, "兜底行带回结果 ⇒ 不再算未结清");
  assert.equal(derived.evidence.tools, true);
});

test("E6 组·record.usageReported 让「回报过 0 输出」那一轮说得出来（第二轮第 3 条）", () => {
  const reported = [{
    round: 7, kind: "message", messages: [],
    usage: { input_tokens: 0, output_tokens: 0 }, usageReported: true,
  }];
  assert.deepEqual(deriveRunStateFromLedger({ records: reported }).roundOutputTokens,
    [{ round: 7, outputTokens: 0 }],
    "`usageReported` 是写侧落盘的内存态真值 ⇒ 这一轮必须进逐轮账");
  // **反向证 1**：旧档没这个键、末次响应也没带 usage ⇒ 这一轮说不出（不许拿「零值恒在」硬造一轮）。
  const legacy = [{ round: 7, kind: "message", messages: [], usage: { input_tokens: 0, output_tokens: 0 } }];
  assert.deepEqual(deriveRunStateFromLedger({ records: legacy }).roundOutputTokens, []);
  // **反向证 2**：旧档靠末次响应带 usage 仍能算出来 ⇒ 退化判据没被顺手删掉。
  const legacyWithResponse = [{
    round: 8, kind: "message", messages: [],
    usage: { input_tokens: 0, output_tokens: 0 },
    response: { content: [], usage: { input_tokens: 0, output_tokens: 0 } },
  }];
  assert.deepEqual(deriveRunStateFromLedger({ records: legacyWithResponse }).roundOutputTokens,
    [{ round: 8, outputTokens: 0 }]);
});

// ── F 组：真实续跑链路（`restoreResume` 实参 / 写侧新键），不跑 fake provider 之外的东西 ──────────
// 这两组是评审点名的「不能只在纯函数层证明」：配置与写侧字段都必须走一遍真实续跑。

const execOf = (deterministic) => deterministic.tools.find((tool) => tool.name === "exec")
  ?? { name: "exec", calls: 0, failures: 0 };

test("F1·真实续跑：`config.run.invalidArguments` 必须跟着进重算（第二轮第 1 条）", async () => {
  const records = [
    userTurn(1, "跑两条命令"),
    // **非尾部**、且没有配对结果的引数解析失败调用：默认（reject）档当场结清成错误结果、写侧从不
    // `calls += 1`；`"execute"` 档写侧照常计一次。旧接线没把这个配置传进 `restoreResume` ⇒
    // `"execute"` 变体会少计一次（这里会红）。
    handmadeRound(2,
      [use("p-x", "exec", {}, { toolCallKey: "k-p", argumentsParseError: { reason: "bad json" } })], []),
    handmadeRound(3, [use("p-ok", "exec", { command: "ls" }, { toolCallKey: "k-ok" })],
      [result("p-ok", { toolCallKey: "k-ok", success: true })]),
  ];
  const rejected = await resumeFromHandmadeArchive({ runId: "f1-reject", records, providerSteps: [finalStep] });
  assert.deepEqual(execOf(rejected.deterministic), { name: "exec", calls: 1, failures: 0 },
    "默认（reject）档：只计真执行那一发");
  const executed = await resumeFromHandmadeArchive({
    runId: "f1-execute",
    records,
    providerSteps: [finalStep],
    runConfig: { invalidArguments: "execute" },
  });
  // `"execute"` 档只说明**允许**执行，不证明执行器进过（`tool_use` 行先落盘、`calls += 1` 到执行器
  // 入口才发生）⇒ 那一发是「未结清」⇒ 整格不表态 ⇒ 保留快照（本存档没有快照 ⇒ 那一格为空）。
  // 旧实现把它当已计数并让账本覆盖快照 ⇒ 这里会算出 2（第三轮第 3 条要改的就是这个）。
  // 快照通道删除后（issue #1261）这一格的判据面**换到了 durable 投影**：投影按写侧同口径
  // 算，`"execute"` 档把那一发计入 ⇒ 必须是 2，而默认（reject）档是 1。两条一起读，
  // 钉住的正是「`config.run.invalidArguments` 真的进了重算」——比旧的「保留快照」更直接。
  // （「未结清 ⇒ 续跑内存态不被派生值覆盖」那一面由 E4 组钉。）
  assert.equal(execOf(executed.deterministic).calls, 2,
    "`\"execute\"` 档：引数解析失败那一发按写侧口径计入 ⇒ durable 投影必须是 2");
  assert.ok(executed.resumed.finalText === "续跑完成", "前置：变体也真的续跑了一轮");
});

test("F2·真实续跑：轮记录上的 `usageReported` 把 0 输出那一轮接回逐轮账（第二轮第 3 条）", async () => {
  const withFact = [
    userTurn(1, "说一句话"),
    // provider 回报过 usage 但本轮输出 0，且末次响应没带 usage ⇒ 旧判据（累计>0 / 末次带 usage）说不出这轮。
    handmadeRound(2, [], [], { usage: { input_tokens: 5, output_tokens: 0 }, usageReported: true }),
  ];
  const { deterministic } = await resumeFromHandmadeArchive({
    runId: "f2-reported", records: withFact, providerSteps: [finalStep],
  });
  assert.deepEqual((deterministic.roundOutputTokens ?? []).find((entry) => entry.round === 2),
    { round: 2, outputTokens: 0 }, "那个键在场 ⇒ 这一轮进账（0 也是事实）");
  // **反向证**：去掉那个键（旧档形状）⇒ 这一轮说不出，不得凭「零值恒在」硬造一轮。
  const legacy = [
    userTurn(1, "说一句话"),
    handmadeRound(2, [], [], { usage: { input_tokens: 5, output_tokens: 0 } }),
  ];
  const old = await resumeFromHandmadeArchive({ runId: "f2-legacy", records: legacy, providerSteps: [finalStep] });
  assert.equal((old.deterministic.roundOutputTokens ?? []).find((entry) => entry.round === 2), undefined,
    "旧档没这个键 ⇒ 宁缺毋造（接线处按轮合并保留快照）");
});

test("F3·写侧真的落 `usageReported`：回报过 usage（哪怕输出 0）就要有键（第二轮第 3 条）", async () => {
  const reported = createMemoryTranscriptStore();
  await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "第一段" }], usage: { input_tokens: 3, output_tokens: 0 }, stopReason: "end_turn" },
    ]),
    initialUserMessage: "说一次",
    config: { input: {}, run: { completion: false, reflection: false } },
    executeTool: async () => "第一段完成",
    maxRounds: 3,
    store: reported,
    runId: "f3-reported",
  });
  const rows = (await reported.load("f3-reported")).filter((row) => row?.response !== undefined);
  assert.ok(rows.length >= 1, "前置：账本里有引擎轮记录");
  assert.ok(rows.every((row) => row.usageReported === true),
    `provider 回报过 usage ⇒ 每条轮记录都要带 \`usageReported: true\`；实测 ${JSON.stringify(rows.map((row) => row.usageReported))}`);

  const silent = createMemoryTranscriptStore();
  await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "第二段" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "再说一次",
    config: { input: {}, run: { completion: false, reflection: false } },
    executeTool: async () => "第二段完成",
    maxRounds: 3,
    store: silent,
    runId: "f3-silent",
  });
  const silentRows = (await silent.load("f3-silent")).filter((row) => row?.response !== undefined);
  assert.ok(silentRows.length >= 1, "前置：账本里有引擎轮记录");
  assert.ok(silentRows.every((row) => row.usageReported === undefined),
    "provider 从没回报 usage ⇒ 不写这个键（也不写 false 冒充表态）");
});

test("E7 组·NO_EVIDENCE 桩是「跑没跑未知」，不是已结清（第三轮第 1 条）", () => {
  // 引擎写这句桩时自己就声明了「没有任何证据说明它跑过」⇒ 它是**未结清**的自白，不是结局。
  const unknown = [ledgerRound(1, [use("u-nc", "scan", { q: 1 })],
    [{ type: "tool_result", tool_use_id: "u-nc", content: NO_EVIDENCE_TOOL_RESULT_TEXT, is_error: true, erix: {} }])];
  const derived = deriveRunStateFromLedger({ records: unknown });
  assert.equal(derived.diagnostics.unsettledToolUses, 1, "跑没跑未知 ⇒ 未结清");
  assert.equal(derived.evidence.tools, false, "这一格不许冒充已表态");
  const ctx = { toolErrorCount: 2, toolStats: new Map([["scan", { calls: 5, failures: 2 }]]), board: "白板" };
  applyDerivedRunStateToResumeContext(ctx, derived);
  assert.equal(ctx.toolErrorCount, 2, "保留快照里那个非零值（旧实现把桩当结果 ⇒ 这里被清成 0）");
  assert.deepEqual(ctx.toolStats.get("scan"), { calls: 5, failures: 2 }, "工具账也整体保留");
  // **对照 1**：`UNPERSISTED` 那句的前提是引擎**有** `tool-executed` 证据（`pending-tool-result.js:379-387`）
  // ⇒ 派发过是已知的 ⇒ 可以表态。
  const dispatched = [ledgerRound(1, [use("u-up", "scan", { q: 1 })],
    [{ type: "tool_result", tool_use_id: "u-up", content: UNPERSISTED_TOOL_RESULT_TEXT, is_error: true, erix: {} }])];
  const dispatchedDerived = deriveRunStateFromLedger({ records: dispatched });
  assert.equal(dispatchedDerived.diagnostics.unsettledToolUses, 0);
  assert.equal(dispatchedDerived.evidence.tools, true);
  assert.deepEqual(dispatchedDerived.toolStats.get("scan"), { calls: 1, failures: 0 },
    "派发过 ⇒ 写侧执行器入口已 calls += 1 ⇒ 必须计一次（第四轮：修前被当成 pending 跳过了）");
  // **对照 2**：`PENDING` 那句是引擎**知道**没跑 ⇒ 结局已知（没跑、也没计）⇒ 可以表态。
  const never = [ledgerRound(1, [use("u-pd", "scan", { q: 1 })],
    [{ type: "tool_result", tool_use_id: "u-pd", content: PENDING_TOOL_RESULT_TEXT, is_error: true, erix: {} }])];
  const neverDerived = deriveRunStateFromLedger({ records: never });
  assert.equal(neverDerived.diagnostics.unsettledToolUses, 0);
  assert.equal(neverDerived.evidence.tools, true);
  assert.equal(neverDerived.toolStats.get("scan"), undefined, "没跑 ⇒ 不计（写侧也没计）");
});

test("E8 组·跨轮复用 tool_use_id 时，派发证据必须同轮才认（第三轮第 2 条）", () => {
  const records = [
    // 上一轮：真跑过、结果已落账。
    ledgerRound(5, [use("dup-id", "scan", { q: 1 })], [result("dup-id", { success: true })]),
    // 这一轮：同 id 复用，且**没有**结果行。
    ledgerRound(6, [use("dup-id", "scan", { q: 2 })], []),
  ];
  // 恢复行只说 round 5 那次执行过 ⇒ 不能替 round 6 那条没结果的调用背书。
  const stale = deriveRunStateFromLedger({ records,
    recoveredResults: [{ round: 5, toolUseId: "dup-id",
      toolResult: { type: "tool_result", tool_use_id: "dup-id", content: "out-5", erix: { success: true } } }] });
  assert.equal(stale.diagnostics.unsettledToolUses, 1, "旧轮的执行证据不算到这一轮头上");
  assert.equal(stale.evidence.tools, false, "不许冒充已表态（旧实现只认裸 id ⇒ 这里会变成 true）");
  const ctx = { toolErrorCount: 4, board: "白板" };
  applyDerivedRunStateToResumeContext(ctx, stale);
  assert.equal(ctx.toolErrorCount, 4, "快照失败数保留（旧实现在这里会被重算清成 0）");
  // **对照**：恢复行带的正是这一轮 ⇒ 认。
  const fresh = deriveRunStateFromLedger({ records,
    recoveredResults: [{ round: 6, toolUseId: "dup-id",
      toolResult: { type: "tool_result", tool_use_id: "dup-id", content: "out-6", erix: { success: true } } }] });
  assert.equal(fresh.diagnostics.unsettledToolUses, 0);
  assert.equal(fresh.diagnostics.recoveredToolResults, 1);
  assert.equal(fresh.evidence.tools, true);
});

test("E9 组·execute 档不证明执行器进过，尾部崩溃窗口算未结清（第三轮第 3 条）", () => {
  // 正是那个窗口：带解析判词的 `tool_use` 行**已落盘**（`orchestrator.js:6208-6211`），而执行器入口的
  // `calls += 1`（`run-snapshot-executor.js:295-297`）可能还没走到就崩了 ⇒ 那一发计没计，账本说不准。
  const records = [ledgerRound(2,
    [use("p-t", "exec", {}, { toolCallKey: "k-t", argumentsParseError: { reason: "bad json" } })], [])];
  const executePolicy = deriveRunStateFromLedger({ records, invalidArguments: "execute" });
  assert.equal(executePolicy.diagnostics.unsettledToolUses, 1, "配置只允许执行，不证明派发发生");
  assert.equal(executePolicy.evidence.tools, false);
  const ctx = { toolErrorCount: 6, toolStats: new Map([["exec", { calls: 3, failures: 1 }]]), board: "白板" };
  applyDerivedRunStateToResumeContext(ctx, executePolicy);
  assert.equal(ctx.toolErrorCount, 6, "不拿派生值盖快照（旧实现当已计数 ⇒ 会覆盖成派生那份）");
  assert.deepEqual(ctx.toolStats.get("exec"), { calls: 3, failures: 1 });
  // **对照**：默认 reject 档当场结清成错误结果 ⇒ 结局已知（没跑、也没计）⇒ 可以表态。
  const rejectPolicy = deriveRunStateFromLedger({ records });
  assert.equal(rejectPolicy.diagnostics.unsettledToolUses, 0);
  assert.equal(rejectPolicy.evidence.tools, true);
  assert.equal(rejectPolicy.toolStats.get("exec")?.calls ?? 0, 0, "reject 档那一发从不计数");
});

test("E10 组·同一调用先 interrupted 再补 UNPERSISTED 桩 ⇒ 派发证据覆盖先前的未执行标记（第五轮第 1 条）", () => {
  const records = [ledgerRound(3,
    [use("u-ri", "exec", { command: "pwd" }, { toolCallKey: "k-ri" })],
    [
      result("u-ri", { toolCallKey: "k-ri", executionStatus: "interrupted" }),
      { type: "tool_result", tool_use_id: "u-ri", content: UNPERSISTED_TOOL_RESULT_TEXT, is_error: true },
    ])];
  const derived = deriveRunStateFromLedger({ records });
  assert.equal(derived.diagnostics.unsettledToolUses, 0, "派发过 ⇒ 已结清");
  assert.equal(derived.evidence.tools, true);
  assert.deepEqual(derived.toolStats.get("exec"), { calls: 1, failures: 0 },
    "复放派发后补的 UNPERSISTED 桩必须把先前 interrupted 那发的 neverExecuted 清掉 ⇒ 计一次");
});
