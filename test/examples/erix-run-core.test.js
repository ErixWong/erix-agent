// erix_run core 的单测：全部离线（fake provider / 注入的 fake lib），不触网、不碰 ~/.erix。
//
// 覆盖面（对应任务书的验收点）：
//   1. 参数 → runToolLoop 选项装配
//   2. abort → 结构化终局载荷（#180：读 error.usage/rounds/finalText）
//   3. observer 错误计数
//   4. 配置缺失的报错形状
// 外加：lib 装载回退顺序、超时标注、载荷格式化。
//
// ⚠ fix-261204-04 #797 H7b（文末尾那格）：guard 的证据面读 `loadRawRows` 的原始行，而引擎的
// 撤回投影 `projectCancelledRows`（`src/store/message-rows.js:71`）在包外不可达（三道导出门
// 只放 `cancelUserTurn`/`CANCEL_ROW_KIND`，见 `src/index.js:48`）⇒ 被 `kind:"cancel"` 点名的
// 那一行整行留在证据面里。本格钉**修后行为**：观察到撤回标记 ⇒ 证据不完整 ⇒ 不许下
// `not_in_ledger`（本层不滤行——滤行语义只有一份，在引擎里）。

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CANCEL_ROW_KIND, appendUserTurn, cancelUserTurn, createFileTranscriptStore, createMemoryTranscriptStore, runToolLoop } from "../../src/index.js";
// issue #929：createJsonFileModelConfigProvider 已从包入口摘掉；本测试只把它当配置夹具，按模块路径直引。
import { createJsonFileModelConfigProvider } from "../../src/config/json-file.js";
// #313：层 id 与观测器直取引擎声明（`COMPACTION_LAYER_IDS` 由 `COMPACTION_PIPELINE` 的 id 派生），
// 单测用它钉住「终局面不许自创层名」。
import { COMPACTION_LAYER_IDS, createEmptyCompactionLayers, observeCompactionLayer } from "../../src/compact/pipeline.js";
// feat-261204-05 ③（阻塞 1 长消息路径）：引擎的 500 字符上限截断（`src/loop/error-ledger.js:8,24-28`）
// 是账面对不齐的真原因之一，测试直接用它造「被截断的 message」夹具，不自己抄一份。
import { capErrorMessage } from "../../src/loop/error-ledger.js";
import { safeRunId } from "../../src/store/file.js";
// #194：库侧 `~` 展开的真值——本层（`expandUserPath`）必须与它**逐一相等**，不是「两份抄得像」。
import { expandHomePath } from "../../src/tools/file-tools.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import * as core from "../../examples/pi-extension/erix-run-core.js";
import { makeTmp } from "../helpers/tmp.js";
// #391 R5/R1：交付物判据本体就在 bin/final-guard.js（宿主面只给命名开关 / 命名路径，不开放谓词）。
import { createDeliverableChecks, createNamedDeliverableChecks } from "../../bin/final-guard.js";
import {
  ENGINE_FINAL_GUARD_MAX_RETRIES,
  FINAL_DRAFT_SECTIONS,
  FINAL_GUARD_TIMEOUT_MS,
} from "../../examples/pi-extension/erix-run-final-guard.js";
import { withSeed } from "./../helpers/run-direct.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * #498 S6：`buildLoopOptions` 的输出已经搬到两个命名空间——**数据在 `config.*`、回调在
 * `capabilities.*`**，顶层只剩端口对象（`provider` / `executeTool` / `store` / `signal` /
 * `diagnostics`）。所以下面凡断言「本层递了什么给引擎」的地方一律按**新规位**读。
 *
 * ⚠ 每一条都配**具体期望值**（数字 / 字符串 / 函数同一性），不写「两边都可能是 undefined」的
 * 形状——路径写错要当场读到 `undefined` 而红，否则断言会恒真。
 */
function at(bag, dottedPath) {
  return dottedPath.split(".").reduce((current, key) => (
    current === null || current === undefined ? undefined : current[key]
  ), bag);
}

async function tempDir(prefix = "erix-run-core-") {
  return makeTmp(prefix);
}

async function waitUntil(predicate, { timeoutMs = 2_000, stepMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

function fakeSlot(overrides = {}) {
  return {
    slot: {
      endpoint: "https://relay.example/v1",
      model: "slot-model",
      apiKey: "k",
      contextWindowTokens: 200_000,
      maxOutputTokens: 4_096,
      ...overrides,
    },
    configPath: "/tmp/fake-erix-config.json",
  };
}

function fakeLib(overrides = {}) {
  return {
    source: "fake://lib",
    libEntry: "/fake/src/index.js",
    binToolsEntry: "/fake/bin/tools.js",
    index: {
      runToolLoop,
      createMemoryTranscriptStore,
      // #207 R3：落盘要拿这个造文件 store；fakeDeps 默认不传 sessionDir，所以不会被调到。
      createFileTranscriptStore,
      createJsonFileModelConfigProvider,
      createOpenAIProvider: (config) => ({ ...config, chat: async () => ({ content: [], stopReason: "end_turn" }) }),
    },
    binTools: {
      buildCliToolsSystemPrompt: ({ todo }) => `TOOLS(todo=${todo === false ? "off" : "on"})`,
      createCliTools: () => ({ tools: [], executeTool: async () => "unused", truncateResult: (t) => t }),
      truncateResult: (text) => text,
    },
    // #391 R5/R1：与 loadErixAgent 的真实返回同构（声明了交付物判据的 run 会读这两个工厂）。
    binFinalGuard: { createDeliverableChecks, createNamedDeliverableChecks },
    ...overrides,
  };
}

/** 组装一个「装配齐活」的 deps：注入 fake lib/slot/provider/assembly/store，真跑 runToolLoop。 */
function makeDeps({ provider, lib = fakeLib(), slot = fakeSlot(), captured, progress, extra = {} }) {
  return {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => lib,
    loadSlot: async () => slot,
    createProvider: () => provider,
    createAssembly: () => ({ tools: [], executeTool: async () => "tool-ok" }),
    createStore: () => createMemoryTranscriptStore(),
    // issue #1263（store v2 P1(b)）：这里**不**注入 `resume`。#797 那组要的现场是「本轮自己的早期轮次
    // 产了证据、随后被折叠掉，终稿在折叠之后」⇒ 预置行改由 `seed797Store()` **延迟到引擎第一次写入之后**
    // 才放出来：开跑探针读到空账本（合法新起、不续跑），存活窗口里确实没有那个值，而终稿守卫读账本时
    // 又真能看到它们。早先在这里自动补 `resume:true` 会把预置行经续跑拉回存活消息 ⇒ 守卫把出处记成
    // `messages`，正是这组用例要否掉的那条降级。
    runLoop: (options) => {
      if (captured) captured.options = options;
      return runToolLoop(options);
    },
    ...(progress === undefined ? {} : { onProgress: progress }),
    ...extra,
  };
}

test("parseRunParams：默认值、~ 展开、逐项校验", async () => {
  const parsed = core.parseRunParams({ task: "  修好 it  ", cwd: "/tmp" });
  assert.deepEqual(parsed, {
    task: "修好 it",
    cwd: "/tmp",
    maxRounds: core.DEFAULT_MAX_ROUNDS,
    timeoutMs: core.DEFAULT_TIMEOUT_MS,
    // 0.35.0：回忆开关**默认开且总写进 params**（下游 `params.recall !== false` 永远拿到真布尔）。
    recall: true,
  });

  const fakeHome = await tempDir("erix-run-home-");
  mkdirSync(path.join(fakeHome, "somewhere"));
  const withHome = core.parseRunParams({ task: "t", cwd: "~/somewhere" }, { home: fakeHome });
  assert.equal(withHome.cwd, path.join(fakeHome, "somewhere"));

  const tuned = core.parseRunParams({
    task: "t", cwd: "/tmp", maxRounds: 12, timeoutMs: 5_000, model: " other ",
  });
  assert.equal(tuned.maxRounds, 12);
  assert.equal(tuned.timeoutMs, 5_000);
  // issue #261127-12：删名字形态后 `strategy` 选项已删——传了也不解析、不转发。
  assert.equal(Object.hasOwn(tuned, "strategy"), false);
  assert.equal(tuned.model, "other");

  for (const [raw, code] of [
    [{ cwd: "/tmp" }, "bad_params"],
    [{ task: "t" }, "bad_params"],
    [{ task: "t", cwd: "relative/dir" }, "bad_params"],
    [{ task: "t", cwd: "/tmp", maxRounds: 0 }, "bad_params"],
    [{ task: "t", cwd: "/tmp", maxRounds: 9999 }, "bad_params"],
    [{ task: "t", cwd: "/tmp", timeoutMs: -1 }, "bad_params"],
    [{ task: "t", cwd: path.join(tmpdir(), "definitely-not-here-erix-run") }, "bad_cwd"],
  ]) {
    assert.throws(() => core.parseRunParams(raw), (error) => {
      assert.equal(error.name, "ErixRunError");
      assert.equal(error.code, code);
      assert.equal(error.stage, "assembly");
      return true;
    }, `expected ${code} for ${JSON.stringify(raw)}`);
  }
});

test("#194：`~` 展开口径与库内文件工具同一条（只认 `~/`；`~\\x` / `~x` 原样不动）", () => {
  const home = homedir();
  // ① 两条通道逐一相等：库侧取的是**真函数**（`src/tools/file-tools.js` 的 `expandHomePath`），
  //    本文件不重写第二份口径（重写 = 两边错在一起的自证）。
  for (const raw of ["~", "~/x", "~/x/y", "~\\x", "~x", "~foo/bar", "/abs/x", "rel/x", ""]) {
    assert.equal(
      core.expandUserPath(raw, { home }),
      expandHomePath(raw),
      `两条通道的展开结果分叉：${JSON.stringify(raw)}`,
    );
  }

  // ② 具体真值：`~/x` 与 `<home>/x` 落同一处；`~` 就是 home。
  assert.equal(core.expandUserPath("~", { home }), home);
  assert.equal(core.expandUserPath("~/x", { home }), path.join(home, "x"));
  assert.equal(expandHomePath("~/x"), path.join(home, "x"));

  // ③ 未知前缀 / 反斜杠形态**不被误展开**（改前本层把 `~\\x` 展开成 `<home>/x`，与库分叉）。
  assert.equal(core.expandUserPath("~\\x", { home }), "~\\x");
  assert.equal(core.expandUserPath("~foo", { home }), "~foo");
  assert.equal(expandHomePath("~\\x"), "~\\x");
  assert.equal(expandHomePath("~foo"), "~foo");

  // ④ 对齐之后的宿主可见后果：`~\\x` 不再被猜成绝对路径，`parseRunParams` 当场明确拒绝
  //    （此前它静默落进 `<home>/x`——「悄悄做错」而不是「明确拒绝」正是本单要消掉的那条路）。
  assert.throws(
    () => core.parseRunParams({ task: "t", cwd: "~\\x" }, { home }),
    (error) => error.name === "ErixRunError" && error.code === "bad_params",
  );
});

test("#1295：budgetTokens / foldAtRatio 入参校形状、只在真传了时下发到 config.folding.context", () => {
  // ① 合法值：原值进 params（不传就连键都没有——零回归锚的前提）。
  assert.deepEqual(
    core.parseRunParams({ task: "t", cwd: "/tmp", budgetTokens: 120_000, foldAtRatio: 0.5 }),
    {
      task: "t", cwd: "/tmp",
      maxRounds: core.DEFAULT_MAX_ROUNDS, timeoutMs: core.DEFAULT_TIMEOUT_MS,
      recall: true, budgetTokens: 120_000, foldAtRatio: 0.5,
    },
  );
  const bareParsed = core.parseRunParams({ task: "t", cwd: "/tmp" });
  assert.equal(Object.hasOwn(bareParsed, "budgetTokens"), false, "不传 ⇒ params 里连键都没有");
  assert.equal(Object.hasOwn(bareParsed, "foldAtRatio"), false);

  // ② 非法值：当场 bad_params 点名参数，不静默回落。
  for (const bad of [{ budgetTokens: 0 }, { budgetTokens: -1 }, { budgetTokens: 1.5 }, { budgetTokens: "12" },
    { foldAtRatio: 0 }, { foldAtRatio: -0.1 }, { foldAtRatio: 1.5 }, { foldAtRatio: "0.5" }]) {
    assert.throws(
      () => core.parseRunParams({ task: "t", cwd: "/tmp", ...bad }),
      (error) => {
        assert.equal(error.name, "ErixRunError");
        assert.equal(error.code, "bad_params");
        assert.match(error.message, new RegExp(Object.keys(bad)[0], "u"), `报错要点名参数名：${JSON.stringify(bad)}`);
        return true;
      },
      `expected bad_params for ${JSON.stringify(bad)}`,
    );
  }

  // ③ 装配：不传 ⇒ `config.folding.context` 逐字只有两条时间死线（零回归锚的同款判据，
  //    这里钉在新增旋钮的语境里）；传了 ⇒ 两个键带真值下发。
  const baseInput = {
    slot: fakeSlot().slot,
    provider: { chat: async () => ({ content: [], stopReason: "end_turn" }) },
    tools: { tools: [], executeTool: async () => "ok" },
    store: createMemoryTranscriptStore(),
    signal: new AbortController().signal,
    runId: "run-1295",
    system: "SYS",
  };
  const bare = core.buildLoopOptions({
    ...baseInput,
    params: { task: "t", cwd: "/work", maxRounds: 4, timeoutMs: 60_000 },
  });
  assert.deepEqual(at(bare, "config.folding"), {
    context: { summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000 },
  }, "不传新旋钮 ⇒ options 逐字不变（零回归锚）");
  const tuned = core.buildLoopOptions({
    ...baseInput,
    params: { task: "t", cwd: "/work", maxRounds: 4, timeoutMs: 60_000, budgetTokens: 120_000, foldAtRatio: 0.5 },
  });
  assert.deepEqual(at(tuned, "config.folding"), {
    context: { summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000, budgetTokens: 120_000, foldAtRatio: 0.5 },
  }, "传了 ⇒ 两键带着真值下发到引擎的 config.folding.context");
});

test("resolveLibCandidates/loadErixAgent：ERIX_AGENT_LIB 优先，其次裸包名，都失败则 lib_missing", async () => {
  const { entries, tried } = core.resolveLibCandidates({ env: { ERIX_AGENT_LIB: repoRoot } });
  assert.equal(entries[0].libEntry, path.join(repoRoot, "src", "index.js"));
  assert.equal(entries[0].libRoot, repoRoot);
  assert.equal(entries[1].libEntry, "erix-agent");
  assert.deepEqual(tried, [repoRoot, "erix-agent"]);

  const loaded = await core.loadErixAgent({ env: { ERIX_AGENT_LIB: repoRoot } });
  assert.equal(loaded.libRoot, repoRoot);
  assert.equal(loaded.binToolsEntry, path.join(repoRoot, "bin", "tools.js"));
  assert.equal(typeof loaded.index.runToolLoop, "function");
  assert.equal(typeof loaded.index.createOpenAIProvider, "function");
  // 内置工具装配复用 bin/tools.js 的同一个函数，不复制实现
  assert.equal(typeof loaded.binTools.createCliTools, "function");
  assert.equal(typeof loaded.binTools.buildCliToolsSystemPrompt, "function");

  // env 指向不存在的目录 → 回退裸包名（此仓未自装 erix-agent，故两路皆空 → 明确报错而非崩）
  const failures = [];
  await assert.rejects(
    core.loadErixAgent({
      env: { ERIX_AGENT_LIB: path.join(tmpdir(), "no-such-erix-checkout") },
      importModule: async (specifier) => {
        failures.push(specifier);
        throw new Error(`cannot import ${specifier}`);
      },
    }),
    (error) => {
      assert.equal(error.code, "lib_missing");
      assert.match(error.message, /ERIX_AGENT_LIB/u);
      assert.match(error.message, /erix-agent/u);
      assert.ok(error.detail.includes("cannot import erix-agent"));
      return true;
    },
  );
  assert.deepEqual(failures, ["erix-agent"]);
});

test("loadModelSlot：slots.default + apiKeyEnv 落值 + model 覆盖 + 元数据缺失诊断", async () => {
  const dir = await tempDir();
  const lib = { createJsonFileModelConfigProvider: core_loadJsonProvider };

  const goodPath = path.join(dir, "good.json");
  writeFileSync(goodPath, JSON.stringify({
    slots: {
      default: {
        endpoint: "https://relay.example/v1",
        model: "slot-model",
        apiKeyEnv: "ERIX_RUN_TEST_KEY",
        contextWindowTokens: 131_072,
        maxOutputTokens: 32_768,
      },
      cheap: { endpoint: "https://other/v1", model: "cheap-model", apiKey: "cheap" },
    },
  }), "utf8");

  process.env.ERIX_RUN_TEST_KEY = "from-env";
  const loaded = await core.loadModelSlot({ lib, configPath: goodPath, modelOverride: "override-model" });
  assert.equal(loaded.slot.model, "override-model");
  assert.equal(loaded.slot.apiKey, "from-env");
  assert.equal(loaded.slot.contextWindowTokens, 131_072);
  assert.equal(loaded.metadataMissing, undefined, "元数据齐全时不给缺失诊断");

  // 预算元数据缺失（#182：compaction 与聚合输出预算整轮关闭）→ 明确诊断，不静默
  const barePath = path.join(dir, "bare.json");
  writeFileSync(barePath, JSON.stringify({
    slots: { default: { endpoint: "https://relay.example/v1", model: "m", apiKey: "k" } },
  }), "utf8");
  const bare = await core.loadModelSlot({ lib, configPath: barePath });
  assert.equal(bare.metadataMissing.source, "config");
  assert.deepEqual(bare.metadataMissing.missingFields, ["contextWindowTokens", "maxOutputTokens"]);
  assert.match(bare.metadataMissing.detail, /compaction and aggregate output budget are disabled/u);

  // 配置缺失：报 config_missing 且消息里带路径（可用 ERIX_CONFIG_PATH 改路径）
  const missing = path.join(dir, "nope.json");
  await assert.rejects(core.loadModelSlot({ lib, configPath: missing }), (error) => {
    assert.equal(error.code, "config_missing");
    assert.ok(error.message.includes(missing));
    assert.match(error.message, /ERIX_CONFIG_PATH/u);
    return true;
  });

  // 槽位不存在 / 必填字段缺失：config_invalid
  const noSlot = path.join(dir, "no-slot.json");
  writeFileSync(noSlot, JSON.stringify({ slots: {} }), "utf8");
  await assert.rejects(core.loadModelSlot({ lib, configPath: noSlot }), (error) => {
    assert.equal(error.code, "config_invalid");
    assert.ok(error.message.includes(noSlot));
    return true;
  });

  const noKey = path.join(dir, "no-key.json");
  writeFileSync(noKey, JSON.stringify({
    slots: { default: { endpoint: "https://relay.example/v1", model: "m" } },
  }), "utf8");
  await assert.rejects(core.loadModelSlot({ lib, configPath: noKey }), (error) => {
    assert.equal(error.code, "config_invalid");
    assert.match(error.message, /apiKey/u);
    return true;
  });

  delete process.env.ERIX_RUN_TEST_KEY;
});

// 直接用库里的 json-file provider（loadModelSlot 只依赖这一个入口）
function core_loadJsonProvider({ path: configPath }) {
  return createJsonFileModelConfigProvider({ path: configPath });
}

test("buildLoopOptions：参数 → runToolLoop 选项装配（策略名/预算元数据/观察者/生命周期）", () => {
  const controller = new AbortController();
  const provider = { chat: async () => ({ content: [], stopReason: "end_turn" }) };
  const store = createMemoryTranscriptStore();
  const assembly = { tools: [{ name: "exec" }], executeTool: async () => "ok" };

  const options = core.buildLoopOptions({
    params: {
      task: "修 bug", cwd: "/work/proj", maxRounds: 9, timeoutMs: 60_000,
    },
    slot: fakeSlot().slot,
    provider,
    tools: assembly,
    store,
    signal: controller.signal,
    runId: "run-1",
    system: "SYS",
    onEvent: () => {},
    onObserverError: () => {},
    diagnostics: { error: () => {} },
    reflection: false,
  });

  assert.equal(options.provider, provider, "端口对象仍留在顶层");
  assert.equal(at(options, "config.input.system"), "SYS");
  assert.equal(at(options, "config.input.initialUserMessage"), "修 bug");
  assert.equal(at(options, "config.metadata.task"), "修 bug", "契约要求显式传 task 作为简报来源");
  assert.equal(options.tools, assembly.tools, "#527：tools 是永久顶层面（第三站）");
  assert.equal(options.executeTool, assembly.executeTool, "端口对象仍留在顶层");
  assert.equal(at(options, "config.run.maxRounds"), 9);
  assert.equal(at(options, "config.timing.timeoutMs"), 60_000);
  assert.equal(options.signal, controller.signal);
  assert.equal(options.store, store);
  assert.equal(at(options, "config.run.runId"), "run-1");
  assert.equal(at(options, "config.input.wrapup"), false, "对话型宿主不收 JSON 信封");
  assert.equal(at(options, "config.run.stream"), false);
  assert.equal(at(options, "config.run.reflection"), false);
  // issue #261127-12 禁的是**策略名字串**（`folding.context.strategy`，会被引擎 TypeError 拒），
  // 不是整个 `folding` 组：261204 起 harness 显式下发折叠摘要的两条死线（引擎缺省 30s/30s 在长任务
  // 上必超，而摘要器失败 0.35 起是终态错误 ⇒ 整条 run 死）。
  assert.deepEqual(at(options, "config.folding"), {
    context: { summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000 },
  }, "folding 组只许带这两条时间死线");
  assert.equal(Object.hasOwn(at(options, "config.folding.context") ?? {}, "strategy"), false,
    "issue #261127-12：策略名字串仍然不许出现");
  assert.deepEqual(at(options, "config.metadata.modelMetadata"), { contextWindowTokens: 200_000, maxOutputTokens: 4_096 });
  assert.equal(typeof at(options, "capabilities.hooks.onEvent"), "function");
  assert.equal(typeof at(options, "capabilities.hooks.onObserverError"), "function");
  assert.deepEqual(at(options, "config.run.completion.signals").slice(0, 1), ["任务已完成"]);
  assert.equal(at(options, "config.run.completion.maxNoToolRounds"), 3);
  // 一个旋钮只写一侧：上面那些键在顶层一个都不许留（留了就是「两个真相来源」）。
  for (const flatKey of ["system", "maxRounds", "timeoutMs", "runId", "reflection", "context", "completion"]) {
    assert.equal(Object.hasOwn(options, flatKey), false, `${flatKey} 不许再以扁平键出现`);
  }

  // 无 strategy / 元数据不齐 → 两个字段都不给（#182：跨候选不合并，缺一个不如不给）
  const bare = core.buildLoopOptions({
    params: { task: "t", cwd: "/w", maxRounds: 8, timeoutMs: 1000 },
    slot: { endpoint: "e", model: "m", apiKey: "k", contextWindowTokens: 100 },
    provider,
    tools: assembly,
    store,
    signal: controller.signal,
    runId: "run-2",
  });
  // 同上：只许带两条时间死线，不许带策略名字串（#261127-12 的禁令针对名字串）。
  assert.deepEqual(at(bare, "config.folding"), {
    context: { summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000 },
  }, "harness 只写两条时间死线，不写策略名");
  assert.equal(Object.hasOwn(at(bare, "config.folding.context") ?? {}, "strategy"), false);
  assert.equal(Object.hasOwn(bare.config.metadata, "modelMetadata"), false);
  assert.equal(Object.hasOwn(bare.config.run, "reflection"), false, "reflection 未指定时交给引擎缺省");
  assert.equal(Object.hasOwn(bare, "capabilities"), false, "没有回调 ⇒ 连 capabilities 容器都没有");
});

test("runErixRun：正常路径产出结构化载荷（finalText/rounds/usage/termination/diagnostics）", async () => {
  const provider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "c1", name: "exec", input: { command: "node -t" } }],
      stopReason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 2 },
    },
    { content: [{ type: "text", text: "任务已完成：修好了 a.js 第 2 行" }], stopReason: "end_turn", usage: { input_tokens: 5, output_tokens: 3 } },
  ]);
  const captured = {};
  const progressLines = [];
  const payload = await core.runErixRun(
    { task: "修 bug", cwd: repoRoot, maxRounds: 6 },
    makeDeps({
      provider,
      captured,
      progress: (line) => progressLines.push(line),
      extra: { configPath: "/tmp/whatever.json" },
    }),
  );

  assert.equal(payload.ok, true);
  assert.equal(payload.termination.reason, "end_turn");
  assert.equal(payload.truncated, false);
  assert.equal(payload.timeout, false);
  assert.equal(payload.aborted, false);
  assert.match(payload.finalText, /修好了/u);
  assert.equal(payload.rounds, 2);
  assert.equal(payload.rounds, 2);
  assert.deepEqual(payload.usage, { input_tokens: 15, output_tokens: 5 });
  assert.equal(payload.diagnostics.observerErrors.count, 0);
  assert.equal(payload.diagnostics.modelMetadataMissing, null);
  assert.equal(payload.diagnostics.model, "slot-model");
  // issue #261127-12：`strategy` 选项已删 ⇒ diagnostics 不再带 strategy 字段。
  assert.equal(Object.hasOwn(payload.diagnostics, "strategy"), false);
  assert.equal(payload.diagnostics.libSource, "fake://lib");
  // issue #1295：既有形状的 `deps.loadLib` 桩**没有** `libRoot` ⇒ 两个新键恒在场但为 null
  //（自报不许抛、不许猜；成功路径先钉这里，抛错路径由两条终局形状不分叉那条断言兜）。
  assert.equal(payload.diagnostics.libRoot, null);
  assert.equal(payload.diagnostics.engineVersion, null);
  assert.equal(payload.diagnostics.timeoutMs, core.DEFAULT_TIMEOUT_MS);
  assert.equal(payload.diagnostics.compaction.events, 0);

  // 装配确实落到 runToolLoop 手上
  assert.equal(at(captured.options, "config.run.maxRounds"), 6);
  // issue #261127-12 禁的是策略名字串；两条时间死线是 261204 起**必须**下发的。
  assert.deepEqual(at(captured.options, "config.folding"), {
    context: { summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000 },
  });
  assert.equal(Object.hasOwn(at(captured.options, "config.folding.context") ?? {}, "strategy"), false);
  assert.deepEqual(at(captured.options, "config.metadata.modelMetadata"), { contextWindowTokens: 200_000, maxOutputTokens: 4_096 });
  assert.match(at(captured.options, "config.input.system"), /TOOLS\(todo=off\)/u);
  assert.match(at(captured.options, "config.input.system"), /工作目录 /u);

  // 进度通道拿到了轮次与工具事件
  const joined = progressLines.join("\n");
  assert.match(joined, /erix_run 启动/u);
  assert.match(joined, /round 1 开始/u);
  assert.match(joined, /→ exec/u);
  assert.match(joined, /erix_run 结束：termination=end_turn/u);
});

