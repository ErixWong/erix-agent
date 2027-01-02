// @ts-check
// issue #1301：REPL 的 `/reset` 必须删掉该 sessionId 的**全部通道文件**。
//
// 现象（缺陷）：`/reset` 只删 `<id>.jsonl` 与 `<id>.state.json`，而 store v2 之后
// 一个 run 有 5 份落盘通道：主账本 `<id>.jsonl`、`<id>.messages.jsonl`、`<id>.events.jsonl`、
// `<id>.folds.jsonl`、`<id>.recovery.jsonl`。侧车留在盘上 ⇒ `store.load()` 仍读到旧行
// ⇒ `/reset` 之后下一轮据此设 `resume=true`，「已清空上下文」是句假话。
//
// 判据：
//   1. reset 之前该 session 的 `store.load()` 非空（前置，否则整条断言恒真）；
//   2. reset 之后该 session 的 `store.load()` 为**空**；
//   3. reset 之后该 session 前缀下**一份文件都不剩**（含 `.state.json`），
//      且同目录另一个 session 的文件不受牵连。
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runRepl } from "../bin/repl.js";
import {
  createFileTranscriptStore,
  eventsPath,
  foldsPath,
  messagesPath,
  recoveryRowsPath,
  safeRunId,
  transcriptPath,
} from "../src/store/file.js";
import { makeTmp } from "./helpers/tmp.js";

const SESSION = "reset-sidecar-1301";
const OTHER = "other-session-for-1301";

async function writeEmptyMcpConfig(dir) {
  const configPath = join(dir, "mcp.json");
  await writeFile(configPath, JSON.stringify({ mcpServers: {} }), "utf8");
  return configPath;
}

/** 把一个 run 的 5 份通道都落到盘上（主账本 + 四份侧车）+ `.state.json`。 */
async function seedRun({ dir, session }) {
  const store = createFileTranscriptStore({ dir });
  await store.appendRound(session, {
    round: 1,
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  });
  await store.appendMessage(session, {
    round: 1,
    seq: 0,
    role: "user",
    origin: "host",
    message: { role: "user", content: "hello" },
  });
  await store.appendEvent(session, { eventKey: "test:1301", kind: "test", note: "sidecar" });
  await store.appendRecoveryRow(session, {
    round: 1,
    recoveryEvent: { type: "tool_executed", toolName: "noop" },
  });
  // folds 侧车：走原始行写入（`loadFolds` 只 parse，不参与幂等判定）
  await writeFile(foldsPath(dir, session), `${JSON.stringify({ foldId: "f-1", round: 1 })}\n`, "utf8");
  await writeFile(join(dir, `${safeRunId(session)}.state.json`), JSON.stringify({ round: 1 }), "utf8");
}

test("#1301：/reset 之后该 sessionId 的 store.load() 为空、通道文件零残留", async () => {
  const home = await makeTmp("repl-reset-sidecar");
  try {
    const transcriptsDir = join(home, "transcripts");
    await mkdir(transcriptsDir, { recursive: true });
    const mcpConfigPath = await writeEmptyMcpConfig(home);
    await seedRun({ dir: transcriptsDir, session: SESSION });
    // 另一个 session：用来钉「删除范围只限本 session，不越界」
    await seedRun({ dir: transcriptsDir, session: OTHER });
    // 一份与本 session 前缀无关的杂项文件（`judge.log` 这类），reset 不该碰
    await writeFile(join(transcriptsDir, "judge.log"), "x\n", "utf8");

    // ① 前置：修前这里若为空，下面的「空」断言就是恒真
    const before = await createFileTranscriptStore({ dir: transcriptsDir }).load(SESSION);
    assert.ok(before.length > 0, `seed 之后 store.load() 就有记录：${JSON.stringify(before)}`);

    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    let rendered = "";
    output.on("data", (chunk) => { rendered += String(chunk); });

    const run = runRepl(
      ["--session", SESSION, "--dir", transcriptsDir, "--config", mcpConfigPath],
      {
        input,
        output,
        home,
        notesDir: join(home, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async () => {
          throw new Error("/reset 那条分支不该走到 loop");
        },
      },
    );
    input.end("/reset\n/exit\n");
    await run;

    assert.match(rendered, /已清空上下文并删除会话存档/u, `没有 reset 回执：${JSON.stringify(rendered)}`);

    // ② reset 之后：新开一个 store 实例（与「下一轮」同样的读法），必须读到空
    const after = await createFileTranscriptStore({ dir: transcriptsDir }).load(SESSION);
    assert.deepEqual(after, [], `/reset 之后 store.load() 仍有记录（侧车残留）：${JSON.stringify(after)}`);
    // 侧车的读口也一并确认（messages / events / folds / recovery 四条）
    const probe = createFileTranscriptStore({ dir: transcriptsDir });
    assert.deepEqual(await probe.loadMessages(SESSION), [], "messages 侧车残留");
    assert.deepEqual(await probe.loadEvents(SESSION), [], "events 侧车残留");
    assert.deepEqual(await probe.loadFolds(SESSION), [], "folds 侧车残留");
    assert.deepEqual(await probe.listRecoveryRows(SESSION), [], "recovery 侧车残留");

    // ③ 盘上零残留：该 session 前缀下一个文件都不许剩
    const leftover = (await readdir(transcriptsDir)).filter((name) => name.startsWith(safeRunId(SESSION)));
    assert.deepEqual(leftover, [], `reset 后仍有残留文件：${JSON.stringify(leftover)}`);
    for (const path of [
      transcriptPath(transcriptsDir, SESSION),
      messagesPath(transcriptsDir, SESSION),
      eventsPath(transcriptsDir, SESSION),
      foldsPath(transcriptsDir, SESSION),
      recoveryRowsPath(transcriptsDir, SESSION),
      join(transcriptsDir, `${safeRunId(SESSION)}.state.json`),
    ]) {
      assert.equal(existsSync(path), false, `文件仍在场：${path}`);
    }

    // ④ 不越界：另一个 session 的通道文件一份不少
    const otherLeft = (await readdir(transcriptsDir)).filter((name) => name.startsWith(safeRunId(OTHER)));
    assert.ok(otherLeft.length >= 5, `另一个 session 的文件被误删：${JSON.stringify(otherLeft)}`);
    assert.ok(existsSync(join(transcriptsDir, "judge.log")), "无关文件被牵连删除");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
