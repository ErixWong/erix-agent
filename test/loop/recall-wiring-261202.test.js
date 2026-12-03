// @ts-check
// fix-261201-02：recallTimeoutMs / recallContextWindowTokens 接上配置面与 tool context。
//
// 四条判据：
//   1. 端到端接线（recallContextWindowTokens）：宿主经 config.folding.context 声明 ⇒
//      recall_ask 交给 recall provider 的请求被截断且含「未装入」。
//   2. 端到端接线（recallTimeoutMs）：宿主给极小超时 ⇒ recall_ask 返回 timeout 而不是成功。
//   3. 校值：0 / -1 / "4096" / null ⇒ 装配期抛并点名；省略 ⇒ 不注入、不抛。
//   4. 白名单交叉核对：contextOptionNameSelfCheck() 不因新键红。
//
// 变异自证（在测试文件尾部）：
//   - 删 orchestrator 接线行 ⇒ 判据 1 红（不截断）
//   - 删 orchestrator 接线行 ⇒ 判据 2 红（不超时）

import test from "node:test";
import assert from "node:assert/strict";

import { runToolLoop } from "../../src/loop/orchestrator.js";
import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import {
  contextOptionNameSelfCheck,
  CONTEXT_OPTION_NAMES,
  FOLD_SUMMARIZER_CAP_NAMES,
  validateContextRecallKnobs,
  validateContextRecallProtocol,
  collectSemanticOptionProblems,
} from "../../src/assembly-validators.js";
import { createAssemblyPort } from "../../src/assembly.js";

// ─── 辅助 ──────────────────────────────────────────────────────────────────────

/**
 * 创建一个假主 provider：第 1 次返回 recall_ask 的 tool_use，之后返回 end_turn。
 * 记录全部请求。
 */
function makeModelProvider(toolInput) {
  /** @type {any[]} */
  const requests = [];
  let callCount = 0;
  const provider = {
    chat(/** @type {any} */ request) {
      requests.push(request);
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({
          content: [
            { type: "tool_use", id: "tu1", name: "recall_ask", input: toolInput },
          ],
          stopReason: "tool_use",
          usage: { input_tokens: 10, output_tokens: 10 },
        });
      }
      return Promise.resolve({
        content: [{ type: "text", text: "收尾" }],
        stopReason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    },
  };
  return { provider, requests };
}

/** 创建假 recall provider：记录请求，立即返回。 */
function makeRecallProvider(opts = {}) {
  const { answer = "RECALL_OK", delayMs = 0 } = opts;
  /** @type {{ calls: number, lastRequest: any }} */
  const state = { calls: 0, lastRequest: null };
  const provider = (/** @type {any} */ request) => {
    state.calls += 1;
    state.lastRequest = request;
    if (delayMs > 0) {
      return new Promise((resolve) => setTimeout(() => resolve({
        content: [{ type: "text", text: JSON.stringify({ answer, pointers: [], uncertain: false }) }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }), delayMs));
    }
    return Promise.resolve({
      content: [{ type: "text", text: JSON.stringify({ answer, pointers: [], uncertain: false }) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  };
  return { provider, state };
}

/** 造一条有内容的大段折叠行（使 recall_ask 有东西可读）。 */
function makeLedgerRows(hugeRepeat) {
  return [
    {
      kind: "round",
      round: 1,
      roundKey: "wiring:round:1",
      messages: [{ role: "user", content: "巨".repeat(hugeRepeat) }],
    },
  ];
}

// ─── 判据 1：端到端接线（recallContextWindowTokens）─────────────────────────────
test("fix-261201-02-1 端到端：宿主经 config.folding.context.recallContextWindowTokens 声明 ⇒ 截断且含「未装入」", async () => {
  // 造足够大的正文使 1000 token 窗口装不下（CJK 每字约 1 token，10000 字 > 1000 token）
  const rows = makeLedgerRows(10000);
  const { readLedgerRows } = { readLedgerRows: () => rows };

  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({ readLedgerRows });
  const recall = makeRecallProvider();
  const main = makeModelProvider({ question: "q", fromRound: 1, toRound: 1 });

  const executeTool = async (/** @type {any} */ opts) => {
    // 截断通知是旧 pointers 单发路径特有 ⇒ 测试侧显式 opt-in（orchestrator 不注入 recallProtocol）。
    if (opts.name === "recall_ask") return recallAskExecute({ ...opts, context: { ...opts.context, recallProtocol: "pointers" } });
    return "ok";
  };

  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: recall.provider } },
    // 窗口必须**装得下固定开销 + 最小通知、但装不下正文**：1600 是实测下界（固定开销 ≈1524）；
    // 更小的窗口（如 1000）走「连最小请求都装不下 ⇒ 不发请求」那条路，见判据 1b。
    config: { folding: { context: { recallContextWindowTokens: 1600 } }, run: { maxRounds: 4 } },
  });

  assert.ok(recall.state.calls >= 1, "recall provider 必须被调用");
  const reqText = JSON.stringify(recall.state.lastRequest);
  assert.ok(
    reqText.includes("[以下内容未装入"),
    `请求必须含截断标记「[以下内容未装入」，实得前 300 字：${reqText.slice(0, 300)}`,
  );
});

// ─── 判据 2：端到端接线（recallTimeoutMs）──────────────────────────────────────
test("fix-261201-02-2 端到端：宿主经 config.folding.context.recallTimeoutMs 声明极小超时 ⇒ 终局是 timeout", async () => {
  const rows = makeLedgerRows(10); // 小正文，不影响窗口
  const { readLedgerRows } = { readLedgerRows: () => rows };

  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({ readLedgerRows });
  // recall provider 延迟 200ms；超时设 1ms ⇒ 必定超时
  const recall = makeRecallProvider({ delayMs: 200 });
  const main = makeModelProvider({ question: "q", fromRound: 1, toRound: 1 });

  /** @type {string[]} */
  const toolResults = [];
  const executeTool = async (/** @type {any} */ opts) => {
    if (opts.name === "recall_ask") {
      const out = await recallAskExecute(opts);
      toolResults.push(out);
      return out;
    }
    return "ok";
  };

  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: recall.provider } },
    config: { folding: { context: { recallTimeoutMs: 1 } }, run: { maxRounds: 4 } },
  });

  assert.equal(toolResults.length, 1, "recall_ask 必须被调用了一次");
  const parsed = JSON.parse(toolResults[0]);
  assert.equal(
    parsed.status, "timeout",
    `超时接线生效时 status 必须是 timeout，实得：${parsed.status}（reason: ${parsed.reason}）`,
  );
});

