// @ts-check
// issue #1097（M3）：技能场景接入 CLI store 后的端到端懒装载（离线脚本化 provider，零真实 LLM）。
// 判据：
//   · 首轮 request.tools **不含** todo_add（todo 技能每工具显式 `exposure:"deferred"` ⇒ 全 deferred），
//     且首轮 system 含目录段 `- todo —`；
//   · 脚本调 `scene_tools("todo")` 后，**次轮** request.tools 含 todo_add（装载下一轮生效）；
//   · todo_add 能真的执行成功（结果回喂、循环正常收尾）。
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createSceneStore } from "../src/tools/scene-store.js";
import { createSceneSurface } from "../src/tools/scene-surface.js";
import { createScene } from "../src/tools/scene.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";
import { createSceneToolsTool } from "../src/tools/scene-tools.js";
import { renderSceneCatalog } from "../src/tools/scene-catalog.js";
import { buildSkillTools } from "../src/skills/loader.js";
import { makeTmp } from "./helpers/tmp.js";

const text = (/** @type {string} */ v) => ({ type: "text", text: v });
const endTurn = (/** @type {string} */ v) => ({ content: [text(v)], stopReason: "end_turn" });
const useTool = (/** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const namesIn = (/** @type {any} */ tools) => (Array.isArray(tools) ? tools.map((t) => t?.name) : []);

const TODO_TOOLS = ["todo_add", "todo_list", "todo_done", "todo_clear"];

/** 造一个 id=todo、4 工具、每工具显式 `exposure:"deferred"` 的技能目录（issue #1103：不再依赖 auto 阈值）。 */
async function withTodoSkill(/** @type {(p:{cwd:string, skillsDir:string})=>Promise<any>} */ callback) {
  const sandbox = await makeTmp("erix-e2e-skill-1097-");
  const cwd = join(sandbox, "cwd");
  const skillsDir = join(sandbox, "skills");
  await mkdir(cwd, { recursive: true });
  await mkdir(skillsDir, { recursive: true });
  const dir = join(skillsDir, "todo");
  await mkdir(dir, { recursive: true });
  const toolLits = TODO_TOOLS.map((n) => `{ name: ${JSON.stringify(n)}, exposure: "deferred", inputSchema: { type: "object" } }`).join(", ");
  const execs = TODO_TOOLS.map((n) => `export function ${n}() { return ${JSON.stringify("ran:" + n)}; }`).join("\n");
  await writeFile(join(dir, "skill.mjs"), `export function getSkillDefinition() {
  return { schema_version: 1, skill: { id: "todo", entrypoint: "skill.mjs", description: "待办清单" }, tools: [${toolLits}] };
}
${execs}
`, "utf8");
  try {
    return await callback({ cwd, skillsDir });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

test("#1097-M3 e2e：首轮不含 todo_add + system 含 - todo —；scene_tools(todo) 后次轮含 todo_add 且执行成功", async () => {
  await withTodoSkill(async ({ cwd, skillsDir }) => {
    // 用 M3 的产物本身造 deferred todo 场景（perSkillScenes + auto；todo 每工具显式 deferred ⇒ 覆盖 auto，与阈值无关）。
    const built = await buildSkillTools({ cwd, skillsDir, perSkillScenes: true, exposure: "auto" });
    const todoScene = built.scenes.find((/** @type {any} */ s) => s.id === "todo");
    assert.ok(todoScene, "应产出 id=todo 的技能场景");
    assert.deepEqual(todoScene.definitions.map((/** @type {any} */ d) => d.exposure), new Array(4).fill("deferred"),
      "每工具显式 deferred ⇒ 全 deferred（与 auto 阈值无关）");

    // 装配：cli（direct，本测试的 cli 面不含 todo）+ 技能场景 + scene_tools，selected 含全部技能 id。
    const store = createSceneStore();
    store.register(createScene({
      id: "cli",
      summary: "内置",
      tools: [{ name: "exec", inputSchema: { type: "object" }, execute: () => "ran:exec" }],
    }));
    for (const scene of built.scenes) store.register(scene);
    const loadState = createToolLoadState();
    /** @type {any} */
    let surface;
    store.register(createSceneToolsTool({
      getDeferredByScene: () => surface.deferredByScene(),
      getLoaded: () => loadState.loaded,
      load: (/** @type {string[]} */ names) => loadState.load(names),
    }));
    const selected = ["cli", ...built.scenes.map((/** @type {any} */ s) => s.id), "scene_tools"];
    surface = createSceneSurface({ store, selected, loadState });

    const provider = createFakeProvider([
      useTool("t1", "scene_tools", { scene: "todo" }),
      useTool("t2", "todo_add", { title: "买牛奶" }),
      endTurn("已记录"),
    ]);

    const result = await runDirect({
      provider,
      tools: () => surface.tools(),
      executeTool: surface.executeTool,
      systemCatalog: () => renderSceneCatalog(surface.scenes()),
      capabilities: { ports: {} },
      store: createMemoryTranscriptStore(),
      runId: "1097-m3",
      config: {
        run: { maxRounds: 5, completion: false, reflection: false, stallDetection: false },
        input: { system: "CLI 固定前缀。", wrapup: false },
      },
      seed: "帮我记一个待办",
    });

    assert.equal(result.termination?.reason, "end_turn", "脚本必须正常收尾");

    // —— 首轮：不含 todo_add，system 含目录段 - todo —。
    const firstNames = namesIn(provider.requests[0].tools);
    assert.equal(firstNames.includes("todo_add"), false, `首轮不得含 todo_add（deferred 未装载），实际 ${firstNames}`);
    assert.ok(firstNames.includes("exec") && firstNames.includes("scene_tools"),
      `首轮应含 direct 的 exec 与 scene_tools，实际 ${firstNames}`);
    assert.match(provider.requests[0].system, /- todo —/,
      `首轮 system 须含目录段 - todo —，实际:\n${provider.requests[0].system}`);

    // —— 次轮：scene_tools 已执行，todo_add 进声明集。
    const secondNames = namesIn(provider.requests[1].tools);
    assert.equal(secondNames.includes("todo_add"), true,
      `次轮应含 todo_add（scene_tools 装载下一轮生效），实际 ${secondNames}`);

    // —— todo_add 真的执行成功：第三轮请求存在（结果已回喂），且消息里出现 todo_add 的执行输出。
    assert.ok(provider.requests.length >= 3, `todo_add 执行后应有第三轮请求，实际 ${provider.requests.length} 发`);
    const transcript = JSON.stringify(result.messages ?? []);
    assert.match(transcript, /ran:todo_add/, "执行轨迹应含 todo_add 的执行结果（证明真的执行成功）");
  });
});
