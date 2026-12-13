// @ts-check
// issue #1097 M1：`buildSkillTools` 的 `perSkillScenes` + `exposure` 策略。
// 判据：
//   · `exposure:"auto"` 按整份 schema token 判定：≤ 2,000 ⇒ direct、> 2,000 ⇒ deferred（issue #1103）；
//   · `perSkillScenes` 缺省时返回形状与今天逐字相同（deepEqual），且**不带** `scenes` 键、
//     definitions 不混入 exposure 键；
//   · `perSkillScenes:true` ⇒ `{ scenes, conflicts, errors }`，每场景 id=技能 id、summary=技能 description
//     （缺 description 回落 id）；
//   · manifest 单工具显式 `exposure` 覆盖策略（逐工具显式 direct / deferred 各自生效）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildSkillTools } from "../src/skills/loader.js";
import { estimateToolDefinitionTokens } from "../src/tokens.js";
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

/**
 * issue #1103：造一个 `n` 个工具、每个带 `descLen` 长描述的技能，用描述长度把整份 schema 的
 * token 撑到阈值（2,000）某一侧——`auto` 的判据是 token，不是工具个数，所以边界测试要按 token 造场景。
 * @param {string} skillsRoot
 * @param {string} id
 * @param {number} n
 * @param {number} descLen
 */
async function writeSizedSkill(skillsRoot, id, n, descLen) {
  const dir = join(skillsRoot, id);
  await mkdir(dir, { recursive: true });
  const toolLits = Array.from({ length: n }, (_u, i) => {
    const name = `${id}_t${i + 1}`;
    return `      { name: ${JSON.stringify(name)}, description: ${JSON.stringify("d".repeat(descLen))}, inputSchema: { type: 'object' } }`;
  }).join(",\n");
  const execs = Array.from({ length: n }, (_u, i) => {
    const name = `${id}_t${i + 1}`;
    return `export function ${name}() { return ${JSON.stringify(name)}; }`;
  }).join("\n");
  await writeFile(join(dir, "skill.mjs"), `export function getSkillDefinition() {
  return {
    schema_version: 1,
    skill: { id: ${JSON.stringify(id)}, entrypoint: 'skill.mjs' },
    tools: [
${toolLits}
    ]
  };
}
${execs}
`, "utf8");
  return dir;
}

test("#1103 exposure:'auto' 按 schema token 判定：≤ 2,000 token ⇒ direct（不加 exposure 键）", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    // 小场景：一个带描述的工具，整份 schema ≈250 token，远低于 2,000 ⇒ auto 判 direct。
    await writeSizedSkill(skillsRoot, "small", 1, 700);
    const tok = estimateToolDefinitionTokens([
      { name: "small_t1", description: "d".repeat(700), inputSchema: { type: "object" } },
    ]);
    assert.ok(tok > 0 && tok <= 2_000, `小场景 schema token 应 ≤ 2,000（实际 ${tok}）`);

    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    assert.ok(Array.isArray(built.scenes), "perSkillScenes:true 必须返回 scenes 数组");
    const small = built.scenes.find((/** @type {any} */ s) => s.id === "small");
    assert.ok(small, "应产出 small 场景");
    assert.deepEqual(exposureOf(small), [undefined], "≤ 2,000 token ⇒ direct（不加 exposure 键）");
  });
});

test("#1103 exposure:'auto' 按 schema token 判定：> 2,000 token ⇒ deferred", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    // 肥场景：一个超长描述的工具把整份 schema 撑过 2,000 token ⇒ auto 判 deferred。
    await writeSizedSkill(skillsRoot, "fat", 1, 8_000);
    const tok = estimateToolDefinitionTokens([
      { name: "fat_t1", description: "d".repeat(8_000), inputSchema: { type: "object" } },
    ]);
    assert.ok(tok > 2_000, `肥场景 schema token 应 > 2,000（实际 ${tok}）`);

    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    const fat = built.scenes.find((/** @type {any} */ s) => s.id === "fat");
    assert.ok(fat, "应产出 fat 场景");
    assert.deepEqual(exposureOf(fat), ["deferred"], "> 2,000 token ⇒ deferred");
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

// issue #1103：本测试测的是「单工具显式 exposure 覆盖策略」的**机制**，不是 auto 策略。
// 因此两个技能的全部工具都在 manifest 里逐工具显式声明——断言与 auto 阈值无关（阈值取 1 或 1e9 都成立）。
test("#1097-M1 manifest 单工具显式 exposure 覆盖策略", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    // 1 工具标 deferred：显式 deferred 覆盖策略。
    await writeSkill(skillsRoot, "tiny", { description: "小但显式 deferred", count: 1, overrides: { tiny_t1: "deferred" } });
    // 4 工具全部显式声明：第一个 direct、其余 deferred，逐工具覆盖各自生效。
    await writeSkill(skillsRoot, "big", {
      description: "大但有逐工具显式 exposure",
      count: 4,
      overrides: { big_t1: "direct", big_t2: "deferred", big_t3: "deferred", big_t4: "deferred" },
    });

    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    const byId = new Map(built.scenes.map((/** @type {any} */ s) => [s.id, s]));
    assert.deepEqual(exposureOf(byId.get("tiny")), ["deferred"], "manifest 显式 deferred 覆盖策略");
    assert.deepEqual(
      exposureOf(byId.get("big")),
      ["direct", "deferred", "deferred", "deferred"],
      "manifest 逐工具显式 direct / deferred 各自生效",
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
