// @ts-check
// 折叠摘要提示词的**节表**（issue #261128-05 → issue #1195 里程碑 3：三节全裁）。
//
// 历史：六节 → 四节（#261127-18）→ 三节（#261128-05，删 `## 教训与坑`）→ **零节**（#1195：
// 删 `## 行动` / `## 遗留` / `## 关键词`）。
// #1195 的理由不是省 token，是**结构成本 > 收益**：引擎从来不解析小节（`parseSummarizerMeta`
// 只切 `标题：` / `描述：` / `白板：`），而三节逼着模型在「描述」之外再写一遍同一件事，还要
// 抢摘要输出预算（`## 行动` 被剪就没了）。三节里的硬要求全部搬到新家：
//   · 改动要点 + 验证结论 + 2–4 个原文里的字面词 → `描述：` 的必含三样；
//   · 未完成项 + 「已完成项禁止重做」 → 白板 `## 待办`（整块覆盖写，做完即退场）。
//
// 判据是**双向**的：退役节名一个不剩（否则模型仍可能照旧习惯写），
// 现在还活着的三段元信息（标题 / 描述 / 白板）按顺序齐备且各一次。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SUMMARIZER_PROMPT_GUIDE } from "../../src/compact/fold-llm.js";

// 历次退役的节名。新增退役项时**追加**，不要删旧项 —— 这条判据防的是「旧名字又长回来」。
const RETIRED_SECTION_TITLES = [
  "## 阶段", // #261127-18：并进 `## 行动`
  "## 已改文件", // #261127-18：并进 `## 行动`（文件清单归 Git）
  "## 已验证项", // #261127-18：并进 `## 行动`（验证结论是行动的结果）
  "## 下一步", // #261127-18：改名 `## 遗留`
  "## 主题词面包屑", // #261127-18：改名 `## 关键词`
  "## 教训与坑", // #261128-05：住白板 `runs.board` 的 `## 教训`
  "## 行动", // #1195：三节全裁（改动要点 + 验证结论进 `描述：`）
  "## 遗留", // #1195：未完成项进白板 `## 待办`
  "## 关键词", // #1195：检索面词进 `描述：`（2–4 个原文里的字面词）
  "## 事实", // #1198：白板推荐结构去掉 `## 事实`（细节不抄进白板）
];

// 还活着的三段元信息（不是 `## ` 小节，是引擎真正解析的三行/一段）。
const CURRENT_META_FIELDS = ["标题：", "描述：", "白板："];

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test("#261128-05-1 退役节名一个不剩（提示词里）", () => {
  for (const retired of RETIRED_SECTION_TITLES) {
    assert.equal(
      SUMMARIZER_PROMPT_GUIDE.includes(retired), false,
      `退役节名必须彻底消失：${retired}`,
    );
  }
});

test("#261128-05-2 三段元信息按顺序齐备，且各出现一次（issue #1195：不再有任何 `## ` 正文小节）", () => {
  const indexes = CURRENT_META_FIELDS.map((field) => SUMMARIZER_PROMPT_GUIDE.indexOf(field));
  for (const [i, index] of indexes.entries()) {
    assert.notEqual(index, -1, `缺元信息行：${CURRENT_META_FIELDS[i]}`);
  }
  assert.deepEqual(
    [...indexes].sort((a, b) => a - b), indexes,
    `三段顺序必须如此（实得下标 ${indexes.join(",")}）`,
  );
  for (const field of CURRENT_META_FIELDS) {
    // 按**行首**数：正文里还会提到「白板：」前缀（留空口径那条规则），那不是元信息行。
    const lineStarts = SUMMARIZER_PROMPT_GUIDE
      .split("\n")
      .filter((line) => line.startsWith(field)).length;
    assert.equal(lineStarts, 1, `「${field}」必须在行首恰出现一次`);
  }
});

