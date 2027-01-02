import { randomUUID } from "node:crypto";
import { buildSettlementStubFor } from "../loop/pending-tool-result.js";
import { blocksFor } from "../loop/block-helpers.js";
import { MESSAGE_ROW_KIND, isRoundCarrier, nextMessageSeqByRound, projectCancelledRows } from "./message-rows.js";
import {
  readToolResultToolUseIds,
  readUnledgeredToolResultRecoveryRows,
} from "./recovery-rows.js";
import { assertSafeRound } from "./transcript-dedup.js";
// issue #1277（阶段 3-b，方案 C）：宿主预写「只收件」路径。`appendUserTurn` 带 `mode: "pending"` 时
// 不写 `(round, seq)` 的 message 行，而是往 `events` 通道追加一行 `input-pending`（引擎在开新轮前物化）。
import { appendUserInputPending, PENDING_PROJECTION_MARKER } from "./input-pending.js";

// ── issue #765：宿主预写用户轮**落盘之前**先结清账本尾部的悬空 `tool_use`──────────────
//
// 为什么时机必须在**写之前**，而不是让宿主事后补一条原始行：「事后补进去的行位置不对」是折叠口径
// 决定的（`src/store/message-rows.js#attachRoundMessages` 那段：同一轮内按 `seq` 排、跨轮按 round 分桶），
// 而宿主那条纯文本轮一落盘，尾行就变成一条**带正文的 user** ⇒ ① 任何补在它后面的 `user[tool_result]`
// 在折叠视图里都排在它**后面**（出网顺序成 `assistant[TU] → user(text) → user(TR)`，provider 直接 400）；
// ② `pendingTailToolUses` / `resumeMessagesWithUnpersistedToolResults` 的**尾部**判据同时失效（尾行不再是
// 带 `tool_use` 的 assistant），引擎侧再也看不见这笔悬空。结清行自己当尾行则顺序天然正确，不需要事后修补。
//
// 结清行的形状（逐条有出处，不在这里重新发明）：块走唯一选择入口 `buildSettlementStubFor`，按恢复行与账本
// 结果的正证据选择「执行过」或「未知」，并**原样搬运被结清那条 `tool_use` 已落盘的 `erix.toolCallKey`**
// （e2e C2 的纪律「复放必须沿用已落盘值」：这一行是给同一次调用结的账，不是新一次调用 ⇒ 只搬运、
// 不分配；旧档块上本来没 key 时整键不写，形状与从前逐字相同）；`kind` / `seq` 与引擎写的消息行同口径（`MESSAGE_ROW_KIND` +
// `nextMessageSeqByRound` 现取：不传 `seq` 就落 `seq: undefined` ⇒ `foldMessageRows` 里 `undefined < undefined` 为假
// ⇒ 多条补行乱序，见 `src/store/message-rows.js:201`）；
// **不写 `roundKey`** —— `isRoundCarrier` 认「无 `dedupKey` 且（无 `seq` 或有 `roundKey`）」，带 `dedupKey` 已
// 不算轮载体，但缺 `seq` 的 store 上一旦多给个 `roundKey` 就会被当成**第二个载体**，R3 守卫随即丢掉我们
// 刚写的这条（静默丢失，比什么都不做更糟）。幂等：`dedupKey = <key>:settle:<round>:<排序后的 id 列表>`
// —— 不含时间戳 / messageId ⇒ 同一本账本反复预写只结清一次，快路径与全量路径写的行逐字相同。

// 拒写成因。**故意不复用** `resume_journal_skipped` 的那张 `detail` 表（定义在 `src/loop/resume-manager.js`，
// 宿主面在 `docs/host-consumer-contract.md:2473` 与中文同一处 `docs/host-consumer-contract_cn.md:1995`）：
// 那张表是**事件载荷**的闭集，四个取值被 `test/loop-resume-abandon-signals-730.test.js` 逐字钉住（:397 钉
// `anchor_probe_absent`、:402 钉 `round_carrier_has_body`），而它本窗归另一个 session ⇒ 本单不在那张表里加格。
// store 层也不发事件（它没有 onEvent，发了也没人听）⇒ 原因只能进返回值。字面值与那张表对齐是为了宿主两处读到
// 同一套词；同名的 `anchor_probe_absent` 这里叫 `ledger_probe_absent` 是刻意的：#730 那一格问的是「聚合消息的
// 首片行找不找得到锥点」，本格问的是「这一路根本没有读账本的能力」——共用一个词会让读事件的人以为同一件事。
const SETTLE_REFUSED_LEDGER_PROBE_ABSENT = "ledger_probe_absent";
const SETTLE_REFUSED_ROUND_CARRIER_HAS_BODY = "round_carrier_has_body";
const SETTLE_REFUSED_TOOL_USE_ID_UNUSABLE = "tool_use_id_unusable";

