// @ts-check
// issue #769 / #838：执行事实与结果兜底的 **append-only 账本恢复行**（载体 + 写点 + 幂等 + 字节）。
//
// 这个文件测的是「载体本身」，不测快照通道（那是 #767/#770 的地盘）：
//   1) **形状**：一条一个事件、`messages: []`（不载正文 ⇒ `restoreResume` 的 `records.flatMap(record.messages)`
//      不会把同一份正文恢复两遍，工单 261021 的「正文翻倍」不再被重新造出来）；
//   2) **写点**：`tool_result` 内容行先于 `tool-executed` 身份恢复行；
//   3) **幂等**：唯一事件键 ⇒ 同一事件重放只有一行（`appendRound` 的同 key 同 payload 跳过）；
//   4) **latest-only vs append-only**：快照那一格会被下一轮盖掉，恢复行不会 ⇒ 读侧的首选来源只能是后者；
//   5) **字节**：并列报出「新增行字节 / 每轮」（现测，不抄 #768 的 371）。
//
// 零 npm 依赖：只用 `node:` 内置 + 相对路径。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
// 卫生规则 B（scripts/test-hygiene-check.mjs）：test/** 里不许裸用 mkdtemp/mkdtempSync，临时目录只走本夹具。
import { makeTmp } from "../helpers/tmp.js";

import { runDirect, directError } from "../helpers/run-direct.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { createFileTranscriptStore, recoveryRowsPath } from "../../src/store/file.js";
// issue #769 R3（B）：新错误码从读侧导出，测试**不**拼字面量（拼错了不会红在真正要钉的地方）。
import { RECOVERY_ROWS_UNREADABLE } from "../../src/loop/resume-manager.js";
// issue #1263（store v2 P1(b)）：同一 runId 上新一代新起的两个终局 reason（不拼字面量，同上）：
// `run_id_not_fresh` = 探针**看见**了行；`run_id_occupancy_unknown` = 恢复行那张表**读不准**。
import { LEDGER_OCCUPANCY_UNKNOWN_REASON, RUN_ID_NOT_FRESH_REASON } from "../../src/loop/run-start-guard.js";
import {
  RECOVERY_EVENT_TOOL_EXECUTED,
  RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED,
  RECOVERY_EVENTS,
  RECOVERY_ROW_KIND,
  buildToolExecutedRecoveryRow,
  buildUnledgeredToolResultRecoveryRow,
  isRecoveryRow,
  readExecutedToolIdRecoveryRows,
  readUnledgeredToolResultRecoveryRows,
  recoveryEventKey,
} from "../../src/store/recovery-rows.js";

const toolUseRound = (/** @type {string} */ id) => ({
  content: [{ type: "tool_use", id, name: "work", input: { step: id } }],
  stopReason: "tool_use",
});
const finalRound = (/** @type {string} */ text) => ({
  content: [{ type: "text", text }],
  stopReason: "end_turn",
});

/** 只挑恢复行（按落盘顺序）。 */
const recoveryRows = (/** @type {any[]} */ records) => records.filter((row) => isRecoveryRow(row));

/** 只挑某一类恢复事件（`"tool-executed"` / `"tool-result-unledgered"`），省掉每处再写一遍 filter。 */
const byEvent = (/** @type {any[]} */ records, /** @type {string} */ event) =>
  recoveryRows(records).filter((row) => row.recoveryEvent === event);

// ── 1) 载体形状 ──────────────────────────────────────────────────────────────

test("#769 载体形状：恢复行一条一个事件、messages 为空（不载正文），两种事件各带自己的判别字段", () => {
  const executed = buildToolExecutedRecoveryRow({ runId: "r1", round: 3, toolUseId: "call-9" });
  const unledgered = buildUnledgeredToolResultRecoveryRow({
    runId: "r1",
    round: 3,
    toolUseId: "call-9",
    toolResult: { type: "tool_result", tool_use_id: "call-9", content: "output" },
  });

  for (const [name, row] of [
    ["tool-executed", executed],
    ["tool-result-unledgered", unledgered],
  ]) {
    assert.equal(row.kind, RECOVERY_ROW_KIND, `${name}：行类型必须是 "${RECOVERY_ROW_KIND}"（宿主看的就是这个 kind）`);
    assert.deepEqual(row.messages, [], `${name}：恢复行不使用 messages 载荷`);
    assert.equal(row.round, 3, `${name}：顶层轮号要在（读侧按轮筛）`);
    assert.equal(row.roundKey, "r1:round:3", `${name}：roundKey 与引擎其它行同形`);
    assert.ok(RECOVERY_EVENTS.includes(row.recoveryEvent), `${name}：recoveryEvent 必须在已知事件清单里`);
    assert.ok(typeof row.ts === "string" && row.ts.length > 0, `${name}：ts 要在（宿主时间线）`);
  }
  assert.equal(executed.recoveryEvent, RECOVERY_EVENT_TOOL_EXECUTED);
  assert.equal(executed.toolUseId, "call-9", "「执行过没有」必须由行**显式携带** toolUseId，不许靠推断");
  assert.equal(unledgered.recoveryEvent, RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED);
  assert.equal(unledgered.notYetLedgered, true);
  assert.equal(unledgered.toolResult.content, "output", "兜底行必须保存完整结果内容");
  assert.deepEqual(readUnledgeredToolResultRecoveryRows([unledgered]), [{
    round: 3,
    toolUseId: "call-9",
    toolResult: unledgered.toolResult,
  }]);
});

test("#769 事件键：同一事件重放必得同一个键，不同事件必换键（幂等与「一条一个事件」的支点）", () => {
  const a = buildToolExecutedRecoveryRow({ runId: "r1", round: 2, toolUseId: "dup-1", ts: "2020-01-01T00:00:00.000Z" });
  const b = buildToolExecutedRecoveryRow({ runId: "r1", round: 2, toolUseId: "dup-1", ts: "2024-01-01T00:00:00.000Z" });
  assert.equal(a.dedupKey, b.dedupKey, "同一个 tool_use 的「执行过了」是同一个事件：ts 不同也必须同键（payload 指纹不含 ts）");
  assert.notEqual(
    a.dedupKey,
    buildToolExecutedRecoveryRow({ runId: "r1", round: 2, toolUseId: "dup-2" }).dedupKey,
    "另一个 tool_use 是另一个事件：必须换键，否则第二行会被去重吃掉",
  );
  // 当年这里还钉半截正文的正文指纹（同段幂等、变长换键）；那条通道连同 helper 一起由
  // issue #1250 删了 ⇒ 事件键只剩「按调用身份」这一种判别方式。
  assert.equal(
    recoveryEventKey("r1", 4, RECOVERY_EVENT_TOOL_EXECUTED, "x"),
    "r1:engine:round:4:recovery:tool-executed:x",
    "事件键必须落在引擎命名空间里（与 `:control:` / `:fold:` 同一风格）",
  );
});

// ── 2) 写点：执行那一刻就入账，比结果行早 ─────────────────────────────────────