test("runErixRun：abort → 结构化终局载荷读 #180 抛错载荷（usage/rounds/finalText 不归零）", async () => {
  const controller = new AbortController();
  let calls = 0;
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat() {
      calls += 1;
      if (calls > 1) return new Promise(() => {}); // 第二轮永悬，由 abort 抢输
      return {
        content: [{ type: "tool_use", id: `c${calls}`, name: "exec", input: { command: "sleep 1" } }],
        stopReason: "tool_use",
        usage: { input_tokens: 120, output_tokens: 30 },
      };
    },
  };
  const captured = {};
  const lines = [];
  const run = core.runErixRun(
    { task: "改点什么", cwd: repoRoot },
    { ...makeDeps({ provider, captured }), signal: controller.signal, onProgress: (line) => lines.push(line) },
  );

  await waitUntil(() => calls >= 2);
  controller.abort(new Error("user stopped"));
  const payload = await run;

  assert.equal(payload.ok, false);
  assert.equal(payload.termination.reason, "aborted");
  assert.equal(payload.aborted, true);
  assert.equal(payload.timeout, false);
  assert.equal(payload.termination.partial, true);
  // #180：中止的 run 真的花过 token，用量/轮号必须从抛错载荷里读回来
  assert.equal(payload.usage.input_tokens, 120);
  assert.equal(payload.usage.output_tokens, 30);
  assert.equal(payload.rounds, 1);
  assert.equal(typeof payload.finalText, "string");
  assert.match(lines.join("\n"), /erix_run 终局（抛错路径）：aborted/u);
});

test("#1295：结果面自报 libRoot/engineVersion（真 libRoot ⇒ 真版本号；桩缺格 ⇒ null 不抛）", async () => {
  const provider = () => createFakeProvider([
    { content: [{ type: "text", text: "任务已完成" }], stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
  ]);

  // ① 装载面给得出 libRoot（真包根里有 package.json）⇒ 两键都给真值。
  const rootDir = await tempDir("erix-run-1295-root-");
  writeFileSync(path.join(rootDir, "package.json"), JSON.stringify({ name: "erix-agent", version: "0.0.1-selfreport" }), "utf8");
  const reported = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 4 },
    makeDeps({ provider: provider(), lib: fakeLib({ libRoot: rootDir }), captured: {} }),
  );
  assert.equal(reported.ok, true);
  assert.equal(reported.diagnostics.libRoot, rootDir, "libRoot = 装载面解析出的包根");
  assert.equal(reported.diagnostics.engineVersion, "0.0.1-selfreport", "engineVersion = 那份 package.json 的 version");

  // ② 包根里那份 package.json 坏了 / version 形状不对 ⇒ null（绝不猜、绝不抛，run 照常跑完）。
  const brokenDir = await tempDir("erix-run-1295-broken-");
  writeFileSync(path.join(brokenDir, "package.json"), "{not json", "utf8");
  const broken = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 4 },
    makeDeps({ provider: provider(), lib: fakeLib({ libRoot: brokenDir }), captured: {} }),
  );
  assert.equal(broken.ok, true, "读版本号失败不得影响 run");
  assert.equal(broken.diagnostics.libRoot, brokenDir, "libRoot 本身仍是事实，照报");
  assert.equal(broken.diagnostics.engineVersion, null, "JSON 坏了 ⇒ null，不猜");

  const shapeDir = await tempDir("erix-run-1295-shape-");
  writeFileSync(path.join(shapeDir, "package.json"), JSON.stringify({ version: 42 }), "utf8");
  assert.equal(core.readEngineVersion(shapeDir), null, "version 不是字符串 ⇒ null");
  assert.equal(core.readEngineVersion(""), null);
  assert.equal(core.readEngineVersion(undefined), null);
  assert.equal(core.readEngineVersion("/does/not/exist-erix-run-1295"), null, "目录不存在 ⇒ null，不抛");

  // ③ 抛错路径同形：装配成功但内层抛错 ⇒ 两个新键仍在（共用 buildDiagnostics）。
  const throwing = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 4 },
    { ...makeDeps({ provider: provider(), lib: fakeLib({ libRoot: rootDir }), captured: {} }),
      runLoop: async () => { throw new Error("engine exploded 1295"); } },
  );
  assert.equal(throwing.ok, false);
  assert.equal(throwing.diagnostics.libRoot, rootDir, "抛错路径不许少键（两条终局形状不分叉）");
  assert.equal(throwing.diagnostics.engineVersion, "0.0.1-selfreport");
});

test("runErixRun：timeoutMs 到点硬 abort 并标注 timeout", async () => {
  const provider = {
    async chat() {
      return new Promise(() => {});
    },
  };
  const lines = [];
  const payload = await core.runErixRun(
    { task: "长跑", cwd: repoRoot, timeoutMs: core.MIN_TIMEOUT_MS },
    makeDeps({ provider, progress: (line) => lines.push(line) }),
  );
  assert.equal(payload.timeout, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.termination.reason, "aborted");
  assert.deepEqual(payload.usage, { input_tokens: 0, output_tokens: 0 }, "#180：零值而非缺字段");
  assert.match(lines.join("\n"), new RegExp(`超时 ${core.MIN_TIMEOUT_MS}ms`, "u"));
});

test("runErixRun：观察者抛错只计数不杀 run（进度通道自防 + 引擎错账户入档）", async () => {
  // (a) 进度通道（pi 的 onUpdate）抛错：run 必须跑完，错只进 diagnostics.observerErrors
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "任务已完成：好了" }], stopReason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 } },
  ]);
  const captured = {};
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot },
    makeDeps({
      provider,
      captured,
      progress: () => {
        throw new Error("onUpdate exploded");
      },
    }),
  );

  assert.equal(payload.ok, true, "观察者抛错不得改变终局");
  assert.equal(payload.termination.reason, "end_turn");
  assert.ok(payload.diagnostics.observerErrors.count >= 1);
  assert.equal(payload.diagnostics.observerErrors.samples[0].channel, "onProgress");
  assert.equal(payload.diagnostics.observerErrors.samples[0].message, "onUpdate exploded");

  // (b) 引擎隔离观察者抛错后经 onObserverError 上报的错要计数；持久化错误则**只提示不记账**
  //     （引擎的 `reportPersistenceError` 已无条件先入账 ⇒ 引擎账本 = 权威）
  const engineReported = await core.runErixRun({ task: "t", cwd: repoRoot }, {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => fakeLib(),
    loadSlot: async () => fakeSlot(),
    createProvider: () => createFakeProvider([]),
    createAssembly: () => ({ tools: [], executeTool: async () => "ok" }),
    createStore: () => createMemoryTranscriptStore(),
    runLoop: async (options) => {
      // 模拟引擎的错账户上报（docs/host-consumer-contract.md「Observer callback errors」）
      at(options, "capabilities.hooks.onObserverError")(new Error("engine-reported"), { channel: "onJudge", round: 3, type: "judge" });
      at(options, "capabilities.hooks.onPersistenceError")(new Error("store down"));
      return {
        finalText: "ok",
        rounds: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
        termination: { reason: "end_turn" },
        verification: { status: "skipped" },
        compactionStats: [],
      };
    },
  });

  assert.equal(engineReported.ok, true);
  assert.equal(engineReported.diagnostics.observerErrors.count, 1);
  assert.deepEqual(
    {
      channel: engineReported.diagnostics.observerErrors.samples[0].channel,
      round: engineReported.diagnostics.observerErrors.samples[0].round,
    },
    { channel: "onJudge", round: 3 },
  );
  assert.deepEqual(engineReported.diagnostics.persistenceErrors, { count: 0, samples: [] },
    "回调不产生独立账单：这个 fake runLoop 没交回 `unpersisted` ⇒ 引擎说没东西没存上 ⇒ 本层不替它补记");
});

test("runErixRun：引擎抛错路径同样给出结构化载荷（termination/usage/rounds 齐全）", async () => {
  // fake provider 脚本耗尽 → 引擎在 run 生命周期内抛错
  const provider = createFakeProvider([]);
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot },
    makeDeps({ provider }),
  );

  assert.equal(payload.ok, false);
  assert.equal(payload.termination.reason, "failed");
  assert.equal(typeof payload.termination.detail, "string");
  assert.equal(payload.termination.errorCode, "unknown", "#176：错误没带分类时不发明 errorCode");
  assert.deepEqual(payload.usage, { input_tokens: 0, output_tokens: 0 });
  assert.equal(payload.rounds, 0);
  assert.equal(payload.finalText, "");
  assert.match(payload.error.message, /Fake provider script exhausted/u);
});

test("runErixRun：装配期失败（库缺失 / 配置缺失）不抛给调用方，转成 ok:false + code", async () => {
  const libMissing = await core.runErixRun({ task: "t", cwd: repoRoot }, {
    env: {},
    home: "/tmp/fake-home",
    loadLib: () => {
      throw new core.ErixRunError("lib_missing", "找不到 erix-agent 库");
    },
  });
  assert.equal(libMissing.ok, false);
  assert.equal(libMissing.error.code, "lib_missing");
  assert.equal(libMissing.error.stage, "assembly");
  assert.deepEqual(libMissing.usage, { input_tokens: 0, output_tokens: 0 });
  assert.equal(libMissing.termination.reason, "failed");

  const configMissing = await core.runErixRun({ task: "t", cwd: repoRoot }, {
    env: {},
    home: "/tmp/fake-home",
    loadLib: async () => fakeLib(),
    // 不注入 loadSlot：走真实 loadModelSlot，指向一个不存在的路径
    configPath: path.join(tmpdir(), "definitely-missing-erix-config.json"),
    createProvider: () => {
      throw new Error("provider 不该被构造");
    },
  });
  assert.equal(configMissing.ok, false);
  assert.equal(configMissing.error.code, "config_missing");
  assert.match(configMissing.error.message, /模型配置不存在/u);
  assert.equal(configMissing.diagnostics.observerErrors.count, 0);

  const badParams = await core.runErixRun({ task: "", cwd: "relative" }, { env: {}, home: "/tmp/fake-home" });
  assert.equal(badParams.ok, false);
  assert.equal(badParams.error.code, "bad_params");
});

/** 组装一个「不注入 store」的 deps：#207 R3 的落盘路径必须走真 createFileTranscriptStore。 */
function makeDepsWithoutStore({ provider, lib = fakeLib(), slot = fakeSlot(), captured, extra = {} }) {
  return {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => lib,
    loadSlot: async () => slot,
    createProvider: () => provider,
    createAssembly: () => ({ tools: [], executeTool: async () => "tool-ok" }),
    runLoop: (options) => {
      if (captured) captured.options = options;
      return runToolLoop(options);
    },
    ...extra,
  };
}

const TWO_ROUND_SCRIPT = [
  {
    content: [{ type: "tool_use", id: "c1", name: "exec", input: { command: "node -e 1" } }],
    stopReason: "tool_use",
    usage: { input_tokens: 7, output_tokens: 2 },
  },
  { content: [{ type: "text", text: "任务已完成：落了盘" }], stopReason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 } },
];

test("#207 R3：safeRunIdForFile 与引擎 safeRunId 逐字同式（算错就是报一个不存在的路径）", () => {
  for (const runId of [
    "run-1",
    "erix-run-2026-10-11T13-30-00-000Z-a1b2c3",
    "a.b.c",
    ".hidden",
    ".",
    "..",
    "run-h-abc",
    "with space",
    "中文目录",
    "a/b",
    "a\\b",
    "",
    "a\"b",
    // issue #1232：侧车后缀（含大小写变体）也要与引擎同式
    "job.recovery",
    "job.partial",
    "job.folds",
    "job.PARTIAL",
  ]) {
    assert.equal(core.safeRunIdForFile(runId), safeRunId(runId), `safeRunId 分叉：${JSON.stringify(runId)}`);
  }
  // 本层自己生成的 runId 必然落在「可读不哈希」那一支，否则产物路径会变成 run-h-*
  assert.match(core.safeRunIdForFile("erix-run-2026-10-11T13-30-00-000Z-a1b2c3"), /^erix-run-/u);
});

test("#207 R3：sessionDir / transcript 参数解析（缺省不落盘、file 同义、~ 展开、相对路径 bad_params）", async () => {
  const home = await tempDir("erix-run-home-");
  // 不传 = 纯内存（现有默认语义）
  assert.equal("sessionDir" in core.parseRunParams({ task: "t", cwd: "/tmp" }, { home }), false);
  assert.equal("sessionDir" in core.parseRunParams({ task: "t", cwd: "/tmp", transcript: "" }, { home }), false);
  // 显式「不落盘」别名
  for (const alias of ["memory", "none", "off", "MEMORY"]) {
    assert.equal("sessionDir" in core.parseRunParams({ task: "t", cwd: "/tmp", transcript: alias }, { home }), false);
  }
  // transcript:"file" 的同义写法 → 缺省目录与 AGENTS.md §6 布局一致
  assert.equal(
    core.parseRunParams({ task: "t", cwd: "/tmp", transcript: "file" }, { home }).sessionDir,
    path.join(home, ".erix", "transcripts"),
  );
  // sessionDir：~ 展开 + 绝对路径直用；两个都给时 sessionDir 赢
  assert.equal(
    core.parseRunParams({ task: "t", cwd: "/tmp", sessionDir: "~/sessions" }, { home }).sessionDir,
    path.join(home, "sessions"),
  );
  assert.equal(
    core.parseRunParams({ task: "t", cwd: "/tmp", sessionDir: "/srv/logs", transcript: "file" }, { home }).sessionDir,
    "/srv/logs",
  );
  // 相对路径直接 bad_params（与 cwd 同口径）
  assert.throws(
    () => core.parseRunParams({ task: "t", cwd: "/tmp", sessionDir: "logs/relative" }, { home }),
    (error) => error.code === "bad_params" && /sessionDir/u.test(error.message),
  );
});

test("#207 R3：不传 sessionDir 时一个字节也不落盘（内存行为逐字不变）", async () => {
  const home = await tempDir("erix-run-home-");
  const fileStoreCalls = [];
  const lib = fakeLib();
  lib.index.createFileTranscriptStore = (input) => {
    fileStoreCalls.push(input);
    throw new Error("纯内存模式下不得碰文件 store");
  };
  const captured = {};
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 6 },
    { ...makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT), lib, captured }), home },
  );

  assert.equal(payload.ok, true, `run 必须跑完：${JSON.stringify(payload.termination)}`);
  assert.deepEqual(fileStoreCalls, [], "没给 sessionDir 就不能去造文件 store");
  assert.equal(typeof captured.options.store.appendRound, "function");
  assert.equal(at(captured.options, "capabilities.hooks.onJudge"), undefined, "不落盘时不接 judge 观察者");
  assert.deepEqual(readdirSync(home), [], "缺省路径不能在注入的 home 下建任何东西（不污染 ~/.erix）");
  assert.equal(existsSync(path.join(home, ".erix")), false);
});

test("#207 R3：传 sessionDir 时 transcript 真落盘（文件 store，路径由 sessionDir+runId 推出）", async () => {
  const dir = await tempDir("erix-run-session-");
  const sessionDir = path.join(dir, "nested", "transcripts");
  const captured = {};
  const payload = await core.runErixRun(
    { task: "落个盘", cwd: repoRoot, maxRounds: 6, sessionDir },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT), captured }),
  );

  assert.equal(payload.ok, true, JSON.stringify(payload.termination));
  assert.equal(typeof at(captured.options, "capabilities.hooks.onJudge"), "function", "落盘时必须接上 judge 写入器");
  const runId = payload.diagnostics.runId;
  const transcriptPath = path.join(sessionDir, `${runId}.jsonl`);
  assert.equal(existsSync(transcriptPath), true, `transcript 应在 ${transcriptPath}`);
  const records = readFileSync(transcriptPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  // round 0 是引擎开跑前预落的用户轮（resume 锚点），模型轮从 1 开始。
  // 工单 261021 写侧之后**一轮不止一行**（消息行 + 只留元数据的轮行）。
  // issue #1274（阶段 3-a-2）：正文行从轮通道换到 **messages 侧车**（`<runId>.messages.jsonl`）
  // ⇒ 主账本文件里只剩轮次行/种子行，正文行改成钉「在侧车里、按 (round,seq) 就位、origin 由
  // 写入方声明」。两个文件各自读、各自钉（不是合起来看差不多就行）：主账本不许再有消息行。
  const roundRows = records.filter((record) => record.kind !== "message");
  assert.deepEqual(roundRows.map((record) => record.round), [0, 1, 2]);
  assert.deepEqual(
    records.filter((record) => record.kind === "message").map((record) => `${record.round}:${record.seq}`),
    [],
    "#1274：主账本文件里不再有正文行（换道到侧车）",
  );
  const messagesPath = path.join(sessionDir, `${runId}.messages.jsonl`);
  assert.equal(existsSync(messagesPath), true, `正文必须落在 messages 侧车 ${messagesPath}`);
  const messageRows = readFileSync(messagesPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(
    messageRows.map((record) => `${record.round}:${record.seq}`),
    ["1:0", "1:1", "2:0"],
    "assistant 正文与工具结果各自一行（侧车里没有 partOf：同轮结果由读侧按 (round,seq) 归并）",
  );
  assert.deepEqual(messageRows.map((record) => record.origin), ["model", "tool", "model"],
    "#1274 §12.2：origin 由写入方声明（正文 = model，工具结果 = tool），不从内容反推");
  assert.match(JSON.stringify(records.at(-1).response.content), /落了盘/u);
  // 落盘只跟 sessionDir 有关，不往 cwd / home 里渗
  assert.deepEqual(readdirSync(dir), ["nested"]);
  // 未落盘与落盘的差：同一个 deps 不传 sessionDir 时目录根本不会被建
  const untouched = await tempDir("erix-run-memory-");
  await core.runErixRun(
    { task: "t", cwd: repoRoot },
    { ...makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT) }), home: untouched },
  );
  assert.deepEqual(readdirSync(untouched), []);
});

test("#207 R3：sessionDir 指到一个已存在的文件 → 归一成 bad_params 终局，不抛给调用方", async () => {
  const dir = await tempDir("erix-run-bad-dir-");
  const blocker = path.join(dir, "not-a-dir");
  writeFileSync(blocker, "x", "utf8");
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, sessionDir: blocker },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT) }),
  );
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "bad_params");
  assert.match(payload.error.message, /sessionDir/u);
  assert.equal(payload.termination.reason, "failed");
});

