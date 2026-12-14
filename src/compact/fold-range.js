// @ts-check
// issue #261215-04：两折轮次区间的并集合并（从 loop 主循环模块原样搬来，逻辑一字未改）。
// 纯函数，无依赖，也不反向依赖主循环模块。

/**
 * 缺陷 ③：把**策略那一折**与**预算兜底那一折**的轮次区间合并成一个。
 *
 * 区间形状是 `roundRangeForIndexes()` 的 `{from, to}`（与 `foldedRoundRange` / `buildFoldedFacts.roundRange`
 * 同一份形状，不是数组、也没有别的变体）；两边都可能缺 `from` / `to`（宿主策略可能只给一头）。
 * 语义与 `mergeFoldNavigationRecords` 一致：**并集**——`from` 取更小、`to` 取更大。
 *
 * 为什么不能「先来算谁的」：水位线（`runLoopState.foldedThrough`）只从这一个区间取，
 * 丢掉兜底那一折的 `to` 会让水位线**低估** ⇒ resume 后重放已折轮次。
 *
 * @param {{from?:number, to?:number}|undefined} first
 * @param {{from?:number, to?:number}|undefined} second
 * @returns {{from?:number, to?:number}|undefined}
 */
export function mergeFoldedRoundRanges(first, second) {
  if (first === undefined) return second;
  if (second === undefined) return first;
  const froms = [first?.from, second?.from].filter((value) => Number.isSafeInteger(value));
  const tos = [first?.to, second?.to].filter((value) => Number.isSafeInteger(value));
  if (froms.length === 0 && tos.length === 0) return first;
  return {
    ...(froms.length === 0 ? {} : { from: Math.min(...froms) }),
    ...(tos.length === 0 ? {} : { to: Math.max(...tos) }),
  };
}
