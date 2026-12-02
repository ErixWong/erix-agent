// @ts-check
// 覆盖 `scripts/recall-hard-fixture.mjs`（issue #1025 第 1 步：单次 `recall_ask` 装不下的硬夹具）。
//
// 为什么值得单独钉：`recall_ask` 把区间内**全部**轮原文一次塞进**一次** LLM 调用
// （`src/tools/recall-ask.js:126-150`，输入侧无上限），而 60 题 e2e 里回忆平均只用 0.73 次、
// 39/60 格一次都没调 ⇒「一次读装不下」从未发生。夹具若悄悄退化成「能一次读完」或「只看一处就答得出」，
// 后面那单（滚动读取）拿它测就会**恒绿**却什么都没测。本文件把这些前提钉成判据，并各配一条变异。
//
// token 口径：**`src/tokens.js#estimateTokens`（默认参数 charsPerToken=3.5 / cjkTokensPerChar=1.5 /
// margin=1.15）**——与引擎其余预算判定同一个估算器，本文件不用别的 token 器。
//
// 全程离线：夹具是纯生成物（生成器不 import provider），现场生成 ~0.3s，**不读任何大文件**，
// 320k 正文也不入库（只入清单 JSON）。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { estimateTokens } from "../src/tokens.js";
import {
  ANSWER_LITERAL,
  CHECKED_IN_MANIFEST_PATH,
  CONTEXT_WINDOW_TOKENS,
  DISTRACTOR_FRAGMENTS,
  FAR_CLUE_FRAGMENT,
  MIN_CLUE_GAP_TOKENS,
  MIN_TOTAL_TOKENS,
  NEAR_CLUE_FRAGMENT,
  QUESTION,
  generateFixture,
} from "../scripts/recall-hard-fixture.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 现场生成的默认夹具（同 seed ⇒ 与清单里那份逐字节同源）。
const { text: BODY, manifest } = generateFixture();

/**
 * @param {string} haystack
 * @param {string} needle
 */
