// @ts-check
// fix-261201-01：recall_ask 子调用的视野是全文——RECALL_MAX_EVIDENCE_BYTES 只约束证据单元，
// 不再截断子调用能看到的正文。四条判据：
//   1. 全文视野：事实放 2048 字节之后 ⇒ buildRecallRequest().text 包含该事实
//   2. 证据单元不变：evidence[].bytes ≤ 2048，charRange/sha256 仍按切片算
//   3. 提示词纪律：system 和请求正文都有「禁止断言『不存在』『未出现』」的具体措辞
//   4. 端到端：recall_ask 经 orchestrator 后 provider 收到的请求含 2KiB 之后的事实

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  buildRecallRequest,
  sha256Hex,
  RECALL_MAX_EVIDENCE_BYTES,
} from "../../src/loop/recall-runner.js";

// ─── 判据 1：全文视野 ──────────────────────────────────────────────────────────
// 构造一段文本，把一个独特事实放在 UTF-8 第 3000 字节之后（用中文，3 bytes/char，
// 确保不会踩在码点中间）。
test("fix-261201-01-1 全文视野：事实放在第 3000 字节之后 ⇒ buildRecallRequest().text 包含该事实", () => {
  // "前" = 3 bytes in UTF-8. 1001 个 "前" = 3003 bytes，事实 marker 从第 3004 字节起。
  const prefix = "前".repeat(1001); // 3003 bytes
  const MARKER = "TAIL_FACT_KV9_IS_OWNER7";
  const body = prefix + MARKER;
  // 确认 marker 确实在 2048 字节之后
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  assert.ok(prefixBytes > RECALL_MAX_EVIDENCE_BYTES, `前缀 ${prefixBytes} 字节必须 > ${RECALL_MAX_EVIDENCE_BYTES}`);

  const { text } = buildRecallRequest("kv[9] 是什么", [
    { round_no: 5, row_key: "r5", msg_seq: 0, text: body },
  ]);

  assert.ok(text.includes(MARKER), `text 必须包含第 2048 字节之后的事实（marker 在 byte ${prefixBytes} 起）`);
});

// ─── 判据 2：证据单元不变 ──────────────────────────────────────────────────────
test("fix-261201-01-2 证据单元不变：bytes ≤ 2048、charRange 仍按 slice 算、sha256 是切片的 sha", () => {
  const prefix = "前".repeat(1001); // 3003 bytes
  const MARKER = "TAIL_FACT_KV9_IS_OWNER7";
  const body = prefix + MARKER;

  const { evidence } = buildRecallRequest("q", [
    { round_no: 5, row_key: "r5", msg_seq: 0, text: body },
  ]);

  const ev = evidence[0];
  // bytes 必须 ≤ 2048（证据单元上界不变）
  assert.ok(ev.bytes <= RECALL_MAX_EVIDENCE_BYTES, `evidence bytes=${ev.bytes} 必须 ≤ ${RECALL_MAX_EVIDENCE_BYTES}`);
  // charRange 仍按切片算（[0, slice.length]），不是全文长度
  assert.ok(ev.charRange[1] < body.length, `charRange[1]=${ev.charRange[1]} 必须 < 全文长度 ${body.length}`);
  // sha256 是前 2048 字节切片的 sha，不是全文的 sha
  const slice = body.slice(ev.charRange[0], ev.charRange[1]);
  assert.equal(ev.sha256, sha256Hex(slice), "sha256 必须等于切片的 sha");
  assert.notEqual(ev.sha256, sha256Hex(body), "sha256 不许等于全文的 sha");
  // bytes 是切片的 UTF-8 字节数
  assert.equal(ev.bytes, Buffer.byteLength(slice, "utf8"));
});

