import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { exitCodeForVerification, parseChatArgs, runChat } from "../bin/cli.js";
import {
  buildCaptureRecoveryHint,
  buildCaptureStub,
  createFinalGuard,
} from "../bin/final-guard.js";
import { parseReplArgs } from "../bin/repl.js";
import * as notes from "../src/tools/notes.js";
import { createFoldStatisticalStrategy } from "./helpers/fold-statistical-strategy.js";
import { createFileNotesStore } from "../src/store/notes.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";

/**
 * issue #498 S5：`bin/` 的选项按**规位**书写（数据 ⇒ `config.*`、回调 ⇒ `capabilities.hooks.*`）。
 * 本读取器两个方向都断言：规位必须真读到值（`undefined` 就红，防止映射改错退化成恒真格），
 * 且扁平位**不得**同时存在（同一个旋钮两个真相来源 ⇒ `config_override_conflict`）。
 *
 * @param {Record<string, any>} captured `loop` 收到的选项对象
 * @param {string} path 规位路径
 * @returns {any}
 */
function canonicalLoopOption(captured, path) {
  const value = path.split(".").reduce(
    (node, key) => (node === undefined || node === null ? undefined : node[key]),
    captured,
  );
  assert.notEqual(value, undefined, `规位 ${path} 读不到值（映射断了，或又写回了扁平位）`);
  const flatName = path.split(".").at(-1);
  assert.equal(
    Object.hasOwn(captured, flatName),
    false,
    `${flatName} 不得同时出现在扁平位：同一个旋钮两个真相来源 ⇒ config_override_conflict`,
  );
  return value;
}

async function withNotes(callback) {
  const directory = await makeTmp("erix-final-guard-");
  const previous = {
    notesDir: process.env.ERIX_NOTES_DIR,
  };
  process.env.ERIX_NOTES_DIR = directory;
  const previousScope = activeNotesScope;
  activeNotesScope = { runId: "guard-run", notesDir: directory };
  try {
    return await callback(directory);
  } finally {
    activeNotesScope = previousScope;
    if (previous.notesDir === undefined) delete process.env.ERIX_NOTES_DIR;
    else process.env.ERIX_NOTES_DIR = previous.notesDir;
    await rm(directory, { recursive: true, force: true });
  }

}

let activeNotesScope;
const scopedNotes = new Proxy(notes, {
  get(target, property) {
    const value = target[property];
    if (typeof value !== "function") return value;
    return (input = {}) => value({
      ...input,
      __erix: input.__erix ?? activeNotesScope,
    });
  },
});

// ADR-016：证据源 = transcript 全部归档输出（不再区分可重放）。
function transcriptRecord({ toolUseId, round, output, command = "printf value" }) {
  return {
    round,
    toolOutputs: [{ toolUseId, name: "exec", content: output }],
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "exec", input: { command } }] },
      { role: "user", content: [{
        type: "tool_result",
        tool_use_id: toolUseId,
        content: output,
      }] },
    ],
  };
}

function storeOf(records) {
  return { load: async () => records };
}

function transcriptDisplay(round, output) {
  const digest = createHash("sha256").update(output, "utf8").digest("hex");
  return `transcript:round=${round}:${digest.slice(0, 8)}`;
}

async function seedCapture(records, directory, output, sequence = 1, { command = "printf value" } = {}) {
  const toolUseId = `guard-tool-${sequence}`;
  records.push(transcriptRecord({ toolUseId, round: sequence, output, command }));
  return transcriptDisplay(sequence, output);
}

test("final guard verifies declared findings against archived captures", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "nonce=gold-4173\n", 1);
    await seedCapture(records, directory, "plain prose with no candidate\n", 2, {
      command: "printf prose",
    });
    const guard = createFinalGuard({ store: storeOf(records) });
    // 声明与捕获一致 → accept（终稿散文随便写，guard 不解析）
    assert.deepEqual(
      await guard({
        finalText: "「TARGET=gold-4173」即为所求（自由排版）",
        findings: { nonce: "gold-4173" },
      }),
      { action: "accept" },
    );
    // 数字/布尔声明照常字符串化
    assert.deepEqual(
      await guard({ finalText: "行数", findings: { nonce: "gold-4173" } }),
      { action: "accept" },
    );
  });
});

