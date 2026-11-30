import test from "node:test";
import assert from "node:assert/strict";

import {
  createFoldLlmStrategy,
  SUMMARIZER_PROMPT_GUIDE,
} from "../../src/compact/fold-llm.js";
import { estimateMessageTokens, estimateTokens } from "../../src/tokens.js";

function conversation() {
  return [
    { role: "user", content: "initial request" },
    { role: "assistant", content: [{ type: "text", text: "phase one" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
    { role: "assistant", content: [{ type: "text", text: "phase two" }] },
    { role: "user", content: [{ type: "text", text: "continue again" }] },
    { role: "assistant", content: [{ type: "text", text: "phase three" }] },
  ];
}

// issue #1027：以下判据已退役（prependSummary 已停，摘要不再进消息流）。
// 信息去哪了：LLM 摘要进账本 foldedFacts，由行表渲染器消费。

test("publishes note-first recovery guidance requirements", () => {
  // issue #261127-18（六节 → 四节）：`## 阶段` / `## 已改文件` / `## 已验证项` 合成 `## 行动`，
  // `## 下一步` → `## 遗留`，`## 主题词面包屑` → `## 关键词`。逐节判据见
  // test/compact/fold-summary-lessons-611.test.js（那里还钉着「旧节名一个不剩」）。
  assert.match(SUMMARIZER_PROMPT_GUIDE, /## 行动/);
  assert.match(SUMMARIZER_PROMPT_GUIDE, /## 遗留/);
  assert.match(SUMMARIZER_PROMPT_GUIDE, /已完成项禁止重做/);
  assert.match(SUMMARIZER_PROMPT_GUIDE, /## 关键词/);
  // issue #261128-05：`## 教训与坑` 已删除 —— 「踩过的坑」住白板（`runs.board` 的 `## 教训`），
  // 白板是现在时、摘要日志是过去时，两边都写就是同一件事说两遍（docs/design/2026-11-27-context-and-fold-shape.md §3.8）。
  // 逐节判据见 test/compact/fold-summary-sections-261128.test.js。
  assert.doesNotMatch(SUMMARIZER_PROMPT_GUIDE, /教训与坑/);
  // issue #741：提示分两种口径 —— 无证据时（默认那份）不得宣称「查看持久笔记」，
  // 有证据时（宿主/引擎给出证据后解析出的那一句）才给 note_* 这条路。
  assert.match(SUMMARIZER_PROMPT_GUIDE, /需要原文请重读文件；无可复原的决策记录（原因：无笔记证据）/);
  assert.doesNotMatch(SUMMARIZER_PROMPT_GUIDE, /查看持久笔记/);
});

test("does not call the summarizer when every round is retained", async () => {
  let calls = 0;
  const messages = conversation();
  const result = await createFoldLlmStrategy({
    summarizer: async () => {
      calls += 1;
      return "unexpected";
    },
  }).compact(messages, { keepRounds: 10 });

  assert.equal(calls, 0);
  assert.equal(result.compacted, false);
  assert.deepEqual(result.foldedPayload, []);
  assert.deepEqual(result.messages, messages);
});

function anchorConversation() {
  return [
    { role: "user", content: "initial request" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "exec", input: { command: "git log -1" } }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "t1",
        content: "1ed3f35 fix src/compact/fold-llm.js:120 (#32) "
          + "https://git.erix.vip/eric/erix-llm-kit/commit/1ed3f35",
      }],
    },
    { role: "assistant", content: [{ type: "text", text: "folded phase" }] },
    { role: "user", content: "取消旧方案，改做锚点索引" },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: "final request" },
    { role: "assistant", content: [{ type: "text", text: "final answer" }] },
  ];
}

test("constructor parameter errors stay fail-loud (summarizer must be a function)", () => {
  assert.throws(() => createFoldLlmStrategy({ summarizer: "not-a-function" }), {
    name: "TypeError",
    message: "fold-llm summarizer must be a function",
  });
  assert.throws(() => createFoldLlmStrategy(), {
    name: "TypeError",
  });
});

test("summarizer rejects at runtime ⇒ terminal summarizer_failed, never a statistical substitute (issue #661)", async () => {
  // issue #661 语义反转：改前这条断言的是「降级为统计摘要」那块替代物（issue #33 D）；
  // 那条路径已删——摘要器失败现在是**终局错误**。反向锁：messages 里不得再出现任何降级标记。
  const messages = [
    { role: "user", content: "task" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "exec", input: { command: "npm test" } }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "t1",
        content: "commit 0c309e6 done src/compact/fold-llm.js:1",
      }],
    },
    { role: "assistant", content: [{ type: "text", text: "old" }] },
    { role: "user", content: "keep" },
  ];
  const before = JSON.stringify(messages);
  const strategy = createFoldLlmStrategy({
    summarizer: async () => {
      throw new Error("LLM provider unavailable: rate limited");
    },
  });
  await assert.rejects(
    () => strategy.compact(messages, { keepRounds: 1 }),
    (error) => {
      assert.equal(error.code, "summarizer_failed");
      assert.equal(error.details.kind, "error");
      assert.equal(error.retryable, false);
      // `errorCode` 与 `termination.errorCode` 同一套口径：取根因自己的 code（取不到即 unknown）。
      assert.equal(error.errorCode, "unknown");
      assert.match(error.message, /LLM provider unavailable: rate limited/u);
      return true;
    },
  );
  // 先失败后应用：失败的这一折连输入都不许改（策略不得就地改写调用方的数组）。
  assert.equal(JSON.stringify(messages), before);
});

