// issue #498（S3）—— `run` 组的**垂直切片 A12**（第一刀）：当年删掉顶层扁平 `partialPersistence`，
// 它的规范之家是 `config.run.partialPersistence`。**issue #1250 把那片叶子本身也删了**（半截正文
// 那条持久化通道整条退役）⇒ 本片的格子全部**改而不删**，从「扁平拼写已退役、规位仍在」翻成
// 「两种拼写都已退役」：
//   · 扁平拼写：名称闸口拒，文案退回**没有新家**的那一条（`configPathForOption` 答不出家）；
//   · 规位拼写：未知叶子闸口拒（accepted 清单里不许再出现它）。
//
// 这片量到的账（当年，先量后写，全量实测）：`run` 组四件里 `partialPersistence` 单删红格 **16**、
// `outputHygiene` 30、`persistence` 38、`stallDetection` 117（和 201；四件同删 176 ⇒ 重叠 25）。
// 所以当年**按件切片**：这一刀只退 `partialPersistence`。
//
// 本文件钉五件事（全部派生，不手抄键数）：
//
//   P. 旧名反向拒绝钉：顶层再写它 ⇒ 当场拒，文案**逐字**是「没有新家」那一条。
//   G. 闸口二矩阵：规位侧同样是**未知叶子的拒**（不是静默忽略）——issue #1250 之后规位侧不再
//      有 exit 0 的形状。
//   F. 规位里给函数值 ⇒ 仍是「未知叶子」那句话（配置面只装数据这条闸口轮不到它，因为名字先死）。
//   R. 账目：展开相不再产出这个键；schema 与绑定同删（`configSchemaSelfCheck` 的对账闭合）。
//   N. 邻接：`persistence`（模式）与 `store`（端口）都**没动**。
//
// 零真实 LLM（fake provider）、不写盘、不碰真实 `~/.erix`。

import test from "node:test";
import assert from "node:assert/strict";

import {
  CONFIG_NAMESPACE_SCHEMA,
  configPathForOption,
  configSchemaSelfCheck,
} from "../src/loop/config-namespace.js";
import {
  RUN_TOOL_LOOP_OPTION_NAMES,
  normalizeRunToolLoopOptions,
} from "../src/loop/option-normalization.js";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const KEY = "partialPersistence";
const DONE = [{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }];

/**
 * 最小合法 run：一次 end_turn 就结束。
 *
 * ⚠ **不经过 `runDirect` 夹具**：夹具会替调用方把 `run` 组的键搬进规位，于是「扁平拼写被拒」
 * 这一格永远测不到。本文件要测的正是引擎拼写，所以直连 `runToolLoop`，种子也写成引擎拼写
 * `config.input.initialUserMessage`。
 */
function base(extra = {}) {
  return {
    provider: createFakeProvider(DONE),
    executeTool: async () => "ok",
    // #498 S3 A13：`stallDetection` 也退役了扁平写法（家在 `config.run.stallDetection`），所以
    // 这里不再拿它当「仍在白名单的填充键」——那会让本文件随下一片一起红。
    // #498 S3 A23b：`completion` 也退役了（家 `config.run.completion`），填充键一并搬进 `run` 组。
    ...extra,
    // #498 S3 A18：`wrapup` 的扁平写法也退役了（家在 `config.input.wrapup`）。容器**合并**而不是
    // 被 `...extra` 整体覆盖：调用方自带 `config` 时种子与收尾开关都要留下。
    config: {
      ...extra.config,
      input: { initialUserMessage: "go", wrapup: false, ...extra.config?.input },
      run: { completion: false, ...extra.config?.run },
    },
  };
}

/** 直连 `runToolLoop` 的「抛了什么」（不抛返回 null）。 */
function rawError(options) {
  return runToolLoop(options).then(() => null, (error) => error);
}

async function exitCode(options) {
  try {
    await runToolLoop(options);
    return 0;
  } catch {
    return 1;
  }
}

// ================================================================ P. 反向拒绝

