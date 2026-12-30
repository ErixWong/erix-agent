import { createHash } from "node:crypto";

// @ts-check
// issue 261128-09（切片 1）：今天的 `foldedFacts` 形状 ⇄ ADR-022「第二刀」九列折叠记录的**纯函数适配**。
//
// 为什么单独一个模块：ADR-022 顶部「第二刀（2026-11-28）」把 `folds` 的列集合从「与
// `buildFoldedFacts` 逐键对齐」改成**形状稿九列 + `fold_id`**（幂等键）。本切片**只做形状互转、
// 不接线**——`src/store/*` 的存储实现、`orchestrator.js` 的写点、契约面一处都不动。
//
// 三条不可让的形状口径（都写在 ADR 第二刀的列表与退役表里，这里只复述理由）：
//   ① **无事实不写键**：拿不到的列**缺席**，不用 `0` / `-1` / `""` 顶替——`cut_round = 0` 是一个
//      **假切点**，`title = ""` 会被读成「模型给了空标题」（列的 `NULL` 才是「模型没给」的标记）。
//   ② **不许跨尺子冒充**：`tokens_before` / `tokens_after` 是预算尺子，今天的 `bytes` 是序列化尺子，
//      两者不可互换 ⇒ 入参没给 token 就缺席，绝不拿 `bytes` 填。
//   ③ **退役 ≠ 消失**：`bytes` / `truncated` / `from` / `to` / … 不再是**列**，但它们仍是**契约键**
//      （`docs/host-consumer-contract.md:6962` 逐字列出 `{ text, source, strategy, from, to, rounds,
//      bytes, truncated?, degradeReason?, foldId, seq }`，`onFoldSummary` 整份递给宿主）⇒
//      `fromFoldRecords` 从九列把**能导出的那几格**原样导出，导不出的（`truncated` / `degradeReason`）
//      仍然缺席，不写 `false` / `null` 占位。
//
// 纯函数纪律：不读时钟、不碰 IO、不调模型；只 import `node:` 内置（`node:crypto` 只用于哨兵签名，
// 是纯计算）与相对路径。

/**
 * 九列折叠记录（ADR-022 第二刀的列表，JS 侧驼峰名）。
 *
 * @typedef {object} FoldRecord
 * @property {string} [runId] `run_id`：入参给才有（`foldedFacts` 自己不带 run 身份）
 * @property {number} [seq] `seq`：取 `foldedFacts.seq`（run 内单调，由写入方分配）
 * @property {string} foldId `fold_id`：**幂等键**（UNIQUE(run_id, fold_id)），拿不到即 `TypeError`
 * @property {number} [cutRound] `cut_round`：切点（本折覆盖的**最后**一轮），只能由调用方给
 * @property {number} [fromRound] `from_round`：本折覆盖的**第一**轮。**必须有**（261128-13 补）：
 *   切点单独表达不了「这一折吃了哪些轮」——真机现场 `1–5, 6–6, 8–8` 有口子（第 7 轮一轮未折，
 *   `fold-statistical.js:834` 那个例子的原始数据），只按「上一折切点 + 1」推会把第 7 轮误报成已折
 * @property {number} [rounds] `rounds`：本折**轮数**。它不总等于区间长度（`buildFoldedFacts` 单独收
 *   `input.rounds`，统计折的真实计数可能不同）⇒ 单独存，不靠算术推
 * @property {number} [cutMsgSeq] `cut_msg_seq`：同上
 * @property {string} [title] `title`：**模型写的**短标题；`NULL` = 模型没给（不许用正文首行顶替）
 * @property {string} description `description`：not null，拿不到即 `TypeError`
 * @property {number} [tokensBefore] `tokens_before`：入参给才有（今天没有这个值）
 * @property {number} [tokensAfter] `tokens_after`：同上
 * @property {string} [createdAt] `created_at`：信封时刻，入参给才有
 */

