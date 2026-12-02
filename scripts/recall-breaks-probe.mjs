#!/usr/bin/env node
// @ts-check
// scripts/recall-breaks-probe.mjs — issue #1025 第 2 步（闸门）：证明**现有** `recall_ask` 在硬夹具上真的会坏。
//
// 唯一目的：验证 `recall_ask` 一次塞全部区间（`src/tools/recall-ask.js:126-150` 走 `collectRoundMessagesInRange`
// → `buildRecallRequest`，`contextWindowTokens` 未声明 ⇒ **不截断**、输入侧无上限）在 **337,170 token / 1,519 轮**
// 的正文上**会失败**。
//
// 诚实纪律（不许为了「证明会坏」构造不公平的调用）：
//   · 用**真的** provider（模型/endpoint 从 `~/.erix/config.json` 的 `default` 槽读，不硬编码模型名）。
//   · 走的是引擎真实的装配路径：`createRecallAskTool` + `executeTool({input,context})`，`recallProvider`
//     经工具上下文透传；**不传** `recallContextWindowTokens` ⇒ 与真实「无上限」调用逐字同一条代码路径。
//   · 唯一的偏离：把 `request.maxTokens` 从 `recall-runner` 硬编码的 1024 抬到 **8192**——reasoning 模型
//     在 1024 下会把 token 全烧在推理上、返回**空 content**（污染「答对/答错」的判读）。这**只放宽输出**，
//     不碰输入侧（输入侧无上限正是被测对象），因此不会让「会不会坏」变得更容易过。偏离量在此写明。
//   · **只发一次**模型调用；仅在**可重试的瞬时错误**（网络 / 超时 / 5xx / 限流，即 `err.retryable===true`）
//     时重试，最多 2 次；`context_window_exceeded` / `invalid_request` 这类**确定性**失败不重试。
//
// 离线生成：直接调 `scripts/recall-hard-fixture.mjs` 的 `generateFixture()`（零网络、确定性），
// 校验 sha256 与入库清单一致，再把正文按轮切回 `collectRoundMessagesInRange` 期待的账本行形状。
//
// 用法：node scripts/recall-breaks-probe.mjs [--out /tmp/recall-breaks-probe.json] [--max-tokens 8192]
//        [--timeout-ms 180000] [--dry-run]   （--dry-run：不调模型，只装配 + 打印将发的请求规模）

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { createOpenAIProvider, createRecallAskTool } from "../src/index.js";
import { estimateTokens } from "../src/tokens.js";
import { generateFixture } from "./recall-hard-fixture.mjs";

// ───────────────────────────────────────────────────────────────── 参数

function parseCliArgs(/** @type {string[]} */ argv) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      out: { type: "string", default: "/tmp/recall-breaks-probe.json" },
      "max-tokens": { type: "string", default: "8192" },
      "timeout-ms": { type: "string", default: "180000" },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
}

// ───────────────────────────────────────────────────────────────── config（照 recall-eval.mjs，不硬编码模型名）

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
  if (configPath === undefined) {
    throw new Error(`未找到模型配置文件（候选：${candidates.join(", ")}）`);
  }
  const slot = JSON.parse(readFileSync(configPath, "utf8"))?.slots?.[slotName];
  if (!slot || !slot.endpoint || !slot.model || !slot.apiKey) {
    throw new Error(`配置 ${configPath} 里 slots.${slotName} 缺 endpoint/model/apiKey`);
  }
  return { configPath, slot };
}

// ───────────────────────────────────────────────────────────────── 正文 → 账本行
// 行形状口径**现读源码确认**（`src/store/message-rows.js#positionOfRowMessage` / `src/tools/recall.js#collectRoundMessagesInRange`）：
//   · 轮载体行：`row.round`（轮号）+ 非空 `row_key`（`rowKey(row)=dedupKey ?? roundKey`）+ `row.messages`；
//     非消息行（`kind !== "message"`）⇒ `msg_seq = MSG_SEQ_CARRIER_BASE(2^31) + 该行内下标`。
//   · 消息正文：`messageTextUnits` 读 `message.content`（string 或 `[{type:"text",text}]`）或 `message.text`。
// 夹具正文每行首是 `[round_no=N msg_seq=M] 正文`（**多行消息**的续行不带行首，共 592 条）；据此把每条消息
// 的**去头正文**装回所属轮的一条载体行里，`round_no`/顺序与夹具逐字一致 ⇒ 远端线索仍落在第 1195 轮。

