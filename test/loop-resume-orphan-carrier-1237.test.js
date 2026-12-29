// issue #1237：「结果全落盘、轮记录未写」崩溃（store 审计第四轮实验的 crash2 形状）后，
// resume 必须**补写该轮的载体行**，否则 `foldMessageRows` 按「无载体：消息行原样留着」
// （`src/store/message-rows.js:405`）把该轮永久留成物理分片 ⇒ `load()` 从此返回**两条相邻**
// 的 `user[tool_result]`，过不了消息合法性校验（每读必挂，没有任何自愈路径）。
//
// 对照：crash1（结果有洞）有桩可补，补跑收口写 `…:engine:round:<n>:resume` 载体 ⇒ 合法；
// crash2（结果全落、轮记录未写）「没有桩要补」⇒ 锚点支路整个不进 ⇒ 载体永远缺。
//
// 修法（短期，issue 建议项）：resume 圈前、本轮 `:resume` 写入点**之后**重扫原始行，给
// 「有正文行、无载体行」的轮补一条空载体（`…:engine:round:<n>:resume`，`messages: []`）。
//
// 判据：
//   T1 崩溃轮 2 条结果行全落、无轮记录/无载体 ⇒ resume 后 `load()` 里聚合结果**恰一条**
//      `user` 消息（不是两条相邻 `tool_result`），整体过 `validateMessages`。
//   T2 同形状 + 宿主追问在前：`load()` 合法且顺序正确（追问在、终稿在最后）。
//   T3 幂等：连跑两次 resume，载体恰一条、第二次不新增任何行。
//   T4 对照 crash1（结果有洞）：补跑照旧、`:resume` 载体恰一条（空载体不许抢注那个键）、
//      `load()` 合法、悬空调用恰好执行一次。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { appendUserTurn } from "../src/store/append-user-turn.js";
import { buildUnledgeredToolResultRecoveryRow } from "../src/store/recovery-rows.js";
import { validateMessages } from "../src/messages/rounds.js";

const RUN_ID = "resume-orphan-carrier-1237";
const TOOLS = [{ name: "work", replay: "safe", inputSchema: { type: "object" } }];
const TS = "2026-01-01T00:00:00.000Z";

const text = (value) => ({ type: "text", text: value });
const toolUse = (id) => ({ type: "tool_use", id, name: "work", input: { step: id } });
const toolResultBlock = (id) => ({ type: "tool_result", tool_use_id: id, content: `out-${id}` });
const endTurn = (value) => ({ content: [text(value)], stopReason: "end_turn" });
const toolTurn = (ids) => ({ content: ids.map(toolUse), stopReason: "tool_use" });

const blocksOf = (messages) => messages
  .flatMap((message) => (Array.isArray(message?.content) ? message.content : []));

const isResultMessage = (message) => message?.role === "user"
  && Array.isArray(message.content)
  && message.content.some((block) => block?.type === "tool_result");

const messageBrief = (messages) => messages.map((message) => `${String(message.role)}[${
  blocksOf([message]).map((block) => (
    block?.type === "text" ? `t(${String(block.text).slice(0, 10)})`
      : block?.type === "tool_use" ? `use:${String(block.id)}`
        : block?.type === "tool_result" ? `res:${String(block.tool_use_id)}` : String(block?.type)
  )).join(",")}].`).join("");

// ── crash2 账本夹具：崩溃轮 2 条结果行全落、轮记录（载体行）未写 ─────────────────────────────
// 逐字复刻引擎的逐条入账形状：assistant 正文行（含两个 `tool_use`）落 `seq=0`，两条
// `tool_result` 各落一行（第二条以 `partOf` 指认第一条首片，同一条逻辑消息的分片）。
const SEED_ROW = () => ({
  round: 0, roundKey: `${RUN_ID}:round:0`, dedupKey: `${RUN_ID}:engine:round:0:seed`,
  messages: [{ role: "user", content: [text("任务")] }], ts: TS,
});
const CRASH2_ROWS = () => [
  SEED_ROW(),
  {
    round: 1, roundKey: `${RUN_ID}:round:1`, dedupKey: `${RUN_ID}:msg:1:0`,
    kind: "message", seq: 0, ts: TS,
    messages: [{ role: "assistant", content: [toolUse("t1"), toolUse("t2")] }],
  },
  {
    round: 1, roundKey: `${RUN_ID}:round:1`, dedupKey: `${RUN_ID}:msg:1:1`,
    kind: "message", seq: 1, ts: TS,
    messages: [{ role: "user", content: [toolResultBlock("t1")] }],
  },
  {
    round: 1, roundKey: `${RUN_ID}:round:1`, dedupKey: `${RUN_ID}:msg:1:2`,
    kind: "message", seq: 2, partOf: `${RUN_ID}:msg:1:1`, ts: TS,
    messages: [{ role: "user", content: [toolResultBlock("t2")] }],
  },
];

