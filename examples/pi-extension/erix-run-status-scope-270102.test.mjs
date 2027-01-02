// issue #1342：erix_run status 的**口径范围标注**（`rounds` = 身份轮号累计，`usage` / `elapsedMs` =
// 只算本次宿主调用）的用例。
//
// 现场（取证样本 `~/.erix/sessions/261231-09-1347-7/`，同一 sessionDir 续跑 5 段）：同一份
// status.json 里 `rounds=369` 是**跨 resume 累计**的身份轮号高水位，而 `usage.input_tokens=1.27M` /
// `elapsedMs=229s` 只是**最后一段**——账本逐轮累加实为 41.4M input、首轮→末轮跨度 10,709s
// ⇒ 谁按 status 算成本都低估一个数量级（32×）。
//
// 本单选的是 issue「建议 3」这条最省事的修法：status 里给出说明键，让读的人知道要自己去账本累加。
// **不发明数值键**（「本段轮数」只在逐轮事件 `round_end.budget.runRounds` 里，「会话总成本」无事实来源）。
//
// 跑法：node --test examples/pi-extension/erix-run-status-scope-270102.test.mjs
// 零依赖红线：只用 node: 内置 + 相对路径；纯 ESM；全程离线、不打模型。

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildErrorPayload, buildSuccessPayload } from "./erix-run-core.js";
import {
  SYNC_RESULT_FIELDS,
  TERMINAL_FIELD_SHAPES,
  UNPROJECTED_SYNC_FIELDS,
  jobView,
} from "./erix-run-jobs.js";

/** `buildSuccessPayload` 的最小入参（与 jobs.js 装载期探针同源，纯函数不碰 fs）。 */
const PAYLOAD_INPUT = {
  timeout: false,
  aborted: false,
  observerErrors: [],
  metadataEvents: [],
  ledgerErrors: [],
  persistenceErrors: [],
  deliverableBlindEvents: [],
  context: { sessionDir: "/tmp/erix-1342", runId: "261231-09-1347-7-r5" },
};

/** 一次「第 5 段续跑」的引擎返回值：身份轮号 369（累计），本段 usage 只有 1.27M。 */
const RESUMED_RESULT = {
  finalText: "第 5 段收尾",
  rounds: 369,
  usage: { input_tokens: 1_273_833, output_tokens: 41_002 },
  termination: { reason: "end_turn" },
  verification: { status: "verified" },
};

/** 造一个已结算的 job（字段与 `createAsyncRuntime` 派工时的真实 job 同族，只留视图要读的）。 */
function settledJob(payload, { startedAt = 1_767_000_000_000, elapsedMs = 229_072 } = {}) {
  return {
    runId: "261231-09-1347-7",
    status: "completed",
    cwd: "/tmp/erix-1342",
    sessionDir: "/tmp/erix-1342",
    model: null,
    modelRequested: null,
    maxRounds: 40,
    timeoutMs: 600_000,
    quiet: false,
    createdAt: new Date(startedAt - 1000).toISOString(),
    startedAt,
    finishedAt: startedAt + elapsedMs,
    progress: [],
    steerInbox: [],
    steerLog: [],
    steerCount: 0,
    timedOut: false,
    persistence: {
      transcriptPath: "/tmp/erix-1342/transcripts/261231-09-1347-7.jsonl",
      judgeLogPath: null,
    },
    payload,
  };
}

test("#1342 ①：buildSuccessPayload 标出 rounds 是身份轮号、usage 只算本次调用", () => {
  const payload = buildSuccessPayload(RESUMED_RESULT, PAYLOAD_INPUT);

  assert.equal(payload.roundsScope, "identity",
    `rounds 是跨 resume 累计的身份轮号高水位（resume-manager 从账本恢复），必须标 identity；实测 ${JSON.stringify(payload.roundsScope)}`);
  assert.equal(payload.usageScope, "lastInvocation",
    `usage 每次 runToolLoop 从 0 起 ⇒ 只算本次调用，必须标 lastInvocation；实测 ${JSON.stringify(payload.usageScope)}`);

  // 键名/键值是契约本身（issue 里固定的两个名字），钉死防止被顺手改名。
  assert.ok("roundsScope" in payload && "usageScope" in payload,
    `两个说明键都要在场，实际键=${Object.keys(payload).join(",")}`);
});

