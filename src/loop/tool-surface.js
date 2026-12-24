// @ts-check
// ── 工具面簇（issue #1146 第一刀：外提自 `orchestrator.js`）──────────────────────────────────────
// 本模块持有 `runToolLoop` 里「**每轮重算的工具面派生状态**」这一簇 —— 它们同源、同批重算，唯一写点是
// `createToolSurface(...).refreshForRound(round)`：
//   `declaredTools`（本轮声明集）/ `providerTools`（出网集，剥掉 `replay`）/ `noteToolSurface`（笔记族）/
//   `recallToolSurface`（recall 族，issue #1205）/ `toolDefinitionTokens` / `windowInputLimitTokens`（窗口硬上限的派生数）/ `toolSchemaByName`（判词示例）/
//   `roundToolSurfaceDelta`（本轮装载增量，进轮记录）+ 幂等基线（`resolvedRound` /
//   `previousDeclaredToolNames` / `loadedToolNames`）。
// 边界（为什么另外三格**不**在这份里）：`budgetTokens` / `aggregateBudgetTokens` / `mainSystem` 的读点都在
// 折叠、治理与提示装配那几段（上百处），与工具面的「同源派生」不是一回事 —— 它们仍由 `orchestrator.js`
// 持有，只把「工具项算出来的数」从这里交出去，由 `refreshToolSurfaceForRound` 在外侧同步。
// 依赖面：只依赖叶模块（`tokens.js` / `compact/budget.js` / `providers/errors.js` / `tool-result-ttl.js`），
// **不** import `orchestrator.js` ⇒ 零新 ESM 环。

import { KitError } from "../providers/errors.js";
import { computeBudget } from "../compact/budget.js";
import { estimateToolDefinitionTokens } from "../tokens.js";
import { noteToolNamesOnSurface, recallToolNamesOnSurface } from "./tool-result-ttl.js";

/**
 * `replay` 声明只允许两档（#1032/#1043 的重放档）。错型一律 fail-loud：它是宿主的安全决策，猜错的代价是
 * 工具带着假参数跑起来。
 *
 * @param {any[]} surface
 * @returns {void}
 */
export function validateToolReplayDeclarations(surface) {
  for (const [index, tool] of surface.entries()) {
    if (tool?.replay !== undefined
      && tool.replay !== "safe"
      && tool.replay !== "unsafe") {
      throw new TypeError(`tools[${index}].replay must be "safe" or "unsafe"`);
    }
  }
}

// issue #1091（M1）：`tools` 允许**数组**，也允许 **`() => ToolSchema[]`**。函数形态在**每一轮开始时**
// （折叠决策与请求之前）重新解析一次 ⇒ 「本轮声明集」可以在 run 中途被宿主换掉（装载 deferred
// 工具的通路就是它）。数组形态逐字走今天的路径：解析一次、校验一次、值就是宿主给的那个数组。
/**
 * @param {any} tools 宿主给的数组，或每轮重算的 `() => ToolSchema[]`
 * @returns {any[]}
 */
export function resolveToolSurface(tools) {
  if (typeof tools === "function") {
    const surface = tools();
    if (!Array.isArray(surface)) {
      throw new TypeError("tools() must return an array of tool definitions");
    }
    validateToolReplayDeclarations(surface);
    return surface;
  }
  const surface = Array.isArray(tools) ? tools : [];
  validateToolReplayDeclarations(surface);
  return surface;
}

// `replay` 是引擎侧元数据，不出网：出网的定义里剥掉它（形状与今天逐字一致）。随 `declaredTools`
// 每轮重算（issue #1091 M1），所以是一份**派生**而不是一个 run 作用域的常量。
/**
 * @param {any[]} surface
 * @returns {any[]}
 */
export const stripReplayDeclarations = (surface) => (surface.some((tool) => (
  tool && typeof tool === "object" && Object.hasOwn(tool, "replay")
))
  ? surface.map((tool) => {
    if (!tool || typeof tool !== "object" || !Object.hasOwn(tool, "replay")) return tool;
    const { replay: _replay, ...providerTool } = tool;
    return providerTool;
  })
  : surface);

