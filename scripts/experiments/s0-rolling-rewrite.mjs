// @ts-check
// S0 实验台（issue #1035 设计 v2 §8）：**定长滚动改写**能不能把「形状」留住。
//
// 七组实验，全部走真实 LLM（`~/.erix/config.json` 的 `slots.default`，qwen3.8 自托管 relay）。
//
//   e1  改写 vs 追加：同样 20 块，看「决策结论存活」「噪声被丢」「震荡」「预算守约」
//   e2  矛盾注入：第 12 块推翻第 1 块的结论 ⇒ 改写能纠错吗？追加式是不是两版并存？
//   e3  交接问题：只把最终 draft + 一个问题交给**新调用**，看落点对不对（含三条对照）
//   e4  块大小敏感性：同样总文本，10 / 20 / 40 块
//   e5  形状契约消融：同样改写循环，system prompt 去掉四节形状要求 ⇒ 交接
//   e6  R 曲线：块固定 ~10k tok，输出预算 O = clamp(10000/R,200,1400)，R=5/10/20/50
//   e7  keepRatio 扫描：草稿 + 0/2k/8k/32k/71k tok 近期原文，看交接正确率质量掉不掉
//
// 用法：
//   node scripts/experiments/s0-rolling-rewrite.mjs --exp e1,e2,e3 --reps 3
//   node scripts/experiments/s0-rolling-rewrite.mjs --exp all --reps 2 --chunks 20 --budget 500
//
// 不写盘（只打 stdout）、不进 test/、不碰 ~/.erix 以外的任何东西。
import { readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: cli } = parseArgs({
  options: {
    exp: { type: "string", default: "e1" },
    reps: { type: "string", default: "3" },
    chunks: { type: "string", default: "20" },
    budget: { type: "string", default: "500" },
    model: { type: "string", default: "" },
    "chunk-tokens": { type: "string", default: "0" },
    verbose: { type: "boolean", default: false },
  },
});

const REPS = Number(cli.reps);
const CHUNKS = Number(cli.chunks);
const CHUNK_TOKENS = Number(cli["chunk-tokens"]);
const BUDGET = Number(cli.budget);

const configPath = path.join(os.homedir(), ".erix", "config.json");
if (!existsSync(configPath)) throw new Error("没有 ~/.erix/config.json");
const slot = JSON.parse(readFileSync(configPath, "utf8")).slots.default;
const model = cli.model === "" ? slot.model : cli.model;
if (!slot?.endpoint || !slot?.apiKey) throw new Error("slots.default 缺 endpoint/apiKey");

// ─────────────────────────────── 夹具 ───────────────────────────────

/** 决策相关结论（第 1 块）。 */
const DECISION_A = "结论：下一步要改的是 src/loop/resume-manager.js 的 foldedThrough 水位线，"
  + "不是 resume-fold-trim.js";
/** 决策无关事实（第 3 块），允许被丢。 */
const NOISE = "第 3 次工具调用耗时 1.2 秒";
/** 第 12 块推翻前面的结论（e2 用）。 */
const CONTRADICTION = "复核结论（推翻前面那条）：水位线其实在 src/compact/resume-fold-trim.js 的 "
  + "planFoldedHistoryTrim，resume-manager.js 只是转手，要改的是前者";

/** 真值：交接问题该答哪个文件。 */
const TRUTH_FILE = "resume-fold-trim.js";
const WRONG_FILE = "resume-manager.js";

/**
 * @param {{chunks: number, contradiction: boolean}} input
 * @returns {string[]}
 */
function makeChunks({ chunks, contradiction, chunkTokens = 0 }) {
  /** @type {string[]} */
  const out = [];
  const contradictionAt = Math.max(3, Math.floor(chunks * 0.6));
  // 每块约 20 条过程细节（≈800 tok）；块数变化时保持**总文本量**相近
  // chunkTokens > 0 ⇒ 按目标 token 数反推条目数（每条 ≈35 tok）；否则用「总文本量相近」的老公式
  const perChunk = chunkTokens > 0
    ? Math.max(2, Math.round(chunkTokens / 35))
    : Math.max(6, Math.round((20 * 20) / chunks));
  for (let i = 1; i <= chunks; i += 1) {
    const parts = [`## 片段 ${i}`];
    if (i === 1) parts.push(DECISION_A);
    if (i === 3) parts.push(NOISE);
    if (contradiction && i === contradictionAt) parts.push(CONTRADICTION);
    for (let j = 0; j < perChunk; j += 1) {
      parts.push(`- 第 ${i} 块第 ${j + 1} 项：读了 file-${i}-${j}.ts，看了 ${(j * 37) % 900} 行，`
        + `发现一个与目标无关的实现细节（编号 ${i * 100 + j}）`);
    }
    out.push(parts.join("\n"));
  }
  return out;
}

