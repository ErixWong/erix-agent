// issue #229 第一段——退役三个**配置叶子**：
//   `config.run.writeToolNames` / `config.run.writeToolPathKeys` / `config.run.maxTokenContinuations`。
//
// 主张：这三个名字**没有任何宿主传入过**，它们是引擎内部默认值被误暴露成宿主旋钮。本单删的是
// **叶子**，内部默认值一字不动（`src/loop/orchestrator.js` 的解构默认值
// `writeToolNames = DEFAULT_WRITE_TOOL_NAMES`、`writeToolPathKeys = ["path", "file_path"]`、
// `maxTokenContinuations = 3`）。⚠ 本文件不碰 `todoStateProvider`（那是端口，另案裁决）。
//
// 四组格子，对应工单的四条判据：
//
//   R1–R3  **未知叶子，不是静默忽略**：写 `config.run.<name>` 必须抛，且文案**逐字**点名
//          `unknown` + 叶子名 + `run`（`assert.match` 三段），并对照一个**仍在册**的邻居叶子
//          （`config.run.maxRounds`）证明「不抛」是退役的结果，不是闸口整体失灵。
//   R4     **反面对账**：三个名字都不在 `CONFIG_NAMESPACE_SCHEMA.run` 里，而邻居叶子还在——
//          钉住「删的是这三行」，不是删了整组或删错组。
//   B1–B2  **默认值仍然生效（可观测行为，不读内部变量）**：叫 `writeFile` 的工具写文件仍进 judge 的
//          文件足迹（`<path>(R<round>)`，夹具沿用 `test/loop-run-slice-498s3a11.test.js` R4 那条）；
//          `file_path` 这个键仍被认（默认第二个路径键）。
//   B3     **`maxTokenContinuations` 的默认仍是 3**：夹具沿用 `test/loop-forced-final-pending-tool-use.test.js`
//          R1-3（四个 `max_tokens` 截断响应 + 一次收尾 ⇒ 1 首发 + 3 续写 + 1 强制收尾 = 5 发请求，
//          `termination.reason === "continuation_exhausted"`），**不传任何配置**。
//
// 变异自证（把删掉的三行**加回** `CONFIG_NAMESPACE_SCHEMA.run` + `CONFIG_LEAF_BINDING`）⇒
// R1/R2/R3 立刻红（叶子又变得可配 ⇒ 不抛）。红单见交付报告。
//
// 零真实 LLM（fake provider），不写盘、不碰真实 `~/.erix`。
import test from "node:test";
import assert from "node:assert/strict";

import { CONFIG_NAMESPACE_SCHEMA } from "../src/loop/config-namespace.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { directError, runDirect } from "./helpers/run-direct.js";

/** 最小合法载荷：只为了让 `config` 走到闸口（抛错发生在任何 provider 调用之前）。 */
function minimalOptions(config) {
  return {
    provider: createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "go",
    maxRounds: 2,
    executeTool: async () => "ok",
    config,
  };
}

/** 判据的三段文案：未知叶子、点名这个叶子、点名它所属的组。 */
function assertUnknownRunLeaf(error, leaf) {
  assert.ok(error instanceof TypeError, `${leaf} 必须抛 TypeError（不是静默忽略）`);
  assert.match(error.message, /unknown/u, `${leaf} 的文案必须说是「未知」，实得：${error.message}`);
  assert.match(
    error.message,
    new RegExp(`config\\.run option: "${leaf}"`, "u"),
    `${leaf} 的文案必须点名 config.run 里的那个叶子名，实得：${error.message}`,
  );
  assert.match(error.message, /\brun\b/u, `${leaf} 的文案必须点名 run 组，实得：${error.message}`);
  assert.doesNotMatch(
    error.message,
    new RegExp(`accepted:[^)]*${leaf}`, "u"),
    `${leaf} 已退役 ⇒ 不许再出现在 run 组的 accepted 名单里`,
  );
}

// ================================================================ R. 未知叶子（不是静默忽略）

test("R1 config.run.writeToolNames ⇒ 未知叶子，文案逐字点名 unknown + writeToolNames + run", async () => {
  const error = await directError(minimalOptions({ run: { writeToolNames: ["writeFile"] } }));
  assert.ok(error, "写已退役的叶子必须抛，不能收下这个键又忽略它");
  assertUnknownRunLeaf(error, "writeToolNames");
});

test("R2 config.run.writeToolPathKeys ⇒ 未知叶子，文案逐字点名 unknown + writeToolPathKeys + run", async () => {
  const error = await directError(minimalOptions({ run: { writeToolPathKeys: ["path", "file_path"] } }));
  assert.ok(error, "写已退役的叶子必须抛，不能收下这个键又忽略它");
  assertUnknownRunLeaf(error, "writeToolPathKeys");
});

test("R3 config.run.maxTokenContinuations ⇒ 未知叶子，文案逐字点名 unknown + maxTokenContinuations + run", async () => {
  const error = await directError(minimalOptions({ run: { maxTokenContinuations: 3 } }));
  assert.ok(error, "写已退役的叶子必须抛，不能收下这个键又忽略它");
  assertUnknownRunLeaf(error, "maxTokenContinuations");
  // 扁平写法同样无路可走（#498 S3 A11/A14 退了扁平拼写，#229 连 nested 的家一起拆掉）。
  assert.doesNotMatch(
    error.message,
    /its canonical home is config\.run\.maxTokenContinuations/u,
    "家已经没了 ⇒ 文案不许再把宿主指向一个不存在的叶子",
  );
});

