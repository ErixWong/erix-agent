// @ts-check
// issue #1099：`scene_tools`——**按场景 id 展开** deferred 工具的装载入口（取代旧的关键词搜索式装载入口）。
//
// 为什么不再搜索（issue #1099 的动机）：真机实测里某个 deferred 工具的描述是中文，模型用英文查
// `standard deviation` 只命中 1 个工具、白跑一轮。而**目录段里本来就有每个场景的 id + 摘要** ⇒ id 就是句柄、
// 摘要就是索引。于是本工具做的是**按 id 精确取整场景**，不做子集选择、不分词、不打分、不召回：给一个（或几个）
// 场景 id，就把该场景**全部** deferred 工具标为已装载，装配器（`assembleToolSurface({ parts, loaded })`）在
// **下一轮**把它们的 schema 放进声明集（同一轮内的多个 `tool_use` 对着同一份声明，这是请求形状的结构性限制）。
//
// 五条语义（缺一条不算做完，逐条对应下面代码）：
//   1. **按 id 展开整个场景**：命中场景就装它的全部 deferred 工具，不做子集；
//   2. **未知 id ⇒ 明确报错并列出可装载的场景 id**（不静默返回空清单）；
//   3. **一次装载总量上界 40 个工具**；单个场景自身 > 40 ⇒ 报「场景太大，请拆细」；
//   4. **幂等**：已装载的不重复计数（用 `getLoaded` 区分 already/new），结果里标 `already`；
//   5. **装载与显示分离**：显示可截断（总长 8000 字符），但**装载是完整的**；截断时明确写「已装载全部 N 个，
//      这里只列出前 M 个」。
//
// 状态归宿主（与旧的搜索式装载入口同源）：`{ getDeferredByScene, getLoaded, load }` 由宿主持有，库不猜 catalog、
// 不藏第二个状态面。`getDeferredByScene()` 给 `Map<sceneId, definition[]>`（含 deferred 工具的场景，值为该场景
// 全部 deferred 定义）；本文件只读它、只调 `load(names)`，因此同一名字被装载两次不会重复计数（宿主是 `Set`）。

import { createScene } from "./scene.js";

// 一次装载总量上界与单场景太大阈值（issue #1099 语义 3）：同一个数 40——既当「一次最多装载」，也当
// 「单场景多大就该拆」的阈值，模型只需记一个数。显示总长上界 8000（语义 5），装载不受它约束。
const TOTAL_LOAD_LIMIT = 40;
const CONTENT_MAX_LENGTH = 8000;
/** header 里场景 id 列表的字符预算（无界会让显示上限被撑破：`shownCount === 0` 时已无行可删）。 */
const HEADER_IDS_MAX_LENGTH = 300;

