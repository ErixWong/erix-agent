// @ts-check
/**
 * 模型可控 `pattern` 的**唯一**匹配口径（issue #1311）。
 *
 * 为什么要合并：`recall.js` 的 `compileMatcher` 与 `recall-runner.js` 的 `compileSubMatcher`
 * 把同一条判据（含正则元字符走正则、非法回落子串）各抄了一遍——判据一分为二，改一处漏一处。
 * 这里只留一份。
 *
 * 为什么正则必须离开主线程：`pattern` 是**模型给的字符串**，会被 `new RegExp(pattern)` 编译并
 * 同步 `exec`。V8 的回溯引擎**没有超时**：灾难性回溯的模式（经典例 `(a+)+$`）让 `exec` 永不返回
 * ⇒ Node 单线程整体挂死（连 abort 信号都收不到）。实测（Node 22）：`/(a+)+$/` 配 27 字符输入
 * = 1.26 秒，**每多 2 个字符 ×4**——所以「限制 pattern 长度」或「限制输入长度」都**不是**安全边界
 * （短模式 + 20 来个字符照样挂）。唯一可靠的做法是把 `exec` 放进 worker 线程，主线程用硬超时
 * `worker.terminate()` 兜底（`node:worker_threads` 是内置模块，不破「零 npm 依赖」）。
 *
 * 三条设计口径：
 * 1. **子串路径保持同步**：`indexOf` 是线性的，没有回溯风险，为它起 worker 是纯开销。
 * 2. **超时不许当成「没命中」**：返回独立结局（`timedOut: true`，上层映射成 `matchedBy:
 *    "regex_timeout"` + `patternTimedOut: true`），与仓库「宁可不报，不许谎报」一致。
 * 3. **常驻 worker、懒启动**：每次新建 worker 要 10–30ms，一次 grep 会扫几十上百个正文块；
 *    故进程内共用一个（首次用到正则时才起），超时/出错后 terminate 并置空，下次用再重建。
 *    worker 立即 `unref()`：空闲时不拖住进程退出；任务在途期间由**未 unref 的超时定时器**
 *    撑住事件循环（Promise 本身不撑事件循环，靠它才不会「await 中进程先退」）。
 *
 * pattern 长度上限 {@link MAX_PATTERN_CHARS}：超长的 pattern 即便不含嵌套量词，也几乎没有
 * 「真的想用 500 字符正则」的场景（更像模型把整段正文粘进了 pattern）。超长一律**按子串**处理：
 * 子串线性、精确、零风险，而 `matchedBy` 会如实回显 `substring`、另带 `patternTooLong: true`
 * 让调用方看得见这次降级——与「非法正则回落子串」是同一个口径（不静默改语义、也不报假没命中）。
 */

import { Worker } from "node:worker_threads";

/** 含这些字符 ⇒ pattern 走正则；正则非法时回落子串（不许抛）。 */
export const REGEX_META = /[.*+?^${}()|[\]\\]/;

/** pattern 长度上限（字符）：超过它即使含元字符也按子串处理，并回显 `patternTooLong: true`。 */
export const MAX_PATTERN_CHARS = 500;

/** 单次正则匹配的硬超时（毫秒）：超时即 `worker.terminate()`，并如实回报超时而非「没命中」。 */
export const DEFAULT_PATTERN_TIMEOUT_MS = 2000;

const WORKER_URL = new URL("./pattern-matcher-worker.js", import.meta.url);

/**
 * 一次匹配的结果。`timedOut` / `error` 是**独立结局**：两者都意味着「没跑完」，
 * 绝不能被上层当成 `matched: false`（没命中）。
 * @typedef {{ matched: boolean, start: number, end: number, timedOut?: boolean, error?: string }} MatchOutcome
 */

/** @type {MatchOutcome} */
const NO_MATCH = { matched: false, start: -1, end: -1 };