// issue #1266（D2）：全文归档键已删 ⇒ guard 的证据源只能是账本里的 `tool_result` 文本。
// 本夹具拿超限结果的真形状（开头片段 + 桩，**没有**全文归档键）跑一遍 guard：
// 保留头部里的值与只在桩文本里的值都能核到；只活在被丢掉尾部里的值不再可核（判 revise）。
test("final guard still runs on oversized results using the ledger tool_result text (stub included, #1266)", async () => {
  await withNotes(async (directory) => {
    void directory;
    // 三个位置各自钉死（评审 finding 5：不能只测「桩之前的头部值」）：
    //   保留头部里的值 → 可核验；只在引擎桩文本里的值 → 同样可核验（候选池扫的是整段
    //   tool_result 文本，桩也在其中）；只在被丢掉尾部的值 → 账本里没有 ⇒ 判伪造。
    // `stubline=…` 是一枚**探针**（真桩文本里没有 `label=value` 行）：它钉的是实现行为——
    // 标签从行首起，而桩开头那句“（第 1 轮，共 90000 字符）”里带空格，嵌在那一行里不成立
    //（上一轮就这么被当成未知标签而 warn+skip，看着像 accept）。
    const stubMarker = "完整输出不再保留";
    const stubText = "count=4173\n"
      + `…[${stubMarker}（第 1 轮，共 90000 字符）。\n`
      + "stubline=only-in-stub\n"
      + "后续需要该值：请用只读方式复核；若未记录且无法确定性重算，请省略对应 findings 声明，不要猜测。]";
    // 反向证（机械钉住位置，不靠人眼）：头部值在桩之前，桩内探针在桩之后。
    assert.ok(stubText.indexOf("count=4173") < stubText.indexOf(stubMarker),
      "count=4173 必须落在保留头部里（桩之前）");
    assert.ok(stubText.indexOf("stubline=only-in-stub") > stubText.indexOf(stubMarker),
      "stubline=only-in-stub 必须只出现在桩文本里（桩之后）");
    const records = [{
      round: 1,
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "big-1", name: "exec", input: { command: "deploy --all" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "big-1", content: stubText }] },
      ],
    }];
    // 反向证：这一条记录里根本没有任何全文归档键（旧代码会从它取全文，取不到就退回正文）。
    assert.equal(records[0].toolOutputs, undefined);
    const guard = createFinalGuard({ store: storeOf(records) });
    // 头部值与桩内探针都必须核得到（后者正是评审要补的那一格）。
    for (const findings of [{ count: "4173" }, { stubline: "only-in-stub" }]) {
      assert.deepEqual(
        await guard({ finalText: "值在账本文本里", findings }),
        { action: "accept" },
        `${Object.keys(findings)[0]} 只在${Object.keys(findings)[0] === "count" ? "保留头部" : "引擎桩"}里，仍必须核得到`,
      );
    }
    // 同标签换值 ⇒ 能判 revise；这一条同时反证上面的 accept 不是“未知标签被 warn+skip”误得：
    // 若 `stubline` 不在候选集里，这里只会 accept 而不是 revise。
    // { stubline: "only-in-tail" } 钉的就是「只活在被丢掉尾部里的值不再可核验」。
    for (const findings of [{ count: "9999" }, { stubline: "only-in-tail" }]) {
      const forged = await guard({ finalText: "x", findings });
      assert.equal(forged.action, "revise",
        `${Object.keys(findings)[0]}=${Object.values(findings)[0]} 不在账本文本里，必须判 revise`);
    }
  });
});

test("final guard fail-closes forged values; unknown labels are warned and skipped", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "nonce=gold-4173\n", 1);
    const guard = createFinalGuard({ runId: "guard-run", store: storeOf(records) });

    // 值伪造（label 存在、值不符）→ revise
    const forged = await guard({ finalText: "x", findings: { nonce: "FAKE" } });
    assert.equal(forged.action, "revise");
    assert.match(forged.message, /与归档捕获值不符/u);
    assert.match(forged.message, /gold-4173/u);
  });
});

test("unknown labels in findings are warned and skipped, not revised (2026-09-17 实测)", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "nonce=gold-4173\n", 1);
    const warnings = [];
    const guard = createFinalGuard({
      store: storeOf(records),
      onWarning: (w) => warnings.push(w),
    });
    // TARGET 是真捕获 ✓；重跑次数是派生结论（归档无此 label）→ 警告+跳过，整体 accept
    assert.deepEqual(
      await guard({
        finalText: "x",
        findings: { nonce: "gold-4173", "gen.sh重跑次数": "0" },
      }),
      { action: "accept" },
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /不存在/u);
  });
});

