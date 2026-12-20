// @ts-check
// 工单 261129-02：四层历史渲染（形状稿 §3.1–3.5，docs/design/2026-11-27-context-and-fold-shape.md）。
// 纯函数判据，零 LLM、零 npm 依赖。每格钉具体字面（整段文本 assert.equal），不只断「包含」。
//
// 算法口径（261129-02 第二版修正）：
//   §3.2「从最新一折往回：①60%B 给 description ②30%B 给 title ③剩下给分组行」= **一次往回走、
//   切成三段互不重叠**；**但分组行先保**（§3.4 硬前提 4）：组行装不进分组余额时**从详细段最老
//   的一端借预算**，被借出的折退回待分组池 ⇒ 不变量是「每个折**恰好**出现一次」，不是「至多一次」。
//   §3.5 降级第一档 = 「最新一条 description」= 只给正文不给 title（详细段里带 title 的完整行
//   装不下时改试裸正文形态，装上即结束详细段）。
//   §1.5 真实折叠区间可能有缺口 ⇒ 组内不连续的组行加后缀 `（不连续）`。
//   输入归一化：空白 description ⇒ 无正文；空白 title ⇒ 无 title。
//
// 判据（23 格）：issue #1195 把窗口比例从 2.5% 改到 4%、绝对上界从 1500 改到 32000 ⇒ 前面各格原本靠
// 「绝对上界夹到 1500」拿到的那一档预算，现在靠按比例回缩的 `contextWindowTokens`（同档 B）拿到，
// 字面断言与档位结构逐字不变；新口径的数字由判据 23 单独钉住。
//   1. 完整三层：8 折、ctx=37500 ⇒ 段 1 七折 + 段 2 一折（折 1）、段 3 空，整段 text 逐字相等；
//   2. title 缺失的折在段 1 用无标题形态（§3.4 硬前提 1：不许顶替），仍完整在场；
//   3. 降档不夹断：description 每条约 600 token ⇒ 段 1 只装 2 条、段 2 兜住溢出折，且没有半条；
//   4. 分组行 + 借预算（**期望值因 ①/② 变了**）：30 折 ctx=12500 ⇒ 段 1 三折（折 28 走裸正文
//      形态）+ 段 2 三折 + 3 组；ctx=8000 分组档只剩 32 ⇒ **不丢最老组**，改借段 1 最老一条；
//   5. cannotFit：ctx=62（B=2）⇒ cannotFit=true，text 带说明行、不为空；
//   6. 确定性：同一输入连调两次输出逐字相同；
//   7. 不重写旧行（§3.1）：调用前后 folds 数组 JSON 逐字相等；
//   8. folds 为空 ⇒ text 只剩 board（无 board 则空串），各档 0；
//   9. 不重叠 + 不遗漏（**期望值变了**）：12 折 ⇒ 段 1 五条（含折 8 裸正文）+ 段 2 三条 + 1 组；
//      正则收集所有 `第 a–b 轮` 断言无重复，且 12 折全部有归属；
//  10. 段 2 遇无 title 就停：段 2 为空，它和更老的折落进段 3（变异：break 改 continue ⇒ 红）；
//  11. 兜底·塌缩行（**期望值因本轮兜底改动重算**）：段 1 空、组行装不下、连塌缩行也装不下
//      ⇒ cannotFit（显式失败，不静默丢折；旧「只保最新 1 组」已删）；
//  12. 塌缩行也装不下（**期望值因本轮重算**）：ctx=1250 与 ctx=250 都 ⇒ cannotFit（旧版 ctx=1250 保 1 组）；
//  13. 函数**不排序**：乱序输入按乱序渲染；
//  14. ①新增·覆盖不变量：30 折 ctx=8000 ⇒ 每一折恰好有一个归属行、至少一条组行
//      （变异：短路「从 detailed 借预算」⇒ 本格必须红）；
//  15. ①新增·工单现场：10 折 / 折 8 无 title / desc 600 字 / ctx=5000 ⇒ 轮 1–100 全被覆盖；
//  16. ②新增·§3.5 首级降级：带 title 的完整行装不下 ⇒ 用裸正文形态，且详细段到此为止；
//  17. ③新增·缺口标记（**本版改走正常组行路径**）：无 title + desc 很长、ctx=5000 ⇒ 4 折全进组行
//      ⇒ 组行带 `（不连续）`；连续组不带（变异：缺口判定恒 false ⇒ 本格必须红）；
//  18. ④新增·空串/纯空白 description ⇒ 当作没有正文（不许出现 `第 a–b 轮：` 空壳）；
//  19. ④新增·纯空白 title ⇒ 当作没有 title（走无标题形态，且**不进** title 层）。
//  20. 本轮新增·属性判据（硬不变量）：mulberry32(0x12345) 固定种子 200 组（折数 1..40、跨度 1..12 轮、
//      30% 无 title、20% 空 desc、ctx 在 [62,1250,5000,12500,37500] 轮换）⇒ cannotFit 或全覆盖每折每轮
//      （变异：短路塌缩行、退回「只保最新 1 组」⇒ 本格必须红，报出丢轮次的组数）；
//  21. 本轮新增·塌缩行专格：40 折 ctx=1875 ⇒ 组行总代价 49 超预算、但一行塌缩行 25 装得下 ⇒
//      text 恰好一行 `第 1–120 轮 · 共 40 折（预算不足，未展开）`，且覆盖未渲染部分的完整区间 1–120。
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
/** 中等描述（判据 4/14 用：段 1 每行约 111 token ⇒ 300 预算只装得下 2 条）。 */
const mediumDesc = (i) => `描述${i}${"内容段落补充说明。".repeat(4)}`;
/** 短描述（判据 9/10/16 用：配长 title 后段 1 每行约 61 token、裸正文约 18）。 */
const tinyDesc = (i) => `描述${i}内容段落。`;
/** 折 8（判据 10）的长描述：det 行 67 token，段 1 剩 56 ⇒ 恰好挤不进，落进段 2 门口。 */
const stopDesc = (i) => `描述${i}${"内容段落补充说明。".repeat(4)}`;
/** 加长 title（判据 4/9/10/16：title 行约 49 token ⇒ distant 150 只装 3 条）。 */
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
/** §3.5 首级降级形态：只给正文、不给 title（工单 ②）。 */
const bareLine = (f) => `第 ${f.fromRound}–${f.toRound} 轮：${f.description}`;
const ttlLine = (f) => `第 ${f.fromRound}–${f.toRound} 轮 · ${f.title}`;
const grpLine = (a, b, n) => `第 ${a}–${b} 轮 · 共 ${n} 折`;
/** 组内区间有缺口时的组行（工单 ③）。 */
const grpGap = (a, b, n) => `第 ${a}–${b} 轮 · 共 ${n} 折（不连续）`;

