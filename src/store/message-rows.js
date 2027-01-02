// 消息行（「一条消息一落盘」）的读侧折叠 —— 工单 261021「存储架构收敛第一刀」。
//
// 背景：改造前一轮的全部正文只在**轮记录**落盘时写一次（`src/loop/orchestrator.js` 的
// `messages.slice(roundStart)`），于是「模型已经看到、档案里还没有」的窗口覆盖整轮：工具执行期
// 崩溃 ⇒ 本轮 assistant 正文与已完成的工具结果全丢，恢复只能退回 run snapshot 的整坨 `messages`
// 副本，而那份副本与档案里的正文会在下一次恢复时**各喂一遍**（实测模型看到 2 遍）。
//
// 现在：一条消息一成型就写一条 `kind: "message"` 行（`dedupKey = <runId>:msg:<round>:<seq>`，
// `seq` 轮内从 0 单调递增；写侧在 `src/loop/orchestrator.js#appendMessageRowToTranscript`），
// 轮记录只留元数据、不再写 `messages`。**宿主可见形状不能变** ⇒ `store.load()` 在返回前把消息行
// 折回轮行（本模块），于是 `records.flatMap(record => record.messages ?? [])` 的语义
// （`src/loop/resume-manager.js#restoreResume` 重建上下文的唯一口径、`src/display/projection.js`
// 与 `bin/final-guard-support.js` 的读法）与改造前逐字一致。
//
// 折叠口径（三条，缺一不可）：
// 1. **分组**：按顶层 `round` 分组；组内按 `seq` 升序（`seq` 相同则按落盘先后）拼接 `messages`。
// 2. **载体**：拼回**轮行**——该轮里 key 以 `:round:<n>` 或 `:round:<n>:resume` 结尾的非消息行
//    （引擎轮记录 `<runId>:engine:round:<n>`、宿主默认键 `<runId>:round:<n>`、resume 预落盘行
//    `<runId>:engine:round:<n>:resume`，方向提示正文的载体守卫就钉在最后这一种）。
//    **没有载体行**（崩溃在轮行落盘之前）⇒ 消息行**原样留在数组里**，一个字节都不改：
//    `flatMap(record.messages)` 仍然拼出模型当时该看到的序列，这就是「崩溃点矩阵」用例的判据。
// 3. **老账本原样透传**：整个数组里没有可折叠消息行 ⇒ 直接返回**入参本身**（同一个引用、同一批
//    对象），不复制不改写 ⇒ 改造前的账本（轮行自带 `messages`、没有消息行）读出来逐字不变。
//
// 轮号不可用的行（issue #811）：**两条折叠同一条口径 —— 那个轮号不参与折叠**。`round` 不是安全整数
// 的行（宿主驱动把整型列返回成字符串、手写行、小数轮号…）：`foldMessageRows` 从分组那一刻就跳过
// 它（既不当载体也不被吸进载体，原样留在数组里），`foldLedgerMessages` 也不给它猜一个轮号（旧口径
// 填 `0` ⇒ 那一行的消息被挂到 round 0 那一组，由轮号推的东西全跟着错）。两条都不**丢**内容
// （读侧对既有档案宽容，#729 是契约明文），只是不再让一个不可用的轮号冒充事实：分片的 `partOf`
// 拼接按 **key**（那是正文装配，与轮号无关），折出来的那条消息取**首片那一行**的轮号 —— 坏轮号既
// 冒充不了自己那一轮，也污染不了它并入的那一轮。写侧已把这种行拒在账本外
// （`src/store/transcript-dedup.js#assertSafeRound`，抛 `TypeError` ⇒ 宿主映射 4xx）。
//
// 两个刻意的设计约束：
// · **只有带 `seq` 的消息行参与折叠**。宿主经 `src/store/append-user-turn.js` 写的 `:input:` 行
//   同样携带正文（行形状统一，投影可一视同仁；但它**不带** `kind: "message"`，因为 `appendUserTurn` 不写这个字段），但没有引擎的轮内序号、也就没有排序
//   依据；更硬的理由是 `appendUserTurn` 的幂等判据是「`store.load()` 里能看见自己那条 dedupKey」，
//   被折叠吸走就会重复追加同一轮追问。
// · **`partOf`**：一条逻辑消息的分片（一轮的多个 `tool_result` 改造前是同一条 user 消息的多个
//   content block，现在每个结果一成型就写一行）。分片行按 `seq` 接在 `partOf` 指认的那条消息后面，
//   拼回**同一条**消息 ⇒ 折叠后的 `messages` 与改造前那条聚合消息深比较相等。
//
// 折叠层挂在哪：两个内置 store 的 `load()`（`src/store/file.js`、`src/store/memory.js`）在
// `loadRecords` 之后调用本模块。`loadByDedupKey` / `loadMaxRound` 两个点查探针**不折叠**
// （它们是对原始行的探针，`appendUserTurn` 快路径要的正是「这条 key 在不在」）。
import { isDeepStrictEqual } from "node:util";
// issue #1279（store v2 阶段 3-c）：载体选择不再只认数组位置，多载体同轮时按 `append_seq` 决胜。
import { readAppendSeq } from "./append-seq.js";

/** 消息行的 `kind` 字面值。 */
export const MESSAGE_ROW_KIND = "message";

/**
 * 取消标记行的 `kind`。**与 `cancel-user-turn.js#CANCEL_ROW_KIND` 同值**：两边各自声明字面量、
 * 不互相 import（互相 import 会成环），改值时**两处一起改**。
 */
export const CANCEL_ROW_KIND = "cancel";

/**
 * 读侧投影（issue #1013）：把「同账本里的取消标记行」还原成目标行上的 `cancelled: true`，
 * 并把标记行本身从输出里**吃掉**（它只用于记账，不进任何模型视图）。
 *
 * - 第一趟扫 `kind === CANCEL_ROW_KIND` 且 `targetKey` 是非空字符串的行 ⇒ 收进集合；
 * - **集合为空 ⇒ 返回入参本身（同一引用）**：老账本零改写，与 `foldMessageRows` 既有承诺一致；
 * - 否则标记行不吃进输出，`(dedupKey ?? roundKey)` 命中集合的行 ⇒ `{ ...record, cancelled: true }`，
 *   其余原样。幂等：对输出再跑一次，标记行已被吃掉 ⇒ 集合空 ⇒ 返回同一引用。
 *
 * `cancelled` 是**读侧投影字段**：只在真取消时出现，绝不写 `false`，绝不进 payload。
 *
 * @param {Array<object>} records
 * @returns {Array<object>} 命中取消时是新数组，否则**入参同一引用**
 */
export function projectCancelledRows(records) {
  if (!Array.isArray(records)) return records;
  const cancelledTargets = new Set();
  for (const record of records) {
    if (record?.kind === CANCEL_ROW_KIND
      && typeof record.targetKey === "string" && record.targetKey !== "") {
      cancelledTargets.add(record.targetKey);
    }
  }
  if (cancelledTargets.size === 0) return records; // 老账本：同一引用，一个字节都不改
  const projected = [];
  for (const record of records) {
    if (record?.kind === CANCEL_ROW_KIND) continue; // 标记行不吃进输出
    const key = record?.dedupKey ?? record?.roundKey;
    if (key !== undefined && cancelledTargets.has(key)) {
      projected.push({ ...record, cancelled: true });
    } else {
      projected.push(record);
    }
  }
  return projected;
}

/**
 * 可折叠的消息行：`kind === "message"` 且带轮内序号 `seq` 且带非空 `messages`。
 * @param {any} record
 * @returns {boolean}
 */