// ─── 判据 3：提示词禁止断言不存在 ──────────────────────────────────────────────
test("fix-261201-01-3a 请求正文含禁止断言纪律的具体措辞", () => {
  const { text } = buildRecallRequest("q", [{ round_no: 1, row_key: "r", msg_seq: 0, text: "x" }]);
  // 钉字面：必须是这条完整纪律句
  const EXPECTED_DISCIPLINE = "禁止断言「不存在」「未出现」";
  assert.ok(
    text.includes(EXPECTED_DISCIPLINE),
    `请求正文必须包含「${EXPECTED_DISCIPLINE}」`,
  );
  // 另一句具体措辞
  const EXPECTED_FALLBACK = "可见范围内未见";
  assert.ok(
    text.includes(EXPECTED_FALLBACK),
    `请求正文必须包含「${EXPECTED_FALLBACK}」`,
  );
});

// ─── 判据 3b：system 含纪律 ─────────────────────────────────────────────────────
// 用 recallOnce 检查 system 字段
import { recallOnce } from "../../src/loop/recall-runner.js";

const awaitWithAbort = (/** @type {Promise<any>} */ p) => p;

test("fix-261201-01-3b recallOnce 的 system 含禁止断言纪律的具体措辞", async () => {
  /** @type {any} */
  let capturedRequest = null;
  const provider = (/** @type {any} */ request) => {
    capturedRequest = request;
    return Promise.resolve({
      content: [{ type: "text", text: '{"answer":"a","pointers":[],"uncertain":false}' }],
      usage: {},
    });
  };
  await recallOnce(
    { recallProviderPort: provider, addUsage: () => {}, awaitWithAbort },
    { question: "q", folds: [{ round_no: 1, row_key: "r", msg_seq: 0, text: "body" }] },
  );
  const system = capturedRequest?.system ?? "";
  const EXPECTED_DISCIPLINE = "禁止断言「不存在」「未出现」";
  assert.ok(
    system.includes(EXPECTED_DISCIPLINE),
    `system 必须包含「${EXPECTED_DISCIPLINE}」（实得：${system}）`,
  );
  const EXPECTED_FALLBACK = "可见范围内未见";
  assert.ok(
    system.includes(EXPECTED_FALLBACK),
    `system 必须包含「${EXPECTED_FALLBACK}」`,
  );
});

// ─── 判据 4：端到端（recall_ask 经 provider 收到的请求含 2KiB 后的事实）────────
import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import { MSG_SEQ_CARRIER_BASE } from "../../src/store/message-rows.js";

test("fix-261201-01-4 端到端：事实在 2KiB 之后 ⇒ recall_ask 交给 provider 的请求含该事实", async () => {
  // 造一段正文：2048 字节前是填充，之后放事实
  const filler = "数".repeat(700); // 700×3 = 2100 bytes > 2048
  const E2E_MARKER = "E2E_FACT_KV9_OWNER7";
  const longBody = filler + E2E_MARKER;
  assert.ok(
    Buffer.byteLength(filler, "utf8") > RECALL_MAX_EVIDENCE_BYTES,
    "填充必须超过 2048 字节，事实必须在切片之外",
  );

  const rows = [
    { kind: "round", round: 1, roundKey: "e2e:round:1", messages: [{ role: "user", content: longBody }] },
  ];

  /** @type {{calls:number, lastRequest:any}} */
  const state = { calls: 0, lastRequest: null };
  const recallProvider = (/** @type {any} */ request) => {
    state.calls += 1;
    state.lastRequest = request;
    return Promise.resolve({
      content: [{ type: "text", text: '{"answer":"found it","pointers":[],"uncertain":false}' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  };

  const { executeTool } = createRecallAskTool({ readLedgerRows: () => rows });

  await executeTool({
    name: "recall_ask",
    input: { question: "kv[9] 是什么", fromRound: 1, toRound: 1 },
    context: { recallProvider },
  });

  assert.equal(state.calls, 1, "provider 必须被调用");
  const requestText = JSON.stringify(state.lastRequest);
  assert.ok(
    requestText.includes(E2E_MARKER),
    `provider 请求必须包含 2048 字节之后的事实（实得前 200 字：${requestText.slice(0, 200)}...）`,
  );
});
