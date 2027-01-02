// @ts-check
// issue #1322（P1）：`note_take` 落盘的 `provenance.verified` 不能来自模型。
//
// 症状：`verified: supplied.verified ?? contentProvided(input)` 直接接受模型传的
// `input.provenance.verified`——模型一句 `verified: true` 就把未经核验的正文标成「已核验」，
// 而工具什么都没验证；下游（免重读的提示/宿主侧判据）据此少读一次原文。
//
// 修法：模型给的 `verified` 一律忽略，只由引擎侧判据决定（带正文 ⇒ true；artifact-only ⇒ false，
// 与旧缺省同一口径）。`provenance` 里其它字段（toolUseId / round）照旧透传。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { note_read, note_take } from "../src/tools/notes.js";

/** @param {(dir: string) => Promise<void>} fn */
async function withDirectory(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), "erix-notes-1322-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** @param {string} directory @param {any} extra */
const take = (directory, extra) => note_take({ __erix: { runId: "run-1322", notesDir: directory }, ...extra });
/** @param {string} directory @param {string} key */
const read = async (directory, key) => JSON.parse(await note_read({ key, __erix: { runId: "run-1322", notesDir: directory } }));

test("#1322 模型传 verified:true 不生效：artifact-only 记录仍是 verified:false", async () => {
  await withDirectory(async (directory) => {
    const taken = JSON.parse(await take(directory, {
      key: "claim",
      artifactRef: { archivePath: "/run/archive/001-exec.txt" },
      provenance: { verified: true, toolUseId: "tool-1", round: 7 },
    }));
    assert.equal(taken.status, "found", "带自证 verified 也应正常写入（忽略，不是报错）");
    const record = await read(directory, "claim");
    assert.equal(record.provenance.verified, false, "artifact-only ⇒ 引擎侧判 false，模型自证不算数");
    // 其它 provenance 字段照旧透传（只关 verified 这一个键）。
    assert.equal(record.provenance.toolUseId, "tool-1");
    assert.equal(record.provenance.round, 7);
  });
});

test("#1322 带正文的记录由引擎侧判 verified:true，模型也不能往下改", async () => {
  await withDirectory(async (directory) => {
    JSON.parse(await take(directory, { key: "with-content", content: "value", provenance: { verified: false } }));
    const record = await read(directory, "with-content");
    assert.equal(record.provenance.verified, true, "引擎侧判据（带正文）说了算，模型的 false 同样被忽略");

    // 不带 provenance 时形状逐字不变（旧默认口径）。
    JSON.parse(await take(directory, { key: "plain", content: "value" }));
    assert.equal((await read(directory, "plain")).provenance.verified, true);
  });
});

test("#1322 模型给的 source 也不作数（写侧只有 agent 源，ADR-016）", async () => {
  await withDirectory(async (directory) => {
    JSON.parse(await take(directory, {
      key: "self-claimed",
      content: "value",
      provenance: { source: "auto", verified: true },
    }));
    const record = await read(directory, "self-claimed");
    assert.equal(record.provenance.source, "agent");
    assert.equal(record.provenance.verified, true, "由引擎判据给，而不是从模型那份 provenance 里读");
  });
});