export function isFoldableMessageRow(record) {
  return record?.kind === MESSAGE_ROW_KIND
    && Number.isSafeInteger(record.seq)
    && Array.isArray(record.messages)
    && record.messages.length > 0;
}

/** 参与了消息行写入的行（含没有 `seq` 的宿主 `:input:` 行）——仅用于诊断/文档口径。
 * @param {any} record
 * @returns {boolean}
 */
export function isMessageRow(record) {
  return record?.kind === MESSAGE_ROW_KIND;
}

const rowKey = (record) => {
  const key = record?.dedupKey ?? record?.roundKey;
  return typeof key === "string" ? key : "";
};

/**
 * 这一行能不能当该轮的载体（正文挂回它身上）。口径见文件头第 2 条。
 *
 * **模块内导出、刻意不进 `src/index.js`**（issue #729）：`src/loop/resume-manager.js` 的定锚探针
 * （`firstSliceRowKeyOf`）必须用**同一个**判据回答「这一轮有没有载体」，否则两处各写一遍
 * `endsWith(":round:<n>")`，载体形态一改就只剩一处跟着改。宿主面仍然只有 `foldMessageRows`
 * （`src/index.js` 那句注释没变）：载体形态属于实现口径，宿主不该依赖它。
 * @param {any} record
 * @param {number} round
 * @returns {boolean}
 */
export function isRoundCarrier(record, round) {
  const key = rowKey(record);
  if (key === "") return false;
  return key.endsWith(`:round:${String(round)}`) || key.endsWith(`:round:${String(round)}:resume`);
}

/** 把分片行的 content blocks 接到目标消息后面；目标消息是浅拷贝，不改动入参行。
 * @param {object} target
 * @param {object} part
 * @returns {object}
 */
function mergePartIntoMessage(target, part) {
  const targetContent = Array.isArray(target.content) ? [...target.content] : [target.content];
  const partContent = Array.isArray(part.content) ? part.content : [part.content];
  return { ...target, content: [...targetContent, ...partContent] };
}

/**
 * 把**已排好序**的账本行拼成「一条逻辑消息一项」的序列（issue fix-261201-06：折叠侧与读侧共用的
 * **同一份定义**）。
 *
 * 为何要抽出来：`partOf` 行是**同一条逻辑消息的分片**，不是独立消息。折叠侧（`foldMessageRows`）
 * 早就按 `partOf` 合片，但读侧 `recall_read` 的逐字模式曾经自己 `flatMap(row.messages)` 拼物理项
 * ⇒ 截断会切在一条逻辑消息的**中间**（`tool_use` 在、它的 `tool_result` 只剩第一片，模型看到一条
 * 看起来成功的残缺工具结果）。读侧要按逻辑消息做原子截断，就必须用**同一个**装配口径，不能再抄一份。
 *
 * 口径（与 `foldMessageRows` 内层循环逐字一致，也即 `foldLedgerMessages` 的口径）：
 *  - 入参 `records` **必须由调用方排好序**（同一 `partOf` 组内按 `seq`、组间按首片 `seq`；
 *    `seq` 相同按落盘先后）——本函数不排序，只按给定顺序装配；
 *  - `parts` 只登记**整行首片**的 key（`rowKey` = `dedupKey` ?? `roundKey`）：分片行的 key **不入表**，
 *    所以 `partOf` 只认首片（issue #430 那条陷阱，链式 `partOf` 一律落空、每片自起一条消息）；
 *  - `partOf` 命中已登记的首片 **且该行只有一条消息** ⇒ 把它的 content 接到目标消息后面
 *    （`mergePartIntoMessage`，分片行自己不占一项）；分片**不经 `decorateMessage`**（与折叠侧一致：
 *    stamp 只打在该行自己 push 的消息上）；
 *  - 其余行（无 `partOf` / 寻址落空 / 一行多条消息）⇒ 每条消息各成一项，并把该行 key 登记为目标。
 *
 * @param {Iterable<any>} records 已排序的账本行（读 `messages` / `partOf` / `dedupKey` ?? `roundKey`）
 * @param {(row: any, message: any, index: number) => any} [decorateMessage] 逐条改写钩子
 *   （折叠侧用它 stamp `ts` 与稳定位置）；缺省原样交出
 * @returns {any[]} 逻辑消息序列（一条逻辑消息一项）
 */
export function assembleLogicalMessages(records, decorateMessage) {
  /** @type {any[]} */
  const messages = [];
  /** @type {Map<string, number>} partOf 目标行 key → messages 里的下标 */
  const parts = new Map();
  for (const row of Array.isArray(records) ? records : []) {
    const rowMessages = Array.isArray(row?.messages) ? row.messages : [];
    const key = rowKey(row);
    const partOf = typeof row.partOf === "string" ? row.partOf : "";
    const partTargetIndex = partOf === "" ? -1 : parts.get(partOf) ?? -1;
    if (partTargetIndex >= 0 && rowMessages.length === 1) {
      // 分片：接到它指认的那条消息后面（分片行自身不出现在正文里，也不被 decorate）
      messages[partTargetIndex] = mergePartIntoMessage(messages[partTargetIndex], rowMessages[0]);
      continue;
    }
    if (key !== "") parts.set(key, messages.length);
    for (let index = 0; index < rowMessages.length; index += 1) {
      messages.push(decorateMessage ? decorateMessage(row, rowMessages[index], index) : rowMessages[index]);
    }
  }
  return messages;
}

/**
 * 给折出来的一条消息补上**它那一行**的 `ts`（issue #439 A）。
 *
 * 病根：写侧每条消息落盘时都带行级 `ts`（`orchestrator.js#appendMessageRowToTranscript` 的
 * `ts: new Date().toISOString()`），但折叠只把 `messages` 拼回载体行 ⇒ 消息成型时刻**丢了**，
 * 而载体行的 `ts` 是**轮行**落盘时刻。宿主拿 `load()` 做时间线/延迟分析时，被折叠过的消息没有
 * 时间戳。
 *
 * 口径（与 #430「锚点钉在首片」同向）：`ts` = 该逻辑消息**首片行**的 `ts`。分片合并只加 content、
 * 不改首片已经写上的 `ts`（`mergePartIntoMessage` 的浅拷贝已经保住它）；行上没有 `ts`（手写行 /
 * 不落 `ts` 的宿主 store）⇒ **缺键**，不写 `undefined`、不猜值。
 * 已有 `ts` 的消息不改写（幂等：同一份账本折两次不会把时间戳推后）。
 *
 * @param {any} message
 * @param {any} row
 * @returns {any}
 */
function stampRowTs(message, row) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return message;
  if (typeof message.ts === "string" && message.ts !== "") return message;
  const ts = typeof row?.ts === "string" ? row.ts : "";
  return ts === "" ? message : { ...message, ts };
}

/**
 * 轮载体行（非 `kind:"message"` 的行）的 `msg_seq` **基址**：载体行的地址是 `基址 + 行内下标`。
 *
 * 为何要基址（命名空间）：同一条轮的 `load()` 输出里可以**同时**有轮载体行（引擎控制正文）与
 * 消息行（#969 那轮真缺陷的现场就是这个）。若两边都用小整数（`row.seq` vs 行内下标），它们会在
 * 同一轮里撞车：消息行 `seq=0` 与载体行 `messages[0]` 都是 `(round, 0)` ⇒ 两个 ref 指向同一条消息，
 * 另一个只能 invalid/stale（实测：载体那条长 23 字的 ref 被消息行里 22 字的正文抢走 ⇒ 「越界」）。
 * 消息行用 `row.seq`（账本上报出来的数，不改），所以把命名空间开在载体侧：`[0, BASE)` 属于消息行的
 * `seq`，`[BASE, BASE + messages.length)` 属于载体行的下标 ⇒ 同轮内两区间不相交，地址天然唯一。
 * 基址不依赖同轮里还有哪些行 ⇒ 不破坏稳定性（同轮追加行、消息行折进载体都不改既有地址）。
 */
