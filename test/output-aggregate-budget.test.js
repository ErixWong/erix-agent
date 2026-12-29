// issue #32 #2：单轮聚合输出预算（增量准入，checkpoint 兼容）
//
// 覆盖：聚合临界值（含 framing / stub 开销）、CJK+emoji 超限只留桩、逐条与聚合两条闸门
// 独立、全 stub 化终止态（不死循环）、resume 一致性、opt-out（outputHygiene:false /
// 无窗口预算）、intercept 不计入、
// 失败结果保留 is_error + 错误片段、下一轮请求看到的是替换后 stub。
//
// issue #1266（D2 / P9 拍板）：被聚合 stub 掉的全文**不再落盘**（轮记录的全文归档键已删）。
// 旧的「归档里能读到原文」那一类断言已改成钉新语义：① 没有任何记录带那个键；
// ② 被 stub 掉的原文在整本账本（`loadRawRows`）里查不到。
import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFileTranscriptStore } from "../src/store/file.js";
import { estimateTokens } from "../src/tokens.js";
import { makeTmp } from "./helpers/tmp.js";
import {
  AGGREGATE_FRAMING_TOKENS,
  computeAggregateBudgetTokens,
  estimateInlineCost,
} from "../src/loop/aggregate-budget.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { AGGREGATE_STUB_BUDGET_PREFIX } from "../src/loop/aggregate-budget.js";

// clamp(floor(0.30 × 53337), 16000, 200000) = 16001（刚好不被下限夹到）
const BUDGET_BASE = 53337;
const AGGREGATE_BUDGET = computeAggregateBudgetTokens(BUDGET_BASE);
const BIG_LIMIT = { limit: 100000 }; // 关掉逐条阈值，只考察聚合层

const AGGREGATE_STUB = /本轮工具输出已超单轮聚合预算/u;

/**
 * 生成 estimateTokens() 恰好等于 target 的字符串（CJK 打底省字节 + ASCII 微调），
 * 语义上等价于 `prefix + <filler> + suffix`。
 */
function textWithTokens(target, { prefix = "", suffix = "" } = {}) {
  for (let extra = 0; extra <= 12; extra += 1) {
    const fixedTokens = estimateTokens(`${prefix}${suffix}`);
    const cjkCount = Math.max(0, Math.floor((target - fixedTokens) / 1.725) - extra);
    const head = `${prefix}${"中".repeat(cjkCount)}`;
    const baseTokens = estimateTokens(`${head}${suffix}`);
    if (baseTokens > target) continue;
    let low = 0;
    let high = (target - baseTokens) * 4 + 8;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (estimateTokens(`${head}${"x".repeat(middle)}${suffix}`) >= target) high = middle;
      else low = middle + 1;
    }
    const candidate = `${head}${"x".repeat(low)}${suffix}`;
    if (estimateTokens(candidate) === target) return candidate;
  }
  return null;
}

function textOrFail(target, options) {
  const text = textWithTokens(target, options);
  assert.ok(text, `no text with exactly ${target} estimated tokens`);
  return text;
}

function toolResponseCalls(ids) {
  return {
    content: ids.map((id) => ({ type: "tool_use", id, name: `tool-${id}`, input: {} })),
    stopReason: "tool_use",
  };
}

const DONE = { content: [{ type: "text", text: "done" }], stopReason: "end_turn" };

async function runRound({
  runId,
  outputs = [],
  budgetTokens = BUDGET_BASE,
  outputHygiene = BIG_LIMIT,
  store = createMemoryTranscriptStore(),
  runConfig = {},
  extra = {},
  responses,
  abortOnId,
  controller,
}) {
  const provider = createFakeProvider(responses ?? [
    toolResponseCalls(outputs.map((_output, index) => `c${index + 1}`)),
    DONE,
  ]);
  let sequential = 0;
  const events = [];
  const result = await runDirect({
    provider,
    initialUserMessage: "run tools",
    executeTool: async ({ id }) => {
      const matched = /^c(\d+)$/u.exec(String(id));
      const output = matched
        ? outputs[Number(matched[1]) - 1]
        : outputs[sequential];
      sequential += 1;
      if (abortOnId !== undefined && id === abortOnId) controller.abort();
      return output;
    },
    store,
    runId,
    ...(() => {
      const config = {
        ...(budgetTokens === undefined || budgetTokens === null
          ? {}
          : { folding: { context: { budgetTokens } } }),
        ...runConfig,
      };
      return Object.keys(config).length === 0 ? {} : { config };
    })(),
    ...(outputHygiene === undefined ? {} : { outputHygiene }),
    ...(controller === undefined ? {} : { signal: controller.signal }),
    completion: false,
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
    ...extra,
  });
  return { result, events, store, provider };
}

