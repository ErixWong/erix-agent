#!/usr/bin/env node

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_REFLECTION_MIN_ROUNDS,
  appendUserTurn,
  createBuiltinNotesTools,
  createBuiltinRecallTools,
  createFileTranscriptStore,
  createOpenAIProvider,
  createRecallAskTool,
  resolveNotesDir,
  runToolLoop,
} from "../src/index.js";
import { createCliAssemblyRoot } from "./assembly-root.js";
// issue #928：显示投影已从 `src/index.js` 公共面摘除，`erix transcript` 直接引 `bin/` 侧的实现。
import { projectTranscriptForDisplay } from "./display/projection.js";
import { safeRunId } from "../src/store/file.js";
// issue #433 T0：idle 看门狗只有 bin/idle.js 一份实现（此前本文件与 bin/repl.js 各有一份逐字同构的
// createIdleTimeout）。`DEFAULT_IDLE_TIMEOUT_SECONDS` 这个名字保留，真值来自共享模块。
import {
  DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS as DEFAULT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_IDLE_RETRY_BUDGET_SECONDS,
  createIdleRetryState,
  createIdleTimeout,
  idleTimeoutFailure,
  withToolHeartbeat,
} from "./idle.js";
import {
  buildCompactionContext,
  loadCliConfig,
  resolveCompactionBudget,
  splitCompactionContext,
} from "./config.js";
import {
  createRunEventHandlers,
  formatCompactionEventLine,
  formatCompactionFallbackEventLine,
  formatResumeStubNotice,
} from "./run-event-handlers.js";
export {
  createRunEventHandlers,
  formatCompactionEventLine,
  formatCompactionFallbackEventLine,
  formatResumeStubNotice,
} from "./run-event-handlers.js";
// issue #441：把引擎自带的可重试静默相位截止接到 provider（取值关系见 bin/provider-timeouts.js 头注释）。
import { resolveProviderPhaseTimeouts } from "./provider-timeouts.js";
import {
  closeAllMcpServers,
  createMcpScenes,
  createMcpStatus,
  loadMcpConfig,
} from "./mcp.js";
import { defaultSessionId, runRepl } from "./repl.js";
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
  buildSkillTools,
  discoverSkills,
  loadAllSkills,
  warnBuiltinToolConflicts,
} from "./skills.js";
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
// 261202-07 S3：`erix skills` 的内置名冲突判定必须与库/CLI 同源——glob、sqlite_query 都算内置。
// sqlite_query 按与注册面同一个谓词门控（拿不到 node:sqlite 时它本就不在注册面上）。
import { defaultSqliteAvailable } from "../src/tools/file-tools.js";
// issue #1097（M2）：目录段渲染——`systemCatalog` 每轮重算时把还有未装载 deferred 的场景渲染成目录段。
import { renderSceneCatalog } from "../src/tools/scene-catalog.js";
// issue #716：系统提示装配（含项目约定注入）与 repl 共用同一条路——两条边不再各抄一份。
import { buildCliSystemPrompt, noteToolSurface } from "./system-prompt.js";
import { resolveChatSessionSelection } from "./sessions.js";
import {
  createCliDelegation,
  DEFAULT_DELEGATE_MAX_CHILDREN,
  DEFAULT_DELEGATE_TIMEOUT_MS,
  isProcessAlive,
  resolveDelegationDir,
} from "./delegation.js";
import { formatGuardMetrics } from "./guard-metrics.js";
// issue #798：`reasoning_effort` 的 CLI 面（旗标/env/slot 三通道裁决 + 请求通道注入 + 统计行）。
import {
  cliReasoningOverride,
  createReasoningEffortStats,
  reasoningStatsSuffix,
  resolveReasoningEffort,
  withCliReasoningEffort,
} from "./reasoning-effort.js";

const DEFAULT_MAX_ROUNDS = 64;

const HELP_TEXT = `用法：
  erix --version, -v
  erix --help, -h
  erix chat "<prompt>" [--stream] [--reflection <on|off>] [--final-guard|--no-final-guard] [--require-deliverable [<path>]] [--require-deliverable-content] [--no-notes] [--no-todo] [--no-agents] [--delegate] [--delegate-max-children <n>] [--delegate-timeout-ms <n>] [--timeout <ms>] [--cwd <dir>] [--config <path>] [--skills-dir <path>] [--session <id>] [-c|--continue] [-r] [--dir <path>] [--compact-budget <tokens>] [--effort <level>] [--max-rounds <n>] [--idle-timeout <seconds>] [--idle-retry-budget <seconds>] [--judge-log <path>] [--error-log <path>] [--tools <逗号分隔工具名>]
  erix repl [--config <path>] [--skills-dir <path>] [--session <id>] [--dir <path>] [--compact-budget <tokens>] [--effort <level>] [--max-rounds <n>] [--idle-timeout <seconds>] [--final-guard|--no-final-guard] [--require-deliverable [<path>]] [--require-deliverable-content] [--delegate] [--delegate-max-children <n>] [--delegate-timeout-ms <n>] [--tools <逗号分隔工具名>] [--no-agents]  （交互式模式）
  erix skills [--skills-dir <path>]  列出已发现的技能
  erix mcp [--config <path>]       列出 MCP 配置和连接状态
  erix transcript <runId> [--dir <path>] [--json]  读取某个 run 的 transcript 并打印（--json 打投影原始结构）
  （无参数直接进入交互式模式，等同 erix repl）

  --stream              流式输出模型文本
  --session <id>        会话 ID。chat 里它是**续跑入口**：该 id 没有非空 transcript 时报错退出
                      （exit 1），不再静默开新会话；不带 --session 才是新建（issue #168）
  -c, --continue       接续当前目录最近一次的会话（现扫 transcripts 目录，与 --session 互斥）
  -r                   交互式会话选择器，列出**本目录**可续跑的会话（需 TTY；非交互环境请改用
                      -c 或 --session <完整 id>）
                      ⚠ 会话发现无状态文件：能按目录筛选靠文件名里的 <目录名>-<sha256(cwd)[:8]>
                      前缀；名字不合此形状的 id（自取的名字、目录名含空格/中文而被哈希成 run-h-*）
                      在 -c/-r 里看不见，但仍可用 --session <完整 id> 恢复
  --dir <path>          Transcript 存档目录（chat 默认：~/.erix/transcripts）
  --cwd <dir>           本次 run 的工作目录（默认：进程工作目录；必须是已存在的目录）。它同时是
                       finalGuard / deliverables 判据拿到的 cwd——宿主侧的磁盘判据要靠它拼路径，
                       不接就会拼成 "undefined/report.md"（issue #391）
  --max-rounds <n>      工具循环最大轮数（默认：64，可用 ERIX_MAX_ROUNDS 覆盖）
  --reflection <on|off> 是否启用反思驱动的自适应预算（默认：max-rounds >= 16 时启用，见 DEFAULT_REFLECTION_MIN_ROUNDS）
  --final-guard         开启终稿 provenance 核验（默认关闭）
  --no-final-guard      兼容别名（默认已关闭，no-op）
  --require-deliverable [<path>]  交付物机器判据（默认关闭）。**两种语义**（issue #391）：
                      · 裸用（不带值）：本 run 用写工具**声明过的**每个路径收尾时都必须真的在盘上
                        （读 fileWrites 原始路径，不是 40 码点摘要）。⚠ 模型什么都不声明时集合为空
                        ⇒ 判据恒真，所以它判的是「没撒谎」，不是「做了事」。
                        ⚠ 但不是所有空台账都静默恒真：本 run 出现过 exec 调用而台账为空时，
                        引擎会给出 fileWritesBlind，这里显示「无法判定」降级（issue #711 甲案）——
                        模型改用 shell 写文件时看得见，不再假装判过。
                      · 带值（可重复）：**这次任务必须交付这些文件**，每条一个判据（相对路径按
                        --cwd 解析）。模型一次工具都没调也照样判不过——要「必须交付 report.md」
                        只能用这一种。两种写法都收：--require-deliverable report.md 与
                        --require-deliverable=report.md；值是可选的，所以裸用时别让后面紧跟一个
                        非旗标 token（把 prompt 写最前、或把裸旗标放末尾）。
                      判据跑在 guard 之前：guard 说 accept 而判据没过 ⇒ 终局 unverified:deliverables_failed，
                      **exit 2**。条数合计 ≤ 20（引擎 DELIVERABLES_LIMIT），路径不许重复。
                      ⚠ **必须与 --final-guard 同用**（或 ERIX_FINAL_GUARD=1）：判据是拦 guard accept
                      的闸门，没有 guard 就没有闸门——单独给会直接报 usage error（exit 1），
                      不静默空转（issue #391 R2）
  --require-deliverable-content  **内容判据**（默认关闭，可与其他交付物判据同时用，issue #435）：
                      本 run 用写工具声明过的每个路径，收尾时都必须**非空、且整份不等于占位符**
                      （TBD / TODO / FIXME / <placeholder>，大小写不敏感、忽略 markdown 装饰与句末标点）。
                      ⚠ 它**不**声称「内容对不对」：机器判不了语义，TBD 之外的错答案照样过。
                      **含但不等于**占位符必须通过（"TBD: 明天补数据" 是正常内容，不是占位符）。
                      读 fileWrites 原始路径，所以与裸 --require-deliverable 同一条「没撒谎」语义；
                      要「这次必须交付 report.md」请同时给 --require-deliverable report.md。
                      同样**必须与 --final-guard 同用**，且与其他交付物判据合计 ≤ 20 条
  --no-notes            不装配 notes 工厂（note_* 工具不再可用），保留其他 skill
  --no-todo             彻底关闭 todo：内置 todo_* 四工具不注册、系统提示不含 todo、用户级 todo skill 一并排除
  --no-agents           不注入项目约定：默认读 <cwd>/AGENTS.md 并拼进系统提示（**只读这一层**，
                      不向上找父目录、不读 home），超过 64 KiB 截断；截断时注入段里会追一句模型可见的
                      声明（全文字节 / 本次注入字节 / 被丢弃的小节名），stderr 另打一行留痕
  --delegate            注册 delegate 工具（派生一个同进程子 run；**默认关闭**，issue #617）。
                      它是一个可运行的示例与验证器，不是 CLI 的新默认能力：子 run 是嵌套的真
                      runToolLoop（v1 不做子进程/守护进程），工具集**不含 delegate**（不递归派生），
                      transcript 落在名册目录下（不追加进父会话文件）。
                      子 run 工具集也**不含父的 MCP 工具场景 / scene_tools**（子 run 不继承父适配的外部工具场景与场景目录）；
                      但**挂 recall_read / recall_ask**：子 run 有自己的 runId 与自己的账本（issue #1194）。
  --delegate-max-children <n>  并发子 run 配额（默认：2）。到顶时 run 返回结构化失败并点名持有者，
                      不排队、不自旋
  --delegate-timeout-ms <n>  单个子 run 的时间预算毫秒（默认：600000），透传成子 run 的死线
  --timeout <毫秒>     任务时间预算（软预算：临近时引导收尾，非硬杀；默认不启用）
  --idle-timeout <秒>   无进展自动中止（chat 默认：300，repl 默认：0=不启用）
  --idle-retry-budget <秒>  idle 判死之后从 transcript 续跑的总预算（默认：900；0 = 不重试，
                      直接落 idle_timeout）。预算从**第一次**判死起算，用尽才落终局；
                      退避是指数的（1s、2s、4s…夹在 30s 内），另有次数硬上限 8 次（issue #433）
  --judge-log <path>   将 round/intercept judge 决策追加写入 JSONL（默认：<归档目录>/judge.log）
  --error-log <path>   将持久化错误事件追加写入 JSONL（默认仅 stderr；也可用 ERIX_ERROR_LOG）
  --tools <名1,名2>    工具白名单：只保留列表内的工具（内置+skill+MCP+回忆）；未知名字警告并忽略，过滤后为空则报错
                      回忆工具名：recall_read、recall_ask
  折叠（压缩）恒由 LLM 完成（fold-llm）：每次压缩会多一次主力模型调用（输入为被折叠的老轮次），
                      其 usage 已计入本次 run 总账；摘要器失败（含默认 30s 上限的超时）是**终局错误**
                      summarizer_failed：run 以 failed 结束、退出码 5。已无 --compaction 旗标——
                      不再提供「零 LLM 的机械折叠」这一退路。
  --effort <值>       思考强度（reasoning_effort，issue #798）。优先级 **--effort >
                      LLM_KIT_REASONING_EFFORT > slots.default.reasoning_effort**——与既有 --model
                      （env **压过**旗标）**故意不同**：旗标是「就这一轮」的意图，应当赢。
                      **不校验值域**（#788 parked）：值原样透传，非法值由上游的 4xx 列出它的合法清单
                      （qwen 族报 8 项、GLM 族报 7 项，两族不同 ⇒ 任何本地枚举都是错的）。
                      --effort "" 视为**未提供**（不发这个字段，不是发一个空串）；配置文件里的空值
                      （slots.default.reasoning_effort 写成 ""）同样算未提供，三条通道一个口径。
                      启动时 stderr 会打一行「本次值 / 来源哪个通道」；终局统计行在**上游真的回报了**
                      reasoning_tokens 时才打 reasoningTokens=…（没回报就不打，绝不拿 0 冒充
                      「没思考」）；引擎把 GLM 的 none 翻成 low（ADR-017）时另打 effort=none→low。

环境变量：
  LLM_KIT_ENDPOINT   OpenAI 兼容 API 地址（必填）
  LLM_KIT_API_KEY    API 密钥（必填）
  LLM_KIT_MODEL      模型名称（必填，除非配置文件或 ERIX_DEFAULT_MODEL 已提供）
  ERIX_DEFAULT_MODEL 无配置模型时使用的显式默认模型（可选）
  LLM_KIT_REASONING_EFFORT 思考强度（可选；优先级低于 --effort、高于 slots.default.reasoning_effort，
                      issue #798；值域同上：不本地校验，空串 = 未提供）
  ERIX_EXEC_TIMEOUT_MS exec 前台命令超时毫秒数（默认：120000）
  ERIX_NO_TOOL_ROUNDS 模型连续无工具调用几轮后强制完成（默认：3，最小：1）
  ERIX_MAX_ROUNDS     工具循环最大轮数（默认：64，最小：1）
  ERIX_REFLECTION     反思开关（on/off；ERIX_NO_REFLECTION=1 强制关闭）
  ERIX_JUDGE_INTERVAL  intercept judge 审计间隔（每 N 次工具执行审计一次，默认 10）
  ERIX_STALL_MODE      停滞检测模式（appear/consecutive，默认 consecutive；appear=窗口内出现过同一调用即判停滞）
  ERIX_TOOL_RESULT_TTL 工具结果 TTL 折叠存活轮数（默认：2，0=关闭；slot 配置 cacheCapable:true 时默认关闭（0），环境变量显式设置优先。⚠️ 实测不推荐 cacheCapable:TTL=0 在 cache 端点有效成本 +53%（issue #44），保留仅为兼容/观测）
  ERIX_TOOL_RESULT_FOLD_MIN_TOKENS 低于此体积（估算 tokens）的工具结果永不折叠（默认：4000）
  ERIX_FINAL_GUARD=1   开启终稿 provenance 核验
  ERIX_NO_NOTES=1       不装配 notes 工厂（note_* 工具不再可用），保留其他 skill
  ERIX_NO_TODO=1        彻底关闭 todo（同 --no-todo），chat/repl 均生效
  ERIX_DELEGATION_DIR   派生名册目录（默认：~/.erix/delegation/）；子 run 的 transcript 也在它下面
  ERIX_JUDGE_LOG      judge 决策 JSONL 路径（默认已写入 run 归档目录，无需设置）

配置文件：
  默认读取 $XDG_CONFIG_HOME/erix/config.json 或 ~/.erix/config.json，可用 --config <path> 指定；环境变量优先于配置文件。
  MCP 配置默认读取当前目录 .mcp.json 或 ~/.erix/mcp.json。
  slots.default.maxOutputTokens 可设置输出 token 上限（默认：16384）。
  slots.default.contextWindowTokens 可启用自动压缩（超预算自动折叠早期轮次）；--compact-budget <值> 可覆盖自动预算。
  折叠恒由 LLM 完成（fold-llm）：摘要器失败（含超时）是终局错误 summarizer_failed，不会退回统计摘要。
                      已无 config 字段 compaction / 旗标 --compaction（机械折叠退路已删）。

退出码：
  0  成功（开了 --final-guard 时为 verified）
  1  用法错误 / 会话不存在（--session 或 -c 找不到可续跑的 transcript；transcript 的 runId 不存在）
  2  终稿核验未通过（unverified）
  3  核验过程出错（error）
  4  核验未执行（skipped：没有归档输出或归档里无可核验值）
  5  终局失败（termination=failed，例如摘要器失败 summarizer_failed）`;

