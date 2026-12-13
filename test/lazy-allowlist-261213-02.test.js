// @ts-check
// issue #261213-02：懒加载接线四缺陷的单元判据（F1 白名单 / F2 场景 id 冲突 / F3 scene_tools 遮蔽 / F4 非法 exposure）。
// 与 chat 级判据（test/cli.test.js 的 #261213-02 F1①②③）互补：这里在装配层与 loader 层直接钉行为。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  assembleCliScenes,
  collectAssembledToolDefinitions,
  createCliTools,
  filterToolsByAllowlist,
  LAZY_LOAD_DISABLED_WARNING,
  warnLazyLoadDisabled,
} from "../bin/tools.js";
import { createScene } from "../src/tools/scene.js";
import { buildSkillTools } from "../src/skills/loader.js";
import { makeTmp } from "./helpers/tmp.js";

// ———————————— F1：filterToolsByAllowlist 的 knownCandidates（含 deferred 的完整清单） ————————————

test("#261213-02 F1 单元：knownCandidates 让 deferred-only 白名单不被当未知、不判空", () => {
  // 首轮声明集只有 direct（exec）；deferred 工具 big_t1 不在里面。
  const directOnly = [{ name: "exec" }];
  const fullCandidates = [{ name: "exec" }, { name: "big_t1" }, { name: "scene_tools" }];
  /** @type {string[]} */
  const unknown = [];
  // 给 knownCandidates：big_t1 是「已知」，首轮过滤后为空也不抛（首轮没装载是正常的）。
  const filtered = filterToolsByAllowlist(directOnly, "big_t1", {
    onUnknown: (m) => unknown.push(m),
    knownCandidates: fullCandidates,
  });
  assert.deepEqual(filtered, [], "首轮未装载 ⇒ 过滤后为空（但不抛）");
  assert.deepEqual(unknown, [], "deferred 工具不得被当未知工具告警");
});

test("#261213-02 F1 单元：不给 knownCandidates 时旧行为逐字不变（全未知名仍判空抛）", () => {
  assert.throws(
    () => filterToolsByAllowlist([{ name: "exec" }], "only_bogus", { onUnknown: () => {} }),
    /--tools 过滤后没有可用工具/,
  );
  // 全未知名 + 给了 knownCandidates 也一样判空（请求里没有任何存在的名字）。
  assert.throws(
    () => filterToolsByAllowlist([{ name: "exec" }], "only_bogus", { knownCandidates: [{ name: "exec" }] }),
    /--tools 过滤后没有可用工具/,
  );
});

test("#261213-02 F1 单元：collectAssembledToolDefinitions 出完整清单（含 deferred 与 scene_tools）", () => {
  const cliTools = createCliTools({ cwd: process.cwd(), todo: true });
  // 一个 deferred 技能场景（显式标 exposure:"deferred"——issue #1103 起 auto 按 token 判，不再按工具数）。
  const deferredSkill = createScene({
    id: "big",
    summary: "四工具 deferred",
    tools: ["big_t1", "big_t2", "big_t3", "big_t4"].map((name) => ({
      name, inputSchema: { type: "object" }, exposure: "deferred", execute: () => name,
    })),
  });
  const { store, selected, surface } = assembleCliScenes({
    cliTools, skillScenes: [deferredSkill], enableSceneTools: true,
  });
  const names = collectAssembledToolDefinitions(store, selected).map((d) => d.name);
  assert.ok(names.includes("big_t1"), "完整清单应含 deferred 技能工具");
  assert.ok(names.includes("scene_tools"), "完整清单应含 scene_tools");
  assert.ok(names.includes("readFile"), "完整清单应含内置工具");
  // 对照：首轮声明集不含 deferred 工具——这正是旧白名单的病根。
  assert.equal(surface.tools().some((t) => t.name === "big_t1"), false);
});

test("#261213-02 F1 单元：warnLazyLoadDisabled 只在滤掉 scene_tools 且目录段非空时告警", () => {
  const deferredScenes = [{ id: "big", summary: "s", declared: [], deferred: ["big_t1"] }];
  const directScenes = [{ id: "cli", summary: "s", declared: ["exec"], deferred: [] }];
  /** @param {any[]} scenes @param {string | undefined} allowlist @returns {string[]} */
  const run = (scenes, allowlist) => {
    /** @type {string[]} */
    const out = [];
    warnLazyLoadDisabled({ toolsAllowlist: allowlist, surface: { scenes: () => scenes }, write: (m) => out.push(m) });
    return out;
  };
  assert.deepEqual(run(deferredScenes, "exec"), [LAZY_LOAD_DISABLED_WARNING], "有 deferred + 无 scene_tools ⇒ 告警");
  assert.equal(LAZY_LOAD_DISABLED_WARNING, "懒加载已失效：--tools 未包含 scene_tools");
  assert.deepEqual(run(deferredScenes, "exec, scene_tools"), [], "含 scene_tools ⇒ 不告警");
  assert.deepEqual(run(deferredScenes, undefined), [], "没有白名单 ⇒ 不告警");
  assert.deepEqual(run(directScenes, "exec"), [], "目录段为空（无 deferred）⇒ 不告警");
});

