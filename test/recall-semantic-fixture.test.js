// @ts-check
// 覆盖 `scripts/recall-semantic-fixture.mjs`（issue #261202-07：**grep 打不中答案轮**的语义型回忆题库）。
//
// 为什么值得单独钉：上一套硬夹具（`OWNER-7` / `q-north` / `TANGO1`）实测 `grepOnly` 10/10、
// `realRecall` 10/10、`askOnly` 1/10 —— 全是「有辨识度字面」型，grep 一次就落到答案轮，
// 模型回忆根本没出场机会，所以那套题**回答不了**「`recall_ask` 该不该留」。本文件钉的是新夹具的
// 立命之本：题面的任何字面都指不到答案那一轮（判据 A）、答案字面唯一（判据 B）、答案字面反推不出题面
// （判据 C）。这三条只要有一条悄悄退化，整套 e2e 结论就作废，所以逐题断言、且每条判据各配一条变异。
//
// 本文件**不信清单自说自话**：`tokenHitRounds` / `answerLiteralRounds` 一律从正文**现场重算**再比对，
// 清单只是被审的对象。grep 语义与生成器一致：逐轮、大小写不敏感的子串命中（等价 `grep -F`）。
//
// token 口径：**`src/tokens.js#estimateTokens`（默认参数 charsPerToken=3.5 / cjkTokensPerChar=1.5 /
// margin=1.15）**——规模判据用它现场重算，本文件不用别的 token 器。
//
// 全程离线：夹具纯生成（生成器不 import provider），一次现场生成 ~0.3s；120k 正文不入库。

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { estimateTokens } from "../src/tokens.js";
import {
  CHECKED_IN_MANIFEST_PATH,
  DEFAULT_SEED,
  MIN_QUESTION_COUNT,
  MIN_QUESTION_TOKENS,
  MIN_ROUNDS,
  MIN_TOTAL_TOKENS,
  QUESTIONS,
  assertCriteria,
  contentTokens,
  generateFixture,
} from "../scripts/recall-semantic-fixture.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 现场生成的默认夹具（同 seed ⇒ 与入库清单同源）。
const { text: BODY, manifest } = generateFixture();

/**
 * 把正文按轮切开：`[round_no=N msg_seq=i] <消息>`，同一轮的消息拼成一段（与生成器的「轮」同形）。
 * @param {string} body
 * @returns {{round_no: number, text: string, messages: string[]}[]}
 */
function parseRounds(body) {
  /** @type {{round_no: number, messages: string[]}[]} */
  const grouped = [];
  let current = null;
  for (const line of body.split("\n")) {
    const matched = /^\[round_no=(\d+) msg_seq=(\d+)\] (.*)$/u.exec(line);
    if (!matched) continue;
    const roundNo = Number(matched[1]);
    if (!current || current.round_no !== roundNo) {
      current = { round_no: roundNo, messages: [] };
      grouped.push(current);
    }
    current.messages.push(matched[3]);
  }
  return grouped.map((round) => ({
    round_no: round.round_no,
    messages: round.messages,
    text: round.messages.join("\n"),
  }));
}

const ROUNDS = parseRounds(BODY);

/**
 * 「grep 一个词会落到哪些轮」——逐轮大小写不敏感子串命中（等价 `grep -F` 的命中集合）。
 * @param {string} needle
 * @param {{round_no: number, text: string}[]} rounds
 */
function hitRounds(needle, rounds = ROUNDS) {
  const needleLower = needle.toLowerCase();
  return rounds.filter((round) => round.text.toLowerCase().includes(needleLower)).map((round) => round.round_no);
}

/**
 * @param {string} haystack
 * @param {string} needle
 */
