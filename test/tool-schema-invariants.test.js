// @ts-check
// 横切不变量：**所有**工具定义的 schema 形状必须成立。
//
// 为什么单开一个文件（issue #1099 收尾）：`scene_tools` 的 `scene` 属性曾经**只有 description、没有 type**，
// 于是真机上模型把数组序列化成字符串 `'["stats","strings"]'` 传过来，白烧两轮。这不是任何一条分支没被
// 覆盖（覆盖率 96%），而是「形状」没人扫。这里把形状判据集中到一处：新增工具自动被覆盖，不需要谁记得写。
//
// 判据（全部机械可判）：
//   1. 每个定义是对象，`name` 是非空字符串且在一个工厂内唯一；
//   2. `description` 是非空字符串；
//   3. `inputSchema` 是对象，`type === "object"`，`properties` 是对象；
//   4. **每个 property 要么有 `type`，要么有 `anyOf`/`oneOf`/`allOf`/`$ref`**（缺了就报——这是那次真机 bug）；
//   5. `required`（若有）是字符串数组，且每个名字都在 `properties` 里；
//   6. `exposure`（若有）只认 `direct`/`deferred`；`replay`（若有）只认 `safe`/`unsafe`；
//   7. 整个定义能 JSON 序列化（不能带函数/循环）。
//
// 报告方式：**收集全部违规再一次性断言**，一次跑完能看到所有问题，而不是撞到第一个就停。
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  createFileTools,
  createBuiltinNotesTools,
  createBuiltinRecallTools,
  createRecallAskTool,
  createDelegateTool,
  createSceneToolsTool,
} from "../src/tools/index.js";
import { buildSkillTools } from "../src/skills/loader.js";
import { makeTmp } from "./helpers/tmp.js";

/** 造一个带工具的技能目录（fixture 技能的 inputSchema 也要过同一套形状判据）。 */
async function writeSkill(root, id, count, exposure) {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  const tools = [];
  const execs = [];
  for (let index = 1; index <= count; index += 1) {
    const name = `${id}_t${index}`;
    tools.push(`      { name: ${JSON.stringify(name)}, description: ${JSON.stringify(`${name} 的描述`)}, `
      + (exposure === undefined ? "" : `exposure: ${JSON.stringify(exposure)}, `)
      + "inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }");
    execs.push(`export function ${name}() { return "ok"; }`);
  }
  await writeFile(join(dir, "skill.mjs"), `export function getSkillDefinition() {
  return {
    schema_version: 1,
    skill: { id: ${JSON.stringify(id)}, entrypoint: "skill.mjs" },
    tools: [
${tools.join(",\n")}
    ],
  };
}
${execs.join("\n")}
`, "utf8");
}

/** 递归找出 wire 投影里的函数（JSON.stringify 会静默丢掉它们，所以必须显式查）。 */
function findFunctions(value, path, out = []) {
  if (typeof value === "function") {
    out.push(`${path}: wire 投影里不能有函数`);
    return out;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) findFunctions(item, `${path}[${index}]`, out);
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) findFunctions(item, `${path}.${key}`, out);
  }
  return out;
}

/**
 * 递归检查一个 schema 节点里的每个 property（顶层 + `items` / `additionalProperties` 里的嵌套对象）。
 * 顶层判据之外，嵌套层同样要求「有 type 或组合子」——否则 `items: { properties: { x: {} } }` 会漏过去。
 */
function schemaViolations(schema, where, out, depth = 0) {
  if (depth > 6 || schema === null || typeof schema !== "object") return out;
  const properties = schema.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const [key, property] of Object.entries(properties)) {
      const typed = property !== null && typeof property === "object"
        && (property.type !== undefined
          || property.anyOf !== undefined
          || property.oneOf !== undefined
          || property.allOf !== undefined
          || property.$ref !== undefined);
      if (!typed) out.push(`${where}: 属性 \`${key}\` 既没有 type 也没有 anyOf/oneOf/allOf/$ref`);
      schemaViolations(property, `${where}.${key}`, out, depth + 1);
    }
  }
  schemaViolations(schema.items, `${where}[]`, out, depth + 1);
  schemaViolations(schema.additionalProperties, `${where}{}`, out, depth + 1);
  return out;
}

/** 收集一个定义的形状违规（返回字符串数组，空数组 = 合规）。 */
function violationsOf(definition, label) {
  /** @type {string[]} */
  const out = [];
  const where = `${label}.${definition?.name ?? "(无 name)"}`;
  if (definition === null || typeof definition !== "object" || Array.isArray(definition)) {
    return [`${where}: 定义必须是对象`];
  }
  if (typeof definition.name !== "string" || definition.name === "") out.push(`${where}: name 必须是非空字符串`);
  if (typeof definition.description !== "string" || definition.description === "") {
    out.push(`${where}: description 必须是非空字符串`);
  }
  const schema = definition.inputSchema;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    out.push(`${where}: inputSchema 必须是对象`);
    return out;
  }
  if (schema.type !== "object") out.push(`${where}: inputSchema.type 必须是 "object"（实际 ${JSON.stringify(schema.type)}）`);
  const properties = schema.properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
    out.push(`${where}: inputSchema.properties 必须是对象`);
  } else {
    // ← 递归版包含这条：没有 type 时模型会自己发明形状（issue #1099 真机踩过）。
    schemaViolations(schema, where, out);
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) {
      out.push(`${where}: required 必须是数组`);
    } else {
      for (const name of schema.required) {
        if (typeof name !== "string") out.push(`${where}: required 里只能有字符串`);
        else if (!properties || !Object.hasOwn(properties, name)) {
          out.push(`${where}: required 里的 \`${name}\` 不在 properties 中`);
        }
      }
    }
  }
  if (definition.exposure !== undefined && definition.exposure !== "direct" && definition.exposure !== "deferred") {
    out.push(`${where}: exposure 只认 direct/deferred（实际 ${JSON.stringify(definition.exposure)}）`);
  }
  if (definition.replay !== undefined && definition.replay !== "safe" && definition.replay !== "unsafe") {
    out.push(`${where}: replay 只认 safe/unsafe（实际 ${JSON.stringify(definition.replay)}）`);
  }
  // 第七条：**模型可见的 wire 投影**里不能带函数。`JSON.stringify` 会静默丢掉函数值
  // （技能场景的定义本身带 `execute`），所以只看投影、并显式查函数——不能靠 stringify 兜。
  const wire = {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    ...(definition.exposure === undefined ? {} : { exposure: definition.exposure }),
    ...(definition.replay === undefined ? {} : { replay: definition.replay }),
  };
  const functionPaths = findFunctions(wire, where);
  if (functionPaths.length > 0) out.push(...functionPaths);
  try {
    JSON.stringify(wire);
  } catch (error) {
    out.push(`${where}: wire 投影不能 JSON 序列化（${error?.message ?? String(error)}）`);
  }
  return out;
}

