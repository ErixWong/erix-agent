// @ts-check
// 工单 261129-02：四层历史渲染（形状稿 §3.1–3.5，docs/design/2026-11-27-context-and-fold-shape.md）。
// 纯函数判据，零 LLM、零 npm 依赖。每格钉具体字面（整段文本 assert.equal），不只断「包含」。
//
// 算法口径（本版修正）：§3.1「越近越详细」+ §3.2「从最新一折往回：①60%B 给 description
// ②30%B 给 title ③剩下给分组行」= **一次往回走、切成三段互不重叠**，不是各层独立遍历。
// 不变量：每个折的 (fromRound, toRound) 在 text 里至多出现一次——落进段 1/段 2 的折
// 不再出现在分组行里（旧版「各层独立渲染」会让同一折最多出现三遍，是错的）。
//
// 判据（10 格）：
//   1. 完整三层：8 折、ctx=200000 ⇒ 段 1 七折 + 段 2 一折（折 1）、段 3 空，整段 text 逐字相等；
//   2. title 缺失的折在段 1 用无标题形态（§3.4 硬前提 1：不许顶替），仍完整在场；
//   3. 降档不夹断：description 每条约 600 token ⇒ 段 1 只装 2 条、段 2 兜住溢出折，且没有半条；
//   4. 分组行：30 折 ⇒ 段 1 装 2 折、段 2 装 3 折、剩下 25 折每 10 折一组共 3 组；预算紧从最老组丢；
//   5. cannotFit：ctx=100（B=2）⇒ cannotFit=true，text 带说明行、不为空；
//   6. 确定性：同一输入连调两次输出逐字相同；
//   7. 不重写旧行（§3.1）：调用前后 folds 数组 JSON 逐字相等；
//   8. folds 为空 ⇒ text 只剩 board（无 board 则空串），各档 0；
//   9. 不重叠（新增）：12 折 ⇒ 段 1 装 4 条、段 2 装 3 条、剩下 5 折成 1 组；
//      正则收集所有 `第 (\d+)–(\d+) 轮` 断言无重复；
//  10. 段 2 遇无 title 就停（新增）：段 1 之后第一个折没有 title ⇒ 段 2 为空，
//      它和更老的折全部落进段 3（变异：把该 break 改成 continue ⇒ 本格必须红）。
//
// ⚠ 行代价口径（实现侧规则，测试同式钉住）：cost(行) = estimateTokens(行 + "\n")，逐行整条累加。

import assert from "node:assert/strict";
import test from "node:test";

import { estimateTokens } from "../../src/tokens.js";
import { renderHistoryLayers } from "../../src/compact/history-render.js";

const BOARD = "白板：约束甲\n待办：乙";

/** 短描述（约 400 token，≤500 上限内）。 */
const shortDesc = (i) => `描述${i}${"内容段落补充说明。".repeat(28)}`;
/** 约 600 token 的描述（判据 3 用，逼出详细日志溢出）。 */
const longDesc = (i) => `描述${i}${"超长说明段落内容。".repeat(42)}`;
/** 中等描述（判据 4 用：段 1 每行约 111 token ⇒ 300 预算只装得下 2 条）。 */
const mediumDesc = (i) => `描述${i}${"内容段落补充说明。".repeat(4)}`;
/** 短描述（判据 9/10 用：配长 title 后段 1 每行约 61 token ⇒ 300 预算装 4 条）。 */
const tinyDesc = (i) => `描述${i}内容段落。`;
/** 折 8（判据 10）的长描述：det 行 67 token，段 1 剩 56 ⇒ 恰好挤不进，落进段 2 门口。 */
const stopDesc = (i) => `描述${i}${"内容段落补充说明。".repeat(4)}`;
/** 加长 title（判据 4/9/10：title 行约 49 token ⇒ distant 150 只装 3 条）。 */
const longTitle = (i) => `标题${i}${"题".repeat(22)}`;

/**
 * 造一折。withTitle=false ⇒ **不带 title 属性**（模型没给，§3.4：不许顶替）。
 * @param {number} i
 * @param {string} desc
 * @param {boolean} [withTitle]
 * @param {[number, number]?} [rounds]
 * @param {string} [title]
 */
