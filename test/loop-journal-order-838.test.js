// @ts-check
import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { runDirect } from "./helpers/run-direct.js";

/** Record result-bearing ledger rows and executed recovery rows in their write order. */
function createOrderRecordingStore() {
  const inner = createMemoryTranscriptStore();
  /** @type {Array<{kind: "ledger", toolUseIds: string[]} | {kind: "executed", toolUseId: string}>} */
  const ops = [];
  return {
    ...inner,
    ops,
    async appendRound(runId, record) {
      const toolUseIds = (record?.messages ?? [])
        .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
        .filter((block) => block?.type === "tool_result")
        .map((block) => block.tool_use_id)
        .filter((id) => typeof id === "string");
      if (toolUseIds.length > 0) ops.push({ kind: "ledger", toolUseIds });
      return inner.appendRound(runId, record);
    },
    // issue #1274（阶段 3-a-2）：正文行换到 `messages` 通道 ⇒ **执行证据也换道**。本格钉的是
    // 「结果正文入账的**顺序**」，不是它落在哪个容器 ⇒ 取证点从「只包 `appendRound`」扩成
    // 「轮通道 + messages 通道」：两条腿各自把带 `tool_result` 的行记进**同一条** `ops` 序列，
    // 于是「先落结果行、后落别的持久写」那条不变量照原样钉得住（容器换了，序没换）。
    async appendMessage(runId, record) {
      const toolUseIds = (Array.isArray(record?.message?.content) ? record.message.content : [])
        .filter((block) => block?.type === "tool_result")
        .map((block) => block.tool_use_id)
        .filter((id) => typeof id === "string");
      if (toolUseIds.length > 0) ops.push({ kind: "ledger", toolUseIds });
      return inner.appendMessage(runId, record);
    },
    async appendRecoveryRow(runId, record) {
      // issue #1273：引擎不再写 `tool-executed` 恢复行（执行证据即结果行）⇒ 不再统计 executed op。
      return inner.appendRecoveryRow(runId, record);
    },
  };
}

async function runToolBatch(ids, runId) {
  const store = createOrderRecordingStore();
  const provider = createFakeProvider([
    {
      content: ids.map((id) => ({ type: "tool_use", id, name: "work", input: {} })),
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  await runDirect({
    provider,
    initialUserMessage: "run tools",
    tools: [{ name: "work", inputSchema: { type: "object" } }],
    executeTool: async ({ id }) => `output-${String(id)}`,
    completion: false,
    maxRounds: 3,
    store,
    runId,
    config: { run: { completion: false } },
  });
  return store;
}

function assertResultRowsRecorded(store, ids) {
  // issue #1273：执行证据即「带结果正文的账本行」——引擎不再另写 `tool-executed` 恢复行。
  for (const id of ids) {
    const ledgerIndex = store.ops.findIndex(
      (op) => op.kind === "ledger" && op.toolUseIds.includes(id),
    );
    assert.ok(ledgerIndex >= 0,
      `${id} 必须有一条带结果的 appendRound（即执行证据；ops：${JSON.stringify(store.ops)}）`);
  }
}

test("#1273 写序：单个工具的结果账本行（执行证据）确实入账", async () => {
  const ids = ["t1"];
  const store = await runToolBatch(ids, "journal-order-838-single");
  assertResultRowsRecorded(store, ids);
});

test("#1273 写序：同批每个工具的结果账本行（执行证据）都各自入账", async () => {
  const ids = ["t1", "t2"];
  const store = await runToolBatch(ids, "journal-order-838-batch");
  assertResultRowsRecorded(store, ids);
});

// issue #1274 评审 P2#4：`appendMessage` 是**必需**方法（`validateTranscriptStore` 在
// `persistence:"required"` 下于循环开始前就拦），所以「缺能力回落」只服务**绕过装配校验手注 store**
// 那一格。本格钉的是那条腿的另一半：能力在**循环开始时在场**、跑中途掉了 ⇒ 那不是「宿主带不动」，
// 而是缺陷 ⇒ 正文照旧落一条（一行不丢）**并且**必须报 `message_channel_capability_lost`；
// 静默退回轮通道会让同一个 run 的账本出现两种形状而无人知晓。
test("#1274 P2#4 能力跑中途消失：正文仍落账 + 必须报 message_channel_capability_lost", async () => {
  const inner = createMemoryTranscriptStore();
  /** @type {any[]} */ const channelWrites = [];
  /** @type {any[]} */ const legacyMessageRows = [];
  /** @type {Array<{message: string, detail: any}>} */ const observerErrors = [];
  let capabilityDropped = false;
  /** @type {any} */ const store = {
    ...inner,
    async appendRound(runId, record) {
      if (record?.kind === "message") legacyMessageRows.push(record);
      return inner.appendRound(runId, record);
    },
    async appendMessage(runId, record) {
      channelWrites.push(record);
      const outcome = inner.appendMessage(runId, record);
      if (!capabilityDropped) {
        capabilityDropped = true;
        delete store.appendMessage;   // 第一次正文落账后，方法从这个 store 实例上消失
      }
      return outcome;
    },
  };

  const runId = "capability-lost-1274";
  const result = await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "tool_use", id: "a1", name: "work", input: {} }], stopReason: "tool_use" },
      { content: [{ type: "text", text: "final-body-after-capability-loss" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "go",
    tools: [{ name: "work", inputSchema: { type: "object" } }],
    executeTool: async () => "output-a1",
    completion: false,
    maxRounds: 3,
    store,
    config: { run: { runId } },
    onObserverError: (error, detail) => {
      observerErrors.push({ message: String(error?.message ?? error), detail });
    },
  });

  assert.equal(capabilityDropped, true, "本用例的前置：第一次正文必须真的走过 messages 通道");
  assert.ok(legacyMessageRows.length > 0,
    "能力掉了之后正文必须仍落一条（换道前后同一判据：模型看到过的一行，账本里必须有一行）");
  assert.ok(
    JSON.stringify(observerErrors).includes("message_channel_capability_lost"),
    `中途失去 appendMessage 是缺陷，必须报出来；实际观察者错误：${JSON.stringify(observerErrors)}`,
  );
  // 正文没丢：兜不住时这里读不到最后一轮正文（回落腿被删/被跳过就会红）
  const records = await inner.load(runId);
  const flat = JSON.stringify(records);
  assert.ok(flat.includes("final-body-after-capability-loss"),
    `掉能力之后的正文要能在 load() 里读到（记录数 ${records.length}）`);
  assert.ok(result, "run 本身不得因为能力掉了而终止");
});
