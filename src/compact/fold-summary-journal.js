// @ts-check
// issue #326（wo-C）：**实际喂给模型的折叠摘要 = 账本里的一条事实，且复用不重算**。
//
// 为什么存在：`fold-llm` 的摘要在 `compactBeforeRound` 里现算现用——它进了当次真实请求（模型看见了），
// 却**不进任何一条 transcript 记录**：轮记录只写 `messages.slice(roundStart)`，而 `roundStart` 取的是
// 折叠**之后**的 `messages.length`（`orchestrator.js` 圈顶），摘要消息永远落在 `roundStart` 之前。
// 探针实测（`scripts/probe-361021-wo-c-compaction-facts.mjs`，基线 `a3689a2`）：run1 摘要 2 次、
// journal 0 条；resume 又调 3 次并拿到**另一份**摘要（V2/V3）。每轮现算同时毁掉 cache 命中与可解释性。
//
// 本模块只做两件事，**不改任何折叠/降级生成策略**：
//   1. `foldSummaryFingerprint` —— 给「这次折叠喂给摘要器的输入」一个稳定身份（被折叠负载 + 轮区间），
//      于是「同一个折叠结果」在进程内与跨进程都可判定，复用有据可依；
//   2. `createFoldSummaryLedger` —— 引擎侧的复用账本：`remember` 记账、`lookup` 命中即复用、
//      `seedFromRecord` 在 resume 时把**已入账那份**灌回账本（这就是「不再重算」的实现点）。
//
// 指纹口径与 `src/store/transcript-dedup.js#payloadFingerprint` 同源（规范化 JSON：对象排序键、数组保序、
// `undefined`/函数丢弃、非有限数记 `null`），但这里是**引擎侧的复用键**，不是 store 的幂等判据——
// 两者判据不同（那个排除 `round`/`ts`，这个必须包含轮区间），故各自独立，不得互相「复用」掉语义。

import { createHash } from "node:crypto";

// issue #565：`toolCalls` 与 `text` 里的清单节**同源**——解析器与形状上界都从 #564 的实现里复用，
// 不在这里另写一份（另写一份 = 两处逻辑各自腐烂，判据「逐条一致」就只能靠运气）。
// `FOLD_SUMMARY_MARKER` 同样从那边取：`title` 要剥掉的正是**引擎自己写进去的**那个 marker，
// 用常量而不是字面量 ⇒ marker 换代时这里跟着换代，不会留下一份过时的拷贝。
import {
  FOLD_SUMMARY_MARKER,
  MAX_TOOL_INVENTORY_CHARS,
  MAX_TOOL_INVENTORY_ENTRIES,
  parseInventorySection,
} from "./fold-statistical.js";

/** 摘要器输入里参与复用键的字段（顺序即语义，写在这里便于文档引用）。 */
export const FOLD_SUMMARY_KEY_FIELDS = Object.freeze(["messages", "roundRange", "recoveryHint"]);

/** 轮记录上承载折叠摘要事实的字段名（不新增 record kind、不新增消息标记字段）。 */
export const FOLD_SUMMARY_RECORD_FIELD = "foldedSummary";

/** 轮记录上承载 TTL 降级事实的字段名（同上）。 */
export const TTL_DEGRADATION_RECORD_FIELD = "ttlDegradations";

/**
 * P8（#1285）**已定**：折叠 provenance（`foldedSummary` / `ttlDegradations`）**留在轮记录上**，
 * 不迁 `events` 通道。这一格是那个决定的**代码化落点**：它是唯一声明这两条事实住在哪的常量，
 * 读侧一律经它定位（见 `readFoldProvenance`），将来真要迁 events 就改这里 + 改钉它的红用例。
 *
 * 为什么留而不迁（与 P6「折叠事实先落 folds/station」同向）：
 *   · `events` 通道（`RUN_STATE_EVENT_KIND`）是 **run-state 变更流**（board/todo/semantic/quota/
 *     governance/折叠通道诊断），与折叠 provenance 是两个正交的词表；把折叠 provenance 塞进去
 *     会把两套语义掺成一锅。
 *   · `foldedSummary` 已在 **folds 通道**有镜像（`folds.rows[].foldedSummary`，可查），轮记录那一份是
 *     resume 取源（`resume-fold-trim#pickCoveringFoldSummary`），按轮区间键控；搬到 events 不带来
 *     额外可查性，反而打断 resume 的 provenance 身份（复用指纹）。
 *   · `ttlDegradations` 条目**已自带 `origin`**（provenance 已分类），且是逐轮的 TTL 事实，不是
 *     append-only 事件流。
 * 于是 P8 的「events 加 kind」被**有理由地否掉**（不是两头都不做）。
 */
export const FOLD_PROVENANCE_STORAGE = Object.freeze({
  foldedSummary: "roundRecord",
  ttlDegradations: "roundRecord",
});

/**
 * 从一条轮记录上读出折叠 provenance 两条事实（P8：它们就住在轮记录上）。
 *
 * 读侧**唯一入口**：无论 resume 取源（foldedSummary 及其 `foldedRoundRange`）还是 TTL 降级，
 * 都经这里拿，将来换归处只改一处。缺字段返回 `undefined`（无事实不造默认值）。
 *
 * 当前共用它的读侧消费者：`resume-fold-trim.js#pickCoveringFoldSummary`、
 * `orchestrator.js`（账本水位线）、`resume-manager.js`（引擎事实行守卫）、以及本文件内的
 * `readFoldSummaryFact`（`createFoldSummaryLedger.seedFromRecord` 经它取）——均不再直读
 * `record.foldedSummary` / `record[FOLD_SUMMARY_RECORD_FIELD]`。
 * 行为用例（`test/compact/fold-provenance-p8-1285.test.js`）给四个消费者各钉了一条**取值结果**的
 * 能红用例：读错键或改读别的字段会当场变红。**它证明不了读取路径仍走这个唯一入口**——把某处改回
 * 直读同一个字段，断言照样通过 ⇒「都经这里读」是**约定**，换归处时得人工同步这四个消费者。
 * #1285 第三轮起**不再用正则扫源码做闸**：零依赖没有真解析器，赋值/别名/解构/注释里的括号总能绕过，
 * 而闸只该管可机械判定的事实——即 `FOLD_PROVENANCE_STORAGE` 常量（归处决定的**声明式清单**，由同一
 * 测试钉住，不跑运行时路由——路由靠的是这个唯一入口）与 events kind 里不出现折叠 provenance 反向词。
 *
 * @param {any} record 一条轮记录
 * @returns {{ foldedSummary: any, ttlDegradations: any }}
 */