function makeFold(i, desc, withTitle = true, rounds = null, title = null) {
  const [fromRound, toRound] = rounds ?? [2 * i - 1, 2 * i];
  const fold = { seq: i, fromRound, toRound, description: desc };
  if (withTitle) fold.title = title ?? `标题${i}`;
  return fold;
}

// —— 格式模板（工单字面）与行代价口径（测试侧独立构造，不调实现）——
const detLine = (f) => f.title === undefined
  ? `第 ${f.fromRound}–${f.toRound} 轮：${f.description}`
  : `第 ${f.fromRound}–${f.toRound} 轮 · ${f.title}：${f.description}`;
const ttlLine = (f) => `第 ${f.fromRound}–${f.toRound} 轮 · ${f.title}`;
const grpLine = (a, b, n) => `第 ${a}–${b} 轮 · 共 ${n} 折`;

/** 收集 text 里所有 `第 a–b 轮` 区间（分组行与单折行共用该形状）。 */
const roundPairs = (text) => [...text.matchAll(/第 (\d+)–(\d+) 轮/g)].map((m) => `${m[1]}–${m[2]}`);

test("判据1 完整三层：8 折 / ctx=200000 ⇒ 段1七折 + 段2一折，整段 text 逐字相等", () => {
  const folds = [];
  for (let i = 1; i <= 8; i += 1) folds.push(makeFold(i, shortDesc(i)));
  const res = renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 200000 });

  // 段 1（预算 3000）：从折 8 往回整条塞，7 条 2874 装得下，折 1 溢出 ⇒ i 停在折 1。
  // 段 2（预算 1500）：折 1 有 title ⇒ 一行 11 token 进段 2。段 3：没有剩下的折 ⇒ 空。
  const expected = [
    BOARD,
    [
      ttlLine(folds[0]),
      ...folds.slice(1).map(detLine),
    ].join("\n"),
  ].join("\n\n");

  assert.equal(res.text, expected);
  assert.equal(res.budgetTokens, 5000);
  assert.equal(res.layers.detailed.entries, 7);
  assert.equal(res.layers.detailed.tokens, 2874);
  assert.equal(res.layers.distant.entries, 1);
  assert.equal(res.layers.distant.tokens, 11);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.layers.grouped.tokens, 0);
  assert.equal(res.layers.board.text, BOARD);
  assert.equal(res.layers.board.tokens, estimateTokens(BOARD));
  assert.equal(res.layers.board.budgetTokens, 1500); // 默认值只做报告
  assert.equal(res.degradeReason, undefined);
  assert.equal(res.cannotFit, false);
});

test("判据2 title 缺失的折在段 1 用无标题形态，仍完整在场", () => {
  const folds = [];
  for (let i = 1; i <= 8; i += 1) {
    folds.push(makeFold(i, shortDesc(i), i !== 3 && i !== 6)); // 折 3、6 模型没给 title
  }
  const res = renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 200000 });

  // 分段与判据 1 同形：段 1 = 折 2..8（含无 title 的 3、6，用无标题形态），段 2 = 折 1。
  const expected = [
    BOARD,
    [
      ttlLine(folds[0]),
      ...folds.slice(1).map(detLine),
    ].join("\n"),
  ].join("\n\n");
  assert.equal(res.text, expected);

  // 轮次 5–6（折 3）、11–12（折 6）只以无标题形态出现一次；不产生「轮 · 标题」形状。
  assert.ok(!res.text.includes("第 5–6 轮 · "));
  assert.ok(!res.text.includes("第 11–12 轮 · "));
  assert.ok(res.text.includes(`第 5–6 轮：${shortDesc(3)}`));
  assert.ok(res.text.includes(`第 11–12 轮：${shortDesc(6)}`));
  assert.deepEqual(roundPairs(res.text), ["1–2", "3–4", "5–6", "7–8", "9–10", "11–12", "13–14", "15–16"]);
  assert.equal(res.layers.distant.entries, 1);
  assert.equal(res.layers.distant.tokens, 11);
  assert.equal(res.layers.detailed.entries, 7);
  assert.equal(res.layers.detailed.tokens, 2865);
});