// issue #409：判词里的「正确形状示例」用工具自己的 `inputSchema` 渲染（有就用，没有就泛化示例）。
// `tools` 是宿主给的 ToolSchema 数组（`{name, description, inputSchema}`）；issue #1091（M1）后它
// 每轮可变，因此这张表随本轮声明集重建。
/**
 * @param {any[]} surface
 * @returns {Map<string, any>}
 */
export function buildToolSchemaIndex(surface) {
  const index = new Map();
  for (const tool of Array.isArray(surface) ? surface : []) {
    if (tool === null || typeof tool !== "object") continue;
    if (typeof tool.name !== "string" || tool.name === "") continue;
    index.set(tool.name, tool.inputSchema ?? tool.input_schema);
  }
  return index;
}

/**
 * 声明集里的工具名（去重、保持出现顺序；非法项跳过）。
 *
 * @param {any[]} surface
 * @returns {string[]}
 */
export function declaredNamesOf(surface) {
  return [...new Set((Array.isArray(surface) ? surface : [])
    .map((tool) => (typeof tool?.name === "string" ? tool.name : undefined))
    .filter((name) => name !== undefined))];
}

// 261128-21（#996 用户裁决）：物理上限 = 窗口 − 输出预留 − 工具定义。`messages` 估算要与 `budgetTokens`
// 比，而请求里还带 `payload.tools`（#892：工具定义从来没算进估算）与 `maxOutputTokens` 的生成位。
// 元数据不全或不是安全整数 ⇒ 判不了 ⇒ **不校验**，照旧跑；此时宿主给的数就是唯一依据，超了由上游
// 400 兜，失败照样回到宿主。
/**
 * @param {any} metadata
 * @param {number} toolDefinitionTokens
 * @returns {number|undefined}
 */
export function windowInputLimitTokensFor(metadata, toolDefinitionTokens) {
  return Number.isSafeInteger(metadata?.contextWindowTokens)
    && metadata.contextWindowTokens > 0
    && Number.isSafeInteger(metadata?.maxOutputTokens)
    && metadata.maxOutputTokens >= 0
    ? metadata.contextWindowTokens - metadata.maxOutputTokens - toolDefinitionTokens
    : undefined;
}

// 261128-21：宿主声明的预算大于模型能装下的量 ⇒ 拒绝，并把两个数与算式都摆出来。
// 只在 `resolvedBudget.source !== "derived"` 时可能成立——派生值本来就小于这个上限。
// 上限本身 ≤ 0（窗口连输出预留都装不下）⇒ **任何**正预算都装不下，一并拒掉：
// 只判 `budgetTokens > 上限` 会漏掉这一格（copilot 复审 #1002 的第二个漏拒现场：
// 窗口 2048 / 输出预留 2048 ⇒ 上限 0，宿主声明 1 会被放过，而 1 + 2048 > 2048）。
// 判据用**硬上限**，不是 `computeBudget` 的派生值（copilot 复审 #1002 拦下的第一版）：
// `computeBudget` 额外扣了 `max(2000, 10% 窗口)` 的**估算余量**（framing / 估算偏差），那是
// 建议值不是物理上限。窗口 262144 / 输出预留 2048 / 无工具时派生值是 233881，但宿主声明
// 250000（250000 + 2048 < 262144，物理上装得下）会被那一版误拒。
// issue #1091（M1）：这道硬上限闸从「只在启动期跳一次」改成**每轮重算后都跳**（读的是当轮值）：
// 装载工具后声明集变大、工具项扣变多，原本装得下的预算可能这轮装不下了——这比让请求出去被上游
// 400 兜住说得更明白（同一个 `invalid_budget`，同一个消息形状）。
/**
 * @param {{ budgetTokens: any, windowInputLimitTokens: number|undefined, toolDefinitionTokens: number, metadata: any }} args
 * @returns {void}
 */
