import { groupIntoRounds } from "../messages/rounds.js";
import { estimateMessageTokens, estimateTokens } from "../tokens.js";
// issue #661：摘要器失败是**终局错误**，错误码口径与 `termination.errorCode` 同一份实现
//（`src/loop/termination.js#terminationErrorCodeForError`），不在这里另抄一份取 `code` 的逻辑。
import { terminationErrorCodeForError } from "../loop/termination.js";
import { KitError } from "../providers/errors.js";
import { enforceSize } from "./enforce-size.js";
import {
  buildFoldNavigationRecord,
  summarizeFoldedPayload,
} from "./fold-statistical.js";
import {
  cloneFoldPayload,
  foldOptions,
  optionValue,
  roundRangeForIndexes,
  resolveFoldRecoveryHint,
  resolveFoldStubs,
  resolveRecoveryHint,
  runFoldHook,
  selectFoldedRounds,
} from "./helpers.js";
// issue #1035 切片 S1a：待折内容超上界时走**分块顺序滚动改写**（一条不丢），
// 不再走 `trimFoldedPayloadToLimits` 的丢消息路径。
import {
  chunkFoldPayload,
  rollingSummarize,
  DEFAULT_CHUNK_COMPRESSION_RATIO,
  ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS,
  ROLLING_REQUEST_RESERVE_TOKENS,
  ROLLING_RESERVE_BYTES_PER_TOKEN,
} from "./rolling-fold.js";

import {
  DEFAULT_BOARD_BUDGET_TOKENS,
  normalizeBoardBudget,
  summaryMaxTokensForBoardBudget,
} from "../board-budget.js";

export function createSummarizerPromptGuide(recoveryHint, { boardMaxTokens } = {}) {
  const hint = resolveRecoveryHint(recoveryHint);
  // issue #1195：白板上限按窗口派生，由调用链递下来；没给 / 非法 ⇒ 退回旧常量 1500（与
  // `decideBoard` 的拒收闸同一把尺子，提示词与闸门不许说两个数）。
  const boardLimit = normalizedBoardMaxTokens(boardMaxTokens);
  return `请把被折叠轮次整理成可继续工作的日志。**只输出三行元信息 + 最后一段白板**，不要另起 \`##\` 小节（引擎不解析小节：多写的小节只会占描述与白板的预算，写了也不会被当成结构）。
每行以固定前缀开头、各占一行、冒号后紧跟内容（不要加空格之外的额外符号、不要写成标题或列表）：
标题：<一句话标题，不超过 60 个字符>
描述：<自解释段落，不超过 500 token（本引擎按 estimateTokens 口径计）。要求：
  • 必须自解释：不出现「上面」「刚才」「该文件」「前面提到的」这类依赖上下文的指代；写清项目名 / 文件路径 / 判据 / 具体动作。
  • 必须包含三样：① 改动要点（实际做了什么、结果如何；改到哪些文件就在句子里点出文件名——**不列清单**，Git 才是文件清单的权威）；② **验证结论**（跑了什么测试 / 检查、结论是什么）；③ **2–4 个原文里出现过的字面词**（文件名 / 工具名 / 报错原文 / 标识符）——它们同时是后续检索原文的检索面，**用原文里的字面词**，不要改写成同义词。
  • 不要用 Markdown 表格语法（| 浪费字符且渲染归宿主）。
  • 只列真实存在的动作，不许推测、不许补充原文没有的东西。>
标题与描述这两行必须写实际内容，不要写「无」或其它占位符；确实无法概括时宁可留空（只写前缀）也不要填「无」。

最后一段是白板（**必须是整份输出的最后一段**，引擎按它把正文与白板切开）：
白板：<本 run 现状的一整块文本，≤${boardLimit} token（本引擎按 estimateTokens 口径计）。规则：
  • 整块替换：这一行交回的是下一版白板的**整块全文**（不是增量指令）——把要保留的旧条目连同新条目重写成完整一块；引擎只校验长度然后整块覆盖，没有「某条被上限挡掉」这回事，装不下是你要取舍的活。
  • 未完成项写进 \`## 待办\`：只列尚未完成的动作，并明确写出「已完成项禁止重做」；做完的立刻从待办里退场（白板是现在时，不是账本）。若这一折只是讨论 / 设想 / 没有可执行事务，\`## 待办\` 写「本折无具体事务」，不要编造待办。
  • 推荐结构（约定，不是 schema，引擎不解析条目）：## 约束 / ## 待办 / ## 教训 / ## 事实 / ## 当前阶段。
  • 没东西可写就留空：整行只写「白板：」前缀、后面什么都不写（不要写「无」）；要显式清空整块白板，则整块只写一行「（空）」。

恢复提示：${hint}

历史工具结果留痕规则：如果被折轮次包含恢复工具结果，记录工具名称、调用轮次、查询词和结论，且所有内容必须来自原文。`;
}

/**
 * 白板是一整块文本（`runs.board`），上限与摘要预算同一把尺子（`estimateTokens`）；超了拒收（§3.7）。
 * issue #1195：这是旧默认常量，只当「拿不到窗口」时的兜底；真实闸门改为按窗口派生
 * （`decideBoard({ boardMaxTokens })`）。本常量提到文件头部，因为 `SUMMARIZER_PROMPT_GUIDE`（上方）
 * 在模块求值时就调用 `createSummarizerPromptGuide()`，读到它时不能还在 TDZ 里。
 */
export const SUMMARIZER_BOARD_MAX_TOKENS = DEFAULT_BOARD_BUDGET_TOKENS;

/**
 * 归一白板上限：合法正数 ⇒ `clamp(floor, 300, 4000)`（与 `run-state.js` 同一把夹子，
 * `board-budget.js#normalizeBoardBudget`）；没给 / 非法 ⇒ 旧常量 {@link SUMMARIZER_BOARD_MAX_TOKENS}。
 * issue #1195（PR #1197 复审 N5）：归一与兜底常量都变成单点，两处闸门不再各写一份。
 * @param {unknown} value
 * @returns {number}
 */
function normalizedBoardMaxTokens(value) {
  return normalizeBoardBudget(value, SUMMARIZER_BOARD_MAX_TOKENS);
}

export const SUMMARIZER_PROMPT_GUIDE = createSummarizerPromptGuide();

function withRecoveryHint(summary, recoveryHint) {
  if (summary.includes(recoveryHint)) return summary;
  return `${summary}\n## 恢复提示\n${recoveryHint}`;
}

/**
 * `keepRounds` 归一：**未配置 ⇒ `undefined`**（不是 6）。
 *
 * 261201-05：保留窗口改成按比例算之后，「没配」与「宿主显式配了 6」是两件事——
 * 前者应当由 `computeKeepWindow` 按 `budgetTokens × DEFAULT_KEEP_RATIO` 算出来，
 * 后者才是宿主的显式选择。旧版把未配置归一成 6，会让默认配置被当成 explicit，
 * 比例化等于没生效（copilot 复审 #1041 的阻断项）。
 */
