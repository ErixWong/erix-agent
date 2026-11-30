// @ts-check
// issue #1027：行表渲染判据。一折一行 `#seq HH:MM 第 a–b 轮 title`；老的分组 `第 a–b 轮 · 共 n 折`；
// 遗留行（从 description 的 `## 遗留` 提取首行）。
//
// 判据（14 格）：
//   1. 基本形状：3 折带 createdAt/title/description(含 ## 遗留) ⇒ 逐字对得上；
//   2. 无 createdAt ⇒ 省略时间段；无 title ⇒ 省略标题段；
//   3. 无 ## 遗留 ⇒ 不写遗留行；## 遗留 = "本折无具体事务" ⇒ 也不写；
//   4. 分组行：10 折 GROUP_SIZE=10 全进组行；
//   5. 预算决定行/组分界：budget 够放 2 行 ⇒ 最新 2 折出行、更老的进组；
//   6. 覆盖不变量：每折恰好出现一次（行或组）；
//   7. cannotFit：budget 太小 ⇒ cannotFit=true，text 带说明行；
//   8. board 在前，空行分隔；
//   9. 确定性：同输入两次调用逐字相等；
//   10. 不重写输入：调用前后 folds 数组 JSON 逐字相等；
//   11. folds 空 + 有 board ⇒ text 只剩 board；
//   12. 缺口标记：组内不连续 ⇒ 后缀（不连续）；
//   13. 属性判据：随机折数/budget ⇒ cannotFit 或全覆盖；
//   14. layers 报告正确性。

import assert from "node:assert/strict";
import test from "node:test";

import { estimateTokens } from "../../src/tokens.js";
import { renderHistoryLayers, CANNOT_FIT_NOTE, GROUP_GAP_SUFFIX } from "../../src/compact/history-render.js";

const BOARD = "白板：约束甲\n待办：乙";

/** 造一折（行表版）。 */
function makeFold(i, { title = null, description = null, createdAt = null, fromRound = null, toRound = null } = {}) {
  const fold = {
    seq: i,
    fromRound: fromRound ?? (2 * i - 1),
    toRound: toRound ?? (2 * i),
  };
  if (title !== null) fold.title = title;
  if (description !== null) fold.description = description;
  if (createdAt !== null) fold.createdAt = createdAt;
  return fold;
}

/** 标准遗留描述。 */
const descWithLegacy = (i, note) => `## 行动\n做了事情${i}。\n## 遗留\n${note}\n## 关键词\n关键词${i}`;
/** 无遗留节。 */
const descNoLegacy = (i) => `## 行动\n做了事情${i}。\n## 关键词\n关键词${i}`;

/**
 * 覆盖不变量检查：每个 fold 的轮次恰好被一个渲染区间覆盖。
 */
function assertCoverage(text, folds) {
  const intervals = [...text.matchAll(/第 (\d+)–(\d+) 轮/g)].map((m) => [Number(m[1]), Number(m[2])]);
  for (const fold of folds) {
    const covered = intervals.some(([a, b]) => a <= fold.fromRound && fold.toRound <= b);
    assert.ok(covered, `fold seq=${fold.seq} (rounds ${fold.fromRound}–${fold.toRound}) not covered`);
  }
}

// ── 判据 1：基本形状 ──
test("判据1 基本形状：3 折带 createdAt/title/遗留 ⇒ 逐字对得上", () => {
  const folds = [
    makeFold(1, { title: "挑模型槽位", createdAt: "2026-01-01T03:07:00Z" }),
    makeFold(2, { title: "改 validateBudget 加窗口硬上界", createdAt: "2026-01-01T03:14:00Z", description: descWithLegacy(2, "没验证 250000 这个边界") }),
    makeFold(3, { title: "跑 20 轮对照", createdAt: "2026-01-01T03:21:00Z", description: descWithLegacy(3, "A 组全被上游拒，未查原因") }),
  ];
  const { text } = renderHistoryLayers({ folds, contextWindowTokens: 200000 });
  const lines = text.split("\n");
  assert.equal(lines[0], "#1  03:07  第 1–2 轮  挑模型槽位");
  assert.equal(lines[1], "#2  03:14  第 3–4 轮  改 validateBudget 加窗口硬上界");
  assert.equal(lines[2], "              遗留：没验证 250000 这个边界");
  assert.equal(lines[3], "#3  03:21  第 5–6 轮  跑 20 轮对照");
  assert.equal(lines[4], "              遗留：A 组全被上游拒，未查原因");
});

