// @ts-check
// issue #1227 —— 后台子 run 的生命周期脱离父进程：四条契约的守门测试。
//
// 缺陷本体：`createDelegateTool` 的 background 分支把子 run promise 的 `.then/.catch` 挂在
// **父进程**里，而宿主（erix-station）的父 worker 在父 run 结束后很快 `process.exit`，子 run 由
// agentd 另起独立进程跑完 ⇒ 名册永远停在 `running`、槽位按（父的）pid 判死被误收（超发）、
// `cancel` 摸不到子。四条解药（全部加法，不传时行为逐字不变）：
//   1. `recordChildTerminal`——跨进程上报子终态（终态的唯一写路径，`finishRun` 也调它）；
//   2. 工厂旋钮 `detachedBackground`——后台分支不挂终态处理、不进 owned、租约留在盘上；
//   3. 工厂旋钮 `isRunAlive`——宿主自答「这个子还活着吗」的权威谓词，接进 `reconcile` 与
//      `capacity`（优先于 `isProcessAlive(pid)`）；
//   4. 工厂旋钮 `cancelChild`——父退出后仍能取消后台子（cancel 转交宿主）。
//
// 离线：假 `runChild` 全程零网络、零子进程；临时目录走 `test/helpers/tmp.js`（mkdtemp + 收尾）。
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  ERROR_MESSAGE_LIMIT,
  RESULT_TEXT_LIMIT,
  createDelegateTool,
  recordChildTerminal,
} from "../src/tools/delegation/tool.js";
import { readRecord, reconcile, writeRecord } from "../src/tools/delegation/roster.js";
import { acquire, list, sweep } from "../src/tools/delegation/capacity.js";
import { makeTmp } from "./helpers/tmp.js";

const NOW = 1_700_000_000_000;

/** 让微任务与宏任务队列都转干净（后台 catch / pending 收尾跑完）。 */
const flush = () => new Promise((resolve) => { setTimeout(resolve, 10); });

/** 租约目录的当前持有者（默认布局 `<rosterDir>/leases`）。 */
function leaseHolders(rosterDir) {
  return list(join(rosterDir, "leases")).leases.map((lease) => lease.runId);
}

// ================================================================ 1. detachedBackground
test("#1227 detachedBackground：立刻返回 detached:true；子跑完后记录仍是 running、租约槽仍在盘上", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-detach-");
  /** @type {() => void} */
  let settle = () => {};
  const childDone = new Promise((resolve) => { settle = () => resolve(undefined); });
  const tool = createDelegateTool({
    rosterDir,
    detachedBackground: true,
    runChild: async () => {
      await childDone;
      return { text: "later", termination: "end_turn" };
    },
  });

  const started = await tool.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  // 返回面逐字钉死（runId 是库生成的，剩下的键必须正好这些）。
  assert.deepEqual(
    Object.keys(started).sort(),
    ["background", "detached", "ok", "runId", "state"],
  );
  assert.equal(started.ok, true);
  assert.equal(started.state, "running");
  assert.equal(started.background, true);
  assert.equal(started.detached, true);
  assert.equal(typeof started.runId, "string");
  assert.equal(readRecord(rosterDir, started.runId).state, "running");
  assert.deepEqual(leaseHolders(rosterDir), [started.runId], "租约槽在派生时就已占上");

  const before = readFileSync(join(rosterDir, `${started.runId}.json`), "utf8");
  settle();
  await flush();

  // 子 promise 已 resolve：终态**不是**由本进程写的（记录一个字节都没动），租约也没被还掉。
  assert.equal(readFileSync(join(rosterDir, `${started.runId}.json`), "utf8"), before);
  const record = readRecord(rosterDir, started.runId);
  assert.equal(record.state, "running");
  assert.equal(Object.hasOwn(record, "endedAt"), false, "没挂终态处理 ⇒ endedAt 不落键");
  assert.equal(Object.hasOwn(record, "resultText"), false);
  assert.deepEqual(leaseHolders(rosterDir), [started.runId], "槽留在盘上，等宿主 recordChildTerminal 来还");
});

