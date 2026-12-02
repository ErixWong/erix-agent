// @ts-check
// issue #896 §3-C（PR #969 复审①）：让**模型**能发起的单发回忆检索工具 `recall_ask`。
//
// 为什么需要它：`recallOnce`（`src/loop/recall-runner.js`）是个单发回忆调用的**单元**，但它没有
// 任何生产路径会走到——orchestrator 不调、工具面没有入口、`record.recallEvidence` 从不被写。
// 本文件把它接成一个**内置工具**：模型给「问题 + 要回忆的轮区间」，引擎就从**账本原文**取那些轮
// 的消息、拼进单发请求、每片算 sha256 落证据。
//
// 与 `recall_read` 的分工：`recall_read` 是**确定性回账本**（逐字/grep/按 ref 回验）；`recall_ask`
// 是**让一个回忆模型在指定轮区间的原文里找证据**（单发、只指不说）。两者的原文口径必须一致：本工具
// 用 `collectRoundMessagesInRange`（与 `recall_read` 的 evidenceRead/逐字模式同一套账本行口径）取原文，
// 再用 `recallOnce` 把**全文**交给模型（每段段首前置行身份），拿到指针后**按指针的 charRange 在同一段
// 原文上**切片算指纹（fix-261201-03，copilot 复审 PR #1024 阻塞①：旧版按行预生成前 2 KiB 指纹而指针
// 能指到那之外 ⇒ 指过的内容根本没被核验）——于是 `recall_ask` 返回的
// `evidenceRefs[]` 拿去 `recall_read({evidenceRef})` 必然逐字对得上，**且对的就是指针指的那段**
// （复审②：指纹落**账本原文**，不是摘要）。
//
// 纪律（照抄 recall-runner，六条）：单发、`maxTokens` 硬顶、`temperature:0`、超时码 `recall_timeout`、
// 用量走 engine 桶（经注入的 `addUsage`，缺省 no-op）、**端口没有主 provider 兜底**——
// `recallProvider` 端口不提供 ⇒ `status:"unavailable"`（不抛、不降级、一条 provider 都不调）。
//
// 端口从哪来：`recall_ask` 由**宿主显式挂载**（同 `recall_read`，不进默认工具面），而 `recallProvider`
// 端口由 **orchestrator 透传进工具上下文**（`baseToolContext`，仿 `noteTools` 注入先例）。故本工具从
// `executeTool(request)` 收到的 `request.context.recallProvider` 读端口——run 作用域的东西**每次调用**经
// context 显式取，不反向 import orchestrator。

import { recallOnce, recallClueOnce, buildEvidenceForPointers, estimateTokens, RECALL_CLUE_SYSTEM_PROMPT, RECALL_MAX_TOKENS } from "../loop/recall-runner.js";
import { collectRoundMessagesInRange } from "./recall.js";

/** 端口缺失时的统一不可用话术（含「不可用」「未提供」，与 recall-runner 同口径）。 */
const UNAVAILABLE_REASON = "recallProvider 未提供：回忆能力不可用（不是降级到主 provider）";

/** @param {any} v @returns {boolean} */
function isPositiveInt(v) {
  return Number.isSafeInteger(v) && v >= 1;
}

/**
 * issue #1025：滚动读取（线索轮 + 证据轮）七个宿主旋钮的缺省。
 * 只有省略才退这里；`null` / `"4096"` / `0` 都是给错，装配期由 `validateContextRecallKnobs` 拦并点名键名。
 */
const DEFAULT_ROLLING_KNOBS = {
  recallClueBudgetTokens: 32768,
  maxClueChars: 120,
  recallWindowTokens: 8192,
  maxEvidenceRounds: 4,
  maxWindowsPerRound: 4,
  maxEvidenceRefs: 5,
  // recallTimeoutMs 无缺省（省略 ⇒ 单发不带超时，由 provider 决定）。
};

