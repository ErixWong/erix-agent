// issue #498（S3）—— `run` 组的垂直切片 **A14**：`maxTokenContinuations` 的顶层扁平拼写离开白名单，
// 家是 `config.run.maxTokenContinuations`（`CONFIG_NAMESPACE_SCHEMA.run`，`src/loop/config-namespace.js`）。
//
// 与 A12/A13 的两处不同，写在最前面免得误读：
//   · 本键是**标量**（默认 3），不是「数据壳」；闸口二照旧每键抽查 ≥2 格合法形状（`0` / `3`），
//     结论仍是**纯数据、无回调** ⇒ 无需退回。
//   · 本片**没有新增夹具代码**：`test/helpers/run-direct.js` 的 `withRunFamily`（A12 落的单点翻译夹具）
//     本来就服务整个 `run` 组，本片只是把键加进那张表（`RUN_FAMILY_FIXTURE_KEYS`）。
//     于是「先量后写」的实测是：单删红格 **18**（夹具前）→ **8**（夹具后）→ **0**（迁完）。
//     夹具前后的 10 格差额就是夹具替调用方搬拼写的那些格子；剩下 8 格是**手写点**（内联白名单副本、
//     配置面等价样本、A5 的 P5-a、A11 的 N4、以及 readFile 容量锚点两格——最后两格是白名单删短行
//     推高平均行长带来的副产物，见交付报告）。
//
// ⚠ 撞名提醒（本键最容易被改错的地方）：`maxTokenContinuations` 与 A5 退役的 `maxTokens`
// **不同物**。A5 退的是 `config.tuning.maxTokens`（采样/输出预算），家 `tuning.*`；本键是
// `config.run.maxTokenContinuations`（同轮续写次数上限），家 `run.*`。A5 有专项钉（P5），本片翻它
// 的那一条时**只翻「还在不在白名单」，两条不同物的断言一字未动**。
//
// 本文件钉五件事（全部派生，不手抄键数）：
//   P. 旧名反向拒绝钉：顶层再写这个键 ⇒ 当场拒，文案**逐字**指向 `config.run.maxTokenContinuations`。
//   G. 闸口二矩阵：两格合法形状（`0` / `3`），规位侧 exit 0，扁平侧是名称闸口的拒。
//   F. 规位里给函数值 ⇒ 逐字两句话（`config` 只装数据 + 引擎从没调用过它）。
//   R. 读侧不动：规位里的值展开后逐字到达 `effectiveOptions.maxTokenContinuations`，且**行为**不变
//      （`0` ⇒ 首个 `max_tokens` 即 `continuation_exhausted`；`1` ⇒ 续写一次后 `end_turn`）。
//   N. 邻接：`maxTokens`（A5）不同物；`maxRounds` / `runId` / `resume` / `stream` / `completion` /
//      `reflection` / `cwd` 一件没动；夹具（`withRunFamily`）是翻译点，产物里没有扁平键。
//
// ⚠⚠ issue #229 之后本文件的读法：本片当年退的是**扁平拼写**（家 `config.run.maxTokenContinuations`），
// #229 把那枚**叶子本身**也退役了（它是引擎内部默认值被误暴露成宿主旋钮）。于是本文件里几类判据
// 换了形状，一条没静默删：
//   · 「文案逐字指向新家」⇒ 新家没了 ⇒ 改成「点名未知叶子 + 不许再指向 config.run.<name>」（P1）；
//   · 「规位侧 exit 0 / 值写回 effectiveOptions / 宿主传 0 与 1 的行为差」⇒ 规位侧现在 exit 1、
//     没有写回、也没有可传的预算 ⇒ 改写成「默认预算就是 3」这条还活着的不变量（G1/R1/R2）；
//   · 「删扁平键 ≠ 删叶子」⇒ #229 恰恰删了叶子 ⇒ 翻成反向钉（N4），账目格同步（N5）；
//   · 夹具（`withRunFamily`）不再收这个名字 ⇒ N6 翻成「夹具不许再搬它，在册键照旧搬」；
//   · F1 那两句「只装数据 + 引擎从没调用过它」**没退役**，只是不再从这个名字里出来 ⇒ 拿同组在册
//     叶子 `completion` 继续钉（与 a11 F1 同一条闸口、同一句话）。
// 内部默认值 `maxTokenContinuations = 3` 的可观测行为另见 `test/loop-run-knobs-retired-261129.test.js` B3。
//
// 零真实 LLM（fake provider）、不写盘、不碰真实 `~/.erix`。

