// @ts-check
// issue #1311：模型传入的 `pattern` 含正则元字符时会被 `new RegExp(pattern)` 编译并**同步** `exec`。
// V8 的回溯引擎没有超时 ⇒ 灾难性回溯的模式（`(a+)+$`）让 `exec` 永不返回 = 整个进程挂死。
// 修法：两份重复的 matcher（`recall.js` 的 `compileMatcher` / `recall-runner.js` 的
// `compileSubMatcher`）合并成 `src/tools/pattern-matcher.js` 一份；子串路径保持同步；正则路径
// 走 worker 线程 + 硬超时（超时 ⇒ `terminate()` 重建，并如实回报「超时」而不是「没命中」）。
//
// 反向证（这一格必须有）：
//   · 格 3 用 `patternTimeoutMs: 200` 把用例限制在几百毫秒内——把超时机制拿掉（回到同步 exec）
//     后，同一格会**卡死**（主线程被回溯占住，连 test 级 timeout 都发不出）。
//   · 格 3b 是**可自动跑的反向证**：起一个子进程做「旧写法」（同步 exec），用 1.2s 看门狗
//     SIGKILL 它，断言它**没能在看门狗之前返回**——直接钉住「同步 exec 这条路本身会挂」这个前提。
//     （若有人把看门狗调到 60s，它会返回、该条变红 ⇒ 前提仍然被守着。）

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { createBuiltinRecallTools } from "../../src/index.js";
import {
  compilePatternMatcher,
  DEFAULT_PATTERN_TIMEOUT_MS,
  disposePatternMatcherWorker,
  MAX_PATTERN_CHARS,
} from "../../src/tools/pattern-matcher.js";
import { runRecallSubagent } from "../../src/loop/recall-runner.js";

/** 灾难性回溯夹具：`(a+)+$` 配 n 个 `a` 再加一个不匹配的 `b` ⇒ 回溯量随 n 指数增长。 */
const BOMB_PATTERN = "(a+)+$";
/** @param {number} [n] */
const bombText = (n = 28) => "a".repeat(n) + "b";

/** @param {any[]} rows @param {number} [patternTimeoutMs] */
const tool = (rows, patternTimeoutMs) =>
  createBuiltinRecallTools({
    readLedgerRows: () => rows,
    ...(patternTimeoutMs === undefined ? {} : { patternTimeoutMs }),
  });

// ─── 格 1：正常正则照旧工作（走 worker，但结果与合并前逐字一致）────────────────────

test("#1311-1 正常正则照旧：matchedBy=regex、段级 matchedBy=regex、excerpt 逐字含命中", async () => {
  const rows = [{ round: 4, messages: [{ role: "assistant", content: "alloc R42 slots and R7 cores" }] }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "R[0-9]+" } }));
  assert.equal(r.status, "found");
  assert.equal(r.matchedBy, "regex", "含元字符且合法 ⇒ 必须仍按 regex（不许退化成 substring）");
  assert.equal(r.matchCount, 1);
  assert.equal(r.segments[0].matchedBy, "regex");
  assert.ok(r.segments[0].excerpt.includes("R42"));
  assert.equal(r.patternTimedOut, false);
  assert.equal(r.patternTooLong, false);
});

// ─── 格 2：非法正则仍回落子串（既有行为不许改）───────────────────────────────────────

test("#1311-2 非法正则仍回落子串：'(' 不抛、按子串命中，且不谎报超时", async () => {
  const rows = [{ round: 1, messages: [{ role: "user", content: "call parse( with care" }] }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: "(" } }));
  assert.equal(r.status, "found");
  assert.equal(r.matchedBy, "substring", "非法正则必须回落 substring（既有口径）");
  assert.equal(r.patternTimedOut, false);
  assert.ok(r.segments[0].excerpt.includes("("));
});

// ─── 格 3：灾难性回溯在超时内返回，且结局是「超时」而不是「没命中」──────────────────

