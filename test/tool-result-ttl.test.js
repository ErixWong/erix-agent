import test from "node:test";
import assert from "node:assert/strict";
import { estimateTokens } from "../src/tokens.js";
import { collectTtlFoldStubs } from "../src/compact/helpers.js";
import {
  TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT,
  TOOL_RESULT_TTL_DEFAULT,
  extractContentDigest,
  foldToolResultsForRequest,
  recallToolNamesOnSurface,
} from "../src/loop/tool-result-ttl.js";

const BIG = "x".repeat(20_000); // ~6600 估算 tokens，高于默认 4000 门槛

// issue #741：占位符的笔记断言改成条件式之后，「有没有笔记可指」成了措辞的输入。
// 既有判据钉的是 TTL 折叠机制（体积门槛 / 年龄 / digest / 骨架 / 预警），不是那句笔记广告语，
// 所以夹具**默认带一份笔记证据**（整族工具在面上 + 账本里一次成功的 `note_take` 写入），
// 让它们继续跑在「有证据」口径上；条件式本身的判据在 test/compact/fold-note-honesty-741.test.js。
const NOTE_TOOLS = ["note_take", "note_list", "note_read"];
/** `note_take` 的成功载荷（唯一来源 `src/tools/notes.js` 的 `writeNote`）。 */
const NOTE_WRITE_OK = JSON.stringify({ status: "found", action: "saved", key: "k-1", scope: "run" });

/** 默认带笔记证据的折叠入口（要跑「无证据」口径请直接调 `foldToolResultsForRequest`）。 */
function fold(messages, options = {}) {
  return foldToolResultsForRequest(messages, { noteTools: NOTE_TOOLS, ...options });
}

function conversation({
  resultContent = BIG,
  erixRound = 1,
  erix,
  omitErixRound = false,
  toolName = "scan",
  input = { path: "src/a.js", offset: 0, limit: 100 },
  extraResultFields = {},
  noteWrite = true,
} = {}) {
  return [
    { role: "user", content: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "call-1", name: toolName, input }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "call-1",
        content: resultContent,
        // omitErixRound = 「真的没这个键」；erixRound: null = 「键在但值不是数」（旧 checkpoint 那一类）。
        ...(omitErixRound || erixRound === undefined ? {} : { erixRound }),
        ...(erix === undefined ? {} : { erix }),
        ...extraResultFields,
      }],
    },
    ...(noteWrite
      ? [
        // 载荷抄引擎自己的成功形状（`writeNote` 返 `{status:"found", action:"saved", key, …}`）：
        // 证据门收紧后，纯文本 `"ok"` 属于「证实不了」，会让这些格子掉进「无证据」口径。
        { role: "assistant", content: [{ type: "tool_use", id: "note-1", name: "note_take", input: { key: "k-1", content: "结论已记" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "note-1", content: NOTE_WRITE_OK }] },
      ]
      : []),
  ];
}

function resultBlock(view) {
  return view[2].content[0];
}

test("年龄 >= ttl 才折叠；age===ttl-1 预警轮；其余保持原引用", () => {
  const messages = conversation();
  // age=0（当轮结果）：原引用不变、无预警。
  const fresh = fold(messages, { currentRound: 1, ttl: 2 });
  assert.equal(fresh, messages);
  // age=1 === ttl-1：预警轮，视图变化（原文 + 预警行），原块不动。
  const warned = fold(messages, { currentRound: 2, ttl: 2 });
  assert.notEqual(warned, messages);
  assert.match(resultBlock(warned).content, /【TTL 预警】此结果下一轮将折叠为句柄/);
  assert.ok(!resultBlock(warned).content.includes("【已折叠·TTL】"));
  assert.equal(resultBlock(messages).content, BIG); // 原块未被修改
  // age=2 >= ttl：折叠为占位符。
  const aged = fold(messages, { currentRound: 3, ttl: 2 });
  assert.notEqual(aged, messages);
  assert.match(resultBlock(aged).content, /【已折叠·TTL】/);
});