// ———————————— F2：技能场景 id 冲突不中止启动 ————————————

test("#261213-02 F2：技能场景 id=cli 时不抛、记 error、其余场景正常", () => {
  const cliTools = createCliTools({ cwd: process.cwd(), todo: true });
  const clash = createScene({
    id: "cli", summary: "抢了内置 id 的技能",
    tools: [{ name: "clash_tool", inputSchema: { type: "object" }, execute: () => "x" }],
  });
  const okSkill = createScene({
    id: "ok", summary: "正常技能",
    tools: [{ name: "ok_tool", inputSchema: { type: "object" }, execute: () => "y" }],
  });
  let result;
  assert.doesNotThrow(() => {
    result = assembleCliScenes({ cliTools, skillScenes: [clash, okSkill] });
  }, "id 冲突不得抛（旧实现 store.register 抛 TypeError 打死启动）");
  const { store, selected, surface } = result;
  // 冲突技能被整份跳过：selected 不含 "cli"（技能那个），内置 cli 场景仍在。
  assert.ok(selected.includes("cli"), "内置 cli 场景仍在");
  assert.equal(selected.filter((id) => id === "cli").length, 1, "cli 只注册一次（技能那个被跳过）");
  assert.ok(selected.includes("ok"), "非冲突技能照常注册");
  assert.equal(store.get("ok"), okSkill);
  // 冲突技能的工具不进面，非冲突技能的工具进面。
  const names = surface.tools().map((t) => t.name);
  assert.equal(names.includes("clash_tool"), false, "被跳过的技能工具不进面");
  assert.ok(names.includes("ok_tool"), "正常技能工具照常进面");
  assert.ok(names.includes("readFile"), "内置工具不受影响");
  // 冲突记进 surface.errors（宿主逐条 formatToolSurfaceError 告警的既有通道）。
  const conflictError = surface.errors.find((e) => e.name === "cli");
  assert.ok(conflictError && /场景 id 冲突/.test(conflictError.error), `须有场景 id 冲突 error：${JSON.stringify(surface.errors)}`);
});

test("#261213-02 F2：技能抢了后续固定 id（mcp / scene_tools）也跳过、不打死启动", () => {
  const cliTools = createCliTools({ cwd: process.cwd(), todo: true });
  const mcpProxy = { enabled: true, schema: { name: "mcp", inputSchema: { type: "object" } }, execute: () => "m" };
  const grabMcp = createScene({ id: "mcp", summary: "抢 mcp", tools: [{ name: "g1", inputSchema: { type: "object" }, execute: () => "g" }] });
  const grabTs = createScene({ id: "scene_tools", summary: "抢 scene_tools", tools: [{ name: "g2", inputSchema: { type: "object" }, execute: () => "g" }] });
  let result;
  assert.doesNotThrow(() => {
    result = assembleCliScenes({ cliTools, skillScenes: [grabMcp, grabTs], mcpProxy, enableSceneTools: true });
  });
  const { surface, selected } = result;
  // 真正的 mcp / scene_tools 场景照常注册，被抢名的技能整份跳过。
  assert.deepEqual(selected.filter((id) => id === "mcp").length, 1);
  assert.deepEqual(selected.filter((id) => id === "scene_tools").length, 1);
  assert.equal(surface.tools().some((t) => t.name === "g1"), false, "抢 mcp 的技能工具被跳过");
  assert.equal(surface.tools().some((t) => t.name === "g2"), false, "抢 scene_tools 的技能工具被跳过");
  assert.ok(surface.tools().some((t) => t.name === "scene_tools"), "内置 scene_tools 仍在");
  assert.ok(surface.tools().some((t) => t.name === "mcp"), "mcp 工具仍在");
});

// ———————————— F3：技能导出 scene_tools ⇒ 整份技能跳过（内置优先） ————————————

