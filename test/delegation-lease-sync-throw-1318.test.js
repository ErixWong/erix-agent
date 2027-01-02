// @ts-check
// issue #1318（P1）：`acquire` 之后的**同步**失败不许泄租约。
//
// 症状：`acquire`（一次调用既判额又占位）成功之后到进入受管理完成路径之前，还是整段同步代码
// （取时钟 → 写 `queued` → 写 `running` → `new AbortController()` → `runChild` 的同步部分）。
// 槽位的归还者只有 `finishRun`（前台/后台完成）与宿主的 `recordChildTerminal`；这一段里同步抛出去
// 两者都到不了 ⇒ **一次失败的派发永久占掉一个 `maxConcurrent` 槽位**（异步失败不受影响，那时
// reject 会进 `finishRun`）。
//
// 修法：这一段包进 try，同步抛错先 `release` 自己的槽再原样上抛。
import assert from "node:assert/strict";
import test from "node:test";
import { readdir } from "node:fs/promises";

import { createDelegateTool } from "../src/tools/delegation/tool.js";
import { makeTmp } from "./helpers/tmp.js";

/** 目录里现存的槽位锁文件（`slot-<i>.lock`；临时文件不算）。 */
async function liveSlots(dir) {
  const names = await readdir(dir);
  return names.filter((name) => /^slot-(0|[1-9][0-9]*)\.lock$/u.test(name));
}

test("#1318 runChild 同步抛错 ⇒ 槽位当场释放，下一次派发还能拿到额", async () => {
  const dir = await makeTmp("delegate-1318-runchild-");
  const boom = () => {
    throw new Error("runChild 同步炸了");
  };
  const delegate = createDelegateTool({ runChild: boom, rosterDir: dir, leaseDir: dir, maxConcurrent: 1 });

  await assert.rejects(
    delegate.executeTool("delegate", { action: "run", task: "boom", background: true }),
    /runChild 同步炸了/u,
    "同步抛错照原样上抛（不吞、不改语义）",
  );
  assert.deepEqual(await liveSlots(dir), [], "修前：槽位锁留在盘上，永远没人还");

  // 行为面：换一个正常 runChild 的实例（同一 leaseDir）⇒ 槽位是空的，能占上。
  const healthy = createDelegateTool({
    runChild: async () => ({ text: "ok" }),
    rosterDir: dir,
    leaseDir: dir,
    maxConcurrent: 1,
  });
  const second = await healthy.executeTool("delegate", { action: "run", task: "second" });
  assert.equal(second.ok, true, `槽位没被释放 ⇒ 被永久吃掉：${JSON.stringify(second)}`);
});

