// issue #406 B2-b：让**引擎内联那条**收尾归一化改调统一入口（`normalizeWrapupText`
// → `normalizeModelJson`），并把公开入口 `normalizeWrapupWithLlm` 改成同一入口的薄壳。
//
// 本文件只钉「两条路径是不是同一个实现」与由此产生的可观察行为（全部假 provider，零真实 LLM）：
//   1. **先红的一格**：同一段原文，引擎内联请求与公开入口请求**逐字相同**（system + messages +
//      思考取值），且同一份归一化器回答在两条路径上得到**逐字相同**的信封（findings 被同一道
//      闸门判掉）。改前：内联那份自带一份提示词（含 taskBrief/轮数），公开入口是另一份 ⇒ 必红。
//   2. **闸门对原文判**：归一化器把 `http\.request` 改写成 `http.request` 时，拿**修后/回答**文本
//      当 `source` 会放行；闸门闭包捕获的是 agent 原文，所以必须判掉。
//   3. **思考恒关**：两条路径的请求都带 `reasoning_effort:"none"`，且不自创别的开关。
//   4. **失败可见**：归一化器答非 JSON ⇒ 请求停在 1 条（开关就地关断），loop 不崩、终稿仍是
//      模型原文；公开入口返回 `null`。这是 B2-b 之前的既有事实，本单不顺手改语义。
//   5. **L1 命中就不发请求**：尾逗号 / 非法转义这两种以前会走 LLM 的形状，现在由确定性修复层
//      解析（值逐字保留），归一化器一次都不被调——统一入口的直接后果，钉住免得回退。

import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import {
  NORMALIZATION_REASONING_EFFORT,
  normalizeWrapupWithLlm,
} from "../src/reflection/wrapup.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const TOOL_ROUND = {
  content: [{ type: "tool_use", id: "work-1", name: "work", input: {} }],
  stopReason: "tool_use",
};

// issue #1338：归一化信封只剩 `{done, summary, output}`（`findings` 协议随 guard 一起删除）。
const NORMALIZED_REPLY = '{"done":true,"summary":"s","output":"TARGET=gold-417"}';

/**
 * 跑一个「工具轮 + 非 JSON 的 end_turn 轮」的最小现场，注入独立归一化 provider。
 * issue #1338 之前这里拿 `capabilities.hooks.finalGuard` 的载荷当「归一化之后的自报对象」的
 * 观察面；回调已删 ⇒ 现在用**引擎自己的终局**对拍：内联路径的信封 `output` 会替换终稿正文，
 * 所看的就是 `result.finalText`（公开入口那一侧看返回信封的 `output`）。
 */
async function runInlineNormalization({ text, reply, maxRounds = 3 }) {
  const provider = createFakeProvider([
    TOOL_ROUND,
    { content: [{ type: "text", text }], stopReason: "end_turn", times: 4 },
  ]);
  const normalizer = createFakeProvider([
    { content: [{ type: "text", text: reply }], times: 8 },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "工作",
    executeTool: async () => "ok",
    maxRounds,
    completion: { signals: [], maxNoToolRounds: 9 },
    reflection: {
      wrapupNormalize: true,
      roundJudge: false,
      judgeIntercept: false,
      judge: { provider: normalizer },
    },
  });
  return { result, provider, normalizer };
}

/** 公开入口那一侧：同一个假 evaluator 手法，把请求原样收下来。 */
async function runPublicEntry({ text, reply }) {
  const requests = [];
  const evaluator = {
    async chat(request) {
      requests.push(request);
      return { content: [{ type: "text", text: reply }] };
    },
  };
  const value = await normalizeWrapupWithLlm(text, evaluator);
  return { requests, value };
}

