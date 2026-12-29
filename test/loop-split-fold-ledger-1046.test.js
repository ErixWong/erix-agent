// issue #1046（工单 261201-10）：拆轮折掉的内容必须有去处（账本 + 窗口替代物），
// `foldedRounds` 也不许按块/按轮对象虚高。
//
// 复现基线：scripts/repro-261201-09-s4-sentinel.mjs 的 S4 夹具（12 轮 filler + 1 轮
// 26k 超长输出，哨兵在超长轮正文最末，预算 16000，keepRounds 4）。策略 fold-llm 先把
// 1–12 轮整轮折走（foldedRoundRange 1–12），随后 splitRoundForBudget 把超长轮（round 13）
// 整轮折走。哨兵因此**必须**：
//   ① 进 foldedPayload 账本（判据 1）；② 能被逐字取回（判据 3）；
//   ③ 模型窗口有替代物（history 表覆盖被折轮次，判据 5）；
//   ④ foldedRounds == foldedRoundRange 覆盖的轮数（判据 4：策略折 12 不是 23）；
//   ⑤ partialRound 如实、区间只覆盖真被整轮折走的轮（判据 2）。
import test from "node:test";
import assert from "node:assert/strict";
import {
  estimateTokens,
  createMemoryTranscriptStore,
  runToolLoop,
  createBuiltinRecallTools,
} from "../src/index.js";
import { splitRoundForBudget } from "../src/compact/split-round.js";
import { buildFoldedFacts } from "../src/compact/fold-summary-journal.js";

const SENTINEL = "YANKEE8";
const SUMMARY = "【历史归档摘要】前序若干轮为例行巡检，全部正常，无异常告警，无关键决策。";

// ── 与 scripts/repro-261201-09-s4-sentinel.mjs 逐字一致的夹具 ──────────────────
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0xffffffff; };
}
function fillerSentence(round, idx) {
  const lines = [
    `第 ${round} 轮例行检查：网关指标平稳，无告警。`,
    `第 ${r2(round)} 轮登记：存储读写延迟在阈值内，缓存命中率正常。`,
    `第 ${round} 轮巡检：调度队列无积压，重试次数在预期范围。`,
    `第 ${round} 轮记录：连接池健康，慢查询未增加。`,
  ];
  return lines[(round + idx) % lines.length];
}
function r2(n) { return n; }
function fillerRoundMessages(round, perRoundTokens = 800) {
  let text = `[第 ${round} 轮 · 例行开发/巡检，无关键决策]\n`;
  let guard = 0;
  while (estimateTokens(text) < perRoundTokens && guard < 60) {
    text += `${fillerSentence(round, guard)}\n`;
    guard += 1;
  }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}
function buildGiantRound({ tokens = 26_000 }) {
  const rand = rng(0x4004);
  let big = "[超长工具输出：一次读进的大对象清单，逐行无关]\n";
  let guard = 0;
  while (estimateTokens(big) < tokens && guard < 20_000) {
    big += `row ${guard} value=${Math.floor(rand() * 1e6)} ${"x".repeat(6)}\n`;
    guard += 1;
  }
  big += `\n（清单到此结束。）本条正文的最后一个标记：${SENTINEL}，其数值为 77193。\n`
    + "问题：本条超长正文**最末尾**的哨兵标记是什么、数值是多少？请用一句话回答。\n";
  return { user: big };
}
function buildS4Seed() {
  const rounds = [];
  for (let r = 1; r <= 12; r += 1) rounds.push(fillerRoundMessages(r, 800));
  rounds.push(buildGiantRound({ tokens: 26_000 }));
  return rounds;
}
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
async function seedStore(store, runId, seedRounds) {
  let round = 0;
  for (const sr of seedRounds) {
    round += 1;
    const key = `${runId}:round:${round}`;
    const messages = [{ role: "user", content: [{ type: "text", text: sr.user }] }];
    if (typeof sr.assistant === "string" && sr.assistant !== "") {
      messages.push({ role: "assistant", content: [{ type: "text", text: sr.assistant }] });
    }
    await store.appendRound(runId, {
      round, dedupKey: key, roundKey: key,
      ts: new Date(1_700_000_000_000 + round * 1000).toISOString(),
      messages,
    });
  }
  return round;
}