/**
 * 排队 / 在途任务：`{ id, pattern, text, timeoutMs, resolve, timer }`。
 * `timer` 在**入队**那一刻就起（#1311 返工），出队执行时沿用同一把——故一个任务始终只有一把表，
 * 不存在「排队一把 + 执行一把」的双计时。
 * @typedef {{ id: number, pattern: string, text: string, timeoutMs: number, resolve: (o: MatchOutcome) => void, timer: ReturnType<typeof setTimeout> }} Job
 */

/**
 * 常驻 worker 的串行任务队列。
 *
 * 为什么串行：worker 一旦陷进回溯就**再也处理不了别的任务**，并发投递只会让一堆任务一起被
 * terminate 误伤；串行则「一个任务 ↔ 一个超时」，超时只作废它自己。
 */
class RegexWorkerRunner {
  constructor() {
    /** @type {Worker | null} */
    this.worker = null;
    /** worker 起不来（例如文件缺失 / 平台不支持）时记住原因，不再反复重建。 */
    /** @type {string | null} */
    this.brokenReason = null;
    /** @type {number} */
    this.seq = 0;
    /** @type {Job[]} */
    this.queue = [];
    /** @type {{ job: Job, timer: ReturnType<typeof setTimeout> } | null} */
    this.running = null;
    /** @type {Map<number, { job: Job, timer: ReturnType<typeof setTimeout> }>} */
    this.inFlight = new Map();
  }

  /**
   * @param {string} pattern
   * @param {string} text
   * @param {number} timeoutMs
   * @returns {Promise<MatchOutcome>}
   */
  run(pattern, text, timeoutMs) {
    if (typeof this.brokenReason === "string") {
      return Promise.resolve({ matched: false, start: -1, end: -1, error: this.brokenReason });
    }
    return new Promise((resolve) => {
      /** @type {Job} */
      const job = { id: 0, pattern, text, timeoutMs, resolve, timer: /** @type {any} */ (null) };
      // issue #1311 返工：超时表在**入队**时起，不在出队时起。旧写法下排队不消耗预算：
      // 投递持续快于处理时，队列（连同它持有的正文）可无限增长，调用方的总等待也可远超单次
      // `timeoutMs`。从入队起算 ⇒ 一个任务的**总**占用（排队 + 执行）被 `timeoutMs` 钉住。
      job.timer = setTimeout(() => this._onDeadline(job), timeoutMs);
      this.queue.push(job);
      this._pump();
    });
  }

  /** 关掉常驻 worker（宿主收尾 / 测试用）；下一个任务会懒启动新 worker。 */
  dispose() {
    const w = this.worker;
    this.worker = null;
    if (w !== null) {
      try {
        void w.terminate();
      } catch {
        // terminate 失败不影响：已置空，下次重建。
      }
    }
    for (const [, entry] of this.inFlight) {
      clearTimeout(entry.timer);
      entry.job.resolve({ matched: false, start: -1, end: -1, error: "worker 已关闭" });
    }
    this.inFlight.clear();
    // 排队中的任务也必须 resolve：它们永远等不到结果了，留着就是调用方挂在这里。
    for (const job of this.queue) {
      // 排队任务的表也已在入队时起：不拆掉就是定时器泄漏（最长拖住事件循环 `timeoutMs`）。
      clearTimeout(job.timer);
      job.resolve({ matched: false, start: -1, end: -1, error: "worker 已关闭" });
    }
    this.queue.length = 0;
    if (this.running !== null) {
      clearTimeout(this.running.timer);
      this.running = null;
    }
    this.queue.length = 0;
  }

  _pump() {
    if (this.running !== null) return;
    const job = this.queue.shift();
    if (job === undefined) return;
    let worker;
    try {
      worker = this._ensureWorker();
    } catch (err) {
      // worker 起不来 ⇒ 这次正则**没跑**，报 error（绝不当成没命中），并短路后续任务避免反复重建。
      this.brokenReason = errMessage(err);
      clearTimeout(job.timer); // 表在入队时就起，这里必须拆（否则任务已结、表还挂着）
      job.resolve({ matched: false, start: -1, end: -1, error: this.brokenReason });
      this._pump();
      return;
    }
    job.id = ++this.seq;
    // 出队**不重新起表**：沿用入队时那把（#1311 返工）——排队已用掉的预算要从执行里扣。
    const timer = job.timer;
    const entry = { job, timer };
    this.running = entry;
    this.inFlight.set(job.id, entry);
    worker.postMessage({ id: job.id, pattern: job.pattern, text: job.text });
  }