test("#207 R3：judge 决策与 run_outcome 落进 <sessionDir>/outputs/<runId>/judge.log（形状能分辨「不扩」 vs「缺字段」）", async () => {
  const sessionDir = await tempDir("erix-run-judge-");
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, sessionDir }, {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => fakeLib(),
    loadSlot: async () => fakeSlot(),
    createProvider: () => createFakeProvider([]),
    createAssembly: () => ({ tools: [], executeTool: async () => "ok" }),
    runLoop: async (options) => {
      // 三种引擎真实会发的形状：明确不扩 / 没给 extend 字段（fail-closed）/ parse 失败
      at(options, "capabilities.hooks.onJudge")({
        round: 3, kind: "round", action: "decline_extend", runId: at(options, "config.run.runId"), model: "slot-model",
        decision: { done: false, confidence: 0.5, reason: "", evidence: "", extend: false, extendReason: "够了" },
      });
      at(options, "capabilities.hooks.onJudge")({
        round: 4, kind: "round", action: "nudge", runId: at(options, "config.run.runId"), model: "slot-model",
        decision: { done: false, confidence: 0.5, reason: "", evidence: "" },
      });
      at(options, "capabilities.hooks.onJudge")({
        round: 5, kind: "round", action: "degraded", error: "parse", decision: null,
        runId: at(options, "config.run.runId"), model: "slot-model",
      });
      at(options, "capabilities.hooks.onEvent")({
        type: "run_outcome", runId: at(options, "config.run.runId"), model: "slot-model", rounds: 5, judgeRecordCount: 3,
        termination: { reason: "max_rounds_cap" }, verification: { status: "skipped" },
      });
      return {
        finalText: "任务已完成", rounds: 5,
        usage: { input_tokens: 1, output_tokens: 1 }, termination: { reason: "max_rounds_cap" },
      };
    },
  });

  const runId = payload.diagnostics.runId;
  const judgeLogPath = path.join(sessionDir, "outputs", runId, "judge.log");
  assert.equal(existsSync(judgeLogPath), true, `judge.log 应在 ${judgeLogPath}`);
  const lines = readFileSync(judgeLogPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 4, "三条决策 + 末行 run_outcome 汇总");
  for (const line of lines) {
    assert.equal(line.runId, runId, "每条带 runId（AGENTS.md §6）");
    assert.equal(line.model, "slot-model", "每条带实际 model");
    assert.equal(line.ts, "2023-11-14T22:13:20.000Z");
  }
  assert.equal(lines.at(-1).type, "run_outcome");
  assert.equal("kind" in lines.at(-1), false, "汇总记录不得伪装成决策记录（契约的判别键）");
  assert.equal(lines.at(-1).termination.reason, "max_rounds_cap");
  assert.equal(lines[0].extendDecision, "no");
  assert.equal(lines[0].decision.extend, false, "引擎原字段一字不动");
  assert.equal(lines[1].extendDecision, "missing");
  assert.equal("extend" in lines[1].decision, false, "「缺字段」不能被写入器掩盖成 false");
  assert.equal("extendDecision" in lines[2], false, "degraded（decision:null）不写判别键");
});

test("#207 R3：judge.log 写不进去只记账，不把已跑完的 run 带成 failed", async () => {
  const dir = await tempDir("erix-run-judge-broken-");
  const sessionDir = path.join(dir, "transcripts");
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, sessionDir }, {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => fakeLib(),
    loadSlot: async () => fakeSlot(),
    createProvider: () => createFakeProvider([]),
    createAssembly: () => ({ tools: [], executeTool: async () => "ok" }),
    runLoop: async (options) => {
      // outputs/<runId>/judge.log 位置上站了一个**目录** → append 必炸（ENOTDIR/EISDIR）
      mkdirSync(path.join(sessionDir, "outputs", at(options, "config.run.runId"), "judge.log"), { recursive: true });
      at(options, "capabilities.hooks.onJudge")({ round: 1, kind: "round", decision: { done: true, confidence: 1 }, runId: at(options, "config.run.runId") });
      return {
        finalText: "ok", rounds: 1, usage: { input_tokens: 1, output_tokens: 1 },
        termination: { reason: "end_turn" },
      };
    },
  });

  assert.equal(payload.ok, true, "审计面写失败不得改变终局");
  assert.equal(payload.diagnostics.persistenceErrors.count, 1);
  assert.equal(payload.diagnostics.persistenceErrors.samples[0].channel, "judgeLog");
});

test("#207 R4：artifacts / extensionCount / maxExtensions / resumable（不落盘时 null，不编造路径）", async () => {
  // ① 纯内存：两个路径都是 null（而不是“猜一个”），resumable 是**事实** ⇒ false（没有账本可续跑）
  const memory = await core.runErixRun(
    { task: "t", cwd: repoRoot },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT) }),
  );
  assert.equal(memory.ok, true);
  assert.deepEqual(memory.artifacts, { transcriptPath: null, judgeLogPath: null });
  assert.equal(memory.extensionCount, 0);
  assert.equal(memory.maxExtensions, 0, "judge 没开启 = 根本没有扩轮额度");
  assert.equal(memory.resumable, false, "#207 R2：纯内存 run 没有账本，不得声称可续跑");
  // #207 R2：坐标与「为什么不能续跑」都写在 diagnostics.resume 里（不是一句空话）。
  assert.deepEqual(memory.diagnostics.resume, {
    resumable: false,
    handle: null,
    handleKind: null,
    runId: memory.diagnostics.runId,
    sessionDir: null,
    transcriptPath: null,
    reason: core.RESUME_REASON_MEMORY,
    resumedFrom: null,
  });
  // 不落盘也不往 diagnostics 里撒谎
  assert.equal(memory.diagnostics.sessionDir, null);
  assert.deepEqual(memory.diagnostics.reflection, {
    enabled: false, requested: {}, maxExtensions: 0,
  });

  // ② 落盘：两个路径都是真文件，且等于由 runId 推出来的那个（不是硬编码）
  const sessionDir = await tempDir("erix-run-artifacts-");
  const persisted = await core.runErixRun(
    { task: "t", cwd: repoRoot, sessionDir },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT) }),
  );
  assert.equal(persisted.ok, true);
  const runId = persisted.diagnostics.runId;
  assert.equal(
    persisted.artifacts.transcriptPath,
    path.join(sessionDir, `${runId}.jsonl`),
    "transcriptPath 必须由 sessionDir + runId 推出",
  );
  assert.equal(
    persisted.artifacts.judgeLogPath,
    path.join(sessionDir, "outputs", runId, "judge.log"),
    "judgeLogPath 必须由 sessionDir + runId 推出（AGENTS.md §6 布局）",
  );
  for (const value of [persisted.artifacts.transcriptPath, persisted.artifacts.judgeLogPath]) {
    assert.equal(typeof value, "string");
    assert.equal(existsSync(value), true, `artifacts 里的路径必须在盘上：${value}`);
  }
  assert.equal(persisted.diagnostics.sessionDir, sessionDir);
  // #207 R2：落了盘 ⇒ resumable 是事实上的 true，handle 就是那个 transcript 路径。
  assert.equal(persisted.resumable, true);
  assert.deepEqual(persisted.diagnostics.resume, {
    resumable: true,
    handle: persisted.artifacts.transcriptPath,
    handleKind: "transcript",
    runId,
    sessionDir,
    transcriptPath: persisted.artifacts.transcriptPath,
    resumedFrom: null,
  });
});

test("#207 R4：judge 没跑过（judge.log 未建）时 judgeLogPath 仍是 null，不拿目录当一个产物", async () => {
  const sessionDir = await tempDir("erix-run-nojudge-");
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, sessionDir }, {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => fakeLib(),
    loadSlot: async () => fakeSlot(),
    createProvider: () => createFakeProvider([]),
    createAssembly: () => ({ tools: [], executeTool: async () => "ok" }),
    runLoop: async () => { throw new Error("引擎在发出任何 judge / run_outcome 之前就炸了"); },
  });
  assert.equal(payload.ok, false);
  assert.equal(payload.error.message, "引擎在发出任何 judge / run_outcome 之前就炸了");
  assert.equal(payload.artifacts.judgeLogPath, null, "没落过盘就没有路径");
  assert.equal(payload.artifacts.transcriptPath, null, "fake runLoop 没写任何轮记录");
  assert.equal(payload.resumable, false);
  assert.equal(payload.extensionCount, 0);
});

test("#207 R4：扩轮余量是从引擎回调里数出来的，不是字面量", async () => {
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 20, maxExtensions: 3 }, {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => fakeLib(),
    loadSlot: async () => fakeSlot(),
    createProvider: () => createFakeProvider([]),
    createAssembly: () => ({ tools: [], executeTool: async () => "ok" }),
    runLoop: async (options) => {
      // 引擎只在真的扩了轮时调 reflection.onReflection
      at(options, "capabilities.hooks.onReflection")({ round: 16, decision: { extend: true }, extendedTo: 28 });
      at(options, "capabilities.hooks.onReflection")({ round: 28, decision: { extend: true }, extendedTo: 40 });
      return {
        finalText: "任务已完成", rounds: 40,
        usage: { input_tokens: 2, output_tokens: 2 }, termination: { reason: "end_turn" },
      };
    },
  });
  assert.equal(payload.extensionCount, 2, "扩了几轮就报几轮");
  assert.equal(payload.maxExtensions, 3, "maxExtensions 是生效上限，不是已用次数");
  assert.equal(payload.resumable, false);
});

test("#207 R4：formatPayloadForModel 把决策事实也交给模型（artifacts / 扩轮余量 / resumable）", () => {
  const withFacts = core.formatPayloadForModel({
    finalText: "ok", rounds: 3, usage: { input_tokens: 1, output_tokens: 1 },
    termination: { reason: "end_turn" },
    artifacts: { transcriptPath: "/srv/logs/run-1.jsonl", judgeLogPath: "/srv/logs/outputs/run-1/judge.log" },
    extensionCount: 1, maxExtensions: 2, resumable: false,
    diagnostics: { observerErrors: { count: 0 }, persistenceErrors: { count: 0 }, compaction: {} },
  });
  assert.match(withFacts, /\[facts\] transcript=\/srv\/logs\/run-1\.jsonl/u);
  assert.match(withFacts, /judgeLog=\/srv\/logs\/outputs\/run-1\/judge\.log/u);
  assert.match(withFacts, /extensions=1\/2/u);
  assert.match(withFacts, /resumable=false/u);
  // 未落盘时给 none，不编一个看起来真的路径
  const bare = core.formatPayloadForModel({
    finalText: "ok", rounds: 1, usage: {}, termination: { reason: "end_turn" },
  });
  assert.match(bare, /\[facts\] transcript=none judgeLog=none extensions=0\/0 resumable=false/u);
  // 传了扩轮参数但 judge 没开 → 明说没生效
  const inert = core.formatPayloadForModel({
    finalText: "ok", termination: { reason: "end_turn" }, usage: {},
    diagnostics: { reflection: { enabled: false, requested: { maxExtensions: 5 }, maxExtensions: 0 } },
  });
  assert.match(inert, /扩轮参数未生效/u);
  assert.match(inert, /"maxExtensions":5/u);
});

test("#207 R1：maxExtensions 允许 0（引擎是 >=0 判断，0 = 关掉扩轮是有效配置），其余两个是正整数", () => {
  const tuned = core.parseRunParams({
    task: "t", cwd: "/tmp", maxExtensions: 0, maxRoundsCap: 24, extensionStep: 2,
  });
  assert.equal(tuned.maxExtensions, 0, "0 必须原样保留，不能被当「没传」回落");
  assert.equal(tuned.maxRoundsCap, 24);
  assert.equal(tuned.extensionStep, 2);
  // 不传 = 不往 reflection 里写这三个键（引擎默认值一个不动）
  const bare = core.parseRunParams({ task: "t", cwd: "/tmp" });
  for (const key of core.EXTENSION_PARAM_NAMES) {
    assert.equal(key in bare, false, `不传时不得凭空出现 ${key}`);
  }
  // 非法值一律 bad_params（抛在 parse 层，由 runErixRun 归一成终局）
  for (const raw of [
    { maxExtensions: -1 },
    { maxExtensions: 1.5 },
    { maxExtensions: "abc" },
    { maxExtensions: core.MAX_MAX_EXTENSIONS + 1 },
    { maxRoundsCap: 0 },
    { maxRoundsCap: -2 },
    { extensionStep: 0 },
    { extensionStep: Number.MAX_SAFE_INTEGER + 10 },
  ]) {
    assert.throws(
      () => core.parseRunParams({ task: "t", cwd: "/tmp", ...raw }),
      (error) => error.code === "bad_params" && error.name === "ErixRunError",
      `应当 bad_params：${JSON.stringify(raw)}`,
    );
  }
});

test("#207 R1：三个扩轮参数直传引擎 reflection（含 maxExtensions:0），judge 闸门关着时整体不下发并如实报", async () => {
  const captured = {};
  const zero = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20, maxExtensions: 0, maxRoundsCap: 24, extensionStep: 2 },
    makeDepsWithoutStore({ provider: createFakeProvider([]), captured }),
  );
  // #498 S6：`reflection` 拆成两半——数据半边在 `config.run.reflection`，回调半边
  // （`onReflection`）在 `capabilities.hooks.onReflection`。
  assert.deepEqual(
    Object.keys(at(captured.options, "config.run.reflection")).sort(),
    ["enabled", "extensionStep", "maxExtensions", "maxRoundsCap"],
  );
  assert.equal(typeof at(captured.options, "capabilities.hooks.onReflection"), "function", "回调半边在能力面");
  assert.equal(at(captured.options, "config.run.reflection.maxExtensions"), 0, "0 必须真的传给引擎");
  assert.equal(at(captured.options, "config.run.reflection.maxRoundsCap"), 24);
  assert.equal(at(captured.options, "config.run.reflection.extensionStep"), 2);
  assert.equal(zero.maxExtensions, 0);
  assert.deepEqual(zero.diagnostics.reflection, {
    enabled: true,
    requested: { maxExtensions: 0, maxRoundsCap: 24, extensionStep: 2 },
    maxExtensions: 0,
  });

  // 不传 → reflection 里只有 enabled + onReflection，引擎默认值一个不覆盖
  const untouched = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20 },
    makeDepsWithoutStore({ provider: createFakeProvider([]), captured }),
  );
  assert.deepEqual(Object.keys(at(captured.options, "config.run.reflection")).sort(), ["enabled"]);
  assert.equal(at(captured.options, "config.run.reflection.maxExtensions"), undefined, "未传不得替引擎填默认值");
  assert.equal(
    untouched.maxExtensions,
    24,
    "返回面报的是生效上限（引擎缺省派生值：maxRounds 20 ⇒ step 10、cap 256 ⇒ ceil(236/10)=24）",
  );

  // 闸门关着（maxRounds < 16）→ 三个参数整体不下发，但 diagnostics/模型文本里要说清「没生效」
  const gated = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxExtensions: 5 },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT), captured }),
  );
  assert.equal(at(captured.options, "config.run.reflection"), false);
  assert.equal(gated.maxExtensions, 0);
  assert.deepEqual(gated.diagnostics.reflection.requested, { maxExtensions: 5 });
  assert.match(core.formatPayloadForModel(gated), /扩轮参数未生效/u);

  // ERIX_NO_REFLECTION=1 仍优先（与改动前同口径）
  await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20, maxExtensions: 1 },
    makeDepsWithoutStore({
      provider: createFakeProvider([]), captured, extra: { env: { ERIX_NO_REFLECTION: "1" } },
    }),
  );
  assert.equal(at(captured.options, "config.run.reflection"), false, "ERIX_NO_REFLECTION=1 依旧把整个 reflection 关掉");
});

// —— issue #322 的宿主侧口子：`judgeDoneAdvisory`（引擎 reflection.judgeDoneAdvisory 的透传口）——

test("#322 judgeDoneAdvisory 只认真布尔：true/false 原样进 params，脏值 bad_params，没传不凭空出现", () => {
  // (a) 两个合法值都**原样**保留（`false` 是宿主明确说了「关」，不是本层替引擎造的默认值）
  assert.equal(
    core.parseRunParams({ task: "t", cwd: "/tmp", judgeDoneAdvisory: true }).judgeDoneAdvisory,
    true,
  );
  assert.equal(
    core.parseRunParams({ task: "t", cwd: "/tmp", judgeDoneAdvisory: false }).judgeDoneAdvisory,
    false,
    "false 不许被当成「没传」丢掉",
  );

  // (b) 字符串 / 数字 / 对象 / 数组 ⇒ bad_params，文案逐字钉住（与 finalGuard 同族口径）
  for (const value of ["true", "false", "1", 1, 0, {}, [], [true]]) {
    assert.throws(
      () => core.parseRunParams({ task: "t", cwd: "/tmp", judgeDoneAdvisory: value }),
      (error) => {
        assert.equal(error.name, "ErixRunError");
        assert.equal(error.code, "bad_params");
        assert.equal(error.stage, "assembly");
        assert.equal(
          error.message,
          `judgeDoneAdvisory 只能是 true | false，收到 ${JSON.stringify(value)}`,
        );
        return true;
      },
      `应当 bad_params：${JSON.stringify(value)}`,
    );
  }
});

test("#322 judgeDoneAdvisory 没传时：params 与交给 runToolLoop 的 options 里都不出现这个键", async () => {
  // (c) parse 层：键根本不存在（而不是 `judgeDoneAdvisory: undefined`）
  const bare = core.parseRunParams({ task: "t", cwd: "/tmp" });
  assert.equal("judgeDoneAdvisory" in bare, false, "没传就不许替引擎造默认值");

  // 装配层（judge 开着）：reflection 里只有 enabled + onReflection，引擎缺省一个不覆盖
  const captured = {};
  const untouched = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20 },
    makeDepsWithoutStore({ provider: createFakeProvider([]), captured }),
  );
  assert.deepEqual(
    Object.keys(at(captured.options, "config.run.reflection")),
    ["enabled"],
    "未传时下发面一个字节都不许多（与 #207/#234 的「不覆盖引擎默认」同口径）；回调半边在 capabilities.hooks.onReflection",
  );
  assert.equal(typeof at(captured.options, "capabilities.hooks.onReflection"), "function");
  assert.equal(Object.hasOwn(at(captured.options, "config.run.reflection"), "judgeDoneAdvisory"), false);
  // diagnostics 同步不出现（现有断言的逐字不变是这里的真护栏）
  assert.deepEqual(untouched.diagnostics.reflection, {
    // maxRounds 20 未传扩轮参数 ⇒ 引擎缺省派生值 24（ceil((256-20)/10)；钉字面值，不回读本层公式函数）
    enabled: true, requested: {}, maxExtensions: 24,
  });

  // judge 闸门关着时也一样：reflection 整块是 false，不会多出一个没人读的键
  await core.runErixRun(
    { task: "t", cwd: repoRoot },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT), captured }),
  );
  assert.equal(at(captured.options, "config.run.reflection"), false);
});

test("#322 judgeDoneAdvisory 与三个扩轮参数同传时四个键都在（合并而不是互相覆盖）", async () => {
  // (d) judge 开着 + 四个参数同传：下发给引擎的 reflection 里四个键全在，值逐一对得上
  const captured = {};
  const all = await core.runErixRun(
    {
      task: "t", cwd: repoRoot, maxRounds: 20, judgeDoneAdvisory: true,
      maxExtensions: 0, maxRoundsCap: 24, extensionStep: 2,
    },
    makeDepsWithoutStore({ provider: createFakeProvider([]), captured }),
  );
  assert.deepEqual(
    Object.keys(at(captured.options, "config.run.reflection")).sort(),
    ["enabled", "extensionStep", "judgeDoneAdvisory", "maxExtensions", "maxRoundsCap"],
    "少了任何一个键就是互相覆盖了（回调半边单独在 capabilities.hooks.onReflection）",
  );
  assert.equal(typeof at(captured.options, "capabilities.hooks.onReflection"), "function");
  assert.equal(at(captured.options, "config.run.reflection.judgeDoneAdvisory"), true, "开关必须真的传给引擎");
  assert.equal(at(captured.options, "config.run.reflection.maxExtensions"), 0, "maxExtensions: 0 不许被开关顶掉");
  assert.equal(at(captured.options, "config.run.reflection.maxRoundsCap"), 24);
  assert.equal(at(captured.options, "config.run.reflection.extensionStep"), 2);
  assert.deepEqual(all.diagnostics.reflection.judgeDoneAdvisory, { requested: true, enabled: true });
  assert.deepEqual(all.diagnostics.reflection.requested, {
    maxExtensions: 0, maxRoundsCap: 24, extensionStep: 2,
  }, "requested 仍只装扩轮三参数（advisory 走自己的键，不挤同族的账）");

  // 只传开关（不动扩轮三参数）：也不得替引擎填那三个默认值
  await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20, judgeDoneAdvisory: false },
    makeDepsWithoutStore({ provider: createFakeProvider([]), captured }),
  );
  assert.deepEqual(Object.keys(at(captured.options, "config.run.reflection")).sort(), ["enabled", "judgeDoneAdvisory"]);
  assert.equal(at(captured.options, "config.run.reflection.judgeDoneAdvisory"), false, "明说「关」也要原样下发");
});

test("#322 judge 闸门关着时 judgeDoneAdvisory 不塞进 reflection，且 diagnostics / 模型文本都不静默", async () => {
  const captured = {};
  // maxRounds < 16 ⇒ judge 没跑 ⇒ reflection 整块是 false，不能夹带一个永不被读的键
  const gated = await core.runErixRun(
    { task: "t", cwd: repoRoot, judgeDoneAdvisory: true },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT), captured }),
  );
  assert.equal(at(captured.options, "config.run.reflection"), false, "judge 没跑时这个开关没有意义，不得塞进去");
  // 但「传了」这件事必须看得见（与 requested/enabled 同族口径）
  const gatedAdvisory = gated.diagnostics.reflection.judgeDoneAdvisory;
  assert.equal(gatedAdvisory.requested, true, "宿主传了什么要照实记");
  assert.equal(gatedAdvisory.enabled, false, "没生效就写没生效");
  assert.match(gatedAdvisory.reason, /judge 未开启/u, "还要能看出为什么没生效");
  assert.match(core.formatPayloadForModel(gated), /judgeDoneAdvisory 未生效/u);

  // ERIX_NO_REFLECTION=1 同口径（judge 被环境变量关掉）
  const envOff = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20, judgeDoneAdvisory: true },
    makeDepsWithoutStore({
      provider: createFakeProvider(TWO_ROUND_SCRIPT), captured, extra: { env: { ERIX_NO_REFLECTION: "1" } },
    }),
  );
  assert.equal(at(captured.options, "config.run.reflection"), false);
  assert.deepEqual(envOff.diagnostics.reflection.judgeDoneAdvisory.enabled, false);
  assert.match(core.formatPayloadForModel(envOff), /judgeDoneAdvisory 未生效/u);

  // 脏值在 runErixRun 里归一成 bad_params 终局，不花模型钱（与扩轮三参数同形状）
  let providerCalls = 0;
  const dirty = await core.runErixRun(
    { task: "t", cwd: repoRoot, judgeDoneAdvisory: "yes" },
    makeDepsWithoutStore({
      provider: { async chat() { providerCalls += 1; return { content: [], stopReason: "end_turn" }; } },
    }),
  );
  assert.equal(dirty.ok, false);
  assert.equal(dirty.error.code, "bad_params");
  assert.equal(dirty.termination.reason, "failed");
  assert.equal(providerCalls, 0);
});

