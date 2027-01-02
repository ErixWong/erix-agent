// @ts-check
// issue #1312 —— 重试克隆 + `normalizeMessages` 换对象，轮次标签（`messageRounds`）静默丢失。
//
// 病根：轮号表 `messageRounds` 是按**消息对象身份**键的 `WeakMap`（`src/loop/orchestrator.js` 建、
// 经 `providerContext.messageRounds` 递给 `src/loop/provider-runner.js`）。两处会换掉消息对象：
//   ① `normalizeMessages`（`src/loop/messages.js`）合并相邻 assistant 时用 `{ ...previous, content }`
//      替换数组槽位；
//   ② provider 重试（`src/loop/provider-runner.js` catch 分支）`ctx.messages = cloneState(snapshot.messages)`
//      ——`structuredClone` 出来的整批都是新对象。
// 两者都不重登记轮号 ⇒ 下游按轮号读的东西（续跑轮组 `src/loop/resume-manager.js` 的
// `messageRounds.get(message) ?? 0`、折叠记账）拿到的是「无轮号 / 0」，标签丢了且不出声。
//
// 修法（最小）：换对象时同步搬标签——① 合并时把 `previous`（缺则 `current`）的轮号登记到新对象；
// ② 快照时按**下标**留档轮号数组，恢复时按下标回填克隆体。
//
// 三格（全部零真实 LLM、不写盘）：
//   T1 合并那一发搬标签（`normalizeMessages` 单测）：修复前合并体读回 `undefined` ⇒ 红。
//   T2 重试克隆搬标签（`callProvider` 单测）：一发 retryable 失败后重发，恢复出来的每条消息都要
//      还带着自己原来的轮号；修复前全是 `undefined` ⇒ 红。
//   T3 两处同时发生（相邻 assistant + 重试）：终态每条消息仍有轮号，且合并体拿的是前一条的轮号。
import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeMessages,
  restoreRoundLabels,
  snapshotRoundLabels,
} from "../src/loop/messages.js";
import { callProvider } from "../src/loop/provider-runner.js";
import { KitError } from "../src/providers/errors.js";

const text = (t) => [{ type: "text", text: t }];

const user = (t) => ({ role: "user", content: text(t) });
const assistant = (t) => ({ role: "assistant", content: text(t) });

/** 三格共用的轮号口径：不同消息给**不同**轮号，串了号也能看出来。 */
function labelMessages(messages, labels) {
  const messageRounds = new WeakMap();
  messages.forEach((message, index) => messageRounds.set(message, labels[index]));
  return messageRounds;
}

test("T1 normalizeMessages 合并相邻 assistant 时把轮号搬到合并体上", () => {
  const messages = [
    user("u1312-1"),
    assistant("a1312-first"),
    assistant("a1312-second"),
    user("u1312-2"),
  ];
  const messageRounds = labelMessages(messages, [3, 4, 5, 6]);
  const originalFirst = messages[1];

  normalizeMessages(messages, messageRounds);

  // 合并确实换了对象（否则这格没有钉住任何东西）
  assert.notEqual(messages[1], originalFirst);
  assert.equal(messages.length, 3);
  // 合并体拿**前一条**的轮号；没被换掉的消息身份不变 ⇒ 标签原样在
  assert.equal(messageRounds.get(messages[1]), 4);
  assert.equal(messageRounds.get(messages[0]), 3);
  assert.equal(messageRounds.get(messages[2]), 6);
});

test("T1b 不传轮号表时 normalizeMessages 形状逐字不变（旧调用方不受影响）", () => {
  const messages = [user("u1312-3"), assistant("a1312-x"), assistant("a1312-y")];
  normalizeMessages(messages);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1].content, [...text("a1312-x"), ...text("a1312-y")]);
});

/**
 * 直接驱动 `callProvider`：只需要它真正读到的那几格 ctx（其余走可选链）。
 *
 * @param {{messages: any[], messageRounds: WeakMap<any, any>, chat: (request: object) => Promise<object>}} options
 */
function makeCtx({ messages, messageRounds, chat }) {
  return {
    provider: { protocol: "fake", model: "fake-model", chat },
    stream: false,
    messages,
    messageRounds,
    tools: [],
    usage: { input_tokens: 0, output_tokens: 0 },
    finalText: "",
    latestApiInputTokens: undefined,
    latestApiEstimatedTokens: undefined,
    roundStopReason: undefined,
    toolResultFold: null,
    estimateMessageTokens: (list) => (Array.isArray(list) ? list.length : 0),
    emitEvent: () => {},
    awaitWithAbort: (promise) => promise,
    waitForRetry: async () => {},
    retryOptions: {},
    retryAttempts: 1,
    backoffBaseMs: 0,
    backoffMaxMs: 0,
  };
}

test("T2 provider 重试克隆 messages 后，每条消息的轮号仍在", async () => {
  const messages = [user("u1312-retry"), assistant("a1312-retry")];
  const messageRounds = labelMessages(messages, [7, 8]);
  const before = [...messages];

  let calls = 0;
  const ctx = makeCtx({
    messages,
    messageRounds,
    async chat() {
      calls += 1;
      if (calls === 1) {
        throw new KitError("server", "upstream 500 1312", { retryable: true });
      }
      return { content: text("done-1312"), stopReason: "end_turn" };
    },
  });

  const result = await callProvider(ctx, { round: 9, requestStateBlock: undefined });

  assert.equal(calls, 2);
  assert.equal(result.response.stopReason, "end_turn");
  // 重试把整批消息换成克隆体（身份全断）
  assert.notEqual(ctx.messages[0], before[0]);
  // 修复点：克隆体按下标回填了轮号
  assert.equal(ctx.messageRounds.get(ctx.messages[0]), 7);
  assert.equal(ctx.messageRounds.get(ctx.messages[1]), 8);
});

test("T3 合并 + 重试同时发生：终态每条消息仍有轮号，合并体拿前一条的轮号", async () => {
  const messages = [
    user("u1312-both"),
    assistant("a1312-both-first"),
    assistant("a1312-both-second"),
  ];
  const messageRounds = labelMessages(messages, [11, 12, 13]);

  let calls = 0;
  const ctx = makeCtx({
    messages,
    messageRounds,
    async chat() {
      calls += 1;
      if (calls === 1) {
        throw new KitError("server", "upstream 500 1312b", { retryable: true });
      }
      return { content: text("done-1312b"), stopReason: "end_turn" };
    },
  });

  await callProvider(ctx, { round: 12 });

  assert.equal(calls, 2);
  assert.equal(ctx.messages.length, 2);
  assert.equal(ctx.messageRounds.get(ctx.messages[0]), 11);
  // 合并体：第二次 attempt 里重新合并出来的新对象，轮号来自被合并的前一条
  assert.equal(ctx.messageRounds.get(ctx.messages[1]), 12);
});

test("T3b 留档/回填辅助：无轮号表与长度不符时都不出事", () => {
  assert.equal(snapshotRoundLabels(undefined, [user("a")]), undefined);
  const messageRounds = new WeakMap();
  const messages = [user("b"), assistant("c")];
  restoreRoundLabels(messageRounds, messages, undefined);
  restoreRoundLabels(messageRounds, messages, [2]);
  assert.equal(messageRounds.get(messages[0]), 2);
  assert.equal(messageRounds.get(messages[1]), undefined);
});
