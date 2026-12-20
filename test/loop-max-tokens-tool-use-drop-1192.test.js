// issue #1192 —— `max_tokens` 截断且响应已带 `tool_use` 时，续写请求尾部悬空 `tool_calls` 被上游 400。
//
// 真机形状（长任务）：模型要 `writeFile` 写一份长报告，参数 JSON 被 `max_tokens` 切半
// （`finish_reason:"length"` → `stopReason:"max_tokens"`），引擎把它当「可续写」append 进
// `messages` 后又发一发 `allowPendingToolUse: true` 的续写请求 ⇒ 请求尾部是
// `assistant[tool_calls]` 后面**没有** `tool` 消息 ⇒ 上游 400
// `An assistant message with 'tool_calls' must be followed by tool messages responding to each
// 'tool_call_id'. (insufficient tool messages following tool_calls message)`，整个 run `failed`。
//
// 已拍板的处置（本单实现，方向不再改）：
//   1. **不进续写循环**：续写循环只在**纯文本**截断时进入（`while (… && !hasToolUse(content))`）；
//   2. 截断且带 `tool_use` ⇒ **这一轮作废**：整条 assistant 消息从 `messages` 弹出（`messageRounds`
//      一并清）、**不写它的消息行**（账本里不留 ⇒ resume 重建一致），不保留半截 `tool_calls`、
//      也不合成 `tool_result`；
//   3. 走既有 `nudge` 通道（`meta.source: "judge-control"`，不手写裸 user 消息）告诉模型
//      「哪个调用被截断且未执行 + 单次输出达到 `max_tokens=<实际值>` + 本轮作废 + 拆小批次重发」，
//      并带 `resetNoToolStreak: true`（不设会被 `decideRoundAction` 判 `no_tool` / `end_turn` 提前停机）；
//   4. 跨轮连续计数 `runLoopState.maxTokensToolUseStreak`：连续 3 次（`continuationLimit`）⇒
//      `continuationExhausted` ⇒ 既有 `continuation_exhausted` 终局；
//   5. 事实事件 `max_tokens_tool_use_dropped`（`round` / `runId?` / `droppedToolCalls` / `maxTokens`）。
//
// 五格（工单点名必测）：
//   ① 文本 + 半截 `writeFile` + `max_tokens`：出网请求没有尾部悬空 `tool_calls`、本轮 assistant 被丢弃、
//      下一轮收到带 `max_tokens` 数值的分批提示后恢复；
//   ② 仅 reasoning + 半截 `tool_use`：消息弹出、账本与 resume 重建一致；
//   ③ 首响纯文本 `max_tokens` → 续写第二发带 `tool_use` + `max_tokens` ⇒ 停续写转丢弃提示；
//   ④ 首轮 `hadToolUse === false` 时截断 ⇒ 不误判 `end_turn` 提前停机；
//   ⑤ 连续 2 次撞限第 3 次成功（恢复）vs 连续 3 次撞限（`continuation_exhausted` 收尾）。
//
// 评审返修补的两格（`#1193`）：
//   ⑥ 续写循环里 `compactBeforeRound` 换过 `messages`、尾部不再是 assistant ⇒ 续写那一发另建并 push
//     一条新 assistant；丢弃分支必须弹**它**（否则悬空 `tool_use` 留在内存历史里）；
//   ⑦ 只配 provider `maxTokens`（run/metadata 都没配）⇒ 事件与 nudge 文案仍带真实上限值。
//
// 零真实 LLM（脚本化 provider）、不写盘、不碰 `~/.erix`（store 用内存实现）。

import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider, withSummarizerReply } from "./helpers/fake-provider.js";
import { createMockFetch } from "./helpers/mock-fetch.js";
import { createOpenAIProvider } from "../src/providers/openai.js";
import { validateMessages } from "../src/messages/rounds.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";

const MAX_TOKENS = 2048;

const WRITE_TOOL = {
  name: "writeFile",
  description: "write a file",
  inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
};

const text = (value) => ({ type: "text", text: value });
const writeFileUse = (id, half = "# 报告\n## 一、概述\n（写到一半就被切") => ({
  type: "tool_use",
  id,
  name: "writeFile",
  input: { path: "report.md", content: half },
});

/** 被 `max_tokens` 截断且已带一个半截 `writeFile`（真机形状）。 */
const truncatedWriteTurn = (id, lead = "我把报告写进 report.md：") => ({
  content: [text(lead), writeFileUse(id)],
  stopReason: "max_tokens",
});