export const MSG_SEQ_CARRIER_BASE = 2 ** 31;

/**
 * 一行里的第 `index` 条消息的**稳定位置**（`round_no` + `msg_seq`）——stamp 侧（`stampRowPosition`）
 * 与读侧（`messageRowPosition`，`recall_ask` / `recall_read` 的生成与回验都走它）共用的**单一定义**，
 * 两侧地址不可能对不上。取不到稳定位置 ⇒ `null`（不猜值）。
 *
 * `round_no` + `msg_seq` 合起来是**本轮内稳定**的消息地址（issue #261127-15：`recallEvidence`
 * 的行主键），两个分量都只取**行上的不可变位置**：
 *  - `round_no` = 该行所属的轮（`row.round`）；
 *  - `msg_seq` 按行种类取（两套区间不相交，见 `MSG_SEQ_CARRIER_BASE`）：
 *    · 消息行（`kind === "message"`）⇒ `row.seq`：每轮计数器（`nextMessageSeqByRound`）落一次就
 *      不再变，`appendRound` / 消息行的同键异 payload 还会抛 ⇒ 位置不可变；
 *    · 轮载体行（以及老账本自带正文的轮行）⇒ `MSG_SEQ_CARRIER_BASE + 该消息在**该行自己的**
 *      `row.messages` 里的下标：载体行一次写入（`appendRound` 同键异 payload 会抛）⇒ 行不可变
 *      ⇒ 下标稳定（基址只是个命名空间标签，稳定性的载体仍是那个不可变下标）。
 *
 * **一轮里只有一套门牌号**（这条不变量是行主键能当证据地址的前提）：载体行自带正文与消息行**不会**
 * 同时出现在同一轮——两个写者都拒绝那种形状：引擎的续跑锚点在「载体已带正文」时**不给锚点**
 * （`docs/host-consumer-contract.md` 的 issue #729 段，`resume-manager` 同口径），宿主侧
 * `appendUserTurn` 直接拒写（`SETTLE_REFUSED_ROUND_CARRIER_HAS_BODY`）。所以载体行的下标 0..k-1
 * 与消息行的 `seq` 不会撞号。真要撞（宿主手写行，越界用法），两套口径会给出同一个
 * `(round_no, msg_seq)` 指向两段不同正文——那种账本不在契约面内，且 `appendRound` 的同键异 payload
 * 判据会先把它拦在落盘之前。
 *
 * ⚠ 两者都**不是**「折完之后在 `messages[]` 里的下标」——那个下标会随同轮再落消息行、随消息行被
 * 折进载体而漂（#973 当初正是为躲它才改用内容寻址）；这里取的是**行上的**位置，折进载体仍是同一个值。
 *
 * 不可寻址的形状 ⇒ `null`：行没有可用轮号；消息行缺整数 `seq`（宿主手写的 `:input:` 那类行）。
 *
 * **`row_key` 是地址的第三个分量，不是装饰**（copilot 复审判 REJECT 抓到的唯一性缺口）：
 * `msg_seq` 只在**一行之内**唯一，跨行会撞——同一轮里引擎会为不同 control slot 各写一条带正文的行
 * （`…:engine:round:<n>:resume` / 判官 / 方向提示），它们的 `messages[0]` 都算成
 * `MSG_SEQ_CARRIER_BASE + 0`；`row.seq` 也没有上界（`seq = 2**31` 会撞上载体基址）。所以地址是
 * `(round_no, row_key, msg_seq)`：`row_key` 是该行的**不可变身份**（`appendRound` 按它去重、同键异
 * payload 会抛），`msg_seq` 只是行内位置。三者合起来才唯一。
 *
 * @param {any} row
 * @param {number} index 该消息在 `row.messages` 里的下标（载体行按它取位置）
 * @returns {{ round_no: number, row_key: string, msg_seq: number } | null}
 */
function positionOfRowMessage(row, index) {
  const roundNo = Number.isSafeInteger(row?.round) ? row.round : undefined;
  if (roundNo === undefined) return null;
  const key = rowKey(row);
  if (key === "") return null;
  if (row?.kind === MESSAGE_ROW_KIND) {
    return Number.isSafeInteger(row.seq) ? { round_no: roundNo, row_key: key, msg_seq: row.seq } : null;
  }
  return Number.isSafeInteger(index)
    ? { round_no: roundNo, row_key: key, msg_seq: MSG_SEQ_CARRIER_BASE + index }
    : null;
}

/**
 * 给折出来的一条消息 stamp **本轮内的稳定位置** `round_no` + `msg_seq`（口径见
 * `positionOfRowMessage`）。与 `stampRowTs` 同族、同一处调用点、同一纪律：
 * **已有** `round_no` + `msg_seq`（都是整数）的消息**不改写**——幂等，且让前一次折叠 stamp 过、
 * 又被宿主持久化进载体的消息在再折叠时保住原地址（否则同一段正文折一次换一套门牌号）。
 * 位置取不到（见 `positionOfRowMessage`）⇒ **缺键**，不写 `undefined`。
 *
 * @param {any} message
 * @param {any} row 该消息所在的那一行（位置的唯一来源）
 * @param {number} index 该消息在 `row.messages` 里的下标
 * @returns {any}
 */
function stampRowPosition(message, row, index) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return message;
  if (Number.isSafeInteger(message.round_no) && Number.isSafeInteger(message.msg_seq)
    && typeof message.row_key === "string" && message.row_key !== "") return message;
  const position = positionOfRowMessage(row, index);
  return position === null
    ? message
    : { ...message, round_no: position.round_no, row_key: position.row_key, msg_seq: position.msg_seq };
}

/**
 * 读侧口径：这一行第 `index` 条消息的稳定位置。**优先**读消息上已有的 `round_no` / `msg_seq`
 * （`foldMessageRows` stamp 上去的，或宿主把折好的正文持久化进载体后留下的），没有再按
 * `positionOfRowMessage` 从行上派生（手写行 / 没经过内置折叠的 store）。
 *
 * 生成侧（`collectRoundMessagesInRange`）与校验侧（`recall_read` 的 evidence 模式）**都**用它 ⇒
 * 同一条消息在两侧算出的地址逐字相同，这是「折行不变性」的实现前提。
 *
 * @param {any} message
 * @param {any} row
 * @param {number} index
 * @returns {{ round_no: number, row_key: string, msg_seq: number } | null}
 */
export function messageRowPosition(message, row, index) {
  if (message !== null && typeof message === "object" && !Array.isArray(message)
    && Number.isSafeInteger(message.round_no) && Number.isSafeInteger(message.msg_seq)
    && typeof message.row_key === "string" && message.row_key !== "") {
    return {
      round_no: /** @type {number} */ (message.round_no),
      row_key: message.row_key,
      msg_seq: /** @type {number} */ (message.msg_seq),
    };
  }
  return positionOfRowMessage(row, index);
}