function toolResultContents(messages) {
  const map = new Map();
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === "tool_result") map.set(block.tool_use_id, String(block.content));
    }
  }
  return map;
}

function toolResultBlocks(messages) {
  return messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => block?.type === "tool_result");
}

function aggregateEvents(events) {
  return events.filter((event) => event.type === "tool_output_aggregate");
}

/** 已删的全文归档通道键（引擎不写、也没人读）。 */
const RETIRED_ARCHIVE_KEY = "toolOutputs";

function rowsCarryingArchiveKey(rows) {
  return rows
    .filter((row) => row?.[RETIRED_ARCHIVE_KEY] !== undefined)
    .map((row) => row?.round);
}

/** 钉住「折叠视图与原始行两个通道里都没有已删的全文归档键」。 */
async function assertArchiveChannelGone(store, runId, label) {
  for (const [channel, rows] of [
    ["load", await store.load(runId)],
    ["loadRawRows", await store.loadRawRows(runId)],
  ]) {
    assert.deepEqual(rowsCarryingArchiveKey(rows), [],
      `${label}：${channel} 里仍有带已删键 ${RETIRED_ARCHIVE_KEY} 的记录`);
  }
}

/** 整本原始账本的字节里能不能找到这一段原文（全文不保留的反向证）。 */
async function ledgerContains(store, runId, needle) {
  const rows = await store.loadRawRows(runId);
  return rows.some((row) => JSON.stringify(row).includes(needle));
}

test("computeAggregateBudgetTokens: 0.30x base with clamp(16000, 200000); undefined without a base", () => {
  assert.equal(computeAggregateBudgetTokens(undefined), undefined);
  assert.equal(computeAggregateBudgetTokens(0), undefined);
  assert.equal(computeAggregateBudgetTokens(-5), undefined);
  assert.equal(computeAggregateBudgetTokens(1.5), undefined);
  assert.equal(computeAggregateBudgetTokens(53333), 16000, "下限夹取");
  assert.equal(computeAggregateBudgetTokens(53337), 16001);
  assert.equal(computeAggregateBudgetTokens(100000), 30000);
  assert.equal(computeAggregateBudgetTokens(700000), 200000, "上限夹取：0.30 × 700000 = 210000");
  assert.equal(computeAggregateBudgetTokens(1000000), 200000);
});

test("aggregate budget boundary: -1 / equal / +1 token, framing counted (issue #32 #2)", async (t) => {
  const first = "HEAD-FIRST-CONTEXT";
  const firstTokens = estimateTokens(first);
  const firstCost = estimateInlineCost(first);
  assert.equal(firstCost, firstTokens + AGGREGATE_FRAMING_TOKENS, "framing 计入成本口径");

  const cases = [
    {
      name: "one token under → both inline",
      target: AGGREGATE_BUDGET - firstCost - AGGREGATE_FRAMING_TOKENS - 1,
      stubbed: false,
    },
    {
      name: "exactly equal → both inline",
      target: AGGREGATE_BUDGET - firstCost - AGGREGATE_FRAMING_TOKENS,
      stubbed: false,
    },
    {
      name: "one token over → second archived + stub",
      target: AGGREGATE_BUDGET - firstCost - AGGREGATE_FRAMING_TOKENS + 1,
      stubbed: true,
    },
    {
      name: "raw token sum equals budget but framing pushes over → second archived",
      target: AGGREGATE_BUDGET - firstTokens,
      stubbed: true,
    },
  ];
  for (const [index, boundary] of cases.entries()) {
    await t.test(boundary.name, async () => {
      const second = textOrFail(boundary.target);
      const runId = `agg-boundary-${index}`;
      const { result, events, store } = await runRound({
        runId,
        outputs: [first, second],
      });
      const contents = toolResultContents(result.messages);
      assert.equal(AGGREGATE_STUB.test(contents.get("c1")), false, "第一条在内，不变");
      assert.equal(AGGREGATE_STUB.test(contents.get("c2")), boundary.stubbed);
      await assertArchiveChannelGone(store, runId, boundary.name);
      if (boundary.stubbed) {
        // 新语义（issue #1266）：被聚合 stub 掉的那一份**全文无处可取**——
        // 旧世界这里断言「归档里就是原文」，现在断言原文在整本账本里查不到。
        assert.equal(await ledgerContains(store, runId, second), false,
          "全文不保留：被 stub 掉的原文不许出现在账本任何一行里");
        assert.deepEqual(
          aggregateEvents(events).map((event) => [event.action, event.reason]),
          [["archived", "aggregate_budget"]],
        );
      } else {
        assert.deepEqual(aggregateEvents(events), []);
      }
    });
  }
});

