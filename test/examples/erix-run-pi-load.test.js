// pi 加载自证：用 pi 自己的扩展装载器（jiti + 虚拟模块）加载 examples/pi-extension/erix-run.ts，
// 断言它作为 pi 扩展被接受、erix_run 注册成功、参数 schema 正确，并且 execute() 在装配期失败
// （cwd 不存在）时返回的是 isError 结果而不是抛错——即「不崩 pi」。
//
// 找不到已安装的 pi（@earendil-works/pi-coding-agent）时整文件跳过：本仓零依赖，
// 不能为了这条断言引入 npm 依赖。查找顺序：
//   PI_CODING_AGENT_ROOT → 常见全局安装路径 → import.meta.resolve("@earendil-works/pi-coding-agent")

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { makeTmp } from "../helpers/tmp.js";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// issue #261127-12：`STRATEGY_NAMES` 已删（删名字形态），不再从 erix-run-core 导入。
import { SYNC_RESULT_FIELDS } from "../../examples/pi-extension/erix-run-jobs.js";
import { assertMachineReadableResult } from "./plain-data.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.join(here, "..", "..", "examples", "pi-extension", "erix-run.ts");

function findPiCodingAgentRoot() {
  const candidates = [];
  if (process.env.PI_CODING_AGENT_ROOT) {
    candidates.push(process.env.PI_CODING_AGENT_ROOT);
  }
  const globalRoots = [
    path.join(homedir(), ".npm-global/lib/node_modules"),
    "/usr/local/lib/node_modules",
    "/usr/lib/node_modules",
  ];
  for (const root of globalRoots) {
    candidates.push(path.join(root, "@earendil-works/pi-coding-agent"));
    candidates.push(path.join(root, "@agegr/pi-web/node_modules/@earendil-works/pi-coding-agent"));
  }
  const hit = candidates.find((candidate) => existsSync(path.join(candidate, "dist/core/extensions/loader.js")));
  if (hit !== undefined) return hit;
  try {
    const resolved = import.meta.resolve("@earendil-works/pi-coding-agent");
    if (typeof resolved === "string" && resolved.startsWith("file:")) {
      const file = fileURLToPath(resolved);
      const root = path.resolve(path.dirname(file), "..", "..", "..");
      if (existsSync(path.join(root, "dist/core/extensions/loader.js"))) return root;
    }
  } catch {
    // 裸包名不可解析：由调用方跳过
  }
  return undefined;
}

const piRoot = findPiCodingAgentRoot();

