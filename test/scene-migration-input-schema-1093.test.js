// @ts-check
// issue #1093 F7：迁移到 createScene 时声明集（含 inputSchema）必须逐字不变。
//   既有 scene-1093 迁移测试只查了键顺序与 description，没有深比较完整 inputSchema。
//   本文件从 origin/main 取回迁移前的每个工具 inputSchema（见 fixtures/migrated-input-schemas-1093.json，
//   由 `git archive origin/main` 动态导入六个工厂生成，非手抄），对当前六个迁移工厂逐个 deepEqual。
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { createBuiltinRecallTools } from "../src/tools/recall.js";
import { createRecallAskTool } from "../src/tools/recall-ask.js";
import { createBuiltinNotesTools } from "../src/tools/notes.js";
import { createFileTools } from "../src/tools/file-tools.js";
import { createSceneToolsTool } from "../src/tools/scene-tools.js";
import { createDelegateTool } from "../src/tools/delegation/tool.js";
import { makeTmp } from "./helpers/tmp.js";

/**
 * 迁移前的 inputSchema（按工厂 → 工具名）——从 origin/main 生成，逐字钉死。
 *
 * **迁移之后有意改过的几处**（不是手抄漂移，改的时候要在这里记账）：
 *   · `scene_tools`：本单之前不存在（原 `tool_search` 是关键词搜索），这条是「当前基线」；
 *   · `notes.note_take.artifactRef`：原为 `{}`（任何类型都没声明，模型会自己发明形状），
 *     issue #1099 收尾时补成 `{type:"object", description:…}`（写入侧读的是 `.archivePath`）；
 *   · issue #1210 A（工具描述/契约复审）改了**两处** inputSchema，都是「让 schema 说真话」：
 *       - `recall.recall_read.evidenceRef`：description 补上行主键口径（`round_no` + `row_key` + `msg_seq`
 *         三者都必需），并新增 `required: [round_no, row_key, msg_seq, charRange, sha256]`——
 *         与 `evidenceRefShapeError` 运行时强制的字段逐字一致（`bytes` 保持可选）；
 *       - `file_tools.tree`：给 `path` / `depth` 补 `description`（缺省 `.` / 缺省 3、条目上限与深度 marker 口径）。
 *     这两段已由脚本从**当前工厂现生成**写回 fixture（非手抄），其余四段字节不变。
 */
const BEFORE = JSON.parse(
  readFileSync(new URL("./fixtures/migrated-input-schemas-1093.json", import.meta.url), "utf8"),
);

/** @param {any[]} defs @returns {Record<string, unknown>} */
const schemasByName = (defs) => {
  /** @type {Record<string, unknown>} */
  const map = {};
  for (const definition of defs) map[definition.name] = definition.inputSchema;
  return map;
};

test("F7 迁移：createBuiltinRecallTools 的 inputSchema 逐字等于迁移前", () => {
  const { definitions } = createBuiltinRecallTools({ readLedgerRows: () => [] });
  assert.deepEqual(schemasByName(definitions), BEFORE.recall);
});

test("F7 迁移：createRecallAskTool 的 inputSchema 逐字等于迁移前", () => {
  const { definitions } = createRecallAskTool({ readLedgerRows: () => [] });
  assert.deepEqual(schemasByName(definitions), BEFORE.recall_ask);
});

test("F7 迁移：createBuiltinNotesTools 的 inputSchema 逐字等于迁移前", async () => {
  const { definitions } = createBuiltinNotesTools({ notesDir: await makeTmp("f7-notes") });
  assert.deepEqual(schemasByName(definitions), BEFORE.notes);
});

test("F7 迁移：createFileTools 的 inputSchema 逐字等于迁移前", async () => {
  const { definitions } = createFileTools({ cwd: await makeTmp("f7-fs") });
  assert.deepEqual(schemasByName(definitions), BEFORE.file_tools);
});

test("F7 契约：createSceneToolsTool 的 inputSchema 逐字等于当前基线", () => {
  const { definitions } = createSceneToolsTool({});
  assert.deepEqual(schemasByName(definitions), BEFORE.scene_tools);
});

test("F7 迁移：createDelegateTool 的 inputSchema 逐字等于迁移前", async () => {
  const { definitions } = createDelegateTool({
    runChild: async () => ({ ok: true }),
    rosterDir: await makeTmp("f7-deleg"),
  });
  assert.deepEqual(schemasByName(definitions), BEFORE.delegate);
});
