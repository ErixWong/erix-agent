// 真机 e2e C2（examples/resume-real-e2e.test.mjs 的「被杀前的每个 tool_use 续跑后都恰好结清 1 份」）
// 第一次跑真模型时红的那一格，在这里离线钉死：
//
//   FAIL [10] … chatcmpl-tool-99c3de3ae389ae77: 身份键 tc_157ccae2133e → undefined（复放必须沿用已落盘值）
//
// 现场（/tmp/e2e-real-261229.log）：杀点 = 「工具结果已写 / 轮行未写」——账本停在 3 行
// （`:input:` 行 + `msg:1:0` 那条带两个 `tool_use` 的 assistant + `msg:1:1` 那条**只结清了一半**的
// `tool_result`），崩溃轮 1 的 `engine:round:1` 还没落盘。续跑时宿主的 `appendUserTurn` 先结清那条
// 还在飞的调用（账本里长出 `:settle:1:<id>` 行），而**结清桩的 `tool_result` 不带 `erix.toolCallKey`**
// ⇒ C2 读到「同一个 tool_use_id 的结果有身份键 `tc_157ccae2133e`，配到的那条结果却是 undefined」。
//
// 性质（不是阶段 2 回归）：`git log 30fd170c..HEAD` 对 `src/store/append-user-turn.js` /
// `src/loop/pending-tool-result.js` / `src/store/message-rows.js` / `src/tool-fact.js` 全部为空，
// 而同一份离线复现（/tmp/repro-c2.mjs）在阶段 2 之前的 `30fd170c` 上**同样是红**的 ⇒ 补桩路径本来就
// 不搬身份键，只是这一次杀点正好落进「半结清 + 轮行未写」那一格才被真机撞上。
//
// 修的方向选「补上、沿用已落盘值」，不放宽 C2：`erix.toolCallKey` 是「一次逻辑调用」的唯一键，只有
// 分配点能分配（`src/tool-fact.js#claimForBlock` 的调用点）；执行器是搬运（`run-snapshot-executor.js:412`），
// 续跑复放也是搬运（`orchestrator.js` 的 `resumedToolCallKey`）。结清桩是给**同一次调用**结的账，
// 不是新一次调用 ⇒ 它只能搬同一个值。丢掉它的代价是实的：`src/loop/run-state-derived.js` 的配对
// 是「`key` 优先、没 key 才按 `tool_use_id` 找」，而 id 不保证 run 内唯一（issue #284）。
import test from "node:test";
import assert from "node:assert/strict";

import { appendUserTurn } from "../../src/store/append-user-turn.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { foldLedgerMessages } from "../../src/store/message-rows.js";
import {
  NO_EVIDENCE_TOOL_RESULT_TEXT,
  UNPERSISTED_TOOL_RESULT_TEXT,
  answerPendingMidSequenceToolUses,
  answerPendingTailToolUses,
  buildNoEvidenceToolResultStub,
  buildSettlementStubFor,
  buildUnpersistedToolResultStub,
  stubUnsettledToolUsesForRequestView,
} from "../../src/loop/pending-tool-result.js";

const RUN = "settle-toolcallkey-261229";

const toolUse = (id, key) => ({
  type: "tool_use",
  id,
  name: "work",
  input: { step: id },
  ...(key === undefined ? {} : { erix: { toolCallKey: key } }),
});
const toolResult = (id, key) => ({
  type: "tool_result",
  tool_use_id: id,
  content: `out-${id}`,
  ...(key === undefined ? {} : { erix: { toolCallKey: key } }),
});
const messageRow = (round, seq, message, extra = {}) => ({
  round,
  roundKey: `${RUN}:round:${round}`,
  dedupKey: `${RUN}:msg:${round}:${seq}`,
  kind: "message",
  seq,
  messages: [message],
  ts: "2026-02-01T00:00:00.000Z",
  ...extra,
});

/**
 * 真机那个杀点的账本形状：宿主第一轮输入 + 崩溃轮 1 的 assistant（两个 `tool_use`）
 * + **只结清一半**的 `tool_result` 行，且崩溃轮的 `engine:round:1` 轮行未落盘。
 */
async function crashLedger(store, { firstKey = "tc_read0001", secondKey = "tc_exec0002" } = {}) {
  await store.appendRound(RUN, messageRow(0, 0, {
    role: "user",
    content: [{ type: "text", text: "先读 a.txt，再跑一次 uname" }],
  }, { dedupKey: `${RUN}:input:1:seed`, roundKey: `${RUN}:input:1:seed` }));
  await store.appendRound(RUN, messageRow(1, 0, {
    role: "assistant",
    content: [
      { type: "text", text: "先看 a.txt。" },
      toolUse("t1", firstKey),
      toolUse("t2", secondKey),
    ],
  }));
  await store.appendRound(RUN, messageRow(1, 1, {
    role: "user",
    content: [toolResult("t1", firstKey)],
  }));
  return store;
}