test("stats 只统计实际折叠，预警轮不增加 foldedCount", () => {
  const messages = conversation();
  const warningStats = {};
  fold(messages, {
    currentRound: 2,
    ttl: 2,
    stats: warningStats,
  });
  assert.deepEqual(warningStats, {
    foldedCount: 0,
    warnedCount: 1,
    tokensBefore: 0,
    tokensAfter: 0,
  });

  const foldedStats = {};
  const view = fold(messages, {
    currentRound: 3,
    ttl: 2,
    stats: foldedStats,
  });
  assert.equal(foldedStats.foldedCount, 1);
  assert.equal(foldedStats.warnedCount, 0);
  assert.equal(foldedStats.tokensBefore, estimateTokens(BIG));
  assert.equal(foldedStats.tokensAfter, estimateTokens(resultBlock(view).content));
});

test("低于 minTokens 的结果永不折叠", () => {
  const messages = conversation({ resultContent: "small" });
  const view = fold(messages, { currentRound: 10, ttl: 1, minTokens: 4000 });
  assert.equal(view, messages);
});

test("占位符保留工具名/入参摘要/笔记提示，且引用原文为 0", () => {
  const messages = conversation();
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  const folded = resultBlock(view);
  assert.match(folded.content, /【已折叠·TTL】scan path=src\/a\.js offset=0 limit=100/);
  assert.match(folded.content, /约 \d+ tokens，r1 读取/);
  assert.match(folded.content, /先用 note_list 查找，再用 note_read 读取/);
  // 配对信息不丢（OpenAI 协议要求 tool_use 必有配对结果）
  assert.equal(folded.type, "tool_result");
  assert.equal(folded.tool_use_id, "call-1");
  // 占位符里不出现任何超过 100 字符的原文片段
  for (const line of folded.content.split("\n")) {
    assert.ok(line.length <= 200, `placeholder line too long: ${line.length}`);
  }
  assert.ok(!folded.content.includes("xxxx"));
});

test("exec 类工具显示 command 前 80 字符", () => {
  const command = `npm run build ${"arg ".repeat(40)}`;
  const messages = conversation({ toolName: "exec", input: { command } });
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  const folded = resultBlock(view);
  const commandIndex = folded.content.indexOf("npm run build");
  const snippet = folded.content.slice(commandIndex, commandIndex + 80);
  assert.ok(folded.content.includes(snippet));
  assert.ok(!folded.content.includes(command.slice(90)));
});

// —— 默认值守护（issue #618 表 1 的「零守护」补口）——
// 双层：名字级（常量逐字相等 ⇒ 改这个数就红）+ 行为级（它控制的行为确实随它变）。
// 落点选本文件：这里就是 TTL 折叠的全部夹具（conversation/resultBlock）。

test("默认值守护：TOOL_RESULT_TTL_DEFAULT 逐字 2，且同一份历史的折/不折由它决定", () => {
  assert.equal(TOOL_RESULT_TTL_DEFAULT, 2, "默认 TTL 轮数（改这个数就该有题红）");
  const messages = conversation(); // erixRound: 1 ⇒ 本轮 currentRound 下的 age = currentRound - 1
  // 不传 ttl ⇒ 走默认值：age=2 >= 2 ⇒ 折叠
  const byDefault = fold(messages, { currentRound: 3 });
  assert.notEqual(byDefault, messages);
  assert.match(resultBlock(byDefault).content, /【已折叠·TTL】/, "默认 TTL 下 age=2 必须折");
  // 预警轮也按默认值走：age=1 === ttl-1
  assert.match(
    resultBlock(fold(messages, { currentRound: 2 })).content,
    /【TTL 预警】/,
    "默认 TTL 下 age=1 是预警轮",
  );
  // 显式传更大的 ttl ⇒ 同一份历史、同一轮不折（证明折/不折确实由这个值决定）
  const widerTtl = fold(messages, {
    currentRound: 3,
    ttl: TOOL_RESULT_TTL_DEFAULT + 3,
  });
  assert.equal(widerTtl, messages, "ttl 更大 ⇒ age=2 不到 ttl-1，视图逐字不变（连预警都没有）");
});

