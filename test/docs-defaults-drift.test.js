// 默认值漂移测试（issue 261201-12）：白名单里每一条钉两件事——
//   ① 契约文档（EN + CN）里那句「默认值」原句还在；② 代码里的常量真值等于文档声称的值。
// 只比数字 / 布尔 / 字面串，不审散文语义（仓库红线：脚本不审文本语义）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
/**
 * 源码只按**代码行**匹配，先剥掉注释（复审 #1049 nit）：
 * 否则 `// replayPolicy = "always-replay"` 这种注释里的旧值会让漂移漏报——
 * 匹配到注释等于什么都没验。
 */
function codeOnly(text) {
  return text
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
}

const EN = read("docs/host-consumer-contract.md");
const CN = read("docs/host-consumer-contract_cn.md");
const ORCH = codeOnly(read("src/loop/orchestrator.js"));

test("retry defaults false", () => {
  assert.match(EN, /`retry` defaults to `false`/); // 文档句（EN）
  assert.match(CN, /`retry` 默认 `false`/); // 文档句（CN）
  assert.match(ORCH, /retry = false,/); // 真值：runToolLoop 解构默认（orchestrator.js:867）
});

test("replayPolicy defaults per-tool-declaration", () => {
  // issue #833 已把默认从 always-replay 翻成 per-tool-declaration；文档曾漏改，本条把二者钉回相等。
  assert.match(EN, /`replayPolicy` defaults to `"per-tool-declaration"`/); // 文档句（EN）
  assert.match(CN, /`replayPolicy` 默认为 `"per-tool-declaration"`/); // 文档句（CN）
  assert.match(ORCH, /replayPolicy = "per-tool-declaration",/); // 真值：orchestrator.js:851
});

test("topOnly defaults true", () => {
  assert.match(EN, /`topOnly` defaults to `true`/); // 文档句（EN）
  assert.match(CN, /`topOnly` 缺省 `true`/); // 文档句（CN）
  assert.match(codeOnly(read("src/text/parse-model-json.js")), /topOnly = true/); // 真值：parseModelJson 解构默认（parse-model-json.js:121）
});

test("toolResultTtl defaults 2 / toolResultFoldMinTokens defaults 4000", () => {
  assert.match(EN, /`toolResultTtl` defaults to `2`/); // 文档句（EN）
  assert.match(CN, /`toolResultTtl`\s*默认为 `2`/); // 文档句（CN）
  assert.match(EN, /`toolResultFoldMinTokens` defaults to `4000`/); // 文档句（EN）
  assert.match(CN, /`toolResultFoldMinTokens` 默认为估算的\s*`4000`/); // 文档句（CN）
  const ttl = codeOnly(read("src/loop/tool-result-ttl.js"));
  assert.match(ttl, /export const TOOL_RESULT_TTL_DEFAULT = 2;/); // 真值：tool-result-ttl.js:16
  assert.match(ttl, /export const TOOL_RESULT_FOLD_MIN_TOKENS_DEFAULT = 4000;/); // 真值：tool-result-ttl.js:17
});

test("keepRatio defaults 0.5", () => {
  assert.match(EN, /`config\.folding\.context\.keepRatio`, \*\*default 0\.5\*\*/); // 文档句（EN）
  assert.match(CN, /`config\.folding\.context\.keepRatio`，\s*\*\*默认 0\.5\*\*/); // 文档句（CN）
  assert.match(codeOnly(read("src/compact/helpers.js")), /export const DEFAULT_KEEP_RATIO = 0\.5;/); // 真值：DEFAULT_KEEP_RATIO（helpers.js:242）
});