/** 取账本里那条 `:settle:` 行的结果块（按 id 索引）。 */
async function settleBlocks(store) {
  const rows = await store.loadRawRows(RUN);
  const row = rows.find((candidate) => String(candidate?.dedupKey ?? "").includes(":settle:"));
  assert.ok(row !== undefined, `账本里没有 :settle: 结清行：${JSON.stringify(rows.map((r) => r?.dedupKey))}`);
  const blocks = (row.messages ?? []).flatMap((message) => (Array.isArray(message?.content) ? message.content : [message?.content]))
    .filter((block) => block?.type === "tool_result");
  return { row, blocks: new Map(blocks.map((block) => [block.tool_use_id, block])) };
}

// ── 主判据：C2 那一格 ─────────────────────────────────────────────────────────
test("e2e C2 那一格：半结清 + 轮行未写时，结清桩必须沿用被杀前那条 tool_use 已落盘的 toolCallKey", async () => {
  const store = createMemoryTranscriptStore();
  await crashLedger(store);

  const result = await appendUserTurn(store, { key: RUN, text: "继续", messageId: "resume-1" });
  assert.equal(result.unsettledToolUses?.status, "settled", "前置落空：这一格本该结清那条在飞的 t2");
  assert.deepEqual(result.unsettledToolUses?.toolUseIds, ["t2"]);

  const { blocks } = await settleBlocks(store);
  const stub = blocks.get("t2");
  assert.ok(stub !== undefined, "结清行里没有 t2 的 tool_result");
  // C2 的原话：身份键必须 tc_… → tc_…，不许 undefined。
  assert.equal(stub.erix.toolCallKey, "tc_exec0002",
    `结清桩丢了已落盘的身份键（e2e C2 现场形状）：${JSON.stringify(stub.erix)}`);
  // 不是「只要有个 key 就行」：它得是**被杀前那条 tool_use 上的那个值**，不是现场新分配的。
  assert.match(stub.erix.toolCallKey, /^tc_exec/u, "自分配的新 key（tc_<随机>）等于把一次调用裂成两个身份");
  // 已落盘的那条结果照旧原样（B1 那条腿：不许被结清行改写）。
  const rows = await store.loadRawRows(RUN);
  const landed = rows.find((row) => row?.dedupKey === `${RUN}:msg:1:1`);
  assert.equal(landed.messages[0].content[0].erix.toolCallKey, "tc_read0001");
  // 折叠视图里两半结清仍在同一页、顺序仍是 assistant[TU,TU] → user[TR,TR] → 宿主纯文本轮（#1235 同页口径未破）。
  const folded = foldLedgerMessages(await store.load(RUN));
  assert.deepEqual(folded.map((entry) => `${entry.message.role}[${(entry.message.content ?? []).map((b) => b?.type).join(",")}]`),
    ["user[text]", "assistant[text,tool_use,tool_use]", "user[tool_result,tool_result]", "user[text]"],
    "折叠顺序被结清桩改写了");
});

// ── 反向证 ────────────────────────────────────────────────────────────────────
test("反向证 A：两条悬空各带自己的 key ⇒ 各自沿用自己的（判据不是永远绿、也不是常量）", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound(RUN, messageRow(1, 0, {
    role: "assistant",
    content: [toolUse("t1", "tc_first"), toolUse("t2", "tc_second")],
  }));
  await appendUserTurn(store, { key: RUN, text: "继续", messageId: "resume-2" });
  const { blocks } = await settleBlocks(store);
  assert.equal(blocks.get("t1").erix.toolCallKey, "tc_first");
  assert.equal(blocks.get("t2").erix.toolCallKey, "tc_second");
});

test("反向证 B：块上本来没 key（旧档）⇒ 桩上**整键不写**，也不自分配", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound(RUN, messageRow(1, 0, {
    role: "assistant",
    content: [toolUse("t1"), toolUse("t2")],
  }));
  await appendUserTurn(store, { key: RUN, text: "继续", messageId: "resume-3" });
  const { blocks } = await settleBlocks(store);
  for (const id of ["t1", "t2"]) {
    assert.equal(Object.hasOwn(blocks.get(id), "erix"), false,
      `无 key 的旧档桩多出了 erix 键，形状不再是旧那份：${JSON.stringify(blocks.get(id).erix)}`);
    assert.equal(JSON.stringify(blocks.get(id)), JSON.stringify({
      type: "tool_result",
      tool_use_id: id,
      content: NO_EVIDENCE_TOOL_RESULT_TEXT,
      is_error: true,
    }), "无 key 时结清桩必须与修前逐字相同");
  }
});

test("反向证 C：同 id 多条 tool_use ⇒ 取首见（与 toolUseIds 的去重口径一致）", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound(RUN, messageRow(1, 0, {
    role: "assistant",
    content: [toolUse("t9", "tc_first-seen"), toolUse("t9", "tc_later")],
  }));
  await appendUserTurn(store, { key: RUN, text: "继续", messageId: "resume-4" });
  const { blocks } = await settleBlocks(store);
  assert.equal(blocks.get("t9").erix.toolCallKey, "tc_first-seen");
});