const textTurn = (value) => ({ content: [text(value)], stopReason: "end_turn" });

const blocksOf = (messages) => (messages ?? [])
  .flatMap((message) => (Array.isArray(message?.content) ? message.content : []));

const assistantTexts = (messages) => (messages ?? [])
  .filter((message) => message?.role === "assistant")
  .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .filter((block) => block?.type === "text")
  .map((block) => block.text);

const nudges = (messages) => (messages ?? [])
  .filter((message) => message?.role === "user" && message?.meta?.source === "judge-control")
  .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .filter((block) => block?.type === "text")
  .map((block) => block.text);

const droppedEvents = (events) => events.filter((event) => event.type === "max_tokens_tool_use_dropped");

/** 每次出网请求都必须是一份**合法**的历史：`tool_use` 后必有它的 `tool_result`，尾部不得悬空。 */
function assertRequestsArePaired(provider) {
  provider.requests.forEach((request, index) => {
    assert.doesNotThrow(
      () => validateMessages(request.messages),
      `第 ${index + 1} 发出网请求必须是合法历史（尾部悬空 tool_use 正是上游 400 的形状）：`
        + JSON.stringify(request.messages.at(-1)),
    );
    const tail = request.messages.at(-1);
    const dangling = tail?.role === "assistant"
      && blocksOf([tail]).some((block) => block?.type === "tool_use");
    assert.equal(dangling, false, `第 ${index + 1} 发出网请求的尾部不得是没结清的 assistant tool_use`);
  });
}

const baseOptions = (provider, events, extra = {}) => ({
  provider,
  seed: "把季度结果写成一份长报告",
  tools: [WRITE_TOOL],
  executeTool: async () => "ok",
  maxRounds: 4,
  config: { tuning: { maxTokens: MAX_TOKENS } },
  capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  ...extra,
});

// ── ① 文本 + 半截 `writeFile` + `max_tokens` ────────────────────────────────────────────────────
test("#1192 ① 文本 + 半截 writeFile 撞 max_tokens ⇒ 不出悬空 tool_calls、本轮丢弃、下一轮按 max_tokens 数值分批恢复", async () => {
  const events = [];
  const provider = createFakeProvider([truncatedWriteTurn("w1"), textTurn("已拆成三批写完了")]);
  const result = await runDirect(baseOptions(provider, events, { runId: "i1192-cell1" }));

  // ① 出网请求全部合法：没有任何一发请求尾部悬空 `tool_use`（上游 400 的形状）。
  assert.equal(provider.requests.length, 2, "1 次截断 + 1 次 nudge 之后的下一轮（没有续写那一发）");
  assertRequestsArePaired(provider);

  // ② 这一轮整条 assistant 被丢弃：它在 `messages` 里一个字都不留（半截正文也不留）。
  assert.deepEqual(
    blocksOf(result.messages).filter((block) => block?.type === "tool_use"),
    [],
    "被截断的 tool_use 不得留在历史里（不抢救、不合成 tool_result）",
  );
  assert.ok(
    !assistantTexts(result.messages).includes("我把报告写进 report.md："),
    "作废轮的半截正文也不保留（整条 assistant 消息弹出）",
  );
  assert.equal(result.finalText, "已拆成三批写完了", "恢复后由下一轮给出终稿");
  assert.deepEqual(result.termination, { reason: "end_turn" });

  // ③ 下一轮收到的是**既有 nudge 通道**的控制消息，写明了失败原因 + 实际上限 + 下次怎么做。
  const controlTexts = nudges(result.messages);
  assert.equal(controlTexts.length, 1, "必须恰好一条 judge-control nudge（不手写裸 user 消息）");
  assert.ok(controlTexts[0].includes("writeFile"), "必须点名被截断的工具调用（哪个工具）");
  assert.ok(controlTexts[0].includes(`max_tokens=${MAX_TOKENS}`),
    `必须写进**实际**的 max_tokens 数值，实得：${controlTexts[0]}`);
  assert.ok(/分批|拆小/.test(controlTexts[0]) && /1\/4/.test(controlTexts[0]),
    "必须要求拆小批次（并给出约 1/4 的量化口径）");
  assert.ok(/作废|不保留/.test(controlTexts[0]), "必须说清本轮作废、已输出内容不保留");
  // 模型真的看到了这条提示：第 2 发请求的尾部就是它。
  assert.ok(
    provider.requests[1].messages.some((message) => message?.meta?.source === "judge-control"),
    "下一轮请求必须带上那条 nudge",
  );

  // ④ 事实事件：带 round / runId / maxTokens / 被丢弃块。
  const dropped = droppedEvents(events);
  assert.equal(dropped.length, 1, `每一轮作废一条事实事件，实测 ${dropped.length}`);
  assert.equal(dropped[0].round, 1);
  assert.equal(dropped[0].runId, "i1192-cell1");
  assert.equal(dropped[0].maxTokens, MAX_TOKENS);
  assert.deepEqual(dropped[0].droppedToolCalls.map((block) => `${block.id}:${block.name}`), ["w1:writeFile"]);
});

