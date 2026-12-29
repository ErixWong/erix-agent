// issue #1277（阶段 3-b，方案 C）端到端集成：宿主收件 → 引擎物化。E-A 场景矩阵的可红代表。
// 判据：未物化时账本无正文；续跑后正文落成 origin:host 的 message 行、问答序对、提问恰一次、无主键碰撞。
import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { appendUserTurn } from "../src/store/append-user-turn.js";
import { INPUT_PENDING_EVENT_KIND } from "../src/store/input-pending.js";
// issue #1277 评审二轮 P2：物化缺方法支的终局 code/phase 用常量，不拼字面量。
import { RUN_STATE_EVENTS_UNREADABLE, INPUT_PENDING_MATERIALIZE_PHASE } from "../src/loop/resume-manager.js";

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

test("方案C C4：空账本 + 仅待办→续跑不抛「无可恢复」、物化成 round 1", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "e2e-1277-c4";
  // 从未跑过：账本里只有一条宿主收件事件（messages 通道空）。
  await appendUserTurn(store, { key: runId, text: "首问就靠收件", messageId: "c4q", mode: "pending" });
  assert.equal((await store.loadMessages(runId)).length, 0, "前置：messages 通道为空");

  const provider = createFakeProvider([end("答首问")]);
  // 旧行为：空账本 resume 会抛「resume: 无可恢复记录」；方案 C 应放行并物化。
  const outcome = await runDirect({
    provider, store, runId, resume: true,
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  assert.equal(outcome.termination.reason, "end_turn", `C4 续跑应收口，实际 ${JSON.stringify(outcome.termination)}`);
  const rows = await messageRows(store, runId);
  const ask = rows.filter((r) => r.text.includes("首问就靠收件"));
  assert.equal(ask.length, 1, "待办物化为恰好一行");
  assert.equal(ask[0].round, 1, "空账本物化落在 round 1");
  assert.equal(ask[0].origin, "host");
  // 问答序对：作答在提问之后。
  const answer = rows.find((r) => r.text.includes("答首问"));
  assert.ok(answer && (answer.round > ask[0].round || (answer.round === ask[0].round && answer.seq > ask[0].seq)));
});

test("方案C 需求3：未物化待办由 load() 投影在尾部；loadMessages(引擎读侧) 不混入；物化后不再投影", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "e2e-1277-proj";
  await runDirect({
    provider: createFakeProvider([end("一轮答")]),
    store, runId, seed: "任务",
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  await appendUserTurn(store, { key: runId, text: "待投影的追问", messageId: "pq", mode: "pending" });
  // 未物化：load() 尾部出现 pending 伪行，携带正文与 extId。
  const projected = (await store.load(runId)).filter((r) => r?.pending === true);
  assert.equal(projected.length, 1, "load() 尾部投影一条 pending 伪行");
  assert.equal(projected[0].extId, "pq");
  assert.ok(JSON.stringify(projected[0].messages).includes("待投影的追问"), "伪行带正文");
  // C3：引擎读侧（messages 通道原始行）不混入伪行。
  assert.equal((await store.loadMessages(runId)).filter((r) => r?.pending === true).length, 0,
    "loadMessages 不投影伪行");
  // 续跑物化后：load() 不再投影（extId 已落 messages）。
  await runDirect({
    provider: createFakeProvider([end("答完")]), store, runId, resume: true,
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  assert.equal((await store.load(runId)).filter((r) => r?.pending === true).length, 0,
    "物化后 load() 不再投影");
});

test("方案C P1/C2：预写待办 + 非续跑 ⇒ 占用守卫不误拒、走真启动路径物化（不是 helper）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "e2e-1277-c2fresh";
  // 账本里只有一条宿主收件事件（loadEvents 有行；load() 还会投影一条 pending 伪行）。
  await appendUserTurn(store, { key: runId, text: "全新启动的待办", messageId: "c2q", mode: "pending" });
  // 非续跑：旧行为 run_id_not_fresh 会拒（账本非空）；方案 C 待办是收件箱、不算占用 ⇒ 放行。
  const outcome = await runDirect({
    provider: createFakeProvider([end("答全新待办")]), store, runId,
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  assert.notEqual(outcome.termination.reason, "run_id_not_fresh", "预写待办不得被占用守卫误拒");
  assert.notEqual(outcome.termination.reason, "run_id_occupancy_unknown");
  assert.equal(outcome.termination.reason, "end_turn", `实际 ${JSON.stringify(outcome.termination)}`);
  const rows = await messageRows(store, runId);
  const ask = rows.filter((r) => r.text.includes("全新启动的待办"));
  assert.equal(ask.length, 1, "待办经真启动路径被物化为恰好一行");
  assert.equal(ask[0].origin, "host");
  assert.ok(rows.find((r) => r.text.includes("答全新待办") && (r.round > ask[0].round || (r.round === ask[0].round && r.seq > ask[0].seq))), "问答序对");
});

test("方案C P2：物化腿 loadEvents 读失败 ⇒ 响亮失败（run_state_events_unreadable），不静默跳过待办", async () => {
  const base = createMemoryTranscriptStore();
  const runId = "e2e-1277-p2";
  // 先正常跑一轮，留下已提交轮；再预写一条待办（messages 通道仍空，只有 events 里有收件）。
  await runDirect({
    provider: createFakeProvider([end("第一轮答")]), store: base, runId, seed: "任务",
    maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
  });
  await appendUserTurn(base, { key: runId, text: "续跑要问的待办", messageId: "p2q", mode: "pending" });
  // 包装：第 1 次 loadEvents（resume 的 seedRunState）成功；第 2 次（物化腿）抛错 ⇒ 命中「读不到≠没有」。
  let reads = 0;
  const store = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    loadEvents: async (...a) => {
      reads += 1;
      const rows = await base.loadEvents(...a);
      if (reads >= 2 && rows.some((r) => r?.kind === INPUT_PENDING_EVENT_KIND)) {
        throw new Error("simulated events read flake");
      }
      return rows;
    },
  });
  let outcome;
  let threw = null;
  try {
    outcome = await runDirect({
      provider: createFakeProvider([end("不该被安静跑到")]), store, runId, resume: true,
      maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
    });
  } catch (error) {
    threw = error;
  }
  const loud = threw !== null || (outcome && outcome.termination && outcome.termination.reason !== "end_turn");
  assert.ok(loud, "loadEvents 读失败必须响亮失败，不得以 end_turn 静默收口");
  if (threw) {
    assert.equal(threw.code, "run_state_events_unreadable", `抛错应点名 run_state_events_unreadable，实际 ${threw.code}/${threw.message}`);
  }
  // 反向证：静默跳过会让这句永不进 messages；这里它确实没被物化（事件读其实失败了）。
  const rows = await messageRows(store, runId);
  assert.equal(rows.filter((r) => r.extId === "p2q").length, 0, "事件读失败时该待办不该被物化");
});

test("方案C P3：mode:pending 空 messageId 在写入口 TypeError（点名 appendUserTurn/messageId），不写出去", async () => {
  const store = createMemoryTranscriptStore();
  await assert.rejects(
    () => appendUserTurn(store, { key: "r3", text: "空 id", messageId: "", mode: "pending" }),
    (e) => e instanceof TypeError && /appendUserTurn/.test(e.message) && /messageId/.test(e.message),
    "空 messageId 必须在写入口被拒",
  );
  assert.equal((await store.loadEvents("r3")).length, 0, "拒写：events 通道不得落任何行");
});


test("方案C P2：物化腿 loadEvents 方法消失 ⇒ fail-closed 抛 run_state_events_unreadable，phase 点名物化腿（非 resume_*）", async () => {
  const base = createMemoryTranscriptStore();
  const runId = "e2e-1277-p2miss";
  // 包装：loadEvents 首次被调用后「消失」（get 返回 undefined）⇒ 启动校验/占用探针拿到函数，物化腿看到缺方法。
  let armed = false;
  const store = new Proxy(base, {
    get(target, prop, recv) {
      if (prop === "loadEvents") {
        if (armed) return undefined;
        return async (rid) => { armed = true; return target.loadEvents(rid); };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  let threw = null;
  let outcome;
  try {
    outcome = await runDirect({
      provider: createFakeProvider([end("不该被安静跑到")]), store, runId, seed: "任务",
      maxRounds: 6, completion: false, wrapup: false, stallDetection: false, reflection: false, executeTool: async () => "",
    });
  } catch (error) {
    threw = error;
  }
  assert.ok(armed, "前置：loadEvents 至少被调用过一次（占用探针），之后才消失");
  assert.ok(threw !== null, "缺方法必须 fail-closed 抛出，不得静默跳过待办");
  assert.equal(threw.code, RUN_STATE_EVENTS_UNREADABLE, "code 必须点名 run_state_events_unreadable");
  // 评审二轮 P2：诊断字段 phase 要对得上「物化腿」，不能让宿主看到 resume_* 却其实是新起。
  assert.equal(threw.phase, INPUT_PENDING_MATERIALIZE_PHASE, "phase 必须是物化腿名，不是 resume_run_state_events");
  assert.notEqual(threw.phase, "resume_run_state_events");
  // 反向证的另一半：绝不能以 end_turn 安静收口。
  if (outcome) assert.notEqual(outcome.termination.reason, "end_turn", "缺方法不得静默跑到 end_turn");
});