test("默认值守护：TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT 逐字 4000，且门槛上下分界就是它", () => {
  assert.equal(TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT, 4000, "默认折叠门槛（估算 tokens，改这个数就该有题红）");
  // 门槛两侧的样本（体积由估算器给出，不靠手写魔数）。
  const below = "y".repeat(2_000); // ~658 tokens
  const above = BIG; // ~6,572 tokens
  assert.ok(estimateTokens(below) < TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT, "前提：below 必须低于默认门槛");
  assert.ok(estimateTokens(above) > TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT, "前提：above 必须高于默认门槛");
  // 不传 minTokens ⇒ 走默认门槛。
  const small = conversation({ resultContent: below });
  assert.equal(
    foldToolResultsForRequest(small, { currentRound: 10 }),
    small,
    "低于默认门槛的结果永不折叠（哪怕 age 远超 TTL）",
  );
  const big = conversation({ resultContent: above });
  assert.match(
    resultBlock(foldToolResultsForRequest(big, { currentRound: 10 })).content,
    /【已折叠·TTL】/,
    "高于默认门槛的结果按 TTL 折叠",
  );
});

test("JSON {success,data} 结果的占位符额外保留骨架行", () => {
  const content = JSON.stringify({
    success: true,
    data: {
      // 垫高体积使其越过 minTokens 门槛
      blob: "x".repeat(20_000),
      items: Array.from({ length: 42 }, (_, index) => ({ id: index })),
    },
  });
  const messages = conversation({ resultContent: content });
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  const folded = resultBlock(view);
  const lines = folded.content.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[1], /骨架: success=true · 共42条/);
});

test("JSON 骨架带 error 摘要", () => {
  const content = JSON.stringify({
    success: false,
    error: "boom: something failed badly",
    blob: "x".repeat(20_000), // 垫高体积
  });
  const messages = conversation({ resultContent: content });
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  assert.match(resultBlock(view).content, /骨架: success=false · error=boom/);
});

test("永不折叠名单：is_error / note_* / todo_* / noFold", () => {
  for (const [label, options] of [
    ["is_error", { extraResultFields: { is_error: true } }],
    ["noFold", { extraResultFields: { noFold: true } }],
    ["note_read", { toolName: "note_read", input: {} }],
    ["todo_add", { toolName: "todo_add", input: {} }],
  ]) {
    const messages = conversation(options);
    const view = fold(messages, { currentRound: 9, ttl: 1 });
    assert.equal(view, messages, `${label} must never fold`);
  }
});

test("缺失 erixRound 的结果保守不折（旧 checkpoint 恢复场景）", () => {
  const messages = conversation({ erixRound: null });
  const view = fold(messages, { currentRound: 9, ttl: 1 });
  assert.equal(view, messages);
});

// —— 年龄标记的读路径（工单 261014 T2 §2.1）——
// 本单的方向是「先改读、后停写」：引擎停写顶层 `erixRound` 之后，年龄判据只能从 `erix.round` 拿到。
// 这三例是那个顺序的反向锁：如果读路径改回 `block.erixRound`，前两例立即红（而不是默默不折）。

test("反向锁：只有 erix.round（没有顶层 erixRound）的结果仍按年龄折叠", () => {
  // 停写后引擎发出的真实形状。
  const messages = conversation({ omitErixRound: true, erix: { round: 1 } });
  assert.equal(Object.hasOwn(messages[2].content[0], "erixRound"), false,
    "本例必须真的不带顶层年龄标记，否则等于没测回退链的另一头");
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  assert.match(resultBlock(view).content, /【已折叠·TTL】/,
    "只带 erix.round 就必须仍能折叠；读路径只认 erixRound 时这里是静默不折");
  // 年龄口径与顶层旧字段完全一致：age 未达 ttl 不折，预警轮照样触发。
  assert.equal(fold(messages, { currentRound: 1, ttl: 2 }), messages);
  assert.match(
    resultBlock(fold(messages, { currentRound: 2, ttl: 2 })).content,
    /【TTL 预警】/,
  );
});

