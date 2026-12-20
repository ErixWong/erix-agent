// @ts-check
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { renderInputFromFoldRecords } from "../../src/compact/render-input.js";
import { foldRowToRenderInput, stripEngineMarker } from "../../src/compact/history-block.js";
import { FOLD_SUMMARY_MARKER } from "../../src/compact/fold-statistical.js";
import { renderHistoryLayers } from "../../src/compact/history-render.js";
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

// ── issue #1174（设计稿 §3.4 硬前提 1）：首行派生标题不许当标题用 ────────
//
// issue #1174：新写的行已**不再派生 title**（`buildFoldedFacts` 只在模型给了才写，`titleFallback` 键已删）。
// 这一组只兜**旧账本行**：旧行里 `titleFallback === true`（旧语义折的首行派生）或 `origin` 非
// `semantic`（旧机械/宿主折的首行派生）的 `title` 都不是标题 ⇒ 适配器必须当「没有 title」，
// 否则旧首行派生会进 title 层（遥远的回忆）。
describe("首行派生标题不当标题（§3.4 硬前提 1；只兜旧账本行）", () => {
  /** 旧账本行的形状（模型没给标题 ⇒ 当年首行派生 + `titleFallback: true`）。 */
  const fallbackRow = {
    seq: 1,
    fromRound: 1,
    toRound: 3,
    description: "首行派生标题 · 后面的正文",
    title: "首行派生标题",
    titleFallback: true,
  };

  it("foldRowToRenderInput 当 titleFallback === true ⇒ 返回对象没有 title 键", () => {
    const out = foldRowToRenderInput(fallbackRow);
    assert.equal(Object.hasOwn(out, "title"), false,
      `titleFallback === true ⇒ 不许带 title，实测 ${JSON.stringify(out)}`);
    assert.equal(out.seq, 1);
    assert.equal(out.fromRound, 1);
    assert.equal(out.toRound, 3);
    assert.equal(out.description, "首行派生标题 · 后面的正文");
  });

  it("renderInputFromFoldRecords 当 titleFallback === true ⇒ folds 行也没有 title", () => {
    const out = renderInputFromFoldRecords([fallbackRow]);
    assert.equal(out.folds.length, 1);
    assert.equal(Object.hasOwn(out.folds[0], "title"), false,
      `folds 行不许带 title，实测 ${JSON.stringify(out.folds[0])}`);
  });

  it("titleFallback 缺席或 false（且 origin 缺席 / 为 semantic）⇒ title 正常保留", () => {
    const absent = foldRowToRenderInput({ ...fallbackRow, titleFallback: undefined });
    assert.equal(absent.title, "首行派生标题");
    const explicitFalse = foldRowToRenderInput({ ...fallbackRow, titleFallback: false });
    assert.equal(explicitFalse.title, "首行派生标题");
    const viaRecords = renderInputFromFoldRecords([{ ...fallbackRow, titleFallback: false }]);
    assert.equal(viaRecords.folds[0].title, "首行派生标题");
    // 语义折 + 模型真给了标题（origin semantic、无 titleFallback）⇒ 保留。
    const semanticModel = foldRowToRenderInput({
      ...fallbackRow, titleFallback: undefined, origin: "semantic",
    });
    assert.equal(semanticModel.title, "首行派生标题");
  });

  // 边界：`buildFoldedFacts` 当年只在 `origin === "semantic"` 时置 `titleFallback`；
  // 旧机械/宿主折的 `title` 同样是正文首行派生的，却没有那个标记 ⇒ 旧行也要当没有 title。
  it("origin 为 mechanical / host ⇒ 即使没有 titleFallback 也当没有 title", () => {
    for (const origin of ["mechanical", "host"]) {
      const out = foldRowToRenderInput({ ...fallbackRow, titleFallback: undefined, origin });
      assert.equal(Object.hasOwn(out, "title"), false,
        `origin=${origin} 的 title 是首行派生 ⇒ 不许带 title，实测 ${JSON.stringify(out)}`);
      const viaRecords = renderInputFromFoldRecords([
        { ...fallbackRow, titleFallback: undefined, origin },
      ]);
      assert.equal(Object.hasOwn(viaRecords.folds[0], "title"), false,
        `origin=${origin} 经 renderInputFromFoldRecords 也不许带 title`);
    }
  });

  it("首行派生 title 不进 title 层：走详细日志 / 分组，不进遥远的回忆", () => {
    // 预算：ctx=20000 ⇒ B=500 ⇒ 详细 300 / 遥远 150 / 分组 50。
    // 折 1（老，带首行派生 title）的正文约 600 token ⇒ 详细段装不下；因为它没有 title，
    // 标题层在它那里**就停**，它退回分组行。
    const folds = renderInputFromFoldRecords([
      { ...fallbackRow, description: `首行派生标题${`超长说明段落内容。`.repeat(42)}` },
      {
        seq: 2,
        fromRound: 4,
        toRound: 6,
        description: "新折正文",
        title: "模型标题",
      },
    ]).folds;
    const out = renderHistoryLayers({ folds, contextWindowTokens: 20000 });

    assert.equal(out.cannotFit, false);
    assert.equal(out.layers.distant.entries, 0,
      `首行派生 title 不许进 title 层；实测 text：${out.text}`);
    assert.equal(out.layers.detailed.entries, 1);
    assert.equal(out.layers.grouped.entries, 1);
    assert.ok(out.text.includes("第 4–6 轮 · 模型标题：新折正文"), `详细日志行缺失：${out.text}`);
    assert.ok(out.text.includes("第 1–3 轮 · 共 1 折"), `折 1 必须退回分组行：${out.text}`);
    assert.equal(out.text.includes("第 1–3 轮 · 首行派生标题"), false,
      `首行派生标题不许出现在 title 层行里：${out.text}`);
  });

  it("反向：没有那两种旧派生标记 ⇒ title 进 title 层（遥远的回忆）", () => {
    const folds = renderInputFromFoldRecords([
      {
        seq: 1,
        fromRound: 1,
        toRound: 3,
        description: `首行派生标题${`超长说明段落内容。`.repeat(42)}`,
        title: "首行派生标题",
      },
      { seq: 2, fromRound: 4, toRound: 6, description: "新折正文", title: "模型标题" },
    ]).folds;
    const out = renderHistoryLayers({ folds, contextWindowTokens: 20000 });

    assert.equal(out.layers.distant.entries, 1,
      `title 在场 ⇒ 折 1 走 title 层；实测 text：${out.text}`);
    assert.ok(out.text.includes("第 1–3 轮 · 首行派生标题"), `title 行缺失：${out.text}`);
    assert.equal(out.layers.grouped.entries, 0);
  });
});

