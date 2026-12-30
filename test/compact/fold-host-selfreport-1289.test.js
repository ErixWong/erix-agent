import test from "node:test";
import assert from "node:assert/strict";
import { runDirect } from "../helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { buildFoldedFacts } from "../../src/compact/fold-summary-journal.js";
import { KitError } from "../../src/providers/errors.js";
import { terminationErrorCodeForError } from "../../src/loop/termination.js";

// issue #1289 判据（R1 / 范围③）：机械折叠替代物已整个删除。宿主自带策略对象折了轮次，
// 却既不自报 `foldSummary`、也不自报 `foldedSummaryText` ⇒ 引擎手里没有任何正文可入账。
// 照 #661「失败即终局」先例 fail-closed：抛错点名「未自报本折正文」，不再就地拼机械替代物。
// 本测能红：把 fail-closed 的 throw 去掉、退回旧的 `summarizeFoldedPayload` 机械兜底，即不抛错。

// 一个最小可折历史：一轮 user→assistant[tool_use]→tool_result，让策略有轮可折。
function seededProvider() {
  return createFakeProvider([
    {
      content: [{ type: "tool_use", id: "seed-1", name: "scan", input: { path: "src/a.js" } }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ]);
}

// 策略把整段历史折成一条替代消息、报了轮数与区间，但**不自报正文**（无 foldSummary / foldedSummaryText）。
function silentFoldingStrategy() {
  return {
    name: "silent-folding-strategy",
    shouldCompact: () => true,
    async compact(messages) {
      return {
        messages: [{ role: "user", content: [{ type: "text", text: "compacted context" }] }],
        compacted: true,
        foldedRounds: 1,
        foldedRoundRange: { from: 1, to: 1 },
        foldedPayload: messages.slice(0, 3),
        tokensBefore: 4000,
        tokensAfter: 120,
        // 故意不给 foldSummary / foldedSummaryText。
      };
    },
  };
}

test("#1289 宿主策略折轮却不自报正文 ⇒ fail-closed 抛「未自报本折正文」且带稳定错误码", async () => {
  const err = await runDirect({
    capabilities: { ports: { strategy: silentFoldingStrategy() }, hooks: { onObserverError: () => {} } },
    provider: seededProvider(),
    initialUserMessage: "开工",
    executeTool: async () => "done",
    store: createMemoryTranscriptStore(),
    runId: "1289-silent-strategy",
    // 预算放大：让只有策略那一折接手，不触发安全截断 fallback 再加折。
    config: { input: {}, folding: { context: { budgetTokens: 100_000, keepRounds: 4 } }, run: { completion: false } },
  }).catch((error) => error);
  assert.ok(err instanceof Error, "策略折了轮次却没有自报正文 ⇒ 引擎必须 fail-closed 抛错，而不是回退机械替代物");
  assert.match(err.message, /未自报本折正文[\s\S]*#1289[\s\S]*fail-closed/u, "报错正文点名「未自报本折正文」");
  // #1289 评审（P2）：必须带稳定错误码（否则终局会被标准映射记成 `unknown`，宿主无法分支）。
  assert.equal(err.code, "fold_body_missing",
    "抛的错误必须带稳定码 fold_body_missing（宿主可据此识别「未自报正文」）");
});

test("#1289 反向锁：宿主策略自报了 foldSummary ⇒ 正常入账、不抛错", async () => {
  const store = createMemoryTranscriptStore();
  const strategy = {
    name: "self-reporting-strategy",
    shouldCompact: () => true,
    async compact(messages) {
      return {
        messages: [{ role: "user", content: [{ type: "text", text: "compacted context" }] }],
        compacted: true,
        foldedRounds: 1,
        foldedRoundRange: { from: 1, to: 1 },
        foldedPayload: messages.slice(0, 3),
        tokensBefore: 4000,
        tokensAfter: 120,
        foldSummary: { source: "strategy", strategy: "self-reporting-strategy", text: "本折自报正文（模型/host）" },
      };
    },
  };
  const result = await runDirect({
    capabilities: { ports: { strategy }, hooks: { onObserverError: () => {} } },
    provider: seededProvider(),
    initialUserMessage: "开工",
    executeTool: async () => "done",
    store,
    runId: "1289-self-report",
    config: { input: {}, folding: { context: { budgetTokens: 100_000, keepRounds: 4 } }, run: { completion: false } },
  });
  assert.notEqual(result.status, "failed", "自报了正文 ⇒ 不该因正文缺失而 fail-closed");
  // 自报正文确实进了账本的折叠事实（不是被机械替代物顶替）。
  const records = await store.load("1289-self-report");
  const folded = records.find((record) => record?.foldedFacts !== undefined);
  assert.ok(folded, "自报正文的那一折必须落 foldedFacts");
  assert.equal(folded.foldedFacts.text.includes("本折自报正文"), true,
    "折叠正文用的就是策略自报的那份正文");
});

// 配套测（M3）：`buildFoldedFacts` 对空 / 纯空白正文一律返 `undefined`（不造假事实）。
// 这是「无正文 ⇒ 无折叠事实」的函数级契约；#1289 后引擎在定稿处提前 fail-closed 报错，
// 不再拿空正文去调它，但这个函数级行为仍是旧账本读写与读侧兼容的地基。
test("#1289 配套：buildFoldedFacts 空/纯空白正文 ⇒ 返 undefined（不造假事实）", () => {
  assert.equal(buildFoldedFacts({ text: "" }), undefined, "空串 ⇒ undefined");
  assert.equal(buildFoldedFacts({ text: "   \n\t " }), undefined, "纯空白 ⇒ undefined");
  assert.equal(buildFoldedFacts({}), undefined, "没有 text 键 ⇒ undefined");
  assert.equal(
    buildFoldedFacts({ text: "   ", source: "llm", roundRange: { from: 1, to: 2 }, rounds: 2 }),
    undefined,
    "即使带了区间与来源，只要正文为空仍返 undefined",
  );
  const ok = buildFoldedFacts({ text: "本折有正文", source: "llm", roundRange: { from: 1, to: 2 }, rounds: 2 });
  assert.ok(ok && typeof ok.text === "string" && ok.text.includes("本折有正文"), "非空正文 ⇒ 正常成行");
});

// 配套测（M3 / R1 另一半）：策略自报了 `foldSummary` 但正文为空 ⇒ 定稿处仍 fail-closed 抛错，
// 不拿空正文去写折叠事实（机械兜底已删 ⇒ 宁错不盲）。
test("#1289 策略自报了空正文的 foldSummary ⇒ 定稿处 fail-closed 抛「本折正文为空」", async () => {
  const strategy = {
    name: "empty-body-strategy",
    shouldCompact: () => true,
    async compact(messages) {
      return {
        messages: [{ role: "user", content: [{ type: "text", text: "compacted context" }] }],
        compacted: true,
        foldedRounds: 1,
        foldedRoundRange: { from: 1, to: 1 },
        foldedPayload: messages.slice(0, 3),
        tokensBefore: 4000,
        tokensAfter: 120,
        foldSummary: { source: "strategy", text: "   " },
      };
    },
  };
  const err = await runDirect({
    capabilities: { ports: { strategy }, hooks: { onObserverError: () => {} } },
    provider: seededProvider(),
    initialUserMessage: "开工",
    executeTool: async () => "done",
    store: createMemoryTranscriptStore(),
    runId: "1289-empty-body",
    config: { input: {}, folding: { context: { budgetTokens: 100_000, keepRounds: 4 } }, run: { completion: false } },
  }).catch((error) => error);
  assert.ok(err instanceof Error, "自报的 foldSummary 正文为空 ⇒ 定稿处必须 fail-closed 抛错，不能落空正文的折叠事实");
  assert.match(err.message, /本折正文为空[\s\S]*#1289[\s\S]*fail-closed/u, "报错正文点名「本折正文为空」");
  // #1289 评审（P2）：同一稳定码覆盖「未自报」与「正文为空」两半，终局不再落到 unknown。
  assert.equal(err.code, "fold_body_missing",
    "抛的错误必须带同一稳定码 fold_body_missing（宿主可据此识别正文缺失的两半）");
});

// 配套测（评审 P2）：fail-closed 的稳定码经标准映射进 `termination.errorCode`。
// 有码 ⇒ 原样透出 fold_body_missing；反向证：无 `code` 的普通 Error 仍落 unknown（证明正是这个
// `code` 把终局从 unknown 里救出来，宿主才认得出「未自报正文/正文为空」）。
test("#1289 fail-closed 错误码经终止映射进 termination.errorCode（反向证：无码⇒unknown）", () => {
  assert.equal(
    terminationErrorCodeForError(new KitError("fold_body_missing", "x", { retryable: false })),
    "fold_body_missing",
    "带 fold_body_missing 码的 KitError ⇒ 终止码原样透出（不是 unknown）",
  );
  assert.equal(
    terminationErrorCodeForError(new Error("同样正文为空但没有 code")),
    "unknown",
    "反向证：没有 code 的普通 Error ⇒ 记成 unknown（正是稳定码把它从 unknown 里救出来）",
  );
});
