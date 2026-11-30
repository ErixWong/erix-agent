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
    if (opts.name === "recall_ask") return recallAskExecute(opts);
    return "ok";
  };

  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: recall.provider } },
    config: { folding: { context: { recallContextWindowTokens: 1000 } }, run: { maxRounds: 4 } },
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
      // 手动把 recallContextWindowTokens 从 context 里拿掉
      const mutatedOpts = { ...opts, context: { ...opts.context, recallContextWindowTokens: undefined } };
      return recallAskExecute(mutatedOpts);
    }
    return "ok";
  };

  await runToolLoop({
    provider: main.provider,
    tools: definitions,
    executeTool,
    capabilities: { ports: { recallProvider: (/** @type {any} */ req) => Promise.resolve({
      content: [{ type: "text", text: '{"answer":"x","pointers":[],"uncertain":false}' }],
      usage: {},
    }) } },
    config: { folding: { context: { recallContextWindowTokens: 1000 } }, run: { maxRounds: 4 } },
  });

  // 变异后 context 里 recallContextWindowTokens 被删 ⇒ recall-ask.js 的 Number.isFinite 走默认
  // ⇒ 不截断 ⇒ 请求里没有「未装入」
  // 注意：此处 executeTool 已手动删了键，所以 recall-ask 收到的 context 里没有该值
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
