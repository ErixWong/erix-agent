// issue #743：事件分级表的**枚举守卫** —— 「引擎实际会发哪些事件类型」必须从**代码真值**现推。
//
// 病根（工单原话）：宿主的 `run_events` 占全库 91.6%，`*_delta` 三类占行数 99.2%，而它对这张表的
// `DELETE` 零命中 —— 不是宿主懒，是**契约没说哪一类可以删**，而删错的代价（丢历史）不对称。
// 分级表面前有两个会静默失效的形状，本文件一边一个：
//
//   ① 新增一个事件类型**忘记分级**：宿主查表拿到 `undefined`，只能保守地不删（体积压力回来），
//      而没有任何东西变红 ⇒ 本文件的 **T1/T2**（发射处 ⊆ 表，且表 ⊆ 发射处 ∪ 登记过的宿主侧拼写，
//      两个方向都对账）。
//   ② 分级表**抄契约文档的清单**：那守卫与文档会**一起错**（文档少写一类 ⇒ 两边都少一类 ⇒ 绿）。
//      所以本文件的清单**从调用点现推**（T3 钉抽取器本身，T4 钉「每一族都真的被读到」）。
//
// 口径：与 `test/loop-event-type-emissions-641.test.js`（守「发射处 ⊆ `LoopEvent.type` 联合」）
// **并排、不合并**——那张闸的对面是类型联合，本文件的对面是分级表；三者（发射处 / 联合 / 分级表）
// 两两对账，任何一边漂了都有人红。合并成一条只会让「联合改对了、表没改」这一类漂移没人管。
//
//   T3 抽取器自测：合成源码上「六族发射点都抽到、注释与字符串里的假调用不抽、非字面量 `type`
//      算「读不到真值」、空源码触发『取不到就红』」。规则表本身也要被钉，否则真用例会退化成恒绿。
//   T4 每一族至少有一个代表被真读到（`round_start` / 直调 `onEvent` / `port.emit` / 装配 helper /
//      `queueEvent` 碎片 / provider 自己的 `onEvent`）—— 缺一族就是那一族从扫描面上静默消失了。
//   T1 发射处 ⊆ `EVENT_TIERS`（缺哪个点名哪个）。
//   T2 表里没有「没人发的键」：`Object.keys(EVENT_TIERS)` \ 发射处 == 登记过的宿主侧拼写集合，
//      且登记的每一条都**不是**引擎发射名（否则就该是引擎名，别名是撒谎）。
//   T5 分类结果被钉死（工单判据 2 + 评审必修 2）：`tool_call_delta` / `reasoning_delta` /
//      `assistant_delta` ⇒ `stream`；`tool_use` / `tool_result` / `round_end` / `usage` / `judge` /
//      `compaction` ⇒ `fact`；`recovering` / `recovered` / `tool_output_aggregate` 也被钉回 `fact`，
//      且 `derived` 当前是**空集**（改档必须是**显式**改这里 + 写证据，不许悄悄挪）。
//   T6 别名与通道的现验：`assistant_delta` / `tool_call_delta` 在本仓**从不被发出**（全仓 grep 零命中），
//      `judge` 走的是 `onJudge` 通道且那条记录没有 `type` 字段 ⇒ 三条都是宿主侧拼写，档位与被替名字一致。
//   T7 终态名单也从代码真值现推：`markRunState(...)` 的**写点字面量**（含三元与 `const state = …` 的
//      初始化式）抽出来必须恰好等于 `RUN_TERMINAL_STATUSES ∪ {"running"}`，且 `running` 不在终态里；
//      清理谓词用的**安全子集**另推一次：它必须等于 `finish()`（`src/loop/termination.js`）里写的那三个，
//      而 `fail()` 写的 `failed` / `aborted` 必须在它外面（评审必修 1）。
//   T8 清理谓词的失败方向（评审必修 1 与 5）：档位未知 / `fact` / 降回 fact 的三条 / 非安全终态（
//      `failed`、`aborted`、`running`）/ 状态缺失 / **没给落盘证据** / 证据非字面 `true` / 持久化失败 /
//      **负窗口** / 非有限数值 / 刚好到点 ⇒ 一律不可删。
//   T9 契约中英两份的分级表**逐行**等于本表，且中英两侧的行集合彼此相等（「中英逐处对齐」在这一张表上
//      是机器判据，不是承诺）。
//   T10 枚举范围写清（评审必修 3）：`persistence_error` 在源码里带 `type` 字面量但**不是**六族发射点
//      的产出（它走 `diagnostics.error` / `onPersistenceError`），因此不在表里；模块头与两份契约都得
//      字面写到这条边界。
//   T11 新增一个**发射原语**时必须红（评审建议项）：把树上所有「带 `{ type:` 实参的被调名」扫一遍，
//      既不在登记族里、也不在「看着像但不是」清单里的名字 ⇒ 红；两张清单里登记过的名字从树上消失也红
//      （否则清单会烂掉，而烂掉的守卫比没有守卫更让人安心）。
//   T12 分级表那一节的**开场句**必须是限定范围（点名 `LoopEvent` / `onEvent` 与流式片段），不许再作
//      无范围限定的全称（评审第三轮唯一必修）：本节后文本来就把 `persistence_error` 排除在外，
//      开场作全称就是自己与自己打架。反证用 `--test-name-pattern="T12"` 单独跑过（把限定词换成
//      「every type the engine can emit」/「引擎能发的每一个类型」⇒ exit 1）。
//
// 零 LLM、零写盘、不碰真实 `~/.erix`：只读 `src/` 的源码文本与两份契约文档。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EVENT_TIERS,
  EVENT_TIER_DERIVED,
  EVENT_TIER_FACT,
  EVENT_TIER_STREAM,
  EVENT_TIER_VALUES,
  HOST_SIDE_EVENT_TYPE_NAMES,
  RUN_CLEANUP_SAFE_STATUSES,
  RUN_TERMINAL_STATUSES,
  canonicalEventTypeName,
  eventTierOf,
  streamCleanupEligible,
} from "../src/loop/event-tiers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const SRC_DIR = join(REPO_ROOT, "src");
const EN_DOC = join(REPO_ROOT, "docs", "host-consumer-contract.md");
const CN_DOC = join(REPO_ROOT, "docs", "host-consumer-contract_cn.md");

/**
 * 事件名的**六族发射点**。前三族与 `test/loop-event-type-emissions-641.test.js` 同口径（`LoopEvent`
 * 观察者面），后三族是流式碎片：循环里的 `queueEvent` 与 provider 自己发的 `onEvent` —— 那正是
 * 工单量的 `*_delta` 三类的出处，所以分级表必须覆盖它们，而 #641 那张闸刻意把它们排除在联合之外。
 *
 * @type {Array<{callee: string, kind: "observer" | "stream", note: string}>}
 */
const EMISSION_FAMILIES = [
  { callee: "emitEvent", kind: "observer", note: "循环的观察者发射器" },
  { callee: "onEvent?.", kind: "observer", note: "启动期直调（绕开 emitEvent）" },
  { callee: "onEvent", kind: "observer", note: "装配端口的 `emit` 适配器与 provider 的流式回调" },
  { callee: "port.emit", kind: "observer", note: "装配端口（宿主经它拿到事件）" },
  { callee: "queueEvent", kind: "stream", note: "循环里的流式碎片队列（retry 回滚前暂存）" },
  { callee: "dispatchAttemptEvent", kind: "stream", note: "attempt 事件的派发口" },
];

/** 事件装配 helper：`onEvent(<helper>(…))` 的 `type` 写在 helper 的返回值里，不在调用点。 */
const ASSEMBLY_HELPER = "runOutcomeRecord";