export function readFoldProvenance(record) {
  if (record === null || typeof record !== "object") {
    return { foldedSummary: undefined, ttlDegradations: undefined };
  }
  return {
    foldedSummary: record[FOLD_SUMMARY_RECORD_FIELD],
    ttlDegradations: record[TTL_DEGRADATION_RECORD_FIELD],
  };
}


/**
 * `foldedSummary` 事实行里承载**实际插入上下文的那一串字节**的子键名（issue #738 第一步）。
 *
 * 与同一条事实行上另外两格的分工（三格是三个不同的东西，不能互相「复用」）：
 *   · `.text` —— 折叠后**那条被并进了摘要的消息**的全部 text 块投影（`#326` 的形状），
 *     里面**还混着仍在 head 的原任务正文**；语义一字未改。
 *   · `.summary` —— 摘要器的**原始返回值**（`orchestrator.js` 的 `lastFoldSummaryOutcome.summary`），
 *     既没有恢复提示、也没有尺寸夹断产物、也没有机械保真节；语义一字未改。
 *   · `.fedSummaryText`（本键）—— **写侧确实掌握**「这一串就是本次折叠插进上下文的那一块」时
 *     才写的**逐字副本**（`fold-llm` 那一档就是 `compactedSummary`）。没有精确保存值 ⇒ **不写这一格**
 *     （本仓的「无事实不写键」口径），绝不拿 `.text` / `.summary` 凑一份。
 *
 * 为什么必须新开一格，而不是把读侧优先级反转成「优先 `.text`」：`.text` 是**整条消息**的投影，
 * 优先它只会让「仍在 head 的任务正文」更容易被**再喂一遍**，并不兑现「续跑回填的字节 == 崩溃前
 * 模型看到的字节」（现验见 issue #738 决策评论与 `decision-D2`）。
 */
export const FOLDED_SUMMARY_FED_TEXT_KEY = "fedSummaryText";

/**
 * 摘要块在**插入那一刻**所在的下标（issue #738 第二步，评审必修）。
 *
 * 这不是猜的，是三条插入路径共用的写法——它们都把摘要块放在**被重建的那条消息的 `content` 首位**：
 *   · `fold-llm.js:118`（新建 system 消息）、`:129`（改写已有 system）、`:145`（改写真实 user 消息，
 *     `content: [{ type: "text", text: summary }, ...originalContent]`）；
 *   · `fold-statistical.js:1133` / `:1142` / `:1167`，块由 `mergedFoldSummaryContent`（`:1116-1119`）
 *     产出，形状是 `[{ type: "text", text: mergedSummary }, ...保留下来的原块]`；
 *   · `（已退役的机械兜底模块）:137,142,149,160` 的 `prependFoldSummary`（引擎兜底那一发）同样放首位。
 * ⇒ 保留下来的 head 正文块与摘要块**在同一条新消息里**，只是排在它后面。所以「候选在某一条新消息的
 * 某一个块里逐字出现」根本不排除命中了那个正文块 —— 那正是评审用探针坐实的误认。
 */
export const FOLD_SUMMARY_BLOCK_SLOT = 0;

/** 一条消息的 `content` 块数组（字符串正文归一成一个 text 块，与 `#326` 那套读法同口径）。 */
function blocksOfMessage(message) {
  if (typeof message?.content === "string") return [{ type: "text", text: message.content }];
  return Array.isArray(message?.content) ? message.content : [];
}

/** 全部与候选**逐字**同文的 text 块（按 `content` 原序）。 */
function sameTextBlocks(content, candidate) {
  return content.filter((block) => block?.type === "text" && block.text === candidate);
}

/**
 * 把「摘要到底是**哪一块**」的**对象身份**，在折叠层定稿、**安全层动手之前**钉住（issue #738 第二步）。
 *
 * 为什么必须单独有这一步：逐字承诺只能在**定稿后**的 `messages` 上证，而到那时候「哪一块是摘要块」
 * 已经可能被后面的层搅浑——安全层把摘要截成 `SUMMARY\n[已修剪]`，而同一条消息里保留的正文块恰好还是
 * `SUMMARY`（评审的探针现场）。按**文字**去搜「哪个块等于候选」就会把那个正文块认成摘要块。
 * 所以身份要在搅浑**之前**钉，之后只认这个对象，不再认文字命中。
 *
 * 钉得住的三条硬条件（任一不成立 ⇒ `undefined` ⇒ 调用方**不写这一格**）：
 *   ① 消息对象不在 `preCompactionMessages` 里（本次折叠新造的，`#326` 的口径）；
 *   ② 与候选逐字同文的那一块正落在 `content[FOLD_SUMMARY_BLOCK_SLOT]`（上面那个插入约定的下标）；
 *   ③ **唯一**：这条消息里没有第二块与候选同文，且全部新消息里只有这一条命中 —— 两块同文就
 *      当场不可判（宁可不钉，也不猜）。
 *
 * @param {object} [input]
 * @param {unknown} [input.candidate] 策略自称「交给模型的那一份」（`foldSummary.text` 等）
 * @param {any[]} [input.messages] 折叠层定稿、**安全层之前**的那份消息列表
 * @param {Set<object>} [input.preCompactionMessages] 压缩前就在的消息对象（按身份）
 * @returns {{message: object, blockIndex: number, block: object}|undefined} 钉住的摘要块坐标
 */
export function pinFedSummaryBlock(input = {}) {
  const candidate = input.candidate;
  if (typeof candidate !== "string" || candidate.trim() === "") return undefined;
  const before = input.preCompactionMessages instanceof Set
    ? input.preCompactionMessages
    : new Set();
  let pin;
  for (const message of Array.isArray(input.messages) ? input.messages : []) {
    if (message === null || typeof message !== "object" || before.has(message)) continue;
    const content = blocksOfMessage(message);
    const hits = sameTextBlocks(content, candidate);
    if (hits.length === 0) continue;
    // 同一条消息里有两块与候选同文 ⇒「哪一块是摘要块」当场不可判；命中不在插入约定那个下标上
    // （= 命中的是保留下来的正文块）⇒ 同样不敢认。
    if (hits.length !== 1) return undefined;
    if (content.indexOf(hits[0]) !== FOLD_SUMMARY_BLOCK_SLOT) return undefined;
    if (pin !== undefined) return undefined;   // 两条新消息都命中 ⇒ 一样不可判
    pin = { message, blockIndex: FOLD_SUMMARY_BLOCK_SLOT, block: hits[0] };
  }
  return pin;
}

