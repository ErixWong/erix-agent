// @ts-check
// issue #1194：CLI（`erix chat` / `erix repl`）默认工具面必须挂 `recall_read` / `recall_ask`——
// 折叠了要能回忆。本文件钉住五条判据：
//   ① chat 与 repl 的默认工具面都含 recall_read 与 recall_ask；
//   ② 两个都在最终工具面上时 `capabilities.ports.recallProvider` 接到主 provider（缺一不接）；
//   ③ `--tools recall_read,recall_ask` 白名单认得这两个名字（不被当未知工具）；
//   ④ 技能场景 id 撞 `recall` / `recall_ask` 会抛（内置 id 保留，不静默覆盖）；
//   ⑤ 端口真接上后 `recall_ask` 调用不再回 unavailable（端口可用性断言）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runChat } from "../bin/cli.js";
import { runRepl } from "../bin/repl.js";
import { assembleCliScenes, createCliTools } from "../bin/tools.js";
import { createScene } from "../src/tools/scene.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";

/** 每个用例必须注入空 MCP 配置，彻底与真实 home 隔离。 */
async function writeEmptyMcpConfig(dir) {
  const configPath = join(dir, "mcp.json");
  await mkdir(dir, { recursive: true });
  await writeFile(configPath, JSON.stringify({ mcpServers: {} }), "utf8");
  return configPath;
}

/** 工具面名字（loopOptions.tools 是函数口径）。 */
function surfaceNames(options) {
  const tools = typeof options.tools === "function" ? options.tools() : options.tools;
  return (tools ?? []).map((tool) => tool.name);
}

/** 统一的 loop 桩（只捕获 options，不真跑引擎）。 */
function captureLoop(onCapture) {
  return async (options) => {
    onCapture(options);
    return {
      finalText: "done",
      messages: [],
      rounds: 1,
      truncated: false,
      usage: { input_tokens: 0, output_tokens: 0 },
      compactionStats: [],
    };
  };
}

test("① chat 默认工具面含 recall_read / recall_ask，② 并接上 recallProvider 端口", async () => {
  const dir = await makeTmp("erix-recall-chat-");
  const provider = createFakeProvider([]);
  let captured;
  await runChat({
    prompt: "hi",
    session: "recall-chat",
    dir,
    notesDir: join(dir, "notes"),
    skillsDir: join(dir, "skills"),
    configPath: await writeEmptyMcpConfig(dir),
    provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    maxRounds: 2,
    idleTimeout: 0,
    toolOutput: () => {},
    loop: captureLoop((options) => { captured = options; }),
  });

  assert.ok(captured, "loop 必须被调用");
  const names = surfaceNames(captured);
  assert.ok(names.includes("recall_read"), `chat 默认面必须含 recall_read，实际：${names.join(",")}`);
  assert.ok(names.includes("recall_ask"), `chat 默认面必须含 recall_ask，实际：${names.join(",")}`);
  assert.equal(
    captured.capabilities?.ports?.recallProvider,
    provider,
    "两个回忆工具都在面上 ⇒ recallProvider 端口必须就是主 provider",
  );
});