test("反向证 C2（评审 PR #1264 P2）：首块没 key、后块有 key 的同 id ⇒ 不许从后块借", async () => {
  const store = createMemoryTranscriptStore();
  await store.appendRound(RUN, messageRow(1, 0, {
    role: "assistant",
    content: [toolUse("t9", undefined), toolUse("t9", "tc_later")],
  }));
  await appendUserTurn(store, { key: RUN, text: "继续", messageId: "resume-5" });
  const { blocks } = await settleBlocks(store);
  assert.equal(blocks.get("t9").erix?.toolCallKey, undefined,
    "首见的块没有 key ⇒ 结清桩整键不写（借后块的 key 会把这次结清归到后一条调用头上）");
});

// ── 桩构造器：身份只有一支搬运，两种措辞共用 ────────────────────────────────
test("桩构造器：三种入口都只搬运 key；没 key 时 buildToolResultFact 连 erix 键都不写", () => {
  assert.deepEqual(buildSettlementStubFor("t1", { executed: true, toolCallKey: "tc_a" }).erix,
    { toolCallKey: "tc_a" }, "有执行证据那句（UNPERSISTED）也要带身份");
  assert.deepEqual(buildSettlementStubFor("t1", { executed: false, toolCallKey: "tc_a" }).erix,
    { toolCallKey: "tc_a" }, "无执行证据那句（NO_EVIDENCE）同一支搬运");
  assert.equal(buildUnpersistedToolResultStub("t1", { toolCallKey: "tc_b" }).erix.toolCallKey, "tc_b");
  assert.equal(buildNoEvidenceToolResultStub("t1", { toolCallKey: "tc_b" }).erix.toolCallKey, "tc_b");
  // 非字符串 / 空串都不算已落盘值 ⇒ 整键不写（不写 `toolCallKey: undefined` 这种半格）。
  for (const junk of [undefined, null, "", 42]) {
    for (const block of [
      buildUnpersistedToolResultStub("t1", { toolCallKey: junk }),
      buildNoEvidenceToolResultStub("t1", { toolCallKey: junk }),
      buildSettlementStubFor("t1", { executed: true, toolCallKey: junk }),
    ]) {
      assert.equal(Object.hasOwn(block, "erix"), false, `${String(junk)} 不该被当成身份键：${JSON.stringify(block)}`);
    }
  }
  // 桩**不写** success / executionStatus（`run-state-derived.js` 的 executed / neverExecuted 判据靠这两个缺席）。
  const keyed = buildSettlementStubFor("t1", { executed: true, toolCallKey: "tc_a" });
  assert.deepEqual(Object.keys(keyed.erix), ["toolCallKey"]);
  assert.ok(keyed.content.startsWith(UNPERSISTED_TOOL_RESULT_TEXT.slice(0, 24)), "有执行证据那句措辞不得漂");
});

// ── 引擎侧的三处补桩：同一条纪律，不留第二份口径 ────────────────────────────
test("引擎侧三处补桩（尾部结清 / 中段同页合并 / 请求视图）也都沿用已落盘的 key", async () => {
  // ① 尾部悬空结清
  const tailMessages = [{
    role: "assistant",
    content: [toolUse("t1", "tc_tail")],
  }];
  await answerPendingTailToolUses(tailMessages, { round: 3 });
  assert.equal(tailMessages.at(-1).content[0].erix.toolCallKey, "tc_tail", "尾部结清桩丢了身份键");

  // ② 中段悬空（同页合并）
  const midMessages = [
    { role: "assistant", content: [toolUse("t1", "tc_mid-1"), toolUse("t2", "tc_mid-2")] },
    { role: "user", content: [toolResult("t1", "tc_mid-1")] },
    { role: "assistant", content: [{ type: "text", text: "收尾" }] },
  ];
  const added = await answerPendingMidSequenceToolUses(midMessages);
  assert.equal(added.length, 1, "前置落空：这一格本该补出 t2 的桩");
  assert.equal(added[0].toolResult.erix.toolCallKey, "tc_mid-2");
  assert.equal(midMessages[1].content[1].erix.toolCallKey, "tc_mid-2", "并进聚合消息的那份也要带身份");

  // ③ 请求视图兜底（需要插页那一形）
  const viewMessages = [
    { role: "assistant", content: [toolUse("t1", "tc_view")] },
    { role: "user", content: [{ type: "text", text: "怎么样了" }] },
    { role: "assistant", content: [{ type: "text", text: "还在跑" }] },
  ];
  const view = stubUnsettledToolUsesForRequestView(viewMessages);
  const stubbed = view.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [message.content]))
    .filter((block) => block?.type === "tool_result");
  assert.equal(stubbed.length, 1, "前置落空：请求视图这一格本该补出桩");
  assert.equal(stubbed[0].erix.toolCallKey, "tc_view");
  assert.equal(view.stubs.length, 1);

  // 反向证：三处遇到**没有** key 的块时都不许自分配（整键缺席）。
  const keylessTail = [{ role: "assistant", content: [toolUse("t1")] }];
  await answerPendingTailToolUses(keylessTail, { round: 3 });
  assert.equal(Object.hasOwn(keylessTail.at(-1).content[0], "erix"), false);
});