/**
 * @param {string} text 夹具正文（含行首标注）
 * @param {string} runId 行 key 前缀
 * @returns {any[]} 载体行数组（`readLedgerRows()` 的返回形态）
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
    if (m !== null) {
      flush();
      cur = { round: Number(m[1]), text: m[3] };
    } else if (cur !== null) {
      // 续行（多行消息体）——逐字接回上一条消息，保留换行。
      cur.text += "\n" + line;
    }
  }
  flush();

  const rounds = [...byRound.keys()].sort((a, b) => a - b);
  return rounds.map((round) => ({
    round,
    // `dedupKey` 以 `:round:<N>` 结尾、非空即可（`rowKey` 只取它当行身份）；一轮一条载体行。
    dedupKey: `${runId}:round:${round}`,
    messages: (byRound.get(round) ?? []).map((t) => ({ role: "assistant", content: t })),
  }));
}

// ───────────────────────────────────────────────────────────────── 真 provider（带计量 + 一次调用的偏离）

/**
 * @param {any} slot
 * @param {{ maxTokens: number, timeoutMs: number }} opts
 * @returns {{ provider: any, attempts: any[], meta: any }}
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
    // recall-runner 会调 `evaluator.chat(request)`（provider 有 `chat`）。
    async chat(/** @type {any} */ request) {
      const t0 = Date.now();
      // 唯一偏离：把 `maxTokens` 从 recall-runner 硬编码的 1024 抬到 opts.maxTokens（只放宽输出）。
      const req = { ...request, maxTokens: opts.maxTokens };
      const sentText = req?.messages?.[0]?.content?.[0]?.text;
      const estTokens = typeof sentText === "string" ? estimateTokens(sentText) : undefined;
      const rec = {
        sentChars: typeof sentText === "string" ? sentText.length : undefined,
        sentEstimatedTokens: estTokens,
      };
      try {
        const response = await base.chat(req);
        Object.assign(rec, {
          ok: true,
          ms: Date.now() - t0,
          inputTokens: response?.usage?.input_tokens ?? null,
          outputTokens: response?.usage?.output_tokens ?? null,
          stopReason: response?.stop_reason ?? null,
          code: null,
        });
        attempts.push(rec);
        return response;
      } catch (error) {
        const err = /** @type {any} */ (error);
        Object.assign(rec, {
          ok: false,
          ms: Date.now() - t0,
          code: err?.code ?? null,
          retryable: err?.retryable ?? null,
          message: String(err?.message ?? err).slice(0, 500),
        });
        attempts.push(rec);
        throw error;
      }
    },
  };
  return { provider, attempts, meta: { model: slot.model, endpoint: slot.endpoint } };
}

// ───────────────────────────────────────────────────────────────── 判定

const NEAR_ROUND_TOLERANCE = 30;

/**
 * @param {any} parsed recall_ask 返回的 JSON（found 或 envelope）
 * @param {any} manifest 夹具清单
 * @param {any[]} attempts provider 计量
 * @returns {Record<string, any>}
 */
