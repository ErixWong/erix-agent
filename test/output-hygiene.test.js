// ADR-015 Phase 2：输出卫生进引擎（超限只留桩）
// issue #1266（D2 / P9 拍板）：「超限全量入档」已收——全文归档通道（旧轮记录上的那一个键）被删，
// 超限尾部当场丢弃。本文件现在钉的是「落盘读回只有桩 + 开头片段，全文无处可取」。
import test from "node:test";
import assert from "node:assert/strict";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect, withSeed } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { NO_RERUN_JUDGE_CLAUSE, NO_RERUN_RERUN_CLAUSE } from "../src/loop/aggregate-budget.js";

const BIG_TAIL = "UNIQUE_TAIL_MARKER_ADR015_尾部证据";
/** 已删的全文归档通道键：引擎不再写、也没人读（反向证就钉在这一格上）。 */
const RETIRED_ARCHIVE_KEY = "toolOutputs";
/** 钉住「没有任何一条记录带已删的全文归档键」（`load()` 折叠视图与 `loadRawRows()` 原始行都查）。 */
async function assertArchiveChannelGone(store, runId, label) {
  for (const [channel, rows] of [
    ["load", await store.load(runId)],
    ["loadRawRows", await store.loadRawRows(runId)],
  ]) {
    for (const row of rows) {
      assert.equal(row?.[RETIRED_ARCHIVE_KEY], undefined,
        `${label}：${channel} 的 round ${String(row?.round)} 行仍带已删的 ${RETIRED_ARCHIVE_KEY} 键`);
    }
  }
}
function bigOutput() {
  const lines = [];
  for (let index = 0; index < 600; index += 1) lines.push(`line-${index}: fillertext`);
  lines.push(BIG_TAIL);
  return lines.join("\n");
}

test("oversized tool result: context gets a stub, and the ledger keeps ONLY the stub (full text not retained, #1266)", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "call-1", name: "big", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const hostCalls = [];
  const result = await runDirect({
    provider,
    initialUserMessage: "run big tool",
    executeTool: async (options) => {
      hostCalls.push(options.name);
      return options.name === "big" ? bigOutput() : "unused";
    },
    store,
    runId: "hygiene-1",
    completion: false,
  });

  // 1. 上下文视图 = stub，不含尾部原文
  const stubResult = result.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "call-1");
  assert.match(String(stubResult?.content), /完整输出不再保留/);
  // 桩仍然报出原文长度（体量账没丢，丢的是全文）。
  assert.ok(String(stubResult?.content).includes(`共 ${bigOutput().length} 字符）`),
    `桩没报出原文长度：${String(stubResult?.content).slice(-240)}`);
  // issue #746（S2）：本夹具没给任何笔记工具（`runDirect` 的 `tools` 缺省），所以桩必须走**重读**
  // 那一支，而不是硬写「先 note_list 再 note_read」。note-first 那一支由
  // `test/prompt-note-evidence-746.test.js` 用真工具面 + 真账本钉住。
  assert.equal(
    /note_/u.test(String(stubResult?.content)),
    false,
    `无笔记工具面 ⇒ 逐条超限桩里不许出现 note_*（现文：${String(stubResult?.content)}）`,
  );
  assert.match(String(stubResult?.content), /重读源文件|只读方式复核/u);
  assert.doesNotMatch(String(stubResult?.content), new RegExp(BIG_TAIL));

  // 2. issue #1266（D2）：全文归档通道已删 ⇒ 落盘读回**只有桩 + 开头片段**：
  //    · 没有任何记录带已删的归档键（折叠视图与原始行两个通道都查）；
  //    · 尾部原文在整本账本里一次都不出现（「超限全文不保留」的正向证据）。
  const records = await store.load("hygiene-1");
  const round1 = records.find((record) => record.round === 1);
  assert.ok(round1 !== undefined, "轮 1 记录必须存在");
  await assertArchiveChannelGone(store, "hygiene-1", "超限输出");
  const ledgerBytes = JSON.stringify(await store.loadRawRows("hygiene-1"));
  assert.equal(ledgerBytes.includes(BIG_TAIL), false,
    "全文不保留：尾部标记不许在账本任何一行里出现");
  // 账本里的那一份就是「开头 + 桩」：与模型看到的那一份逐字相同（没有第二份全文）。
  const ledgerBlock = (round1?.messages ?? [])
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "call-1");
  assert.ok(ledgerBlock !== undefined, "轮 1 记录里必须能找到 call-1 的 tool_result");
  assert.deepEqual(ledgerBlock.content, stubResult?.content,
    "账本里的 tool_result 应当逐字等于模型看到的那一份（开头 + 桩）");

  // 3. host only executes the declared tool; nothing beyond the stub reaches the ledger.
  assert.deepEqual(hostCalls, ["big"]);
});