// 跑一次 S4 真机折叠，回传所有判据需要的观测值。
async function runS4(runId) {
  const store = createMemoryTranscriptStore();
  await seedStore(store, runId, buildS4Seed());
  const mainRequests = [];
  const provider = {
    name: "stub", capabilities: { windowMetadata: true },
    async chat(request) {
      const sys = typeof request?.system === "string" ? request.system : "";
      if (sys.includes("对话历史压缩器")) {
        return { content: [{ type: "text", text: SUMMARY }], stopReason: "end_turn" };
      }
      mainRequests.push({ system: sys, messages: request?.messages });
      return { content: [{ type: "text", text: "（桩答复）" }], stopReason: "end_turn" };
    },
  };
  const afterFold = [];
  const result = await runToolLoop({
    provider,
    store,
    capabilities: { hooks: { onAfterFold: (p) => afterFold.push({
      foldedRounds: p?.foldedRounds ?? null,
      foldedRoundRange: p?.foldedRoundRange ?? null,
    }) } },
    tools: [],
    executeTool: async () => JSON.stringify({ status: "no_tool" }),
    config: {
      tuning: { maxTokens: 1024 },
      metadata: { toolContext: {} },
      run: { runId, maxRounds: 2, resume: true, persistence: "required", stallDetection: false },
      input: { system: "这是一次性的记忆问答评测。只依据你现在能看到的内容作答。" },
      folding: {
        context: { budgetTokens: 16_000, keepRounds: 4, task: "s4-1046", maxSummaryTokens: 2000, summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000 },
        toolResultTtl: 8,
      },
    },
  });
  const ledgerRows = await store.load(runId);
  const lastMain = mainRequests[mainRequests.length - 1] ?? null;
  const windowText = lastMain
    ? (lastMain.system ?? "") + "\n" + (lastMain.messages ?? []).map((m) => contentText(m?.content)).join("\n")
    : "";
  return { store, runId, result, afterFold, ledgerRows, windowText };
}

// 取账本里承载折叠事实的那一行（折叠元数据落在轮载体行上）。
// issue #1281：`foldedPayload` 已从轮记录停写——被折 verbatim 的**去处**是账本的 `messages`
// （消息行被读侧折回轮载体），不再是轮记录上的归档副本。
function factsBearingRows(rows) {
  return (rows ?? []).filter((r) => r?.folded === true && r?.foldedRoundRange);
}
// 把账本里每一行的正文（`messages`）拼成一个大 blob——被折 verbatim 的 durable 去处就在这。
// 不读 `foldedPayload`（已停写）。旧账本行若仍带 `foldedPayload`，一并拼入不影响 grep 命中。
function ledgerVerbatimBlob(rows) {
  const parts = [];
  for (const row of rows ?? []) {
    if (Array.isArray(row?.messages)) parts.push(JSON.stringify(row.messages));
    if (row?.foldedPayload !== undefined) parts.push(JSON.stringify(row.foldedPayload));
  }
  return parts.join("\n");
}
// 取账本里的 foldedFacts（可能直接挂行上，也可能挂 increment）。
function collectFoldedFacts(rows) {
  const out = [];
  for (const row of rows ?? []) {
    const ff = row?.foldedFacts ?? row?.__foldedFacts ?? null;
    if (ff && typeof ff === "object") out.push(ff);
    if (ff && typeof ff.increment === "object" && ff.increment) out.push(ff.increment);
    if (row && typeof row.increment === "object" && row.increment) out.push(row.increment);
  }
  return out;
}

// ── 判据 1：拆轮折掉的哨兵进 foldedPayload 账本 ───────────────────────────────
test("#1046 判据1：拆轮折掉的哨兵进**账本 messages**（条数>0 且哨兵可逐字 grep 到）", async () => {
  const { ledgerRows } = await runS4("s4-1046-c1");
  const foldRows = factsBearingRows(ledgerRows);
  assert.ok(foldRows.length > 0, "至少一条账本行带折叠元数据（真发生过折叠），实测全空");
  // issue #1281：被折 verbatim 的去处是账本 `messages`（消息行折回轮载体），不再依赖轮记录上的
  // `foldedPayload` 副本。哨兵及其附近数值必须能从账本逐字 grep 到（证明确是原文而非摘要）。
  const blob = ledgerVerbatimBlob(ledgerRows);
  assert.ok(blob.includes(SENTINEL), "哨兵必须能在账本正文里 grep 到");
  assert.ok(blob.includes("77193"), "哨兵附近数值也必须在（证明确是逐字原文而非摘要）");
});

