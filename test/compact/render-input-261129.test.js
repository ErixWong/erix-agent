// @ts-check
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { renderInputFromFoldRecords } from "../../src/compact/render-input.js";
import { toFoldRecord } from "../../src/store/fold-record.js";

describe("renderInputFromFoldRecords", () => {
  // 判据 1：正常三行乱序 ⇒ 输出按 seq 升序
  it("sorts by seq ascending when given out-of-order rows", () => {
    const rows = [
      { foldId: "c", seq: 3, fromRound: 7, toRound: 9, description: "third fold" },
      { foldId: "a", seq: 1, fromRound: 1, toRound: 3, description: "first fold" },
      { foldId: "b", seq: 2, fromRound: 4, toRound: 6, description: "second fold", title: "Middle" },
    ];
    const out = renderInputFromFoldRecords(rows);

    assert.deepEqual(out.folds, [
      { seq: 1, fromRound: 1, toRound: 3, description: "first fold" },
      { seq: 2, fromRound: 4, toRound: 6, description: "second fold", title: "Middle" },
      { seq: 3, fromRound: 7, toRound: 9, description: "third fold" },
    ]);
    assert.deepEqual(out.skipped, []);
  });

  // 判据 2：seq 缺失 ⇒ skipped reason "no_seq"，不进 folds
  it("skips rows with missing or invalid seq", () => {
    const rows = [
      { foldId: "x", fromRound: 1, toRound: 3, description: "no seq" },
      { foldId: "y", seq: 1.5, fromRound: 1, toRound: 3, description: "float seq" },
    ];
    const out = renderInputFromFoldRecords(rows);

    assert.deepEqual(out.folds, []);
    assert.equal(out.skipped.length, 2);
    assert.equal(out.skipped[0].reason, "no_seq");
    assert.equal(out.skipped[1].reason, "no_seq");
  });

  // 判据 3：范围非法（fromRound > toRound、缺 toRound、小数）⇒ bad_range
  it("skips rows with invalid range", () => {
    const rows = [
      { foldId: "a", seq: 1, fromRound: 5, toRound: 3, description: "reversed" },
      { foldId: "b", seq: 2, fromRound: 1, description: "no toRound" },
      { foldId: "c", seq: 3, fromRound: 1.5, toRound: 4, description: "float from" },
    ];
    const out = renderInputFromFoldRecords(rows);

    assert.deepEqual(out.folds, []);
    assert.equal(out.skipped.length, 3);
    assert.equal(out.skipped[0].reason, "bad_range");
    assert.equal(out.skipped[1].reason, "bad_range");
    assert.equal(out.skipped[2].reason, "bad_range");
  });

  // 判据 4（issue #1027 更新）：description 现在是可选的，缺失不跳过
  it("accepts rows without description (now optional)", () => {
    const rows = [
      { foldId: "a", seq: 1, fromRound: 1, toRound: 2 },
      { foldId: "b", seq: 2, fromRound: 1, toRound: 2, description: "" },
      { foldId: "c", seq: 3, fromRound: 1, toRound: 2, description: "   " },
    ];
    const out = renderInputFromFoldRecords(rows);

    // 三行都有效（description 可选），但空串/纯空白不带 description 键
    assert.equal(out.folds.length, 3);
    assert.ok(!("description" in out.folds[0]));
    assert.ok(!("description" in out.folds[1]));
    assert.ok(!("description" in out.folds[2]));
    assert.equal(out.skipped.length, 0);
  });

  // 判据 5：title 纯空白 ⇒ 折在 folds 里但没有 title 键
  it("omits title key when title is whitespace-only", () => {
    const rows = [
      { foldId: "a", seq: 1, fromRound: 1, toRound: 2, description: "content", title: "   " },
    ];
    const out = renderInputFromFoldRecords(rows);

    assert.equal(out.folds.length, 1);
    assert.ok(!("title" in out.folds[0]), "title key must be absent");
    assert.equal(out.folds[0].description, "content");
  });

  // 判据 6：不修改输入
  it("does not mutate the input rows", () => {
    const rows = [
      { foldId: "a", seq: 2, fromRound: 3, toRound: 5, description: "b", cutRound: 5 },
      { foldId: "b", seq: 1, fromRound: 1, toRound: 2, description: "a" },
    ];
    const before = JSON.stringify(rows);
    renderInputFromFoldRecords(rows);
    const after = JSON.stringify(rows);

    assert.equal(after, before);
  });

  // 判据 7：不夹带额外键（issue #1027：createdAt 现在允许）
  it("output fold objects have exactly the allowed keys", () => {
    const rows = [
      {
        foldId: "a",
        seq: 1,
        fromRound: 1,
        toRound: 2,
        description: "desc",
        title: "T",
        cutRound: 2,
        createdAt: "2026-01-01",
        text: "cumulative text",
        increment: 42,
      },
    ];
    const out = renderInputFromFoldRecords(rows);

    assert.deepEqual(
      Object.keys(out.folds[0]).sort(),
      ["createdAt", "description", "fromRound", "seq", "title", "toRound"].sort(),
    );
  });

  // 判据 7 补充：无 title 时有 createdAt
  it("output fold objects without title have exactly five keys (with createdAt)", () => {
    const rows = [
      {
        foldId: "a",
        seq: 1,
        fromRound: 1,
        toRound: 2,
        description: "desc",
        cutRound: 2,
        createdAt: "2026-01-01",
      },
    ];
    const out = renderInputFromFoldRecords(rows);

    assert.deepEqual(
      Object.keys(out.folds[0]).sort(),
      ["createdAt", "description", "fromRound", "seq", "toRound"].sort(),
    );
  });

  // 判据 8：空输入
  it("returns empty arrays for empty input", () => {
    const out = renderInputFromFoldRecords([]);
    assert.deepEqual(out, { folds: [], skipped: [] });
  });
});

// ── 判据 10（主 agent 补）：用**真实写入端**产出的行，不是手写形状 ──────────
//
// 手写夹具永远长成「我以为的样子」。这一格用 `toFoldRecord`（写侧唯一入口）造行，
// 它只产出 `cutRound`、**没有** `toRound` —— 适配器只认 `toRound` 时真实账本会被整份跳过。
test("判据10 真实写入端形状：toFoldRecord 产出的行（只有 cutRound）必须被接受", () => {
  // 照真实写入点（`orchestrator.js` 里调 `toFoldRecord(compaction.foldedFacts, {...})` 那处）
  // 的传法：`seq` 来自 **facts**（`intColumn(facts.seq, 1)`），区间三列来自 extras；
  // `toFoldRecord` 本身不产出 `toRound`。
  const row = toFoldRecord(
    { foldId: "fold-real-1", seq: 1, summary: "第 1–5 轮做了什么" },
    { cutRound: 5, fromRound: 1, rounds: 5 },
  );
  assert.ok(!("toRound" in row), "写入端不产出 toRound（这一格的前提）");
  const out = renderInputFromFoldRecords([row]);
  assert.equal(out.skipped.length, 0);
  assert.equal(out.folds.length, 1);
  assert.equal(out.folds[0].seq, 1);
  assert.equal(out.folds[0].fromRound, 1);
  assert.equal(out.folds[0].toRound, 5);
  assert.equal(out.folds[0].description, "第 1–5 轮做了什么");
});
