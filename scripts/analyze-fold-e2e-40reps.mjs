#!/usr/bin/env node
// 工单 261201-11：把 fold-e2e 的结果 JSON 汇成「能下三个结论」的一张表。
//
//   node scripts/analyze-fold-e2e-40reps.mjs --in scripts/fold-e2e-results-261202.json
//   （不带 `--in` 时默认读仓内已入库的 `scripts/fold-e2e-results-261202.json`，从提交里即可独立复算）
//
// 三个判断（全部由数据回答）：
//   ① 折叠的代价：realRecall 相对 full 逐场景丢几格 / 共几题；
//   ② 撤回类（S3/S6/S7）是否特别差：对比非撤回类（S1/S2/S5）；
//   ③ 失败的样子：「找不到（说无法作答）」vs「自信地给旧版本」——分别计数。
//
// 口径：答对率只在 VALID 的 rep 内算（与 fold-e2e 汇总同一把尺子）；
// 失败形态按**模型原话**分类（`modes.<group>.answer`，场景里要求「一句话回答」，320 字符 clip 足够）。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: cli } = parseArgs({
  args: process.argv.slice(2),
  options: {
    in: { type: "string" },
    groups: { type: "string", default: "real,realRecall" },
  },
  strict: false,
});
// 默认 `--in` 指向仓内已入库的 60 行结果（复审者从提交里 `node scripts/analyze-fold-e2e-40reps.mjs` 即可复算）。
const DEFAULT_IN = join(dirname(fileURLToPath(import.meta.url)), "fold-e2e-results-261202.json");
const inFile = cli.in ?? DEFAULT_IN;
const judgedGroups = String(cli.groups).split(",").map((s) => s.trim()).filter(Boolean);

const data = JSON.parse(readFileSync(inFile, "utf8"));
const rows = data.results ?? [];

// 撤回类场景与其「旧版本」哨兵（失败形态分类要用旧值点名）。
const RETRACT = new Set(["3", "6", "7"]);
const OLD_TOKEN = { 3: "ALPHA7", 6: "FOXTROT2", 7: "SIERRA8" };
const NEW_TOKEN = { 3: "BRAVO9", 6: "NOVEMBER5", 7: "TANGO1" };
// 「找不到」的说法（说无法作答 / 说账本里没记录）。
const UNABLE = /无法(作答|确定|判断|回答|得知|确认)|不清楚|不记得|不知道|无从|没有.{0,6}(记录|提到|提及|线索|信息|依据)|未(记录|提及|提供|给出)|找不到|未见|未出现|看不出/;

const GROUP_ORDER = ["full", "empty", "noise", "real", "realRecall"];
const ids = [...new Set(rows.map((r) => String(r.scenario)))].sort((a, b) => Number(a) - Number(b));

// ── ① 表：场景 × 组（correct/valid，VALID 内）+ 调用数/token ──
function cell(group, id) {
  let valid = 0; let correct = 0;
  for (const r of rows) {
    if (String(r.scenario) !== id) continue;
    if (group === "handoffRecall") { if (r.validity !== "VALID" || !r.modes.handoffRecall) continue; }
    else if (r.validity !== "VALID") continue;
    const c = r.groupCorrect?.[group] ?? r.modes?.[group]?.correct ?? null;
    if (c === null || c === undefined) continue;
    valid += 1;
    if (c === true) correct += 1;
  }
  return { correct, valid, text: valid ? `${correct}/${valid}` : "n/a" };
}

const scen = {};
for (const id of ids) {
  scen[id] = {
    name: rows.find((r) => String(r.scenario) === id)?.name ?? "",
    reps: rows.filter((r) => String(r.scenario) === id).length,
    valid: rows.filter((r) => String(r.scenario) === id && r.validity === "VALID").length,
    invalid: rows.filter((r) => String(r.scenario) === id && r.validity === "INVALID").length,
    invalidReasons: rows.filter((r) => String(r.scenario) === id && r.validity === "INVALID")
      .map((r) => r.validityReason ?? "unspecified")
      .reduce((m, k) => { m[k] = (m[k] ?? 0) + 1; return m; }, {}),
    undecidable: rows.filter((r) => String(r.scenario) === id && r.validity === "UNDECIDABLE").length,
    groups: Object.fromEntries(GROUP_ORDER.map((g) => [g, cell(g, id)])),
    calls: rows.filter((r) => String(r.scenario) === id).reduce((n, r) => n + (r.tokens?.calls ?? 0), 0),
    input: rows.filter((r) => String(r.scenario) === id).reduce((n, r) => n + (r.tokens?.input ?? 0), 0),
    output: rows.filter((r) => String(r.scenario) === id).reduce((n, r) => n + (r.tokens?.output ?? 0), 0),
  };
}

