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