/**
 * 读侧折叠：把 `kind: "message"` 行的正文按轮拼回轮行。
 * 无消息行时返回入参本身（老账本零改写）。
 *
 * **公共 API（issue #401，`src/index.js` 导出）。** 宿主自研 `TranscriptStore` 时，`load()` 必须在
 * 返回前跑一遍本函数——契约「落盘行形状 ≠ `load()` 之后的形状」那一节的要求，在此之前宿主只能
 * 自己重写一套（而重写的那套正是 #353 / #401 两份事故的根因）。
 *
 * 入参是 **`load()` 级别的原样行**：`appendRound` 收到什么形状，就喂什么形状（`round` 分组、
 * `kind: "message"` + `seq` 排序、`partOf` 分片）。出参是**折叠后的形状**——与「一条消息一落盘」
 * 改造前（0.22 及更早）的账本 `load()` 逐字一致，于是 `records.flatMap((record) => record.messages ?? [])`
 * 仍然拼出模型当时该看到的序列。老账本（轮行自带正文、没有消息行）原样透传：**同一个引用、
 * 同一批对象**，不复制不改写。
 *
 * **幂等**：`foldMessageRows(foldMessageRows(rows))` 与 `foldMessageRows(rows)` 逐字相等。
 *
 * **逐条 `ts`（issue #439）**：折叠出的每条逻辑消息带 `ts`，取值是**该消息首片行**的 `ts`
 * （见 `stampRowTs`；分片只追加 content、不改写首片写上的戳）。行上没有 `ts`（手写行 / 不落 `ts`
 * 的宿主 store）⇒ 该消息**没有 `ts` 键**。宿主拿它做时间线/延迟分析——载体行自己的 `ts` 是
 * **轮行**落盘时刻，不是这条消息成型的时刻。
 *
 * **逐条稳定位置 `round_no` + `msg_seq`（issue #261127-15）**：同一处调用点还 stamp 上**本轮内稳定**的
 * 消息地址（见 `stampRowPosition` / `positionOfRowMessage`：消息行取 `row.seq`，轮载体行取该消息在
 * **该行自己的** `messages` 里的下标——两者都是**行上的不可变位置**，不是折完之后在 `messages[]` 里的
 * 下标）。它是 `recallEvidence` 的行主键；行上取不到稳定位置（无轮号 / 消息行缺整数 `seq`）⇒ **缺键**。
 *
 * **守卫（载体已带这一轮的正文 ⇒ 该轮跳过）**：某轮载体行的 `messages` 已经等于从该轮消息行折出来的
 * 正文（逐字段深比较相等）时，这一轮的消息行被当作**重复副本**丢弃，不再往里拼一次。这就是宿主
 * 「两份都留」（折好的载体 + 原始消息行）时唯一安全的读法：再折一遍不会让同一轮正文翻倍。
 * 引擎的 resume 路径也靠这条规则免疫（`src/loop/resume-manager.js` 会对 `store.load()` 的返回值
 * 再折一次，宿主折不折都能拿到同一份时间线）。
 *
 * **这条守卫对逐条 `ts` 是盲的（issue #439 升级现场，`withoutJournalTs`）**：比较两侧都先剥掉
 * 消息上的信封 `ts`。守卫判的是「**同一段正文**是否已经折过」——`ts` 答的是「这条消息什么时候
 * 落盘」，不是「这段正文是什么」，让信封字段参与比较就等于让**折叠实现的时间戳口径**参与正文
 * 身份：上一版（≤0.24.0 或宿主自研折叠）折出来的载体里消息**没有** `ts`，而原始消息行有 ⇒
 * 逐字段比较判不等 ⇒ 同一轮正文拼第二遍（实测 2 条变 4 条：`assistant+user+assistant+user`，
 * 正是 #401 R3 治过的坏形状）。所以升级现场（旧载体 + 新消息行）必须仍然判「已折过」。
 *
 * @template {{ round?: number, seq?: number, kind?: string, partOf?: string, messages?: object[] }} T
 * @param {T[]} records
 * @returns {T[]}
 */
export function foldMessageRows(records) {
  if (!Array.isArray(records)) return records;
  // 投影先行（issue #1013）：纯宿主驱动账本恒 foldable===0，投影放在早退之后会静默失效，必须先做。
  // 无取消标记时 projectCancelledRows 返回同一引用；有标记时 rows 是投影副本，后续所有下标对齐同一个 rows。
  const rows = projectCancelledRows(records);
  /** @type {Map<number, { carrier: number, rows: number[] }>} */
  const groups = new Map();
  let foldable = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const record = rows[index];
    const round = Number.isSafeInteger(record?.round) ? record.round : undefined;
    if (round === undefined) continue;
    let group = groups.get(round);
    if (group === undefined) {
      group = { carrier: -1, rows: [] };
      groups.set(round, group);
    }
    if (isFoldableMessageRow(record)) {
      foldable += 1;
      group.rows.push(index);
    } else if (isRoundCarrier(record, round)) {
      // issue #1279：同一轮可能有多个轮信封载体（如 `:round:<n>` 与 `:round:<n>:resume`）。修前认
      // 「数组里第一个」（物理行位置）。**只有两个载体都有 `append_seq`** 时才比号（取更小的，即
      // 真正最早落盘的那一条）；任一缺号 ⇒ 退回位置口径（保留先出现的），与混合账本「按落盘位置
      // 回退、先出现者优先」同口径，既有账本逐字不变。
      if (group.carrier === -1) {
        group.carrier = index;
      } else {
        const candidateSeq = readAppendSeq(record);
        const currentSeq = readAppendSeq(rows[group.carrier]);
        if (candidateSeq !== undefined && currentSeq !== undefined && candidateSeq < currentSeq) {
          group.carrier = index;
        }
      }
    }
  }
  if (foldable === 0) return rows;

  /** @type {Set<number>} 被吸收（不再单独出现在返回数组里）的行下标 */
  const consumed = new Set();
  /** @type {Map<number, object[]>} 载体行下标 → 折回的正文 */
  const attached = new Map();
  for (const group of groups.values()) {
    if (group.carrier === -1 || group.rows.length === 0) continue; // 无载体：消息行原样留着
    const ordered = [...group.rows].sort((left, right) => (
      (rows[left].seq ?? 0) - (rows[right].seq ?? 0) || left - right
    ));
    for (const index of ordered) consumed.add(index);
    // 装配口径（`partOf` 合片、分片 key 不入表）在 `assembleLogicalMessages` 里，与读侧
    // `recall_read` 逐字模式**同一份定义**（issue fix-261201-06）。
    // #261127-15：位置 stamp 与 `ts` 同一处、同一纪律——消息行折进载体也不改位置（行上的 `seq` /
    // 载体行自己的下标都是不可变的，见 `stampRowPosition`）。
    const messages = assembleLogicalMessages(
      ordered.map((/** @type {number} */ index) => rows[index]),
      (/** @type {any} */ row, /** @type {any} */ message, /** @type {number} */ index) => (
        stampRowPosition(stampRowTs(message, row), row, index)
      ),
    );
    // 守卫（issue #401 R3）：该轮载体**已经带着这一轮的正文**——宿主把折好的载体与原始消息行
    // 都交给了我们。此时再把消息行拼一次就是同一轮正文重复一遍（实测 r1 变
    // assistant+user+assistant+user）。判据是「折出来的结果与载体现有正文逐字段深比较相等」，
    // 而不是「载体非空」：`…:engine:round:<n>:resume` 载体带的是方向提示那几条引擎控制正文，
    // 同轮的消息行装的是崩溃轮的正文——那一轮**必须**照常拼，按「非空就跳」会把正文丢掉。
    //
    // issue #439：比较两侧都剥掉信封 `ts`（`withoutJournalTs`）。上一版折叠产出的载体里消息**没有**
    // 这个键，原始消息行有 ⇒ 不剥就判不等 ⇒ 升级现场正文静默翻倍（见本函数 JSDoc「守卫」一段）。
    const carrier = rows[group.carrier];
    const existing = Array.isArray(carrier?.messages) ? carrier.messages : [];
    if (existing.length > 0
      && isDeepStrictEqual(existing.map(withoutJournalTs), messages.map(withoutJournalTs))) continue; // 已折过：消息行当重复副本丢弃
    attached.set(group.carrier, messages);
  }
  if (consumed.size === 0) return rows;

  const folded = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (consumed.has(index)) continue;
    const record = rows[index];
    const messages = attached.get(index);
    folded.push(messages === undefined
      ? record
      : { ...record, messages: [...(record.messages ?? []), ...messages] });
  }
  return folded;
}

