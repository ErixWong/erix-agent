// issue #1035 v3 切片 S2a 判据：保留窗口按比例算（computeKeepWindow）
//
// 七格判据 + 两个变异验证（变异用 /tmp 备份，见 git commit message）。
// 全部纯函数单元测试，零真实 LLM、不写盘。
import test from "node:test";
import assert from "node:assert/strict";

import * as helpers from "../../src/compact/helpers.js";
import { computeKeepWindow, DEFAULT_KEEP_RATIO } from "../../src/compact/helpers.js";

// ── 判据 1：比例算出轮数 ──────────────────────────────────────────────────────────────
test("判据 1：预算 100k、keepRatio=0.35（=35k）、每轮 10k ⇒ keepCount=3, reason=ratio", () => {
  const roundTokens = Array.from({ length: 10 }, () => 10_000);
  const result = computeKeepWindow({
    rounds: roundTokens.map(() => ({})),
    budgetTokens: 100_000,
    keepRatio: 0.35,
    roundTokens,
  });
  // keepBudget = 100_000 * 0.35 = 35_000; 3 轮 = 30k ≤ 35k, 4 轮 = 40k > 35k ⇒ keepCount=3
  assert.equal(result.keepCount, 3);
  assert.equal(result.reason, "ratio");
});

// ── 判据 2：至少 1 轮 ──────────────────────────────────────────────────────────────
test("判据 2：预算 1k、每轮 10k ⇒ keepCount=1（至少保留 1 轮）", () => {
  const roundTokens = Array.from({ length: 10 }, () => 10_000);
  const result = computeKeepWindow({
    rounds: roundTokens.map(() => ({})),
    budgetTokens: 1_000,
    keepRatio: 0.35,
    roundTokens,
  });
  // keepBudget = 1_000 * 0.35 = 350; 1 轮 = 10k > 350 ⇒ 至少保留 1 轮
  assert.equal(result.keepCount, 1);
});

// ── 判据 3：最新一轮单独超 keepBudget ⇒ keepCount=1（不是 0）──────────────────────
test("判据 3：最新一轮单独超 keepBudget ⇒ keepCount=1（不是 0）", () => {
  const roundTokens = Array.from({ length: 5 }, () => 100_000);
  const result = computeKeepWindow({
    rounds: roundTokens.map(() => ({})),
    budgetTokens: 200_000,
    keepRatio: 0.35, // keepBudget = 70_000; 每轮 100_000 > 70_000
    roundTokens,
  });
  assert.equal(result.keepCount, 1);
  assert.notEqual(result.keepCount, 0);
});

// ── 判据 4：显式 keepRounds 赢 ────────────────────────────────────────────────────
test("判据 4：传 keepRounds=2 ⇒ keepCount=2, reason=explicit", () => {
  const roundTokens = Array.from({ length: 10 }, () => 10_000);
  const result = computeKeepWindow({
    rounds: roundTokens.map(() => ({})),
    budgetTokens: 100_000,
    keepRounds: 2,
    roundTokens,
  });
  assert.equal(result.keepCount, 2);
  assert.equal(result.reason, "explicit");
});

// ── 判据 5：无预算 ⇒ keepCount=1, reason=no-budget ────────────────────────────────
test("判据 5：无预算 ⇒ keepCount=1, reason=no-budget", () => {
  const roundTokens = Array.from({ length: 10 }, () => 10_000);
  const result = computeKeepWindow({
    rounds: roundTokens.map(() => ({})),
    budgetTokens: undefined,
    roundTokens,
  });
  assert.equal(result.keepCount, 1);
  assert.equal(result.reason, "no-budget");
});

// ── 判据 6：MIN_KEEP_ROUNDS 真的没了 ───────────────────────────────────────────────
test("判据 6：MIN_KEEP_ROUNDS 不再存在于 helpers 模块导出中", () => {
  assert.ok(
    !("MIN_KEEP_ROUNDS" in helpers),
    "MIN_KEEP_ROUNDS 应当已从 helpers.js 删除",
  );
});

// ── 判据 7：换模型场景 ────────────────────────────────────────────────────────────
test("判据 7：20 轮×10k（200k），budgetTokens 从 900k→200k ⇒ keepCount 从全保留(20)变为 7", () => {
  const roundTokens = Array.from({ length: 20 }, () => 10_000);
  const rounds = roundTokens.map(() => ({}));

  // 900k 预算：keepBudget = 900_000 * 0.35 = 315_000; 20 轮 = 200k ≤ 315k ⇒ 全保留
  const big = computeKeepWindow({ rounds, budgetTokens: 900_000, roundTokens });
  assert.equal(big.keepCount, 20, "900k 预算下全部 20 轮装得下 keepBudget(315k)");
  assert.equal(big.reason, "ratio");

  // 200k 预算：keepBudget = 200_000 * 0.35 = 70_000; 7 轮 = 70k ≤ 70k ⇒ keepCount=7
  const small = computeKeepWindow({ rounds, budgetTokens: 200_000, roundTokens });
  assert.equal(small.keepCount, 7, "200k 预算下 keepBudget(70k)/每轮(10k)=7 轮");
  assert.equal(small.reason, "ratio");
});

// ── 额外验证：DEFAULT_KEEP_RATIO 导出正确 ──────────────────────────────────────────
test("DEFAULT_KEEP_RATIO = 0.35", () => {
  assert.equal(DEFAULT_KEEP_RATIO, 0.35);
});

// ── 额外验证：keepRounds=0 不算 explicit（走 ratio）────────────────────────────────
test("keepRounds=0 ⇒ 不算 explicit，走 ratio 路径", () => {
  const roundTokens = Array.from({ length: 10 }, () => 10_000);
  const result = computeKeepWindow({
    rounds: roundTokens.map(() => ({})),
    budgetTokens: 100_000,
    keepRounds: 0,
    roundTokens,
  });
  // keepRounds=0 不是正整数 ⇒ 走 ratio: keepBudget=35k, 3 轮
  assert.equal(result.keepCount, 3);
  assert.equal(result.reason, "ratio");
});
