// issue #1277（阶段 3-b，方案 C）端到端集成：宿主收件 → 引擎物化。E-A 场景矩阵的可红代表。
// 判据：未物化时账本无正文；续跑后正文落成 origin:host 的 message 行、问答序对、提问恰一次、无主键碰撞。
import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { appendUserTurn } from "../src/store/append-user-turn.js";
import { INPUT_PENDING_EVENT_KIND } from "../src/store/input-pending.js";

const end = (text) => ({ content: [{ type: "text", text }] });

/** 从 messages 通道行里收集 (round, seq, origin, extId, text)。 */
async function messageRows(store, runId) {
  const rows = await store.loadMessages(runId);
  return rows.map((r) => ({
    round: r.round, seq: r.seq, origin: r.origin, extId: r.extId,
    text: (r.message?.content || []).map((b) => b?.text).filter(Boolean).join(""),
  }));
}

test("方案C 端到端：宿主 mode:pending 收件→续跑物化 origin:host、问答序对、恰一次", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "e2e-1277";
  // 第一次 run：seed 任务 → 收口（无工具）。
  await runDirect({
    provider: createFakeProvider([end("第一轮答")]),
    store, runId, seed: "任务一",
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  const beforeRows = await messageRows(store, runId);
  const beforeCount = beforeRows.filter((r) => r.text.includes("追问")).length;
  assert.equal(beforeCount, 0, "第一次 run 里没有追问");

  // 宿主只收件：写 input-pending 事件，账本 messages 通道**不应**出现正文。
  const res = await appendUserTurn(store, { key: runId, text: "追问：还剩什么", messageId: "q2", mode: "pending" });
  assert.equal(res.round, null);
  assert.equal((await store.loadMessages(runId)).filter((r) => JSON.stringify(r).includes("追问")).length, 0,
    "收件阶段 messages 通道无正文");
  assert.ok((await store.loadEvents(runId)).some((e) => e.kind === INPUT_PENDING_EVENT_KIND), "events 有 input-pending");

  // 续跑：引擎应把待办物化成本轮输入，并让模型据此作答。
  const provider = createFakeProvider([end("恢复后答追问")]);
  const outcome = await runDirect({
    provider, store, runId, resume: true,
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  assert.equal(outcome.termination.reason, "end_turn", `续跑应正常收口，实际 ${JSON.stringify(outcome.termination)}`);

  // ① 模型本轮请求里，最后一条用户轮是物化出来的追问（问答序对的前半：提问先于本轮作答）。
  const sent = provider.requests[0].messages;
  const lastUser = [...sent].reverse().find((m) => m.role === "user");
  assert.ok((lastUser?.content || []).some((b) => String(b.text || "").includes("追问：还剩什么")),
    "续跑首轮请求应含物化的追问");

  // ② 账本里追问落成 origin:host 的 message 行，且恰一次。
  const rows = await messageRows(store, runId);
  const ask = rows.filter((r) => r.text.includes("追问：还剩什么"));
  assert.equal(ask.length, 1, "提问恰一次（物化一行）");
  assert.equal(ask[0].origin, "host", "物化行 origin 声明为 host");
  assert.equal(ask[0].extId, "q2", "物化行 extId 绑宿主 messageId");
  // ③ 问答序对：作答行在该提问行之后（round,seq 升序）。
  const answer = rows.find((r) => r.text.includes("恢复后答追问"));
  assert.ok(answer, "有作答行");
  const key = (r) => [r.round, r.seq];
  assert.ok(answer.round > ask[0].round || (answer.round === ask[0].round && answer.seq > ask[0].seq),
    `作答须排在提问之后：ask=${key(ask[0])} answer=${key(answer)}`);
});

test("方案C C1 幂等：二次续跑不重发已物化的提问（恰一次）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "e2e-1277-dup";
  await runDirect({
    provider: createFakeProvider([end("一轮答")]),
    store, runId, seed: "任务",
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  await appendUserTurn(store, { key: runId, text: "唯一追问", messageId: "qx", mode: "pending" });
  // 第一次续跑：物化。
  await runDirect({
    provider: createFakeProvider([end("答一")]), store, runId, resume: true,
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  // 第二次续跑：extId=qx 已在 messages ⇒ 不再物化（恰一次）。
  await runDirect({
    provider: createFakeProvider([end("答二")]), store, runId, resume: true,
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  const rows = await messageRows(store, runId);
  assert.equal(rows.filter((r) => r.text.includes("唯一追问")).length, 1, "二次续跑不重发提问");
  // events 里的 input-pending 只追加一行（不攒队）。
  assert.equal((await store.loadEvents(runId)).filter((e) => e.kind === INPUT_PENDING_EVENT_KIND && e.payload?.extId === "qx").length, 1);
});
