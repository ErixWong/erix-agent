// @ts-check
// issue #1091 M4（装载事实进 round record）：装载发生在第 N 轮 ⇒ 那一轮的轮记录带 `toolSurface.added`；
// run-state 里另存**集合快照**；**压缩一轮之后**仍能只靠账本把已装载集读回来并组装进声明集。
//
// 判据（对应工单 M4）：
//   T1 轮记录里有逐轮增量：`record.toolSurface = { round, declared, added, removed }`，轮号就是 `record.round`；
//   T2 run-state 存的是**集合快照** `deterministic.loadedTools`，与 `deterministic.tools`（调用/失败**计数表**、
//      还被裁到 16 项）是两件事——本单不许复用后者，这里钉住两者同时存在且形状不同；
//   T3 **压缩真的发生过**（不是没折就当通过）；
//   T4 压缩之后组装：`createToolLoadState().rebuildFromRecords(store.load())` ⇒ 已装载工具仍在 `definitions`
//      （这就是「压缩后能重建已装载集」那条判据）；
//   T5 快照重建（`rebuildFromRunState`）与事实来源重建同口径；没有 deferred 工具的 run 重建出**空集**
//      （旧账本没有这个键 ⇒ 空，不是错误）。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { assembleToolSurface } from "../src/tools/surface.js";
import { createSceneToolsTool, SCENE_TOOLS_DEFINITION } from "../src/tools/scene-tools.js";
import {
  createToolLoadState,
  rebuildLoadedToolNames,
  loadedToolNamesFromRunState,
  TOOL_SURFACE_RECORD_FIELD,
} from "../src/tools/tool-load-state.js";
import { projectDurableRunState } from "./helpers/durable-run-state.js";

const text = (/** @type {string} */ value) => ({ type: "text", text: value });
const endTurn = (/** @type {string} */ value) => ({ content: [text(value)], stopReason: "end_turn" });
const toolTurn = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});

/** 场景：direct 的 `work` + deferred 的 `db_query`（带 `replay`）。 */
function createScenePart() {
  return {
    definitions: [
      { name: "work", description: "do some work", exposure: "direct", replay: "unsafe", inputSchema: { type: "object", properties: { step: { type: "string" } }, required: ["step"] } },
      { name: "db_query", description: "Run a SQL query against the project database", exposure: "deferred", replay: "unsafe", inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] } },
    ],
    executeTool: async (/** @type {string} */ name, /** @type {any} */ input) => `${name}:${JSON.stringify(input)}`,
  };
}

/**
 * 宿主侧的全部装配：装载状态 + 每轮重新装配的声明集 + 走装配器的执行面。
 * （与 M5 的 e2e 同一套骨架，这里先把它跑通在「有压缩」的那一格上。）
 */
function createHost({ providerScript, runId }) {
  const scene = createScenePart();
  const state = createToolLoadState();
  const deferredAll = scene.definitions.filter((tool) => tool.exposure === "deferred");
  const search = createSceneToolsTool({
    getDeferredByScene: () => new Map([["demo", deferredAll]]),
    getLoaded: () => state.loaded,
    load: (/** @type {string[]} */ names) => state.load(names),
  });
  const parts = [search, scene];
  const surface = () => assembleToolSurface({ parts, loaded: state.loaded });
  const store = createMemoryTranscriptStore();
  const options = {
    provider: createFakeProvider(providerScript),
    tools: () => surface().definitions,
    executeTool: async (/** @type {any} */ call) => surface().executeTool(call.name, call.input, call.context),
    capabilities: { ports: { strategy: createFoldStatisticalStrategy({ keepRounds: 1 }) } },
    store,
    runId,
    config: {
      run: { maxRounds: 5, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "先查库再干活，中间多写几句让上下文长起来 ".repeat(20) },
      metadata: { modelMetadata: { contextWindowTokens: 32000, maxOutputTokens: 1024 } },
      folding: { context: { budgetTokens: 220 } },
    },
  };
  return { options, store, state, parts, surface, deferredAll };
}

const SCRIPT = [
  toolTurn("c1", SCENE_TOOLS_DEFINITION.name, { scene: "demo" }),
  toolTurn("c2", "db_query", { sql: "select 1" }),
  toolTurn("c3", "work", { step: "一" }),
  endTurn("终稿"),
];