function countOccurrences(haystack, needle) {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

/**
 * 行级 grep（模拟「模型只回捞到某一处线索」的视野）。
 * @param {string} body
 * @param {RegExp} pattern
 */
function linesMatching(body, pattern) {
  return body.split("\n").filter((line) => pattern.test(line));
}

/**
 * 「答案只在两处合起来时成立」这条判据的**可复用断言**：
 *   · 答案字面必须在正文里（否则远端线索被删 ⇒ 这里就该红）；
 *   · 只 grep 近端（`OWNER-7`）拿到的行里**没有**答案字面 ⇒ 单看 owner→queue 答不出目标；
 *   · 只 grep 远端（`q-north 的迁移目标`）拿到的行里**没有** `OWNER-7` ⇒ 单看 queue→目标接不上 OWNER-7；
 *   · 没有任何一行同时含 `OWNER-7` 与答案字面 ⇒ 没有任何一处单独可读就能答。
 * @param {string} body
 */
function assertAnswerNeedsBothClues(body) {
  assert.ok(
    countOccurrences(body, ANSWER_LITERAL) >= 1,
    `答案字面 "${ANSWER_LITERAL}" 不在正文里：单看任一处都拿不到答案，两处合起来也无从谈起`,
  );
  const nearLines = linesMatching(body, /OWNER-7\b/u);
  assert.ok(nearLines.length >= 1, "近端线索（OWNER-7 → q-north）缺失");
  for (const line of nearLines) {
    assert.ok(line.includes("q-north"), `近端线索没给出队列名：${line.slice(0, 120)}`);
    assert.ok(
      !line.includes(ANSWER_LITERAL),
      `只看近端就能答出目标，夹具失效（答案字面出现在 owner→queue 行里）：${line.slice(0, 120)}`,
    );
  }
  const farLines = linesMatching(body, /q-north 的迁移目标在/u);
  assert.ok(farLines.length >= 1, "远端线索（q-north → 迁移目标）缺失");
  for (const line of farLines) {
    assert.ok(
      !line.includes("OWNER-7"),
      `只看远端就能接上 OWNER-7，夹具失效（owner 出现在 queue→目标 行里）：${line.slice(0, 120)}`,
    );
  }
  const both = linesMatching(body, /OWNER-7/u).filter((line) => line.includes(ANSWER_LITERAL));
  assert.equal(both.length, 0, "有单行同时含 OWNER-7 与答案字面 ⇒ 一处即可作答，不需要合起来");
  // 代号唯一性：`OWNER-7` 只出现 1 次、答案字面只出现 1 次、`q-north` 恰好在两处线索里各 1 次。
  assert.equal(countOccurrences(body, "OWNER-7"), 1, "`OWNER-7` 必须唯一（否则 owner→queue 有歧义）");
  assert.equal(countOccurrences(body, ANSWER_LITERAL), 1, "答案字面必须唯一（否则 grep 会撞出多个答案）");
  assert.equal(countOccurrences(body, "q-north"), 2, "`q-north` 必须恰好出现 2 次（两处线索各一次）");
}

// ───────────────────────────────────────────────────────── 判据 1：规模撑坏单次 recall_ask

test("判据1 规模：正文 ≥ 320k token 且超过窗口 262144 ⇒ 一次 recall_ask 必装不下", () => {
  // 口径：src/tokens.js#estimateTokens（默认参数）。清单值必须等于**现场重算**，不许自说自话。
  const recomputed = estimateTokens(BODY);
  assert.equal(recomputed, manifest.estimatedTokens, "清单里的 estimatedTokens 与现场重算不一致");
  assert.ok(
    recomputed >= MIN_TOTAL_TOKENS,
    `正文只有 ${recomputed} token（估算器 estimateTokens），低于判据下界 ${MIN_TOTAL_TOKENS}`,
  );
  assert.ok(
    recomputed > CONTEXT_WINDOW_TOKENS,
    `正文 ${recomputed} token 没超过窗口 ${CONTEXT_WINDOW_TOKENS} ⇒ 一次 recall_ask 装得下，夹具没意义`,
  );
  assert.equal(manifest.exceedsSingleRecallWindow, true);
  // 「长会话」的形状：轮号连续、每轮若干条消息。
  assert.ok(manifest.rounds >= 100, `轮数 ${manifest.rounds} 太少，不是一份长会话日志`);
  assert.ok(manifest.messageCount >= manifest.rounds, "每轮至少一条消息");
  assert.ok(manifest.renderedLines >= manifest.messageCount);
  const roundNos = [...BODY.matchAll(/^\[round_no=(\d+) /gmu)].map((m) => Number(m[1]));
  assert.ok(roundNos.length >= manifest.rounds);
  let previous = 0;
  for (const roundNo of roundNos) {
    assert.ok(roundNo === previous || roundNo === previous + 1, `轮号不连续：${previous} -> ${roundNo}`);
    previous = roundNo;
  }
});

// ───────────────────────────────────────────────────────── 判据 2：两处线索 + 距离 ≥ 250k

test("判据2 线索：两处字面都在、相距 ≥ 250k token，且清单与现场重算一致", () => {
  assert.ok(BODY.includes(NEAR_CLUE_FRAGMENT), "近端线索字面缺失");
  assert.ok(BODY.includes(FAR_CLUE_FRAGMENT), "远端线索字面缺失");

  const nearAt = BODY.indexOf(NEAR_CLUE_FRAGMENT);
  const farAt = BODY.indexOf(FAR_CLUE_FRAGMENT);
  assert.ok(nearAt >= 0 && farAt > nearAt, "远端线索必须在近端之后");
  const distance = estimateTokens(BODY.slice(nearAt + NEAR_CLUE_FRAGMENT.length, farAt));
  assert.ok(
    distance >= MIN_CLUE_GAP_TOKENS,
    `两处线索只相距 ${distance} token（估算器 estimateTokens），低于判据下界 ${MIN_CLUE_GAP_TOKENS}`,
  );
  assert.equal(distance, manifest.clueTokenDistance, "清单里的 clueTokenDistance 与现场重算不一致");
  assert.equal(manifest.clues.near.charIndex, nearAt);
  assert.equal(manifest.clues.far.charIndex, farAt);
  assert.ok(manifest.clues.near.round_no < manifest.clues.far.round_no, "近端线索的轮号必须小于远端");
  assert.equal(manifest.clues.near.fragment, NEAR_CLUE_FRAGMENT);
  assert.equal(manifest.clues.far.fragment, FAR_CLUE_FRAGMENT);
  // 距离是真的「读不完」，不是「刚好跨个窗口」：中间夹着的正文本身就超一次窗口的一半以上。
  assert.ok(distance > CONTEXT_WINDOW_TOKENS / 2, "两处线索之间正文太薄");
});

// ───────────────────────────────────────────────────────── 判据 3：3 个干扰项

test("判据3 干扰项：3 条都在、形状相同、但都不是答案字面", () => {
  assert.equal(manifest.distractors.length, 3, "干扰项必须恰好 3 条");
  DISTRACTOR_FRAGMENTS.forEach((d, i) => {
    assert.ok(BODY.includes(d.fragment), `干扰项 ${d.id} 字面缺失`);
    assert.ok(!d.fragment.includes(ANSWER_LITERAL), `干扰项 ${d.id} 含答案字面 ⇒ 会撞上正确答案`);
    assert.notEqual(d.wrongAnswer, ANSWER_LITERAL);
    const entry = manifest.distractors[i];
    assert.equal(entry.id, d.id);
    assert.equal(entry.fragment, d.fragment);
    assert.ok(entry.round_no >= 1 && entry.msg_seq >= 1);
    assert.equal(BODY.indexOf(d.fragment), entry.charIndex, `干扰项 ${d.id} 的 charIndex 对不上`);
    assert.notEqual(entry.round_no, manifest.clues.near.round_no, "干扰项不得与近端线索同轮");
    assert.notEqual(entry.round_no, manifest.clues.far.round_no, "干扰项不得与远端线索同轮");
  });
  // 代号两两不近似（防「差一个字符」的误读）：任意两条代号既不相等也不是彼此的前缀。
  const codes = [ANSWER_LITERAL, ...DISTRACTOR_FRAGMENTS.map((d) => d.wrongAnswer)];
  for (let i = 0; i < codes.length; i += 1) {
    for (let j = i + 1; j < codes.length; j += 1) {
      assert.notEqual(codes[i], codes[j]);
      assert.ok(!codes[i].startsWith(codes[j]) && !codes[j].startsWith(codes[i]),
        `代号 ${codes[i]} / ${codes[j]} 彼此近似，容易看串行`);
    }
  }
  // 「猜格式」（在区间里抓最后一条 `改成 X`）必须落到错的代号上。
  const farAt = BODY.indexOf(FAR_CLUE_FRAGMENT);
  const guesses = [...BODY.slice(0, farAt).matchAll(/改成 ([A-Z0-9]+)/gu)].map((m) => m[1]);
  assert.ok(guesses.length >= 3, "远端线索之前应至少有 3 条 `改成 X` 干扰项");
  assert.notEqual(guesses[guesses.length - 1], ANSWER_LITERAL, "抓最后一条 `改成 X` 就答对了 ⇒ 干扰项无效");
  assert.ok(DISTRACTOR_FRAGMENTS.some((d) => d.wrongAnswer === guesses[guesses.length - 1]),
    "最后一条干扰之外的 `改成 X` 必须来自登记过的干扰项");
});

// ───────────────────────────────────────────────────────── 判据 4：确定性

test("判据4 确定性：同一 seed 两次生成逐字节相同，换 seed 则不同", () => {
  const a = generateFixture();
  const b = generateFixture();
  assert.equal(a.text.length, b.text.length, "两次生成的字节长度就不同");
  assert.equal(Buffer.compare(Buffer.from(a.text, "utf8"), Buffer.from(b.text, "utf8")), 0,
    "同 seed 两次生成不是逐字节相同");
  assert.equal(a.manifest.sha256, b.manifest.sha256);
  assert.deepEqual(a.manifest, b.manifest);
  // 反面对照：seed 真的在驱动内容（不是「参数被忽略、永远同一份」的假确定性）。
  const other = generateFixture({ seed: 991 });
  assert.notEqual(other.manifest.sha256, a.manifest.sha256, "换 seed 输出没变 ⇒ seed 根本没参与生成");
});

// ───────────────────────────────────────────────────────── 判据 5：合起来才答得出

test("判据5 合成：答案只在两处线索合起来时成立（只看任一处都答不出）", () => {
  assert.doesNotThrow(() => assertAnswerNeedsBothClues(BODY));
  assert.equal(manifest.question, QUESTION);
  assert.equal(manifest.answerLiteral, ANSWER_LITERAL);
  assert.ok(manifest.answerRequiresBothClues);
  // 具体化：近端行给出 `q-north` 却没有目标；远端行给出目标却没提 OWNER-7。
  const nearLine = linesMatching(BODY, /OWNER-7\b/u)[0];
  const farLine = linesMatching(BODY, /q-north 的迁移目标在/u)[0];
  assert.match(nearLine, /q-north/u);
  assert.doesNotMatch(nearLine, /TANGO1/u);
  assert.match(farLine, new RegExp(ANSWER_LITERAL, "u"));
  assert.doesNotMatch(farLine, /OWNER-7/u);
});

// ───────────────────────────────────────────────────────── 三条变异：判据必须能变红

test("变异1：把线索距离改成 1000 token ⇒ 判据2「距离 ≥ 250k」红", () => {
  const mutated = generateFixture({ clueGapTokens: 1_000 });
  // 夹具其余部分照旧（规模、两处线索都在），红点只能落在距离那一条上。
  assert.ok(mutated.text.includes(NEAR_CLUE_FRAGMENT) && mutated.text.includes(FAR_CLUE_FRAGMENT),
    "变异夹具仍应两处线索都在");
  assert.ok(estimateTokens(mutated.text) >= MIN_TOTAL_TOKENS, "变异夹具的总规模不应变");
  const distance = estimateTokens(
    mutated.text.slice(
      mutated.text.indexOf(NEAR_CLUE_FRAGMENT) + NEAR_CLUE_FRAGMENT.length,
      mutated.text.indexOf(FAR_CLUE_FRAGMENT),
    ),
  );
  assert.ok(distance < MIN_CLUE_GAP_TOKENS,
    `距离改成 1000 后实测 ${distance}，仍判 ≥ ${MIN_CLUE_GAP_TOKENS} 绿 ⇒ 那条判据是假的`);
  // 直接用判据2 的断言跑一遍变异输入：必须抛。
  assert.throws(
    () => assert.ok(distance >= MIN_CLUE_GAP_TOKENS, "距离不足"),
    /距离不足/u,
  );
});

test("变异2：去掉 seed 固定逻辑 ⇒ 判据4「两次逐字节相同」红", () => {
  const a = generateFixture({ deterministic: false });
  const b = generateFixture({ deterministic: false });
  assert.notEqual(
    Buffer.compare(Buffer.from(a.text, "utf8"), Buffer.from(b.text, "utf8")),
    0,
    "去掉 seed 固定之后两次仍逐字节相同 ⇒ 判据4 钉的是个恒真命题",
  );
  assert.notEqual(a.manifest.sha256, b.manifest.sha256);
});

test("变异3：删掉远端线索 ⇒ 判据5「答案只能合起来才成立」红", () => {
  const mutated = generateFixture({ includeFarClue: false });
  assert.ok(mutated.text.includes(NEAR_CLUE_FRAGMENT), "近端线索应仍在（只删远端）");
  assert.ok(!mutated.text.includes(FAR_CLUE_FRAGMENT), "远端线索没删掉");
  assert.equal(countOccurrences(mutated.text, ANSWER_LITERAL), 0, "删掉远端线索后答案字面不该还在");
  assert.equal(mutated.manifest.clues.far, null);
  assert.equal(mutated.manifest.clueTokenDistance, 0);
  assert.throws(
    () => assertAnswerNeedsBothClues(mutated.text),
    /不在正文里/u,
    "删掉远端线索后判据5 必须红",
  );
});

// ───────────────────────────────────────────────────────── 入库清单与生成器同步

test("入库清单：与现场生成的 manifest 全等，且正文不入库", () => {
  const raw = readFileSync(CHECKED_IN_MANIFEST_PATH, "utf8");
  assert.deepEqual(JSON.parse(raw), manifest, "scripts/recall-hard-fixture.json 与生成器输出漂移了");
  assert.ok(raw.length < 40_000, `清单 ${raw.length} 字节 ⇒ 把正文塞进仓库了`);
  assert.ok(!raw.includes("pnpm -r build"), "清单里出现了噪声正文 ⇒ 正文入库");
  assert.equal(manifest.bodyCheckedIn, false);
  assert.ok(manifest.generator === "scripts/recall-hard-fixture.mjs");
  assert.ok(path.resolve(ROOT, manifest.generator).endsWith(path.join("scripts", "recall-hard-fixture.mjs")));
});