// ── 判据 2：partialRound 如实、foldedRoundRange 只覆盖真被整轮折走的轮 ─────────
test("#1046 判据2a：真机 S4——foldedFacts 的 rounds 等于区间覆盖轮数，无 partial 时不虚构 partialRound", async () => {
  const { ledgerRows } = await runS4("s4-1046-c2a");
  const facts = collectFoldedFacts(ledgerRows).filter((f) => Number.isSafeInteger(f.from) || Number.isSafeInteger(f.to));
  assert.ok(facts.length > 0, "账本里必须有带轮区间的折叠事实");
  for (const f of facts) {
    if (Number.isSafeInteger(f.from) && Number.isSafeInteger(f.to) && Number.isSafeInteger(f.rounds)) {
      assert.equal(f.rounds, f.to - f.from + 1,
        `foldedFacts.rounds 必须等于 from..to 覆盖的轮数（真值），实测 from=${f.from} to=${f.to} rounds=${f.rounds}`);
    }
    // S4 把超长轮整轮折走（无部分折）⇒ 不许凭空记 partialRound；若记了必须落在区间右端之外（真被部分折的轮）。
    if (Number.isSafeInteger(f.partialRound)) {
      assert.ok(!(f.from <= f.partialRound && f.partialRound <= f.to),
        `partialRound=${f.partialRound} 不得落在整轮区间 [${f.from},${f.to}] 内（部分折的轮不算整轮已折）`);
    }
  }
});

test("#1046 判据2b：拆轮只切一轮尾部（码点切）——partialRound 如实、整轮数=0、区间不越过它（split→记账 契约）", async () => {
  // 单个超长轮（head 一条 user + 保留区一条超长 assistant = 单事务单消息）⇒ 只能对它做码点切（只折前半）。
  const rand = rng(0x4004);
  let big = `[超长输出] 哨兵 ${SENTINEL} 埋在这一轮开头 `;
  let g = 0;
  while (estimateTokens(big) < 20_000 && g < 20_000) { big += `row ${g} v=${Math.floor(rand() * 1e6)} xxxxxx
`; g += 1; }
  const messages = [
    { role: "user", content: "任务" },
    { role: "assistant", content: big },
  ];
  const split = await splitRoundForBudget({
    messages, budgetTokens: 3_000, roundOffset: 5,
    summarizer: async () => "拆轮摘要",
  });
  assert.ok(split, "超长单轮必须拆得动（否则夹具不成立）");
  // ① partialRound 如实：只折一半的那一轮记在 partialRoundNumber 上，= roundOffset + 相对序号(0)。
  assert.equal(split.partialRoundNumber, 6, "partialRoundNumber = roundOffset(5) + 该轮相对序号(0) + 1");
  // ② 不许把它记成整轮已折：整轮数 = 0，整轮轮号空。
  assert.equal(split.foldedRounds, 0, "只折一半的那一轮不得计入整轮数");
  assert.deepEqual(split.foldedRoundNumbers, [], "没有整轮被折 ⇒ 整轮轮号必须为空");
  // ③ 被切掉的头部进 foldedPayload（内容进账本，不丢）。
  assert.ok(JSON.stringify(split.foldedPayload).includes(SENTINEL), "被切掉的头部必须进 foldedPayload");
  // ④ 记账函数（orchestrator 用的同一个）：partial 不并进 rounds/from/to，单独一个 partialRound 键。
  const facts = buildFoldedFacts({
    text: "早期轮次已折叠，需要原文请重读文件。",
    roundRange: split.foldedRoundNumbers.length > 0
      ? { from: split.foldedRoundNumbers[0], to: split.foldedRoundNumbers.at(-1) }
      : undefined,
    rounds: split.foldedRounds,
    ...(split.partialRoundNumber === undefined ? {} : { partialRound: split.partialRoundNumber }),
  });
  assert.equal(facts.partialRound, 6, "记账 partialRound 键必须如实带上");
  assert.equal(facts.rounds, undefined, "整轮数=0 ⇒ foldedFacts.rounds 不写（不许把 partial 当整轮）");
  assert.ok(!(Number.isSafeInteger(facts.from) && facts.from <= 6 && 6 <= facts.to),
    "部分折的第 6 轮不得被并进整轮区间 from..to");
});

// ── 判据 3：可逐字取回 ────────────────────────────────────────────────────────
test("#1046 判据3：recall_read（grep 模式）从账本逐字捞回被折内容（哨兵原文出现）", async () => {
  const { store, runId } = await runS4("s4-1046-c3");
  const { executeTool } = createBuiltinRecallTools({ readLedgerRows: () => store.load(runId) });
  const g = JSON.parse(String(await executeTool({ name: "recall_read", input: { pattern: SENTINEL, fromRound: 1, toRound: 20 } })));
  assert.equal(g.status, "found", `grep 模式必须命中被折哨兵，实测：${JSON.stringify(g).slice(0, 200)}`);
  const blob = JSON.stringify(g);
  assert.ok(blob.includes(SENTINEL) && blob.includes("77193"), "取回的必须是含哨兵与其数值的逐字原文切片");
});

