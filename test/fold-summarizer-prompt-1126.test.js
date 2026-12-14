// @ts-check
// issue #1126：折叠摘要器提示词可配置（`config.folding.context.summarizerPrompt`）。
//
// 三个口径一次钉住：
//   ① **缺省逐字不变**：两键都不给 ⇒ 摘要请求的 `system` 与 user 正文开头与今天逐字相同；
//   ② **传了就真生效**：`system` 覆盖 `createProviderSummarizer` 的默认 system，
//      `promptGuide` 覆盖 `fold-llm` 的 `createSummarizerPromptGuide(recoveryHint)`（逐字使用）；
//   ③ **非法值两条路线同一句话**：非纯对象 / 未知键 / 空串 ⇒ `TypeError`（装配口与直连同源）。
//
// 零真实 LLM：provider 侧全是假 chat。摘要请求的**识别**不靠 system 文案（那正是被测对象），
// 而靠 `serializeFoldedMessagesWithMeta` 恒写的 `【被折叠的轮次】` 头，避免断言自己吃掉自己。
import test from "node:test";
import assert from "node:assert/strict";

import { createAssemblyPort } from "../src/assembly.js";
import { CONTEXT_OPTION_NAMES } from "../src/assembly-validators.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { runDirect } from "./helpers/run-direct.js";

const DEFAULT_SUMMARY_SYSTEM = "你是对话历史压缩器。只输出摘要正文，不要调用工具，不要寒暄。";
const DEFAULT_GUIDE_PREFIX = "请把被折叠轮次整理成可继续工作的日志。";
const FOLDED_PAYLOAD_MARKER = "【被折叠的轮次】";
const LONG_SUMMARY = `## 阶段\n${"完成初始化与骨架。".repeat(20)}`
  + "\n## 下一步\n已完成项禁止重做；继续收尾。";

/** @param {unknown} content @returns {string} */
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block !== null && typeof block === "object"
      && typeof /** @type {any} */ (block).text === "string"
      ? /** @type {any} */ (block).text
      : ""))
    .filter((value) => value !== "")
    .join("\n");
}

/** @param {any} request @returns {string} */
function userTextOf(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => textOf(message?.content)).join("\n\n");
}

function createFakeProvider() {
  /** @type {any[]} */
  const summaryRequests = [];
  const provider = {
    protocol: "fake",
    model: "fake-model",
    summaryRequests,
    async chat(request) {
      if (userTextOf(request).includes(FOLDED_PAYLOAD_MARKER)) {
        summaryRequests.push(request);
        return {
          content: [{ type: "text", text: LONG_SUMMARY }],
          stopReason: "end_turn",
          usage: { input_tokens: 900, output_tokens: 50 },
        };
      }
      return {
        content: [{ type: "tool_use", id: "work-1", name: "work", input: { path: "src/a.js" } }],
        stopReason: "tool_use",
        usage: { input_tokens: 100, output_tokens: 20 },
      };
    },
  };
  return provider;
}

/**
 * 多轮折叠（夹具与 `test/loop-fold-context-knobs-469.test.js` 同源）：预算抬到 1500 让历史先长过
 * `MIN_KEEP_ROUNDS=5` 再折，`maxRounds: 16` 保证至少发生一次折叠摘要调用。
 */
function runFolding(provider, context) {
  return runDirect({
    provider,
    initialUserMessage: `start ${"y".repeat(600)}`,
    executeTool: async ({ id }) => `tool output for ${id} ${"z".repeat(400)}`,
    maxRounds: 16,
    completion: false,
    wrapup: false,
    config: {
      folding: { context: { budgetTokens: 1500, keepRounds: 5, ...context } },
    },
    store: createMemoryTranscriptStore(),
    runId: `issue-1126-summarizer-prompt-${process.pid}`,
  });
}

/** @param {unknown} context */
function assembleWithContext(context) {
  return createAssemblyPort({
    modelConfig: { resolve: async () => ({ contextWindowTokens: 100_000, maxOutputTokens: 1000 }) },
    provider: createFakeProvider(),
    tools: { definitions: [], async executeTool() {} },
    store: createMemoryTranscriptStore(),
    session: { id: `issue-1126-assembly-${process.pid}` },
    policy: { context },
  });
}

test("#1126 缺省不配 ⇒ 摘要请求的 system 与 user 正文逐字等于今天", async () => {
  const provider = createFakeProvider();
  await runFolding(provider, {});
  assert.ok(provider.summaryRequests.length >= 1, "夹具必须真的触发至少一次折叠摘要");
  for (const request of provider.summaryRequests) {
    assert.equal(request.system, DEFAULT_SUMMARY_SYSTEM);
    assert.ok(userTextOf(request).startsWith(DEFAULT_GUIDE_PREFIX),
      "默认 guide 的开头必须逐字保留");
  }
  // 白名单不收这个键 ⇒ 宿主给对了值会被判「未知 context 子键」（#493 形状）。
  assert.ok(CONTEXT_OPTION_NAMES.includes("summarizerPrompt"));
});