const MCP_HELP_TEXT = `用法：
  erix mcp [--config <path>]

列出 ~/.erix/mcp.json 或当前目录 .mcp.json 中配置的 MCP server 及连接状态。`;

const TRANSCRIPT_HELP_TEXT = `用法：
  erix transcript <runId> [--dir <path>] [--json]

读取 <runId> 的 transcript，用显示投影（bin/display/projection.js）渲染后打印到 stdout。

  <runId>          要读取的 run id（即 transcript 档档名去掉 .jsonl 后那个 id）
  --dir <path>     Transcript 存档目录（缺省同 chat：~/.erix/transcripts）
  --json           以 JSON 打印显示投影的原始结构（逐字等于 projectTranscriptForDisplay 的返回）
  -h, --help       显示本帮助

runId 在 --dir 下没有非空 transcript 时，在 stderr 点名 runId 并以退出码 1 退出。`;

class CliError extends Error {
  constructor(message, { showHelp = false } = {}) {
    super(message);
    this.name = "CliError";
    this.showHelp = showHelp;
  }
}

function printHelp() {
  console.log(HELP_TEXT);
}

function usageError(message) {
  throw new CliError(message, { showHelp: true });
}

function readVersion() {
  const packageJson = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  return packageJson.version;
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

function parseReflectionOption(rawValue) {
  if (rawValue !== "on" && rawValue !== "off") {
    usageError("--reflection 必须是 on 或 off");
  }
  return rawValue === "on";
}

// issue #391 R1：`--cwd` 必须解析成**已存在的目录**（绝对化之后才算数）。它会被原样交给
// finalGuard / deliverables 判据去拼路径（升级指南 §9 的配方就是 `path.join(cwd, "report.md")`），
// 指到一个不存在/不是目录的地方等于让判据恒假——那正是 #391 报的事故形状（宿主的 cwd 缺席 ⇒
// `"undefined/report.md"`）。所以在这里挡住，而不是让判据在收尾时才默默 `ok:false`。
function parseCwdOption(rawValue) {
  if (rawValue.trim() === "") usageError("--cwd 不能为空");
  const resolved = path.resolve(process.cwd(), rawValue);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    usageError(`--cwd 必须是已存在的目录：${resolved}`);
  }
  if (!stats.isDirectory()) usageError(`--cwd 必须是目录：${resolved}`);
  return resolved;
}

function resolveMaxRounds(maxRounds) {
  if (maxRounds !== undefined) return maxRounds;
  const raw = process.env.ERIX_MAX_ROUNDS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_MAX_ROUNDS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_ROUNDS;
}