test("#1227 detachedBackground：子 reject ⇒ 无 unhandledRejection、不写任何终态", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-reject-");
  /** @type {(err: unknown) => void} */
  let fail = () => {};
  const tool = createDelegateTool({
    rosterDir,
    detachedBackground: true,
    runChild: () => new Promise((_resolve, reject) => { fail = (err) => reject(err); }),
  });

  /** @type {unknown[]} */
  const seen = [];
  const probe = (/** @type {unknown} */ reason) => { seen.push(reason); };
  process.on("unhandledRejection", probe);
  try {
    const started = await tool.executeTool(
      "delegate",
      { action: "run", task: "t", background: true },
      { runId: "p" },
    );
    assert.equal(started.detached, true);
    fail(new Error("boom"));
    await flush();
    assert.deepEqual(seen, [], "吞掉的 catch 必须让子的 reject 不外溢成 unhandledRejection");
    const record = readRecord(rosterDir, started.runId);
    assert.equal(record.state, "running", "终态一个都不写（那是宿主的 recordChildTerminal 的活）");
    assert.equal(Object.hasOwn(record, "errorMessage"), false);
  } finally {
    process.off("unhandledRejection", probe);
  }
});

test("#1227 detachedBackground：非布尔 ⇒ TypeError；前台路径（background 不真）行为完全不变", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-detach-fg-");
  assert.throws(
    () => createDelegateTool({ rosterDir, runChild: async () => ({ text: "x" }), detachedBackground: "yes" }),
    TypeError,
  );

  const tool = createDelegateTool({
    rosterDir,
    detachedBackground: true,
    runChild: async () => ({ text: "done", termination: "end_turn" }),
  });
  const ran = await tool.executeTool("delegate", { action: "run", task: "t" }, { runId: "p" });
  assert.equal(ran.ok, true);
  assert.equal(ran.state, "completed", "前台仍等完并照常写终态");
  assert.equal(ran.text, "done");
  assert.equal(readRecord(rosterDir, ran.runId).state, "completed");
  assert.deepEqual(leaseHolders(rosterDir), [], "前台终态写照常还槽");
});

// ================================================================ 2. recordChildTerminal
test("#1227 recordChildTerminal：另一进程把 running 写成 completed、还槽、发通知；再调幂等", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-rct-");
  // 先用脱离式后台子造出「父进程已退出」的现场：记录 running + 槽在盘上。
  // （假时钟要全程一致：否则 running 用真 Date.now 的水位会高于下面的 2000，单调规则会抬高它。）
  const parent = createDelegateTool({
    rosterDir,
    detachedBackground: true,
    clock: () => 1000,
    runChild: () => new Promise(() => {}),
  });
  const started = await parent.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  const runId = started.runId;
  assert.deepEqual(leaseHolders(rosterDir), [runId]);

  /** @type {string[]} */
  const notified = [];
  const result = recordChildTerminal({
    rosterDir,
    clock: () => 2000,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    runId,
    outcome: { ok: true, text: "done", termination: "end_turn", verification: { v: 1 }, budgetSource: "config" },
  });
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result, "alreadyTerminal"), false, "首次终态不写 alreadyTerminal 键");
  assert.equal(result.record.state, "completed");
  assert.equal(result.record.termination, "end_turn");
  assert.deepEqual(result.record.verification, { v: 1 });
  assert.equal(result.record.budgetSource, "config");
  assert.equal(result.record.resultText, "done");
  assert.equal(Object.hasOwn(result.record, "resultTruncated"), false, "没截就不写那个键");
  assert.equal(result.record.endedAt, 2000);
  assert.equal(result.record.updatedAt, 2000);
  assert.equal(result.record.parentRunId, "p", "previous 记录里的已有字段必须保留");
  assert.match(result.notificationText, /^【子run完成】 /u);
  assert.deepEqual(notified, [result.notificationText], "notifyParent 收到且只收到这一行");
  assert.deepEqual(leaseHolders(rosterDir), [], "终态写把租约槽还掉了");
  assert.deepEqual(readRecord(rosterDir, runId), result.record, "盘上记录与返回一致");

  // 再调一次（模拟父进程与宿主都上报了一次）：alreadyTerminal、不动磁盘、不还槽、不再通知。
  const before = readFileSync(join(rosterDir, `${runId}.json`), "utf8");
  const again = recordChildTerminal({
    rosterDir,
    clock: () => 3000,
    runId,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    outcome: { ok: false, error: "late report" },
  });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyTerminal, true);
  assert.equal(Object.hasOwn(again, "notificationText"), false, "已终态 ⇒ 不发通知 ⇒ 不写那个键");
  assert.equal(readFileSync(join(rosterDir, `${runId}.json`), "utf8"), before, "一个字节都不动");
  assert.equal(notified.length, 1);
});

