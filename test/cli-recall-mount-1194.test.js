// @ts-check
// issue #1194 + 评审返修（PR #1196）：CLI（`erix chat` / `erix repl`）默认工具面挂
// `recall_read` / `recall_ask`。本文件钉住以下判据：
//   B1 真装配：chat 与 repl 的 `executeTool({ name: "recall_read" })` 从**磁盘账本**读回唯一标记串
//      （`readLedgerRows` 指错 runId 必红）；`recall_ask` 经真 `runToolLoop` 装配（capabilities.ports
//      由引擎自己展平进工具上下文，不手工塞 context），且其子代理请求体里必须带出账本唯一标记串；
//   B2 chatStream-only provider：chat/repl 都能过 `capabilities` 校验，`recallProvider` 适配成函数端口；
//   ① 默认工具面含 recall_read / recall_ask（在 B1 用例里一并断言）；
//   ② 最终工具面含 `recall_ask` 时 `capabilities.ports.recallProvider` 接主 provider（或 B2 的适配函数）；
//   ③ `--tools` 白名单认得这两个名字；只要 `recall_ask` 在面就接端口（单留它也不回 unavailable），
//      只留 `recall_read` 不接；
//   ④ 技能场景 id 撞 `recall` / `recall_ask` 抛 TypeError（N4：只按实际传入的 scene.id 登记）；
//   ⑤ 装配顺序：cli → skill → notes → recall → recall_ask → mcp（真实 recall 工厂 + skillScenes）；
//   ⑥ N4：`recallScenes` 非数组抛 TypeError；不传 recallScenes 的旧调用方不被抢 id；
//   ⑦ delegate 子 run 也挂 `recall_read` / `recall_ask`，读的是子 run 自己的账本（issue #1194 二轮）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runChat } from "../bin/cli.js";
import { runRepl } from "../bin/repl.js";
import { createCliDelegation } from "../bin/delegation.js";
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

/**
 * issue #1263（store v2 **P1(b)**）：给一个「账本已被预置成非空」的 options 补上续跑。
 *
 * 本文件几处用例先用 `seedLedgerRound` 把账本预置成非空、再直接跑引擎（recall 工具要从这本账本取证）。
 * 而 #1263 之后「非空账本 + 不续跑」是新起，会被引擎当场拒（`run_id_not_fresh`）；那几格要的现场正是
 * 「接着这本已有账本跑并读它」，即契约里的续跑出路 —— 测试宿主与 CLI 同一条规则（账本非空 ⇒ 续跑，
 * `bin/cli.js:1194`）。只动 `config.run.resume`，其余选项逐字透传（不许干扰装配断言）。
 */
