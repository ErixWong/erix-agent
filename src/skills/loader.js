// 技能包（skill package）发现 + 校验 + 装配的规范实现（issue #197，从 `bin/skills.js` 搬入）。
//
// 分层规矩（#184 确立）：凡可被 import 的实现住在 `src/`，`bin/` 只做装配与呈现。
// ADR-008 把技能定位为「用户自己的脚本、in-process 动态 import」，且技能工具定义用的就是
// 本库的 `ToolSchema`——所以 loader 属于**机制**而非 CLI 政策。公开导出并入既有的
// `erix-agent/tools` 子路径（`src/tools/index.js` 转出），**不新增 `./skills` 子路径**：
// 打包面不扩，宿主本来就读 `./tools`。CLI 的 `erix skills` 与 repl `/skills` 经
// `bin/skills.js`（薄装配 + re-export）走进来，行为逐字不变。
//
// ⚠ 内置技能目录必须由调用方显式传 `bundledDir`——**库内一律不猜路径**。
// 搬走的那份实现原先写的是 `path.resolve(new URL("../skills/", import.meta.url))`：同一个
// 相对层级在 `bin/` 里恰好命中 `<pkg>/skills`，换到 `src/skills/` 就变味，宿主从 npm 包
// 装出来的层级又是另一套；歪掉的症状是「内置技能静默发现不到」而不是报错，最难查。
// 因此这里不留任何 `import.meta.url` 派生的默认值：
//   · CLI 侧（`bin/skills.js`）显式传自己的 `../skills`；
//   · 宿主传自己那一份；不传（`undefined`/`null`/空串）= 内置根完全不参与发现。
// 反证断言见 `test/skills.test.js`（同一 loader 喂两个不同 `bundledDir`、不传时内置根缺席）
// 与 `test/contract/skills-loader.js`（内置目录由参数决定）。

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createToolRegistry } from "../tools/registry.js";
import { createScene } from "../tools/scene.js";
import { estimateToolDefinitionTokens } from "../tokens.js";

const DEFAULT_ENTRYPOINT = "skill.mjs";

/**
 * issue #1103：`exposure: "auto"` 的 token 阈值（取代 #1097 的「工具个数 > 3」判据）。
 *
 * 懒加载（第 k 轮经 `scene_tools` 装载）省下的是「未装载的那几轮每轮都带的 schema 开销」
 * `T × (R − k)`，代价是装载本身多出的 `一次往返 ≈ 6,000 input token`（实测 5 轮 / 29,756）。
 * 划算 ⇔ `T × k > 6,000`。取 `k = 3`（模型通常第 3 轮才轮到用某场景）⇒ `T > 2,000` 才值得 defer。
 * 因此 `auto` 只对 schema > 2,000 token 的「肥场景」懒加载；小技能（todo 254、getTime 49）
 * 默认 direct——要给小技能走懒加载必须在 manifest 里**显式**写 `exposure: "deferred"`。
 */
export const AUTO_DEFER_TOKEN_THRESHOLD = 2_000;

