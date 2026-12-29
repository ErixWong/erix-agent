// 工具执行器：执行工具块与 judge 拦截审计，并处理工具结果。
//
import { cloneState } from "./budget.js";
import { throwIfAborted } from "./abort.js";
import {
  toolResultContent,
  toolResultData,
} from "./messages.js";
import { JUDGE_DONE_CONFIDENCE_THRESHOLD, directionHintText, judgeDoneAdvisoryText } from "./reflection.js";
import { buildToolResultFact } from "../tool-fact.js";
import { describeToolArgumentsParseError } from "../messages/tool-arguments.js";
import {
  aggregateStubText,
  aggregateUnrecoverableStubText,
  ARCHIVED_HEAD,
  ARCHIVED_INFIX,
  ARCHIVED_SUFFIX,
  FINDINGS_OMISSION_CLAUSE,
  NO_RERUN_SIDE_EFFECT_CLAUSE,
  createRoundAggregateGate,
  errorSnippet,
} from "./aggregate-budget.js";
// issue #746：逐条输出卫生桩（与聚合桩同一条句式）也不得无条件命令模型去查 `note_*`。
// 证据从 `ctx.noteTools`（orchestrator 从宿主 `tools` 现推）+ `ctx.messages`（可见账本）来。
import { noteRecallHint } from "./note-prompt-hint.js";
// issue #1127：【审计拦截】与 `[预算]` 两句的字面家（引擎控制文案的唯一之家）。
import { controlText } from "./control-text.js";

/**
 * issue #1127：本模块的控制文案集。`ctx.controlStrings` 由 orchestrator 按
 * `config.run.controlTextLanguage` + task brief 选好语言后递进来；缺席时（外部直接构造
 * 执行器的单测，或旧 ctx 形状）退到 `"zh"`——那是今天硬编码的那一套，逐字不变。
 *
 * @param {any} ctx
 */
function controlStringsFor(ctx) {
  return ctx?.controlStrings ?? controlText("zh");
}

// 只读工具集合（issue #33 C）：拦截 judge 对这类工具放行——只读调用无外部副作用，
// uncertain/off_track 时拦它净收益为负（实测 readFile 被拦后缺陷反而漏出）。
// exec/writeFile/mcp 等写路径不在此列，维持拦截语义不变。
export const READONLY_INTERCEPT_TOOLS = new Set([
  "readFile",
  "tree",
  "glob",
  // 内容搜索工具已删除，搜索走 exec。
  "note_read",
  "note_list",
]);

// judge 原文落盘前的防爆日志截断（2026-09-20）：单条 intercept 记录最多 2000 字符。
const JUDGE_RAW_LOG_LIMIT = 2000;
function truncateJudgeRaw(text) {
  const value = String(text ?? "");
  return value.length > JUDGE_RAW_LOG_LIMIT
    ? `${value.slice(0, JUDGE_RAW_LOG_LIMIT)}…[截断，共 ${value.length} 字符]`
    : value;
}

