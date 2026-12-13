// @ts-check
// issue #1095（M1）：**场景分配层 `createSceneStore`**。它只管「哪些场景存在、按 id 取回/解析」——
// 把「哪些场景给这个 agent」从调用方硬编码挪到一个可注册的集合里。
//
// 三条边界（对应工单硬边界，写进实现而不是只写文档）：
//   1. `register` 同 id 两次 ⇒ **`TypeError`**（不静默覆盖：覆盖会让「谁最后注册谁赢」变成隐式优先级，
//      而分配层不该有这种没人看见的决胜规则）；
//   2. `resolve` 缺 id ⇒ 进 `missing`、**不抛**（报出来交给上层决定；「要抛」发生在 createSceneSurface，
//      那里装配前就知道清单不合法）；
//   3. 本层**只管分配**：不持装载状态（装载是宿主在 run 中途改的事，归 `createToolLoadState`）、
//      不持久化（store 里没有文件格式、没有配置文件概念）、不认识工具来源（file / skills / notes / mcp /
//      宿主自己的场景在这里一模一样，没有来源特判）。
//
// 入参形状 = `createScene` 的产出：`{ id, summary, definitions, executeTool }`。缺任一即 `TypeError`——
// 与 `createScene` 的 fail-loud 口径一致，不静默收下半个场景（半个场景装配时会变成「看得见跑不了」）。

/**
 * 造一个场景存储（分配层）。
 * @returns {{
 *   register: (scene: { id: string, summary: string, definitions: any[], executeTool: Function }) => { id: string, summary: string, definitions: any[], executeTool: Function },
 *   list: () => Array<{ id: string, summary: string, toolCount: number, deferredCount: number }>,
 *   get: (id: string) => { id: string, summary: string, definitions: any[], executeTool: Function } | undefined,
 *   resolve: (ids: string[]) => { parts: Array<{ id: string, summary: string, definitions: any[], executeTool: Function }>, missing: string[] },
 * }}
 */
export function createSceneStore() {
  /** 注册顺序即 `list()` / `resolve()` 的稳定顺序（`Map` 保插入序）；分配层不需要别的排序。 */
  /** @type {Map<string, { id: string, summary: string, definitions: any[], executeTool: Function }>} */
  const scenes = new Map();

  /**
   * 注册一个场景。校验它确实是 `createScene` 产出的形状；同 id 重复 ⇒ `TypeError`（不静默覆盖）。
   * @param {{ id?: string, summary?: string, definitions?: any[], executeTool?: Function }} scene
   * @returns {any} 注册进去的那个场景（便于链式/调用方留引用）
   */
  function register(scene) {
    if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
      throw new TypeError("createSceneStore.register 需要一个 createScene 产出的场景对象");
    }
    const { id, summary, definitions, executeTool } = /** @type {any} */ (scene);
    if (typeof id !== "string" || id.length === 0) {
      throw new TypeError("createSceneStore.register 需要非空字符串 id");
    }
    if (typeof summary !== "string" || summary.length === 0) {
      throw new TypeError(`createSceneStore.register 需要非空字符串 summary（场景 ${id}）`);
    }
    if (!Array.isArray(definitions)) {
      throw new TypeError(`createSceneStore.register 需要数组 definitions（场景 ${id}）`);
    }
    if (typeof executeTool !== "function") {
      throw new TypeError(`createSceneStore.register 需要函数 executeTool（场景 ${id}）`);
    }
    if (scenes.has(id)) {
      throw new TypeError(`场景 id 重复：${id}（register 不静默覆盖）`);
    }
    scenes.set(id, /** @type {any} */ (scene));
    return scene;
  }

  /**
   * 目录用的清单。`toolCount` / `deferredCount` 从每个场景的 `definitions[].exposure` **现算**，
   * 不留第二份计数（计数会和 definitions 漂移，现算不会）。
   * @returns {Array<{ id: string, summary: string, toolCount: number, deferredCount: number }>}
   */
  function list() {
    /** @type {Array<{ id: string, summary: string, toolCount: number, deferredCount: number }>} */
    const out = [];
    for (const scene of scenes.values()) {
      let deferredCount = 0;
      for (const definition of scene.definitions) {
        if (definition && definition.exposure === "deferred") deferredCount += 1;
      }
      out.push({
        id: scene.id,
        summary: scene.summary,
        toolCount: scene.definitions.length,
        deferredCount,
      });
    }
    return out;
  }

  /**
   * @param {string} id
   * @returns {{ id: string, summary: string, definitions: any[], executeTool: Function } | undefined}
   */
  function get(id) {
    return scenes.get(id);
  }

  /**
   * 按 id 清单解析成可装配的 parts。缺的 id 进 `missing`、**不抛**；parts 顺序 = 传入 ids 的顺序，
   * 于是调用方（createSceneSurface）能保住声明集的既有顺序（golden 靠这个）。
   * @param {string[]} ids
   * @returns {{ parts: Array<{ id: string, summary: string, definitions: any[], executeTool: Function }>, missing: string[] }}
   */
  function resolve(ids) {
    /** @type {Array<{ id: string, summary: string, definitions: any[], executeTool: Function }>} */
    const parts = [];
    /** @type {string[]} */
    const missing = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const scene = scenes.get(id);
      if (scene === undefined) {
        missing.push(id);
        continue;
      }
      parts.push(scene);
    }
    return { parts, missing };
  }

  return { register, list, get, resolve };
}