test("failed fold leaves no recovery substitute behind (stubs / navigation record / artifact body)", async () => {
  // 改前这一格钉的是「降级摘要不比统计摘要少恢复信息」（stub 行 + 导航记录）。
  // issue #661：失败即抛 ⇒ 那一份替代物根本不存在，改为反向锁：
  // ① 异常里不带被折原文（凭据不进错误消息）；② 抛出的错误上没有 foldedPayload / messages。
  const messages = [
    { role: "user", content: "task" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "exec", input: { command: "npm test" } }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "t1",
        content: "credential=must-not-enter-summary",
        artifact: {
          artifactId: "001-exec.txt",
          archivePath: "/tmp/archive/001-exec.txt",
          digest: "a".repeat(64),
          locator: { lineStart: 1, lineEnd: 2 },
        },
      }],
    },
    { role: "assistant", content: [{ type: "text", text: "old" }] },
    { role: "user", content: "keep" },
  ];
  const strategy = createFoldLlmStrategy({
    summarizer: async () => {
      throw new Error("LLM provider unavailable");
    },
    stubFor: () => "[已折叠] 值：nonce=abc123；原文：/tmp/archive/001-exec.txt",
  });
  const error = await strategy.compact(messages, { keepRounds: 1 }).then(
    () => assert.fail("摘要器失败必须抛错（不许返回降级替代物）"),
    (thrown) => thrown,
  );
  assert.equal(error.code, "summarizer_failed");
  assert.equal(error.details.kind, "error");
  const whole = `${error.message}\n${JSON.stringify(error.details)}`;
  assert.doesNotMatch(whole, /credential=must-not-enter-summary/u);
  assert.doesNotMatch(whole, /已降级为统计摘要/u);
  assert.equal(error.foldedPayload, undefined);
  assert.equal(error.messages, undefined);
});

test("a synchronous throw and a non-string return both fail the same way", async () => {
  // issue #661：两种旧降级形状（同步抛 / 非字符串）现在都走同一个出口。
  const messages = [
    { role: "user", content: "task" },
    { role: "assistant", content: [{ type: "text", text: "old" }] },
    { role: "user", content: "keep" },
  ];
  await assert.rejects(
    () => createFoldLlmStrategy({
      summarizer: () => {
        throw new Error("sync blow up");
      },
    }).compact(messages, { keepRounds: 1 }),
    (error) => {
      assert.equal(error.code, "summarizer_failed");
      assert.equal(error.details.kind, "error");
      assert.match(error.message, /sync blow up/u);
      return true;
    },
  );

  await assert.rejects(
    () => createFoldLlmStrategy({
      summarizer: async () => ({ not: "a string" }),
    }).compact(messages, { keepRounds: 1 }),
    (error) => {
      assert.equal(error.code, "summarizer_failed");
      assert.equal(error.details.kind, "error");
      assert.match(error.message, /fold-llm summarizer must return a string/u);
      return true;
    },
  );
});

test("anchors:false does not change the failure shape (no anchor section is invented)", async () => {
  // 改前：降级摘要也要尊重 anchors:false（不造锚点节）。issue #661：失败根本没有正文，
  // 所以这条变成「异常里没有锚点正文」的反向锁。
  const messages = [
    { role: "user", content: "task" },
    { role: "assistant", content: [{ type: "text", text: "old 1ed3f35" }] },
    { role: "user", content: "keep" },
  ];
  const error = await createFoldLlmStrategy({
    summarizer: async () => {
      throw new Error("boom");
    },
    anchors: false,
  }).compact(messages, { keepRounds: 1 }).then(
    () => assert.fail("摘要器失败必须抛错"),
    (thrown) => thrown,
  );
  assert.equal(error.code, "summarizer_failed");
  const whole = `${error.message}\n${JSON.stringify(error.details)}`;
  assert.doesNotMatch(whole, /## 锚点索引/u);
  assert.doesNotMatch(whole, /1ed3f35/u);
});

test("a long failure reason is truncated inside the summarizer_failed message", async () => {
  // issue #661：文案上限（120 字符）从降级标记搬到了异常消息上——超长原因不得把终局
  // 消息撑爆（宿主/日志都读这一句）。
  const messages = [
    { role: "user", content: "task" },
    { role: "assistant", content: [{ type: "text", text: "old" }] },
    { role: "user", content: "keep" },
  ];
  const error = await createFoldLlmStrategy({
    summarizer: async () => {
      throw new Error(`e${"x".repeat(300)}`);
    },
  }).compact(messages, { keepRounds: 1 }).then(
    () => assert.fail("摘要器失败必须抛错"),
    (thrown) => thrown,
  );
  assert.equal(error.code, "summarizer_failed");
  assert.match(error.message, /^fold-llm 摘要失败（error）：ex{1,119}$/u);
  assert.ok(error.message.length < 200, `异常消息必须短（实测 ${error.message.length}）`);
});

// ── issue #261127-18：裁剪优先级表必须跟着节名一起改 ──────────────────────
// copilot 复审抓到的阻塞项：节名从六节改成四节时，`priorityForHeading` 那张按子串匹配的表没跟着改，
// 新节名全部落进兜底档 4 ⇒ 预算紧时先剪 `## 行动`，与契约/CHANGELOG 写的优先级**正好相反**，
// 而当时没有任何测试覆盖这张表（`fold-llm-summary-budget-469` 的夹具用的是手工赋值的 priority）。
//
// 判据取「同尺寸四节 + 只装得下两节的预算」：谁活下来就是谁排在前档。
// 契约写的是 `## 遗留`（0）/ `## 恢复提示`（0）/ `## 关键词`（1）先保，`## 行动`（2）随后 ⇒ 活下来的
// 必须是**遗留 + 关键词**。任何一节掉进兜底档 4 都会把它挤进被剪的那一半，于是这条必红。