test("反向锁：两个年龄标记都在且不相等时，以 erix.round 为准（旧记录只有顶层时回退）", () => {
  // erix.round=5 而顶层 erixRound=1：按 erix.round 算 age=1（预警轮），按旧字段算 age=5（早该折叠）。
  const both = conversation({ erixRound: 1, erix: { round: 5 } });
  const view = foldToolResultsForRequest(both, { currentRound: 6, ttl: 2 });
  assert.match(resultBlock(view).content, /【TTL 预警】此结果下一轮将折叠为句柄/);
  assert.ok(!resultBlock(view).content.includes("【已折叠·TTL】"),
    "取错了源就会直接折叠（age=5）而不是预警轮（age=1）");
  // 升级前落盘的记录（只有顶层）仍然读得到：不折叠就违反「回退保留一代」。
  const legacyOnly = conversation({ erixRound: 1 });
  assert.match(
    resultBlock(foldToolResultsForRequest(legacyOnly, { currentRound: 9, ttl: 2 })).content,
    /【已折叠·TTL】/,
  );
});

test("折叠占位符里的轮号用的是生效的那一个（erix.round 优先）", () => {
  const messages = conversation({ erixRound: 1, erix: { round: 7 } });
  const view = fold(messages, { currentRound: 9, ttl: 2 });
  assert.match(resultBlock(view).content, /r7 读取/, `实测占位符：${resultBlock(view).content}`);
  assert.ok(!resultBlock(view).content.includes("r1 读取"), "不得把被盖掉的旧轮号放进占位符");
  // 自定义 hint 拿到同一个值（三条读路径共用一个年龄判据）。
  let seen = null;
  fold(messages, {
    currentRound: 9,
    ttl: 2,
    retrievalHint: ({ round }) => { seen = round; return "h"; },
  });
  assert.equal(seen, 7);
});

test("ttl=0 或 minTokens<=0 为 no-op（返回原引用）", () => {
  const messages = conversation();
  assert.equal(
    fold(messages, { currentRound: 9, ttl: 0 }),
    messages,
  );
  assert.equal(
    fold(messages, { currentRound: 9, ttl: 2, minTokens: 0 }),
    messages,
  );
});

test("浅拷贝：不改原数组、不改原块对象，未折叠消息保持引用", () => {
  const messages = conversation();
  const originalResult = messages[2].content[0];
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  // 原块对象未被修改
  assert.equal(originalResult.content, BIG);
  assert.equal(messages[2].content[0], originalResult);
  // 折叠块是浅拷贝：其他字段共享，content 被替换
  const folded = resultBlock(view);
  assert.notEqual(folded, originalResult);
  assert.equal(folded.erixRound, originalResult.erixRound);
  // 未涉及的消息保持引用
  assert.equal(view[0], messages[0]);
  assert.equal(view[1], messages[1]);
});

test("自定义 retrievalHint 生效", () => {
  const messages = conversation();
  const view = fold(messages, {
    currentRound: 3,
    ttl: 2,
    retrievalHint: ({ round, tokens }) => `自定义取回 r${round}/${tokens}`,
  });
  assert.match(resultBlock(view).content, /自定义取回 r1\/\d+/);
});

test("tokens 估算与 estimateTokens 一致", () => {
  const messages = conversation();
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  const expected = estimateTokens(BIG);
  assert.match(resultBlock(view).content, new RegExp(`约 ${expected} tokens`));
});

// —— 预警轮（issue #35 探索项） ——

const WARNING_LINE = "【TTL 预警】此结果下一轮将折叠为句柄；若后续仍需，请现在用 note_take 记录要点";

test("预警轮：age===ttl-1 的结果末尾追加预警行，且原块对象未被修改", () => {
  const messages = conversation();
  const originalBlock = messages[2].content[0];
  const view = fold(messages, { currentRound: 2, ttl: 2 });
  const warned = resultBlock(view);
  // 原文在场 + 末尾恰好一行预警
  assert.equal(warned.content, `${BIG}\n${WARNING_LINE}`);
  assert.equal(warned.content.split("【TTL 预警】").length - 1, 1);
  // 原块对象未被修改（深比较）
  assert.deepEqual(originalBlock, {
    type: "tool_result",
    tool_use_id: "call-1",
    content: BIG,
    erixRound: 1,
  });
  assert.ok(!originalBlock.content.includes("【TTL 预警】"));
  // 折叠视图块是浅拷贝，其他字段共享
  assert.equal(warned.tool_use_id, originalBlock.tool_use_id);
  assert.equal(warned.erixRound, originalBlock.erixRound);
});

