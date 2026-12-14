// @ts-check
// issue #1127：引擎注入主模型上下文的控制文案（6 类注入点、`src/loop/control-text.js` 的 8 个
// 构造函数）从「硬编码中文」改成「跟随任务语言」，旋钮是 `config.run.controlTextLanguage`
// （`"auto"` 缺省 | `"zh"` | `"en"`）。
//
// 本文件钉的是五件事：
//   A/B. 判语言与配置优先级的纯函数口径；
//   C.   **zh 那一套逐字钉死**——每个断言的期望值都是搬动之前从四个注入点抄下来的原文，
//        于是「缺省 + 中文简报逐字不变」这条验收判据在这里落地；
//   D.   en 那一套确实是英文（含关键短语、不含对应中文前缀），且结构条件不变
//        （`on_track` 空串、`uncertain` 关时空串、可选片段同条件出现）；
//   E.   `reflection.js` 的两个导出函数：不传 lang ⇒ 逐字等于今天；传 `"en"` ⇒ 英文；
//   F/G/H. `runToolLoop` 端到端：英文简报 ⇒ 注入英文；同一夹具钉 `"zh"` ⇒ 中文；非法值 ⇒
//        点名旋钮的 `TypeError`；缺省 + 中文简报 ⇒ 注入文本与今天逐字相同。
//
// 零真实 LLM（fake provider）、不写盘、不碰 `~/.erix`。

import test from "node:test";
import assert from "node:assert/strict";

import {
  CONTROL_TEXT_LANGUAGES,
  controlText,
  detectControlTextLanguage,
  resolveControlTextLanguage,
} from "../src/loop/control-text.js";
import {
  directionHintText,
  judgeDoneAdvisoryText,
} from "../src/loop/reflection.js";
import { runToolLoop } from "../src/loop/orchestrator.js";

// ================================================================ 夹具

/** @param {any[]} script */
function fakeProvider(script) {
  const requests = /** @type {any[]} */ ([]);
  const queue = [...script];
  return {
    requests,
    chat: async (/** @type {any} */ request) => {
      requests.push(request);
      return queue.length > 1 ? queue.shift() : queue[0];
    },
  };
}

/** 一轮工具调用 + 一发文本：配 `maxRounds: 1` 就一定走到强制收尾那一发。 */
const FORCED_FINAL_SCRIPT = [
  { content: [{ type: "tool_use", id: "c1", name: "work", input: {} }], stopReason: "tool_use" },
  { content: [{ type: "text", text: "final draft" }], stopReason: "end_turn" },
];

/**
 * 跑到强制收尾那一发，返回它收到的最后一条 user 文本。
 *
 * @param {string} brief `config.input.initialUserMessage`
 * @param {Record<string, unknown>} [runConfig] `config.run` 的额外叶子
 */
async function forcedFinalText(brief, runConfig = {}) {
  const provider = fakeProvider(FORCED_FINAL_SCRIPT);
  const result = await runToolLoop({
    provider,
    executeTool: async () => "ok",
    config: {
      input: { initialUserMessage: brief },
      run: { maxRounds: 1, completion: false, ...runConfig },
    },
  });
  assert.equal(result.termination.reason, "max_rounds_cap", "夹具必须真的走到强制收尾");
  const instruction = provider.requests.at(-1).messages.at(-1);
  assert.equal(instruction.role, "user");
  return String(instruction.content.map((/** @type {any} */ b) => b?.text ?? "").join(""));
}

// ================================================================ A. 判语言