/**
 * `foldedSummary.fedSummaryText` 的**写侧自证**（issue #738 第二步）：**只认钉住的那一块**。
 *
 * 判据从第一步的「候选在某条新消息的**某一个** text 块里逐字出现」（评审坐实它会误认）换成两档
 * **身份**，都在定稿那份 `messages` 上现查：
 *   **① 块对象身份** —— `pin.block` 这个**对象本身**还在定稿的某条消息里（没被重建过），而它的
 *      `text` 已在钉住时与候选逐字对上、这里再核一遍；
 *   **② 消息身份 + 下标** —— `pin.message` 这个**对象本身**还在定稿列表里，且它
 *      `content[pin.blockIndex]` 仍是与候选逐字相同的 text 块（层只重建块、没重建消息时兜这一层）；
 *   **③ 两档都证不过 ⇒ `undefined`** ⇒ 调用方**不写这一格**，读侧回到今天的兼容路径。典型碎法：
 *      安全层 `safeTruncateMessages` 起手就 `cloneState(messages)`（`src/loop/budget.js:179-180`，
 *      `cloneState` 就是 `structuredClone`）⇒ 消息与块**全是新对象**，身份带不到定稿；就地改写
 *      文本同理碎。
 *
 * ⇒ 评审那个反例（摘要块被改写成 `"SUMMARY\n[已修剪]"`，同一条新消息里另有一块仍是 `"SUMMARY"`）
 *   在两档下都证不过：那个同文正文块从来不是钉住的块对象。
 * ⇒ 禁止拿候选去定稿消息里做**文字搜索**——那正是被推翻的写法；也禁止退回估算回填。
 *
 * @param {object} [input]
 * @param {unknown} [input.candidate] 策略自称「交给模型的那一份」（`foldSummary.text` / `foldedSummaryText`）
 * @param {any[]} [input.messages] **定稿后**的消息列表（接下来要被喂出去/落档的那份）
 * @param {{message: object, blockIndex: number, block: object}|undefined} [input.pin]
 *   `pinFedSummaryBlock` 在安全层之前钉住的那一块；没钉住 ⇒ 直接证不过
 * @returns {string|undefined} 证得过 ⇒ 原样返回候选串；证不过 ⇒ `undefined`（调用方**不写这一格**）
 */
export function pickFedSummaryTextBlock(input = {}) {
  const candidate = input.candidate;
  if (typeof candidate !== "string" || candidate.trim() === "") return undefined;
  const pin = input.pin;
  if (pin === null || typeof pin !== "object") return undefined;
  const pinnedBlock = pin.block;
  if (pinnedBlock === null || typeof pinnedBlock !== "object") return undefined;
  // 钉住之后再被就地改写过文本 ⇒ 逐字承诺当场碎（不必再看它在不在消息里）。
  if (pinnedBlock.text !== candidate) return undefined;
  for (const message of Array.isArray(input.messages) ? input.messages : []) {
    const content = blocksOfMessage(message);
    // ① 同一个**块对象**还在 ⇒ 它没被重建，文本刚核过。
    if (content.includes(pinnedBlock)) return candidate;
    // ② 同一个**消息对象**还在，且那个下标上的块仍是与候选逐字相同的 text 块。
    if (message === pin.message) {
      const atSlot = content[pin.blockIndex];
      if (atSlot?.type === "text" && atSlot.text === candidate) return candidate;
    }
  }
  return undefined;
}

/**
 * 轮记录上承载**折叠替代物投影**的字段名（issue #470-A）。
 *
 * 与 `foldedSummary` 的分工：那条是**引擎事实行**（`messages: []`，只在「首次喂出去」时记一次）；
 * `foldedFacts` 挂在**发生折叠的那一轮的轮记录**上，宿主与 judge 读轮记录就能看见「被折掉的早期
 * 历史长什么样」，不必再去翻事实行、或为一个占位字面量自建 `hasSummary`（erix-station #390）。
 * 它是纯加法：`record.summary`（本轮自身摘要）的语义一字未动。
 */
export const FOLDED_FACTS_RECORD_FIELD = "foldedFacts";

/**
 * `foldedFacts` 里承载**本折自己那一份**的子键名（issue #566）。
 *
 * 与父键的分工（这是本单的全部要点）：
 *   · `foldedFacts.text` —— **截至本折的累计替代物**（今天宿主横幅/契约读的就是它），语义**一字未改**；
 *   · `foldedFacts.increment` —— **本折自己删掉的那一段**的替代物（合并前那一份），append-only。
 *
 * 为什么必须另开键而不是改 `text`：连续 N 折之后 `text` 是 N 份累计快照，第 k 折的增量只能靠
 * diff 相邻两份快照还原；其中任意一份被 `FOLDED_FACTS_MAX_BYTES` 前缀夹断，那个增量就**永久不可还原**。
 * 增量单独成键之后，每一折都有一条不可变、可独立读取的记录（`from`/`to`/`rounds`/`text`/`title`）。
 *
 * 三条边界：① 只进账本，不进模型上下文（不参与请求组装、不占上下文预算）；
 * ② resume 的取源不变（`pickCoveringFoldSummary` 仍读 `foldedSummary` 事实行 / `foldedFacts.text`，
 * 见 `resume-fold-trim.js`）；③ 每折增量自己的字节上界 = `FOLDED_FACTS_MAX_BYTES`。
 */
export const FOLDED_FACTS_INCREMENT_KEY = "increment";

/**
 * 替代物投影的字节上界（issue #470-B，#897 放宽）。
 * 机械文本本身有界（逐字引用与反向信号两层各自带字数上界），这里再夹一刀，
 * 防 #460 那条 O(n) 在摘要面复发（与 #335 重复存储同族）。
 *
 * issue #897 放宽理由：description 是 500 token 的段落（中文 ≈1,000 字节、英文 ≈1,500 字节），
 * 与正文共用 2048 会让正文频繁被夹断；翻倍后正文仍拿得到 ~2,500 字节。
 * ⚠ 代价：每折记录上限翻倍（100 折的 run 从 ~200KB 到 ~400KB），
 * 这是 #460 那条 O(n) 护栏的**有意放宽**，不是忘了它。
 */