/**
 * 从既有账本给每轮的 `seq` 计数器播种（崩溃重跑幂等）：返回「该轮下一个可用 seq」。
 * 崩溃前已落盘的消息行占了 0..max，重跑时新消息必须从 max+1 起，否则同 seq 携带不同正文会被
 * `src/store/transcript-dedup.js` 判成「同 key 异 payload」冲突（既不覆盖也不静默丢弃）。
 * @param {Array<{ round?: number, seq?: number }>} records
 * @returns {Map<number, number>}
 */
export function nextMessageSeqByRound(records) {
  /** @type {Map<number, number>} */
  const next = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!Number.isSafeInteger(record?.round) || !Number.isSafeInteger(record?.seq)) continue;
    next.set(record.round, Math.max(next.get(record.round) ?? 0, record.seq + 1));
  }
  return next;
}

// ── issue #1274（store v2 阶段 3-a-2）：`messages` 通道的行 → 折叠层的**未折叠输入** ──────────
//
// 写侧换道之后（`orchestrator.js#appendMessageRowToTranscript` 改走 `store.appendMessage`），正文不
// 再以 `kind: "message"` 的**轮通道**行落盘，而是落在侧车 `<runId>.messages.jsonl`，行形状是 §2.1 的
// `{ round, seq, role, origin, message, extId?, ts }`。读侧必须在**折叠之前**把它们拼回同一批行：
// 于是 `load()` / `loadRawRows()` 的宿主可见形状，以及所有拿原始行做判据的读口（`seq` 播种、崩溃轮
// 回灌 `hydratePersistedMessageRows`、中段补桩的锚点探针 `firstSliceRowKeyOf`、孤儿载体修复）
// **一行判据都不用改**——它们看见的还是「一条消息一行、按 `(round, seq)` 说话」的那种行。
//
// 三条口径：
// 1. **逐字回落到旧消息行形状**：`{ round, roundKey, dedupKey, kind:"message", seq, messages:[message], ts? }`。
//    其中 `roundKey` / `dedupKey` 是**派生的兼容列**（设计稿 §3 第 6 条 = P4：`(row_key, msg_seq)` 那个
//    地址再留一个版本）：账本里并不存在这两个键，它们由 `(round, seq)` 确定性算出 ⇒ 同一行每次读同值，
//    `recall` 的 `evidenceRef` 与中段补桩的锚点都仍然认得人。
// 2. **同轮 `tool_result` 归并（设计稿 §3 第 2 条）**：同一轮里所有带 `tool_result` block 的行拼回
//    **同一条** user 消息，锚点钉在该轮 `seq` 最小的那一条；本轮若在**轮通道**里已经有旧的消息行
//    （升级现场：旧账本续跑，旧结果行在轮通道、新结果行在侧车），锚点改用那一条的 key ⇒ 新行接进
//    旧的聚合消息，而不是另起一条 user 消息（另起会撞 `validateMessages` 的「tool_result 必须紧跟
//    它的 tool_use」）。装配本身仍走 `assembleLogicalMessages` 那份 `partOf` 拼接定义，不另抄一套；
//    但这里的 `partOf` 是**读侧派生**的，写侧不再往账本里落这个字段（§12.3：写点 0）。
// 3. **落位**：某轮 `R` 的通道行插在「该轮最后一条**正文之前写的行**（宿主 `:seed:` 种子行、轮前折叠
//    摘要行 `<…>:round:<n>:fold:<fp>`、升级现场的旧引擎消息行）之后」；该轮只有正文之后写的行（轮载体 /
//    `:resume` 预落盘行、引擎 `:control:` 文本行、宿主 `:settle:` / `:input:` 行、撤回标记行）⇒ 排在它们
//    之前；该轮一行都没有 ⇒ 排在第一个比它大的轮号之前（都没有就落在数组尾部）。判据是**反向列**的：
//    「正文之前」那一侧会不断长新种类（折叠行、种子行、将来的轮前簿记行），默认归给它们，只把已知
//    产生在正文之后的行认出来（`isPostBodyRoundRow`）。这与旧写序（轮前簿记行 → 正文 → 轮末控制文本 /
//    宿主结清行 → 轮载体）同序 ⇒ 换道不改变 `load()` / `loadRawRows()` 的行序，也不改变
//    `foldLedgerMessages` 拼出来的正文序。宿主结清行的 `seq` 是拿轮通道（或折叠视图）的行算的，那种行里
//    看不见侧车行 ⇒ 可能与侧车行的 `seq` 撞号；这条落位规则同时钉住撞号时的相对顺序：侧车正文在前、
//    结清桩在后（桩本来就该跟在本轮正文之后，且它会按 `aggregateKey` 同页并进聚合消息）。
//
// **没有通道行**（旧账本 / 从没写过 messages 侧车）⇒ 返回**入参数组本身**（同一引用、同一批对象），
// 与 `foldMessageRows` 的「老账本原样透传」同一条纪律 ⇒ 金样夹具那两本旧账的读出逐字节不变。

/** 这一行的正文里有没有 `tool_result` block（§3 第 2 条的归并判据）。 */
function hasToolResultBlock(message) {
  const content = message?.content;
  const blocks = Array.isArray(content) ? content : [content];
  return blocks.some((block) => block?.type === "tool_result");
}

/**
 * 旧行 `origin` 的**读兼容反推**（issue #1285 gap 2，设计稿 §2.1 第 3 条 / §10 P11）。
 *
 * `origin` 的正式来源是**写入方逐点声明**（`appendMessage` 在写侧校闭集），本函数只在**声明缺席**时兜底：
 * 读旧账本里那条 `kind: "message"` 行时，从行**自带的**事实（`role` + 有没有 `tool_result` 块）反推，
 * 判据逐条对齐 `src/loop/orchestrator.js` 的写入点——只有这三类正文行会被写成 `kind: "message"`：
 *   · 带 `tool_result` 块 ⇒ `tool`（引擎记录工具输出，`origin: "tool"`）；
 *   · `role === "assistant"` ⇒ `model`（引擎可见正文，`origin: "model"`）；
 *   · `role === "user"` 且无 `tool_result` ⇒ `host`（宿主在轮边界递进来的文本，`origin: "host"`）。
 * 其余（`system` 角色、行里没有可判的 message）→ `undefined`：**推不出就留空，不承诺可还原**
 * （§2.1 明文）。这是「能确定的填、其余留空」的读侧口径，不是把闭集当默认值硬填。
 *
 * @param {any} row 一条 `kind: "message"` 行（旧形状：`{ kind, messages: [message] }`）
 * @returns {"tool" | "model" | "host" | undefined}
 */
