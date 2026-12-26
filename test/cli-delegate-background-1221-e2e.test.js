// @ts-check
// issue #1221 的**离线 e2e**：`background` 必须经**真实 CLI 宿主装配**的 `runChild` 投递下去。
//
// 已有单测 `test/tools-delegate-background-1221.test.js` 用的是**假** `runChild`，只能证明
// 「库把 `background: true` 放进了 request」；它证明不了「真宿主的 `runChild` 真收到了这个键」
// （装配层的接线坏了单测照旧绿）。这里补的就是这一段：`createCliDelegation`（真 CLI 装配）
// → 真 `runToolLoop`（脚本化假 provider，零网络）→ 断言真宿主的 `runChild` 收到 `background: true`、
// 子 run 照旧跑完、名册落终态。
//
// **为什么中间要夹一层 spy**：`createCliDelegation` 内部把 `runChild` 直接闭包传给了
// `createDelegateTool`，返回值上虽然有 `runChild`，但**没有**任何口子能观察「库递给它的那个
// request」（给返回值上的属性打补丁换不掉内部闭包里那份引用）。所以做法是：
//   1. 用 `createCliDelegation(...)` 装配出真实例，拿到它返回的**真** `delegation.runChild`；
//   2. 再用 `createDelegateTool` 装一个测试用的 delegate 工具，`runChild` 传一个**只记录再转发**
//      的 spy：`(request) => { seen.push(request); return delegation.runChild(request); }`；
//      `rosterDir` 用同一个 `delegation.rosterDir`，`cwdFor` 与 CLI 同口径
//      （`(requested) => path.resolve(requested ?? root)`，保证名册里的 cwd 与实际一致），
//      `notifyParent` 走空函数（离线测试不要通知）。
// 于是「真 CLI 宿主 runChild + 真库 delegate 工具 + 真嵌套 runToolLoop + 假 provider」整条链都是
// 真的，只有中间夹了一层记录用的 spy——spy 不改 request，也拿不到任何裁决权。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { createCliDelegation } from "../bin/delegation.js";
import { createDelegateTool } from "../src/tools/delegation/tool.js";
import { readRecord } from "../src/tools/delegation/roster.js";
import { makeTmp } from "./helpers/tmp.js";

/** 与 `bin/delegation.js` 的子 run 提示词同一句标记：父子脚本按它分流。 */
const CHILD_MARKER = "你是 erix 的子 run";
/** 子 provider 脚本给的终稿：两条测试都拿它逐字比对。 */
const CHILD_FINAL_TEXT = "任务已完成：e2e-pong";

/**
 * 脚本化假 provider：按系统提示里的子 run 标记分流父子脚本，并记下每次请求（含 `toolNames`）。
 * 只走 `chat`（`chatStream` 委托给它），零网络、零真实 `~/.erix`。
 *
 * @param {{ parentScript?: any[], childScript?: any[] }} scripts
 */
function createRoutingFakeProvider({ parentScript = [], childScript = [] }) {
  const requests = [];
  const index = { parent: 0, child: 0 };

  const chat = (request) => {
    const raw = JSON.stringify(request);
    const isChild = raw.includes(CHILD_MARKER);
    const last = request.messages?.[request.messages.length - 1];
    let parsedLast = null;
    try {
      parsedLast = JSON.parse(last?.content ?? "[]");
    } catch {
      parsedLast = last?.content ?? null;
    }
    requests.push({
      role: isChild ? "child" : "parent",
      raw,
      system: request.systemPrompt ?? request.system ?? "",
      toolNames: (request.tools ?? []).map((tool) => tool.name),
    });
    const which = isChild ? "child" : "parent";
    const script = isChild ? childScript : parentScript;
    const step = script[index[which]];
    if (step === undefined) {
      throw new Error(`${which} 脚本已用尽（第 ${index[which] + 1} 次调用没有更多步骤）`);
    }
    index[which] += 1;
    return Promise.resolve({
      content: step.content ?? [],
      stopReason: step.stopReason ?? "end_turn",
    });
  };

  return {
    chat,
    chatStream: (request) => chat(request),
    requests,
  };
}

/**
 * 轮询到条件成立并把谓词的返回值交出去；超时按失败抛。
 *
 * @param {() => boolean | null | undefined | any} predicate
 */