test("A1 detectControlTextLanguage：CJK 与拉丁字母计数比较（拉丁严格更多才判 en）", () => {
  assert.deepEqual(CONTROL_TEXT_LANGUAGES, ["auto", "zh", "en"]);
  assert.equal(detectControlTextLanguage("修好这个 bug"), "zh", "4 个 CJK vs 3 个字母 ⇒ zh");
  assert.equal(detectControlTextLanguage("Fix the bug in src/a.js"), "en");
  assert.equal(detectControlTextLanguage(""), "zh", "空简报按今天的行为：zh");
  assert.equal(detectControlTextLanguage(undefined), "zh");
  assert.equal(detectControlTextLanguage(null), "zh");
  assert.equal(detectControlTextLanguage(42), "zh", "非字符串不是简报，不许抛");
  // 反向证：把同一句简报里的 CJK 抹掉，判据必须翻面（说明它读的是**计数比较**，
  // 不是「有没有中文」；另外拉丁字母多于 CJK 时就是判 en，即使句子里有中文）。
  const mixed = "请把源码里的这个报错修好，别管 src";
  assert.equal(detectControlTextLanguage(mixed), "zh", "14 个 CJK vs 3 个字母 ⇒ zh");
  assert.equal(detectControlTextLanguage(mixed.replace(/[\u3400-\u9fff]/gu, "")), "en");
  assert.equal(detectControlTextLanguage("修好 src/a.js 里的 bug"), "en",
    "4 个 CJK vs 9 个字母（src/a/js/bug）⇒ 拉丁多，判 en（这就是 435/436 夹具翻面的原因）");
});

// ================================================================ B. 配置优先

test("B1 resolveControlTextLanguage：显式指定压过 task brief，\"auto\"/缺省走 detect", () => {
  assert.equal(resolveControlTextLanguage({ configured: "en", taskBrief: "修好这个 bug" }), "en");
  assert.equal(resolveControlTextLanguage({ configured: "zh", taskBrief: "Fix the bug in src/a.js" }), "zh");
  assert.equal(resolveControlTextLanguage({ configured: "auto", taskBrief: "Fix the bug in src/a.js" }), "en");
  assert.equal(resolveControlTextLanguage({ configured: "auto", taskBrief: "修好这个 bug" }), "zh");
  assert.equal(resolveControlTextLanguage({ taskBrief: "修好这个 bug" }), "zh", "没配 = auto");
  assert.equal(resolveControlTextLanguage({}), "zh", "两个都没给 ⇒ zh（今天的行为）");
  // 不认识的显式值不当成显式指定（fail-loud 由 runToolLoop 的入参校验负责，见 G 组）。
  assert.equal(resolveControlTextLanguage({ configured: "fr", taskBrief: "修好这个 bug" }), "zh");
  assert.equal(resolveControlTextLanguage({ configured: "fr", taskBrief: "Fix the bug in src/a.js" }), "en");
});

// ================================================================ C. zh 逐字钉死