export const FOLDED_FACTS_MAX_BYTES = 4096;

/** @param {any} value @param {WeakSet<object>} seen @returns {string} */
function canonicalJson(value, seen) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "number") return Number.isFinite(value) ? String(value) : "null";
  if (type === "boolean") return value ? "true" : "false";
  if (type === "string") return JSON.stringify(value);
  if (type === "bigint") return `${value.toString()}n`;
  if (type === "undefined" || type === "function" || type === "symbol") return "null";
  if (typeof value !== "object") return "null";
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalJson(item, seen));
    seen.delete(value);
    return `[${items.join(",")}]`;
  }
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`);
  seen.delete(value);
  return `{${entries.join(",")}}`;
}

/** 稳定指纹（`sha256:<24 hex>`），口径见文件头注释。 */
export function stableFingerprint(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(value, new WeakSet()), "utf8").digest("hex").slice(0, 24)}`;
}

/**
 * 折叠摘要的复用键：由**喂给摘要器的输入**决定，不由轮号决定。
 *
 * @param {{ messages?: unknown, roundRange?: unknown, recoveryHint?: unknown, priorSummary?: unknown }} [input]
 * @returns {string}
 */
export function foldSummaryFingerprint(input = {}) {
  return stableFingerprint({
    messages: input?.messages ?? [],
    roundRange: input?.roundRange ?? null,
    recoveryHint: input?.recoveryHint ?? null,
    // issue #469（裁决 A 实施条件 4）：续写基底必须进键。否则 resume 第一折若命中 #326
    // 播进来的账本，**播进去的基底会被无声忽略**——A 的效果在最需要它的那一次折叠上归零。
    // 代价是既有账本（用旧键算的）在升级后首次跑会 miss 一次，重算一份摘要。
    priorSummary: typeof input?.priorSummary === "string" && input.priorSummary !== ""
      ? input.priorSummary
      : null,
  });
}

/**
 * 折叠的**契约身份**（issue #567）：`foldId` 与 run 内单调的 `seq`。
 *
 * 为什么 `foldId` 就是 `foldSummaryFingerprint` 的返回值（同一个字符串），不是再哈希一层：
 *   · 宿主去重的键与引擎复用账本的键**必须是同一个身份**。两个名字、两次哈希 = 两处口径，
 *     迟早会漂（`#469` 往指纹输入里加续写基底时就会漂一次，而宿主那边不会有任何门禁报警）；
 *   · 语义也刚好对上：指纹回答的正是「这是**哪一次**折叠（同一次折叠的输入）」——
 *     重放同一次折叠得到同一个字符串，宿主据此幂等去重，不再靠时刻 / 自己从 0 数的局部计数器。
 *   · 它**不是**幂等存储（工单风险节）：宿主仍要自己保证「同 `foldId` 只落一条」；
 *     且它的稳定性边界是**同一个引擎版本**——指纹的规范化口径换代（如 #469）时旧值不再可复现。
 *
 * `seq` 由引擎给（不让宿主从 0 数）：run 作用域、严格递增、**同一个 `foldId` 重投保持首次那个号**
 * （「同一折叠投递两次 ⇒ foldId / seq 都相同」是工单判据）。于是宿主可以「`foldId` 去重 + `seq` 排序」。
 *
 * @returns {{
 *   allocate: (foldId: unknown) => number|undefined,
 *   seed: (facts: unknown[]) => number,
 *   record: (key: string, seq: number) => void,
 *   seqOf: (foldId: string) => number|undefined,
 *   lastSeq: () => number,
 *   size: () => number,
 * }}
 */
export function createFoldIdentityAllocator() {
  /** @type {Map<string, number>} */
  const seqByFoldId = new Map();
  let lastSeq = 0;
  /**
   * 给一次折叠分配（或取回）它的 `seq`。非字符串 / 空串 ⇒ `undefined`（不占号、不改状态）——
   * 这个模块的既有纪律是「没事实就不写键」，而 `undefined` 正是调用方「不写该键」的信号。
   * @param {unknown} foldId
   * @returns {number|undefined}
   */
  const allocate = (foldId) => {
    if (typeof foldId !== "string" || foldId === "") return undefined;
    const known = seqByFoldId.get(foldId);
    if (known !== undefined) return known;
    lastSeq += 1;
    seqByFoldId.set(foldId, lastSeq);
    return lastSeq;
  };
  /**
   * resume 时按**账本顺序**（旧 → 新）把已入账的 `seq` 灌回来：
   *   · 账本里有 `seq` ⇒ 原样恢复（重放同一次折叠拿回同一个号，宿主去重不会被 resume 打穿）；
   *   · 账本里没有 `seq`（#567 之前写的记录）⇒ 按账本顺序补号（它本来就只可能是「更早的折」）；
   * 两种都让 `lastSeq` 抬到已见最大值 ⇒ 本次 run 的新折叠严格接在后面。
   * @param {unknown[]} facts
   * @returns {number} 灌入的条数
   */
  const seed = (facts) => {
    const list = Array.isArray(facts) ? facts : [];
    let seeded = 0;
    for (const fact of list) {
      if (fact === null || typeof fact !== "object") continue;
      const foldId = /** @type {any} */ (fact).foldId;
      if (typeof foldId !== "string" || foldId === "") continue;
      if (seqByFoldId.has(foldId)) continue;
      const recorded = /** @type {any} */ (fact).seq;
      const seq = Number.isSafeInteger(recorded) && recorded > 0 ? recorded : lastSeq + 1;
      lastSeq = Math.max(lastSeq, seq);
      seqByFoldId.set(foldId, seq);
      seeded += 1;
    }
    return seeded;
  };
  /**
   * 直接登记一个 `key → seq`（并把 `lastSeq` 抬到已见最大值）。
   *
   * 为什么需要它（issue #971 ③）：`allocate` 只会「接在自己的 `lastSeq` 之后」发号，
   * 而「无 `foldId` 的折叠」要发的号是「已存行的最大 `seq` + 1」——那个最大值可能来自
   * 盘上/轮记录里**没有 `foldId`** 的行，`allocate` 与 `seed` 都看不见它。于是必须有一个
   * 口子把「已经发出去的号」如实记回分配器：`seqByFoldId` 记下身份、`lastSeq` 抬到位，
   * 下一次才不会再发同一个号、也不会有 `foldId` 的折叠与它撞车。键可以是 `foldId`，也可以
   * 是内容身份（`foldIdentityKey`）——分配器只认「一个稳定字符串 → 一个号」。
   * @param {string} key 稳定身份（`foldId` 或内容哈希）
   * @param {number} seq 已发放的号（正安全整数）
   * @returns {void}
   */
  const record = (key, seq) => {
    if (typeof key !== "string" || key === "") return;
    if (!Number.isSafeInteger(seq) || seq <= 0) return;
    seqByFoldId.set(key, seq);
    lastSeq = Math.max(lastSeq, seq);
  };
  return {
    allocate,
    seed,
    record,
    seqOf: (foldId) => seqByFoldId.get(foldId),
    lastSeq: () => lastSeq,
    size: () => seqByFoldId.size,
  };
}

