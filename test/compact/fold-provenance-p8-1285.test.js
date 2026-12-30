// @ts-check
//
// issue #1285 gap 1（P8 归处）：`foldedSummary` / `ttlDegradations` 的去处**已定＝留在轮记录**，
//   不迁 events 通道（理由见 `src/compact/fold-summary-journal.js#FOLD_PROVENANCE_STORAGE`）。
//   这个红用例把决策**钉进代码**：一旦有人把它们迁到 events（改 `FOLD_PROVENANCE_STORAGE`、或往
//   `RUN_STATE_EVENT_KIND` 加折叠 provenance kind），这里当场变红，逼一次有意的改判。

import assert from "node:assert/strict";
import test from "node:test";

import {
  FOLD_PROVENANCE_STORAGE,
  FOLD_SUMMARY_RECORD_FIELD,
  TTL_DEGRADATION_RECORD_FIELD,
  createFoldSummaryLedger,
  readFoldProvenance,
  readFoldSummaryFact,
} from "../../src/compact/fold-summary-journal.js";
import { RUN_STATE_EVENT_KINDS } from "../../src/loop/run-state-events.js";
import { pickCoveringFoldSummary } from "../../src/compact/resume-fold-trim.js";
import { ledgerWatermark } from "../../src/loop/orchestrator.js";
import { isEngineFactRow } from "../../src/loop/resume-manager.js";

test("gap1/P8：折叠 provenance 的存储位置钉死为「轮记录」（代码化的决策落点）", () => {
  assert.equal(FOLD_PROVENANCE_STORAGE.foldedSummary, "roundRecord");
  assert.equal(FOLD_PROVENANCE_STORAGE.ttlDegradations, "roundRecord",
    "P8 已定：留在轮记录，不迁 events；要改判就得同时改这里");
});

test("gap1/P8 反向证：events 通道（RUN_STATE_EVENT_KIND）里没有折叠 provenance 的 kind", () => {
  // 若哪天按「events 加 kind」迁了 foldedSummary/ttlDegradations，这条会抓到新增 kind。
  const foldProvenanceKinds = RUN_STATE_EVENT_KINDS.filter((/** @type {string} */ k) =>
    /fold.*summary|summary.*fold|ttl/i.test(k));
  assert.deepEqual(foldProvenanceKinds, [],
    `events kind 里出现了折叠 provenance 词（${foldProvenanceKinds.join(",")}）⇒ P8 改判需同步本用例`);
});

test("gap1/P8：readFoldProvenance 从轮记录读出两条事实（含 foldedRoundRange），缺字段留 undefined", () => {
  const record = {
    [FOLD_SUMMARY_RECORD_FIELD]: { text: "摘要", fingerprint: "fp", foldedRoundRange: { from: 1, to: 3 } },
    [TTL_DEGRADATION_RECORD_FIELD]: [{ toolUseId: "t1", origin: "tool" }],
  };
  const provenance = readFoldProvenance(record);
  assert.equal(provenance.foldedSummary.text, "摘要");
  assert.equal(provenance.foldedSummary.foldedRoundRange.to, 3);
  assert.deepEqual(provenance.ttlDegradations, [{ toolUseId: "t1", origin: "tool" }]);

  // 缺字段：不造默认值（无事实不写键的口径）。
  const empty = readFoldProvenance({});
  assert.equal(empty.foldedSummary, undefined);
  assert.equal(empty.ttlDegradations, undefined);
  const nul = readFoldProvenance(null);
  assert.equal(nul.foldedSummary, undefined);
});

test("gap1/P8：resume 取源确实经这条收口点读轮记录（helper 是承重的，非死代码）", () => {
  const records = [
    { [FOLD_SUMMARY_RECORD_FIELD]: { text: "覆盖到1", foldedRoundRange: { from: 1, to: 1 } } },
    { [FOLD_SUMMARY_RECORD_FIELD]: { text: "覆盖到3", foldedRoundRange: { from: 1, to: 3 } } },
  ];
  const chosen = pickCoveringFoldSummary(records, 2);
  assert.equal(chosen?.text, "覆盖到3", "必须选覆盖水位线的最靠后那份 ⇒ 读的是轮记录上的 foldedSummary");
  assert.equal(pickCoveringFoldSummary(records, 4), undefined, "覆盖不到水位线 ⇒ undefined");
});

