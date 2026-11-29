// 261128-21（#996 用户裁决）：宿主声明的 budgetTokens 大于模型窗口派生预算 ⇒ 启动期 invalid_budget。
//
// 裁决：谁给参数谁负责。引擎不替宿主擦屁股（不夹小），直接把失败传回宿主。
// 元数据不全 ⇒ 判不了 ⇒ 不校验（判不了就不拦），宿主给的数由上游 400 兜。
import test from "node:test";
import assert from "node:assert/strict";

import { KitError } from "../src/providers/errors.js";
import { runDirect, directError } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";

// —— 最小 provider：1 轮 end_turn，够 run 跑完 ——
const DONE_SCRIPT = [{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }];

// noop 策略：shouldCompact 记 budgetTokens 后返回 false（不折），让 run 正常结束。
function createRecordingStrategy() {
  const seen = { budgetTokens: null, called: false };
  return {
    name: "recording-noop-strategy",
    seen,
    async shouldCompact(_messages, budgetTokens) {
      seen.called = true;
      seen.budgetTokens = budgetTokens;
      return false;
    },
    async compact(messages) {
      return { messages, compacted: false, foldedRounds: 0 };
    },
  };
}

// 公共配置生成器
function makeOptions({ budgetTokens, contextWindowTokens, maxOutputTokens, strategy } = {}) {
  const folding = {};
  if (budgetTokens !== undefined) folding.budgetTokens = budgetTokens;
  const metadata = {};
  if (contextWindowTokens !== undefined) metadata.contextWindowTokens = contextWindowTokens;
  if (maxOutputTokens !== undefined) metadata.maxOutputTokens = maxOutputTokens;

  return {
    provider: createFakeProvider(DONE_SCRIPT),
    executeTool: async () => "done",
    config: {
      run: { maxRounds: 2, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "hi" },
      ...(Object.keys(metadata).length === 0
        ? {}
        : { metadata: { modelMetadata: metadata } }),
      ...(Object.keys(folding).length === 0
        ? {}
        : { folding: { context: folding } }),
    },
    ...(strategy
      ? { capabilities: { ports: { strategy } } }
      : {}),
    store: createMemoryTranscriptStore(),
    runId: "996-budget-window-validation",
  };
}

// ① 主判据：budgetTokens=524288 > windowBudget=233881 ⇒ invalid_budget，
//    错误文案里同时出现 524288 与 233881。
test("① 宿主声明 524288 > 窗口派生 233881 ⇒ 启动期 invalid_budget（两个数都在文案里）", async () => {
  const err = await directError(makeOptions({
    budgetTokens: 524288,
    contextWindowTokens: 262144,
    maxOutputTokens: 2048,
  }));
  assert.ok(err instanceof KitError, "应抛 KitError");
  assert.equal(err.code, "invalid_budget");
  // 两个数同时出现
  assert.match(err.message, /524288/, "文案包含宿主声明的 524288");
  assert.match(err.message, /233881/, "文案包含窗口派生的 233881");
});

// ② 边界：budgetTokens 恰好等于窗口派生 233881 ⇒ 不拒，run 正常跑完。
test("② budgetTokens === 窗口派生 233881 ⇒ 不拒，run 正常完成", async () => {
  const strategy = createRecordingStrategy();
  const result = await runDirect(makeOptions({
    budgetTokens: 233881,
    contextWindowTokens: 262144,
    maxOutputTokens: 2048,
    strategy,
  }));
  // run 跑完了（没有抛错）
  assert.ok(result, "run 返回结果");
});

// ③ 反向：budgetTokens=1200 < 窗口派生 ⇒ 不拒，且折叠策略拿到的 budgetTokens 仍是 1200。
test("③ budgetTokens=1200 < 窗口派生 ⇒ 不拒，策略收到逐字透传的 1200", async () => {
  const strategy = createRecordingStrategy();
  const result = await runDirect(makeOptions({
    budgetTokens: 1200,
    contextWindowTokens: 262144,
    maxOutputTokens: 2048,
    strategy,
  }));
  assert.ok(result, "run 返回结果");
  assert.ok(strategy.seen.called, "shouldCompact 被调过");
  assert.equal(strategy.seen.budgetTokens, 1200, "策略拿到的 budgetTokens 是宿主的 1200（未被引擎改过）");
});

// ④ 元数据不全：不给 contextWindowTokens/maxOutputTokens，只给 budgetTokens=99999999
//    ⇒ 不校验、不拒，run 跑完（判不了就不拦）。
test("④ 元数据不全（无窗口/输出预留）⇒ 不校验，budgetTokens=99999999 照跑", async () => {
  const strategy = createRecordingStrategy();
  const result = await runDirect(makeOptions({
    budgetTokens: 99999999,
    // 故意不给 contextWindowTokens 和 maxOutputTokens
    strategy,
  }));
  assert.ok(result, "run 正常跑完（判不了就不拦）");
});