import test from "node:test";
import assert from "node:assert/strict";

import {
  CONFIG_NAMESPACE_SCHEMA,
  configPathForOption,
  configSchemaSelfCheck,
} from "../src/loop/config-namespace.js";
import {
  RUN_TOOL_LOOP_OPTION_NAMES,
  normalizeRunToolLoopOptions,
} from "../src/loop/option-normalization.js";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { runDirect, withSeed } from "./helpers/run-direct.js";

/** 本片退役的键（标量；家由 schema 派生）。 */
const KEY = "maxTokenContinuations";

/** 两格**合法形状**（扁平侧曾同样被接受，见 G 段；规位侧必须仍 exit 0）。 */
const LEGAL_SHAPES = [0, 3];

const DONE = [{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }];

/** 规位路径（`run.maxTokenContinuations`），拒绝文案里点名的那一条。 */
function homeOf(key) {
  const path = configPathForOption(key);
  assert.equal(typeof path, "string", `${key} 失去顶层键之后必须仍有 config 家`);
  return `config.${path}`;
}

/**
 * 最小合法 run：一次 end_turn 就结束。
 *
 * ⚠ **不经过 `runDirect` 夹具**：夹具会把扁平拼写翻译进规位（那正是它存在的理由），于是
 * 「扁平拼写被拒」这一格永远测不到。本文件要测的正是引擎拼写，所以直连 `runToolLoop`，
 * 种子也写成引擎拼写 `config.input.initialUserMessage`。
 */
function base(extra = {}) {
  return {
    provider: createFakeProvider(DONE),
    executeTool: async () => "ok",
    ...extra,
    // #498 S3 A18: `wrapup` left the allowlist, so the fixture-era flat switch is gone; the home is
    // `config.input.wrapup`. The container is **merged** instead of spread over: a call site that
    // passes its own `config` keeps both the seed and the wrap-up switch (a plain `config` key after
    // `...extra` would silently drop one of them).
    config: {
      ...extra.config,
      input: { initialUserMessage: "go", wrapup: false, ...extra.config?.input },
      run: { completion: false, ...extra.config?.run },
    },
  };
}

/** 直连 `runToolLoop` 的「抛了什么」（不抛返回 null）。 */
function rawError(options) {
  return runToolLoop(options).then(() => null, (error) => error);
}

async function exitCode(options) {
  try {
    await runToolLoop(options);
    return 0;
  } catch {
    return 1;
  }
}

// ================================================================ P. 反向拒绝

test(`P1 扁平拼写已退役且 #229 拆了家：名称闸口当场拒，文案点名 ${KEY} 但不再指向任何家（零建议）`, async () => {
  const error = await rawError(base({ [KEY]: 0 }));
  assert.equal(error instanceof TypeError, true, `${KEY} 的扁平拼写必须当场拒`);
  assert.match(
    error.message,
    new RegExp(`^unknown runToolLoop option: "${KEY}"`, "u"),
    `${KEY}：文案必须点名这个名字，实得：${error.message}`,
  );
  // #229：家（`config.run.maxTokenContinuations`）已随叶子一起删 ⇒ 文案不许再把宿主指向它。
  assert.doesNotMatch(
    error.message,
    new RegExp(`its canonical home is config\\.run\\.${KEY}`, "u"),
    `${KEY}：家已经不存在 ⇒ 指过去就是给宿主一条死路，实得：${error.message}`,
  );
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes(KEY), false, `${KEY} 不许还在白名单`);
});

// ================================================================ G. 闸口二

test(`G1 闸口二矩阵（${KEY}）：#229 之后两个合法形状的规位侧也是 exit 1（未知叶子），扁平侧仍是名称闸口`, async () => {
  assert.ok(LEGAL_SHAPES.length >= 2, `${KEY} 至少要抽查 2 格合法形状`);
  for (const value of LEGAL_SHAPES) {
    const label = `${KEY}=${JSON.stringify(value)}`;
    const nestedError = await rawError(base({
      config: { input: { initialUserMessage: "go" }, run: { [KEY]: value } },
    }));
    const flatError = await rawError(base({ [KEY]: value }));
    // 规位侧从 exit 0 翻成 exit 1：**可达性随叶子一起没了**，且理由必须是「未知叶子」（不是静默忽略）。
    assert.ok(nestedError instanceof TypeError, `${label}：规位侧必须抛（叶子已退役）`);
    assert.match(
      nestedError.message,
      new RegExp(`unknown config\\.run option: "${KEY}"`, "u"),
      `${label}：必须判成 config.run 里的未知叶子，实得：${nestedError.message}`,
    );
    assert.equal(await exitCode(base({ [KEY]: value })), 1, `${label}：扁平拼写已退役 ⇒ 必须当场拒`);
    assert.match(flatError.message, /^unknown runToolLoop option:/u, `${label}：扁平侧是名称闸口`);
  }
});

