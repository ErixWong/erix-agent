// issue #873（PR #893，copilot 拦下的第 ② 条）—— `summaryOverheadTokens` 的回调必须拿到
// **实际选中的轮索引**，而不是只有「已折轮数」。
//
// 旧实现：`fold-statistical` 的开销回调用 `rounds.slice(0, foldedCount)` 重建摘要，即「前 N 轮」。
// 但选择器折的**不是连续前缀**——续接块 / 工作集地板都会让中间轮被保留
// ⇒ 估算对象与实际被折轮次不符：夹在中间那一轮（本夹具里带 10 条 TTL 句柄的大轮）被算进摘要，
// 而真被折的后续轮被漏掉。两种方向的错都可能发生（这里表现为「按前缀」高估 ⇒ 少折一轮）。
// 修复：`selectFoldedRounds` 把「此刻已选中的轮索引（升序）」作为回调第二参 `foldedIndexes`
// 传出，`fold-statistical` 按这个集合重建（范围句也走同一个 `roundRangeForIndexes` 口径）。
//
// ⚠ 夹具的取材换过两次：原来这一格靠 `protectedMessage`（#898 退役）把中间那一轮钉成不可折，
// 来制造非前缀的选中集合，改用**续接块**那一轮（`roundHoldsContinuityBlock`，#589）之后，那个机制
// 也随会话续接整包退役 ⇒ 引擎里**再也没有**「中间轮不可折」的来源，`selectFoldedRounds` 的选中
// 集合只剩**连续前缀**（工作集地板是尾部偏好、进度保证只折最老那一轮，两者都不在中间留洞）。
//
// 判据（退役后重标，**意图仍是被修的那个 bug**：回调必须拿实际选中集合而不是「前 N 轮」）：
//   ① 选中集合是**连续前缀**：中间那一轮即便带着退役前的旧续接块文本也不许被跳选
//      （这条钉住退役带来的行为变化，#589 的「不可折」红线已不存在）；
//   ② 前缀形状下「按选中集合重建」与「按前缀重建」**落点相同**（旧 bug 只在非前缀下才咬人）；
//      回调形状本身——第二参是升序索引数组、长度等于已折轮数——由 `selectedBranch` 里三条断言
//      逐字钉住，不许退化成「只给轮数」；
//   ③ 策略实际折叠轮数 = 「按选中集合」那一支；`foldedPayload` 逐条等于选中集合的轮次消息；
//   ④ 内容级：进消息的机械摘要覆盖的是**被选中**的轮（含只在选中集合里出现的那条 TTL 句柄），
//      不含保留轮的句柄（估算与生产同源）。
//
// 零真实 LLM、不写盘。
import test from "node:test";
import assert from "node:assert/strict";

import { estimateTokens } from "../../src/tokens.js";
import { groupIntoRounds } from "../../src/messages/rounds.js";
import { collectTtlFoldStubs, selectFoldedRounds } from "../../src/compact/helpers.js";
import {
  buildFoldNavigationRecord,
  summarizeFoldedPayload,
} from "../../src/compact/fold-statistical.js";
import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";

// 8 组「user → tool_use → tool_result」⇒ 15 轮（`groupIntoRounds` 按消息边界切轮）。
// 第 2 组（index 1）带着**退役前的旧续接块文本**（当年那一轮被 `roundHoldsContinuityBlock` 跳选），
// 且它的 `tool_result` 带 10 条 TTL 句柄行（进摘要时最贵的一层）；其余各组各带一条 TTL 句柄行。
// 于是「把这轮算进摘要」与「把后面的轮算进去」的估算差出一截，足以改变折叠轮数。
const GROUPS = 8;
const MIDDLE_GROUP = 1;
// × 保留比例 `keepRatio`(默认 0.5) ⇒ 保留窗口/停止线 = B×0.5：探针实测这一折选中 [0,1,2,3,4]（连续前缀、长度 5），
// 判据 ① 那条「连续前缀」断言才不是空转（旧锚点时代同夹具是 [0,2,3,4]，中间一个洞）。
const BUDGET = 2769;

/**
 * 退役前引擎注进那一轮的那块文本（今天它只是普通用户文本，没有任何豁免）。
 * 三段骨架齐全，逐字按旧渲染器的形状手搭：选择器不再认得它 ⇒ 这一轮该照普通轮被折走。
 */
