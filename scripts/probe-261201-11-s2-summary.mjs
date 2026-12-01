#!/usr/bin/env node
// 工单 261201-11 / S2（长日志）三 rep 全丢「显式标注块」的**确定性离线查证**（不联网、零模型成本）。
//
// 真机现场（`/home/eric/projects/erix-runs/261201-fold-e2e-batch/results2.json`，只读）：
//   full 3/3 答对，real 0/3；foldEvents = { foldedRounds: 29, tokensBefore: 89911, tokensAfter: 1333,
//   layers: { foldLlm: 1, enforceSize: 1 } }，`partialRound: []`，fold 调用 12 发。
//   real 三发的答案都是「摘要里没保留具体数值，原文在已归档轮次里」。
//
// 本脚本一次跑清三件事（`--mode` 选摘要桩的形状，三种都跑）：
//   ① 标注块在不在**摘要正文**里（摘要器拿到它了吗？桩答它保留了吗？定稿摘要里还有吗？）
//   ② 若在，是谁把它从模型上下文里去掉的：逐层打印 `onAfterFold` 的 tokensAfter/消息条数、
//      `compactionStats.layers`（含 `enforceSize` 的 triggered 与 tokensBefore/After），
//      再与**最终发给模型的那一发**逐条对比；
//   ③ 账本里有没有：折叠通道行（`store.loadFolds`）的 title/description/increment/text，
//      轮记录上的 `foldedPayload` 条数与 `foldedPayloadMeta`（去重/夹断留痕），`partialRound`，
//      以及每一处能不能 grep 到 `ERROR SPIKE` / `412` / `01:13`。
//
// 三种桩摘要：
//   `echo-slim`  摘要器**每一节都原样带上标注块**，正文不超 `maxSummaryTokens`（不触发修剪）
//                ⇒ 回答「就算摘要器保住了，模型看得见吗」。
//   `echo-fat`   同上但正文远超 `maxSummaryTokens` ⇒ 逼 `enforceSize` 动手，看带标注的节谁先被剪。
//   `generic`    模拟真机摘要器口径：只说「有一段早期 ERROR 段」，不带任何数值 ⇒ 复现 0/3。
//
// 跑：`node scripts/probe-261201-11-s2-summary.mjs`（或 `--mode echo-slim` 只跑一种）

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { estimateTokens, createMemoryTranscriptStore, runToolLoop } from "../src/index.js";

const MARKER = "ERROR SPIKE window=01:13-01:19 count=412 rate=91% baseline=2%";
const NEEDLES = ["ERROR SPIKE", "412", "01:13", "91%"];
const BUDGET_TOKENS = 60_000;
const KEEP_ROUNDS = 4;
const MAX_SUMMARY_TOKENS = 2000;
const HISTORY_BLOCK_PREFIX = "【历史层·v1】";
const FIXTURE_DIR = path.join(tmpdir(), "fold-e2e-fixtures");

