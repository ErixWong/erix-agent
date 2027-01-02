// issue #177 刀1（选项规范化）的**前置行为表征测试**：纯新增，`src/` 零改动。
//
// 目的：把 `src/loop/orchestrator.js` 里那段「选项处理」（未知键检查 → assemblyPortOptions →
// 显式值合并 → 能力缺失检查 → modelConfig.resolve → 解构默认值）的**现有语义**钉死，
// 让刀1 的搬迁可以宣称「零行为变化」——搬完之后这批用例必须一条不红。
//
// 行为断言全部只走公共入口 `runToolLoop`（不 import 任何**被测**内部模块），所以抽出
// `src/loop/option-normalization.js` 时本文件的断言**不需要改**：它钉的是外部可观察行为，
// 不是内部函数名/文件位置。
//
// issue #502 的**唯一例外是夹具对账**：本文件 import 了 `RUN_TOOL_LOOP_OPTION_NAMES`
// （`src/loop/option-normalization.js`），只用它核对下面那份内联白名单副本（见「A0」）。
// 那是「夹具的出处」，不是被测逻辑的入口：没有任何一条行为断言直接调用它。
//
// 反向证（防「恒绿装饰」）——每条断言都对应一处「顺手就会改错」的写法，实测见 WORK-REPORT：
//   ① 合并改成无条件覆盖（`effectiveOptions[key] = value`）→ 「显式 undefined 不覆盖」用例红
//   ② 阈值改成恒定 2（丢掉 `Math.max` / `⌊len/3⌋`）→ 阈值随长度放大的用例红
//   ③ 能力缺失检查与 `modelConfig.resolve` 换序 → 「检查先于 resolve」用例红
//   ④ 合并改成 `!= null` / truthy 判断 → `null` 覆盖、`false` 覆盖用例红
//   ⑤ 建议平局把 `<` 写成 `<=` → 「平局取白名单在前」用例红
//   ⑥ 源名单 `RUN_TOOL_LOOP_OPTION_NAMES` 改动（加 / 删 / 改名 / 换序）而不同步内联副本
//      → 「A0：副本 ≡ 源名单」用例红（issue #502）
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import { runToolLoop } from "../src/loop/orchestrator.js";
// issue #502：夹具的**出处**（不是被测入口）——只用于核对下面那份内联白名单副本。
import { RUN_TOOL_LOOP_OPTION_NAMES } from "../src/loop/option-normalization.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";
import { withSeed } from "./helpers/run-direct.js";

// ---------------------------------------------------------------- 测试卫生
// 本文件不写盘（全程用注入的临时 home/cwd，绝不碰真实 `~/.erix`），但依旧把 HOME 与 cwd
// 挪进 os.tmpdir()：一是 AGENTS.md 的测试隔离规矩，二是让「loop 不读 HOME/cwd」这件事
// 本身成为被断言的对象（见文件末的卫生用例）。
// ERIX_STALL_MODE 会覆盖 stallDetection 的 mode，默认值用例必须在一个干净的环境里跑。
//
// home 与 cwd 都走 helpers/tmp.js 的 makeTmp（自带 TMPDIR 可写探针）。
// 两处都在**模块顶层**取（而不是在 `before()` 里）：makeTmp 的清理是 `after()` 钩子，
// 在钩子里注册时作用域属于那个钩子，会在后面的用例还在 chdir 状态时就把目录抽掉
// （实测 `uv_cwd` ENOENT）；模块顶层注册才是「整个文件跑完才删」。
// cwd 额外过一层 `realpathSync`：`process.cwd()` 返回的是真路径，tmpdir() 是符号链接
// 时（macOS 的 /var → /private/var）两边比不相等。
const REAL_ERIX_HOME = join(homedir(), ".erix");
const realHomeSnapshot = () => (existsSync(REAL_ERIX_HOME)
  ? { exists: true, mtimeMs: statSync(REAL_ERIX_HOME).mtimeMs }
  : { exists: false, mtimeMs: null });
const homeSnapshotAtStart = realHomeSnapshot();
let sandboxHome;
let sandboxCwd;
let savedHome;
let savedUserProfile;
let savedCwd;
let savedStallMode;

sandboxHome = await makeTmp("erix-opt-home-");
sandboxCwd = realpathSync(await makeTmp("erix-opt-cwd-"));

before(async () => {
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedCwd = process.cwd();
  savedStallMode = process.env.ERIX_STALL_MODE;
  process.env.HOME = sandboxHome;
  process.env.USERPROFILE = sandboxHome;
  delete process.env.ERIX_STALL_MODE;
  process.chdir(sandboxCwd);
});

after(async () => {
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
  if (savedStallMode === undefined) delete process.env.ERIX_STALL_MODE; else process.env.ERIX_STALL_MODE = savedStallMode;
  // 目录由 makeTmp 注册的 `after()` 回收，这里不再手写 rm。
});

// ---------------------------------------------------------------- 夹具
const textStep = (text) => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const toolStep = (name = "noop", id = "c", input = { n: 1 }) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const DONE = [textStep("done")];
const REPEATED_TOOL = (times) => [{ times, ...toolStep() }];

/** 计数 chat / chatStream 调用次数的 provider 包装（`stream` 合并语义的可观察通道）。 */
function countingProvider(script) {
  const fake = createFakeProvider(script);
  const calls = { chat: 0, chatStream: 0 };
  return {
    protocol: "fake",
    model: "fake-model",
    requests: fake.requests,
    calls,
    chat: async (request) => {
      calls.chat += 1;
      return fake.chat(request);
    },
    chatStream: async (request) => {
      calls.chatStream += 1;
      return fake.chatStream(request);
    },
  };
}

/** 最小合法 AssemblyPort：policy 是 assembled 值的来源，modelConfig.resolve 自带调用日志。 */
function assemblyPortFixture({ policy = {}, script = DONE, portExtras = {} } = {}) {
  const log = [];
  const provider = countingProvider(script);
  const port = {
    modelConfig: {
      resolve: async (slot) => {
        log.push(`port.resolve:${slot ?? "-"}`);
        return { fromPort: true };
      },
    },
    provider,
    tools: { definitions: [], executeTool: async () => "ok" },
    session: { id: "run-assembled" },
    policy,
    ...portExtras,
  };
  return { port, provider, log };
}

/** 记录调用（含入参）的 modelConfig resolver 间谍。 */
function resolverSpy(label = "explicit", value = { fromExplicit: true }) {
  const calls = [];
  return {
    calls,
    modelConfig: {
      resolve: async (slot) => {
        calls.push(`${label}:${slot ?? "-"}`);
        return value;
      },
    },
  };
}

/** 只带一个未知键时 `runToolLoop` 的抛错文本（未知键检查在函数第一行，无需备齐端口）。 */
async function errorForUnknownKey(key) {
  return runToolLoop({ [key]: 1 }).then(
    () => { throw new Error(`expected a rejection for unknown option key ${JSON.stringify(key)}`); },
    (error) => error,
  );
}

/**
 * 测试侧独立实现的编辑距离：只用来**自证样本表**（下表里每行的 distance/threshold 若与实现
 * 漂移，样本立刻失效并变红），不参与任何被测逻辑。
 */