// 工具结果 TTL 折叠（issue #35/#44）：环境变量显式设置优先，否则读取 slot 能力声明。
export function resolveToolResultTtl(config = {}) {
  const raw = process.env.ERIX_TOOL_RESULT_TTL?.trim();
  if (raw === undefined || raw === "") {
    return config?.cacheCapable === true ? 0 : undefined;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function resolveToolResultFoldMinTokens() {
  const raw = process.env.ERIX_TOOL_RESULT_FOLD_MIN_TOKENS?.trim();
  if (raw === undefined || raw === "") return undefined; // 用引擎默认
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function resolveReflection(reflection, maxRounds) {
  if (process.env.ERIX_NO_REFLECTION?.trim() === "1") return false;
  if (reflection !== undefined) {
    if (reflection === true) return { enabled: true };
    return reflection && typeof reflection === "object" ? reflection : false;
  }
  const raw = process.env.ERIX_REFLECTION?.trim().toLowerCase();
  if (raw === "on") return { enabled: true };
  if (raw === "off") return false;
  return maxRounds >= DEFAULT_REFLECTION_MIN_ROUNDS ? { enabled: true } : false;
}

/**
 * issue #498 S5：把 `resolveReflection` 的结果（一块**壳**）拆成规位的三半。
 *
 * 为什么要拆：`reflection` 里混着数据（`enabled` / `roundJudge` / `judgeIntervalRound` …）与行为
 * 载体（`judge.provider` 是一个带 `chat` / `chatStream` 的 `{ chat }` 对象；宿主也可能把
 * `onReflection` 回调放在这里）。函数值不能进 `config` 子树——`config` 必须过 JSON round-trip，
 * intake 的 `collectFunctionPaths` 会点名 `config.run.reflection.judge.provider.chat` 并抛。
 * 拆分口径与 S4c 的端口表同源：
 *   · `judge.provider` ⇒ `capabilities.ports.judgeProvider`（引擎读
 *     `capabilityPorts.judgeProvider ?? judgeConfig?.provider`，同一个值、同一个优先级）；
 *   · 壳里其余函数值 ⇒ `capabilities.hooks.<name>`（如 `onReflection`，引擎读
 *     `capabilityHooks.onReflection ?? effectiveReflection?.onReflection`）；
 *   · 剩下的是数据 ⇒ `config.run.reflection`。
 *
 * ⚠ 原对象是普通对象时**总是**输出 `data`（哪怕拆完为空）：`reflection === undefined` 在引擎里
 * 是「长任务（>=16 轮）默认开 judge」的触发器（`resolvedReflectionOption`），把空壳改回
 * `undefined` 会静默把默认打开。宿主给了对象 ⇒ 永远不落到那条默认分支。
 *
 * @param {unknown} resolved `resolveReflection` 的返回值
 * @returns {{
 *   data?: unknown,
 *   hooks?: Record<string, Function>,
 *   judgeProvider?: unknown,
 * }}
 */
export function splitReflectionShell(resolved) {
  if (resolved === null || typeof resolved !== "object" || Array.isArray(resolved)) {
    return { data: resolved };
  }
  const { judge, ...rest } = /** @type {Record<string, any>} */ (resolved);
  const data = {};
  const hooks = {};
  for (const [key, value] of Object.entries(rest)) {
    if (typeof value === "function") hooks[key] = value;
    else data[key] = value;
  }
  let judgeProvider;
  if (judge !== undefined && judge !== null && typeof judge === "object" && !Array.isArray(judge)) {
    const { provider, ...judgeRest } = /** @type {Record<string, any>} */ (judge);
    if (provider !== undefined) judgeProvider = provider;
    // 只剩 provider 时整个 `judge` 壳消失：引擎的 `judge?.provider` 两边都读不到，取值等价。
    if (Object.keys(judgeRest).length > 0) data.judge = judgeRest;
  } else if (judge !== undefined) {
    data.judge = judge;
  }
  return {
    data,
    ...(Object.keys(hooks).length === 0 ? {} : { hooks }),
    ...(judgeProvider === undefined ? {} : { judgeProvider }),
  };
}

function resolveFinalGuard(
  finalGuard,
  runId,
  archiveDir,
  notesDir,
  notesStore,
  store,
  noteTools,
) {
  if (typeof finalGuard === "function") return finalGuard;
  if (
    finalGuard !== true
    && process.env.ERIX_FINAL_GUARD?.trim() !== "1"
  ) return undefined;
  return createFinalGuard({
    runId,
    archiveDir,
    notesDir,
    notesStore,
    store,
    noteTools,
  });
}

export function parseChatArgs(args, cwd = process.cwd()) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { showHelp: true };
  }

  let prompt;
  const options = {
    idleTimeout: DEFAULT_IDLE_TIMEOUT_SECONDS,
    idleRetryBudget: DEFAULT_IDLE_RETRY_BUDGET_SECONDS,
    session: defaultSessionId(cwd, { unique: true }),
    dir: join(homedir(), ".erix", "transcripts"),
  };
  const seenOptions = new Set();

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--stream") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.stream = true;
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
    // issue #391 R2：`--require-deliverable` **可重复**，且值是可选的（裸用 = 布尔判据，现语义）。
    // 两种写法都收：`--require-deliverable <path>`（照本文件既有惯例：空格分隔）与
    // `--require-deliverable=<path>`（可重复的带值旗标用 `=` 更清楚，空值当场报错）。
    // issue #435：`--require-deliverable-content`（布尔，可与其他交付物判据同用）。
    // ⚠ 必须排在 `--require-deliverable` 那一支**之前**：`--require-deliverable-content` 也满足
    // `startsWith("--require-deliverable")`，先到那里会被当成「带值写法」而把 `-content` 当路径。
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
        // 值是可选的：只有后面紧跟「不是旗标」的 token 才当成路径（`--require-deliverable --final-guard`
        // 里的第二个 token 是旗标 ⇒ 走裸用分支）。⚠ 代价：裸用时后面紧跟的 prompt 会被当成路径，
        // 所以帮助文本里要求「prompt 写最前，或裸旗标放末尾」。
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
        // 重复的**带值**出现是正常的（可重复旗标）；重复的路径由共用校验器挡（判据名 = 路径）。
        try {
          options.deliverablePaths = normalizeDeliverablePaths([...(options.deliverablePaths ?? []), rawValue]);
        } catch (error) {
          usageError(`--require-deliverable：${error?.message ?? String(error)}`);
        }
      }
      continue;
    }
    if (argument === "-c" || argument === "--continue") {
      if (seenOptions.has("--continue")) {
        usageError("参数重复：--continue");
      }
      seenOptions.add("--continue");
      options.continueSession = true;
      continue;
    }
    if (argument === "-r") {
      if (seenOptions.has("-r")) {
        usageError("参数重复：-r");
      }
      seenOptions.add("-r");
      options.resumePicker = true;
      continue;
    }
    if (argument === "--no-notes") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.noNotes = true;
      continue;
    }
    if (argument === "--no-todo") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.noTodo = true;
      continue;
    }
    // issue #716：项目约定（`<cwd>/AGENTS.md`）注入**默认开**，`--no-agents` 显式关掉
    // （与 `--no-todo` / `--no-notes` 同一张 seenOptions 去重）。
    if (argument === "--no-agents") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.noAgents = true;
      continue;
    }
    // issue #617 P2：派生工具**默认关**，`--delegate` 显式开启（照 `--no-todo` 的先例：单个
    // 布尔旗标 + 同一张 seenOptions 去重）。
    if (argument === "--delegate") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      options.delegate = true;
      continue;
    }
    if (
      argument === "--config"
      || argument === "--skills-dir"
      || argument === "--session"
      || argument === "--cwd"
      || argument === "--dir"
      || argument === "--compact-budget"
      || argument === "--max-rounds"
      || argument === "--reflection"
      || argument === "--timeout"
      || argument === "--idle-timeout"
      || argument === "--idle-retry-budget"
      || argument === "--judge-log"
      || argument === "--error-log"
      || argument === "--tools"
      // issue #798：思考强度。值不做本地枚举校验（#788 parked）；`--effort ""` 视为未提供。
      || argument === "--effort"
      || argument === "--delegate-max-children"
      || argument === "--delegate-timeout-ms"
    ) {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);

      const rawValue = args[index + 1];
      if (rawValue === undefined || (
        (argument === "--config"
          || argument === "--skills-dir"
          || argument === "--session"
          || argument === "--cwd"
          || argument === "--dir"
          || argument === "--reflection"
          || argument === "--judge-log"
          || argument === "--error-log"
          || argument === "--tools"
          || argument === "--effort"
          || argument === "--delegate-max-children"
          || argument === "--delegate-timeout-ms")
        && rawValue.startsWith("--")
      )) {
        usageError(`${argument} 缺少数值`);
      }
      index += 1;

      if (argument === "--config") {
        if (rawValue.trim() === "") usageError("--config 不能为空");
        options.configPath = rawValue;
      } else if (argument === "--skills-dir") {
        if (rawValue.trim() === "") usageError("--skills-dir 不能为空");
        options.skillsDir = rawValue;
      } else if (argument === "--session") {
        if (rawValue.trim() === "") usageError("--session 不能为空");
        options.session = rawValue;
      } else if (argument === "--cwd") {
        options.cwd = parseCwdOption(rawValue);
      } else if (argument === "--dir") {
        if (rawValue.trim() === "") usageError("--dir 不能为空");
        options.dir = rawValue;
      } else if (argument === "--compact-budget") {
        options.compactBudget = parseIntegerOption(argument, rawValue, 0);
      } else if (argument === "--max-rounds") {
        options.maxRounds = parseIntegerOption(argument, rawValue, 1);
      } else if (argument === "--reflection") {
        options.reflection = parseReflectionOption(rawValue);
      } else if (argument === "--timeout") {
        options.timeoutMs = parseIntegerOption(argument, rawValue, 1);
      } else if (argument === "--idle-retry-budget") {
        options.idleRetryBudget = parseIntegerOption(argument, rawValue, 0);
      } else if (argument === "--judge-log") {
        if (rawValue.trim() === "") usageError("--judge-log 不能为空");
        options.judgeLog = rawValue;
      } else if (argument === "--error-log") {
        if (rawValue.trim() === "") usageError("--error-log 不能为空");
        options.errorLog = rawValue;
      } else if (argument === "--tools") {
        if (rawValue.trim() === "") usageError("--tools 不能为空");
        options.tools = rawValue;
      } else if (argument === "--effort") {
        // issue #798：值**不校验值域**（qwen 族与 GLM 族的合法清单不同，#788 parked）。
        // 空串照工单口径「视为未提供」——不是 usage error，也不是发一个空串。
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

    if (argument.startsWith("--")) {
      usageError(`未知参数：${argument}`);
    }
    if (prompt === undefined) {
      prompt = argument;
    } else {
      prompt = `${prompt} ${argument}`;
    }
  }

  if (seenOptions.has("--session") && options.continueSession === true) {
    usageError("--session 与 -c/--continue 互斥");
  }
  if (seenOptions.has("--session") && options.resumePicker === true) {
    usageError("--session 与 -r 互斥");
  }
  if (options.continueSession === true && options.resumePicker === true) {
    usageError("-c/--continue 与 -r 互斥");
  }

  // issue #391 R1：`--cwd` 就是「本次 run 的工作目录」⇒ 默认会话 id 也按它派生（否则会话前缀
  // 指向进程目录、run 却跑在另一个目录，`-c` 找回的会是「另一棵树」的会话）。显式 `--session`
  // 优先，一个字也不改。
  if (options.cwd !== undefined && !seenOptions.has("--session")) {
    options.session = defaultSessionId(options.cwd, { unique: true });
  }

  // issue #391 R2：`--require-deliverable` 单独用是**空转**——引擎只在
  // `typeof finalGuard === "function"` 时才跑 deliverables 闸门（`src/loop/termination.js`
  // 的 callFinalGuard 入口），没有 guard 就没有闸门。静默空转比报错更坏：用户以为自己已经
  // 要求了交付物，实际一个字都没核（这正是 #391 报的「旗标看起来能用、其实不生效」）。
  // 所以选**显式失败**（exit 1 + 点名两个旗标必须同用），而不是自动替用户装一个天真 guard——
  // 那会把「不带 --final-guard 的一次成功 chat ⇒ exit 4」这个既有承诺面改掉。
  if (
    (options.requireDeliverable === true
      || options.requireDeliverableContent === true
      || (options.deliverablePaths?.length ?? 0) > 0)
    && options.finalGuard !== true
    && process.env.ERIX_FINAL_GUARD?.trim() !== "1"
  ) {
    usageError(
      "--require-deliverable 必须与 --final-guard 同用（或设 ERIX_FINAL_GUARD=1）："
      + "交付物判据是拦 guard accept 的**闸门**，引擎只在 guard 存在时才核它；"
      + "单独用等于什么都不核（静默空转）。--require-deliverable-content 同理",
    );
  }
  // issue #391 R2：条数上限是**合计**的（布尔那条也占一个 `deliverables` 槽位，引擎看的是数组长度）。
  // 单条路径在解析时已挡过重复/空串，这里只补「合计超限」这一格。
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

  return { prompt, ...options };
}

function parseSkillsArgs(args) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { showHelp: true };
  }

  const options = {};
  const seenOptions = new Set();

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--skills-dir") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      const rawValue = args[index + 1];
      if (rawValue === undefined || rawValue.startsWith("--")) {
        usageError(`${argument} 缺少数值`);
      }
      if (rawValue.trim() === "") usageError("--skills-dir 不能为空");
      options.skillsDir = rawValue;
      index += 1;
      continue;
    }
    if (argument.startsWith("--")) {
      usageError(`未知参数：${argument}`);
    }
    usageError(`未知参数：${argument}`);
  }
  return options;
}

function parseMcpArgs(args) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { showHelp: true };
  }
  const options = {};
  const seenOptions = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--config") {
      if (seenOptions.has(argument)) {
        usageError(`参数重复：${argument}`);
      }
      seenOptions.add(argument);
      const rawValue = args[index + 1];
      if (rawValue === undefined || rawValue.startsWith("--")) {
        usageError(`${argument} 缺少数值`);
      }
      if (rawValue.trim() === "") usageError("--config 不能为空");
      options.configPath = rawValue;
      index += 1;
      continue;
    }
    usageError(`未知参数：${argument}`);
  }
  return options;
}

// issue #1060（M3）：原先此处的手拼工具面函数已删——工具面装配只剩 `assembleToolSurface` 一处（见调用点）。
// issue #1211：MCP 已只做宿主工具源——`createMcpScenes` 适配出一批场景（一 server 一个），
// 由 `assembleCliScenes` 的 `mcpScenes` 参数直接 register（不再包成单一 `mcp` 代理 part）。

function skillDirectoryLabels(skillsDir) {
  if (skillsDir !== undefined) {
    return [path.resolve(process.cwd(), skillsDir)];
  }
  return [
    path.join(homedir(), ".erix", "skills"),
    path.join(process.cwd(), ".erix", "skills"),
  ];
}

async function runSkills({ skillsDir }) {
  const options = { cwd: process.cwd(), skillsDir };
  const discovered = discoverSkills(options);
  const loaded = await loadAllSkills(options);
  const built = await buildSkillTools({
    ...options,
    builtinNames: [
      "readFile", "tree", "edit", "writeFile", "glob", "exec",
      ...(defaultSqliteAvailable() ? ["sqlite_query"] : []),
      "recall_read", "recall_ask",
    ],
  });
  const errorsByDir = new Map(built.errors.map((item) => [item.dir, item]));
  const skillsByDir = new Map(loaded.skills.map((skill) => [skill.dir, skill]));

  console.log("技能目录：");
  for (const directory of skillDirectoryLabels(skillsDir)) {
    console.log(`  - ${directory}`);
  }
  console.log("发现的 skill：");
  if (discovered.length === 0) {
    console.log("  （无）");
  } else {
    for (const candidate of discovered) {
      const skill = skillsByDir.get(candidate.dir);
      const error = errorsByDir.get(candidate.dir);
      if (error) {
        console.log(`  - ${candidate.id}（${candidate.dir}）：加载失败`);
      } else {
        console.log(
          `  - ${skill.skillId}（${candidate.dir}）：工具 ${skill.tools.length}`,
        );
      }
    }
  }

  console.log("errors：");
  if (built.errors.length === 0) {
    console.log("  （无）");
  } else {
    for (const item of built.errors) {
      console.log(`  - ${item.skillId}（${item.dir}）：${item.error}`);
    }
  }
}

