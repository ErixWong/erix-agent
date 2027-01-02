import { existsSync } from "node:fs";
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
  appendUserTurn,
  cancelUserTurn,
  createBuiltinNotesTools,
  createBuiltinRecallTools,
  createOpenAIProvider,
  createRecallAskTool,
  resolveNotesDir,
  runToolLoop,
} from "../src/index.js";
import { createCliAssemblyRoot } from "./assembly-root.js";
// issue #433 T0：idle 看门狗只有 bin/idle.js 一份实现（此前本文件与 bin/cli.js 各有一份逐字同构的
// createIdleTimeout）。`DEFAULT_IDLE_TIMEOUT_SECONDS` 这个名字保留，真值来自共享模块。
import {
  DEFAULT_REPL_IDLE_TIMEOUT_SECONDS as DEFAULT_IDLE_TIMEOUT_SECONDS,
  createIdleTimeout,
  idleTimeoutFailure,
  withToolHeartbeat,
} from "./idle.js";
import {
  eventsPath,
  foldsPath,
  messagesPath,
  recoveryRowsPath,
  safeRunId,
  transcriptPath,
} from "../src/store/file.js";
import {
  buildCompactionContext,
  loadCliConfig,
  resolveCompactionBudget,
  splitCompactionContext,
} from "./config.js";
// issue #441：与 `bin/cli.js` **同一份**取值口径（静默相位截止按 `--idle-timeout` 派生）。
import { resolveProviderPhaseTimeouts } from "./provider-timeouts.js";
import { createRunEventHandlers } from "./run-event-handlers.js";
// issue #798：`reasoning_effort` 的 CLI 面（与 `bin/cli.js` 共用同一套裁决与统计器）。
import {
  cliReasoningOverride,
  createReasoningEffortStats,
  reasoningStatsSuffix,
  resolveReasoningEffort,
  withCliReasoningEffort,
} from "./reasoning-effort.js";
import {
  buildCaptureRecoveryHint,
  buildCaptureStub,
  createContentDeliverableChecks,
  createDeliverableChecks,
  createFinalGuard,
  createNamedDeliverableChecks,
  DELIVERABLES_LIMIT,
  normalizeDeliverablePaths,
} from "./final-guard.js";
import {
  closeAllMcpServers,
  createMcpScenes,
} from "./mcp.js";
import {
  conversationMessages,
  messagesOfRecords,
  sessionScanPrefix,
} from "./session-scan.js";
import { buildSkillTools, warnBuiltinToolConflicts } from "./skills.js";
import {
  createCliDelegation,
  DEFAULT_DELEGATE_MAX_CHILDREN,
  DEFAULT_DELEGATE_TIMEOUT_MS,
  isProcessAlive,
  resolveDelegationDir,
} from "./delegation.js";
import {
  assembleCliScenes,
  collectAssembledToolDefinitions,
  createCliExecuteTool,
  createCliTools,
  filterToolsByAllowlist,
  formatToolSurfaceError,
  purgeInactiveNoteScopes,
  resolveExecCeiling,
  warnLazyLoadDisabled,
  wrapExecuteTool,
} from "./tools.js";
// issue #716：系统提示装配（含项目约定注入）与 `erix chat` 共用同一条路——两条边不再各抄一份。
// 唯一差别是 `planDirective`：chat 末尾那句「每轮先声明计划」repl 没有（0.31.0 的现状）。
import { buildCliSystemPrompt, noteToolSurface } from "./system-prompt.js";
// issue #1097（M2）：目录段渲染（与 chat 同源）。
import { renderSceneCatalog } from "../src/tools/scene-catalog.js";
import { formatGuardMetrics } from "./guard-metrics.js";

const DEFAULT_MAX_ROUNDS = 32;
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";
const NON_TTY_MESSAGE =
  'repl 需要交互式终端，单次对话请用：erix chat "<prompt>"';

const REPL_HELP_TEXT = `REPL 用法：
  erix repl [--config <path>] [--skills-dir <path>] [--session <id>] [--dir <path>] [--compact-budget <tokens>] [--max-rounds <n>] [--idle-timeout <seconds>] [--final-guard|--no-final-guard] [--require-deliverable [<path>]] [--require-deliverable-content] [--delegate] [--delegate-max-children <n>] [--delegate-timeout-ms <n>] [--tools <逗号分隔工具名>] [--no-agents]
  --session <id>        会话 ID（默认按工作目录自动派生）。repl 里它是**命名**：新名字直接开新会话；
                      注意 chat 的 --session 是续跑入口，id 不存在会报错（issue #168）
  --dir <path>          Transcript 存档目录（默认：~/.erix/transcripts）
                        run 作用域笔记按 session 隔离；相同 --session 会共享笔记，
                        --dir 只影响 transcript，不改变笔记作用域
  --max-rounds <n>      工具循环最大轮数（默认：16）
  --idle-timeout <秒>   无进展自动中止（默认：0=不启用）
  --final-guard         开启终稿 provenance 核验（默认关闭）
  --no-final-guard      兼容别名（默认已关闭，no-op）
  --require-deliverable [<path>]  交付物机器判据（默认关闭，**必须与 --final-guard 同用**）。
                      裸用：本会话用写工具**声明过的**每个路径收尾时都必须真的在盘上（读 fileWrites
                      原始路径）——模型什么都不声明时集合为空 ⇒ 判据恒真，它判的是「没撒谎」。
                      带值（可重复）：**这次必须交付这些文件**，每条一个判据，相对路径按会话工作目录
                      （进程目录）解析。两种写法都收：--require-deliverable report.md 与
                      --require-deliverable=report.md；值可选，裸用时别让后面紧跟非旗标 token。
                      判据没过 ⇒ 终局 unverified:deliverables_failed。条数合计 ≤ 20，路径不许重复。
                      没有 guard 就没有闸门 ⇒ 单独给报用法错误（issue #391 R2）
  --require-deliverable-content  **内容判据**（默认关闭，issue #435）：声明过的每个写路径收尾时必须
                      非空、且整份不等于占位符（TBD / TODO / FIXME / <placeholder>，忽略 markdown
                      装饰与句末标点）。它不声称「内容对不对」；含但不等于占位符必须通过。
                      同样必须与 --final-guard 同用，判据合计 ≤ 20 条
  --tools <名1,名2>     工具白名单：只保留列表内的工具（内置+skill+MCP+回忆）；未知名字警告并忽略，过滤后为空则报错
                      回忆工具名：recall_read、recall_ask
  --delegate            注册 delegate 工具（派生一个同进程子 run；**默认关闭**，issue #617）。
                      子 run 的工具集**不含 delegate**（v1 不递归派生），也不含父的 MCP 工具场景 / scene_tools，
                      但**挂 recall_read / recall_ask**（子 run 有自己的 runId 与账本，issue #1194），
                      transcript 落在名册目录下
                      （不追加进父会话文件）；名册目录缺省 ~/.erix/delegation/
  --delegate-max-children <n>  并发子 run 配额（默认：2）
  --delegate-timeout-ms <n>  单个子 run 的时间预算毫秒（默认：600000）

命令：
  /help                 显示此帮助
  /skills               显示当前技能
  /mcp                  显示 MCP server 状态
  /exit, /quit          保存并退出
  /clear                清屏（保留上下文）
  /reset                清空上下文并删除会话存档
  /tokens               显示累计 input/output tokens
  /model <name>         切换当前模型

环境变量：
  LLM_KIT_ENDPOINT      OpenAI 兼容 API 地址（必填）
  LLM_KIT_API_KEY       API 密钥（必填）
  LLM_KIT_MODEL         初始模型名称（必填，除非配置文件或 ERIX_DEFAULT_MODEL 已提供）
  ERIX_DEFAULT_MODEL    无配置模型时使用的显式默认模型（可选）
  ERIX_EXEC_TIMEOUT_MS  exec 前台命令超时毫秒数（默认：120000）
  ERIX_FINAL_GUARD=1   开启终稿 provenance 核验
  ERIX_NO_NOTES=1       不装配 notes 工厂（note_* 工具不再可用）
  ERIX_NO_TODO=1        彻底关闭 todo（内置 todo_* 四工具不注册、系统提示不含 todo、用户级 todo skill 一并排除）
  ERIX_DELEGATION_DIR   派生名册目录（默认：~/.erix/delegation/）；子 run 的 transcript 也在它下面

配置文件：
  默认读取 $XDG_CONFIG_HOME/erix/config.json 或 ~/.erix/config.json，可用 --config <path> 指定；环境变量优先于配置文件。
  MCP 配置默认读取当前目录 .mcp.json 或 ~/.erix/mcp.json。
  slots.default.maxOutputTokens 可设置输出 token 上限（默认：16384）。
  slots.default.contextWindowTokens 可启用自动压缩（超预算自动折叠早期轮次）；--compact-budget <值> 可覆盖自动预算。`;

class ReplUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReplUsageError";
    this.showHelp = true;
  }
}

function usageError(message) {
  throw new ReplUsageError(message);
}

function parseIntegerOption(name, rawValue, minimum) {
  if (!/^\d+$/.test(rawValue)) {
    usageError(`${name} 必须是大于等于 ${minimum} 的整数`);
  }

  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value < minimum) {
    usageError(`${name} 必须是大于等于 ${minimum} 的整数`);
  }
  return value;
}

function optionValue(args, index, option) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    usageError(`${option} 缺少数值`);
  }
  return value;
}

// issue #168 T2：目录哈希式只有 bin/session-scan.js 一份实现——`-c` 的「按本目录」语义
// 直接依赖它（`src/index.js` 未因此新增任何导出，库的公共导出面一字未动）。
// `src/tools/notes.js` 的 currentScopeRef 仍是同式的第二份（库层不能反向 import bin/），
// 由 test/session-scan.test.js 的哈希契约用例钉住两者一致。
export function defaultSessionId(cwd, { unique = false } = {}) {
  const stableId = sessionScanPrefix(cwd);
  return unique ? `${stableId}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}` : stableId;
}

// home 参与默认 --dir 计算：注入 io.home 的测试/调用方不会误写真实 ~/.erix。
export function parseReplArgs(argv, cwd = process.cwd(), home = homedir()) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { showHelp: true };
  }

  const options = {
    session: defaultSessionId(cwd),
    dir: join(home, ".erix", "transcripts"),
    maxRounds: DEFAULT_MAX_ROUNDS,
    idleTimeout: DEFAULT_IDLE_TIMEOUT_SECONDS,
  };
  const seenOptions = new Set();

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (
      argument === "--session"
      || argument === "--dir"
      || argument === "--config"
      || argument === "--skills-dir"
      || argument === "--compact-budget"
      || argument === "--max-rounds"
      || argument === "--idle-timeout"
      || argument === "--tools"
      // issue #798：思考强度（旗标最优先，与 `--model` 的「env 压过旗标」故意不同）。
      || argument === "--effort"
      || argument === "--delegate-max-children"
      || argument === "--delegate-timeout-ms"
    ) {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);

      const rawValue = optionValue(args, index, argument);
      index += 1;
      if (argument === "--session") {
        if (rawValue.trim() === "") usageError("--session 不能为空");
        options.session = rawValue;
      } else if (argument === "--dir") {
        if (rawValue.trim() === "") usageError("--dir 不能为空");
        options.dir = rawValue;
      } else if (argument === "--config") {
        if (rawValue.trim() === "") usageError("--config 不能为空");
        options.configPath = rawValue;
      } else if (argument === "--skills-dir") {
        if (rawValue.trim() === "") usageError("--skills-dir 不能为空");
        options.skillsDir = rawValue;
      } else if (argument === "--compact-budget") {
        options.compactBudget = parseIntegerOption(argument, rawValue, 0);
      } else if (argument === "--max-rounds") {
        options.maxRounds = parseIntegerOption(argument, rawValue, 1);
      } else if (argument === "--tools") {
        if (rawValue.trim() === "") usageError("--tools 不能为空");
        options.tools = rawValue;
      } else if (argument === "--effort") {
        // issue #798：不校验值域（#788 parked）；空串 = 未提供（不是 usage error）。
        options.effort = rawValue;
      } else if (argument === "--delegate-max-children") {
        options.delegateMaxChildren = parseIntegerOption(argument, rawValue, 1);
      } else if (argument === "--delegate-timeout-ms") {
        options.delegateTimeoutMs = parseIntegerOption(argument, rawValue, 1);
      } else {
        options.idleTimeout = parseIntegerOption(argument, rawValue, 0);
      }
      continue;
    }
    if (argument === "--final-guard" || argument === "--no-final-guard") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.finalGuard = argument === "--final-guard";
      continue;
    }
    // issue #716：项目约定（`<cwd>/AGENTS.md`）注入**默认开**，与 chat 同一个旗标、同一个缺省。
    if (argument === "--no-agents") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.noAgents = true;
      continue;
    }
    // issue #617 P2：与 chat 同一个旗标、同一个缺省（**默认关**）。
    if (argument === "--delegate") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.delegate = true;
      continue;
    }
    // issue #391 R2/R3：与 chat **逐字同口径**的交付物判据——裸用 = `createDeliverableChecks()`
    // （「你说过要写的东西还在盘上吗」），带值（可重复）= `createNamedDeliverableChecks(paths)`
    // （「这次必须交付的这些文件在盘上吗」）。两种写法都收（空格 / `=`），与 chat 同一份校验器。
    // issue #435：内容判据（布尔）。⚠ 必须排在 `--require-deliverable` 那一支**之前**：
    // `--require-deliverable-content` 也满足 `startsWith("--require-deliverable")`。
    if (argument === "--require-deliverable-content") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.requireDeliverableContent = true;
      continue;
    }
    if (argument === "--require-deliverable" || argument.startsWith("--require-deliverable=")) {
      let rawValue;
      if (argument.startsWith("--require-deliverable=")) {
        rawValue = argument.slice("--require-deliverable=".length);
        if (rawValue.trim() === "") {
          usageError("--require-deliverable= 后面必须是路径（裸用请直接写 --require-deliverable）");
        }
      } else {
        const next = args[index + 1];
        if (next !== undefined && !next.startsWith("-")) {
          rawValue = next;
          index += 1;
        }
      }
      if (rawValue === undefined) {
        if (seenOptions.has(argument)) {
          usageError(`参数重复：${argument}`);
        }
        seenOptions.add(argument);
        options.requireDeliverable = true;
      } else {
        try {
          options.deliverablePaths = normalizeDeliverablePaths([...(options.deliverablePaths ?? []), rawValue]);
        } catch (error) {
          usageError(`--require-deliverable：${error?.message ?? String(error)}`);
        }
      }
      continue;
    }

    usageError(`未知参数：${argument}`);
  }

  // issue #391 R2/R3：与 chat **逐字同口径**——闸门跑在 guard 之内，没有 guard 就没有闸门，
  // 单独给 `--require-deliverable` 是静默空转，所以显式失败（不是自动装一个天真 guard：
  // 那会把「不带 --final-guard 的 repl 会话」的既有承诺面改掉）。
  if (
    (options.requireDeliverable === true
      || options.requireDeliverableContent === true
      || (options.deliverablePaths?.length ?? 0) > 0)
    && options.finalGuard !== true
    && process.env.ERIX_FINAL_GUARD?.trim() !== "1"
  ) {
    usageError(
      "--require-deliverable 必须与 --final-guard 同用（或设 ERIX_FINAL_GUARD=1）："
      + "交付物判据是拦 guard accept 的**闸门**，引擎只在 guard 存在时才核它；单独用等于什么都不核",
    );
  }
  // issue #391 R2：条数上限是**合计**的（布尔那条也占一个 `deliverables` 槽位），与 chat 同口径。
  const declaredCriteria = (options.requireDeliverable === true ? 1 : 0)
    + (options.requireDeliverableContent === true ? 1 : 0)
    + (options.deliverablePaths?.length ?? 0);
  if (declaredCriteria > DELIVERABLES_LIMIT) {
    usageError(
      `--require-deliverable 的判据合计最多 ${DELIVERABLES_LIMIT} 条（引擎 DELIVERABLES_LIMIT）：`
      + `裸用 ${options.requireDeliverable === true ? 1 : 0} 条`
      + ` + 内容 ${options.requireDeliverableContent === true ? 1 : 0} 条`
      + ` + 命名路径 ${options.deliverablePaths?.length ?? 0} 条`,
    );
  }

  return options;
}