function editDistance(left, right) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1];
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      current.push(Math.min(
        current[rightIndex] + 1,
        previous[rightIndex + 1] + 1,
        previous[rightIndex] + (left[leftIndex] === right[rightIndex] ? 0 : 1),
      ));
    }
    for (let index = 0; index < current.length; index += 1) previous[index] = current[index];
  }
  return previous[right.length];
}

const suggestionThreshold = (unknownName) => Math.max(2, Math.floor(unknownName.length / 3));

// 白名单 = `RUN_TOOL_LOOP_OPTION_NAMES`（顺序即平局优先级；条数由 A0 派生对账，不手抄总数）。
//
// issue #502：这份内联副本**不是**自由 fixture，它必须与源名单（`src/loop/option-normalization.js`
// 的 `RUN_TOOL_LOOP_OPTION_NAMES`）**逐项逐字一致——成员和顺序都是**。下面「A0」用例就是这条
// 约束的机器判据（双向差集 + 首个位置差异）：
//   · 源名单**加 / 删 / 改名**任一键 ⇒ 红（报错点名差集）；
//   · 源名单**改顺序** ⇒ 红（报错点名首个分叉位置与两边的值）。顺序**不是**本用例自造的候选池：
//     `optionSuggestion` 按源名单顺序遍历、用严格 `<` 比较，**顺序就是平局优先级**，所以它是被测
//     语义的一部分，不是 fixture。
//
// 为什么保留副本、而不是干脆把源名单直接当候选池用（那样也能省掉一份维护）：**只读源名单抓不到
// 「加一项」**。新增键会让 `runToolLoop({ 新键: null, provider: {} })` 不再抛
// `unknown runToolLoop option`，而下面「每一项都被接受」的断言对「被接受」恰好是**绿**的——
// #470-D 的 `onFoldSummary` 就是这么漏掉的（当时源 65 项 / 副本 64 项，两边各自「自洽」）。
// 副本的作用是**强制同步**：源名单动一处，本文件必红，逼着改动者回来确认建议行为（阈值矩阵 /
// 平局矩阵）是否随之变化。
const OPTION_WHITELIST = [
  "assemblyPort",
  "provider",
  // #498 S3 (`input` group, segment A6): `system` left the allowlist — its canonical home is
  // `config.input.system`, and the copy tracks the source list verbatim (that is what A0 checks).
  // #498 S3 A18: `wrapup` left the allowlist too (home `config.input.wrapup`); the copy follows.
  // #498 S3 (`input` slice A2b): `initialUserMessage` left the allowlist — its canonical home is
  // `config.input.initialUserMessage`. The copy tracks the source list verbatim (that is what A0
  // checks), so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-input-slice-498s3c.test.js` P4.
  "tools",
  // #498 S3 (`run` slice A13): `outputHygiene` left the allowlist — its canonical home is
  // `config.run.outputHygiene`. The copy tracks the source list verbatim (that is what A0 checks),
  // so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a13.test.js`.

  // #498 S3 (`run` slice A11): `writeToolNames` / `writeToolPathKeys` / `replayPolicy` /
  // `invalidArguments` left the allowlist — their canonical home is `config.run.*`. The copy tracks
  // the source list verbatim (that is exactly what A0 checks), so they are gone here too; the flat
  // spellings are now **rejection** cells, see `test/loop-run-slice-498s3a11.test.js`.
  "executeTool",
  // #498 S3 (`run` slice A12) took `partialPersistence` out of the allowlist (its home then was
  // `config.run.partialPersistence`); issue #1250 deleted that leaf as well, so the name now has
  // **no home at all** — both spellings are rejection cells, see `test/loop-run-slice-498s3a12.test.js`.
  // The copy tracks the source list verbatim (that is what A0 checks), so it is gone here too.
  // #498 S3 (`run` slice A21): `maxRounds` left the allowlist — its canonical home is
  // `config.run.maxRounds`. The copy tracks the source list verbatim (that is what A0 checks), so it
  // is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a21.test.js`.
  // #498 S3 (`tuning` slice): `cacheCapable` left the allowlist — its canonical home is
  // `config.tuning.cacheCapable`. The copy tracks the source list verbatim (that is what A0 checks),
  // so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-tuning-slice-498s3d.test.js`.
  // #498 S3 (`input` slice A): `cacheStablePrefix` / `initialMessages` left the allowlist — their
  // canonical home is `config.input.cacheStablePrefix` / `config.input.messages`. The copy tracks the
  // source list verbatim (that is exactly what A0 checks), so they are gone here too.
  // #498 S3 (`folding` slice): `context` / `toolResultTtl` / `toolResultFoldMinTokens` left the
  // allowlist — their canonical home is `config.folding.*`. The copy tracks the source list verbatim
  // (that is exactly what A0 checks), so they are gone here too.
  // #498 S3 (`timing` slice): `timeoutMs` / `deadlineMs` / `retry` left the allowlist — their canonical
  // home is `config.timing.*`. The copy tracks the source list verbatim (that is what A0 checks).
  // #498 S3 (`tuning` slice, segment A5): `maxTokens` / `temperature` / `topP` left the allowlist —
  // their canonical home is `config.tuning.*`. The copy tracks the source list verbatim (that is what
  // A0 checks), so they are gone here too; the flat spellings are now **rejection** cells, see
  // `test/loop-tuning-keys-slice-498s3a5.test.js`.
  // #530: `reflection` left the allowlist too — its canonical home is `config.run.reflection`
  // (data half) with the behaviour half at `capabilities.hooks.onReflection` /
  // `capabilities.ports.judgeProvider`. The copy tracks the source list verbatim (that is what A0
  // checks), so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a22.test.js` (N2) and the two-sided rejection pins there.
  // #498 S3 (`run` slice A13): `stallDetection` left the allowlist — its canonical home is
  // `config.run.stallDetection`. The copy tracks the source list verbatim (that is what A0 checks),
  // so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a13.test.js`.
  // #498 S3 (`run` slice A23b): `completion` left the allowlist — its canonical home is
  // `config.run.completion`. The copy tracks the source list verbatim (that is what A0 checks), so it
  // is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a22.test.js` (G2) and `test/loop-run-slice-498s3a23b.test.js`.
  // issue #1338：`finalGuard` 从顶层选项整块删除（回调不存在了，也没有新家）⇒ 内联副本跟着源名单走。
  // #498 S3 (`guard` slice): `finalGuardMaxRetries` / `finalGuardTimeoutMs` left the allowlist —
  // their canonical home is `config.guard.*`. The copy tracks the source list verbatim (that is
  // exactly what A0 checks), so they are gone here too; the flat spellings are now **rejection**
  // cells, see `test/loop-guard-slice-498s3e.test.js`.
  // #498 S3 (`run` slice A14): `maxTokenContinuations` left the allowlist — its canonical home is
  // `config.run.maxTokenContinuations`. The copy tracks the source list verbatim (that is exactly what
  // A0 checks), so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a14.test.js`.
  "todoStateProvider",
  "semanticStateProvider",
  "systemCatalog",
  "modelConfig",
  // #498 S3 (`metadata` slice, segment A8): `modelMetadata` / `expert` / `requestId` / `toolContext`
  // left the allowlist — their canonical home is `config.metadata.*`. The copy tracks the source list
  // verbatim (that is exactly what A0 checks), so they are gone here too; the flat spellings are now
  // **rejection** cells, see `test/loop-metadata-keys-slice-498s3a8.test.js`.
  // #498 S3 (`metadata` slice, segment A9): `user` left the allowlist as well (home
  // `config.metadata.user`), then `model` (home `config.metadata.model`), then `task` (home
  // `config.metadata.task`); `session` stays on purpose (same value as the assembly port's
  // `session`, see `test/loop-metadata-keys-slice-498s3a9.test.js`).
  "session",
  "store",
  // #498 S3 (`run` slice A13): `persistence` left the allowlist — its canonical home is
  // `config.run.persistence`. The copy tracks the source list verbatim (that is what A0 checks),
  // so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a13.test.js`. `store` (the port) stays.
  // #498 S3 (`run` slice A20): `runId` left the allowlist — its canonical home is
  // `config.run.runId`. The copy tracks the source list verbatim (that is exactly what A0 checks),
  // so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a20.test.js`.
  // #498 S3 (`run` slice A19): `resume` left the allowlist — its canonical home is
  // `config.run.resume`. The copy tracks the source list verbatim (that is exactly what A0 checks),
  // so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a19.test.js`.
  "onRound",
  "onJudge",
  "onToolResult",
  "onPersistenceError",
  "diagnostics",
  "onObserverError",
  "signal",
  // #498 S3 (`run` slice A16): `stream` left the allowlist — its canonical home is
  // `config.run.stream`. The copy tracks the source list verbatim (that is exactly what A0 checks),
  // so it is gone here too; the flat spelling is now a **rejection** cell, see
  // `test/loop-run-slice-498s3a16.test.js`.
  "onDelta",
  "onReasoningDelta",
  "onToolCall",
  "onUsage",
  "onEvent",
  // issue #386 切片 1：`cwd` 过去只透传给 `finalGuard` payload；issue #1338 之后它进交付物闸门的事实
  // （命名判据的相对路径按它解析）。引擎本身依旧不解释它。追加在末尾，
  // 所以上面那些未知键的建议结果逐字不变。
  // #498 S3（`run` 片 A15）：`cwd` 已退役扁平写法（家 `config.run.cwd`），内联副本跟着源名单走。
  "deliverables",
  // issue #386 切片 3：预算类停机上的补跑开关（默认 `false`）。
  // #498 S3 (`guard` slice): it left the allowlist too — canonical home `config.guard.finalGuardExtend`;
  // issue #1338 连那个叶子一起删了（补齐轮不再需要 opt-in）。
  // issue #409 需求②：引数解析失败时的裁决（默认 `"reject"`）。
  // #498 S3 (`run` slice A11): it left the allowlist too — canonical home `config.run.invalidArguments`.
  // issue #470-D：折叠替代物的强制投递出口。**这一项此前漏在这份内联副本里**（源名单 65 项、
  // 副本 64 项，两边都「自洽」所以没人红）——issue #497 顺手补齐，副本从此与源名单逐项相等。
  "onFoldSummary",
  // issue #497（S2）：嵌套配置命名空间（别名 = schema 路径）。同样追加在末尾。
  "config",
  // issue #498（S4a）：**第二个容器**（`capabilities.hooks` = 12 个宿主回调、`capabilities.checks`
  // = 交付物判据的规范之家；#498 S4b 收成两组）。
  // 它进这份名单是「被接受的选项只有一个来源」那条规矩的代价：不进名单，就只能给容器另开一条
  // 豁免路径，而那条路径正是 #502 刚杀掉的那张「接受面 ≠ 白名单」的第二张表。条数 66 → 67。
  "capabilities",
];

