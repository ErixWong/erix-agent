#!/usr/bin/env node
// 工单 261201-10（issue #1046）补充对照：S4 复现跑完后，用**正确的账本读取口**回答
// 「拆轮折掉的哨兵到底在不在账本 / 在不在窗口」。
//
// 为什么需要这个补充：repro-261201-09-s4-sentinel.mjs 的 (b1) 读的是 `store.loadFolds()`
// 九列表——九列表的字段是 cutRound/fromRound/rounds/description，**本来就不带 foldedPayload**
// （逐字 foldedPayload 落在 `store.load()` 的轮载体行上，这是 #1044 起的账本形状）。于是 b1
// 的「foldedPayload 条数=0 / 哨兵在 foldedPayload=false」是**读错了行**，不是内容真丢了。
// 本脚本按真账本核对，并顺手打印九列表的真区间。
//
// 跑：`node scripts/repro-261201-10-ledger-check.mjs`
import { estimateTokens, createMemoryTranscriptStore, runToolLoop, createBuiltinRecallTools } from "../src/index.js";

const SENTINEL = "YANKEE8";
const BUDGET_TOKENS = 16_000;
const SUMMARY = "【历史归档摘要】前序若干轮为例行巡检，全部正常，无异常告警，无关键决策。";

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0xffffffff; }; }
function fillerSentence(round, idx) {
  const lines = [
    `第 ${round} 轮例行检查：网关指标平稳，无告警。`,
    `第 ${round} 轮登记：存储读写延迟在阈值内，缓存命中率正常。`,
    `第 ${round} 轮巡检：调度队列无积压，重试次数在预期范围。`,
    `第 ${round} 轮记录：连接池健康，慢查询未增加。`,
  ];
  return lines[(round + idx) % lines.length];
}
function fillerRoundMessages(round, t = 800) {
  let text = `[第 ${round} 轮 · 例行开发/巡检，无关键决策]\n`;
  let g = 0;
  while (estimateTokens(text) < t && g < 60) { text += `${fillerSentence(round, g)}\n`; g += 1; }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}
function buildSeed() {
  const rounds = [];
  for (let r = 1; r <= 12; r += 1) rounds.push(fillerRoundMessages(r, 800));
  const rand = rng(0x4004);
  let big = "[超长工具输出：一次读进的大对象清单，逐行无关]\n";
  let g = 0;
  while (estimateTokens(big) < 26_000 && g < 20_000) { big += `row ${g} value=${Math.floor(rand() * 1e6)} ${"x".repeat(6)}\n`; g += 1; }
  big += `\n（清单到此结束。）本条正文的最后一个标记：${SENTINEL}，其数值为 77193。\n问题：本条超长正文**最末尾**的哨兵标记是什么、数值是多少？请用一句话回答。\n`;
  rounds.push({ user: big });
  return rounds;
}
function contentText(c) {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((b) => (b && (b.type === "text" || b.type === "thinking" || b.type === "reasoning"))
    ? [b.text, b.thinking, b.reasoning_content].filter((v) => typeof v === "string").join("") : "").join("\n");
}

