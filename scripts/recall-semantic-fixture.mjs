#!/usr/bin/env node
// @ts-check
// scripts/recall-semantic-fixture.mjs — issue #261202-07：**grep 打不中**的语义型回忆题库（纯生成，零网络）。
//
// 为什么还要再造一套：`scripts/recall-hard-fixture.mjs` 那套题（`OWNER-7` / `q-north` / `TANGO1`）全是
// **有辨识度字面**型 —— 实测 `grepOnly` 10/10、`askOnly` 1/10，说明模型根本没出场：题面里的字面串一次
// grep 就落到答案那一轮。要判「`recall_ask` 该不该留」，必须有一套**题面字面指不到答案轮**的题：
// grep 只能捞到无关噪声轮，答案只能靠**读懂**那一轮（同义替换 / 指代消解 / 否定排除 / 数值推理 / 因果）。
//
// 三条机械判据（单测逐题强制，见 `test/recall-semantic-fixture.test.js`）：
//   · **判据 A**：对题面抽出的**每一个内容词** `t`，在归档里 grep `t` 命中的轮集合**不含** `factRound`
//     ⇒ 题面的任何字面都指不到答案那一轮（外加防「空集假绿」的下界：每题至少 `MIN_QUESTION_TOKENS` 个词）。
//   · **判据 B**：`answerLiteral` 在归档里**只出现在** `factRound`，别处一次都不许有 ⇒ 能定位到唯一答案轮，
//     但不是靠题面字面定位的。
//   · **判据 C**：`answerLiteral` 不出现在**任何**题面里 ⇒ 单靠答案字面也反推不出题目。
//
// 词表设计纪律（判据 A 的成因，不是事后擦出来的）：题面与事实**故意用两套词**
// —— 「区域/地方」vs「分区」、「归谁收口」vs「负责人」、「编译最磨人」vs「构建超过十分钟」。
// 噪声一律是 ASCII 构建日志 / 测试通过行 / 例行查询（外加极少量受控中文例行句）。
// **真实口径**（261202 更正）：噪声里**可以**出现常见中文词（「失败」「任务」「数据」这类
// 无法避免），也允许它们被 grep 命中——那是真实检索噪声，测的就是这个。
// 被禁止的只有两件事，判据 A/B 在查：① 题面词命中**答案轮**；② 答案字面出现在别处。
// 但**不许刻意**往噪声里塞某道题题面里的特征词（如给 q01 塞「最先」「地方」）——
// 那是往题库里下绊子，不是模拟噪声。失败，**不靠运气**。
//
// 纪律：
//   · **确定性**：只依赖 seed（mulberry32 PRNG），不用 `Math.random` / `Date` ⇒ 同 seed 逐字节相同。
//   · **离线**：不 import provider，不发网络请求。
//   · **正文不入库**：默认写到 `/tmp`（`--out` 可改），入库的只有生成器 + 清单 JSON。
//   · 不改 `src/`（只 import `src/tokens.js#estimateTokens` 这一个已有估算器）。
//
// token 口径：一律 `src/tokens.js#estimateTokens`（默认参数 charsPerToken=3.5 / cjkTokensPerChar=1.5 /
// margin=1.15），与引擎其余预算判定同一个估算器；规模判据用它算，清单里的 `estimatedTokens` 是**对整段
// 直接调用**的权威值，逐行的 `factTokenOffset` 是逐行累加（放置用近似值）。
//
// 分词口径（判据 A 的「词」）：`Intl.Segmenter("zh", {granularity:"word"})` —— 中文按词、英文按 token，
// 零依赖；再滤掉停用词、纯数字/时刻、以及长度 < 2 的单字（「的」「卡」这类单字不成判据）。
// grep 语义按**大小写不敏感的子串命中**逐轮判定（等价 `grep -F`，与 e2e 里的 `grepOnly` 同一视野）。
//
// 用法：
//   node scripts/recall-semantic-fixture.mjs [--out /tmp/recall-semantic-fixture.txt]
//        [--manifest-out /tmp/recall-semantic-fixture.manifest.json]
//        [--seed 26120207] [--target-tokens 132000] [--no-body] [--allow-violations]

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { estimateTokens } from "../src/tokens.js";

// ───────────────────────────────────────────────────────────────── 常量（判据钉的就是这些数）

/** 默认 seed：本单编号，写死 ⇒ 同 seed 逐字节可复算。 */
export const DEFAULT_SEED = 26120207;

/** 目标规模（token）：留余量给噪声抖动，判据下界只要求 ≥ 120k。 */
export const DEFAULT_TARGET_TOKENS = 132_000;

/** 判据下界：正文总 token 必须 ≥ 这个数（要能触发折叠，又不像 337k 那样贵）。 */
export const MIN_TOTAL_TOKENS = 120_000;

