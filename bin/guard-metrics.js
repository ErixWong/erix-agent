// issue #1338（验收第 3 条）：这一行渲染的是 `verification.metrics`，而那个对象的键集已与契约
// （`docs/host-consumer-contract.md` / `_cn.md` 的「`verification.metrics` 是闸门的计数器」一节 +
// `docs/host-upgrade-guide-0.45.0.md` / `_cn.md`）**逐字对齐**：
//   · `deliverables_checked` / `deliverables_failed` — 跨多次闸门过遍的判据评估计数，
//     **只在声明了 `deliverables` 时**由引擎写入（`src/loop/orchestrator.js#verificationMetrics`）；
//   · `deliverable_gap_rounds` — **只在真的补过一轮**时出现（`orchestrator.js` 的补齐轮那一段）。
// guard 时代的键（`verified` / `skipped` / `revised` / `unverified` / `guard_error` /
// `guard_extensions` / `deliverables_machine_only`）没有任何生产者，于是不再出现在渲染里：
// 渲染只走「实际存在的键」，绝不给缺席的键补一个 0（补 0 就是把死键请回来）。
const VERIFICATION_METRIC_KEYS = [
  "deliverables_checked",
  "deliverables_failed",
  "deliverable_gap_rounds",
];

export function formatGuardMetrics(verification) {
  // issue #1338：闸门不再挂在 guard 里 ⇒「根本没跑」的理由从 `no_final_guard` 改名为 `no_checks`
  // （没有声明任何判据）。两种写法都当「off」渲染：CLI 那一行对调用方的承诺逐字不变。
  if (!verification || verification.reason === "no_checks" || verification.reason === "no_final_guard") {
    return "guard=off";
  }

  const metrics = verification?.metrics ?? {};
  const keys = VERIFICATION_METRIC_KEYS.filter((key) => Number.isSafeInteger(metrics[key]));
  if (keys.length === 0) {
    // 没有判据计数可报（闸门没过遍，或调用方给的载荷里就没有计数器）⇒ 空集合，不补 0。
    return "guard={}";
  }
  return `guard={${keys.map((key) => `${key}:${metrics[key]}`).join(",")}}`;
}
