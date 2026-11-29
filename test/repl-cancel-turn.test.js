import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runRepl } from "../bin/repl.js";
import { cancelUserTurn } from "../src/index.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { runDirect } from "./helpers/run-direct.js";
import { projectCancelledRows } from "../src/store/message-rows.js";

// issue #1013 接线判据：REPL 在「这一轮被用户中断、引擎一个字都没写出」时，必须把那条
// **预写的 user 轮**（appendUserTurn）撤回，否则下次 `erix repl -c` 续跑会把它当待办重做。
//
// 判据全部走 `runRepl` 的 `io` 注入面（input/output/errorOutput/loop/assemblyRoot），用
// `mkdtempSync` 自建临时目录 + teardown `rmSync(..., {recursive:true})`，绝不碰真实 `~/.erix`。
// 撤回语义本体（cancelUserTurn 的投影/幂等/判据）已在 src 侧测过；这里只测**接线**：
// 稳定 messageId → abort 时寻址 → 只在 abort 分支调 → 幂等 → 失败不致命。

const SESSION = "cancel-wire-session";

function collect(stream) {
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(chunk.toString()));
  return () => chunks.join("");
}

function rowKeyOf(record) {
  return record?.dedupKey ?? record?.roundKey;
}

function inputRowsOf(rawRows) {
  return rawRows.filter((record) => String(rowKeyOf(record) ?? "").includes(":input:"));
}

function cancelRowsOf(rawRows) {
  return rawRows.filter((record) => record?.kind === "cancel");
}

function abortError(message = "engine aborted before any output") {
  // 引擎 fail() 在 signal.aborted 时给出的终止形状：catch 的判据只认 termination.reason==="aborted"。
  return Object.assign(new Error(message), { name: "AbortError", termination: { reason: "aborted" } });
}

// 让 store.load(key) 非空 ⇒ REPL 现算 resume=true ⇒ 走 appendUserTurn 预写路径。
async function seedResume(store, key) {
  await store.appendRound(key, {
    round: 0,
    messages: [{ role: "user", content: [{ type: "text", text: "更早的一轮（用于让 resume=true）" }] }],
  });
}

/**
 * 跑一次 REPL：注入 memory store（经 assemblyRoot）、假 loop、给定输入行。返回输出文本。
 * @returns {Promise<{ out:string, err:string }>}
 */
