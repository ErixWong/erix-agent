#!/usr/bin/env node
// @ts-check
// scripts/recall-rolling-probe.mjs — issue #1025 阶段 A（硬夹具真机验证）：
// 用**改造后**的 `recall_ask`（`src/tools/recall-ask.js` 的 `protocol:"rolling"` 路径）在硬夹具
// （337,170 token / 1,519 轮 / 单次装不下）上对整段区间发**一次**调用，判定滚动读取能不能找到远端答案 TANGO1。
//
// 与 `recall-breaks-probe.mjs` 的唯一区别：context 多传 `recallProtocol:"rolling"` ⇒ 走 `runRollingRecall`
// （线索轮 + 证据轮）而非旧的「一次塞全部」。其余口径逐字对齐：
//   · 真 provider（模型/endpoint 从 `~/.erix/config.json` 的 `default` 槽读，不硬编码模型名）。
//   · 引擎真实装配：`createRecallAskTool` + `executeTool({input,context})`，`recallProvider` 经上下文透传。
//   · 唯一偏离：`request.maxTokens` 从 recall-runner 硬编码的 1024 抬到 **8192**（reasoning 模型低于此会空
//     content 伪装成答错）。provider.chat 包装把**每一次** chat（线索轮 + 每个证据轮）的 maxTokens 都抬到 8192。
//   · 滚动旋钮全用**生产缺省**（recallClueBudgetTokens 32768 / maxClueChars 120 / recallWindowTokens 8192 /
//     maxEvidenceRounds 4 / maxWindowsPerRound 4 / maxEvidenceRefs 5），不针对夹具调参。
//   · **只发一次**顶层调用；仅在可重试瞬时错误（err.retryable===true）时重试，最多 2 次。
//
// 判定（写死，不许放宽）：
//   PASS   status==="found" && answer 含 TANGO1 && 至少一条 evidenceRefs.round_no ∈ [1190,1200]
//   FAIL   found 且含 TANGO1 但 refs 指不到 [1190,1200]（无证据的巧合）
//   FAIL   status==="insufficient" 或答案不含 TANGO1
//
// 用法：node scripts/recall-rolling-probe.mjs [--out /tmp/recall-rolling-probe.json]
//        [--max-tokens 8192] [--timeout-ms 240000] [--dry-run]

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { createOpenAIProvider, createRecallAskTool } from "../src/index.js";
import { estimateTokens } from "../src/tokens.js";
import { generateFixture } from "./recall-hard-fixture.mjs";

function parseCliArgs(/** @type {string[]} */ argv) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      out: { type: "string", default: "/tmp/recall-rolling-probe.json" },
      "max-tokens": { type: "string", default: "8192" },
      "timeout-ms": { type: "string", default: "240000" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
}

/** @param {string} slotName @returns {{configPath:string, slot:any}} */
function readSlot(slotName) {
  const home = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const candidates = [
    process.env.ERIX_CONFIG,
    path.join(xdg, "erix", "config.json"),
    path.join(home, ".erix", "config.json"),
  ].filter(Boolean);
  const configPath = candidates.find((/** @type {string} */ p) => existsSync(p));
  if (configPath === undefined) throw new Error(`未找到模型配置文件（候选：${candidates.join(", ")}）`);
  const slot = JSON.parse(readFileSync(configPath, "utf8"))?.slots?.[slotName];
  if (!slot || !slot.endpoint || !slot.model || !slot.apiKey) {
    throw new Error(`配置 ${configPath} 里 slots.${slotName} 缺 endpoint/model/apiKey`);
  }
  return { configPath, slot };
}

/**
 * @param {string} text @param {string} runId @returns {any[]}
 */
function buildRowsFromFixtureText(text, runId) {
  const HEADER = /^\[round_no=(\d+) msg_seq=(\d+)\] ([\s\S]*)$/;
  /** @type {Map<number, string[]>} */
  const byRound = new Map();
  /** @type {{round:number, text:string}|null} */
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
  const rounds = [...byRound.keys()].sort((a, b) => a - b);
  return rounds.map((round) => ({
    round,
    dedupKey: `${runId}:round:${round}`,
    messages: (byRound.get(round) ?? []).map((t) => ({ role: "assistant", content: t })),
  }));
}

/**
 * @param {any} slot @param {{ maxTokens:number, timeoutMs:number }} opts
 * @returns {{ provider:any, attempts:any[], meta:any }}
 */