/**
 * 紧凑签名：必填字段名列表（+ 有可选字段时点一下数量），不带类型——给模型看的是「要填什么」。
 * （从旧的搜索式工具模块迁来，逻辑逐字不变；旧模块随之删除。）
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

/** 单行化：把描述里的换行/连续空白收成单个空格，保证「一工具一行」不被破坏。 */
function oneLine(/** @type {string} */ text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * `scene_tools` 的声明：宿主把它作为一个 direct 工具挂进场景面。
 * `scene` 属性**不写 `type`**：入参既接受单个字符串、也接受字符串数组；库内 registry 的属性校验按单一
 * `type` 判（见 `registry.js`），标了 `type: "string"` 会把数组入参在校验层挡掉，故留空由本工具自己归一。
 */
export const SCENE_TOOLS_DEFINITION = Object.freeze({
  name: "scene_tools",
  exposure: "direct",
  replay: "safe",
  description: "Load ALL tools of one or more scenes by their scene id, and declare them from the next round on. "
    + "This returns the whole scene, not a searched subset — give the scene id(s) you saw in the scene catalog "
    + "section of the system prompt. If you don't know the id, read that catalog first; do not guess.",
  inputSchema: {
    type: "object",
    properties: {
      scene: {
        description: "A scene id (string), or an array of scene ids, to load in full — e.g. \"stats\" or "
          + "[\"stats\", \"strings\"]. The loadable ids are listed in the scene catalog in the system prompt.",
        // 真机实测（#1099 收尾）：没有 `type` 时模型会把数组序列化成字符串再传。
        anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
      },
    },
    required: ["scene"],
  },
});

/**
 * 把入参 `scene`（`string` | `string[]`）归一为**去重、保序**的 id 数组（非字符串项丢弃、空白 trim）。
 * @param {any} scene
 * @returns {string[]}
 */
/**
 * 场景 id 列表的**有界**渲染（与 `scene-catalog.js` 同一口径）：超出预算的尾部收成 `… (+N more)`。
 * 无界会让 header 把 8000 字符的显示上限撑破——截断循环在 `shownCount === 0` 时已经无行可删。
 * @param {readonly string[]} ids
 * @param {number} budget
 */
function boundedIdList(/** @type {readonly string[]} */ ids, /** @type {number} */ budget) {
  let text = "";
  for (let index = 0; index < ids.length; index += 1) {
    const next = text === "" ? ids[index] : `${text}, ${ids[index]}`;
    const remaining = ids.length - index - 1;
    const tail = remaining > 0 ? `, … (+${remaining} more)` : "";
    if ((next + tail).length > budget) {
      return text === "" ? `… (+${ids.length} more)` : `${text}, … (+${ids.length - index} more)`;
    }
    text = next;
  }
  return text;
}

function normalizeIds(scene, available) {
  // 真机实测（#1099 收尾）：模型会把数组**序列化成字符串**再传（`'["stats", "strings"]'`），
  // 于是它被当成一个不存在的场景 id，白烧两轮。这里容错一次：字符串看起来是 JSON 数组就解析。
  // ⚠ 但**精确命中优先**：如果这个字符串本身就是一个已注册的场景 id（id 可以是任意非空单行字符串，
  // 包括 `["x"]` 这种形状），就不解析——否则合法 id 会被误拆成数组。
  let source = scene;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!available.has(trimmed) && trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) source = parsed;
      } catch {
        // 不是合法 JSON：按原来的字符串处理（当作一个 id），由未知 id 分支报错。
      }
    }
  }
  const raw = Array.isArray(source) ? source : (typeof source === "string" ? [source] : []);
  /** @type {string[]} */
  const ids = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id !== "" && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * 造一个 `scene_tools` 场景（`createScene` 产出，可直接 `store.register`）。
 * @param {{
 *   getDeferredByScene: () => Map<string, any[]> | Record<string, any[]>,
 *   getLoaded: () => string[] | Set<string> | { has: (name: string) => boolean },
 *   load: (names: string[]) => void,
 * }} state 装载状态由宿主持有：`getDeferredByScene()` 给「场景 id → 该场景全部 deferred 定义」，
 *   `getLoaded()` 给已装载名字集合，`load(names)` 标为已装载。
 * @returns {{ id: string, summary: string, definitions: any[], executeTool: (firstArg: any, positionalInput?: any, positionalContext?: any) => Promise<any> }}
 */
