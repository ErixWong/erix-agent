import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";

test("invokes loop callbacks with undefined this", async () => {
  const deltas = [];
  const rounds = [];
  const observerErrors = [];
  const responses = [
    {
      content: [{ type: "tool_use", id: "call-1", name: "lookup", input: { key: "x" } }],
      stopReason: "tool_use",
    },
    {
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
    },
  ];

  const provider = {
    async chatStream(request) {
      request.onDelta?.("delta");
      return responses.shift();
    },
  };

  function executeTool({ name, input }) {
    assert.equal(this, undefined);
    return `${name}:${input.key}`;
  }

  function onToolResult(name, result) {
    assert.equal(this, undefined);
    return `${name}:${result}`;
  }

  function onRound(record) {
    assert.equal(this, undefined);
    rounds.push(record.round);
  }

  function onDelta(chunk) {
    assert.equal(this, undefined);
    deltas.push(chunk);
  }

  const result = await runDirect({
    provider,
    initialUserMessage: "find x",
    executeTool,
    capabilities: {
      hooks: {
        onToolResult,
        onRound,
        onDelta,
        onObserverError: (error) => observerErrors.push(error),
      },
    },
    completion: false,
    stream: true,
  });

  assert.equal(result.finalText, "done");
  // issue #1338：没有 final guard 可跑 ⇒ 不声明判据的 run 恒为 skipped/no_checks。
  assert.deepEqual(
    { status: result.verification.status, reason: result.verification.reason },
    { status: "skipped", reason: "no_checks" },
  );
  assert.deepEqual(rounds, [1, 2], "onRound 必须真的被调到（否则 undefined this 那条断言是空断言）");
  assert.equal(result.messages.at(-2).content[0].is_error, undefined);
  assert.equal(result.messages.at(-2).content[0].content, "lookup:lookup:x");
  assert.deepEqual(deltas, ["delta", "delta"]);
  assert.deepEqual(observerErrors, []);
});
