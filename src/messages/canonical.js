// 规范消息模型 + openai<->canonical 转换。

import { KitError } from "../providers/errors.js";
import {
  normalizeOpenAIStopReason,
  normalizeOpenAIUsage,
} from "./openai-normalization.js";
import { parseToolArguments } from "./tool-arguments.js";

/**
 * A canonical content block.
 *
 * @typedef {(
 *   {type:"text", text:string, cache?:boolean} |
 *   {type:"image", url?:string, base64?:string, mediaType?:string, [key:string]:any} |
 *   {type:"reasoning", text:string, [key:string]:any} |
 *   {type:"tool_use", id:string, name:string, input:object, [key:string]:any} |
 *   {type:"tool_result", tool_use_id:string, content:string, is_error?:boolean, [key:string]:any} |
 *   {type:"raw", protocol:string, payload:any}
 * )} Block
 */

/**
 * @typedef {Object} CanonicalMessage
 * @property {"system"|"user"|"assistant"} role
 * @property {string|Block[]} content
 * @property {{source?:string, [key:string]:any}} [meta] Message metadata.
 *   `meta.source` is reserved by the engine (for example, `judge-control`):
 *   display projection classification and judge visibility depend on it.
 *   Host stores must preserve it unchanged and must not use it for host-owned
 *   source information.
 */

/**
 * @typedef {Object} ToolSchema
 * @property {string} name
 * @property {string} [description]
 * @property {object} inputSchema JSON Schema object accepted by the tool.
 * @property {"safe"|"unsafe"} [replay] Whether a pending invocation may be replayed after resume.
 */

/**
 * @typedef {Object} ChatResponse
 * @property {Block[]} content
 * @property {string} stopReason
 * @property {{input_tokens?:number, output_tokens?:number, cacheRead?:number, cacheWrite?:number}} [usage]
 */

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function defineStableProperty(target, key, value) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

/**
 * Copy request data with lexicographically ordered object keys. Message and
 * tool ordering remains semantic, while nested JSON becomes byte-stable across
 * equivalent input objects built in different insertion orders.
 */
function stableCopy(value) {
  if (Array.isArray(value)) return value.map(stableCopy);
  if (!isRecord(value)) return value;
  const result = {};
  for (const key of Object.keys(value).sort(compareStrings)) {
    defineStableProperty(result, key, stableCopy(value[key]));
  }
  return result;
}

function asBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function safeJson(value) {
  const serialized = JSON.stringify(stableCopy(value));
  return serialized === undefined ? String(value) : serialized;
}

function reasoningText(block) {
  if (block?.type === "reasoning" && typeof block.text === "string") {
    return block.text;
  }
  if (block?.type !== "raw" || !isRecord(block.payload)) return undefined;
  if (block.payload.kind === "reasoning" && typeof block.payload.text === "string") {
    return block.payload.text;
  }
  if (typeof block.payload.reasoning_content === "string") {
    return block.payload.reasoning_content;
  }
  return undefined;
}

function reasoningBlock(text, metadata = {}) {
  const { type: _type, text: _text, thinking: _thinking, ...rest } = metadata;
  return {
    type: "reasoning",
    text,
    ...rest,
  };
}

function dataUrlFromImage(block) {
  const source = isRecord(block?.source) ? block.source : {};
  const sourceData = source.data ?? source.base64;
  const base64 = block?.base64 ?? block?.data ?? sourceData;
  if (typeof base64 !== "string") return undefined;
  if (base64.startsWith("data:")) return base64;
  const mediaType = block?.mediaType
    ?? block?.mimeType
    ?? block?.media_type
    ?? block?.mime_type
    ?? source.media_type
    ?? source.mediaType
    ?? "image/png";
  return `data:${mediaType};base64,${base64}`;
}

function imageUrlFromCanonical(block) {
  const imageUrl = isRecord(block?.image_url) ? block.image_url : {};
  const source = isRecord(block?.source) ? block.source : {};
  return imageUrl.url
    ?? block?.url
    ?? source.url
    ?? dataUrlFromImage(block);
}