test("outputHygiene: false keeps full content in context (opt-out)", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "call-1", name: "big", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "x",
    executeTool: async () => bigOutput(),
    store,
    runId: "hygiene-off",
    outputHygiene: false,
    completion: false,
  });
  const toolResult = result.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "call-1");
  assert.match(String(toolResult?.content), new RegExp(BIG_TAIL));
  const records = await store.load("hygiene-off");
  assert.equal(records.find((record) => record.round === 1)?.[RETIRED_ARCHIVE_KEY], undefined);
  // 关掉卫生时同样不存在全文归档通道（旧世界这里会写 toolOutputs）。
  await assertArchiveChannelGone(store, "hygiene-off", "卫生关闭");
});

test("custom limit: outputHygiene { limit } lowers the threshold", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "call-1", name: "mid", input: {} }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "x",
    executeTool: async () => "x".repeat(5000),
    store,
    runId: "hygiene-limit",
    outputHygiene: { limit: 100 },
    completion: false,
  });
  const toolResult = result.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "call-1");
  assert.match(String(toolResult?.content), /完整输出不再保留/);
  assert.ok(String(toolResult?.content).includes("共 5000 字符）"),
    `自定义阈值下桩仍要说清原文长度：${String(toolResult?.content).slice(-200)}`);
  assert.ok(String(toolResult?.content).length < 500);
});

test("outputHygiene validation: bad shapes are TypeErrors; store-less is loud when explicit", async () => {
  const base = {
    provider: createFakeProvider([]),
    initialUserMessage: "x",
    executeTool: async () => "unused",
  };
  await assert.rejects(
    runToolLoop(withSeed({ ...base, outputHygiene: "on" })),
    /outputHygiene must be false or an object/,
  );
  await assert.rejects(
    runToolLoop(withSeed({ ...base, outputHygiene: { limit: -1 } })),
    /outputHygiene\.limit must be a positive integer/,
  );
  await assert.rejects(
    runToolLoop(withSeed({ ...base, outputHygiene: { limit: 4096 } })),
    /outputHygiene requires a transcript store/,
  );
});