// ── 适配器的两个派生分支 + 引擎 marker 剥离（直接适配器测试） ────────────────
describe("foldRowToRenderInput 的 description 退路与 marker 剥离", () => {
  it("semantic：只认 increment.text（累计正文 text 不能当单折正文）", () => {
    const out = foldRowToRenderInput({
      seq: 1,
      fromRound: 1,
      toRound: 3,
      origin: "semantic",
      text: "累计正文（每折都把整份累计文本再渲染一遍）",
      increment: { text: "本折增量" },
    });
    assert.equal(out.description, "本折增量");
    assert.equal(out.description.includes("累计正文"), false);
  });

  it("semantic 且只有累计正文（无 increment）⇒ 没有 description", () => {
    const out = foldRowToRenderInput({
      seq: 1,
      fromRound: 1,
      toRound: 3,
      origin: "semantic",
      text: "累计正文",
    });
    assert.equal(Object.hasOwn(out, "description"), false,
      `semantic 不许拿累计 text 当单折正文，实测 ${JSON.stringify(out)}`);
  });

  it("非 semantic（host/mechanical）：先认 text（哪怕 increment 也交了），再退 increment.text", () => {
    const withText = foldRowToRenderInput({
      seq: 1,
      fromRound: 1,
      toRound: 3,
      origin: "mechanical",
      text: "策略的本折正文",
      increment: { text: "只进账本的增量" },
    });
    assert.equal(withText.description, "策略的本折正文");
    const onlyIncrement = foldRowToRenderInput({
      seq: 1,
      fromRound: 1,
      toRound: 3,
      origin: "host",
      increment: { text: "只进账本的增量" },
    });
    assert.equal(onlyIncrement.description, "只进账本的增量");
  });

  it("summary、text、increment 都在时按 summary → text → increment 的次序认", () => {
    const out = foldRowToRenderInput({
      seq: 1,
      fromRound: 1,
      toRound: 3,
      origin: "mechanical",
      summary: "模型写的描述",
      text: "策略正文",
      increment: { text: "增量" },
    });
    assert.equal(out.description, "模型写的描述");
  });

  it("stripEngineMarker 把正文/title 里的 FOLD_SUMMARY_MARKER 剔掉", () => {
    assert.equal(FOLD_SUMMARY_MARKER, "【上下文折叠·v1·erix-9f6e2c】");
    assert.equal(stripEngineMarker(`${FOLD_SUMMARY_MARKER} 本折正文`), "本折正文");
    assert.equal(stripEngineMarker("没有 marker 就逐字不动"), "没有 marker 就逐字不动");
    assert.equal(stripEngineMarker(undefined), undefined);
    // 语义折（title 是模型写的）+ 正文里的 marker 都要被剥掉。
    const out = foldRowToRenderInput({
      seq: 1,
      fromRound: 1,
      toRound: 3,
      origin: "semantic",
      increment: { text: `${FOLD_SUMMARY_MARKER} 本折正文` },
      title: `${FOLD_SUMMARY_MARKER} 真标题`,
    });
    assert.equal(out.description, "本折正文");
    assert.equal(out.title, "真标题");
    // 机械折的 text 作 description（marker 同样要剥）。
    const mechanical = foldRowToRenderInput({
      seq: 1,
      fromRound: 1,
      toRound: 3,
      origin: "mechanical",
      text: `${FOLD_SUMMARY_MARKER} 本折正文`,
    });
    assert.equal(mechanical.description, "本折正文");
  });
});