// #1285 P8 第三轮：把「正则扫源码」换成「行为面」——不证「源码里没有某种写法」（零依赖没真解析器，
// 赋值/别名/解构/注释括号总能绕过，闸不该靠文本形状证语义）。
// ⚠ 这些用例钉的是**取值结果**（读错键、改读别的字段会当场红），**不是读取路径**：某处若改回直读
// 同一个字段，断言照样通过 ⇒「消费者都经 `readFoldProvenance` 读」是约定，不是机器保证。
// 覆盖的消费者：resume-fold-trim（上面 test）/ readFoldSummaryFact / seedFromRecord /
// orchestrator.ledgerWatermark / resume-manager.isEngineFactRow。

test("gap1/P8 行为：readFoldSummaryFact 从轮记录的 foldedSummary 取复用事实（经唯一入口）", () => {
  const record = {
    [FOLD_SUMMARY_RECORD_FIELD]: { fingerprint: "fp1", summary: "摘要器原文", text: "对外文本" },
  };
  const fact = readFoldSummaryFact(record);
  assert.ok(fact, "轮记录带 foldedSummary ⇒ 必读得出（经 readFoldProvenance）");
  assert.equal(fact.fingerprint, "fp1");
  assert.equal(fact.text, "摘要器原文", "复用读 summary，不是 text");
  assert.equal(readFoldSummaryFact({}), undefined, "无 foldedSummary ⇒ 取不出（不从别的字段硬凑）");
});

test("gap1/P8 行为：seedFromRecord 从轮记录 foldedSummary 播种（经唯一入口）", () => {
  const record = { [FOLD_SUMMARY_RECORD_FIELD]: { fingerprint: "fpA", summary: "已喂出的摘要" } };
  const ledger = createFoldSummaryLedger();
  assert.equal(ledger.seedFromRecord(record), true, "带 foldedSummary 的行必须被 seed");
  assert.equal(ledger.journaled("fpA"), true, "seed 同时标记已落账");
  assert.equal(ledger.lookup("fpA"), "已喂出的摘要", "复用正文取自轮记录 foldedSummary");
  assert.equal(ledger.seedFromRecord({ round: 1, messages: [] }), false, "无 foldedSummary ⇒ 不播种");
});

test("gap1/P8 行为：orchestrator.ledgerWatermark 的水位线经 readFoldProvenance 读 foldedSummary", () => {
  // 只有 foldedSummary 能供出这个水位线（另两种形状都不在场）⇒ 读到 7 只能经唯一入口。
  assert.equal(ledgerWatermark([{ [FOLD_SUMMARY_RECORD_FIELD]: { foldedRoundRange: { from: 1, to: 7 } } }]), 7,
    "foldedSummary 的 foldedRoundRange.to 必须进水位线 ⇒ 取值经 readFoldProvenance");
  assert.equal(ledgerWatermark([{ round: 1 }]), 0, "provenance 缺席 ⇒ 不凭空造水位线");
});

test("gap1/P8 行为：resume-manager.isEngineFactRow 经 readFoldProvenance 认折叠 provenance 事实行", () => {
  assert.equal(isEngineFactRow({ messages: [], [FOLD_SUMMARY_RECORD_FIELD]: { fingerprint: "fp" } }), true,
    "无轮正文 + foldedSummary ⇒ 引擎事实行（值经 readFoldProvenance）");
  assert.equal(isEngineFactRow({ messages: [], [TTL_DEGRADATION_RECORD_FIELD]: [{ origin: "tool" }] }), true,
    "ttlDegradations 同样经唯一入口认得");
  assert.equal(isEngineFactRow({ messages: [{ role: "user" }] }), false, "有轮正文 ⇒ 不是事实行");
  assert.equal(isEngineFactRow({ messages: [], round: 1 }), false, "无 provenance ⇒ 不是折叠事实行");
});