export function createRunSnapshotExecutor(ctx) {
  // issue #746：两条归档桩共用的取回指引。工具面证据缺席（宿主没给整族 note_*）或账本里
  // 没有现在还能查的 `note_take` 写入 ⇒ 只说重读源文件，**一个 `note_*` 都不出现**。
  // 每次现算（不缓存）：`ctx.messages` 是活引用，同一轮里前一条笔记写入必须能被后一条看到。
  const retrievalHintFor = (toolName, toolInput) => noteRecallHint({
    noteTools: ctx.noteTools,
    messages: ctx.messages,
    toolName,
    toolInput,
  });

  // 单轮聚合输出预算（issue #32 #2）：逐条 outputHygiene 之外的「本轮合计」闸门。
  // 预算基准用引擎既有 budgetTokens（无窗口配置 → 聚合层整体关闭，行为不变）。
  const aggregateGate = createRoundAggregateGate({
    // 归档通道不存在（理论上 outputHygiene 已保证，这里只做防御）→ 聚合层关闭，不产生假 stub
    budgetTokens: Array.isArray(ctx.archivedOutputs) ? ctx.aggregateBudgetTokens : undefined,
    archivedOutputs: ctx.archivedOutputs ?? [],
    listRoundResults: () => [...(ctx.toolResultsById?.values() ?? [])],
  });
  // 终止态事件每轮只报一次（诊断用；不参与判定，故无恢复语义）
  const aggregateTerminalRounds = new Set();
  // executor 返回形态 → 执行结果。三个通道的分工（工单 §6.2 的输入/输出不对称）：
  //   · `metadata`       —— 送给 `onToolResult` 改写钩子的那份扩展（历史上也是顶层摊平源），
  //                          含引擎自己写的 `duration`/`success`，口径与改动前逐字相同；
  //   · `hostMetadata`   —— 只装 executor 自己给的扩展键（引擎的 duration/success 不在里面），
  //                          事实面把它写进 `metadata.*` 命名空间；
  //   · `success`       —— 引擎归一化后的成败布尔（工单 261014 T2 §4：顶层停写后它就是
  //                          `erix.success` 的唯一出口，所以**一律写**，不再看宿主声明没声明）。
  const normalizeExecutionResult = (value, startedAt) => {
    if (value instanceof Error) {
      return {
        content: toolResultContent(value.message ?? value),
        metadata: {},
        hostMetadata: {},
        success: false,
      };
    }
    if (
      value
      && typeof value === "object"
      && !Array.isArray(value)
      && Object.prototype.hasOwnProperty.call(value, "content")
    ) {
      const hostMetadata = value.metadata
        && typeof value.metadata === "object"
        && !Array.isArray(value.metadata)
        ? { ...value.metadata }
        : {};
      const metadata = { ...hostMetadata };
      const declaredTopLevel = Object.prototype.hasOwnProperty.call(value, "success");
      if (declaredTopLevel) {
        metadata.success = value.success;
      }
      const success = value.success ?? metadata.success ?? true;
      metadata.duration = Date.now() - startedAt;
      return {
        content: toolResultContent(value.content),
        metadata,
        hostMetadata,
        success: success !== false,
      };
    }
    const structured = toolResultData(value);
    if (structured === undefined) {
      return {
        content: toolResultContent(value),
        metadata: {},
        hostMetadata: {},
        success: true,
      };
    }
    const hostMetadata = Object.fromEntries(
      Object.entries(structured).filter(([key]) => (
        !["data", "type", "tool_use_id", "content", "success"].includes(key)
      )),
    );
    const metadata = { ...hostMetadata };
    metadata.success = structured.success ?? true;
    metadata.duration = Date.now() - startedAt;
    return {
      content: toolResultContent(structured.data),
      metadata,
      hostMetadata,
      success: metadata.success !== false,
    };
  };

  // 剩余轮数必须配本次 runToolLoop 的预算计数器（budgetRounds），不能用身份轮号：
  // resume 后身份轮号已到顶，会算出错误的剩余轮数提前催收尾（issue #32 #8）
  const budgetHintFor = () => {
    const remaining = ctx.governorState.effectiveMaxRounds - ctx.budgetRounds;
    if (remaining <= 2) ctx.lowBudgetPrompted = true;
    // issue #1127：文案家 `src/loop/control-text.js`；`ctx.controlStrings` 由 orchestrator 按
    // `config.run.controlTextLanguage` + task brief 选好。判据（`remaining <= 2`）与零/负数钳制不变。
    return remaining <= 2
      ? controlStringsFor(ctx).budgetHint(remaining)
      : "";
  };

  // 单轮聚合预算（issue #32 #2）：在 onToolResult 改写 + 逐条 outputHygiene 之后判定内联或归档+stub。
  // 声明顺序与 tool_use_id 不变、不重排、不做批末回写。
  const applyRoundAggregate = (block, round, toolName, execution, failed) => {
    if (!aggregateGate.enabled) return execution;
    // 聚合层要求稳定的 tool_use id（OpenAI/Anthropic 双协议都强制提供）：归档条目的幂等与
    // 终止态判定都以 toolUseId 为键，缺 id 会让多条结果互相冒充。无 id 的结果维持现状（内联）。
    if (block.id === undefined) return execution;
    const decision = aggregateGate.evaluate({
      round,
      toolUseId: block.id,
      content: execution.content,
    });
    if (decision.action === "inline") return execution;
    // issue #386 切片 3：聚合层一旦把**任何**一条结果归档/stub 化，就说明本 run 的工具输出预算
    // 已经撞线。guard 补跑桥的预算闸要读这个事实（再补一轮只会继续 stub 化 ⇒ 拒绝补跑），
    // 所以在这里记账——这是本模块对外的唯一新副作用，判定与输出形状一字未动。
    ctx.markAggregateBudgetHit?.();
    const fullText = execution.content;
    const snippet = failed ? errorSnippet(fullText) : undefined;
    const emitAggregate = (action, extra = {}) => {
      const emitEvent = ctx.emitEvent;
      if (typeof emitEvent !== "function") return;
      emitEvent({
        type: "tool_output_aggregate",
        round,
        toolUseId: block.id,
        name: toolName,
        action,
        reason: decision.reason,
        budgetTokens: decision.budgetTokens,
        inlineTokens: decision.inlineTokens,
        costTokens: decision.costTokens,
        projectedTokens: decision.projectedTokens,
        contentLength: fullText.length,
        ...extra,
      });
    };
    if (decision.action === "archive") {
      ctx.archivedOutputs.push({
        toolUseId: block.id,
        name: toolName,
        round,
        content: fullText,
      });
      emitAggregate("archived", { archivedBytes: decision.bytes });
      return {
        ...execution,
        content: aggregateStubText({
          round,
          length: fullText.length,
          errorSnippet: snippet,
          retrieval: retrievalHintFor(toolName, block.input),
        }),
      };
    }
    if (decision.action === "unrecoverable") {
      // fail-closed：不归档，显式计数 + 事件（宁丢不骗）。
      // main/ADR-016 退役了 run-state 的 `errors.archive` 计数，「没存上」改入错误账本
      // （`deterministic.errors.unpersisted`）——语义同一：这一份原文被丢了。
      ctx.errorLedger?.record?.({
        port: "transcript",
        operation: "archiveToolOutput",
        phase: "tool",
        fatal: false,
        error: new Error(
          `aggregate archive capacity exceeded: round ${round} output of ${fullText.length} chars not archived`,
        ),
      });
      emitAggregate("unrecoverable", { archivedBytes: decision.archivedBytes });
      return {
        ...execution,
        content: aggregateUnrecoverableStubText({
          round,
          length: fullText.length,
          reason: decision.reason,
          errorSnippet: snippet,
        }),
      };
    }
    // stub_kept：已在档（逐条或聚合归档过）→ 不再二次替换；全部 stub 化即终止，每轮只报一次
    if (decision.terminal === true && !aggregateTerminalRounds.has(round)) {
      aggregateTerminalRounds.add(round);
      emitAggregate("terminated");
    }
    return execution;
  };

  // issue #409 需求②：引数解析失败 ⇒ **不执行**这个工具（设计文档 D4：把解析器原判词作为
  // `is_error` 的 `tool_result` 退给模型，模型下一轮自己改）。`invalidArguments: "execute"`
  // 是显式回退，行为**逐字等于 #409 之前**：假对象照旧当参数塞给工具，模型看到的是
  // 「缺 path 参数」那种二次错误。判词挂在 `tool_use` 块的 `erix.argumentsParseError` 上
  // （由消息归一化写入，见 `src/messages/tool-arguments.js`），不在 `input` 里。
  const rejectInvalidArgumentsEnabled = ctx.invalidArguments !== "execute";
  const argumentsParseErrorOf = (block) => {
    if (!rejectInvalidArgumentsEnabled) return undefined;
    const parseError = block?.erix?.argumentsParseError;
    return parseError !== null && typeof parseError === "object" ? parseError : undefined;
  };

  // 被拒的调用**从未执行**：不写 `erix.round` / `erix.durationMs` / `erix.success`（与审计拦截
  // 同一套存在性口径：缺失 = unknown，不是 0），只写 `erix.toolCallKey` 与
  // `erix.executionStatus: "rejected"`。落盘一次（`status: "rejected"`，`sideEffect: "not_started"`）：
  // 工具没跑过，所以不需要「执行前」那个 checkpoint。
  const rejectInvalidArguments = async (block, round, toolResults) => {
    const parseError = argumentsParseErrorOf(block);
    const schema = typeof ctx.toolSchemaFor === "function"
      ? ctx.toolSchemaFor(String(block.name ?? ""))
      : undefined;
    const parseErrorMessage = describeToolArgumentsParseError({
      toolName: block.name,
      parseError,
      schema,
    });
    const budgetHint = budgetHintFor();
    const toolResult = buildToolResultFact({
      toolUseId: block.id,
      content: budgetHint ? `${parseErrorMessage}\n${budgetHint}` : parseErrorMessage,
      isError: true,
      engine: {
        toolCallKey: typeof block?.erix?.toolCallKey === "string"
          ? block.erix.toolCallKey
          : undefined,
        executionStatus: "rejected",
      },
    });
    if (block.id !== undefined) ctx.toolResultsById.set(block.id, toolResult);
    toolResults.push(toolResult);
    return toolResult;
  };

  const executeToolBlock = async (block, round, toolResults) => {
    if (argumentsParseErrorOf(block) !== undefined) {
      return rejectInvalidArguments(block, round, toolResults);
    }
    const toolName = String(block.name ?? "");
    const toolStat = ctx.toolStats.get(toolName) ?? { calls: 0, failures: 0 };
    toolStat.calls += 1;
    ctx.toolStats.set(toolName, toolStat);
    const startedAt = Date.now();
    let execution;
    let isError = false;
    // 引擎事实 `erix.durationMs` 的口径（工单 §6.1，本单把它钉成「settle 时刻捕获一次」）：
    // 从「调用 executor 前」计到「该 promise settle/reject」，**不含** onToolResult 改写、输出卫生与
    // 单轮聚合。旧顶层 `duration` 曾在结构化路径上含 hook 耗时（两者故意不相等），T2 停写后
    // 那个旧键已退役，现在只有一个耗时：`erix.durationMs`。它仍然只经 normalizeExecutionResult 的
    // `metadata.duration` 进入 `onToolResult` 钩子（钩子的入参形状没动）。
    let durationMs;
    try {
      const structuredOptions = {
        id: block.id,
        name: block.name,
        input: block.input,
        context: { ...ctx.baseToolContext, round },
        signal: ctx.toolSignal,
      };
      const executeTool = ctx.executeTool;
      const awaitWithAbort = ctx.awaitWithAbort;
      const result = await awaitWithAbort(
        Promise.resolve().then(() => executeTool(structuredOptions)),
      );
      // `Math.max(0, …)`：`Date.now()` 是墙钟，NTP 校时/手动改时可回拨，于是差值可能为负。
      // 负的「耗时」不是一个可解释的事实，而下游只过 `Number.isFinite`（投影）会照收。
      // 只有引擎事实 `erix.durationMs` 被夹住（顶层旧 `duration` 已在 T2 退役，不再有第二个口径要兼顾）。
      durationMs = Math.max(0, Date.now() - startedAt);
      execution = normalizeExecutionResult(result, startedAt);
    } catch (error) {
      // 抛错（非 abort）同样是「settle」：耗时是一个事实，不是只有成功才有。
      // abort 分支在下面直接抛出 —— 没有结果就没有事实，`durationMs` 随之缺省（宁缺不造）。
      durationMs = Math.max(0, Date.now() - startedAt);   // 同上：墙钟回拨不得造出负耗时
      if (ctx.signal?.aborted) throwIfAborted(ctx.signal);
      isError = true;
      execution = {
        content: String(error?.message ?? error),
        metadata: {},
        hostMetadata: {},
        success: false,
      };
    }
    ctx.markToolExecuted?.();

    if (ctx.onToolResult) {
      const onToolResult = ctx.onToolResult;
      // issue #173 PR-B 边界②：onToolResult 是**改写钩子**（返回值会替换工具结果），不是纯观察者。
      // 业主定的异常 fallback：【保留原始执行结果 + reportObserverError】后 run 继续——宿主的改写/
      // 脱敏逻辑一旦抛错，本轮送给模型的是引擎原始结果（不是部分改写），契约里已要求宿主在 hook 内
      // 自防。ctx.reportObserverError 缺失（手工拼 ctx 的单测）时退到 console，不静默吞。
      try {
        const rewritten = await onToolResult(
          block.name,
          execution.content,
          execution.metadata,
        );
        if (rewritten !== undefined) {
          const normalized = normalizeExecutionResult(rewritten, startedAt);
          execution = {
            ...normalized,
            metadata: { ...execution.metadata, ...normalized.metadata },
            hostMetadata: { ...execution.hostMetadata, ...normalized.hostMetadata },
            success: execution.success && normalized.success,
          };
        }
      } catch (error) {
        const context = { channel: "onToolResult", toolName: block.name, round };
        if (typeof ctx.reportObserverError === "function") {
          ctx.reportObserverError(error, context);
        } else {
          console.error("Observer callback error:", error, context);
        }
      }
    }

    // 输出卫生（issue #1266 D2 之后）：超限结果**只留桩**——保留开头 `limit` 字符 + 一条桩，尾部当场丢弃。
    // `archivedOutputs` 只是本进程的字节账（给聚合闸门算成本），**不再落盘**（旧轮记录的全文归档键已删）。
    // 在 onToolResult 重写之后执行：宿主的改写/脱敏先行，引擎截的是宿主最终交出的内容。
    if (ctx.outputHygieneEnabled && execution.content.length > ctx.outputHygieneLimit) {
      const fullText = execution.content;
      ctx.archivedOutputs.push({
        toolUseId: block.id,
        name: toolName,
        round,
        content: fullText,
      });
      execution = {
        ...execution,
        content: `${fullText.slice(0, ctx.outputHygieneLimit)}`
          + `\n[${ARCHIVED_HEAD}${round}${ARCHIVED_INFIX}${fullText.length}${ARCHIVED_SUFFIX}`
          + `后续需要该值：${retrievalHintFor(toolName, block.input).clause}；`
          + `${FINDINGS_OMISSION_CLAUSE}，不要猜测。不要重跑有副作用的命令。`
          + NO_RERUN_SIDE_EFFECT_CLAUSE + "]",
      };
    }
    // 单轮聚合预算：逐条阈值与聚合阈值**串联且独立**——逐条先跑，聚合再判；
    // 已是 stub 的结果不再被聚合层二次替换（两者叠加不死循环）。
    execution = applyRoundAggregate(
      block,
      round,
      toolName,
      execution,
      isError || execution.success === false,
    );
    const failed = isError || execution.success === false;
    // 年龄标记（issue #35）：TTL 折叠按创建轮判定，现在只住在 `erix.round` 上（T2 停写了顶层
    // `erixRound`）。附加字段穿过 cloneState/协议转换（wire 上被 canonicalToOpenAI/Anthropic 丢弃）
    // /validateMessages 均安全，ledger restore 后仍在（resume-manager 原样带回）。
    const budgetHint = budgetHintFor();
    const toolResult = buildToolResultFact({
      toolUseId: block.id,
      content: execution.content,
      isError: failed,
      hostMetadata: execution.hostMetadata,
      engine: {
        // 身份键由调用点（orchestrator 的接受点 / resume 路径）在调用被接受时分配一次；
        // 这里只搬运，绝不重新分配 —— 否则线 A 与线 B 会各拿一个 key。
        toolCallKey: typeof block?.erix?.toolCallKey === "string"
          ? block.erix.toolCallKey
          : undefined,
        round: Number.isFinite(round) ? round : undefined,
        durationMs,
        // 一律写（工单 261014 T2 §4 的主裁定）：顶层 `success` 停写后，这就是「引擎归一化后的
        // 成败」的唯一出口。取值就是旧顶层那个字段的同一表达式（`success !== false`），语义零变化。
        // 旧口径「只在宿主显式声明时才写」在停写后会成为一个新坑：宿主再也没法区分「成功」与
        // 「未声明」。引擎推导出的 false 仍然同时反映在 `is_error` 上（两者不矛盾：一个是事实，一个是 wire）。
        success: execution.success,
      },
    });
    // 预算催收尾追加在**事实构造之后**（旧顶层摊平时宿主的同名 `content` 键会抢先生效，停写后
    // 只剩这一条顺序：催收尾始终追在正文后面）。
    if (budgetHint) toolResult.content = `${toolResult.content}\n${budgetHint}`;
    if (failed) {
      toolStat.failures += 1;
      ctx.toolErrorCount += 1;
    }
    toolResults.push(toolResult);
    if (block.id !== undefined) ctx.executedToolIds.add(block.id);
    // 结果正文先落成可恢复的持久载体（`journalToolResult`：写不进消息账本就退成 `tool-result-unledgered`
    // 恢复行）。issue #1273：旧的「执行过」身份事实（`tool-executed` 恢复行）已删——执行证据即这行结果
    // ∪ 那条兜底行，不再有第二次持久写。`?.`：执行器的 ctx 在单测里是手搓的；引擎注入处见 orchestrator。
    await ctx.journalToolResult?.(toolResult, round);
    if (block.id !== undefined) ctx.toolResultsById.set(block.id, toolResult);
    return toolResult;
  };

  const pendingDirectionHints = [];
  // issue #322：达成 advisory 的**单槽**（不是队列，不计数）。同一轮多次 `done:true` 只留最后
  // 一条（覆盖），投递面在 orchestrator 的两处 flush（正常 / resume）共用同一个 `flushJudgeDoneAdvisory`。
  const pendingJudgeDoneAdvisory = { text: undefined };
  // 中途审计判定「目标已达成」（`done === true` 且置信度过 `JUDGE_DONE_CONFIDENCE_THRESHOLD`）时
  // 存下评审意见。开关关闭时本函数直接返回，`pendingJudgeDoneAdvisory` 永远为空 ⇒ 行为逐字节不变。
  const offerJudgeDoneAdvisory = (decision) => {
    if (ctx.judgeDoneAdvisoryEnabled !== true) return;
    if (decision === undefined || decision === null) return;
    if (decision.done !== true) return;
    if (!(decision.confidence >= JUDGE_DONE_CONFIDENCE_THRESHOLD)) return;
    pendingJudgeDoneAdvisory.text = judgeDoneAdvisoryText(decision.reason, ctx.controlTextLang ?? "zh");
  };
  const executeToolWithIntercept = async (
    block,
    round,
    toolResults,
  ) => {
    // issue #409：引数解析不了就不必花一次 judge 调用去审它——判词是确定性的，且这次调用
    // 根本不会执行。**不消耗 intercept 计数**（它没走到执行器；拦截是审计的产物，不是同一件事）。
    if (argumentsParseErrorOf(block) !== undefined) {
      return executeToolBlock(block, round, toolResults);
    }
    // 最后一轮（无 tools 请求）跳过 intercept 审计：无工具可审（2026-09-20 预算兜底修复）。
    // 用 budgetRounds 而非身份轮号：resume 后身份轮号已到顶，会误判剩余轮数（issue #32 #8 同口径）。
    const finalBudgetRound = ctx.budgetRounds >= ctx.governorState.effectiveMaxRounds;
    const interceptEnabled = !finalBudgetRound
      && ctx.judgeInterceptEnabled
      && ctx.judgeInterceptCount >= ctx.judgeIntervalRound;
    if (!interceptEnabled) {
      ctx.judgeInterceptCount += 1;
      return executeToolBlock(block, round, toolResults);
    }
    let decision;
    let judgeUsage;
    let judgeRaw;
    let interceptError;
    let interceptErrorMessage;
    try {
      const callRoundJudge = ctx.callRoundJudge;
      const judged = await callRoundJudge(round, undefined, {
        timeoutMs: ctx.judgeInterceptTimeoutMs,
        conversationBudgetTokens: ctx.judgeInterceptConversationTokens,
      });
      decision = judged?.decision;
      judgeUsage = judged?.usage;
      judgeRaw = judged?.raw;
    } catch (error) {
      if (ctx.signal?.aborted) throwIfAborted(ctx.signal);
      decision = undefined;
      interceptError = error?.code === "judge_intercept_timeout" ? "timeout" : "error";
      // 错误详情落 judge.log（可审计性）：judge 空转/报错需要能看到根因，300 字符截断。
      interceptErrorMessage = String(error?.message ?? String(error)).slice(0, 300);
    }
    ctx.judgeInterceptCount = 0;
    const nearLimit = ctx.budgetRounds >= Math.floor(
      ctx.governorState.effectiveMaxRounds * 0.8,
    );
    const extensionDecision = nearLimit
      && decision !== undefined
      && decision !== null
      && typeof decision.extend === "boolean";
    if (extensionDecision && ctx.interceptJudgeDecision === undefined) {
      ctx.interceptJudgeDecision = decision;
    }

    // 放行规则（issue #32 / 运行时评估 §5）：done:false 只是「任务尚未完成」，与「这次调用该不该执行」正交。
    // 任务中途 done:false 必然成立，若一律拦截就会误杀方向正确的工具调用（实测 39 次）。
    // 因此仅当 judge 明确 direction === "on_track" 时放行；uncertain / off_track / 缺省 direction 维持拦截。
    const onTrackPassThrough = decision !== undefined
      && decision !== null
      && decision.done === false
      && decision.direction === "on_track";
    // 只读放行（issue #33 C）：done:false 且方向非 on_track 时，只读工具照常执行
    // （无外部副作用，拦截净收益为负）；事件 action 仍为 executed，passThrough 标 "readonly"
    // 与 on_track 同构，审计可辨；uncertain/off_track 语义本身不变，写工具维持拦截。
    const readOnlyPassThrough = decision !== undefined
      && decision !== null
      && decision.done === false
      && READONLY_INTERCEPT_TOOLS.has(String(block.name ?? ""));
    const passThrough = onTrackPassThrough
      ? "on_track"
      : (readOnlyPassThrough ? "readonly" : undefined);

    if (decision === undefined || decision === null) {
      const emitJudge = ctx.emitJudge;
      emitJudge({
        kind: "intercept",
        tool: {
          id: block.id,
          name: block.name,
          input: cloneState(block.input),
        },
        decision: null,
        action: "degraded",
        error: decision === undefined ? interceptError : "parse",
        ...(interceptErrorMessage ? { errorDetail: interceptErrorMessage } : {}),
        // parse 失败但 usage 已可取得时同样带出（超时/抛错路径 judgeUsage 为 undefined，
        // 展开为空、字段缺省，行为不变）。
        ...(judgeUsage ? { usage: judgeUsage } : {}),
        // judge 原文落盘（可审计性）：截断 2000 字符防爆日志；超时/无响应时 raw 为空串，缺省。
        ...(typeof judgeRaw === "string" && judgeRaw !== ""
          ? { raw: truncateJudgeRaw(judgeRaw) }
          : {}),
      });
    } else {
      const emitJudge = ctx.emitJudge;
      const extensionAction = decision.extend === true
        ? (decision.direction === "off_track" ? "extend+redirect" : "extend")
        : decision.extend === false
          ? "decline_extend"
          : undefined;
      emitJudge({
        ...(extensionDecision ? { round } : {}),
        kind: extensionDecision ? "round" : "intercept",
        tool: {
          id: block.id,
          name: block.name,
          input: cloneState(block.input),
        },
        decision: {
          done: decision.done,
          confidence: decision.confidence,
          reason: decision.reason,
          evidence: decision.evidence,
          direction: decision.direction,
          directionReason: decision.directionReason,
          ...(decision.extend === undefined ? {} : { extend: decision.extend }),
          ...(decision.extendReason === undefined ? {} : { extendReason: decision.extendReason }),
          ...(decision.plan === undefined ? {} : { plan: decision.plan }),
        },
        action: extensionAction
          ?? (passThrough !== undefined || decision.done !== false ? "executed" : "blocked"),
        ...(passThrough ? { passThrough } : {}),
        // judge 当次调用用量（issue #33 B）：judge.log 对账；超时/出错时缺省。
        ...(judgeUsage ? { usage: judgeUsage } : {}),
        // judge 原文落盘（可审计性）：截断 2000 字符防爆日志。
        ...(typeof judgeRaw === "string" && judgeRaw !== ""
          ? { raw: truncateJudgeRaw(judgeRaw) }
          : {}),
      });
    }

    // on_track / readonly 放行的调用照常执行（judge 已给出方向判断，无需再打断）
    if (onTrackPassThrough || readOnlyPassThrough || decision?.done !== false) {
      offerJudgeDoneAdvisory(decision);
      try {
        const toolResult = await executeToolBlock(block, round, toolResults);
        const directionHint = directionHintText(
          decision?.direction,
          decision?.directionReason,
          ctx.judgeDoneAdvisoryEnabled === true,
          ctx.controlTextLang ?? "zh",
        );
        if (directionHint) pendingDirectionHints.push(directionHint);
        return toolResult;
      } finally {
        ctx.judgeInterceptCount = 0;
      }
    }

    const reason = decision.reason || "任务方向可能偏离目标";
    const evidence = decision.evidence || "评审未提供更多证据";
    const directionHint = directionHintText(
      decision.direction,
      decision.directionReason,
      ctx.judgeDoneAdvisoryEnabled === true,
      ctx.controlTextLang ?? "zh",
    );
    if (directionHint) pendingDirectionHints.push(directionHint);
    // issue #1127：拦截正文与预算提示同受 `config.run.controlTextLanguage` 管（文案家在
    // `src/loop/control-text.js`）；`reason` / `evidence` 的兜底字面是 judge 侧的，不在本单范围。
    const interceptedContent = controlStringsFor(ctx).auditIntercept(reason, evidence);
    const budgetHint = budgetHintFor();
    // 被拦截的调用**从未执行**：既不写 `erix.round` 也不写 `erix.durationMs`（工单 §5 存在性矩阵，
    // 「缺失 = unknown，不是 0」），也不写 `erix.success`（没跑过就没有成败可言）。
    const toolResult = buildToolResultFact({
      toolUseId: block.id,
      content: budgetHint
        ? `${interceptedContent}\n${budgetHint}`
        : interceptedContent,
      engine: {
        toolCallKey: typeof block?.erix?.toolCallKey === "string"
          ? block.erix.toolCallKey
          : undefined,
        executionStatus: "intercepted",
      },
    });
    if (block.id !== undefined) ctx.toolResultsById.set(block.id, toolResult);
    toolResults.push(toolResult);
    return toolResult;
  };

  return {
    executeToolBlock,
    executeToolWithIntercept,
    pendingDirectionHints,
    pendingJudgeDoneAdvisory,
  };
}