function withResumeLedger(options) {
  return {
    ...options,
    config: { ...options.config, run: { ...options.config?.run, resume: true } },
  };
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
 * 回忆感知的假 provider：主对话走脚本（第 1 步发起 recall_ask、第 2 步终稿）。
 * 回忆子代理的请求（带 grep/slice 工具声明）：第 1 次回一个 `grep {pattern: "."}` 工具调用（正则匹配任意字符，
 * **pattern 里不含标记串**），第 2 次才回 `sufficient:false` 决策——因此假 provider 看到的第 2 次请求体里
 * 必须带出账本唯一标记串（来自 grep 命中结果的 excerpt，证明 `recall_ask` 也真从 `readLedgerRows`
 * 读到了子账本；单独接成 `() => []` 时 grep 无命中 ⇒ 必红）。
 */
function makeRecallAwareProvider(marker) {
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
        if (recallRequests.length === 1) {
          return {
            content: [{ type: "tool_use", id: "grep-1", name: "grep", input: { pattern: "." } }],
            stopReason: "tool_use",
          };
        }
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
    const marker = "ASK_CHAT_MARKER_1194";
    const provider = makeRecallAwareProvider(marker);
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
    const store = await seedLedgerRound(dir, runId, 2, marker);
    // 真跑引擎：capabilities.ports.recallProvider 由引擎自己展平进工具上下文（不手工塞 context）。
    // issue #1263（P1(b)）：上面那一步把账本预置成非空 ⇒ 不续跑的新起现在被当场拒（`run_id_not_fresh`）；
    // 本格要的就是「在这本已有账本上跑并读它」⇒ 按 CLI 同一条宿主规则补上续跑（`bin/cli.js:1194`）。
    await runToolLoop(withResumeLedger(captured));
    assert.ok(provider.recallRequests.length >= 2,
      "recall_ask 必须真经端口发出回忆请求（端口没接上 ⇒ 工具直接回 unavailable、一次 provider 都不调）");
    assert.ok(!JSON.stringify(provider.recallRequests[0]?.messages ?? []).includes(marker),
      "第 1 次回忆请求（还没 grep）不应含账本标记串（否则后面的断言可能是假绿）");
    assert.ok(JSON.stringify(provider.recallRequests.at(-1)?.messages ?? []).includes(marker),
      `回忆子代理的后续请求必须带出账本唯一标记串 ${marker}（grep 真读 readLedgerRows；单独接成 () => [] 必红）`);
    const ledgerText = JSON.stringify(await store.load(runId));
    assert.equal(ledgerText.includes("unavailable"), false, `工具结果不得是 unavailable：${ledgerText.slice(0, 400)}`);
    assert.ok(ledgerText.includes("insufficient"), "回忆子代理决定 insufficient ⇒ 信封 status=insufficient 落进工具结果");
  }
  // repl
  {
    const dir = await makeTmp("erix-recall-b1-ask-repl-");
    const runId = "recall-b1-ask-repl";
    const marker = "ASK_REPL_MARKER_1194";
    const provider = makeRecallAwareProvider(marker);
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
    const store = await seedLedgerRound(dir, runId, 2, marker);
    // issue #1263（P1(b)）：账本已被预置 ⇒ 接着它跑就是续跑（同上一条用例的理由）。
    await runToolLoop(withResumeLedger(captured));
    assert.ok(provider.recallRequests.length >= 2, "repl 侧 recall_ask 也必须真经端口发出回忆请求");
    assert.ok(!JSON.stringify(provider.recallRequests[0]?.messages ?? []).includes(marker),
      "repl 第 1 次回忆请求不应含账本标记串");
    assert.ok(JSON.stringify(provider.recallRequests.at(-1)?.messages ?? []).includes(marker),
      `repl 回忆子代理的后续请求必须带出账本唯一标记串 ${marker}（grep 真读 readLedgerRows）`);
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

test("③ chat：--tools 端口判据——含 recall_ask 就接端口，只留 recall_read 不接；不告未知工具", async () => {
  const provider = createFakeProvider([]);
  for (const [toolsAllow, expectRecallMounted] of [
    ["recall_read,recall_ask", true],
    ["recall_read", false],
    ["recall_ask", true],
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
        `--tools ${toolsAllow}：最终面含 recall_ask ⇒ recallProvider 端口必须就是主 provider（有 chat）`);
    } else {
      assert.equal(Object.hasOwn(captured.capabilities ?? {}, "ports"), false,
        `只留 ${toolsAllow}（只有 recall_read）⇒ 不需要端口、不接`);
    }
  }
});

test("③ repl：--tools 端口判据——含 recall_ask 就接端口，只留 recall_read 不接；不告未知工具", async () => {
  const provider = createFakeProvider([]);
  for (const [toolsAllow, expectRecallMounted] of [
    ["recall_read,recall_ask", true],
    ["recall_read", false],
    ["recall_ask", true],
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
        `repl --tools ${toolsAllow}：最终面含 recall_ask ⇒ recallProvider 端口必须就是主 provider`);
    } else {
      assert.equal(Object.hasOwn(captured.capabilities ?? {}, "ports"), false,
        `repl --tools ${toolsAllow}（只有 recall_read）⇒ 不接端口`);
    }
  }
});

