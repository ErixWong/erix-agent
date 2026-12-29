// issue #1043：「一轮中途崩」后 resume 必然死在 `dedup_payload_conflict`。
//
// 病根（写侧注释里那条幂等前提不成立）：`orchestrator.js#appendMessageRowToTranscript` 的幂等前提
// 是「崩溃重跑同 `(round, seq)` = 同内容」，而那要求**模型确定性**——同样 prompt 两次生成不同、
// 工具结果也可能不同。于是 `appendRound` 的去重冲突（#326 的正确设计：既不覆盖也不静默丢弃）
// 把 run 顶死在 `persistence_failed`。覆盖面：`resume-manager.js` 原先只处理「半截正文」
// （`partial-text` 恢复行）那一种中断形态，**「消息行已落盘、整轮未完成」没有对应处理**——
// 而 SIGKILL / OOM / 超时 / 重启恰好落进这个窗口。
//
// 方案 A（issue 已定的那条，B/C/D 三个「绕过冲突」的方案被否决）：把已落盘的读回来接着跑。
//   1. 崩溃轮已落盘的消息行按 `seq` 升序读回上下文（`hydratePersistedMessageRows`），不重新问模型；
//   2. `seq` 计数器从账本的**原始行**接着走（`nextMessageSeqByRound(loadRawRows())`）；
//   3. 已落盘 `tool_use` 而结果行缺失 ⇒ 走既有补跑机制**执行一次**（宿主显式 `always-replay`），
//      有 `tool-executed` 正证据的 id 照旧进 `resumeExecutedToolIds`、一次都不重跑；
//   4. store 的 #326 行为一个字都不改（判据 5 钉着）。
//
// 格子与判据的对应（每条都要能被上面四步各自独立地变红，见工单的变异表）：
//   判据 1 → T1 / T4 / T5「不抛」；判据 2 → T2「同 `(round, seq)` 恰一条」；
//   判据 3 → T3 / T4 / T5「该位置是账本那份」；判据 4 → T4「executeTool 恰一次」；
//   判据 5 → T6「同 key 异 payload 仍被拒」。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { foldMessageRows } from "../src/store/message-rows.js";
import { TranscriptDedupConflictError } from "../src/store/transcript-dedup.js";

const RUN_ID = "resume-mid-round-1043";
const TOOLS = [{ name: "work", replay: "safe", inputSchema: { type: "object" } }];
/** 不声明 `replay` 的那一档：默认策略下引擎不得替宿主重放副作用（与 #833 自己的夹具同口径）。 */
const TOOLS_UNDECLARED = [{ name: "work", inputSchema: { type: "object" } }];
const TS = "2026-01-01T00:00:00.000Z";

const text = (value) => ({ type: "text", text: value });
const toolUse = (id) => ({ type: "tool_use", id, name: "work", input: { step: id } });
const toolResultBlock = (id) => ({ type: "tool_result", tool_use_id: id, content: `out-${id}` });
const endTurn = (value) => ({ content: [text(value)], stopReason: "end_turn" });
const toolTurn = (ids) => ({ content: ids.map(toolUse), stopReason: "tool_use" });

const blocksOf = (messages) => messages
  .flatMap((message) => (Array.isArray(message?.content) ? message.content : []));

const resultsOf = (messages) => blocksOf(messages).filter((block) => block?.type === "tool_result");

const rowText = (row) => (row?.messages ?? [])
  .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
  .filter((block) => block?.type === "text")
  .map((block) => block.text)
  .join("|");

const resultPairs = (messages) => resultsOf(messages)
  .map((block) => `${String(block.tool_use_id)}=${String(block.content).split("\n")[0]}`);

// ── 场景一：内置 store 上的一次真实「半轮崩溃」 ────────────────────────────────────────────────
//
// 崩法：包一层 store，让第 3 次 `appendRound` 抛错——那正是第 1 条 `tool_result` 行要落盘的那一刻。
// 于是账本停在「assistant(两个 `tool_use`) 已落 `seq=0`、第 1 条结果行**没落**、第 2 条结果行落在
// `seq=2`」：`seq` 出现空洞，而折叠视图把该轮两条正文吸进轮载体后只看得见「两条正文」。
// 「按正文条数算 seq 地板」因此算小（2），resume 给悬空 `t1` 补的那一条就写向已占用的 `msg:1:2`
// ⇒ `dedup_payload_conflict`（实测修前：`key=…:msg:1:2 … differing top-level fields: messages`）。

