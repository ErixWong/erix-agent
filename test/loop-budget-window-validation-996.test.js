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

// 记录型策略：`shouldCompact` 记下 budgetTokens 后返回 **true**（让引擎真的调 `compact`，
// 这样「宿主的预算一路透传到折叠那一发」才有证据）；`compact` 原样返回（不折）。
function createRecordingStrategy() {
  const seen = { budgetTokens: null, called: false, compactBudgetTokens: null, compacted: false };
  return {
    name: "recording-noop-strategy",
    seen,
    // 返回 true ⇒ 引擎真的调 `compact`，这样「宿主的 1200 一路透传到折叠那一发」才有证据；
    // 只断 `shouldCompact` 的话证明不了透传（copilot 复审 #1002）。
    async shouldCompact(_messages, budgetTokens) {
      seen.called = true;
      seen.budgetTokens = budgetTokens;
      return true;
    },
    async compact(messages, options) {
      seen.compacted = true;
      seen.compactBudgetTokens = options?.budgetTokens ?? null;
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

// ① 主判据：budgetTokens=524288 > 硬上限 260096（= 262144 − 2048 − 0）⇒ invalid_budget，
//    错误文案里同时出现 524288 与 260096；且**一次 provider 请求都没发**（拒绝发生在花 token 之前）。
test("① 宿主声明 524288 > 窗口硬上限 260096 ⇒ 启动期 invalid_budget（两个数都在文案里、零请求）", async () => {
  const options = makeOptions({
    budgetTokens: 524288,
    contextWindowTokens: 262144,
    maxOutputTokens: 2048,
  });
  const err = await directError(options);
  assert.equal(options.provider.calls.length, 0, "拒绝发生在花 token 之前（零请求）");
  assert.ok(err instanceof KitError, "应抛 KitError");
  assert.equal(err.code, "invalid_budget");
  // 两个数同时出现
  assert.match(err.message, /524288/, "文案包含宿主声明的 524288");
  assert.match(err.message, /260096/, "文案包含窗口硬上限的 260096");
});

// ② 边界：budgetTokens 恰好等于硬上限 260096 ⇒ 不拒，run 正常跑完。
test("② budgetTokens === 窗口硬上限 260096 ⇒ 不拒，run 正常完成", async () => {
  const strategy = createRecordingStrategy();
  const result = await runDirect(makeOptions({
    budgetTokens: 260096,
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
  assert.ok(strategy.seen.compacted, "compact 被调过（这一格要证明的是**透传**，不是只被问一句）");
  assert.equal(strategy.seen.compactBudgetTokens, 1200, "折叠那一发拿到的也是宿主的 1200");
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

// ⑤ copilot 复审 #1002 拦下的那类**合法**配置：预算高于 `computeBudget` 的派生值（233881），
//    但物理上装得下（250000 + 2048 < 262144）⇒ 必须**不拒**。这一格钉住「判据是硬上限，
//    不是派生值」——退回 `computeBudget` 口径时它会红。
test("⑤ budgetTokens=250000（> 派生 233881 但 + 输出预留仍装得下）⇒ 不拒", async () => {
  const strategy = createRecordingStrategy();
  const result = await runDirect(makeOptions({
    budgetTokens: 250000,
    contextWindowTokens: 262144,
    maxOutputTokens: 2048,
    strategy,
  }));
  assert.ok(result, "run 正常跑完（物理装得下 ⇒ 不许拒）");
  assert.equal(strategy.seen.budgetTokens, 250000, "宿主的值逐字透传");
});

// ⑥ 上限本身 ≤ 0（窗口连输出预留都装不下）⇒ 任何正预算都装不下，必须拒。
//    只判 `budgetTokens > 上限` 会漏掉这一格（copilot 复审 #1002）：上限 0、宿主声明 1 ⇒ 放过。
test("⑥ 窗口 2048 / 输出预留 2048 ⇒ 上限 0，宿主声明 1 也必须拒", async () => {
  const err = await directError(makeOptions({
    budgetTokens: 1,
    contextWindowTokens: 2048,
    maxOutputTokens: 2048,
  }));
  assert.ok(err instanceof KitError, "应抛 KitError");
  assert.equal(err.code, "invalid_budget");
});
