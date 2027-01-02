// issue #1060（M2）：**唯一的装配点**。把若干个「工具 part」拼成一个可执行面。
//
// 工具 part 契约（唯一）：
//   { definitions: ToolSchema[], executeTool(name, input, context): Promise<unknown> }
// 装配器只用**位置形态**调 `executeTool`。各工厂（createFileTools / createBuiltinNotesTools /
// createBuiltinRecallTools / createRecallAskTool / createDelegateTool / buildSkillTools）都产出这个
// 形状；它们仍是**多个**工厂，因为构造参数各不相同——被收成一个的只有**装配**这一处。
//
// 规则：
//   · 重名**先到者赢**（前一个 part 的定义与执行器保留），后到者被忽略并往 `errors` 记一条
//     `{name, error}`——绝不静默覆盖；
//   · `executeTool` 由 `createToolRegistry({executors, schemas})` 生成，于是输入校验与「未知工具」
//     行为（返回 `Unknown tool: ${name}`，不抛）与库内其余工具面完全一致；
//   · `context`（含 `signal`）原样透传给 part 的位置形态 `executeTool`；
//   · part **没有** `executeTool`（或不是函数）⇒ **整份定义跳过**并往 `errors` 记一条：只收定义会
//     造出「模型看得见、永远跑不了」的工具（registry 只会回 `Unknown tool`），比不装更糟；
//   · `definition.name` 必须是**非空字符串**，否则跳过那一条定义并往 `errors` 记一条（不往
//     registry 里塞一个按不到名字）；
//   · 空 parts ⇒ 返回空面（不抛）。
//
// issue #1091（M2）：**一个可选的 `loaded` 名称集 + 一条 `exposure` 字段**，把装配分成三堆：
//   · `definitions` = `direct` + **已装载**（`exposure` 缺省即 `direct`）——这一堆才是「本轮声明集」；
//   · `deferred` = 未装载的 `exposure: "deferred"` 工具的**元数据**（逐字保留 `replay` 等全部字段，
//     resume 靠它判未完成调用能否安全重放）；
//   · `executors`（以及 registry 的 schemas）= **direct + deferred 全量**——只有「本轮声明集」做过滤。
//     否则 deferred 工具被模型直接点名时会被 `createToolRegistry` 当「未知工具」（`registry.js` 要
//     **同时**有 schema 与 executor 才执行），而工具面就变成「搜到了也跑不了」。
//   向后兼容：不传 `loaded`、没有 `exposure` 时，`definitions` 与今天逐字一致（顺序、内容、条数都不变），
//   `deferred` 是空数组；`cli-golden.json` 因此逐字不变。
import { createToolRegistry } from "./registry.js";

/**
 * issue #1306：**把两种调用形态归一到位置形态**，让装配面的 `executeTool` 直接满足 assembly port 的
 * 结构化契约（`runToolLoop` 递的是单对象 `{ id, name, input, context, signal }`）。
 *
 * 判据与口径原先只活在宿主的 `wrapExecuteTool`（`bin/tools.js`）里，三个宿主各抄一份；搬进库之后
 * 库的生产者自己就是合法 port，宿主那层包装成为可选（老调用方**不用改**：位置形态原样透传）。
 *
 * 口径与 `createSceneSurface` / `wrapExecuteTool` 逐字一致：
 *   · 结构化判据：第一个参数是**非数组对象**且有字符串 `name`；
 *   · `id → context.toolUseId`、顶层 `signal → context.signal`（`signal` 没给就不造键）；
 *   · 其余情形一律按位置形态 `(name, input, context)` 交给 `execute`。
 *
 * @param {(name: any, input: any, context?: any) => any} execute 位置形态的执行器（如 `createToolRegistry` 的 `executeTool`）
 * @returns {(first: any, input?: any, context?: any) => Promise<any>} 两种形态都认的执行器
 */