test("outputHygiene default limit scales with the host context window (issue #32)", async (t) => {
  const runOnce = async ({ runId, outputs, ...options }) => {
    const store = createMemoryTranscriptStore();
    let call = 0;
    const provider = createFakeProvider([
      ...outputs.map((output, index) => ({
        content: [{ type: "tool_use", id: `call-${index + 1}`, name: `tool-${index + 1}`, input: {} }],
        stopReason: "tool_use",
      })),
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]);
    const result = await runDirect({
      provider,
      initialUserMessage: "run tools",
      executeTool: async () => {
        call += 1;
        return outputs[call - 1];
      },
      store,
      runId,
      completion: false,
      ...options,
    });
    const stubFor = (id) => String(result.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block) => block?.type === "tool_result" && block.tool_use_id === id)?.content);
    const records = await store.load(runId);
    // issue #1266（D2）：不论阈值怎么算，全文归档通道都不存在。
    await assertArchiveChannelGone(store, runId, runId);
    return { stubFor, round1: records.find((record) => record.round === 1) };
  };

  await t.test("no contextWindowTokens keeps the 4096 default", async () => {
    const { stubFor, round1 } = await runOnce({ runId: "hygiene-window-none", outputs: ["n".repeat(5000)] });
    const stub = stubFor("call-1");
    assert.ok(stub.startsWith("n".repeat(4096)), "阈值应为 4096");
    assert.ok(!stub.startsWith("n".repeat(4097)), "阈值不应大于 4096");
    assert.match(stub, /完整输出不再保留/);
    // 旧世界这一格读 round record 的归档全文（长度 5000）；现在只有「开头 4096 + 桩」，
    // 桩里那句「共 5000 字符」就是体量账。
    assert.ok(stub.includes("共 5000 字符）"), `桩没报出原文长度：${stub.slice(-200)}`);
  });

  await t.test("contextWindowTokens 131072 → 19660 (15% 窗口)", async () => {
    const { stubFor, round1 } = await runOnce({
      runId: "hygiene-window-131k",
      outputs: ["a".repeat(20000), "b".repeat(5000)],
      config: { metadata: { modelMetadata: { contextWindowTokens: 131072 } } },
    });
    const big = stubFor("call-1");
    assert.ok(big.startsWith("a".repeat(19660)), "阈值应为 floor(0.15 * 131072) = 19660");
    assert.ok(!big.startsWith("a".repeat(19661)), "阈值不应大于 19660");
    assert.match(big, /完整输出不再保留/);
    assert.ok(big.includes("共 20000 字符）"), `桩没报出原文长度：${big.slice(-200)}`);
    // 5000 字符在 4096 默认下会被截断，但窗口缩放后应原样保留
    const mid = stubFor("call-2");
    assert.equal(mid.length, 5000);
    assert.doesNotMatch(mid, /完整输出不再保留/);
  });

  await t.test("an explicit outputHygiene.limit always wins over the window", async () => {
    const { stubFor, round1 } = await runOnce({
      runId: "hygiene-window-explicit",
      outputs: ["c".repeat(5000)],
      config: { metadata: { modelMetadata: { contextWindowTokens: 131072 } } },
      outputHygiene: { limit: 100 },
    });
    const stub = stubFor("call-1");
    assert.ok(stub.startsWith("c".repeat(100)));
    assert.ok(!stub.startsWith("c".repeat(101)));
    assert.match(stub, /完整输出不再保留/);
    assert.ok(stub.includes("共 5000 字符）"), `桩没报出原文长度：${stub.slice(-200)}`);
  });

  await t.test("the window-derived limit is clamped to [8192, 100000]", async () => {
    // 小窗口：0.15 * 32768 = 4915 → 下限 8192（比 15% 更宽）
    const small = await runOnce({
      runId: "hygiene-window-clamp-min",
      outputs: ["d".repeat(9000)],
      config: { metadata: { modelMetadata: { contextWindowTokens: 32768 } } },
    });
    const smallStub = small.stubFor("call-1");
    assert.ok(smallStub.startsWith("d".repeat(8192)), "阈值应为 8192（下限），而非 4915");
    assert.ok(!smallStub.startsWith("d".repeat(8193)));
    // 大窗口：0.15 * 2000000 = 300000 → 上限 100000
    const large = await runOnce({
      runId: "hygiene-window-clamp-max",
      outputs: ["e".repeat(100001)],
      config: { metadata: { modelMetadata: { contextWindowTokens: 2000000 } } },
    });
    const largeStub = large.stubFor("call-1");
    assert.ok(largeStub.startsWith("e".repeat(100000)), "阈值应为 100000（上限），而非 300000");
    assert.ok(!largeStub.startsWith("e".repeat(100001)));
  });
});

test("archive stub warns about side effects of the truncated command", async () => {
  const store = createMemoryTranscriptStore();
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "call-1", name: "exec", input: { command: "deploy" } }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "run deploy",
    executeTool: async () => bigOutput(),
    store,
    runId: "hygiene-side-effects",
    completion: false,
  });
  const stub = String(result.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "call-1")?.content);
  // issue #746（S2）：同上——本 run 面上没有笔记工具，桩必须说重读而不是命令去查不存在的工具。
  assert.equal(/note_/u.test(stub), false, `无笔记工具面 ⇒ 桩里不许出现 note_*（现文：${stub}）`);
  assert.match(stub, /重读源文件|只读方式复核/u);
  // issue #32：补副作用提示——不得仅凭截断输出判成败，也不得为重跑补全而重复副作用命令
  assert.ok(stub.includes(NO_RERUN_JUDGE_CLAUSE));
  assert.ok(stub.includes(NO_RERUN_RERUN_CLAUSE));
  // issue #1338：`findings` 协议已删 ⇒ 桩里不许再引导「省略 findings 声明」。
  assert.equal(/findings/u.test(stub), false, `桩不许再提 findings（现文：${stub}）`);
});

// 载体已退役（#838 S2）：runSnapshot 的全文归档副本不再存在；结果正文未进入账本时无从恢复，
// 因此不再断言崩溃后还能从 checkpoint 取回完整输出。
// issue #1266（D2）：轮记录上的全文归档键同批删除——现在连「落盘后才丢」都不存在，
// 超限尾部在执行当场就被丢弃，账本里只有开头片段 + 桩。