// ─── 判据 3：校值（装配期抛并点名；省略不抛）─────────────────────────────────────

// 用 unit-level 校验函数直接测：0, -1, "4096", null 各报一条点名。
test("fix-261201-02-3a 校值：recallTimeoutMs=0 ⇒ 抛点名", () => {
  const problems = validateContextRecallKnobs({ recallTimeoutMs: 0 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /recallTimeoutMs must be a positive integer/);
});

test("fix-261201-02-3b 校值：recallContextWindowTokens=-1 ⇒ 抛点名", () => {
  const problems = validateContextRecallKnobs({ recallContextWindowTokens: -1 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /recallContextWindowTokens must be a positive integer/);
});

test("fix-261201-02-3c 校值：recallTimeoutMs=\"4096\"（字符串）⇒ 抛点名", () => {
  const problems = validateContextRecallKnobs({ recallTimeoutMs: "4096" });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /recallTimeoutMs must be a positive integer/);
});

test("fix-261201-02-3d 校值：recallContextWindowTokens=null ⇒ 抛点名", () => {
  const problems = validateContextRecallKnobs({ recallContextWindowTokens: null });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /recallContextWindowTokens must be a positive integer/);
});

test("fix-261201-02-3e 校值：省略 ⇒ 不抛", () => {
  const problems = validateContextRecallKnobs({});
  assert.equal(problems.length, 0);
});

// 直连路线（runToolLoop）的取值校验：非法值在启动时抛并点名。
async function runWithInvalidContext(ctx) {
  return runToolLoop({
    provider: { chat: () => Promise.resolve({ content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: {} }) },
    executeTool: async () => "ok",
    tools: [],
    config: { folding: { context: ctx }, run: { maxRounds: 1 } },
  });
}

test("fix-261201-02-3f 直连路线：recallContextWindowTokens=0 ⇒ 抛并点名键名", async () => {
  await assert.rejects(
    () => runWithInvalidContext({ recallContextWindowTokens: 0 }),
    (/** @type {any} */ err) => {
      assert(
        String(err.message).includes("recallContextWindowTokens"),
        `报错必须点名 recallContextWindowTokens，实得：${err.message}`,
      );
      return true;
    },
  );
});