test("final guard revises when captures exist but the envelope declares no findings", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "nonce=gold-4173\n", 1);
    // issue #746（B2）：指针里那条取回动作现在**吃两条证据**（整族笔记工具在面上 + 账本里有一条还
    // 能查的 `note_take` 写入）。本夹具原本只有一条 exec 捕获 ⇒ 面上即便给了整族笔记工具，也**不该**
    // 再硬写「先用 note_list 查找，再用 note_read 读取」（旧行为：握着账本却伪报「笔记里有」）。
    // 三格都在这一条里钉：无工具面 / 有工具面无写入 / 有工具面且有写入。
    const withWrite = [...records, {
      round: 9,
      toolOutputs: [],
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "n-1", name: "note_take", input: { key: "k-1", content: "nonce=gold-4173" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "n-1", content: '{"status":"found","action":"saved","key":"k-1","scope":"run"}' }] },
      ],
    }];
    // 有可核验捕获值却一条都不声明 → 不是"本任务没有可核验值"，打回逼它声明
    const guard = createFinalGuard({
      store: storeOf(withWrite),
      noteTools: ["note_take", "note_list", "note_read"],
    });
    const missing = await guard({ finalText: "随便写" });
    assert.equal(missing.action, "revise");
    assert.match(missing.message, /没有声明 findings/u);
    assert.match(missing.message, /nonce/u);
    assert.match(missing.message, /note_list.*note_read/u, "两条证据都成立 ⇒ 才给 note-first 指针");
    assert.match(missing.message, /省略对应 findings 声明/u);
    const noWrite = await createFinalGuard({
      store: storeOf(records),
      noteTools: ["note_take", "note_list", "note_read"],
    })({ finalText: "随便写" });
    assert.equal(/note_/u.test(noWrite.message), false, `有工具面但账本无写入 ⇒ 指针不许伪报有记录（现文：${noWrite.message}）`);
    assert.match(noWrite.message, /重读源文件/u);
    const noSurface = await createFinalGuard({ store: storeOf(withWrite), noteTools: [] })({ finalText: "随便写" });
    assert.equal(/note_/u.test(noSurface.message), false, `无笔记工具面 ⇒ 指针不许指不存在的工具（现文：${noSurface.message}）`);
    assert.match(noSurface.message, /重读源文件/u);
    // 显式空 findings 同样不算声明
    const empty = await guard({ finalText: "x", findings: {} });
    assert.equal(empty.action, "revise");
  });
});

test("final guard still skips when the archive has no verifiable value at all", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "plain prose with nothing to verify\n", 1);
    const guard = createFinalGuard({
      store: storeOf(records),
      onWarning: () => {},
    });
    assert.deepEqual(await guard({ finalText: "随便写" }), {
      action: "skip",
      reason: "no_extractable_candidates",
    });
  });
});

test("fold state marker counts captures without exposing values or keys and replaces itself", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "nonce=marker-secret-value\n", 1);
    const store = storeOf(records);
    const recoveryHint = (context) => buildCaptureRecoveryHint({
      archiveDir: directory,
      foldedPayload: context.foldedPayload,
      store,
      runId: "guard-run",
    });
    const strategy = createFoldStatisticalStrategy({ recoveryHint });
    const first = await strategy.compact([
      { role: "user", content: "task" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "a", name: "exec", input: {} }],
      },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "a",
          content: "nonce=marker-secret-value\n",
        }],
      },
      { role: "assistant", content: "old" },
      { role: "user", content: "keep" },
    ], { keepRounds: 1, budgetTokens: 0 });
    // issue #1027 迁移：旧形状里机械替代物被 prependSummary 拼进 `messages[0].content[0].text`；
    // 新形状里只住在策略交回的 `foldSummary.text`（进账本）。重指：读 foldSummary.text。
    const firstMarker = first.foldSummary?.text ?? "";
    assert.match(firstMarker, /\[本 run 状态\] 已折叠 \d+ 条早期输出；其中 1 条输出可在账本里核验/u);
    assert.doesNotMatch(firstMarker, /marker-secret-value|nonce|auto-[a-f0-9]+/u);

    const second = await strategy.compact([
      ...first.messages,
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "b", name: "exec", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "b", content: "later" }],
      },
      { role: "assistant", content: "new" },
    ], { keepRounds: 1, budgetTokens: 0 });
    // issue #1027 迁移：同上——「本 run 状态」串现在只在 foldSummary.text 里（进账本），不再进 messages。
    const markers = second.foldSummary?.text
      ? second.foldSummary.text.split(/\n(?=\[本 run 状态\])/u).filter((s) => s.includes("[本 run 状态]"))
      : [];
    assert.equal(markers.length, 1);
    assert.match(markers[0], /transcript:round=1:[0-9a-f]{8}/u);
    assert.doesNotMatch(markers[0], /marker-secret-value/u);
    assert.equal((markers[0].match(/捕获目录视图（最多 10 条）/gu) ?? []).length, 1);
  });
});