export function inferLegacyMessageOrigin(row) {
  if (row?.kind !== MESSAGE_ROW_KIND) return undefined;
  const [only] = Array.isArray(row.messages) ? row.messages : [];
  if (hasToolResultBlock(only)) return "tool";
  const role = only?.role;
  if (role === "assistant") return "model";
  if (role === "user") return "host";
  return undefined;
}

/**
 * 读兼容层：给一批**已合并**的未折叠行就地补上缺失的 `origin`（issue #1285 gap 2）。
 *
 * 只动 `kind: "message"` 且**当前没有** `origin` 的行——即换道前旧引擎写在轮通道的那批行，以及
 * 能力回落路径写的旧形状行（都不带 origin）。新通道行的 `origin` 已由 `materializeMessageChannelRow`
 * 从声明处带过来，这里不再覆盖。就地写（不 `{...row}` 复制）以保住 `append_seq` 那条**非可枚举**
 * 列（复制会把它降级成丢失，破坏「`row.append_seq` 仍可读」）。介质每次读都 `JSON.parse` 出全新对象
 * ⇒ 就地改不污染共享缓存。`load()` 的折叠层随后把这些行吸进载体 ⇒ origin 不外溢到宿主可见的
 * `RoundRecord[]`，基线两场景逐字不变。
 *
 * @param {any[]} rows `mergeMessageChannelRows` 的产物（轮通道行 + 已物化通道行）
 * @returns {any[]} 同一引用（就地补号）
 */
export function annotateMessageRowOrigins(rows) {
  if (!Array.isArray(rows)) return rows;
  for (const row of rows) {
    if (row === null || typeof row !== "object" || row.kind !== MESSAGE_ROW_KIND) continue;
    if (typeof row.origin === "string" && row.origin !== "") continue;
    const inferred = inferLegacyMessageOrigin(row);
    if (inferred !== undefined) row.origin = inferred;
  }
  return rows;
}

/**
 * `messages` 通道的一行 → 折叠层入参的那一行（旧消息行的逐字形状）。
 *
 * 只认 `(round, seq, message)` 三格齐备的行：通道行的幂等键就是 `(round, seq)`（§12.1），缺任何一格
 * 就没有排序依据、也没有稳定地址 ⇒ 交回 `null` 让调用方**不把它当正文行**（读侧对既有档案宽容，
 * 但一条没有地址的行没法归进任何一轮）。
 *
 * @param {any} row `store.loadMessages()` 交出的一行
 * @param {string} runId 账本键（派生 `roundKey` / `dedupKey` 兼容列的前缀）
 * @returns {{ round: number, roundKey: string, dedupKey: string, kind: string, seq: number,
 *   messages: object[], ts?: string } | null}
 */
export function materializeMessageChannelRow(row, runId) {
  const message = row?.message;
  if (message === null || typeof message !== "object" || Array.isArray(message)) return null;
  if (!Number.isSafeInteger(row?.round) || !Number.isSafeInteger(row?.seq)) return null;
  const prefix = typeof runId === "string" ? runId : "";
  /** @type {any} */
  const materialized = {
    round: row.round,
    roundKey: `${prefix}:round:${String(row.round)}`,
    dedupKey: `${prefix}:msg:${String(row.round)}:${String(row.seq)}`,
    kind: MESSAGE_ROW_KIND,
    seq: row.seq,
    messages: [message],
  };
  if (typeof row.ts === "string" && row.ts !== "") materialized.ts = row.ts;
  // issue #1285 gap 2：`origin` 是**声明**——通道行自带（`appendMessage` 写侧校闭集）就逐字带过来；
  // 万一没带（异常/外部直写）才退到读兼容反推。推不出就**不写这一格**，不把闭集当默认值硬填。
  const declaredOrigin = typeof row.origin === "string" && row.origin !== ""
    ? row.origin
    : inferLegacyMessageOrigin(materialized);
  if (declaredOrigin !== undefined) materialized.origin = declaredOrigin;
  // issue #1279 P1：把源行的 `append_seq` 带过来，且仍以**非可枚举**落上（不改读出形状）。
  // 无轮载体的崩溃窗口里，消息行会原样留在 `load()`/`loadRawRows()`；丢了号就会触发整批位置
  // 回退（读侧不再按号定序），也违背「`row.append_seq` 仍可读」的承诺。携号后它参与排序、不再把整批拖回位置口径。
  const seq = readAppendSeq(row);
  if (seq !== undefined) {
    Object.defineProperty(materialized, "append_seq", {
      value: seq, enumerable: false, writable: true, configurable: true,
    });
  }
  return materialized;
}

/** 该轮在**轮通道**里已有的 `tool_result` 聚合首片的行 key（升级现场的归并锚点；没有 ⇒ undefined）。 */
function legacyToolResultAnchor(rows, round) {
  /** @type {{ seq: number, key: string } | undefined} */
  let best;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isFoldableMessageRow(row) || row.round !== round) continue;
    if (typeof row.partOf === "string" && row.partOf !== "") continue; // 分片：锚点是它指认的首片
    const [only] = Array.isArray(row.messages) ? row.messages : [];
    if (!hasToolResultBlock(only)) continue;
    const key = rowKey(row);
    if (key === "") continue;
    if (best === undefined || (row.seq ?? 0) < best.seq) best = { seq: row.seq ?? 0, key };
  }
  return best?.key;
}

/**
 * 轮通道里「**本轮正文之后**才写的行」——只有这种行会把侧车行的插入点往后压。判据按写者口径列（不列
 * 「轮次起始行」那侧，因为那边会不断长新种类：`:seed` 宿主种子行、`:fold:<fp>` 轮前折叠摘要行、将来还
 * 会有别的轮前簿记行 ⇒ **默认归给「正文之前」**，只把已知产生在正文之后的行认出来）：
 *  - 轮载体行（`isRoundCarrier`：`<…>:round:<n>` 与续跑预落盘的 `<…>:round:<n>:resume`）——轮末才写；
 *  - 引擎自产控制文本行（`<…>:engine:round:<n>:control:<slot>…`，#326）——轮末/请求前才产生；
 *  - 宿主结清行 `<key>:settle:<round>:<ids>`、宿主注入行 `<key>:input:<…>`（#753 / #765）；
 *  - 撤回标记行（`kind === "cancel"`，#1013）。
 * 升级现场那些旧引擎消息行（`<runId>:msg:<round>:<seq>`）**不在**这张表里 ⇒ 归「正文之前」，侧车行接在
 * 它们后面（它们是物理上更早的写）。
 */
function isPostBodyRoundRow(row, round) {
  if (row?.kind === CANCEL_ROW_KIND) return true;
  if (isRoundCarrier(row, round)) return true;
  const key = rowKey(row);
  if (key === "") return false;
  return /:(?:control|settle|input)(?::|$)/u.test(key);
}