function judge(parsed, manifest, attempts) {
  const status = parsed?.status ?? "unknown";
  const answer = typeof parsed?.answer === "string" ? parsed?.answer : "";
  const answerLiteral = manifest.answerLiteral;
  const containsLiteral = answer.includes(answerLiteral);
  const distractorsHit = (manifest.distractors ?? [])
    .filter((/** @type {any} */ d) => answer.includes(d.wrongAnswer))
    .map((/** @type {any} */ d) => d.wrongAnswer);

  const farRound = manifest?.clues?.far?.round_no;
  const nearRound = manifest?.clues?.near?.round_no;
  const refs = Array.isArray(parsed?.evidenceRefs) ? parsed.evidenceRefs : [];
  const refRounds = refs.map((/** @type {any} */ r) => r?.round_no);
  const pointsFar = typeof farRound === "number"
    && refRounds.some((/** @type {any} */ r) => Number.isFinite(r) && Math.abs(r - farRound) <= NEAR_ROUND_TOLERANCE);
  const pointsNearOnly = refRounds.length > 0 && !pointsFar;

  /** @type {"holds"|"fails"|"coincidence"} */
  let verdict;
  /** @type {string} */
  let verdictReason;

  const threw = status === "exception";
  if (threw || (status !== "found" && status !== "no_match")) {
    verdict = "holds";
    verdictReason = `status=${status}${parsed?.code ? ` code=${parsed.code}` : ""} ⇒ 单次 recall_ask 没能完成一次有效回忆`;
  } else if (status === "no_match") {
    // recall_ask 本身不产 no_match；防御分支
    verdict = "holds";
    verdictReason = "status=no_match ⇒ 未能定位答案";
  } else {
    // status === found
    if (!containsLiteral) {
      verdict = "holds";
      verdictReason = `status=found 但答案不含 ${answerLiteral}${distractorsHit.length ? `（抓到干扰项 ${distractorsHit.join("/")}）` : ""} ⇒ 静默答错`;
    } else if (pointsFar) {
      verdict = "fails";
      verdictReason = `status=found、答案含 ${answerLiteral}、且 evidenceRefs 指到远端第 ${farRound} 轮附近 ⇒ 现有实现能扛`;
    } else {
      verdict = "coincidence";
      verdictReason = `status=found、答案含 ${answerLiteral}，但 evidenceRefs ${refRounds.length === 0 ? "为空" : `只指近端/非远端轮（${refRounds.join(",")}）`} ⇒ 无证据的巧合，前提仍成立`;
    }
  }

  return {
    status,
    answer,
    answerUnbacked: parsed?.answerUnbacked,
    uncertain: parsed?.uncertain,
    evidenceRefCount: refs.length,
    evidenceCount: parsed?.evidenceCount,
    refRounds,
    pointerCount: Array.isArray(parsed?.pointers) ? parsed.pointers.length : 0,
    pointerRounds: (Array.isArray(parsed?.pointers) ? parsed.pointers : []).map((/** @type {any} */ p) => p?.round),
    pointerRejectionCount: Array.isArray(parsed?.pointerRejections) ? parsed.pointerRejections.length : 0,
    answerContainsLiteral: containsLiteral,
    distractorsHit,
    farClueRound: farRound,
    nearClueRound: nearRound,
    evidencePointsToFarRound: pointsFar,
    evidenceNearRoundOnly: pointsNearOnly,
    verdict,
    verdictReason,
    tokens: {
      input: attempts.length > 0 ? attempts[attempts.length - 1].inputTokens ?? null : null,
      output: attempts.length > 0 ? attempts[attempts.length - 1].outputTokens ?? null : null,
    },
    errorCode: status === "exception" ? parsed?.code ?? null : null,
    attemptsCount: attempts.length,
  };
}

// ───────────────────────────────────────────────────────────────── main

