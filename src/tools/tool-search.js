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

import { createScene } from "./scene.js";

// issue #1091（F2）：`tool_search` 是直接吐给模型的 direct 工具，它的输出不走通用输出卫生（那条只在
// `outputHygieneEnabled` 时生效），所以自带三道上界：query 输入上界、单条描述上界、整段输出总长上界。
// 声明必须早于 `TOOL_SEARCH_DEFINITION`（schema 里的 `maxLength` 在模块求值时引用 `QUERY_MAX_LENGTH`）。
const QUERY_MAX_LENGTH = 500;
const DESCRIPTION_MAX_LENGTH = 160;
const CONTENT_MAX_LENGTH = 6000;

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
      query: {
        type: "string",
        maxLength: QUERY_MAX_LENGTH,
        description: "Words describing the capability you need (e.g. \"sql query database\"). Only the first " + QUERY_MAX_LENGTH + " characters are used.",
      },
      limit: { type: "number", description: "Maximum tools to load (default 8, cap 20)." },
    },
    required: ["query"],
  },
});

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 20;

/** 描述截断：超过 160 字符留前 160 并以省略号收尾（单条命中的显示宽度上界）。 */
function truncateDescription(/** @type {string} */ text) {
  return text.length <= DESCRIPTION_MAX_LENGTH ? text : `${text.slice(0, DESCRIPTION_MAX_LENGTH)}…`;
}

/**
 * 场景 id 列表的**有界**渲染（issue #1091 二轮评审）：无命中分支把场景 id 直接 `join` 进正文，
 * 场景多/名字长时正文会越过 `CONTENT_MAX_LENGTH`，而那条分支不走逐条裁切循环。
 * 超出预算的尾部收成 `… (+N more)`，保证任何输入下正文都有上界。
 * @param {readonly string[]} scenes
 * @param {number} budget 字符预算（含省略尾注）
 */
function boundedSceneList(/** @type {readonly string[]} */ scenes, /** @type {number} */ budget) {
  if (scenes.length === 0) return "(none declared)";
  let text = "";
  for (let index = 0; index < scenes.length; index += 1) {
    const next = text === "" ? scenes[index] : `${text}, ${scenes[index]}`;
    const remaining = scenes.length - index - 1;
    const tail = remaining > 0 ? `, … (+${remaining} more)` : "";
    if ((next + tail).length > budget) {
      return text === "" ? `… (+${scenes.length} more)` : `${text}, … (+${scenes.length - index} more)`;
    }
    text = next;
  }
  return text;
}

/**
 * 词项化：统一小写、按非字母数字切词（下划线/连字符/驼峰都算分隔符），丢掉长度 < 2 的碎词。
 * **例外（issue #1091 F3）**：单个 CJK 字符（`库` / `表` 这类单字查询）是合法词项，不能被长度 < 2 丢弃；
 * 非 CJK 仍要求长度 ≥ 2。本函数判**单个切出的词项**是否保留（issue #1093 F1：JSDoc 曾误写成 `value`/`string[]`，落后于实现）。
 * @param {string} term 切词后的单个词项
 * @returns {boolean} 是否保留该词项
 */
function isKeepableTerm(/** @type {string} */ term) {
  return term.length >= 2 || /^[\u4e00-\u9fff]$/.test(term);
}