test("#406 B2-b 先红格：引擎内联与公开入口发出**同一份**归一化请求、得到**逐字相同**的信封", async () => {
  const text = "TARGET=gold-417";
  const { normalizer, result } = await runInlineNormalization({ text, reply: NORMALIZED_REPLY });
  const inlineRequest = normalizer.requests[0];
  assert.ok(inlineRequest, "内联路径必须真的发了一次归一化请求（否则后面的对拍是空转）");

  const { requests: publicRequests, value: publicValue } = await runPublicEntry({ text, reply: NORMALIZED_REPLY });
  const publicRequest = publicRequests[0];

  // ① 请求体逐字相同：提示词只有一份，形状示例、失败判词、原文都在同一处拼。
  //    `signal` 是 run 级对象，公开入口没有；除它之外整份请求必须 `deepEqual`。
  assert.deepEqual(
    {
      system: inlineRequest.system,
      messages: inlineRequest.messages,
      reasoning_effort: inlineRequest.reasoning_effort,
    },
    {
      system: publicRequest.system,
      messages: publicRequest.messages,
      reasoning_effort: publicRequest.reasoning_effort,
    },
    "两条路径必须发同一份提示词（改前：内联那份带 taskBrief/轮数，公开入口带 WRAPUP_NORMALIZATION_PROMPT）",
  );

  // ② 同一份回答在两条路径上得到逐字相同的信封：归一化器改写的值不在 agent 原文里，
  //    两道闸门（现已随 findings 协议删除）都许它过，但两条路径必须给出**同一个**结果。
  assert.deepEqual(publicValue, {
    done: true,
    summary: "s",
    output: "TARGET=gold-417",
  });
  // issue #1338：对拍面从 `finalGuard` 载荷换成引擎自己的终局——内联信封的 `output` 会替换
  // 终稿正文，所以它必须与公开入口返回信封的 `output` 逐字相同（两条路径同一个实现）。
  assert.equal(result.finalText, publicValue.output,
    "引擎内联路径采用的信封必须与公开入口返回的信封逐字同形（看它真的拿去改了终稿）");
});

// issue #1338：`findings` 协议随 guard 一起删除 ⇒ 闸门不再对 findings 记账（旧行为：返回
// `{ok:true, dropped:["api"]}`，因为 findings 的每个值必须逐字摘自 agent 原文）。
// 现在闸门只回答一件事：这份信封合不合形；`wrapupValue` 的输出恒为 `{done, summary, output}`，
// 归一化器多写的 findings（无论逐字还是改写）都不再被透传。
test("#406 B2-b 闸门：只判信封形状，findings 不再是判据对象（#127 → #1338）", async () => {
  // 动态导入：本格要钉的两个符号是 B2-b 新增的内部件；静态导入会让「改前先红」变成整文件
  // 导入失败（红的理由就不是「两条路径不是同一个实现」了）。
  const { wrapupGate, wrapupValue } = await import("../src/reflection/wrapup.js");
  // agent 原文里是带反斜杠的 `http\.request`（非法 JSON 转义，L1 会**加倍**反斜杠修好）。
  // 一条会「删反斜杠」的修复（jsonrepair 那类）会产出 `http.request`：原文里没有它。
  const original = String.raw`{"api":"http\.request"}`;
  const repaired = '{"api":"http.request"}';
  const gate = wrapupGate(original);

  const rewritten = { done: true, findings: { api: "http.request" } };
  const verbatim = { done: true, findings: { api: String.raw`http\.request` } };
  // 改写的值与逐字的值现在走同一条路：闸门不再逐值核原文，也不再报 `dropped`。
  assert.deepEqual(gate(rewritten, repaired), { ok: true }, "不再报 dropped：findings 不进判据");
  assert.deepEqual(gate(verbatim, repaired), { ok: true }, "逐字搬运也不再被单独记账");
  // 空串过去会被专门挡掉（`"".includes` 恒真）；现在它连判据都不进。
  assert.deepEqual(gate({ done: true, findings: { note: "" } }, repaired), { ok: true });

  // 输出面：恒为三格，findings 无论逐字还是凭空都不透传（「不写这个键」成了唯一行为）。
  assert.deepEqual(wrapupValue(rewritten, original), { done: true, summary: "", output: "" });
  assert.deepEqual(wrapupValue(verbatim, original), { done: true, summary: "", output: "" });
});