function messagesOfRow(row) {
  return Array.isArray(row?.messages) ? row.messages : [];
}

function allMessages(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap(messagesOfRow);
}

/** 行 id（`message-rows.js#rowKey` 的口径：`dedupKey ?? roundKey`，非字符串归空串）。 */
function rowKeyOf(row) {
  const key = row?.dedupKey ?? row?.roundKey;
  return typeof key === "string" ? key : "";
}

/**
 * 尾部那条「尚未闭合的工具轮」：从尾行往前找那条带 `tool_use` 的 assistant，**跳过它后面成片的
 * `tool_result` 行**（分片行照旧并进它指认的那条消息、不新起逻辑消息）；没有则 null。
 *
 * issue #1235：判据不再看尾行形状。旧口径只认「最后一行是带 `tool_use` 的 assistant」，于是
 * 「assistant 带 t1,t2、只落了 t1 的结果」这种半结清崩溃现场被读成尾行是 `user[tool_result]`
 * ⇒ `tail = null` ⇒ 判 `clean` ⇒ 既不结清也不报错，t2 永远悬空。现在从尾往前扫，纯 `tool_result`
 * 行属于同一笔未闭合的工具调用、不闭合这一轮；assistant 被分片时，锚在它首片上的 `tool_use`
 * 分片也计进尾部。哪些 id 真算已答由**整本账本**的 `tool_result` 配对判（`settled` 集合不变）。
 * 被后续行闭合的中段悬空（尾行之后还出现带正文的 user 等）照旧**不越权**：结清行是追加写，
 * 插不回中段的位置，那一格归引擎的 #421 复放管（同页合并 + `partOf` 锚点）与 #790 的请求视图。
 *
 * 返回值多带 `aggregateKey`：尾部若已有成片的 `tool_result` 行（半结清现场），结清桩必须
 * **同页并进**那条聚合消息（`partOf` 钉它的首片行，#421 纪律④）——自起一页会让 `tool_result`
 * 与 `tool_use` 在折叠视图里配不上（本仓 `validateMessages` 当场 0 请求拒掉整份历史）。
 * @param {object[]} rows
 * @returns {{ row: object, toolUses: object[], aggregateKey: string }|null}
 */
function trailingUnsettledToolUseRow(rows) {
  let tail = null;
  // 评审补充（issue #1235）：**最近的「非分片 assistant 行」**——它自己的 `partOf` 分片里的
  // `tool_use` 归它（`foldMessageRows` 把 `partOf` 分片并进根行、不限角色 ⇒ 根行可能只有正文、
  // `tool_use` 全在分片里）。只看根行有没有 `tool_use` 会漏判那种形状（判 clean ⇒ 悬空不结清）。
  let assistantRoot = null;
  let aggregateKey = "";
  for (const row of Array.isArray(rows) ? rows : []) {
    const messages = messagesOfRow(row);
    if (messages.length === 0) continue;
    const fragment = typeof row?.partOf === "string" && row.partOf !== "";
    const last = messages[messages.length - 1];
    const blocks = blocksFor(last?.content);
    const toolUses = blocks.filter((block) => block?.type === "tool_use");
    if (!fragment && last?.role === "assistant") {
      assistantRoot = { row, toolUses: [...toolUses] };
      tail = toolUses.length > 0 ? assistantRoot : null;
      aggregateKey = "";
    } else if (assistantRoot !== null && fragment && row.partOf === rowKeyOf(assistantRoot.row)
      && messages.length === 1) {
      // assistant 自己的分片：tool_use 块并进同一条尾部逻辑消息（根行可能没有 tool_use）。
      // `messages.length === 1`：与 `foldMessageRows` 的合片口径一致（`message-rows.js:181-188`
      // 只在「该行恰好一条消息」时才并进目标；多消息的 `partOf` 行会作为独立消息保留）——
      // 多消息行不是尾部根的分片，把它算进来会让结清越过正文、改变中段悬空的既有处理。
      assistantRoot.toolUses.push(...messages.flatMap((message) => blocksFor(message?.content))
        .filter((block) => block?.type === "tool_use"));
      if (assistantRoot.toolUses.length > 0) tail = assistantRoot;
    } else if (blocks.length > 0 && blocks.every((block) => block?.type === "tool_result")) {
      // 纯 `tool_result` 行（首片或分片）属于尾部这一笔未闭合的工具调用，不闭合它。
      // 锚点只认聚合消息的**首片**行（#430 陷阱：分片 key 不是合法的 `partOf` 目标）。
      if (tail !== null && aggregateKey === "" && !fragment) aggregateKey = rowKeyOf(row);
    } else {
      tail = null;
      assistantRoot = null;
      aggregateKey = "";
    }
  }
  return tail === null ? null : { ...tail, aggregateKey };
}

