// @ts-check
// fix-261201-01：recall_ask 子调用的视野是全文——RECALL_MAX_EVIDENCE_BYTES 只约束证据单元，
// 不再截断子调用能看到的正文。判据：
//   1. 全文视野：事实放 2048 字节之后 ⇒ buildRecallRequest().text 包含该事实
//   2. 证据单元不变：evidence[].bytes ≤ 2048，charRange/sha256 仍按切片算
//   3. 提示词纪律：system 和请求正文都有「禁止断言「不存在」「未出现」」的具体措辞
//   4. 端到端：recall_ask 经 orchestrator 后 provider 收到的请求含 2KiB 之后的事实
//   5. 声明窗口且装不下 ⇒ 截断 + 正文含「未装入」与被丢弃的轮号
//   6. 未声明窗口 ⇒ 不截断（全文，不出现「未装入」）
//   7. 装得下时不出现截断话术

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  buildRecallRequest,
  evidenceRefForPointer,
  recallOnce,
  sha256Hex,
  RECALL_MAX_EVIDENCE_BYTES,
  RECALL_MAX_TOKENS,
} from "../../src/loop/recall-runner.js";
import { createRecallAskTool } from "../../src/tools/recall-ask.js";
import { MSG_SEQ_CARRIER_BASE } from "../../src/store/message-rows.js";

const awaitWithAbort = (/** @type {Promise<any>} */ p) => p;

// ─── 判据 1：全文视野 ──────────────────────────────────────────────────────────
test("fix-261201-01-1 全文视野：事实放在第 3000 字节之后 ⇒ buildRecallRequest().text 包含该事实", () => {
  // "前" = 3 bytes in UTF-8. 1001 个 "前" = 3003 bytes，事实 marker 从第 3004 字节起。
  const prefix = "前".repeat(1001); // 3003 bytes
  const MARKER = "TAIL_FACT_KV9_IS_OWNER7";
  const body = prefix + MARKER;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  assert.ok(prefixBytes > RECALL_MAX_EVIDENCE_BYTES, `前缀 ${prefixBytes} 字节必须 > ${RECALL_MAX_EVIDENCE_BYTES}`);

  const { text } = buildRecallRequest("kv[9] 是什么", [
    { round_no: 5, row_key: "r5", msg_seq: 0, text: body },
  ]);

  assert.ok(text.includes(MARKER), `text 必须包含第 2048 字节之后的事实（marker 在 byte ${prefixBytes} 起）`);
});

// ─── 判据 2（fix-261201-03 重写）：ref **不再**按行预生成 ────────────────
//
// 这一格原来断言「视野是全文，但 evidence 仍是每行前 2 KiB 的切片」。copilot 复审
// PR #1024 指出那正是阻塞：模型能指到 2 KiB 之后，而 ref 只覆盖前缀 ⇒ 指针所指的内容
// **根本没被核验**。所以旧断言钉的是一个**错的契约**，随实现一起换掉：
//   · `buildRecallRequest` 不再返回 `evidence`（没有「按行预生成的 ref」这种东西）；
//   · 它返回 `lines`（本次装入的行，带正文长度——指针的 charRange 上界）与 `dropped`；
//   · ref 改由 `evidenceRefForPointer` 按**指针区间**生成（判据见 recall-ask-896c 的 03 系列）。
test("fix-261201-03-判据2 行驱动 ref 已删：请求只给行身份与正文长度，ref 由指针生成", () => {
  const prefix = "前".repeat(1001); // 3003 bytes
  const MARKER = "TAIL_FACT_KV9_IS_OWNER7";
  const body = prefix + MARKER;

  const built = buildRecallRequest("q", [
    { round_no: 5, row_key: "r5", msg_seq: 0, text: body },
  ]);

  // 1) 旧的按行预生成 ref 必须**不存在**（存在即回退到「指针不可核验」那个阻塞）。
  assert.equal(built.evidence, undefined, "不许再有按行预生成的 evidence（指针可指到它覆盖不到的地方）");
  // 2) 装入的行带齐三件身份 + 正文长度（指针要能给出上界内的 charRange）。
  assert.equal(built.lines.length, 1);
  assert.deepEqual(
    { round_no: built.lines[0].round_no, row_key: built.lines[0].row_key, msg_seq: built.lines[0].msg_seq },
    { round_no: 5, row_key: "r5", msg_seq: 0 },
  );
  assert.equal(built.lines[0].body, body, "装入的行必须是**全文**（视野=全文）");
  // 3) 指针能指到第 3000 字节之后：以该区间生成的 ref 的 sha 必须等于**那一段**的 sha。
  const ref = evidenceRefForPointer(
    { round: 5, row_key: "r5", msg_seq: 0, charRange: [body.length - MARKER.length, body.length] },
    built.lines,
  );
  assert.notEqual(ref.ref, null, `指针必须能生成 ref，实得作废原因：${ref.reason}`);
  assert.equal(ref.ref.sha256, sha256Hex(MARKER), "ref 的 sha 必须是指针所指那段的 sha");
  assert.ok(ref.ref.bytes <= RECALL_MAX_EVIDENCE_BYTES);
});

