// issue #601 分段折叠摘要 —— **载体迁移**后的判据（issue #1027 / #1032 复审④）。
//
// 已退役的格（旧判据测的是「块内折叠记录的多层梯度」与旧块格式：stub、清单、逐折分段行）：
//   #601-1 / -2 / -3 / -4 / -6 —— 信息去哪了：账本仍保留（`foldedFacts`），行表渲染器按 seq 逐行
//   输出；issue #1174 已恢复设计稿的四层梯度历史渲染（详细日志 / 遥远的回忆 / 分组行 / 白板），
//   但「块内分段」这个东西不存在。
//
// 本文件保留**一格**：`#601-5` 跨折事实保留。issue #1027 一度把它整格删掉，但分段摘要**仍作为
// 折叠事实在账本里**（每折一条 `foldedFacts`），事实没有消失、只是换了载体 ⇒ 删断言等于放弃
// 「第 1 折的事实不许丢」这条判据。复审④的裁决：**重指到账本**而不是删。
//
// 判据（为什么这样指才测到东西）：
//   · 哨兵 `ALPHA-601-FIRST` 只出现在**第 1 折**的工具结果里 ⇒ 只有「第 1 折的那条账本记录」带着它；
//     账本里丢了这段事实（写账时漏了正文 / 增量），本格必须红；
//   · 同时坐实**请求里没有它**：历史层块只渲染每折的 `title` 与 `description`（设计稿 §3.1），
//     机械折的增量正文（`increment.text`）不进请求（与 `#566-5` 同一口径），所以「事实到账本、
//     请求只用到寻址与自解释正文」是当前的分工，不是事实丢失。
import test from "node:test";
import assert from "node:assert/strict";

import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";
import { buildFoldedFacts } from "../../src/compact/fold-summary-journal.js";
import { foldRowToRenderInput } from "../../src/compact/history-block.js";
import { renderHistoryLayers } from "../../src/compact/history-render.js";
import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { runDirect } from "../helpers/run-direct.js";
import { createFakeProvider } from "../helpers/fake-provider.js";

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
  //    （设计稿 §3.1 的详细日志 = title + description，宿主按 description 检索事实同样靠它）。
  const renderRow = foldRowToRenderInput(firstRecord, 0);
  assert.ok(
    String(renderRow.description).includes("ALPHA-601-FIRST"),
    `渲染输入行的 description 必须来自账本正文：\n${JSON.stringify(renderRow)}`,
  );

  // ③ 分工的另一半（issue #1174 回到设计稿 §3.1–3.3 的四层梯度）：详细日志层渲染 `title + description`
  //    ⇒ 账本正文（含那一折的事实）就出现在请求里，三条都进详细日志层（不是 #1159 行表那种只渲染寻址）。
  //    注意：这里被渲染的是 `description`（本折正文），**不是** host 显式报的 `increment`（只进账本的那份，
  //    漏进请求是 #566-5 拦的事）。
  const table = renderHistoryLayers({
    folds: ledger.map((record, index) => foldRowToRenderInput(record, index)),
    contextWindowTokens: 200000,
  });
  assert.ok(
    table.text.includes("ALPHA-601-FIRST"),
    `详细日志层渲染 description（含第 1 折的事实）：\n${table.text}`,
  );
  assert.equal(table.layers.detailed.entries, 3, `三折必须都进详细日志层：\n${table.text}`);

  // ④ 从**真实 store** 读回落盘的 `folds` 行（复审④：不再只断本地数组）。引擎落账走
  //    `toFoldRecord` → `store.appendFold` ⇒ 这里用 `store.loadFolds` 把同一批九列行读回来：
  //    哨兵必须在**第 1 折**的正文（`description`）里，且**跨折之后仍在**（后续折叠不蒸发它）。
  const WINDOW_METADATA = { contextWindowTokens: 100000, maxOutputTokens: 1024 };
  const realTools = [{
    name: "exec", description: "exec", inputSchema: { type: "object", properties: { command: { type: "string" } } },
  }];
  const realScript = [
    // 261201-05：保留窗口改成按比例算之后，`keepRounds: 1` 是**显式**值 ⇒ 每次折掉更多轮
    // ⇒ 同样的轮数折出来更少。为了让「至少 3 折」这条前置仍成立，把脚本与轮数加长。
    ...Array.from({ length: 16 }, (_unused, index) => ({
      content: [{
        type: "tool_use",
        id: `use-${index + 1}`,
        name: "exec",
        input: { command: `echo R${index + 1}-` + "y".repeat(900) },
      }],
      stopReason: "tool_use",
    })),
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ];
  const runId = `segments-601-${Math.random().toString(36).slice(2, 10)}`;
  const store = createMemoryTranscriptStore();
  await runDirect({
    seed: "开始任务 601",
    provider: createFakeProvider(realScript),
    store,
    runId,
    tools: realTools,
    // 只有第 1 轮的工具结果带哨兵（TTL 手柄形状 ⇒ 机械摘要会把它收进 stubs ⇒ 进第 1 折正文）。
    executeTool: async (/** @type {any} */ call) => {
      const command = String(call?.input?.command ?? "");
      return command.includes("R1-") ? ttlStub("ALPHA-601-FIRST") : ttlStub("fold-x");
    },
    completion: false,
    maxRounds: 22,
    wrapup: false,
    stallDetection: false,
    config: {
      run: { maxRounds: 22 },
      input: {},
      folding: { context: { budgetTokens: 2000, keepRounds: 1 } },
      metadata: { modelMetadata: WINDOW_METADATA },
    },
    capabilities: {
      ports: { strategy: createFoldStatisticalStrategy({ keepRounds: 1 }) },
      hooks: {},
    },
  });
  // 走 toFoldRecord → store → 读回：读的是引擎真正落盘的九列 `folds` 行（非本地拼的数组）。
  const persisted = (await store.loadFolds(runId)).slice().sort((a, b) => a.seq - b.seq);
  assert.ok(persisted.length >= 3, `前置：真实 run 必须落至少 3 折，实测 ${persisted.length}`);
  const firstPersisted = persisted.find((row) => row.seq === 1) ?? persisted[0];
  assert.ok(
    String(firstPersisted.description).includes("ALPHA-601-FIRST"),
    `落盘后第 1 折的正文必须带着本折事实（走 store 读回）：\n${JSON.stringify(firstPersisted)}`,
  );
  // 跨折之后仍在：多折发生完之后，第 1 折那一行**依旧**带着它（事实不随后续折叠从盘上蒸发）。
  assert.ok(
    String(firstPersisted.description).includes("ALPHA-601-FIRST")
      && persisted.length >= 3,
    `跨折后第 1 折正文仍在 store 里（已有 ${persisted.length} 折），但哨兵丢了：\n${JSON.stringify(firstPersisted)}`,
  );
  // 反向坐实：哨兵只在第 1 折，不在其他折（指认的是第 1 折，不是全局噪声）。
  const othersWithSentinel = persisted.filter((row) => row.seq !== 1
    && String(row.description).includes("ALPHA-601-FIRST"));
  assert.equal(othersWithSentinel.length, 0,
    `其他折不该凭空多出第 1 折的事实：${JSON.stringify(othersWithSentinel.map((r) => r.seq))}`);
});