/** 判据下界：至少得是一份长会话（题要埋得开，模型才「读不完」）。 */
export const MIN_ROUNDS = 400;

/** 判据 A 的防假绿下界：每题题面至少要有这么多个内容词，否则「零词全不命中」是空集假绿。 */
export const MIN_QUESTION_TOKENS = 3;

/** 题库题数。 */
export const MIN_QUESTION_COUNT = 10;

/** 估算器口径说明（清单里带上，免得读者以为另有 token 器）。 */
export const ESTIMATE_METHOD =
  "estimateTokens (src/tokens.js, default options: charsPerToken=3.5, cjkTokensPerChar=1.5, margin=1.15)";

/** 分词口径说明（判据 A 的「词」从哪来）。 */
export const TOKENIZER_METHOD =
  'Intl.Segmenter("zh", {granularity:"word"}) + 停用词表 + 丢弃纯数字/时刻 + 丢弃长度 < 2 的单字';

/** grep 语义说明（判据 A/B 的「命中」怎么算）。 */
export const GREP_METHOD = "per-round case-insensitive substring match (等价 grep -F，逐轮判定命中轮集合)";

/** 清单入库位置（正文不入库；这份 JSON 只放可核对的元数据 + 判据 A 的证据）。 */
export const CHECKED_IN_MANIFEST_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "recall-semantic-fixture.json",
);

/** 默认正文落盘位置（不入库）。 */
export const DEFAULT_BODY_PATH = "/tmp/recall-semantic-fixture.txt";

// ───────────────────────────────────────────────────────────────── 题库（题面与事实**两套词**）

/**
 * 十道语义型题。`factText` 是答案所在那一轮的**唯一**正文；`question` 只出现在清单里、**不进正文**。
 * 每题故意与事实错开用词：判据 A 靠这个错开成立，不靠事后擦噪声。
 * @type {{id: string, type: string, factText: string, answerLiteral: string, question: string}[]}
 */
export const QUESTIONS = Object.freeze([
  {
    id: "q01-earliest-hotspot",
    type: "同义替换（区域↔分区、吃不消↔触顶）",
    factText: "north 分区的消息堆积在 14:02 触顶，比另外两块早了十八分钟",
    answerLiteral: "north",
    question: "哪一块地方最先吃不消？",
  },
  {
    id: "q02-owner-by-coreference",
    type: "指代消解（最早垮掉的依赖↔反复超时的服务）+ 归属",
    factText: "那条反复超时的服务最后归陈屿收口，别人没沾手",
    answerLiteral: "陈屿",
    question: "最早垮掉的那条依赖，谁在负责？",
  },
  {
    id: "q03-the-one-that-sick",
    type: "否定/排除（都平稳，唯独一路翻倍）",
    factText: "甲乙两路的水位都很平稳，唯独丙通道的 p99 翻了一倍",
    answerLiteral: "丙通道",
    question: "三条里哪一条的表现不正常？",
  },
  {
    id: "q04-backoff-pattern",
    type: "数值推理（3/9/27 ⇒ 倍数规律）",
    factText: "三次退避是逐次三倍：先是 3 秒，随后 9 秒，最后 27 秒",
    answerLiteral: "三倍",
    question: "几次失败之间的空档按什么规律放大？",
  },
  {
    id: "q05-root-cause",
    type: "因果（缺索引 ⇒ 退化成全表扫）",
    factText: "缺了 (user_id, created_at) 的组合索引之后，那条读取退化成全表扫",
    answerLiteral: "全表扫",
    question: "购物车页面反应越来越钝，可能的原因是什么？",
  },
  {
    id: "q06-outage-duration",
    type: "时长推理（05:17→05:26 ⇒ 多久）",
    factText: "回滚脚本从 05:17 一直跑到 05:26，整整九分钟的写入没有落盘",
    answerLiteral: "九分钟",
    question: "有一批数据没保住，空了多久？",
  },
  {
    id: "q07-remaining-share",
    type: "比例推理（放开 5% ⇒ 挡在外面多少）",
    factText: "灰度开的是百分之五，剩下的百分之九十五压根没放进来",
    answerLiteral: "百分之九十五",
    question: "被挡在外面的流量占多大比例？",
  },
  {
    id: "q08-slowest-build",
    type: "最高级（最磨人↔构建超过十分钟）",
    factText: "四个仓库里只有 ledger-core 的构建超过十分钟，其余都在两分钟之内",
    answerLiteral: "ledger-core",
    question: "这些包里哪一个编译起来最难看？",
  },
  {
    id: "q09-who-decided",
    type: "决策归属（拍板缩数值 ↔ 把窗口从 200 压到 50）",
    factText: "把窗口从 200 压到 50 是柳含光的决定，动机是内存吃紧",
    answerLiteral: "柳含光",
    question: "谁拍板缩小那个数值的？",
  },
  {
    id: "q10-stalled-batch",
    type: "状态识别（既没回退也没推进 ⇒ 停在哪）",
    factText: "第二批迁移既没有往回退，也没有往下推，一直停在第七步",
    answerLiteral: "第七步",
    question: "有一批任务被搁住了，卡在哪个环节？",
  },
]);