/**
 * 在宿主那条 `user[text]` 行落盘**之前**结清悬空 `tool_use`。返回值的 `status`：
 * - `clean`：账本里没有悬空（调用方**不**把结果放进返回值 ⇒ 今天的返回形状逐字不变）；
 * - `settled`：结清行已落盘（`written: true`），或同 `dedupKey` 的结清行已在账本里（`written: false`）；
 * - `refused`：该结清而没结清，`reason` 点名为什么（调用方原样带在返回值里，不许静默）。
 *
 * 悬空判据（issue #1235 修正）：不是「最后一行是不是带 `tool_use` 的 assistant」这种尾行形状，
 * 而是「尾部是否有一笔未闭合的工具调用」——尾行从后往前扫、跳过这笔调用自己的成片
 * `tool_result` 行（半结清现场：assistant 带 t1,t2、只落了 t1 的结果），哪些 id 真算已答由
 * **整本账本**按 `tool_use_id` 配对判（`settled` 集合）。被后续带正文行闭合的中段悬空照旧
 * 不越权（结清行只能追加，插不回中段位置 ⇒ 归引擎 #421 复放管）。
 *
 * **抛错与拒写的分界（issue #811）**：剩下三条 `refused` 都是**可恢复的降级**（请求视图兜底在后面接手），
 * 所以它们返回而不抛。而「账本尾行的轮号不可用」不是降级，是**调用方/宿主 store 交错了**：
 * 结清行的 `dedupKey` / `seq` 地板全部由那个轮号派生，拿不了它的轮号就没法写这一行 ⇒ 当场抛
 * `TypeError`（宿主只把 `TypeError` 映射成 4xx）。原先它是一条 `refused`，与上面三条降级同一个形状，
 * 于是「参数错了」被伪装成「降级发生了」。
 * @param {{ appendRound: (key:string, record:object)=>Promise<unknown> }} store
 * @param {string} key
 * @param {object[]|undefined} rows 结清用的账本行：全量路径 = 已经拿到的 `load(key)` 结果（不重读）；
 *   探针快路径 = `loadRawRows(key)`，缺探针时为 undefined
 * @param {string|undefined} ts
 */