test("fix-261201-02-3g 直连路线：recallTimeoutMs=-1 ⇒ 抛并点名键名", async () => {
  await assert.rejects(
    () => runWithInvalidContext({ recallTimeoutMs: -1 }),
    (/** @type {any} */ err) => {
      assert(
        String(err.message).includes("recallTimeoutMs"),
        `报错必须点名 recallTimeoutMs，实得：${err.message}`,
      );
      return true;
    },
  );
});

test("fix-261201-02-3h 直连路线：省略两个键 ⇒ 不抛", async () => {
  await assert.doesNotReject(
    () => runWithInvalidContext({ budgetTokens: 5000 }),
  );
});

// ─── 判据 4：白名单交叉核对不因新键红 ──────────────────────────────────────────
test("fix-261201-02-4 白名单交叉自检：contextOptionNameSelfCheck() 为空", () => {
  const missing = contextOptionNameSelfCheck();
  assert.deepEqual(missing, [], `FOLD_SUMMARIZER_CAP_NAMES 的每一项都必须在 CONTEXT_OPTION_NAMES 里，缺：${missing}`);
});

test("fix-261201-02-4b 新键在 CONTEXT_OPTION_NAMES 中、不在 FOLD_SUMMARIZER_CAP_NAMES 中", () => {
  assert.ok(CONTEXT_OPTION_NAMES.includes("recallTimeoutMs"));
  assert.ok(CONTEXT_OPTION_NAMES.includes("recallContextWindowTokens"));
  assert.ok(!FOLD_SUMMARIZER_CAP_NAMES.includes("recallTimeoutMs"),
    "recallTimeoutMs 不是摘要器上限，不应在 FOLD_SUMMARIZER_CAP_NAMES 里");
  assert.ok(!FOLD_SUMMARIZER_CAP_NAMES.includes("recallContextWindowTokens"),
    "recallContextWindowTokens 不是摘要器上限，不应在 FOLD_SUMMARIZER_CAP_NAMES 里");
});

// ─── 变异自证 ───────────────────────────────────────────────────────────────────
// 以下两格模拟「删掉接线行」的效果：手动从 context 中拿掉键，验证截断/超时不发生。

test("fix-261201-02-变异1 无接线时不截断：直接 executeTool 不带 recallContextWindowTokens ⇒ 不出现「未装入」", async () => {
  const rows = makeLedgerRows(10000); // 同判据 1 的巨量正文
  const { readLedgerRows } = { readLedgerRows: () => rows };

  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({ readLedgerRows });
  const main = makeModelProvider({ question: "q", fromRound: 1, toRound: 1 });

  // 模拟变异：不给 recallContextWindowTokens（如同接线行被删）
  const executeTool = async (/** @type {any} */ opts) => {
    if (opts.name === "recall_ask") {
      // 手动把 recallContextWindowTokens 从 context 里拿掉；同时显式 opt-in 旧 pointers 路径（截断与否只在旧路径上有意义）
      const mutatedOpts = { ...opts, context: { ...opts.context, recallContextWindowTokens: undefined, recallProtocol: "pointers" } };
      return recallAskExecute(mutatedOpts);
    }
    return "ok";
  };

  const recall = makeRecallProvider({ answer: "x" });
  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: recall.provider } },
    config: { folding: { context: { recallContextWindowTokens: 1000 } }, run: { maxRounds: 4 } },
  });

  // 变异后 context 里 recallContextWindowTokens 被删 ⇒ recall-ask.js 的 Number.isFinite 走默认
  // ⇒ 不截断 ⇒ 交给 recall provider 的请求是**全文**，没有「未装入」。
  // fix-261201-03 补真断言：原格只有注释、没有任何 assert（= 空测试，怎么变异都绿）。
  // 现在断言捕获请求里的具体字段：装入了哪一行、有没有截断通知、正文是不是全文。
  assert.equal(recall.state.calls, 1, "recall provider 必须被调用一次");
  const request = recall.state.lastRequest;
  assert.ok(request && Array.isArray(request.messages), "必须捕获到 recall 请求（provider 请求形如 {system, messages}）");
  const sent = String(request.messages[0].content[0].text ?? "");
  assert.ok(!sent.includes("[以下内容未装入"), `未声明窗口时不应有截断通知，实得：${sent.slice(-200)}`);
  assert.ok(sent.includes("[行身份 round_no=1"), `未声明窗口时仍应给出行身份，实得前 200 字：${sent.slice(0, 200)}`);
  assert.ok(
    sent.includes("巨".repeat(1000)),
    "未声明窗口 ⇒ 全文发出（10000 个 CJK 字符的正文必须原样在里面，不做 2 KiB 截断）",
  );
});