export function normalizeExecuteTool(execute) {
  return async function executeTool(first, input, context) {
    const structured = first !== null && typeof first === "object"
      && !Array.isArray(first) && typeof first.name === "string";
    if (structured) {
      return execute(first.name, first.input, {
        ...(first.context ?? {}),
        toolUseId: first.id,
        ...(first.signal === undefined ? {} : { signal: first.signal }),
      });
    }
    return execute(first, input, context);
  };
}

/**
 * `loaded` 的合法形状：`Set<string>` / `string[]` / `{has(name)}` 这类容器 / `undefined`（= 一个都没装载）。
 * 返回一个**活的**判定函数：宿主持有的是可变集合（装载发生在 run 中途），所以不快照、只引用。
 * @param {any} loaded
 * @returns {(name: string) => boolean}
 */
function createLoadedMatcher(loaded) {
  if (loaded === undefined || loaded === null) return () => false;
  if (typeof loaded.has === "function") return (name) => loaded.has(name) === true;
  if (Array.isArray(loaded)) {
    const names = new Set(loaded.filter((name) => typeof name === "string" && name !== ""));
    return (name) => names.has(name);
  }
  return () => false;
}

/**
 * 把若干工具 part 装配成一个可执行面。
 * @param {{ parts?: Array<{ definitions?: any[], executeTool?: Function, id?: string, summary?: string }>, loaded?: Set<string> | string[] | {has: (name: string) => boolean} }} [options]
 * @returns {{ definitions: any[], deferred: any[], executeTool: Function, executors: Record<string, Function>, errors: Array<{name: string, error: string}>, scenes: Array<{ id: string, summary: string, declared: string[], deferred: string[] }> }}
 */