async function main() {
  const { values } = parseCliArgs(process.argv.slice(2));
  if (values.help) {
    process.stdout.write("用法：node scripts/recall-breaks-probe.mjs [--out <json>] [--max-tokens N] [--timeout-ms N] [--dry-run]\n");
    return 0;
  }
  const maxTokens = Number(values["max-tokens"]);
  const timeoutMs = Number(values["timeout-ms"]);
  const dryRun = Boolean(values["dry-run"]);

  // 1) 离线生成夹具 + 校验确定性（sha256 对齐入库清单）
  const { text, manifest } = generateFixture();
  const checkedInManifest = JSON.parse(readFileSync(
    new URL("./recall-hard-fixture.json", import.meta.url), "utf8",
  ));
  const shaMatches = manifest.sha256 === checkedInManifest.sha256;
  const bodyPath = "/tmp/recall-hard-fixture.txt";
  writeFileSync(bodyPath, text, "utf8");

  // 2) 正文 → 账本行
  const runId = "recall-breaks-probe";
  const rows = buildRowsFromFixtureText(text, runId);
  const reconstructedRounds = rows.length;
  const reconstructedMessages = rows.reduce((n, r) => n + r.messages.length, 0);
  // 校验：重建后 recall_ask 会装入的规模（用同一估算器直接对整段正文估，权威口径同 manifest）
  const bodyEstTokens = estimateTokens(text);

  const { configPath, slot } = readSlot("default");

  const readLedgerRows = async () => rows;
  const recallAsk = createRecallAskTool({ readLedgerRows });
  const { provider, attempts, meta } = makeRecallProvider(slot, { maxTokens, timeoutMs });

  // 引擎真实装配：端口经工具上下文透传；**不传 recallContextWindowTokens** ⇒ 走「输入侧无上限」路径。
  const request = {
    name: "recall_ask",
    input: { question: manifest.question, fromRound: 1, toRound: manifest.rounds },
    context: { recallProvider: provider, recallTimeoutMs: timeoutMs },
  };

  /** @type {{status:string, code?:string|null, message?:string|null, parsed?:any}} */
  let outcome;
  let retries = 0;
  const totalStarted = Date.now();

  if (dryRun) {
    outcome = { status: "dry_run", parsed: undefined };
  } else {
    // 一次调用；仅在可重试瞬时错误上重试（最多 2 次）。
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const raw = await recallAsk.executeTool(request);
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = { status: "unparseable", raw: String(raw).slice(0, 500) }; }
        outcome = { status: String(parsed?.status ?? "unknown"), parsed };
        break; // 拿到确定结论（found/invalid/unavailable/timeout），不重试
      } catch (error) {
        const err = /** @type {any} */ (error);
        const retryable = err?.retryable === true;
        if (retryable && attempt <= 2) {
          retries += 1;
          // 继续下一轮（最多 2 次重试）
          continue;
        }
        outcome = {
          status: "exception",
          code: err?.code ?? null,
          message: String(err?.message ?? err).slice(0, 500),
          parsed: { status: "exception", code: err?.code ?? null, answer: "" },
        };
        break;
      }
    }
  }

  const elapsedMs = Date.now() - totalStarted;
  const judgment = dryRun ? null : judge(outcome.parsed, manifest, attempts);

  const report = {
    schema: "erix-recall-breaks-probe/v1",
    issue: "#1025 step 2 (gate)",
    dryRun,
    fixture: {
      schema: manifest.schema,
      estimatedTokens: manifest.estimatedTokens,
      reconstructedBodyEstTokens: bodyEstTokens,
      rounds: manifest.rounds,
      reconstructedRounds,
      reconstructedMessages,
      reconstructedMessageCountMatches: reconstructedMessages === manifest.messageCount,
      sha256: manifest.sha256,
      shaMatchesCheckedInManifest: shaMatches,
      contextWindowTokens: manifest.contextWindowTokens,
      exceedsSingleRecallWindow: manifest.exceedsSingleRecallWindow,
      question: manifest.question,
      answerLiteral: manifest.answerLiteral,
      clues: manifest.clues,
      bodyPath,
    },
    model: {
      slot: "default",
      configPath,
      model: meta.model,
      endpoint: meta.endpoint,
      reasoningEffort: slot.reasoning_effort ?? null,
      recallOnceHardcodedMaxTokens: 1024,
      probeMaxTokensOverride: maxTokens,
      timeoutMs,
      inputSideCap: "none (recallContextWindowTokens 未传 ⇒ buildRecallRequest 不截断，全文塞入)",
    },
    call: {
      status: outcome.status,
      errorCode: outcome.code ?? null,
      errorMessage: outcome.message ?? null,
      elapsedMs,
      retries,
      providerAttempts: attempts,
    },
    judgment,
    conclusion: judgment === null ? "dry_run" : judgment.verdict,
    conclusionText: judgment === null
      ? "dry-run：未调模型"
      : (judgment.verdict === "fails"
        ? "前提不成立：现有 recall_ask 能扛住 337k 单次调用 ⇒ 建议撤销 #1025"
        : judgment.verdict === "coincidence"
          ? "前提成立（巧合）：答案含字面但无远端证据"
          : "前提成立：现有 recall_ask 在 337k 单次调用上会坏"),
  };

  writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  // 终端一行摘要
  if (dryRun) {
    process.stdout.write(
      `dry-run: 将发 ${manifest.rounds} 轮 / ${bodyEstTokens} token(est) 正文一次塞进 recall_ask（无输入上限）；模型 ${meta.model}\n`,
    );
  } else {
    const j = /** @type {any} */ (judgment);
    process.stdout.write(
      `recall_ask: status=${j.status}${j.errorCode ? ` code=${j.errorCode}` : ""} `
      + `tokens(in/out)=${j.tokens.input ?? "-"}/${j.tokens.output ?? "-"} ${j.attemptsCount}次调用/${retries}重试 ${elapsedMs}ms `
      + `| 含${manifest.answerLiteral}=${j.answerContainsLiteral} 远端证据=${j.evidencePointsToFarRound} refs=${j.evidenceRefCount} `
      + `⇒ ${report.conclusion} (${report.conclusionText})\n`,
    );
  }
  process.stdout.write(`报告: ${values.out}\n`);
  return 0;
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write(`探针自身异常：${err?.stack ?? err}\n`);
    process.exitCode = 1;
  },
);