test("#1227 recordChildTerminal：not_found / 入参校验 / 截断 / 失败映射 / collected 抑制通知", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-rct2-");
  assert.deepEqual(
    recordChildTerminal({ rosterDir, runId: "ghost", outcome: { ok: true } }),
    { ok: false, reason: "not_found", runId: "ghost" },
    "没这条记录 ⇒ not_found，不凭空造",
  );
  // 评审修正③：「不凭空造」必须真没造——记录文件、租约目录、槽，一个都不许出现。
  assert.equal(existsSync(join(rosterDir, "ghost.json")), false, "not_found 不许造出记录文件");
  assert.deepEqual(list(join(rosterDir, "leases")).leases, [], "not_found 不许造出任何槽位");
  assert.equal(existsSync(join(rosterDir, "leases")), false, "not_found 连租约目录都不该建出来");
  assert.throws(() => recordChildTerminal({ rosterDir: "", runId: "x", outcome: { ok: true } }), TypeError);
  assert.throws(() => recordChildTerminal({ rosterDir, runId: "", outcome: { ok: true } }), TypeError);
  assert.throws(
    () => recordChildTerminal({ rosterDir, runId: "x", maxConcurrent: 0, outcome: { ok: true } }),
    TypeError,
  );

  /** 直接手造一条 running 记录（recordChildTerminal 不依赖任何工具实例——这就是「跨进程」的形状）。 */
  const mk = (/** @type {string} */ runId) => writeRecord(rosterDir, {
    runId, state: "running", updatedAt: 100, createdAt: 100, cwd: "/w",
  });

  mk("r-long");
  const long = recordChildTerminal({
    rosterDir,
    runId: "r-long",
    clock: () => 200,
    outcome: { ok: true, text: "x".repeat(RESULT_TEXT_LIMIT + 50), termination: "end_turn" },
  });
  assert.equal(long.record.resultText.length, RESULT_TEXT_LIMIT);
  assert.equal(long.record.resultTruncated, true, "截了才写 resultTruncated");
  assert.equal(long.record.cwd, "/w", "previous 的 opaque 字段保留");

  mk("r-notext");
  const noText = recordChildTerminal({
    rosterDir, runId: "r-notext", clock: () => 200, outcome: { ok: true, termination: "judge_done" },
  });
  assert.equal(noText.record.state, "completed");
  assert.equal(Object.hasOwn(noText.record, "resultText"), false, "没给 text ⇒ 不落该键");

  mk("r-fail");
  const failed = recordChildTerminal({
    rosterDir, runId: "r-fail", clock: () => 200, outcome: { ok: false, error: new Error("e".repeat(1500)) },
  });
  assert.equal(failed.record.state, "failed");
  assert.equal(failed.record.errorMessage.length, ERROR_MESSAGE_LIMIT, "错误文本截到 1000");
  assert.equal(Object.hasOwn(failed.record, "resultText"), false);

  mk("r-abort");
  const aborted = recordChildTerminal({
    rosterDir, runId: "r-abort", clock: () => 200, outcome: { ok: true, termination: "aborted" },
  });
  assert.equal(aborted.record.state, "aborted");
  mk("r-timeout");
  const timeout = recordChildTerminal({
    rosterDir, runId: "r-timeout", clock: () => 200, outcome: { ok: true, termination: "timeout" },
  });
  assert.equal(timeout.record.state, "timeout");
  mk("r-unknown");
  const unknown = recordChildTerminal({
    rosterDir, runId: "r-unknown", clock: () => 200, outcome: { ok: true, termination: "weird_word" },
  });
  assert.equal(unknown.record.state, "failed", "未列出的 termination 落兜底 failed");

  // collected 里有这个二元组 ⇒ shouldNotify 为假 ⇒ 不调 notifyParent，且**不写** notificationText 键。
  mk("r-seen");
  /** @type {string[]} */
  const notified = [];
  const seen = recordChildTerminal({
    rosterDir,
    runId: "r-seen",
    clock: () => 700,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    collected: new Set([`r-seen:700`]),
    outcome: { ok: true, termination: "end_turn" },
  });
  assert.equal(Object.hasOwn(seen, "notificationText"), false, "「不给的字段不写」纪律");
  assert.deepEqual(notified, []);
});

