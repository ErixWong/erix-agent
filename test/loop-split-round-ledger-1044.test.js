// issue 261201-07（copilot 复审 #1044 阻断 ②）：**引擎侧**的拆轮账本判据。
//
// 病根：拆轮成功后调用方只做 `foldedRounds += 1`，既不合并**实际**折掉的整轮数，也不更新
// `foldedRoundRange` / `foldedThrough` ⇒ 落盘的 `foldedFacts.rounds` 与 `from_round` / `rounds`
// / `foldedPayload` 各说一套；而只折了一半的那一轮会被记成「整轮已折」。
//
// 本格跑真引擎（自带 fake provider + 内存 store），策略**只折最早一轮**（故意折不够），
// 于是引擎必然走到拆轮那一发，而拆轮一次会折掉**多轮**。钉三条：
//   ① 账本区间与轮数自洽：`foldedFacts.rounds === to - from + 1`（`+= 1` 的写法必红）；
//   ② 部分折掉的那一轮单独记 `partialRound`，且**落在区间之外**（> to）——不许混进「整轮已折」；
//   ③ 水位线 `foldedThrough` 不越过部分折的那一轮（它的尾部还在上下文里）。
//
// ⚠ ②③ 在本格里是**条件断言**：工具循环里最后那个事务总是「assistant tool_use + user
// tool_result」两条消息，码点切片只切单消息事务 ⇒ 引擎这条路拆到后面只会整轮整轮地折，
// 产不出 `partialRound`（实测本夹具无 partial）。“只折一半”那一格的真判据在单测里：
// `test/compact/split-round-261201-07.test.js` 的判据 D2 / F（变异自检 M-c、M-d 已钉红）。
//
// 零真实 LLM、零网络、零 `~/.erix`。
import test from "node:test";
import assert from "node:assert/strict";

import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { groupIntoRounds } from "../src/messages/rounds.js";

const SUMMARY_SYSTEM_MARK = "对话历史压缩器";

/**
 * 自带 provider：摘要那一发（`system` 里带摘要器提示）与轮次回复分开数。
 *
 * @param {{ roundSteps: object[] }} config
 */
function makeProvider({ roundSteps }) {
  const state = { summaryCalls: 0, roundIndex: 0, requests: [] };
  const provider = {
    protocol: "fake",
    model: "fake-model",
    get calls() {
      return state.requests;
    },
    async chat(request) {
      state.requests.push(request);
      if (typeof request?.system === "string" && request.system.includes(SUMMARY_SYSTEM_MARK)) {
        state.summaryCalls += 1;
        return { content: [{ type: "text", text: `摘要第 ${state.summaryCalls} 段` }], stopReason: "end_turn" };
      }
      const step = roundSteps[Math.min(state.roundIndex, roundSteps.length - 1)];
      state.roundIndex += 1;
      return { content: step.content, stopReason: step.stopReason };
    },
    async chatStream(request) {
      return this.chat(request);
    },
  };
  return { provider, state };
}

const toolStep = (index) => ({
  content: [{
    type: "tool_use",
    id: `call-${index}`,
    name: "echo",
    input: { text: `step-${index}` },
  }],
  stopReason: "tool_use",
});

