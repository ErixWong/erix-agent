import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #1219 第 1 项：`maxExtensions` 的**缺省值**不再是固定 `2`，而是按起始预算派生：
//
//   缺省 = min( max(1, ceil(3 × maxRounds / extensionStep)),
//               maxRoundsCap > maxRounds ? max(1, ceil((maxRoundsCap - maxRounds) / extensionStep)) : 1 )
//
// 意图：让**有效上限**（`effectiveMaxRounds`）约达起始预算的 4 倍（仍受 `maxRoundsCap` 约束），
// 于是 governor 的 `nearLimit = floor(effectiveMaxRounds × 0.8)` 停点 ≈ 3.2 倍起始预算——
// 旧缺省 2 次时 `maxRounds=16` 只能停在 ~25 轮，覆盖不了近 14 天单跑中位数 35。
// 显式传入（含 `0`）优先，行为不变。
//
// 终局数字读的是 issue #1220 加的纯加法两键 `result.maxExtensions` / `result.extensionCount`
// （形状与 `test/loop-extension-terminal-fields-1219.test.js` 一致：reflection 生效 ⇒ 键在场）。

const toolResponse = (id, name, input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});

const judgeResponse = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  stopReason: "end_turn",
});

const END = { content: [{ type: "text", text: "最终结论" }], stopReason: "end_turn" };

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

// 关掉归一化：它与扩轮决策共用 judge provider（与既有拦截/终局字段用例同一手法）。
function withNormalizationOff(run) {
  const previous = process.env.ERIX_WRAPUP_NORMALIZE;
  process.env.ERIX_WRAPUP_NORMALIZE = "";
  return run().finally(() => {
    if (previous === undefined) delete process.env.ERIX_WRAPUP_NORMALIZE;
    else process.env.ERIX_WRAPUP_NORMALIZE = previous;
  });
}

/**
 * 缺省额度派生值的读数格：主 provider 首轮就 `end_turn` ⇒ 一轮收口、一次都不扩轮，
 * 但终局对象仍带 `maxExtensions`（额度是**配置事实**，与是否消耗无关），于是能直接读出派生值。
 */
async function runSingleEndTurn({ maxRounds, reflection = {} }) {
  const provider = createFakeProvider([END]);
  const judge = createFakeProvider([{ ...judgeResponse(EXTEND_DECISION), times: 8 }]);
  return runDirect({
    provider,
    initialUserMessage: "任务",
    executeTool: async () => "ok",
    maxRounds,
    config: {
      run: {
        completion: false,
        reflection: { enabled: true, roundJudge: false, judgeIntercept: false, ...reflection },
      },
    },
    capabilities: { ports: { judgeProvider: judge } },
  });
}

// —— a. 缺省额度派生值 ——

test("issue #1219：缺省额度按起始预算派生（maxRounds 16 ⇒ 6，一次扩轮都没消耗）", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({ maxRounds: 16 });
    // step = max(8, floor(16*0.5)) = 8 ⇒ ceil(3*16/8) = 6；cap=256 能容纳 ceil(240/8)=30 ⇒ min = 6
    assert.equal(result.maxExtensions, 6);
    assert.equal(result.extensionCount, 0);
    assert.equal(result.rounds, 1);
  });
});

test("issue #1219：缺省额度被 maxRoundsCap 夹住（maxRounds 100 ⇒ 4，不是 ceil(300/50)=6）", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({ maxRounds: 100 });
    // step = max(8, 50) = 50 ⇒ ceil(300/50) = 6，但 cap=256 只容纳 ceil(156/50) = 4 ⇒ min = 4
    assert.equal(result.maxExtensions, 4);
    assert.equal(result.extensionCount, 0);
  });
});

// —— b. 显式值优先（含 0）——

test("issue #1219：显式 maxExtensions: 2 压过派生值（maxRounds 16 派生本会是 6）", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({ maxRounds: 16, reflection: { maxExtensions: 2 } });
    assert.equal(result.maxExtensions, 2);
    assert.equal(result.extensionCount, 0);
  });
});

test("issue #1219：显式 maxExtensions: 0 仍关扩轮（派生值不把它顶回 >=1）", async () => {
  await withNormalizationOff(async () => {
    const judge = createFakeProvider([{ ...judgeResponse(EXTEND_DECISION), times: 8 }]);
    const provider = createFakeProvider([
      ...Array.from({ length: 6 }, (_value, index) => toolResponse(`work-${String(index + 1)}`, "work", { step: index + 1 })),
      END,
      END,
    ]);
    const result = await runDirect({
      provider,
      initialUserMessage: "完成验证任务",
      executeTool: async () => "ok",
      maxRounds: 5,
      config: {
        run: {
          completion: false,
          reflection: {
            enabled: true,
            roundJudge: false,
            judgeIntervalRound: 3,
            extensionStep: 2,
            maxExtensions: 0,
            maxRoundsCap: 100,
          },
        },
      },
      capabilities: { ports: { judgeProvider: judge } },
    });
    assert.equal(result.maxExtensions, 0);
    assert.equal(result.extensionCount, 0, "额度 0 ⇒ 一次都不扩轮");
    assert.equal(result.termination.reason, "max_rounds_cap");
    // 没扩轮额度 ⇒ 治理层在 `nearLimit = floor(5 × 0.8) = 4` 就停（实跑 4 轮）：
    // 预算一口没抬，派生值不得把显式 0 顶回 >=1。
    assert.equal(result.rounds, 4);
  });
});

// —— c. 派生跟着 extensionStep 走 ——

