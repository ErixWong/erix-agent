// issue #498（S3）—— `run` 组的**小四件（A11 段）**：`invalidArguments` / `replayPolicy` /
// `writeToolNames` / `writeToolPathKeys` 删掉顶层扁平写法，规范之家是 `config.run.*`。
//
// 工单的判据是「先量后动」：逐键只删白名单一项 → 跑全量、数红格。基点树上实测
// **invalidArguments 4 / replayPolicy 9 / writeToolNames 6 / writeToolPathKeys 5**（和 24，
// 四键同删 14 ⇒ 重叠 10），全部远低于「单键 > ~150 格红 ⇒ 先落 #521 式夹具级翻译点」的阈值
// ⇒ 本片**没有**翻译点，直接删键（写侧改拼写：src/bin/examples/test 的写点逐处搬进 `config.run`）。
//
// 闸口二（可达性对照，本仓每片常设）：`tools`（#527）与 `session`（#531）都是在这一步拦下静默
// 收窄的，所以本片对**每个键的每个合法取值形状**各造一例，拿 `runToolLoop` 真入口跑
// 「扁平 vs 规位」并比退出码：
//
//   | 键                   | 合法形状                        | 扁平 | 规位 |
//   | -------------------- | ------------------------------- | ---- | ---- |
//   | `invalidArguments`   | `"reject"` / `"execute"`        | 0/0  | 0/0  |
//   | `replayPolicy`       | `"always-replay"` / `"per-tool-declaration"` | 0/0 | 0/0 |
//   | `writeToolNames`     | `["work"]` / `[]`               | 0/0  | 0/0  |
//   | `writeToolPathKeys`  | `["path","file_path"]` / `[]`   | 0/0  | 0/0  |
//
// 八格全 PARITY ⇒ 四键都是「数据形状」的键（两个枚举标量 + 两个字符串数组），没有混装壳，
// 没有退回。唯一的差异出现在**非法形状**上：数组里夹函数元素时扁平侧被静默过滤
// （`normalizeToolNameSet` 只留字符串）、规位侧当场拒（`config` 只装数据）——这与 A8 为
// `metadata.*` 钉下的「函数值被拒」是同一条既定收窄，不是丢能力（引擎从不调用那些元素），
// 所以它被钉成 as-is（F2），不是退回理由。
//
// 本文件钉的是七件事（全部派生，不手抄键数/组名）：
//
//   P. 旧名反向拒绝钉：顶层再写这四个名字 ⇒ 当场拒，文案**逐字**指向新家（`assert.equal`）。
//   P2. 新家写回：`config.run.<key>` 展开后逐字写回 `effectiveOptions.<key>`——「删的是顶层
//      拼写，不是叶子」的机制证据；`configSchemaSelfCheck(...) === []`。
//   G. **闸口二矩阵**：上表八格逐格真跑，两侧都必须 exit 0（形状可达性不是叙述）。
//   F. **函数差异 as-is**：规位里给函数值必须直说两件事（`config` 只装数据 **且** 引擎从没
//       调用过它）；数组夹函数那一格的差异逐字钉住。
//   R. **读侧不动**：四个值用真 run 证明照旧到达 resume 重放分支 / 引数裁决 / judge 的
//       写工具集与路径键优先级。
//   N. **撞名与邻接**：`writeToolNames` / `writeToolPathKeys` 在 judge 侧是**读侧**（不动）；
//       `replayPolicy` 与 `session.resume` 的既有裁决不混（#531 的闭门钉子原样保留）；
//       `maxTokenContinuations`（`run` 组）与已退役的 `maxTokens`（`tuning` 组）不同物。
//   A. **账目派生化**：四向闭合 + 「配置面少了几个」由符号派生，且 `test/` 里不许手抄白名单条数。
//
// 零真实 LLM（fake provider）、不写盘、不碰真实 `~/.erix`。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  CAPABILITY_OPTION_NAMES,
  CONFIG_NAMESPACE_SCHEMA,
  CONFIG_SURFACE_OPTION_NAMES,
  TOP_LEVEL_SURFACE_OPTION_NAMES,
  configPathForOption,
  configPlaneOptionNames,
  configSchemaSelfCheck,
  optionHomeBuckets,
} from "../src/loop/config-namespace.js";
import {
  RUN_TOOL_LOOP_OPTION_NAMES,
  normalizeRunToolLoopOptions,
  optionSuggestion,
} from "../src/loop/option-normalization.js";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { capabilityDestinationsForShell } from "../src/loop/capabilities-namespace.js";
import { DEFAULT_WRITE_TOOL_NAMES, rawWritePath } from "../src/reflection/judge.js";
import { runDirect, directError } from "./helpers/run-direct.js";

// ================================================================ 夹具

const DONE = [{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }];