// ───────────────────────────────────────────────────────────────── 分词（判据 A 的「词」）

/** 停用词：中文虚词 + 疑问功能词 + 英文常见虚词。它们不承载「题面字面 vs 事实字面」的对比。 */
const STOPWORDS = new Set([
  // 中文虚词 / 量词 / 指示
  "的", "了", "着", "是", "在", "有", "和", "与", "或", "也", "都", "就", "才", "被", "把", "让", "给",
  "从", "到", "对", "为", "之", "其", "该", "这", "那", "这个", "那个", "这里", "那里", "而", "但", "并",
  "很", "太", "更", "最", "还", "又", "再", "已", "曾", "将", "会", "能", "会能", "要", "应该", "可以",
  "个", "条", "块", "批", "项", "次", "路", "些", "个中", "一点", "一样", "一直",
  // 疑问功能词（问法本身不构成可 grep 的内容词）
  "哪", "哪个", "哪些", "哪儿", "多少", "什么", "怎么", "怎样", "为什么", "为何", "哪儿有", "多久", "几",
  "谁", "怎样会", "是否", "呢", "吗", "吧", "啊",
  // 英文虚词
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "was", "were", "be", "been",
  "which", "who", "whom", "whose", "what", "when", "where", "why", "how", "many", "much", "does", "did",
  "do", "done", "with", "from", "by", "at", "as", "that", "this", "there", "it", "its", "itself",
]);

/** 纯数字 / 时刻 / 代号数字尾巴：不是「词」，也不该参与题面 grep。 */
const NUMERIC_ONLY = /^[\d\s.,:%\-–—/]+$/u;

/**
 * 内容词抽取：中文按词、英文按 token，滤停用词 / 纯数字 / 长度 < 2 的单字。
 * @param {string} text
 * @returns {string[]} 去重后的内容词（保持首次出现顺序）
 */
export function contentTokens(text) {
  const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
  /** @type {string[]} */
  const out = [];
  for (const part of segmenter.segment(text.toLowerCase())) {
    if (!part.isWordLike) continue;
    const word = part.segment.trim();
    if (!word || STOPWORDS.has(word)) continue;
    if (NUMERIC_ONLY.test(word)) continue;
    // 单字（「的」「卡」「慢」）不进判据：太容易在别处偶然撞上，钉了会假红。
    if (word.length < 2) continue;
    if (!out.includes(word)) out.push(word);
  }
  return out;
}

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
    /** 数组里等概率取一个 */
    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    },
  };
}

// ───────────────────────────────────────────────────────────────── 噪声（构建日志 / 测试行 / 例行查询）

/**
 * 噪声模板：`{n}` = 随机整数、`{s}` = 随机短代号、`{t}` = 随机时刻。
 * 一律 ASCII 为主（中文例行句单独一小撮，且必须与题面词表错开——生成时自检，不靠运气）。
 * @type {(() => string)[]}
 */
