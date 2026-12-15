// @ts-check
// PR #1139 复审（copilot）**Major①**：`orchestrator.js` 算出的 `summarizerInputBoundTokens`
// 只喂给了 `createProviderSummarizer`，**没进** `foldLlmOptions` ⇒ 内置 fold-llm 用
// `optionValue(callOptions, options, "maxSummarizerInputTokens", undefined)` 取到的是恒 `undefined`
// ⇒ `derivedSummarizerInputMaxBytes(undefined)` 落回扁平常量 48 KiB ⇒ issue #1138 的缺省派生在
// **真实装配路径**上根本没生效（块上界仍是 43_296 B，大窗口照样几十发）。
//
// 这一格钉的是**装配路径**（不是策略层——那层已有 `fold-summarizer-sizing-1138.test.js` 格 A）：
// 走 `runDirect` 让引擎自己装配内置 fold-llm，宿主只给 `config.folding.context.budgetTokens`。
// 判据是**发给摘要器那一发的块正文字节数**：
//   · 派生路径（不传 `maxSummarizerInputBytes`）：块上界 = `max(49152, floor((budget-2048)/8)*4)`
//     再减去 guide/输出预留 ⇒ 200_000 token 预算下 93_120 B，**必然出现 > 43_296 B 的块**；
//   · 反向锁（显式传 `maxSummarizerInputBytes: 49_152`）：同一夹具下每块 ≤ 43_296 B 且发数更多
//     ⇒ 上一条断言不是恒真，也证明显式值仍然权威（不被派生放大）。
//
// 触发口径（决定夹具尺寸）：`fold-llm.shouldCompact` 要 `estimateMessageTokens(messages) > budgetTokens`
// （ASCII ≈ 3.04 字符/token），故 200_000 token 预算要 ~610 KB 载荷 ⇒ 24 轮 × 30 KB 工具输出，
// 首折在长到 ~200k token 那一轮顶发生、折到保留 0.5×预算（原始轮）为止 ≈ 折走 300 KB。
//
// 零真实 LLM：provider 侧全是假 chat（摘要那一发按 system 句认出），不碰 `~/.erix` / `~/.pi`。
import assert from "node:assert/strict";
import test from "node:test";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";

const SUMMARY_SYSTEM = "你是对话历史压缩器";
const SUMMARY = `## 阶段\n${"完成初始化与骨架。".repeat(20)}\n## 下一步\n已完成项禁止重做；继续收尾。`;

/** 旧缺省（扁平 48 KiB）的**块上界**：`49_152 - min(reserve*4, bound/4)`，`reserve = 64 + 1400`。 */
const OLD_INPUT_BYTES = 48 * 1024;
const RESERVE_BYTES = (64 + 1_400) * 4;
const oldMaxChunkBytes = (bound) => bound - Math.min(RESERVE_BYTES, bound >> 2);
const OLD_MAX_CHUNK_BYTES = oldMaxChunkBytes(OLD_INPUT_BYTES); // 43_296

const BUDGET_TOKENS = 200_000;

/** 本 run 预算派生出的字节上限（orchestrator 的 `budgetTokens - 2048` 再走 fold-llm 的派生式）。 */
const DERIVED_INPUT_BYTES = Math.max(
  OLD_INPUT_BYTES,
  Math.floor((BUDGET_TOKENS - 2048) / 8) * 4,
); // 98_976
// 块正文的**实际**上界由引擎内部算（还要减掉 guide/输出预留，实测最大块 94_943 B），
// 那个数不是契约值 ⇒ 下面只拿「派生出的输入上限 98_976 B」当外界断言（无界时整包 ~349 KB 一发）。

const TOOL_OUTPUT_CHARS = 30_000;
const MAX_ROUNDS = 26;

function filler(chars) {
  return "ab ".repeat(Math.max(0, Math.round(chars / 3)));
}

/** 与 `fold-llm.payloadBytes` 同口径：角色开销 16 B/条 + content 的 JSON 字节数。 */
function payloadBytes(messages) {
  let total = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    const body = typeof message?.content === "string"
      ? message.content
      : JSON.stringify(message?.content ?? "");
    total += 16 + Buffer.byteLength(String(body ?? ""), "utf8");
  }
  return total;
}

/** 一发摘要请求里**块正文**的字节数（折内草稿消息 `__rollingDraft` 不属于块正文）。 */
function chunkBytesOfRequest(messages) {
  return payloadBytes((Array.isArray(messages) ? messages : [])
    .filter((message) => message?.__rollingDraft !== true));
}

