// @ts-check
/**
 * `src/tools/pattern-matcher.js` 的 worker 侧（issue #1311）。
 *
 * 只做一件事：收 `{id, pattern, text}`，在**本线程**里 `new RegExp(pattern).exec(text)`，回
 * `{id, matched, start, end}`。这里的 `exec` 可以尽情回溯爆炸——主线程的硬超时会
 * `worker.terminate()` 掉本线程，主循环不再被拖死。
 *
 * 编译缓存：一次 grep 会对几十上百个正文块复用同一个 pattern，反复编译是纯浪费。
 * 非法 pattern 由主线程先校验掉（非法已回落子串），这里的 try/catch 只是兜底（回 `error`，
 * 主线程映射成「没跑完」而不是「没命中」）。
 */

import { parentPort } from "node:worker_threads";

/** @type {Map<string, RegExp>} */
const cache = new Map();
const CACHE_MAX = 64;

/** @param {string} pattern @returns {RegExp} */
function compile(pattern) {
  let re = cache.get(pattern);
  if (re === undefined) {
    re = new RegExp(pattern);
    if (cache.size >= CACHE_MAX) cache.clear();
    cache.set(pattern, re);
  }
  return re;
}

if (parentPort !== null) {
  parentPort.on("message", (/** @type {any} */ job) => {
    const id = job && typeof job === "object" ? job.id : undefined;
    try {
      const m = compile(String(job.pattern)).exec(String(job.text));
      parentPort.postMessage(
        m !== null
          ? { id, matched: true, start: m.index, end: m.index + m[0].length }
          : { id, matched: false, start: -1, end: -1 },
      );
    } catch (err) {
      parentPort.postMessage({
        id,
        matched: false,
        start: -1,
        end: -1,
        error: String((err && err.message) || err),
      });
    }
  });
}