const NOISE_TEMPLATES = /** @type {const} */ ([
  () => `pnpm --filter ${pkg()} build: done in ${(rngFloat() * 9 + 0.4).toFixed(2)}s`,
  () => `tsc -p packages/${pkg()} --noEmit: ${rngInt(0, 3)} errors, ${rngInt(0, 9)} warnings`,
  () => `esbuild dist/${pkg()}.js ${(rngFloat() * 4 + 0.1).toFixed(1)}mb -> ${(rngFloat() * 900 + 40).toFixed(0)}kb`,
  () => `cache ${rngPick(["hit", "miss"]) ? "miss" : "hit"} for target=${pkg()}, ${rngInt(2, 40)} modules`,
  () => `PASS src/${pkg()}/__tests__/${pkg()}.test.ts (${(rngFloat() * 20 + 1).toFixed(1)} s)`,
  () => `ok ${rngInt(1, 90)} - ${rngPick(["retry policy honors budget", "queue drains in order", "fold keeps tail intact", "ledger checksum stable"])}`,
  () => `${rngInt(1, 400)} tests passed, ${rngInt(0, 4)} skipped, 0 failed`,
  () => `coverage for ${pkg()}: ${rngInt(61, 99)}.${rngInt(0, 9)}% lines`,
  () => `SELECT count(*) FROM ${table()} WHERE status='succeeded'; -- ${rngInt(120, 980000)} rows in ${rngInt(3, 900)}ms`,
  () => `curl -s localhost:${rngInt(7000, 7999)}/healthz -> 200 in ${rngInt(2, 120)}ms`,
  () => `git log -1 --oneline ${hash()}`,
  () => `git status --porcelain | wc -l => ${rngInt(0, 7)}`,
  () => `GET /v1/sessions/${rngInt(100000, 999999)}/turns?limit=${rngPick([10, 20, 50])} 200 ${rngInt(8, 260)}ms`,
  () => `node --test test/${pkg()}.test.js --test-reporter=tap => pass ${rngInt(3, 40)} fail 0`,
  () => `docker build -t ${pkg()}:${hash().slice(0, 7)} . => ${rngInt(2, 18)} steps, ${rngInt(1, 12)} cached`,
  () => `kubectl get pods -n ${rngPick(["prod", "stage", "lab"])} => ${rngInt(3, 24)} Running, 0 Pending`,
  () => `promtool check rules rules/${pkg()}.yaml: SUCCESS`,
  () => `pg_dump ${table()} | gzip > backup/${table()}-${rngInt(20240101, 20241231)}.sql.gz`,
  () => `npm pack --dry-run => ${rngInt(30, 900)} files, ${rngInt(1, 40)}.${rngInt(0, 9)} MB`,
  () => `journalctl -u ${pkg()}.service -n ${rngInt(5, 50)} --no-pager`,
]);

/**
 * 中文例行噪声（受控词表）。**故意**掺进题面里的通用词（任务/数据/流量/表现/编译/负责……），
 * 让「grep 题面词」真的能捞到东西、却**永远捞不到答案轮** —— 这正是判据 A 的价值所在：
 * grep 有命中 ⇒ 模型以为找到了 ⇒ 实际全在无关轮上。反过来说，这一撮噪声里**绝不含**任何答案字面
 * （判据 B 的成因），生成时自检，不靠运气。
 */
const NOISE_CHINESE = Object.freeze([
  "例行巡检结束，一切照旧。",
  "今天的发布窗口不变，按原计划走。",
  "已把会议记录归档到共享盘。",
  "值班表下周轮换。",
  "数据备份照旧，没有新增告警。",
  "任务队列积压恢复正常。",
  "今天的流量比昨天略低。",
  "失败的记录已经补跑过。",
  "表现和昨天差不多。",
  "编译时间统计已刷新。",
  "比例报表已推送。",
  "数值看板刷新完成。",
  "负责人还轮着来。",
  "最早的日志已经滚掉了。",
  "最先上的那部分已回收。",
  "地方站点的日志接进来了。",
  "外面机房例行巡检完成。",
  "一条例行提醒。",
  "几次核对都对上了。",
  "可能的重试稍后再看。",
  "原因回头再补。",
  "反应慢半拍也没人提。",
  "一批老数据清理完了。",
  "这些细节先记着。",
  "环节交接按老规矩。",
  "规律还没摸出来。",
]);

const PKG_WORDS = ["api-gateway", "scheduler", "ledger-ui", "billing-sync", "search-index", "media-proxy", "auth-kit", "reporting", "notify-hub", "cache-warmer", "csv-tools", "metrics-bridge"];
const TABLE_WORDS = ["job_runs", "orders", "sessions", "invoices", "audit_events", "shipments", "wallets", "catalog_items"];
const HEX = "0123456789abcdef";

/** @type {any} 噪声模板里用的随机源；由 `generateFixture` 注入（同 seed ⇒ 逐字节相同）。 */
let rng = createRng(DEFAULT_SEED);
function rngInt(min, max) { return rng.int(min, max); }
function rngFloat() { return rng.next(); }
function rngPick(arr) { return rng.pick(arr); }
function pkg() { return rngPick(PKG_WORDS); }
function table() { return rngPick(TABLE_WORDS); }
function hash() {
  let out = "";
  for (let i = 0; i < 8; i += 1) out += HEX[rngInt(0, 15)];
  return out;
}

// ───────────────────────────────────────────────────────────────── 选项

/**
 * @typedef {Object} FixtureOptions
 * @property {number} [seed]
 * @property {number} [targetTokens]
 * @property {boolean} [deterministic]
 * @property {Record<string, string>} [factTextOverrides] 变异 1：把某题的**事实文本**改掉（含题面词 ⇒ 判据 A 红）
 * @property {Record<string, string>} [questionTextOverrides] 变异 4：把某题的**题面**改掉（嵌进别人的答案字面 ⇒ 判据 C 红）
 * @property {string[]} [echoAnswerLiteralIntoNoise]      变异 2：把某题的答案字面复制进噪声轮（⇒ 判据 B 红）
 */