test("③ chat：--tools recall_ask 单独在面时真跑引擎，recall_ask 不再回 unavailable（且真读账本）", async () => {
  const dir = await makeTmp("erix-recall-ask-only-");
  const runId = "recall-ask-only";
  const marker = "ASK_ONLY_MARKER_1194";
  const provider = makeRecallAwareProvider(marker);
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
    tools: "recall_ask",
    loop: captureLoop((options) => { captured = options; }),
  });
  assert.equal(captured.capabilities?.ports?.recallProvider, provider, "--tools recall_ask 单独在面 ⇒ 必须接端口");
  const store = await seedLedgerRound(dir, runId, 2, marker);
  // issue #1263（P1(b)）：账本已被预置 ⇒ 接着它跑就是续跑（同 #1263 上面那两条用例的理由）。
  await runToolLoop(withResumeLedger(captured));
  assert.ok(provider.recallRequests.length >= 2, "recall_ask 必须真经端口发出回忆请求");
  assert.ok(!JSON.stringify(provider.recallRequests[0]?.messages ?? []).includes(marker),
    "--tools recall_ask：第 1 次回忆请求不应含标记串");
  assert.ok(JSON.stringify(provider.recallRequests.at(-1)?.messages ?? []).includes(marker),
    "--tools recall_ask 下回忆子代理也能从 readLedgerRows 读到账本标记串");
  const ledgerText = JSON.stringify(await store.load(runId));
  assert.equal(ledgerText.includes("unavailable"), false, `--tools recall_ask 不得再回 unavailable：${ledgerText.slice(0, 400)}`);
  assert.ok(ledgerText.includes("insufficient"), "信封 status=insufficient 落进工具结果");
});

// ─────────────────────────── ④ 场景 id 保留与装配顺序（N4） ───────────────────────────

test("④ 技能场景 id 撞 recall / recall_ask 抛 TypeError；只抢实际登记的 id；不传 recallScenes 时旧调用方不被抢 id（N4）", async () => {
  const dir = await makeTmp("erix-recall-clash-");
  const cliTools = createCliTools({ cwd: dir });
  const bothRecallScenes = [
    createBuiltinRecallTools({ readLedgerRows: () => [] }),
    createRecallAskTool({ readLedgerRows: () => [] }),
  ];
  for (const id of ["recall", "recall_ask"]) {
    const clash = createScene({
      id,
      summary: `抢 ${id}`,
      tools: [{ name: `grab_${id}`, inputSchema: { type: "object" }, execute: () => "g" }],
    });
    assert.throws(
      () => assembleCliScenes({ cliTools, skillScenes: [clash], recallScenes: bothRecallScenes }),
      (error) => error instanceof TypeError && new RegExp(`内置场景冲突：${id}`, "u").test(error.message),
      `技能场景 id 撞 ${id} 必须抛，且点名那个 id`,
    );
    // N4：不传 recallScenes 的旧调用方逐字不变——同名的技能场景 id 不该被抢走。
    const ok = assembleCliScenes({ cliTools, skillScenes: [clash] });
    assert.ok(ok.selected.includes(id), `不传 recallScenes 时技能场景 id=${id} 仍可用`);
  }
  // N4（二轮）：只传 recall 场景时，不该抢 `recall_ask` 这个 id（按实际 scene.id 登记）。
  const onlyRecall = createScene({
    id: "recall_ask",
    summary: "技能自己的 recall_ask",
    tools: [{ name: "custom_recall_ask", inputSchema: { type: "object" }, execute: () => "c" }],
  });
  const single = assembleCliScenes({
    cliTools,
    skillScenes: [onlyRecall],
    recallScenes: [createBuiltinRecallTools({ readLedgerRows: () => [] })],
  });
  assert.ok(single.selected.includes("recall_ask"), "只给了 id=recall 的回忆场景时，技能场景 id=recall_ask 不该被抢");
  // N4：recallScenes 非数组（非 null/undefined）⇒ fail-loud TypeError。
  assert.throws(
    () => assembleCliScenes({ cliTools, recallScenes: /** @type {any} */ ({}) }),
    (error) => error instanceof TypeError && /recallScenes 必须是场景数组/u.test(error.message),
  );
});