/**
 * 从一条 transcript 记录里读出已入账的折叠摘要事实（无则 undefined）。
 * @param {any} record
 * @returns {{ text: string, fingerprint: string, strategy?: string }|undefined}
 */
export function readFoldSummaryFact(record) {
  // P8（#1285）：折叠 provenance 经唯一入口 `readFoldProvenance` 取，不直读 `record[FOLD_SUMMARY_RECORD_FIELD]`。
  // `createFoldSummaryLedger.seedFromRecord` 经本函数读 ⇒ 收口这里就同时收口了 seedFromRecord。
  const fact = readFoldProvenance(record).foldedSummary;
  if (fact === null || typeof fact !== "object") return undefined;
  if (typeof fact.fingerprint !== "string" || fact.fingerprint === "") return undefined;
  // ⚠ 复用读的是 `summary`（引擎摘要器原文，即策略内部拿到的那份），不是 `text`（那份已经过了
  // enforce-size 与机械保真节）——把 `text` 当成摘要器返回值会**二次**追加保真节，折叠输出会
  // 一轮比一轮长。`text` 是给宿主/审计读的，`summary` 是给引擎复用读的。
  const reusable = typeof fact.summary === "string" && fact.summary !== ""
    ? fact.summary
    : typeof fact.text === "string" && fact.text !== ""
      ? fact.text
      : undefined;
  if (reusable === undefined) return undefined;
  return typeof fact.strategy === "string"
    ? { text: reusable, fingerprint: fact.fingerprint, strategy: fact.strategy }
    : { text: reusable, fingerprint: fact.fingerprint };
}

/**
 * 引擎侧的折叠摘要账本：键 = `foldSummaryFingerprint`，值 = 已喂出去的那份摘要正文。
 *
 * - `remember`：本次真的调了摘要器 ⇒ 记账（后续同指纹直接复用）。
 * - `lookup`：命中即复用（**不再调摘要器**）。
 * - `seedFromRecord` / `seedFromRecords`：resume 时把已入账的事实灌回来 ⇒ 「恢复不得重算」。
 *
 * @returns {{
 *   lookup: (fingerprint:string) => string|undefined,
 *   remember: (fingerprint:string, text:string) => void,
 *   journaled: (fingerprint:string) => boolean,
 *   markJournaled: (fingerprint:string) => void,
 *   seedFromRecord: (record:any) => boolean,
 *   seedFromRecords: (records:any[]) => number,
 *   size: () => number,
 *   fingerprints: () => string[]
 * }}
 */
export function createFoldSummaryLedger() {
  /** @type {Map<string, string>} */
  const summaries = new Map();
  /** @type {Set<string>} */
  const journaled = new Set();
  const remember = (fingerprint, text) => {
    if (typeof fingerprint !== "string" || fingerprint === "") return;
    if (typeof text !== "string" || text === "") return;
    summaries.set(fingerprint, text);
  };
  const seedFromRecord = (record) => {
    const fact = readFoldSummaryFact(record);
    if (fact === undefined) return false;
    // 已入账 ⇒ 两件事同时成立：这份摘要**可复用**（不再调摘要器），且**已落账**（不得再记一行）。
    journaled.add(fact.fingerprint);
    if (summaries.has(fact.fingerprint)) return false;
    summaries.set(fact.fingerprint, fact.text);
    return true;
  };
  return {
    lookup: (fingerprint) => summaries.get(fingerprint),
    remember,
    journaled: (fingerprint) => journaled.has(fingerprint),
    markJournaled: (fingerprint) => {
      if (typeof fingerprint === "string" && fingerprint !== "") journaled.add(fingerprint);
    },
    seedFromRecord,
    seedFromRecords: (records) => {
      const list = Array.isArray(records) ? records : [];
      let seeded = 0;
      for (const record of list) {
        if (seedFromRecord(record)) seeded += 1;
      }
      return seeded;
    },
    size: () => summaries.size,
    fingerprints: () => [...summaries.keys()],
  };
}

const foldedFactsEncoder = new TextEncoder();

/** 夹断标记：`text` 被前缀夹断时追加在尾部（既有形状，语义一字未动）。 */
const FOLDED_FACTS_TRUNCATION_MARKER = "\n[替代物已按字节上限夹断]";

/** `text` 在预算里至少保留的字节数（= 夹断标记 + 1）：「被夹断」这件事必须永远写得下。 */
const MIN_FACTS_TEXT_BYTES = foldedFactsEncoder.encode(FOLDED_FACTS_TRUNCATION_MARKER).length + 1;

/**
 * 按字节预算**前缀夹断**一段正文（口径与 `buildFoldedFacts` 原来那段内联实现逐字相同，issue #566 抽出来
 * 只为让「累计体」与「本折增量」共用同一把尺子：两处各写一份的话，夹断行为迟早各自腐烂）。
 *
 * 返回的 `text` 已经是**最终形态**（被夹断时尾部带 `FOLDED_FACTS_TRUNCATION_MARKER`）；
 * `bytesBefore` 只在真的夹断时给出（= 原始字节数），调用方据此写 `truncated`/`bytesBefore` 两个键。
 *
 * @param {string} raw
 * @param {number} budget 字节预算
 * @returns {{ text: string, truncated: boolean, bytesBefore: number }}
 */
