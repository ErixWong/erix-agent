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
  readFoldProvenance,
} from "../../src/compact/fold-summary-journal.js";
import { RUN_STATE_EVENT_KINDS } from "../../src/loop/run-state-events.js";
import { pickCoveringFoldSummary } from "../../src/compact/resume-fold-trim.js";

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

test("gap1/P8 源码钉：src 里对 foldedSummary/ttlDegradations 的直接属性读必须全经 readFoldProvenance", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const SRC = new URL("../../src/", import.meta.url).pathname;
  const DEF_FILE = join(SRC, "compact", "fold-summary-journal.js"); // 定义/唯一入口本身，豁免
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.endsWith(".js") && !e.name.endsWith(".d.ts") ? [p] : [];
  });
  const fieldAccess = /\.(?:foldedSummary|ttlDegradations)\b/g;
  const violations = [];
  for (const file of walk(SRC)) {
    if (file === DEF_FILE) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((raw, i) => {
      const line = raw.replace(/\/\/.*$/, "");            // 剔行注释
      if (line.trim().startsWith("*")) return;             // 剔 JSDoc 续行
      for (const m of line.matchAll(fieldAccess)) {
        const before = line.slice(0, m.index);              // 访问点之前的文本
        // 允许：经 helper 返回值的链式访问 `…readFoldProvenance(record).foldedSummary`（紧跟 `)`）
        //      或已经取进局部变量 `provenance` 后的 `provenance.foldedSummary`。
        const ok = before.endsWith(")") || /\bprovenance$/.test(before.trim());
        if (!ok) violations.push(`${file.replace(SRC, "src/")}:${i + 1}: ${raw.trim()}`);
      }
    });
  }
  assert.deepEqual(violations, [],
    `发现直读轮记录 provenance 字段的消费者（应改走 readFoldProvenance）:\n${violations.join("\n")}`);
});