test("#1342 ②：jobView 标出 elapsedMs 只算本次宿主调用", () => {
  const view = jobView(settledJob(buildSuccessPayload(RESUMED_RESULT, PAYLOAD_INPUT)));

  assert.equal(view.elapsedMsScope, "lastInvocation",
    `elapsedMs 起表在派工、停表在结算 ⇒ 本次宿主调用；实测 ${JSON.stringify(view.elapsedMsScope)}`);
  assert.equal(view.elapsedMs, 229_072, "数值本身不动（additive：只标注口径，不改既有值）");

  // 同一份说明要能在 action:"result" / action:"status" / status.json 三处读到，
  // 而三处都是 jobView 的投影 ⇒ 视图里有 = 三处都有（status.json 由 writeStatusFile 落这份视图）。
  for (const key of ["roundsScope", "usageScope", "elapsedMsScope"]) {
    assert.ok(Object.hasOwn(view, key), `视图必须恒在场地自带 ${key}，实际键=${Object.keys(view).join(",")}`);
  }
  assert.equal(view.roundsScope, "identity");
  assert.equal(view.usageScope, "lastInvocation");
});

test("#1342 ③：rounds 仍是身份轮号（累计值原样透传，没被改成「本段轮数」，也没造无事实来源的键）", () => {
  const payload = buildSuccessPayload(RESUMED_RESULT, PAYLOAD_INPUT);

  // 引擎给的是账本最大轮号（369），载荷必须一字不改地透传它——修法只加说明键，不改数值口径。
  assert.equal(payload.rounds, RESUMED_RESULT.rounds,
    "rounds 必须还是身份轮号高水位，不能被改成单段轮数（那会让跨段查询丢掉累计值）");
  assert.equal(payload.roundsScope, "identity", "口径标 identity 的同时数值仍是累计值");

  // usage 数值同样原样透传（本段那份），只是被标了范围。
  assert.deepEqual(payload.usage, RESUMED_RESULT.usage, "usage 数值仍是本次调用的账，不被累加/改写");
  assert.equal(payload.usageScope, "lastInvocation");

  // 反向看守：**没有事实来源就不造键**。「本段轮数」住在逐轮事件 `round_end.budget.runRounds`，
  // 「整个 sessionDir 的总成本」要读的人自己逐轮累加 ⇒ 这两个键不许在这里凭空出现。
  for (const invented of ["runRounds", "totalUsage", "sessionUsage", "totalRounds", "usageIsPerInvocation"]) {
    assert.equal(invented in payload, false,
      `${invented} 无事实来源，不许造（无事实不造键）；实际键=${Object.keys(payload).join(",")}`);
  }
});

test("#1342 ④：抛错路径同样只报本次调用（视图仍带口径常量），且 #276 的字段表看守继续成立", () => {
  // 抛错载荷自己没有这两个键（引擎只在这条路径给 error.usage/rounds，口径与成功路径同），
  // 但视图层的口径是恒定事实 ⇒ 三处异步面照样恒在场，读的人不会在失败态丢说明。
  const view = jobView(settledJob(buildErrorPayload(new Error("#1342 boom"), PAYLOAD_INPUT)));
  assert.equal(view.roundsScope, "identity");
  assert.equal(view.usageScope, "lastInvocation");
  assert.equal(view.elapsedMsScope, "lastInvocation");

  // 新键是从 core 真值源**派生**进字段表的（#276 R2①），并且都登记了投影口径（#276 R2②）：
  // 漏登记就是 UNPROJECTED_SYNC_FIELDS 非空 = 缺陷。
  assert.ok(SYNC_RESULT_FIELDS.includes("roundsScope") && SYNC_RESULT_FIELDS.includes("usageScope"),
    `两个说明键要进派生字段表，否则三处异步面读不到；实测=${SYNC_RESULT_FIELDS.join(",")}`);
  assert.equal(typeof TERMINAL_FIELD_SHAPES.roundsScope, "function", "roundsScope 必须登记投影口径");
  assert.equal(typeof TERMINAL_FIELD_SHAPES.usageScope, "function", "usageScope 必须登记投影口径");
  assert.deepEqual([...UNPROJECTED_SYNC_FIELDS], [],
    `未登记投影口径的字段=${UNPROJECTED_SYNC_FIELDS.join(",")}`);
});