async function runMcp({ configPath }) {
  let config;
  try {
    config = loadMcpConfig(configPath, process.cwd());
  } catch (error) {
    console.error(`错误：${error?.message ?? String(error)}`);
    process.exitCode = 1;
    return;
  }
  if (!config) {
    console.log("未找到 MCP 配置文件（~/.erix/mcp.json 或当前目录 .mcp.json）");
    return;
  }

  console.log("MCP server 配置：");
  // issue #1211（评审回退修复）：`erix mcp` 是**纯状态命令**——走不连接的 `createMcpStatus`
  //（只读连接状态、绝不 `tools/list`/spawn），与旧 proxy 的 `status()` 同口径。旧行为不建
  // 连接，故这里也不 `closeAll`（不会拉起 server ⇒ 无事可关）。
  const mcp = createMcpStatus({ mcpConfigPath: configPath, cwd: process.cwd() });
  if (mcp.error) {
    console.error(`错误：MCP 配置损坏：${mcp.error?.message ?? String(mcp.error)}`);
    process.exitCode = 1;
    return;
  }
  if (mcp.servers.length === 0) {
    console.log("  MCP 配置中没有可用的 server");
    return;
  }
  const status = mcp.status();
  for (const server of mcp.servers) {
    const state = status[server] ?? "idle";
    console.log(`  - ${server}：${state}`);
  }
}

/**
 * 解析 `erix transcript` 的参数（issue #928）。
 *
 * store 目录缺省与 chat 一致（`~/.erix/transcripts`）——**不新造配置入口**，
 * 只复用现成的 `--dir` 语义与缺省值。
 *
 * @param {string[]} args `args.slice(1)`
 */
function parseTranscriptArgs(args) {
  const parsed = {
    runId: "",
    dir: join(homedir(), ".erix", "transcripts"),
    json: false,
    showHelp: false,
  };
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-h" || arg === "--help") {
      parsed.showHelp = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--dir") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) {
        usageError("--dir 需要一个路径值");
      }
      parsed.dir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--dir=")) {
      parsed.dir = arg.slice("--dir=".length);
      continue;
    }
    if (arg.startsWith("-")) {
      usageError(`未知参数：${arg}`);
    }
    positional.push(arg);
  }
  if (parsed.showHelp) return parsed;
  if (positional.length === 0) usageError("erix transcript 需要 <runId>");
  if (positional.length > 1) usageError(`多余的参数：${positional.slice(1).join(" ")}`);
  parsed.runId = positional[0];
  return parsed;
}

