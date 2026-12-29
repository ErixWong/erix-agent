// issue #739：契约套件的可选性必须在**套件内**做实（选项 A）。
// run-state 仍是可选 capability；快照 store 方法已随 #838 S2 退役。本文件钉住只实现
// `appendRound` + `load` 的宿主 store 可以通过装配校验与随包契约套件。
//
// 最小 store 的口径（不是「空实现」）：必需面的语义一条都不许少——去重幂等/冲突与折叠义务
// 都是 `appendRound` / `load` 的契约内容（issue #326 / #401），所以本夹具照宿主的做法复用包内
// 共享实现（`src/store/message-rows.js` 与 `src/store/transcript-dedup.js`），只是**不提供**
// 任何可选方法。可选方法一个都不给，正是这条用例的全部要点。
import test from "node:test";
import assert from "node:assert/strict";

import { transcriptStoreContract } from "../contract/transcript-store.js";
import { foldMessageRows } from "../../src/store/message-rows.js";
import {
  assertEventKey,
  assertMessageRow,
  assertSafeRound,
  dedupConflictError,
  payloadFingerprint,
  recordKey,
} from "../../src/store/transcript-dedup.js";
import {
  TRANSCRIPT_STORE_METHODS,
  validateTranscriptStore,
} from "../../src/assembly-validators.js";

/**
 * 只实现契约必需面的参考 store：自己的账本 + 包内共享的折叠层与去重判据。
 * 值快照走 **JSON 往返**（issue #1251 判据一钉的新端口约束：入账/读出值域必须是 JSON 值域——
 * `structuredClone` 会把 `undefined` 成员养回值域，打穿折叠守卫，宿主照抄旧写法会在新格上红）。
 */
function createMinimalTranscriptStore() {
  /** @type {Map<string, object[]>} */
  const rows = new Map();
  /** events 通道（issue #1261 阶段 2-d 评审①起是必需契约面）：一 run 一组，只追加。 */
  const events = new Map();
  /** messages 通道（issue #1270 阶段 3-a-1 起是必需契约面）：一 run 一组，只追加。 */
  const messages = new Map();
  const jsonCopy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const rawRows = (runId) => (rows.get(runId) ?? []).map((record) => jsonCopy(record));

  return {
    async appendRound(runId, record) {
      const list = rows.get(runId) ?? [];
      const key = recordKey(runId, record);
      const existing = list.find((item) => recordKey(runId, item) === key);
      if (existing !== undefined) {
        const incomingFingerprint = payloadFingerprint(record);
        const existingFingerprint = payloadFingerprint(existing);
        if (existingFingerprint !== incomingFingerprint) {
          throw dedupConflictError({
            runId, key, existing, incoming: record, existingFingerprint, incomingFingerprint,
          });
        }
        return;
      }
      list.push(jsonCopy(record));
      rows.set(runId, list);
    },
    async load(runId) {
      return foldMessageRows(rawRows(runId));
    },
    // ── issue #1261（阶段 2-d 评审①）：events 通道升为必需面 ⇒ 最小参考实现也要给全，
    //    判据与 `transcript-core` 同口径：守卫先跑、同键同 payload 幂等返 false、
    //    同键异 payload 抛冲突、新键落一行返 true。
    async appendEvent(runId, event) {
      const snapshot = jsonCopy(event);
      assertEventKey("appendEvent", { runId, record: snapshot });
      if (snapshot?.round !== undefined) assertSafeRound("appendEvent", { runId, record: snapshot });
      const list = events.get(runId) ?? [];
      const key = recordKey(runId, snapshot, { eventChannel: true });
      const existing = list.find(
        (item) => recordKey(runId, item, { eventChannel: true }) === key,
      );
      if (existing !== undefined) {
        const existingFingerprint = payloadFingerprint(existing, { eventChannel: true });
        const incomingFingerprint = payloadFingerprint(snapshot, { eventChannel: true });
        if (existingFingerprint !== incomingFingerprint) {
          throw dedupConflictError({
            runId, key, existing, incoming: snapshot, existingFingerprint, incomingFingerprint,
          });
        }
        return false;
      }
      list.push(snapshot);
      events.set(runId, list);
      return true;
    },
    async loadEvents(runId) {
      return (events.get(runId) ?? []).map((record) => jsonCopy(record));
    },
    // ── issue #1270（阶段 3-a-1）：messages 通道升为必需面 ⇒ 最小参考实现也要给全。
    //    幂等键 = `(round, seq)`（`recordKey` 的 messageChannel 分支），`seq`/`ts` 不进 payload；
    //    `extId` 另走 UNIQUE：同 extId 同 payload ⇒ 幂等 false，同 extId 异 payload ⇒ 冲突 key=ext:<extId>。
    async appendMessage(runId, message) {
      const snapshot = jsonCopy(message);
      assertMessageRow("appendMessage", { runId, record: snapshot });
      const list = messages.get(runId) ?? [];
      const extId = snapshot?.extId;
      if (typeof extId === "string" && extId !== "") {
        const byExt = list.find((item) => item?.extId === extId);
        if (byExt !== undefined) {
          const existingFingerprint = payloadFingerprint(byExt, { messageChannel: true });
          const incomingFingerprint = payloadFingerprint(snapshot, { messageChannel: true });
          if (existingFingerprint !== incomingFingerprint) {
            throw dedupConflictError({
              runId, key: `ext:${extId}`, existing: byExt, incoming: snapshot,
              existingFingerprint, incomingFingerprint, messageChannel: true,
            });
          }
          return false;
        }
      }
      const key = recordKey(runId, snapshot, { messageChannel: true });
      const existing = list.find(
        (item) => recordKey(runId, item, { messageChannel: true }) === key,
      );
      if (existing !== undefined) {
        const existingFingerprint = payloadFingerprint(existing, { messageChannel: true });
        const incomingFingerprint = payloadFingerprint(snapshot, { messageChannel: true });
        if (existingFingerprint !== incomingFingerprint) {
          throw dedupConflictError({
            runId, key, existing, incoming: snapshot, existingFingerprint, incomingFingerprint,
            messageChannel: true,
          });
        }
        return false;
      }
      list.push(snapshot);
      messages.set(runId, list);
      return true;
    },
    async loadMessages(runId) {
      return (messages.get(runId) ?? []).map((record) => jsonCopy(record));
    },
  };
}

