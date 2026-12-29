// @ts-check
// issue #1263（store v2 **P1(b)**）：账本非空 + `resume !== true` ⇒ 明确拒绝（fail-closed）。
//
// 设计稿 `docs/design/2026-12-27-store-v2-shape.md` §4 的裁决是「不用 `epoch`，新一代必须换新 `runId`」，
// 本文件钉的就是它那条**实现落点①**：
//   1) 非空账本 + 新起 ⇒ 终局点名「换新 runId」，**且盘上一行都不许多**（探测排在 `clearRecoveryRows` 之前）；
//   2) **三张表都算**：`load` / `loadEvents` / `listRecoveryRows` 任一有行即算非空（不是只挑轮记录）；
//   3) 空账本的新起照旧、`resume === true` 照旧、`persistence: "none"` 不探；
//   4) 探针自己读不到 ≠「读到空」⇒ 仍响亮（`persistence_failed` + `phase` 点名这一步）；
//   5) 可选能力缺席（`listRecoveryRows`）不参与判定 ⇒ 清盘收敛为「账本为空时的残留恢复行」那条语义。
//
// 判据 reason/字段**不拼字面量**（与 `test/store/ledger-recovery-rows-769.test.js` 同纪律）：全部从
// `src/loop/run-start-guard.js` 导入，拼错了会红在导入处而不是断言处。
//
// 零 npm 依赖：只用 `node:` 内置 + 相对路径。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { makeTmp } from "./helpers/tmp.js";
import { runDirect, directError } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFileTranscriptStore } from "../src/store/file.js";
import { buildUnledgeredToolResultRecoveryRow } from "../src/store/recovery-rows.js";
import {
  LEDGER_OCCUPANCY_UNKNOWN_REASON,
  LEDGER_PROBE_PHASE,
  RUN_ID_NOT_FRESH_REASON,
  readLedgerOccupancy,
} from "../src/loop/run-start-guard.js";
// issue #1263 评审一轮 P3：子 run 的占用判据必须复用引擎那支探针（宿主侧不许写第二份）。
import { childLedgerIsContinuation } from "../bin/delegation.js";
// issue #1277（方案 C）评审二轮 P1：投影伪行的构造与占用判据共用同一份口径。
import { encodeInputPendingEvent, projectPendingInputs } from "../src/store/input-pending.js";

const finalRound = (/** @type {string} */ text) => ({
  content: [{ type: "text", text }],
  stopReason: "end_turn",
});

const baseOptions = (/** @type {any} */ extra) => ({
  // 最小跑法与 `test/store/ledger-recovery-rows-769.test.js` 逐字同形（fake provider 直接当 `provider` 递，
  // `executeTool` 是扁平选项名，`completion: false` 把收尾那一折关掉，省一格无关的模型调用）。
  initialUserMessage: "开一个问题",
  executeTool: async () => "ok",
  config: { run: { completion: false } },
  ...extra,
});

/** 跑一次「新起」（不给 `resume`）。 */
const freshRun = (/** @type {any} */ extra) => runDirect(baseOptions(extra));
/** 同上，但取抛出的错误（不抛 ⇒ `null`）。 */
const freshError = (/** @type {any} */ extra) => directError(baseOptions(extra));

/**
 * 包一层 store：数四个读口/清盘口各被调了几次（「不探」与「清盘不发生」两格要用），语义逐字透传
 * （包裹法与 `test/store/ledger-recovery-rows-769.test.js` 同形）。`omit` 用来测**可选能力缺席**那一格。
 *
 * @param {any} inner
 * @param {string[]} [omit] 要删掉的方法名（模拟宿主没实现那项可选能力）
 */
function countedStore(inner, omit = []) {
  const calls = { load: 0, loadEvents: 0, listRecoveryRows: 0, clearRecoveryRows: 0 };
  const store = {
    ...inner,
    async load(/** @type {string} */ runId) { calls.load += 1; return await inner.load(runId); },
    async loadEvents(/** @type {string} */ runId) { calls.loadEvents += 1; return await inner.loadEvents(runId); },
    async listRecoveryRows(/** @type {string} */ runId) {
      calls.listRecoveryRows += 1;
      return await inner.listRecoveryRows(runId);
    },
    async clearRecoveryRows(/** @type {string} */ runId) {
      calls.clearRecoveryRows += 1;
      return await inner.clearRecoveryRows(runId);
    },
  };
  for (const name of omit) delete store[name];
  return { store, inner, calls };
}

/** file store 那份目录的「盘上现状」：文件名 → 非空行数（清盘是删文件，所以文件集合本身也算现状）。 */
function diskSnapshot(/** @type {string} */ dir) {
  /** @type {Record<string, number>} */
  const snapshot = {};
  for (const name of readdirSync(dir)) {
    snapshot[name] = readFileSync(join(dir, name), "utf8")
      .split("\n").filter((line) => line !== "").length;
  }
  return snapshot;
}

const seededRecoveryRow = (/** @type {string} */ runId) => buildUnledgeredToolResultRecoveryRow({
  runId, round: 1, toolUseId: "call-prev-gen",
  toolResult: { type: "tool_result", tool_use_id: "call-prev-gen", content: "prev gen" },
});

