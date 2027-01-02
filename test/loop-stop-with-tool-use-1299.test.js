// @ts-check
// issue #1299：`stopReason: "stop"` 且 content 带 `tool_use` 时，工具**从未派发**。
//
// 现象：派发块的守卫是 `response?.stopReason === "tool_use"`，`shouldContinue` 同样只看
// `stopReason`。OpenAI 兼容侧存在「`finish_reason=stop` 但 content 带 tool_calls」的非标准形状
// （`src/loop/orchestrator.js` 的 `isEndTurn` 早已为此加了 `!hasToolUse(content)` 双保险，
// 派发侧与续轮判据却漏了）⇒ 那一轮既不执行工具，也不继续循环：run 以**悬空 tool_use** 收尾，
// 账本里没有对应 `tool_result`。
//
// 修法（最小）：派发判据与 `shouldContinue` 同步认 `hasToolUse(content)`，其它分支语义不变。
//
// 三格各钉一件事（缺一格就退回一个假绿）：
//   T1 钉派发本身：stop + tool_use ⇒ `executeTool` 真的被调用，`tool_result` 喂回下一发请求。
//   T2 钉循环继续与不悬空：同一形状 ⇒ 轮数往前走，且账本里每条 tool_use 都有 tool_result。
//   T3 钉不扩面：纯 stop（无 tool_use）仍不派发、不续轮；标准 `tool_use` 形状照旧工作。
import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";

const TOOLS = [{ name: "exec", description: "run a command", inputSchema: { type: "object" } }];

/** 非标准形状：provider 报 `stop`，content 里却带着 tool_use（真机/OpenAI 兼容边界）。 */
const stopWithToolUse = (id) => ({
  content: [
    { type: "text", text: "先跑一条命令。" },
    { type: "tool_use", id, name: "exec", input: { command: "ls" } },
  ],
  stopReason: "stop",
});
const toolUseRound = (id) => ({
  content: [{ type: "tool_use", id, name: "exec", input: { command: "ls" } }],
  stopReason: "tool_use",
});
const textRound = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });
const plainStopRound = (value) => ({ content: [{ type: "text", text: value }], stopReason: "stop" });

/** 把任意消息集合摊成块列表（请求侧是消息数组，账本侧是 `{round, seq, message}` 行）。 */
function blocksOf(messages) {
  return (messages ?? []).flatMap((entry) => {
    const message = entry?.message ?? entry;
    return Array.isArray(message?.content) ? message.content : [];
  });
}
const countType = (blocks, type) => blocks.filter((block) => block?.type === type).length;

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

test("#1299 T1 stop + tool_use ⇒ 工具被派发，tool_result 喂回下一发请求", async () => {
  const { provider, executed } = await run("t1", [
    stopWithToolUse("c1"),
    textRound("## 总结\n完成"),
  ]);

  assert.equal(executed.length, 1, "stop + tool_use 那一轮必须真的执行工具（修复前恒为 0）");
  assert.equal(provider.requests.length, 2, "派发后必须发出下一发请求（修复前停在第一轮）");
  const results = blocksOf(provider.requests[1].messages).filter((b) => b?.type === "tool_result");
  assert.equal(results.length, 1, "下一发请求必须带着那条 tool_result");
  assert.equal(results[0].tool_use_id, "c1");
});

test("#1299 T2 stop + tool_use ⇒ 循环继续，账本里不留悬空 tool_use", async () => {
  const { result, events, store, runId } = await run("t2", [
    stopWithToolUse("c1"),
    textRound("## 总结\n完成"),
  ]);

  assert.equal(result.rounds, 2, "轮数必须往前走（修复前停在第 1 轮）");
  assert.equal(events.filter((event) => event.type === "tool_use").length, 1);
  assert.equal(events.filter((event) => event.type === "tool_result").length, 1,
    "必须有 tool_result 事件（修复前一条都没有）");

  const blocks = blocksOf(await store.loadMessages(runId));
  const toolUses = countType(blocks, "tool_use");
  assert.ok(toolUses >= 1, "账本里应有那条 tool_use");
  assert.equal(countType(blocks, "tool_result"), toolUses,
    "每条 tool_use 都要有对应 tool_result（run 不得以悬空 tool_use 收尾）");
});

test("#1299 T3 不扩面：纯 stop 不派发、标准 tool_use 形状照旧", async () => {
  const plain = await run("t3-plain", [plainStopRound("只是停一下")]);
  assert.equal(plain.executed.length, 0, "stop 且无 tool_use ⇒ 不该派发任何工具");
  assert.equal(plain.result.rounds, 1, "stop 且无 tool_use ⇒ 不该凭空多一轮");
  assert.equal(plain.provider.requests.length, 1, "纯 stop 仍是一发结束（语义未动）");

  const standard = await run("t3-standard", [
    toolUseRound("c9"),
    textRound("## 总结\n完成"),
  ]);
  assert.equal(standard.executed.length, 1, "标准 tool_use 形状照旧派发");
  assert.equal(standard.result.rounds, 2, "标准 tool_use 形状照旧续轮");
});
