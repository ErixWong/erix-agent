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