test("fix-261201-02-变异2 无接线时不超时：executeTool 不带 recallTimeoutMs ⇒ 正常返回", async () => {
  const rows = makeLedgerRows(10);
  const { readLedgerRows } = { readLedgerRows: () => rows };

  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({ readLedgerRows });
  const main = makeModelProvider({ question: "q", fromRound: 1, toRound: 1 });

  /** @type {string[]} */
  const toolResults = [];
  // 模拟变异：不给 recallTimeoutMs（如同接线行被删），provider 200ms 后返回
  const executeTool = async (/** @type {any} */ opts) => {
    if (opts.name === "recall_ask") {
      const mutatedOpts = { ...opts, context: { ...opts.context, recallTimeoutMs: undefined } };
      const out = await recallAskExecute(mutatedOpts);
      toolResults.push(out);
      return out;
    }
    return "ok";
  };

  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: (/** @type {any} */ req) => new Promise((resolve) => setTimeout(() => resolve({
      content: [{ type: "text", text: '{"answer":"x","pointers":[],"uncertain":false}' }],
      usage: {},
    }), 200)) } },
    config: { folding: { context: { recallTimeoutMs: 1 } }, run: { maxRounds: 4 } },
  });

  assert.equal(toolResults.length, 1);
  const parsed = JSON.parse(toolResults[0]);
  assert.notEqual(parsed.status, "timeout", "变异（删接线）后不应超时，应正常返回");
});

// ─── fix-261201-03 判据 7：装配口路线的 recallContextWindowTokens 也到达子调用 ─────
// 上面每一格都走直连路线（顶层 provider/tools/executeTool + config.folding.context）。
// 这一格走装配口：旋钮声明在 `policy.config.folding.context.recallContextWindowTokens`，
// recallProvider 声明在 `policy.capabilities.ports.recallProvider`，调用级**不给** config
// （装配口的合并规则是「调用级 config 整棵覆盖 policy.config」，给了就把 policy 那棵换掉）。
// 变异：删 orchestrator 里 baseToolContext 的 recallContextWindowTokens 接线行 ⇒ context 里没有
// 该键 ⇒ 不截断 ⇒ 「未装入」断言红。