export function assertBudgetFitsWindowFor({
  budgetTokens,
  windowInputLimitTokens,
  toolDefinitionTokens,
  metadata,
}) {
  if (budgetTokens === undefined
    || windowInputLimitTokens === undefined
    || (windowInputLimitTokens > 0 && budgetTokens <= windowInputLimitTokens)) {
    return;
  }
  throw new KitError(
    "invalid_budget",
    `budgetTokens (${budgetTokens}) exceeds what the model window can hold`
      + ` (${windowInputLimitTokens} = contextWindowTokens ${metadata.contextWindowTokens}`
      + ` - maxOutputTokens ${metadata.maxOutputTokens} - tool definitions ${toolDefinitionTokens});`
      + " lower it, or omit it and let the engine derive it from the window",
    { retryable: false },
  );
}

// issue #892：工具定义从来没被算进 token 估算——每个请求都带 `payload.tools`，而预算与折叠判据只数
// `messages` ⇒ 派生预算乐观（工具越多越乐观）。同一个数喂给 `computeBudget`（派生预算）。
// 默认无工具 ⇒ `0` ⇒ 下游逐字不变。
// issue #1091（M1）：派生预算收成一个**按工具项重算**的函数（参数 = 当轮的 `toolDefinitionTokens`）：
// 工具面变了就要重算，不能再拿启动时那份。公式本身（`computeBudget` / 只扣一次）逐字不变。
/**
 * @param {{ resolvedBudget: any, resolvedBudgetTokens: any, budgetMetadataComplete: boolean, metadata: any }} deps
 * @returns {(toolDefinitionTokensValue: number) => any}
 */
export function createDerivedBudgetTokensFor({
  resolvedBudget,
  resolvedBudgetTokens,
  budgetMetadataComplete,
  metadata,
}) {
  return (toolDefinitionTokensValue) => (
    resolvedBudget.source === "derived"
      ? (budgetMetadataComplete
        ? computeBudget({
          contextWindowTokens: metadata.contextWindowTokens,
          maxOutputTokens: metadata.maxOutputTokens,
          toolDefinitionTokens: toolDefinitionTokensValue,
        })
        // 元数据不齐、但宿主已给出「派生」值：公式不在本层（拿不到窗口），只做这一次扣减；
        // 扣成非正数由 `validateBudget` 以 `invalid_budget` 拒掉（与 `computeBudget` 内部同口径）。
        : (typeof resolvedBudgetTokens === "number"
          ? resolvedBudgetTokens - toolDefinitionTokensValue
          : resolvedBudgetTokens))
      : resolvedBudgetTokens);
}

/**
 * system 目录段（issue #1093 M4）：它广告的就是**这一轮声明的工具集**，写点与工具面同一个
 * （`refreshToolSurfaceForRound`）⇒ 跟着工具面一起外提。
 *
 * @param {{ system: any, systemAugmenter: (() => any)|undefined, wrapupEnabled: boolean, wrapupInstruction: string }} options
 * @returns {{ mainSystem: any, refresh: () => void }}
 */
export function createSystemSurface({ system, systemAugmenter, wrapupEnabled, wrapupInstruction }) {
  // issue #1093 F3：只接受 `string | undefined`（契约口径）。非 string 且非 undefined（null / 对象 /
  // Promise…）都是「宿主以为返回了目录却给错了型」——以前被静默当「没目录」吐掉，现在 fail-loud。
  const joinFixedAndCatalog = (/** @type {any} */ extra) => {
    if (extra !== undefined && typeof extra !== "string") {
      // 三审：宿主返回的是 Promise 时，我们在这里同步抛错就再没人观察它了——被拒绝的 Promise 会变成
      // Node 的未处理拒绝（进程级告警，甚至按 --unhandled-rejections 打死进程）。先挂一个观察器再抛。
      if (extra !== null && typeof extra.then === "function") {
        Promise.resolve(extra).catch(() => {});
      }
      throw new TypeError("systemCatalog must return a string or undefined");
    }
    if (typeof extra !== "string" || extra.length === 0) return system;
    return `${system ?? ""}${system ? "\n\n" : ""}${extra}`;
  };
  const composeMainSystem = (/** @type {any} */ base) => wrapupEnabled
    ? `${base ?? ""}${base ? "\n\n" : ""}${wrapupInstruction}`
    : base;
  const resolveBaseSystem = () => systemAugmenter === undefined
    ? system
    : joinFixedAndCatalog(systemAugmenter());
  const state = {
    mainSystem: composeMainSystem(resolveBaseSystem()),
    // 装载变化后目录段随本轮更新（固定前缀逐字不变，只有追加那段重算）。
    refresh() {
      state.mainSystem = composeMainSystem(resolveBaseSystem());
    },
  };
  return state;
}

