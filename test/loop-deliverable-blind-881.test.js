// @ts-check
// issue #881：交付物判据「这次判不了」必须**说出来**。
//
// #711 把 exec 的写形态记进台账，并把「我看不见」写成事实的三个**加法键**
// （`fileWritesBlind` / `fileWritesBlindToExec` / `execWriteUnresolvedCount`）。但那三格只住在
// 事实里：宿主不读 facts 就只看到「判据通过」，而 `--require-deliverable` 命中盲区时返回的是
// `ok:true` + 一句 detail ⇒ 人眼面什么都没变。本单补的是一条 one-shot 事件 `deliverable_blind`。
//
// issue #1338：final guard 已撤。盲区事件现在由**独立交付物闸门**（`runDeliverablesGate`）发出，
// 不再挂在 `callFinalGuard` 上——只要终局跑闸门且事实里有盲区键就发（不要求声明 deliverables，
// 因为闸门在判据缺席时仍会做盲区分级）。
//
// 本文件的格子：
//   ① 盲区 run ⇒ 恰好一条事件，载荷点名两个计数；宿主传了 runId 才带 runId 键；
//   ② 正常 run（只有写工具 / exec 目标全部解析出来）⇒ 零事件；
//   ③ 设备丢弃（`cat a > /dev/null`）⇒ 计入写形态但不举细盲区旗 ⇒ 零事件；
//   ④ one-shot 真咬：一个 run 只发一条；
//   ⑤ 只读 exec（`ls`）⇒ 粗旗 `fileWritesBlind` 举 ⇒ 发一条（不带计数键）；
//   ⑥ 「模型一个写都没声明」的空集 run 三个盲区键都不出现 ⇒ 静默通过；
//   ⑦ 未声明 deliverables 但事实有盲区键 ⇒ 事件照发（闸门在判据缺席前就分级）。
//
// 刻意的写法：exec 走真 shell（「文件真在盘上」是磁盘事实），事件从 `capabilities.hooks.onEvent` 收，
// 全部用 `config.*` / `capabilities.*` 规位拼写。
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

import { runToolLoop } from "../src/loop/orchestrator.js";
import { buildDeliverablesFacts } from "../src/loop/termination.js";
import { EXEC_TOOL_NAME } from "../src/loop/exec-writes.js";
import { EVENT_TIER_FACT, eventTierOf } from "../src/loop/event-tiers.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { makeTmp } from "./helpers/tmp.js";

const BLIND_EVENT = "deliverable_blind";