test("#322 键名与引擎对账：引擎只认 reflection.judgeDoneAdvisory，本层下发的就是这个名字", async () => {
  // 拼错了不会报错，只会静默失效 ⇒ 拿引擎自己的启动期校验当对账口。
  const captured = {};
  await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20, judgeDoneAdvisory: true },
    makeDepsWithoutStore({ provider: createFakeProvider([]), captured }),
  );
  // #498 S6：数据半边住在 `config.run.reflection`（展开后引擎看到的仍是扁平 `reflection`）。
  const sent = at(captured.options, "config.run.reflection");
  assert.equal(sent.judgeDoneAdvisory, true, "本层下发的键名");
  // 把同一份 reflection 里的值换成脏字符串交给**真** runToolLoop：报出来的错名必须就是本层用的那个
  await assert.rejects(
    () => runToolLoop(withSeed({
      provider: createFakeProvider([]),
      initialUserMessage: "t",
      executeTool: async () => "ok",
      maxRounds: 2,
      store: createMemoryTranscriptStore(),
      reflection: { ...sent, judgeDoneAdvisory: "yes" },
    })),
    (error) => error instanceof TypeError
      && error.message === "reflection.judgeDoneAdvisory must be a boolean",
    "引擎侧文案变了就得重新核对 src/loop/orchestrator.js",
  );
  // 而本层真的下发的 boolean 不会被引擎拒（否则钱都花不出去）
  const ok = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 20, judgeDoneAdvisory: true },
    makeDepsWithoutStore({ provider: createFakeProvider(TWO_ROUND_SCRIPT) }),
  );
  assert.equal(ok.ok, true, JSON.stringify(ok.termination));
  assert.equal(ok.diagnostics.reflection.judgeDoneAdvisory.enabled, true);
});

test("#207 R1：非法扩轮参数在 runErixRun 里归一成 bad_params 终局（不抛异常、不跑模型）", async () => {
  let providerCalls = 0;
  const provider = {
    async chat() { providerCalls += 1; return { content: [], stopReason: "end_turn" }; },
  };
  for (const raw of [{ maxExtensions: -1 }, { maxRoundsCap: 0 }, { extensionStep: -3 }]) {
    const payload = await core.runErixRun(
      { task: "t", cwd: repoRoot, ...raw },
      makeDepsWithoutStore({ provider }),
    );
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "bad_params", JSON.stringify(raw));
    assert.equal(payload.error.stage, "assembly");
    assert.equal(payload.termination.reason, "failed");
    assert.equal(payload.artifacts.transcriptPath, null);
    assert.equal(payload.resumable, false);
  }
  assert.equal(providerCalls, 0, "参数不合法就不该花模型钱");
});

test("#207 R1：真引擎实测 maxExtensions=0 真的关掉扩轮，maxExtensions=1 真的扩了轮（离线 fake provider）", async () => {
  // 不传 sessionDir，只看终局：同一个 provider 脚本，唯一变量是 maxExtensions。
  const runWith = async (maxExtensions) => {
    const state = { mainCalls: 0, judgePrompts: [] };
    const provider = {
      protocol: "fake",
      model: "fake-model",
      async chat(request) {
        const prompt = request?.messages?.[0]?.content?.[0]?.text ?? "";
        if (prompt.includes('"done":true|false') || prompt.includes("extend=true")) {
          state.judgePrompts.push(prompt);
          const usedOne = prompt.includes("扩轮次数 1/");
          const decision = !prompt.includes("nearLimit 扩轮评估窗口")
            // 未进扩轮窗口：不回答 extend（引擎 fail-closed 不扩）
            ? { done: false, confidence: 0.4, reason: "还有活", evidence: "e", direction: "on_track" }
            : usedOne
              ? { done: true, confidence: 0.9, reason: "做完了", evidence: "e" }
              : { done: false, confidence: 0.5, reason: "没做完", evidence: "e", direction: "on_track", extend: true, extendReason: "上限不够", plan: "继续" };
          return {
            content: [{ type: "text", text: JSON.stringify(decision) }],
            stopReason: "end_turn",
            usage: { input_tokens: 100, output_tokens: 10 },
          };
        }
        state.mainCalls += 1;
        // 前 15 轮工具有动作，第 16 轮起只出文本（不带完成词，让治理层而非 completion 词表说话）
        return state.mainCalls <= 15
          ? {
            // 命令每轮不同：重复命令会被治理层当成打转（stall），会在扩轮评估之前就收口
            content: [{ type: "tool_use", id: `c${state.mainCalls}`, name: "exec", input: { command: `node -e ${state.mainCalls}` } }],
            stopReason: "tool_use",
            usage: { input_tokens: 50, output_tokens: 5 },
          }
          : {
            content: [{ type: "text", text: "还没收尾，再看一眼日志" }],
            stopReason: "end_turn",
            usage: { input_tokens: 50, output_tokens: 5 },
          };
      },
    };
    const payload = await core.runErixRun(
      { task: "扩轮实测", cwd: repoRoot, maxRounds: 16, maxExtensions, extensionStep: 2, maxRoundsCap: 18 },
      makeDepsWithoutStore({
        provider,
        // 内层工具集要真含 exec（否则 tool_use 会被当未知工具，治理层提前收口，测不到扩轮）
        extra: { createAssembly: () => ({ tools: [{ name: "exec", description: "exec", input_schema: {} }], executeTool: async () => "ok" }) },
      }),
    );
    return { payload, state };
  };

  const blocked = await runWith(0);
  assert.ok(
    blocked.state.judgePrompts.some((prompt) => prompt.includes("扩轮次数 0/0")),
    "maxExtensions=0 必须出现在引擎真的 judge prompt 里（预算行），否则就是没传到",
  );
  assert.equal(blocked.payload.extensionCount, 0, "0 = 一次也不能扩");
  assert.equal(blocked.payload.rounds, 16, "没扩轮就停在原上限");
  assert.equal(blocked.payload.termination.reason, "max_rounds_cap");

  const extended = await runWith(1);
  assert.ok(
    extended.state.judgePrompts.some((prompt) => prompt.includes("扩轮次数 0/1")),
    "maxExtensions=1 同样要出现在真 judge prompt 里",
  );
  assert.ok(
    extended.state.judgePrompts.some((prompt) => prompt.includes("扩轮次数 1/")),
    "扩轮后引擎应当把已用次数记给 judge",
  );
  assert.equal(extended.payload.extensionCount, 1, "扩了一次，extensionCount 从 onReflection 数出来");
  assert.equal(extended.payload.maxExtensions, 1);
  assert.equal(extended.payload.rounds, 17, "16 + extensionStep 2 封顶到 18，judge 在 17 轮判完");
  assert.equal(extended.payload.termination.reason, "judge_done");
  assert.equal(extended.payload.ok, true);
});

test("formatPayloadForModel / toPiUsage：交回模型的文本与 pi 用量形状", () => {
  const payload = core.buildSuccessPayload({
    finalText: "改好了，测试通过",
    rounds: 3,
    truncated: false,
    usage: { input_tokens: 1000, output_tokens: 200, cacheRead: 900 },
    termination: { reason: "end_turn" },
    verification: { status: "skipped", reason: "no_final_guard" },
    compactionStats: [{ compacted: true, foldedRounds: 2, tokensBefore: 100, tokensAfter: 40 }],
  }, {
    timeout: false,
    aborted: false,
    observerErrors: [],
    metadataEvents: [{ detail: "contextWindowTokens/maxOutputTokens unavailable; output limit falls back to 4096" }],
    ledgerErrors: [],
    context: { model: "m", strategy: "fold-llm", cwd: "/w", runId: "r", maxRounds: 8, timeoutMs: 1000, elapsedMs: 5 },
  });

  const text = core.formatPayloadForModel(payload);
  assert.match(text, /^改好了，测试通过/u);
  assert.match(text, /termination=end_turn/u);
  assert.match(text, /usage=↑1000\/↓200 cacheR=900\/cacheW=0/u);
  assert.match(text, /compaction=1\/1/u);
  assert.match(text, /model_metadata_missing=YES/u);
  assert.match(text, /output limit falls back to 4096/u);

  assert.deepEqual(core.toPiUsage({ input_tokens: 4, output_tokens: 2, cacheRead: 1 }), {
    input: 4,
    output: 2,
    cacheRead: 1,
    cacheWrite: 0,
    totalTokens: 7,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  assert.equal(core.toPiUsage(undefined), undefined);
  assert.equal(existsSync(path.join(repoRoot, "examples", "pi-extension", "erix-run-core.js")), true);
});

// ---------------------------------------------------------------------------
// #234 R0（前置补测）：主 agent 变异实测出两处覆盖缺口，这里把安全网织上。
// 两条断言都刻意钉**字面值**而不是回读同一个常量：回读常量的断言在常量被改错时永远绿，
// 等于没测（反向证见 WORK-REPORT-234.md）。
// ---------------------------------------------------------------------------

test("#234 R0（#1219 后口径）：judge 开着但没传 maxExtensions 时生效上限 = 引擎缺省派生值（钉字面值 + 与引擎 prompt 对账）", async () => {
  // issue #1219（第 1 项）：引擎缺省不再是固定 2，也不再夹 3 倍起始预算，而是 **cap 能容纳的
  // 扩轮次数**。这里钉两个**字面派生结果**，宿主层公式（deriveEngineDefaultMaxExtensions）漂了
  // 就得重新核对 src/loop/orchestrator.js 的 reflectionMaxExtensions。
  assert.equal(core.deriveEngineDefaultMaxExtensions({ maxRounds: 20 }), 24, "maxRounds 20 ⇒ step 10、cap 256 ⇒ ceil((256-20)/10) = 24");
  assert.equal(
    core.deriveEngineDefaultMaxExtensions({ maxRounds: 16, extensionStep: 2, maxRoundsCap: 18 }),
    1,
    "cap 真装不下 ⇒ 就是 cap 能容纳的次数：ceil((18-16)/2) = 1",
  );

  // (a) 装配层：闸门开着、三个扩轮参数一个不传 → 生效上限是字面 24（派生），且**不往下发**（不覆盖引擎默认）
  const captured = {};
  const reported = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 20 }, {
    ...makeDepsWithoutStore({ provider: createFakeProvider([]), captured }),
    home: await tempDir("erix-run-r0-home-"),
  });
  assert.equal(at(captured.options, "config.run.reflection.maxExtensions"), undefined, "未传就不得替引擎填默认值");
  assert.equal(
    reported.maxExtensions,
    24,
    "生效上限 = 引擎缺省派生值 24（把宿主层公式改错必须在这里变红）",
  );
  assert.deepEqual(reported.diagnostics.reflection, { enabled: true, requested: {}, maxExtensions: 24 });

  // (b) 引擎侧：与 #207 那条 0/1 vs 1/1 用例同一脚本形状，唯一变量是「不传 maxExtensions」。
  //     本例传 maxRounds:16 / extensionStep:2 / maxRoundsCap:18 ⇒ 引擎派生缺省 =
  //     ceil((18-16)/2) = **1**（cap 只多 2 轮），所以 judge prompt 的预算行必须写 0/1
  //     —— 钉的是**引擎自己的**缺省，与 (a) 合起来才是一致性对账，而不是「本层引用一个自己编的公式」。
  const state = { mainCalls: 0, judgePrompts: [], nearLimitAsks: 0 };
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(request) {
      const prompt = request?.messages?.[0]?.content?.[0]?.text ?? "";
      if (prompt.includes('"done":true|false') || prompt.includes("extend=true")) {
        state.judgePrompts.push(prompt);
        const nearLimit = prompt.includes("nearLimit 扩轮评估窗口");
        if (nearLimit) state.nearLimitAsks += 1;
        // 第一次进扩轮窗口要求扩；之后再问就收（与 #207 那条 0/1 vs 1/1 用例同一脚本形状）
        const decision = !nearLimit
          ? { done: false, confidence: 0.4, reason: "还有活", evidence: "e", direction: "on_track" }
          : state.nearLimitAsks === 1
            ? { done: false, confidence: 0.5, reason: "没做完", evidence: "e", direction: "on_track", extend: true, extendReason: "上限不够", plan: "继续" }
            : { done: true, confidence: 0.9, reason: "做完了", evidence: "e" };
        return {
          content: [{ type: "text", text: JSON.stringify(decision) }],
          stopReason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 10 },
        };
      }
      state.mainCalls += 1;
      return state.mainCalls <= 15
        ? {
          content: [{ type: "tool_use", id: `c${state.mainCalls}`, name: "exec", input: { command: `node -e ${state.mainCalls}` } }],
          stopReason: "tool_use",
          usage: { input_tokens: 50, output_tokens: 5 },
        }
        : {
          content: [{ type: "text", text: "还没收尾，再看一眼日志" }],
          stopReason: "end_turn",
          usage: { input_tokens: 50, output_tokens: 5 },
        };
    },
  };
  const engineSide = await core.runErixRun(
    { task: "扩轮缺省实测", cwd: repoRoot, maxRounds: 16, extensionStep: 2, maxRoundsCap: 18 },
    makeDepsWithoutStore({
      provider,
      // 内层工具集要真含 exec，否则 tool_use 被当未知工具、治理层在扩轮评估之前就收口
      extra: { createAssembly: () => ({ tools: [{ name: "exec", description: "exec", input_schema: {} }], executeTool: async () => "ok" }) },
    }),
  );
  // home 用 /tmp/fake-home（字符串占位，从不落盘）：这两条用例都不碰真实 ~/.erix
  assert.ok(
    state.judgePrompts.some((prompt) => prompt.includes("扩轮次数 0/1")),
    `引擎自己派生的缺省就是 1（maxRounds 16 / step 2 / cap 18 ⇒ ceil((18-16)/2)=1），`
    + `judge prompt 的预算行必须写 0/1；实际：`
    + JSON.stringify(state.judgePrompts.map((p) => (p.match(/扩轮次数 \S+/gu) ?? ["?"])[0])),
  );
  assert.equal(engineSide.maxExtensions, 1, "引擎用派生缺省 1 时返回面也必须报 1");
  assert.equal(engineSide.extensionCount, 1, "第一次进扩轮窗口要求扩 → 真的扩了");
  assert.equal(engineSide.termination.reason, "judge_done");
});

test("#234 R0：reflection.onReflection 里注入抛错不得杀 run（契约：它不在观察者隔离名单里）", async () => {
  // 改动前没有任何测试往这条回调里注入过抛错，那条 try/catch 是纯文档承诺。
  // 引擎侧事实：onReflection 只在真的执行了 extend / extend+redirect 时被调，且**不在**
  // docs/host-consumer-contract.md 的观察者隔离名单里 → 抛出去就是杀 run，本层必须自防。
  const seen = [];
  const escaped = [];
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 20, maxExtensions: 2 }, {
    ...makeDepsWithoutStore({ provider: createFakeProvider([]) }),
    runLoop: async (options) => {
      // 四个探针：正常 / info 的 getter 抛（模板求值在 try 之内）/ 缺参数 / null
      for (const info of [
        { round: 16, extendedTo: 28 },
        { get round() { throw new Error("info.round exploded"); } },
        undefined,
        null,
      ]) {
        try {
          at(options, "capabilities.hooks.onReflection")(info);
        } catch (error) {
          escaped.push(error?.message ?? String(error));
        }
      }
      return {
        finalText: "任务已完成", rounds: 28,
        usage: { input_tokens: 2, output_tokens: 2 }, termination: { reason: "end_turn" },
      };
    },
    onProgress: (line) => seen.push(line),
  });

  assert.deepEqual(escaped, [], "onReflection 必须一句抛错都不漏出去（漏出去就是杀 run）");
  assert.equal(payload.ok, true, "观察者抛错不得改变终局");
  assert.equal(payload.termination.reason, "end_turn");
  assert.equal(payload.extensionCount, 4, "四次调用都算扩轮：计数不能被播报抛错带走");
  const lines = seen.join("\n");
  assert.match(lines, /↻ 扩轮 1\/2：round 16 → 上限 28/u, "进度播报本身也要发出去");
  // 计数在播报**之前**（钉 try 里的次序）：第一行不能是 0/2
  assert.doesNotMatch(lines, /↻ 扩轮 0\/2/u, "计数必须先于播报，否则抛错那次就丢了一轮计数");
  // 抛错那次只丢它自己那一行播报：第 2 次调用把 round getter 抛掉了 → 直接跳到 3/2
  assert.doesNotMatch(lines, /↻ 扩轮 2\/2/u, "抛错那次不该有播报行");
  assert.match(lines, /↻ 扩轮 3\/2/u, "抛错那次仍然计了数（所以第三次报的是 3/2）");
});

// ---------------------------------------------------------------------------
// #313：erix_run 终局面暴露**分层削减**与 notes 计数（additive，判定语义一律不动）。
// 事故现场：一条 run 里 `ttl` 层折叠 69 次、省下 650,581 tok，而终局面只有
// `compaction=0/1` 这一对比数 ⇒ 宿主把它读成「压缩没生效」，整层收益在终局面上看不见。
// 判据 C3：下面全部是**新增**用例，上面既有的 `compaction=1/1`、`model_metadata_missing=YES`
// 等断言一条没改（`compacted` / `foldedRounds` 的含义与取值不变）。

test("#313 C1：foldedRounds=0 但 ttl 层真削减过 ⇒ 结构与文本里都看得到该层的 triggered/tokensSaved", () => {
  const layers = createEmptyCompactionLayers();
  observeCompactionLayer(layers, "ttl", { triggered: 69, tokensBefore: 700_000, tokensAfter: 49_419 });
  const payload = core.buildSuccessPayload({
    finalText: "任务已完成",
    rounds: 30,
    usage: { input_tokens: 9, output_tokens: 9 },
    termination: { reason: "end_turn" },
    compactionStats: [
      { compacted: false, foldedRounds: 0, tokensBefore: 120_000, tokensAfter: 118_000, layers },
      { compacted: false, foldedRounds: 0, tokensBefore: 130_000, tokensAfter: 130_000, layers: createEmptyCompactionLayers() },
    ],
  }, {
    timeout: false,
    aborted: false,
    observerErrors: [],
    metadataEvents: [],
    ledgerErrors: [],
    context: { model: "m", cwd: "/w", runId: "r" },
  });

  // 判定语义不变：既有三个数还是原来那几个（additive 只在它们旁边加 layers）
  const compaction = payload.diagnostics.compaction;
  assert.equal(compaction.events, 2);
  assert.equal(compaction.compactedRounds, 0);
  assert.equal(compaction.foldedRounds, 0);

  // R1：每个层 id 的 triggered/tokensSaved + 评估条目数 + tokensBefore 峰值
  const summary = compaction.layers;
  assert.equal(summary.byLayerId.ttl.triggered, 69);
  assert.equal(summary.byLayerId.ttl.tokensSaved, 650_581);
  assert.equal(summary.roundsObserved, 2);
  assert.equal(summary.tokensBeforePeak, 130_000);
  // 层 id 一律是引擎声明里的真值：既不自创，也不漏层
  assert.deepEqual(Object.keys(summary.byLayerId).sort(), [...COMPACTION_LAYER_IDS].sort());
  for (const role of summary.roles) {
    assert.deepEqual(role.layerIds.filter((id) => COMPACTION_LAYER_IDS.includes(id)), role.layerIds,
      `归组表出现了不在 COMPACTION_LAYER_IDS 里的层名：${role.key}`);
  }
  assert.equal(summary.roles.find((role) => role.key === "ttlResultFold").triggered, 69);
  assert.equal(summary.roles.find((role) => role.key === "ttlResultFold").tokensSaved, 650_581);
  assert.deepEqual(summary.unattributed, []);

  // R2：整轮折叠 / 逐条 TTL 削减 / 输出钳制**分别命名分别渲染**
  const text = core.formatPayloadForModel(payload);
  assert.match(text, /逐条TTL削减（ttl）=69 次\/650581 tok/u);
  assert.match(text, /整轮折叠（slidingWindow\+foldStatistical\+foldLlm）=0 次\/0 tok/u);
  assert.match(text, /输出钳制（enforceSize）=0 次\/0 tok/u);
  assert.match(text, /tokensBefore 峰值 130000/u);
  // 那个比数不许再被当成结论读
  assert.match(text, /compaction=0\/2（=compactedRounds\/events，不等于「压缩没生效」）/u);

  // #313 追加 / #373：终局面自报数据源——汇总读的是 run 返回值那份全量 compactionStats；
  // 而「若改读 state.json」那句现在念**文件里**的窗口账（这个 payload 没带 runState ⇒ 没有窗口账
  // 可引，文案必须这么如实说，不能回退到写死的条数）。
  assert.equal(summary.source, core.COMPACTION_STATS_SOURCE);
  assert.equal(summary.compactionStatsWindow, null);
  assert.equal(summary.truncationNote, core.COMPACTION_STATS_NO_STATE_NOTE);
  assert.doesNotMatch(summary.truncationNote, /\d+ 条/u, "没读到文件时不许出现任何具体条数");
  assert.match(text, /↳ 来源 runResult\.compactionStats（全量）；若改读 state\.json：/u);
});

test("#313 R1：引擎新增的未知层 id 进 unattributed 并单独渲染，不会被归组表吞掉", () => {
  const summary = core.summarizeCompactionLayers([
    { compacted: false, foldedRounds: 0, tokensBefore: 10, tokensAfter: 5, layers: { futureLayer: { triggered: 3, tokensSaved: 42 } } },
  ]);
  assert.deepEqual(summary.unattributed, [{ layerId: "futureLayer", triggered: 3, tokensSaved: 42 }]);
  assert.equal(summary.roles.find((role) => role.key === "ttlResultFold").triggered, 0);
  assert.match(core.formatCompactionLayerSummary(summary), /futureLayer（未归组层 id）=3 次\/42 tok/u);
});

