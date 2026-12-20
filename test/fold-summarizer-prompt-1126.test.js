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
const DEFAULT_GUIDE_PREFIX = "请把被折叠轮次整理成一份可继续工作的日志。";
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
    // 评审 #1126 第 2 条：整份默认 guide 逐字比（片段前缀看不出后面多一个空格/换行）。
    // 评审 #1126 第 2 条：整份默认 guide 逐字比（片段前缀看不出后面多一个空格/换行）。
    // 唯一按运行期变化的是 `恢复提示：` 后面那句（有无笔记工具/证据），所以把它夹在 head/tail 之间。
    const actualText = userTextOf(request);
    assert.ok(actualText.startsWith(GOLDEN_GUIDE_HEAD), "默认 guide 前半段必须逐字等于改动前那份");
    assert.ok(actualText.includes(GOLDEN_GUIDE_TAIL), "默认 guide 后半段必须逐字等于改动前那份");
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

// 改动前 `createSummarizerPromptGuide()` 的字面（golden，issue #1126 评审补丁；中间那句运行期 hint 夹在两者之间）。
const GOLDEN_GUIDE_HEAD = "请把被折叠轮次整理成一份可继续工作的日志。只输出下面三段（标题 / 描述 / 白板），顺序固定，段外不要写别的；不要给标题或描述加列表、表格或 Markdown 标题。\n\n标题：<一句话标题，不超过 60 个字符>\n描述：<自解释的一段话，不超过 500 token（按 estimateTokens 计）。必须写清四样：① 做了什么、结果如何（改到哪些文件就在句子里点出文件名，不列清单）；② 验证结论（跑了什么检查、结论是什么）；③ 2–4 个原文里出现过的字面词（文件名 / 工具名 / 报错原文 / 标识符）——它们同时是之后检索原文的线索；④ 不写「上面」「刚才」「该文件」这类依赖上下文的指代。只写原文里真有的动作，不推测。确实无法概括时只留前缀，不要写「无」。>\n白板：<本 run 现状的整块全文，不超过 1500 token（按 estimateTokens 计）。规则：\n  • 整块替换：交回的是下一版白板的完整全文（不是增量）；引擎只校验长度后整块覆盖，装不下要自己取舍。\n  • 只写「现在还需要知道的事」：做完的事立刻从待办里退场。推荐四节：## 约束（用户定的边界）/ ## 待办（未完成项 + 「已完成项禁止重做」；本折没有可执行事务就写「本折无具体事务」）/ ## 教训（踩过的坑）/ ## 当前阶段（一行进度）。\n  • 不要把细节抄进白板：文件计数、模块清单、常量表、类名列表属于描述、笔记或原文，不属于白板。\n  • 没东西可写：整行只写「白板：」前缀、后面留空（不要写「无」）；要显式清空整块白板，整块只写一行「白板：（空）」。>\n\n恢复提示：需要原文请重读文件；无可复原的决策记录";
const GOLDEN_GUIDE_TAIL = "\n\n历史工具结果留痕：若被折轮次包含恢复工具结果，在描述里记下工具名称、调用轮次、查询词与结论，内容必须来自原文。";

// 评审 #1126 第 1 条：拆轮路径（`split-round.js` 的 `summarizer({ messages })`）不传 per-call guide，
// 只吃实例级那份 ⇒ 覆盖必须也装到实例级，否则「配了但在拆轮那条路上退回默认 guide」。
test("#1126 实例级 promptGuide 覆盖在「不传 per-call guide」的调用上生效", async () => {
  const { createProviderSummarizer } = await import("../src/compact/provider-summarizer.js");
  /** @type {any[]} */
  const requests = [];
  const summarize = createProviderSummarizer({
    chat: async (request) => {
      requests.push(request);
      return { content: [{ type: "text", text: "## 摘要\n内容" }], stopReason: "end_turn" };
    },
    promptGuide: "INSTANCE_GUIDE_1126",
  });
  await summarize({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(requests.length, 1);
  assert.ok(userTextOf(requests[0]).startsWith("INSTANCE_GUIDE_1126"),
    "实例级 promptGuide 必须出现在不传 per-call guide 的请求里");
});
