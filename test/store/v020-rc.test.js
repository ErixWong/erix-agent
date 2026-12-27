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


test("file store deduplicates rounds with sanitized IDs (no run-state sidecar)", async () => {
  const root = await makeTmp("erix-llm-kit-rc-store-");
  try {
    const store = createFileTranscriptStore({ dir: root });
    const runId = "../unsafe run";
    await store.appendRound(runId, record);
    await store.appendRound(runId, record);

    assert.equal((await store.load(runId)).length, 1);
    assert.equal((await readdir(root)).filter((name) => name.endsWith(".jsonl")).length, 1,
    "同一个非法 id 的两发写入必须去重成一份账本");
    // issue #1261（store v2 阶段 2-d）：快照通道删除 ⇒ 消毒后的 id 不再产 `.state.json` /
    // `.status.json` 两个侧车（终态现在由宿主自己持有）。
    assert.deepEqual((await readdir(root)).filter((name) => /\.(state|status)\.json$/u.test(name)), [],
      "目录里不许再有 run-state 侧车文件");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