test("#313 R1/R3：拿不到分层与事件流（老条目 / 装配期就失败）时渲染 unknown，不假称 0", () => {
  const payload = core.buildSuccessPayload({
    finalText: "x",
    rounds: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
    termination: { reason: "end_turn" },
    // 0.19 及更早的条目形状：没有 layers 字段
    compactionStats: [{ compacted: true, foldedRounds: 2, tokensBefore: 100, tokensAfter: 40 }],
  }, {
    timeout: false, aborted: false, observerErrors: [], metadataEvents: [], ledgerErrors: [], context: {},
  });

  assert.equal(payload.diagnostics.compaction.layers.roundsObserved, 0);
  assert.equal(payload.diagnostics.notes.observed, false);
  assert.equal(payload.diagnostics.modelMetadataMissingEvents.observed, false);
  const text = core.formatPayloadForModel(payload);
  assert.match(text, /分层削减=unknown（拿到的 compactionStats 条目没有 layers 字段）/u);
  assert.match(text, /notes 写\/读=unknown\/unknown（事件流未建立，没有 tool_use 可数）/u);
  assert.match(text, /model_metadata_missing=no events=unknown/u);
  // 数据源声明与「有没有 layers」无关，unknown 分支也要自报
  assert.match(text, /unknown（拿到的 compactionStats 条目没有 layers 字段）\n  ↳ 来源 runResult\.compactionStats（全量）/u);
});

// ---------------------------------------------------------------------------
// feat-261204-05 ①（erix-agent 0.34 #862）：`result.finalTextShape` 接进终局载荷。
// 判据：**缺席 = 没检测到**（引擎绝不写 `false`）⇒ 我们也不出现这个键，载荷里任何位置都不许
// 出现 `false` 这种替引擎发明的假事实。既有判定语义（ok / termination / verification）一条不动。
// ---------------------------------------------------------------------------

function successProbe(result, extra = {}) {
  return core.buildSuccessPayload(result, {
    timeout: false,
    aborted: false,
    observerErrors: [],
    metadataEvents: [],
    ledgerErrors: [],
    persistenceErrors: [],
    context: { model: "m", cwd: "/w", runId: "r" },
    ...extra,
  });
}

test("feat-261204-05 ①：finalTextShape 命中时原样进载荷顶层并渲染进文本；未命中时键缺席且绝不写 false", () => {
  const hit = successProbe({
    finalText: "<invoke name=\"exec\">…</invoke>",
    rounds: 2,
    usage: { input_tokens: 3, output_tokens: 3 },
    termination: { reason: "end_turn" },
    finalTextShape: { textualizedToolCall: true, marker: "<invoke name=\"exec\">" },
  });
  assert.deepEqual(hit.finalTextShape, { textualizedToolCall: true, marker: "<invoke name=\"exec\">" });
  const hitText = core.formatPayloadForModel(hit);
  assert.match(hitText, /终稿形状=被文本化的工具调用（marker="<invoke name=\\"exec\\">"）/u);
  // 采纳判据一条没动：这条事实只加告警，不把 end_turn 降级。
  assert.equal(hit.ok, true);
  assert.equal(hit.termination.reason, "end_turn");

  // 未命中：键**不出现**（不是 false、不是 null、不是空对象）。
  const miss = successProbe({
    finalText: "任务已完成",
    rounds: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
    termination: { reason: "end_turn" },
  });
  assert.equal("finalTextShape" in miss, false, "没检测到就不出现这个键（缺席就是缺席）");
  assert.doesNotMatch(core.formatPayloadForModel(miss), /终稿形状/u);

  // 形状不对（引擎只会写 true）一律当没命中：不发明 false、也不搬空壳。
  for (const junk of [{ textualizedToolCall: false, marker: "x" }, {}, null, "tool_call", []]) {
    const shaped = successProbe({
      finalText: "x", rounds: 1, usage: { input_tokens: 1, output_tokens: 1 },
      termination: { reason: "end_turn" }, finalTextShape: junk,
    });
    assert.equal("finalTextShape" in shaped, false, `junk=${JSON.stringify(junk)} 不得进载荷`);
  }
  // 载荷里任何位置都不许出现替引擎发明的 `finalTextShape: false`。
  assert.doesNotMatch(JSON.stringify(hit), /"finalTextShape":false/u);
});

// ---------------------------------------------------------------------------
// feat-261204-05 ④（erix-agent 0.35 #930）：`compactionStats[].trigger` 接进诊断面，
// 并修一处空转文案（零压缩时不该说「条目没有 layers 字段」）。
// ---------------------------------------------------------------------------

test("feat-261204-05 ④：compactionStats[].trigger=context_window_exceeded 如实报 N 次，别的取值不计", () => {
  const withTrigger = (trigger) => ({
    compacted: true, foldedRounds: 0, tokensBefore: 200_000, tokensAfter: 120_000,
    layers: createEmptyCompactionLayers(),
    ...(trigger === undefined ? {} : { trigger }),
  });
  const payload = successProbe({
    finalText: "任务已完成",
    rounds: 9,
    usage: { input_tokens: 4, output_tokens: 4 },
    termination: { reason: "end_turn" },
    compactionStats: [
      withTrigger("context_window_exceeded"),
      withTrigger("context_window_exceeded"),
      withTrigger("some_future_trigger"),
      withTrigger(),
    ],
  });

  assert.equal(payload.diagnostics.compaction.contextWindowExceeded, 2,
    "诊断面如实报「本次发生过 N 次上下文超窗自恢复」（未知取值不计）");
  assert.equal(payload.diagnostics.compaction.layers.contextWindowExceeded, 2);
  assert.equal(payload.diagnostics.compaction.layers.entriesObserved, 4);
  assert.equal(payload.diagnostics.compaction.layers.roundsObserved, 4);
  // 文本面两条都要有（模型读的是文本）：计数 + 与「预算到了自己折」的区分。
  const text = core.formatPayloadForModel(payload);
  assert.match(text, /本次发生过 2 次上下文超窗自恢复/u);
  assert.match(text, /上下文超窗自恢复=2 次/u);
  assert.match(text, /compactionStats\[\]\.trigger=context_window_exceeded/u);
  assert.match(text, /不是预算到了自己折/u);
  // 既有条目的三个数语义不变（additive 只在旁边加键）。
  assert.equal(payload.diagnostics.compaction.events, 4);
  assert.equal(payload.diagnostics.compaction.compactedRounds, 4);
});

test("feat-261204-05 ④：零压缩（compactionStats 是空数组）不再打「条目没有 layers 字段」，而如实说没有压缩条目", () => {
  const empty = successProbe({
    finalText: "任务已完成",
    rounds: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
    termination: { reason: "end_turn" },
    compactionStats: [],
  });
  const text = core.formatPayloadForModel(empty);
  assert.doesNotMatch(text, /条目没有 layers 字段/u, "空数组时说「条目没有 layers 字段」是假事实");
  assert.match(text, /本次没有压缩条目：compactionStats 是空数组/u);
  assert.equal(empty.diagnostics.compaction.layers.entriesObserved, 0);
  assert.equal(empty.diagnostics.compaction.layers.roundsObserved, 0);
  assert.equal(empty.diagnostics.compaction.contextWindowExceeded, 0);
  // 数据源声明照旧要自报（换了文案也不能把 #313 那条主张弄丢）。
  assert.match(text, /n\/a（本次没有压缩条目：compactionStats 是空数组，没有任何压缩发生）\n  ↳ 来源 runResult\.compactionStats（全量）/u);
  // 有条目但没 layers 的那条老文案必须原样保留（上面 #313 的既有断言也钉着它）。
  const legacy = core.formatCompactionLayerSummary(core.summarizeCompactionLayers([
    { compacted: true, foldedRounds: 1, tokensBefore: 10, tokensAfter: 5 },
  ]));
  assert.match(legacy, /分层削减=unknown（拿到的 compactionStats 条目没有 layers 字段）/u);
  assert.match(legacy, /来源 runResult\.compactionStats（全量）/u);
  assert.doesNotMatch(legacy, /本次没有压缩条目/u);
});

test("#313 R3：notes 写/读与 model_metadata_missing 事件数从**事件流**取，并进终局面文本", async () => {
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    captured: undefined,
    extra: {
      runLoop: async (options) => {
        for (const event of [
          { type: "model_metadata_missing", detail: "no window metadata" },
          { type: "tool_use", toolUse: { name: "note_take" } },
          { type: "tool_use", toolUse: { name: "note_list" } },
          { type: "tool_use", toolUse: { name: "note_read" } },
          { type: "tool_use", toolUse: { name: "note_forget" } },
          { type: "tool_use", toolUse: { name: "readFile" } },
          { type: "tool_use", toolUse: { name: "note_whatever_new" } },
        ]) await at(options, "capabilities.hooks.onEvent")(event);
        return {
          finalText: "任务已完成", rounds: 3,
          usage: { input_tokens: 7, output_tokens: 3 }, termination: { reason: "end_turn" },
          compactionStats: [],
        };
      },
    },
  }));

  const notes = payload.diagnostics.notes;
  assert.equal(notes.observed, true);
  assert.equal(notes.source, core.NOTE_COUNT_SOURCE);
  assert.equal(notes.writes, 2, "note_take 与 note_forget（留墓碑）都动 store ⇒ 记成写");
  assert.equal(notes.reads, 2, "note_read 与 note_list 只读 ⇒ 记成读");
  assert.equal(notes.unclassified, 1, "认不出的 note_* 只进 byName，不并进写/读两个数");
  assert.deepEqual(notes.byName, {
    note_take: 1, note_list: 1, note_read: 1, note_forget: 1, note_whatever_new: 1,
  });
  assert.deepEqual(payload.diagnostics.modelMetadataMissingEvents, {
    count: 1, observed: true, source: "onEvent:model_metadata_missing",
  });
  const text = core.formatPayloadForModel(payload);
  assert.match(text, /notes 写=2\/读=2（未归类 note_\* 1）/u);
  assert.match(text, /note_take=1/u);
  assert.match(text, /model_metadata_missing=YES events=1/u);
});

// ---------------------------------------------------------------------------
// #314：erix_run 接 finalGuard（默认关、显式开）。全部离线（fake provider +
// 注入的谓词），不打模型；引擎的终局裁决走真 `runToolLoop`（本单**一字没改**引擎）。
// ---------------------------------------------------------------------------

const DRAFT_END_TURN = {
  content: [{ type: "text", text: "任务已完成\n\n## 取证边界\nx\n\n## 基点\ny\n\n## 结论\nz\n\n## 未验证\n无" }],
  stopReason: "end_turn",
  usage: { input_tokens: 3, output_tokens: 2 },
};
const acceptAll = () => ({ action: "accept" });
const reviseAlways = () => ({ action: "revise", message: "缺 ## 基点，请补齐" });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("#314 R1：默认关 ⇒ 透传给引擎的 options 里一个 finalGuard 键都没有，verification 仍是 skipped", async () => {
  const captured = {};
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 4 },
    makeDeps({ provider: createFakeProvider([DRAFT_END_TURN]), captured }),
  );
  // 「默认不透传」必须是**结构上**的不透传，不是「传了个 undefined」。#498 S6 之后两个键的
  // 规位是 `capabilities.hooks.finalGuard` / `config.guard.finalGuardTimeoutMs`。
  assert.ok(captured.options.capabilities.hooks, "#498 S6：hooks 容器必须在场（否则下面这种「不透传」断言会被 `?? {}` 恒真掉）");
  assert.equal(Object.hasOwn(captured.options.capabilities.hooks, "finalGuard"), false, JSON.stringify(Object.keys(captured.options.capabilities.hooks)));
  assert.equal(Object.hasOwn(captured.options.config, "guard"), false, "默认关时连 guard 组都不该出现（超时也不下发）");
  assert.equal(payload.termination.reason, "end_turn");
  assert.equal(payload.verification.status, "skipped", JSON.stringify(payload.verification));
  assert.equal(payload.verification.reason, "no_final_guard");
  // 引擎的 guardMetrics 也在 verification 上（本层不重抄它，宿主面另记自己的墙钟成本）
  assert.deepEqual(payload.verification.metrics, {
    verified: 0, skipped: 0, revised: 0, unverified: 0, guard_error: 0,
  });
  // 观测面：没开启也要有一行如实的话（而不是缺字段），且终局面文本不假称已通过
  assert.equal(payload.diagnostics.finalGuard.enabled, false);
  assert.equal(payload.diagnostics.finalGuard.calls, 0);
  const text = core.formatPayloadForModel(payload);
  assert.match(text, /finalGuard=disabled/u);
  assert.doesNotMatch(text, /finalGuard calls=/u);
  assert.doesNotMatch(at(captured.options, "config.input.system"), /## 基点/u, "默认关时提示词一个字节都不许多");
});

test("#314 R1：显式开启 ⇒ 透传回调 + 显式的小 finalGuardTimeoutMs，引擎侧真的落到 verified", async () => {
  const captured = {};
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 4, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([DRAFT_END_TURN]),
      captured,
      extra: { finalGuardInspect: acceptAll },
    }),
  );
  assert.equal(typeof at(captured.options, "capabilities.hooks.finalGuard"), "function");
  assert.equal(at(captured.options, "config.guard.finalGuardTimeoutMs"), FINAL_GUARD_TIMEOUT_MS);
  assert.ok(FINAL_GUARD_TIMEOUT_MS < 30_000, "别靠引擎默认的 30s（坑 ①）");
  assert.equal(payload.verification.status, "verified", JSON.stringify(payload.verification));
  assert.equal(payload.diagnostics.finalGuard.enabled, true);
  assert.equal(payload.diagnostics.finalGuard.calls, 1);
  assert.equal(payload.diagnostics.finalGuard.reviseRounds, 0);
  // 开启时提示词才写四段槽位（段名与 guard 的 `FINAL_DRAFT_SECTIONS` 同源，一处改两处生效）
  for (const section of FINAL_DRAFT_SECTIONS) {
    assert.ok(at(captured.options, "config.input.system").includes(section), `提示词缺槽位 ${section}`);
  }
});

test("#314 R1：finalGuardTimeoutMs 可显式覆盖（调用方想更紧就自己给）", async () => {
  const captured = {};
  await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 3, finalGuard: true, finalGuardTimeoutMs: 1_234 },
    makeDeps({
      provider: createFakeProvider([DRAFT_END_TURN]),
      captured,
      extra: { finalGuardInspect: acceptAll },
    }),
  );
  assert.equal(at(captured.options, "config.guard.finalGuardTimeoutMs"), 1_234);
});

test("#314 坑①：guard 的等待晚于 run 截止线，宿主硬 abort 必须留余量（否则钱花了拿不到 verified）", async () => {
  // run 截止线 1s，谓词要跑 1.2s：引擎在轮边界**之后**才叫 guard，stop 判定 → guard 之间
  // 没有 deadline 检查，所以这 1.2s 全落在「宿主说了算」的窗口里。本层那根 setTimeout 若
  // 仍卡在 params.timeoutMs=1000，就会在谓词跑完前 abort ⇒ payload 是 aborted、verification
  // 拿不到 verified（钱花了）。开启时把硬 abort 往后挪 FINAL_GUARD_WORST_CASE_MS 才不会红。
  const slowInspect = async () => {
    await sleep(1_200);
    return acceptAll();
  };
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 3, timeoutMs: 1_000, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([DRAFT_END_TURN]),
      extra: { finalGuardInspect: slowInspect },
    }),
  );
  assert.equal(payload.timeout, false, `宿主自己把核验掐死了：${JSON.stringify(payload.termination)}`);
  assert.equal(payload.aborted, false, JSON.stringify(payload.termination));
  assert.ok(payload.verification, `verification 整块都没了（被硬 abort 抢掉）：${JSON.stringify(payload.termination)}`);
  assert.equal(payload.verification.status, "verified", JSON.stringify(payload.verification));
});

test("#314 C3：重试用尽 ⇒ 终局 unverified（不是 verified），成本与 revise 轮数都进 diagnostics", async () => {
  const captured = {};
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...DRAFT_END_TURN, times: 6 }]),
      captured,
      extra: { finalGuardInspect: reviseAlways },
    }),
  );
  assert.equal(payload.termination.reason, "final_guard_unverified", JSON.stringify(payload.termination));
  assert.equal(payload.verification.status, "unverified");
  assert.equal(payload.verification.reason, "max_retries");
  // 引擎 finalGuardMaxRetries 默认 2 ⇒ guard 被叫 1 + 2 = 3 次，一次也没 accept
  assert.equal(payload.diagnostics.finalGuard.calls, 3);
  assert.equal(payload.diagnostics.finalGuard.reviseRounds, 3);
  assert.equal(payload.diagnostics.finalGuard.accepted, 0);
  assert.equal(payload.diagnostics.finalGuard.reviseRounds <= 1 + ENGINE_FINAL_GUARD_MAX_RETRIES, true);
  assert.equal(payload.diagnostics.finalGuard.worstCaseExtraMs, 3 * FINAL_GUARD_TIMEOUT_MS);
  const text = core.formatPayloadForModel(payload);
  assert.match(text, /finalGuard calls=3/u);
  assert.match(text, /revise=3\/2/u);
  assert.match(text, /verification=unverified\/max_retries/u);
});

test("#314 R1：finalGuard 只认真布尔；没开启时传超时是 bad_params（不静默吞掉用户意图）", () => {
  for (const value of ["true", 1, "yes", {}]) {
    assert.throws(
      () => core.parseRunParams({ task: "t", cwd: "/tmp", finalGuard: value }),
      (error) => error.code === "bad_params",
      `finalGuard=${JSON.stringify(value)} 该报错`,
    );
  }
  assert.deepEqual(core.parseRunParams({ task: "t", cwd: "/tmp", finalGuard: false }), {
    task: "t", cwd: "/tmp", maxRounds: core.DEFAULT_MAX_ROUNDS, timeoutMs: core.DEFAULT_TIMEOUT_MS,
    recall: true, // 0.35.0：回忆开关默认开（与 finalGuard 的「默认关 ⇒ 不写键」相反）
  }, "finalGuard:false 必须与「没传」逐字同形（默认路径零变化）");
  assert.equal(core.parseRunParams({ task: "t", cwd: "/tmp", finalGuard: true }).finalGuard, true);
  assert.throws(
    () => core.parseRunParams({ task: "t", cwd: "/tmp", finalGuardTimeoutMs: 5_000 }),
    (error) => error.code === "bad_params" && /只在 finalGuard: true 时有意义/u.test(error.message),
  );
});

// ---------------------------------------------------------------------------
// #391 R5：erix_run 的参数面拿到**命名**交付物判据（`requireDeliverable`），复用
// `bin/final-guard.js` 的 `createDeliverableChecks()`。不开放宿主自定义 `check` 函数入口
// （跨扩展边界传函数不安全）。全部离线：真 runToolLoop + fake provider + 注入的谓词。
// ---------------------------------------------------------------------------

test("#391 R5：requireDeliverable 只认真布尔、必须与 finalGuard 同用、默认关时 params 里没有这个键", () => {
  for (const value of ["true", 1, "yes", {}]) {
    assert.throws(
      () => core.parseRunParams({ task: "t", cwd: "/tmp", finalGuard: true, requireDeliverable: value }),
      (error) => error.code === "bad_params" && /requireDeliverable 只能是 true \| false/u.test(error.message),
      `requireDeliverable=${JSON.stringify(value)} 该报错`,
    );
  }
  // 与 CLI 逐字同口径（#391 R2）：没有 guard 就没有闸门 ⇒ 单独开是显式失败，不是静默空转。
  assert.throws(
    () => core.parseRunParams({ task: "t", cwd: "/tmp", requireDeliverable: true }),
    (error) => error.code === "bad_params" && /只在 finalGuard: true 时有意义/u.test(error.message),
  );
  // 默认路径零变化：false / 没传都与既有形状逐字同形。
  const bare = {
    task: "t", cwd: "/tmp", maxRounds: core.DEFAULT_MAX_ROUNDS, timeoutMs: core.DEFAULT_TIMEOUT_MS,
    recall: true, // 0.35.0：回忆开关默认开且总写进 params
  };
  assert.deepEqual(core.parseRunParams({ task: "t", cwd: "/tmp", requireDeliverable: false }), bare);
  assert.deepEqual(core.parseRunParams({ task: "t", cwd: "/tmp" }), bare);
  assert.equal(
    core.parseRunParams({ task: "t", cwd: "/tmp", finalGuard: true, requireDeliverable: true }).requireDeliverable,
    true,
  );
});

test("#391 R5：开了 requireDeliverable ⇒ options 里是 bin/final-guard.js 那条命名判据，默认关时连键都没有", async () => {
  const captured = {};
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 4 },
    makeDeps({ provider: createFakeProvider([DRAFT_END_TURN]), captured }),
  );
  assert.ok(captured.options.capabilities?.checks === undefined || typeof captured.options.capabilities.checks === "object", "#498 S6：checks 容器若是别的东西必须报错，不许静默当作「没透传」");
  assert.equal(Object.hasOwn(captured.options.capabilities.checks ?? {}, "deliverables"), false, "默认关时不许往 options 里塞 deliverables 键（#498 S6 的规位是 capabilities.checks.deliverables）");
  assert.equal(payload.diagnostics.finalGuard.enabled, false);

  const withDeliverable = {};
  const onPayload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 4, finalGuard: true, requireDeliverable: true },
    makeDeps({
      provider: createFakeProvider([DRAFT_END_TURN]),
      captured: withDeliverable,
      extra: { finalGuardInspect: acceptAll },
    }),
  );
  const booleanCriteria = at(withDeliverable.options, "capabilities.checks.deliverables");
  assert.ok(Array.isArray(booleanCriteria), "开了开关却没把判据交给引擎（就是静默空转）");
  assert.deepEqual(booleanCriteria.map((entry) => entry.name), ["files_written_exist"]);
  assert.equal(typeof booleanCriteria[0].check, "function");
  // 判据口径必须与 CLI 那一份同源（同一个工厂函数，不是手抄第二份）
  const { createDeliverableChecks } = await import("../../bin/final-guard.js");
  assert.equal(booleanCriteria[0].name, createDeliverableChecks()[0].name);
  // 成本口径：1 条判据与 guard 共享同一 finalGuardTimeoutMs ⇒ 每次 attempt 的上限翻倍
  assert.equal(onPayload.diagnostics.finalGuard.deliverableCriteria, 1);
  assert.equal(
    onPayload.diagnostics.finalGuard.worstCaseExtraMs,
    3 * 2 * FINAL_GUARD_TIMEOUT_MS,
    "判据跑在 guard 之前、共用同一预算 ⇒ 最坏开销必须重算成 3 × (1 + 判据条数) × 上限",
  );
  assert.match(core.formatPayloadForModel(onPayload), /交付物判据 1 条/u);
});