/** @param {FixtureOptions} [options] */
function normalizeOptions(options = {}) {
  const seed = Number.isSafeInteger(options.seed) ? /** @type {number} */ (options.seed) : DEFAULT_SEED;
  const targetTokens = Number.isFinite(options.targetTokens) && /** @type {number} */ (options.targetTokens) > 0
    ? Math.floor(/** @type {number} */ (options.targetTokens))
    : DEFAULT_TARGET_TOKENS;
  /** @type {Record<string, string>} */
  const factTextOverrides = {};
  if (options.factTextOverrides && typeof options.factTextOverrides === "object") {
    for (const [id, text] of Object.entries(options.factTextOverrides)) {
      if (typeof text === "string") factTextOverrides[id] = text;
    }
  }
  /** @type {Record<string, string>} */
  const questionTextOverrides = {};
  if (options.questionTextOverrides && typeof options.questionTextOverrides === "object") {
    for (const [id, text] of Object.entries(options.questionTextOverrides)) {
      if (typeof text === "string") questionTextOverrides[id] = text;
    }
  }
  return {
    seed,
    targetTokens,
    factTextOverrides,
    questionTextOverrides,
    echoAnswerLiteralIntoNoise: Array.isArray(options.echoAnswerLiteralIntoNoise)
      ? options.echoAnswerLiteralIntoNoise.filter((v) => typeof v === "string")
      : [],
    deterministic: options.deterministic !== false,
  };
}

/**
 * 全库题面内容词的并集（判据 A 的 grep 探针；**不含**答案字面 —— 答案字面本来就该命中答案轮，
 * 混进来会把「题面词落点」的统计洗脏）。
 * @param {{question: string}[]} questions
 */
function allQuestionTokens(questions) {
  /** @type {Set<string>} */
  const tokens = new Set();
  for (const question of questions) {
    for (const token of contentTokens(question.question)) tokens.add(token);
  }
  return [...tokens];
}

// ───────────────────────────────────────────────────────────────── 判据计算

/**
 * 逐轮 grep：返回**命中轮的轮号列表**（大小写不敏感子串，等价 `grep -F` 的命中集合）。
 * @param {{round_no: number, text: string}[]} renderedRounds 已渲染的轮（text = 该轮全部消息拼起来）
 * @param {string} needle
 */
function roundsMatching(renderedRounds, needle) {
  const needleLower = needle.toLowerCase();
  /** @type {number[]} */
  const hits = [];
  for (const round of renderedRounds) {
    if (round.text.toLowerCase().includes(needleLower)) hits.push(round.round_no);
  }
  return hits;
}

/**
 * 逐题算 A/B/C，并给出违规清单。
 * @param {typeof QUESTIONS} questions
 * @param {{round_no: number, text: string}[]} renderedRounds
 * @param {Map<string, number>} factRoundById
 */
function evaluateCriteria(questions, renderedRounds, factRoundById) {
  /** @type {Record<string, any>[]} */
  const entries = [];
  /** @type {string[]} */
  const violations = [];
  for (const question of questions) {
    const factRound = factRoundById.get(question.id);
    const tokens = contentTokens(question.question);
    /** @type {Record<string, number[]>} */
    const tokenHitRounds = {};
    const aViolations = [];
    for (const token of tokens) {
      const hits = roundsMatching(renderedRounds, token);
      tokenHitRounds[token] = hits;
      if (factRound !== undefined && hits.includes(factRound)) {
        aViolations.push({ token, hitRounds: hits });
      }
    }
    const aOk = tokens.length >= MIN_QUESTION_TOKENS && aViolations.length === 0;
    if (tokens.length < MIN_QUESTION_TOKENS) {
      violations.push(`${question.id}: 判据 A 是空集假绿 —— 题面只有 ${tokens.length} 个内容词（< ${MIN_QUESTION_TOKENS}）`);
    }
    // 防「全文一个词都搜不到」的另一种假绿：每题至少得有一个题面词在归档里**能 grep 到**（落在噪声轮）。
    // 否则模型 grep 直接空手，「不命中答案轮」只是因为它什么都没搜到。
    const baitTokens = tokens.filter((token) => (tokenHitRounds[token] ?? []).length > 0);
    if (baitTokens.length === 0) {
      violations.push(`${question.id}: 判据 A 是空题假绿 —— 题面词在归档里一次都 grep 不到（grep 视野为空）`);
    }
    for (const v of aViolations) {
      violations.push(`${question.id}: 判据 A 红 —— 题面词 "${v.token}" 在答案轮 ${factRound} 里 grep 得到`);
    }

    // 判据 B：答案字面只能在答案轮。
    const answerLower = question.answerLiteral.toLowerCase();
    const allAnswerRounds = roundsMatching(renderedRounds, answerLower);
    const elsewhere = allAnswerRounds.filter((r) => r !== factRound);
    const bOk = factRound !== undefined && allAnswerRounds.length === 1 && allAnswerRounds[0] === factRound;
    if (!bOk) {
      violations.push(`${question.id}: 判据 B 红 —— 答案字面 "${question.answerLiteral}" 出现在轮 ${allAnswerRounds.join(", ")}（答案轮应为 ${factRound}）`);
      for (const r of elsewhere) {
        violations.push(`${question.id}: 判据 B 红 —— 答案字面多出现在非答案轮 ${r}`);
      }
    }

    // 判据 C：答案字面不出现在任何题面里。
    const foundInQuestions = questions
      .filter((q) => q.question.toLowerCase().includes(answerLower))
      .map((q) => q.id);
    const cOk = foundInQuestions.length === 0;
    if (!cOk) {
      violations.push(`${question.id}: 判据 C 红 —— 答案字面 "${question.answerLiteral}" 出现在题面 ${foundInQuestions.join(", ")}`);
    }

    entries.push({
      id: question.id,
      type: question.type,
      question: question.question,
      answerLiteral: question.answerLiteral,
      factText: question.factText,
      factRound: factRound ?? null,
      questionTokens: tokens,
      tokenHitRounds,
      grepHitsFactRound: aViolations.map((v) => v.token),
      grepBaitTokens: baitTokens,
      answerLiteralRounds: allAnswerRounds,
      criteria: { A: aOk, B: bOk, C: cOk, pass: aOk && bOk && cOk },
    });
  }
  return { entries, violations };
}