// ── 评审修正补钉（必修 1/2/3）──────────────────────────────────────────
test("#1227 评审修正①③：迟到者读到已被改写的记录 ⇒ alreadyTerminal，notifyParent 总共只 1 次", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-race-");
  writeRecord(rosterDir, { runId: "race-1", state: "running", updatedAt: 100, createdAt: 100 });
  /** @type {string[]} */
  const notified = [];
  // 两个「进程」各报一次：同一个假时钟（同一 endedAt=2000）、termination 不同（end_turn vs aborted）。
  // 测的是哪一支（评审指示的退一步口径）：`recordChildTerminal` 从头到尾同步，进程内无法把第二次
  // 调用的 `readRecord` 塞到第一次的 `writeRecord` 之前（拿不到「同一份活态快照」），也没有可注入的
  // 接缝——所以钉的是可达的那支：**第二次调用读到已被第一次改写的记录** ⇒ alreadyTerminal、不覆盖、
  // 不补发通知（通知至多一次）。「自己写后被盖 ⇒ 回读不发通知」那一支需要真跨进程竞态，由实现内
  // 注释声明其存在与局限（不是 CAS，只收敛通知），不靠赌时序的测试充数。
  const first = recordChildTerminal({
    rosterDir,
    runId: "race-1",
    clock: () => 2000,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    outcome: { ok: true, termination: "end_turn" },
  });
  assert.equal(first.ok, true);
  assert.equal(Object.hasOwn(first, "alreadyTerminal"), false, "第一次是真终态写");
  assert.equal(first.notificationText !== undefined, true);

  const second = recordChildTerminal({
    rosterDir,
    runId: "race-1",
    clock: () => 2000,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    outcome: { ok: true, termination: "aborted" },
  });
  assert.equal(second.ok, true);
  assert.equal(second.alreadyTerminal, true, "读到已改写的记录 ⇒ 幂等返回，不二次写");
  assert.equal(Object.hasOwn(second, "notificationText"), false);
  assert.equal(notified.length, 1, "两次上报 ⇒ 通知至多一次（迟到者不许补发）");
  const disk = readRecord(rosterDir, "race-1");
  assert.equal(disk.state, "completed", "盘上终态 = 实际落地的末次写（迟到者一个字节都不许盖）");
  assert.equal(disk.termination, "end_turn");
  assert.equal(disk.endedAt, 2000);
});

test("#1227 评审修正③：已终态 + 槽仍在盘上 ⇒ alreadyTerminal **不还租约**（槽仍在）", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-term-lease-");
  // 新造现场（主幂等用例里第一次调用已把槽还掉，那里看不到「已终态不还槽」）：
  // 手写一条终态记录 + 单独占一格同名 runId 的槽。
  writeRecord(rosterDir, { runId: "done-1", state: "completed", updatedAt: 500, createdAt: 100, endedAt: 400 });
  const leaseDir = join(rosterDir, "leases");
  acquire(leaseDir, { runId: "done-1", now: NOW, maxConcurrent: 1 });
  /** @type {string[]} */
  const notified = [];
  const out = recordChildTerminal({
    rosterDir,
    runId: "done-1",
    clock: () => 900,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    outcome: { ok: true, termination: "end_turn" },
  });
  assert.equal(out.alreadyTerminal, true);
  assert.equal(Object.hasOwn(out, "notificationText"), false);
  assert.deepEqual(notified, [], "已终态 ⇒ 不补通知");
  assert.deepEqual(list(leaseDir).leases.map((lease) => lease.runId), ["done-1"], "已终态 ⇒ 一个字节都不动，槽必须还在");
  assert.equal(readRecord(rosterDir, "done-1").updatedAt, 500, "记录也没动（没被 clock 的 900 抬水位）");
});

test("#1227 评审修正②：createIfMissing——缺省 false 不吃口子；true ⇒ 重建终态 + 还槽 + 通知（旧 finishRun 形状）", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-recreate-");
  const leaseDir = join(rosterDir, "leases");
  acquire(leaseDir, { runId: "lost-1", now: NOW, maxConcurrent: 1 }); // 槽在、记录没了

  // 缺省 false（跨进程调用方的默认形状）：not_found，且不替它重建、不还槽。
  assert.deepEqual(
    recordChildTerminal({ rosterDir, runId: "lost-1", outcome: { ok: true, termination: "end_turn" } }),
    { ok: false, reason: "not_found", runId: "lost-1" },
  );
  assert.equal(existsSync(join(rosterDir, "lost-1.json")), false, "缺省 false ⇒ 不凭空造记录");
  assert.deepEqual(list(leaseDir).leases.map((lease) => lease.runId), ["lost-1"], "not_found 不还槽");

  // createIfMissing: true（finishRun 专用口子）：按旧形状重建终态写 + 还槽 + 通知。
  /** @type {string[]} */
  const notified = [];
  const out = recordChildTerminal({
    rosterDir,
    runId: "lost-1",
    clock: () => 2000,
    createIfMissing: true,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    outcome: { ok: true, text: "late", termination: "end_turn" },
  });
  assert.equal(out.ok, true);
  assert.equal(Object.hasOwn(out, "alreadyTerminal"), false, "重建是真终态写，不是幂等命中");
  const rec = readRecord(rosterDir, "lost-1");
  assert.equal(rec.state, "completed");
  assert.equal(rec.resultText, "late");
  assert.equal(rec.endedAt, 2000);
  assert.equal(rec.createdAt, undefined, "重建没历史可保留（旧形状 ?? { runId, updatedAt } 逐字一致）");
  assert.deepEqual(list(leaseDir).leases, [], "槽还掉了（旧 finishRun 的清理回来了）");
  assert.equal(notified.length, 1);
});