function countOccurrences(haystack, needle) {
  const needleLower = needle.toLowerCase();
  const hay = haystack.toLowerCase();
  let count = 0;
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needleLower, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

/** 答案轮轮号集合（10 个）。 */
const FACT_ROUNDS = new Set(QUESTIONS.map((q) => manifest.questions.find((e) => e.id === q.id).factRound));

// ───────────────────────────────────────────────────── 判据 A：题面任何字面都指不到答案轮

test("判据A：每题每个题面内容词 grep 命中的轮集合都**不含**答案轮（逐题，现场重算）", () => {
  assert.equal(manifest.questions.length, MIN_QUESTION_COUNT, "题数不是 10");
  for (const entry of manifest.questions) {
    const label = `${entry.id}（题面「${entry.question}」/ 答案轮 ${entry.factRound}）`;
    assert.ok(entry.factRound >= 1, `${label}: 没有答案轮`);
    assert.ok(entry.questionTokens.length >= MIN_QUESTION_TOKENS,
      `${label}: 题面只有 ${entry.questionTokens.length} 个内容词（< ${MIN_QUESTION_TOKENS}）⇒ 判据 A 是空集假绿`);
    // 词表本身要能复算（清单不许自己另立一套词）。
    assert.deepEqual(entry.questionTokens, contentTokens(entry.question), `${label}: 清单词表与现场分词不一致`);

    for (const token of entry.questionTokens) {
      const hits = hitRounds(token);
      assert.deepEqual(entry.tokenHitRounds[token], hits, `${label}: token "${token}" 的命中轮清单与现场重算不符`);
      assert.ok(!hits.includes(entry.factRound),
        `${label}: 题面词 "${token}" 能 grep 到答案轮（命中 ${hits.join(",")}）⇒ 这道题字面就能打中，是废题`);
    }
    // 反「空集假绿」：至少一个题面词在归档里**能**搜到（否则 grep 空手，A 绿得没意义）。
    const reachable = entry.questionTokens.filter((token) => hitRounds(token).length > 0);
    assert.ok(reachable.length >= 1, `${label}: 题面词在归档里一个都 grep 不到 ⇒ grep 视野为空，A 的绿是假的`);
    for (const token of reachable) {
      for (const roundNo of hitRounds(token)) {
        assert.ok(!FACT_ROUNDS.has(roundNo),
          `${label}: 题面词 "${token}" 落到了**某个**答案轮 ${roundNo} ⇒ 全库层面 grep 会指错答案`);
      }
    }
  }
  assert.equal(manifest.grepBehaviour.tokensLandingOnAnyAnswerRound, 0);
  assert.equal(manifest.criteria.pass, true, `默认夹具竟有违规：${manifest.violations.join(" / ")}`);
  assert.doesNotThrow(() => assertCriteria(manifest));
});

// ───────────────────────────────────────────────────── 判据 B：答案字面只在答案轮

test("判据B：答案字面在归档里**只出现在**答案轮（逐题，现场重算）", () => {
  for (const entry of manifest.questions) {
    const label = `${entry.id}（答案字面 "${entry.answerLiteral}" / 答案轮 ${entry.factRound}）`;
    const rounds = hitRounds(entry.answerLiteral);
    assert.deepEqual(entry.answerLiteralRounds, rounds, `${label}: 清单的命中轮与现场重算不符`);
    assert.deepEqual(rounds, [entry.factRound],
      `${label}: 答案字面出现在轮 ${rounds.join(",") || "（一处都没有）"} ⇒ 唯一答案轮不成立，grep 会撞出多个答案`);
    assert.ok(entry.factText.toLowerCase().includes(entry.answerLiteral.toLowerCase()),
      `${label}: 事实文本里根本没有答案字面`);
    // 逐字节数一遍：正文里的出现次数 == 答案轮里的出现次数（别处一次都不许有）。
    assert.equal(countOccurrences(BODY, entry.answerLiteral), countOccurrences(entry.factText, entry.answerLiteral),
      `${label}: 全文出现次数与答案轮出现次数不等 ⇒ 别处还有`);
  }
  // 答案字面之间不许互相吃掉（否则「grep 到答案」本身有歧义）。
  const literals = manifest.questions.map((q) => q.answerLiteral.toLowerCase());
  assert.equal(new Set(literals).size, literals.length, "答案字面有重复");
  for (const a of literals) {
    for (const b of literals) {
      if (a === b) continue;
      assert.ok(!a.includes(b), `答案字面 "${a}" 含 "${b}" ⇒ grep 会串行`);
    }
  }
});

// ───────────────────────────────────────────────────── 判据 C：答案字面反推不出题面

test("判据C：答案字面不出现在**任何**题面里（逐题）", () => {
  for (const entry of manifest.questions) {
    const needle = entry.answerLiteral.toLowerCase();
    for (const other of manifest.questions) {
      assert.ok(!other.question.toLowerCase().includes(needle),
        `${entry.id}: 答案字面 "${entry.answerLiteral}" 出现在题面 ${other.id}（「${other.question}」）里 ⇒ 单看题面就能反推`);
    }
    assert.equal(entry.criteria.C, true, `${entry.id}: 清单自己就标了 C 红`);
  }
});

// ───────────────────────────────────────────────────── 结构：A 的证据不许被同轮噪声污染

test("结构：答案轮的正文**只有**事实那一条，且事实确实落在那一轮", () => {
  assert.equal(FACT_ROUNDS.size, MIN_QUESTION_COUNT, "答案轮数与题数不等 ⇒ 两题挤在同一轮");
  for (const entry of manifest.questions) {
    const round = ROUNDS.find((r) => r.round_no === entry.factRound);
    assert.ok(round, `${entry.id}: 正文里找不到答案轮 ${entry.factRound}`);
    assert.equal(round.messages.length, 1,
      `${entry.id}: 答案轮混进了 ${round.messages.length} 条消息 ⇒ 判据 A 的命中集合可能被噪声污染`);
    assert.equal(round.text, entry.factText, `${entry.id}: 答案轮正文与清单 factText 不符`);
    assert.ok(entry.placement.charIndex >= 0 && BODY.slice(entry.placement.charIndex).startsWith(entry.factText),
      `${entry.id}: 清单 charIndex 指不到事实文本`);
  }
  // 事实要埋得开（不是挤在开头一段）。
  const offsets = manifest.questions.map((q) => q.placement.tokenOffset);
  assert.ok(offsets[offsets.length - 1] - offsets[0] > MIN_TOTAL_TOKENS / 2,
    `事实只铺在 ${offsets[0]}~${offsets[offsets.length - 1]} token ⇒ 埋得太集中`);
  assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b), "事实的 token 顺序与题序不一致");
});

