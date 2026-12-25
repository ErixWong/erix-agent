// @ts-check
// issue #1095（M3）：CLI 装配改走 store 后——
//   J1 装配后 `store.list()` 至少 3 个场景（file / skills / notes / mcp），证明 store 能承载三种来源；
//   J2 **没有来源特判**：`assembleCliScenes` 的 tools() 逐字等于「把这些源手工拼成 parts 交给
//      assembleToolSurface」的结果——store 层没给任何一个源开特殊通道。
import assert from "node:assert/strict";
import test from "node:test";

import { createCliTools, assembleCliScenes } from "../bin/tools.js";
import { createScene } from "../src/tools/scene.js";
import { createSceneStore } from "../src/tools/scene-store.js";
import { createSceneSurface } from "../src/tools/scene-surface.js";
import { assembleToolSurface } from "../src/tools/surface.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";

function makeSkillScene() {
  return createScene({
    id: "skills",
    summary: "技能包提供的工具",
    tools: [{ name: "skill_x", description: "s", inputSchema: { type: "object" }, execute: () => "sx" }],
  });
}
function makeNotesScene() {
  return createScene({
    id: "notes",
    summary: "记录与读回 run 作用域笔记",
    tools: [{ name: "note_take", description: "n", inputSchema: { type: "object" }, execute: () => "nt" }],
  });
}
function makeMcpScene() {
  // issue #1211：MCP server 适配后的形状就是一个普通场景（id = `srv_<server>`），不再是代理 part。
  return createScene({
    id: "srv_m",
    summary: "外部工具：m（1 个工具）",
    tools: [{ name: "srv_m__echo", description: "m", inputSchema: { type: "object" }, execute: () => "mcp" }],
  });
}

test("J1 CLI 装配后 store.list() 至少 3 个场景（file / skills / notes / mcp）", () => {
  const cliTools = createCliTools({ cwd: process.cwd(), todo: true });
  const { store, selected } = assembleCliScenes({
    cliTools,
    skillTools: makeSkillScene(),
    notesAssembler: makeNotesScene(),
    mcpScenes: [makeMcpScene()],
  });
  const listed = store.list();
  assert.ok(listed.length >= 3, `store 至少 3 个场景，实际 ${listed.length}`);
  assert.deepEqual(listed.map((s) => s.id), ["cli", "skills", "notes", "srv_m"]);
  assert.deepEqual(selected, ["cli", "skills", "notes", "srv_m"]);
  // cli 场景里确实带着文件工具（证明 file 源进了 store）。
  const cliScene = store.get("cli");
  assert.ok(cliScene.definitions.some((d) => d.name === "readFile"), "file 源的工具进了 cli 场景");
});

test("J2 没有来源特判：store 装配的 tools() 逐字等于手工拼 parts 的 assembleToolSurface", () => {
  const cliTools = createCliTools({ cwd: process.cwd(), todo: true });
  const skill = makeSkillScene();
  const notes = makeNotesScene();
  const mcp = makeMcpScene();

  const { surface, store } = assembleCliScenes({ cliTools, skillTools: skill, notesAssembler: notes, mcpScenes: [mcp] });
  const viaStore = surface.tools();

  // 手工把同样的四个源拼成 parts（含 cliTools 包成的 cli 场景），直接 assembleToolSurface。
  const cliScene = store.get("cli");
  const mcpScene = store.get("srv_m");
  const viaParts = assembleToolSurface({
    parts: [cliScene, skill, notes, mcpScene],
    loaded: createToolLoadState().loaded,
  }).definitions;

  assert.deepEqual(viaStore.map((t) => t.name), viaParts.map((t) => t.name), "工具名与顺序一致（无来源特判）");
  assert.deepEqual(viaStore, viaParts, "definitions 逐字一致");

  // 反向：把 selected 缩到只留 file（cli）——store 就只出 file 工具，skills/notes/mcp 都不出现。
  const onlyFile = createSceneSurface({ store, selected: ["cli"], loadState: createToolLoadState() });
  const fileNames = onlyFile.tools().map((t) => t.name);
  assert.ok(fileNames.includes("readFile"));
  assert.equal(fileNames.includes("skill_x"), false);
  assert.equal(fileNames.includes("note_take"), false);
  assert.equal(fileNames.includes("srv_m__echo"), false);

  // 空 selected ⇒ 空 tools()（不是全部），与 M2 一致。
  assert.deepEqual(createSceneSurface({ store, selected: [], loadState: createToolLoadState() }).tools(), []);
});

test("J3 register 拒收非场景形状（CLI 传进来的 skills/notes 必须是真 createScene 产出）", () => {
  const store = createSceneStore();
  // 一个匿名 part（无 id/summary）不能被 register——这正是 CLI 必须先把 cliTools 包成场景的原因。
  assert.throws(() => store.register({ definitions: [{ name: "x", inputSchema: { type: "object" } }], executeTool: async () => {} }), TypeError);
});

test("J4 F4 四源顺序独立断言：assembleCliScenes 的 definitions 名序列 == 按 cli→skill→notes→mcp 手拼四源 definitions 名序列", () => {
  const cliTools = createCliTools({ cwd: process.cwd(), todo: true });
  const skill = makeSkillScene();
  const notes = makeNotesScene();
  const mcp = makeMcpScene();

  const { surface } = assembleCliScenes({ cliTools, skillTools: skill, notesAssembler: notes, mcpScenes: [mcp] });
  const viaStoreNames = surface.tools().map((t) => t.name);

  // 手工那侧：直接取四个 part 的 definitions（**不经 store**），按 cli→skill→notes→mcp scenes 手拼。
  const manualNames = [
    ...cliTools.definitions.map((d) => d.name),
    ...skill.definitions.map((d) => d.name),
    ...notes.definitions.map((d) => d.name),
    ...mcp.definitions.map((d) => d.name),
  ];

  assert.deepEqual(viaStoreNames, manualNames, "store 装配的声明集名序列必须逐字等于手拼四源（锁定 cli→skill→notes→mcp 顺序）");
});
