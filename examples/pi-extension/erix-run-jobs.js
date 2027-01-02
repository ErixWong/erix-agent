// erix_run 的异步执行层（issue #234）：job 注册表 + `status.json` 落盘 + 立即返回句柄 +
// `action` 查询/取消面 + run 级超时看门狗 + 完成投递去重。
//
// 机制参考（本文件**不 import** pi-subagents，所以下面不是「照搬代码」而是「从哪个位置取了什么主意」；
// 逐条上游行号 + 本层落点的完整对照见 docs/research/2026-10-13-pi-subagents-async-attribution.md）：
//   - 立即返回句柄 + 进程内 job 注册表：pi-subagents `extension/index.js:284`（`asyncJobs: new Map()`）、
//     `runs/background/async-job-tracker.js:770,893`（`asyncJobs.set` 登记）、
//     `runs/background/async-execution.js:1440,2011`（不等内层跑完就返回，`details` 带 runId/asyncId 当句柄）
//   - 状态落盘 `<dir>/status.json`：pi-subagents `shared/utils.js:126`（本层落点见 `statusFilePath`，但路径
//     不跟它的 `asyncDir`，且 tmp + rename 原子写是本层自己加的）
//   - 唤醒策略 `!(quiet && completed)`：pi-subagents `runs/background/notify.js:226-227`
//   - 投递去重（TTL + 容量上限）：pi-subagents `runs/background/notify.js:371`（两个常量 `:19-20`，
//     本层 `:38-39` 逐字同值）
//   - 超时定时器归 run 级、不在工具调用里：上游是把 `timeoutMs`/`deadlineAt` 交给那个独立 runner 进程
//     （`runs/background/async-execution.js:1211,1440,1647`）；`watchdog/runtime.js` 是 review/settle 的大循环，
//     本层只取「到点 abort + 把终局写成 aborted」这一小片，不抄整套看门狗
//
// 与 pi 的接线（`pi.sendMessage` / `ctx.isIdle()` / `session_start`）全在 erix-run.ts 与
// erix-run-parent-wake.js 里；**本文件不 import pi**，所以 `node --test` 可以直接加载它。
//
// issue #654（本文件的两次加法，都不碰上面的机制）：
//   1. **按会话隔离的投递句柄**：job 上记派工那一刻的 `ownerSessionId`，投递前按它去
//      `createSessionHandleRegistry()` 查**那个会话的**句柄；查不到就记 `delivery:"orphaned"`，
//      **绝不退化成「投给进程里最后启动的那个会话」**（pi-web 一个进程跑 N 个会话，扩展 factory
//      每会话各调一次 ⇒ 进程级单槽必然被后到者覆盖，通知投错会话）。
//   2. **投递事实落盘**：`delivery` / `notifyTargetSessionId` / `notifyError` 进 `jobView`（= `status.json`），
//      并且三处 settle 路径一律**先投递、后落盘**——先落盘那一刻投递还没发生，盘上永远是空值。
//      只有 `delivery === "sent"` 才 `claim.settle(true)`。
//
// issue #659（本文件的四次加法，全在「投递链」与「job 生命周期」上）：
//   1. **有界重试**：投失败（含 reload 窗口里句柄失效）后按 `NOTIFY_RETRY_DELAYS_MS` 三档重投，
//      定时器归 job 持有（`job.notifyRetry`）、与看门狗共用 `clearJobTimers`，**不在 factory 里起**。
//   3. **`sent` 的上界**：`sent` 只是「宿主接受了这次调用」，不是「已送达」；真正的宿主确认只能来自
//      观察侧（`erix-run.ts` 的 `agent_start` 回路，见 `erix-run-parent-wake.js` 的 `isPending()`）。
//   5. **`no-owner` 的根因不再无声**：`sessionIdOf()` 真抛异常时原文进 `job.ownerSessionError` →
//      `jobView.ownerSessionError` + `notifyError`（否则盘上只有一句 `delivery:"no-owner"`）。
//   6. **续跑坐标进 `jobView`**：顶层 `resume` 与 `delivery` 同族（只读 `status.json` 的会话也拿得到入口）。
//
// issue #658（同一份 job 生命周期）：`shutdown(ownerSessionId)` **按会话归属**收口，不再有进程级一次性
// 开关；看门狗与投递重试两根定时器都只清自己会话的，没有归属的 job（`no-owner` 那一族）不清。
//
// issue #665（把诊断补到**调用方会读的那一面**）：投递事实早就在 `jobView` / `status.json` 上（#654），
// 但通知正文只在投成功时才存在 ⇒ `failed` / `orphaned` / `no-owner` 三态在会话面**零痕迹**，故障只能
// 靠读盘反推。现在 `deliveryNote` 把这件事收成**一句人话**（`DELIVERY_NOTE_MARKER` = `delivery:`），
// 正文由 `deliveryNoteText` 按**结构化事实**生成、整句由 `deliveryNoteSentence` 装出来（重试多档只留
// 最后一条：每次都重算，不从上一版文案里猜边界——#670 第 1 格的根因），并在 `erix-run-format.js` 的
// `action:"status"` / `action:"result"` 文本面原样打出（一处拼装）。`delivery` 等字段的恒在场口径没动。
//
// ⚠ 后台 run **与扩展同进程**——这是**本单自己的选择**，不是学 pi-subagents：上游**每个**后台 run 都
// `spawn` 一个独立 runner 进程（`runs/background/async-execution.js:4` 导入 `spawn`、`spawnRunner` 定义在 `:385`、
// `:484` 真调用，调用点 `:1255` / `:1800`；旧注释说它「也没为每个子任务 spawn」是假的，#269 已改）。
// 代价：pi 进程退出或 `/reload` 会杀掉在跑的后台 run，不会自动续跑。跨重启恢复不属于本单（那是 #207 R2 + run-state store）。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  artifactPaths,
  buildErrorPayload,
  buildSuccessPayload,
  newRunId,
  parseRunParams,
  resolveArtifacts,
  resolveResumeTarget,
  runErixRun,
} from "./erix-run-core.js";

/** `status.json` 的状态机取值（照 pi-subagents 的 queued/running + 本层的三种终局）。 */
export const JOB_STATUSES = Object.freeze(["queued", "running", "completed", "failed", "aborted"]);
/** 还没结束的取值（`list` 与「还有活没干完」的判据）。 */
export const ACTIVE_JOB_STATUSES = Object.freeze(["queued", "running"]);
/**
 * 完成投递去重注册表的 TTL / 容量上限（照 pi-subagents `runs/background/notify.js:19-20`
 * 的 `COMPLETION_SEND_TTL_MS` / `COMPLETION_SEND_REGISTRY_CAP`，两个值逐字取同一对）。
 */
export const COMPLETION_SEND_TTL_MS = 10 * 60 * 1000;
export const COMPLETION_SEND_REGISTRY_CAP = 4_096;
/** 去重注册表 / job 注册表挂在 globalThis 的 `Symbol.for` 键（扩展 `/reload` 之后不丢）。 */
export const SEND_REGISTRY_SYMBOL = Symbol.for("erix-run.completion-send-registry.v1");
export const JOB_REGISTRY_SYMBOL = Symbol.for("erix-run.async-jobs.v1");
/** 会话句柄注册表（issue #654）：`sessionId` → 那个会话的投递句柄。 */
export const SESSION_HANDLE_REGISTRY_SYMBOL = Symbol.for("erix-run.session-handles.v1");

/**
 * 完成投递的**有界重试档位**（issue #659 第 1 格）。
 *
 * 投失败后按这三档各重投一次 ⇒ **重试上限 3 次**（连同首次共 4 次投递尝试），最迟在终局后 45s 收口。
 * 每次重投都**重算 `isIdle()`**（投递口 `notify` 每次都重新问一次父会话忙不忙，所以「上一档父会话正忙」
 * 不会把这一档也钉死），也重新按 `ownerSessionId` 查一次句柄（所以 `/reload` 窗口里那句失效上下文
 * 造成的 `failed` 会被新实例重新注册的句柄救回来）。
 *
 * 定时器归 **job** 持有（`job.notifyRetry`），与 run 级看门狗共用 `clearJobTimers`：`settle` /
 * 看门狗到点 / `action:"cancel"` / `session_shutdown` 四处一起清。**不在扩展 factory 里起定时器。**
 * 档数与上限是**显式契约**（README 同一份值），不是隐式默认。
 */
export const NOTIFY_RETRY_DELAYS_MS = Object.freeze([5_000, 10_000, 30_000]);

/**
 * 投递事实的取值域（issue #654 缺陷 2）。`delivery` 字段**恒在场**（未尝试时是 `null`），取值只在这五个里：
 *
 * | 取值 | 含义 |
 * |---|---|
 * | `sent` | 投递调用被宿主接受（不抛、也没被显式拒绝）。⚠ **诚实边界（issue #659 第 3 格）**：pi 的 `sendMessage` / `sendUserMessage` 契约是 `void`，异步失败经 `runner.emitError` 上报、**不回到调用方** ⇒ `sent` 能确认的上界只是「宿主接受了这次调用」，**不是「已送达」**。真正的宿主确认只能来自**观察侧**：`agent_start` 是否真的来了（`erix-run-parent-wake.js` 的 `isPending()` / `rearmIfUnstarted()` 回路）。别把 `sent` 当「消息进了会话」消费 |
 * | `deduped` | 同一个 run 的完成已经投过，本次被去重注册表挡下（次数记在 `job.deduped`） |
 * | `failed` | 投递调用抛了异常，或句柄 / 宿主显式拒绝（原因在 `job.notifyError`） |
 * | `orphaned` | 派工会话的句柄查不到（会话已关闭 / 扩展实例已换）⇒ **不投给任何存活会话** |
 * | `no-owner` | 这条 job 没有会话身份（派工时没拿到 `sessionId`）⇒ 本层不替调用方猜目标 |
 */
export const DELIVERY_VALUES = Object.freeze(["sent", "deduped", "failed", "orphaned", "no-owner"]);

/**
 * issue #753 C2：`action:"steer"` **被拒**时的错误码（判据 3「拒绝面必须诚实」）。
 *
 * 两种拒绝理由共用这一个码（口径同 `cancel` 的「只存在于盘上」），差别在 `reason`：
 *
 * | `reason` | 事实 | 为什么投不进去 |
 * |---|---|---|
 * | `disk-only` | 只在盘上有它（`lookup` 的 `source:"disk"`） | 收件箱与内层 run 都在**内存**里；进程重启后既没有队列也没有会去读队列的钩子，也不会「等续跑后再消费」 |
 * | `settled` | job 已结算（`status` 不在 `ACTIVE_JOB_STATUSES` 里） | 已结束的 run **没有下一个轮边界**，引擎再也不会问一次 `nextUserTurn` |
 *
 * 两者都返回 `steered:false` + 当时的 `steerPending`，**绝不**报成「已投递」。
 */
export const STEER_UNAVAILABLE_CODE = "steer_unavailable";

/** `steer` 正文进进度通道时的预览宽度（与 `preview` 同族：只截显示，不截入队正文）。 */
const STEER_PROGRESS_PREVIEW_CHARS = 80;

/**
 * 投递诊断在**那句人话**里的 marker（issue #665）：`delivery: <解释>`。
 *
 * 为什么是一个 marker 而不是「随便拼一段中文」：调用方（模型 / 读 `status.json` 的会话）要能一眼
 * 认出这一行是投递诊断，机器也能按前缀筛。
 *
 * ⚠ issue #670 第 1 格：marker **只是装饰**，不是「诊断从哪儿开始」的边界。边界由结构化字段
 * （`job.deliveryNoteBody`）给出——以前用 `lastIndexOf(marker)` 从上一版文案里猜边界，正文里
 * 一旦出现 `delivery:`（`notifyError` 是外部文本，什么都可能有）就会猜错，逐档重试叠成
 * 多重前缀且尾部逐档截断。别再把 marker 当边界用。
 */
export const DELIVERY_NOTE_MARKER = "delivery:";

/**
 * 诊断**正文** → 那句人话（`delivery: <正文>`）。纯函数：只拼装，不解析、不扫描任何自由文本
 * （issue #670 第 1 格）。`text` 为空或不是字符串 ⇒ `undefined`（诊断被清掉）。
 *
 * 「多次重试只留最后一条」不靠这个函数做替换，而靠调用方**每次都用当下事实重算正文**
 * （`refreshDeliveryNote`：`job.deliveryNoteBody = deliveryNoteText(job)`）。
 *
 * @param {string|null|undefined} text 诊断正文（不含 marker；`undefined` / `""` = 没有诊断）
 * @returns {string|undefined}
 */
export function deliveryNoteSentence(text) {
  if (typeof text !== "string" || text === "") return undefined;
  return `${DELIVERY_NOTE_MARKER} ${text}`;
}