test("判据3 降档不夹断：约 600 token 的 description 只装 2 条，且没有半条", () => {
  const folds = [];
  for (let i = 1; i <= 4; i += 1) folds.push(makeFold(i, longDesc(i)));
  const res = renderHistoryLayers({ folds, contextWindowTokens: 100000 }); // B=2500, 段1 1500

  // 段 1：每行约 608 token ⇒ 折 4、3 共 1216 装得下，折 2 溢出 ⇒ 停在折 2。
  // 段 2（预算 750）：折 2、1 都有 title ⇒ 各 11 token 进段 2。段 3 空。
  const expected = [
    ...folds.slice(0, 2).map(ttlLine),
    ...folds.slice(2).map(detLine),
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.budgetTokens, 2500);
  assert.equal(res.layers.detailed.entries, 2);
  assert.equal(res.layers.detailed.tokens, 1216);
  assert.equal(res.layers.distant.entries, 2);
  assert.equal(res.layers.distant.tokens, 22);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.degradeReason, undefined); // 段 1 非空 ⇒ 不触发降级

  // 没有半条：每行都从「第 」起头；留在段 1 的（折 3、4）以完整 description 收尾。
  for (const line of res.text.split("\n")) {
    assert.match(line, /^第 \d+–\d+ 轮/);
  }
  for (const fold of folds.slice(2)) {
    assert.ok(res.text.includes(fold.description), `折 ${fold.seq} 的 description 必须完整在场`);
  }
});

test("判据4 分组行：30 折 ⇒ 段1两折+段2三折+剩下 25 折成 3 组；预算紧从最老组丢", () => {
  const folds = [];
  for (let i = 1; i <= 30; i += 1) folds.push(makeFold(i, mediumDesc(i), true, [i, i], longTitle(i)));

  // ctx=20000 ⇒ B=500：段 1（300）每行约 111 ⇒ 装折 30、29（222）；段 2（150）每行约 49 ⇒
  // 装折 28、27、26（150，第 4 条溢出）；剩下折 1..25 ⇒ 3 组，分组预算 200 全装得下。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 20000 });
  assert.equal(res.budgetTokens, 500);
  const expected = [
    grpLine(1, 10, 10),
    grpLine(11, 20, 10),
    grpLine(21, 25, 5),
    ...folds.slice(25, 28).map(ttlLine), // 折 26..28
    ...folds.slice(28).map(detLine), // 折 29、30
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.layers.detailed.entries, 2);
  assert.equal(res.layers.detailed.tokens, 222);
  assert.equal(res.layers.distant.entries, 3);
  assert.equal(res.layers.distant.tokens, 150);
  assert.equal(res.layers.grouped.entries, 3);
  assert.equal(res.layers.grouped.tokens, 36);
  assert.equal(res.degradeReason, undefined);

  // 预算紧（ctx=12800 ⇒ B=320，分组档 32 < 3 条 ×12）⇒ 丢最老组，保最新两组。
  const tight = renderHistoryLayers({ folds, contextWindowTokens: 12800 });
  assert.equal(tight.budgetTokens, 320);
  assert.equal(tight.layers.detailed.entries, 1); // 段 1（192）只装得下折 30（111）
  assert.equal(tight.layers.distant.entries, 1); // 段 2（96）只装得下折 29（50，第二条 100 溢出）
  assert.equal(tight.layers.grouped.entries, 2);
  assert.equal(tight.layers.grouped.tokens, 24);
  const tightExpected = [
    grpLine(11, 20, 10),
    grpLine(21, 28, 8),
    ttlLine(folds[28]),
    detLine(folds[29]),
  ].join("\n");
  assert.equal(tight.text, tightExpected);
  assert.ok(!tight.text.includes(grpLine(1, 10, 10)));
});

test("判据5 cannotFit：ctx=100（B=2）⇒ 不许返回空，text 带说明行", () => {
  const folds = [makeFold(1, shortDesc(1)), makeFold(2, shortDesc(2))];
  const res = renderHistoryLayers({ folds, board: "白板内容", contextWindowTokens: 100 });

  assert.equal(res.budgetTokens, 2);
  assert.equal(res.cannotFit, true);
  assert.equal(res.degradeReason, undefined); // 三档全空由 cannotFit 表达
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 0);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.text, "白板内容\n\n（历史层：预算装不下任何记录）");

  const noBoard = renderHistoryLayers({ folds, contextWindowTokens: 100 });
  assert.equal(noBoard.text, "（历史层：预算装不下任何记录）");
  assert.ok(noBoard.text.length > 0);
});