async function settleUnsettledToolUses(store, key, rows, ts) {
  // 探针缺席（或给了非数组）⇒ 什么都不读、什么都不写。快路径存在的意义就是「不整本读」，
  // 为了结清去整本读一次是把 #157 的优化退回去；宿主补上 `loadRawRows` 即自愈（#714 加这根探针时
  // 就是为同一个形状服务的）。
  if (!Array.isArray(rows)) {
    return { status: "refused", reason: SETTLE_REFUSED_LEDGER_PROBE_ABSENT, toolUseIds: [] };
  }
  // issue #1013：判尾行要用**过滤掉被撤回行之后**的行集。取消行当尾行会让 `trailingUnsettledToolUseRow`
  // 判 `clean` ⇒ 悬空 `tool_use` 不结清 ⇒ 宿主随后追加新用户行时 wire 上出现
  // `assistant[tool_use] → user(text)`，本地 `validateMessages` 直接 400。
  // 其余判据（`settled` 集合、`isRoundCarrier` 守卫、dedup 命中）仍看整本，**不过滤**。
  // issue #1235：尾部扫描会跳过这笔工具调用自己的成片 `tool_result` 行 ⇒ 「assistant 带 t1,t2、
  // 只落了 t1」的半结清现场不再被误判 `clean`；哪些 id 算已答由下面的整本配对判。
  const tail = trailingUnsettledToolUseRow(rows.filter((row) => row?.cancelled !== true));
  if (tail === null) return { status: "clean", toolUseIds: [] };
  // 「没有任何对应 `tool_result`」的口径 = **整本账本**（与 issue #765 判据同一条）。
  // 不用 `src/messages/rounds.js#collectToolUseIds`：那一份的语义是「最后一条 assistant 的未答 tool_use」
  // ——前缀视图（`pendingTailToolUses` 同款），账本里只要有一条晚一点的 `user[text]` 它就把早先的悬空当已答。
  const settled = new Set(allMessages(rows).flatMap((message) => blocksFor(message?.content))
    .filter((block) => block?.type === "tool_result")
    .map((block) => block?.tool_use_id));
  const dangling = tail.toolUses.map((block) => block?.id).filter((id) => !settled.has(id));
  if (dangling.length === 0) return { status: "clean", toolUseIds: [] };
  // id 不合法（空 / 非字符串）时这张桩在 wire 上也是错的 ⇒ 交给 `validateMessages` 如实报（#421 纪律 ⑤
  // 「不发明第三种兜底」同一口径），这里只把原因说明白。
  if (!dangling.every((id) => typeof id === "string" && id !== "")) {
    return { status: "refused", reason: SETTLE_REFUSED_TOOL_USE_ID_UNUSABLE, round: tail.row?.round, toolUseIds: dangling };
  }
  const round = tail.row?.round;
  // issue #811：轮号不可用 = 调用方参数错了，不是可恢复的降级 ⇒ 抛 `TypeError`（与两个内置 store
  // 的写侧守卫同一份实现）。读侧对既有档案仍宽容：那种行读得回来，只是**不参与折叠**。
  assertSafeRound("appendUserTurn", {
    runId: key,
    record: tail.row,
    detail: "that round is not the caller's argument: it is the round of the ledger row holding the"
      + " dangling `tool_use` this call is settling, and the settle row's dedupKey and seq are both"
      + " derived from it — settle it with a usable round (or settle nothing) instead",
  });
  // 同轮载体已带正文（引擎崩溃前写过 `assistant[text]` 行）时，折叠会把它当**活载体**（`isRoundCarrier`，
  // 判据里 `messages.length === 0` 那一支），我们这条结清行被并进去之后排在哪由 seq 决定，而 seq 恰恰
  // 是最不可信的那一格（`resume-manager#roundHasBodyCarrier` 那段注释：`nextMessageSeqByRound` 只数消息行）。
  // 这种轮很少见，不值得赌顺序 ⇒ 拒写，把顺序问题留给引擎的续跑复放（`answerPendingMidSequenceToolUses`）。
  if (rows.some((row) => isRoundCarrier(row, round) && messagesOfRow(row).length > 0)) {
    return { status: "refused", reason: SETTLE_REFUSED_ROUND_CARRIER_HAS_BODY, round, toolUseIds: dangling };
  }
  const recoveryRows = typeof store.listRecoveryRows === "function"
    ? await store.listRecoveryRows(key)
    : [];
  if (!Array.isArray(recoveryRows)) {
    throw new TypeError(
      "appendUserTurn: store contract violation — listRecoveryRows(key) must resolve to an array of recovery rows",
    );
  }
  // 执行证据（issue #1273）：消息账本结果行的 `tool_use_id` ∪ `tool-result-unledgered` 兜底行。
  // 旧的 `tool-executed` 恢复行已删（#1272 证明它恒是这两者的子集），这里不再读它。
  const executedToolIds = readToolResultToolUseIds(rows);
  for (const recovered of readUnledgeredToolResultRecoveryRows(recoveryRows)) {
    executedToolIds.add(recovered.toolUseId);
  }
  const toolUseIds = [...new Set(dangling)];
  // e2e C2：结清桩的身份键从被结清那条 `tool_use` 块上**原样搬**（不另分配，分配点只有
  // `src/tool-fact.js#claimForBlock` 的调用点）。同 id 多块时取首见，与上面 `toolUseIds` 的去重口径一致。
  const toolCallKeyById = new Map();
  // **首见就把 id 记上**（评审 PR #1264 P2）：同 id 多块时 `toolUseIds` 按首见去重，身份也必须跟
  // 那条首见的块走 —— 首块没 key 就**不从后块借**（借来的是后一次调用的身份，下游按 key 优先配对
  // 会把这次结清的结果归到后一条调用头上）。
  const seenToolUseIds = new Set();
  for (const block of tail.toolUses) {
    const id = block?.id;
    if (typeof id !== "string" || id === "" || seenToolUseIds.has(id)) continue;
    seenToolUseIds.add(id);
    const key = block?.erix?.toolCallKey;
    if (typeof key === "string" && key !== "") toolCallKeyById.set(id, key);
  }
  const dedupKey = `${key}:settle:${round}:${[...toolUseIds].sort().join("+")}`;
  const report = { status: "settled", round, toolUseIds, dedupKey };
  // 幂等：同一本账本反复预写（崩溃重跑、宿主重试）同 dedupKey ⇒ 只有一条结清行。
  // 幂等：同一本账本反复预写（崩溃重跑、宿主重试）同 dedupKey ⇒ 只有一条结清行。取行 id 的写法与本文件
  // 下方查 `existing` 那两行逐字同形（`message-rows.js#rowKey` 的口径，但**没有**它那个合成回退）。
  if (rows.some((row) => (row?.dedupKey ?? row?.roundKey) === dedupKey)) return { ...report, written: false };
  const record = {
    round,
    messages: [{
      role: "user",
      content: toolUseIds.map((toolUseId) => buildSettlementStubFor(toolUseId, {
        executed: executedToolIds.has(toolUseId),
        toolCallKey: toolCallKeyById.get(toolUseId),
      })),
    }],
    dedupKey,
    kind: MESSAGE_ROW_KIND,
    // 没有这一行 = `seq: undefined` ⇒ 折叠时排序键退化成 undefined，多条补行相对顺序随写序漂移。
    seq: nextMessageSeqByRound(rows).get(round) ?? 0,
    // issue #1235（半结清现场）：尾部已有一条 `tool_result` 聚合消息 ⇒ 结清桩**同页并进**它
    // （`partOf` 钉首片行 key，#421 纪律④同一口径），不自起一页——独立一页的 `tool_result`
    // 与 `assistant` 的 `tool_use` 在折叠视图里配不上，出网前会被本地校验器拒掉。
    ...(tail.aggregateKey === "" ? {} : { partOf: tail.aggregateKey }),
    ts: ts ?? new Date().toISOString(),
  };
  await store.appendRound(key, record);
  return { ...report, written: true, seq: record.seq };
}

