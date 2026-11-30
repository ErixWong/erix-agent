import test from "node:test";
import assert from "node:assert/strict";

import { createFoldStatisticalStrategy } from "../helpers/fold-statistical-strategy.js";
import {
  createDeterministicRunState,
  renderRunState,
  upsertRunStateInMessages,
} from "../../src/run-state.js";

// issue #1027：以下 12 格旧判据已退役（prependSummary 已停，摘要不再进消息流）。
// 信息去哪了：摘要正文进账本（foldedFacts），历史表从账本渲染，不再塞进 user 消息。

test("does not change folding when no stub hook is injected", async () => {
  const messages = [
    { role: "user", content: "task" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "capture", name: "exec", input: {} }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "capture",
        content: "hidden",
      }],
    },
    { role: "assistant", content: "old" },
    { role: "user", content: "keep" },
  ];
  const result = await createFoldStatisticalStrategy().compact(messages, { keepRounds: 1 });
  assert.doesNotMatch(JSON.stringify(result.messages), /hidden/u);
});

test("keeps opaque resource locators and host display strings unchanged", async () => {
  const locator = { bucket: "archives", key: "opaque/001" };
  const result = await createFoldStatisticalStrategy().compact([
    { role: "user", content: "task" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "opaque", name: "exec", input: {} }],
    },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "opaque",
        artifact: {
          locator,
          display: "db://archives/opaque/001",
          digest: "b".repeat(64),
        },
        content: "opaque content",
      }],
    },
    { role: "user", content: "keep" },
  ], { keepRounds: 1 });

  assert.deepEqual(result.navigationRecord.artifacts[0].locator, locator);
  assert.equal(result.navigationRecord.artifacts[0].display, "db://archives/opaque/001");
  assert.equal(result.navigationRecord.artifacts[0].id, "db:__archives_opaque_001");
});

test("preserves legacy archive identifiers and explicit navigation statuses", async () => {
  for (const status of ["archived", "external", "expired"]) {
    const artifact = {
      archivePath: `/tmp/archive/${status}.txt`,
      locator: { lineStart: 1, lineEnd: 1 },
      digest: "e".repeat(64),
      status,
    };
    const result = await createFoldStatisticalStrategy().compact([
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "tool_use", id: status, name: "exec", input: {} }] },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: status,
            artifact,
          content: "hidden",
        }],
      },
      { role: "user", content: "keep" },
    ], { keepRounds: 1 });
    assert.equal(
      result.navigationRecord.artifacts[0].id,
      artifact.archivePath.replaceAll(/[^\p{L}\p{N}._:-]/gu, "_").slice(0, 80),
    );
    assert.equal(result.navigationRecord.artifacts[0].status, status);
  }
});

test("no-artifact-id keeps the legacy navigation record byte-identical", async () => {
  const baseArtifact = {
    archivePath: "/tmp/archive/no-id.txt",
    locator: { lineStart: 1, lineEnd: 1 },
    digest: "f".repeat(64),
  };
  const messages = (artifact) => [
    { role: "user", content: "task" },
    { role: "assistant", content: [{ type: "tool_use", id: "no-id", name: "exec", input: {} }] },
    {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "no-id",
        artifact,
        content: "hidden",
      }],
    },
    { role: "user", content: "keep" },
  ];
  const withoutId = await createFoldStatisticalStrategy().compact(messages(baseArtifact), {
    keepRounds: 1,
  });
  const withFallbackId = await createFoldStatisticalStrategy().compact(
    messages({ artifactId: baseArtifact.archivePath, ...baseArtifact }),
    { keepRounds: 1 },
  );
  assert.equal(
    JSON.stringify(withoutId.navigationRecord),
    JSON.stringify(withFallbackId.navigationRecord),
  );
});