// ── 1) 非空账本 + 新起 ⇒ 拒，且盘上一行都不许多 ────────────────────────────────

test("#1263-1 同 runId 账本非空 + 新起 ⇒ 终局点名「换新 runId」，且盘上一行都不许多", async () => {
  const dir = await makeTmp("erix-1263-disk-");
  const store = createFileTranscriptStore({ dir });
  await freshRun({
    store, provider: createFakeProvider([finalRound("第一代")]),
    runId: "p1263-gen", initialUserMessage: "第一代问题",
  });
  const before = diskSnapshot(dir);
  assert.ok((before["p1263-gen.jsonl"] ?? 0) > 0, `前置：第一代确实落了轮记录（账本非空），实际 ${JSON.stringify(before)}`);

  const secondProvider = createFakeProvider([finalRound("第二代")]);
  const thrown = await freshError({
    store, provider: secondProvider, runId: "p1263-gen", initialUserMessage: "第二代问题",
  });
  assert.ok(thrown, "非空账本上的新起必须抛错（不能跑完）");
  assert.equal(
    thrown?.termination?.reason, RUN_ID_NOT_FRESH_REASON,
    `终局 reason 必须是专门的 "${RUN_ID_NOT_FRESH_REASON}"，不能是 persistence_failed（那样宿主会以为 store 坏了）`,
  );
  // detail 要一眼看懂：点名「非空」+ 哪个 `runId` + 宿主的出路。
  const detail = String(thrown?.termination?.detail ?? "");
  assert.match(detail, /not empty/, "detail 要点名「这个 runId 的账本非空」");
  assert.match(detail, /runId=p1263-gen/, "detail 要点名是哪个 runId");
  assert.match(detail, /requires a NEW runId/, "detail 要点名宿主唯一出路：换一个新 runId");
  assert.match(detail, /resume: true/, "detail 要点名另一条路：要接着这本账本就 resume: true");
  assert.match(String(thrown?.message ?? ""), /NEW runId/, "抛出的 message 与 termination.detail 同源（只读 message 的宿主也看得见）");
  assert.equal(thrown?.code, RUN_ID_NOT_FRESH_REASON, "错误自己的 code 与 termination.reason 同名（catch 里两条路都能分流）");
  // 机读字段：哪张表非空、各几行 ⇒ 宿主不必解析文案。
  assert.equal(thrown?.termination?.runId, "p1263-gen", "termination 直接带 runId");
  assert.deepEqual(thrown?.termination?.nonEmptyChannels, ["rounds"], "nonEmptyChannels 只点名真非空的那张表");
  assert.equal(
    thrown?.termination?.ledgerRowCounts?.rounds, (await store.load("p1263-gen")).length,
    "报出的行数与引擎读口一致（就是 `load()` 那个折叠后的轮数，不是裸文件行数）",
  );
  // 不是持久化故障 ⇒ `persistence_failed` 家族那三个字段一个都不许出现。
  for (const key of ["operation", "phase", "sideEffect"]) {
    assert.equal(thrown?.termination?.[key], undefined, `${key} 是 persistence_failed 的面，本格不许写`);
  }
  // **盘上一行都不许多**：探测排在 `clearRecoveryRows` 之前 ⇒ 连清盘都没发生。
  assert.deepEqual(diskSnapshot(dir), before, "被拒的 run 在盘上一行都不许多（连清盘都不许先做）");
  assert.equal(secondProvider.requests.length, 0, "被拒的 run 一个请求也不发");
});

test("#1263-2 三张表都算：只有 events 有行 ⇒ 也拒（不是只挑轮记录）", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendEvent("p1263-events", {
    eventKey: "todo-update:1", kind: "todo-update", payload: { items: [] },
  });
  assert.equal((await store.load("p1263-events")).length, 0, "前置：轮记录是空的（只有 events 非空）");

  const thrown = await freshError({ store, provider: createFakeProvider([finalRound("x")]), runId: "p1263-events" });
  assert.equal(thrown?.termination?.reason, RUN_ID_NOT_FRESH_REASON, "events 单独非空也算账本非空");
  assert.deepEqual(thrown?.termination?.nonEmptyChannels, ["events"]);
  assert.equal(thrown?.termination?.ledgerRowCounts?.events, 1);
});

test("#1263-2b 只有恢复行有行 ⇒ 也算非空 ⇒ 拒，且那几行不清掉（判据的证据还在）", async () => {
  const { store, calls } = countedStore(createMemoryTranscriptStore());
  await store.appendRecoveryRow("p1263-rec", seededRecoveryRow("p1263-rec"));
  const thrown = await freshError({ store, provider: createFakeProvider([finalRound("x")]), runId: "p1263-rec" });
  assert.equal(thrown?.termination?.reason, RUN_ID_NOT_FRESH_REASON, "恢复行单独非空也算账本非空");
  assert.deepEqual(thrown?.termination?.nonEmptyChannels, ["recoveryRows"]);
  assert.equal(calls.clearRecoveryRows, 0, "被拒之后不许再清盘（否则判据把自己看到的证据擦掉）");
  assert.deepEqual(
    (await store.listRecoveryRows("p1263-rec")).map((/** @type {any} */ row) => row.toolUseId),
    ["call-prev-gen"],
    "上一代的恢复行必须原样留在盘上（宿主接下来要 resume 的就是它）",
  );
});