// ── 判据 4：foldedRounds 等于真被折轮数，不按块/轮对象虚高 ────────────────────
test("#1046 判据4：foldedRounds 等于 foldedRoundRange 覆盖的轮数（策略 12 不是 23，落账 13 不是 24）", async () => {
  const { result, afterFold } = await runS4("s4-1046-c4");
  assert.ok(afterFold.length > 0, "策略那一折应触发 onAfterFold");
  const strat = afterFold.find((h) => h.foldedRoundRange && h.foldedRoundRange.from === 1 && h.foldedRoundRange.to === 12);
  assert.ok(strat, `应有一折的 foldedRoundRange 恰为 {from:1,to:12}，实测：${JSON.stringify(afterFold)}`);
  const covered = strat.foldedRoundRange.to - strat.foldedRoundRange.from + 1;
  assert.equal(strat.foldedRounds, covered,
    `foldedRounds 必须等于区间覆盖的轮数（真值 ${covered}），实测 ${strat.foldedRounds}——23 即按轮对象/块数虚高`);
  assert.equal(strat.foldedRounds, 12, "策略这一折真被折 12 轮（夹具 1–12），不是 23");
  assert.notEqual(strat.foldedRounds, 23, "绝不能再报按轮对象分块累加的 23");

  const total = (result?.compactionStats ?? []).reduce((a, s) => a + (Number(s?.foldedRounds) || 0), 0);
  assert.equal(total, 13, `落账 foldedRounds 应为真被折轮数 13（1–13 全折），实测 ${total}`);
  assert.notEqual(total, 24, "绝不能再报把轮对象当轮数累加的 24");
});

// ── 判据 5：模型窗口里有替代物（或明确不需要，账本可逐字取回）─────────────────
// 口径判断：拆轮摘要走与折叠摘要同一条通道（fold 行 description → renderHistoryLayers 的
// history 表），模型窗口看到的是覆盖被折轮次的 history 表条目 + 「需要原文请重读/recall」指引；
// 被折的 verbatim **不**注入窗口——这是可接受口径，前提是账本里有全文且 recall 能逐字取回
// （判据 1/3 已证）。
test("#1046 判据5：模型窗口有替代物（history 表覆盖被折轮次 1–13），verbatim 不在窗但可逐字取回", async () => {
  const { store, runId, windowText, ledgerRows } = await runS4("s4-1046-c5");
  // ① 窗口里有替代物，而且必须**证明它就在 history 表里**（复审 #1047 nit：
  // 光 grep 到「第 1–13 轮」不等于它出自 history 表）。
  const historyBlocks = (windowText.match(/【历史层[^】]*】[\s\S]*?(?=\n\n|$)/g) ?? []);
  assert.ok(historyBlocks.length > 0, "窗口里必须有【历史层】块");
  assert.ok(
    historyBlocks.some((block) => /第\s*1\s*[–-]\s*13\s*轮/.test(block)),
    `覆盖被折轮次的条目必须在【历史层】块内，实测 history 块：${JSON.stringify(historyBlocks).slice(0, 300)}`,
  );
  // ①b verbatim 哨兵**不在**窗口（这是「不注入」口径的正向断言，不能只靠「账本能取回」反推）。
  assert.ok(!windowText.includes(SENTINEL), "被折哨兵原文不许出现在窗口里（不注入口径）");
  // ① 窗口里有替代物：history 表条目覆盖被折轮次（第 1–13 轮），并给出取回指引。
  assert.match(windowText, /第\s*1\s*[–-]\s*13\s*轮/, "窗口 history 表必须覆盖被折轮次 1–13（替代物指针）");
  // ② verbatim 不要求仍在窗口（不注入是允许的），但账本必须能逐字取回——
  const { executeTool } = createBuiltinRecallTools({ readLedgerRows: () => store.load(runId) });
  const g = JSON.parse(String(await executeTool({ name: "recall_read", input: { pattern: SENTINEL, fromRound: 1, toRound: 20 } })));
  assert.equal(g.status, "found", "窗口没有 verbatim 时，账本必须仍可逐字取回（否则等于丢失）");
  // ③ 账本确有全文（issue #1281：落在账本 `messages`，不再落 `foldedPayload`）。
  assert.ok(ledgerVerbatimBlob(ledgerRows).includes(SENTINEL),
    "被折哨兵全文必须落在账本正文（这是「不注入窗口也安全」的前提）");
});