/**
 * `toFoldRecord` 的调用方补充：`foldedFacts` 里**结构性不存在**的那几格。
 *
 * @typedef {object} FoldRecordExtras
 * @property {string} [runId]
 * @property {number} [seq] 仅当 `foldedFacts.seq` 缺席时兜底（写入方分配的号）
 * @property {number} [cutRound] 本折切点所在轮（今天的写点在轮记录上：`foldedRoundRange.to`）
 * @property {number} [cutMsgSeq] 该轮的 `msg_seq`
 * @property {number} [fromRound] 本折覆盖的第一轮（`foldedRoundRange.from`）
 * @property {number} [rounds] 本折轮数（`foldedFacts.rounds`）
 * @property {number} [tokensBefore]
 * @property {number} [tokensAfter]
 * @property {string} [createdAt]
 * @property {{ round: number, wholeMessages?: number, headChars?: number }} [partialFolded]
 *   拆轮只折了一半的那一轮的**折叠边界**（`src/compact/split-round.js` 给出）。它不是列（十二列
 *   没有它的位置），只被编进机械折的哨兵行（见 `encodeFoldTextSentinel`）。
 */

/**
 * `fromFoldRecords` 的调用方补充：**上一折的切点** + 来源/策略（九列里没有）。它是「本折覆盖区间」的左端，
 * 存在**上一行**里而不是本行（ADR：形状稿「覆盖区间是 `(上一折的切点, 本折的切点]`，由 `seq` 顺序推」，
 * `seq` 连续 ⇒ 上一折恒为 `seq - 1`，但**取哪一行的切点**是调用方（store/读侧）的事）。
 *
 * @typedef {object} FoldFactsExtras
 * @property {number} [previousCutRound]
 * @property {string} [source] 契约键 `source`：**必须由调用方给**（九列里没有来源）。今天引擎里
 *   真值只有 `"llm"`（摘要器，`src/compact/fold-llm.js:459`）与 `"statistical"`（显式统计折）
 * @property {string} [strategy] 契约键 `strategy`：同上，由调用方给
 */

/** 与 `fold-summary-journal.js#foldedFactsEncoder` 同一把尺子（`TextEncoder`，UTF-8 字节数）。 */
const factsEncoder = new TextEncoder();

/** 可用作文本列的值：字符串且**去空白后非空**（返回原值，不 trim——列里存的是逐字副本）。 */
function textColumn(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** 可用的整数列值：安全整数且 ≥ `min`（切点/token 数都不是负数）。 */
function intColumn(value, min = 0) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= min
    ? /** @type {number} */ (value)
    : undefined;
}

/**
 * **机械折的哨兵行**（issue #1284 评审二轮 P2-3）：写侧显式记在 `description` 的第一行。
 *
 * 为什么要有它：读侧要区分「这格正文是引擎机械算的（可以从被折轮次重算）」还是「模型写的
 * （列就是唯一权威）」。第一轮的做法是**看文本前缀**（范围行「【上下文折叠·vN·…】…已折叠。」），
 * 但那是个不可靠的推断——`src/compact/fold-llm.js` 把解析后的模型正文**直接**当摘要文本，模型若
 * 恰好以那句开头就会被误判成机械折、被重算结果覆盖掉真正文。十二列里没有 `origin` 的位置，所以把
 * 这件事实落成一个**不会与模型文本混淆的结构化标记**：只有 `toFoldRecord` 会写它，只有读侧会剥它。
 *
 * 形状：`[erix:fold-text mechanical sig=<10 位 hex>]`；带部分轮（拆轮只折了一半的那一轮）时
 * `[erix:fold-text mechanical sig=<10 位 hex> round=7 whole=0 head=1234]` —— `round` 是那轮的轮号，
 * `whole` 是该轮被**整条**折掉的消息条数，`head` 是紧接着那条被码点切下的头部的**码点数**（口径与
 * `src/compact/split-round.js#splitMessageTail` 一致）。
 *
 * 哨兵之前的老行（含 golden 基线夹具）没有这一行 ⇒ 读侧一律**按列内原文**读，不再重算：那些行的
 * 字节本来就是权威，重算有改字节的危险。
 */