// ================================================================ F. 函数值

test(`F1 规位里给函数值（${KEY}）：#229 后名称闸口先响 ⇒ 判词是「未知叶子」；那两句话搬到来册叶子继续钉`, async () => {
  const error = await rawError(base({
    config: { input: { initialUserMessage: "go" }, run: { [KEY]: () => 1 } },
  }));
  assert.equal(error instanceof TypeError, true, "规位侧必须抛");
  assert.match(error.message, new RegExp(`unknown config\\.run option: "${KEY}"`, "u"),
    `#229 之后这一格先撞名称闸口，实得：${error.message}`);
  assert.doesNotMatch(error.message, new RegExp(`^config\\.run\\.${KEY} is not accepted`, "u"),
    "旧的「值闸口 + 两句话」判词的前提（那枚叶子）已退役 ⇒ 不许再从这里出来");
  // 「规位只装数据 + 引擎从没调用过它」这两句话本身**没退役**：拿同组在册叶子 `completion` 继续钉
  // （与 a11 F1 同一条闸口、同一句话），否则这条判词整段空转。
  const live = await rawError({
    provider: createFakeProvider(DONE),
    executeTool: async () => "ok",
    config: { input: { initialUserMessage: "go", wrapup: false }, run: { completion: () => 1 } },
  });
  assert.match(live.message, /^config\.run\.completion is not accepted/u,
    "在册叶子的函数值判词必须逐字照旧");
  assert.match(live.message, /the config namespace holds data only/u);
  assert.match(live.message, /the engine never calls it, it only forwards the value/u);
});

// ================================================================ R. 读侧不动

test(`R1 展开相不再写回 effectiveOptions.${KEY}（#229：叶子没了 ⇒ 连写回资格都没了，自检仍 []）`, async () => {
  for (const value of LEGAL_SHAPES) {
    // 退役前：`config.run.<KEY>` 会被逐字写回 `effectiveOptions.<KEY>`（读侧不用改的机制证据）。
    // #229 之后翻成反向钉：展开相根本走不到那一步 —— 未知叶子在闸口二就被拦下。
    await assert.rejects(
      () => normalizeRunToolLoopOptions({ config: { run: { [KEY]: value } } }),
      new RegExp(`unknown config\\.run option: "${KEY}"`, "u"),
      `${KEY}=${JSON.stringify(value)}：必须判成未知叶子，而不是收下后再忽略`,
    );
  }
  const { effectiveOptions } = await normalizeRunToolLoopOptions({ config: { run: { maxRounds: 2 } } });
  assert.equal(Object.hasOwn(effectiveOptions, KEY), false,
    "没有任何路径再把这个名字写进 effectiveOptions（引擎读的是自己的默认值）");
  assert.deepEqual(configSchemaSelfCheck(RUN_TOOL_LOOP_OPTION_NAMES), []);
});

test(`R2 行为不变（#229 版）：默认预算 3 ⇒ 三个截断后续写照旧，第四个截断即 continuation_exhausted`, async () => {
  // 退役前这一格靠宿主传 `0` / `1` 数预算；现在预算不可传 ⇒ 判据换成「**默认预算就是 3**」：
  // 三个截断响应之后仍正常收尾（续写没被砍），第四个截断响应立刻 `continuation_exhausted`。
  const trunc = (n) => ({ content: [{ type: "text", text: `partial ${n}` }], stopReason: "max_tokens" });
  const done = { content: [{ type: "text", text: "done" }], stopReason: "end_turn" };

  const within = await runDirect({
    provider: createFakeProvider([trunc(1), trunc(2), trunc(3), done]),
    maxRounds: 4,
    config: { input: { initialUserMessage: "go" } },
    completion: false,
    wrapup: false,
    executeTool: async () => "ok",
  });
  assert.equal(within.termination.reason, "end_turn", "三个截断（= 续写 3 次以内）⇒ 正常收尾");

  const exhausted = await runDirect({
    provider: createFakeProvider([trunc(1), trunc(2), trunc(3), trunc(4), done]),
    maxRounds: 4,
    config: { input: { initialUserMessage: "go" } },
    completion: false,
    wrapup: false,
    executeTool: async () => "ok",
  });
  assert.equal(exhausted.termination.reason, "continuation_exhausted",
    "第四个截断 ⇒ 默认预算 3 用尽（1 首发 + 3 续写，不再多发）");
  assert.equal(exhausted.truncated, true, "用尽必须标成 truncated");
});