// ─── 判据 3a：请求正文含纪律的具体措辞 ─────────────────────────────────────────
test("fix-261201-01-3a 请求正文含禁止断言纪律的具体措辞", () => {
  const { text } = buildRecallRequest("q", [{ round_no: 1, row_key: "r", msg_seq: 0, text: "x" }]);
  // 钉字面：必须是这些具体措辞
  const EXPECTED_DISCIPLINE = "禁止断言「不存在」「未出现」";
  assert.ok(text.includes(EXPECTED_DISCIPLINE), `请求正文必须包含「${EXPECTED_DISCIPLINE}」`);
  const EXPECTED_FALLBACK = "未装入/可见范围内未见";
  assert.ok(text.includes(EXPECTED_FALLBACK), `请求正文必须包含「${EXPECTED_FALLBACK}」`);
});

// ─── 判据 3b：system 含纪律 ─────────────────────────────────────────────────────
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
  assert.ok(system.includes(EXPECTED_DISCIPLINE), `system 必须包含「${EXPECTED_DISCIPLINE}」（实得：${system}）`);
  const EXPECTED_FALLBACK = "未装入/可见范围内未见";
  assert.ok(system.includes(EXPECTED_FALLBACK), `system 必须包含「${EXPECTED_FALLBACK}」`);
});

// ─── 判据 4：端到端（recall_ask 经 provider 收到的请求含 2KiB 后的事实）────────
test("fix-261201-01-4 端到端：事实在 2KiB 之后 ⇒ recall_ask 交给 provider 的请求含该事实", async () => {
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
    // 专门测旧 pointers 单发路径（固定开销/前缀通知/整段全文都是旧路径特征），显式 opt-in。
    context: { recallProvider, recallProtocol: "pointers" },
  });

  assert.equal(state.calls, 1, "provider 必须被调用");
  const requestText = JSON.stringify(state.lastRequest);
  assert.ok(
    requestText.includes(E2E_MARKER),
    `provider 请求必须包含 2048 字节之后的事实（实得前 200 字：${requestText.slice(0, 200)}...）`,
  );
});

// ─── 判据 5：声明窗口且装不下 ⇒ 截断 + 「未装入」+ 被丢弃轮号 ─────────────────
test("fix-261201-01-5 声明窗口且装不下 ⇒ 截断并明说哪些轮未装入", () => {
  // 造两折：第一折小（装入），第二折巨大（装不下）
  const smallBody = "小折 SMALL_FOLD";
  const hugeBody = "巨".repeat(10000); // 30000 bytes, ~10000 tokens (CJK estimate)
  // 声明一个很小的窗口，使得 smallBody 能装入但 hugeBody 装不下
  // budget = 2000 - 1024 - overhead ≈ 几百 tokens；smallBody ~4 tokens，hugeBody ~10000 tokens
  const windowTokens = 2000;

  const { text } = buildRecallRequest("q", [
    { round_no: 1, row_key: "r1", msg_seq: 0, text: smallBody },
    { round_no: 2, row_key: "r2", msg_seq: 0, text: hugeBody },
  ], { contextWindowTokens: windowTokens });

  // 小折必须装入
  assert.ok(text.includes("SMALL_FOLD"), "小折应装入");
  // 巨折的「未装入」通知必须出现
  assert.ok(text.includes("[以下内容未装入"), `截断通知必须包含截断标记（实得末 300 字：${text.slice(-300)}）`);
  assert.ok(text.includes("round 2"), `截断通知必须列出被丢弃的轮号`);
  // 巨折正文不应出现在可见正文中
  assert.ok(!text.includes(hugeBody), "巨折正文不应出现在截断后的 text 里");
});