const OLD_CONTINUITY_TEXT = [
  "【会话续接】",
  "[contract] 夹具目标：中间那一轮当年不可折",
  "must: 以前不进 foldedPayload，今天必须进",
  "[unfinished] 夹具未完成项",
  "[evidence] verified: keepRounds 0 已实测",
].join("\n");

function fixture() {
  const messages = [];
  for (let i = 0; i < GROUPS; i += 1) {
    const blockedRound = i === MIDDLE_GROUP;
    const resultText = blockedRound
      // 带旧块文本那一轮仍是「最贵的一轮」：它带 10 条 TTL 句柄行（进摘要时按 stub 逐条保留），
      // 于是「把它算进摘要」与「不把它算进去」的估算差出一截——这一机制不依赖已退役的锚点。
      ? Array.from({ length: 10 }, (_, j) => `【已折叠·TTL】read path=/blk-${j}.js`).join("\n")
      : `【已折叠·TTL】read path=/p-${i}.js\nRES-${i} ${"r".repeat(400)}`;
    messages.push({
      role: "user",
      content: blockedRound ? OLD_CONTINUITY_TEXT : `R${i} ${"u".repeat(400)}`,
    });
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `t${i}`, name: "read", input: { path: `/p-${i}.js` } }],
    });
    messages.push({
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: `t${i}`,
        content: [{ type: "text", text: resultText }],
      }],
    });
  }
  return messages;
}

// 与策略内部同一套生产函数（`summarizeFoldedPayload` + stubs / navigation / anchors）。
function estimateOf(rounds, indexes) {
  const messages = indexes.flatMap((index) => rounds[index].messages);
  const range = {
    from: Math.min(...indexes) + 1,
    to: Math.max(...indexes) + 1,
  };
  return estimateTokens(summarizeFoldedPayload(messages, {
    from: range.from,
    to: range.to,
    count: indexes.length,
    stubs: [...new Set(collectTtlFoldStubs(messages))],
    navigationRecord: buildFoldNavigationRecord(messages, range),
  }));
}

function selectedBranch(view) {
  // 修复后：回调拿到第二参 ⇒ 按**实际选中**的轮索引重建。
  return selectFoldedRounds(view.rounds, 0, 0, {
    budgetTokens: BUDGET, // issue 261201-06：与策略一致走比例模式
    headMessages: view.head,
    summaryOverheadTokens: (foldedCount, foldedIndexes) => {
      assert.ok(Array.isArray(foldedIndexes), "回调必须收到第二参（已选中的轮索引）");
      assert.equal(foldedIndexes.length, foldedCount, "第二参长度必须等于已折轮数");
      assert.deepEqual(
        foldedIndexes,
        [...foldedIndexes].sort((a, b) => a - b),
        "第二参必须是升序索引",
      );
      return estimateOf(view.rounds, foldedIndexes);
    },
  });
}

function prefixBranch(view) {
  // 旧实现：只有轮数 ⇒ 按前缀重建。
  return selectFoldedRounds(view.rounds, 0, 0, {
    budgetTokens: BUDGET, // issue 261201-06：与策略一致走比例模式
    headMessages: view.head,
    summaryOverheadTokens: (foldedCount) =>
      estimateOf(view.rounds, Array.from({ length: foldedCount }, (_, index) => index)),
  });
}

function messagesOf(result) {
  return result.foldedPayload.map((message) => JSON.stringify(message));
}

test("夹具：选中集合是连续前缀（中间一轮带着旧续接块文本也不许被跳选）", () => {
  const view = groupIntoRounds(fixture());
  assert.equal(view.rounds.length, 15, "前置：夹具的轮数形状变了就要重算目标");
  const direct = selectFoldedRounds(view.rounds, 0, 0, {
    budgetTokens: BUDGET, // issue 261201-06：与策略一致走比例模式
    headMessages: view.head,
    summaryOverheadTokens: 0,
  });
  assert.ok(
    direct.foldedIndexes.length > 1,
    "前置：必须真选中多轮（≥ 2 轮才谈得上「前缀」与「非前缀」之别）",
  );
  const last = Math.max(...direct.foldedIndexes);
  const holes = [];
  for (let index = 0; index <= last; index += 1) {
    if (!direct.foldedIndexes.includes(index)) holes.push(index);
  }
  assert.deepEqual(
    holes,
    [],
    `选中集合必须是**连续前缀**（实测 ${JSON.stringify(direct.foldedIndexes)}）——中间带旧块文本的那一轮不再有豁免`,
  );
  assert.deepEqual(
    direct.foldedIndexes,
    Array.from({ length: direct.foldedIndexes.length }, (_, index) => index),
    "选中集合必须从 0 号轮起逐轮相连（退役后选择器只剩地板与硬下限两种保护）",
  );
  // 夹具本身也要钉住：中间那一轮真的带着那段旧块文本，否则上面的「前缀」断言在测空集。
  assert.ok(
    view.rounds.some((round) => JSON.stringify(round.messages).includes("[contract]")),
    "夹具必须真把旧块文本放在中间某一轮里",
  );
});