// ── ② 仅 reasoning + 半截 `tool_use` ⇒ 消息弹出、resume 重建一致 ────────────────────────────────
test("#1192 ② 仅 reasoning + 半截 tool_use 撞 max_tokens ⇒ 整条弹出，账本与 resume 重建一致", async () => {
  const events = [];
  const store = createMemoryTranscriptStore();
  const runId = "i1192-cell2";
  const provider = createFakeProvider([
    {
      content: [
        { type: "reasoning", text: "先想清楚报告结构，然后一次写完" },
        writeFileUse("w2"),
      ],
      stopReason: "max_tokens",
    },
    textTurn("改成小批次写"),
  ]);
  const result = await runDirect(baseOptions(provider, events, { runId, store }));
  assertRequestsArePaired(provider);

  // 没有可见文本 ⇒ 整条 assistant 一样要弹出（不许留一条只有 reasoning + 半截 tool_use 的消息）。
  assert.deepEqual(blocksOf(result.messages).filter((b) => b?.type === "tool_use"), []);
  assert.deepEqual(
    blocksOf(result.messages).filter((b) => b?.type === "reasoning"),
    [],
    "reasoning 块随整条 assistant 一起弹出（本轮作废口径）",
  );

  // 账本侧同样没有它：折叠后的消息行里既没有 tool_use，也没有那条 reasoning。
  const rows = await store.loadRawRows(runId);
  const ledgerMessages = (await store.load(runId)).flatMap((record) => record.messages ?? []);
  assert.deepEqual(
    blocksOf(ledgerMessages).filter((block) => block?.type === "tool_use"),
    [],
    "账本里不得留这条被丢弃的 tool_use（否则 resume 会把它当历史复放）",
  );
  assert.deepEqual(
    blocksOf(ledgerMessages).filter((block) => block?.type === "reasoning"),
    [],
    "账本里不得留这条被丢弃的 reasoning",
  );
  assert.ok(
    !rows.some((row) => blocksOf(row.messages ?? []).some((block) => block?.type === "tool_use")),
    "原始行里也不得有（写点整段跳过了）",
  );

  // resume 重建一致：同账本再跑一次（恢复路径）不出错、拿到的仍是同一条合法历史。
  const resumedEvents = [];
  const resumeProvider = createFakeProvider([textTurn("恢复后收尾")]);
  const resumed = await runDirect(baseOptions(resumeProvider, resumedEvents, {
    runId,
    store,
    resume: true,
  }));
  assertRequestsArePaired(resumeProvider);
  assert.deepEqual(
    blocksOf(resumeProvider.requests[0].messages).filter((block) => block?.type === "tool_use"),
    [],
    "resume 的第一发请求里也不得有那条被丢弃的 tool_use",
  );
  assert.equal(resumed.finalText, "恢复后收尾");
});

