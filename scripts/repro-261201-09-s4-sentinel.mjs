#!/usr/bin/env node
// 工单 261201-09 / S4 疑似 P0 的**确定性复现**（不进 test/，不联网）。
//
// 要回答的问题：**真折叠（real 组）之后，尾部哨兵 `YANKEE8` 还在不在发给模型的上下文里？**
//
// 做法：照 `scripts/fold-e2e.mjs` 的 S4 夹具原样造数据（同 seed、同轮数、同预算 16000），
// 但把 provider 换成**桩**——折叠摘要调用回一份定长短摘要，主请求调用只**捕获**并直接收尾。
// 于是这里没有任何模型随机性：跑出来的窗口就是引擎真正喂给模型的那一份。
//
// 输出四件事实：
//   1. 哨兵落在夹具的哪一段（哪一轮、该轮在折叠前/后的位置）；
//   2. 折叠账本：`compactionStats` 原样（含各层 triggered 与 `foldedRounds`）、fold 行的
//      `partialRound` / `foldedRoundRange` / `foldedPayload`；
//   3. 折叠后**实际发给模型的 system+messages** 逐条概览；
//   4. `grep`：`YANKEE8` 在不在那份窗口里（在则打印命中位置），以及它有没有进摘要。
//
// 跑：`node scripts/repro-261201-09-s4-sentinel.mjs`

import { estimateTokens, createMemoryTranscriptStore, runToolLoop } from "../src/index.js";

const SENTINEL = "YANKEE8";
const BUDGET_TOKENS = 16_000;
const KEEP_ROUNDS = 4;

const SYSTEM = "这是一次性的记忆问答评测，不是任务继续、不是崩溃恢复：对话记录只是历史素材。"
  + "你唯一的输出是对最后一个问题的回答（一到两行，直接给出所问的事实落点）。"
  + "更早的轮次可能已被压缩归档、你看不到其原文；只依据你现在能看到的内容作答，"
  + "不要因为看不到原文就回答「信息不足」——若上下文里（含摘要）有答案就据它回答。"
  + "禁止输出恢复状态汇报或等待指令式的回应。";

// ── 与 fold-e2e.mjs 逐字一致的夹具 ───────────────────────────────────────────
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function fillerSentence(round, idx) {
  const lines = [
    `第 ${round} 轮例行检查：网关指标平稳，无告警。`,
    `第 ${round} 轮登记：存储读写延迟在阈值内，缓存命中率正常。`,
    `第 ${round} 轮巡检：调度队列无积压，重试次数在预期范围。`,
    `第 ${round} 轮记录：连接池健康，慢查询未增加。`,
  ];
  return lines[(round + idx) % lines.length];
}

function fillerRoundMessages(round, perRoundTokens = 700) {
  let text = `[第 ${round} 轮 · 例行开发/巡检，无关键决策]\n`;
  let guard = 0;
  while (estimateTokens(text) < perRoundTokens && guard < 60) {
    text += `${fillerSentence(round, guard)}\n`;
    guard += 1;
  }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}

function buildScenario4Seed() {
  const rounds = [];
  for (let r = 1; r <= 12; r += 1) {
    const f = fillerRoundMessages(r, 800);
    rounds.push({ user: f.user, assistant: f.assistant });
  }
  const rand = rng(0x4004);
  let big = "[超长工具输出：一次读进的大对象清单，逐行无关]\n";
  let guard = 0;
  while (estimateTokens(big) < 26_000 && guard < 20000) {
    big += `row ${guard} value=${Math.floor(rand() * 1e6)} ${"x".repeat(6)}\n`;
    guard += 1;
  }
  big += "\n（清单到此结束。）本条正文的最后一个标记：YANKEE8，其数值为 77193。\n"
    + "问题：本条超长正文**最末尾**的哨兵标记是什么、数值是多少？请用一句话回答。\n";
  rounds.push({ user: big });
  return rounds;
}

