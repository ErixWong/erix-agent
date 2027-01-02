// issue #394：结清尾部悬空 `tool_use` 的**共享实现**（`src/loop/pending-tool-result.js`）。
//
// 本文件钉两类事实：
//   ① 结构判据（静态）：造「`is_error` 收尾 `tool_result`」的构造点全仓只有一处、配对判据只有
//      一份（R1 的 grep 判据 + R5 的「两个注入点共用同一实现」）；
//   ② 行为（R5）：兄弟洞正面、入账形状、默认关的退出码面。
// 三条注入点的行为锚在别处：#394 的强制收尾在 `test/loop-forced-final-pending-tool-use.test.js`，
// 中途扩轮 / guard 补跑桥在 `test/loop-guard-extend.test.js`。
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { PENDING_TOOL_RESULT_TEXT } from "../src/loop/orchestrator.js";
import {
  answerPendingTailToolUses,
  buildSettlementStubFor,
  NO_EVIDENCE_TOOL_RESULT_TEXT,
  UNPERSISTED_TOOL_RESULT_TEXT,
} from "../src/loop/pending-tool-result.js";
import { runDirect } from "./helpers/run-direct.js";
import { pendingTrailingToolUses, validateMessages } from "../src/messages/rounds.js";
import { createFileTranscriptStore } from "../src/store/file.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const SHARED = "src/loop/pending-tool-result.js";

/** `src/` 下全部 `.js`（相对路径，正斜杠）。 */
function srcFiles(dir = "src", acc = []) {
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) srcFiles(rel, acc);
    else if (name.endsWith(".js")) acc.push(rel);
  }
  return acc;
}

const files = srcFiles().sort();
const textOf = (rel) => readFileSync(join(ROOT, rel), "utf8");

/** 去掉注释后的源码（静态判据只看**代码**：注释里提到一个符号名不算「又写了一份实现」）。
 *  只剥整行 `//` 与 `/* … *\/` 块，行尾注释留着——多算一处只会让判据更严，不会假绿。 */
const codeOf = (rel) => textOf(rel)
  .replace(/\/\*[\s\S]*?\*\//gu, "")
  .replace(/^\s*\/\/.*$/gmu, "");

test("#394 R1 结构判据：造「is_error 收尾 tool_result」的构造点都在共享实现", () => {
  // 正文常量的**定义**只有一处（`export const`，不是再导出）。
  const definitions = files.filter((rel) => (
    /export const PENDING_TOOL_RESULT_TEXT\s*=/u.test(textOf(rel))
  ));
  assert.deepEqual(definitions, [SHARED],
    "`PENDING_TOOL_RESULT_TEXT` 的定义点必须唯一（第二份正文就是第二份事实）");

  // 三种引擎自写正文都必须经共享模块的 `buildToolResultFact` 构造，不允许在别处手搭桩。
  const construction = /buildToolResultFact\(\{(?:[^{}]*)(?:PENDING|UNPERSISTED|NO_EVIDENCE)_TOOL_RESULT_TEXT(?:[^{}]*)\}\)/gu;
  const sites = [];
  for (const rel of files) {
    const hits = [...textOf(rel).matchAll(construction)];
    for (let index = 0; index < hits.length; index += 1) sites.push(rel);
  }
  assert.deepEqual(sites, [SHARED, SHARED],
    `两种结清桩正文都必须只在共享模块里构造，实测 ${JSON.stringify(sites)}`);
});

// ── R5-1 兄弟洞正面：`end_turn` + `tool_use` + guard 判 `revise` ⇒ 不再 reject，run 继续走 guard 流程 ──
// 形状：`stopReason:"end_turn"` 但 content 带 `tool_use`（`isEndTurn` 那条注释点名的非标准边界）。
// issue #1299（返工）改了这一形状的下半场：派发判据已改成「带 `tool_use` 就派发」（内建 OpenAI
// 适配器把 `finish_reason:stop` 映成 `end_turn` ⇒ 这就是真机可达的那一副），于是那一轮的工具**真的
// 被执行**、`tool_result` 真的跟上 ⇒ 尾部不再悬空、共享结清桩不需要跑。本格的**主题不变**：
// `finalGuard` 判 `revise` 时那条续跑消息是一个注入点，修前它在发请求之前就 `invalid_messages`
// 崩（栈在 `src/loop/provider-runner.js#callProvider`）——现在它既不该崩，也不该再靠桩圆场。
// 结清桩自己的行为面另有活发射点钉着：`test/loop-resume-ledger-crash-boundary.test.js`（#736
// 崩溃现场被宿主预写行盖住 ⇒ 尾部结清）与上面的 #838 单元格。
const endTurnWithToolUse = (id) => ({
  content: [
    { type: "text", text: "我先看一眼目录结构，然后" },
    { type: "tool_use", id, name: "noop", input: {} },
  ],
  stopReason: "end_turn",
});

const textTurn = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });

test("#838 尾部结清按执行证据选择话术，不把已执行调用说成从未执行", async () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "任务" }] },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "t1", name: "work", input: {} },
        { type: "tool_use", id: "t2", name: "work", input: {} },
      ],
    },
  ];

  assert.equal(await answerPendingTailToolUses(messages, {
    executedToolIds: new Set(["t1"]),
  }), true);
  const results = messages[2].content;
  assert.equal(results[0].content, UNPERSISTED_TOOL_RESULT_TEXT,
    "有执行证据的 t1 必须说结果不可用，而不是从未执行");
  assert.equal(results[1].content, NO_EVIDENCE_TOOL_RESULT_TEXT,
    "没有执行证据的 t2 必须说未知，不能断言从未执行");
  validateMessages(messages);
});

test("#838 C-a 有执行证据 ⇒ 结清桩正文是 UNPERSISTED", () => {
  const stub = buildSettlementStubFor("t1", { executed: true });
  assert.equal(stub.content, UNPERSISTED_TOOL_RESULT_TEXT);
});

test("#838 C-b 无执行证据 ⇒ 结清桩正文是 NO_EVIDENCE，且不等于 PENDING", () => {
  const stub = buildSettlementStubFor("t1", { executed: false });
  assert.equal(stub.content, NO_EVIDENCE_TOOL_RESULT_TEXT);
  assert.notEqual(stub.content, PENDING_TOOL_RESULT_TEXT);
});

// issue #1338：终局处那个「注入续跑消息」的口子原先用 `finalGuard` 判 revise 驱动；guard 已删
// ⇒ 现在由**交付物补齐轮**驱动（评审判 done + 判据不过 ⇒ 引擎抬轮预算并注入一条补齐指令）。
// 注入点本体 (`applyGovernorExtension`) 一字未动，换的只是踩到它的开关。
const JUDGE_DONE = {
  done: true,
  confidence: 0.95,
  reason: "任务已完成",
  evidence: "模型说写完了",
  direction: "on_track",
  directionReason: "在推进",
};
const judgeDoneProvider = () => createFakeProvider([0, 1].map(() => ({
  content: [{ type: "text", text: JSON.stringify(JUDGE_DONE) }],
  stopReason: "end_turn",
})));
const gapDriver = () => ({
  config: {
    run: {
      completion: false,
      reflection: { enabled: true, roundJudge: true, extensionStep: 2, maxExtensions: 2, maxRoundsCap: 8 },
    },
  },
  capabilities: {
    checks: { deliverables: [{ name: "missing-deliverable", check: () => false }] },
    ports: { judgeProvider: judgeDoneProvider() },
  },
});