test("⑤ 装配顺序：真实 recall 工厂 + skillScenes ⇒ cli → skill → notes → recall → recall_ask → mcp scenes", async () => {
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
  const mcpScene = createScene({
    id: "srv_demo",
    summary: "外部工具：demo（1 个工具）",
    tools: [{ name: "srv_demo__echo", inputSchema: { type: "object" }, execute: () => "m" }],
  });
  const { surface, selected } = assembleCliScenes({
    cliTools,
    skillScenes: [skill],
    notesAssembler: notes,
    recallScenes: [recall, recallAsk],
    mcpScenes: [mcpScene],
  });
  assert.deepEqual(selected, ["cli", "skill-demo", "notes", "recall", "recall_ask", "srv_demo"]);
  const names = surface.tools().map((tool) => tool.name);
  const indexOf = (name) => names.indexOf(name);
  assert.ok(indexOf("demo_tool") >= 0 && indexOf("note_take") >= 0
    && indexOf("recall_read") >= 0 && indexOf("recall_ask") >= 0 && indexOf("srv_demo__echo") >= 0,
    `最终 definitions 名序列必须含这些工具，实际：${names.join(",")}`);
  assert.ok(indexOf("demo_tool") < indexOf("note_take"), "skill 在 notes 之前");
  assert.ok(indexOf("note_take") < indexOf("recall_read"), "notes 在 recall 之前");
  assert.ok(indexOf("recall_read") < indexOf("recall_ask"), "recall_read 在 recall_ask 之前");
  assert.ok(indexOf("recall_ask") < indexOf("srv_demo__echo"), "recall_ask 在 MCP server 场景工具之前");
});

// ───────────────────── ⑦ delegate 子 run 也挂回忆工具（二轮用户拍板） ─────────────────────

/**
 * 子 run 专用假 provider：主对话（子系统提示）第 1 步调 `recall_read({round: 3})`、第 2 步调
 * `recall_ask`、第 3 步终稿；回忆子代理请求第 1 次回 `grep {pattern: "."}`（pattern 不含标记串）、
 * 第 2 次回 insufficient —— 这样两个通道都必须从**子 run 自己的账本**里读到标记串。
 */
function makeChildRecallProvider(marker, { childSteps: steps } = {}) {
  const childRequests = [];
  const recallRequests = [];
  const childSteps = steps ?? [
    {
      content: [{ type: "tool_use", id: "rr-1", name: "recall_read", input: { round: 3 } }],
      stopReason: "tool_use",
    },
    {
      content: [{ type: "tool_use", id: "ra-1", name: "recall_ask", input: { question: "q", fromRound: 3, toRound: 3 } }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "子终稿 done" }], stopReason: "end_turn" },
  ];
  let index = 0;
  return {
    protocol: "fake",
    model: "fake-model",
    childRequests,
    recallRequests,
    async chat(request) {
      const isRecall = Array.isArray(request?.tools)
        && request.tools.some((tool) => (tool?.name ?? tool?.function?.name) === "grep");
      if (isRecall) {
        recallRequests.push(request);
        if (recallRequests.length === 1) {
          return {
            content: [{ type: "tool_use", id: "grep-1", name: "grep", input: { pattern: "." } }],
            stopReason: "tool_use",
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ answer: "", refs: [], sufficient: false }) }],
          stopReason: "end_turn",
        };
      }
      childRequests.push({
        toolNames: (Array.isArray(request?.tools) ? request.tools : []).map((tool) => tool?.name),
        request,
      });
      const step = childSteps[Math.min(index, childSteps.length - 1)];
      index += 1;
      return step;
    },
    async chatStream(request) {
      return this.chat(request);
    },
  };
}

