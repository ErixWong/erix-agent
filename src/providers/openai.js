import {
  KitError,
  classifyFetchException,
  classifyHttpError,
  validateProviderConfig,
  upstreamErrorMessage,
} from "./errors.js";
import {
  canonicalToOpenAIMessages,
  canonicalToolsToOpenAI,
  openAIResponseToCanonical,
} from "../messages/canonical.js";
import {
  createOpenAIStreamAccumulator,
  normalizeOpenAIStopReason,
  normalizeOpenAIUsage,
} from "../messages/openai-normalization.js";
import {
  applyProviderPayloadOptions,
  observeSentReasoningParams,
  resolveProviderTimeouts,
} from "./payload.js";
import { createProviderTimeoutContext } from "./timeout.js";
import {
  createRequestInjection,
  fetchOptionsWithTransport,
  hasOwn,
  parseJson,
  timeoutError,
  truncateBody,
} from "./http-shared.js";

// issue #175：与另一侧 provider 逐字节相同的 helper 已提取到 ./http-shared.js；
// readResponseBody 两侧实现有差异（各自的读体/流式语义），按要求保留在各自文件内。
async function readResponseBody(response) {
  if (typeof response?.text === "function") {
    return response.text();
  }
  if (typeof response?.json === "function") {
    const value = await response.json();
    return JSON.stringify(value);
  }
  return "";
}

// issue #1189：thinking 模式的模型把历史里的 `reasoning_content` 当**必经回传字段**——缺字段的历史
// assistant 消息会被上游硬拒（`The reasoning_content in the thinking mode must be passed back to
// the API. (invalid_request)`）。`src/messages/canonical.js` 只在消息真有 reasoning 块时才写这个
// 字段，于是两个真实触发面都会缺：① 非 thinking 模型跑过的账本切到 thinking 模型续跑；② 宿主经
// `config.input.messages` 注入的纯文本历史（`examples/fold-default-real-e2e.mjs`）。
//
// 口径（2026-12-20 实测，直打 `~/.erix/config.json` 的 slot endpoint，model=deepseek-flash，
// 带/不带 `tools`、assistant 消息有无 `reasoning_content` 逐一探测）：

// | 探测 | HTTP |
// | --- | --- |
// | 无 `tools`，assistant 不带 `reasoning_content` | 200 |
// | 无 `tools`，assistant 带 `reasoning_content: " "` | 200 |
// | **带 `tools`**，assistant 不带 `reasoning_content` | **400** `The reasoning_content in the thinking mode must be passed back to the API` |
// | **带 `tools`**，assistant 带 `reasoning_content: ""` | **400**（同一条错） |
// | **带 `tools`**，assistant 带 `reasoning_content: " "` / `"x"` / `"思考"` | 200 |
// | 带 `tools`，**只有部分** assistant 带 `reasoning_content`（另一条缺） | 400 |
// | 带 `tools`，**所有** assistant 都带非空 `reasoning_content` | 200 |

// ⇒ 三条实测结论：
// ① **`tools` 是触发条件**——请求里有非空 `tools` 数组时，**每一条**历史 assistant 消息都必须带
//    非空 `reasoning_content`；`tools` 缺席时上游根本不看这个字段（200），不必补。
// ② **空串不行**——`reasoning_content: ""` 与「键缺席」同样 400，所以占位符必须是**非空**字符串
//    （实测 `" "` 与 `"x"`/`"思考"` 同效，取最短的单个空格，中性且不伪造思考内容）。
// ③ **所有 assistant 都要有**——漏一条（哪怕其余都在场）照样 400，所以是逐条消息补，不是挑一条补。
//
// 兜底范围收得最紧：
// - **只在 thinking 已开启的 provider 上**补（判据复用 `isReasoningProvider`，不另抄一份白名单，
//   也不看模型名）——非 thinking 路径的 wire 形状逐字不变；
// - **只在 `payload.tools` 是非空数组时**补（`tools` 是上面实测出来的触发条件）——无 `tools` 的
//   请求（摘要器那一发、纯文本续跑）一个字段都不加，wire 形状与 canonical 输出逐字一致；
// - **只在键缺席时**补（`hasOwn` 判定）——有 reasoning 的路径照旧是 canonical 拼出的文本，逐字不变；
// - **只碰 assistant 消息**，且只加这一个键：content / tool_calls / raw_blocks 原样，user / system /
//   tool 消息一个字段都不加。
const FALLBACK_REASONING_CONTENT = " ";