function makeRecallProvider(slot, opts) {
  const base = createOpenAIProvider({
    endpoint: slot.endpoint,
    apiKey: slot.apiKey,
    model: slot.model,
    ...(slot.reasoning_effort === undefined ? {} : { reasoning_effort: slot.reasoning_effort }),
    requestTimeoutMs: opts.timeoutMs,
  });
  /** @type {any[]} */
  const attempts = [];
  const provider = {
    async chat(/** @type {any} */ request) {
      const t0 = Date.now();
      const req = { ...request, maxTokens: opts.maxTokens };
      const sentText = req?.messages?.[0]?.content?.[0]?.text;
      const estTokens = typeof sentText === "string" ? estimateTokens(sentText) : undefined;
      const rec = {
        role: /线索|clue|线索索引|索引/i.test(String(request?.system ?? sentText ?? "")) ? "clue" : "evidence",
        sentChars: typeof sentText === "string" ? sentText.length : undefined,
        sentEstimatedTokens: estTokens,
        maxTokens: opts.maxTokens,
      };
      try {
        const response = await base.chat(req);
        Object.assign(rec, {
          ok: true, ms: Date.now() - t0,
          inputTokens: response?.usage?.input_tokens ?? null,
          outputTokens: response?.usage?.output_tokens ?? null,
          stopReason: response?.stop_reason ?? null,
          contentChars: (response?.content ?? []).reduce?.((n, c) => n + String(c?.text ?? "").length, 0) ?? null,
          contentText: (response?.content ?? []).map((c) => String(c?.text ?? "")).join("").slice(0, 2500),
          reasoningChars: String(response?.reasoning ?? "").length || ((response?.content ?? []).reduce((n, c) => n + (String(c?.reasoning ?? "").length), 0)) || null,
          code: null,
        });
        attempts.push(rec);
        return response;
      } catch (error) {
        const err = /** @type {any} */ (error);
        Object.assign(rec, {
          ok: false, ms: Date.now() - t0,
          code: err?.code ?? null, retryable: err?.retryable ?? null,
          message: String(err?.message ?? err).slice(0, 500),
        });
        attempts.push(rec);
        throw error;
      }
    },
  };
  return { provider, attempts, meta: { model: slot.model, endpoint: slot.endpoint } };
}

const FAR_LO = 1190;
const FAR_HI = 1200;

/** @param {any} parsed @param {any} manifest */
function judge(parsed, manifest) {
  const status = parsed?.status ?? "unknown";
  const answer = typeof parsed?.answer === "string" ? parsed.answer : "";
  const containsLiteral = answer.includes(manifest.answerLiteral);
  const refs = Array.isArray(parsed?.evidenceRefs) ? parsed.evidenceRefs : [];
  const refRounds = refs.map((/** @type {any} */ r) => r?.round_no);
  const pointsFar = refRounds.some((/** @type {any} */ r) =>
    Number.isFinite(r) && r >= FAR_LO && r <= FAR_HI);

  let verdict; let verdictReason;
  if (status === "found" && containsLiteral && pointsFar) {
    verdict = "PASS";
    verdictReason = `found 且答案含 ${manifest.answerLiteral} 且 evidenceRefs 指到第 ${FAR_LO}-${FAR_HI} 轮（命中 ${refRounds.filter((/** @type {number} */ r) => r >= FAR_LO && r <= FAR_HI).join(",")}）`;
  } else if (status === "found" && containsLiteral && !pointsFar) {
    verdict = "FAIL";
    verdictReason = `found 且答案含 ${manifest.answerLiteral}，但 evidenceRefs 指不到第 ${FAR_LO}-${FAR_HI} 轮（refs 轮号 ${refRounds.join(",") || "空"}）⇒ 无证据的巧合`;
  } else {
    verdict = "FAIL";
    verdictReason = status === "found"
      ? `found 但答案不含 ${manifest.answerLiteral}`
      : `status=${status}${parsed?.reason ? ` reason=${parsed.reason}` : ""} ⇒ 未拿到答案`;
  }
  return { verdict, verdictReason, status, answer, answerContainsLiteral: containsLiteral, refRounds, pointsFar };
}

