// @ts-check
// issue #1338（验收第 7 条）：`test/loop-guard-extend.test.js` 随 guard 一起被删，但它在 main 的
// `:309`（R4-6 聚合输出预算已撞线）与 `:382`（R4-6b 上下文预算已撞线）钉的是**预算拒绝**——
// 「已经撞线的预算不许被『再补一轮』撕掉」。那条预算闸在撤 guard 之后**照旧站在补齐轮里**
// （`src/loop/orchestrator.js#deliverableGapAfterStop` 里的 `guardExtensionBudgetAllows()`），
// 于是这两格成了零覆盖。本文件是它们的**不带 guard 的等价断言**：
//   ① 聚合输出预算已撞线 ⇒ 拒绝补齐轮（没有 gap 事件、没有 `deliverable_gap_rounds` 键、
//      没有多花一次 provider 请求），并带**单变量对照组**（同一套选项、只把工具输出换小 ⇒
//      桥放行）——没有对照组，「拒绝」这个归因不成立。
//   ② 上下文预算已撞线（最近一次真实 API 输入 token > `budgetTokens`）⇒ 同上，同样带对照组。
// 与旧用例的差别只有两处：判据从「guard 判 revise」换成「宿主声明的交付物判据没过」，
// 终局名从 `final_guard_unverified` 换成 `deliverables_unverified`（#1338 的改名）。
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";

const text = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });
const toolUse = (id, name, input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});

/** 扩轮参数显式给全：默认 step 会随 `maxRounds` 漂，显式给才让「放不放行」成为判据。 */
const REFLECTION = Object.freeze({
  enabled: true,
  roundJudge: false,
  extensionStep: 2,
  maxExtensions: 2,
  maxRoundsCap: 8,
});

/** 一条**永远没过**的判据：补齐轮的准入要的是「闸门跑过且真的有失败」这份机器证据。 */
const failingCheck = () => [{ name: "answer.txt", check: () => false }];

const gapEvents = (events) => events.filter((event) => (
  event.type === "final_guard_extend" && event.reason === "deliverables_failed"
));

/**
 * 一格预算类停机（`max_rounds_cap`）+ 判据没过；`budgetTokens` / `outputHygiene` / 工具输出大小
 * 由调用方给，`inputTokens` 打进每一发的 usage（②格用它把上下文预算顶过线）。
 */
async function runBudgetGateCell({
  label,
  toolOutput,
  budgetTokens,
  withStore,
  inputTokens,
}) {
  const dir = await makeTmp(`erix-gap-budget-${label}-`);
  try {
    const events = [];
    const usage = inputTokens === undefined
      ? {}
      : { usage: { input_tokens: inputTokens, output_tokens: 5 } };
    const provider = createFakeProvider([
      { ...toolUse("w1", "bigTool", {}), ...usage },
      { ...text("强制收尾"), ...usage },
      { times: 12, ...text("idle") },
    ]);
    const result = await runDirect({
      provider,
      initialUserMessage: "把答案写进 answer.txt",
      cwd: dir,
      maxRounds: 1,
      reflection: REFLECTION,
      ...(withStore === true
        ? { store: createMemoryTranscriptStore(), runId: `gap-budget-${label}` }
        : {}),
      ...(withStore === true ? { outputHygiene: { limit: 200_000 } } : {}),
      config: {
        run: { completion: false },
        folding: { context: { budgetTokens } },
      },
      executeTool: async () => toolOutput,
      capabilities: {
        checks: { deliverables: failingCheck() },
        hooks: { onEvent: (event) => events.push(event) },
      },
    });
    return { result, events, provider };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── ① 聚合输出预算已撞线 ⇒ 拒绝补齐轮 ──────────────────────────────────────────────────
test("#1338 预算闸①：聚合输出预算已撞线 ⇒ 补齐轮被拒，且没有多花一次 provider 请求", async () => {
  const BIG = "x".repeat(60_000); // ≈ 19.7k 估算 token > 聚合预算下限 16k（与旧用例同一把尺）
  const blocked = await runBudgetGateCell({
    label: "aggregate-hit",
    toolOutput: BIG,
    budgetTokens: 50_000,
    withStore: true,
  });
  // 前提：聚合层真的撞线（没有这条事件就测不到预算闸，这一格会退化成「别处顺手拦住」）。
  assert.ok(
    blocked.events.some((event) => event.type === "tool_output_aggregate"),
    "本格的前提是聚合层真的撞了预算（没有 tool_output_aggregate 事件就测不到预算闸）",
  );
  assert.deepEqual(gapEvents(blocked.events), [], "预算已撞线 ⇒ 不许发补齐轮事件");
  assert.equal("deliverable_gap_rounds" in blocked.result.verification.metrics, false,
    "被拒 ⇒ metrics 里不许出现 `deliverable_gap_rounds`（没补跑就不许多写这个键）");
  // 「预算承诺不被撕」的硬证据：只花了 2 发（第 1 轮 + 强制收尾），没有为补跑再买一发。
  assert.equal(blocked.provider.requests.length, 2,
    `补跑被拒时请求数应保持 2，实测 ${blocked.provider.requests.length}`);
  assert.equal(blocked.result.verification.status, "unverified");
  assert.equal(blocked.result.verification.reason, "deliverables_failed");
  assert.equal(blocked.result.termination.reason, "deliverables_unverified",
    "预算类停机 + 判据没过 ⇒ 停机名改写成 `deliverables_unverified`（#1338 的新名）");

  // 对照组（单变量）：同一套选项，只把工具输出换小 ⇒ 聚合层不撞线 ⇒ 补齐轮照常放行。
  const control = await runBudgetGateCell({
    label: "aggregate-control",
    toolOutput: "small",
    budgetTokens: 50_000,
    withStore: true,
  });
  assert.equal(control.events.filter((event) => event.type === "tool_output_aggregate").length, 0,
    "对照组的前提是聚合层没撞线");
  assert.equal(gapEvents(control.events).length, 1,
    "同一套选项、输出换小之后必须放行——否则上面那格的「预算闸」归因不成立");
  assert.equal(control.result.verification.metrics.deliverable_gap_rounds, 1);
  assert.ok(control.provider.requests.length > blocked.provider.requests.length,
    "放行那一格必须真的多花了请求（否则「被拒 ⇒ 不花钱」这条断言是空的）");
});

// ── ② 上下文预算已撞线 ⇒ 拒绝补齐轮 ────────────────────────────────────────────────────
test("#1338 预算闸②：最近一次真实 API 输入 token 已超 budgetTokens ⇒ 补齐轮被拒", async () => {
  const runCell = (inputTokens) => runBudgetGateCell({
    label: `context-${inputTokens}`,
    toolOutput: "ok",
    budgetTokens: 10_000,
    withStore: false,
    inputTokens,
  });

  const over = await runCell(50_000); // 50k > 10k ⇒ 上下文已经装不下
  assert.deepEqual(gapEvents(over.events), [], "上下文预算已撞线 ⇒ 不许补跑");
  assert.equal("deliverable_gap_rounds" in over.result.verification.metrics, false);
  assert.equal(over.provider.requests.length, 2,
    `拒绝补跑 ⇒ 没有多花一次请求（预算承诺不被撕）；实测 ${over.provider.requests.length}`);
  assert.equal(over.result.termination.reason, "deliverables_unverified");

  const under = await runCell(1_000); // 对照组：1k < 10k ⇒ 放行
  assert.equal(gapEvents(under.events).length, 1,
    "上下文预算没撞线时必须放行（否则上面那格的归因不成立）");
  assert.equal(under.result.verification.metrics.deliverable_gap_rounds, 1);
});
