// @ts-check
// issue #896 §3-C（PR #969 复审①）：让**模型**能发起的回忆检索工具 `recall_ask`。
// 协议现状（#261202-16 翻缺省）：**缺省是子代理子循环**（grep 主路 + slice 兜底，多轮），
// 旧「单发指针」路径只有宿主显式 `context.recallProtocol === "pointers"` 才走。下面几段
// 历史注释里说「单发」的地方说的都是那条旧路径（它逐字不变，仍是 opt-in 行为）。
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

import { recallOnce, buildEvidenceForPointers, runRecallSubagent } from "../loop/recall-runner.js";
import { collectRoundMessagesInRange } from "./recall.js";
import { createScene } from "./scene.js";

/** 端口缺失时的统一不可用话术（含「不可用」「未提供」，与 recall-runner 同口径）。 */
const UNAVAILABLE_REASON = "recallProvider 未提供：回忆能力不可用（不是降级到主 provider）";

/** @param {any} v @returns {boolean} */
function isPositiveInt(v) {
  return Number.isSafeInteger(v) && v >= 1;
}

/**
 * issue #261202-08：subagent + grep 子循环的三个宿主旋钮缺省。
 * 只有省略才退这里；`null` / `"4096"` / `0` 都是给错，装配期由 `validateContextRecallKnobs` 拦并点名键名。
 */
const DEFAULT_SUBAGENT_KNOBS = {
  recallSubagentMaxToolCalls: 6,
  recallSubagentBudgetTokens: 32000,
  recallSliceTokens: 15000,
  // recallTimeoutMs 无缺省（省略 ⇒ 每次子调用不带超时，由 provider 决定）。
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
  // issue #1162：描述瘦身——只留「何时用 / 参数 / 返回」。被删掉的实现细节（指针格式、
  // `pointerRejections` / `answerUnbacked` 口径、`charRange` ≤ 2048 字节上限、用量字段等）逐条落在
  // `docs/host-consumer-contract.md` / `_cn.md` 里（EN/CN 同步）。
  description:
    "低优先级/最后手段：若工具面上有 recall_read，仅当它多次换 pattern 仍无法定位时再用本工具。"
    + "它会启动回忆子代理读全文，较慢且有工具调用/预算上限，可能返回 insufficient / budget_exhausted；"
    + "不要作为首选回忆入口。"
    + "when-to-use：需要「回忆」某段已折叠历史里写过什么时调用。引擎把指定轮区间的**账本原文**交给一个"
    + "回忆子代理，它自己多轮 grep/slice 找证据，只回答案与可回验证据（推理不回主上下文）。"
    + "question 是要回忆的问题；fromRound / toRound 是轮区间（含端点，轮号 1 起）。"
    + "返回 status：found（答案 + evidenceRefs）/ insufficient（没找到或预算用尽，带 reason）"
    + "/ timeout / invalid（入参非法）/ unavailable（回忆端口未提供，不降级）。"
    + "evidenceRefs[] 可拿去 recall_read({evidenceRef}) 逐字回验；found 与 answerUnbacked:false "
    + "都不等于答案已被核实。",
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
 * @returns {{ id: string, summary: string, definitions: object[], executeTool: (firstArg: any, positionalInput?: any, positionalContext?: any) => Promise<string> }}
 */
export function createRecallAskTool(options = /** @type {any} */ ({})) {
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
    // issue #1205：`recall_read` 在不在工具面上决定退路文案——缺席 / 未知 ⇒ 一个字也不提
    // （与 TTL 折叠占位符 #1205 同一证据门）。`recallTools` 由 orchestrator 每轮随声明集注入（见 baseToolContext），
    // 工具面上没有 `recall_read` 时提到它 = 指一条不存在的路。
    const recallReadAvailable = Array.isArray(context?.recallTools) && context.recallTools.includes("recall_read");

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
      // issue #1156 评审阻塞①：unit 边界透传给子代理的 grep——`text` 是 `join("")` 的合成串，
      // 不带边界就会跨块命中（相邻块之间会合成原文里根本不存在的串）。
      unitRanges: s.unitRanges,
    }));

    // 3b) issue #261202-08：subagent + grep 子循环（grep 主路 / slice 兜底）现在是**缺省**；
    //     只有宿主在工具上下文里显式传 `recallProtocol: "pointers"` 才回旧一次性路径（逐字不变）。
    //     为什么翻（#261202-16）：旧一次性路径把整段归档一次性塞进单次调用——实测在 337k 归档上直接
    //     `context_window_exceeded`（253,953 input），大归档上必然爆窗；而「要求宿主主动传 subagent 才走
    //     新路径」= opt-in，会让更好的新路径（实测 7/10 vs 3/10）在生产里不可达。故翻成缺省 subagent，
    //     显式 pointers 才是旧路径。模型改不了这个（不在 inputSchema）。
    if (context?.recallProtocol !== "pointers") {
      return await runRecallSubagentEnvelope({ question, folds, context, provider, recordEvidence, recallReadAvailable });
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
    // issue #1205：`recall_read` 不在工具面 ⇒ 退路文案一个字也不提它（缺席/未知 ⇒ 不提，与
    // TTL 占位符同一门）；两句仍是纯事实陈述（陈述「自评值是什么」），不含「你必须…」也不替模型背书。
    const nextStep = !recallReadAvailable
      ? (uncertain
          ? "uncertain=true 是模型自评（引擎不校验答案内容）。"
          : "uncertain=false 是模型自评（引擎不校验答案内容）。")
      : uncertain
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

  // issue #1093（M1）：分发骨架已收进 `createScene`（见下方 return）——本工厂不再各写 executeTool 适配器。

  return createScene({
    id: "recall_ask",
    summary: "对已折叠轮区间发起回忆子代理检索",
    tools: [{ ...RECALL_ASK_DEFINITION, execute: (input, context) => recallAsk(input, context) }],
  });
}

