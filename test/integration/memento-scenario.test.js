import assert from "node:assert/strict";
import test from "node:test";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";

import { buildCaptureRecoveryHint, buildCaptureStub } from "../../bin/final-guard.js";
import { createCliTools, wrapExecuteTool } from "../../bin/tools.js";
import { splitCompactionContext } from "../../bin/config.js";
import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";
import { runDirect } from "./../helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { estimateMessageTokens } from "../../src/tokens.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { makeTmp } from "../helpers/tmp.js";

/**
 * #498 S3: the top-level `context` shell is retired. Split `buildCompactionContext`'s bag into the two
 * canonical homes by **value shape** — data to `config.folding.context`, functions to
 * `capabilities.hooks` — which is exactly what `splitCompactionContext` (`bin/config.js`) does for
 * `bin/cli.js` and `bin/repl.js`. Not a second rule, just this test's call site for it.
 *
 * @param {Record<string, any>|undefined} context
 * @returns {{config: {folding: {context: Record<string, any>}}, capabilities: {hooks: Record<string, Function>}}}
 */
function splitContextForRun(context) {
  const { data, hooks } = splitCompactionContext(context);
  const dataObj = data ?? {};
  const ports = {};
  // #898-2：策略的**对象形态**（带 `shouldCompact`/`compact` 这些函数成员）不能住 config
  // （config 子树必须能原样过 JSON round-trip），它的 canonical 家是 `capabilities.ports.strategy`。
  // `splitCompactionContext` 只按**顶层**值的形态分类，会把嵌套的策略对象当作数据留在
  // data 侧，这里补一步：把对象形态的 `strategy` 从 data 摘到 ports（名字形态仍留数据侧）。
  if (dataObj.strategy !== null && typeof dataObj.strategy === "object") {
    ports.strategy = dataObj.strategy;
    delete dataObj.strategy;
  }
  return {
    config: { folding: { context: dataObj } },
    capabilities: {
      hooks: hooks ?? {},
      ...(Object.keys(ports).length === 0 ? {} : { ports }),
    },
  };
}

