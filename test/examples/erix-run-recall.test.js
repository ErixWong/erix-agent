// erix_run 挂载「回忆」工具（erix-agent 0.35.0：`recall_read` / `recall_ask` **都不进默认工具面**，
// 必须宿主显式挂载 ⇒ 本扩展是唯一挂载点）的单测。全部离线：真 bin/tools.js + 真 src/index.js 工厂
// + fake provider，不触网、不碰 ~/.erix。
//
// 四格判据（对应工单 feat-261204-02）：
//   1. `createInnerTools({recall:true, readLedgerRows})` 的 definitions **有** recall_read / recall_ask，
//      `recall:false` 时**没有**（缺账本读口同样不挂：不静默降级成「能看见却跑不了」）；
//   2. 系统提示词（`buildSystemPrompt`）里出现这两个名字（挂了才出现，没挂不出现）；
//   3. `buildLoopOptions` 的端口接线**看最终工具面**（与挂载同源）：`tools.tools` 同时含 recall_read
//      与 recall_ask ⇒ `capabilities.ports.recallProvider === provider`；只含其一或都没 ⇒ **没有** `ports`
//      键（不接端口 ⇒ recall_ask 恒 unavailable，不降级）；`recall` 开关只决定挂不挂，不再决定接不接。
//   4. `readLedgerRows` 真转发到 `store.load(runId)`（假 store 断言被调用、参数是本次 runId）。

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// 真装载面：工厂（createBuiltinRecallTools / createRecallAskTool）在包根，装配器在 bin/tools.js。
import * as libIndex from "../../src/index.js";
import * as binTools from "../../bin/tools.js";
import { createDeliverableChecks, createNamedDeliverableChecks } from "../../bin/final-guard.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { makeTmp } from "../helpers/tmp.js";
import * as core from "../../examples/pi-extension/erix-run-core.js";

/**
 * 与 `loadErixAgent()` 的真实返回**同构**：`{index, binTools, binFinalGuard, …}`。
 * 这一点是本单最大的坑——工厂住在**包根**（`src/index.js`），而 `runErixRun` 递给
 * `createInnerTools` 的是这个**包装面**（工厂在 `lib.index` 上），所以挂载条件必须两条都认。
 */
function realLib() {
  return {
    source: "fake://lib",
    libEntry: "/fake/src/index.js",
    binToolsEntry: "/fake/bin/tools.js",
    index: libIndex,
    binTools,
    binFinalGuard: { createDeliverableChecks, createNamedDeliverableChecks },
  };
}

const toolNames = (tools) => (Array.isArray(tools) ? tools : []).map((tool) => tool?.name);

function fakeSlot() {
  return {
    slot: {
      endpoint: "https://relay.example/v1",
      model: "slot-model",
      apiKey: "k",
      contextWindowTokens: 200_000,
      maxOutputTokens: 4_096,
    },
    configPath: "/tmp/fake-erix-config.json",
  };
}

// -------------------------------------------------------------------------
// 判据 1：工具挂载开关（含「缺任一件就不挂」）
// -------------------------------------------------------------------------