// issue #1318 复审三轮（minor）：上一格只钉住了「槽还了」。但抛错点在**已经写过
// `state: "running"` 那条记录**之后 ⇒ 记录永远停在 `running`，`status` / `list` 会报一个
// 根本没启动起来的子任务在跑（`reconcile` 在同进程 PID 还活着时还会**保留**它，不是替我们清掉）。
// 现在 catch 里先用**同一个终态写口** `finishRun` 落终态（失败形状 `{ ok:false, error }` ⇒
// `state: "failed"` + `errorMessage`，与异步失败逐字同一形状），再还槽。
// 前台/后台两种都钉：后台还要证到 `background` 真的传下去了（唤醒父一次），
// 前台照旧从不唤醒父。
test("#1318 复审三轮：同步抛错后名册记录不是 running，而是终态（failed + errorMessage）", async () => {
  for (const background of [true, false]) {
    const dir = await makeTmp(`delegate-1318-roster-${background ? "bg" : "fg"}-`);
    /** @type {string[]} */
    const notices = [];
    const delegate = createDelegateTool({
      runChild: () => {
        throw new Error("runChild 同步炸了");
      },
      rosterDir: dir,
      leaseDir: dir,
      maxConcurrent: 1,
      notifyParent: (text) => { notices.push(text); },
    });

    await assert.rejects(
      delegate.executeTool("delegate", { action: "run", task: "boom", background }),
      /runChild 同步炸了/u,
      "同步抛错仍原样上抛（本次修复不改这个）",
    );

    // `list` 会先 reconcile：同进程 PID 还活着 ⇒ 那条记录被**保留**，下面看到的就是现场。
    const listed = await delegate.executeTool("delegate", { action: "list" });
    assert.equal(listed.records.length, 1, `只该有一条记录：${JSON.stringify(listed.records)}`);
    const record = listed.records[0];
    assert.ok(!["queued", "running"].includes(record.state),
      `同步抛错的子任务不得停在活态（修前就是 running）：${JSON.stringify(record)}`);
    assert.equal(record.state, "failed", "失败终态（DEFAULT_TERMINATION_STATE）");
    assert.match(String(record.errorMessage), /runChild 同步炸了/u,
      "失败原因按既有形状进名册（异步失败同格）");
    assert.equal(typeof record.endedAt, "number", "终态必带 endedAt（去重帐本的二元组之一）");
    assert.ok(record.updatedAt >= record.createdAt,
      "updatedAt 是单调水位（writeRecord 取 max），终态写不许把它往回拨");

    // 宿主/模型看得见的那一格同口径。
    const status = await delegate.executeTool("delegate", { action: "status", runId: record.runId });
    assert.equal(status.ok, true);
    assert.equal(status.record.state, "failed", "status 不再报一个在跑的子任务");
    const result = await delegate.executeTool("delegate", { action: "result", runId: record.runId });
    assert.equal(result.state, "failed", "result 不再答 still_running");
    assert.match(String(result.error), /runChild 同步炸了/u, "终局里带失败原因");

    assert.deepEqual(await liveSlots(dir), [], "租约槽仍被释放（#1318 的主保证不许被削弱）");

    if (background) {
      assert.equal(notices.length, 1,
        `后台派发失败必须唤醒父一次（证明 background 是真变量而不是写死的 false）：${notices}`);
      assert.ok(notices[0].includes(record.runId), `通知里带着那个 runId：${notices[0]}`);
    } else {
      assert.deepEqual(notices, [], "前台从不唤醒父（旧行为逐字不变）");
    }
  }
});

test("#1318 acquire 之后、写名册之前的同步抛错同样还槽（时钟第二次炸）", async () => {
  const dir = await makeTmp("delegate-1318-clock-");
  let ticks = 0;
  const clock = () => {
    ticks += 1;
    // 第 1 次是 `acquire` 的 `now:`（求值在占位之前），第 2 次才是 acquire 成功后那一行。
    if (ticks === 2) throw new Error("clock 在占位之后炸");
    return ticks * 1000;
  };
  const delegate = createDelegateTool({
    runChild: async () => ({ text: "ok" }),
    rosterDir: dir,
    leaseDir: dir,
    maxConcurrent: 1,
    clock,
  });

  await assert.rejects(
    delegate.executeTool("delegate", { action: "run", task: "boom", background: true }),
    /clock 在占位之后炸/u,
  );
  assert.deepEqual(await liveSlots(dir), [], "acquire 成功后立刻炸 ⇒ 槽位也必须被还掉");
});

test("#1318 异步失败仍走受管理路径（回归：本次改动没把正常失败路径也还早）", async () => {
  const dir = await makeTmp("delegate-1318-async-");
  let calls = 0;
  const delegate = createDelegateTool({
    runChild: async () => {
      calls += 1;
      if (calls === 1) throw new Error("子 run 异步失败");
      return { text: "ok" };
    },
    rosterDir: dir,
    leaseDir: dir,
    maxConcurrent: 1,
  });
  const result = await delegate.executeTool("delegate", { action: "run", task: "fail" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /子 run 异步失败/u);
  assert.deepEqual(await liveSlots(dir), [], "异步失败由 finishRun 还槽（这条改动前后都该绿）");

  const next = await delegate.executeTool("delegate", { action: "run", task: "again" });
  assert.equal(next.ok, true, "还掉的槽位可以立刻复用");
});