test("deliverables gate timeout defaults 30s (issue #1338: renamed deliverablesTimeoutMs)", () => {
  // issue #1338：guard 自身超时随 guard 一起消失，这个旋钮现在只管交付物闸门的**每条判据**截止线。
  // 文档侧的真值句改了名与口径，于是本条锚三处：契约里点名旋钮的中英原句、升级指南里「默认值
  // `30000` 不变」的中英两行、架构文档里那行解构默认（EN + CN），最后钉代码真值。
  assert.match(EN, /The timeout knob is `config\.guard\.deliverablesTimeoutMs`/); // 文档句（EN）
  assert.match(CN, /超时旋钮是 `config\.guard\.deliverablesTimeoutMs`/); // 文档句（CN）
  assert.match(
    read("docs/host-upgrade-guide-0.45.0.md"),
    /renamed `config\.guard\.deliverablesTimeoutMs`\*\* \(value and default `30000` unchanged/,
  ); // 升级指南（EN）：取值与默认值不变
  assert.match(
    read("docs/host-upgrade-guide-0.45.0_cn.md"),
    /改名 `config\.guard\.deliverablesTimeoutMs`\*\*（取值与默认值 `30000` 不变/,
  ); // 升级指南（CN）
  assert.match(read("docs/architecture.md"), /guard: \{ deliverablesTimeoutMs = 30000 \},/); // 架构文档（EN）
  assert.match(read("docs/architecture_cn.md"), /guard: \{ deliverablesTimeoutMs = 30000 \},/); // 架构文档（CN）
  assert.match(ORCH, /deliverablesTimeoutMs = 30_000,/); // 真值：runToolLoop 解构默认（orchestrator.js，单位：毫秒 = 30s）
  assert.doesNotMatch(ORCH, /finalGuardTimeoutMs/); // 旧名在代码侧已无消费者（注释已被 codeOnly 剥掉，写在注释里的旧名骗不过这条）
});

// issue #261202-08：`recall_ask` subagent + grep 子循环的四个旋钮默认值——文档 EN/CN 原句 + 代码真值必须相等。
test("recall subagent knobs defaults (issue #261202-08)", () => {
  const RA = codeOnly(read("src/tools/recall-ask.js"));
  const RR = codeOnly(read("src/loop/recall-runner.js"));
  const rowCell = (doc, keyToken, cell) => {
    const line = doc.split("\n").find((l) => l.includes(`\`${keyToken}\``) && l.includes("|"));
    assert.ok(line, `doc table line for ${keyToken} missing`);
    assert.ok(line.includes(cell), `default cell ${cell} missing for ${keyToken}`);
  };
  // 三个正整数旋钮
  const num = [
    ["config.folding.context.recallSubagentMaxToolCalls", 6, "recallSubagentMaxToolCalls: 6,"],
    ["config.folding.context.recallSubagentBudgetTokens", 32000, "recallSubagentBudgetTokens: 32000,"],
    ["config.folding.context.recallSliceTokens", 15000, "recallSliceTokens: 15000,"],
  ];
  for (const [key, value, codePat] of num) {
    const cell = `| \`${value}\` |`;
    rowCell(EN, key, cell); // 文档句（EN）
    rowCell(CN, key, cell); // 文档句（CN）
    assert.match(RA, new RegExp(codePat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `代码真值缺失：${codePat}`);
  }
  // 第七个：recallProtocol 缺省 "subagent"（字符串模式选择器；#261202-16 翻缺省后）
  rowCell(EN, "config.folding.context.recallProtocol", `| \`"subagent"\` |`);
  rowCell(CN, "config.folding.context.recallProtocol", `| \`"subagent"\` |`);
  assert.match(RR, /protocol = "pointers"/); // 真值：recallOnce 缺省协议（recall-runner.js）
});

test("GREP_MAX_RESULTS_HARD_CAP stays 200 (shared cap for host-implemented search tools)", () => {
  // 库不再自带内容搜索工具（ADR-023），但这个常量作为**宿主自建搜索工具的共享上限**保留导出
  // ⇒ 它是契约值，不是死常量：文档两边各一句 + 源码真值，三处必须对齐（改它等于改宿主的输出预算）。
  assert.match(EN, /`GREP_MAX_RESULTS_HARD_CAP` \(\*\*200\*\*\)/); // 契约句（EN）
  assert.match(CN, /`GREP_MAX_RESULTS_HARD_CAP`（\*\*200\*\*）/); // 契约句（CN）
  assert.match(
    codeOnly(read("src/tools/file-tools.js")),
    /export const GREP_MAX_RESULTS_HARD_CAP = 200;/,
  ); // 真值（注释已被 codeOnly 剥掉，写进注释里的旧值骗不过这条）
});

// issue #1138（PR #1139 复审 Major②）：折叠摘要器的两个缺省上限从扁平常数改成**派生值**后，
// 契约文档（EN + CN）必须同时写下派生口径，且文档里那几个数必须就是代码常量。
test("fold summarizer derived defaults (issue #1138)", () => {
  const FL = codeOnly(read("src/compact/fold-llm.js"));
  // 文档原句（两边同改）：`49152` 只是下限，缺省按窗口派生。
  assert.ok(EN.includes("`49152` is a **floor**"), "EN 缺省口径句缺失");
  assert.ok(CN.includes("`49152` 是**下限**"), "CN 缺省口径句缺失");
  assert.ok(EN.includes("max(49152, floor(tokenBound / 8) * 4)"), "EN 输入上限派生式缺失");
  assert.ok(CN.includes("max(49152, floor(tokenBound / 8) * 4)"), "CN 输入上限派生式缺失");
  // 整折死线：分块路径按块数派生，非分块单发保持 30 s。
  assert.ok(EN.includes("max(30000, chunkCount × 15000)"), "EN 整折死线派生式缺失");
  assert.ok(CN.includes("max(30000, 块数 × 15000)"), "CN 整折死线派生式缺失");
  // #1074 那段预算账里必须交代 `details.failFast` 这个新事实。
  assert.ok(EN.includes("`details.failFast`"), "EN failFast 事实句缺失");
  assert.ok(CN.includes("`details.failFast`"), "CN failFast 事实句缺失");
  // 代码真值：文档里那几个数就是这几个常量（48 KiB = 49152）。
  assert.match(FL, /const DEFAULT_SUMMARIZER_INPUT_MAX_BYTES = 48 \* 1024;/);
  assert.match(FL, /const DEFAULT_SUMMARIZER_CHUNK_DIVISOR = 8;/);
  assert.match(FL, /const SUMMARIZER_BYTES_PER_TOKEN = 4;/);
  assert.match(FL, /const DEFAULT_SUMMARIZER_BUDGET_MS = 30_000;/);
  assert.match(FL, /const DEFAULT_SUMMARIZER_CALL_ALLOWANCE_MS = 15_000;/);
});