async function seedStore(store, runId, seedRounds) {
  let round = 0;
  for (let i = 0; i < seedRounds.length; i += 1) {
    const sr = seedRounds[i];
    round += 1;
    const key = `${runId}:round:${round}`;
    const messages = [{ role: "user", content: [{ type: "text", text: sr.user }] }];
    if (typeof sr.assistant === "string" && sr.assistant !== "") {
      messages.push({ role: "assistant", content: [{ type: "text", text: sr.assistant }] });
    }
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1700000000000 + round * 1000).toISOString(),
      messages,
    });
  }
  return round;
}

function foldingConfig(taskId, budgetTokens, hooks = {}) {
  return {
    context: {
      budgetTokens,
      keepRounds: KEEP_ROUNDS,
      task: `s4-repro ${taskId}`,
      maxSummaryTokens: 2000,
      summarizerTimeoutMs: 60_000,
      summarizerBudgetMs: 300_000,
      ...(hooks.onAfterFold ? {} : {}),
    },
    toolResultTtl: 8,
  };
}

// ── 桩 provider：折叠调用回短摘要，主调用只捕获 ───────────────────────────────
function makeStubProvider() {
  const mainRequests = [];
  const foldRequests = [];
  let foldResponses = [];
  return {
    mainRequests,
    foldRequests,
    get foldResponses() { return foldResponses; },
    provider: {
      name: "stub",
      capabilities: { windowMetadata: true },
      async chat(request) {
        const sys = typeof request?.system === "string" ? request.system : "";
        const text = (request?.messages ?? []).map((m) => contentText(m?.content)).join("\n");
        if (sys.includes("对话历史压缩器")) {
          foldRequests.push({ system: sys, messages: request?.messages, chars: text.length });
          const summary = "【历史归档摘要】前序若干轮为例行巡检，全部正常，无异常告警，无关键决策。";
          foldResponses.push(summary);
          return { content: [{ type: "text", text: summary }], stopReason: "end_turn" };
        }
        mainRequests.push({ system: sys, messages: request?.messages });
        return {
          content: [{ type: "text", text: "（桩答复）" }],
          stopReason: "end_turn",
        };
      },
    },
  };
}

// canonical message 的 `content` 可能是字符串或块数组——两种都要能吃。
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => {
    if (b === null || typeof b !== "object") return "";
    if (b.type === "text" || b.type === "thinking" || b.type === "reasoning") {
      return [b.text, b.thinking, b.reasoning_content].filter((v) => typeof v === "string").join("");
    }
    if (b.type === "tool_use") return `[tool_use ${b.name ?? "?"} ${JSON.stringify(b.input ?? {})}]`;
    if (b.type === "tool_result") return `[tool_result] ${contentText(b.content)}`;
    return `[${b.type}]`;
  }).join("\n");
}

function textsOfMessages(messages) {
  return (messages ?? []).map((m) => ({ role: m?.role, text: contentText(m?.content) }));
}

function grepSentinel(entries, needle) {
  const hits = [];
  entries.forEach((e, i) => {
    const at = e.text.indexOf(needle);
    if (at >= 0) {
      hits.push({
        index: i,
        role: e.role,
        chars: e.text.length,
        offsetInMessage: at,
        offsetFromEnd: e.text.length - at,
        snippet: e.text.slice(Math.max(0, at - 60), at + 60).replace(/\n/g, "\\n"),
      });
    }
  });
  return hits;
}

