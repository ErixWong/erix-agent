// @ts-check
// issue #1091（M3）：`tool_search`——deferred 工具的**装载入口**。
//
// 它是场景面上一个**普通 direct 工具**（宿主自己挂），职责只有一件：把「未装载的 deferred 索引」按词项
// 搜一遍，命中的**标为已装载**——于是装配器（`assembleToolSurface({ parts, loaded })`）在**下一轮**把
// 它们的 schema 放进本轮声明集（同一轮内的多个 `tool_use` 对着同一份声明，这是请求形状的结构性限制）。
//
// 边界（本切片明确不做）：BM25 / 语义检索、卸载、装载上限之外的策略。因此匹配规则是**看得懂的笨办法**：
//   · 词项化：query 与索引都按非字母数字切词、统一小写（`db_query` / `dbQuery` / `DB QUERY` 同形）；
//   · **名字命中优先于描述命中**（名字里出现词项是强信号）；
//   · 结果**稳定排序**：分数降序，同分按名字字典序——同一个 query 每次给出同一份清单，模型能背下来。
//
// 状态归宿主：`{ loaded, load }` 由宿主持有（库不猜 catalog、不藏第二个状态面）。本文件只读索引、
// 只调 `load(names)`，因此同一个名字被搜到两次不会重复计数（宿主的是 `Set`）。
//
// `replay` 逐字留在命中项的元数据里（装载不丢字段，resume 还要读它）。

/** `tool_search` 的声明：宿主把它作为一个 direct 工具挂进场景面。 */
export const TOOL_SEARCH_DEFINITION = Object.freeze({
  name: "tool_search",
  exposure: "direct",
  replay: "safe",
  description: "Search the tools that are available in this scene but not yet declared, and load the ones that fit. "
    + "Call it when the tool you need is missing from the current list; the loaded tools appear in the next round.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words describing the capability you need (e.g. \"sql query database\")." },
      limit: { type: "number", description: "Maximum tools to load (default 8, cap 20)." },
    },
    required: ["query"],
  },
});

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;

/**
 * 词项化：统一小写、按非字母数字切词（下划线/连字符/驼峰都算分隔符），丢掉长度 < 2 的碎词。
 * @param {unknown} value
 * @returns {string[]}
 */
function tokenize(value) {
  if (typeof value !== "string") return [];
  const spaced = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u);
  return spaced.filter((term) => term.length >= 2);
}

/**
 * 紧凑签名：必填字段名列表（+ 有可选字段时点一下数量），不带类型——给模型看的是「要填什么」。
 * @param {any} definition
 * @returns {string}
 */
export function compactSignature(definition) {
  const schema = definition?.inputSchema ?? definition?.input_schema;
  const properties = schema?.properties ?? {};
  const required = Array.isArray(schema?.required) ? schema.required.filter((key) => typeof key === "string") : [];
  const optionalCount = Object.keys(properties).filter((key) => !required.includes(key)).length;
  const parts = required.map((key) => `${key}: ${properties[key]?.type ?? "any"}`);
  if (optionalCount > 0) parts.push(`(+${optionalCount} optional)`);
  return parts.length === 0 ? "(no arguments)" : `(${parts.join(", ")})`;
}

/**
 * @param {any} definition
 * @returns {{ name: string, description: string, signature: string, scene: string|undefined, replay: string|undefined }}
 */
function toHit(definition) {
  return {
    name: String(definition?.name ?? ""),
    description: typeof definition?.description === "string" ? definition.description : "",
    signature: compactSignature(definition),
    scene: typeof definition?.scene === "string" ? definition.scene : undefined,
    replay: definition?.replay,
  };
}

/**
 * 在 deferred 索引里做词项匹配。返回**全部**命中（按分数降序、同分按名字字典序），由调用方裁 limit。
 * @param {any[]} deferred
 * @param {string} query
 * @returns {Array<{ definition: any, hit: ReturnType<typeof toHit>, score: number }>}
 */
export function searchDeferred(deferred, query) {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || !Array.isArray(deferred)) return [];
  const scored = [];
  for (const definition of deferred) {
    const nameTerms = new Set(tokenize(definition?.name));
    const descriptionTerms = tokenize(definition?.description);
    let score = 0;
    for (const term of terms) {
      // 名字命中 = 强信号（4 分/词项，命中一次即算）；描述命中是弱信号（1 分/次，累加）。
      if (nameTerms.has(term) || String(definition?.name ?? "").toLowerCase().includes(term)) score += 4;
      else {
        const inDescription = descriptionTerms.filter((term2) => term2 === term || term2.includes(term)).length;
        if (inDescription > 0) score += inDescription;
      }
    }
    if (score > 0) scored.push({ definition, hit: toHit(definition), score });
  }
  scored.sort((left, right) => right.score - left.score || left.hit.name.localeCompare(right.hit.name));
  return scored;
}