test("#838 S1 C1 写点：结果账本行先落，随后出现 tool-executed 恢复行", async () => {
  const store = createMemoryTranscriptStore();
  await runDirect({
    provider: createFakeProvider([toolUseRound("call-1"), finalRound("done")]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store,
    runId: "rec-run",
  });

  // 本格钉的是**载体形状**与**不污染轮记录**；跨通道先后由调用序列测试证明，确保结果正文行排在
  // `tool-executed` 身份恢复行之前。
  // 恢复行走**自己的通道**（第 2 段换道裁决）：读口是 `listRecoveryRows()`，不在轮记录里。
  const executed = (await store.listRecoveryRows("rec-run"))
    .filter((row) => row.recoveryEvent === RECOVERY_EVENT_TOOL_EXECUTED);
  assert.equal(executed.length, 1, "一次执行 = 一条 tool-executed 行（一条一个事件）");
  assert.equal(executed[0].toolUseId, "call-1");
  assert.deepEqual(executed[0].messages, [], "引擎写的恢复行同样不载正文");
  assert.match(executed[0].dedupKey, /^rec-run:engine:round:\d+:recovery:tool-executed:call-1$/u,
    "引擎命名空间的事件键形状要钉住（宿主按 kind 过滤，引擎按它幂等）");

  // **换道的全部意义**：轮记录通道一个字节都不许多出来。读轮记录的每一处（`load()` 的行序与索引、
  // 聚合预算、`onRound`、261021 golden 夹具）实测都被恢复行污染过 ⇒ 这里钉住「不进 load()」。
  const roundRecords = await store.load("rec-run");
  assert.equal(
    roundRecords.filter((row) => isRecoveryRow(row)).length, 0,
    "轮记录通道里不许出现恢复行：它不是一轮，进去就把「最近一条轮记录」换成了没有 judge/正文的空行",
  );
  assert.equal(
    (await store.loadRawRows("rec-run")).filter((row) => isRecoveryRow(row)).length, 0,
    "原始行读口同样不含恢复行（两侧同一口径，宿主不必在两份读口里各滤一次）",
  );
  const lastRound = roundRecords.filter((row) => (row.round ?? 0) > 0).at(-1);
  assert.ok(lastRound !== undefined && Array.isArray(lastRound.messages) && lastRound.messages.length > 0,
    "最后一条轮记录仍须是**真轮记录**并带着本轮正文（恢复行没把它挤掉）");
});

// ── 3) 幂等：同事件重放不产生第二行 ──────────────────────────────────────────

test("#769 幂等（载体层）：同 key 同 payload 的第二次 appendRecoveryRow 被跳过，通道里只留一行", async () => {
  const store = createMemoryTranscriptStore();
  const first = await store.appendRecoveryRow("rec-idem", buildToolExecutedRecoveryRow({
    runId: "rec-idem", round: 2, toolUseId: "dup-1", ts: "2020-01-01T00:00:00.000Z",
  }));
  const second = await store.appendRecoveryRow("rec-idem", buildToolExecutedRecoveryRow({
    runId: "rec-idem", round: 2, toolUseId: "dup-1", ts: "2024-06-01T00:00:00.000Z",
  }));
  assert.equal(first, true, "第一次 append 必须报「真落了一行」");
  assert.equal(second, false, "同一事件重放必须报「跳过」（同事件键 + 同 payload；payload 指纹不含顶层 ts）");
  const rows = recoveryRows(await store.listRecoveryRows("rec-idem"));
  assert.equal(rows.length, 1, "重放之后账本里仍然只有一行");

  // 当年这里还续写两次半截正文，钉「同轮换正文 ⇒ 槽只留一条」；那条通道连同写法语义
  // 一起由 issue #1250 删除 ⇒ 本格只剩事件语义：同键同 payload 幂等跳过，一行不多。
});

test("#838 S1 C1：结果写失败后内容兜底，续跑再执行新工具时两条执行事实各一条", async () => {
  const inner = createMemoryTranscriptStore();
  /** @type {string[]} */
  const executedCalls = [];
  let rejectResultRow = true;
  const store = {
    ...inner,
    async appendRound(/** @type {string} */ runId, /** @type {any} */ record) {
      const hasResult = (record?.messages ?? []).some((/** @type {any} */ message) =>
        (Array.isArray(message?.content) ? message.content : [])
          .some((/** @type {any} */ block) => block?.type === "tool_result"));
      if (hasResult && rejectResultRow) {
        rejectResultRow = false;
        throw new Error("simulated failure: tool_result row rejected");
      }
      return inner.appendRound(runId, record);
    },
  };
  const phaseOne = await runDirect({
    provider: createFakeProvider([toolUseRound("call-1"), finalRound("done")]),
    initialUserMessage: "start",
    executeTool: async ({ input }) => { executedCalls.push(input.step); return `done-${input.step}`; },
    config: { run: { completion: false } },
    store,
    runId: "rec-resume",
  });
  assert.equal(phaseOne.termination?.reason, "end_turn", "写失败有内容兜底时第一段仍应正常收口");
  assert.deepEqual(executedCalls, ["call-1"], "前置：工具真执行了一次，副作用已经发生");
  const afterFailure = await inner.listRecoveryRows("rec-resume");
  const resultFallbacks = afterFailure
    .filter((row) => row.recoveryEvent === RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED);
  assert.equal(resultFallbacks.length, 1, "结果写失败必须保留一条内容兜底行");
  assert.equal(resultFallbacks[0].toolResult.content, "done-call-1");
  assert.deepEqual(afterFailure
    .filter((row) => row.recoveryEvent === RECOVERY_EVENT_TOOL_EXECUTED)
    .map((row) => row.toolUseId), ["call-1"], "内容兜底后仍保留执行身份行");

  // 第二段：**真续跑**，脚本交出**下一个**工具调用（call-2）⇒ 恢复行应当变成两条、键不同。
  const resumed = await runDirect({
    provider: createFakeProvider([toolUseRound("call-2"), finalRound("resumed")]),
    initialUserMessage: "start",
    executeTool: async ({ input }) => { executedCalls.push(input.step); return `done-${input.step}`; },
    config: { run: { completion: false } },
    store: inner,
    runId: "rec-resume",
    resume: true,
  });
  assert.equal(resumed.termination?.reason, "end_turn",
    `续跑必须真跑完并正常收口（不是撞既存冲突当结果），实际终局 ${JSON.stringify(resumed.termination)}`);
  assert.equal(resumed.finalText, "resumed", "续跑跑到了脚本给的那条正文 ⇒ 它是**走完**的，不是中途终止");

  const rows = (await inner.listRecoveryRows("rec-resume"))
    .filter((row) => isRecoveryRow(row) && row.recoveryEvent === RECOVERY_EVENT_TOOL_EXECUTED);
  const ids = rows.map((row) => row.toolUseId);
  const keys = rows.map((row) => row.dedupKey);
  assert.deepEqual(ids, ["call-1", "call-2"],
    "续跑后账本里是**两条**恢复行：第一条（call-1）既没被重放也没被再记一次，第二条是续跑里真执行的 call-2");
  assert.equal(new Set(keys).size, 2,
    "两条必须落在**不同**事件键上（同键会被 appendRecoveryRow 的去重吃掉第二行 ⇒ 「一条一个事件」不成立）");
  assert.deepEqual(executedCalls, ["call-1", "call-2"],
    "executeTool 的轨迹就是幂等的判据：call-1 一次都没被重放（台账来自恢复行），call-2 真执行了（续跑真走完了）");
});

// ── 4) latest-only vs append-only：读侧首选来源只能是账本 ────────────────────

test("#769 快照那一格会被下一轮盖掉，恢复行不会 ⇒ 账本是唯一还活着的来源（读侧优先级的理由）", async () => {
  const store = createMemoryTranscriptStore();
  await runDirect({
    provider: createFakeProvider([toolUseRound("early-1"), toolUseRound("late-2"), finalRound("done")]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store,
    runId: "rec-latest",
  });
  const records = await store.listRecoveryRows("rec-latest");
  const rows = recoveryRows(records);
  const fromLedger = readExecutedToolIdRecoveryRows(records);
  assert.ok(fromLedger.has("early-1") && fromLedger.has("late-2"),
    "账本侧必须把**所有轮**执行过的 tool_use 都还在场（append-only：后面的轮不会盖掉前面的行）");

  // 快照那一格是 latest-only（`runSnapshotStore` 写的是同一份文件的覆盖写，见
  // `docs/host-consumer-contract.md` 的两轴载荷表与 `#767` 那一串停写裁决）；账本这一格是 append-only。
  // 两者能在同一份 `records` 里对照的**可测面**就是：早期那一轮的执行事实到后面几轮之后**仍然在场**，
  // 而且带的是**它自己那一轮**的轮号（不是被后面轮次改写后的值）。
  const early = rows.find((row) => row.toolUseId === "early-1");
  const late = rows.find((row) => row.toolUseId === "late-2");
  assert.ok(early !== undefined && late !== undefined, "两条早期/晚期执行行都必须在场");
  assert.ok(Number.isSafeInteger(early.round) && Number.isSafeInteger(late.round)
    && early.round < late.round,
    `恢复行必须各自带**自己那一轮**的轮号（early:${early.round} / late:${late.round}），`
    + "否则就是被后面轮次盖过——那正是快照那一格的形状");
});

test("#769 兜底不缺席：没有恢复行的老账本 ⇒ 读侧读出台账为空，快照那格仍是合法兜底", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound("legacy-run", {
    round: 1, roundKey: "legacy-run:round:1", kind: "user", messages: [], ts: "2020-01-01T00:00:00.000Z",
  });
  const records = await store.listRecoveryRows("legacy-run");
  assert.deepEqual([...readExecutedToolIdRecoveryRows(records)], [],
    "#769 之前写的账本没有恢复行 ⇒ 台账必须是空集，读侧据此才允许回落快照（不许把「没有行」当成「没执行」）");
  // 当年这里还钉了两行半截正文的台账（轮号集 / 该轮正文）；那条通道连同两个读口一起由
  // issue #1250 删了 ⇒ 恢复行通道现在只有「执行过没有」这一个台账（旧账本里没有行，就是空集）。
});

// ── 5) 字节：并列报出「新增行字节 / 每轮」（现测） ────────────────────────────

test("#769 字节：一次工具执行新增的账本行字节（现测，写进 REPORT 与契约）", async () => {
  const dir = await makeTmp("erix-769-bytes-");
  const store = createFileTranscriptStore({ dir });
  const runId = "byte-run";
  // 恢复行落在**自己的那一份文件**里（`<runId>.recovery.jsonl`）；轮记录那份 `.jsonl` 一个字节都
  // 不许多。当年同目录还有第二份放半截正文的侧车（#827 第 3 刀），issue #1250 连它一起删了
  // ⇒ 这里只量一份文件。（写侧是 fire-and-forget，所以等它落盘，不假设已写完。）
  await store.appendRecoveryRow(runId, buildToolExecutedRecoveryRow({ runId, round: 1, toolUseId: "call-1" }));
  await store.appendRecoveryRow(runId, buildUnledgeredToolResultRecoveryRow({
    runId, round: 1, toolUseId: "call-1",
    toolResult: { type: "tool_result", tool_use_id: "call-1", content: "结果正文样例" },
  }));
  const recoveryFile = runId + ".recovery.jsonl";
  for (let i = 0; i < 50 && !readdirSync(dir).includes(recoveryFile); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const listed = readdirSync(dir);
  assert.ok(listed.includes(recoveryFile), `前置：目录里应当有恢复行文件 ${recoveryFile}，实际 ${JSON.stringify(listed)}`);
  assert.equal(listed.filter((name) => name.endsWith(".partial.jsonl")).length, 0,
    `issue #1250 之后引擎不再写半截正文侧车，实测目录内容 ${JSON.stringify(listed)}`);
  const lines = readFileSync(join(dir, recoveryFile), "utf8").split("\n").filter((line) => line.length > 0);
  assert.equal(lines.length, 2, "两行都真落盘了");
  const bytesOf = (/** @type {string} */ kind) => lines
    .filter((line) => JSON.parse(line).recoveryEvent === kind)
    .reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
  const executedBytes = bytesOf(RECOVERY_EVENT_TOOL_EXECUTED);
  const unledgeredBytes = bytesOf(RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED);
  assert.ok(executedBytes > 0 && unledgeredBytes > 0, "字节必须是现测的正数");
  // 每轮口径：一轮一次工具执行 = 一条身份行（+ 结果没能入账时才多一条兜底行）。
  const perRoundBytes = executedBytes + unledgeredBytes;
  // 载体字节之外再量一次**真跑一轮**的账本增量（引擎写的那一条才是线上形状）。
  const liveStore = createFileTranscriptStore({ dir });
  await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "tool_use", id: "byte-call", name: "work", input: {} }], stopReason: "tool_use" },
      { content: [{ type: "text", text: "fine" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store: liveStore,
    runId: "byte-live",
  });
  const liveFile = "byte-live.recovery.jsonl";
  for (let i = 0; i < 50 && !readdirSync(dir).includes(liveFile); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const liveLines = readdirSync(dir).includes(liveFile)
    ? readFileSync(join(dir, liveFile), "utf8").split("\n").filter((line) => line.length > 0)
    : [];
  assert.equal(liveLines.length, 1, `真跑一轮（一次工具执行）应当写出恰好一条恢复行，实测 ${liveLines.length} 条`);
  const liveBytes = Buffer.byteLength(liveLines[0], "utf8") + 1;
  assert.ok(liveBytes > 0, "真跑的恢复行字节必须是正数");
  // 真跑那一段的**轮记录**文件里一条恢复行都没有（宿主读轮记录时不必先滤 kind）。
  const liveRoundRows = readFileSync(join(dir, "byte-live.jsonl"), "utf8")
    .split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line));
  assert.ok(liveRoundRows.length > 0, "前置：真跑那一段的轮记录要有行");
  assert.equal(liveRoundRows.filter((row) => isRecoveryRow(row)).length, 0,
    "轮记录那份 .jsonl 里不许混进恢复行：它得保持「一行就是一轮」的形状");
  assert.ok(liveRoundRows.some((row) => (row.messages ?? []).length > 0),
    "轮记录仍带着本轮正文（正文没被搬到恢复行通道去）");
  console.log(`#769 新增行字节 / 每轮：tool-executed ${executedBytes} B + tool-result-unledgered ${unledgeredBytes} B`
    + ` = ${perRoundBytes} B（兜底那格**含**下面那段结果正文，不是空载体行）`);
  console.log(`#769 真跑一轮实测：一条 tool-executed 恢复行 = ${liveBytes} B`);
  assert.ok(perRoundBytes < 4096, `每轮新增字节应当是个位数 KB 以内的小数，实测 ${perRoundBytes} B`);
  assert.ok(liveBytes < 4096, `真跑一轮的恢复行也应当是小数，实测 ${liveBytes} B`);

  // issue #769 R3（C4）：**字节口径自证**。上面那个 `unledgeredBytes` 是**整行**字节，而行里就带着
  // `toolResult.content` 那段结果正文 ⇒ 这个数**不是**「不含正文的载体行」。口径错一次就够把「每轮
  // 只多几百字节」吹成与正文长度无关（实际随正文长度增长）。这里把口径钉成断言：同一条行把结果
  // 正文挖空后必然更短，差值就是那段正文（含 JSON 转义）的字节。
  const unledgeredLine = lines.find((line) => JSON.parse(line).recoveryEvent === RECOVERY_EVENT_TOOL_RESULT_UNLEDGERED);
  assert.ok(unledgeredLine !== undefined && unledgeredLine.includes("结果正文样例"),
    "前置：兜底行确实带着那段结果正文（口径自证的前提）");
  const bareLine = JSON.stringify({
    ...JSON.parse(unledgeredLine),
    toolResult: { type: "tool_result", tool_use_id: "call-1", content: "" },
  });
  const bodyOverheadBytes = (Buffer.byteLength(unledgeredLine, "utf8") + 1)
    - (Buffer.byteLength(bareLine, "utf8") + 1);
  assert.ok(bodyOverheadBytes > 0,
    `字节口径断言：兜底行的字节**含正文**（把结果正文挖空就少 ${bodyOverheadBytes} B）⇒ 任何「不含正文」的口径都是错的`);
});