async function waitFor(predicate, { timeoutMs = 10_000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error("waitFor 超时：条件一直不成立");
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

/**
 * 装配真 CLI 宿主 + 测试用 delegate 工具（spy 只记录再转发）。
 *
 * @param {{ root: string, provider: any, seen: any[] }} options
 */
function assemble(options) {
  const { root, provider, seen } = options;
  const delegationDir = path.join(root, "delegation");
  // —— 真 CLI 宿主装配（与 bin/cli.js 走的是同一个工厂）——
  const delegation = createCliDelegation({
    buildProvider: () => provider,
    config: { model: "fake-model", maxOutputTokens: 1000 },
    cwd: root,
    todo: false,
    notesDir: path.join(root, "notes"),
    rosterDir: delegationDir,
    maxRounds: 4,
    notify: () => {},
    childToolOutput: () => {},
  });
  // —— 测试用的 delegate 工具：runChild 换成「记录 + 原样转发到真宿主」的 spy ——
  const delegate = createDelegateTool({
    runChild: (request) => {
      seen.push(request);
      return delegation.runChild(request);
    },
    rosterDir: delegation.rosterDir,
    // 与 CLI 的 `cwdFor` 同口径：不传 cwd 时落回父树根，名册里的 cwd 与实际生效值一致。
    cwdFor: (requested) => path.resolve(requested ?? root),
    notifyParent: () => {},
  });
  return { delegation, delegate };
}

/** 子脚本：先真跑一个工具（证明确实进了嵌套 runToolLoop），再给逐字终稿。 */
function childScript(childFile) {
  return [
    {
      content: [{
        type: "tool_use",
        id: "bg-1221-child-tool-1",
        name: "writeFile",
        input: { path: childFile, content: "child-ran" },
      }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: CHILD_FINAL_TEXT }], stopReason: "end_turn" },
  ];
}

test("#1221 e2e（后台）：真宿主 runChild 收到 background:true，子 run 照旧跑完，名册落 completed 且不记 background", async () => {
  const root = await makeTmp("erix-delegate-bg-1221-e2e-");
  const seen = [];
  const childFile = path.join(root, "e2e-child-wrote.txt");
  const provider = createRoutingFakeProvider({ childScript: childScript(childFile) });
  const { delegation, delegate } = assemble({ root, provider, seen });

  const ran = await delegate.executeTool(
    "delegate",
    { action: "run", task: "回答 e2e-pong", background: true },
    { runId: "parent-1221-e2e-bg" },
  );
  // 立刻返回：后台派生不当场等结果，状态是名册上那条 `running`。
  assert.equal(ran.ok, true, `后台派生应立刻成功：${JSON.stringify(ran)}`);
  assert.equal(ran.background, true, "返回值必须带上 background:true（父靠这个知道自己不该等）");
  assert.equal(ran.state, "running", `后台派生返回的 state 应与盘上一致（running）：${JSON.stringify(ran)}`);
  assert.equal(seen.length, 1, `应恰好下传一次 runChild：${JSON.stringify(seen)}`);
  // #1221 的投递位：真宿主的 `runChild` 收到的 request 里必须带 `background: true`。
  assert.equal(seen[0].background, true, `真宿主 runChild 必须收到 background:true：${JSON.stringify(seen[0])}`);
  assert.equal(seen[0].task, "回答 e2e-pong");
  assert.equal(seen[0].parentRunId, "parent-1221-e2e-bg", "parentRunId 应逐字等于 ctx.runId");

  // 轮询到子 run 终局：后台子 run 的终稿随 `result` 回去（#630 S1 的口径）。
  const result = await waitFor(() => {
    const r = delegate.executeTool("delegate", { action: "result", runId: ran.runId }, { runId: "parent-1221-e2e-bg" });
    return Promise.resolve(r).then((v) => (v.ok === true ? v : null));
  });
  assert.equal(result.state, "completed", `子 run 应照旧跑完：${JSON.stringify(result)}`);
  assert.equal(result.text, CHILD_FINAL_TEXT, "终稿必须逐字等于子 provider 脚本给的那句");

  // 子 run 真的在嵌套 runToolLoop 里跑过工具（不是 provider 单发就结束）。
  assert.equal(await readFile(childFile, "utf8"), "child-ran", "子 run 的 writeFile 应真的执行了");

  const record = readRecord(delegation.rosterDir, ran.runId);
  assert.ok(record !== null, "名册里应有这条记录");
  assert.equal(record.state, "completed", "名册终态");
  assert.equal(record.parentRunId, "parent-1221-e2e-bg");
  // #1221 的契约边界：`background` 只投给宿主，**不写进名册**（名册记的是事实终态，不是投递方式）。
  assert.equal("background" in record, false, `名册不许记 background：${JSON.stringify(record)}`);
});

test("#1221 e2e（前台）：不填 background ⇒ request 里没有这个键（键省略即前台），当场拿回子终稿", async () => {
  const root = await makeTmp("erix-delegate-fg-1221-e2e-");
  const seen = [];
  const childFile = path.join(root, "e2e-child-wrote-fg.txt");
  const provider = createRoutingFakeProvider({ childScript: childScript(childFile) });
  const { delegation, delegate } = assemble({ root, provider, seen });

  const ran = await delegate.executeTool(
    "delegate",
    { action: "run", task: "回答 e2e-pong" },
    { runId: "parent-1221-e2e-fg" },
  );
  assert.equal(ran.ok, true, `前台派生应成功：${JSON.stringify(ran)}`);
  assert.equal(ran.text, CHILD_FINAL_TEXT, "前台当场返回子的逐字终稿");

  assert.equal(seen.length, 1, `应恰好下传一次 runChild：${JSON.stringify(seen)}`);
  // 前台时这个键**不存在**（不是 `false`）——「不给的字段不写」纪律，宿主据此走旧默认语义。
  assert.equal(
    Object.hasOwn(seen[0], "background"),
    false,
    `前台时 request 里不许出现 background 键：${JSON.stringify(seen[0])}`,
  );

  const record = readRecord(delegation.rosterDir, ran.runId);
  assert.ok(record !== null, "名册里应有这条记录");
  assert.equal(record.state, "completed", "前台派生同样落 completed");
  assert.equal("background" in record, false, `名册不许记 background：${JSON.stringify(record)}`);
});
