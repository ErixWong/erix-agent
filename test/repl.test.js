import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  defaultSessionId,
  loadSession,
  parseCommand,
  parseReplArgs,
  runRepl,
  saveSession,
  sessionPath,
} from "../bin/repl.js";
import { createCliAssemblyRoot } from "../bin/assembly-root.js";
import { runChat } from "../bin/cli.js";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFileTranscriptStore, safeRunId } from "../src/store/file.js";
import { createFakeProvider } from "./helpers/fake-provider.js";
import { makeTmp } from "./helpers/tmp.js";

// issue #81：runRepl 的 notesDir 缺省解析真实 ~/.erix/notes（收尾 purge 会扫描甚至删除
// 真实笔记），MCP 配置缺省解析真实 ~/.erix/mcp.json（可能配了真实远端 server）。
// 每个用例注入 notesDir 与空 MCP 配置，彻底隔离真实 home。

/**
 * issue #498 S5：`bin/repl.js` 的 `runToolLoop` 选项按**规位**书写（数据 ⇒ `config.*`、宿主回调 ⇒
 * `capabilities.hooks.*`、交付物判据 ⇒ `capabilities.checks.deliverables`）。本读取器两个方向都断言：
 *   ① 规位必须真读到值——`undefined` 就红，否则「映射改错」会退化成两边都 `undefined` 的恒真格；
 *   ② 扁平位**不得**同时存在——同一个旋钮两个真相来源会让引擎记一条 `config_override_conflict`。
 *
 * @param {Record<string, any>} captured `loop` 收到的选项对象
 * @param {string} path 规位路径，例如 `config.run.resume`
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
async function writeEmptyMcpConfig(dir) {
  const configPath = join(dir, "mcp.json");
  await writeFile(configPath, JSON.stringify({ mcpServers: {} }), "utf8");
  return configPath;
}

// 任务 261126-51（#937）：`--compaction` 与 `config.compaction` 已随 #926 退役（折叠只走 LLM），
// `chat` 早就删了，repl 这一侧漏掉 ⇒ 成了「未公开但仍被接受」的入口。
// 这一格钉的是**两个入口同款**：未知旗标必须报 usage 错，且错误文案点名它。
test("#937 repl 不再接受 --compaction（与 chat 同款：未知旗标报 usage 错）", () => {
  assert.throws(
    () => parseReplArgs(["--compaction", "fold-llm"]),
    (error) => {
      assert.equal(error.name, "ReplUsageError");
      assert.match(error.message, /未知参数：--compaction/u, "错误文案必须点名这个旗标");
      return true;
    },
  );
  // 反向证：`--compact-budget` 是**仍然合法**的那个（预算，不是策略），别把两者混为一谈。
  assert.equal(parseReplArgs(["--compact-budget", "1024"]).compactBudget, 1024);
});

test("parseReplArgs uses the default session and directory", () => {
  assert.deepEqual(parseReplArgs([]), {
    session: defaultSessionId(process.cwd()),
    dir: join(homedir(), ".erix", "transcripts"),
    maxRounds: 32,
    idleTimeout: 0,
  });
});

test("defaultSessionId is stable, path-specific, and includes the basename", () => {
  const first = defaultSessionId("/tmp/workspace-one/project");
  const same = defaultSessionId("/tmp/workspace-one/project");
  const second = defaultSessionId("/tmp/workspace-two/project");

  assert.equal(first, same);
  assert.notEqual(first, second);
  assert.match(first, /^project-[a-f0-9]{8}$/);
});

test("parseReplArgs derives the default --dir from the injected home", () => {
  const home = join(tmpdir(), "erix-fake-home");
  const options = parseReplArgs([], "/tmp/project", home);
  assert.equal(options.dir, join(home, ".erix", "transcripts"));
  // 不传 home 时保持真实 homedir 默认（生产行为不变）
  assert.equal(parseReplArgs([]).dir, join(homedir(), ".erix", "transcripts"));
});

test("runRepl routes default session/transcripts dirs into the injected home", async () => {
  const home = await makeTmp("erix-repl-home-default-test-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  try {
    const session = defaultSessionId(process.cwd());
    const mcpConfigPath = await writeEmptyMcpConfig(home);
    const run = runRepl(
      ["--config", mcpConfigPath],
      {
        input,
        output,
        home,
        notesDir: join(home, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async () => ({
          finalText: "done",
          messages: [],
          rounds: 1,
          usage: { input_tokens: 0, output_tokens: 0 },
          compactionStats: [],
        }),
      },
    );
    input.end("hi\n/exit\n");
    await run;

    // 默认 sessionDir（会话存档）与默认 --dir（transcripts/outputs）都落在注入 home 下
    assert.ok(existsSync(join(home, ".erix", `${session}.json`)));
    assert.ok(existsSync(join(home, ".erix", "transcripts", "outputs", session)));
    // 不碰真实 ~/.erix：真实目录里不存在本会话的存档
    assert.equal(existsSync(join(homedir(), ".erix", `${session}.json`)), false);
  } finally {
    input.destroy();
    output.destroy();
    await rm(home, { recursive: true, force: true });
  }
});

test("parseReplArgs accepts session and directory overrides", () => {
  assert.deepEqual(parseReplArgs([
    "--session",
    "work",
    "--dir",
    "/tmp/erix-sessions",
    "--compact-budget",
    "1200",
    "--max-rounds",
    "3",
    "--idle-timeout",
    "5",
  ]), {
    session: "work",
    dir: "/tmp/erix-sessions",
    compactBudget: 1200,
    maxRounds: 3,
    idleTimeout: 5,
  });
  assert.equal(parseReplArgs(["--session", "work"], "/tmp/other").session, "work");
});

test("parseReplArgs accepts a tools allowlist", () => {
  assert.deepEqual(
    parseReplArgs(["--tools", "readFile,exec"]),
    {
      session: defaultSessionId(process.cwd()),
      dir: join(homedir(), ".erix", "transcripts"),
      maxRounds: 32,
      idleTimeout: 0,
      tools: "readFile,exec",
    },
  );
  assert.throws(
    () => parseReplArgs(["--tools"]),
    /--tools 缺少数值/,
  );
  assert.throws(
    () => parseReplArgs(["--tools", " "]),
    /--tools 不能为空/,
  );
});

// issue #391 R3 建了 repl 侧的交付物判据旗标；issue #1338 撤了 final guard ⇒「必须与 --final-guard
// 同用」这条同用要求随之退役（闸门已是引擎侧独立入口）。
test("parseReplArgs：--require-deliverable 默认关、单独给就生效（#391 R3 → #1338）", () => {
  assert.equal(parseReplArgs([], "/tmp/project").requireDeliverable, undefined, "默认必须关闭");
  assert.equal(
    parseReplArgs(["--require-deliverable"], "/tmp/project").requireDeliverable,
    true,
    "闸门不再住在 guard 里 ⇒ 单独给就解析成功（旧行为：usage error）",
  );
  assert.throws(
    () => parseReplArgs(["--require-deliverable", "--require-deliverable"], "/tmp/project"),
    /参数重复/u,
  );
  // `--final-guard` 本身也不再是已知旗标（未知参数直接报 usage error）。
  assert.throws(() => parseReplArgs(["--final-guard"], "/tmp/project"), /未知参数/u);
});

test("runRepl：--require-deliverable ⇒ loopOptions.deliverables 是默认判据（#391 R3 → #1338）", async () => {
  const home = await makeTmp("erix-repl-deliverable-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  let captured;
  try {
    const mcpConfigPath = await writeEmptyMcpConfig(home);
    const run = runRepl(["--session", "repl-deliverable", "--dir", home, "--require-deliverable", "--config", mcpConfigPath], {
      input,
      output,
      sessionDir: home,
      home,
      notesDir: join(home, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => ({}),
      loop: async (options) => {
        captured = options;
        return {
          finalText: "done",
          messages: [],
          rounds: 1,
          usage: { input_tokens: 0, output_tokens: 0 },
          compactionStats: [],
        };
      },
    });
    input.end("hi\n/exit\n");
    await run;
    // issue #1338：`capabilities.hooks.finalGuard` 已删（旧断言钉的是「guard 真的装上了」）。
    const replCriteria = canonicalLoopOption(captured, "capabilities.checks.deliverables");
    assert.ok(Array.isArray(replCriteria), "旗标开了却没把判据交给引擎（就是静默空转）");
    assert.deepEqual(replCriteria.map((entry) => entry.name), ["files_written_exist"]);
    assert.equal(typeof replCriteria[0].check, "function");
  } finally {
    input.destroy();
    output.destroy();
    await rm(home, { recursive: true, force: true });
  }
});

test("runRepl：未核验警告的判据是 verification.status，不是 termination.reason（issue #1338 第二轮）", async () => {
  const home = await makeTmp("erix-repl-unverified-warn-");
  const mcpConfigPath = await writeEmptyMcpConfig(home);

  /**
   * 跑一轮 repl（stub 掉 `loop`），回本轮屏幕上的全部文本。
   *
   * @param {string} session
   * @param {Record<string, any>|undefined} verification
   * @param {string} terminationReason
   * @returns {Promise<string>}
   */
  async function runTurn(session, verification, terminationReason) {
    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    output.setEncoding("utf8");
    let text = "";
    output.on("data", (chunk) => { text += chunk; });
    try {
      const run = runRepl(["--session", session, "--dir", home, "--config", mcpConfigPath], {
        input,
        output,
        sessionDir: home,
        home,
        notesDir: join(home, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async () => ({
          finalText: "done",
          messages: [],
          rounds: 1,
          usage: { input_tokens: 0, output_tokens: 0 },
          compactionStats: [],
          termination: { reason: terminationReason },
          ...(verification === undefined ? {} : { verification }),
        }),
      });
      input.end("hi\n/exit\n");
      await run;
    } finally {
      input.destroy();
      output.destroy();
    }
    return text;
  }

  try {
    // ① 非预算类停机（`end_turn` / `judge_done`）+ `verification.status === "unverified"`：
    //   `termination.reason` 保持原样（只有预算类停机才会被改写成 `deliverables_unverified`），
    //   旧判据在这里一声不吭 ⇒ 这就是本格要钉的形状。
    for (const reason of ["end_turn", "judge_done"]) {
      const warn = await runTurn(`unverified-${reason}`, {
        status: "unverified",
        reason: "deliverables_failed",
        metrics: { deliverables_checked: 1, deliverables_failed: 1 },
      }, reason);
      assert.match(warn, /交付物判据没过/u, `${reason} 收口且判据没过 ⇒ 必须当面警告`);
      assert.match(warn, /失败 1 条/u, "要说出失败的条数（与 bin/cli.js:1680-1686 同口径）");
      assert.match(warn, /不视为成功结果/u);
      assert.doesNotMatch(warn, /未核验的一次性值|核实归档/u,
        "guard / `findings` 时代的旧文案不许回来（`findings` 协议已删）");
      // repl 没有退出码承诺：警告只能靠文案，所以文案里得当面说清退 0 不是成功。
      assert.match(warn, /不置退出码/u);
    }

    // ② 反向证：预算类停机（reason 已被改写）与上面**同路**——判据换掉后不漏旧形状。
    const budget = await runTurn("budget", {
      status: "unverified",
      reason: "deliverables_failed",
      metrics: { deliverables_checked: 2, deliverables_failed: 2 },
    }, "deliverables_unverified");
    assert.match(budget, /失败 2 条/u);

    // ③ 判据过了 / 根本没声明判据 ⇒ 不许打这条警告。
    const verified = await runTurn("verified", {
      status: "verified",
      metrics: { deliverables_checked: 1, deliverables_failed: 0 },
    }, "end_turn");
    assert.doesNotMatch(verified, /交付物判据没过/u, "判据全过不许打警告");
    const skipped = await runTurn("skipped", { status: "skipped", reason: "no_checks" }, "end_turn");
    assert.doesNotMatch(skipped, /交付物判据没过/u, "skipped 不是 unverified，不许报同一句");
    const absent = await runTurn("absent", undefined, "end_turn");
    assert.doesNotMatch(absent, /交付物判据没过/u, "载荷里没有 verification 时不许报（也不能炸）");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("runRepl：没给 --require-deliverable ⇒ options 里连 deliverables 键都没有（#391 R3）", async () => {
  const home = await makeTmp("erix-repl-no-deliverable-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  let captured;
  try {
    const mcpConfigPath = await writeEmptyMcpConfig(home);
    const run = runRepl(["--session", "repl-no-deliverable", "--dir", home, "--config", mcpConfigPath], {
      input,
      output,
      sessionDir: home,
      home,
      notesDir: join(home, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => ({}),
      loop: async (options) => {
        captured = options;
        return {
          finalText: "done",
          messages: [],
          rounds: 1,
          usage: { input_tokens: 0, output_tokens: 0 },
          compactionStats: [],
        };
      },
    });
    input.end("hi\n/exit\n");
    await run;
    assert.equal("deliverables" in captured, false, "未声明判据时不许往 options 里塞这个键");
  } finally {
    input.destroy();
    output.destroy();
    await rm(home, { recursive: true, force: true });
  }
});

test("parseReplArgs rejects an invalid compact budget", () => {
  assert.throws(
    () => parseReplArgs(["--compact-budget", "-1"]),
    /--compact-budget 必须是大于等于 0 的整数/,
  );
});

test("parseReplArgs rejects an invalid max rounds value", () => {
  assert.throws(
    () => parseReplArgs(["--max-rounds", "0"]),
    /--max-rounds 必须是大于等于 1 的整数/,
  );
});

test("parseReplArgs rejects unknown parameters", () => {
  assert.throws(
    () => parseReplArgs(["--wat"]),
    /未知参数：--wat/,
  );
});

test("parseCommand recognizes help and exit commands", () => {
  assert.deepEqual(parseCommand("/help"), { command: "help", args: [] });
  assert.deepEqual(parseCommand("/exit"), { command: "exit", args: [] });
});

test("parseCommand recognizes model arguments and missing arguments", () => {
  assert.deepEqual(parseCommand("/model kimi-for-coding"), {
    command: "model",
    args: ["kimi-for-coding"],
  });
  assert.deepEqual(parseCommand("/model"), { command: "model", args: [] });
});

test("parseCommand marks unknown commands", () => {
  assert.deepEqual(parseCommand("/unknown arg"), {
    command: "unknown",
    name: "unknown",
    args: ["arg"],
  });
});

test("saveSession and loadSession round-trip messages", async () => {
  const parent = await makeTmp("erix-repl-test-");
  const dir = join(parent, "sessions");
  try {
    const messages = [
      { role: "user", content: [{ type: "text", text: "你好" }] },
      { role: "assistant", content: [{ type: "text", text: "你好！" }] },
    ];
    await saveSession(dir, "round-trip", messages);
    assert.equal(sessionPath(dir, "round-trip"), join(dir, "round-trip.json"));
    assert.deepEqual(await loadSession(dir, "round-trip"), messages);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(sessionPath(dir, "round-trip"))).mode & 0o777, 0o600);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("session paths map traversal IDs inside the session directory", async () => {
  const dir = await makeTmp("erix-repl-path-test-");
  const session = "../../erix-repl-path-target";
  try {
    assert.equal(sessionPath(dir, session), join(
      dir,
      `${safeRunId(session)}.json`,
    ));
    await saveSession(dir, session, [{ role: "user" }]);
    assert.deepEqual(await loadSession(dir, session), [{ role: "user" }]);
    assert.equal(sessionPath(dir, session).startsWith(`${dir}/`), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("saveSession replaces the archive atomically without leaving temporary files", async () => {
  const dir = await makeTmp("erix-repl-atomic-test-");
  try {
    await saveSession(dir, "atomic", [{ version: 1 }]);
    const path = sessionPath(dir, "atomic");
    const first = await stat(path);
    await saveSession(dir, "atomic", [{ version: 2 }]);
    const second = await stat(path);

    assert.notEqual(first.ino, second.ino);
    assert.deepEqual(await loadSession(dir, "atomic"), [{ version: 2 }]);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.endsWith(".tmp")),
      [],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadSession returns an empty array for a missing file", async () => {
  const dir = await makeTmp("erix-repl-test-");
  try {
    assert.deepEqual(await loadSession(dir, "missing"), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runRepl aborts the active loop on SIGINT and keeps readline open", async () => {
  const dir = await makeTmp("erix-repl-sigint-test-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  let abortedResolve;
  const aborted = new Promise((resolve) => {
    abortedResolve = resolve;
  });
  const provider = {
    protocol: "fake",
    model: "fake-model",
    async chatStream(request) {
      startedResolve(request.signal);
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          abortedResolve();
          reject(new Error("provider aborted"));
        }, { once: true });
      });
    },
  };

  try {
    const run = runRepl(
      ["--session", "repl-sigint", "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
      {
        input,
        output,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => provider,
      },
    );
    input.write("long task\n");
    const signal = await started;
    assert.equal(signal.aborted, false);
    process.emit("SIGINT");
    await aborted;
    assert.equal(signal.aborted, true);
    input.end("/exit\n");
    await run;
  } finally {
    input.destroy();
    output.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runRepl resumes from the transcript store without an engine-owned retrieval tool", async () => {
  const dir = await makeTmp("erix-repl-store-test-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "first response" }] },
    { content: [{ type: "text", text: "second response" }] },
  ]);
  try {
    const run = runRepl(
      ["--session", "repl-store", "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
      {
        input,
        output,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => provider,
      },
    );
    input.end("first\nsecond\n/exit\n");
    await run;

    assert.equal(provider.requests.length, 2);
    // ADR-015 4a：归档提示零路径、不提 ResourceStore
    const system = provider.requests[0].system?.content ?? provider.requests[0].system;
    assert.match(system, /大输出已由引擎全量归档/u);
    assert.doesNotMatch(system, new RegExp(`${dir}/outputs/repl-store`));
    assert.doesNotMatch(system, /ResourceStore/u);
    assert.doesNotMatch(system, /幂等/u);
    assert.ok(provider.requests[1].messages.some((message) => (
      message.role === "user"
      && message.content?.some((block) => block.text === "second")
    )));

    const records = await createFileTranscriptStore({ dir }).load("repl-store");
    // issue #404：另有一条 round 1 的恢复告示行（`…:control:resume-notice:<fp>`）。
    assert.deepEqual(records.map((record) => record.round), [0, 1, 1, 1, 2]);
    assert.ok(records.some((record) => record.dedupKey?.includes(":input:")));
  } finally {
    input.destroy();
    output.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runRepl injects archive status at fold time instead of into loop context", async () => {
  const dir = await makeTmp("erix-repl-recovery-hint-test-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  let captured;
  try {
    const run = runRepl(
      ["--session", "repl-recovery", "--dir", dir, "--compact-budget", "100", "--config", await writeEmptyMcpConfig(dir)],
      {
        input,
        output,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async (options) => {
          captured = options;
          return {
            finalText: "done",
            messages: [],
            rounds: 1,
            usage: { input_tokens: 0, output_tokens: 0 },
            compactionStats: [],
          };
        },
      },
    );
    input.end("capture\n/exit\n");
    await run;

    assert.ok(captured);
    // issue #498 S5：折叠回调归 `capabilities.hooks`（函数），数据侧 `config.folding.context` 只装数据。
    assert.equal(typeof canonicalLoopOption(captured, "capabilities.hooks.recoveryHint"), "function");
    assert.equal(
      captured.config.folding.context?.recoveryHint,
      undefined,
      "函数值不得留在配置面（config 子树必须过 JSON round-trip）",
    );
  } finally {
    input.destroy();
    output.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runRepl sends compaction and resumed-stub events through the shared run event handler", async () => {
  const dir = await makeTmp("erix-repl-event-handlers-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let stderr = "";
  errorOutput.on("data", (chunk) => { stderr += String(chunk); });
  try {
    const run = runRepl(
      [
        "--session", "repl-event-handlers",
        "--dir", dir,
        "--compact-budget", "100",
        "--config", await writeEmptyMcpConfig(dir),
      ],
      {
        input,
        output,
        errorOutput,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async (options) => {
          const onEvent = options.capabilities.hooks.onEvent;
          onEvent({
            type: "compaction",
            round: 2,
            compaction: {
              compacted: true,
              foldedRounds: 2,
              budgetUnreachable: "cannot_fit",
              tokensAfter: 240,
            },
          });
          onEvent({
            type: "resume_journal_skipped",
            reason: "mid_sequence_request_view_stub",
            resumed: true,
            round: 2,
            count: 1,
            toolUseIds: ["t1"],
          });
          onEvent({ type: "run_outcome", runId: "repl-event-handlers" });
          return {
            finalText: "done",
            messages: [],
            rounds: 1,
            usage: { input_tokens: 0, output_tokens: 0 },
            compactionStats: [],
          };
        },
      },
    );
    input.end("hello\n/exit\n");
    await run;

    assert.match(stderr, /cannot_fit/u, "the REPL must display the budget degradation reason");
    assert.match(stderr, /同时已折叠 2 轮/u, "the REPL must preserve the fold fact beside the degradation");
    assert.match(stderr, /本次恢复补了 1 条工具结果桩/u, "the REPL must display the resumed stub notice");
    assert.match(stderr, /t1/u);
  } finally {
    input.destroy();
    output.destroy();
    errorOutput.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI assembly root provides transcript and notes stores", async () => {
  const dir = await makeTmp("erix-assembly-root-test-");
  try {
    const root = createCliAssemblyRoot({
      dir,
      runId: "assembly-root",
      notesDir: join(dir, "notes"),
    });
    assert.equal(typeof root.store.appendRound, "function");
    assert.equal(typeof root.notesStore.read, "function");
    assert.equal(typeof root.diagnostics.error, "function");
    assert.equal(root.archiveDir, join(dir, "outputs", "assembly-root"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runRepl wires persistence diagnostics to stderr", async () => {
  const dir = await makeTmp("erix-repl-diagnostics-test-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let captured;
  try {
    const run = runRepl(
      ["--session", "repl-diagnostics", "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
      {
        input,
        output,
        errorOutput,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async (options) => {
          captured = options;
          return {
            finalText: "done",
            messages: [],
            rounds: 1,
            usage: { input_tokens: 0, output_tokens: 0 },
            compactionStats: [],
          };
        },
      },
    );
    input.end("diagnostics\n/exit\n");
    await run;

    captured.diagnostics.error({
      operation: "appendRound",
      phase: "checkpoint_before_tool",
      runId: "repl-diagnostics",
    });
    assert.match(String(errorOutput.read()), /Persistence error: appendRound during checkpoint_before_tool/);
  } finally {
    input.destroy();
    output.destroy();
    errorOutput.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runRepl reports a damaged MCP config instead of treating it as absent", async () => {
  const dir = await makeTmp("erix-repl-mcp-error-test-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const configPath = join(dir, "broken-mcp.json");
  try {
    await writeFile(configPath, "{ not json", "utf8");
    const run = runRepl(
      ["--config", configPath, "--session", "repl-mcp-error"],
      {
        input,
        output,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
      },
    );
    input.end("/mcp\n/exit\n");
    await run;
    assert.match(String(output.read()), /MCP 配置损坏/);
  } finally {
    input.destroy();
    output.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("runRepl preserves new input when resuming an aborted tool", async () => {
  const dir = await makeTmp("erix-repl-abort-test-");
  const session = "repl-abort";
  const store = createFileTranscriptStore({ dir });
  const controller = new AbortController();
  const firstProvider = createFakeProvider([
    {
      content: [{ type: "tool_use", id: "call-1", name: "work", input: {} }],
      stopReason: "tool_use",
    },
  ]);
  const resumeProvider = createFakeProvider([
    { content: [{ type: "text", text: "resumed" }] },
  ]);
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();

  try {
    await assert.rejects(
      runDirect({
        provider: firstProvider,
        initialUserMessage: "user-one",
        executeTool: () => {
          controller.abort();
          return "not reached";
        },
        completion: false,
        store,
        runId: session,
        signal: controller.signal,
      }),
      /aborted|abort/i,
    );

    const run = runRepl(
      ["--session", session, "--dir", dir, "--config", await writeEmptyMcpConfig(dir)],
      {
        input,
        output,
        sessionDir: dir,
        home: dir,
        notesDir: join(dir, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => resumeProvider,
      },
    );
    input.end("user-two\n/exit\n");
    await run;

    assert.ok(resumeProvider.requests[0].messages.some((message) => (
      message.role === "user"
      && message.content?.some((block) => block.text === "user-two")
    )));
    // 账本形状：种子行(0) · 本轮崩溃时已入账的 assistant 行 · 宿主那条追问 · 补跑轮行 · 终稿轮行。
    // 工单 261021 写侧之后两个变化（都不是丢行、也不是重复行，行数与改造前相同）：
    //   1. `msg:1:0`（崩溃轮的 assistant 正文）已单独成行 ⇒ `appendUserTurn` 派生的 round =
    //      账本里的最大轮号（它定死的口径），从改造前的 0 变成崩溃轮的 1；
    //   2. 那行随后被 `…:round:1:resume` 载体行折进去（读侧不再单独暴露）。
    // ⇒ 逐轮号序列从 `[0, 0, 1, 2]` 变成 `[0, 1, 1, 2]`，仍是 4 行且一行不多一行不少。
    // issue #404 之后是 5 行：多出的那条 round 1 是**恢复告示**（`…:control:resume-notice:<fp>`，
    // 与 judge-nudge / forced-final 同一个先例），不是多出来的一轮、也不是重复行。
    // issue #765 之后是 6 行：崩溃轮的 `assistant[tool_use call-1]` 在 REPL 预写「user-two」之前就被
    // **结清行**（`…:settle:1:call-1`，一条 `user[tool_result]` + `is_error`）接上 ⇒ 多出的仍是 round 1 那一条。
    // 不结清的话本单现场正好是砖化形状：那条 tool_use 永远没结果，`validateMessages` 在出网前就报
    // `assistant tool_use has no immediately following user tool_result`（本用例上面那句「user-two 必须出现在
    // 请求里」会先红，但红的是 0 次请求而不是某个形状 ⇒ 这里把行数与结清行的身份一起钉住）。
    // issue #1237 之后是 5 行：崩溃轮的 `msg:1:0` 与 #765 的结清行都是「结果/正文全落、轮记录未写」
    // 的孤儿消息行，续跑现在会补写空载体 `repl-abort:engine:round:1:resume`，折叠把那两行吸进载体
    // ⇒ round 1 的可见行从 4 变 3（正文一条不少，载体逐字带着；旧预期钉的正是永不折叠的坏形状）。
    // 结清行的身份改在**原始行**上钉（折叠视图里它已并进载体）。
    const ledger = await store.load(session);
    assert.deepEqual(ledger.map((record) => record.round), [0, 1, 1, 1, 2]);
    assert.deepEqual((await store.loadRawRows(session)).filter((record) => typeof record?.dedupKey === "string"
      && record.dedupKey.includes(":settle:"))
      .map((record) => `${record.dedupKey}:${String(record.seq)}`), ["repl-abort:settle:1:call-1:1"],
      "结清行恰那一条（带现取的 seq=1），在原始账本里；折叠后它被 #1237 补写的载体吸收");
  } finally {
    input.destroy();
    output.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

test("chat artifacts resume in REPL and pass the final guard", async () => {
  const dir = await makeTmp("erix-assembly-e2e-test-");
  const notesDir = join(dir, "notes");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  const chatProvider = createFakeProvider([
    {
      content: [{
        type: "tool_use",
        id: "e2e-capture",
        name: "exec",
        input: { command: "printf 'nonce=e2e-value\\n'; : \"$RANDOM\"" },
      }],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "nonce=e2e-value" }] },
  ]);
  const replProvider = createFakeProvider([
    {
      content: [{
        type: "text",
        text: JSON.stringify({
          done: true,
          summary: "done",
          output: "nonce=e2e-value",
          findings: { nonce: "e2e-value" },
        }),
      }],
    },
  ]);
  try {
    const chatResult = await runChat({
      prompt: "capture a value",
      session: "assembly-e2e",
      dir,
      notesDir,
      skillsDir: join(dir, "skills"),
      configPath: await writeEmptyMcpConfig(dir),
      provider: chatProvider,
      config: { model: "fake-model", maxOutputTokens: 1000 },
      maxRounds: 2,
      idleTimeout: 0,
      toolOutput: () => {},
    });
    assert.equal(chatResult.verification.status, "skipped");

    const run = runRepl(
      ["--session", "assembly-e2e", "--dir", dir, "--config", join(dir, "mcp.json")],
      {
        input,
        output,
        sessionDir: dir,
        home: dir,
        notesDir,
        config: { model: "fake-model", maxOutputTokens: 1000 },
        maxRounds: 3,
        providerFactory: () => replProvider,
      },
    );
    input.end("resume\n/exit\n");
    await run;

    const outputText = String(output.read());
    // issue #1338：没声明交付物判据 ⇒ 闸门根本没跑 ⇒ 那一行是 `guard=off`（旧的
    // `guard={verified:1` 靠 guard accept 盖章，盖章这件事已不存在）。
    // 本格真正的证据面是下面两条：续跑的 artifact 内容真的进了 repl 的请求。
    assert.match(outputText, /guard=off/u);
    assert.ok(replProvider.requests[0].messages.some((message) => (
      JSON.stringify(message).includes("nonce=e2e-value")
    )));
    const system = replProvider.requests[0].system?.content ?? replProvider.requests[0].system;
    assert.doesNotMatch(system, new RegExp(`${dir}/outputs/assembly-e2e`));
  } finally {
    input.destroy();
    output.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});

// #898-2：`--compaction` CLI 旗标已删（折叠必须由 LLM 做、不再有可选机械策略名可选），
// 原 `parseReplArgs accepts --compaction ...`（钉 parseReplArgs 对 --compaction 的解析/校验）
// 已随之删除——它钉的是被删掉的入口。

// ---------------------------------------------------------------------------
// issue #326（wo-D）：`已恢复会话 X（N 条消息）` 这个 N 以前是
// `storedRecords.flatMap(record => record.messages ?? [])` 的长度——#326 之后账本里多了
// 三类引擎事实行与带 `meta.source === "judge-control"` 的控制文本，那个数开始**虚高**
// （改造前实测：真跑一份 fold + TTL + forced-final 的 transcript，报 9 条，正文其实只有 8 条）。// 现在 N 必须是「正文消息数」，被隐藏的引擎提示单独说明；`messages` 缺失/空数组不得崩。
// ---------------------------------------------------------------------------

async function runRestoreLine({ tag, session, rows }) {
  const { writeTranscript } = await import("./helpers/engine-fact-rows.js");
  const home = await makeTmp(`erix-repl-${tag}-`);
  try {
    const transcriptsDir = join(home, "transcripts");
    await mkdir(transcriptsDir, { recursive: true });
    await writeTranscript(join(transcriptsDir, `${session}.jsonl`), rows);
    const mcpConfigPath = await writeEmptyMcpConfig(home);
    const input = new PassThrough();
    input.isTTY = true;
    const output = new PassThrough();
    let rendered = "";
    output.on("data", (chunk) => { rendered += String(chunk); });
    const run = runRepl(["--session", session, "--dir", transcriptsDir, "--config", mcpConfigPath], {
      input,
      output,
      home,
      notesDir: join(home, "notes"),
      config: { model: "fake-model", maxOutputTokens: 1000 },
      providerFactory: () => ({}),
      loop: async () => ({
        finalText: "done",
        messages: [],
        rounds: 1,
        usage: { input_tokens: 0, output_tokens: 0 },
        compactionStats: [],
      }),
    });
    input.end("/exit\n");
    await run;
    return rendered;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("#326-D 恢复行的消息数不含引擎事实行与自说自话（改造前实测 9 vs 8）", async () => {
  const { mixedFactRows } = await import("./helpers/engine-fact-rows.js");
  const session = "wo-d-repl-facts";
  const rows = mixedFactRows(session);
  const flat = rows.flatMap((row) => row.messages ?? []).length;
  const rendered = await runRestoreLine({ tag: "wo-d-facts", session, rows });

  const line = rendered.split("\n").find((row) => row.includes("已恢复会话"));
  assert.ok(line !== undefined, `没有恢复行：${JSON.stringify(rendered)}`);
  // 夹具：8 条展平消息，其中 2 条是引擎自写的控制文本 ⇒ 正文 6 条
  assert.equal(flat, 8, "夹具的展平消息数变了，下面的判据要跟着重测");
  assert.match(line, /（6 条消息/u, `改造前这里报的是展平数 8：${JSON.stringify(line)}`);
  assert.doesNotMatch(line, /（8 条消息/u);
  assert.match(line, /2 条引擎提示/u, "被隐藏的引擎提示要单独说明，不能静默吞掉");
});

test("#326-D 只有事实行的账本：恢复行报 0 条正文而不崩", async () => {
  const { controlRow, foldRow, ttlRow } = await import("./helpers/engine-fact-rows.js");
  const session = "wo-d-repl-onlyfacts";
  const rendered = await runRestoreLine({
    tag: "wo-d-repl-only",
    session,
    rows: [
      foldRow(session, 2),
      ttlRow(session, 2),
      { round: 3, roundKey: `${session}:round:3` }, // 老行：连 messages 字段都没有
      controlRow(session, 3, "extend"),
    ],
  });
  const line = rendered.split("\n").find((row) => row.includes("已恢复会话"));
  assert.ok(line !== undefined, `没有恢复行：${JSON.stringify(rendered)}`);
  assert.match(line, /（0 条消息/u);
  assert.match(line, /1 条引擎提示/u);
});

// issue #391 R2/R3：repl 侧的命名交付物判据（与 chat 逐字同口径：裸用 = 布尔，带值 = 命名清单）。
test("parseReplArgs：--require-deliverable 带值 = 命名路径（可重复，空格与 = 都收，坏值逐格报错）", () => {
  const parse = (args) => parseReplArgs(args, "/tmp/project", "/tmp/home");
  assert.deepEqual(parse(["--require-deliverable", "report.md"]).deliverablePaths, ["report.md"]);
  assert.deepEqual(parse(["--require-deliverable=report.md"]).deliverablePaths, ["report.md"]);
  assert.deepEqual(
    parse(["--require-deliverable=a.md", "--require-deliverable", "b.md"]).deliverablePaths,
    ["a.md", "b.md"],
  );
  // 裸用仍是现语义（布尔判据），不顺手造出 deliverablePaths
  const bare = parse(["--require-deliverable"]);
  assert.equal(bare.requireDeliverable, true);
  assert.equal(bare.deliverablePaths, undefined);
  const code = (args) => {
    try {
      parse(args);
      return "no-throw";
    } catch (error) {
      return error.message;
    }
  };
  assert.match(code(["--require-deliverable="]), /必须是路径/u);
  assert.match(code(["--require-deliverable=a.md", "--require-deliverable=a.md"]), /路径重复/u);
  assert.match(
    code(Array.from({ length: 21 }, (_, index) => `--require-deliverable=f${index}.md`)),
    /最多 20 条/u,
  );
  // issue #1338：命名路径不再需要与 `--final-guard` 同用 ⇒ 单独给必须解析成功。
  assert.deepEqual(
    parseReplArgs(["--require-deliverable", "report.md"], "/tmp/project", "/tmp/home").deliverablePaths,
    ["report.md"],
  );
});

test("runRepl：--require-deliverable <path> ⇒ 命名判据交给引擎（name = 声明路径）", async () => {
  const home = await makeTmp("erix-repl-named-deliverable-");
  const input = new PassThrough();
  input.isTTY = true;
  const output = new PassThrough();
  let captured;
  try {
    const mcpConfigPath = await writeEmptyMcpConfig(home);
    const run = runRepl(
      ["--session", "repl-named", "--dir", home, "--require-deliverable", "report.md", "--config", mcpConfigPath],
      {
        input,
        output,
        sessionDir: home,
        home,
        notesDir: join(home, "notes"),
        config: { model: "fake-model", maxOutputTokens: 1000 },
        providerFactory: () => ({}),
        loop: async (options) => {
          captured = options;
          return {
            finalText: "done",
            messages: [],
            rounds: 1,
            usage: { input_tokens: 0, output_tokens: 0 },
            compactionStats: [],
          };
        },
      },
    );
    input.end("hi\n/exit\n");
    await run;
    assert.deepEqual(
      canonicalLoopOption(captured, "capabilities.checks.deliverables").map((entry) => entry.name),
      ["report.md"],
    );
    // repl 没有 --cwd：判据拿到的 cwd 就是进程工作目录（工具与 session 派生也用这一个）
    assert.equal(canonicalLoopOption(captured, "config.run.cwd"), process.cwd());
  } finally {
    input.destroy();
    output.destroy();
    await rm(home, { recursive: true, force: true });
  }
});