test("#406 B2-b 思考恒关：引擎内联与公开入口两条请求都透传 reasoning_effort:\"none\"", async () => {
  const text = "做完了";
  const { normalizer } = await runInlineNormalization({ text, reply: '{"done":false,"summary":"进展","output":""}' });
  const { requests } = await runPublicEntry({ text, reply: '{"done":true,"summary":"s","output":"o"}' });

  assert.equal(NORMALIZATION_REASONING_EFFORT, "none");
  for (const [label, request] of [
    ["引擎内联", normalizer.requests[0]],
    ["公开入口", requests[0]],
  ]) {
    assert.equal(request.reasoning_effort, "none", `${label}：归一化请求必须不思考`);
    assert.equal(Object.hasOwn(request, "thinking"), false, `${label}：不许自创第二种开关`);
    assert.equal(Object.hasOwn(request, "enable_thinking"), false, `${label}：不许自创第二种开关`);
  }
});

test("#406 B2-b 失败可见：归一化器答非 JSON ⇒ 请求停在 1 条、loop 不崩、终稿仍是模型原文", async () => {
  const text = "还在处理中";
  const { result, normalizer, provider } = await runInlineNormalization({
    text,
    reply: "这不是 JSON",
    maxRounds: 4,
  });

  // 既有事实（本单不改语义）：失败一次就把开关就地关断，后续 end_turn 轮不再烧 token。
  assert.equal(normalizer.requests.length, 1, "失败一次即关断 ⇒ 归一化请求停在 1 条（关断丢失则是 3 条）");
  assert.equal(provider.requests.length, 4, "关断只关归一化，loop 照常推进到 4 轮");
  assert.match(result.finalText, /还在处理中/, "归一化失败不许把终稿改成空或别的东西");

  // 公开入口这一侧同样是可观察的失败：返回 null（不是抛错，也不是一个空信封）。
  const requests = [];
  const value = await normalizeWrapupWithLlm(text, {
    async chat(request) {
      requests.push(request);
      return { content: [{ type: "text", text: "这不是 JSON" }] };
    },
  });
  assert.equal(requests.length, 1, "公开入口每次调用最多 1 个请求（失败不重试）");
  assert.equal(value, null);
});

test("#406 B2-b L1 命中就不发归一化请求：尾逗号 / 非法转义由确定性修复层解析，值逐字保留", async () => {
  // 尾逗号：旧内联路径 JSON.parse 失败 ⇒ 发一次 LLM 请求；统一入口的 L1 直接修好。
  const trailingComma = await runInlineNormalization({
    text: '{"done":true,"summary":"s","output":"o",}',
    reply: '{"done":false,"summary":"N","output":"N"}',
  });
  assert.equal(trailingComma.normalizer.requests.length, 0, "尾逗号是 L1 可修形状 ⇒ 不许再花一次请求");
  assert.equal(trailingComma.result.finalText, "o", "修好之后 done:true 的 output 照常替换终稿");

  // 非法转义：`invalid-escape` 是**加倍反斜杠**，解析出来的值逐字等于原文（不是删反斜杠）。
  const invalidEscape = await runInlineNormalization({
    text: String.raw`{"done":true,"summary":"s","output":"http\.request"}`,
    reply: '{"done":false,"summary":"N","output":"N"}',
  });
  assert.equal(invalidEscape.normalizer.requests.length, 0, "非法转义是 L1 可修形状 ⇒ 不许再花一次请求");
  assert.equal(invalidEscape.result.finalText, String.raw`http\.request`, "修的是结构字符，值的字节一个都不许动");
});