test("C1 controlText(\"zh\") 的 8 个函数对固定输入产出与今天逐字相同的中文", () => {
  const zh = controlText("zh");
  assert.equal(
    zh.forcedFinal({ reason: "max_rounds_cap", textualizedDraft: false }),
    "【强制收尾】循环因 max_rounds_cap 结束。禁止调用任何工具；请立即给出最终结论，或明确声明不可恢复。",
  );
  assert.equal(
    zh.forcedFinal({ reason: "stall", textualizedDraft: true }),
    "【强制收尾】循环因 stall 结束。禁止调用任何工具；请立即给出最终结论，或明确声明不可恢复。"
      + "上一轮正文里出现了工具调用标记（那是没发出去的调用，不是结论）；如果标记之外已经有结论，请原样保留它再补齐。",
  );
  assert.equal(
    zh.budgetHint(2),
    "[预算] 本轮后仅剩 2 轮；请立即给出结论，或明确声明不可恢复",
  );
  assert.equal(
    zh.budgetHint(-1),
    "[预算] 本轮后仅剩 0 轮；请立即给出结论，或明确声明不可恢复",
    "负数钳到 0 这条口径不变",
  );
  assert.equal(
    zh.auditIntercept("方向偏了", "连续三次改同一处"),
    "【审计拦截】方向可能偏: 方向偏了/连续三次改同一处。原工具调用未执行，请重新评估方向后继续。",
  );
  assert.equal(
    zh.judgeDoneGapNudge("answer.txt 不存在"),
    "【Judge 评审意见】评审判「已完成」，但answer.txt 不存在。"
      + "请给出真正完成该任务的交付正文（不要只写进度自述或下一步计划）；"
      + "若确实无法完成，请明确声明不可恢复。",
  );
  assert.equal(
    zh.judgeOpinionNudge("还没写完", "正文里没有结论", "\n方向提示：换个写法（仅提示，可考虑替代路线）"),
    "【Judge 评审意见】还没写完\n证据：正文里没有结论\n方向提示：换个写法（仅提示，可考虑替代路线）\n请根据评审意见继续完成任务。",
  );
  assert.equal(
    zh.deliverableBackfillLead("judge_done"),
    "评审判「已完成」，但宿主声明的交付物判据没有通过",
  );
  assert.equal(
    zh.deliverableBackfillLead("max_rounds_cap"),
    "停机原因是 max_rounds_cap（预算/续写已到顶），但宿主声明的交付物判据没有通过",
  );
  assert.equal(
    zh.deliverableBackfill({
      lead: zh.deliverableBackfillLead("judge_done"),
      failedCount: 2,
      listed: "- answer.txt：未通过",
    }),
    "【交付物补齐】评审判「已完成」，但宿主声明的交付物判据没有通过（失败 2 条）。"
      + "落盘优先：先用写工具把已经算出来的结论写进交付物路径，再做一次只读核对；"
      + "不要开启新的计算，也不要只在正文里声称已经做完。"
      + "\n- answer.txt：未通过",
  );
  assert.equal(
    zh.deliverableBackfill({
      lead: zh.deliverableBackfillLead("stall"),
      failedCount: 0,
      listed: "",
    }),
    "【交付物补齐】停机原因是 stall（预算/续写已到顶），但宿主声明的交付物判据没有通过（失败 0 条）。"
      + "落盘优先：先用写工具把已经算出来的结论写进交付物路径，再做一次只读核对；"
      + "不要开启新的计算，也不要只在正文里声称已经做完。",
    "listed 为空时不许留一个孤立换行",
  );
  assert.equal(
    zh.judgeDoneAdvisory("已按用户要求改完并通过测试"),
    "（附评审意见：评审认为本任务可能已达成原始目标——这是评审的主观判断，引擎未独立核验，"
      + "请对照用户最初的要求自行确认；若确已满足，只需给出交付总结，不要新增工作；"
      + "若仍有缺项，只补齐必要项后即可。（评审理由：已按用户要求改完并通过测试））",
  );
  assert.doesNotMatch(zh.judgeDoneAdvisory(""), /（评审理由：/, "没有 reason 就不许留空括号");
  assert.equal(
    zh.directionHint({ direction: "off_track", directionReason: "连续反复调试同一实现细节" }),
    "（附方向提示：连续反复调试同一实现细节 —— 当前路线可能偏，可考虑换思路/方法）",
  );
  assert.equal(zh.directionHint({ direction: "on_track", directionReason: "方向正确" }), "");
  assert.equal(zh.directionHint({ direction: "uncertain", directionReason: "评审说还看不准" }), "",
    "`uncertain` 默认（开关关）仍是空串——#322 裁决 B 的形状不因语言而变");
  assert.equal(
    zh.directionHint({ direction: "uncertain", directionReason: "评审说还看不准", uncertainNeutral: true }),
    "（附方向提示：评审说还看不准 —— 评审未判定当前路线偏离，无需为此换思路；按你的判断继续。）",
  );
  assert.equal(
    zh.directionHint({ direction: "off_track", directionReason: "  " }),
    "（附方向提示：当前路线可能偏 —— 当前路线可能偏，可考虑换思路/方法）",
    "空 directionReason 走「当前路线可能偏」兜底这条口径不变",
  );
  // 截断宽度也不因语言而变（200 / 400 是 #322 的两刀）：理由先钳 200，拼完的外壳远没碰到 400。
  assert.equal(zh.judgeDoneAdvisory("理".repeat(1000)), zh.judgeDoneAdvisory("理".repeat(200)),
    "理由超过 200 字被钳住（再长也不变长）");
  assert.match(zh.judgeDoneAdvisory("理".repeat(1000)), /理{200}））$/u);
  assert.equal(/理{201}/u.test(zh.judgeDoneAdvisory("理".repeat(1000))), false);
  assert.equal(
    zh.directionHint({ direction: "off_track", directionReason: "细".repeat(300) }),
    `（附方向提示：${"细".repeat(200)} —— 当前路线可能偏，可考虑换思路/方法）`,
  );
});