function createFakeProvider(script) {
  const requests = [];
  const queue = [...script];
  return {
    requests,
    chat: async (request) => {
      requests.push(request);
      return queue.length > 1 ? queue.shift() : queue[0];
    },
  };
}

/**
 * #498 S3 A11 退役**扁平拼写**、但叶子仍在 `config.run` 的两个键 → 家 + 一个合法取值。
 * **表只在这里出现一次**；拒绝钉、写回钉、闸口二矩阵全部从它派生。
 *
 * ⚠ issue #229 把这张表从四行删到两行：`writeToolNames` / `writeToolPathKeys` 退役的不是拼写而是
 * **叶子本身**（引擎内部默认值被误暴露成宿主旋钮），于是它们不再是「有家的旧拼写」，而是
 * 「无家可归的名字」——它们改由下面的 `GONE_229` 派生。
 */
const RETIRED = [
  { key: "invalidArguments", home: "run.invalidArguments", value: "execute" },
  { key: "replayPolicy", home: "run.replayPolicy", value: "per-tool-declaration" },
];

/**
 * issue #229 **连叶子一起**退役的三个名字：`config.run.<name>` 不再是可写的键，两种拼写都被名称
 * 闸口拒，文案也不再指向任何家。内部默认值一字未动（`DEFAULT_WRITE_TOOL_NAMES` = `["writeFile",
 * "edit"]`、路径键 `["path","file_path"]`、续写预算 `3`），其**可观测行为**由
 * `test/loop-run-knobs-retired-261129.test.js` 的 B1–B3 钉；本文件只钉「这个名字现在是未知叶子」。
 */
const GONE_229 = [
  { key: "writeToolNames", value: ["work"] },
  { key: "writeToolPathKeys", value: ["path", "file_path"] },
  { key: "maxTokenContinuations", value: 3 },
];

/**
 * 闸口二的对照样本：**在册两键**的每一个合法取值形状各一条（两个枚举各两档）。
 * ⚠ #229 删掉了原来那四条（`writeToolNames` / `writeToolPathKeys` 的非空与空数组）——它们的
 * 规位写法随叶子一起没了，可达性判据翻成「规位侧现在必须 exit 1」，见 G1 后半段。
 */
const SHAPES = [
  { key: "invalidArguments", value: "reject" },
  { key: "invalidArguments", value: "execute" },
  { key: "replayPolicy", value: "always-replay" },
  { key: "replayPolicy", value: "per-tool-declaration" },
];

/** `run` 组里**仍是顶层扁平选项**的叶子（派生；本片收口后应为空）。 */
const STILL_FLAT_RUN = CONFIG_NAMESPACE_SCHEMA.run
  .filter((leaf) => RUN_TOOL_LOOP_OPTION_NAMES.includes(leaf));

/** 退役的 `run` 叶子（派生：schema 里有、白名单里没有）。与 `RETIRED` 的键集必须逐字相等。 */
const RETIRED_RUN = CONFIG_NAMESPACE_SCHEMA.run
  .filter((leaf) => !RUN_TOOL_LOOP_OPTION_NAMES.includes(leaf));

/** 直连路线的最小合法 run（一次 end_turn 就结束）。 */
function minimalRun(extra = {}) {
  // #498 S3 A18: `wrapup` 退役扁平写法（家 `config.input.wrapup`），所以这里不再有那个扁平键。
  // 容器**合并**进去（`...extra` 里的 `config` 不许把它整体盖掉）。
  return {
    provider: createFakeProvider(DONE),
    executeTool: async () => "ok",
    seed: "go",
    completion: false,
    ...extra,
    config: { ...extra.config, input: { wrapup: false, ...extra.config?.input } },
  };
}

/** 真入口跑一次，只回退出码（闸口二的判据就是它）。 */
async function exitCode(options) {
  return runToolLoop(options).then(
    (result) => ({ code: 0, reason: result?.termination?.reason }),
    (error) => ({ code: 1, message: error.message }),
  );
}

// ================================================================ P. 旧名反向拒绝钉（逐字）

