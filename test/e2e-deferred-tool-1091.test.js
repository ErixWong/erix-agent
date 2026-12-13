// @ts-check
// issue #1091 M5（六步 e2e）：一个 `deferred` 工具走通全链——离线、脚本化假 provider，不调真实 API。
//
// 六步（与工单逐条对应，顺序就是流程顺序，不并行不跳步）：
//   ① 场景注册：1 个场景，`db_query` 标 `deferred`（direct 的 `work` + `scene_tools` 一起装配）；
//   ② 第一次请求：`tools` 里**没有** `db_query`（只进索引，不进 prompt）；
//   ③ 脚本化模型调 `scene_tools({query:"sql"})` ⇒ 返回里含 `db_query`，且它被标为已装载；
//   ④ 第二次请求：`db_query` **出现**，且 `toolDefinitionTokens` 比第一次**大**（前后值都打出来）；
//   ⑤ 模型直调 `db_query` ⇒ 执行成功（执行器面含全量，不被 registry 当未知工具）；
//   ⑥ 压缩一轮后再组装 ⇒ `db_query` 仍在声明集里（装载事实来自轮记录，不活在内存里）。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { estimateToolDefinitionTokens } from "../src/tokens.js";
import { assembleToolSurface } from "../src/tools/surface.js";
import { createSceneToolsTool, SCENE_TOOLS_DEFINITION } from "../src/tools/scene-tools.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";

const text = (/** @type {string} */ value) => ({ type: "text", text: value });
const endTurn = (/** @type {string} */ value) => ({ content: [text(value)], stopReason: "end_turn" });
const toolTurn = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});

const namesOf = (/** @type {any[]} */ tools) => (Array.isArray(tools) ? tools.map((tool) => tool?.name) : tools);

