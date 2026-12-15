// @ts-check
// issue #261215-04：持久化失败的错误事实装配（从 loop 主循环模块原样搬来，逻辑一字未改）。
// 依赖只有两个同源符号：`KitError`（`../providers/errors.js`）与错误码口径
// `terminationErrorCodeForError`（`./termination.js`）；本模块不反向依赖主循环模块。
import { KitError } from "../providers/errors.js";
import { terminationErrorCodeForError } from "./termination.js";

export function persistenceInfoFor(error) {
  if (!error || typeof error !== "object") return undefined;
  if (error.persistence && typeof error.persistence === "object") {
    return error.persistence;
  }
  if (
    typeof error.operation === "string"
    && typeof error.phase === "string"
    && typeof error.sideEffect === "string"
  ) {
    return {
      operation: error.operation,
      phase: error.phase,
      sideEffect: error.sideEffect,
    };
  }
  return undefined;
}

export function persistenceErrorEvent({ port = "transcript", operation, phase, runId, parentRunId, sideEffect, error, fatal = true }) {
  return {
    type: "persistence_error",
    port,
    phase,
    operation,
    runId,
    // issue #617（P0）：子 run 发起者关联镜像 runId 的面；宿主没给就整字段省略（不写 undefined）。
    ...(parentRunId === undefined ? {} : { parentRunId }),
    fatal,
    sideEffect,
    error: {
      name: String(error?.name ?? "Error"),
      message: String(error?.message ?? error),
      stack: String(error?.stack ?? ""),
    },
    ts: new Date().toISOString(),
  };
}

export function makePersistenceFailure({ operation, phase, sideEffect, runId, error, event, errorLedger }) {
  const failure = new KitError(
    "persistence_failed",
    `Persistence operation ${operation} failed during ${phase} (runId=${String(runId)}): ${String(error?.message ?? error)}`,
    { retryable: false, cause: error },
  );
  // 下面这些字段都是 additive 挂到 `KitError` 上的：`KitError` 的 JSDoc 没声明它们，
  // 直接赋值会让 `--checkJs` 棘轮多背 TS2339（#214 的「只减不增」），故与下方
  // `errorCode` 同形改用 `Object.assign`（`phase` 已由 `KitError` 声明，仍直接赋值）。
  Object.assign(failure, { operation });
  failure.phase = phase;
  Object.assign(failure, { sideEffect });
  Object.assign(failure, { persistence: {
    operation,
    phase,
    sideEffect,
    event,
  } });
  Object.assign(failure, { persistenceError: event });
  // `errorCode` 与 `termination.errorCode` 同一套口径（`terminationErrorCodeForError`：取根因自己的
  // `code`，取不到即 `"unknown"`），`cause` 仍是底层错误对象（既有形状，不动）。
  // 用 `Object.assign` 写入：`KitError` 的 JSDoc 没声明这个 additive 字段，直接赋值会让 `--checkJs`
  // 棘轮多背一个 TS2339（#214 的「只减不增」）。
  Object.assign(failure, { errorCode: terminationErrorCodeForError(error) });
  // 账单可靠性（issue #109）：异常终止时 run 不会返回 result，账单必须随异常走，
  // 否则 sink 失败留痕与未持久化事实一起丢失。
  Object.assign(failure, { unpersisted: errorLedger?.toUnpersisted?.() ?? [] });
  return failure;
}

/**
 * issue #661（审计 A3）：把「本 run 的终局事实」挂到**本次新建的载体**上，而不是就地改写来者错误。
 *
 * 为什么不能就地 `Object.assign`：宿主自定义策略可以**跨两次折叠复用同一个 Error 实例**（甚至跨
 * run 缓存它）。就地写 `unpersisted` 之后，第二次进到这里时 `unpersisted === undefined` 这个前置判断
 * 看到的是**上一次**留下的空数组 ⇒ 本 run 真有未落盘条目也挂不上去，账单串档（审计实测的形状）。
 * 「把前置判断删掉」不是修法——那只是让每次折叠都覆写同一个外来对象，宿主自己挂的东西照样被踩。
 *
 * 载体必须保住宿主可依赖的面：`instanceof KitError`（来者是 KitError 时）、`code` / `message` /
 * `details` / `termination` / `retryable` / `cause`，以及来者自己的其余属性。姿势是「同原型 +
 * 逐个搬 own 属性**描述符**」：`message` / `stack` / `cause` 在 Error 上是**非枚举**的 own 属性，
 * `Object.assign` 收不到，`getOwnPropertyDescriptors` 收得到 ⇒ 一份信息都不丢（`stack` 与来者同值，
 * 语义不变）。`cause` / `details` 是**引用**搬运，同一性也留着。
 *
 * @param {any} error 来者错误（**只读**：本函数不写它一个字段）
 * @param {Record<string, unknown>} additions 要挂到载体上的本次终局事实
 * @returns {any}
 */
export function copyErrorCarrier(error, additions) {
  const carrier = Object.create(Object.getPrototypeOf(error));
  const descriptors = Object.getOwnPropertyDescriptors(error);
  // 本次要挂的字段以 `additions` 为准（来者若带同名字段，已在调用侧读过了）。
  for (const key of Object.keys(additions)) delete descriptors[key];
  for (const [key, descriptor] of Object.entries(descriptors)) {
    // 来者可能被 `Object.freeze` 过：载体是本 run 自己的对象，`fail()` 还要往上写
    // `termination` / `usage`，所以数据属性一律放开写权限（值与同一性不变）。
    if ("value" in descriptor) descriptor.writable = true;
    descriptor.configurable = true;
    descriptors[key] = descriptor;
  }
  Object.defineProperties(carrier, descriptors);
  Object.defineProperties(carrier, Object.getOwnPropertyDescriptors(additions));
  return carrier;
}