test("#1263-3 resume 缺省与 resume:false 都算「新起」⇒ 都拒；resume:true 照旧续跑", async () => {
  const store = createMemoryTranscriptStore();
  await freshRun({ store, provider: createFakeProvider([finalRound("第一代")]), runId: "p1263-resume" });

  for (const resume of [undefined, false]) {
    const thrown = await freshError({
      store, provider: createFakeProvider([finalRound("x")]), runId: "p1263-resume",
      ...(resume === undefined ? {} : { resume }),
    });
    assert.equal(
      thrown?.termination?.reason, RUN_ID_NOT_FRESH_REASON,
      `resume=${String(resume)} 与「新起」同义，必须被拒`,
    );
  }

  // `resume === true` 照旧：非空账本是它的正常工作面，不许被这道闸拦下。
  const resumedProvider = createFakeProvider([finalRound("续跑终稿")]);
  const resumed = await runDirect(baseOptions({
    store, provider: resumedProvider, runId: "p1263-resume", resume: true,
  }));
  assert.equal(resumed?.finalText, "续跑终稿", "resume:true 照旧跑完");
  assert.equal(resumed?.termination?.reason, "end_turn");
  assert.ok(resumedProvider.requests.length > 0, "续跑确实发了请求");

  // **非布尔真值（`'yes'` / `1`）按新起处理**（评审一轮 P2）：这道闸与下面那次 `clearRecoveryRows` 必须
  // 是同一条判据，而清盘那条是严格拼写 `resume !== true`。留在真值判断上会自相矛盾：`'yes'` 跳过探针
  // （被当成续跑）、随后却被 `resume !== true` 清掉恢复行 —— 清掉的正是它声称要接着用的那一代证据。
  // ⇒ 非空账本 + `'yes'` / `1` 现在**拒**（反向证：判据退回 `!resume`，这两条就红）。
  for (const truthyResume of ["yes", 1]) {
    const truthyThrown = await freshError({
      store, provider: createFakeProvider([finalRound(`truthy ${String(truthyResume)} 不该被放行`)]),
      runId: "p1263-resume", resume: truthyResume,
    });
    assert.ok(truthyThrown, `resume=${JSON.stringify(truthyResume)} 在空/非空账本上的新起必须抛（不许跑完）`);
    assert.equal(
      truthyThrown?.termination?.reason, RUN_ID_NOT_FRESH_REASON,
      `resume=${JSON.stringify(truthyResume)} 与清盘同口径算新起 ⇒ 非空账本必须拒`,
    );
    assert.equal(truthyThrown?.code, RUN_ID_NOT_FRESH_REASON, "错误自己的 code 与终局 reason 同名");
  }
});

// ── 2) 三条「照旧」 ──────────────────────────────────────────────────────────

test("#1263-4 空账本的新起照旧（探测放行，该写的照常写、该清的照常清）", async () => {
  const { store, calls } = countedStore(createMemoryTranscriptStore());
  const provider = createFakeProvider([finalRound("空账本新起")]);
  const result = await freshRun({ store, provider, runId: "p1263-empty" });
  assert.equal(result?.finalText, "空账本新起", "空账本的新起不许被拒");
  assert.ok(
    calls.load > 0 && calls.loadEvents > 0 && calls.listRecoveryRows > 0,
    `空账本也要真探过三张表，实际 ${JSON.stringify(calls)}`,
  );
  assert.equal(calls.clearRecoveryRows, 1, "探测放行后照旧清恢复行（顺序：先探后清）");
  assert.ok((await store.load("p1263-empty")).length > 0, "轮记录照常写");

  // 同一口径的**源码面**（评审一轮 P2）：这道闸与下面那次 `clearRecoveryRows` 必须写**同一条严格拼写**。
  // 行为面已由 #1263-3 钉住（`'yes'` / `1` + 非空账本 ⇒ 拒）；「`'yes'` 也要清盘」这一半在行为面上跑不出
  // 成功路径（真值 resume 会走读侧重建，空账本上报「无可恢复记录」），所以它与「先探后清」一样靠源码钉：
  // 两处判据都必须是 `resume !== true`，且闸门里不许留 `!resume`（反向证：任一处退回真值判断就红）。
  const gateSource = readFileSync(new URL("../src/loop/orchestrator.js", import.meta.url), "utf8");
  assert.ok(
    gateSource.includes("if (resume !== true && persistenceRequired) {"),
    "开跑闸门必须用严格拼写 `resume !== true`（与清盘同一条判据）",
  );
  assert.ok(
    gateSource.includes("  if (resume !== true) {\n    try {\n      await persist(\"clearRecoveryRows\", runId);"),
    "清盘那一处仍是严格拼写，且与闸门逐字同一条",
  );
  assert.equal(
    gateSource.includes("if (!resume && persistenceRequired)"), false,
    "闸门里不许留真值判断 `!resume`（那会与清盘判据分叉：`'yes'` 跳探针却被清盘）",
  );
});