const FOLD_TEXT_SIG_HEX = /^[0-9a-f]{10}$/u;
// 哨兵行的**形状**里必须带一个自校验签名，否则「模型正文以哨兵开头」就会骗到读侧：
// 评审三轮 P2-1 点出的正是这个——只靠首行长相，正文前缀会被误剥，甚至被重算结果顶替。
// 签名算的是「边界 + 正文」的摘要前 10 位十六进制：模型可以照抄一行 `[erix:fold-text
// mechanical sig=…]`，但要让它后面那段正文的摘要正好等于它写的那 10 位，概率是 16^-10；
// 对不上就**一个字都不动**（不剥前缀、不重算），冒名的正文原样交回。
const FOLD_TEXT_SENTINEL_RE
  = /^\[erix:fold-text mechanical sig=([0-9a-f]{10})(?: round=(\d+) whole=(\d+) head=(\d+))?\]\n/u;

/**
 * @param {string} body 哨兵后面的正文（签名要盖它）
 * @param {string} boundary 边界串（`round=… whole=… head=…`，没有部分折时是空串）
 * @returns {string} 10 位十六进制签名
 */
function foldTextSignature(body, boundary) {
  return createHash("sha256").update(`${boundary}|${body}`, "utf8").digest("hex").slice(0, 10);
}

/**
 * @param {string} body 哨兵后面的正文（签名要盖它）
 * @param {{ round?: number, wholeMessages?: number, headChars?: number }|undefined} partial
 * @returns {string} 哨兵行（不含换行）
 */
export function encodeFoldTextSentinel(body, partial) {
  const text = typeof body === "string" ? body : "";
  const round = Number.isSafeInteger(partial?.round) ? /** @type {number} */ (partial?.round) : undefined;
  if (round === undefined) return `[erix:fold-text mechanical sig=${foldTextSignature(text, "")}]`;
  const whole = Number.isSafeInteger(partial?.wholeMessages) && /** @type {number} */ (partial.wholeMessages) >= 0
    ? /** @type {number} */ (partial.wholeMessages) : 0;
  const head = Number.isSafeInteger(partial?.headChars) && /** @type {number} */ (partial.headChars) >= 0
    ? /** @type {number} */ (partial.headChars) : 0;
  const boundary = `round=${String(round)} whole=${String(whole)} head=${String(head)}`;
  return `[erix:fold-text mechanical sig=${foldTextSignature(text, boundary)} ${boundary}]`;
}

/**
 * 认出并剥掉哨兵行；**签名对不上就当普通正文**（原样返回，一个字都不动）。
 * @param {unknown} value 列内原文
 * @returns {{ mechanical: boolean, body: string, partialRound?: number, partialWholeMessages?: number, partialHeadChars?: number }}
 */
export function decodeFoldTextSentinel(value) {
  const text = typeof value === "string" ? value : "";
  const match = FOLD_TEXT_SENTINEL_RE.exec(text);
  if (match === null) return { mechanical: false, body: text };
  const [, sig, round, whole, head] = match;
  if (!FOLD_TEXT_SIG_HEX.test(sig)) return { mechanical: false, body: text };
  const body = text.slice(match[0].length);
  const boundary = round === undefined ? "" : `round=${round} whole=${whole} head=${head}`;
  if (foldTextSignature(body, boundary) !== sig) {
    // 冒名（模型正文恰好以一行像哨兵的东西开头）⇒ 不剥、不重算，整段原样交回。
    return { mechanical: false, body: text };
  }
  return {
    mechanical: true,
    body,
    ...(round === undefined ? {} : {
      partialRound: Number(round),
      partialWholeMessages: Number(whole),
      partialHeadChars: Number(head),
    }),
  };
}