test("stub overhead is counted against the round budget", async () => {
  const perResult = 5500;
  const outputs = [0, 1, 2].map(() => textOrFail(perResult));
  const runId = "agg-stub-overhead";
  const { result, events, store } = await runRound({ runId, outputs });
  const contents = toolResultContents(result.messages);
  assert.equal(AGGREGATE_STUB.test(String(contents.get("c1"))), false);
  assert.equal(AGGREGATE_STUB.test(String(contents.get("c2"))), false);
  assert.equal(AGGREGATE_STUB.test(String(contents.get("c3"))), true);
  await assertArchiveChannelGone(store, runId, "stub 开销");
  const decided = aggregateEvents(events);
  assert.deepEqual(decided.map((event) => event.toolUseId), ["c3"]);
  // 第 3 条判定时，前两条仍是原文本、第 3 条的 stub 尚未产生 → inlineTokens = 前两条之和
  assert.equal(
    decided[0].inlineTokens,
    estimateInlineCost(outputs[0]) + estimateInlineCost(outputs[1]),
  );
  assert.equal(decided[0].budgetTokens, AGGREGATE_BUDGET);
  assert.ok(estimateInlineCost(contents.get("c3")) > 0, "stub 本身也计入（下一轮判定会看到）");
});

test("CJK + emoji oversized output: only the stub is kept, the tail is gone (#1266)", async () => {
  const marker = "尾部锚点🀄️🙂UNIQUE_TAIL";
  const huge = textOrFail(20000, { suffix: marker });
  const runId = "agg-cjk";
  const { result, store } = await runRound({ runId, outputs: ["small-head", huge] });
  const contents = toolResultContents(result.messages);
  assert.match(String(contents.get("c2")), AGGREGATE_STUB, "超聚合预算 ⇒ 上下文里是桩");
  // 旧世界这一格断言「归档文本 == 原文（含 CJK/emoji）」；现在全文不再保留，
  // 所以钉的是：那个 CJK+emoji 尾部锚点在整本账本里一次都不出现。
  await assertArchiveChannelGone(store, runId, "CJK 超限");
  assert.equal(await ledgerContains(store, runId, marker), false,
    "全文不保留：CJK/emoji 尾部锚点不许在账本里出现");
});