test("横切不变量：所有工厂产出的每个工具定义都过同一套 schema 形状判据", async (t) => {
  const tmp = await makeTmp("invariants");
  const skillsRoot = join(tmp, "skills");
  await mkdir(skillsRoot, { recursive: true });
  await writeSkill(skillsRoot, "demo", 3);
  // 显式 `deferred`：issue #1103 起 `auto` 按 token 判（这几个小 schema 不会过阈值），
  // 所以想覆盖 **deferred 元数据**的形状就必须显式标——否则这个夹具会静默失去覆盖力。
  await writeSkill(skillsRoot, "demo4", 4, "deferred");

  /** @type {Array<{ label: string, definitions: any[] }>} */
  const surfaces = [
    { label: "file-tools", definitions: createFileTools({ cwd: tmp }).definitions },
    { label: "notes", definitions: createBuiltinNotesTools({ notesDir: tmp }).definitions },
    { label: "recall", definitions: createBuiltinRecallTools({ readLedgerRows: () => [] }).definitions },
    { label: "recall_ask", definitions: createRecallAskTool({ readLedgerRows: () => [] }).definitions },
    {
      label: "delegate",
      definitions: createDelegateTool({ runChild: async () => ({ ok: true }), rosterDir: tmp }).definitions,
    },
    { label: "scene_tools", definitions: createSceneToolsTool({}).definitions },
  ];

  const skills = await buildSkillTools({ cwd: tmp, skillsDir: skillsRoot, perSkillScenes: true, exposure: "auto" });
  for (const scene of skills.scenes) {
    surfaces.push({ label: `skill:${scene.id}`, definitions: scene.definitions });
  }

  /** @type {string[]} */
  const violations = [];
  let total = 0;
  for (const surface of surfaces) {
    const names = new Set();
    for (const definition of surface.definitions) {
      total += 1;
      violations.push(...violationsOf(definition, surface.label));
      if (typeof definition?.name === "string") {
        if (names.has(definition.name)) violations.push(`${surface.label}.${definition.name}: 同一工厂内工具名重复`);
        names.add(definition.name);
      }
    }
  }

  assert.ok(total > 10, `至少要扫到 10 个工具定义才算真扫过（实际 ${total}）`);
  assert.deepEqual(violations, [], `形状违规：\n${violations.join("\n")}`);
  t.diagnostic(`扫过 ${surfaces.length} 个工具面、${total} 个工具定义`);
});

test("横切不变量：判据本身能抓到「属性没有 type」（防这个文件自己变成摆设）", () => {
  const bad = {
    name: "x",
    description: "d",
    inputSchema: { type: "object", properties: { scene: { description: "只有描述" } }, required: ["scene"] },
  };
  const found = violationsOf(bad, "self-check");
  assert.equal(found.length, 1, `应恰好报 1 条，实际：${JSON.stringify(found)}`);
  assert.match(found[0], /属性 `scene` 既没有 type 也没有 anyOf/u);
});

// ── 评审二轮：判据自身的边界（防「只查存在、不查形状」）──────────────────────────────
test("横切不变量：嵌套 items 里的空属性也要被抓到（不能只扫顶层）", () => {
  const bad = {
    name: "x",
    description: "d",
    inputSchema: {
      type: "object",
      properties: { rows: { type: "array", items: { type: "object", properties: { cell: {} } } } },
    },
  };
  const found = violationsOf(bad, "nested");
  assert.equal(found.length, 1, `应恰好报 1 条，实际：${JSON.stringify(found)}`);
  assert.match(found[0], /rows\[\]/u, `违规路径要点到嵌套层，实际：${found[0]}`);
});

test("横切不变量：wire 投影里带函数要被抓到（JSON.stringify 会静默丢掉函数）", () => {
  const bad = {
    name: "x",
    description: "d",
    inputSchema: { type: "object", properties: { a: { type: "string" } } },
  };
  const withFunction = { ...bad, execute: () => "ok" };
  // execute 在定义上是允许的（场景工具带执行体），**wire 投影**里才不许出现 ⇒ 这里应当通过。
  assert.deepEqual(violationsOf(withFunction, "with-exec"), []);
  // 但 schema 里混进函数就必须报（那会进 prompt 的 wire 投影）。
  const poisoned = { ...bad, inputSchema: { type: "object", properties: { a: { type: "string", default: () => 1 } } } };
  const found = violationsOf(poisoned, "poisoned");
  assert.ok(found.some((line) => /wire 投影里不能有函数/u.test(line)), `应报函数，实际：${JSON.stringify(found)}`);
});