test('#1263-5 persistence:"none" 不探（一个读口都不碰，也不发任何诊断）', async () => {
  const { store, calls } = countedStore(createMemoryTranscriptStore());
  await store.appendRound("p1263-none", { round: 1, messages: [], dedupKey: "seed-none" });
  /** @type {any[]} */
  const events = [];
  const provider = createFakeProvider([finalRound("没开持久化")]);
  const result = await freshRun({
    store, provider, runId: "p1263-none", persistence: "none",
    onEvent: (/** @type {any} */ event) => events.push(event),
  });
  assert.equal(result?.finalText, "没开持久化", "没开持久化时账本非空也不拒（根本没有 store 可探）");
  assert.deepEqual(
    calls,
    { load: 0, loadEvents: 0, listRecoveryRows: 0, clearRecoveryRows: 0 },
    "持久化关着 ⇒ 探针与清盘都不许碰 store",
  );
  assert.equal(
    events.filter((event) => event?.type === "persistence_error").length, 0,
    "不许发持久化错误事件（与「没清盘也不发诊断」同一条口径）",
  );
});

test("#1263-6 恢复行「能写却读不到」⇒ 占用未知 ⇒ 也 fail-closed（不许把没看见当看见是空的）", async () => {
  // 评审一轮 P1：`listRecoveryRows` 是可选能力，但**这个 store 会写恢复行**（`appendRecoveryRow` 在）——
  // 那张表完全可能装着上一代留下的恢复行证据，而探针读不到它。旧口径「缺席 ⇒ 当空集放行」
  // 等于用「没看见」冒充「看见是空的」，并且随即把那份证据清掉（下面两条断言钉的就是旧现场）。
  const { store, inner, calls } = countedStore(createMemoryTranscriptStore(), ["listRecoveryRows"]);
  assert.equal(store.listRecoveryRows, undefined, "前置：读口必须真的缺席（可选能力）");
  assert.equal(typeof store.appendRecoveryRow, "function", "前置：写侧在 ⇒ 这张表可能有行");
  await inner.appendRecoveryRow("p1263-unknown", seededRecoveryRow("p1263-unknown"));
  const provider = createFakeProvider([finalRound("不该被放行")]);
  const thrown = await freshError({ store, provider, runId: "p1263-unknown" });
  assert.ok(thrown, "占用未知必须抛（当成空就会放行，并清掉上一代的执行证据）");
  assert.equal(
    thrown?.termination?.reason, LEDGER_OCCUPANCY_UNKNOWN_REASON,
    "必须用点名「读不准」的专门 reason（不是 run_id_not_fresh：探针并没有看见非空）",
  );
  assert.equal(thrown?.code, LEDGER_OCCUPANCY_UNKNOWN_REASON, "错误自己的 code 与终局 reason 同名");
  assert.equal(thrown?.termination?.runId, "p1263-unknown");
  assert.deepEqual(thrown?.termination?.unknownChannels, ["recoveryRows"], "要点名是哪张表读不准");
  assert.equal(
    thrown?.termination?.ledgerRowCounts?.recoveryRows, null,
    "没读过的表行数是 null，不是 0（0 会把「没看见」谎报成「看见是空的」）",
  );
  const detail = String(thrown?.termination?.detail ?? "");
  assert.match(detail, /cannot be established/, "detail 要点名「占用读不准」");
  assert.match(detail, /listRecoveryRows/, "detail 要点名缺的那个读口");
  assert.match(detail, /NEW runId/, "detail 要点名出路之一：换新 runId");
  assert.match(detail, /resume: true/, "detail 要点名出路之一：明说这次是续跑");
  assert.equal(thrown?.termination?.nonEmptyChannels?.length ?? 0, 0, "没有一张表被看见非空");
  for (const key of ["operation", "phase", "sideEffect"]) {
    assert.equal(thrown?.termination?.[key], undefined, `${key} 是 persistence_failed 的面，本格不许写`);
  }
  assert.equal(calls.clearRecoveryRows, 0, "被拒之后不许清盘（旧口径正是在这里把上一代恢复行擦掉的）");
  assert.equal(provider.requests.length, 0, "一个请求也不发");
  assert.deepEqual(
    (await inner.listRecoveryRows("p1263-unknown")).map((/** @type {any} */ row) => row.toolUseId),
    ["call-prev-gen"],
    "上一代的恢复行原样还在盘上（宿主接下来要么实现读口、要么 resume、要么换新 ID 从头跑）",
  );
});