// ─── 判据 6：未声明窗口 ⇒ 不截断 ───────────────────────────────────────────────
test("fix-261201-01-6 未声明窗口 ⇒ 全文发、不截断、不出现「未装入」", () => {
  const hugeBody = "巨".repeat(10000); // 同一份超大正文
  // 不传 contextWindowTokens ⇒ 全文
  const { text } = buildRecallRequest("q", [
    { round_no: 1, row_key: "r1", msg_seq: 0, text: hugeBody },
  ]);

  assert.ok(text.includes(hugeBody), "未声明窗口时必须包含全文");
  assert.ok(!text.includes("[以下内容未装入"), "未声明窗口时不许出现截断通知");
});

// ─── 判据 7：装得下时不出现截断话术 ────────────────────────────────────────────
test("fix-261201-01-7 声明窗口但装得下 ⇒ 全文发、不出现「未装入」", () => {
  const smallBody = "正常尺寸的正常内容 SMALL_OK";
  // 声明一个足够大的窗口，肯定装得下
  const windowTokens = 100000;

  const { text } = buildRecallRequest("q", [
    { round_no: 1, row_key: "r1", msg_seq: 0, text: smallBody },
  ], { contextWindowTokens: windowTokens });

  assert.ok(text.includes("SMALL_OK"), "装得下时必须包含全文");
  assert.ok(!text.includes("[以下内容未装入"), "装得下时不许出现截断通知");
});

// ─── 判据 4b：端到端截断（recall_ask 经 provider，声明窗口且装不下）──────────
test("fix-261201-01-4b 端到端截断：声明 recallContextWindowTokens 且装不下 ⇒ provider 收到含「未装入」的请求", async () => {
  const hugeBody = "巨".repeat(5000); // ~5000 tokens
  const rows = [
    { kind: "round", round: 3, roundKey: "e2e:round:3", messages: [{ role: "user", content: hugeBody }] },
  ];

  /** @type {any} */
  let capturedRequest = null;
  const recallProvider = (/** @type {any} */ request) => {
    capturedRequest = request;
    return Promise.resolve({
      content: [{ type: "text", text: '{"answer":"x","pointers":[],"uncertain":true}' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  };

  const { executeTool } = createRecallAskTool({ readLedgerRows: () => rows });

  await executeTool({
    name: "recall_ask",
    input: { question: "q", fromRound: 3, toRound: 3 },
    // 窗口必须**装得下固定开销 + 最小通知、但装不下正文**（fix-261201-03 之后：连最小通知都
    // 装不下的窗口会走 overBudget 直接不发请求，那时本格测的就不是「截断通知」了）。
    // 实测固定开销 = system(249) + 输出保留(1024) + 问题/抬头/纪律(251) ≈ 1524 ⇒ 1600 起才有通知。
    // 截断通知（「未装入」）是旧 pointers 路径特有 ⇒ 显式 opt-in。
    context: { recallProvider, recallContextWindowTokens: 1600, recallProtocol: "pointers" },
  });

  const requestText = JSON.stringify(capturedRequest);
  assert.ok(requestText.includes("[以下内容未装入"), `provider 请求必须含截断通知`);
  assert.ok(requestText.includes("round 3"), `provider 请求必须指出被截断的 round 3`);
});