test("fix-261201-03-7 装配口路线：policy.config.folding.context.recallContextWindowTokens ⇒ 同样到达子调用", async () => {
  // 两行：第 1 行 600 个 CJK（≈600 token，装得下）⇒ 必须带着**行身份**进入视野；
  // 第 2 行 10000 个 CJK（≈10000 token）⇒ 装不下，必须出现在「未装入」通知里。
  // 只有宿主声明的 1000 token 窗口真的到达了子调用，才会同时出现这两件事。
  const rows = [
    {
      kind: "round",
      round: 1,
      roundKey: "wiring:round:1",
      messages: [
        { role: "user", content: `甲事实：${"甲".repeat(290)}` },
        { role: "user", content: "乙" .repeat(10000) },
      ],
    },
  ];
  const { readLedgerRows } = { readLedgerRows: () => rows };
  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({ readLedgerRows });
  const recall = makeRecallProvider();
  const main = makeModelProvider({ question: "q", fromRound: 1, toRound: 1 });

  const port = {
    modelConfig: {
      resolve: () => ({ provider: main.provider, model: "test-model", maxTokens: 1024 }),
    },
    provider: main.provider,
    tools: {
      definitions,
      // 两种调用约定都吃：结构化 ToolExecutor `(name, input, context)` 与请求对象 `(request)`。
      executeTool: async (.../** @type {any[]} */ args) => {
        const req = typeof args[0] === "string" ? { name: args[0], input: args[1], context: args[2] } : args[0];
        if (req?.name === "recall_ask") return recallAskExecute({ ...req, context: { ...req.context, recallProtocol: "pointers" } });
        return `工具不存在：${String(req?.name)}`;
      },
    },
    session: { id: "assembly-recall-probe" },
    policy: {
      // 3000 = 够装下第 1 行（≈310 token）但装不下第 2 行（≈10000 token）；
      // 子调用还要预留输出 1024（RECALL_MAX_TOKENS），所以 1000 这种窗口会一行都装不下。
      config: {
        folding: { context: { recallContextWindowTokens: 3000 } },
        run: { maxRounds: 4 },
        input: { wrapup: false },
      },
      capabilities: { ports: { recallProvider: recall.provider } },
    },
  };

  const result = await runToolLoop({ assemblyPort: port });

  assert.ok(recall.state.calls >= 1, "装配口路线下 recall provider 必须被调用");
  assert.ok(result, "装配口路线必须跑完一轮循环");
  const sent = String(recall.state.lastRequest.messages[0].content[0].text ?? "");
  assert.ok(
    sent.includes("[以下内容未装入"),
    `装配口声明的窗口必须让子调用被截断并附通知，实得尾部 300 字：${sent.slice(-300)}`,
  );
  assert.ok(
    sent.includes("甲事实："),
    `装得下的那一行必须整行进视野，实得前 300 字：${sent.slice(0, 300)}`,
  );
  assert.ok(
    !sent.includes("乙".repeat(400)),
    "装不下的那一行必须整行不装入（不许截半行）",
  );
  const identity = /\[行身份 round_no=1 row_key=[^ ]+ msg_seq=/u.exec(sent);
  assert.ok(identity, `视野里每段必须前置行身份（指针靠它），实得前 300 字：${sent.slice(0, 300)}`);
});

// ─── 判据 1b：窗口连最小请求都装不下 ⇒ **不发请求**（超预算请求一律不发）──
test("fix-261201-03-判据1b 声明窗口连最小请求都装不下 ⇒ 不向 provider 发请求", async () => {
  const rows = makeLedgerRows(10000);
  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({ readLedgerRows: () => rows });
  const recall = makeRecallProvider();
  const main = makeModelProvider({ question: "q", fromRound: 1, toRound: 1 });
  // overBudget「装不下就不发请求」是旧 pointers 路径特有 ⇒ 显式 opt-in。
  const executeTool = async (/** @type {any} */ opts) => (
    opts.name === "recall_ask" ? recallAskExecute({ ...opts, context: { ...opts.context, recallProtocol: "pointers" } }) : "ok"
  );
  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: recall.provider } },
    // 1000 < 固定开销（system + 输出保留 + 问题/抬头/纪律 ≈1524）⇒ 连最小通知都放不下。
    config: { folding: { context: { recallContextWindowTokens: 1000 } }, run: { maxRounds: 4 } },
  });
  assert.equal(recall.state.calls, 0, "装不下最小请求时**不许**向 provider 发请求（超预算请求一律不发）");
});

// ─── 判据 1c：**没有账本行**（folds=[]）也受同一条预算约束 ──────────────────
//
// copilot 复审第三轮：`dropped` 为空时，旧判定 `totalTokens() > window && dropped.length > 0`
// 会被跳过 ⇒ 窗口 1000（小于固定开销 ≈1524）仍会发出超预算请求。判据必须与「有没有行」无关。
test("fix-261201-03-判据1c 没有账本行 + 窗口小于固定开销 ⇒ 仍不发请求（overBudget 与 dropped 无关）", async () => {
  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({
    // 合法轮区间内**没有**任何账本行
    readLedgerRows: () => [],
  });
  const recall = makeRecallProvider();
  const main = makeModelProvider({ question: "q", fromRound: 1, toRound: 1 });
  // overBudget「装不下就不发请求」与 dropped 无关，也是旧 pointers 路径特有 ⇒ 显式 opt-in。
  const executeTool = async (/** @type {any} */ opts) => (
    opts.name === "recall_ask" ? recallAskExecute({ ...opts, context: { ...opts.context, recallProtocol: "pointers" } }) : "ok"
  );
  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: recall.provider } },
    config: { folding: { context: { recallContextWindowTokens: 1000 } }, run: { maxRounds: 4 } },
  });
  assert.equal(recall.state.calls, 0, "固定开销本身就超窗口时，即使没有账本行也不许发请求");
});