// ───────────────────────────────────────────────────── 规模与形状

test("规模：正文 ≥ 120k token（`src/tokens.js#estimateTokens`）且是一份长会话", () => {
  const recomputed = estimateTokens(BODY);
  assert.equal(recomputed, manifest.estimatedTokens, "清单 estimatedTokens 与现场重算（estimateTokens）不一致");
  assert.ok(recomputed >= MIN_TOTAL_TOKENS,
    `正文只有 ${recomputed} token（估算器 src/tokens.js#estimateTokens），低于判据下界 ${MIN_TOTAL_TOKENS}`);
  assert.ok(manifest.rounds >= MIN_ROUNDS, `轮数 ${manifest.rounds} 太少（下界 ${MIN_ROUNDS}）`);
  assert.equal(manifest.rounds, ROUNDS.length, "清单轮数与正文实切不一致");
  assert.equal(manifest.messageCount, ROUNDS.reduce((sum, r) => sum + r.messages.length, 0));
  // 轮号连续（连续的轮次，recall 的区间读取才成立）。
  let previous = 0;
  for (const round of ROUNDS) {
    assert.equal(round.round_no, previous + 1, `轮号不连续：${previous} -> ${round.round_no}`);
    assert.ok(round.messages.length >= 1, `轮 ${round.round_no} 是空轮`);
    previous = round.round_no;
  }
  // 噪声得是真的「无关噪声」：一大半轮里连一个题面词都没有。
  const noiseRounds = ROUNDS.filter((r) => !FACT_ROUNDS.has(r.round_no));
  assert.ok(noiseRounds.length >= manifest.rounds - MIN_QUESTION_COUNT);
  assert.ok(manifest.grepBehaviour.distinctNoiseRoundsHit > 100,
    `题面词只误导到 ${manifest.grepBehaviour.distinctNoiseRoundsHit} 个噪声轮 ⇒ 噪声太单薄`);
});