// ── ③ 首响纯文本 `max_tokens` → 续写第二发带 `tool_use` + `max_tokens` ──────────────────────────
test("#1192 ③ 纯文本截断照旧续写；续写那一发带回 tool_use + max_tokens ⇒ 停续写、整轮作废转丢弃提示", async () => {
  const events = [];
  const provider = createFakeProvider([
    { content: [text("先写第一段：")], stopReason: "max_tokens" },
    { content: [text("接着写第二段。"), writeFileUse("w3")], stopReason: "max_tokens" },
    textTurn("这次分批写完了"),
  ]);
  const result = await runDirect(baseOptions(provider, events));

  // 续写真的发过一发（纯文本截断的行为一字不动）。
  assert.equal(provider.requests.length, 3, "1 次首发 + 1 次续写 + 1 次 nudge 之后的下一轮");
  assert.ok(
    blocksOf([provider.requests[1].messages.at(-1)]).some((block) => block?.type === "text" && block.text === "先写第一段："),
    "第 2 发必须是续写那一发（尾部是同一条 assistant 的半截正文）",
  );
  assertRequestsArePaired(provider);

  // 续写带回 `tool_use` ⇒ **停续写**（不再发第 3 发续写），整轮作废。
  assert.deepEqual(
    blocksOf(result.messages).filter((block) => block?.type === "tool_use"),
    [],
    "续写补出来的半截 tool_use 同样不得进历史",
  );
  assert.deepEqual(
    assistantTexts(result.messages).filter((value) => value.includes("先写第一段") || value.includes("接着写第二段")),
    [],
    "续写与首响的正文同属这一轮 ⇒ 一起作废（已输出内容不保留）",
  );
  const dropped = droppedEvents(events);
  assert.equal(dropped.length, 1);
  assert.deepEqual(dropped[0].droppedToolCalls.map((block) => `${block.id}:${block.name}`), ["w3:writeFile"]);
  assert.ok(nudges(result.messages)[0]?.includes(`max_tokens=${MAX_TOKENS}`));
  assert.equal(result.finalText, "这次分批写完了");
  assert.deepEqual(result.termination, { reason: "end_turn" });
});

// ── ④ 首轮 `hadToolUse === false` 时截断 ⇒ 不误判 `end_turn` 提前停机 ────────────────────────────
test("#1192 ④ 首轮就撞限（此前从来没调过工具）⇒ nudge 不许被 `decideRoundAction` 判成 end_turn/no_tool 提前停机", async () => {
  const events = [];
  const provider = createFakeProvider([
    { content: [writeFileUse("w4")], stopReason: "max_tokens" },
    textTurn("第二轮才收尾"),
  ]);
  const result = await runDirect(baseOptions(provider, events));

  assert.equal(result.rounds, 2,
    "作废轮之后必须**继续跑下一轮**（提前停机时这里是 1：那一轮没有工具调用、hadToolUse 缺省 false）");
  assert.equal(provider.requests.length, 2, "两轮两发（没有提前收尾，也没有续写那一发）");
  assert.equal(result.finalText, "第二轮才收尾", "终稿来自下一轮，不是作废轮的空正文");
  assert.deepEqual(result.termination, { reason: "end_turn" },
    "停机 reason 必须是自然收尾，而不是 no_tool / 因空正文误判的 end_turn");
  assert.equal(nudges(result.messages).length, 1, "走的仍是 judge-control nudge 通道");
  assertRequestsArePaired(provider);
});

// ── ⑤ 连续计数：2 次撞限第 3 次成功（恢复） vs 连续 3 次撞限（`continuation_exhausted`） ────────────
test("#1192 ⑤-a 连续 2 次撞限、第 3 轮成功 ⇒ 恢复（计数随正常轮清零）", async () => {
  const events = [];
  const provider = createFakeProvider([
    truncatedWriteTurn("w5a"),
    truncatedWriteTurn("w5b"),
    textTurn("第三次终于写完了"),
  ]);
  const result = await runDirect(baseOptions(provider, events, { maxRounds: 5 }));

  assert.equal(provider.requests.length, 3, "3 轮 3 发（撞限那两轮都不续写）");
  assertRequestsArePaired(provider);
  assert.deepEqual(droppedEvents(events).map((event) => event.round), [1, 2]);
  assert.equal(result.rounds, 3);
  assert.equal(result.finalText, "第三次终于写完了");
  assert.deepEqual(result.termination, { reason: "end_turn" },
    "连续计数在正常轮清零 ⇒ 没到 3 次，不得收成 continuation_exhausted");
});