function appendReasoningContentFallback(messages, enabled) {
  if (enabled !== true || !Array.isArray(messages)) return;
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    if (hasOwn(message, "reasoning_content")) continue;
    message.reasoning_content = FALLBACK_REASONING_CONTENT;
  }
}

function buildPayload(req = {}, stream = false, model, defaults = {}) {
  const payload = {
    model,
    messages: canonicalToOpenAIMessages(req.system, req.messages),
  };
  if (req.tools?.length) payload.tools = canonicalToolsToOpenAI(req.tools);
  const maxTokens = req.maxTokens !== undefined
    ? req.maxTokens
    : defaults.maxTokens ?? defaults.maxOutputTokens;
  const temperature = req.temperature !== undefined ? req.temperature : defaults.temperature;
  const topP = req.topP !== undefined ? req.topP : defaults.topP;
  if (maxTokens !== undefined) payload.max_tokens = maxTokens;
  if (temperature !== undefined) payload.temperature = temperature;
  if (topP !== undefined) payload.top_p = topP;
  applyProviderPayloadOptions(payload, req, "openai", defaults);
  if (stream) {
    payload.stream = true;
    payload.stream_options = { include_usage: true };
  }
  return payload;
}

/**
 * 对**最终请求体**（已过 `applyExtraBody`）决定要不要补 `reasoning_content` 占位。
 *
 * 判据复用 `isReasoningProvider`（不另抄一份选项白名单，也不看模型名），吃的是**已解析的 payload**
 * （`req` 覆盖槽位默认之后的值，且已叠加 `applyExtraBody` 的宿主注入）叠加构造期的模型自述
 * （`model_type` / `supports_reasoning` / `thinking_format`）——与「这次请求真的开着思考吗」同源。
 *
 * 必须在 `applyExtraBody` **之后**调用（issue #1189 评审阻塞项）：`thinking` / `reasoning_effort` 不在
 * `CORE_PAYLOAD_KEYS` 里，宿主传 `extraBody: { thinking: false }` 时关闭标志只在最终请求体里可见；
 * 在它之前判定就会「显式关闭却补了占位」。
 *
 * `isReasoningProvider` 对构造期自述（`supports_reasoning: true` / `model_type: "reasoning"`）是一条
 * **无条件 OR** ⇒ 它压不过「本次请求显式关掉 thinking」，所以**先判显式关闭**（只看最终请求体，不看
 * identity）。触发条件是**三条同时成立**：显式没关 thinking **且** `isReasoningProvider` 判真 **且**
 * 这次请求带非空 `tools` 数组——2026-12-20 实测，只有带 `tools` 的上游才要求历史 assistant 回传
 * `reasoning_content`，无 `tools` 时 200。
 *
 * @param {any} payload 已应用 `extraBody` 的最终请求体（原地补键）
 * @param {Record<string, unknown>} [thinkingIdentity] 构造期自述（`model_type` / `supports_reasoning` / `thinking_format`）
 * @returns {any} 同一个 payload
 */
function applyReasoningContentFallback(payload, thinkingIdentity = {}) {
  if (payload === null || typeof payload !== "object") return payload;
  appendReasoningContentFallback(
    payload.messages,
    !isThinkingExplicitlyDisabled(payload)
      && isReasoningProvider({ ...payload, ...thinkingIdentity })
      && Array.isArray(payload.tools) && payload.tools.length > 0,
  );
  return payload;
}