async function crashedHalfRoundLedger({ crashOnAppend = 3 } = {}) {
  const store = createMemoryTranscriptStore();
  let attempts = 0;
  const crashing = {
    ...store,
    async appendRound(runId, record) {
      attempts += 1;
      if (attempts === crashOnAppend) throw new Error(`simulated crash #${String(attempts)}`);
      return store.appendRound(runId, record);
    },
    // issue #1274（阶段 3-a-2）：正文行换到 `messages` 通道 ⇒ 崩溃计数器跟**两条腿**的真实写序
    // （本格钉的是「第 N 次往账本上写」，不是「第 N 次叫某个方法」），于是 `crashOnAppend = 3`
    // 落回原本那一格：正文已写、第一条结果未写 ⇒ `seq` 有空洞。
    async appendMessage(runId, record) {
      attempts += 1;
      if (attempts === crashOnAppend) throw new Error(`simulated crash #${String(attempts)}`);
      return store.appendMessage(runId, record);
    },
  };
  try {
    await runDirect({
      tools: TOOLS, wrapup: false, completion: false, stallDetection: false, maxRounds: 4,
      store: crashing, runId: RUN_ID, seed: "任务",
      executeTool: async ({ id }) => `out-${String(id)}`,
      provider: createFakeProvider([toolTurn(["t1", "t2"]), endTurn("第一轮终稿")]),
    });
  } catch {
    // 崩溃注入本身就是这一格的前提
  }
  return store;
}

/** 崩溃现场的原始消息行（去重键的空间就在这里，不在折叠视图里）。 */
async function messageRows(store) {
  const rows = await store.loadRawRows(RUN_ID);
  return rows.filter((row) => row?.kind === "message" && Number.isSafeInteger(row?.seq));
}

/** 一次 resume：假 provider 故意生成**与账本不同**的内容，用来证明「保留的是账本那份」。 */
async function resumeHalfRound(store, { replayPolicy = "always-replay" } = {}) {
  const provider = createFakeProvider([endTurn("续接终稿-与账本不同")]);
  /** @type {string[]} */
  const executed = [];
  try {
    const result = await runDirect({
      tools: TOOLS, wrapup: false, completion: false, stallDetection: false, maxRounds: 8,
      store, runId: RUN_ID, resume: true,
      config: { run: { replayPolicy } },
      executeTool: async ({ id }) => {
        executed.push(String(id));
        return `REPLAYED-${String(id)}`;
      },
      provider,
    });
    return { ok: true, finalText: result.finalText, executed, provider, error: "" };
  } catch (error) {
    return {
      ok: false,
      finalText: undefined,
      executed,
      provider,
      error: `${String(error?.code ?? error?.name)}: ${String(error?.message)}`,
    };
  }
}

test("判据 1 · 半轮崩溃（`seq` 有空洞）后 resume 不再抛 dedup_payload_conflict", async () => {
  const store = await crashedHalfRoundLedger();
  // 前置：账本确实停在「有 `tool_use`、第 1 条结果行缺失、第 2 条落在 `seq=2`」这个形状上
  const rowsBefore = await messageRows(store);
  assert.deepEqual(rowsBefore.map((row) => `${String(row.round)}:${String(row.seq)}`),
    ["1:0", "1:2", "2:0"],
    "前置：崩溃留下的是「消息行已落盘、整轮未完成」且 `seq` 有空洞的账本");

  const resumed = await resumeHalfRound(store);
  assert.equal(resumed.ok, true, `resume 必须跑完，实测：${resumed.error}`);
  assert.ok(!/dedup conflict|dedup_payload_conflict/.test(resumed.error),
    `不许死在去重冲突上，实测：${resumed.error}`);
  assert.equal(resumed.finalText, "续接终稿-与账本不同");
});

