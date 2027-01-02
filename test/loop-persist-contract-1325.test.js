// @ts-check
// issue #1325（P2）：把 `persistClassified`（`src/loop/orchestrator.js`）的**真实契约**钉住。
//
// 工单的两条前提都与代码不符，本文件逐条反证（不改行为，只补断言）：
//  · 前提 A「恒返回 true」：`persistence` 未开时它第一行就 `return false`，store 缺方法时也 `return false`
//    ⇒ `orchestrator.js` 里 `return persistedLegacy ? rowAddress : undefined` 与
//    `if (!persisted) return undefined` 两处分支是这条通道的出口，**不是死代码**（它们交回的
//    `undefined` 被调用方当「那一行没落账」用：中段桩那里直接 `throw`）。
//  · 前提 B「store 契约是 `Promise<void>`」：in-tree store 的 append 契约是 `Promise<boolean>`
//    （`src/store/transcript-core.js` 的 `appendGuarded`：「真的落了一行才是 `true`」）⇒ 幂等跳过返
//    `false`、同键异正文 reject。引擎侧 `persist()` 把那个 `false` 丢弃是**有意的**（行已在账上，
//    报成「没落盘」会让中段桩误报），口径写在它自己的 JSDoc 里。
import assert from "node:assert/strict";
import test from "node:test";

import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const RUN = "persist-1325";

/** 记下每一次「往账本上写」的方法名：写侧到底碰没碰 store，由磁盘侧事实说话。 */
function spyWrites(/** @type {any} */ inner) {
  /** @type {string[]} */
  const writes = [];
  /** @type {any} */
  const spy = { ...inner };
  for (const name of ["appendRound", "appendMessage", "appendEvent", "appendRecoveryRow", "appendFold"]) {
    const method = inner[name];
    if (typeof method !== "function") continue;
    spy[name] = async (/** @type {any[]} */ ...args) => {
      writes.push(name);
      return await method.apply(inner, args);
    };
  }
  return { store: spy, writes };
}

test('#1325 前提 A 反证：persistence:"none" 时 persist() 交回 false（一条写都不发）⇒ 那两处 if (!persisted) 是活分支', async () => {
  const { store, writes } = spyWrites(createMemoryTranscriptStore());
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "终稿" }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    store,
    provider,
    runId: RUN,
    initialUserMessage: "任务",
    executeTool: async () => "ok",
    completion: false,
    stallDetection: false,
    maxRounds: 2,
    // 手注了 store 但把持久化关着：这正是「store 在场、`persistenceRequired` 为假」那一格。
    persistence: "none",
  });
  assert.equal(result?.finalText, "终稿", "前置：run 正常跑完（不是因为写失败中断的）");
  assert.deepEqual(writes, [],
    "持久化未开 ⇒ `persistClassified` 第一行就短路：一条 append 都不发，返回值是 `false` 而不是 `true`");
  assert.equal((await store.load(RUN)).length, 0, "账本里一行都没有（调用方拿到的就是 `undefined` 锚点）");
});

test("#1325 前提 B 反证：store 的 appendMessage 契约是 Promise<boolean>（幂等跳过 false / 冲突抛），不是 Promise<void>", async () => {
  const store = createMemoryTranscriptStore();
  const row = (/** @type {string} */ body) => ({
    round: 1,
    seq: 0,
    role: "assistant",
    origin: "model",
    message: { role: "assistant", content: [{ type: "text", text: body }] },
    ts: "2026-12-29T00:00:00.000Z",
  });
  assert.equal(await store.appendMessage(RUN, row("第一版")), true, "真的落了一行 ⇒ true");
  assert.equal(await store.appendMessage(RUN, row("第一版")), false,
    "同 (round,seq) 同正文 = 幂等跳过 ⇒ false：契约交出的是布尔，不是 void");
  await assert.rejects(() => store.appendMessage(RUN, row("第二版")),
    "同 (round,seq) 异正文 ⇒ 抛冲突（这条才是「写被拒绝」，它不走布尔）");
  assert.equal((await store.loadMessages(RUN)).length, 1,
    "幂等跳过与冲突都没有产生第二行（正文仍是那一版）");
});