export function clampFactsText(raw, budget) {
  const bytesBefore = foldedFactsEncoder.encode(raw).length;
  if (bytesBefore <= budget) return { text: raw, truncated: false, bytesBefore };
  // 二分找「前缀 + 夹断标记」还能装下的最长前缀（口径同 fold-llm 的整体截断）。
  const characters = Array.from(raw);
  let low = 0;
  let high = characters.length;
  let best = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = `${characters.slice(0, middle).join("")}${FOLDED_FACTS_TRUNCATION_MARKER}`;
    if (foldedFactsEncoder.encode(candidate).length <= budget) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return {
    text: best === "" ? FOLDED_FACTS_TRUNCATION_MARKER.trim() : best,
    truncated: true,
    bytesBefore,
  };
}

/**
 * `title` 的字符上界（issue #565）。
 *
 * 为什么是**字符**而不是字节：它是给宿主渲染一行索引用的展示字段，字符数才是「一行放得下」的口径。
 * 它没有自己的字节预算 —— `title` 只在**模型给了**才写（issue #1174：首行派生已删，模型没给就不写
 * `title` 键），字节不参与 `text` 的预算，所以这里不需要第二个旋钮。
 */
export const FOLDED_FACTS_TITLE_MAX_CHARS = 60;

/**
 * `origin` 的闭集（issue #565）：这段文本**是谁写的**。
 *
 * 与既有的 `source` **正交**，两者不是一件事：
 *   · `source` 说的是「文本来自**策略**还是**摘要器**」（`statistical` / `strategy` / `llm`）；
 *   · `origin` 说的是「**写者**是机械、语义还是宿主」（`mechanical` / `semantic` / `host`）。
 * 例：`fold-llm` 摘要器失败降级时 `source: "statistical"`、`origin: "mechanical"`——文本确实是策略侧
 * 的机械兜底，不是模型写的。宿主能凭 `origin` 判断「能不能把这行当语义索引用」，不必去猜 `source`。
 */
export const FOLDED_FACT_ORIGINS = Object.freeze(["mechanical", "semantic", "host"]);

/**
 * `source` → `origin` 的映射（`source` 的既有取值一字未改，这里只是读它）。
 *
 * 口径：
 *   · `statistical` —— 零 LLM 的机械替代物（**#1289 起 `strategy` 不再算机械**，见下条）（`fold-statistical`、`sliding-window`，
 *     以及 **#661 之前** `fold-llm` 的降级兜底）⇒ `mechanical`；那条降级路径 issue #661 起已被删、
 *     引擎不再产出这类正文，但 #661 之前写下的旧账本行仍可能带着它 ⇒ 映射照旧要认（历史来源，仍需可读）；
 *   · `llm` —— 摘要器真的写了正文 ⇒ `semantic`；
 *   · `host` —— 宿主自带策略注入的正文 ⇒ `host`；
 *   · **其余未知来源一律 `host`**：引擎只对自己产出的文本自报 `mechanical` / `semantic`，
 *     来源不明时**不得冒充引擎产物**（宁可少认，不可多认）。
 */
const ORIGIN_BY_SOURCE = Object.freeze({
  statistical: "mechanical",
  strategy: "host",
  llm: "semantic",
  host: "host",
});

/**
 * 解析本条投影的 `origin`：显式给了合法值就用它，否则按 `source` 派生（见 `ORIGIN_BY_SOURCE`）。
 *
 * @param {{ origin?: unknown, source?: unknown }} input
 * @returns {"mechanical"|"semantic"|"host"}
 */
function resolveFactsOrigin(input) {
  const explicit = typeof input?.origin === "string" ? input.origin : "";
  if (FOLDED_FACT_ORIGINS.includes(explicit)) {
    return /** @type {"mechanical"|"semantic"|"host"} */ (explicit);
  }
  const source = typeof input?.source === "string" && input.source !== "" ? input.source : "strategy";
  return /** @type {"mechanical"|"semantic"|"host"} */ (ORIGIN_BY_SOURCE[source] ?? "host");
}

/**
 * 模型给的 title 夹到 `FOLDED_FACTS_TITLE_MAX_CHARS` 字符（不加省略号）。
 *
 * issue #1174（设计稿 §3.4 硬前提 1）：`title` 必须是**模型写的短标题**，或者没有——
 * 「用正文首行顶替」已整个删除（`foldedFactsTitle` 退役）：首行不是标题，一顶替就再也分不出
 * 「模型没给」与「模型给了个烂标题」。模型没给 ⇒ 返回对象**不带 `title` 键**。
 *
 * @param {string} value @returns {string}
 */
function clampFactsTitleChars(value) {
  const characters = Array.from(value);
  return characters.length <= FOLDED_FACTS_TITLE_MAX_CHARS
    ? value
    : characters.slice(0, FOLDED_FACTS_TITLE_MAX_CHARS).join("");
}

/**
 * 把 `text` 里的**清单节**投影成结构化的 `toolCalls`（issue #565）。
 *
 * 同源，不是第二份实现：解析器就是 #564 落 `formatFoldSummary` 时用的那一个
 * （`parseInventorySection`，从 `fold-statistical.js` 导出后复用），喂进去的也是**同一份 `text`**
 * ⇒ `toolCalls` 与 `text` 里那节逐条相等是**按构造成立**的，不靠两处逻辑同步。
 *
 * 形状上界沿用 #564 已定的常量（≤8 条 × ≤80 字符），不新开预算：清单节本来就排在区间行之后，
 * 字节夹断削的是尾部 ⇒ 它不会因为夹断而与 `text` 脱节（夹断后的残行仍逐字相等）。
 *
 * @param {string} text
 * @returns {{ name: string, argsSummary: string }[]}
 */
function foldedFactsToolCalls(text) {
  const entries = parseInventorySection(text).slice(0, MAX_TOOL_INVENTORY_ENTRIES);
  return entries.map((entry) => {
    // 条目由 `summarizeToolCall` 造：`"<工具名> <关键入参>"`（无入参时只有工具名）。
    const spaceIndex = entry.indexOf(" ");
    if (spaceIndex < 0) return { name: entry, argsSummary: "" };
    return {
      name: entry.slice(0, spaceIndex),
      argsSummary: entry.slice(spaceIndex + 1).slice(0, MAX_TOOL_INVENTORY_CHARS),
    };
  });
}