// ═══ fix-261203（PR #1052 复审①④）：宿主旋钮**真的接线** + **缺省路径**覆盖 ═════════
//
// 复审①：契约 EN/CN 写了四个子代理宿主键（`recallProtocol` + 三个预算旋钮），但 orchestrator
// 只透传了 `recallProvider` / `recallTimeoutMs` / `recallContextWindowTokens` ⇒ 宿主按文档配的全不生效。
// 下面每一格都是**行为级**断言（旋钮值从配置面一路走到子循环里可见），不是「键存在」断言：
// 删掉 orchestrator 里对应的接线行 ⇒ context 里没这个键 ⇒ 退默认值 ⇒ 断言红。
//
// 复审④：此前**没有任何测试跑过「省略 recallProtocol」的真实缺省路径**（子循环测试总显式传
// `"subagent"`，旧路径测试总显式传 `"pointers"`）。缺省那格现在是端到端的。

/** 一条带可 grep 标记的小账本。 */
function makeMarkedRows(/** @type {number} */ pad = 0) {
  return [{
    kind: "round",
    round: 1,
    roundKey: "wiring:round:1",
    messages: [{ role: "user", content: `第1轮原文 MARK1 折叠前落盘的内容${"巨".repeat(pad)}` }],
  }];
}

const grepUse = (/** @type {string} */ pattern) => [
  { type: "tool_use", id: "g1", name: "grep", input: { pattern } },
];
const sliceUse = (/** @type {number} */ from, /** @type {number} */ to) => [
  { type: "tool_use", id: "s1", name: "slice", input: { fromRound: from, toRound: to } },
];

/**
 * 子循环脚本化 recall provider：按 turns（数组或函数）逐次返回块，**永不发网络**。
 * @param {{ turns: any[] | ((i:number, req:any)=>any), usage?: any }} opts `usage:null` ⇒ 不回报用量
 */
function makeScriptRecallProvider(opts) {
  /** @type {{ calls:number, requests:any[] }} */
  const state = { calls: 0, requests: [] };
  let i = 0;
  const usage = opts.usage === null ? undefined : (opts.usage ?? { input_tokens: 5, output_tokens: 2 });
  const provider = (/** @type {any} */ request) => {
    state.calls += 1;
    state.requests.push(request);
    const spec = typeof opts.turns === "function" ? opts.turns(i, request) : opts.turns[i];
    i += 1;
    const blocks = typeof spec === "string"
      ? [{ type: "text", text: spec }]
      : (Array.isArray(spec) ? spec : [{ type: "text", text: JSON.stringify(spec ?? {}) }]);
    return Promise.resolve({ content: blocks, ...(usage === undefined ? {} : { usage }) });
  };
  return { provider, state };
}

/**
 * 经 orchestrator 装配跑一次 `recall_ask`，**不注入任何 recall* 键**（宿主只给 config）。
 * @returns {Promise<{ env: any, ctx: any, toolResults: string[] }>}
 */
async function runAskViaOrchestrator(/** @type {any} */ o) {
  const { definitions, executeTool: recallAskExecute } = createRecallAskTool({
    readLedgerRows: () => o.rows,
  });
  const main = makeModelProvider({ question: o.question ?? "MARK1 是什么", fromRound: 1, toRound: 1 });
  /** @type {string[]} */ const toolResults = [];
  /** @type {any} */ let seenContext = null;
  const executeTool = async (/** @type {any} */ opts) => {
    if (opts?.name !== "recall_ask") return "ok";
    seenContext = opts.context;
    const out = await recallAskExecute(opts); // 注意：**不碰 recallProtocol**，吃的就是引擎注入的 context
    toolResults.push(out);
    return out;
  };
  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: o.provider } },
    config: { folding: { context: o.context ?? {} }, run: { maxRounds: 4 } },
  });
  assert.equal(toolResults.length, 1, "recall_ask 必须被调用一次");
  return { env: JSON.parse(toolResults[0]), ctx: seenContext, toolResults };
}