test("⑦ delegate 子 run 工具面含 recall_read/recall_ask，且两者读的都是子 run 自己的账本（账本隔离）", async () => {
  const root = await makeTmp("erix-recall-delegate-");
  const delegationDir = join(root, "delegation");
  const childRunId = "child-recall-1194";
  const parentRunId = "parent-recall-1194";
  const marker = "CHILD_LEDGER_MARKER_1194_UNIQUE";
  const parentMarker = "PARENT_LEDGER_MARKER_1194_UNIQUE";
  // 预先把唯一标记写进**子 run 的** transcript 账本（子 run 的 store 目录 = 名册目录/transcripts）。
  const childStore = createFileTranscriptStore({ dir: join(delegationDir, "transcripts") });
  await childStore.appendRound(childRunId, {
    round: 3,
    roundKey: `${childRunId}:round:3`,
    messages: [{ role: "user", content: [{ type: "text", text: marker }] }],
  });
  // 账本隔离（三轮 nit2-①）：同一个 store 目录下预埋**父 run** 的账本（不同 marker）——
  // 子 run 读错 runId（读了 parentRunId）⇒ 请求体里会出现 parentMarker、丢了 child marker。
  await childStore.appendRound(parentRunId, {
    round: 3,
    roundKey: `${parentRunId}:round:3`,
    messages: [{ role: "user", content: [{ type: "text", text: parentMarker }] }],
  });

  const provider = makeChildRecallProvider(marker);
  const delegation = createCliDelegation({
    buildProvider: () => provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    cwd: root,
    todo: false,
    notesDir: join(root, "notes"),
    rosterDir: delegationDir,
    maxRounds: 6,
    notify: () => {},
    childToolOutput: () => {},
  });

  const result = await delegation.runChild({
    task: "回忆子账本",
    runId: childRunId,
    parentRunId,
    model: "fake-model",
    signal: new AbortController().signal,
  });
  assert.match(String(result.text), /子终稿/u, `子 run 应正常收尾：${JSON.stringify(result)}`);
  assert.ok(provider.childRequests.length >= 3, "子 run 的工具回串后应继续调模型（recall_read → recall_ask → 终稿）");

  // ① 子 run 的工具面真的含两个回忆工具。
  const firstToolNames = provider.childRequests[0].toolNames;
  assert.ok(firstToolNames.includes("recall_read"), `子 run 工具面必须含 recall_read：${firstToolNames.join(",")}`);
  assert.ok(firstToolNames.includes("recall_ask"), `子 run 工具面必须含 recall_ask：${firstToolNames.join(",")}`);

  // ② 子 run 的 recall_read 真读子 run 自己的账本：第 2 次子请求的事件体里带出标记串。
  assert.ok(JSON.stringify(provider.childRequests.at(-1)?.request ?? {}).includes(marker),
    `子 run 的 recall_read 应读回子账本的标记串 ${marker}`);

  // ③ 子 run 的 recall_ask 端口已接（且经子 provider 发出回忆请求）：子代理第 2 次请求带出标记串
  // （grep 的命中来自子 run 的 readLedgerRows）。
  assert.ok(provider.recallRequests.length >= 2,
    "子 run 的 recall_ask 必须经已接的 recallProvider 端口发出回忆请求（≥ 2 次：grep + 决策）");
  assert.ok(!JSON.stringify(provider.recallRequests[0]?.messages ?? []).includes(marker),
    "子 run 第 1 次回忆请求不应含标记串");
  assert.ok(JSON.stringify(provider.recallRequests.at(-1)?.messages ?? []).includes(marker),
    `子 run 的 recall_ask 必须读到子账本标记串 ${marker}`);

  // ④ 账本隔离：父 run 的 marker 不得出现在子 run 的任何请求体（recall_read 与 recall_ask 两条通道）。
  assert.ok(!JSON.stringify(provider.childRequests).includes(parentMarker),
    `子 run 的请求体不得出现父账本 marker ${parentMarker}（readLedgerRows 必须只读子 runId）`);
  assert.ok(!JSON.stringify(provider.recallRequests).includes(parentMarker),
    `子 run 的回忆子代理请求体不得出现父账本 marker ${parentMarker}`);
  assert.deepEqual((await childStore.load(parentRunId)).length > 0, true, "父账本确实预埋在同一个 store 下");

  // ⑤ 两个方向都读的是**子**账本：同一路径在父用 store 读不到（父没有该 runId 的记录）。
  const parentWrong = await createFileTranscriptStore({ dir: root }).load(childRunId);
  assert.deepEqual(parentWrong, [], "该标记串只落在子 run 的账本目录下");
});