test("P1 在册两键逐字指向新家；#229 退役三名逐字是「未知叶子」且不再指向任何家（零建议）", async () => {
  for (const { key, home } of RETIRED) {
    assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes(key), false, `${key} 必须已离开白名单`);
    assert.equal(configPathForOption(key), home, `${key} 的规位必须是 ${home}`);
    assert.equal(optionSuggestion(key), undefined, `${key} 已不在候选池 ⇒ 不许给出任何建议`);
    const error = await directError({ [key]: 1 });
    assert.equal(error instanceof TypeError, true);
    assert.equal(
      error.message,
      `unknown runToolLoop option: ${JSON.stringify(key)} (its canonical home is config.${home};`
        + " the flat spelling is rejected)",
      `${key}：文案必须逐字点名新家（少一个 config.run. 宿主就没了路标）`,
    );
  }
  // #229：这三个名字**连家都没了** ⇒ 扁平侧仍是名称闸口，但文案不许再把宿主指向不存在的叶子。
  for (const { key } of GONE_229) {
    assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes(key), false, `${key} 必须已离开白名单`);
    assert.equal(configPathForOption(key), undefined, `${key} 的家已随叶子一起消失`);
    assert.equal(optionSuggestion(key), undefined, `${key} 已不在候选池 ⇒ 不许给出任何建议`);
    const error = await directError({ [key]: 1 });
    assert.equal(error instanceof TypeError, true, `${key}：扁平侧必须抛 TypeError，不是静默忽略`);
    assert.match(
      error.message,
      new RegExp(`^unknown runToolLoop option: "${key}"`, "u"),
      `${key}：文案必须点名这个被退役的名字，实得：${error.message}`,
    );
    assert.doesNotMatch(
      error.message,
      new RegExp(`its canonical home is config\\.run\\.${key}`, "u"),
      `${key}：家已被删 ⇒ 文案不许再指向 config.run.${key}`,
    );
  }
});

test("P2 新家写回：config.run.<key> 展开后逐字写回 effectiveOptions.<key>，自检仍 []（#229 三名连写回资格都没了）", async () => {
  for (const { key } of RETIRED) {
    assert.equal(RETIRED_RUN.includes(key), true, `${key} 必须出现在「已退役叶子」派生集合里`);
    assert.deepEqual(configSchemaSelfCheck(RUN_TOOL_LOOP_OPTION_NAMES), [], "四向自检必须仍 []");
    const { effectiveOptions } = await normalizeRunToolLoopOptions({
      config: { run: { [key]: RETIRED.find((row) => row.key === key).value } },
    });
    assert.deepEqual(
      effectiveOptions[key],
      RETIRED.find((row) => row.key === key).value,
      `${key}：展开相必须逐字写回 effectiveOptions.${key}（这就是读侧不用改的机制本身）`,
    );
    assert.equal(Object.hasOwn(effectiveOptions, "config"), false, "config 容器展开后必须消失");
  }
  // 写回之后引擎真的能跑起来（不是「对象里有个键」而已）。
  for (const { key, value } of RETIRED) {
    const result = await runDirect(minimalRun({ config: { run: { [key]: value } } }));
    assert.equal(result.termination.reason, "end_turn", `${key}：新家写法必须能真跑起来`);
  }
  // #229：退役三名**不再出现在派生的「已退役叶子」集合里**（schema 那一行被删掉，不是搬走），
  // 写进 `config.run` 直接是未知叶子 ⇒ 根本走不到「写回 effectiveOptions」那一步。
  for (const { key, value } of GONE_229) {
    assert.equal(RETIRED_RUN.includes(key), false, `${key} 已不是 run 组叶子 ⇒ 不在派生退役集合里`);
    const error = await directError(minimalRun({ config: { run: { [key]: value } } }));
    assert.match(
      error.message,
      new RegExp(`unknown config\\.run option: "${key}"`, "u"),
      `${key}：规位写法必须是「未知叶子」，实得：${error?.message}`,
    );
  }
});