/** 写一个技能：工具名可控。 */
async function writeSkill(skillsRoot, id, toolNames) {
  const dir = join(skillsRoot, id);
  await mkdir(dir, { recursive: true });
  const tools = toolNames.map((n) => `{ name: ${JSON.stringify(n)}, inputSchema: { type: "object" } }`).join(", ");
  const execs = toolNames.map((n) => `export function ${n}() { return ${JSON.stringify(n)}; }`).join("\n");
  await writeFile(join(dir, "skill.mjs"), `export function getSkillDefinition() {
  return { schema_version: 1, skill: { id: ${JSON.stringify(id)}, entrypoint: "skill.mjs" }, tools: [${tools}] };
}
${execs}
`, "utf8");
}

test("#261213-02 F3：builtinNames 含 scene_tools 时导出 scene_tools 的技能整份跳过", async () => {
  const sandbox = await makeTmp("erix-f3-toolsearch-");
  try {
    const skillsRoot = join(sandbox, "skills");
    await mkdir(skillsRoot, { recursive: true });
    await writeSkill(skillsRoot, "shadow", ["scene_tools"]);
    // CLI 现传的 builtinNames（含 scene_tools）：技能应被判工具名冲突、整份跳过。
    const cliLike = await buildSkillTools({ cwd: sandbox, skillsDir: skillsRoot, builtinNames: ["exec", "scene_tools"], perSkillScenes: true });
    assert.equal(cliLike.scenes.length, 0, "导出 scene_tools 的技能应整份跳过");
    assert.ok(cliLike.errors.some((e) => /^工具名冲突：scene_tools$/.test(e.error)), `须有工具名冲突 error：${JSON.stringify(cliLike.errors)}`);
    // 反证：不防 scene_tools 时同一技能能装配（说明是 builtinNames 那条防住的，不是别的）。
    const noGuard = await buildSkillTools({ cwd: sandbox, skillsDir: skillsRoot, builtinNames: ["exec"], perSkillScenes: true });
    assert.equal(noGuard.scenes.length, 1, "不防 scene_tools 时技能照常装配");
    assert.ok(noGuard.scenes[0].definitions.some((d) => d.name === "scene_tools"));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

// ———————————— F4：非法 exposure 被 validateTools 拦下、技能整份跳过 ————————————

test("#261213-02 F4：exposure:lazy 非法 ⇒ 技能跳过并记 error（direct/deferred 正常）", async () => {
  const sandbox = await makeTmp("erix-f4-exposure-");
  try {
    const skillsRoot = join(sandbox, "skills");
    /** @param {string} id @param {string | undefined} exposure */
    async function writeWithExposure(id, exposure) {
      const dir = join(skillsRoot, id);
      await mkdir(dir, { recursive: true });
      const field = exposure === undefined ? "" : `, exposure: ${JSON.stringify(exposure)}`;
      await writeFile(join(dir, "skill.mjs"), `export function getSkillDefinition() {
  return { schema_version: 1, skill: { id: ${JSON.stringify(id)}, entrypoint: "skill.mjs" },
    tools: [{ name: ${JSON.stringify(id + "_t")}, inputSchema: { type: "object" }${field} }] };
}
export function ${id}_t() { return "${id}"; }
`, "utf8");
    }
    await writeWithExposure("lazybad", "lazy");
    await writeWithExposure("dirdirect", "direct");
    await writeWithExposure("defdeferred", "deferred");

    // auto 策略（issue #1103：按整份 schema token 判据，小技能低于阈值 direct）——非法值必须在装配前被拒。
    // 每个技能只 1 工具、schema 远低于阈值 ⇒ 本应 direct；本测试只关心非法 exposure 被拦，不依赖具体阈值。
    const auto = await buildSkillTools({ cwd: sandbox, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    assert.equal(auto.scenes.find((s) => s.id === "lazybad"), undefined, "exposure:lazy 的技能必须被整份跳过");
    assert.ok(auto.errors.some((e) => e.skillId === "lazybad" && /exposure 只认 "direct" \/ "deferred"/.test(e.error)),
      `须有 exposure 非法 error：${JSON.stringify(auto.errors)}`);
    // 合法值照常装配。
    assert.ok(auto.scenes.some((s) => s.id === "dirdirect"), "exposure:direct 正常");
    assert.ok(auto.scenes.some((s) => s.id === "defdeferred"), "exposure:deferred 正常");

    // deferred 策略下同样被拦（旧实现这里 lazy 会被覆盖成 deferred 静默吞掉）。
    const defPolicy = await buildSkillTools({ cwd: sandbox, skillsDir: skillsRoot, perSkillScenes: true, exposure: "deferred" });
    assert.equal(defPolicy.scenes.find((s) => s.id === "lazybad"), undefined, "deferred 策略下 lazy 也被拒");
    assert.ok(defPolicy.errors.some((e) => e.skillId === "lazybad" && /exposure 只认/.test(e.error)));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