test("#391 R5：判据不成立 + guard accept ⇒ unverified:deliverables_failed（闸门真的在跑）", async () => {
  const missing = path.join(repoRoot, "definitely-not-written-by-this-run.txt");
  const writeThenLie = {
    content: [{ type: "tool_use", id: "w1", name: "writeFile", input: { path: missing, content: "42" } }],
    stopReason: "tool_use",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const payload = await core.runErixRun(
    { task: "写一个不存在的文件", cwd: repoRoot, maxRounds: 4, finalGuard: true, requireDeliverable: true },
    makeDeps({
      provider: createFakeProvider([writeThenLie, DRAFT_END_TURN]),
      extra: {
        finalGuardInspect: acceptAll,
        // 内层工具面：声明了写路径但**不真写**（判据的判据是磁盘事实，不是模型的嘴）
        createAssembly: () => ({ tools: [], executeTool: async () => "ok" }),
      },
    }),
  );
  assert.equal(payload.verification.status, "unverified", JSON.stringify(payload.verification));
  assert.equal(payload.verification.reason, "deliverables_failed");
  assert.equal(payload.verification.metrics.deliverables_checked, 1);
  assert.equal(payload.verification.metrics.deliverables_failed, 1);
});

test("#391 R5：库面缺 bin/final-guard.js ⇒ lib_missing 终局（不静默降级成「没有判据」）", async () => {
  const lib = fakeLib();
  delete lib.binFinalGuard;
  // runErixRun 把装配期错误也转成载荷（`ok:false` + `error.code`），所以这里断言载荷而不是抛错。
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 3, finalGuard: true, requireDeliverable: true },
    makeDeps({ provider: createFakeProvider([]), lib }),
  );
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "lib_missing");
  assert.match(payload.error.message, /createDeliverableChecks/u);
  assert.equal(payload.verification, undefined, "装配期就失败了，不该出现任何 verification 结论");
});

// ---------------------------------------------------------------------------
// #391 R1：`deliverablePaths` = **命名**交付物判据（「这次任务必须交付这些文件」）。
// 与上面的布尔开关是两种语义（布尔那条在模型什么都不声明时空集合恒真 ⇒ 一次工具都没调也 verified）。
// 判据本体复用 `bin/final-guard.js` 的 `createNamedDeliverableChecks()`，本层不手抄第二份口径。
// ---------------------------------------------------------------------------

test("#391 R1：deliverablePaths 逐项校验（非数组 / 空数组 / 空串 / 超限 / 重复 / 缺 finalGuard / 合计超限）", () => {
  const base = { task: "t", cwd: "/tmp", finalGuard: true };
  const code = (fn) => {
    try {
      fn();
      return "no-throw";
    } catch (error) {
      return error.code;
    }
  };
  // 非数组
  for (const value of ["report.md", { 0: "report.md" }, 42, true]) {
    assert.equal(code(() => core.parseRunParams({ ...base, deliverablePaths: value })), "bad_params",
      `deliverablePaths=${JSON.stringify(value)} 该报 bad_params`);
  }
  // 空数组：空集合的判据集合恒真 = #391 要杀的真空通过形状，不能当「没声明」吞掉
  assert.equal(code(() => core.parseRunParams({ ...base, deliverablePaths: [] })), "bad_params");
  assert.throws(
    () => core.parseRunParams({ ...base, deliverablePaths: [] }),
    /至少一条/u,
  );
  // 空串 / 非字符串成员
  for (const value of [[""], ["  "], ["ok.md", 42], ["ok.md", null]]) {
    assert.equal(code(() => core.parseRunParams({ ...base, deliverablePaths: value })), "bad_params",
      `deliverablePaths=${JSON.stringify(value)} 该报 bad_params`);
  }
  // 条数上限（引擎 DELIVERABLES_LIMIT）
  const tooMany = Array.from({ length: core.DELIVERABLE_PATHS_LIMIT + 1 }, (_, index) => `f${index}.md`);
  assert.equal(code(() => core.parseRunParams({ ...base, deliverablePaths: tooMany })), "bad_params");
  assert.throws(() => core.parseRunParams({ ...base, deliverablePaths: tooMany }), /DELIVERABLES_LIMIT/u);
  // 重复路径：判据名 = 路径，引擎要求同一 run 内唯一 ⇒ 宿主侧就挡
  assert.equal(code(() => core.parseRunParams({ ...base, deliverablePaths: ["a.md", "a.md"] })), "bad_params");
  // 必须与 finalGuard 同用（与 requireDeliverable 同一条闸门口径）
  assert.equal(code(() => core.parseRunParams({ task: "t", cwd: "/tmp", deliverablePaths: ["a.md"] })), "bad_params");
  assert.throws(
    () => core.parseRunParams({ task: "t", cwd: "/tmp", deliverablePaths: ["a.md"] }),
    /只在 finalGuard: true 时有意义/u,
  );
  // 合计上限：布尔那条也占一个槽位
  const full = Array.from({ length: core.DELIVERABLE_PATHS_LIMIT }, (_, index) => `f${index}.md`);
  assert.equal(
    code(() => core.parseRunParams({ ...base, requireDeliverable: true, deliverablePaths: full })),
    "bad_params",
  );
  // 正面：合法清单原样进 params（路径一个字都不改，含空格与绝对路径）
  const ok = core.parseRunParams({
    ...base,
    deliverablePaths: ["report.md", "/abs/already/absolute.md", "with space.md"],
  });
  assert.deepEqual(ok.deliverablePaths, ["report.md", "/abs/already/absolute.md", "with space.md"]);
  // 默认路径零变化：没传就没有这个键（不是空数组）
  assert.equal("deliverablePaths" in core.parseRunParams({ task: "t", cwd: "/tmp" }), false);
});

test("#391 R1：DELIVERABLE_PATHS_LIMIT 与引擎 DELIVERABLES_LIMIT 同值（宿主侧前置挡不许自己发明一个数）", async () => {
  const { DELIVERABLES_LIMIT } = await import("../../src/loop/deliverables.js");
  assert.equal(core.DELIVERABLE_PATHS_LIMIT, DELIVERABLES_LIMIT);
});

test("#391 R1：命名判据交给引擎时 name = 声明路径、check 按 facts.cwd 解析（引擎不 join）", async () => {
  const captured = {};
  await core.runErixRun(
    {
      task: "交付 report.md",
      cwd: repoRoot,
      maxRounds: 4,
      finalGuard: true,
      deliverablePaths: ["report.md", path.join(repoRoot, "absolute.md")],
    },
    makeDeps({
      provider: createFakeProvider([DRAFT_END_TURN]),
      captured,
      extra: { finalGuardInspect: acceptAll },
    }),
  );
  const criteria = at(captured.options, "capabilities.checks.deliverables");
  assert.deepEqual(criteria.map((entry) => entry.name), ["report.md", path.join(repoRoot, "absolute.md")]);
  assert.ok(criteria.every((entry) => typeof entry.check === "function"));
  // 相对路径按**判据收到的 cwd** 解析，不是进程 cwd：cwd 指到另一个临时目录时就该看那个目录。
  const dir = await tempDir("erix-run-named-");
  const probe = criteria[0].check({ cwd: dir });
  assert.equal(probe.ok, false, "cwd 里没有 report.md，判据必须 ok:false");
  assert.ok(probe.detail.includes(path.join(dir, "report.md")), probe.detail);
  writeFileSync(path.join(dir, "report.md"), "42");
  assert.equal(criteria[0].check({ cwd: dir }), true);
  // 没有 cwd ⇒ 相对路径 fail-closed（#391 的原始症状：宿主没接线就不许判通过）
  const noCwd = criteria[0].check({});
  assert.equal(noCwd.ok, false);
  assert.match(noCwd.detail, /没把 cwd 交给 runToolLoop/u);
  // 绝对路径不需要 cwd（给不给 cwd 都按那条绝对路径判）
  for (const facts of [{ cwd: dir }, {}]) {
    const absoluteProbe = criteria[1].check(facts);
    assert.equal(absoluteProbe.ok, false);
    assert.match(absoluteProbe.detail, /不在盘上/u);
  }
  // 两个都声明 ⇒ 两条判据都在（布尔那条排在前），条数计入成本口径
  const both = {};
  const payload = await core.runErixRun(
    {
      task: "两样都要核",
      cwd: repoRoot,
      maxRounds: 4,
      finalGuard: true,
      requireDeliverable: true,
      deliverablePaths: ["report.md"],
    },
    makeDeps({
      provider: createFakeProvider([DRAFT_END_TURN]),
      captured: both,
      extra: { finalGuardInspect: acceptAll },
    }),
  );
  assert.deepEqual(at(both.options, "capabilities.checks.deliverables").map((entry) => entry.name), ["files_written_exist", "report.md"]);
  assert.equal(payload.diagnostics.finalGuard.deliverableCriteria, 2);
  assert.equal(payload.diagnostics.finalGuard.worstCaseExtraMs, 3 * 3 * FINAL_GUARD_TIMEOUT_MS);
});

test("#391 R1：模型一次工具都没调 + 命名交付物不在盘上 ⇒ unverified:deliverables_failed（布尔那条会放它过去）", async () => {
  const missing = path.join(repoRoot, "must-deliver-but-absent.md");
  assert.equal(existsSync(missing), false, "这条用例要求该文件一开始就不在盘上");
  // ① 布尔那条（#391 的真空通过）：模型什么都没声明 ⇒ 空集合恒真 ⇒ 判据放行
  const booleanOnly = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 4, finalGuard: true, requireDeliverable: true },
    makeDeps({ provider: createFakeProvider([DRAFT_END_TURN]), extra: { finalGuardInspect: acceptAll } }),
  );
  assert.equal(booleanOnly.verification.status, "verified",
    "布尔判据在「什么都没声明」时恒真——这正是 #391 报的真空通过，本条把它当**现状事实**钉住");
  // ② 命名那条：同一次 run 的同一个终稿，只是多了一条宿主清单 ⇒ 判不过
  const named = await core.runErixRun(
    {
      task: "改一行",
      cwd: repoRoot,
      maxRounds: 4,
      finalGuard: true,
      deliverablePaths: [path.basename(missing)],
    },
    makeDeps({ provider: createFakeProvider([DRAFT_END_TURN]), extra: { finalGuardInspect: acceptAll } }),
  );
  assert.equal(named.verification.status, "unverified", JSON.stringify(named.verification));
  assert.equal(named.verification.reason, "deliverables_failed");
  assert.equal(named.verification.metrics.deliverables_checked, 1);
  assert.equal(named.verification.metrics.deliverables_failed, 1);
  assert.equal(named.termination.reason, "end_turn", "判据只拦盖章，不改终止原因");
});

test("#391 R1：命名交付物真在盘上 ⇒ verified（判据不是恒假）", async () => {
  const dir = await tempDir("erix-run-named-ok-");
  writeFileSync(path.join(dir, "report.md"), "# done\n");
  const payload = await core.runErixRun(
    {
      task: "交付 report.md",
      cwd: dir,
      maxRounds: 4,
      finalGuard: true,
      deliverablePaths: ["report.md"],
    },
    makeDeps({ provider: createFakeProvider([DRAFT_END_TURN]), extra: { finalGuardInspect: acceptAll } }),
  );
  assert.equal(payload.verification.status, "verified", JSON.stringify(payload.verification));
  assert.equal(payload.verification.metrics.deliverables_checked, 1);
  assert.equal(payload.verification.metrics.deliverables_failed, 0);
});

test("#391 R1：库面缺 createNamedDeliverableChecks ⇒ lib_missing（不静默降级成「没有判据」）", async () => {
  const lib = fakeLib({ binFinalGuard: { createDeliverableChecks } });
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 3, finalGuard: true, deliverablePaths: ["a.md"] },
    makeDeps({ provider: createFakeProvider([]), lib }),
  );
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "lib_missing");
  assert.match(payload.error.message, /createNamedDeliverableChecks/u);
});

test("#661：引擎抛 summarizer_failed 时 harness 的终局不是静默成功（ok:false + 错误码 + 空终稿）", async () => {
  // issue #661 判据 9：摘要器失败现在是终局错误，这条测的是**宿主通道**——
  // `runErixRun` 接到引擎抛出的 `summarizer_failed` 之后，交付给 pi 的载荷必须仍是
  // `ok:false` + `termination.reason="failed"` + `error.code`，绝不能因为「run 跑完了」而变成成功形状。
  // 真跑 `runToolLoop`（不 stub 引擎），只注入假 provider / 假 slot / 内存 store。
  //
  // 折叠怎么被触发（夹具的关键，改之前先读）：`keepRounds` 缺省 6 ⇒ 历史不到 7 轮时 fold-llm 一轮都
  // 折不动，预算兜底（零 LLM 的 `sliding-window`）会先把它折掉，摘要器一次都不会被调。所以这里
  // 让**前 6 轮都很小、第 7 轮才很大**（#873 保留下限 5：旧“第 4 轮大”在第 5 轮就顶超预算、
  // fold-llm 真的折 2 轮 ⇒ 摘要器被调 ⇒ 失败。
  const SUMMARY_SYSTEM = "你是对话历史压缩器";
  let turns = 0;
  const summaryRequests = [];
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(request) {
      // system 在 provider 请求里是 `{content, cacheBoundary}`（本层传了 `config.input.system`），
      // 也可能是裸字符串（没传时）——两种都认。
      const system = typeof request?.system === "string"
        ? request.system
        : String(request?.system?.content ?? "");
      if (system.includes(SUMMARY_SYSTEM)) {
        summaryRequests.push(request);
        throw new Error("summarizer exploded (erix_run 661)");
      }
      if (turns < 8) {
        turns += 1;
        return {
          content: [{ type: "tool_use", id: `tu_${turns}`, name: "work", input: { path: `a${turns}.js` } }],
          stopReason: "tool_use",
          usage: { input_tokens: 100, output_tokens: 20 },
        };
      }
      return {
        content: [{ type: "text", text: "这条终稿不该被当成结果" }],
        stopReason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 20 },
      };
    },
  };
  provider.chatStream = provider.chat;

  const payload = await core.runErixRun(
    { task: "触发折叠", cwd: repoRoot, strategy: "fold-llm", maxRounds: 14 },
    {
      env: {},
      home: "/tmp/fake-home",
      now: () => 1_700_000_000_000,
      loadLib: async () => fakeLib(),
      // 预算 = 3000 - 200 - max(2000, 300) = 800 token。
      loadSlot: async () => fakeSlot({ contextWindowTokens: 3_000, maxOutputTokens: 200 }),
      createProvider: () => provider,
      createAssembly: () => ({
        tools: [],
        // 前 6 轮小、第 7 轮起才大（见上面夹具说明）。
        executeTool: async ({ id }) => {
          const round = Number(String(id).split("_")[1]);
          return `tool output ${id} ${"z".repeat(round >= 7 ? 5_000 : 200)}`;
        },
      }),
      createStore: () => createMemoryTranscriptStore(),
      runLoop: (options) => runToolLoop(options),
    },
  );

  assert.ok(summaryRequests.length > 0, "前提：这条 run 真的走到了摘要器（否则测的是别的东西）");
  assert.equal(payload.ok, false, "摘要器失败绝不能被报成成功");
  assert.equal(payload.termination.reason, "failed");
  assert.equal(payload.termination.errorCode, "summarizer_failed");
  assert.equal(payload.error?.code, "summarizer_failed");
  assert.match(String(payload.error?.message), /摘要失败|summarizer_failed/u);
  assert.equal(payload.finalText, "", "失败的 run 不许交出「看起来像答案」的终稿");
  // 反向锁：这条 run 的载荷里不许出现任何降级替代物的痕迹。
  assert.doesNotMatch(JSON.stringify(payload), /已降级为统计摘要/u);
});

// ---------------------------------------------------------------------------
// #797：guard 的证据面 = 存活窗口 ∪ 账本（宿主级 H1–H5）
//
// 缺陷：宿主递给谓词的 `payload.messages` 就是被上下文压缩改写的那一份 ⇒ 「取证在折叠前、
// 终稿在折叠后」的长 run 判 revise 到重试用尽（`unverified / max_retries`）。本段格子全部
// **真 `runToolLoop` + 假 provider + 预置 store**（全离线，不打模型）：账本里预置一条折叠行
// （`foldedRoundRange`）与一条取证行（其 `tool_result` 逐字含终稿声明的字面值），而存活消息里
// 没有那个值。
// ---------------------------------------------------------------------------

const H797_SHA = "cafe123";
const H797_RUN_ID = "erix-run-797-fixture";
const H797_FOLD_TO = 60;

/** 四段齐全、基点声明 `H797_SHA` 的终稿（那个值只存在于预置账本，不在存活消息里）。 */
const H797_DRAFT = {
  content: [{
    type: "text",
    text: "任务已完成\n\n## 取证边界\n只跑了取基点的命令\n\n## 基点\n"
      + `- ${H797_SHA}\n\n## 结论\n一切就绪\n\n## 未验证\n无`,
  }],
  stopReason: "end_turn",
  usage: { input_tokens: 3, output_tokens: 2 },
};

/**
 * 预置账本：一条折叠行（最后一次压缩折到第 `H797_FOLD_TO` 轮）+ 一条取证行
 * （round < 折叠上界，`tool_result` 逐字含 `H797_SHA`）。dedupKey 显式给，避开本次 run 自己的行键。
 */
/**
 * issue #1263（store v2 **P1(b)**）：把一本**预置好的**账本延迟到「引擎第一次写入之后」才放出来。
 *
 * 为什么需要：#1263 之后，不续跑的新起在开跑前会探这本账本（`load` / `loadEvents` /
 * `listRecoveryRows` 任一有行即非空 ⇒ 当场拒，`run_id_not_fresh`，`src/loop/run-start-guard.js`）。
 * 而 #797 这一组要的现场是「**这一轮 run 自己的**早期轮次产了证据、随后被折叠掉、终稿在折叠之后」：
 * 预置行既必须在终稿守卫读账本时真在场（出处要记 `ledger`），又不能在场到让引擎以为这是上一代留下的
 * 账本。于是这里给一个**普通对象门面**（不是 Proxy —— 用例会把 `load` / `loadRawRows` 换成桩或删掉来测
 * 「读口缺席」那几格，Proxy 的 `get` 会把那些覆盖吃掉）：开跑探针读到空账本（合法新起、**不**注入
 * `resume`），引擎第一次 `appendRound` 时把 fixture 的原始行**逐行重放**进自己的账本（带原 `dedupKey`
 * / `kind` / `folded` ⇒ `load` 与 `loadRawRows` 两侧的投影都由 store 自己算，不在测试里手工拼）。
 *
 * 早先在 `makeDeps` 的 `runLoop` 里自动补 `resume:true` 能让这几格过，但那是把预置行经**续跑**拉回
 * 存活消息 ⇒ 守卫把出处记成 `messages`，正是这组用例要否掉的那条降级。
 *
 * @param {any} fixture 已经预置好的 store（`deferred:false` 时调用方直接拿它）
 * @param {string} key 这些行所在的 runId
 * @returns {Record<string, any>} 门面 store
 */
function deferredLedgerStore(fixture, key) {
  const inner = createMemoryTranscriptStore();
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    for (const row of await fixture.loadRawRows(key)) {
      await inner.appendRound(key, row);
    }
  };
  /** @type {Record<string, any>} */
  const facade = {};
  for (const name of Object.keys(inner)) {
    const value = /** @type {any} */ (inner)[name];
    facade[name] = typeof value === "function" ? value.bind(inner) : value;
  }
  facade.appendRound = async (/** @type {string} */ runId, /** @type {any} */ record) => {
    await release();
    return inner.appendRound(runId, record);
  };
  return facade;
}

async function seed797Store({ fold = true, withEvidence = true, deferred = true } = {}) {
  // issue #1263：`deferred`（默认开）= 预置行延迟到引擎第一次写入之后才可见，见 `deferredLedgerStore`。
  const fixture = createMemoryTranscriptStore();
  if (withEvidence) {
    await fixture.appendRound(H797_RUN_ID, {
      round: 23,
      dedupKey: "fixture:797:evidence",
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "fx1", name: "exec", input: { command: "git rev-parse --short HEAD" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "fx1", content: `HEAD detached at ${H797_SHA}\n` }] },
      ],
    });
  }
  if (fold) {
    await fixture.appendRound(H797_RUN_ID, {
      round: H797_FOLD_TO,
      dedupKey: "fixture:797:fold",
      folded: true,
      foldedRoundRange: { from: 1, to: H797_FOLD_TO },
      messages: [],
    });
  }
  return deferred ? deferredLedgerStore(fixture, H797_RUN_ID) : fixture;
}

test("#797 H1（判据 ① 主格）取证在折叠前、终稿在折叠后 ⇒ 接上账本即 accept，终局 verified", async () => {
  const store = await seed797Store();
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([H797_DRAFT]),
      extra: { createStore: () => store, runId: H797_RUN_ID },
    }),
  );
  // 存活窗口里确实没有那个值 —— 没有这一条，这一格测的就不是证据面。
  const liveToolResults = JSON.stringify(payload.diagnostics.compaction ?? {});
  assert.doesNotMatch(liveToolResults, new RegExp(H797_SHA, "u"));

  assert.equal(payload.termination.reason, "end_turn", JSON.stringify(payload.termination));
  assert.notEqual(payload.termination.reason, "final_guard_unverified");
  assert.equal(payload.verification.status, "verified", JSON.stringify(payload.verification));
  assert.equal(payload.diagnostics.finalGuard.reviseRounds, 0);
  const evidence = payload.diagnostics.finalGuard.evidence;
  const entry = evidence?.bases?.find((item) => item.literal === H797_SHA);
  assert.ok(entry, `证据清单必须点名该值：${JSON.stringify(evidence)}`);
  assert.equal(entry.source, "ledger", "这个值只存在于账本 ⇒ 出处必须记 ledger 而不是 messages");
  assert.equal(entry.round, 23);
  assert.equal(evidence.foldCeiling, H797_FOLD_TO);
  assert.ok(evidence.foldRows >= 1);
  assert.equal(evidence.ledgerComplete, true);
  assert.equal(evidence.ledgerSource, "loadRawRows", "优先用 #714 的原始行读口");
});