test("R4 对照组：同组的邻居叶子照旧可写，三个退役名字都不在 schema 的 run 组里", async () => {
  // 对照组：闸口没坏——同组在册叶子照旧收下（不抛）。
  const neighbor = await directError(minimalOptions({ run: { maxRounds: 2 } }));
  assert.equal(neighbor, null, `config.run.maxRounds 必须照旧合法，实得：${neighbor?.message}`);

  const runLeaves = CONFIG_NAMESPACE_SCHEMA.run;
  for (const retired of ["writeToolNames", "writeToolPathKeys", "maxTokenContinuations"]) {
    assert.equal(
      runLeaves.includes(retired),
      false,
      `${retired} 必须已从 CONFIG_NAMESPACE_SCHEMA.run 退役（叶子还在 = 旋钮还在）`,
    );
  }
  // 只删这三行：邻居一个没动（防「删错组 / 删多」的另一种变异）。
  for (const kept of ["maxRounds", "stallDetection", "completion", "outputHygiene", "resume"]) {
    assert.equal(runLeaves.includes(kept), true, `${kept} 必须仍是 config.run 的叶子`);
  }
});

// ================================================================ B. 内部默认值仍然生效（行为面）

/** judge 提示词里的文件足迹形状：`<path>(R<round>)`（夹具同 a11 R4）。 */
function judgeFootprint(judgeProvider) {
  assert.equal(judgeProvider.requests.length >= 1, true, "judge 必须被调用过一次");
  return judgeProvider.requests[0].messages[0].content[0].text;
}

const JUDGE_DONE = () => [{
  content: [{
    type: "text",
    text: JSON.stringify({ done: true, confidence: 1, reason: "done", evidence: "written" }),
  }],
  stopReason: "end_turn",
}];

const REFLECTION = (judge) => ({
  enabled: true,
  judgeIntercept: false,
  maxExtensions: 0,
  judge: { provider: judge },
});

test("B1 默认写工具集仍生效：`writeFile` 写的 path 进 judge 的文件足迹（没有任何配置）", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "w1", name: "writeFile", input: { path: "notes.txt", contents: "x" } }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider(JUDGE_DONE());
  await runDirect({
    provider,
    seed: "write one file",
    executeTool: async () => "written",
    maxRounds: 2,
    completion: false,
    wrapup: false,
    reflection: REFLECTION(judge),
  });
  assert.match(
    judgeFootprint(judge),
    /notes\.txt\(R1\)/u,
    "默认写工具集（含 writeFile）必须仍把它的 path 记进 filesWritten",
  );
});

test("B2 默认路径键仍生效：`file_path` 这个键仍被认成写目标（没有任何配置）", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "w2", name: "writeFile", input: { file_path: "alt-key.txt", contents: "x" } }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider(JUDGE_DONE());
  await runDirect({
    provider,
    seed: "write one file via file_path",
    executeTool: async () => "written",
    maxRounds: 2,
    completion: false,
    wrapup: false,
    reflection: REFLECTION(judge),
  });
  assert.match(
    judgeFootprint(judge),
    /alt-key\.txt\(R1\)/u,
    "默认 writeToolPathKeys 的第二项 file_path 必须仍被取到",
  );
  // 反面对照（不越界到「引数里不能出现别的字」：judge 简报本来就会摘要工具引数）：
  // 足迹行只记一次，而不是把两个路径键各记一行。
  const footprint = judgeFootprint(judge);
  assert.match(footprint, /alt-key\.txt\(R1\)/u);
  assert.equal(
    footprint.split("alt-key.txt(R1)").length - 1,
    1,
    "同一次写只能进足迹一次（默认路径键是「取第一个」而不是「全取」）",
  );
});

test("B3 默认 maxTokenContinuations 仍是 3：四个 max_tokens ⇒ 恰 3 次续写（5 发请求，不传任何配置）", async () => {
  // 夹具同 test/loop-forced-final-pending-tool-use.test.js R1-3：#1192 之后续写循环只在**纯文本**
  // 截断时进入（带 `tool_use` 的截断轮整轮作废、不进续写），所以用纯文本截断的帧量预算。
  const truncated = (id) => ({
    content: [{ type: "text", text: `截断${id}` }],
    stopReason: "max_tokens",
  });
  const provider = createFakeProvider([
    truncated("t1"), truncated("t2"), truncated("t3"), truncated("t4"),
    { content: [{ type: "text", text: "收尾" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "做点事",
    maxRounds: 3,
    executeTool: async () => "ok",
  });
  assert.equal(result.termination.reason, "continuation_exhausted",
    "续写预算必须真的被走尽（不是 max_rounds_cap / end_turn）");
  assert.equal(provider.requests.length, 5,
    "1 首发 + 3 续写 + 1 强制收尾 = 5 发；多于 5 ⇒ 默认值被抬高，少于 5 ⇒ 被压低");
});

test("B4 反面对照：同一个夹具里一发就 end_turn ⇒ 不进续写循环（证明 B3 的 5 发来自续写而不是噪声）", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "t1", name: "noop", input: {} }], stopReason: "max_tokens" },
    { content: [{ type: "text", text: "收尾" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "做点事",
    maxRounds: 3,
    executeTool: async () => "ok",
  });
  // 一发截断（带 `tool_use` ⇒ #1192 整轮作废 + nudge）⇒ 第二发就正常收尾（终局不是 exhausted）。
  assert.equal(result.termination.reason, "end_turn",
    `预算为 3 时一发截断不该判用尽，实得 ${JSON.stringify(result.termination)}`);
  assert.equal(provider.requests.length, 2, "首发（作废轮）+ nudge 之后的下一发正常收尾");
});