test("#1263-6b 恢复行通道**三件方法全缺** ⇒ 那是宿主的声明，放行；任一面在场 ⇒ 占用未知，拒", async () => {
  // (b) 的两半（评审二轮 P1）。判据面 = `appendRecoveryRow` / `clearRecoveryRows`（读口本身缺席才会走到
  // 这个分支）。方法缺席**证明不了持久化数据不存在**，所以「写侧或清盘侧在场」就足够把这张表当成活的：
  // 尤其是**只有清盘侧**那一半——引擎会在被放行的新起上调它，等于「一次都没读过那张表却把它清了」。
  const writeOnly = { load: async () => [], loadEvents: async () => [], appendRecoveryRow: async () => true };
  assert.equal(
    (await readLedgerOccupancy({ store: writeOnly, runId: "x" })).unknownChannels.length, 1,
    "前置：只有写侧 ⇒ 未知（这一半由 -6 端到端钉）",
  );
  const clearOnly = { load: async () => [], loadEvents: async () => [], clearRecoveryRows: async () => [] };
  const clearOnlyOccupancy = await readLedgerOccupancy({ store: clearOnly, runId: "x" });
  assert.deepEqual(clearOnlyOccupancy.unknownChannels, ["recoveryRows"],
    "只有清盘侧也算「这张表是活的」⇒ 占用未知（反向证：判据只认 appendRecoveryRow 就红在这里）");
  assert.deepEqual(clearOnlyOccupancy.skipped, [], "不许同时记成「通道不存在」");
  assert.deepEqual(clearOnlyOccupancy.recoveryRowSurface, ["clearRecoveryRows"], "在场的面要留着写进 detail");
  // 端到端：那种新起被拒，且**清盘一次都没发生**（旧判据只认写侧 ⇒ 这里会被放行并清掉看不见的表）。
  const { store: halfStore, calls: halfCalls } = countedStore(createMemoryTranscriptStore(), ["listRecoveryRows"]);
  const refusedHalf = await freshError({ store: halfStore, provider: createFakeProvider([finalRound("x")]), runId: "p1263-clear-only" });
  assert.equal(refusedHalf?.termination?.reason, LEDGER_OCCUPANCY_UNKNOWN_REASON,
    "内置 store 有写侧也有清盘侧、只缺读口 ⇒ 拒（这一格与 -6 的差别只在预置了行没有，判据面相同）");
  assert.equal(halfCalls.clearRecoveryRows, 0, "被拒 ⇒ 不许调清盘（没读过的表不许清）");
  assert.match(String(refusedHalf?.termination?.detail ?? ""), /clearRecoveryRows/,
    "detail 要点名在场的方法是哪些（宿主才知道自己少实现了哪一个）");

  // 端到端的**纯清盘侧**形状（真实宿主会给的桩：必需面 + 一个清盘承诺，没有恢复行读写口）。
  // 反向证：判据面退回只认 `appendRecoveryRow` ⇒ 这种 store 被放行、清盘被调 ⇒ 下面两条红。
  let clearCalls = 0;
  const clearOnlyStore = {
    async appendRound() {}, async load() { return []; },
    async appendEvent() { return true; }, async loadEvents() { return []; },
    async appendMessage() { return true; }, async loadMessages() { return []; },
    async clearRecoveryRows() { clearCalls += 1; return []; },
  };
  const clearOnlyThrown = await freshError({
    store: clearOnlyStore, provider: createFakeProvider([finalRound("清盘侧在场")]), runId: "p1263-clear-only-2",
  });
  assert.equal(clearOnlyThrown?.termination?.reason, LEDGER_OCCUPANCY_UNKNOWN_REASON,
    "只承诺清盘、读不到那张表 ⇒ 占用未知 ⇒ 拒（「能清不能读」= 清一张自己没读过的表）");
  assert.deepEqual(clearOnlyThrown?.termination?.unknownChannels, ["recoveryRows"]);
  assert.equal(clearCalls, 0, "被拒 ⇒ 那句清盘承诺一次也没被兑现（旧口径正是在这里清掉看不见的表）");

  // 三件全缺 ⇒ 引擎看得见的方法面在说「这条通道不存在」⇒ 放行。**这是宿主的声明与义务**（契约
  // 「runId 生命周期」段）：如果同一份持久化数据上混用两种 store 形状（有恢复行 ↔ 三件全缺），
  // 引擎看不见那张表、也不会替宿主清它 —— 换新 `runId` 由宿主自己保证。
  const { store, inner, calls } = countedStore(createMemoryTranscriptStore(),
    ["listRecoveryRows", "appendRecoveryRow", "clearRecoveryRows"]);
  await inner.appendRecoveryRow("p1263-nochannel", seededRecoveryRow("p1263-nochannel"));
  const provider = createFakeProvider([finalRound("没有恢复行通道")]);
  const result = await freshRun({ store, provider, runId: "p1263-nochannel" });
  assert.equal(result?.finalText, "没有恢复行通道",
    "三件全缺 ⇒ 放行（反向证：把它也算成占用未知就红在这里）");
  assert.equal(calls.listRecoveryRows, 0, "读口不存在 ⇒ 不去读");
  assert.equal(calls.clearRecoveryRows, 0, "清盘侧也不存在 ⇒ 没有清盘可发生（能力位降级）");
  assert.deepEqual(
    (await inner.listRecoveryRows("p1263-nochannel")).map((/** @type {any} */ row) => row.toolUseId),
    ["call-prev-gen"],
    "宿主义务的那一半现场：那条行既看不见也清不掉，**原样留着** ⇒ 混用 store 形状时是宿主该换 runId",
  );
});