/** 正安全整数旋钮取值：只有省略 / 非正整数才退默认（装配期已拦给错值，这里是运行时兵底）。 */
function posKnob(raw, fallback) {
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

/** 缺省用量替身：context 没给 `addUsage` 时 no-op（不影响返回契约）。 */
const NOOP_ADD_USAGE = () => {};
/** 缺省 await 替身：context 没给 `awaitWithAbort` 时直接 await。 */
const PASS_THROUGH_AWAIT = (/** @type {Promise<any>} */ p) => p;

/**
 * 组装 `recall_ask` 的工具定义。
 * @type {object}
 */
const RECALL_ASK_DEFINITION = {
  name: "recall_ask",
  description:
    "对指定轮区间发起一次**单发回忆检索**：把要回忆的那几轮（往往正是被折叠掉的那几轮）的**账本原文**喂给一个回忆模型，让它只指不说——只给答案指针，绝不改写。when-to-use：需要「回忆」某段已折叠历史里写过什么时调用。fromRound/toRound 指定要回忆的轮区间（含端点，轮号 1 起）；引擎从账本原文取这些轮的消息（消息行 + 轮载体行同口径），整段全文拼进请求，**每段段首标出该行身份（round_no + row_key + msg_seq + 正文长度）**。指针格式：`{round, row_key, msg_seq, charRange:[start,end]}`——行身份照抄段首标注（只有已装入视野的行可指），charRange 是**那段正文内**的字符下标（含 start 不含 end），且这段的 UTF-8 字节数 ≤ 2048 才可回验。返回 status：found 拿到回忆结果（answer/answerUnbacked/nextStep/uncertain/pointers/evidenceRefs/evidenceCount/pointerRejections）；unavailable recallProvider 端口未提供（不降级、不调任何 provider）；invalid 入参非法（question 空、轮区间非法）；timeout 回忆端口超时。返回的 evidenceRefs[] 是**按指针区间生成的**：引擎拿每个指针的 charRange 在账本原文上切一段，sha256/bytes/charRange 全按这段算（至多给 5 条，evidenceCount 是本次生成的 ref 总数；落账一条不少），所以 recall_read({evidenceRef}) 逐字回验的就是**指针所指的那段**（不是该行的前缀）。行身份没命中本次装入视野的行（被预算丢弃、或幻觉行身份）、charRange 越出该行正文、或切片超 2048 字节的指针会被**作废**，不生成 ref，逐项原因在 pointerRejections 里给出（含「指针范围超过可回验上限」）。answerUnbacked 是**引擎算的事实**（不是模型自评）：true 表示**没有任何一个指针能生成合法 ref**——指针为空，或指针全被作废；**反过来不成立**：false 只表示「至少一个指针已被引擎按区间在原文上切出可逐字回验的切片」，不证明答案内容被那段原文支持（引擎读不懂答案）；要判断内容对不对，拿 evidenceRefs 去 recall_read({evidenceRef}) 逐字回账本。uncertain 才是模型自评的把握，两者相互独立。显式挂载（同 recall_read，不进默认工具面）。",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", minLength: 1, description: "要回忆的问题" },
      fromRound: { type: "integer", minimum: 1, description: "要回忆的轮区间下界（含端点）" },
      toRound: { type: "integer", minimum: 1, description: "要回忆的轮区间上界（含端点）" },
    },
    required: ["question", "fromRound", "toRound"],
    additionalProperties: false,
  },
};

/**
 * 创建 `recall_ask` 内置工具的工厂。
 *
 * 默认不挂进任何默认工具面——由宿主显式挂载（同 `recall_read`）。`recallProvider` 端口由
 * orchestrator 经工具上下文透传，本工厂**不**接端口。
 *
 * @param {{
 *   readLedgerRows: () => Promise<any[]> | any[],
 *   recordEvidence?: (entry: {round_no:number, msg_seq:number, charRange:[number,number], sha256:string, bytes:number}) => void,
 * }} options
 *   - `readLedgerRows`：只读访问器，返回该 run 的账本行（`store.load(runId)` 的输出）。
 *   - `recordEvidence`：可选。每片指纹经它落 `record.recallEvidence`；不提供就只在返回里给 `evidenceRefs`。
 * @returns {{ definitions: object[], executeTool: (req: any) => Promise<string> }}
 */