// crash1 账本夹具：同一轮但第二条结果**没落**（有桩要补的那一族，作对照）。
const CRASH1_ROWS = () => CRASH2_ROWS().slice(0, 3);
// 真 crash1 现场（审计脚本的 tap）里 t1 确实跑过：账本里有它的结果行（#1273：结果行就是执行证据），
// 侧道再留一条 `tool-result-unledgered` 兜底行作同批凭据——t2 未被串行执行器碰到（无结果行），always-replay 据此才重跑 t2。
const CRASH1_EVIDENCE = () => [buildUnledgeredToolResultRecoveryRow({
  runId: RUN_ID, round: 1, toolUseId: "t1",
  toolResult: { type: "tool_result", tool_use_id: "t1", content: "done-t1" },
})];

async function seededStore(rows) {
  const store = createMemoryTranscriptStore();
  for (const row of rows) await store.appendRound(RUN_ID, row);
  return store;
}

const flatLoad = async (store) => (await store.load(RUN_ID)).flatMap((record) => record.messages ?? []);

/** 一次 resume：跑完返回 finalText 与执行记录；抛错则把错误原文带回去（红时要能读出为什么）。 */
async function resumeOnce(store, reply = "续接终稿") {
  const provider = createFakeProvider([endTurn(reply)]);
  /** @type {string[]} */
  const executed = [];
  try {
    const result = await runDirect({
      tools: TOOLS, wrapup: false, completion: false, stallDetection: false, maxRounds: 8,
      store, runId: RUN_ID, resume: true,
      config: { run: { replayPolicy: "always-replay" } },
      executeTool: async ({ id }) => {
        executed.push(String(id));
        return `REPLAYED-${String(id)}`;
      },
      provider,
    });
    return { ok: true, finalText: result.finalText, executed, provider, error: "" };
  } catch (error) {
    return {
      ok: false, finalText: undefined, executed, provider,
      error: `${String(error?.code ?? error?.name)}: ${String(error?.message)}`,
    };
  }
}

const carrierRows = async (store) => (await store.loadRawRows(RUN_ID))
  .filter((row) => row?.dedupKey === `${RUN_ID}:engine:round:1:resume`);

// ── T1：crash2（无宿主追问）——判据的本体 ─────────────────────────────────────────────────────
test("T1 · crash2 续跑后 load() 必须折叠出恰一条聚合 tool_result 消息且整体合法", async () => {
  const store = await seededStore(CRASH2_ROWS());

  // 前置：账本确实是「崩溃轮正文全落、无载体」的孤儿形状，且这个形状单独存在就过不了校验
  const rowsBefore = await store.loadRawRows(RUN_ID);
  assert.ok(rowsBefore.some((row) => row?.kind === "message" && row?.round === 1));
  assert.equal(rowsBefore.some((row) => (
    row?.dedupKey === `${RUN_ID}:round:1` || row?.dedupKey === `${RUN_ID}:engine:round:1:resume`
  )), false, "前置：崩溃轮没有轮记录、没有 `:resume` 载体");
  const broken = await flatLoad(store);
  assert.throws(() => validateMessages(broken.map(({ role, content }) => ({ role, content }))),
    /tool_result/u,
    `前置：修前 load() 就是这个坏形状（两条相邻 user[tool_result]），实测 ${messageBrief(broken)}`);

  const resumed = await resumeOnce(store);
  assert.equal(resumed.ok, true, `resume 必须跑完，实测：${resumed.error}`);
  assert.deepEqual(resumed.executed, [],
    "crash2 没有桩要补：一条工具都不该重跑（这一格钉住「repair 不得把已结清轮重新拖进补跑」）");

  const after = await flatLoad(store);
  const resultMessages = after.filter(isResultMessage);
  assert.equal(resultMessages.length, 1,
    `判据：聚合结果必须**恰一条** user 消息，实测 ${resultMessages.length} 条：${messageBrief(after)}`);
  assert.deepEqual(blocksOf(resultMessages).filter((b) => b.type === "tool_result")
    .map((b) => b.tool_use_id), ["t1", "t2"], "两条结果都在同一条消息里，顺序 t1→t2");
  assert.doesNotThrow(() => validateMessages(after.map(({ role, content }) => ({ role, content }))),
    `判据：load() 必须整体过消息合法性校验，实测 ${messageBrief(after)}`);

  const carriers = await carrierRows(store);
  assert.equal(carriers.length, 1, "判据：补写的载体行 `…:engine:round:1:resume` 恰一条");
  assert.deepEqual(carriers[0].messages, [], "补写的载体是空正文（折叠负责把该轮消息行吸进来）");
});