/** 收集 text 里所有 `第 a–b 轮` 区间（分组行与单折行共用该形状）。 */
const roundPairs = (text) => [...text.matchAll(/第 (\d+)–(\d+) 轮/g)].map((m) => `${m[1]}–${m[2]}`);

/**
 * ①的核心不变量：**每个折恰好出现一次**——每个折的区间必须被**恰好一个**渲染区间完整覆盖，
 * 且所有渲染区间合起来必须盖住全部被折轮次（组行覆盖也算，只要能推出每一折都有归属）。
 *
 * @param {string} text
 * @param {Array<{ fromRound: number, toRound: number }>} folds
 */
function assertEveryFoldCoveredOnce(text, folds) {
  const pairs = roundPairs(text).map((p) => p.split("–").map(Number));
  for (const fold of folds) {
    const owners = pairs.filter(([a, b]) => a <= fold.fromRound && fold.toRound <= b);
    assert.equal(
      owners.length,
      1,
      `折 ${fold.seq}（第 ${fold.fromRound}–${fold.toRound} 轮）的归属行数必须恰好 1，实得 ${owners.length}：`
      + `${owners.map(([a, b]) => `${a}–${b}`).join(",")}`,
    );
  }
  // 轮次层面的并集：不许有缺口（组行覆盖的轮次也算覆盖）。
  const covered = new Set();
  for (const [a, b] of pairs) {
    for (let r = a; r <= b; r += 1) covered.add(r);
  }
  for (const fold of folds) {
    for (let r = fold.fromRound; r <= fold.toRound; r += 1) {
      assert.ok(covered.has(r), `第 ${r} 轮（折 ${fold.seq}）没有任何归属行`);
    }
  }
}

test("判据1 完整三层：8 折 / ctx=37500 ⇒ 段1七折 + 段2一折，整段 text 逐字相等", () => {
  const folds = [];
  for (let i = 1; i <= 8; i += 1) folds.push(makeFold(i, shortDesc(i)));
  const res = renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 37500 });

  // 段 1（预算 900 = floor(1500×0.6)）：每行约 411 ⇒ 装折 8、7（822），折 6 溢出即停。
  // 段 2（预算 450）：折 6..1 都有 title ⇒ 各 11 token，6 条共 66 装得下 ⇒ 进段 2。段 3：无剩余折 ⇒ 空。
  const expected = [
    BOARD,
    [
      ...folds.slice(0, 6).map(ttlLine), // 折 1..6
      ...folds.slice(6).map(detLine),    // 折 7、8
    ].join("\n"),
  ].join("\n\n");

  assert.equal(res.text, expected);
  assert.equal(res.budgetTokens, 1500);
  assert.equal(res.layers.detailed.entries, 2);
  assert.equal(res.layers.detailed.tokens, 822);
  assert.equal(res.layers.distant.entries, 6);
  assert.equal(res.layers.distant.tokens, 66);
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
  const res = renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 37500 });

  // B = floor(37500×4%) = 1500（issue #1195 改了比例＋绝对上界，这里不再是「被夹住」）：段 1（900）装折 8、7（822）⇒ 折 6（无 title，裸正文 406）溢出即停；
  // 段 2（450）走到折 6（无 title）当场停 ⇒ 段 2 空；折 1..6 全落段 3 ⇒ 1 条组行（§3.4 不许给
  // 无 title 的折顶造 title，故折 3、6 只进组行、不出现「轮 · 标题」形状）。
  const expected = [
    BOARD,
    [
      grpLine(1, 12, 6),
      ...folds.slice(6).map(detLine),
    ].join("\n"),
  ].join("\n\n");
  assert.equal(res.text, expected);

  // 折 3、6 没有 title ⇒ 渲染里绝不出现「第 5–6 轮 · …」「第 11–12 轮 · …」的顶替形状。
  assert.ok(!res.text.includes("第 5–6 轮 · "));
  assert.ok(!res.text.includes("第 11–12 轮 · "));
  // 折 3、6 由组行 1–12 兜住（不丢折）；折 7、8 走详细段完整形态。
  assert.deepEqual(roundPairs(res.text), ["1–12", "13–14", "15–16"]);
  assert.equal(res.layers.distant.entries, 0);
  assert.equal(res.layers.distant.tokens, 0);
  assert.equal(res.layers.detailed.entries, 2);
  assert.equal(res.layers.detailed.tokens, 822);
  assert.equal(res.layers.grouped.entries, 1);
  assert.equal(res.layers.grouped.tokens, 12);
  assertEveryFoldCoveredOnce(res.text, folds);
});