test("P1 扁平拼写已退役：名称闸口当场拒，文案退回「没有新家」那一条（issue #1250 删了叶子）", async () => {
  const error = await rawError(base({ [KEY]: false }));
  assert.equal(error instanceof TypeError, true);
  // A12 当年这句还带着 `(its canonical home is config.run.partialPersistence; the flat spelling
  // is rejected)`。叶子没了 ⇒ 闸口答不出家，文案退回最短的那一条：**不许凭空指一个不存在的新家**。
  assert.equal(error.message, `unknown runToolLoop option: "${KEY}"`);
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes(KEY), false, "白名单里不许还有它");
});

// ================================================================ G. 闸口二

test("G1 规位侧同样当场拒：未知叶子，不是静默忽略（issue #1250 之后没有 exit 0 的形状）", async () => {
  for (const value of [false, { intervalMs: 100 }, { intervalMs: 100, minBytes: 0 }]) {
    const label = `${KEY}=${JSON.stringify(value)}`;
    const nested = await exitCode(base({ config: { run: { [KEY]: value, stream: true } } }));
    const flat = await exitCode(base({ [KEY]: value, config: { run: { stream: true } } }));
    assert.equal(nested, 1, `${label}：规位侧必须是 exit 1（叶子已删 ⇒ 未知叶子）`);
    assert.equal(flat, 1, `${label}：扁平拼写已退役 ⇒ 必须当场拒（不是静默忽略）`);
  }
});

test("G2 规位侧的判词点名未知叶子，且 accepted 清单里不许再出现它", async () => {
  const error = await rawError(base({ config: { run: { [KEY]: { intervalMs: 10 } } } }));
  assert.equal(error instanceof TypeError, true);
  assert.match(error.message, new RegExp(`^unknown config\\.run option: "${KEY}"`, "u"));
  assert.match(error.message, /\(accepted: [^)]*\)/u);
  const accepted = error.message.slice(error.message.indexOf("(accepted:"));
  assert.equal(accepted.includes(KEY), false, `accepted 清单里不许还有 ${KEY}：${accepted}`);
});

// ================================================================ F. 函数值

test("F1 规位里给函数值：死的仍是**名字**（`config` 只装数据那条闸口轮不到它）", async () => {
  const error = await rawError(base({ config: { input: { initialUserMessage: "go" }, run: { [KEY]: () => 1 } } }));
  assert.equal(error instanceof TypeError, true);
  assert.match(error.message, new RegExp(`^unknown config\\.run option: "${KEY}"`, "u"));
});

// ================================================================ R. 账目

test("R1 展开相不再产出这个键，schema 与绑定同删（对账闭合，不靠手抄）", async () => {
  const { effectiveOptions } = await normalizeRunToolLoopOptions({ config: {} });
  assert.equal(Object.prototype.hasOwnProperty.call(effectiveOptions, KEY), false);
  assert.deepEqual(configSchemaSelfCheck(RUN_TOOL_LOOP_OPTION_NAMES), []);
  assert.equal(configPathForOption(KEY), undefined, "叶子没了 ⇒ 不许还有嵌套家（指回一个不存在的家是空头承诺）");
});

test("R2 真 run：规位之外的 `run.stream` 仍能跑通（删叶子没把邻居一起带走）", async () => {
  const result = await runToolLoop(base({
    config: { run: { stream: true, runId: "a12-after-1250" } },
  }));
  assert.equal(result.finalText, "ok");
  assert.equal(result.termination.reason, "end_turn");
});

// ================================================================ N. 邻接与账目

test("N1 只点一站：本键的报错里不出现 `capabilities.` 那一站", async () => {
  const error = await rawError(base({ [KEY]: false }));
  assert.equal(error.message.includes("capabilities."), false);
});

test("N2 `store`（端口）没动；`persistence`（模式）叶子还在，与本键不再是「两个键」", () => {
  // A12 当年的断言是「同族不同物：两条规位路径不同，叶子都在」。issue #1250 删掉了本键的叶子
  // ⇒ 这里翻成反向钉：本键既不在白名单也不在 schema，而邻居 `persistence` 的叶子一个不许少。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("store"), true);
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("persistence"), false, "A13 之后它也退役了");
  assert.equal(configPathForOption(KEY), undefined);
  assert.equal(configPathForOption("persistence"), "run.persistence");
  assert.equal(CONFIG_NAMESPACE_SCHEMA.run.includes(KEY), false, "叶子已由 issue #1250 删除，不许回来");
  assert.equal(CONFIG_NAMESPACE_SCHEMA.run.includes("persistence"), true);
});