test("createInnerTools：recall 开着且有账本读口 ⇒ 挂 recall_read / recall_ask；关掉 ⇒ 没有", async () => {
  const cwd = await makeTmp("erix-run-recall-surface-");
  const readLedgerRows = () => [];

  const on = core.createInnerTools({
    lib: realLib(), cwd, runId: "run-on", notes: false, recall: true, readLedgerRows,
  });
  assert.ok(toolNames(on.tools).includes("recall_read"), "recall:true 必须挂上 recall_read");
  assert.ok(toolNames(on.tools).includes("recall_ask"), "recall:true 必须挂上 recall_ask");

  const off = core.createInnerTools({
    lib: realLib(), cwd, runId: "run-off", notes: false, recall: false, readLedgerRows,
  });
  assert.equal(toolNames(off.tools).includes("recall_read"), false, "recall:false 不许挂 recall_read");
  assert.equal(toolNames(off.tools).includes("recall_ask"), false, "recall:false 不许挂 recall_ask");

  // 缺账本读口 ⇒ 同样不挂：工具能看见却读不到账本是「静默降级」，本单明确不要。
  const noAccessor = core.createInnerTools({ lib: realLib(), cwd, runId: "run-na", notes: false, recall: true });
  assert.equal(toolNames(noAccessor.tools).includes("recall_read"), false, "没有 readLedgerRows ⇒ 不挂");
  assert.equal(toolNames(noAccessor.tools).includes("recall_ask"), false, "没有 readLedgerRows ⇒ 不挂");

  // part 顺序 cli → notes → recall：recall 两条在末尾，前面是 cli + note_*（没挤掉既有工具）。
  const withNotes = core.createInnerTools({ lib: realLib(), cwd, runId: "run-n", recall: true, readLedgerRows });
  const names = toolNames(withNotes.tools);
  assert.deepEqual(names.slice(-2), ["recall_read", "recall_ask"], "recall 排在最后（cli → notes → recall）");
  assert.ok(names.includes("exec"), "cli 工具仍在面上");
  assert.ok(names.includes("note_take"), "note_* 仍在面上");
});

// -------------------------------------------------------------------------
// 判据 2：提示词必须把这两个工具告诉模型（并且与注册面一致）
// -------------------------------------------------------------------------

test("buildSystemPrompt：挂了 recall ⇒ 清单里出现 recall_read / recall_ask；没挂 ⇒ 不出现", async () => {
  const cwd = await makeTmp("erix-run-recall-prompt-");
  const lib = realLib();
  const readLedgerRows = () => [];

  assert.ok(core.HOST_REGISTERED_TOOL_PHRASES.recall_read, "短语表缺 recall_read（一致性判据会红）");
  assert.ok(core.HOST_REGISTERED_TOOL_PHRASES.recall_ask, "短语表缺 recall_ask（一致性判据会红）");

  const on = core.createInnerTools({ lib, cwd, runId: "run-on", notes: false, recall: true, readLedgerRows });
  const prompt = core.buildSystemPrompt({ lib, cwd, tools: on.tools });
  assert.match(prompt, /recall_read/u, "模型必须知道 recall_read 存在");
  assert.match(prompt, /recall_ask/u, "模型必须知道 recall_ask 存在");
  // 文案与工具名同源：出现在「本工具面另注册：」那一行里（清单行，不是散文）。
  const listLine = prompt.split("\n").find((line) => line.includes("本工具面另注册：")) ?? "";
  assert.match(listLine, /recall_read/u);
  assert.match(listLine, /recall_ask/u);

  const off = core.createInnerTools({ lib, cwd, runId: "run-off", notes: false, recall: false, readLedgerRows });
  const offPrompt = core.buildSystemPrompt({ lib, cwd, tools: off.tools });
  assert.doesNotMatch(offPrompt, /recall_read|recall_ask/u, "没挂进注册面就不许出现在提示词里（提示词 ⊆ 注册面）");
});

// -------------------------------------------------------------------------
// 判据 3：回忆端口的开关（不接 ⇒ recall_ask 恒 unavailable，所以必须与挂载同源）
// -------------------------------------------------------------------------

