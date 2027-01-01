// issue #785（重开需求）：给 pi 扩展 erix_run 工具加 **per-run 的 `effort`**（reasoning effort）入口。
//
// 判据（对应工单五条 + loadErixAgent 装载一条，逐条对应用例名）：
//   1. `parseRunParams`：trim；空串/纯空白/undefined/null ⇒ 键缺席；非字符串 ⇒ `bad_params` 点名
//      `effort`；非法值字符串（`"banana"`）原样透传（本层没有本地值域枚举，#788 口径）；
//   2. 接线：传 `effort` ⇒ recording provider 收到的 request 带 `reasoning_effort`；不传 ⇒ 无该键；
//   3. 真引擎路径：真 `createOpenAIProvider` + `createMockFetch`，槽位配 `reasoning_effort:"low"`：
//      传 `effort:"high"` ⇒ 轮记录 `sentRequestParams.reasoningEffort` 的 source 是 `request`
//      （槽位值不许赢）；不传 ⇒ source 是 `slotDefault`、hostValue 是槽位值（行为逐字不变）；
//   4. 非法值 `"banana"` 原样进请求体（不本地拦截）；
//   5. 库面缺 `binReasoningEffort` 且传了 `effort` ⇒ 结构化 `lib_missing`（不静默忽略）；
//      没传 `effort` ⇒ 不报错（默认路径不受影响）；
//   6. `loadErixAgent` 装载 `bin/reasoning-effort.js` ⇒ 返回 `binReasoningEffort`/Entry。
//
// 零真实 LLM 调用：真 `runToolLoop` + 真 `createOpenAIProvider` + `createMockFetch`，
// 轮记录那格是引擎 payload 装配处自己产的事实（照 test/cli-reasoning-effort-798.test.js 的先例）。
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  createFileTranscriptStore,
  createMemoryTranscriptStore,
  runToolLoop,
} from "../../src/index.js";
import { createJsonFileModelConfigProvider } from "../../src/config/json-file.js";
import { createOpenAIProvider } from "../../src/providers/openai.js";
import { createDeliverableChecks, createNamedDeliverableChecks } from "../../bin/final-guard.js";
import { withCliReasoningEffort } from "../../bin/reasoning-effort.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { createMockFetch } from "../helpers/mock-fetch.js";
import * as core from "../../examples/pi-extension/erix-run-core.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// ─────────────────────────── 夹具（形状照 erix-run-core.test.js） ───────────────────────────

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
      createFileTranscriptStore,
      createJsonFileModelConfigProvider,
      createOpenAIProvider: (config) => ({ ...config, chat: async () => ({ content: [], stopReason: "end_turn" }) }),
    },
    binTools: {
      buildCliToolsSystemPrompt: ({ todo }) => `TOOLS(todo=${todo === false ? "off" : "on"})`,
      createCliTools: () => ({ tools: [], executeTool: async () => "unused", truncateResult: (t) => t }),
      truncateResult: (text) => text,
    },
    binFinalGuard: { createDeliverableChecks, createNamedDeliverableChecks },
    // #785：与 loadErixAgent 的真实返回同构（传了 effort 的 run 会读这份请求通道包装）。
    binReasoningEffort: { withCliReasoningEffort },
    binReasoningEffortEntry: path.join(repoRoot, "bin", "reasoning-effort.js"),
    ...overrides,
  };
}

function makeDeps({ provider, lib = fakeLib(), slot = fakeSlot(), captured, extra = {} }) {
  return {
    env: {},
    home: "/tmp/fake-home",
    now: () => 1_700_000_000_000,
    loadLib: async () => lib,
    loadSlot: async () => slot,
    createProvider: () => provider,
    createAssembly: () => ({ tools: [], executeTool: async () => "tool-ok" }),
    createStore: () => createMemoryTranscriptStore(),
    runLoop: (options) => {
      if (captured) captured.options = options;
      return runToolLoop(options);
    },
    ...extra,
  };
}

/** 一发正常的上游返回（200 completion，照 798 的 okJson 形状）。 */
function okJson() {
  return {
    choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  };
}

// ─────────────────────────── 判据 1：parseRunParams ───────────────────────────