// ⑦-② 子侧 allowlist 半面（三轮 nit2-②）

/** 建一个只供 allowlist 用例用的子 run 环境：同样预埋子账本 marker。 */
async function seedChildLedger(dir, childRunId, marker) {
  const store = createFileTranscriptStore({ dir: join(dir, "delegation", "transcripts") });
  await store.appendRound(childRunId, {
    round: 3,
    roundKey: `${childRunId}:round:3`,
    messages: [{ role: "user", content: [{ type: "text", text: marker }] }],
  });
  return store;
}

test("⑦-② delegate 子 run allowlist=recall_read：子面不含 recall_ask 且不接 recallProvider 端口", async () => {
  const root = await makeTmp("erix-recall-delegate-allow-read-");
  const delegationDir = join(root, "delegation");
  const childRunId = "child-recall-allow-read";
  const marker = "CHILD_ALLOW_READ_MARKER_1194";
  await seedChildLedger(root, childRunId, marker);
  // 子模型第 2 步故意试调不在面上的 recall_ask（若端口被错接了就会回 insufficient 而不是 unavailable）。
  const provider = makeChildRecallProvider(marker, {
    childSteps: [
      {
        content: [{ type: "tool_use", id: "rr-1", name: "recall_read", input: { round: 3 } }],
        stopReason: "tool_use",
      },
      {
        content: [{ type: "tool_use", id: "ra-1", name: "recall_ask", input: { question: "q", fromRound: 3, toRound: 3 } }],
        stopReason: "tool_use",
      },
      { content: [{ type: "text", text: "子终稿 done" }], stopReason: "end_turn" },
    ],
  });
  const delegation = createCliDelegation({
    buildProvider: () => provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    cwd: root,
    todo: false,
    notesDir: join(root, "notes"),
    rosterDir: delegationDir,
    maxRounds: 6,
    toolAllowlist: "recall_read",
    notify: () => {},
    childToolOutput: () => {},
  });
  await delegation.runChild({
    task: "回忆子账本",
    runId: childRunId,
    model: "fake-model",
    signal: new AbortController().signal,
  });
  const toolNames = provider.childRequests[0].toolNames;
  assert.deepEqual([...toolNames].sort(), ["recall_read"], "子工具面只剩白名单里的 recall_read（不含 recall_ask）");
  assert.equal(provider.recallRequests.length, 0,
    "allowlist 只有 recall_read ⇒ 不该接 recallProvider 端口（一次回忆子代理请求都不该发）");
  const finalChildText = JSON.stringify(provider.childRequests.at(-1)?.request ?? {});
  assert.ok(finalChildText.includes("unavailable"),
    `即使模型点了不在面上的 recall_ask，端口未接 ⇒ 必须回 unavailable：${finalChildText.slice(-400)}`);
  assert.ok(finalChildText.includes(marker), "子 run 的 recall_read 仍能读回子账本 marker");
});