test("两种重建口径落点相同（前缀形状下旧 bug 的分辨力只能由回调形状钉）", () => {
  const view = groupIntoRounds(fixture());
  const bySelected = selectedBranch(view).folded.length;
  const byPrefix = prefixBranch(view).folded.length;
  // 选中集合是前缀 ⇒ 「按选中集合重建」与「按前缀重建」本是同一份东西。旧版这一格靠 #589 的
  // 中间洞拿 notEqual 当证据，那个机制已退役 ⇒ 这里改钉 notEqual 的反面：不相等就是有人
  // 又造出了中间洞（新机制或退化的跳选）。
  assert.equal(bySelected, byPrefix, "前缀形状下两种估算必须落点相同");
});

test("策略按实际选中的轮次重建开销估算，foldedPayload 逐条等于选中集合", async () => {
  const messages = fixture();
  const view = groupIntoRounds(messages);
  const bySelected = selectedBranch(view);
  const byPrefix = prefixBranch(view);
  const result = await createFoldStatisticalStrategy().compact(messages, {
    budgetTokens: BUDGET,
    keepRounds: 0,
    workingSetRecentRounds: 0,
  });
  assert.ok(result.foldedRounds > 0, "前置：这一折必须真折了轮");
  assert.equal(result.foldedRounds, bySelected.folded.length, "策略必须与「按选中集合重建」一致");
  assert.equal(
    result.foldedRounds,
    byPrefix.folded.length,
    "前缀形状下也与「按前缀重建」相同（旧 bug 只在非前缀下才拉开两支；这里钉它不得自己拉开）",
  );
  assert.deepEqual(
    messagesOf(result),
    bySelected.foldedIndexes.flatMap((index) => view.rounds[index].messages).map((m) => JSON.stringify(m)),
    "foldedPayload 必须逐条等于选中集合的轮次消息",
  );
});

test("内容级：机械摘要覆盖被选中的轮，不含保留轮的 TTL 句柄", async () => {
  const messages = fixture();
  const view = groupIntoRounds(messages);
  const bySelected = selectedBranch(view).foldedIndexes;
  const result = await createFoldStatisticalStrategy().compact(messages, {
    budgetTokens: BUDGET,
    keepRounds: 0,
    workingSetRecentRounds: 0,
  });
  const summary = result.foldSummary?.text ?? "";
  assert.notEqual(summary, "", "前置：这一折必须产出机械摘要");
  // 内容级证据：真被折的轮（选中集合）的 TTL 句柄必须进摘要（覆盖 = 选中集合）；
  // 未折（保留）轮的句柄一条都不许进摘要。
  const foldedStub = collectTtlFoldStubs(
    bySelected.flatMap((index) => view.rounds[index].messages),
  )[0];
  assert.ok(foldedStub !== undefined, "前置：被选中的轮必须带 TTL 句柄行");
  assert.ok(summary.includes(foldedStub), `被选中的轮的 stub 必须进摘要（缺：${foldedStub}）`);
  // 保留轮（选中集合之外）的东西一条都不许进摘要——这就是「覆盖 = 选中集合」的内容级证据。
  // （#589 那一格「带续接块的那一轮不许进摘要」随会话续接退役：今天中间那一轮会被普通地折走，
  // 它的旧块正文因此**应该**在归档里，不再是被排除的对象。）
  const retainedStub = collectTtlFoldStubs(
    view.rounds
      .filter((_, index) => !bySelected.includes(index))
      .flatMap((round) => round.messages),
  )[0];
  assert.ok(retainedStub !== undefined, "前置：必须还有带 TTL 句柄的保留轮");
  assert.ok(
    !summary.includes(retainedStub),
    `保留轮的 stub 不许进摘要（多：${retainedStub}）`,
  );
});
