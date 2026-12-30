// @ts-check
//
// issue #1284（阶段 3-d）：**折叠替代物旧形状**在测试里的统一取数口。
//
// 为什么要它：轮记录那份 `foldedFacts` 自本单起**停写**，`load()` 上出现的是**读侧投影**——它只有
// 十二列能导出的那几格（`text`/`title`/`from`/`to`/`rounds`/`bytes`/`foldId`/`seq`），而
// `source`/`strategy`/`origin`/`increment`/`toolCalls`/`degradeReason`/`descriptionTruncated`
// 这些**不是列**的键不再落盘（设计稿 §2.4 与 §10 P6）。
// 于是测试分两类取数：
//   · 断言**引擎边界 / 宿主钩子的完整旧形状**（#566 增量、#897 title/description、#1167 拆轮 meta）
//     ⇒ 读 `onFoldSummary` 载荷，就是这里；载荷是 `buildFoldedFacts` 的原样产物 + `foldId`/`seq`/`round`。
//   · 断言**落盘面 / 读侧投影** ⇒ 读 `store.loadFolds()` 或 `store.load()` 上的投影。
//
// 载荷逐条 `structuredClone`：钩子给的是克隆件，但测试之间常共享 sink，留一份自己的副本最省事。

/**
 * @returns {{
 *   onFoldSummary: (payload: any) => void,
 *   payloads: any[],
 *   facts: () => any[],
 *   folds: () => Array<{ round: number|undefined, facts: any }>,
 * }}
 */
export function createFoldFactSink() {
  /** @type {any[]} */
  const payloads = [];
  return {
    payloads,
    onFoldSummary: (payload) => { payloads.push(structuredClone(payload)); },
    facts: () => payloads.map((payload) => payload),
    folds: () => payloads.map((payload) => ({ round: payload?.round, facts: payload })),
  };
}