/**
 * 已知**透传**点：载荷的 `type` 是调用者递进来的名字（定义体写 `emitEvent({ type, ...payload })`），
 * 名字在调用者那一侧。只登记函数名，形状跟 `loop-event-type-emissions-641.test.js` 的
 * `EMIT_EVENT_PAYLOAD_PASSTHROUGH` 一致 —— 那张闸登记的是 `diagnostic`（对面是类型联合），
 * 本文件对面是分级表：透传递进来的名字必须能在**本文件抽得到的发射点**里查到档位，否则 T1 依旧红。
 */
const PASSTHROUGH_CALLERS = new Set(["emitDiagnostic"]);

// ───────────────────────────── 抽取器（注释/字符串遮罩 + 括号配对 + 顶层 `type:`）─────────────

/**
 * 把注释、字符串、模板、正则字面量的**内容**换成空格（保留换行与下标，行号仍对得上原文）。
 *
 * 为什么必须遮：调用点扫描不能把注释里那句 `// emitEvent({ type: "x" })` 或文档式说明当成真发射；
 * 而 `type:` 的字面量要从**原文**读，所以遮罩只用来找调用、括号与顶层键。
 *
 * @param {string} source
 * @returns {string}
 */
function codeOnly(source) {
  const out = source.split("");
  const blank = (from, to) => {
    for (let index = from; index < to; index += 1) {
      if (source[index] !== "\n") out[index] = " ";
    }
  };
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") {
      const quote = char;
      let cursor = index + 1;
      while (cursor < source.length && source[cursor] !== quote) {
        cursor += source[cursor] === "\\" ? 2 : 1;
      }
      blank(index, Math.min(cursor + 1, source.length));
      index = cursor + 1;
      continue;
    }
    if (char === "/") {
      const previous = source.slice(0, index).trimEnd().at(-1) ?? "";
      const startsRegex = previous === "" || "=(,:[!&|?{};+-*%<>~^".includes(previous);
      if (startsRegex) {
        let cursor = index + 1;
        let inClass = false;
        while (cursor < source.length) {
          const current = source[cursor];
          if (current === "\\") {
            cursor += 2;
            continue;
          }
          if (current === "[") inClass = true;
          else if (current === "]") inClass = false;
          else if (current === "/" && !inClass) break;
          else if (current === "\n") break;
          cursor += 1;
        }
        blank(index, Math.min(cursor + 1, source.length));
        index = cursor + 1;
        continue;
      }
    }
    index += 1;
  }
  return out.join("");
}

/** 从 `openIndex` 指向的 `(` 找配对的 `)`（在遮罩文本上数括号）。 */
function closingParen(masked, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < masked.length; index += 1) {
    if (masked[index] === "(") depth += 1;
    else if (masked[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * 读对象字面量**顶层**的 `type: "…"`；读不到（变量 / 计算值 / 没有）⇒ `undefined`。
 * 顶层 = 深度 1，所以 `toolResult: { type: "text" }` 这种载荷里的 content block 类型不会冒充事件名。
 */
function topLevelTypeLiteral(original, masked) {
  let depth = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === "{" || char === "[" || char === "(") depth += 1;
    else if (char === "}" || char === "]" || char === ")") depth -= 1;
    else if (depth === 1 && masked.startsWith("type", index)) {
      const before = masked[index - 1] ?? " ";
      if (!/[\w$]/u.test(before)) {
        let cursor = index + 4;
        while (/\s/u.test(masked[cursor] ?? "")) cursor += 1;
        if (masked[cursor] !== ":") continue;
        cursor += 1;
        // 值前的空白要在**原文**上跳：字符串在遮罩里已经变成空格，用遮罩会直接跳过引号。
        while (/\s/u.test(original[cursor] ?? "")) cursor += 1;
        const quote = original[cursor];
        if (quote !== "\"" && quote !== "'") return undefined;
        let value = "";
        cursor += 1;
        while (cursor < original.length && original[cursor] !== quote) {
          if (original[cursor] === "\\") {
            value += original[cursor];
            cursor += 1;
          }
          value += original[cursor];
          cursor += 1;
        }
        return value;
      }
    }
  }
  return undefined;
}

/** 从装配 helper 的返回值里读 `type` 字面量（不手抄 `run_outcome`）。 */
function helperTypeLiteral(source, helperName) {
  const definitionAt = source.indexOf(`export function ${helperName}(`);
  if (definitionAt === -1) return undefined;
  const match = /\breturn\s*\{[\s\S]*?\btype:\s*"([A-Za-z0-9_]+)"/u.exec(source.slice(definitionAt));
  return match?.[1];
}

/** 扫 `src/` 下所有 `.js`（**含** provider 协议目录：碎片事件名就住在那里）。 */
function sourceFiles(directory = SRC_DIR, prefix = "") {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      files.push(...sourceFiles(join(directory, entry.name), `${prefix}${entry.name}/`));
      continue;
    }
    if (entry.name.endsWith(".js")) {
      files.push({ path: `${prefix}${entry.name}`, source: readFileSync(join(directory, entry.name), "utf8") });
    }
  }
  return files;
}

/** 从源码抽**发射点**的事件名。读不到真值的调用点进 `problems`，**绝不静默跳过**（本仓惯例）。
 *
 * @param {Array<{path: string, source: string}>} files
 * @param {Record<string, string>} helpers helper 名 → 源码
 * @returns {{names: Map<string, string[]>, byFamily: Map<string, number>, sites: Map<string, number>, problems: string[]}}
 */
