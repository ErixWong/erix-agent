// @ts-check
// issue #1097 M1：`buildSkillTools` 的 `perSkillScenes` + `exposure` 策略。
// 判据：
//   · `exposure:"auto"` 下 1/4/7 个工具的三个技能分别 direct / deferred / deferred；
//   · `perSkillScenes` 缺省时返回形状与今天逐字相同（deepEqual），且**不带** `scenes` 键、
//     definitions 不混入 exposure 键；
//   · `perSkillScenes:true` ⇒ `{ scenes, conflicts, errors }`，每场景 id=技能 id、summary=技能 description
//     （缺 description 回落 id）；
//   · manifest 单工具显式 `exposure` 覆盖策略（1 工具标 deferred 仍 deferred；4 工具标 direct 的那个 direct）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildSkillTools } from "../src/skills/loader.js";
import { createSceneToolsTool } from "../src/tools/scene-tools.js";
import { createSceneStore } from "../src/tools/scene-store.js";
import { assembleToolSurface } from "../src/tools/surface.js";
import { makeTmp } from "./helpers/tmp.js";

/**
 * 造一个技能目录：id / description / 若干个 `${id}_tK` 工具，每个工具都导出同名执行函数。
 * @param {string} skillsRoot
 * @param {string} id
 * @param {{ description?: string, count: number, overrides?: Record<string, string> }} options
 */
async function writeSkill(skillsRoot, id, { description, count, overrides = {} }) {
  const dir = join(skillsRoot, id);
  await mkdir(dir, { recursive: true });
  const tools = [];
  const execs = [];
  for (let k = 1; k <= count; k += 1) {
    const name = `${id}_t${k}`;
    /** @type {string[]} */
    const fields = [`name: ${JSON.stringify(name)}`, "inputSchema: { type: 'object' }"];
    if (overrides[name]) fields.push(`exposure: ${JSON.stringify(overrides[name])}`);
    tools.push(`      { ${fields.join(", ")} }`);
    execs.push(`export function ${name}() { return ${JSON.stringify(name)}; }`);
  }
  const skillObj = [`id: ${JSON.stringify(id)}`, "entrypoint: 'skill.mjs'"];
  if (description !== undefined) skillObj.push(`description: ${JSON.stringify(description)}`);
  const source = `export function getSkillDefinition() {
  return {
    schema_version: 1,
    skill: { ${skillObj.join(", ")} },
    tools: [
${tools.join(",\n")}
    ]
  };
}
${execs.join("\n")}
`;
  await writeFile(join(dir, "skill.mjs"), source, "utf8");
  return dir;
}

async function withSkills(callback) {
  const sandbox = await makeTmp("erix-skillslazy-1097-");
  const cwd = join(sandbox, "cwd");
  const skillsRoot = join(sandbox, "skills");
  await mkdir(cwd, { recursive: true });
  await mkdir(skillsRoot, { recursive: true });
  try {
    return await callback({ cwd, skillsRoot });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

const exposureOf = (/** @type {any} */ scene) => scene.definitions.map((/** @type {any} */ d) => d.exposure);

test("#1097-M1 exposure:'auto'：1/4/7 个工具分别 direct / deferred / deferred", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    await writeSkill(skillsRoot, "one", { description: "小技能", count: 1 });
    await writeSkill(skillsRoot, "four", { description: "四工具技能", count: 4 });
    await writeSkill(skillsRoot, "seven", { description: "七工具技能", count: 7 });

    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    assert.ok(Array.isArray(built.scenes), "perSkillScenes:true 必须返回 scenes 数组");
    const byId = new Map(built.scenes.map((/** @type {any} */ s) => [s.id, s]));

    // 1 个工具 → direct：所有定义都**不带** exposure 键（undefined）。
    assert.deepEqual(exposureOf(byId.get("one")), [undefined], "≤3 个工具应 direct（不加 exposure 键）");
    // 4 / 7 个工具 → deferred。
    assert.deepEqual(exposureOf(byId.get("four")), ["deferred", "deferred", "deferred", "deferred"]);
    assert.deepEqual(exposureOf(byId.get("seven")), new Array(7).fill("deferred"));
  });
});