function oneLine(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

/** 把显示投影（`DisplayTurn[]`）渲染成人能读的纯文本。 */
export function formatTranscriptText(turns) {
  const lines = [];
  for (const turn of turns) {
    const roundLabel = Number.isInteger(turn.round) ? `#${turn.round}` : "#?";
    const ts = typeof turn.ts === "string" && turn.ts !== "" ? ` ${turn.ts}` : "";
    lines.push(`${roundLabel} [${turn.role}]${ts}`);
    if (turn.folded === true) lines.push("  (折叠摘要)");
    if (typeof turn.reasoning === "string" && turn.reasoning !== "") {
      lines.push(`  思考：${oneLine(turn.reasoning)}`);
    }
    if (typeof turn.text === "string" && turn.text !== "") {
      for (const textLine of turn.text.split("\n")) lines.push(`  ${textLine}`);
    }
    for (const call of turn.toolCalls ?? []) {
      let line = `  → ${call.name}`;
      if (call.argsSummary) line += `(${oneLine(call.argsSummary)})`;
      if (call.resultPreview) line += ` = ${oneLine(call.resultPreview)}`;
      if (call.isError === true) line += " [error]";
      if (typeof call.durationMs === "number") line += ` (${call.durationMs}ms)`;
      lines.push(line);
    }
    lines.push("");
  }
  return lines.join("\n").replace(/\s+$/, "");
}

/**
 * `erix transcript <runId>` 的实现（issue #928）：读 store → 投影 → 打印。
 *
 * 投影实现已从 `src/index.js` 公共面搬进 `bin/display/projection.js`，本命令是它
 * 在包内的**真实消费者**（否则搬迁就是 `bin/` 里的孤儿）。runId 不存在时抛
 * `CliError`（**不新造退出码**，复用「会话不存在」= exit 1），错误文案点名 runId。
 *
 * @param {{runId:string, dir:string, json:boolean, output?:{log:Function}}} options
 * @returns {Promise<object[]>} 投影结果（供测试直接对比）
 */
export async function runTranscript({ runId, dir, json = false, output = console }) {
  const store = createFileTranscriptStore({ dir });
  const records = await store.load(runId);
  if (records.length === 0) {
    throw new CliError(
      `找不到 runId=${runId}：${dir} 下没有它的非空 transcript`
      + `（可用 erix chat -r 列出可续跑的会话，或 --session <完整 id>）。`,
    );
  }
  const projection = projectTranscriptForDisplay(records);
  if (json) {
    output.log(JSON.stringify(projection, null, 2));
  } else {
    output.log(formatTranscriptText(projection));
  }
  return projection;
}

// ---------------------------------------------------------------------------
// issue #673：折叠事实的**展示层**。
//
// 现场：issue #657 已经让 `compactionStats[].strategyName` / `type: "compaction"` 事件说出
// 「实际执行折叠的那一层」，#661 已经让摘要器失败响亮失败——但 CLI 一个字都不显示
// （`grep -c strategyName bin/cli.js` 曾经是 `0`）。本片只补**展示/留痕**，不改引擎事实：
//   · 终局 stdout 一行机器可读的折叠摘要（`formatCompactionFoldSummary`）；
//   · 运行中的即时提示走 **stderr**（`formatCompactionEventLine` / `formatCompactionFallbackEventLine`），
//     不写 stdout，免得污染 `--stream` 的终稿字节流；
//   · 同一批事件送进 `judge.log`（`createRunEventHandlers`），与 `run_outcome` 同生命周期。
// 三条硬纪律：① **无事实 ⇒ 无行**（零折叠 / 没有策略名时输出逐字不变）；② 不造数（拿不到就少写一个
// key，而不是写 0 或占位值）；③ 展示层失败不得把已完成的 run 变 failed（写 stderr 吞错，与 judge.log
// 写入器同一条纪律）。
// ---------------------------------------------------------------------------

/** 终局折叠摘要行的固定前缀（人类可读 + 机器可 grep）。 */
const FOLD_SUMMARY_PREFIX = "=== 折叠 ===";

/**
 * 终局折叠摘要行（issue #673）：只从 `result.compactionStats` 的**真实折叠事实**取数。
 *
 * 形状（`key=value`，固定前缀，便于脚本 grep）：
 * `=== 折叠 === strategy=fold-llm folds=1 foldedRounds=2 tokens=11143->8332`
 *
 * 口径：
 *   · `strategy` = 真正执行过折叠的策略名，按首次出现顺序去重、逗号分隔（**不重排**——顺序本身就是
 *     事实：先折的是谁）；
 *   · `folds` = `compacted === true` 的统计条数（一次折叠一条）；
 *   · `foldedRounds` = 这些折叠各自折掉的轮数之和；
 *   · `tokens` = 首条有效折叠的 `tokensBefore` -> 末条有效折叠的 `tokensAfter`。
 *     这里**故意不写** `rounds=<first>-><last>`：`compactionStats` 里没有「这一折发生时总共有几轮」
 *     这个事实，凑出来的数字就是造假；能如实说出的是 `foldedRounds`。
 *
 * @param {Array<Record<string, unknown>>|undefined} compactionStats `result.compactionStats`
 * @returns {string|null} 没有真实折叠、或引擎说不出策略名时返回 `null`（调用方据此保持输出逐字不变）
 */
export function formatCompactionFoldSummary(compactionStats) {
  if (!Array.isArray(compactionStats)) return null;
  const folds = compactionStats.filter((stat) => stat?.compacted === true);
  if (folds.length === 0) return null;
  const strategies = [];
  for (const stat of folds) {
    const name = typeof stat.strategyName === "string" ? stat.strategyName.trim() : "";
    if (name !== "" && !strategies.includes(name)) strategies.push(name);
  }
  // 「说不出谁折的」不是「折叠没发生」，但一行不带 strategy 的摘要会被读成配置项原文 ⇒ 宁可不打。
  if (strategies.length === 0) return null;
  const foldedRounds = folds.reduce(
    (total, stat) => total + (Number.isSafeInteger(stat.foldedRounds) ? stat.foldedRounds : 0),
    0,
  );
  const tokensBefore = folds[0]?.tokensBefore;
  const tokensAfter = folds[folds.length - 1]?.tokensAfter;
  const parts = [
    FOLD_SUMMARY_PREFIX,
    `strategy=${strategies.join(",")}`,
    `folds=${folds.length}`,
    `foldedRounds=${foldedRounds}`,
  ];
  if (Number.isFinite(tokensBefore) && Number.isFinite(tokensAfter)) {
    parts.push(`tokens=${tokensBefore}->${tokensAfter}`);
  }
  return parts.join(" ");
}

export async function runChat(options = {}) {
  const runId = options.session ?? defaultSessionId(options.cwd ?? process.cwd(), { unique: true });
  const notesDir = resolveNotesDir(options.notesDir);
  // Notes scope is explicit throughout the CLI path; avoid mutating process
  // globals so concurrent runChat calls cannot restore each other's env.
  try {
    return await runChatWithNotes({
      ...options,
      _notesRunId: runId,
      _notesDir: notesDir,
      _notesStore: options.notesStore,
    });
  } catch (error) {
    // issue #1211 评审③：初始化阶段（如 --tools 白名单 usageError）在 run 收尾之前抛错时，
    // 也要清掉 createMcpScenes 已拉起的 MCP 子进程（closeAllMcpServers 幂等，正常路径已清则空操作）。
    await closeAllMcpServers();
    throw error;
  }
}

async function runChatWithNotes({
  prompt,
  configPath,
  skillsDir,
  compactBudget,
  maxRounds,
  reflection,
  finalGuard,
  finalGuardMaxRetries = 2,
  requireDeliverable,
  requireDeliverableContent,
  deliverablePaths,
  timeoutMs,
  stream,
  completion,
  idleTimeout = DEFAULT_IDLE_TIMEOUT_SECONDS,
  idleRetryBudget = DEFAULT_IDLE_RETRY_BUDGET_SECONDS,
  idleLog = (line) => console.error(line),
  session,
  sessionExplicit,
  cwd: cwdOption,
  dir = join(homedir(), ".erix", "transcripts"),
  judgeLog,
  errorLog,
  tools: toolsAllowlist,
  noNotes = false,
  noTodo = false,
  // issue #716：项目约定（`<cwd>/AGENTS.md`）注入默认**开**，`--no-agents` 关掉。
  // `noticeLog` 是留痕行的写出口（io 缝，不是旗标）：测试注入它来断言「注入真的发生了」。
  noAgents = false,
  noticeLog = (line) => console.error(line),
  // issue #617 P2：派生工具（**默认关**）与它的三个旋钮。
  // `delegationDir` / `delegateNotify` 是给测试与嵌入方留的口（不是新旗标）。
  // issue #798：`--effort <值>`（思考强度）。非法值不在这里挡（#788 parked），空串视为未提供。
  effort,
  delegate = false,
  delegateMaxChildren,
  delegateTimeoutMs,
  delegationDir,
  delegateNotify,
  provider: providerOverride,
  config: configOverride,
  toolOutput = console.log,
  loop: loopOverride,
  _notesRunId,
  _notesDir,
  _notesStore,
  _assemblyRoot,
}) {
  const cwd = cwdOption ?? process.cwd();
  const runId = _notesRunId ?? session ?? defaultSessionId(cwd, { unique: true });
  const explicitSession = sessionExplicit ?? session !== undefined;
  const loadedConfig = configOverride ?? await loadCliConfig({ configPath, effort });
  // issue #898：折叠恒由 LLM 完成，`--compaction` / `config.compaction` 已删除，
  // CLI 不再注入策略名——`buildCompactionContext` 走默认 `fold-llm`。
  const config = loadedConfig;
  // issue #798：思考强度的三通道裁决（旗标 > env > slot）。配置面（`loadCliConfig`）已带着
  // `reasoningEffort` 回来；宿主直接注入 `config` 时那里没有这一格，就在**入口处**用同一个
  // `resolveReasoningEffort` 现算——同一个函数、同一个次序，两条路不可能给出不一致的优先级。
  const reasoningEffort = config.reasoningEffort
    ?? resolveReasoningEffort({ flag: effort, slot: config.reasoning_effort });
  // 只有**旗标/env** 的值才注进请求通道；slot 的值照旧走 provider 构造参数（观测面因此分得清
  // 「本次覆盖」与「配置文件」——判据 ① 的全部内容）。
  const cliEffort = cliReasoningOverride(reasoningEffort);
  // 有事实才出声（与统计行同口径）：三处都没配 ⇒ 一行都不打，也不打「未设置」噪声。
  if (reasoningEffort.value !== undefined && reasoningEffort.label !== undefined) {
    noticeLog(
      `[reasoning_effort] 本次值=${reasoningEffort.value} 来源=${reasoningEffort.label}`
      + "（优先级 --effort > LLM_KIT_REASONING_EFFORT > slots.default.reasoning_effort；"
      + "实际发出的值看轮记录 sentRequestParams，GLM 的 none→low 会在统计行里现形）",
    );
  }
  const maxTokens = config.maxOutputTokens;
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw new CliError("chat 需要提供 prompt，例如：erix chat \"你好\"");
  }

  // issue #441：两个**流式**静默相位截止（firstByte / streamIdle）按 `--idle-timeout` 派生——它们到点抛的是
  // **可重试**的 `timeout`，于是「流式静默」落到既有重试通道上，而不是被 idle 的不可重试 abort 收尾。
  // **非流式那条 `requestTimeoutMs` 故意不派生**：它量的是整段生成时间，派生成 `⌊idle×3/4⌋` 会把默认配置下
  // `[225s, 300s)` 这条以前成功的带变成必死带（实测 240s 请求：接线前 `end_turn`、派生后 225.21s 被杀）。
  // 非流式截止因此**保持 legacy**（下面的 `timeoutMs`，默认 300s）；非流式静默的正解是 #433 fix 1。
  // 取值关系与实测数见 bin/provider-timeouts.js 头注释。
  const providerPhaseTimeouts = resolveProviderPhaseTimeouts({
    idleSeconds: idleTimeout,
    config,
    warn: (line) => console.error(line),
  });
  const provider = withCliReasoningEffort(providerOverride ?? createOpenAIProvider({
    ...config,
    endpoint: config.endpoint,
    apiKey: config.apiKey,
    model: config.model,
    ...providerPhaseTimeouts,
    timeoutMs: config.timeout ?? 300_000,
    maxTokens,
  }), cliEffort);
  const assemblyRoot = _assemblyRoot ?? createCliAssemblyRoot({
    dir,
    runId,
    notesDir: _notesDir,
    notesStore: _notesStore,
    errorLog: errorLog ?? process.env.ERIX_ERROR_LOG,
  });
  const {
    archiveDir,
    diagnostics,
    notesDir,
    notesStore,
    store,
  } = assemblyRoot;
  const existingRecords = await store.load(runId);
  // issue #168 M1：显式 `--session <id>` 是会话恢复的唯一入口，id 打错时不能静默开新会话——
  // 静默新建会让用户以为在续跑旧会话（实测 0 行提示）。判定用「显式传入的 sessionExplicit」
  // 而不是 `explicitSession` 兜底值：宿主/测试直接给 `session` 而不带该旗标时，命名一个新会话
  // 是正常用法（repl 同理），不在本单收缩范围。
  // issue #326（wo-D）：这里的判据**故意仍是「行数」**而不是「正文条数」。账本里现在有三类
  // 引擎事实行（`:control:` / `:fold:` / `:ttl:`），一份只有事实行的 transcript 也是真会话：
  // 引擎 resume 正是靠这些行重建折叠/TTL 状态，`appendUserTurn` 会把新用户轮接上去（实测不崩）。
  // 把它改成「至少一条正文消息」会让 `-c/--session` 对这种账本报「会话不存在」——假报错。
  // 「多少条消息」的口径在 bin/session-scan.js#conversationMessages，别用这里的行数。
  if (sessionExplicit === true && existingRecords.length === 0) {
    throw new CliError(
      `会话不存在：${runId}（${dir} 下没有它的非空 transcript）。`
      + `\n可用 erix chat -r 列出本目录可续跑的会话，或 --session <完整 id> 传完整 id；`
      + `不带 --session 则是新建会话（默认 id 形如 <目录名>-<sha256(目录)[:8]>-<随机后缀>）。`,
    );
  }
  const resume = explicitSession && existingRecords.length > 0;
  if (resume && existsSync(join(dir, `${safeRunId(runId)}.snapshot.json`))) {
    process.stderr.write(
      "[erix] 忽略旧版本写下的 run snapshot（本版本不再读写快照）；"
      + "从账本恢复，被中断那一轮的尾部正文可能丢失。该文件可以删掉。\n",
    );
  }
  if (resume) {
    // issue #97：预写入 user 轮收敛为引擎能力 appendUserTurn（round 推导、
    // dedupKey 唯一性与幂等判据由引擎负责，宿主不再手搓记录）。
    await appendUserTurn(store, { key: runId, text: prompt });
  }
  // issue #69：--no-todo / ERIX_NO_TODO=1 —— 彻底关：内置 todo 四工具不注册、
  // 系统提示不再含 todo、用户级 todo skill 经 excludeSkillIds 一并排除。
  const todoDisabled = noTodo === true || process.env.ERIX_NO_TODO?.trim() === "1";
  // issue #433 T0：exec 天花板按 idle 收口（install 档 300s 与 chat 默认 idle 300s 同值时，
  // idle 起点更早 ⇒ 那条「命令超时」事实上不可达）。口径与日志文案都在 resolveExecCeiling 里。
  // issue #433 fix 4：显式 `ERIX_EXEC_TIMEOUT_MS` 现在**也会**被收敛（`min(exec, idle − 60s)`）并打
  // loud 日志——不启动即报错（bench 两臂就是 exec==idle，硬报错会把现成调用打断），判据是
  // 「终局不得是 idle_timeout」。日志走 `idleLog`（测试可注入，缺省 stderr）。
  const execCeilingMs = resolveExecCeiling(idleTimeout, { warn: (line) => idleLog(line) });
  // 统计行的思考分解（issue #798 判据 3）：从**轮记录**取事实，没事实就不打那一项。
  const reasoningStats = createReasoningEffortStats();
  const resolvedMaxRounds = resolveMaxRounds(maxRounds);
  // issue #617 P2：`delegate` **默认关**，只有显式 `--delegate` 才装配。
  // 装配点在这里（不是 `createCliTools` 里）：子 run 怎么跑是宿主的事，`bin/tools.js` 只负责
  // 「装不装 + 把注入的 execute 接进统一的 executeTool 面」。
  // 名册目录缺省 `~/.erix/delegation/`（`ERIX_DELEGATION_DIR` 或编程式 `delegationDir` 可覆盖）。
  // `notify` 是父侧唤醒通道：后台子 run 完成时库调它，CLI 打到 stderr（不污染 stdout 终稿）。
  const delegateEnabled = delegate === true;
  const delegateAssembly = delegateEnabled
    ? createCliDelegation({
      // 模型名只能来自配置（AGENTS §8）：未指定时用父 run 这个 provider，指定时按同一槽位另造一个。
      buildProvider: (modelOverride) => withCliReasoningEffort(
        // issue #798：两个分支都要过同一层包装——同名模型复用已包的 `provider`（包装对同一值
        // 幂等），换模型的子 run 走新造的那个。否则「旗标只管父 run」会静默漂成「子 run 另一个值」。
        modelOverride === undefined || modelOverride === config.model
          ? provider
          : createOpenAIProvider({
            ...config,
            model: modelOverride,
            ...providerPhaseTimeouts,
            timeoutMs: config.timeout ?? 300_000,
            maxTokens,
          }),
        cliEffort,
      ),
      config,
      cwd,
      todo: !todoDisabled,
      notesDir,
      rosterDir: resolveDelegationDir(delegationDir),
      maxChildren: delegateMaxChildren ?? DEFAULT_DELEGATE_MAX_CHILDREN,
      defaultDeadlineMs: delegateTimeoutMs ?? DEFAULT_DELEGATE_TIMEOUT_MS,
      maxRounds: resolvedMaxRounds,
      notify: delegateNotify ?? ((line) => console.error(line)),
      // issue #630 S1（C）：父的 `--tools` 白名单下传给子 run（子的权限只能等于或小于父）。
      // 与下面父侧 `filterToolsByAllowlist` 同源：同一个字符串，同一套 onUnknown 文案。
      toolAllowlist: toolsAllowlist,
      // issue #630 S2（D）：存活谓词（真 `process.kill(pid, 0)`）。没有它，两个并发 CLI 会话共用
      // 同一个名册目录（缺省 `~/.erix/delegation/`）时，本进程一次 `status` 就会把另一个会话养着的
      // 活子改写成 `interrupted`。
      isProcessAlive,
      // issue #630 S2（F）：父的显式 `--compact-budget` 必须下传给子 run。
      ...(compactBudget === undefined ? {} : { compactBudget }),
    })
    : undefined;
  const cliTools = createCliTools({
    cwd,
    todo: !todoDisabled,
    delegate: delegateEnabled,
    ...(delegateAssembly === undefined ? {} : { delegateTool: delegateAssembly }),
    execCeilingMs,
  });
  const notesDisabled = noNotes === true || process.env.ERIX_NO_NOTES?.trim() === "1";
  // 用户级 notes skill 经 excludeSkillIds 排除：notes 装配统一走工厂，否则会出现两套同名 note_* 工具
  // （bundled notes skill 已于 v0.11.0 退役，见 issue #61）。
  // todo 关闭时用户级 todo skill 同样经 excludeSkillIds 排除（内置实现与 skill 不同名共存会双份）。
  // issue #1211：MCP 只做宿主工具源——先把每个 server 适配成场景（一 server 一个，async：
  // 要逐 server `tools/list` 才知道工具名）。适配后的工具名进 `builtinNames`，技能不得覆盖它们。
  // 配置读取失败 / 单 server 失败都不打死会话：走 stderr 告警（沿用旧「MCP 配置损坏」文案）。
  const mcp = await createMcpScenes({ mcpConfigPath: configPath, cwd });
  if (mcp.error) {
    console.error(`MCP 配置损坏：${mcp.error?.message ?? String(mcp.error)}`);
  }
  for (const failure of mcp.errors) {
    console.error(`MCP server "${failure.server}" 已跳过：${failure.message}`);
  }
  const skillSurface = await buildSkillTools({
    cwd,
    skillsDir,
    excludeSkillIds: ["notes", ...(todoDisabled ? ["todo"] : [])],
    // issue #1211：去掉固定 "mcp"；把适配后的工具名加进保留名（技能不能覆盖外部工具）。
    builtinNames: [...cliTools.tools.map((tool) => tool.name), ...mcp.scenes.flatMap((scene) => scene.definitions.map((def) => def.name)), "note_take", "note_read", "note_list", "note_forget", "recall_read", "recall_ask", "scene_tools"],
    // issue #1097（M3）：一技能一场景；issue #1103：`auto` 按**整份 schema 的 token**（>2,000 ⇒ deferred）
    // 判 direct/deferred——工具个数不再参与判定。
    perSkillScenes: true,
    exposure: "auto",
  });
  // 同名 skill 工具冲突：内置实现优先，skill 版本被忽略，此处一次性告警（issue #65）。
  warnBuiltinToolConflicts(skillSurface.errors);
  // --no-notes / ERIX_NO_NOTES：不装配工厂（用户级 notes skill 仍经 excludeSkillIds 排除，对外行为等价）。
  const notesAssembler = notesDisabled || !notesStore
    ? undefined
    : createBuiltinNotesTools({ runId, notesDir, notesStore });
  // ADR-018 D7/D8：lifecycle 只有 onRunComplete；CLI 自身是宿主——收尾后
  // 按会话时钟清理过期笔记 scope（transcript 超 30 天无活动的 session，
  // 其笔记随 transcript 过期一起清理；维护失败静默，不影响主流程）。
  const purgeExpiredNotes = () => {
    if (notesDisabled || !notesStore) return;
    purgeInactiveNoteScopes({
      notesDir,
      sessionActivityFile: (scopeRef) => path.join(dir, `${scopeRef}.jsonl`),
    });
  };
  // issue #1211：`mcp` 场景已在上面 `createMcpScenes`（builtinNames 之前）产出，这里不再另建代理。
  // issue #1060（M3）：工具面装配唯一入口。part 顺序与旧手拼函数的 definitions 顺序一致
  //（cli → skill → notes → recall → mcp scenes → scene_tools），因为名字天然不相交（skill 已按 builtinNames 去重），“先到者赢”
  // 不触发，于是注册面逐字不变（golden 钉着）。
  // issue #1095（M3）：工具面改走**场景分配层**（`assembleCliScenes` 把各源包成场景后 register 进
  // store，再按 selected 装配）。selected = 现有全部 id ⇒ 行为与旧手拼 parts 逐字一致（golden 钉着）。
  // part 顺序 cli → skill → notes → recall → mcp scenes 在 `assembleCliScenes` 里以 selected 顺序保住，“先到者赢”
  // 不触发（名字天然不相交），注册面逐字不变。
  // issue #1194：回忆工具（recall_read / recall_ask）挂进 CLI 默认工具面——折叠了要能回忆。
  // 账本读口口径 = `() => store.load(runId)`（与 pi-extension 一致）；两个都是 createScene 产出，
  // 交给 assembleCliScenes 排在 notes 之后、MCP server 场景之前。
  const readLedgerRows = () => store.load(runId);
  const recallScenes = [
    createBuiltinRecallTools({ readLedgerRows }),
    createRecallAskTool({ readLedgerRows }),
  ];
  const { store: toolStore, surface: toolSurface, selected: toolSelected } = assembleCliScenes({ cliTools, skillScenes: skillSurface.scenes, notesAssembler, recallScenes, mcpScenes: mcp.scenes, enableSceneTools: true });
  // issue #1060（M3 评审 N3）：装配留痕（重名 / part 缺 executeTool / 非法 name）不能没人看：
  // 逐条 stderr 告警，不抛（装配器自已是“留痕而非静默”口径，不因一个坏 part 打死整场）。
  for (const issue of toolSurface.errors) {
    console.error(formatToolSurfaceError(issue));
  }
  // issue #261213-02 F1：`--tools` 白名单的「已知全集」用**完整工具清单**（含 deferred 与 scene_tools），
  // 而不是首轮的 `toolSurface.tools()`（只有 direct + 已装载）——否则只允许某个 deferred 工具时会被
  // 当未知工具过滤掉、过滤后为空直接 usageError。清单取已装配 store 里选中场景的全部 definitions。
  const fullToolCandidates = collectAssembledToolDefinitions(toolStore, toolSelected);
  const combinedTools = {
    tools: toolSurface.tools(),
    // issue #1060（M3 评审 F2）：CLI 的「未知工具」是**抛** `未知工具：${name}`（不是 registry 的返回
    // 文案）——与 `createCliTools` 共用 `createCliExecuteTool` 同一份实现，不再默默改成返回字符串。
    executeTool: createCliExecuteTool(toolSurface),
  };
  // --tools 白名单：未知名字 stderr 警告并忽略；过滤后为空 → usageError
  let tools;
  try {
    tools = {
      ...combinedTools,
      tools: filterToolsByAllowlist(combinedTools.tools, toolsAllowlist, {
        onUnknown: (message) => console.error(message),
        knownCandidates: fullToolCandidates,
      }),
    };
  } catch (error) {
    usageError(error?.message ?? String(error));
  }
  // issue #261213-02 F1：白名单把 scene_tools 滤掉、而目录段非空（还有未装载 deferred）⇒ stderr 告警。
  warnLazyLoadDisabled({ toolsAllowlist, surface: toolSurface, write: (message) => console.error(message) });
  // issue #1194（二轮用户拍板）：端口接线看**最终工具面**（过了 --tools 白名单后的名称集合）——
  // 只要 `recall_ask` 在最终面上就接 `recallProvider`（`--tools recall_ask` 不该恒 unavailable）；
  // 只留 `recall_read` 不需要端口（不接）。
  const finalToolNames = new Set((tools.tools ?? []).map((tool) => tool.name));
  const recallAskMounted = finalToolNames.has("recall_ask");
  // issue #1194 评审 B2：`capabilities.ports.recallProvider` 校验只认「函数 / 带 chat 的对象」，
  // 而引擎顶层 provider 支持 chatStream-only（orchestrator 摘要就用 `provider.chat ?? chatStream` 兜底）。
  // 故派生一个端口：有 chat 直接用 provider；只有 chatStream 就适配成函数端口；两者都无 ⇒ undefined（不接）。
  const recallProviderPort = typeof (/** @type {any} */ (provider))?.chat === "function"
    ? provider
    : (typeof (/** @type {any} */ (provider))?.chatStream === "function"
      ? (request) => (/** @type {any} */ (provider)).chatStream({ ...request, onDelta: () => {} })
      : undefined);
  // issue #682：恢复提示的开关与预算同源（旗标 > 配置叶子 > 窗口派生 > 关闭），
  // 不再自己拼 `compactBudget !== undefined || config.contextWindowTokens` 那半套次序。
  const compactionBudgetEnabled = resolveCompactionBudget(config, compactBudget).budgetTokens !== undefined;
  const baseContext = buildCompactionContext(
    config,
    compactBudget,
    compactionBudgetEnabled
      ? ({ foldedPayload }) => buildCaptureRecoveryHint({
        archiveDir,
        foldedPayload,
        store,
        runId,
        noteTools: noteToolSurface(tools.tools),
      })
      : undefined,
    ({ content }) => buildCaptureStub({ content }, { noteTools: noteToolSurface(tools.tools) }),
  );
  const context = baseContext;
  // issue #433 fix 1：判死之后从账本续跑的重试账本（预算 + 次数双闸；记账见 bin/idle.js）。
  const idleRetry = createIdleRetryState({ budgetMs: idleRetryBudget * 1000 });
  let idle = createIdleTimeout(idleTimeout);
  const executeTool = wrapExecuteTool(tools.executeTool, {
    output: toolOutput,
    getToolMetadata: cliTools.getLastToolMetadata,
    returnMetadata: true,
  });
  const resolvedFinalGuard = resolveFinalGuard(
    finalGuard,
    runId,
    archiveDir,
    notesDir,
    notesStore,
    store,
    // issue #746（B2）：guard 打回文案里的取回指针要知道笔记工具在不在场上。`tools` 是过了
    // `--no-notes` / `ERIX_NO_NOTES` / `--tools` 之后的真面。
    noteToolSurface(tools.tools),
  );
  // judge 决策日志默认跟随 run 归档（与工具捕获同目录）；--judge-log / ERIX_JUDGE_LOG 可覆盖。
  // issue #165：注入路径与默认路径共用下面同一个写入器 appendJudgeLogRecord，两类记录
  // （judge 决策 + run 级 outcome 汇总）因此逐字段同形，不存在“走默认路径才多字段”的分叉。
  const judgeLogPath = judgeLog ?? process.env.ERIX_JUDGE_LOG ?? path.join(archiveDir, "judge.log");
  // issue #165：run 终局的 `run_outcome` 汇总记录也落同一个 judge.log，使「judge 决策 ↔ run
  // 终局」在同一文件内按 runId join（per-model 校准指标不需第二条档案）。引擎现状「宿主 onEvent
  // 抛错是 fatal 的」（#173），而写入器内部已吞错，不会把已跑完的 run 带成 failed。
  // issue #441：`onEvent` **总是**注册（此前只在 judge-log 可写时注册），`attempt` / `recovering`
  // 要喂 idle 表（重试本身是进展；不喂的话退避期会被默认 300s 窗口打断）。
  // issue #673：折叠事件也走这条出口——`compaction` / `compaction_strategy_fallback` 落 judge.log，
  // 并在 stderr 打一行即时提示（只加渠道，不改事件 payload；出口本体见 `createRunEventHandlers`）。
  const { appendJudgeLogRecord, onEvent } = createRunEventHandlers({
    judgeLogPath,
    touchIdle: () => idle?.touch(),
  });
  // issue #1169：`--stream` 时给 recovering 打一行重试分隔提示（流式观察者现在实时派发，
  // 失败尝试的碎片会先到达宿主，这里用一行 stderr 分隔它们与下一次尝试）。
  const streamOnEvent = stream
    ? (event) => {
      if (event?.type === "recovering") {
        process.stderr.write(`\n[retrying attempt ${event.attempt}/${event.maxAttempts}]\n`);
      }
      onEvent(event);
    }
    : onEvent;
  const onJudge = appendJudgeLogRecord;

  // issue #716：装配收进 `bin/system-prompt.js`（与 `erix repl` 同一份实现）。差别只有两处：
  // chat 末尾多一句「每轮先声明计划」；项目约定注入默认开、`--no-agents` 关。
  const { systemPrompt, notice: projectInstructionsNotice } = buildCliSystemPrompt({
    cwd,
    todo: !todoDisabled,
    delegate: delegateEnabled,
    archiveDir,
    planDirective: true,
    agents: noAgents !== true,
    // issue #746（B1）：`tools` 是 `--no-notes` / `ERIX_NO_NOTES` / `--tools` 都过了一遍的**真工具面**。
    // 提示词里那些 `note_take` / `note_list` / `note_read` 指令从此看它脸色：不在面上就一句不提。
    tools: tools.tools,
  });
  // 注入的留痕行：transcript 不落 system，不打印这一行就没人能证明注入真的发生了。
  if (projectInstructionsNotice !== null) noticeLog(projectInstructionsNotice);

  // issue #498 S5：这一块按**规位**书写（数据 ⇒ `config.*`、宿主回调 ⇒ `capabilities.hooks.*`、
  // 交付物判据 ⇒ `capabilities.checks.deliverables`、壳内端口 ⇒ `capabilities.ports.*`）。
  // 顶层扁平键**仍然被引擎接受**（0.26 已发布面，S5 不撤任何键），CLI 只是不再用它。
  // 铁律：**同一个旋钮只写一侧**——这里没有任何一个键同时出现在扁平位与容器里，否则引擎会记一条
  // `config_override_conflict`（「一个旋钮两个真相来源」）。端口对象（`provider` / `store` /
  // `executeTool` / `signal` / `diagnostics` / `semanticStateProvider`）留在顶层位：`capabilities`
  // 只收壳内实现（S4c），没有它们的成员位。
  //
  // `context` 这一块**不能**整块进 `config.folding.context`：它混着函数值（`protectedMessage` /
  // `recoveryHint` / `stubFor`），`config` 子树必须过 JSON round-trip ⇒ intake 会当场拒。
  // `splitCompactionContext` 按**值的形态**拆两半（数据 → `config.folding.context`，函数 →
  // `capabilities.hooks`），口径与 S4c 的形态多态旋钮同源。
  const { data: compactionData, hooks: compactionHooks } = splitCompactionContext(context);
  // `reflection` 也是壳：`judge.provider`（一个 `{ chat }` 对象）按 S4c 的规位搬到
  // `capabilities.ports.judgeProvider`，其余函数值（如 `onReflection`）进 `capabilities.hooks`，
  // 剩下的数据留在 `config.run.reflection`。整块塞进 `config` 会被 intake 当场拒。
  const {
    data: reflectionData,
    hooks: reflectionHooks,
    judgeProvider,
  } = splitReflectionShell(resolveReflection(reflection, resolvedMaxRounds));
  // issue #386 切片 2 / #391 R2：`--require-deliverable`（默认关闭）——把机器判据交给引擎，
  // 闸门因此能在 guard 说 accept 之后仍然拒绝盖章。两种语义都留（见帮助文本）：
  //   裸用 ⇒ `createDeliverableChecks()`（「你说过要写的东西还在盘上吗」，读 fileWrites）；
  //   带值 ⇒ `createNamedDeliverableChecks(paths)`（「这次必须交付的这些文件在盘上吗」）。
  // 两个工厂都在 `bin/final-guard.js`，与 pi 扩展复用同一份判据本体。
  const deliverableCriteria = [];
  if (requireDeliverable === true) deliverableCriteria.push(...createDeliverableChecks());
  // issue #435：内容判据（可选、默认关）——「非空且整份不等于占位符」。
  if (requireDeliverableContent === true) {
    deliverableCriteria.push(...createContentDeliverableChecks());
  }
  if (deliverablePaths !== undefined && deliverablePaths.length > 0) {
    deliverableCriteria.push(...createNamedDeliverableChecks(deliverablePaths));
  }

  // `let`（不是 `const`）：issue #433 fix 1 的续跑会换一份 signal 并把 `resume` 置真（同一个对象
  // 的浅拷贝），其余字段逐字不动。⚠ 续跑改的也是**规位**（`config.run.resume`），别在顶层再写一份。
  let loopOptions = {
    // —————————— 能力面：端口对象（顶层位，`capabilities` 无此成员位） ——————————
    provider,
    store,
    diagnostics,
    // issue #433 T0：工具执行期**周期性喂表**（不是「返回后补一次」——那样长命令执行期间静默表
    // 一直在走，到点把整个 run 打死）。喂表有上限（install 档 exec 天花板），口径与理由见
    // bin/idle.js#withToolHeartbeat；返回后仍补一次 touch()，把工具尾部的静默一并抹平。
    // issue #433 fix 3：每次工具执行收尾时打一行「执行期喂过 idle 计时器 N 次」的日志（`idleLog`），
    // 这是验收原文要求的可观测证据（`N > 0` 才打，短命令不刷屏）。
    executeTool: (execution) => withToolHeartbeat(idle, async () => {
      const result = await executeTool(execution);
      idle?.touch();
      return result;
    }, { label: execution?.name, log: idleLog }),
    signal: idle?.controller.signal,
    // ADR-015：notes 小抄目录经 semantic 槽位注入 run-state 块（折叠时注入，正好对准失忆点）
    ...(notesAssembler === undefined ? {} : {
      semanticStateProvider: notesAssembler.semanticStateProvider,
    }),
    // issue #527：`tools` 是永久顶层面（第三站），与 provider / executeTool / store 同类。
    // 它不属 config（条目可以带函数成员），也不属 capabilities（引擎不调用这些成员）。
    // issue #1097（M2）：`tools` 改成**函数形态** ⇒ 引擎每轮重算，`scene_tools` 装载的 deferred 工具
    // 下一轮就进声明集。白名单在每轮重算上再套一遍（同一结果；未知名字已在装配期告警过一次）。
    tools: () => filterToolsByAllowlist(toolSurface.tools(), toolsAllowlist, { onUnknown: () => {}, knownCandidates: fullToolCandidates }),
    // issue #1097（M2）：目录段——每轮重算的 system 追加段（无 deferred 场景 ⇒ undefined ⇒ 不追加）。
    systemCatalog: () => renderSceneCatalog(toolSurface.scenes()),
    // —————————— 配置面：引擎校值并解释的数据 ——————————
    config: {
      input: {
        system: systemPrompt,
        initialUserMessage: prompt,
      },
      run: {
        runId,
        // issue #391 R1：`cwd` 是引擎的**纯透传**选项（只进 finalGuard/deliverables 的事实载荷）。
        // 不接的后果不是报错而是静默恒假：升级指南 §9 的判据 `path.join(cwd, "report.md")` 会拼成
        // `"undefined/report.md"`，每次 accept 都被闸门判成 `unverified:deliverables_failed`。
        cwd,
        resume,
        maxRounds: resolvedMaxRounds,
        reflection: reflectionData,
        completion: completion === false ? false : {
          signals: [
            "任务已完成",
            "已完成",
            "全部完成",
            "无需继续",
            "任务结束",
            "没有更多步骤",
            ...(Array.isArray(completion?.signals) ? completion.signals : []),
          ],
          // 模型连续 N 轮无工具调用才强制完成（默认 3）；
          // 之前写死 1 导致模型思考一轮没动手就被判定完成（benchmark 实测 9 个任务过早放弃）
          maxNoToolRounds: (() => {
            if (Number.isSafeInteger(completion?.maxNoToolRounds)
              && completion.maxNoToolRounds > 0) {
              return completion.maxNoToolRounds;
            }
            const raw = process.env.ERIX_NO_TOOL_ROUNDS?.trim();
            if (raw === undefined || raw === "") return 3;
            const value = Number(raw);
            return Number.isSafeInteger(value) && value > 0 ? value : 3;
          })(),
        },
        stream,
      },
      metadata: { task: prompt },
      tuning: { maxTokens },
      timing: {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        retry: {
          attempts: (() => {
            const raw = process.env.ERIX_RETRY_ATTEMPTS?.trim();
            if (raw === undefined || raw === "") return 2;
            const value = Number(raw);
            return Number.isSafeInteger(value) && value >= 0 ? value : 2;
          })(),
        },
      },
      folding: {
        ...(compactionData === undefined ? {} : { context: compactionData }),
        toolResultTtl: resolveToolResultTtl(config),
        toolResultFoldMinTokens: resolveToolResultFoldMinTokens(),
      },
      // ⚠ 只有真给了 guard 才写这个预算（与迁移前的形状逐字一致：没有 guard 时顶层连
      // `finalGuardMaxRetries` 都没有）。`finalGuard` 自己属能力面（值必须是函数）。
      guard: resolvedFinalGuard === undefined ? {} : { finalGuardMaxRetries },
    },
    // —————————— 能力面：宿主回调 / 交付物判据 / 壳内端口 ——————————
    capabilities: {
      hooks: {
        ...(resolvedFinalGuard === undefined ? {} : { finalGuard: resolvedFinalGuard }),
        ...(compactionHooks ?? {}),
        ...(reflectionHooks ?? {}),
        // issue #433 T0：`onDelta` **无条件**注册（此前是 `stream ? (chunk) => { touch; write } : undefined`）。
        // 理由：`--stream` 是 opt-in，默认 `erix chat` 不流式 ⇒ 两次轮边界（onRound / onToolResult）
        // 之间看门狗**没有任何字节级粒度**，「正在正常吐字但慢」与「真挂起」不可区分；喂表这件事
        // 不该由「要不要把字打到终端」决定。输出行为一字未改：只有 `stream` 时才写 stdout。
        // 如实记下的残留（本刀不修，属 src/ 契约面）：引擎只在 `stream: true` 时把 onDelta 传给
        // provider（`src/loop/provider-runner.js` 的非流式分支直接 `provider.chat(request)`），
        // 所以非流式路径上这道门去掉后**今天仍然没有**逐块粒度；本项是让喂表与输出解耦的
        // 准备动作，真正的非流式粒度要动引擎侧。
        onDelta: (chunk) => {
          idle?.touch();
          if (stream) process.stdout.write(chunk);
        },
        onToolResult: (_name, result) => {
          idle?.touch();
          // ADR-015 4a：截断/归档退役给引擎（outputHygiene），CLI 不再二次截断
          return result;
        },
        onRound: (info) => {
          idle?.touch();
          reasoningStats.observe(info);
          console.log(`[round ${info.round}]${info.folded ? "（含折叠）" : ""}`);
        },
        onJudge,
        onEvent: streamOnEvent,
      },
      ...(deliverableCriteria.length === 0
        ? {}
        : { checks: { deliverables: deliverableCriteria } }),
      // issue #1194：最终工具面含 `recall_ask`，且主 provider 能派生回忆端口（chat 或 chatStream，
      // 见 B2 适配）时就接 `recallProvider`（不接 ⇒ recall_ask 恒 unavailable，不降级）。
      ...((judgeProvider === undefined && !(recallAskMounted && recallProviderPort !== undefined))
        ? {}
        : {
          ports: {
            ...(judgeProvider === undefined ? {} : { judgeProvider }),
            ...(recallAskMounted && recallProviderPort !== undefined ? { recallProvider: recallProviderPort } : {}),
          },
        }),
    },
  };

  // issue #433 fix 1：判死 → 退避 → **从账本续跑**（`resume: true`），不是整单重跑——已经付过费的
  // 轮次都在 transcript 里，引擎的 `restoreResume` 会把它们接回来（`rounds` / `usage` / 折叠状态
  // 全部续上）。双闸：预算（`--idle-retry-budget`，默认 900s，从**第一次**判死起算）+ 次数
  // （`IDLE_RETRY_MAX_ATTEMPTS`，理由见 bin/idle.js）。
  // 记账（验收原文要求）：每次退避与最终结局都落 judge.log（`type: "idle_retry"`）并打一行 stderr；
  // 汇总快照挂到终局载荷上——成功是 `result.idleRetry`、失败是 `error.idleRetry`（`bin/` 不碰引擎
  // 的 run-state 文件：那是 `src/` 的契约面，本单红线）。
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const recordIdleRetry = (phase, extra = {}) => {
    appendJudgeLogRecord?.({
      type: "idle_retry",
      phase,
      runId,
      idleSeconds: idleTimeout,
      ...idleRetry.snapshot(),
      ...extra,
    });
  };
  let loopResult;
  let thrown;
  try {
    for (;;) {
      try {
        loopResult = await (loopOverride ?? runToolLoop)(loopOptions);
        break;
      } catch (error) {
        if (!idle?.timedOut()) {
          thrown = error;
          throw error;
        }
        // issue #440：看门狗命中时**不能**把引擎刚抛的那个已注解错误顶掉——
        // `termination` / `usage` / `rounds` / `finalText` 四件载荷在它身上。构造入口只有
        // `bin/idle.js#idleTimeoutFailure` 一份（判别面 name/code/message 逐字不变）。
        const terminal = idleTimeoutFailure(idleTimeout, error);
        idleRetry.markKilled(error?.usage);
        const decision = idleRetry.next();
        // 续跑必须有账本：一发现 transcript 是空的（例如持久化失败）就不重试，直接落终局——
        // 否则 `restoreResume` 会以「resume: 无可恢复记录」把真正的终局原因盖掉。
        let resumable = decision.retry === true;
        if (resumable) {
          try {
            const records = await store.load(runId);
            resumable = Array.isArray(records) && records.length > 0;
          } catch {
            resumable = false;
          }
        }
        if (!resumable) {
          const reason = decision.retry ? "no_transcript" : decision.reason;
          recordIdleRetry("exhausted", { reason });
          // issue #456：`--idle-retry-budget 0` 是「关掉重试」的逃生阀，它的形状必须回到 #433 之前——
          // 一次 `idle_timeout`，**stderr 不多一行**。`planIdleRetry` 保证 `budgetMs <= 0` 时 `reason`
          // 恒为 `"budget"`，所以这个谓词精确覆盖「用户显式不开重试」这一格：预算用尽（`budget > 0`）、
          // 撞次数闸（`max_attempts`）、账本为空（`no_transcript`）三种意外照旧各打一行。
          // 只静音日志：`judge.log` 的 `exhausted` 记账、`terminal.idleRetry`、判别面与四件载荷一字未动。
          const escapeValve = idleRetryBudget === 0 && reason === "budget";
          if (!escapeValve) {
            idleLog(
              `⚠️ idle 判死，重试不再继续（${reason === "budget"
                ? `预算 ${idleRetryBudget}s 用尽`
                : reason === "max_attempts"
                  ? `次数上限 ${decision.maxAttempts} 次`
                  : "transcript 里没有可续跑的账本"}）：落 idle_timeout 终局`
              + `（已重试 ${decision.retries} 次，累计 usage ${JSON.stringify(idleRetry.snapshot().usage)}）`,
            );
          }
          terminal.idleRetry = idleRetry.snapshot();
          thrown = terminal;
          throw terminal;
        }
        idleLog(
          `⚠️ idle 判死（${idleTimeout}s 无进展）：第 ${decision.retryIndex} 次重试，`
          + `退避 ${decision.backoffMs}ms 后从 transcript 续跑`
          + `（预算 ${idleRetryBudget}s，已用 ${decision.elapsedMs}ms）`,
        );
        recordIdleRetry("backoff", {
          retryIndex: decision.retryIndex,
          backoffMs: decision.backoffMs,
        });
        await sleep(decision.backoffMs);
        idleRetry.recordBackoff(decision.backoffMs);
        idle?.dispose();
        // 新窗口：旧 controller 已经 abort 过了，`timedOut()` 又是单向的，所以只能造一个新的。
        idle = createIdleTimeout(idleTimeout);
        // issue #498 S5：`resume` 的**现算**点也走规位——只写 `config.run.resume`，顶层不再留一份
        // （两份不同值会触发 `config_override_conflict`；同值则是无意义的重复真相来源）。
        loopOptions = {
          ...loopOptions,
          signal: idle?.controller.signal,
          config: {
            ...loopOptions.config,
            run: { ...loopOptions.config.run, resume: true },
          },
        };
      }
    }
    const result = loopResult;
    idleRetry.recordUsage(result?.usage);
    if (idleRetry.snapshot().retries > 0) {
      const snapshot = idleRetry.snapshot();
      idleLog(
        `✅ idle 重试后跑完：重试 ${snapshot.retries} 次，`
        + `退避 [${snapshot.backoffMs.join(", ")}]ms，累计 usage ${JSON.stringify(snapshot.usage)}`,
      );
      recordIdleRetry("recovered");
      result.idleRetry = snapshot;
    }
    const compacted = result.compactionStats.some((stat) => stat.compacted === true);
    const protectedDowngraded = result.compactionStats.reduce(
      (total, stat) => total + (Number.isSafeInteger(stat.protectedDowngraded)
        ? stat.protectedDowngraded
        : 0),
      0,
    );
    if (result.verification?.status === "unverified") {
      console.log(`\n=== 终稿（未核验，不可信） ===\n${result.finalText}`);
      // issue #391 R2：交付物判据没过时把**原因**说出来（unverified 的两种来源完全不同：
      // guard 打回重试用尽 vs 机器闸门拦下 guard 的 accept）。这句只在 deliverables_failed 时出现，
      // 其它 unverified 形状（max_retries 等）的输出逐字不变。
      if (result.verification?.reason === "deliverables_failed") {
        const failedCount = result.verification?.metrics?.deliverables_failed;
        console.log(
          `⚠️ 交付物判据没过（deliverables_failed${Number.isSafeInteger(failedCount) ? `，失败 ${failedCount} 条` : ""}）：`
          + "宿主声明的交付物不在盘上——guard 说 accept 也被机器闸门拦下，本次运行不视为成功结果。"
          + "（声明方式：--require-deliverable <path> / requireDeliverable / deliverablePaths）",
        );
      } else {
        console.log("⚠️ 该值未通过来源核验，不可信/需人工核验；本次运行不视为成功结果。");
      }
    } else if (result.verification?.status === "error") {
      console.log(`\n=== 终稿（核验错误，不可信） ===\n${result.finalText}`);
    } else {
      const title = result.verification?.status === "verified"
        ? "=== 终稿（已核验） ==="
        : "=== 终稿 ===";
      console.log(`\n${title}\n${result.finalText}`);
    }
    if (result.verification?.status === "error") {
      console.log(`⚠️ 终稿来源核验${result.verification.reason === "timeout" ? "超时" : "失败"}，不得将其当作已验证事实。`);
    }
    if (protectedDowngraded > 0) {
      console.log(`⚠️ 压缩预算不足：已降级 ${protectedDowngraded} 条最旧 protected 消息；如需保留原文，请提高 compact budget 或减少保护集。`);
    }
    // issue #673：终局折叠摘要行。只在「真的发生了折叠、且引擎说出了是哪一层折的」时打——
    // 零折叠 / 没有 `strategyName` ⇒ `null` ⇒ 这一段 stdout 逐字与从前一致（`=== 统计 ===` 仍是
    // 最后一行，靠尾行取数的脚本不受影响）。
    const foldSummaryLine = formatCompactionFoldSummary(result.compactionStats);
    if (foldSummaryLine !== null) console.log(foldSummaryLine);
    console.log(
      `\n=== 统计 === model=${config.model} rounds=${result.rounds} truncated=${result.truncated} termination=${result.termination?.reason ?? "unknown"} usage=${JSON.stringify(result.usage)} compacted=${compacted} ${formatGuardMetrics(result.verification)}${reasoningStatsSuffix(reasoningStats)}`,
    );
    return result;
  } catch (error) {
    // idle 判死已经在循环里构造成 `IdleTimeoutError`（载荷 + 重试记账都挂好了），这里只负责
    // 原样上抛：**不再**重建一遍，否则 `error.idleRetry` 会被丢。
    thrown = error;
    throw error;
  } finally {
    idle?.dispose();
    // #109 第2步/修正4：收尾失败进 completionErrors[]，不互覆盖、不掩盖主结果；
    // 主结果已异常时原异常仍为主，收尾错误仅 console 留痕（宿主可见）。
    const completionErrors = [];
    try {
      const notesCompletion = await notesAssembler?.lifecycle.onRunComplete();
      for (const failure of notesCompletion?.errors ?? []) {
        completionErrors.push(failure);
      }
    } catch (error) {
      completionErrors.push({ operation: "notes_lifecycle", error });
    }
    purgeExpiredNotes();
    try {
      await mcp.closeAll();
    } catch (error) {
      completionErrors.push({ operation: "mcp_close", error });
    }
    if (completionErrors.length > 0) {
      for (const failure of completionErrors) {
        console.error(`completion error (${failure.operation}): ${failure.error?.message ?? String(failure.error)}`);
      }
      const mapped = completionErrors.map((failure) => ({
        phase: "cli_completion",
        operation: failure.operation,
        error: {
          name: String(failure.error?.name ?? "Error"),
          message: String(failure.error?.message ?? failure.error).slice(0, 500),
        },
      }));
      // 主结果成功 → 挂在 result 上；主结果已异常 → 原异常仍是主，
      // 收尾失败挂到异常对象的 completionErrors（否则异常路径下收尾错误只剩 stderr）
      const carrier = loopResult && typeof loopResult === "object" ? loopResult : thrown;
      if (carrier && typeof carrier === "object") {
        carrier.completionErrors = [
          ...(Array.isArray(carrier.completionErrors) ? carrier.completionErrors : []),
          ...mapped,
        ];
      }
    }
  }
}