test("#785 parseRunParams：effort trim 后存键；空串/纯空白/undefined/null ⇒ 键缺席；不传时默认输出逐字不变", () => {
  // 不传 ⇒ 默认输出连键都不许有（既有零回归锚钉的就是这个形状）
  assert.deepEqual(core.parseRunParams({ task: "t", cwd: "/tmp" }), {
    task: "t",
    cwd: "/tmp",
    maxRounds: core.DEFAULT_MAX_ROUNDS,
    timeoutMs: core.DEFAULT_TIMEOUT_MS,
    recall: true,
  });

  assert.equal(core.parseRunParams({ task: "t", cwd: "/tmp", effort: "  high  " }).effort, "high");

  for (const raw of [undefined, null, "", "   ", "\t\n"]) {
    const parsed = core.parseRunParams({ task: "t", cwd: "/tmp", effort: raw });
    assert.equal(Object.hasOwn(parsed, "effort"), false,
      `「未提供」（${JSON.stringify(raw)}）必须是键缺席，不是发一个空值`);
  }

  // 非字符串 ⇒ bad_params 点名 effort（静默当成没传 = 吞掉用户的档位意图）
  assert.throws(
    () => core.parseRunParams({ task: "t", cwd: "/tmp", effort: 42 }),
    (error) => {
      assert.equal(error.name, "ErixRunError");
      assert.equal(error.code, "bad_params");
      assert.match(error.message, /effort/u);
      return true;
    },
  );

  // 值域不做本地校验（#788 裁决：坏值归上游 4xx）——"banana" 也原样透传
  assert.equal(core.parseRunParams({ task: "t", cwd: "/tmp", effort: "banana" }).effort, "banana");
});

// ─────────────────────────── 判据 2：请求通道接线 ───────────────────────────

test("#785 接线：effort 注进 provider 收到的 request；不传 ⇒ 该键缺席（provider 逐字不包装）", async () => {
  const withEffort = createFakeProvider([{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }]);
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 2, effort: "high" },
    makeDeps({ provider: withEffort }),
  );
  assert.equal(payload.ok, true, JSON.stringify(payload.error));
  assert.ok(withEffort.requests.length > 0, "provider 必须真被调用");
  for (const request of withEffort.requests) {
    assert.equal(request.reasoning_effort, "high", "包装层必须把档位注进 chat/chatStream 的 request");
  }

  const without = createFakeProvider([{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }]);
  const payload2 = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 2 },
    makeDeps({ provider: without }),
  );
  assert.equal(payload2.ok, true, JSON.stringify(payload2.error));
  assert.ok(without.requests.length > 0);
  for (const request of without.requests) {
    assert.equal(Object.hasOwn(request, "reasoning_effort"), false,
      "不传 effort ⇒ request 里连键都不许出现（零行为变化）");
  }
});

test("#785 接线（对象同一性）：不传 effort ⇒ 交给 buildLoopOptions 的就是原 provider 本身；传了 ⇒ 是包装层且不等于原对象", async () => {
  const provider = createFakeProvider([{ content: [], stopReason: "end_turn" }]);
  const captured = {};
  await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 2 },
    makeDeps({ provider, captured }),
  );
  assert.equal(captured.options.provider, provider, "不传 ⇒ 不许有任何包装层");

  const captured2 = {};
  const wrappedSource = createFakeProvider([{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }]);
  await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 2, effort: "low" },
    makeDeps({ provider: wrappedSource, captured: captured2 }),
  );
  assert.notEqual(captured2.options.provider, wrappedSource,
    "传了 effort ⇒ 交给引擎的是包装层，不是原 provider（否则 request 通道注不进值）");
  assert.ok(wrappedSource.requests.length > 0, "包装层必须真把调用转到底层 provider");
  for (const request of wrappedSource.requests) {
    assert.equal(request.reasoning_effort, "low", "转到底层时带着注入的值");
  }
});

test("#785 接线（默认分支）：不注入 deps.createProvider ⇒ 走 createProviderForSlot 那一路也照样被包装", async () => {
  const requests = [];
  const lib = fakeLib();
  // 默认分支：`runErixRun` 自己调 `createProviderForSlot(libIndex, slot)` ⇒ 走 `lib.index.createOpenAIProvider`。
  // 这里把那个工厂换成一个会记 request 的 fixture，验证包装确实覆盖到了默认分支（不只是注入那条）。
  lib.index = {
    ...lib.index,
    createOpenAIProvider: (config) => ({
      ...config,
      chat: async (request) => {
        requests.push(request);
        return { content: [{ type: "text", text: "ok" }], stopReason: "end_turn" };
      },
      chatStream: async function* (request) {
        requests.push(request);
        yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: "end_turn" };
      },
    }),
  };
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 2, effort: "high" },
    makeDeps({ provider: undefined, lib, extra: { createProvider: undefined } }),
  );
  assert.equal(payload.ok, true, JSON.stringify(payload.error));
  assert.ok(requests.length > 0, "默认分支必须真被调用");
  for (const request of requests) {
    assert.equal(request.reasoning_effort, "high",
      "默认 createProviderForSlot 分支出来的 provider 也必须被包装（包装在两条分支汇合之后）");
  }
});

// ─────────────── 判据 3/4：真引擎路径（sentRequestParams.reasoningEffort 对账） ───────────────

/**
 * 真引擎跑一发：真 `createOpenAIProvider`（+mock fetch）+ 真 `runToolLoop` + 内存 store。
 * 返回轮记录与抓到的 wire body——观测面那格由引擎 payload 装配处自己产。
 */
