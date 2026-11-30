// issue #601 分段折叠摘要 —— **载体迁移**后的判据（issue #1027 / #1032 复审④）。
//
// 已退役的格（旧判据测的是「块内折叠记录的多层梯度」与旧块格式：stub、清单、逐折分段行）：
//   #601-1 / -2 / -3 / -4 / -6 —— 信息去哪了：账本仍保留（`foldedFacts`），行表渲染器按 seq 逐行
//   输出，不再有多层梯度，也没有「块内分段」这个东西。
//
// 本文件保留**一格**：`#601-5` 跨折事实保留。issue #1027 一度把它整格删掉，但分段摘要**仍作为
// 折叠事实在账本里**（每折一条 `foldedFacts`），事实没有消失、只是换了载体 ⇒ 删断言等于放弃
// 「第 1 折的事实不许丢」这条判据。复审④的裁决：**重指到账本**而不是删。
//
// 判据（为什么这样指才测到东西）：
//   · 哨兵 `ALPHA-601-FIRST` 只出现在**第 1 折**的工具结果里 ⇒ 只有「第 1 折的那条账本记录」带着它；
//     账本里丢了这段事实（写账时漏了正文 / 增量），本格必须红；
//   · 同时坐实**表里没有它**：行表一行只写 seq/时间/轮次/（语义折的）title 与 `## 遗留`，
//     机械折的增量正文不许漏进请求（与 `#566-5` 同一口径），所以「事实到账本、表只到寻址」是
//     当前的分工，不是事实丢失。
import test from "node:test";
import assert from "node:assert/strict";

import { createFoldStatisticalStrategy } from "../../src/compact/fold-statistical.js";
import { buildFoldedFacts } from "../../src/compact/fold-summary-journal.js";
import { foldRowToRenderInput } from "../../src/compact/history-block.js";
import { renderHistoryLayers } from "../../src/compact/history-render.js";

const ttlStub = (label) => `【已折叠·TTL】exec ${label}（约 4200 tokens，r1 读取）`
  + "— 后续需要时先用 note_list 查找，再用 note_read 读取；未记录且无法确定性重算时请省略，不要猜测"
  + "；要点见对话中已有笔记/结论";

const toolUse = (id, name, input) => ({
  role: "assistant",
  content: [{ type: "tool_use", id, name, input }],
});
const toolResult = (id, content) => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: id, content }],
});

/**
 * 连续折叠 `count` 次，每次折走**一轮**（与退役前的 `foldSeries` 同一现场），但**留下每一次的
 * 返回值** —— 账本是逐折落的，只拿最后一份就没法指认「第 1 折那条记录」。
 */
async function foldSeriesAll(count, round = (index) => [
  toolUse(`use-${index}`, "exec", { command: `npm test -- --grep case-${index}` }),
  toolResult(`use-${index}`, ttlStub(`fold-${index}`)),
]) {
  const strategy = createFoldStatisticalStrategy();
  let messages = [{ role: "user", content: "task" }, ...round(1), ...round(2)];
  /** @type {any[]} */
  const results = [];
  for (let index = 1; index <= count; index += 1) {
    if (index > 1) messages = [...messages, ...round(index + 1)];
    const result = await strategy.compact(messages, {
      keepRounds: 1,
      roundNumbers: [index, index + 1],
    });
    messages = result.messages;
    results.push(result);
  }
  return results;
}

/**
 * 造一条**与引擎落账同形**的折叠记录：`orchestrator.js` 就是用
 * `buildFoldedFacts({ text: strategyFoldSummary.text, incrementText: 同一份, roundRange, rounds })`
 * 造它、再写进轮记录 `foldedFacts` 落盘的（见 `test/compact/folded-facts.test.js` 的同一口径）。
 */
const foldRecordOf = (result) => buildFoldedFacts({
  text: result.foldSummary.text,
  incrementText: result.foldSummary.text,
  source: result.foldSummary.source,
  roundRange: result.foldedRoundRange,
  rounds: result.foldedRounds,
});

test("#601-5 跨折事实保留（重指账本）：第 1 折的独特字面量在第 3 折后仍在**折叠记录**里", async () => {
  const results = await foldSeriesAll(3, (index) => [
    toolUse(`use-${index}`, "exec", { command: `echo fold-${index}` }),
    toolResult(`use-${index}`, ttlStub(index === 1 ? "ALPHA-601-FIRST" : `fold-${index}`)),
  ]);
  assert.equal(results.length, 3, "前置：必须真的折了 3 次");
  const ledger = results.map((result) => foldRecordOf(result));
  assert.equal(ledger.length, 3, "账本一折一条");
  assert.ok(ledger.every((record) => record !== undefined), "每次折叠都落了 foldedFacts");

  // ① 账本里丢了这段事实 ⇒ 本格必须红：第 1 折那条记录带着 `ALPHA-601-FIRST`。
  const firstRecord = ledger[0];
  assert.ok(
    String(firstRecord.text).includes("ALPHA-601-FIRST"),
    `第 1 折的账本正文必须带着该折的事实：\n${JSON.stringify(firstRecord)}`,
  );
  assert.ok(
    String(firstRecord.increment?.text).includes("ALPHA-601-FIRST"),
    `本折增量（逐折边界那一份）同样要带着它：\n${JSON.stringify(firstRecord.increment)}`,
  );
  assert.ok(
    JSON.stringify(ledger).includes("ALPHA-601-FIRST"),
    `整份账本里必须还找得到它（跨折事实不随后续折叠蒸发）：\n${JSON.stringify(ledger)}`,
  );
  // 后续折叠的那几条记录**不该**带着它（它是第 1 折的事实，不是全局噪声）——反向坐实「指认的是第 1 折」。
  assert.ok(
    !JSON.stringify(ledger.slice(1)).includes("ALPHA-601-FIRST"),
    `第 2/3 折的记录不该凭空多出第 1 折的事实：\n${JSON.stringify(ledger.slice(1))}`,
  );

  // ② 账本 → 渲染输入的这条通道也在：`foldRowToRenderInput` 把账本正文当 `description` 递下去
  //    （行表用它提 `## 遗留`，宿主按 description 检索事实同样靠它）。
  const renderRow = foldRowToRenderInput(firstRecord, 0);
  assert.ok(
    String(renderRow.description).includes("ALPHA-601-FIRST"),
    `渲染输入行的 description 必须来自账本正文：\n${JSON.stringify(renderRow)}`,
  );

  // ③ 分工的另一半：行表**不**把这份增量正文写进请求（机械折的正文漏进上下文是 #566-5 拦的事）。
  const table = renderHistoryLayers({
    folds: ledger.map((record, index) => foldRowToRenderInput(record, index)),
    contextWindowTokens: 200000,
  });
  assert.ok(
    !table.text.includes("ALPHA-601-FIRST"),
    `行表只写寻址（seq/轮次/遗留），事实留在账本：\n${table.text}`,
  );
  assert.equal(table.layers.rows.entries, 3, `三折必须三行都不丢：\n${table.text}`);
});
