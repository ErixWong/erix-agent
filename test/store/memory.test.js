import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { transcriptStoreContract } from "../contract/transcript-store.js";

// memory store：通用行为全部由契约套件覆盖，无实现特有行为需补充
// 内置 memory store 全量实现除快路径探针外的全部可选能力（issue #739：声明出来，
// 于是「把某个可选实现删了」会在这套件的收尾核对里红，而不是被守卫静默跳过）。
transcriptStoreContract("memory", () => createMemoryTranscriptStore(), {
  // issue #1255：events 通道同法声明——删掉实现就会在收尾核对里红。
  optionalCapabilities: ["runState", "runStateStatus", "rawRows", "events"],
});

// 载体已退役（#838 S2），上述别名格随之退役。

// ---- issue #811：写侧轮号守卫（`round` 不是安全整数 ⇒ `TypeError`，一行都不写）──────────────
// 为什么两个内置 store 各钉一份：守卫的**实现**共用（`src/store/transcript-dedup.js#assertSafeRound`），
// 但守卫**装在哪**是各自对外的写入口——宿主调的是 `store.appendRound`。只钉一侧，另一侧悄悄撤掉
// 守卫就没人红（同一课见上面的去重用例：两个 store 必须抛同一份实现产出的同一形状）。
// 类型是契约的一部分：宿主只把 `TypeError` 映射成 4xx，其它异常一律 5xx。

/** `[现场, 那一行的 round 写法, 错误信息里必须出现的「收到的值与类型」]`。 */
const UNSAFE_ROUNDS = [
  ["驱动把整型列返回成字符串", "2", '"2" (string)'],
  ["小数轮号", 2.5, "2.5 (number)"],
  ["null", null, "null"],
  ["压根没有 `round` 键", undefined, "undefined (the row carries no `round` key at all)"],
];

test("memory: 非安全整数的 round 当场拒收（TypeError，点名入口/哪一行/收到的值与类型）", async () => {
  const store = createMemoryTranscriptStore();
  for (const [label, round, expected] of UNSAFE_ROUNDS) {
    const record = round === undefined
      ? { dedupKey: `k-absent`, messages: [] }
      : { dedupKey: `k-${String(round)}`, round, messages: [] };
    await assert.rejects(
      () => store.appendRound("run-1", record),
      (error) => {
        assert.ok(error instanceof TypeError, `${label}：必须 TypeError（宿主据此映射 4xx），实得 ${String(error)}`);
        assert.match(error.message, /^appendRound: /u, `${label}：必须点名入口，实得 ${error?.message}`);
        assert.match(error.message, /k-absent|k-2|k-2\.5|k-null/u,
          `${label}：必须点名是哪一行（dedupKey），实得 ${error?.message}`);
        assert.ok(error.message.includes(expected),
          `${label}：必须点名收到的值与类型「${expected}」，实得 ${error?.message}`);
        assert.match(error.message, /not a safe integer/u, `${label}：实得 ${error?.message}`);
        return true;
      },
      `${label} 必须被当场拒掉`,
    );
  }
  assert.deepEqual(await store.load("run-1"), [], "被拒的写一行都不留（不是「先进去再被读侧忽略」）");
  // 同一份判据也装在恢复行通道上（恢复行的事件键含轮号）。
  await assert.rejects(
    () => store.appendRecoveryRow("run-1", { dedupKey: "r-1", round: "3", kind: "recovery" }),
    (error) => error instanceof TypeError && /^appendRecoveryRow: /u.test(error.message),
    "appendRecoveryRow 同样拒非整数轮号",
  );
  assert.deepEqual(await store.listRecoveryRows("run-1"), [], "被拒的恢复行也不留");
  // 事件通道（#1255）：round 可选但**在场则同判据**，守卫跑在任何落容器之前。
  await assert.rejects(
    () => store.appendEvent("run-1", { eventKey: "cancel:t1", kind: "cancel", round: "3" }),
    (error) => error instanceof TypeError && /^appendEvent: /u.test(error.message),
    "appendEvent 同样拒非整数轮号（round 在场时）",
  );
  assert.deepEqual(await store.loadEvents("run-1"), [], "被拒的事件行也不留");
  // 正向对照：合法轮号照写（守卫只挡不可用的值，不改变任何合法写）。
  await store.appendRound("run-1", { round: 0, dedupKey: "k-zero", messages: [] });
  await store.appendRound("run-1", { round: Number.MAX_SAFE_INTEGER, dedupKey: "k-max", messages: [] });
  assert.equal((await store.load("run-1")).length, 2, "round=0 与最大安全整数都是合法写");
});

// 评审 P1（issue #1255）：快照 + 校验都必须在**进队列之前** —— 内存介质的 `withRoundLock`
// 是异步本地队列，排队期间调用方改/删字段（删 `eventKey`、把 `round` 改成非安全整数、换
// `dedupKey`）不能影响本次写。
test("#1255 评审 P1：排队期间调用方改/删字段不影响本次写（快照与校验都在进队列之前）", async () => {
  const store = createMemoryTranscriptStore();
  // ① appendEvent：调用后立刻删 eventKey ⇒ 修前会写进一行没有 eventKey 的非法行。
  const event = { eventKey: "ev:1", kind: "ev", round: 2, payload: { a: 1 } };
  const pendingEvent = store.appendEvent("run-q", event);
  delete event.eventKey;
  await pendingEvent;
  const events = await store.loadEvents("run-q");
  assert.equal(events.length, 1);
  assert.equal(events[0].eventKey, "ev:1", "落盘用的是调用时刻的快照（eventKey 还在）");
  // ② appendEvent：调用后立刻把 round 改成非安全整数 ⇒ 修前会写进一行非法 round。
  const event2 = { eventKey: "ev:2", kind: "ev", round: 3, payload: { a: 2 } };
  const pendingEvent2 = store.appendEvent("run-q", event2);
  event2.round = "3";
  await pendingEvent2;
  const events2 = await store.loadEvents("run-q");
  assert.equal(events2.find((row) => row.eventKey === "ev:2")?.round, 3, "round 也是快照里的那个整数");
  // ③ appendRound：调用后立刻换 dedupKey ⇒ 落盘的仍是调用时刻的 key，且同 key 重投仍幂等。
  const record = { round: 1, dedupKey: "k:orig", messages: [] };
  const pendingRound = store.appendRound("run-q", record);
  record.dedupKey = "k:mutated";
  await pendingRound;
  const rows = await store.load("run-q");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dedupKey, "k:orig", "落盘 key 与本次调用算出的 key 同源（快照）");
  await store.appendRound("run-q", { round: 1, dedupKey: "k:orig", messages: [] });
  assert.equal((await store.load("run-q")).length, 1, "同 key 重投仍幂等（不新增行）");
});