const toolUse = (id, name, input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const text = (value) => ({ content: [{ type: "text", text: value }], stopReason: "end_turn" });

/** 真跑一遍命令：让「文件真的落到磁盘」成为磁盘事实。 */
const shellTool = (cwd) => async (call) => {
  execFileSync("/bin/sh", ["-c", call.input.command], { cwd, stdio: "ignore" });
  return "ok";
};

/**
 * 跑一个 run，把闸门拿到的 facts（经一条捕获判据）、全部事件与终局交回来。
 * @param {object} options
 * @param {string[]} [options.commands] 每轮一条 exec 命令（自动补一条收尾正文轮）
 * @param {string} [options.cwd]
 * @param {string} [options.runId] 宿主侧标识：传了才该在事件里看到 `runId`
 * @param {boolean} [options.withDeliverables] 默认 true：加一条捕获判据；false ⇒ 完全不声明判据
 * @param {any[]} [options.script] 直接给脚本（给了就不再用 commands）
 */
async function runBlindRun(options) {
  const dir = options.cwd ?? await makeTmp("erix-deliverable-blind-");
  /** @type {any[]} */
  const payloads = [];
  /** @type {any[]} */
  const events = [];
  const script = options.script ?? [
    ...options.commands.map((command, index) => toolUse(`x${index + 1}`, EXEC_TOOL_NAME, { command })),
    text("done"),
  ];
  /** @type {Record<string, any>} */
  const opts = {
    provider: createFakeProvider(script),
    store: createMemoryTranscriptStore(),
    executeTool: shellTool(dir),
    config: {
      input: { initialUserMessage: "write the files", wrapup: false },
      run: {
        cwd: dir,
        maxRounds: script.length + 3,
        completion: false,
        reflection: false,
        ...(options.runId ? { runId: options.runId } : {}),
      },
    },
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  };
  if (options.withDeliverables !== false) {
    opts.deliverables = [{ name: "cap", check: async (facts) => { payloads.push(facts); return { ok: true }; } }];
  }
  const result = await runToolLoop(/** @type {any} */ (opts));
  return {
    dir,
    payloads,
    events,
    blindEvents: events.filter((event) => event.type === BLIND_EVENT),
    result,
  };
}

// ── ① 盲区 run：恰好一条事件 + 载荷点名数字 ────────────────────────────────────────────
test("#881 ① 盲区 run ⇒ 恰好一条 deliverable_blind，载荷点名 execWriteCount / execWriteUnresolvedCount", async () => {
  const { dir, payloads, blindEvents } = await runBlindRun({
    commands: [
      "printf x > known.txt",
      'echo hi > "$OUT"',
      'echo hi > "$OTHER"',
    ],
  });
  assert.equal(readFileSync(join(dir, "known.txt"), "utf8"), "x", "known.txt 真在盘上（磁盘事实）");
  // 现场：1 条可解析 + 2 条解析不出 ⇒ 台账非空（粗旗闭）、细旗举。
  const facts = payloads[0];
  assert.equal(facts.execWriteCount, 3, `三条命令都有写形态：${JSON.stringify(facts.execWriteCount)}`);
  assert.equal(facts.execWriteUnresolvedCount, 2, "两条未解析 ⇒ 计数面必须数到 2");
  assert.equal(facts.fileWritesBlindToExec, true);
  assert.equal("fileWritesBlind" in facts, false, "台账里有可解析的条目 ⇒ 粗旗闭");

  assert.equal(blindEvents.length, 1, `盲区 run 必须恰好一条事件，实测 ${JSON.stringify(blindEvents)}`);
  assert.deepEqual(
    { ...blindEvents[0], round: 0 },
    { type: BLIND_EVENT, round: 0, execWriteCount: 3, execWriteUnresolvedCount: 2 },
    `载荷形状：数字键只写有值的，宿主没传 runId ⇒ 不许带 runId 键，实测 ${JSON.stringify(blindEvents[0])}`,
  );
  assert.equal("runId" in blindEvents[0], false, "引擎不自编标识");
});

test("#881 ①b 宿主传了 runId ⇒ 事件带同一个 runId；粗旗独立的 run 也发一条（不带计数键）", async () => {
  const withRunId = await runBlindRun({ commands: ['echo hi > "$OUT"'], runId: "deliverable-blind-runid" });
  assert.equal(withRunId.blindEvents.length, 1);
  assert.equal(withRunId.blindEvents[0].runId, "deliverable-blind-runid");
  assert.equal(withRunId.blindEvents[0].execWriteCount, 1);
  assert.equal(withRunId.blindEvents[0].execWriteUnresolvedCount, 1);

  const coarseOnly = await runBlindRun({ commands: ["ls -la", "echo hi"] });
  assert.equal(coarseOnly.blindEvents.length, 1, "只读 exec + 空台账 ⇒ 粗旗 ⇒ 发一条");
  assert.equal("execWriteCount" in coarseOnly.blindEvents[0], false, "事件只带 runId/计数，不带 fileWritesBlind 键");
  assert.equal("execWriteUnresolvedCount" in coarseOnly.blindEvents[0], false);
});

// ── ② 正常 run：零事件（不许把每个 run 刷成噪音）─────────────────────────────────────
test("#881 ②a 正常写文件（exec 目标全部解析出来）⇒ 零事件", async () => {
  const { dir, blindEvents } = await runBlindRun({
    commands: ["printf a > a.txt", "printf b > b.txt", "cat a.txt > c.txt"],
  });
  assert.equal(readFileSync(join(dir, "c.txt"), "utf8"), "a", "exec 重定向的目标真存在");
  assert.deepEqual(blindEvents, [], "每条 exec 的目标都解析得出来 ⇒ 无盲区、无事件");
});

test("#881 ②b 只有写工具、一条 exec 都没有 ⇒ 零事件", async () => {
  const dir = await makeTmp("erix-deliverable-blind-wt-");
  writeFileSync(join(dir, "a.txt"), "a");
  const { blindEvents } = await runBlindRun({
    cwd: dir,
    script: [toolUse("w1", "writeFile", { path: join(dir, "b.txt"), content: "b" }), text("done")],
  });
  assert.deepEqual(blindEvents, []);
});

test("#881 ④ one-shot 真咬：多条盲区 exec 也只发一条", async () => {
  const { dir, payloads, blindEvents } = await runBlindRun({
    commands: ['echo x > "$A"', 'echo y > "$B"', 'echo z > "$C"'],
  });
  assert.equal(payloads[0].execWriteUnresolvedCount, 3, "三条命令都有未解析");
  assert.equal(blindEvents.length, 1, `一个 run 只发一条，实测 ${blindEvents.length}`);
});

test("#881 ⑤ 只读 exec（ls）⇒ 粗旗 fileWritesBlind ⇒ 发一条不带计数键的事件", async () => {
  const { blindEvents } = await runBlindRun({ script: [toolUse("x1", EXEC_TOOL_NAME, { command: "ls -la" }), text("done")] });
  assert.equal(blindEvents.length, 1, "有 exec + 空台账 = 判不了");
  assert.equal("execWriteUnresolvedCount" in blindEvents[0], false, "只读 exec 无未解析计数");
});

test("#881 ⑥ 空集：模型不写也不 exec ⇒ 静默通过、零事件", async () => {
  const { blindEvents, payloads } = await runBlindRun({ script: [text("done")] });
  assert.deepEqual(blindEvents, []);
  assert.equal("fileWritesBlind" in payloads[0], false);
});

test("#881 ⑦ 未声明 deliverables 但事实有盲区键 ⇒ 事件照发（闸门判据缺席前分级）", async () => {
  const { blindEvents } = await runBlindRun({
    commands: ["printf x > known.txt", 'echo hi > "$OUT"', 'echo hi > "$OTHER"'],
    withDeliverables: false,
  });
  assert.equal(blindEvents.length, 1, "盲区分级在判据缺席时仍跑 ⇒ 一条事件");
  assert.equal(blindEvents[0].execWriteUnresolvedCount, 2);
});

// ── ⑧ 纯度与分级 ─────────────────────────────────────────────────────────────────────
test("#881 ⑧a buildDeliverablesFacts 是纯构造器：连调两次、不发事件", () => {
  const base = () => ({
    toolStats: new Map([[EXEC_TOOL_NAME, { calls: 1, failures: 0 }]]),
    execWriteCount: 3,
    execWriteUnresolvedCount: 2,
    fileWrites: [],
    rounds: 4,
  });
  const one = buildDeliverablesFacts(base());
  const two = buildDeliverablesFacts(base());
  assert.equal(one.execWriteCount, 3);
  assert.equal(two.execWriteUnresolvedCount, 2);
  assert.equal(one.fileWritesBlindToExec, true);
  assert.deepEqual(JSON.parse(JSON.stringify(one)), JSON.parse(JSON.stringify(two)), "两次输出逐字相等");
  assert.equal(eventTierOf(BLIND_EVENT), EVENT_TIER_FACT, "盲区事件必须是 fact 级");
});

test("#881 ⑧b 盲区三键与未声明判据无关：无 deliverables 也照样算出来", () => {
  const facts = buildDeliverablesFacts({ execWriteCount: 5, execWriteUnresolvedCount: 4, rounds: 1 });
  assert.equal(facts.execWriteCount, 5);
  assert.equal(facts.execWriteUnresolvedCount, 4);
  assert.equal(facts.fileWritesBlindToExec, true);
});
