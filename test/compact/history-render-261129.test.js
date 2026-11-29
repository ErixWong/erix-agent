// @ts-check
// 工单 261129-02：四层历史渲染（形状稿 §3.1–3.5，docs/design/2026-11-27-context-and-fold-shape.md）。
// 纯函数判据，零 LLM、零 npm 依赖。每格钉具体字面（整段文本 assert.equal），不只断「包含」。
//
// 判据（工单点名 7 格 + 空 folds 补格）：
//   1. 完整三层：8 折、ctx=200000（B=5000）、title 全有 ⇒ 整段 text 逐字相等；
//   2. title 缺失的折（title: undefined）不进 title 层，但仍进详细日志层（§3.4 硬前提 1）；
//   3. 降档不夹断：description 每条约 600 token ⇒ 详细日志只装 2 条，且没有半条；
//   4. 分组行：30 折 ⇒ 每 10 折一组共 3 组，格式逐字相等；预算紧时从最老的组丢；
//   5. cannotFit：ctx=100（B=2）⇒ cannotFit=true，text 带说明行、不为空；
//   6. 确定性：同一输入连调两次输出逐字相同；
//   7. 不重写旧行（§3.1）：调用前后 folds 数组 JSON 逐字相等；
//   8. folds 为空 ⇒ text 只剩 board（无 board 则空串），各档 0。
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
/** 极短描述（判据 4 用，让 30 折全进详细日志）。 */
const tinyDesc = (i) => `描述${i}${"内容段落补充说明。".repeat(3)}`;

/**
 * 造一折。withTitle=false ⇒ **不带 title 属性**（模型没给，§3.4：不许顶替）。
 * @param {number} i
 * @param {string} desc
 * @param {boolean} [withTitle]
 * @param {[number, number]?} [rounds]
 */
function makeFold(i, desc, withTitle = true, rounds = null) {
  const [fromRound, toRound] = rounds ?? [2 * i - 1, 2 * i];
  const fold = { seq: i, fromRound, toRound, description: desc };
  if (withTitle) fold.title = `标题${i}`;
  return fold;
}

// —— 格式模板（工单字面）与行代价口径（测试侧独立构造，不调实现）——
const detLine = (f) => f.title === undefined
  ? `第 ${f.fromRound}–${f.toRound} 轮：${f.description}`
  : `第 ${f.fromRound}–${f.toRound} 轮 · ${f.title}：${f.description}`;
const ttlLine = (f) => `第 ${f.fromRound}–${f.toRound} 轮 · ${f.title}`;
const grpLine = (a, b, n) => `第 ${a}–${b} 轮 · 共 ${n} 折`;
const cost = (line) => estimateTokens(`${line}\n`);
const sumCost = (lines) => lines.reduce((total, line) => total + cost(line), 0);

test("判据1 完整三层：8 折 / ctx=200000 的整段 text 逐字相等", () => {
  const folds = [];
  for (let i = 1; i <= 8; i += 1) folds.push(makeFold(i, shortDesc(i)));
  const res = renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 200000 });

  // 详细日志预算 3000：从折 8 往回整条塞，7 条 2874 装得下，第 8 条溢出 ⇒ 停在折 2。
  const detailedFolds = folds.slice(1); // 折 2..8
  const expected = [
    BOARD,
    [
      grpLine(1, 16, 8),
      ...folds.map(ttlLine),
      ...detailedFolds.map(detLine),
    ].join("\n"),
  ].join("\n\n");

  assert.equal(res.text, expected);
  assert.equal(res.budgetTokens, 5000);
  assert.equal(res.layers.detailed.entries, 7);
  assert.equal(res.layers.detailed.tokens, 2874);
  assert.equal(res.layers.distant.entries, 8);
  assert.equal(res.layers.distant.tokens, 88);
  assert.equal(res.layers.grouped.entries, 1);
  assert.equal(res.layers.grouped.tokens, 12);
  assert.equal(res.layers.board.text, BOARD);
  assert.equal(res.layers.board.tokens, estimateTokens(BOARD));
  assert.equal(res.layers.board.budgetTokens, 1500); // 默认值只做报告
  assert.equal(res.degradeReason, undefined);
  assert.equal(res.cannotFit, false);
});