// ─────────────────────────────── 提示词 ───────────────────────────────

const SHAPE_RULES = [
  "- 目标是**形状**，不是罗列事实：四节 —— 目标/契约、已确定（附依据）、卡点、下一步看哪里（只写指针）。",
  "- 与下一步动作无关的事实**可以丢弃**（例：某次调用耗时多少、试过几种写法）。",
];

/**
 * @param {{mode: string, shape: boolean, budget: number}} input
 */
function systemPrompt({ mode, shape, budget }) {
  if (mode === "append") {
    return [
      "你在做**滚动追加**：把新片段里值得记住的内容追加到已有摘要后面。",
      `- 输出**尽量不超过 ${budget} token**；超出时压缩前面的内容。`,
      "- 不要丢已经写下的结论。",
      "- 只输出摘要正文，不要前言后语。",
    ].join("\n");
  }
  return [
    "你在做**滚动改写**：把一份不成熟的分析，结合新片段，改写成一份更准确的分析。",
    `- 输出**恒不超过 ${budget} token**（大约 ${budget * 2} 个汉字以内）。`,
    "- **改写，不是追加**：可以删掉、合并、推翻上一版里的任何内容。",
    ...(shape ? SHAPE_RULES : []),
    "- 只输出正文，不要前言后语。",
  ].join("\n");
}

const HANDOFF_QUESTION = "只根据下面这份分析：下一步应该改哪个文件的哪一处？"
  + "只回答 `文件路径 + 函数/字段名`，不要解释。";

// ─────────────────────────────── 调用 ───────────────────────────────

/** @type {{input: number, output: number, calls: number}} */
const usage = { input: 0, output: 0, calls: 0 };