function emissionNames(files, helpers) {
  const names = new Map();
  const byFamily = new Map();
  const problems = [];
  const record = (name, family, where) => {
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(`${where}#${family}`);
    byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
  };
  /** 每一族被**读到**的次数（含转发调用）—— T4 钉的是「这一族还在扫描面上」。 */
  const sites = new Map();
  const callPattern = /\b(emitEvent|onEvent\?\.|onEvent|port\.emit|queueEvent|dispatchAttemptEvent)\s*\(/gu;
  for (const { path, source } of files) {
    const masked = codeOnly(source);
    for (const match of masked.matchAll(callPattern)) {
      const callee = match[1];
      sites.set(callee, (sites.get(callee) ?? 0) + 1);
      const openIndex = match.index + match[0].length - 1;
      const closeIndex = closingParen(masked, openIndex);
      const line = masked.slice(0, match.index).split("\n").length;
      const where = `${path}:${line}`;
      if (closeIndex === -1) {
        problems.push(`${where}：\`${callee}(\` 找不到配对的右括号（解析器读不动，不许静默跳过）`);
        continue;
      }
      const originalArgRaw = source.slice(openIndex + 1, closeIndex);
      const maskedArgRaw = masked.slice(openIndex + 1, closeIndex);
      const originalArg = originalArgRaw.trim();
      const maskedArg = maskedArgRaw.trim();

      if (callee === "port.emit") {
        // 逗号要在**未 trim** 的遮罩段上找：第一个参数若是字符串字面量，它在遮罩里是一整段空格，
        // trim 会把那段空格连引号一起削掉，误判成「空参数」。
        const comma = maskedArgRaw.search(/,/u);
        const firstArgOriginal = (comma === -1 ? originalArgRaw : originalArgRaw.slice(0, comma)).trim();
        const firstArgMasked = (comma === -1 ? maskedArgRaw : maskedArgRaw.slice(0, comma)).trim();
        if (firstArgMasked === "event.type") continue; // 装配适配器转发，不是字面量发射
        if (/^"[A-Za-z0-9_]+"$/u.test(firstArgOriginal) || /^'[A-Za-z0-9_]+'$/u.test(firstArgOriginal)) {
          record(firstArgOriginal.slice(1, -1), callee, where);
          continue;
        }
        problems.push(`${where}：\`port.emit(\` 的第一个参数不是字符串字面量（读不到真值 ⇒ 红）：${firstArgOriginal.slice(0, 60)}`);
        continue;
      }

      if (originalArg === "event") continue; // `emitEvent` 自己的定义体：`onEvent?.(event)` 转发
      // `queueEvent(event, callback, channel)` / `dispatchAttemptEvent(event, callback, channel)`：
      // 事件是**第一个**参数，取到第一个顶层逗号为止（对象字面量里的逗号在深度 ≥1，不算）。
      const argHead = callee === "queueEvent" || callee === "dispatchAttemptEvent"
        ? firstArgumentOf(originalArg, maskedArg, maskedArgRaw, originalArgRaw)
        : { original: originalArg, masked: maskedArg };
      // 转发一个变量（`queueEvent(event, onEvent, "onEvent")` / `dispatchAttemptEvent(event, …)` /
      // 适配器的 `port.emit(type, payload)`）：名字在它自己的调用点上读不到，不算字面量发射点。
      if (argHead.original === "event" || (callee === "port.emit" && argHead.original === "type")) continue;

      if (argHead.masked.startsWith("{")) {
        const name = topLevelTypeLiteral(argHead.original, argHead.masked);
        if (name === undefined) {
          const outer = declaredBy(masked, match.index);
          if (PASSTHROUGH_CALLERS.has(outer)) continue; // 名字在调用者那一侧，不在这里
          problems.push(`${where}：\`${callee}(\` 的对象载荷里没有顶层的 \`type: "…"\` 字面量（读不到真值 ⇒ 红）；外层函数：${outer || "<top-level>"}`);
          continue;
        }
        record(name, callee, where);
        continue;
      }
      const helper = /^([A-Za-z_$][\w$]*)\s*\(/u.exec(argHead.masked);
      if (helper !== null && Object.hasOwn(helpers, helper[1])) {
        const name = helperTypeLiteral(helpers[helper[1]], helper[1]);
        if (name === undefined) {
          problems.push(`${where}：事件装配 helper \`${helper[1]}\` 里读不到 \`type: "…"\` 字面量（读不到真值 ⇒ 红）`);
          continue;
        }
        record(name, callee, where);
        continue;
      }
      // 转发一个变量（`emitEvent(buildEvent())` / `queueEvent(event, …)`）：不是字面量发射点，
      // 也不许当成「没问题」——它意味着这一族的真值在别处，扫描面读不到。
      problems.push(`${where}：\`${callee}(\` 的参数既不是对象字面量、也不是已知的装配 helper（读不到真值 ⇒ 红）：${argHead.original.slice(0, 60)}`);
    }
  }
  return { names, byFamily, sites, problems };
}

/** 取调用点所在的**外层函数名**（往回找最近的 `function NAME(` / `const NAME = (`；只给透传登记用）。 */
function declaredBy(masked, index) {
  const before = masked.slice(0, index);
  const named = [
    ...before.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/gu),
    ...before.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\s*)?\(?/gu),
  ];
  return named.length > 0 ? named.at(-1)[1] : "";
}

/** 取多参调用的**第一个**实参（在遮罩上数深度，深度 0 的逗号才断）。 */
function firstArgumentOf(original, masked, maskedRaw, originalRaw) {
  let depth = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === "{" || char === "[" || char === "(") depth += 1;
    else if (char === "}" || char === "]" || char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      return { original: original.slice(0, index).trim(), masked: masked.slice(0, index).trim() };
    }
  }
  void maskedRaw;
  void originalRaw;
  return { original, masked };
}

/** 取清单，**取不到就红**：0 个发射点 / 抽不动的调用点都不许静默变绿。 */
function emissionsOrFail(files, helpers, label) {
  const { names, byFamily, problems } = emissionNames(files, helpers);
  assert.deepEqual(problems, [], `${label}：有抽不动的发射点 —— 判据不许在这种时候变绿`);
  const sites = [...names.values()].reduce((total, list) => total + list.length, 0);
  assert.ok(
    sites > 0 && names.size > 0,
    `${label}：从发射点取到 0 个事件名 —— 扫描面/解析器坏了。判据不许在这种时候变绿（读不到真值就红）`,
  );
  return { names, byFamily };
}

const ASSEMBLY_HELPER_SOURCE = {
  [ASSEMBLY_HELPER]: readFileSync(join(SRC_DIR, "loop", "judge-record.js"), "utf8"),
};

// ───────────────────────────── T3 抽取器自测 ─────────────────────────────

const SAMPLE_SOURCE = [
  "const emitEvent = (event) => { onEvent?.(event); };",
  "emitEvent({ type: \"round_start\", round });",
  "emitEvent({",
  "  type: \"tool_use\",",
  "  toolUse: cloneState(block),",
  "});",
  "onEvent?.({ type: \"model_metadata_missing\", runId });",
  "port.emit(\"context_unknown_option\", { key });",
  "onEvent(runOutcomeRecord({ runId }));",
  "queueEvent({ type: \"delta\", delta: chunk }, () => onDelta?.(chunk), \"onDelta\");",
  "dispatchAttemptEvent({ type: \"tool_call\", ...fragment }, cb, \"onToolCall\");",
  "// emitEvent({ type: \"commented_out\" });",
  "const text = \"emitEvent({ type: \\\\\\\"inside_string\\\\\\\" })\";",
  "emitEvent({ toolResult: { type: \"text\" }, round });",
].join("\n");

test("T3 抽取器自测：六族都抽到、注释与字符串不抽、嵌套 `type` 不冒充、空源码触发「取不到就红」", () => {
  const helpers = { runOutcomeRecord: "export function runOutcomeRecord(input = {}) {\n  return { type: \"run_outcome\", ...input };\n}\n" };
  const { names, byFamily, problems } = emissionNames(
    [{ path: "sample.js", source: SAMPLE_SOURCE }],
    helpers,
  );
  assert.deepEqual(
    [...names.keys()].sort(),
    ["context_unknown_option", "delta", "model_metadata_missing", "round_start", "run_outcome", "tool_call", "tool_use"],
    "六族（emitEvent / 直调 onEvent / port.emit / 装配 helper / queueEvent / dispatchAttemptEvent）都必须抽到；注释与字符串里的假调用不算",
  );
  assert.equal(names.get("tool_use").length, 1, "多行对象载荷里的 `type:` 必须抽到（不能只看第一行）");
  assert.equal(
    problems.length,
    1,
    "样本里只该剩下「嵌套 `type`」那一处问题：载荷里 `toolResult: { type: \"text\" }` 这种 content block 类型不得冒充事件名，而那个调用点也不许静默跳过",
  );
  assert.match(problems[0], /:14：/u, "唯一那条问题必须就是样本里 `toolResult: { type: \"text\" }` 那一行");
  assert.ok(!names.has("text"), "`{ type: \"text\" }` 这种 content block 类型不得冒充事件名");
  for (const family of ["emitEvent", "onEvent?.", "port.emit", "onEvent", "queueEvent", "dispatchAttemptEvent"]) {
    assert.ok((byFamily.get(family) ?? 0) > 0, `样本里 \`${family}\` 这一族必须被读到（实际 ${byFamily.get(family) ?? 0}）`);
  }

  // 非字面量 `type` 与看不懂的 helper 必须进 problems，而不是被静默丢掉。
  const broken = emissionNames(
    [{ path: "broken.js", source: "emitEvent({ type: someVariable });\nemitEvent(buildEvent());\nport.emit(name, {});\n" }],
    {},
  );
  assert.equal(broken.problems.length, 3, "非字面量 `type` / 未知 helper / 非字面量 `port.emit` 三处都必须进 problems");

  // 嵌套的 `type`（content block 类型）不算事件名：上面样本里 `toolResult: { type: "text" }` 那行没进清单。
  assert.ok(!names.has("text"), "`{ type: \"text\" }` 这种 content block 类型不得冒充事件名");

  assert.throws(
    () => emissionsOrFail([{ path: "empty.js", source: "// 没有发射点\n" }], {}, "自测"),
    /取到 0 个事件名/u,
    "空源码必须红——否则扫描面被改名/搬走之后这道闸会静默变绿",
  );
});

