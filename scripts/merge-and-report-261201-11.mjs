#!/usr/bin/env node
// 工单 261201-11 ②③④：把「五个场景重跑 results.json」与「S1 的 results-s1.json」合并成
// 内部一致的一份（同一口径 maxTokens=8192），并产出主表之外的两样东西：
//   ④ `noAnswerAfterCap` 单列清单（这类是「测不出」不是「答错」）；
//   空回答格的 `termination` 检查（若仍是 max_tool_rounds_no_answer / max_tokens ⇒ 8192 仍不够）。
//
//   node scripts/merge-and-report-261201-11.mjs \
//     --rerun ~/projects/erix-runs/261201-e2e-rerun/results.json \
//     --s1    ~/projects/erix-runs/261201-e2e-s1/results-s1.json \
//     --out-merged ~/projects/erix-runs/261201-e2e-rerun/results-merged.json
//
// 主表（场景 × 组）用 scripts/analyze-fold-e2e-40reps.mjs 对 --out-merged 跑即可（口径一致）。
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

// 缺省值按本机家目录拼，不写死绝对路径（`~` 在 Node 里不展开）。
const RUNS = join(homedir(), "projects", "erix-runs");

const { values: cli } = parseArgs({
  args: process.argv.slice(2),
  options: {
    rerun: { type: "string", default: join(RUNS, "261201-e2e-rerun", "results.json") },
    s1: { type: "string", default: join(RUNS, "261201-e2e-s1", "results-s1.json") },
    "out-merged": { type: "string", default: join(RUNS, "261201-e2e-rerun", "results-merged.json") },
  },
  strict: false,
});

const rerunData = JSON.parse(readFileSync(cli.rerun, "utf8"));
const s1Data = JSON.parse(readFileSync(cli.s1, "utf8"));
const rerunRows = rerunData.results ?? [];
const s1Rows = s1Data.results ?? [];

// 按 scenario+rep 去重：重跑优先（口径新），S1 只补它自己的场景（1）。
const byKey = new Map();
for (const r of s1Rows) byKey.set(`${r.scenario}#${r.rep}`, r);
for (const r of rerunRows) byKey.set(`${r.scenario}#${r.rep}`, r);
const merged = [...byKey.values()].sort((a, b) => (Number(a.scenario) - Number(b.scenario)) || (a.rep - b.rep));

// 口径一致性核对：所有行的 maxTokens 必须只有一个值（应 8192）。
function maxTokensSeen(rows) {
  const set = new Set();
  for (const r of rows) {
    for (const g of Object.keys(r.groupConfigs ?? {})) {
      const m = r.groupConfigs[g]?.maxTokens;
      if (m !== undefined && m !== null) set.add(m);
    }
    for (const g of ["real", "realRecall", "handoff", "handoffRecall"]) {
      const t = r.modes?.[g]?.termination;
      void t; // termination 不参与口径核对
    }
  }
  return [...set];
}

const mergedMeta = {
  ...rerunData,
  mergedFrom: { rerun: cli.rerun, s1: cli.s1 },
  slot: rerunData.slot ?? s1Data.slot,
  results: merged,
  rowsWritten: merged.length,
};

const ids = [...new Set(merged.map((r) => String(r.scenario)))].sort((a, b) => Number(a) - Number(b));
console.log(`合并：S1 ${s1Rows.length} 行 + 重跑 ${rerunRows.length} 行 → ${merged.length} 行｜场景 ${ids.join(",")}`);
console.log(`模型：${mergedMeta.slot}｜口径 maxTokens（应唯一 8192）：${maxTokensSeen(merged).join(",")}`);

// validity 分布 + 原因分桶
const vd = {};
const invalidReasons = {};
const undecReasons = {};
for (const r of merged) {
  vd[r.validity] = (vd[r.validity] ?? 0) + 1;
  if (r.validity === "INVALID") invalidReasons[r.validityReason ?? r.invalidCategory ?? "unspecified"] = (invalidReasons[r.validityReason ?? "unspecified"] ?? 0) + 1;
  if (r.validity === "UNDECIDABLE") undecReasons[r.validityReason ?? "unspecified"] = (undecReasons[r.validityReason ?? "unspecified"] ?? 0) + 1;
}
console.log(`validity 分布：${Object.entries(vd).map(([k, v]) => `${k}=${v}`).join("｜")}`);
console.log(`INVALID 原因：${Object.entries(invalidReasons).map(([k, v]) => `${k}×${v}`).join("、") || "无"}`);
console.log(`UNDECIDABLE 原因：${Object.entries(undecReasons).map(([k, v]) => `${k}×${v}`).join("、") || "无"}`);

// ④ noAnswerAfterCap 单列 + 空回答 termination 检查
const JUDGED = ["real", "realRecall", "handoffRecall", "handoff"];
const capCells = [];
const emptyAnswerCells = [];
for (const r of merged) {
  for (const g of JUDGED) {
    const m = r.modes?.[g];
    if (!m || m.correct === undefined || m.correct === null && m.termination == null) {
      // 组不存在（如非 handoff 场景没有 handoff*）跳过
    }
    if (!m) continue;
    const answerEmpty = String(m.answer ?? "").trim() === "";
    const term = m.termination ?? null;
    const isCap = m.noAnswerAfterCap === true || term === "max_tool_rounds_no_answer";
    const termNotEnough = term === "max_tool_rounds_no_answer" || term === "max_tokens";
    if (isCap) {
      capCells.push({ scenario: String(r.scenario), rep: r.rep, group: g, termination: term, noAnswerAfterCap: m.noAnswerAfterCap === true, correct: m.correct });
    }
    if (answerEmpty || isCap || termNotEnough) {
      emptyAnswerCells.push({ scenario: String(r.scenario), rep: r.rep, group: g, termination: term, answerEmpty, noAnswerAfterCap: m.noAnswerAfterCap === true, correct: m.correct, enough: !termNotEnough });
    }
  }
}
console.log("\n【④ noAnswerAfterCap 单列（测不出 ≠ 答错）】");
if (!capCells.length) console.log("  （无）");
for (const c of capCells) console.log(`  S${c.scenario} rep${c.rep} [${c.group}] termination=${c.termination} noAnswerAfterCap=${c.noAnswerAfterCap} correct=${c.correct}`);
console.log(`  合计：${capCells.length} 格（按组：${Object.entries(capCells.reduce((m, c) => { m[c.group] = (m[c.group] ?? 0) + 1; return m; }, {})).map(([k, v]) => `${k}=${v}`).join("、") || "无"}）`);

console.log("\n【空回答 / 撞上限未答 的 termination 检查（8192 是否仍不够）】");
if (!emptyAnswerCells.length) console.log("  （无空回答格）");
for (const c of emptyAnswerCells) {
  console.log(`  S${c.scenario} rep${c.rep} [${c.group}] termination=${c.termination} 空答=${c.answerEmpty} noAnswerAfterCap=${c.noAnswerAfterCap} ⇒ 8192 ${c.enough ? "足够（已作答/非撞输出上限）" : "仍不够（撞上限未答/max_tokens）"}`);
}
const notEnough = emptyAnswerCells.filter((c) => !c.enough);
console.log(`  ⇒ 仍受输出上限影响的格：${notEnough.length}（${notEnough.map((c) => `S${c.scenario}r${c.rep}${c.group}`).join("、") || "无"}）`);

if (cli["out-merged"]) {
  writeFileSync(cli["out-merged"], JSON.stringify(mergedMeta, null, 2), "utf8");
  console.log(`\n合并 JSON：${cli["out-merged"]}（${merged.length} 行）`);
}