  /** @returns {Worker} */
  _ensureWorker() {
    if (this.worker !== null) return this.worker;
    const w = new Worker(WORKER_URL, { type: "module" });
    // 两个事件都必须先核 **是不是当前那个 worker**：超时后我们已把 `this.worker` 置空并重建，
    // 那个被 terminate 的旧 worker 随后也会发 error/exit——它跟新的在途任务无关，误当成故障
    // 会把刚正常的任务错报成 error。
    w.on("error", (/** @type {Error} */ err) => {
      if (this.worker !== w) return;
      this.worker = null;
      this._onWorkerGone(`worker 异常：${errMessage(err)}`);
    });
    w.on("message", (/** @type {any} */ msg) => this._onMessage(msg));
    w.on("exit", (/** @type {number} */ code) => {
      if (this.worker !== w) return; // 已被超时/关闭替换的旧 worker：它的退出与在途任务无关
      this.worker = null;
      this._onWorkerGone(`worker 提前退出（code=${code}）`);
    });
    // 空闲时不拖住进程退出；任务在途期间有**未 unref 的超时定时器**撑住事件循环。
    w.unref();
    this.worker = w;
    return w;
  }

  /** @param {any} msg */
  _onMessage(msg) {
    const id = msg && typeof msg === "object" ? msg.id : undefined;
    const entry = typeof id === "number" ? this.inFlight.get(id) : undefined;
    if (entry === undefined) return; // 已被超时作废（terminate 前发出的迟到消息）
    this.inFlight.delete(id);
    clearTimeout(entry.timer);
    this.running = null;
    if (entry.job.resolve) {
      entry.job.resolve(
        msg && msg.error
          ? { matched: false, start: -1, end: -1, error: String(msg.error) }
          : {
            matched: msg.matched === true,
            start: Number.isSafeInteger(msg.start) ? msg.start : -1,
            end: Number.isSafeInteger(msg.end) ? msg.end : -1,
          },
      );
    }
    this._pump();
  }

  /**
   * 入队时起的那把表到点（#1311 返工）。此时这个任务可能在两种位置：
   * - **正在执行**（`this.running.job === job`）⇒ 走原路：`terminate` 当前 worker、重建、报超时；
   * - **还在队列里等**（排队没轮到）⇒ 直接从队列移掉并按超时 resolve，**不去动 worker**：
   *   它正在执行别的任务，为这个排队的任务 terminate 它会把那个任务误伤成超时。
   * @param {Job} job
   */
  _onDeadline(job) {
    if (this.running !== null && this.running.job === job) {
      this._onTimeout(job.id);
      return;
    }
    const i = this.queue.indexOf(job);
    if (i < 0) return; // 已完成 / 已作废（表早被 clearTimeout，正常到不了这里）
    this.queue.splice(i, 1);
    job.resolve({ matched: false, start: -1, end: -1, timedOut: true });
    this._pump();
  }

  /** @param {number} id */
  _onTimeout(id) {
    const entry = this.inFlight.get(id);
    if (entry === undefined) return;
    this.inFlight.delete(id);
    this.running = null;
    // 硬超时：terminate 掉这个 worker（下次用再重建），并如实报「超时」。
    const w = this.worker;
    this.worker = null;
    if (w !== null) {
      try {
        void w.terminate();
      } catch {
        // 忽略：引用已置空。
      }
    }
    entry.job.resolve({ matched: false, start: -1, end: -1, timedOut: true });
    this._pump();
  }