// ================================================================ A0. 副本 ≡ 源名单（issue #502）
// 本用例就是上面那段注释里「名单被改动时本用例应主动变红」的**兑现处**：
// 源名单是**唯一权威**，内联副本必须跟得上；不跟 ⇒ 这条红，并且报错必须点名「差哪些键」
// 「从第几位开始分叉」。
test("内联白名单副本与源名单 RUN_TOOL_LOOP_OPTION_NAMES 逐项逐字一致（成员 + 顺序）", () => {
  // ① 成员双向对账：两个方向各报一次，谁漏了、谁多了都点名。
  //    （放在最前：加 / 删 / 改名这三种漂移的报错必须是「差集名单」，不是后面那条计数。）
  const sourceNames = new Set(RUN_TOOL_LOOP_OPTION_NAMES);
  const copyNames = new Set(OPTION_WHITELIST);
  const missingInCopy = RUN_TOOL_LOOP_OPTION_NAMES.filter((name) => !copyNames.has(name));
  const extraInCopy = OPTION_WHITELIST.filter((name) => !sourceNames.has(name));
  assert.deepEqual(
    missingInCopy,
    [],
    `源名单有、内联副本没有（${missingInCopy.length} 项）：${JSON.stringify(missingInCopy)}`
      + " —— 请把这几项按源名单位置补进 OPTION_WHITELIST，并确认建议行为未变",
  );
  assert.deepEqual(
    extraInCopy,
    [],
    `内联副本有、源名单没有（${extraInCopy.length} 项）：${JSON.stringify(extraInCopy)}`
      + " —— 副本不得比源名单多出任何键",
  );

  // ② 顺序对账：成员已相等时，首个位置差异 ⇔ 顺序不同。报错点名位置与两边的值。
  const firstDiff = OPTION_WHITELIST.findIndex(
    (name, index) => name !== RUN_TOOL_LOOP_OPTION_NAMES[index],
  );
  assert.equal(
    firstDiff,
    -1,
    firstDiff === -1
      ? ""
      : `白名单顺序在第 ${firstDiff} 位分叉：源名单 = ${JSON.stringify(RUN_TOOL_LOOP_OPTION_NAMES[firstDiff])}`
        + `，内联副本 = ${JSON.stringify(OPTION_WHITELIST[firstDiff])}`
        + " —— 顺序即平局优先级，不是可自由重排的 fixture",
  );

  // ③ 条数：源名单也钉一遍。以前只有副本被钉住，源名单怎么变都不会红。
  // #498 S3：**这里不再手抄任何总数**。原来写的是两个字面值（源名单与副本各一个），每次增删键
  // 都要手追两个数，而「名单变化必须被看见」这件事本来就由 ①② 的差集与位置对账负责。
  // 现在钉的是两条与条数无关的性质：副本无重复，且副本与源名单的**长度相等**（派生，不抄数）。
  // 增删键时该确认的仍然是「建议行为没变」——`SUGGESTION_MATRIX` / `TIE_MATRIX` 全绿即为证据。
  assert.equal(
    new Set(OPTION_WHITELIST).size,
    OPTION_WHITELIST.length,
    `内联副本有重复项（实测 ${OPTION_WHITELIST.length} 项、去重后 ${new Set(OPTION_WHITELIST).size} 项）`,
  );
  assert.equal(
    OPTION_WHITELIST.length,
    RUN_TOOL_LOOP_OPTION_NAMES.length,
    `内联副本条数与源名单不等（副本 ${OPTION_WHITELIST.length} 项、源名单 ${RUN_TOOL_LOOP_OPTION_NAMES.length} 项）`,
  );
});