test("判据 2 · resume 之后那个 `(round, seq)` 在账本里只有一条记录", async () => {
  const store = await crashedHalfRoundLedger();
  const resumed = await resumeHalfRound(store);
  assert.equal(resumed.ok, true, `前置：resume 必须成功，实测：${resumed.error}`);

  const rows = await messageRows(store);
  const byKey = new Map();
  for (const row of rows) byKey.set(row.dedupKey, (byKey.get(row.dedupKey) ?? 0) + 1);
  assert.equal(byKey.get(`${RUN_ID}:msg:1:2`) ?? 0, 1,
    "崩溃前已落盘的 `msg:1:2` 必须**恰好一条**——既不能被覆盖成两份，也不能重复追加");
  assert.equal(byKey.get(`${RUN_ID}:msg:1:0`) ?? 0, 1);
  const duplicated = [...byKey.entries()].filter(([, count]) => count > 1).map(([key]) => key);
  assert.deepEqual(duplicated, [], "任何 dedupKey 都不许出现第二条");
  // 补跑/补桩的那一条走**新号**，不占旧号
  const roundOneSeqs = rows.filter((row) => row.round === 1).map((row) => row.seq).sort();
  assert.ok(roundOneSeqs.includes(3),
    `已落盘的「seq」空洞之后的新行必须接在账本后面，实测轮 1 的 seq：${JSON.stringify(roundOneSeqs)}`);
});

test("判据 3 · 该位置保留的是账本那一份，不是重新生成的那一份", async () => {
  const store = await crashedHalfRoundLedger();
  const resumed = await resumeHalfRound(store);
  assert.equal(resumed.ok, true, `前置：resume 必须成功，实测：${resumed.error}`);

  const rows = await messageRows(store);
  const at12 = rows.filter((row) => row.dedupKey === `${RUN_ID}:msg:1:2`);
  assert.equal(at12.length, 1);
  assert.deepEqual(resultPairs(at12[0].messages ?? []), ["t2=out-t2"],
    "账本里 `msg:1:2` 必须还是崩溃前那份结果（补跑产出的内容一律用不同字面量 `REPLAYED-*`）");
  const ledgerAssistant = rows.find((row) => row.dedupKey === `${RUN_ID}:msg:1:0`);
  assert.ok(blocksOf(ledgerAssistant?.messages ?? []).some((block) => block?.type === "tool_use"
    && block.id === "t1" && block.name === "work"),
    "崩溃轮的 assistant 正文（含 `t1` 的 `tool_use`）一个字都不许被换掉");
  // 账本那份正文确实进了模型视野——引擎是「接着跑」，不是「重新问一遍」
  const firstRequest = resumed.provider.requests[0]?.messages ?? [];
  assert.deepEqual(resultPairs(firstRequest).includes("t2=out-t2"), true,
    "出网的第一次请求必须带着账本那份结果，而不是让模型重新产一遍");
});

// ── 场景二：崩溃轮只剩「assistant + 未结清的 `tool_use`」 ────────────────────────────────────────

const seedRow = () => ({
  round: 0, roundKey: `${RUN_ID}:round:0`, dedupKey: `${RUN_ID}:engine:round:0:seed`,
  messages: [{ role: "user", content: [text("任务")] }], ts: TS,
});
const carrierRow = (round, messages) => ({
  round, roundKey: `${RUN_ID}:round:${String(round)}`, dedupKey: `${RUN_ID}:round:${String(round)}`,
  messages, ts: TS,
});
const messageRow = (round, seq, message, extra = {}) => ({
  round, roundKey: `${RUN_ID}:round:${String(round)}`,
  dedupKey: `${RUN_ID}:msg:${String(round)}:${String(seq)}`,
  kind: "message", seq, messages: [message], ts: TS, ...extra,
});

const COMPLETED_ROUND = () => carrierRow(1, [
  { role: "assistant", content: [text("第一轮正文"), toolUse("t1")] },
  { role: "user", content: [toolResultBlock("t1")] },
]);

/** 崩溃轮：assistant 正文 + 一个没结清的 `tool_use`，整轮没跑完就被杀了。 */
function crashRoundRows(body) {
  return [
    messageRow(2, 0, { role: "assistant", content: [text(body), toolUse("t2")] }),
  ];
}

async function seededStore(rows) {
  const store = createMemoryTranscriptStore();
  for (const row of rows) await store.appendRound(RUN_ID, row);
  return store;
}

/**
 * 宿主自己折叠过的 store：`load()` 把**未完成那一轮**整个折丢（视图里整轮看不见正文），
 * 而原始行仍在 `loadRawRows()` 里。这正是 issue 正文说的「消息行已落盘、整轮未完成」而
 * 读出的账本视图没有它那一格——引擎若不把行读回来，就会重新向模型要这一轮。
 */
function hostFoldedStore(inner, hiddenRound) {
  return {
    ...inner,
    async load(runId) {
      const raw = await inner.loadRawRows(runId);
      return foldMessageRows(raw).filter((record) => record.round !== hiddenRound);
    },
  };
}