function isDirectory(directory) {
  try {
    return statSync(directory).isDirectory();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function errorMessage(error) {
  return error?.message ?? String(error);
}

function normalizeRoot(directory) {
  return path.resolve(String(directory));
}

/** `bundledDir` 未给（undefined/null/空串）时返回 undefined：内置根不参与发现。 */
function bundledRoot(bundledDir) {
  if (bundledDir === undefined || bundledDir === null || bundledDir === "") return undefined;
  return normalizeRoot(bundledDir);
}

function assertEntrypoint(root, entrypoint) {
  if (typeof entrypoint !== "string" || entrypoint.trim() === "") {
    throw new Error("技能 entrypoint 必须是非空相对路径");
  }
  if (path.isAbsolute(entrypoint)) {
    throw new Error(`技能 entrypoint 必须是相对路径：${entrypoint}`);
  }

  const normalized = path.normalize(entrypoint);
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
    throw new Error(`技能 entrypoint 逃逸技能目录：${entrypoint}`);
  }

  const entrypointPath = path.resolve(root, normalized);
  if (!existsSync(entrypointPath)) {
    throw new Error(`技能 entrypoint 不存在：${entrypoint}`);
  }
  return normalized;
}

function validateTools(tools) {
  if (!Array.isArray(tools)) {
    throw new Error("技能 tools 必须是数组");
  }
  if (tools.length === 0) {
    throw new Error("技能 tools 不能为空");
  }

  const names = new Set();
  for (const [index, tool] of tools.entries()) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      throw new Error(`技能 tools[${index}] 必须是对象`);
    }
    if (typeof tool.name !== "string" || tool.name.trim() === "") {
      throw new Error(`技能 tools[${index}].name 必须是非空字符串`);
    }
    if (names.has(tool.name)) {
      throw new Error(`技能工具名称重复：${tool.name}`);
    }
    names.add(tool.name);

    if (
      !Object.prototype.hasOwnProperty.call(tool, "inputSchema")
      || !tool.inputSchema
      || typeof tool.inputSchema !== "object"
      || Array.isArray(tool.inputSchema)
    ) {
      throw new Error(`技能 tools[${index}].inputSchema 必须存在且为对象`);
    }
    if (tool.description !== undefined && typeof tool.description !== "string") {
      throw new Error(`技能 tools[${index}].description 必须是字符串`);
    }
    // issue #261213-02 F4：`exposure` 若写了就只能是 "direct" / "deferred"。非法值（如 "lazy"）以前不在
    // 这里拦，会先被 `exposureFieldFor` 的策略覆盖掉（策略 deferred、或 auto 且 schema > 阈值 ⇒ 改写成
    // "deferred"，issue #1103 起判据是 token 而非工具个数），到不了 `createScene` 的校验 ⇒ 非法值被静默
    // 吞掉。与「非法值交给 createScene 抛错」的注释也不符——所以在本处直接抛，该技能按既有口径整份跳过。
    if (tool.exposure !== undefined && tool.exposure !== "direct" && tool.exposure !== "deferred") {
      throw new Error(
        `技能 tools[${index}].exposure 只认 "direct" / "deferred"，收到 ${JSON.stringify(tool.exposure)}`,
      );
    }
  }
  return tools;
}

function validateDefinition(definition, root) {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
    throw new Error("技能定义必须是对象");
  }
  if (definition.schema_version !== 1) {
    throw new Error(`不支持的技能 schema_version：${definition.schema_version}`);
  }
  if (!definition.skill || typeof definition.skill !== "object" || Array.isArray(definition.skill)) {
    throw new Error("技能定义必须包含 skill 对象");
  }

  const skillId = definition.skill.id;
  if (typeof skillId !== "string" || skillId.trim() === "") {
    throw new Error("技能 skill.id 必须是非空字符串");
  }
  const description = typeof definition.skill.description === "string"
    ? definition.skill.description
    : undefined;
  const entrypoint = assertEntrypoint(root, definition.skill.entrypoint);
  const tools = validateTools(definition.tools);
  return { skillId, entrypoint, tools, description };
}

async function importSkillModule(root, entrypoint = DEFAULT_ENTRYPOINT) {
  const validatedEntrypoint = assertEntrypoint(root, entrypoint);
  const modulePath = path.join(root, validatedEntrypoint);
  if (!existsSync(modulePath)) {
    throw new Error(`技能入口文件不存在：${validatedEntrypoint}`);
  }
  return import(pathToFileURL(modulePath).href);
}

async function loadSkillWithModule(dir) {
  const root = normalizeRoot(dir);
  const descriptorModule = await importSkillModule(root);

  if (typeof descriptorModule.getSkillDefinition === "function") {
    const definition = await descriptorModule.getSkillDefinition();
    const loaded = validateDefinition(definition, root);
    const skillModule = loaded.entrypoint === DEFAULT_ENTRYPOINT
      ? descriptorModule
      : await importSkillModule(root, loaded.entrypoint);
    return { ...loaded, module: skillModule };
  }

  if (typeof descriptorModule.getTools === "function") {
    const tools = validateTools(await descriptorModule.getTools());
    return {
      skillId: path.basename(root),
      entrypoint: DEFAULT_ENTRYPOINT,
      tools,
      module: descriptorModule,
    };
  }

  throw new Error("技能模块必须导出 getSkillDefinition() 或 getTools()");
}

