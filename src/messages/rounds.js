/**
 * @typedef {import("./canonical.js").CanonicalMessage} CanonicalMessage
 * @typedef {{messages: CanonicalMessage[]}} MessageRound
 */

import { KitError } from "../providers/errors.js";

function blocksFor(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content;
}

function toolUses(message) {
  return blocksFor(message).filter((block) => block?.type === "tool_use");
}

function toolResults(message) {
  return blocksFor(message).filter((block) => block?.type === "tool_result");
}

function isRealUser(message) {
  if (message?.role !== "user") return false;
  const blocks = blocksFor(message);
  return typeof message.content === "string"
    || blocks.length === 0
    || blocks.some((block) => block?.type !== "tool_result");
}

function messageError(index, detail) {
  return new KitError(
    "invalid_messages",
    `Invalid message at index ${index}: ${detail}`,
  );
}

/**
 * 块级角色合法性（issue #1309：抽成**共享判据**）。“配对已确认、循环要整条跳过”的消息
 * 也必须过它——否则那条消息里的非法块（典型：配对的 user 里混进的 `tool_use`）能过
 * 校验、到下游被静默丢弃。报错位置由调用方传入（被跳过的消息用它在 `messages` 里的真实下标）。
 *
 * @param {CanonicalMessage | undefined} message
 * @param {number} index 报错位置（与调用方的位置语义一致）
 * @returns {void}
 */
function assertBlockRoles(message, index) {
  const role = message?.role;
  for (const block of blocksFor(message)) {
    if (block?.type === "tool_use" && role !== "assistant") {
      throw messageError(index, "tool_use is only legal in assistant messages");
    }
    if (block?.type === "tool_result" && role !== "user") {
      throw messageError(index, "tool_result is only legal in user messages");
    }
  }
}

/**
 * Validate canonical message roles and adjacent tool-call/result pairs.
 *
 * @param {CanonicalMessage[]} messages
 * @param {{allowPendingToolUse?:boolean}} [options]
 * @returns {void}
 */
export function validateMessages(messages, { allowPendingToolUse = false } = {}) {
  if (!Array.isArray(messages)) {
    throw new KitError("invalid_messages", "Messages must be an array");
  }

  let seenConversationMessage = false;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const role = message?.role;
    if (!["system", "user", "assistant"].includes(role)) {
      throw messageError(index, `unsupported role "${String(role)}"`);
    }
    if (typeof message.content !== "string" && !Array.isArray(message.content)) {
      throw messageError(index, "content must be a string or block array");
    }
    if (role === "system" && seenConversationMessage) {
      throw messageError(index, "system messages must precede user and assistant messages");
    }
    if (role !== "system") seenConversationMessage = true;

    assertBlockRoles(message, index);

    const uses = message?.role === "assistant" ? toolUses(message) : [];

    if (uses.length > 0) {
      const ids = uses.map((block) => block.id);
      if (ids.some((id) => typeof id !== "string" || id.length === 0)) {
        throw messageError(index, "assistant tool_use ids must be non-empty strings");
      }
      if (ids.length !== new Set(ids).size) {
        throw messageError(index, "assistant tool_use ids must be unique within a message");
      }

      const next = messages[index + 1];
      const results = toolResults(next);
      if (next?.role !== "user" || results.length === 0) {
        if (allowPendingToolUse && index === messages.length - 1 && next === undefined) {
          continue;
        }
        throw messageError(
          index,
          "assistant tool_use has no immediately following user tool_result",
        );
      }

      const expected = new Map();
      for (const block of uses) {
        expected.set(block.id, (expected.get(block.id) ?? 0) + 1);
      }
      const actual = new Map();
      for (const block of results) {
        actual.set(block.tool_use_id, (actual.get(block.tool_use_id) ?? 0) + 1);
      }

      if (expected.size !== actual.size) {
        throw messageError(index + 1, "tool_result ids do not match assistant tool_use ids");
      }
      for (const [id, count] of expected) {
        if (actual.get(id) !== count) {
          throw messageError(index + 1, "tool_result ids do not match assistant tool_use ids");
        }
      }

      // issue #1309：配对核对通过后，以前这里直接 `index += 1` 跳过那条 user 消息 ⇒ 它的**块级
      // 角色校验一次都没跑**：配对的 user 里混进 `tool_use` 也能过校验，到下游才被静默丢弃。
      // 跳过之前先按它**自己的位置**（`index + 1`，与上面 tool_result 配对错误的报位同格）跑
      // 同一套判据（`assertBlockRoles`，不另造第二套）。既有配对文案与位置语义逐字不动。
      assertBlockRoles(next, index + 1);

      index += 1;
      continue;
    }

    if (message?.role === "user" && toolResults(message).length > 0) {
      throw messageError(index, "user tool_result has no matching assistant tool_use");
    }
  }
}