test("⑦-② delegate 子 run allowlist=recall_ask：子面只剩 recall_ask、接端口且真跑通（不回 unavailable）", async () => {
  const root = await makeTmp("erix-recall-delegate-allow-ask-");
  const delegationDir = join(root, "delegation");
  const childRunId = "child-recall-allow-ask";
  const marker = "CHILD_ALLOW_ASK_MARKER_1194";
  const store = await seedChildLedger(root, childRunId, marker);
  const provider = makeChildRecallProvider(marker, {
    childSteps: [
      {
        content: [{ type: "tool_use", id: "ra-1", name: "recall_ask", input: { question: "q", fromRound: 3, toRound: 3 } }],
        stopReason: "tool_use",
      },
      { content: [{ type: "text", text: "子终稿 done" }], stopReason: "end_turn" },
    ],
  });
  const delegation = createCliDelegation({
    buildProvider: () => provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    cwd: root,
    todo: false,
    notesDir: join(root, "notes"),
    rosterDir: delegationDir,
    maxRounds: 6,
    toolAllowlist: "recall_ask",
    notify: () => {},
    childToolOutput: () => {},
  });
  const result = await delegation.runChild({
    task: "回忆子账本",
    runId: childRunId,
    model: "fake-model",
    signal: new AbortController().signal,
  });
  assert.match(String(result.text), /子终稿/u);
  assert.deepEqual([...provider.childRequests[0].toolNames].sort(), ["recall_ask"],
    "子工具面只剩白名单里的 recall_ask（不含 recall_read）");
  assert.ok(provider.recallRequests.length >= 2, "allowlist 含 recall_ask ⇒ 端口已接（回忆请求真发出）");
  assert.ok(JSON.stringify(provider.recallRequests.at(-1)?.messages ?? []).includes(marker),
    "子 run 的 recall_ask 必须读到子账本 marker");
  const ledgerText = JSON.stringify(await store.load(childRunId));
  assert.equal(ledgerText.includes("unavailable"), false, `allowlist=recall_ask 不得回 unavailable：${ledgerText.slice(0, 400)}`);
  assert.ok(ledgerText.includes("insufficient"), "信封 status=insufficient 落进子 run 工具结果");
});

// ⑦-③ 子 run 回忆工具的非对象入参校验（三轮 nit1）

test("⑦-③ delegate 子 run 调 recall_read(arguments: \"null\")：回与父侧同文案的对象类型错误、不抛不崩", async () => {
  const root = await makeTmp("erix-recall-delegate-null-input-");
  const delegationDir = join(root, "delegation");
  const childRunId = "child-recall-null-input";
  const marker = "CHILD_NULL_INPUT_MARKER_1194";
  await seedChildLedger(root, childRunId, marker);
  const provider = makeChildRecallProvider(marker, {
    childSteps: [
      {
        content: [{ type: "tool_use", id: "rr-null", name: "recall_read", input: null }],
        stopReason: "tool_use",
      },
      { content: [{ type: "text", text: "子终稿 done" }], stopReason: "end_turn" },
    ],
  });
  const delegation = createCliDelegation({
    buildProvider: () => provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    cwd: root,
    todo: false,
    notesDir: join(root, "notes"),
    rosterDir: delegationDir,
    maxRounds: 6,
    notify: () => {},
    childToolOutput: () => {},
  });
  const result = await delegation.runChild({
    task: "null 入参",
    runId: childRunId,
    model: "fake-model",
    signal: new AbortController().signal,
  });
  assert.match(String(result.text), /子终稿/u, `子 run 不应因 null 入参而失败：${JSON.stringify(result)}`);
  assert.ok(provider.childRequests.length >= 2, "工具回串后应继续调模型");
  const secondChildRequest = JSON.stringify(provider.childRequests.at(-1)?.request ?? {});
  assert.ok(secondChildRequest.includes("Tool recall_read input must be of type object"),
    `null 入参应回与父侧同文案的类型错误字符串：${secondChildRequest.slice(-500)}`);
});
