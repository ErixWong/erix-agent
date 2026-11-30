// issue #1029：预算最后一轮**不再撤工具面**，且「文本化的工具调用」不再被当终稿。
//
// 现象（真机 6 条 run，全部落在各自的有效预算边界 8/16/16/16/16/32 轮）：末轮交付物是一段
// DeepSeek 那族的 `<｜｜DSML｜｜…>` 标记文本，不是结论。链条有两环，缺一环都结不出这个果：
//   ① 引擎把最后一个预算轮的请求做成 `omitTools: true`（撤掉工具面），但模型**仍想调工具**
//      ⇒ 没有 `tools` 字段可走，它就把调用**写成文本**落进 `content`；
//   ② `hasFinalDraft()`（src/loop/termination.js）当时只看「正文非空 + `roundStopReason
//      === "end_turn"` + content 里没有 `tool_use` 块」⇒ 这段标记文本三条全过 ⇒ 引擎认为
//      已有终稿 ⇒ 强制收尾那一发**永远不发** ⇒ `finished/max_rounds_cap`，终稿就是那段标记。
//
// 于是两刀：M2 拆掉 ①（最后一轮保留工具面，收尾交给 `forceFinalIfNeeded` 那一发 `tools: []`，
// 且它不计入轮预算）；M1 给 ② 补一条判据（正文命中 `textualizedToolCallField` ⇒ 不算终稿）。
//
// 四格各钉一件事（缺一格就退回一个假绿）：
//   T1 钉 ①：最后一轮的请求**照旧带工具面**（非空数组），只有强制收尾那一发是 `tools: []`
//      —— 这一格**只能由 M2 变绿**：把 `omitTools: isFinalBudgetRound` 加回去它就红
//         （那一发的 `request.tools` 会被整个不写 ⇒ `undefined`）。
//   T2 钉 ②：末轮吐 DSML ⇒ 强制收尾**真的发**，终稿是收尾那一发的自然语言而不是标记
//      —— 这一格**只能由 M1 变绿**：删掉 `hasFinalDraft()` 那条新判据它就红。
//   T3 成本红线：正常 run（末轮就是自然语言结论）**一发都不多花**。
//   T4 口径边界：标记只出现在 ``` 围栏里 ⇒ 沿用 #862 的 `stripCode` 口径**不算命中**，
//      仍是终稿、不发收尾（否则 T3 的成本面会被任何引用过标记的交付吃掉）。
//
// 夹具纪律：judge / reflection / finalGuard 全部不挂 ⇒ 除被断言的那几发外没有别的模型调用
// （与 test/loop-forced-final-by-state-475.test.js 同一口径）。`tools` 是**永久顶层面**
// （#527 之后没有嵌套家），所以直接写在 `runDirect({ tools: [...] })` 上。
import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// 真机样本里的竖线是 U+FF5C（全角），不是三个 ASCII `|` ⇒ 写成常量拼，免得肉眼数竖线数错。
const BAR = "\uFF5C";
const DSML_FINAL_TEXT = [
  `<${BAR}${BAR}DSML${BAR}${BAR}tool_calls>`,
  `<${BAR}${BAR}DSML${BAR}${BAR}invoke name="shell">`,
  `<${BAR}${BAR}DSML${BAR}${BAR}parameter name="command">ls -la<${BAR}${BAR}DSML${BAR}${BAR}parameter>`,
  `<${BAR}${BAR}DSML${BAR}${BAR}/invoke>`,
  `<${BAR}${BAR}DSML${BAR}${BAR}/tool_calls>`,
].join("\n");
// 断言用的那条特征（`src/loop/final-text-shape.js` 的 `DEFAULT_TOOLCALL_MARKERS` 第 1 条）。
const DSML_MARKER = `<${BAR}${BAR}DSML${BAR}${BAR}`;

/** 一个够用的工具面：T1 要量的是「这一发请求有没有把工具面递出去」，面必须非空才有意义。 */
const TOOLS = [{ name: "exec", description: "run a command", inputSchema: { type: "object" } }];

const toolRound = (id, command = "ls") => ({
  content: [{ type: "tool_use", id, name: "exec", input: { command } }],
  stopReason: "tool_use",
});
const textRound = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });

const FORCED_FINAL_TEXT = "【收尾终稿】改了 A/B，验证通过，仅剩提交动作。";

async function run(label, script) {
  const events = [];
  const provider = createFakeProvider(script);
  const result = await runDirect({
    provider,
    runId: `last-round-keeps-tools-1029-${label}`,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    tools: TOOLS,
    maxRounds: 2,
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });
  return { result, events, provider };
}

const toolNamesOf = (request) => request?.tools; // 撤工具面时这个键**根本不存在**（undefined）
const forcedFinalEvents = (events) => events.filter((event) => event.type === "forced_final");