// ── T1 / T2 / T3 / T4：一次 run 里的装载事实、快照、压缩、重建 ────────────────────────
test("#1091-M4 装载那一轮的轮记录带 toolSurface.added；压缩过之后仍能只靠账本把已装载集组装回来", async () => {
  const runId = "1091-m4";
  const host = createHost({ providerScript: SCRIPT, runId });

  const result = await runDirect(host.options);
  assert.equal(result.termination?.reason, "end_turn", "四轮脚本必须正常收尾");
  const records = await host.store.load(runId);

  // T1：装载事实（增量 + 轮号）。scene_tools 在第 1 轮执行 ⇒ db_query 从第 2 轮起进声明集。
  const loadRecord = records.find((record) => record?.[TOOL_SURFACE_RECORD_FIELD]?.added?.includes("db_query"));
  assert.ok(loadRecord, `必须有一条轮记录把 db_query 记成 added，实际：${JSON.stringify(records.map((r) => r?.toolSurface))}`);
  assert.equal(loadRecord.round, 2, "轮号就是 record.round：装载发生在第 2 轮的声明集里");
  assert.ok(loadRecord[TOOL_SURFACE_RECORD_FIELD].declared.includes("db_query"));
  assert.deepEqual(loadRecord[TOOL_SURFACE_RECORD_FIELD].removed, [], "没有东西被撤下声明");
  // direct 那批（首轮就声明的）**不记帐**——它们是场景自己装配的，不是装载来的。
  assert.ok(!loadRecord[TOOL_SURFACE_RECORD_FIELD].added.includes("work"));

  // T3：压缩真的发生过（否则「压缩后能重建」这格是空转）。
  assert.ok(Array.isArray(result.compactionStats) && result.compactionStats.length > 0,
    `必须至少折过一次，实际：${JSON.stringify(result.compactionStats)}`);
  assert.ok(records.some((record) => record?.folded === true || record?.foldedRoundRange !== undefined),
    "轮记录里要有折叠痕迹（折叠删的是正文/折叠通道，不是轮记录上的 toolSurface）");

  // T2：run-state 存的是**集合快照**，与 `deterministic.tools` 那张计数表并存且形状不同。
  const runState = await projectDurableRunState(host.store, runId);
  assert.deepEqual(runState?.deterministic?.loadedTools?.names, ["db_query"], "快照 = 装载来的名字集");
  const countedTools = runState?.deterministic?.tools?.items ?? [];
  assert.ok(countedTools.every((entry) => typeof entry?.calls === "number"), "`deterministic.tools` 仍是调用计数表");
  assert.notDeepEqual(runState?.deterministic?.loadedTools, countedTools, "两个键不是一回事（不许复用计数表存装载集）");

  // T4：判据——压缩一轮之后组装，已装载工具仍在声明集里。
  const rebuilt = createToolLoadState();
  const names = rebuilt.rebuildFromRecords(records);
  assert.deepEqual(names, ["db_query"]);
  const assembled = assembleToolSurface({ parts: host.parts, loaded: rebuilt.loaded });
  assert.ok(assembled.definitions.some((tool) => tool.name === "db_query"),
    `重建后组装必须带 db_query，实际：${JSON.stringify(assembled.definitions.map((tool) => tool.name))}`);
  // T5：快照重建与事实来源同口径。
  assert.deepEqual(createToolLoadState().rebuildFromRunState(runState).names.slice(), names);
});

// ── T5：没有 deferred 工具的 run ⇒ 空集，且轮记录里根本没这个键 ────────────────────────
test("#1091-M4 没有装载过的 run：轮记录不写 toolSurface 键，重建出空集（旧账本读得动）", async () => {
  const runId = "1091-m4-legacy";
  const host = createHost({
    providerScript: [toolTurn("c1", "work", { step: "一" }), endTurn("终稿")],
    runId,
  });
  await runDirect(host.options);
  const records = await host.store.load(runId);

  assert.ok(records.every((record) => !(TOOL_SURFACE_RECORD_FIELD in record)),
    "没装载过 ⇒ 整个键缺席（不是写个空数组），旧 run 的轮记录形状逐字不变");
  assert.deepEqual([...rebuildLoadedToolNames(records)], []);
  assert.deepEqual([...loadedToolNamesFromRunState(await projectDurableRunState(host.store, runId))], []);
  assert.equal(await projectDurableRunState(host.store, runId).then((state) => state?.deterministic?.loadedTools), undefined,
    "没装载过 ⇒ run-state 里也不写这个键");
});

test("#1091-M4 重建器的形状：只认 added，重复/空白/非字符串都不进集合", () => {
  const records = [
    { round: 2, toolSurface: { round: 2, added: ["db_query", "db_query", "  ", 7, "csv_export"], removed: [] } },
    { round: 3, toolSurface: { round: 3, added: [], removed: ["db_query"] } },
    { round: 4 },
  ];
  assert.deepEqual([...rebuildLoadedToolNames(records)].sort(), ["csv_export", "db_query"],
    "事实来源是「曾经进入过声明集」的并集；某轮 removed 不把名字从历史里抹掉（那是装配的事，不是事实）");
  const state = createToolLoadState({ initial: ["preset"] });
  assert.deepEqual(state.names(), ["preset"]);
  assert.deepEqual(state.load(["db_query", "db_query", ""]), ["db_query"], "load 幂等且只报真正新增的");
  assert.equal(state.isLoaded("db_query"), true);
});

// ── F4（评审修复）：装载快照不完整时的明确信号 + 先 run-state 后 records 的合并语义 ────────
test("#1091-F4 快照被裁（omitted>0）⇒ rebuildFromRunState 明确报不完整；先 run-state 后 records = records 完整集", () => {
  const loadedNames = Array.from({ length: 100 }, (_u, index) => `tool_${String(index).padStart(3, "0")}`);
  // 快照的定长窗口只留 64 个、记 omitted=36（与 run-state `normalizeLoadedTools` 同形状）。
  const state = { deterministic: { loadedTools: { names: loadedNames.slice(0, 64), total: 100, omitted: 36 } } };
  // 事实来源（轮记录增量）是完整的 100 个。
  const records = [{ round: 5, [TOOL_SURFACE_RECORD_FIELD]: { round: 5, added: loadedNames, removed: [] } }];

  const st = createToolLoadState();
  const snapshot = st.rebuildFromRunState(state);
  assert.equal(snapshot.incomplete, true, "omitted>0 ⇒ 明确报不完整（不抛、不静默接受）");
  assert.equal(snapshot.omitted, 36, "把裁掉的数量报出来");
  assert.equal(snapshot.names.length, 64, "快照里看得见的那批仍并进结果");

  // 先 run-state、后 records：records 是事实来源、会 clear 重算 ⇒ 合并结果 = records 的完整集。
  const merged = st.rebuildFromRecords(records);
  assert.equal(merged.length, 100, "合并结果含全部 100 个（不是被裁后的 64）");
  assert.deepEqual(merged, [...loadedNames].sort(), "合并结果逐字等于 records 的完整集");
});