test("#1311-3 灾难性回溯 `(a+)+$` + 长输入：超时内返回、报 regex_timeout，而不是 no_match", async () => {
  const rows = [{ round: 3, messages: [{ role: "user", content: bombText(28) }] }];
  const started = Date.now();
  const r = JSON.parse(await tool(rows, 200).executeTool({ name: "recall_read", input: { pattern: BOMB_PATTERN } }));
  const elapsed = Date.now() - started;

  // 反向证：去掉超时机制 ⇒ 这一步的 `exec` 永不返回（同步占住主线程），本条永远不会绿。
  assert.notEqual(r.status, "no_match", "超时绝不能被当成「区间内确实没有匹配」（那是谎报）");
  assert.equal(r.matchedBy, "regex_timeout", "超时必须是独立结局 matchedBy=regex_timeout");
  assert.equal(r.patternTimedOut, true, "必须带 patternTimedOut:true，让调用方能程序化分辨");
  assert.equal(r.status, "truncated", "没搜完 ⇒ 结果不完整，复用既有 status `truncated`（不新增枚举）");
  assert.equal(r.truncated, true);
  assert.equal(r.matchCount, 0);
  assert.ok(String(r.message).includes("未搜完"), `message 必须说明是没搜完，实得：${r.message}`);
  // 返工（#1311 验收）：旧的 `< 3000` 太松——缺省超时 2000ms 也能过 ⇒ 锁不住「用的就是传进来的
  // 200ms」。上限 1500 < 缺省 2000 ⇒ 只能是真的用了传入值；下限 100 ⇒ 不许靠「秒返」绕上限。
  assert.ok(elapsed < 1500, `必须在传入的 200ms 预算附近返回（绝不能是缺省的 2000ms），实得 ${elapsed}ms`);
  assert.ok(elapsed >= 100, `不该在 200ms 预算到点前就返回（那说明根本没按这个预算等），实得 ${elapsed}ms`);
});

// ─── 格 3b：可自动跑的反向证——旧写法（同步 exec）确实会挂 ──────────────────────────

test("#1311-3b 反向证：子进程跑旧写法（同步 exec）在 1.2s 看门狗内没返回 ⇒ 被 SIGKILL", async () => {
  const script = `
    const re = new RegExp(${JSON.stringify(BOMB_PATTERN)});
    const t = ${JSON.stringify(bombText(28))};
    re.exec(t);              // 旧写法：主线程同步 exec
    process.stdout.write("returned");
  `;
  const outcome = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (/** @type {any} */ c) => { out += String(c); });
    const watchdog = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } }, 1200);
    child.on("close", (/** @type {any} */ code, /** @type {any} */ signal) => {
      clearTimeout(watchdog);
      resolve({ out, code, signal });
    });
  });
  assert.equal(outcome.out, "", "旧写法必须在看门狗之前**没**输出（输出了就说明这个输入不再爆炸，得换更大的 n）");
  assert.equal(outcome.signal, "SIGKILL", `旧写法必须是被看门狗杀掉的，实得 code=${outcome.code} signal=${outcome.signal}`);
});

// ─── 格 4：命中在前、超时在后 ⇒ found 但仍如实标「没搜完」──────────────────────────

test("#1311-4 先命中后超时：status=found 但 patternTimedOut/truncated=true，段级 matchedBy 仍是 regex", async () => {
  const rows = [
    { round: 1, messages: [{ role: "user", content: "tail ends with baaa" }] }, // `(a+)+$` 秒命中末尾的 "aaa"
    { round: 2, messages: [{ role: "user", content: bombText(28) }] },      // 第二块爆炸
  ];
  const r = JSON.parse(await tool(rows, 200).executeTool({ name: "recall_read", input: { pattern: BOMB_PATTERN } }));
  assert.equal(r.status, "found", "超时前拿到的命中是真的，不能被超时抹掉");
  assert.equal(r.matchedBy, "regex_timeout", "顶层 matchedBy 说明**扫描结局**：没搜完");
  assert.equal(r.patternTimedOut, true);
  assert.equal(r.truncated, true, "没搜完必须落进 truncated（不许当全量结果）");
  assert.equal(r.matchCount, 1, "matchCount 只反映真的扫到过的部分");
  assert.equal(r.segments[0].round, 1);
  assert.equal(r.segments[0].matchedBy, "regex", "产出这条命中的确实是 regex：超时是扫描结局，不是段的匹配方式");
  assert.ok(String(r.overview).includes("超时"), "概览里要看得见这次超时");
});