export function createRecallAskTool(options = {}) {
  const accessor = options?.readLedgerRows;
  if (typeof accessor !== "function") {
    throw new TypeError("createRecallAskTool requires options.readLedgerRows to be a function");
  }
  const recordEvidence = typeof options?.recordEvidence === "function" ? options.recordEvidence : undefined;

  /**
   * @param {string} reason
   * @param {string} status
   * @returns {string}
   */
  const envelope = (status, reason) => JSON.stringify({
    status,
    reason,
    answer: "",
    pointers: [],
    uncertain: true,
    evidenceRefs: [],
  });

  async function recallAsk(/** @type {any} */ input, /** @type {any} */ context) {
    // 1) 端口从**工具上下文**取（orchestrator 注入）。缺 ⇒ unavailable：不读账本、不调任何 provider、
    //    不降级到主 provider（复审①的核心：端口没有主 provider 兜底）。
    const provider = context?.recallProvider;

    // 2) 入参校验：question 非空串、轮区间为 ≥1 正整数且 fromRound ≤ toRound。
    const question = input?.question;
    if (typeof question !== "string" || question.length === 0) {
      return envelope("invalid", "question 必须是非空字符串");
    }
    const fromRound = input?.fromRound;
    const toRound = input?.toRound;
    if (!isPositiveInt(fromRound) || !isPositiveInt(toRound)) {
      return envelope("invalid", "fromRound / toRound 必须是 ≥1 的正整数");
    }
    if (fromRound > toRound) {
      return envelope("invalid", `fromRound(${fromRound}) 不得大于 toRound(${toRound})`);
    }
    if (provider === undefined || provider === null) {
      return envelope("unavailable", UNAVAILABLE_REASON);
    }

    // 3) 从**账本原文**取区间内的轮消息（与 recall_read 同口径），过滤掉空原文（空切片不是合法证据）。
    let rows;
    try {
      rows = await accessor();
    } catch {
      return envelope("invalid", "无法读取账本");
    }
    if (!Array.isArray(rows)) rows = [];
    const slices = collectRoundMessagesInRange(rows, fromRound, toRound).filter((s) => s.text.length > 0);
    // 行主键透传（issue #261127-15）：每片带 `round_no` + `msg_seq`——本轮内**稳定**的消息地址
    // （口径在 `src/store/message-rows.js#messageRowPosition`：消息行取行上的 seq、轮载体行取该消息在
    // 该行自己 messages 里的下标）：同轮再落一条消息行、消息行被 store.load() 折进载体，地址都不变。
    // （旧的内容寻址透传已删：textSha256 / occurrence 不再带，`round` 改名为 `round_no`。）
    const folds = slices.map((s) => ({
      round_no: s.round_no,
      row_key: s.row_key,
      msg_seq: s.msg_seq,
      text: s.text,
    }));

    // 3b) issue #1025：滚动读取（线索轮 + 证据轮）。**缺省仍走 pointers 旧路径**（逐字不变）；
    //     只有宿主在工具上下文里传 `recallProtocol: "rolling"` 才走滚动。模型改不了这个（不在 inputSchema）。
    if (context?.recallProtocol === "rolling") {
      return await runRollingRecall({ question, folds, context, provider, recordEvidence });
    }

    // 4) 单发回忆调用：端口、用量、abort、超时全部**每次调用**经 deps 传入（缺省走安全默认）。
    /** @type {any} */
    let result;
    try {
      result = await recallOnce(
        {
          recallProviderPort: provider,
          addUsage: typeof context?.addUsage === "function" ? context.addUsage : NOOP_ADD_USAGE,
          awaitWithAbort: typeof context?.awaitWithAbort === "function" ? context.awaitWithAbort : PASS_THROUGH_AWAIT,
          signal: context?.signal,
          timeoutMs: Number.isFinite(context?.recallTimeoutMs) ? context.recallTimeoutMs : undefined,
          contextWindowTokens: Number.isFinite(context?.recallContextWindowTokens) ? context.recallContextWindowTokens : undefined,
        },
        { question, folds },
      );
    } catch (error) {
      if (error && /** @type {any} */ (error).code === "recall_timeout") {
        return envelope("timeout", "回忆端口超时（recall_timeout）");
      }
      throw error;
    }

    // 端口存在却仍报不可用（防御分支）：同样回 unavailable，不降级。
    // 声明窗口装不下最小请求 ⇒ 引擎**没发**请求（`recall-runner` 的 overBudget）。按 invalid 报，
    // 并把「窗口太小」这个可执行信息带出去——不许降级成空答案。
    if (result?.refused === true) {
      return envelope("invalid", typeof result.reason === "string" ? result.reason : "回忆窗口装不下最小请求");
    }
    if (result?.available === false) {
      return envelope("unavailable", typeof result.reason === "string" ? result.reason : UNAVAILABLE_REASON);
    }

    // 5) 每片指纹经 `recordEvidence` 落 `record.recallEvidence`——落账**不受收窄影响**（#261127-13）：
    //    全部指纹一条不少地进账本，可验证性一字不变。
    const allRefs = Array.isArray(result?.evidence) ? result.evidence : [];
    if (recordEvidence !== undefined) {
      for (const entry of allRefs) {
        recordEvidence(entry);
      }
    }

    // 6) `evidenceRefs`：fix-261201-03（copilot 复审 PR #1024 阻塞①）后，ref **本就是指针驱动生成的**：
    //    每条 ref 的区间就是某个指针的区间（在账本原文上切的），所以这里不再做「与 pointers 按轮重叠」
    //    的筛选——旧筛选只比轮号 ⇒ 同一轮里指错行也算命中，且被预算丢弃的折也在台账里可被返。现在
    //    筛选已在 `evidenceRefForPointer` 里按「行身份 + 区间」完成，这里只保留**至多 5 条**的上限
    //    （#261127-13 真机评测：56 条指纹把答案淹了）；总数经 `evidenceCount` 告知。
    //    无 pointers ⇒ 根本没有 ref（旧版「无 pointers 取前 3 条」充数已删：那些 ref 与答案无关）。
    const pointers = Array.isArray(result?.pointers) ? result.pointers : [];
    const pointerRejections = Array.isArray(result?.pointerRejections) ? result.pointerRejections : [];
    const evidenceRefs = allRefs.slice(0, 5);
    // 7b) 「这条答案在账本上有没有落脚点」是**引擎算的**，不是模型自评（#261127-16 真机评测：场景 4 里
    //     模型答对了却一条指针都没给 ⇒ 影子当事实）。判据跟 fix-261201-03 一起改了口径：
    //     **只有至少一个指针能生成合法 ref 时才是 `false`**——即指针行身份命中了本次装入视野的行，
    //     且它的 charRange 落在该行正文内、不超 2048 字节（能在账本上逐字回验）。
    //     旧判据是「指针与切片有**轮号**交集」，等于「指错位置也算命中」——那条限制现在不存在了：
    //     `false` 的含义是「至少一个指针已被引擎按区间在原文上切出了可回验的切片」，仍**不等于**
    //     「答案内容被那段原文支持」（引擎读不懂答案）。作废的指针（行身份没命中 / 越界 / 超 2048
    //     字节）带着原因在 `pointerRejections` 里给出，别在别处把 `false` 读成「已核实」。
    const answerUnbacked = allRefs.length === 0;

    // 7) `nextStep` 是「到此为止」信号：两句都是**事实陈述**（陈述「直接用/还能做什么」），
    //    不是命令——不许写成「你必须…」。
    const uncertain = result?.uncertain === undefined ? true : result.uncertain;
    // 两句都是**事实陈述**，不是命令：引擎不校验答案内容，`uncertain` 是**模型自评**，
    // 所以这里不许写「直接用它」「这就是事实」这类替模型背书的话（copilot 复审点出来的）。
    // 两句都只**陈述事实**，不命令、不替模型背书：引擎不校验答案内容，`uncertain` 是**模型自评**；
    // 所以这里只报「自评值是什么」+「可核对的入口有哪些」，不写「直接用它」「应当去核」。
    const nextStep = uncertain
      ? "uncertain=true 是模型自评（引擎不校验答案内容）；可核对的入口："
        + "recall_read({pattern}) 在账本上检索、recall_read({evidenceRef}) 逐字回账本。"
      : "uncertain=false 是模型自评（引擎不校验答案内容）；可核对的入口："
        + "recall_read({evidenceRef}) 逐字回账本、recall_read({pattern}) 在账本上检索。";

    // 键顺序就是模型读到的顺序（#261127-13）：`answer` 紧跟 `status` 第一眼看到，
    // `evidenceRefs` / `evidenceCount` 沉底——答案不被埋在一片指纹底下。
    return JSON.stringify({
      status: "found",
      answer: result?.answer ?? "",
      // 紧贴 `answer` 之后：这是引擎对「答案有没有落脚点」的**事实陈述**，与模型自评的 `uncertain`
      // 是两个不同的问题（`uncertain` = 模型自己有多大把握；`answerUnbacked` = 账本上核不核得动）。
      answerUnbacked,
      nextStep,
      uncertain,
      pointers,
      evidenceRefs,
      evidenceCount: allRefs.length,
      // 被作废的指针（行身份没命中本次装入的行 / charRange 越界 / 超过可回验上限），逐项带原因：
      // 否则模型只知道「没证据」，不知道为什么——而「指针范围超过可回验上限」正是它下一步能改的东西。
      pointerRejections,
    });
  }

  /**
   * @param {any} request 引擎传入的工具调用：`{name, input, context, signal}`；也接受裸 input。
   * @returns {Promise<string>}
   */
  async function executeTool(request) {
    const isStructured = request !== null && typeof request === "object" && !Array.isArray(request)
      && typeof request.name === "string";
    const input = isStructured ? request.input : request;
    const context = isStructured ? request.context : undefined;
    return recallAsk(input ?? {}, context ?? {});
  }

  return {
    definitions: [RECALL_ASK_DEFINITION],
    executeTool,
  };
}