function canonicalImageToOpenAI(block) {
  const imageUrl = isRecord(block?.image_url) ? { ...block.image_url } : {};
  const providerImage = isRecord(block?.openai) ? block.openai : {};
  Object.assign(imageUrl, providerImage);
  const url = imageUrlFromCanonical(block);
  if (url !== undefined) imageUrl.url = url;
  if (block?.detail !== undefined && imageUrl.detail === undefined) {
    imageUrl.detail = block.detail;
  }
  return { type: "image_url", image_url: stableCopy(imageUrl) };
}

function openAIImageToCanonical(part) {
  const source = isRecord(part?.image_url) ? part.image_url : {};
  const { type: _type, image_url: _imageUrl, ...metadata } = part;
  const image = { type: "image", ...metadata };
  if (source.url !== undefined) image.url = source.url;
  if (source.detail !== undefined) image.detail = source.detail;
  for (const [key, value] of Object.entries(source)) {
    if (key !== "url" && key !== "detail") image[key] = value;
  }
  return image;
}

function rawPayloadBlock(block) {
  if (block?.type !== "raw") return undefined;
  if (block.protocol === "openai" && isRecord(block.payload)) {
    return block.payload;
  }
  return undefined;
}

function rawToolCall(block) {
  const payload = rawPayloadBlock(block);
  return payload?.type === "function" && isRecord(payload.function) ? payload : undefined;
}

function openAIContentPartToCanonical(part) {
  if (!isRecord(part)) {
    return { type: "raw", protocol: "openai", payload: part };
  }
  if (part.type === "text") {
    return { type: "text", text: String(part.text ?? "") };
  }
  if (part.type === "image_url" || part.type === "image") {
    return part.type === "image_url" ? openAIImageToCanonical(part) : { ...part, type: "image" };
  }
  if (part.type === "reasoning" || part.type === "thinking") {
    return reasoningBlock(String(part.text ?? part.thinking ?? ""), {
      ...part,
    });
  }
  return { type: "raw", protocol: "openai", payload: part };
}

function contentPartsToOpenAI(parts, { emptyValue = null, textSeparator = "" } = {}) {
  if (parts.length === 0) return emptyValue;
  const hasNonText = parts.some((part) => part?.type !== "text");
  if (!hasNonText) return parts.map((part) => part.text).join(textSeparator);
  return parts.slice();
}

function appendRawBlocks(target, rawBlocks) {
  if (rawBlocks.length > 0) {
    target.raw_blocks = rawBlocks.map((block) => stableCopy(block));
  }
}

function appendReasoning(target, reasoningParts) {
  if (reasoningParts.length > 0) {
    target.reasoning_content = reasoningParts.join("");
  }
}

function assistantToOpenAI(message) {
  const parts = [];
  const toolCalls = [];
  const reasoningParts = [];
  const rawBlocks = [];

  for (const block of asBlocks(message?.content)) {
    if (block?.type === "text") {
      parts.push({ type: "text", text: String(block.text ?? "") });
    } else if (block?.type === "image") {
      parts.push(canonicalImageToOpenAI(block));
    } else if (block?.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: block.providerType ?? "function",
        function: {
          name: block.name,
          arguments: safeJson(block.input ?? {}),
        },
      });
    } else if (block?.type === "reasoning"
      || (block?.type === "raw" && reasoningText(block) !== undefined)) {
      reasoningParts.push(
        block?.type === "reasoning" ? String(block.text ?? "") : reasoningText(block),
      );
    } else if (block?.type === "raw" && rawToolCall(block) !== undefined) {
      toolCalls.push(stableCopy(rawToolCall(block)));
    } else if (block?.type === "raw") {
      const payload = rawPayloadBlock(block);
      if (payload?.type === "text" || payload?.type === "image_url") {
        parts.push(payload.type === "image_url"
          ? stableCopy(payload)
          : stableCopy(payload));
      } else {
        rawBlocks.push(block);
      }
    }
  }

  const serialized = {
    role: "assistant",
    content: contentPartsToOpenAI(parts, { emptyValue: "" }),
  };
  if (toolCalls.length > 0) serialized.tool_calls = toolCalls;
  appendReasoning(serialized, reasoningParts);
  appendRawBlocks(serialized, rawBlocks);
  return serialized;
}