// ─── 格 5：pattern 长度上限 ────────────────────────────────────────────────────────

test("#1311-5a 长度上限·单元级：>MAX_PATTERN_CHARS 且含元字符 ⇒ 按子串 + patternTooLong；≤上限仍走 regex", () => {
  const atLimit = "a".repeat(MAX_PATTERN_CHARS - 2) + ".*"; // 恰好 = 上限
  const overLimit = atLimit + "xy";                          // 上限 + 2
  assert.equal(atLimit.length, MAX_PATTERN_CHARS);
  assert.equal(overLimit.length, MAX_PATTERN_CHARS + 2);

  const at = compilePatternMatcher(atLimit);
  assert.equal(at.matchedBy, "regex", "恰好等于上限必须仍按 regex（不许提前降级）");
  assert.equal(at.patternTooLong, false);

  const over = compilePatternMatcher(overLimit);
  assert.equal(over.matchedBy, "substring", "超过上限一律按子串（线性、零回溯风险）");
  assert.equal(over.patternTooLong, true, "降级必须可见（patternTooLong），不许静默改语义");
});

test("#1311-5b 长度上限·工具级：超长且含元字符的 pattern 按子串命中，并回显 patternTooLong", async () => {
  // 这个串含 `(`（正则元字符），但长度 > 上限 ⇒ 必须按子串处理；作为子串它确实存在于正文里。
  const literal = `LONGNEEDLE-${"z".repeat(500)}(tail`;
  const rows = [{ round: 2, messages: [{ role: "user", content: `note ${literal} end` }] }];
  const r = JSON.parse(await tool(rows).executeTool({ name: "recall_read", input: { pattern: literal } }));
  assert.equal(r.status, "found");
  assert.equal(r.matchedBy, "substring");
  assert.equal(r.patternTooLong, true);
  assert.equal(r.patternTimedOut, false);
  assert.ok(r.segments[0].excerpt.includes("LONGNEEDLE-"));
});

// ─── 格 6：两条路径的形状（子串同步、正则走 worker）与可配超时 ──────────────────────

test("#1311-6 子串路径保持同步、正则路径返回 Promise；超时缺省值就是导出的常量", () => {
  const sub = compilePatternMatcher("plain text");
  assert.equal(sub.matchedBy, "substring");
  const syncOutcome = sub.match("xxabcxx");
  assert.equal(typeof /** @type {any} */ (syncOutcome).then, "undefined", "子串必须同步返回，不经 worker");
  assert.equal(/** @type {any} */ (/** @type {any} */ (syncOutcome)).matched, false);

  const re = compilePatternMatcher("a+");
  assert.equal(re.matchedBy, "regex");
  assert.equal(re.timeoutMs, DEFAULT_PATTERN_TIMEOUT_MS, "不传 timeoutMs 时必须用导出的缺省值（别处不许手抄数字）");
  const promised = re.match("aaa");
  assert.ok(promised instanceof Promise, "正则路径必须走 worker ⇒ 返回 Promise");
  return promised.then((o) => {
    assert.equal(o.matched, true);
    assert.deepEqual([o.start, o.end], [0, 3]);
  });
});

// ─── 格 7：`recall_ask` 的 grep 子工具同样接上（超时不混进 no_match）────────────────