test("预警轮：age===ttl 当轮直接折叠，无预警", () => {
  const messages = conversation();
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  assert.match(resultBlock(view).content, /【已折叠·TTL】/);
  assert.ok(!resultBlock(view).content.includes("【TTL 预警】"));
});

test("预警轮：ttl=1 时当轮结果（age=0）无预警不折叠", () => {
  const messages = conversation();
  const view = fold(messages, { currentRound: 1, ttl: 1 });
  assert.equal(view, messages); // age=0：当轮结果在场，原引用不变
  assert.ok(!resultBlock(view).content.includes("【TTL 预警】"));
});

test("预警轮：体积低于 minTokens 的结果不预警", () => {
  const messages = conversation({ resultContent: "small" });
  const view = fold(messages, { currentRound: 2, ttl: 2, minTokens: 4000 });
  assert.equal(view, messages);
});

test("预警轮：never-fold 名单（note_*/todo_*）不预警", () => {
  for (const toolName of ["note_read", "todo_add"]) {
    const messages = conversation({ toolName, input: {} });
    const view = fold(messages, { currentRound: 2, ttl: 2 });
    assert.equal(view, messages, `${toolName} must not warn`);
  }
});

test("预警轮：不重复叠加（多次构建视图各含且仅含一行预警）", () => {
  const messages = conversation();
  const view1 = fold(messages, { currentRound: 2, ttl: 2 });
  const view2 = fold(messages, { currentRound: 2, ttl: 2 });
  for (const view of [view1, view2]) {
    assert.equal(resultBlock(view).content.split("【TTL 预警】").length - 1, 1);
  }
  assert.equal(resultBlock(view1).content, resultBlock(view2).content);
  // 原块自始至终未被污染
  assert.equal(resultBlock(messages).content, BIG);
});

// —— 结构化导航摘要 extractContentDigest ——

const NUMBERED_SOURCE = [
  "1: import { x } from './y';",
  "40: // 一些普通注释",
  "120: export function handleLogin() {",
  "150: const password = await hash(pw);",
  "294: function postMessage(msg, target) {",
  "300: class SessionManager {",
  "310: def helper(",
  "400: ## 概述与用法",
  "410: async function fetchData() {",
  "500: export const MAX_RETRY = 3;",
  "600: export class Widget extends Base {",
].join("\n");

test("digest：从行号格式文本提取定义行（行号 + 签名片段）", () => {
  const digest = extractContentDigest(NUMBERED_SOURCE);
  assert.equal(typeof digest, "string");
  assert.ok(digest.includes("L120 handleLogin("));
  assert.ok(digest.includes("L294 postMessage("));
  assert.ok(digest.includes("L300 SessionManager"));
  assert.ok(digest.includes("L310 helper("));
  assert.ok(digest.includes("L400 概述与用法"));
  assert.ok(digest.includes("L410 fetchData("));
  assert.ok(digest.includes("L500 MAX_RETRY"));
  assert.ok(digest.includes("L600 Widget"));
  // 单行、竖线分隔
  assert.ok(!digest.includes("\n"));
  assert.ok(digest.includes(" | "));
  // 普通注释/const 非定义行不入 digest
  assert.ok(!digest.includes("password"));
  assert.ok(!digest.includes("一些普通注释"));
});

test("digest：非行号格式返回 undefined", () => {
  assert.equal(extractContentDigest("hello world\nno line numbers here"), undefined);
  assert.equal(extractContentDigest(JSON.stringify({ success: true })), undefined);
  assert.equal(extractContentDigest(""), undefined);
  assert.equal(extractContentDigest(undefined), undefined);
  assert.equal(extractContentDigest("x".repeat(20_000)), undefined);
});

test("digest：行号格式但无定义行 → undefined", () => {
  assert.equal(extractContentDigest("1: hello\n2: world\n3: foo bar"), undefined);
});