test("判据3 降档不夹断：约 600 token 的 description 只装 2 条，且没有半条", () => {
  const folds = [];
  for (let i = 1; i <= 4; i += 1) folds.push(makeFold(i, longDesc(i)));
  const res = renderHistoryLayers({ folds, contextWindowTokens: 37500 }); // B=1500, 段1 900

  // B = floor(37500×4%) = 1500 ⇒ 段 1（900）每行 608 ⇒ 只装折 4（608），折 3 溢出即停（**不夹断**）。
  // 段 2（预算 450）：折 3、2、1 都有 title ⇒ 各 11 token，共 33 进段 2。段 3 空。
  const expected = [
    ...folds.slice(0, 3).map(ttlLine), // 折 1..3
    ...folds.slice(3).map(detLine),    // 折 4
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.budgetTokens, 1500);
  assert.equal(res.layers.detailed.entries, 1);
  assert.equal(res.layers.detailed.tokens, 608);
  assert.equal(res.layers.distant.entries, 3);
  assert.equal(res.layers.distant.tokens, 33);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.degradeReason, undefined); // 段 1 非空 ⇒ 不触发降级

  // 没有半条：每行都从「第 」起头；留在段 1 的（折 4）以完整 description 收尾。
  for (const line of res.text.split("\n")) {
    assert.match(line, /^第 \d+–\d+ 轮/);
  }
  for (const fold of folds.slice(3)) {
    assert.ok(res.text.includes(fold.description), `折 ${fold.seq} 的 description 必须完整在场`);
  }
});

test("判据4 分组行先保：30 折 ⇒ ctx=12500 三组 + 段1三折（折28 裸正文）；ctx=8000 借段1预算不丢最老组", () => {
  const folds = [];
  for (let i = 1; i <= 30; i += 1) folds.push(makeFold(i, mediumDesc(i), true, [i, i], longTitle(i)));

  // ctx=12500 ⇒ B=500：段 1（300）完整行约 111 ⇒ 装折 30、29（222）；折 28 的完整行 333 溢出
  // ⇒ §3.5 首级降级：裸正文行 68 ⇒ 290 装得下 ⇒ 段 1 三条（折 28 无 title）；段 2（150）装
  // 折 27、26、25（150）；剩下折 1..24 ⇒ 3 组（分组预算 200 装得下，不需要借）。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 12500 });
  assert.equal(res.budgetTokens, 500);
  const expected = [
    grpLine(1, 10, 10),
    grpLine(11, 20, 10),
    grpLine(21, 24, 4),
    ...folds.slice(24, 27).map(ttlLine), // 折 25..27
    bareLine(folds[27]), // 折 28：只给正文（②）
    ...folds.slice(28).map(detLine), // 折 29、30
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.layers.detailed.entries, 3);
  assert.equal(res.layers.detailed.tokens, 290);
  assert.equal(res.layers.distant.entries, 3);
  assert.equal(res.layers.distant.tokens, 150);
  assert.equal(res.layers.grouped.entries, 3);
  assert.equal(res.layers.grouped.tokens, 36);
  assert.equal(res.degradeReason, undefined);
  assertEveryFoldCoveredOnce(res.text, folds);

  // 预算紧（ctx=8000 ⇒ B=320，分组档 32 < 3 条 ×12）⇒ **不再丢最老组**：从段 1 借最老一条
  // （折 29 的裸正文行 68）⇒ 分组可用 32+68=100 ⇒ 三组全在，30 折一个不少。
  const tight = renderHistoryLayers({ folds, contextWindowTokens: 8000 });
  assert.equal(tight.budgetTokens, 320);
  assert.equal(tight.layers.detailed.entries, 1); // 借出折 29 的裸正文行 ⇒ 只剩折 30（111）
  assert.equal(tight.layers.distant.entries, 1); // 段 2（96）装折 29（50），折 28 的 100 溢出
  assert.equal(tight.layers.grouped.entries, 3);
  assert.equal(tight.layers.grouped.tokens, 36);
  const tightExpected = [
    grpLine(1, 10, 10),
    grpLine(11, 20, 10),
    grpLine(21, 28, 8),
    ttlLine(folds[28]),
    detLine(folds[29]),
  ].join("\n");
  assert.equal(tight.text, tightExpected);
  assert.ok(tight.text.includes(grpLine(1, 10, 10)), "老组行必须还在：老折不许无声消失");
  assertEveryFoldCoveredOnce(tight.text, folds);
});

test("判据5 cannotFit：ctx=62（B=2）⇒ 不许返回空，text 带说明行", () => {
  const folds = [makeFold(1, shortDesc(1)), makeFold(2, shortDesc(2))];
  const res = renderHistoryLayers({ folds, board: "白板内容", contextWindowTokens: 62 });

  assert.equal(res.budgetTokens, 2);
  assert.equal(res.cannotFit, true);
  assert.equal(res.degradeReason, undefined); // 三档全空由 cannotFit 表达
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 0);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.text, "白板内容\n\n（历史层：预算装不下任何记录）");

  const noBoard = renderHistoryLayers({ folds, contextWindowTokens: 62 });
  assert.equal(noBoard.text, "（历史层：预算装不下任何记录）");
  assert.ok(noBoard.text.length > 0);
});

test("判据6 确定性：同一输入连调两次输出逐字相同", () => {
  const folds = [];
  for (let i = 1; i <= 12; i += 1) {
    folds.push(makeFold(i, i % 3 === 0 ? longDesc(i) : shortDesc(i), i % 4 !== 0));
  }
  const args = { folds, board: BOARD, contextWindowTokens: 60625 };
  assert.deepEqual(renderHistoryLayers(args), renderHistoryLayers(args));
});

test("判据7 不重写旧行：调用前后 folds 数组逐字未变", () => {
  const folds = [];
  for (let i = 1; i <= 5; i += 1) folds.push(makeFold(i, longDesc(i), i % 2 === 1));
  const before = JSON.stringify(folds);
  renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 37500 });
  renderHistoryLayers({ folds, contextWindowTokens: 137 });
  assert.equal(JSON.stringify(folds), before);
});

