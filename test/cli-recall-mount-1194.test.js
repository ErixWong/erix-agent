// @ts-check
// issue #1194 + 评审返修（PR #1196）：CLI（`erix chat` / `erix repl`）默认工具面挂
// `recall_read` / `recall_ask`。本文件钉住以下判据：
//   B1 真装配：chat 与 repl 的 `executeTool({ name: "recall_read" })` 从**磁盘账本**读回唯一标记串
//      （`readLedgerRows` 指错 runId 必红）；`recall_ask` 经真 `runToolLoop` 装配（capabilities.ports
//      由引擎自己展平进工具上下文，不手工塞 context），端口可用不回 `unavailable`；
//   B2 chatStream-only provider：chat/repl 都能过 `capabilities` 校验，`recallProvider` 适配成函数端口；
//   ① 默认工具面含 recall_read / recall_ask（在 B1 用例里一并断言）；
//   ② 两个都在最终工具面时 `capabilities.ports.recallProvider` 接主 provider（或 B2 的适配函数）；
//   ③ `--tools` 白名单认得这两个名字，且只留其中一个（任一半面）都不接端口；
//   ④ 技能场景 id 撞 `recall` / `recall_ask` 抛 TypeError（N4：只在给了 recallScenes 时才保留）；
//   ⑤ 装配顺序：cli → skill → notes → recall → recall_ask → mcp（真实 recall 工厂 + skillScenes）；
//   ⑥ N4：`recallScenes` 非数组抛 TypeError；不传 recallScenes 的旧调用方不被抢 id。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runChat } from "../bin/cli.js";
import { runRepl } from "../bin/repl.js";
import { assembleCliScenes, createCliTools } from "../bin/tools.js";
import {
  createBuiltinRecallTools,
  createFileTranscriptStore,
  createRecallAskTool,
  runToolLoop,
} from "../src/index.js";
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

/** 取 wrapExecuteTool 的结果文本（`{ data }` 或裸字符串）。 */
function resultText(raw) {
  return typeof raw === "object" && raw !== null && "data" in raw ? raw.data : raw;
}

/** 往磁盘账本写一条轮载体行（`round` + `messages`，recall 读侧口径）。 */
async function seedLedgerRound(dir, runId, round, marker) {
  const store = createFileTranscriptStore({ dir });
  await store.appendRound(runId, {
    round,
    roundKey: `${runId}:round:${round}`,
    messages: [{ role: "user", content: [{ type: "text", text: marker }] }],
  });
  return store;
}

/**
 * 回忆感知的假 provider：主对话走脚本（第 1 步发起 recall_ask、第 2 步终稿），
 * recall_ask 内部的 subagent 请求（带 grep/slice 工具声明）回一条 insufficient 决策——
 * 只要真端口被用上，就必然出现 ≥1 次这种请求且工具结果不是 `unavailable`。
 */
function makeRecallAwareProvider() {
  const recallRequests = [];
  const mainSteps = [
    {
      content: [{ type: "tool_use", id: "ask-1", name: "recall_ask", input: { question: "q", fromRound: 2, toRound: 2 } }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "任务已完成 done" }], stopReason: "end_turn" },
  ];
  let index = 0;
  const provider = {
    protocol: "fake",
    model: "fake-model",
    recallRequests,
    async chat(request) {
      const isRecall = Array.isArray(request?.tools)
        && request.tools.some((tool) => (tool?.name ?? tool?.function?.name) === "grep");
      if (isRecall) {
        recallRequests.push(request);
        return {
          content: [{ type: "text", text: JSON.stringify({ answer: "", refs: [], sufficient: false }) }],
          stopReason: "end_turn",
        };
      }
      const step = mainSteps[Math.min(index, mainSteps.length - 1)];
      index += 1;
      return step;
    },
    async chatStream(request) {
      return this.chat(request);
    },
  };
  return provider;
}

// ─────────────────────────── B1：chat / repl 真读账本 ───────────────────────────