test("#797 H2（反向证第二半）同一棵树只把账本回落关掉 ⇒ 必须重新红（证明咬的是证据面）", async () => {
  const store = await seed797Store();
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...H797_DRAFT, times: 6 }]),
      extra: { createStore: () => store, runId: H797_RUN_ID, finalGuardLedger: false },
    }),
  );
  assert.equal(payload.termination.reason, "final_guard_unverified", JSON.stringify(payload.termination));
  assert.equal(payload.verification.status, "unverified", JSON.stringify(payload.verification));
  assert.equal(payload.verification.reason, "max_retries");
  assert.equal(Object.hasOwn(payload.verification, "engineReason"), false,
    "没观察到压缩以外的证据面时不许改口，也不许多出 engineReason");
  assert.equal(payload.diagnostics.finalGuard.reviseRounds, 3);
  assert.deepEqual(payload.diagnostics.finalGuard.untraceableBases, [H797_SHA]);
  // 关掉账本 ⇒ 没有证据面这一格（不是「有账本但 0 命中」）
  assert.equal(payload.diagnostics.finalGuard.evidence, undefined);
  assert.match(core.formatPayloadForModel(payload), /verification=unverified\/max_retries/u);
});

test("#797 H3（判据 ②）账本有折叠行但没有任何 tool_result 含该值 ⇒ 显式 not_in_ledger，不静默 revise 到用尽", async () => {
  const store = await seed797Store({ withEvidence: false });
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...H797_DRAFT, times: 6 }]),
      extra: { createStore: () => store, runId: H797_RUN_ID },
    }),
  );
  assert.equal(payload.verification.status, "unverified", JSON.stringify(payload.verification));
  assert.equal(payload.verification.reason, "not_in_ledger", "全账本 0 命中就报事实，不许含糊成 max_retries");
  assert.notEqual(payload.verification.reason, "max_retries");
  assert.equal(payload.verification.engineReason, "max_retries", "引擎原值留着可审计");
  assert.equal(payload.verification.guardVerdict?.action, "revise", "guardVerdict / metrics 不许被动过");
  assert.equal(payload.termination.reason, "final_guard_unverified");
  assert.deepEqual(payload.diagnostics.finalGuard.notInLedgerBases, [H797_SHA]);
  assert.equal(payload.diagnostics.finalGuard.ledgerComplete, true);
  assert.equal(payload.diagnostics.finalGuard.compactionObserved, true);
  const text = core.formatPayloadForModel(payload);
  assert.match(text, /verification=unverified\/not_in_ledger/u);
});

test("#797 H4（非压缩回归锚）账本有行但没折叠行 ⇒ 逐字回到今天（reason 仍是 max_retries，无 engineReason）", async () => {
  const store = await seed797Store({ fold: false, withEvidence: false });
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...H797_DRAFT, times: 6 }]),
      extra: { createStore: () => store, runId: H797_RUN_ID },
    }),
  );
  assert.equal(payload.verification.status, "unverified");
  assert.equal(payload.verification.reason, "max_retries", JSON.stringify(payload.verification));
  assert.equal(Object.hasOwn(payload.verification, "engineReason"), false);
  assert.equal(payload.diagnostics.finalGuard.compactionObserved, false);
  assert.equal(payload.diagnostics.finalGuard.evidence.foldCeiling, null);
  assert.deepEqual(payload.diagnostics.finalGuard.notInLedgerBases, [H797_SHA]);
  assert.match(core.formatPayloadForModel(payload), /verification=unverified\/max_retries/u);
});

test("#797 H5（没有账本 / 读失败）行为逐字回到今天，且 diagnostics 如实留痕、不假称已核验", async () => {
  // ① 探针缺席 ⇒ 回落 `store.load`（工单 §3.1：`loadRawRows` 没有就退回 `load`）。
  //    ⚠ 为什么不是「两个读口都没有」：引擎自己把 `store.load` 列为**必需方法**
  //    （`required persistence store is missing methods: store.load`）⇒ 那种 store 根本进不到 run。
  //    「两个都没有」这一格在下面 ③ 直接探读口（宿主侧 `readLedgerEvidence`），不假称端到端跑过。
  const noRawProbe = await seed797Store();
  delete noRawProbe.loadRawRows;
  const fellBack = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([H797_DRAFT]),
      extra: { createStore: () => noRawProbe, runId: H797_RUN_ID },
    }),
  );
  assert.equal(fellBack.verification.status, "verified", JSON.stringify(fellBack.verification));
  assert.equal(fellBack.diagnostics.finalGuard.evidence.ledgerSource, "load",
    "没探针就退回 load（折叠后的行），这条回落链必须在 diagnostics 里看得见");
  assert.equal(fellBack.diagnostics.finalGuard.ledgerComplete, true);

  // ② 探针在但读失败（抛错）⇒ 行为逐字回到今天的 `max_retries`，但**留痕说清是哪一种**。
  const throwing = await seed797Store();
  throwing.loadRawRows = async () => { throw new Error("ledger read exploded (fixture)"); };
  const readFailed = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...H797_DRAFT, times: 6 }]),
      extra: { createStore: () => throwing, runId: H797_RUN_ID },
    }),
  );
  assert.equal(readFailed.verification.reason, "max_retries", JSON.stringify(readFailed.verification));
  assert.equal(readFailed.verification.status, "unverified", "读失败绝不许当成已核验");
  assert.equal(Object.hasOwn(readFailed.verification, "engineReason"), false);
  assert.equal(readFailed.termination.reason, "final_guard_unverified");
  assert.equal(readFailed.diagnostics.finalGuard.ledgerComplete, false);
  assert.match(String(readFailed.diagnostics.finalGuard.ledgerSource), /loadRawRows:error/u);
  assert.match(String(readFailed.diagnostics.finalGuard.ledgerReadError), /ledger read exploded/u);
  assert.deepEqual(readFailed.diagnostics.finalGuard.notInLedgerBases, [], "账本不完整 ⇒ 不许下 0 命中的结论");
  assert.match(core.formatPayloadForModel(readFailed), /账本不完整/u);
  assert.match(core.formatPayloadForModel(readFailed), /verification=unverified\/max_retries/u);

  // ③ 两个读口都没有 / store 缺位 ⇒ 读口自己的形状（这一格到不了 run：引擎要求 store.load）。
  const noProbe = await core.readLedgerEvidence({ store: { appendRound: async () => {} }, runId: H797_RUN_ID });
  assert.equal(noProbe.ledgerSource ?? noProbe.source, "no_probe");
  assert.equal(noProbe.ledgerComplete, false);
  assert.equal(noProbe.rows.length, 0);
  const noStore = await core.readLedgerEvidence({ runId: H797_RUN_ID });
  assert.equal(noStore.source, "no_store");
  assert.equal(noStore.ledgerComplete, false);
  // 注入读口返 `undefined` ⇒ 同一个「不完整 ⇒ 不下结论」纪律（宿主把读口换掉了也要守同一条）。
  const injectedNothing = await core.readLedgerEvidence({ runId: H797_RUN_ID, deps: { finalGuardLedger: () => undefined } });
  assert.equal(injectedNothing.source, "injected");
  assert.equal(injectedNothing.ledgerComplete, false);
  // 注入读口返**行数组** ⇒ 走同一个 `buildLedgerEvidence` 折形（不另开一份口径）。
  const injectedRows = await core.readLedgerEvidence({
    runId: H797_RUN_ID,
    deps: { finalGuardLedger: () => [{ round: 1, messages: [{ role: "user", content: [{ type: "tool_result", content: "x" }] }] }] },
  });
  assert.equal(injectedRows.rows.length, 1);
  assert.equal(injectedRows.ledgerComplete, true);
});

test("#797 H6：默认关（没开 finalGuard）⇒ 一条账本读口也不建，options 面与提示词零变化", async () => {
  const store = await seed797Store();
  const captured = {};
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 4 },
    makeDeps({
      provider: createFakeProvider([H797_DRAFT]),
      captured,
      extra: { createStore: () => store, runId: H797_RUN_ID },
    }),
  );
  assert.equal(Object.hasOwn(captured.options.capabilities.hooks, "finalGuard"), false);
  assert.equal(payload.verification.status, "skipped");
  assert.equal(payload.diagnostics.finalGuard.enabled, false);
  assert.equal(payload.diagnostics.finalGuard.evidence, undefined,
    "默认关 ⇒ 不许建账本回落管道，也不许多出 evidence 键");
  assert.match(core.formatPayloadForModel(payload), /finalGuard=disabled/u);
});

test("#797 H7（R2 F1）注入的「成形证据」自称完整 ⇒ 也不许据此说 not_in_ledger，终局仍是 max_retries", async () => {
  // 同一棵 H1 的 fixture（折叠前取证行 + 折叠行都在），只把读口换成「返一份自称完整的成形证据」：
  // 修前这条会被调用方的元数据饶过去（原样返回 ⇒ 自报 ledgerComplete:true + foldCeiling:62 ⇒
  // `not_in_ledger` 落在一个其实 0 行的账本上）。修后必须重建 ⇒ 完整性只从 rows 推。
  const store = await seed797Store();
  const payload = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...H797_DRAFT, times: 6 }]),
      extra: {
        createStore: () => store,
        runId: H797_RUN_ID,
        finalGuardLedger: () => ({
          rows: [], foldRows: 1, foldCeiling: 62, truncated: true, readFailed: false,
          ledgerComplete: true, source: "injected",
        }),
      },
    }),
  );
  assert.equal(payload.verification.status, "unverified", JSON.stringify(payload.verification));
  assert.equal(payload.verification.reason, "max_retries",
    `自称完整的空账本不许把 reason 改成 not_in_ledger：${JSON.stringify(payload.verification)}`);
  assert.equal(Object.hasOwn(payload.verification, "engineReason"), false,
    "四条判据有一条不成立就不许出现 engineReason 这个键");
  assert.equal(payload.termination.reason, "final_guard_unverified");
  assert.equal(payload.diagnostics.finalGuard.ledgerComplete, false, "完整性只从 rows 推，不读注入值");
  assert.deepEqual(payload.diagnostics.finalGuard.notInLedgerBases, [], "不完整 ⇒ 一条 0 命中也不下");
  assert.equal(payload.diagnostics.finalGuard.ledgerSource, "injected", "读口来源要如实留痕");
  assert.match(core.formatPayloadForModel(payload), /verification=unverified\/max_retries/u);
  assert.match(core.formatPayloadForModel(payload), /账本不完整/u);
});

// ---------------------------------------------------------------------------
// feat-261204-05 ②③（引擎 0.34 issue #881）：`deliverable_blind` 事件与 `result.unpersisted`
// 这两份终局事实必须落进 `diagnostics`，且成功 / 抛错两条终局形状不分叉。
// 全部离线：注入的 runLoop 直接发事件、直接给账单，不打模型。
// ---------------------------------------------------------------------------

test("feat-261204-05 ②：deliverable_blind 事件记账进 diagnostics.deliverableBlind，并进同步文本面", async () => {
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async (options) => {
        at(options, "capabilities.hooks.onEvent")({
          type: "deliverable_blind", execWriteCount: 3, execWriteUnresolvedCount: 1,
        });
        return {
          finalText: "任务已完成",
          rounds: 2,
          usage: { input_tokens: 4, output_tokens: 2 },
          termination: { reason: "end_turn" },
          compactionStats: [],
        };
      },
    },
  }));

  assert.deepEqual(payload.diagnostics.deliverableBlind, {
    count: 1,
    observed: true,
    source: "onEvent:deliverable_blind",
    execWriteCount: 3,
    execWriteUnresolvedCount: 1,
  }, "事件里的两个 exec 写计数要原样落账（含义：判据这次判不了）");
  const text = core.formatPayloadForModel(payload);
  assert.match(text, / deliverableBlind=1/u, `[diagnostics] 行要点名，实测：${text}`);
  assert.match(text, /execWriteCount=3\/execWriteUnresolvedCount=1/u, "↳ 那一句要把两个数带出来");
  assert.match(text, /交付物判据这次判不了/u);

  // 这次没判盲：计数 0、observed 仍说真话，文本面不许出现 `deliverableBlind=0` 这种假格子。
  const quiet = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async () => ({
        finalText: "任务已完成",
        rounds: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
        termination: { reason: "end_turn" },
        compactionStats: [],
      }),
    },
  }));
  assert.deepEqual(quiet.diagnostics.deliverableBlind, {
    count: 0, observed: true, source: "onEvent:deliverable_blind",
    execWriteCount: null, execWriteUnresolvedCount: null,
  });
  assert.doesNotMatch(core.formatPayloadForModel(quiet), /deliverableBlind/u, "没发生过就不贴噪音");

  // 抛错路径同形：两条终局形状的键集必须一致，blind 也不能只在成功路径记账。
  const failed = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async (options) => {
        at(options, "capabilities.hooks.onEvent")({ type: "deliverable_blind" });
        throw new Error("feat-261204-05 boom");
      },
    },
  }));
  assert.equal(failed.ok, false);
  assert.deepEqual(Object.keys(failed.diagnostics).sort(), Object.keys(payload.diagnostics).sort(),
    "抛错路径的 diagnostics 键集必须与成功路径一致（两条终局形状不许分叉）");
  assert.equal(failed.diagnostics.deliverableBlind.count, 1, "抛错路径也要收 blind 事件");
  assert.deepEqual(failed.diagnostics.deliverableBlind.execWriteCount, null,
    "载荷没带那个数 ⇒ null，绝不写成 0（0 会被读成「数过了，一次也没写过」）");
  assert.deepEqual(core.deliverableBlindFactsOf({ type: "deliverable_blind" }),
    { execWriteCount: null, execWriteUnresolvedCount: null, detail: "" });
});

test("feat-261204-05 ③（第二次修正）：result.unpersisted 与本层 persistenceErrors 合成一份（引擎账单原样一条不丢、不同 message 各自保留、本层 judgeLog 不丢）", async () => {
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async (options) => {
        // 回调只给人看一行提示，**不产生账单**（引擎已先入账）⇒ 这里叫一下只会验证它不记账。
        at(options, "capabilities.hooks.onPersistenceError")(new Error("append threw"));
        return {
          finalText: "任务已完成",
          rounds: 1,
          usage: { input_tokens: 1, output_tokens: 1 },
          termination: { reason: "end_turn" },
          compactionStats: [],
          unpersisted: [
            { kind: "transcript", port: "store", operation: "append", repeat: 2, error: { message: "disk full" } },
            // **同一三元组、不同 message**（引擎按 9 段 identity 分成两条）⇒ 必须各自保留，
            // 不许被本层的 kind/port/operation 三元组压成一条（那会吞掉这条 message）。
            { kind: "transcript", port: "store", operation: "append", error: { message: "disk full again" } },
            { kind: "judgeLog", port: "file", operation: "write", repeat: 1, error: { message: "judge.log EIO" } },
          ],
        };
      },
    },
  }));

  const bill = payload.diagnostics.persistenceErrors;
  assert.equal(bill.count, 3, "只有引擎那 3 条（不同 message 不互压）；回调记的那条不在账里（引擎已先入账）");
  assert.deepEqual(bill.samples[0], {
    channel: "unpersisted",
    message: "disk full",
    kind: "transcript",
    port: "store",
    operation: "append",
    repeat: 2,
  }, "以引擎账单为准、排在最前；repeat 原样带过（**不累加**，累加是引擎的事）");
  assert.deepEqual(bill.samples[1], {
    channel: "unpersisted",
    message: "disk full again",
    kind: "transcript",
    port: "store",
    operation: "append",
    repeat: 1,
  }, "同 kind/port/operation 但不同 message ⇒ **自己一条**：message 不许被首条覆盖，repeat 也不许加到上一条上");
  assert.equal(bill.samples[2].channel, "unpersisted");
  assert.equal(bill.samples[2].message, "judge.log EIO");
  assert.equal(bill.samples[2].operation, "write");
  assert.equal(bill.samples[2].repeat, 1);
  assert.deepEqual(bill.samples.map((sample) => sample.channel), ["unpersisted", "unpersisted", "unpersisted"],
    "回调不产生独立账单：channel 列表里**不许**出现 onPersistenceError");
  assert.equal(bill.samples.some((sample) => sample.message === "append threw"), false,
    "回调那条原文不许以第二份账的面目出现");
  assert.match(core.formatPayloadForModel(payload), /persistenceErrors=3/u, "文本面的计数要跟着合成后的这一份");

  // 单元面：两份账单的合并口径 + 引擎账单缺席时的形状。
  assert.deepEqual(
    core.normalizeUnpersistedBill([
      { kind: "transcript", port: "store", operation: "append", repeat: 2, error: { message: "disk full" } },
      { kind: "transcript", port: "store", operation: "append", repeat: 5, error: { message: "disk full again" } },
    ]).map((item) => [item.message, item.repeat]),
    [["disk full", 2], ["disk full again", 5]],
    "逐条透传：同三元组不同 message 仍是两条，repeat 原样（2 / 5）而不是被并成一条 7",
  );
  assert.deepEqual(
    core.mergePersistenceBills({
      own: [
        { channel: "judgeLog", message: "judge.log down" },
        { channel: "onPersistenceError", message: "store threw" },
      ],
      unpersisted: [{ kind: "transcript", port: "store", operation: "append", repeat: 4, error: { message: "engine says so" } }],
    }).map((item) => item.channel),
    ["unpersisted", "judgeLog"],
    "引擎账单在前，本层只补 judgeLog；即便有人手工塞一条回调记录也不变成第二份账",
  );
  assert.deepEqual(core.normalizeUnpersistedBill([]), [], "没账单就是空数组");
  // feat-261204-05 ③（第三次修正）：引擎账本上限（100 条）之后，新失败不进账本、只在
  // `toUnpersisted()` 末尾留一条 `{kind:"ledger_overflow", dropped}`。`dropped` 是「还丢了多少条」的
  // 唯一数字 ⇒ 必须原值透传（丢了它，「账本不完整」就静默了）；非 overflow 条目不许凭空多出这个键。
  const overflow = core.normalizeUnpersistedBill([
    { kind: "ledger_overflow", port: "diagnostics", dropped: 7, fatal: false },
  ]);
  assert.equal(overflow[0].dropped, 7, "ledger_overflow 的 dropped 原值透传");
  assert.equal(overflow[0].kind, "ledger_overflow");
  const plainBill = core.normalizeUnpersistedBill([
    { kind: "transcript", port: "store", operation: "append", repeat: 2 },
  ]);
  assert.equal(Object.hasOwn(plainBill[0], "dropped"), false, "非 overflow 条目不许有 dropped 键");
  const errored = core.buildErrorPayload(new Error("boom-261204"), {
    timeout: false,
    aborted: false,
    observerErrors: [],
    metadataEvents: [],
    ledgerErrors: [],
    persistenceErrors: [{ channel: "judgeLog", message: "judge.log down" }],
    context: {},
  });
  assert.deepEqual(errored.diagnostics.persistenceErrors.samples.map((sample) => sample.channel), ["judgeLog"],
    "异常上没挂账单 ⇒ 没有引擎那份，但本层记录照旧在场");
  assert.equal(errored.diagnostics.deliverableBlind.count, 0);
});

test("feat-261204-05 ③修正（阻塞 1）：回调不产生独立账单（引擎账 + 回调同一条失败 ⇒ 只有引擎那一条）", async () => {
  // 引擎的 `reportPersistenceError`（`src/loop/orchestrator.js:1326-1337`）**先**无条件
  // `errorLedger.record(...)` **再** `await onPersistenceError(error)` ⇒ 回调拿到的那条失败引擎
  // **已经记进自己的账**了。所以本层**不再记**（而不是记了再想办法匹配掉）：合成后只剩引擎那一条，
  // `channel` 里根本不出现 `onPersistenceError`。
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async (options) => {
        at(options, "capabilities.hooks.onPersistenceError")(new Error("store append EIO"));
        return {
          finalText: "任务已完成",
          rounds: 1,
          usage: { input_tokens: 1, output_tokens: 1 },
          termination: { reason: "end_turn" },
          compactionStats: [],
          unpersisted: [
            { kind: "transcript", port: "store", operation: "append", repeat: 2, error: { message: "store append EIO" } },
          ],
        };
      },
    },
  }));

  const bill = payload.diagnostics.persistenceErrors;
  assert.deepEqual(bill.count, 1, "引擎记一条、回调不记 ⇒ 合成后就是一条");
  assert.deepEqual(bill.samples, [
    { channel: "unpersisted", message: "store append EIO", kind: "transcript", port: "store", operation: "append", repeat: 2 },
  ], "留下的就是引擎那份（kind/port/operation/repeat 一条不少）：回调那条从源头上不存在");
  assert.equal(bill.samples.some((sample) => sample.channel === "onPersistenceError"), false,
    "channel 里不许出现 onPersistenceError（回调不记账）");
  assert.match(core.formatPayloadForModel(payload), /persistenceErrors=1/u, "文本面也不许报成 2");

  // 单元面：`judgeLog` **总是追加**（本层独有通道，引擎那份账单里没有这个通道），而回调那种记录
  // 即有人手工塞进来也不当第二份账。
  assert.deepEqual(
    core.mergePersistenceBills({
      own: [
        { channel: "onPersistenceError", message: "store append EIO" },
        { channel: "judgeLog", message: "store append EIO" },
      ],
      unpersisted: [{ kind: "transcript", port: "store", operation: "append", repeat: 2, error: { message: "store append EIO" } }],
    }).map((item) => item.channel),
    ["unpersisted", "judgeLog"],
    "同 message：回调记录不成为第二份账、judgeLog 照旧追加",
  );
});

// 阻塞 1 的两条失败路径：上一版拿 message 做对齐键去重，这两条都挡不住（都计成两次）。
// 现在本层根本不记 ⇒ 这两格是**回归钉**：无论两边 message 同不同形，账上只有引擎那一条。
test("feat-261204-05 ③修正（阻塞 1 长消息路径）：引擎侧被 capErrorMessage 截断的 message 与回调原文仍是同一条", async () => {
  // 引擎 `capErrorMessage`（`src/loop/error-ledger.js:8,24-28`）把超过 500 字符的消息截断
  // 并加 `… [truncated N chars]` 后缀，而回调拿到的是**原文** ⇒ 两边 message 不等。
  const raw = "E".repeat(600);
  const capped = capErrorMessage(raw);
  assert.ok(capped.length < raw.length && capped.endsWith("… [truncated 100 chars]"),
    "夹具本身要真的被截断（否则这格是空跑）");

  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async (options) => {
        at(options, "capabilities.hooks.onPersistenceError")(new Error(raw));
        return {
          finalText: "任务已完成",
          rounds: 1,
          usage: { input_tokens: 1, output_tokens: 1 },
          termination: { reason: "end_turn" },
          compactionStats: [],
          unpersisted: [
            { kind: "transcript", port: "store", operation: "append", repeat: 1, error: { message: capped } },
          ],
        };
      },
    },
  }));

  const bill = payload.diagnostics.persistenceErrors;
  assert.equal(bill.count, 1, "长消息两边 message 不等也只得算一条");
  assert.deepEqual(bill.samples.map((sample) => sample.channel), ["unpersisted"],
    "没多出 onPersistenceError 那条原文账");
  assert.match(core.formatPayloadForModel(payload), /persistenceErrors=1/u);

  // 单元面直接钉住上一版的漏网之处：原文与截断串不相等，所以匹配式会放行第二条。
  assert.deepEqual(
    core.mergePersistenceBills({
      own: [{ channel: "onPersistenceError", message: raw }],
      unpersisted: [{ kind: "transcript", port: "store", operation: "append", repeat: 1, error: { message: capped } }],
    }).map((item) => item.channel),
    ["unpersisted"],
    "只认引擎账 ⇒ 不等形的原文也变不出第二条",
  );
});