test("判据8 folds 为空：text 只剩 board；无 board 则空串；各档 0", () => {
  const withBoard = renderHistoryLayers({ folds: [], board: BOARD, contextWindowTokens: 37500 });
  assert.equal(withBoard.text, BOARD);
  assert.equal(withBoard.budgetTokens, 1500);
  assert.equal(withBoard.degradeReason, undefined);
  assert.equal(withBoard.cannotFit, false);
  for (const layer of ["detailed", "distant", "grouped"]) {
    assert.equal(withBoard.layers[layer].entries, 0);
    assert.equal(withBoard.layers[layer].tokens, 0);
  }

  const bare = renderHistoryLayers({ folds: [], contextWindowTokens: 37500 });
  assert.equal(bare.text, "");
});

test("判据9 不重叠也不遗漏：12 折 ⇒ 段1五条（折8裸正文）+ 段2三条 + 剩下4折成1组", () => {
  const folds = [];
  for (let i = 1; i <= 12; i += 1) folds.push(makeFold(i, tinyDesc(i), true, null, longTitle(i)));
  // ctx=12500 ⇒ B=500：段 1（300）每行约 61 ⇒ 装折 12..9（244）；折 8 的完整行 305 溢出 ⇒
  // 裸正文行 18 ⇒ 262 装得下 ⇒ 段 1 五条并以裸正文收尾（②）。
  // 段 2（150）每行约 49 ⇒ 装折 7、6、5（147，折 4 的 196 溢出）；剩下折 1..4 ⇒ 1 组。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 12500 });
  const expected = [
    grpLine(1, 8, 4),
    ...folds.slice(4, 7).map(ttlLine), // 折 5..7
    bareLine(folds[7]), // 折 8：只给正文（②）
    ...folds.slice(8).map(detLine), // 折 9..12
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.layers.detailed.entries, 5);
  assert.equal(res.layers.detailed.tokens, 262);
  assert.equal(res.layers.distant.entries, 3);
  assert.equal(res.layers.distant.tokens, 147);
  assert.equal(res.layers.grouped.entries, 1);
  assert.equal(res.layers.grouped.tokens, 11);

  // 核心不变量：正则收集所有 `第 a–b 轮`，无重复，且 12 折恰好各有一个归属行。
  const pairs = roundPairs(res.text);
  assert.equal(new Set(pairs).size, pairs.length, `轮次区间不得重复出现：${pairs.join(",")}`);
  assert.deepEqual(pairs, [
    "1–8", "9–10", "11–12", "13–14", "15–16", "17–18", "19–20", "21–22", "23–24",
  ]);
  for (const own of ["1–2", "3–4", "5–6", "7–8"]) {
    assert.ok(!pairs.includes(own), `被分组覆盖的折不得再单独出现：第 ${own} 轮`);
  }
  assertEveryFoldCoveredOnce(res.text, folds);
});

test("判据10 段2遇无 title 就停：段1后第一个折没 title ⇒ 段2为空、它和更老的折进段3", () => {
  const folds = [];
  for (let i = 1; i <= 12; i += 1) {
    if (i === 8) folds.push(makeFold(i, stopDesc(i), false)); // 段 1 溢出的第一个折：模型没给 title
    else if (i >= 9) folds.push(makeFold(i, tinyDesc(i), true, null, longTitle(i)));
    else folds.push(makeFold(i, tinyDesc(i), true)); // 更老的折都有（短）title
  }
  // 段 1（300）装折 12..9（244）；折 8 的 det 行 67 ⇒ 311 溢出，且它没 title ⇒ **没有裸正文
  // 之外的第二种形态**（②只适用于带 title 的完整行）⇒ 当场停。段 2 走到折 8：没 title ⇒
  // **当场停**（不许跳过它去捞折 7..1）⇒ 段 2 为空。折 1..8 全进段 3：一组 8 折。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 12500 });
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
  assertEveryFoldCoveredOnce(res.text, folds);
});

test("判据11 兜底：段 1 空、组行装不下、连塌缩行也装不下 ⇒ cannotFit（显式失败，不静默丢折）", () => {
  // B = floor(1250*0.04) = 50 ⇒ detailed 30 / distant 15 / grouped 5。
  // description 每条 4000 字符 ⇒ 段 1 一条都塞不进（detailed 全空 ⇒ freed=0）。
  // 兜底：让 title 档预算给组行 ⇒ 可用 = grouped 5 + distant 15 = 20。旧版只保最新 1 组
  // `第 1–4 轮 · 共 2 折`（11 ≤ 20）看起来装得下，但多组时会丢更老的组；新版改为一条
  // 塌缩行 `第 1–4 轮 · 共 2 折（预算不足，未展开）`（代价 24）> 20 ⇒ 连塌缩行都装不下
  // ⇒ cannotFit（显式失败，不静默丢折）。这不再以「只保最新 1 组」的代价换“零历史”。
  const folds = [makeFold(1, "x".repeat(4000)), makeFold(2, "y".repeat(4000))];
  const res = renderHistoryLayers({ folds, contextWindowTokens: 1250 });
  assert.equal(res.cannotFit, true);
  assert.equal(res.degradeReason, undefined); // cannotFit 与降级互斥
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 0);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.text, "（历史层：预算装不下任何记录）");
});

