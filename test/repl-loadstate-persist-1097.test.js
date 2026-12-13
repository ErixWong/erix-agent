// @ts-check
// issue #1097 语义钉：**REPL 的装载状态跨输入保留**（一次 runRepl = 一个持续会话）。
//
// 为什么单独钉这一条：评审时它被当作「可接受的持续会话语义」口头接受，但没有任何测试写下来。
// 未钉住的语义下次谁都能改掉而不自知——改掉之后的表现是「用户在一个 repl 里第二次说话，
// 上一次装载的工具突然不见了」，而这既不会报错也不会进任何 golden。
//
// 判据（走真实装配，只把 provider/loop 换成注入面）：
//   1. 第一次输入时，4 个工具的技能场景 `demo` 的工具**不在**声明集里（deferred 未装载）；
//   2. 第一次输入里模型调 `scene_tools({scene:"demo"})`；
//   3. 第二次输入时，那 4 个工具**在**声明集里 —— 装载状态由同一个 `loadState` 跨输入保留。
//
// 隔离：`--skills-dir` 指到临时目录（loader 只扫那一个目录），`home` 注入临时目录，
// 不碰真实 `~/.erix`。
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runRepl } from "../bin/repl.js";
import { makeTmp } from "./helpers/tmp.js";

/** 一个 4 工具、每工具显式 `exposure:"deferred"` 的技能（issue #1103：不再依赖 auto 阈值）。 */
async function writeSkill(root, id, count) {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  const tools = [];
  const execs = [];
  for (let index = 1; index <= count; index += 1) {
    const name = `${id}_t${index}`;
    tools.push(`      { name: ${JSON.stringify(name)}, description: ${JSON.stringify(`${name} 的描述`)}, `
      + "exposure: 'deferred', inputSchema: { type: 'object', properties: {}, required: [] } }");
    execs.push(`export function ${name}() { return "ok"; }`);
  }
  await writeFile(join(dir, "skill.mjs"), `export function getSkillDefinition() {
  return {
    schema_version: 1,
    skill: { id: ${JSON.stringify(id)}, entrypoint: "skill.mjs", description: "测试场景" },
    tools: [
${tools.join(",\n")}
    ],
  };
}
${execs.join("\n")}
`, "utf8");
}

function collect(stream) {
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(chunk.toString()));
  return () => chunks.join("");
}

test("#1097：REPL 的装载状态跨输入保留（第二次输入仍能看到第一次装载的工具）", async () => {
  const home = await makeTmp("repl-loadstate");
  const skillsDir = join(home, "skills");
  await writeSkill(skillsDir, "demo", 4);
  const mcpConfigPath = join(home, "mcp.json");
  await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {} }), "utf8");

  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  collect(output);
  const errorOutput = new PassThrough();
  collect(errorOutput);

  /** @type {string[][]} */
  const declaredPerInput = [];
  try {
    const run = runRepl(["--skills-dir", skillsDir, "--config", mcpConfigPath], {
      input,
      output,
      errorOutput,
      home,
      notesDir: join(home, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => ({}),
      loop: async (/** @type {any} */ options) => {
        const names = options.tools().map((/** @type {any} */ tool) => tool.name);
        declaredPerInput.push(names);
        if (declaredPerInput.length === 1) {
          // 模拟模型在第一次输入里装载 demo 场景（走真实 executeTool 接线）。
          await options.executeTool({
            id: "call-1",
            name: "scene_tools",
            input: { scene: "demo" },
            context: {},
          });
        }
        return {
          finalText: "done",
          messages: [],
          rounds: 1,
          usage: { input_tokens: 0, output_tokens: 0 },
          compactionStats: [],
        };
      },
    });
    input.end("第一句\n第二句\n/exit\n");
    await run;

    assert.ok(declaredPerInput.length >= 2, `至少两次输入各跑一次 loop，实际 ${declaredPerInput.length}`);
    const first = declaredPerInput[0];
    const second = declaredPerInput[1];
    assert.equal(first.includes("demo_t1"), false, `第一次输入不得含 deferred 工具，实际：${first.join(", ")}`);
    assert.ok(first.includes("scene_tools"), "第一次输入必须含 scene_tools（装载入口）");
    for (const name of ["demo_t1", "demo_t2", "demo_t3", "demo_t4"]) {
      assert.equal(second.includes(name), true,
        `第二次输入必须仍含 ${name}（装载状态跨输入保留是 REPL 的持续会话语义），实际：${second.join(", ")}`);
    }
  } finally {
    input.destroy();
    output.destroy();
    errorOutput.destroy();
    await rm(home, { recursive: true, force: true });
  }
});