// ================================================================ D. en 那一套

test("D1 controlText(\"en\") 的 8 个函数产出英文，且不含对应的中文前缀", () => {
  const en = controlText("en");
  const zh = controlText("zh");
  const cases = [
    { text: en.forcedFinal({ reason: "max_rounds_cap", textualizedDraft: true }), marker: "[FORCED WRAP-UP]", zhPrefix: "【强制收尾】" },
    { text: en.budgetHint(1), marker: "[BUDGET]", zhPrefix: "[预算]" },
    { text: en.auditIntercept("r", "e"), marker: "[AUDIT INTERCEPT]", zhPrefix: "【审计拦截】" },
    { text: en.judgeDoneGapNudge("d"), marker: "[JUDGE OPINION]", zhPrefix: "【Judge 评审意见】" },
    { text: en.judgeOpinionNudge("r", "e", ""), marker: "[JUDGE OPINION]", zhPrefix: "【Judge 评审意见】" },
    { text: en.deliverableBackfill({ lead: en.deliverableBackfillLead("stall"), failedCount: 1, listed: "- x：y" }), marker: "[DELIVERABLE BACKFILL]", zhPrefix: "【交付物补齐】" },
    { text: en.judgeDoneAdvisory("reason"), marker: "(Judge opinion:", zhPrefix: "（附评审意见：" },
    { text: en.directionHint({ direction: "off_track", directionReason: "same detail twice" }), marker: "(direction hint:", zhPrefix: "（附方向提示：" },
  ];
  for (const { text, marker, zhPrefix } of cases) {
    assert.match(text, new RegExp(marker.replace(/[[\]()]/gu, (ch) => `\\${ch}`), "u"), text);
    assert.equal(text.includes(zhPrefix), false, `en 那一套里不许还留着中文前缀 ${zhPrefix}`);
  }
  // 语义要素逐个点名（不是「有英文就行」）。
  assert.match(en.forcedFinal({ reason: "stall", textualizedDraft: false }), /No tool may be called/u);
  assert.match(en.forcedFinal({ reason: "stall", textualizedDraft: false }), /because of stall/u);
  assert.equal(en.forcedFinal({ reason: "stall", textualizedDraft: false }).includes("tool-call markers"), false,
    "textualizedDraft=false 时那句附加说明两边都不许出现");
  assert.match(en.forcedFinal({ reason: "stall", textualizedDraft: true }), /tool-call markers/u);
  assert.match(en.budgetHint(-3), /Only 0 round\(s\) left/u, "负数钳到 0 这条口径与 zh 同形");
  assert.match(en.auditIntercept("r", "e"), /was not executed/u);
  assert.match(en.judgeDoneGapNudge("answer.txt missing"), /not a progress report/u);
  assert.match(en.judgeOpinionNudge("r", "e", " HINT "), /Evidence: e HINT/u);
  assert.match(en.deliverableBackfillLead("judge_done"), /did not pass/u);
  assert.match(en.deliverableBackfill({ lead: "L", failedCount: 3, listed: "- a" }), /\(3 failed\)/u);
  assert.match(en.deliverableBackfill({ lead: "L", failedCount: 3, listed: "- a" }), /\n- a$/u);
  assert.match(en.deliverableBackfill({ lead: "L", failedCount: 0, listed: "" }), /Write to disk first/u);
  assert.equal(en.deliverableBackfill({ lead: "L", failedCount: 0, listed: "" }).endsWith("\n"), false,
    "listed 为空时不许留孤立换行（与 zh 同一条条件）");
  assert.match(en.judgeDoneAdvisory("r"), /not independently verified by the engine/u);
  assert.match(en.judgeDoneAdvisory("the reason"), /\(judge reason: the reason\)/u);
  assert.equal(en.judgeDoneAdvisory("").includes("(judge reason:"), false);
  // 空串语义两边一致：`on_track` 与关着的 `uncertain` 在 en 里同样是空串。
  assert.equal(en.directionHint({ direction: "on_track", directionReason: "fine" }), "");
  assert.equal(en.directionHint({ direction: "uncertain", directionReason: "hmm" }), "");
  assert.match(en.directionHint({ direction: "uncertain", directionReason: "hmm", uncertainNeutral: true }), /did not find the current route off track/u);
  assert.match(en.directionHint({ direction: "off_track", directionReason: "  " }), /the current route may be off track/u);
  // 反向证：zh 那一套不含英文前缀（两套不是同一份字符串换个壳）。
  assert.equal(zh.forcedFinal({ reason: "stall", textualizedDraft: false }).includes("[FORCED WRAP-UP]"), false);
  assert.equal(zh.auditIntercept("r", "e").includes("[AUDIT INTERCEPT]"), false);
});