async function runOnce({ effort, slotOverrides = {}, runId }) {
  const store = createMemoryTranscriptStore();
  const fetchImpl = createMockFetch([{ json: okJson() }]);
  const lib = fakeLib({
    index: {
      ...fakeLib().index,
      createOpenAIProvider,
    },
  });
  const params = { task: "t", cwd: repoRoot, maxRounds: 1, ...(effort === undefined ? {} : { effort }) };
  const payload = await core.runErixRun(params, makeDeps({
    provider: undefined,
    lib,
    slot: fakeSlot(slotOverrides),
    extra: {
      runId,
      createStore: () => store,
      // deps.createProvider 的第二参是**摊平的槽位**（与 createProviderForSlot 同形）；
      // 未配的键以 undefined 在场也不发（引擎 payload 对 undefined/null 一律省略，#798 钉过）。
      createProvider: (libIndex, slotArg) => libIndex.createOpenAIProvider({
        ...slotArg,
        fetchImpl,
      }),
    },
  }));
  const rounds = await store.load(runId);
  return { payload, rounds, body: fetchImpl.calls[0]?.body };
}

test("#785 判据3a：槽位配 low、effort 传 high ⇒ 轮记录 source=request（槽位值不许赢）", async () => {
  const { payload, rounds, body } = await runOnce({
    effort: "high",
    slotOverrides: { reasoning_effort: "low" },
    runId: "t785-req",
  });
  assert.equal(payload.ok, true, JSON.stringify(payload.error));
  const cell = rounds.at(-1)?.sentRequestParams?.reasoningEffort;
  assert.deepEqual(cell, { hostValue: "high", sentValue: "high", source: "request" },
    "工具参数走请求通道：source 必须是 request，不能与 slotDefault 混成一格");
  assert.equal(body?.reasoning_effort, "high", "wire body 里发的也是 high（槽位 low 被压过）");
});

test("#785 判据3b：槽位配 low、不传 effort ⇒ 轮记录 source=slotDefault（行为逐字不变）", async () => {
  const { payload, rounds, body } = await runOnce({
    slotOverrides: { reasoning_effort: "low" },
    runId: "t785-slot",
  });
  assert.equal(payload.ok, true, JSON.stringify(payload.error));
  const cell = rounds.at(-1)?.sentRequestParams?.reasoningEffort;
  assert.equal(cell?.source, "slotDefault", "不传 ⇒ 槽位那条路照旧有效");
  assert.equal(cell?.hostValue, "low");
  assert.equal(body?.reasoning_effort, "low");
});

test("#785 判据4：非法值 \"banana\" 原样进请求体（本层不拦截，坏值由上游 4xx 判）", async () => {
  const { payload, rounds, body } = await runOnce({
    effort: "banana",
    slotOverrides: { reasoning_effort: "low" },
    runId: "t785-banana",
  });
  assert.equal(payload.ok, true, JSON.stringify(payload.error));
  assert.equal(body?.reasoning_effort, "banana", "没有任何本地枚举抢在上游前面报错");
  assert.equal(rounds.at(-1)?.sentRequestParams?.reasoningEffort?.hostValue, "banana");
});

// ─────────────── 判据 5：库面缺装载 ⇒ lib_missing（不静默忽略） ───────────────

test("#785 判据5：库面缺 binReasoningEffort 且传了 effort ⇒ lib_missing 终局；没传 ⇒ 不报错", async () => {
  const lib = fakeLib();
  delete lib.binReasoningEffort;
  // runErixRun 把装配期错误转成载荷（ok:false + error.code），断言载荷而不是抛错（#391 先例）。
  const payload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 2, effort: "high" },
    makeDeps({ provider: createFakeProvider([{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }]), lib }),
  );
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "lib_missing");
  assert.match(payload.error.message, /withCliReasoningEffort/u);
  assert.match(payload.error.message, /reasoning-effort\.js/u, "消息要点名缺的是哪一份文件");

  // 没传 effort ⇒ 同一份缺装载面的 lib 也照跑（按需依赖，默认路径不受影响）
  const okPayload = await core.runErixRun(
    { task: "t", cwd: repoRoot, maxRounds: 2 },
    makeDeps({ provider: createFakeProvider([{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }]), lib }),
  );
  assert.equal(okPayload.ok, true, JSON.stringify(okPayload.error));
});

// ─────────────── 判据 6：loadErixAgent 装载 bin/reasoning-effort.js ───────────────

test("#785 loadErixAgent：真装载带回 binReasoningEffort 与 Entry（按需依赖，缺了不致命）", async () => {
  const loaded = await core.loadErixAgent({ env: { ERIX_AGENT_LIB: repoRoot } });
  assert.equal(loaded.binReasoningEffortEntry, path.join(repoRoot, "bin", "reasoning-effort.js"));
  assert.equal(typeof loaded.binReasoningEffort?.withCliReasoningEffort, "function");
});