/**
 * #1043：`replay` 档的判定表（`resume-manager` 未暂存时回退到声明集上的 `replay` 字段）。
 *
 * @param {{ toolUse: any, resumePendingTools: any[], declaredTools: any[] }} args
 * @returns {"safe"|"unsafe"}
 */
export function replayForToolUseIn({ toolUse, resumePendingTools, declaredTools }) {
  const resumedToolUse = (Array.isArray(resumePendingTools) ? resumePendingTools : [])
    .find((candidate) => (
      candidate?.id === toolUse?.id
      && candidate?.name === toolUse?.name
    ));
  if (resumedToolUse?.replay === "safe" || resumedToolUse?.replay === "unsafe") {
    return resumedToolUse.replay;
  }
  const definition = declaredTools.find((candidate) => candidate?.name === toolUse?.name);
  return definition?.replay === "safe" ? "safe" : "unsafe";
}

/**
 * 工具面状态对象。属性是**当前轮**的值（读点都在调用时取值，不会烘入启动快照）；
 * `refreshForRound(round)` 是唯一写点。
 *
 * @param {{ tools: any, metadata: () => any }} options
 * @returns {{
 *   declaredTools: any[],
 *   providerTools: any[],
 *   noteToolSurface: string[],
 *   recallToolSurface: string[],
 *   toolSchemaByName: Map<string, any>,
 *   toolDefinitionTokens: number,
 *   readonly windowInputLimitTokens: number|undefined,
 *   roundToolSurfaceDelta: { round: number, declared: string[], added: string[], removed: string[] }|undefined,
 *   loadedToolNames: Set<string>,
 *   schemaFor: (name: string) => any,
 *   refreshForRound: (round: number) => boolean,
 * }}
 */