/**
 * Return the existing global and project skill directories.
 *
 * `skillsDir` is an explicit single-directory override used by the CLI.
 * `bundledDir` is the caller-owned bundled skill root (see the file header); it
 * is appended last and is skipped entirely when not supplied.
 */
export function skillDirectories({
  home = homedir(),
  cwd = process.cwd(),
  skillsDir,
  bundledDir,
} = {}) {
  const bundled = bundledRoot(bundledDir);
  const candidates = skillsDir === undefined
    ? [
      path.join(normalizeRoot(home), ".erix", "skills"),
      path.join(normalizeRoot(cwd), ".erix", "skills"),
      ...(bundled ? [bundled] : []),
    ]
    : [path.resolve(normalizeRoot(cwd), String(skillsDir))];

  return [...new Set(candidates.map(normalizeRoot))].filter(isDirectory);
}

/**
 * Discover first-level skill directories. Project entries replace global
 * entries with the same directory id, and global entries replace bundled ones.
 *
 * `bundledDir` (caller-owned, see the file header) is scanned **first**, so a
 * bundled skill always loses a same-id contest with a user or project skill —
 * the historical CLI precedence.
 */
export function discoverSkills({ home, cwd, skillsDir, bundledDir } = {}) {
  const bundled = bundledRoot(bundledDir);
  const discovered = new Map();
  const errors = [];
  const candidates = skillsDir === undefined
    ? [
      ...(bundled ? [bundled] : []),
      path.join(normalizeRoot(home ?? homedir()), ".erix", "skills"),
      path.join(normalizeRoot(cwd ?? process.cwd()), ".erix", "skills"),
    ]
    : [path.resolve(normalizeRoot(cwd ?? process.cwd()), String(skillsDir))];

  for (const directory of [...new Set(candidates.map(normalizeRoot))]) {
    let entries;
    try {
      if (!isDirectory(directory)) continue;
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      errors.push({
        skillId: path.basename(directory),
        dir: directory,
        error: errorMessage(error),
      });
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        discovered.set(entry.name, {
          dir: path.join(directory, entry.name),
          id: entry.name,
        });
      }
    }
  }
  const result = [...discovered.values()];
  Object.defineProperty(result, "errors", {
    value: errors,
    enumerable: false,
  });
  return result;
}

export async function loadSkill(dir) {
  const loaded = await loadSkillWithModule(dir);
  const result = {
    skillId: loaded.skillId,
    entrypoint: loaded.entrypoint,
    tools: loaded.tools,
  };
  // issue #1097：description 只在**技能确实写了**时才进返回形状——缺省路径的形状必须与今天逐字相同
  // （契约测试 deepEqual `loadSkill` 的返回，多一个 `description: undefined` 键就会红）。
  if (loaded.description !== undefined) result.description = loaded.description;
  return result;
}

export async function loadAllSkills({ home, cwd, skillsDir, bundledDir } = {}) {
  const skills = [];
  const errors = [];
  const discovered = discoverSkills({ home, cwd, skillsDir, bundledDir });
  errors.push(...(discovered.errors ?? []));
  for (const candidate of discovered) {
    try {
      const loaded = await loadSkill(candidate.dir);
      const entry = {
        skillId: loaded.skillId,
        entrypoint: loaded.entrypoint,
        tools: loaded.tools,
        dir: candidate.dir,
      };
      // 同 loadSkill：description 缺席时不留 `undefined` 键，保持既有形状逐字不变。
      if (loaded.description !== undefined) entry.description = loaded.description;
      skills.push(entry);
    } catch (error) {
      errors.push({
        skillId: candidate.id,
        dir: candidate.dir,
        error: errorMessage(error),
      });
    }
  }
  return { skills, errors };
}

/**
 * 同名冲突一次性告警（issue #65）：builtin 优先，skill 版本被 buildSkillTools 以
 * 「工具名冲突」错误跳过。chat/repl 装配路径各调用一次，多个冲突合并为一行。
 */