test("#1227 评审修正②：后台子终态前记录被宿主删 ⇒ finishRun 重建终态并还槽（旧行为，不再被 not_found 吞掉）", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-finish-del-");
  /** @type {() => void} */
  let settle = () => {};
  const childDone = new Promise((resolve) => { settle = () => resolve(undefined); });
  /** @type {string[]} */
  const notified = [];
  const tool = createDelegateTool({
    rosterDir,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    runChild: async () => {
      await childDone;
      return { text: "done", termination: "end_turn" };
    },
  });
  const started = await tool.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  assert.deepEqual(leaseHolders(rosterDir), [started.runId]);
  rmSync(join(rosterDir, `${started.runId}.json`)); // 宿主在终态写之前把记录文件删了

  settle();
  await flush();

  const rec = readRecord(rosterDir, started.runId);
  assert.equal(rec.state, "completed", "记录被重建并落盘（旧 finishRun 行为）");
  assert.equal(rec.resultText, "done");
  assert.equal(rec.createdAt, undefined, "重建按旧形状：没历史字段可保留");
  assert.deepEqual(leaseHolders(rosterDir), [], "槽照样还掉");
  assert.equal(notified.length, 1, "后台通知不丢");
});

// ================================================================ 3. reconcile + isRunAlive
test("#1227 reconcile：isRunAlive=true ⇒ 记录字节不变、进 foreignOwned（优先于死 pid）", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-recon-alive-");
  writeRecord(rosterDir, { runId: "alive-1", state: "running", updatedAt: 100, createdAt: 100, pid: 424242 });
  const before = readFileSync(join(rosterDir, "alive-1.json"), "utf8");
  /** @type {any[]} */
  const infos = [];
  const out = reconcile(rosterDir, {
    now: 900,
    isProcessAlive: () => false, // pid 是死的——旧逻辑会据此判 interrupted，isRunAlive 必须压过它
    isRunAlive: (/** @type {any} */ info) => { infos.push(info); return true; },
  });
  assert.deepEqual(infos, [{ runId: "alive-1", pid: 424242 }]);
  assert.deepEqual(out.interrupted, []);
  assert.equal(out.foreignOwned.length, 1);
  assert.equal(out.foreignOwned[0].runId, "alive-1");
  assert.match(out.foreignOwned[0].reason, /isRunAlive/u, "reason 必须点名 isRunAlive");
  assert.deepEqual(out.unverified, []);
  assert.equal(readFileSync(join(rosterDir, "alive-1.json"), "utf8"), before, "记录一个字节都不动");
});

test("#1227 reconcile：isRunAlive=false ⇒ 直接写 interrupted（endedAt = 原 updatedAt），不再探 pid", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-recon-dead-");
  writeRecord(rosterDir, { runId: "dead-1", state: "running", updatedAt: 100, createdAt: 100, pid: 424242 });
  let pidProbed = 0;
  const out = reconcile(rosterDir, {
    now: 900,
    isProcessAlive: () => { pidProbed += 1; return true; }, // 就算说活也不该被问到
    isRunAlive: () => false,
  });
  assert.equal(pidProbed, 0, "isRunAlive 说 false ⇒ 跳过 isProcessAlive");
  assert.equal(out.interrupted.length, 1);
  assert.deepEqual(out.foreignOwned, []);
  assert.deepEqual(out.unverified, []);
  const record = readRecord(rosterDir, "dead-1");
  assert.equal(record.state, "interrupted");
  assert.equal(record.endedAt, 100, "endedAt = 原记录 updatedAt（最后一次已知时间），不是 now");
  assert.equal(record.updatedAt, 900, "updatedAt 前移到 now");
});

