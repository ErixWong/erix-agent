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

// 源码钉的检测器（纯函数）：找出对轮记录 provenance 字段的**直读**（点属性 /
// 计算属性 / 解构）。唯一放行的合法读法：
//   · 直接链 `readFoldProvenance(...).<field>` / `readFoldProvenance(...)['<field>']`
//   · 从 `readFoldProvenance(...)` 解构 `const { <field> } = readFoldProvenance(...)`
//   · 由 `const <var> = readFoldProvenance(...)` 赋值来的变量 `<var>.<field>`
// 不豁免任何文件（定义文件也只因其实现用常量、自然不命中而干净）。
function findDirectProvenanceReads(source, filename) {
  const FIELD = "foldedSummary|ttlDegradations";
  const rawLines = source.split("\n");
  const helperVars = new Set();
  for (const m of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*readFoldProvenance\s*\(/g)) {
    helperVars.add(m[1]);
  }
  // readFoldProvenance 自己的函数体行（唯一豁免：它的实现就是用常量取字段）。
  const helperBody = new Set();
  for (let i = 0; i < rawLines.length; i++) {
    if (/\bfunction\s+readFoldProvenance\s*\(/.test(rawLines[i])) {
      let depth = 0, started = false, j = i;
      for (; j < rawLines.length; j++) {
        for (const ch of rawLines[j]) { if (ch === "{") { depth++; started = true; } else if (ch === "}") depth--; }
        helperBody.add(j);
        if (started && depth <= 0) break;
      }
      i = j;
    }
  }
  const viaEntry = (/** @type {string} */ before) => {
    if (/readFoldProvenance\s*\([^()]*\)\s*$/.test(before)) return true;
    const ident = before.trim().match(/([A-Za-z_$][\w$]*)$/);
    return ident != null && helperVars.has(ident[1]);
  };
  const dotRe = new RegExp(`\\.(?:${FIELD})\\b`, "g");
  const computedRe = new RegExp(`\\[\\s*['"](?:${FIELD})['"]\\s*\\]`, "g");
  const constantRe = /\[\s*(?:FOLD_SUMMARY_RECORD_FIELD|TTL_DEGRADATION_RECORD_FIELD)\s*\]/g;
  const destructureRe = new RegExp(`\\{[^{}]*\\b(?:${FIELD})\\b[^{}]*\\}\\s*=\\s*([^;]*)`, "g");
  const violations = [];
  rawLines.forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, "");
    const t = line.trim();
    if (t.startsWith("*") || t.startsWith("/*")) return;
    const add = (/** @type {string} */ why) => violations.push(`${filename}:${i + 1} [${why}] ${raw.trim()}`);
    if (!helperBody.has(i)) {
      for (const m of line.matchAll(dotRe)) {
        if (!viaEntry(line.slice(0, m.index))) add("dot");
      }
      for (const m of line.matchAll(computedRe)) {
        if (!viaEntry(line.slice(0, m.index))) add("computed");
      }
      for (const m of line.matchAll(constantRe)) {
        add("constant");
      }
    }
    for (const m of line.matchAll(destructureRe)) {
      if (!/readFoldProvenance\s*\(/.test(m[1])) add("destructure");
    }
  });
  return violations;
}

test("gap1/P8 源码钉：src 里对 provenance 字段的直接读（点/计算/解构）必须全经 readFoldProvenance", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const SRC = new URL("../../src/", import.meta.url).pathname;
  const walk = (/** @type {any} */ dir) => readdirSync(dir, { withFileTypes: true }).flatMap((/** @type {any} */ e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.name.endsWith(".js") && !e.name.endsWith(".d.ts") ? [p] : [];
  });
  const violations = [];
  for (const file of walk(SRC)) {
    violations.push(...findDirectProvenanceReads(readFileSync(file, "utf8"), file.replace(SRC, "src/")));
  }
  assert.deepEqual(violations, [],
    `发现直读轮记录 provenance 字段（应改走 readFoldProvenance）:\n${violations.join("\n")}`);
});

test("gap1/P8 源码钉反向证：新增直读会红、合法读不红", () => {
  // 会被判为直读的写法（任一处都足以让钉变红）。
  for (const snippet of [
    "const x = record.foldedSummary;",
    "const x = record.ttlDegradations;",
    "const x = record[\"foldedSummary\"];",
    "const x = record['ttlDegradations'];",
    "const { foldedSummary } = record;",
    "const x = someCall().foldedSummary;",
    "const x = record[FOLD_SUMMARY_RECORD_FIELD];",
    "const x = record[TTL_DEGRADATION_RECORD_FIELD];",
  ]) {
    assert.ok(findDirectProvenanceReads(snippet, "synthetic.js").length > 0,
      `应抓到直读却漏了：${snippet}`);
  }
  // 合法写法：均不得报。
  for (const snippet of [
    "return readFoldProvenance(record).foldedSummary;",
    "return readFoldProvenance(record).ttlDegradations;",
    "const p = readFoldProvenance(record);\nreturn p.foldedSummary;",
    "const { foldedSummary, ttlDegradations } = readFoldProvenance(record);",
    "export const FOLD_SUMMARY_RECORD_FIELD = \"foldedSummary\";",
    "export const TTL_DEGRADATION_RECORD_FIELD = \"ttlDegradations\";",
    "const fact = readFoldProvenance(record).foldedSummary?.foldedRoundRange?.to;",
    "function readFoldProvenance(record) {\n  return { foldedSummary: record[FOLD_SUMMARY_RECORD_FIELD], ttlDegradations: record[TTL_DEGRADATION_RECORD_FIELD] };\n}",
  ]) {
    assert.deepEqual(findDirectProvenanceReads(snippet, "synthetic.js"), [],
      `合法读却报红：${snippet}`);
  }
});