function systemToOpenAI(message) {
  const parts = [];
  const reasoningParts = [];
  const rawBlocks = [];
  for (const block of asBlocks(message?.content)) {
    if (block?.type === "text") parts.push({ type: "text", text: String(block.text ?? "") });
    else if (block?.type === "image") parts.push(canonicalImageToOpenAI(block));
    else if (block?.type === "reasoning"
      || (block?.type === "raw" && reasoningText(block) !== undefined)) {
      reasoningParts.push(
        block?.type === "reasoning" ? String(block.text ?? "") : reasoningText(block),
      );
    }
    else if (block?.type === "raw") rawBlocks.push(block);
  }
  const serialized = {
    role: "system",
    content: contentPartsToOpenAI(parts, { emptyValue: "", textSeparator: "\n" }),
  };
  appendReasoning(serialized, reasoningParts);
  appendRawBlocks(serialized, rawBlocks);
  return serialized;
}

function userToOpenAI(message, out) {
  const blocks = asBlocks(message?.content);
  const parts = [];
  const rawBlocks = [];
  const reasoningParts = [];
  let emitted = false;

  const flush = (force = false) => {
    if (!force && parts.length === 0 && rawBlocks.length === 0 && reasoningParts.length === 0) {
      return;
    }
    const serialized = {
      role: "user",
      content: contentPartsToOpenAI(parts, { emptyValue: "", textSeparator: "\n" }),
    };
    appendReasoning(serialized, reasoningParts);
    appendRawBlocks(serialized, rawBlocks);
    out.push(serialized);
    parts.length = 0;
    rawBlocks.length = 0;
    reasoningParts.length = 0;
    emitted = true;
  };

  for (const block of blocks) {
    if (block?.type === "text") {
      parts.push({ type: "text", text: String(block.text ?? "") });
    } else if (block?.type === "image") {
      parts.push(canonicalImageToOpenAI(block));
    } else if (block?.type === "reasoning" || (block?.type === "raw" && reasoningText(block) !== undefined)) {
      reasoningParts.push(block?.type === "reasoning" ? String(block.text ?? "") : reasoningText(block));
    } else if (block?.type === "tool_result") {
      flush();
      out.push({
        role: "tool",
        tool_call_id: block.tool_use_id,
        content: block.content,
      });
      emitted = true;
    } else if (block?.type === "raw") {
      const payload = rawPayloadBlock(block);
      if (payload?.type === "text" || payload?.type === "image_url") {
        parts.push(payload.type === "image_url"
          ? stableCopy(payload)
          : stableCopy(payload));
      } else {
        rawBlocks.push(block);
      }
    }
  }

  flush(blocks.length === 0);
  return emitted;
}

/**
 * canonical -> OpenAI chat/completions messages.
 *
 * @param {string|undefined} system
 * @param {CanonicalMessage[]} messages
 * @returns {object[]}
 */
export function canonicalToOpenAIMessages(system, messages) {
  const out = [];
  if (typeof system === "string" && system.length > 0) {
    out.push({ role: "system", content: system });
  } else if (Array.isArray(system)) {
    out.push(systemToOpenAI({ role: "system", content: system }));
  } else if (isRecord(system) && Object.hasOwn(system, "content")) {
    out.push(systemToOpenAI(system));
  }

  for (const message of messages ?? []) {
    if (message?.role === "assistant") {
      out.push(assistantToOpenAI(message));
    } else if (message?.role === "system") {
      out.push(systemToOpenAI(message));
    } else if (message?.role === "user") {
      userToOpenAI(message, out);
    }
  }

  return out;
}

/**
 * 规范 ToolSchema[] -> openai tools[].
 *
 * @param {ToolSchema[]|undefined} tools
 * @returns {object[]}
 */
export function canonicalToolsToOpenAI(tools) {
  return (tools ?? [])
    .slice()
    .sort((left, right) => compareStrings(String(left?.name ?? ""), String(right?.name ?? "")))
    .map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: stableCopy(tool.inputSchema),
    },
  }));
}

function responsePreview(response) {
  let serialized;
  try {
    serialized = JSON.stringify(response);
  } catch {
    serialized = String(response);
  }
  if (serialized === undefined) serialized = String(response);
  return serialized.length > 500 ? `${serialized.slice(0, 500)}...` : serialized;
}

/**
 * OpenAI non-stream response -> canonical ChatResponse.
 *
 * @param {object} json
 * @returns {ChatResponse}
 */
