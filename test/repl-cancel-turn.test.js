import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runRepl } from "../bin/repl.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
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