/**
 * 一条投递事实 → 那句人话的正文（不含 marker）。`sent` / 还没尝试 ⇒ `undefined`（**不添噪音**）。
 *
 * 判据式的口径（issue #665）：**只要 `delivery` 不是 `sent`，就必须有一句解释**——
 * `failed` 带根因与重试次数、`orphaned` 说清 owner 会话已不在、`no-owner` 带 `ownerSessionError`；
 * `sent` 是正常路径，一句都不加（否则只是往正常路径上贴噪音）。
 *
 * @param {{delivery?:unknown, notifyError?:unknown, notifyRetries?:unknown, ownerSessionError?:unknown, notifyTargetSessionId?:unknown}} job
 * @returns {string|undefined}
 */
export function deliveryNoteText(job) {
  const delivery = job?.delivery;
  if (delivery === undefined || delivery === null || delivery === "sent") return undefined;
  const text = (value) => (typeof value === "string" && value !== "" ? value : undefined);
  const retries = typeof job?.notifyRetries === "number" ? job.notifyRetries : 0;
  if (delivery === "failed") {
    const reason = text(job?.notifyError) ?? "根因未记录（投递口没给 notifyError）";
    return `failed (${reason}, 已重试 ${retries} 次)`;
  }
  if (delivery === "orphaned") {
    // 判据 4（issue #800）：这句**不许断言 owner 会话不存在** —— 「句柄表里查不到」与「会话已不在」是
    // 两件事：`sessionHandle` 是 factory 作用域的，同一个 `sessionId` 可以被两次 `session_start` 登记
    // （`/reload`、宿主以同一个 id 重建会话），旧实例的迟到 shutdown 曾把活实例的登记抹掉 ⇒ 会话明明
    // 还在同一个 id 上跑，句柄却查不到。只描述**机制**与**当时的事实**，不替会话的存在性打包票。
    const target = text(job?.notifyTargetSessionId) ?? "（未记录）";
    return `orphaned (owner 会话 ${target} 的句柄查不到，不投给任何存活会话；`
      + "成因可能是会话已关，也可能只是扩展实例换了（同一个 sessionId 稍后重新登记后会补投一次）)";
  }
  if (delivery === "no-owner") {
    const cause = text(job?.ownerSessionError);
    return `no-owner (派工时拿不到会话身份；`
      + (cause === undefined
        ? "ownerSessionError=null（没有真异常，就是宿主没给 sessionId）"
        : `ownerSessionError=${cause}`)
      + ")";
  }
  if (delivery === "deduped") {
    return "deduped (本次结算被去重注册表挡下，投递已由同一 run 的另一次结算完成)";
  }
  // 取值域外（`deliveryOf` 只吐 `DELIVERY_VALUES` 里的值）：宁可说「没登记」，也不假装解释过了。
  return `${String(delivery)} (这个取值没有登记解释口径)`;
}

/**
 * 按 job 上**当下**的投递事实重写那句人话（issue #665）：结构化重算，幂等。
 *
 * 两个调用点，都是「投递事实刚变了」那一刻：`recordDelivery`（每次尝试结束）与
 * `scheduleNotifyRetry`（排出一档 ⇒ `notifyRetries` 变了，句子里的次数要跟上）。
 * 同一个 job 上一共最多被调十次上下，而**文案始终只有一段**——靠的是**正文与整句分开存**：
 * 正文（`job.deliveryNoteBody`）每次都从当下事实重算，整句只是 `marker + 正文`。
 *
 * issue #670 第 1 格：这里**不读**上一版文案。以前的做法是「从上一版文案里找最后一个 marker、
 * 截掉它后面的部分、再拼新值」，而正文含外部文本（`notifyError` / `ownerSessionError`），
 * 只要外部文本里出现 `delivery:`，边界就落在正文内部 ⇒ 每档重试多嵌一层、尾部逐档截断。
 *
 * @param {object} job
 * @returns {string|undefined}
 */
function refreshDeliveryNote(job) {
  job.deliveryNoteBody = deliveryNoteText(job);
  job.deliveryNote = deliveryNoteSentence(job.deliveryNoteBody);
  return job.deliveryNote;
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  return String(value ?? "");
}

/**
 * 唤醒策略（照 pi-subagents `runs/background/notify.js:226` 的
 * `scheduledCompletionTriggersTurn(origin, outcome) = !(origin.quiet === true && outcome === "completed")`）。
 *
 * 没有这一档，一批便宜切片会把主会话打断成筛子：**quiet 的成功完成只落状态、不吵父会话**；
 * 失败/中止仍然要唤醒（那是可动作的结果，不是噪音）。
 *
 * @param {{quiet?:boolean, outcome?:string}} [input]
 * @returns {boolean}
 */
export function completionTriggersTurn(input = {}) {
  return !(input.quiet === true && input.outcome === "completed");
}

/** 终局载荷 → 状态机的终局取值（`completed` / `failed` / `aborted`）。 */
export function outcomeOf(payload) {
  if (payload?.aborted === true) return "aborted";
  return payload?.ok === true ? "completed" : "failed";
}

/**
 * 投递去重注册表（照 pi-subagents `runs/background/notify.js:371` 的
 * `createCompletionSendRegistry(ttlMs, cap)`）：**同一个 run 的完成只投递一次**。
 *
 * 重复来源是真实的：终局可能同时来自「内层 run 返回」与「看门狗到点」，`/reload` 之后旧
 * 实例的闭包还会再投一次，宿主重试也会。语义与上游一致：
 *   - `claim(key, now)` 首次返回 `{owned:true, settle(accepted)}`；后来者 `{owned:false}`；
 *   - `settle(false)` 会把条目**删掉**（没投成功就允许再投），`settle(true)` 记 `deliveredAt`；
 *   - `prune` 先按 TTL 清，再按容量上限从插入序淘汰**已投递**的条目（未投递的 in-flight 不动）。
 *
 * @param {number} [ttlMs]
 * @param {number} [cap]
 */
export function createCompletionSendRegistry(ttlMs = COMPLETION_SEND_TTL_MS, cap = COMPLETION_SEND_REGISTRY_CAP) {
  /** @type {Map<string, {deliveredAt?:number}>} */
  const entries = new Map();
  const prune = (now) => {
    for (const [key, entry] of entries) {
      if (entry.deliveredAt !== undefined && now - entry.deliveredAt > ttlMs) entries.delete(key);
    }
    if (entries.size <= cap) return;
    for (const key of [...entries.keys()]) {
      if (entries.size <= cap) break;
      if (entries.get(key)?.deliveredAt !== undefined) entries.delete(key);
    }
  };
  return {
    claim(key, now = Date.now()) {
      prune(now);
      if (entries.has(key)) return { owned: false, settle: () => {} };
      let claimed = false;
      entries.set(key, {});
      claimed = true;
      return {
        owned: true,
        settle(accepted, settleNow = now) {
          if (!claimed || entries.get(key)?.settled === true) return;
          const entry = entries.get(key);
          if (entry === undefined) return;
          entry.settled = true;
          if (accepted === true) {
            entry.deliveredAt = settleNow;
            prune(settleNow);
          } else {
            entries.delete(key);
          }
        },
      };
    },
    has: (key) => entries.has(key),
    get size() { return entries.size; },
    clear: () => entries.clear(),
  };
}

/** 进程级去重注册表（`Symbol.for` 挂 globalThis：`/reload` 之后新实例仍知道「这个 run 投过了」）。 */
export function globalCompletionSendRegistry() {
  const store = /** @type {any} */ (globalThis);
  return store[SEND_REGISTRY_SYMBOL] ?? (store[SEND_REGISTRY_SYMBOL] = createCompletionSendRegistry());
}

/**
 * job 注册表：内存 Map + 已知 `sessionDir` 清单（`action:"status"` 在内存查不到时按清单读盘）。
 * 同样 `Symbol.for` 挂 globalThis —— `/reload` 后新扩展实例仍能查/能取消（旧 run 的闭包还在写盘）。
 */
export function createAsyncJobRegistry() {
  /** @type {Map<string, object>} */
  const jobs = new Map();
  /** @type {Set<string>} */
  const dirs = new Set();
  // #207 R2：**派工序**（不是 run 序）。续跑会让同一个 runId 对应多次派工，而完成投递的去重
  // 注册表键从前就是 `runId`（那时候 runId 与派工一一对应）。现在一个 run 可以合法地结算两次，
  // 所以键要改成「runId + 派工序」；序号挂在注册表上（`Symbol.for` 挂 globalThis）⇒ `/reload` 之后
  // 新实例接着数，不会把 `#1` 又发一次。
  let dispatchSeq = 0;
  return {
    jobs,
    dirs,
    set: (runId, job) => jobs.set(runId, job),
    get: (runId) => jobs.get(runId),
    delete: (runId) => jobs.delete(runId),
    list: () => [...jobs.values()],
    noteDir: (dir) => { if (typeof dir === "string" && dir !== "") dirs.add(dir); },
    knownDirs: () => [...dirs],
    nextDispatchSeq: () => (dispatchSeq += 1),
    get size() { return jobs.size; },
    clear: () => { jobs.clear(); dirs.clear(); },
  };
}

export function globalAsyncJobRegistry() {
  const store = /** @type {any} */ (globalThis);
  return store[JOB_REGISTRY_SYMBOL] ?? (store[JOB_REGISTRY_SYMBOL] = createAsyncJobRegistry());
}

/**
 * 会话句柄注册表（issue #654 缺陷 1）：**按 `sessionId` 键**，不是进程级单槽。
 *
 * 为什么需要它：pi 的多会话宿主（pi-web）在**一个 Node 进程里跑 N 个会话**，扩展 factory 对每个
 * 会话各调一次（pi 的 `loader.js` 把 factory 缓存在进程级 `extensionCache`，但 `await factory(api)`
 * 处是**每会话各调一次**）——所以「模块级 `let wake / piRef`」这种单槽必然被后到者覆盖：A 会话
 * 派工的 run 结算时会把通知投到 B 会话的 `pi` 上，连「父会话忙不忙」（`ctx.isIdle()`）读的也是 B 的。
 *
 * 句柄由扩展在 `session_start` 里注册（每会话一份，闭包捕获**自己那个会话的** `pi` / 唤醒器）；
 * 投递时按 `job.ownerSessionId` 查——查不到就是 `orphaned`，不允许退化成「最后一个会话」。
 * `Symbol.for` 挂 globalThis 的理由与另两个注册表同：`/reload` 之后新实例仍能查到旧 run 的归属。
 */
export function createSessionHandleRegistry() {
  /** @type {Map<string, object>} */
  const handles = new Map();
  /**
   * issue #800 判据 1：被**归属校验**挡下来的摘键次数（`sessionId` → 次数）。
   *
   * 为什么要有这一格计数：`release` 拒一次就是拒一次，但「拒了」这件事如果只落在调用方的
   * 一个 `if` 里，盘上没有任何痕迹 —— 而这条判据的整个存在理由就是**上一次有人把活会话的句柄
   * 抹掉了却没人知道**（`status.json` 上只留下 `delivery:"orphaned"`，看起来像「会话真的走了」）。
   * 计数挂在注册表上（`Symbol.for` 挂 globalThis 那一份 ⇒ `/reload` 之后仍在），投递记账时抄进
   * `job.handleReleaseRefusals` ⇒ `jobView` / `status.json` 读得到（见 `jobView` 同名字段）。
   * @type {Map<string, number>}
   */
  const refusedReleases = new Map();
  const usable = (sessionId) => typeof sessionId === "string" && sessionId !== "";
  return {
    set(sessionId, handle) {
      // 空 id / 空句柄不登记：它们只会变成「投给谁都不对」的垃圾条目。
      if (!usable(sessionId) || handle === null || handle === undefined) return false;
      handles.set(sessionId, handle);
      return true;
    },
    get: (sessionId) => (usable(sessionId) ? handles.get(sessionId) : undefined),
    has: (sessionId) => usable(sessionId) && handles.has(sessionId),
    delete: (sessionId) => handles.delete(sessionId),
    /**
     * **带归属校验的摘键**（issue #800 判据 1）：只有表里这一条**就是** `handle` 才删。
     *
     * 与裸 `delete(sessionId)` 的差别是本函数存在的唯一理由：`sessionHandle` 是 **factory 作用域**的
     * （每会话、每次 factory 调用一份），而键是 `sessionId`。同一个 `sessionId` 可以被**两次**
     * `session_start` 登记（pi 的 `/reload`、以及宿主以同一个 id 重建会话），此时**旧**实例迟到的
     * `session_shutdown` 拿裸 `delete` 就会抹掉**活**实例的登记 —— 而唯一的再登记时机是 `session_start`，
     * 已经过去了 ⇒ 此后那个会话的 job 结算永远查不到句柄，永远 `orphaned`。
     *
     * 不匹配时**保留**（不删）并**计数**：调用方拿到 `reason` 自己决定要不要再出声，但盘上这一格
     * 不许静默（`jobView.handleReleaseRefusals`）。
     *
     * @param {string} sessionId
     * @param {object} [handle] 调用方**自己那个**句柄；没给 = 调用方主张「我不认领归属，照旧删」
     * @returns {{released:boolean, reason:"released"|"held-by-other-instance"|"absent"|"no-session-id"}}
     */
    release(sessionId, handle) {
      if (!usable(sessionId)) return { released: false, reason: "no-session-id" };
      const current = handles.get(sessionId);
      if (current === undefined) return { released: false, reason: "absent" };
      if (handle !== undefined && handle !== null && current !== handle) {
        refusedReleases.set(sessionId, (refusedReleases.get(sessionId) ?? 0) + 1);
        return { released: false, reason: "held-by-other-instance" };
      }
      handles.delete(sessionId);
      return { released: true, reason: "released" };
    },
    /** 这个 owner 名下被归属校验挡下来的摘键次数（没有就是 0 —— 恒在场，不返回 `undefined`）。 */
    releaseRefusals: (sessionId) => (usable(sessionId) ? refusedReleases.get(sessionId) ?? 0 : 0),
    ids: () => [...handles.keys()],
    get size() { return handles.size; },
    clear: () => { handles.clear(); refusedReleases.clear(); },
  };
}

