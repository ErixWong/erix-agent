// @ts-check
// 261202-13：**直接**测回忆子代理的能力——绕过主模型「要不要调工具」这一层。
//
// 为什么需要它：语义评测里主模型经常**一次 recall_ask 都不调**（直接从摘要作答），
// 于是测出来的是「模型不搜」，不是「子代理搜不到」。这里对同一份归档、同一批题，
// 直接调 `recall_ask`，两组对照：
//   · scan     = `recallScanOnly:true`（子代理只有 slice，顺序读）
//   · targeted = 缺省（子代理 grep 优先，没抓手才 slice）
// 判定：答案含 answerLiteral，且至少一条 evidenceRefs 指到 factRound 附近。

import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { createOpenAIProvider, createRecallAskTool } from "../src/index.js";
import { generateFixture } from "./recall-semantic-fixture.mjs";

const HEADER = /^\[round_no=(\d+) msg_seq=(\d+)\] ([\s\S]*)$/;

function buildRows(text, runId) {
  /** @type {Map<number,string[]>} */
  const byRound = new Map();
  /** @type {{round:number,text:string}|null} */
  let cur = null;
  const flush = () => {
    if (cur === null) return;
    if (!byRound.has(cur.round)) byRound.set(cur.round, []);
    byRound.get(cur.round)?.push(cur.text);
    cur = null;
  };
  for (const line of text.split("\n")) {
    const m = HEADER.exec(line);
    if (m !== null) { flush(); cur = { round: Number(m[1]), text: m[3] }; }
    else if (cur !== null) { cur.text += "\n" + line; }
  }
  flush();
  return [...byRound.keys()].sort((a, b) => a - b).map((round) => ({
    round,
    dedupKey: `${runId}:round:${round}`,
    messages: (byRound.get(round) ?? []).map((t) => ({ role: "assistant", content: t })),
  }));
}

function readSlot(name) {
  const configPath = path.join(os.homedir(), ".erix", "config.json");
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const slot = cfg?.slots?.[name];
  if (!slot?.endpoint || !slot?.model || !slot?.apiKey) throw new Error(`slot ${name} 不完整`);
  return slot;
}

function makeProvider(slot, { maxTokens, timeoutMs }) {
  const base = createOpenAIProvider({
    endpoint: slot.endpoint, apiKey: slot.apiKey, model: slot.model,
    ...(slot.reasoning_effort === undefined ? {} : { reasoning_effort: slot.reasoning_effort }),
    requestTimeoutMs: timeoutMs,
  });
  return {
    async chat(/** @type {any} */ request) {
      return base.chat({ ...request, maxTokens });
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: "/tmp/recall-scan-probe.json" },
      "max-tokens": { type: "string", default: "8192" },
      "timeout-ms": { type: "string", default: "180000" },
      questions: { type: "string", default: "10" },
    },
  });
  const maxTokens = Number(values["max-tokens"]);
  const timeoutMs = Number(values["timeout-ms"]);
  const limit = Number(values.questions);

  const { text, manifest } = generateFixture({});
  const rows = buildRows(text, "recall-scan-probe");
  const slot = readSlot("default");
  const provider = makeProvider(slot, { maxTokens, timeoutMs });
  const tool = createRecallAskTool({ readLedgerRows: async () => rows });

  const questions = (manifest?.questions ?? []).slice(0, limit);
  /** @type {any[]} */
  const results = [];

  for (const q of questions) {
    /** @type {Record<string, any>} */
    const row = { id: q.id, question: q.question, answerLiteral: q.answerLiteral, factRound: q.factRound };
    for (const mode of ["scan", "targeted"]) {
      // 预算必须放开：缺省 budgetTokens=32000 / maxToolCalls=6，而顺序读一份 129k 的归档
      // 至少要 9 次 slice × 15k ⇒ 缺省下必然 budget_exhausted（那不是能力问题，是预算问题）。
      const ctx = { recallProvider: provider, recallTimeoutMs: timeoutMs, recallProtocol: "subagent",
        recallSubagentBudgetTokens: 1200000, recallSubagentMaxToolCalls: 60,
        ...(mode === "scan" ? { recallScanOnly: true } : {}) };
      const started = Date.now();
      let parsed = null; let error = null;
      try {
        const raw = await tool.executeTool({
          name: "recall_ask",
          input: { question: q.question, fromRound: 1, toRound: manifest.rounds },
          context: ctx,
        });
        parsed = JSON.parse(String(raw));
      } catch (err) {
        error = String(/** @type {any} */ (err)?.message ?? err).slice(0, 300);
      }
      const answer = typeof parsed?.answer === "string" ? parsed.answer : "";
      const refs = Array.isArray(parsed?.evidenceRefs) ? parsed.evidenceRefs : [];
      const rounds = refs.map((/** @type {any} */ r) => r?.round_no).filter((/** @type {any} */ n) => Number.isFinite(n));
      const nearFact = rounds.some((/** @type {number} */ n) => Math.abs(n - q.factRound) <= 5);
      row[mode] = {
        status: parsed?.status ?? (error ? "exception" : "unknown"),
        reason: parsed?.reason ?? null,
        answer: answer.slice(0, 300),
        containsAnswer: answer.includes(q.answerLiteral),
        refRounds: rounds.slice(0, 8),
        pointsFact: nearFact,
        verdict: answer.includes(q.answerLiteral) && nearFact ? "PASS"
          : answer.includes(q.answerLiteral) ? "LUCKY" : "FAIL",
        ms: Date.now() - started,
        error,
      };
      process.stdout.write(`  ${q.id} ${mode}: ${row[mode].verdict} status=${row[mode].status} refs=${JSON.stringify(rounds.slice(0, 4))}\n`);
    }
    results.push(row);
    writeFileSync(values.out, JSON.stringify({ schema: "recall-scan-probe/v1", results }, null, 2));
  }

  const tally = (/** @type {string} */ mode) => {
    const c = { PASS: 0, LUCKY: 0, FAIL: 0 };
    for (const r of results) c[r[mode].verdict] += 1;
    return c;
  };
  const summary = { scan: tally("scan"), targeted: tally("targeted"), questions: results.length };
  writeFileSync(values.out, JSON.stringify({ schema: "recall-scan-probe/v1", summary, results }, null, 2));
  process.stdout.write(`\nscan=${JSON.stringify(summary.scan)} targeted=${JSON.stringify(summary.targeted)}\n`);
  return 0;
}

main().then((code) => process.exit(code ?? 0)).catch((err) => {
  process.stderr.write(`FATAL ${err?.stack ?? err}\n`);
  process.exit(1);
});
