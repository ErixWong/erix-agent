// @ts-check
// issue #898 第二刀：折叠**必须由 LLM 完成**——删掉「显式选一个零 LLM 机械策略」这条退路。
//
// 四格判据（内存 store + fake provider，零真实 LLM / 零网络 / 零 ~/.erix）：
//   ① 没有策略 ⇒ 不折叠：`runToolLoop` 不传任何压缩策略、也不传 summarizer ⇒ 引擎**不触发折叠**
//      （不抛 `compaction_strategy_required`，也不静默退回引擎库层的机械 `sliding-window`）。
//   ② 有 summarizer 就正常折：给 `createFoldLlmStrategy({ summarizer })` ⇒ 折叠真的发生、
//      摘要正文来自 summarizer（不是机械拼接的工具足迹）。
//   ③ 预算兜底可检测：构造「LLM 折完仍然超预算」的场景 ⇒ 落账里**出现**降级标记
//      `foldedFacts.degradeReason === "budget_fallback_mechanical"`，且**正常折叠时该标记缺席**
//      （两个对象的 `foldedFacts` 用 `deepStrictEqual` 必须不等 ⇒ 落账形状可区分）。
//   ④ CLI 不再认 `--compaction`：子进程 `chat --compaction sliding-window` ⇒ 非 0 退出 + 文案含
//      「未知」；`config.compaction` 同理（直接走 `bin/config.js` 的 `loadCliConfig` 断言）。
//
// 反向证（基点 72bd9a92 上逐格先红）：① ③ ④ 在基点红（无脑退机械折叠 / 无 degradeReason 标记 /
// CLI 还认 `--compaction`），② 是回归闸（基点与改后皆绿，钉「LLM 折叠仍然真的发生」）。

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { createFoldLlmStrategy } from "../../src/compact/fold-llm.js";
import { FOLDED_FACTS_RECORD_FIELD } from "../../src/compact/fold-summary-journal.js";
import { resolveCompactionStrategy } from "../../src/compact/strategy-resolution.js";
import { loadCliConfig } from "../../bin/config.js";
import { runDirect } from "../helpers/run-direct.js";
import { createFakeProvider } from "../helpers/fake-provider.js";
import { makeTmp } from "../helpers/tmp.js";

const execFileAsync = promisify(execFile);

/** 每轮正文用**可辨认**的标记（`M<n> CONTENT`），「哪一轮被折掉」因此是逐字的，不靠计数。 */
function makeContent(chars) {
  const body = "lorem ipsum dolor sit amet ".repeat(Math.ceil(chars / 27));
  return (index) => `M${index} CONTENT ${body}`;
}