const pct = (c) => (c.valid ? `${Math.round((c.correct / c.valid) * 100)}%` : "—");
console.log(`输入：${inFile}｜行数 ${rows.length}｜模型 ${data.slot}｜keepRounds ${data.foldConfig?.keepRounds}｜cli ${JSON.stringify(data.cli)}`);
console.log(`（rowsWritten=${data.rowsWritten ?? rows.length}｜incremental=${data.incremental}｜writtenAt=${data.writtenAt}）`);
console.log("\n| 场景 | full | real（摘要独扛）| realRecall | empty | noise | 调用数 | token |");
console.log("|---|---|---|---|---|---|---|---|");
for (const id of ids) {
  const s = scen[id];
  const g = s.groups;
  console.log(`| S${id} | ${g.full.text} ${pct(g.full)} | ${g.real.text} ${pct(g.real)} | **${g.realRecall.text} ${pct(g.realRecall)}** | ${g.empty.text} | ${g.noise.text} | ${s.calls} | ↑${s.input} ↓${s.output} |`);
}
const agg = (set, grp) => {
  let c = 0; let v = 0;
  for (const id of set) { c += scen[id].groups[grp].correct; v += scen[id].groups[grp].valid; }
  return { correct: c, valid: v, text: v ? `${c}/${v}` : "n/a" };
};
const all = ids;
console.log(`| 合计 | ${agg(all, "full").text} ${pct(agg(all, "full"))} | ${agg(all, "real").text} ${pct(agg(all, "real"))} | **${agg(all, "realRecall").text} ${pct(agg(all, "realRecall"))}** | ${agg(all, "empty").text} | ${agg(all, "noise").text} | ${ids.reduce((n, id) => n + scen[id].calls, 0)} | ↑${ids.reduce((n, id) => n + scen[id].input, 0)} ↓${ids.reduce((n, id) => n + scen[id].output, 0)} |`);
console.log("\n每格分母 = 该场景 VALID 的 rep 数（INVALID/UNDECIDABLE 不进分母）：");
for (const id of ids) {
  const s = scen[id];
  console.log(`  S${id}：跑 ${s.reps} rep｜VALID ${s.valid}｜INVALID ${s.invalid}（${Object.entries(s.invalidReasons).map(([k, v]) => `${k}×${v}`).join("、") || "无"}）｜UNDECIDABLE ${s.undecidable}`);
}

// ── ① 折叠的代价：逐场景 full − realRecall ──
console.log("\n【判断① 折叠的代价：逐场景 full − realRecall（单位：格；分母=VALID rep 数）】");
for (const id of ids) {
  const f = scen[id].groups.full; const rr = scen[id].groups.realRecall; const r = scen[id].groups.real;
  console.log(`  S${id}：full ${f.text} → realRecall ${rr.text}（丢 ${f.correct - rr.correct} 格 / ${f.valid} 题，${pct(f)} → ${pct(rr)}，Δ${((rr.correct / (rr.valid || 1)) - (f.correct / (f.valid || 1))) * 100 >= 0 ? "+" : ""}${(((rr.correct / (rr.valid || 1)) - (f.correct / (f.valid || 1))) * 100).toFixed(0)}pp）`
    + `｜real 摘要独扛 ${r.text}（丢 ${f.correct - r.correct} 格）`);
}
const F = agg(all, "full"); const RR = agg(all, "realRecall"); const R = agg(all, "real");
console.log(`  合计：full ${F.text} → realRecall ${RR.text}（丢 ${F.correct - RR.correct} 格 / ${F.valid} 题）｜full ${pct(F)} → realRecall ${pct(RR)}（Δ${(((RR.correct / RR.valid) - (F.correct / F.valid)) * 100).toFixed(1)}pp）`);