test("#1263-6c 优先级：已经看见非空 ⇒ 用 run_id_not_fresh，不退到「读不准」那一格", async () => {
  const { store } = countedStore(createMemoryTranscriptStore(), ["listRecoveryRows"]);
  await store.appendRound("p1263-both", { round: 1, messages: [], dedupKey: "seed-both" });
  const thrown = await freshError({ store, provider: createFakeProvider([finalRound("x")]), runId: "p1263-both" });
  assert.equal(
    thrown?.termination?.reason, RUN_ID_NOT_FRESH_REASON,
    "「看见哪张表非空」比「有张表读不准」是更强的诊断 ⇒ 非空优先（宿主看得见表名与行数）",
  );
  assert.deepEqual(thrown?.termination?.nonEmptyChannels, ["rounds"]);
});

test("#1263-6d 探针层：readLedgerOccupancy 把「能写不能读」与「通道不存在」分成两格", async () => {
  const canWriteOnly = { load: async () => [], loadEvents: async () => [], appendRecoveryRow: async () => true };
  const unknown = await readLedgerOccupancy({ store: canWriteOnly, runId: "x" });
  assert.deepEqual(unknown.unknownChannels, ["recoveryRows"], "能写不能读 ⇒ 占用未知");
  assert.deepEqual(unknown.skipped, [], "这张表不是「不存在」，不许混进 skipped");
  assert.equal(unknown.counts.recoveryRows, null, "没读过的表记 null");
  assert.deepEqual(unknown.nonEmptyChannels, []);

  const neither = { load: async () => [], loadEvents: async () => [] };
  const absent = await readLedgerOccupancy({ store: neither, runId: "x" });
  assert.deepEqual(absent.skipped, ["recoveryRows"], "读写两端都没有 ⇒ 通道不存在");
  assert.deepEqual(absent.unknownChannels, [], "通道不存在不是「占用未知」");
  assert.equal(Object.hasOwn(absent.counts, "recoveryRows"), false, "不存在的通道不写键，也不冒充 null");
});

// ── 3) 探针自己读不到 ≠ 读到空 ───────────────────────────────────────────────

test("#1263-7 探针读不到（load reject）⇒ 响亮终止：persistence_failed + phase 点名这一步", async () => {
  const inner = createMemoryTranscriptStore();
  await inner.appendRound("p1263-bad", { round: 1, messages: [], dedupKey: "seed-bad" });
  const store = {
    ...inner,
    load: async () => { throw new Error("EIO: simulated read failure"); },
  };
  const provider = createFakeProvider([finalRound("不该被调用")]);
  const thrown = await freshError({ store, provider, runId: "p1263-bad" });
  assert.ok(thrown, "读不到必须抛（把「读不到」当「空」就会放行这本非空账本）");
  assert.equal(thrown?.termination?.reason, "persistence_failed", "读不到说的是「store 没答上」，不是 runId 不新鲜");
  assert.equal(thrown?.termination?.operation, "load", "operation 点名坏掉的那个读口");
  assert.equal(thrown?.termination?.phase, LEDGER_PROBE_PHASE, "phase 另开一格点名「开跑前的账本探测」");
  assert.equal(thrown?.termination?.sideEffect, "not_started", "此时本进程一个副作用也没发生");
  assert.equal(thrown?.errorCode, "unknown", "根因（裸 Error）没有分类码 ⇒ unknown");
  assert.equal(provider.requests.length, 0, "终止发生在发请求之前");
});

// ── 4) 反向证 ────────────────────────────────────────────────────────────────

test("#1263-R1 反向证：orchestrator 里那次探测调用点在、且排在清盘之前", () => {
  // 探测是**无条件**的（不是一个可关的选项），所以反向证靠源码：把那一次调用去掉（或删掉整段），
  // #1263-1 / -2 / -2b / -3 就会变红——实测：去掉后第二次新起真的跑起来，并撞在 events 通道的
  // dedup 冲突上（`persistence_failed`），见 issue #1263 报告。
  const source = readFileSync(new URL("../src/loop/orchestrator.js", import.meta.url), "utf8");
  assert.equal(
    source.split("readLedgerOccupancy({ store, runId })").length - 1, 1,
    "orchestrator 必须恰有一处 readLedgerOccupancy 调用：0 处 = 探测被删（本单的反向证），2 处 = 探测被复制",
  );
  const probeAt = source.indexOf("readLedgerOccupancy({ store, runId })");
  const clearAt = source.indexOf('await persist("clearRecoveryRows", runId)');
  assert.ok(probeAt > 0 && clearAt > 0, "两处调用点都要在");
  assert.ok(probeAt < clearAt, "探测必须排在 clearRecoveryRows 之前（不许先写/先清任何东西）");
  assert.ok(existsSync(new URL("../src/loop/run-start-guard.js", import.meta.url)));
});