/**
 * 尾部悬空 `tool_use`（issue #393）：末条消息是 assistant 且带 `tool_use` 块时返回这些块，否则空数组。
 *
 * 判据与上面 `validateMessages` 的配对规则**同源**，这里不另立一套：`allowPendingToolUse` 容忍的
 * 唯一形状就是「末条 assistant 的 `tool_use` 之后没有 user `tool_result`」
 * （`index === messages.length - 1 && next === undefined`）。于是「在这条 assistant 之后还能不能插
 * 一条 user 消息」的判据就是本函数返回空数组 —— 引擎要往尾部注入任何 user 消息（`meta.source:
 * "judge-control"` 的控制文本等）之前都必须先问它，否则**本库自己的校验器**会在任何请求发出之前以
 * `invalid_messages`（`assistant tool_use has no immediately following user tool_result`）拒掉
 * 整份历史（2026-10-22 实测更正归因：**零 HTTP**，不是 provider 拒；规矩按两协议里最严的那一档立）。
 *
 * 只看末条：`validateMessages` 在中间位置从不接受悬空 `tool_use`，所以「末条以外」没有这种形状。
 *
 * @param {CanonicalMessage[]} messages
 * @returns {object[]} 末条 assistant 消息里的 `tool_use` 块（可能为空数组）
 */
export function pendingTrailingToolUses(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const last = list[list.length - 1];
  if (last?.role !== "assistant") return [];
  return toolUses(last);
}

/**
 * 从一段「已经停在轮边界上」的消息数组里，按引擎的轮规则**还原**出轮组。
 *
 * 这是 `groupIntoRounds` 轮构造循环的**唯一真相来源**（issue #896 C1）：assistant 带 `tool_use`
 * ⇒ 与紧跟的那条消息合成一轮；否则单条一轮。`groupIntoRounds` 拿它处理 head 之后的部分；
 * `recall_read` 拿它把 `foldedPayload`（整轮被删后按序拼接、**从轮边界开始**）还原成轮。
 *
 * 与 `groupIntoRounds` 的区别：这里**不做 head / firstRealUser 判定**——调用方保证输入从轮边界
 * 开始（`foldedPayload` 由 `selectFoldedRounds` 选**整轮**后 flatMap 而来，天然满足）。
 *
 * @param {CanonicalMessage[]} messages
 * @returns {MessageRound[]}
 */
export function reconstructRoundsFromBoundary(messages) {
  const input = Array.isArray(messages) ? messages : [];
  /** @type {MessageRound[]} */
  const rounds = [];
  for (let index = 0; index < input.length;) {
    const message = input[index];
    const uses = message?.role === "assistant" ? toolUses(message) : [];
    if (uses.length > 0) {
      rounds.push({ messages: input.slice(index, index + 2) });
      index += 2;
      continue;
    }
    rounds.push({ messages: [message] });
    index += 1;
  }
  return rounds;
}

/**
 * Group canonical messages into indivisible conversation rounds.
 *
 * @param {CanonicalMessage[]} messages
 * @returns {{head: CanonicalMessage[], rounds: MessageRound[]}}
 */
export function groupIntoRounds(messages) {
  const input = Array.isArray(messages) ? messages : [];
  validateMessages(input);

  const firstRealUser = input.findIndex(isRealUser);
  if (firstRealUser < 0) {
    return { head: input.slice(), rounds: [] };
  }

  const head = input.slice(0, firstRealUser + 1);
  const rounds = reconstructRoundsFromBoundary(input.slice(firstRealUser + 1));

  return { head, rounds };
}
