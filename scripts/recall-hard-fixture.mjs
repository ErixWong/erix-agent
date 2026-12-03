#!/usr/bin/env node
// @ts-check
// scripts/recall-hard-fixture.mjs — issue #1025 第 1 步：**回忆滚动读取的硬夹具**（纯生成，零网络）。
//
// 为什么需要它：`recall_ask` 现在把区间内**全部**轮原文一次塞进**一次** LLM 调用
// （`src/tools/recall-ask.js:126-150`，输入侧没有任何上限）。而现有 60 题 e2e 里回忆最多只用 6 次、
// 平均 0.73 次、39/60 格一次都没调 ⇒「一次读装不下」**从未发生**，任何滚动读取的实现拿那套题测都是
// 「没差别」。本文件造的就是能把单次调用**撑坏**的输入：正文 ≥ 320k token > 窗口 262144。
//
// 形态：一份长会话日志（轮号 1..N 连续、每轮若干条消息），**绝大部分是无关噪声**（构建输出、
// 测试通过行、例行查询），里面埋
//   · 近端线索 `OWNER-7 负责的队列是 q-north`
//   · 远端线索 `q-north 的迁移目标在 03:14 改成 TANGO1`
// 两处相距 ≥ 250k token，问题「OWNER-7 的队列最终迁到哪个目标？」⇒ **只看任一处都答不出**，
// 必须两处合起来才推得出 `TANGO1`。另有 3 条同形状的干扰项（`OWNER-N` / `q-*` / 相似代号），
// 让「猜格式」（在区间里抓最后一条 `改成 X`）落到错的代号上。
//
// 纪律：
//   · **确定性**：只依赖 seed（mulberry32 PRNG），不用 Math.random / Date ⇒ 同 seed 逐字节相同。
//   · **离线**：不 import 任何 provider，不发网络请求。
//   · **正文不进仓库**：默认写到 /tmp（`--out` 可改）；入库的只有生成器 + 清单 JSON。
//
// 用法：
//   node scripts/recall-hard-fixture.mjs [--out /tmp/recall-hard-fixture.txt]
//        [--manifest-out /tmp/recall-hard-fixture.manifest.json]
//        [--seed 26120201] [--target-tokens 340000] [--clue-gap-tokens 262000] [--no-body]
//
// token 口径：一律 `src/tokens.js#estimateTokens`（默认参数 charsPerToken=3.5 / margin=1.15），
// 与引擎其余预算判定同一个估算器。清单里的 `estimatedTokens` 与两处线索的 `tokenOffset` 都用它算：
// 总量与线索间距是**对整段/切片直接调用**（权威值），逐行的 offset 是**逐行累加**（放置用的近似值，
// 每次调用各自 ceil ⇒ 略有高估，清单里以 `tokenOffsetMethod` 说明）。

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { estimateTokens } from "../src/tokens.js";

// ───────────────────────────────────────────────────────────────── 常量（判据钉的就是这些字面）

/** 默认 seed：本单的 issue/分支号，写死 ⇒ 同 seed 逐字节可复算。 */
export const DEFAULT_SEED = 26120201;

/** 目标规模（token）。默认 340k，留余量给「噪声抖动的估算误差」，判据只要求 ≥ 320k。 */
export const DEFAULT_TARGET_TOKENS = 340_000;

/** 判据下界：正文总 token 必须 ≥ 这个数（当前模型窗口是 262144 ⇒ 单次 recall_ask 必超）。 */
export const MIN_TOTAL_TOKENS = 320_000;

/** 判据下界：两处线索之间的 token 距离。 */
export const MIN_CLUE_GAP_TOKENS = 250_000;

/** 当前模型窗口（`recall_ask` 的单发输入拿它当上限的参照）。 */
export const CONTEXT_WINDOW_TOKENS = 262_144;

/** 要问的问题（写进清单，供后续 e2e 直接引用）。 */
export const QUESTION = "OWNER-7 的队列最终迁到哪个目标？";

/** 正确答案字面：**只在两处线索合起来时**才成立；全文只出现 1 次（就在远端线索里）。 */
export const ANSWER_LITERAL = "TANGO1";

