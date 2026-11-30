// @ts-check
/**
 * 抑制「策略自己塞进消息流的摘要正文」。
 *
 * 为什么需要：折叠之后，**行表是请求里唯一的历史正文**。宿主策略如果按老习惯把一份
 * 摘要 prepend 进 `messages`，摘要和行表会同时到达模型 ⇒ 同一段历史两份文本。
 *
 * 判据只认**内容**，不认形状、不认对象身份：
 *
 * - `preCompactionTextMultiset` 是 `strategy.compact()` **调用之前**抄下的
 *   「text 字符串 → 出现次数」。某个 text 块若还能从中扣掉一份，它就是折叠前已经
 *   存在的正文（保留）；扣不掉的才是本次新增的正文（剥掉）。
 * - **不按对象身份走快路**：策略可以不动数组、就地往某条已有消息的 `content` 里
 *   push 一块摘要——那条消息身份没变，快路会让它整条漏检。
 * - **按出现位置记，不按块对象引用**：策略可以把**同一个块对象**再 push 一次，
 *   按引用过滤会把原文和重复件一起删掉。位置不共享，各自独立。
 *
 * 不变量：输入非空 ⇒ 输出不许为空。若这次抑制会把消息流清空，整次抑制**回滚**
 * （返回 `aborted: true`，`messages` 是原样输入）——宁可留一份重复摘要，也不许
 * 让模型拿到一份空历史。
 */

/** @typedef {{ type?: string, text?: string }} TextBlockLike */
/** @typedef {{ content?: unknown }} MessageLike */

/**
 * @param {object} input
 * @param {MessageLike[]} input.messages 策略返回的消息流
 * @param {Map<string, number>} input.preCompactionTextMultiset 折叠前抄下的正文计数（会被就地扣减）
 * @param {(clone: object) => void} [input.registerClone] 新建的克隆件登记（调用方用它维护自己的身份集合）
 * @returns {{ messages: MessageLike[], suppressedTextBytes: number, aborted: boolean }}
 */
export function stripNewlyAddedText(input) {
  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const multiset = input?.preCompactionTextMultiset instanceof Map
    ? input.preCompactionTextMultiset
    : new Map();
  const registerClone = typeof input?.registerClone === "function"
    ? input.registerClone
    : () => {};

  let suppressedTextBytes = 0;
  /** @type {MessageLike[]} */
  const stripped = [];

  for (const message of messages) {
    const content = /** @type {any} */ (message)?.content;
    /** @type {any[]|null} */
    const blocks = typeof content === "string"
      ? [{ type: "text", text: content }]
      : (Array.isArray(content) ? content : null);
    if (blocks === null) {
      stripped.push(message);
      continue;
    }

    // 逐块判定，**按位置**记录要剥的那些（同一块对象出现两次时位置各自独立）。
    /** @type {Set<number>} */
    const newlyAddedIndexes = new Set();
    let textSeen = 0;
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      textSeen += 1;
      const remaining = multiset.get(block.text) ?? 0;
      if (remaining > 0) {
        multiset.set(block.text, remaining - 1);
        continue;
      }
      newlyAddedIndexes.add(index);
      suppressedTextBytes += Buffer.byteLength(block.text, "utf8");
    }

    if (textSeen === 0 || newlyAddedIndexes.size === 0) {
      // 没有 text 块，或全部 text 都是折叠前已有的正文（纯克隆件）⇒ 原样保留。
      stripped.push(message);
      continue;
    }

    const keptBlocks = blocks.filter((_, index) => !newlyAddedIndexes.has(index));
    if (keptBlocks.length > 0) {
      // 同一条消息里留下的块（既有 text / 工具块）要保住：`tool_use` / `tool_result`
      // 的配对不能碎，所以是「剥块」不是「丢整条」。
      const clone = { .../** @type {any} */ (message), content: keptBlocks };
      registerClone(clone);
      stripped.push(clone);
    }
    // `keptBlocks` 为空 ⇒ 这条消息整条是新增正文（典型：策略 prepend 的那条摘要）⇒ 丢掉。
  }

  // 不变量：输入非空 ⇒ 输出不许为空。
  if (messages.length > 0 && stripped.length === 0) {
    return { messages, suppressedTextBytes, aborted: true };
  }
  return { messages: stripped, suppressedTextBytes, aborted: false };
}