// ── T2：crash2 + 宿主追问在前 —— 顺序正确 ─────────────────────────────────────────────────────
test("T2 · crash2 + 宿主追问：续跑后 load() 合法且后续消息顺序正确", async () => {
  const store = await seededStore(CRASH2_ROWS());
  await appendUserTurn(store, { key: RUN_ID, text: "NEW ask", messageId: "m2" });

  const resumed = await resumeOnce(store);
  assert.equal(resumed.ok, true, `resume 必须跑完，实测：${resumed.error}`);

  const after = await flatLoad(store);
  assert.doesNotThrow(() => validateMessages(after.map(({ role, content }) => ({ role, content }))),
    `判据：load() 合法，实测 ${messageBrief(after)}`);
  const resultMessages = after.filter(isResultMessage);
  assert.equal(resultMessages.length, 1, `聚合结果恰一条，实测 ${messageBrief(after)}`);
  const askIndex = after.findIndex((message) => blocksOf([message])
    .some((block) => block?.type === "text" && block.text === "NEW ask"));
  assert.ok(askIndex >= 0, "宿主追问还在");
  assert.equal(after.filter((message) => blocksOf([message])
    .some((block) => block?.type === "text" && block.text === "NEW ask")).length, 1,
    "宿主追问恰出现一次");
  const resultIndex = after.indexOf(resultMessages[0]);
  const finalIndex = after.findLastIndex((message) => message.role === "assistant"
    && blocksOf([message]).some((block) => block?.type === "text" && block.text === "续接终稿"));
  assert.ok(finalIndex > resultIndex,
    `续接终稿必须在聚合结果之后，实测 ${messageBrief(after)}`);
  assert.equal(finalIndex, after.length - 1, "续接终稿是最后一条");
});

// ── T3：幂等 ──────────────────────────────────────────────────────────────────────────────────
test("T3 · 连续两次 resume：载体恰一条，第二次不再新增任何行", async () => {
  const store = await seededStore(CRASH2_ROWS());
  const first = await resumeOnce(store, "第一次续接");
  assert.equal(first.ok, true, `第一次 resume 必须跑完，实测：${first.error}`);
  const rowsAfterFirst = await store.loadRawRows(RUN_ID);

  const second = await resumeOnce(store, "第二次续接");
  assert.equal(second.ok, true, `第二次 resume 必须跑完，实测：${second.error}`);
  assert.deepEqual(second.executed, [], "第二次也不许重跑工具");

  const rowsAfterSecond = await store.loadRawRows(RUN_ID);
  assert.equal((await carrierRows(store)).length, 1, "载体行幂等：恰一条");
  const firstKeys = new Set(rowsAfterFirst.map((row) => String(row?.dedupKey ?? row?.roundKey ?? "")));
  const newRows = rowsAfterSecond
    .filter((row) => !firstKeys.has(String(row?.dedupKey ?? row?.roundKey ?? "")));
  const stale = newRows.filter((row) => Number.isSafeInteger(row?.round) && row.round <= 1);
  assert.deepEqual(stale.map((row) => String(row?.dedupKey ?? row?.roundKey ?? "")), [],
    `第二次 resume 不许给轮号 ≤1 的轮新增任何行（已补过载体的轮不再补），实测新增：${
      JSON.stringify(newRows.map((row) => String(row?.dedupKey ?? row?.roundKey ?? "")))}`);
  const after = await flatLoad(store);
  assert.doesNotThrow(() => validateMessages(after.map(({ role, content }) => ({ role, content }))),
    `第二次 load() 仍须合法，实测 ${messageBrief(after)}`);
});

// ── T4：对照 crash1 —— 空载体不许抢注 `:resume` 键 ────────────────────────────────────────────
test("T4 · 对照 crash1：补跑照旧，`:resume` 载体仍恰一条（空载体不抢注），load() 合法", async () => {
  const store = await seededStore(CRASH1_ROWS());
  for (const row of CRASH1_EVIDENCE()) await store.appendRecoveryRow(RUN_ID, row);
  const resumed = await resumeOnce(store);
  assert.equal(resumed.ok, true, `crash1 续跑必须跑完，实测：${resumed.error}`);
  assert.deepEqual(resumed.executed, ["t2"],
    `crash1 的悬空调用必须恰好补跑一次，实测：${JSON.stringify(resumed.executed)}`);

  const carriers = await carrierRows(store);
  assert.equal(carriers.length, 1,
    "判据：`…:engine:round:1:resume` 恰一条——补写的空载体不许抢在真 `:resume` 写入之前占掉去重键");
  const after = await flatLoad(store);
  assert.doesNotThrow(() => validateMessages(after.map(({ role, content }) => ({ role, content }))),
    `判据：crash1 续跑后 load() 合法（这一格修前就绿，是回归锚），实测 ${messageBrief(after)}`);
  const resultMessages = after.filter(isResultMessage);
  assert.equal(resultMessages.length, 1, `聚合结果恰一条，实测 ${messageBrief(after)}`);
  assert.deepEqual(blocksOf(resultMessages).filter((b) => b.type === "tool_result")
    .map((b) => b.tool_use_id), ["t1", "t2"]);
});