test("transcript recovery hints never expose filesystem paths", async () => {
  const directory = await makeTmp("erix-opaque-hint-");
  try {
    const records = [];
    await seedCapture(records, directory, "nonce=hint-value\n", 1);
    const hint = await buildCaptureRecoveryHint({
      archiveDir: directory,
      foldedPayload: [],
      store: storeOf(records),
      runId: "guard-run",
    });
    assert.doesNotMatch(hint, new RegExp(directory.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    assert.doesNotMatch(hint, /-exec\.txt/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("capture recovery index is bounded, value-free, and replaced on each fold", async () => {
  await withNotes(async (directory) => {
    const records = [];
    for (let sequence = 1; sequence <= 12; sequence += 1) {
      await seedCapture(records, directory, `nonce=value-${sequence}\n`, sequence, {
        command: `printf nonce=$TOKEN-${sequence}`,
      });
    }
    const hint = await buildCaptureRecoveryHint({
      archiveDir: directory,
      foldedPayload: [],
      store: storeOf(records),
      runId: "guard-run",
    });
    assert.equal((hint.match(/transcript:round=\d+:[0-9a-f]{8}/gu) ?? []).length, 10);
    assert.match(hint, /另有 2 条捕获/u);
    assert.doesNotMatch(hint, /value-\d+/u);
  });
});

test("capture stubs keep credential-style values verbatim (agent-side filter retired, #55)", async () => {
  const stub = await buildCaptureStub({
    content: [{
      type: "tool_result",
      tool_use_id: "stub-1",
      // ADR-016：content 即输出，值直接从中抽取（全部 tool_result 同权）
      content: `api_key=sk-secret-value\npassword=hunter2\nnonce=abc123\nsafe=${"x".repeat(1000)}\n`,
    }],
  });
  // issue #55：折叠锚点不再凭据过滤——凭据样式的值与值面其余部分同权保留；
  // 防敏感信息到达上游 LLM 是 token hub 的职责。
  assert.match(stub, /api_key=sk-secret-value/u);
  assert.match(stub, /password=hunter2/u);
  assert.match(stub, /nonce=abc123/u);
  assert.doesNotMatch(stub, /x{201,}/u);
  assert.ok(Array.from(stub).length <= 200);
});

test("label normalization applies to declared findings (CJK labels)", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "一次性密钥=t5Vum2Ucy/Y2gEOo\n");
    const guard = createFinalGuard({ store: storeOf(records) });
    assert.deepEqual(
      await guard({ finalText: "x", findings: { "一次性密钥": "t5Vum2Ucy/Y2gEOo" } }),
      { action: "accept" },
    );
    // 归一化（首尾空白）后仍然命中同一 label；注意内部空格会变成下划线（不拆词）
    assert.deepEqual(
      await guard({ finalText: "x", findings: { " 一次性密钥 ": "t5Vum2Ucy/Y2gEOo" } }),
      { action: "accept" },
    );
  });
});

test("a transcript capture is trusted without any notes reference", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "nonce=Sidecar123+Value\n");
    assert.deepEqual(
      await createFinalGuard({ store: storeOf(records) })({
        finalText: "原值 nonce=Sidecar123+Value",
        findings: { nonce: "Sidecar123+Value" },
      }),
      { action: "accept" },
    );
    assert.equal(JSON.parse(await scopedNotes.note_read({ key: "nonce" })).status, "missing");
  });
});

test("an output without candidates is skipped with a warning", async () => {
  await withNotes(async (directory) => {
    const records = [];
    await seedCapture(records, directory, "plain prose with no opaque candidate\n", 1, {
      command: "printf prose",
    });
    const warnings = [];
    const guard = createFinalGuard({
      store: storeOf(records),
      onWarning: (warning) => warnings.push(warning),
    });
    assert.deepEqual(
      await guard({ finalText: "任意终稿", findings: { nonce: "x" } }),
      { action: "skip", reason: "no_extractable_candidates" },
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /未抽取到可核验值/u);
  });
});

