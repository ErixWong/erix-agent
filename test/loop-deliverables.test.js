// issue #386 切片 2（前置 #388）：`fileWrites` 原始写路径台账 + 宿主交付物判据 `deliverables`。
// issue #1338：final guard 已撤——`deliverables` 现在是引擎侧**独立终局闸门**，不再绑在 guard 上。
//   · R0（#388）：`fileWrites[].path` 是 `tool_use.input[pathKey]` 的**原始值**（逐字，可 stat），
//     与 `filesWritten[].path`（40 码点摘要）分工不同。
//   · R4：闸门真值表 + fail-closed + 反向证 + 校验。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";

import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { buildDeliverablesFacts, FILE_LEDGER_LIMIT } from "../src/loop/termination.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";

const toolUse = (id, name, input) => ({
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
});
const wrapup = (object) => ({
  content: [{ type: "text", text: JSON.stringify(object) }],
  stopReason: "end_turn",
});

/** 真写盘：`executeTool` 把 `writeFile` 的 input 落到磁盘（否则「文件存在」不是磁盘事实）。 */
const diskWriteTool = async (call) => {
  mkdirSync(dirname(call.input.path), { recursive: true });
  writeFileSync(call.input.path, call.input.content ?? "");
  return "ok";
};

/** 捕获 facts 的判据（恒过）；`sink.facts` 拿到引擎事实。 */
const captureCheck = (sink) => ({
  name: "capture",
  check: async (facts) => { sink.facts = facts; return { ok: true }; },
});
/** 只看磁盘文件在不在的判据（不读自报文本）。 */
const fileMustExistCheck = (path) => ({
  name: `exists:${path}`,
  check: async (facts) => ((facts.fileWrites ?? []).some((w) => w.path === path && existsSync(path))
    ? { ok: true }
    : { ok: false, detail: `声明要写 ${path}，但台账里没有 / 磁盘上不存在` }),
});

/** 跑一次并收集事件；返回 `{ events, result }`（result 直读 verification/metrics/termination）。 */
async function collect(opts) {
  const events = [];
  const result = await runDirect({ ...opts, onEvent: (event) => events.push(event) });
  return { events, result };
}

// ── R0（issue #388）：原始写路径逐字正确 ──────────────────────────────────────────
test("#388 fileWrites[].path 是 input 原值（>40 码点长路径逐字相等），filesWritten 仍是 40 码点摘要", async () => {
  const dir = await makeTmp("erix-deliverables-fw-");
  const deep = `${dir}/nested/deep/artifact-with-a-very-long-name.txt`;
  assert.ok(Array.from(deep).length > 40, `测试路径不够长（${Array.from(deep).length} 码点）`);

  const sink = {};
  const result = await runDirect({
    provider: createFakeProvider([
      toolUse("w1", "writeFile", { path: deep, content: "42" }),
      wrapup({ done: true, summary: "已写入", output: "done" }),
    ]),
    initialUserMessage: `把 42 写进 ${deep}`,
    cwd: dir,
    maxRounds: 4,
    executeTool: diskWriteTool,
    deliverables: [captureCheck(sink)],
  });
  const facts = sink.facts;

  assert.equal(existsSync(deep), true, "真写工具没落到磁盘上（判据就是磁盘事实）");
  assert.deepEqual(facts.fileWrites, [{ path: deep, round: 1, tool: "writeFile" }],
    `fileWrites[].path 必须逐字等于 input 原值（实测 ${JSON.stringify(facts.fileWrites)}）`);
  assert.equal(facts.filesWritten.length, 1);
  assert.notEqual(facts.filesWritten[0].path, deep, "filesWritten 不该再是原值（它就是 40 码点摘要）");
  assert.equal(Array.from(facts.filesWritten[0].path).length, 40,
    `filesWritten[].path 应仍是 40 码点摘要，实测 ${facts.filesWritten[0].path}`);
  assert.ok(deep.startsWith(facts.filesWritten[0].path), "摘要必须是原值的前缀");
  assert.equal("fileWritesTruncated" in facts, false);
  assert.equal("filesWrittenTruncated" in facts, false);
  assert.equal(result.verification.status, "verified");
});

test("#388 fileWrites 与 filesWritten 共用同一个上限常量，超限只留最后 N 条并带 fileWritesTruncated", () => {
  assert.equal(FILE_LEDGER_LIMIT, 50);
  const many = Array.from({ length: FILE_LEDGER_LIMIT + 10 }, (_unused, index) => ({
    path: `f-${index + 1}.txt`,
    round: index + 1,
    tool: "writeFile",
  }));
  const payload = buildDeliverablesFacts({ fileWrites: many });
  assert.equal(payload.fileWrites.length, FILE_LEDGER_LIMIT);
  assert.equal(payload.fileWrites[0].path, "f-11.txt", "留下的必须是**最后** N 条（= 最新）");
  assert.equal(payload.fileWrites.at(-1).path, `f-${FILE_LEDGER_LIMIT + 10}.txt`);
  assert.equal(payload.fileWritesTruncated, true);

  const exactly = buildDeliverablesFacts({ fileWrites: many.slice(10) });
  assert.equal(exactly.fileWrites.length, FILE_LEDGER_LIMIT);
  assert.equal("fileWritesTruncated" in exactly, false, "恰好 N 条不该出现截断标记");

  const none = buildDeliverablesFacts({});
  assert.equal("fileWrites" in none, false);
});

