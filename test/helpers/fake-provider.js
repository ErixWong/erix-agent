function copyRequest(request) {
  return {
    ...request,
    messages: Array.isArray(request?.messages)
      ? request.messages.map((message) => ({
          ...message,
          content: Array.isArray(message?.content)
            ? message.content.map((block) => ({ ...block }))
            : message?.content,
        }))
      : request?.messages,
  };
}

function expandScript(script) {
  const expanded = [];
  for (const step of script) {
    const times = step && Number.isInteger(step.times) ? step.times : 1;
    const response = step && Object.prototype.hasOwnProperty.call(step, "times")
      ? { ...step }
      : step;
    if (response && typeof response === "object") delete response.times;
    for (let index = 0; index < times; index += 1) {
      expanded.push(response);
    }
  }
  return expanded;
}

/**
 * @param {Array<object>} script
 * @returns {{
 *   protocol:"fake",
 *   model:"fake-model",
 *   requests: object[],
 *   calls: object[],
 *   chat: (request:object) => Promise<object>,
 *   chatStream: (request:object) => Promise<object>
 * }}
 */
export function createFakeProvider(script = []) {
  const steps = expandScript(script);
  const requests = [];
  let index = 0;

  const provider = {
    protocol: "fake",
    model: "fake-model",
    requests,
    calls: requests,
    received: requests,

    async chat(request) {
      requests.push(copyRequest(request));
      if (index >= steps.length) {
        throw new Error("Fake provider script exhausted");
      }

      const step = steps[index];
      index += 1;
      if (step && Object.prototype.hasOwnProperty.call(step, "throw")) {
        throw step.throw;
      }
      return {
        content: step?.content ?? [],
        stopReason: step?.stopReason ?? "end_turn",
        ...(step?.usage === undefined ? {} : { usage: step.usage }),
      };
    },

    async chatStream(request) {
      return this.chat(request);
    },
  };
  return provider;
}

export class FakeProvider {
  constructor(script = []) {
    Object.assign(this, createFakeProvider(script));
  }
}

/** 摘要器（`createProviderSummarizer` 的默认 system）。 */
const SUMMARIZER_SYSTEM = "你是对话历史压缩器。只输出摘要正文，不要调用工具，不要寒暄。";

/**
 * issue #1174 夹具：拆轮摘要器（`compactionSummarizer`）与主对话走**同一条** provider 通道。
 *
 * 预算紧到触发 `splitRoundForBudget` 时，摘要请求也会调 `chat`，于是它把 fake 脚本里的下一步
 * （脚本是按位置一一对应主对话的）吃掉 ⇒ 主对话再也拿不到自己的响应，最后报
 * `Fake provider script exhausted`。这里给摘要请求一条固定回复、**不消耗脚本**（也不记进
 * `provider.requests`：那本来就是主对话的请求日志），脚本仍只对应主对话。
 *
 * @param {{ chat: Function, chatStream?: Function, requests: object[] }} provider
 * @param {string} [text] 摘要器回复正文
 * @returns {object}
 */
export function withSummarizerReply(provider, text = "## 行动\n拆轮摘要：早期轮已折叠。") {
  return {
    ...provider,
    requests: provider.requests,
    received: provider.requests,
    calls: provider.requests,
    async chat(request) {
      if (request?.system === SUMMARIZER_SYSTEM) {
        return { content: [{ type: "text", text }], stopReason: "end_turn" };
      }
      return provider.chat(request);
    },
    async chatStream(request) {
      if (request?.system === SUMMARIZER_SYSTEM) {
        return { content: [{ type: "text", text }], stopReason: "end_turn" };
      }
      return provider.chat(request);
    },
  };
}

export default createFakeProvider;