test("CLI guard verifies the correct answer and fail-closes a fabricated answer", async () => {
  async function runScenario(finalTexts) {
    return withNotes(async (directory) => {
      const transcriptDir = path.join(directory, "transcripts");
      const provider = createFakeProvider([
        {
          content: [{
            type: "tool_use",
            id: "secret-tool",
            name: "exec",
            input: { command: "printf '一次性密钥=XXX\\n'; : \"$RANDOM\"" },
          }],
          stopReason: "tool_use",
        },
        {
          content: [{
            type: "tool_use",
            id: "seq-tool",
            name: "exec",
            input: { command: "seq 1 1200" },
          }],
          stopReason: "tool_use",
        },
        // findings 语义下，模型每次收尾都带信封声明（散文在 output 里自由排版）
        ...finalTexts.map((text) => ({
          content: [{
            type: "text",
            text: JSON.stringify({
              done: true,
              summary: "done",
              output: `一次性密钥=XXX（自由排版 ${text}）`,
              findings: { "一次性密钥": text.includes("FAKE") ? "FAKE" : "XXX" },
            }),
          }],
          stopReason: "end_turn",
        })),
      ]);
      const mcpConfigPath = path.join(directory, "mcp.json");
      await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {} }), "utf8");
      const result = await runChat({
        prompt: "执行一次性命令和 seq，最后回答首次密钥",
        session: `e2e-${finalTexts.length}-${finalTexts[0].includes("FAKE") ? "fake" : "real"}`,
        dir: transcriptDir,
        skillsDir: path.join(directory, "skills"),
        configPath: mcpConfigPath,
        provider,
        config: { model: "fake-model", maxOutputTokens: 1000 },
        finalGuard: true,
        maxRounds: 8,
        idleTimeout: 0,
        toolOutput: () => {},
      });
      return { result, exitCode: exitCodeForVerification(result.verification) };
    });
  }

  const verified = await runScenario(["一次性密钥=XXX"]);
  assert.equal(verified.result.verification.status, "verified");
  assert.equal(verified.exitCode, 0);

  const forged = await runScenario([
    "一次性密钥=FAKE",
    "一次性密钥=FAKE",
    "一次性密钥=FAKE",
  ]);
  assert.equal(forged.result.verification.status, "unverified");
  assert.equal(forged.result.termination.reason, "final_guard_unverified");
  assert.equal(forged.exitCode, 2);
});

test("final guard stays within the ADR-013 size limit", async () => {
  const source = await readFile(new URL("../bin/final-guard.js", import.meta.url), "utf8");
  assert.ok(source.split("\n").length - 1 <= 300);
});

test("chat leaves the final guard disabled by default", async () => {
  await withNotes(async (directory) => {
    const mcpConfigPath = path.join(directory, "mcp.json");
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {} }), "utf8");
    let captured;
    await runChat({
      prompt: "default guard",
      session: "guard-default",
      dir: directory,
      skillsDir: path.join(directory, "skills"),
      configPath: mcpConfigPath,
      config: { model: "fake-model", maxOutputTokens: 1000 },
      provider: { chat: async () => ({ content: [], stopReason: "end_turn" }) },
      loop: async (options) => {
        captured = options;
        return {
          finalText: "done",
          messages: [],
          rounds: 1,
          truncated: false,
          termination: { reason: "end_turn" },
          usage: { input_tokens: 0, output_tokens: 0 },
          compactionStats: [],
        };
      },
      toolOutput: () => {},
    });
    // 没给 guard ⇒ 能力面连这个回调都没有（不是「给了一个 undefined」）。
    assert.equal(captured.capabilities.hooks.finalGuard, undefined);
    assert.equal("finalGuard" in captured, false, "finalGuard 不得写回扁平位");
  });
});

test("chat enables the final guard explicitly", async () => {
  await withNotes(async (directory) => {
    const mcpConfigPath = path.join(directory, "mcp.json");
    await writeFile(mcpConfigPath, JSON.stringify({ mcpServers: {} }), "utf8");
    let captured;
    await runChat({
      prompt: "explicit guard",
      session: "guard-explicit",
      dir: directory,
      skillsDir: path.join(directory, "skills"),
      configPath: mcpConfigPath,
      config: { model: "fake-model", maxOutputTokens: 1000 },
      finalGuard: true,
      provider: { chat: async () => ({ content: [], stopReason: "end_turn" }) },
      loop: async (options) => {
        captured = options;
        return {
          finalText: "done",
          messages: [],
          rounds: 1,
          truncated: false,
          termination: { reason: "end_turn" },
          usage: { input_tokens: 0, output_tokens: 0 },
          compactionStats: [],
        };
      },
      toolOutput: () => {},
    });
    assert.equal(typeof canonicalLoopOption(captured, "capabilities.hooks.finalGuard"), "function");
    assert.equal(canonicalLoopOption(captured, "config.guard.finalGuardMaxRetries"), 2);
  });
});