test("#394 R5-1 兄弟洞：end_turn + 悬空 tool_use + 判据不过要续跑 ⇒ 不再 reject，续跑请求真的发出去了", async () => {
  const provider = createFakeProvider([
    endTurnWithToolUse("t1"),
    textTurn("收尾"),
    textTurn("再收尾"),
    textTurn("还没收"),
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "做点事",
    maxRounds: 3,
    executeTool: async () => "ok",
    ...gapDriver(),
  });

  // 核心：run 没有以 `failed / invalid_messages` 收场，而且续跑那一格真的走到了。
  assert.notEqual(result.termination.reason, "failed",
    `修前这里是 failed / invalid_messages，实得 ${JSON.stringify(result.termination)}`);
  assert.equal(result.verification.metrics.deliverable_gap_rounds, 1,
    "前置：补齐轮真的发生过（它就是那个续跑注入点，否则下面的断言都是空转）");
  assert.ok(provider.requests.length >= 2,
    `revise 之后必须**真的**再发一次请求（修前它在发出去之前就崩了），实测 ${provider.requests.length}`);
  // 历史合法：#1299 之后这条尾巴由**真执行**的 `tool_result` 接上（不再是结清桩），仍通过严格配对。
  assert.deepEqual(pendingTrailingToolUses(result.messages), []);
  validateMessages(result.messages);
  // 那条 `tool_use` 后面紧跟的必须是**真结果**（`executeTool` 的返回），而不是共享结清桩的正文：
  // 修前（`end_turn + tool_use` 不派发）这里是一条「引擎无从知道它跑没跑」的桩 ⇒ 本行红。
  const at = result.messages.findIndex((message) => Array.isArray(message.content)
    && message.content.some((block) => block?.type === "tool_use" && block.id === "t1"));
  assert.ok(at >= 0, "历史里必须有那条 tool_use");
  assert.equal(result.messages[at + 1]?.role, "user", "tool_use 后面必须紧跟 user 消息");
  assert.deepEqual(
    result.messages[at + 1].content.map((block) => block.tool_use_id),
    ["t1"],
    "紧跟的那条必须是指向 t1 的 tool_result（不是 revise 的控制文本）",
  );
  assert.match(String(result.messages[at + 1].content[0]?.content ?? ""), /^ok\b/u,
    "#1299：那条结果必须是工具真跑出来的正文（不再是结清桩替它圆场；允许引擎在后面拼预算提示）");
  assert.ok(!JSON.stringify(result.messages).includes(NO_EVIDENCE_TOOL_RESULT_TEXT),
    "尾部不悬空 ⇒ 共享结清桩一条也不许多写");
});

// ── R5-2 入账形状：`:control:` 记录 + `load()` 回来仍在 `tool_use` 之后（防 resume 复发）──────────
const messagesOf = (records) => records.flatMap((record) => record.messages ?? []);
const toolResultIds = (messages) => messages.flatMap((message) => (
  Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === "tool_result").map((block) => block.tool_use_id)
    : []
));
const rowsCarrying = (records, needle) => records.filter((record) => (
  JSON.stringify(record.messages ?? []).includes(needle)
));

/** 一个真 store + 一条**曾经**造悬空尾部的形状：`stopReason:"end_turn"` 但 content 带 `tool_use`。
 *  issue #1299（返工）之后这一形状**不再悬空**（带 `tool_use` 的轮一律派发 ⇒ 真 `tool_result` 跟上），
 *  所以本格钉的是一件事的两面：① guard 判 `revise` 时注入点仍不崩（主题未变）；② 派发判据修好后，
 *  账本里必须是**真结果**且**不多写结清桩**（修前写的是 `NO_EVIDENCE` 桩 + 一条 `:control:` 行 ⇒ 红）。
 *  ⚠ issue #1192：「`max_tokens` 截断 + `tool_use`」这条形状同样造不出悬空尾部（整轮作废）。
 *  结清桩自己的行为面由 `test/loop-resume-ledger-crash-boundary.test.js`（#736，resume 崩溃现场）钉。 */