// ================================================================ A. 未知选项建议
// 阈值 = `Math.max(2, Math.floor(未知名长度 / 3))`；下表逐行钉住两个分支与两侧边界。
const SUGGESTION_MATRIX = [
  // ── `Math.max(2, …)` 下限分支：长度 3 → ⌊3/3⌋=1，仍按 2 放行（去掉 Math.max 就会红）
  { key: "too", distance: 2, threshold: 2, suggested: "tools", note: "长度 3：阈值取 Math.max 下限 2" },
  // ── 长度 6/8 → ⌊len/3⌋ 仍是 2
  // #498 S3（`run` 片 A21）：这一行原来是 `maxRondz` → `maxRounds`，而后者本片退役（建议候选池 =
  // 白名单，删了键就不再是候选）。换成 `provixxr` → `provider`（长度 8 ⇒ 阈值仍是 2，距离 2），
  // 钉的**是同一条分支**：距离恰好等于下限 2。
  { key: "provixxr", distance: 2, threshold: 2, suggested: "provider", note: "长度 8：恰好等于阈值" },
  { key: "zzztem", distance: 3, threshold: 2, suggested: undefined, note: "长度 6：超出阈值 1 → 不建议" },
  // ── `⌊len/3⌋` 分支：阈值随长度放大（阈值恒为 2 就会红）
  // #498 S3 A21：原来是 `zzzRounds` → `maxRounds`（长度 9），`maxRounds` 退役后换成
  // `finalGuxyz` → `finalGuard`。issue #1338 把 `finalGuard` 也从选项面删了（建议候选池 = 白名单，
  // 删了的键不再是候选），换成 `ozToolqsll` → `onToolCall`（长度 10 ⇒ 阈值 ⌊10/3⌋ = 3，距离 3）：
  // 距离 3 **大于**下限 2，所以这一行仍然只在「阈值随长度放大」时才绿（候选唯一性已用
  // `optionSuggestion` 实测：除 `onToolCall` 外没有任何现役名在距离 3 以内）。
  { key: "ozToolqsll", distance: 3, threshold: 3, suggested: "onToolCall", note: "长度 10：阈值放大到 3" },
  // #498 S3：这一行原来用 `toolResultTxxx` → `toolResultTtl`，而后者已随 `folding` 切片离开白名单
  // （建议候选池 = 白名单，删了键就不再是候选）。换一个**仍在白名单里**的 14 字键，钉的是同一条
  // 分支：长度 14 ⇒ 阈值 ⌊14/3⌋ = 4，距离落在阈内 ⇒ 必须给建议。
  // #498 S3（`run` 片 A11）：上一版用的是 `writeToolPathK` → `writeToolPathKeys`，而后者本片退役 ⇒
  // 候选池里再没有它。换成 `tsallDetection` → `stallDetection`（长度 14 ⇒ 阈值仍是 4，距离 2），
  // 钉的**是同一条分支**：阈值由 ⌊len/3⌋ 放大到 4，不是 `Math.max(2, …)` 的下限档。
  // #498 S3（`run` 片 A13）：`stallDetection` 也退役了 ⇒ 候选池里同样没有它。换 `delXverXbleX`
  // → `deliverables`（长度 12 ⇒ 阈值 ⌊12/3⌋ = 4，距离 3）：距离 3 **大于**下限 2，所以这一行仍然
  // 只在「阈值随长度放大」时才绿——阈值退回 `Math.max(2, …)` 就会红，钉的还是同一条分支。
  { key: "delXverXbleX", distance: 3, threshold: 4, suggested: "deliverables", note: "长度 12：阈值 4，距离 3 在阈内" },
  // #498 S3：这一行原来用 `finalGuardTimout` → `finalGuardTimeoutMs`，而后者已随 `guard` 切片离开
  // 白名单（建议候选池 = 白名单，删了键就不再是候选）。换一个**仍在白名单里**的 16 字键，钉的是同
  // 一条分支：长度 16 ⇒ 阈值 ⌊16/3⌋ = 5，距离 3 落在阈内 ⇒ 必须给建议。
  { key: "onReasoningDxxtb", distance: 3, threshold: 5, suggested: "onReasoningDelta", note: "长度 16：阈值 5" },
  { key: "zzzzounds", distance: 4, threshold: 3, suggested: undefined, note: "长度 9：距离 4 超出阈值 3" },
  // ── 短到无可建议：`(did you mean …?)` 后缀整段缺席
  { key: "x", distance: 4, threshold: 2, suggested: undefined, note: "长度 1：最小距离 4 > 2" },
];

test("未知选项建议阈值 = Math.max(2, floor(len/3))，两侧边界都钉住", async () => {
  for (const row of SUGGESTION_MATRIX) {
    // 样本自证：距离与阈值按测试侧独立实现复核一遍，表意不符就先红在这里。
    assert.equal(suggestionThreshold(row.key), row.threshold, `${row.key} 的阈值`);
    if (row.suggested !== undefined) {
      assert.equal(editDistance(row.key, row.suggested), row.distance, `${row.key} → ${row.suggested} 的距离`);
    }
    const error = await errorForUnknownKey(row.key);
    const expected = row.suggested === undefined
      ? `unknown runToolLoop option: ${JSON.stringify(row.key)}`
      : `unknown runToolLoop option: ${JSON.stringify(row.key)}`
        + ` (did you mean ${JSON.stringify(row.suggested)}?)`;
    assert.equal(error instanceof TypeError, true, row.note);
    assert.equal(error.message, expected, `${row.note}（长度 ${row.key.length} / 距离 ${row.distance} / 阈值 ${row.threshold}）`);
    assert.equal(error.message.includes("(did you mean"), row.suggested !== undefined, row.note);
  }
});

// 白名单（= 建议候选池）的**顺序**参与决策：`optionSuggestion` 用严格 `<` 比较，
// 所以等距平局时**名单里靠前的那个**赢——既不是字典序，也不是「后出现的覆盖」。
// 下面每一行的两个候选到未知键的距离严格相等。
// issue #502：(a) 取舍下 `OPTION_WHITELIST` 已与源名单逐字对账（见「A0」），所以下面那句
// `indexOf` 自证比的是**源名单里的真实平局优先级**，不是副本自己的偏好。
const TIE_MATRIX = [
  // #498 S3 (`tuning` A5) 这一行原来用 `too` → {tools, topP}，`topP` 退役后换成
  // `tos` → {tools, task}。**#498 S3 A9**：`task` 也退役了，现役池里再没有能与 `tools` 平局的样本
  // （与 `modls` 那一行同一份穷举实测）⇒ 这一行**删掉**，不造假平局。
  // #498 S3（`run` 片 A11）：这一行原来是 `writeToolPath` → {writeToolNames, writeToolPathKeys}，
  // 两个候选本片一起退役 ⇒ 平局样本失效。换成穷举实测找到的 `toore` → {tools, store}（距离 2、
  // 阈值 2，两个候选严格等距）：`store` 字典序更小，但 `tools` 在白名单里更靠前 ⇒ 必须建议 `tools`。
  {
    key: "toore",
    tied: ["tools", "store"],
    expected: "tools",
    note: "距离 2、阈值 2：store 字典序更小，但 tools 在白名单里更靠前",
  },
  // #498 S3 A6 这一行原来用 `strtem` → {system, stream}，`system` 退役后换成 `modls` →
  // {tools, model}。**#498 S3 A9**：`model` 也退役了，而现役池里已经没有能与 `tools` 平局的样本
  // （穷举实测：没有任何一对现役键同时落在同一个未知键的建议阈值内）⇒ 这一行**删掉**，
  // 而不是造一个假平局。平局性质仍由上面 `writeToolPath` 与下面 `onEvund` 两行钉住。
  {
    key: "onEvund",
    tied: ["onRound", "onEvent"],
    expected: "onRound",
    note: "onEvent 字典序更小，但 onRound 在白名单里更靠前",
  },
];