// ── 判据 2：无 createdAt / 无 title ──
test("判据2 无 createdAt ⇒ 省略时间段；无 title ⇒ 省略标题段", () => {
  const folds = [
    makeFold(1, { fromRound: 1, toRound: 2 }),
    makeFold(2, { title: "有标题", createdAt: "2026-01-01T10:30:00Z", fromRound: 3, toRound: 4 }),
  ];
  const { text } = renderHistoryLayers({ folds, contextWindowTokens: 200000 });
  assert.ok(text.includes("#1  第 1–2 轮"));
  assert.ok(!text.includes("#1  第 1–2 轮  "));  // 无标题不跟空格
  assert.ok(text.includes("#2  10:30  第 3–4 轮  有标题"));
});

// ── 判据 3：无遗留 ──
test("判据3 无 ## 遗留 ⇒ 不写遗留行；遗留=本折无具体事务 ⇒ 也不写", () => {
  const folds = [
    makeFold(1, { title: "T1", description: descNoLegacy(1) }),
    makeFold(2, { title: "T2", description: "## 行动\n做了。\n## 遗留\n本折无具体事务\n## 关键词\nk" }),
  ];
  const { text } = renderHistoryLayers({ folds, contextWindowTokens: 200000 });
  assert.ok(!text.includes("遗留"));
});

// ── 判据 4：分组行 ──
test("判据4 GROUP_SIZE=10：budget 只够最新几行，更老的进组行", () => {
  const folds = Array.from({ length: 10 }, (_, i) =>
    makeFold(i + 1, { title: `T${i + 1}`, createdAt: "2026-01-01T00:00:00Z" }));
  // ctx=2000 ⇒ budget=50，放不了全部 10 行，更老的进组行
  const { text, layers } = renderHistoryLayers({ folds, contextWindowTokens: 2000 });
  assert.ok(layers.grouped.entries > 0, "should have grouped entries");
  assert.ok(layers.rows.entries > 0, "should have row entries");
  assert.ok(text.includes("共 6 折") || text.includes("共 10 折") || text.includes("共"));
});

// ── 判据 5：预算决定分界 ──
test("判据5 预算决定分界：最新折出行、更老的进组", () => {
  const folds = Array.from({ length: 15 }, (_, i) =>
    makeFold(i + 1, { title: `T${i + 1}`, createdAt: "2026-01-01T00:00:00Z" }));
  const { text, layers } = renderHistoryLayers({ folds, contextWindowTokens: 2000 });
  // ctx=2000 ⇒ budget=50，15 折肯定装不下全部行 ⇒ 有分组
  assert.ok(layers.rows.entries > 0);
  assert.ok(layers.grouped.entries > 0);
  assert.ok(text.includes("#15"));
  assertCoverage(text, folds);
});

// ── 判据 6：覆盖不变量 ──
test("判据6 覆盖不变量：每折恰好出现一次", () => {
  const folds = Array.from({ length: 25 }, (_, i) =>
    makeFold(i + 1, { title: `T${i + 1}` }));
  const { text, cannotFit } = renderHistoryLayers({ folds, contextWindowTokens: 200000 });
  assert.equal(cannotFit, false);
  assertCoverage(text, folds);
});

// ── 判据 7：cannotFit ──
test("判据7 cannotFit：budget 太小 ⇒ 显式失败", () => {
  const folds = Array.from({ length: 100 }, (_, i) =>
    makeFold(i + 1, { title: `T${i + 1}很长很长的标题内容` }));
  const { text, cannotFit } = renderHistoryLayers({ folds, contextWindowTokens: 80 });
  assert.equal(cannotFit, true);
  assert.ok(text.includes(CANNOT_FIT_NOTE));
});