/**
 * issue #261202-08：`recall_ask` 的 subagent + grep 子循环信封。由 `recallAsk` 在
 * `context.recallProtocol !== "pointers"` 时调用（即缺省；只有显式 `pointers` 才不走子循环）；
 * 检索 / 预算 / 累加器 / refs 验签全在 `runRecallSubagent`
 * （`recall-runner.js`），本函数只做三件事：① 从 context 取三个旋钮（只有省略才退默认）；
 * ② 把结果对象组装成信封 JSON；③ found 时把验过的 ref 经 `recordEvidence` 落账。正文不回主上下文。
 * @param {{ question: string, folds: Array<{round_no:number,row_key:string,msg_seq:number,text:string,unitRanges?:Array<[number,number]>}>, context: any, provider: any, recordEvidence?: (entry: any) => void, recallReadAvailable?: boolean }} args
 * @returns {Promise<string>}
 */
async function runRecallSubagentEnvelope({ question, folds, context, provider, recordEvidence, recallReadAvailable }) {
  const knobs = {
    maxToolCalls: posKnob(context?.recallSubagentMaxToolCalls, DEFAULT_SUBAGENT_KNOBS.recallSubagentMaxToolCalls),
    budgetTokens: posKnob(context?.recallSubagentBudgetTokens, DEFAULT_SUBAGENT_KNOBS.recallSubagentBudgetTokens),
    sliceTokens: posKnob(context?.recallSliceTokens, DEFAULT_SUBAGENT_KNOBS.recallSliceTokens),
    // issue #1311：grep 的正则跑在 worker 里，超时预算可配——只有 context 显式给正数才覆盖
    // 缺省（pattern-matcher 的 2000ms）；不给则 `undefined` 由下游取缺省（与上面三个旋钮不同，
    // 这里不预先填默认值，避免两处写同一个数字）。超时 ⇒ grep 回 `→ timeout`，不混进 no_match。
    patternTimeoutMs: Number.isFinite(context?.recallPatternTimeoutMs) && context.recallPatternTimeoutMs > 0
      ? Math.floor(context.recallPatternTimeoutMs)
      : undefined,
    // 261202-13：实验开关——**只给 slice、不给 grep**，用来测「顺序读全部」这条路本身
    // 能不能答语义题（此前从未被测过：grep 在噪声里永不 no_match，兜底 slice 永不触发）。
    // 实测 3/10、比 subagent+grep 贵 ~40 倍（30万+ token vs ~7k），**不接进产品缺省**；
    // 保留它只是为了给「穷尽读也答不好、且贵得离谱」留可复现证据。仅 context 显式传 true 才生效。
    scanOnly: context?.recallScanOnly === true,
    // issue #1205：`recall_read` 在不在工具面 ⇒ 透传给 `runRecallSubagent` 选 `nextStep` 退路文案；
    // 只有显式 `=== true` 才提，缺省 / 非真值（未知）按缺席处理 ⇒ 不提。
    recallReadAvailable: recallReadAvailable === true,
  };
  const deps = {
    recallProviderPort: provider,
    addUsage: typeof context?.addUsage === "function" ? context.addUsage : NOOP_ADD_USAGE,
    awaitWithAbort: typeof context?.awaitWithAbort === "function" ? context.awaitWithAbort : PASS_THROUGH_AWAIT,
    signal: context?.signal,
    timeoutMs: Number.isFinite(context?.recallTimeoutMs) ? context.recallTimeoutMs : undefined,
  };
  const res = await runRecallSubagent(deps, { question, folds, knobs });
  if (res.available === false) {
    return buildSubEnvelope({
      status: "unavailable", reason: res.reason, answer: "", answerUnbacked: true, uncertain: true,
      nextStep: res.reason, verifiedRefs: [], pointerRejections: [], refsDropped: 0,
      grepCalls: 0, sliceCalls: 0, recallCalls: 0, inputTokens: null, outputTokens: null,
      usageIncomplete: true, accTruncated: false, elapsedMs: 0,
    });
  }
  if (res.status === "found" && recordEvidence !== undefined) {
    for (const r of res.verifiedRefs) recordEvidence(r);
  }
  return buildSubEnvelope(res);
}

/**
 * subagent 信封序列化。字段顺序固定；`evidenceRefs` 是对外契约名（内部叫 `verifiedRefs`）。
 * `status` 封闭枚举 found | insufficient | timeout | invalid | unavailable；insufficient 必带 reason。
 * 用量全如实带出：失败调用拿不到 usage ⇒ inputTokens/outputTokens = null + usageIncomplete:true。
 * @param {any} o
 * @returns {string}
 */
function buildSubEnvelope(o) {
  return JSON.stringify({
    status: o.status,
    ...(o.reason !== undefined ? { reason: o.reason } : {}),
    answer: o.answer,
    answerUnbacked: o.answerUnbacked,
    uncertain: o.uncertain,
    nextStep: o.nextStep,
    evidenceRefs: o.verifiedRefs,
    evidenceCount: (o.verifiedRefs ?? []).length,
    pointerRejections: o.pointerRejections ?? [],
    recallCalls: o.recallCalls ?? ((o.grepCalls ?? 0) + (o.sliceCalls ?? 0)),
    grepCalls: o.grepCalls ?? 0,
    sliceCalls: o.sliceCalls ?? 0,
    inputTokens: o.inputTokens,
    outputTokens: o.outputTokens,
    elapsedMs: o.elapsedMs,
    refsDropped: o.refsDropped ?? 0,
    usageIncomplete: o.usageIncomplete,
    accTruncated: o.accTruncated ?? false,
  });
}