/** 把某一轮的通道行按落位口径插进轮通道的行序列（口径 3）。 */
function interleaveMaterializedRows(rows, groups) {
  /** @type {Map<number, number>} 该轮最后一条「轮次起始行 / 旧引擎消息行」之后的下标 */
  const afterPreBodyRows = new Map();
  /** @type {Map<number, number>} 该轮第一条轮通道行的下标 */
  const firstOfRound = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!Number.isSafeInteger(row?.round)) continue;
    const round = row.round;
    if (!firstOfRound.has(round)) firstOfRound.set(round, index);
    if (!isPostBodyRoundRow(row, round)) afterPreBodyRows.set(round, index + 1);
  }
  const sortedRounds = [...firstOfRound.keys()].sort((left, right) => left - right);
  /** @type {Array<{ at: number, round: number }>} */
  const insertions = [];
  for (const round of groups.keys()) {
    // 有「本轮正文之前写的行」（宿主种子行 / 轮前折叠摘要行 / 旧引擎消息行）⇒ 接在最后一条后面；
    // 该轮只有轮末行（载体 / 控制文本 / 宿主行）⇒ 排在它们之前；该轮一行都没有 ⇒ 排在下一个轮号之前。
    let at = afterPreBodyRows.get(round) ?? firstOfRound.get(round);
    if (at === undefined) {
      const next = sortedRounds.find((candidate) => candidate > round);
      let candidate = next === undefined ? rows.length : (firstOfRound.get(next) ?? rows.length);
      // **宿主轮边界行的跨代写入**（换道后新增的那一类歧义）：宿主 `:input:` / `:settle:` 与 cancel
      // 标记行盖的是**它自己那一刻的轮号**，可以比崩溃轮的正文行还小（实测：崩溃在轮 1，宿主随后
      // 追写两条 `round:0` 的 `:input:` 行）。换道前它们在账本里就在正文行**之后** ⇒ 侧车正文不得
      // 被插到它们后面（否则崩溃轮的悬空 `tool_use` 会变成「尾部的未结清调用」⇒ 盲目重跑）。
      // 只认这三类宿主行，不认轮载体 / `:control:`：后两者本来就写在后面轮的正文之前。
      // 且只在该宿主行自己那一轮**没有侧车行**时才起作用（有侧车行的那一轮走同轮规则）。
      // issue #1314（P1）：钳制要**同时**看两侧的位置，不能只看宿主边界行那一边。
      //  · 上界：下标最小的那条宿主边界行——这些行按「崩溃之后才写」处理（#1279 的实测形状：崩溃在轮 1，
      //    宿主随后追写两条盖着 `round:0` 的 `:input:` 行），崩溃轮正文不得插到它们之后（悬空 `tool_use`
      //    会变成「尾部的未结清调用」⇒ 盲目重跑；`test/loop-resume.test.js` 的“多条 resume tail”钉着这条）。
      //  · 下界（#1314）：更早轮那些「正文之前写的行」（旧引擎消息行 / 轮次起始行）的最后一条之后一格。
      //    宿主边界行与更早轮的正文行本来就可能在物理顺序上交错（`:input:` 可以写在更早轮正文行之前）
      //    ⇒ 只按上界钳制会把崩溃轮正文提到更早轮正文**之前**（轮序倒过来）。有了下界，交错时正文落在
      //    更早轮正文之后、最后一条宿主边界行之前；不交错时两个约束重合，行为与改前逐字相同。
      let afterEarlierContent = 0;
      let firstHostBoundary = -1;
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (!Number.isSafeInteger(row?.round) || row.round >= round) continue;
        if (groups.has(row.round)) continue;
        const key = rowKey(row);
        const isHostBoundary = row?.kind === CANCEL_ROW_KIND
          || /:(?:input|settle)(?::|$)/u.test(key);
        if (!isHostBoundary) {
          // 「正文之前写的行」（种子行 / 旧引擎消息行 / 轮前折叠摘要行）⇒ 崩溃轮正文不得越到它前面。
          if (!isPostBodyRoundRow(row, row.round)) afterEarlierContent = index + 1;
          continue;
        }
        if (firstHostBoundary === -1) firstHostBoundary = index;
      }
      // 上界不超过原候选（下一轮起点 / 行尾），下界同样不超过：交错时以“不越过更早轮”为准。
      const boundaryCap = firstHostBoundary === -1 ? candidate : Math.min(candidate, firstHostBoundary);
      const earlierContentFloor = Math.min(afterEarlierContent, candidate);
      at = Math.max(boundaryCap, earlierContentFloor);
    }
    insertions.push({ at, round });
  }
  insertions.sort((left, right) => left.at - right.at || left.round - right.round);
  /** @type {any[]} */
  const merged = [];
  let cursor = 0;
  for (const { at, round } of insertions) {
    while (cursor < at) merged.push(rows[cursor++]);
    merged.push(...(groups.get(round) ?? []));
  }
  while (cursor < rows.length) merged.push(rows[cursor++]);
  return merged;
}

/**
 * 折叠层的**跨通道未折叠输入**（issue #1274，设计稿 §12.2 读侧 + §3 第 1/2 条）：
 * `rounds` 通道的原始行 + `messages` 通道的行，拼回一批「一条消息一行」的行，交回
 * `foldMessageRows` / `loadRawRows` 的既有口径。`load()` 就是 `foldMessageRows(本函数的返回)`。
 *
 * @param {any[]} roundRows `medium.scanRows("round", …)` 的原始行（旧账本的 `kind:"message"` 行也在里面）
 * @param {any[]} messageRows `medium.scanRows("message", …)` / `store.loadMessages()` 的原始行
 * @param {{ runId?: string }} [options] 账本键：派生 `roundKey` / `dedupKey` 兼容列的前缀
 * @returns {any[]} 没有通道行 ⇒ **入参本身**；否则是插好通道行的新数组
 */
export function mergeMessageChannelRows(roundRows, messageRows, options = {}) {
  const rows = Array.isArray(roundRows) ? roundRows : [];
  if (!Array.isArray(messageRows) || messageRows.length === 0) return roundRows;
  const runId = typeof options.runId === "string" ? options.runId : "";
  /** @type {Map<number, any[]>} */
  const groups = new Map();
  for (const row of messageRows) {
    const materialized = materializeMessageChannelRow(row, runId);
    if (materialized === null) continue;
    const bucket = groups.get(materialized.round);
    if (bucket === undefined) groups.set(materialized.round, [materialized]);
    else bucket.push(materialized);
  }
  if (groups.size === 0) return roundRows;
  for (const [round, bucket] of groups) {
    bucket.sort((left, right) => left.seq - right.seq);
    let anchor = legacyToolResultAnchor(rows, round);
    for (const row of bucket) {
      if (!hasToolResultBlock(row.messages[0])) continue;
      if (anchor === undefined) {
        anchor = row.dedupKey; // 首片自己当锚点（与旧写侧「第一个结果行无 partOf」同形）
        continue;
      }
      row.partOf = anchor;
    }
  }
  return interleaveMaterializedRows(rows, groups);
}