export function parseCommand(line) {
  const text = String(line ?? "");
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return { command: null, args: [], text };
  }

  const tokens = trimmed.slice(1).split(/\s+/);
  const name = tokens.shift()?.toLowerCase() ?? "";
  const args = tokens;
  if (name === "help" || name === "skills" || name === "clear" || name === "reset" || name === "tokens" || name === "mcp") {
    return { command: name, args };
  }
  if (name === "exit" || name === "quit") {
    return { command: "exit", args };
  }
  if (name === "model") {
    return { command: "model", args };
  }
  return { command: "unknown", name, args };
}

export function sessionPath(dir, session) {
  // Map unsafe user-controlled IDs instead of rejecting them, preserving
  // arbitrary session IDs without allowing path components to escape dir.
  return join(String(dir), `${safeRunId(session)}.json`);
}

export async function loadSession(dir, session) {
  const path = sessionPath(dir, session);
  try {
    const content = await readFile(path, "utf8");
    const messages = JSON.parse(content);
    if (!Array.isArray(messages)) {
      throw new TypeError(`会话存档格式无效：${path}`);
    }
    return messages;
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

export async function saveSession(dir, session, messages) {
  if (!Array.isArray(messages)) {
    throw new TypeError("messages 必须是数组");
  }
  const path = sessionPath(dir, session);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(
      temporary,
      `${JSON.stringify(messages)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rename(temporary, path);
  } catch (error) {
    try {
      await unlink(temporary);
    } catch (cleanupError) {
      if (cleanupError?.code !== "ENOENT") error.cause = cleanupError;
    }
    throw error;
  }
}

function writeLine(output, text = "") {
  output.write(`${text}\n`);
}

function printError(output, error) {
  writeLine(output, `${RED}错误：${error?.message ?? String(error)}${RESET}`);
}

async function deleteSession(dir, session) {
  try {
    await unlink(sessionPath(dir, session));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function deleteTranscript(dir, session) {
  // #838：`run snapshot` 已彻底退役（引擎不再写 `<runId>.snapshot.json` /
  // `.checkpoint.json`），删除时不再枚举这两个后缀；`.state.json` 仍在写，保留。
  // issue #1301：原先只删 `.jsonl` 与 `.state.json` 两份，**侧车留在盘上**——
  // `<id>.messages.jsonl` / `.events.jsonl` / `.folds.jsonl` / `.recovery.jsonl` 仍被
  // `store.load()` 读到 ⇒ `/reset` 之后下一轮据此设 `resume=true`，旧记录复活。
  // 修法：删该 sessionId 的**全部通道文件**；后缀不手抄，直接用 `src/store/file.js`
  // 导出的路径算子（它们内部各自走 `safeRunId` ⇒ 这里传原始 session）。
  const paths = [
    transcriptPath(dir, session),
    messagesPath(dir, session),
    eventsPath(dir, session),
    foldsPath(dir, session),
    recoveryRowsPath(dir, session),
    `${join(String(dir), safeRunId(session))}.state.json`,
  ];
  for (const path of paths) {
    try {
      await unlink(path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

function clearReadlineLine(rl) {
  rl.write(null, { ctrl: true, name: "a" });
  rl.write(null, { ctrl: true, name: "k" });
}

function clearScreen(output) {
  if (output === process.stdout) {
    console.clear();
  } else {
    output.write("\x1b[2J\x1b[0f");
  }
}

// issue #1060（M3）：原先此处的 dispatch 函数已删——repl 的工具执行分发改走 `assembleToolSurface`
//（与 chat 同一个装配器）；「未知工具」的抛口径由 `createCliExecuteTool(surface)` 保留（见 runRepl）。

/**
 * repl 侧「构造 idle 失败」的那一步——issue #440 评审必修 2 的**观测缝**。
 *
 * 为什么需要它：`runRepl` 的轮级 catch 把 idle 错误变成**一行文案**
 * （`writeLine(output, error.message)`）就结束，错误**不外抛**，所以「repl 这一侧到底有没有
 * 保留引擎的四件载荷（`termination` / `usage` / `rounds` / `finalText`）」在运行期无法从外部观测。
 * 评审实测过这条缝隙的两侧：把第二个实参丢掉（`idleTimeoutFailure(options.idleTimeout)`）时
 * 全部用例照样绿，构造之后 `Object.assign(failure, {termination: undefined, …})` 也照样绿。
 *
 * 于是把这一步提成一个**能被测试直接调到**的名字：测试喂一个带四件载荷的 cause，断言返回的错误
 * 四件齐全（且 `termination.usage === usage`、`cause` 仍在），再喂一份「构造后被抹掉」的等价形状，
 * 断言那条判据**真的会红**——判据读的是载荷，不是源码里的正则。
 *
 * 这一层**不改人类可见输出**：`message` / `name` / `code` 逐字来自 `idleTimeoutFailure`，
 * `writeLine` 那一侧一个字没动；它也不加新语义，只是 repl 侧给同一个构造入口起的名字。
 *
 * @param {{idleTimeout?: number}} options repl 的解析后选项（只读 `idleTimeout`）
 * @param {unknown} cause 引擎抛出的原始错误
 * @returns {import("./idle.js").IdleTimeoutError}
 */
export function replIdleFailure(options, cause) {
  return idleTimeoutFailure(options.idleTimeout, cause);
}

export async function runRepl(argv, io = {}) {
  try {
    return await runReplInner(argv, io);
  } catch (error) {
    // issue #1211 评审③：初始化阶段抛错（白名单 usageError / 坏 skill 等）也要清
    // createMcpScenes 已拉起的 MCP 子进程（幂等，正常路径已清则空操作）。
    await closeAllMcpServers();
    throw error;
  }
}

async function runReplInner(argv, io = {}) {
  const cwd = process.cwd();
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const errorOutput = io.errorOutput ?? process.stderr;
  const home = io.home ?? homedir();
  const options = parseReplArgs(argv, cwd, home);
  const sessionDir = io.sessionDir ?? join(home, ".erix");
  const notesDir = resolveNotesDir(io.notesDir);
  const notesDisabled = process.env.ERIX_NO_NOTES?.trim() === "1";
  // issue #69：ERIX_NO_TODO=1（repl 仅 env，与 notes 对称）——彻底关 todo：内置四工具不注册、
  // 系统提示不再含 todo、用户级 todo skill 经 excludeSkillIds 一并排除。
  const todoDisabled = process.env.ERIX_NO_TODO?.trim() === "1";

  if (options.showHelp) {
    writeLine(output, REPL_HELP_TEXT);
    return;
  }

  if (input.isTTY !== true) {
    writeLine(output, NON_TTY_MESSAGE);
    process.exitCode = 1;
    return;
  }

  const archivePath = sessionPath(sessionDir, options.session);
  writeLine(output, `会话：${options.session}（工作目录：${cwd}，存档 ${archivePath}）`);
  const assemblyRoot = io.assemblyRoot ?? createCliAssemblyRoot({
    dir: options.dir,
    runId: options.session,
    cwd,
    notesDir,
    notesStore: io.notesStore,
    errorOutput,
  });
  const {
    archiveDir,
    diagnostics,
    notesStore,
    store,
  } = assemblyRoot;
  const storedRecords = await store.load(options.session);
  const baseConfig = io.config ?? await loadCliConfig({
    configPath: options.configPath,
    // issue #798：旗标是输入面的一部分，env 读不到它 ⇒ 一起交给配置面去裁决。
    effort: options.effort,
  });
  // issue #926 / 任务 261126-51：`--compaction` 与 `config.compaction` 已退役（折叠只走 LLM）。
  // `chat` 早就删了；repl 这一侧当时漏掉，成了「未公开但仍被接受」的入口（#937）。现在同款关闭：
  // 旗标不在解析表里 ⇒ 落到未知旗标分支报 usage 错，配置叶子由 `option-normalization` 拒。
  const config = baseConfig;
  // issue #798：与 `bin/cli.js` 同一个裁决（旗标 > env > slot）。`io.config` 是宿主直接注入的，
  // 那上面没有 `reasoningEffort` 这一格 ⇒ 入口处用同一个函数现算，两条路不会给出不一致的次序。
  const reasoningEffort = config.reasoningEffort
    ?? resolveReasoningEffort({ flag: options.effort, slot: config.reasoning_effort });
  // 有事实才出声（与统计行同口径）：三处都没配 ⇒ 一行不打。
  if (reasoningEffort.value !== undefined && reasoningEffort.label !== undefined) {
    writeLine(
      output,
      `思考强度：${reasoningEffort.value}（来源 ${reasoningEffort.label}；`
      + "优先级 --effort > LLM_KIT_REASONING_EFFORT > slots.default.reasoning_effort）",
    );
  }
  // 只有旗标/env 的值才注进请求通道（slot 的值照旧走 provider 构造参数，口径与 `bin/cli.js` 一致）。
  const cliEffort = cliReasoningOverride(reasoningEffort);
  // 会话累计的思考分解（`/tokens` 用）；逐轮那一份在 `handleInput` 里现建。
  const sessionReasoning = createReasoningEffortStats();
  const providerFactory = io.providerFactory
    ?? ((providerOptions) => createOpenAIProvider(providerOptions));
  // issue #433 T0：exec 天花板按 `--idle-timeout` 收口（repl 默认 0 = 不启用 ⇒ 不钳、不打日志）。
  const execCeilingMs = resolveExecCeiling(options.idleTimeout, {
    warn: (line) => writeLine(errorOutput, line),
  });
  // issue #441：与 `bin/cli.js` 同构——两个**流式**静默相位截止按 `--idle-timeout` 派生。repl 默认 idle=0
  // （不启用）⇒ 这里是空对象，provider 装配与接线前逐字一致。非流式的 `requestTimeoutMs` **不派生**
  // （保持 legacy 截止；理由与实测数见 bin/provider-timeouts.js 头注释第 3 条）。
  const providerPhaseTimeouts = resolveProviderPhaseTimeouts({
    idleSeconds: options.idleTimeout,
    config,
    warn: (line) => writeLine(errorOutput, line),
  });
  // issue #617 P2：`delegate` **默认关**（`--delegate` 显式开启），装配点与 chat 同构。
  // `buildProvider` 是闭包：repl 的 provider 是**每轮重建**的（`/model` 改的是闭包里的 `model`），
  // 子 run 取的是「派生那一刻生效的那个」。模型名仍只来自配置/当前会话模型，不硬编码。
  let model = config.model;
  const delegateEnabled = options.delegate === true;
  const delegateAssembly = delegateEnabled
    ? createCliDelegation({
      buildProvider: (modelOverride) => withCliReasoningEffort(providerFactory({
        ...config,
        endpoint: config.endpoint,
        apiKey: config.apiKey,
        model: modelOverride ?? model,
        ...providerPhaseTimeouts,
        timeoutMs: config.timeout ?? 300_000,
        maxTokens: config.maxOutputTokens,
      }), cliEffort),
      config,
      cwd,
      todo: !todoDisabled,
      notesDir,
      rosterDir: resolveDelegationDir(io.delegationDir),
      maxChildren: options.delegateMaxChildren ?? DEFAULT_DELEGATE_MAX_CHILDREN,
      defaultDeadlineMs: options.delegateTimeoutMs ?? DEFAULT_DELEGATE_TIMEOUT_MS,
      maxRounds: options.maxRounds ?? DEFAULT_MAX_ROUNDS,
      notify: (line) => writeLine(errorOutput, line),
      childToolOutput: (line) => writeLine(errorOutput, line),
      // issue #630 S1（C）：父的 `--tools` 白名单下传给子 run（子的权限只能等于或小于父）；
      // 与下面 repl 侧的 `filterToolsByAllowlist` 同源，未知名字走同一条 onUnknown 文案。
      toolAllowlist: options.tools,
      onUnknownTool: (line) => writeLine(errorOutput, line),
      // issue #630 S2（D）：存活谓词（真 `process.kill(pid, 0)`）；缺了它，另一个 CLI 会话养着的
      // 活子会被本进程一次 `status` 改写成 `interrupted`。
      isProcessAlive,
      // issue #630 S2（F）：父的显式 `--compact-budget` 下传给子 run。
      ...(options.compactBudget === undefined ? {} : { compactBudget: options.compactBudget }),
    })
    : undefined;
  const cliTools = createCliTools({
    cwd,
    todo: !todoDisabled,
    delegate: delegateEnabled,
    ...(delegateAssembly === undefined ? {} : { delegateTool: delegateAssembly }),
    execCeilingMs,
  });
  // 用户级 notes skill 仍经 excludeSkillIds 排除：notes 装配统一走工厂（ERIX_NO_NOTES=1 时不装配工厂）。
  // todo 关闭时用户级 todo skill 同样经 excludeSkillIds 排除。
  // issue #1211：MCP 只做宿主工具源——先把每个 server 适配成场景（一 server 一个，async），
  // 适配后的工具名进 `builtinNames`（技能不得覆盖），失败走 stderr 告警，不打死会话。
  const mcp = await createMcpScenes({ mcpConfigPath: options.configPath, cwd });
  if (mcp.error) {
    writeLine(errorOutput, `MCP 配置损坏：${mcp.error?.message ?? String(mcp.error)}`);
  }
  for (const failure of mcp.errors) {
    writeLine(errorOutput, `MCP server "${failure.server}" 已跳过：${failure.message}`);
  }
  const skillSurface = await buildSkillTools({
    cwd,
    skillsDir: options.skillsDir,
    excludeSkillIds: ["notes", ...(todoDisabled ? ["todo"] : [])],
    // issue #1211：去掉固定 "mcp"；把适配后的工具名加进保留名（技能不能覆盖外部工具）。
    builtinNames: [...cliTools.tools.map((tool) => tool.name), ...mcp.scenes.flatMap((scene) => scene.definitions.map((def) => def.name)), "note_take", "note_read", "note_list", "note_forget", "recall_read", "recall_ask", "scene_tools"],
    // issue #1097（M3）：一技能一场景；issue #1103：`auto` 按**整份 schema 的 token**（>2,000 ⇒ deferred）
    // 判 direct/deferred——工具个数不再参与判定。
    perSkillScenes: true,
    exposure: "auto",
  });
  // 所有技能场景的展平定义（供白名单校验 / 提示词工具面 / `/skills` 报告）。
  const skillDefinitions = skillSurface.scenes.flatMap((scene) => scene.definitions);
  // 同名 skill 工具冲突：内置实现优先，skill 版本被忽略，此处一次性告警（issue #65）。
  warnBuiltinToolConflicts(skillSurface.errors);
  const notesAssembler = notesDisabled || !notesStore
    ? undefined
    : createBuiltinNotesTools({ runId: options.session, notesDir, notesStore });
  // ADR-018 D8：lifecycle 只有 onRunComplete；REPL 自身是宿主——会话收尾
  //（saveAndFinish）completeRun 后接着跑一次统一保留期清理（store.purge
  // 全量扫描），维护失败不影响主流程。
  // issue #1211：`mcp` 场景已在上面 `createMcpScenes`（builtinNames 之前）产出，这里不再另建代理。
  // issue #1060（M3）：repl 的工具执行分发改走唯一装配器（与 chat 同一处）。part 顺序 cli→skill→
  // notes→recall→mcp scenes→scene_tools。内联的工具清单（allTools / replPromptToolSurface /
  // visibleTools）保持不变，只有 executeTool 改为 createCliExecuteTool(surface)（保留抛口径）。
  // issue #1095（M3）：工具面改走**场景分配层**（与 chat 同一处：`assembleCliScenes` 把各源包成场景后
  // register 进 store，再按 selected 装配）。selected = 现有全部 id ⇒ 行为与旧手拼 parts 逐字一致。
  // 内联的工具清单（allTools / replPromptToolSurface / visibleTools）保持不变，只有 executeTool 改为
  // createCliExecuteTool(surface)（保留抛口径；surface 透传了 executors/errors）。
  // issue #1194：回忆工具（recall_read / recall_ask）挂进 REPL 默认工具面（与 chat 同口径）。
  // 账本读口 = `() => store.load(options.session)`（runner 的 runId 就是 session）。
  const readLedgerRows = () => store.load(options.session);
  const recallScenes = [
    createBuiltinRecallTools({ readLedgerRows }),
    createRecallAskTool({ readLedgerRows }),
  ];
  const { store: cliSceneStore, surface, selected } = assembleCliScenes({ cliTools, skillScenes: skillSurface.scenes, notesAssembler, recallScenes, mcpScenes: mcp.scenes, enableSceneTools: true });
  // issue #1060（M3 评审 N3）：装配留痕（重名 / part 缺 executeTool / 非法 name）逐条告警，不抛。
  for (const issue of surface.errors) {
    writeLine(errorOutput, formatToolSurfaceError(issue));
  }
  // --tools 白名单：启动时校验一次——未知名字 stderr 警告并忽略，过滤后为空 → usageError。
  // 之后每轮输入只按名字集合过滤可见工具，不重复警告。
  // issue #261213-02 F1：白名单候选用**完整工具清单**（含 deferred 与 scene_tools），而不是手拼的
  // `cliTools.tools + skillDefinitions + notes`（那个既不含 scene_tools、又把 deferred 技能工具当未知）。
  // 候选取已装配 store 里选中场景的全部 definitions；每轮的可见面仍按名字集合现算（见下面 tools）。
  let toolsAllowlistNames;
  if (options.tools !== undefined) {
    const allTools = collectAssembledToolDefinitions(cliSceneStore, selected);
    try {
      toolsAllowlistNames = new Set(filterToolsByAllowlist(allTools, options.tools, {
        onUnknown: (message) => writeLine(errorOutput, message),
      }).map((tool) => tool.name));
    } catch (error) {
      usageError(error?.message ?? String(error));
    }
    // issue #261213-02 F1：白名单把 scene_tools 滤掉、而目录段非空（还有未装载 deferred）⇒ stderr 告警。
    warnLazyLoadDisabled({ toolsAllowlist: options.tools, surface, write: (message) => writeLine(errorOutput, message) });
  }
  // issue #1194（二轮用户拍板）：端口接线看**本轮最终工具面**（surface.tools() 经过 --tools 白名单后）：
  // 只要最终面上有 `recall_ask` 就接 `recallProvider`（`--tools recall_ask` 不该恒 unavailable）；
  // 只留 `recall_read` 不需要端口（不接）。
  const recallAskMountedOnSurface = () => {
    const names = new Set((toolsAllowlistNames === undefined
      ? surface.tools()
      : surface.tools().filter((tool) => toolsAllowlistNames.has(tool.name)))
      .map((tool) => tool.name));
    return names.has("recall_ask");
  };
  const executeTool = wrapExecuteTool(
    // issue #1060（M3 评审 F2）：CLI/REPL 的「未知工具」是**抛** `未知工具：${name}`（不是库面 registry 的
    // 返回文案）——与 `createCliTools` 共用 `createCliExecuteTool` 同一份实现。
    createCliExecuteTool(surface),
    {
      output: (line) => writeLine(output, line),
      getToolMetadata: cliTools.getLastToolMetadata,
      returnMetadata: true,
    },
  );
  // issue #326（wo-D）：账本里现在有三类**引擎事实行**（`:control:<slot>` / `:fold:<fp>` /
  // `:ttl:<fp>`），一个轮可以对应多行 ⇒ 「行数 = 轮数 = 消息数」不成立。恢复行里的 N 一律用
  // `conversationMessages`（正文口径），引擎自写的控制文本单独说一句，不静默吞掉。
  // 老存档（`~/.erix/<id>.json`）是扁平消息数组，套成一行让同一堆判据只管一种形状。
  const restoreRecords = storedRecords.length > 0
    ? storedRecords
    : [{ round: 0, messages: await loadSession(sessionDir, options.session) }];
  // issue #1013：撤回行不进 REPL 的恢复视图（只滤可见副本；`restoreRecords` 是账本本身，别动；
  // 也不动 `bin/session-scan.js` 的通用 `messagesOfRecords`，改它波及别的消费者）。
  const restoreVisible = restoreRecords.filter((record) => record?.cancelled !== true);
  let messages = messagesOfRecords(restoreVisible);
  const bodyMessageCount = conversationMessages(restoreVisible).length;
  const hiddenEngineNotes = messages.length - bodyMessageCount;
  let usage = { input_tokens: 0, output_tokens: 0 };

  if (storedRecords.length > 0 || existsSync(archivePath)) {
    writeLine(
      output,
      `已恢复会话 ${options.session}（${bodyMessageCount} 条消息`
      + `${hiddenEngineNotes > 0 ? `，已隐藏 ${hiddenEngineNotes} 条引擎提示` : ""}）`,
    );
  }

  /**
   * issue #746（B1）：提示词里那份「笔记工具面在不在」的事实，从**本轮真的会送给模型的工具面**现推。
   * 与 `visibleTools`（每轮run 的工具面）同一口径：allowlist 滤掉了 `note_*` 就不能再叫模型去调它。
   * 没 allowlist 时是全量（cliTools + skillTools + notes + mcp），与旧行为逐字一致。
   *
   * @returns {Array<{ name?: unknown }>}
   */
  function replPromptToolSurface() {
    const all = [
      ...cliTools.tools,
      ...skillDefinitions,
      ...(notesAssembler?.definitions ?? []),
      // issue #1194 评审 N5：回忆场景的 definitions 也进这份提示词工具面（与 bin/cli.js 的
      // `tools: () => filter(...)` 同源）；否则 `--tools recall_read` 时提示词面与真面不一致。
      ...recallScenes.flatMap((scene) => scene.definitions ?? []),
      // issue #1211：适配后的 MCP 工具已携在 scene.definitions 里（direct 与 deferred 都在），
      // 进这份提示词工具面（与 bin/cli.js 的 `tools: tools.tools` 同源）。
      ...mcp.scenes.flatMap((scene) => scene.definitions ?? []),
    ];
    return toolsAllowlistNames === undefined
      ? all
      : all.filter((tool) => toolsAllowlistNames.has(tool.name));
  }

  const { systemPrompt, notice: projectInstructionsNotice } = buildCliSystemPrompt({
    cwd,
    todo: !todoDisabled,
    delegate: delegateEnabled,
    archiveDir,
    planDirective: false,
    agents: options.noAgents !== true,
    // issue #746（B1）：提示词里的笔记指引必须跟着**本次真的交给模型的工具面**走。
    // `toolsAllowlistNames` 在场就是 `--tools` 滤过的结果（笔记工具可能被滤掉），不在场就是全量。
    tools: replPromptToolSurface(),
  });
  // 注入的留痕行：会话存档与 transcript 都不落 system，不打印这一行就没人能证明注入真的发生了。
  if (projectInstructionsNotice !== null) writeLine(errorOutput, projectInstructionsNotice);

  const rl = createInterface({
    input,
    output,
    prompt: `${GREEN}erix> ${RESET}`,
    terminal: true,
  });

  let processing = Promise.resolve();
  let closeHandled = false;
  let activeRunController;
  let resolveRun;
  let rejectRun;
  const completed = new Promise((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const handleSigint = () => {
    if (activeRunController) {
      activeRunController.abort();
      return;
    }
    if (rl.closed) return;
    if (rl.line.length > 0) {
      clearReadlineLine(rl);
      rl.prompt();
      return;
    }
    rl.close();
  };

  const saveAndFinish = async () => {
    await saveSession(sessionDir, options.session, messages);
    try {
      const notesCompletion = await notesAssembler?.lifecycle.onRunComplete();
      for (const failure of notesCompletion?.errors ?? []) {
        writeLine(
          errorOutput,
          `completion error (${failure.operation}): ${failure.error?.message ?? String(failure.error)}`,
        );
      }
    } catch (error) {
      writeLine(errorOutput, `completion error (notes_lifecycle): ${error?.message ?? String(error)}`);
    }
    // ADR-018 D7/D8：REPL 自身是宿主——会话收尾按会话时钟清理过期笔记
    // scope（会话存档超 30 天无活动的 session 其笔记一起清理；失败静默）。
    if (!notesDisabled && notesStore) {
      purgeInactiveNoteScopes({
        notesDir,
        sessionActivityFile: (scopeRef) => sessionPath(sessionDir, scopeRef),
      });
    }
    writeLine(output, `再见（会话已保存到 ${archivePath}）`);
    resolveRun();
  };

  rl.on("close", () => {
    if (closeHandled) return;
    closeHandled = true;
    process.off("SIGINT", handleSigint);
    processing.then(saveAndFinish).catch(rejectRun);
  });

  rl.on("SIGINT", handleSigint);
  process.on("SIGINT", handleSigint);

  const handleCommand = async (command) => {
    if (command.command === "help") {
      writeLine(output, REPL_HELP_TEXT);
      return;
    }
    if (command.command === "skills") {
      if (skillDefinitions.length === 0) {
        writeLine(output, "当前未加载 skill 工具");
      } else {
        writeLine(output, "当前已加载 skill 工具：");
        for (const tool of skillDefinitions) {
          writeLine(output, `  - ${tool.name}`);
        }
      }
      if (skillSurface.errors.length === 0) {
        writeLine(output, "技能加载错误：无");
      } else {
        writeLine(output, "技能加载错误：");
        for (const item of skillSurface.errors) {
          writeLine(output, `  - ${item.skillId}：${item.error}`);
        }
      }
      return;
    }
    if (command.command === "mcp") {
      if (mcp.error) {
        writeLine(output, `MCP 配置损坏：${mcp.error?.message ?? String(mcp.error)}`);
        return;
      }
      if (mcp.servers.length === 0) {
        writeLine(output, "未配置 MCP（~/.erix/mcp.json 或当前目录 .mcp.json）");
        return;
      }
      for (const failure of mcp.errors) {
        writeLine(output, `  警告：server "${failure.server}" 不可用：${failure.message}`);
      }
      const status = mcp.status();
      writeLine(output, "MCP server 状态：");
      for (const server of mcp.servers) {
        const state = status[server] ?? "idle";
        writeLine(output, `  - ${server}：${state}`);
      }
      return;
    }
    if (command.command === "exit" || command.command === "quit") {
      rl.close();
      return;
    }
    if (command.command === "clear") {
      clearScreen(output);
      return;
    }
    if (command.command === "reset") {
      messages = [];
      await deleteSession(sessionDir, options.session);
      await deleteTranscript(options.dir, options.session);
      writeLine(output, "已清空上下文并删除会话存档");
      return;
    }
    if (command.command === "tokens") {
      writeLine(output, `累计 usage=${JSON.stringify(usage)}${reasoningStatsSuffix(sessionReasoning)}`);
      return;
    }
    if (command.command === "model") {
      const nextModel = command.args.join(" ").trim();
      if (!nextModel) {
        writeLine(output, "用法：/model <名>");
        return;
      }
      model = nextModel;
      writeLine(output, `当前模型：${model}`);
      return;
    }
    writeLine(output, `未知命令：/${command.name}，输入 /help 查看命令列表`);
  };

  const handleInput = async (rawLine) => {
    const line = rawLine.trim();
    if (line.startsWith("/")) {
      await handleCommand(parseCommand(line));
    } else if (line.length > 0) {
      const provider = withCliReasoningEffort(await providerFactory({
        ...config,
        endpoint: config.endpoint,
        apiKey: config.apiKey,
        model,
        ...providerPhaseTimeouts,
        timeoutMs: config.timeout ?? 300_000,
        maxTokens: config.maxOutputTokens,
      }), cliEffort);
      // issue #1194 评审 B2：repl 恒 `stream:true`，主 provider 常常是 chatStream-only；
      // `capabilities.ports.recallProvider` 只收「函数 / 带 chat 的对象」⇒ 派生出适配端口。
      const recallProviderPort = typeof (/** @type {any} */ (provider))?.chat === "function"
        ? provider
        : (typeof (/** @type {any} */ (provider))?.chatStream === "function"
          ? (request) => (/** @type {any} */ (provider)).chatStream({ ...request, onDelta: () => {} })
          : undefined);
      // issue #798：逐轮一份（本行的分解）与会话累计一份（`/tokens` 的分解），同一个收集器类。
      const turnReasoning = createReasoningEffortStats();
      const roundMessages = [
        ...messages,
        { role: "user", content: [{ type: "text", text: line }] },
      ];
      const existingRecords = await store.load(options.session);
      const resume = existingRecords.length > 0;
      // issue #1013：本轮一个稳定的 messageId ⇒ appendUserTurn 的 dedupKey 稳定（<key>:input:<id>），
      // abort 时 cancelUserTurn 才能寻址到这一行；缺省（无 messageId）会退化成时间戳+UUID 而不可寻址。
      const turnMessageId = randomUUID();
      if (resume) {
        // issue #97：预写入 user 轮收敛为引擎能力 appendUserTurn（round 推导、
        // dedupKey 唯一性与幂等判据由引擎负责，REPL 不再手搓记录）。
        await appendUserTurn(store, { key: options.session, text: line, messageId: turnMessageId });
      }
      // issue #682：恢复提示的开关与预算同源（旗标 > 配置叶子 > 窗口派生 > 关闭）。
      const compactionBudgetEnabled = resolveCompactionBudget(config, options.compactBudget).budgetTokens !== undefined;
      const context = buildCompactionContext(
        config,
        options.compactBudget,
        compactionBudgetEnabled
          ? ({ foldedPayload }) => buildCaptureRecoveryHint({
            archiveDir,
            foldedPayload,
            store,
            runId: options.session,
            noteTools: noteToolSurface(replPromptToolSurface()),
          })
          : undefined,
        ({ content }) => buildCaptureStub({ content }, { noteTools: noteToolSurface(replPromptToolSurface()) }),
      );
      // issue #1097（M2）：工具面改走 **surface**（含 scene_tools）并每轮重算，见下面 loopOptions 的
      // `tools` 函数；以前手拼的 cliTools+skillTools+mcp 数组与 visibleTools 已下沉到 surface。
      const idle = createIdleTimeout(options.idleTimeout);
      const runController = new AbortController();
      activeRunController = runController;
      const signal = idle === null
        ? runController.signal
        : AbortSignal.any([runController.signal, idle.controller.signal]);
      // issue #433 T0：工具执行期**周期性喂表**（理由与上限口径见 bin/idle.js#withToolHeartbeat）；
      // 返回后仍补一次 touch()，把工具尾部的静默一并抹平。
      // issue #433 fix 3：`log` 让「执行期喂过 idle 计时器 N 次」有可观测证据（缺省 stderr）。
      const executeToolForLoop = (execution) => withToolHeartbeat(idle, async () => {
        const result = await executeTool(execution);
        idle?.touch();
        return result;
      }, { label: execution?.name, log: (line) => console.error(line) });
      const { onEvent } = createRunEventHandlers({
        touchIdle: () => idle?.touch(),
        writeStderr: (line) => writeLine(errorOutput, line),
      });
      // issue #498 S5：与 `bin/cli.js` 同构——选项按**规位**书写（数据 ⇒ `config.*`、宿主回调 ⇒
      // `capabilities.hooks.*`、交付物判据 ⇒ `capabilities.checks.deliverables`），端口对象留顶层位。
      // 同一个旋钮只写一侧：下面没有任何一个键同时出现在扁平位与容器里。
      //
      // ⚠ 这一块是**每轮重建**的（`handleInput` 里）：`/model` 改的是闭包里的 `model`，下一轮经
      // `providerFactory` 重造 `provider`；`/reset` 清空 `messages` 并删会话存档，下一轮 `resume`
      // 自然现算成 `false`。所以“改配置”类命令**不需要**（也不允许）手写第二份选项——它们改的是
      // 重建源，不是选项本身。`resume` 也在这里现算（`store.load` 有没有记录），写进 `config.run.resume`。
      const { data: compactionData, hooks: compactionHooks } = splitCompactionContext(context);
      // issue #391 R3/R2：与 chat 同一份判据本体，两种语义（裸用 = 声明过的写路径；带值 = 命名清单）。
      // 未声明 ⇒ 连这个键都没有（引擎的「未声明 deliverables ⇒ 逐字不变」回归锚就靠这个形状）。
      const deliverableCriteria = [];
      if (options.requireDeliverable === true) deliverableCriteria.push(...createDeliverableChecks());
      // issue #435：内容判据（默认关）——「非空且整份不等于占位符」。
      if (options.requireDeliverableContent === true) {
        deliverableCriteria.push(...createContentDeliverableChecks());
      }
      const namedDeliverables = options.deliverablePaths;
      if (Array.isArray(namedDeliverables) && namedDeliverables.length > 0) {
        deliverableCriteria.push(...createNamedDeliverableChecks(namedDeliverables));
      }
      const finalGuardImpl = (
        options.finalGuard === true
        || process.env.ERIX_FINAL_GUARD?.trim() === "1"
      )
        ? createFinalGuard({
          runId: options.session,
          notesDir,
          notesStore,
          archiveDir,
          store,
          // issue #746（必修 4）：guard 的打回指针与**同一轮**的折叠桩 / 恢复提示必须拿同一份笔记工具面，
          // 否则同一个 REPL 会话里两条取回指引会各说一套（上面两个钩子早就在用这一份了）。
          // 口径仍是 `replPromptToolSurface()`：过了 `ERIX_NO_NOTES` 与 `--tools` 之后的真面。
          noteTools: noteToolSurface(replPromptToolSurface()),
        })
        : undefined;
      const loopOptions = {
        // —————————— 能力面：端口对象（顶层位，`capabilities` 无此成员位） ——————————
        provider,
        executeTool: executeToolForLoop,
        store,
        diagnostics,
        signal,
        // ADR-015：notes 小抄目录经 semantic 槽位注入 run-state 块（折叠时注入，对准失忆点）
        ...(notesAssembler === undefined ? {} : {
          semanticStateProvider: notesAssembler.semanticStateProvider,
        }),
        // issue #527：`tools` 是永久顶层面（第三站），与 provider / executeTool / store 同类。
        // issue #1097（M2）：函数形态 ⇒ 每轮重算（scene_tools 装载的 deferred 下轮生效）；白名单每轮重算上再套。
        tools: () => (toolsAllowlistNames === undefined
          ? surface.tools()
          : surface.tools().filter((tool) => toolsAllowlistNames.has(tool.name))),
        // issue #1097（M2）：目录段——每轮重算的 system 追加段（无 deferred 场景 ⇒ undefined）。
        systemCatalog: () => renderSceneCatalog(surface.scenes()),
        // —————————— 配置面：引擎校值并解释的数据 ——————————
        config: {
          input: {
            system: systemPrompt,
            ...(resume ? {} : {
              // `config.input.messages` 是顶层 `initialMessages` 的嵌套别名（S4b 的唯一一条重命名）
              messages: roundMessages,
              initialUserMessage: line,
            }),
          },
          run: {
            runId: options.session,
            // issue #391 R1：`cwd` 是引擎的**纯透传**选项（只进 finalGuard/deliverables 的事实载荷）。
            // repl 没有 `--cwd`：交互会话的工作目录就是进程工作目录，工具/session 派生也都用它，
            // 再造一个「run 的 cwd 与工具的 cwd 不同」的旗标只会让磁盘判据与写入位置错位。
            cwd,
            // 续跑与否**现算**（见上方 store.load），只写这一处。
            resume,
            maxRounds: options.maxRounds ?? DEFAULT_MAX_ROUNDS,
            // 交互 REPL 不需要 judge（人在环自己判断）；chat 单次任务的默认开启规则不适用
            reflection: false,
            completion: { maxNoToolRounds: 1 },
            stream: true,
          },
          tuning: { maxTokens: config.maxOutputTokens },
          folding: {
            ...(compactionData === undefined ? {} : { context: compactionData }),
          },
          // `finalGuard` 自己属能力面（值必须是函数），这里只放它的预算（与迁移前形状逐字一致）。
          guard: finalGuardImpl === undefined ? {} : { finalGuardMaxRetries: 2 },
        },
        // —————————— 能力面：宿主回调 / 交付物判据 ——————————
        capabilities: {
          hooks: {
            ...(finalGuardImpl === undefined ? {} : { finalGuard: finalGuardImpl }),
            ...(compactionHooks ?? {}),
            onDelta: (chunk) => {
              idle?.touch();
              output.write(chunk);
            },
            onToolResult: (_name, result) => {
              idle?.touch();
              // ADR-015 4a：截断/归档退役给引擎（outputHygiene），CLI 不再二次截断
              return result;
            },
            onRound: (info) => {
              idle?.touch();
              // issue #798：从轮记录里取思考分解的事实（上游没报 `reasoning_tokens` 就不产格）。
              turnReasoning.observe(info);
              sessionReasoning.observe(info);
              writeLine(
                output,
                `\n[round ${info.round}]${info.folded ? "（含折叠）" : ""}`,
              );
            },
            onEvent,
          },
          ...(deliverableCriteria.length === 0
            ? {}
            : { checks: { deliverables: deliverableCriteria } }),
          // issue #1194：最终工具面（过 --tools 白名单后）含 recall_ask，且主 provider 能派生
          // 回忆端口时就接 recallProvider（不接 ⇒ recall_ask 恒 unavailable）。
          ...(recallAskMountedOnSurface() && recallProviderPort !== undefined
            ? { ports: { recallProvider: recallProviderPort } }
            : {}),
        },
      };

      try {
        const result = await (io.loop ?? runToolLoop)(loopOptions);
        messages = result.messages;
        usage.input_tokens += Number.isFinite(result.usage?.input_tokens)
          ? result.usage.input_tokens
          : 0;
        usage.output_tokens += Number.isFinite(result.usage?.output_tokens)
          ? result.usage.output_tokens
          : 0;
        const compacted = result.compactionStats.some((stat) => stat.compacted === true);
        const protectedDowngraded = result.compactionStats.reduce(
          (total, stat) => total + (Number.isSafeInteger(stat.protectedDowngraded)
            ? stat.protectedDowngraded
            : 0),
          0,
        );
        writeLine(output);
        writeLine(
          output,
          `[rounds=${result.rounds} usage=${JSON.stringify(result.usage)} compacted=${compacted} ${formatGuardMetrics(result.verification)}${reasoningStatsSuffix(turnReasoning)}]`,
        );
        if (result.termination?.reason === "final_guard_unverified") {
          writeLine(
            output,
            "⚠️ 终稿含未核验的一次性值，已按 fail-closed 标记；请核实归档或明确说明不可恢复。",
          );
        }
        if (protectedDowngraded > 0) {
          writeLine(
            output,
            `⚠️ 压缩预算不足：已降级 ${protectedDowngraded} 条最旧 protected 消息；如需保留原文，请提高 compact budget 或减少保护集。`,
          );
        }
        await saveSession(sessionDir, options.session, messages);
        // issue #168 T2：不再 upsert 会话索引——transcript 文件本身就是可续跑名单，
        // `-c`/`-r` 由 bin/session-scan.js 现扫现算（见 bin/session-scan.js 头注释）。
      } catch (error) {
        // issue #440：与 `bin/cli.js` **同一个**构造入口——看门狗命中时保留引擎抛出的
        // `termination` / `usage` / `rounds` / `finalText`（判别面 `code === "idle_timeout"` 不变）。
        // 构造**就地**在 `throw` 里完成（`replIdleFailure`）：事后改写载荷的写法会让
        // test/repl-idle-payload.test.js 的结构守卫立刻红（评审实测过那种变异形状）。
        if (idle?.timedOut()) throw replIdleFailure(options, error);
        // issue #1013：本轮被用户中断、且引擎一个字都没写出 ⇒ 撤回那条预写的 user 轮，
        // 否则下次 `erix repl -c` 续跑会把这条永无 assistant 回应的 user 行当待办重做（#1006 真机症状）。
        // 只在 abort 分支调：idle 超时（上一行已 return）与正常收口（end_turn/judge_done/max_rounds_cap）
        // 引擎都已写过 assistant 行，调了也只会拿到 turn_already_consumed、白读一遍整本账本。
        // 判据用引擎 fail() 在 signal.aborted 时给出的 termination.reason——run 已 unwind，没有别的写者，
        // 这一格判据才是决定性的（放 handleSigint 会与还在跑的引擎抢账本，造出孤儿形状）。
        // best-effort：撤回失败不得弄死 REPL，且原 abort 错误优先——只打一行警告、继续 rethrow。
        // `resume === false`（新会话）时这一轮的用户正文是引擎自己写的 round-0 种子（`initialUserMessage`），
        // 账本里没有 `<key>:input:<id>` 行 ⇒ 撤回无从谈起（`cancelUserTurn` 只会回 `turn_absent`）。
        // 不加这道闸，新会话第一句按 Ctrl-C 会白打一行「本轮输入未撤回（turn_absent）」。
        if (resume && error?.termination?.reason === "aborted") {
          try {
            const retraction = await cancelUserTurn(store, {
              key: options.session,
              messageId: turnMessageId,
            });
            if (retraction.status === "cancelled") {
              writeLine(errorOutput, "已撤回本轮输入（未执行）：下次续跑不会再把它当待办");
            } else if (retraction.status === "refused") {
              writeLine(errorOutput, retraction.reason === "turn_already_consumed"
                ? "引擎已经写下了回应，这一轮按已执行处理"
                : `本轮输入未撤回（${retraction.reason}）`);
            }
          } catch (cancelError) {
            writeLine(errorOutput, `撤回本轮输入失败：${cancelError?.message ?? String(cancelError)}`);
          }
        }
        throw error;
      } finally {
        idle?.dispose();
        if (activeRunController === runController) activeRunController = undefined;
      }
    }

    if (!rl.closed) rl.prompt();
  };

  rl.on("line", (line) => {
    processing = processing
      .then(() => handleInput(line))
      .catch((error) => {
        if (error?.code === "idle_timeout") {
          writeLine(output, error.message);
        } else {
          printError(output, error);
        }
        if (!rl.closed) rl.prompt();
      });
  });

  rl.on("close", () => {
    processing = processing.finally(() => closeAllMcpServers());
  });

  rl.prompt();
  return completed;
}