// ── 6) issue #769 R3（B）：恢复行**读失败**是硬终止，**能力缺席**才是合法降级 ────

const R3_CRASH_ID = "rec-r3-crash";
const r3Text = (/** @type {string} */ v) => ({ type: "text", text: v });
const r3ToolUse = (/** @type {string} */ id) => ({ type: "tool_use", id, name: "work", input: { step: id } });

/**
 * 崩溃现场（形状取自 `test/loop-resume-unpersisted-tool-results.test.js` 的既有夹具）：
 * 账本里只有 round 1 的载体行（assistant 带着 `tool_use: t1`，**没有** `tool_result` 行），
 * 恢复行说「t1 执行过了」。
 * @param {any} inner
 */
async function r3CrashScene(inner) {
  const messages = [
    { role: "user", content: [r3Text("任务")] },
    { role: "assistant", content: [r3Text("答复"), r3ToolUse("t1")] },
  ];
  await inner.appendRound(R3_CRASH_ID, {
    round: 1,
    roundKey: `${R3_CRASH_ID}:round:1`,
    dedupKey: `${R3_CRASH_ID}:engine:round:1`,
    messages,
    summary: "missing",
    ts: "2020-01-01T00:00:00.000Z",
  });
  await inner.appendRecoveryRow(R3_CRASH_ID, buildToolExecutedRecoveryRow({
    runId: R3_CRASH_ID, round: 1, toolUseId: "t1",
  }));
  return inner;
}