test("① repl 默认工具面含 recall_read / recall_ask，② 并接上 recallProvider 端口", async () => {
  const dir = await makeTmp("erix-recall-repl-");
  const provider = createFakeProvider([]);
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let captured;

  const run = runRepl(
    ["--session", "recall-repl", "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
    {
      input,
      output,
      errorOutput,
      sessionDir: dir,
      home: dir,
      notesDir: join(dir, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => provider,
      loop: captureLoop((options) => { captured = options; }),
    },
  );
  input.end("hi\n/exit\n");
  await run;

  assert.ok(captured, "loop 必须被调用");
  const names = surfaceNames(captured);
  assert.ok(names.includes("recall_read"), `repl 默认面必须含 recall_read，实际：${names.join(",")}`);
  assert.ok(names.includes("recall_ask"), `repl 默认面必须含 recall_ask，实际：${names.join(",")}`);
  assert.equal(
    captured.capabilities?.ports?.recallProvider,
    provider,
    "两个回忆工具都在面上 ⇒ recallProvider 端口必须就是主 provider",
  );
});

test("③ chat：--tools recall_read,recall_ask 认得这两个名字（不告未知工具）且仍接端口", async () => {
  const dir = await makeTmp("erix-recall-chat-allow-");
  const provider = createFakeProvider([]);
  let captured;
  /** @type {string[]} */
  const errors = [];
  const originalError = console.error;
  console.error = (line) => { errors.push(String(line)); };
  try {
    await runChat({
      prompt: "hi",
      session: "recall-chat-allow",
      dir,
      notesDir: join(dir, "notes"),
      skillsDir: join(dir, "skills"),
      configPath: await writeEmptyMcpConfig(dir),
      provider,
      config: { model: "fake-model", maxOutputTokens: 1000 },
      maxRounds: 2,
      idleTimeout: 0,
      toolOutput: () => {},
      tools: "recall_read,recall_ask",
      loop: captureLoop((options) => { captured = options; }),
    });
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(
    errors.filter((line) => /未知工具/u.test(line)),
    [],
    `白名单不该把回忆工具当未知名：${errors.join(" | ")}`,
  );
  const names = surfaceNames(captured);
  assert.deepEqual([...names].sort(), ["recall_ask", "recall_read"], "白名单过滤后只剩这两个");
  assert.equal(captured.capabilities?.ports?.recallProvider, provider, "两个都在 ⇒ 端口照接");

  // 反证：只放行 recall_read（半个回忆面）⇒ 不接端口（两个都在才算挂上）。
  const dirHalf = await makeTmp("erix-recall-chat-half-");
  let capturedHalf;
  await runChat({
    prompt: "hi",
    session: "recall-chat-half",
    dir: dirHalf,
    notesDir: join(dirHalf, "notes"),
    skillsDir: join(dirHalf, "skills"),
    configPath: await writeEmptyMcpConfig(dirHalf),
    provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    maxRounds: 2,
    idleTimeout: 0,
    toolOutput: () => {},
    tools: "recall_read",
    loop: captureLoop((options) => { capturedHalf = options; }),
  });
  assert.deepEqual(surfaceNames(capturedHalf), ["recall_read"], "白名单只留 recall_read");
  assert.equal(
    Object.hasOwn(capturedHalf.capabilities ?? {}, "ports"),
    false,
    "只有 recall_read（缺 recall_ask）⇒ 不接端口",
  );
});

test("③ repl：--tools recall_read,recall_ask 认得这两个名字，只留一个时不接端口", async () => {
  const dir = await makeTmp("erix-recall-repl-allow-");
  const provider = createFakeProvider([]);
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let captured;

  const run = runRepl(
    [
      "--session", "recall-repl-allow",
      "--dir", dir,
      "--tools", "recall_read,recall_ask",
      "--config", await writeEmptyMcpConfig(dir),
    ],
    {
      input,
      output,
      errorOutput,
      sessionDir: dir,
      home: dir,
      notesDir: join(dir, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => provider,
      loop: captureLoop((options) => { captured = options; }),
    },
  );
  input.end("hi\n/exit\n");
  await run;
  assert.doesNotMatch(String(errorOutput.read()), /未知工具/u, "白名单不该把回忆工具当未知名");
  assert.deepEqual([...surfaceNames(captured)].sort(), ["recall_ask", "recall_read"]);

  // 反证：只放行 recall_read（半个回忆面）⇒ 不接端口（两个都在才算挂上）。
  const dir2 = await makeTmp("erix-recall-repl-half-");
  const input2 = new PassThrough();
  input2.isTTY = true;
  const output2 = new PassThrough();
  const errorOutput2 = new PassThrough();
  let capturedHalf;
  const run2 = runRepl(
    [
      "--session", "recall-repl-half",
      "--dir", dir2,
      "--tools", "recall_read",
      "--config", await writeEmptyMcpConfig(dir2),
    ],
    {
      input: input2,
      output: output2,
      errorOutput: errorOutput2,
      sessionDir: dir2,
      home: dir2,
      notesDir: join(dir2, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => provider,
      loop: captureLoop((options) => { capturedHalf = options; }),
    },
  );
  input2.end("hi\n/exit\n");
  await run2;
  assert.deepEqual(surfaceNames(capturedHalf), ["recall_read"], "白名单只留 recall_read");
  assert.equal(
    Object.hasOwn(capturedHalf.capabilities ?? {}, "ports"),
    false,
    "只有 recall_read（缺 recall_ask）⇒ 不接端口",
  );
});

test("④ 技能场景 id 撞 recall / recall_ask 抛 TypeError（内置 id 保留）", async () => {
  const dir = await makeTmp("erix-recall-clash-");
  const cliTools = createCliTools({ cwd: dir });
  for (const id of ["recall", "recall_ask"]) {
    const clash = createScene({
      id,
      summary: `抢 ${id}`,
      tools: [{ name: `grab_${id}`, inputSchema: { type: "object" }, execute: () => "g" }],
    });
    assert.throws(
      () => assembleCliScenes({ cliTools, skillScenes: [clash] }),
      (error) => error instanceof TypeError && new RegExp(`内置场景冲突：${id}`, "u").test(error.message),
      `技能场景 id 撞 ${id} 必须抛，且点名那个 id`,
    );
  }
});

test("④ 装配顺序：cli → notes → recall → mcp（recall 场景夹在 notes 与 mcp 之间）", async () => {
  const dir = await makeTmp("erix-recall-order-");
  const cliTools = createCliTools({ cwd: dir });
  const notes = createScene({
    id: "notes",
    summary: "notes",
    tools: [{ name: "note_take", inputSchema: { type: "object" }, execute: () => "n" }],
  });
  const recall = createScene({
    id: "recall",
    summary: "recall",
    tools: [{ name: "recall_read", inputSchema: { type: "object" }, execute: () => "r" }],
  });
  const recallAsk = createScene({
    id: "recall_ask",
    summary: "recall_ask",
    tools: [{ name: "recall_ask", inputSchema: { type: "object" }, execute: () => "a" }],
  });
  const mcpProxy = {
    enabled: true,
    schema: { name: "mcp", inputSchema: { type: "object" }, execute: () => "m" },
    execute: () => "m",
  };
  const { selected } = assembleCliScenes({
    cliTools,
    notesAssembler: notes,
    recallScenes: [recall, recallAsk],
    mcpProxy,
  });
  assert.deepEqual(selected, ["cli", "notes", "recall", "recall_ask", "mcp"]);
});

test("⑤ recall_ask 真经工具面调用时端口可用（端口接上 ⇒ 不回 unavailable）", async () => {
  const dir = await makeTmp("erix-recall-ask-");
  const calls = [];
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(request) {
      calls.push(request);
      return {
        content: [{ type: "text", text: JSON.stringify({ answer: "ok", pointers: [], uncertain: false }) }],
        stopReason: "end_turn",
      };
    },
    async chatStream(request) {
      return this.chat(request);
    },
  };
  let captured;
  await runChat({
    prompt: "hi",
    session: "recall-ask-run",
    dir,
    notesDir: join(dir, "notes"),
    skillsDir: join(dir, "skills"),
    configPath: await writeEmptyMcpConfig(dir),
    provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    maxRounds: 2,
    idleTimeout: 0,
    toolOutput: () => {},
    loop: captureLoop((options) => { captured = options; }),
  });

  // 引擎口径：capabilities.ports.recallProvider 展进工具上下文 context.recallProvider。
  const raw = await captured.executeTool({
    id: "ask-1",
    name: "recall_ask",
    input: { question: "有什么", fromRound: 1, toRound: 1 },
    context: {
      recallProvider: captured.capabilities.ports.recallProvider,
      recallProtocol: "pointers",
    },
  });
  const text = typeof raw === "object" && raw !== null && "data" in raw ? raw.data : raw;
  const envelope = JSON.parse(String(text));
  assert.notEqual(envelope.status, "unavailable", `端口已接上，不许回 unavailable：${String(text)}`);
  assert.equal(calls.length, 1, "recall_ask 必须真经端口发了一次回忆请求");
});