  /** @param {string} reason */
  _onWorkerGone(reason) {
    const entries = [...this.inFlight.values()];
    this.inFlight.clear();
    this.running = null;
    const w = this.worker;
    this.worker = null;
    if (w !== null) {
      try {
        void w.terminate();
      } catch {
        // 忽略。
      }
    }
    // 排队中的任务一并报错（而不是让它们等一个不会来的结果）：worker 已不可用，下一轮会重建。
    const queued = this.queue.splice(0, this.queue.length);
    for (const job of queued) {
      clearTimeout(job.timer); // 排队任务的表也在入队时起 ⇒ 一并拆掉，不留泄漏
      job.resolve({ matched: false, start: -1, end: -1, error: reason });
    }
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.job.resolve({ matched: false, start: -1, end: -1, error: reason });
    }
    this._pump();
  }
}

/** 进程内单例（懒启动）。@type {RegexWorkerRunner | null} */
let runner = null;

/** @returns {RegexWorkerRunner} */
function getRunner() {
  if (runner === null) runner = new RegexWorkerRunner();
  return runner;
}

/**
 * 关掉常驻 worker（宿主收尾 / 测试）。幂等。
 * @returns {void}
 */
export function disposePatternMatcherWorker() {
  if (runner !== null) runner.dispose();
}

/** @param {any} err @returns {string} */
function errMessage(err) {
  return String((err && err.message) || err);
}

/**
 * 编译 `pattern` 成匹配器（`recall_read` 的 grep 与 `recall_ask` 的 grep 子工具共用这一份判据）。
 *
 * 判据（与合并前逐字一致，不许改语义）：
 * - 不含正则元字符 ⇒ 子串（**同步**）；
 * - 含元字符但 `new RegExp` 非法 ⇒ 回落子串（**同步**，绝不抛）；
 * - 含元字符且合法 ⇒ 正则（**worker + 硬超时**）；
 * - `pattern.length > MAX_PATTERN_CHARS` ⇒ 一律子串 + `patternTooLong: true`（含元字符也不起回溯）。
 *
 * `match` 在子串路径**同步**返回 {@link MatchOutcome}，在正则路径返回 Promise——调用方一律
 * `await matcher.match(unit)`（await 对同步值同样成立），故两条路共用一个循环。
 *
 * @param {string} pattern
 * @param {{ timeoutMs?: number }} [options] `timeoutMs`：单次正则匹配硬超时，缺省 {@link DEFAULT_PATTERN_TIMEOUT_MS}
 * @returns {{
 *   matchedBy: "substring" | "regex",
 *   patternTooLong: boolean,
 *   timeoutMs: number,
 *   match: (text: string) => MatchOutcome | Promise<MatchOutcome>,
 * }}
 */
export function compilePatternMatcher(pattern, options = {}) {
  const raw = options.timeoutMs;
  const timeoutMs = Number.isFinite(raw) && /** @type {number} */ (raw) > 0
    ? Math.floor(/** @type {number} */ (raw))
    : DEFAULT_PATTERN_TIMEOUT_MS;

  /** @type {(text: string) => MatchOutcome} */
  const substring = (text) => {
    const i = text.indexOf(pattern);
    return i >= 0 ? { matched: true, start: i, end: i + pattern.length } : { matched: false, start: -1, end: -1 };
  };

  // 超长 pattern：即便含元字符也按子串（线性、零回溯），并如实标 patternTooLong。
  if (pattern.length > MAX_PATTERN_CHARS) {
    return { matchedBy: "substring", patternTooLong: true, timeoutMs, match: substring };
  }
  if (!REGEX_META.test(pattern)) return { matchedBy: "substring", patternTooLong: false, timeoutMs, match: substring };
  try {
    // 主线程先编译一次只为**校验合法性**（编译本身不爆炸，会爆炸的是 exec）。
    // 不带 /g：exec 无状态，逐条正文重复调用不互相污染 lastIndex。
    new RegExp(pattern);
  } catch {
    // 正则非法 ⇒ 回落到子串（不许抛）。
    return { matchedBy: "substring", patternTooLong: false, timeoutMs, match: substring };
  }
  return {
    matchedBy: "regex",
    patternTooLong: false,
    timeoutMs,
    match: (text) => getRunner().run(pattern, text, timeoutMs),
  };
}

export { NO_MATCH as NO_MATCH_OUTCOME };