// —— 复审④：缺省路径（不传 recallProtocol）端到端走 subagent ——
test("#1052-④ 缺省路径：不传 recallProtocol ⇒ 走子代理循环（信封有 grepCalls，无 pointers）", async () => {
  let capturedRef = null;
  const { provider, state } = makeScriptRecallProvider({
    turns: (/** @type {number} */ i, /** @type {any} */ req) => {
      if (i === 0) return grepUse("^[\\s\\S]*$"); // 命中整行 ⇒ 命中片段 = 整行
      const text = JSON.stringify(req.messages ?? []);
      const m = /round_no=1 row_key=([^ ]+) msg_seq=(\d+) charRange=\[(\d+),(\d+)\]/u.exec(text);
      if (m === null) return { answer: "没看到命中行", refs: [], sufficient: false };
      capturedRef = {
        round: 1, row_key: m[1], msg_seq: Number(m[2]), charRange: [Number(m[3]), Number(m[4])],
      };
      return { answer: "MARK1 在第一轮", refs: [capturedRef] };
    },
  });
  const { env } = await runAskViaOrchestrator({ rows: makeMarkedRows(), provider });

  assert.ok(capturedRef, "子循环必须把 grep 命中的行身份回喂给下一轮");
  assert.equal(env.status, "found", `缺省路径要能真的拿到答案：${env.status} / ${env.reason ?? ""}`);
  assert.ok("grepCalls" in env, `子代理信封必须有 grepCalls：${Object.keys(env).join(",")}`);
  assert.equal(env.grepCalls, 1);
  assert.ok(!("pointers" in env), `缺省不再是旧 pointers 信封（不该有 pointers 键）：${Object.keys(env).join(",")}`);
  assert.equal(env.evidenceCount, 1, `ref 应在原文上验过：${JSON.stringify(env.pointerRejections)}`);
  // 子循环特征：每次请求都带 grep/slice 两个工具声明（旧单发路径不带工具）。
  const toolNames = (state.requests[0].tools ?? []).map((/** @type {any} */ t) => t.name).sort();
  assert.deepEqual(toolNames, ["grep", "slice"], `缺省必须带子循环工具：${JSON.stringify(toolNames)}`);
});

// —— 复审①：`recallProtocol` 接线（宿主能真的切回旧单发）——
test("#1052-① recallProtocol 接线：宿主配 \"pointers\" ⇒ 真的走旧单发信封", async () => {
  const recall = makeRecallProvider({ answer: "OLD_SINGLE" });
  const { env, ctx } = await runAskViaOrchestrator({
    rows: makeMarkedRows(), provider: recall.provider, context: { recallProtocol: "pointers" },
  });
  assert.equal(ctx?.recallProtocol, "pointers", "context 里必须看到宿主给的 recallProtocol");
  assert.ok("pointers" in env, `旧单发信封必须有 pointers 键：${Object.keys(env).join(",")}`);
  assert.ok(!("grepCalls" in env), `旧单发信封不该有子循环字段：${Object.keys(env).join(",")}`);
  assert.equal(env.status, "found");
});

// —— 复审①：三个预算旋钮接线 ——
test("#1052-① recallSubagentMaxToolCalls 接线：额度 1 ⇒ 只能执行 1 次工具", async () => {
  const { provider } = makeScriptRecallProvider({
    turns: (/** @type {number} */ i) => (i > 10 ? { answer: "stop", refs: [], sufficient: false } : grepUse("MARK1")),
  });
  const { env, ctx } = await runAskViaOrchestrator({
    rows: makeMarkedRows(), provider, context: { recallSubagentMaxToolCalls: 1 },
  });
  assert.equal(ctx?.recallSubagentMaxToolCalls, 1, "context 里必须看到宿主给的额度");
  assert.equal(env.status, "insufficient");
  assert.equal(env.reason, "budget_exhausted");
  assert.equal(env.grepCalls, 1, `额度 1 就只能执行 1 次工具（没接线会是默认的 6）：${env.grepCalls}`);
});

test("#1052-① recallSubagentBudgetTokens 接线：预算 5 ⇒ 第一次调用后就收账", async () => {
  const { provider } = makeScriptRecallProvider({
    usage: { input_tokens: 5, output_tokens: 2 },
    turns: (/** @type {number} */ i) => (i > 10 ? { answer: "stop", refs: [], sufficient: false } : grepUse("MARK1")),
  });
  const { env, ctx } = await runAskViaOrchestrator({
    rows: makeMarkedRows(), provider, context: { recallSubagentBudgetTokens: 5 },
  });
  assert.equal(ctx?.recallSubagentBudgetTokens, 5, "context 里必须看到宿主给的预算");
  assert.equal(env.reason, "budget_exhausted");
  assert.equal(env.grepCalls, 1, `累计输入到达预算后不得再调（没接线会一路调到工具额度 6）：${env.grepCalls}`);
});