function createFakeProvider() {
  /** @type {any[]} */
  const summaryRequests = [];
  /** @type {{chunkBytes:number}[]} */
  const chunks = [];
  return {
    protocol: "fake",
    model: "fake-model",
    summaryRequests,
    chunks,
    async chat(request) {
      const isSummary = typeof request?.system === "string"
        && request.system.includes(SUMMARY_SYSTEM);
      if (isSummary) {
        summaryRequests.push(request);
        chunks.push({ chunkBytes: chunkBytesOfRequest(request?.messages) });
        return {
          content: [{ type: "text", text: SUMMARY }],
          stopReason: "end_turn",
          usage: { input_tokens: 900, output_tokens: 50 },
        };
      }
      return {
        content: [{ type: "tool_use", id: `work-${summaryRequests.length}`, name: "work", input: { path: "src/a.js" } }],
        stopReason: "tool_use",
        usage: { input_tokens: 100, output_tokens: 20 },
      };
    },
  };
}

function runFolding(provider, context = {}) {
  return runDirect({
    provider,
    initialUserMessage: `start ${filler(3_000)}`,
    executeTool: async ({ id }) => `tool output for ${id} ${filler(TOOL_OUTPUT_CHARS)}`,
    maxRounds: MAX_ROUNDS,
    completion: false,
    wrapup: false,
    // 本格的变量只有一个：`budgetTokens` 那个 token 上界到没到达内置 fold-llm。两格与旋钮无关的
    // 默认行为先关掉：① stall 检测（默认 `{window:4, mode:"consecutive"}`）会在第 13 轮把同形状的
    // `tool_use` 收掉，到不了 200k token 的折叠阈值；② `outputHygiene.limit` 默认 4096，会把每轮
    // 30 KB 的工具输出剪到 4.3 KB（要 ~140 轮才长得到 200k token），这里抬到与夹具同宽。
    stallDetection: false,
    outputHygiene: { limit: TOOL_OUTPUT_CHARS },
    config: { folding: { context: { budgetTokens: BUDGET_TOKENS, ...context } } },
    store: createMemoryTranscriptStore(),
    runId: `issue-1139-input-bound-${process.pid}`,
  });
}

function summarizerFacts(provider) {
  const sizes = provider.chunks.map((chunk) => chunk.chunkBytes);
  return {
    calls: sizes.length,
    maxChunkBytes: sizes.length === 0 ? 0 : Math.max(...sizes),
    totalChunkBytes: sizes.reduce((total, size) => total + size, 0),
  };
}

test("#1139-① 真实装配路径：budgetTokens 派生的 token 上界到达内置 fold-llm ⇒ 块正文越过 43_296 B", async () => {
  const provider = createFakeProvider();
  const result = await runFolding(provider);
  const stats = (result?.compactionStats ?? []).filter((stat) => stat.foldSummary !== undefined);
  const facts = summarizerFacts(provider);
  assert.ok(stats.length > 0 && facts.calls > 0, `夹具前提：必须发生过折叠，实测 ${JSON.stringify(facts)}`);
  assert.ok(
    facts.totalChunkBytes > OLD_MAX_CHUNK_BYTES,
    `夹具前提：被折载荷必须大于旧块上限，实测合计 ${facts.totalChunkBytes} B`,
  );
  // 直接证据：**某一发的块正文**大于旧 48 KiB 缺省下不可能出现的尺寸。
  assert.ok(
    facts.maxChunkBytes > OLD_MAX_CHUNK_BYTES,
    `块正文必须越过旧上限 ${OLD_MAX_CHUNK_BYTES} B（= 派生没生效）：实测最大块 ${facts.maxChunkBytes} B / ${facts.calls} 发`,
  );
  // 同时它仍被**本 run 预算派生出的那个上限**管住，不是「干脆不设限」（无界时 ~349 KB 整包一发）。
  assert.ok(
    facts.maxChunkBytes <= DERIVED_INPUT_BYTES,
    `块正文必须 ≤ 本 run 派生的输入上限（${DERIVED_INPUT_BYTES} B，预算 ${BUDGET_TOKENS} token），实测 ${facts.maxChunkBytes} B`,
  );
  // 发数远小于按旧 48 KiB 算出的块数。
  const oldBoundChunkCount = Math.ceil(facts.totalChunkBytes / OLD_MAX_CHUNK_BYTES);
  assert.ok(
    facts.calls < oldBoundChunkCount,
    `发数必须少于旧上限的 ${oldBoundChunkCount} 块（实测 ${facts.calls}）`,
  );
});