test("#769 R3（B）listRecoveryRows 拒绝 ⇒ 终局点名 recovery_rows_unreadable（**不许**吞成空集后回落绿）", async () => {
  const inner = await r3CrashScene(createMemoryTranscriptStore());
  const store = {
    ...inner,
    listRecoveryRows: async () => {
      throw Object.assign(new Error("simulated I/O failure while reading recovery rows"), { code: "EIO" });
    },
  };
  /** @type {string[]} */
  const executedCalls = [];
  const provider = createFakeProvider([finalRound("resumed")]);
  const thrown = await directError({
    provider,
    initialUserMessage: "start",
    executeTool: async ({ input }) => { executedCalls.push(input.step); return "out"; },
    config: { run: { completion: false } },
    store,
    runId: R3_CRASH_ID,
    resume: true,
  });
  assert.ok(thrown !== null, "读失败必须让 run 终止：修前它被吞成「没有恢复行」，于是同一个现场是**绿**的");
  assert.equal(thrown.code, RECOVERY_ROWS_UNREADABLE,
    `终局必须点名新错误码，实际 code=${String(thrown.code)} / message=${String(thrown.message).slice(0, 160)}`);
  // 终局字段面（契约面，不是内部诊断）：三件套齐全 ⇒ `fail` 按既有口径把 reason 定成 persistence_failed。
  assert.equal(thrown.termination?.reason, "persistence_failed",
    `终局 reason 要走「错误携带持久化信息」那条既有分支，实际 ${JSON.stringify(thrown.termination)}`);
  assert.equal(thrown.termination?.operation, "listRecoveryRows", "operation 要点名到方法，宿主才知道是哪个读口");
  assert.equal(thrown.termination?.phase, "resume_recovery_rows", "F4：phase 按失败点分格：读失败自成一格，不再与写侧 transcript / 清盘 recovery_rows_clear 混在一起");
  assert.equal(thrown.termination?.sideEffect, "not_started", "发生在续跑期、本 run 尚未执行任何工具 ⇒ 没有已发生的副作用");
  assert.equal(thrown.errorCode, "EIO", "errorCode 是**根因**分类（底层那条错的 code），与 persistence_failed / checkpoint_failed 同规则");
  assert.deepEqual(executedCalls, [],
    "工具一次都没被执行 ⇒ 这不是「吞成空集后照旧重放工具」那条老路（那条路这里会 push t1）");
  assert.equal(provider.requests.length, 0,
    "终止发生在第一次模型请求之前：回落快照的那条路会先发请求（所以本断言把「回落绿」钉死）");
});

test("#769 R5（M1）listRecoveryRows **resolve 出非数组**（undefined）⇒ 终局点名**同一个** recovery_rows_unreadable（不许吞成空集）", async () => {
  const inner = await r3CrashScene(createMemoryTranscriptStore());
  const store = {
    ...inner,
    // 不是抛错，而是「调用成功但返回坏形状」——上一段只封了 reject，非数组仍被 `: []` 吞成空集。
    listRecoveryRows: async () => undefined,
  };
  /** @type {string[]} */
  const executedCalls = [];
  const provider = createFakeProvider([finalRound("resumed")]);
  const thrown = await directError({
    provider,
    initialUserMessage: "start",
    executeTool: async ({ input }) => { executedCalls.push(input.step); return "out"; },
    config: { run: { completion: false } },
    store,
    runId: R3_CRASH_ID,
    resume: true,
  });
  assert.ok(thrown !== null, "非数组返回值必须让 run 终止：修前它被吞成「没有恢复行」，同一个现场是**绿**的");
  assert.equal(thrown.code, RECOVERY_ROWS_UNREADABLE,
    `M1 的裁决是**同一个码**（不新增第二个码），实际 code=${String(thrown.code)} / message=${String(thrown.message).slice(0, 160)}`);
  assert.equal(thrown.termination?.reason, "persistence_failed",
    `终局 reason 与 reject 那格同轨，实际 ${JSON.stringify(thrown.termination)}`);
  assert.equal(thrown.termination?.operation, "listRecoveryRows", "operation 仍点名那个坏形状的读口");
  assert.equal(thrown.termination?.phase, "resume_recovery_rows", "phase 仍走读失败那一格（不是清盘格 recovery_rows_clear）");
  assert.equal(thrown.termination?.sideEffect, "not_started", "同样发生在续跑期、本 run 尚未执行任何工具");
  assert.equal(thrown.errorCode, "unknown",
    `errorCode 是**根因**分类：非数组返回没有底层错误码可透出 ⇒ 按既有口径落 unknown（不编一个码），实际 ${String(thrown.errorCode)}`);
  assert.match(String(thrown.cause?.message ?? ""), /resolved to undefined/,
    `cause 要点名**收到的形状**，排障时才知道 store 坏了什么，实际 cause=${String(thrown.cause?.message)}`);
  assert.deepEqual(executedCalls, [], "工具一次都没被执行 ⇒ 不是「吞成空集后照旧重放工具」那条老路");
  assert.equal(provider.requests.length, 0, "终止在第一次模型请求之前：吞成空集会先回落快照再发请求");
});

