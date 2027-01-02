import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS,
  EXEC_CEILING_FLOOR_MS,
  EXEC_CEILING_MARGIN_MS,
  execCeilingMsForIdle,
} from "./idle.js";

// 文件工具（readFile/tree/edit/writeFile）的规范实现在 src/tools/file-tools.js，CLI 反过来 import 它
// （issue #184：ADR-005 第二层，先例 src/tools/notes.js）。bin/ 只做装配与呈现。
import { createFileTools, FILE_TOOL_DEFINITIONS, SQLITE_QUERY_DEFINITION, defaultSqliteAvailable, truncateDisplayText } from "../src/tools/file-tools.js";
// 派生工具的 definition 归库（issue #617 P1b）：CLI 不手抄 schema，只做「装不装」的开关与执行器注入。
import { DELEGATE_DEFINITION } from "../src/tools/delegation/tool.js";
// issue #1060（M2）：唯一的工具面装配器。host 形态（examples/pi-extension）只 import bin/tools.js，
// 故在此 re-export，让它不碰 src/ 也能拿到装配点。同时本文件自己也要用它装配 `createCliTools`（M3）。
import { assembleToolSurface } from "../src/tools/surface.js";
export { assembleToolSurface } from "../src/tools/surface.js";
// issue #1095（M3）：CLI/REPL 的工具面改走**场景分配层**。各源（内置/file、skills、notes、mcp）
// 各自包成 `createScene` 后 `register` 进 store，`createSceneSurface` 按 selected 装配。store 对来源零特判。
import { createScene } from "../src/tools/scene.js";
import { createSceneStore } from "../src/tools/scene-store.js";
import { createSceneSurface } from "../src/tools/scene-surface.js";
import { createToolLoadState } from "../src/tools/tool-load-state.js";
import { createSceneToolsTool } from "../src/tools/scene-tools.js";
import { renderSceneCatalog } from "../src/tools/scene-catalog.js";
export { createSceneStore } from "../src/tools/scene-store.js";
export { createSceneSurface } from "../src/tools/scene-surface.js";

// todo 四件套的名字（issue #69：--no-todo / ERIX_NO_TODO=1 时整体不注册）。
// 住在 `schemas` 之前：注册面单一来源 `cliToolDefinitions` 与提示词装配都要用它，而后者在
// 模块初始化期就要算出 `CLI_TOOLS_SYSTEM_PROMPT`（const 的 TDZ 不允许往后放）。
export const TODO_TOOL_NAMES = new Set(["todo_add", "todo_list", "todo_done", "todo_clear"]);

// 派生工具的名字（issue #617 P2：**默认关闭**，只有 `--delegate` / `ERIX_DELEGATE=1` 才注册）。
// 与 todo 同一条装配路径：注册面单一来源 `cliToolDefinitions` + 提示词短语表，一处改两处同变。
// 为什么默认关：它是 issue #617 的「可运行的示例 + 验证器」，不是 CLI 的新默认能力；关着时
// 提示词、工具面、会话文件位置与 0.28.0 发布时**逐字一致**（`test/fixtures/cli-golden.json` 钉着）。
export const DELEGATE_TOOL_NAMES = new Set(["delegate"]);

// ---------------------------------------------------------------------------
// notes 会话时钟维护（ADR-018 D7）：CLI/REPL 作为宿主在收尾时清理过期笔记
// scope——笔记寿命 = 会话寿命 + ERIX_NOTES_RETENTION_MS（默认 30 天）尸检期。
// 每个 scope 的生死由宿主定义的「会话最后活动」判定（chat = transcript
// mtime；repl = 会话存档 mtime；调度型宿主 = 调度器状态，库不猜不问）；
// 找不到会话文件时回退为该 scope 笔记文件的最大 mtime（库内 purge 基线）。
// 纯同步 fs：收尾维护路径，失败静默（下次收尾重试），绝不影响主流程。
// ---------------------------------------------------------------------------

export function notesRetentionMs() {
  for (const name of ["ERIX_NOTES_RETENTION_MS", "ERIX_NOTES_GRACE_MS"]) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") continue;
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  return 30 * 24 * 60 * 60 * 1000;
}

export function purgeInactiveNoteScopes({ notesDir, sessionActivityFile }) {
  // 收尾维护路径，契约是「永不影响主流程」：任何失败（只读目录、被占用、
  // 权限变化……）只跳过该 scope 并 console.error 留痕，绝不向外抛出——
  // CLI finally 中抛出会覆盖主异常/结果，REPL saveAndFinish 中会 reject。
  let scopeDirs;
  const runDir = path.join(notesDir, "run");
  try {
    scopeDirs = readdirSync(runDir, { withFileTypes: true });
  } catch {
    return { scanned: 0, purged: 0 };
  }
  const retention = notesRetentionMs();
  let scanned = 0;
  let purged = 0;
  for (const entry of scopeDirs) {
    if (!entry.isDirectory()) continue;
    scanned += 1;
    const scopeDir = path.join(runDir, entry.name);
    try {
      let lastActivityMs = -Infinity;
      try {
        lastActivityMs = statSync(sessionActivityFile(entry.name)).mtimeMs;
      } catch {
        // 无会话文件：回退该 scope 笔记文件的最大 mtime。
        for (const file of readdirSync(scopeDir)) {
          const fileStat = statSync(path.join(scopeDir, file));
          if (fileStat.isFile() && fileStat.mtimeMs > lastActivityMs) {
            lastActivityMs = fileStat.mtimeMs;
          }
        }
      }
      if (Number.isFinite(lastActivityMs) && Date.now() - lastActivityMs > retention) {
        rmSync(scopeDir, { recursive: true, force: true });
        purged += 1;
      }
    } catch (error) {
      // 单 scope 清扫失败（如目录只读/被占用）：留痕后跳过，继续扫下一个。
      console.error(`notes purge skipped (${entry.name}): ${error?.message ?? String(error)}`);
    }
  }
  return { scanned, purged };
}

const OUTPUT_LIMIT = 4096;
// 尾部保留比例（截断时）：结局（报错 / exit / 汇总）留在尾部可见
const TRUNCATE_TAIL_SHARE = 0.25;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
// issue #1343 二轮评审：`execFile` 的 `timeout` 超过 Node 定时器上限 2^31-1 ms 会被截成 1ms（秒超时）。
// 这是模型可传 `timeoutMs` 的硬上界：schema 按它拒（`maximum`），`getCommandTimeoutMs` 再钳一道（防御）。
const MAX_EXEC_TIMEOUT_MS = 2_147_483_647;
// 安装/编译类命令（apt/pip/make 等）给更长时间——但**必须短于 chat 的 idle 窗口**（issue #433 T0）：
// idle 的计时起点更早（模型请求期就开始走），同值时 idle 必然先响 ⇒ 这条「命令超时」事实上不可达，
// 一条挂住的安装命令的结局是「整个 run 被打死」而不是「命令超时」。所以它由 idle 默认窗口减去
// `EXEC_CEILING_MARGIN_MS` 现算（300s − 60s = 240s），不是另写一个魔法数：改 idle 默认值时这条关系
// 自动跟着走，不会留下一个「文档没声明、门禁也拦不住」的悬空常量。
const INSTALL_EXEC_TIMEOUT_MS = DEFAULT_CHAT_IDLE_TIMEOUT_SECONDS * 1000 - EXEC_CEILING_MARGIN_MS;
const EXEC_MAX_BUFFER = 1024 * 1024;

// 安装/编译/下载类命令前缀（benchmark 实测 apt-get install 频繁超时）。
// issue #434 T1：这条正则**仍然 `^` 锚定**，但锚在「切段 + 剥前缀之后的**段首**」上，不是整条命令的
// 开头（判定见 `isInstallCommand`）。整条去掉 `^` 会把 `grep 'apt-get install' f`、
// `sed -i 's/apt-get install/x/'`、`node -e "..."`、`cat install.log` 全判成 install 档，白白给 240s。
const INSTALL_COMMAND_PATTERN = /^(?:sudo\s+)?(?:apt-get|apt|pip\d?|pip3|npm|yarn|pnpm|make|cmake|gcc|g\+\+|cc|configure|bash\s+.*\.sh|curl|wget)\b/;

/**
 * 包在真正命令前面的**前缀命令**（issue #434 T1 的表驱动口径）：名字 ⇒ 「要连吃一个参数值」的短选项集合
 * （`sudo -u root` / `timeout -s KILL`）。`command` 故意**不**吃选项：`command -v npm` 只是查存在，
 * 吃了 `-v` 就会把 `npm` 当成段首 ⇒ 假 install 档。
 * 这张表是**反向证的靶子**：清空任一格，对应的正例必须变红。
 */
const SHELL_PREFIX_COMMANDS = new Map([
  ["sudo", new Set(["-u", "-g", "-p", "-C", "-h", "-r", "-t", "-U", "-D", "-R", "-T"])],
  ["env", new Set(["-u", "-C", "-S"])],
  ["time", new Set(["-f", "-o"])],
  ["nohup", new Set()],
  ["command", new Set()],
  ["exec", new Set(["-a"])],
  ["timeout", new Set(["-s", "-k"])],
]);

/** 段首出现时要跳过的 shell 关键字（`set -e; pip install x`、`then npm ci` 这类连接体）。 */
const SHELL_SEGMENT_KEYWORDS = new Set([
  "then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "fi", "done",
]);

/** `VAR=值` 形式的赋值前缀（`NODE_ENV=prod npm install`）。 */
const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=\S*/;
/** 命令的路径前缀（`/usr/local/bin/pip3`、`./mvnw`）——只吃路径本身，段首换成 basename。 */
const PATH_PREFIX = /^(?:\.{1,2}\/|\/)\S*$/;
/** 剥前缀的循环上限（防病态输入把纯函数拖成死循环；正常命令 2–3 轮就到底）。 */
const SEGMENT_PREFIX_STRIP_LIMIT = 24;

/** 按 shell 的命令连接符切段（纯函数）：`&&` / `||` / `;` / `|` / `&` / 换行。
 *  引号内的分隔符**不切**（`grep 'a|b' f` 是一段），引号外的 `\` 转义照 shell 走。 */