test("#261128-05-3 三节里的硬要求搬了家、没丢", () => {
  // 「已完成项禁止重做」：原本在 `## 遗留`，现在住白板 `## 待办` 的规则里。
  assert.equal(countOf(SUMMARIZER_PROMPT_GUIDE, "已完成项禁止重做"), 1,
    "「已完成项禁止重做」必须恰出现一次（白板 `## 待办` 规则里）");
  assert.match(SUMMARIZER_PROMPT_GUIDE, /## 待办/,
    "未完成项要写进白板的 `## 待办`");
  // 「用原文里的字面词」：原本是 `## 关键词` 的检索面，现在住 `描述：` 的必含四样。
  assert.match(SUMMARIZER_PROMPT_GUIDE, /2–4 个原文里出现过的字面词/,
    "检索面词从整节降级成 2–4 个字面词（写进 `描述：`）");
  assert.match(SUMMARIZER_PROMPT_GUIDE, /检索原文的线索/,
    "字面词必须说明是之后检索原文的线索");
  // 验证结论：原本在 `## 行动`，现在也是 `描述：` 的必含四样之一。
  assert.match(SUMMARIZER_PROMPT_GUIDE, /验证结论/,
    "验证结论必须写进 `描述：`");
  // issue #1198：白板不许抄细节（真机白板超限的根因是 `## 事实` 抄了文件计数/常量表/类名列表）。
  assert.match(SUMMARIZER_PROMPT_GUIDE, /不要把细节抄进白板/,
    "必须明确禁止把细节抄进白板");
  assert.equal(SUMMARIZER_PROMPT_GUIDE.includes("## 事实"), false,
    "白板推荐结构不得再有 `## 事实`（细节属于描述、笔记或原文）");
  // issue #1198：过时的矛盾旧句一个不剩。
  for (const stale of ["在第一个 `##` 小节之前", "严格使用以下分节", "三行元信息"]) {
    assert.equal(SUMMARIZER_PROMPT_GUIDE.includes(stale), false,
      `过时旧句必须消失：${stale}`);
  }
});

test("#261128-05-4 退役节名只在白名单消费者里出现（别处不许再抄一份节表）", () => {
  const srcRoot = fileURLToPath(new URL("../../src/", import.meta.url));
  /** @type {string[]} */
  const hits = [];
  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const filePath = path.join(entry.parentPath ?? entry.path, entry.name);
    const text = fs.readFileSync(filePath, "utf8");
    // refactor-261201-07 / issue #1027：这两个是**消费者**不是定义者（从 description 里提取
    // `## 遗留` 当表行的「遗留」列）。白名单。
    const isConsumer = filePath.endsWith(path.join("compact", "history-render.js"))
      || filePath.endsWith(path.join("compact", "render-input.js"));
    if (isConsumer) continue;
    for (const retired of RETIRED_SECTION_TITLES) {
      for (const line of text.split("\n")) {
        if (!line.includes(retired)) continue;
        // 注释里的历史说明（「已裁掉 `## 行动`」）不算又抄一份节表。
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
        hits.push(`${path.relative(srcRoot, filePath)}:${retired}`);
      }
    }
  }
  assert.deepEqual(hits.sort(), [],
    "退役节名不许在提示词或代码里重新出现（注释里的历史说明除外）");
});

// copilot 复审（#988）：位置不是装饰：解析器按**第一个 `##`** 切正文、按**白板行**切白板，
// 「恢复提示」跑到正文中间会让 `withRecoveryHint` 的幂等检查失效（它靠 `summary.includes(recoveryHint)`
// 判「已经带过」）。
test("#261128-05-5 位置纪律：白板是最后一段，恢复提示在最后且与前一行为空行", () => {
  const guide = SUMMARIZER_PROMPT_GUIDE;
  const descLine = guide.indexOf("描述：");
  const boardLine = guide.indexOf("白板：");
  const recovery = guide.indexOf("恢复提示：");
  assert.ok(descLine > 0 && boardLine > descLine,
    "白板段必须在 标题/描述 之后（它是整份输出的最后一段）");
  assert.ok(recovery > boardLine, "「恢复提示：」必须排在白板段之后");
  for (const anchor of ["标题：", "描述：", "白板：", "恢复提示："]) {
    const at = guide.indexOf(anchor);
    assert.ok(at > 0, `缺「${anchor}」`);
    assert.equal(guide[at - 1], "\n", `「${anchor}」必须另起一行`);
  }
  const recoveryAt = guide.indexOf("恢复提示：");
  assert.equal(guide[recoveryAt - 2], "\n", "「恢复提示：」之前必须有一个空行");
  // 它必须是**最后一段折叠内容**：之后没有节标题、提示本体只有一行、紧跟空行与保真层留痕规则。
  const after = guide.slice(recoveryAt);
  assert.equal(after.includes("## "), false,
    `「恢复提示：」之后不许再有节标题，实测 ${JSON.stringify(after.slice(0, 80))}`);
  assert.match(after, /^恢复提示：[^\n]*\n\n历史工具结果留痕：[^\n]*\n?$/u,
    `「恢复提示：」之后必须只有「提示一行 + 空行 + 保真层留痕规则一行」，实测 ${JSON.stringify(after)}`);
});
