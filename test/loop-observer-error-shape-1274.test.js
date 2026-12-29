// @ts-check
// issue #1274 评审第二轮 P3#2：引擎**主动**上报的观察者缺陷（`channel: "transcript_write"` +
// `reason: "message_channel_capability_lost"` + `round`）当时只存在于运行时那一行代码里——
// `onObserverError` 的两处类型声明（`capabilities.hooks` 与顶层 options）都没列 `reason`，
// 契约那张通道字段表（EN/CN）也没有这个通道。于是「公开形状」有三份各说各话：实现、类型、契约。
//
// 这一格把三者钉成一份：运行时真的交出的键集合，必须**逐键**被两处类型声明列出，也必须在
// 契约 EN 与 CN 里都能找到（契约文本按行找表行，不做模糊匹配）。任何一份漂走都会红。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { runDirect } from "./helpers/run-direct.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ORCHESTRATOR = join(ROOT, "src/loop/orchestrator.js");
const CONTRACT_EN = join(ROOT, "docs/host-consumer-contract.md");
const CONTRACT_CN = join(ROOT, "docs/host-consumer-contract_cn.md");

/**
 * 从 `orchestrator.js` 里抓 `onObserverError` 的类型声明（两处：`capabilities.hooks` 与顶层
 * `options`），返回每处 `context` 里声明的键名集合。
 * @param {string} source
 * @returns {Array<Set<string>>}
 */
function declaredContextKeys(source) {
  /** @type {Array<Set<string>>} */
  const found = [];
  for (const line of source.split("\n")) {
    if (!line.includes("onObserverError?:")) continue;
    const braceStart = line.indexOf("context:", 0);
    const open = line.indexOf("{", braceStart);
    const close = line.indexOf("}", open);
    if (braceStart < 0 || open < 0 || close < open) continue;
    const body = line.slice(open + 1, close);
    /** @type {Set<string>} */
    const keys = new Set();
    for (const match of body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\??:/g)) keys.add(match[1]);
    found.push(keys);
  }
  return found;
}

/** 跑一次「`appendMessage` 跑中途消失」的 run，把 `onObserverError` 收到的 context 收回来。 */
async function collectCapabilityLossContexts() {
  const inner = createMemoryTranscriptStore();
  /** @type {Array<Record<string, any>>} */
  const contexts = [];
  /** @type {any} */
  const store = {
    ...inner,
    async appendMessage(runId, record) {
      const outcome = inner.appendMessage(runId, record);
      delete store.appendMessage;   // 第一次正文落账后，方法从这个实例上消失
      return outcome;
    },
  };
  await runDirect({
    provider: createFakeProvider([
      { content: [{ type: "tool_use", id: "a1", name: "work", input: {} }], stopReason: "tool_use" },
      { content: [{ type: "text", text: "body-after-loss" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "go",
    tools: [{ name: "work", inputSchema: { type: "object" } }],
    executeTool: async () => "output-a1",
    completion: false,
    maxRounds: 3,
    store,
    config: { run: { runId: "observer-shape-1274" } },
    onObserverError: (_error, context) => { contexts.push(context ?? {}); },
  });
  return contexts;
}

test("#1274 二轮 P3#2 引擎主动上报的 context 形状：运行时 / 类型声明 / 契约 EN+CN 必须一致", async () => {
  const contexts = await collectCapabilityLossContexts();
  const reported = contexts.filter((context) => context.channel === "transcript_write");
  assert.ok(reported.length > 0,
    `必须有一条 transcript_write 上报（实际收到：${JSON.stringify(contexts)}）`);
  const actualKeys = new Set(Object.keys(reported[0]));
  assert.ok(actualKeys.has("channel") && actualKeys.has("reason") && actualKeys.has("round"),
    `上报必须带 channel/reason/round，实际键：${JSON.stringify([...actualKeys])}`);
  assert.equal(reported[0].reason, "message_channel_capability_lost");

  // ① 类型声明：两处都在，且每一处都列出了运行时交出的每一个键
  const declared = declaredContextKeys(readFileSync(ORCHESTRATOR, "utf8"));
  assert.equal(declared.length, 2,
    `orchestrator.js 里应有两处 onObserverError 类型声明（capabilities.hooks 与顶层 options），找到 ${declared.length} 处`);
  for (const [index, keys] of declared.entries()) {
    const missing = [...actualKeys].filter((key) => !keys.has(key));
    assert.deepEqual(missing, [],
      `第 ${index + 1} 处 onObserverError 的类型声明漏了运行时真的会交的键：${JSON.stringify(missing)}`);
  }

  // ② 契约：EN 与 CN 的通道字段**表行**里都要有这一行（按行定位：那个词在正文说明里也出现，
  //    单靠整文 includes 偷不了红——实测过）。行内必须同时带 reason 词汇与防护点。
  for (const [label, file] of [["EN", CONTRACT_EN], ["CN", CONTRACT_CN]]) {
    const lines = readFileSync(file, "utf8").split("\n");
    const row = lines.find((line) => line.startsWith("| `transcript_write`"));
    assert.ok(row !== undefined,
      `${label} 契约的通道字段表里没有以 \`| \`transcript_write\`\` 开头的通道行（只有正文提到了不算）`);
    assert.ok(row.includes("message_channel_capability_lost"),
      `${label} 契约的 transcript_write 行没列出 reason: "message_channel_capability_lost"`);
    assert.ok(row.includes("appendMessageRowToTranscript"),
      `${label} 契约的 transcript_write 行没有点名防护点（appendMessageRowToTranscript）`);
    assert.ok(row.includes("round"),
      `${label} 契约的 transcript_write 行没列出 round 字段`);
  }
});