test("建议平局取白名单顺序在前者（严格 < 比较，非字典序）", async () => {
  for (const row of TIE_MATRIX) {
    const [first, second] = row.tied;
    // 样本自证：两个候选必须**严格等距**且都在阈值内，否则这不是平局。
    const distance = editDistance(row.key, first);
    assert.equal(editDistance(row.key, second), distance, `${row.key} 到 ${first}/${second} 必须等距`);
    assert.equal(distance <= suggestionThreshold(row.key), true, `${row.key} 的平局候选必须在阈值内`);
    assert.ok(
      OPTION_WHITELIST.indexOf(first) < OPTION_WHITELIST.indexOf(second),
      `${first} 必须排在 ${second} 之前（副本与源名单逐字对账，所以这就是源名单里的顺序）`,
    );
    const error = await errorForUnknownKey(row.key);
    assert.equal(
      error.message,
      `unknown runToolLoop option: ${JSON.stringify(row.key)} (did you mean ${JSON.stringify(row.expected)}?)`,
      row.note,
    );
    // 反面对手（字典序在前 / 白名单在后）绝不能被选中。
    const loser = row.expected === first ? second : first;
    assert.equal(error.message.includes(`did you mean ${JSON.stringify(loser)}`), false, `${row.note}：不该建议 ${loser}`);
  }
});


test("白名单逐项都被接受、未知键一律被拒，且副本无重复、不是字典序", async () => {
  // #498 S3：这里原来手抄了两次总数（`length` 与去重后的 `size`）。删掉 `timing` 三键之后本仓
  // 不再有「手抄的顶层总数」，所以改成派生对账：条数与源名单相等、去重后不变。
  assert.equal(OPTION_WHITELIST.length, RUN_TOOL_LOOP_OPTION_NAMES.length);
  assert.equal(new Set(OPTION_WHITELIST).size, OPTION_WHITELIST.length);
  // 平局断言依赖这份顺序，先自证它没被顺手排序成字典序。
  assert.notEqual(
    JSON.stringify(OPTION_WHITELIST),
    JSON.stringify([...OPTION_WHITELIST].sort()),
    "白名单顺序参与平局裁决，不能是字典序",
  );

  for (const name of OPTION_WHITELIST) {
    // provider:{} 故意缺 chat：已知键会一路走到「能力缺失检查」并在那里抛错。
    // 于是「抛的是 unknown runToolLoop option」⇔ 该键不在白名单。
    const error = await runToolLoop({ [name]: null, provider: {}, executeTool: async () => "ok" })
      .then(() => { throw new Error(`expected rejection for ${name}`); }, (caught) => caught);
    assert.equal(
      /^unknown runToolLoop option/.test(error.message),
      false,
      `${name} 应当在白名单内（实际抛：${error.message}）`,
    );
  }

  for (const unknown of ["maxRound", "asemblyPort", "toolResultTl"]) {
    const error = await errorForUnknownKey(unknown);
    assert.match(error.message, /^unknown runToolLoop option/);
  }
});

// ================================================================ B. 合并语义
// `effectiveOptions` 的构造：先铺 assembled（assemblyPortOptions 的结果），再让显式值
// **仅当 `!== undefined` 时**覆盖。⇒ `false` 能覆盖、`null` 能覆盖、`undefined` 不能覆盖。
// 这里刻意不用 `??`/truthy 判断，所以三行都必须被单独钉住。
test("assembled（assemblyPortOptions）值原样生效：作为合并语义的对照组", async () => {
  const { port, provider, log } = assemblyPortFixture({
    policy: { maxTokens: 4096, temperature: 0.5, stream: true },
    script: DONE,
  });
  const result = await runToolLoop(withSeed({ assemblyPort: port, initialUserMessage: "go" }));
  assert.equal(result.rounds, 1);
  assert.deepEqual(log, ["port.resolve:-"]);
  assert.deepEqual(provider.calls, { chat: 0, chatStream: 1 }, "assembled stream:true 应走 chatStream");
  assert.equal(provider.requests[0].maxTokens, 4096);
  assert.equal(provider.requests[0].temperature, 0.5);
});

test("显式值仅当 !== undefined 才覆盖：undefined 保留 assembled 值（改成无条件覆盖必红）", async () => {
  // 通道①：数值 —— assembled maxTokens 必须留在 provider 请求里。
  // #498 S3（`tuning` A5）：扁平 `maxTokens` 已退役（家 = `config.tuning.maxTokens`），所以这条
  // 「显式 undefined 不覆盖 assembled」的写法也跟着搬家。**语义逐字未变**：`expandConfigNamespace`
  // 把叶子的 `undefined` 逐字当「没给」（与合并规则 `value !== undefined` 同口径），所以它既不覆盖
  // assembled 值、也不记冲突。
  const tokens = assemblyPortFixture({ policy: { maxTokens: 4096 }, script: DONE });
  await runToolLoop(withSeed({
    assemblyPort: tokens.port,
    initialUserMessage: "go",
    // 显式存在但值为 undefined：不是「没传」的省略，是「传了 undefined」
    config: { tuning: { maxTokens: undefined } },
  }));
  assert.equal("maxTokens" in tokens.provider.requests[0], true, "undefined 不该把 assembled maxTokens 抹掉");
  assert.equal(tokens.provider.requests[0].maxTokens, 4096);

  // 通道②：轮次 —— assembled maxRounds 仍然是生效值（被抹成 undefined 会直接抛校验错）
  const rounds = assemblyPortFixture({
    policy: { maxRounds: 3 },
    script: REPEATED_TOOL(6),
  });
  const result = await runToolLoop(withSeed({
    assemblyPort: rounds.port,
    initialUserMessage: "go",
    maxRounds: undefined,
  }));
  assert.equal(result.rounds, 3);
  assert.equal(result.truncated, true);
  assert.equal(result.termination.reason, "max_rounds_cap");

  // 通道③：布尔真值 —— assembled stream:true 仍走 chatStream
  const stream = assemblyPortFixture({ policy: { stream: true }, script: DONE });
  await runToolLoop(withSeed({ assemblyPort: stream.port, initialUserMessage: "go", stream: undefined }));
  assert.deepEqual(stream.provider.calls, { chat: 0, chatStream: 1 });
});

test("显式 false 覆盖 assembled 真值（改成 truthy 判断必红）", async () => {
  const { port, provider } = assemblyPortFixture({ policy: { stream: true }, script: DONE });
  await runToolLoop(withSeed({ assemblyPort: port, initialUserMessage: "go", stream: false }));
  assert.deepEqual(provider.calls, { chat: 1, chatStream: 0 }, "false 必须覆盖 assembled 的 true");
});

