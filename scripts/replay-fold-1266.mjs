// @ts-check
// issue #1266（D2）：机械重放 fold-summary-hygiene 条目（第五次重放）。
// 口径与 #1264 那次相同：取值来源 = 引擎自己（capture()），但**只改本轮口径涉及的差异**：
//   · 删掉引擎不再写的键（本轮 = 轮记录上的全文归档键 toolOutputs）；
//   · 覆盖值（本轮 = 超限桩文案「完整输出已由引擎归档」→「完整输出不再保留」）；
//   · #1261 起不再产出的 runState / runStateMeta **保留**（不在本次口径内，夹具侧由
//     test/store/message-journal-golden.test.js 的 RETIRED_ROUND_RECORD_KEYS 剥离通道处理）。
// 基线两场景条目与 volatileKeys 一字不动（脚本里有守卫）。
import { readFile, writeFile } from "node:fs/promises";

// 评审 finding 6：不得依赖临时工作树。捕获脚本与本脚本**同目录**，用 `import.meta.url` 相对定位；
// 夹具路径由被导入模块自己给出（它内部也是按 `import.meta.url` 算的），所以任何检出目录都能跑。
const {
  BASELINE_FIXTURE_SHA256,
  BASELINE_SCENARIO_NAMES,
  baselineFingerprintOf,
  capture,
  FIXTURE,
} = await import(new URL("./message-journal-golden.mjs", import.meta.url).href);

const TARGET = "fold-summary-hygiene";
/** #1261 起引擎不再写、但夹具侧仍保留的键（本次不洗）。 */
const KEPT_FROM_CAPTURING = new Set(["runState", "runStateMeta"]);

const stats = { replaced: 0, dropped: [], added: [] };

function sameShape(left, right) {
  return Array.isArray(left) === Array.isArray(right)
    && (Array.isArray(left) || (typeof left === "object") === (typeof right === "object"));
}

function merge(committedValue, capturedValue, path) {
  if (Array.isArray(committedValue)) {
    if (!Array.isArray(capturedValue)) throw new Error(`形状不符：${path}`);
    if (capturedValue.length !== committedValue.length) {
      throw new Error(`数组长度不符：${path} 夹具 ${committedValue.length} vs 现捕 ${capturedValue.length}`);
    }
    return committedValue.map((item, index) => merge(item, capturedValue[index], `${path}[${index}]`));
  }
  if (committedValue !== null && typeof committedValue === "object") {
    if (capturedValue === null || typeof capturedValue !== "object" || Array.isArray(capturedValue)) {
      throw new Error(`形状不符：${path}`);
    }
    const out = {};
    for (const [key, value] of Object.entries(committedValue)) {
      if (!Object.hasOwn(capturedValue, key)) {
        if (KEPT_FROM_CAPTURING.has(key)) {
          out[key] = value;
        } else {
          stats.dropped.push(`${path}.${key}`);
        }
        continue;
      }
      out[key] = merge(value, capturedValue[key], `${path}.${key}`);
    }
    for (const key of Object.keys(capturedValue)) {
      if (!Object.hasOwn(committedValue, key)) {
        stats.added.push(`${path}.${key}`);
        out[key] = capturedValue[key];
      }
    }
    return out;
  }
  if (committedValue !== capturedValue) {
    stats.replaced += 1;
    if (typeof committedValue === "string" && typeof capturedValue === "string") {
      if (committedValue.length > 120 || capturedValue.length > 120) return capturedValue;
    }
    return capturedValue;
  }
  return committedValue;
}

const committed = JSON.parse(await readFile(FIXTURE, "utf8"));
if (baselineFingerprintOf(committed) !== BASELINE_FIXTURE_SHA256) {
  throw new Error("已提交夹具的基线指纹对不上，先查夹具状态再重放");
}
const fresh = await capture();
const baselineBefore = BASELINE_SCENARIO_NAMES.map((name) => (
  JSON.stringify(committed.scenarios.find((item) => item.name === name))
));

const committedEntry = committed.scenarios.find((item) => item.name === TARGET);
const freshEntry = fresh.scenarios.find((item) => item.name === TARGET);
if (committedEntry === undefined || freshEntry === undefined) throw new Error(`缺场景 ${TARGET}`);
const merged = merge(committedEntry, freshEntry, TARGET);

const fixture = {
  ...committed,
  scenarios: committed.scenarios.map((item) => (item.name === TARGET ? merged : item)),
};
const serialized = `${JSON.stringify(fixture, null, 2)}\n`;

// 守卫：基线两场景条目一字未动（重新解析后逐字比对）。
const after = JSON.parse(serialized);
const baselineAfter = BASELINE_SCENARIO_NAMES.map((name) => (
  JSON.stringify(after.scenarios.find((item) => item.name === name))
));
for (const [index, name] of BASELINE_SCENARIO_NAMES.entries()) {
  if (baselineBefore[index] !== baselineAfter[index]) throw new Error(`基线条目被改动：${name}`);
}
if (JSON.stringify(after.volatileKeys) !== JSON.stringify(committed.volatileKeys)) {
  throw new Error("volatileKeys 被改动");
}
if (baselineFingerprintOf(after) !== BASELINE_FIXTURE_SHA256) throw new Error("基线指纹变了");

await writeFile(FIXTURE, serialized, "utf8");
console.log(`重放完成：${TARGET}`);
console.log(`  覆盖值 ${stats.replaced} 处`);
console.log(`  删键 ${stats.dropped.length} 处：${stats.dropped.join(", ")}`);
console.log(`  加键 ${stats.added.length} 处：${stats.added.join(", ")}`);