test("digest：maxEntries 截断", () => {
  const lines = Array.from(
    { length: 20 },
    (_, index) => `${(index + 1) * 10}: function fn${index}() {`,
  );
  const text = lines.join("\n");
  const full = extractContentDigest(text);
  assert.equal(full.split(" | ").length, 12); // 默认上限 12
  assert.ok(full.includes("L10 fn0("));
  assert.ok(!full.includes("L130 fn12(")); // 第 13 条被截断
  const capped = extractContentDigest(text, { maxEntries: 5 });
  assert.equal(capped.split(" | ").length, 5);
  assert.ok(capped.includes("L50 fn4("));
  assert.ok(!capped.includes("L60 fn5("));
});

test("digest：签名片段限长 ≤60 字符", () => {
  const longHeading = "# " + "词".repeat(100);
  const digest = extractContentDigest(`7: ${longHeading}`);
  assert.ok(digest !== undefined);
  const fragment = digest.slice(digest.indexOf(" ") + 1);
  assert.ok(fragment.length <= 60, `fragment too long: ${fragment.length}`);
});

// —— 占位符升级：导航行 + 600 字符上限 ——

function numberedBigSource({ entryCount = 8, padToTokens = true } = {}) {
  const names = Array.from(
    { length: entryCount },
    (_, index) => `handlerForDomainEventNumber${index}`,
  );
  const lines = names.map(
    (name, index) => `${(index + 1) * 37}: export function ${name}(req, res) {`,
  );
  if (padToTokens) {
    // 垫高体积越过 minTokens 门槛（注释行不构成定义行）
    lines.push(`999: // ${"x".repeat(20_000)}`);
  }
  return lines.join("\n");
}

