// @ts-check
// issue #1093（M1）：**通用场景工厂**。把「一组同场景的工具」收成一个 `{ id, summary, definitions, executeTool }`。
//
// 这是全库**唯一**的「按名分发」处：过去每个工厂各写一份 `executeTool(firstArg, positionalInput,
// positionalContext)` 双形态适配器（file-tools / notes / recall / recall-ask），它们除了场景名之外逐字
// 雷同——纯重复。收成一个之后，各工厂收缩成「产出已绑定工具」的构建器：把每个工具的构造期依赖
// （`cwd` / `notesDir` / `readLedgerRows`…）**闭包在自己的 `execute` 里**，绝不进 `createScene` 签名。
//
// 契约：
//   createScene({ id, summary, tools: [{ name, description, inputSchema, exposure?, replay?, execute(input, ctx) }] })
//     → { id, summary, definitions, executeTool }
//   · `execute` 必须是函数：缺了**当场 `TypeError`**（不静默降级成「声明了但跑不了」）；
//   · 场景内工具名**唯一**；`exposure` 只认 `direct`/`deferred`；`replay` 只认 `safe`/`unsafe`
//     （`undefined` 合法，装配器按 direct 处理并留痕，见 surface.js）；
//   · `definitions` 逐字保留工具条目的**除 `execute` 外**的全部字段（含原始键顺序），只剥掉 `execute`
//     ——迁移旧工厂时**不改**定义本身，于是声明集（golden）逐字不变；
//   · `executeTool(name, input, context)`：也接受结构化单对象 `{ id, name, input, context, signal }`
//     （兼容 runToolLoop / 既有直连调用方），未知名字**抛错**且消息里带场景 id。
//
// 工具入参**不统一**：每个工具自己的 `inputSchema` + `description` 就是它的用法说明，本工厂不做入参归一。

/**
 * 结构化单对象调用形态：`{ name, input?, context?, id?, signal? }`（带字符串 `name`）。
 * @param {any} firstArg
 * @returns {boolean}
 */
function isStructuredCall(firstArg) {
  return Boolean(firstArg)
    && typeof firstArg === "object"
    && !Array.isArray(firstArg)
    && typeof firstArg.name === "string";
}

/**
 * 造一个场景：校验工具条目 → 产出逐字保留的 `definitions` → 单一按名分发（位置 + 结构化两形态）。
 * @param {{ id?: string, summary?: string, tools?: Array<Record<string, any>>, internalInputFields?: Set<string> | string[] }} [config] 校验在函数体内做（缺字段抛 TypeError），故这里收宽松形状。
 *   `internalInputFields`（issue #1343 评审）：本场景在校验前会往 input 里注入、不属于模型可传字段的键名
 *   （如 notes 的 `__erix`）。`assembleToolSurface` 会把这份声明**按工具**记进共享 registry 的豁免名单。
 *   （只接受 `Set` 或数组；其它形状按空集处理。）
 * @returns {{ id: string, summary: string, definitions: any[], executeTool: (firstArg: any, positionalInput?: any, positionalContext?: any) => Promise<any> }}
 */
export function createScene({ id, summary, tools, internalInputFields } = {}) {
  if (typeof id !== "string" || id.length === 0) {
    throw new TypeError("createScene 需要非空字符串 id");
  }
  // issue #1093 F5：id 会逐字进目录段的“每行一条”渲染，含换行会破坏行结构——早失败（渲染层另有兼底）。
  if (/[\r\n]/u.test(id)) {
    throw new TypeError("createScene 的 id 不得含换行（\\n / \\r）：目录段每场景一行，id 必须单行");
  }
  if (typeof summary !== "string" || summary.length === 0) {
    throw new TypeError(`createScene 需要非空字符串 summary（场景 ${id}）`);
  }
  if (!Array.isArray(tools)) {
    throw new TypeError(`createScene.tools 必须是数组（场景 ${id}）`);
  }

  /** @type {any[]} */
  const definitions = [];
  /** @type {Map<string, (input: any, context: any) => any>} */
  const executors = new Map();
  const seen = new Set();
  /** 工具名的声明顺序；裸 input 形态（单工具场景）靠它定位唯一工具。 */
  /** @type {string[]} */
  const toolNames = [];

  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      throw new TypeError(`场景 ${id} 的每个工具条目必须是对象`);
    }
    const name = tool.name;
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError(`场景 ${id} 的工具缺少非空字符串 name`);
    }
    if (typeof tool.execute !== "function") {
      throw new TypeError(`场景 ${id} 工具 ${name} 缺少 execute：必须是函数`);
    }
    if (tool.exposure !== undefined && tool.exposure !== "direct" && tool.exposure !== "deferred") {
      throw new TypeError(
        `场景 ${id} 工具 ${name} 的 exposure 只认 "direct" / "deferred"，收到 ${JSON.stringify(tool.exposure)}`,
      );
    }
    if (tool.replay !== undefined && tool.replay !== "safe" && tool.replay !== "unsafe") {
      throw new TypeError(
        `场景 ${id} 工具 ${name} 的 replay 只认 "safe" / "unsafe"，收到 ${JSON.stringify(tool.replay)}`,
      );
    }
    if (seen.has(name)) {
      throw new Error(`场景 ${id} 内工具名重复：${name}`);
    }
    seen.add(name);
    toolNames.push(name);
    // 逐字保留定义（含键顺序），只剥掉 execute——这是「golden 逐字不变」的根据。
    const { execute, ...definition } = tool;
    definitions.push(definition);
    executors.set(name, execute);
  }

  /**
   * 唯一分发处。三种入口（与迁移前的 recall/recall-ask 逐字对齐，issue #1093 F2 找回裸 input）：
   *   ① 结构化 `{ id, name, input, context, signal }`（runToolLoop / 直连宿主）：`id`→`context.toolUseId`、
   *     顶层 `signal`→`context.signal`（缺省不注入）；
   *   ② 位置形态 `(name, input, context)`（装配器唯一调用的形态，首参是工具名字符串）；
   *   ③ 裸 input（既有直接传 input 对象的调用方，首参是非结构化对象/标量/undefined/null）：
   *     场景**只有一个**工具时 ⇒ 无歧义地当成该工具的 `input`（`?? {}` 与 origin/main 口径一致），
   *     `undefined`/`null` 首参落到 `input = {}`；场景有**多个**工具时不猜目标 ⇒ `TypeError`。
   * @param {any} firstArg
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
    } else if (typeof firstArg === "string") {
      name = firstArg;
      input = positionalInput;
      context = positionalContext;
    } else {
      // ③ 裸 input：只有单工具场景能无歧义归到唯一工具；多工具场景必须给工具名（不猜）。
      if (toolNames.length !== 1) {
        throw new TypeError(
          `场景 ${id} 有 ${toolNames.length} 个工具，裸 input 调用无法确定目标工具：多工具场景必须给工具名`,
        );
      }
      name = toolNames[0];
      input = firstArg ?? {};
      context = {};
    }
    const execute = executors.get(name);
    if (execute === undefined) {
      throw new Error(`未知工具：${String(name)}（场景 ${id}）`);
    }
    return execute(input, context);
  }

  // issue #1343 评审：内部注入字段名单只在**非空**时附到返回对象上，不扰动未声明它的场景的形状（golden 逐字不变）。
  const internal = internalInputFields instanceof Set
    ? [...internalInputFields]
    : Array.isArray(internalInputFields) ? [...internalInputFields] : [];
  return {
    id,
    summary,
    definitions,
    executeTool,
    ...(internal.length > 0 ? { internalInputFields: internal } : {}),
  };
}