// ================================================================ E. reflection.js 的两个导出

test("E1 judgeDoneAdvisoryText / directionHintText 不传 lang ⇒ 与今天逐字相同；传 \"en\" ⇒ 英文", () => {
  assert.equal(
    judgeDoneAdvisoryText("x"),
    "（附评审意见：评审认为本任务可能已达成原始目标——这是评审的主观判断，引擎未独立核验，"
      + "请对照用户最初的要求自行确认；若确已满足，只需给出交付总结，不要新增工作；"
      + "若仍有缺项，只补齐必要项后即可。（评审理由：x））",
  );
  assert.equal(judgeDoneAdvisoryText("x"), controlText("zh").judgeDoneAdvisory("x"));
  assert.match(judgeDoneAdvisoryText("x", "en"), /^\(Judge opinion: /u);
  assert.equal(judgeDoneAdvisoryText("x", "en"), controlText("en").judgeDoneAdvisory("x"));
  assert.equal(
    directionHintText("off_track", "y"),
    "（附方向提示：y —— 当前路线可能偏，可考虑换思路/方法）",
  );
  assert.equal(directionHintText("off_track", "y"), controlText("zh").directionHint({ direction: "off_track", directionReason: "y" }));
  assert.match(directionHintText("off_track", "y", false, "en"), /^ \(direction hint: y /u);
  // 第三个参数（uncertainNeutral）没被语言参数顶掉：老位置参数的含义不变。
  assert.equal(directionHintText("uncertain", "y", false), "");
  assert.equal(directionHintText("uncertain", "y", true), "（附方向提示：y —— 评审未判定当前路线偏离，无需为此换思路；按你的判断继续。）");
  assert.match(directionHintText("uncertain", "y", true, "en"), /no need to change approach for this/u);
});

// ================================================================ F/G/H. runToolLoop 端到端

test("F1 英文简报 + 缺省 auto ⇒ 注入的强制收尾是英文（同一配置钉 \"zh\" ⇒ 中文）", async () => {
  const auto = await forcedFinalText("Fix the bug in src/a.js");
  assert.match(auto, /^\[FORCED WRAP-UP\] The loop ended because of max_rounds_cap\. /u);
  assert.equal(auto.includes("【强制收尾】"), false, "英文简报下不许还注入中文控制文本");

  const pinned = await forcedFinalText("Fix the bug in src/a.js", { controlTextLanguage: "zh" });
  assert.equal(
    pinned,
    "【强制收尾】循环因 max_rounds_cap 结束。禁止调用任何工具；请立即给出最终结论，或明确声明不可恢复。",
    "同一夹具显式钉 zh ⇒ 必须逐字等于今天的文本",
  );
});

test("G1 非法的 controlTextLanguage ⇒ TypeError 点名旋钮与三个合法取值", async () => {
  for (const bad of ["fr", 123, null, true, "ZH", ["zh"]]) {
    const provider = fakeProvider(FORCED_FINAL_SCRIPT);
    await assert.rejects(
      runToolLoop({
        provider,
        executeTool: async () => "ok",
        config: {
          input: { initialUserMessage: "Fix the bug in src/a.js" },
          run: { maxRounds: 1, controlTextLanguage: /** @type {any} */ (bad) },
        },
      }),
      (/** @type {any} */ error) => {
        assert.match(error.message, /controlTextLanguage must be "auto", "zh" or "en"/u, `取值 ${JSON.stringify(bad)}`);
        return true;
      },
      `取值 ${JSON.stringify(bad)} 必须被拒`,
    );
    assert.equal(provider.requests.length, 0, "入参校验必须在一发模型请求都没发之前就抛");
  }
});

test("G2 旋钮只有嵌套拼写：扁平 controlTextLanguage 被名称闸口拒并点名 config.run.*", async () => {
  await assert.rejects(
    runToolLoop({
      provider: fakeProvider(FORCED_FINAL_SCRIPT),
      executeTool: async () => "ok",
      // 故意写扁平名：`run` 组的叶子自 #530 起全部 nested-only，本旋钮同形状。
      controlTextLanguage: "en",
      config: { input: { initialUserMessage: "Fix the bug in src/a.js" }, run: { maxRounds: 1 } },
    }),
    /its canonical home is config\.run\.controlTextLanguage; the flat spelling is rejected/u,
    "#530 之后配置面在顶层清零：本旋钮与 `run` 组其余叶子同形状（nested-only）",
  );
});

test("H1 缺省（不传旋钮）+ 中文简报 ⇒ 注入文本与今天逐字相同", async () => {
  const text = await forcedFinalText("请把源码里的这个报错修好，不要改测试", { maxRounds: 1 });
  assert.equal(
    text,
    "【强制收尾】循环因 max_rounds_cap 结束。禁止调用任何工具；请立即给出最终结论，或明确声明不可恢复。",
    "缺省 + 中文简报必须逐字不变（本单的验收判据）",
  );
});

// 主 agent 复审补丁（issue #1127）：`l0.js` 的 `errorEvidenceText` 原来只剥中文预算提示，
// 英文提示一上（"auto" + 英文 brief）同一错误的哈希就每轮不同 ⇒ `errorRepeat` 恒为 1、
// governor 的「同一错误重复出现」nudge 静默不触发。两条语言都要剥。
// 评审 #1127：判语言用 Unicode 脚本属性，带音标的拉丁字母与扩展区汉字都要数对。
test("#1127 判语言覆盖非 ASCII 拉丁字母与扩展区汉字", async () => {
  const { detectControlTextLanguage } = await import("../src/loop/control-text.js");
  assert.equal(detectControlTextLanguage("éé你"), "en", "2 个拉丁（含 é）对 1 个汉字 ⇒ en");
  assert.equal(detectControlTextLanguage("𠮷a"), "zh", "扩展区汉字 1 对拉丁 1（平局）⇒ zh");
  assert.equal(detectControlTextLanguage("修好这个 bug"), "zh");
  assert.equal(detectControlTextLanguage("Fix the bug in src/a.js"), "en");
});

test("#1127 英文预算提示也要从错误证据里剥掉（errorRepeat 仍能累加）", async () => {
  const { extractL0Facts } = await import("../src/reflection/l0.js");
  const { controlText } = await import("../src/loop/control-text.js");
  const state = { seenErrors: new Map() };
  const mk = (remaining) => [{
    role: "user",
    content: [{
      type: "tool_result",
      tool_use_id: "t1",
      is_error: true,
      content: `same failure\n${controlText("en").budgetHint(remaining)}`,
    }],
  }];
  extractL0Facts(mk(2), state);
  extractL0Facts(mk(1), state);
  const third = extractL0Facts(mk(0), state);
  assert.equal(third.errorRepeat, 3, "同一错误跨轮必须累加到 3（英文预算提示被剥掉）");
});