function tokenize(value) {
  if (typeof value !== "string") return [];
  const spaced = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u);
  return spaced.filter(isKeepableTerm);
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
    description: truncateDescription(typeof definition?.description === "string" ? definition.description : ""),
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

  async function searchAndLoad(/** @type {any} */ input) {
    const rawQuery = typeof input?.query === "string" ? input.query : "";
    // issue #1091（F2）：query 自身的上界——超长只取前 `QUERY_MAX_LENGTH` 字符，并在结果里说明被截断
    // （不报错：模型仍拿到能用的那一段）。整段匹配都用截断后的 query。
    const queryTruncated = rawQuery.length > QUERY_MAX_LENGTH;
    const query = queryTruncated ? rawQuery.slice(0, QUERY_MAX_LENGTH) : rawQuery;
    const truncationNote = queryTruncated
      ? `Note: the query was too long and was truncated to its first ${QUERY_MAX_LENGTH} characters.\n`
      : "";
    if (tokenize(query).length === 0) {
      return {
        content: `${truncationNote}tool_search needs a non-empty \`query\` (words describing the capability you need). Nothing was loaded.`,
        details: { query, matched: [], loaded: [], scenes: sceneIds(), queryTruncated },
      };
    }
    const requested = Number.isSafeInteger(input?.limit) && /** @type {number} */ (input.limit) > 0
      ? Math.min(MAX_LIMIT, Math.max(1, /** @type {number} */ (input.limit)))
      : DEFAULT_LIMIT;
    const scored = searchDeferred(getDeferred(), query);
    const scenes = sceneIds();
    if (scored.length === 0) {
      // 一个都没命中：**明确说没有**，并把可搜索的场景 id 摆出来（不静默返回空清单）。
      // 场景列表本身也走有界渲染：这条分支不经过下面的逐条裁切循环（issue #1091 二轮评审）。
      return {
        content: `${truncationNote}No tool matched "${query}". Nothing was loaded.`
          + ` Searchable scene ids: ${boundedSceneList(scenes, CONTENT_MAX_LENGTH - 400)}.`
          + " Try a different wording, or check that the scene you expect is registered.",
        details: { query, matched: [], loaded: [], scenes, total: 0, queryTruncated },
      };
    }
    const taken = scored.slice(0, requested);
    const already = new Set(loadedNames());
    // 整条命中的显示行（描述已在 `toHit` 里截到 160 字符）。
    const lineOf = (/** @type {any} */ entry) => `- ${entry.hit.name} — ${entry.hit.description} ${entry.hit.signature}`
      + `${entry.hit.scene === undefined ? "" : ` [scene: ${entry.hit.scene}]`}`
      + `${already.has(entry.hit.name) ? " [already loaded]" : ""}`;
    // issue #1091（F2）：**整段输出的总长上界**（6000），裁剪以「整条命中」为单位——装不下的整条
    // 不显示、也**不计入装载**（否则模型看不见它、却以为它可用）。从全部 taken 起逐条往回收，直到
    // （头部 + 列出的行 + 尾部说明）落在上界内；头部里的 query 已截到 500，头部/尾部长有界，循环必收敛。
    let shownCount = taken.length;
    /** @type {string} */ let content;
    /** @type {string[]} */ let names;
    /** @type {string[]} */ let fresh;
    for (;;) {
      const shownEntries = taken.slice(0, shownCount);
      names = [...new Set(shownEntries.map((entry) => entry.hit.name))];
      fresh = names.filter((toolName) => !already.has(toolName));
      const header = `Loaded ${names.length} tool(s) matching "${query}"`
        + ` (${fresh.length} newly, ${names.length - fresh.length} already declared).`
        + " They are declared from the next round onward.";
      const notes = [];
      // 两类“没列出来”分开记账：超出 limit 的（本次不装）vs 被总长裁掉的（也不装）。
      if (scored.length > taken.length) {
        notes.push(`(${scored.length - taken.length} more matched but were not loaded; narrow the query or raise limit.)`);
      }
      if (taken.length > shownCount) {
        notes.push(`(${taken.length - shownCount} more matched but were not shown; narrow the query.)`);
      }
      const candidate = truncationNote + header
        + (shownEntries.length > 0 ? `\n${shownEntries.map(lineOf).join("\n")}` : "")
        + (notes.length > 0 ? `\n${notes.join("\n")}` : "");
      if (candidate.length <= CONTENT_MAX_LENGTH || shownCount === 0) {
        content = candidate;
        break;
      }
      shownCount -= 1;
    }
    // 装载只发「真的列出来的」那批（宿主的是 `Set` ⇒ 重复命中不重复计数）；被长度裁掉的不进装载集。
    load(names);
    return {
      content,
      details: {
        query,
        queryTruncated,
        matched: taken.slice(0, shownCount).map((entry) => entry.hit),
        names,
        loaded: names,
        newlyLoaded: fresh,
        scenes,
        total: scored.length,
        limit: requested,
        shown: shownCount,
        contentLength: content.length,
      },
    };
  }

  // issue #1097（M2）：直接返回**场景**形状（`createScene` 产出 `{ id, summary, definitions, executeTool }`）。
  // 这使得宿主（CLI/REPL）能把 `tool_search` 直接 `store.register(...)` 而不需要任何适配器；
  // 同时它仍是一个 `{ definitions, executeTool }` 的 part——`assembleToolSurface` 当匿名 part 拼它照旧能装。
  return createScene({
    id: "tool_search",
    summary: "搜索尚未声明给你的工具并装载（下一轮生效）",
    tools: [{ ...TOOL_SEARCH_DEFINITION, execute: (input) => searchAndLoad(input) }],
  });
}
