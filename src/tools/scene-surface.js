// @ts-check
// issue #1095（M2）：**宿主用的工具面 `createSceneSurface`**。把「分配层（store）+ 选中清单（selected）
// + 装载状态（loadState）」接成一个每轮重算的工具面：`tools()` 出本轮声明集、`executeTool` 执行、
// `scenes()` / `catalog()` 出目录段。它是 `assembleToolSurface` 之上的**宿主装配口**，本身不认识任何
// 工具来源——store 里放什么场景它就装配什么。
//
// 为什么单独一个文件（不并进 surface.js）：`surface.js` 是**不认识 store 的纯装配底层**，它的行为被
// `cli-golden.json` 钉着、被一堆既有测试钉着；本模块是它**之上**的 store 支撑面（要 resolve、要处理
// missing、要接 loadState）。把 store 依赖塞进 surface.js 会让那层纯函数染上分配语义、也动摇 golden
// 的根据。两者分开：底层保持 store-agnostic，分配语义集中在这一层。
//
// 契约：
//   createSceneSurface({ store, selected = [], loadState })
//     → { tools(), definitions(), executeTool, scenes(), catalog() }
//   （issue #1306：`definitions` 与 `tools` 是**同一个 thunk**，只为满足 assembly port 的字段名）
//   · `store` 必须是 `createSceneStore()` 的产出（要 resolve/get/list）；
//   · `selected` 必须是数组（**`[]` 允许**：表示「一个场景都不给」，`tools()` 因此是 `[]`，不是全部）；
//   · 装配前先 `store.resolve(selected)`：`missing` 非空 ⇒ **构造时 `TypeError`**，消息列出缺的 id
//     （这是硬边界 2 的「要抛」那一半——缺 id 不合法，装配前就知道，不留到运行时才发现工具不见）；
//   · `tools()` **每轮重算**：`assembleToolSurface({ parts, loaded: loadState.loaded })` 的声明集
//     （direct + 已装载）。装载发生在 run 中途，所以不能快照、必须每次现算（活的引用，不是值）；
//   · `scenes()` / `catalog()` 同样每轮现算，反映当前装载：某场景的 deferred 全装载后它从目录段消失；
//   · `executeTool` 接受 runToolLoop 的结构化单对象 `{ id, name, input, context, signal }`，也接受位置
//     形态 `(name, input, context)`；口径与 `createScene` / `wrapExecuteTool` 一致：
//     `id → context.toolUseId`、顶层 `signal → context.signal`。执行面恒为全量（direct + deferred 全
//     能跑，装载只决定「进不进本轮 prompt」，不决定「能不能执行」——与 1091 的装配口径同源）。

import { assembleToolSurface } from "./surface.js";
import { renderSceneCatalog } from "./scene-catalog.js";

/** 结构化单对象调用形态：`{ name, input?, context?, id?, signal? }`（带字符串 `name`）。 */
function isStructuredCall(firstArg) {
  return Boolean(firstArg)
    && typeof firstArg === "object"
    && !Array.isArray(firstArg)
    && typeof firstArg.name === "string";
}

/** `loadState` 允许是 `createToolLoadState()` 的产出（读它的 `loaded`），也允许直接给 Set/array/{has}。 */
function extractLoaded(loadState) {
  if (loadState === undefined || loadState === null) return undefined;
  if (typeof loadState === "object" && "loaded" in loadState) return loadState.loaded;
  return loadState;
}

/**
 * 造一个宿主用的场景工具面。
 * @param {{
 *   store: { resolve: (ids: string[]) => { parts: any[], missing: string[] }, get: Function, list: Function },
 *   selected?: string[],
 *   loadState?: { loaded?: any } | Set<string> | string[] | { has: (name: string) => boolean },
 * }} config
 * @returns {{ tools: () => any[], definitions: () => any[], executeTool: (firstArg: any, positionalInput?: any, positionalContext?: any) => Promise<any>, scenes: () => any[], catalog: () => string | undefined, deferred: () => any[], deferredByScene: () => Map<string, any[]>, executors: Record<string, Function>, errors: Array<{name: string, error: string}> }}
 */