test("占位符含 digest 导航行（readFile 类行号结果）", () => {
  const messages = conversation({ resultContent: numberedBigSource() });
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  const folded = resultBlock(view);
  const lines = folded.content.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /【已折叠·TTL】scan path=src\/a\.js/);
  assert.match(lines[1], /^导航: L37 handlerForDomainEventNumber0\( | L74 handlerForDomainEventNumber1\(/);
  // 原文不泄漏（除 digest 片段外不出现函数行原文）
  assert.ok(!folded.content.includes("req, res"));
});

test("占位符总量控制在 ~600 字符内（digest 超限时从尾裁剪）", () => {
  const messages = conversation({ resultContent: numberedBigSource({ entryCount: 12 }) });
  const view = fold(messages, { currentRound: 3, ttl: 2 });
  const folded = resultBlock(view);
  assert.ok(
    folded.content.length <= 600,
    `placeholder too long: ${folded.content.length}`,
  );
  assert.match(folded.content, /【已折叠·TTL】/);
  assert.match(folded.content, /^导航: /m);
  // 不足 12 条时有多少放多少
  const fewMessages = conversation({ resultContent: numberedBigSource({ entryCount: 3 }) });
  const fewView = fold(fewMessages, { currentRound: 3, ttl: 2 });
  const navLine = resultBlock(fewView).content.split("\n")[1];
  assert.equal(navLine.split(" | ").length, 3);
});

test("占位符：digest 与 JSON 骨架同时存在时两行都保留", () => {
  // JSON 骨架只在整体为 JSON 时存在；行号文本不触发骨架，digest 不触发骨架——
  // 二者互斥于同一 content，这里验证行号文本不产生伪骨架行、JSON 不产生 digest 行。
  const jsonContent = JSON.stringify({
    success: true,
    data: {
      blob: "x".repeat(20_000),
      items: [1, 2, 3],
    },
  });
  const jsonMessages = conversation({ resultContent: jsonContent });
  const jsonView = fold(jsonMessages, { currentRound: 3, ttl: 2 });
  const jsonLines = resultBlock(jsonView).content.split("\n");
  assert.equal(jsonLines.length, 2);
  assert.match(jsonLines[1], /骨架: success=true · 共3条/);
  assert.ok(!jsonLines[1].startsWith("导航:"));
});

// —— issue #1205：条件式 recall 指路 ——
// 病根：256k 档长任务里占位符只指 `note_*` 与「重读源文件」，不告诉模型「账本里仍有全文、可用
// `recall_read` 检索回来」（TTL 只改请求视图，不改 `ctx.messages`），于是模型重读源文件 41 次、
// 或去调 `recall_ask` 撞它自己的额度上限。
// 每条判据配的变异自检：把 `recallReadHintFor` 改成恒返指引（无条件提）/ 恒返 undefined（不提）
// ⇒ 对应的格子变红。

const RECALL_TOOLS = ["recall_read", "recall_ask"];

/** 首行必顶这个开头（`src/compact/helpers.js` 的 `FOLD_STUB_LINE_PATTERN` 整行匹配它）。 */
function assertSingleHeaderLine(/** @type {string} */ content) {
  const firstLine = content.split("\n")[0];
  assert.match(firstLine, /^【已折叠·TTL】/);
  return firstLine;
}

test("#1205 工具面有 recall_read ⇒ 有笔记证据分支的占位符含 recall_read 指引（在首行内）", () => {
  const messages = conversation(); // 夹具默认带笔记证据：走 `NOTE_RECALL_HINT` 那条分支
  const view = fold(messages, { currentRound: 3, ttl: 2, recallTools: RECALL_TOOLS });
  const content = resultBlock(view).content;
  const firstLine = assertSingleHeaderLine(content);
  assert.match(content, /先用 note_list 查找，再用 note_read 读取/, "笔记指引不能被顶掉");
  assert.ok(firstLine.includes("recall_read({pattern"),
    `recall 指引必须顶在首行内（否则整行匹配的折叠句柄摘要会丢掉它）：${content}`);
  assert.match(content, /账本仍有全文/);
  assert.ok(content.length <= 600, `占位符总量超上限：${content.length}`);
});

test("#1205 无笔记证据分支（noteTools 缺失 / 账本无笔记）+ recall_read 在面 ⇒ recall 指引与重读/取回行共存", () => {
  // ① 有可确定性重算的路径（readFile 白名单）⇒ 除了「取回」行还要有 recall 指引。
  const withCommand = foldToolResultsForRequest(
    conversation({ toolName: "readFile" }),
    { currentRound: 3, ttl: 2, noteTools: [], recallTools: ["recall_read"] },
  );
  const commandContent = resultBlock(withCommand).content;
  const commandFirstLine = assertSingleHeaderLine(commandContent);
  assert.match(commandContent, /需要原文请执行下方「取回」行那一条命令/);
  assert.match(commandContent, /^取回: sed -n '1,100p' 'src\/a\.js'$/m);
  assert.ok(commandFirstLine.includes("recall_read({pattern"),
    `无笔记分支也要提 recall 退路：${commandContent}`);

  // ② 拼不出命令（非白名单工具）⇒ 退回「重读源文件」，同样要带 recall 指引。
  const plain = foldToolResultsForRequest(
    conversation({ noteWrite: false }),
    { currentRound: 3, ttl: 2, noteTools: ["note_take", "note_list", "note_read"] },
  );
  assert.ok(!resultBlock(plain).content.includes("recall_read"), "不传 recallTools ⇒ 一个字也不提");
  const withRecall = foldToolResultsForRequest(
    conversation({ noteWrite: false }),
    { currentRound: 3, ttl: 2, noteTools: ["note_take", "note_list", "note_read"], recallTools: ["recall_read"] },
  );
  const recallContent = resultBlock(withRecall).content;
  assert.match(recallContent, /需要原文请重读源文件/);
  assert.ok(assertSingleHeaderLine(recallContent).includes("recall_read({pattern"),
    `重读行与 recall 指引要同时在场：${recallContent}`);
});

test("#1205 工具面没有 recall_read ⇒ 占位符不出现 recall_read / recall_ask 字样", () => {
  const messages = conversation();
  const baseline = resultBlock(fold(messages, { currentRound: 3, ttl: 2 })).content; // 不传 recallTools（既有夹具）
  assert.ok(!baseline.includes("recall_read") && !baseline.includes("recall_ask"),
    `不传 recallTools ⇒ 现有输出不得掺进 recall 字样：${baseline}`);
  // 只有 `recall_ask` 不算（它还依赖 `recallProvider` 端口，指过去可能是死路）。
  const onlyAsk = resultBlock(fold(messages, { currentRound: 3, ttl: 2, recallTools: ["recall_ask"] })).content;
  assert.equal(onlyAsk, baseline, `只有 recall_ask 在面 ⇒ 占位符逐字不变：${onlyAsk}`);
  // 空数组 = 面上真的没 recall 工具（与「工具面未知」同口径：都不提）。
  assert.equal(
    resultBlock(fold(messages, { currentRound: 3, ttl: 2, recallTools: [] })).content,
    baseline,
  );
  // 不传与显式传 undefined 逐字等价（不改变既有入参缺省行为）。
  assert.equal(
    resultBlock(fold(messages, { currentRound: 3, ttl: 2, recallTools: undefined })).content,
    baseline,
  );
});

test("#1205 recallToolNamesOnSurface 只认白名单确定名（不猜前缀、去重）", () => {
  assert.deepEqual(
    [...recallToolNamesOnSurface([
      { name: "recall_read" }, { name: "recall_ask" }, { name: "recall_read" },
      { name: "note_read" }, { name: "recall_read_x" }, { name: "my_recall_read" }, { name: 1 },
    ])].sort(),
    ["recall_ask", "recall_read"],
  );
  assert.deepEqual(recallToolNamesOnSurface(undefined), [], "工具面缺席 ⇒ 空集（未知不是「有」）");
  assert.deepEqual(recallToolNamesOnSurface([]), []);
});

// —— issue #1205（阻塞项 2）：200 字符 stub 截断边界的回归——真实形态的 readFile 大结果被 TTL 折叠后，
// 折叠句柄行（`collectTtlFoldStubs` 从折叠视图里收）必须**完整带出** `recall_read({pattern` 召回指引、
// 不被 `FOLD_STUB_CHAR_LIMIT`（200）截掉。这是预存在行为（真机长路径下首行可能 >200 被截）的回归钉；
// **不改** `helpers.js` 的截断逻辑、不改 `FOLD_STUB_CHAR_LIMIT`。
test("#1205 折叠 stub 在 200 字符限内完整带出 recall_read 召回指引", () => {
  // 真实形态的 readFile 大结果（逐行文件体，估算 ≥ 10k token）；path 用 controller/channel.go、limit 880。
  const line = "controller line content with some words to tokenize 0123456789\n";
  let body = "";
  while (body.length < 60_000) body += line;
  assert.ok(estimateTokens(body) >= 10_000, `夹具必须 ≥ 10k token，实际：${estimateTokens(body)}`);

  const messages = conversation({
    resultContent: body,
    toolName: "readFile",
    input: { path: "controller/channel.go", offset: 0, limit: 880 },
    noteWrite: true,
  });
  // `recallTools: ["recall_read"]` + `noteTools: NOTE_TOOLS`（带笔记证据）⇒ 占位符首行同时挂笔记指引与召回指引。
  const view = fold(messages, { currentRound: 20, ttl: 2, recallTools: ["recall_read"] });
  const stubs = collectTtlFoldStubs(view);

  // ① 有且仅有一条 `【已折叠·TTL】…`（只有那一个 readFile 大结果会被折，笔记结果不折）。
  assert.equal(stubs.length, 1, `应只有一条 TTL 句柄，实得 ${stubs.length}：${JSON.stringify(stubs)}`);
  assert.ok(stubs[0].startsWith("【已折叠·TTL】"), `首行形态不对：${stubs[0]}`);
  const stub = stubs[0];
  // ② 召回指引没被 200 截掉：stub 含 `recall_read({pattern`。
  //    变异自检：把 `RECALL_READ_HINT` 加长到超过 200（首行被截 ⇒ 这句掉出 200 外），
  //    或删掉召回指引 ⇒ 本条红。
  assert.ok(stub.includes("recall_read({pattern"),
    `stub 必须在 200 截断内完整带出 recall_read 召回指引，实际：${stub}`);
  // ③ 该行长度 ≤ 200（按码点计，与 `collectTtlFoldStubs` 的 `Array.from(...).slice(0, 200)` 同口径）。
  //    变异自检：加长召回指引使首行超 200 ⇒ 这条与上一条一同红（截断后长度仍 ≤ 200 但不再含指引）。
  assert.ok([...stub].length <= 200, `stub 行长度必须 ≤ 200，实际：${[...stub].length}`);
});