// ================================================================ N. 邻接与账目

test("N1 只点一站：本键的值是纯数据，报错里不出现 `capabilities.` 那一站", async () => {
  const error = await rawError(base({ [KEY]: 0 }));
  assert.equal(error.message.includes("capabilities."), false, "拒绝文案不许提到能力站");
});

test("N2 撞名面没动：`maxTokenContinuations` 与 A5 退役的 `maxTokens` 仍是两个名字（#229 只拆了前者的家）", async () => {
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes(KEY), false, "本片退役的是它自己的扁平拼写");
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("maxTokens"), false, "`maxTokens` 由 A5 退役（不许回潮）");
  // #229：本键连家都没了 ⇒ 从「家 = run.maxTokenContinuations」翻成反向钉「无家」；
  // `maxTokens` 的家必须还在 tuning，不许被这单顺手一起拆掉。
  assert.equal(configPathForOption(KEY), undefined, "#229 已删该叶子 ⇒ 不再有嵌套家");
  assert.equal(configPathForOption("maxTokens"), "tuning.maxTokens", "A5 的家不许被改成 run.* 或被删");
  assert.notEqual(configPathForOption(KEY), configPathForOption("maxTokens"), "两个键的家不同物");
  // 行为证据：写 `config.tuning.maxTokens` 照旧合法，写 `config.run.maxTokenContinuations` 是未知叶子。
  const tuning = await rawError(base({ config: { input: { initialUserMessage: "go" }, tuning: { maxTokens: 512 } } }));
  assert.equal(tuning, null, `config.tuning.maxTokens 必须照旧可写，实得：${tuning?.message}`);
  const retired = await rawError(base({ config: { input: { initialUserMessage: "go" }, run: { [KEY]: 3 } } }));
  assert.match(retired.message, new RegExp(`unknown config\\.run option: "${KEY}"`, "u"));
});

test("N3 邻接面没动：`run` 组剩下六个大件一件没动，`maxRounds` / 端口照旧", () => {
  // #498 S3 A15：`cwd` 也退役了扁平写法（家 `config.run.cwd`），所以它从这条循环里移出、
  // 翻成反向钉；其余邻接键的断言一字未动。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("cwd"), false, "A15 已退役 `cwd` 的扁平写法");
  // #498 S3 A16：`stream` 同样退役（家 `config.run.stream`），走同一条「移出循环 + 反向钉」的改法。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("stream"), false, "A16 已退役 `stream` 的扁平写法");
  // #498 S3 A18：`wrapup` 也退役了（家 `config.input.wrapup`），同样从这条循环里移出、翻成反向钉。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("wrapup"), false, "A18 已退役 `wrapup` 的扁平写法");
  // #498 S3 A19：`resume` 也退役了（家 `config.run.resume`），同样从这条循环里移出、翻成反向钉
  // ——与 A15 对 `cwd`、A16 对 `stream`、A18 对 `wrapup` 的改法逐字同形（改而不删）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("resume"), false, "A19 已退役 `resume` 的扁平写法");
  // #498 S3 A20：`runId` 也退役了（家 `config.run.runId`），同样从这条循环里移出、翻成反向钉
  // ——与 A15 对 `cwd`、A16 对 `stream`、A18 对 `wrapup`、A19 对 `resume` 的改法逐字同形（改而不删）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("runId"), false, "A20 已退役 `runId` 的扁平写法");
  // #498 S3 A21：`maxRounds` 也退役了（家 `config.run.maxRounds`），同样从这条循环里移出、
  // 翻成反向钉——与上面五条逐字同形（改而不删）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("maxRounds"), false, "A21 已退役 `maxRounds` 的扁平写法");
  // #498 S3 A23b：`completion` 也退役了（家 `config.run.completion`），同样从这条循环里移出、
  // 翻成反向钉——与上面各条逐字同形（改而不删）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("completion"), false, "A23b 已退役 `completion` 的扁平写法");
  // #530：`reflection` 也退役了扁平写法（家 `config.run.reflection`），所以这一格从
  // 「邻接面没动」翻成反向钉——与 A15 对 `cwd`、A16 对 `stream`、A18 对 `wrapup`、A19 对
  // `resume`、A20 对 `runId`、A21 对 `maxRounds`、A23b 对 `completion` 的改法逐字同形（改而不删）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("reflection"), false, "#530 已退役 `reflection` 的扁平写法");
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("store"), true, "`store` 是永久顶层面，不许动");
});