test("显式 null 覆盖 assembled 值（改成 ?? / != null 必红）", async () => {
  // 通道①：null 原样透传到 provider 请求（`??` 会把它退回 assembled 的 4096）。
  // #498 S3（`tuning` A5）：搬家到 `config.tuning.maxTokens` 之后语义不变——展开相只把 `undefined`
  // 当「没给」，`null` 照旧**覆盖**（这正是这一格要钉的那条边界）。
  const tokens = assemblyPortFixture({ policy: { maxTokens: 4096 }, script: DONE });
  await runToolLoop(withSeed({
    assemblyPort: tokens.port,
    initialUserMessage: "go",
    config: { tuning: { maxTokens: null } },
  }));
  assert.equal("maxTokens" in tokens.provider.requests[0], true);
  assert.equal(tokens.provider.requests[0].maxTokens, null);

  // 通道②：null 触发下游校验 → 证明生效值确实是 null 而不是 assembled 的 3
  const rounds = assemblyPortFixture({ policy: { maxRounds: 3 }, script: DONE });
  await assert.rejects(
    runToolLoop(withSeed({ assemblyPort: rounds.port, initialUserMessage: "go", maxRounds: null })),
    (error) => error instanceof TypeError
      && error.message === "maxRounds must be a finite positive integer",
  );

  // 通道③：布尔 —— **issue #538 起这一格不再是「覆盖」，而是拒绝**。`config.run.stream` 有了值规则
  // （必须是布尔），所以 `null` 连生效值都当不上：它在展开相就抛，走不到「被覆盖成假值 ⇒ 走 chat」
  // 那一步。旧语义（null 是假值、覆盖掉 assembled 的 true）随之消失，这不是丢一条覆盖力证据——
  // 「null 覆盖 assembled」这条性质仍由上面①②两条非布尔通道钉着；它消失的是「布尔通道也能收 null」
  // 这个**已经不该存在**的形状。
  const stream = assemblyPortFixture({ policy: { stream: true }, script: DONE });
  await assert.rejects(
    runToolLoop(withSeed({ assemblyPort: stream.port, initialUserMessage: "go", stream: null })),
    (error) => error instanceof TypeError
      && error.message === "config.run.stream must be a boolean (received: null)",
    "#538：null 必须在展开相被值规则拒（不许再静默当成 false 覆盖 assembled 的 true）",
  );
  assert.deepEqual(stream.provider.calls, { chat: 0, chatStream: 0 }, "被拒的运行一次 provider 都不该调");
});

test("显式非 undefined 值覆盖 assembled 值（含 modelConfig 覆盖的透传门）", async () => {
  const tokens = assemblyPortFixture({ policy: { maxTokens: 4096, maxRounds: 3 }, script: REPEATED_TOOL(6) });
  const result = await runToolLoop(withSeed({
    assemblyPort: tokens.port,
    initialUserMessage: "go",
    // #498 S3（`tuning` A5）：扁平 `maxTokens` 退役，同一个值写在新家里 —— 覆盖力一字不变。
    config: { tuning: { maxTokens: 128 } },
    maxRounds: 2,
  }));
  assert.equal(tokens.provider.requests[0].maxTokens, 128);
  assert.equal(result.rounds, 2);

  // assemblyPortOptions 的第二层门：显式 modelConfig **存在**时才作为 overrides 传下去，
  // 此时端口自带的 resolver 一次都不该被调用；显式 undefined 时才回去调端口的。
  const override = resolverSpy("explicit");
  const withOverride = assemblyPortFixture({ script: DONE });
  await runToolLoop(withSeed({
    assemblyPort: withOverride.port,
    initialUserMessage: "go",
    modelConfig: override.modelConfig,
  }));
  assert.deepEqual(withOverride.log, [], "显式 modelConfig 覆盖时端口 resolver 不应被调用");
  assert.deepEqual(override.calls, ["explicit:-"], "显式 modelConfig 应被 runToolLoop 自己 resolve 一次");

  const withUndefined = assemblyPortFixture({ script: DONE });
  await runToolLoop(withSeed({
    assemblyPort: withUndefined.port,
    initialUserMessage: "go",
    modelConfig: undefined,
  }));
  assert.deepEqual(withUndefined.log, ["port.resolve:-"], "显式 undefined 时端口 resolver 应照常调用一次");
});

// ================================================================ C. 校验先后次序
test("次序①：未知键检查早于一切（端口未被触碰、resolver 未被调用、后续校验未执行）", async () => {
  const reads = [];
  const inner = {
    modelConfig: { resolve: async () => ({}) },
    provider: { chat: async () => ({ content: [], stopReason: "end_turn" }) },
    tools: { definitions: [], executeTool: async () => "ok" },
    session: { id: "run-order" },
    policy: {},
  };
  const port = new Proxy(inner, {
    get(target, property) {
      reads.push(String(property));
      return target[property];
    },
  });
  const spy = resolverSpy("explicit");
  const error = await runToolLoop(withSeed({
    assemblyPort: port,
    initialUserMessage: "go",
    modelConfig: spy.modelConfig,
    maxRounds: 0, // 非法值：若未知键检查不在最前，会先报 maxRounds
    bogusKey: 1,
  })).then(() => null, (caught) => caught);
  assert.equal(
    error.message,
    'unknown runToolLoop option: "bogusKey"',
    "未知键错误必须先于 maxRounds 校验与 assemblyPortOptions 抛出",
  );
  assert.deepEqual(reads, [], "选项对象里的端口在未知键检查前不得被读取");
  assert.deepEqual(spy.calls, [], "modelConfig.resolve 不得被调用");
});

test("次序②：assemblyPortOptions 早于 runToolLoop 的能力缺失检查", async () => {
  // 显式选项里没有 provider/executeTool（它们本应由端口提供）：若能力检查抢在
  // assemblyPortOptions 之前，报的会是「missing methods: provider…, executeTool」。
  const error = await runToolLoop(withSeed({
    assemblyPort: {
      modelConfig: { resolve: async () => ({}) },
      provider: { chat: async () => ({ content: [], stopReason: "end_turn" }) },
      tools: { definitions: [], executeTool: async () => "ok" },
      // `session.initialMessages` 必须是数组：#550 之后这条形状校在**共用闸门**
      // （`collectSessionContainerProblems`）里，仍由 `createAssemblyPort` 在构造期调用，
      // 所以它同时是「assemblyPortOptions 早于能力缺失检查」的探针（#498 S4b 把原来那条
      // `session.resume` 别名删掉了，见本文件「#498 S4b session.resume 别名已删」那一格）。
      session: { id: "run-port-first", initialMessages: "nope" },
    },
    initialUserMessage: "go",
  })).then(() => null, (caught) => caught);
  // #550：判词从「assembly port …」改成容器自己的名字——同一条规则现在两条路线共用一句。
  assert.equal(error.message, "session.initialMessages must be an array");

  // 对照组：同样缺 provider/executeTool 的细粒度形态，能力检查的措辞完全不同。
  const capabilityError = await runToolLoop(withSeed({ initialUserMessage: "go" })).then(() => null, (caught) => caught);
  assert.equal(
    capabilityError.message,
    "assembly port is missing methods: provider.chat or provider.chatStream, executeTool",
  );
});

