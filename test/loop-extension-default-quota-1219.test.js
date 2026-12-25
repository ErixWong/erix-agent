import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

// issue #1219 第 1 项：`maxExtensions` 的**缺省值**不再是固定 `2`，也不再夹“起始预算的 3 倍增量”，
// 而是 = `maxRoundsCap` 真能容纳的扩轮次数：
//
//   缺省 = maxRoundsCap > maxRounds ? max(1, ceil((maxRoundsCap - maxRounds) / extensionStep)) : 1
//
// 意图：**扩不扩由 judge 说了算**，次数闸不再是独立的成本闸，它只到 cap 为止；
// `maxRoundsCap` 是唯一的轮数硬顶。第 2 项（解耦）同时删掉了旧「`nearLimit` + 不能扩轮 ⇒
// 在 80% 处提前 `stop cap`」停点：不能扩轮时由轮循环跑满 `effectiveMaxRounds`，出圈后以
// `max_rounds_cap` 收口（旧推导“有效上限 4 倍 / 停点 3.2 倍”已作废）。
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

test("issue #1219：缺省额度 = maxRoundsCap 能容纳的扩轮次数（maxRounds 16 ⇒ 30，一次扩轮都没消耗）", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({ maxRounds: 16 });
    // step = max(8, floor(16*0.5)) = 8，cap 缺省 256 ⇒ ceil((256-16)/8) = 30。
    // 旧口径还会被 `ceil(3*16/8) = 6` 夹一道——那一夹已删（judge 说了算，次数闸只到 cap 为止）。
    assert.equal(result.maxExtensions, 30);
    assert.equal(result.extensionCount, 0);
    assert.equal(result.rounds, 1);
  });
});

test("issue #1219：缺省额度就是 maxRoundsCap 能容纳的次数（maxRounds 100 ⇒ 4）", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({ maxRounds: 100 });
    // step = max(8, 50) = 50，cap = 256 ⇒ ceil((256-100)/50) = 4（四步 100→150→200→250→256，
    // 最后一步被 cap 削成 +6）。旧口径的 min(ceil(300/50)=6, 4) 也是 4，这一格钉的是新公式本身。
    assert.equal(result.maxExtensions, 4);
    assert.equal(result.extensionCount, 0);
  });
});

// —— b. 显式值优先（含 0）——

test("issue #1219：显式 maxExtensions: 2 压过派生值（maxRounds 16 的派生值本会是 30）", async () => {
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
    // 没扩轮额度也**不再**在 `nearLimit = floor(5 × 0.8) = 4` 提前停（issue #1219 解耦）：
    // 由轮循环跑满天花板 5 轮，终局仍是 `max_rounds_cap`（forcedFinal）。预算一口没抬
    // ⇒ 派生值不得把显式 0 顶回 >=1。
    assert.equal(result.rounds, 5, "额度 0 ⇒ 天花板就是起始预算 5，跑满后以 max_rounds_cap 收口");
    assert.equal(result.termination.forcedFinal, true);
  });
});

// —— c. 派生跟着 extensionStep 走 ——

test("issue #1219：派生随 extensionStep 变化（maxRounds 16 + step 4 ⇒ 60）", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({ maxRounds: 16, reflection: { extensionStep: 4 } });
    // cap=256 容纳 ceil((256-16)/4) = 60；旧口径会被 ceil(3*16/4)=12 夹住 ⇒ 这一格就是那一夹的回归锁。
    assert.equal(result.maxExtensions, 60);
    assert.equal(result.extensionCount, 0);
  });
});

// —— d. maxRoundsCap 夹住派生值 ——

test("issue #1219：maxRoundsCap 只多 20 轮 ⇒ 派生为 1", async () => {
  await withNormalizationOff(async () => {
    const result = await runSingleEndTurn({
      maxRounds: 100,
      reflection: { maxRoundsCap: 120, extensionStep: 50 },
    });
    // cap 只多 20 轮 ⇒ ceil((120-100)/50) = 1（旧口径的 min(ceil(300/50)=6, 1) 也是 1）。
    assert.equal(result.maxExtensions, 1);
    assert.equal(result.extensionCount, 0);
  });
});

test("issue #1219：maxRoundsCap 等于或小于起始预算（归一后 cap === maxRounds）⇒ 派生为 1", async () => {
  await withNormalizationOff(async () => {
    // cap 归一：reflectionMaxRoundsCap = max(maxRounds, 显式 cap) ⇒ 两种情况都落到 cap === maxRounds。
    // 新公式的 cap > maxRounds 分支为假 ⇒ 直接取 1（且 governor 的 extensionAllowed 仍因
    // currentMax < cap 为假而一次也不扩；解耦后也不在 80% 提前停，跑满 16 轮）。
    const equalCap = await runSingleEndTurn({ maxRounds: 16, reflection: { maxRoundsCap: 16 } });
    assert.equal(equalCap.maxExtensions, 1);
    assert.equal(equalCap.extensionCount, 0);
    const lowerCap = await runSingleEndTurn({ maxRounds: 16, reflection: { maxRoundsCap: 10 } });
    assert.equal(lowerCap.maxExtensions, 1);
    assert.equal(lowerCap.extensionCount, 0);
  });
});

// —— e. 行为格：缺省额度真的允许超过 2 次扩轮 ——

test("issue #1219：不传 maxExtensions 时扩轮次数能越过旧的 2 次上限（maxRounds 5 ⇒ 8 次 / 跑满 20 轮）", async () => {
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
            maxRoundsCap: 20,
          },
        },
      },
      capabilities: { ports: { judgeProvider: judge } },
    });
    // 派生 = cap 可容纳的 ceil((20-5)/2) = 8；8 × 2 = 16 轮增量 ⇒ 天花板 21 → 被 cap 削成 20。
    // 解耦后**不在 80%（floor(20×0.8)=16）提前停**，judge 一直 extend:true ⇒ 跑满 20 轮。
    assert.equal(result.termination.reason, "max_rounds_cap");
    assert.equal(result.maxExtensions, 8, "缺省额度必须是 cap 可容纳的 8（旧缺省会报 2）");
    assert.equal(result.extensionCount, 8, "额度必须被用满，否则派生值没有落地");
    assert.ok(result.extensionCount >= result.maxExtensions);
    assert.equal(result.rounds, 20, "额度用完后不得在 80% 停，必须跑满到 cap=20");
    assert.ok(result.rounds > 9, `轮数必须越过旧默认 2 次的天花板 9，实跑 ${String(result.rounds)}`);
  });
});

test("issue #1219 对照：同一格显式钉旧默认 2 ⇒ 只到天花板 9 轮（证明上面那格的 20 轮来自派生额度）", async () => {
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
    assert.equal(result.rounds, 9, "额度 2 的天花板是 5 + 2×2 = 9；解耦后不在 nearLimit = floor(9×0.8) = 7 提前停，跑满到 9");
    assert.equal(result.termination.reason, "max_rounds_cap", "跑满预算后仍以 max_rounds_cap 收口");
  });
});