test("#1227 reconcile：isRunAlive 抛错 / 非布尔 ⇒ unverified 且记录不动；owned 优先、没 pid 时键缺省", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-recon-failsafe-");
  writeRecord(rosterDir, { runId: "boom-1", state: "running", updatedAt: 100, createdAt: 100, pid: 424242 });
  const before = readFileSync(join(rosterDir, "boom-1.json"), "utf8");
  const alive = reconcile(rosterDir, { now: 900, isRunAlive: () => { throw new Error("谓词坏了 1227"); } });
  assert.deepEqual(alive.interrupted, [], "抛错不许判死（fail-safe）");
  assert.equal(alive.unverified.length, 1);
  assert.match(alive.unverified[0].reason, /isRunAlive/u);
  assert.match(alive.unverified[0].reason, /谓词坏了 1227/u, "点名谓词的错误");
  assert.deepEqual(alive.foreignOwned, []);
  assert.equal(readFileSync(join(rosterDir, "boom-1.json"), "utf8"), before);

  const nb = reconcile(rosterDir, { now: 901, isRunAlive: () => "yes" });
  assert.deepEqual(nb.interrupted, [], "非布尔不许判死（fail-safe）");
  assert.equal(nb.unverified.length, 1);
  assert.match(nb.unverified[0].reason, /非布尔/u);
  assert.match(nb.unverified[0].reason, /"yes"/u, "理由里带实际收到的值");
  assert.equal(readFileSync(join(rosterDir, "boom-1.json"), "utf8"), before);

  // 没传 isRunAlive ⇒ 现有逻辑逐字不变（isProcessAlive 说死 ⇒ interrupted）。
  const old = reconcile(rosterDir, { now: 904, isProcessAlive: () => false });
  assert.equal(old.interrupted.length, 1);
  assert.equal(old.interrupted[0].runId, "boom-1");
  assert.equal(old.interrupted[0].endedAt, 100);

  // ownedRunIds 优先级最高：命中 ⇒ isRunAlive 根本不被调用、记录不动（独立目录，不串记录）。
  const ownedDir = await makeTmp("erix-delegate-1227-recon-owned-");
  writeRecord(ownedDir, { runId: "owned-1", state: "running", updatedAt: 100, createdAt: 100, pid: 424242 });
  const ownedBefore = readFileSync(join(ownedDir, "owned-1.json"), "utf8");
  let called = 0;
  const ownedOut = reconcile(ownedDir, {
    ownedRunIds: ["owned-1"],
    now: 902,
    isRunAlive: () => { called += 1; return false; },
  });
  assert.equal(called, 0, "owned 命中 ⇒ 不动，谓词都不问");
  assert.deepEqual(ownedOut.interrupted, []);
  assert.deepEqual(ownedOut.foreignOwned, []);
  assert.deepEqual(ownedOut.unverified, []);
  assert.equal(readFileSync(join(ownedDir, "owned-1.json"), "utf8"), ownedBefore);

  // 记录没有 pid ⇒ 递给谓词的 info 里 pid 键缺省（不是 undefined）。
  const nopidDir = await makeTmp("erix-delegate-1227-recon-nopid-");
  writeRecord(nopidDir, { runId: "nopid-1", state: "running", updatedAt: 100, createdAt: 100 });
  /** @type {any[]} */
  const infos = [];
  reconcile(nopidDir, { now: 903, isRunAlive: (/** @type {any} */ info) => { infos.push(info); return true; } });
  assert.deepEqual(infos, [{ runId: "nopid-1" }]);
  assert.equal(Object.hasOwn(infos[0], "pid"), false);

  // 非函数 ⇒ TypeError。
  assert.throws(() => reconcile(nopidDir, { now: 1, isRunAlive: 5 }), TypeError);
});

// ================================================================ 4. capacity + isRunAlive
test("#1227 capacity acquire：持有者 pid 已死但 isRunAlive 说活 ⇒ 不回收（不超发）；说死 ⇒ 抢下这一格", async () => {
  const dir = await makeTmp("erix-delegate-1227-cap-");
  acquire(dir, { runId: "holder", pid: 999999, now: NOW, maxConcurrent: 1 });
  /** @type {any[]} */
  const infos = [];
  const full = acquire(dir, {
    runId: "b",
    now: NOW + 10,
    maxConcurrent: 1,
    isProcessAlive: () => false, // pid-dead 会误收 ⇒ isRunAlive 必须压过它
    isRunAlive: (/** @type {any} */ info) => { infos.push(info); return true; },
  });
  assert.equal(full.ok !== true, true);
  assert.equal(full.reason, "capacity_full", "活着的子就算 pid 死了也不许回收槽位");
  assert.deepEqual(infos, [{ runId: "holder", pid: 999999 }]);

  const got = acquire(dir, {
    runId: "b",
    now: NOW + 20,
    maxConcurrent: 1,
    isProcessAlive: () => false,
    isRunAlive: () => false,
  });
  assert.equal(got.ok, true);
  assert.equal(/** @type {any} */ (got).lease.slot, 0, "宿主说死 ⇒ 回收并抢到这一格");
  assert.deepEqual(list(dir).leases.map((lease) => lease.runId), ["b"]);
});