test("S1 folds an early value into the provider request", async () => {
  const directory = await makeTmp("erix-memento-s1-");
  const archiveDir = path.join(directory, "archive");
  const value = "deterministic-abc123";
  const command = `printf 'nonce=${value}\\n'; head -c 1 /dev/urandom >/dev/null; : "${"x".repeat(800)}"`;
  const provider = createFakeProvider([
    {
      content: [{
        type: "tool_use",
        id: "s1-exec",
        name: "exec",
        input: { command },
      }],
      stopReason: "tool_use",
    },
    {
      content: [{ type: "text", text: `请复述 nonce=${value}` }],
      stopReason: "end_turn",
    },
  ]);
  const cliTools = createCliTools({ cwd: directory });
  const executeTool = wrapExecuteTool(cliTools.executeTool, {
    output: () => {},
    getToolMetadata: cliTools.getLastToolMetadata,
    returnMetadata: true,
  });
  // issue #614：`buildCompactionContext` 的**默认策略**现在是 `fold-llm`（语义折叠）。本场景验的是
  // 统计折叠那条零 LLM 路径（`[已折叠]` 存根 / 归档指针 / 逐字 stub），所以显式点名策略——
  // 否则每次折叠会多一发摘要器请求，`createFakeProvider` 的脚本就多消费一项。
  // #898-2：`fold-statistical` 不再是可选内置策略名（`buildCompactionContext` 只认 `fold-llm`），
  // 所以直接把统计策略**工厂实例**拼进折叠上下文（对象形态经 `splitCompactionContext` 落数据侧、
  // 引擎原样透传），不再走名字解析。
  const context = {
    budgetTokens: 360,
    keepRounds: 5,
    // #898-2：对象形态的策略，`recoveryHint`/`stubFor` 由宿主烘进策略工厂（引擎的 compactOptions
    // 只透传 `stubFor` 等，名字形态才吃 context 级 `recoveryHint`；对象形态这两个字段住在策略
    // 对象上——见 orchestrator.js `resolveCompactionStrategy` 注释）。
    strategy: createFoldStatisticalStrategy({
      recoveryHint: ({ foldedPayload }) => buildCaptureRecoveryHint({ archiveDir, foldedPayload }),
      stubFor: (message) => buildCaptureStub(message),
    }),
    recoveryHint: ({ foldedPayload }) => buildCaptureRecoveryHint({ archiveDir, foldedPayload }),
    stubFor: (message) => buildCaptureStub(message),
  };

  try {
    const result = await runDirect({
      provider,
      initialUserMessage: "执行非幂等命令，然后复述 nonce。",
      tools: cliTools.tools,
      executeTool,
      maxRounds: 2,
      completion: false,
      wrapup: false,
      reflection: false,
      // #498 S3: the `context` shell is retired at the top level. `buildCompactionContext` mixes data
      // (`budgetTokens` / `strategy` name) with functions (`protectedMessage` / `recoveryHint` /
      // `stubFor`), so it is split by value shape exactly the way `bin/cli.js` does it.
      ...splitContextForRun(context),
      runId: "s1-run",
    });

    const secondRequestMessages = provider.requests[1]?.messages ?? [];
    const requestText = JSON.stringify(secondRequestMessages);
    assert.match(
      requestText,
      new RegExp(`\\[已折叠\\][^"]*${value}`),
      `provider request messages did not retain folded value: ${requestText}; estimate=${estimateMessageTokens(secondRequestMessages)}; compaction=${JSON.stringify(result.compactionStats)}`,
    );
    assert.equal(result.verification.status, "skipped");
    assert.notEqual(result.verification.status, "verified");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("S2 folds a stub verbatim (no agent-side credential filter, #55) while retaining its archive pointer", async () => {
  const directory = await makeTmp("erix-memento-s2-");
  const archiveDir = path.join(directory, "archive");
  const secret = "sk-deterministic-secret";
  const safeValue = "safe-deterministic-value";
  const command = `printf 'API_KEY=${secret}\\nnonce=${safeValue}\\n'; head -c 1 /dev/urandom >/dev/null; : "${"x".repeat(800)}"`;
  const provider = createFakeProvider([
    {
      content: [{
        type: "tool_use",
        id: "s2-exec",
        name: "exec",
        input: { command },
      }],
      stopReason: "tool_use",
    },
    {
      content: [{ type: "text", text: "继续处理" }],
      stopReason: "end_turn",
    },
  ]);
  const cliTools = createCliTools({ cwd: directory });
  const wrappedExecuteTool = wrapExecuteTool(cliTools.executeTool, {
    output: () => {},
    getToolMetadata: cliTools.getLastToolMetadata,
    returnMetadata: true,
  });
  const executeTool = (options) => wrappedExecuteTool(options);
  // issue #614：同上——本场景验的是零 LLM 折叠的存根/归档指针语义。
  // #898-2：直接拼折叠上下文，策略用统计工厂实例（见 S1 注释）。
  const context = {
    budgetTokens: 360,
    keepRounds: 5,
    // #898-2：对象形态的策略，`recoveryHint`/`stubFor` 由宿主烘进策略工厂（引擎的 compactOptions
    // 只透传 `stubFor` 等，名字形态才吃 context 级 `recoveryHint`；对象形态这两个字段住在策略
    // 对象上——见 orchestrator.js `resolveCompactionStrategy` 注释）。
    strategy: createFoldStatisticalStrategy({
      recoveryHint: ({ foldedPayload }) => buildCaptureRecoveryHint({ archiveDir, foldedPayload }),
      stubFor: (message) => buildCaptureStub(message),
    }),
    recoveryHint: ({ foldedPayload }) => buildCaptureRecoveryHint({ archiveDir, foldedPayload }),
    stubFor: (message) => buildCaptureStub(message),
  };

  try {
    await runDirect({
      provider,
      initialUserMessage: "执行命令并保留安全值。",
      tools: cliTools.tools,
      executeTool,
      maxRounds: 2,
      completion: false,
      wrapup: false,
      reflection: false,
      ...splitContextForRun(context),
      runId: "s2-run",
    });

    const requestMessages = provider.requests[1]?.messages ?? [];
    const foldedStub = requestMessages
      .flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .map((block) => block?.text)
      .find((text) => typeof text === "string" && text.includes("[已折叠]"));
    assert.equal(typeof foldedStub, "string");
    // ADR-016：stub 值直接取自 tool_result 内容。**issue #746 之后**「后续恢复走 note-first」这句
    // 不再是无条件承诺：本夹具的 `tools: cliTools.tools` 里一个 `note_*` 都没有（笔记工具住在 notes
    // 工厂里，不在 CLI 面上），所以桩必须走重读那一支；有整族笔记工具 + 账本有写入时才给 note-first
    // 指引（那一支由 `test/prompt-note-evidence-746.test.js` 逐格钉住，本处不再锁原文）。
    assert.equal(/note_/u.test(foldedStub), false, `无笔记工具面 ⇒ 桩里不许出现 note_*（现文：${foldedStub}）`);
    assert.match(foldedStub, /重读源文件/u);
    assert.match(foldedStub, new RegExp(safeValue));
    // issue #55：折叠锚点不再凭据过滤——凭据样式的值原样保留；
    // 防敏感信息到达上游 LLM 是 token hub（relay/LiteLLM 网关）的职责。
    assert.match(foldedStub, new RegExp(secret));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("S3 executes a repeated command and returns fresh output (ADR-016)", async () => {
  const directory = await makeTmp("erix-memento-s3-");
  const command = `printf 'nonce=s3-deterministic\n'; head -c 1 /dev/urandom >/dev/null`;
  const provider = createFakeProvider([
    {
      content: [{
        type: "tool_use",
        id: "s3-first",
        name: "exec",
        input: { command },
      }],
      stopReason: "tool_use",
    },
    {
      content: [{
        type: "tool_use",
        id: "s3-second",
        name: "exec",
        input: { command },
      }],
      stopReason: "tool_use",
    },
    {
      content: [{ type: "text", text: "重复命令已执行" }],
      stopReason: "end_turn",
    },
  ]);
  const cliTools = createCliTools({ cwd: directory });
  const wrappedExecuteTool = wrapExecuteTool(cliTools.executeTool, {
    output: () => {},
    getToolMetadata: cliTools.getLastToolMetadata,
    returnMetadata: true,
  });
  const executeTool = (options) => wrappedExecuteTool(options);

  try {
    const result = await runDirect({
      provider,
      initialUserMessage: "执行命令两次并报告结果。",
      tools: cliTools.tools,
      executeTool,
      maxRounds: 3,
      completion: false,
      wrapup: false,
      reflection: false,
      runId: "s3-run",
    });

    const toolResults = result.messages
      .flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .filter((block) => block?.type === "tool_result");
    const secondResult = toolResults.find((block) => block.tool_use_id === "s3-second");
    assert.ok(secondResult);
    assert.match(secondResult.content, /nonce=s3-deterministic/u);
    assert.doesNotMatch(secondResult.content, /这是第/u);
    assert.equal(secondResult.rerunOf, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("S4 replaces fold state while preserving unique stubs across two folds", async () => {
  const directory = await makeTmp("erix-memento-s4-");
  const archiveDir = path.join(directory, "archive");
  const command = `printf 'nonce=s4-deterministic\\n'; head -c 1 /dev/urandom >/dev/null; : "${"x".repeat(5000)}"`;
  const provider = createFakeProvider([
    {
      content: [{
        type: "tool_use",
        id: "s4-first",
        name: "exec",
        input: { command },
      }],
      stopReason: "tool_use",
    },
    {
      content: [{
        type: "tool_use",
        id: "s4-rerun",
        name: "exec",
        input: { command },
      }],
      stopReason: "tool_use",
    },
    // issue #873 MIN_KEEP_ROUNDS=5：有效保留下限 5 ⇒ keepFloor = len - 5，旧夹具 head + 3 轮 ⇒
    // keepFloor=0 ⇒ fold-statistical 一轮都折不动 ⇒ 验不到「两次折叠 + 存根去重」。补 8 轮 exec
    // 把轮数抬到 head + 10 轮（>5）；配合下面抬高的预算，让折叠（fold-statistical.shouldCompact 与
    // sliding-window 兑底共用同一 est>budget 门）要集齐 ≥6 轮才首次跨预算 ⇒ 配置的 fold-statistical
    // 真的能折（而非因轮数 ≤ 下限被兑底抢走）⇒ 后续多个请求都带 [本 run 状态]。
    ...Array.from({ length: 8 }, (_, i) => ({
      content: [{
        type: "tool_use",
        id: `s4-extra-${String(i)}`,
        name: "exec",
        input: { command: `head -c 3000 /dev/zero | tr '\\0' 'e'` },
      }],
      stopReason: "tool_use",
    })),
    {
      content: [{
        type: "tool_use",
        id: "s4-write",
        name: "writeFile",
        input: { path: "s4-marker.txt", content: "folded twice ".repeat(400) },
      }],
      stopReason: "tool_use",
    },
    {
      content: [{ type: "text", text: "两次折叠完成" }],
      stopReason: "end_turn",
    },
  ]);
  const cliTools = createCliTools({ cwd: directory });
  const wrappedExecuteTool = wrapExecuteTool(cliTools.executeTool, {
    output: () => {},
    getToolMetadata: cliTools.getLastToolMetadata,
    returnMetadata: true,
  });
  const executeTool = (options) => wrappedExecuteTool(options);
  // issue #614：同上——本场景验的是两次统计折叠之间的存根去重。
  // #898-2：直接拼折叠上下文，策略用统计工厂实例（见 S1 注释）。
  // 抬高预算（旧 1200）：让 est>budget 的首次触发落在 ≥6 轮之后（实测：每轮 exec 输出被
  // 截小，预算需抬到这个量级才能集齐 >MIN_KEEP_ROUNDS 的轮数），使统计策略自己折。
  const context = {
    budgetTokens: 5000,
    keepRounds: 5,
    // #898-2：对象形态的策略，`recoveryHint`/`stubFor` 由宿主烘进策略工厂（引擎的 compactOptions
    // 只透传 `stubFor` 等，名字形态才吃 context 级 `recoveryHint`；对象形态这两个字段住在策略
    // 对象上——见 orchestrator.js `resolveCompactionStrategy` 注释）。
    strategy: createFoldStatisticalStrategy({
      recoveryHint: ({ foldedPayload }) => buildCaptureRecoveryHint({ archiveDir, foldedPayload }),
      stubFor: (message) => buildCaptureStub(message),
    }),
    recoveryHint: ({ foldedPayload }) => buildCaptureRecoveryHint({ archiveDir, foldedPayload }),
    stubFor: (message) => buildCaptureStub(message),
  };

  try {
    await runDirect({
      provider,
      initialUserMessage: "执行并重复一次非幂等命令，然后写文件。",
      tools: cliTools.tools,
      executeTool,
      maxRounds: 13,
      completion: false,
      wrapup: false,
      reflection: false,
      ...splitContextForRun(context),
      runId: "s4-run",
    });

    const requestsWithRunState = provider.requests.filter((request) => (
      JSON.stringify(request.messages).includes("[本 run 状态]")
    ));
    assert.ok(requestsWithRunState.length >= 2);
    const finalRequestText = JSON.stringify(provider.requests.at(-1).messages);
    assert.equal(
      (finalRequestText.match(/\[本 run 状态\]/gu) ?? []).length,
      1,
      finalRequestText,
    );
    const stubs = finalRequestText.match(/\[已折叠\][^"]*/gu) ?? [];
    assert.ok(stubs.length >= 1);
    assert.equal(new Set(stubs).size, stubs.length);
    // ADR-016：重跑原样返回（无 rerunOf 标记）；折叠 unique stub 语义不变
    assert.doesNotMatch(finalRequestText, /"rerunOf"/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