test("判据12 塌缩行也装不下 ⇒ cannotFit（ctx=1250 与 ctx=250 都显式失败，不静默丢）", () => {
  // 12 折全无 title（段 2 无候选）+ description 很长（段 1 空 ⇒ freed=0）。
  const folds = [];
  for (let i = 1; i <= 12; i += 1) {
    folds.push({ seq: i, fromRound: i * 5 - 4, toRound: i * 5, description: "z".repeat(4000) });
  }

  // ctx=1250 ⇒ B=50、可用 = grouped 5 + distant 15 = 20。旧版保最新 1 组 `第 51–60 轮 · 共 2 折`
  // （12 ≤ 20）但丢了折 1..10；新版塌缩行 `第 1–60 轮 · 共 12 折（预算不足，未展开）` 代价 25 > 20
  // ⇒ cannotFit。宁可显式失败，也不拿「只保最新 1 组」丢 10 折。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 1250 });
  assert.equal(res.cannotFit, true);
  assert.equal(res.degradeReason, undefined);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.text, "（历史层：预算装不下任何记录）");

  // ctx=250 ⇒ B=10、可用更小 ⇒ 连塌缩行也装不下 ⇒ 显式失败。
  const tiny = renderHistoryLayers({ folds, contextWindowTokens: 250 });
  assert.equal(tiny.budgetTokens, 10);
  assert.equal(tiny.cannotFit, true);
  // cannotFit 由布尔表达，不借用 degradeReason（两者不是同一件事）。
  assert.equal(tiny.degradeReason, undefined);
  assert.equal(tiny.text, "（历史层：预算装不下任何记录）");
});

test("判据13 函数**不排序**：调用方必须按 seq 升序传入，乱序输入就按乱序渲染", () => {
  // 形状稿要求 folds 按 seq 升序；本函数不做排序（排序是读侧的事，见 §1.4「身份是 PK」）。
  // 这一格把「不排序」钉成契约：传入倒序 ⇒ 末位元素被当成「最新」。
  const a = makeFold(1, shortDesc(1));
  const b = makeFold(2, shortDesc(2));
  const inOrder = renderHistoryLayers({ folds: [a, b], contextWindowTokens: 37500 });
  const reversed = renderHistoryLayers({ folds: [b, a], contextWindowTokens: 37500 });
  assert.equal(inOrder.text, `${detLine(a)}\n${detLine(b)}`);
  assert.equal(reversed.text, `${detLine(b)}\n${detLine(a)}`);
});

// ── 判据 14–19（工单 261129-02 四项修复各自的钉子）────────────────────────

test("判据14 ①覆盖不变量：30 折 ctx=8000 ⇒ 每折恰好一个归属行 + 至少一条组行", () => {
  // 分组档只剩 32、三组要 36 ⇒ 必须从段 1 借预算（而不是丢最老组）。
  // 变异：把「kept > 0 ⇒ 借一条」短路掉 ⇒ 老折 1..20 只剩「最新 1 组」⇒ 本格必须红。
  const folds = [];
  for (let i = 1; i <= 30; i += 1) folds.push(makeFold(i, mediumDesc(i), true, [i, i], longTitle(i)));
  const res = renderHistoryLayers({ folds, contextWindowTokens: 8000 });

  assert.ok(res.layers.grouped.entries >= 1, "§3.4 硬前提 4：必须有分组行");
  assertEveryFoldCoveredOnce(res.text, folds);
  // 借来的额度确实落到了组行上：分组档名义只有 32，实得 36。
  assert.equal(res.layers.grouped.tokens, 36);
  assert.ok(res.layers.grouped.tokens > 32, "组行总代价超过分组档时必须靠借 detailed 预算兜住");
  assert.equal(res.text, [
    grpLine(1, 10, 10),
    grpLine(11, 20, 10),
    grpLine(21, 28, 8),
    ttlLine(folds[28]),
    detLine(folds[29]),
  ].join("\n"));
});

test("判据15 ①工单现场：10 折 / 折 8 无 title / desc 600 字 / ctx=5000 ⇒ 轮 1–100 全覆盖", () => {
  const folds = [];
  for (let i = 1; i <= 10; i += 1) {
    folds.push(makeFold(i, "d".repeat(600), i !== 8, [(i - 1) * 10 + 1, i * 10]));
  }
  // B=200 ⇒ detailed 120 / distant 60 / grouped 20：desc 行远超 120 ⇒ 段 1 空；段 2 装折 10、9
  // （23），折 8 没 title ⇒ 停；折 1..8 成一组 `第 1–80 轮 · 共 8 折`（12 ≤ 20）。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 5000 });
  assert.equal(res.budgetTokens, 200);
  assert.equal(res.degradeReason, "no_description_fit");
  assert.equal(res.cannotFit, false);
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 2);
  assert.equal(res.layers.distant.tokens, 23);
  assert.equal(res.layers.grouped.entries, 1);
  assert.equal(res.layers.grouped.tokens, 12);
  assert.equal(res.text, [grpLine(1, 80, 8), ttlLine(folds[8]), ttlLine(folds[9])].join("\n"));

  // 硬判据：折 1–10（轮 1–100）每一折都有归属，且 text 里至少一条分组行。
  assert.ok(res.layers.grouped.entries >= 1);
  assertEveryFoldCoveredOnce(res.text, folds);
  assert.deepEqual(roundPairs(res.text), ["1–80", "81–90", "91–100"]);
});