test("P3 在册叶子仍在 schema 里：config.run.<key> 被接受；#229 退役三名已从 accepted 名单消失", async () => {
  for (const { key } of RETIRED) {
    assert.equal(CONFIG_NAMESPACE_SCHEMA.run.includes(key), true, `${key} 叶子必须仍在 schema 里`);
    assert.equal(configPathForOption(key), `run.${key}`);
  }
  // 拼错叶子 ⇒ 接受名单里在册叶子都在（这就是「叶子没被删」的机器证据）。
  const typo = await directError(minimalRun({ config: { run: { invaldArguments: "execute" } } }));
  assert.match(typo.message, /^unknown config\.run option: "invaldArguments" \(accepted:/u);
  for (const { key } of RETIRED) {
    assert.match(typo.message, new RegExp(`\\b${key}\\b`, "u"), `接受名单里必须列出 ${key}`);
  }
  // #229 的反向钉：退役三名**不许**再出现在 accepted 名单里（出现就说明叶子被加回去了）。
  for (const { key } of GONE_229) {
    assert.equal(CONFIG_NAMESPACE_SCHEMA.run.includes(key), false, `${key} 必须已离开 schema.run`);
    assert.equal(configPathForOption(key), undefined, `${key} 不再有嵌套家`);
    assert.doesNotMatch(
      typo.message,
      new RegExp(`accepted:[^)]*\\b${key}\\b`, "u"),
      `${key} 已退役 ⇒ 不许再出现在 run 组的 accepted 名单里`,
    );
  }
});

// ================================================================ G. 闸口二矩阵（扁平 vs 规位）

test("G1 在册四格合法形状：规位 exit 0 / 扁平 exit 1；#229 退役三名的规位侧现在是 exit 1（未知叶子）", async () => {
  assert.equal(SHAPES.length, 4, "闸口二的样本数变了 ⇒ 先确认工单要求再改这条断言（#229 删掉四条数组形状）");
  for (const { key, value } of SHAPES) {
    const label = `${key}=${JSON.stringify(value)}`;
    const flat = await exitCode({
      provider: createFakeProvider(DONE),
      executeTool: async () => "ok",
      config: { input: { initialUserMessage: "go", wrapup: false }, run: { completion: false } },
      [key]: value,
    });
    const nested = await exitCode({
      provider: createFakeProvider(DONE),
      executeTool: async () => "ok",
      config: { input: { initialUserMessage: "go", wrapup: false }, run: { completion: false, [key]: value } },
    });
    // 扁平侧此刻**已经**被拒（键退役了）——闸口二在删键**前**跑过，两侧都是 0；删键之后
    // 扁平侧的期望值就是「拒」。这条断言钉的是**规位侧的可达性**（0）与扁平侧的**确定性**
    // （不是静默忽略），两者都必须成立，否则「删键」这件事本身就不可证。
    assert.equal(nested.code, 0, `${label}：规位必须可达（exit 0）——${nested.message ?? ""}`);
    assert.equal(flat.code, 1, `${label}：扁平拼写已退役 ⇒ 必须当场拒（不是静默忽略）`);
    assert.match(flat.message, /^unknown runToolLoop option:/u, `${label}：拒的理由必须是名称闸口`);
  }
  // #229：那四条形状的**规位可达性**随叶子一起消失 ⇒ 期望从 exit 0 翻成 exit 1，且理由必须是
  // 「未知叶子」。这不是能力收窄：内部默认值照旧生效，行为面见 `test/loop-run-knobs-retired-261129.test.js`。
  for (const { key, value } of GONE_229) {
    const nested = await exitCode({
      provider: createFakeProvider(DONE),
      executeTool: async () => "ok",
      config: {
        input: { initialUserMessage: "go", wrapup: false },
        run: { completion: false, [key]: value },
      },
    });
    assert.equal(nested.code, 1, `${key}=${JSON.stringify(value)}：叶子已退役 ⇒ 规位侧必须 exit 1`);
    assert.match(
      nested.message,
      new RegExp(`unknown config\\.run option: "${key}"`, "u"),
      `${key}：必须被闸口二判成「未知叶子」，实得：${nested.message}`,
    );
  }
});

test("G2 闸口二的历史值（删键前两侧都 0）由形状本身保证：在册两键的值都是纯数据（#229 退役三名已不在表上）", async () => {
  // 判据：在册两键的合法取值形状里**没有一个**能装函数成员——两个枚举标量。
  // （#229 之前这里还有两个字符串数组，它们连同叶子本身一起退役了。）
  // 这条断言是「为什么闸口二当时两侧都 exit 0」的机器解释：规位拒的只有函数值，而这些形状
  // 里没有函数。反过来，若哪天有人把其中某个键改成对象壳（可能夹函数），这里会红。
  for (const { key, value } of RETIRED) {
    const paths = [];
    const walk = (item, path) => {
      if (typeof item === "function") paths.push(path);
      else if (item !== null && typeof item === "object") {
        for (const [k, v] of Object.entries(item)) walk(v, `${path}.${k}`);
      }
    };
    walk(value, key);
    assert.deepEqual(paths, [], `${key} 的合法形状里不许有函数成员（有 ⇒ 它就是混装壳，闸口二会分叉）`);
  }
});

// ================================================================ F. 函数差异 as-is（规位侧）

test("F1 规位里给函数值：逐字两句话（只装数据 + 引擎从没调用过它）", async () => {
  for (const { key } of RETIRED) {
    const error = await directError(minimalRun({ config: { run: { [key]: () => 1 } } }));
    assert.equal(error instanceof TypeError, true, `${key}：规位必须拒函数值`);
    assert.match(error.message, new RegExp(`^config\\.run\\.${key} is not accepted`, "u"));
    assert.match(error.message, /the config namespace holds data only/u);
    assert.match(
      error.message,
      /the engine never calls it, it only forwards the value/u,
      `${key}：文案必须说清「没丢能力」（A8 钉住的那句话，本片不许改）`,
    );
  }
});

test("F2 数组夹函数：#229 后 `writeToolNames` 先撞名称闸口 ⇒ 同一条「规位拒函数 + 点名下标」判词搬到来册叶子 `run.completion.signals`", async () => {
  // 这一格原来是闸口二唯一的差异，且落在**非法形状**上（`writeToolNames` / `writeToolPathKeys` 的
  // 文档形状是 `string[]`）：扁平侧靠 `normalizeToolNameSet` 静默滤掉非字符串元素，规位侧按
  // 「config 只装数据」当场拒（A8 为 `metadata.*` 钉下的同一条收窄）。
  // **#229 把这两枚叶子删了** ⇒ 规位侧现在连「值闸口」都到不了（名称闸口先响，判词换成「未知叶子」，
  // 那条点名下标的 as-is 判词随叶子一起消失）。判据不换靶子就空转，所以同一条不变量搬到**仍在册**
  // 的数组成员 `config.run.completion.signals` 上继续钉：形状不同、闸口同一条、文案逐字同形。
  const marker = () => "not-a-tool-name";
  const flat = await exitCode({
    provider: createFakeProvider(DONE),
    executeTool: async () => "ok",
    config: { input: { initialUserMessage: "go" } },
    completion: false,
    wrapup: false,
    writeToolNames: ["work", marker],
  });
  assert.equal(flat.code, 1, "扁平拼写已退役 ⇒ 这一格现在也是名称闸口（不再是静默过滤）");
  const nestedRetired = await directError(minimalRun({
    config: { run: { writeToolNames: ["work", marker] } },
  }));
  assert.equal(nestedRetired instanceof TypeError, true, "退役名字的规位侧必须抛");
  assert.match(nestedRetired.message, /^unknown config\.run option: "writeToolNames"/u,
    "#229 之后名称闸口先响 ⇒ 不再是值闸口的下标判词");
  assert.doesNotMatch(nestedRetired.message, /writeToolNames\[1\] is not accepted/u,
    "旧的「点名下标」判词的前提（那枚叶子）已退役");

  // 同一条收窄现在钉在册叶子上：数组里夹函数 ⇒ 规位侧拒，且路径**点名下标**。
  // ⚠ 不走 `minimalRun`：它带扁平 `completion: false`，夹具会把那个键搬进 `config.run` 并**盖掉**
  //   这里给的 `completion` 壳（规位赢扁平的同一条优先级），判据就打在错的键上。
  const nested = await directError({
    provider: createFakeProvider(DONE),
    executeTool: async () => "ok",
    config: {
      input: { initialUserMessage: "go", wrapup: false },
      run: { completion: { signals: ["work", marker] } },
    },
  });
  assert.equal(nested instanceof TypeError, true, "规位侧必须拒数组里的函数元素");
  assert.match(nested.message, /^config\.run\.completion\.signals\[1\] is not accepted/u, "路径必须点名下标");
  assert.match(nested.message, /the config namespace holds data only/u);
  assert.match(nested.message, /the config subtree must survive a JSON round-trip unchanged/u,
    "数组元素那一格的判词（与 F1 的整值函数格不同形，与退役前逐字一致）");
});

// ================================================================ R. 读侧不动（真 run）

test("R1 invalidArguments 仍决定「引数写坏要不要执行」：execute 档照旧执行", async () => {
  const executed = [];
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "c1", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "ok" }], stopReason: "end_turn" },
  ]);
  await runDirect({
    provider,
    seed: "go",
    tools: [{ name: "work", description: "d", inputSchema: { type: "object", properties: {} } }],
    executeTool: async (call) => {
      executed.push(call.input);
      return "ok";
    },
    maxRounds: 2,
    completion: false,
    wrapup: false,
    config: { run: { invalidArguments: "execute" } },
  });
  assert.equal(executed.length, 1, "`execute` 档照旧执行工具（裁决读的是展开后的 effectiveOptions）");
});