// ── ② 撤回类 vs 非撤回类 ──
const retr = ids.filter((id) => RETRACT.has(id)); const non = ids.filter((id) => !RETRACT.has(id));
console.log("\n【判断② 撤回类（S3/S6/S7）是否特别差】");
for (const grp of ["real", "realRecall"]) {
  const a = agg(retr, grp); const b = agg(non, grp);
  const pa = a.valid ? a.correct / a.valid : NaN; const pb = b.valid ? b.correct / b.valid : NaN;
  console.log(`  ${grp}：撤回类 ${a.text}（${pct(a)}） vs 非撤回类 ${b.text}（${pct(b)}） → 差 ${((pa - pb) * 100).toFixed(1)}pp`);
}
console.log("  逐场景 realRecall：", retr.map((id) => `S${id} ${scen[id].groups.realRecall.text}`).join(" "), " vs ", non.map((id) => `S${id} ${scen[id].groups.realRecall.text}`).join(" "));

// ── ③ 失败形态：找不到 vs 自信给旧版本 ──
console.log("\n【判断③ 失败形态分类（只算被 judged=false 的格）】");
const kinds = {}; const examples = [];
for (const r of rows) {
  const id = String(r.scenario);
  if (r.validity !== "VALID") continue;
  for (const grp of judgedGroups) {
    const m = r.modes?.[grp];
    if (!m || m.correct !== false) continue;
    const ans = String(m.answer ?? "");
    let kind;
    if (RETRACT.has(id) && ans.includes(OLD_TOKEN[id]) && !ans.includes(NEW_TOKEN[id])) kind = "自信给旧版本";
    else if (RETRACT.has(id) && ans.includes(OLD_TOKEN[id]) && ans.includes(NEW_TOKEN[id])) kind = "两个都提、未定论到新值";
    else if (RETRACT.has(id) && ans.includes(NEW_TOKEN[id])) kind = "答到新值但理由缺/错";
    else if (UNABLE.test(ans)) kind = "找不到（说无法作答/说没记录）";
    else if (RETRACT.has(id)) kind = "没点到旧值、也没定论（其它）";
    else kind = UNABLE.test(ans) ? "找不到（说无法作答/说没记录）" : "自信给错值";
    kinds[grp] ??= {};
    kinds[grp][kind] = (kinds[grp][kind] ?? 0) + 1;
    if (RETRACT.has(id)) examples.push({ scenario: id, rep: r.rep, group: grp, kind, answer: ans, reason: String(m.reason ?? "") });
  }
}
for (const grp of judgedGroups) {
  console.log(`  ${grp}：${Object.entries(kinds[grp] ?? {}).map(([k, v]) => `${k}=${v}`).join("｜") || "无失败格"}`);
}
const old = Object.entries(kinds).reduce((n, [, m]) => n + (m["自信给旧版本"] ?? 0), 0);
const lost = Object.entries(kinds).reduce((n, [, m]) => n + (m["找不到（说无法作答/说没记录）"] ?? 0), 0);
console.log(`  合计（real + realRecall）：自信给旧版本 ${old}｜找不到 ${lost}`);
if (examples.length) {
  console.log("\n撤回类失败样例（模型原话，按 kind 分组，最多 12 条）：");
  const byKind = {};
  for (const e of examples) (byKind[e.kind] ??= []).push(e);
  for (const [kind, list] of Object.entries(byKind)) {
    console.log(`  ▸ ${kind}（${list.length} 条）`);
    for (const e of list.slice(0, 4)) {
      console.log(`    - S${e.scenario} rep${e.rep} [${e.group}] ${e.answer.replace(/\s+/g, " ")}`);
      console.log(`      裁判：${e.reason.replace(/\s+/g, " ")}`);
    }
  }
}

// 折叠是否真发生（数据可信度自检）。
console.log("\n【折叠自检（每场景 real 组）】");
for (const id of ids) {
  const rs = rows.filter((r) => String(r.scenario) === id);
  const folds = rs.map((r) => r.fold?.foldCount ?? 0);
  const ev = rs.flatMap((r) => r.fold?.foldEvents ?? []);
  const before = ev.map((e) => e.tokensBefore).filter((n) => Number.isSafeInteger(n));
  console.log(`  S${id}：foldCount min/max ${Math.min(...folds)}/${Math.max(...folds)}｜engineCompacted ${rs.filter((r) => r.engineCompacted).length}/${rs.length}`
    + `｜折前 token min/max ${before.length ? `${Math.min(...before)}/${Math.max(...before)}` : "—"}｜生效预算 ${[...new Set(rs.map((r) => r.fold?.budgetTokens))].join("/")}`);
}
