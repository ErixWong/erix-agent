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
// 六格各钉一件事（缺一格就退回一个假绿）：
//   T1 钉 ①：最后一轮的请求**照旧带工具面**（非空数组），只有强制收尾那一发是 `tools: []`
//      —— 这一格**只能由 M2 变绿**：把 `omitTools: isFinalBudgetRound` 加回去它就红
//         （那一发的 `request.tools` 会被整个不写 ⇒ `undefined`）。
//   T2 钉 ②：末轮吐 DSML ⇒ 强制收尾**真的发**，终稿是收尾那一发的自然语言而不是标记
//      —— 这一格**只能由 M1 变绿**：删掉 `hasFinalDraft()` 那条新判据它就红。
//   T3 成本红线：正常 run（末轮就是自然语言结论）**一发都不多花**。
//   T4 口径边界：标记只出现在 ``` 围栏里 ⇒ 沿用 #862 的 `stripCode` 口径**不算命中**，
//      仍是终稿、不发收尾（否则 T3 的成本面会被任何引用过标记的交付吃掉）。
//   T5 续写那一发：最后一个预算轮被 `max_tokens` 截断后续写，**续写请求本身**也带着工具面
//      —— 这一格钉的是「只在 `allowPendingToolUse` 续写那一处把工具面撤回去」这个缺口
//         （那一处如果加回 `omitTools`，T1–T4 全绿，只有本格红）。
//      ⚠ issue #1192：截断帧改成**纯文本**（带 `tool_use` 的截断帧现在整轮作废、不进续写循环，
//      那一发根本不会存在）；本格钉的仍是「续写请求也带工具面」，只是尾巴不再是悬空 `tool_use`。
//   T6 误伤路径：正文**裸写**工具调用标记（子串命中的已知误伤面）⇒ 确实会多花一收尾一发（
//      已知且接受的代价），但那一发的指令里带「保留已有结论」那句 ⇒ 它重述答案而不是覆盖答案。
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
/** 截断轮（`stopReason: "max_tokens"` + 半截正文，**没有** `tool_use`）：续写循环进得去的那种形状。
 *  issue #1192 之后带 `tool_use` 的截断帧不再进续写循环（那一轮整轮作废），所以本文件要看
 *  「续写那一发也带工具面」就必须用**纯文本**截断的帧。 */
const truncatedRound = (value) => ({
  content: [{ type: "text", text: value }],
  stopReason: "max_tokens",
});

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

// T5（评审必修 2）：`callProvider` 在「主请求」与「`allowPendingToolUse` 续写」两处分别构请求。
// 如果只在续写那一处把 `omitTools` 加回去，T1–T4 全绿（它们都看不到续写那一发的 `tools`）
// ⇒ 那是缺口。本格把续写请求从「请求序列」里**认出**再来一遍工具面断言：它是紧跟着的那一发，
// 尾部是那条**还没结清**的 assistant（半截正文 + `tool_use`）；而新开的轮尾部是 `tool_result`、
// 收尾那一发尾部是【强制收尾】的 user 文本。
test("#1029 T5 最后一个预算轮的续写那一发同样带工具面（只看主请求的测试抓不到这个缺口）", async () => {
  const HALF = "我先看一眼目录结构，然后";
  const { result, events, provider } = await run("t5", [
    toolRound("c1"),                 // 轮 1 主请求
    truncatedRound(HALF),            // 轮 2 = 最后一个预算轮的主请求：`max_tokens` 半截
    toolRound("c2", "pwd"),          // 轮 2 的**续写那一发**：模型仍然想调工具
    textRound(FORCED_FINAL_TEXT),    // 强制收尾那一发
  ]);

  assert.equal(provider.requests.length, 4, "2 个预算轮 + 1 发续写 + 1 发强制收尾");
  const roundTwoMain = provider.requests[1];
  const continuation = provider.requests[2];

  // 先钉住「requests[2] 确实是续写那一发」，否则下面那两条工具面断言可能在断另一个东西。
  assert.equal(continuation.messages.length, roundTwoMain.messages.length + 1,
    "续写只在同一条 assistant 上追加，不是新开一轮（新轮会先看到上一轮的 tool_result）");
  const tail = continuation.messages.at(-1);
  assert.equal(tail.role, "assistant", "续写请求的尾部是待续写的 assistant（不是 tool_result / 收尾指令）");
  assert.ok(tail.content.some((block) => block?.type === "text" && block.text === HALF),
    "续写请求把主请求那半截正文带了回去（确认它是同一个轮的续写）");
  assert.ok(!tail.content.some((block) => block?.type === "tool_use"),
    "#1192：续写只在纯文本截断时发生 ⇒ 尾部不得是悬空 `tool_use`（那正是上游 400 的形状）");

  assert.ok(Array.isArray(toolNamesOf(roundTwoMain)) && toolNamesOf(roundTwoMain).length > 0,
    "最后一个预算轮的主请求带工具面");
  assert.ok(Array.isArray(toolNamesOf(continuation)) && toolNamesOf(continuation).length > 0,
    "**续写那一发也带工具面**：同一个轮的续写不是特例，撤面就会把调用逼成文本（#1029 根因）");
  assert.deepEqual(toolNamesOf(provider.requests.at(-1)), [], "只有强制收尾那一发是 `tools: []`");

  assert.equal(result.termination.reason, "max_rounds_cap");
  assert.equal(result.termination.forcedFinal, true);
  assert.equal(result.rounds, 2, "续写与收尾都不增加轮数");
  assert.equal(result.finalText, FORCED_FINAL_TEXT);
  assert.equal(forcedFinalEvents(events).length, 1);
});

// T6（评审必修 1）：`textualizedToolCallField` 是**裸子串**判定，正文裸写 `<invoke>` 会误伤。
// 修法不是第二套判据，而是让误伤那一发**不丢内容**：收尾指令多一句「原样保留它再补齐」。
test("#1029 T6 正文裸写标记的误伤：多花一收尾一发（已知代价），但指令要求保留已有结论", async () => {
  const drafted = "XML 使用 <invoke> 元素，结论是 A";
  const restated = "重述：结论是 A（已保留原文）";
  const { result, events, provider } = await run("t6", [
    toolRound("c1"),
    textRound(drafted),   // 末轮：`end_turn` + 正文裸写了标记（不在围栏里）⇒ 子串命中
    textRound(restated),
  ]);

  assert.equal(provider.requests.length, 3,
    "误伤 ⇒ 确实补发一发收尾：这是子串口径**已知且接受**的代价（代价由「不丢内容」兑）");
  const instruction = provider.requests.at(-1).messages.at(-1);
  assert.equal(instruction.role, "user");
  assert.equal(instruction.meta?.source, "judge-control");
  const instructionText = instruction.content.map((block) => block?.text ?? "").join("");
  // issue #1127：夹具 brief 是拉丁的 `"task"` ⇒ 缺省 `"auto"` 判成英文，收尾指令现在是
  // 英文那套字面（「原样保留它再补齐」的中文对应句钉在 `test/control-text-1127.test.js`）。
  assert.match(instructionText, /keep it verbatim and complete it from there/u,
    "命中标记时收尾指令必须要求保留正文里已有的结论（重述答案，而不是覆盖答案）");
  assert.equal(result.finalText, restated, "交付的是收尾那一发的文本");
  assert.equal(result.rounds, 2, "误伤多花的是请求，不是轮预算");
  assert.equal(forcedFinalEvents(events).length, 1);
});
