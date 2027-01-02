// @ts-check
// issue #1299（返工）：**真实可达**的形状 `stopReason: "end_turn"` + content 带 `tool_use` 时，
// 工具**从未派发**，run 以悬空 `tool_use` 收尾。
//
// 为什么上一版修的是死分支：`src/messages/openai-normalization.js#normalizeOpenAIStopReason` 把
// `finish_reason: "stop"` 映成 **`end_turn`**（`src/providers/openai.js` 与 `src/messages/canonical.js`
// 都走它）⇒ 内建适配器那条路 `stopReason === "stop"` **永不出现**，上一版补的
// `stopReason === "stop" && hasToolUse(content)` 根本不会被走到。真机/真适配器会给出的形状是
// **`end_turn` + `tool_use`**，它照样不进派发、照样以悬空 `tool_use` 收尾、账本里没有 `tool_result`。
//
// 修法：派发判据只看正文（`hasToolUse(content)`，另保留 `stopReason === "tool_use"` 那一支不退化），
// `shouldContinue` 同一口径。代码自己的意图早已写在 `isEndTurn` 那条注释里：
// 「tool_calls 轮即使报 stop 也是要调工具，不该 judge/wrapup」。
//
// 四格各钉一件事（缺一格就退回一个假绿）：
//   T1 钉派发本身：`end_turn` + tool_use ⇒ `executeTool` 真的被调用，**真** `tool_result` 喂回下一发。
//   T2 钉循环继续与不悬空：同一形状 ⇒ 轮数往前走，账本里每条 tool_use 都有对应 tool_result，
//      且不靠共享结清桩圆场（桩正文一条也不许出现）。
//   T3 钉不扩面：`end_turn` 且**无** tool_use 的普通结清路径逐字不变；标准 `tool_use` 形状照旧。
//   T4 钉 #1192 那格没被绕过：`max_tokens` + tool_use 仍是**整轮作废 + nudge**，不派发。
import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { NO_EVIDENCE_TOOL_RESULT_TEXT, PENDING_TOOL_RESULT_TEXT, UNPERSISTED_TOOL_RESULT_TEXT }
  from "../src/loop/pending-tool-result.js";

const TOOLS = [{ name: "exec", description: "run a command", inputSchema: { type: "object" } }];

/**
 * 真机形状（内建 OpenAI 适配器的产物）：`finish_reason: "stop"` 经 `normalizeOpenAIStopReason`
 * 变成 `end_turn`，而 content 里带着 `tool_use`。
 */
const endTurnWithToolUse = (id) => ({
  content: [
    { type: "text", text: "先跑一条命令。" },
    { type: "tool_use", id, name: "exec", input: { command: "ls" } },
  ],
  stopReason: "end_turn",
});
/** 上游自带 `"stop"`（宿主自带 provider 才可能给出；同样必须派发）。 */
const rawStopWithToolUse = (id) => ({ ...endTurnWithToolUse(id), stopReason: "stop" });
const toolUseRound = (id) => ({
  content: [{ type: "tool_use", id, name: "exec", input: { command: "ls" } }],
  stopReason: "tool_use",
});
const textRound = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });
const plainStopRound = (value) => ({ content: [{ type: "text", text: value }], stopReason: "stop" });
/** #1192 那一格：`max_tokens` 截断且已带 `tool_use` ⇒ 整轮作废，不许被派发抢走。 */
const maxTokensWithToolUse = (id) => ({
  content: [
    { type: "text", text: "我这就去查。" },
    { type: "tool_use", id, name: "exec", input: { command: "ls" } },
  ],
  stopReason: "max_tokens",
});

/** 把任意消息集合摊成块列表（请求侧是消息数组，账本侧是 `{round, seq, message}` 行）。 */
function blocksOf(messages) {
  return (messages ?? []).flatMap((entry) => {
    const message = entry?.message ?? entry;
    return Array.isArray(message?.content) ? message.content : [];
  });
}
const countType = (blocks, type) => blocks.filter((block) => block?.type === type).length;
const resultIdsOf = (blocks) => blocks.filter((b) => b?.type === "tool_result").map((b) => b.tool_use_id);
const useIdsOf = (blocks) => blocks.filter((b) => b?.type === "tool_use").map((b) => b.id);

async function run(label, script, options = {}) {
  /** @type {any[]} */
  const events = [];
  /** @type {any[]} */
  const executed = [];
  const provider = createFakeProvider(script);
  const store = createMemoryTranscriptStore();
  const runId = `loop-stop-with-tool-use-1299-${label}`;
  const result = await runDirect({
    provider,
    runId,
    initialUserMessage: "task",
    executeTool: async (call) => {
      executed.push(call);
      return "RESULT:ok";
    },
    tools: TOOLS,
    maxRounds: 2,
    store,
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
    ...options,
  });
  return { result, events, provider, executed, store, runId };
}

