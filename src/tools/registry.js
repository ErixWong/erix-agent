import { KitError } from "../providers/errors.js";

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

/** 共用的空豁免集（避免每轮 `executeTool` 都为无豁免的工具新建一个 Set）。 */
const EMPTY_INTERNAL = new Set();

function clone(value) {
  return structuredClone(value);
}

function normalizeSchema(schema) {
  const result = clone(schema);
  if (result.inputSchema === undefined && result.input_schema !== undefined) {
    result.inputSchema = result.input_schema;
    delete result.input_schema;
  }
  return result;
}

function isType(value, type) {
  if (type === undefined) return true;
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return typeof value === type;
}

function validationError(schema, input, { internalInputFields } = {}) {
  const inputSchema = schema?.inputSchema ?? {};
  if (inputSchema.type && !isType(input, inputSchema.type)) {
    return `Tool ${schema.name} input must be of type ${inputSchema.type}`;
  }

  const value = inputSchema.type === "object" && input && typeof input === "object"
    ? input
    : input;
  for (const required of inputSchema.required ?? []) {
    if (value === null || typeof value !== "object" || !hasOwn(value, required)
      || value[required] === undefined) {
      return `Tool ${schema.name} input is missing required field "${required}"`;
    }
  }

  if (value === null || typeof value !== "object") return null;
  for (const [name, propertySchema] of Object.entries(inputSchema.properties ?? {})) {
    if (!hasOwn(value, name) || value[name] === undefined) continue;
    const property = value[name];
    if (!isType(property, propertySchema?.type)) {
      return `Tool ${schema.name} field "${name}" must be of type ${propertySchema.type}`;
    }
    if (Number.isFinite(propertySchema?.maxLength)
      && typeof property === "string"
      && property.length > propertySchema.maxLength) {
      return `Tool ${schema.name} field "${name}" exceeds maxLength ${propertySchema.maxLength}`;
    }
    // issue #1343 评审：数值字段要按 schema 的 `minimum`/`maximum` 拒绝越界值（与 maxLength 同形）：
    // 下限拦 `timeoutMs:0`/负数被静默回落；上限拦过大的正整数（如超过 Node 定时器上限 2^31-1ms
    // 会被 execFile 截成 1ms 导致秒超时）。
    if (Number.isFinite(propertySchema?.minimum)
      && typeof property === "number"
      && property < propertySchema.minimum) {
      return `Tool ${schema.name} field "${name}" is below minimum ${propertySchema.minimum}`;
    }
    if (Number.isFinite(propertySchema?.maximum)
      && typeof property === "number"
      && property > propertySchema.maximum) {
      return `Tool ${schema.name} field "${name}" exceeds maximum ${propertySchema.maximum}`;
    }
  }
  // issue #1343：schema 声明 `additionalProperties: false` 时必须真拒——否则模型传错的多余键
  // 会被伪装成有效配置静默吞掉（实测 69 次 exec 带 `timeout` 全被忽略）。只看 `value` 的自有可枚举键：
  // `value` 非对象的情况上面已 `return null`，这里必是对象。
  if (inputSchema.additionalProperties === false) {
    const known = inputSchema.properties ?? {};
    // issue #1343 评审：豁免名单由调用方（真正做内部注入的那一处）显式声明，不再硬编码 `__erix`。
    // 只有列进 `internalInputFields` 的键才跳过；其它工具面（surface / skills loader）默认空集 ⇒
    // `__erix` 也照拒，共享校验器不再为某个工具的私有约定开后门。
    const internal = internalInputFields instanceof Set
      ? internalInputFields
      : new Set(Array.isArray(internalInputFields) ? internalInputFields : []);
    for (const key of Object.keys(value)) {
      if (internal.has(key)) continue;
      if (!hasOwn(known, key)) {
        return `Tool ${schema.name} input has unknown field "${key}"`;
      }
    }
  }
  return null;
}

function validMaxLength(value) {
  return Number.isFinite(value) && value >= 0;
}

function mergePropertyConstraints(base = {}, overlay = {}) {
  const result = { ...base };
  if (base.type === undefined && overlay.type !== undefined) result.type = overlay.type;
  if (validMaxLength(overlay.maxLength)) {
    if (!validMaxLength(base.maxLength)) {
      result.maxLength = overlay.maxLength;
    } else {
      result.maxLength = Math.min(base.maxLength, overlay.maxLength);
    }
  }
  return result;
}

function mergeInputSchema(base = {}, overlay = {}) {
  const result = { ...base };
  const baseProperties = base.properties && typeof base.properties === "object"
    ? base.properties
    : {};
  const overlayProperties = overlay.properties && typeof overlay.properties === "object"
    ? overlay.properties
    : {};
  const properties = { ...baseProperties };
  for (const [name, property] of Object.entries(overlayProperties)) {
    if (hasOwn(baseProperties, name)) {
      properties[name] = mergePropertyConstraints(baseProperties[name], property);
    }
  }
  if (Object.keys(properties).length > 0) result.properties = properties;

  // Loosening overlays are ignored: the code schema remains the security floor.
  const baseRequired = Array.isArray(base.required) ? base.required : [];
  const overlayRequired = Array.isArray(overlay.required) ? overlay.required : [];
  if (baseRequired.length > 0 || overlayRequired.length > 0) {
    result.required = [...new Set([...baseRequired, ...overlayRequired])];
  }
  if (validMaxLength(overlay.maxLength)) {
    result.maxLength = validMaxLength(base.maxLength)
      ? Math.min(base.maxLength, overlay.maxLength)
      : overlay.maxLength;
  }
  return result;
}