export function createToolSurface({ tools, metadata }) {
  const loadedToolNames = new Set();
  // `resolvedRound`：**每轮只解析一次**的同轮去重基线（同一轮内的多个 `tool_use` 对着同一份声明发出，
  // 这是既有请求形状的结构性限制，不是缺陷）。
  // issue #1091（F6）：启动那一次 `resolveToolSurface()` 就是**首轮**的解析结果——首轮号是 1
  // （`const round = runLoopState.rounds + 1`，`rounds` 从 0 起）。初始化成 1 ⇒ 首轮的
  // `refreshForRound(1)` 直接复用启动结果，resolver 首轮只被调一次（少一次；且首轮预算与
  // `previousDeclaredToolNames` 与启动结果同源，不基于两次可能不一致的解析）。前提见契约：resolver 纯且幂等。
  let resolvedRound = 1;

  const state = {
    // **本轮声明集**（run 内可变；数组形态下它恒等于宿主给的那个数组）。
    declaredTools: /** @type {any[]} */ ([]),
    // 出网集（`replay` 剥掉）：`providerContext.tools` getter 读的就是这一份。
    providerTools: /** @type {any[]} */ ([]),
    // issue #741：本 run 工具面上的笔记工具名。引擎**不写笔记**（机制级缺口不在本切片），但它从今天
    // 起也不能断言笔记存在 —— 这个清单只用来决定模型可见措辞（TTL 占位符 / 折叠替代物广告语），
    // 不参与任何机制判定。空数组 = 宿主没装配 ⇒ 提示里不出现任何 `note_*` 指引。
    // issue #1091（F1）：这是 `declaredTools` 的**派生**状态，必须与它同源重算——函数形态下声明集每轮
    // 可变，启动快照会在「第 N 轮去掉 note_take」后让三个读点拿到旧集合。三个读点（工具执行上下文
    // getter、`toolResultFold` getter、`compactBeforeRound` 内的 `compactOptions`）都在调用时读当前值。
    noteToolSurface: /** @type {string[]} */ ([]),
    // issue #1205：与 `noteToolSurface` 完全同构、同批重算的 recall 族派生格（只用来决定 TTL 占位符要不要
    // 提「账本仍有全文，可 recall_read 检索」，不参与任何机制判定）。同样不能是启动快照。
    recallToolSurface: /** @type {string[]} */ ([]),
    toolSchemaByName: /** @type {Map<string, any>} */ (new Map()),
    toolDefinitionTokens: 0,
    // issue #1091（M4）：**装载事实的账**。引擎只看得见「本轮声明集与上一轮的差」，不知道哪条是场景
    // 自带的 direct、哪条是 `scene_tools` 装载来的——所以记账口径是「进入声明集的增量」：
    //   · 逐轮增量（`added`/`removed`）写进**轮记录**（`record.toolSurface`）：这是事实来源，压缩之后仍在；
    //   · 累计集合写进 **run-state 快照**（`deterministic.loadedTools`）：直读用，不是事实来源。
    // 首轮**不记账**：那一批是场景自己声明的 direct 集（宿主每轮都会重新装配它们）。
    roundToolSurfaceDelta: /** @type {{ round: number, declared: string[], added: string[], removed: string[] }|undefined} */ (undefined),
    /** 累计「进入过声明集」的名字（run-state 快照的内容，与轮记录增量同源）。 */
    loadedToolNames,
    /** 上一轮的声明集名字（差分基线）。 */
    previousDeclaredToolNames: new Set(),
    // 窗口硬上限 = 窗口 − 输出预留 − 当轮工具定义。**派生**而非缓存：读点都在调用时取值，
    // `metadata` 本身在本对象建好之后（预算段）才定稿，故这里走 getter + 注入的取元数据闭包。
    get windowInputLimitTokens() {
      return windowInputLimitTokensFor(metadata(), state.toolDefinitionTokens);
    },
    /**
     * @param {string} name
     * @returns {any}
     */
    schemaFor(name) {
      return state.toolSchemaByName.get(name);
    },
    /**
     * 声明集 → 三份派生状态同批重算（#1091 F1：任何一份陈旧都是缺陷）。
     *
     * @param {any[]} declared
     * @returns {void}
     */
    deriveFrom(declared) {
      state.declaredTools = declared;
      state.noteToolSurface = noteToolNamesOnSurface(declared);
      state.recallToolSurface = recallToolNamesOnSurface(declared);
      state.providerTools = stripReplayDeclarations(declared);
      state.toolSchemaByName = buildToolSchemaIndex(declared);
      state.toolDefinitionTokens = estimateToolDefinitionTokens(declared);
    },
    /**
     * 每轮开头重算（轮圈顶、`compactBeforeRound` **之前**）。返回 `false` = 本轮已经解析过（同轮去重），
     * 调用方无需再同步预算/system。
     *
     * @param {number} round
     * @returns {boolean}
     */
    refreshForRound(round) {
      if (resolvedRound === round) return false;
      resolvedRound = round;
      const declared = resolveToolSurface(tools);
      state.deriveFrom(declared);
      // M4：先记账再做预算（增量与预算读的是同一份刚解析出的声明集）。
      const declaredNames = new Set(declaredNamesOf(declared));
      const added = [...declaredNames].filter((name) => !state.previousDeclaredToolNames.has(name));
      const removed = [...state.previousDeclaredToolNames].filter((name) => !declaredNames.has(name));
      state.roundToolSurfaceDelta = added.length > 0 || removed.length > 0
        ? { round, declared: [...declaredNames].sort(), added, removed }
        : undefined;
      for (const name of added) loadedToolNames.add(name);
      state.previousDeclaredToolNames = declaredNames;
      return true;
    },
  };

  // 启动快照 = 首轮那一份（`resolvedRound = 1` ⇒ 首轮刷新直接复用，不再调 resolver）。
  // 注（评审 nit，#1146）：`tools` 是 `runToolLoop` 的入参、进入后本仓不再改动它，所以这里建索引
  // 与原先在循环中段首次建索引等价；宿主若在运行期就地改 `tools` 数组，本索引不会自动跟上。
  const startupDeclared = resolveToolSurface(tools);
  state.deriveFrom(startupDeclared);
  state.previousDeclaredToolNames = new Set(declaredNamesOf(startupDeclared));
  return state;
}
