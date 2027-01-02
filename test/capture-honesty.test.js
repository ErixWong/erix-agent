// #109 第 2 步：writeNote 存储故障诚实上抛 + finally 不掩盖主结果
// ADR-016：auto-capture 桥与 captureToolExecution 随可重放概念退役，相关测试删除
// （issue #67 PR 3：recordAutoCapture 一并删除，本条用 note_take 覆盖同一 writeNote 路径）
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { note_take } from "../src/tools/notes.js";
import { runChat } from "../bin/cli.js";
import { makeTmp } from "./helpers/tmp.js";

// issue #81：注入空 MCP 配置，避免 runChat 的 MCP 代理解析真实 ~/.erix/mcp.json。
async function writeEmptyMcpConfig(dir) {
  const configPath = join(dir, "mcp.json");
  await mkdir(dir, { recursive: true });
  await writeFile(configPath, JSON.stringify({ mcpServers: {} }), "utf8");
  return configPath;
}

test("writeNote classification: storage fault and NotesStoreError both return invalid (#1327 复审改口径)", async () => {
  const notesDir = await makeTmp("erix-capture-cls-");
  try {
    const scope = { __erix: { runId: "classify-run", notesDir, notesStore: {
      write: async () => { throw new Error("EACCES: disk gone"); },
      read: async () => undefined,
      list: async () => [],
      complete: async () => ({ status: "found", completed: 0 }),
      revoke: async () => ({ status: "missing", revoked: 0 }),
      purge: async () => ({ status: "found", scanned: 0, purged: 0 }),
    } } };

    // issue #1327 复审（major）**改了这里的旧口径**：存储故障不再上抛，而是与 NotesStoreError
    // 同一形状返回 invalid（reason 走 `storeErrorReason`：无码 ⇒ `store_error` 前缀 + 绝对路径打码）。
    // 为什么要改：上抛时工具执行层（`src/loop/run-snapshot-executor.js`）会把 `error.message`
    // 原样放进**模型可见结果** ⇒ 宿主的目录布局与用户名泄进上下文。
    // **#109 的诚实性没丢**：存储故障仍不是“假装没发生”——依然明确报 invalid + `store_error` 码 +
    // 原文案（只是路径被打码）；而**宿主侧**仍收到真实故障：装配器把 store 包在
    // `withPersistenceReporting` 里（`REPORTABLE_STORE_METHODS` 含 write），抛出时先经
    // `reportPersistenceFailure` 上报再上抛 ⇒ 工具层只是不再把原文转述给模型。
    const faulty = JSON.parse(await note_take({ key: "k1", content: "v", __erix: scope.__erix }));
    assert.equal(faulty.status, "invalid", "存储故障也是 invalid 形状（不假装成功，也不上抛）");
    assert.match(faulty.reason, /^store_error：/u, "无码故障 ⇒ store_error 前缀（机器仍可判）");
    assert.ok(faulty.reason.includes("EACCES"), "故障本身仍要说得出（诚实性不退）");

    // 主动拒绝（NotesStoreError = 输入/记录校验）→ 保持 invalid 返回
    const rejected = await note_take({ key: "k2", content: "v", __erix: {
      runId: "classify-run", notesDir, notesStore: {
        write: async () => {
          const error = new Error("invalid record");
          error.name = "NotesStoreError";
          throw error;
        },
        read: async () => undefined,
        list: async () => [],
        complete: async () => ({ status: "found", completed: 0 }),
      revoke: async () => ({ status: "missing", revoked: 0 }),
      purge: async () => ({ status: "found", scanned: 0, purged: 0 }),
      },
    } });
    // skill 层返回 JSON 字符串（LLM 工具形态），解析后取 status
    assert.equal(JSON.parse(rejected).status, "invalid");
  } finally {
    await rm(notesDir, { recursive: true, force: true });
  }
});