test("B1 chat：真装配 executeTool 调 recall_read 读回磁盘账本唯一标记（readLedgerRows 指错 runId 必红）", async () => {
  const dir = await makeTmp("erix-recall-b1-chat-");
  const runId = "recall-b1-chat";
  const marker = "RECALL_CHAT_MARKER_1194_UNIQUE";
  const provider = createFakeProvider([]);
  let captured;
  await runChat({
    prompt: "hi",
    session: runId,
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

  // 真往盘上落一条 run 的账本行（`round` + `messages` 载体行），再经 CLI 真装配的 executeTool 调 recall_read。
  await seedLedgerRound(dir, runId, 7, marker);
  const raw = await captured.executeTool({
    id: "recall-read-1",
    name: "recall_read",
    input: { round: 7 },
    context: {},
  });
  const parsed = JSON.parse(String(resultText(raw)));
  assert.equal(parsed.status, "found", `recall_read 必须从磁盘账本读回第 7 轮：${String(resultText(raw))}`);
  assert.ok(JSON.stringify(parsed).includes(marker),
    `返回必须含唯一标记串 ${marker}（readLedgerRows 用错 runId 时 store.load 空 ⇒ 必红）`);
});

test("B1 repl：真装配 executeTool 调 recall_read 读回磁盘账本唯一标记", async () => {
  const dir = await makeTmp("erix-recall-b1-repl-");
  const runId = "recall-b1-repl";
  const marker = "RECALL_REPL_MARKER_1194_UNIQUE";
  const provider = createFakeProvider([]);
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let captured;

  const run = runRepl(
    ["--session", runId, "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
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

  await seedLedgerRound(dir, runId, 8, marker);
  const raw = await captured.executeTool({
    id: "recall-read-1",
    name: "recall_read",
    input: { round: 8 },
    context: {},
  });
  const parsed = JSON.parse(String(resultText(raw)));
  assert.equal(parsed.status, "found", `repl 的 recall_read 必须从磁盘账本读回第 8 轮：${String(resultText(raw))}`);
  assert.ok(JSON.stringify(parsed).includes(marker),
    `返回必须含唯一标记串 ${marker}（readLedgerRows 用错 session 时必红）`);
});

test("B1 recall_ask 走真装配：真 runToolLoop 展平 capabilities.ports.recallProvider（chat 与 repl 都不回 unavailable）", async () => {
  // chat
  {
    const dir = await makeTmp("erix-recall-b1-ask-chat-");
    const runId = "recall-b1-ask-chat";
    const provider = makeRecallAwareProvider();
    let captured;
    await runChat({
      prompt: "hi",
      session: runId,
      dir,
      notesDir: join(dir, "notes"),
      skillsDir: join(dir, "skills"),
      configPath: await writeEmptyMcpConfig(dir),
      provider,
      config: { model: "fake-model", maxOutputTokens: 1000 },
      maxRounds: 4,
      idleTimeout: 0,
      toolOutput: () => {},
      loop: captureLoop((options) => { captured = options; }),
    });
    const store = await seedLedgerRound(dir, runId, 2, "ASK_CHAT_MARKER_1194");
    // 真跑引擎：capabilities.ports.recallProvider 由引擎自己展平进工具上下文（不手工塞 context）。
    await runToolLoop(captured);
    assert.ok(provider.recallRequests.length >= 1,
      "recall_ask 必须真经端口发出回忆请求（端口没接上 ⇒ 工具直接回 unavailable、一次 provider 都不调）");
    const ledgerText = JSON.stringify(await store.load(runId));
    assert.equal(ledgerText.includes("unavailable"), false, `工具结果不得是 unavailable：${ledgerText.slice(0, 400)}`);
    assert.ok(ledgerText.includes("insufficient"), "回忆子代理决定 insufficient ⇒ 信封 status=insufficient 落进工具结果");
  }
  // repl
  {
    const dir = await makeTmp("erix-recall-b1-ask-repl-");
    const runId = "recall-b1-ask-repl";
    const provider = makeRecallAwareProvider();
    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    let captured;
    const run = runRepl(
      ["--session", runId, "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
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
    const store = await seedLedgerRound(dir, runId, 2, "ASK_REPL_MARKER_1194");
    await runToolLoop(captured);
    assert.ok(provider.recallRequests.length >= 1, "repl 侧 recall_ask 也必须真经端口发出回忆请求");
    const ledgerText = JSON.stringify(await store.load(runId));
    assert.equal(ledgerText.includes("unavailable"), false, `repl 工具结果不得是 unavailable：${ledgerText.slice(0, 400)}`);
    assert.ok(ledgerText.includes("insufficient"), "repl 回忆信封 status=insufficient 落进工具结果");
  }
});

// ─────────────────── B2：chatStream-only provider 不被端口校验打死 ───────────────────

/** 只有 chatStream 的 provider（复刻旧 SIGINT 假 provider / 真实 streaming-only 宿主）。 */
function makeChatStreamOnlyProvider(text = "任务已完成 done") {
  const calls = [];
  return {
    protocol: "fake",
    model: "fake-model",
    calls,
    async chatStream(request) {
      calls.push(request);
      return { content: [{ type: "text", text }], stopReason: "end_turn" };
    },
  };
}

test("B2 chat：chatStream-only provider 能过 capabilities 校验；recallProvider 适配成调 chatStream 的函数", async () => {
  // ① 端口适配：截获 options 断言 recallProvider 是函数，调它真的走 chatStream 且带 onDelta 桩。
  {
    const dir = await makeTmp("erix-recall-b2-chat-port-");
    const provider = makeChatStreamOnlyProvider();
    let captured;
    await runChat({
      prompt: "hi",
      session: "recall-b2-chat-port",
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
    const port = captured.capabilities?.ports?.recallProvider;
    assert.equal(typeof port, "function", "chatStream-only provider ⇒ recallProvider 必须适配成函数端口");
    const before = provider.calls.length;
    await port({ system: "s", messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] });
    assert.equal(provider.calls.length, before + 1, "调该端口必须真走 provider.chatStream");
    assert.equal(typeof provider.calls.at(-1)?.onDelta, "function", "适配请求必须带 onDelta 桩");
  }
  // ② 真跑引擎：不再在第 1 轮前抛 capabilities.ports.recallProvider 校验错。
  {
    const dir = await makeTmp("erix-recall-b2-chat-run-");
    const provider = makeChatStreamOnlyProvider();
    const result = await runChat({
      prompt: "hi",
      session: "recall-b2-chat-run",
      dir,
      notesDir: join(dir, "notes"),
      skillsDir: join(dir, "skills"),
      configPath: await writeEmptyMcpConfig(dir),
      provider,
      config: { model: "fake-model", maxOutputTokens: 1000 },
      maxRounds: 2,
      idleTimeout: 0,
      toolOutput: () => {},
    });
    assert.ok(provider.calls.length >= 1, "chat 必须真的经 chatStream 跑完一轮");
    assert.match(String(result.finalText), /任务已完成/u);
  }
});

test("B2 repl：chatStream-only provider 能过 capabilities 校验；recallProvider 适配成调 chatStream 的函数", async () => {
  // ① 端口适配
  {
    const dir = await makeTmp("erix-recall-b2-repl-port-");
    const provider = makeChatStreamOnlyProvider();
    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    let captured;
    const run = runRepl(
      ["--session", "recall-b2-repl-port", "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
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
    const port = captured.capabilities?.ports?.recallProvider;
    assert.equal(typeof port, "function", "repl chatStream-only ⇒ recallProvider 必须适配成函数端口");
    const before = provider.calls.length;
    await port({ system: "s", messages: [] });
    assert.equal(provider.calls.length, before + 1, "调该端口必须真走 provider.chatStream");
    assert.equal(typeof provider.calls.at(-1)?.onDelta, "function", "适配请求必须带 onDelta 桩");
  }
  // ② 真跑引擎（repl 恒 stream:true）：能跑回 /exit 不抛校验错。
  {
    const dir = await makeTmp("erix-recall-b2-repl-run-");
    const provider = makeChatStreamOnlyProvider();
    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const run = runRepl(
      ["--session", "recall-b2-repl-run", "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
      {
        input,
        output,
        errorOutput,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => provider,
      },
    );
    input.end("hi\n/exit\n");
    await run;
    assert.ok(provider.calls.length >= 1, "repl 必须真的经 chatStream 跑完一轮");
    assert.doesNotMatch(String(errorOutput.read()), /recallProvider must be a function/u,
      "不许再抛 capabilities.ports.recallProvider 校验错");
  }
});

// ─────────────────────────── ③ 白名单与端口接线 ───────────────────────────

test("③ chat：--tools 只留一个回忆工具（任一方向）都不接端口；两个都在接端口且不告未知工具", async () => {
  const provider = createFakeProvider([]);
  for (const [toolsAllow, expectRecallMounted] of [
    ["recall_read,recall_ask", true],
    ["recall_read", false],
    ["recall_ask", false],
  ]) {
    const dir = await makeTmp("erix-recall-chat-allow-");
    let captured;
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
        tools: toolsAllow,
        loop: captureLoop((options) => { captured = options; }),
      });
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(
      errors.filter((line) => /未知工具/u.test(line)),
      [],
      `--tools ${toolsAllow} 不该把回忆工具当未知名：${errors.join(" | ")}`,
    );
    assert.deepEqual(
      [...surfaceNames(captured)].sort(),
      toolsAllow.split(",").sort(),
      `白名单过滤后只剩 ${toolsAllow}`,
    );
    if (expectRecallMounted) {
      assert.equal(captured.capabilities?.ports?.recallProvider, provider,
        "两个回忆工具都在 ⇒ recallProvider 端口必须就是主 provider（有 chat）");
    } else {
      assert.equal(Object.hasOwn(captured.capabilities ?? {}, "ports"), false,
        `只留 ${toolsAllow}（半个回忆面）⇒ 不接端口`);
    }
  }
});

test("③ repl：--tools 两个都在接端口；只留 recall_ask 不接端口；不告未知工具", async () => {
  const provider = createFakeProvider([]);
  for (const [toolsAllow, expectRecallMounted] of [
    ["recall_read,recall_ask", true],
    ["recall_ask", false],
  ]) {
    const dir = await makeTmp("erix-recall-repl-allow-");
    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    let captured;
    const run = runRepl(
      [
        "--session", "recall-repl-allow",
        "--dir", dir,
        "--tools", toolsAllow,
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
    assert.doesNotMatch(String(errorOutput.read()), /未知工具/u, `--tools ${toolsAllow} 不该告未知工具`);
    assert.deepEqual([...surfaceNames(captured)].sort(), toolsAllow.split(",").sort());
    if (expectRecallMounted) {
      assert.equal(captured.capabilities?.ports?.recallProvider, provider,
        "repl：两个回忆工具都在 ⇒ recallProvider 端口必须就是主 provider");
    } else {
      assert.equal(Object.hasOwn(captured.capabilities ?? {}, "ports"), false,
        "repl：只留 recall_ask（半个回忆面）⇒ 不接端口");
    }
  }
});

// ─────────────────────────── ④ 场景 id 保留与装配顺序（N4） ───────────────────────────

test("④ 技能场景 id 撞 recall / recall_ask 抛 TypeError；不传 recallScenes 时旧调用方不被抢 id（N4）", async () => {
  const dir = await makeTmp("erix-recall-clash-");
  const cliTools = createCliTools({ cwd: dir });
  for (const id of ["recall", "recall_ask"]) {
    const clash = createScene({
      id,
      summary: `抢 ${id}`,
      tools: [{ name: `grab_${id}`, inputSchema: { type: "object" }, execute: () => "g" }],
    });
    assert.throws(
      () => assembleCliScenes({
        cliTools,
        skillScenes: [clash],
        recallScenes: [createBuiltinRecallTools({ readLedgerRows: () => [] })],
      }),
      (error) => error instanceof TypeError && new RegExp(`内置场景冲突：${id}`, "u").test(error.message),
      `技能场景 id 撞 ${id} 必须抛，且点名那个 id`,
    );
    // N4：不传 recallScenes 的旧调用方逐字不变——同名的技能场景 id 不该被抢走。
    const ok = assembleCliScenes({ cliTools, skillScenes: [clash] });
    assert.ok(ok.selected.includes(id), `不传 recallScenes 时技能场景 id=${id} 仍可用`);
  }
  // N4：recallScenes 非数组（非 null/undefined）⇒ fail-loud TypeError。
  assert.throws(
    () => assembleCliScenes({ cliTools, recallScenes: /** @type {any} */ ({}) }),
    (error) => error instanceof TypeError && /recallScenes 必须是场景数组/u.test(error.message),
  );
});

test("⑤ 装配顺序：真实 recall 工厂 + skillScenes ⇒ cli → skill → notes → recall → recall_ask → mcp", async () => {
  const dir = await makeTmp("erix-recall-order-");
  const cliTools = createCliTools({ cwd: dir });
  const skill = createScene({
    id: "skill-demo",
    summary: "demo skill",
    tools: [{ name: "demo_tool", inputSchema: { type: "object" }, execute: () => "s" }],
  });
  const notes = createScene({
    id: "notes",
    summary: "notes",
    tools: [{ name: "note_take", inputSchema: { type: "object" }, execute: () => "n" }],
  });
  const recall = createBuiltinRecallTools({ readLedgerRows: () => [] });
  const recallAsk = createRecallAskTool({ readLedgerRows: () => [] });
  const mcpProxy = {
    enabled: true,
    schema: { name: "mcp", inputSchema: { type: "object" }, execute: () => "m" },
    execute: () => "m",
  };
  const { surface, selected } = assembleCliScenes({
    cliTools,
    skillScenes: [skill],
    notesAssembler: notes,
    recallScenes: [recall, recallAsk],
    mcpProxy,
  });
  assert.deepEqual(selected, ["cli", "skill-demo", "notes", "recall", "recall_ask", "mcp"]);
  const names = surface.tools().map((tool) => tool.name);
  const indexOf = (name) => names.indexOf(name);
  assert.ok(indexOf("demo_tool") >= 0 && indexOf("note_take") >= 0
    && indexOf("recall_read") >= 0 && indexOf("recall_ask") >= 0 && indexOf("mcp") >= 0,
    `最终 definitions 名序列必须含这些工具，实际：${names.join(",")}`);
  assert.ok(indexOf("demo_tool") < indexOf("note_take"), "skill 在 notes 之前");
  assert.ok(indexOf("note_take") < indexOf("recall_read"), "notes 在 recall 之前");
  assert.ok(indexOf("recall_read") < indexOf("recall_ask"), "recall_read 在 recall_ask 之前");
  assert.ok(indexOf("recall_ask") < indexOf("mcp"), "recall_ask 在 mcp 之前");
});