// 载体已退役（#838 S2），依赖快照回落的负控制格随之退役。

// ── 7) issue #769 R3（A/C1）：`clearRecoveryRows` 的实现 + fresh start 的代际边界 ───

test("#769 R3（C1）两个 store 的 clearRecoveryRows：删的是恢复行通道，轮记录账本一条不少，幂等且不抛", async () => {
  const dir = await makeTmp("erix-769-r3-clear-");
  const fileStore = createFileTranscriptStore({ dir });
  const memoryStore = createMemoryTranscriptStore();

  for (const [name, store] of [["file", fileStore], ["memory", memoryStore]]) {
    // 前置：一条恢复行 + 两条轮记录（轮记录通道必须活过清盘）
    await store.appendRound("clr-1", {
      round: 1, roundKey: "clr-1:round:1", dedupKey: "clr-1:engine:round:1",
      messages: [{ role: "user", content: [r3Text("任务")] }], summary: "missing",
      ts: "2020-01-01T00:00:00.000Z",
    });
    await store.appendRound("clr-1", {
      round: 2, roundKey: "clr-1:round:2", dedupKey: "clr-1:engine:round:2",
      messages: [{ role: "assistant", content: [r3Text("答复")] }], summary: "missing",
      ts: "2020-01-01T00:00:00.000Z",
    });
    await store.appendRecoveryRow("clr-1", buildToolExecutedRecoveryRow({ runId: "clr-1", round: 1, toolUseId: "t9" }));

    assert.equal(await store.clearRecoveryRows("clr-1"), true, `${name}：真清掉了东西必须报 true`);
    assert.deepEqual(await store.listRecoveryRows("clr-1"), [], `${name}：清盘之后恢复行读口是空集`);
    assert.equal(await store.clearRecoveryRows("clr-1"), false, `${name}：第二次清盘是 no-op（幂等，且不抛）`);
    assert.equal((await store.load("clr-1")).length, 2,
      `${name}：**只清恢复行**：轮记录账本的两条历史行必须原样在场（契约里写明 resume:false 不清账本历史）`);
    assert.deepEqual([...readExecutedToolIdRecoveryRows(await store.listRecoveryRows("clr-1"))], [],
      `${name}：清盘之后「执行过没有」的账本来源是空集 ⇒ 下一次续跑不会再看见上一代的执行事实`);
  }

  // file store 的落盘面：删的是 `<runId>.recovery.jsonl`，**不是** `<runId>.jsonl`
  assert.ok(existsSync(recoveryRowsPath(dir, "clr-1")) === false, "file：恢复行文件必须真的被删掉了");
  assert.equal((await fileStore.load("clr-1")).length, 2, "file：轮记录那份 .jsonl 不受影响");
  // 清盘之后同一 runId 还能继续写（去重键缓存被抖掉，不会拿旧键集把新行误判成重复）
  assert.equal(await fileStore.appendRecoveryRow("clr-1",
    buildToolExecutedRecoveryRow({ runId: "clr-1", round: 3, toolUseId: "t9" })), true,
    "file：清盘后同 key 必须能再落一行（旧键集已随文件一起作废）");
});