// ── 5) 宿主侧（子 run）必须复用同一份占用判据（评审一轮 P3）────────────────────

test("#1263-H1 子 run 只有「有轮记录」才自动续跑（只有 events / 只有恢复行不算）", async () => {
  // 判据**仍复用引擎那支探针**（三张表一起读，宿主侧不写第二份占用判据），但**据此设不设 `resume`**
  // 只看轮记录（评审二轮 P2）：引擎的恢复分支要 `store.load()` 至少交出一条轮记录，否则抛
  // `resume: 无可恢复记录` ⇒ 那两类账本递上 `resume: true` 是「进恢复分支然后失败」，比按新起走
  // 被点名 `run_id_not_fresh` 更糟（#1263-H2 端到端钉住这件事）。
  const onlyRounds = {
    load: async () => [{ round: 1 }], loadEvents: async () => [], listRecoveryRows: async () => [],
  };
  assert.equal(await childLedgerIsContinuation(onlyRounds, "child-3"), true,
    "有轮记录 ⇒ 引擎真能重建现场 ⇒ 递 resume:true（与主 CLI 同一条规则）");

  const onlyEvents = {
    load: async () => [], loadEvents: async () => [{ eventKey: "todo-update:1" }], listRecoveryRows: async () => [],
  };
  assert.equal(await childLedgerIsContinuation(onlyEvents, "child-1"), false,
    "只有 events：账本非空 ⇒ 引擎会拒这次新起，但**续跑不了** ⇒ 宿主不许递 resume（反向证：判据退回「任一表非空」就红在这里）");
  const onlyRecovery = {
    load: async () => [], loadEvents: async () => [], listRecoveryRows: async () => [{ toolUseId: "t" }],
  };
  assert.equal(await childLedgerIsContinuation(onlyRecovery, "child-2"), false,
    "只有上一代恢复行：同上（那些行是给**续跑**用的证据，可续跑本身要求有轮记录）");

  const empty = { load: async () => [], loadEvents: async () => [], listRecoveryRows: async () => [] };
  assert.equal(await childLedgerIsContinuation(empty, "child-4"), false, "空账本 ⇒ 合法新起");

  // 读不准的两格：宿主**不猜**，交回引擎给点名的终局。
  const unreadable = {
    load: async () => { throw new Error("EIO"); }, loadEvents: async () => [], listRecoveryRows: async () => [],
  };
  assert.equal(await childLedgerIsContinuation(unreadable, "child-5"), false,
    "探针读不到 ⇒ 不递 resume（引擎那侧报 persistence_failed + phase=run_start_ledger_probe）");
  const writeOnly = { load: async () => [], loadEvents: async () => [], appendRecoveryRow: async () => true };
  assert.equal(await childLedgerIsContinuation(writeOnly, "child-6"), false,
    "恢复行占用未知 ⇒ 同样交回引擎（它会报 run_id_occupancy_unknown）");
  // 探针读过三张表才算「判据没重写第二份」：只调 `load` 的旧实现会漏掉后两格。
  const counting = { load: async () => [], loadEvents: async () => [], listRecoveryRows: async () => [] };
  let touched = 0;
  for (const name of ["load", "loadEvents", "listRecoveryRows"]) {
    const fn = /** @type {any} */ (counting)[name];
    /** @type {any} */ (counting)[name] = async (/** @type {any} */ id) => { touched += 1; return fn(id); };
  }
  await childLedgerIsContinuation(counting, "child-7");
  assert.equal(touched, 3, "占用判据必须还是引擎那支三表探针（宿主只改「据此设不设 resume」）");
});

test("#1263-H2 只有 events 的账本递上 resume:true 会进恢复分支再失败 ⇒ 宿主的 false 才是对的", async () => {
  // 这条是 #1263-H1 那两格的**引擎侧根因**：`resume-manager.js` 在 `records.length === 0` 时抛
  // 「无可恢复记录」，所以「账本非空」不等于「续跑得起来」。这里不钉它被包成哪个 reason（那是恢复分支
  // 自己的口径），只钉两件事：**不是** `run_id_not_fresh`（说明确实走进了恢复分支）、文案点名「无可恢复记录」。
  const store = createMemoryTranscriptStore();
  await store.appendEvent("only-ev", { eventKey: "todo-update:1", kind: "todo-update", payload: { items: [] } });
  const thrown = await directError(baseOptions({
    store, provider: createFakeProvider([finalRound("不该跑完")]), runId: "only-ev", resume: true,
  }));
  assert.ok(thrown, "只有 events 的账本 + resume:true 必须失败（不许静默当新起接着写）");
  assert.equal(
    thrown?.termination?.reason === RUN_ID_NOT_FRESH_REASON, false,
    `它已经越过 P1(b) 闸门、走进恢复分支了，实际 reason=${String(thrown?.termination?.reason)}`,
  );
  assert.match(`${String(thrown?.termination?.detail ?? "")} ${String(thrown?.message ?? "")}`, /无可恢复记录/,
    "根因文案要看得见（这正是宿主不许对这种账本递 resume 的理由）");
  assert.equal(
    await childLedgerIsContinuation(store, "only-ev"), false,
    "宿主的判据与引擎的能力对得上：这种账本它不递 resume ⇒ 引擎按新起走 ⇒ 点名 run_id_not_fresh",
  );
  const fresh = await directError(baseOptions({
    store, provider: createFakeProvider([finalRound("也不该跑完")]), runId: "only-ev",
  }));
  assert.equal(fresh?.termination?.reason, RUN_ID_NOT_FRESH_REASON,
    "同一本账本按新起走 ⇒ 被闸门点名换新 runId（两条出路都留给宿主）");
});