test("#1311-7 recall_ask 的 grep：超时在子模型侧显示为 → timeout，并说明没搜完", async () => {
  /** @type {any[]} */
  const requests = [];
  let i = 0;
  const turns = [{ tool: "grep", pattern: BOMB_PATTERN }, { answer: "", refs: [], sufficient: false }];
  const provider = async (/** @type {any} */ request) => {
    requests.push(request);
    const spec = turns[i++] ?? { answer: "", refs: [], sufficient: false };
    if (typeof spec.tool === "string") {
      const { tool: name, ...input } = spec;
      return { content: [{ type: "tool_use", id: `call_${i}`, name, input }], usage: { input_tokens: 5, output_tokens: 2 } };
    }
    return { content: [{ type: "text", text: JSON.stringify(spec) }], usage: { input_tokens: 5, output_tokens: 2 } };
  };
  // 手造 folds 不带 unitRanges ⇒ 整行匹配（与 #1156 复审 D 口径一致）；正文给 `text`（archivedBody 只认它）。
  const folds = [{ round_no: 1, row_key: "msg-row:1:0", msg_seq: 0, text: bombText(28) }];

  const started = Date.now();
  const res = await runRecallSubagent(
    { recallProviderPort: provider, addUsage: () => {}, awaitWithAbort: (/** @type {any} */ p) => Promise.resolve(p) },
    {
      question: "找那个词",
      folds,
      knobs: { maxToolCalls: 6, budgetTokens: 100000, sliceTokens: 15000, patternTimeoutMs: 150 },
    },
  );
  const elapsed = Date.now() - started;

  assert.equal(res.grepCalls, 1, "grep 必须真的被调过一次");
  // 返工（#1311 验收）：`< 3000` 在预算 150ms 时形同不写（缺省 2000ms 也能过）。
  // 上限 1500 ⇒ 锁住用的是 `knobs.patternTimeoutMs: 150`；下限 100 ⇒ 不许靠秒返绕过。
  assert.ok(elapsed < 1500, `必须在传入的 150ms 预算附近返回（不许挂住、不许退回缺省 2000ms），实得 ${elapsed}ms`);
  assert.ok(elapsed >= 100, `不该在 150ms 预算到点前就返回，实得 ${elapsed}ms`);
  const shown = JSON.stringify((requests[1] && requests[1].messages) ?? []);
  assert.ok(shown.includes("→ timeout"), `子模型必须看见「→ timeout」，实得：${shown.slice(0, 200)}`);
  assert.ok(!shown.includes("→ no_match"), "超时绝不能显示成 no_match");
  assert.ok(shown.includes("没搜完"), "必须写明「没搜完」并给出下一步（换 pattern / 给子串）");
});

// ─── 格 7b：`recall_ask` 的「先命中、后超时」（#1311 返工）─────────────────────────