async function drive({ store, lines, loop }) {
  const dir = mkdtempSync(join(tmpdir(), "erix-repl-cancel-"));
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  const readOut = collect(output);
  const readErr = collect(errorOutput);
  const savedNoNotes = process.env.ERIX_NO_NOTES;
  process.env.ERIX_NO_NOTES = "1";
  try {
    const run = runRepl(["--session", SESSION], {
      input,
      output,
      errorOutput,
      home: dir,
      notesDir: join(dir, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => ({}),
      loop,
      assemblyRoot: { store, notesStore: undefined, archiveDir: dir, diagnostics: { error() {} } },
    });
    input.end(`${lines.join("\n")}\n/exit\n`);
    await run;
    return { out: readOut(), err: readErr() };
  } finally {
    if (savedNoNotes === undefined) delete process.env.ERIX_NO_NOTES;
    else process.env.ERIX_NO_NOTES = savedNoNotes;
    input.destroy();
    output.destroy();
    errorOutput.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}

const okLoop = async () => ({
  finalText: "done",
  messages: [],
  rounds: 1,
  usage: { input_tokens: 0, output_tokens: 0 },
  compactionStats: [],
  termination: { reason: "end_turn" },
});

const abortLoop = async () => { throw abortError(); };

// —— 判据 1：主判据。abort 后那条 :input: 行被投影成 cancelled:true，且没有第二条 :input: 行。
test("#1013 接线主判据：abort 撤回预写 user 轮（投影 cancelled:true，且无第二条 :input: 行）", async () => {
  const store = createMemoryTranscriptStore();
  await seedResume(store, SESSION);
  const { err } = await drive({ store, lines: ["这一轮会被中断"], loop: abortLoop });

  const raw = await store.loadRawRows(SESSION);
  const inputs = inputRowsOf(raw);
  const cancels = cancelRowsOf(raw);
  assert.equal(inputs.length, 1, "账本里恰好一条 :input: 行（预写的本轮），不得多写第二条");
  assert.equal(cancels.length, 1, "abort 后必须落且只落一条取消标记行");
  assert.equal(cancels[0].targetKey, rowKeyOf(inputs[0]), "标记行的 targetKey 必须指向那条 :input: 行");

  // 读侧投影：标记行被吃掉，目标行翻成 cancelled:true。
  const projected = projectCancelledRows(raw);
  const target = projected.find((record) => rowKeyOf(record) === rowKeyOf(inputs[0]));
  assert.equal(target?.cancelled, true, "投影后目标行必须 cancelled:true（装配面据此整行跳过）");
  assert.equal(projected.some((record) => record?.kind === "cancel"), false, "标记行不得出现在投影输出里");

  assert.match(err, /已撤回本轮输入/u, "撤回成功必须往 errorOutput 打一行明确提示");
});

// —— 判据 2：不误伤。正常收口（end_turn）⇒ 输入行没有 cancelled、也没有 kind:"cancel" 标记行。
test("#1013 接线不误伤：正常 end_turn 收口不撤回（无 cancelled、无 kind:cancel 标记行）", async () => {
  const store = createMemoryTranscriptStore();
  await seedResume(store, SESSION);
  await drive({ store, lines: ["这一轮正常跑完"], loop: okLoop });

  const raw = await store.loadRawRows(SESSION);
  assert.equal(cancelRowsOf(raw).length, 0, "正常收口不得追加取消标记行");
  const inputs = inputRowsOf(raw);
  assert.equal(inputs.length, 1, "正常收口仍只有一条预写 :input: 行");
  const projected = projectCancelledRows(raw);
  const target = projected.find((record) => rowKeyOf(record) === rowKeyOf(inputs[0]));
  assert.equal(target?.cancelled, undefined, "正常收口的输入行不得被投影成 cancelled");
});

// —— 判据 4：messageId 稳定性。两次不同轮次的 messageId 非空且互不相同（从落盘 dedupKey 反读）。
test("#1013 messageId 稳定：appendUserTurn 拿到的 messageId 非空且逐轮唯一", async () => {
  const store = createMemoryTranscriptStore();
  await seedResume(store, SESSION);
  // 两轮都 abort ⇒ 各自撤回 ⇒ 账本里两条不同的 :input: 行，dedupKey 内嵌各自 messageId。
  await drive({ store, lines: ["第一轮输入", "第二轮输入"], loop: abortLoop });

  const raw = await store.loadRawRows(SESSION);
  const messageIds = inputRowsOf(raw).map((record) => rowKeyOf(record).split(":input:")[1]);
  assert.equal(messageIds.length, 2, "两轮各预写一条 :input: 行");
  for (const id of messageIds) {
    assert.ok(typeof id === "string" && id.length > 0, "messageId 必须非空（否则退化成时间戳+UUID，不可寻址）");
  }
  assert.notEqual(messageIds[0], messageIds[1], "不同轮次的 messageId 必须不同");
  assert.equal(cancelRowsOf(raw).length, 2, "两轮都被撤回 ⇒ 两条标记行，且各自 targetKey 唯一");
});

// —— 判据 3：幂等/不重复。同一 messageId 的撤回再调一次（等价 handler 被调两次）⇒ 只有一条标记行。
test("#1013 接线幂等：同一稳定 messageId 重复撤回只落一条标记行", async () => {
  const store = createMemoryTranscriptStore();
  await seedResume(store, SESSION);
  await drive({ store, lines: ["中断一次"], loop: abortLoop });

  const firstRaw = await store.loadRawRows(SESSION);
  const inputs = inputRowsOf(firstRaw);
  assert.equal(cancelRowsOf(firstRaw).length, 1);
  const messageId = rowKeyOf(inputs[0]).split(":input:")[1];

  // 接线用的是稳定 messageId ⇒ 重复撤回（第二次 Ctrl-C / handler 再进一次）寻址到同一格；
  // 这是真实 store 上的二次调用 ⇒ 必须 already_cancelled，且不再追加第二行。
  const second = await cancelUserTurn(store, { key: SESSION, messageId });
  assert.equal(second.status, "already_cancelled", "同一 messageId 的重复撤回必须识别为已撤回");
  assert.equal(second.written, false);

  const afterRaw = await store.loadRawRows(SESSION);
  assert.equal(cancelRowsOf(afterRaw).length, 1, "重复撤回后账本里仍只有一条标记行");
});

// —— 判据 5：失败不致命。撤回路径抛错 ⇒ REPL 仍把原 abort 错误抛出（消息不变），只多打一行警告。
test("#1013 失败不致命：撤回抛错仍 rethrow 原 abort 错误，且只多打一行警告", async () => {
  const base = createMemoryTranscriptStore();
  const originalAppend = base.appendRound.bind(base);
  base.appendRound = async (key, record) => {
    // 只在写取消标记行那一步炸：appendUserTurn（无 kind）照写，cancelUserTurn 的 marker appendRound 抛。
    if (record?.kind === "cancel") throw new Error("append-round-boom");
    return originalAppend(key, record);
  };
  await seedResume(base, SESSION);

  const marker = "boom-abort-original-error";
  const { out, err } = await drive({
    store: base,
    lines: ["中断且撤回失败"],
    loop: async () => { throw abortError(marker); },
  });

  // drive() 的 await run 已 resolve ⇒ REPL 没被撤回失败弄死。
  assert.match(out, new RegExp(marker, "u"), "原 abort 错误必须原样抛到上层（错误消息不变）");
  assert.doesNotMatch(out, /append-round-boom/u, "撤回失败不得变成抛出的错误（原错误优先）");
  assert.match(err, /撤回本轮输入失败/u, "撤回抛错必须打一行警告");
  assert.match(err, /append-round-boom/u, "警告行点名撤回失败的成因");

  const raw = await base.loadRawRows(SESSION);
  assert.equal(inputRowsOf(raw).length, 1, "预写的 :input: 行仍在（撤回失败但没弄坏账本）");
  assert.equal(cancelRowsOf(raw).length, 0, "标记行 appendRound 抛错 ⇒ 未落取消标记行");
});

// —— 判据 6：新会话（resume=false）abort 不撤回、也不打「未撤回」噪音 ——
// 新会话这一轮的用户正文是引擎自己写的 round-0 种子（`initialUserMessage`），账本里没有
// `<key>:input:<id>` 行 ⇒ 撤回无从谈起；不加 `resume` 闸会白打一行「本轮输入未撤回（turn_absent）」。
test("#1013 接线：新会话 abort 不落取消标记、也不打未撤回噪音", async () => {
  const store = createMemoryTranscriptStore(); // 空账本 ⇒ resume=false
  const { err } = await drive({ store, lines: ["新会话第一句就中断"], loop: abortLoop });

  const raw = await store.loadRawRows(SESSION);
  assert.equal(cancelRowsOf(raw).length, 0, "新会话没有可寻址的 :input: 行 ⇒ 不得落取消标记");
  assert.equal(inputRowsOf(raw).length, 0, "新会话的用户正文由引擎写种子，不走 appendUserTurn");
  assert.doesNotMatch(err, /未撤回|turn_absent/, "不得打未撤回噪音");
});

// —— 接线契约（评审 nit）：真实 runToolLoop 被 abort 时**抛错**，且 termination.reason === "aborted" ——
// 这条钉住接线赖以生效的前提：`handleInput` 的 catch 只认抛出来的 `termination.reason === "aborted"`。
// 若哪天引擎把 abort 改成「正常返回一个 aborted 结果」，撤回分支会静默永不触发——那时这条必红。
test("#1013 接线契约：真实 runToolLoop 被 abort ⇒ 抛错且 termination.reason=aborted", async () => {
  const store = createMemoryTranscriptStore();
  const controller = new AbortController();
  controller.abort();
  const DONE = [{ content: [{ type: "text", text: "never" }], stopReason: "end_turn" }];

  await assert.rejects(
    () => runDirect({
      provider: createFakeProvider(DONE),
      executeTool: async () => "unused",
      maxRounds: 1,
      config: { input: { wrapup: false } },
      store,
      runId: SESSION,
      signal: controller.signal,
    }),
    (error) => {
      // 引擎 fail() 在 signal.aborted 时 throw annotated（issue #180「abort 仍然抛错」）。
      assert.equal(error?.termination?.reason, "aborted", "终止原因必须是 aborted（接线判据就是它）");
      return true;
    },
    "abort 必须以抛错收场；若改成正常返回 aborted 结果，撤回分支会静默永不触发",
  );
});