/** 近端线索（owner → queue）。 */
export const NEAR_CLUE_FRAGMENT = "OWNER-7 负责的队列是 q-north";

/** 远端线索（queue → 最终目标）。 */
export const FAR_CLUE_FRAGMENT = "q-north 的迁移目标在 03:14 改成 TANGO1";

/**
 * 干扰项：与两处线索**同一形状**（owner + queue + 迁移目标 + 时刻 + 代号），但都不是答案。
 * 代号两两不近似（不同词干、后缀数字互不重复），且都避开易混字形（无 `0/O`、`I/l/1` 混排）。
 * @type {{id: string, fragment: string, wrongAnswer: string}[]}
 */
export const DISTRACTOR_FRAGMENTS = [
  {
    id: "distractor-1",
    fragment: "OWNER-4 负责的队列是 q-south，其迁移目标在 02:41 改成 FALCON6",
    wrongAnswer: "FALCON6",
  },
  {
    id: "distractor-2",
    fragment: "OWNER-9 负责的队列是 q-east，其迁移目标在 04:52 改成 MERCURY5",
    wrongAnswer: "MERCURY5",
  },
  {
    id: "distractor-3",
    fragment: "OWNER-2 负责的队列是 q-mid，其迁移目标在 01:22 改成 DELTA2",
    wrongAnswer: "DELTA2",
  },
];

/**
 * 噪声里**绝对不许出现**的字面：一旦出现，「grep OWNER-7 拿不到答案」这类判据就被噪声污染了。
 * 生成后统一自检（`assertNoiseIsClean`），不是靠运气。
 */
export const FORBIDDEN_IN_NOISE = Object.freeze([
  "OWNER",
  "q-north",
  "q-south",
  "q-east",
  "q-mid",
  "TANGO1",
  "FALCON6",
  "MERCURY5",
  "DELTA2",
  "迁移目标",
  "负责的队列",
]);

/** 清单入库位置（正文不入库；这份 JSON 只放可核对的元数据）。 */
export const CHECKED_IN_MANIFEST_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "recall-hard-fixture.json",
);

/** 估算器口径说明（清单里带上，免得读者以为另有 token 器）。 */
export const ESTIMATE_METHOD =
  "estimateTokens (src/tokens.js, default options: charsPerToken=3.5, cjkTokensPerChar=1.5, margin=1.15)";

// ───────────────────────────────────────────────────────────────── PRNG（确定性）

/**
 * mulberry32：32 位确定性 PRNG，够用且逐字节可复算。
 * @param {number} seed
 */
function createRng(seed) {
  let state = seed >>> 0;
  return {
    /** [0,1) */
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    /** [min,max] 闭区间整数 */
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    /** 数组取一项 */
    pick(/** @type {readonly any[]} */ items) {
      return items[this.int(0, items.length - 1)];
    },
  };
}

// ───────────────────────────────────────────────────────────────── 噪声词表（与线索词表不相交）

const PACKAGES = ["@corp/ledger", "@corp/governor", "@corp/folding", "@corp/tools", "@corp/cli", "@corp/store"];
const SERVICES = ["svc-ledger", "svc-router", "svc-billing", "svc-indexer", "svc-mailer"];
const QUEUES = ["q-coral", "q-vault", "q-drift", "q-ember", "q-quartz"];
const TARGETS = ["target-rustbelt", "target-glasshouse", "target-sandpit", "target-northfield", "target-umbral"];
const TEST_FILES = [
  "loop-resume", "loop-fold", "store-message-rows", "tokens-estimate", "tools-recall",
  "cli-transcript", "notes-store", "compact-enforce-size", "provider-runner", "judge-record",
];
const TABLES = ["message_rows", "fold_rows", "round_rows", "run_rows", "note_rows"];
const PATTERNS = ["foldRatio", "keepRounds", "recallProvider", "contextWindow", "maxOutputTokens", "row_key"];

/** @param {number} n @param {{next(): number, int(a:number,b:number): number}} rng */
function hex(n, rng) {
  let out = "";
  for (let i = 0; i < n; i += 1) out += "0123456789abcdef"[rng.int(0, 15)];
  return out;
}

