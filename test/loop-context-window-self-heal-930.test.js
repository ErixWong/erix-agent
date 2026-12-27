// issue #930：上下文超窗该有一次有界自恢复。
//
// 背景（票面事实，已复核）：`classifyHttpError` 把 400/422 一律归成不可重试的 `invalid_request`，
// 而真实「上下文超窗」在上游也是 400，只是 body 里写着 `context_length_exceeded` /
// `maximum context length` / `is longer than configured context length` 一类字样 ⇒ 一个本来压
// 一次就能继续的 run 被判成不可恢复失败。本文件钉三件事：① 分类 ② 一次有界自恢复 ③ 账本留痕。
//
// 子串清单来源：**不是凭记忆编**——照抄本仓既有同源正则 `src/compact/fold-llm.js:567`
// （`classifyFoldDegradeKind`），真机样本见 `docs/issue-469-470-fix-plan.md` §9（该档案已移出仓库，
// 原件读 `git show 51c1937e:docs/issue-469-470-fix-plan.md`）。本文件第 ① 格
// 之外另钉「两处清单逐字同源」这条不变量（见文件末尾）。
import test from "node:test";
import assert from "node:assert/strict";

import { classifyHttpError, isContextWindowExceededBody, KitError } from "../src/providers/errors.js";
import { classifyFoldDegradeKind } from "../src/compact/fold-llm.js";
import { directError, runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { groupIntoRounds } from "../src/messages/rounds.js";
import { estimateMessageTokens } from "../src/tokens.js";
import {
  CONTEXT_WINDOW_EXCEEDED_RECOVERY_ATTEMPTS,
  CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER,
} from "../src/loop/orchestrator.js";
import { normalizeCompactionStats } from "../src/compact/pipeline.js";

// —— 上游真机字样的样本（本地 relay / OpenAI / Anthropic 一族），逐条应判成超窗 ——
const CONTEXT_WINDOW_BODIES = [
  // OpenAI 一族（票面点名）。
  JSON.stringify({
    error: {
      message: "This model's maximum context length is 8191 tokens. However, your messages resulted in 9021 tokens.",
      type: "invalid_request_error",
      code: "context_length_exceeded",
    },
  }),
  // 本地 relay 真机样本（原样摘自 `docs/issue-469-470-fix-plan.md` §9，原件读 `git show 51c1937e:docs/issue-469-470-fix-plan.md`）。
  '400 message = input length `16584` is longer than configured context length `16384`',
  // 网关族 `context window` 措辞。
  JSON.stringify({ error: { message: "Input exceeds the model context window." } }),
];

// —— 普通 400：不得吞进超窗这条路（保持 invalid_request 不可重试）——
const PLAIN_BAD_REQUEST_BODIES = [
  JSON.stringify({ error: { message: "invalid json in request body" } }),
  JSON.stringify({ error: { message: "temperature must be between 0 and 2" } }),
];

// —— ① 分类：400/422 + 超窗字样 ⇒ context_window_exceeded / **同一个请求不可重试** ——
test("① classifyHttpError：400/422 命中超窗字样 ⇒ context_window_exceeded、retryable false（同一个请求不可原样重试）", () => {
  for (const body of CONTEXT_WINDOW_BODIES) {
    for (const status of [400, 422]) {
      const err = classifyHttpError(status, body);
      assert.equal(err.code, "context_window_exceeded", `code for status ${status}`);
      // P2：`context_window_exceeded` 不再被置成可重试——错的是这份请求的**大小**，不是网络抖动。
      // `RETRYABLE_CODES` 不含它 ⇒ `retryable: false`；原样重发只会把同一坨再撞一次窗口。
      // 可重试的是「压缩之后的新请求」，那是 orchestrator 自恢复分支按错误码负责的（另一格钉）。
      assert.equal(err.retryable, false, `retryable for status ${status}`);
      assert.equal(err.status, status);
      assert.ok(isContextWindowExceededBody(body));
    }
  }
});

// —— ④ 普通 400：仍是 invalid_request、不可重试、不吞 ——
test("④ classifyHttpError：普通 400（无超窗字样）仍是 invalid_request、retryable false", () => {
  for (const body of PLAIN_BAD_REQUEST_BODIES) {
    const err = classifyHttpError(400, body);
    assert.equal(err.code, "invalid_request");
    assert.equal(err.retryable, false);
    assert.equal(isContextWindowExceededBody(body), false);
  }
});

// —— 一次有界自恢复的公共夹具 ——

// 一次性配额的常量值：本单硬约束「只给一次」。
test("②/③ 前置：自恢复配额常量 = 1（写进常量而非散落魔法数）", () => {
  assert.equal(CONTEXT_WINDOW_EXCEEDED_RECOVERY_ATTEMPTS, 1);
});

// 「恰好一次压缩」的计数折叠策略（宿主自带的 LLM 折叠策略，走 capabilities.ports.strategy）。
// 它真的干活：`compact` 折走最老一轮，形状同 sliding-window / 参考
// test/compaction-strategy-fallback.test.js#createHostStrategy。#898：不许退回机械摘要 ⇒ 断言用的是这个策略。
function createCountingStrategy() {
  // `compactBudget` 单独记 `compact` 那一发拿到的 `options.budgetTokens`（与 `shouldCompact` 写的
  // `lastBudgetTokens` 分开），供 P3 格断言「自恢复那一发用的是既有折叠预算，不是被改过的」。
  const tally = { shouldCompact: 0, compact: 0, compactedRounds: 0, lastBudgetTokens: null, compactBudget: null };
  return {
    name: "counting-llm-strategy",
    tally,
    async shouldCompact(_messages, budgetTokens) {
      tally.shouldCompact += 1;
      tally.lastBudgetTokens = budgetTokens;
      return false; // 预算轮不主动要求折（隔离出「只有超窗自恢复才折」这一条路径）
    },
    async compact(messages, options = {}) {
      tally.compact += 1;
      tally.lastBudgetTokens = options.budgetTokens ?? null;
      tally.compactBudget = options.budgetTokens ?? null;
      const tokensBefore = estimateMessageTokens(messages);
      const offset = Number.isSafeInteger(options.roundOffset) ? options.roundOffset : 0;
      const { head, rounds } = groupIntoRounds(messages);
      if (rounds.length === 0) {
        return {
          messages, compacted: false, foldedRounds: 0, foldedPayload: [],
          tokensBefore, tokensAfter: tokensBefore,
        };
      }
      const folded = rounds.slice(0, 1);
      const retained = rounds.slice(1);
      const foldedPayload = folded.flatMap((r) => r.messages).map((m) => ({ ...m }));
      const compactedMessages = [...head, ...retained.flatMap((r) => r.messages)];
      tally.compactedRounds += folded.length;
      return {
        messages: compactedMessages,
        compacted: true,
        foldedRounds: folded.length,
        foldedPayload,
        foldedRoundRange: { from: offset + 1, to: offset + folded.length },
        tokensBefore,
        tokensAfter: estimateMessageTokens(compactedMessages),
      };
    },
  };
}

// 播一轮完整历史（user→assistant[tool_use]→tool_result），让自恢复那一发有轮可折。
function seededRoundMessages() {
  return [
    { role: "user", content: [{ type: "text", text: `开工 ${"x".repeat(200)}` }] },
    { role: "assistant", content: [{ type: "tool_use", id: "seed-1", name: "work", input: { i: 1 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "seed-1", content: `结果 ${"y".repeat(200)}` }] },
  ];
}

function cwError(status = 400) {
  // P2：超窗分类后 `retryable: false`——同一个超大请求不可原样重试（只有压缩后的新请求可）。
  // 自恢复分支按**错误码** catch，不依赖这个 flag，所以这里照抄分类器的真实形状。
  return new KitError("context_window_exceeded", "maximum context length is 8191 tokens", {
    retryable: false,
    status,
  });
}

function invalidRequestError() {
  return new KitError("invalid_request", "invalid json in request body", { retryable: false, status: 400 });
}

// `baseOptions` 把折叠策略与事件钩子都装进 `capabilities` 容器内部（`ports.strategy` /
// `hooks.onEvent`）——这是它们的 canonical 家，也顺带避开 `flat-count-inventory` 的扁平写点面
// （容器里的同名叶子是规位写法，不计数）。
function baseOptions(foldStrategy, eventSink) {
  return {
    provider: null,
    executeTool: async () => "done",
    config: {
      run: { maxRounds: 6, completion: false, reflection: false, stallDetection: false },
      input: { messages: seededRoundMessages() },
      metadata: { modelMetadata: { contextWindowTokens: 4096, maxOutputTokens: 512 } },
      folding: { context: { budgetTokens: 1200, keepRounds: 1 } },
    },
    capabilities: {
      ports: { strategy: foldStrategy },
      ...(eventSink === undefined ? {} : { hooks: { onEvent: eventSink } }),
    },
    store: createMemoryTranscriptStore(),
    runId: "930-run",
  };
}

// —— ② 第一次 400 超窗 ⇒ 恰好一次压缩 ⇒ 第二次请求成功 ⇒ run 正常收尾 ——
test("② 超窗自恢复：一发 400 ⇒ 恰好一次压缩 ⇒ 重试成功 ⇒ run 正常收尾", async () => {
  const strategy = createCountingStrategy();
  const provider = createFakeProvider([
    { throw: cwError(400) },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);
  const events = [];
  const options = baseOptions(strategy, (e) => events.push(e));
  options.provider = provider;

  const result = await runDirect(options);

  // 恰好一次压缩（策略只被折一次）。
  assert.equal(strategy.tally.compact, 1, "strategy.compact 应恰好一次");
  // 那一发走的是已装配策略（LLM），不是机械兜底：策略名进账本。
  const compactions = (result.compactionStats ?? []).filter((s) => s?.trigger === CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER);
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].strategyName, "counting-llm-strategy");
  // 两次 provider 调用（首发 400 + 重试成功），run 正常收尾（非 failed）。
  assert.equal(provider.requests.length, 2);
  assert.ok(result, "自恢复成功 ⇒ run 应正常返回（不抛错）");
  assert.notEqual(result?.termination?.reason, "failed", "收尾不得是 failed");
  assert.equal(compactions[0].compacted, true);
});

// —— P3：自恢复那一发压缩用的是**既有折叠入口的预算**，不是被改小的目标 ——
// 旧写法发明了一个「窗口 × 0.7」的 targetBudgetTokens（夹具：4096×0.7 = 2867），它比夹具的
// 实际折叠预算（`config.folding.context.budgetTokens` = 1200）**还大** ⇒ 压了等于没压。
// 新设计不传任何预算覆盖 ⇒ 折叠策略拿到的就是 run 作用域预算（1200）。反向证：恢复旧覆盖
// ⇒ 策略会看到 2867 ⇒ 本格红。
test("P3 自恢复那一发压缩复用既有折叠预算（不是「窗口×0.7」那个被发明的目标）", async () => {
  const strategy = createCountingStrategy();
  const provider = createFakeProvider([
    { throw: cwError(400) },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);
  const options = baseOptions(strategy);
  options.provider = provider;

  await runDirect(options);

  assert.equal(strategy.tally.compact, 1, "恰好一次自恢复压缩");
  // 压缩拿到的预算 = 夹具配置的折叠预算（run 作用域 budgetTokens），而非窗口×旧发明比例。
  assert.equal(strategy.tally.compactBudget, 1200, "自恢复压缩必须用既有折叠预算（config.folding.context.budgetTokens=1200）");
  // 钉住它**不是**那个被发明的「窗口×0.7」目标（4096×0.7=2867）——那会大于被拒的预算。
  assert.notEqual(strategy.tally.compactBudget, Math.floor(4096 * 0.7), "不得是旧发明的窗口×0.7 目标（2867）");
});

// —— P4：自恢复重试那一发的 run-state 块必须来自压缩之后 ——
// 旧写法把 `compactBeforeRound` 的返回值丢了、拿旧 `providerRequestArgs` 重试 ⇒ 重试那一发带的
// 还是**压缩前**那份 run-state 块（与已压过的 messages 自相矛盾）。这里用 lowBudget 注入（maxRounds=3）
// 让压前那一发带上一份 channel-B run-state 块，再断重试那一发不得再带那份压前的块。
// 反向证：改回旧写法（丢返回值、复用旧 args）⇒ 重试那一发会带上与压前逐字相同的块 ⇒ 本格红。
test("P4 自恢复重试那一发不得带压缩前的 run-state 块（必须来自压缩之后）", async () => {
  const strategy = createCountingStrategy();
  const provider = createFakeProvider([
    { throw: cwError(400) },
    { content: [{ type: "text", text: "压缩后重试成功" }], stopReason: "end_turn" },
  ]);
  const options = baseOptions(strategy);
  options.provider = provider;
  // maxRounds=3 让第 1 轮触发 lowBudget 注入 ⇒ 压前那一发请求带一份 channel-B run-state 块（不带则本格空转）。
  options.config.run = { ...options.config.run, maxRounds: 3 };

  await runDirect(options);

  assert.equal(strategy.tally.compact, 1, "恰好一次自恢复压缩");
  assert.equal(provider.requests.length, 2, "首发 400 + 压缩后重试一发");
  // 从一发请求里抽出 run-state 块正文（带 `[run state` 标记的文本块）。
  const blockOf = (req) => (req.messages ?? [])
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .map((b) => b?.text)
    .filter((t) => typeof t === "string" && t.includes("[run state"))
    .join("\n");
  const pre = blockOf(provider.requests[0]);
  const post = blockOf(provider.requests[1]);
  assert.ok(pre.includes("[run state"), "前置：压前那一发必须带一份 run-state 块（否则无法证泄漏）");
  // 压前那份块不得原样出现在重试那一发里——重试必须用压缩返回的 requestStateBlock。
  assert.ok(!post.includes(pre), "重试那一发不得带压缩前的 run-state 块（必须来自压缩之后）");
});

// —— ③ 连续两次 400 超窗 ⇒ 不再尝试第三次 ⇒ run failed 并点名超窗 ——
test("③ 连续两次 400 超窗 ⇒ 只自恢复一次、不再重试第三次 ⇒ failed 点名超窗", async () => {
  const strategy = createCountingStrategy();
  const provider = createFakeProvider([
    { throw: cwError(400) }, // 首发超窗
    { throw: cwError(400) }, // 压缩后重试仍超窗
    { content: [{ type: "text", text: "不该被请求到" }], stopReason: "end_turn" }, // 第三次不该发生
  ]);
  const options = baseOptions(strategy);
  options.provider = provider;

  const error = await directError(options);

  assert.ok(error, "run 应以抛错收尾");
  assert.equal(error.code, "context_window_exceeded", "终局错误码点名超窗");
  assert.equal(error.termination?.reason, "failed");
  assert.equal(error.termination?.errorCode, "context_window_exceeded");
  // 只自恢复一次：压缩恰好一次、provider 恰好两次（不再第三次）。
  assert.equal(strategy.tally.compact, 1, "只允许一次强制压缩");
  assert.equal(provider.requests.length, 2, "第二次还超 ⇒ 不再尝试第三次请求");
});

// —— P2：轮内 provider 重试不得对超窗请求生效 ——
// 开了轮内重试（`retry.attempts: 2`）也不得把同一个超大请求原样重发：
// `context_window_exceeded` 的 `retryable: false` 让 `provider-runner` 立即抛出（不在轮内重发），
// 错误才能递到 orchestrator 的自恢复分支去压缩。若错误被误标 `retryable: true`，provider-runner
// 会把同一个超大请求在轮内重发到成功那一格“碰运气”吸收掉 ⇒ 根本不会压缩（compact 会停在 0）。
test("P2 轮内 provider 重试不得对超窗请求生效（开了重试仍必须走自恢复压缩、不原样重发）", async () => {
  const strategy = createCountingStrategy();
  // 用真的分类器产物（而非手拼 KitError），它的 `retryable` 就是分类后的值（现在 false）。
  const realCw = classifyHttpError(400, CONTEXT_WINDOW_BODIES[0]);
  assert.equal(realCw.retryable, false, "前置：分类后的超窗错必须不可重试");
  const provider = createFakeProvider([
    { throw: realCw },
    { content: [{ type: "text", text: "压缩后重试成功" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "不该被请求到" }], stopReason: "end_turn" },
  ]);
  const options = baseOptions(strategy);
  options.provider = provider;
  // 显式开启轮内重试（它的家是 `config.timing.retry`，不是顶层扁平 `retry`）：attempts 2，backoff 置 0。
  // 若超窗错被误标可重试，同一个超大请求会被原样重发。
  options.config.timing = { retry: { attempts: 2, backoffBaseMs: 0, backoffMaxMs: 0 } };

  const result = await runDirect(options);

  // 自恢复那一发压缩**必须发生**：证明 provider-runner 没有在轮内把超窗错吸收掉。
  assert.equal(strategy.tally.compact, 1, "超窗请求必须递到自恢复压缩（轮内重试不得吸收）");
  // 超大请求只被发了一次（失败那一发）；重试那一发是压缩后的新请求。
  assert.equal(provider.requests.length, 2, "首发 + 压缩后重试一发；不得有轮内原样重发");
  assert.notEqual(result?.termination?.reason, "failed", "自恢复后应正常收尾");
  // 那一发压缩是超窗自恢复带来的（不是预算折叠）。
  const compactions = (result.compactionStats ?? []).filter((s) => s?.trigger === CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER);
  assert.equal(compactions.length, 1, "账本上必须有且仅有一条超窗自恢复留痕");
});

// —— ④ 普通 400 ⇒ 零压缩、零重试、直接失败 ——
test("④ 普通 400（无超窗字样）⇒ 零压缩、零重试、run 以 invalid_request 失败", async () => {
  const strategy = createCountingStrategy();
  const provider = createFakeProvider([
    { throw: invalidRequestError() },
    { content: [{ type: "text", text: "不该被请求到" }], stopReason: "end_turn" },
  ]);
  const options = baseOptions(strategy);
  options.provider = provider;

  const error = await directError(options);

  assert.ok(error);
  assert.equal(error.code, "invalid_request");
  assert.equal(error.termination?.reason, "failed");
  assert.equal(strategy.tally.compact, 0, "普通 400 不该触发压缩");
  assert.equal(provider.requests.length, 1, "普通 400 不该重试");
});

// —— ⑤ 账本上真的有那条留痕（不是只发事件）——
test("⑤ 账本留痕：compactionStats 里有 trigger=context_window_exceeded 的记录，且能过 state 重建", async () => {
  const strategy = createCountingStrategy();
  const provider = createFakeProvider([
    { throw: cwError(400) },
    { content: [{ type: "text", text: "收尾完成" }], stopReason: "end_turn" },
  ]);
  const events = [];
  const options = baseOptions(strategy, (e) => events.push(e));
  options.provider = provider;

  const result = await runDirect(options);

  // 内存态账本直读：顶层 trigger。
  const stat = (result.compactionStats ?? []).find((s) => s?.trigger === "context_window_exceeded");
  assert.ok(stat, "compactionStats 必须有带 trigger 的留痕记录");
  // 不是只发事件：账本那份与事件那份都在。
  assert.ok(events.some((e) => e.type === "compaction" && e.compaction?.trigger === "context_window_exceeded"),
    "compaction 事件也应带 trigger");
  // 过 `normalizeCompactionStats`（state.json 重读）仍可见：**同一个 trigger 键**自己就留得住
  // ——它是 `createCompactionStat` 的一等可选字段，`normalizeCompactionStats` 会把它透传重建。
  // （早期原型靠镜像进 `foldSummary.degradeReason` 绕道，那是在 trigger 还不是一等字段时的事；
  // 现在镜像已删，`degradeReason` 仍归机械降级原因，两件事不再混在一个键里。）
  const rebuilt = normalizeCompactionStats(result.compactionStats ?? []);
  assert.equal(
    rebuilt.find((s) => s?.trigger === "context_window_exceeded")?.trigger,
    "context_window_exceeded",
    "state.json 重建后 trigger 必须还在",
  );
  assert.equal(
    stat.foldSummary?.degradeReason,
    undefined,
    "degradeReason 只归机械降级原因，不再被超窗留痕借用",
  );
});

// —— 同源不变量：errors.js 与 fold-llm.js 的超窗清单逐字一致（改一处要同步另一处）——
test("同源不变量：errors.js 的子串判定与 fold-llm.js 的归因同一把尺子", () => {
  const probes = [
    ...CONTEXT_WINDOW_BODIES,
    "maximum context length exceeded",
    "context_length_exceeded",
    "this is over the ContextWindowExceeded limit",
    "is longer than configured context length",
    "too many tokens in input",
    "input length 123",
    ...PLAIN_BAD_REQUEST_BODIES,
    "some unrelated server hiccup",
  ];
  for (const probe of probes) {
    assert.equal(
      isContextWindowExceededBody(probe),
      classifyFoldDegradeKind(new Error(probe)) === "context_window_exceeded",
      `判定不一致：${probe.slice(0, 40)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// issue #930 P1（copilot 验收）：配额**不能只看局部计数器**——它是 run 循环里的变量，resume 之后
// 从 0 重来，同一个 run 就能再领一次自恢复。判据必须**同时看账本**：`compactionStats` 里已经有
// 一条带 `trigger` 的记录 ⇒ 配额已用完。账本经 `deterministic.compactionStats` 过 resume 恢复
// （`src/loop/resume-manager.js` 的 `ctx.compactionStats = deterministic.compactionStats`），
// 所以这一格用**真 resume** 验：第一次 run 用掉配额并以 failed 收尾，resume 同一个 runId ⇒
// 局部计数器从 0 开始，但账本里那条还在 ⇒ **一次都不许再折**。
// ---------------------------------------------------------------------------
test("P1 resume 后账本判据仍生效：局部计数器归零也不许再自恢复", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "930-resume-quota";

  // 第一次 run：每次请求都超窗 ⇒ 自恢复一次（折一发）⇒ 第二次仍超窗 ⇒ failed。
  const firstStrategy = createCountingStrategy();
  const firstOptions = baseOptions(firstStrategy, undefined);
  firstOptions.provider = createFakeProvider([{ throw: cwError(400) }, { throw: cwError(400) }]);
  firstOptions.store = store;
  firstOptions.runId = runId;
  await runDirect(firstOptions).catch((error) => error);
  assert.equal(firstStrategy.tally.compact, 1, "第一次 run 应恰好自恢复一次（前置）");
  // 账本那条记录要**从持久化的 run-state 读**（第一次 run 以 failed 收尾，异常对象上没有
  // `compactionStats`；能跨 resume 活下来的也正是 state 里那份）。
  const persisted = await store.loadRunState(runId);
  const firstStats = (persisted?.deterministic?.compactionStats ?? []).filter(
    (stat) => stat?.trigger === CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER,
  );
  assert.equal(firstStats.length, 1, `state 里应留下恰好一条恢复记录（前置）：${JSON.stringify(persisted?.deterministic?.compactionStats)}`);

  // 第二次 run：resume 同一个 runId。局部计数器是 0，但账本里那条已在 ⇒ 不许再折。
  const secondStrategy = createCountingStrategy();
  const secondOptions = baseOptions(secondStrategy, undefined);
  secondOptions.provider = createFakeProvider([{ throw: cwError(400) }, { throw: cwError(400) }]);
  secondOptions.store = store;
  secondOptions.runId = runId;
  secondOptions.config.run.resume = true;
  await runDirect(secondOptions).catch((error) => error);
  assert.equal(
    secondStrategy.tally.compact,
    0,
    `resume 后配额应仍算用完（账本里已有那条记录），实际又折了 ${secondStrategy.tally.compact} 次`,
  );
  const persistedAgain = await store.loadRunState(runId);
  const secondStats = (persistedAgain?.deterministic?.compactionStats ?? []).filter(
    (stat) => stat?.trigger === CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER,
  );
  assert.equal(secondStats.length, 1, "账本里仍然只有第一次那一条（没有新增）");
});

// ---------------------------------------------------------------------------
// issue #930 P1-b（copilot 二轮验收）：**账本判据会被滚动窗口挤掉**。
// `compactionStats` 只保留最近 `COMPACTION_STATS_STATE_LIMIT`（32）条，32 次折叠之后那条
// `trigger` 记录就不在了 ⇒ 只靠账本推导的配额会**静默重置**，同一个 run 又能领一次自恢复。
// 所以主判据是**落盘的一次性配额** `contextWindowRecoveryUsed`（与 `guardExtensionUsed` 同一条
// 纪律：一次性成本闸，跨 resume 不许重置），账本那条只作旧档兜底。
// 这一格直接钉持久化形状：run-state 里必须出现 `contextWindowRecovery: { used: true }`。
// ---------------------------------------------------------------------------
test("P1-b 自恢复用过一次 ⇒ run-state 里落盘 contextWindowRecovery.used（滚动窗口挤掉也丢不了）", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "930-quota-persisted";
  const strategy = createCountingStrategy();
  const options = baseOptions(strategy, undefined);
  options.provider = createFakeProvider([{ throw: cwError(400) }, { throw: cwError(400) }]);
  options.store = store;
  options.runId = runId;

  await runDirect(options).catch((error) => error);
  assert.equal(strategy.tally.compact, 1, "前置：自恢复应发生一次");

  const persisted = await store.loadRunState(runId);
  assert.equal(
    persisted?.deterministic?.contextWindowRecovery?.used,
    true,
    `run-state 必须落盘一次性配额（否则 32 次折叠后账本记录被挤掉 ⇒ 配额静默重置）：`
      + JSON.stringify(persisted?.deterministic?.contextWindowRecovery),
  );
});

// ---------------------------------------------------------------------------
// issue #1234（D5b）：快照**不是**这条配额在跨进程时刻的权威源。
// 领用后的 `refreshRunState` 失败非致命、下一次刷写要到轮末——exp4 复现的真实窗口正是
// 「已领用、折叠进行中」：那段时间里快照、内存 `compactionStats`、轮记录三处都没有这条
// 配额的痕迹，只读快照的 resume 会把自恢复再领一次（每崩一次白烧一发压缩 + 一发请求）。
// 这一格把那个窗口切成判据：领用点之后（`strategy.compact` 被调时，领用事实行**已经落账**，
// 它写在压缩开始之前）把 `saveRunState` 炸穿到进程结束 ⇒ 盘上快照永远停在领用之前；
// resume 必须靠账本里那条 `contextWindowRecovery` 领用事实行拦住第二次自恢复。
// 与 P1/P1-b 的分工：P1 测「trigger 记录 + 快照在场」、P1-b 测「快照落盘」，本格测
// **快照与内存双失、只剩账本领用行**那一格（旧档兼容的 trigger 行扫描另有覆盖：run 1 里
// 轮记录根本没落盘，trigger 行不存在，账本证据只有领用行）。
// ---------------------------------------------------------------------------
test("#1234 领用后快照一直炸到进程结束 ⇒ resume 靠账本领用行拦住，不许再自恢复一次", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "930-1234-stale-snapshot";
  let armed = false;
  const realSave = store.saveRunState.bind(store);
  store.saveRunState = async (id, snapshot) => {
    if (armed) throw new Error("injected saveRunState failure (#1234)");
    return realSave(id, snapshot);
  };
  const strategy = createCountingStrategy();
  const realCompact = strategy.compact.bind(strategy);
  strategy.compact = async (messages, options) => {
    // 领用（旗标 + `…:context-window-recovery` 事实行）发生在进入压缩**之前** ⇒
    // 从这里起把快照炸穿：轮末刷写、fail() 的补写全部落不下去，之后不存在成功快照。
    armed = true;
    return realCompact(messages, options);
  };
  const firstProvider = createFakeProvider([
    { throw: cwError(400) }, // 首发超窗 ⇒ 领用 + 领用行落账 + 强制压缩
    { throw: cwError(400) }, // 压缩后重试仍超窗（配额已用）⇒ 抛出
  ]);
  const firstOptions = baseOptions(strategy, undefined);
  firstOptions.provider = firstProvider;
  firstOptions.store = store;
  firstOptions.runId = runId;

  const firstError = await directError(firstOptions);
  assert.equal(strategy.tally.compact, 1, "前置：自恢复的强制压缩发生了恰好一次");
  assert.ok(firstError, "前置：领用后快照一直炸 ⇒ run 必须带错误收尾（进程在下一次成功快照之前结束）");
  assert.equal(firstError.termination?.reason, "persistence_failed",
    `快照写口炸穿必须让 run 以持久化失败收场：${JSON.stringify(firstError.termination)}`);

  // 判据不许「恒绿」：快照这条腿在本格里**必然陈旧**……
  const staleState = await store.loadRunState(runId);
  assert.notEqual(
    staleState?.deterministic?.contextWindowRecovery?.used,
    true,
    `领用后没有任何成功快照落盘，盘上旗标必须仍是旧值：${JSON.stringify(staleState?.deterministic?.contextWindowRecovery)}`,
  );
  // …账本里 trigger 行也不在（轮记录没落盘）⇒ 拦住第二段的只能是领用事实行。
  const rawRows = await store.loadRawRows(runId);
  assert.ok(
    rawRows.some((row) => row?.contextWindowRecovery?.used === true),
    "账本里必须有 `…:context-window-recovery` 领用事实行（领用点当场落账，先于任何快照）",
  );
  assert.equal(
    rawRows.some((row) => (Array.isArray(row?.compactionStats) ? row.compactionStats : [])
      .some((stat) => stat?.trigger === CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER)),
    false,
    "前置：轮记录没落盘 ⇒ 账本里没有 trigger 行，本格测的确实是领用行而不是旧档兜底",
  );

  // 第二段：修好快照写口，resume 同一 runId，首发又是超窗——配额已用，必须原样抛出。
  armed = false;
  const secondStrategy = createCountingStrategy();
  const secondProvider = createFakeProvider([
    { throw: cwError(400) },
    { content: [{ type: "text", text: "不该被请求到" }], stopReason: "end_turn" },
  ]);
  const secondOptions = baseOptions(secondStrategy, undefined);
  secondOptions.provider = secondProvider;
  secondOptions.store = store;
  secondOptions.runId = runId;
  secondOptions.config.run.resume = true;

  const secondError = await directError(secondOptions);
  assert.ok(secondError, "resume 段应以抛错收尾（配额被拦住 ⇒ 超窗原样抛出）");
  assert.equal(secondError.code, "context_window_exceeded");
  assert.equal(
    secondStrategy.tally.compact,
    0,
    `resume 后不许再自恢复（上一段已领用，快照没带这个事实，账本领用行是唯一的证据）：实际又折了 ${secondStrategy.tally.compact} 次`,
  );
  assert.equal(secondProvider.requests.length, 1, "配额拦住后直接抛出，不该再有第二次请求");

  // 两条腿合流：resume 段自己写成功的快照必须把旗标修回 true。
  const healedState = await store.loadRunState(runId);
  assert.equal(healedState?.deterministic?.contextWindowRecovery?.used, true,
    "resume 段的成功快照必须把一次性配额写回 state");
});

// ---------------------------------------------------------------------------
// issue #1234（D5b）旧档兼容：**升级瞬间的旧账本**只有轮记录 `compactionStats` 里的 trigger 行
// （本单新增的 `contextWindowRecovery` 领用事实行那时还不存在），快照里的配额键也缺席。
// 这一格钉住 `ledgerShowsContextWindowRecoveryConsumed` 的第二条形态（`quota-ledger.js:80-82`）：
// 删掉那条兼容判据，本格必须变红——否则旧 run 升级后会白领一份自恢复配额。
// ---------------------------------------------------------------------------
test("#1234 旧档兼容：只有轮记录 compactionStats.trigger（无领用事实行、快照旗标缺席）⇒ resume 仍不许再自恢复", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "930-1234-legacy-trigger";
  // 造一本旧版本账本：轮记录带 `compactionStats.trigger`（旧写侧唯一的账本证据），
  // 没有本单新增的 `contextWindowRecovery` 领用事实行；快照里的配额键也不在。
  await store.appendRound(runId, {
    round: 0,
    dedupKey: `${runId}:engine:round:0`,
    roundKey: `${runId}:round:0`,
    messages: seededRoundMessages(),
    compactionStats: [{ trigger: CONTEXT_WINDOW_EXCEEDED_COMPACTION_TRIGGER }],
  });
  await store.saveRunState(runId, { stateVersion: 1, deterministic: {} });

  const strategy = createCountingStrategy();
  const options = baseOptions(strategy, undefined);
  options.provider = createFakeProvider([{ throw: cwError(400) }]);
  options.store = store;
  options.runId = runId;
  options.config.run.resume = true;
  await runDirect(options).catch((error) => error);

  assert.equal(
    strategy.tally.compact,
    0,
    `旧档的 trigger 行就是配额证据（快照旗标缺席、无领用事实行）⇒ 不许再自恢复一次，实际折了 ${strategy.tally.compact} 次`,
  );
});
