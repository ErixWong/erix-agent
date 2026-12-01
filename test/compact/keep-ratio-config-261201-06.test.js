// issue 261201-06 判据 6/7：keepRatio 是宿主可调的合法旋钮，非法值启动即报错，且三个策略同公式。
//
// 判据 6：
//   · `keepRatio = 0.8` ⇒ 引擎透传到 compactOptions，策略层 `computeKeepWindow` 折完保留 `0.8B/r` 轮；
//   · `keepRatio = 0` / `1.5` / `"x"` ⇒ **抛 `KitError(invalid_keep_ratio)`**（三格各一，不夹紧、不回落默认）。
// 判据 7：机械策略（`fold-statistical`、`sliding-window`）与 `fold-llm` 在**同一组输入 + 同一 keepRatio**
//   下保留**相同轮数**（同一 `keepBudget = k × B` 公式，不许第二套口径）。
// 零真实 LLM。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "../helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { computeKeepWindow, selectFoldedRounds } from "../../src/compact/helpers.js";
import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";
// #1034：机械策略已从产品面退役，实现搬进测试夹具（不再是 src/ 的导出）

function makeProvider() {
  let n = 0;
  return {
    protocol: "fake",
    model: "fake-model",
    async chat() {
      n += 1;
      return {
        content: [{ type: "tool_use", id: `t-${n}`, name: "work", input: { path: "src/a.js" } }],
        stopReason: "tool_use",
        usage: { input_tokens: 100, output_tokens: 20 },
      };
    },
  };
}

async function captureCompactOptions(context) {
  /** @type {any[]} */
  const captured = [];
  const strategy = {
    shouldCompact() { return true; },
    async compact(messages, options) {
      captured.push(options);
      return { messages: [...messages], foldedRounds: 0, compacted: false, tokensBefore: 0, tokensAfter: 0 };
    },
  };
  await runDirect({
    provider: makeProvider(),
    executeTool: async ({ id }) => `out ${id} ${"z".repeat(600)}`,
    capabilities: { ports: { strategy } },
    config: { folding: { context: { budgetTokens: 50, ...context } } },
    maxRounds: 3,
    completion: false,
    wrapup: false,
    store: createMemoryTranscriptStore(),
    runId: `261201-06-kr-${process.pid}`,
  });
  return captured[0];
}

test("判据 6a：keepRatio=0.8 ⇒ 引擎透传到 compactOptions ⇒ computeKeepWindow 保留 0.8B/r 轮", async () => {
  const options = await captureCompactOptions({ keepRatio: 0.8 });
  assert.equal(options.keepRatio, 0.8, "宿主配的 keepRatio 必须原样透传到 compactOptions");
  // 20 轮 × 10k、B=200k、k=0.8 ⇒ keepBudget=160k ⇒ 保留 16 轮。
  const roundTokens = Array.from({ length: 20 }, () => 10_000);
  const win = computeKeepWindow({
    rounds: new Array(20).fill({}),
    budgetTokens: 200_000,
    keepRatio: options.keepRatio,
    roundTokens,
  });
  assert.equal(win.reason, "ratio");
  assert.equal(win.keepBudgetTokens, 0.8 * 200_000);
  assert.equal(win.keepCount, 16, "0.8×200k / 10k = 16 轮");
});

for (const [label, bad] of [["=0", 0], ["=1.5", 1.5], ['="x"', "x"]]) {
  test(`判据 6b/6c/6d：keepRatio ${label} ⇒ 抛 invalid_keep_ratio（不夹紧、不回落）`, async () => {
    await assert.rejects(
      () => captureCompactOptions({ keepRatio: bad }),
      (error) => {
        assert.equal(error.code, "invalid_keep_ratio", `必须是 invalid_keep_ratio，实为 ${error.code}`);
        assert.equal(error.retryable, false, "必须不可重试");
        return true;
      },
    );
  });
}