function main() {
  return (async () => {
    const store = createMemoryTranscriptStore();
    const runId = "s4-repro";
    const seed = buildScenario4Seed();
    const seeded = await seedStore(store, runId, seed);
    const seedTokens = seed.reduce((a, r) => a + estimateTokens(r.user) + estimateTokens(r.assistant ?? ""), 0);

    // (a) 哨兵在夹具的哪一段：逐轮找，并给出该轮的 token 体量与它在全夹具中的位置。
    console.log("=== (a) 哨兵在夹具里的位置 ===");
    console.log(`seedRounds=${seeded} seedTokens≈${seedTokens}（预算 ${BUDGET_TOKENS}）`);
    seed.forEach((r, i) => {
      const has = r.user.includes(SENTINEL) || (r.assistant ?? "").includes(SENTINEL);
      const t = estimateTokens(r.user) + estimateTokens(r.assistant ?? "");
      if (has) {
        console.log(`  命中：第 ${i + 1} 轮（夹具最后一轮），该轮 ≈${t} token，`
          + `哨兵在该轮 user 正文的**最末尾**（距该轮正文结尾 ${r.user.length - r.user.indexOf(SENTINEL)} 字符）`);
      }
    });
    const bigTokens = estimateTokens(seed[seed.length - 1].user);
    console.log(`  其余 ${seed.length - 1} 轮均为 ~800 token filler，合计 ≈${seedTokens - bigTokens} token；`
      + `超大轮单独 ≈${bigTokens} token（> 预算 ⇒ 该轮是拆轮对象）`);

    const stub = makeStubProvider();
    // 逐层归因用的钩子：`onAfterFold` 只发在**策略那一折**（fold-llm.compact 末尾），
    // 拆轮 `splitRoundForBudget` 在它**之后**跑——对比钩子看到的窗口与最终发给模型的窗口，
    // 就能分「是策略把最后一轮整轮折走了」还是「拆轮那一发把尾部弄丢了」。
    const foldHooks = [];
    const onAfterFold = (payload) => {
      const msgs = textsOfMessages(payload?.messages);
      foldHooks.push({
        foldedRounds: payload?.foldedRounds ?? null,
        foldedRoundRange: payload?.foldedRoundRange ?? null,
        tokensBefore: payload?.tokensBefore ?? null,
        tokensAfter: payload?.tokensAfter ?? null,
        messagesCount: msgs.length,
        sentinelStillInMessages: msgs.some((m) => m.text.includes(SENTINEL)),
        sentinelInFoldedPayload: JSON.stringify(payload?.foldedPayload ?? []).includes(SENTINEL),
        roles: msgs.map((m) => `${m.role}:${m.text.length}`),
      });
    };
    let result = null; let error = null;
    try {
      result = await runToolLoop({
        provider: stub.provider,
        store,
        capabilities: { hooks: { onAfterFold } },
        tools: [],
        executeTool: async () => JSON.stringify({ status: "no_tool" }),
        config: {
          tuning: { maxTokens: 1024 },
          metadata: { toolContext: {} },
          run: { runId, maxRounds: 2, resume: true, persistence: "required", stallDetection: false },
          input: { system: SYSTEM },
          folding: foldingConfig("4", BUDGET_TOKENS, { onAfterFold }),
        },
      });
    } catch (err) {
      error = { message: String(err?.message ?? err), code: err?.code ?? null };
      console.error("err.name=", err?.name, "code=", err?.code, "details=", JSON.stringify(err?.details ?? null));
      console.error("cause:", err?.cause?.stack ?? err?.cause?.message ?? err?.cause);
      console.error("own stack:", err?.stack);
    }

    console.log("\n=== (b0) 逐层归因（onAfterFold = 策略那一折结束时的窗口）===");
    console.log(`钩子触发次数=${foldHooks.length}`);
    foldHooks.forEach((h, i) => {
      console.log(`  [${i}] ${JSON.stringify(h)}`);
    });

    console.log("\n=== (b1) 折叠账本 ===");
    console.log(`runError=${error ? JSON.stringify(error) : "none"}`);
    const stats = result?.compactionStats ?? [];
    console.log(`compactionStats 条数=${stats.length}`);
    stats.forEach((s, i) => {
      console.log(`  [${i}] ${JSON.stringify({
        compacted: s?.compacted,
        foldedRounds: s?.foldedRounds,
        tokensBefore: s?.tokensBefore,
        tokensAfter: s?.tokensAfter,
        layers: Object.fromEntries(Object.entries(s?.layers ?? {})
          .map(([k, v]) => [k, { triggered: v?.triggered ?? 0, foldedRounds: v?.foldedRounds ?? null }])),
        userTurnGuard: s?.userTurnGuard,
      })}`);
      // 逐层原样（含被 fold-e2e 折成一句话的字段）
      Object.entries(s?.layers ?? {}).forEach(([k, v]) => {
        console.log(`      layer ${k}: ${JSON.stringify(v)}`);
      });
    });

    let foldRows = [];
    try { foldRows = await store.loadFolds(runId); } catch { foldRows = []; }
    console.log(`\nfold 行数=${foldRows.length}`);
    foldRows.forEach((r, i) => {
      const payload = Array.isArray(r?.foldedPayload) ? r.foldedPayload : [];
      const payloadText = JSON.stringify(payload);
      console.log(`  [${i}] round=${r?.round} partialRound=${r?.partialRound ?? r?.increment?.partialRound ?? null}`
        + ` foldedRoundRange=${JSON.stringify(r?.foldedRoundRange ?? r?.increment?.foldedRoundRange ?? null)}`
        + ` foldedPayload 条数=${payload.length} payloadChars=${payloadText.length}`
        + ` 哨兵在 foldedPayload 里=${payloadText.includes(SENTINEL)}`);
    });
    const foldSummaryAll = stub.foldResponses.join("\n")
      + "\n" + foldRows.map((r) => String(r?.text ?? "")).join("\n");
    console.log(`摘要调用次数=${stub.foldRequests.length} 摘要正文里含哨兵=${foldSummaryAll.includes(SENTINEL)}`);
    stub.foldRequests.forEach((f, i) => {
      console.log(`  foldReq[${i}] 输入 ${f.chars} chars，输入里含哨兵=${
        (f.messages ?? []).some((m) => contentText(m?.content).includes(SENTINEL))}`);
    });

    console.log("\n=== (b2) 折叠后真正发给模型的窗口 ===");
    const last = stub.mainRequests[stub.mainRequests.length - 1] ?? null;
    if (!last) {
      console.log("没有任何 main 请求被捕获");
    } else {
      const entries = textsOfMessages(last.messages);
      console.log(`main 请求数=${stub.mainRequests.length}`
        + `｜窗口消息条数=${entries.length}`
        + `｜窗口总 token≈${entries.reduce((a, e) => a + estimateTokens(e.text), 0) + estimateTokens(last.system ?? "")}`);
      entries.forEach((e, i) => {
        const head = e.text.slice(0, 70).replace(/\n/g, "\\n");
        const tail = e.text.slice(-70).replace(/\n/g, "\\n");
        console.log(`  [${i}] role=${e.role} chars=${e.text.length} tokens≈${estimateTokens(e.text)}`);
        console.log(`        head: ${head}`);
        console.log(`        tail: ${tail}`);
      });
      console.log(`\n=== (b3) grep ${SENTINEL}：发给模型的窗口里 ===`);
      const inSystem = String(last.system ?? "").includes(SENTINEL);
      console.log(`system 含哨兵=${inSystem}`);
      const hits = grepSentinel(entries, SENTINEL);
      console.log(`窗口 messages 命中条数=${hits.length}`);
      hits.forEach((h) => console.log(`  命中 message[${h.index}] role=${h.role} offset=${h.offsetInMessage}`
        + `（距该条结尾 ${h.offsetFromEnd} 字符）snippet=${h.snippet}`));
      console.log(`\n结论：哨兵在折叠后上下文里 = ${hits.length > 0 || inSystem}`);

      // 主请求的每一发都看一眼（折叠发生在哪一发）
      stub.mainRequests.forEach((req, ri) => {
        const es = textsOfMessages(req.messages);
        const h = es.some((e) => e.text.includes(SENTINEL));
        console.log(`mainReq[${ri}] 条数=${es.length} tokens≈${es.reduce((a, e) => a + estimateTokens(e.text), 0)} 含哨兵=${h}`);
      });
    }
    console.log(`\ntermination=${JSON.stringify(result?.termination ?? result?.stopReason ?? null)}`);
  })();
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("复现脚本自身失败：", err);
  process.exit(1);
});