test("#1192 ⑤-b 连续 3 次撞限 ⇒ 落既有 continuation_exhausted 终局（不再多发一发）", async () => {
  const events = [];
  const provider = createFakeProvider([
    truncatedWriteTurn("w6a"),
    truncatedWriteTurn("w6b"),
    truncatedWriteTurn("w6c"),
    textTurn("收尾结论"), // 强制收尾那一发的答复（不是第 4 轮）
  ]);
  const result = await runDirect(baseOptions(provider, events, { maxRounds: 6 }));

  assert.equal(result.termination.reason, "continuation_exhausted",
    `连续 3 次撞限必须落 continuation_exhausted，实得 ${JSON.stringify(result.termination)}`);
  assert.equal(result.termination.forcedFinal, true,
    "既有的强制收尾桥必须接通（`extendAfterGuard` / `deliverableGapAfterStop` 那一族）");
  assert.equal(result.rounds, 3, "撞限当场收尾：不得再开第 4 轮");
  assert.equal(provider.requests.length, 4, "3 轮 + 强制收尾那一发（它不是新的一轮）");
  assert.deepEqual(provider.requests[3].tools, [], "强制收尾那一发不给工具面（结构上开不出新轮）");
  assert.equal(result.finalText, "收尾结论", "终稿是收尾那一发给的，不是作废轮里被丢掉的半截");
  assert.deepEqual(droppedEvents(events).map((event) => event.round), [1, 2, 3]);
  assertRequestsArePaired(provider);
  assert.deepEqual(
    blocksOf(result.messages).filter((block) => block?.type === "tool_use"),
    [],
    "三次作废之后历史里依然一条 tool_use 都不留",
  );
});

/**
 * 评审阻塞项的夹具：一次**把本轮那条还在飞的 assistant 也折掉**的压缩——压缩后 `messages` 被整体
 * 替换、尾部不再是 assistant（真 fold-llm 有「工作集地板」保住最后一轮，所以今天不会自然吞掉它；
 * 这里显式造出评审描述的那个状态：`compactBeforeRound` 换过 `messages`，续写那一发发现尾部不是
 * assistant ⇒ 另建并 push 一条新的 assistant）。
 */
function swallowingCompactionStrategy() {
  const base = createFoldStatisticalStrategy();
  return {
    name: base.name,
    shouldCompact: (messages, budgetTokens) => base.shouldCompact(messages, budgetTokens),
    async compact(messages, callOptions) {
      const tail = messages.at(-1);
      const withoutInFlightAssistant = tail?.role === "assistant" ? messages.slice(0, -1) : messages;
      const out = await base.compact(withoutInFlightAssistant, callOptions);
      return {
        ...out,
        messages: [
          ...(out.messages ?? withoutInFlightAssistant),
          { role: "user", content: [text("[压缩] 早期轮已折叠：本轮被折进摘要的那段正文不再单独保留")] },
        ],
      };
    },
  };
}

// ── ⑥ 续写循环里压缩把 `messages` 整体替换掉 ⇒ 续写另建的那条 assistant 也必须被弹出 ─────────────
// 评审阻塞项：丢弃分支以前只拿外层那条 `assistantMessage` 做身份比较，而压缩把 `messages` 换过一遍
// 之后尾部不再是它 ⇒ 比较失败 ⇒ 续写新建的 assistant 留在 `messages` 里，带着半截 `tool_use`。
test("#1192 ⑥ 续写循环里触发压缩（messages 被替换、尾部不再是 assistant）+ 续写带回 tool_use + max_tokens ⇒ 新 assistant 被弹出、无悬空 tool_calls", async () => {
  const events = [];
  const store = createMemoryTranscriptStore();
  const runId = "i1192-cell6";
  const provider = withSummarizerReply(createFakeProvider([
    { content: [text("先写第一段：")], stopReason: "max_tokens" },
    { content: [text("接着写第二段。"), writeFileUse("w7")], stopReason: "max_tokens" },
    textTurn("这次分批写完了"),
  ]));
  const result = await runDirect(baseOptions(provider, events, {
    runId,
    store,
    config: { tuning: { maxTokens: MAX_TOKENS }, folding: { context: { budgetTokens: 5, keepRounds: 1 } } },
    capabilities: {
      hooks: { onEvent: (event) => events.push(event) },
      ports: { strategy: swallowingCompactionStrategy() },
    },
  }));

  // 前置：压缩真的发生过，且它把「本轮那条还在飞的 assistant」也换掉了（尾部不再是 assistant）
  // ⇒ 续写那一发只能另建并 push 一条新的 assistant——这正是评审指出的那条路。
  assert.ok(events.some((event) => event.type === "compaction"),
    "续写循环里必须真的跑过一次压缩（否则本格没覆盖到被替换的 `messages`）");
  assert.equal(provider.requests.length, 3, "1 次首发 + 1 次续写 + 1 次 nudge 之后的下一轮");
  assertRequestsArePaired(provider);
  assert.ok(
    blocksOf([provider.requests[1].messages.at(-1)]).every((block) => block?.type !== "tool_use"),
    "续写那一发的出网请求不得带悬空 `tool_calls`",
  );

  // 核心断言：续写新建的那条 assistant 被弹出——它带的是半截 `tool_use`，留下就是悬空工具调用。
  assert.deepEqual(
    blocksOf(result.messages).filter((block) => block?.type === "tool_use"),
    [],
    "续写轮新建的 assistant 里的 tool_use 不得留在内存历史里（下一轮会 invalid_messages）",
  );
  assert.deepEqual(
    assistantTexts(result.messages).filter((value) => value.includes("先写第一段") || value.includes("接着写第二段")),
    [],
    "首响与续写正文同属这一轮 ⇒ 一起作废",
  );

  // 事件侧：仍然只发一条作废事件，载荷点名被丢弃的块。
  const dropped = droppedEvents(events);
  assert.equal(dropped.length, 1, `每一轮作废一条事实事件，实测 ${dropped.length}`);
  assert.deepEqual(dropped[0].droppedToolCalls.map((block) => `${block.id}:${block.name}`), ["w7:writeFile"]);
  assert.ok(nudges(result.messages)[0]?.includes(`max_tokens=${MAX_TOKENS}`));

  // 内存与账本一致：账本里也不得出现这条 tool_use / 这段被作废的正文。
  const ledgerMessages = (await store.load(runId)).flatMap((record) => record.messages ?? []);
  assert.deepEqual(
    blocksOf(ledgerMessages).filter((block) => block?.type === "tool_use"),
    [],
    "账本里不得留这条被丢弃的 tool_use",
  );
  assert.deepEqual(
    assistantTexts(ledgerMessages).filter((value) => value.includes("先写第一段") || value.includes("接着写第二段")),
    [],
    "账本里也不得留作废轮的半截正文（与内存一致）",
  );

  assert.equal(result.finalText, "这次分批写完了");
  assert.deepEqual(result.termination, { reason: "end_turn" });
});