test("次序③：能力缺失检查早于 modelConfig.resolve（换序必红）", async () => {
  const spy = resolverSpy("explicit");
  const error = await runToolLoop(withSeed({
    provider: { chat: async () => ({ content: [], stopReason: "end_turn" }) },
    executeTool: async () => "ok",
    initialUserMessage: "go",
    session: { id: "" }, // 细粒度形态 + 非法 session.id ⇒ 能力缺失
    modelConfig: spy.modelConfig,
  })).then(() => null, (caught) => caught);
  assert.equal(error.message, "assembly port is missing methods: session.id");
  assert.deepEqual(spy.calls, [], "能力缺失必须先抛错，不能先 await 宿主的 resolver");

  // 同一夹具去掉缺陷：resolve 必须被调用**恰好一次**且吃到 session.modelSlot
  // ——证明上面的 0 次断言不是「resolver 根本不会被调」造成的恒绿。
  const okSpy = resolverSpy("ok");
  const result = await runToolLoop(withSeed({
    provider: createFakeProvider(DONE),
    executeTool: async () => "ok",
    initialUserMessage: "go",
    session: { id: "run-resolve", modelSlot: "slotA" },
    modelConfig: okSpy.modelConfig,
  }));
  assert.equal(result.rounds, 1);
  assert.deepEqual(okSpy.calls, ["ok:slotA"]);
});