function mergeSchema(base, overlay) {
  const normalizedBase = base ? normalizeSchema(base) : {};
  const normalizedOverlay = normalizeSchema(overlay);
  const result = { ...normalizedBase, name: normalizedOverlay.name };
  if (hasOwn(normalizedOverlay, "description")) {
    result.description = normalizedOverlay.description;
  }
  if (normalizedBase.inputSchema || normalizedOverlay.inputSchema) {
    result.inputSchema = mergeInputSchema(
      normalizedBase.inputSchema ?? {},
      normalizedOverlay.inputSchema ?? {},
    );
  }
  return result;
}

/** 把 Set | 数组归一成 Set（其它形状 ⇒ 空集）；非法元素（非字符串）丢弃。 */
function toInternalSet(value) {
  const out = new Set();
  if (value instanceof Set || Array.isArray(value)) {
    for (const field of value) {
      if (typeof field === "string" && field.length > 0) out.add(field);
    }
  }
  return out;
}

/** 把 `Map<string, Set|string[]>` 或普通对象归一成 `Map<string, Set<string>>`（按工具名）。 */
function toInternalByTool(value) {
  const out = new Map();
  if (value instanceof Map) {
    for (const [name, fields] of value) out.set(name, toInternalSet(fields));
  } else if (value !== null && typeof value === "object") {
    for (const [name, fields] of Object.entries(value)) out.set(name, toInternalSet(fields));
  }
  return out;
}

/**
 * Create a code-owned executor registry and provider resolver.
 *
 * @param {{
 *   executors: Record<string, Function>,
 *   schemas: object[],
 *   internalInputFields?: Set<string> | string[],
 *   internalInputFieldsByTool?: Map<string, Set<string> | string[]> | Record<string, Set<string> | string[]>,
 * }} options
 *   `internalInputFields`：对**本 registry 全部工具**生效的内部注入字段名（如 notes 自己的 registry：
 *   它只装 note_*，注入后的本地校验直接全局豁免 `__erix`）。
 *   `internalInputFieldsByTool`（issue #1343 二轮评审）：**按工具名**限定豁免（如 `assembleToolSurface`
 *   把各 part 的声明记到它自己的工具上），于是同一面上的**其它** `additionalProperties:false` 工具
 *   不会连带豁免。两者取并集；默认两个都不传⇒「不声明即拒」。
 * @returns {{executeTool:Function, resolveTools:Function}}
 */
export function createToolRegistry({ executors, schemas, internalInputFields, internalInputFieldsByTool }) {
  const executorMap = executors && typeof executors === "object" ? executors : {};
  const flatInternal = toInternalSet(internalInputFields);
  const byToolInternal = toInternalByTool(internalInputFieldsByTool);
  const schemaMap = new Map(
    (Array.isArray(schemas) ? schemas : []).map((schema) => [schema.name, normalizeSchema(schema)]),
  );
  let activeSchemaMap = schemaMap;

  async function executeTool(name, input, context) {
    const schema = activeSchemaMap.get(name);
    const executor = hasOwn(executorMap, name) ? executorMap[name] : undefined;
    if (!schema || typeof executor !== "function") {
      return `Unknown tool: ${name}`;
    }
    // 按工具解豁免：全局 flat ∪ 该工具声明的那份（两者都空⇒不豁免）。
    const perTool = byToolInternal.get(name);
    const internal = flatInternal.size === 0
      ? (perTool ?? EMPTY_INTERNAL)
      : new Set([...flatInternal, ...(perTool ?? EMPTY_INTERNAL)]);
    const error = validationError(schema, input, { internalInputFields: internal });
    if (error) return error;
    return executor(input, context);
  }

  async function resolveTools(provider, sel) {
    if (typeof provider?.listTools !== "function") {
      throw new TypeError("Tool provider must implement listTools");
    }
    const providedSchemas = await provider.listTools(sel);
    if (!Array.isArray(providedSchemas)) {
      throw new TypeError("Tool provider listTools must return an array");
    }

    const resolved = [];
    for (const provided of providedSchemas) {
      const name = provided?.name;
      if (!hasOwn(executorMap, name) || typeof executorMap[name] !== "function") {
        throw new KitError("tool_unknown_executor", String(name));
      }
      const base = schemaMap.get(name);
      resolved.push(mergeSchema(base, provided));
    }
    activeSchemaMap = new Map(resolved.map((schema) => [schema.name, schema]));
    return resolved;
  }

  return { executeTool, resolveTools };
}
