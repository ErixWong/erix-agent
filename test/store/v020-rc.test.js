import test from "node:test";
import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { createMemoryTranscriptStore } from "../../src/store/memory.js";
import { createFileTranscriptStore } from "../../src/store/file.js";
import { makeTmp } from "../helpers/tmp.js";

const record = {
  round: 1,
  roundKey: "run:round:1",
  messages: [{ role: "assistant", content: "one" }],
};


test("file store deduplicates rounds and persists state with sanitized IDs", async () => {
  const root = await makeTmp("erix-llm-kit-rc-store-");
  try {
    const store = createFileTranscriptStore({ dir: root });
    const runId = "../unsafe run";
    await store.appendRound(runId, record);
    await store.appendRound(runId, record);
    await store.markRunState(runId, "failed");

    assert.equal((await store.load(runId)).length, 1);
    assert.equal(await store.loadRunStateStatus(runId), "failed");
    assert.equal((await readdir(root)).filter((name) => name.endsWith(".jsonl")).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