test("R2 replayPolicy 仍决定 resume 重放：per-tool-declaration 档把 unsafe 调用改写成 interrupted", async () => {
  // 读侧证据走「只跑一次、只看配置是否到达分支」的轻量形态：`run-snapshot-executor` 读的是
  // `ctx.replayPolicy`（由展开后的 `effectiveOptions.replayPolicy` 注入）。这里钉的是**值到达**
  // 与**非法值仍被拒**两件事；完整重放行为由 `test/loop-resume.test.js` 继续钉（本片改的是它的
  // 写侧拼写，不是判据）。
  const rejected = await directError(minimalRun({ config: { run: { replayPolicy: "sometimes" } } }));
  assert.match(
    rejected.message,
    /^replayPolicy must be "always-replay" or "per-tool-declaration"$/u,
    "非法值必须仍由引擎的语义相拒（不是名称闸口）⇒ 值真的到达了读侧",
  );
  const { effectiveOptions } = await normalizeRunToolLoopOptions({
    config: { run: { replayPolicy: "per-tool-declaration" } },
  });
  assert.equal(effectiveOptions.replayPolicy, "per-tool-declaration");
});

// 【#229 退役该叶子 ⇒ 这一格的前提消失，已删】
// 本格钉的是「宿主显式传 `writeToolNames` ⇒ **整体替换**默认写工具集（edit 不再算写工具）」。
// 叶子退役后宿主没有替换入口（`writeToolNames` 两种拼写都被闸口判成未知叶子），「替换 vs 合并」
// 这个区分本身不存在了。默认集仍认 `writeFile` / `edit` 的可观测行为由
// `test/loop-run-knobs-retired-261129.test.js` 的 B1/B2 与 `test/judge.test.js` 的默认集格兜住；
// 「这个名字现在是未知叶子」由本文件 P1/P2/P3/G1 与那条闸口格的 R1–R3 共同钉住。