async function resumeSeeded(store, { replayPolicy = "always-replay", tools = TOOLS } = {}) {
  const provider = createFakeProvider([endTurn("续接终稿-与账本不同")]);
  /** @type {string[]} */
  const executed = [];
  try {
    const result = await runDirect({
      tools, wrapup: false, completion: false, stallDetection: false, maxRounds: 8,
      store, runId: RUN_ID, resume: true,
      config: { run: { replayPolicy } },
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

test("判据 1+2+3+4 · 崩溃轮的悬空 `tool_use` 被执行一次，已落盘正文不重新问模型", async () => {
  const store = await seededStore([seedRow(), COMPLETED_ROUND(), ...crashRoundRows("崩溃轮已落盘正文")]);
  const resumed = await resumeSeeded(store);
  assert.equal(resumed.ok, true, `判据 1：resume 必须跑完，实测：${resumed.error}`);

  // 判据 4：`executeTool` 恰一次（不是 0，也不是 2）
  assert.deepEqual(resumed.executed, ["t2"],
    `判据 4：已落盘的 tool_use 必须恰好执行一次，实测：${JSON.stringify(resumed.executed)}`);

  // 判据 3：账本那份正文既是档案，也是出网请求里的上下文——引擎没有重新要它
  const firstRequest = resumed.provider.requests[0]?.messages ?? [];
  assert.ok(JSON.stringify(firstRequest).includes("崩溃轮已落盘正文"),
    "判据 3：出网请求必须带着账本里那条 assistant 正文（重新问模型 ⇒ 这一格红）");
  assert.ok(!JSON.stringify(firstRequest).includes("续接终稿-与账本不同"),
    "判据 3：provider 自己生成的那条不许冒充账本正文");

  const rows = await messageRows(store);
  const at20 = rows.filter((row) => row.dedupKey === `${RUN_ID}:msg:2:0`);
  assert.equal(at20.length, 1, "判据 2：`(2, 0)` 只许一条");
  assert.equal(rowText(at20[0]), "崩溃轮已落盘正文", "判据 3：档案里那一行仍是账本那份");
  assert.deepEqual(resultPairs(rows.filter((row) => row.dedupKey === `${RUN_ID}:msg:2:1`)
    .flatMap((row) => row.messages ?? [])),
    ["t2=REPLAYED-t2"], "补跑的真结果按下一个 `seq` 入账");
});

test("判据 1+3 · 宿主把崩溃轮折丢了：已落盘的消息行从账本读回来，不重新问模型", async () => {
  const inner = await seededStore([
    seedRow(), COMPLETED_ROUND(), ...crashRoundRows("账本里的崩溃轮正文"),
  ]);
  const store = hostFoldedStore(inner, 2);
  // 前置：宿主折叠后，读出的视图里那一轮一条正文都没有（去重键却已被原始行占掉）
  const visible = await store.load(RUN_ID);
  assert.equal(visible.filter((record) => record.round === 2).flatMap((r) => r.messages ?? []).length, 0,
    "前置：宿主折叠视图里崩溃轮整轮不可见");

  const resumed = await resumeSeeded(store);
  assert.equal(resumed.ok, true, `判据 1：resume 必须跑完，实测：${resumed.error}`);

  const firstRequest = resumed.provider.requests[0]?.messages ?? [];
  assert.ok(JSON.stringify(firstRequest).includes("账本里的崩溃轮正文"),
    "判据 3：视图里看不见也要从原始行读回来——出网请求必须带账本那份，而不是重新生成的");
  const rows = await messageRows(inner);
  const at20 = rows.filter((row) => row.dedupKey === `${RUN_ID}:msg:2:0`);
  assert.equal(at20.length, 1, "判据 2：读回来不产生第二条 `(2, 0)`");
  assert.equal(rowText(at20[0]), "账本里的崩溃轮正文");
  assert.deepEqual(resumed.executed, ["t2"], "判据 4：读回来的 `tool_use` 同样只执行一次");
});

test("判据 4 的另一条腿 · 默认档 + 工具声明 `replay: \"safe\"` ⇒ 崩溃现场那条调用也恰好执行一次", async () => {
  const store = await seededStore([seedRow(), COMPLETED_ROUND(), ...crashRoundRows("崩溃轮已落盘正文")]);
  const resumed = await resumeSeeded(store, { replayPolicy: "per-tool-declaration" });
  assert.equal(resumed.ok, true, `必须跑完，实测：${resumed.error}`);
  assert.deepEqual(resumed.executed, ["t2"],
    `工具自己声明了可安全重放 ⇒ 崩溃现场就在那条调用上时执行一次，实测：${JSON.stringify(resumed.executed)}`);
});

test("判据 3 反向 · 默认档且**未声明** `replay` 时不替宿主补跑，但仍不抛也不重复问", async () => {
  const store = await seededStore([seedRow(), COMPLETED_ROUND(), ...crashRoundRows("崩溃轮已落盘正文")]);
  const resumed = await resumeSeeded(store, {
    replayPolicy: "per-tool-declaration",
    tools: TOOLS_UNDECLARED,
  });
  assert.equal(resumed.ok, true, `默认档也必须跑完，实测：${resumed.error}`);
  assert.deepEqual(resumed.executed, [],
    "issue #833 的默认语义不变：未声明可重放的副作用不由引擎替宿主重跑（判据 4 的两条腿是 `always-replay` 或声明 `replay: \"safe\"`）");
  assert.ok(JSON.stringify(resumed.provider.requests[0]?.messages ?? []).includes("崩溃轮已落盘正文"),
    "判据 3 与重放档无关：账本那份正文始终不回炉");
});

test("判据 5 · #326 不变：同 key 异 payload 仍被拒，同 key 同 payload 幂等跳过", async () => {
  const store = createMemoryTranscriptStore();
  const row = (body) => ({
    round: 9, roundKey: `${RUN_ID}:round:9`, dedupKey: `${RUN_ID}:msg:9:0`,
    kind: "message", seq: 0, messages: [{ role: "assistant", content: [text(body)] }], ts: TS,
  });
  await store.appendRound(RUN_ID, row("账本那份"));
  await assert.rejects(() => store.appendRound(RUN_ID, row("重新生成那份")),
    (error) => error instanceof TranscriptDedupConflictError
      && String(error.message).includes("differing top-level fields: messages"),
    "真·同 key 异 payload 必须继续被拒（不许改成后写者覆盖）");
  await store.appendRound(RUN_ID, row("账本那份"));
  const rows = (await store.loadRawRows(RUN_ID)).filter((r) => r.dedupKey === `${RUN_ID}:msg:9:0`);
  assert.equal(rows.length, 1, "同 key 同 payload 幂等跳过，不写第二条");
  assert.equal(rowText(rows[0]), "账本那份", "被拒的那次写入不改档案");
});

// ─── 判据 6（复审 #1045 nit）：`partOf` 分片也要按 seq 补回来 ────────────────────────
//
// 一条逻辑消息可能被拆成多行写盘（`partOf` 指向首片）。hydration 必须按 `seq` 把它们
// 全部补回，不能只补首片，也不能因为「分片行也是消息行」而重复补。
test("判据 6 · partOf 分片：hydration 按 seq 补回全部分片，且不重复", async () => {
  const { hydratePersistedMessageRows } = await import("../src/loop/resume-manager.js");
  const runId = "run-partof";
  const rows = [
    // 同一逻辑消息的三片：seq 0 / 1 / 2，后两片 partOf 指向首片
    { kind: "message", round: 2, seq: 0, dedupKey: `${runId}:msg:2:0`, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "A" }] }] },
    { kind: "message", round: 2, seq: 1, dedupKey: `${runId}:msg:2:1`, partOf: `${runId}:msg:2:0`, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "u2", content: "B" }] }] },
    { kind: "message", round: 2, seq: 2, dedupKey: `${runId}:msg:2:2`, partOf: `${runId}:msg:2:0`, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "u3", content: "C" }] }] },
  ];
  // 视图里这一轮完全看不见 ⇒ 三片都要补回
  const hydrated = hydratePersistedMessageRows([], rows);
  const text = JSON.stringify(hydrated.records);
  for (const sentinel of ["A", "B", "C"]) {
    assert.ok(text.includes(`\"content\":\"${sentinel}\"`),
      `分片 ${sentinel} 必须被补回（实测 ${text.slice(0, 200)}）`);
  }
  // 补回的条数 = 分片数（不重复、不漏）
  const restored = hydrated.records.flatMap((record) => record.messages ?? []);
  assert.equal(restored.length, 3, `三片必须各补一次，实测 ${restored.length}`);
  // 再跑一次必须幂等（这一轮已经看得见正文 ⇒ 不再补）
  const again = hydratePersistedMessageRows(hydrated.records, rows);
  assert.deepEqual(again.hydratedRounds, [], "已可见的轮不许重复 hydration");
});