export function assembleToolSurface({ parts, loaded } = {}) {
  const partList = Array.isArray(parts) ? parts : [];
  const definitions = [];
  /** issue #1091（M2）：未装载的 deferred 元数据（不进 prompt，只进索引）。 */
  const deferred = [];
  /** 全量 catalog（direct + deferred）：只用来喂 registry 的 schema 面，不作为声明集外泄。 */
  const catalog = [];
  const executors = {};
  const errors = [];
  const seen = new Set();
  /** issue #1093（M2）：带 `id` + `summary` 的 part 产出的场景清单（匿名 part 不进这里）。 */
  const scenes = [];
  /** issue #1093（F6）：id → 已建场景条目，用于同 id 去重（合并到同一条，不重复出条目）。 */
  /** @type {Map<string, { id: string, summary: string, declared: any[], deferred: any[] }>} */
  const sceneById = new Map();
  // issue #1343 二轮评审：按**工具名**记内部注入字段（如 notes part 给 note_* 声明 `__erix`），而不是
  // 全局聚合——于是同一面上的其它 `additionalProperties:false` 工具（如 exec）不会连带豁免。
  /** @type {Map<string, Set<string>>} */
  const internalInputFieldsByTool = new Map();
  const isLoaded = createLoadedMatcher(loaded);

  for (const part of partList) {
    if (!part || typeof part !== "object") continue;
    const partDefinitions = Array.isArray(part.definitions) ? part.definitions : [];
    const partExecuteTool = typeof part.executeTool === "function" ? part.executeTool : undefined;
    if (partExecuteTool === undefined) {
      // 执行器缺席 ⇒ 整份 part 跳过：只收定义会造出一个模型可见但永远跑不了的工具。
      const firstName = partDefinitions.find(
        (definition) => typeof definition?.name === "string" && definition.name.length > 0,
      )?.name ?? "(part)";
      errors.push({ name: firstName, error: "part 缺少 executeTool，整份跳过" });
      continue;
    }
    // issue #1093（M2）：**只有 `id` 与非空 `summary` 都在**的 part 才是一个「场景」；
    // 否则是**匿名场景**：照常装配（定义/执行器照进面），但不进 `scenes`。
    let sceneEntry;
    if (typeof part.id === "string" && part.id !== ""
      && typeof part.summary === "string" && part.summary !== "") {
      // issue #1093（F6）：同 id 不静默合并、也不重复出条目——复用首条（declared/deferred 归入同一条），
      // 并把冲突写进 errors（不静默）。
      const existing = sceneById.get(part.id);
      if (existing !== undefined) {
        sceneEntry = existing;
        errors.push({ name: part.id, error: `场景 id 冲突：${part.id}（已把 declared/deferred 合并到同一条）` });
      } else {
        sceneEntry = { id: part.id, summary: part.summary, declared: [], deferred: [] };
        sceneById.set(part.id, sceneEntry);
        scenes.push(sceneEntry);
      }
    }
    // issue #1343 二轮评审：把该 part 声明的内部注入字段解析成一份集，稍后只挂到**该 part 真正进面的工具**上
    // （先到者赢：被忽略的重复定义不记）。
    const partInternalFields = Array.isArray(part.internalInputFields)
      ? new Set(part.internalInputFields.filter((field) => typeof field === "string" && field.length > 0))
      : null;
    for (const definition of partDefinitions) {
      const name = definition?.name;
      if (typeof name !== "string" || name.length === 0) {
        // 名字不合法 ⇒ 这一条定义不进面（进了也按不到），留痕而不是静默收下。
        errors.push({
          name: typeof name === "string" ? name : String(name ?? ""),
          error: "工具定义缺少非空字符串 name，已跳过",
        });
        continue;
      }
      if (seen.has(name)) {
        // 先到者赢：保留先前 part 的 definition + executor，后到者整条忽略并留痕。
        errors.push({ name, error: `工具名冲突：${name}（先到者保留，后到者被忽略）` });
        continue;
      }
      seen.add(name);
      // 装配器唯一调用的形态：位置参数。context（含 signal）原样透传（执行器已在上面整份校过）。
      executors[name] = (input, context) => partExecuteTool(name, input, context);
      // issue #1343 二轮评审：豁免按工具限定——只有声明了内部注入字段的 part，它自己进面的工具才记名。
      if (partInternalFields !== null && partInternalFields.size > 0) {
        internalInputFieldsByTool.set(name, partInternalFields);
      }
      // **执行器面与 schema 面永远是全量**（direct + deferred）：声明集只是其中被挑出去的那一份。
      catalog.push(definition);
      if (definition.exposure === "deferred") {
        // 已装载 ⇒ 回到声明集（下一轮的请求里就有它的 schema）；未装载 ⇒ 只进索引，不进 prompt。
        if (isLoaded(name)) {
          definitions.push(definition);
        } else {
          deferred.push(definition);
        }
      } else {
        if (definition.exposure !== undefined && definition.exposure !== "direct") {
          // 只认 `direct` / `deferred`；其它值按 `direct` 处理但**留痕**（不静默改语义）。
          errors.push({
            name,
            error: `exposure 只认 "direct" / "deferred"，收到 ${JSON.stringify(definition.exposure)}，按 direct 处理`,
          });
        }
        definitions.push(definition);
      }
      // issue #1093（M2）：同一个“已注册”定义同步记进场景清单。
      // 「未声明」= 未装载的 deferred；direct 与已装载的 deferred 都算已声明。
      if (sceneEntry !== undefined) {
        const deferredUnloaded = definition.exposure === "deferred" && !isLoaded(name);
        (deferredUnloaded ? sceneEntry.deferred : sceneEntry.declared).push(name);
      }
    }
  }

  // registry 拿的是**全量 catalog**：被模型直点的 deferred 工具必须能跑（要同时有 schema 与 executor），
  // 没有 deferred 工具时 catalog 与 definitions 逐字相同 ⇒ 行为与今天无异。
  const registry = createToolRegistry({ executors, schemas: catalog, internalInputFieldsByTool });
  // issue #1306：返回的 `executeTool` 归一两种形态（结构化单对象 + 位置参数），于是这个面直接
  // 可以当 `port.tools` 交给 `createAssemblyPort`；位置形态的老调用方行为逐字不变。
  return {
    definitions,
    deferred,
    executeTool: normalizeExecuteTool(registry.executeTool),
    executors,
    errors,
    scenes,
  };
}