test("N4 #229 删扁平键**也**删了叶子：`maxTokenContinuations` 已不在 `config.run` 的 schema 里", () => {
  // 本片当年钉的是「删的是顶层拼写，叶子还在 `config.run`」。issue #229 把这句话的前提改了：
  // 那枚叶子本身就是误暴露的旋钮 ⇒ 同一行 schema 被删。所以这一格**翻成反向钉**（改而不删）：
  // 叶子不许回来，邻居叶子一个不许少 —— 后者防「删错组 / 删多」这种反向变异。
  assert.equal(CONFIG_NAMESPACE_SCHEMA.run.includes(KEY), false,
    `${KEY} 必须已离开 schema.run（叶子还在 = 旋钮还在 = #229 被回滚）`);
  assert.equal(configPathForOption(KEY), undefined, `${KEY} 不许还有嵌套家`);
  // issue #1250 又摘掉了一件（半截正文的间隔落盘旋钮）⇒ 它从「邻居叶子」名单里移出，
  // 与 `maxTokenContinuations` 同形（叶子没了 = 反向钉，不是邻居）。
  for (const kept of ["maxRounds", "stallDetection", "completion", "replayPolicy", "invalidArguments",
    "persistence", "outputHygiene", "resume", "stream", "reflection", "recall",
    "runId", "cwd", "parentRunId"]) {
    assert.equal(CONFIG_NAMESPACE_SCHEMA.run.includes(kept), true, `${kept} 必须仍是 config.run 的叶子`);
  }
});

test("N5 账目派生化（#229 版）：退役叶子既不在配置面也不在孤儿叶子里，恒等式仍闭合（不手抄条数）", () => {
  const leaves = Object.values(CONFIG_NAMESPACE_SCHEMA).flat();
  const configPlane = RUN_TOOL_LOOP_OPTION_NAMES.filter((name) => configPathForOption(name) !== undefined);
  const orphanLeaves = leaves.filter((leaf) => !RUN_TOOL_LOOP_OPTION_NAMES.includes(leaf));
  assert.equal(configPlane.includes(KEY), false, `${KEY} 已退役 ⇒ 不在配置面顶层键里`);
  // 退役前这里是两条正向钉（「仍有叶子 ⇒ 必是孤儿」）。#229 删了叶子 ⇒ 翻成反向钉：它既不是配置面
  // 键，也不再是「失去顶层键的孤儿叶子」——从配置面上彻底消失了。恒等式仍闭合：两侧同时少一个。
  assert.equal(configPathForOption(KEY), undefined, `${KEY} 不再有家`);
  assert.equal(orphanLeaves.includes(KEY), false, `${KEY} 已离开 schema ⇒ 不许再被算成孤儿叶子`);
  assert.equal(configPlane.length + orphanLeaves.length, leaves.length,
    "配置面顶层键 + 孤儿叶子必须等于叶子总数（删叶子不破坏这条恒等式）");
});

test("N6 夹具不再替 `maxTokenContinuations` 搬拼写：#229 后它不是可翻译的键（在册键照旧搬）", () => {
  // 退役前：夹具把这个扁平键搬进 `config.run`（A12 的单点翻译夹具收整个 run 组）。
  // #229 之后这个名字两种拼写都被拒 ⇒ 夹具若还搬它，就等于替宿主把「未知叶子」伪装成夹具的错。
  const passed = withSeed({ [KEY]: 0, seed: "go" });
  assert.equal(Object.hasOwn(passed.config?.run ?? {}, KEY), false,
    "夹具不许再把值搬进 config.run（那里它会被闸口二判成未知叶子）");
  assert.equal(passed.config.input.initialUserMessage, "go", "种子照旧进 config.input");
  // 夹具不静默吞键：扁平键原样留在参数里 ⇒ 真跑时由引擎名称闸口点名（不是夹具替引擎做主）。
  assert.equal(Object.hasOwn(passed, KEY), true, "夹具只是不再翻译，不是静默删键");
  // 同表里仍在册的 run 组键照旧被搬 —— 这条翻译点本身没坏。
  const neighbor = withSeed({ maxRounds: 3, seed: "go" });
  assert.equal(neighbor.config.run.maxRounds, 3, "在册键的翻译必须照旧");
  assert.equal(Object.hasOwn(neighbor, "maxRounds"), false, "在册键搬完必须摘掉扁平键");
});