/** `rounds` 轮逐段 readFile（入参各不同，避开 #608 的同入参循环判据）+ 一轮收尾文本。 */
function toolProvider(rounds) {
  return createFakeProvider([
    ...Array.from({ length: rounds }, (_unused, index) => ({
      content: [{
        type: "tool_use",
        id: `t${index}`,
        name: "readFile",
        input: { path: `docs/mod${index}.md` },
      }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ]);
}

/**
 * 跑一次带预算的 run。`strategy` 缺席 ⇒ 宿主既没给策略也没给 summarizer（①的现场）。
 * @param {{ budgetTokens: number, rounds: number, chars: number, keepRounds?: number,
 *   strategy?: object, runId: string }} options
 */
async function runFold(options) {
  const { budgetTokens, rounds, chars, keepRounds, strategy, runId, provider } = options;
  const content = makeContent(chars);
  const store = createMemoryTranscriptStore();
  const result = await runDirect({
    provider: provider ?? toolProvider(rounds),
    seed: "Read every docs/mod*.md fully (one readFile each), then summarise.",
    executeTool: async ({ input }) => content(
      Number(input?.path?.match(/mod(\d+)/u)?.[1] ?? 0),
    ),
    store,
    runId,
    // #898-2：本文件自己逐格控策略（①无策略⇒不折、②③自带 fold-llm）⇒ 关掉夹具的隐式注入。
    implicitStrategy: false,
    config: {
      folding: {
        context: {
          budgetTokens,
          ...(keepRounds === undefined ? {} : { keepRounds }),
        },
      },
      run: { maxRounds: rounds + 2, completion: false, outputHygiene: { limit: 300_000 } },
    },
    ...(strategy === undefined ? {} : { capabilities: { ports: { strategy } } }),
  });
  const records = await store.load(runId);
  /** @type {Array<Record<string, unknown>>} 落在轮记录上的折叠事实（一折一条，旧→新）。 */
  const facts = records
    .filter((record) => record[FOLDED_FACTS_RECORD_FIELD] !== undefined)
    .flatMap((record) => record[FOLDED_FACTS_RECORD_FIELD]);
  return { result, facts };
}

// ── ① 缺省（不配策略）⇒ 引擎内置 fold-llm 照折 ────────────────────────────────────────────────────────────────
test("#898-① 不配任何策略时超预算仍照常折叠，摘要来自引擎装配的 LLM summarizer", async () => {
  // issue #261127-12 反转旧前提：折叠策略**永不为空**，缺省即引擎内置 fold-llm（绑 run 的
  // provider summarizer）⇒ 不配策略不再「不折」，而是真的发 LLM 摘要请求并落折叠事实。
  let summaryCalls = 0;
  let toolIndex = 0;
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chat(request) {
      if (typeof request?.system === "string" && request.system.includes("你是对话历史压缩器")) {
        summaryCalls += 1;
        return {
          content: [{ type: "text", text: `UNCONFIGURED-LLM-MARKER ${"summary word ".repeat(60)}` }],
          stopReason: "end_turn",
        };
      }
      const step = toolIndex++;
      return {
        content: [{ type: "tool_use", id: `t${step}`, name: "readFile", input: { path: `docs/mod${step}.md` } }],
        stopReason: "tool_use",
      };
    },
  };
  const { facts } = await runFold({
    provider,
    budgetTokens: 2_500, rounds: 12, chars: 700, keepRounds: 2, runId: "898b-default-folds",
  });
  assert.ok(summaryCalls >= 1, `缺省 fold-llm 必须真调摘要器（实际 ${summaryCalls} 次）`);
  assert.ok(facts.length >= 1, "不配策略也必须真的落折叠事实（缺省即折）");
  assert.ok(
    facts.some((fact) => typeof fact.text === "string" && fact.text.includes("UNCONFIGURED-LLM-MARKER")),
    "折叠替代物里必须出现引擎缺省 summarizer 写的那一份 LLM 摘要",
  );
});

// ── ② 有 summarizer 就正常折 ─────────────────────────────────────────────────────────
test("#898-② 配 createFoldLlmStrategy({ summarizer }) ⇒ 折叠发生且摘要来自 summarizer", async () => {
  let summarizerCalls = 0;
  const strategy = createFoldLlmStrategy({
    summarizer: async () => {
      summarizerCalls += 1;
      // 正文里带一个可辨认的标记 ⇒ 「摘要到底是谁写的」是逐字可证的，不靠调用计数。
      return `LLMFOLD-MARKER ${"summary word ".repeat(60)}`;
    },
  });
  const { facts } = await runFold({
    budgetTokens: 2_500, rounds: 12, chars: 700, keepRounds: 2,
    strategy, runId: "898b-llm-fold",
  });

  assert.ok(summarizerCalls >= 1, `摘要器必须真被调用（实际 ${summarizerCalls} 次）`);
  assert.ok(facts.length >= 1, "折叠必须真的落账（轮记录上出现 foldedFacts）");
  assert.ok(
    facts.some((fact) => typeof fact.text === "string" && fact.text.includes("LLMFOLD-MARKER")),
    "折叠替代物里必须出现 summarizer 写的那一份，而不是机械工具足迹",
  );
});

// ── ③ 预算兜底可检测（marker present vs normal absent）───────────────────────────────
test("#898-③ 预算兜底的机械折叠只在真发生时落账，且与正常折叠的落账形状可区分", async () => {
  // 预算兜底现场：可折轮数 ≤ keepRounds ⇒ LLM 折不动、兜底最后手段把轮次折掉（机械）。
  // issue 261201-06：策略缺 keepRounds 会改按 keepRatio(0.5) 自折（每轮 ~6264 tok > 保留线 6000），
  // 前置「可折轮数 ≤ keepRounds ⇒ LLM 折不动」不再成立 ⇒ 显式 keepRounds=轮数(2) 把策略钉回折 0 轮。
  const fallback = await runFold({
    budgetTokens: 12_000, rounds: 2, chars: 19_000, keepRounds: 2,
    strategy: createFoldLlmStrategy({ summarizer: async () => "unused LLM SUMMARY" }),
    runId: "898b-budget-fallback",
  });
  const degradedFacts = fallback.facts
    .filter((fact) => fact.degradeReason === "budget_fallback_mechanical");
  assert.ok(
    degradedFacts.length >= 1,
    "预算兜底真折时落账必须带 degradeReason=budget_fallback_mechanical（可检测）",
  );

  // 正常 LLM 折叠现场：兜底没动手 ⇒ 同一份标记必须**缺席**。
  const normal = await runFold({
    budgetTokens: 2_500, rounds: 12, chars: 700, keepRounds: 2,
    strategy: createFoldLlmStrategy({ summarizer: async () => `LLMFOLD-MARKER ${"summary word ".repeat(60)}` }),
    runId: "898b-normal-fold",
  });
  assert.ok(normal.facts.length >= 1, "正常折叠也必须落账");
  assert.ok(
    normal.facts.every((fact) => fact.degradeReason !== "budget_fallback_mechanical"),
    "正常 LLM 折叠不得出现机械兜底的降级标记",
  );

  // 落账形状可区分：把两份 foldedFacts 摆到一起，`deepStrictEqual` 必须**不等**。
  assert.notDeepStrictEqual(
    degradedFacts[0],
    normal.facts[0],
    "「预算兜底机械折」与「正常折叠」的 foldedFacts 必须在形状上分得开",
  );
});

// ── ④ CLI / config 不再认 compaction 入口 ────────────────────────────────────────────
test("#898-④a bin/cli.js chat --compaction 报未知参数并非 0 退出", async () => {
  const cliPath = new URL("../../bin/cli.js", import.meta.url).pathname;
  let exitedWith = 0;
  try {
    await execFileAsync(process.execPath, [cliPath, "chat", "hi", "--compaction", "sliding-window"], {
      env: { ...process.env, ERIX_CONFIG: "/nonexistent-erix-config.json" },
    });
  } catch (error) {
    exitedWith = typeof error?.code === "number" ? error.code : 1;
    const blob = `${error?.stdout ?? ""}${error?.stderr ?? ""}`;
    assert.match(blob, /未知/u, "CLI 必须按未知参数报错并点名");
    assert.match(blob, /--compaction/u, "报错必须点名被删的旗标");
  }
  assert.notEqual(exitedWith, 0, "chat --compaction 必须非 0 退出");
});

test("#898-④b loadCliConfig 传 config.compaction 按未知键报错", async () => {
  const directory = await makeTmp("erix-898b-config-");
  const configPath = join(directory, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({ slots: { default: { endpoint: "https://x.invalid", apiKey: "k", model: "m", compaction: "fold-statistical" } } }),
    "utf8",
  );
  await assert.rejects(
    () => loadCliConfig({ configPath }),
    (error) => {
      assert.match(error.message, /未知/u, "必须按未知 config 字段报错");
      assert.match(error.message, /compaction/u, "必须点名 compaction");
      return true;
    },
  );
});

// ── 附带：缺省即引擎内置 fold-llm（名字形态已删，策略永不为空） ──────────────────────────────────────
test("#898 缺省策略解析为内置 fold-llm（永不为空，名字形态已删）", () => {
  const strategy = resolveCompactionStrategy(undefined, { foldLlmOptions: { summarizer: () => "s" } });
  assert.equal(strategy.name, "fold-llm");
  assert.equal(typeof strategy.shouldCompact, "function");
  assert.equal(typeof strategy.compact, "function");
});
