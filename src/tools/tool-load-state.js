// @ts-check
// issue #1091（M4）：**装载状态**的宿主侧夹具 + 重建器。
//
// 分工（这条线不能糊）：
//   · **事实来源**是轮记录上的逐轮增量 `record.toolSurface`（引擎在每轮声明集变化时写：`added` = 进入
//     本轮声明集的工具名，`removed` = 这轮不再声明的，轮号就是 `record.round`）。它跟着轮记录活着，
//     **折叠删的是正文与折叠通道里的行，不是轮记录上的这个键** ⇒ 压缩之后仍读得回来；
//   · `run-state` 里的 `deterministic.loadedTools` 是**快照**（直读用，可能被体积兜底裁到 64 项并记账），
//     不是事实来源；
//   · `deterministic.tools` 是**调用/失败计数表**且被裁到 16 项（`src/run-state.js:294`）——**不是**装载集，
//     拿它当装载集会静默丢名字，本模块因此完全不读它。
//
// 状态归宿主（工单 M3 的同一口径）：库不猜 catalog、不藏第二个状态面。这里给的是一个可直接持有的
// 小对象：`{ loaded, load, … }`——`loaded` 交给 `assembleToolSurface({ loaded })`，`load` 交给
// `createToolSearchTool({ load })`。重建走 `rebuildFromRecords(records)`（推荐，读事实来源）或
// `rebuildFromRunState(state)`（快照，快但可能被裁）。

/** 轮记录上那个键的名字（引擎与宿主共用一个常量，别在两处拼字符串）。 */
export const TOOL_SURFACE_RECORD_FIELD = "toolSurface";

/**
 * 从**轮记录**（`store.load()` 的返回、或它的任意数组形态）重建已装载集。
 *
 * 口径：把每一轮的 `toolSurface.added` 并起来。首轮不记账（那一批是场景自己声明的 direct 集，
 * 宿主每轮重新装配），所以这里读回来的是**装载来的那批**——正是装配 `loaded` 需要的那批。
 * 没有该键的记录（没装载过的 run、或旧版本落的账）直接跳过 ⇒ 空集，不是错误。
 *
 * @param {any[]} records
 * @returns {Set<string>}
 */
export function rebuildLoadedToolNames(records) {
  const loaded = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    const added = record?.[TOOL_SURFACE_RECORD_FIELD]?.added;
    if (!Array.isArray(added)) continue;
    for (const name of added) {
      if (typeof name === "string" && name.trim() !== "") loaded.add(name.trim());
    }
  }
  return loaded;
}

/**
 * 从 run-state 快照读已装载集（`deterministic.loadedTools.names`）。快照可能被裁，所以它是
 * 「快速直读」而不是事实来源；要准就用 `rebuildLoadedToolNames`。
 * @param {any} state
 * @returns {Set<string>}
 */
export function loadedToolNamesFromRunState(state) {
  const names = state?.deterministic?.loadedTools?.names;
  return new Set(Array.isArray(names)
    ? names.filter((name) => typeof name === "string" && name.trim() !== "").map((name) => name.trim())
    : []);
}

/**
 * 造一个宿主持有的装载状态。
 * @param {{ initial?: Iterable<string> }} [options]
 * @returns {{
 *   loaded: Set<string>,
 *   load: (names: Iterable<string>) => string[],
 *   isLoaded: (name: string) => boolean,
 *   names: () => string[],
 *   rebuildFromRecords: (records: any[]) => string[],
 *   rebuildFromRunState: (state: any) => { names: string[], incomplete: boolean, omitted: number },
 * }}
 */
export function createToolLoadState({ initial = [] } = {}) {
  /** @type {Set<string>} */
  const loaded = new Set(Array.from(initial ?? [], (name) => String(name)));

  /**
   * 标为已装载（幂等：`Set` 语义 ⇒ 同一个名字重复装载不重复计数）。
   * @param {Iterable<string>} names
   * @returns {string[]} 这次**真的新增**的名字
   */
  function load(names) {
    const fresh = [];
    for (const name of Array.from(names ?? [])) {
      if (typeof name !== "string" || name.trim() === "") continue;
      const trimmed = name.trim();
      if (!loaded.has(trimmed)) {
        loaded.add(trimmed);
        fresh.push(trimmed);
      }
    }
    return fresh;
  }

  /** 用轮记录增量重建（覆盖现有内容——重建的语义是「以事实来源为准」）。 */
  function rebuildFromRecords(records) {
    loaded.clear();
    for (const name of rebuildLoadedToolNames(records)) loaded.add(name);
    return names();
  }

  /**
   * 用 run-state 快照重建（快但可能被裁）。issue #1091（F4）：
   *   · **不清空** `loaded`——保留之前由 `rebuildFromRecords` 落进来的增量结果（不静默丢掉事实来源）；
   *     合并语义写死为「先 run-state、后 records」：records 是事实来源、会 clear 重算，故先 run-state
   *     后 records 的合并结果 = records 的完整集；
   *   · 快照被裁时（`omitted > 0`）返回**明确的不完整信号**（不抛、不静默接受）。
   * @param {any} state
   * @returns {{ names: string[], incomplete: boolean, omitted: number }}
   */
  function rebuildFromRunState(state) {
    for (const name of loadedToolNamesFromRunState(state)) loaded.add(name);
    const omitted = Number.isSafeInteger(state?.deterministic?.loadedTools?.omitted)
      ? /** @type {number} */ (state.deterministic.loadedTools.omitted)
      : 0;
    return { names: names(), incomplete: omitted > 0, omitted };
  }

  const names = () => [...loaded].sort();
  const isLoaded = (/** @type {string} */ name) => loaded.has(name);

  return { loaded, load, isLoaded, names, rebuildFromRecords, rebuildFromRunState };
}
