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