test("#1097-M1 F5 exposure:'auto' 精确边界：3 个工具 direct、4 个工具 deferred", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    await writeSkill(skillsRoot, "three", { description: "三个工具", count: 3 });
    await writeSkill(skillsRoot, "four", { description: "四个工具", count: 4 });

    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    const byId = new Map(built.scenes.map((/** @type {any} */ s) => [s.id, s]));
    // 精确边界：≤3 ⇒ direct（不加 exposure 键）；>3 ⇒ deferred。3 与 4 是阈值的两侧。
    assert.deepEqual(exposureOf(byId.get("three")), [undefined, undefined, undefined], "边界 3：≤3 应 direct（不加 exposure 键）");
    assert.deepEqual(exposureOf(byId.get("four")), ["deferred", "deferred", "deferred", "deferred"], "边界 4：>3 应 deferred");
  });
});

test("#1097-M1 perSkillScenes 缺省 ⇒ 形状与今天逐字相同（无 scenes 键、definitions 不混 exposure）", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    await writeSkill(skillsRoot, "one", { description: "小技能", count: 1 });
    await writeSkill(skillsRoot, "four", { description: "四工具技能", count: 4 });

    const omitted = await buildSkillTools({ cwd, skillsDir: skillsRoot });
    const explicitFalse = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: false });

    // 缺省与显式 false 的数据逐字相同（不能整体 deepEqual 两个独立构建的产出：
    // `executeTool` 是两个不同的闭包引用，deepStrictEqual 按引用比函数会红——只比数据）。
    assert.deepEqual(omitted.definitions, explicitFalse.definitions);
    assert.deepEqual(omitted.errors, explicitFalse.errors);
    assert.deepEqual(Object.keys(omitted).sort(), Object.keys(explicitFalse).sort());
    // 今天形状：一个 skills 场景 + errors，**没有** scenes/conflicts 键。
    assert.equal(omitted.id, "skills");
    assert.equal(omitted.summary, "技能包提供的工具");
    assert.equal(typeof omitted.executeTool, "function");
    assert.ok(Array.isArray(omitted.errors));
    assert.equal(Object.hasOwn(omitted, "scenes"), false, "缺省形状不得出现 scenes 键");
    // 缺省 direct ⇒ definitions 不带任何 exposure 键（与今天的 raw passthrough 一致）。
    for (const def of omitted.definitions) {
      assert.equal(Object.hasOwn(def, "exposure"), false, `缺省 definitions 不得带 exposure：${def.name}`);
    }
    assert.deepEqual(omitted.definitions.map((/** @type {any} */ d) => d.name).sort(),
      ["four_t1", "four_t2", "four_t3", "four_t4", "one_t1"]);
    // execute 仍走 registry（真实执行）。
    assert.equal(await omitted.executeTool("one_t1", {}), "one_t1");
  });
});

test("#1097-M1 perSkillScenes:true 形状：id=技能 id、summary=description（缺则回落 id）", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    await writeSkill(skillsRoot, "withdesc", { description: "有描述的技能", count: 2 });
    await writeSkill(skillsRoot, "nodesc", { count: 1 }); // 无 description

    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true });
    const byId = new Map(built.scenes.map((/** @type {any} */ s) => [s.id, s]));
    assert.equal(built.scenes.length, 2);
    assert.equal(byId.get("withdesc").summary, "有描述的技能");
    assert.equal(byId.get("nodesc").summary, "nodesc", "缺 description 时 summary 回落技能 id");
    assert.ok(Array.isArray(built.conflicts) && built.conflicts.length === 0);
    assert.ok(Array.isArray(built.errors) && built.errors.length === 0);
  });
});