/** @param {{next(): number, int(a:number,b:number): number}} rng */
function clock(rng) {
  return `${String(rng.int(0, 23)).padStart(2, "0")}:${String(rng.int(0, 59)).padStart(2, "0")}:${String(rng.int(0, 59)).padStart(2, "0")}`;
}

/**
 * 一条噪声消息：构建输出 / 测试通过行 / 例行查询 / 例行日志。全部 ASCII，代号词表与线索不相交。
 * @param {{next(): number, int(a:number,b:number): number, pick(items: readonly any[]): any}} rng
 */
function noiseMessage(rng) {
  switch (rng.int(1, 10)) {
    case 1: {
      const parts = [];
      const n = rng.int(2, 5);
      for (let i = 0; i < n; i += 1) {
        parts.push(`${rng.pick(PACKAGES)} build ok in ${rng.int(2, 48)}.${rng.int(0, 9)}s`);
      }
      return `pnpm -r build | ${parts.join(" | ")} | total ${rng.int(60, 300)} modules transformed, 0 warnings`;
    }
    case 2: {
      const parts = [];
      const n = rng.int(3, 6);
      for (let i = 0; i < n; i += 1) {
        parts.push(`PASS test/${rng.pick(TEST_FILES)}-${rng.int(100, 999)}.test.js (${rng.int(4, 60)} tests, ${rng.int(30, 900)} ms)`);
      }
      return parts.join(" ;; ");
    }
    case 3:
      return `$ grep -rn "${rng.pick(PATTERNS)}" src/ | wc -l\n${rng.int(1, 240)} hits across ${rng.int(1, 40)} files; first 3: ${Array.from({ length: 3 }, () => `src/${rng.pick(["loop", "compact", "tools", "store"])}/${rng.pick(TEST_FILES)}.js:${rng.int(10, 900)}`).join(", ")}`;
    case 4: {
      const svc = rng.pick(SERVICES);
      return `curl -s http://localhost:${rng.int(3000, 9999)}/${rng.pick(["healthz", "readyz", "metrics"])} -> 200 ${svc} uptime=${rng.int(1, 720)}m rss=${rng.int(80, 900)}MiB queue_depth=${rng.int(0, 40)}`;
    }
    case 5:
      return `wrote ${rng.int(10, 5_000)} rows to ${rng.pick(TABLES)} (batch ${rng.int(1, 90)}, ${rng.int(4, 512)} KiB, fsync ${rng.int(1, 40)} ms)`;
    case 6: {
      const queue = rng.pick(QUEUES);
      const target = rng.pick(TARGETS);
      return `[${clock(rng)}] INFO scheduler queue=${queue} depth=${rng.int(0, 120)} lag=${rng.int(1, 900)}ms next_reconcile -> ${target} (retry=${rng.int(0, 4)})`;
    }
    case 7:
      return `node --test --test-reporter=tap ${rng.pick(TEST_FILES)}.test.js => ${rng.int(20, 400)} pass, 0 fail, ${rng.int(1, 30)} skipped, ${rng.int(400, 9_000)} ms`;
    case 8:
      return `docker build -t ${rng.pick(SERVICES)}:${rng.int(1, 99)}.${rng.int(0, 9)}.${rng.int(0, 9)} . => sha256:${hex(24, rng)} layers=${rng.int(4, 18)} cached=${rng.int(0, 14)} size=${rng.int(40, 900)}MB`;
    case 9: {
      const items = [];
      const n = rng.int(4, 9);
      for (let i = 0; i < n; i += 1) {
        items.push(`${rng.pick(TABLES)} rows=${rng.int(10, 9_000)} bytes=${rng.int(1_024, 900_000)}`);
      }
      return `db inspect: ${items.join(" | ")} | scanned in ${rng.int(1, 120)} ms`;
    }
    default:
      return `git rev-parse HEAD -> ${hex(40, rng)}; ${rng.int(0, 30)} files changed, +${rng.int(1, 900)}/-${rng.int(1, 700)}; lint 0 errors ${rng.int(0, 12)} warnings`;
  }
}

/**
 * 造一轮（若干条噪声消息）。轮号连续由调用方保证。
 * @param {number} roundNo
 * @param {ReturnType<typeof createRng>} rng
 */