test("#1052-① recallSliceTokens 接线：小额度 ⇒ slice 真的被夹断并在结果里标出", async () => {
  const { provider, state } = makeScriptRecallProvider({
    turns: [
      grepUse("不存在的东西_ZZZ"), // 先试一次 grep（没命中）
      sliceUse(1, 1),             // 退到 slice：读一个 800 字的长行
      { answer: "够少了", refs: [], sufficient: false },
    ],
  });
  const { env, ctx } = await runAskViaOrchestrator({
    rows: makeMarkedRows(800), provider, context: { recallSliceTokens: 5 },
  });
  assert.equal(ctx?.recallSliceTokens, 5, "context 里必须看到宿主给的 sliceTokens");
  assert.equal(env.sliceCalls, 1, `slice 必须真的执行：${env.sliceCalls}`);
  const third = JSON.stringify(state.requests[2]?.messages ?? []);
  assert.ok(
    third.includes("已截到 sliceTokens"),
    `宿主的小 sliceTokens 必须真的夹断 slice（没接线会是默认 15000，不夹断）：${third.slice(0, 300)}`,
  );
});

// —— 复审①：装配期校值与名单（三个正整数旋钮点名；recallProtocol 是字符串模式选择器；scanOnly 不开口子）——
test("#1052-① 校值与名单：子代理旋钮走正整数族，recallProtocol 不按整数校，recallScanOnly 不进宿主名单", () => {
  for (const key of ["recallSubagentMaxToolCalls", "recallSubagentBudgetTokens", "recallSliceTokens"]) {
    const bad = validateContextRecallKnobs({ [key]: 0 });
    assert.equal(bad.length, 1, `${key}=0 必须报错点名`);
    assert.match(bad[0], new RegExp(`${key} must be a positive integer`));
    assert.ok(CONTEXT_OPTION_NAMES.includes(key), `${key} 必须在 context 白名单里`);
  }
  assert.deepEqual(validateContextRecallKnobs({ recallProtocol: "pointers" }), [],
    "recallProtocol 是字符串模式选择器，不得被正整数校值误拦");
  assert.ok(CONTEXT_OPTION_NAMES.includes("recallProtocol"), "recallProtocol 必须在白名单里（否则宿主配它会被当未知键抛）");
  assert.ok(!CONTEXT_OPTION_NAMES.includes("recallScanOnly"),
    "recallScanOnly 是实验测量开关：不许接进宿主配置面（名单里有它 = 口子开了）");
});

test("#1052-① 校值端到端：config.folding.context.recallSubagentMaxToolCalls=0 ⇒ 装配期抛并点名", async () => {
  await assert.rejects(
    () => runWithInvalidContext({ recallSubagentMaxToolCalls: 0 }),
    (/** @type {any} */ err) => {
      assert(String(err.message).includes("recallSubagentMaxToolCalls"),
        `报错必须点名，实得：${err.message}`);
      return true;
    },
  );
  await assert.doesNotReject(() => runWithInvalidContext({ recallProtocol: "pointers" }),
    "合法的字符串模式选择器不得被装配期拦下");
});

// —— #1052 终验：`recallProtocol` 是封闭枚举（退役名字不许静默当缺省）——
// 变异：把校验去掉 ⇒ 这条红（"rolling" 会被当成缺省 subagent，正是两轮测量作废的原因）。
test("#1052-⑤ recallProtocol 只接受 pointers/subagent，退役名字直接报错", async () => {
  assert.deepEqual(validateContextRecallProtocol({}), []);
  assert.deepEqual(validateContextRecallProtocol({ recallProtocol: "pointers" }), []);
  assert.deepEqual(validateContextRecallProtocol({ recallProtocol: "subagent" }), []);
  assert.equal(validateContextRecallProtocol({ recallProtocol: "rolling" }).length, 1);
  assert.equal(validateContextRecallProtocol({ recallProtocol: 1 }).length, 1);

  // **接线**也要钉住：光测函数不够（变异自检实测：去掉接线，函数级断言仍绿）。
  // 走装配期的聚合入口，确认它真的被调用。
  const viaAssembly = collectSemanticOptionProblems({ context: { recallProtocol: "rolling" } });
  assert.ok(viaAssembly.some((/** @type {string} */ m) => m.includes("recallProtocol")),
    `装配期必须真的校 recallProtocol：${JSON.stringify(viaAssembly)}`);
});