test("#1029 T1 最后一个预算轮仍带工具面；只有强制收尾那一发是 tools: []", async () => {
  const { result, events, provider } = await run("t1", [
    toolRound("c1"),
    toolRound("c2", "pwd"), // 第 2 发 = 最后一个预算轮：今天它**照旧**看得见工具面
    textRound(FORCED_FINAL_TEXT), // 强制收尾那一发的答复
  ]);

  assert.equal(provider.requests.length, 3, "2 个预算轮 + 强制收尾一发");
  const lastBudgetRound = provider.requests[1];
  assert.ok(Array.isArray(toolNamesOf(lastBudgetRound)), "最后一轮的 tools 必须是数组（撤面时这个键不写 ⇒ undefined）");
  assert.ok(toolNamesOf(lastBudgetRound).length > 0, "最后一轮不得撤工具面：模型仍想调工具时才会把调用写成文本");
  assert.deepEqual(toolNamesOf(provider.requests[0]), toolNamesOf(lastBudgetRound),
    "最后一轮与前面的轮在工具面上**没有区别**（没有特例）");
  assert.deepEqual(toolNamesOf(provider.requests.at(-1)), [], "收尾那一发仍不得给工具面（结构上开不出新轮）");

  assert.equal(result.termination.reason, "max_rounds_cap");
  assert.equal(result.termination.forcedFinal, true);
  assert.equal(result.rounds, 2, "收尾不增加轮数");
  assert.equal(forcedFinalEvents(events).length, 1);
});

test("#1029 T2 末轮吐文本化的工具调用 ⇒ 强制收尾真的发，终稿不是那段标记", async () => {
  const { result, events, provider } = await run("t2", [
    toolRound("c1"),
    textRound(DSML_FINAL_TEXT), // 末轮：`end_turn` + 正文是文本化的工具调用（真机形状）
    textRound(FORCED_FINAL_TEXT),
  ]);

  assert.equal(provider.requests.length, 3,
    "标记不算终稿 ⇒ 必须补发收尾那一发（停在 2 发 = 标记又被当成结论收下了）");
  assert.equal(result.finalText, FORCED_FINAL_TEXT, "交付的是自然语言终稿，不是 DSML 标记");
  assert.ok(!result.finalText.includes(DSML_MARKER), "终稿里不得残留工具调用标记");
  assert.equal(result.finalTextShape, undefined,
    "收尾改写后的终稿不再是文本化工具调用 ⇒ #862 那个形状键应当缺席");
  assert.equal(result.termination.reason, "max_rounds_cap", "停机 reason 不被改写（本单只改「要不要补那一发」）");
  assert.equal(result.rounds, 2, "收尾不增加轮数，也不吃预算");
  assert.equal(forcedFinalEvents(events).length, 1);
});

test("#1029 T3 成本红线：末轮就是自然语言结论 ⇒ 一发都不多花（请求数 == 轮数）", async () => {
  const { result, events, provider } = await run("t3", [
    toolRound("c1"),
    textRound("这是模型自己写的终稿"),
    textRound("不该被消费"), // 排一发：被消费就说明新判据把正常终稿也误判成「不算终稿」了
  ]);

  assert.equal(provider.requests.length, 2, "正常收尾不得白问一发");
  assert.equal(provider.requests.length, result.rounds, "请求数 == 轮数：没有额外的收尾请求");
  assert.equal(result.finalText, "这是模型自己写的终稿", "终稿是模型自己那一份，不是收尾重写的");
  assert.equal(result.termination.forcedFinal, undefined, "有终稿 ⇒ 不该有强制收尾标记");
  assert.equal(forcedFinalEvents(events).length, 0);
  assert.ok(Array.isArray(toolNamesOf(provider.requests[1])) && toolNamesOf(provider.requests[1]).length > 0,
    "末轮保留工具面这件事本身不加任何一发请求");
});

test("#1029 T4 代码块里引用标记不算命中：沿用 stripCode 口径，不发收尾", async () => {
  const quoted = [
    "收尾说明：这次改动没有留下工具调用，下面这段只是**引用**那个标记的形状。",
    "```",
    DSML_FINAL_TEXT,
    "```",
    "以上。",
  ].join("\n");
  const { result, events, provider } = await run("t4", [
    toolRound("c1"),
    textRound(quoted),
    textRound("不该被消费"),
  ]);

  assert.ok(result.finalText.includes(DSML_MARKER), "前提：正文里**确实**出现了标记（只是被围栏包着）");
  assert.equal(provider.requests.length, 2, "围栏里的标记不算命中 ⇒ 仍是终稿，请求数不增加");
  assert.equal(result.finalText, quoted, "终稿是模型自己那一份（含围栏），不被收尾改写");
  assert.equal(result.finalTextShape, undefined, "同一份 stripCode 口径：代码块/行内代码里的引用不算形状命中");
  assert.equal(result.termination.forcedFinal, undefined);
  assert.equal(forcedFinalEvents(events).length, 0);
});
