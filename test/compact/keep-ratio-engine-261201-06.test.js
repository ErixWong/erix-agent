// issue 261201-06 判据 4/5：引擎传参必须真的让比例生效。
//
// 旧 bug（第三层）：orchestrator 写死 `keepRounds = compactionContext.keepRounds ?? 6`，
// 于是策略永远看到 `"explicit"`、`computeKeepWindow` 的比例路径从引擎入口走不到。
//
// 本文件用**注入的假策略**捕获引擎真正递给 `strategy.compact(messages, options)` 的 options：
//   判据 4：宿主**没配** `folding.context.keepRounds` ⇒ options 里**没有** `keepRounds` 键
//           （`undefined`，不是 6）⇒ 用它调 `computeKeepWindow` 得到 `reason === "ratio"`；
//   判据 5：宿主显式 `keepRounds: 3` ⇒ options.keepRounds === 3 ⇒ `reason === "explicit"`。
// 零真实 LLM：provider 只回 tool_use，executeTool 回一大坨把历史撑过预算。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "../helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { computeKeepWindow } from "../../src/compact/helpers.js";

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

/** 跑一轮 run，用注入策略捕获它收到的 compactOptions（只跑够触发一次折叠就够）。 */
async function captureCompactOptions(context) {
  /** @type {any[]} */
  const captured = [];
  const strategy = {
    shouldCompact() {
      return true; // 每轮都要求折，保证 compact 一定被调到
    },
    async compact(messages, options) {
      captured.push(options);
      return {
        messages: [...messages],
        foldedRounds: 0,
        compacted: false,
        tokensBefore: 0,
        tokensAfter: 0,
      };
    },
  };
  await runDirect({
    provider: makeProvider(),
    executeTool: async ({ id }) => `out ${id} ${"z".repeat(600)}`,
    capabilities: { ports: { strategy } },
    config: {
      folding: { context: { budgetTokens: 50, ...context } },
    },
    maxRounds: 4,
    completion: false,
    wrapup: false,
    store: createMemoryTranscriptStore(),
    runId: `261201-06-engine-${process.pid}-${captured.length}`,
  });
  assert.ok(captured.length >= 1, "策略的 compact 必须被调到（否则判据没测到引擎传参）");
  return captured[0];
}

test("判据 4：宿主没配 keepRounds ⇒ 引擎不注入该键（undefined 而非 6）⇒ computeKeepWindow reason=ratio", async () => {
  const options = await captureCompactOptions({});
  assert.equal(options.keepRounds, undefined, "未配置时不得注入 keepRounds（旧 bug 会注入 6）");
  assert.ok(!("keepRounds" in options), "compactOptions 里必须真的没有 keepRounds 键");
  assert.ok(Number.isFinite(options.budgetTokens), "budgetTokens 必须照常透传");
  const win = computeKeepWindow({
    rounds: [{}, {}, {}],
    budgetTokens: options.budgetTokens,
    keepRounds: options.keepRounds,
    roundTokens: [1000, 1000, 1000],
  });
  assert.equal(win.reason, "ratio", "缺 keepRounds ⇒ 策略层必须走比例");
});

test("判据 5：宿主显式 keepRounds: 3 ⇒ 引擎原样传 3 ⇒ computeKeepWindow reason=explicit", async () => {
  const options = await captureCompactOptions({ keepRounds: 3 });
  assert.equal(options.keepRounds, 3, "宿主配的 keepRounds 必须原样透传");
  const win = computeKeepWindow({
    rounds: [{}, {}, {}, {}, {}, {}],
    budgetTokens: options.budgetTokens,
    keepRounds: options.keepRounds,
    roundTokens: [1000, 1000, 1000, 1000, 1000, 1000],
  });
  assert.equal(win.reason, "explicit", "宿主点轮数 ⇒ reason 必须是 explicit");
  assert.equal(win.keepCount, 3);
});