// ───────────────────────────── T4 每一族都被真读到 ─────────────────────────────

const REAL_FILES = sourceFiles();

// 取证用的旁路（`EVENT_TIER_DUMP=1 node --test test/event-tier-coverage-743.test.js`）：把抽到的
// 每一个名字连同**文件:行号**打出来。报告与两份契约里的表都从这份输出抄，不手抄。
if (process.env.EVENT_TIER_DUMP === "1") {
  const { names } = emissionNames(REAL_FILES, ASSEMBLY_HELPER_SOURCE);
  for (const name of [...names.keys()].sort()) {
    console.error(`[event-tier-dump] ${name}\t${EVENT_TIERS[name] ?? "<未分级>"}\t${names.get(name).join(", ")}`);
  }
}

test("T4 真值面：六族发射点各自都还在扫描面上（缺族 = 那一族从扫描面上静默消失了）", () => {
  const { names, byFamily, sites } = emissionNames(REAL_FILES, ASSEMBLY_HELPER_SOURCE);
  assert.deepEqual(emissionNames(REAL_FILES, ASSEMBLY_HELPER_SOURCE).problems, [], "真树：有抽不动的发射点 —— 判据不许在这种时候变绿");
  const recorded = [...names.values()].reduce((total, list) => total + list.length, 0);
  assert.ok(recorded >= 25, `真树只抽到 ${recorded} 个发射点 / ${names.size} 个名字 —— 扫描面塌了，判据在空转`);
  for (const family of EMISSION_FAMILIES) {
    // 转发族（`dispatchAttemptEvent(event, …)`）不产出字面量名字，但调用点必须还在 ——
    // 它产出的是**运行期**的碎片记录（`{type:"tool_call", …}` 由 `{...record, type, ...fragment}` 铺成）。
    assert.ok(
      (sites.get(family.callee) ?? 0) > 0,
      `\`${family.callee}\`（${family.note}）在 src/ 里一个调用点都没读到 —— 这一族从扫描面上消失了，真值得重新推`,
    );
    if (family.callee !== "dispatchAttemptEvent") {
      assert.ok((byFamily.get(family.callee) ?? 0) > 0, `\`${family.callee}\` 一个**字面量**发射点都没读到（这一族的真值丢了）`);
    }
  }
});

test("T1 分级表覆盖引擎实际会发的每一个类型（新增事件类型忘记分级 ⇒ 这条红并点名）", () => {
  const { names } = emissionsOrFail(REAL_FILES, ASSEMBLY_HELPER_SOURCE, "发射处");
  const missing = [...names.keys()].filter((name) => eventTierOf(name) === undefined).sort();
  assert.deepEqual(
    missing,
    [],
    "引擎真发、而 EVENT_TIERS 没分级的类型（宿主查表得 undefined ⇒ 永远不敢删）: "
      + missing.map((name) => `${name} @ ${names.get(name).join(", ")}`).join(" / "),
  );
});


// ───────────────────────────── T5 分类结果被钉死 ─────────────────────────────

test("T5 分类结果钉住（工单判据 2 + 评审必修 2）：三条 stream、工单点名的六条 fact、被降回 fact 的三条，`derived` 当前是空集", () => {
  for (const name of ["tool_call_delta", "reasoning_delta", "assistant_delta", "delta", "tool_call"]) {
    assert.equal(eventTierOf(name), EVENT_TIER_STREAM, `${name} 必须是 stream（工单现网量的打字机碎片）`);
  }
  for (const name of ["tool_use", "tool_result", "round_end", "usage", "judge", "compaction"]) {
    assert.equal(eventTierOf(name), EVENT_TIER_FACT, `${name} 必须是 fact（成型入参 / 结果 / 轮界 / 裁决的唯一副本）`);
  }
  // 评审必修 2：这三条曾被判成 derived，本仓证不出「别处有一份能读到的 durable 副本」⇒ 降回 fact。
  // 降级的现验依据（行号是在 rebase 到 a177083 之后的树上现扫的）：
  //   · `recovering` @ src/loop/provider-runner.js 的重试分支——**先发这条再 `await waitForRetry(delay)`**，
  //     等待中被中止就没有下一次 `attempt`，那两个数没第二份；
  //   · `recovered` @ 同文件 provider 成功返回之后——它是**重试**成功通知（不是 resume 通知），
  //     账本里那条 assistant 消息不记「它是第几次尝试成的」；
  //   · `tool_output_aggregate` @ src/loop/run-snapshot-executor.js 的 `emitAggregate`——载荷是
  //     `action`/`reason`/`budgetTokens`/`inlineTokens`/`costTokens`/`projectedTokens`/`contentLength`
  //     这些**判定字段**，transcript 与归档存的是内容字节，判定数字哪儿都没有。
  for (const name of ["recovering", "recovered", "tool_output_aggregate"]) {
    assert.equal(eventTierOf(name), EVENT_TIER_FACT, `${name} 必须是 fact：删了就丢「引擎当时怎么判的」那份唯一记录`);
  }
  const derived = Object.keys(EVENT_TIERS).filter((name) => EVENT_TIERS[name] === EVENT_TIER_DERIVED).sort();
  assert.deepEqual(
    derived,
    [],
    "本表当前不许有 `derived` 格子。要新增一格必须同时证两件事：同一件事在别处有一份**能读到**的 durable 副本、"
      + "且本事件不带那份副本里没有的字段（评审必修 2 就是因为这三条没证住）。新增时把证据写进表注释 + 契约那一节，"
      + "并把名字加进本断言——三者一起改，否则本条红",
  );
  // 值域与不可变性：档位拼错（`streem`）在载入期就 throw，这里再钉一次「表里没有第四档」。
  for (const tier of Object.values(EVENT_TIERS)) {
    assert.ok(EVENT_TIER_VALUES.includes(tier), `档位 ${tier} 不在值域里`);
  }
  assert.deepEqual([...EVENT_TIER_VALUES], ["fact", "stream", "derived"]);
  assert.ok(Object.isFrozen(EVENT_TIERS) && Object.isFrozen(HOST_SIDE_EVENT_TYPE_NAMES), "两张表都必须冻结（宿主拿到的就是那一份）");
  assert.equal(eventTierOf("no_such_event_type"), undefined, "未知类型必须回 undefined，而不是回一个能删的档位");
  assert.equal(eventTierOf(undefined), undefined);
});

test("T6 别名与通道的现验：`assistant_delta` / `tool_call_delta` 本仓从不发出，`judge` 走 `onJudge` 通道", () => {
  // 引擎侧不发这两个名字：全仓（src/ bin/ examples/）逐字扫，只允许出现在**本表与两份文档**里。
  const haystack = [...sourceFiles(), ...sourceFiles(join(REPO_ROOT, "bin"), "bin/"), ...sourceFiles(join(REPO_ROOT, "examples"), "examples/")]
    .filter((file) => !file.path.endsWith("loop/event-tiers.js"));
  for (const alias of ["assistant_delta", "tool_call_delta"]) {
    const hits = haystack.filter((file) => file.source.includes(`"${alias}"`) || file.source.includes(`"${alias}`));
    assert.deepEqual(hits.map((file) => file.path), [], `\`${alias}\` 在 src/ bin/ examples/ 里不该有任何出现（它是宿主自己入库时的拼写）`);
  }
  // `judge` 不是 `LoopEvent` 的一格：`emitJudge` 铺的是 `{...correlation, ...info}`，没有 `type`。
  const orchestrator = readFileSync(join(SRC_DIR, "loop", "orchestrator.js"), "utf8");
  assert.match(orchestrator, /onJudge\(\{ \.\.\.runLoopState\.judgeRecordCorrelation, \.\.\.info \}\)/u,
    "`emitJudge` 的形状变了（不再铺 `{...correlation, ...info}`）—— `judge` 这条别名条目要重新核");
  assert.ok(!orchestrator.includes("type: \"judge\""), "引擎侧若真的开始发 `type: \"judge\"`，它就该是引擎名而不是通道拼写");
});