export function globalSessionHandleRegistry() {
  const store = /** @type {any} */ (globalThis);
  return store[SESSION_HANDLE_REGISTRY_SYMBOL]
    ?? (store[SESSION_HANDLE_REGISTRY_SYMBOL] = createSessionHandleRegistry());
}

/**
 * 投递口的返回值 → 投递事实（issue #654 缺陷 3）。
 *
 * 旧的判定是 `accepted = notify(...) !== false`：`true` 只代表「调用没抛」，随后 `claim.settle(true)`
 * 把去重位记成已投递，连重投的机会都没了。现在把三件事一起纳入判定：
 *   - `false` ⇒ `failed`（宿主/句柄显式拒绝）；
 *   - `DELIVERY_VALUES` 里的字符串或 `{delivery}` 对象 ⇒ 原样记（投递口自己说得更细，比如 `no-owner`）；
 *   - 其余真值 / `undefined` ⇒ `sent`（pi 的 `sendMessage` 契约是 `void`，不抛即“被接受”，上界见 `DELIVERY_VALUES` 表）。
 *
 * @param {unknown} verdict
 * @returns {string}
 */
function deliveryOf(verdict) {
  if (verdict === false) return "failed";
  if (typeof verdict === "string") return DELIVERY_VALUES.includes(verdict) ? verdict : "sent";
  if (verdict !== null && typeof verdict === "object") {
    const claimed = /** @type {{delivery?:unknown}} */ (verdict).delivery;
    if (typeof claimed === "string") return DELIVERY_VALUES.includes(claimed) ? claimed : "sent";
  }
  return "sent";
}

/** @param {unknown} verdict */
function notifyErrorOf(verdict) {
  if (verdict === null || typeof verdict !== "object") return undefined;
  const error = /** @type {{error?:unknown}} */ (verdict).error;
  return typeof error === "string" && error !== "" ? error : undefined;
}

/**
 * `status.json` 的落点：`<sessionDir>/outputs/<safeRunId>/status.json` —— 与 #207 的
 * `judge.log` **同一棵目录树**（一个 run 的产物集中在一处，不新造布局）。
 * 没传 `sessionDir` 的异步 run 只有内存注册表（进程活着的期间可查），**不落盘**。
 */
export function statusFilePath({ sessionDir, runId }) {
  if (sessionDir === undefined || sessionDir === null || sessionDir === "") return undefined;
  // 与 judge.log **同目录**：布局只由 core 的 artifactPaths 定一处，这里不重算 safeId。
  const { judgeLogPath } = artifactPaths({ sessionDir, runId });
  return path.join(path.dirname(judgeLogPath), "status.json");
}

/**
 * 写 `status.json`：**同目录 tmp + rename 的原子写**（读者永远看不到半截文件）。写不进去只回报错误。
 *
 * `deps` 是测试注入缝（照 `erix-run-core.js` 的 `deps.createStore` 风格，#237 R4）：
 * `mkdirSync` / `writeFileSync` / `renameSync` / `unlinkSync` 都可换；没注入时就是真 fs，
 * 行为与注入前逐字一致。**没这条缝时「原子写」一条测试都钉不住**（主 agent 实测：把它
 * 退化成「直接写同名文件」，全量测试零红）。
 *
 * 写中途失败时的三条保证（由 test/examples/erix-run-async.test.js 的 #237 R4 四条钉住）：
 *   1. **旧文件内容不被破坏**：renamed 没成功就没人动过 `status.json`；
 *   2. **不留 `.tmp-` 残留**：半截临时文件在 catch 里清掉；
 *   3. **不抛**：错误以 `{path, error}` 回报，由 `persistStatus` 放进 `job.statusWriteError`
 *      → 经 `jobView` 进查询视图与 `details`（模型看得见「这次没落盘」），不把派工/查询面带崩。
 *
 * @param {{sessionDir?:string|null, runId:string, view:object, now?:()=>number}} input
 * @param {{mkdirSync?:Function, writeFileSync?:Function, renameSync?:Function, unlinkSync?:Function}} [deps]
 */
export function writeStatusFile({ sessionDir, runId, view, now = () => Date.now() }, deps = {}) {
  const mkdir = deps.mkdirSync ?? mkdirSync;
  const writeFile = deps.writeFileSync ?? writeFileSync;
  const rename = deps.renameSync ?? renameSync;
  const unlink = deps.unlinkSync ?? unlinkSync;
  const file = statusFilePath({ sessionDir, runId });
  if (file === undefined) return { path: undefined, error: undefined };
  let tmp;
  try {
    mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    tmp = `${file}.tmp-${process.pid}-${now().toString(36)}`;
    writeFile(tmp, `${JSON.stringify(view, null, 2)}\n`, "utf8");
    rename(tmp, file);
    return { path: file, error: undefined };
  } catch (error) {
    // 半截临时文件不能留在盘上：读者只该看到 `status.json` 这一个名字。
    if (tmp !== undefined) {
      try { unlink(tmp); } catch { /* 清不掉也只能作罢：旧 status.json 已经保住了 */ }
    }
    return { path: file, error: textOf(error?.message ?? error) };
  }
}

