// issue #1035 v3 切片 S2a 判据：保留窗口按比例算（computeKeepWindow）
//
// 七格判据 + 两个变异验证（变异用 /tmp 备份，见 git commit message）。
// 全部纯函数单元测试，零真实 LLM、不写盘。
import test from "node:test";
import assert from "node:assert/strict";

import * as helpers from "../../src/compact/helpers.js";
import { computeKeepWindow, selectFoldedRounds, DEFAULT_KEEP_RATIO } from "../../src/compact/helpers.js";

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
test("判据 7：20 轮×10k（200k），budgetTokens 从 900k→200k ⇒ keepCount 从全保留(20)变为 10", () => {
  const roundTokens = Array.from({ length: 20 }, () => 10_000);
  const rounds = roundTokens.map(() => ({}));

  // 900k 预算：keepBudget = 900_000 * 0.5 = 450_000; 20 轮 = 200k ≤ 450k ⇒ 全保留
  const big = computeKeepWindow({ rounds, budgetTokens: 900_000, roundTokens });
  assert.equal(big.keepCount, 20, "900k 预算下全部 20 轮装得下 keepBudget(450k)");
  assert.equal(big.reason, "ratio");

  // 200k 预算（判据 2，默认 keepRatio=0.5）：keepBudget = 200_000 * 0.5 = 100_000; 10 轮 = 100k ⇒ keepCount=10
  const small = computeKeepWindow({ rounds, budgetTokens: 200_000, roundTokens });
  assert.equal(small.keepCount, 10, "200k 预算下 keepBudget(100k)/每轮(10k)=10 轮（旧 0.35 口径为 7）");
  assert.equal(small.reason, "ratio");
});

// ── 额外验证：DEFAULT_KEEP_RATIO 导出正确 ──────────────────────────────────────────
test("DEFAULT_KEEP_RATIO = 0.5", () => {
  assert.equal(DEFAULT_KEEP_RATIO, 0.5);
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
  // keepRounds=0 不是正整数 ⇒ 走 ratio: keepBudget=0.5*100k=50k, 5 轮（旧 0.35 口径为 3）
  assert.equal(result.keepCount, 5);
  assert.equal(result.reason, "ratio");
});

// ─── 判据 10（copilot 复审 #1041 的阻断项）：**未配置**不等于「显式 6」 ────────────
//
// `fold-llm` / `sliding-window` 的 `normalizedKeepRounds` 原来把未配置归一成 **6**，
// 于是 `computeKeepWindow` 把它当 "explicit" ⇒ 比例化等于没生效（默认配置下窗口
// 不会随 1M→256k 缩小）。现在：未配置 ⇒ `undefined` ⇒ 走 ratio。
test("判据 10：策略层未配置 keepRounds ⇒ 走比例（不是被当成显式 6）", async () => {
  const rounds = Array.from({ length: 20 }, () => ({
    // 每轮 ≈10k tok（ASCII ≈4 字符/tok），与下面 roundTokens 用同一个量级（实测 13147）
    messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(40000) }] }],
  }));
  const roundTokens = rounds.map(() => 13_147);
  const budgetTokens = 200_000;   // 0.5 × 200k = 100k ÷ 13.1k ⇒ 7 轮

  // 未配置（undefined）⇒ 按比例 7 轮（旧 0.35 口径为 5）
  const viaRatio = computeKeepWindow({ rounds, budgetTokens, roundTokens });
  assert.equal(viaRatio.reason, "ratio", `未配置必须走 ratio，实测 ${viaRatio.reason}`);
  assert.equal(viaRatio.keepCount, 7, `0.5 × 200k / 13.1k ⇒ 7，实测 ${viaRatio.keepCount}`);

  // 显式 6 ⇒ explicit（两条路必须能区分开）
  const viaExplicit = computeKeepWindow({ rounds, budgetTokens, roundTokens, keepRounds: 6 });
  assert.equal(viaExplicit.reason, "explicit");
  assert.equal(viaExplicit.keepCount, 6);

  // 走一遍 selectFoldedRounds。比例模式停止线 = `k × B`，均匀轮次下折到保留轮原文 ≤ 100k ⇒ 保留 7
  // 决定（`keepFloor = len - effectiveKeep`），于是这一格量的是窗口本身，不是目标 token 曲线。
  const opts = { budgetTokens, targetTokens: 1, headMessages: [], summaryOverheadTokens: 0 };
  const unset = selectFoldedRounds(rounds, undefined, 0, opts);
  const explicit6 = selectFoldedRounds(rounds, 6, 0, opts);
  assert.equal(unset.retained.length, 7, `未配置 ⇒ 比例窗口 7 轮，实测保留 ${unset.retained.length} 轮（旧 0.35 口径为 5）`);
  assert.equal(explicit6.retained.length, 6, `显式 6 ⇒ 保留 6 轮，实测 ${explicit6.retained.length} 轮`);
  assert.notEqual(
    unset.retained.length,
    explicit6.retained.length,
    "「未配置」与「显式 6」必须真的分得开——这正是复审 #1041 的阻断项",
  );
});