async function main(args) {
  if (args.length === 0) {
    await runRepl([]);
    return;
  }

  const command = args[0];
  if (command === "--version" || command === "-v") {
    if (args.length !== 1) usageError(`未知参数：${args[1]}`);
    console.log(readVersion());
    return;
  }
  if (command === "--help" || command === "-h") {
    if (args.length !== 1) usageError(`未知参数：${args[1]}`);
    printHelp();
    return;
  }
  if (command === "repl") {
    await runRepl(args.slice(1));
    return;
  }
  if (command === "skills") {
    const skillsArgs = parseSkillsArgs(args.slice(1));
    if (skillsArgs.showHelp) {
      printHelp();
      return;
    }
    await runSkills(skillsArgs);
    return;
  }
  if (command === "mcp") {
    const mcpArgs = parseMcpArgs(args.slice(1));
    if (mcpArgs.showHelp) {
      console.log(MCP_HELP_TEXT);
      return;
    }
    await runMcp(mcpArgs);
    return;
  }
  if (command === "transcript") {
    const transcriptArgs = parseTranscriptArgs(args.slice(1));
    if (transcriptArgs.showHelp) {
      console.log(TRANSCRIPT_HELP_TEXT);
      return;
    }
    await runTranscript(transcriptArgs);
    return;
  }
  if (command !== "chat") {
    usageError(`未知子命令：${command}`);
  }

  const chatArgs = parseChatArgs(args.slice(1));
  if (chatArgs.showHelp) {
    printHelp();
    return;
  }
  const selection = await resolveChatSessionSelection(
    {
      continueSession: chatArgs.continueSession,
      resumePicker: chatArgs.resumePicker,
      session: chatArgs.session,
      sessionExplicit: args.slice(1).includes("--session"),
      dir: chatArgs.dir,
    },
    {
      home: homedir(),
      // issue #391 R1：`--cwd` 就是「本次 run 的工作目录」——`-c` / `-r` 的会话发现也按它扫，
      // 否则「在 A 目录里列 B 目录的会话」会把选中的 id 拿去跑在另一个目录上。
      cwd: chatArgs.cwd ?? process.cwd(),
      input: process.stdin,
      output: process.stderr,
    },
  );
  if (selection.cancelled === true) return;
  // issue #168 T2：会话发现不再有索引——`-c`/`-r` 的候选由 bin/session-scan.js 现算，
  // 跑完也不再 upsert 任何状态文件（transcript 本身就是名单）。
  const result = await runChat({
    ...chatArgs,
    session: selection.session,
    sessionExplicit: selection.sessionExplicit,
  });
  const verificationExitCode = exitCodeForVerification(result?.verification);
  if (verificationExitCode !== 0) process.exitCode = verificationExitCode;
  return result;
}