export function createSceneToolsTool(state) {
  const getDeferredByScene = typeof state?.getDeferredByScene === "function" ? state.getDeferredByScene : () => new Map();
  const getLoaded = typeof state?.getLoaded === "function" ? state.getLoaded : () => [];
  const load = typeof state?.load === "function" ? state.load : () => {};

  /** 已装载判定函数（装载发生在 run 中途，宿主集是活的；这里只为**本次调用**取一次快照口径的判定）。 */
  function makeLoadedCheck() {
    const value = getLoaded();
    if (value instanceof Set) return (/** @type {string} */ name) => value.has(name);
    if (Array.isArray(value)) {
      const set = new Set(value.filter((name) => typeof name === "string"));
      return (/** @type {string} */ name) => set.has(name);
    }
    if (value && typeof value.has === "function") return (/** @type {string} */ name) => value.has(name) === true;
    return () => false;
  }

  /** 把 `getDeferredByScene()` 的返回（Map 或普通对象）统一成 Map。 */
  function sceneMap() {
    const raw = getDeferredByScene();
    if (raw instanceof Map) return raw;
    const map = new Map();
    if (raw && typeof raw === "object") {
      for (const [id, defs] of Object.entries(raw)) map.set(id, Array.isArray(defs) ? defs : []);
    }
    return map;
  }

  async function loadScenes(/** @type {any} */ input) {
    const map = sceneMap();
    const available = [...map.keys()];
    const availableList = available.length > 0 ? available.join(", ") : "(none registered with deferred tools)";
    const ids = normalizeIds(input?.scene, new Set(available));

    // 没给可解析的 scene：明确说要 scene，并摆出可用 id（不静默）。
    if (ids.length === 0) {
      return {
        content: "scene_tools needs a `scene`: one scene id, or an array of scene ids. Nothing was loaded. "
          + `Loadable scene ids: ${availableList}.`,
        details: { loaded: [], already: [], unknown: [] },
      };
    }

    // 语义 2：未知 id ⇒ 明确报错并列出可装载的场景 id（整次不装载，避免半装状态让模型误判）。
    const unknown = ids.filter((id) => !map.has(id));
    if (unknown.length > 0) {
      return {
        content: `Unknown scene id: ${unknown.join(", ")}. Nothing was loaded. `
          + `Loadable scene ids: ${availableList}. Check the scene catalog in the system prompt.`,
        details: { loaded: [], already: [], unknown },
      };
    }

    // 语义 3（上半）：单场景自身 > 40 ⇒ 报「场景太大，请拆细」。
    for (const id of ids) {
      const defs = map.get(id) ?? [];
      if (defs.length > TOTAL_LOAD_LIMIT) {
        return {
          content: `Scene "${id}" is too large: it has ${defs.length} deferred tools, over the limit of ${TOTAL_LOAD_LIMIT}. `
            + "场景太大，请拆细（split this scene into smaller scenes）. Nothing was loaded.",
          details: { loaded: [], already: [], unknown: [] },
        };
      }
    }

    // 语义 1：整场景展开——按请求场景顺序收集全部工具，跨场景**按名去重**（先到者保留，合并去重）。
    /** @type {Array<{ scene: string, name: string, definition: any }>} */
    const ordered = [];
    const seenNames = new Set();
    for (const id of ids) {
      for (const definition of map.get(id) ?? []) {
        const name = String(definition?.name ?? "");
        if (name === "" || seenNames.has(name)) continue;
        seenNames.add(name);
        ordered.push({ scene: id, name, definition });
      }
    }

    // 语义 4（幂等）：先用**装载前**的快照把工具分成 already / new；已装载的不重复计数。
    const wasLoaded = makeLoadedCheck();
    const alreadyNames = ordered.filter((entry) => wasLoaded(entry.name)).map((entry) => entry.name);
    const newEntries = ordered.filter((entry) => !wasLoaded(entry.name));
    const newNames = newEntries.map((entry) => entry.name);

    // 语义 3（下半）：一次装载总量上界 40（只数**新增**——已装载的不计入，兑现幂等）。
    if (newNames.length > TOTAL_LOAD_LIMIT) {
      return {
        content: `Loading ${ids.join(", ")} would add ${newNames.length} new tools at once, over the limit of `
          + `${TOTAL_LOAD_LIMIT}. 一次装载总量超过 ${TOTAL_LOAD_LIMIT} 个，请减少场景或拆细场景. Nothing was loaded.`,
        details: { loaded: [], already: [], unknown: [] },
      };
    }

    // **装载是完整的**：无论下面显示是否截断，新增的全部标为已装载（幂等：宿主 Set 不重复计数）。
    load(newNames);

    const header = `Loaded ${newNames.length} tool(s) from scene(s): ${boundedIdList(ids, HEADER_IDS_MAX_LENGTH)}`
      + (alreadyNames.length > 0 ? ` (${alreadyNames.length} were already declared).` : ".")
      + " They are declared from the next round onward.";

    // 语义 5：显示总长上界 8000，裁剪以「整条工具行」为单位；装载不受此约束。截断时显式标注。
    const totalTools = ordered.length;
    let shownCount = totalTools;
    /** @type {string} */
    let content;
    for (;;) {
      /** @type {string[]} */
      const lines = [];
      /** @type {string | null} */
      let currentScene = null;
      let shown = 0;
      for (const entry of ordered) {
        if (shown >= shownCount) break;
        if (entry.scene !== currentScene) {
          currentScene = entry.scene;
          lines.push(`[${currentScene}]`);
        }
        const already = alreadyNames.includes(entry.name) ? " [already loaded]" : "";
        lines.push(`- ${entry.name} — ${oneLine(entry.definition?.description)} ${compactSignature(entry.definition)}${already}`);
        shown += 1;
      }
      const truncationNote = shownCount < totalTools
        ? `\n(已装载全部 ${totalTools} 个，这里只列出前 ${shownCount} 个 / loaded all ${totalTools}, listing only the first ${shownCount}.)`
        : "";
      const candidate = header + (lines.length > 0 ? `\n${lines.join("\n")}` : "") + truncationNote;
      if (candidate.length <= CONTENT_MAX_LENGTH || shownCount === 0) {
        content = candidate;
        break;
      }
      shownCount -= 1;
    }

    return {
      content,
      details: {
        loaded: newNames,
        already: alreadyNames,
        unknown: [],
      },
    };
  }

  return createScene({
    id: "scene_tools",
    summary: "按场景 id 展开并装载该场景全部工具（下一轮生效）",
    tools: [{ ...SCENE_TOOLS_DEFINITION, execute: (input) => loadScenes(input) }],
  });
}