/**
 * 恢复路径与**快照锚点共用的那一个口径**：把 `store.load()` 的输出拼成「一条逻辑消息一项」的序列。
 *
 * 为什么不能直接用 `records.flatMap(record.messages)`：那条式子在**载体行在场**时把 `partOf` 分片
 * 折回同一条消息（一条逻辑消息一项），在**载体行不在场**（崩溃在轮行落盘之前）时把分片原样留着
 * （每个分片各自一项）。于是同一个账本状态会因为「轮行有没有落」而给出两种条数，而写侧的锚点计数
 * （`orchestrator.js#appendMessageRowToTranscript` 里 `partOf === ""` 才加 1）只认前者。
 * 锚点与条数不同口径 ⇒ 切片会切在一条逻辑消息的中间（崩溃轮那条聚合 `tool_result` 被劈成两半），
 * 而拆出来的多条 user 消息也不再是合法形状——`src/messages/rounds.js#validateMessages` 要求一条
 * assistant 的 tool_use 由**紧随其后的那一条** user 消息结清，于是恢复出来的上下文直接
 * `invalid_messages`（实测：`resume consistency: visible stubs after recovery match the normal path`）。
 *
 * 所以这里与载体行在场无关：`partOf` 分片一律接回它指认的那条消息。已折叠的账本（分片已被
 * `foldMessageRows` 吸进载体行）走这条路是**幂等**的——看不见分片行，也就无片可接。
 * 老账本（轮行自带 `messages`、没有消息行）原样拼出，与改造前逐字一致。
 *
 * **issue #439 A：这里去掉逐条 `ts`。** `load()` 的折叠结果给每条逻辑消息带了行级 `ts`
 * （`foldMessageRows#stampRowTs`，宿主拿它做时间线），但那是**档案信封**（这条消息什么时候落盘），
 * 不是模型上下文的一部分：留在这里会让 #326 的折叠摘要复用键（`foldSummaryFingerprint` 的输入就是
 * 这些消息，见 `src/compact/fold-summary-journal.js`）在 resume 后变一次——同一份折叠输入被判成
 * 新输入，重启一次多调一次付费摘要器（实测 1 次）。所以恢复上下文一律回到「规范化消息」。
 *
 * **轮号不可用的行：轮号不参与折叠（issue #811，与 `foldMessageRows` 同一条口径）**：`round` 不是
 * 安全整数（宿主驱动把整型列返回成字符串、手写行、小数轮号…）时，这一行的正文**照常交出去**（读侧
 * 对既有档案宽容，不丢内容），但它的轮号**不猜**：旧口径在这里填 `0`，于是那一行的消息被挂到
 * **round 0 那一组** —— 由轮号推出来的东西（崩溃边界、续跑锚点、轮号表 `messageRounds`）跟着错，
 * 那比丢一行更坏。现在那种行的 `round` 是 `undefined`：下游每一格都得自己回答「轮号未知怎么办」，
 * 而不是拿一个假的 `0` 当事实（写侧已把这种行拒在账本外面，#811 第 1 条）。
 * 只有**轮号**退出：分片的 `partOf` 拼接按 key 走（正文装配与轮号无关），折出来的那条消息取首片
 * 那一行的轮号 ⇒ 一整本「轮号全是字符串」的档案仍能拼回正确的时间线，只是轮号全部未知。
 *
 * @param {Array<{ round?: number, kind?: string, partOf?: string, messages?: object[], dedupKey?: string, roundKey?: string, ts?: string }>} records
 * @returns {Array<{ message: object, round: number | undefined }>} 逻辑消息序列（轮号不可用的行给 `undefined`）
 */
export function foldLedgerMessages(records) {
  /** @type {Array<{ message: object, round: number | undefined }>} */
  const entries = [];
  /** @type {Map<string, number>} 行 key → 该行第一条逻辑消息在 `entries` 里的下标 */
  const keyToIndex = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    // issue #1013：被撤回的轮**整行不进模型视图**——既不登记 `keyToIndex`、也不交 `messages`、
    // 也不参与 `partOf` 合并。这是中心判据：它一改，`countResumeAnchor` / `deriveLedgerCrashBoundary`
    // / `ctx.messages` / `resumeTailMessages` / `tail.js` / 折叠输入全部自动跟着对。
    if (record?.cancelled === true) continue;
    // issue #811：轮号不可用 ⇒ 不拿 `0` 冒充（见上方 JSDoc「轮号不可用的行不参与折叠」）。
    const round = Number.isSafeInteger(record?.round) ? record.round : undefined;
    const key = rowKey(record);
    // ⚠ 陷阱（issue #430）：这里对**分片行**也登记了 key，但分片不新增 entry ⇒ 它的 key 被映射到
    // 「**下一条**逻辑消息的下标」。所以分片行的 key **不是合法的 `partOf` 寻址目标**：写侧必须把锚点
    // 钉在该聚合消息的**首片**上（`src/loop/orchestrator.js` 的三处写入口——
    // `journalResumeUnpersistedToolResults`、resume 补跑段、主循环的工具结果入账——都只在首片落定时
    // 记一次 key，之后不推进）。
    // 若有人把 `partOf` 链成「上一片」，坏形状是**每隔一片落一次**（不是「第三片起恒为 `undefined`」）：
    // 每落空一次就新起一条消息、下一片又接得上。实测 3 片 ⇒ `[[t1,t2],[t3]]`、4 片 ⇒ `[[t1,t2],[t3,t4]]`、
    // 5 片 ⇒ 三段（`[[t1,t2],[t3,t4],[t5]]`）、6 片 ⇒ `[[t1,t2],[t3,t4],[t5,t6]]`；`assistant` 的
    // `tool_use` 与紧随其后的那一条 user 消息再也配不上 ⇒ 第二次恢复永久 `invalid_messages`（0 请求）。
    // 更坏的形态是**静默并进错的消息**：分片 key 指向的是「下一条逻辑消息」，若它之后恰好落了另一条
    // 逻辑消息（宿主追问、下一轮的正文……），链式 `partOf` 就把这条结果块并进**那条**消息——不报错、
    // 不丢块、形状全错（实测折出 `assistant:text+t3`）。
    // `foldMessageRows` 里同一个坑的形态不同（分片 key 根本不入 `parts`，链式 `partOf` 一律落空 ⇒ 每片
    // 自起一条消息，不会并进错的消息），结论一样：`partOf` 只认首片。
    if (key !== "") keyToIndex.set(key, entries.length);
    const messages = Array.isArray(record?.messages) ? record.messages : [];
    const partOf = typeof record?.partOf === "string" ? record.partOf : "";
    const targetIndex = partOf === "" ? undefined : keyToIndex.get(partOf);
    if (targetIndex !== undefined && messages.length === 1 && entries[targetIndex] !== undefined) {
      // 分片：接回它指认的那条消息（浅拷贝，不改入参行、也不改已折回的载体行）
      entries[targetIndex] = {
        round: entries[targetIndex].round,
        message: mergePartIntoMessage(entries[targetIndex].message, messages[0]),
      };
      continue;
    }
    for (const message of messages) entries.push({ message: withoutJournalTs(message), round });
  }
  return entries;
}

/**
 * 去掉消息上的**档案信封**字段：`ts`（issue #439）与 `round_no` / `msg_seq`（issue #261127-15）。
 *
 * 只用于「这段正文是否已经折过」的比较（`foldMessageRows` 的守卫）与恢复路径的规范化
 * （`foldLedgerMessages`）：`ts` 与位置戳都是档案信封，不是正文身份的一部分。
 * **位置戳必须一起剥**：守卫比的是「载体已有正文 == 从消息行折出来的正文」，升级现场（旧载体没被
 * stamp 过、新折出的消息带 `round_no`/`msg_seq`）若让信封键参与比较就判不等 ⇒ 同一轮正文拼第二遍
 * ——与 #439 那个 `ts` 事故同一个形状。
 * 只在真的带信封字段时拷贝；都没有就原样返回（老账本/手写行/宿主不落这些键的 store 零改写）。
 * @param {any} message
 * @returns {any}
 */
function withoutJournalTs(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return message;
  const hasEnvelope = typeof message.ts === "string"
    || Number.isSafeInteger(message.round_no) || Number.isSafeInteger(message.msg_seq)
    || (typeof message.row_key === "string" && message.row_key !== "");
  if (!hasEnvelope) return message;
  const rest = { ...message };
  delete rest.ts;
  delete rest.round_no;
  delete rest.msg_seq;
  delete rest.row_key;
  return rest;
}