test("判据2 title 缺失的折不进 title 层，但仍进详细日志层", () => {
  const folds = [];
  for (let i = 1; i <= 8; i += 1) {
    folds.push(makeFold(i, shortDesc(i), i !== 3 && i !== 6)); // 折 3、6 模型没给 title
  }
  const res = renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 200000 });

  const detailedFolds = folds.slice(1); // 折 2..8，含无 title 的 3、6
  const expected = [
    BOARD,
    [
      grpLine(1, 16, 8),
      ...folds.filter((f) => f.title !== undefined).map(ttlLine),
      ...detailedFolds.map(detLine),
    ].join("\n"),
  ].join("\n\n");
  assert.equal(res.text, expected);

  // 轮次 5–6（折 3）、11–12（折 6）不出现在 title 层，却出现在详细日志层（无标题形态）。
  assert.ok(!res.text.includes("第 5–6 轮 · "));
  assert.ok(!res.text.includes("第 11–12 轮 · "));
  assert.ok(res.text.includes(`第 5–6 轮：${shortDesc(3)}`));
  assert.ok(res.text.includes(`第 11–12 轮：${shortDesc(6)}`));
  assert.equal(res.layers.distant.entries, 6);
  assert.equal(res.layers.distant.tokens, 66);
  assert.equal(res.layers.detailed.entries, 7);
  assert.equal(res.layers.detailed.tokens, 2865);
});

test("判据3 降档不夹断：约 600 token 的 description 只装 2 条，且没有半条", () => {
  const folds = [];
  for (let i = 1; i <= 4; i += 1) folds.push(makeFold(i, longDesc(i)));
  const res = renderHistoryLayers({ folds, contextWindowTokens: 100000 }); // B=2500, 详细日志 1500

  // 每行约 608 token：折 4、3 共 1216 装得下，第 3 条溢出 ⇒ 详细日志只剩折 3、4。
  const expected = [
    grpLine(1, 8, 4),
    ...folds.map(ttlLine),
    ...folds.slice(2).map(detLine),
  ].join("\n");
  assert.equal(res.text, expected);
  assert.equal(res.budgetTokens, 2500);
  assert.equal(res.layers.detailed.entries, 2);
  assert.equal(res.layers.detailed.tokens, 1216);
  assert.equal(res.degradeReason, undefined); // 详细日志非空 ⇒ 不触发降级

  // 没有半条：每行都从「第 」起头；留在详细日志层的（折 3、4）以完整 description 收尾。
  for (const line of res.text.split("\n")) {
    assert.match(line, /^第 \d+–\d+ 轮/);
  }
  for (const fold of folds.slice(2)) {
    assert.ok(res.text.includes(fold.description), `折 ${fold.seq} 的 description 必须完整在场`);
  }
  assert.equal(res.layers.distant.entries, 4); // 溢出折 1、2 由 title 层兜住
});

test("判据4 分组行：30 折 ⇒ 每 10 折一组共 3 组；预算紧时从最老的组丢", () => {
  const folds = [];
  for (let i = 1; i <= 30; i += 1) folds.push(makeFold(i, tinyDesc(i), true, [i, i]));
  const res = renderHistoryLayers({ folds, contextWindowTokens: 200000 });

  assert.equal(res.layers.grouped.entries, 3);
  assert.ok(res.text.startsWith(
    `${grpLine(1, 10, 10)}\n${grpLine(11, 20, 10)}\n${grpLine(21, 30, 10)}\n`,
  ));

  // 预算紧（ctx=12800 ⇒ B=320，分组档 32 < 3 条 ×12）⇒ 丢最老组，保最新两组。
  const tight = renderHistoryLayers({ folds, contextWindowTokens: 12800 });
  assert.equal(tight.budgetTokens, 320);
  assert.equal(tight.layers.grouped.entries, 2);
  assert.equal(tight.layers.grouped.tokens, 24);
  assert.ok(tight.text.startsWith(`${grpLine(11, 20, 10)}\n${grpLine(21, 30, 10)}\n`));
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