export function openAIResponseToCanonical(json) {
  if (!Array.isArray(json?.choices) || json.choices.length === 0) {
    throw new KitError(
      "server",
      `OpenAI response is missing choices: ${responsePreview(json)}`,
      { retryable: false },
    );
  }

  const choice = json.choices[0] ?? {};
  const message = choice.message;
  const legacyFunctionCall = message?.function_call;
  const hasContent = typeof message?.content === "string"
    || Array.isArray(message?.content);
  const hasToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
  const hasFunctionCall = isRecord(legacyFunctionCall);
  // reasoning/reasoning_content-only 响应不再抛错（2026-09-20 基准：glm-5.3-flash-awq 把思考
  // 放在非标准 `reasoning` 字段，maxTokens 被思考耗尽时 content 缺失，纯思考响应是合法返回）
  const hasReasoning = typeof message?.reasoning === "string"
    || typeof message?.reasoning_content === "string";
  if (!isRecord(message)) {
    throw new KitError(
      "server",
      `OpenAI choice is missing message content: ${responsePreview(json)}`,
      { retryable: false },
    );
  }
  if (!hasContent && !hasToolCalls && !hasFunctionCall && !hasReasoning) {
    throw new KitError(
      "server",
      `OpenAI choice is missing message content: ${responsePreview(json)}`,
      { retryable: true },
    );
  }
  const content = [];

  // issue #1315：**空串不算一个推理字段**。`typeof === "string"` 对 `""` 同样为真，于是
  // `reasoning_content: ""` + `reasoning: "x"` 会拿到 `[{type:"reasoning", text:""}]`——空推理块
  // 下一轮又被写回 `reasoning_content: ""`（`assistantToOpenAI` 的 `appendReasoning`），而
  // `src/providers/openai.js` 的 #1189 占位补齐只能补「缺键」、盖不住「已有空串键」——
  // 正是 #1189 实测钉死的 400 形状（带 `tools` 时 `reasoning_content: ""` 与缺键同罪）。
  // 所以判据用**非空**：空串继续往下走 `reasoning` 分支（与 #407 在流式路径上立的同一口径
  // 「an empty alias does not shadow a lower-priority field that has text」逐字同源）。
  if (typeof message.reasoning_content === "string" && message.reasoning_content !== "") {
    content.push({ type: "reasoning", text: message.reasoning_content });
  } else if (typeof message.reasoning === "string" && message.reasoning !== "") {
    // GLM 系（智坊/Zhipu 风格）把思考放在 `reasoning` 字段（非 reasoning_content）
    content.push({ type: "reasoning", text: message.reasoning });
  }
  if (typeof message.content === "string") {
    content.push({ type: "text", text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) content.push(openAIContentPartToCanonical(part));
  }

  for (const toolCall of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const rawArguments = toolCall?.function?.arguments;
    const { input, parseError } = parseToolArguments(rawArguments);
    content.push({
      type: "tool_use",
      id: toolCall?.id,
      name: toolCall?.function?.name,
      input,
      // issue #409：解析判词挂在块上（additive 可选键），执行层据它决定「不执行这个工具」。
      ...(parseError === undefined ? {} : { erix: { argumentsParseError: parseError } }),
      ...Object.fromEntries(
        Object.entries(toolCall ?? {}).filter(
          ([key]) => !["id", "type", "function"].includes(key),
        ),
      ),
      ...(toolCall?.type !== undefined && toolCall.type !== "function"
        ? { providerType: toolCall.type }
        : {}),
    });
  }

  if (hasFunctionCall) {
    const rawArguments = legacyFunctionCall.arguments;
    const { input, parseError } = parseToolArguments(rawArguments);
    content.push({
      type: "tool_use",
      id: legacyFunctionCall.id ?? "call_legacy",
      name: legacyFunctionCall.name,
      input,
      ...(parseError === undefined ? {} : { erix: { argumentsParseError: parseError } }),
    });
  }

  if (Array.isArray(message.raw_blocks)) {
    content.push(...message.raw_blocks);
  }

  const finishReason = choice.finish_reason;
  const stopReason = normalizeOpenAIStopReason(finishReason);
  const response = { content, stopReason };

  const usage = normalizeOpenAIUsage(json.usage);
  if (usage !== undefined) response.usage = usage;

  return response;
}