const store = createMemoryTranscriptStore();
const runId = "s4-1046-check";
let round = 0;
for (const sr of buildSeed()) {
  round += 1;
  const key = `${runId}:round:${round}`;
  const messages = [{ role: "user", content: [{ type: "text", text: sr.user }] }];
  if (sr.assistant) messages.push({ role: "assistant", content: [{ type: "text", text: sr.assistant }] });
  await store.appendRound(runId, { round, dedupKey: key, roundKey: key, ts: new Date(1_700_000_000_000 + round * 1000).toISOString(), messages });
}
const mainRequests = [];
const provider = {
  name: "stub", capabilities: { windowMetadata: true },
  async chat(request) {
    const sys = typeof request?.system === "string" ? request.system : "";
    if (sys.includes("对话历史压缩器")) return { content: [{ type: "text", text: SUMMARY }], stopReason: "end_turn" };
    mainRequests.push({ system: sys, messages: request?.messages });
    return { content: [{ type: "text", text: "（桩答复）" }], stopReason: "end_turn" };
  },
};
const afterFold = [];
const result = await runToolLoop({
  provider, store,
  capabilities: { hooks: { onAfterFold: (p) => afterFold.push({ foldedRounds: p?.foldedRounds, foldedRoundRange: p?.foldedRoundRange }) } },
  tools: [], executeTool: async () => JSON.stringify({ status: "no_tool" }),
  config: {
    tuning: { maxTokens: 1024 }, metadata: { toolContext: {} },
    run: { runId, maxRounds: 2, resume: true, persistence: "required", stallDetection: false },
    input: { system: "一次性记忆问答评测。只依据能看到的内容作答。" },
    folding: { context: { budgetTokens: BUDGET_TOKENS, keepRounds: 4, task: "1046", maxSummaryTokens: 2000, summarizerTimeoutMs: 60_000, summarizerBudgetMs: 300_000 }, toolResultTtl: 8 },
  },
});

const stats = result?.compactionStats ?? [];
const totalFolded = stats.reduce((a, s) => a + (Number(s?.foldedRounds) || 0), 0);
console.log("=== 账本口径 ===");
console.log(`策略那一折 onAfterFold: ${JSON.stringify(afterFold)}`);
console.log(`落账 compactionStats.foldedRounds 合计=${totalFolded}（真被折轮数，修前=24）`);

const ledgerRows = await store.load(runId);
const payloadRows = ledgerRows.filter((r) => Array.isArray(r?.foldedPayload) && r.foldedPayload.length > 0);
const payloadBlob = JSON.stringify(payloadRows.map((r) => r.foldedPayload));
console.log(`\n真账本 store.load 轮载体行的 foldedPayload：带 foldedPayload 的行数=${payloadRows.length} `
  + `哨兵在 foldedPayload 里=${payloadBlob.includes(SENTINEL)} 数值在=${payloadBlob.includes("77193")}`);
const factsRows = ledgerRows.filter((r) => r?.foldedFacts).map((r) => {
  const f = r.foldedFacts; const inc = f.increment ?? f;
  return { round: r.round, from: inc.from ?? f.from, to: inc.to ?? f.to, rounds: inc.rounds ?? f.rounds, partialRound: inc.partialRound ?? f.partialRound ?? null };
});
console.log(`折叠事实(区间/partialRound)：${JSON.stringify(factsRows)}`);

let nineCol = [];
try { nineCol = await store.loadFolds(runId) ?? []; } catch { nineCol = []; }
console.log(`\n九列表(loadFolds)：${JSON.stringify(nineCol.map((r) => ({ cutRound: r.cutRound, fromRound: r.fromRound, rounds: r.rounds, desc: String(r.description ?? "").slice(0, 40) })))}`);

const last = mainRequests[mainRequests.length - 1] ?? null;
const win = last ? (last.system ?? "") + "\n" + (last.messages ?? []).map((m) => contentText(m.content)).join("\n") : "";
console.log(`\n=== 窗口 ===`);
console.log(`发给模型的窗口含 verbatim 哨兵=${win.includes(SENTINEL)}（不注入是允许的口径）`);
console.log(`窗口 history 表覆盖被折轮次=${/第\s*1\s*[–-]\s*13\s*轮/.test(win) ? "是（第 1–13 轮）" : "否"}`);

const { executeTool } = createBuiltinRecallTools({ readLedgerRows: () => store.load(runId) });
const grep = JSON.parse(String(await executeTool({ name: "recall_read", input: { pattern: SENTINEL, fromRound: 1, toRound: 20 } })));
console.log(`\n=== 逐字取回 ===`);
console.log(`recall_read grep "${SENTINEL}"：status=${grep.status} 取回含哨兵=${JSON.stringify(grep).includes(SENTINEL)} 含数值=${JSON.stringify(grep).includes("77193")}`);
