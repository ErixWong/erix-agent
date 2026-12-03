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
import { createToolRegistry } from "./registry.js";

/**
 * 把若干工具 part 装配成一个可执行面。
 * @param {{ parts?: Array<{definitions?: any[], executeTool?: Function}> }} [options]
 * @returns {{ definitions: any[], executeTool: Function, executors: Record<string, Function>, errors: Array<{name: string, error: string}> }}
 */
export function assembleToolSurface({ parts } = {}) {
  const partList = Array.isArray(parts) ? parts : [];
  const definitions = [];
  const executors = {};
  const errors = [];
  const seen = new Set();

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
      definitions.push(definition);
      // 装配器唯一调用的形态：位置参数。context（含 signal）原样透传（执行器已在上面整份校过）。
      executors[name] = (input, context) => partExecuteTool(name, input, context);
    }
  }

  const registry = createToolRegistry({ executors, schemas: definitions });
  return { definitions, executeTool: registry.executeTool, executors, errors };
}