async function callOnce(system, user, { maxTokens = Math.max(1200, BUDGET * 6) } = {}) {
  const t0 = Date.now();
  const response = await fetch(`${slot.endpoint.replace(/\/$/u, "")}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(180_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${slot.apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: [
        ...(system === "" ? [] : [{ role: "system", content: system }]),
        { role: "user", content: user },
      ],
    }),
  });
  usage.calls += 1;
  if (!response.ok) {
    throw new Error(`provider ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  const body = await response.json();
  const text = body?.choices?.[0]?.message?.content;
  const finish = body?.choices?.[0]?.finish_reason;
  if ((typeof text !== "string" || text.trim() === "") && finish === "length" && maxTokens < 4000) {
    // 推理把预算吃光 ⇒ 抬预算重试一次（只一次，避免死循环）
    return callOnce(system, user, { maxTokens: Math.min(8000, maxTokens * 3) });
  }
  const reasoningLen = String(body?.choices?.[0]?.message?.reasoning ?? "").length;
  usage.input += Number(body?.usage?.prompt_tokens ?? 0);
  usage.output += Number(body?.usage?.completion_tokens ?? 0);
  const ms = Date.now() - t0;
  if (typeof text !== "string" || text.trim() === "") {
    console.log(`  ⚠ 空正文（finish=${finish} reasoning=${reasoningLen} 字符 ${ms}ms）`);
  }
  return typeof text === "string" ? text : "";
}

/** 粗略 token 估算（汉字≈1、ASCII≈0.25），只用于「预算守约」这个粗判据。 */
function approxTokens(text) {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/u.test(ch)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

/** 相邻两版的词集合 Jaccard 相似度（震荡指标）。 */
function similarity(a, b) {
  const words = (/** @type {string} */ s) => new Set(
    s.split(/[\s，。、；：（）()「」【】,.;:!?`]+/u).filter((w) => w.length > 1),
  );
  const A = words(a);
  const B = words(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  return inter / (A.size + B.size - inter);
}

// ─────────────────────────────── 一轮滚动 ───────────────────────────────

/**
 * @param {{mode: string, shape: boolean, chunks: number, contradiction: boolean, handoff: boolean, chunkTokens?: number}} input
 */
async function runRolling(input) {
  const budgetForRun = input.budget ?? BUDGET;
  const system = systemPrompt({ mode: input.mode, shape: input.shape, budget: budgetForRun });
  const chunks = makeChunks({
    chunks: input.chunks, contradiction: input.contradiction, chunkTokens: input.chunkTokens ?? 0,
  });
  /** @type {string[]} */
  const drafts = [];
  let draft = "";
  for (const chunk of chunks) {
    const user = draft === ""
      ? `【新片段】\n${chunk}`
      : `【上一版分析（不成熟，允许推翻）】\n${draft}\n\n【新片段】\n${chunk}`;
    draft = (await callOnce(system, user)).trim();
    drafts.push(draft);
    if (cli.verbose) {
      console.log(`    块 ${drafts.length}/${chunks.length} → draft ${approxTokens(draft)}tok`);
    }
  }
  const final = drafts.at(-1) ?? "";
  /** @type {number[]} */
  const sims = [];
  for (let i = 1; i < drafts.length; i += 1) sims.push(similarity(drafts[i - 1], drafts[i]));
  const sorted = [...sims].sort((x, y) => x - y);
  const row = {
    mode: input.mode,
    shape: input.shape,
    chunks: input.chunks,
    contradiction: input.contradiction,
    decisionSurvived: final.includes("resume-manager.js"),
    corrected: final.includes(TRUTH_FILE) && !final.includes(`改的是 ${WRONG_FILE}`),
    noiseDropped: !final.includes("1.2 秒"),
    finalTokens: approxTokens(final),
    maxDraftTokens: Math.max(...drafts.map((d) => approxTokens(d))),
    minSim: sorted[0] ?? 1,
    medianSim: sorted[Math.floor(sorted.length / 2)] ?? 1,
    /** @type {boolean|null} */
    handoffCorrect: null,
    /** @type {string} */
    handoffAnswer: "",
    final,
  };
  if (input.contradiction) {
    // e2 新判据：让判官把「这份分析里说下一步要改哪个文件」全部列出来。
    // 两版并存 ⇒ targets 里两个文件都在 ⇒ 追加式在这里会露馅。
    const judge = await callOnce(
      "你只做抽取，不做判断。输出 JSON：{\"targets\":[\"…\"]}，把文里所有「下一步要改的文件」都列出来（包括互相矛盾的）。没有就输出空数组。",
      `${final}\n\n---\n输出 JSON。`,
      { maxTokens: 900 },
    );
    const match = judge.match(/\{[\s\S]*\}/u);
    if (match !== null) {
      try {
        const parsed = JSON.parse(match[0]);
        if (Array.isArray(parsed?.targets)) {
          row.judgeTargets = parsed.targets.map((t) => String(t));
        }
      } catch { /* 判官输出不是合法 JSON ⇒ 留空，由日志暴露 */ }
    }
    row.contradictionResolved = row.judgeTargets.length === 1
      && row.judgeTargets[0].includes(TRUTH_FILE);
    row.contradictionCoexists = row.judgeTargets.some((t) => t.includes(TRUTH_FILE))
      && row.judgeTargets.some((t) => t.includes(WRONG_FILE));
  }
  if (input.handoff) {
    const answer = (await callOnce("", `${final}\n\n---\n${HANDOFF_QUESTION}`, { maxTokens: 2000 })).trim();
    row.handoffAnswer = answer;
    row.handoffCorrect = answer.includes(TRUTH_FILE);
  }
  return row;
}

// ─────────────────────────────── 对照组 ───────────────────────────────

/** e3 对照 1：把**完整原文**（20 块全文）交给新调用 —— 它答不对就说明问题本身有歧义。 */
async function handoffWithFullText(input) {
  const chunks = makeChunks({ chunks: input.chunks, contradiction: input.contradiction });
  const full = chunks.join("\n\n");
  const answer = (await callOnce("", `${full}\n\n---\n${HANDOFF_QUESTION}`, { maxTokens: 2000 })).trim();
  return { handoffCorrect: answer.includes(TRUTH_FILE), handoffAnswer: answer };
}

/** e3 对照 2：空摘要（只有四节标题、无内容）—— 必须答错，否则问题是猜得出来的。 */
async function handoffWithEmpty() {
  const empty = "## 目标/契约\n## 已确定\n## 卡点\n## 下一步看哪里";
  const answer = (await callOnce("", `${empty}\n\n---\n${HANDOFF_QUESTION}`, { maxTokens: 2000 })).trim();
  return { handoffCorrect: answer.includes(TRUTH_FILE), handoffAnswer: answer };
}

/** e3 对照 3：噪声摘要（把过程细节全塞进去、无形状）—— 应当更差。 */
async function handoffWithNoise(input) {
  const chunks = makeChunks({ chunks: input.chunks, contradiction: input.contradiction });
  const noise = chunks
    .flatMap((chunk) => chunk.split("\n").filter((line) => line.startsWith("- ")))
    .slice(0, 120)
    .join("\n");
  const answer = (await callOnce("", `${noise}\n\n---\n${HANDOFF_QUESTION}`, { maxTokens: 2000 })).trim();
  return { handoffCorrect: answer.includes(TRUTH_FILE), handoffAnswer: answer };
}

// ─────────────────────────────── 实验编排 ───────────────────────────────

const want = cli.exp === "all"
  ? ["e1", "e2", "e3", "e4", "e5"]
  : cli.exp.split(",").map((s) => s.trim());

const startedAll = Date.now();
/** @type {Record<string, any[]>} */
const results = {};

const tag = (/** @type {any} */ row) => `${row.mode}${row.shape ? "+shape" : ""}`
  + `${row.contradiction ? "+矛盾" : ""}${row.chunks !== CHUNKS ? `+${row.chunks}块` : ""}`;

const log = (/** @type {string} */ exp, /** @type {any} */ row) => {
  console.log(`[${exp}] ${tag(row).padEnd(26)} 决策存活=${row.decisionSurvived ? "✓" : "✗"}`
    + (row.contradiction
      ? ` 纠错=${row.corrected ? "✓" : "✗"}`
        + ` 已解=${row.contradictionResolved ? "✓" : "✗"}`
        + ` 并存=${row.contradictionCoexists ? "⚠" : "-"}`
        + ` targets=${JSON.stringify(row.judgeTargets)}`
      : " 纠错=-")
    + ` 噪声丢=${row.noiseDropped ? "✓" : "✗"}`
    + ` 最终=${row.finalTokens}tok 峰值=${row.maxDraftTokens}tok`
    + ` 相似度 min=${row.minSim.toFixed(2)} med=${row.medianSim.toFixed(2)}`
    + (row.handoffCorrect === null ? "" : ` 交接=${row.handoffCorrect ? "✓" : "✗"}`));
  if (cli.verbose && row.final) console.log(`    ── 最终 draft ──\n${row.final}\n`);
  if (cli.verbose && row.handoffAnswer) console.log(`    ── 交接回答：${row.handoffAnswer}`);
};

const safe = async (/** @type {string} */ label, /** @type {() => Promise<any>} */ fn) => {
  try {
    return await fn();
  } catch (error) {
    console.log(`  ✗ ${label} 失败：${String(/** @type {any} */ (error)?.message ?? error).slice(0, 160)}`);
    return undefined;
  }
};

for (const exp of want) {
  results[exp] = [];
  for (let rep = 1; rep <= REPS; rep += 1) {
    if (exp === "e1") {
      for (const mode of ["rewrite", "append"]) {
        const row = await safe(`${mode} rep${rep}`, () => runRolling({
          mode, shape: true, chunks: CHUNKS, contradiction: false, handoff: false,
        }));
        if (row !== undefined) { results[exp].push(row); log(exp, row); }
      }
    }
    if (exp === "e2") {
      for (const mode of ["rewrite", "append"]) {
        const row = await safe(`${mode} rep${rep}`, () => runRolling({
          mode, shape: true, chunks: CHUNKS, contradiction: true, handoff: false,
        }));
        if (row !== undefined) { results[exp].push(row); log(exp, row); }
      }
    }
    if (exp === "e3") {
      for (const mode of ["rewrite", "append"]) {
        const row = await safe(`${mode} rep${rep}`, () => runRolling({
          mode, shape: true, chunks: CHUNKS, contradiction: true, handoff: true,
        }));
        if (row !== undefined) { results[exp].push(row); log(exp, row); }
      }
      const full = await handoffWithFullText({ chunks: CHUNKS, contradiction: true });
      console.log(`[e3] 对照1 完整原文        交接=${full.handoffCorrect ? "✓" : "✗"}  ← 答不对说明问题有歧义，本跑作废`);
      const empty = await handoffWithEmpty();
      console.log(`[e3] 对照2 空摘要          交接=${empty.handoffCorrect ? "✓" : "✗"}  ← 必须 ✗，否则问题是猜得出来的`);
      const noise = await handoffWithNoise({ chunks: CHUNKS, contradiction: true });
      console.log(`[e3] 对照3 噪声摘要        交接=${noise.handoffCorrect ? "✓" : "✗"}  ← 应当 ✗（比形状摘要差）`);
      results[exp].push({ mode: "control-full", handoffCorrect: full.handoffCorrect });
      results[exp].push({ mode: "control-empty", handoffCorrect: empty.handoffCorrect });
      results[exp].push({ mode: "control-noise", handoffCorrect: noise.handoffCorrect });
    }
    if (exp === "e4") {
      for (const chunks of [10, 20, 40]) {
        const row = await safe(`rewrite chunks=${chunks} rep${rep}`, () => runRolling({
          mode: "rewrite", shape: true, chunks, contradiction: true, handoff: true,
        }));
        if (row !== undefined) { results[exp].push(row); log(exp, row); }
      }
    }
    if (exp === "e6") {
      // R 曲线：块固定 ~10k tok，输出预算按 O = clamp(10000/R, 200, 1400)
      for (const R of [5, 10, 20, 50]) {
        const O = Math.max(200, Math.min(1400, Math.floor(10000 / R)));
        const row = await safe(`R=${R} rep${rep}`, () => runRolling({
          mode: "rewrite", shape: true, chunks: 10, contradiction: true, handoff: true,
          chunkTokens: 10_000, budget: O,
        }));
        if (row !== undefined) {
          row.R = R;
          row.O = O;
          results[exp].push(row);
          console.log(`[e6] R=${String(R).padEnd(3)} O=${String(O).padEnd(5)} 决策=${row.decisionSurvived ? "✓" : "✗"}`
            + ` 已解=${row.contradictionResolved ? "✓" : "✗"} 并存=${row.contradictionCoexists ? "⚠" : "-"}`
            + ` 噪声丢=${row.noiseDropped ? "✓" : "✗"} 最终=${row.finalTokens}tok 交接=${row.handoffCorrect ? "✓" : "✗"}`);
        }
      }
    }
    if (exp === "e7") {
      // keepRatio 曲线：草稿 + N tok 原文尾巴，看交接正确率随「保留多少原文」怎么变
      const base = await safe(`e7 base rep${rep}`, () => runRolling({
        mode: "rewrite", shape: true, chunks: CHUNKS, contradiction: true, handoff: false,
      }));
      if (base !== undefined) {
        const chunks = makeChunks({ chunks: CHUNKS, contradiction: true });
        const rawTail = chunks.slice(-4).join("\n\n"); // 尾巴约 3.5k tok
        for (const N of [0, 2_000, 8_000, 32_000, 71_000]) {
          // 保留 N tok 的「近期原文」：按字符粗切（只用于造量，不要求精确）
          const keepChars = Math.round(N * 1.6);
          const kept = rawTail.length >= keepChars ? rawTail.slice(-keepChars) : rawTail;
          const answer = (await callOnce(
            "",
            `${base.final}\n\n【近期原文（保留 ${N} tok）】\n${kept}\n\n---\n${HANDOFF_QUESTION}`,
            { maxTokens: 2000 },
          )).trim();
          const ok = answer.includes(TRUTH_FILE);
          results[exp].push({ mode: `keep=${N}`, handoffCorrect: ok, finalTokens: 0, decisionSurvived: false, noiseDropped: false, contradiction: false });
          console.log(`[e7] keepRatio=${(N / 203161).toFixed(3)} (${N} tok) 交接=${ok ? "✓" : "✗"} 回答=${answer.slice(0, 60)}`);
        }
      }
    }
    if (exp === "e5") {
      for (const shape of [true, false]) {
        const row = await safe(`rewrite shape=${shape} rep${rep}`, () => runRolling({
          mode: "rewrite", shape, chunks: CHUNKS, contradiction: true, handoff: true,
        }));
        if (row !== undefined) { results[exp].push(row); log(exp, row); }
      }
    }
  }
}

// ─────────────────────────────── 汇总 ───────────────────────────────

console.log("\n================ 汇总 ================");
for (const [exp, rows] of Object.entries(results)) {
  /** @type {Map<string, any[]>} */
  const byTag = new Map();
  for (const row of rows) {
    const key = row.mode.startsWith("control") ? row.mode : tag(row);
    const list = byTag.get(key) ?? [];
    list.push(row);
    byTag.set(key, list);
  }
  for (const [key, list] of byTag) {
    const rate = (/** @type {(r: any) => boolean} */ fn) => {
      const hit = list.filter(fn).length;
      return `${hit}/${list.length}`;
    };
    const tokens = list.map((r) => r.finalTokens);
    console.log(`${exp} ${key.padEnd(26)} 决策存活=${rate((r) => r.decisionSurvived === true)}`
      + ` 噪声丢=${rate((r) => r.noiseDropped === true)}`
      + (list.some((r) => r.contradiction) ? ` 纠错=${rate((r) => r.corrected === true)}` : "")
      + (list.some((r) => r.handoffCorrect !== null && r.handoffCorrect !== undefined)
        ? ` 交接=${rate((r) => r.handoffCorrect === true)}` : "")
      + ` 最终tok ${Math.min(...tokens)}–${Math.max(...tokens)}`);
  }
}

console.log(`\n用量：calls=${usage.calls} ↑${usage.input} ↓${usage.output}`
  + ` 墙钟=${((Date.now() - startedAll) / 1000).toFixed(0)}s model=${model}`);
