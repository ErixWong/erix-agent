import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #1219 第 3 项：终局结果对象的**纯加法**两键 `extensionCount` / `maxExtensions`。
//
// 口径：reflection 生效 ⇒ 每个非抛错 `finish()` 路径（含 `max_rounds_cap`）都带这两个顶层数字键；
// reflection 未生效 ⇒ 没事实 ⇒ 两个键都**缺席**（不写 `false`/`null`）。宿主因此能在
// `termination.reason === "max_rounds_cap"` 上区分「扩轮额度用完」（`extensionCount >= maxExtensions`）
// 与「其他原因没扩轮」（judge 没判 extend / timeGuarded 等）。
//
// 形状沿用 `test/loop-intercept-count-cells.test.js` 的 `runNearLimitIntercept`：
// reflection 数据进 `config.run.reflection`，judge 评估器进 `capabilities.ports.judgeProvider`。

const toolResponse = (id, name, input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});

const judgeResponse = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  stopReason: "end_turn",
});

const EXTEND_DECISION = {
  done: false,
  confidence: 0.8,
  reason: "仍需验证",
  evidence: "验证尚未完成",
  direction: "on_track",
  directionReason: "",
  extend: true,
  extendReason: "当前上限不足",
  plan: "完成最后验证",
};

// judge 没判扩轮的决策：`done:false` 保证不提前收口，不带 `extend` 键 ⇒ 额度一次都不消耗。
const NO_EXTEND_DECISION = {
  done: false,
  confidence: 0.5,
  reason: "仍在推进",
  evidence: "工具仍在产出",
  direction: "on_track",
  directionReason: "",
};

// 关掉归一化：它与 intercept 共用 judge provider，会把 judge 次数搅浑（与既有拦截用例同一手法）。
function withNormalizationOff(run) {
  const previous = process.env.ERIX_WRAPUP_NORMALIZE;
  process.env.ERIX_WRAPUP_NORMALIZE = "";
  return run().finally(() => {
    if (previous === undefined) delete process.env.ERIX_WRAPUP_NORMALIZE;
    else process.env.ERIX_WRAPUP_NORMALIZE = previous;
  });
}

// 主 provider 给足多轮 `tool_use`：run 一定跑到轮数预算尾 ⇒ 终局必为 `max_rounds_cap`。
function toolOnlyProvider(rounds) {
  return createFakeProvider(
    Array.from({ length: rounds }, (_value, index) => toolResponse(`work-${String(index + 1)}`, "work", { step: index + 1 })),
  );
}

const runWork = (input) => runDirect({
  provider: toolOnlyProvider(12),
  initialUserMessage: "完成验证任务",
  executeTool: async () => "ok",
  ...input,
});

test("issue #1219：reflection 生效且扩轮额度用完 ⇒ 终局带 extensionCount === maxExtensions", async () => {
  await withNormalizationOff(async () => {
    const judge = createFakeProvider([{ ...judgeResponse(EXTEND_DECISION), times: 8 }]);
    const result = await runWork({
      maxRounds: 5,
      config: {
        run: {
          completion: false,
          reflection: {
            enabled: true,
            roundJudge: false,
            judgeIntervalRound: 3,
            extensionStep: 2,
            maxExtensions: 1,
            maxRoundsCap: 20,
          },
        },
      },
      capabilities: { ports: { judgeProvider: judge } },
    });
    assert.equal(result.termination.reason, "max_rounds_cap");
    assert.equal(result.rounds, 7, "预算从 5 扩到 7 ⇒ 额度真的被消耗过（新键不是巧合对值）");
    // 额度只有 1 次，judge 一直判 extend ⇒ 用完 ⇒ 宿主据此归因「额度用完」
    assert.equal(result.extensionCount, 1);
    assert.equal(result.maxExtensions, 1);
    assert.ok(result.extensionCount >= result.maxExtensions);
  });
});

test("issue #1219：reflection 生效但额度未用完（judge 不判 extend）⇒ extensionCount 0 / maxExtensions 5", async () => {
  await withNormalizationOff(async () => {
    const judge = createFakeProvider([{ ...judgeResponse(NO_EXTEND_DECISION), times: 8 }]);
    const result = await runWork({
      maxRounds: 5,
      config: {
        run: {
          completion: false,
          reflection: {
            enabled: true,
            roundJudge: false,
            judgeIntervalRound: 3,
            extensionStep: 2,
            maxExtensions: 5,
            maxRoundsCap: 20,
          },
        },
      },
      capabilities: { ports: { judgeProvider: judge } },
    });
    assert.equal(result.termination.reason, "max_rounds_cap");
    assert.equal(result.rounds, 5, "judge 没判 extend ⇒ 预算没动（与上面那格形成对照）");
    assert.equal(result.extensionCount, 0);
    assert.equal(result.maxExtensions, 5);
    assert.ok(result.extensionCount < result.maxExtensions, "额度没用完 ⇒ 归因必须是「非额度原因」");
  });
});

test("issue #1219：reflection 未生效 ⇒ 两个键都缺席（没事实就没键）", async () => {
  const result = await runWork({
    maxRounds: 2,
    config: { run: { completion: false } },
  });
  assert.equal(result.termination.reason, "max_rounds_cap");
  assert.equal("extensionCount" in result, false);
  assert.equal("maxExtensions" in result, false);
});