test("#769 R3（A）代际边界：同一 runId 上第二次**非续跑**被 #1263 fail-closed 拒掉（清盘不发生、证据留在盘上）", async () => {
  const dir = await makeTmp("erix-769-r3-gen-");
  const inner = createFileTranscriptStore({ dir });
  /** @type {string[]} */
  const clearCalls = [];
  const store = {
    ...inner,
    async clearRecoveryRows(/** @type {string} */ runId) {
      clearCalls.push(runId);
      return inner.clearRecoveryRows(runId);
    },
  };
  const runId = "rec-gen";
  const file = recoveryRowsPath(dir, runId);

  await runDirect({
    provider: createFakeProvider([toolUseRound("call-1"), finalRound("done")]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store,
    runId,
  });
  assert.equal(clearCalls.length, 1, "第一段是 fresh start ⇒ 引擎必须恰好调一次清盘（不多不少，别每轮都清）");
  assert.deepEqual(clearCalls, [runId], "清盘要带本次的 runId（不是别的 run 的文件）");
  assert.ok(existsSync(file), "前置：第一段跑完，恢复行文件在场");
  assert.deepEqual((await inner.listRecoveryRows(runId)).map((row) => row.toolUseId), ["call-1"],
    "前置：第一代留下了一条 tool-executed 行");
  const ledgerBefore = await inner.load(runId);

  // 第二段：**同 runId + 显式 resume:false**（新逻辑 run 复用旧 ID 的最坏现场）。
  // issue #1263（store v2 **P1(b)**）改掉了这一段的结局：修前它会继续跑、然后撞既存的消息行 dedup 冲突
  // （报错说「store 写坏了」，真相是宿主复用了一个已有账本的 runId），现在**开跑前**就被 fail-closed 拒掉。
  // 「清盘发生了」这一格也跟着搬走：探测排在清盘**之前**，被拒的 run 连清盘都不做（第三段钉清盘
  // 剩下的那一格用途；清盘本身的实现在本文件「两个 store 的 clearRecoveryRows」与「#1250（c）」两格钉）。
  const second = await directError({
    provider: createFakeProvider([finalRound("second")]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store,
    runId,
    resume: false,
  });
  assert.ok(second !== null, "第二次同 runId 非续跑必须被拒（不是继续跑进 dedup 冲突）");
  assert.equal(second.termination?.reason, RUN_ID_NOT_FRESH_REASON,
    `终局 reason 点名「这个 runId 不新鲜」（不是 persistence_failed），实际 ${JSON.stringify(second.termination)}`);
  assert.match(String(second.termination?.detail ?? second.message ?? ""), /NEW runId/u,
    "detail 要直接告诉宿主唯一的出路是换一个新生 runId");
  assert.equal(clearCalls.length, 1, "探测排在清盘之前 ⇒ 被拒的 run 一次清盘也不做");
  assert.deepEqual((await inner.listRecoveryRows(runId)).map((row) => row.toolUseId), ["call-1"],
    "上一代的 tool-executed 行必须**原样留在场上**（被拒的 run 不许动盘：宿主要么换新 runId，要么 resume:true 接着用这些证据）");
  assert.ok(existsSync(file), "file：恢复行侧车没被删（清盘没发生）");
  assert.deepEqual(await inner.load(runId), ledgerBefore,
    "轮记录账本**一行也不许多**（既没写新一代，也没动历史）");

  // 第三段（评审**二轮** P1 之后重写）：`clearRecoveryRows` 的剩余用途只剩「**探针能证明为空**的账本上
  // 的防御性清扫」——残留恢复行不再可能在一次新起里被清掉：那张表要么被读口**看见**非空
  // （⇒ `run_id_not_fresh` 拒），要么**读不到而写侧/清盘侧在场**（⇒ `run_id_occupancy_unknown` 拒；
  // 旧判据只认写侧，于是这一种会被放行并「一次没读却把它清了」，正是本段旧版本在做的事）。
  const residualRunId = "rec-gen-residual";
  await inner.appendRecoveryRow(residualRunId,
    buildToolExecutedRecoveryRow({ runId: residualRunId, round: 1, toolUseId: "stale-1" }));
  const unreadableStore = { ...inner };
  delete unreadableStore.listRecoveryRows;
  assert.equal(unreadableStore.listRecoveryRows, undefined, "前置：读口缺席");
  assert.equal(typeof unreadableStore.clearRecoveryRows, "function", "前置：清盘侧在场 ⇒ 这张表是活的");
  const refused = await directError({
    provider: createFakeProvider([finalRound("不该被放行")]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store: unreadableStore,
    runId: residualRunId,
  });
  assert.ok(refused, "读口缺席而清盘侧在场 ⇒ 占用未知 ⇒ 必须拒（旧口径：放行并清掉看不见的表）");
  assert.equal(refused?.termination?.reason, LEDGER_OCCUPANCY_UNKNOWN_REASON,
    `点名「读不准」的那一格，实际 ${JSON.stringify(refused?.termination)}`);
  assert.deepEqual((await inner.listRecoveryRows(residualRunId)).map((row) => row.toolUseId), ["stale-1"],
    "上一代那条行**没被清掉**（引擎没读过它，就不许清它）");

  // 三件方法全缺（读写清都没有）⇒ 那是宿主在**声明**这条通道在本 store 不存在 ⇒ 放行；而那条残留行
  // 既看不见也清不掉，**原样留着** ⇒ 契约把「混用两种 store 形状时换新 runId」写成宿主的义务。
  const absentStore = { ...inner };
  delete absentStore.listRecoveryRows;
  delete absentStore.appendRecoveryRow;
  delete absentStore.clearRecoveryRows;
  const third = await runDirect({
    provider: createFakeProvider([finalRound("third")]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store: absentStore,
    runId: residualRunId,
  });
  assert.equal(third.termination?.reason, "end_turn",
    `三件全缺 ⇒ 不参与判定 ⇒ 照常跑完，实际 ${JSON.stringify(third.termination)}`);
  assert.deepEqual((await inner.listRecoveryRows(residualRunId)).map((row) => row.toolUseId), ["stale-1"],
    "放行也没清它 ⇒ 这条残留行是宿主要自己处理的（换 runId 是宿主的义务）");
});
test("#769 R3（A/C1）store 没实现 clearRecoveryRows ⇒ 走能力位：一条诊断点名方法，run 照常跑完", async () => {
  const inner = createMemoryTranscriptStore();
  const store = { ...inner };
  delete store.clearRecoveryRows;
  assert.equal(typeof store.clearRecoveryRows, "undefined", "前置：方法必须真的缺席");
  /** @type {any[]} */
  const events = [];
  const result = await runDirect({
    provider: createFakeProvider([toolUseRound("call-9"), finalRound("done")]),
    initialUserMessage: "start",
    executeTool: async () => "ok",
    config: { run: { completion: false } },
    store,
    runId: "rec-no-clear",
    onEvent: (/** @type {any} */ event) => events.push(event),
  });
  assert.equal(result.termination?.reason, "end_turn",
    `能力缺席不能让 fresh start 变成失败，实际 ${JSON.stringify(result.termination)}`);
  const degraded = events.filter((event) => event?.type === "persistence_capability_degraded"
    && event?.method === "clearRecoveryRows");
  assert.equal(degraded.length, 1,
    `必须发**恰好一条**点名 clearRecoveryRows 的降级诊断，实际 ${JSON.stringify(events.filter((e) => e?.type === "persistence_capability_degraded").map((e) => e.method))}`);
  assert.deepEqual((await inner.listRecoveryRows("rec-no-clear")).map((row) => row.toolUseId), ["call-9"],
    "降级路径本身照常写恢复行（跳过的是清盘，不是写）");
});

test("#769 R5（M2）fresh start 清盘**抛错** ⇒ 终局硬终止：termination 在场且点名 persistence_failed + phase:recovery_rows_clear", async () => {
  const inner = createMemoryTranscriptStore();
  // 评审**二轮** P1 之后，「先给本次 runId 写一条恢复行、再把读口删掉」不再能让新起放行（清盘侧在场
  // ⇒ 占用未知 ⇒ 直接拒，走不到清盘）。这一格要钉的是「**清盘失败 = 硬终止**」，与脏证据那一半无关，
  // 所以把预置行放在**邻居 runId** 上：本次新起三张表都是空的（探针合法放行 ⇒ 真走到清盘），
  // 那条邻居行用来验证「清盘失败没有连带影响别的 run 的恢复行」。
  await inner.appendRecoveryRow("rec-clear-fail-neighbor",
    buildToolExecutedRecoveryRow({ runId: "rec-clear-fail-neighbor", round: 1, toolUseId: "old-1" }));
  let clearAttempts = 0;
  const store = {
    ...inner,
    // 方法**在**（不是能力缺席那一格）但一调就错：宿主承诺了清盘，这次是假话。
    clearRecoveryRows: async () => {
      clearAttempts += 1;
      throw Object.assign(new Error("simulated I/O failure while clearing recovery rows"), { code: "EIO" });
    },
  };
  // issue #1263（store v2 **P1(b)**）：新起现在**先探账本**。`listRecoveryRows` 在场 ⇒ 那条预置的
  // tool-executed 行会让本次新起先被 `run_id_not_fresh` 拒掉、清盘根本走不到（那一格由
  // `test/loop-run-start-fail-closed-1263.test.js` #1263-2b 钉）。本格要钉的是「清盘失败 = 硬终止」，
  // 方法面**保持完整**（三张表都读得到）：本次 runId 是干净的 ⇒ 探针放行 ⇒ 真走到清盘，而清盘这次说谎。
  // （评审一轮时这里靠「删掉读写两端」把探针绕开，二轮 P1 之后那既是假现场也会被判成通道不存在。）
  /** @type {any[]} */
  const diagEvents = [];
  /** @type {string[]} */
  const executedCalls = [];
  const provider = createFakeProvider([toolUseRound("call-1"), finalRound("done")]);
  const thrown = await directError({
    provider,
    initialUserMessage: "start",
    executeTool: async () => { executedCalls.push("call-1"); return "ok"; },
    config: { run: { completion: false } },
    store,
    runId: "rec-clear-fail",
    // #178 的持久化诊断走 `diagnostics.error` / `onPersistenceError`，**不**走 `onEvent`。
    diagnostics: { error: (/** @type {any} */ event) => diagEvents.push(event) },
  });
  assert.ok(thrown !== null, "清盘失败必须让 run 终止（修前：错误确实报了，但终局那一格是缺的）");
  assert.equal(thrown.code, "persistence_failed",
    `错误对象自己的码，实际 code=${String(thrown.code)}`);
  assert.equal(thrown.termination?.reason, "persistence_failed",
    `M2 的裁决点：**termination 必须在场**（修前这一行在造 termination 的 try/fail() 之外，实际 ${JSON.stringify(thrown.termination)}）`);
  assert.equal(thrown.termination?.operation, "clearRecoveryRows", "operation 点名坏掉的那个方法");
  assert.equal(thrown.termination?.phase, "recovery_rows_clear", "phase 走清盘那一格（不与写侧 transcript / 读侧 resume_recovery_rows 混）");
  assert.equal(thrown.termination?.sideEffect, "not_started", "fresh start 的第一次模型请求之前 ⇒ 本 run 不欠外部副作用");
  assert.equal(thrown.errorCode, "EIO", "errorCode 是根因分类（底层那条错的 code）");
  assert.equal(clearAttempts, 1, "清盘被真试过（本 run 默认 retry.attempts 缺席 ⇒ retryAttempts=0 ⇒ 恰好一次）");
  assert.equal(provider.requests.length, 0, "终止在第一次模型请求之前 ⇒ run **没有**继续跑");
  assert.deepEqual(executedCalls, [], "工具一次都没执行");
  assert.deepEqual((await inner.listRecoveryRows("rec-clear-fail")).map((row) => row.toolUseId), [],
    "本次 runId 的恢复行一张也没写进来（终止发生在第一次模型请求之前）");
  assert.deepEqual((await inner.listRecoveryRows("rec-clear-fail-neighbor")).map((row) => row.toolUseId), ["old-1"],
    "邻居 runId 的恢复行不受这次失败的清盘牵连");
  const clearErrors = diagEvents.filter((event) => event?.type === "persistence_error"
    && event?.operation === "clearRecoveryRows");
  assert.equal(clearErrors.length, 1,
    `诊断面仍要恰好一条点名清盘的 #178 事件，实际 ${JSON.stringify(diagEvents.map((e) => e?.operation))}`);
  assert.equal(clearErrors[0]?.phase, "recovery_rows_clear", "诊断事件与终局同 phase，宿主两通道对得上");
  assert.equal(clearErrors[0]?.sideEffect, "not_started", "事件侧 sideEffect 与终局同格");
  assert.equal(clearErrors[0]?.fatal, true, "清盘失败是 fatal 诊断（与其余账本侧写失败同口径）");
});

// ── 8) S1：结果正文必须先于任何「已执行」身份恢复写入 ────────────────────────────

test("#838 S1 C1：每条 tool_result 账本行先于该工具的其它持久写", async () => {
  const inner = createMemoryTranscriptStore();
  /** @type {Array<{channel:string, note:string}>} */
  const operations = [];
  const store = {
    ...inner,
    async appendRecoveryRow(/** @type {string} */ runId, /** @type {any} */ record) {
      operations.push({ channel: "recovery", note: `${record?.recoveryEvent}:${record?.toolUseId ?? "-"}` });
      return inner.appendRecoveryRow(runId, record);
    },
    async appendRound(/** @type {string} */ runId, /** @type {any} */ record) {
      const blocks = (record?.messages ?? []).flatMap((/** @type {any} */ m) =>
        Array.isArray(m?.content) ? m.content : []);
      const ids = blocks.filter((/** @type {any} */ b) => b?.type === "tool_result")
        .map((/** @type {any} */ b) => b.tool_use_id);
      operations.push({
        channel: "round",
        note: ids.length > 0 ? `tool_result:${ids.join("+")}` : "no-tool-result",
      });
      return inner.appendRound(runId, record);
    },
  };
  await runDirect({
    provider: createFakeProvider([{
      content: [
        { type: "tool_use", id: "order-1", name: "work", input: { step: "order-1" } },
        { type: "tool_use", id: "order-2", name: "work", input: { step: "order-2" } },
      ],
      stopReason: "tool_use",
    }, finalRound("done")]),
    initialUserMessage: "start",
    executeTool: async ({ id }) => {
      operations.push({ channel: "settled", note: id });
      return `ok-${String(id)}`;
    },
    config: { run: { completion: false } },
    store,
    runId: "rec-order",
  });
  for (const id of ["order-1", "order-2"]) {
    const settledAt = operations.findIndex((call) => call.channel === "settled" && call.note === id);
    const resultAt = operations.findIndex((call) => call.channel === "round" && call.note === `tool_result:${id}`);
    const recoveryAt = operations.findIndex((call) => call.channel === "recovery"
      && call.note === `tool-executed:${id}`);
    assert.ok(resultAt >= 0, `必须真的写过 ${id} 的账本结果行，调用序列 ${JSON.stringify(operations)}`);
    assert.ok(recoveryAt >= 0, `必须真的写过 ${id} 的 tool-executed 行，调用序列 ${JSON.stringify(operations)}`);
    assert.equal(operations[settledAt + 1]?.channel, "round",
      `${id} settle 后第一个持久写必须是结果行，调用序列 ${JSON.stringify(operations)}`);
    assert.ok(resultAt < recoveryAt,
      `${id} 结果账本行必须早于 tool-executed 恢复行，调用序列 ${JSON.stringify(operations)}`);
  }
});

// ── 9) issue #769 R5（M5）：**解析得动但形状坏**的 `tool-executed` 行不许静默丢 ──────────
//
// 修前的判据只有一句「`toolUseId` 是非空字符串」⇒ `round: NaN` / 缺 `dedupKey` 的行照样把 ID 并进
// 「执行过了」集合（复审实测：坏行仍产出 `["t1"]`）。那种行是宿主手写的、半截修复的或被截断的行，
// 它的身份在场不等于它能作证 ⇒ 判据按 R5 裁决改成**同码硬终止**（不静默丢、也不新造第二个码）。

/** 形状坏但**能解析**的 `tool-executed` 行（三种坏法各一格：轮号坏 / 缺事件键 / 缺 `toolUseId`）。 */
const malformedToolExecutedRows = () => [
  { label: "round 非安全整数（JSON 里的 null）", row: {
    kind: "recovery", recoveryEvent: "tool-executed", toolUseId: "t1", round: null,
    roundKey: "rec-m5:round:1", dedupKey: "rec-m5:engine:round:1:recovery:tool-executed:t1", messages: [],
  } },
  { label: "round 是 NaN（内存 store 里直接写的）", row: {
    kind: "recovery", recoveryEvent: "tool-executed", toolUseId: "t1", round: Number.NaN,
    roundKey: "rec-m5:round:1", dedupKey: "rec-m5:engine:round:1:recovery:tool-executed:t1", messages: [],
  } },
  { label: "缺 dedupKey", row: {
    kind: "recovery", recoveryEvent: "tool-executed", toolUseId: "t1", round: 1,
    roundKey: "rec-m5:round:1", messages: [],
  } },
];

test("#769 R5（M5）读侧形状判据：坏 `tool-executed` 行抛错并点名**哪个字段不合**（三种坏法各自点名，不静默丢）", () => {
  for (const { label, row } of malformedToolExecutedRows()) {
    const expectedField = label.includes("round") ? "round" : "dedupKey";
    assert.throws(
      () => readExecutedToolIdRecoveryRows([row]),
      (/** @type {TypeError} */ error) => {
        assert.ok(error instanceof TypeError, `${label}：抛的必须是 TypeError（本模块不造宿主可见错误码）`);
        assert.match(error.message, new RegExp(`malformed on field "${expectedField}"`),
          `${label}：消息必须点名不合的那个字段，实际 ${error.message}`);
        return true;
      },
      `${label}：必须抛，不许静默跳过（丢掉就是又一次「唯一证据被当没有」）`,
    );
  }
  // 反向：形状完整的行照旧被收进集合；**不认识的事件名**仍只是跳过（那是前向兼容，不是坏形状）。
  const good = buildToolExecutedRecoveryRow({ runId: "rec-m5", round: 1, toolUseId: "t9" });
  assert.deepEqual([...readExecutedToolIdRecoveryRows([good])], ["t9"], "形状完整的行照常作证");
  assert.deepEqual([...readExecutedToolIdRecoveryRows([
    { ...good, recoveryEvent: "future-event", toolUseId: "nope" },
  ])], [], "未知 recoveryEvent 仍被忽略（M6 那条前向兼容承诺的运行面）");
});

test("#769 R5（M5）续跑现场：坏 `tool-executed` 行 ⇒ 终局点名同一个 recovery_rows_unreadable（不重放工具）", async () => {
  const inner = await r3CrashScene(createMemoryTranscriptStore());
  // 现场：t1 的那条执行证据**在**，但它是坏的（缺 dedupKey）——写侧不可能产出这种行，宿主手写可以。
  const brokenRow = {
    kind: "recovery", recoveryEvent: "tool-executed", toolUseId: "t1", round: 1,
    roundKey: `${R3_CRASH_ID}:round:1`, messages: [],
  };
  const store = {
    ...inner,
    listRecoveryRows: async () => [brokenRow],
  };
  /** @type {string[]} */
  const executedCalls = [];
  const provider = createFakeProvider([finalRound("resumed")]);
  const thrown = await directError({
    provider,
    initialUserMessage: "start",
    executeTool: async ({ input }) => { executedCalls.push(input.step); return "out"; },
    config: { run: { completion: false } },
    store,
    runId: R3_CRASH_ID,
    resume: true,
  });
  assert.ok(thrown !== null, "坏行必须让 run 终止：修前它被当成「t1 执行过了」，同一个现场是**绿**的");
  assert.equal(thrown.code, RECOVERY_ROWS_UNREADABLE,
    `同码硬终止（M5 的裁决：不新增第二个码），实际 code=${String(thrown.code)}`);
  assert.equal(thrown.termination?.reason, "persistence_failed",
    `终局 reason 与读失败那格同轨，实际 ${JSON.stringify(thrown.termination)}`);
  assert.equal(thrown.termination?.phase, "resume_recovery_rows", "phase 仍走读失败那一格");
  assert.match(String(thrown.cause?.message ?? ""), /malformed on field "dedupKey"/,
    `错误要说清是**形状不合**、哪个字段不合，实际 cause=${String(thrown.cause?.message)}`);
  assert.deepEqual(executedCalls, [], "工具没被执行：这不是「把坏行当没证据然后重放」那条老路");
  assert.equal(provider.requests.length, 0, "终止在第一次模型请求之前");
});

// ── 10) issue #1250：恢复行只剩**一份文件、一种语义** ──────────────────────────
//
// issue #827 的三刀（同轮槽替换、跨轮自剪枝、两份文件分流）随半截正文那条通道一起退场。
// 退场之后仍然成立、且必须继续被钉住的事实：
//   (a) 引擎只写 `<runId>.recovery.jsonl`，**不再**在目录里留下半截正文侧车；
//   (b) `listRecoveryRows` 交出那份文件的落盘顺序（宿主会看这个顺序）；
//   (c) `clearRecoveryRows` 删那一份文件、幂等不抛，并抖掉去重缓存（不抖就会把重放静默判成
//       「已写过」）；
//   (d) 幂等口径不放宽（#326）：同键同 payload ⇒ 幂等 `false`，同键异 payload ⇒ 响亮冲突。

/** 读一份 JSONL 的盘上行；文件不在场时 `readFileSync` 抛 ENOENT，调用方自己保证它在场。 */
function readRowFile(/** @type {string} */ path) {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

test("#1250（a）恢复行只写一份文件：目录里不再长出半截正文侧车", async () => {
  const dir = await makeTmp("erix-1250-one-file-");
  const store = createFileTranscriptStore({ dir });
  const runId = "one-file";
  for (const toolUseId of ["t-1", "t-2", "t-3"]) {
    assert.equal(await store.appendRecoveryRow(runId,
      buildToolExecutedRecoveryRow({ runId, round: 1, toolUseId })), true, `${toolUseId} 必须真落`);
  }
  const listed = readdirSync(dir);
  assert.deepEqual(listed, [`${runId}.recovery.jsonl`],
    `恢复行只该留下那一份文件，实测 ${JSON.stringify(listed)}`);
  assert.equal(readRowFile(recoveryRowsPath(dir, runId)).length, 3, "三条事件行都在那一份文件里");
});

test("#1250（b）listRecoveryRows 就是那份文件的落盘顺序", async () => {
  const dir = await makeTmp("erix-1250-order-");
  const store = createFileTranscriptStore({ dir });
  const runId = "order";
  await store.appendRecoveryRow(runId, buildToolExecutedRecoveryRow({ runId, round: 1, toolUseId: "t-1" }));
  await store.appendRecoveryRow(runId, buildUnledgeredToolResultRecoveryRow({
    runId, round: 1, toolUseId: "t-1",
    toolResult: { type: "tool_result", tool_use_id: "t-1", content: "out" },
  }));
  await store.appendRecoveryRow(runId, buildToolExecutedRecoveryRow({ runId, round: 2, toolUseId: "t-2" }));
  const onDisk = readRowFile(recoveryRowsPath(dir, runId)).map((row) => row.recoveryEvent);
  assert.deepEqual((await store.listRecoveryRows(runId)).map((row) => row.recoveryEvent), onDisk,
    "读口顺序 = 落盘顺序（没有第二份文件需要合并，也就没有顺序可分叉）");
});

test("#1250（c）clearRecoveryRows 删那一份文件；幂等、不抛，并抖掉去重缓存", async () => {
  const dir = await makeTmp("erix-1250-clear-");
  const store = createFileTranscriptStore({ dir });
  const runId = "clear-one";
  const row = buildToolExecutedRecoveryRow({ runId, round: 1, toolUseId: "t-1" });
  assert.equal(await store.appendRecoveryRow(runId, row), true, "前置：事件行要落");
  assert.equal(await store.appendRecoveryRow(runId, { ...row }), false, "前置：同键同 payload ⇒ 幂等 false");
  assert.equal(await store.clearRecoveryRows(runId), true, "文件在场 ⇒ 必须 true");
  assert.equal(existsSync(recoveryRowsPath(dir, runId)), false, "文件必须真的被删掉了");
  assert.equal(await store.clearRecoveryRows(runId), false, "再清一次 ⇒ false，不抛");
  assert.equal(await store.clearRecoveryRows("never-written"), false, "从无恢复行的 runId ⇒ false，不抛");
  assert.equal(await store.appendRecoveryRow(runId, { ...row }), true,
    "clear 之后同 payload 必须能真落：漏抖去重缓存就会静默返 false");
});

test("#1250（d）幂等口径没被放宽：同键同 payload 幂等、同键异 payload 响亮冲突（file / memory 同语义）", async () => {
  for (const [label, store] of [["file", createFileTranscriptStore({ dir: await makeTmp("erix-1250-dedup-") })],
    ["memory", createMemoryTranscriptStore()]]) {
    const runId = `dedup-${label}`;
    const row = buildToolExecutedRecoveryRow({ runId, round: 1, toolUseId: "t-1" });
    assert.equal(await store.appendRecoveryRow(runId, row), true, `${label}：第一条要真落`);
    assert.equal(await store.appendRecoveryRow(runId, { ...row }), false,
      `${label}：同键同 payload ⇒ 幂等 false（不许落第二行）`);
    await assert.rejects(store.appendRecoveryRow(runId, { ...row, toolUseId: "t-9" }),
      { name: "TranscriptDedupConflictError" },
      `${label}：同键异 payload 必须抱，不许静默覆盖`);
    // 另一件事实（不同 `toolUseId` ⇒ 不同事件键）照旧真落一行。
    assert.equal(await store.appendRecoveryRow(runId,
      buildToolExecutedRecoveryRow({ runId, round: 2, toolUseId: "t-2" })), true,
      `${label}：另一个 tool_use 是另一个事件 ⇒ 必须真落`);
    assert.equal((await store.listRecoveryRows(runId)).length, 2, `${label}：两条不同事件各一行`);
  }
});
