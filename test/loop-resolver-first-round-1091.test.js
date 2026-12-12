// @ts-check
// issue #1091（评审修复 F6）：首轮 resolver 只被调一次——启动那一次解析就是首轮的解析，
// `refreshToolSurfaceForRound` 不再对首轮重复解析（少一次调用；首轮预算/`previousDeclaredToolNames`
// 与启动结果同源，不基于两次可能不一致的解析）。前提见契约：resolver 必须纯且幂等。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const endTurn = (/** @type {string} */ text) => ({ content: [{ type: "text", text }], stopReason: "end_turn" });
const probeDef = {
  name: "probe", scene: "s", description: "A probe tool", exposure: "direct", replay: "safe",
  inputSchema: { type: "object", properties: {}, required: [] },
};

test("#1091-F6 首轮 resolver 只被调用一次（启动解析即首轮解析，不再重复）", async () => {
  let calls = 0;
  const provider = createFakeProvider([endTurn("done")]);
  const result = await runDirect({
    provider,
    tools: () => {
      calls += 1;
      return [probeDef];
    },
    executeTool: async () => "x",
    config: {
      run: { maxRounds: 3, completion: false, reflection: false, stallDetection: false },
      input: { initialUserMessage: "go" },
      metadata: { modelMetadata: { contextWindowTokens: 32000, maxOutputTokens: 1024 } },
      // 小轮不折（预算远低于窗口上限、单轮 end_turn 即停）⇒ resolver 只在启动被调一次。
      folding: { context: { budgetTokens: 4000 } },
    },
  });
  assert.equal(result.termination?.reason, "end_turn");
  assert.equal(calls, 1, `首轮 resolver 只应被调一次，实际 ${calls} 次`);
});