// ── 6) 公开类型面：运行时真会发出的 reason 必须在联合里（评审二轮 P3）────────────────

test("#1263-T1 两个 run_id_* 都在公开返回类型的 reason 联合里，且枚举面没有第二处漏", async () => {
  // 运行时发得出、类型里却没有 ⇒ 宿主按 `termination.reason` narrow 时接不住这一格（`switch` 会以为
  // 它不可达）。这里钉两处公开面：`runToolLoop` 的 `@returns` JSDoc 联合，与 examples 那份
  // 「引擎自己会给的终局原因」清单（它是 e2e 的断言白名单，漏了就把合法终局当成引擎不会给的）。
  const loopSource = readFileSync(new URL("../src/loop/orchestrator.js", import.meta.url), "utf8");
  const unionLine = loopSource.split("\n").find((line) => line.includes('reason:"end_turn"'));
  assert.ok(unionLine, "前置：`@returns` 里那行 reason 联合必须还在（改了写法就同步改这条断言）");
  for (const reason of [RUN_ID_NOT_FRESH_REASON, LEDGER_OCCUPANCY_UNKNOWN_REASON]) {
    assert.ok(unionLine.includes(`"${reason}"`),
      `公开返回类型的 reason 联合缺 ${reason}：运行时发得出、宿主的类型 narrow 接不住`);
  }
  const e2eList = readFileSync(new URL("../examples/pi-extension/erix-run-e2e.test.mjs", import.meta.url), "utf8");
  const listBlock = e2eList.slice(e2eList.indexOf("const ENGINE_TERMINATIONS"), e2eList.indexOf("];", e2eList.indexOf("const ENGINE_TERMINATIONS")));
  for (const reason of [RUN_ID_NOT_FRESH_REASON, LEDGER_OCCUPANCY_UNKNOWN_REASON]) {
    assert.ok(listBlock.includes(`"${reason}"`), `examples 的引擎终局白名单缺 ${reason}`);
  }
});

// ── issue #1277（方案 C）评审二轮 P1：占用判据只排「可确证的投影伪行」，不排 `pending: true` ──

test("#1277-P1 真实账本行带 pending:true（非投影伪行）⇒ 占用判据仍算非空，不得绕过 P1(b)", async () => {
  // load() 返回一条**真实轮记录**形状的行：带 `pending: true`，但**没有**投影伪行才有的 Symbol 哨兵。
  // 评审二轮 P1：内置 appendRound 不拒额外字段 ⇒ 真实行也可能带 `pending: true`；占用判据若按
  // `pending` 排除就会把它当空账本 ⇒ 非续跑新起绕过 P1(b)。修法只排带 Symbol 哨兵的投影伪行。
  const store = {
    async load() {
      return [{
        round: 1, seq: 0, kind: "message", dedupKey: "r:1:0",
        messages: [{ role: "user", content: [{ type: "text", text: "真实轮正文" }] }],
        pending: true,
      }];
    },
    async loadEvents() { return []; },
    async listRecoveryRows() { return []; },
  };
  const occ = await readLedgerOccupancy({ store, runId: "p1277-realpending" });
  assert.deepEqual(occ.nonEmptyChannels, ["rounds"],
    "真实行带 pending:true 必须算占用（不得因 pending 字段被当空账本而绕过 P1(b)）");
  assert.equal(occ.counts.rounds, 1, "占用行数必须是 1，不是被排成 0");
});

test("#1277-P1b 投影伪行（带 Symbol 哨兵）+ 其待办事件 ⇒ 占用判据判为空（C2 全新启动仍放行）", async () => {
  // 模拟内置 store 的 load()：把未物化待办投影成尾部伪行（projectPendingInputs 挂 Symbol 哨兵）；
  // loadEvents 里有那条 input-pending 事件。两者都不该算占用。
  const ev = encodeInputPendingEvent({ extId: "q1", text: "预写的待办" });
  const loadWithProjection = projectPendingInputs([], [ev], new Set());
  const store = {
    async load() { return loadWithProjection; },
    async loadEvents() { return [ev]; },
    async listRecoveryRows() { return []; },
  };
  const occ = await readLedgerOccupancy({ store, runId: "p1277-proj" });
  assert.deepEqual(occ.nonEmptyChannels, [],
    "投影伪行(Symbol 哨兵)与其待办事件都不算占用 ⇒ 宿主预写待办后全新启动放行到物化点（C2）");
});