/**
 * `foldedFacts`（今天 `buildFoldedFacts()` 的返回形状）→ 九列折叠记录。
 *
 * 逐格口径（判据见 `test/store/fold-record-261128.test.js`）：
 * - `foldId`：`foldedFacts.foldId ?? foldedFacts.fingerprint`（ADR：`fingerprint` **并入** `fold_id`，
 *   同一身份不是两个）。两者都没有 ⇒ `TypeError`——它是幂等键，重投去重全靠它。
 * - `description`：`summary ?? text ?? increment.text`（issue #1284：模型折的替代物本体就是 `text`，
 *   改前会退到机械增量 ⇒ 通道里没有模型摘要）。都没有 ⇒ `TypeError`（not null 列）。
 * - `title`：有非空 `facts.title` 就带（issue #1174：title 现在**只有模型写的才有**；
 *   旧行为是 `origin === "semantic"` 且 `titleFallback !== true` 才带，而首行派生已整个删除）。
 *   缺席 = `NULL` = 模型没给标题（这个折做不了「遥远的回忆」），不是空串。
 * - `cutRound` / `cutMsgSeq` / `tokensBefore` / `tokensAfter` / `runId` / `createdAt`：`foldedFacts` 里
 *   **结构性没有**，只认入参；拿不到就缺席。
 * - 其余 14 个键（`bytes` / `truncated` / `bytesBefore` / `degradeReason` / `origin` / `source` /
 *   `strategy` / `toolCalls` / `increment` / `from` / `to` / `rounds` /
 *   `summaryDropped` / `descriptionTruncated`）**一个都不带**进结果（退役表）。
 *
 * @param {Record<string, unknown>} foldedFacts `buildFoldedFacts()` 的返回值
 * @param {FoldRecordExtras} [extras] 只有调用方能提供的那几格
 * @returns {FoldRecord}
 */