/**
 * 归一化「折叠替代物」投影（issue #470-A/B；issue #565 加结构化键）——**纯函数，不调模型**。
 *
 * 文本由调用方给出（本次折叠**实际喂给模型**的那份摘要；策略没往消息流里 prepend 东西时，
 * 用策略带出的机械文本，如 `sliding-window` 的 `foldedSummaryText`）。本函数做四件事：
 * 字段归一、按字节上限夹断、尺寸记账（`bytes`/`bytesBefore`/`truncated`）、
 * 给宿主补可判断的结构化键（`title` / `origin` / 可选 `summary` / 可选 `toolCalls`）。
 *
 * #565 的三条形状决定（PR 描述里同样写明）：
 *   ① **`title` 只认模型给的标题**（issue #1174 / 设计稿 §3.4 硬前提 1）：模型没给就不写 `title` 键
 *      （旧的「取自 `text` 的首行、剥掉引擎 marker」派生 + `titleFallback` 已整个删除）；模型给了就按
 *      `FOLDED_FACTS_TITLE_MAX_CHARS` 字符夹断。
 *      于是 `title` 不占 `text` 的 `maxBytes` 预算：它是独立于 `text` 的字段，不存在「独立成键却不受
 *      预算约束」的问题（字符上界就是它的上界）。
 *   ② `summary` 是**可选**键，且只有 `origin === "semantic"` 才允许出现；它与 `text` **共用同一个
 *      `maxBytes` 预算**（整份放不下就不写这个可选键：不截断、不越界、不另立预算）。机械路径给了也
 *      丢弃——机械产物不许冒充语义。
 *   ③ `toolCalls` 是对 `text` 里**清单节**的结构化投影：解析器与形状上界都复用 #564 的实现，
 *      喂进去的是同一份 `text` ⇒ 「与清单节逐条一致」按构造成立，不靠两处逻辑同步。
 *
 * issue #566（`incrementText`）的第四条决定：**增量另开键，不改 `text`**。
 *   · `text` 仍是「截至本折的累计替代物」（宿主横幅/契约依赖它）——本函数一个字都没改它的含义；
 *   · `incrementText` 是**本折自己那份**（合并前的那一份，由调用方从策略的真实产物取，不从累计文本反推）；
 *   · 它用自己的 `maxBytes` 预算（**不**从父键的预算里扣），因为它的价值恰恰是「父键被夹断时它仍然完整」；
 *   · 它带 `origin`/`from`/`to`/`rounds`/`bytes`（口径与 #565 逐条相同），但**不再派生 `title`**
 *     （issue #1174：首行派生标题已整个删除，模型给的 `title` 只落在父键上），
 *     于是「第 k 折的增量」不需要 diff 两份累计快照就能独立读出来。
 *   · 空增量（没给 / 全是空白）⇒ **不写该键**（与 A2「不写占位字面量」同口径）。
 *
 * issue #566 修复（`incrementOrigin`）：增量的正文不一定是**同一个写者**写的——父键 `text` 是摘要器
 * 写的（`semantic`）。#1289 起 `fold-llm` 不再自报增量：增量只来自宿主策略显式自报的 `increment`（`host`）
 * 或拆轮路径写入的 LLM `splitBody`（`semantic`）——都是真实本折产物，不再拿累计 `text` 或机械替代物当增量。
 * `origin` 的语义就是「这段文本是谁写的」（#565），所以增量允许自带 `incrementOrigin`；
 * 不给 ⇒ 沿用父键的 `origin`（既有口径，逐字不变）。机械文本**不得**冒充语义。
 *
 * @param {{
 *   text?: unknown,
 *   source?: unknown,
 *   strategy?: unknown,
 *   origin?: unknown,
 *   summary?: unknown,
 *   title?: unknown,
 *   roundRange?: { from?: unknown, to?: unknown }|null,
 *   rounds?: unknown,
 *   partialRound?: unknown,
 *   degradeReason?: unknown,
 *   fingerprint?: unknown,
 *   incrementText?: unknown,
 *   incrementOrigin?: unknown,
 *   descriptionTruncated?: unknown,
 *   foldId?: unknown,
 *   seq?: unknown,
 *   maxBytes?: number,
 * }} [input]
 * @returns {{
 *   text: string, title?: string, origin: "mechanical"|"semantic"|"host",
 *   foldId?: string, seq?: number,
 *   increment?: {
 *     text: string, origin: "mechanical"|"semantic"|"host",
 *     from?: number, to?: number, rounds?: number, partialRound?: number, bytes: number,
 *     truncated?: boolean, bytesBefore?: number,
 *   },
 *   summary?: string, toolCalls?: { name: string, argsSummary: string }[],
 *   summaryDropped?: boolean,
 *   source: string, strategy: string, bytes: number,
 *   from?: number, to?: number, rounds?: number, partialRound?: number,
 *   truncated?: boolean, bytesBefore?: number,
 *   degradeReason?: string, fingerprint?: string
 * }|undefined} 没有可投影的文本 ⇒ `undefined`（调用方据此**不写该键**，而不是写占位字面量）
 */