/**
 * loadMaxRound 派生源校验（issue #157 快路径）：null/undefined/负数 → 0
 * （与全量路径 Math.max(0, 安全整数 round…) 的空 store/异常语义一致）；
 * 非 number 且非 null/undefined、或非安全整数（1.5/NaN/Infinity）→ TypeError。
 */
async function maxRoundFromProbe(store, key) {
  const probed = await store.loadMaxRound(key);
  if (probed === null || probed === undefined) return 0;
  if (typeof probed !== "number" || !Number.isSafeInteger(probed)) {
    throw new TypeError(
      "appendUserTurn: store contract violation — loadMaxRound(key) must resolve to a safe integer, null, or undefined",
    );
  }
  return Math.max(0, probed);
}

/**
 * Pre-write a user turn into a transcript store (upstream issue #97, write side
 * of the multi-turn resume contract in docs/host-consumer-contract.md).
 *
 * Hosts resuming a run must derive the round number, a unique dedupKey, the
 * record shape, and the idempotency rule themselves; this helper owns that
 * derivation so hosts call one function instead of hand-rolling the record.
 *
 * Semantics locked to existing CLI behavior (bin/cli.js / bin/repl.js):
 * - `round` reuses the existing maximum round (NOT max + 1): the engine's
 *   resume continues from `Math.max(round)` and writes its own record at the
 *   next round, so a pre-written row sharing the max round is what the loop
 *   expects. An empty store yields round 0 (seed path).
 * - `dedupKey` is namespaced `"<key>:input:<…>"`; the engine writes its own
 *   rows under `"<runId>:engine:round:<n>"`, so the namespaces never collide.
 * - Record shape: { round, messages: [{ role: "user", content: [{ type:
 *   "text", text }] }], dedupKey, roundKey: dedupKey, ts } with `ts` as an
 *   ISO-8601 string (matches every existing transcript writer).
 * - 成对可选快路径探针（issue #157，宿主 DB store 用）：`loadByDedupKey` 与
 *   `loadMaxRound` 两者都是函数时 appendUserTurn 走点查快路径——先算 dedupKey →
 *   loadByDedupKey 命中即返回（不调 loadMaxRound、不调 load）；未命中才 loadMaxRound
 *   派生 round → appendRound。快路径全程**不调用 store.load**。缺任一方法则回退现行为
 *   （全量 load），成对生效、缺一如缺二。返回形状违约抛 TypeError。
 *   内置 file store 不实现（点查对 JSONL 无意义，#160 已优化）。
 * - `written: true` 表示本次调用执行了 appendRound；不保证并发去重场景下实际落盘
 *   （store 可能吞掉并发重复写）。同 key 的追加应由宿主串行（或在宿主事务内）发起。
 * - 悬空 `tool_use` 的结清（issue #765，本文件顶部那段注释是它的完整口径）：写宿主那条 `user[text]`
 *   行**之前**，若账本尾部有一笔未闭合的工具调用（带 `tool_use` 的 assistant，其后可以跟着它
 *   自己的成片 `tool_result` 行——issue #1235 的半结清现场），且那些 id 在**整本账本**里没有任何
 *   对应 `tool_result`，先落一条 `user[tool_result]` 结清行（`kind: "message"` + 现取 `seq`，块 = #421
 *   那张桩；尾部已有结果页时该行带 `partOf` 同页并进聚合消息，不自起孤儿页）。
 *   没有悬空时不写这一行，返回形状与今天逐字相同；有悬空时返回值多一个 `unsettledToolUses`，
 *   `status` 只有 `settled` / `refused` 两种——**拒写也要出声**（原因在 `reason` 里），本函数不静默。
 *   探针快路径（上条）要读消息账本只能走 `loadRawRows`；执行证据 = 消息账本里的 `tool_result` 行 ∪
 *   可选 `listRecoveryRows` 里的 `tool-result-unledgered` 兜底行（issue #1273：旧 `tool-executed` 恢复行已删）；
 *   三根消息探针都没有的宿主 ⇒ `reason:
 *   "ledger_probe_absent"`，既不静默也不退回去整本读一次。
 *   **例外（issue #811）**：账本尾行的 `round` 不是安全整数时不返回 `refused`，而是**抛 `TypeError`**
 *   （点名入口 / 哪一行 / 收到的值与类型）——那是调用方交进来的行不合法，不是可恢复的降级。
 *
 * ⚠ 两个坑（issue #213 R4 实测，都是**静默**退化）：
 *   1. 本块必须紧贴 `export async function appendUserTurn`——它曾经孤悬在
 *      `maxRoundFromProbe` 的文档块之上，导致 appendUserTurn 在 `.d.ts` 里全是推断值
 *      （`store: any`、`round: any`）而编译一个错也不报；
 *   2. 下面两个内联类型字面量里不得出现**独占一行的 `//` 注释**（TypeScript 的 JSDoc
 *      类型解析器直接放弃整个参数类型），行尾 `//` 才安全。
 *
 * @param {{
 *   load: (key:string) => Promise<object[]>,
 *   appendRound: (key:string, record:object) => Promise<unknown>,
 *   loadByDedupKey?: (key:string, dedupKey:string) => Promise<object|null|undefined>, // 可选快路径探针，issue #157
 *   loadMaxRound?: (key:string) => Promise<number|null|undefined>,                     // 与上者成对生效
 *   loadRawRows?: (key:string) => Promise<object[]>,                                   // 可选，仅 #765 结清悬空 tool_use 时读（未折叠行；快路径唯一的账本来源）
 *   listRecoveryRows?: (key:string) => Promise<object[]>                               // 可选，执行证据读口（与恢复路径同口径）
 * }} store
 * @param {{
 *   key: string,               // transcript key (runId / session id)
 *   text: string,              // user message text
 *   messageId?: string|number, // stable id → stable dedupKey → idempotent reruns
 *   ts?: string,               // ISO timestamp override (defaults to now)
 *   mode?: "row"|"pending"     // 缺省 "row"（旧行为：写 `(round,seq)` 的 message 行，复用 max round）；
 *                              // "pending" = 方案 C 收件（写 input-pending 事件，不碰轮号，需 store.appendEvent）
 * }} options
 * @returns {Promise<{
 *   key: string,
 *   dedupKey: string,
 *   round: number,
 *   written: boolean,      // true = 本次调用执行了 appendRound（见上文「并发去重」条）
 *   record?: object,       // existing record when written === false
 *   unsettledToolUses?: {  // 仅当账本里有悬空 `tool_use` 时出现（#765）；没悬空时返回形状与今天逐字相同
 *     status: "settled" | "refused",
 *     written?: boolean,   // settled：true = 本次写了结清行；false = 同 dedupKey 的行已在账本里（幂等重跑）
 *     round?: number,      // 被结清的那一轮（= 悬空 assistant 所在轮）
 *     toolUseIds?: string[],
 *     dedupKey?: string,   // `<key>:settle:<round>:<排序后的 id>`
 *     reason?: string      // refused 的成因，三条取值见文件顶部 SETTLE_REFUSED_*（轮号不可用那格已改成抛 `TypeError`）
 *   }
 * }>
 */
