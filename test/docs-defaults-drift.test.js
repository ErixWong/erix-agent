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

test("partialPersistence defaults false", () => {
  assert.match(EN, /`config\.run\.partialPersistence` defaults to `false`/); // 文档句（EN）
  assert.match(CN, /`config\.run\.partialPersistence` 默认为 `false`/); // 文档句（CN）
  assert.match(ORCH, /partialPersistence = false,/); // 真值：runToolLoop 解构默认（orchestrator.js:855）
});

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

test("final guard timeout defaults 30s", () => {
  assert.match(EN, /the guard's own timeout defaults to 30 s/); // 文档句（EN，单位：秒）
  assert.match(CN, /guard 自身超时默认 30s/); // 文档句（CN，单位：秒）
  assert.match(ORCH, /finalGuardTimeoutMs = 30_000,/); // 真值：finalGuardTimeoutMs（orchestrator.js:871，单位：毫秒 = 30s）
});

// issue #1025：`recall_ask` 滚动读取的七个旋钮默认值——文档 EN/CN 原句 + 代码真值必须相等。
test("recall rolling knobs defaults (issue #1025)", () => {
  const RA = codeOnly(read("src/tools/recall-ask.js"));
  const RR = codeOnly(read("src/loop/recall-runner.js"));
  const rowCell = (doc, keyToken, cell) => {
    const line = doc.split("\n").find((l) => l.includes(`\`${keyToken}\``) && l.includes("|"));
    assert.ok(line, `doc table line for ${keyToken} missing`);
    assert.ok(line.includes(cell), `default cell ${cell} missing for ${keyToken}`);
  };
  // 六个正整数旋钮
  const num = [
    ["config.folding.context.recallClueBudgetTokens", 32768, "recallClueBudgetTokens: 32768,"],
    ["config.folding.context.maxClueChars", 120, "maxClueChars: 120,"],
    ["config.folding.context.recallWindowTokens", 8192, "recallWindowTokens: 8192,"],
    ["config.folding.context.maxEvidenceRounds", 4, "maxEvidenceRounds: 4,"],
    ["config.folding.context.maxWindowsPerRound", 4, "maxWindowsPerRound: 4,"],
    ["config.folding.context.maxEvidenceRefs", 5, "maxEvidenceRefs: 5,"],
  ];
  for (const [key, value, codePat] of num) {
    const cell = `| \`${value}\` |`;
    rowCell(EN, key, cell); // 文档句（EN）
    rowCell(CN, key, cell); // 文档句（CN）
    assert.match(RA, new RegExp(codePat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `代码真值缺失：${codePat}`);
  }
  // 第七个：recallProtocol 默认 "pointers"（字符串模式选择器）
  rowCell(EN, "config.folding.context.recallProtocol", `| \`"pointers"\` |`);
  rowCell(CN, "config.folding.context.recallProtocol", `| \`"pointers"\` |`);
  assert.match(RR, /protocol = "pointers"/); // 真值：recallOnce 缺省协议（recall-runner.js）
});