// 整套通过：必需面全绿，可选面由套件内的守卫逐格记 `skipped`（收尾那条 `能力守卫成对`
// 用例核对「一个都没被偷偷当成已验证」）。不传 `optionalCapabilities`＝什么都不声明。
transcriptStoreContract("minimal", () => createMinimalTranscriptStore());

test("minimal store: 面恰好是必需六方法（可选面一格都不在场，且能过装配校验）", () => {
  const store = createMinimalTranscriptStore();

  assert.deepEqual(Object.keys(store).sort(), [...TRANSCRIPT_STORE_METHODS].sort(),
    `最小 store 暴露的面必须恰好是装配必需面 ${TRANSCRIPT_STORE_METHODS.join("/")}；实测：${Object.keys(store).join("/")}`);
  // 「能过装配、过不了套件」就是本单的病灶；修后两侧必须同时成立。
  assert.deepEqual(validateTranscriptStore(store), [],
    "最小 store 必须过装配校验（否则本用例证明的不是『必需面』而是『装配也过不了』）");
});

test("minimal store: 必需面的语义不空转（折叠与同 key 冲突都真的落在这两方法上）", async () => {
  const store = createMinimalTranscriptStore();
  await store.appendRound("semantics-run", {
    round: 1,
    ts: "2026-11-07T00:00:00.000Z",
    dedupKey: "semantics-run:engine:round:1",
    messages: [{ role: "assistant", content: [{ type: "text", text: "carrier" }] }],
  });
  await store.appendRound("semantics-run", {
    round: 1,
    kind: "message",
    seq: 0,
    ts: "2026-11-07T00:00:01.000Z",
    dedupKey: "semantics-run:msg:1:0",
    messages: [{ role: "user", content: [{ type: "text", text: "one message row" }] }],
  });
  const loaded = await store.load("semantics-run");
  assert.equal(loaded.length, 1, "消息行必须折回载体行（必需面的折叠义务）");
  assert.equal(loaded[0].messages.length, 2, "折叠后一条逻辑消息一项");

  await assert.rejects(
    store.appendRound("semantics-run", {
      round: 1,
      dedupKey: "semantics-run:engine:round:1",
      messages: [{ role: "assistant", content: [{ type: "text", text: "同 key 换了正文" }] }],
    }),
    (error) => error?.code === "dedup_payload_conflict" && typeof error.existingFingerprint === "string",
    "同 key 异 payload 必须报 dedup_payload_conflict（必需面的去重义务）",
  );
});