export function warnBuiltinToolConflicts(errors, { warn = (msg) => console.error(msg) } = {}) {
  const conflicts = (Array.isArray(errors) ? errors : []).filter((item) => (
    item && typeof item.error === "string" && item.error.startsWith("工具名冲突：")
  ));
  if (conflicts.length === 0) return;
  const details = conflicts
    .map((item) => `${item.skillId}（${item.error.slice("工具名冲突：".length)}）`)
    .join("；");
  warn(`提示：skill 工具与内置工具同名，已采用内置实现，skill 版本已忽略：${details}`);
}

/**
 * 决定单个工具进场景时要写的 `exposure` 字段值（issue #1097）。
 * 返回 `"deferred"` / `"direct"` ⇒ 写该字面量；返回 `undefined` ⇒ **不加** `exposure` 键（即 direct）。
 * 优先级：技能 manifest 里该工具**显式写了合法 `exposure`** 时直接沿用（覆盖策略）；
 * 否则按 `exposure` 策略：`"deferred"` ⇒ deferred；`"auto"` ⇒ 该技能整份 schema 的 token 估算
 * `estimateToolDefinitionTokens(tools)` **> {@link AUTO_DEFER_TOKEN_THRESHOLD}（2,000）** 用 deferred、
 * ≤ 阈值用 direct（不加键，issue #1103 把 #1097 的「工具个数 > 3」换成按成本的 token 判据）；
 * 其余（含缺省 `"direct"`）⇒ 不加键。缺省不加键 ⇒ 缺省路径的 definitions 与
 * 今天逐字一致（今天没有任何技能工具带 exposure 键）。
 * @param {{ exposure?: unknown }} tool 技能 manifest 里的原始工具条目
 * @param {"direct" | "deferred" | "auto"} policy buildSkillTools 的 exposure 策略
 * @param {number} defTokens 该技能整份工具 schema 的 token 估算（`auto` 判据，issue #1103）
 * @returns {"direct" | "deferred" | undefined}
 */
function exposureFieldFor(tool, policy, defTokens) {
  // manifest 显式覆盖优先：只认合法值（非法值已在 validateTools 里拒绝、该技能整份跳过），
  // 因此这里只需判两个合法字面量；不合法的情况不会走到这里。
  if (tool.exposure === "direct" || tool.exposure === "deferred") return tool.exposure;
  if (policy === "deferred") return "deferred";
  if (policy === "auto") return defTokens > AUTO_DEFER_TOKEN_THRESHOLD ? "deferred" : undefined;
  return undefined;
}

/**
 * issue #1097：技能装配的两个返回形状。
 *   · 缺省（`perSkillScenes` 不为真）：一个 `skills` 场景 —— `{ ...scene, errors }`，与今天逐字相同
 *     （`exposure` 缺省 `"direct"` ⇒ 不加 exposure 键）。既有消费者与契约测试据此不变。
 *   · `perSkillScenes: true`：一技能一场景 —— `{ scenes, conflicts, errors }`，每个技能一个
 *     `createScene({ id: 技能 id, summary: 技能 description（缺则回落 id）, tools })`；工具是否 deferred
 *     由 `exposure` 策略决定（`"auto"` = 整份 schema token > 2,000 ⇒ deferred，否则 direct），单工具可在 manifest 显式覆盖。
 * @param {{
 *   home?: string, cwd?: string, skillsDir?: string, bundledDir?: string,
 *   excludeSkillIds?: string[] | Set<string>, builtinNames?: string[] | Set<string>,
 *   perSkillScenes?: boolean, exposure?: "direct" | "deferred" | "auto",
 * }} [options]
 */