export async function appendUserTurn(store, { key, text, messageId, ts, mode } = {}) {
  if (store === null || typeof store !== "object"
    || typeof store.load !== "function"
    || typeof store.appendRound !== "function") {
    throw new TypeError("appendUserTurn: store with load/appendRound is required");
  }
  if (typeof key !== "string" || key === "") {
    throw new TypeError("appendUserTurn: key must be a non-empty string");
  }
  if (typeof text !== "string" || text.trim() === "") {
    // 仅空白（空格/换行/制表符）同样拒绝；写入记录仍用原文 text。
    throw new TypeError("appendUserTurn: text must be a non-empty string");
  }
  if (messageId !== undefined && messageId !== null
    && typeof messageId !== "string" && typeof messageId !== "number") {
    throw new TypeError("appendUserTurn: messageId must be a string, a number, or omitted");
  }

  // ── issue #1277（阶段 3-b，方案 C）：宿主**只收件**分支 ────────────────────────────────
  // `mode: "pending"` ⇒ 不分配 `(round, seq)`、不碰 `messages`、不结算悬空 `tool_use`（结清是引擎物化
  // 时的事，宿主看不到引擎私有状态），只往 `events` 通道追加一行 `input-pending`（幂等键绑 `extId`）。
  // 引擎在「结清崩溃现场之后、开新轮之前」把它物化成 message 行（`round = 新轮, seq = 0, origin: "host"`）。
  // 缺省（`"row"` / 未传）走下方旧行为，逐字不变 ⇒ golden 基线与既有宿主零回归。
  if (mode === "pending") {
    if (typeof store.appendEvent !== "function") {
      throw new TypeError(
        "appendUserTurn: mode \"pending\" requires store.appendEvent (input-pending events, issue #1277)",
      );
    }
    // issue #1277（评审 P3）：空 `messageId` 会写成 `extId: ""`，而解码器拒收空 extId 的待办事件 ⇒ 这句
    // 永不投影/物化却返回 `written:true, pending:true`。在**写入口**就拒（点名 appendUserTurn / messageId），
    // 不写出去。一次性匿名 id 只给「未传 messageId」，不给空串。
    if (messageId === "") {
      throw new TypeError(
        "appendUserTurn: messageId must not be an empty string when mode is \"pending\" (an empty extId would decode as a pending input that is never projected or materialised, issue #1277)",
      );
    }
    // `extId` = 宿主 messageId（run 内唯一，§2.1 的 UNIQUE (key, ext_id)）；缺省生成一次性 id。
    const extId = messageId === undefined || messageId === null
      ? `anon-${randomUUID()}`
      : String(messageId);
    const received = await appendUserInputPending(store, { key, extId, text, ts });
    // `round` 无轮号可报（收件不碰轮号）⇒ `null`；`dedupKey` 复用事件键供宿主去重；新增 `pending`/`extId`。
    return {
      key,
      dedupKey: received.eventKey,
      extId: received.extId,
      pending: true,
      round: null,
      written: received.written,
      record: received.record,
    };
  }

  // dedupKey 派生不依赖 store，快/慢路径共用（#157：快路径须先于任何读取算出）。
  const dedupKey = messageId === undefined || messageId === null
    // 无稳定 id：时间戳 + 随机段，保持与既有 CLI 格式兼容（每次调用唯一）。
    ? `${key}:input:${String(Date.now())}:${randomUUID()}`
    // 有稳定 id：dedupKey 稳定 → 崩溃/重跑天然幂等，可重复调用。
    : `${key}:input:${String(messageId)}`;

  // 成对可选快路径（#157）：两探针齐备才生效，全程不调 store.load。
  if (typeof store.loadByDedupKey === "function"
    && typeof store.loadMaxRound === "function") {
    const hit = await store.loadByDedupKey(key, dedupKey);
    if (hit !== null && hit !== undefined) {
      if (typeof hit !== "object") {
        throw new TypeError(
          "appendUserTurn: store contract violation — loadByDedupKey(key, dedupKey) must resolve to a record object, null, or undefined",
        );
      }
      // 命中即返回：不调 loadMaxRound、不调 load。existing.round 非法时罕见
      // 回落 loadMaxRound 派生（与全量路径 existing.round 非法回落 max 对齐）。
      return {
        key,
        dedupKey,
        round: Number.isSafeInteger(hit.round) ? hit.round : await maxRoundFromProbe(store, key),
        written: false,
        record: hit,
      };
    }
    // 未命中：loadMaxRound 派生 round → **先结清悬空 `tool_use`**（#765）→ appendRound。
    const probeRound = await maxRoundFromProbe(store, key);
    // 快路径全程不调 `store.load`（#157 的契约，上面文档块里钉着），所以账本行只能来自第三根探针
    // `loadRawRows`（#714 为同一件事加的那根）。探针缺席 ⇒ **拒写并出声**（返回值里点名原因），
    // 绝不退回去整本读一次，也绝不静默把悬空留在账本里。
    const settle = await settleUnsettledToolUses(store, key,
      // issue #1013（验收评审必修①）：快路径拿到的是**原始行**，撤回标记还没投影到目标行上
      // （标记是旁边一条 `kind:"cancel"` 行）⇒ 不先投影的话 `settleUnsettledToolUses` 的
      // `cancelled !== true` 过滤对这条目标行无效，被撤回的行仍会被当尾行 ⇒ 悬空 `tool_use` 被误判
      // 成 clean、不写结清行 ⇒ 宿主随后追加新用户行时 wire 上 `assistant[tool_use] → user(text)` 本地 400。
      // 慢路径（`store.load`）本身已折过（标记已投影、标记行已吃掉），重复投影是幂等空操作。
      typeof store.loadRawRows === "function" ? projectCancelledRows(await store.loadRawRows(key)) : undefined, ts);
    const probeRecord = {
      round: probeRound,
      messages: [{ role: "user", content: [{ type: "text", text }] }],
      dedupKey,
      roundKey: dedupKey,
      ts: ts ?? new Date().toISOString(),
    };
    await store.appendRound(key, probeRecord);
    return {
      key,
      dedupKey,
      round: probeRound,
      written: true,
      ...(settle.status === "clean" ? {} : { unsettledToolUses: settle }),
    };
  }

  // 现行为（全量 load）：以下逻辑与 #157 之前逐行一致。
  const loaded = await store.load(key);
  if (!Array.isArray(loaded)) {
    throw new TypeError(
      "appendUserTurn: store contract violation — load(key) must resolve to an array of records",
    );
  }
  // issue #1298：内置 `load()` 会把未物化待办投影成 `maxRound+1` 的**伪行**（#1277 C3，
  // `projectPendingInputs`）。探针快路径读的是原始行（`loadMaxRound` / `loadRawRows`），伪行
  // 天然进不来；这条全量路径不剥就连吃两处：① 伪行把 max round 抬高 ⇒ 宿主行落到 `maxRound+1`，
  // 而引擎从 max round 续起、其自身记录要落在下一个 round ⇒ 撞车；② 尾行判据把伪行当成已落位的
  // `user[text]` ⇒ #765 的悬空 `tool_use` 被误判成已答，不写结清行（宿主行落盘后 wire 上本地 400）。
  // 判据与投影侧同源、也与占用判据同口径（`src/loop/run-start-guard.js`）：只排 Symbol 哨兵
  // `PENDING_PROJECTION_MARKER`，**不排 `pending: true`**——内置 `appendRound` 不拒额外字段，
  // 真实账本行也可能带它（排它会把真实行当伪行 ⇒ round 倒退）。
  const records = loaded.filter((record) => record?.[PENDING_PROJECTION_MARKER] !== true);
  // 与既有 CLI 对齐：round 复用现有最大 round（引擎 resume 从最大 round 续起，
  // 其自身记录落在下一个 round）；空 store 时为 0（种子路径）。
  const round = Math.max(
    0,
    ...records.map((record) => (
      Number.isSafeInteger(record?.round) ? record.round : 0
    )),
  );
  const existing = records.find(
    (record) => (record?.dedupKey ?? record?.roundKey) === dedupKey,
  );
  if (existing !== undefined) {
    return {
      key,
      dedupKey,
      round: Number.isSafeInteger(existing.round) ? existing.round : round,
      written: false,
      record: existing,
    };
  }

  // #765：宿主那条 `:input:` 行落盘**之前**先结清。这里复用已经拿到的 `records`，不重读一次 store。
  const settle = await settleUnsettledToolUses(store, key, records, ts);

  const record = {
    round,
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    dedupKey,
    roundKey: dedupKey,
    ts: ts ?? new Date().toISOString(),
  };
  await store.appendRound(key, record);
  return { key, dedupKey, round, written: true, ...(settle.status === "clean" ? {} : { unsettledToolUses: settle }) };
}