test("R4 默认路径键优先级：`path` 排在 `file_path` 之前 ⇒ judge 摘要只取第一个非空字符串（#229 后默认值不可配）", async () => {
  // #229 退役了 `writeToolPathKeys` 叶子：宿主不能再排优先级，但**默认顺序本身**仍是活行为
  // （引擎内部 `["path","file_path"]`）。所以这一格从「宿主排的顺序被照用」改写成「默认顺序被
  // 照用」：同一个 `writeFile` 同时给两个键，judge 必须取 `path` 那一个，且不许把 `file_path` 也
  // 当成一次写入——读侧（`resolvePathKey` 按序取第一个非空字符串）一字未改。
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "w1", name: "writeFile", input: { path: "picked.txt", file_path: "fallback.txt" } }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    { content: [{ type: "text", text: JSON.stringify({ done: true, confidence: 1, reason: "done", evidence: "written" }) }], stopReason: "end_turn" },
  ]);
  await runDirect({
    provider,
    seed: "write one file",
    executeTool: async () => "written",
    maxRounds: 2,
    completion: false,
    wrapup: false,
    reflection: { enabled: true, judgeIntercept: false, maxExtensions: 0, judge: { provider: judge } },
  });
  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /picked\.txt\(R1\)/u, "默认路径键的第一位 `path` 必须被摘要取到");
  assert.doesNotMatch(prompt, /fallback\.txt\(R1\)/u,
    "按序取**第一个**非空字符串 ⇒ 第二个键不许再算一次写入（读侧未改）");
});

// ================================================================ N. 撞名与邻接（每个名字只碰一张面）

test("N1 四个名字都不是混装壳：文案只点一站（对照 `context` 证明两站机制仍咬得住）", async () => {
  for (const { key } of RETIRED) {
    assert.deepEqual(capabilityDestinationsForShell(key), [], `${key} 没有行为成员 ⇒ 不许有第二站`);
    const error = await directError({ [key]: 1 });
    assert.equal(error.message.includes("capabilities."), false, `${key} 的文案里不许出现 capabilities.* 提示`);
  }
  // 对照组：`context` 是混装壳（数据 + 函数）⇒ 两站同时点名。证明「只点一站」是派生结果，
  // 不是把提示整段删掉也能绿。
  assert.notDeepEqual(capabilityDestinationsForShell("context"), []);
  const control = await directError({ context: {} });
  assert.match(control.message, /this shell holds both data and functions/u);
  assert.match(control.message, /capabilities\.hooks\./u);
});

test("N2 `replayPolicy` 与 `session.resume` 是两张面：#531 的裁决原样保留（本片不碰）", async () => {
  // `session` 仍是第三站成员（顶层家），`config.metadata.session` 仍是闭门——本片只做 `run` 组的
  // 四个写侧拼写，不许把那条裁决的钉子顺手改掉。
  assert.equal(TOP_LEVEL_SURFACE_OPTION_NAMES.includes("session"), true, "`session` 必须仍是第三站成员");
  assert.equal(configPathForOption("session"), undefined, "`session` 不许有任何嵌套家（#531）");
  const closed = await directError(minimalRun({ config: { metadata: { session: { id: "a11" } } } }));
  // #551：闭门本身不变，只把判词换成「点名载荷的家」（`config.folding.context.session`）。
  assert.match(closed.message, /^config\.metadata\.session: /u, "#531 的闭门钉子原样保留（#551 只换判词）");
  assert.match(closed.message, /config\.folding\.context\.session/u, "判词必须点名载荷的家");
  // 而 `replayPolicy` 的规位与 `session` 各住一处。`resume` 当时仍是**扁平合法**键（本片没动它）——
  // #498 S3 A19 把它退役了（家 `config.run.resume`），所以那条 as-is 钉**翻成反向钉**（改而不删：
  // 同一个符号、同一个闸口，只把方向翻过来），与 A15/A16 对 `cwd` / `stream` 的改法逐字同形。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("resume"), false, "A19 已退役 `resume` 的扁平写法");
  assert.equal(configPathForOption("replayPolicy"), "run.replayPolicy", "`replayPolicy` 的家是 config.run");
});