export async function buildSkillTools({
  home,
  cwd,
  skillsDir,
  bundledDir,
  excludeSkillIds = [],
  builtinNames = [],
  perSkillScenes = false,
  exposure = "direct",
} = {}) {
  const loaded = await loadAllSkills({ home, cwd, skillsDir, bundledDir });
  const errors = [...loaded.errors];
  const builtinNameSet = new Set(
    builtinNames instanceof Set
      ? builtinNames
      : Array.isArray(builtinNames) ? builtinNames : [],
  );
  const usedNames = new Set(builtinNameSet);
  const excludedSkills = new Set(excludeSkillIds);
  /** @type {Array<{ skillId: string, dir: string, description?: string, tools: any[], module: any }>} */
  const accepted = [];
  /** @type {Array<{ skillId: string, dir: string, error: string }>} */
  const conflicts = [];

  for (const skill of loaded.skills) {
    if (excludedSkills.has(skill.skillId)) continue;
    const conflictNames = skill.tools
      .map((tool) => tool.name)
      .filter((name) => usedNames.has(name));
    if (conflictNames.length > 0) {
      const record = {
        skillId: skill.skillId,
        dir: skill.dir,
        error: `工具名冲突：${conflictNames.join("、")}`,
      };
      errors.push(record);
      conflicts.push(record);
      continue;
    }

    let skillModule;
    try {
      skillModule = await importSkillModule(skill.dir, skill.entrypoint);
    } catch (error) {
      errors.push({
        skillId: skill.skillId,
        dir: skill.dir,
        error: errorMessage(error),
      });
      continue;
    }
    const missingExecutors = skill.tools
      .map((tool) => tool.name)
      .filter((name) => typeof skillModule[name] !== "function");
    if (missingExecutors.length > 0) {
      errors.push({
        skillId: skill.skillId,
        dir: skill.dir,
        error: `技能模块缺少工具执行函数：${missingExecutors.join("、")}`,
      });
      continue;
    }

    for (const tool of skill.tools) usedNames.add(tool.name);
    accepted.push({
      skillId: skill.skillId,
      dir: skill.dir,
      description: skill.description,
      tools: skill.tools,
      module: skillModule,
    });
  }

  // 把一个技能的「原始工具条目 + 模块」包成已绑定 execute 的场景工具条目：execute 走本技能自己的
  // registry（保住输入校验，与今天逐字一致的口径），exposure 按策略决定（详见 exposureFieldFor）。
  /** @param {{ tools: any[], module: any }} skillEntry */
  function bindSkillTools(skillEntry) {
    // issue #1103：`auto` 判据是整份 schema 的 token 估算，不是工具个数——一个技能算一次。
    // **只在 auto 时算**：显式 direct/deferred 用不到这个数，没必要为它投影+序列化整份 schema。
    const defTokens = exposure === "auto" ? estimateToolDefinitionTokens(skillEntry.tools) : 0;
    /** @type {Record<string, (input: any, context: any) => any>} */
    const executors = {};
    for (const tool of skillEntry.tools) {
      executors[tool.name] = (input, context) => skillEntry.module[tool.name](input, context);
    }
    const registry = createToolRegistry({ executors, schemas: skillEntry.tools });
    return skillEntry.tools.map((tool) => {
      const execute = (input, context) => registry.executeTool(tool.name, input, context);
      const field = exposureFieldFor(tool, exposure, defTokens);
      // 用字面量写 deferred / direct 两条路径（`grep 'exposure: "deferred"'` 能命中的真实声明点）；
      // 缺省 direct（auto 小技能）时 field === undefined ⇒ 不加键，与今天逐字一致。
      if (field === "deferred") return { ...tool, exposure: "deferred", execute };
      if (field === "direct") return { ...tool, exposure: "direct", execute };
      return { ...tool, execute };
    });
  }

  if (perSkillScenes) {
    const scenes = accepted.map((skillEntry) => createScene({
      id: skillEntry.skillId,
      summary: skillEntry.description ?? skillEntry.skillId,
      tools: bindSkillTools(skillEntry),
    }));
    return { scenes, conflicts, errors };
  }

  // 缺省：一个 `skills` 场景（与今天逐字一致——exposure 缺省 "direct" ⇒ bindSkillTools 不加 exposure 键）。
  // execute 已在 bindSkillTools 里逐工具绑到本技能 registry（保住输入校验），createScene 直接分发这些 execute。
  const flatTools = accepted.flatMap((skillEntry) => bindSkillTools(skillEntry));
  const scene = createScene({
    id: "skills",
    summary: "技能包提供的工具",
    tools: flatTools,
  });
  return { ...scene, errors };
}