test("判据6 确定性：同一输入连调两次输出逐字相同", () => {
  const folds = [];
  for (let i = 1; i <= 12; i += 1) {
    folds.push(makeFold(i, i % 3 === 0 ? longDesc(i) : shortDesc(i), i % 4 !== 0));
  }
  const args = { folds, board: BOARD, contextWindowTokens: 97000 };
  assert.deepEqual(renderHistoryLayers(args), renderHistoryLayers(args));
});

test("判据7 不重写旧行：调用前后 folds 数组逐字未变", () => {
  const folds = [];
  for (let i = 1; i <= 5; i += 1) folds.push(makeFold(i, longDesc(i), i % 2 === 1));
  const before = JSON.stringify(folds);
  renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 200000 });
  renderHistoryLayers({ folds, contextWindowTokens: 137 });
  assert.equal(JSON.stringify(folds), before);
});

test("判据8 folds 为空：text 只剩 board；无 board 则空串；各档 0", () => {
  const withBoard = renderHistoryLayers({ folds: [], board: BOARD, contextWindowTokens: 200000 });
  assert.equal(withBoard.text, BOARD);
  assert.equal(withBoard.budgetTokens, 5000);
  assert.equal(withBoard.degradeReason, undefined);
  assert.equal(withBoard.cannotFit, false);
  for (const layer of ["detailed", "distant", "grouped"]) {
    assert.equal(withBoard.layers[layer].entries, 0);
    assert.equal(withBoard.layers[layer].tokens, 0);
  }

  const bare = renderHistoryLayers({ folds: [], contextWindowTokens: 200000 });
  assert.equal(bare.text, "");
});

test("判据9 不重叠：12 折 ⇒ 段1装4条 + 段2装3条 + 剩下5折成1组，每个轮次区间至多出现一次", () => {
  const folds = [];
  for (let i = 1; i <= 12; i += 1) folds.push(makeFold(i, tinyDesc(i), true, null, longTitle(i)));
  // ctx=20000 ⇒ B=500：段 1（300）每行约 61 ⇒ 装折 12..9（244，折 8 的 305 溢出）；
  // 段 2（150）每行约 49 ⇒ 装折 8、7、6（147，折 5 的 196 溢出）；剩下折 1..5 ⇒ 1 组。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 20000 });
  const expected = [
    grpLine(1, 10, 5),
    ...folds.slice(5, 8).map(ttlLine), // 折 6..8
    ...folds.slice(8).map(detLine), // 折 9..12
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.layers.detailed.entries, 4);
  assert.equal(res.layers.detailed.tokens, 244);
  assert.equal(res.layers.distant.entries, 3);
  assert.equal(res.layers.distant.tokens, 147);
  assert.equal(res.layers.grouped.entries, 1);
  assert.equal(res.layers.grouped.tokens, 12);

  // 核心不变量：正则收集所有 `第 a–b 轮`，无重复。
  const pairs = roundPairs(res.text);
  assert.equal(new Set(pairs).size, pairs.length, `轮次区间不得重复出现：${pairs.join(",")}`);
  // 段 2/段 1 的 7 折各以自身区间恰好出现一次；段 3 的 5 折只以组合区间 1–10 出现，
  // 各自的单折区间（1–2、3–4、5–6、7–8、9–10）不得再单独现身。
  assert.deepEqual(pairs, [
    "1–10", "11–12", "13–14", "15–16", "17–18", "19–20", "21–22", "23–24",
  ]);
  for (const own of ["1–2", "3–4", "5–6", "7–8", "9–10"]) {
    assert.ok(!pairs.includes(own), `被分组覆盖的折不得再单独出现：第 ${own} 轮`);
  }
});