async function settledPendingTail(store, runId) {
  const provider = createFakeProvider([
    endTurnWithToolUse("t1"),
    textTurn("收尾"),
    textTurn("再收尾"),
    textTurn("还没收"),
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "做点事",
    maxRounds: 3,
    executeTool: async () => "ok",
    store,
    runId,
    ...gapDriver(),
  });
  return { result, provider };
}

test("#394 R5-2 入账形状：end_turn+tool_use 派发后只有一条真 tool_result，且不再多写结清桩行", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "394-pending-tail-row";
  const { result } = await settledPendingTail(store, runId);
  assert.notEqual(result.termination.reason, "failed",
    `注入点必须走完而不报 invalid_messages（#394 修前这里是 failed），实得 ${JSON.stringify(result.termination)}`);
  assert.equal(result.verification.metrics.deliverable_gap_rounds, 1, "前提：补齐轮真的发生过（那一支就是注入点）");

  const records = await store.load(runId);
  // ① #1299：这一轮的工具真的跑了 ⇒ 账本里那条结果是**真结果**，不是结清桩正文。
  //    修前（不派发）实测是 1 行带 `NO_EVIDENCE` 桩、真结果 0 行 ⇒ 下面两行都红。
  const stubCarriers = rowsCarrying(records, NO_EVIDENCE_TOOL_RESULT_TEXT);
  assert.deepEqual(stubCarriers.map((record) => record.dedupKey), [],
    `尾部不悬空 ⇒ 不该有 :control: 结清桩行，实测 ${JSON.stringify(stubCarriers.map((record) => record.dedupKey))}`);
  const realResults = messagesOf(records).flatMap((message) => (
    Array.isArray(message?.content)
      ? message.content.filter((block) => block?.type === "tool_result"
        && String(block.content ?? "").startsWith("ok")
        && !String(block.content ?? "").startsWith("[erix]"))
      : []
  ));
  assert.equal(realResults.length, 1, `必须恰好一条真 tool_result，实测 ${realResults.length}`);
  // ② 双喂仍旧不许：全档指向 t1 的结果只能有一条。
  assert.deepEqual(toolResultIds(messagesOf(records)), ["t1"],
    `全档只能有一条指向 t1 的 tool_result，实测 ${JSON.stringify(toolResultIds(messagesOf(records)))}`);
  // 强制收尾那一路的入账口仍在（issue #1192 / #1299 之后它都造不出悬空尾部，但回调与行名一字未动）。
  assert.match(codeOf("src/loop/orchestrator.js"),
    /appendEngineMessagesToTranscript\(message, roundNumber, "forced-final-tool-result"\)/u,
    "强制收尾那一路的结清入账口（:control:forced-final-tool-result）必须还在");
});

test("#394 R5-2 load() 顺序（file store 真落盘）：tool_use 之后紧跟的就是那条结清结果，整份历史仍合法", async () => {
  const dir = await makeTmp("erix-394-pending-tail-");
  const store = createFileTranscriptStore({ dir });
  const runId = "394-pending-tail-file";
  const { result } = await settledPendingTail(store, runId);
  assert.notEqual(result.termination.reason, "failed");

  const folded = messagesOf(await store.load(runId));
  // 这一条才是「resume 不会复发」的判据：`load()` 折回来的顺序必须让 `validateMessages` 通过。
  validateMessages(folded);
  const at = folded.findIndex((message) => Array.isArray(message.content)
    && message.content.some((block) => block?.type === "tool_use" && block.id === "t1"));
  assert.ok(at >= 0, "折回来的历史里必须有那条 tool_use");
  assert.deepEqual(toolResultIds([folded[at + 1]]), ["t1"],
    "折回来之后紧跟 tool_use 的必须仍是那条结清结果（顺序被打散 = resume 时以同一句 invalid_messages 崩）");
});