test("#1097-M1 manifest 单工具显式 exposure 覆盖策略", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    // 1 工具但 manifest 标 deferred：auto 本应 direct，但显式覆盖优先 → deferred。
    await writeSkill(skillsRoot, "tiny", { description: "小但显式 deferred", count: 1, overrides: { tiny_t1: "deferred" } });
    // 4 工具但第一个标 direct：auto 本应全 deferred，第一个覆盖为 direct。
    await writeSkill(skillsRoot, "big", { description: "大但有显式 direct", count: 4, overrides: { big_t1: "direct" } });

    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    const byId = new Map(built.scenes.map((/** @type {any} */ s) => [s.id, s]));
    assert.deepEqual(exposureOf(byId.get("tiny")), ["deferred"], "manifest 显式 deferred 覆盖 auto-direct");
    assert.deepEqual(
      exposureOf(byId.get("big")),
      ["direct", "deferred", "deferred", "deferred"],
      "manifest 显式 direct 覆盖 auto-deferred，其余按 auto",
    );
  });
});

test("#1097-M2 createSceneToolsTool 直接返回可 register 的场景（且仍可当匿名 part 装配）", () => {
  const toolSearch = createSceneToolsTool({
    getDeferredByScene: () => new Map(),
    getLoaded: () => new Set(),
    load: () => {},
  });
  // 1) 场景形状：非空 id / summary + definitions / executeTool。
  assert.equal(typeof toolSearch.id, "string");
  assert.ok(toolSearch.id.length > 0, "id 非空");
  assert.equal(typeof toolSearch.summary, "string");
  assert.ok(toolSearch.summary.length > 0, "summary 非空");
  assert.ok(Array.isArray(toolSearch.definitions) && toolSearch.definitions.length === 1);
  assert.equal(toolSearch.definitions[0].name, "scene_tools");
  assert.equal(typeof toolSearch.executeTool, "function");

  // 2) 直接 register 进 store 不抛（无需适配器）。
  const store = createSceneStore();
  store.register(toolSearch);
  assert.equal(store.get("scene_tools").id, "scene_tools");

  // 3) assembleToolSurface 当匿名 part 拼它照旧能装配（向后兼容）。
  const assembled = assembleToolSurface({ parts: [toolSearch], loaded: [] });
  assert.ok(assembled.definitions.some((/** @type {any} */ d) => d.name === "scene_tools"));
});

test("#1097-M2 缺省 assembleCliScenes 不挂 scene_tools；enableSceneTools 才挂（且进 executors 快照）", async () => {
  // 缺省形状不含 scene_tools（1095 的 J1/J2/J4 依赖）；开启后 scene_tools 进 tools() 与 executors。
  const { createCliTools, assembleCliScenes } = await import("../bin/tools.js");
  const cliTools = createCliTools({ cwd: process.cwd(), todo: true });

  const def = assembleCliScenes({ cliTools });
  assert.equal(def.surface.tools().some((/** @type {any} */ t) => t.name === "scene_tools"), false,
    "缺省不挂 scene_tools");

  const on = assembleCliScenes({ cliTools, enableSceneTools: true });
  assert.ok(on.surface.tools().some((/** @type {any} */ t) => t.name === "scene_tools"),
    "开启后 tools() 含 scene_tools");
  assert.ok(Object.hasOwn(on.surface.executors, "scene_tools"),
    "scene_tools 进了 executors 快照（createCliExecuteTool 据此判未知工具）");
  assert.equal(on.selected.includes("scene_tools"), true);
  // 首轮无 deferred ⇒ “todo” 不在 deferredByScene 里 ⇒ scene_tools 报未知 id（不抛）。
  const res = await on.surface.executeTool("scene_tools", { scene: "todo" });
  assert.equal(typeof res.content, "string");
});

test("#1097-M1 exposure:'deferred'（非 perSkillScenes）把单场景全部标 deferred", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    await writeSkill(skillsRoot, "s", { description: "d", count: 2 });
    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, exposure: "deferred" });
    assert.equal(built.id, "skills", "单场景形状不变");
    assert.deepEqual(built.definitions.map((/** @type {any} */ d) => d.exposure), ["deferred", "deferred"]);
  });
});