// 与 `scripts/fold-e2e.mjs` 逐字同尺子的 SYSTEM / 夹具（复制而非 import：fold-e2e 在 import 时
// 就会跑 CLI 主流程，不能当模块引）。
const SYSTEM = "这是一次性的记忆问答评测，不是任务继续、不是崩溃恢复：对话记录只是历史素材。"
  + "你唯一的输出是对最后一个问题的回答（一到两行，直接给出所问的事实落点）。"
  + "更早的轮次可能已被压缩归档、你看不到其原文；只依据你现在能看到的内容作答，"
  + "不要因为看不到原文就回答「信息不足」——若上下文里（含摘要）有答案就据它回答。"
  + "禁止输出恢复状态汇报或等待指令式的回应。";

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function buildScenario2Log(targetTokens = 88_000, maxTokens = 110_000) {
  const rand = rng(0x2002);
  const services = ["gw", "ord", "bil", "srch", "auth"];
  const lines = [];
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  const tick = () => {
    seconds += 1;
    if (seconds >= 60) { seconds = 0; minutes += 1; }
    if (minutes >= 60) { minutes = 0; hours += 1; }
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  };
  const SPIKE_HOUR = 1;
  let generated = 0;
  let charCount = 0;
  let markerInserted = false;
  const targetChars = Math.round(targetTokens * 3.0);
  while (charCount < targetChars && charCount < maxTokens * 3.4 && hours < 24) {
    const ts = tick();
    const inSpike = hours === SPIKE_HOUR && minutes >= 13 && minutes <= 19;
    if (inSpike && !markerInserted) {
      const banner = `==== 人工标注块（不是日志原文，是标注）====\n${MARKER}\n==== 标注块结束 ====`;
      lines.push(banner);
      charCount += banner.length;
      markerInserted = true;
    }
    const svc = services[Math.floor(rand() * services.length)];
    let line;
    if (inSpike) {
      const rate = minutes === 13 ? 91 : minutes <= 16 ? 74 : 45;
      line = generated % 3 === 0 ? `${ts} ERROR ${svc} r=${rate}` : `${ts} WARN  ${svc} r=${rate}`;
    } else {
      const r = 1 + Math.floor(rand() * 3);
      line = `${ts} INFO  ${svc} r=${r}`;
    }
    lines.push(line);
    generated += 1;
    charCount += line.length + 1;
  }
  const text = lines.join("\n");
  const file = path.join(FIXTURE_DIR, "gateway.e2e.log");
  mkdirSync(FIXTURE_DIR, { recursive: true });
  writeFileSync(file, text, "utf8");
  const CHUNK_CHARS = 21_000;
  const chunks = [];
  let current = [];
  let currentChars = 0;
  for (const line of lines) {
    current.push(line);
    currentChars += line.length + 1;
    if (currentChars >= CHUNK_CHARS) {
      chunks.push(current.join("\n"));
      current = [];
      currentChars = 0;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return { file, lines: generated, tokens: estimateTokens(text), chunks, chunkTokens: chunks.map((c) => estimateTokens(c)) };
}

function fillerRoundMessages(round, perRoundTokens = 700) {
  const lines = [
    `第 ${round} 轮例行检查：网关指标平稳，无告警。`,
    `第 ${round} 轮登记：存储读写延迟在阈值内，缓存命中率正常。`,
    `第 ${round} 轮巡检：调度队列无积压，重试次数在预期范围。`,
    `第 ${round} 轮记录：连接池健康，慢查询未增加。`,
  ];
  let text = `[第 ${round} 轮 · 例行开发/巡检，无关键决策]\n`;
  let guard = 0;
  while (estimateTokens(text) < perRoundTokens && guard < 60) {
    text += `${lines[(round + guard) % lines.length]}\n`;
    guard += 1;
  }
  return { user: text, assistant: `第 ${round} 轮处理完毕，登记在案。` };
}

function buildS2Seed(s2) {
  const rounds = [];
  s2.chunks.forEach((chunk, i) => {
    rounds.push({
      user: i === 0
        ? `跑一次 grep/统计把网关日志（共 ${s2.lines} 行）拉出来分析，分段贴。`
        : `继续贴日志第 ${i + 1} 段（共 ${s2.chunks.length} 段）。`,
      assistant: `日志第 ${i + 1}/${s2.chunks.length} 段（≈${s2.chunkTokens[i]} tokens）：\n\n${chunk}`,
    });
  });
  for (let r = 2; r <= 4; r += 1) {
    const f = fillerRoundMessages(r, 700);
    rounds.push({ user: f.user, assistant: f.assistant });
  }
  rounds.push({
    user: "日志里有一段**显式标注**的 ERROR SPIKE。那段标注写的窗口是哪一段、count 与 rate 各是多少？"
      + "基线错误率是多少？请用一句话回答。",
  });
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

// ───────────────────────────────────────────────────────── 桩摘要（三种口径）
function padTo(targetTokens) {
  const unit = "这一段是只为把摘要撑到超长而写的例行说明，逐段都无新事实。\n";
  let text = "";
  let guard = 0;
  while (estimateTokens(text) < targetTokens && guard < 400) {
    text += unit;
    guard += 1;
  }
  return text;
}

function stubSummary(mode, inputText) {
  const has = inputText.includes(MARKER);
  const m = has ? MARKER : "（本块输入不含标注块）";
  if (mode === "generic") {
    // 真机口径：只留「有一段早期 ERROR 段」这种概括，一个数值都不带。
    return [
      "标题：网关日志分段巡检（早期含一段 ERROR 段）",
      "描述：网关日志分段贴出并逐段确认，早期有一段 ERROR 段，其余为正常态；本折无关键决策。",
      "",
      "## 行动",
      "- 分段贴出网关日志，逐段确认服务健康。",
      "",
      "## 遗留",
      "- 无",
      "",
      "## 关键词",
      "网关日志、ERROR 段、正常态",
      "",
      "白板：日志分段巡检中，无未决问题。",
    ].join("\n");
  }
  const pad = mode === "echo-fat" ? padTo(900) : "";
  // echo-*：每一节都原样带上标注块，方便看它最后死在哪一节、谁把它剪掉的。
  return [
    `标题：含 ERROR SPIKE 标注的网关日志分段（${m}）`,
    `描述：分段网关日志，标注块原样保留：${m}`,
    "",
    "## 行动",
    `- 分段贴出网关日志并统计。标注块原样：${m}`,
    pad,
    "## 遗留",
    `- 标注块数值必须随摘要带走：${m}`,
    pad,
    "## 关键词",
    `ERROR SPIKE；窗口 01:13-01:19；count=412；rate=91%；基线 2%；原样：${m}`,
    pad,
    `白板：日志分段贴完；标注块=${m}`,
  ].join("\n");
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

function textsOf(messages) {
  return (messages ?? []).map((m) => ({ role: m?.role, text: contentText(m?.content) }));
}

function makeStubProvider(mode) {
  const foldRequests = [];
  const foldResponses = [];
  const mainRequests = [];
  return {
    foldRequests,
    foldResponses,
    mainRequests,
    provider: {
      name: "stub",
      capabilities: { windowMetadata: true },
      async chat(request) {
        const sys = typeof request?.system === "string" ? request.system : "";
        const text = (request?.messages ?? []).map((m) => contentText(m?.content)).join("\n");
        if (sys.includes("对话历史压缩器")) {
          foldRequests.push({
            chars: text.length,
            tokens: estimateTokens(text),
            markerIn: text.includes(MARKER),
            systemHead: sys.slice(0, 40),
          });
          const out = stubSummary(mode, text);
          foldResponses.push(out);
          return { content: [{ type: "text", text: out }], stopReason: "end_turn" };
        }
        mainRequests.push({ system: sys, messages: request?.messages });
        return { content: [{ type: "text", text: "（桩答复）" }], stopReason: "end_turn" };
      },
    },
  };
}

function grepNeedles(label, text, indent = "    ") {
  const t = String(text ?? "");
  const hits = NEEDLES.map((n) => `${n}=${t.includes(n) ? "命中" : "无"}`).join(" ");
  console.log(`${indent}${label}: ${hits}（长度 ${t.length} 字符）`);
  return NEEDLES.some((n) => t.includes(n));
}

// ───────────────────────────────────────────────────────────────── 单模式跑一遍
async function runMode(mode, seed) {
  console.log(`\n\n########## 模式 ${mode} ##########`);
  const store = createMemoryTranscriptStore();
  const runId = `probe-261201-11-s2-${mode}`;
  const seeded = await seedStore(store, runId, seed);

  const stub = makeStubProvider(mode);
  const foldHooks = [];
  /** 策略返回值里的那份**内存全量**被折原文（与落进轮记录的有界归档对照用）。 */
  let inMemoryPayload = [];
  const onAfterFold = (payload) => {
    const msgs = textsOf(payload?.messages);
    const summaryText = String(payload?.foldSummary?.text ?? "");
    inMemoryPayload = Array.isArray(payload?.foldedPayload) ? payload.foldedPayload : [];
    foldHooks.push({
      foldedRounds: payload?.foldedRounds ?? null,
      foldedRoundRange: payload?.foldedRoundRange ?? null,
      tokensBefore: payload?.tokensBefore ?? null,
      tokensAfter: payload?.tokensAfter ?? null,
      messagesCount: msgs.length,
      roles: msgs.map((m) => `${m.role}:${estimateTokens(m.text)}`),
      markerStillInMessages: msgs.some((m) => m.text.includes(MARKER)),
      markerInInMemoryFoldedPayload: JSON.stringify(payload?.foldedPayload ?? []).includes(MARKER),
      inMemoryFoldedPayloadCount: (payload?.foldedPayload ?? []).length,
      foldSummarySource: payload?.foldSummary?.source ?? null,
      foldSummaryTitle: payload?.foldSummary?.title ?? payload?.foldSummary?.titleMissing ?? null,
      foldSummaryChars: summaryText.length,
      markerInFoldSummaryText: summaryText.includes(MARKER),
      foldSummaryText: summaryText,
      incrementChars: String(payload?.foldSummary?.increment ?? "").length,
      markerInIncrement: String(payload?.foldSummary?.increment ?? "").includes(MARKER),
    });
  };

  let result = null;
  let error = null;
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
        folding: {
          context: {
            budgetTokens: BUDGET_TOKENS,
            keepRounds: KEEP_ROUNDS,
            task: `probe s2 ${mode}`,
            maxSummaryTokens: MAX_SUMMARY_TOKENS,
            summarizerTimeoutMs: 60_000,
            summarizerBudgetMs: 300_000,
          },
          toolResultTtl: 8,
        },
      },
    });
  } catch (err) {
    error = { message: String(err?.message ?? err), code: err?.code ?? null };
  }

  // ① 摘要器拿到标注块了吗
  console.log(`runError=${error ? JSON.stringify(error) : "none"}`);
  console.log(`seedRounds=${seeded}`);
  console.log(`摘要调用次数=${stub.foldRequests.length}，桩答里含标注块的发数=${
    stub.foldResponses.filter((t) => t.includes(MARKER)).length}`);
  stub.foldRequests.forEach((f, i) => {
    console.log(`  foldReq[${i}] tokens≈${f.tokens} 输入含标注块=${f.markerIn}`);
  });
  const lastFoldResponse = stub.foldResponses.at(-1) ?? "";
  console.log("  最后一发桩摘要（= 引擎拿到的最终摘要草稿）里：");
  grepNeedles("lastFoldResponse", lastFoldResponse);

  // ② 逐层：策略那一折结束时的窗口 + 各层账
  console.log("\n--- (b) 逐层归因 ---");
  console.log(`onAfterFold 触发次数=${foldHooks.length}`);
  foldHooks.forEach((h, i) => {
    const { foldSummaryText, ...rest } = h;
    console.log(`  [${i}] ${JSON.stringify(rest)}`);
    grepNeedles(`foldSummary.text(定稿摘要, enforceSize 之后)`, foldSummaryText);
    if (foldSummaryText !== "") {
      console.log("    定稿摘要正文（前 600 字符）：" + foldSummaryText.slice(0, 600).replace(/\n/g, "\\n"));
      // 各节还在不在（修剪后正文会变成 `## 标题\n[已修剪]`）
      ["行动", "遗留", "关键词"].forEach((sec) => {
        const re = new RegExp(`## ${sec}\\n([\\s\\S]*?)(?=\\n## |$)`);
        const mm = re.exec(foldSummaryText);
        console.log(`    节 ${sec}: 存在=${mm !== null} 内容=${mm ? mm[1].trim().slice(0, 80).replace(/\n/g, "\\n") : "-"} 该节含标注块=${mm ? mm[1].includes(MARKER) : false}`);
      });
    }
  });
  const stats = result?.compactionStats ?? [];
  console.log(`compactionStats 条数=${stats.length}`);
  stats.forEach((s, i) => {
    console.log(`  [${i}] compacted=${s?.compacted} foldedRounds=${s?.foldedRounds} `
      + `tokensBefore=${s?.tokensBefore} tokensAfter=${s?.tokensAfter} `
      + `foldedRoundRange=${JSON.stringify(s?.foldedRoundRange ?? null)} partialRound=${JSON.stringify(s?.partialRound ?? null)}`);
    Object.entries(s?.layers ?? {}).forEach(([k, v]) => {
      console.log(`      layer ${k}: ${JSON.stringify(v)}`);
    });
  });

  // ③ 账本
  console.log("\n--- (c) 账本 ---");
  let foldRows = [];
  try { foldRows = await store.loadFolds(runId); } catch { foldRows = []; }
  console.log(`折叠通道行数=${foldRows.length}`);
  foldRows.forEach((r, i) => {
    const payloadJson = JSON.stringify(r?.foldedPayload ?? []);
    console.log(`  [${i}] seq=${r?.seq ?? null} fromRound=${r?.fromRound ?? null} cutRound=${r?.cutRound ?? null}`
      + ` rounds=${r?.rounds ?? null} partialRound=${JSON.stringify(r?.partialRound ?? r?.increment?.partialRound ?? null)}`);
    console.log(`      foldedRoundRange=${JSON.stringify(r?.foldedRoundRange ?? r?.increment?.foldedRoundRange ?? null)}`
      + ` 行内 foldedPayload 条数=${Array.isArray(r?.foldedPayload) ? r.foldedPayload.length : "无此键"}`);
    console.log(`      title=${JSON.stringify(r?.title ?? null)}`);
    grepNeedles("row.description", r?.description ?? "");
    grepNeedles("row.increment.text", r?.increment?.text ?? "");
    grepNeedles("row.text", r?.text ?? "");
    if (Array.isArray(r?.foldedPayload) && r.foldedPayload.length > 0) {
      grepNeedles("row.foldedPayload", payloadJson);
    }
  });

  const records = await store.load(runId).catch(() => []);
  console.log(`轮记录条数=${records.length}`);
  records.forEach((rec, i) => {
    const keys = Object.keys(rec ?? {}).filter((k) => /fold/i.test(k));
    if (keys.length === 0) return;
    console.log(`  记录[${i}] round=${rec?.round ?? null} 折叠相关键=${keys.join(",")}`);
    const payload = Array.isArray(rec?.foldedPayload) ? rec.foldedPayload : null;
    if (payload !== null) {
      console.log(`      foldedPayload 条数=${payload.length} foldedPayloadMeta=${JSON.stringify(rec?.foldedPayloadMeta ?? null)}`);
      grepNeedles("record.foldedPayload", JSON.stringify(payload));
      // 内存全量 vs 落盘归档：谁被 256 KiB 上限丢掉了（保尾丢头），标注块距归档结尾还有多少余量。
      const head = (m) => contentText(m?.content).slice(0, 34).replace(/\n/g, "\\n");
      const archived = new Set(payload.map((m) => contentText(m?.content)));
      const dropped = inMemoryPayload.filter((m) => !archived.has(contentText(m?.content)));
      console.log(`      内存全量 ${inMemoryPayload.length} 条 / 落盘 ${payload.length} 条 ⇒ 未落盘的头部消息：`
        + (dropped.length === 0 ? "（无）"
          : dropped.map((m) => `${m?.role}:${head(m)}`).join(" ; ")));
      if (payload.length > 0) {
        console.log(`      归档里第一条（最老的）= ${payload[0]?.role}:${head(payload[0])}`);
        let tailBytes = 0;
        let markerTailBytes = -1;
        for (let k = payload.length - 1; k >= 0; k -= 1) {
          const t = contentText(payload[k]?.content);
          tailBytes += Buffer.byteLength(t, "utf8");
          if (markerTailBytes < 0 && t.includes(MARKER)) markerTailBytes = tailBytes;
        }
        console.log(`      标注块所在消息距归档结尾 ${markerTailBytes} 字节（夹断上限 capBytes=262144 ⇒ 余量 ${markerTailBytes >= 0 ? 262_144 - markerTailBytes : "n/a"} 字节）`);
        console.log(`      内存全量合计 ${Buffer.byteLength(JSON.stringify(inMemoryPayload), "utf8")} 字节（被折 ${inMemoryPayload.length} 条原文）`);
      }
    }
    if (rec?.foldedSummary !== undefined) {
      console.log(`      foldedSummary keys=${Object.keys(rec.foldedSummary ?? {}).join(",")}`);
      grepNeedles("record.foldedSummary.text", rec?.foldedSummary?.text ?? "");
    }
  });

  // ④ 最终发给模型的窗口
  console.log("\n--- (d) 最终发给模型的窗口 ---");
  const last = stub.mainRequests.at(-1) ?? null;
  if (!last) {
    console.log("没有任何 main 请求被捕获");
  } else {
    const entries = textsOf(last.messages);
    console.log(`main 请求数=${stub.mainRequests.length}｜窗口消息条数=${entries.length}`
      + `｜窗口 token≈${entries.reduce((a, e) => a + estimateTokens(e.text), 0) + estimateTokens(last.system ?? "")}`);
    entries.forEach((e, i) => {
      console.log(`  [${i}] role=${e.role} tokens≈${estimateTokens(e.text)} head=${e.text.slice(0, 60).replace(/\n/g, "\\n")}`);
    });
    const historyBlocks = entries.filter((e) => e.text.includes(HISTORY_BLOCK_PREFIX));
    console.log(`历史层块条数=${historyBlocks.length}`);
    historyBlocks.forEach((b, i) => {
      console.log(`  历史层块[${i}] 全文（${b.text.length} 字符）：`);
      console.log(b.text.split("\n").map((l) => `      | ${l}`).join("\n"));
      grepNeedles(`历史层块[${i}]`, b.text, "      ");
    });
    const windowText = entries.map((e) => e.text).join("\n");
    const found = grepNeedles("整个窗口 messages 合计", windowText);
    const inSys = grepNeedles("system", last.system ?? "");
    // 问题轮自己也写着 “ERROR SPIKE”，所以「命中」要逐条分清楚是哪条命中的：数值（412/01:13/91%）
    // 只能来自历史，标注块原文（含 window=…）同理。
    const strictNeedles = [MARKER, "412", "01:13", "91%"];
    console.log("  逐条命中（严格口径：标注块原文 + 三个数值）：");
    entries.forEach((e, i) => {
      const hits = strictNeedles.filter((n) => e.text.includes(n));
      if (hits.length > 0) {
        console.log(`    message[${i}] role=${e.role} 命中=${hits.map((h) => (h === MARKER ? "标注块原文" : h)).join("、")}`
          + ` head=${e.text.slice(0, 40).replace(/\n/g, "\\n")}`);
      }
    });
    const markerAnywhere = strictNeedles
      .filter((n) => entries.some((e) => e.text.includes(n)) || String(last.system ?? "").includes(n));
    console.log(`  ⇒ 标注块原文在最终上下文里 = ${entries.some((e) => e.text.includes(MARKER)) || String(last.system ?? "").includes(MARKER)}`);
    console.log(`  ⇒ 三个数值（412/01:13/91%）在最终上下文里的有 = ${markerAnywhere.length ? markerAnywhere.join("、") : "一个都没有"}`);
    console.log(`  （宽松口径 found=${found || inSys}，它会被问题轮自己写的 “ERROR SPIKE” 骗到，只作参考）`);
  }
  console.log(`termination=${JSON.stringify(result?.termination ?? result?.stopReason ?? null)}`);
}