/** 从盘上读一个 run 的状态（内存注册表 miss 时的兜底；坏文件一律当「没有」，绝不抛）。 */
export function readStatusFile({ sessionDir, runId }) {
  const file = statusFilePath({ sessionDir, runId });
  if (file === undefined || !existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 同步终局结果的**字段表**（#276 的结构修法：不再手抄）。
 *
 * 这张清单是在**模块装载期**从 core 的两个载荷构造器（`runJob` 返回值的唯一产地，
 * `erix-run-core.js` 的 `buildSuccessPayload`/`buildErrorPayload`）**现场探出来**的：
 * 上游新加一个同步字段，这张表当场变长，`jobView` 跟着把它投到 `action:"result"` /
 * `action:"status"` / `status.json` 三处——「抄漏」在结构上不会再发生（#276 与 A3/`d14f0f7`
 * 都是手抄投影拄漏，两次都没人守）。
 *
 * 两个构造器都是纯函数（不碰 fs / 网络），拿最小探针各跑一次是零成本的；两条出口都要探，
 * 因为抛错载荷多一个 `error`。探不动（上游改了签名）时不在装载期抛，只让
 * `UNPROJECTED_SYNC_FIELDS` 与测试报红。
 *
 * @returns {string[]}
 */
function probeSyncResultFields() {
  const probeInput = {
    timeout: false,
    aborted: false,
    observerErrors: [],
    metadataEvents: [],
    ledgerErrors: [],
    persistenceErrors: [],
    // feat-261204-05 ②（0.34 #881）：探针输入跟着 core 的真实入参走（`buildDiagnostics` 对新键有
    // 默认值，功向上可不加，但探针一旦与真调用方入参漂开，野出的字段表就只会在测试里报红）。
    deliverableBlindEvents: [],
    context: {},
  };
  /** @type {Set<string>} */
  const fields = new Set();
  for (const [build, source] of [[buildSuccessPayload, {}], [buildErrorPayload, new Error("#276 probe")]]) {
    try {
      const payload = build(source, probeInput);
      for (const field of Object.keys(payload ?? {})) fields.add(field);
    } catch { /* 探不动就少一个字段：由 UNPROJECTED_SYNC_FIELDS / #276 断言报红，不拖垮扩展 */ }
  }
  return [...fields];
}

/** 视图必须覆盖的同步字段全集（**派生值**，不是手抄清单）。 */
export const SYNC_RESULT_FIELDS = Object.freeze(probeSyncResultFields());

/**
 * 终局事实的**逐字段口径表**：只回答「这个字段怎么投（含未终局时的零值形状）」，
 * **不回答「有哪些字段」**（后者由 `SYNC_RESULT_FIELDS` 定）——所以加字段只需要在一处登记口径，
 * 而口径没登记也不会丢数据（走 `projectUnknownField`），只是 `UNPROJECTED_SYNC_FIELDS` 非空报红。
 * feat-261204-05：这张表 **导出来**，让测试能直接断言「某类字段故意不在表里」
 * （缺席即事实的那类，见 `ABSENT_MEANS_UNDETECTED_SYNC_FIELDS`），而不是只能靠反向探映射。
 */
export const TERMINAL_FIELD_SHAPES = {
  ok: (payload) => payload?.ok ?? null,
  finalText: (payload) => (typeof payload?.finalText === "string" ? payload.finalText : ""),
  rounds: (payload) => payload?.rounds ?? 0,
  // issue #1342：口径范围说明键。它们与 `rounds` / `usage` 同生命周期，但值不是「这次跑了多少」
  // 而是「这个数是什么口径」——口径本身是恒定事实，所以未终局时数值给零值、口径照样给常量
  // （与 `rounds: 0` / `usage: 零值` 同形：三处异步面恒在场，读的人不必分两种形状）。
  // 不登记就会落进 `UNPROJECTED_SYNC_FIELDS`（#276 R2② 那条「恒为空」的看守）。
  roundsScope: (payload) => payload?.roundsScope ?? "identity",
  truncated: (payload) => payload?.truncated ?? false,
  usage: (payload) => payload?.usage ?? { input_tokens: 0, output_tokens: 0 },
  usageScope: (payload) => payload?.usageScope ?? "lastInvocation",
  termination: (payload) => payload?.termination ?? null,
  verification: (payload) => payload?.verification ?? null,
  timeout: (payload, job) => payload?.timeout === true || job?.timedOut === true,
  aborted: (payload, job) => payload?.aborted === true || job?.status === "aborted",
  // 沿用 core 的 `resolveArtifacts` 口径（宁给 `null` 不猜路径），不在视图里另写一份。
  artifacts: (payload, job) => {
    const artifacts = payload?.artifacts ?? resolveArtifacts(job?.persistence ?? {});
    return {
      transcriptPath: typeof artifacts?.transcriptPath === "string" ? artifacts.transcriptPath : null,
      judgeLogPath: typeof artifacts?.judgeLogPath === "string" ? artifacts.judgeLogPath : null,
    };
  },
  extensionCount: (payload) => payload?.extensionCount ?? 0,
  maxExtensions: (payload) => payload?.maxExtensions ?? 0,
  resumable: (payload) => payload?.resumable === true,
  // #276 的主角。#266 的 `notesLifecycle` 就在它下面，所以三处下游（status/result/status.json）一起活。
  // feat-261204-05 ②③（0.34 #881）同一受益方：`diagnostics.deliverableBlind` 与合成一份后的
  // `diagnostics.persistenceErrors`（引擎那份原样 + 只补引擎没有的本层 channel 记录，见
  // `mergePersistenceBills`）都在
  // `diagnostics` **整块**里 ⇒ 不新增顶层同步字段，`UNPROJECTED_SYNC_FIELDS` 仍靠这条口径恒为空；
  // 异步面也不自己重算（投影只读 `payload.diagnostics`，两边同一份账）。
  // feat-261204-05 ⑤（0.36 #1074）同一受益方：`diagnostics.engineFailure`（引擎失败预算账）也住在
  // `diagnostics` 整块里 ⇒ 同样不新增顶层字段，`UNPROJECTED_SYNC_FIELDS` 仍恒为空。
  diagnostics: (payload) => payload?.diagnostics ?? null,
  error: (payload, job) => payload?.error
    ?? (job?.cancelReason === undefined ? undefined : { name: "AbortError", message: job.cancelReason }),
};

/** 探到的同步字段里本层还没定投影口径的那些——恒为空才算健康，非空即缺陷（#276 的看守）。 */
export const UNPROJECTED_SYNC_FIELDS = Object.freeze(
  SYNC_RESULT_FIELDS.filter((field) => TERMINAL_FIELD_SHAPES[field] === undefined),
);

/**
 * feat-261204-05 ①（0.34 #862）：**缺席本身就是事实**的同步字段。
 *
 * `finalTextShape` 的契约是「没检测到 ⇒ 整键缺席，引擎绝不写 `false`」。而
 * `TERMINAL_FIELD_SHAPES` 里的口径全部是「未终局也给个零值」（查询侧不必分两种形状，#276 R2④）——
 * 这两条对这类字段是矛盾的：替它造一个 `null`/`false` 就是把「没检测」渲染成「检测过」。
 * 所以这类字段**不进** `TERMINAL_FIELD_SHAPES`，而是由 `projectTerminalFacts` 的「载荷自带的键
 * 原样透传」那一段接手：同步面有，三处异步面就有；同步面没，三处也都不得出现（#276 同形）。
 * 下面的显式守门是为了：将来若有人给它们登记了零值口径（或被探进字段表），缺席仍然是缺席。
 */
export const ABSENT_MEANS_UNDETECTED_SYNC_FIELDS = Object.freeze(["finalTextShape"]);

/**
 * 同步终局载荷 → 视图的终局事实块：字段集 = `SYNC_RESULT_FIELDS` ∪ 载荷自带的键。
 * 还没终局（没载荷）时字段仍然恒在场（与 #261 的 `finalText: ""` 同口径，查询侧不必分两种形状）。
 */
function projectTerminalFacts(job) {
  const payload = job?.payload;
  /** @type {Record<string, any>} */
  const facts = {};
  for (const field of SYNC_RESULT_FIELDS) {
    const shape = TERMINAL_FIELD_SHAPES[field];
    // 没登记口径的字段：**原样透传、缺位给 null，绝不静默丢**（地板）。
    facts[field] = shape === undefined ? (payload?.[field] ?? null) : shape(payload, job);
  }
  // 真值源比探针多知道的字段（宿主自己注入的 runJob、或装载期没探到的新字段）也不许丢。
  for (const field of Object.keys(payload ?? {})) {
    if (facts[field] === undefined) facts[field] = payload[field];
  }
  // feat-261204-05 ①：「缺席 = 没检测到」那一类字段反向守门——载荷里没有就连键删掉，
  // 绝不留下上面零值口径造出来的 `null`（0.34 #862 的红线：不许替引擎写 false / null 冒充检测过）。
  for (const field of ABSENT_MEANS_UNDETECTED_SYNC_FIELDS) {
    if (payload?.[field] === undefined) delete facts[field];
  }
  return facts;
}

/**
 * job → 可序列化视图（也是 `status.json` 的内容）。
 *
 * **形状主张（#276）**：终局视图 = **同步终局结果的每一个字段**（由 `projectTerminalFacts` 从
 * core 的载荷构造器派生，不手抄）**再加** job 自己的运行时事实。所以 `action:"result"` /
 * `action:"status"` / `status.json` 三处与同步返回同形（`diagnostics` 整块、`termination` 完整形状），
 * 而三处本来就共用这一个 `jobView`，不存在第二份拼装。
 * 刻意只给子集的是**另外两个视图**（都不是终局面）：`handleOf`（派工即返回的句柄）与
 * `action:"list"` 的摘要行——两者的键集合均有测试钉死，README「异步执行」一节写了理由。
 *
 * 四件套 = `termination.reason` / `truncated` / `rounds` / `usage`；`artifacts` 走 core 的
 * `resolveArtifacts`（**同一份 `existsSync` 口径**，不在这里另写一遍「宁给 null 不猜路径」）。
 */
export function jobView(job, { now = () => Date.now() } = {}) {
  ensureSteerLedger(job); // issue #942 B1：视图入口先幂等迁移跨 /reload 复用的旧 job，保证 `steerPending === steerLog.filter(injected!==true).length` 对旧 job 也诚实成立
  return {
    // —— job 自己的运行时事实（异步面独有，同步返回里没有）
    runId: job.runId,
    status: job.status,
    cwd: job.cwd,
    // issue #1295：`model` = **本次 run 真用的模型**（终局后 = `diagnostics.model`；未终局/引擎没报
    // 解析值 ⇒ null，**绝不拿 override 冒充**）；`modelRequested` = 派工参数里的 override（没传就是 null）。
    // 两个名字答两个问题：旧形状把 override 塞在 `model` 里，没传 override 时盘上永远是 null，
    // 「槽位模型叫什么」这件事实三处异步面（status/result/status.json）谁也看不到。
    // 旧形状 job（跨 /reload 前的内存 job）没有 `modelRequested`，它的 `job.model` 记的正是 override
    // ⇒ 迁进 `modelRequested`，而 `model` 只认 `diagnostics.model`（没解析值就是 null，不猜）。
    model: job.payload?.diagnostics?.model ?? null,
    modelRequested: job.modelRequested ?? job.model ?? null,
    maxRounds: job.maxRounds,
    timeoutMs: job.timeoutMs,
    sessionDir: job.sessionDir ?? null,
    statusPath: job.statusPath ?? null,
    quiet: job.quiet === true,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    elapsedMs: job.startedAt === undefined ? null : (job.finishedAt ?? now()) - job.startedAt,
    // issue #1342：`elapsedMs` 只计**本次宿主调用**（起表在派工、停表在结算），跨 resume 的会话
    // 墙钟跨度不在这里（实测样本：status 记 229s，账本首轮→末轮跨度 10,709s）。与 `elapsedMs`
    // 同族：派生值，所以只在 `jobView` 里给，不进 core 的同步载荷字段表。
    elapsedMsScope: "lastInvocation",
    // —— 同步终局面：字段集从真值源派生，一个不拾（#276：`diagnostics` 就是这么丢的）
    ...projectTerminalFacts(job),
    // —— 异步面独有：落盘与进度
    statusWriteError: job.statusWriteError,
    progressTail: (job.progress ?? []).slice(-10),
    // —— 异步面独有：**投递事实**（issue #654 缺陷 2）。四个字段**恒在场**（未尝试时 `null` / `0`），
    //    不是「投成功了才写」——`status.json` 是 `/reload`、pi 重启后唯一残留，
    //    「投没投出去 / 投给了哪个会话 / 为什么没投成」必须能在盘上读到（口径照 #261 R4③）。
    //    它们在 `jobView` 里而不是只在内存 job 上：`status.json` 的内容就是这个函数的返回。
    ownerSessionId: job.ownerSessionId ?? null,
    // #659 第 5 格：`sessionIdOf()` 真抛过异常时的原文（`no-owner` 的根因不能只靠推断）。
    ownerSessionError: job.ownerSessionError ?? null,
    delivery: job.delivery ?? null,
    notifyTargetSessionId: job.notifyTargetSessionId ?? null,
    notifyError: job.notifyError ?? null,
    // #659 第 1 格：已经排出去的重试次数（上限 = `NOTIFY_RETRY_DELAYS_MS.length`）。
    notifyRetries: job.notifyRetries ?? 0,
    // #665：投递诊断的**那句人话**（`delivery` 不是 `sent` 时非空）。与 `elapsedMs` 同族：派生值，
    // 但物化在视图里——调用方读的是文案（`erix-run-format.js` 原样打这一句），`status.json` 读的是同一句，
    // 不必自己拿 `delivery` + `notifyError` + `notifyRetries` + `ownerSessionError` 去拼。
    // 恒在场：没尝试过 / 投成功（`sent` 不贴噪音）时是 `null`。
    deliveryNote: job.deliveryNote ?? null,
    deduped: job.deduped ?? 0,
    // issue #800 判据 1：这个 job 的 **owner 会话**名下，有几次「摘句柄」被**归属校验**挡了下来。
    // 恒在场（没挡过是 `0`，不是缺键）。它不是一条投递事实，而是投递事实的**根因候选**：
    // `0` 与 `N>0` 分开的正是「owner 真的走了」与「有个旧扩展实例迟到了，但它没摸掉活的登记」。
    // 计数的真值源在 `createSessionHandleRegistry().release`，`recordDelivery` 把它抄进 job（否则
    // 只读 `status.json` 的会话看不见）。
    handleReleaseRefusals: job.handleReleaseRefusals ?? 0,
    // issue #800 判据 5：有几次迟到实例的 `session_shutdown` 想清这个 job 的定时器、被**归属校验**挡下。
    // 恒在场（没挡过是 `0`）。它是「为什么这个 job 的看门狗还活着」的直接答案：没这个计数，读者只能
    // 从「还活着」反推「有人模过但它没清掉」。真值源在 `shutdown(ownerSessionId, sessionHandle)`。
    shutdownTimerSkips: job.shutdownTimerSkips ?? 0,
    // issue #800 判据 3：这个 job 被判 `orphaned` 之后，因 owner 重新登记而被**补投**过几次。
    // 恒在场（没补过是 `0`）。与 `delivery` 一样是结构化事实：只看 `delivery: "sent"` 分不出「一次就投成」
    // 与「owner 回来后补投才成」，而这两个事实对调用方是不同回事（后者中间确实静默过一段）。
    // `orphanRecoveries > 0` 与 `delivery === "sent"` 同时成立 ⇒ 这一条是补回来的。
    orphanRecoveries: job.orphanRecoveries ?? 0,
    orphanRecoveredAt: job.orphanRecoveredAt ?? null,
    // issue #753 C2：**转向收件箱的队列长度**（可观测面，判据 4）。恒在场（没 steer 时是 `0` 而不是
    // 缺键），与 `delivery` 同族：`status.json` 的内容就是这个函数的返回 ⇒ 盘上那一份与
    // `action:"status"` / `"result"` 的视图**同形**，不必自己数。它是**内存队列**的当下长度
    // （入队 +1、被内层 run 取走一条 -1），不是「注入成功了几条」——后者是引擎的账，
    // 在 `diagnostics.steer.injected`（只在终局之后才有）。
    steerPending: Number.isSafeInteger(job.steerInbox?.length) ? job.steerInbox.length : 0,
    // issue #942：**转向全量账**，与 `steerPending` 同源（同一份事实，不另记第二个数）。恒在场（没 steer 过是 `[]`，
    // 不是缺键）；每条是 { text, at, injected } 的**浅拷贝**（`text` 原样不截断，拷贝避免调用方改到内部对象）。
    // 判据：steerPending === steerLog.filter(e => e.injected !== true).length 恒成立。
    steerLog: Array.isArray(job.steerLog) ? job.steerLog.map((e) => ({ ...e })) : [],
    // —— 异步面独有：**续跑坐标**（issue #659 第 6 格）。与 `delivery` 同族：只读 `status.json` 的
    //    别的会话不必从 `diagnostics.resume` 里挖，也不必自己去拼 `<sessionDir>/<runId>.jsonl`。
    //    取值与 `resumable` **同源**（都是 core 的 `resumeFactsOf` 经 `buildSuccessPayload` 落到
    //    `diagnostics.resume`）：还没终局时是 `null`（「还没有坐标事实」，不是「不能续跑」），
    //    终局后与 `resumable` 一起出现，不可能一个说能续、一个说没坐标。
    resume: job.payload?.diagnostics?.resume ?? null,
  };
}

/**
 * issue #753 C2：**转向收件箱 → 引擎轮边界槽位**的接线（判据 2）。
 *
 * 引擎那一侧（C1，已在 main）：`capabilities.hooks.nextUserTurn` 是**同步**槽位，每个轮边界问一次
 * （位置在 `throwIfAborted(signal)` 之后、轮切片开窗之前），回的字符串会被追加成一条**真的**
 * `role:"user"` 轮进下一轮记录，`null` / `undefined` ⇒ 零行、零事件、账本逐字不变（`docs/host-consumer-contract.md`
 * 的「轮边界的主机转向」一节）。契约要点在本层的落点：
 *
 * - **每次只交队首一条**：其余留在队列里等下一个轮边界（判据 2 的 FIFO），队列空时回 `null`。
 * - **同步**：钩子里只有 `Array.shift` 与一次 push，没有任何 await / IO —— 慢钩子是宿主的事（契约明说）。
 * - **装配时机**：引擎在 `runToolLoop` 入口一次性捕获这个钩子（`src/loop/orchestrator.js` 的
 *   `capabilityHooks.nextUserTurn`），所以钩子必须在**装配时**就在位。本层的判据是「该 job 真有收件箱
 *   才装」（见 `steerHookDeps`）：**同步面没有收件箱 ⇒ 一个钩子都不装**，options 对象逐字不多一个字节。
 *   异步面装了钩子但**没人 steer** 时，钩子每轮回 `null` ⇒ 引擎那一侧的账是「问了 N 次、注入 0 次」，
 *   账本与事件序列与不装钩子的 run 逐字一致（C1 契约的硬保证，本层测试钉住事件面）。
 *
 * @param {object} job 带 `steerInbox` 的 job
 * @returns {() => string|null} 引擎的 `capabilities.hooks.nextUserTurn`
 */
/**
 * 跨 `/reload` 复用的旧 job 的**一次性账本迁移**（issue #942 评审 B1）。
 *
 * 升级前创建的 job 可能只有 `steerInbox`（裸字符串队列）而**没有** `steerLog`；注册表挂在
 * `Symbol.for` 上 ⇒ `/reload` 后同一个进程里的旧 job 会被**复用**。交接改成按**对象身份**标注后，
 * 这种 job 的收件箱里必须放**与 `steerLog` 同一个对象**，否则钩子 `shift()` 走的是旧话、却按 FIFO
 * 标到新话那条 ⇒ 账本说谎。这里把它补齐（就地改同一个 job，返回它本身）：
 * - `steerLog` **已是数组** ⇒ 已经迁移过（或本就是新版 job，收件箱里已是同源对象）⇒ **幂等**直接返回。
 * - 否则把 `steerInbox` 里现存的裸字符串重建为账项 `{ text, at: null, injected: false }`——
 *   `at` 一律 `null`：这是跨版本升级的一次性重建，**未知时间不伪造**（旧 job 的入队时刻已丢失）。
 *   再把 `steerInbox` 换成「未注入的那些账项对象」，迁移后
 *   `steerPending === steerLog.filter(e => e.injected !== true).length` 对旧 job 也重新成立。
 *
 * @param {object} job 可能只有裸字符串 `steerInbox`、没有 `steerLog` 的旧 job
 * @returns {object} 同一个 `job`（就地迁移）
 */
export function ensureSteerLedger(job) {
  if (job === undefined || job === null) return job;
  if (Array.isArray(job.steerLog)) return job; // 幂等：已是数组 = 已迁移 / 新版 job（收件箱里已是同源对象）
  const legacy = Array.isArray(job.steerInbox) ? job.steerInbox : [];
  const rebuilt = legacy.map((item) => ({
    text: typeof item === "string" ? item : item?.text,
    at: null, // 一次性重建：旧 job 的入队时刻已丢失，未知时间不伪造
    injected: false,
  }));
  job.steerLog = rebuilt;
  job.steerInbox = rebuilt.filter((entry) => entry.injected !== true);
  return job;
}

export function createSteerHook(job) {
  ensureSteerLedger(job); // 装配处先迁移旧 job（跨 /reload 复用），保证收件箱里是同源账项对象
  return function nextUserTurn() {
    const inbox = job?.steerInbox;
    const item = Array.isArray(inbox) && inbox.length > 0 ? inbox.shift() : undefined;
    const text = typeof item === "string" ? item : item?.text;
    if (typeof text !== "string" || text === "") {
      // 队列空：回 `null` 而不是 `undefined` —— 两者引擎都当「本轮无事」，但显式的 `null` 让
      // 「钩子装了、这次没东西」在测试与阅读时是一个**说得出的决定**。
      return null;
    }
    job.steerInjected = (job.steerInjected ?? 0) + 1;
    // issue #942 评审 B1：交出队首的同时**按对象身份**标注——`shift()` 出的 `item` 若与 `steerLog` 同源（对象），就直接标它 `injected:true`；
    // 不靠 FIFO 猜「第一条未注入」。裸字符串 = 旧 job 遗留（未经 `ensureSteerLedger` 迁移），没有对应账项可标。不新建条目。
    if (item !== null && typeof item === "object") item.injected = true;
    // 进度通道只是**旁证**，别把它当账：`jobView` 只把最后 10 行放进 `progressTail`（见上面的 `slice(-10)`），
    // 真上游实测一个 7 轮、`injected=1` 的 run 里这句已被挤出窗口 ⇒ 权威账只有队面 `steerPending` 与终局 `diagnostics.steer`。
    if (Array.isArray(job.progress)) {
      job.progress.push(`steer 已交给内层 run（队列还剩 ${inbox.length} 条）：${text.slice(0, STEER_PROGRESS_PREVIEW_CHARS)}`);
      if (job.progress.length > 400) job.progress.splice(0, job.progress.length - 400);
    }
    return text;
  };
}

/**
 * 该 job 要不要给内层 run 装转向钩子（判据 2 的闸门）：**只有真有收件箱的 job 才装**。
 *
 * 收件箱只在 `start()`（异步派工）里建，所以这条闸门同时是「同步面不能 steer」的实现事实：
 * 同步面根本没有 job 对象 ⇒ 没有 `nextUserTurn` ⇒ `capabilities.hooks` 里连这个键都没有。
 *
 * @param {object|undefined} job
 * @returns {Record<string, unknown>} 要并给 `runJob` 的 deps（不装时是**空对象**）
 */
export function steerHookDeps(job) {
  if (job === undefined || !Array.isArray(job.steerInbox)) return {};
  return { nextUserTurn: createSteerHook(job) };
}

/**
 * 立即返回的句柄（工单 R1/机制 1 的形状）。
 *
 * **它是刻意的子集（#276），但不是「旧语义的子集」**：#1295 起它是 **10 键**，新增的
 * `modelRequested` 是派工 override 的唯一可见面（`model` 改报「本次 run 真用的模型」，派工那一刻
 * 解析值未知 ⇒ null）。四件套在派工那一刻还不存在，句柄仍只负责让宿主拿住 `runId` 去查；
 * 它**不是**终局面，所以不能拿它的字段少当「异步视图本来就可以缺字段」的借口
 * （终局视图的覆盖规矩在 `jobView` 上面，`syncOnlyFields` 为空）。键集合由
 * `#234 R1` / `#237 R2` / `#276 R2⑤` 钉死（#1295 按新契约把这四处加上了 `modelRequested`）。
 */
export function handleOf(job) {
  return {
    runId: job.runId,
    status: job.status,
    cwd: job.cwd,
    // issue #1295：语义与 `jobView` 同一句话——`model` = 本次 run 真用的模型（派工那一刻终局还没
    // 发生，解析值未知 ⇒ null，绝不拿 override 冒充）；`modelRequested` = 派工参数里的 override
    // （没传就是 null；旧形状 job 的 `job.model` 正是 override ⇒ 迁到这里）。
    // 句柄是**刻意的子集**，但不是「旧语义的子集」：这里多出的 `modelRequested` 是 override 的
    // 唯一可见面（旧形状里派工文本拿 `model` 报 override，新形状不能把它弄丢）。
    model: job.payload?.diagnostics?.model ?? null,
    modelRequested: job.modelRequested ?? job.model ?? null,
    maxRounds: job.maxRounds,
    timeoutMs: job.timeoutMs,
    sessionDir: job.sessionDir ?? null,
    statusPath: job.statusPath ?? null,
    quiet: job.quiet === true,
  };
}

/**
 * 异步运行时：把「派工 → 落状态 → 完成投递」这条链从工具调用里搬出来。
 *
 * @param {{
 *   home?:string, env?:NodeJS.ProcessEnv, now?:()=>number,
 *   runJob?:(params:object, opts:{signal:AbortSignal, onProgress?:(line:string)=>void, runId:string, resumeTarget?:object, nextUserTurn?:()=>string|null})=>Promise<any>,
 *   notify?:(job:object, content:string, opts:{triggersTurn:boolean, outcome:string, session?:object})=>unknown,
 *     // 返回值就是投递事实（见 `deliveryOf`）：`false` / `{delivery:"failed", error}` ⇒ failed；
 *     // `DELIVERY_VALUES` 里的字符串（或 `{delivery}`）⇒ 原样记账；其余真值 / `undefined` ⇒ sent。
 *     // `session` 是**派工会话的句柄**（按 `job.ownerSessionId` 从 `sessionHandles` 查出来的），
 *     // 查不到时本层根本不调 notify（记 `orphaned`），所以投递口拿不到“别的会话的 pi”。
 *   sendRegistry?:object, registry?:object, sessionHandles?:object,
 *   setTimeout?:Function, clearTimeout?:Function,
 *     // 定时器注入缝（#659 第 1 格）：run 级看门狗与投递重试都走这两个，单测拿假时钟不用真等 30 秒。
 *     // 没注入时就是全局 `setTimeout` / `clearTimeout`，行为与注入前逐字一致。
 *   deps?:object,   // 透传给 core.runErixRun 与 writeStatusFile（后者的 fs 注入缝见 #237 R4）,
 * }} [options]
 */
export function createAsyncRuntime(options = {}) {
  const now = options.now ?? (() => Date.now());
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  /** 定时器（注入缝，见 `options.setTimeout`）：看门狗与投递重试共用同一对。 */
  const setTimeoutFn = options.setTimeout ?? setTimeout;
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout;
  const registry = options.registry ?? globalAsyncJobRegistry();
  const sendRegistry = options.sendRegistry ?? globalCompletionSendRegistry();
  /** 会话句柄表（#654）：`sessionId` → 那个会话的投递句柄；默认是进程级按会话键的那一份。 */
  const sessionHandles = options.sessionHandles ?? globalSessionHandleRegistry();
  const deps = options.deps ?? {};
  /** 内层 run 的唯一注入缝（单测拿它换掉真引擎；默认就是 core.runErixRun） */
  const runJob = options.runJob ?? ((params, opts) => runErixRun(params, {
    ...deps,
    env,
    home,
    now,
    ...(opts.runId === undefined ? {} : { runId: opts.runId }),
    // #207 R2：异步派工的续跑坐标已经在 `start()` 里解过（job 的 runId / sessionDir 靠它对齐），
    // 这里原样交给 core，免得两边各解一份、解出两个答案。
    ...(opts.resumeTarget === undefined ? {} : { resumeTarget: opts.resumeTarget }),
    signal: opts.signal,
    ...(opts.onProgress === undefined ? {} : { onProgress: opts.onProgress }),
    // issue #753 C2 的落地缺陷（本行是本片的正题）：`start()` 把转向钩子放在**第二个参数**上
    // （`...steerHookDeps(job)` ⇒ `opts.nextUserTurn`），而这层默认包装是**生产路径**——
    // `erix-run.ts` 建 runtime 时既没传 `runJob` 也没传 `deps`，用的就是它。以前这里只转
    // runId / resumeTarget / signal / onProgress 四个键 ⇒ 钩子在 `runErixRun` 里永远看不见：
    // steer 被接受、`steerPending` 涨、零报错，但内层 run 一次也没被问（沉默成功族）。
    // 形状与其余可选键逐字一致：**没递就不多一个键**（口径同 `resumeTarget` / `onProgress`）。
    ...(opts.nextUserTurn === undefined ? {} : { nextUserTurn: opts.nextUserTurn }),
  }));
  /** 完成通知的投递口（生产接 parent-wake；单测收集调用次数） */
  const notify = options.notify ?? (() => true);

  const persistStatus = (job) => {
    // `deps` 一路传到落盘（#237 R4 的注入缝）：没注入时 writeStatusFile 用的就是真 fs。
    const written = writeStatusFile({ sessionDir: job.sessionDir, runId: job.runId, view: jobView(job, { now }), now }, deps);
    job.statusPath = written.path ?? job.statusPath;
    if (written.error !== undefined) job.statusWriteError = written.error;
    return job.statusPath;
  };

  /**
   * 记一笔投递事实（#654 缺陷 2）。四个字段都进 `jobView` → `status.json`，所以调用顺序比“记得写”更重要：
   * 见下面 `notifyThenPersist`（**先投递、后落盘**）。
   *
   * @param {object} job
   * @param {string} delivery
   * @param {{target?:string|null, error?:string}} [facts]
   */
  const recordDelivery = (job, delivery, facts = {}) => {
    job.delivery = delivery;
    // `null` 也是事实（“没有目标会话”），只有 `undefined`（= 调用方没提供）才不动旧值。
    if (facts.target !== undefined) job.notifyTargetSessionId = facts.target;
    job.notifyError = facts.error;
    // issue #800 判据 1「不许静默」：把该 owner 名下被**归属校验**挡下来的摘键次数抄进 job。
    // 为什么抄在这里而不是只在注册表里：盘上只读 `status.json` 的会话读不到注册表，而「有人试过摘
    // 这个会话的句柄、没摘成」恰好是「为什么这条投递看起来怪」的根因候选。恒在场（没挡过 = 0）。
    job.handleReleaseRefusals = sessionHandles.releaseRefusals?.(job.ownerSessionId) ?? 0;
    // #665：投递事实一变就把那句人话重写一遍（原位替换，不是追加）。
    refreshDeliveryNote(job);
    return delivery;
  };

  /**
   * job 持有的**全部**定时器一起清（#658 / #659 第 1 格：**同一份生命周期**）。
   *
   * 现在一个 job 上有两根定时器：run 级看门狗（`job.watchdog`，超时终局）与完成投递的有界重试
   * （`job.notifyRetry`）。**只有 `settle` 与 `action:"cancel"` 两处走这里**（看门狗到点那条路径自己把
   * `job.watchdog` 置空，不经过本函数），所以「新加一根定时器忘了清」在结构上只剩一处可能出错。
   *
   * ⚠ issue #875 S2：`shutdown` **不再走这里** —— 那两根定时器的**归属**不同（看门狗归 run、投递重试归
   * 投递），会话事件按 `reason` 分流，见 `clearJobWatchdog` / `clearNotifyRetry` 与 `shutdown` 的注释。
   *
   * @param {object} job
   */
  const clearJobTimers = (job) => {
    clearJobWatchdog(job);
    clearNotifyRetry(job);
  };

  /** run 级看门狗：**归 run**，只有 settle / 到点 / cancel 能摘。`shutdown` 一律不摘（见 `shutdown` 的注释）。 */
  const clearJobWatchdog = (job) => {
    if (job.watchdog !== undefined) { clearTimeoutFn(job.watchdog); job.watchdog = undefined; }
  };

  /** 完成投递的有界重试：**归投递**，`/reload` 不摘（新实例重新登记句柄后这一档还能投出去）。 */
  const clearNotifyRetry = (job) => {
    if (job.notifyRetry !== undefined) { clearTimeoutFn(job.notifyRetry); job.notifyRetry = undefined; }
  };

  /**
   * 投失败后的**有界重试**（#659 第 1 格）：按 `NOTIFY_RETRY_DELAYS_MS` 的三档各重投一次。
   *
   * 为什么需要它：`claim.settle(false)` 只把去重条目删掉（#656 已修好那半边），**没有任何第二个
   * 调用者会再来一次** —— 释放的去重位白白空着，一次 `failed`（或 `/reload` 窗口里的失效句柄）
   * 就是永久静默。
   *
   * 有界性三条：① 档数固定为 `NOTIFY_RETRY_DELAYS_MS.length`（重试上限 3 次）；② 同一时刻只挂一根
   * 定时器（`job.notifyRetry` 非空就不重复排）；③ 已经 `sent` 就把剩下的档撤掉。
   *
   * @param {object} job
   * @returns {boolean} 这次是否真的排了一档
   */
  const scheduleNotifyRetry = (job) => {
    if (job.notifyRetry !== undefined) return false;
    const attempt = job.notifyRetries ?? 0;
    if (attempt >= NOTIFY_RETRY_DELAYS_MS.length) return false;
    const delay = NOTIFY_RETRY_DELAYS_MS[attempt];
    job.notifyRetries = attempt + 1;
    job.notifyRetryAt = now() + delay;
    // #665：句子里的「已重试 N 次」读的就是 `notifyRetries`，所以排档之后要再刷一次
    // （原位替换 ⇒ 刷两次也只有一段）。
    refreshDeliveryNote(job);
    const timer = setTimeoutFn(() => {
      job.notifyRetry = undefined;
      // 到点重投：**重算 `isIdle()`**（投递口每次都重新问一次父会话忙不忙）并按 `ownerSessionId`
      // 重新查一次句柄（`/reload` 窗口里旧句柄的失效上下文会被新实例救回）。
      notifyThenPersist(job);
    }, delay);
    job.notifyRetry = timer;
    // 重试不该把 node 进程钉住（与看门狗同一条）。
    timer?.unref?.();
    return true;
  };

  /**
   * 完成投递（**带去重** + **按会话隔离**）。`sendRegistry.claim` 不是 owned 就直接返回 —— 同一 run 的终局
   * 可能被看门狗与内层返回各触发一次，`/reload` 后旧闭包还可能再来一次，只许投一次。
   *
   * 归属校验（#654 缺陷 1）：投递目标只从 `job.ownerSessionId` 查 `sessionHandles`，**没有任何回退到
   * “进程里最后启动的那个会话”的路径**。查不到就记 `orphaned` 并**不调 notify**。
   *
   * @param {object} job
   * @returns {{delivered:boolean, deduped:boolean, delivery:string, triggersTurn?:boolean}}
   */
  const notifySettled = (job) => {
    // #207 R2：键 = **这一次派工**，不是 `runId`。续跑让同一个 run 合法地结算多次（每次都是一次
    // 新的工具调用），而同一个 job 内部的重复结算（看门狗 + 内层返回、`/reload` 后旧闭包）仍然
    // 共用一个键 ⇒ #654 的去重语义不变，只是不再把「续跑」误判成重复投递。
    const key = `erix-run:${job.notifyKey ?? job.runId}`;
    const claim = sendRegistry.claim(key, now());
    if (claim.owned !== true) {
      job.deduped = (job.deduped ?? 0) + 1;
      // 去重**不覆盖**已有的投递事实：先到的那次已经写了 `sent`，那一份才是事实；
      // 只有在同一个 job 上还没记过任何投递时（`/reload` 后的新实例、或被看门狗先抢到）才记 `deduped`。
      if (job.delivery === undefined) recordDelivery(job, "deduped", { target: job.notifyTargetSessionId });
      return { delivered: false, deduped: true, delivery: job.delivery ?? "deduped" };
    }
    const view = jobView(job, { now });
    const outcome = job.status === "completed" || job.status === "failed" || job.status === "aborted"
      ? job.status : outcomeOf(job.payload);
    const triggersTurn = completionTriggersTurn({ quiet: job.quiet, outcome });
    const content = `[erix_run ${job.runId}] ${outcome}`
      + ` termination=${view.termination?.reason ?? "?"} rounds=${view.rounds}`
      + ` ↑${view.usage?.input_tokens ?? 0}/↓${view.usage?.output_tokens ?? 0}`
      + ` timeout=${view.timeout} aborted=${view.aborted}`
      + ` transcript=${view.artifacts.transcriptPath ?? "none"} judgeLog=${view.artifacts.judgeLogPath ?? "none"}`
      + (view.error?.message ? ` error=${view.error.message}` : "")
      + `；用 erix_run(action:"result", runId:${JSON.stringify(job.runId)}) 取完整终局。`;
    const ownerSessionId = typeof job.ownerSessionId === "string" && job.ownerSessionId !== ""
      ? job.ownerSessionId : undefined;
    const session = ownerSessionId === undefined ? undefined : sessionHandles.get(ownerSessionId);
    if (ownerSessionId !== undefined && session === undefined) {
      // 派工会话已不在（会话关了 / 扩展实例换了）：**不投给任何存活会话**。
      recordDelivery(job, "orphaned", { target: ownerSessionId });
      // 没投出去 ⇒ 去重位让给将来（由 `notifyThenPersist` 排下一档重试）。
      claim.settle(false, now());
      return { delivered: false, deduped: false, delivery: "orphaned", triggersTurn };
    }
    let delivery = "failed";
    try {
      const verdict = notify(job, content, { triggersTurn, outcome, session });
      delivery = deliveryOf(verdict);
      recordDelivery(job, delivery, {
        target: ownerSessionId ?? null,
        // #659 第 5 格：`no-owner` 的根因不能只靠「没有会话身份」这句推断——`sessionIdOf()` 真抛过异常时
        // 把原文一并落进 `notifyError`（否则盘上只有一个 `delivery:"no-owner"`，没有任何解释）。
        error: notifyErrorOf(verdict) ?? (delivery === "no-owner" ? job.ownerSessionError : undefined),
      });
    } catch (error) {
      // 投不出去：去重注册表要把它让给下一次重试（照 pi-subagents sendCompletion 的 try/catch 口径）
      delivery = recordDelivery(job, "failed", {
        target: ownerSessionId ?? null,
        error: textOf(error?.message ?? error),
      });
    }
    // 缺陷 3：只有**真的投出去**（sent）才把去重位记成已投递；其余一律 `settle(false)`（条目删掉），
    // 让将来的重投还有机会。旧代码是 `notify(...) !== false` ⇒ true 就锁死，连重投机会都没了。
    claim.settle(delivery === "sent", now());
    return { delivered: delivery === "sent", deduped: false, delivery, triggersTurn };
  };

  /**
   * “先投递、后落盘”（#654 缺陷 2 的**顺序坑**）。`status.json` 的内容就是 `jobView` 的投影：
   * 先落盘那一刻 `delivery` / `notifyTargetSessionId` 还没被赋值 ⇒ 盘上永远是空值，加字段等于没加。
   * 投递链上真抛了也收成 `delivery:"failed"` 的可机读事实，**绝不跳过落盘**
   * （盘上没有终局比投递失败更糟：查询侧会永远停在 running）。
   *
   * #659 第 1 格：这也是**重试的入口**——没投成（`delivery !== "sent"`）就排下一档，投成了就把剩下的
   * 档撤掉。重试到点后调的也是这个函数，所以「重投 + 落盘」永远是同一条链，不会出现「重投成功但盘上
   * 还写着 failed」的盘面。
   */
  const notifyThenPersist = (job) => {
    let result;
    try {
      result = notifySettled(job);
    } catch (error) {
      recordDelivery(job, "failed", {
        target: job.notifyTargetSessionId,
        error: textOf(error?.message ?? error),
      });
    }
    if (job.delivery === "sent") {
      // 投成了：剩下的档不必再跑（`notifyRetries` 保留已发生的次数，那是历史事实）。
      if (job.notifyRetry !== undefined) { clearTimeoutFn(job.notifyRetry); job.notifyRetry = undefined; }
      job.notifyRetryAt = undefined;
    } else {
      scheduleNotifyRetry(job);
    }
    persistStatus(job);
    return result;
  };

  /**
   * owner 会话**重新登记**之后，把它名下曾被判 `orphaned` **或 `failed`** 的 job **补投一次**
   * （issue #800 判据 3；筛选范围由 issue #875 S2 扩到 `orphaned ∪ failed`）。
   *
   * 为什么需要这个回路：`orphaned` 不是「这条 run 没结局」，它只是「**投递那一刻** owner 的句柄查不到」。
   * 而句柄查不到的两种成因里有一种是**会好的**：会话只是换了扩展实例（`/reload`、或旧实例迟到的
   * `session_shutdown` 把活实例的登记抹了 —— 后者已由判据 1 挡下，但盘上**已有**的那些 orphaned job 不会
   * 自己变好）。再登记只发生在 `session_start`，而 `session_start` 不重放任何旧 job ⇒ 没有这个回路，
   * owner 以同一个 `sessionId` 回来后那些 run 的终局就**永远停在 `orphaned`**（旧实现里看门狗又被
   * `shutdown` 顺手清掉 ⇒ `status.json` 连终局都没有，正是 issue 里那张图；#875 S2 之后看门狗归 run，
   * 不再随会话被摘）。
   *
   * 三条界：
   * - **只补一次**（`orphanRecoveries > 0` 就跳过）：补投又没成时回到 #659 的有界重试链，
   *   不在这里开第二个重试循环。⚠ issue #875 S2：`job.orphanRecoveries` 的口径现在是
   *   「对 `orphaned ∪ failed` 两种恢复尝试的**合计**次数」（字段名不变，它仍是 `status.json` /
   *   终局视图的既有面），上界仍是一条 job 一次。
   * - **只补自己 owner**（按 `job.ownerSessionId` 筛，口径同 #654/#658：不捐别人的会话）。
   * - **不双投**：走的就是 `notifyThenPersist` ⇒ `sendRegistry.claim(job.notifyKey ?? runId)` 那道闸一道不少：
   *   orphan 当时 `claim.settle(false)` 把去重位**放了回去**（#656），所以这里能重新领到；若真被别的
   *   结算路径抢先投了，`claim.owned !== true` ⇒ 只计 `deduped`，**不重复投**。
   *
   * @param {string} [ownerSessionId] 刚刚重新登记了句柄的那个会话
   * @returns {string[]} 本次真的补投过的 `runId`（没可补的 ⇒ 空数组）
   */
  const requeueOrphaned = (ownerSessionId) => {
    const owner = typeof ownerSessionId === "string" && ownerSessionId !== "" ? ownerSessionId : undefined;
    if (owner === undefined) return [];
    // 没句柄就补投只是把同一句 orphaned 再写一遍，还白占那一次机会。
    if (sessionHandles.get(owner) === undefined) return [];
    const recovered = [];
    for (const job of registry.list()) {
      if (job.ownerSessionId !== owner) continue;
      // `failed` 也要收：`/reload` 窗口里投不出去的那一档在旧实现里会被 shutdown 清掉定时器，
      // 而 `failed` 不在这个筛选里 ⇒ 新会话回来后没人接（#875 复核 H1）。两种都还是「没投出去」。
      if (job.delivery !== "orphaned" && job.delivery !== "failed") continue;
      if ((job.orphanRecoveries ?? 0) > 0) continue;
      // 计数在投递**之前**：补投又没成也不再来第二次（上面的那条界）。
      job.orphanRecoveries = (job.orphanRecoveries ?? 0) + 1;
      job.orphanRecoveredAt = now();
      // 同一条投递链（去重 + `recordDelivery` + `refreshDeliveryNote` 整句重算 + 落盘）——
      // 所以补成之后 `delivery` 是 `sent`、`deliveryNote` 按结构化事实回到「不贴噪音」，而不是手抹文案。
      notifyThenPersist(job);
      recovered.push(job.runId);
    }
    return recovered;
  };

  const settle = (job, payload) => {
    if (job.status !== "queued" && job.status !== "running") {
      // 看门狗/取消已经先落过 aborted 终局：内层的真终局仍然要当权威事实覆盖上去（四件套
      // 来自引擎，比看门狗知道得多），但**不再重复投递**（去重注册表也再挡一道）。
      job.payload = payload;
      job.latePayload = true;
      persistStatus(job);
      return;
    }
    job.payload = payload;
    job.status = outcomeOf(payload);
    job.finishedAt = now();
    // #658 / #659：看门狗与投递重试一起清（同一份 job 生命周期，见 `clearJobTimers`）。
    clearJobTimers(job);
    // ⚠ 顺序（#654 缺陷 2 的顺序坑）：**先投递、后落盘**。`status.json` 的内容就是 `jobView` 的投影，
    // 先落盘那一刻 `delivery` / `notifyTargetSessionId` 还没被赋值 ⇒ 盘上永远是空值（等于没修）。
    notifyThenPersist(job);
  };

  /** 派工：立即返回句柄，内层 run 在后台跑（**不 await**）。 */
  const start = (rawParams, { signal, sessionId, sessionOwnerError } = {}) => {
    // 参数校验同步做：坏参数必须当场报给模型，不能变成「派工成功了但后台一条错误载荷」。
    // 形状上直接复用同步面（runErixRun 会把 ErixRunError 归一成 ok:false + error.code 载荷），
    // 免得同一个坏参数在同步/异步两条路上给出两种形状（一个有 structuredContent、一个只剩文本）。
    let params;
    let resumeTarget;
    try {
      params = parseRunParams(rawParams, { home });
      // #207 R2：续跑的 job 必须**沿用原 runId / sessionDir**（账本、judge.log、status.json 全按它命名），
      // 所以坐标在这里先解一次。坐标不成立（run 不存在 / 账本为空）时走与坏参数同一条路：当场
      // 返回 `ok:false` 的载荷（`error.code = resume_not_found`），**不派工**、不静默起新 run。
      resumeTarget = params.resume === undefined
        ? undefined
        : resolveResumeTarget({ spec: params.resume, sessionDir: params.sessionDir, home });
    } catch {
      return sync(rawParams, { signal });
    }
    const runId = resumeTarget?.runId ?? newRunId(now);
    // 续跑时 `params.sessionDir` 可能来自坐标（宿主只传了 transcript 路径）；产物布局跟它对。
    const sessionDir = resumeTarget?.sessionDir ?? params.sessionDir;
    const job = {
      runId,
      status: "queued",
      // #654 缺陷 1：派工那一刻的**会话身份**（`ctx.sessionManager.getSessionId()`）。投递时按它查句柄，
      // 所以「谁派的工」是一件记在 job 上的事实，不再取决于「哪个会话最后启动」。
      ownerSessionId: typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined,
      // #659 第 5 格：拿不到会话身份的**根因**（`sessionIdOf()` 真抛异常时的原文）。以前这个异常被
      // `catch { return undefined }` 吃掉 ⇒ 盘上只剩一句 `delivery:"no-owner"`，没有任何解释字段。
      ownerSessionError: typeof sessionOwnerError === "string" && sessionOwnerError !== ""
        ? sessionOwnerError : undefined,
      cwd: params.cwd ?? resumeTarget?.cwd,
      // issue #1295：`job.model` 不再拿 override 当值——它是「本次 run 真用的模型」的位置，而派工那一刻
      // 解析值未知 ⇒ 置 null（终局面由 `jobView` 从 `payload.diagnostics.model` 投影）。
      // override 另记 `modelRequested`：它是派工参数里的一件事实，与「真用了什么」分开报。
      model: null,
      modelRequested: params.model ?? null,
      maxRounds: params.maxRounds,
      timeoutMs: params.timeoutMs,
      sessionDir,
      quiet: rawParams?.quiet === true,
      createdAt: now(),
      progress: [],
      // #207 R2：完成投递去重键的**派工身份**（见 `notifySettled`）。同一 job 的重复结算共用它，
      // 不同派工（含续跑）各不相同。
      notifyKey: `${runId}#${registry.nextDispatchSeq?.() ?? 0}`,
      persistence: sessionDir === undefined ? undefined : artifactPaths({ sessionDir, runId }),
      controller: new AbortController(),
      timedOut: false,
      // issue #753 C2：**转向收件箱**（内存 FIFO）。`action:"steer"` 往里 push，内层 run 在每个轮
      // 边界经 `createSteerHook` 取走队首一条。与 `controller` / `progress` 同族：**只在内存里**，
      // 不跨进程重启（所以「只在盘上的 job」不接受 steer），也不进 `handleOf` 的句柄形状。
      // 队列长度是 `jobView.steerPending` 的来源（同一份事实，不另记第二个数）。
      // issue #942：`steerInbox` 是**待消费队列**（入队 +1、内层取走 -1，消费即少）；`steerLog` 是**全量账**
      // （只追加，每条 { text, at, injected }，交接时把对应那条标 injected:true）。前者是「现在还剩几条」，
      // 后者是「一共 steer 过什么、哪些没被读」。判据：steerPending === steerLog.filter(e => e.injected !== true).length。
      steerInbox: [],
      steerLog: [],
      steerCount: 0,
    };
    job.statusPath = statusFilePath({ sessionDir: job.sessionDir, runId });
    registry.set(runId, job);
    if (job.sessionDir !== undefined) registry.noteDir(job.sessionDir);
    persistStatus(job);

    // run 级看门狗（机制 5 / R5）：定时器**不在 execute() 里**，异步分支返回后到点仍要把
    // 终局写成 aborted 并落进 status.json —— 否则查询侧永远停在 running。
    job.watchdog = setTimeoutFn(() => {
      job.timedOut = true;
      job.status = "aborted";
      job.finishedAt = now();
      job.watchdog = undefined;
      job.timedOutReason = `erix_run 超时（${job.timeoutMs}ms）`;
      // 先投递、后落盘（#654 缺陷 2 的顺序坑，口径同 settle）。
      notifyThenPersist(job);
      // 真正的 abort 走 job 自己的 controller → runErixRun 的 deps.signal → 内层 runToolLoop
      job.controller.abort(new Error(job.timedOutReason));
    }, params.timeoutMs);
    // 后台 run 不该自己把 node 进程钉住（pi 退出时不必等它）
    job.watchdog?.unref?.();

    job.startedAt = now();
    job.status = "running";
    persistStatus(job);

    const onProgress = (line) => {
      job.progress.push(line);
      if (job.progress.length > 400) job.progress.splice(0, job.progress.length - 400);
    };
    // 派工工具调用自己的 signal **不接**：它在 execute() 返回时就结束了，接上去等于每个
    // 后台 run 一出生就被取消。取消通道是 action:"cancel"（R3）。
    void signal;
    // #207 R2：`params` 是**归一化结果**（`resume` 已被解成坐标对象），而下游 `runJob`（默认就是
    // `core.runErixRun`）会再归一化一次——喂一个坐标对象进去会被当成非法值。所以回传前把
    // `resume` 还原成**原始拼写**（同一份字符串重新解一次得到同一组坐标）。
    const runParams = params.resume === undefined ? params : { ...params, resume: params.resume.raw };
    Promise.resolve()
      .then(() => runJob(runParams, {
        signal: job.controller.signal,
        onProgress,
        runId,
        ...(resumeTarget === undefined ? {} : { resumeTarget }),
        // issue #753 C2：轮边界转向钩子。闸门在 `steerHookDeps`（**有收件箱才装**）：异步 job 一定装
        // （引擎在 runToolLoop 入口一次性捕获钩子，晚装等于装不上），没人 steer 时每轮回 `null` ⇒
        // 引擎那一侧零行为变化。同步面走 `sync()`，压根不经过这里 ⇒ 一个钩子也不装。
        ...steerHookDeps(job),
      }))
      .then(
        (payload) => settle(job, payload),
        (error) => settle(job, {
          ok: false,
          finalText: "",
          rounds: 0,
          truncated: false,
          usage: { input_tokens: 0, output_tokens: 0 },
          termination: { reason: "failed", detail: textOf(error?.message ?? error), errorCode: "unknown" },
          timeout: false,
          aborted: job.controller.signal.aborted,
          artifacts: { transcriptPath: null, judgeLogPath: null },
          extensionCount: 0,
          maxExtensions: 0,
          resumable: false,
          error: { name: error?.name ?? "Error", message: textOf(error?.message ?? error) },
        }),
      )
      .catch(() => { /* notify/落盘链上的最后兜底：任何异常都不许冒到 pi */ });

    return { kind: "started", handle: handleOf(job) };
    // ⚠ **不把 `job` 一并交出去**（#237）：`job` 是活对象（AbortController / `setTimeout` 句柄
    //   / 未结算 promise，内部还有循环引用）。以前这里返回 `{kind, handle, job}`，而
    //   `erix-run.ts` 把整个 outcome 当 `details` 交给宿主 → pi 序列化 details 时抛
    //   `Converting circular structure to JSON` → 白烧一轮 auto-retry。`job` 只留在本模块
    //   内部（注册表 / 闭包）用；可机读面一律走 `handleOf` / `jobView` 的纯数据视图。
  };

  /**
   * 同步分支：行为与 #207 逐字一致。#1144 翻缺省后，只有**显式 `async:false`** 会从 `dispatch()` 走到这里；
   * 另一条入口是 `start()` 在参数校验 / 续跑坐标失败时的**当场回落**（所以同一个坏参数在两条路上形状同形）。
   */
  const sync = async (rawParams, { signal, onProgress } = {}) => {
    // 不在这里预解析：原始参数直接交给 runErixRun，让它按原样把 ErixRunError 归一成
    // ok:false + error.code 的载荷（#207 之前的行为逐字不变）。在这里预解析会把坏参数
    // 变成一抛，形状从「结构化终局」塌成「扩展内部异常」。
    const payload = await runJob(rawParams, {
      signal: signal ?? deps.signal,
      onProgress: onProgress ?? deps.onProgress,
      runId: undefined,
    });
    return { kind: "sync", payload };
  };

  const lookup = (runId) => {
    const job = registry.get(runId);
    if (job !== undefined) return { source: "memory", job, view: jobView(job, { now }) };
    for (const dir of registry.knownDirs()) {
      const disk = readStatusFile({ sessionDir: dir, runId });
      // issue #942 B1：旧 `status.json` 可能是没有 `steerLog` 键的旧版写的⇒ 账本**不完整**；这里只把它规范化成「有则原样、无则 `[]`」
      // （防读盘方缺键/崩），**不**在这里宣称 `steerPending === steerLog.filter(injected!==true)` 的同源等式成立（盘上没有活的收件箱可同源）。
      if (disk !== undefined) {
        const view = { ...disk, steerLog: Array.isArray(disk.steerLog) ? disk.steerLog : [] };
        // issue #1295：旧版 `status.json` 没有 `modelRequested`，且顶层 `model` 记的是派工 override
        // （不是真用的模型）⇒ 读盘规范化成新语义：override 迁进 `modelRequested`，`model` 只认
        // `diagnostics.model`（没解析值就是 null，绝不拿 override 冒充）。新形状的盘面两键都在，不动。
        if (disk.modelRequested === undefined) {
          view.modelRequested = disk.model ?? null;
          view.model = disk.diagnostics?.model ?? null;
        }
        return { source: "disk", job: undefined, view };
      }
    }
    return { source: "missing", job: undefined, view: undefined };
  };

  /** `action` 面：status / result / list / cancel（R2/R3）。 */
  const act = (rawParams) => {
    const action = textOf(rawParams?.action).trim().toLowerCase();
    if (action === "list") {
      const jobs = registry.list().map((job) => {
        const view = jobView(job, { now });
        // list 只给摘要（一张表别把上下文撑爆），细节走 status/result
        return {
          runId: view.runId, status: view.status, cwd: view.cwd, model: view.model,
          rounds: view.rounds, termination: view.termination, ok: view.ok,
          createdAt: view.createdAt, finishedAt: view.finishedAt, elapsedMs: view.elapsedMs,
          sessionDir: view.sessionDir, statusPath: view.statusPath,
        };
      });
      return { kind: "list", jobs, active: jobs.filter((job) => ACTIVE_JOB_STATUSES.includes(job.status)).length };
    }
    const runId = textOf(rawParams?.runId).trim();
    if (runId === "") {
      return { kind: "error", code: "bad_params", message: `action:${action} 需要 runId（list 不需要）` };
    }
    // 判据 1：`steer` 的正文坏参数**当场** `bad_params`（`act` 是同步的）。绝不能把它派到后台变成
    // 一条 `job.payload` —— 那会让同一个坏参数在同步/异步两条路上给出两种形状。
    let steerMessage;
    if (action === "steer") {
      const raw = rawParams?.message;
      steerMessage = typeof raw === "string" ? raw.trim() : "";
      if (steerMessage === "") {
        return {
          kind: "error",
          code: "bad_params",
          message: 'action:"steer" 需要 message（非空字符串）：那是要注入内层 run 的用户轮正文（只含空白的串同样算坏参数）',
        };
      }
    }
    const found = lookup(runId);
    if (found.source === "missing") {
      return { kind: "unknown-run", runId, message: `没有找到 run ${runId}（内存注册表与已知 sessionDir 下的 status.json 都查过；进程重启或没传 sessionDir 时内存表不跨重启）` };
    }
    // 判据 3：**拒绝面必须诚实**。只有内存注册表命中的、还没结算的 job 才有人去读它的收件箱；
    // 两种拒绝都返回 `steer_unavailable` + 理由 + 当时的 `steerPending`，**不许**谎称已投递。
    if (action === "steer") {
      const job = found.job;
      if (job === undefined) {
        return {
          kind: "steer",
          steered: false,
          code: STEER_UNAVAILABLE_CODE,
          reason: "disk-only",
          runId,
          steerPending: Number.isSafeInteger(found.view?.steerPending) ? found.view.steerPending : 0,
          view: found.view,
          message: `run ${runId} 只存在于盘上（内存注册表里没有它——进程重启过）：steer 投不进去。`
            + "收件箱和内层 run 都在内存里，盘上没有可投的队列，也不会有人等续跑之后再去消费它。"
            + "（口径同 action:\"cancel\" 的「只存在于盘上」）。要接着跑请用 resume:<status.json 路径>。",
        };
      }
      if (!ACTIVE_JOB_STATUSES.includes(job.status)) {
        return {
          kind: "steer",
          steered: false,
          code: STEER_UNAVAILABLE_CODE,
          reason: "settled",
          runId,
          steerPending: Number.isSafeInteger(job.steerInbox?.length) ? job.steerInbox.length : 0,
          view: jobView(job, { now }),
          message: `run ${runId} 已经结束（status=${job.status}）：已结束的 run 没有下一个轮边界，`
            + "引擎再也不会问一次 nextUserTurn ⇒ 这句话不会被注入（不是「已投递」）。",
        };
      }
      ensureSteerLedger(job); // issue #942 B1：先迁移旧 job（裸字符串→同源账项对象），再按对象身份交接（之后 steerLog / steerInbox 必为数组）
      if (job.steerInbox === undefined) job.steerInbox = [];
      job.steerCount = (job.steerCount ?? 0) + 1;
      job.lastSteerAt = now();
      // issue #942：入队那一刻就知道是哪条，同步开一条全量账（injected:false）；at 复用上面同一 now() 值。
      // 评审 B1：收件箱里放的是**与 steerLog 同一个对象**——交接按对象身份标注，钩子 shift 到的就是这一条，不再靠 FIFO 猜「第一条未注入」。
      const entry = { text: steerMessage, at: job.lastSteerAt, injected: false };
      job.steerLog.push(entry);
      job.steerInbox.push(entry);
      job.progress.push(`steer 入队（队列 ${job.steerInbox.length} 条）：${steerMessage.slice(0, STEER_PROGRESS_PREVIEW_CHARS)}`);
      // 队列长度是**当下事实**：立刻落盘，否则只读 status.json 的会话看到的还是旧值。
      persistStatus(job);
      return {
        kind: "steer",
        steered: true,
        runId,
        position: job.steerInbox.length,
        steerPending: job.steerInbox.length,
        view: jobView(job, { now }),
        message: `已进 run ${runId} 的内存收件箱（当前队列 ${job.steerInbox.length} 条）：内层 run 会在`
          + "下一个轮边界取走队首那一条，作为一条真的 role:\"user\" 轮读进去，其余的等下一个边界。"
          + "注入账目看终局的 diagnostics.steer（offered/injected/rejected/lastRound）。"
          + "注意边界：run 若在下一个轮边界之前进终态（自然结束 / 撞轮数上限 / 看门狗 abort / 被取消），这句不会被注入——它会留在 steerLog 里 injected:false，diagnostics.steer.injected 也不涨（投进收件箱 ≠ 被消费）。",
      };
    }
    if (action === "cancel") {
      const job = found.job;
      if (job === undefined || !ACTIVE_JOB_STATUSES.includes(job.status)) {
        return { kind: "cancel", cancelled: false, view: found.view, message: "该 run 已经结束（或只存在于盘上），无需取消" };
      }
      job.cancelReason = `erix_run 被调用方取消（action:"cancel"）`;
      job.status = "aborted";
      job.finishedAt = now();
      clearJobTimers(job);
      // 先投递、后落盘（#654 缺陷 2 的顺序坑，口径同 settle）：否则返回的 view / 盘上都看不到投递事实。
      notifyThenPersist(job);
      // signal 打进内层 runToolLoop（R3）：runErixRun 的 relayCancel 会把终局写成 aborted
      job.controller.abort(new Error(job.cancelReason));
      return { kind: "cancel", cancelled: true, view: jobView(job, { now }) };
    }
    if (action === "result") {
      return { kind: "result", source: found.source, view: found.view };
    }
    // 默认（含 action:"status"）：给状态视图
    return { kind: "status", source: found.source, view: found.view };
  };

  /**
   * 生命周期清理（机制 6 / **issue #658**）：`session_shutdown` 调它，**按会话归属收口**、**幂等**。
   *
   * 修前是两个坑叠在一起：`shutdown()` 挂在**进程级 runtime 单例**上、带一个**永不复位**的 `shutDown` 开关，
   * 而且清的是 `registry.list()`（**全进程所有 job**，不分会话）。于是任一会话按一次 `/new` · `/resume` ·
   * `/reload` · 退出，就一次性摘掉**全进程所有在跑 run** 的超时看门狗——那些 run 的真超时既不写 `aborted`
   * 也不投递，`status.json` 永远停在 `running`（假事实，比「没醒」更糟）。
   *
   * 现在：只碰 `job.ownerSessionId === ownerSessionId` 的 job（#654 已经把会话身份记在 job 上，判据现成）。
   * 一次性开关去掉：清自己会话名下的东西本来就幂等（第二次没有东西可清 ⇒ 返回 false），不需要开关防重入
   * ——那个开关恰好就是「第一击之后再也不会清」的根源。
   *
   * ⚠ issue #875 S2：**这里不再清「这一份 job 生命周期上的全部定时器」**。那两根定时器**不同属**：
   * 看门狗**归 run**（只有 settle / 到点 / cancel 能摘），投递重试**归投递**（`reload` 不摘）。
   * 口径按下面的 `reason` 分流；`clearJobTimers` 只剩 `settle` / `action:"cancel"` 两处在用。
   *
   * **没有归属的 job（`ownerSessionId === undefined`，即 `delivery:"no-owner"` 那一族）不归任何会话**，
   * 所以本函数**不清它们**（传空/缺 owner 时直接返回 false）：摘掉不属于自己的定时器不是清理，是破坏。
   * 它们的定时器只由自己的 settle / 看门狗到点 / `action:"cancel"` 收口。
   *
   * ⚠ 不 abort 在跑的 run：同进程的 run 归进程活着这件事管（README 的限制条），
   *   扩展重载 / 会话切换时把人家正在跑的活掐掉不是清理，是破坏。
   *
   * @param {string} [ownerSessionId] 触发 `session_shutdown` 的那个会话（#654 的 `sessionId`）
   * @param {object} [sessionHandle] **调用方自己那个**会话句柄（issue #800 判据 5）。递了才参与归属比较；
   *   没递 = 调用方不认领归属，照旧 #658 管自己会话名下的 job（旧调用方不退）
   * @param {string} [reason] `session_shutdown` 的原因（issue #875 S2）。三条口径：
   *   ① **看门狗一律不摘**（不分 reason）—— 它**归 run**：会话走了 run 可能还在跑，摘掉就没人再写终局，
   *     `status.json` 永远停在 `running`；而 #875 第一刀之后这更重（卡在 running ⇒ `isActive()` 恒真
   *     ⇒ 会话永不被回收）。
   *   ② `reason === "reload"` ⇒ **一根都不摘**（含投递重试）：会话还在，新实例会以同一个 `sessionId`
   *     重新登记句柄，那一档重试到点仍能投出去（摘掉就是 #875 复核 H1 的永久静默）。
   *   ③ 其余 reason（`quit` / `dispose` / 未给）⇒ 只摘**投递重试**：owner 真走了，那一档投不出去会记
   *     `orphaned` / `failed`，等下次 `session_start` 由 `requeueOrphaned` 补投（那一侧现在也收 `failed`）。
   * @returns {boolean} 这次是否真的清掉了东西（第二次调用 / 被归属挡下 / `reload` ⇒ false）
   */
  const shutdown = (ownerSessionId, sessionHandle, reason) => {
    const owner = typeof ownerSessionId === "string" && ownerSessionId !== "" ? ownerSessionId : undefined;
    if (owner === undefined) return false;
    // 判据 5（issue #800）：迟到实例不得清**不属于它**的定时器。判据与判据 1 逐字同源：表里这一条
    // 还是调用方**自己那个**句柄 ⇒ 会话真的走了（或调用方不递句柄认领 ⇒ 照旧 #658）；表里是
    // **别人**的句柄 ⇒ 这个会话仍被一个活实例管着，它的 job 还能投出去 —— 那些定时器不是垃圾，
    // 是那些 run 唯一会写出终局的路径。
    const current = sessionHandles.get(owner);
    const heldByOther = sessionHandle !== undefined && sessionHandle !== null
      && current !== undefined && current !== sessionHandle;
    let cleared = 0;
    for (const job of registry.list()) {
      if (job.ownerSessionId !== owner) continue;
      if (heldByOther) {
        // 被挡下来要**记账**（不许静默）：这个 job 的定时器被一次迟到 shutdown 摸过但没被清。
        if (job.watchdog !== undefined || job.notifyRetry !== undefined) {
          job.shutdownTimerSkips = (job.shutdownTimerSkips ?? 0) + 1;
        }
        continue;
      }
      // 记账口径不变：被**真清掉**才算一次（用于幂等断言）。
      // 看门狗**一律不摘**（归 run）：会话走了 run 可能还在跑，摘了就没人写终局 ⇒ status.json 永远 running，
      // 而且上一刀之后它还会让 isActive() 恒真、把会话钉死在内存里。
      // 投递重试：`reload` 不摘（会话还在，新实例会以同一个 sessionId 重新登记句柄，那一档到点仍能投出去）；
      // 其余 reason（quit / dispose）摘掉 —— owner 真走了，投递会记 orphaned，等下次 `session_start` 由
      // `requeueOrphaned` 补投（那一侧现在也收 `failed`，见 `requeueOrphaned`）。
      if (reason !== "reload" && job.notifyRetry !== undefined) {
        clearNotifyRetry(job);
        cleared += 1;
      }
    }
    return cleared > 0;
  };

  return {
    start, sync, act, dispatch, shutdown, registry, sendRegistry, sessionHandles,
    notifySettled, settle, persistStatus, notifyThenPersist, requeueOrphaned, jobs: registry.jobs,
  };

  function dispatch(params, opts = {}) {
    const action = textOf(params?.action).trim();
    if (action !== "") return Promise.resolve(act(params));
    // issue #1144：缺省翻成**异步**——不传 async 就派工即返回句柄；**显式 `async:false`** 才走等到底的同步语义。
    // 判据必须是 `=== false` 而不是 `!== true`：写成 `!== true` ⇒ 显式同步那格红；写成 `=== true` ⇒ 异步默认那格红。
    if (params?.async === false) return sync(params, opts);
    return Promise.resolve(start(params, opts));
  }
}
