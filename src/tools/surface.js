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
    for (const definition of partDefinitions) {
      const name = definition?.name;
      if (seen.has(name)) {
        // 先到者赢：保留先前 part 的 definition + executor，后到者整条忽略并留痕。
        errors.push({ name, error: `工具名冲突：${name}（先到者保留，后到者被忽略）` });
        continue;
      }
      seen.add(name);
      definitions.push(definition);
      if (partExecuteTool !== undefined) {
        // 装配器唯一调用的形态：位置参数。context（含 signal）原样透传。
        executors[name] = (input, context) => partExecuteTool(name, input, context);
      }
    }
  }

  const registry = createToolRegistry({ executors, schemas: definitions });
  return { definitions, executeTool: registry.executeTool, executors, errors };
}