test("issue #1219：派生随 extensionStep 变化（maxRounds 16 + step 4 ⇒ 12）", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({ maxRounds: 16, reflection: { extensionStep: 4 } });
    // ceil(3*16/4) = 12；cap=256 容纳 ceil(240/4)=60 ⇒ min = 12
    assert.equal(result.maxExtensions, 12);
    assert.equal(result.extensionCount, 0);
  });
});

// —— d. maxRoundsCap 夹住派生值 ——

test("issue #1219：maxRoundsCap 只多 20 轮 ⇒ 派生被夹到 1", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({
      maxRounds: 100,
      reflection: { maxRoundsCap: 120, extensionStep: 50 },
    });
    // ceil(300/50)=6，但 cap 只多 20 轮 ⇒ ceil(20/50) = 1 ⇒ min = 1
    assert.equal(result.maxExtensions, 1);
    assert.equal(result.extensionCount, 0);
  });
});

test("issue #1219：maxRoundsCap 等于或小于起始预算（归一后 cap === maxRounds）⇒ 派生为 1", async () => {
  await withNormalizationOff(async () => {
    // cap 归一：reflectionMaxRoundsCap = max(maxRounds, 显式 cap) ⇒ 两种情况都落到 cap === maxRounds。
    // 公式的 cap > maxRounds 分支为假 ⇒ 第二项取 1 ⇒ 派生 = 1（且 governor 的 extensionAllowed 仍因
    // currentMax < cap 为假而一次也不扩）。
    const equalCap = await runSingleEndTurn({ maxRounds: 16, reflection: { maxRoundsCap: 16 } });
    assert.equal(equalCap.maxExtensions, 1);
    assert.equal(equalCap.extensionCount, 0);
    const lowerCap = await runSingleEndTurn({ maxRounds: 16, reflection: { maxRoundsCap: 10 } });
    assert.equal(lowerCap.maxExtensions, 1);
    assert.equal(lowerCap.extensionCount, 0);
  });
});

// —— e. 行为格：缺省额度真的允许超过 2 次扩轮 ——

test("issue #1219：不传 maxExtensions 时扩轮次数能越过旧的 2 次上限（maxRounds 5 ⇒ 8 次 / 20 轮）", async () => {
  await withNormalizationOff(async () => {
    // 每次审计之间**必须**留够多轮 `tool_use`，所以主 provider 给足多轮且**每轮输入互不相同**
    // （同输入重复会先撞 stall 判停，量不到额度天花板）。
    // `judgeIntervalRound: 1`：审计必须密于预算增量——实跑 `judgeIntervalRound: 3` 时全 run 只审计
    // 一次（预算每扩一次就涨 2 轮，3 个工具的审计节奏追不上）⇒ 额度用不完，测不到派生值的落地。
    const provider = createFakeProvider([
      ...Array.from({ length: 40 }, (_value, index) => toolResponse(`work-${String(index + 1)}`, "work", { step: index + 1 })),
      END,
      END,
    ]);
    const judge = createFakeProvider([{ ...judgeResponse(EXTEND_DECISION), times: 500 }]);
    const result = await runDirect({
      provider,
      initialUserMessage: "完成验证任务",
      executeTool: async () => "ok",
      maxRounds: 5,
      config: {
        run: {
          completion: false,
          reflection: {
            enabled: true,
            roundJudge: false,
            judgeIntervalRound: 1,
            extensionStep: 2,
            maxRoundsCap: 100,
          },
        },
      },
      capabilities: { ports: { judgeProvider: judge } },
    });
    // 派生 = min(ceil(15/2)=8, ceil((100-5)/2)=48) = 8；8 × 2 = 16 轮增量 ⇒ 天花板 21，
    // 额度用完后治理层在 nearLimit = floor(21 × 0.8) = 16 停 `cap` ⇒ 实跑 20 轮。
    assert.equal(result.termination.reason, "max_rounds_cap");
    assert.equal(result.maxExtensions, 8, "缺省额度必须是派生的 8（旧缺省会报 2）");
    assert.equal(result.extensionCount, 8, "额度必须被用满，否则派生值没有落地");
    assert.ok(result.extensionCount >= result.maxExtensions);
    assert.equal(result.rounds, 20);
    assert.ok(result.rounds > 9, `轮数必须越过旧默认 2 次的天花板 9，实跑 ${String(result.rounds)}`);
  });
});

test("issue #1219 对照：同一格显式钉旧默认 2 ⇒ 只到 8 轮（证明上面那格的 20 轮来自派生额度）", async () => {
  await withNormalizationOff(async () => {
    const provider = createFakeProvider([
      ...Array.from({ length: 40 }, (_value, index) => toolResponse(`work-${String(index + 1)}`, "work", { step: index + 1 })),
      END,
      END,
    ]);
    const judge = createFakeProvider([{ ...judgeResponse(EXTEND_DECISION), times: 500 }]);
    const result = await runDirect({
      provider,
      initialUserMessage: "完成验证任务",
      executeTool: async () => "ok",
      maxRounds: 5,
      config: {
        run: {
          completion: false,
          reflection: {
            enabled: true,
            roundJudge: false,
            judgeIntervalRound: 1,
            extensionStep: 2,
            maxExtensions: 2,
            maxRoundsCap: 100,
          },
        },
      },
      capabilities: { ports: { judgeProvider: judge } },
    });
    assert.equal(result.maxExtensions, 2);
    assert.equal(result.extensionCount, 2);
    assert.equal(result.rounds, 8, "额度 2 的天花板是 5 + 2×2 = 9，nearLimit = floor(9×0.8) = 7 ⇒ 实跑 8");
  });
});