test("#1091-M5 六步 e2e：deferred 的 db_query 从「不在 prompt」到「被装载、被执行、压缩后仍在」", async (t) => {
  // ── ① 场景注册：一个场景两个工具，`db_query` 是 deferred；装载状态由宿主持有 ──────────────
  const scene = {
    definitions: [
      {
        name: "work", scene: "demo", description: "Do a unit of work", exposure: "direct", replay: "unsafe",
        inputSchema: { type: "object", properties: { step: { type: "string" } }, required: ["step"] },
      },
      {
        name: "db_query", scene: "demo", description: "Run a SQL query against the project database",
        exposure: "deferred", replay: "unsafe",
        inputSchema: { type: "object", properties: { sql: { type: "string" }, limit: { type: "number" } }, required: ["sql"] },
      },
    ],
    executeTool: async (/** @type {string} */ name, /** @type {any} */ input) => {
      if (name === "db_query") return { rows: [[1, "alice"], [2, "bob"]], sql: input.sql };
      return `work:${input.step}`;
    },
  };
  const loadState = createToolLoadState();
  const deferredIndex = scene.definitions.filter((tool) => tool.exposure === "deferred");
  const searchPart = createSceneToolsTool({
    getDeferredByScene: () => new Map([["demo", deferredIndex]]),
    getLoaded: () => loadState.loaded,
    load: (/** @type {string[]} */ names) => loadState.load(names),
  });
  const parts = [searchPart, scene];
  const surface = () => assembleToolSurface({ parts, loaded: loadState.loaded });
  const runId = "1091-m5";
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    toolTurn("c1", SCENE_TOOLS_DEFINITION.name, { scene: "demo" }), // 按 id 装载 demo 场景
    toolTurn("c2", "db_query", { sql: "select id, name from users" }),
    toolTurn("c3", "work", { step: "汇总" }),
    endTurn("终稿：查完并汇总"),
  ]);

  const surfaceAtStart = surface();
  assert.deepEqual(surfaceAtStart.definitions.map((tool) => tool.name), [SCENE_TOOLS_DEFINITION.name, "work"]);
  assert.deepEqual(surfaceAtStart.deferred.map((tool) => tool.name), ["db_query"]);
  assert.equal(surfaceAtStart.deferred[0].replay, "unsafe", "① deferred 的 replay 一个字段都不许丢");

  // ── run：预算设小 ⇒ 中途必然压缩（第 ⑥ 步的前提）───────────────────────────────────────
  const result = await runDirect({
    provider,
    tools: () => surface().definitions,
    executeTool: async (/** @type {any} */ call) => surface().executeTool(call.name, call.input, call.context),
    capabilities: { ports: { strategy: createFoldStatisticalStrategy({ keepRounds: 1 }) } },
    store,
    runId,
    config: {
      run: { maxRounds: 5, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "先查用户表，再汇总。".repeat(18) },
      metadata: { modelMetadata: { contextWindowTokens: 32000, maxOutputTokens: 1024 } },
      // 预算故意给到 220：这四发脚本只有这样才能**必然**触发折叠（第 ⑥ 步的前提）。
      // 代价是 run 里会打出两条 `history_render` 诊断（历史块折完仍装不下 220 ⇒ 不插入）——
      // 那是小预算的正常产物，不是本片引入的行为，测试不吞诊断。
      folding: { context: { budgetTokens: 220 } },
    },
  });
  assert.equal(result.termination?.reason, "end_turn", "四轮的脚本必须跑完");
  // ③⑤ 的证据从**账本**读：`result.messages` 是**活动上下文**，这一趟预算只有 220、中途真折过，
  // 首发那几轮的正文已经被折走（折掉的正是第 ⑥ 步要的前提）。账本里的消息行不受折叠影响。
  const records = await store.load(runId);
  const ledgerMessages = records.flatMap((record) => record?.messages ?? []);
  const toolResultOf = (/** @type {string} */ toolUseId) => JSON.stringify(
    ledgerMessages
      .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
      .find((block) => block?.type === "tool_result" && block?.tool_use_id === toolUseId)?.content ?? "",
  );

  // ── ② 第一次请求里根本没有 db_query ─────────────────────────────────────────────────────
  assert.ok(provider.requests.length >= 4, `至少四发请求，实际 ${provider.requests.length}`);
  const firstNames = namesOf(provider.requests[0].tools);
  assert.deepEqual(firstNames, [SCENE_TOOLS_DEFINITION.name, "work"], "② 首发的声明集里没有 db_query");
  assert.ok(!firstNames.includes("db_query"));
  const tokensFirst = estimateToolDefinitionTokens(provider.requests[0].tools);

  // ── ③ scene_tools 命中并把 db_query 标为已装载 ──────────────────────────────────────────
  assert.deepEqual([...loadState.loaded], ["db_query"], "③ 命中项必须已装载");
  const searchText = toolResultOf("c1");
  assert.match(searchText, /db_query/u, "③ scene_tools 的返回里必须含 db_query");
  assert.match(searchText, /Run a SQL query against the project database/u, "命中条目带描述");
  assert.match(searchText, /sql: string/u, "命中条目带紧凑签名（必填字段）");

  // ── ④ 第二次请求里 db_query 出现，且工具项变大 ──────────────────────────────────────────
  const secondNames = namesOf(provider.requests[1].tools);
  assert.ok(secondNames.includes("db_query"), `④ 第二发必须带上 db_query，实际：${JSON.stringify(secondNames)}`);
  const tokensSecond = estimateToolDefinitionTokens(provider.requests[1].tools);
  assert.ok(tokensSecond > tokensFirst, `④ 工具项必须变大：${tokensFirst} -> ${tokensSecond}`);
  t.diagnostic(`toolDefinitionTokens: 首发 ${tokensFirst} → 装载后第二发 ${tokensSecond}（+${tokensSecond - tokensFirst}）`);
  // 同一轮内不换集（结构性限制）：第三、四发继续带着它，没有回头掉过。
  assert.ok(namesOf(provider.requests[2].tools).includes("db_query"));
  assert.ok(namesOf(provider.requests[3].tools).includes("db_query"));

  // ── ⑤ 模型直调 db_query ⇒ 执行成功（不是「未知工具」）─────────────────────────────────
  const queryText = toolResultOf("c2");
  assert.match(queryText, /select id, name from users/u, "⑤ db_query 必须真的执行了（入参回显）");
  assert.match(queryText, /alice/u, "⑤ 执行结果原样回到模型");
  assert.ok(!/Unknown tool/u.test(queryText), "⑤ deferred 工具不得被当未知工具");

  // ── ⑥ 压缩一轮之后再组装 ⇒ db_query 仍在 ───────────────────────────────────────────────
  assert.ok(Array.isArray(result.compactionStats) && result.compactionStats.length > 0,
    "⑥ 前提：这一趟真的折过（预算 220，脚本四发）");
  // F5（顺序断言，从**轮记录**取，不从内存状态）：装载事件的轮号必须严格早于折叠事件的轮号——
  // 证明「装载发生在压缩之前」，于是压缩折掉装载轮的正文之后，装载事实仍能从轮记录的
  // `toolSurface` 增量里恢复回来（这正是第⑥步要证的事）。把 `<` 改反就会红。
  const loadRound = records.find((record) => (record?.toolSurface?.added ?? []).includes("db_query"))?.round;
  const foldRounds = records
    .filter((record) => record?.folded === true || record?.foldedRoundRange !== undefined)
    .map((record) => record.round)
    .filter((round) => Number.isFinite(round));
  assert.ok(Number.isFinite(loadRound), `轮记录里要有 db_query 的装载轮号，实际：${JSON.stringify(loadRound)}`);
  assert.ok(foldRounds.length > 0, "轮记录里要有折叠事件的轮号");
  const firstFoldRound = Math.min(...foldRounds);
  assert.ok(loadRound < firstFoldRound,
    `F5 顺序：装载(第${loadRound}轮) 必须严格早于 折叠(第${firstFoldRound}轮)`);
  const rebuilt = createToolLoadState();
  const rebuiltNames = rebuilt.rebuildFromRecords(records);
  assert.deepEqual(rebuiltNames, ["db_query"], "⑥ 只靠账本重建装载集");
  const afterFold = assembleToolSurface({ parts, loaded: rebuilt.loaded });
  assert.ok(afterFold.definitions.some((tool) => tool.name === "db_query"),
    `⑥ 折过之后再组装必须仍带 db_query，实际：${JSON.stringify(namesOf(afterFold.definitions))}`);
  assert.deepEqual(namesOf(afterFold.definitions), [SCENE_TOOLS_DEFINITION.name, "work", "db_query"]);
  // 重建出来的集喂回引擎，声明集的 token 数与折前一致（不是「名字回来了但元数据丢了」）。
  assert.equal(
    estimateToolDefinitionTokens(afterFold.definitions),
    estimateToolDefinitionTokens(provider.requests[3].tools),
    "⑥ 重建后的声明集与 run 里那份等价",
  );
});