test("次序④：显式 modelConfig 覆盖在 assemblyPortOptions 内部就被校验，端口 resolver 让位", async () => {
  const { port, log } = assemblyPortFixture({ script: DONE });
  const error = await runToolLoop(withSeed({
    assemblyPort: port,
    initialUserMessage: "go",
    modelConfig: { temperature: 1 }, // 裸配置对象，没有 resolve
  })).then(() => null, (caught) => caught);
  assert.match(error.message, /^assembly port is missing methods: modelConfig\.resolve \(modelConfig must expose resolve\(slot\)/);
  assert.deepEqual(log, [], "覆盖值不合法时端口 resolver 不应被调用");
});

// ================================================================ D. 默认值由解构填充
// 这些默认值写在参数解构里（`maxRounds = 8`），**不是** `?? ` 兜底：语义差别在于
// 「显式传 null / false 不会被默认值吃掉」（B 段已钉），而缺省时默认值本身必须是下表这些。
test("默认值 maxRounds = 8", async () => {
  const provider = createFakeProvider(REPEATED_TOOL(12));
  const result = await runToolLoop(withSeed({ provider, executeTool: async () => "ok", initialUserMessage: "go" }));
  assert.equal(result.rounds, 8);
  assert.equal(result.truncated, true);
  assert.equal(result.termination.reason, "max_rounds_cap");
  assert.equal(provider.requests.length, 9); // 第 9 次请求只为拼出 truncated 终局
});

test("默认值 wrapup = true（#926 之后 `cacheStablePrefix` 已整条退役，只剩这一条默认值）", async () => {
  const defaulted = createFakeProvider(DONE);
  // #498 S3 A6：扁平 `system` 已退役，家是 `config.input.system`（展开相写回 `effectiveOptions.system`）。
  await runToolLoop(withSeed({
    provider: defaulted,
    executeTool: async () => "ok",
    initialUserMessage: "go",
    config: { input: { system: "SYS" } },
  }));
  const system = defaulted.requests[0].system;
  // issue #926：以前这一格还断言 `typeof system === "object"` 且 `system.cacheBoundary === true`
  // ——那是 `cacheStablePrefix` 默认为 true 时的 Anthropic 打标包装。打标机制退役后请求原样发出：
  // system 仍是那条字符串（只被追加了收尾协议文本），消息不带任何缓存字段。判据没有放宽：
  // 下面 wrapup 的两条逐字判词照旧，外加「不许再出现 cacheBoundary 字段」这条反向钉。
  assert.equal(typeof system, "string", "system 必须原样发出，不再被包成带缓存标记的对象");
  assert.match(system, /^SYS\n\n任务完成或需要给出结论时/, "默认 wrapup:true ⇒ 追加 JSON 收尾协议");
  assert.match(system, /\{"done":true,"summary":"任务总结","output":"给用户的结果"\}/);
  assert.equal("cacheBoundary" in defaulted.requests[0].messages[0], false,
    "issue #926：请求视图不再带缓存断点标记");

  // issue #926：`cacheStablePrefix`（扁平与 `config.input.*` 两个写法）都不再是配置面成员，
  // 所以「拿 false 关掉打标」这半格没有对象可关；改钉**旧写法当场被拒**（配了就是配错）。
  await assert.rejects(
    runToolLoop(withSeed({
      provider: createFakeProvider(DONE),
      executeTool: async () => "ok",
      initialUserMessage: "go",
      config: { input: { system: "SYS", cacheStablePrefix: false } },
      wrapup: false,
    })),
    (error) => /unknown config\.input option: "cacheStablePrefix"/u.test(String(error?.message ?? error)),
    "退役叶子的旧写法必须当场红，而不是配了等于没配",
  );
});

test("默认值 completion = { signals: [], maxNoToolRounds: 3 }", async () => {
  // 一轮工具之后连续只出文本：默认 signals:[] ⇒ 任何字符串都不算完成信号，
  // 连续 3 轮空转（maxNoToolRounds:3）后才以 no_tool 收尾。
  const provider = createFakeProvider([toolStep(), { times: 6, ...textStep("just talking") }]);
  const result = await runToolLoop(withSeed({ provider, executeTool: async () => "ok", initialUserMessage: "go" }));
  assert.equal(result.termination.reason, "no_tool");
  assert.equal(result.rounds, 4); // 1 轮工具 + 3 轮无工具
  assert.equal(provider.requests.length, 4);

  // 对照组：completion:false ⇒ 第一轮无工具就收尾；signals:["DONE"] ⇒ 命中信号即收尾。
  const off = createFakeProvider([toolStep(), { times: 6, ...textStep("just talking") }]);
  const offResult = await runToolLoop(withSeed({
    provider: off,
    executeTool: async () => "ok",
    initialUserMessage: "go",
    config: { run: { completion: false } },
  }));
  assert.equal(offResult.rounds, 2);
  assert.equal(offResult.termination.reason, "end_turn");

  const signaled = createFakeProvider([toolStep(), { times: 6, ...textStep("DONE") }]);
  const signalResult = await runToolLoop(withSeed({
    provider: signaled,
    executeTool: async () => "ok",
    initialUserMessage: "go",
    config: { run: { completion: { signals: ["DONE"] } } },
  }));
  assert.equal(signalResult.rounds, 2);
  assert.equal(signalResult.termination.reason, "end_turn");
});

test("默认值 stallDetection = { window: 4, mode: \"consecutive\" }", async () => {
  const nudged = (provider) => provider.requests.some((request) => request.messages.some(
    (message) => Array.isArray(message.content)
      && message.content.some((block) => /疑似重复调用/.test(block.text ?? "")),
  ));

  // 恰好 4 次连续相同调用（= window）⇒ 还不算停滞；第 5 次（window+1）⇒ 触发 nudge。
  // 默认值改成 3 或 5 都会让这两条同时变红。
  const atWindow = createFakeProvider([{ times: 4, ...toolStep() }, { times: 4, ...textStep("tail") }]);
  const atWindowResult = await runToolLoop(withSeed({
    provider: atWindow,
    executeTool: async () => "ok",
    initialUserMessage: "go",
    config: { run: { completion: false } },
  }));
  assert.equal(atWindowResult.rounds, 5);
  assert.equal(nudged(atWindow), false, "4 次连续相同调用仍在窗口内，不应 nudge");

  const pastWindow = createFakeProvider([{ times: 5, ...toolStep() }, { times: 4, ...textStep("tail") }]);
  const pastWindowResult = await runToolLoop(withSeed({
    provider: pastWindow,
    executeTool: async () => "ok",
    initialUserMessage: "go",
    config: { run: { completion: false } },
  }));
  assert.equal(pastWindowResult.rounds, 6);
  assert.equal(nudged(pastWindow), true, "第 5 次连续相同调用应触发停滞 nudge");

  // mode 默认 consecutive：a/b 交替重读同一批文件不是停滞（真实项目评估 §5.2 的 appear 误杀）。
  const alternating = createFakeProvider([
    toolStep("readFile", "a1", { path: "a.txt" }),
    toolStep("readFile", "b1", { path: "b.txt" }),
    toolStep("readFile", "a2", { path: "a.txt" }),
    toolStep("readFile", "b2", { path: "b.txt" }),
    toolStep("readFile", "a3", { path: "a.txt" }),
    toolStep("readFile", "b3", { path: "b.txt" }),
    textStep("done"),
  ]);
  const alternatingResult = await runToolLoop(withSeed({
    provider: alternating,
    executeTool: async () => "ok",
    initialUserMessage: "go",
    config: { run: { completion: false } },
  }));
  assert.equal(alternatingResult.rounds, 7);
  assert.equal(alternatingResult.termination.reason, "end_turn");
  assert.equal(nudged(alternating), false, "consecutive 模式不把交替重读判为停滞");
});

// ================================================================ 测试卫生
test("测试卫生：全程只用注入的临时 home/cwd，真实 ~/.erix 未被创建或改写", async () => {
  const provider = createFakeProvider(DONE);
  await runToolLoop(withSeed({ provider, executeTool: async () => "ok", initialUserMessage: "go" }));
  assert.equal(provider.requests.length, 1);
  assert.equal(process.env.HOME, sandboxHome);
  assert.equal(process.cwd(), sandboxCwd);
  assert.notEqual(process.cwd(), savedCwd, "cwd 必须已经落在临时目录里");
  assert.equal(existsSync(join(sandboxHome, ".erix")), false, "临时 home 里不该出现 .erix");
  assert.deepEqual(realHomeSnapshot(), homeSnapshotAtStart, "真实 ~/.erix 必须一个字节都没动");
});

// ---------------------------------------------------------------- #498 S4b：`session.resume` 幻影别名退役
// `session` 是**纯数据**（#531 起它的唯一家是顶层第三站），而 `resume` 是旋钮。0.27 草案里 `src/assembly.js`
// 有一条 `session.resume` → 顶层 `resume` 的别名（校验段 + 转换段），于是同一个键有了第三个住处。
// 本刀删掉那条别名，并把 `resume` 归位到 `config.run.resume`；顶层扁平 `resume` 一字未动。
// 反向证：把校验段塞回 `src/assembly.js` ⇒ 下面第一格红（它不再抛）；删掉直连侧（语义相）那条拒绝
// ⇒ 第二格红（直连曾经收下这个键、照常跑、`effectiveOptions.resume` 是 `undefined`，无事件无异常）。
test("#498 S4b session.resume 别名已删：写它启动即抛并指出 config.run.resume", async () => {
  const error = await runToolLoop(withSeed({
    assemblyPort: {
      modelConfig: { resolve: async () => ({ contextWindowTokens: 100000, maxOutputTokens: 1024 }) },
      provider: createFakeProvider([{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }]),
      tools: { definitions: [], executeTool: async () => "ok" },
      session: { id: "run-port-session-resume", resume: true },
    },
    initialUserMessage: "go",
    config: { run: { completion: false } },
    wrapup: false,
  })).then(() => null, (caught) => caught);
  assert.equal(error instanceof TypeError, true, "`session.resume` 不许再被静默接受");
  assert.equal(
    error.message,
    "assembly port session.resume is not accepted: session is data only"
      + " (pass it as config.run.resume; the flat top-level spelling was retired in 0.28)",
  );
  assert.equal(error.via, undefined, "构造期抛（与其它装配口形状错同一相位）");
});

// 复审实测的那一半：装配口会抛，但**直连路线**当时收下 `session.resume` 然后照常跑（没有续跑、
// 没有事件、`effectiveOptions.resume === undefined`）——「不是静默忽略」只对装配口成立，那是说错一半。
// 现在两条路线都抛：直连侧走的是与装配口同一条语义相（`collectSemanticOptionProblems`），
// 所以这条用例同时钉住「直连不再静默」与「报错逐字点名完整路径 `session.resume`」。
test("#498 S4b session.resume 直连路线同样拒绝：不许收下键、又不续跑", async () => {
  // 这条用例的**选项是完整可跑的**（provider / tools / modelConfig 都给齐）：删掉直连侧那条拒绝，
  // 它会一路跑完 `end_turn` 而不是撞上别的错——于是红的是「它居然跑完了」，不是「它报错了」。
  const runnable = withSeed({
    provider: createFakeProvider([{ content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }]),
    tools: [],
    executeTool: async () => "ok",
    // #498 S3 A2b：种子的规位家是 `config.input.initialUserMessage`——这里经夹具翻译，下面两次调用
    // 都直接 `...runnable` 展开（写法一字不改，引擎看到的是新家）。
    seed: "go",
    modelConfig: { resolve: async () => ({ contextWindowTokens: 100000, maxOutputTokens: 1024 }) },
    // #498 S3 A23a：`completion` 的规位家是 `config.run.completion`（与 `wrapup` 同一条纪律：
    // 并进**同一个** `config` 容器，别造第二个键）。
    config: { run: { completion: false } },
    wrapup: false,
  });
  const directError = await runToolLoop({
    ...runnable,
    session: { id: "run-direct-session-resume", resume: true },
  }).then(() => null, (caught) => caught);
  assert.equal(directError instanceof TypeError, true, "直连也不许静默接受 `session.resume`");
  assert.equal(
    directError.message,
    "session.resume is not accepted: session is data only"
      + " (pass it as config.run.resume; the flat top-level spelling was retired in 0.28)",
  );
  assert.equal(directError.via, "direct", "直连侧抛的是语义相（via:\"direct\"）");

  // 同一道闸口也覆盖扁平 `session`（它就是顶层选项，不是第二个户口）。
  // #531：`config.metadata.session` 那个叶子已被拆掉 ⇒ 规位当场拒；#551 把那句判词换成
  // **点名载荷的家**（甲裁决：载荷住 `config.folding.context.session`，顶层 `session` 只做容器）。
  const viaConfig = await runToolLoop({
    ...runnable,
    config: { metadata: { session: { id: "run-direct-session-resume", resume: true } } },
  }).then(() => null, (caught) => caught);
  assert.equal(viaConfig instanceof TypeError, true);
  assert.equal(
    viaConfig.message,
    "config.metadata.session: the opaque per-run payload's home is config.folding.context.session"
      + " (the fold-context shell's reserved key — the engine hands it to executeTool as"
      + " context.session); the top-level `session` option is the run identity container"
      + " (session.id / session.modelSlot / session.initialMessages), not a payload home",
    "`config.metadata.session` 已闭门，且判词点名载荷的家（#551 甲）",
  );

  // 对照：同一个 `session` 不带 `resume` 照常过（这不是「一律拒绝 session」）。
  const ok = await runToolLoop({
    ...runnable,
    session: { id: "run-direct-session-plain" },
  });
  assert.equal(ok.termination.reason, "end_turn");
});
