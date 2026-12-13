// @ts-check
// issue #1103：`exposure:"auto"` 的判据是**整份 schema 的 token 估算**，不是工具个数。
// 两个对照场景直接证明判据从「个数」翻成了「token」：
//   · 多工具但 schema 小（8 个工具 ≈300 token）⇒ direct —— 旧的「>3 工具 ⇒ deferred」会误判 deferred；
//   · 单工具但 schema 肥（1 个工具 ≈2,600 token）⇒ deferred —— 旧规则会误判 direct。
// 断言一律走 `estimateToolDefinitionTokens` 与导出的 `AUTO_DEFER_TOKEN_THRESHOLD`，不再提「工具个数」。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildSkillTools, AUTO_DEFER_TOKEN_THRESHOLD } from "../src/skills/loader.js";
import { estimateToolDefinitionTokens } from "../src/tokens.js";
import { makeTmp } from "./helpers/tmp.js";

/**
 * 造一个 `count` 个工具、每个带 `descLen` 长描述的技能；返回它的**原始工具数组**
 * （与 loader 内部 `estimateToolDefinitionTokens(skillEntry.tools)` 同口径，可直接核对 token）。
 * @param {string} skillsRoot
 * @param {string} id
 * @param {number} count
 * @param {number} descLen
 */
async function writeSizedSkill(skillsRoot, id, count, descLen) {
  const dir = join(skillsRoot, id);
  await mkdir(dir, { recursive: true });
  /** @type {Array<{ name: string, description: string, inputSchema: object }>} */
  const raw = [];
  const lits = [];
  const execs = [];
  for (let k = 1; k <= count; k += 1) {
    const name = `${id}_t${k}`;
    const description = "d".repeat(descLen);
    const inputSchema = { type: "object" };
    raw.push({ name, description, inputSchema });
    lits.push(`      { name: ${JSON.stringify(name)}, description: ${JSON.stringify(description)}, inputSchema: ${JSON.stringify(inputSchema)} }`);
    execs.push(`export function ${name}() { return ${JSON.stringify(name)}; }`);
  }
  await writeFile(join(dir, "skill.mjs"), `export function getSkillDefinition() {
  return { schema_version: 1, skill: { id: ${JSON.stringify(id)}, entrypoint: "skill.mjs" }, tools: [
${lits.join(",\n")}
  ] };
}
${execs.join("\n")}
`, "utf8");
  return raw;
}

/** @param {(p:{cwd:string, skillsRoot:string})=>Promise<any>} callback */
async function withSkills(callback) {
  const sandbox = await makeTmp("erix-1103-boundary-");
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

test("#1103 auto 判据是 token 不是个数：多工具小 schema（8 工具 < 阈值）⇒ direct", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    // 8 个工具：旧的「>3 工具 ⇒ deferred」会判 deferred；token 判据下整份 schema 远低于阈值 ⇒ direct。
    const raw = await writeSizedSkill(skillsRoot, "many", 8, 20);
    const tok = estimateToolDefinitionTokens(raw);
    assert.ok(
      tok <= AUTO_DEFER_TOKEN_THRESHOLD,
      `多工具小 schema 的 token 应 ≤ 阈值（实际 ${tok}，阈值 ${AUTO_DEFER_TOKEN_THRESHOLD}）`,
    );
    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    const many = built.scenes.find((/** @type {any} */ s) => s.id === "many");
    assert.ok(many, "应产出 many 场景");
    assert.deepEqual(
      many.definitions.map((/** @type {any} */ d) => d.exposure),
      new Array(8).fill(undefined),
      "多工具但整份 schema 小 ⇒ 全部 direct（不加 exposure 键）",
    );
  });
});

test("#1103 auto 判据是 token 不是个数：单工具肥 schema（1 工具 > 阈值）⇒ deferred", async () => {
  await withSkills(async ({ cwd, skillsRoot }) => {
    // 1 个工具：旧的「≤3 工具 ⇒ direct」会判 direct；超长描述把整份 schema 撑过阈值 ⇒ token 判据下 deferred。
    const raw = await writeSizedSkill(skillsRoot, "fat", 1, 8_000);
    const tok = estimateToolDefinitionTokens(raw);
    assert.ok(
      tok > AUTO_DEFER_TOKEN_THRESHOLD,
      `单工具肥 schema 的 token 应 > 阈值（实际 ${tok}，阈值 ${AUTO_DEFER_TOKEN_THRESHOLD}）`,
    );
    const built = await buildSkillTools({ cwd, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
    const fat = built.scenes.find((/** @type {any} */ s) => s.id === "fat");
    assert.ok(fat, "应产出 fat 场景");
    assert.deepEqual(
      fat.definitions.map((/** @type {any} */ d) => d.exposure),
      ["deferred"],
      "单工具但整份 schema 肥 ⇒ deferred",
    );
  });
});