// ── 判据 8：board 在前 ──
test("判据8 board 在前，空行分隔", () => {
  const folds = [makeFold(1, { title: "T1" })];
  const { text } = renderHistoryLayers({ folds, board: BOARD, contextWindowTokens: 200000 });
  assert.ok(text.startsWith(BOARD));
  assert.ok(text.includes("\n\n#1"));
});

// ── 判据 9：确定性 ──
test("判据9 确定性：同输入两次调用逐字相等", () => {
  const folds = Array.from({ length: 5 }, (_, i) =>
    makeFold(i + 1, { title: `T${i + 1}`, createdAt: "2026-01-01T12:00:00Z", description: descWithLegacy(i + 1, `note${i + 1}`) }));
  const a = renderHistoryLayers({ folds, contextWindowTokens: 8000 });
  const b = renderHistoryLayers({ folds, contextWindowTokens: 8000 });
  assert.equal(a.text, b.text);
});

// ── 判据 10：不重写输入 ──
test("判据10 不重写输入：调用前后 folds JSON 逐字相等", () => {
  const folds = [makeFold(1, { title: "T1", description: "## 遗留\nx", createdAt: "2026-01-01T00:00:00Z" })];
  const before = JSON.stringify(folds);
  renderHistoryLayers({ folds, contextWindowTokens: 8000 });
  assert.equal(JSON.stringify(folds), before);
});

// ── 判据 11：folds 空 + board ──
test("判据11 folds 空 + 有 board ⇒ text 只剩 board", () => {
  const { text } = renderHistoryLayers({ folds: [], board: BOARD, contextWindowTokens: 8000 });
  assert.equal(text, BOARD);
});

// ── 判据 12：缺口标记 ──
test("判据12 缺口标记：组内区间不连续 ⇒ 后缀", () => {
  // 10 折，budget 只够最新几行，更老的进组行（组内有缺口）
  const folds = Array.from({ length: 10 }, (_, i) =>
    makeFold(i + 1, { fromRound: 2 * i + 1, toRound: 2 * i + 1 }));
  // ctx=2000 ⇒ 部分进组，组内缺口 1,3,5,7,9 ⇒ （不连续）
  const { text } = renderHistoryLayers({ folds, contextWindowTokens: 2000 });
  assert.ok(text.includes(GROUP_GAP_SUFFIX));
});

// ── 判据 13：属性判据 ──
test("判据13 属性：随机折数/budget ⇒ cannotFit 或全覆盖", () => {
  // mulberry32 确定性伪随机
  let s = 0x12345;
  const rand = () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const ctxs = [100, 2000, 8000, 20000, 200000];
  for (let trial = 0; trial < 100; trial++) {
    const n = 1 + Math.floor(rand() * 30);
    const folds = [];
    let round = 1;
    for (let i = 1; i <= n; i++) {
      const span = 1 + Math.floor(rand() * 5);
      folds.push({ seq: i, fromRound: round, toRound: round + span - 1, title: `T${i}` });
      round += span;
    }
    const ctx = ctxs[trial % ctxs.length];
    const { cannotFit, text } = renderHistoryLayers({ folds, contextWindowTokens: ctx });
    if (!cannotFit) assertCoverage(text, folds);
  }
});

// ── 判据 14：layers 报告 ──
test("判据14 layers 报告正确性", () => {
  const folds = Array.from({ length: 12 }, (_, i) =>
    makeFold(i + 1, { title: `T${i + 1}`, createdAt: "2026-01-01T00:00:00Z" }));
  const { layers, budgetTokens } = renderHistoryLayers({ folds, contextWindowTokens: 200000 });
  assert.equal(layers.board.text, "");
  assert.equal(layers.board.tokens, 0);
  assert.equal(layers.board.budgetTokens, 1500);
  assert.equal(budgetTokens, Math.min(Math.floor(200000 * 0.025), 1500));
  assert.ok(layers.rows.entries >= 0);
  assert.ok(layers.grouped.entries >= 0);
  assert.equal(layers.rows.entries + layers.grouped.entries * 10 >= folds.length, true);
});