test("N3 `writeToolNames` / `writeToolPathKeys` 在 judge 侧是**读侧**：#229 后值不再由宿主提供，默认值照旧喂进同一条读侧", async () => {
  // 原本的判据是「展开相把宿主给的两个值写回 effectiveOptions ⇒ judge 的读侧一行未改」。
  // #229 之后**没有宿主值**了：那两个键连 `config.run` 都进不去（未知叶子 ⇒ 展开相不会被调用），
  // 读侧的输入换成引擎内部默认值。所以这一格改写成两件事：
  //   ① 那两个键不再被展开相写回（写 `config.run.<name>` 直接抛）；
  //   ② judge 的公开入口 `rawWritePath` 收默认值时行为逐字不变（默认写工具集 + 默认路径键优先级）。
  for (const { key, value } of GONE_229) {
    await assert.rejects(
      () => normalizeRunToolLoopOptions({ config: { run: { [key]: value } } }),
      new RegExp(`unknown config\\.run option: "${key}"`, "u"),
      `${key} 已退役 ⇒ 不再有「展开相写回 effectiveOptions.${key}」这一步`,
    );
  }
  // `rawWritePath` 的入参形状是 `{ writeToolNames: Set, writeToolPathKeys: string[] }`——那是
  // `resolveWriteOptions` 的产物（引擎内部），不是宿主拼写；这里按引擎实际喂的形状调它。
  const engineReadSide = {
    writeToolNames: new Set(DEFAULT_WRITE_TOOL_NAMES),
    writeToolPathKeys: ["path", "file_path"],
  };
  assert.equal(rawWritePath("writeFile", { path: "a.txt" }, engineReadSide), "a.txt",
    "默认写工具集 + 默认第一个路径键：judge 读侧仍认 `writeFile` / `path`");
  assert.equal(rawWritePath("edit", { file_path: "b.txt" }, engineReadSide), "b.txt",
    "默认第二个路径键 `file_path` 仍被取到（读侧一行未改）");
  assert.equal(rawWritePath("fs_write", { path: "c.txt" }, engineReadSide), undefined,
    "默认集外的工具名不算写工具 ⇒ 默认值就是宿主能得到的全部（旋钮已退役）");
});

test("N4 `maxTokenContinuations` 与已退役的 `maxTokens`（tuning 组）仍是两个不同的名字（#229：前者连家都没了）", async () => {
  // #498 S3 A14 退了 `maxTokenContinuations` 的扁平拼写（当时家还在 `config.run`）；
  // **#229 把那个家也拆了** ⇒ 第一条从「规位是 run.maxTokenContinuations」翻成反向钉「无家」，
  // 而 `maxTokens`（A5 退役扁平拼写，家 `config.tuning.maxTokens`）不受影响 —— 两个词仍然是两回事，
  // 谁也没被顺手并成同一个键。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("maxTokenContinuations"), false);
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("maxTokens"), false, "`maxTokens` 由 A5 退役");
  assert.equal(configPathForOption("maxTokenContinuations"), undefined,
    "#229：这个叶子已退役 ⇒ 不再有嵌套家");
  assert.equal(configPathForOption("maxTokens"), "tuning.maxTokens",
    "`maxTokens` 的家必须还在 tuning（本单没碰 tuning 组）");
  assert.notEqual(configPathForOption("maxTokenContinuations"), configPathForOption("maxTokens"));
  // 撞名面也没动：写 `config.tuning.maxTokens` 仍合法，写 `config.run.maxTokenContinuations` 是未知叶子。
  const tuningOk = await directError(minimalRun({ config: { tuning: { maxTokens: 512 } } }));
  assert.equal(tuningOk, null, `config.tuning.maxTokens 必须照旧可写，实得：${tuningOk?.message}`);
  const gone = await directError(minimalRun({ config: { run: { maxTokenContinuations: 3 } } }));
  assert.match(gone.message, /unknown config\.run option: "maxTokenContinuations"/u);
});

// ================================================================ A. 账目派生化