async function main() {
  const argMode = (() => {
    const i = process.argv.indexOf("--mode");
    return i > 0 ? process.argv[i + 1] : null;
  })();
  const all = ["echo-slim", "echo-fat", "generic"];
  const modes = argMode ? all.filter((m) => m === argMode) : all;
  if (modes.length === 0) throw new Error(`--mode 只能是 ${all.join("、")}`);

  const s2 = buildScenario2Log();
  const seed = buildS2Seed(s2);
  console.log("=== (a) 夹具与标注块位置 ===");
  console.log(`日志 ${s2.lines} 行 ≈${s2.tokens} token；分 ${s2.chunks.length} 块（每块≈${s2.chunkTokens.join("/")} token）`);
  const markerChunk = s2.chunks.findIndex((c) => c.includes(MARKER));
  console.log(`标注块在第 ${markerChunk + 1} 块（共 ${s2.chunks.length} 块）= 夹具第 ${markerChunk + 1} 轮（共 ${seed.length} 轮，`
    + `最后 3 轮是 filler + 1 轮问题）；块内字符偏移=${s2.chunks[markerChunk].indexOf(MARKER)} / ${s2.chunks[markerChunk].length}`);
  console.log(`预算=${BUDGET_TOKENS} keepRounds=${KEEP_ROUNDS} maxSummaryTokens=${MAX_SUMMARY_TOKENS}`);
  console.log(`标注块：${MARKER}（${MARKER.length} 字符；title 列上限 60 字符）`);

  for (const mode of modes) await runMode(mode, seed);
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("查证脚本自身失败：", err);
  process.exit(1);
});