// ───────────────────────────── T7 终态名单也从代码真值现推 ─────────────────────────────

/** 在深度 0 上切实参（字符串里的逗号不算）。 */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== "") {
      if (char === "\\") index += 1;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if ("([{[".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** 只取**三元分支**上的纯字面量（`cond ? "a" : "b"` ⇒ `["a","b"]`）；比较式里的字面量不是状态名。 */
function branchLiterals(text) {
  const segments = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== "") {
      if (char === "\\") index += 1;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (depth === 0 && (char === "?" || char === ":")) {
      segments.push(text.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(text.slice(start));
  return segments
    .map((segment) => segment.trim())
    .filter((segment) => /^[a-z_][a-z0-9_]*$/.test(segment) === false && /^["']([a-z_][a-z0-9_]*)["']$/u.test(segment))
    .map((segment) => segment.slice(1, -1));
}

/**
 * 抽 `markRunState(...)` **写点**里的状态名。
 *
 * 三种形状都要能读：字面量（`markRunState("running")`）、三元（`signal?.aborted ? "aborted" : "failed"`）、
 * 变量（`const state = …三元…` 之后 `markRunState(state)`）。store 里那两个**定义**
 * （`async markRunState(runId, state) {`）不是写点，按「右括号后面紧跟 `{`」排除。
 * 读不到就 `throw`/红 —— 绝不在空集上变绿。
 *
 * @param {Array<{path: string, source: string}>} files
 * @returns {Map<string, string[]>} 状态名 → 写点位置
 */
function markedRunStatuses(files, { requireDefinitions = true } = {}) {
  const found = new Map();
  let definitions = 0;
  let writeSites = 0;
  const record = (literal, where) => {
    if (!found.has(literal)) found.set(literal, []);
    found.get(literal).push(where);
  };
  for (const { path, source } of files) {
    const masked = codeOnly(source);
    for (const match of masked.matchAll(/\bmarkRunState\s*\(/gu)) {
      const openIndex = match.index + match[0].length - 1;
      const closeIndex = closingParen(masked, openIndex);
      const where = `${path}:${masked.slice(0, match.index).split("\n").length}`;
      assert.notEqual(closeIndex, -1, `${where}：\`markRunState(\` 括号配不上，读不到真值`);
      const argument = source.slice(openIndex + 1, closeIndex).trim();
      if (masked.slice(closeIndex + 1).trimStart().startsWith("{")) {
        definitions += 1; // store 的实现（形参名），不是写点
        continue;
      }
      writeSites += 1;
      const literals = splitTopLevel(argument)
        .map((part) => part.trim())
        .filter((part) => /^["'][a-z_][a-z0-9_]*["']$/u.test(part))
        .map((part) => part.slice(1, -1));
      if (literals.length === 0) literals.push(...branchLiterals(argument));
      if (literals.length === 0) {
        const name = /^[a-zA-Z_$][\w$]*$/u.exec(argument)?.[0];
        assert.ok(name, `${where}：\`markRunState(\` 的参数既不是字面量、也不是三元、也不是可追踪的变量：${argument.slice(0, 40)}`);
        const declaration = new RegExp(`\\bconst\\s+${name}\\s*=([\\s\\S]{0,400}?);`, "u").exec(source);
        assert.ok(declaration, `${where}：找不到 \`const ${name} = …\` 的初始化式，读不到真值`);
        literals.push(...branchLiterals(declaration[1].trim()));
      }
      assert.ok(literals.length > 0, `${where}：\`markRunState(\` 里抽不到任何状态名（读不到真值 ⇒ 红）`);
      for (const literal of literals) record(literal, where);
    }
  }
  assert.ok(writeSites > 0, "一个 `markRunState` **写点**都没读到（只读到定义也算没读到）—— 终态名单的真值丢了，判据不许在空集上变绿");
  // 「必须也读到定义」这条只在扫全树时有意义（定义在 store 里）；按函数体切片调用时关掉它。
  if (requireDefinitions) {
    assert.ok(definitions > 0, "一个 `markRunState` 定义都没读到 —— store 的形状改了，本抽取器的「定义 vs 写点」区分要重新核");
  }
  assert.ok(found.size > 0, "写点里抽不到任何状态名 —— 判据不许在空集上变绿");
  return found;
}

test("T7 终态名单：引擎不再写状态 ⇒ 名单必须与宿主派生文档逐字同步，`running` 非终态", () => {
  // issue #1261（store v2 阶段 2-d）：`markRunState` 连同快照通道一起删除 ⇒ 终态名在引擎里
  // **再也没有写点**，这份名单变成「宿主从结果派生 + 清理谓词」共用的词汇表（设计稿 §2.6）。
  // 于是本条守卫从「写点抽出的名字 ⊂ 名单」换成「名单 ⊂ 文档」：名单里每个名字都必须在
  // 升级指南中英两份里逐字出现 —— 悄悄加一个终态名而不改文档，这条照样红并点名，
  // 旧守卫真正要保证的那件事（终态面不许无声扩张）语义不变。
  const guides = [
    join(REPO_ROOT, "docs", "host-upgrade-guide-0.42.0.md"),
    join(REPO_ROOT, "docs", "host-upgrade-guide-0.42.0_cn.md"),
  ].map((file) => readFileSync(file, "utf8"));
  for (const status of RUN_TERMINAL_STATUSES) {
    guides.forEach((text, index) => {
      assert.ok(text.includes(status),
        `${status} 没在升级指南第 ${index + 1} 份里逐字出现 —— 终态名单改了而宿主派生文档没改`);
    });
  }
  // 评审③：反向完整性。上面那半只钉「名单里的名字文档里都有」，漏项方向是空的——
  // 把 `guard_error` 从名单里删掉（终态面缩小，宿主按文档还会当它是终态）修前一路绿。
  // 抽取口径是**钉死的哨兵块**（不做全文正则猜哪些反引号算终态名）：两份指南里的
  // `<!-- terminal-status-list:start --> … :end -->` 必须与名单**互为子集**（即等价）。
  // 评审二轮 finding 5：哨兵块必须**恰好一个**。只取首个的话，宿主复制粘贴出一段过期词表
  // （或我们自己插第二段）时，本守卫仍在读第一段而看不见第二段 ⇒ 反向完整性会静默失焦。
  guides.forEach((text, index) => {
    const starts = (text.match(/<!-- terminal-status-list:start -->/gu) ?? []).length;
    const ends = (text.match(/<!-- terminal-status-list:end -->/u) ?? []).length;
    assert.equal(starts, 1, `升级指南第 ${index + 1} 份的 start 哨兵必须恰好一个，实得 ${starts} 个`);
    assert.equal(ends, 1, `升级指南第 ${index + 1} 份的 end 哨兵必须恰好一个，实得 ${ends} 个`);
    assert.ok(text.indexOf("<!-- terminal-status-list:start -->") < text.indexOf("<!-- terminal-status-list:end -->"),
      `升级指南第 ${index + 1} 份的哨兵必须 start 在前 end 在后`);
  });

  // 评审二轮 finding 4：迁移清单的编号必须干净（连续、不重复、条目不黏连）。上一版第 4 项
  // 末尾黏进了「5. 旧档案…」，同一说明还在第 7 项重复 ⇒ 宿主照清单走会漏一条、或以为有两条。
  guides.forEach((text, index) => {
    const numbers = [...text.matchAll(/^([0-9]+)\. /gmu)].map((match) => Number(match[1]));
    assert.deepEqual(numbers, Array.from({ length: numbers.length }, (_unused, i) => i + 1),
      `升级指南第 ${index + 1} 份的迁移清单编号必须是 1..N 连续不重复，实得 ${JSON.stringify(numbers)}`);
    // 剥掉行首编号后行内还剩「数字 + 点 + 空格」⇒ 两条条目挤在同一行（上一版的现场）。
    const glued = text.split("\n").filter((line) => /^[0-9]+\. /u.test(line)
      && /[0-9]+\.\s/u.test(line.replace(/^[0-9]+\.\s/u, "x ")));
    assert.deepEqual(glued, [],
      `升级指南第 ${index + 1} 份有条目黏连（一行里塞了两条编号项），实得：${JSON.stringify(glued.map((line) => line.slice(0, 40)))}`);
  });

  const documentedTerminal = guides.map((text, index) => {
    const block = /<!-- terminal-status-list:start -->\n([\s\S]*?)\n<!-- terminal-status-list:end -->/u.exec(text);
    assert.ok(block,
      `升级指南第 ${index + 1} 份没有终态词表哨兵块 ⇒ 反向完整性无从核对（评审③）`);
    return new Set([...block[1].matchAll(/`([a-z][a-z0-9_]+)`/gu)].map((match) => match[1]));
  });
  documentedTerminal.forEach((documented, index) => {
    for (const name of documented) {
      assert.ok(RUN_TERMINAL_STATUSES.includes(name),
        `升级指南第 ${index + 1} 份把 ${name} 当终态告诉宿主，但它不在 RUN_TERMINAL_STATUSES 里`);
    }
    const missing = RUN_TERMINAL_STATUSES.filter((status) => !documented.has(status));
    assert.deepEqual(missing, [],
      `终态名单里有 ${missing.join("/")} 却没写进升级指南第 ${index + 1} 份的终态词表 `
      + "（终态面缩小/改名时宿主文档会滞后，评审③要拦的就是这一格）");
  });

  assert.ok(!RUN_TERMINAL_STATUSES.includes("running"),
    "`running` 必须是**非**终态：在飞与崩在半路都还是 running");
  assert.ok(!RUN_TERMINAL_STATUSES.includes("persistence_failed"),
    "`persistence_failed` 是 termination.reason，不是终态名");

  // 评审必修 1 的语义保留：「已终」≠「有成型结果保证」⇒ 清理谓词认的安全子集必须是**严格**
  // 子集（原来那半从 `finish()` 的 markRunState 写点现推，写点已随快照退场 ⇒ 改成结构约束）。
  assert.ok(
    RUN_CLEANUP_SAFE_STATUSES.length > 0
      && RUN_CLEANUP_SAFE_STATUSES.length < RUN_TERMINAL_STATUSES.length,
    `安全名单 ${RUN_CLEANUP_SAFE_STATUSES.length} 格 / 终态名单 ${RUN_TERMINAL_STATUSES.length} 格：必须非空且严格更小`,
  );
  for (const status of RUN_CLEANUP_SAFE_STATUSES) {
    assert.ok(RUN_TERMINAL_STATUSES.includes(status), `${status} 不在终态名单里 —— 安全名单只能是子集`);
  }
  // throw 路径那两格必须留在安全名单之外（provider 可能已流出碎片但没拿到成型正文）；
  // 同时钉住它们仍在引擎代码里以字面产出，否则「留在外面」会因为名字消失而空成立。
  // 读的是**原文**（`codeOnly` 会把字符串内容一并抹平，这里要的恰是字符串字面）。
  // 这条只是「名字不许彻底消失」的粗守卫；真正承重的是下面那条「不许进安全名单」。
  const engineCode = [
    readFileSync(join(SRC_DIR, "loop", "orchestrator.js"), "utf8"),
    readFileSync(join(SRC_DIR, "loop", "termination.js"), "utf8"),
  ].join("\n");
  for (const status of ["failed", "aborted"]) {
    assert.ok(engineCode.includes(`"${status}"`),
      `引擎代码里读不到 "${status}" 字面 —— throw 路径的终态名变了，本条用例要跟着改`);
    assert.ok(
      !RUN_CLEANUP_SAFE_STATUSES.includes(status),
      `${status} 是 throw 路径写的：可能没有成型结果保证 ⇒ 不许进清理安全名单`,
    );
  }
});

/** 抽 `const <name> = async (…) => {…}` / `function <name>(…) {…}` 的函数体（括号配平）。 */
function functionBody(source, name) {
  const masked = codeOnly(source);
  const declaration = new RegExp(`(?:const|function)\\s+${name}\\b`, "u").exec(masked);
  assert.ok(declaration, `找不到 \`${name}\` 的定义 —— 写点分布变了，本条用例的推法要重新核`);
  const brace = masked.indexOf("{", declaration.index);
  assert.notEqual(brace, -1, `${name} 的定义里找不到函数体开头`);
  const close = closingBrace(masked, brace);
  assert.notEqual(close, -1, `${name} 的函数体括号配不上`);
  return source.slice(brace, close + 1);
}

/** 从 `{` 起到配对 `}` 的下标（字符串已在 masked 里归一）。 */
function closingBrace(masked, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < masked.length; index += 1) {
    if (masked[index] === "{") depth += 1;
    else if (masked[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// ───────────────────────────── T8 清理谓词的失败方向 ─────────────────────────────

test("T8 清理谓词 fail-closed：档位、安全终态、落盘证据、窗口四条同时成立才可删（评审必修 1 与 5）", () => {
  const evidence = { assembledCopyPersisted: true };
  const all = { type: "delta", runStatus: "succeeded", ageMs: 10, retentionMs: 1, ...evidence };
  assert.equal(streamCleanupEligible(all), true, "四条全成立 ⇒ 可删");
  assert.equal(streamCleanupEligible({ ...all, type: "assistant_delta" }), true, "宿主拼写走同一条通道");

  // ① 档位：fact 与降回 fact 的三条永不可删；未知类型不可删。
  for (const type of ["tool_use", "tool_result", "recovering", "recovered", "tool_output_aggregate", "brand_new_event"]) {
    assert.equal(streamCleanupEligible({ ...all, type }), false, `${type} 不许删（不是 stream 档）`);
  }

  // ② 终态不够：安全名单里三个逐个放行，throw 路径那两个与 running 逐个拒。
  for (const status of RUN_CLEANUP_SAFE_STATUSES) {
    assert.equal(streamCleanupEligible({ ...all, runStatus: status }), true, `${status} 是 finish() 写的，有成型结果`);
  }
  for (const status of ["failed", "aborted"]) {
    assert.equal(streamCleanupEligible({ ...all, runStatus: status }), false, `${status} 是 fail() 写的：碎片可能是本轮唯一的字节 ⇒ 评审必修 1`);
  }
  assert.equal(streamCleanupEligible({ ...all, runStatus: "running" }), false, "在飞的 run 不许删");
  assert.equal(streamCleanupEligible({ ...all, runStatus: undefined }), false, "读不到终态就不许删（崩在半路 / store 没有 markRunState）");
  assert.equal(streamCleanupEligible({ ...all, runStatus: "cancelled" }), false, "宿主列值不是本仓终态，不认");

  // ③ 持久化证据：缺、false、非字面真值一律拒；本 run 持久化失败一律拒。
  assert.equal(streamCleanupEligible({ ...all, assembledCopyPersisted: undefined }), false, "没给证据 ⇒ 不判可删");
  assert.equal(streamCleanupEligible({ ...all, assembledCopyPersisted: false }), false, "无持久化模式 / 副本不可读 ⇒ 不删");
  for (const truthy of ["yes", 1, {}]) {
    assert.equal(streamCleanupEligible({ ...all, assembledCopyPersisted: truthy }), false, `证据只认字面 true（收到 ${JSON.stringify(truthy)}）`);
  }
  assert.equal(streamCleanupEligible({ ...all, persistenceFailed: true }), false, "该 run 的持久化报过失败 ⇒ 即使已终也保留（评审必修 1）");

  // ④ 窗口：负数一律拒（`ageMs > -1` 会把每一行立刻变成可删）；非有限拒；边界不越。
  for (const retentionMs of [-1, -0.001, Number.NEGATIVE_INFINITY]) {
    assert.equal(streamCleanupEligible({ ...all, ageMs: 0, retentionMs }), false, `负窗口 ${retentionMs} 不许放行`);
  }
  for (const retentionMs of [Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
    assert.equal(streamCleanupEligible({ ...all, retentionMs }), false, `非法窗口 ${String(retentionMs)} 不许放行`);
  }
  for (const ageMs of [Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
    assert.equal(streamCleanupEligible({ ...all, ageMs }), false, `非法年龄 ${String(ageMs)} 不许放行`);
  }
  assert.equal(streamCleanupEligible({ ...all, ageMs: 1, retentionMs: 1 }), false, "刚好到点不算过期（严格大于）");
  assert.equal(streamCleanupEligible({ ...all, ageMs: 1, retentionMs: 10 }), false, "没过保留窗口");
  assert.equal(streamCleanupEligible({ ...all, retentionMs: undefined }), false, "窗口没给 ⇒ 不判");
  assert.equal(streamCleanupEligible(), false, "空参 ⇒ 不判");
});

// ───────────────────── T10 枚举范围：诊断错误通道明确不覆盖 ─────────────────────

test("T10 枚举范围写清（评审必修 3）：`persistence_error` 走诊断错误通道，不在表里且被显式说明", () => {
  const sources = sourceFiles();
  // 1) 它真的在源码里带 `type` 字面量（宽口径扫会撞到，所以必须点名它为什么不算）。
  const holder = sources.filter((file) => file.source.includes('type: "persistence_error"'));
  assert.ok(holder.length > 0, "源码里再也找不到 `type: \"persistence_error\"` —— 本条用例与表头那段都要重新核");
  // 2) 它不是六族发射点的产出（走的是 diagnostics.error / onPersistenceError，由 error-ledger 记账）。
  const emitted = emissionsOrFail(REAL_FILES, ASSEMBLY_HELPER_SOURCE, "T10").names;
  assert.ok(!emitted.has("persistence_error"), "`persistence_error` 若真的开始经 emitEvent/onEvent 发出，它就必须进分级表（那时本条红是对的）");
  // 3) 它不在表里 ⇒ 宿主查表得 undefined ⇒ 「不知道就不许删」，落在安全一侧。
  assert.ok(!("persistence_error" in EVENT_TIERS), "`persistence_error` 不在发射面上就不该在表里（在表里就得被分级）");
  assert.equal(eventTierOf("persistence_error"), undefined);
  // 4) 这条边界不是口头说的：模块头与两份契约都得字面写到它。
  const moduleHeader = readFileSync(join(SRC_DIR, "loop", "event-tiers.js"), "utf8");
  assert.match(moduleHeader, /persistence_error/u, "模块头必须写明这条枚举边界");
  for (const [label, doc] of [["EN", EN_DOC], ["CN", CN_DOC]]) {
    assert.match(readFileSync(doc, "utf8"), /persistence_error/u, `${label} 契约必须写明诊断错误通道不在分级面上`);
  }
});

// ───────────────────────── T11 新增发射原语必须红 ────────────────────────

/**
 * 带 `{ type: … }` 实参的**非发射点**调用（每条都得写为什么不是事件，且必须仍在树里）。
 * 这份清单与 `EMISSION_FAMILIES` 是对偶：族登记的是「哪些名字是发射口」，这里登记的是
 * 「哪些名字看起来像但不是」。两者都被钉住 ⇒ 新增一个真正的发射原语（新 callee）两边都不认 ⇒ 红。
 */
const LOOKALIKE_NON_EMITTERS = Object.freeze({
  "content.push": "消息 content block 的构造点（`type` 是块类型 `text` / `tool_result` / `thinking`，不是事件名）",
  "parts.push": "同上，多模态 parts 的块类型",
  // issue #711：`src/loop/exec-writes.js` 的 shell 词法器把 token 推进数组，`type` 是词法类别
  // （`word` / `op`），与事件名无关；这个模块不发任何事件（纯解析器，`grep emitEvent` = 0）。
  "tokens.push": "shell 词法器推 token（`type` 是 `word` / `op`），不是事件发射点",
  "streamCleanupEligible": "分级表自己的谓词，入参对象里带 `type` 字段",
  "Object.freeze": "冻结表与名单，入参是对象不是事件",
});

test("T11 新增一个发射原语时必须红（评审建议项）：带 `{ type:` 实参的被调名只能来自登记过的族", () => {
  const families = new Set(EMISSION_FAMILIES.map((family) => family.callee.replace("?.", "")));
  const seen = new Map();
  for (const { path, source } of sourceFiles()) {
    const masked = codeOnly(source);
    for (const match of masked.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\(\s*\{\s*(?:\.\.\.[\w$]+\s*,\s*)?type\s*:/gu)) {
      if (!seen.has(match[1])) seen.set(match[1], `${path}`);
    }
  }
  assert.ok(seen.size > 0, "一个带 `{ type:` 实参的调用都没读到 —— 扫描面塌了，判据不许在空集上变绿");
  const strangers = [...seen.entries()].filter(([callee]) => !families.has(callee) && !(callee in LOOKALIKE_NON_EMITTERS));
  assert.deepEqual(
    strangers.map(([callee, where]) => `${callee} @ ${where}`),
    [],
    "出现了不认识的被调名：要么它是一族**新的发射原语**（那就必须登记进 EMISSION_FAMILIES，否则 T1–T4 会在空面上空转），"
      + "要么它确定不是发射点（那就登记进 LOOKALIKE_NON_EMITTERS 并写明为什么）",
  );
  // 两张清单都不许烂掉：登记过的名字若从树上消失，说明世界变了，这份登记得重新核。
  for (const [callee, why] of Object.entries(LOOKALIKE_NON_EMITTERS)) {
    assert.ok(seen.has(callee), `「看着像但不是发射点」清单里的 \`${callee}\`（${why}）从树上消失了 —— 本清单要重新核`);
  }
  for (const family of EMISSION_FAMILIES) {
    const bare = family.callee.replace("?.", "");
    // 六族里有几族天然不带 `{ type:` 字面量实参（直调 `onEvent?.(` 带可选链、`dispatchAttemptEvent`
    // 递的是变量），它们由 T3 的合成样本与 T4 的真树调用点计数钉住，这里只钉能扫到字面量的那几族。
    if (["emitEvent", "queueEvent"].includes(bare)) {
      assert.ok(seen.has(bare), `发射族 \`${family.callee}\`（${family.note}）在树上再也扫不到字面量实参 —— 抽取规则要重新核`);
    }
  }
});

// ───────────────────────────── T9 契约中英两张分级表与本表逐行对齐 ─────────────────────────────

/** 抽本次新增那一节（标题里带 `issue #743`）里的分级表行：第一列 `` `名字` ``、第二列 `` `档位` ``。 */
function docTierRows(markdown) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => /^#{2,3}\s/.test(line) && /issue\s+#743/iu.test(line));
  assert.notEqual(start, -1, "契约里没有「标题带 issue #743」的那一节 —— 新增那节被改名或删了");
  const section = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{2,3}\s/.test(lines[index])) break;
    section.push(lines[index]);
  }
  const rows = [];
  for (const line of section) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    const name = /^`([a-z][a-z0-9_]*)`$/.exec(cells[1] ?? "")?.[1];
    const tier = /^`([a-z]+)`$/.exec(cells[2] ?? "")?.[1];
    if (name === undefined || tier === undefined) continue;
    if (!EVENT_TIER_VALUES.includes(tier)) continue;
    rows.push({ name, tier });
  }
  return rows;
}

test("T9 契约中英两份的分级表逐行等于 EVENT_TIERS，且中英两侧彼此相等（中英对齐是机器判据）", () => {
  assert.ok(existsSync(EN_DOC) && existsSync(CN_DOC), "两份契约文档必须在树里");
  const en = docTierRows(readFileSync(EN_DOC, "utf8"));
  const cn = docTierRows(readFileSync(CN_DOC, "utf8"));
  const table = Object.entries(EVENT_TIERS).map(([name, tier]) => `${name}=${tier}`).sort();
  for (const [label, rows] of [["EN", en], ["CN", cn]]) {
    assert.ok(rows.length > 0, `${label} 契约里抽到 0 行分级表 —— 表格形状变了或解析器坏了，判据不许在空集上变绿`);
    assert.deepEqual(
      [...new Set(rows.map((row) => `${row.name}=${row.tier}`))].sort(),
      table,
      `${label} 契约的分级表与 EVENT_TIERS 不一致（逐行比 \`名字=档位\`）`,
    );
  }
  assert.deepEqual(en, cn, "中英两侧的分级表行序与内容必须逐处一致");
});

// ────────────────── T12 开场那句全称话必须带范围限定（评审第三轮唯一必修）──────────────────

/**
 * 分级表那一节的**开场段**（标题之后、第一张表/第一个档位要点之前）。
 *
 * 为什么单独抽这一段而不是整节：必修的那句话是**开场**的无范围限定全称（`every type the engine can emit`
 * / 「引擎能发的每一个类型」），而本节**后文**本来就写了限定与排除（诊断错误通道那段）。只盯开场，
 * 才不会把「后文已经限定」当成「开场也限定」——那正是评审抓到的自相矛盾形状。
 *
 * @param {string} markdown
 * @returns {string} 开场段（不含表格行与档位要点）
 */
function docOpeningParagraph(markdown, label) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => /^#{2,3}\s/.test(line) && /issue\s+#743/iu.test(line));
  assert.notEqual(start, -1, `${label}：找不到标题带 issue #743 的那一节`);
  const intro = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^#{2,3}\s/.test(line) || line.startsWith("|") || line.startsWith("- **")) break;
    intro.push(line);
  }
  const text = intro.join("\n");
  assert.ok(text.length > 60, `${label}：开场段只抽到 ${text.length} 字符 —— 形状变了，本判据不许在空段上变绿`);
  return text;
}

test("T12 分级表的范围限定不只在契约开场：契约两处 + 两份 README 模块地图都不许作全称（评审第三、四轮必修）", () => {
  const en = docOpeningParagraph(readFileSync(EN_DOC, "utf8"), "EN");
  const cn = docOpeningParagraph(readFileSync(CN_DOC, "utf8"), "CN");
  // ① 正反两面都要：无范围限定的全称措辞一旦回来，本节就与自己后文（限定 + 排除 persistence_error）打架。
  for (const [label, text, banned] of [
    ["EN", en, /\bevery type the engine can emit\b/iu],
    ["CN", cn, /引擎能发的每一个类型/u],
  ]) {
    assert.ok(
      !banned.test(text),
      `${label} 的开场又变回无范围限定的全称（命中 ${banned.source}）—— 本节只覆盖 LoopEvent/onEvent + 流式片段名，`
        + "诊断错误通道（persistence_error）在表外，开场必须自己说清范围",
    );
  }
  // ② 限定词得真在句子里（两个名字 + 「流式/stream」那半句 —— 少一个都不算收口）。
  for (const [label, text] of [["EN", en], ["CN", cn]]) {
    assert.match(text, /LoopEvent/u, `${label} 开场必须点名 LoopEvent`);
    assert.match(text, /onEvent/u, `${label} 开场必须点名 onEvent`);
  }
  assert.match(en, /stream(?:ing|-fragment)/iu, "EN 开场必须点名流式片段（streaming / stream-fragment）");
  assert.match(cn, /流式片段/u, "CN 开场必须点名「流式片段」");
  // ③ 与被排除项的说法彼此一致：开场限定了范围，本节就必须真的写明排除的是诊断错误通道。
  for (const [label, doc] of [["EN", EN_DOC], ["CN", CN_DOC]]) {
    assert.match(readFileSync(doc, "utf8"), /persistence_error/u, `${label} 契约必须写出被排除的诊断错误通道名字`);
  }
  // ④ **同一条错的第二个现场**（评审第四轮）：根 README 的模块地图改成**目录级总览**后，
  //    `event-tiers.js` 的逐文件描述搬进了它自己的文件头注释 —— 同一条限定词纪律改钉在那里
  //    （地图里已经没有那一行了，所以旧的那两处 README 断言没有对象）。
  const headerOf = (label, rel, banned, needStreamWord) => {
    const head = readFileSync(join(REPO_ROOT, rel), "utf8").split("\n").slice(0, 60).join("\n");
    assert.ok(head.length > 200, `${label}：文件头只抽到 ${head.length} 字符 —— 形状变了，本判据不许在空段上变绿`);
    assert.ok(
      !banned.test(head),
      `${label} 的文件头把分级表写成无范围限定的全称（命中 ${banned.source}）：引擎确实发 persistence_error，`
        + "但它走诊断错误通道、不在这张表里 ⇒ 描述必须点名 LoopEvent/onEvent 与流式片段名",
    );
    assert.match(head, /LoopEvent/u, `${label} 文件头必须点名 LoopEvent`);
    assert.match(head, /onEvent/u, `${label} 文件头必须点名 onEvent`);
    assert.match(head, needStreamWord, `${label} 文件头必须写明流式片段名在面内`);
    assert.match(head, /persistence_error/u, `${label} 文件头要把排除的那条通道也说出来`);
  };
  headerOf("src/loop/event-tiers.js", "src/loop/event-tiers.js", /\bevery emitted\b/iu, /流式片段/u);
});

// 评审二轮 finding 3：架构文档与需求文档还在描述**已退役的契约**（"两个必需方法"、
// "run-state 与 recovery-row 方法为可选"、"实现 transcript、运行状态和 recovery-row 方法"、
// 以及 `.state.json` / `.status.json` 侧车）。这两份是宿主读的第一手材料，说错了比代码
// 说错更贵。这里做正反两面守卫：旧口径短语一律不许出现，新口径必须逐字出现在中英两份里。
test("T8 架构与需求文档必须描述当前契约（四方法必需、快照已删，评审二轮 finding 3）", () => {
  const files = [
    "docs/architecture.md",
    "docs/architecture_cn.md",
    "docs/requirements.md",
    "docs/requirements_cn.md",
  ];
  const stalePatterns = [
    /the two required methods/iu,
    /run-state and recovery-row methods are optional/iu,
    /implement transcript, run-state, and recovery-row methods/u,
    /restores the transcript, run state, and recovery rows/u,
    /校验两个必需方法/u,
    /run-state 与 recovery-row 方法为可选/u,
    /实现 transcript、运行状态和 recovery-row 方法/u,
    /会恢复 transcript、运行状态和 recovery rows/u,
  ];
  for (const file of files) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    for (const pattern of stalePatterns) {
      assert.ok(!pattern.test(text),
        `${file} 仍在描述旧契约（命中 ${pattern.source.slice(0, 40)}…）：契约面已是四格必需、快照通道已删`);
    }
    assert.match(text, /appendEvent/u, `${file} 必须点名必需方法 appendEvent`);
    assert.match(text, /loadEvents/u, `${file} 必须点名必需方法 loadEvents`);
    assert.match(text, /#1261/u, `${file} 必须写明这次退役来自 issue #1261`);
  }
  // 快照侧车的**声明式**描述必须消失：允许出现在「已删除」的说明里，但那句必须自带退役动词。
  for (const file of files) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    for (const line of text.split("\n")) {
      if (!/\.state\.json|\.status\.json/u.test(line)) continue;
      assert.ok(
        /gone|deleted|are no longer|已不存在|已删除|不再写|退役|retired|deleted outright/iu.test(line),
        `${file} 里提到快照侧车的这一行必须自带「已删除」口径，实得：${line.slice(0, 80)}`,
      );
    }
  }
});