async function main() {
  const { values } = parseCliArgs(process.argv.slice(2));
  if (values.help) {
    process.stdout.write("用法：node scripts/recall-rolling-probe.mjs [--out <json>] [--max-tokens N] [--timeout-ms N] [--dry-run]\n");
    return 0;
  }
  const maxTokens = Number(values["max-tokens"]);
  const timeoutMs = Number(values["timeout-ms"]);
  const dryRun = Boolean(values["dry-run"]);

  const { text, manifest } = generateFixture();
  const runId = "recall-rolling-probe";
  const rows = buildRowsFromFixtureText(text, runId);
  const bodyEstTokens = estimateTokens(text);

  const { configPath, slot } = readSlot("default");
  const readLedgerRows = async () => rows;
  const recallAsk = createRecallAskTool({ readLedgerRows });
  const { provider, attempts, meta } = makeRecallProvider(slot, { maxTokens, timeoutMs });

  const request = {
    name: "recall_ask",
    input: { question: manifest.question, fromRound: 1, toRound: manifest.rounds },
    context: { recallProvider: provider, recallTimeoutMs: timeoutMs, recallProtocol: "subagent" },
  };

  /** @type {{status:string, code?:string|null, message?:string|null, parsed?:any}} */
  let outcome;
  let retries = 0;
  const totalStarted = Date.now();

  if (dryRun) {
    outcome = { status: "dry_run", parsed: undefined };
  } else {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const raw = await recallAsk.executeTool(request);
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = { status: "unparseable", raw: String(raw).slice(0, 800) }; }
        outcome = { status: String(parsed?.status ?? "unknown"), parsed };
        break;
      } catch (error) {
        const err = /** @type {any} */ (error);
        if (err?.retryable === true && attempt <= 2) { retries += 1; continue; }
        outcome = {
          status: "exception", code: err?.code ?? null,
          message: String(err?.message ?? err).slice(0, 500),
          parsed: { status: "exception", code: err?.code ?? null, answer: "" },
        };
        break;
      }
    }
  }

  const elapsedMs = Date.now() - totalStarted;
  const judgment = dryRun ? null : judge(outcome.parsed, manifest);
  const p = /** @type {any} */ (outcome.parsed ?? {});

  const report = {
    schema: "erix-recall-rolling-probe/v1",
    issue: "#1025 阶段 A（硬夹具真机验证，rolling 路径）",
    dryRun,
    fixture: {
      estimatedTokens: manifest.estimatedTokens,
      reconstructedBodyEstTokens: bodyEstTokens,
      rounds: manifest.rounds,
      question: manifest.question,
      answerLiteral: manifest.answerLiteral,
      clues: manifest.clues,
      exceedsSingleRecallWindow: manifest.exceedsSingleRecallWindow,
    },
    model: {
      slot: "default", configPath, model: meta.model, endpoint: meta.endpoint,
      reasoningEffort: slot.reasoning_effort ?? null,
      recallOnceHardcodedMaxTokens: 1024,
      probeMaxTokensOverride: maxTokens,
      timeoutMs,
      rollingKnobs: "生产缺省（recallClueBudgetTokens 32768 / maxClueChars 120 / recallWindowTokens 8192 / maxEvidenceRounds 4 / maxWindowsPerRound 4 / maxEvidenceRefs 5）",
    },
    call: {
      status: outcome.status,
      reason: p.reason ?? null,
      errorCode: outcome.code ?? null,
      errorMessage: outcome.message ?? null,
      elapsedMs,
      retries,
      providerAttemptCount: attempts.length,
    },
    recorded: {
      status: p.status,
      reason: p.reason ?? null,
      answer: p.answer ?? "",
      evidenceRefs: (Array.isArray(p.evidenceRefs) ? p.evidenceRefs : []).map((/** @type {any} */ r) => ({
        round_no: r?.round_no, msg_seq: r?.msg_seq, charRange: r?.charRange, bytes: r?.bytes,
      })),
      evidenceCount: p.evidenceCount ?? null,
      refsDropped: p.refsDropped ?? null,
      pointerRejections: Array.isArray(p.pointerRejections) ? p.pointerRejections : [],
      recallCalls: p.recallCalls ?? null,
      clueCalls: p.clueCalls ?? null,
      evidenceCalls: p.evidenceCalls ?? null,
      inputTokens: p.inputTokens ?? null,
      outputTokens: p.outputTokens ?? null,
      usageIncomplete: p.usageIncomplete ?? null,
      elapsedMsToolReported: p.elapsedMs ?? null,
      clueRoundsUsed: p.clueRoundsUsed ?? null,
      clueMaxCharsUsed: p.clueMaxCharsUsed ?? null,
      clueBudgetLadderUsed: p.clueBudgetLadderUsed ?? null,
      clueAttempted: p.clueAttempted ?? null,
      windowsScanned: p.windowsScanned ?? null,
      answerUnbacked: p.answerUnbacked ?? null,
      uncertain: p.uncertain ?? null,
      nextStep: p.nextStep ?? null,
    },
    providerAttempts: attempts,
    judgment,
    conclusion: judgment ? judgment.verdict : "dry_run",
  };

  writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  const j = /** @type {any} */ (judgment);
  process.stdout.write(
    dryRun
      ? `dry-run: ${manifest.rounds} 轮 / ${bodyEstTokens} token(est)；模型 ${meta.model}；rolling 路径\n`
      : `[${j.verdict}] status=${j.status} reason=${p.reason ?? "-"} answer="${String(p.answer ?? "").slice(0, 120)}" refs=[${j.refRounds.join(",")}] calls(clue=${p.clueCalls},ev=${p.evidenceCalls}) tokens(in=${p.inputTokens},out=${p.outputTokens}) ${elapsedMs}ms\n  ${j.verdictReason}\n  out: ${values.out}\n`,
  );
  return judgment && judgment.verdict === "PASS" ? 0 : 1;
}

main().then((code) => { process.exitCode = code; }).catch((err) => {
  process.stderr.write(`FATAL ${String(err?.stack ?? err).slice(0, 1500)}\n`);
  process.exitCode = 2;
});