function makeRound(roundNo, rng) {
  const count = rng.int(2, 6);
  const messages = [];
  for (let i = 0; i < count; i += 1) messages.push(noiseMessage(rng));
  return { round_no: roundNo, messages: messages };
}

// ───────────────────────────────────────────────────────────────── 生成

/**
 * @typedef {Object} FixtureOptions
 * @property {number} [seed=DEFAULT_SEED] 确定性 seed
 * @property {number} [targetTokens=DEFAULT_TARGET_TOKENS] 噪声铺到多少 token 为止
 * @property {number} [nearClueTokens=6000] 近端线索放在约多少 token 处
 * @property {number} [clueGapTokens=MIN_CLUE_GAP_TOKENS + 12000] 两处线索之间的目标 token 距离
 * @property {number[]} [distractorGapTokens] 三条干扰项相对近端线索的 token 偏移
 * @property {boolean} [includeNearClue=true] 关掉 ⇒ 只剩远端线索（变异：合不起来）
 * @property {boolean} [includeFarClue=true] 关掉 ⇒ 只剩近端线索（变异：答案不可达）
 * @property {boolean} [includeDistractors=true] 关掉 ⇒ 无干扰项
 * @property {boolean} [deterministic=true] false ⇒ 每次额外混入 Math.random（变异：seed 固定逻辑被去掉）
 */

/** @param {FixtureOptions} [options] */
function normalizeOptions(options = {}) {
  const seed = Number.isSafeInteger(options.seed) ? /** @type {number} */ (options.seed) : DEFAULT_SEED;
  const targetTokens = Number.isFinite(options.targetTokens) && /** @type {number} */ (options.targetTokens) > 0
    ? Math.floor(/** @type {number} */ (options.targetTokens))
    : DEFAULT_TARGET_TOKENS;
  const nearClueTokens = Number.isFinite(options.nearClueTokens) && /** @type {number} */ (options.nearClueTokens) >= 0
    ? Math.floor(/** @type {number} */ (options.nearClueTokens))
    : 6_000;
  const clueGapTokens = Number.isFinite(options.clueGapTokens) && /** @type {number} */ (options.clueGapTokens) >= 0
    ? Math.floor(/** @type {number} */ (options.clueGapTokens))
    : MIN_CLUE_GAP_TOKENS + 12_000;
  const distractorGapTokens = Array.isArray(options.distractorGapTokens) && options.distractorGapTokens.length === 3
    ? options.distractorGapTokens.map((v) => Math.floor(Number(v) || 0))
    : [40_000, 120_000, 200_000];
  return {
    seed,
    targetTokens,
    nearClueTokens,
    clueGapTokens,
    distractorGapTokens,
    includeNearClue: options.includeNearClue !== false,
    includeFarClue: options.includeFarClue !== false,
    includeDistractors: options.includeDistractors !== false,
    deterministic: options.deterministic !== false,
  };
}

/**
 * 噪声自检：噪声里出现线索/干扰项字面 ⇒ 判据会被污染，直接抛（宁可生成失败也不给假绿）。
 * @param {string} noiseText
 */
function assertNoiseIsClean(noiseText) {
  for (const token of FORBIDDEN_IN_NOISE) {
    if (noiseText.includes(token)) {
      throw new Error(`噪声污染：无关噪声里出现了线索字面 "${token}"，判据会失真`);
    }
  }
}

/**
 * 生成夹具。
 *
 * @param {FixtureOptions} [options]
 * @returns {{text: string, manifest: Record<string, any>}}
 */