// ─── 判据 8（copilot 复审 #1042 阻断项）：**策略工厂入口**也必须拒非法 keepRatio ─────────
//
// 配置入口（assembly / 直接 runToolLoop）校验过 ≠ 策略工厂校验过：
// `createFoldLlmStrategy({ keepRatio: "0.5" })` 以前会静默回落默认值、`1.5` 会被接受。
// 唯一咽喉点在 `computeKeepWindow`，所以工厂路径也必须抛。
test("判据 8：策略工厂入口的非法 keepRatio 一律抛 invalid_keep_ratio（不回落、不夹紧）", async () => {
  const { createFoldLlmStrategy } = await import("../../src/compact/fold-llm.js");
  const messages = Array.from({ length: 6 }, (_, i) => ({
    role: "user",
    content: [{ type: "text", text: `r${i} ` + "x".repeat(30_000) }],
  }));
  for (const bad of ["0.5", 1.5, Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
    const strategy = createFoldLlmStrategy({ summarizer: async () => "摘要" });
    await assert.rejects(
      () => strategy.compact(messages, { budgetTokens: 100_000, keepRatio: bad }),
      (error) => {
        assert.equal(error?.code, "invalid_keep_ratio",
          `keepRatio=${JSON.stringify(bad)} 必须抛 invalid_keep_ratio（实测 ${error?.code}）`);
        return true;
      },
    );
  }
  // 合法值必须照常接受（不许因为加严而误杀）。预算压到 40k < 总量 ≈59k ⇒ 必须真折。
  const ok = createFoldLlmStrategy({ summarizer: async () => "摘要" });
  const result = await ok.compact(messages, { budgetTokens: 40_000, keepRatio: 0.5 });
  assert.ok(result.foldSummary, "合法 keepRatio 必须照常折叠");
});

// ─── 判据 9（copilot 复审 #1042 第二轮）：非法 keepRatio 在**每一条**入口都拦得住 ──────
//
// 上一版的校验只覆盖「走比例计算」那条路。两条旁路会绕过它：
//   · 没有有效 budgetTokens ⇒ `selectFoldedRounds` 走旧口径分支，根本不进 `computeKeepWindow`；
//   · 有预算但宿主显式给了正数 `keepRounds` ⇒ `computeKeepWindow` 在校验之前就 early-return。
// 谁给参数谁负责 ⇒ 这两条也必须抛。
test("判据 9：无预算旁路 / 显式 keepRounds 旁路，非法 keepRatio 一样要抛", async () => {
  const { selectFoldedRounds, computeKeepWindow } = await import("../../src/compact/helpers.js");
  const rounds = [{ messages: [{ role: "user", content: [{ type: "text", text: "a" }] }] }];
  const bad = ["0.5", 1.5, Number.NaN, 0, -1, Number.POSITIVE_INFINITY];

  for (const keepRatio of bad) {
    // 旁路 A：没有预算 ⇒ 旧口径分支
    assert.throws(
      () => selectFoldedRounds(rounds, undefined, 0, { keepRatio }),
      (error) => error?.code === "invalid_keep_ratio",
      `无预算旁路必须抛（keepRatio=${JSON.stringify(keepRatio)}）`,
    );
    // 旁路 B：有预算 + 显式 keepRounds ⇒ computeKeepWindow 的 explicit 早退
    assert.throws(
      () => computeKeepWindow({ rounds, budgetTokens: 100_000, keepRounds: 3, keepRatio, roundTokens: [10] }),
      (error) => error?.code === "invalid_keep_ratio",
      `显式 keepRounds 旁路必须抛（keepRatio=${JSON.stringify(keepRatio)}）`,
    );
    // 旁路 C：同上，但经由选择器
    assert.throws(
      () => selectFoldedRounds(rounds, 3, 0, { budgetTokens: 100_000, keepRatio }),
      (error) => error?.code === "invalid_keep_ratio",
      `选择器 + 显式 keepRounds 旁路必须抛（keepRatio=${JSON.stringify(keepRatio)}）`,
    );
  }

  // 未配置（undefined）不算非法：三条路径都必须照常工作
  assert.doesNotThrow(() => selectFoldedRounds(rounds, undefined, 0, {}));
  assert.doesNotThrow(() => selectFoldedRounds(rounds, 3, 0, { budgetTokens: 100_000 }));
  assert.doesNotThrow(() => computeKeepWindow({ rounds, budgetTokens: 100_000, keepRounds: 3, roundTokens: [10] }));
});