test("#1227 capacity acquire：isRunAlive 抛错 / 非布尔 ⇒ 保守保留；无 pid 的租约 info 里 pid 键缺省", async () => {
  const dir = await makeTmp("erix-delegate-1227-cap-failsafe-");
  acquire(dir, { runId: "holder", pid: 999999, now: NOW, maxConcurrent: 1 });
  const threw = acquire(dir, {
    runId: "b", now: NOW + 10, maxConcurrent: 1,
    isProcessAlive: () => false,
    isRunAlive: () => { throw new Error("探不动"); },
  });
  assert.equal(threw.ok !== true, true);
  assert.equal(threw.reason, "capacity_full");
  const nonBool = acquire(dir, {
    runId: "b", now: NOW + 20, maxConcurrent: 1,
    isProcessAlive: () => false,
    isRunAlive: () => "sure",
  });
  assert.equal(nonBool.ok !== true, true);
  assert.equal(nonBool.reason, "capacity_full");

  const dir2 = await makeTmp("erix-delegate-1227-cap-nopid-");
  acquire(dir2, { runId: "h", now: NOW, maxConcurrent: 1 }); // 没 pid 的租约
  /** @type {any[]} */
  const infos = [];
  const got = acquire(dir2, {
    runId: "b2",
    now: NOW + 1,
    maxConcurrent: 1,
    isRunAlive: (/** @type {any} */ info) => { infos.push(info); return false; },
  });
  assert.equal(got.ok, true);
  assert.deepEqual(infos, [{ runId: "h" }]);
  assert.equal(Object.hasOwn(infos[0], "pid"), false, "租约没记 pid ⇒ 不递 pid 键");

  assert.throws(() => acquire(dir2, { runId: "z", now: NOW, isRunAlive: 7 }), TypeError);
  assert.throws(() => sweep(dir2, { now: NOW, isRunAlive: 7 }), TypeError);
});

test("#1227 capacity sweep：isRunAlive=false ⇒ reason 是 run-dead；说活 ⇒ kept（哪怕 pid 已死）", async () => {
  const dir = await makeTmp("erix-delegate-1227-cap-sweep-");
  acquire(dir, { runId: "s", pid: 123, now: NOW, maxConcurrent: 1 });
  const out = sweep(dir, {
    now: NOW + 5,
    maxConcurrent: 1,
    isProcessAlive: () => true, // 谓词说活也不许挡住宿主的话
    isRunAlive: () => false,
  });
  assert.equal(out.swept.length, 1);
  assert.equal(out.swept[0].runId, "s");
  assert.equal(out.swept[0].reason, "run-dead", "新增的回收理由必须逐字是 run-dead");
  assert.equal(out.kept, 0);
  assert.deepEqual(list(dir).leases, []);

  const dir2 = await makeTmp("erix-delegate-1227-cap-keep-");
  acquire(dir2, { runId: "s", pid: 999999, now: NOW, maxConcurrent: 1 });
  const kept = sweep(dir2, {
    now: NOW + 5,
    maxConcurrent: 1,
    isProcessAlive: () => false, // pid 早死了（父进程退出）——isRunAlive 必须压过它，不许误收
    isRunAlive: () => true,
  });
  assert.deepEqual(kept.swept, []);
  assert.equal(kept.kept, 1);
  assert.deepEqual(list(dir2).leases.map((lease) => lease.runId), ["s"]);
});