test("#1299 返工 T1 end_turn + tool_use ⇒ 工具被派发，真 tool_result 喂回下一发请求", async () => {
  const { provider, executed } = await run("t1", [
    endTurnWithToolUse("c1"),
    textRound("## 总结\n完成"),
  ]);

  assert.equal(executed.length, 1,
    "end_turn + tool_use 那一轮必须真的执行工具（修复前恒为 0：那条判据是死分支）");
  assert.equal(executed[0].id ?? executed[0].toolUseId ?? executed[0].name, "c1",
    `执行的就是那条调用，实测 ${JSON.stringify(executed[0])}`);
  assert.equal(provider.requests.length, 2, "派发后必须发出下一发请求（修复前停在第一轮）");
  const results = blocksOf(provider.requests[1].messages).filter((b) => b?.type === "tool_result");
  assert.equal(results.length, 1, "下一发请求必须带着那条 tool_result");
  assert.equal(results[0].tool_use_id, "c1");
  assert.match(String(results[0].content), /RESULT:ok/u,
    "喂回的是**真结果**，不是共享结清桩替它编的那一句");
});

test("#1299 返工 T2 end_turn + tool_use ⇒ 循环继续，账本里不留悬空 tool_use、也不写结清桩", async () => {
  const { result, events, store, runId } = await run("t2", [
    endTurnWithToolUse("c1"),
    textRound("## 总结\n完成"),
  ]);

  assert.equal(result.rounds, 2, "轮数必须往前走（修复前停在第 1 轮）");
  assert.equal(events.filter((event) => event.type === "tool_use").length, 1);
  assert.equal(events.filter((event) => event.type === "tool_result").length, 1,
    "必须有 tool_result 事件（修复前一条都没有）");

  const blocks = blocksOf(await store.loadMessages(runId));
  const toolUses = useIdsOf(blocks);
  assert.deepEqual(toolUses, ["c1"], "账本里应有那条 tool_use");
  assert.deepEqual(resultIdsOf(blocks), ["c1"],
    "每条 tool_use 都要有对应 tool_result（run 不得以悬空 tool_use 收尾）");
  // 尾巴真的不悬空：最后一条带正文的消息不是「assistant[tool_use] 没人接」。
  const tail = result.messages.at(-1);
  assert.ok(!useIdsOf(blocksOf([tail])).length,
    `收尾那条消息不许留悬空 tool_use，实测 ${JSON.stringify(tail)}`);
  // 派发才是正解：共享结清桩（三种正文）一条都不许多写。
  const dumped = JSON.stringify(result.messages);
  for (const stubText of [PENDING_TOOL_RESULT_TEXT, UNPERSISTED_TOOL_RESULT_TEXT, NO_EVIDENCE_TOOL_RESULT_TEXT]) {
    assert.ok(!dumped.includes(stubText), `不许出现结清桩正文：${stubText.slice(0, 40)}…`);
  }
});

test("#1299 返工 T3 不扩面：end_turn 无 tool_use 逐字不变、标准 tool_use 照旧、上游自带 stop 也派发", async () => {
  const plain = await run("t3-plain", [textRound("只是说完了")]);
  assert.equal(plain.executed.length, 0, "end_turn 且无 tool_use ⇒ 不该派发任何工具");
  assert.equal(plain.result.rounds, 1, "end_turn 且无 tool_use ⇒ 不该凭空多一轮");
  assert.equal(plain.provider.requests.length, 1, "普通结清路径仍是一发结束（语义未动）");
  assert.equal(plain.result.termination.reason, "end_turn", "终局仍由模型自己说完给出");

  const plainStop = await run("t3-stop", [plainStopRound("只是停一下")]);
  assert.equal(plainStop.executed.length, 0, "stop 且无 tool_use ⇒ 仍不派发");
  assert.equal(plainStop.provider.requests.length, 1, "无 tool_use 的 stop 不续轮（语义未动）");

  const rawStop = await run("t3-raw-stop", [
    rawStopWithToolUse("c7"),
    textRound("## 总结\n完成"),
  ]);
  assert.equal(rawStop.executed.length, 1, "上游自带 stop + tool_use 同样派发（判据只看正文）");

  const standard = await run("t3-standard", [
    toolUseRound("c9"),
    textRound("## 总结\n完成"),
  ]);
  assert.equal(standard.executed.length, 1, "标准 tool_use 形状照旧派发");
  assert.equal(standard.result.rounds, 2, "标准 tool_use 形状照旧续轮");
});

test("#1299 返工 T4 #1192 没被绕过：max_tokens + tool_use 仍是整轮作废 + nudge，不派发", async () => {
  const { events, executed, provider } = await run("t4", [
    maxTokensWithToolUse("c5"),
    textRound("## 总结\n完成"),
  ]);

  assert.equal(executed.length, 0, "max_tokens + tool_use 那一轮作废，工具不该被执行");
  assert.equal(events.filter((event) => event.type === "max_tokens_tool_use_dropped").length, 1,
    "整轮作废的事件必须还在（派发判据改了也不能把它绕过去）");
  assert.equal(provider.requests.length, 2, "作废后靠 nudge 续轮，仍发第二发");
  const firstRequestBlocks = blocksOf(provider.requests[1].messages);
  assert.deepEqual(useIdsOf(firstRequestBlocks), [],
    "作废那条 assistant 不许留在历史里（半截 tool_use 既不执行也不留档）");
});