function canonicalUsageToOpenAI(usage) {
  if (usage === null || typeof usage !== "object") return undefined;
  const result = {};
  if (usage.input_tokens !== undefined) result.prompt_tokens = usage.input_tokens;
  if (usage.output_tokens !== undefined) result.completion_tokens = usage.output_tokens;
  if (usage.cacheRead !== undefined) {
    result.prompt_tokens_details = { cached_tokens: usage.cacheRead };
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

/**
 * 「本次请求**显式关掉** thinking」的判据（issue #1189 评审阻塞项）。
 *
 * 只看**已解析的 payload**（`req` 覆盖槽位默认之后、`applyProviderPayloadOptions` 的 GLM `none→low`
 * 翻译之后的值——那才是真发出去的值），**不看**构造期 identity：`supports_reasoning === true` 在
 * `isReasoningProvider` 里是无条件 OR，模型自述说「我是思考模型」压不过「这次请求显式关掉」。
 *
 * 覆盖 payload 里所有合法的「关」形状：
 * - 标量开关：`thinking === false` / `reasoning === false` / `enable_thinking === false`；
 * - `reasoning_effort === "none"`（引擎自己的「不思考」口径：judge、归一化、折叠摘要那一发都用它。
 *   GLM 的 `none→low` 翻译已在 `applyProviderPayloadOptions` 里做完 ⇒ 被翻成 `low` 的 GLM 请求
 *   在这里**不**算显式关闭，与真发出去的值同口径）；
 * - 对象形态：`thinking` / `reasoning` 是对象且 `type === "disabled"`（Anthropic 口径）或
 *   `enabled === false`；
 * - chat-template 形态（vLLM / Qwen）：`chat_template_kwargs.thinking === false` 或
 *   `chat_template_kwargs.enable_thinking === false`（issue #469-① 的 `FOLD_THINKING_OFF_FIELDS`
 *   就是这三个键一起发）。
 *
 * @param {any} payload 已解析并已做 provider 翻译的请求体
 * @returns {boolean} 显式关闭 thinking 时为 true
 */
function isThinkingExplicitlyDisabled(payload) {
  if (payload === null || typeof payload !== "object") return false;
  if (payload.thinking === false || payload.reasoning === false || payload.enable_thinking === false) {
    return true;
  }
  if (payload.reasoning_effort === "none") return true;
  for (const key of ["thinking", "reasoning"]) {
    const value = payload[key];
    if (value === null || typeof value !== "object") continue;
    if (value.type === "disabled" || value.enabled === false) return true;
  }
  const template = payload.chat_template_kwargs;
  if (template !== null && typeof template === "object") {
    if (template.thinking === false || template.enable_thinking === false) return true;
  }
  return false;
}

function isReasoningProvider({
  model_type,
  supports_reasoning,
  thinking,
  reasoning,
  reasoning_effort,
  enable_thinking,
  thinking_format,
}) {
  const type = typeof model_type === "string" ? model_type.toLowerCase() : "";
  return supports_reasoning === true
    || type === "reasoning"
    || type === "reasoner"
    || (thinking !== undefined && thinking !== false)
    || (reasoning !== undefined && reasoning !== false)
    || (typeof reasoning_effort === "string" && reasoning_effort.length > 0)
    || enable_thinking === true
    || thinking_format !== undefined;
}

// issue #407：中继（one-api 系）**按模型发不同的思考字段**——2026-10-23 实测 `stream:true` 下
// `qwen3.8-flash-next` 把思考放进 `delta.reasoning`，`deepseek-flash` 放进 `delta.reasoning_content`。
// 流式累加原先只认后者 ⇒ 前者的思考在流式路径上 100% 丢失（不进累加器、不回调 onReasoningDelta、
// 也不发 reasoning_delta 事件）。别名清单**只在这里定义一次**，按优先级从高到低取第一个可用字段。
const REASONING_DELTA_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"];

/**
 * 从一个流式 delta 里取本 chunk 的思考增量（逐 chunk 语义，优先级只取一个，绝不重复累加）。
 *
 * 为什么**故意**不并入 `src/messages/canonical.js` 里那份 `reasoning_content`/`reasoning` 判定：
 * 那里是「整条 message 一次判定」（`openAIResponseToCanonical` 的 if/else fallback，语义是整条响应），
 * 这里吃的是**逐 chunk 增量**——同一个 chunk 里多个别名同时在场时必须只取优先级最高的那一个，
 * 否则同一段思考会被累加两遍、`onReasoningDelta` 与 `reasoning_delta` 也会各发两次。抽成两侧共用
 * 的 helper 要么把 chunk 语义灌进整条消息的判定、要么改掉 canonical 的既有 fallback 顺序，
 * 都不是本单（只修两条路径的不对称）该动的刀，所以 canonical 那份按原样留着。
 *
 * @param {any} delta SSE chunk 里的 `choices[0].delta`
 * @returns {string} 本 chunk 的思考增量；没有可用字段时为空串
 */
function streamReasoningText(delta) {
  for (const field of REASONING_DELTA_FIELDS) {
    const value = delta?.[field];
    // `"..."` 与 `{ content: "..." }` 两种形状都算思考增量（有的网关把 reasoning 包成对象）
    const text = typeof value === "string"
      ? value
      : (value !== null && typeof value === "object" && typeof value.content === "string"
        ? value.content
        : "");
    // 空串与不可用的值不占用优先级：继续看下一个别名，免得「在场但为空」把真正有内容的字段遮住
    if (text.length > 0) return text;
  }
  return "";
}

function eventBoundary(text) {
  const match = /\r?\n\r?\n/.exec(text);
  return match ? { index: match.index, length: match[0].length } : undefined;
}

function abortReason(signal) {
  if (signal?.reason !== undefined) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/**
 * Create an OpenAI-protocol provider.
 *
 * The parameter type below mirrors **every key the destructuring pattern
 * accepts**, because this declaration is the host-facing type surface in the
 * published package: a degenerate inferred signature silently hid all but the
 * defaulted keys and made valid host calls (endpoint / apiKey / model, the
 * model_name alias, any timeout alias) fail type checking (#213). Required
 * identity keys stay required; every alias and pass-through key stays
 * optional — defaults are applied inside the factory, not in the type.
 *
 * @param {{
 *   endpoint:string,
 *   apiKey:string,
 *   model:string,
 *   model_name?:string,
 *   fetchImpl?:typeof fetch,
 *   transport?:((options:Record<string,unknown>) => Record<string,unknown>|undefined)|object,
 *   contextWindowTokens?:number,
 *   timeoutMs?:number,
 *   timeout?:number|Record<string,unknown>,
 *   requestTimeoutMs?:number,
 *   request_timeout_ms?:number,
 *   requestTimeout?:number,
 *   firstByteTimeoutMs?:number,
 *   first_byte_timeout_ms?:number,
 *   firstByteTimeout?:number,
 *   streamIdleTimeoutMs?:number,
 *   stream_idle_timeout_ms?:number,
 *   streamIdleTimeout?:number,
 *   streamTotalTimeoutMs?:number,
 *   stream_total_timeout_ms?:number,
 *   streamTotalTimeout?:number,
 *   timeouts?:Record<string,number>,
 *   clock?:(()=>number)|object,
 *   maxTokens?:number,
 *   maxOutputTokens?:number,
 *   temperature?:number,
 *   topP?:number,
 *   thinking?:unknown,
 *   reasoning?:unknown,
 *   reasoning_effort?:string,
 *   enable_thinking?:boolean,
 *   chat_template_kwargs?:Record<string,unknown>,
 *   providerOptions?:Record<string,unknown>,
 *   frequency_penalty?:number,
 *   presence_penalty?:number,
 *   response_format?:unknown,
 *   protocol?:string,
 *   model_type?:string,
 *   supports_reasoning?:boolean,
 *   thinking_format?:unknown,
 *   defaultHeaders?:Record<string,string|number|boolean|null|undefined>,
 *   extraBody?:Record<string,unknown>,
 *   warn?:(message:string)=>void,
 * }} options provider construction options
 */
export function createOpenAIProvider({
  endpoint,
  apiKey,
  model,
  model_name,
  fetchImpl = fetch,
  transport,
  contextWindowTokens,
  timeoutMs,
  timeout,
  requestTimeoutMs,
  request_timeout_ms,
  requestTimeout: requestTimeoutOption,
  firstByteTimeoutMs,
  first_byte_timeout_ms,
  firstByteTimeout,
  streamIdleTimeoutMs,
  stream_idle_timeout_ms,
  streamIdleTimeout,
  streamTotalTimeoutMs,
  stream_total_timeout_ms,
  streamTotalTimeout,
  timeouts,
  clock,
  maxTokens,
  maxOutputTokens,
  temperature,
  topP,
  thinking,
  reasoning,
  reasoning_effort,
  enable_thinking,
  chat_template_kwargs,
  providerOptions,
  frequency_penalty,
  presence_penalty,
  response_format,
  protocol = "openai",
  model_type,
  supports_reasoning,
  thinking_format,
  defaultHeaders,
  extraBody,
  warn,
} = {}) {
  const selectedModel = model ?? model_name;
  validateProviderConfig("OpenAI", { endpoint, apiKey, model: selectedModel });
  const probeMissingStreamUsage = isReasoningProvider({
    model: selectedModel,
    model_type,
    supports_reasoning,
    thinking,
    reasoning,
    reasoning_effort,
    enable_thinking,
    thinking_format,
  });
  const providerTimeoutOptions = {
    timeout,
    timeoutMs,
    requestTimeoutMs,
    request_timeout_ms,
    requestTimeout: requestTimeoutOption,
    firstByteTimeoutMs,
    first_byte_timeout_ms,
    firstByteTimeout,
    streamIdleTimeoutMs,
    stream_idle_timeout_ms,
    streamIdleTimeout,
    streamTotalTimeoutMs,
    stream_total_timeout_ms,
    streamTotalTimeout,
    timeouts,
  };
  const providerTimeouts = resolveProviderTimeouts(providerTimeoutOptions);
  const requestTimeout = providerTimeouts.requestTimeoutMs;
  const payloadDefaults = {
    maxTokens,
    maxOutputTokens,
    temperature,
    topP,
    thinking,
    reasoning,
    reasoning_effort,
    enable_thinking,
    chat_template_kwargs,
    providerOptions,
    frequency_penalty,
    presence_penalty,
    response_format,
  };
  const base = String(endpoint).replace(/\/+$/, "");
  const url = base.endsWith("/v1")
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;
  const injection = createRequestInjection({
    engineHeaders: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    defaultHeaders,
    extraBody,
    // issue #406 M7：注入口冲突（`extraBody` 抢引擎字段）本来只打印到 console，宿主既接不住
    // 也测不到。`warn` 一路透到 `createInjectionWarner`，宿主拿到的是回调而不是日志行。
    // 不传 ⇒ `createRequestInjection` 自己的 `defaultWarn`（行为与今天逐字一致）。
    ...(warn === undefined ? {} : { warn }),
  });

  // 构造期自述（叠到最终请求体上作为 OR 增量）：只留**在场**的键，免得 `undefined` 把宿主
  // `extraBody` 注入的同名字段盖掉（`thinking_format` 也参与 `isReasoningProvider` 判定）。
  const thinkingIdentity = Object.fromEntries(
    Object.entries({ model_type, supports_reasoning, thinking_format })
      .filter(([, value]) => value !== undefined),
  );

  async function chat(req) {
    const payload = applyReasoningContentFallback(
      injection.applyExtraBody(
        buildPayload(req, false, selectedModel, payloadDefaults),
      ),
      thinkingIdentity,
    );
    // issue #785 P1 ②：把「宿主给的值」与「最终写进 body 的值」分开记一笔，随响应交给轮记录。
    const sentRequestParams = observeSentReasoningParams({
      payload,
      request: req,
      defaults: payloadDefaults,
      provider: "openai",
      extraBody,
    });

    const controller = new AbortController();
    const signal = req?.signal;
    const startedAt = Date.now();
    let timedOut = false;
    let timer;
    let removeAbortListener;
    let rejectAbort;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(timeoutError(undefined, {
          phase: "request",
          elapsedMs: Date.now() - startedAt,
        }));
      }, requestTimeout);
    });
    const abortPromise = signal
      ? new Promise((_, reject) => {
        rejectAbort = () => reject(abortReason(signal));
      })
      : undefined;
    abortPromise?.catch(() => {});
    const raceRequest = (promise) => Promise.race([
      promise,
      timeoutPromise,
      ...(abortPromise ? [abortPromise] : []),
    ]);
    const throwIfAborted = () => {
      if (!signal?.aborted) return;
      const reason = abortReason(signal);
      throw reason;
    };

    if (signal) {
      const abort = () => {
        controller.abort(signal.reason);
        rejectAbort?.();
      };
      if (signal.aborted) {
        abort();
      } else if (typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", abort, { once: true });
        if (typeof signal.removeEventListener === "function") {
          removeAbortListener = () => signal.removeEventListener("abort", abort);
        }
      }
    }

    try {
      throwIfAborted();
      const response = await raceRequest(
        fetchImpl(url, fetchOptionsWithTransport({
          method: "POST",
          headers: injection.requestHeaders(),
          body: JSON.stringify(payload),
          signal: controller.signal,
        }, transport)),
      );

      throwIfAborted();
      if (timedOut) {
        throw timeoutError(undefined, {
          phase: "request",
          elapsedMs: Date.now() - startedAt,
        });
      }
      const bodyText = String(await raceRequest(
        readResponseBody(response),
      ) ?? "");
      if (timedOut) {
        throw timeoutError(undefined, {
          phase: "request",
          elapsedMs: Date.now() - startedAt,
        });
      }

      const { parsed, value } = parseJson(bodyText);
      const status = Number(response?.status);
      if (status < 200 || status >= 300) {
        throw classifyHttpError(status, bodyText, {
          phase: "request",
          elapsedMs: Date.now() - startedAt,
        });
      }

      if (
        !parsed
        || value === null
        || typeof value !== "object"
        || Array.isArray(value)
      ) {
        throw new KitError("server", truncateBody(bodyText));
      }
      if (hasOwn(value, "error")) {
        throw new KitError("server", upstreamErrorMessage(bodyText));
      }
      if (!Array.isArray(value.choices) || value.choices.length === 0) {
        throw new KitError("server", truncateBody(bodyText));
      }

      // 咨询性字段走显式类型别名（#460 的先例）：`openAIResponseToCanonical` 的返回类型里没有
      // `sentRequestParams` 这一格，直接在它上面赋新键会新增 strict 错误（棘轮只许降不许升）。
      /** @type {Record<string, any>} */
      const canonicalResponse = openAIResponseToCanonical(value);
      if (sentRequestParams !== undefined) canonicalResponse.sentRequestParams = sentRequestParams;
      return canonicalResponse;
    } catch (err) {
      if (signal?.aborted) {
        throw classifyFetchException(abortReason(signal), { signal });
      }
      if (err instanceof KitError) throw err;
      if (timedOut) {
        throw timeoutError(err, {
          phase: "request",
          elapsedMs: Date.now() - startedAt,
        });
      }
      throw classifyFetchException(err, { signal });
    } finally {
      removeAbortListener?.();
      clearTimeout(timer);
    }
  }

  async function probeStreamUsage(req) {
    const response = await chat({ ...req, maxTokens: 1 });
    return canonicalUsageToOpenAI(response?.usage);
  }

  async function chatStream(req = {}) {
    const { signal } = req;
    const payload = applyReasoningContentFallback(
      injection.applyExtraBody(
        buildPayload(req, true, selectedModel, payloadDefaults),
      ),
      thinkingIdentity,
    );
    // issue #785 P1 ②：同 `chat()`，流式路径也要留痕（真上游那条 200 静默吞的探针走的正是流式）。
    const sentRequestParams = observeSentReasoningParams({
      payload,
      request: req,
      defaults: payloadDefaults,
      provider: "openai",
      extraBody,
    });
    const requestTimeouts = resolveProviderTimeouts({
      ...providerTimeoutOptions,
      ...req,
    });
    const context = createProviderTimeoutContext({
      timeouts: requestTimeouts,
      externalSignal: signal,
      clock: req.clock ?? clock,
    });
    let reader;
    let status;
    let streamPhase = "request";
    try {
      context.throwIfAborted();
      const response = await context.race(fetchImpl(url, fetchOptionsWithTransport({
        method: "POST",
        headers: injection.requestHeaders(),
        body: JSON.stringify(payload),
        signal: context.controller.signal,
      }, transport)), [{ phase: "request", duration: requestTimeouts.requestTimeoutMs }]);

      context.throwIfAborted();
      status = Number(response?.status);
      if (status < 200 || status >= 300) {
        const bodyText = String(await context.race(
          readResponseBody(response),
          [{ phase: "request", duration: requestTimeouts.requestTimeoutMs }],
        ) ?? "");
        context.throwIfAborted();
        throw classifyHttpError(status, bodyText, {
          phase: "request",
          elapsedMs: context.elapsedMs(),
        });
      }

      if (typeof response?.body?.getReader !== "function") {
        const bodyText = String(await context.race(
          readResponseBody(response),
          [{ phase: "request", duration: requestTimeouts.requestTimeoutMs }],
        ) ?? "");
        context.throwIfAborted();
        const { parsed, value } = parseJson(bodyText);
        if (parsed && value && typeof value === "object" && hasOwn(value, "error")) {
          throw new KitError("server", upstreamErrorMessage(bodyText));
        }
        throw new KitError("server", truncateBody(bodyText));
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let rawBody = "";
      let text = "";
      let reasoning = "";
      let finishReason;
      let lastUsage;
      let sawData = false;
      let streamDone = false;
      const streamAccumulator = createOpenAIStreamAccumulator();
      let firstByteSeen = false;
      context.beginStream();
      streamPhase = "firstByte";

      const emitEvent = (event) => {
        req.onEvent?.(event);
      };

      const processEvent = (eventText) => {
        const dataLines = eventText
          .split("\n")
          .map((line) => line.endsWith("\r") ? line.slice(0, -1) : line)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ +/, ""));
        if (dataLines.length === 0) return;

        sawData = true;
        const data = dataLines.join("\n");
        if (data === "[DONE]") {
          streamDone = true;
          return;
        }

        const { parsed, value } = parseJson(data);
        if (
          !parsed
          || value === null
          || typeof value !== "object"
          || Array.isArray(value)
        ) {
          throw new KitError("server", truncateBody(data));
        }
        if (hasOwn(value, "error")) {
          throw new KitError("server", upstreamErrorMessage(data));
        }

        if (value.usage != null) lastUsage = value.usage;
        const choice = Array.isArray(value.choices) ? value.choices[0] : undefined;
        if (!choice || typeof choice !== "object") return;

        if (choice.finish_reason != null) finishReason = choice.finish_reason;
        const delta = choice.delta;
        if (!delta || typeof delta !== "object") return;

        if (typeof delta.content === "string") {
          text += delta.content;
          req.onDelta?.(delta.content);
          emitEvent({ type: "delta", delta: delta.content });
        }

        // issue #407：思考字段按 REASONING_DELTA_FIELDS 的优先级取一个（同一 chunk 不重复累加）。
        const reasoningDelta = streamReasoningText(delta);
        if (reasoningDelta.length > 0) {
          reasoning += reasoningDelta;
          req.onReasoningDelta?.(reasoningDelta);
          emitEvent({ type: "reasoning_delta", delta: reasoningDelta });
        }

        if (delta.function_call && typeof delta.function_call === "object") {
          const fragment = streamAccumulator.addFunctionCallDelta(delta.function_call);
          if (fragment) {
            req.onToolCall?.(fragment);
            emitEvent({ type: "tool_call", ...fragment });
          }
        }

        if (!Array.isArray(delta.tool_calls)) return;
        for (const toolCall of delta.tool_calls) {
          const fragment = streamAccumulator.addToolCallDelta(toolCall);
          if (fragment) {
            req.onToolCall?.(fragment);
            emitEvent({ type: "tool_call", ...fragment });
          }
        }
      };

      const processBuffer = () => {
        let boundary = eventBoundary(buffer);
        while (boundary) {
          const eventText = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          processEvent(eventText);
          if (streamDone) return;
          boundary = eventBoundary(buffer);
        }
      };

      while (!streamDone) {
        streamPhase = firstByteSeen ? "streamIdle" : "firstByte";
        const entries = [{
          phase: streamPhase,
          duration: firstByteSeen
            ? requestTimeouts.streamIdleTimeoutMs
            : requestTimeouts.firstByteTimeoutMs,
        }];
        const totalRemaining = requestTimeouts.streamTotalTimeoutMs === undefined
          ? undefined
          : requestTimeouts.streamTotalTimeoutMs - context.streamElapsedMs();
        if (totalRemaining !== undefined) {
          entries.push({ phase: "streamTotal", duration: Math.max(0, totalRemaining) });
        }
        const result = await context.race(reader.read(), entries);
        if (result.done) break;
        if (result.value && result.value.byteLength > 0) firstByteSeen = true;
        const chunk = decoder.decode(result.value, { stream: true });
        rawBody += chunk;
        buffer += chunk;
        processBuffer();
      }

      if (!streamDone) {
        const tail = decoder.decode();
        rawBody += tail;
        buffer += tail;
        processBuffer();
        if (!streamDone && buffer.length > 0) {
          processEvent(buffer);
          buffer = "";
        }
      }

      if (!sawData && rawBody.length > 0) {
        const { parsed, value } = parseJson(rawBody);
        if (parsed && value && typeof value === "object" && hasOwn(value, "error")) {
          throw new KitError("server", upstreamErrorMessage(rawBody));
        }
        throw new KitError("server", truncateBody(rawBody));
      }

      if (lastUsage == null && (
        probeMissingStreamUsage
        || reasoning.length > 0
        || isReasoningProvider({ ...req, model: selectedModel })
      )) {
        // issue #1317：这一发探测是**锦上添花**（补一个本来就没有的 usage），不是请求的一部分。
        // 以前它 `await` 在「组装并返回 canonical response」**之前**且没有兜底：探测一发 400/500/
        // 超时会把**已经收到的整段流内容**一起抹掉（调用方拿到的是报错，不是正文）。
        // 现在的口径：探测失败就**不补 usage**，正文照旧返回。例外只有一种——外部中止
        // （宿主 abort）必须照旧抛，否则取消会被吃成一次「正常结束」。
        try {
          lastUsage = await probeStreamUsage(req);
        } catch {
          if (context.didExternalAbort()) throw context.externalError();
          lastUsage = undefined;
        }
      }

      const content = [];
      if (reasoning.length > 0) content.push({ type: "reasoning", text: reasoning });
      if (text.length > 0) content.push({ type: "text", text });
      content.push(...streamAccumulator.getToolUseBlocks());

      /** @type {Record<string, any>} */
      const chatResponse = {
        content,
        stopReason: normalizeOpenAIStopReason(finishReason),
      };
      if (sentRequestParams !== undefined) chatResponse.sentRequestParams = sentRequestParams;
      const usage = normalizeOpenAIUsage(lastUsage);
      if (usage !== undefined) {
        chatResponse.usage = usage;
        req.onUsage?.(lastUsage);
        emitEvent({ type: "usage", usage: lastUsage });
      }
      return chatResponse;
    } catch (err) {
      if (context.didExternalAbort()) throw context.externalError();
      if (context.didTimeout()) throw context.timeoutError();
      if (err instanceof KitError) throw err;
      throw classifyFetchException(err, {
        phase: streamPhase,
        elapsedMs: context.elapsedMs(),
        signal,
        ...(status === undefined ? {} : { status }),
      });
    } finally {
      if (reader) reader.releaseLock();
      context.dispose();
    }
  }

  return {
    protocol,
    model: selectedModel,
    chat,
    chatStream,
    ...(model_type === undefined ? {} : { model_type }),
    ...(supports_reasoning === undefined ? {} : { supports_reasoning }),
    ...(thinking_format === undefined ? {} : { thinking_format }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    // issue #1192 评审：`buildPayload` 还会用 `defaults.maxTokens`（`req.maxTokens ?? defaults.maxTokens ??
    // defaults.maxOutputTokens`），只配它时此前宿主拿不到这一格 ⇒ `effectiveMaxTokens` 推不出真实
    // 上限。纯加法暴露，不影响既有键。
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}