export function createSceneSurface({ store, selected = [], loadState } = /** @type {any} */ ({})) {
  if (!store || typeof store.resolve !== "function"
    || typeof store.get !== "function" || typeof store.list !== "function") {
    throw new TypeError("createSceneSurface 需要 store（createSceneStore 的产出，须有 register/list/get/resolve）");
  }
  if (!Array.isArray(selected)) {
    throw new TypeError("createSceneSurface.selected 必须是数组（selected: [] 允许，表示一个场景都不给）");
  }

  // 构造期只做「配置错早失败」的校验：selected 里有未注册 id ⇒ 立刻 `TypeError`，不留到运行时才发现
  // 工具不见。这里 resolve 出来的 parts 只用于透出 `executors` / `errors` 这一对与装载无关的 passthrough
  // 快照（保持本面是 `assembleToolSurface` 返回的超集）；**声明集与执行面都不在这里快照**——见 `current()`。
  const { parts: initialParts, missing } = store.resolve(selected);
  if (missing.length > 0) {
    throw new TypeError(
      `createSceneSurface：selected 里有未注册的场景 id：${missing.join(", ")}（先 register 再选）`,
    );
  }
  const loaded = extractLoaded(loadState);

  // executors / errors 的 passthrough 快照：与装载无关（执行器面恒全量），与「每次重新解析」也无冲突——
  // 宿主（CLI/REPL）构造时四源已全注册，这一份就是全量；要拿到「构造后新注册场景」的执行器请用
  // `executeTool`（走 `current()`，见下）。这里保留快照只为兑现「返回是 assembleToolSurface 超集」的契约。
  const executorSurface = assembleToolSurface({ parts: initialParts });

  /**
   * **每次调用都重新解析**：`store.resolve(selected)` + `assembleToolSurface`。兑现文档承诺的「每轮重算」——
   * 构造后 `store.register` 的新场景、或 `selected` 数组内容的变化，下一次调用立刻可见（不缓存、不失效：
   * 装配是 Map 查表 + 小数组，成本可接受，加缓存反而会引入「什么时候失效」的坑）。运行期若 `resolve`
   * 出现新的 `missing`（构造后选中了未注册的 id）⇒ `TypeError`，不静默少给。
   * @returns {ReturnType<typeof assembleToolSurface>}
   */
  function current() {
    const { parts, missing: liveMissing } = store.resolve(selected);
    if (liveMissing.length > 0) {
      throw new TypeError(
        `createSceneSurface：selected 里有未注册的场景 id：${liveMissing.join(", ")}（构造后新增的选中 id 须先 register）`,
      );
    }
    return assembleToolSurface({ parts, loaded });
  }

  /** @returns {any[]} 本轮声明集（direct + 已装载）；每次现算。 */
  function tools() {
    return current().definitions;
  }

  /** @returns {any[]} 当前未装载的 deferred 元数据（宿主接旧入口用它）；每次现算。 */
  function deferred() {
    return current().deferred;
  }

  /**
   * issue #1099（M1）：**按场景 id 分组的 deferred 工具**，给宿主接 `createSceneToolsTool({ getDeferredByScene })`。
   * 返回 `Map<sceneId, definition[]>`：key 是**含 deferred 工具的场景 id**，值是该场景的**全部** deferred 定义
   * （direct 工具不进这里）。收录「有 deferred 工具」的场景，而非「还有未装载 deferred」的场景——因为
   * `scene_tools` 的幂等语义要靠「场景仍在、但工具已被 `getLoaded` 标为已装载」来区分 `already` 与 `unknown`：
   * 若一个场景装载完就从 Map 消失，重复装载会被误判成「未知 id」。哪些场景该从目录段隐藏是 `scenes()` / 目录段
   * 的职责（那里按当前装载现算），与本 Map 各管各的。每次现算：`store.resolve(selected)` 用活引用。
   * @returns {Map<string, any[]>}
   */
  function deferredByScene() {
    /** @type {Map<string, any[]>} */
    const map = new Map();
    const { parts } = store.resolve(selected);
    for (const part of parts) {
      const definitions = Array.isArray(part?.definitions) ? part.definitions : [];
      /** @type {any[]} */
      const defs = [];
      for (const definition of definitions) {
        if (definition && definition.exposure === "deferred") defs.push(definition);
      }
      if (defs.length > 0) map.set(part.id, defs);
    }
    return map;
  }

  /** @returns {any[]} 目录段用的场景清单（每场景带 declared / deferred 当前名单）；每次现算。 */
  function scenes() {
    return current().scenes;
  }

  /** @returns {string | undefined} `renderSceneCatalog(scenes())`；无可列场景 ⇒ undefined。 */
  function catalog() {
    return renderSceneCatalog(scenes());
  }

  /**
   * @param {any} firstArg 结构化 `{ id, name, input, context, signal }` 或工具名字符串
   * @param {any} [positionalInput]
   * @param {any} [positionalContext]
   * @returns {Promise<any>}
   */
  async function executeTool(firstArg, positionalInput, positionalContext) {
    let name;
    let input;
    let context;
    if (isStructuredCall(firstArg)) {
      name = firstArg.name;
      input = firstArg.input;
      context = { ...(firstArg.context ?? {}) };
      if (firstArg.id !== undefined) context.toolUseId = firstArg.id;
      if (firstArg.signal !== undefined) context.signal = firstArg.signal;
    } else {
      name = firstArg;
      input = positionalInput;
      context = positionalContext;
    }
    // 执行面也走「当次解析」：构造后新注册、且已被 selected 选中的场景，它的工具能立刻被 executeTool 跑到。
    return current().executeTool(name, input, context);
  }

  return {
    tools,
    // issue #1306：同一个 thunk 的**契约名**（assembly port 认 `tools.definitions`，而本面一直叫 `tools`，
    // 于是 `createSceneSurface` 当 `port.tools` 递进去会被报「缺 tools.definitions」）。两个名字指同一个
    // 函数（不是两份事实），`tools` 保留给现有调用方。
    definitions: tools,
    executeTool,
    scenes,
    catalog,
    deferred,
    deferredByScene,
    // 透传底层装配面的 `executors` / `errors`（与装载无关：执行器面恒全量、装配留痕只看名字冲突/缺
    // executeTool/非法 name）。这让 `createSceneSurface` 成为 `assembleToolSurface` 返回的**超集**，
    // 宿主（CLI/REPL）能直接把它交给 `createCliExecuteTool`（读 `executors` 判未知、抛口径）并逐条
    // 告警 `errors`，而不必在 store 之外再拼一份装配面。
    executors: executorSurface.executors,
    errors: executorSurface.errors,
  };
}