test("判据10 段2遇无 title 就停：段1后第一个折没 title ⇒ 段2为空、它和更老的折进段3", () => {
  const folds = [];
  for (let i = 1; i <= 12; i += 1) {
    if (i === 8) folds.push(makeFold(i, stopDesc(i), false)); // 段 1 溢出的第一个折：模型没给 title
    else if (i >= 9) folds.push(makeFold(i, tinyDesc(i), true, null, longTitle(i)));
    else folds.push(makeFold(i, tinyDesc(i), true)); // 更老的折都有（短）title
  }
  // 段 1（300）装折 12..9（244）；折 8 的 det 行 67 ⇒ 311 溢出。段 2 走到折 8：没 title ⇒
  // **当场停**（不许跳过它去捞折 7..1）⇒ 段 2 为空。折 1..8 全进段 3：一组 8 折。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 20000 });
  const expected = [
    grpLine(1, 16, 8),
    ...folds.slice(8).map(detLine), // 折 9..12
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.layers.distant.entries, 0);
  assert.equal(res.layers.distant.tokens, 0);
  assert.equal(res.layers.detailed.entries, 4);
  assert.equal(res.layers.detailed.tokens, 244);
  assert.equal(res.layers.grouped.entries, 1);
  assert.equal(res.layers.grouped.tokens, 12);
  assert.equal(res.degradeReason, undefined); // 段 1 非空 ⇒ 不算降级

  // 折 8 与更老的折只在分组行里（各自身区间不得单独现身，短 title 不得被捞进段 2）。
  for (const f of folds.slice(0, 7)) {
    assert.ok(!res.text.includes(ttlLine(f)), `${f.title} 的 title 行不得出现在段 2`);
  }
  assert.ok(!res.text.includes("第 15–16 轮 · "));
  assert.ok(!res.text.includes(stopDesc(8))); // 折 8 不进段 1，其 description 不整段出现
  const pairs = roundPairs(res.text);
  assert.deepEqual(pairs, ["1–16", "17–18", "19–20", "21–22", "23–24"]);
});

// ── 判据 11–13（261129 主 agent 补：worker 交付时明说这三格没钉）────────────

test("判据11 降级 no_description_fit：段 1 一条都装不下、段 2 兜住，分组行被剔出", () => {
  // B = floor(2000*0.025) = 50 ⇒ detailed 30 / distant 15 / grouped 5
  // description 每条 4000 字符 ⇒ 段 1 一条都塞不进；title 行 13 tok ⇒ 段 2 只装得下 1 条。
  const folds = [makeFold(1, "x".repeat(4000)), makeFold(2, "y".repeat(4000))];
  const res = renderHistoryLayers({ folds, contextWindowTokens: 2000 });
  assert.equal(res.degradeReason, "no_description_fit");
  assert.equal(res.cannotFit, false);
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 1);
  // 降级是**互斥**的：只给 title 层，分组行不进 text（§3.5「只给 title」）。
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.text, ttlLine(folds[1]));
});

test("判据12 cannotFit：连分组行都装不下 ⇒ 显式失败，text 只剩说明行", () => {
  // 12 折全无 title（段 2 无候选）+ description 很长（段 1 空）⇒ 段 3 的组行也装不下。
  const folds = [];
  for (let i = 1; i <= 12; i += 1) {
    folds.push({ seq: i, fromRound: i * 5 - 4, toRound: i * 5, description: "z".repeat(4000) });
  }
  const res = renderHistoryLayers({ folds, contextWindowTokens: 2000 });
  assert.equal(res.cannotFit, true);
  // cannotFit 由布尔表达，不借用 degradeReason（两者不是同一件事）。
  assert.equal(res.degradeReason, undefined);
  assert.equal(res.text, "（历史层：预算装不下任何记录）");
});

test("判据13 函数**不排序**：调用方必须按 seq 升序传入，乱序输入就按乱序渲染", () => {
  // 形状稿要求 folds 按 seq 升序；本函数不做排序（排序是读侧的事，见 §1.4「身份是 PK」）。
  // 这一格把「不排序」钉成契约：传入倒序 ⇒ 末位元素被当成「最新」。
  const a = makeFold(1, shortDesc(1));
  const b = makeFold(2, shortDesc(2));
  const inOrder = renderHistoryLayers({ folds: [a, b], contextWindowTokens: 200000 });
  const reversed = renderHistoryLayers({ folds: [b, a], contextWindowTokens: 200000 });
  assert.equal(inOrder.text, `${detLine(a)}\n${detLine(b)}`);
  assert.equal(reversed.text, `${detLine(b)}\n${detLine(a)}`);
});