test("#1044 拆轮账本：rounds 与区间自洽，部分折轮单独记 partialRound", async () => {
  const runId = "1044-split-round-ledger";
  const store = createMemoryTranscriptStore();
  const { provider, state } = makeProvider({
    roundSteps: [
      ...Array.from({ length: 6 }, (_, index) => toolStep(index + 1)),
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ],
  });

  // 策略：**只折最早的一轮**（自己说了算，不按预算折）⇒ 折完仍远超预算
  // ⇒ 引擎必然走到拆轮那一发，而拆轮一次会折掉**多轮**（旧写法只 +1）。
  const strategy = {
    name: "one-round-only",
    shouldCompact: () => true,
    async compact(messages, callOptions = {}) {
      const { head, rounds } = groupIntoRounds(messages);
      if (rounds.length < 4) {
        return { messages, foldedRounds: 0 };
      }
      const [foldedRound, ...keptRounds] = rounds;
      const offset = Number.isSafeInteger(callOptions.roundOffset) ? callOptions.roundOffset : 0;
      return {
        messages: [...head, ...keptRounds.flatMap((round) => round.messages)],
        foldedRounds: 1,
        foldedPayload: foldedRound.messages,
        foldedRoundRange: { from: offset + 1, to: offset + 1 },
        // #1289：宿主策略必须自报本折正文（机械替代物已删 ⇒ 不自报即 fail-closed）。
        foldSummary: { source: "strategy", text: `已折第 ${offset + 1} 轮（自报正文）` },
      };
    },
  };

  const result = await runDirect({
    capabilities: { ports: { strategy } },
    provider,
    runId,
    seed: "开始干活",
    // 每条工具结果都不小 ⇒ 保留区自己就超预算，策略只折一轮根本不够 ⇒ 拆轮接手。
    executeTool: async ({ input }) => `结果 ${String(input?.text ?? "")} ${"数据内容".repeat(140)}`,
    maxRounds: 8,
    store,
    config: {
      input: {},
      folding: { context: { budgetTokens: 3000, keepRounds: 5 } },
      run: { completion: false },
    },
  });

  const foldedStats = result.compactionStats.filter((stat) => stat.foldedRounds > 0);
  assert.ok(foldedStats.length >= 1, "前提：本 run 必须真的折过（含拆轮）");
  assert.ok(
    state.summaryCalls >= 1,
    "前提：拆轮必须真的发过摘要调用（否则根本没走到拆轮那一发，下面全是空断言）",
  );

  const records = await store.load(runId);
  const folded = records.filter((record) => record?.foldedFacts !== undefined);
  assert.ok(folded.length >= 1, "前提：账本里必须有 foldedFacts（一折一条）");

  let checked = 0;
  for (const record of folded) {
    const facts = record.foldedFacts;
    const range = record.foldedRoundRange;
    if (!Number.isSafeInteger(facts.rounds)
      || !Number.isSafeInteger(range?.from)
      || !Number.isSafeInteger(range?.to)) {
      continue;
    }
    checked += 1;
    // ① 轮数与区间自洽（旧写法 `foldedRounds += 1` 且区间不合并 ⇒ 这里必红）
    assert.equal(
      facts.rounds,
      range.to - range.from + 1,
      `foldedFacts.rounds 必须等于区间长度（实测 rounds=${facts.rounds}, 区间=${JSON.stringify(range)}）`,
    );
    // ② 部分折的那一轮：单独一格，且必须**在区间之外**（它的尾部还活着，不算整轮已折）
    if (Number.isSafeInteger(facts.partialRound)) {
      assert.ok(
        facts.partialRound > range.to,
        `partialRound(${facts.partialRound}) 必须大于区间右端(${range.to})——只折一半的轮不许被区间覆盖`,
      );
    }
    // ③ 水位线不许越过部分折的那一轮
    if (Number.isSafeInteger(facts.partialRound)
      && Number.isSafeInteger(record.foldedSummary?.foldedThrough)) {
      assert.ok(
        record.foldedSummary.foldedThrough < facts.partialRound,
        `foldedThrough(${record.foldedSummary.foldedThrough}) 必须停在部分折那一轮(${facts.partialRound})之前`,
      );
    }
  }
  assert.ok(checked >= 1, "前提：至少要有一格同时带 rounds 与 foldedRoundRange（否则上面是空断言）");

  // ④ 拆轮确实**多折了几轮**（不是 +1 那种记账）：至少有一折的轮数 > 1
  const maxRounds = Math.max(...folded.map((record) => record.foldedFacts?.rounds ?? 0));
  assert.ok(maxRounds > 1, `至少要有一折折掉 >1 轮（实测最大 ${maxRounds}）`);
});