test("判据16 ②§3.5 首级降级：带 title 的完整行装不下 ⇒ 只给正文，且详细段到此为止", () => {
  const folds = [];
  for (let i = 1; i <= 4; i += 1) folds.push(makeFold(i, tinyDesc(i), true, null, longTitle(i)));
  // ctx=6250 ⇒ B=250：段 1（150）完整行 61 ⇒ 折 4、3 共 122；折 2 的完整行 183 溢出，
  // **裸正文行 15 ≤ 150** ⇒ 用它（`第 3–4 轮：描述2内容段落。`），并且这一条之后段 1 结束；
  // 段 2（75）：游标已停在折 1 ⇒ 只有折 1（49）；段 3：没有剩下的折。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 6250 });
  assert.equal(res.budgetTokens, 250);
  assert.equal(res.layers.detailed.entries, 3);
  assert.equal(res.layers.detailed.tokens, 137);
  assert.equal(res.layers.distant.entries, 1);
  assert.equal(res.layers.distant.tokens, 49);
  assert.equal(res.layers.grouped.entries, 0);
  assert.equal(res.degradeReason, undefined); // 段 1 非空 ⇒ 不算降级
  assert.equal(res.text, [
    ttlLine(folds[0]),
    bareLine(folds[1]), // ← 只给正文、不给 title
    ...folds.slice(2).map(detLine),
  ].join("\n"));

  // 降级形态那一行**不得**带 title；且降级之后的折（折 1）不得再以完整形态出现在段 1。
  assert.ok(res.text.includes(bareLine(folds[1])));
  assert.ok(!res.text.includes(detLine(folds[1])), "折 2 必须以裸正文形态出现，不得带 title");
  assert.deepEqual(roundPairs(res.text), ["1–2", "3–4", "5–6", "7–8"]);
  assertEveryFoldCoveredOnce(res.text, folds);
});

test("判据17 ③缺口标记：真实现场 1–5, 6–6, 8–8, 9–14 ⇒ 组行带（不连续）；连续组不带", () => {
  // §1.5 的真机现场（第 7 轮没折）。变异：缺口判定恒 false ⇒ 本格必须红。
  // 无 title + description 很长 ⇒ 段 1、段 2 都空 ⇒ 4 折全进组行；ctx=5000（grouped 档 20）
  // 让单条组行走**正常路径**兜住（不进塌缩行兜底）⇒ 缺口后缀在组行上可被钉住。
  const rounds = [[1, 5], [6, 6], [8, 8], [9, 14]];
  const folds = rounds.map(([fromRound, toRound], idx) => ({
    seq: idx + 1,
    fromRound,
    toRound,
    description: "w".repeat(4000),
  }));
  const res = renderHistoryLayers({ folds, contextWindowTokens: 5000 });
  assert.equal(res.degradeReason, "grouped_only");
  assert.equal(res.layers.grouped.entries, 1);
  assert.equal(res.layers.grouped.tokens, 18);
  assert.equal(res.text, grpGap(1, 14, 4));
  // 组行必须**整行**带后缀（`grpLine` 是 `grpGap` 的前缀，所以只能按整行判）。
  assert.deepEqual(res.text.split("\n"), [grpGap(1, 14, 4)]);
  assert.ok(!res.text.split("\n").some((l) => l === grpLine(1, 14, 4)), "有缺口时不得写成暗示连续的组行");

  // 对照：同样形状但没有缺口（1–5, 6–6, 7–8 ⇒ 覆盖 6 轮 = 跨度 6）⇒ 不带后缀。
  const cont = [
    { seq: 1, fromRound: 1, toRound: 5, description: "z".repeat(4000) },
    { seq: 2, fromRound: 6, toRound: 6, description: "z".repeat(4000) },
    { seq: 3, fromRound: 7, toRound: 8, description: "z".repeat(4000) },
  ];
  const ok = renderHistoryLayers({ folds: cont, contextWindowTokens: 5000 });
  assert.equal(ok.text, grpLine(1, 8, 3));
});

test("判据18 ④空串/纯空白 description ⇒ 当作没有正文，不许渲染空壳", () => {
  const folds = [
    { seq: 1, fromRound: 1, toRound: 2, description: "第一段正文", title: "标题1" },
    { seq: 2, fromRound: 3, toRound: 4, description: "   ", title: "标题2" },
  ];
  // ctx=37500：段 1 走到折 2 ⇒ 没有正文 ⇒ **当场停**（不许出现 `第 3–4 轮：` 空壳）；
  // 段 2 有 title ⇒ 两折各一行 title。
  const res = renderHistoryLayers({ folds, contextWindowTokens: 37500 });
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 2);
  assert.equal(res.layers.distant.tokens, 22);
  assert.equal(res.degradeReason, "no_description_fit");
  assert.equal(res.text, `${ttlLine(folds[0])}\n${ttlLine(folds[1])}`);
  assert.ok(!res.text.includes("第 3–4 轮："), "空正文不得渲染成 `第 a–b 轮：` 空壳");

  // 空正文的折由 title 行 / 组行兜住：这里由 title 行兜住（每折恰好一次）。
  assertEveryFoldCoveredOnce(res.text, folds);
});

test("判据19 ④纯空白 title ⇒ 当作没有 title：走无标题形态，且不进 title 层", () => {
  // (a) 段 1 够用 ⇒ 空白 title 的折用无标题形态，行里不出现空白 title。
  const folds = [
    { seq: 1, fromRound: 1, toRound: 2, description: "第一段正文", title: "标题1" },
    { seq: 2, fromRound: 3, toRound: 4, description: "第二段正文", title: "   \t " },
  ];
  const a = renderHistoryLayers({ folds, contextWindowTokens: 37500 });
  assert.equal(a.layers.detailed.entries, 2);
  assert.equal(a.layers.detailed.tokens, 35);
  assert.equal(a.layers.distant.entries, 0);
  assert.equal(a.text, `第 1–2 轮 · 标题1：第一段正文\n第 3–4 轮：第二段正文`);
  assert.ok(!a.text.includes("第 3–4 轮 · "), "纯空白 title 不得进 title 形状");

  // (b) 段 1 不够 ⇒ 段 2 走到空白 title 的折**当场停**（与「没有 title」同权，§3.4 硬前提 1），
  // 它和更老的折一起进组行：ctx=1250 ⇒ B=50 段 1（30）只装下折 3 的完整行，组行要 11 > 5 ⇒
  // 借出那一行 ⇒ 段 1 空、段 2 只剩折 3、折 1、2 成组。
  const folds2 = [
    { seq: 1, fromRound: 1, toRound: 2, description: "第一段正文", title: "标题1" },
    { seq: 2, fromRound: 3, toRound: 4, description: "第二段正文", title: "  " },
    { seq: 3, fromRound: 5, toRound: 6, description: "第三段正文", title: "标题3" },
  ];
  const b = renderHistoryLayers({ folds: folds2, contextWindowTokens: 1250 });
  assert.equal(b.layers.detailed.entries, 0);
  assert.equal(b.layers.distant.entries, 1);
  assert.equal(b.layers.distant.tokens, 11);
  assert.equal(b.layers.grouped.entries, 1);
  assert.equal(b.layers.grouped.tokens, 11);
  assert.equal(b.degradeReason, "no_description_fit");
  assert.equal(b.text, `${grpLine(1, 4, 2)}\n第 5–6 轮 · 标题3`);
  assert.ok(!b.text.includes("第 3–4 轮 · "), "空白 title 不得被顶替进 title 层");
  assertEveryFoldCoveredOnce(b.text, folds2);
});