test("buildLoopOptions：端口接线看最终工具面（与挂载同源），不看 recall 开关", () => {
  const provider = { chat: async () => ({ content: [], stopReason: "end_turn" }) };
  const optionsFor = (assembly, extra = {}) => core.buildLoopOptions({
    params: { task: "t", cwd: "/w", maxRounds: 8, timeoutMs: 1_000 },
    slot: fakeSlot().slot,
    provider,
    tools: assembly,
    store: {},
    signal: new AbortController().signal,
    runId: "run-ports",
    system: "SYS",
    ...extra,
  });
  const withTools = (names) => ({ tools: names.map((name) => ({ name })), executeTool: async () => "ok" });

  // 格 A（新增）：装配面同时挂了 recall_read + recall_ask ⇒ 接端口，端口就是主 provider。
  const both = optionsFor(withTools(["exec", "recall_read", "recall_ask"]));
  assert.equal(both.capabilities.ports.recallProvider, provider, "工具面真挂了 recall ⇒ 端口就是主 provider");
  assert.deepEqual(Object.keys(both.capabilities.ports), ["recallProvider"], "只开这一格端口");

  // 格 B（新增）：装配面只有 recall_read（半个回忆面）⇒ 不接端口（两个都在才算挂上）。
  const onlyRead = optionsFor(withTools(["recall_read"]));
  assert.equal(Object.hasOwn(onlyRead.capabilities ?? {}, "ports"), false, "只有 recall_read ⇒ 两个都在才算挂上，不接端口");

  // 格 C（改掉钉坏组合的旧断言）：装配面根本没有 recall 工具（旧 {tools:[exec]} 面）⇒ 没有 ports 键，
  //   即便 recall:true 也不接 —— 这正是「工具没挂 ⇒ 端口不该白接」。
  const execOnly = optionsFor(withTools(["exec"]), { recall: true });
  assert.equal(Object.hasOwn(execOnly.capabilities ?? {}, "ports"), false, "工具面没挂 recall ⇒ 即便 recall:true 也不接端口");
  assert.equal(Object.hasOwn(execOnly, "capabilities"), false, "本例没别的钩子 ⇒ 连容器都不该有");

  // 格 D（本单要避免的坏组合）：装配面含 recall 工具但 recall:false ⇒ 端口照样接（判据看工具面）。
  const mountedButRecallFalse = optionsFor(withTools(["recall_read", "recall_ask"]), { recall: false });
  assert.equal(mountedButRecallFalse.capabilities.ports.recallProvider, provider, "工具挂了却不接端口才是 unavailable；现在端口看工具面，recall:false 仍接");

  // 零回归锚：老调用方（不传 recall、装配面没 recall 工具）⇒ options 逐字不变，不凭空多一个 `ports` 键。
  const legacy = optionsFor(withTools(["exec"]));
  assert.equal(Object.hasOwn(legacy, "capabilities"), false, "不传这个字段且面里没 recall ⇒ options 一个字节都不许多");

  // 格 E（**边界事实**，不是「应该如此」）：判据只能到**名称**级。自定义装配声明了这两个名字、
  // 但它的 executeTool 根本不分发它们时，本层**发现不了** ⇒ 端口照接。这条把「名称级同源」的边界
  // 钉成被记录的事实（而不是让它当隐含假设）：要保证可执行性只能调用工具，那会真执行。
  const lyingAssembly = { tools: [{ name: "recall_read" }, { name: "recall_ask" }], executeTool: async () => "ok" };
  const lying = optionsFor(lyingAssembly);
  assert.equal(lying.capabilities.ports.recallProvider, provider,
    "边界：只看名字 ⇒ 声明了名字但执行不到时本层照接端口（执行能力由装配方负责）");
});

// -------------------------------------------------------------------------
// 判据 4：账本读口的晚绑定与真转发（runErixRun 级别）
// -------------------------------------------------------------------------

/** 包住真内存 store：只为了记录 `load` 的调用与参数，其余方法逐一委托（引擎要用一整套方法）。 */
function wrappingStore() {
  const memory = libIndex.createMemoryTranscriptStore();
  const loadCalls = [];
  const store = {};
  for (const [key, value] of Object.entries(memory)) {
    store[key] = typeof value === "function" ? value.bind(memory) : value;
  }
  store.load = async (runId) => {
    loadCalls.push(runId);
    return memory.load(runId);
  };
  return { store, loadCalls };
}