test("#1139-① 反向锁：显式 maxSummarizerInputBytes 仍是宿主权威 ⇒ 同一夹具块正文 ≤ 43_296 B 且发数更多", async () => {
  const provider = createFakeProvider();
  await runFolding(provider, { maxSummarizerInputBytes: OLD_INPUT_BYTES });
  const capped = summarizerFacts(provider);
  assert.ok(capped.calls > 0, "夹具前提：显式上限下也必须发生过折叠");
  assert.ok(
    capped.totalChunkBytes > OLD_MAX_CHUNK_BYTES,
    `夹具前提：载荷必须大于旧块上限（否则上一条断言恒真），实测合计 ${capped.totalChunkBytes} B`,
  );
  assert.ok(
    capped.maxChunkBytes <= OLD_MAX_CHUNK_BYTES,
    `宿主显式配的 48 KiB 必须逐字生效，实测最大块 ${capped.maxChunkBytes} B`,
  );
  // 发数明显多于派生上限下所需的块数（同一夹具的对照就是上一条测试：实测 11 发 vs 4 发）。
  const derivedNeed = Math.ceil(capped.totalChunkBytes / DERIVED_INPUT_BYTES);
  assert.ok(
    capped.calls > derivedNeed,
    `显式 48 KiB 的发数必须多于派生上限所需的 ${derivedNeed} 块，实测 ${capped.calls} 发`,
  );
});

// #1139 复审**返修回归锁**（PR #1139 引入、prompt-note-round2-746 现场复现）：d0faf9f4 把
// `maxSummarizerInputTokens`（小预算派生 = `max(1024, budget-2048)`）**直传**进内置 fold-llm，
// fold-llm 拿它当**分块 token 上界** ⇒ `rollingChunkLimits` 算出 `maxChunkTokens = 1024 -
// min(64+1400, 256) = 768`，一条切不开的原子事务（tool_use + tool_result，实测 1605~10118 token）
// 超上界 ⇒ 抛 `fold_chunk_oversized` 把整个 run 炸死（小预算下首折必炸）。
//
// 修法是**只喂派生字节上限、不喂 token 上界**：fold-llm 拿不到 `maxSummarizerInputTokens` ⇒
// `exceedsInputBound`/`chunkFoldPayload` 的 `maxTokens` 恒 `undefined` ⇒ 小预算下载荷（字节远小于
// 派生上限 49_152 B）走**单发**、根本不进分块路径。本格钉这一反向事实：budgetTokens 3000 附近
// 夹具必须**跑完不炸**、发生过折叠、且每折恰一发摘要调用（单发，没被切成块）。
// 旧（坏）代码上同一夹具在首折即抛 `fold_chunk_oversized`（`runDirect` 直接 reject），故本格是回归锁。
test("#1139-② 小预算反向锁：token 上界不再直传 fold-llm ⇒ 小预算首折单发不炸（回归 #1138 返修）", async () => {
  const provider = createFakeProvider();
  const result = await runFolding(provider, {
    budgetTokens: 3_000,
  });
  // 修前：首折即抛 `fold_chunk_oversized`，`runDirect` reject ⇒ 走到这里就已是回归锁的一半。
  assert.ok(result, "小预算折叠不得抛错（修前抛 fold_chunk_oversized）");
  const stats = (result?.compactionStats ?? []).filter((stat) => stat.foldSummary !== undefined);
  const facts = summarizerFacts(provider);
  assert.ok(
    stats.length > 0 && facts.calls > 0,
    `夹具前提：小预算也必须真的触发过折叠，实测 ${JSON.stringify({ folds: stats.length, ...facts })}`,
  );
  // 单发：每折恰好一发摘要调用（载荷字节 < 派生上限 49_152 B ⇒ 不进分块，`maxChunkTokens` 无从算出）。
  assert.equal(
    facts.calls,
    stats.length,
    `每折必须单发（修前被切块或抛 oversized）：摘要 ${facts.calls} 发 vs 折叠 ${stats.length} 次`,
  );
  // 单发载荷必然远小于旧 48 KiB 缺省的块上界（小预算夹具本就小）。
  assert.ok(
    facts.maxChunkBytes > 0 && facts.maxChunkBytes <= OLD_INPUT_BYTES,
    `单发载荷字节必须落在派生上限内，实测最大 ${facts.maxChunkBytes} B`,
  );
});