/**
 * issue #661：**失败终局的独立退出码**。
 *
 * 现场（实测）：退出码此前只来自 `exitCodeForVerification`（2/3/4），而 `termination=failed`
 * 的 run 落到顶层 catch 时与用法错误同为 `1` ⇒ 脚本化调用方只能从 stdout 文本里那句
 * `termination=failed` 分辨「跑完但没核验」（4）与「真的失败了」。一个失败的 run 必须是
 * 一个**独立**的非零码。
 *
 * 只认 `termination.reason === "failed"`（引擎抛错时 `annotateTermination` 挂的终局载荷）；
 * `aborted` 仍是 `1`（中止不是失败，既有语义不动），没有 `termination` 的用法错误也是 `1`。
 *
 * @param {*} error 顶层 catch 接到的那个错误
 * @returns {number}
 */
export function exitCodeForRunFailure(error) {
  return error?.termination?.reason === "failed" ? 5 : 1;
}

export function exitCodeForVerification(verification) {
  if (verification?.status === "unverified") return 2;
  if (verification?.status === "error") return 3;
  // 核验没执行（没归档输出 / 归档里无可核验值）——不能与 verified 同为 0，
  // 否则调用方分不清"值核过了"和"根本没核"。
  if (verification?.status === "skipped") return 4;
  return 0;
}

if (
  import.meta.url === `file://${process.argv[1]}`
  || (
    process.argv[1] !== undefined
    && existsSync(process.argv[1])
    && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  )
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (error?.code === "idle_timeout") {
      console.error(error.message);
    } else {
      console.error(`错误：${error?.message ?? String(error)}`);
    }
    if (error?.showHelp) console.error(`\n${HELP_TEXT}`);
    process.exitCode = exitCodeForRunFailure(error);
  } finally {
    await closeAllMcpServers();
  }
}