function splitCommandSegments(command) {
  const text = String(command ?? "");
  const segments = [];
  let current = "";
  let quote = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (quote === "'") {
        if (ch === "'") quote = null;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if ((ch === "&" || ch === "|") && text[i + 1] === ch) {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/** 吃掉命令名之后的短选项（`-E` / `-n` …）；`takesArg` 里的选项再连吃一个参数值。 */
function dropShortOptions(text, takesArg) {
  let rest = text.trimStart();
  while (rest.startsWith("-") || rest.startsWith("+")) {
    const option = rest.match(/^\S+/);
    if (!option) break;
    rest = rest.slice(option[0].length).trimStart();
    if (takesArg.has(option[0])) {
      const argument = rest.match(/^\S+/);
      if (argument) rest = rest.slice(argument[0].length).trimStart();
    }
  }
  return rest;
}

/** 剥掉一段的前缀，返回「真正要执行的命令」的段首文本（纯函数）。
 *  剥的次序每轮重来：路径前缀 → `(` → `VAR=值` → `set`/关键字 → 前缀命令（含各自的选项与参数）。 */
function segmentHead(segment) {
  let rest = segment.trim();
  for (let round = 0; round < SEGMENT_PREFIX_STRIP_LIMIT && rest !== ""; round += 1) {
    if (rest.startsWith("(")) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    const assignment = rest.match(ASSIGNMENT_PREFIX);
    if (assignment) {
      rest = rest.slice(assignment[0].length).trimStart();
      continue;
    }
    const head = rest.match(/^\S+/);
    if (!head) break;
    const name = head[0];
    const tail = rest.slice(name.length);
    if (PATH_PREFIX.test(name)) {
      rest = (name.slice(name.lastIndexOf("/") + 1) + tail).trimStart();
      continue;
    }
    if (name === "set") {
      rest = dropShortOptions(tail, new Set(["-o", "+o"]));
      continue;
    }
    if (SHELL_SEGMENT_KEYWORDS.has(name)) {
      rest = tail.trimStart();
      continue;
    }
    if (SHELL_PREFIX_COMMANDS.has(name)) {
      let after = tail;
      if (name === "command") {
        // `command -v npm` 只是查存在，不吃选项（吃了会把 `npm` 顶到段首 ⇒ 假 install 档）。
        after = after.trimStart();
      } else {
        after = dropShortOptions(after, SHELL_PREFIX_COMMANDS.get(name));
      }
      if (name === "timeout") {
        // `timeout 300 npm ci`：选项之后还要吃掉那个时长。
        const duration = after.match(/^\S+/);
        if (duration) after = after.slice(duration[0].length);
      }
      rest = after.trimStart();
      continue;
    }
    break;
  }
  return rest;
}

/**
 * 判定一条命令是否「安装/编译/下载类」（issue #434 T1）。**纯函数、零 IO**：只吃命令字符串，
 * 环境变量/时钟/文件一律不读（`ERIX_EXEC_TIMEOUT_MS` 由调用方处理）。
 *
 * 口径：先按 `&&` / `||` / `;` / `|` / `&` / 换行**切段**（引号内不切），每段剥掉已知前缀
 * （`sudo`/`env`/`time`/`nohup`/`command`/`exec`/`timeout <时长>`、`VAR=值` 赋值、`set -e` 之类
 * shell 关键字、`(`、可选路径前缀），剥完之后的**段首**再跑 `INSTALL_COMMAND_PATTERN`。
 * **任一段落段首命中 ⇒ 放大档**；`echo apt-get`、`grep 'apt-get install' f`、
 * `sed -i 's/apt-get install/x/' f`、`node -e "..."`、`cat install.log` 都保持默认档。
 *
 * 已知不覆盖（如实登记，**不**偷偷扩大范围）：`sh setup.sh` 这类「install 字样只在脚本里面」的写法
 * **不**进放大档——本函数只看命令的段首，不做脚本内容分析（也没打算加脚本白名单）。
 * （`bash xxx.sh` 命中是 `INSTALL_COMMAND_PATTERN` 里的**存量**分支，不是本刀加的，行为一字未改。）
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isInstallCommand(command) {
  return splitCommandSegments(command).some((segment) => INSTALL_COMMAND_PATTERN.test(segmentHead(segment)));
}

/** `ERIX_EXEC_TIMEOUT_MS` 的显式值（未设/非法 ⇒ `null`）。「显式」与「默认」必须能区分：
 *  装配处对两者都按 idle 天花板收口（issue #433 fix 4），区分只用于**日志口径**（“用户显式设的” vs
 *  “install 档默认值”）。 */
function explicitExecTimeoutMs() {
  const configured = Number(process.env.ERIX_EXEC_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : null;
}

// ERIX_EXEC_TIMEOUT_MS overrides the default timeout for foreground commands.
export function getExecTimeoutMs() {
  const explicit = explicitExecTimeoutMs();
  return explicit === null ? DEFAULT_EXEC_TIMEOUT_MS : explicit;
}

/**
 * 按命令类型选择超时：安装/编译/下载类命令超时更长（默认 240s = idle 默认窗口 300s − 60s），
 * 其余默认 120s。哪一类由 `isInstallCommand` 判（issue #434 T1：**按分段后的段首**判，不是整条命令的开头）。
 *
 * `ceilingMs`（issue #433 T0 / fix 4）：装配处按 `--idle-timeout` 算出来的天花板（`execCeilingMsForIdle`）。
 * **两者都按它收口**（`Math.min`）：issue #433 fix 4 的裁定是「启动时校验 exec 上限 < idle；不满足时
 * 自动收敛为 `min(exec, idle − 60s)` 并打一条 loud 日志，**不**启动即报错」（bench 两臂就是 exec==idle，
 * 硬报错会把现成调用打断；判据是「终局不得是 `idle_timeout`」）。因此 T0 时代的「显式配置一字不改」
 * 已被本刀推翻，旧行为只保留在历史注释里。
 *
 * @param {string} command
 * @param {{ ceilingMs?: number | null, requestedMs?: number | null }} [options] `requestedMs`（issue #1343）：
 *   模型可传的每调用超时（exec 入参 `timeoutMs`），仅当无显式配置时生效，且仍被 `ceilingMs` 收口。
 * @returns {number} 毫秒
 */
export function getCommandTimeoutMs(command, { ceilingMs, requestedMs } = {}) {
  const explicit = explicitExecTimeoutMs();
  const install = isInstallCommand(command);
  // issue #1343：模型可传的 `requestedMs`（来自 exec 入参 `timeoutMs`）优先于按档默认，但低于显式配置
  // `ERIX_EXEC_TIMEOUT_MS`（运维钉死的口径最大），最后仍被 `ceilingMs` 收口——天花板不许被绕过。
  const requested = Number.isInteger(requestedMs) && requestedMs > 0
    ? Math.min(requestedMs, MAX_EXEC_TIMEOUT_MS)
    : null;
  const tier = explicit ?? requested ?? (install ? INSTALL_EXEC_TIMEOUT_MS : DEFAULT_EXEC_TIMEOUT_MS);
  if (!Number.isFinite(ceilingMs) || ceilingMs <= 0) return tier;
  return Math.min(tier, ceilingMs);
}

/**
 * 装配处的一次性口径：把 exec 天花板按 idle 算出来（issue #433 T0 / fix 4）。
 *
 * 返回给 `createCliTools({ execCeilingMs })` 的那份值，同时把口径讲清楚：
 *  - idle 未启用 ⇒ `null`（不钳，也不打日志：没有窗口就没有要先响的对象）；
 *  - 天花板 = `max(30s, idle − 60s)`（`execCeilingMsForIdle`），**显式配置也会被它收敛**（fix 4）：
 *    `ERIX_EXEC_TIMEOUT_MS` 高于天花板时打一条 loud 日志并返回天花板——不启动即报错，
 *    因为「exec == idle」正是 bench 两臂的现成配置，硬报错会把调用打断；
 *  - 默认值（install 档）本来就高于天花板时同样钳到天花板并打日志；默认 idle=300s 时天花板恰好
 *    等于 install 档默认值（240s），**钳制没有改变任何取值 ⇒ 不打日志**（每次 chat 都打一行
 *    「钳了但没变」只会是噪声）；
 *  - **天花板压不到窗口以下时也要说**（`idle ≤ 30s` 时下限 30s 压过 `idle − 60s`）：这时
 *    「exec 上限 < idle」这条不变式**物理上不可能**成立，能兑付的是「工具执行期由喂表兜住、
 *    最坏 `30s + idle`」——打一行日志把代价说在前面，而不是默默失效。
 *
 * @param {number} idleSeconds `--idle-timeout` 的秒数
 * @param {{ warn?: (line: string) => void }} [options]
 * @returns {number | null} 毫秒；`null` = 不钳
 */
export function resolveExecCeiling(idleSeconds, { warn = (line) => console.error(line) } = {}) {
  const ceilingMs = execCeilingMsForIdle(idleSeconds);
  if (ceilingMs === null) return null;
  const idleMs = idleSeconds * 1000;
  const explicit = explicitExecTimeoutMs();
  if (explicit !== null && explicit > ceilingMs) {
    warn(
      `⚠️ exec 上限已收敛（issue #433 fix 4）：ERIX_EXEC_TIMEOUT_MS=${explicit}ms ≥ idle 天花板 ${ceilingMs}ms`
      + `（--idle-timeout ${idleSeconds}s − ${EXEC_CEILING_MARGIN_MS / 1000}s）`
      + `⇒ 实际生效 ${ceilingMs}ms = min(exec, idle − ${EXEC_CEILING_MARGIN_MS / 1000}s)。`
      + "同值时 idle 的起点更早，挂住的命令会先打死整个 run，而不是先报「命令超时」。",
    );
  } else if (explicit === null && INSTALL_EXEC_TIMEOUT_MS > ceilingMs) {
    warn(
      `exec 天花板已钳到 ${ceilingMs}ms（install 档默认 ${INSTALL_EXEC_TIMEOUT_MS}ms > `
      + `--idle-timeout ${idleSeconds}s − ${EXEC_CEILING_MARGIN_MS / 1000}s）：`
      + "否则挂住的安装命令会先打死整个 run，而不是先报「命令超时」。",
    );
  }
  // 不变式 `exec < idle` 在 `idle ≤ 下限 + 余量` 时**物理上不可能**成立（天花板有 30s 下限）。
  // 不静默：把能兑付的那半（工具执行期喂表）与最坏代价写在一行里。
  const effectiveMs = Math.min(explicit ?? INSTALL_EXEC_TIMEOUT_MS, ceilingMs);
  if (effectiveMs >= idleMs) {
    warn(
      `⚠️ exec 上限 ${effectiveMs}ms 仍 ≥ idle 窗口 ${idleMs}ms（issue #433 fix 4）：`
      + `--idle-timeout ${idleSeconds}s 低于天花板下限 ${EXEC_CEILING_FLOOR_MS / 1000}s + `
      + `${EXEC_CEILING_MARGIN_MS / 1000}s，exec < idle 这条不变式无法成立。`
      + `能兑付的是「工具执行期喂表」：最坏 ${(EXEC_CEILING_FLOOR_MS + idleMs) / 1000}s，`
      + "而不是整个 run 被 idle 打死。",
    );
  }
  return ceilingMs;
}

function normalizeSchema(schema) {
  const result = { ...schema };
  if (result.inputSchema === undefined && result.input_schema !== undefined) {
    result.inputSchema = result.input_schema;
    delete result.input_schema;
  }
  return result;
}

// CLI 自有工具 schema：文件工具五件套的 schema 跟着实现住在 src/tools/file-tools.js（issue #184），
// 这里只留 exec（ADR-005 红线：库不自带会执行的工具）与 todo_*（CLI 会话状态 ~/.erix/todos/）。
const schemas = [
  {
    name: "exec",
    description: "Run a shell command non-interactively in the tool root's cwd, with a timeout and a 1 MiB output "
      + "cap (maxBuffer); errors are returned as text rather than thrown. A command ending in `&` takes the background "
      + "detached branch and returns immediately with a `服务已启动（PID …）` line instead of the command output.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: MAX_EXEC_TIMEOUT_MS,
          description: "optional per-call timeout in ms (clamped by the exec ceiling); default 120000 (install tier 240000)",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "todo_add",
    description: "添加一条待办任务（存 ~/.erix/todos/，按工作目录隔离），返回确认文本",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "任务内容" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "todo_list",
    description: "列出当前工作目录的所有待办任务，可按状态过滤，返回格式化列表文本",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "done"],
          description: "可选过滤状态：pending 或 done",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "todo_done",
    description: "将指定 id 的任务标记为完成",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "number", description: "任务 id" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "todo_clear",
    description: "清空当前工作目录的全部任务",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
].map(normalizeSchema);

// issue #195 曾新增内容搜索工具、并把两个同名命令标为已弃用——那是**模型可见面**变更
// （`test/fixtures/cli-golden.json` 内嵌整段提示词，golden 随之变更；这是刻意的，
// 不允许为了 golden 不变而把新工具藏进描述文字）。这三个内容搜索工具现已删除（261202-07：
// 库不再提供内容搜索，搜索走 exec + 宿主提供的 grep/rg），清单行随之不再点名它们。

// CLI 系统提示拆成「基础段 + todo 段」（issue #69）：
// --no-todo / ERIX_NO_TODO=1 时 todo 段整体消失（工具清单行后缀 + 工具纪律行的 todo 分句），
// 基础段自身是完整句子（工具清单行以「输出。」收尾）。默认路径拼接结果与拆分前逐字节一致。
// issue #312(b) R2：清单行（原 `CLI_TOOLS_SYSTEM_PROMPT_BASE_HEAD` 与 todo 后缀两个手抄常量）
// 已改成「遍历注册面 ＋ 查短语表」生成，逐字节等价；下面只留**不是清单**的那几段文案。

// ---------------------------------------------------------------------------
// 工具清单单一来源（issue #312(b) R2）：清单行**不再手抄**，由「遍历注册面 definitions ＋ 每个名字查短语表」生成。
//   · 注册面（`cliToolDefinitions`）= 名字的单一来源 ⇒「注册面 ⊆ 提示词」在结构上成立（漏列不可能）；
//   · 短语表（`CLI_TOOL_PROMPT_PHRASES`）= 文案的单一来源 ⇒ 表里出现注册面没有的名字 ⇒ build 时抛错
//     （「提示词 ⊆ 注册面」，治陈旧手抄：删一个工具却忘了删文案，以前是静默的，现在红）。
// 注册面上有名字而短语表没有 ⇒ 同样抛错：宁可炸，也不要在模型视野里静默少一个工具。
// 硬约束：**输出逐字节不变**（`test/fixtures/cli-golden.json` 不重烤就是这条的判据；issue #195 的
// 「新增内容搜索工具 / 标弃用两个命令别名」当时也要求清单行点名——现这些工具已删除，见 261202-07）。
// ---------------------------------------------------------------------------

/** 工具清单行的分段样式：base 段用「，」分隔；todo / delegate 段各自另起一段（「、」分隔 + 组级注释）。 */
const CLI_TOOL_PROMPT_GROUPS = {
  base: { lead: "可用工具：", join: "，" },
  todo: {
    lead: "，",
    join: "、",
    // 组级注释（不是某个工具自己的话术），接在 todo 段末尾；todo_* 四件套同一条数据通路，故合并说。
    note: "（均返回可读文本，数据存 ~/.erix/todos/ 按工作目录隔离）",
  },
  delegate: {
    lead: "，",
    join: "、",
    // issue #617 P2：组级注释把 v1 的两条硬边界写在模型看得见的地方（不是静默）：
    // 父身份不是模型入参；子 run 的工具集不带 delegate（不递归派生）。
    note: "（父 run 身份由宿主从执行上下文给出、不是模型入参；子 run 的工具集不含 delegate，v1 不递归派生）",
  },
};

/**
 * 短语表的一条：`group` 是拼进哪一段（必须是 `CLI_TOOL_PROMPT_GROUPS` 的 key，运行期核对），
 * `phrase` 是那一句文案。`--strict` 下这张表的形状必须写出来：不写，`phrases` 就是 `object`，
 * 于是 `buildCliToolsSystemPrompt({ phrases })` 的调用点报 TS2740（`{}` 缺一大堆短语）。
 *
 * @typedef {object} CliToolPromptPhraseEntry
 * @property {string} group
 * @property {string} phrase
 */

/**
 * 短语表：工具名 → 清单行里那一句。**只放文案，不放名单**——名单来自注册面。
 * 每个 key 必须在注册面上（否则 `buildCliToolsSystemPrompt` 抛错），反之注册面上的名字
 * 也必须在这里有一句（同上），两侧都由 `assertPromptPhraseTableMatches` 在 build 期双向核对。
 */
export const CLI_TOOL_PROMPT_PHRASES = {
  readFile: { group: "base", phrase: "readFile 读取文本文件（支持行范围与 max_bytes 上限）" },
  tree: { group: "base", phrase: "tree 列出目录树" },
  edit: {
    group: "base",
    phrase: "edit 对已存在的文件做精确文本替换（edits 是 [{oldText, newText}]，"
      + "oldText 要与原文逐字符相等且恰好命中 1 次，0 次或多处都是错误结果并告知下一步；不做模糊兜底；返回短 diff）",
  },
  writeFile: { group: "base", phrase: "writeFile 写入 UTF-8 文本（相对路径按工具根 cwd 解析、自动建父目录、覆盖已有、返回写入字节数）" },
  glob: { group: "base", phrase: "glob 按 glob 模式找文件路径（fs.globSync；默认排除 node_modules/dist/build/target/vendor/.git 与点目录、不读 .gitignore）" },
  sqlite_query: { group: "base", phrase: "sqlite_query 对一个 SQLite 文件跑一条 SQL（node:sqlite；可写，读返回行、写返回 changes）" },
  exec: { group: "base", phrase: "exec 执行 shell 命令并返回输出（非交互、工具根 cwd、有超时、输出上限 1 MiB；`&` 结尾走后台 detached 立即返回「服务已启动（PID …）」）" },
  todo_add: { group: "todo", phrase: "todo_add 添加待办任务" },
  todo_list: { group: "todo", phrase: "todo_list 列出待办" },
  todo_done: { group: "todo", phrase: "todo_done 标记完成" },
  todo_clear: { group: "todo", phrase: "todo_clear 清空" },
  delegate: {
    group: "delegate",
    // issue #630 S1（H）：这句话必须覆盖 `DELEGATE_ACTIONS` 里的**每一个**动作——schema 早已是六动作，
    // 而这里还写着「五选一」且漏了 `tail`，模型根本发现不了那个读面（`tail` 是 #626 C1 加的）。
    // 防漂移测试钉着「短语 ⇄ DELEGATE_ACTIONS」双向：`test/tools-delegate-prompt-630.test.js`。
    // 句式约定（测试靠它解析，不是给人看的修辞）：`action <N>选一：` 后面是 `、` 分隔的动作项，
    // 每项以动作名（可用 `/` 并列）开头，整体用 `）` 收尾。
    phrase: "delegate 派生一个子 run（action 六选一：run 起一个子 run、status/list 查名册、"
      + "result 取终局并标记已取（带回子的终稿，上限 4000 字符，超了带 truncated:true）、"
      + "cancel 取消本进程持有的子 run、tail 有界读子 run 的 transcript 尾部，看它现在在跑什么）",
  },
};

// 261202-07 B3：短语表与注册面必须同源。运行时拿不到 node:sqlite 时 `cliToolDefinitions` 不挂
// sqlite_query，短语表也必须同关（否则双向核对会把这条报成陈旧手抄）。两侧共用
// `defaultSqliteAvailable()` 这一个谓词 ⇒ 任何运行时上两边同开同关。
if (!defaultSqliteAvailable()) delete CLI_TOOL_PROMPT_PHRASES.sqlite_query;

// issue #1210 A（P1-1）：默认挂在工具面上、但**不在** CLI 注册面（`CLI_TOOL_NAMES_FULL`）里的工具
// 的提示词短语表——`buildCliToolsSystemPrompt({ mountedNames })` 用它把「本工具面另注册」行里的
// 名字译成短语。`recall_read` / `recall_ask` 文案与里程碑 1（工具自身 description）口径一致：
// recall_read 是首选回忆入口，recall_ask 标低优先级/最后手段。key 必须是真实工具名。
export const MOUNTED_TOOL_PROMPT_PHRASES = {
  note_take: "note_take 记下后面还要用的具体值/决定",
  note_read: "note_read 按 key 读回笔记",
  note_list: "note_list 列出已记笔记的 key",
  note_forget: "note_forget 撤销一条笔记",
  recall_read: "recall_read 从账本逐字取回某轮历史，或按字面/正则在被折叠的历史里检索片段（首选回忆入口）",
  recall_ask: "recall_ask 让回忆子代理在指定轮区间里找证据（多轮 grep/slice；只回答案与可回验证据；低优先级/最后手段）",
  scene_tools: "scene_tools 按 scene id 载入整组场景工具（下一轮起生效）",
};

// 「本工具面另注册」行：只输出传入名字 ∩ 短语表交集（按传入顺序），交集为空 ⇒ 不输出该行。
function buildCliToolsMountedLine(mountedNames) {
  const parts = [];
  for (const name of mountedNames) {
    const phrase = MOUNTED_TOOL_PROMPT_PHRASES[name];
    if (typeof phrase === "string" && phrase !== "") parts.push(phrase);
  }
  return parts.length === 0 ? "" : `\n本工具面另注册：${parts.join("、")}。`;
}

/**
 * 注册面的单一来源（issue #312(b) R2）：`createCliTools` 的 `tools` 与提示词清单行都从这里来，
 * 于是一处改、两处同变。文件工具的 definitions 与 `src/tools/file-tools.js` 的 `FILE_TOOL_DEFINITIONS`
 * 同一数组（`createFileTools` 只是 structuredClone 它），这里直接取原数组：清单行为此不需要 cwd。
 */
export function cliToolDefinitions({ todo = true, delegate = false } = {}) {
  const todoEnabled = todo !== false;
  // issue #617 P2：`delegate` 默认**关**（显式开启才注册）。两个开关各自独立过滤，互不牵连——
  // `--no-todo --delegate` 是合法组合。
  const delegateEnabled = delegate === true;
  // 261202-07 B3：sqlite_query 必须与库同源。库那边（createFileTools）按 defaultSqliteAvailable()
  // 决定挂不挂；这里取同一个谓词决定是否把 SQLITE_QUERY_DEFINITION 接进注册面，于是模型看得见、
  // 也能调。短语表侧下方按同一谓词同开同关（两侧同源 ⇒ 双向核对恒成立）。
  const sqliteTools = defaultSqliteAvailable() ? [SQLITE_QUERY_DEFINITION] : [];
  return [...FILE_TOOL_DEFINITIONS, ...sqliteTools, ...schemas, DELEGATE_DEFINITION]
    .filter((schema) => todoEnabled || !TODO_TOOL_NAMES.has(schema.name))
    .filter((schema) => delegateEnabled || !DELEGATE_TOOL_NAMES.has(schema.name));
}

/**
 * 双向核对（装配期，不是文本扫描）：短语表的 key 集合 ⇄ 注册面的 name 集合。
 * 两侧任一方向不吻合都抛错——这就是「注册面 ⊆ 提示词」（漏列）与「提示词 ⊆ 注册面」（陈旧手抄）。
 */
/**
 * 双向核对（装配期，不是文本扫描）：短语表的 key 集合 ⇄ 注册面的 name 集合。
 * 两侧任一方向不吻合都抛错——这就是「注册面 ⊆ 提示词」（漏列）与「提示词 ⊆ 注册面」（陈旧手抄）。
 * `fullNames` = **全量注册面**（todo=true 那份）：短语表是静态表，todo=false 只是本轮少拼一段，
 * 不能拿它当「陈旧」的依据（否则 todo_* 四条会被误报成手抄残留）。
 *
 * @param {string[]} names 本轮注册面（清单行要拼的那些名字）
 * @param {object} [options]
 * @param {Record<string, CliToolPromptPhraseEntry>} [options.phrases] 短语表
 * @param {string[]} [options.fullNames] 陈旧核对的基准集（缺省 = `names`；tsc 的 JSDoc 解析在
 *   `「` 这种全角括号上会报 TS1127，故这里不引号）
 */
function assertPromptPhraseTableMatches(names, { phrases = CLI_TOOL_PROMPT_PHRASES, fullNames = names } = {}) {
  const registered = new Set(names);
  const stale = Object.keys(phrases).filter((name) => !new Set(fullNames).has(name));
  if (stale.length > 0) {
    throw new Error(`工具清单短语表里有注册面没有的名字：${stale.join("、")}`
      + "（提示词 ⊄ 注册面：删了工具却留着文案；要么把名字加回注册面，要么删掉这条短语）");
  }
  const missing = [...registered].filter((name) => phrases[name] === undefined);
  if (missing.length > 0) {
    throw new Error(`注册面上的工具没有清单文案：${missing.join("、")}`
      + "（注册面 ⊄ 提示词：宁可抛错，也不要在模型视野里静默少一个工具）");
  }
}

/**
 * 工具清单行：遍历注册面顺序，按分段样式取短语拼接，以「。」收尾（基础段自身是完整句子，issue #69）。
 *
 * @param {string[]} names 注册面（顺序即输出顺序）
 * @param {object} [options]
 * @param {Record<string, CliToolPromptPhraseEntry>} [options.phrases] 短语表
 * @returns {string}
 */
function buildCliToolsToolListLine(names, { phrases = CLI_TOOL_PROMPT_PHRASES } = {}) {
  const segments = [];
  let current = null;
  for (const name of names) {
    const entry = phrases[name];
    const style = CLI_TOOL_PROMPT_GROUPS[entry.group];
    if (style === undefined) {
      throw new Error(`工具清单短语表里 "${name}" 的 group "${entry.group}" 不是已知分段`);
    }
    if (current?.group !== entry.group) {
      current = { group: entry.group, parts: [], style };
      segments.push(current);
    }
    current.parts.push(entry.phrase);
  }
  let line = "";
  for (const segment of segments) {
    line += segment.style.lead + segment.parts.join(segment.style.join) + (segment.style.note ?? "");
  }
  return `${line}。`;
}

// ADR-010：「跳了什么 + 怎么撤销」必须进提示词——
// 模型不知道被排除就无从发起取回。排除账同时写在工具结果尾部。
/**
 * 「重跑同一命令可能得到不同的值」这半句在提示词里出现两处（261126-45 导出）：两处后半不同，
 * 所以只抽共同的前半，由调用方各接各的尾巴。
 */
export const RERUN_VALUE_DRIFT_CLAUSE = "重跑同一命令可能得到不同的值";

const CLI_TOOLS_SYSTEM_PROMPT_VENDOR =
  "\n目录类工具（tree）默认跳过 node_modules、dist、build、target、vendor 与 . 开头的目录（结果尾部会回报跳过数量）；要一起看传 include_vendor=true、include_hidden=true";

// issue #746（B1）：本段的四句笔记指令以前是**硬编码在基础段里**的，于是 `--no-notes` /
// `ERIX_NO_NOTES=1`（以及 `--tools` 把笔记工具过滤掉）时，提示词仍在命令模型去调三个**不存在**的
// 工具。现在拆成两块：有笔记工具面时逐字沿用原文（golden 不动），没有时走「重读源文件」那一份。
// 证据 = 装配后的工具面（`bin/cli.js` / `bin/repl.js` 从真名单现推），不是提示词自己的假设。
const CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NOTES = `拿到后面还要用的具体值/决定时，立刻 note_take；
需要早期细节而想不起来时，先 note_list 再 note_read，不要猜。
若你决定重读文件而不先查笔记（note_list/note_read），必须在可见输出里用一行说明理由（如「笔记可能过期，需最新行号」），便于审计你的取回决策。
${RERUN_VALUE_DRIFT_CLAUSE}；后续需要精确值时先 note_take 记下，不要凭记忆。
`;
/** 无笔记工具面那一份（一个 `note_*` 都不出现）：取回只剩「重读」这一条真能跑的路。 */
const CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NO_NOTES = `本场没装配笔记工具，要留住后面还要用的具体值/决定，就写进交付物或可见输出；
需要早期细节而想不起来时，请重读源文件（或改用只读方式复核），不要凭记忆，也不要猜。
${RERUN_VALUE_DRIFT_CLAUSE}；不要为了补全输出而重跑有副作用的命令。
`;

const CLI_TOOLS_SYSTEM_PROMPT_BASE_MIDDLE_HEAD = `

[你的处境]
上下文会被折叠，早期细节你会真的忘记——不是记不清，是没有。
`;

/**
 * 「[工具纪律]」首条 bullet（无 todo 分句的基础部分；todo 分句拼在它后面）。
 *
 * 261126-45：导出——它被 `test/tools.test.js` 逐字钉过，改文案要同时改两处；现在测试只写常量名。
 * 声明必须住在 `CLI_TOOLS_SYSTEM_PROMPT_BASE_MIDDLE_TAIL` **之前**（ESM 顶层 `const` 有 TDZ）。
 */
export const CLI_TOOLS_SYSTEM_PROMPT_PLAN_BULLET = "- 复杂任务先规划并逐步执行";

const CLI_TOOLS_SYSTEM_PROMPT_BASE_MIDDLE_TAIL = `内部思考（reasoning）一律使用英文；对用户的可见输出不受此限，跟随用户语言。
终稿的结束协议 JSON 必须带 findings 字段，只把归档输出中出现过的字面值声明为 label→精确值（如 "findings":{"nonce":"abc123"}）；不要声明计数/次数/引用等派生结论；没有关键值时省略该字段。

[工具纪律]
${CLI_TOOLS_SYSTEM_PROMPT_PLAN_BULLET}`;

/**
 * 「具体数值来源」那条 bullet：有笔记面时指名取回工具，没有时不指（issue #746）。
 *
 * 261126-45：导出。这两句 bullet 被测试逐字钉过 ⇒ 改文案要同时改源码与测试两处。
 * 导出后测试只写常量名，文案的家仍然只有一个。
 */
export const CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NOTES =
  "- 具体数值必须来自当前工具返回或 note_read，不得编造";
export const CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NO_NOTES =
  "- 具体数值必须来自当前工具返回，不得编造";

// issue #1210 A（P1-1）：`recall_read` 在工具面上时的「你的处境」变体与数值来源 bullet。
// recallRead=false 时逐字沿用上面既有常量（golden 不动）；=true 时在锥点句后追加一句 recall_read 指引。
// 锥点句与既有常量里的那一句逐字相同（用 replace 插入 ⇒ 锚点对不上时会报错式地不生效，而非静默错插）。
const CLI_TOOLS_RECALL_READ_GUIDE =
  "笔记没记过、但曾出现在本会话或工具结果里的原文细节，用 recall_read({pattern, fromRound, toRound}) 在账本里检索："
  + "先猜高辨识度字面（函数名、路径、行号、错误文案等），不命中就换 pattern 或收窄轮区间，不要猜。"
  + "确实要最新内容时再重读源文件，并在可见输出说明理由。";
const CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NOTES_WITH_RECALL =
  CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NOTES.replace(
    "需要早期细节而想不起来时，先 note_list 再 note_read，不要猜。",
    "需要早期细节而想不起来时，先 note_list 再 note_read，不要猜。\n" + CLI_TOOLS_RECALL_READ_GUIDE);
// issue #1210 评审②（minor）：无笔记面不再用 replace 拼锥点句——那样会先说「请重读源文件」、
// 后接的指引又说「确实要最新内容时再重读源文件」，对历史原文的优先序自相矛盾。这是一份
// **专用**处境段：没笔记时，早期细节想不起来 → 若曾出现在会话/工具结果里先 recall_read 检索；
// 确实要最新文件内容时再重读源文件。
const CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NO_NOTES_WITH_RECALL = `本场没装配笔记工具，要留住后面还要用的具体值/决定，就写进交付物或可见输出；
需要早期细节而想不起来时，若那段原文曾出现在本会话或工具结果里，先用 recall_read({pattern, fromRound, toRound}) 在账本里检索：先猜高辨识度字面（函数名、路径、行号、错误文案等），不命中就换 pattern 或收窄轮区间，不要猜；确实要最新文件内容时再重读源文件（或改用只读方式复核），不要凭记忆。
${RERUN_VALUE_DRIFT_CLAUSE}；不要为了补全输出而重跑有副作用的命令。
`;
export const CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NOTES_WITH_RECALL =
  "- 具体数值必须来自当前工具返回（含 recall_read）或 note_read，不得编造";
export const CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NO_NOTES_WITH_RECALL =
  "- 具体数值必须来自当前工具返回（含 recall_read），不得编造";

// todo 段②：工具纪律行首条 bullet 的 todo 分句（接在基础段「先规划并逐步执行」之后）
const CLI_TOOLS_SYSTEM_PROMPT_TODO_DISCIPLINE =
  "；长任务用 todo_add 记录进度、todo_done 标记完成，随时 todo_list 核对剩余项";

const CLI_TOOLS_SYSTEM_PROMPT_BASE_TAIL_HEAD = `
- 大文件用 readFile 的 offset/limit 分段读取，操作后验证结果
`;

const CLI_TOOLS_SYSTEM_PROMPT_BASE_TAIL_REST = `- 不要主动读取密钥、凭据或 .env 文件；只用本次工具返回明确给出的来源
- 任务完成后直接汇报结果，默认使用中文`;

const CLI_TOOLS_SYSTEM_PROMPT_BASE_TAIL = `${CLI_TOOLS_SYSTEM_PROMPT_BASE_TAIL_HEAD}${CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NOTES}
${CLI_TOOLS_SYSTEM_PROMPT_BASE_TAIL_REST}`;

/** 默认（含 todo、不含 delegate）注册面上的工具名顺序 = 清单行顺序（issue #312(b)：单一来源）。 */
const CLI_TOOL_NAMES = cliToolDefinitions().map((schema) => schema.name);
const CLI_TOOL_NAMES_NO_TODO = cliToolDefinitions({ todo: false }).map((schema) => schema.name);
const CLI_TOOL_NAMES_DELEGATE = cliToolDefinitions({ delegate: true }).map((schema) => schema.name);
const CLI_TOOL_NAMES_NO_TODO_DELEGATE = cliToolDefinitions({ todo: false, delegate: true })
  .map((schema) => schema.name);
/**
 * **全量注册面**（todo + delegate 都开）——短语表「陈旧」核对的基准集（issue #617 P2）。
 * 短语表是静态表，开关关掉只是本轮少拼一段，不能拿「本轮的面」当陈旧依据；否则 `delegate`
 * 一关就会被误报成手抄残留（与 todo 段同一个坑，见 `assertPromptPhraseTableMatches`）。
 */
export const CLI_TOOL_NAMES_FULL = cliToolDefinitions({ todo: true, delegate: true }).map((schema) => schema.name);

export const CLI_TOOLS_SYSTEM_PROMPT = buildCliToolsSystemPrompt();

/**
 * --tools 白名单过滤（chat/repl 共用）：对组合后的工具集做 allowlist。
 * 未知工具名 → onUnknown 警告（调用方写 stderr）并忽略；过滤后为空 → 抛错（调用方转 usageError）。
 */
export function filterToolsByAllowlist(tools, allowlist, { onUnknown, knownCandidates } = {}) {
  if (allowlist === undefined || allowlist === null) return tools;
  const requested = String(allowlist)
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const list = Array.isArray(tools) ? tools : [];
  // issue #261213-02 F1：「已知」全集默认是传进来的工具面；给了 `knownCandidates`（含 deferred 的
  // 完整清单）时，未知判定与「过滤后为空」判定都改以它为准——deferred 工具首轮不在声明集里，
  // 不能因此被当未知工具、也不能因此把配置判成空（这正是「只允许 deferred 工具被过滤成空」的病根）。
  const fullList = knownCandidates === undefined || knownCandidates === null
    ? list
    : (Array.isArray(knownCandidates) ? knownCandidates : []);
  const known = new Set(fullList.map((tool) => tool?.name));
  for (const name of requested) {
    if (!known.has(name)) onUnknown?.(`警告：--tools 中的工具名 "${name}" 不存在，已忽略`);
  }
  // 只要请求里有**任一个**名字确实存在（哪怕它这轮还没装载、首轮不在声明集），配置就有效；
  // 全是未知名才判空报错。不传 knownCandidates 时 known 就是 tools ⇒ matched 空 ⟺ filtered 空，
  // 与旧行为逐字等价（既有「过滤后为空 → usageError」用例不变）。
  const matched = requested.filter((name) => known.has(name));
  if (matched.length === 0) {
    throw new Error("--tools 过滤后没有可用工具，请检查工具名列表");
  }
  const allowed = new Set(requested);
  return list.filter((tool) => allowed.has(tool?.name));
}

/**
 * 已装配 store 的**完整工具清单**（含 deferred 与 `scene_tools`）：遍历 `selected` 里每个场景的
 * `definitions`（createScene 保留全部定义，direct 与 deferred 都在里面）。给 `--tools` 白名单当
 * 「已知全集」用（issue #261213-02 F1）：白名单要能认得 deferred 工具与 `scene_tools`，而不是只认
 * 首轮声明集——后者正是「只允许 deferred 工具被当未知/滤成空」的来源。
 * @param {{ get?: (id: string) => { definitions?: any[] } | undefined }} store
 * @param {string[]} selected
 * @returns {any[]}
 */
export function collectAssembledToolDefinitions(store, selected) {
  /** @type {any[]} */
  const out = [];
  if (!store || typeof store.get !== "function" || !Array.isArray(selected)) return out;
  for (const id of selected) {
    const scene = store.get(id);
    if (scene && Array.isArray(scene.definitions)) out.push(...scene.definitions);
  }
  return out;
}

/** 懒加载被白名单掐掉时的告警原文（chat / repl 共用一份，两条边不各自漂）。 */
export const LAZY_LOAD_DISABLED_WARNING = "懒加载已失效：--tools 未包含 scene_tools";

/**
 * 白名单把 `scene_tools` 滤掉、而目录段**非空**（还有未装载的 deferred 场景）⇒ stderr 明确告警，
 * 不静默（issue #261213-02 F1）。三种情况不告警：没给白名单（scene_tools 本来就在场）；白名单含
 * `scene_tools`（没掐它）；目录段为空（本就没有 deferred 可搜，懒加载无所谓失效）。
 * @param {{ toolsAllowlist?: string | null, surface: { scenes?: () => any[] } | any[], write?: (message: string) => void }} args
 * @returns {void}
 */
export function warnLazyLoadDisabled({ toolsAllowlist, surface, write = (message) => console.error(message) } = {}) {
  if (toolsAllowlist === undefined || toolsAllowlist === null) return;
  const requested = new Set(
    String(toolsAllowlist).split(",").map((name) => name.trim()).filter((name) => name !== ""),
  );
  if (requested.has("scene_tools")) return;
  const scenes = typeof surface?.scenes === "function" ? surface.scenes() : surface;
  const catalog = renderSceneCatalog(scenes);
  if (catalog === undefined || catalog === "") return;
  write(LAZY_LOAD_DISABLED_WARNING);
}

/**
 * 拼 CLI 系统提示（工具清单行由注册面生成，其余段落是固定文案）。
 *
 * 根 `@param {object} [input]` 是**必须**的：只有逐属性的 `@param {boolean} [input.delegate]`
 * 而没有根声明时，`tsc --strict` 会把整个 `input` 推成 `boolean | undefined`（取第一条属性声明的
 * 类型当参数类型），于是每个调用点都报 TS2345「`{ todo, delegate }` 不可赋给 `boolean | undefined`」。
 * 症状出现在**调用点**、病根在这个 JSDoc——所以根修在这里，新老调用点一起干净。
 *
 * @param {object} [input] 选项包（整体可省：`buildCliToolsSystemPrompt()` 是 golden 用法）。
 * @param {boolean} [input.todo] 是否拼 todo 段（`--no-todo` 传 false）。
 * @param {boolean} [input.delegate] 是否把 `delegate` 拼进清单行（缺省 false：默认关）。
 * @param {string[]} [input.names] 注册面上的工具名（缺省用真注册面）；测试拿它做变异反证而不动源码。
 * @param {Record<string, CliToolPromptPhraseEntry>} [input.phrases] 短语表（缺省 `CLI_TOOL_PROMPT_PHRASES`）。
 * @param {string[]} [input.fullNames] 「陈旧」核对的基准集（缺省 = todo+delegate 全开的全量注册面）。
 * @param {boolean} [input.notes] 笔记工具面在不在（issue #746，B1）。缺省 **true** = 默认装配面确实带着
 *   整族 `note_*`（chat / repl / `erix_run` 都是），所以缺省路径的字节逐字不变（golden 钉着）。
 *   `--no-notes` / `ERIX_NO_NOTES=1` / `--tools` 滤掉笔记工具时，调用方从**装配后的真工具面**现推并传
 *   `notes: false` ⇒ `[你的处境]` 那段与「具体数值来源」那条 bullet 里**一个 `note_*` 都不出现**：
 *   提示词不再命令模型去调一个场上不存在的工具。它是**事实的投影**，不是提示词自己的假设。
 */
export function buildCliToolsSystemPrompt({
  todo = true,
  delegate = false,
  names,
  phrases = CLI_TOOL_PROMPT_PHRASES,
  fullNames,
  notes = true,
  recallRead = true,
  mountedNames = undefined,
} = {}) {
  // ADR-015：ResourceStore 退出模型视野——所有宿主形态同一份提示词，不提 opaque 工件/路径。
  // issue #69：todo=false 时拼接无 todo 段的基础提示（--no-todo / ERIX_NO_TODO）。
  // issue #617 P2：delegate 默认关 ⇒ 缺省清单行与 0.28.0 发布时**逐字节一致**（golden 钉着）。
  // issue #312(b) R2：清单行由注册面生成（不再手抄），其余段落照旧拼接，输出逐字节不变。
  const todoEnabled = todo !== false;
  const delegateEnabled = delegate === true;
  const effectiveNames = names ?? (todoEnabled
    ? (delegateEnabled ? CLI_TOOL_NAMES_DELEGATE : CLI_TOOL_NAMES)
    : (delegateEnabled ? CLI_TOOL_NAMES_NO_TODO_DELEGATE : CLI_TOOL_NAMES_NO_TODO));
  const effectiveFull = fullNames ?? (names ?? CLI_TOOL_NAMES_FULL);
  assertPromptPhraseTableMatches(effectiveNames, { phrases, fullNames: effectiveFull });
  const list = buildCliToolsToolListLine(effectiveNames, { phrases, fullNames: effectiveFull });
  const hasNotes = notes !== false;
  const hasRecall = recallRead !== false;
  // issue #1210 A：默认挂载但不在注册面里的工具名 ⇒ 清单行后追加一行「本工具面另注册」。缺省不输出。
  const mountedLine = Array.isArray(mountedNames) ? buildCliToolsMountedLine(mountedNames) : "";
  // issue #1210 A：recall_read 在面上时在锥点句后多一句 recall_read 指引；不在时逐字沿用既有常量。
  // （外层三元 = recall、内层三元 = notes，保留 `hasNotes ? CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NOTES`
  // 这个子串不变，它是 `test/prompt-note-coverage-746.test.js` G2 的「处境段接了 notes 分支」可检证据。）
  const situationBlock = hasRecall
    ? (hasNotes ? CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NOTES_WITH_RECALL : CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NO_NOTES_WITH_RECALL)
    : (hasNotes ? CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NOTES : CLI_TOOLS_SYSTEM_PROMPT_SITUATION_NO_NOTES);
  const sourceBullet = hasRecall
    ? (hasNotes ? CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NOTES_WITH_RECALL : CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NO_NOTES_WITH_RECALL)
    : (hasNotes ? CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NOTES : CLI_TOOLS_SYSTEM_PROMPT_SOURCE_BULLET_NO_NOTES);
  return list
    + mountedLine
    + CLI_TOOLS_SYSTEM_PROMPT_VENDOR
    + "。"
    + CLI_TOOLS_SYSTEM_PROMPT_BASE_MIDDLE_HEAD
    + situationBlock
    + CLI_TOOLS_SYSTEM_PROMPT_BASE_MIDDLE_TAIL
    + (todoEnabled ? CLI_TOOLS_SYSTEM_PROMPT_TODO_DISCIPLINE : "")
    + CLI_TOOLS_SYSTEM_PROMPT_BASE_TAIL_HEAD
    + sourceBullet
    + "\n"
    + CLI_TOOLS_SYSTEM_PROMPT_BASE_TAIL_REST;
}

/**
 * 归档提示（issue #746，B1 的第三处）：`notes: false` 时不再叫模型去查 `note_list` / `note_read`，
 * 而是让它重读源文件 / 只读复核。缺省 `true` 让既有 golden 逐字节不变。
 *
 * @param {string | undefined} archiveDir 归档目录（没给就一个字节也不加）
 * @param {{ notes?: boolean }} [options] `notes` = 笔记工具面在不在（证据从装配后的真工具面现推）
 * @returns {string}
 */
export function buildArchiveNotice(archiveDir, { notes = true } = {}) {
  if (typeof archiveDir !== "string" || archiveDir.length === 0) return "";
  return notes === false
    ? "\n\n[工具输出归档]\n大输出已由引擎全量归档。本场没装配笔记工具：后续需要精确值时请重读源文件（只读复核），不要凭记忆补值，也不要重跑命令；无法确定性重算时请省略对应 findings 声明。"
    : "\n\n[工具输出归档]\n大输出已由引擎全量归档。后续需要精确值时先用 note_list 查找记录，再用 note_read 读取；若未记录且无法确定性重算，请省略对应 findings 声明，不要凭记忆补值，也不要重跑命令。";
}




function isBackgroundCommand(command) {
  return command.trim().endsWith("&");
}

// 命令未找到（exit 127 / “command not found”）的安装建议表（按命令名）。
// 只影响结果尾部一行提示，不改退出码、不改结果主体。未入表的命令走通用措辞。
const EXEC_INSTALL_HINTS = {
  grep: "debian: apt-get install grep / alpine: apk add busybox-extras",
  rg: "debian: apt-get install ripgrep / alpine: apk add ripgrep",
  find: "debian: apt-get install findutils / alpine: apk add findutils",
  sed: "debian: apt-get install sed / alpine: apk add busybox",
  awk: "debian: apt-get install mawk / alpine: apk add busybox",
  sqlite3: "debian: apt-get install sqlite3 / alpine: apk add sqlite",
};

/**
 * 取命令里的程序名（用于安装建议）。不能只取第一个空白 token：
 * `sudo rg`、`FOO=1 rg`、`env rg`、`'rg'` 都取不到真程序名。改成：跳过 `KEY=VALUE`
 * 环境变量前缀与 sudo/env/nohup/command/time 这类包装词，并剥掉包裹的引号，再取 basename。
 */
const COMMAND_WRAPPER_WORDS = new Set(["sudo", "env", "nohup", "command", "time"]);
const ENV_ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/u;
function stripEnclosingQuotes(token) {
  return token.replace(/^['"`]+/u, "").replace(/['"`]+$/u, "");
}
export function firstCommandName(command) {
  const tokens = String(command).trim().split(/\s+/u).filter(Boolean);
  for (const raw of tokens) {
    const token = stripEnclosingQuotes(raw);
    if (token === "") continue;
    if (COMMAND_WRAPPER_WORDS.has(token)) continue; // sudo / env / nohup / command / time
    if (ENV_ASSIGNMENT_PREFIX.test(token)) continue; // KEY=VALUE 环境变量前缀
    return token.split("/").pop();
  }
  return "";
}

/**
 * 命令未找到时的尾部提示：命中 exit 127 或 stderr 里的 “command not found”/“: not found”。
 * 命中已知命令名给具体安装建议，否则给通用措辞；两都附「或由宿主提供该命令」。不命返回空串。
 */
function execCommandNotFoundHint({ code, stderr, command }) {
  const stderrText = String(stderr ?? "");
  const looksNotFound = code === 127 || /command not found|: not found/u.test(stderrText);
  if (!looksNotFound) return "";
  const name = firstCommandName(command);
  const install = EXEC_INSTALL_HINTS[name];
  const prefix = install
    ? `命令 \`${name}\` 未找到（可能未安装）。安装建议（${name}）：${install}`
    : `命令 \`${name}\` 未找到（exit 127 / not found）。请确认已安装该命令`;
  return `\n提示：${prefix}；或由宿主提供该命令。`;
}

function executeExecCommand(input, cwd, execCeilingMs) {
  const command = input?.command;
  if (typeof command !== "string") {
    return Promise.resolve("错误：命令必须是字符串");
  }

  if (isBackgroundCommand(command)) {
    const child = spawn(
      "/bin/sh",
      ["-c", command],
      { cwd, detached: true, stdio: "ignore" },
    );
    // issue #1304：**spawn 的失败是异步的 `error` 事件**（ENOENT / EPERM / EMFILE …），不是抛。
    // 原先这里只 `child.unref()` 就走 ⇒ 没人监听 `error` ⇒ 未处理的 'error' 事件把整个进程
    // 打死（一次工具调用本该回一段错误文本给模型，而不是带走 CLI）。现在立刻挂上监听，
    // 把失败转成工具结果文本；`unref()` 保留（后台服务不得拖住进程退出）。
    // 错误信息不吞：`code` 与 `message` 逐字进文案。
    return new Promise((resolve) => {
      let settled = false;
      /** @type {string | null} */
      let failureDetail = null;
      child.on("error", (error) => {
        failureDetail = [error?.code, error?.message ?? String(error)]
          .filter((part) => part !== undefined && part !== null && part !== "")
          .join("：");
        if (settled) return;
        settled = true;
        resolve(`错误：后台命令启动失败：${failureDetail}`);
      });
      child.unref();
      // spawn 的失败在下一个宏任务之前报出来；没报出来就算启动成功（保持改造前
      // 「立即返回」的语义）。`pid === undefined` 是 spawn 根本没起子进程的兜底。
      setImmediate(() => {
        if (settled) return;
        settled = true;
        if (child.pid === undefined) {
          resolve(`错误：后台命令启动失败：${failureDetail ?? "spawn 未产生子进程（无 pid）"}`);
          return;
        }
        resolve(
          `服务已启动（PID ${child.pid ?? "未知"}）：${truncateDisplayText(command.trim(), 200)}`,
        );
      });
    });
  }

  const timeoutMs = getCommandTimeoutMs(command, {
    ceilingMs: execCeilingMs,
    requestedMs: input?.timeoutMs,
  });
  return new Promise((resolve) => {
    execFile(
      "/bin/sh",
      ["-c", command],
      { cwd, timeout: timeoutMs, maxBuffer: EXEC_MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve("错误：命令输出超过 1MB 上限");
          return;
        }
        if (error?.killed || error?.code === "ETIMEDOUT") {
          resolve(`错误：命令超时（${timeoutMs}ms）被终止`);
          return;
        }

        const output = [stdout, stderr].filter(Boolean).join("");
        // 命令未找到（exit 127 / stderr 命中 not found）只往尾部追加一行安装建议，
        // 不改结果主体、不改退出码语义（只加提示）。
        const notFoundHint = execCommandNotFoundHint({ code: error?.code, stderr, command });
        if (output) {
          resolve(output + notFoundHint);
          return;
        }
        if (error) {
          resolve(`exit ${error.code ?? "未知"}（命令失败）` + notFoundHint);
          return;
        }
        resolve("exit 0（无输出）");
      },
    );
  });
}

/**
 * Head+tail truncation for oversized tool output (host layer).
 *
 * 保留开头（命令上下文 / 第一条结果）与结尾（报错、exit 行、汇总），中间省略并标注字符数。
 * 之前的 head-only 截断会把尾部报错信息整段丢掉（issue #32 #2）。本函数不按工具名分支：
 * exec 结果经它截断；readFile 不经过它（自带 offset/limit 的 head+offset 窗口，行为不变）。
 *
 * @param {string} text
 * @param {number} limit 保留的总字符数上限（head + tail）
 * @param {string} omittedNote
 * @returns {string}
 */
export function headTailTruncate(text, limit, omittedNote) {
  if (text.length <= limit) return text;
  const tailLength = Math.max(1, Math.floor(limit * TRUNCATE_TAIL_SHARE));
  const headLength = Math.max(0, limit - tailLength);
  // 不切碎代理对（CJK 之外的 emoji 会占两个 UTF-16 单元）
  const head = text.slice(0, headLength).replace(/[\uD800-\uDBFF]$/u, "");
  const tail = text.slice(text.length - tailLength).replace(/^[\uDC00-\uDFFF]/u, "");
  const omitted = text.length - head.length - tail.length;
  return `${head}\n[${omittedNote(omitted, text.length)}]\n${tail}`;
}

export function truncateResult(result) {
  const text = String(result ?? "");
  if (/\n\[完整输出(?:已归档|归档失败)：[^\n]+\]$/u.test(text)) return text;
  return headTailTruncate(
    text,
    OUTPUT_LIMIT,
    (omitted, total) => `中间省略 ${omitted} 字符，共 ${total} 字符`,
  );
}

const TOOL_INPUT_LIMIT = 120;
const TOOL_RESULT_LIMIT = 200;
const TOOL_EXEC_RESULT_LIMIT = 4096;
const TOOL_FIELD_LIMIT = 80;

function summarizeToolInput(name, input) {
  if (
    input
    && typeof input === "object"
    && !Array.isArray(input)
    && (name === "exec" || name === "readFile" || name === "writeFile" || name === "edit")
  ) {
    const primaryField = name === "exec" ? "command" : "path";
    if (typeof input[primaryField] === "string") {
      return truncateDisplayText(input[primaryField], TOOL_INPUT_LIMIT);
    }
  }

  // 与 pi 对齐：终端回显不做内容检测/打码，只按显示宽度截断；
  // 凭据安全由 token hub 等执行侧职责保障（issue #55）
  const serialized = JSON.stringify(input, (key, value) => (typeof value === "string"
    ? truncateDisplayText(value, TOOL_FIELD_LIMIT)
    : value));
  return truncateDisplayText(serialized ?? input, TOOL_INPUT_LIMIT);
}

/**
 * 工具结果 → 可显示文本（`← name: …` 那一行的正文）。
 *
 * 优先 `{content: string}`：issue #195 的内容搜索工具按引擎支持的 `{content, metadata}` 形状返回
 * （跳过账/截断走结构化字段），回显取 content，否则终端会打出 `[object Object]`。
 *
 * 其余**对象/数组一律 JSON 紧凑序列化**（issue #617）。为什么是通用修法而不是再加一个键名：
 * #195 那条窄补丁只认 `content`，留下的类是「**每个返回对象的新工具都会重新踩一次**」——
 * `delegate`（#617）返回 `{ok, runId, state, termination, text}`（没有 `content`），于是落到
 * `String(payload)` 又打出 `[object Object]`：父 run 的界面上完全看不见子 run 回了什么。模型侧不受
 * 影响（引擎自己归一化 tool_result），坏掉的只有 CLI 这个调试器。所以判据从「键名白名单」换成
 * 「拿不到可展示的字符串就序列化」，下一个返回对象形状的工具不必再回来补第三刀。
 *
 * 序列化失败（循环引用、BigInt、`toJSON` 返回 undefined 等）**回落**到 `String(result ?? "")`
 * ——与改动前逐字一致；回显是调试设施，不许抛错把 CLI 打挂。
 *
 * @param {unknown} result
 * @returns {string}
 */
function toolResultDisplayText(result) {
  if (result !== null && typeof result === "object") {
    if (!Array.isArray(result) && typeof result.content === "string") return result.content;
    try {
      // 紧凑单行（默认无缩进）；结果里的换行由 JSON 自己转义成 \n，不破坏「一行一条回显」。
      const serialized = JSON.stringify(result);
      if (typeof serialized === "string") return serialized;
    } catch {
      // 循环引用 / BigInt：落到下面的 String(...)（改动前的行为）
    }
  }
  return String(result ?? "");
}

/**
 * `wrapExecuteTool` 的 `← name: …` 回显摘要（导出是给 CLI 回显边界测试用的，不是库面 API）。
 *
 * @param {string} name
 * @param {unknown} result
 * @returns {string}
 */
export function summarizeToolResult(name, result) {
  const text = toolResultDisplayText(result);
  // exec 输出可能是验证/回归脚本的多行结果，必须完整可见（对齐 exec 内部 4096 截断）
  const limit = name === "exec" ? TOOL_EXEC_RESULT_LIMIT : TOOL_RESULT_LIMIT;
  // exec 日志同用 head+tail：尾部报错/exit 比中段 filler 有价值（issue #32 #2）
  return name === "exec"
    ? headTailTruncate(
      text,
      limit,
      // 保留“中间省略 N 字符，共 M 字符”原子串（既有断言依赖），额外给一条可执行的续读写法：
      // 本截断按字符头尾保留、中段丢弃，要看中段就重跑并限行。
      (omitted, total) => `中间省略 ${omitted} 字符，共 ${total} 字符（被省略的是中段，头尾已保留）；` + "要看中段请重跑原命令并限行，例如末尾接 `| sed -n 'A,Bp'` 或 `| tail -n +N`",
    )
    : truncateDisplayText(text, limit);
}

export function wrapExecuteTool(
  executeTool,
  {
    output = console.log,
    getToolMetadata,
    returnMetadata = false,
  } = {},
) {
  if (typeof executeTool !== "function") {
    throw new TypeError("executeTool must be a function");
  }
  if (typeof output !== "function") {
    throw new TypeError("output must be a function");
  }
  if (getToolMetadata !== undefined && typeof getToolMetadata !== "function") {
    throw new TypeError("getToolMetadata must be a function");
  }

  // A one-argument wrapper makes runToolLoop pass its structured execution
  // context (toolUseId/round) while remaining compatible with direct callers.
  return async function wrappedExecuteTool(firstArg, positionalInput, positionalContext) {
    const structured = firstArg
      && typeof firstArg === "object"
      && !Array.isArray(firstArg)
      && typeof firstArg.name === "string";
    const name = structured ? firstArg.name : firstArg;
    const input = structured ? firstArg.input : positionalInput;
    const context = structured
      ? {
        ...(firstArg.context ?? {}),
        toolUseId: firstArg.id,
        // issue #184：引擎把 signal 放在结构化参数的**顶层**（src/loop/run-snapshot-executor.js:244），
        // 这里不并进来就是「signal 在 CLI 侧被丢的第一次」——工具拿不到中止信号。
        ...(firstArg.signal === undefined ? {} : { signal: firstArg.signal }),
      }
      : positionalContext;
    output(`→ ${name}: ${summarizeToolInput(name, input)}`);
    try {
      const result = await executeTool(name, input, context);
      output(`← ${name}: ${summarizeToolResult(name, result)}`);
      // ADR-016：replayable/rerunOf 元数据随可重放概念退役
      if (returnMetadata && typeof getToolMetadata === "function") {
        return { data: result };
      }
      return result;
    } catch (error) {
      output(`← ${name}: ${summarizeToolResult(name, `错误：${error?.message ?? String(error)}`)}`);
      throw error;
    }
  };
}

function normalizeCommand(command) {
  return String(command).replaceAll(/\r\n?/gu, "\n").trim();
}

/**
 * CLI / REPL 的「未知工具」口径：**抛** `未知工具：${name}`（issue #1060 M3 评审 F2）。
 *
 * 库面的 `assembleToolSurface` 把 `executeTool` 建在 `createToolRegistry` 上，未注册名字是**返回**
 * `Unknown tool: ${name}`（不抛）；但 CLI 与 REPL 自旧手拼时代起就是**抛**——提示词、错误回显与
 * `bin/tools.test` 一类断言都按「抛」写。装配收敛到一处后，这条口径不能默默变，于是包住装配面
 * 的这层实现只保留一份：`createCliTools` 自己用它（外加 CLI 特有的 lastToolMetadata 记账），
 * `bin/cli.js` 与 `bin/repl.js` 拿整张 surface 时也用它。
 *
 * @param {{ executors?: Record<string, Function> }} surface `assembleToolSurface` 的返回（只读 `executors`）
 * @param {(name: string) => void} [options.onExecute] 每次真实执行**前**回调（`createCliTools` 用它记 `lastToolMetadata`）
 * @returns {(name: string, input: object, context?: object) => Promise<unknown>}
 */
export function createCliExecuteTool(surface, { onExecute } = {}) {
  return async function executeTool(name, input, context) {
    // `Object.hasOwn` 而不是直接取值：`executors` 是普通对象，`toString` / `constructor`
    // 这类名字会命中原型链上的函数，当成工具执行（issue #1060 评审第 4 轮）。
    const executors = surface?.executors ?? {};
    if (!Object.hasOwn(executors, name) || typeof executors[name] !== "function") {
      throw new Error(`未知工具：${name}`);
    }
    if (typeof onExecute === "function") onExecute(name);
    // 走装配面（= `createToolRegistry`）而不是直接调 executor：必填/类型校验与库面同一条口径，
    // 否则 skill / notes 这类 registry 支撑的工具会丢校验（issue #1060 评审第 4 轮）。
    return surface.executeTool(name, input, context);
  };
}

/**
 * 装配留痕（重名 / part 缺 `executeTool` / 非法 `name`）的人读文案——`assembleToolSurface` 只记
 * `errors` 不抛，宿主（CLI / REPL）自己逐条告警；文案只在这里一份，两条边不各自漂（issue #1060 N3）。
 * @param {{ name?: string, error?: string }} issue
 * @returns {string}
 */
export function formatToolSurfaceError({ name, error } = {}) {
  return `警告：工具装配：${name ?? "(part)"}：${error ?? "未说明"}`;
}


/**
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {boolean} [options.todo]
 * @param {boolean} [options.delegate] issue #617 P2：是否注册 `delegate`（**默认 false**）。
 *   `true` 时必须同时注入 `delegateTool`——宿主（CLI）用库的 `createDelegateTool` 装配好
 *   `runChild` 再交进来；`bin/` 不自己拼 runChild，也不 import `child_process`。
 * @param {{executeTool: (name: string, input: object, context?: object) => Promise<object>}} [options.delegateTool]
 *   `createDelegateTool(...)` 返回的工具 part（`{ definitions, executeTool }`，issue #1060：只取
 *   `executeTool(name, input, context)` 的位置形态：definition 归库，名字与 schema 从 `cliToolDefinitions` 来，
 *   不在两个地方各存一份）。
 * @param {number | null} [options.execCeilingMs] exec 天花板（issue #433 T0）：装配处按 idle 算出的
 *   `execCeilingMsForIdle(...)`；`null`/未传 = 不钳（`getCommandTimeoutMs` 的默认行为）。
 */
export function createCliTools({
  cwd = process.cwd(),
  todo = true,
  delegate = false,
  delegateTool,
  execCeilingMs = null,
} = {}) {
  const root = path.resolve(cwd);
  const todoEnabled = todo !== false;
  const delegateEnabled = delegate === true;
  // 开关与实现必须同侧：一面有工具名、一面没执行器（或反过来）都是「提示词跟注册面各说各话」，
  // 那是装配期错误，宁可当场抛也不要在模型视野里静默少一个工具（issue #312(b) 的同一口径）。
  if (delegateEnabled && (delegateTool === null || typeof delegateTool !== "object"
    || typeof delegateTool.executeTool !== "function")) {
    throw new TypeError(
      "createCliTools({ delegate: true }) 必须注入 delegateTool（宿主先用 createDelegateTool 装配 runChild）",
    );
  }
  if (!delegateEnabled && delegateTool !== undefined) {
    throw new TypeError("createCliTools 收到 delegateTool 但 delegate !== true：开关与实现必须同侧");
  }
  // ADR-016：replayable 分类、重跑检测、auto-capture 全部退役；
  // lastToolMetadata 仅存工具名（元数据通道收窄）。
  let lastToolMetadata;

  // 文件工具四件套（readFile/tree/edit/writeFile）不再在 CLI 里各写一份：直接用
  // src/tools/file-tools.js 的规范实现（issue #184）。边界谓词不传 = 默认 () => true，
  // 与 CLI 历史行为一致（本地信任域，不做 containment；ADR-009 牢笼归宿主）。
  const fileTools = createFileTools({ cwd: root });

  // ---- todo 内置工具（issue #65：自 ~/.erix/skills/todo/skill.mjs 移植）----
  // 数据文件定位与格式与原 skill 完全一致：~/.erix/todos/<basename>-<hash8>.json
  // （basename+cwd 的 sha256 前 8 位，按 cwd 隔离），老数据天然兼容。
  // 内置化后工具返回可读字符串（原 skill 返回对象，由宿主序列化）。

  function todoDataFile() {
    const base = path.basename(root) || "root";
    const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
    return path.join(homedir(), ".erix", "todos", `${base}-${hash}.json`);
  }

  function loadTodos() {
    const file = todoDataFile();
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveTodos(todos) {
    const file = todoDataFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(todos, null, 2), "utf8");
  }

  function formatTodoList(todos) {
    if (todos.length === 0) return "（无任务）";
    const lines = todos.map((item) => `#${item.id} [${item.status}] ${item.text}`);
    return [`共 ${todos.length} 条任务`, ...lines].join("\n");
  }

  async function todoAdd({ text }) {
    if (typeof text !== "string" || text.trim() === "") {
      throw new TypeError("todo_add text 必须是非空字符串");
    }
    const todos = loadTodos();
    const id = todos.length > 0 ? Math.max(...todos.map((item) => Number(item.id) || 0)) + 1 : 1;
    const item = {
      id,
      text: String(text),
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    todos.push(item);
    saveTodos(todos);
    return `已添加任务 #${id}: ${item.text}`;
  }

  async function todoList({ status } = {}) {
    let todos = loadTodos();
    if (status === "pending" || status === "done") {
      todos = todos.filter((item) => item.status === status);
    }
    return formatTodoList(todos);
  }

  async function todoDone({ id }) {
    const todos = loadTodos();
    const item = todos.find((entry) => entry.id === Number(id));
    if (!item) {
      throw new Error(`任务不存在: id=${id}`);
    }
    item.status = "done";
    saveTodos(todos);
    return `已将任务 #${item.id} 标记为完成：${item.text}`;
  }

  async function todoClear() {
    const before = loadTodos().length;
    saveTodos([]);
    return `已清空全部任务（共 ${before} 条）`;
  }

  // issue #1060（M3）：装配点唯一。文件工具 part（createFileTools 本身就是合法 part：
  // `{definitions, executeTool(name,input,context)}`）+ 自有 exec/todo_*/（可选 delegate）part，
  // 一次 `assembleToolSurface`。对外 executeTool 仍在本函数里包一层：口径见 `createCliExecuteTool`
  // （未注册名**抛**），本处只接上 CLI 特有的 lastToolMetadata 记账。
  const ownExecutors = {
    exec: (input, context) => executeExecCommand(input, root, execCeilingMs),
  };
  // issue #69：--no-todo / ERIX_NO_TODO=1 时 todo 四工具不注册（schemas 同步过滤，见 return）。
  if (todoEnabled) {
    ownExecutors.todo_add = todoAdd;
    ownExecutors.todo_list = todoList;
    ownExecutors.todo_done = todoDone;
    ownExecutors.todo_clear = todoClear;
  }
  // issue #617 P2：派生工具的执行器由宿主注入（库不 fork / 不 spawn）；这里只把它接进自有 part，
  // 于是 chat / repl 都不需要再为它加分支（装配点只剩这一处）。
  if (delegateEnabled) {
    ownExecutors.delegate = (input, context) => delegateTool.executeTool("delegate", input, context);
  }
  // 自有 part 的 definitions：exec（恒有）+ todo_*（开关内）+ delegate（开关内）；文件工具与
  // sqlite 由 fileTools part 自己带来，名单以库里的 definitions 为准，避免两处漂移。
  const ownDefinitions = [
    ...schemas.filter((schema) => schema.name === "exec"
      || (todoEnabled && TODO_TOOL_NAMES.has(schema.name))),
    ...(delegateEnabled ? [DELEGATE_DEFINITION] : []),
  ];
  const ownPart = {
    definitions: ownDefinitions,
    executeTool: async (name, input, context) => {
      const executor = ownExecutors[name];
      return typeof executor === "function" ? executor(input, context) : undefined;
    },
  };
  // 文件工具与自有工具名字天然不相交 ⇒ 先到者赢规则不触发，errors 恒空。
  const surface = assembleToolSurface({ parts: [fileTools, ownPart] });

  // 「未知工具」抛口径与 lastToolMetadata 记账都在这一行接上（实现只有一份，见上方 createCliExecuteTool）。
  const executeTool = createCliExecuteTool(surface, {
    onExecute: (name) => { lastToolMetadata = { name }; },
  });

  return {
    // issue #312(b) R2：名字清单走单一来源 `cliToolDefinitions`（与提示词同源）；实现与
    // executor 仍来自 `createFileTools`，这里的 structuredClone 保留（对外形状不得共享引用）。
    tools: cliToolDefinitions({ todo: todoEnabled, delegate: delegateEnabled })
      .map((schema) => structuredClone(schema)),
    // issue #1060（M3）：让 `createCliTools` 自己也是一个合法工具 part（`{definitions, executeTool}`），
    // 于是 chat / repl 能把整张 CLI 面作为一个 part 交给 `assembleToolSurface`。`definitions` 与 `tools`
    // 同源同形（同一份 structuredClone 清单），不新增第二份事实。
    definitions: cliToolDefinitions({ todo: todoEnabled, delegate: delegateEnabled })
      .map((schema) => structuredClone(schema)),
    executeTool,
    getLastToolMetadata: () => lastToolMetadata,
    truncateResult,
  };
}

/**
 * issue #1095（M3）：把 CLI/REPL 的四个工具源包成**场景**、`register` 进一个 `createSceneStore`，
 * 再用 `createSceneSurface` 按 `selected` 装配。这是“哪些场景给这个 agent”从硬编码挪到
 * 宿主配置的落地点：`selected` 就是“现有全部 id”（行为与手拼 parts 逐字一致），将来宿主可按需只选子集。
 *
 * **store 对来源零特判**：`cli`（内置/file）、`skills`、`notes`、`mcp` 四个源在这里一模一样地
 * `register` 再 `resolve`——没有任何一个源走特殊通道（这正是工单 M3 判据要证的事）。
 *
 * - `cliTools`：`createCliTools` 的产出（无 id/summary 的 part）。包成 id="cli" 的场景，`definitions`
 *   逐字保留（`createScene` 只剥 execute），每个工具的 `execute` 转交给 `cliTools.executeTool`——保住
 *   `lastToolMetadata` 记账与“未知工具”抛口径（两层都在 `createCliExecuteTool` 里）。
 * - `skillTools` / `notesAssembler`：本身就是 `createScene` 产出（id 分别为 "skills" / "notes"），直接 register。
 * - `recallScenes`（issue #1194）：数组，来自 `createBuiltinRecallTools` / `createRecallAskTool`
 *   的 `createScene` 产出（id 分别为 "recall" / "recall_ask"）；排在 notes 之后、MCP server 场景之前，
 *   保住既有 cli → skill → notes → recall → mcp scenes → scene_tools 的顺序。
 * - `mcpScenes`（issue #1211）：数组，来自 `createMcpScenes`（一 server 一个场景，id = `srv_<server>`）；
 *   与其它源一样走同一 `register` 通道，排在 recall 之后、`scene_tools` 之前。模型可见面不出现 MCP 概念。
 *
 * @param {{ cliTools: { definitions: any[], executeTool: Function }, skillTools?: { id?: string, summary?: string, definitions?: any[], executeTool?: Function } | null, skillScenes?: any[], notesAssembler?: { id?: string, summary?: string, definitions?: any[], executeTool?: Function } | null, recallScenes?: any[], mcpScenes?: any[], enableSceneTools?: boolean }} parts
 * @returns {{ store: any, surface: any, selected: string[], loadState: any }}
 */
export function assembleCliScenes({ cliTools, skillTools, skillScenes, notesAssembler, recallScenes, mcpScenes, enableSceneTools = false } = {}) {
  // issue #1194 评审 N4：`recallScenes` 要么省略/null/数组；其它形状直接 fail-loud（不静默吞）。
  if (recallScenes !== undefined && recallScenes !== null && !Array.isArray(recallScenes)) {
    throw new TypeError("assembleCliScenes: recallScenes 必须是场景数组（或省略）");
  }
  const recallSceneList = Array.isArray(recallScenes) ? recallScenes : [];
  // issue #1211：`mcpScenes`（一 server 一个场景的数组）同口径——要么省略/null/数组，其它 fail-loud。
  if (mcpScenes !== undefined && mcpScenes !== null && !Array.isArray(mcpScenes)) {
    throw new TypeError("assembleCliScenes: mcpScenes 必须是场景数组（或省略）");
  }
  const mcpSceneList = Array.isArray(mcpScenes) ? mcpScenes : [];
  const store = createSceneStore();
  /** @type {string[]} */
  const selected = [];

  // 内置面（file + exec + todo + delegate）包成一个场景；execute 转交 cliTools.executeTool。
  store.register(createScene({
    id: "cli",
    summary: "CLI 内置工具（文件 / exec / todo / delegate）",
    tools: cliTools.definitions.map((definition) => ({
      ...definition,
      execute: (input, context) => cliTools.executeTool(definition.name, input, context),
    })),
  }));
  selected.push("cli");

  // skills / notes 已是 createScene 产出（带 id/summary），直接 register；selected 用其自带 id。
  // issue #1097（M3）：`skillScenes`（一技能一场景的数组，来自 buildSkillTools({perSkillScenes:true})）
  // 优先于单个 `skillTools`；两者走同一 register 通道，selected 含每个技能 id ⇒ store 层无来源特判。
  // 技能场景 id 来自技能目录名 / `skill.id`（只要求非空），撞上 `cli` / `notes` / `mcp` /
  // `scene_tools` 或另一个技能是**宿主的配置错**——不静默跳过（跳过会让 `/skills` 与真实工具面
  // 对不上，且带着残缺的技能面继续跑），直接抛 `TypeError` 点名那个 id。
  // 与 `createFileTools`（已删选项）、`createScene`（坏形状）、`register`（同 id）同一口径：构造期 fail-loud。
  //
  // 内建固定 id 要**先查**：`scene_tools` / `notes` 在本函数里是**技能之后**才注册的，
  // 光靠 `store.register` 抛错会报到那个内建 id 上（`场景 id 重复：notes`），让人去找 notes 的配置
  // 而不是自己那个叫 `notes` 的技能目录。所以这里先撞一次，消息点名技能。
  /** @type {Set<string>} */
  const reservedSceneIds = new Set(["cli"]);
  // issue #1194 评审 N4（二轮）：按 `recallScenes` 里**实际的 scene.id** 登记保留位——
  // 单场景传入时不该抢另一个固定 id；不传 `recallScenes` 的旧调用方行为逐字不变。
  for (const scene of recallSceneList) {
    if (typeof scene?.id === "string" && scene.id.length > 0) reservedSceneIds.add(scene.id);
  }
  if (notesAssembler !== undefined && notesAssembler !== null) reservedSceneIds.add(notesAssembler.id);
  // issue #1211：MCP server 场景按**实际的 scene.id**（`srv_<server>`）登记保留位，不让技能抢它们。
  for (const scene of mcpSceneList) {
    if (typeof scene?.id === "string" && scene.id.length > 0) reservedSceneIds.add(scene.id);
  }
  if (enableSceneTools) reservedSceneIds.add("scene_tools");
  /** @param {any} scene */
  const registerSkillScene = (scene) => {
    if (reservedSceneIds.has(scene.id)) {
      throw new TypeError(
        `技能场景 id 与内置场景冲突：${scene.id}（改掉那个技能目录名或 skill.id，内置 id 保留）`,
      );
    }
    store.register(scene);
    selected.push(scene.id);
  };
  if (Array.isArray(skillScenes)) {
    for (const scene of skillScenes) registerSkillScene(scene);
  } else if (skillTools !== undefined && skillTools !== null) {
    registerSkillScene(skillTools);
  }
  if (notesAssembler !== undefined && notesAssembler !== null) {
    store.register(notesAssembler);
    selected.push(notesAssembler.id);
  }
  // issue #1194：回忆场景（recall_read / recall_ask）排在 notes 之后、MCP server 场景之前。
  // 已是 `createScene` 产出（带 id/summary），直接 register + selected。
  for (const scene of recallSceneList) {
    store.register(scene);
    selected.push(scene.id);
  }
  // issue #1211：MCP server 适配出的场景（一 server 一个，id = `srv_<server>`）排在 recall 之后、
  // `scene_tools` 之前；已是 `createScene` 产出，直接 register + selected（与其它源零特判）。
  for (const scene of mcpSceneList) {
    store.register(scene);
    selected.push(scene.id);
  }

  // issue #1097（M2）：装载状态先建。宿主显式开 `enableSceneTools` 时，把 `scene_tools` 作为一个
  // **场景**（`createSceneToolsTool` 直接返回场景形状，无需适配器）register 进 store 并进 selected。
  // 必须在 `createSceneSurface` **之前**：好让它进 `executors` 快照（`createCliExecuteTool` 据此判未知工具）。
  // 它要 `surface.deferredByScene()` ⇒ `let surface` + 闭包延迟解引用（getDeferredByScene 在 execute 时才调）。
  // 缺省 `enableSceneTools: false` ⇒ 不挂 scene_tools，面与手拼 parts 逐字一致（1095 的 J1/J2/J4 不变）。
  const loadState = createToolLoadState();
  /** @type {any} */
  let surface;
  if (enableSceneTools) {
    store.register(createSceneToolsTool({
      getDeferredByScene: () => surface.deferredByScene(),
      getLoaded: () => loadState.loaded,
      load: (/** @type {string[]} */ names) => loadState.load(names),
    }));
    selected.push("scene_tools");
  }
  surface = createSceneSurface({ store, selected, loadState });
  return { store, surface, selected, loadState };
}