// ───────────────────────────────────────────────────── 确定性

test("确定性：同一 seed 两次生成逐字节相同，换 seed 则不同", () => {
  const a = generateFixture();
  const b = generateFixture();
  assert.equal(Buffer.compare(Buffer.from(a.text, "utf8"), Buffer.from(b.text, "utf8")), 0,
    "同 seed 两次生成不是逐字节相同");
  assert.equal(a.manifest.sha256, b.manifest.sha256);
  assert.deepEqual(a.manifest, b.manifest);
  assert.equal(a.manifest.seed, DEFAULT_SEED);
  const other = generateFixture({ seed: 4242 });
  assert.notEqual(other.manifest.sha256, a.manifest.sha256, "换 seed 输出没变 ⇒ seed 根本没参与生成");
});

// ───────────────────────────────────────────────────── 变异 1：判据 A 必须红

test("变异1：把某题的事实文本改到含题面词 ⇒ 判据 A 红", () => {
  const target = manifest.questions[0];
  const mutated = generateFixture({
    factTextOverrides: { [target.id]: "north 分区的地方最先吃不消，消息堆积在 14:02 触顶" },
  });
  // 红点只该落在被改的那一题上，其余 9 题仍绿。
  const red = mutated.manifest.questions.filter((e) => !e.criteria.A);
  assert.deepEqual(red.map((e) => e.id), [target.id], `判据 A 红的题不是且仅是 ${target.id}：${red.map((e) => e.id).join(",")}`);
  const entry = mutated.manifest.questions.find((e) => e.id === target.id);
  // 现场重算一遍：确实有题面词能 grep 到它的答案轮（不许只是清单标注错）。
  const reached = entry.questionTokens.filter((token) => hitRounds(token, parseRounds(mutated.text)).includes(entry.factRound));
  assert.ok(reached.length >= 1, `改了事实文本却没有题面词落到答案轮 ⇒ 这条变异没打到判据 A`);
  assert.ok(mutated.manifest.violations.some((v) => v.includes("判据 A 红")), "violations 里没有判据 A 红的记录");
  assert.throws(() => assertCriteria(mutated.manifest), /判据 A 红/u);
  // 其余判据不该被这条变异牵连（红点定位）。
  assert.ok(mutated.manifest.questions.every((e) => e.criteria.B && e.criteria.C), "变异1 牵连到了 B/C");
});

// ───────────────────────────────────────────────────── 变异 2：判据 B 必须红

test("变异2：把答案字面复制进一条噪声轮 ⇒ 判据 B 红", () => {
  const target = manifest.questions[2];
  const mutated = generateFixture({ echoAnswerLiteralIntoNoise: [target.id] });
  const rounds = hitRounds(target.answerLiteral, parseRounds(mutated.text));
  assert.ok(rounds.length >= 2, `答案字面仍只在轮 ${rounds.join(",")} ⇒ 变异没把它复制进噪声`);
  assert.ok(rounds.includes(target.factRound), "答案轮上的答案字面被弄丢了");
  assert.ok(rounds.some((r) => !FACT_ROUNDS.has(r)), "复制出去的这一份没落在非答案轮");
  const entry = mutated.manifest.questions.find((e) => e.id === target.id);
  assert.equal(entry.criteria.B, false, "答案字面已重复，清单却仍标 B 绿");
  assert.ok(mutated.manifest.violations.some((v) => v.includes("判据 B 红")));
  assert.throws(() => assertCriteria(mutated.manifest), /判据 B 红/u);
  assert.equal(mutated.manifest.questions.filter((e) => !e.criteria.A).length, 0, "变异2 牵连到了 A");
});