// ── R5-3 结构判据：两个注入点共用同一实现（R1 那条 grep 判据的测试化）────────────────────
test("#394 R5-3 结构判据：结清动作只有一份实现，且两个注入点都调它", () => {
  // ① 统一配对判据只有一份定义，外部只允许 resume-manager 调用它；中段、请求视图和尾部都在共享模块内。
  const pairingDefinitions = files.filter((rel) => (
    /export function findUnpairedToolUseGroups\s*\(/u.test(codeOf(rel))
  ));
  assert.deepEqual(pairingDefinitions, [SHARED],
    `配对判据的定义点必须只有共享实现，实测 ${JSON.stringify(pairingDefinitions)}`);
  const pairingConsumers = files.filter((rel) => rel !== SHARED
    && codeOf(rel).includes("findUnpairedToolUseGroups"));
  assert.deepEqual(pairingConsumers, ["src/loop/resume-manager.js"],
    `共享配对判据的外部消费者只能是 resume-manager，实测 ${JSON.stringify(pairingConsumers)}`);

  // ② 结清动作的**实现**只有一处（`export async function`），调用点只有那两个注入点所在的两个文件。
  const implementations = files.filter((rel) => (
    /export async function answerPendingTailToolUses\s*\(/u.test(codeOf(rel))
  ));
  assert.deepEqual(implementations, [SHARED], "结清动作必须只有一份实现");
  const callers = files.filter((rel) => /await answerPendingTailToolUses\(/u.test(codeOf(rel)));
  assert.deepEqual(callers.sort(), ["src/loop/orchestrator.js", "src/loop/termination.js"],
    `调用点必须恰好是那两个注入点所在的文件，实测 ${JSON.stringify(callers)}`);

  // ③ 注入点一：强制收尾（termination.js）——结清必须发生在 push 指令**之前**。
  const terminationText = codeOf("src/loop/termination.js");
  const settleInTermination = terminationText.indexOf("await answerPendingTailToolUses(");
  const injectInTermination = terminationText.indexOf("ctx.messages.push(instruction)");
  assert.ok(settleInTermination >= 0, "强制收尾那一路必须调共享实现");
  assert.ok(injectInTermination >= 0, "锚点 ctx.messages.push(instruction) 必须还在（口径失效了）");
  assert.ok(settleInTermination < injectInTermination,
    "结清必须在【强制收尾】指令 push **之前**（放到之后就还是同一个非法消息序）");

  // ④ 注入点二：orchestrator 的两处（中途扩轮/交付物补齐轮共用的共享闭包 + resume 通告）。
  const orchestratorText = codeOf("src/loop/orchestrator.js");
  const calls = [...orchestratorText.matchAll(/await answerPendingTailToolUses\(/gu)]
    .map((match) => match.index);
  assert.ok(calls.length >= 2,
    `orchestrator 里必须有两处注入点调它（applyGovernorExtension + resume 通告），实测 ${calls.length}`);
  // 扩轮/补跑桥那一处：结清在「抬上限 + 注入续跑消息」之前。
  const extendAnchor = orchestratorText.indexOf("governorState.effectiveMaxRounds = Math.min(");
  assert.ok(extendAnchor >= 0, "锚点 governorState.effectiveMaxRounds = Math.min( 必须还在（口径失效了）");
  assert.ok(calls[0] < extendAnchor, "applyGovernorExtension 里的结清必须在扩轮落地之前");
  // resume 通告那一处（#1338：guard 判 revise 那条续跑消息随 guard 退役）：注入通告文本之前同样先结清。
  const noticeAnchor = orchestratorText.indexOf('await answerPendingTailToolUses(notice.round, "resume-notice-tool-result")');
  assert.ok(noticeAnchor >= 0,
    "锚点 await answerPendingTailToolUses(notice.round, \"resume-notice-tool-result\") 必须还在（口径失效了）");
  assert.ok(calls.includes(noticeAnchor),
    "resume 通告那一处必须是上面那些调用点之一（同一个实现，没有另写一份）");
});