/**
 * 造一个 `tool_search` 工具 part（`{ definitions, executeTool }`，可直接交给 `assembleToolSurface`）。
 *
 * @param {{
 *   getDeferred: () => any[],
 *   getLoaded: () => string[] | Set<string>,
 *   load: (names: string[]) => void,
 * }} state 装载状态由宿主持有：`getDeferred()` 给未装载的 deferred 元数据，`load(names)` 标为已装载。
 * @returns {{ definitions: any[], executeTool: (name: string, input: any, context?: any) => Promise<any> }}
 */
export function createToolSearchTool(state) {
  const getDeferred = typeof state?.getDeferred === "function" ? state.getDeferred : () => [];
  const getLoaded = typeof state?.getLoaded === "function" ? state.getLoaded : () => [];
  const load = typeof state?.load === "function" ? state.load : () => {};

  const loadedNames = () => {
    const value = getLoaded();
    if (value instanceof Set) return [...value];
    return Array.isArray(value) ? value.filter((name) => typeof name === "string") : [];
  };
  // 可搜索的场景 id：deferred 条目自带的 `scene`（没有就明说「只有一个未标注的场景」，不静默）。
  const sceneIds = () => [...new Set(getDeferred()
    .map((definition) => (typeof definition?.scene === "string" ? definition.scene : undefined))
    .filter((scene) => scene !== undefined))];

  async function executeTool(/** @type {string} */ name, /** @type {any} */ input) {
    if (name !== TOOL_SEARCH_DEFINITION.name) return `Unknown tool: ${name}`;
    const query = typeof input?.query === "string" ? input.query : "";
    if (tokenize(query).length === 0) {
      return {
        content: "tool_search needs a non-empty `query` (words describing the capability you need). Nothing was loaded.",
        details: { query, matched: [], loaded: [], scenes: sceneIds() },
      };
    }
    const requested = Number.isSafeInteger(input?.limit) && /** @type {number} */ (input.limit) > 0
      ? Math.min(MAX_LIMIT, Math.max(1, /** @type {number} */ (input.limit)))
      : DEFAULT_LIMIT;
    const scored = searchDeferred(getDeferred(), query);
    const scenes = sceneIds();
    if (scored.length === 0) {
      // 一个都没命中：**明确说没有**，并把可搜索的场景 id 摆出来（不静默返回空清单）。
      return {
        content: `No tool matched "${query}". Nothing was loaded.`
          + ` Searchable scene ids: ${scenes.length > 0 ? scenes.join(", ") : "(none declared)"}.`
          + " Try a different wording, or check that the scene you expect is registered.",
        details: { query, matched: [], loaded: [], scenes, total: 0 },
      };
    }
    const taken = scored.slice(0, requested);
    const names = [...new Set(taken.map((entry) => entry.hit.name))];
    const already = new Set(loadedNames());
    // 装载：交给宿主（它的是 `Set` ⇒ 重复命中同一名字不会重复计数）。这里只报「这次新装了几个」。
    load(names);
    const fresh = names.filter((toolName) => !already.has(toolName));
    const lines = taken.map((entry) => `- ${entry.hit.name} — ${entry.hit.description} ${entry.hit.signature}`
      + `${entry.hit.scene === undefined ? "" : ` [scene: ${entry.hit.scene}]`}`
      + `${already.has(entry.hit.name) ? " [already loaded]" : ""}`);
    return {
      content: `Loaded ${names.length} tool(s) matching "${query}"`
        + ` (${fresh.length} newly, ${names.length - fresh.length} already declared).`
        + ` They are declared from the next round onward.\n${lines.join("\n")}`
        + (scored.length > taken.length ? `\n(${scored.length - taken.length} more matched but were not loaded; narrow the query or raise limit.)` : ""),
      details: {
        query,
        matched: taken.map((entry) => entry.hit),
        names,
        loaded: names,
        newlyLoaded: fresh,
        scenes,
        total: scored.length,
        limit: requested,
      },
    };
  }

  return { definitions: [TOOL_SEARCH_DEFINITION], executeTool };
}