export function normalizedKeepRounds(value) {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function normalizedSummaryTokens(value) {
  if (value === undefined) return 800;
  if (!Number.isFinite(value)) return 800;
  return Math.max(0, Math.floor(value));
}

function blocksFor(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content;
}

function isRealUser(message) {
  if (message?.role !== "user") return false;
  const blocks = blocksFor(message);
  return typeof message.content === "string"
    || blocks.length === 0
    || blocks.some((block) => block?.type !== "tool_result");
}

function prependSummary(head, summary, summaryRole = "user") {
  const strippedHead = head;
  if (summaryRole === "system") {
    const systemIndex = strippedHead.findLastIndex((message) => message?.role === "system");
    if (systemIndex < 0) {
      return [
        { role: "system", content: [{ type: "text", text: summary }] },
        ...strippedHead,
      ];
    }
    const updatedHead = strippedHead.slice();
    const system = updatedHead[systemIndex];
    const content = typeof system.content === "string"
      ? [{ type: "text", text: system.content }]
      : Array.isArray(system.content) ? system.content : [];
    updatedHead[systemIndex] = {
      ...system,
      content: [{ type: "text", text: summary }, ...content],
    };
    return updatedHead;
  }
  const userIndex = strippedHead.findLastIndex(isRealUser);
  if (userIndex < 0) return strippedHead;

  const user = strippedHead[userIndex];
  const originalContent = typeof user.content === "string"
    ? [{ type: "text", text: user.content }]
    : Array.isArray(user.content)
      ? user.content
      : [];
  const updatedHead = strippedHead.slice();
  updatedHead[userIndex] = {
    ...user,
    content: [{ type: "text", text: summary }, ...originalContent],
  };
  return updatedHead;
}

function priorityForHeading(heading) {
  // issue #469（宿主审计 C 片）：关键词必须优先保。它排后档时，预算一紧就先被剪，
  // 而它恰恰是「下次按什么搜回来」的唯一线索（比文件清单更不可重建）。
  //
  // issue #261127-18（六节 → 四节）：**这张表必须跟着节名改**。它按节名子串匹配，节名一改而表不改，
  // 新节名就全部落进兜底档 4 ⇒ 预算紧时先剪 `## 行动`，与契约/CHANGELOG 写的优先级**正好相反**
  //（copilot 复审抓到的阻塞项：文档说已更新，代码没动）。`test/compact/fold-llm.test.js` 的
  // 「priority map covers every section the prompt asks for」那格是这张表的机器判据。
  if (heading.includes("遗留")) return 0;
  if (heading.includes("恢复提示")) return 0;
  if (heading.includes("关键词")) return 1;
  // `## 行动` 是模型写的事实正文（剪了就没了）⇒ 排在关键词之后被保。
  // 两档之间不再有「已验证项 / 已改文件」这两个更低的档：它们已并入 `## 行动`。
  if (heading.includes("行动")) return 2;
  return 4;
}

function sectionsFromSummary(summary) {
  const headings = [...summary.matchAll(/^## .*(?:\r?\n|$)/gm)];
  if (headings.length === 0) return null;
  // issue #1195（PR #1197 复审 B2）：三节裁掉后，合规摘要**没有任何内容小节**，唯一的 `## ` 抬头是
  // `withRecoveryHint` 追加的 `## 恢复提示`。走分节裁剪时正文（描述）只能当 `phase-preamble` 落到
  // 最低档 priority 4 ⇒ 预算一紧第一刀就把整段描述换成 `[已修剪]`（宿主显式 `maxSummaryTokens: 300`
  // + 描述 ~400 token 就能复现）。口径：**没有内容小节 ⇒ 退回整体截断**（走
  // `truncateWholeSummary`：按预算保前缀 + `[摘要已整体截断]` 标记），不走分节优先级；
  // 带内容小节的旧形状逐字不变。
  if (headings.every((heading) => heading[0].includes("恢复提示"))) return null;

  const fields = [];
  const firstHeading = headings[0].index;
  if (firstHeading > 0 && summary.slice(0, firstHeading).trim().length > 0) {
    fields.push({
      key: "phase-preamble",
      text: summary.slice(0, firstHeading),
      priority: 4,
    });
  }

  headings.forEach((heading, index) => {
    const start = heading.index;
    const end = headings[index + 1]?.index ?? summary.length;
    fields.push({
      key: `section-${index}`,
      text: summary.slice(start, end),
      priority: priorityForHeading(heading[0]),
    });
  });

  return fields;
}

function renderFields(fields) {
  let output = "";
  for (const field of fields) {
    if (output.length > 0 && !output.endsWith("\n") && !field.text.startsWith("\n")) {
      output += "\n";
    }
    output += field.text;
  }
  return output;
}

function truncatedMarkerForBudget(budgetTokens) {
  const marker = "[摘要已整体截断]";
  if (estimateTokens(marker) <= budgetTokens) return marker;
  const shorterMarker = "[已截断]";
  if (estimateTokens(shorterMarker) <= budgetTokens) return shorterMarker;
  return marker;
}

function prefixWithinBudget(text, suffix, budgetTokens) {
  const characters = Array.from(text);
  let low = 0;
  let high = characters.length;
  let best = "";

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const prefix = characters.slice(0, middle).join("");
    const candidate = prefix.length > 0 ? `${prefix}\n${suffix}` : suffix;
    if (estimateTokens(candidate) <= budgetTokens) {
      best = prefix;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return best;
}

function truncateWholeSummary(summary, budgetTokens) {
  if (estimateTokens(summary) <= budgetTokens) return summary;

  const marker = truncatedMarkerForBudget(budgetTokens);
  const prefix = prefixWithinBudget(summary, marker, budgetTokens);
  return prefix.length > 0 ? `${prefix}\n${marker}` : marker;
}

function enforceSummarySize(summary, maxSummaryTokens, onLayer) {
  const tokensBefore = estimateTokens(summary);
  const fields = sectionsFromSummary(summary);
  if (fields === null) {
    const rendered = truncateWholeSummary(summary, maxSummaryTokens);
    onLayer?.({
      layerId: "enforceSize",
      tokensBefore,
      tokensAfter: estimateTokens(rendered),
    });
    return rendered;
  }

  const enforced = enforceSize(fields, maxSummaryTokens);
  const rendered = renderFields(enforced.fields);
  const bounded = truncateWholeSummary(rendered, maxSummaryTokens);
  onLayer?.({
    layerId: "enforceSize",
    tokensBefore,
    tokensAfter: estimateTokens(bounded),
  });
  return bounded;
}

/**
 * Create an LLM-backed whole-round folding strategy.
 *
 * issue #469-②：`maxSummarizerInputTokens` 是交给 summarizer 
 * 的被折消息上限（token），
 * 不传 ⇒ 不裁（旧行为）；超窗失败（网关 400）
 * 无论配不配都会**带更短的输入重试一次**——重试仍失败 ⇒ 抛 `summarizer_failed`
 *（issue #661：不再有「降级为统计摘要」那条替代路径）。
 * 说明写在这里而不是类型字面量内部：JSDoc 
 * 的类型字面量里不能写 `//` 注释行，否则
 * `TS1131` 会把整块类型打断（这条坑在本文件与 `provider-summarizer.js` 
 * 各踩过一次）。
 *
 * @param {{
 *   summarizer: (input: {messages: object[], roundRange: {from:number, to:number}}) => Promise<string>|string,
 *   maxSummaryTokens?: number,
 *   maxSummarizerInputTokens?: number,
 *   boardMaxTokens?: number,
 *   summaryRole?: "user"|"system",
 *   recoveryHint?: string,
 *   stripHistoricalImages?: boolean,
 *   onBeforeFold?: Function,
 *   onAfterFold?: Function,
 * }} options
 * @returns {{
 *   name: string,
 *   shouldCompact: (messages: object[], budgetTokens: number) => boolean,
 *   compact: (messages: object[], options?: {keepRounds?: number, budgetTokens?: number, recoveryHint?: string, noteTools?: string[]}) => Promise<object>,
 * }}
 */
export function createFoldLlmStrategy({
  summarizer,
  maxSummaryTokens,
  // issue #1195：白板上限（窗口派生，由调用链递下来）。它同时定两件事：
  //   ① `decideBoard` 的拒收闸（白板 > 上限 ⇒ 拒收）；② 提示词里的 `≤N token`。
  // 它不直接给到调用时，就用 `options.boardMaxTokens` 兜底；两边都没给 ⇒ 旧常量 1500。
  boardMaxTokens,
  ...options
} = {}) {
  if (typeof summarizer !== "function") {
    throw new TypeError("fold-llm summarizer must be a function");
  }
  // issue #1195：默认摘要输出上限联动，max(1400, 白板上限 + 700)；
  // 宿主显式传 `maxSummaryTokens`（构造参数 / 调用参数）时那个值逐字权威，不被放大。
  const summaryBudget = normalizedSummaryTokens(
    maxSummaryTokens ?? defaultSummaryMaxTokensForBoard(boardMaxTokens),
  );
  // issue #469-③：本实例**上一次真喂进上下文**的折叠摘要（#661 起只可能是 LLM 摘要——
  // 失败那一折会抛，走不到这里），下一次折叠把它当续写基底；宿主 / resume 可用
  // `previousSummary` 覆盖。
  let lastFoldSummaryText;

  return {
    name: "fold-llm",

    shouldCompact(messages, budgetTokens) {
      return estimateMessageTokens(messages) > budgetTokens;
    },

    async compact(messages, callOptions = {}) {
      const tokensBefore = estimateMessageTokens(messages);
      const { head, rounds } = groupIntoRounds(messages);
      const settings = foldOptions(options, callOptions);
      const keep = normalizedKeepRounds(
        optionValue(callOptions, options, "keepRounds", undefined),
      );
      // issue 261201-06：折多少由**保留比例** `keepRatio`（宿主可调，缺席 ⇒ DEFAULT_KEEP_RATIO）定，
      // 经 selectFoldedRounds 透传给 computeKeepWindow；无预算 ⇒ 旧行为（无 target.budgetTokens）。
      const budgetTokens = optionValue(callOptions, options, "budgetTokens", undefined);
      const keepRatio = optionValue(callOptions, options, "keepRatio", undefined);
      const { folded, retained, foldedIndexes } = selectFoldedRounds(
        rounds,
        keep,
        // issue #608：工作集地板（`0` = 关闭，引擎显式开成 `WORKING_SET_RECENT_ROUNDS`）。
        // #614 之后本策略是 CLI 默认 ⇒ 漏传就等于宿主显式开的地板在默认路径上被静默忽略。
        settings.workingSetRecentRounds,
        {
          // issue #1035 v3 S2a：完整预算传入 computeKeepWindow，按比例算保留窗口。
          budgetTokens,
          // issue 261201-06：折叠后原始轮最多占可用预算的比例（宿主可调）；缺席 ⇒ DEFAULT_KEEP_RATIO。
          keepRatio,
          headMessages: head,
          // 摘要开销 = 本策略配置的摘要上限（`maxSummaryTokens` 解析后的 `summaryBudget`）。
          // 依据：`fold-llm` 的摘要是**模型写的**，生成前拿不到长度，但定稿处会把「模型摘要 +
          // 恢复提示 + 机械保真层」**整体**限长到 `summaryBudget`（`enforceSummarySize`，超限即
          // 分节修剪 + `truncateWholeSummary` 夹断）⇒ 实际进消息的摘要 ≤ 该上限，用它作开销
          // **上界**成立（issue #873 验收阻断②：旧版拿机械摘要估会低估；copilot 拦下的第 ① 条：
          // 保真层曾在夹断之后追加，声明值只是下界、不是上界）。
          summaryOverheadTokens: summaryBudget,
        },
      );
      const foldedPayload = cloneFoldPayload(
        folded.flatMap((round) => round.messages),
        settings.stripHistoricalImages,
      );
      const roundRange = roundRangeForIndexes(
        foldedIndexes,
        settings.roundOffset,
        settings.roundNumbers,
      );
      // issue #1046：`folded.length` 是**轮对象**数，不是轮数——`groupIntoRounds` 会把同一逻辑轮的
      // user 与 assistant 拆成两个 round-object，而 resume 重建时 `settings.roundNumbers` 又把它们
      // 标成**同一个轮号**（S4 实测：23 个轮对象 ↔ 12 个真轮）。按对象累加会把「块/对象数」报成
      // 「轮数」（宿主可见的 `compactionStats.foldedRounds` 因此虚高）。真值 = 被折轮号集合的**基数**，
      // 与 `roundRangeForIndexes` 共用**同一套**轮号推导（无 `roundNumbers` 时退化为 `roundOffset+index+1`，
      // 对连续前缀 ⇒ 逐字等于旧的 `folded.length`，直接调 `compact` 的单测不受影响）。
      const foldedRoundNumbers = new Set(foldedIndexes.map((index) => (
        Number.isSafeInteger(settings.roundNumbers?.[index])
          ? settings.roundNumbers[index]
          : settings.roundOffset + index + 1
      )));
      const recoveryHint = await resolveFoldRecoveryHint(settings.recoveryHint, {
        foldedPayload,
        folded,
        retained,
        roundRange,
        // issue #741：同 `fold-statistical` —— 拿不到笔记证据就把广告语换成显式未知口径。
        noteTools: settings.noteTools,
      });
      await runFoldHook(settings.onBeforeFold, {
        messages,
        folded,
        retained,
        foldedPayload,
        roundRange,
      });

      let compactedHead = head;
      // issue #470（A1）：本次折叠的**机械替代物**（进账本用，不进消息流）。
      /** @type {{ source: string, text?: string, increment?: string, incrementOrigin?: string, title?: string, description?: string, titleMissing?: string, descriptionMissing?: string }|undefined} */
      let foldSummary = undefined;
      if (folded.length > 0) {
        const range = roundRange ?? { from: 1, to: folded.length };
        // 机械替代物（stub / 导航记录）与摘要器无关，先算好；它们只是**账本**的一份，
        // 不是摘要失败时的替代物（issue #661 已删掉那条替代路径）。
        const foldedStubs = await resolveFoldStubs(foldedPayload, settings.stubFor);
        const navigationRecord = buildFoldNavigationRecord(foldedPayload, range);
        // issue #661：`callSummarizerWithBound` **失败即抛**（`KitError("summarizer_failed")`）。
        // 改前它返回一份「降级为统计摘要」的替代物（issue #33 D 的旧语义），于是摘要器挂了
        // 的 run 与摘要器正常的 run 在终局上长得一样——用户永远不知道质量掉了。
        // 现在失败就是失败：异常一路穿到 run 的终局（`termination.reason === "failed"`，
        // `errorCode === "summarizer_failed"`）。构造期参数错误（summarizer 非函数）仍在
        // `createFoldLlmStrategy` 里 fail-loud，不经此路径。
        //
        // 「先失败后应用」：下面每一处状态写入（`lastFoldSummaryText` / `foldSummary` /
        // `compactedHead`）都在 `await` **之后** ⇒ 抛出的那一折一个键都不留。
        // issue #469（裁决 A）：取源链 **显式调用参数 > 策略构造参数 > in-run 闭包 > 账本播种**。
        // 账本排最后 ⇒ 非 resume / 挑不出覆盖事实时它为空，行为逐字退回今天的形状（纯加法）。
        const continuationBase = await resolveContinuationBase(
          callOptions,
          options,
          lastFoldSummaryText,
        );
        const prior = normalizePriorSummary(
          continuationBase.text,
          normalizedLimit(
            optionValue(callOptions, options, "maxPriorSummaryBytes", DEFAULT_PRIOR_SUMMARY_MAX_BYTES),
          ),
        );
        // issue #1138：这两个旋钮必须能把「宿主**没配**」与「宿主配了 30 s / 48 KiB」分开——
        //   · `summarizerBudgetMs`：没配 ⇒ 传 `undefined`，整折死线由 `callSummarizerChunked`
        //     按块数派生（非分块单发路径仍是 30 s 逐字不变）；配了（如 station 的 300_000）
        //     原样透传，宿主权威既不被放大也不被缩小。
        //   · `maxSummarizerInputBytes`：没配 ⇒ 按同处传入的 token 上界缩放（下限仍是 48 KiB），
        //     不再无视 `inputBoundTokens` 恒用扁平常量（真机 49 发摘要的来源）。
        const summarizerInputBoundTokens = normalizedInputBound(
          optionValue(callOptions, options, "maxSummarizerInputTokens", undefined),
        );
        const explicitSummarizerInputBoundBytes = normalizedLimit(
          optionValue(callOptions, options, "maxSummarizerInputBytes", undefined),
        );
        const summarizerInputBoundBytes = explicitSummarizerInputBoundBytes
          ?? derivedSummarizerInputMaxBytes(summarizerInputBoundTokens);
        const summarizerBudgetMs = normalizedLimit(
          optionValue(callOptions, options, "summarizerBudgetMs", undefined),
        );
        // issue #1149 诊断：连续运行（resume / 多轮）时消息体上没有 `round`，超界错误就永远报
        // `round=unknown`。轮号只活在 `settings.roundNumbers` / `roundOffset` 里，这里造一份
        // **WeakMap**（消息对象 → 轮号）随调用传下去，**只用于报错**：绝不往消息体上写轮号，
        // 否则就是改 canonical（`foldMessageFingerprint` 指纹会变、账本多出一个键）。
        const messageRoundNumbers = buildMessageRoundNumbers({
          folded,
          foldedIndexes,
          foldedPayload,
          roundNumbers: settings.roundNumbers,
          roundOffset: settings.roundOffset,
        });
        // issue #1195：白板上限（窗口派生）——提示词里的 `≤N token` 与 `decideBoard` 的拒收闸共用它。
        const boardTokenLimit = normalizedBoardMaxTokens(
          optionValue(callOptions, options, "boardMaxTokens", boardMaxTokens),
        );
        const summarizerOutcome = await callSummarizerWithBound({
          summarizer,
          payload: foldedPayload,
          messageRoundNumbers,
          roundRange: range,
          recoveryHint,
          priorSummary: prior.text,
          budgetMs: summarizerBudgetMs,
          inputBoundBytes: summarizerInputBoundBytes,
          inputBoundTokens: summarizerInputBoundTokens,
          // issue #1035 S1a：分块滚动改写的开关与压缩比（默认**开**；`chunkedFold: false`
          // 逐字退回今天的丢消息路径，供对拍）。`maxSummaryTokens` 是每轮输出预算的上界。
          maxSummaryTokens: summaryBudget,
          chunkedFold: optionValue(callOptions, options, "chunkedFold", true) !== false,
          // issue #1126：guide 覆盖（与 `chunkedFold` 同一条「callOptions 优先、构造 options 兜底」的
          // 取值路）。缺省 `undefined` ⇒ `callSummarizerWithBound` 用默认 guide，逐字等于今天。
          promptGuideOverride: optionValue(callOptions, options, "promptGuideOverride", undefined),
          // issue #1195：默认 guide 的白板上限跟着窗口派生。
          boardMaxTokens: boardTokenLimit,
          chunkCompressionRatio: optionValue(
            callOptions,
            options,
            "chunkCompressionRatio",
            DEFAULT_CHUNK_COMPRESSION_RATIO,
          ),
        });
        // issue #897：先把模型给的两行元信息（title/description）从摘要正文里摘出来，
        // 下面的 withRecoveryHint / enforceSummarySize 吃的是**剥掉那两行后**的正文。
        const summarizerMeta = parseSummarizerMeta(summarizerOutcome.summary);
        const summary = summarizerMeta.body;
        // 白板：上一版现状由引擎从 run state 递下来（`callOptions.board`）；decideBoard 照
        // title/description 同一口径定出本折要交回的 board / boardMissing / boardRejected。
        const boardOption = optionValue(callOptions, options, "board", "");
        const boardDecision = decideBoard({
          board: summarizerMeta.board,
          boardMissing: summarizerMeta.boardMissing,
          previousBoard: typeof boardOption === "string" ? boardOption : "",
          // issue #1195：拒收闸的上限与提示词、持久化层（`applyBoardUpdate`）同一个数。
          boardMaxTokens: boardTokenLimit,
        });
        const droppedInputMessages = summarizerOutcome.droppedMessages;
        // issue #566：本折的机械替代物总是算（零 LLM）。
        // `compactedSummary` 是续写累计体（prior 会被续写进输出），
        // 不是本折增量。
        const mechanicalSummaryText = summarizeFoldedPayload(foldedPayload, {
          from: range.from,
          to: range.to,
          // issue #1046：机械替代物正文的「共 N 轮」必须与 `foldedFacts.rounds`（=同一集合基数）同源，
          // 否则元数据说 4 轮、正文说 5 轮（区间 5–8 本就 4 轮，旧 `folded.length` 是被放大的块数）。
          count: foldedRoundNumbers.size,
          recoveryHint,
          stubs: foldedStubs,
          ...(navigationRecord === undefined ? {} : { navigationRecord }),
        });
        // issue #873（copilot 拦下的第 ① 条）：最终进消息的摘要（模型正文 + 恢复提示）
        // 整体受同一个 `summaryBudget` 约束 ⇒ 本函数上面传给 `selectFoldedRounds` 的
        // `summaryOverheadTokens: summaryBudget` 是真上界。
        const compactedSummary = enforceSummarySize(
          withRecoveryHint(summary, recoveryHint),
          summaryBudget,
          settings.onLayer,
        );
        // ③ 的续写基底：记下这次真进了上下文的那份（下一轮折叠的「上一份」）。
        // issue #661：只有拿到摘要才写 ⇒ 失败那一折不会给下一次折叠留残值。
        lastFoldSummaryText = compactedSummary;
        foldSummary = {
          // issue #661：`fold-llm` 只有一条成功路径（失败即抛），所以 `source` 恒为 `"llm"`。
          // 改前失败分支写 `"statistical"`——那是被删掉的「降级为统计摘要」替代物的自报。
          source: "llm",
          // issue #566：本折那份 = 机械替代物 ⇒ 自报 mechanical。
          increment: mechanicalSummaryText,
          incrementOrigin: "mechanical",
          // #470：`text` 说清「交给模型的那份」是什么。
          // issue #657（缺陷二）：**成功分支也交 `text`** = 已存进 `lastFoldSummaryText` 的累计摘要（不重算）。
          // 改前它不给这个键 ⇒ 引擎落回 `fedSummaryText`（折叠后那条消息**全文** = 摘要 + 原任务正文）
          // ⇒ 账上 54–78% 是模型还在 head 里看着的任务原文，`truncated` 从第 2 折起恒真。
          text: compactedSummary,
          // issue #897：模型给的 title/description 随 foldSummary 向上交（只做加法，
          // 不改既有键）；没拿到时不静默，带一个可读的 `*Missing` 原因。
          ...(summarizerMeta.title !== undefined
            ? { title: summarizerMeta.title }
            : { titleMissing: summarizerMeta.titleMissing }),
          ...(summarizerMeta.description !== undefined
            ? { description: summarizerMeta.description }
            : { descriptionMissing: summarizerMeta.descriptionMissing }),
          ...(summarizerMeta.descriptionTruncated ? { descriptionTruncated: true } : {}),
          // 白板（第一刀）：照 title/description 的**加法**口径。`board` 在场 = 本折要整块覆盖的
          // 新板（含显式清空的空串）；`boardRejected` = 拒收原因（旧板由上层保持）；`boardMissing`
          // = 没提（与「有病」区分）。三者互斥，最多出现一个。
          ...(boardDecision.board !== undefined ? { board: boardDecision.board } : {}),
          ...(boardDecision.boardMissing !== undefined
            ? { boardMissing: boardDecision.boardMissing }
            : {}),
          ...(boardDecision.boardRejected !== undefined
            ? { boardRejected: boardDecision.boardRejected }
            : {}),
          ...(prior.truncated ? { priorSummaryTruncated: true, priorSummaryBytes: prior.bytes } : {}),
          ...(prior.bytes > 0 && !prior.truncated ? { priorSummaryBytes: prior.bytes } : {}),
          // issue #469（裁决 A）：基底从哪来——`"ledger"` = resume 后从账本播的，
          // `"in-run"` = 本 run 攒的（含宿主显式传的）。口径照「无事实不写键」：没基底就不写。
          ...(prior.bytes > 0
            ? { priorSummaryOrigin: continuationBase.origin ?? "in-run" }
            : {}),
          ...(summarizerOutcome.droppedRounds > 0
            ? { droppedRounds: summarizerOutcome.droppedRounds }
            : {}),
          ...(summarizerOutcome.attempts > 1 ? { attempts: summarizerOutcome.attempts } : {}),
          // issue #1035 S1a：走过分块路径 ⇒ 落 `chunkCalls`（= 实际摘要调用次数，`1` = 只有一块），
          // 并把 `droppedMessages: 0` **写实**（分块路径的定义就是一条不丢；缺键会让「没丢」与
          // 「没记账」分不开）。没走分块（`chunkedFold: false` 或 payload 未超上界）⇒ 不写这两个键，
          // 旧路径的账本逐字不变（判据 7 的对拍口径）。
          ...(summarizerOutcome.chunkCalls === undefined
            ? {}
            : {
              chunkCalls: summarizerOutcome.chunkCalls,
              chunkedFold: true,
              droppedMessages: 0,
            }),
          ...(droppedInputMessages > 0
            ? { inputTruncated: true, droppedMessages: droppedInputMessages }
            : {}),
        };
        // issue #1027：折叠后消息流里只有表，不再 prependSummary 往消息流塞摘要。
      }

      const compactedMessages = [
        ...compactedHead,
        ...retained.flatMap((round) => round.messages),
      ];
      const tokensAfter = estimateMessageTokens(compactedMessages);

      const result = {
        messages: compactedMessages,
        compacted: folded.length > 0,
        foldedRounds: foldedRoundNumbers.size,
        tokensBefore,
        tokensAfter,
        foldedPayload,
        ...(roundRange === undefined ? {} : { foldedRoundRange: roundRange }),
        ...(foldSummary === undefined ? {} : { foldSummary }),
      };
      await runFoldHook(settings.onAfterFold, { ...result, roundRange });
      return result;
    },
  };
}

/**
 * issue #469-①：摘要器失败的**归因分类**。超时、超窗（网关 400）、普通报错此前塌成
 * 同一条文案，宿主从记录上分不出「这次本可以自愈」还是「摘要器真的挂了」。
 *
 * issue #661：分类结果不再落成 `degradeKind`（那条降级路径已删），而是
 * `summarizer_failed` 异常上的 `details.kind`。四类原值不变：
 * `timeout` / `context_window_exceeded` / `empty_summary` / `error`。
 *
 * @param {*} error 可以是 Error / 带 `code` 的自定义错 / 
 * 字符串（降级路径上什么都会抛上来）
 * @returns {"timeout"|"context_window_exceeded"|"empty_summary"|"error"}
 */
export function classifyFoldDegradeKind(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  if (code === "summarizer_timeout" || code === "ETIMEDOUT" || code === "TIMEOUT") {
    return "timeout";
  }
  // 缺陷 ②：空串 / 只有空白的摘要是**摘要器没产出**，不是「成功的空摘要」。
  // 单独一类，好让宿主从记录上把它与「摘要器挂了」（`error`）分开。
  if (code === "summarizer_empty_summary") {
    return "empty_summary";
  }
  const message = String(error?.message ?? error ?? "");
  if (/maximum context length|context_length_exceeded|context window|ContextWindowExceeded|is longer than configured context length|input length|too many tokens/i.test(message)) {
    return "context_window_exceeded";
  }
  return "error";
}

const TRIM_NOTE_RESERVE_TOKENS = 48;
const MIN_RETRY_INPUT_TOKENS = 256;
// issue #469-③（宿主裁决 2026-10-26）：喂给摘要器的**窗口**用字节上限 48 KB，
// 超了按**整轮**从旧到新截，绝不截断单轮中部——半条工具输出比没有更容易被误信。
// issue #1138：这个 48 KB 自此只是**下限**，不再是恒定量——见下面两个常量与
// `derivedSummarizerInputMaxBytes`。
const DEFAULT_SUMMARIZER_INPUT_MAX_BYTES = 48 * 1024;
/**
 * issue #1138：缺省输入上限按「一次满预算折叠最多切成几块」派生时的**除数**。
 *
 * 依据（真机事故）：1 Mi 窗口模型（声明 1_048_576 token / maxOutput 262_144）首折要折
 * 674_375 token = 2_090_804 字节，而扁平常量 48 KiB 把块上限压到 43_296 B ⇒ **49 发**顺序
 * 摘要调用，单发实测 10–12 s ⇒ 无论宿主把整折死线配到多大都要烧穿。目标是「一次满预算
 * 折叠切成**个位数**块」：8 是把这个口径写死成常数的除数（49 发 → 实测约 7 发）。
 */
const DEFAULT_SUMMARIZER_CHUNK_DIVISOR = 8;
/** 字节 ↔ token 换算：与 `ROLLING_RESERVE_BYTES_PER_TOKEN` 同一把尺子，取宽的一侧（CJK 3 B/字）。 */
const SUMMARIZER_BYTES_PER_TOKEN = 4;
// 「上一份折叠摘要」是续写基底，单独计预算：24 KB，超了从**头部**截（保留最近部分），
// 且截断事实必须留痕（否则「脉络断了」和「本来就没有」分不开）。
const DEFAULT_PRIOR_SUMMARY_MAX_BYTES = 24 * 1024;
// issue #469-②（宿主裁决）：整个摘要步骤（含超窗自愈那一发）共用一条 30 s 死线；
// 剩余时间不足一个最小尝试窗口就不再重试——30 s 是硬上限，不是每次尝试的上限。
// issue #1138：分块折叠**没配** `summarizerBudgetMs` 时这条 30 s 是**下限**（见
// `DEFAULT_SUMMARIZER_CALL_ALLOWANCE_MS`）；非分块单发路径的缺省值 30_000 逐字不变。
const DEFAULT_SUMMARIZER_BUDGET_MS = 30_000;
/**
 * issue #1138：未显式配置整折死线时，按**块数**派生的单发预留（毫秒）。
 *
 * 依据：真机实测单发摘要 10–12 s，15 s 留出余量。旧的扁平常量 30 s 在分块路径下等于
 * 「只够两发」——第 3 发拿到剩余时间（可能是 4.5 s）必然超时，而超时是终局错误、水位线
 * 不前进、重试必然复现（issue #1138 事故里第 25 发只剩 4_565 ms）。
 */
const DEFAULT_SUMMARIZER_CALL_ALLOWANCE_MS = 15_000;
const MIN_RETRY_REMAINING_MS = 2_000;

/**
 * issue #1138：缺省摘要器输入字节上限 = `max(48 KiB, floor(inputBoundTokens / 8) * 4)`。
 *
 * 只在**宿主没传** `maxSummarizerInputBytes` 时启用；`inputBoundTokens` 是 orchestrator 按
 * 窗口预算派生的摘要输入 token 上界（`budgetTokens - 2048`，1 Mi 窗口 = 679_526 ⇒ 派生
 * 339_760 B ≈ 332 KiB，块上限 ≈ 334 KB，674k-token 载荷约 7 发而不是 49 发）。小窗口
 * （如 budgetTokens=1500 ⇒ 1024 token ⇒ 派生 512）仍取 48 KiB 下限 ⇒ 既有默认值逐字不变。
 *
 * @param {number|undefined} inputBoundTokens
 * @returns {number}
 */
export function derivedSummarizerInputMaxBytes(inputBoundTokens) {
  const tokens = normalizedInputBound(inputBoundTokens);
  if (tokens === undefined) return DEFAULT_SUMMARIZER_INPUT_MAX_BYTES;
  return Math.max(
    DEFAULT_SUMMARIZER_INPUT_MAX_BYTES,
    Math.floor(tokens / DEFAULT_SUMMARIZER_CHUNK_DIVISOR) * SUMMARIZER_BYTES_PER_TOKEN,
  );
}

/**
 * issue #493：折叠摘要的输出预算默认值（`createFoldLlmStrategy` 的 `maxSummaryTokens` 默认，
 * 也是 `context.maxSummaryTokens` 不传时的值）。导出给 `orchestrator` 用——摘要那一发的
 * `maxTokens` 必须与这个预算**取小对齐**，否则模型按大预算写满再被剪回来，白烧 token。
 */
export const DEFAULT_SUMMARY_MAX_TOKENS = 1_400;
/**
 * issue #1195：默认摘要输出上限 = `max(1400, 白板上限 + 700)`（白板是整份输出的最后一段，
 * 输出预算小于「白板 + 描述 + 标题 + 余量」就会写满再被剪回）。
 * `boardMaxTokens` 没给 ⇒ 逐字退回 {@link DEFAULT_SUMMARY_MAX_TOKENS}（不放大）。
 * 宿主显式传了 `maxSummaryTokens` ⇒ 那个值逐字权威，不走这里。
 */
export function defaultSummaryMaxTokensForBoard(boardMaxTokens) {
  return summaryMaxTokensForBoardBudget(
    typeof boardMaxTokens === "number" && Number.isFinite(boardMaxTokens) && boardMaxTokens > 0
      ? Math.floor(boardMaxTokens)
      : undefined,
    DEFAULT_SUMMARY_MAX_TOKENS,
  );
}

/**
 * issue #469（宿主裁决 A）：续写基底的**取源链**——显式调用参数 > 策略构造参数 > in-run 闭包 >
 * 账本播种（`ledgerPreviousSummary`，值或异步取值器）。
 *
 * 账本那一档排**最后**：非 resume / 挑不出覆盖水位线的事实 ⇒ 返回空 ⇒ 行为逐字退回今天的形状。
 * 返回值带 `origin`，由 `foldSummary.priorSummaryOrigin` 如实交代（`ledger` / `in-run`）。
 *
 * @param {any} callOptions
 * @param {any} options
 * @param {string|undefined} inRunText 本实例上一次真喂出去的摘要（`lastFoldSummaryText`）
 * @returns {Promise<{ text?: string, origin?: "ledger"|"in-run" }>}
 */
async function resolveContinuationBase(callOptions, options, inRunText) {
  const explicit = optionValue(callOptions, options, "previousSummary", undefined);
  if (typeof explicit === "string" && explicit !== "") return { text: explicit, origin: "in-run" };
  if (typeof inRunText === "string" && inRunText !== "") return { text: inRunText, origin: "in-run" };
  const seed = optionValue(callOptions, options, "ledgerPreviousSummary", undefined);
  const seeded = typeof seed === "function" ? await seed() : seed;
  if (typeof seeded === "string" && seeded !== "") return { text: seeded, origin: "ledger" };
  return { text: undefined, origin: undefined };
}

function normalizedInputBound(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function normalizedLimit(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** * 重试用的上限：配了就配的一半，没配就当前输入的一半；
/** 剩一条以下无从再减 ⇒ 不重试。 */
function retryBoundFor(configuredBound, messages) {
  if (!Array.isArray(messages) || messages.length <= 1) return undefined;
  const current = configuredBound ?? estimateMessageTokens(messages);
  const next = Math.floor(current / 2);
  return next >= MIN_RETRY_INPUT_TOKENS ? next : undefined;
}

function bytesOf(value) {
  return Buffer.byteLength(String(value ?? ""), "utf8");
}

/** 窗口正文的字节量：角色开销按 16 字节/条粗算，宁可高估也不低估。 */
function payloadBytes(messages) {
  let total = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    const body = typeof message?.content === "string"
      ? message.content
      : JSON.stringify(message?.content ?? "");
    total += 16 + bytesOf(body);
  }
  return total;
}

function omissionNote(droppedRounds, droppedMessages, total) {
  const scope = droppedRounds > 0
    ? `前 ${droppedRounds} 轮最旧消息`
    : `前 ${droppedMessages} 条最旧消息`;
  return {
    role: "user",
    __omissionNote: true,
    content: [{
      type: "text",
      text: `（为守住摘要器输入上限，${scope}已省略，共 ${total} 条）`,
    }],
  };
}

/** 只丢整条消息（token 层、窗口护栏），不加省略注。 */
function trimOldestMessages(list, maxTokens) {
  const target = Math.max(1, maxTokens - TRIM_NOTE_RESERVE_TOKENS);
  let start = 0;
  while (start < list.length - 1 && estimateMessageTokens(list.slice(start)) > target) {
    start += 1;
  }
  return start === 0
    ? { messages: list, dropped: 0 }
    : { messages: list.slice(start), dropped: start };
}

/**
 * issue #469-③：两层裁剪——先按裁决（整轮 / 字节），再按窗口护栏（整条 / token）。
 * 无论哪层丢过东西都要留一条省略注：既裁了又不告诉模型（和人），是最坏的一种。
 */
function trimFoldedPayloadToLimits(payload, limits = {}) {
  const list = Array.isArray(payload) ? payload : [];
  if (list.length === 0) return { messages: list, dropped: 0, droppedRounds: 0 };
  let kept = list;
  let droppedRounds = 0;
  if (Number.isFinite(limits.maxBytes) && limits.maxBytes > 0 && payloadBytes(kept) > limits.maxBytes) {
    const { rounds } = groupIntoRounds(kept);
    let start = 0;
    while (start < rounds.length - 1
      && payloadBytes(rounds.slice(start).flatMap((round) => round.messages)) > limits.maxBytes) {
      start += 1;
    }
    if (start > 0) {
      kept = rounds.slice(start).flatMap((round) => round.messages);
      droppedRounds = start;
    }
  }
  let droppedMessages = list.length - kept.length;
  if (Number.isFinite(limits.maxTokens) && limits.maxTokens > 0
    && estimateMessageTokens(kept) > limits.maxTokens) {
    const tokenTrimmed = trimOldestMessages(kept, limits.maxTokens);
    kept = tokenTrimmed.messages;
    droppedMessages += tokenTrimmed.dropped;
  }
  if (droppedMessages === 0) return { messages: list, dropped: 0, droppedRounds: 0 };
  return {
    messages: [omissionNote(droppedRounds, droppedMessages, list.length), ...kept],
    dropped: droppedMessages,
    droppedRounds,
  };
}

/**
 * issue #469-③：上一份折叠摘要按 24 KB 从**头部**截（保留最近部分），
 * 返回截断后的文本与入账用的事实。
 */
function normalizePriorSummary(value, maxBytes) {
  if (typeof value !== "string" || value.trim() === "") {
    return { text: undefined, bytes: 0, truncated: false };
  }
  const bytes = bytesOf(value);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || bytes <= maxBytes) {
    return { text: value, bytes, truncated: false };
  }
  const marker = "（上一份折叠摘要超出上限，头部已截断，保留最近部分）\n";
  const keep = Math.max(0, Math.floor(maxBytes) - bytesOf(marker));
  const buffer = Buffer.from(value, "utf8");
  const tail = buffer.subarray(Math.max(0, buffer.length - keep)).toString("utf8");
  return { text: `${marker}${tail.replace(/^\uFFFD+/u, "")}`, bytes, truncated: true };
}

/**
 * 缺陷 ②：摘要器的返回值必须**真的是一份摘要**。
 *
 * `typeof "" === "string"` 曾把「模型什么都没写」当成成功 ⇒ 折叠块里只有恢复提示 +
 * 锚点，既无语义内容、也无降级标记（看上去正常，实际是空的）。空串 / 只有空白的串
 * 一律当**失败**：抛错 ⇒ 由 `callSummarizerWithBound` 包成 `summarizer_failed`
 *（issue #661；改前是 #33 D 的「降级为统计摘要」），原因分类为 `empty_summary`
 *（`summarizer_empty_summary`），文案「摘要器返回空内容」。
 *
 * 非字符串的旧口径（`TypeError` + `error` 类）逐字不动。
 *
 * @param {*} summary
 * @returns {string} 可用的摘要文本
 */
function assertUsableSummary(summary) {
  if (typeof summary !== "string") {
    throw new TypeError("fold-llm summarizer must return a string");
  }
  if (summary.trim() === "") {
    const error = new TypeError("摘要器返回空内容");
    Object.assign(error, { code: "summarizer_empty_summary" });
    throw error;
  }
  return summary;
}

/**
 * issue #1074：把「整折死线」与「这一发摘要调用的超时」凑成一份预算事实，供
 * `summarizerFailure` 放进 `error.details`——宿主不必去解析 `timed out after 25ms` 这类文案。
 *
 * 三个超时键的**来源各不相同**，混了就等于没写：
 *   · `timeoutMs` —— 这一发**实际生效**的超时（`min(perCall, 实例上限)` 或
 *     `perCall ?? 实例默认` 归一化**之后**的值）。只有内置摘要器知道自己生效了多少 ⇒
 *     **只**从错误上读它戳的值；读不到就不加键，**绝不**拿 `perCallFallback` 顶上冒充生效值。
 *   · `perCallTimeoutMs` —— 调用方按剩余预算传下去的那个值：优先用摘要器戳回来的（同一发），
 *     戳不到时退回本文件记下的「最后一次发出去的值」。
 *   · `instanceTimeoutMs` —— 实例侧的默认或宿主显式上限，同样只来自戳。
 *
 * `budgetMs` / `spentMs` 只在整折**真的**有死线（`budgetMs` 是有限正数）时成立：没有死线就
 * 没有「已花」可言，两个键都不加（additive 口径：无值不加键，与 `droppedMessages` / `attempts` 同）。
 *
 * @param {any} error 底层错误（可能带内置摘要器戳的 `timeoutMs` / `perCallTimeoutMs` /
 *   `instanceTimeoutMs`）
 * @param {{ budgetMs?: number, startedAt?: number, perCallFallback?: number }} [options]
 *   `budgetMs` 整折死线长度，`startedAt` 死线建立时刻（`Date.now()`），`perCallFallback`
 *   本文件最后一次发出去的 per-call 超时
 * @returns {{ budgetMs?: number, spentMs?: number, timeoutMs?: number,
 *   perCallTimeoutMs?: number, instanceTimeoutMs?: number }}
 */
function summarizerBudgetFacts(error, { budgetMs, startedAt, perCallFallback } = {}) {
  // 整折一侧的事实：只有真的有死线（budgetMs 有限正数）时才成立。
  const started = Number.isFinite(startedAt) ? /** @type {number} */ (startedAt) : Date.now();
  const fold = Number.isFinite(budgetMs) && budgetMs > 0
    ? { budgetMs, spentMs: Math.max(0, Date.now() - started) }
    : {};
  // 单发一侧的事实：生效值只有摘要器自己知道 ⇒ 只从 error 上读，读不到就不加键。
  const pick = (value) => (Number.isFinite(value) && value > 0 ? value : undefined);
  const effective = pick(error?.timeoutMs);
  const instance = pick(error?.instanceTimeoutMs);
  const perCall = pick(error?.perCallTimeoutMs) ?? pick(perCallFallback);
  return {
    ...fold,
    ...(effective === undefined ? {} : { timeoutMs: effective }),
    ...(perCall === undefined ? {} : { perCallTimeoutMs: perCall }),
    ...(instance === undefined ? {} : { instanceTimeoutMs: instance }),
  };
}

/**
 * issue #661：摘要器失败的**唯一**出口。
 *
 * 改前这里是「返回一份降级替代物」（issue #33 D），于是摘要器挂了的 run 与摘要器正常的 run
 * 在终局上长得一样（只有 stdout 里一块 `[fold-llm 摘要失败，已降级为统计摘要（原因: …）]`）。
 * 现在是终局错误：`KitError("summarizer_failed")` 一路穿到 `termination.reason === "failed"`。
 *
 * 三个字段的口径：
 *   · `errorCode` —— **与 `makePersistenceFailure`（`src/loop/orchestrator.js`）取值对称**：
 *     记根因自己的 `code`（`terminationErrorCodeForError`，取不到即 `"unknown"`），
 *     `cause` 仍是底层错误对象；
 *   · `details.kind` —— `classifyFoldDegradeKind` 的四类原值（`timeout` /
 *     `context_window_exceeded` / `empty_summary` / `error`）。刻意**不**叫
 *     `summarizer_unavailable`：`empty_summary` 是「模型返回空串/空白」的确定性故障，
 *     换模型才有用，不叫「不可用」；
 *   · `details` 上的诊断事实（`attempts` / `droppedMessages` / `droppedRounds` /
 *     `budgetExhausted`）—— 异常路径不返回 result，这些事实只能随异常走，否则「为什么失败」
 *     与「试过几次」一起消失。
 *
 * 用 `Object.assign` 写 `errorCode` / `details`：`KitError` 的 JSDoc 没声明这两个 additive
 * 字段，直接赋值会让 `--checkJs` 棘轮多背 TS2339（#214 的「只减不增」）。
 *
 * @param {*} error 底层错误（超时 / 网关 400 / 空摘要 / 任意 reject）
 * @param {{ kind?: "timeout"|"context_window_exceeded"|"empty_summary"|"error",
 *   droppedMessages?: number, droppedRounds?: number, attempts?: number,
 *   budgetExhausted?: boolean,
 *   budgetMs?: number, spentMs?: number, timeoutMs?: number,
 *   perCallTimeoutMs?: number, instanceTimeoutMs?: number }} [facts]
 * @returns {KitError}
 */
function summarizerFailure(error, facts = {}) {
  const kind = facts.kind ?? classifyFoldDegradeKind(error);
  const reason = String(error?.message ?? error).slice(0, 120);
  const failure = new KitError(
    "summarizer_failed",
    `fold-llm 摘要失败（${kind}）：${reason}`,
    { retryable: false, cause: error },
  );
  Object.assign(failure, {
    errorCode: terminationErrorCodeForError(error),
    // issue #1081 复审：`details` 的**归属**也要说清。落盘投影只认这个标记（白名单挡得住键名，
    // 挡不住「宿主自己写了个同名键」）⇒ 只有引擎自己构造的 details 才会进 `state.json`。
    detailsOwnedByEngine: true,
    details: {
      kind,
      ...(facts.droppedMessages > 0 ? { droppedMessages: facts.droppedMessages } : {}),
      ...(facts.droppedRounds > 0 ? { droppedRounds: facts.droppedRounds } : {}),
      ...(facts.attempts > 1 ? { attempts: facts.attempts } : {}),
      ...(facts.budgetExhausted === true ? { budgetExhausted: true } : {}),
      // issue #1138：「剩余预算付不起剩余块数 ⇒ 提前收手」这个事实要活到终局错误上，
      // 否则宿主只看到一条 `kind: "timeout"`，分不清「跑到一半真超时」与「引擎算过账、
      // 知道跑不完主动放弃」。两个源头都认，但 `error.details` 这一路**要验归属**：
      // `rollingSummarize` 抛的那条把 `failFast` 放在它自己的 `details` 上，只有打了
      // `detailsOwnedByEngine === true` 的引擎错误才算数（PR #1139 复审 Minor：宿主自带
      // summarizer 可以伪造 `details.failFast`）；测试/调用方也可以直接递 `facts.failFast`
      // （这条走 `facts`、不经 `error.details`，无需归属标记）。
      ...(facts.failFast === true
        || (error?.detailsOwnedByEngine === true && error?.details?.failFast === true)
        ? { failFast: true }
        : {}),
      // issue #1074：预算事实，同样「有值才加键」。前两个是**整折**一侧（只要整折有死线就有，
      // `spentMs` 从死线建立算到失败，含超窗重试花掉的时间）；后三个是**单发**一侧，但**不是同一种
      // 事实**：`timeoutMs` / `instanceTimeoutMs` 只有内置摘要器戳得到（宿主自带 summarizer 不戳 ⇒
      // 这两个键缺席），`perCallTimeoutMs` 则由调用方一直记着（戳不到时用 `perCallFallback`），
      // 所以它几乎总在——`timeoutMs` 是生效值，`perCallTimeoutMs` 只是发下去的值，两者可以不相等，
      // 别把后者当生效值。
      ...(Number.isFinite(facts.budgetMs) ? { budgetMs: facts.budgetMs } : {}),
      ...(Number.isFinite(facts.spentMs) ? { spentMs: facts.spentMs } : {}),
      ...(Number.isFinite(facts.timeoutMs) ? { timeoutMs: facts.timeoutMs } : {}),
      ...(Number.isFinite(facts.perCallTimeoutMs)
        ? { perCallTimeoutMs: facts.perCallTimeoutMs }
        : {}),
      ...(Number.isFinite(facts.instanceTimeoutMs)
        ? { instanceTimeoutMs: facts.instanceTimeoutMs }
        : {}),
    },
  });
  return failure;
}

/**
 * issue #469-①②③：一次折叠的摘要步骤。
 *   · 首发与（仅超窗时允许的）自愈重试共享一条 `budgetMs` 死线；
 *   · **超时绝不重试**（宿主裁决 ②：重试只是把一次卡顿变成两次）；
 *   · **失败即抛** `summarizer_failed`（issue #661：不再返回降级替代物）。
 *
 * 保留「超窗 ⇒ 缩输入重试一次」：那不是降级，是让调用装得下。重试仍失败 ⇒ 同样抛，
 * `details.kind` 保持 `context_window_exceeded`（超窗归因不因重试又失败而被掩盖）。
 */
// issue #897：从摘要正文里摘出模型给的 title / description。
// 出厂提示词要求模型在第一个 `##` 之前先输出两行带固定前缀的元信息；这里把它们解析出来，
// 并从正文里**剥掉**（理由：这两行是给账本的元信息，不是进上下文的日志正文——留着会
// 被 `sectionsFromSummary` 当 phase-preamble 占用优先级 4 的摘要预算，且与五节合同争位）。
// 只扫描第一个 `##` 之前的 preamble，行首锚定固定前缀，不与正文自然句撞车。
// 缺失/空/占位「无」都算**没拿到**（不静默：返回一个可读的 `*Missing` 原因），
// 绝不用正文首行顶上冒充（那正是今天 `## 阶段` 的来源）。
const SUMMARIZER_TITLE_MAX_CHARS = 60;
/** issue #897：description 配额从 200 字符改为 500 token（向量化单元）；title 保持 60 字符不变。 */
export const SUMMARIZER_DESCRIPTION_MAX_TOKENS = 500;
// issue #1177：元信息行兼容半角冒号与粗体前缀（`**标题**：` / `**描述**：`），
// 且 `描述：` 按段落解析（从该行起扫到下一个顶层锚点），不再只抓一行。
const SUMMARIZER_META_FIELD_LINE = /^\*{0,2}(标题|描述)\*{0,2}[：:]\*{0,2}(.*)$/;
// issue #1177 评审返修：描述续行的**终止锚点**——行首 `## `、`白板：`/`白板:`、`标题：`/`描述：`
//（半角冒号 / 粗体前缀变体一并认）；空行由单独判空处理。
const SUMMARIZER_META_ANCHOR_LINE = /^(?:## |\*{0,2}(?:标题|描述|白板)\*{0,2}[：:])/;
// 元信息扫描的停止锚点：只有 `## ` 与白板（`标题：`/`描述：` 本身是要找的字段行，不能停）。
const SUMMARIZER_META_SCAN_STOP_LINE = /^(?:## |\*{0,2}白板\*{0,2}[：:])/;
// `SUMMARIZER_BOARD_MAX_TOKENS` 已提到文件头部（`SUMMARIZER_PROMPT_GUIDE` 求值时要读它）。
const SUMMARIZER_BOARD_LINE = /^\*{0,2}白板\*{0,2}[：:]\*{0,2}(.*)$/m;

/** @param {string} value @param {number} maxChars @returns {string} */
function clampMetaChars(value, maxChars) {
  const chars = Array.from(value);
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join("");
}

/**
 * 按 token 上限夹断一段文本（用引擎自己的 `estimateTokens` 口径）。
 * 返回 `{ text, truncated }`：`truncated` 仅在真发生夹断时为 true。
 * 用二分查找最长前缀使 `estimateTokens(prefix) <= maxTokens`。
 *
 * @param {string} value @param {number} maxTokens @returns {{ text: string, truncated: boolean }}
 */
function clampMetaTokens(value, maxTokens) {
  if (estimateTokens(value) <= maxTokens) return { text: value, truncated: false };
  const chars = Array.from(value);
  let low = 0;
  let high = chars.length;
  let best = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (estimateTokens(chars.slice(0, mid).join("")) <= maxTokens) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { text: chars.slice(0, best).join(""), truncated: true };
}

/** @param {string} raw @returns {string|undefined} */
function normalizeMetaValue(raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "无") return undefined;
  return trimmed;
}

/**
 * 判定白板本折的落地值（§3.7 失败语义，写死不静默）：
 *   · 给了且超上限 ⇒ 拒收（`over-limit`），不交回新板（白板由上层保持旧值）。
 *     issue #1195：上限按窗口派生，由调用链用 `boardMaxTokens` 递下来；没给 / 非法 ⇒ 退回旧常量 1500。
 *   · 给了（含显式清空的空串）且未超限 ⇒ 交回 `board`（整块覆盖）。
 *   · 没给但旧板非空⇒ 拒收（`empty-over-nonempty`）：一次解析失误不能抹掉全部现状。
 *   · 没给且旧板空 ⇒ 不变（`boardMissing` 原样带上，与「有病」区分）。
 *
 * @param {{ board?: string, boardMissing?: string, previousBoard: string, boardMaxTokens?: number }} input
 * @returns {{ board?: string, boardMissing?: string, boardRejected?: "over-limit" | "empty-over-nonempty" }}
 */
// issue #1167：拆轮那一折（`splitRoundForBudget`）也走同一个白板判定 ⇒ orchestrator 直接复用这里，
// 而不是在调用方再抄一份相同的规则。
export function decideBoard({ board, boardMissing, previousBoard, boardMaxTokens }) {
  if (board !== undefined) {
    if (board !== "" && estimateTokens(board) > normalizedBoardMaxTokens(boardMaxTokens)) {
      return { boardRejected: "over-limit" };
    }
    return { board };
  }
  if (boardMissing === "empty-or-placeholder" && previousBoard !== "") {
    return { boardRejected: "empty-over-nonempty" };
  }
  return boardMissing !== undefined ? { boardMissing } : {};
}

/**
 * 解析摘要正文里模型给的两行元信息。
 * @param {string} summary 摘要器返回的原文
 * @returns {{ body: string,
 *   title?: string, titleMissing?: "no-line" | "empty-or-placeholder",
 *   description?: string, descriptionMissing?: "no-line" | "empty-or-placeholder",
 *   descriptionTruncated?: true }}
 */
export function parseSummarizerMeta(summary) {
  // 白板是**整份输出的最后一段**（261128 第二版，copilot 复审 P2），正文与白板的边界是白板行
  // 本身；但白板锚点（issue #1177 评审返修）只在**描述区之后**才找——先按行扫描元信息，
  // 描述续行有自己的终止规则（空行 / `## ` / `白板：` / `标题：` / `描述：`），不能让描述
  // 段落里行首的 `白板:` 提前把描述切断，也不能让描述吞掉其后的 preamble 正文。
  const rawLines = summary.split("\n");
  const bareLines = rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  /** @type {number[]} */ const lineOffsets = [];
  let runningOffset = 0;
  for (const line of rawLines) {
    lineOffsets.push(runningOffset);
    runningOffset += line.length + 1;
  }

  // 第一步：定位标题/描述两行。扫描止于第一个顶层锚点（`## ` 或白板行）——标题/描述只在
  // 它们之前有意义，白板内部与正文里的同名字样不算元信息。
  /** @type {number} */ let titleIdx = -1;
  /** @type {number} */ let descIdx = -1;
  /** @type {string} */ let titleRaw = "";
  /** @type {string} */ let descFirstLineRaw = "";
  let metaScanEnd = bareLines.length;
  for (let i = 0; i < bareLines.length; i += 1) {
    const bare = bareLines[i];
    if (SUMMARIZER_META_SCAN_STOP_LINE.test(bare)) {
      metaScanEnd = i;
      break;
    }
    const field = SUMMARIZER_META_FIELD_LINE.exec(bare);
    if (!field) continue;
    if (field[1] === "标题" && titleIdx === -1) {
      titleIdx = i;
      titleRaw = field[2];
    } else if (field[1] === "描述" && descIdx === -1) {
      descIdx = i;
      descFirstLineRaw = field[2];
    }
  }

  // 第二步：描述续行终止规则（issue #1177 评审返修）：只吃紧跟在 `描述：` 行后、连续非空
  // 且不是锚点的行；遇到空行 / `## ` / `白板：` / `标题：` / `描述：` 即止。未被消费的
  // preamble 文本保持旧行为——留在 body，不剥掉。
  let descEndIdx = descIdx === -1 ? -1 : metaScanEnd;
  if (descIdx !== -1) {
    for (let i = descIdx + 1; i < metaScanEnd; i += 1) {
      const bare = bareLines[i];
      if (bare.trim() === "" || SUMMARIZER_META_ANCHOR_LINE.test(bare)) {
        descEndIdx = i;
        break;
      }
    }
  }
  const descRawText = descIdx === -1
    ? ""
    : [descFirstLineRaw, ...rawLines.slice(descIdx + 1, descEndIdx)].join("\n");

  const rawTitle = titleIdx === -1 ? undefined : normalizeMetaValue(titleRaw);
  const rawDesc = descIdx === -1 ? undefined : normalizeMetaValue(descRawText);

  // 第三步：白板锚点从描述区终止处之后开始找（无描述时从头找）。
  const boardSearchStart = descIdx === -1 ? 0 : descEndIdx;
  let boardLineIdx = -1;
  for (let i = boardSearchStart; i < bareLines.length; i += 1) {
    if (SUMMARIZER_BOARD_LINE.test(bareLines[i])) {
      boardLineIdx = i;
      break;
    }
  }
  const boardStart = boardLineIdx === -1 ? null : SUMMARIZER_BOARD_LINE.exec(bareLines[boardLineIdx]);
  const boardValueStart = boardStart
    ? lineOffsets[boardLineIdx] + (boardStart[0].length - boardStart[1].length)
    : summary.length;
  const bodyRegionEnd = boardLineIdx === -1 ? summary.length : lineOffsets[boardLineIdx];
  let headingIdx = -1;
  for (let i = 0; i < (boardLineIdx === -1 ? bareLines.length : boardLineIdx); i += 1) {
    if (/^## /.test(bareLines[i])) {
      headingIdx = i;
      break;
    }
  }
  const bodyStart = headingIdx === -1 ? bodyRegionEnd : lineOffsets[headingIdx];
  const metaLines = summary.slice(0, bodyStart).split("\n");

  // 白板：从 `白板：` 前缀之后一直取到**结尾**（它是最后一段），逐字保留（只裁两端空白）。
  // 显式清空标记「（空）」⇒ value:""（允许覆盖非空旧板）；空/占位「无」⇒ 没拿到。
  /** @type {{ value: string } | { missing: "no-line" | "empty-or-placeholder" }} */
  let boardResult;
  if (!boardStart) {
    boardResult = { missing: "no-line" };
  } else {
    const afterPrefix = summary.slice(boardValueStart).trim();
    if (afterPrefix === "" || afterPrefix === "无") {
      boardResult = { missing: "empty-or-placeholder" };
    } else if (afterPrefix === "（空）") {
      boardResult = { value: "" };
    } else {
      boardResult = { value: afterPrefix };
    }
  }

  // body：元信息区（剥掉已消费的标题/描述行，含多行描述段落）+ 其余 preamble + 正文小节，
  // **止于白板行之前**。白板在末尾 ⇒ 它不会被拼进正文（判据 7）。
  const consumed = new Set();
  if (titleIdx !== -1) consumed.add(titleIdx);
  if (descIdx !== -1) {
    for (let i = descIdx; i < descEndIdx; i += 1) consumed.add(i);
  }
  const preamble = metaLines.filter((_, i) => !consumed.has(i)).join("\n");
  let body = `${preamble}${summary.slice(bodyStart, bodyRegionEnd)}`;

  // description 按 token 夹断（issue #897：向量化单元），超了写 descriptionTruncated 标记。
  // （提到 `body` 之前：下面无小节摘要的退路要用它夹过后的文本。）
  let descResult;
  let descTruncated = false;
  if (rawDesc !== undefined) {
    descResult = clampMetaTokens(rawDesc, SUMMARIZER_DESCRIPTION_MAX_TOKENS);
    descTruncated = descResult.truncated;
  }

  // issue #1195（里程碑 3）：提示词已不再要求 `## 行动 / ## 遗留 / ## 关键词` 三节，模型交回的
  // 摘要可能**一个小节都没有**（只有 标题/描述 + 末尾白板）——逐字剥掉元信息与白板后 `body` 是空串，
  // 于是 `buildFoldedFacts({ text: "" })` 返回 undefined、`foldedFacts.text` / `onFoldSummary.text` /
  // resume 全都没有可读替代物。口径：**有小节（任一 `## ` 行）时逐字保持旧行为**；一个小节都没有
  // 时，`body` 就退到 `描述` 的文本（trim 后非空才退）。
  // PR #1197 复审 N6：不再要求「剥完必须为空」——模型在 `标题：` 前多写一行引导语时 preamble 非空，
  // 旧条件会把整段描述丢掉、body 只剩那行引导语。无小节时描述就是正文（引导语本来也不是内容）。
  if (headingIdx === -1
    && typeof descResult?.text === "string" && descResult.text.trim() !== "") {
    body = descResult.text.trim();
  }

  return {
    body,
    ...(rawTitle !== undefined
      ? { title: clampMetaChars(rawTitle, SUMMARIZER_TITLE_MAX_CHARS) }
      : { titleMissing: titleIdx !== -1 ? "empty-or-placeholder" : "no-line" }),
    ...(rawDesc !== undefined
      ? { description: descResult.text }
      : { descriptionMissing: descIdx !== -1 ? "empty-or-placeholder" : "no-line" }),
    ...(descTruncated ? { descriptionTruncated: true } : {}),
    ...("value" in boardResult
      ? { board: boardResult.value }
      : { boardMissing: boardResult.missing }),
  };
}

/**
 * 造「消息对象 → 轮号」的 **WeakMap**（issue #1149 诊断，**非持久化**）。
 *
 * 为什么要它：`positionOf` 只能读消息体上的 `round` / `round_no`，而连续运行（resume / 多轮）
 * 递交给折叠的消息体上**根本没有这两个键**（轮号活在账本行与 `compactOptions.roundNumbers` 里）
 * ⇒ `fold_chunk_oversized` 永远报 `round=unknown seq=unknown`，现场无法定位。
 *
 * 为什么是 WeakMap 而不是往消息上写 `round`：消息体要过 `foldMessageFingerprint` 与
 * `store.appendRound` 的序列化，写一个键就是**改 canonical**（指纹变、账本多键）；这里只在
 * **报错取值**时查一下，随调用生命周期自生自灭。
 *
 * 轮号推导与 `roundRangeForIndexes` / `foldedRoundNumbers` **共用同一套**口径：
 * `roundNumbers[index]` 优先，否则 `roundOffset + index + 1`。对齐靠位置：
 * `foldedPayload` 就是 `cloneFoldPayload(folded.flatMap(r => r.messages))`（1:1，
 * `stripHistoricalImages` 也只逐条改写不增删），所以第 k 条 payload 消息属于第几个轮可数出来。
 *
 * @param {{ folded: any[], foldedIndexes: number[], foldedPayload: any[],
 *   roundNumbers?: number[], roundOffset?: number }} input
 * @returns {WeakMap<object, number>}
 */
function buildMessageRoundNumbers(input = {}) {
  /** @type {WeakMap<object, number>} */
  const map = new WeakMap();
  const folded = Array.isArray(input.folded) ? input.folded : [];
  const foldedIndexes = Array.isArray(input.foldedIndexes) ? input.foldedIndexes : [];
  const payload = Array.isArray(input.foldedPayload) ? input.foldedPayload : [];
  const roundOffset = Number.isSafeInteger(input.roundOffset) ? input.roundOffset : 0;
  let cursor = 0;
  for (let roundIndex = 0; roundIndex < folded.length; roundIndex += 1) {
    const index = foldedIndexes[roundIndex] ?? roundIndex;
    // 与 `foldedRoundNumbers` 逐字同口径（无 `roundNumbers` 时退化为 `roundOffset+index+1`）。
    const roundNumber = Number.isSafeInteger(input.roundNumbers?.[index])
      ? input.roundNumbers[index]
      : roundOffset + index + 1;
    const messages = Array.isArray(folded[roundIndex]?.messages)
      ? folded[roundIndex].messages
      : [];
    for (let k = 0; k < messages.length; k += 1, cursor += 1) {
      const message = payload[cursor];
      if (message !== null && typeof message === "object") map.set(message, roundNumber);
    }
  }
  return map;
}

async function callSummarizerWithBound({
  summarizer,
  payload,
  roundRange,
  recoveryHint,
  inputBoundTokens,
  inputBoundBytes,
  priorSummary,
  budgetMs,
  maxSummaryTokens,
  chunkedFold = true,
  chunkCompressionRatio = DEFAULT_CHUNK_COMPRESSION_RATIO,
  promptGuideOverride,
  boardMaxTokens = undefined,
  messageRoundNumbers = undefined,
}) {
  // issue #1126：`promptGuideOverride` 来自 `config.folding.context.summarizerPrompt.promptGuide`，
  // 逐字使用；缺省不传 ⇒ 与今天逐字相同。分块路径（下面的 `callSummarizerChunked`）拿到的就是这份
  // 已解析的 `promptGuide`，`rollingRewriteGuide` 只往它后面接改写段 ⇒ 覆盖同样生效，分块逻辑不动。
  // issue #1195：默认 guide 的白板上限跟着窗口派生（`boardMaxTokens`），提示词与闸门同一个数。
  const promptGuide = promptGuideOverride ?? createSummarizerPromptGuide(recoveryHint, { boardMaxTokens });
  // issue #1035 S1a：超上界 ⇒ **分块滚动改写**（一条不丢）。下面那段 `trimFoldedPayloadToLimits`
  // 是今天的路径（丢消息），只在「未超上界」或 `chunkedFold: false`（对拍开关）时走。
  if (chunkedFold === true
    && exceedsInputBound(payload, { maxBytes: inputBoundBytes, maxTokens: inputBoundTokens })) {
    return await callSummarizerChunked({
      summarizer,
      payload,
      roundRange,
      recoveryHint,
      promptGuide,
      priorSummary,
      budgetMs,
      inputBoundBytes,
      inputBoundTokens,
      maxSummaryTokens,
      chunkCompressionRatio,
      // issue #1149：轮号映射只给分块路径报错用（非持久化，不写回消息体）。
      messageRoundNumbers,
    });
  }
  // issue #1138：走到这里就是**非分块单发**路径（payload 未超输入上界，或 `chunkedFold: false`
  // 对拍开关），它的缺省死线仍是 #469 裁决的 30 s **逐字不变**：`compact()` 现在把「宿主没配」
  // 递成 `undefined`，所以缺省值在这里补上（分块路径已在 `callSummarizerChunked` 里按块数派生，
  // 不经过这一行）。
  const singleShotBudgetMs = normalizedLimit(budgetMs) ?? DEFAULT_SUMMARIZER_BUDGET_MS;
  // issue #1074：`startedAt` 是整折死线的起点（`spentMs` 的零点）；`lastPerCallTimeoutMs` 记本
  // 函数**最后一次真正发出去**的 per-call 超时——摘要器没戳生效值时用它顶 `perCallTimeoutMs`。
  // 死线由同一个读数算出：两次 `Date.now()` 会让 `spentMs` 少算中间那段间隔。
  const startedAt = Date.now();
  const deadlineAt = Number.isFinite(singleShotBudgetMs) && singleShotBudgetMs > 0
    ? startedAt + singleShotBudgetMs
    : undefined;
  let lastPerCallTimeoutMs;
  const remaining = () => (deadlineAt === undefined ? undefined : deadlineAt - Date.now());
  const invoke = (messages) => {
    const left = remaining();
    if (left !== undefined) lastPerCallTimeoutMs = Math.max(1, left);
    return summarizer({
      messages,
      roundRange,
      recoveryHint,
      promptGuide,
      ...(priorSummary === undefined ? {} : { priorSummary }),
      ...(left === undefined ? {} : { timeoutMs: Math.max(1, left) }),
    });
  };
  const fail = (error, droppedMessages, extra = {}) => summarizerFailure(error, {
    droppedMessages,
    ...summarizerBudgetFacts(error, {
      budgetMs: singleShotBudgetMs, startedAt, perCallFallback: lastPerCallTimeoutMs,
    }),
    ...extra,
  });
  const first = trimFoldedPayloadToLimits(payload, {
    maxBytes: inputBoundBytes,
    maxTokens: inputBoundTokens,
  });
  const limitPart = first.droppedRounds > 0 ? { droppedRounds: first.droppedRounds } : {};
  try {
    const summary = assertUsableSummary(await invoke(first.messages));
    return { summary, droppedMessages: first.dropped, attempts: 1, ...limitPart };
  } catch (error) {
    if (classifyFoldDegradeKind(error) !== "context_window_exceeded") {
      // issue #661：非超窗失败（超时 / 空摘要 / 任意 reject）没有自愈余地 ⇒ 直接终局。
      throw fail(error, first.dropped, limitPart);
    }
    const left = remaining();
    if (left !== undefined && left < MIN_RETRY_REMAINING_MS) {
      // 预算不够一次有意义的尝试：仍抛，但把「不是自愈不了，是没时间」写进 details。
      throw fail(error, first.dropped, { ...limitPart, budgetExhausted: true });
    }
    const retryBound = retryBoundFor(inputBoundTokens, first.messages);
    if (retryBound === undefined) throw fail(error, first.dropped, limitPart);
    const retry = trimBeforeRetry(first.messages, retryBound);
    if (retry.dropped === 0 && retry.collapsed === 0) throw fail(error, first.dropped, limitPart);
    try {
      const retrySummary = assertUsableSummary(await invoke(retry.messages));
      return {
        summary: retrySummary,
        droppedMessages: first.dropped + retry.dropped + retry.collapsed,
        attempts: 2,
        ...limitPart,
      };
    } catch (retryError) {
      // 重试又失败：若仍是普通报错，归因仍记超窗（否则「为什么缩了输入」会被掩盖）；
      // 超时 / 空摘要保留自己的分类（issue #661：`details.kind` 是四类原值）。
      const kind = classifyFoldDegradeKind(retryError);
      throw summarizerFailure(retryError, {
        kind: kind === "error" ? "context_window_exceeded" : kind,
        droppedMessages: first.dropped + retry.dropped + retry.collapsed,
        droppedRounds: first.droppedRounds,
        attempts: 2,
        // issue #1074：重试那一发同样带整折死线与这一发的 per-call 事实（`spentMs` 因此
        // 含首发花掉的时间，不是只算重试那一发）。
        ...summarizerBudgetFacts(retryError, {
          budgetMs: singleShotBudgetMs, startedAt, perCallFallback: lastPerCallTimeoutMs,
        }),
      });
    }
  }
}

/**
 * 重试前再收一次输入：首发加上去的那条省略注先塌掉（`collapsed`），
 * 再按 token 上限丢整条消息（`dropped`）。两个数分开记，
 * 免得把「注变短了」当成「丢了一条消息」。
 */
function trimBeforeRetry(messages, maxTokens) {
  const list = Array.isArray(messages) ? messages : [];
  const hasNote = list.length > 0 && list[0]?.__omissionNote === true;
  const body = hasNote ? list.slice(1) : list;
  const trimmed = trimOldestMessages(body, maxTokens);
  return {
    messages: trimmed.messages,
    dropped: trimmed.dropped,
    collapsed: hasNote ? 1 : 0,
  };
}

/**
 * issue #1035 S1a：payload 是否**超出**摘要器输入上界（与 `trimFoldedPayloadToLimits` 同口径：
 * 字节层按 `payloadBytes`、token 层按 `estimateMessageTokens`）。两道上界都没配 ⇒ `false`
 * （没有上界就没有「超」可言）。
 */
function exceedsInputBound(payload, limits = {}) {
  const list = Array.isArray(payload) ? payload : [];
  if (Number.isFinite(limits.maxBytes) && limits.maxBytes > 0
    && payloadBytes(list) > limits.maxBytes) {
    return true;
  }
  return Number.isFinite(limits.maxTokens) && limits.maxTokens > 0
    && estimateMessageTokens(list) > limits.maxTokens;
}

/**
 * 块上界 = 摘要器输入上界 − 预留（改写前言 + 上一轮 draft 最多占一个输出预算）。
 * 预留最多吃掉上界的 1/4，否则小上界会被扣成碎片。
 */
function rollingChunkLimits({ maxBytes, maxTokens, outputBudget }) {
  const extra = Number.isFinite(outputBudget) && outputBudget > 0 ? Math.floor(outputBudget) : 0;
  const reserve = ROLLING_REQUEST_RESERVE_TOKENS + extra;
  const limits = {};
  if (Number.isFinite(maxBytes) && maxBytes > 0) {
    const bound = Math.floor(maxBytes);
    limits.maxChunkBytes = bound
      - Math.min(reserve * ROLLING_RESERVE_BYTES_PER_TOKEN, Math.floor(bound / 4));
  }
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    const bound = Math.floor(maxTokens);
    limits.maxChunkTokens = bound - Math.min(reserve, Math.floor(bound / 4));
  }
  return limits;
}

/** 折内滚动草稿进请求的形状（带标记，与 `__omissionNote` 同族：它不是待折正文）。 */
function rollingDraftMessage(draft) {
  return {
    role: "user",
    __rollingDraft: true,
    content: [{
      type: "text",
      text: `【上一版摘要草稿（不成熟，允许改写 / 推翻 / 压缩，禁止照抄后追加）】\n${draft}`,
    }],
  };
}

/**
 * 滚动改写的提示词增量（S0 结论：要**改写**而不是追加）。
 * 只往本块请求上接一段，`createSummarizerPromptGuide` 本体逐字不动（判据 7 的对拍口径）。
 */
function rollingRewriteGuide({ promptGuide, index, total, outputTokens }) {
  const task = index === 0
    ? "这是第 1 块：按形状合同写出摘要初稿。"
    : "把「上一版摘要草稿」与本块新内容**合并改写成一份完整摘要**（是改写、不是追加："
      + "允许推翻旧结论、丢弃与决策无关的噪声；禁止把草稿原样抄一遍再接一段）。";
  return `${promptGuide}\n\n【分块滚动改写 · 第 ${index + 1}/${total} 块】全部待折内容被切成 ${total} 块，`
    + `${task}某条工具结果可能被切成多片送进来（多片共用同一个 tool_use_id，片上带 partRange `
      + "标明自己是正文的哪一段）：那只是一条结果的**一部分**，不要当成完整结果，也不要推测被切掉的部分。"
    + `输出总长上限 ${outputTokens} token。`;
}

/**
 * issue #1035 S1a：超上界的 payload 走这里 —— 切块 + 顺序滚动改写，**一条消息都不丢**。
 *
 * 与今天那条路的三点区别：
 *   · 不丢消息 ⇒ `droppedMessages: 0`、不加省略注，代价是 `chunkCalls` 发摘要调用；
 *   · 整折**共用一条** `budgetMs` 死线（`rollingSummarize` 每发只拿剩余时间），超时是
 *     `summarizer_timeout`，经 `summarizerFailure` 归因成 `summarizer_failed` / `kind: "timeout"`
 *     （#661 的终局口径不变）；
 *   · `fold_chunk_oversized`（单条消息或**整个事务**就超上界，切内部是 S1b 的事）**原样抛**：摘要器一次都
 *     没调过，裹成 `summarizer_failed` 会谎报「摘要器挂了」。
 *
 * `priorSummary` 只喂第一块（由 `rollingSummarize` 按 `isFirst` 决定），折内 `rollingDraft`
 * 是另一个变量，两者不共用。
 */
async function callSummarizerChunked({
  summarizer,
  payload,
  roundRange,
  recoveryHint,
  promptGuide,
  priorSummary,
  budgetMs,
  inputBoundBytes,
  inputBoundTokens,
  maxSummaryTokens,
  chunkCompressionRatio,
  messageRoundNumbers = undefined,
}) {
  const outputBudget = Number.isFinite(maxSummaryTokens) && maxSummaryTokens > 0
    ? Math.floor(maxSummaryTokens)
    : undefined;
  // issue #1035 S1b：分块路径下事务超上界 ⇒ 在消息**内部**再切（码点安全），而不是直接抛
  // `fold_chunk_oversized`。只有真的切不动（多消息事务 / 单条 `tool_result` 正文超上界）才失败；
  // 切片也算进 `chunk` 数，`chunkCalls` 按块数天然含切片，无重复计。
  const { chunks } = chunkFoldPayload(payload, {
    ...rollingChunkLimits({
      maxBytes: inputBoundBytes,
      maxTokens: inputBoundTokens,
      outputBudget,
    }),
    oversizedPolicy: "split",
    // issue #1149：消息体上没有 `round` 时（连续运行 / resume），拿这份 **WeakMap** 兜底，
    // 让 `fold_chunk_oversized` 报真轮号而不是 `round=unknown`。只读、**绝不写回消息体**
    //（消息体要过 `foldMessageFingerprint` / `store.appendRound` 序列化）。
    ...(messageRoundNumbers instanceof WeakMap
      ? { roundOf: (message) => messageRoundNumbers.get(message) }
      : {}),
  });
  let calls = 0;
  // issue #1138：宿主**没配** `summarizerBudgetMs` 时（`compact()` 在这种情形下传 `undefined`）
  // 整折死线按**块数**派生：`max(30 s, 块数 × 15 s/发)`，下限仍是 #469 裁决的 30 s；显式值
  // （如 station 的 300_000）原样用，既不被放大也不被缩小。非分块单发路径不经过这里，
  // 缺省 30_000 逐字不变。
  // 派生必须发生在 `startedAt` 之前且事实只读生效值：`error.details.budgetMs` / `spentMs` 报的
  // 必须是**实际生效**的那条死线，不能报一个没生效的常量。
  const effectiveBudgetMs = budgetMs === undefined
    ? Math.max(DEFAULT_SUMMARIZER_BUDGET_MS, chunks.length * DEFAULT_SUMMARIZER_CALL_ALLOWANCE_MS)
    : budgetMs;
  // issue #1074：与 `callSummarizerWithBound` 同一口径——整折死线起点 + 最后一次发出去的
  // per-call 超时（分块路径下每发的 `timeoutMs` 由 `rollingSummarize` 按剩余预算算下来）。
  // 放在分块之后：切块本身不是摘要时间，不许算进 `spentMs`。
  const startedAt = Date.now();
  let lastPerCallTimeoutMs;
  let rolling;
  try {
    rolling = await rollingSummarize({
      chunks,
      ...(outputBudget === undefined ? {} : { outputBudget }),
      // issue #1195（PR #1197 复审 B3）：分块滚动路径的**硬上界**（`ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS`
      // = 1500）没跟窗口联动 ⇒ 512k（摘要 2272 / 白板 1572）与 1M（摘要 3845）下每块输出仍被 1500 封顶，
      // `rollingRewriteGuide` 里的「输出总长上限 1500 token」也与提示词的白板上限矛盾。硬上界不该比
      // 本次摘要预算本身还小 ⇒ 取 `max(1500, outputBudget)`；没给预算时不传（旧默认 1500）。
      ...(outputBudget === undefined
        ? {}
        : { absoluteMaxOutputTokens: Math.max(ROLLING_OUTPUT_ABSOLUTE_MAX_TOKENS, outputBudget) }),
      ...(effectiveBudgetMs === undefined
        ? {}
        : { deadlineMs: effectiveBudgetMs }),
      ...(chunkCompressionRatio === undefined ? {} : { compressionRatio: chunkCompressionRatio }),
      ...(priorSummary === undefined ? {} : { priorSummary }),
      invoke: async ({ index, chunk, draft, priorSummary: seed, maxTokens, timeoutMs }) => {
        calls += 1;
        // issue #1074：记下这一发真正发出去的超时（未定义 ⇒ 整折没死线，不记）。
        if (timeoutMs !== undefined) lastPerCallTimeoutMs = timeoutMs;
        return summarizer({
          messages: [
            ...(draft === "" ? [] : [rollingDraftMessage(draft)]),
            ...chunk.messages,
          ],
          roundRange,
          recoveryHint,
          promptGuide: rollingRewriteGuide({
            promptGuide, index, total: chunks.length, outputTokens: maxTokens,
          }),
          // 续写种子只随第一块走：之后各块带的是**折内草稿**（在 `messages` 里）。
          ...(seed === undefined ? {} : { priorSummary: seed }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          // 本轮输出预算。copilot 复审 #1038 ②：`provider-summarizer` **已接进**这个键（写进
          // `request.maxTokens` → `openai.js` 的 `payload.max_tokens`），20:1 输出预算自此是硬约束；
          // 与改写提示词、定稿处的 `enforceSummarySize` 三道并存（提示词引导、硬上界兜住、定稿夹断）。
          maxTokens,
        });
      },
    });
  } catch (error) {
    if (error?.code === "fold_chunk_oversized") throw error;
    throw summarizerFailure(error, {
      attempts: calls,
      // issue #1138：提前收手那一发（`rollingSummarize` 的 fail-fast）把标记带在自己的 details 上，
      // 这里显式复制进事实，让 `summarizer_failed` 的 `details.failFast` 不依赖底层错误的形状。
      // PR #1139 复审 Minor：**只认引擎自己造的 details**——`detailsOwnedByEngine !== true` 的
      // （如宿主自带 summarizer 抛的普通错）不许伪造 `failFast`，否则宿主能把普通失败伪装成提前收手。
      ...(error?.detailsOwnedByEngine === true && error?.details?.failFast === true
        ? { failFast: true }
        : {}),
      ...summarizerBudgetFacts(error, {
        budgetMs: effectiveBudgetMs, startedAt, perCallFallback: lastPerCallTimeoutMs,
      }),
    });
  }
  return {
    summary: assertUsableSummary(rolling.draft),
    droppedMessages: 0,
    droppedRounds: 0,
    attempts: 1,
    chunkCalls: rolling.chunkCalls,
    chunked: true,
  };
}