// ================================================================ 5. cancelChild
test("#1227 cancelChild：detached 的 cancel 转交宿主并如实透传；抛错 ⇒ cancel_failed；非对象结果 ⇒ ok:false", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-cancel-");
  /** @type {any[]} */
  const requests = [];
  let n = 0;
  const tool = createDelegateTool({
    rosterDir,
    detachedBackground: true,
    runChild: () => new Promise(() => {}),
    cancelChild: async (/** @type {any} */ request) => {
      requests.push(request);
      n += 1;
      if (n === 1) return { ok: true, cancelled: true, via: "host" };
      if (n === 2) return { ok: false, reason: "child_gone" };
      return undefined; // 非对象结果 ⇒ ok 必须落 false
    },
  });
  const started = await tool.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );

  const okRes = await tool.executeTool("delegate", { action: "cancel", runId: started.runId }, {});
  assert.deepEqual(requests, [{ runId: started.runId }], "宿主收到的就是 { runId }");
  assert.equal(okRes.ok, true);
  assert.equal(okRes.cancelled, true, "结果对象的字段要展开透传");
  assert.equal(okRes.via, "host");
  assert.equal(okRes.runId, started.runId);

  const noRes = await tool.executeTool("delegate", { action: "cancel", runId: started.runId }, {});
  assert.equal(noRes.ok, false, "宿主说没成就是没成，不许谎称");
  assert.equal(noRes.reason, "child_gone");

  const oddRes = await tool.executeTool("delegate", { action: "cancel", runId: started.runId }, {});
  assert.deepEqual(oddRes, { ok: false, runId: started.runId }, "非对象结果 ⇒ 只有 { ok:false, runId }");
});

test("#1227 cancelChild：抛错 ⇒ cancel_failed；没给 ⇒ 旧的 not_owned；owned 子仍走 abort", async () => {
  const rosterDirA = await makeTmp("erix-delegate-1227-cancel-err-");
  const thrower = createDelegateTool({
    rosterDir: rosterDirA,
    detachedBackground: true,
    runChild: () => new Promise(() => {}),
    cancelChild: () => { throw new Error("host says no"); },
  });
  const started = await thrower.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  assert.deepEqual(
    await thrower.executeTool("delegate", { action: "cancel", runId: started.runId }, {}),
    { ok: false, reason: "cancel_failed", runId: started.runId, error: "host says no" },
  );

  // 没给 cancelChild：detached 子不在 owned ⇒ 旧的 not_owned（旧行为逐字不变）。
  // （每个工具自带目录：detached 不退槽，同目录连排三个会撞 maxConcurrent=2 的配额，那是配额在说话不是 cancel。）
  const rosterDirB = await makeTmp("erix-delegate-1227-cancel-plain-");
  const plain = createDelegateTool({
    rosterDir: rosterDirB,
    detachedBackground: true,
    runChild: () => new Promise(() => {}),
  });
  const plainStarted = await plain.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  assert.deepEqual(
    await plain.executeTool("delegate", { action: "cancel", runId: plainStarted.runId }, {}),
    { ok: false, reason: "not_owned", runId: plainStarted.runId },
  );

  // 非脱离式后台子：仍登记在 owned ⇒ abort 路径逐字不变。
  const rosterDirC = await makeTmp("erix-delegate-1227-cancel-owned-");
  const oldStyle = createDelegateTool({ rosterDir: rosterDirC, runChild: () => new Promise(() => {}) });
  const oldStarted = await oldStyle.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  assert.deepEqual(
    await oldStyle.executeTool("delegate", { action: "cancel", runId: oldStarted.runId }, {}),
    { ok: true, runId: oldStarted.runId, aborted: true },
  );

  assert.throws(
    () => createDelegateTool({ rosterDir: rosterDirC, runChild: async () => ({ text: "x" }), cancelChild: "nope" }),
    TypeError,
  );
  assert.throws(
    () => createDelegateTool({ rosterDir: rosterDirC, runChild: async () => ({ text: "x" }), isRunAlive: "nope" }),
    TypeError,
  );
});

// ================================================================ 6. 旧行为不回归
test("#1227 回归：不传任何新旋钮 ⇒ 后台分支仍按老路写终态（finishRun 经 recordChildTerminal，唯一写路径）", async () => {
  const rosterDir = await makeTmp("erix-delegate-1227-old-");
  /** @type {() => void} */
  let settle = () => {};
  const childDone = new Promise((resolve) => { settle = () => resolve(undefined); });
  /** @type {string[]} */
  const notified = [];
  const tool = createDelegateTool({
    rosterDir,
    notifyParent: (/** @type {string} */ text) => { notified.push(text); },
    runChild: async () => {
      await childDone;
      return { text: "fin", termination: "end_turn" };
    },
  });
  const started = await tool.executeTool(
    "delegate",
    { action: "run", task: "t", background: true },
    { runId: "p" },
  );
  assert.equal(Object.hasOwn(started, "detached"), false, "不传旋钮 ⇒ 返回面不带新键");
  settle();
  await flush();

  const record = readRecord(rosterDir, started.runId);
  assert.equal(record.state, "completed");
  assert.equal(record.resultText, "fin");
  assert.equal(notified.length, 1);
  assert.match(notified[0], /^【子run完成】 /u);
  assert.deepEqual(leaseHolders(rosterDir), [], "老路径照样还槽");
});