// ── 判据 20–21（工单 261129-02 本轮：兜底改为一条塌缩行 ⇒ 硬不变量「cannotFit 或全覆盖」）──

/**
 * 确定性伪随机（mulberry32）：固定种子 ⇒ 200 组输入可复现，**绝不碰 Math.random()**。
 *
 * @param {number} seed
 * @returns {() => number} [0,1) 上的确定性序列
 */
function mulberry32(seed) {
  let a = seed | 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CTX_CYCLE = [62, 1250, 5000, 12500, 37500]; // issue #1195：原 [100,2000,8000,20000,200000] 同档预算（B=2/50/200/500/1500）

test("判据20 属性判据·不变量：200 组确定性伪随机 ⇒ cannotFit 或全覆盖每折每轮（变异：退回只保最新 1 组 ⇒ 红）", () => {
  // 不变量：对任意合法输入，cannotFit===true 或 text 覆盖 folds 里每一折的每一轮。
  // 变异：把兜底的塌缩行短路回「只保最新 1 组」⇒ 本格必须红（报出丢轮次的组数）。
  const rnd = mulberry32(0x12345); // 固定种子 ⇒ 可复现
  const bad = [];
  let collapseHits = 0;
  for (let trial = 0; trial < 200; trial += 1) {
    const n = 1 + Math.floor(rnd() * 40); // 折数 1..40
    const folds = [];
    let round = 1;
    for (let i = 1; i <= n; i += 1) {
      const span = 1 + Math.floor(rnd() * 12); // 每折跨度 1..12 轮
      const fromRound = round;
      const toRound = round + span - 1;
      round = toRound + 1;
      const hasTitle = rnd() >= 0.30; // 30% 无 title
      const emptyDesc = rnd() < 0.20; // 20% 空 description
      const fold = { seq: i, fromRound, toRound, description: emptyDesc ? "   " : `描述${i}内容段落` };
      if (hasTitle) fold.title = `标题${i}`;
      folds.push(fold);
    }
    const ctx = CTX_CYCLE[trial % CTX_CYCLE.length]; // 在 5 个窗口间轮换
    const res = renderHistoryLayers({ folds, contextWindowTokens: ctx });
    if (res.cannotFit) continue; // 不变量另一支：显式失败 ⇒ 合规

    // text 里每个 `第 a–b 轮` 渲染区间覆盖 a..b（含缺口，是超集）；并集必须盖住每折每轮。
    const covered = new Set();
    for (const m of res.text.matchAll(/第 (\d+)–(\d+) 轮/g)) {
      for (let r = Number(m[1]); r <= Number(m[2]); r += 1) covered.add(r);
    }
    if (res.text.includes("（预算不足，未展开）")) collapseHits += 1;
    const missing = [];
    for (const fold of folds) {
      for (let r = fold.fromRound; r <= fold.toRound; r += 1) {
        if (!covered.has(r)) missing.push(r);
      }
    }
    if (missing.length > 0) bad.push(`n=${n} ctx=${ctx} ⇒ 缺 ${missing.length} 个轮次`);
  }
  assert.equal(bad.length, 0, `丢轮次的组（共 ${bad.length}/200）：${bad.slice(0, 5).join(" | ")}`);
  // 兜底路径确实被压到（否则这 200 组没触发「组行装不下」，判据空转）。
  assert.ok(collapseHits >= 1, "200 组里必须至少压出一条塌缩行，否则没覆盖兜底路径");
});

test("判据21 兜底塌缩行：组行总代价超预算、但一行塌缩行装得下 ⇒ 恰好一行（预算不足，未展开）且覆盖全区间", () => {
  // 40 折连续排轮 1..120（每折 3 轮），带 title + medium 描述；ctx=1875。
  const desc = (i) => `描述${i}${"内容段落补充说明。".repeat(4)}`;
  const folds = [];
  for (let i = 1; i <= 40; i += 1) {
    folds.push({ seq: i, fromRound: (i - 1) * 3 + 1, toRound: i * 3, title: `标题${i}`, description: desc(i) });
  }
  const res = renderHistoryLayers({ folds, contextWindowTokens: 1875 });
  assert.equal(res.cannotFit, false);
  assert.equal(res.degradeReason, "grouped_only");
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 0);
  assert.equal(res.layers.grouped.entries, 1);

  // 恰好一行带 `（预算不足，未展开）`，且它就是 text 的全部历史层。
  const collapseLines = res.text.split("\n").filter((l) => l.includes("（预算不足，未展开）"));
  assert.equal(collapseLines.length, 1, `塌缩行必须恰好 1 行，实得 ${collapseLines.length}：${JSON.stringify(res.text)}`);
  assert.equal(res.text, "第 1–120 轮 · 共 40 折（预算不足，未展开）");

  // 它覆盖的区间 = 未渲染部分的**完整**区间：首折起(1) 到末折止(120)，一轮不少。
  assert.deepEqual(roundPairs(res.text), [`1–${folds[folds.length - 1].toRound}`]);
  assertEveryFoldCoveredOnce(res.text, folds); // 每个折恰好被这一行覆盖一次

  // 量化「组行装不下、一行塌缩行装得下」：4 条组行总代价 > 单条塌缩行代价。
  const grpCost = (g) => estimateTokens(`第 ${g[0].fromRound}–${g[g.length - 1].toRound} 轮 · 共 ${g.length} 折\n`);
  let grpTotal = 0;
  for (let g = 0; g < folds.length; g += 10) grpTotal += grpCost(folds.slice(g, g + 10));
  assert.equal(grpTotal, 49, "4 条组行的总代价（现场值）");
  assert.ok(grpTotal > res.layers.grouped.tokens, `组行总代价 ${grpTotal} 必须超过单条塌缩行 ${res.layers.grouped.tokens}`);
});