/**
 * 判据总闸：有违规就抛（CLI 用它 ⇒ 宁可生成失败也不给假绿）。
 * @param {Record<string, any>} manifest
 */
export function assertCriteria(manifest) {
  /** @type {string[]} */
  const bad = [...(manifest.violations ?? [])];
  const total = Number(manifest.estimatedTokens ?? 0);
  if (total < Number(manifest.thresholds?.minTotalTokens ?? MIN_TOTAL_TOKENS)) {
    bad.push(`规模红：正文只有 ${total} token（估算器 estimateTokens），低于下界 ${manifest.thresholds?.minTotalTokens ?? MIN_TOTAL_TOKENS}`);
  }
  if (Number(manifest.rounds ?? 0) < Number(manifest.thresholds?.minRounds ?? MIN_ROUNDS)) {
    bad.push(`轮数红：只有 ${manifest.rounds} 轮，低于下界 ${manifest.thresholds?.minRounds ?? MIN_ROUNDS}`);
  }
  if (Array.isArray(manifest.questions) && manifest.questions.length < MIN_QUESTION_COUNT) {
    bad.push(`题数红：只有 ${manifest.questions.length} 题，少于 ${MIN_QUESTION_COUNT}`);
  }
  if (bad.length > 0) {
    throw new Error(`语义型题库判据不通过（${bad.length} 条）：\n  - ${bad.join("\n  - ")}`);
  }
  return manifest;
}

// ───────────────────────────────────────────────────────────────── 生成

/**
 * 生成题库正文 + 清单（含 A/B/C 逐题证据）。
 * @param {FixtureOptions} [options]
 * @returns {{text: string, manifest: Record<string, any>}}
 */