test("runChat finally: completeRun failure lands in completionErrors, main result intact", async () => {
  const dir = await makeTmp("erix-finally-test-");
  try {
    const notesStore = {
      write: async () => {},
      read: async () => undefined,
      list: async () => [],
      complete: async () => { throw new Error("complete failed on disk gone"); },
      revoke: async () => ({ status: "missing", revoked: 0 }),
      purge: async () => ({ status: "found", scanned: 0, purged: 0 }),
    };
    const provider = createFakeProvider([
      { content: [{ type: "text", text: "done" }] },
    ]);
    const configPath = await writeEmptyMcpConfig(dir);
    const result = await runChat({
      prompt: "hello",
      session: "finally-run",
      dir,
      notesDir: join(dir, "notes"),
      skillsDir: join(dir, "skills"),
      configPath,
      provider,
      config: { model: "fake-model", maxOutputTokens: 1000 },
      maxRounds: 1,
      idleTimeout: 0,
      toolOutput: () => {},
      _assemblyRoot: {
        archiveDir: join(dir, "outputs"),
        diagnostics: { error() {} },
        notesDir: join(dir, "notes"),
        notesStore,
        store: createMemoryTranscriptStore(),
      },
    });
    assert.equal(result.finalText, "done");
    assert.ok(Array.isArray(result.completionErrors) && result.completionErrors.length >= 1);
    assert.match(result.completionErrors[0].error.message, /complete failed/);
    assert.equal(result.completionErrors[0].operation, "notes_complete_run");
    assert.equal(result.completionErrors[0].phase, "cli_completion");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runChat finally: when the main result is an exception, completion errors ride on the error (#109 修正 4)", async () => {
  const dir = await makeTmp("erix-finally-throw-");
  try {
    const notesStore = {
      write: async () => {},
      read: async () => undefined,
      list: async () => [],
      complete: async () => { throw new Error("complete failed after crash"); },
      revoke: async () => ({ status: "missing", revoked: 0 }),
      purge: async () => ({ status: "found", scanned: 0, purged: 0 }),
    };
    await assert.rejects(
      runChat({
        prompt: "hello",
        session: "finally-throw-run",
        dir,
        notesDir: join(dir, "notes"),
        skillsDir: join(dir, "skills"),
        configPath: await writeEmptyMcpConfig(dir),
        provider: createFakeProvider([]),   // 空 provider → 主流程抛错
        config: { model: "fake-model", maxOutputTokens: 1000 },
        maxRounds: 1,
        idleTimeout: 0,
        toolOutput: () => {},
        _assemblyRoot: {
          archiveDir: join(dir, "outputs"),
          diagnostics: { error() {} },
          notesDir: join(dir, "notes"),
          notesStore,
          store: createMemoryTranscriptStore(),
        },
      }),
      (error) => {
        // 原异常仍是主；收尾失败挂在它身上，不再只剩 stderr
        assert.equal(Array.isArray(error.completionErrors), true);
        assert.equal(error.completionErrors[0].operation, "notes_complete_run");
        assert.match(error.completionErrors[0].error.message, /complete failed after crash/u);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("transcript port failure keeps the fatal档位 and the same bill field shape as notes (#109 修正 3/4)", async () => {
  const bareNotesStore = {
    write: async () => { throw new Error("notes disk gone"); },
    read: async () => undefined,
    list: async () => [],
    complete: async () => ({ status: "found", completed: 0 }),
      revoke: async () => ({ status: "missing", revoked: 0 }),
      purge: async () => ({ status: "found", scanned: 0, purged: 0 }),
  };
  const events = [];
  const dir = await makeTmp("erix-two-port-");
  try {
    // transcript 端口：required 写失败 → 致命（终止 + 异常携带账单，#103 语义不变）
    const failingStore = createMemoryTranscriptStore();
    failingStore.appendRound = async () => { throw new Error("transcript db down"); };
    await assert.rejects(
      runChat({
        prompt: "hello",
        session: "port-transcript",
        dir,
        notesDir: join(dir, "notes"),
        skillsDir: join(dir, "skills"),
        configPath: await writeEmptyMcpConfig(dir),
        provider: createFakeProvider([{ content: [{ type: "text", text: "done" }] }]),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        maxRounds: 1,
        idleTimeout: 0,
        toolOutput: () => {},
        _assemblyRoot: {
          archiveDir: join(dir, "outputs"),
          diagnostics: { error: (event) => events.push(event) },
          notesDir: join(dir, "notes"),
          notesStore: bareNotesStore,
          store: failingStore,
        },
      }),
      (error) => {
        assert.equal(Array.isArray(error.unpersisted), true);
        const entry = error.unpersisted.find((item) => item.port === "transcript");
        assert.ok(entry, "transcript 失败必须入账");
        assert.equal(entry.fatal, true);           // 致命档位
        assert.equal(typeof entry.operation, "string");
        assert.equal(typeof entry.error.name, "string");
        assert.equal(typeof entry.error.message, "string");
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