test("#388 buildDeliverablesFacts 只从 ctx.fileWrites 取原值台账，exec 形态盲区置 fileWritesBlindToExec", () => {
  // 非写工具不进 fileWrites 是引擎侧的 push 纪律；本函数只负责搬运 ctx 的字段。
  const facts = buildDeliverablesFacts({
    fileWrites: [{ path: "a.md", round: 1, tool: "writeFile" }],
  });
  assert.deepEqual(facts.fileWrites, [{ path: "a.md", round: 1, tool: "writeFile" }]);
  const empty = buildDeliverablesFacts({ fileWrites: [] });
  assert.deepEqual(empty.fileWrites, [], "空台账写为空数组（undefined 才不写键）");
  // exec 写形态未解析 ⇒ 盲区旗。
  const blind = buildDeliverablesFacts({ execWriteCount: 3, execWriteUnresolvedCount: 2 });
  assert.equal(blind.execWriteCount, 3);
  assert.equal(blind.execWriteUnresolvedCount, 2);
  assert.equal(blind.fileWritesBlindToExec, true);
});

// ── R4：交付物闸门的真值表逐格（#386 切片 2 / #1338 独立闸门）────────────────────
test("#386-2 R4-1 未声明 deliverables：verification=skipped/no_checks，metrics 只有三计数，无 deliverables 事件", async () => {
  const dir = await makeTmp("erix-deliverables-none-");
  const { events, result } = await collect({
    provider: createFakeProvider([wrapup({ done: true, summary: "done", output: "ok" })]),
    initialUserMessage: "不用写文件",
    cwd: dir,
    maxRounds: 3,
    executeTool: async () => "ok",
  });
  assert.deepEqual(result.verification, { status: "skipped", reason: "no_checks", metrics: {} });
  // issue #1338（验收第 3 条）：未声明判据 ⇒ 闸门没跑 ⇒ `metrics` 是空对象（guard 时代那三个
  // 永远 0 的残留位已删）。
  assert.deepEqual(result.verification.metrics, {});
  assert.equal(events.some((e) => e.type === "deliverables"), false, "未声明判据不许发 deliverables 事件");
  assert.equal(events.some((e) => e.type === "final_guard"), false);
});

test("#386-2 R4-2 声明的判据全过 ⇒ verified，deliverables_checked/failed 计数正确", async () => {
  const dir = await makeTmp("erix-deliverables-pass-");
  const target = `${dir}/report.md`;
  const sink = {};
  const { events, result } = await collect({
    provider: createFakeProvider([
      toolUse("w1", "writeFile", { path: target, content: "正文\n" }),
      wrapup({ done: true, summary: "已交付", output: "正文" }),
    ]),
    initialUserMessage: "写一个 report.md",
    cwd: dir,
    maxRounds: 4,
    executeTool: diskWriteTool,
    deliverables: [captureCheck(sink)],
  });
  assert.equal(result.verification.status, "verified");
  for (const key of ["cwd", "fileWrites", "filesWritten"]) {
    assert.ok(key in sink.facts, `判据事实里缺 ${key}`);
  }
  const outcome = result.verification.metrics;
  assert.equal(outcome.deliverables_checked, 1);
  assert.equal(outcome.deliverables_failed, 0);
  // issue #1338：三态计数已从 metrics 删除（「过了」就是 `status: "verified"`，不留第二把尺）。
  assert.equal("verified" in outcome, false, "metrics 里不许再出现 guard 时代的 verified 计数");
  const ev = events.filter((e) => e.type === "deliverables");
  assert.equal(ev.length, 1, "每次终局核一遍");
  assert.equal(ev[0].action, "verified");
});

test("#386-2 R4-3 判据失败 ⇒ unverified:deliverables_failed（机器证据 = 唯一验收事实）", async () => {
  const dir = await makeTmp("erix-deliverables-block-");
  const { events, result } = await collect({
    provider: createFakeProvider([wrapup({ done: true, summary: "自说自话", output: "我写好了" })]),
    initialUserMessage: "写 report.md",
    cwd: dir,
    maxRounds: 3,
    executeTool: async () => "ok",
    deliverables: [captureCheck({}), fileMustExistCheck(`${dir}/report.md`)],
  });
  const verification = result.verification;
  assert.equal(verification.status, "unverified", "判据没过 ⇒ 不许盖 verified");
  assert.equal(verification.reason, "deliverables_failed");
  assert.equal(verification.metrics.deliverables_checked, 2);
  assert.equal(verification.metrics.deliverables_failed, 1);
  // issue #1338：旧的两个状态计数已删——状态只住在 `verification.status` 里。
  assert.equal("verified" in verification.metrics, false);
  assert.equal("unverified" in verification.metrics, false);
  const ev = events.filter((e) => e.type === "deliverables")[0];
  assert.equal(ev.action, "unverified", "事件里也留机器结论");
  assert.equal(ev.deliverables_failed, 1);
});