test("#1311-7b recall_ask 的 grep 先命中后超时：status 仍是 found，但必须告诉子模型这是部分结果", async () => {
  /** @type {any[]} */
  const requests = [];
  let i = 0;
  const turns = [{ tool: "grep", pattern: BOMB_PATTERN }, { answer: "", refs: [], sufficient: false }];
  const provider = async (/** @type {any} */ request) => {
    requests.push(request);
    const spec = turns[i++] ?? { answer: "", refs: [], sufficient: false };
    if (typeof spec.tool === "string") {
      const { tool: name, ...input } = spec;
      return { content: [{ type: "tool_use", id: `call_${i}`, name, input }], usage: { input_tokens: 5, output_tokens: 2 } };
    }
    return { content: [{ type: "text", text: JSON.stringify(spec) }], usage: { input_tokens: 5, output_tokens: 2 } };
  };
  // 第一行 `(a+)+$` 秒命中（末尾的 aaa），第二行才爆炸 ⇒ grepFolds 给出 status:"found" 但
  // patternTimedOut:true——旧写法下这一格只有 `→ found`，没有任何「没搜完」提示。
  const folds = [
    { round_no: 1, row_key: "msg-row:1:0", msg_seq: 0, text: "tail ends with baaa" },
    { round_no: 2, row_key: "msg-row:2:0", msg_seq: 0, text: bombText(28) },
  ];

  const started = Date.now();
  const res = await runRecallSubagent(
    { recallProviderPort: provider, addUsage: () => {}, awaitWithAbort: (/** @type {any} */ p) => Promise.resolve(p) },
    {
      question: "找那个词",
      folds,
      knobs: { maxToolCalls: 6, budgetTokens: 100000, sliceTokens: 15000, patternTimeoutMs: 150 },
    },
  );
  const elapsed = Date.now() - started;

  assert.equal(res.grepCalls, 1, "grep 必须真的被调过一次");
  assert.ok(elapsed < 1500, `必须在传入的 150ms 预算附近返回，实得 ${elapsed}ms`);
  const shown = JSON.stringify((requests[1] && requests[1].messages) ?? []);
  assert.ok(shown.includes("→ found"), `超时前的命中是真的 ⇒ 这一格 status 仍要是 found，实得：${shown.slice(0, 300)}`);
  assert.ok(!shown.includes("→ no_match"), "命中在前 ⇒ 这一格绝不能显示成 no_match");
  // 反向证：删掉 grepNote 里的 `patternTimedOut` 分支 ⇒ 模型只看见 `→ found` + 一条命中，
  // 这两条必红（它会把「只扫了两行里的第一行」当成完整结果）。
  assert.ok(shown.includes("部分结果"), `必须写明这是部分结果，不能只有 → found，实得：${shown.slice(0, 300)}`);
  assert.ok(shown.includes("没搜完"), "必须写明后面还有没扫的部分（命中只覆盖已扫过的部分）");
});

// ─── 格 8：排队等待也算在超时预算内（#1311 返工）─────────────────────────────────

test("#1311-8 排队不另计预算：排在爆炸任务后面的任务，在**自己**的 timeoutMs 内就被判超时", async () => {
  const warm = compilePatternMatcher("R[0-9]+");
  assert.equal((await warm.match("R42")).matched, true, "前置：常驻 worker 已就绪");

  // 串行队列：前一个任务真的陷进回溯（1500ms 才超时），后一个任务只能排队。
  const slow = compilePatternMatcher(BOMB_PATTERN, { timeoutMs: 1500 });
  const quick = compilePatternMatcher("bet[a-z]", { timeoutMs: 200 }); // 含元字符 ⇒ 同样走 worker 队列
  const pSlow = slow.match(bombText(28));
  const started = Date.now();
  const queuedOutcome = await quick.match("beta found");
  const waited = Date.now() - started;

  assert.equal(
    queuedOutcome.timedOut,
    true,
    `排队没轮到也要在**自己**的 200ms 预算内被判超时（否则队列与它持有的正文无上界），实得 ${JSON.stringify(queuedOutcome)}`,
  );
  assert.equal(queuedOutcome.matched, false, "排队超时不许报命中");
  // 反向证：旧写法出队时才起表 ⇒ 它要等前一个任务 1500ms 超时后才开始跑，实得会是
  // matched:true 且 waited ≳ 1500ms ⇒ 这一条必红（总等待重新变成无上界）。
  assert.ok(waited < 1000, `总等待（排队 + 执行）必须被传入的 200ms 锁住，不许等前一个任务跑完，实得 ${waited}ms`);

  // 既有行为不许变：**已在执行**的任务超时后仍然 terminate + 重建。
  assert.equal((await pSlow).timedOut, true, "在执行的任务仍按自身超时结束（terminate 后重建）");
  disposePatternMatcherWorker();
  assert.equal((await compilePatternMatcher("R[0-9]+").match("R7")).matched, true, "超时之后还能重建 worker 正常匹配");
});