// ─── 判据 11：**策略层的归一契约**——未配置 keepRounds 是 undefined，不是 6 ─────────────
//
// 复审 #1041 的阻断项在**策略层**的 `normalizedKeepRounds`（把未配置归一成 6）。这一格
// 只钉**归一契约本身**（函数输入输出），不钉策略调用链——端到端那条链由判据 12 的异质
// 夹具承担。变异：把 `normalizedKeepRounds` 改回「未配置 ⇒ 6」⇒ 本格必红。
test("判据 11：策略层的 keepRounds 归一——未配置是 undefined，不是 6", async () => {
  // 复审 #1041 的阻断项就在这里：`normalizedKeepRounds` 原来把未配置归一成 **6**，
  // 于是 `computeKeepWindow` 把它当 "explicit"，比例化在默认配置下等于没生效。
  //
  // 为什么不在策略输出上钉：`keepCount` 是**上界**，旧口径里目标线 0.65B
  // 比保留窗口 0.35B 大 ⇒ 轮长均匀时目标线总是先到，上界永远不咬（0.35B/r
  // 永远小于 0.65B/r）。所以「未配置 vs 显式 6」在均匀夹具上不可观测，只能钉归一契约本身。
  const { normalizedKeepRounds } = await import("../../src/compact/fold-llm.js");
  assert.equal(normalizedKeepRounds(undefined), undefined,
    "未配置必须原样传下去（undefined），否则会被当成 explicit");
  assert.equal(normalizedKeepRounds(6), 6, "宿主显式 6 必须保留");
  assert.equal(normalizedKeepRounds(0), 0, "0 是有效值（交给 computeKeepWindow 判为 ratio）");
  assert.equal(normalizedKeepRounds(Number.NaN), undefined, "NaN 不能变成 6");
  assert.equal(normalizedKeepRounds("6"), undefined, "非数字不能变成 6");
});

// ─── 判据 12（复审 #1041 给出的异质夹具）：上限真的会咬，且「未配置」与「显式 6」分得开 ──
//
// 均匀轮次时上界永远不咬（`0.35B/r < 0.65B/r`），但轮长不均匀时它会成为真正起作用的那条线。
// 夹具（copilot 复审 #1041 给出）：8 轮 [4,4,4,4,4,4,4,70]、B=100、目标 65、头部与摘要开销 0
//   · 实际估算 ≈ [6×7, 70]：折完可折轮次仍剩 70 > 目标 65 ⇒ **目标线永远到不了**，
//     所以这一格量的是保留上限本身（删掉目标停止条件它照样通过——复审 #1041 ② 核过）；
//   · 未配置 ⇒ 比例窗口 0.5×100 = 50 ⇒ 只保留 1 轮（末轮 70 单独就超 50）；
//   · 显式 6 ⇒ 保留 6 轮。
test("判据 12：轮长不均匀时保留上限会咬——未配置留 1 轮、显式 6 留 6 轮", () => {
  // 每轮一条消息；估算口径：空正文 ≈4 tok，200 个 ASCII ≈70 tok（与夹具数值对齐）
  const makeRound = (chars) => ({
    messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(chars) }] }],
  });
  const rounds = [4, 4, 4, 4, 4, 4, 4, 200].map(makeRound);
  const budgetTokens = 100;
  const targetTokens = 65;
  const opts = { budgetTokens, targetTokens, headMessages: [], summaryOverheadTokens: 0 };

  const unset = selectFoldedRounds(rounds, undefined, 0, opts);
  const explicit6 = selectFoldedRounds(rounds, 6, 0, opts);

  assert.equal(unset.retained.length, 1,
    `未配置 ⇒ 比例窗口 50 只装得下 1 轮（末轮 70 超 50），实测 ${unset.retained.length} 轮`);
  assert.equal(explicit6.retained.length, 6,
    `显式 6 ⇒ 保留 6 轮，实测 ${explicit6.retained.length} 轮`);
  assert.equal(unset.folded.length + unset.retained.length, 8, "轮不许丢");
});

// ─── 判据 2（261201-06）：均匀轮折完保留 = 0.5×B / 每轮 = 10 轮，不是旧口径的 13 ────────
// 变异自检：把 DEFAULT_KEEP_RATIO 改回 0.35 ⇒ 保留变 7（或旧目标线口径变 13），本格必红。
test("判据 2（261201-06）：均匀 20 轮×~10k、B=200k ⇒ 折完保留 10 轮（0.5B/r），非旧 13", () => {
  // 每轮 "x".repeat(30000) 经 estimateMessageTokens ≈ 9862（∈(9091,10000] ⇒ floor(100k/9862)=10）
  const mk = () => ({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(30000) }] }] });
  const rounds = Array.from({ length: 20 }, mk);
  const budgetTokens = 200_000;
  const opts = { budgetTokens, headMessages: [], summaryOverheadTokens: 0 };

  const { retained, folded } = selectFoldedRounds(rounds, undefined, 0, opts);
  assert.equal(retained.length, 10,
    `0.5 × 200k / ~10k ⇒ 保留 10 轮，实测 ${retained.length}（旧 0.65 目标线口径为 13）`);
  assert.equal(folded.length, 10, "折 10 轮");
  assert.equal(folded.length + retained.length, 20, "轮不许丢");
});

// ─── 判据 3（261201-06）：末轮单独超 0.5B ⇒ 保留 1、折 7，且折完不静默丢 ─────────────────
test("判据 3（261201-06）：[10k×7, 大轮]、B=200k ⇒ 保留 1（末轮单独超 0.5B）、折 7、轮不丢", () => {
  const mk = (chars) => ({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(chars) }] }] });
  const rounds = [...Array.from({ length: 7 }, () => mk(30_000)), mk(400_000)];
  const budgetTokens = 200_000;
  const opts = { budgetTokens, headMessages: [], summaryOverheadTokens: 0 };

  const { retained, folded } = selectFoldedRounds(rounds, undefined, 0, opts);
  assert.equal(retained.length, 1, `末轮单独就超 0.5B ⇒ 只保留 1 轮，实测 ${retained.length}`);
  assert.equal(folded.length, 7, "折前 7 轮");
  assert.equal(folded.length + retained.length, 8, "折完仍超预算时也不许静默丢（轮数守恒）");
  // 保留的必须是末轮（最旧 7 轮被折）——证明没把大轮丢掉。
  assert.equal(retained[0], rounds[7], "保留的必须是末轮（大轮）");
});