test("#386-2 R4-4 判据失败（无磁盘文件）⇒ unverified，绝不假报 verified（补齐轮由 #435/#436 专测）", async () => {
  const dir = await makeTmp("erix-deliverables-backfill-");
  const target = `${dir}/report.md`;
  const { events, result } = await collect({
    provider: createFakeProvider([
      wrapup({ done: true, summary: "算完了但没落盘", output: "答案是 42" }),
    ]),
    initialUserMessage: "把答案写进 report.md",
    cwd: dir,
    maxRounds: 6,
    executeTool: diskWriteTool,
    deliverables: [fileMustExistCheck(target)],
  });
  assert.equal(result.verification.status, "unverified", "磁盘没文件 ⇒ unverified");
  assert.equal(result.verification.reason, "deliverables_failed");
  assert.equal(events.filter((e) => e.type === "deliverables").length, 1, "闸门跑一次");
});

test("#386-2 R4-5a check 抛异常 ⇒ 闸门判未过（fail-closed），且绝不出现 verified", async () => {
  const dir = await makeTmp("erix-deliverables-throw-");
  const { result } = await collect({
    provider: createFakeProvider([wrapup({ done: true, summary: "done", output: "ok" })]),
    initialUserMessage: "x", cwd: dir, maxRounds: 3,
    executeTool: async () => "ok",
    deliverables: [{ name: "boom", check: async () => { throw new Error("宿主判据炸了"); } }],
  });
  assert.equal(result.verification.status, "unverified");
  // issue #1338：不再看 `metrics.unverified`（那个计数已删）；抛错的判据就是「那条没过」。
  assert.equal("unverified" in result.verification.metrics, false);
});

test("#386-2 R4-5b check 超时 ⇒ 闸门判未过（复用 deliverablesTimeoutMs），且绝不出现 verified", async () => {
  const dir = await makeTmp("erix-deliverables-timeout-");
  const { result } = await collect({
    provider: createFakeProvider([wrapup({ done: true, summary: "done", output: "ok" })]),
    initialUserMessage: "x", cwd: dir, maxRounds: 3,
    executeTool: async () => "ok",
    config: { guard: { deliverablesTimeoutMs: 20 } },
    deliverables: [{ name: "slow", check: () => new Promise((resolve) => { setTimeout(() => resolve({ ok: true }), 200); }) }],
  });
  assert.equal(result.verification.status, "unverified");
  assert.equal(result.verification.metrics.deliverables_failed, 1);
});

test("#386-2 R4-6 判据返回非法值（字符串 / 缺 ok 的对象）⇒ 闸门判未过，不许当通过", async () => {
  const dir = await makeTmp("erix-deliverables-invalid-");
  for (const bad of ["yes", { reason: "没说 ok" }, 1, null]) {
    const { result } = await collect({
      provider: createFakeProvider([wrapup({ done: true, summary: "done", output: "ok" })]),
      initialUserMessage: "x", cwd: dir, maxRounds: 3,
      executeTool: async () => "ok",
      deliverables: [{ name: "bad", check: async () => bad }],
    });
    assert.notEqual(result.verification.status, "verified",
      `非法返回值 ${JSON.stringify(bad)} 不得判通过`);
  }
});

test("#386-2 R4-7 判据超时会拉齐到 unverified（deliverablesTimeoutMs 默认 30s）", async () => {
  const dir = await makeTmp("erix-deliverables-cap-");
  const { result } = await collect({
    provider: createFakeProvider(Array.from({ length: 40 }, (_u, i) => toolUse(`w${i}`, "exec", { command: "ls" }))),
    tools: [{ name: "exec", description: "", input_schema: {}, executeTool: async () => "x" }],
    executeTool: async () => "x",
    initialUserMessage: "loop", cwd: dir, maxRounds: 2,
    deliverables: [fileMustExistCheck(`${dir}/report.md`)],
  });
  assert.equal(result.verification.status, "unverified");
  assert.equal(result.verification.reason, "deliverables_failed");
});

test("#386-2 R4-8 deliverables 的校验：超 20 条 / name 重复 / name 空 / 形状不对 ⇒ TypeError", async () => {
  const bad = (deliverables) => runToolLoop({ provider: {}, deliverables });
  await assert.rejects(() => bad(Array.from({ length: 21 }, (_u, i) => ({ name: `c${i}`, check: async () => ({ ok: true }) }))), TypeError, "超 20 条");
  await assert.rejects(() => bad([{ name: "a", check: async () => ({ ok: true }) }, { name: "a", check: async () => ({ ok: true }) }]), TypeError, "name 重复");
  await assert.rejects(() => bad([{ name: "", check: async () => ({ ok: true }) }]), TypeError, "name 空");
  await assert.rejects(() => bad([{ name: "a" }]), TypeError, "缺 check");
  await assert.rejects(() => bad([null]), TypeError, "非对象");
});