test("file store: only the stub reaches disk, no full text in the ledger (#1266)", async () => {
  const dir = await makeTmp("erix-agg-file-");
  try {
    const store = createFileTranscriptStore({ dir });
    const marker = "文件通道尾部锚点🔎";
    const huge = textOrFail(20000, { suffix: marker });
    await runRound({ runId: "agg-file", outputs: ["small-head", huge], store });
    // 全文不保留：.jsonl 里只能看到桩，看不到被 stub 掉的尾部（旧世界在这里比对归档原文）。
    assert.equal(await ledgerContains(store, "agg-file", "本轮工具输出已超单轮聚合预算"), true,
      "桩本身必须随结果行落盘");
    assert.equal(await ledgerContains(store, "agg-file", marker), false,
      "全文不保留：.jsonl 里不许出现被 stub 掉的尾部");
    await assertArchiveChannelGone(store, "agg-file", "文件通道");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("per-result limit and aggregate budget are independent (no double replacement)", async () => {
  const huge = textOrFail(20000);
  const runId = "agg-independent";
  const { result, events, store } = await runRound({
    runId,
    outputs: [huge, huge],
    outputHygiene: { limit: 4096 },
  });
  const contents = toolResultContents(result.messages);
  for (const id of ["c1", "c2"]) {
    assert.match(String(contents.get(id)), /完整输出不再保留/u, `${id} 由逐条闸门处理`);
    assert.doesNotMatch(String(contents.get(id)), AGGREGATE_STUB, "聚合层不二次替换");
  }
  // 旧世界这一格数「每条只归档一次」；现在没有归档通道 ⇒ 钉「每条只桩一次、
  // 且没有任何记录带已删的全文键」。
  for (const id of ["c1", "c2"]) {
    assert.equal(String(contents.get(id)).match(/完整输出不再保留/gu).length, 1,
      `${id} 只能被桩化一次`);
  }
  await assertArchiveChannelGone(store, runId, "两条闸门独立");
  assert.deepEqual(aggregateEvents(events), []);
});

test("termination: an all-stub round stops shrinking (no repeated replacement)", async () => {
  // 逐条阈值（60000 字符 ≈ 19700 token）比聚合预算（16001）更宽 → 单条 stub 自己就超聚合预算。
  const huge = "H".repeat(70000);
  const runId = "agg-terminal";
  const { result, events, store } = await runRound({
    runId,
    outputs: [huge, huge],
    outputHygiene: { limit: 60000 },
  });
  const contents = toolResultContents(result.messages);
  for (const id of ["c1", "c2"]) {
    assert.match(String(contents.get(id)), /完整输出不再保留/u);
    assert.doesNotMatch(String(contents.get(id)), AGGREGATE_STUB);
  }
  // 旧世界数「不得重复归档/替换」；现在钉「只桩一次 + 已删键不存在」。
  for (const id of ["c1", "c2"]) {
    assert.equal(String(contents.get(id)).match(/完整输出不再保留/gu).length, 1,
      `${id} 不得被重复桩化`);
  }
  await assertArchiveChannelGone(store, runId, "全桩化终止态");
  const terminal = aggregateEvents(events);
  assert.deepEqual(
    terminal.map((event) => [event.action, event.reason]),
    [["terminated", "already_stubbed"]],
    "终止态每轮只报一次",
  );
  assert.ok(
    terminal[0].projectedTokens > terminal[0].budgetTokens,
    "终止态确实超预算",
  );
});

test("resume consistency: visible stubs after recovery match the normal path", async () => {
  // 三份输出各带一个可区分的尾部标记（`textOrFail(6000)` 不参数的话三份**逐字相同**，
  // 就无法拿其中一份去账本里搜「只有被 stub 掉的那一份不应存在」）。
  const outputs = [0, 1, 2].map((index) => textOrFail(6000, { suffix: `RESUME-TAIL-${index}` }));

  const normal = await runRound({ runId: "agg-resume-normal", outputs });
  const normalContents = toolResultContents(normal.result.messages);
  assert.equal(AGGREGATE_STUB.test(String(normalContents.get("c1"))), false);
  assert.equal(AGGREGATE_STUB.test(String(normalContents.get("c2"))), false);
  assert.equal(AGGREGATE_STUB.test(String(normalContents.get("c3"))), true);

  const store = createMemoryTranscriptStore();
  const controller = new AbortController();
  await assert.rejects(
    runRound({
      runId: "agg-resume-crash",
      outputs,
      store,
      abortOnId: "c3",
      controller,
    }),
    /abort/i,
  );

  const resumed = await runRound({
    runId: "agg-resume-crash",
    outputs,
    store,
    responses: [DONE],
    // #833：这一格比的是「续跑后的可见视图 == 正常路径的可见视图」，需要工具**真的重放**才有
    // 可比的输出 ⇒ 钉住仍受支持的 always-replay 档（默认已改成 per-tool-declaration）。
    extra: { resume: true },
    runConfig: { run: { replayPolicy: "always-replay" } },
  });
  const resumedContents = toolResultContents(resumed.result.messages);
  for (const id of ["c1", "c2", "c3"]) {
    assert.equal(
      resumedContents.get(id),
      normalContents.get(id),
      `resume 后 ${id} 的可见视图必须与正常路径一致`,
    );
  }
  const archived = await store.load("agg-resume-crash");
  // issue #1266（D2）：旧世界这一格断言「崩溃/续跑后归档仍按字节保真落盘」；现在全文
  // 不进入账本 ⇒ 正常路径与崩溃续跑路径都不得出现已删的全文键，且被 stub 掉的那一份
  // 原文（outputs[2]）在续跑后的账本里查不到。
  await assertArchiveChannelGone(store, "agg-resume-crash", "崩溃续跑");
  assert.deepEqual(rowsCarryingArchiveKey(archived), []);
  // 未被 stub 的两份仍在账本里（全文只丢在被桩化的那一份头上），被桩化的那份尾部查不到。
  assert.equal(await ledgerContains(store, "agg-resume-crash", "RESUME-TAIL-0"), true,
    "未超预算的结果全文仍在账本里");
  assert.equal(await ledgerContains(store, "agg-resume-crash", "RESUME-TAIL-2"), false,
    "全文不保留：续跑后也不得从旧全文键里回填出被桩化的那份原文");
});

test("opt-out: outputHygiene:false turns the aggregate layer off too", async () => {
  const huges = [0, 1, 2].map(() => textOrFail(9000));
  const runId = "agg-optout";
  const { result, events, store } = await runRound({
    runId,
    outputs: huges,
    outputHygiene: false,
  });
  const contents = toolResultContents(result.messages);
  huges.forEach((text, index) => {
    assert.equal(contents.get(`c${index + 1}`), text, "全文保留，无 stub");
  });
  await assertArchiveChannelGone(store, runId, "卫生关闭（聚合层也关）");
  assert.deepEqual(aggregateEvents(events), []);
});

test("opt-out: no budgetTokens (no window config) keeps the aggregate layer off", async () => {
  const huges = [0, 1, 2].map(() => textOrFail(9000));
  const runId = "agg-no-budget";
  const { result, events, store } = await runRound({
    runId,
    outputs: huges,
    budgetTokens: null,
  });
  const contents = toolResultContents(result.messages);
  huges.forEach((text, index) => {
    assert.equal(contents.get(`c${index + 1}`), text);
  });
  await assertArchiveChannelGone(store, runId, "无预算基准");
  assert.deepEqual(aggregateEvents(events), []);
});

test("intercepted control results are neither counted nor archived", async (t) => {
  const previous = process.env.ERIX_JUDGE_INTERVAL;
  process.env.ERIX_JUDGE_INTERVAL = "1";
  try {
    const judge = createFakeProvider([{
      content: [{
        type: "text",
        text: JSON.stringify({
          done: false,
          confidence: 0.9,
          reason: "方向偏了",
          evidence: "未创建产物",
        }),
      }],
      stopReason: "end_turn",
    }]);
    // 预算留给后续结果的余量 < intercept 文案自身开销
    const nearFull = textOrFail(AGGREGATE_BUDGET - 20 - AGGREGATE_FRAMING_TOKENS) + "TAIL";
    const nearFullCost = estimateInlineCost(nearFull);
    assert.ok(nearFullCost > AGGREGATE_BUDGET - 30);
    const store = createMemoryTranscriptStore();
    const events = [];
    await runDirect({
      provider: createFakeProvider([toolResponseCalls(["i1", "i2", "i3"]), DONE]),
      initialUserMessage: "task",
      executeTool: async ({ id }) => (id === "i1" ? nearFull : "SHORT"),
      store,
      runId: "agg-intercept",
      config: { folding: { context: { budgetTokens: BUDGET_BASE } } },
      outputHygiene: BIG_LIMIT,
      maxRounds: 20,
      completion: false,
      reflection: { enabled: true, roundJudge: false, judge: { provider: judge } },
      capabilities: { hooks: { onEvent: (event) => events.push(event) } },
    });
    const records = await store.load("agg-intercept");
    const contents = toolResultContents(records.flatMap((record) => record.messages));
    assert.match(String(contents.get("i2") ?? ""), /AUDIT INTERCEPT/u, "i2 被拦截未执行");
    assert.deepEqual(rowsCarryingArchiveKey(records), [],
      "intercept 结果不进归档（旧语义）/ 全文键不存在（新语义，#1266）");
    const interceptCost = estimateInlineCost(contents.get("i2"));
    assert.ok(interceptCost > 20, `intercept 文案自身有开销（${interceptCost} token）`);
    // 若把 intercept 结果计入，i3 的 projected 会超预算而被归档；实测不超 → 证明未计入
    assert.ok(nearFullCost + estimateInlineCost("SHORT") <= AGGREGATE_BUDGET);
    assert.ok(nearFullCost + interceptCost + estimateInlineCost("SHORT") > AGGREGATE_BUDGET);
    assert.deepEqual(aggregateEvents(events), []);
    assert.doesNotMatch(String(contents.get("i3")), AGGREGATE_STUB);
  } finally {
    if (previous === undefined) delete process.env.ERIX_JUDGE_INTERVAL;
    else process.env.ERIX_JUDGE_INTERVAL = previous;
  }
});

test("failed results: is_error and the key error snippet survive the stub", async () => {
  const boom = textOrFail(20000, { prefix: "执行失败：", suffix: "boom-marker-at-the-end" });
  const runId = "agg-failure";
  const events = [];
  const provider = createFakeProvider([toolResponseCalls(["f1", "f2"]), DONE]);
  const result = await runDirect({
    provider,
    initialUserMessage: "run",
    executeTool: async ({ id }) => (id === "f2" ? { content: boom, success: false } : "small-head"),
    store: createMemoryTranscriptStore(),
    runId,
    config: { folding: { context: { budgetTokens: BUDGET_BASE } } },
    outputHygiene: BIG_LIMIT,
    completion: false,
    capabilities: { hooks: { onEvent: (event) => events.push(event) } },
  });
  const failed = toolResultBlocks(result.messages)
    .find((block) => block.tool_use_id === "f2");
  assert.equal(failed.is_error, true, "stub 必须保留 is_error（judge/timeline 依赖）");
  assert.match(String(failed.content), AGGREGATE_STUB);
  assert.match(
    String(failed.content),
    /失败摘要：执行失败：中+…/u,
    "stub 必须保留关键错误片段",
  );
  assert.deepEqual(aggregateEvents(events).map((event) => [event.toolUseId, event.action]), [["f2", "archived"]]);
});

test("the next request sees the stub, not the aggregated original", async () => {
  const marker = "ORIGINAL-FULL-MARKER";
  const huge = textOrFail(20000, { suffix: marker });
  const { provider, store } = await runRound({
    runId: "agg-view",
    outputs: ["small-head", huge],
  });
  const secondRequestText = toolResultBlocks(provider.requests[1].messages)
    .map((block) => String(block.content))
    .join("\n");
  assert.match(secondRequestText, AGGREGATE_STUB);
  assert.doesNotMatch(secondRequestText, new RegExp(marker), "上下文里不保留被聚合的原文");
  // issue #1266（D2）：旧世界这一格断言「归档里仍有带原文 marker 的全文」；现在全文不保留 ⇒
  // marker 在整本账本里查不到，也没有任何记录带已删的归档键。
  assert.equal(await ledgerContains(store, "agg-view", marker), false,
    "全文不保留：被聚合 stub 掉的原文 marker 不许在账本里出现");
  await assertArchiveChannelGone(store, "agg-view", "下一轮请求视图");
});

test("round judge sees the stub (it must not misjudge the replaced original)", async () => {
  const marker = "JUDGE-ORIGINAL-MARKER";
  const huge = textOrFail(20000, { suffix: marker });
  const judge = createFakeProvider([{
    content: [{
      type: "text",
      text: JSON.stringify({
        done: true,
        confidence: 0.9,
        reason: "完成",
        evidence: "已有结论",
      }),
    }],
    stopReason: "end_turn",
  }]);
  const provider = createFakeProvider([
    toolResponseCalls(["c1", "c2"]),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  let call = 0;
  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ id }) => {
      call += 1;
      return id === "c2" ? huge : "small-head";
    },
    store: createMemoryTranscriptStore(),
    runId: "agg-judge",
    config: { folding: { context: { budgetTokens: BUDGET_BASE } } },
    outputHygiene: BIG_LIMIT,
    maxRounds: 4,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });
  assert.equal(call, 2);
  const judgePayload = JSON.stringify(judge.requests[0]);
  assert.ok(judgePayload.includes(AGGREGATE_STUB_BUDGET_PREFIX), "judge 看到的是替换后 stub");
  assert.doesNotMatch(
    judgePayload,
    new RegExp(marker),
    "judge 不得看到被聚合的原文（防误判成「已有完整证据」）",
  );
});