test("pi 装载器能加载 erix-run.ts 并注册 erix_run（离线，不触网）", {
  skip: piRoot === undefined ? "找不到已安装的 @earendil-works/pi-coding-agent（设 PI_CODING_AGENT_ROOT 指向安装目录）" : false,
}, async () => {
  const loader = await import(new URL("dist/core/extensions/loader.js", `file://${piRoot}/`).href);
  const runtime = loader.createExtensionRuntime();
  const loaded = await loader.loadExtensions([extensionPath], process.cwd(), undefined, runtime);

  assert.deepEqual(loaded.errors ?? [], [], "扩展装载阶段不能有错误（jiti 转译 / 依赖解析都在这一步暴露）");
  assert.equal(loaded.extensions?.length, 1);
  const tools = loaded.extensions[0].tools;
  const names = tools instanceof Map ? [...tools.keys()] : Object.keys(tools ?? {});
  assert.deepEqual(names, ["erix_run"]);

  const entry = tools instanceof Map ? tools.get("erix_run") : tools.erix_run;
  const definition = entry?.definition ?? entry;
  assert.equal(definition.name, "erix_run");
  assert.equal(typeof definition.execute, "function");
  assert.equal(definition.executionMode, "sequential", "内层 run 是重活，必须串行");
  assert.equal(definition.annotations?.readOnlyHint, false);
  assert.equal(definition.annotations?.destructiveHint, true);

  const schema = definition.parameters;
  assert.equal(schema.type, "object");
  // #234 R2：同一个工具加 action 参数 ⇒ task/cwd 在 schema 层不再硬 required
  // （否则 action:"status" 这种查询调用会被 schema 拦住）。必填性改由运行时报错守：
  // parseRunParams 在**派工分支**里同步校验，坏参数当场返回 ok:false + error.code。
  assert.equal(schema.required, undefined, "#234 之后参数面全可选（必填性移到运行时）");
  assert.equal(schema.properties.task.type, "string");
  assert.equal(schema.properties.cwd.type, "string");
  // issue #261127-12（BREAKING）：`strategy` 参数面已删（删名字形态，引擎只接受策略对象）。
  assert.equal(Object.hasOwn(schema.properties, "strategy"), false, "strategy 已从参数面删除");
  assert.equal(schema.properties.maxRounds.minimum, 1);
  assert.equal(typeof schema.properties.timeoutMs.maximum, "number");
  assert.equal(typeof definition.outputSchema, "object", "结构化结果要有 outputSchema");
  // #207：新增的参数面（**maxExtensions 的最低值是 0**，不是 1）
  assert.equal(schema.properties.sessionDir.type, "string");
  assert.equal(schema.properties.transcript.type, "string");
  assert.equal(schema.properties.maxExtensions.minimum, 0, "0 = 关掉扩轮是有效配置，schema 不能卡成正整数");
  assert.equal(schema.properties.maxRoundsCap.minimum, 1);
  assert.equal(schema.properties.extensionStep.minimum, 1);
  // #1295：成本面两个旋钮的参数面。边界值必须写给 schema（exclusiveMinimum 0：r=0 不是「永不折」，
  // 是坏参数；maximum 1：超过预算才折没有意义）；不传 = 引擎缺省这条也必须写在模型看得见处。
  assert.equal(schema.properties.budgetTokens.type, "integer");
  assert.equal(schema.properties.budgetTokens.minimum, 1);
  assert.match(schema.properties.budgetTokens.description, /config\.folding\.context\.budgetTokens/u);
  assert.match(schema.properties.budgetTokens.description, /不传 = 引擎缺省/u);
  assert.equal(schema.properties.foldAtRatio.type, "number");
  assert.equal(schema.properties.foldAtRatio.exclusiveMinimum, 0);
  assert.equal(schema.properties.foldAtRatio.maximum, 1);
  assert.match(schema.properties.foldAtRatio.description, /foldAtRatio/u);
  assert.match(schema.properties.foldAtRatio.description, /不传 = 引擎缺省/u);
  // issue #1338：终稿核验开关（finalGuard / finalGuardTimeoutMs）已从参数面删除，这里改钉**活着的那两个
  // 交付物开关**：闸门口径（verified / unverified+deliverables_failed / skipped+no_checks）与
  // 「独立可用」必须写在模型看得见的 description 里，否则它只会以为「不传就是没得验」。
  assert.equal(schema.properties.finalGuard, undefined, "finalGuard 参数已随 guard 退役");
  assert.equal(schema.properties.finalGuardTimeoutMs, undefined, "finalGuardTimeoutMs 已随 guard 退役");
  assert.equal(schema.properties.requireDeliverable.type, "boolean");
  assert.match(schema.properties.requireDeliverable.description, /默认关/u);
  assert.match(schema.properties.requireDeliverable.description, /deliverables_failed/u);
  assert.match(schema.properties.requireDeliverable.description, /独立可用/u);
  assert.match(
    schema.properties.requireDeliverable.description,
    /deliverables_unverified/u,
    "停机改写口径要给模型看得见",
  );
  assert.match(schema.properties.deliverablePaths.description, /独立可用/u);
  assert.equal(schema.properties.deliverablePaths.maxItems, 20);
  for (const key of ["sessionDir", "transcript", "maxExtensions", "maxRoundsCap", "extensionStep",
    "requireDeliverable", "deliverablePaths", "budgetTokens", "foldAtRatio"]) {
    assert.equal(schema.properties[key].description.length > 20, true, `${key} 要给模型看得见的说明`);
  }
  // #234：异步与查询参数面
  assert.equal(schema.properties.async.type, "boolean", "async 必须是布尔（#1144：缺省 true = 异步派工，显式 false 才同步）");
  // #1144：缺省值翻成异步 —— 对调用方是破坏性变更，而模型只能从**这份 description** 得知它。
  // 钉字面而不是钉 README：README 不在运行时面上，漂了不会有人报。
  assert.match(schema.properties.async.description, /缺省 true/, "#1144：async 的说明必须写明缺省就是异步派工");
  assert.match(schema.properties.async.description, /必须显式传 false/, "#1144：还要给出拿到旧同步语义的具体写法");
  assert.doesNotMatch(schema.properties.async.description, /缺省 false/, "#1144：不能留下「缺省 false」的旧陈述");
  assert.equal(schema.properties.quiet.type, "boolean");
  // issue #753 C2：`action` 加 `steer`（往**还活着的后台 run** 的内存收件箱投一句话），
  // `message` 是它的正文。enum 是这份 schema 的 golden，新增一个取值就要在这里登记一次。
  assert.deepEqual(schema.properties.action.enum, ["status", "result", "list", "cancel", "steer"]);
  assert.equal(schema.properties.runId.type, "string");
  assert.equal(schema.properties.message.type, "string", "message 是 steer 的正文（字符串）");
  // 拒绝面与「同步 run 发不了 steer」这两条必须写给模型看，否则它会对着同步 run 反复发 steer。
  assert.match(schema.properties.action.description, /steer_unavailable/u);
  assert.match(schema.properties.message.description, /轮边界/u);
  for (const key of ["async", "quiet", "action", "runId", "message"]) {
    assert.equal(schema.properties[key].description.length > 20, true, `${key} 要给模型看得见的说明`);
  }
  // #207 R2：续跑参数面。描述里必须把「三种坐标 + 不静默起新 run」写给模型看——
  // 模型只有从描述里知道 resume 收什么、错了报什么码，才可能把 handle 用回去。
  assert.equal(schema.properties.resume.type, "string", "resume 是字符串坐标（runId / status.json / transcript）");
  assert.equal(schema.properties.resume.description.length > 20, true, "resume 要给模型看得见的说明");
  assert.match(schema.properties.resume.description, /resume_not_found/u);
  assert.match(schema.properties.resume.description, /status\.json/u);
  assert.match(schema.properties.resume.description, /transcript/u);
  // #234：outputSchema 仍只描述同步终局面（异步句柄与 action 结果的可机读数据在 details）
  assert.equal("kind" in (definition.outputSchema.properties ?? {}), false,
    "异步面不能把同步终局的 17 个字段（#277 后含 verification/error，#1342 后含 roundsScope/usageScope）改软");
  // —— issue #277 的锚点（主看守，先跑）：把「真值源派生的字段表」与「已发布的 outputSchema 承诺」绑在一起。
  // 方向 = SYNC_RESULT_FIELDS ⊆ schema.properties 的键（schema 是承诺的下限，视图允许额外给运行时事实）：
  //   ① 从 schema 删一个键 → 本锚点红；② 真值源（core 的两个载荷构造器）加一个字段而 schema 不补 → 也红。
  // 为什么必须是**派生值**而不是又一份写死清单：#276 之前两个面都是手抄，#276 只修了异步视图，
  // 本单修的是 schema——只钉一份写死的键清单，下次上游加字段仍然会逐处漏。
  assert.deepEqual(
    [...SYNC_RESULT_FIELDS].sort(),
    [...SYNC_RESULT_FIELDS].filter((field) => field in (definition.outputSchema.properties ?? {})).sort(),
    `这些同步终局字段真值源在返、异步视图在投，而 outputSchema 没声明（按 schema 读的宿主看不见它们）：`
    + SYNC_RESULT_FIELDS
      .filter((field) => !(field in (definition.outputSchema.properties ?? {})))
      .join(","),
  );
  // #207 R4：返回面形状（artifacts 可空，但不允许缺）。
  // #277：下面这份写死清单是上面那条锚点的**镜像**（13 键 → 15 键：补 `verification`、`error`）；
  // 它还能钉住另一个方向——schema 多声明一个真值源不返的键时，锚点不红、它红。
  // issue #1342：再 +2 键（15 → 17）：`roundsScope` / `usageScope` 是口径范围说明键，真值源在返、
  // 锚点自己就把它探进来了——本清单跟着长，是#276/#277 那套「镜像」预期行为，不是手抄漂移。
  assert.deepEqual(
    Object.keys(definition.outputSchema.properties).sort(),
    ["aborted", "artifacts", "diagnostics", "error", "extensionCount", "finalText", "maxExtensions",
      "ok", "resumable", "rounds", "roundsScope", "termination", "timeout", "truncated", "usage",
      "usageScope", "verification"],
  );
  assert.equal("artifacts" in definition.outputSchema.properties, true);

  // #277：新补的两键形状——都是 Optional（error 只在抛错路径、verification 在早退路径可以是 undefined），
  // 已有键的必填性一字未动（additive）。
  const outProps = definition.outputSchema.properties;
  const outRequired = definition.outputSchema.required ?? [];
  for (const field of ["verification", "error"]) {
    assert.equal(field in outProps, true, `#277：${field} 必须在 outputSchema 里`);
    assert.equal(outRequired.includes(field), false, `#277：${field} 是 Optional，不能把缺省语义改软`);
  }
  assert.equal(outProps.verification.properties.status.type, "string");
  assert.deepEqual(Object.keys(outProps.error.properties).sort(), ["code", "message", "name", "stage"]);
  for (const field of ["ok", "finalText", "rounds", "truncated", "usage", "termination",
    "timeout", "aborted", "artifacts", "extensionCount", "maxExtensions", "resumable"]) {
    assert.equal(outRequired.includes(field), true, `#277 只许加键：${field} 的必填性不得被改软`);
  }

  // issue #1342：两个口径说明键也要有模型看得见的承诺。都是 Optional：成功载荷恒在场，
  // 而抛错路径（`buildErrorPayload`）不给 ⇒ 必填就是把错误路径报成 schema 违反（#277 同口径）。
  // 值内容本身（"identity" / "lastInvocation"）在 examples/pi-extension/erix-run-status-scope-270102.test.mjs 钉死。
  for (const field of ["roundsScope", "usageScope"]) {
    assert.equal(field in outProps, true, `#1342：${field} 必须在 outputSchema 里（按 schema 读的宿主看不见口径就仍会算错总成本）`);
    assert.equal(outRequired.includes(field), false, `#1342：${field} 是 Optional（错误路径不给）`);
    assert.equal(outProps[field].description.length > 20, true, `#1342：${field} 要给模型看得见的说明`);
  }
  assert.match(outProps.roundsScope.description, /identity/u, "roundsScope 的说明要写出那个常量值");
  assert.match(outProps.usageScope.description, /lastInvocation/u, "usageScope 的说明要写出那个常量值");
  assert.match(definition.description, /#1342/u, "工具描述要让模型知道两套口径（否则它仍会把 status 的 usage 当总量）");

  // execute() 的失败路径：参数不合法时返回 isError 结果（docs：failure that still carries data 用 isError，别抛）
  const updates = [];
  const result = await definition.execute(
    "tc-1",
    { task: "做点什么", cwd: path.join(tmpdir(), "no-such-dir-erix-run-pi") },
    new AbortController().signal,
    (partial) => updates.push(partial),
    { signal: undefined, cwd: process.cwd(), mode: "print", hasUI: false },
  );

  assert.equal(result.isError, true);
  assert.ok(Array.isArray(result.content) && result.content[0]?.type === "text");
  assert.match(result.content[0].text, /cwd 不存在/u);
  assert.equal(result.structuredContent?.ok, false);
  assert.equal(result.structuredContent?.error?.code, "bad_cwd");
  assert.equal(result.structuredContent?.termination?.reason, "failed");
  assert.deepEqual(result.structuredContent?.usage, { input_tokens: 0, output_tokens: 0 });
  // #207 R4：装配期失败也要带齐决策事实（字段形状恒成立，未落盘就是 null）
  assert.deepEqual(result.structuredContent?.artifacts, { transcriptPath: null, judgeLogPath: null });
  assert.equal(result.structuredContent?.extensionCount, 0);
  assert.equal(result.structuredContent?.maxExtensions, 0);
  assert.equal(result.structuredContent?.resumable, false);
  assert.ok(updates.length >= 1, "进度通道（onUpdate）至少要收到终局播报");
  assert.equal("usage" in result, false, "没有真实模型用量时不编造 usage");

  // #234 R2：action 面在 pi 装载下也能走（可机读数据在 details，不靠 structuredContent）
  const listed = await definition.execute(
    "tc-list", { action: "list" }, new AbortController().signal, undefined,
    { signal: undefined, cwd: process.cwd(), mode: "print", hasUI: false, isIdle: () => true, sessionManager: { getSessionId: () => "t" } },
  );
  assert.notEqual(listed.isError, true, "list 是查询，不是错误");
  assert.equal(listed.details?.kind, "list");
  assert.ok(Array.isArray(listed.details?.jobs), "details 要带可机读的 job 列表");

  const ghost = await definition.execute(
    "tc-status", { action: "status", runId: "no-such-run-234" }, new AbortController().signal, undefined,
    { signal: undefined, cwd: process.cwd(), mode: "print", hasUI: false, isIdle: () => true, sessionManager: { getSessionId: () => "t" } },
  );
  assert.equal(ghost.isError, true, "查不存在的 run 要报 isError，别让模型当成查到了");
  assert.equal(ghost.details?.kind, "unknown-run");

  // #234 R1：async:true 但参数非法 → 与同步面**同一个形状**（ok:false + error.code），不是「内部异常」
  const badAsync = await definition.execute(
    "tc-bad-async",
    { task: "t", cwd: path.join(tmpdir(), "no-such-dir-234-async"), async: true },
    new AbortController().signal, undefined,
    { signal: undefined, cwd: process.cwd(), mode: "print", hasUI: false, isIdle: () => true, sessionManager: { getSessionId: () => "t" } },
  );
  assert.equal(badAsync.isError, true);
  assert.equal(badAsync.structuredContent?.error?.code, "bad_cwd", "坏参数的异步派工必须退回同步面形状");
  assert.equal(badAsync.details?.crashed, undefined, "参数错不该被当成扩展崩掉");

  // 目录形态（~/.pi/agent/extensions/erix-run/ 的装法）：入口是 index.ts，只能注册一次
  const dirRuntime = loader.createExtensionRuntime();
  const loadedDir = await loader.loadExtensions(
    [path.join(extensionPath, "..")],
    process.cwd(),
    undefined,
    dirRuntime,
  );
  assert.deepEqual(loadedDir.errors ?? [], []);
  assert.equal(loadedDir.extensions?.length, 1, "整个目录只能被当成一条扩展加载");
  const dirTools = loadedDir.extensions[0].tools;
  const dirNames = dirTools instanceof Map ? [...dirTools.keys()] : Object.keys(dirTools ?? {});
  assert.deepEqual(dirNames, ["erix_run"], "index.ts 入口不得把 erix_run 注册两次");
});

// ---------------------------------------------------------------------------
// #237：真装载器 + 真 `execute()` 下，**每一条返回路径**交出去的 details 都必须可序列化。
// 上面的离线用例测的是形状层（erix-run-format.js）；这一条测的是**接线**：
// execute() 把 outcome 交给 details / structuredContent 的那几行本身。
// 缺陷原文是 pi 在真进程里序列化 details 时抛 `Converting circular structure to JSON`，
// 而活对象 `job`（AbortController / 定时器 / 未结算 promise）就藏在派工返回值里。
// 内层库指到一个不存在的路径 → 后台 run 立刻以 lib_missing 终局（离线、不花模型钱）。
// ---------------------------------------------------------------------------

test("#237：execute() 每条返回路径的 details 都可 JSON 序列化（真装载器 + 真 execute）", {
  skip: piRoot === undefined ? "找不到已安装的 @earendil-works/pi-coding-agent（设 PI_CODING_AGENT_ROOT 指向安装目录）" : false,
}, async () => {
  const previousLib = process.env.ERIX_AGENT_LIB;
  process.env.ERIX_AGENT_LIB = path.join(tmpdir(), "no-such-erix-agent-lib-237");
  try {
    const loader = await import(new URL("dist/core/extensions/loader.js", `file://${piRoot}/`).href);
    const loaded = await loader.loadExtensions([extensionPath], process.cwd(), undefined, loader.createExtensionRuntime());
    assert.deepEqual(loaded.errors ?? [], []);
    const entry = loaded.extensions[0].tools.get("erix_run");
    const definition = entry?.definition ?? entry;

    const work = await makeTmp("erix-run-details-pi-");
    const sess = await makeTmp("erix-run-details-pi-sess-");
    const ctx = {
      signal: undefined, cwd: process.cwd(), mode: "rpc", hasUI: false,
      isIdle: () => true, sessionManager: { getSessionId: () => "t-237" },
    };
    const call = (id, params) => definition.execute(id, params, new AbortController().signal, undefined, ctx);

    const cases = [];
    const started = await call("p-started", {
      task: "t", cwd: work, sessionDir: sess, async: true, timeoutMs: 1_000, maxRounds: 2,
    });
    cases.push(["started(async:true)", started]);
    const runId = started.details?.handle?.runId;
    assert.equal(typeof runId, "string", "派工必须回句柄，details.handle.runId 是可机读的 runId");
    assert.deepEqual(Object.keys(started.details).sort(), ["handle", "kind"], "details 只有 {kind, handle}，没有活对象 job");
    assert.equal("job" in started.details, false, "#237 的原始缺陷就是 details 里混进了 job");

    cases.push(["status", await call("p-status", { action: "status", runId })]);
    cases.push(["cancel", await call("p-cancel", { action: "cancel", runId })]);
    cases.push(["result", await call("p-result", { action: "result", runId })]);
    cases.push(["list", await call("p-list", { action: "list" })]);
    cases.push(["unknown-run", await call("p-ghost", { action: "status", runId: "ghost-237" })]);
    cases.push(["error(bad_params)", await call("p-badparams", { action: "status" })]);
    cases.push(["sync(装配期失败)", await call("p-sync", { task: "t", cwd: path.join(tmpdir(), "no-such-dir-237-sync") })]);

    for (const [label, result] of cases) {
      assertMachineReadableResult(result, `pi execute(): ${label}`);
      // 异步面（句柄与 action 结果）的 details 必须带 kind；同步面的 details 就是 #207 那份
      // 终局载荷（有 outputSchema / structuredContent，本来就没有 kind），别拿异步面的形状卡它。
      if (result.structuredContent === undefined && result.details?.crashed !== true) {
        assert.equal(typeof result.details?.kind, "string", `${label}: details.kind 必须是字符串`);
      }
      assert.equal("job" in (result.details ?? {}), false, `${label}: details 里不许出现 job`);
    }

    // 取消这条 run 之后必须走到终局（后台 run 与扩展同进程，别把它留成 running）
    const settled = await call("p-final", { action: "status", runId });
    assert.equal(settled.details?.view?.status, "aborted", `取消后状态必须是 aborted，实测 ${settled.details?.view?.status}`);
    if (previousLib === undefined) delete process.env.ERIX_AGENT_LIB;
    else process.env.ERIX_AGENT_LIB = previousLib;
  } finally {
    if (previousLib === undefined) delete process.env.ERIX_AGENT_LIB;
    else process.env.ERIX_AGENT_LIB = previousLib;
  }
});