test("feat-261204-05 ③修正（阻塞 1 空消息路径）：message 是空串时仍然只算一条", async () => {
  // 上一版的 `engineMessages` 集合把空串过滤掉了（`.filter((m) => m !== "")`），于是本层那条空消息
  // 永远进不了匹配 ⇒ 照样追加 ⇒ 同一条失败计两次。
  const payload = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async (options) => {
        at(options, "capabilities.hooks.onPersistenceError")(new Error(""));
        return {
          finalText: "任务已完成",
          rounds: 1,
          usage: { input_tokens: 1, output_tokens: 1 },
          termination: { reason: "end_turn" },
          compactionStats: [],
          unpersisted: [
            { kind: "state", port: "file", operation: "write", repeat: 1, error: { message: "" } },
          ],
        };
      },
    },
  }));

  const bill = payload.diagnostics.persistenceErrors;
  assert.equal(bill.count, 1, "空 message 也只算引擎那一条");
  assert.deepEqual(bill.samples.map((sample) => [sample.channel, sample.message]), [["unpersisted", ""]],
    "引擎那条空消息原样在场（不吞信息），且没第二条空消息账");
  assert.match(core.formatPayloadForModel(payload), /persistenceErrors=1/u);

  assert.deepEqual(
    core.mergePersistenceBills({
      own: [{ channel: "onPersistenceError", message: "" }, { channel: "judgeLog", message: "" }],
      unpersisted: [{ kind: "state", port: "file", operation: "write", repeat: 1, error: { message: "" } }],
    }).map((item) => item.channel),
    ["unpersisted", "judgeLog"],
    "空串同理：只补 judgeLog，不补回调记录",
  );
});

test("feat-261204-05 ③修正（抛错路径）：挂在异常上的 unpersisted 也要进 diagnostics.persistenceErrors", async () => {
  // 引擎抛错时把账单挂在**异常**上（`src/loop/orchestrator.js` 的 `failure.unpersisted`），而
  // `buildErrorPayload` 就是把那个异常当 source 递进 `buildDiagnostics` ⇒ 抛错路径同样读得到。
  // （上面那格用裸 `Error` 只能证「异常上没账单时不发明」，证不了「挂了就读得到」。）
  const failed = await core.runErixRun({ task: "t", cwd: repoRoot, maxRounds: 4 }, makeDeps({
    provider: createFakeProvider([]),
    extra: {
      runLoop: async (options) => {
        at(options, "capabilities.hooks.onPersistenceError")(new Error("sink write EIO"));
        const failure = new Error("feat-261204-05 throw-with-bill");
        failure.unpersisted = [
          { kind: "transcript", port: "store", operation: "append", repeat: 2, error: { message: "sink write EIO" } },
          { kind: "transcript", port: "store", operation: "append", repeat: 1, error: { message: "state write EIO" } },
        ];
        throw failure;
      },
    },
  }));

  assert.equal(failed.ok, false);
  const bill = failed.diagnostics.persistenceErrors;
  assert.deepEqual(bill.count, 2, "异常上的两条都要进来（回调那条不记账 ⇒ 就是引擎这两条）");
  assert.deepEqual(bill.samples.map((sample) => [sample.channel, sample.message, sample.repeat]),
    [["unpersisted", "sink write EIO", 2], ["unpersisted", "state write EIO", 1]],
    "抛错路径同样是「引擎原样 + 只补引擎没有的」");
  assert.equal(failed.error.message, "feat-261204-05 throw-with-bill", "读账单不改异常本身的账");
  assert.match(core.formatPayloadForModel(failed), /persistenceErrors=2/u, "抛错面的文本计数跟着走");
});

// ---------------------------------------------------------------------------
// fix-261204-04 #797 H7b：被撤回的那一轮与 guard 的证据面（**钉修后行为**）
//
// 现验（修前实测，commit 50c6b64a）确实**漏**：`readLedgerEvidence` 走 `store.loadRawRows`
// 原始行、而 `projectCancelledRows` 在包外不可达 ⇒ 被撤回那行的 `tool_result` 正文逐字进了
// 文本池、`ledgerComplete` 仍为 `true`、也没任何一处记下「观察到撤回标记」。
// 修法（保守，不重写投影语义）：读口只**统计**标记条数与被点名且真在这批行里的行数，作为
// additive 键 `cancelled:{markers,targets}` 递出去；`buildLedgerEvidence` 把「markers>0」并进
// 同一个 `ledgerComplete` 表达式（不新开第二个 completeness 概念）⇒
//   ① 证据面仍交出 3 行（**不滤行**），但 `cancelled` 记下 `{markers:1, targets:1}` 且
//      `ledgerComplete === false`；
//   ② 全账本 0 命中（且观察到压缩）⇒ 不许再下 `not_in_ledger`，逐字回到 `max_retries`；
//   ③ accept 侧不在本单（完整性不是 accept 的闸门）：基点只在被撤回那一行时仍算
//      `verified`，但终局面如实报 `ledgerComplete:false` + `cancelled` 与尾巴文案；
//   ④ 走真 `cancelUserTurn` 的预写 user 轮（`text` 块）正文不进文本池（文本池只摄
//      `tool_result`），但同样被记为观察到撤回标记 ⇒ 证据不完整。
// 已知局限：回落探针 `load` 里标记行已被投影吃掉 ⇒ 那一格 `markers` 观察到 0。
//
// 造法照上面的 #797 段：真 `runToolLoop` + 假 provider + 预置 store。账本里放一条
// 被 `kind:"cancel"` 标记行（形状逐字照 `cancelUserTurn` 的落盘形状）`targetKey` 点名的
// 取证行，其 `tool_result` 正文里放着基点会去匹配的字面值。
// ---------------------------------------------------------------------------

const H797C_WITHDRAWN_SHA = "deadcafe41";
const H797C_ABSENT_SHA = "b0b0feed9";

/** 与 `H797_DRAFT` 同形状，只是基点字面值由调用方给。 */
function draft797c(base) {
  return {
    content: [{
      type: "text",
      text: "任务已完成\n\n## 取证边界\n只跑了取基点的命令\n\n## 基点\n"
        + `- ${base}\n\n## 结论\n一切就绪\n\n## 未验证\n无`,
    }],
    stopReason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 2 },
  };
}

/**
 * 主 fixture（真实形状）：`appendUserTurn` 写一条宿主预写 user 轮（`text` 块），`cancelUserTurn`
 * 撤回它——标记行与目标行的落盘形状逐字照真实 helper（本层不手工摆）。再补一条折叠行让
 * 「观察到压缩」成立。真实 helper **只接受**「无 `kind`、恰好 1 条、`role:"user"`、`content` 全是
 * `text` 块」的预写行（`src/store/cancel-user-turn.js:26-35`），造不出指向 `tool_result` 行的形状。
 */
async function seed797CancelStore({ deferred = true } = {}) {
  // issue #1263：`deferred`（默认开）见 `deferredLedgerStore`；`{ deferred: false }` 给「直接取证那一读」用。
  const fixture = createMemoryTranscriptStore();
  await appendUserTurn(fixture, { key: H797_RUN_ID, messageId: "m1", text: `基点是 ${H797C_WITHDRAWN_SHA}` });
  await cancelUserTurn(fixture, { key: H797_RUN_ID, messageId: "m1" });
  await fixture.appendRound(H797_RUN_ID, {
    round: H797_FOLD_TO,
    dedupKey: "fixture:797c:fold",
    folded: true,
    foldedRoundRange: { from: 1, to: H797_FOLD_TO },
    messages: [],
  });
  return deferred ? deferredLedgerStore(fixture, H797_RUN_ID) : fixture;
}

/**
 * 前瞻格（手工形状）：真实 `cancelUserTurn` 只接受宿主预写的 user `text` 轮，造不出「标记行指向
 * 一条含 `assistant`/`tool_use`/`tool_result` 的取证行」这个形状 ⇒ 只能手工 `appendRound` 摆。
 * **引擎将来若允许撤回任意行，这条路径才有对象；现在真实 helper 造不出这个形状。** 保留它是为了
 * 钉「不滤行 ⇒ 被撤回那行的 `tool_result` 正文仍逐字留在文本池，只是不再算『完整』」这条口径。
 */
async function seed797CancelStoreManual({ deferred = true } = {}) {
  // issue #1263：`deferred`（默认开）见 `deferredLedgerStore`；`{ deferred: false }` 给「直接取证那一读」用。
  const fixture = createMemoryTranscriptStore();
  const targetKey = "fixture:797c:input:m1";
  await fixture.appendRound(H797_RUN_ID, {
    round: 23,
    dedupKey: targetKey,
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "fx1c", name: "exec", input: { command: "git rev-parse --short HEAD" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "fx1c", content: `HEAD detached at ${H797C_WITHDRAWN_SHA}\n` }] },
    ],
  });
  await fixture.appendRound(H797_RUN_ID, {
    round: 23,
    messages: [],
    kind: CANCEL_ROW_KIND,
    dedupKey: `${targetKey}:cancel:m1`,
    targetKey,
  });
  await fixture.appendRound(H797_RUN_ID, {
    round: H797_FOLD_TO,
    dedupKey: "fixture:797c:fold",
    folded: true,
    foldedRoundRange: { from: 1, to: H797_FOLD_TO },
    messages: [],
  });
  return deferred ? deferredLedgerStore(fixture, H797_RUN_ID) : fixture;
}

test("#797 H7b：观察到撤回标记 ⇒ 证据不完整 ⇒ 不许下 not_in_ledger（不滤行）", async () => {
  // ① 证据面（真实形状主 fixture）：标记行与被撤回的行**不滤**（本层不许重写第二份投影），
  //    但必须把「观察到撤回标记」记下来并因此判不完整；真实 user `text` 块不进文本池。
  const evidence = await core.readLedgerEvidence({
    store: await seed797CancelStore({ deferred: false }), runId: H797_RUN_ID,
  });
  assert.equal(evidence.source, "loadRawRows", "读的是原始行探针（标记行与被撤回的行都不经过投影）");
  assert.ok(evidence.rows.length >= 2, `不滤行：撤回标记行与目标行都还在证据面里：${JSON.stringify(evidence.rows)}`);
  assert.ok(!evidence.rows.map((row) => row?.text ?? "").join("\n").includes(H797C_WITHDRAWN_SHA),
    "真实 cancelUserTurn 是宿主预写 user `text` 轮，文本池只摄 tool_result ⇒ 正文不进池");
  assert.deepEqual(evidence.cancelled, { markers: 1, targets: 1, projected: 0, kindResolved: true },
    "additive 键 cancelled 要记下标记条数、被点名且在账的行数、投影痕迹条数与判据是否可得");
  assert.equal(evidence.ledgerComplete, false, "观察到撤回标记 ⇒ 证据不完整");
  // 前瞻格（手工形状，真实 helper 造不出）：钉「不滤行 ⇒ 被撤回那行的 tool_result 正文仍逐字
  // 留在文本池，只是不再算『完整』」。引擎将来若允许撤回任意行，这条路径才有对象。
  const manualEvidence = await core.readLedgerEvidence({
    store: await seed797CancelStoreManual({ deferred: false }), runId: H797_RUN_ID,
  });
  assert.equal(manualEvidence.source, "loadRawRows");
  assert.equal(manualEvidence.rows.length, 3, `不滤行：被撤回的行与标记行都还在证据面里：${JSON.stringify(manualEvidence.rows)}`);
  assert.match(manualEvidence.rows.map((row) => row?.text ?? "").join("\n"), new RegExp(`HEAD detached at ${H797C_WITHDRAWN_SHA}`, "u"),
    "本层不滤行（滤行语义只有引擎那一份）：正文仍在池子里，只是不再算「完整」");
  assert.deepEqual(manualEvidence.cancelled, { markers: 1, targets: 1, projected: 0, kindResolved: true });
  assert.equal(manualEvidence.ledgerComplete, false, "观察到撤回标记 ⇒ 证据不完整");

  // ② 全账本 0 命中（且有折叠行 = 观察到压缩）：修前这里下 `not_in_ledger`，修后逐字回到
  //    今天的 `max_retries`（观察到撤回标记 ⇒ 不许说「全账本 0 命中」）。
  const absentStore = await seed797CancelStore();
  const absentBase = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...draft797c(H797C_ABSENT_SHA), times: 6 }]),
      extra: { createStore: () => absentStore, runId: H797_RUN_ID },
    }),
  );
  assert.equal(absentBase.verification.status, "unverified", JSON.stringify(absentBase.verification));
  assert.equal(absentBase.verification.reason, "max_retries",
    `观察到撤回标记不许下 not_in_ledger：${JSON.stringify(absentBase.verification)}`);
  assert.equal(Object.hasOwn(absentBase.verification, "engineReason"), false,
    "完整性不成立 ⇒ 压根没改写，不许多出 engineReason 这个键");
  assert.deepEqual(absentBase.diagnostics.finalGuard.notInLedgerBases, [], "不完整 ⇒ 一条 0 命中也不下");
  assert.equal(absentBase.diagnostics.finalGuard.ledgerComplete, false);
  assert.deepEqual(absentBase.diagnostics.finalGuard.evidence.cancelled, { markers: 1, targets: 1, projected: 0, kindResolved: true });
  assert.match(core.formatPayloadForModel(absentBase), /账本不完整/u);
  assert.match(core.formatPayloadForModel(absentBase), /观察到 1 条撤回标记/u,
    "尾巴要说清为什么不完整（不许只说「已截断」或默默降级）");

  // ③ accept 侧不在本单：完整性不是 accept 的闸门 ⇒ 基点只在被撤回那一行时仍算 verified，
  //    但终局面必须如实报「不完整 + 观察到几根标记」。用前瞻格（手工 tool_result 形状）：被撤回
  //    那行的 tool_result 正文进了文本池 ⇒ accept 侧仍据此判 verified。
  //    ⚠ 这是 accept 侧**未解决**的问题（被撤回行的正文不该再撑核验），已单独立案
  //    ErixWong/erix-agent#1073（上游把 `projectCancelledRows` 放出来才能干净关掉）——本格钉的是**现状**。
  const withdrawnStore = await seed797CancelStoreManual();
  const withdrawnAsBase = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...draft797c(H797C_WITHDRAWN_SHA), times: 6 }]),
      extra: { createStore: () => withdrawnStore, runId: H797_RUN_ID },
    }),
  );
  assert.equal(withdrawnAsBase.verification.status, "verified",
    `本单不改 accept 侧闸门：${JSON.stringify(withdrawnAsBase.verification)}`);
  assert.deepEqual(withdrawnAsBase.diagnostics.finalGuard.notInLedgerBases, []);
  assert.equal(withdrawnAsBase.diagnostics.finalGuard.ledgerComplete, false,
    "但完整性要如实降级，并留下撤回标记这个事实");
  assert.deepEqual(withdrawnAsBase.diagnostics.finalGuard.evidence.cancelled, { markers: 1, targets: 1, projected: 0, kindResolved: true });

  // ④ 真走 `cancelUserTurn` 的宿主预写 user 轮（`text` 块）：正文不进文本池（`collectToolResultText`
  //    只摄 `tool_result` 块），但同样要记为「观察到撤回标记」⇒ 证据不完整。
  const canonical = createMemoryTranscriptStore();
  await appendUserTurn(canonical, { key: H797_RUN_ID, messageId: "m1", text: `基点是 ${H797C_WITHDRAWN_SHA}` });
  const cancelled = await cancelUserTurn(canonical, { key: H797_RUN_ID, messageId: "m1" });
  assert.equal(cancelled.status, "cancelled", JSON.stringify(cancelled));
  const canonicalEvidence = await core.readLedgerEvidence({ store: canonical, runId: H797_RUN_ID });
  assert.equal(canonicalEvidence.source, "loadRawRows");
  assert.ok(canonicalEvidence.rows.length >= 2, JSON.stringify(canonicalEvidence.rows));
  assert.ok(!canonicalEvidence.rows.map((row) => row?.text ?? "").join("\n").includes(H797C_WITHDRAWN_SHA),
    "文本池只摄 tool_result：预写 user 轮的 text 块不进池子");
  assert.deepEqual(canonicalEvidence.cancelled, { markers: 1, targets: 1, projected: 0, kindResolved: true });
  assert.equal(canonicalEvidence.ledgerComplete, false, "全是撤回行的账本不算「完整」");
});

// ---------------------------------------------------------------------------
// fix-261204-04 修复单：三处 fail-open 各钉一格（阻塞 1 / 阻塞 2 / 阻塞 3）
// ---------------------------------------------------------------------------

test("#797 H7b-投影（阻塞 2）：只提供 load（标记行已被投影吃掉）时，目标行的 cancelled:true 仍是撤回痕迹 ⇒ 证据不完整", async () => {
  // 真实 store 的 load() 会把 kind 标记行投影删掉、只在目标行留下 `cancelled: true`
  // （`src/store/cancel-user-turn.js:99-105`）。这一格 markers 观察到 0，但投影痕迹必须数到 ⇒ 不完整。
  const projRows = [
    { round: 23, dedupKey: "fixture:797c:proj:m1", cancelled: true,
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "fx1p", content: `HEAD detached at ${H797C_WITHDRAWN_SHA}` }] }] },
    { round: H797_FOLD_TO, dedupKey: "fixture:797c:proj:fold", folded: true, foldedRoundRange: { from: 1, to: H797_FOLD_TO }, messages: [] },
  ];
  const store = { load: async () => projRows };  // 只给 load，不给 loadRawRows ⇒ 走投影过的回落探针
  const ev = await core.readLedgerEvidence({ store, runId: H797_RUN_ID, deps: { cancelRowKind: CANCEL_ROW_KIND } });
  assert.equal(ev.source, "load", "只有 load 探针 ⇒ 读的是投影过的回落行");
  assert.deepEqual(ev.cancelled, { markers: 0, targets: 0, projected: 1, kindResolved: true },
    "标记行已被投影吃掉 ⇒ markers 归 0，但投影痕迹 cancelled:true 要数到");
  assert.equal(ev.ledgerComplete, false, "任何撤回痕迹 > 0 ⇒ 证据不完整");
});

test("#797 H7b-注入（阻塞 3）：注入方自报 truncated:true（行数未触顶）⇒ 证据不完整、不许下 not_in_ledger", async () => {
  // 注入方是「已截断」这条信息的唯一来源：长度没到上限也可能已被截断 ⇒ 必须算数，不能被行数推的 truncated 洗掉。
  const injRows = [
    { round: 5, dedupKey: "inj:base", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "z", content: "无关的取证文本" }] }] },
    { round: H797_FOLD_TO, dedupKey: "inj:fold", folded: true, foldedRoundRange: { from: 1, to: H797_FOLD_TO }, messages: [] },
  ];
  const injBase = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...draft797c(H797C_ABSENT_SHA), times: 6 }]),
      extra: {
        createStore: () => createMemoryTranscriptStore(),
        runId: H797_RUN_ID,
        finalGuardLedger: () => ({ rows: injRows, truncated: true }),
      },
    }),
  );
  assert.equal(injBase.verification.status, "unverified", JSON.stringify(injBase.verification));
  assert.equal(injBase.verification.reason, "max_retries",
    `注入方自报截断不许说 not_in_ledger：${JSON.stringify(injBase.verification)}`);
  assert.equal(injBase.diagnostics.finalGuard.ledgerComplete, false);
  assert.equal(injBase.diagnostics.finalGuard.evidence.ledgerTruncated, true, "注入自报的 truncated 必须进到终局面");
  assert.deepEqual(injBase.diagnostics.finalGuard.notInLedgerBases, [], "不完整 ⇒ 一条 0 命中也不下");
});

test("#797 H7b-判据（阻塞 1）：kind 判据不可得 ⇒ fail-closed（ledgerComplete:false），不许下 not_in_ledger", async () => {
  // `deps.cancelRowKind === false` 是显式声明「判据不可得」的缝（模拟 README `cp -r` 部署里
  // 模块级 import 解不到 ⇒ undefined）。判据取不到时报 0 标记 ≠ 完整：这条证据必须判不完整。
  // issue #1263：证据面那一读必须**看得见**预置行，而随后的 run 必须是合法新起（探针读到空账本）
  // ⇒ 两个实例：未延迟的 fixture 给证据面读，延迟的那个交给 run（引擎第一次写入后才重放进它自己的账本）。
  const kindEv = await core.readLedgerEvidence({
    store: await seed797CancelStore({ deferred: false }), runId: H797_RUN_ID, deps: { cancelRowKind: false },
  });
  const kindStore = await seed797CancelStore();
  assert.equal(kindEv.source, "loadRawRows");
  assert.deepEqual(kindEv.cancelled, { markers: 0, targets: 0, projected: 0, kindResolved: false },
    "判据不可得 ⇒ 计数全 0 但 kindResolved:false（不是『0 标记所以完整』）");
  assert.equal(kindEv.ledgerComplete, false, "判据不可得 ⇒ fail-closed ⇒ 证据不完整");

  const kindBase = await core.runErixRun(
    { task: "改一行", cwd: repoRoot, maxRounds: 6, finalGuard: true },
    makeDeps({
      provider: createFakeProvider([{ ...draft797c(H797C_ABSENT_SHA), times: 6 }]),
      extra: { createStore: () => kindStore, runId: H797_RUN_ID, cancelRowKind: false },
    }),
  );
  assert.equal(kindBase.verification.reason, "max_retries",
    `判据不可得不许下 not_in_ledger：${JSON.stringify(kindBase.verification)}`);
  assert.equal(kindBase.diagnostics.finalGuard.ledgerComplete, false);
  assert.deepEqual(kindBase.diagnostics.finalGuard.notInLedgerBases, []);
});