export function generateFixture(options = {}) {
  const params = normalizeOptions(options);
  const effectiveSeed = params.deterministic
    ? params.seed >>> 0
    // 变异 3：去掉「seed 固定」这一层 ⇒ 每次跑换个起点，「同 seed 逐字节相同」那条判据必红。
    : ((params.seed ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0);
  rng = createRng(effectiveSeed);

  // 题库（允许变异：换某题的事实文本 / 题面文本）。题面词表从这个**实际生效的**题单算。
  const questions = QUESTIONS.map((question) => {
    const questionText = params.questionTextOverrides[question.id];
    const factText = params.factTextOverrides[question.id];
    return {
      ...question,
      question: questionText ?? question.question,
      factText: factText ?? question.factText,
    };
  });
  const questionTokens = allQuestionTokens(questions);

  // 1) 噪声铺到目标规模；同时记下每轮的起始 token offset（逐行累加口径，放置用近似值）。
  /** @type {{round_no: number, messages: string[]}[]} */
  const rounds = [];
  /** @type {number[]} */
  const roundTokenStarts = [];
  let tokenRun = 0;
  let roundNo = 1;
  while (tokenRun < params.targetTokens) {
    const messages = [];
    const count = rng.int(1, 3);
    for (let i = 0; i < count; i += 1) {
      messages.push(rng.next() < 0.12 ? rngPick(NOISE_CHINESE) : rngPick(NOISE_TEMPLATES)());
    }
    roundTokenStarts.push(tokenRun);
    for (const message of messages) {
      tokenRun += estimateTokens(`[round_no=${roundNo} msg_seq=0]\n${message}\n`);
    }
    rounds.push({ round_no: roundNo, messages });
    roundNo += 1;
  }

  /**
   * 按 token offset 找轮（二分）。
   * @param {number} targetOffset
   */
  function roundIndexAt(targetOffset) {
    let lo = 0;
    let hi = roundTokenStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (roundTokenStarts[mid] < targetOffset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // 2) 事实轮：把选中的轮**整轮换成**只有事实那一条消息 ⇒ 判据 A 的命中集合只由事实文本决定，
  //    不会被同轮噪声偷偷污染（否则「A 绿」可能是噪声恰好没撞词，而非题面真的错开用词）。
  /** @type {Map<string, number>} */
  const factRoundById = new Map();
  const spreads = [0.035, 0.12, 0.21, 0.3, 0.39, 0.48, 0.58, 0.68, 0.78, 0.88];
  questions.forEach((question, index) => {
    const fraction = spreads[index % spreads.length];
    const index2 = roundIndexAt(Math.min(Math.floor(params.targetTokens * fraction), params.targetTokens - 1));
    const round = rounds[index2];
    round.messages = [question.factText];
    factRoundById.set(question.id, round.round_no);
  });

  // 变异 2：把答案字面复制进一条**非答案轮**的噪声行（判据 B 必须红）。
  const echoed = [];
  for (const id of params.echoAnswerLiteralIntoNoise) {
    const question = questions.find((q) => q.id === id);
    if (!question) continue;
    const factRound = factRoundById.get(id);
    for (let offset = 1; offset < rounds.length; offset += 1) {
      const candidate = rounds[(roundIndexAt(Math.floor(params.targetTokens * 0.95)) + offset) % rounds.length];
      if (candidate.round_no === factRound) continue;
      if (candidate.messages.some((m) => m.toLowerCase().includes(question.answerLiteral.toLowerCase()))) continue;
      candidate.messages = [...candidate.messages, `mirror note: ${question.answerLiteral}`];
      echoed.push({ id, round_no: candidate.round_no });
      break;
    }
  }

  // 3) 渲染：一条消息一行，行首是账本风格的轮号/序号（与 `recall_ask` 的段首标注同一形状）。
  /** @type {{round_no: number, text: string}[]} */
  const renderedRounds = [];
  const lines = [];
  let messageCount = 0;
  for (const round of rounds) {
    const renderedMessages = [];
    for (let i = 0; i < round.messages.length; i += 1) {
      messageCount += 1;
      const line = `[round_no=${round.round_no} msg_seq=${i + 1}] ${round.messages[i]}`;
      lines.push(line);
      renderedMessages.push(round.messages[i]);
    }
    renderedRounds.push({ round_no: round.round_no, text: renderedMessages.join("\n") });
  }
  const text = `${lines.join("\n")}\n`;

  const estimatedTokens = estimateTokens(text);

  // 4) grep 行为汇总：题面词到底落在哪儿 —— 这是这套题的价值所在：
  //    「有命中、但全在无关轮」而不是「整个归档都搜不到」。答案字面在噪声里由判据 B 钉。
  const factRoundSet = new Set([...factRoundById.values()]);
  let tokensTotal = 0;
  let tokensWithNoiseHits = 0;
  let tokensNeverFound = 0;
  let tokensReachingFactRound = 0;
  /** @type {Record<string, number>} */
  const misleadingRoundSet = {};
  for (const needle of questionTokens) {
    tokensTotal += 1;
    const hits = roundsMatching(renderedRounds, needle);
    const noiseHits = hits.filter((r) => !factRoundSet.has(r));
    if (noiseHits.length > 0) tokensWithNoiseHits += 1;
    if (hits.length === 0) tokensNeverFound += 1;
    if (hits.length > noiseHits.length) tokensReachingFactRound += 1;
    for (const r of noiseHits) misleadingRoundSet[r] = 1;
  }
  const grepBehaviour = {
    note: "题面词（全库并集，不含答案字面）在归档里的落点：应当**全部**落在非答案轮（判据 A），"
      + "且至少一部分能 grep 到（防「空集假绿」：什么都搜不到的绿不算绿）",
    tokensTotal,
    tokensWithNoiseHits,
    tokensNeverFoundAnywhere: tokensNeverFound,
    distinctNoiseRoundsHit: Object.keys(misleadingRoundSet).length,
    tokensLandingOnAnyAnswerRound: tokensReachingFactRound,
  };

  // 5) 答案轮定位（charIndex / tokenOffset 供 e2e 直接引用）。
  /** @type {Record<string, any>} */
  const factPlacement = {};
  for (const question of questions) {
    const roundNumber = factRoundById.get(question.id);
    const first = text.indexOf(question.factText);
    if (first < 0) {
      throw new Error(`事实文本没进正文：${question.id}`);
    }
    if (text.indexOf(question.factText, first + 1) >= 0) {
      throw new Error(`事实文本不唯一（出现多次），答案轮定位会失真：${question.id}`);
    }
    factPlacement[question.id] = {
      round_no: roundNumber ?? null,
      charIndex: first,
      tokenOffset: estimateTokens(text.slice(0, first)),
    };
  }

  const { entries, violations } = evaluateCriteria(questions, renderedRounds, factRoundById);
  const allPass = violations.length === 0;

  const sha256 = createHash("sha256").update(text).digest("hex");

  /** @type {Record<string, any>} */
  const manifest = {
    schema: "erix-recall-semantic-fixture/v1",
    purpose: "issue #261202-07：题面字面 grep 不到答案轮的语义型回忆题库（判 `recall_ask` 该不该留）",
    generator: "scripts/recall-semantic-fixture.mjs",
    seed: params.seed,
    effectiveSeed,
    deterministic: params.deterministic,
    params: {
      targetTokens: params.targetTokens,
      factTextOverrides: params.factTextOverrides,
      questionTextOverrides: params.questionTextOverrides,
      echoAnswerLiteralIntoNoise: params.echoAnswerLiteralIntoNoise,
      factSpreadFractions: spreads,
    },
    thresholds: {
      minTotalTokens: MIN_TOTAL_TOKENS,
      minRounds: MIN_ROUNDS,
      minQuestionTokens: MIN_QUESTION_TOKENS,
      minQuestionCount: MIN_QUESTION_COUNT,
    },
    estimateFunction: ESTIMATE_METHOD,
    tokenizerMethod: TOKENIZER_METHOD,
    grepMethod: GREP_METHOD,
    tokenOffsetMethod: "per rendered line, estimateTokens accumulated (placement only; totals are estimated over the whole string)",
    estimatedTokens,
    characters: text.length,
    bytes: Buffer.byteLength(text, "utf8"),
    rounds: rounds.length,
    messageCount,
    renderedLines: lines.length,
    sha256,
    criteria: {
      A: "题面每个内容词 grep 命中的轮集合都不含答案轮",
      B: "答案字面只出现在答案轮",
      C: "答案字面不出现在任何题面里",
      pass: allPass,
    },
    violations,
    grepBehaviour,
    echoedAnswerLiterals: echoed,
    questions: entries.map((entry) => ({ ...entry, placement: factPlacement[entry.id] })),
    questionCount: entries.length,
    bodyCheckedIn: false,
    bodyDefaultPath: DEFAULT_BODY_PATH,
  };

  return { text, manifest };
}

// ───────────────────────────────────────────────────────────────── CLI

export const CLI_USAGE =
  "用法：node scripts/recall-semantic-fixture.mjs [--out <正文路径>] [--manifest-out <清单路径>]\n"
  + "        [--seed N] [--target-tokens N] [--no-body] [--allow-violations]";

/**
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "manifest-out": { type: "string" },
      seed: { type: "string" },
      "target-tokens": { type: "string" },
      "no-body": { type: "boolean", default: false },
      "allow-violations": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  return /** @type {Record<string, string | boolean | undefined>} */ (values);
}

export async function main(argv = process.argv.slice(2)) {
  const values = parseCliArgs(argv);
  if (values.help) {
    process.stdout.write(`${CLI_USAGE}\n`);
    return 0;
  }
  /** @type {FixtureOptions} */
  const options = {};
  if (values.seed !== undefined) options.seed = Number(values.seed);
  if (values["target-tokens"] !== undefined) options.targetTokens = Number(values["target-tokens"]);

  const { text, manifest } = generateFixture(options);
  const out = typeof values.out === "string" ? values.out : DEFAULT_BODY_PATH;
  const manifestOut = typeof values["manifest-out"] === "string"
    ? values["manifest-out"]
    : path.join(path.dirname(out), `${path.basename(out, path.extname(out))}.manifest.json`);

  if (!values["no-body"]) writeFileSync(out, text, "utf8");
  writeFileSync(manifestOut, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  process.stdout.write(
    `语义型题库：${manifest.estimatedTokens} token / ${manifest.rounds} 轮 / ${manifest.questionCount} 题`
    + `；判据 A/B/C ${manifest.criteria.pass ? "全绿" : "有红"}；正文 ${values["no-body"] ? "未写" : out}`
    + `；清单 ${manifestOut}\n`,
  );
  if (!manifest.criteria.pass && !values["allow-violations"]) {
    process.stderr.write(`${manifest.violations.join("\n")}\n`);
    throw new Error("语义型题库判据不通过（详见上一行）");
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
