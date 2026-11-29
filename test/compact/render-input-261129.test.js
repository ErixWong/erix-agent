// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderInputFromFoldRecords } from "../../src/compact/render-input.js";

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

  // 判据 4：description 缺失 / 空串 / 纯空白 ⇒ no_description
  it("skips rows with missing, empty, or whitespace-only description", () => {
    const rows = [
      { foldId: "a", seq: 1, fromRound: 1, toRound: 2 },
      { foldId: "b", seq: 2, fromRound: 1, toRound: 2, description: "" },
      { foldId: "c", seq: 3, fromRound: 1, toRound: 2, description: "   " },
    ];
    const out = renderInputFromFoldRecords(rows);

    assert.deepEqual(out.folds, []);
    assert.equal(out.skipped.length, 3);
    assert.equal(out.skipped[0].reason, "no_description");
    assert.equal(out.skipped[1].reason, "no_description");
    assert.equal(out.skipped[2].reason, "no_description");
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

  // 判据 7：不夹带额外键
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
      ["description", "fromRound", "seq", "title", "toRound"].sort(),
    );
  });

  // 判据 7 补充：无 title 时恰好四键
  it("output fold objects without title have exactly four keys", () => {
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
      ["description", "fromRound", "seq", "toRound"].sort(),
    );
  });

  // 判据 8：空输入
  it("returns empty arrays for empty input", () => {
    const out = renderInputFromFoldRecords([]);
    assert.deepEqual(out, { folds: [], skipped: [] });
  });
});