test("A1 四向闭合 + 配置面差额是派生差值（不手抄 43 / 17 / 13 这类条数）", () => {
  const { configPlane, capability, topLevelSurface, containers } = optionHomeBuckets(RUN_TOOL_LOOP_OPTION_NAMES);
  const partition = [...configPlane, ...capability, ...topLevelSurface, ...containers];
  assert.equal(new Set(partition).size, partition.length, "四个面两两不相交");
  assert.deepEqual([...partition].sort(), [...RUN_TOOL_LOOP_OPTION_NAMES].sort(), "四向之和逐键等于白名单");
  // 配置面 = 配置面名单 − 已退役扁平键（两边都从符号派生，「少了几个」不用手抄）。
  const retiredFlatKeys = CONFIG_SURFACE_OPTION_NAMES.filter((name) => !RUN_TOOL_LOOP_OPTION_NAMES.includes(name));
  assert.equal(
    configPlane.length + retiredFlatKeys.length,
    CONFIG_SURFACE_OPTION_NAMES.length,
    "配置面 = 配置面名单 − 已退役扁平键",
  );
  assert.deepEqual(configPlane, configPlaneOptionNames(RUN_TOOL_LOOP_OPTION_NAMES));
  // 本片只动配置面：能力面与第三站的成员集一字未改（派生，不手抄条数）。
  assert.deepEqual(
    capability,
    CAPABILITY_OPTION_NAMES.filter((name) => RUN_TOOL_LOOP_OPTION_NAMES.includes(name)
      && !TOP_LEVEL_SURFACE_OPTION_NAMES.includes(name)),
    "能力面成员集必须仍是派生结果（本片没动它）",
  );
  assert.deepEqual(
    topLevelSurface,
    TOP_LEVEL_SURFACE_OPTION_NAMES.filter((name) => RUN_TOOL_LOOP_OPTION_NAMES.includes(name)),
    "第三站成员集必须仍是派生结果（本片没动它）",
  );
  assert.equal(containers.length, 2);
  assert.deepEqual(configSchemaSelfCheck(RUN_TOOL_LOOP_OPTION_NAMES), []);
});

test("A2 `run` 组**没有**整组收口：四个退役叶子被派生认出，其余扁平孪生照旧", () => {
  // ⚠ 本片只退小四件，`run` 组的 `maxRounds` / `completion` / `reflection` … 仍是**扁平合法**键。
  // 所以这里不写「STILL_FLAT_RUN === []」——那会把「组收口」这个未发生的事写成事实。
  // ⚠ #498 S3 A12 起这条断言改成**子集**：本片退的四件必须都在派生集合里（删了键却漏登记 ⇒ 红），
  // 但后续切片会继续退 `run` 组的其它叶子（A12 退的是 `partialPersistence` 那一批），所以
  // 「派生集合 === 本片四件」这个等式只在 A11 落地那一刻成立，不是永久事实。
  const retiredRun = [...RETIRED_RUN].sort();
  for (const { key } of RETIRED) {
    assert.equal(retiredRun.includes(key), true, `${key} 必须出现在派生退役集合里（漏登记 ⇒ 这里红）`);
  }
  for (const { key } of RETIRED) {
    assert.equal(STILL_FLAT_RUN.includes(key), false, `${key} 不许还在扁平名单里`);
  }
  // 本片**没碰**的 `run` 叶子照旧是扁平选项（每个都派生自查名单，不手抄）。
  // #498 S3 A16：`stream` 也退役了扁平写法（家 `config.run.stream`），所以它从这条循环里移出，
  // 翻成反向钉（与 A15 对 `cwd` 的改法逐字同形）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("stream"), false, "A16 已退役 `stream` 的扁平写法");
  // #498 S3 A19：`resume` 也退役了（家 `config.run.resume`），同样从这条循环里移出、翻成反向钉。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("resume"), false, "A19 已退役 `resume` 的扁平写法");
  // #498 S3 A21：`maxRounds` 也退役了（家 `config.run.maxRounds`），同样从这条循环里移出、
  // 翻成反向钉——与 A15 对 `cwd`、A16 对 `stream`、A19 对 `resume`、A20 对 `runId` 的改法逐字同形
  // （改而不删）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("maxRounds"), false, "A21 已退役 `maxRounds` 的扁平写法");
  // #498 S3 A23b：`completion` 也退役了（家 `config.run.completion`），同样从这条循环里移出、
  // 翻成反向钉——与上面各条逐字同形（改而不删）。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("completion"), false, "A23b 已退役 `completion` 的扁平写法");
  // #530：`reflection` 是 `run` 组最后一个扁平配置叶子，也退役了（家 `config.run.reflection`）。
  // 这一格同样翻成反向钉——与上面七条逐字同形（改而不删）。A11 落地时它是「本片一个字没动」
  // 的正向钉，现在它的职责反过来了：钉住「不许回潮」。
  assert.equal(RUN_TOOL_LOOP_OPTION_NAMES.includes("reflection"), false, "#530 已退役 `reflection` 的扁平写法");
  assert.equal(
    STILL_FLAT_RUN.length + RETIRED_RUN.length,
    CONFIG_NAMESPACE_SCHEMA.run.length,
    "`run` 组叶子 = 仍是扁平的 + 已退役的（派生恒等式）",
  );
});

test("A3 test/ 里不许出现手抄的白名单条数（`RUN_TOOL_LOOP_OPTION_NAMES.length, <数字>`）", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) continue;
      const text = readFileSync(full, "utf8");
      if (/RUN_TOOL_LOOP_OPTION_NAMES\.length\s*,\s*\d/u.test(text)) offenders.push(full);
    }
  };
  walk("test");
  assert.deepEqual(offenders, [], "白名单条数必须派生，不许手抄（A8/A9 的同一条规矩）");
});
