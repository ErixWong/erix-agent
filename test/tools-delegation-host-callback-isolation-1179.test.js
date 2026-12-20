// issue #1179——宿主回调异常隔离（delegation）。
//
// 判据（工单 I-08 / I-09）：
//   1. `capacity.acquire` / `capacity.sweep` 注入**抛错**的 isProcessAlive ⇒ 不崩、保守保留租约
//      （与 roster.reconcile 同口径：谓词抛错 ⇒ 无法证明持有者已死 ⇒ 不动它）；
//   2. `delegate` 注入**抛错**的 notifyParent ⇒ 后台 run 不崩、名册终态照常落盘、租约照常释放，
//      异常通过 onNotifyError 上报（不静默吞掉、不改变终态）。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { acquire, list, release, sweep } from "../src/tools/delegation/capacity.js";
import { readRecord } from "../src/tools/delegation/roster.js";
import { createDelegateTool } from "../src/tools/delegation/tool.js";
import { makeTmp } from "./helpers/tmp.js";

const NOW = 1_700_000_000_000;

async function waitFor(predicate, { timeoutMs = 2_000, stepMs = 10 } = {}) {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor 超时：条件一直不成立");
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

const throwingAlive = () => {
  throw new Error("isProcessAlive exploded");
};

test("#1179 I-08: acquire 的 isProcessAlive 抛错 ⇒ 不崩、保留占用槽（不死循环）", async () => {
  const dir = await makeTmp("delegation-1179-acquire-");
  const first = acquire(dir, { runId: "holder-a", pid: 4321, now: NOW, maxConcurrent: 1 });
  assert.equal(first.ok, true);

  // 抛出异常的谓词：不能把 acquire 打崩，也不能把还活着的槽误判成可回收。
  const second = acquire(dir, {
    runId: "contender-b",
    pid: 5555,
    now: NOW + 1_000,
    maxConcurrent: 1,
    isProcessAlive: throwingAlive,
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "capacity_full");
  assert.equal(second.holders.length, 1);
  assert.equal(second.holders[0].runId, "holder-a", "原租约原封不动");
});

test("#1179 I-08: sweep 的 isProcessAlive 抛错 ⇒ 不崩、租约全部保留（kept=N，swept=[]）", async () => {
  const dir = await makeTmp("delegation-1179-sweep-");
  const a = acquire(dir, { runId: "holder-a", pid: 4321, now: NOW, maxConcurrent: 2 });
  const b = acquire(dir, { runId: "holder-b", pid: 4322, now: NOW + 1, maxConcurrent: 2 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  // 即使早已超过 maxAgeMs，也无法证明持有者已死 ⇒ 只走谓词（不落年龄兜底）。
  const result = sweep(dir, {
    now: NOW + 10 * 60_000,
    maxConcurrent: 2,
    maxAgeMs: 1_000,
    isProcessAlive: throwingAlive,
  });
  assert.deepEqual(result.swept, []);
  assert.equal(result.kept, 2);
  assert.deepEqual(result.corrupt, []);
  assert.equal(list(dir).leases.length, 2, "两份租约都还在盘上");

  // 正常路径不受影响：谓词说死仍可回收。
  const reclaimed = sweep(dir, {
    now: NOW + 10 * 60_000,
    maxConcurrent: 2,
    isProcessAlive: () => false,
  });
  assert.equal(reclaimed.swept.length, 2);
});

test("#1179 I-09: 后台 run 的 notifyParent 抛错 ⇒ 不崩、名册终态与租约释放正常、错误被上报", async () => {
  const dir = await makeTmp("delegation-1179-notify-");
  const reported = [];
  const delegate = createDelegateTool({
    runChild: async () => ({ text: "done", termination: "end_turn" }),
    rosterDir: dir,
    maxConcurrent: 1,
    notifyParent: () => {
      throw new Error("notifyParent exploded");
    },
    onNotifyError: (error) => reported.push(error),
  });

  const started = await delegate.executeTool("delegate", { action: "run", task: "bg", background: true });
  assert.equal(started.ok, true);
  assert.equal(started.state, "running");

  await waitFor(() => reported.length === 1);
  assert.match(String(reported[0]?.message ?? reported[0]), /notifyParent exploded/u);

  // 终态照常落盘，run 仍是 completed。
  assert.equal(readRecord(dir, started.runId).state, "completed");
  const got = await delegate.executeTool("delegate", { action: "result", runId: started.runId });
  assert.equal(got.ok, true);
  assert.equal(got.state, "completed");
  assert.equal(got.text, "done");

  // 租约照常释放：并发 1 的槽现在可以再被抢到。
  const leaseFiles = path.join(dir, "leases");
  const next = createDelegateTool({
    runChild: async () => ({ text: "second", termination: "end_turn" }),
    rosterDir: dir,
    maxConcurrent: 1,
  });
  const second = await next.executeTool("delegate", { action: "run", task: "fg", background: false });
  assert.equal(second.ok, true);
  assert.equal(second.state, "completed");
  assert.ok(existsSync(leaseFiles), "租约目录存在（释放后无残留租约占用槽位）");
  const leftover = list(leaseFiles);
  assert.equal(leftover.leases.length, 0, "前台 run 结束后槽位已还");
});

test("#1179 I-09: 未提供 onNotifyError 时也不崩（失败只记日志）", async () => {
  const dir = await makeTmp("delegation-1179-notify-default-");
  const delegate = createDelegateTool({
    runChild: async () => ({ text: "done", termination: "end_turn" }),
    rosterDir: dir,
    notifyParent: () => {
      throw new Error("default-log exploded");
    },
  });
  const started = await delegate.executeTool("delegate", { action: "run", task: "bg", background: true });
  await waitFor(() => readRecord(dir, started.runId)?.state === "completed");
  // 终态落盘、租约已还。
  const lease = acquire(path.join(dir, "leases"), { runId: "probe", pid: 1, now: NOW, maxConcurrent: 1 });
  assert.equal(lease.ok, true, "槽位已释放");
  release(path.join(dir, "leases"), { runId: "probe", maxConcurrent: 1 });
});