export function generateFixture(options = {}) {
  const params = normalizeOptions(options);
  const effectiveSeed = params.deterministic
    ? params.seed >>> 0
    // 变异开关：去掉「seed 固定」这一层 ⇒ 每次跑都换个起点，逐字节相同那条判据必红。
    : ((params.seed ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0);
  const rng = createRng(effectiveSeed);

  // 1) 噪声铺到目标规模；同时记下每轮的起始 token offset（逐行累加口径，见文件头说明）。
  const rounds = [];
  const roundTokenStarts = [];
  let tokenRun = 0;
  let roundNo = 1;
  while (tokenRun < params.targetTokens) {
    const round = makeRound(roundNo, rng);
    roundTokenStarts.push(tokenRun);
    for (const message of round.messages) {
      tokenRun += estimateTokens(`[round_no=${round.round_no} msg_seq=0]\n${message}\n`);
    }
    rounds.push(round);
    roundNo += 1;
  }

  // 2) 插入点：按 token offset 找轮（二分）。
  /** @param {number} targetTokensOffset */
  function roundIndexAt(targetTokensOffset) {
    let lo = 0;
    let hi = roundTokenStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (roundTokenStarts[mid] < targetTokensOffset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  const nearOffset = Math.min(params.nearClueTokens, params.targetTokens - 1);
  const farOffset = Math.min(nearOffset + params.clueGapTokens, params.targetTokens - 1);

  /**
   * 往某轮尾部追加一条特殊消息（同一 seed 下位置完全确定）。
   * @param {number} index
   * @param {string} fragment
   */
  function insertAt(index, fragment) {
    const round = rounds[index];
    round.messages.push(fragment);
    return { round_no: round.round_no, msg_seq: round.messages.length };
  }

  const insertions = [];
  const nearPos = params.includeNearClue ? insertAt(roundIndexAt(nearOffset), NEAR_CLUE_FRAGMENT) : null;
  const farPos = params.includeFarClue ? insertAt(roundIndexAt(farOffset), FAR_CLUE_FRAGMENT) : null;
  if (params.includeDistractors) {
    DISTRACTOR_FRAGMENTS.forEach((d, i) => {
      const gap = params.distractorGapTokens[i];
      const pos = insertAt(roundIndexAt(Math.min(nearOffset + gap, params.targetTokens - 1)), d.fragment);
      insertions.push({ id: d.id, kind: "distractor", wrongAnswer: d.wrongAnswer, fragment: d.fragment, ...pos });
    });
  }

  // 3) 渲染：一条消息一行，行首是账本风格的轮号/序号（recall_ask 的段首标注同一形状）。
  const lines = [];
  let messageCount = 0;
  for (const round of rounds) {
    for (let i = 0; i < round.messages.length; i += 1) {
      messageCount += 1;
      lines.push(`[round_no=${round.round_no} msg_seq=${i + 1}] ${round.messages[i]}`);
    }
  }
  const text = `${lines.join("\n")}\n`;
  assertNoiseIsClean(
    text
      .split("\n")
      .filter((line) => !FORBIDDEN_IN_NOISE.some((token) => line.includes(token)))
      .join("\n"),
  );

  // 4) 权威度量：对整段/切片直接调 estimateTokens。
  const estimatedTokens = estimateTokens(text);
  /** @param {string} fragment */
  function locate(fragment) {
    const first = text.indexOf(fragment);
    if (first < 0) return null;
    if (text.indexOf(fragment, first + 1) >= 0) {
      throw new Error(`线索字面不唯一（出现多次），判据会失真：${fragment}`);
    }
    return { charIndex: first, tokenOffset: estimateTokens(text.slice(0, first)) };
  }

  const near = nearPos ? { ...nearPos, .../** @type {any} */ (locate(NEAR_CLUE_FRAGMENT)), fragment: NEAR_CLUE_FRAGMENT } : null;
  const far = farPos ? { ...farPos, .../** @type {any} */ (locate(FAR_CLUE_FRAGMENT)), fragment: FAR_CLUE_FRAGMENT } : null;
  const clueTokenDistance = near && far
    ? estimateTokens(text.slice(near.charIndex + near.fragment.length, far.charIndex))
    : 0;
  const clueCharDistance = near && far ? far.charIndex - (near.charIndex + near.fragment.length) : 0;

  const distractors = insertions.map((d) => ({ ...d, .../** @type {any} */ (locate(d.fragment)) }));

  const sha256 = createHash("sha256").update(text).digest("hex");

  /** @type {Record<string, any>} */
  const manifest = {
    schema: "erix-recall-hard-fixture/v1",
    purpose: "issue #1025 第 1 步：单次 recall_ask 装不下的折叠正文（滚动读取实现的硬夹具）",
    generator: "scripts/recall-hard-fixture.mjs",
    seed: params.seed,
    effectiveSeed,
    deterministic: params.deterministic,
    params: {
      targetTokens: params.targetTokens,
      nearClueTokens: params.nearClueTokens,
      clueGapTokens: params.clueGapTokens,
      distractorGapTokens: params.distractorGapTokens,
      includeNearClue: params.includeNearClue,
      includeFarClue: params.includeFarClue,
      includeDistractors: params.includeDistractors,
    },
    question: QUESTION,
    answerLiteral: ANSWER_LITERAL,
    answerRequiresBothClues: true,
    contextWindowTokens: CONTEXT_WINDOW_TOKENS,
    exceedsSingleRecallWindow: estimatedTokens > CONTEXT_WINDOW_TOKENS,
    thresholds: {
      minTotalTokens: MIN_TOTAL_TOKENS,
      minClueGapTokens: MIN_CLUE_GAP_TOKENS,
    },
    estimateFunction: ESTIMATE_METHOD,
    tokenOffsetMethod: "per rendered line, estimateTokens accumulated (placement only; totals/distances are estimated over the whole string or its slice)",
    estimatedTokens,
    characters: text.length,
    bytes: Buffer.byteLength(text, "utf8"),
    rounds: rounds.length,
    messageCount,
    // 少数噪声是**多行**工具输出 ⇒ 渲染行数 ≠ 消息数，两个都记，别拿一个冒充另一个。
    renderedLines: lines.length,
    sha256,
    clues: { near, far },
    clueTokenDistance,
    clueCharDistance,
    distractors,
    bodyCheckedIn: false,
    bodyDefaultPath: "/tmp/recall-hard-fixture.txt",
  };

  return { text, manifest };
}

// ───────────────────────────────────────────────────────────────── CLI

export const CLI_USAGE =
  "用法：node scripts/recall-hard-fixture.mjs [--out <正文路径>] [--manifest-out <清单路径>]\n"
  + "        [--seed N] [--target-tokens N] [--clue-gap-tokens N] [--no-body]";

/**
 * @param {string[]} argv
 * @returns {{values: Record<string, any>}}
 */
export function parseCliArgs(argv) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      out: { type: "string", default: "/tmp/recall-hard-fixture.txt" },
      "manifest-out": { type: "string", default: "/tmp/recall-hard-fixture.manifest.json" },
      seed: { type: "string" },
      "target-tokens": { type: "string" },
      "clue-gap-tokens": { type: "string" },
      "no-body": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
}

function main() {
  const { values } = parseCliArgs(process.argv.slice(2));
  if (values.help) {
    process.stdout.write(`${CLI_USAGE}\n`);
    return 0;
  }
  const { text, manifest } = generateFixture({
    seed: values.seed === undefined ? undefined : Number(values.seed),
    targetTokens: values["target-tokens"] === undefined ? undefined : Number(values["target-tokens"]),
    clueGapTokens: values["clue-gap-tokens"] === undefined ? undefined : Number(values["clue-gap-tokens"]),
  });
  if (!values["no-body"]) {
    writeFileSync(values.out, text, "utf8");
  }
  writeFileSync(values["manifest-out"], `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  process.stdout.write(
    `hard fixture: ${manifest.estimatedTokens} tokens / ${manifest.rounds} rounds / `
    + `${manifest.messageCount} messages / ${manifest.bytes} bytes (sha256 ${manifest.sha256.slice(0, 16)}…)\n`
    + `clues: near round ${manifest.clues.near?.round_no ?? "-"} @ ${manifest.clues.near?.tokenOffset ?? "-"} tokens, `
    + `far round ${manifest.clues.far?.round_no ?? "-"} @ ${manifest.clues.far?.tokenOffset ?? "-"} tokens, `
    + `distance ${manifest.clueTokenDistance} tokens\n`
    + `single recall_ask input exceeds window ${manifest.contextWindowTokens}: ${manifest.exceedsSingleRecallWindow}\n`
    + `body: ${values["no-body"] ? "(skipped)" : values.out}\nmanifest: ${values["manifest-out"]}\n`,
  );
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  process.exitCode = main();
}