/**
 * issue #1025：`recall_ask` 的滚动读取编排（线索轮 + 证据轮）。由 `recallAsk` 在
 * `context.recallProtocol === "rolling"` 时调用。全部调用经 `recall-runner` 的单发单元
 * （线索 `recallClueOnce` / 证据 `recallOnce(protocol:"rolling")`），引擎只做结构断言与 sha256 重算。
 *
 * 终止 reason 互斥，按优先级取第一个命中（oversized_round / clue_budget_exceeded 在**发任何调用之前**判）：
 *   1. parse_failed  2. oversized_round  3. clue_budget_exceeded  4. rounds_exhausted  5. no_next_windows
 *
 * @param {{ question: string, folds: Array<{round_no:number,row_key:string,msg_seq:number,text:string}>, context: any, provider: any, recordEvidence?: (entry: any) => void }} args
 * @returns {Promise<string>}
 */
async function runRollingRecall({ question, folds, context, provider, recordEvidence }) {
  const knobs = {
    recallClueBudgetTokens: posKnob(context?.recallClueBudgetTokens, DEFAULT_ROLLING_KNOBS.recallClueBudgetTokens),
    maxClueChars: posKnob(context?.maxClueChars, DEFAULT_ROLLING_KNOBS.maxClueChars),
    recallWindowTokens: posKnob(context?.recallWindowTokens, DEFAULT_ROLLING_KNOBS.recallWindowTokens),
    maxEvidenceRounds: posKnob(context?.maxEvidenceRounds, DEFAULT_ROLLING_KNOBS.maxEvidenceRounds),
    maxWindowsPerRound: posKnob(context?.maxWindowsPerRound, DEFAULT_ROLLING_KNOBS.maxWindowsPerRound),
    maxEvidenceRefs: posKnob(context?.maxEvidenceRefs, DEFAULT_ROLLING_KNOBS.maxEvidenceRefs),
    recallTimeoutMs: Number.isSafeInteger(context?.recallTimeoutMs) && context.recallTimeoutMs > 0 ? context.recallTimeoutMs : undefined,
  };

  const start = Date.now();
  const maxCalls = 1 + knobs.maxEvidenceRounds;
  const perCallBudget = knobs.recallTimeoutMs !== undefined ? maxCalls * knobs.recallTimeoutMs : null;
  const runDeadline = Number.isFinite(context?.runDeadlineAt) ? context.runDeadlineAt : null;
  const deadlineCands = [];
  if (runDeadline !== null) deadlineCands.push(runDeadline);
  if (perCallBudget !== null) deadlineCands.push(start + perCallBudget);
  const deadline = deadlineCands.length > 0 ? Math.min(...deadlineCands) : null;
  /** 绝对 deadline 减去已用时间：每次调用现算，第二次必 < 第一次。 */
  const timeoutForCall = () => (deadline === null ? undefined : Math.max(0, deadline - Date.now()));

  const addUsage = typeof context?.addUsage === "function" ? context.addUsage : NOOP_ADD_USAGE;
  const awaitWithAbort = typeof context?.awaitWithAbort === "function" ? context.awaitWithAbort : PASS_THROUGH_AWAIT;
  const rollingDeps = (/** @type {number | undefined} */ timeoutMs) => ({
    recallProviderPort: provider,
    addUsage,
    awaitWithAbort,
    signal: context?.signal,
    timeoutMs,
  });

  // 用量：失败调用拿不到 usage ⇒ 记 null + usageIncomplete:true，不许记 0。
  const usage = { sumIn: 0, sumOut: 0, incomplete: false };
  const accUsage = (/** @type {any} */ u) => {
    if (u === undefined || u === null) { usage.incomplete = true; return; }
    if (Number.isFinite(u.input_tokens)) usage.sumIn += u.input_tokens; else usage.incomplete = true;
    if (Number.isFinite(u.output_tokens)) usage.sumOut += u.output_tokens; else usage.incomplete = true;
  };
  const usageView = () => (usage.incomplete
    ? { inputTokens: null, outputTokens: null, usageIncomplete: true }
    : { inputTokens: usage.sumIn, outputTokens: usage.sumOut, usageIncomplete: false });

  const callTimeoutBudgets = [];
  let clueCalls = 0;
  let evidenceCalls = 0;
  const elapsedMs = () => Date.now() - start;

  /**
   * 统一的滚动信封：`status` 封闭枚举 found | insufficient | timeout | invalid | unavailable；
   * `insufficient` 必带 `reason`。用量字段全部如实带出（失败 ⇒ null + usageIncomplete）。
   * @param {any} o
   * @returns {string}
   */
  const buildEnvelope = (o) => JSON.stringify({
    status: o.status,
    ...(o.reason !== undefined ? { reason: o.reason } : {}),
    answer: o.answer,
    answerUnbacked: o.answerUnbacked,
    uncertain: o.uncertain,
    nextStep: o.nextStep,
    evidenceRefs: o.evidenceRefs,
    evidenceCount: o.evidenceCount,
    pointerRejections: o.pointerRejections ?? [],
    recallCalls: clueCalls + evidenceCalls,
    clueCalls,
    evidenceCalls,
    inputTokens: o.usage.inputTokens,
    outputTokens: o.usage.outputTokens,
    elapsedMs: elapsedMs(),
    refsDropped: o.refsDropped,
    usageIncomplete: o.usage.usageIncomplete,
    callTimeoutBudgets,
  });

  const insufficient = (reason, nextStep, rejects = []) => buildEnvelope({
    status: "insufficient", reason, answer: "", answerUnbacked: true, uncertain: true,
    nextStep, evidenceRefs: [], evidenceCount: 0, pointerRejections: rejects, refsDropped: 0, usage: usageView(),
  });
  const unavailableEnv = (reason) => buildEnvelope({
    status: "unavailable", reason, answer: "", answerUnbacked: true, uncertain: true,
    nextStep: reason, evidenceRefs: [], evidenceCount: 0, pointerRejections: [], refsDropped: 0, usage: usageView(),
  });

  // ---- 切窗（纯代码，零调用）：按轮累加到接近 recallWindowTokens 封窗，一轮绝不切两半 ----
  /** @type {Map<number, Array<{round_no:number,row_key:string,msg_seq:number,text:string}>>} */
  const roundMap = new Map();
  for (const f of folds) {
    if (!roundMap.has(f.round_no)) roundMap.set(f.round_no, []);
    /** @type {any} */ (roundMap.get(f.round_no)).push(f);
  }
  const roundNos = [...roundMap.keys()].sort((a, b) => a - b);
  const roundTextOf = (/** @type {number} */ r) => roundMap.get(r).map((f) => f.text).join("\n\n---\n\n");
  // oversized_round 在切窗阶段就判（最先、且在任何调用之前）。
  const roundTokens = new Map();
  for (const r of roundNos) {
    const t = estimateTokens(roundTextOf(r));
    roundTokens.set(r, t);
    if (t > knobs.recallWindowTokens) {
      return insufficient("oversized_round",
        `区间内第 ${r} 轮正文约 ${t} token 超过单窗上限 ${knobs.recallWindowTokens} token，本工具不分片；可把该轮拆成更小轮区间或用 recall_read({round}) 直接读。`);
    }
  }
  /** @type {Array<{window_index:number, round_from:number, round_to:number, tokens:number, rounds:number[], folds:any[]}>} */
  const windows = [];
  let cur = { window_index: 0, rounds: [], folds: [], tokens: 0 };
  for (const r of roundNos) {
    const rt = roundTokens.get(r) ?? 0;
    if (cur.rounds.length > 0 && cur.tokens + rt > knobs.recallWindowTokens) {
      windows.push(cur);
      cur = { window_index: windows.length, rounds: [], folds: [], tokens: 0 };
    }
    cur.rounds.push(r);
    for (const f of roundMap.get(r)) cur.folds.push(f);
    cur.tokens += rt;
  }
  if (cur.rounds.length > 0) windows.push(cur);
  windows.forEach((w, i) => {
    w.window_index = i;
    w.round_from = w.rounds[0];
    w.round_to = w.rounds[w.rounds.length - 1];
  });

  // ---- 线索轮：恰好 1 次调用；完整 prompt 估算超预算 ⇒ maxClueChars 逐档缩；仍超 ⇒ 0 调用 ----
  const buildClueUserText = (/** @type {number} */ maxChars) => {
    let body = "";
    for (const w of windows) {
      body += `[窗 ${w.window_index} round ${w.round_from}-${w.round_to} tokens=${w.tokens}]\n`;
      for (const r of w.rounds) {
        const first = roundMap.get(r)[0]?.text ?? "";
        body += `round ${r}: ${first.split("\n")[0].slice(0, maxChars)}\n`;
      }
    }
    return `问题：\n${question}\n\n以下是每个窗的窗头与每轮首行的开头片段（不是全文）：\n${body}`;
  };
  const LADDER = [120, 80, 60, 40, 20];
  const candidates = [knobs.maxClueChars, ...LADDER.filter((v) => v < knobs.maxClueChars)];
  let clueUserText = null;
  for (const mc of candidates) {
    const ut = buildClueUserText(mc);
    const est = estimateTokens(RECALL_CLUE_SYSTEM_PROMPT) + estimateTokens(ut) + RECALL_MAX_TOKENS;
    if (est <= knobs.recallClueBudgetTokens) { clueUserText = ut; break; }
  }
  if (clueUserText === null) {
    return insufficient("clue_budget_exceeded",
      `区间过大，线索轮一次装不下（缩到 ${LADDER[LADDER.length - 1]} 字符仍超 ${knobs.recallClueBudgetTokens} token 预算）；请缩小 fromRound/toRound。`);
  }

  const readWindows = new Set();
  const pointerRejections = [];

  try {
    const clueTimeout = timeoutForCall();
    callTimeoutBudgets.push(clueTimeout ?? null);
    const clueRes = await recallClueOnce(rollingDeps(clueTimeout), { question, clueText: clueUserText });
    clueCalls += 1;
    if (clueRes.available === false) return unavailableEnv(typeof clueRes.reason === "string" ? clueRes.reason : UNAVAILABLE_REASON);
    accUsage(clueRes.usage);
    // 线索轮解析失败 ⇒ 没有任何结构可用 ⇒ parse_failed（此时证据轮尚未跑，它就是最后一轮）。
    if (clueRes.decision === null) {
      return insufficient("parse_failed",
        "线索轮回忆调用未能产出可解析的结构，引擎未采用其中任何文本（线索文本从不作为证据）；可缩小轮区间重试，或用 recall_read({pattern}) 自行检索。");
    }
    /** @type {number[]} */
    let pending = [...new Set(clueRes.decision.likelyWindows.filter((wi) => Number.isInteger(wi) && windows[wi] !== undefined))];
    if (pending.length === 0) {
      return insufficient("no_next_windows", "线索轮未给出下一步窗口（likelyWindows 为空），引擎已停止；可缩小 fromRound/toRound 或用 recall_read({pattern}) 检索。");
    }

    // ---- 证据轮：≤ maxEvidenceRounds；每轮 ≤ maxWindowsPerRound 窗的全文 ----
    let found = false;
    let foundAnswer = "";
    /** @type {any[]} */
    const verifiedRefs = []; // 累加期间不裁剪；最终返回才裁到 maxEvidenceRefs。
    let lastParseFailed = false;
    let roundsUsed = 0;

    for (let roundNo = 0; roundNo < knobs.maxEvidenceRounds; roundNo += 1) {
      if (pending.length === 0) break; // 上一轮已判无下一步（reason 由下方优先级定）
      const chosen = pending.slice(0, knobs.maxWindowsPerRound);
      /** @type {any[]} */
      const roundFolds = [];
      for (const wi of chosen) {
        for (const f of windows[wi].folds) roundFolds.push(f);
        readWindows.add(wi);
      }
      const t = timeoutForCall();
      callTimeoutBudgets.push(t ?? null);
      const res = await recallOnce(rollingDeps(t), { question, folds: roundFolds, protocol: "rolling" });
      evidenceCalls += 1;
      if (res.available === false) return unavailableEnv(typeof res.reason === "string" ? res.reason : UNAVAILABLE_REASON);
      accUsage(res.usage);
      roundsUsed += 1;
      const decision = res.decision;
      if (decision === null) { lastParseFailed = true; break; } // 严格解析失败：本轮无结构可用

      // 引擎只做结构断言：refs 必须在**本轮读到的窗原文**上重算 sha256 命中（复用 buildEvidenceForPointers 口径）。
      const { refs: kept, rejected } = buildEvidenceForPointers(decision.refs, res.linesWithBody);
      for (const rj of rejected) pointerRejections.push(rj);
      for (const k of kept) verifiedRefs.push(k);

      let sufficient = decision.sufficient === true;
      // sufficient:true 但 answer 空 ⇒ 视为 false
      if (sufficient && (typeof decision.answer !== "string" || decision.answer.length === 0)) sufficient = false;
      // sufficient:true 但 refs 空（含全部被 sha256 丢弃）⇒ 视为 false，answerUnbacked
      if (sufficient && kept.length === 0) sufficient = false;
      // refs 全被丢 ⇒ 强制 false（kept 为空即覆盖）

      if (sufficient) { found = true; foundAnswer = decision.answer; break; }

      lastParseFailed = false;
      const nextW = [...new Set(decision.nextWindows.filter((wi) => Number.isInteger(wi) && windows[wi] !== undefined))];
      if (nextW.length === 0) break; // 报 false 但没给 nextWindows ⇒ 停（reason 由优先级定）
      pending = nextW;
    }

    if (found) {
      if (recordEvidence !== undefined) for (const r of verifiedRefs) recordEvidence(r);
      verifiedRefs.sort((a, b) => b.round_no - a.round_no || a.charRange[0] - b.charRange[0] || a.msg_seq - b.msg_seq);
      const trimmed = verifiedRefs.slice(0, knobs.maxEvidenceRefs);
      const refsDropped = verifiedRefs.length - trimmed.length;
      const nextStep = "found 只表示引擎给出了答案，**不表示答案正确**；answerUnbacked=false 只表示至少一条 ref 可逐字回账本，**不表示 ref 支持该结论**；引擎不做语义校验。可核对入口：recall_read({evidenceRef}) 逐字回账本、recall_read({pattern}) 检索。"
        + (refsDropped > 0 ? ` 更早的 ref 已按排序裁掉 ${refsDropped} 条，可用 recall_read({pattern}) 自行回查。` : "");
      return buildEnvelope({
        status: "found", answer: foundAnswer, answerUnbacked: false, uncertain: false, nextStep,
        evidenceRefs: trimmed, evidenceCount: verifiedRefs.length, pointerRejections, refsDropped, usage: usageView(),
      });
    }

    // 终止 reason 互斥，按优先级：parse_failed > rounds_exhausted > no_next_windows（oversized/clue_budget 已在前面 return）。
    let reason;
    let nextStep;
    if (lastParseFailed) {
      reason = "parse_failed";
      nextStep = "最后一轮回忆调用未能产出可解析的结构，引擎未采用其中任何文本；可缩小轮区间重试，或用 recall_read({pattern}) 自行检索。";
    } else if (roundsUsed >= knobs.maxEvidenceRounds) {
      reason = "rounds_exhausted";
      nextStep = `已用满 ${roundsUsed} 轮证据读取仍未判定充分；已读窗号：${[...readWindows].sort((a, b) => a - b).join("、") || "无"}；可缩小区间重试。`;
    } else {
      reason = "no_next_windows";
      nextStep = `模型未给出下一步窗口，引擎已停止；已读窗号：${[...readWindows].sort((a, b) => a - b).join("、") || "无"}。`;
    }
    return insufficient(reason, nextStep, pointerRejections);
  } catch (error) {
    if (error && /** @type {any} */ (error).code === "recall_timeout") {
      usage.incomplete = true; // 超时那次拿不到 usage ⇒ 不许记 0
      return buildEnvelope({
        status: "timeout", reason: "recall_timeout", answer: "", answerUnbacked: true, uncertain: true,
        nextStep: "回忆端口超时（recall_timeout）：滚动 deadline 或单发超时到；已读窗号："
          + `${[...readWindows].sort((a, b) => a - b).join("、") || "无"}。可缩小轮区间或提高 recallTimeoutMs 后重试。`,
        evidenceRefs: [], evidenceCount: 0, pointerRejections, refsDropped: 0, usage: usageView(),
      });
    }
    throw error;
  }
}