// ── ⑦ 回退完整：只配 provider `maxTokens`（run 的 `maxTokens` 与元数据都没配）也能拿到真实上限 ────
test("#1192 ⑦ 只配 provider `maxTokens` ⇒ provider 返回对象暴露它、事件与 nudge 文案仍带真实数值", async () => {
  const providerMaxTokens = 1024;
  const fetchImpl = createMockFetch([
    {
      json: {
        choices: [{
          message: {
            role: "assistant",
            content: "我把报告写进 report.md：",
            tool_calls: [{
              id: "w8",
              type: "function",
              function: { name: "writeFile", arguments: "{\"path\":\"report.md\",\"content\":\"# 报告" },
            }],
          },
          finish_reason: "length",
        }],
      },
    },
    { json: { choices: [{ message: { role: "assistant", content: "已拆成三批写完" }, finish_reason: "stop" }] } },
  ]);
  const provider = createOpenAIProvider({
    endpoint: "https://api.example.test/v1",
    apiKey: "test-key",
    model: "test-model",
    maxTokens: providerMaxTokens,
    // 评审 nit：**故意不配** `contextWindowTokens` / `maxOutputTokens` —— `modelMetadataFor` 不会把
    // 只带 `maxTokens` 的 provider 选成 `metadata`（`src/loop/budget.js:58-62`），所以这一格钉的是
    // 「最后一格回退直接读 provider 自己」。
    fetchImpl,
  });
  assert.equal(provider.maxTokens, providerMaxTokens,
    "provider 返回对象必须暴露 `maxTokens`（payload 的 `defaults.maxTokens` 就是它）");

  const events = [];
  const result = await runDirect({
    provider,
    seed: "把季度结果写成一份长报告",
    tools: [WRITE_TOOL],
    executeTool: async () => "ok",
    maxRounds: 4,
    // 注意：**不**传 `config.tuning.maxTokens`，也不传 `modelMetadata.maxOutputTokens`。
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });

  const dropped = droppedEvents(events);
  assert.equal(dropped.length, 1, `每一轮作废一条事实事件，实测 ${dropped.length}`);
  assert.equal(dropped[0].maxTokens, providerMaxTokens,
    "事件载荷里的实际上限必须回退到 provider 的 `maxTokens`，而不是缺席或另一个数");
  assert.ok(nudges(result.messages)[0]?.includes(`max_tokens=${providerMaxTokens}`),
    `nudge 文案必须写进真实的 max_tokens 数值，实得：${nudges(result.messages)[0]}`);
  assert.equal(result.finalText, "已拆成三批写完");
});