// ── 判据 22（261130 补，copilot 复审 #1022）：多折 + 无 title 时的 grouped_only 边界 ──
//
// 为什么补这一格：PR #1022 把 B 封到 1500 之后，「很多折 + 没有 title」会让分组行借走
// 详细层的预算（`grouped_only` 降级）。原来 10 折的现场覆盖不到这条路径，而它正是
// 小预算下最可能发生的降级。
test("判据22 多折且全部无 title ⇒ 降级到 grouped_only（分组行借详细层预算）", () => {
  // B = min(floor(12500*0.04)=500, 32000) = 500 ⇒ detailed 300 / distant 150 / grouped 50
  // 120 折、每折 description 都超过 detailed 档 ⇒ 段 1 空；无 title ⇒ 段 2 空；
  // 组行（12 组）总代价远超 50 ⇒ 只能装下最新若干组 ⇒ grouped_only。
  const folds = [];
  for (let i = 1; i <= 120; i += 1) {
    folds.push({ seq: i, fromRound: i, toRound: i, description: "x".repeat(1200) });
  }
  const res = renderHistoryLayers({ folds, contextWindowTokens: 12500 });
  assert.equal(res.degradeReason, "grouped_only");
  assert.equal(res.cannotFit, false);
  assert.equal(res.layers.detailed.entries, 0);
  assert.equal(res.layers.distant.entries, 0);
  assert.ok(res.layers.grouped.entries >= 1, "至少要有最新的组行");
  // 覆盖不变量：降级后仍不许丢折（组行覆盖到最新折）。
  const pairs = roundPairs(res.text);
  assert.ok(pairs.length >= 1, "text 里必须有组行");
  assert.ok(pairs.at(-1).endsWith("120"), `最新一折（第 120 轮）必须被覆盖，实测 ${pairs.at(-1)}`);
});

// ── 判据 23（issue #1195）：历史层预算按窗口比例重标定（4%，绝对上界 32000）──
//
// 旧口径 `min(floor(窗口 × 2.5%), 1500)` 让 64k 以上的窗口全部封顶在 1500 ⇒ 折叠得越多、
// 越装不下摘要，等于把折叠的收益还回上下文。新口径把比例提到 4%、绝对上界提到 32000
// （只挡极端大窗口）。60/30/10 的三档分配不动。
test("判据23 issue #1195：历史层预算 = min(floor(窗口 × 4%), 32000)，60/30/10 分配不动", () => {
  // 判据用「单折长正文」把三档都撑满不对齐的简单做法：直接看 budgetTokens 与三档实际取用上限。
  // issue 里的 5243 / 10486 / 20972 是四舍五入的说法；实现是 floor，逐字值如下。
  const cases = [
    [128 * 1024, 5242], // 131072 × 4% = 5242.88
    [256 * 1024, 10485], // 262144 × 4% = 10485.76
    [512 * 1024, 20971], // 524288 × 4% = 20971.52
    [1024 * 1024, 32000], // floor(1M × 4%) = 41943 ⇒ 被绝对上界 32000 夹住
  ];
  for (const [ctx, expected] of cases) {
    const res = renderHistoryLayers({ folds: [], contextWindowTokens: ctx });
    assert.equal(res.budgetTokens, expected, `窗口 ${ctx} 的 B 必须是 ${expected}`);
  }

  // 60/30/10：detailed 装到 ~60%B 就停、distant 到 ~30%B，剩下的是 grouped 余额。
  const fold = (i) => ({
    seq: i,
    fromRound: 2 * i - 1,
    toRound: 2 * i,
    title: `标题${i}`,
    description: `描述${i}${"内容段落补充说明。".repeat(20)}`,
  });
  const folds = [];
  for (let i = 1; i <= 60; i += 1) folds.push(fold(i));
  const res = renderHistoryLayers({ folds, contextWindowTokens: 256 * 1024 });
  assert.equal(res.budgetTokens, 10485);
  const detailedBudget = Math.floor(10485 * 0.6); // 6291
  const distantBudget = Math.floor(10485 * 0.3); // 3145
  const groupedBudget = 10485 - detailedBudget - distantBudget; // 1049
  assert.equal(detailedBudget, 6291);
  assert.equal(distantBudget, 3145);
  assert.equal(groupedBudget, 1049);
  assert.ok(res.layers.detailed.tokens <= detailedBudget, "详细档不许超 60%B");
  assert.ok(res.layers.distant.tokens <= distantBudget, "title 档不许超 30%B");
  assert.ok(res.layers.grouped.tokens <= groupedBudget, "分组档不许超余额（含借预算前的 10%B）");
  // 每折仍恰好一个归属行（预算法不变量不因预算放大而破）。
  assertEveryFoldCoveredOnce(res.text, folds);
});