// ───────────────────────────────────────────────────── 变异 3：确定性必须红

test("变异3：去掉 seed 固定 ⇒ 「同 seed 两次逐字节相同」红", () => {
  const a = generateFixture({ deterministic: false });
  const b = generateFixture({ deterministic: false });
  assert.notEqual(Buffer.compare(Buffer.from(a.text, "utf8"), Buffer.from(b.text, "utf8")), 0,
    "去掉 seed 固定之后两次仍逐字节相同 ⇒ 那条判据钉的是恒真命题");
  assert.notEqual(a.manifest.sha256, b.manifest.sha256);
});

// ───────────────────────────────────────────────────── 变异 4：规模必须红

test("变异4：规模降到 50k token ⇒ 规模判据红（且只有它红）", () => {
  const small = generateFixture({ targetTokens: 50_000 });
  const recomputed = estimateTokens(small.text);
  assert.ok(recomputed < MIN_TOTAL_TOKENS,
    `只降到 ${recomputed} token？实测没低于下界 ${MIN_TOTAL_TOKENS} ⇒ 变异没打到规模`);
  assert.ok(small.manifest.questions.every((e) => e.criteria.pass),
    "规模变异把 A/B/C 也带红了 ⇒ 红点定位不清");
  assert.throws(() => assertCriteria(small.manifest), /规模红/u);
});

// ───────────────────────────────────────────────────── 变异 5：判据 C 必须红

test("变异5：把某题的答案字面嵌进另一题的题面 ⇒ 判据 C 红", () => {
  const donor = manifest.questions[7];   // ledger-core
  const victim = manifest.questions[0];  // 改它的题面
  const mutated = generateFixture({
    questionTextOverrides: { [victim.id]: `${victim.question.replace("？", "")}，是不是 ${donor.answerLiteral}？` },
  });
  const donorEntry = mutated.manifest.questions.find((e) => e.id === donor.id);
  assert.equal(donorEntry.criteria.C, false, "答案字面已出现在别的题面里，清单却仍标 C 绿");
  assert.ok(mutated.manifest.violations.some((v) => v.includes("判据 C 红") && v.includes(donor.id)));
  assert.throws(() => assertCriteria(mutated.manifest), /判据 C 红/u);
  // 红点定位：C 独立可红（题面词 "ledger-core" 命中的是 donor 的答案轮，不是 victim 的 ⇒ victim 的 A 仍绿）。
  assert.ok(mutated.manifest.questions.every((e) => e.criteria.A && e.criteria.B), "变异5 牵连到了 A/B");
});

// ───────────────────────────────────────────────────── 入库清单与正文不入库

test("入库清单：与现场生成的 manifest 全等，120k 正文不入库", () => {
  const raw = readFileSync(CHECKED_IN_MANIFEST_PATH, "utf8");
  assert.deepEqual(JSON.parse(raw), manifest, "scripts/recall-semantic-fixture.json 与生成器输出漂移了");
  assert.ok(raw.length < 60_000, `清单 ${raw.length} 字节 ⇒ 把正文塞进仓库了`);
  assert.ok(!raw.includes("pnpm --filter"), "清单里出现了噪声正文 ⇒ 正文入库");
  assert.ok(!raw.includes("tsc -p packages/"), "清单里出现了噪声正文 ⇒ 正文入库");
  assert.equal(manifest.bodyCheckedIn, false);
  assert.ok(!existsSync(path.join(ROOT, "scripts", "recall-semantic-fixture.txt")),
    "正文被提交进 scripts/ 了（判据：正文不入库）");
  assert.equal(manifest.generator, "scripts/recall-semantic-fixture.mjs");
  assert.ok(path.resolve(ROOT, manifest.generator).endsWith(path.join("scripts", "recall-semantic-fixture.mjs")));
  assert.match(manifest.estimateFunction, /estimateTokens \(src\/tokens\.js/u);
});