test("#1126 summarizerPrompt.system 覆盖 system，user 正文仍是默认 guide", async () => {
  const provider = createFakeProvider();
  await runFolding(provider, { summarizerPrompt: { system: "CUSTOM_SUMMARY_SYSTEM_1126" } });
  assert.ok(provider.summaryRequests.length >= 1);
  for (const request of provider.summaryRequests) {
    assert.equal(request.system, "CUSTOM_SUMMARY_SYSTEM_1126");
    assert.ok(userTextOf(request).startsWith(DEFAULT_GUIDE_PREFIX));
  }
});

test("#1126 summarizerPrompt.promptGuide 覆盖 guide，system 仍是默认", async () => {
  const provider = createFakeProvider();
  await runFolding(provider, { summarizerPrompt: { promptGuide: "CUSTOM_GUIDE_1126" } });
  assert.ok(provider.summaryRequests.length >= 1);
  for (const request of provider.summaryRequests) {
    assert.equal(request.system, DEFAULT_SUMMARY_SYSTEM);
    const text = userTextOf(request);
    assert.ok(text.startsWith("CUSTOM_GUIDE_1126"), `guide 必须逐字使用：${text.slice(0, 60)}`);
    assert.ok(!text.includes(DEFAULT_GUIDE_PREFIX), "默认 guide 不得再出现在摘要请求里");
    assert.ok(text.includes(FOLDED_PAYLOAD_MARKER), "被折内容照旧要发出去");
  }
});

test("#1126 两键都给 ⇒ 两处都生效", async () => {
  const provider = createFakeProvider();
  await runFolding(provider, {
    summarizerPrompt: { system: "BOTH_SYSTEM_1126", promptGuide: "BOTH_GUIDE_1126" },
  });
  assert.ok(provider.summaryRequests.length >= 1);
  for (const request of provider.summaryRequests) {
    assert.equal(request.system, "BOTH_SYSTEM_1126");
    const text = userTextOf(request);
    assert.ok(text.startsWith("BOTH_GUIDE_1126"));
    assert.ok(!text.includes(DEFAULT_GUIDE_PREFIX));
  }
});

test("#1126 校验：非纯对象 ⇒ config.folding.context.summarizerPrompt must be a plain object", async () => {
  for (const value of ["x", [], 42, null]) {
    await assert.rejects(
      runFolding(createFakeProvider(), { summarizerPrompt: value }),
      (error) => {
        assert.ok(error instanceof TypeError, `${JSON.stringify(value)} 必须是 TypeError`);
        assert.ok(String(error.message)
          .includes("config.folding.context.summarizerPrompt must be a plain object"),
        `文案必须点名整对象形状：${error.message}`);
        return true;
      },
    );
    // 装配口同一句话（#496：两条路线不得给两种答案）。
    assert.throws(() => assembleWithContext({ summarizerPrompt: value }), (error) => {
      assert.ok(error instanceof TypeError);
      assert.ok(String(error.message)
        .includes("config.folding.context.summarizerPrompt must be a plain object"));
      return true;
    });
  }
});

test("#1126 校验：未知键 ⇒ ...<key> is not accepted（fail-loud，不静默吞）", async () => {
  await assert.rejects(
    runFolding(createFakeProvider(), { summarizerPrompt: { foo: "x" } }),
    (error) => {
      assert.ok(error instanceof TypeError);
      assert.ok(String(error.message)
        .includes("config.folding.context.summarizerPrompt.foo is not accepted"),
      `必须点名未知键：${error.message}`);
      return true;
    },
  );
  assert.throws(() => assembleWithContext({ summarizerPrompt: { foo: "x" } }), (error) => {
    assert.ok(error instanceof TypeError);
    assert.ok(String(error.message)
      .includes("config.folding.context.summarizerPrompt.foo is not accepted (accepted: system, promptGuide)"));
    return true;
  });
});

test("#1126 校验：空串 ⇒ ...<key> must be a non-empty string", async () => {
  for (const key of ["system", "promptGuide"]) {
    await assert.rejects(
      runFolding(createFakeProvider(), { summarizerPrompt: { [key]: "" } }),
      (error) => {
        assert.ok(error instanceof TypeError);
        assert.ok(String(error.message)
          .includes(`config.folding.context.summarizerPrompt.${key} must be a non-empty string`),
        `必须点名那个键：${error.message}`);
        return true;
      },
    );
    assert.throws(() => assembleWithContext({ summarizerPrompt: { [key]: "" } }), (error) => {
      assert.ok(error instanceof TypeError);
      assert.ok(String(error.message)
        .includes(`config.folding.context.summarizerPrompt.${key} must be a non-empty string`));
      return true;
    });
  }
});