async function runOnce({ recall }) {
  const cwd = await makeTmp("erix-run-recall-ledger-");
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "任务已完成：看过了" }], stopReason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } },
  ]);
  const { store, loadCalls } = wrappingStore();
  const captured = {};
  const payload = await core.runErixRun(
    { task: "回忆一下第 1 轮", cwd, maxRounds: 4, ...(recall === undefined ? {} : { recall }) },
    {
      env: {},
      home: "/tmp/fake-home",
      now: () => 1_700_000_000_000,
      loadLib: async () => realLib(),
      loadSlot: async () => fakeSlot(),
      createProvider: () => provider,
      createStore: () => store,
      runLoop: (options) => {
        captured.options = options;
        return libIndex.runToolLoop(options);
      },
    },
  );
  assert.equal(payload.ok, true, JSON.stringify(payload));
  return { payload, captured, loadCalls };
}

test("runErixRun：recall 默认挂载，账本读口晚绑定并真转发到 store.load(runId)", async () => {
  const { captured, loadCalls } = await runOnce({ recall: undefined });
  const options = captured.options;
  const runId = options.config.run.runId;

  // 生产路径（lib 是 loadErixAgent 的包装面）也必须挂上——工厂在 `lib.index` 上，不在包装面上。
  const names = toolNames(options.tools);
  assert.ok(names.includes("recall_read"), `默认必须挂 recall_read，实际工具面：${names.join(",")}`);
  assert.ok(names.includes("recall_ask"), `默认必须挂 recall_ask，实际工具面：${names.join(",")}`);
  assert.equal(options.capabilities.ports.recallProvider, options.provider, "工具挂了 ⇒ 端口必须同源接上");

  // 真转发：读账本发生在**工具被调时**（装配期 store 还不存在，靠的就是晚绑定）。
  const before = loadCalls.length;
  const text = await options.executeTool({ name: "recall_read", input: { round: 1 }, context: {} });
  assert.ok(loadCalls.length > before, "recall_read 必须经 readLedgerRows 落到 store.load");
  assert.ok(
    loadCalls.slice(before).every((key) => key === runId),
    `store.load 的参数必须是本次 runId（${runId}），实际：${JSON.stringify(loadCalls.slice(before))}`,
  );
  assert.match(String(text), /"status"/u, "recall_read 走通了工具面（返回它的 JSON 信封）");
});

test("runErixRun：recall:false ⇒ 工具没挂、端口没接（不出现「工具在、端口不在」）", async () => {
  const { captured } = await runOnce({ recall: false });
  const options = captured.options;
  const names = toolNames(options.tools);
  assert.equal(names.includes("recall_read"), false, `recall:false 不许挂 recall_read，实际：${names.join(",")}`);
  assert.equal(names.includes("recall_ask"), false, `recall:false 不许挂 recall_ask，实际：${names.join(",")}`);
  assert.equal(Object.hasOwn(options.capabilities ?? {}, "ports"), false, "关掉 ⇒ 不接回忆端口");
});

// -------------------------------------------------------------------------
// 参数面：只认真布尔（缺省开）
// -------------------------------------------------------------------------

test("parseRunParams：recall 缺省 true 且总写进 params；只认真布尔，脏值归 bad_params", () => {
  assert.equal(core.parseRunParams({ task: "t", cwd: path.resolve(".") }).recall, true, "缺省必须开");
  assert.equal(core.parseRunParams({ task: "t", cwd: path.resolve("."), recall: true }).recall, true);
  assert.equal(core.parseRunParams({ task: "t", cwd: path.resolve("."), recall: false }).recall, false);
  for (const value of ["true", 1, "yes", {}]) {
    assert.throws(
      () => core.parseRunParams({ task: "t", cwd: path.resolve("."), recall: value }),
      (error) => error.code === "bad_params" && /recall 只能是 true \| false/u.test(error.message),
      `recall=${JSON.stringify(value)} 该报错`,
    );
  }
});