export function buildFoldedFacts(input = {}) {
  const raw = typeof input.text === "string" ? input.text.trim() : "";
  if (raw === "") return undefined;
  const maxBytes = Number.isSafeInteger(input.maxBytes) && input.maxBytes > 0
    ? input.maxBytes
    : FOLDED_FACTS_MAX_BYTES;
  const bytesOf = (value) => foldedFactsEncoder.encode(value).length;
  const origin = resolveFactsOrigin(input);
  // `title` 只认**模型写的**（issue #1174 / 设计稿 §3.4 硬前提 1）：模型没给就不写 `title` 键
  // （旧行为是拿正文首行派生 + `titleFallback: true`，两者都已删除）。
  const modelTitle = typeof input.title === "string" ? input.title.trim() : "";
  const title = modelTitle === "" ? undefined : clampFactsTitleChars(modelTitle);
  // issue #897：description 单独子配额：**先占**（已在 `parseSummarizerMeta` 里按 500 token 夹断，
  // 实际不超过 ~1,500 字节），正文拿 `maxBytes − description 字节`。4096 预算下这个 gate 事实上永远通过，
  // 保留作为安全网（机械路径给的 summary 在这里被丢掉，它不许冒充语义）。
  const summaryCandidate = origin === "semantic" && typeof input.summary === "string"
    ? input.summary.trim()
    : "";
  const summary = summaryCandidate !== "" && bytesOf(summaryCandidate) <= maxBytes - MIN_FACTS_TEXT_BYTES
    ? summaryCandidate
    : "";
  // issue #897：给了 description 但共用预算装不下 ⇒ 不静默丢键：写一个只在真发生时出现的
  // `summaryDropped` 标记，让宿主分得清「被挤掉」与「模型没写」（后者 summaryCandidate 本就空）。
  const summaryDropped = summaryCandidate !== "" && summary === "";
  const textBudget = maxBytes - bytesOf(summary);
  // issue #566：夹断逻辑抽成 `clampFactsText`，与下面「本折增量」共用同一把尺子；
  // 行为逐字不变（原来的内联二分搜索搬进去，一个参数都没改）。
  const clamped = clampFactsText(raw, textBudget);
  const text = clamped.text;
  const truncated = clamped.truncated;
  const range = input.roundRange ?? undefined;
  // `Number.isSafeInteger` 不是类型谓词，tsc 不会因此收窄；这里显式收口成 `number` 局部。
  // 不这么做的话下面三个可选键会带着 `unknown` 去撞 `FoldedFact` 的声明（types:build 直接红，
  // 而 `--checkJs` 棘轮清单不含这两个文件 —— 只有 prepack 那条路拦得住，见 #470 闭环）。
  const from = Number.isSafeInteger(range?.from) ? /** @type {number} */ (range?.from) : undefined;
  const to = Number.isSafeInteger(range?.to) ? /** @type {number} */ (range?.to) : undefined;
  const rounds = Number.isSafeInteger(input.rounds) && /** @type {number} */ (input.rounds) > 0
    ? /** @type {number} */ (input.rounds)
    : undefined;
  // issue 261201-07（copilot 复审 #1044 阻断 ②）：**部分折掉的那一轮**（拆轮只切了它的前半，
  // 尾部仍在上下文里）。它**不能**记成「整轮已折」⇒ 不并进 `rounds`、也不扩 `from`/`to`，
  // 而是单独一个 `partialRound` 键：轮号与「这一轮的尾部还活着」这两个事实分开表达。
  const partialRound = Number.isSafeInteger(input.partialRound) && /** @type {number} */ (input.partialRound) > 0
    ? /** @type {number} */ (input.partialRound)
    : undefined;
  const fingerprint = typeof input.fingerprint === "string" ? input.fingerprint : "";
  // issue #567：**折叠的契约身份**（两个纯加法键，见 `createFoldIdentityAllocator()` 的注释）。
  // `foldId` 由调用方给（引擎侧就是 `foldSummaryFingerprint` 的值，一个身份不是两个）；
  // `seq` 也由调用方给（run 作用域分配器）——这里只负责**不造假**：拿不到就不写键。
  const foldId = typeof input.foldId === "string" && input.foldId !== "" ? input.foldId : "";
  const seq = Number.isSafeInteger(input.seq) && /** @type {number} */ (input.seq) > 0
    ? /** @type {number} */ (input.seq)
    : undefined;
  const degradeReason = typeof input.degradeReason === "string" ? input.degradeReason : "";
  const toolCalls = foldedFactsToolCalls(text);
  // issue #566：**本折自己那份**替代物（合并前那一份，不是累计体）。
  // 独立预算（与父键同一个 `maxBytes`，但**不**从父键的预算里扣）：它是一条独立记录，
  // 被父键的累计体撑爆时它必须仍然完整可读 —— 这正是本单要买的东西。
  const incrementRaw = typeof input.incrementText === "string" ? input.incrementText.trim() : "";
  const incrementClamped = incrementRaw === "" ? undefined : clampFactsText(incrementRaw, maxBytes);
  // 增量可以来自**另一个写者**（`fold-llm`：父键是摘要器写的，增量是机械替代物）⇒ 允许自带 origin；
  // 不给就沿用父键的（既有口径，逐字不变）。
  const incrementOrigin = resolveFactsOrigin(
    typeof input.incrementOrigin === "string"
      ? { origin: input.incrementOrigin, source: input.source }
      : input,
  );
  const increment = incrementClamped === undefined
    ? undefined
    : {
      text: incrementClamped.text,
      // 本折增量不再派生 title（issue #1174：首行派生标题已整个删除）。
      origin: incrementOrigin,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(rounds !== undefined ? { rounds } : {}),
      ...(partialRound !== undefined ? { partialRound } : {}),
      bytes: bytesOf(incrementClamped.text),
      ...(incrementClamped.truncated
        ? { truncated: true, bytesBefore: incrementClamped.bytesBefore }
        : {}),
    };
  return {
    text,
    // issue #565：给宿主的 `origin`（判据不是注释）；`toolCalls` 与 `text` 的清单节同源
    //（同一份 `text` + 同一个解析器）。`title` 只在模型给了时才有（issue #1174）。
    ...(title === undefined ? {} : { title }),
    origin,
    ...(increment === undefined ? {} : { [FOLDED_FACTS_INCREMENT_KEY]: increment }),
    ...(summary !== "" ? { summary } : {}),
    ...(summaryDropped ? { summaryDropped: true } : {}),
    // issue #897：description 被 token 配额夹断的标记（由调用方从 `parseSummarizerMeta` 透传）。
    ...(input.descriptionTruncated === true ? { descriptionTruncated: true } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    source: typeof input.source === "string" && input.source !== ""
      ? input.source
      : "strategy",
    strategy: typeof input.strategy === "string" && input.strategy !== ""
      ? input.strategy
      : "unknown",
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(rounds !== undefined ? { rounds } : {}),
    ...(partialRound !== undefined ? { partialRound } : {}),
    // `bytes` 是**投影正文**的字节数：`summary` 缺席时逐字节等于旧口径（既有用例原样绿）；
    // 在场时是 `text + summary` 的总量（两者共用同一个预算，谁都不在预算外）。
    bytes: bytesOf(text) + bytesOf(summary),
    ...(truncated ? { truncated: true, bytesBefore: clamped.bytesBefore } : {}),
    ...(degradeReason !== "" ? { degradeReason: degradeReason.slice(0, 120) } : {}),
    ...(fingerprint !== "" ? { fingerprint } : {}),
    ...(foldId !== "" ? { foldId } : {}),
    ...(seq === undefined ? {} : { seq }),
  };
}