export function toFoldRecord(foldedFacts, extras = {}) {
  const facts = foldedFacts ?? /** @type {Record<string, unknown>} */ ({});

  const foldId = textColumn(facts.foldId) ?? textColumn(facts.fingerprint);
  if (foldId === undefined) {
    throw new TypeError(
      "toFoldRecord: 缺 fold_id（foldedFacts.foldId / fingerprint 都没有）——它是幂等键，重投去重全靠它",
    );
  }

  // **只认本折的正文**，优先序 `text` → `summary` → `increment.text`（issue #1284 评审 P1 改定）：
  //   · `text`：**停写前 `foldedFacts.text` 的那一份**，逐字。PR #1288 评审 P1-1 点名了反例：
  //     模型交回的摘要**带 `## ` 小节**时，`fold-llm.js` 不会把 `body` 退成描述（issue #1195 那条
  //     退化只在「一个小节都没有」时发生）⇒ `summary`（= 模型的短描述）与 `text`（真正文）是两份
  //     东西，优先 `summary` 就是只存短描述，**原正文再也恢复不出来**（续跑回填与 recall 归档都丢）。
  //     判据「现场拼出的 text 与停写前逐字一致」只有存 `text` 才成立。
  //   · `text`：**模型折的替代物本体**——`fold-llm` 交回的 `foldSummary` **没有** `summary` 键
  //     （只有 `text`/`increment`/`title`/`description`），所以改前这一折的 `description` 会退到
  //     `increment.text` = **机械**替代物 ⇒ 通道里根本没有模型写的那一份，读侧现场拼也只能拼出
  //     机械文本。issue #1284 的判据「现场拼出的文本与停写前 `foldedFacts.text` 逐字一致」要求
  //     列里存的就是 `text` 那一份（设计稿 §10 P6：模型折的 `foldedFacts.text` 就是 `description`）。
  //   · `increment.text`：本折增量（机械折）。
  // 关于 copilot 复审 #991 的「不许拿累计 `text` 顶替」：那条顾虑在今天的尺子下**不成立**——
  // `buildFoldedFacts` 已经把 `text` 前缀夹断到 `FOLDED_FACTS_MAX_BYTES`（4096 字节）之内，
  // 所以每折的 `description` 上界是 4KB，不是「整份累计正文按折存 N 份」的无界增长。
  // 机械折**字节不变**（实测：`summary` 缺席时 `textBudget = maxBytes` ⇒ `text === increment.text`，
  // 对拍用例 `test/compact/fold-text-compose-1284.test.js` 钉住）。
  const increment = /** @type {{ text?: unknown }} */ (facts.increment ?? {});
  const description = textColumn(facts.text) ?? textColumn(facts.summary) ?? textColumn(increment.text);
  if (description === undefined) {
    throw new TypeError(
      "toFoldRecord: 缺 description（本折既没有 text、也没有 summary / increment.text）——该列 not null；"
        + "列里只存本折那一份替代物（写侧 `buildFoldedFacts` 已把它夹断到 FOLDED_FACTS_MAX_BYTES 内）",
    );
  }

  // 机械折（`origin === "mechanical"`，这个事实在写侧是**已知**的，不是事后猜的）在正文前面落一行
  // 哨兵，读侧据此才敢重算；模型折一个字都不加（评审二轮 P2-3：别拿文本前缀当来源证明）。
  const mechanical = facts.origin === "mechanical";
  const partialRound = intColumn(facts.partialRound);
  const storedDescription = mechanical
    ? `${encodeFoldTextSentinel(description, partialRound === undefined
      ? extras.partialFolded
      : { round: partialRound, .../** @type {any} */ (extras.partialFolded ?? {}) })}\n${description}`
    : description;

  const seq = intColumn(facts.seq, 1) ?? intColumn(extras.seq, 1);
  const cutRound = intColumn(extras.cutRound);
  const cutMsgSeq = intColumn(extras.cutMsgSeq);
  const runId = textColumn(extras.runId) ?? textColumn(facts.runId);
  const fromRound = intColumn(extras.fromRound);
  const rounds = intColumn(extras.rounds);
  const tokensBefore = intColumn(extras.tokensBefore);
  const tokensAfter = intColumn(extras.tokensAfter);
  const createdAt = textColumn(extras.createdAt) ?? textColumn(facts.createdAt);

  // issue #1174：`title` 现在只有模型写的才有 ⇒ 有非空值就带（不再看 `origin` / `titleFallback`）。
  const modelTitle = textColumn(facts.title);

  return {
    ...(runId === undefined ? {} : { runId }),
    ...(seq === undefined ? {} : { seq }),
    foldId,
    ...(cutRound === undefined ? {} : { cutRound }),
    ...(cutMsgSeq === undefined ? {} : { cutMsgSeq }),
    ...(fromRound === undefined ? {} : { fromRound }),
    ...(rounds === undefined ? {} : { rounds }),
    ...(modelTitle === undefined ? {} : { title: modelTitle }),
    description: storedDescription,
    ...(tokensBefore === undefined ? {} : { tokensBefore }),
    ...(tokensAfter === undefined ? {} : { tokensAfter }),
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

/**
 * 九列折叠记录 → 兼容用的 `foldedFacts`（只导出**契约面**能从九列导出的那些键）。
 *
 * 逐格口径：
 * - `text` = `description` 本身（ADR：累计正文不是列，它是「按 `seq` 拼接 `description`」这个函数；
 *   单折的 `text` 就是这一行那一份）。
 * - `to` = `cutRound`；`from` = **上一折的切点**（`extras.previousCutRound`，调用方给）；
 *   `rounds` = `to - from`。区间左端是开区间（`(上一折切点, 本折切点]`），`from` 的语义与今天一致：
 *   已折到的水位，不是本折第一轮。上一折切点拿不到 ⇒ `from` / `rounds` **缺席**，不猜 `0`。
 * - `bytes` = `text` 的 UTF-8 字节数（序列化尺子，可从列值确定性重算）。
 * - `source` / `strategy` 是契约键但**不是列** ⇒ 给单一作者的字面值（见两个常量）。
 * - `truncated` / `degradeReason` 是可选契约键、九列里没有 ⇒ **缺席**（不写 `false` / `null`）。
 * - `foldId` / `seq` 直接搬。
 *
 * @param {FoldRecord[]} records
 * @param {FoldFactsExtras} [extras]
 * @returns {Record<string, unknown>}
 */
export function fromFoldRecords(records, extras = {}) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new TypeError("fromFoldRecords: records 必须是非空数组（一次折叠的集合，按 seq 升序）");
  }
  const rows = records.map((record) => {
    if (record === null || typeof record !== "object") {
      throw new TypeError("fromFoldRecords: 每条记录必须是九列记录对象");
    }
    // 机械折的哨兵行不是正文的一部分（它只是写侧留下的来源标记）⇒ 剥掉再导出。
    const text = (() => {
      const column = textColumn(record.description);
      return column === undefined ? undefined : decodeFoldTextSentinel(column).body;
    })();
    if (text === undefined) {
      throw new TypeError("fromFoldRecords: record.description 缺失——契约键 text 由它导出，没有就没有");
    }
    return { record, text };
  });
  // 累计正文**是函数**：`seq ≤ n` 的 `description` 按序拼接（ADR 第二刀）。单条记录反解成一份
  // 「累计 text」是错的——那是把局部当日志用（copilot 复审 #991 抓到的第二处）。
  const text = rows.map((row) => row.text).join("\n\n");
  const last = rows[rows.length - 1];
  const to = intColumn(last.record.cutRound);
  // **`from` 是本折覆盖的**第一轮**（闭区间左端），不是上一折的切点**（261128-12 实测更正）：
  // `buildFoldedFacts({ roundRange: { from: 1, to: 5 } })` 里 `from` = 1，而第一折之前什么都没有。
  // 上一折切点是 `previousCutRound`，所以 `from = previousCutRound + 1`；`rounds = to - from + 1`。
  // 按「from = 上一折切点」算会整体错一位（实测：`覆盖第 0–34 轮` vs 真值 `第 1–34`）。
  const previousCut = intColumn(extras.previousCutRound);
  // 列里有 `from_round` 就用它（**唯一忠实来源**）；缺席才退回「上一折切点 + 1」——那只是
  // 连续区间下的兜底，遇到口子会误报（真机现场 `1–5, 6–6, 8–8`）。
  const from = intColumn(last.record.fromRound)
    ?? (to !== undefined && previousCut !== undefined && previousCut >= 0 ? previousCut + 1 : undefined);
  // 同理：`rounds` 优先取列值，缺席才按区间长度推。
  const rounds = intColumn(last.record.rounds)
    ?? (to !== undefined && from !== undefined && to >= from ? to - from + 1 : undefined);
  const foldId = textColumn(last.record.foldId);
  const seq = intColumn(last.record.seq, 1);

  // `source` / `strategy` **必须由调用方给**：九列里没有来源，而引擎今天仍支持显式
  // `fold-statistical`（`src/compact/fold-statistical.js`），写死 `"llm"` / `"fold-llm"` 会把统计折
  // 静默标成 LLM 折（copilot 复审 #991 抓到的第三处）。拿不到 ⇒ 缺席，不猜。
  const source = textColumn(extras.source);
  const strategy = textColumn(extras.strategy);

  return {
    text,
    // `title` 是九列的列之一，而旧形状的读侧（`foldSegmentTitle`）就吃 `record.title` ⇒ 必须导出。
    // 它不在宿主契约那个对象里（`:6962` 列的是 `{ text, source, strategy, from, to, rounds, bytes,
    // truncated?, degradeReason?, foldId, seq }`），所以不影响宿主面。
    ...(textColumn(last.record.title) === undefined ? {} : { title: textColumn(last.record.title) }),
    ...(source === undefined ? {} : { source }),
    ...(strategy === undefined ? {} : { strategy }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(rounds === undefined ? {} : { rounds }),
    bytes: factsEncoder.encode(text).length,
    ...(foldId === undefined ? {} : { foldId }),
    ...(seq === undefined ? {} : { seq }),
  };
}
